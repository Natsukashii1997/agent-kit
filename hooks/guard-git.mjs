#!/usr/bin/env node
// 第 1 件：不可逆操作的硬闸（命令执行前的 hook，Claude Code 与 Codex 共用）。
// 强推或删除 main / master 时直接拒绝（《工程流程》第 3 节「不 force push main」）；
// Claude 那边第一层是 config/claude-permissions.json 的 deny 规则（不会出错放行）；这个 hook 兜住规则认不出的写法
// （git -C、参数顺序打乱、组合短参数等），Codex 没有 deny 规则，只靠它。
// 这个 hook 只拒绝、不先问：Claude 侧按常浩 2026-11-07 的决定（#27）不再对 git 操作先问；
// Codex 侧的「先问」在 config/codex/agent-kit.rules。
// 推送前检查（#76）：推的不是 main/master 的 `git push`、`gh pr create`，如果要推的分支带着本地 main 上
// 还没推到 origin/main 的提交，就拒绝（2026-10-27 digital-twin 从本地 main 拉 PR 分支，把别的会话没推的提交一起推上了 GitHub）。
// 只看本机已有的引用、不 fetch；没有 origin/main、分离头指针、不在仓库里、git 出错都不拦。
// 跳过钩子（复盘 P6，2026-11-20）：git push --no-verify、git commit --no-verify / -n、git -c core.hooksPath=… push / commit、
// 命令里用 GIT_CONFIG_* 环境变量改配置的推送和提交、git config 把 core.hooksPath 改成别处或删掉，一律拒绝；
// 推送、提交前还核对实际生效的钩子目录：仓库带着 scripts/hooks 转发的，生效的必须就是它（#214 第 3 轮 P1-08）。钩子是各仓库的必经检查。
// 合并前核对（agent-kit#210，改代码的机器兜底）：交合并执行器（merge_act.py auto）、gh pr merge、
// gh api 调合并接口之前，在本地仓库里按 PR 的真实基线和当前版本重算改动（不信 PR 正文写的结论）：没有测试保护的大改要已补测试，
// 动了原有测试或检查的项要已由另一家模型审过且通过，PR 正文的改动清单要和按当前版本重新生成的一字不差；只动文档的 PR 不要求。
// 合并命令必须锁定核对的那个完整版本（--match-head-commit、-f sha=、@SHA）；自动合并（--auto）、GraphQL 合并接口、
// 看不到内容的 GraphQL 请求（查询写在文件里、变量里）一律拦：自动合并在命令之后才真正合，合的可能是之后推上来的没核对过的版本。
// 判定在 git-hooks/change-guard.mjs 的 mergeCheck。读不到 PR、找不到本地仓库、核对本身出错，一律拦下（合并宁可拦错）；
// 不经会话的合并（飞书卡片、合并官巡视补合）由合并执行器自己调同一个判定。
// 合并前核对出错一律拦下；其余地方出错时不拦（退出码 1，hook 默认放行），只往 stderr 写原因；`node tools/doctor.mjs` 会自检这个 hook。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flow, heredocSubstitutions, isEntry, once, parseJson, readStdin, readings, segments, splitHeredocs, stripWrappers, substitutions, tokenize, unclosed } from './lib/common.mjs';
import { fileURLToPath } from 'node:url';
import { gitIn, logEvent, repoId } from '../git-hooks/change-guard.mjs';

const PROTECTED = new Set(['main', 'master']);
const isProtected = ref => PROTECTED.has(String(ref).replace(/^refs\/heads\//, ''));

// git 的全局选项：跳过它们才能找到子命令（git -C <目录> push …）。夹在中间的变量多半装的也是选项（git $P push …），一样跳过
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function gitArgs(tokens) {
  if (!tokens.length || path.basename(tokens[0]) !== 'git') return null;
  let i = 1;
  let dir = null;
  const configs = []; // git -c 键=值、--config-env 键=变量：只记键名，判断有没有改钩子路径
  while (i < tokens.length && /^[-$`]/.test(tokens[i])) {
    const tok = tokens[i];
    if (tok === '-C') dir = tokens[i + 1];
    if (tok === '-c' || tok === '--config-env') configs.push(String(tokens[i + 1] ?? '').split('=')[0].toLowerCase());
    else if (tok.startsWith('--config-env=')) configs.push(tok.slice('--config-env='.length).split('=')[0].toLowerCase());
    if (GIT_OPTS_WITH_VALUE.has(tok)) i += 2;
    else i += 1;
  }
  return { sub: tokens[i], args: tokens.slice(i + 1), dir, configs };
}

function parsePush(args) {
  let force = false;
  let del = false;
  let all = false;
  let tags = false;
  const positional = [];
  for (const a of args) {
    if (a === '--') continue;
    if (a.startsWith('--')) {
      if (a === '--force' || a.startsWith('--force-with-lease') || a === '--force-if-includes') force = true;
      else if (a === '--delete') del = true;
      else if (a === '--all' || a === '--mirror' || a === '--branches') all = true;
      else if (a === '--tags') tags = true;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (a.slice(1).includes('f')) force = true;
      if (a.slice(1).includes('d')) del = true;
      continue;
    }
    positional.push(a);
  }
  const refspecs = positional.slice(1); // 第一个位置参数是远端名
  return { force, del, all, tags, refspecs };
}

const isShell = tokens => tokens.length > 0 && ['bash', 'sh', 'zsh', 'dash'].includes(path.basename(tokens[0]));
const scriptFlag = tokens => tokens.findIndex((t, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(t));
// bash -c "…"、sh -lc "…" 要执行的那段脚本
const shellScript = tokens => {
  const at = isShell(tokens) ? scriptFlag(tokens) : -1;
  return at < 0 ? [] : tokens.slice(at + 1, at + 2);
};
// 这一段是不是从标准输入读命令的 shell（bash、sh -s；bash -c "…" 读的是参数，不算）。原来那种读法照旧算数，和 readings 一个道理：
// 它用正则去重定向，几位数的描述符都认；新读法只认一位，会把 `bash 200>x.lock <<EOF` 看成去跑一个叫 200 的脚本。
// 末尾剩个 `2>` 的，是 `2>&1`、`>|` 从中间切开了，也不是脚本名
const REDIRECT = /\d*(?:<<-?|<<<|>>|<|>)&?[ \t]*(?:'[^']*'|"[^"]*"|[^\s<>]+)/g;
const feedsShell = seg =>
  [stripWrappers(tokenize(seg.replace(REDIRECT, ' '))), readings(seg).at(-1)].some(t => isShell(t) && scriptFlag(t) < 0 && t.slice(1).every(a => /^-|^\d*>$/.test(a)));

// 跳过仓库钩子：git push --no-verify、git commit --no-verify / -n（commit 的 -n 就是 --no-verify；push 的 -n 是演练，不管）、
// git -c core.hooksPath=… push / commit（换掉钩子目录，同样不跑仓库钩子，#214 审查 P1-08）。
// 各仓库的 pre-push、commit-msg 钩子是必经检查（复盘 P6，常浩 2026-11-20 批），一句 --no-verify 就能绕过，所以拦下
export function skipsHooks(sub, args, configs = []) {
  if (sub !== 'push' && sub !== 'commit') return false;
  if (configs.includes('core.hookspath')) return true;
  for (const a of args) {
    if (a === '--') break;
    if (a === '--no-verify') return true;
    if (sub === 'commit' && /^-[a-zA-Z]+$/.test(a) && a.includes('n')) return true;
  }
  return false;
}
const NO_VERIFY_REASON = '已拦下：--no-verify、-c core.hooksPath、GIT_CONFIG_* 环境变量会跳过仓库的提交前、推送前检查（规则检查和测试）。检查不过就修到过；钩子本身有问题就修钩子。确需跳过请常浩本人在终端里操作。';
// 命令里用环境变量改 git 配置（GIT_CONFIG_COUNT / KEY_n / VALUE_n、GIT_CONFIG_PARAMETERS、换配置文件的 GIT_CONFIG_GLOBAL / SYSTEM）：
// 能悄悄换掉钩子目录，推送、提交时一律当跳过钩子拦下。Claude Code、Codex 每条命令是新 shell，上一条命令 export 的留不下来
const GIT_CONFIG_ENV = /\bGIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM|NOSYSTEM)\b/;

// git config 改 core.hooksPath：读（--get、get、--list）不管；改成转发目录 scripts/hooks（装钩子的标准写法）放行；
// 改成别处、删掉（--unset、unset）都拦，删掉等于回到没装转发的 .git/hooks
const CONFIG_READ = new Set(['--get', '--get-all', '--get-regexp', 'get', '-l', '--list', 'list', '--show-origin', '--show-scope']);
export function hooksPathWrite(sub, args) {
  if (sub !== 'config') return null;
  const at = args.findIndex(a => a.toLowerCase() === 'core.hookspath');
  if (at < 0 || args.some(a => CONFIG_READ.has(a)) && !args.some(a => /^(?:--unset|--unset-all|unset|set|--replace-all|--add)$/.test(a))) return null;
  if (args.some(a => /^(?:--unset|--unset-all|unset)$/.test(a))) return '删掉 core.hooksPath';
  const value = args[at + 1];
  if (value === undefined || /(?:^|\/)scripts\/hooks\/?$/.test(value)) return null; // 只写键名是读
  return `把 core.hooksPath 改成 ${value ?? '（没写值）'}`;
}

// 实际生效的钩子目录（不看命令行，看仓库配置）：仓库带着 scripts/hooks 下的转发钩子，生效的目录里就必须有同名、可执行的钩子；
// 先用 git config 改成 /dev/null、空目录或删掉（回到 .git/hooks）再推送的写法在这里拦下。指向主目录的 scripts/hooks
// （Claude Code 工作树的 config.worktree 常这样写）放行。不在仓库里、git 出错都不拦
export function defaultHooksDrift(dir, sub) {
  const hook = sub === 'push' ? 'pre-push' : 'commit-msg';
  const top = git(dir, ['rev-parse', '--show-toplevel'])?.trim();
  // 算不算带转发的仓库：当前提交里登记着、或工作区里有 scripts/hooks/<钩子>。只看工作区的话，先删掉转发文件再推就绕过了（第 4 轮 P1-08）
  const tracked = git(dir, ['cat-file', '-e', `HEAD:scripts/hooks/${hook}`]) !== null;
  if (!top || (!tracked && !fs.existsSync(path.join(top, 'scripts', 'hooks', hook)))) return null;
  const set = git(dir, ['config', '--get', 'core.hooksPath'])?.trim() || '';
  const dirNow = set ? path.resolve(top, set.replace(/^~(?=\/)/, os.homedir())) : git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])?.trim();
  try { if (dirNow && fs.statSync(path.join(dirNow, hook)).isFile()) { fs.accessSync(path.join(dirNow, hook), fs.constants.X_OK); return null; } } catch {}
  return `仓库生效的钩子目录是 ${set || '默认的 .git/hooks'}，里面没有可执行的 ${hook}，转发钩子的检查不会跑。改回：git config core.hooksPath scripts/hooks`;
}

// gh pr create 开的是哪个分支：--head / -H 写了就用它（owner:branch 取冒号后面），没写就是当前分支
function prHead(tokens) {
  for (let i = 3; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--head' || t === '-H') return tokens[i + 1] ?? null;
    if (t.startsWith('--head=')) return t.slice('--head='.length);
  }
  return undefined;
}
const branchOf = ref => String(ref).replace(/^refs\/heads\//, '').replace(/^[^:]*:/, '');

// 要合并的是哪个 PR、锁定哪个版本（head）：gh pr merge [<号|链接|分支>] [--repo R] --match-head-commit <版本>；
// gh api 调合并接口（-X PUT repos/<仓库>/pulls/<号>/merge -f sha=<版本>）；合并执行器 merge_act.py auto <仓库>#<号>@<版本>
// （前面可以是 python 加解释器参数、uv run）。不是合并命令返回 null；gh pr merge 没写号时 pr 为 null（合并当前分支的 PR）；
// gh api graphql 调合并返回 { graphql: true }。
const MERGE_MUTATION = /mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest/;
const GH_MERGE_VALUE = new Set(['--repo', '-R', '--subject', '-t', '--body', '-b', '--body-file', '-F', '--match-head-commit', '--author-email', '-A']);
export function mergeTarget(tokens) {
  if (tokens.length >= 3 && path.basename(tokens[0]) === 'gh' && tokens[1] === 'pr' && tokens[2] === 'merge') {
    let pr = null, repo = null, head = null, auto = false;
    for (let i = 3; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--auto' || /^--auto=(?!false$|0$)/i.test(t)) auto = true; // --auto、--auto=true 都是自动合并，--auto=false 不是（第 4 轮 P1-10）
      if (t === '--repo' || t === '-R') repo = tokens[i + 1] ?? null;
      else if (t.startsWith('--repo=')) repo = t.slice('--repo='.length);
      else if (t === '--match-head-commit') head = tokens[i + 1] ?? null;
      else if (t.startsWith('--match-head-commit=')) head = t.slice('--match-head-commit='.length);
      if (GH_MERGE_VALUE.has(t)) i += 1;
      else if (!t.startsWith('-') && pr === null) pr = t;
    }
    return auto ? { auto: true } : { pr, repo, head };
  }
  if (tokens.length >= 3 && path.basename(tokens[0]) === 'gh' && tokens[1] === 'api') {
    // GraphQL 的 mergePullRequest 认不出是哪个 PR、锁不了版本：一律当合并拦下，改用 gh pr merge（#214 第 2 轮 P1-08）。
    // 查询写在文件里（-F query=@x.graphql、--input x）的返回 files，由 decide 读出来看；写在变量、命令替换里的看不到内容，也拦（第 3 轮）
    if (tokens[2] === 'graphql') {
      if (tokens.some(t => MERGE_MUTATION.test(t))) return { graphql: true };
      const files = [];
      let opaque = false;
      tokens.forEach((t, i) => {
        if (t === '--input') files.push(tokens[i + 1] ?? '');
        else if (t.startsWith('--input=')) files.push(t.slice('--input='.length));
        const v = ['-f', '-F', '--field', '--raw-field'].includes(t) ? tokens[i + 1] : (t.match(/^--(?:raw-)?field=(.*)$/) || [])[1];
        const m = String(v ?? '').match(/^query=([\s\S]*)$/);
        if (!m) return;
        if (m[1].startsWith('@')) files.push(m[1].slice(1));
        else if (/\$\(|`|^\$\{?\w+\}?$/.test(m[1])) opaque = true;
      });
      if (opaque || files.length) return { graphqlInput: { files, opaque } };
      return null;
    }
    const hit = tokens.slice(2).map(t => t.replace(/^\/+/, '').match(/^repos\/([^/\s]+\/[^/\s]+)\/pulls\/(\d+)\/merge\/?$/)).find(Boolean);
    const method = tokens.findIndex(t => t === '-X' || t === '--method');
    const put = tokens.some(t => /^(?:-X|--method=)PUT$/i.test(t)) || (method > 0 && /^PUT$/i.test(tokens[method + 1] || ''));
    // 合并接口的 sha 参数（-f / -F / --field / --raw-field sha=…）：GitHub 只在 PR 当前版本等于它时才合
    let head = null;
    tokens.forEach((t, i) => {
      const v = ['-f', '-F', '--field', '--raw-field'].includes(t) ? tokens[i + 1] : (t.match(/^--(?:raw-)?field=(.*)$/) || [])[1];
      const m = String(v ?? '').match(/^sha=(.*)$/);
      if (m) head = m[1];
    });
    if (hit && put) return { repo: hit[1], pr: hit[2], head };
  }
  // 只认真去跑它的写法：前面只能是 python（带解释器参数，如 -B、-u）、uv run（带它的参数）；echo 里提到它不算
  const at = tokens.findIndex(t => path.basename(t) === 'merge_act.py');
  const runs = at >= 0 && tokens.slice(0, at).every((t, i) => /^python[\d.]*$/.test(path.basename(t)) || (t === 'uv' && i === 0) || (t === 'run' && tokens[i - 1] === 'uv') || t.startsWith('-'));
  if (runs && tokens[at + 1] === 'auto') {
    // 参数前后都能写（auto --wait 60 仓库#号@版本）；版本写成变量的也认出来，交给 lockReason 说清怎么改（#357 审查 P2-05）
    const m = tokens.slice(at + 2).map(t => t.match(/^([^#\s]+)#(\d+)(?:@(.+))?$/)).find(Boolean);
    if (m) return { repo: m[1], pr: m[2], head: m[3] ?? null };
  }
  return null;
}

// 「cd 目录 && git push」：后面几段在 cd 进去的目录里判断（Claude 常这样写，会话目录未必是要推的仓库）。
// 只有解析出真实存在的目录才切换；目标含变量或命令替换（$、反引号）、回上一个目录、目录不存在时照旧用原来的目录，
// 不然「当前在 main 上强推」会因为找不到分支而放行（审查意见，#77）。
function cdTarget(tokens, cwd) {
  if (tokens[0] !== 'cd') return undefined;
  const arg = tokens.slice(1).find(t => !t.startsWith('-') || t === '-');
  if (arg === '-' || (arg && /[$`]/.test(arg))) return cwd;
  const dir = !arg || arg === '~' ? os.homedir() : path.resolve(cwd || '.', arg.startsWith('~/') ? path.join(os.homedir(), arg.slice(2)) : arg);
  try {
    return fs.statSync(dir).isDirectory() ? dir : cwd;
  } catch {
    return cwd;
  }
}

// 每条命令可能在哪些目录里执行。cd 在条件、循环、括号里时不一定执行过、也不一定带得出来：里面照 cd 之后的算，
// 出来以后「进去之前」和「里面到过的」都留着，后面的命令两边各查一遍，有一边该拦就拦（#270 审查 P1-02）。
// 子 shell `( … )` 里的 cd 一定带不出来，出来就回到进去之前。`a && cd b` 在这一串 && 里照 cd 之后的算，
// 这一串结束后两边都留着（a 失败时没有 cd）。from 是进来时可能在的几个目录。
function withDirs(text, from) {
  const union = (...lists) => [...new Set(lists.flat())];
  const out = [];
  const stack = [];
  let dirs = from;
  let skipped = null; // 这一串 && 里 cd 之前的目录
  for (const e of flow(text)) {
    if (skipped && !(e.type === 'cmd' && e.op === '&&')) {
      dirs = union(dirs, skipped);
      skipped = null;
    }
    if (e.type === 'open') stack.push({ before: dirs, seen: [] });
    else if (e.type === 'branch') {
      const top = stack.at(-1);
      top.seen = union(top.seen, dirs);
      dirs = e.through ? union(top.before, dirs) : top.before; // case 的 ;& 会接着跑下一个分支
    } else if (e.type === 'close') {
      const top = stack.pop();
      dirs = e.kind === '(' ? top.before : union(top.before, top.seen, dirs);
    } else {
      out.push({ segment: e.seg, dirs });
      const tokens = stripWrappers(tokenize(e.seg));
      if (tokens[0] === 'cd') {
        const moved = dirs.map(d => cdTarget(tokens, d));
        // 放到后台的整串（cd y && … &）同样：串里照 cd 之后算，出来带不回来
        if (e.op === '&&' || e.bg) skipped = union(skipped || [], dirs);
        // `x || cd y`：前面成功时不会 cd；`cd y | …`、`… | cd y` 在子 shell 里切，带不出来
        dirs = union(e.op === '||' || e.op === '|' || e.next === '|' ? dirs : [], moved);
      }
    }
  }
  return out;
}

function leakReason(verb, src, leak) {
  const list = leak.commits.slice(0, 5).map(c => `  ${c.short} ${c.subject}`);
  if (leak.commits.length > 5) list.push(`  ……另有 ${leak.commits.length - 5} 个`);
  return [
    `已拦下：${verb} ${src} 带着本地 ${leak.base} 上 ${leak.commits.length} 个还没推到 origin/${leak.base} 的提交（本地 ${leak.base} 一共领先 ${leak.unpushed} 个）：`,
    ...list,
    `推上去会把这些提交一起公开；它们多半是别的会话提交了没推的（2026-10-27 就这样把受限内容推上了 GitHub）。《工程流程》第 1 节：分支从 origin/main 拉，不从本地 main 拉。正确做法二选一：`,
    `① 从 origin/${leak.base} 重新拉分支：git fetch origin && git switch -c <新分支> origin/${leak.base}，再把自己的提交 cherry-pick 过去；`,
    `② 先确认这些提交可以公开：把上面的标题列给常浩，他回“推”后先推 ${leak.base}（《工程流程》第 5 节第 1 步），再推这个分支。`,
  ].join('\n');
}

// 返回 { decision: 'deny', reason } 或 null（不管）。deny：强推或删除 main/master；推送会带出本地 main 没推的提交（#76）。
// currentBranch(dir) 用来判断没写分支名、或写 HEAD 时推的是哪个分支；leakedCommits(dir, src) 查 src 带着本地 main 的哪些没推的提交。
// 只看真正会执行的命令（挂起 8，2026-11-20）：heredoc 正文、引号里的提交说明和 PR 正文是文本，里面写着 git push -f 也不拦。
// 藏在里面照样会执行的，一层层往里看（#344）：命令替换、bash -c 的脚本、喂给 shell 的 heredoc（cat <<EOF | bash、bash <<EOF），
// 还有收尾词没加引号的 heredoc 正文里的命令替换。到第 DEEPEST 层还有，就不管引号粗切一遍
// 仍然看不见的：命令名整个装在变量里（$G push …）、eval、喂给 bash 的 <<<。真实命令里没有推送和合并这么写，靠猜会误拦别的脚本
const DEEPEST = 8;
export function decide(command, { cwd, currentBranch = defaultCurrentBranch, leakedCommits = defaultLeakedCommits, checkMerge = defaultCheckMerge, hooksDrift = defaultHooksDrift } = {}) {
  // 同一处会从几条路走到（两种读法、几个目录、bash -c "…$( … )…"），查过的不再查：核对一次合并最多 27 秒，核对两次就超时放行了
  [currentBranch, leakedCommits, checkMerge, hooksDrift] = [currentBranch, leakedCommits, checkMerge, hooksDrift].map(once);
  const feeds = once(opener => [opener, unclosed(opener)].some(line => segments(line).some(feedsShell)));
  const seen = new Set();
  const todo = []; // 排队看，外层看完再看里层：同一段只看头一遍，那一遍套得最浅，往里看得最深
  const add = (code, from, env, depth, whole) => { // whole：完整的脚本，heredoc 还没拆走
    const key = JSON.stringify([code, from, env, whole]);
    if (!seen.has(key)) todo.push({ code, from, env, depth, whole });
    seen.add(key);
  };
  add(command, [cwd], false, 0, true);
  for (const { code, from, env, depth, whole } of todo) {
    const last = depth === DEEPEST;
    const { text, bodies } = whole && !last ? splitHeredocs(code) : { text: code, bodies: [] };
    const envConfig = env || GIT_CONFIG_ENV.test(text);
    for (const doc of bodies) for (const inner of [...(feeds(doc.opener) ? [doc.body] : []), ...heredocSubstitutions(doc)]) add(inner, from, envConfig, depth + 1, true);
    for (const { segment, dirs } of withDirs(last ? `${text}\n(` : text, from)) { // 补一个收不了尾的括号，flow 就会粗切
      const all = readings(segment);
      for (const tokens of all) for (const dir of dirs) {
        const hit = judge(tokens, dir, envConfig, tokens === all.at(-1));
        if (hit) return hit;
      }
      if (last) continue;
      for (const inner of substitutions(segment)) add(inner, dirs, envConfig, depth + 1, false);
      for (const inner of all.flatMap(shellScript)) add(inner, dirs, envConfig, depth + 1, true);
    }
  }
  return null;

  function judge(tokens, dirNow, envConfig, exact) {
    const merging = mergeTarget(tokens);
    const GRAPHQL_DENY = '已拦下合并：GraphQL 合并接口认不出 PR、锁不了版本，没法做合并前核对。改用 gh pr merge <号> --match-head-commit <完整 SHA>，或交合并执行器';
    if (merging?.graphql) return { decision: 'deny', reason: GRAPHQL_DENY };
    if (merging?.auto) return { decision: 'deny', reason: '已拦下合并：--auto 自动合并要等以后才真正合，合的可能是之后推上来、没经过合并前核对的版本。等检查过了再用 gh pr merge <号> --match-head-commit <完整 SHA> 直接合，或交合并执行器（它会在每次真正合并前重新核对）' };
    if (merging?.graphqlInput) {
      const { files, opaque } = merging.graphqlInput;
      const read = f => { try { return fs.readFileSync(path.resolve(dirNow || '.', f), 'utf8'); } catch { return null; } };
      const texts = files.map(read);
      if (opaque || texts.some(t => t === null)) return { decision: 'deny', reason: '已拦下：这条 GitHub GraphQL 请求的查询写在变量、命令替换或读不到的文件里，看不出是不是合并。把查询直接写在命令里；要合并改用 gh pr merge <号> --match-head-commit <完整 SHA>' };
      if (texts.some(t => MERGE_MUTATION.test(t))) return { decision: 'deny', reason: GRAPHQL_DENY };
      return null;
    }
    if (merging) {
      let reason;
      try { reason = checkMerge({ dir: dirNow, ...merging }); } catch (err) { reason = `合并前核对出错（${err.message}），这次不放行`; }
      if (reason) return { decision: 'deny', reason: `已拦下合并：${reason}` };
      return null;
    }
    // gh pr create：开 PR 的分支带着本地 main 没推的提交就拒绝（gh 会顺手把分支推上去）
    if (tokens.length >= 3 && path.basename(tokens[0]) === 'gh' && tokens[1] === 'pr' && tokens[2] === 'create') {
      const head = prHead(tokens);
      const src = head ? branchOf(head) : currentBranch(dirNow);
      if (!src || src === 'HEAD' || isProtected(src)) return null;
      const leak = leakedCommits(dirNow, src);
      if (leak?.commits.length) return { decision: 'deny', reason: leakReason('要开 PR 的', src, leak) };
      return null;
    }
    const git = gitArgs(tokens);
    if (git && (skipsHooks(git.sub, git.args, git.configs) || (envConfig && ['push', 'commit'].includes(git.sub)))) return { decision: 'deny', reason: NO_VERIFY_REASON };
    const write = exact && git && hooksPathWrite(git.sub, git.args); // 读配置常带 2>/dev/null，只有准的那种读法不会把它当成要写的值
    if (write) return { decision: 'deny', reason: `已拦下：${write}，之后推送、提交就不跑仓库的转发钩子（规则检查和测试）。装钩子用 git config core.hooksPath scripts/hooks；确需改别处请常浩本人在终端里操作。` };
    if (git && (git.sub === 'push' || git.sub === 'commit')) {
      const drift = hooksDrift(git.dir ? path.resolve(dirNow || '.', git.dir) : dirNow, git.sub);
      if (drift) return { decision: 'deny', reason: `已拦下：${drift}` };
    }
    if (!git || git.sub !== 'push') return null;
    const where = git.dir ? path.resolve(dirNow || '.', git.dir) : dirNow;
    let here;
    const branchHere = () => (here === undefined ? (here = currentBranch(where)) : here);
    const { force, del, all, tags, refspecs } = parsePush(git.args);
    const sources = []; // 推到非 main/master 的来源，下面查有没有带出本地 main 没推的提交
    for (const spec of refspecs) {
      const plus = spec.startsWith('+');
      const body = plus ? spec.slice(1) : spec;
      let dst = body.includes(':') ? body.slice(body.indexOf(':') + 1) : body;
      const viaHead = dst === 'HEAD';
      if (viaHead) dst = branchHere() || 'HEAD';
      const deleting = body.startsWith(':') || del;
      if (!isProtected(dst)) {
        if (!deleting) sources.push(body.includes(':') ? body.slice(0, body.indexOf(':')) : body);
        continue;
      }
      if (force || plus)
        return { decision: 'deny', reason: `已拦下：强推到 ${dst}。《工程流程》第 3 节规定不 force push main/master；要改 main 请走 PR。确有必要请常浩本人在终端里操作。` };
      if (deleting)
        return { decision: 'deny', reason: `已拦下：删除远端 ${dst} 分支。这是不可逆操作，请常浩本人在终端里操作。` };
    }
    if (force && all)
      return { decision: 'deny', reason: '已拦下：带强推的 --all / --mirror 会一起强推 main/master。请只推当前分支。' };
    if (refspecs.length === 0) {
      const branch = branchHere();
      if (branch && isProtected(branch) && force)
        return { decision: 'deny', reason: `已拦下：当前在 ${branch} 分支上强推。《工程流程》第 3 节规定不 force push main/master。` };
      if (branch && branch !== 'HEAD' && !isProtected(branch) && !all && !tags && !del) sources.push(branch);
    }
    // --all / --mirror 会连 main 一起推，那是「推 main」，不归这一条；分离头指针（HEAD 指不到分支）不拦
    for (const src of all ? [] : sources) {
      if (!src || (src === 'HEAD' && branchHere() === 'HEAD')) continue;
      const leak = leakedCommits(where, src);
      if (leak?.commits.length) return { decision: 'deny', reason: leakReason('要推的', src, leak) };
    }
    return null;
  }
}

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir || '.', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
  } catch {
    return null;
  }
}

function defaultCurrentBranch(dir) {
  return git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() ?? null;
}

// 本地 main（没有 main 时看 master）比 origin 多的提交里，src 带着的那些。
// 返回 { base, unpushed, commits: [{ short, subject }] }；没有这个分支或 origin 上没有对应分支、git 出错，返回 null（不拦）。
export function defaultLeakedCommits(dir, src) {
  for (const base of ['main', 'master']) {
    if (git(dir, ['rev-parse', '--verify', '-q', `refs/heads/${base}`]) === null) continue;
    if (git(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}`]) === null) return null;
    const ahead = git(dir, ['log', '--format=%H%x09%h%x09%s', `refs/remotes/origin/${base}..refs/heads/${base}`]);
    if (ahead === null) return null;
    const unpushed = ahead.split('\n').filter(Boolean).map(l => {
      const [hash, short, ...rest] = l.split('\t');
      return { hash, short, subject: rest.join('\t') };
    });
    if (!unpushed.length) return { base, unpushed: 0, commits: [] };
    const inSrc = git(dir, ['rev-list', `refs/remotes/origin/${base}..${src}`, '--']);
    if (inSrc === null) return null;
    const set = new Set(inSrc.split('\n').filter(Boolean));
    return { base, unpushed: unpushed.length, commits: unpushed.filter(c => set.has(c.hash)).map(({ short, subject }) => ({ short, subject })) };
  }
  return null;
}

// 要合并的 PR 在本机哪个目录：当前目录就是那个仓库就用它，不然按数字分身的项目名册（projects.json 的 github、path）找
const ROSTER = () => process.env.AGENT_KIT_ROSTER || path.join(os.homedir(), 'Documents/ChatGPT/个人/work/digital-twin/projects.json');
export function repoDir(full, dir) {
  try {
    const top = gitIn(dir || '.')('rev-parse', '--show-toplevel').trim();
    if (repoId(gitIn(top), top).toLowerCase() === full.toLowerCase()) return top;
  } catch {}
  try {
    const hit = (JSON.parse(fs.readFileSync(ROSTER(), 'utf8')).projects || []).find(p => String(p.github || '').toLowerCase() === full.toLowerCase());
    if (hit?.path) return hit.path.replace(/^~(?=\/)/, os.homedir());
  } catch {}
  return null;
}

// 核对和合并之间 PR 可能又被推了新提交：合并命令必须锁定核对的那个完整版本，GitHub 只在 PR 仍是这个版本时才合（#214 审查 P1-10）
export function lockReason(head, current) {
  if (!head) return '合并命令没有锁定版本，核对完到真正合并之间 PR 可能又被推了新提交。gh pr merge 加 --match-head-commit <完整 SHA>；gh api 合并接口加 -f sha=<完整 SHA>；合并执行器写成 <仓库>#<号>@<完整 SHA>';
  if (/[$`]/.test(head)) return `合并命令的版本写成了 ${head}：钩子在命令执行前只看得到字面，看不到变量和子命令的值。先确认审查通过的就是 PR 当前版本，再把它原样写进命令：${current}`;
  if (!/^[0-9a-f]{40}$/.test(head)) return `合并命令锁定的版本 ${head} 不是完整的 40 位 SHA，写完整的 PR 当前版本 ${current}`;
  if (head !== current) return `合并命令锁定的版本 ${head.slice(0, 7)} 不是 PR 当前版本 ${String(current).slice(0, 7)}：PR 又有了新提交，按新版本重新核对、生成改动清单后再合`;
  return null;
}

// 读 PR 的版本和正文，到本地仓库里交给 change-guard.mjs merge-check（和合并执行器同一个命令行入口）重算。
// 仓库只写短名（合并执行器的写法）时按当前 gh 账号补全。时间上限（#214 第 3、4 轮 P2-04）：联网（gh 读 PR、git fetch）共用
// 20 秒（单次 gh 最多 8 秒）；整个核对 27 秒内必须算完，重算放在子进程里跑、到点就杀掉，hook 总超时 30 秒（tools/install.mjs）。
// 读不到、找不到本地仓库、到点没算完都拦下，合并宁可拦错
export const NET_BUDGET = 20000;
export const TOTAL_BUDGET = 27000;
const NET_ERROR = /\bEOF\b|timed? ?out|ETIMEDOUT|connection (?:reset|refused)|TLS handshake|no such host|network is unreachable|dial tcp/i;
const CHANGE_GUARD = fileURLToPath(new URL('../git-hooks/change-guard.mjs', import.meta.url));
export function runMergeCheck(dir, pr, netDeadline, hardDeadline) {
  const left = hardDeadline - Date.now();
  if (left < 1000) return '合并前核对的时间预算用完了（读 PR 太慢），这次不放行，稍后再合';
  try {
    execFileSync(process.execPath, [CHANGE_GUARD, 'merge-check', '--dir', dir, '--deadline', String(netDeadline)], { input: JSON.stringify(pr), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: left });
    return null;
  } catch (err) {
    if (err.status === 1) return String(err.stdout || '').trim() || '合并前核对没通过';
    if (err.signal) return `合并前核对 ${Math.round(left / 1000)} 秒内没算完，这次不放行：改动太大的先拆小，或交合并执行器（它不受这个时间上限）`;
    return `合并前核对出错（${String(err.stderr || err.message).trim().split('\n')[0]}），这次不放行`;
  }
}
// start 是整个钩子开始的时刻：一条命令里合几个 PR 也共用一份预算，各算各的会超过 hook 总超时（#357 审查 P2-01）
export function defaultCheckMerge({ dir, repo, pr, head }, start = Date.now()) {
  const deadline = start + NET_BUDGET;
  const gh = args => {
    const left = Math.min(8000, deadline - Date.now());
    if (left < 500) throw new Error('联网时间预算用完');
    return execFileSync('gh', args, { cwd: dir || '.', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: left });
  };
  // 断网再读一次，仍在同一份时间预算里；别的报错（没这个 PR、没权限）不重试
  const read = args => {
    try { return gh(args); } catch (err) {
      if (!NET_ERROR.test(String(err.stderr || err.message))) throw err;
      return gh(args);
    }
  };
  let full = repo;
  let p;
  try {
    if (repo && !repo.includes('/')) full = JSON.parse(read(['repo', 'view', repo, '--json', 'nameWithOwner'])).nameWithOwner;
    p = JSON.parse(read(['pr', 'view', ...(pr ? [pr] : []), '--json', 'number,body,headRefOid,baseRefOid,baseRefName,url', ...(full ? ['--repo', full] : [])]));
  } catch (err) {
    logEvent({ event: 'merge-denied', repo: full || path.basename(dir || '.'), pr: Number(pr) || undefined, reason: '读不到 PR' });
    return `读不到要合并的 PR（${String(err.stderr || err.message).trim().split('\n')[0]}），没法核对改动。确认 gh 能用、PR 号对，再交合并`;
  }
  full = full || (String(p.url).match(/github\.com\/([^/]+\/[^/]+)\/pull\//) || [])[1];
  const local = full && repoDir(full, dir);
  const pre = lockReason(head, p.headRefOid) || (!local ? `本机找不到 ${full || '这个 PR 的仓库'} 的目录（当前目录不是它，项目名册里也没有），没法核对改动。到那个仓库的目录里再合并` : null);
  if (pre) {
    logEvent({ event: 'merge-denied', repo: full || path.basename(dir || '.'), pr: p.number, head: p.headRefOid, reason: pre.slice(0, 200) });
    return pre;
  }
  return runMergeCheck(local, { ...p, repo: full }, deadline, start + TOTAL_BUDGET); // 子进程自己记 merge-checked / merge-denied
}

// Claude 和 Codex 输出同一种 deny（hook 只拒绝，不输出 ask；Codex 的 PreToolUse 本来也不支持 ask）。
export function hookOutput(result) {
  if (!result) return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision,
      permissionDecisionReason: result.reason,
    },
  });
}

if (isEntry(import.meta.url)) {
  try {
    const started = Date.now();
    const input = parseJson(readStdin()) || {};
    const command = input.tool_input?.command;
    if (typeof command === 'string') {
      const out = hookOutput(decide(command, { cwd: input.cwd, checkMerge: o => defaultCheckMerge(o, started) }));
      if (out) process.stdout.write(out);
    }
  } catch (err) {
    process.stderr.write(`agent-kit guard-git 出错，本次未拦截：${err.message}\n`);
    process.exitCode = 1;
  }
}
