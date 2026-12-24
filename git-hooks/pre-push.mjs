// 推送前的必经检查（各仓库共用一份）：规则检查 + 测试，不过就不推（复盘 P6，常浩 2026-11-20 批；只留一份见 agent-kit#133）。
// 各仓库的 scripts/hooks/pre-push 只是转发；跑哪些测试、扫哪些目录写在那个仓库的 scripts/hooks.json（写法见 config.mjs）。
// 全量测试超过 3 分钟的仓库，prePushTests 只放快的部分；全量照《工程流程》第 5 节，合并前在干净 worktree 跑。
// 不用 --no-verify 绕过（agent-kit 的 guard-git 会拦）；检查本身有问题就在 agent-kit 修这一份。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { CONFIG_FILE, isEntry, readConfig } from './config.mjs';
import { RULES, checkPushed, checkRules, configDrift } from './check-rules.mjs';
import { analyze, conclusion } from './change-guard.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// git 跑钩子时改过的环境，在跑检查和测试前还原成和终端里一样：
// - 从 worktree 推送时，git 把这个仓库的位置（GIT_DIR 等）带进钩子。不清掉的话，测试在临时目录里做的 git 操作
//   （建仓库、提交、推送）会落到这个仓库上：分支多出测试的提交，主目录被改成裸仓库（G-46）。
// - git 还把自己的 libexec/git-core 放在 PATH 最前面并设 GIT_EXEC_PATH。测试里 `command -v git` 会找到那里的 git，换了 PATH
//   再跑它就找不到 git-upload-pack 等子命令（agent-autoloop L-07）。
// - 不是 git 设的、但会让测试悄悄放行的：NODE_TEST_CONTEXT。在 node --test 进程里推送时它会传进钩子，
//   钩子里的 node --test 见到它就跳过所有测试文件、退出 0，测试坏了也推得上去（#141 审查 P1-05）。
export function cleanEnv(env, localVars, execPath) {
  const out = { ...env };
  for (const name of localVars) delete out[name];
  delete out.GIT_EXEC_PATH;
  delete out.NODE_TEST_CONTEXT;
  if (out.PATH && execPath) out.PATH = out.PATH.split(':').filter(p => p !== execPath).join(':');
  return out;
}

// git 从标准输入给出这次要推的引用：<本地引用> <本地版本> <远端引用> <远端版本>，一行一个
export function readPushes(text) {
  return String(text || '').split('\n').map(l => l.trim().split(/\s+/)).filter(f => f.length === 4)
    .map(([localRef, localSha, remoteRef, remoteSha]) => ({ localRef, localSha, remoteRef, remoteSha }));
}

// git 从标准输入告诉钩子这次推什么：每行「本地引用 本地提交 远端引用 远端提交」。返回要推的提交里不是 HEAD 的那些
// （删除远端分支时本地提交是全 0，不算；推到远端标签的不算，看的是远端那一列：拿本地标签当来源推到远端分支的照查，#213 审查 AK209-P1-04）。读不到标准输入（手动跑钩子）时返回空
export function pushedElsewhere(input, head) {
  return [...new Set(readPushes(input).filter(p => !/^0+$/.test(p.localSha) && p.localSha !== head && !p.remoteRef.startsWith('refs/tags/')).map(p => p.localSha))];
}

// 测试命令放进独立进程组（agent-kit#192）：超时结束整组（sh 下面的 npm、node 一起），先 SIGTERM，一秒后 SIGKILL，按失败返回 1。
// 独立进程组收不到终端的 Ctrl+C，所以钩子自己收到 SIGINT / SIGTERM / SIGHUP 时也照样结束整组、按失败返回。
// 不直接转发 SIGINT：sh 里用 & 放到后台的命令会忽略 SIGINT，转过去结束不掉。
// setTimeout 最长约 24.8 天，超出的按上限算。
export function runWithTimeout(command, { cwd, timeoutSec }) {
  return new Promise(resolve => {
    const child = spawn('sh', ['-c', command], { cwd, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    const signalGroup = signal => {
      try {
        process.kill(-child.pid, signal);
      } catch (err) {
        if (err.code !== 'ESRCH') console.error(`[pre-push] 结束测试进程组失败：${err.message}`);
      }
    };
    let stopping = false;
    let timer;
    const finish = code => {
      clearTimeout(timer);
      for (const signal of SIGNALS) process.off(signal, onSignal);
      resolve(code);
    };
    // sh 先退了也要等这一秒：组里不理 SIGTERM 的子进程靠 SIGKILL 收尾
    const stop = message => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      console.error(message);
      signalGroup('SIGTERM');
      timer = setTimeout(() => { signalGroup('SIGKILL'); finish(1); }, 1000);
    };
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onSignal = signal => stop(`[pre-push] 收到 ${signal}，已结束测试进程组，推送已拦下`);
    for (const signal of SIGNALS) process.on(signal, onSignal);
    timer = setTimeout(
      () => stop(`[pre-push] 测试超过 ${timeoutSec} 秒没结束，已结束整个进程组，按失败处理（可在 scripts/hooks.json 的 prePushTimeoutSec 调整）`),
      Math.min(timeoutSec * 1000, 2_147_483_647),
    );
    child.once('error', () => { if (!stopping) finish(1); });
    child.once('close', code => { if (!stopping) finish(code ?? 1); });
  });
}

async function main() {
  let pushed = '';
  try { pushed = fs.readFileSync(0, 'utf8'); } catch { /* 没有标准输入 */ }
  const root = git('rev-parse', '--show-toplevel');
  const env = cleanEnv(process.env, git('rev-parse', '--local-env-vars').split('\n').filter(Boolean), git('--exec-path'));
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  process.chdir(root);
  const drift = configDrift(root);
  if (drift) {
    console.error(`[pre-push] ${drift}`);
    return 1;
  }
  const config = readConfig(root, Object.keys(RULES));
  if (config.checkRules) {
    console.error(`[pre-push] 规则检查：agent-kit git-hooks/check-rules.mjs（本仓库设置见 ${CONFIG_FILE}）`);
    const found = checkRules(root, config.checkRules);
    // 推的不是当前检出的分支：那个提交另查篇幅预算、新规则准入和文档指路
    for (const sha of pushedElsewhere(pushed, git('rev-parse', 'HEAD'))) found.push(...checkPushed(root, sha, config.checkRules).map(v => ({ ...v, text: `（推送的提交 ${sha.slice(0, 7)}）${v.text}` })));
    for (const v of found) console.error(`${v.file}:${v.line}  ${v.text}\n  ↳ ${v.rule}`);
    if (found.length) {
      console.error(`通用规则检查未通过：${found.length} 处`);
      return 1;
    }
    console.error('通用规则检查通过');
  }
  if (guardMainPush(root, readPushes(pushed))) return 1;
  noticeBehavior(root);
  console.error(`[pre-push] 测试：${config.prePushTests}`);
  return runWithTimeout(config.prePushTests, { cwd: root, timeoutSec: config.prePushTimeoutSec });
}

// 直接推到 main / master 没有合并前核对可兜（agent-kit#210）：推上去的这几个提交要过和合并前同一套判定，
// 没有测试保护的大改、动了原有测试或检查却没审过的，都拦下。新建远端 main（远端版本全 0）、删 main 不在这里管。
// 返回 true 表示拦下
export function guardMainPush(root, pushes, { analyzeFn = analyze } = {}) {
  const ZERO = /^0+$/;
  for (const p of pushes) {
    if (!/^refs\/heads\/(?:main|master)$/.test(p.remoteRef) || ZERO.test(p.localSha) || ZERO.test(p.remoteSha)) continue;
    let a;
    try { a = analyzeFn(root, { base: p.remoteSha, head: p.localSha }); } catch (err) { a = { error: err.message }; }
    if (a.error) {
      console.error(`[pre-push] 直接推到 ${p.remoteRef} 前的改动核对跑不成，推送已拦下：${a.error}（远端版本本地没有的先 git fetch）`);
      return true;
    }
    if (!a.ok) {
      console.error(`[pre-push] 直接推到 ${p.remoteRef} 的 ${a.files.length} 个文件，结论是${conclusion(a)}，推送已拦下。改动走 PR；确实要直接推，先在分支上补测试或跑 node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs review 审过`);
      return true;
    }
  }
  return false;
}

// 动了原有测试或检查的项（删改原有测试、断言、测试数据、快照，关检查等，判定见 change-guard.mjs）推分支时不拦：推上去才能开 PR。
// 这里只提示还有几项没审；合并前由 hooks/guard-git.mjs 和合并执行器按 PR 的真实版本重算（agent-kit#210）。分析本身出错不影响推送
function noticeBehavior(root) {
  let a;
  try { a = analyze(root); } catch { return; }
  if (a.error || !a.review.length) return;
  const where = a.review.slice(0, 5).map(r => `${r.file}${r.line ? `:${r.line}` : ''}`).join('、') + (a.review.length > 5 ? ` 等 ${a.review.length} 处` : '');
  const todo = a.pending.length + a.failed.length;
  console.error(`[pre-push] 动了原有测试或检查 ${a.review.length} 项（${where}），${todo ? `${todo} 项还没审过或审查不通过。推送照常，合并前要另一家模型审过：node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs review` : '都已审过通过'}`);
}

if (isEntry(import.meta.url)) {
  main()
    .then(code => { process.exitCode = code; })
    .catch(err => {
      console.error(`[pre-push] 推送前检查跑不起来，推送已拦下：${err.message}`);
      process.exitCode = 1;
    });
}
