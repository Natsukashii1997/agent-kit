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
// 跳过钩子（复盘 P6，2026-11-20）：git push --no-verify、git commit --no-verify / -n 一律拒绝，钩子是各仓库的必经检查。
// 全局暂停（#211）：状态目录里有 autonomy.paused 时，经 Bash 的落地动作一律拒绝。判断办法是「认得出是只读的才放行」：
//   git：push 拒绝，别的子命令不管。
//   gh：只放行认得的命令组里的只读动词（view、list、status、diff、checks、download、watch、checkout、clone 等，含 repo autolink list 这类
//     两层的）；别的动词、gh extension exec / install / upgrade、认不出的命令组（扩展和别名）一律拒绝。gh api 的 GET 放行，非 GET 拒绝；
//     graphql 只有命令行里写着完整的 query、又没有 --input 和 @文件 的才放行，看不到请求体的一律拒绝。
//   其余命令：除了一小批只读文本命令（echo、cat、grep、ls 等，参数只是文字），只要参数里出现落地入口就拒绝，不猜哪个参数是脚本：
//     merge_act.py（交合并执行器）、install.mjs / global-instructions.mjs 加 --apply（装机）、npm / pnpm / yarn / bun 加 publish、
//     launchctl 装载、owner-ledger.mjs 加 resume 和删开关文件（会话自己解除暂停）。所以 /usr/bin/env node …、node -r x …、
//     python3 -W ignore …、corepack pnpm publish、npx 这些启动方式都拦得住。
// 开关读不出时按暂停处理。同一条命令里先 pause 再做落地动作的（包括 pause 写在 bash -c 或喂给 shell 的 heredoc 里），后面几段也按暂停算。
// 边界：只在每次 Bash 调用开始前查一次，别的会话中途按下暂停，已经在跑的那一条长命令不会被打断，下一条才拦；
// 只管 Bash，Edit / Write 和各种连接器工具（GitHub、飞书等）不经过这里；不分析脚本内容，脚本里调 git、curl 直接打接口、
// python -c 删文件都拦不住。恢复由常浩本人在终端做。
// 出错时不拦（退出码 1，hook 默认放行），只往 stderr 写原因；`node tools/doctor.mjs` 会自检这个 hook。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, pauseNote, PAUSE_FILE, readStdin, segments, splitHeredocs, stripWrappers, tokenize } from './lib/common.mjs';

const PROTECTED = new Set(['main', 'master']);
const isProtected = ref => PROTECTED.has(String(ref).replace(/^refs\/heads\//, ''));

// git 的全局选项：跳过它们才能找到子命令（git -C <目录> push …）
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function gitArgs(tokens) {
  if (!tokens.length || path.basename(tokens[0]) !== 'git') return null;
  let i = 1;
  let dir = null;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const tok = tokens[i];
    if (tok === '-C') dir = tokens[i + 1];
    if (GIT_OPTS_WITH_VALUE.has(tok)) i += 2;
    else i += 1;
  }
  return { sub: tokens[i], args: tokens.slice(i + 1), dir };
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

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
// 这一段是不是从标准输入读命令的 shell（bash、sh -s；bash -c "…" 读的是参数，不算）
const REDIRECT = /\d*(?:<<-?|<<<|>>|<|>)&?[ \t]*(?:'[^']*'|"[^"]*"|[^\s<>]+)/g;
const feedsShell = seg => {
  const t = stripWrappers(tokenize(seg.replace(REDIRECT, ' ')));
  return t.length > 0 && SHELLS.has(path.basename(t[0])) && !t.slice(1).some(a => /^-[a-z]*c[a-z]*$/.test(a)) && !t.slice(1).some(a => !a.startsWith('-'));
};

// 跳过仓库钩子：git push --no-verify、git commit --no-verify / -n（commit 的 -n 就是 --no-verify；push 的 -n 是演练，不管）。
// 各仓库的 pre-push、commit-msg 钩子是必经检查（复盘 P6，常浩 2026-11-20 批），一句 --no-verify 就能绕过，所以拦下
export function skipsHooks(sub, args) {
  if (sub !== 'push' && sub !== 'commit') return false;
  for (const a of args) {
    if (a === '--') break;
    if (a === '--no-verify') return true;
    if (sub === 'commit' && /^-[a-zA-Z]+$/.test(a) && a.includes('n')) return true;
  }
  return false;
}
const NO_VERIFY_REASON = '已拦下：--no-verify 会跳过仓库的提交前、推送前检查（规则检查和测试）。检查不过就修到过；钩子本身有问题就修钩子。确需跳过请常浩本人在终端里操作。';

// 这条命令是不是落地动作（会把改动送出本机、合进主线、装到本机运行环境或发布出去），或是在解除暂停：返回动作名，不是返回 null
const GH_READ = new Set(['view', 'list', 'status', 'diff', 'checks', 'download', 'watch', 'checkout', 'clone', 'verify', 'verify-asset', 'logs', 'get', 'check', 'item-list', 'field-list']);
// 只动本机配置或只读的命令组，整组放行
const GH_LOCAL = new Set(['auth', 'search', 'browse', 'help', 'version', 'completion', 'status', 'config', 'alias', 'attestation']);
// gh 自带的、会碰远端的命令组；不在这两张表里的是扩展或别名，执行的是什么看不出来
const GH_GROUPS = new Set(['pr', 'issue', 'release', 'workflow', 'run', 'repo', 'label', 'secret', 'variable', 'gist', 'cache', 'ruleset', 'project', 'codespace', 'org', 'gpg-key', 'ssh-key', 'extension', 'api']);
// 下面还有一层子命令的：gh repo autolink list
const GH_NESTED = new Set(['autolink', 'gitignore', 'license', 'deploy-key']);
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
// gh api 用的 HTTP 方法：-X / --method 写了就用它；没写时带 -f / -F / --field / --raw-field / --input 的 gh 默认 POST，其余 GET
function ghApiMethod(args) {
  let method = null;
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-X' || a === '--method') method = args[++i];
    else if (a.startsWith('--method=')) method = a.slice(9);
    else if (/^-X./.test(a)) method = a.slice(2);
    else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(a) || /^--(?:field|raw-field|input)=|^-[fF]./.test(a)) body = true;
  }
  return String(method || (body ? 'POST' : 'GET')).toUpperCase();
}
// graphql 的请求体能不能从命令行确认是只读查询：有内联的 query=…（以 query 或 { 开头、没有 mutation），而且没有 --input、没有 query=@文件
function graphqlReadOnly(rest) {
  if (rest.some(a => a === '--input' || a.startsWith('--input='))) return false;
  const queries = rest.map(a => a.replace(/^(?:--(?:raw-)?field=|-[fF])/, '')).filter(a => /^query=/.test(a)).map(a => a.slice(6).trim());
  return queries.length > 0 && queries.every(q => !q.startsWith('@') && /^(?:query\b|\{)/.test(q) && !/\bmutation\b/.test(q));
}
function ghAction(tokens) {
  // 去掉开头的全局选项（-R o/r 的值一起跳过），剩下「命令组 动词 …」
  const words = [];
  for (let i = 1; i < tokens.length; i++) {
    if (GH_VALUE_FLAGS.has(tokens[i])) i++;
    else if (!tokens[i].startsWith('-')) words.push(tokens[i]);
  }
  const [group, verb, sub] = words;
  if (!group || GH_LOCAL.has(group)) return null;
  if (!GH_GROUPS.has(group)) return 'gh 扩展或别名（看不出它会做什么）';
  if (group === 'api') {
    const rest = tokens.slice(tokens.indexOf('api') + 1);
    if (ghApiMethod(rest) === 'GET') return null;
    if (rest.includes('graphql')) return graphqlReadOnly(rest) ? null : 'GitHub 远端写操作（graphql 请求体看不出是只读查询）';
    return rest.some(a => /\/merges?(?:$|[/?])/.test(a)) ? '合并' : 'GitHub 远端写操作';
  }
  if (!verb) return null;
  if (group === 'extension') return ['list', 'search', 'browse'].includes(verb) ? null : verb === 'exec' ? 'gh 扩展（看不出它会做什么）' : '装机（装或改 gh 扩展）';
  const action = GH_NESTED.has(verb) ? sub : verb;
  if (!action || GH_READ.has(action)) return null;
  if (group === 'pr' && verb === 'merge') return '合并';
  if (group === 'pr' && verb === 'create') return '开 PR';
  return group === 'release' ? '发布' : 'GitHub 远端写操作';
}
// 参数只是文字的只读命令：里面出现 merge_act.py、publish 这些字眼不算执行
const TEXT_COMMANDS = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'head', 'tail', 'sed', 'awk', 'wc', 'less', 'more', 'diff', 'find', 'file', 'stat', 'which', 'cd', 'test', '[', 'true', 'git']);
// 除 git、gh 和只读文本命令之外，参数里出现落地入口就算，不猜哪个参数才是被执行的脚本：
// 解释器带值的选项（node -r x、python3 -W ignore）、env、corepack、npx 这些启动方式数不完，认不出就按最坏情况算
function scanned(tokens) {
  if (TEXT_COMMANDS.has(path.basename(tokens[0]))) return null;
  const names = new Set(tokens.map(t => path.basename(t)));
  const has = (...xs) => xs.some(x => names.has(x));
  return { names, has, arg: (...xs) => xs.some(x => tokens.includes(x)) };
}
export function landingAction(tokens) {
  if (!tokens.length) return null;
  const cmd = path.basename(tokens[0]);
  if (gitArgs(tokens)?.sub === 'push') return '推送';
  if (cmd === 'gh') return ghAction(tokens);
  if (['rm', 'mv', 'unlink', 'trash'].includes(cmd) && tokens.some(t => t.includes(PAUSE_FILE))) return '解除暂停';
  const s = scanned(tokens);
  if (!s) return null;
  if (s.has('merge_act.py')) return '交合并执行器';
  if (s.has('install.mjs', 'global-instructions.mjs') && s.arg('--apply')) return '装机';
  if (s.has('owner-ledger.mjs') && s.arg('resume')) return '解除暂停';
  if (s.has('npm', 'pnpm', 'yarn', 'bun') && s.arg('publish')) return '发布';
  if (s.has('launchctl') && s.arg('load', 'bootstrap', 'kickstart', 'enable')) return '装载后台任务';
  if (s.has('gh')) return ghAction(tokens.slice(tokens.findIndex(t => path.basename(t) === 'gh')));
  if (s.has('git') && s.arg('push')) return '推送';
  return null;
}
// 这一段是不是在按下暂停（owner-ledger.mjs pause …）：同一条命令里它后面的几段按暂停算
const startsPause = tokens => {
  const s = scanned(tokens);
  return Boolean(s && s.has('owner-ledger.mjs') && s.arg('pause'));
};
const pausedReason = (act, note) =>
  `已拦下：自主执行已全局暂停（${note || '没写原因'}），暂停期间不推送、不开 PR、不合并、不装机、不发布、不往 GitHub 写任何东西，这条命令是「${act}」。` +
  '停下手上的落地动作，照实告诉常浩做到哪了、还差哪一步，等他回话；常浩点名要做的也一样，请他先恢复。' +
  '恢复只能由常浩本人在终端运行 node tools/owner-ledger.mjs resume，会话不要自己解除。';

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
// paused：全局暂停开关里的说明（没暂停是 null）；暂停时落地动作一律 deny。
// currentBranch(dir) 用来判断没写分支名、或写 HEAD 时推的是哪个分支；leakedCommits(dir, src) 查 src 带着本地 main 的哪些没推的提交。
// state 是整条命令（含 bash -c、喂给 shell 的 heredoc 里的内层命令）共用的：内层按下暂停，外层后面几段也看得到。
export function decide(command, { cwd, currentBranch = defaultCurrentBranch, leakedCommits = defaultLeakedCommits, paused = null, depth = 0, state = { paused } } = {}) {
  // 只看真正会执行的命令（挂起 8，2026-11-20）：heredoc 正文、引号里的提交说明和 PR 正文是文本，
  // 里面写着 git push -f 也不拦。heredoc 喂给 shell 的（cat <<EOF | bash、bash <<EOF）正文就是命令，照样判断。
  const { text, bodies } = splitHeredocs(command);
  if (depth < 3)
    for (const { opener, body } of bodies) {
      if (!segments(opener).some(feedsShell)) continue;
      const inner = decide(body, { cwd, currentBranch, leakedCommits, state, depth: depth + 1 });
      if (inner) return inner;
    }
  let dirNow = cwd;
  for (const segment of segments(text)) {
    const tokens = stripWrappers(tokenize(segment));
    const cdTo = cdTarget(tokens, dirNow);
    if (cdTo !== undefined) {
      dirNow = cdTo;
      continue;
    }
    // bash -c "…"、sh -c "…"：拆出里面那条命令再判断
    if (tokens.length && SHELLS.has(path.basename(tokens[0])) && depth < 3) {
      const i = tokens.findIndex((t, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(t));
      const inner = i > 0 && tokens[i + 1] !== undefined ? decide(tokens[i + 1], { cwd: dirNow, currentBranch, leakedCommits, state, depth: depth + 1 }) : null;
      if (inner) return inner;
      continue;
    }
    if (tokens.length && startsPause(tokens)) state.paused ??= '这条命令里刚按下暂停';
    if (state.paused !== null) {
      const act = landingAction(tokens);
      if (act) return { decision: 'deny', reason: pausedReason(act, state.paused) };
    }
    // gh pr create：开 PR 的分支带着本地 main 没推的提交就拒绝（gh 会顺手把分支推上去）
    if (tokens.length >= 3 && path.basename(tokens[0]) === 'gh' && tokens[1] === 'pr' && tokens[2] === 'create') {
      const head = prHead(tokens);
      const src = head ? branchOf(head) : currentBranch(dirNow);
      if (!src || src === 'HEAD' || isProtected(src)) continue;
      const leak = leakedCommits(dirNow, src);
      if (leak?.commits.length) return { decision: 'deny', reason: leakReason('要开 PR 的', src, leak) };
      continue;
    }
    const git = gitArgs(tokens);
    if (git && skipsHooks(git.sub, git.args)) return { decision: 'deny', reason: NO_VERIFY_REASON };
    if (!git || git.sub !== 'push') continue;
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
  }
  return null;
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
    const input = parseJson(readStdin()) || {};
    const command = input.tool_input?.command;
    if (typeof command === 'string') {
      const out = hookOutput(decide(command, { cwd: input.cwd, paused: pauseNote() }));
      if (out) process.stdout.write(out);
    }
  } catch (err) {
    process.stderr.write(`agent-kit guard-git 出错，本次未拦截：${err.message}\n`);
    process.exitCode = 1;
  }
}
