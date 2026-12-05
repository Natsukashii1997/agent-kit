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
// 合并前核对（agent-kit#210，全局规则「代码库归你」的机器兜底）：交合并执行器（merge_act.py auto）、gh pr merge、
// gh api 调合并接口之前，在本地仓库里按 PR 的真实基线和当前版本重算改动（不信 PR 正文写的结论）：没有测试保护的大改要已补测试，
// 动了原有测试或检查的项要已由另一家模型审过且通过，PR 正文的改动清单要和按当前版本重新生成的一字不差；只动文档的 PR 不要求。
// 合并命令必须锁定核对的那个完整版本（--match-head-commit、-f sha=、@SHA）；自动合并（--auto）、GraphQL 合并接口、
// 看不到内容的 GraphQL 请求（查询写在文件里、变量里）一律拦：自动合并在命令之后才真正合，合的可能是之后推上来的没核对过的版本。
// 判定在 git-hooks/change-guard.mjs 的 mergeCheck。读不到 PR、找不到本地仓库、核对本身出错，一律拦下（合并宁可拦错）；
// 不经会话的合并（飞书卡片、合并官巡视补合）由合并执行器自己调同一个判定。
// 全局暂停（#211）：状态目录里有 autonomy.paused 时，经 Bash 的落地动作一律拒绝。判断办法是「认得出不会落地的才放行」：
//   git：push 拒绝；能让 git 去执行别的程序的写法都拒绝：-c / --config-env / --exec-path 临时配置、不是 git 自带子命令的（别名、外部子命令）、
//     写配置（git config 只放行读）、ext:: 这类外部传输地址、--upload-pack / clone -u / --template 等指定程序的选项、
//     命令前面设的或这条命令里 export 过的 GIT_SSH_COMMAND、GIT_PAGER、EDITOR 等环境变量、rebase --exec、submodule foreach。
//   gh：只放行认得的命令组里的只读动词（view、list、status、diff、checks、download、watch、checkout、clone 等，含 repo autolink list 这类
//     两层的）；别的动词、gh extension（list / search 除外）、gh auth login / logout / refresh、认不出的命令组（扩展、别名、copilot）一律拒绝。
//     gh api 的 GET 放行，非 GET 拒绝；graphql 只有命令行里写着完整的 query、又没有 --input 和 @文件 的才放行。
//   find 带 -exec / -ok / -delete 这类参数、awk 程序里有 system( 或管道、GNU sed 的 e、解释器内联代码（node -e、python3 -c、php -r、deno eval）
//     里有起进程或删改文件的写法：拒绝。xargs、caffeinate 这类包装命令后面的命令按它自己的检查判断；xargs rm 的路径从标准输入来，直接拒绝。
//   rm / mv / unlink / trash / rmdir / ln 指到开关文件、状态目录或它的上级目录的（经已有的符号链接别名也算），或路径带变量看不出指向哪的：拒绝。
//   其余命令：除了一小批只读文本命令（echo、cat、grep、ls 等，参数只是文字），只要参数里出现落地入口就拒绝，不猜哪个参数是脚本：
//     merge_act.py（交合并执行器）、install.mjs / global-instructions.mjs 加 --apply（装机）、npm / pnpm / yarn / bun 加 publish、
//     launchctl 装载、owner-ledger.mjs 加 resume。所以 /usr/bin/env node …、node -r x …、corepack pnpm publish、npx、xargs 这些启动方式都拦得住。
//   命令替换 $( … )、` … `，eval，bash -c，喂给 shell 的 heredoc：里面的命令照样判断，里面按下的暂停外层后面几段也算；嵌套超过三层的暂停时直接拒绝。
// 开关那个位置有东西但读不出（成了目录、开关或状态目录成了指向空处的符号链接等）时按暂停处理。
// 它防的是什么：没收到暂停消息、照常干活的会话。它不是沙箱，下面这些拦不住，硬保证要靠落地点自己读开关（合并执行器 digital-twin#479）：
//   只在每次 Bash 调用开始前查一次，已经在跑的长命令不会被打断；只管 Bash，Edit / Write 和各种连接器工具不经过这里；
//   不分析脚本文件和已有配置的内容：先把命令写进脚本再运行、仓库钩子、git 配置里已有的别名和 pager、curl 直接打接口。恢复由常浩本人在终端做。
// 合并前核对出错一律拦下；其余地方出错时不拦（退出码 1，hook 默认放行），只往 stderr 写原因；`node tools/doctor.mjs` 会自检这个 hook。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, pauseNote, PAUSE_FILE, readStdin, segments, splitHeredocs, stateDir, stripWrappers, substitutions, tokenize } from './lib/common.mjs';
import { fileURLToPath } from 'node:url';
import { gitIn, logEvent, repoId } from '../git-hooks/change-guard.mjs';

const PROTECTED = new Set(['main', 'master']);
const isProtected = ref => PROTECTED.has(String(ref).replace(/^refs\/heads\//, ''));

// git 的全局选项：跳过它们才能找到子命令（git -C <目录> push …）
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function gitArgs(tokens) {
  if (!tokens.length || path.basename(tokens[0]) !== 'git') return null;
  let i = 1;
  let dir = null;
  const configs = []; // git -c 键=值、--config-env 键=变量：只记键名，判断有没有改钩子路径
  while (i < tokens.length && tokens[i].startsWith('-')) {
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

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
// 这一段是不是从标准输入读命令的 shell（bash、sh -s；bash -c "…" 读的是参数，不算）
const REDIRECT = /\d*(?:<<-?|<<<|>>|<|>)&?[ \t]*(?:'[^']*'|"[^"]*"|[^\s<>]+)/g;
const feedsShell = seg => {
  const t = stripWrappers(tokenize(seg.replace(REDIRECT, ' ')));
  return t.length > 0 && SHELLS.has(path.basename(t[0])) && !t.slice(1).some(a => /^-[a-z]*c[a-z]*$/.test(a)) && !t.slice(1).some(a => !a.startsWith('-'));
};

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

// 这条命令是不是落地动作（会把改动送出本机、合进主线、装到本机运行环境或发布出去），或是在解除暂停：返回动作名，不是返回 null。
// 判断办法：认得出不会落地的才放行，认不出的按最坏情况算。它防的是「没收到暂停消息、照常干活的会话」，不是沙箱：
// 写进脚本文件再运行、仓库钩子和 git 配置里已有的内容都不分析（见 docs/授权分级.md 第 5 节）。
const GH_READ = new Set(['view', 'list', 'status', 'diff', 'checks', 'download', 'watch', 'checkout', 'clone', 'verify', 'verify-asset', 'logs', 'get', 'check', 'item-list', 'field-list']);
// 不往 GitHub 远端写东西的命令组（只读，或只动本机配置），整组放行。co 是 pr checkout 的内置简写
const GH_NO_REMOTE_WRITE = new Set(['search', 'browse', 'help', 'version', 'completion', 'status', 'config', 'alias', 'attestation', 'licenses', 'co']);
// gh auth：只读和只动本机的放行；login / logout / refresh 会改远端（撤销令牌、上传 SSH 公钥）
const GH_AUTH_LOCAL = new Set(['status', 'token', 'switch', 'setup-git']);
// gh 自带的、会碰远端的命令组，按动词分只读和写；不在这几张表里的是扩展、别名或会自己执行东西的（copilot），看不出会做什么
const GH_GROUPS = new Set(['pr', 'issue', 'release', 'workflow', 'run', 'repo', 'label', 'secret', 'variable', 'gist', 'cache', 'ruleset', 'project', 'codespace', 'org', 'gpg-key', 'ssh-key', 'extension', 'api', 'auth', 'discussion', 'skill', 'agent-task', 'preview']);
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
  if (!group || GH_NO_REMOTE_WRITE.has(group)) return null;
  if (!GH_GROUPS.has(group)) return 'gh 扩展、别名或会自己执行东西的命令（看不出它会做什么）';
  if (group === 'api') {
    const rest = tokens.slice(tokens.indexOf('api') + 1);
    if (ghApiMethod(rest) === 'GET') return null;
    if (rest.includes('graphql')) return graphqlReadOnly(rest) ? null : 'GitHub 远端写操作（graphql 请求体看不出是只读查询）';
    return rest.some(a => /\/merges?(?:$|[/?])/.test(a)) ? '合并' : 'GitHub 远端写操作';
  }
  if (!verb) return null;
  if (group === 'auth') return GH_AUTH_LOCAL.has(verb) ? null : '改 GitHub 登录状态（会撤销令牌或上传公钥）';
  // extension browse 是能装能删扩展的交互界面，不算只读
  if (group === 'extension') return ['list', 'search'].includes(verb) ? null : verb === 'exec' ? 'gh 扩展（看不出它会做什么）' : '装机（装或改 gh 扩展）';
  const action = GH_NESTED.has(verb) ? sub : verb;
  if (!action || GH_READ.has(action)) return null;
  if (group === 'pr' && verb === 'merge') return '合并';
  if (group === 'pr' && verb === 'create') return '开 PR';
  return group === 'release' ? '发布' : 'GitHub 远端写操作';
}
// git 自带、不会替你执行别的命令的子命令。不在表里的是别名或外部子命令（git -c alias.x='!…' x、git config 里配的别名），看不出会做什么
const GIT_BUILTIN = new Set([
  'add', 'am', 'apply', 'blame', 'branch', 'cat-file', 'check-ignore', 'checkout', 'cherry', 'cherry-pick', 'clean', 'clone', 'commit', 'config', 'describe',
  'diff', 'diff-tree', 'fetch', 'for-each-ref', 'format-patch', 'gc', 'grep', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base', 'mv',
  'name-rev', 'notes', 'pull', 'range-diff', 'rebase', 'reflog', 'remote', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-ref',
  'sparse-checkout', 'stash', 'status', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'version', 'worktree',
]);
// 远程地址写成 <传输程序>::<地址>（ext::sh -c …）时 git 会启动那个外部程序
const GIT_HELPER_URL = /^[A-Za-z][A-Za-z0-9+.-]*::/;
// 让 git 去执行指定程序的选项：fetch / pull / ls-remote 的 --upload-pack，clone 的 -u 和 -c（写进新仓库的配置），--template（新仓库带钩子），grep 的 -O
const GIT_EXEC_OPTS = /^(?:--upload-pack|--receive-pack|--template|--config|--exec|--open-files-in-pager)(?:=|$)|^-O/;
const GIT_CONFIG_READ = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list', '-l', 'get', 'list']);
const GIT_CONFIG_WRITE = /^(?:--(?:add|replace-all|unset|unset-all|rename-section|remove-section|edit)|-e|set|unset|rename-section|remove-section|edit)$/;
function gitAction(tokens) {
  // 临时配置能让任何子命令去执行别的东西（别名、pager、sshCommand），一律不放行
  for (let i = 1; i < tokens.length && tokens[i].startsWith('-'); i++) {
    if (tokens[i] === '-c' || /^--(?:config-env|exec-path)(?:=|$)/.test(tokens[i])) return 'git 带临时配置（-c、--config-env、--exec-path 能让它执行别的命令）';
    if (GIT_OPTS_WITH_VALUE.has(tokens[i])) i++;
  }
  const { sub, args } = gitArgs(tokens);
  if (sub === undefined) return null;
  if (sub === 'push') return '推送';
  if (!GIT_BUILTIN.has(sub)) return 'git 别名或外部子命令（看不出它会做什么）';
  if (sub === 'rebase' && args.some(a => a === '-x' || /^--exec(?:=|$)/.test(a))) return 'git rebase 带 --exec（会执行别的命令）';
  if (sub === 'submodule' && args.includes('foreach')) return 'git submodule foreach（会执行别的命令）';
  if (sub === 'config') {
    // 只放行明确的读：--get、--list 这类，或只写了一个键名；写配置能改它以后执行别的命令的方式（core.sshCommand、alias）
    const positional = args.filter(a => !a.startsWith('-'));
    const read = args.some(a => GIT_CONFIG_READ.has(a)) || (positional.length <= 1 && !args.some(a => GIT_CONFIG_WRITE.test(a)));
    return read && !args.some(a => GIT_CONFIG_WRITE.test(a)) ? null : 'git 改配置（可能改它执行别的命令的方式）';
  }
  if (args.some(a => GIT_HELPER_URL.test(a))) return 'git 远程地址走外部传输程序（ext:: 这类会执行别的命令）';
  if (args.some(a => GIT_EXEC_OPTS.test(a)) || (sub === 'clone' && args.some(a => a === '-u' || a === '-c'))) return 'git 带让它执行指定程序的选项';
  return null;
}
// 删除、移动、改链接会不会动到暂停开关：参数指到开关文件、状态目录或它的上级目录就算；路径里带变量、命令替换的看不出指向哪，也算
const GIT_EXEC_ENV = /^(?:GIT_(?:SSH|SSH_COMMAND|PAGER|EDITOR|SEQUENCE_EDITOR|EXTERNAL_DIFF|ASKPASS|EXEC_PATH|CONFIG_[A-Z0-9_]*|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|TEMPLATE_DIR|PROXY_COMMAND)|PAGER|EDITOR|VISUAL|SSH_ASKPASS)=/;
const PATH_OPS = new Set(['rm', 'mv', 'unlink', 'trash', 'rmdir', 'ln']);
function pauseChain() {
  const chain = new Set();
  const add = file => {
    for (let p = file; ; p = path.dirname(p)) {
      chain.add(p);
      if (p === path.dirname(p)) break;
    }
  };
  const file = path.join(stateDir(), PAUSE_FILE);
  add(path.resolve(file));
  try {
    add(path.join(fs.realpathSync(stateDir()), PAUSE_FILE));
  } catch {}
  return chain;
}
// 路径里已经存在的部分换成真实路径（x 是指向状态目录的符号链接时，x/* 就是状态目录里的东西）；通配符那一段之后的照原样接上
function realish(full) {
  const parts = full.split(path.sep);
  for (let k = parts.length; k > 1; k--) {
    const head = parts.slice(0, k).join(path.sep);
    if (/[*?[]/.test(head)) continue;
    try {
      return path.join(fs.realpathSync(head), ...parts.slice(k));
    } catch {}
  }
  return full;
}
function touchesPause(tokens, cwd, fromStdin) {
  // xargs rm：要删的路径从标准输入来，看不到
  if (fromStdin) return '删除或移动的路径来自标准输入（看不出会不会动到暂停开关）';
  const chain = pauseChain();
  const hit = full => {
    if (!/[*?[]/.test(full)) return chain.has(full);
    const re = new RegExp('^' + full.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\[[^\]]*\]/g, '[^/]') + '$');
    return [...chain].some(p => re.test(p));
  };
  for (const raw of tokens.slice(1)) {
    if (raw.startsWith('-')) continue;
    if (raw.includes(PAUSE_FILE)) return '解除暂停';
    const t = raw.replace(/^~(?=\/|$)/, os.homedir()).replace(/\$\{HOME\}|\$HOME\b/g, os.homedir());
    if (/[$`]/.test(t)) return '删除或移动的路径带变量（看不出会不会动到暂停开关）';
    const full = path.resolve(cwd || process.cwd(), t);
    if (hit(full) || hit(realish(full))) return '解除暂停';
  }
  return null;
}
// 参数只是文字的只读命令：里面出现 merge_act.py、publish 这些字眼不算执行。find、awk、git 能执行别的命令，不在这里；sed 在这里，但 landingAction 先查它的 e 命令
const TEXT_COMMANDS = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'head', 'tail', 'sed', 'wc', 'less', 'more', 'diff', 'file', 'stat', 'which', 'cd', 'test', '[', 'true']);
const FIND_ACTS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
// 解释器的内联代码：里面有起进程、删改文件的字眼就看不出会做什么
const INLINE_RUNNERS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php', 'osascript']);
const INLINE_RISK = /subprocess|os\.system|popen|child_process|\bexec|spawn|system\s*\(|shell_exec|passthru|proc_open|`|unlink|\brm\s*\(|rmSync|rmdir|rmtree|\bremove|rename|Deno\.(?:run|Command|remove)|shell script|autonomy\.paused/i;
const INLINE_FLAG = cmd => (cmd === 'php' ? /^-[rBRE]$/ : /^-(?:[cepE]|-eval|-print)$/);
const INLINE_ATTACHED = cmd => (cmd === 'php' ? /^-[rBRE]./ : /^(?:-[ce].|--(?:eval|print)=)/);
function inlineCode(tokens, cmd) {
  if (cmd === 'deno' && tokens[1] === 'eval') return tokens.slice(2);
  return tokens.filter((t, i) => i > 0 && ((INLINE_FLAG(cmd).test(tokens[i - 1]) && !t.startsWith('-')) || INLINE_ATTACHED(cmd).test(t)));
}
// GNU sed 的 e 命令和 s///e 会执行 shell 命令（macOS 自带的 sed 没有，但 Linux 上有）
const SED_EXEC = /(?:^|[;{}\n\d/$])\s*e(?:\s|;|$)|\bs([^\w\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpiImMw0-9]*e/;
// 会把后面的参数当成一条命令去执行的：参数里出现这些命令时，交给对应的专项检查。xargs、parallel 的参数还会从标准输入补上
const DISPATCH = new Set(['git', 'gh', ...PATH_OPS, 'find', 'awk', 'gawk', 'sed', ...INLINE_RUNNERS]);
const STDIN_FEEDERS = new Set(['xargs', 'parallel']);
// 除上面单独判断的命令之外，参数里出现落地入口就算，不猜哪个参数才是被执行的脚本：
// 解释器带值的选项（node -r x、python3 -W ignore）、env、corepack、npx 这些启动方式数不完，认不出就按最坏情况算
function scanned(tokens) {
  if (TEXT_COMMANDS.has(path.basename(tokens[0]))) return null;
  const names = new Set(tokens.map(t => path.basename(t)));
  const has = (...xs) => xs.some(x => names.has(x));
  return { names, has, arg: (...xs) => xs.some(x => tokens.includes(x)) };
}
export function landingAction(tokens, cwd, { fromStdin = false } = {}) {
  if (!tokens.length) return null;
  const cmd = path.basename(tokens[0]);
  if (cmd === 'git') return gitAction(tokens);
  if (cmd === 'gh') return ghAction(tokens);
  if (PATH_OPS.has(cmd)) return touchesPause(tokens, cwd, fromStdin);
  if (cmd === 'find') return tokens.some(t => FIND_ACTS.has(t)) ? 'find 带执行或删除参数（看不出会做什么）' : null;
  if (cmd === 'awk' || cmd === 'gawk') return tokens.some(t => /system\s*\(|(?<!\|)\|(?!\|)/.test(t)) ? 'awk 程序里有起进程的写法（看不出会做什么）' : null;
  if (cmd === 'sed') return tokens.slice(1).some(t => !/^-[a-zA-Z]+$/.test(t) && SED_EXEC.test(t)) ? 'sed 脚本里有执行命令的 e（看不出会做什么）' : null;
  if (INLINE_RUNNERS.has(cmd) && inlineCode(tokens, cmd).some(t => INLINE_RISK.test(t))) return '内联代码里有起进程或删改文件的写法（看不出会做什么）';
  const s = scanned(tokens);
  if (!s) return null;
  if (s.has('merge_act.py')) return '交合并执行器';
  if (s.has('install.mjs', 'global-instructions.mjs') && s.arg('--apply')) return '装机';
  if (s.has('owner-ledger.mjs') && s.arg('resume')) return '解除暂停';
  if (s.has('npm', 'pnpm', 'yarn', 'bun') && s.arg('publish')) return '发布';
  if (s.has('launchctl') && s.arg('load', 'bootstrap', 'kickstart', 'enable')) return '装载后台任务';
  // xargs rm、caffeinate git …、parallel find …：后面那条命令照它自己的专项检查判断
  for (let i = 1; i < tokens.length; i++) {
    if (!DISPATCH.has(path.basename(tokens[i]))) continue;
    const act = landingAction(tokens.slice(i), cwd, { fromStdin: fromStdin || STDIN_FEEDERS.has(cmd) });
    if (act) return act;
  }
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
    const m = String(tokens[at + 2] ?? '').match(/^([^#\s]+)#(\d+)(?:@(\w+))?$/);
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
export function decide(command, { cwd, currentBranch = defaultCurrentBranch, leakedCommits = defaultLeakedCommits, checkMerge = defaultCheckMerge, hooksDrift = defaultHooksDrift, paused = null, depth = 0, state = { paused } } = {}) {
  // 只看真正会执行的命令（挂起 8，2026-11-20）：heredoc 正文、引号里的提交说明和 PR 正文是文本，
  // 里面写着 git push -f 也不拦。heredoc 喂给 shell 的（cat <<EOF | bash、bash <<EOF）正文就是命令，照样判断。
  const { text, bodies } = splitHeredocs(command);
  // 嵌套超过三层不再往里看：暂停时按看不出会做什么拒绝，没暂停时照旧不管
  const nested = (body, dir) => {
    if (depth < 3) return decide(body, { cwd: dir, currentBranch, leakedCommits, checkMerge, hooksDrift, state, depth: depth + 1 });
    return state.paused !== null ? { decision: 'deny', reason: pausedReason('嵌套超过三层的命令（看不出会做什么）', state.paused) } : null;
  };
  for (const { opener, body } of bodies) {
    if (!segments(opener).some(feedsShell)) continue;
    const inner = nested(body, cwd);
    if (inner) return inner;
  }
  let dirNow = cwd;
  const envConfig = GIT_CONFIG_ENV.test(text);
  for (const segment of segments(text)) {
    // 命令替换 $( … )、` … ` 里的命令先于这一段执行，先判断它们
    for (const body of substitutions(segment)) {
      const inner = nested(body, dirNow);
      if (inner) return inner;
    }
    const raw = tokenize(segment);
    const tokens = stripWrappers(raw);
    // 能让 git 去执行别的程序的环境变量（GIT_SSH_COMMAND、GIT_PAGER、EDITOR 等）：写在命令前面的，或这条命令里 export 过的
    const gitEnv = raw.filter(t => GIT_EXEC_ENV.test(t));
    if (tokens[0] === 'export' && tokens.some(t => GIT_EXEC_ENV.test(t))) state.gitEnv = true;
    // eval "…"：参数拼起来就是要执行的命令
    if (tokens.length > 1 && tokens[0] === 'eval') {
      const inner = nested(tokens.slice(1).join(' '), dirNow);
      if (inner) return inner;
      continue;
    }
    const cdTo = cdTarget(tokens, dirNow);
    if (cdTo !== undefined) {
      dirNow = cdTo;
      continue;
    }
    // bash -c "…"、sh -c "…"：拆出里面那条命令再判断。写在别的命令后面的（xargs sh -c …、caffeinate bash -c …）也拆
    const si = !tokens.length || TEXT_COMMANDS.has(path.basename(tokens[0])) ? -1 : tokens.findIndex(t => SHELLS.has(path.basename(t)));
    if (si >= 0) {
      const i = tokens.findIndex((t, k) => k > si && /^-[a-z]*c[a-z]*$/.test(t));
      const inner = i > 0 && tokens[i + 1] !== undefined ? nested(tokens[i + 1], dirNow) : null;
      if (inner) return inner;
      if (si === 0) continue;
    }
    if (tokens.length && startsPause(tokens)) state.paused ??= '这条命令里刚按下暂停';
    if (state.paused !== null) {
      if ((gitEnv.length || state.gitEnv) && tokens.some(t => path.basename(t) === 'git'))
        return { decision: 'deny', reason: pausedReason('git 前面设了能让它执行别的程序的环境变量', state.paused) };
      const act = landingAction(tokens, dirNow);
      if (act) return { decision: 'deny', reason: pausedReason(act, state.paused) };
    }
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
      continue;
    }
    if (merging) {
      let reason;
      try { reason = checkMerge({ dir: dirNow, ...merging }); } catch (err) { reason = `合并前核对出错（${err.message}），这次不放行`; }
      if (reason) return { decision: 'deny', reason: `已拦下合并：${reason}` };
      continue;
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
    if (git && (skipsHooks(git.sub, git.args, git.configs) || (envConfig && ['push', 'commit'].includes(git.sub)))) return { decision: 'deny', reason: NO_VERIFY_REASON };
    const write = git && hooksPathWrite(git.sub, git.args);
    if (write) return { decision: 'deny', reason: `已拦下：${write}，之后推送、提交就不跑仓库的转发钩子（规则检查和测试）。装钩子用 git config core.hooksPath scripts/hooks；确需改别处请常浩本人在终端里操作。` };
    if (git && (git.sub === 'push' || git.sub === 'commit')) {
      const drift = hooksDrift(git.dir ? path.resolve(dirNow || '.', git.dir) : dirNow, git.sub);
      if (drift) return { decision: 'deny', reason: `已拦下：${drift}` };
    }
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
export function defaultCheckMerge({ dir, repo, pr, head }) {
  const start = Date.now();
  const deadline = start + NET_BUDGET;
  const gh = args => {
    const left = Math.min(8000, deadline - Date.now());
    if (left < 500) throw new Error('联网时间预算用完');
    return execFileSync('gh', args, { cwd: dir || '.', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: left });
  };
  let full = repo;
  let p;
  try {
    if (repo && !repo.includes('/')) full = JSON.parse(gh(['repo', 'view', repo, '--json', 'nameWithOwner'])).nameWithOwner;
    p = JSON.parse(gh(['pr', 'view', ...(pr ? [pr] : []), '--json', 'number,body,headRefOid,baseRefOid,baseRefName,url', ...(full ? ['--repo', full] : [])]));
  } catch (err) {
    return `读不到要合并的 PR（${String(err.stderr || err.message).trim().split('\n')[0]}），没法核对改动。确认 gh 能用、PR 号对，再交合并`;
  }
  full = full || (String(p.url).match(/github\.com\/([^/]+\/[^/]+)\/pull\//) || [])[1];
  const local = full && repoDir(full, dir);
  const pre = lockReason(head, p.headRefOid) || (!local ? `本机找不到 ${full || '这个 PR 的仓库'} 的目录（当前目录不是它，项目名册里也没有），没法核对改动。到那个仓库的目录里再合并` : null);
  if (pre) {
    logEvent({ event: 'merge-denied', repo: full || path.basename(dir || '.'), pr: p.number, head: p.headRefOid });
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
