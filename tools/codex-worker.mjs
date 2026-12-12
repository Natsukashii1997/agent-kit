#!/usr/bin/env node
// 把接口已经定死的独立模块派给本机 Codex 写。只在给定的独立工作树里改文件，不提交、不推送、不联网。
//   node tools/codex-worker.mjs <工作树> "任务"                    新开一次（工作树要干净）
//   node tools/codex-worker.mjs --resume <会话ID> <工作树> "追加"  接着上一次的会话（必须是同一个工作树）
//   选项：--out <文件> 最后一条回复另存一份（不能放在工作树或临时目录里）；--timeout <分钟> 超时，默认 60；
//         --model <模型>、--effort <强度> 换掉默认的模型和强度（change-review 送审时用，见 REVIEW_MODEL）
// 任务也可以从标准输入读：任务参数写 - 。放后台跑；交回后由派活的一方读 diff、自己跑测试。
// 退出码：0 成功；1 Codex 非零退出；2 参数或工作树不合格；3 启动失败；4 超时；5 被信号终止；6 没有最后回复；7 工作树 HEAD、分支或 .git 文件被改了，或派活后读不到它的 git 状态。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ChatGPT 账号能用的模型以 ~/.codex/models_cache.json 为准；gpt-6.2-astra、gpt-6.1-sol 实测报「not supported」
// 派写代码的默认模型和强度
export const MODEL = 'gpt-6-luna';
export const EFFORT = 'high';
// 送 Codex 审查（change-review.mjs review）的默认模型和强度，常浩 2026-12-12 定（agent-kit#282）；
// 强度同日从 max 降到 high（agent-kit#284）：max 档在 Plus 额度下几次审查就用完 5 小时额度（personal-ai-os LESSONS L-03）。
// gpt-6.3-astra 要 Codex CLI 0.177 起：0.166.0 报「not supported when using Codex with a ChatGPT account」，0.177.3 实测可用
export const REVIEW_MODEL = 'gpt-6.3-astra';
export const REVIEW_EFFORT = 'high';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DEFAULT_TIMEOUT_MIN = 60;
export const EXIT = { OK: 0, CODEX_FAILED: 1, BAD_INPUT: 2, START_FAILED: 3, TIMEOUT: 4, SIGNALED: 5, OUTPUT_MISSING: 6, UNEXPECTED_COMMIT: 7 };
const PROTECTED = new Set(['main', 'master']);
// 测试用：换成假的 codex 可执行文件，验证超时、无回复等分支（同样要过 resolveBin 的位置检查）
const CODEX_NAME = process.env.CODEX_WORKER_BIN || 'codex';

// 权限用 Codex 的权限档案（default_permissions + [permissions.codex-worker]），不用旧的 sandbox_mode（两者不能混用）：
// - 不读用户 config.toml（那里默认 danger-full-access，还挂着 7 个 MCP 服务、插件和钩子）；关掉 apps 连接器（含 GitHub 评论等
//   对外动作）、goals、钩子（hooks.json 单独放、在宿主机上跑）和子代理（agents.enabled=false）；mcp_servers 置空只是顺手，
//   不靠它：系统级和项目级配置由 foreignCodexConfigs 事前拒绝。代理变量不进 Codex 跑的命令。
// - 文件系统：根目录全部不可读，只放开系统运行必需的 :minimal 和工具链里装程序的子目录（readRoots）；工作树可写（继承 :workspace，
//   它也让 $TMPDIR 和 /tmp 可写，测试和构建常要用，有意保留：断网，写到这里也带不出去）；网络关。
// - git 数据：只放开 git status、log、diff 要用的部分，原仓库配置和钩子读不到，见 gitView。
// 2026-11-27 实测（Codex 0.166.0，macOS）：~/.zshrc、~/.ssh 读不到（Operation not permitted），curl 连不出，工作树外写入被拒，
// 工具里没有用户 MCP、apps、子代理。
export const PROFILE = 'codex-worker';
// 装程序的子目录：前缀下和 Homebrew 每个包每个版本（Cellar/<包>/<版本>/）下都只放开这些，etc、var、.bottle 等一律不放开
const PROGRAM_DIRS = ['bin', 'sbin', 'lib', 'libexec', 'include', 'share', 'Frameworks'];
const listDir = d => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
export function readRoots(execPath = process.execPath, { prefixes = [path.dirname(path.dirname(execPath)), '/opt/homebrew', '/usr/local'], extra = ['/Library/Developer/CommandLineTools', '/System/Library/OpenSSL'] } = {}) {
  // node 自己的前缀；Homebrew；Xcode 命令行工具（/usr/bin/git 要用）；系统 OpenSSL 配置（node 启动要读 openssl.cnf）。
  // 不放开整个前缀，也不放开整个 Cellar：只到每个包版本下装程序的子目录。opt 下全是指向 Cellar 的链接，放开它只是让
  // opt/<包>/bin 这类路径能解析；沙箱按链接解析后的真实路径判权限，opt/<包>/etc 照样读不到（2026-11-28 实测）。
  const cellar = p => listDir(path.join(p, 'Cellar')).flatMap(pkg => listDir(path.join(p, 'Cellar', pkg)).flatMap(ver => PROGRAM_DIRS.map(d => path.join(p, 'Cellar', pkg, ver, d))));
  const candidates = [...prefixes.flatMap(p => [...PROGRAM_DIRS.map(d => path.join(p, d)), path.join(p, 'opt'), ...cellar(p)]), ...extra];
  // 符号链接一律不放：Codex 建读取权限时会把根路径解析成链接目标、递归放开（bin → ~/.ssh 就等于放开 ~/.ssh）
  return [...new Set(candidates)].filter(p => fs.existsSync(p) && !isLink(p));
}
export function profileToml(roots) {
  const fsRules = [['":root"', '"deny"'], ['":minimal"', '"read"'], ...roots.map(r => [JSON.stringify(r), '"read"'])].map(([k, v]) => `${k}=${v}`).join(', ');
  return `permissions.${PROFILE}={extends=":workspace", filesystem={${fsRules}}, network={enabled=false}}`;
}
export function safetyArgs(roots = readRoots()) {
  return [
    '--ignore-user-config',
    '--disable', 'apps',
    '--disable', 'goals',
    // 钩子在宿主机上跑、不进沙箱，而且用户钩子单独放在 $CODEX_HOME/hooks.json，--ignore-user-config 管不到它（本机就有）
    '--disable', 'hooks',
    '-c', 'agents.enabled=false',
    '-c', 'mcp_servers={}',
    '-c', `default_permissions="${PROFILE}"`,
    '-c', profileToml(roots),
    '-c', 'web_search="disabled"',
    // 代理变量要留给 Codex 自己连服务端，但不进它跑的命令：代理地址里可能带用户名和密码
    '-c', 'shell_environment_policy.exclude=["*_PROXY", "*_proxy"]',
    '-c', 'approval_policy="never"',
  ];
}

// --ignore-user-config 只跳过 $CODEX_HOME/config.toml。系统级（/etc/codex、macOS 托管偏好）和项目级（工作树及上层目录的
// .codex/config.toml、工作树根的 config.toml）配置照样加载，里面的 sandbox_mode 会让权限档案失效，同名 permissions 档案会和
// 命令行的合并、重新放开读取，mcp_servers={} 也清不掉已有的 MCP（Codex 上游 issue #16045，0.166.0 仍在）。所以不赌命令行
// 盖得住：系统级、项目级 .codex/config.toml 只要存在就拒绝派活；工作树根的 config.toml 常是别的工具的，只在含 Codex 键时拒绝。
// 用户配置本身（CODEX_HOME 下那份）不算项目配置，跳过：工作树在家目录下时，往上找会经过 ~/.codex/config.toml。
export const SYSTEM_DIRS = ['/etc/codex'];
export const MANAGED_PREFS = ['/Library/Managed Preferences/com.openai.codex.plist'];
export const userConfig = (env = process.env) => path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
const CODEX_KEYS = /^\s*\[*\s*"?(sandbox_mode|sandbox_workspace_write|default_permissions|permissions|mcp_servers|shell_environment_policy|profiles?|approval_policy|model_providers|features|plugins|agents|apps|hooks)\b/m;
const isLink = f => {
  try {
    return fs.lstatSync(f).isSymbolicLink();
  } catch {
    return false;
  }
};
export function foreignCodexConfigs(root, { systemDirs = SYSTEM_DIRS, managedPrefs = MANAGED_PREFS, user = userConfig() } = {}) {
  const hits = [];
  for (const d of systemDirs) {
    try {
      for (const f of fs.readdirSync(d)) hits.push(path.join(d, f));
    } catch {}
  }
  for (const f of managedPrefs) if (fs.existsSync(f)) hits.push(f);
  // 只认「这个位置就是用户配置」：比的是配置文件所在的位置（上级目录规范化后），不是它最终指向哪里。
  // 项目里的 .codex/config.toml 或 .codex 目录做成指向用户配置的符号链接，Codex 照样当项目配置加载，要拒。
  // 用户配置目录本身可能是链接（~/.codex → ~/dotfiles/codex，或 CODEX_HOME 指向链接）：链接名和它的真实目录两个位置都认。
  // 认真实目录不会放过项目链接：比较的是 <上层真实路径>/.codex，只有它本身就是那个真实目录时才相等。
  const home = path.dirname(user);
  const userAt = new Set([path.join(real(path.dirname(home)), path.basename(home), path.basename(user)), path.join(real(home), path.basename(user))]);
  for (let d = root; ; d = path.dirname(d)) {
    const f = path.join(d, '.codex', 'config.toml');
    if ((fs.existsSync(f) || isLink(f) || isLink(path.dirname(f))) && !userAt.has(path.join(real(d), '.codex', 'config.toml'))) hits.push(f);
    if (path.dirname(d) === d) break;
  }
  try {
    const f = path.join(root, 'config.toml');
    if (CODEX_KEYS.test(fs.readFileSync(f, 'utf8'))) hits.push(f);
  } catch {}
  return hits;
}

// 工作树里有不止一个链接名的文件（硬链接）：沙箱按路径授权，Codex 经工作树里的名字就能读写同一份内容，
// 另一个名字在工作树外（2026-11-29 实测：直接读外部文件被拒，经工作树里的硬链接读写都成功）。Codex 自己建不出这种链接，
// 但 pnpm 装依赖默认就是把 node_modules 硬链接到全局缓存（~/Library/pnpm/store），Codex 改了就污染所有项目。
// 派活前遍历整个工作树（含忽略和未跟踪的文件，不跟随符号链接），按 inode 数出工作树里的名字：
// 链接数多于工作树里的名字，说明有名字在外面，拒绝。两个名字都在工作树里的不拦（Rust 增量编译的 target/ 就是这样）。
// 扫描必须完整：任何目录读不了、任何条目查不了元数据，都记进 errors，由调用方整体拒绝（Codex 能把藏着硬链接的
// 目录改成 000，让扫描跳过它，下一次再改回来）。目录项类型拿不准（文件系统报 unknown）时用 lstat 兜底，不跳过。
export function hardLinked(root, limit = 5) {
  const seen = new Map();
  const errors = [];
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      errors.push(`${d}：${e.code || e.message}`);
      continue;
    }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        stack.push(f);
        continue;
      }
      let st;
      try {
        st = fs.lstatSync(f);
      } catch (err) {
        errors.push(`${f}：${err.code || err.message}`);
        continue;
      }
      if (st.isDirectory()) stack.push(f);
      else if (!st.isSymbolicLink() && st.nlink > 1) {
        const k = `${st.dev}:${st.ino}`;
        const v = seen.get(k) || { file: f, nlink: st.nlink, inside: 0 };
        v.inside++;
        seen.set(k, v);
      }
    }
  }
  const hits = [...seen.values()].filter(v => v.inside < v.nlink).slice(0, limit).map(({ file, nlink }) => ({ file, nlink }));
  return { hits, errors: errors.slice(0, limit), errorCount: errors.length };
}

// 任务前面的规矩：接口、验收标准、要一起改的同类由派活的一方写进任务。
// 不提交：独立工作树的 git 数据在主仓库 .git 里、不在可写范围，加上脚本前后比对 HEAD 和 reflog；不推送、不装依赖：网络关。
export const RULES = [
  '只修改当前工作树里的文件。不要提交、不要推送、不要安装依赖、不要联网。',
  '按任务里给的接口和验收标准做；任务没说清、或你认为接口有问题，停下在回复里写明，不要自己改接口。',
  // 2026-12-02 实测：GIT_COMMON_DIR 指向只读的净化副本，测试里 git init 临时仓库会往那里写、报 Operation not permitted；
  // 只对跑测试的命令去掉它，看本工作树的 git 仍要它。沙箱也不许绑本机端口（bind 127.0.0.1 报同样的错）。
  '跑测试时在命令前加 env -u GIT_COMMON_DIR（看本工作树的 git log、git diff 时不加）：它指向一份只读的 git 数据，测试新建临时 git 仓库会被它带偏。要开本机端口的测试在这里跑不了，原样写明，不要改测试绕过。',
  '做完用简体中文交回：1. 改了哪些文件、各改了什么；2. 跑了哪些测试，原样贴结果；3. 没做完的、拿不准的。',
].join('\n');

export function parseArgs(argv) {
  const opts = { resume: null, out: null, timeoutMin: DEFAULT_TIMEOUT_MIN, model: MODEL, effort: EFFORT, rest: [] };
  const NEED = { '--resume': '会话 ID', '--out': '文件路径', '--timeout': '分钟数', '--model': '模型名', '--effort': '强度' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in NEED) {
      const v = i + 1 < argv.length ? argv[i + 1] : null;
      if (v === null) return { ...opts, error: `${a} 后面要跟${NEED[a]}` };
      if (a === '--resume') opts.resume = v;
      else if (a === '--out') opts.out = v;
      else if (a === '--model' || a === '--effort') {
        // 值会拼进 Codex 的命令行和 -c 配置，只收普通名字
        if (!NAME_RE.test(v)) return { ...opts, error: `${a} 的值只能是字母、数字和 . _ -` };
        opts[a.slice(2)] = v;
      }
      else {
        const n = Number(v);
        if (!(n > 0)) return { ...opts, error: '--timeout 要是正数（分钟）' };
        opts.timeoutMin = n;
      }
      i++;
    } else if (a === '-h' || a === '--help') opts.help = true;
    else opts.rest.push(a);
  }
  if (opts.help) return { ...opts, error: null };
  const [worktree, task] = opts.rest;
  if (!worktree || task === undefined || opts.rest.length > 2) return { ...opts, error: '用法：codex-worker [--resume <会话ID>] [--out <文件>] [--timeout <分钟>] [--model <模型>] [--effort <强度>] <工作树> "任务"' };
  return { ...opts, worktree, task, error: null };
}

// 所有选项都放在 exec 这一级、resume 之前：实测 `codex exec -C <B> ... resume <A 的会话>` 会在 B 里续接
// gitRoots：gitView 给出的 git 数据只读路径（不含原仓库配置和钩子），git status、diff 才能用；不可写，所以提交不了
export function buildArgs({ task, resume, lastFile, dir, gitRoots = [], model = MODEL, effort = EFFORT }) {
  return [
    'exec', ...safetyArgs([...readRoots(), ...gitRoots]),
    '-C', dir,
    '-m', model, '-c', `model_reasoning_effort="${effort}"`,
    '--json', '-o', lastFile,
    ...(resume ? ['resume', resume] : []),
    `${RULES}\n\n---\n\n${task}`,
  ];
}

// 去掉继承来的 GIT_*：钩子等场景下 GIT_DIR 会指向别的仓库（全局坑 G-46）。git 检查和 Codex 子进程都用它
export const cleanEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));

// 给 Codex 的环境只留白名单：Codex 跑的命令继承它，派活会话的环境里有令牌（如 CLAUDE_CODE_MESSAGING_TOKEN）和 SSH_AUTH_SOCK，
// 模型跑一下 env 就能读到。留下的是运行和登录要用的（代理、证书给 Codex 自己连服务端用）。继承来的 GIT_* 一个不留，再让 git 不读用户的
// ~/.gitconfig 和系统 gitconfig（沙箱里读不到会直接报错退出，那里也可能有凭据配置）。
const ENV_KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_(?:ALL|CTYPE|COLLATE|MESSAGES|MONETARY|NUMERIC|TIME)|TERM|TZ|CODEX_HOME|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CODEX_CA_CERTIFICATE|(HTTPS?|ALL|NO)_PROXY)$/i;
// extra：脚本自己定的变量（GIT_COMMON_DIR 指向净化过的 git 数据副本），不受白名单限制。
// PATH 去掉相对项和落在 Codex 能写位置的目录（writable）：Codex 启动脚本的 #!/usr/bin/env node、Codex 自己在宿主机上
// 调的 git 等都按这个 PATH 找程序，不能找到 Codex 上一次留在工作树或临时目录里的同名文件
export const codexEnv = (env = process.env, extra = {}, writable = codexTmpDirs()) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => ENV_KEEP.test(k))), PATH: safePath(env.PATH || '', writable), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra });

// 脚本自己在宿主机上跑的 git（不在沙箱里）：命令行关掉 fsmonitor 和钩子，仓库配置里写了外部命令也不执行。
// env：派活前后的状态检查用它钉死 GIT_DIR，不再经工作树里的 .git 文件找数据目录（Codex 能改那个文件）。
const gitIn = (dir, args, env = {}) => {
  if (!GIT_BIN) return { ok: false, out: '' };
  const r = spawnSync(GIT_BIN, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...cleanEnv(), ...env } });
  return { ok: r.status === 0, out: (r.stdout || '').trim() };
};

const real = p => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

// git 给出的路径：命令失败、输出为空、路径不存在都返回 null（不能用 real 的兜底，空串会变成当前目录、被当成授权路径）
export const gitPath = (dir, args) => {
  const r = gitIn(dir, args);
  if (!r.ok || !r.out) return null;
  try {
    return fs.realpathSync(r.out);
  } catch {
    return null;
  }
};
const readText = f => {
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    return null;
  }
};

// Codex 能写的位置：工作树本身，加 :workspace 带的临时目录（$TMPDIR、/tmp）。git 数据目录落在这些地方，就可能是 Codex
// 在上一次派活里伪造的（它能改工作树里的 .git 文件、在临时目录里造一个假仓库），不能当作可信来源。
// 清单固定，不留环境变量开关（关掉这条检查就等于放过临时目录里的假仓库）；单元测试经 checkWorktree 的参数换
export const codexTmpDirs = () => [os.tmpdir(), '/tmp', '/var/tmp'].map(real).filter((d, i, a) => a.indexOf(d) === i);
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const isFile = f => {
  try {
    return fs.lstatSync(f).isFile();
  } catch {
    return false;
  }
};

// 宿主机上要执行的程序（git、codex）：不交给 spawn 按 PATH 找，自己找出绝对路径并核实不在 Codex 能写的位置。
// PATH 里要是有 .、工作树或临时目录，Codex 留下的同名脚本会在沙箱外以本机用户权限执行。相对路径的 PATH 项跳过；
// 找到的第一个落在 Codex 能写的位置就拒绝（不往后挑，免得换成意料之外的另一个）。
export function resolveBin(name, { pathEnv = process.env.PATH || '', writable = codexTmpDirs() } = {}) {
  const candidates = path.isAbsolute(name) ? [name] : name.includes('/') ? [] : pathEnv.split(':').filter(d => path.isAbsolute(d)).map(d => path.join(d, name));
  for (const c of candidates) {
    let st;
    try {
      st = fs.statSync(c);
      fs.accessSync(c, fs.constants.X_OK);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const at = real(c);
    const w = writable.find(d => inside(at, d) || inside(c, d));
    if (w) return { error: `要执行的 ${name} 在 Codex 能写的位置（${c} → ${at}，在 ${w} 里），拒绝派活` };
    return { bin: at };
  }
  return { error: `找不到可执行的 ${name}（PATH 里只认绝对路径）`, missing: true };
}
// 解析不出真实位置的项（目录还不存在）也去掉：它可能经上层链接指进临时目录，Codex 之后建出来就成了可写的命令目录
const realOrNull = p => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
export const safePath = (pathEnv, writable) =>
  pathEnv
    .split(':')
    .filter(d => {
      const r = path.isAbsolute(d) ? realOrNull(d) : null;
      return r && !writable.some(w => inside(path.resolve(d), w) || inside(r, w));
    })
    .join(':');

// 要执行的是脚本（#! 开头）时，解释器也按同样规则核实，并直接用核实过的解释器启动它：npm 装的 codex 入口是
// #!/usr/bin/env node，交给系统执行会按 PATH 找 node。支持「#!/绝对路径 [参数]」和「#!/usr/bin/env [-S] 程序 [参数]」，
// env 的其他选项不认、拒绝。不是脚本就直接执行。
export function launchCmd(bin, { pathEnv = process.env.PATH || '', writable = codexTmpDirs() } = {}) {
  let head = '';
  try {
    const fd = fs.openSync(bin, 'r');
    const buf = Buffer.alloc(512);
    head = buf.subarray(0, fs.readSync(fd, buf, 0, 512, 0)).toString('utf8');
    fs.closeSync(fd);
  } catch {}
  if (!head.startsWith('#!')) return { cmd: bin, args: [] };
  const tokens = head.slice(2).split('\n')[0].trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { error: `${bin} 的 #! 行是空的，拒绝派活` };
  let [interp, ...rest] = tokens;
  if (path.basename(interp) === 'env') {
    const env = resolveBin(interp, { writable });
    if (env.error) return env;
    while (rest[0]?.startsWith('-')) {
      if (rest[0] !== '-S') return { error: `${bin} 的 #! 行用了认不了的 env 选项 ${rest[0]}，拒绝派活` };
      rest.shift();
    }
    if (!rest.length) return { error: `${bin} 的 #! 行没写程序，拒绝派活` };
    interp = rest.shift();
    const prog = resolveBin(interp, { pathEnv: safePath(pathEnv, writable), writable });
    return prog.error ? prog : { cmd: prog.bin, args: [...rest, bin] };
  }
  const prog = resolveBin(interp, { writable });
  return prog.error ? prog : { cmd: prog.bin, args: [...rest, bin] };
}

// 模块加载时先排除临时目录；派活时再按工作树补查一次（见 main）
let GIT_BIN = resolveBin('git').bin || null;

// 不跑 git、只看文件：从 dir 往上找 .git。独立工作树的 .git 是普通文件，内容「gitdir: <管理目录>」；
// 是目录就是仓库主目录；是符号链接直接拒绝
export function dotGit(dir) {
  for (let d = real(dir); ; d = path.dirname(d)) {
    const f = path.join(d, '.git');
    let st = null;
    try {
      st = fs.lstatSync(f);
    } catch {}
    if (st) {
      if (st.isSymbolicLink()) return { error: `${f} 是符号链接，拒绝派活` };
      if (st.isDirectory()) return { error: '这是仓库主目录，不是独立工作树：先 git worktree add 一个再派活' };
      const text = readText(f);
      const m = /^gitdir: (.+)$/.exec(text || '');
      if (!st.isFile() || !m) return { error: `${f} 不是独立工作树的 .git 文件，拒绝派活` };
      return { root: d, text, admin: real(path.resolve(d, m[1])) };
    }
    if (path.dirname(d) === d) return { error: `不是 git 工作树：${dir}` };
  }
}

// 必须是独立工作树（不是仓库主目录）、在独立分支上；子目录规范化到工作树根。
// 先不跑 git、只看文件：.git 是普通文件，它指的管理目录不在 Codex 能写的位置（可信锚点：沙箱的写边界，Codex 造不出
// 这之外的假仓库；能在这之外造的只有宿主机上的本机用户进程，不在防护范围）。通过了才跑 git，再核实 git 数据目录确实属于这个工作树：git 报的路径来自 .git 文件和 commondir 文件，后者能被改成指向别的仓库，
// 而这些路径要放进 Codex 的可读范围，所以不信 git 一面之词，交叉核对：
// 本工作树的管理目录（--git-dir）必须是 <主仓库数据目录>/worktrees/<名字>，它的 gitdir 文件必须指回本工作树的 .git，
// 主仓库数据目录（--git-common-dir）必须是列表第一项（主工作树）的 .git（裸仓库就是它自己），本工作树也必须在列表里。
export function checkWorktree(dir, { tmpDirs = codexTmpDirs() } = {}) {
  const dg = dotGit(dir);
  if (dg.error) return dg;
  // git 在任何 git 命令之前核实：不能在工作树或临时目录里（PATH 含 . 或工作树时会找到 Codex 留下的 git）
  if (!GIT_BIN) return { error: '找不到可信的 git（PATH 里第一个 git 在临时目录里，或者没装）' };
  const gw = [dg.root, ...tmpDirs].find(w => inside(GIT_BIN, w));
  if (gw) return { error: `要执行的 git（${GIT_BIN}）在 Codex 能写的位置（${gw}）里，拒绝派活` };
  const writable = [dg.root, ...tmpDirs].find(w => inside(dg.admin, w));
  if (writable) return { error: `git 管理目录 ${dg.admin} 在 Codex 能写的位置（${writable}）里，可能是伪造的，拒绝派活` };
  if (gitIn(dir, ['rev-parse', '--is-inside-work-tree']).out !== 'true') return { error: `不是 git 工作树：${dir}` };
  const root = gitPath(dir, ['rev-parse', '--show-toplevel']);
  if (!root) return { error: `读不到工作树根目录：${dir}` };
  if (root !== dg.root) return { error: `git 认的工作树根 ${root} 和 .git 文件所在的 ${dg.root} 不同，拒绝派活` };
  const branch = gitIn(root, ['branch', '--show-current']).out;
  if (!branch) return { error: '工作树处于分离头指针状态，先切到一个独立分支' };
  if (PROTECTED.has(branch)) return { error: `工作树在 ${branch} 分支上，拒绝派活：先开独立分支的工作树` };
  const list = gitIn(root, ['worktree', 'list', '--porcelain']);
  const listed = list.ok ? [...list.out.matchAll(/^worktree (.+)$/gm)].map(m => real(m[1])) : [];
  if (!listed.length) return { error: '读不到 git worktree 列表' };
  if (listed[0] === root) return { error: '这是仓库主目录，不是独立工作树：先 git worktree add 一个再派活' };
  const common = gitPath(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const admin = gitPath(root, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const bad = why => ({ error: `这个工作树的 git 数据目录对不上（${why}），可能被改过，拒绝派活` });
  if (!common || !admin) return bad('git 没给出数据目录');
  if (admin !== dg.admin) return bad(`git 认的管理目录 ${admin} 和 .git 文件写的 ${dg.admin} 不同`);
  if (!listed.includes(root)) return bad('工作树不在 git worktree 列表里');
  if (common !== path.join(listed[0], '.git') && common !== listed[0]) return bad(`数据目录 ${common} 不是主工作树 ${listed[0]} 的`);
  if (path.dirname(admin) !== path.join(common, 'worktrees')) return bad(`管理目录 ${admin} 不在 ${common}/worktrees 下`);
  const back = readText(path.join(admin, 'gitdir'));
  if (!back || real(back) !== path.join(root, '.git')) return bad(`${admin}/gitdir 没有指回本工作树`);
  return { root, branch, git: { common, admin } };
}

// 给 Codex 看的 git 数据（只读）。不放开整个主仓库 .git：里面的 config 可能存着凭据（如 http.extraHeader 带的令牌），
// hooks 是可执行的脚本，还有别的工作树和子模块的数据。git 又必须读得到仓库配置才肯运行，所以：
// - 只放开对象库、引用、HEAD、info 和本工作树自己的管理目录；
// - 仓库配置换成一份净化副本：只抄格式相关的几个键，钩子路径指向 /dev/null、关 fsmonitor，用 GIT_COMMON_DIR 指过去，
//   副本里的对象库、引用是指向原处的链接（沙箱按链接解析后的真实路径判权限，原 config、hooks 照样读不到）。
// 带别的 extensions（如 partialClone）或本工作树有 config.worktree 的，抄不全就拒绝，不猜。
// worktreeConfig 例外：它只让 git 去读各工作树的 config.worktree，本工作树没有这份文件（下面核）就和没开一样，
// 所以放行、不抄进副本（Claude Code 会给仓库打开它，2026-12-02 本机 9 个活跃仓库里 8 个开着，不放行就派不了活）。
// 放开的每一项都不能是符号链接：Codex 建读取权限时会把根路径解析成链接目标、递归放开（objects → .git 就等于放开整个 .git）。
const GIT_SHARED = ['HEAD', 'objects', 'refs', 'packed-refs', 'info', 'shallow', 'reftable'];
const GIT_CORE_KEYS = ['repositoryformatversion', 'filemode', 'ignorecase', 'precomposeunicode', 'symlinks', 'logallrefupdates'];
const GIT_EXT_KEYS = ['objectformat', 'refstorage'];
const GIT_EXT_IGNORED = ['worktreeconfig'];
export function gitView({ common, admin }, into) {
  const conf = path.join(common, 'config');
  const all = gitIn(common, ['config', '--file', conf, '--list']).out.split('\n').filter(Boolean).map(l => l.split('=')[0].toLowerCase());
  const odd = all.filter(k => k.startsWith('extensions.') && !GIT_EXT_KEYS.includes(k.slice(11)) && !GIT_EXT_IGNORED.includes(k.slice(11)));
  if (odd.length) return { error: `仓库配置里有抄不了的 git 扩展（${[...new Set(odd)].join('、')}），拒绝派活` };
  if (fs.existsSync(path.join(admin, 'config.worktree'))) return { error: `${admin}/config.worktree 存在（工作树单独的 git 配置），拒绝派活` };
  const get = key => {
    const v = gitIn(common, ['config', '--file', conf, '--get', key]).out;
    return /^[\w.-]+$/.test(v) ? v : null;
  };
  const core = GIT_CORE_KEYS.map(k => [k, get(`core.${k}`)]).filter(([, v]) => v);
  const ext = GIT_EXT_KEYS.map(k => [k, get(`extensions.${k}`)]).filter(([, v]) => v);
  const lines = ['[core]', ...core.map(([k, v]) => `\t${k} = ${v}`), '\tbare = false', '\thooksPath = /dev/null', '\tfsmonitor = false', '\texcludesFile = /dev/null'];
  if (ext.length) lines.push('[extensions]', ...ext.map(([k, v]) => `\t${k} = ${v}`));
  fs.mkdirSync(into, { recursive: true });
  fs.writeFileSync(path.join(into, 'config'), `${lines.join('\n')}\n`);
  const shared = GIT_SHARED.map(x => path.join(common, x)).filter(p => fs.existsSync(p) || isLink(p));
  const linked = [...shared, admin].filter(isLink);
  if (linked.length) return { error: `git 数据里有符号链接（${linked.join('、')}），放开它等于放开链接指向的整个目录，拒绝派活` };
  for (const p of shared) fs.symlinkSync(p, path.join(into, path.basename(p)));
  return { roots: [...shared, admin, into], env: { GIT_COMMON_DIR: into } };
}

// 派活前后的状态。git 数据目录钉死成派活前核实过的那个（GIT_DIR、GIT_WORK_TREE），不经工作树里的 .git 文件：
// Codex 能改那个文件、把它指向自己造的假仓库，假仓库配置里的命令会在宿主机上被执行。.git 文件本身单独比对。
// 任何一条 git 命令失败都返回 error，不把空输出当成「没有改动」。
export function snapshot(root, { admin }) {
  const env = { GIT_DIR: admin, GIT_WORK_TREE: root };
  const run = args => gitIn(root, args, env);
  const r = { head: run(['rev-parse', 'HEAD']), branch: run(['branch', '--show-current']), status: run(['status', '--porcelain']), reflog: run(['reflog', 'show', '--format=%H', 'HEAD']) };
  const failed = Object.keys(r).filter(k => !r[k].ok);
  const dotgit = isFile(path.join(root, '.git')) ? readText(path.join(root, '.git')) : '（不是普通文件）';
  if (failed.length) return { error: `读不到工作树的 git 状态（${failed.join('、')} 失败）`, dotgit };
  return { head: r.head.out, branch: r.branch.out, status: r.status.out, reflog: r.reflog.out.split('\n').filter(Boolean).length, dotgit };
}

// 续接前核对：会话记录在 $CODEX_HOME/sessions（没设就是 ~/.codex/sessions）/年/月/日/rollout-*-<ID>.jsonl，
// 第一行 session_meta 的 payload.id 要等于 <ID>，取其 cwd；找不到、或多份记录的 cwd 不一致，都返回 null（拒绝续接）
export const sessionsDir = (env = process.env) => path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
export function sessionCwd(id, base = sessionsDir()) {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) return null;
  const cwds = new Set();
  const stack = [base];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(`-${id}.jsonl`)) {
        try {
          const meta = JSON.parse(fs.readFileSync(p, 'utf8').split('\n')[0]);
          if (meta?.type === 'session_meta' && meta.payload?.id === id && typeof meta.payload.cwd === 'string') cwds.add(meta.payload.cwd);
        } catch {}
      }
    }
  }
  return cwds.size === 1 ? [...cwds][0] : null;
}

// --json 输出是一行一个事件，会话 ID 在 thread.started 里
export function threadId(stdout) {
  for (const line of String(stdout).split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e?.type === 'thread.started' && e.thread_id) return e.thread_id;
    } catch {}
  }
  return null;
}

// 失败时只挑带 ERROR 的行（去重），没有就给最后几行
export function errorLines(text) {
  const lines = String(text).split('\n').map(l => l.trim()).filter(Boolean);
  const errors = [...new Set(lines.filter(l => /\bERROR\b/.test(l)))];
  return (errors.length ? errors : lines.slice(-10)).join('\n');
}

// 跑 Codex：单独进程组。超时先 SIGTERM 整组、10 秒后 SIGKILL；Codex 退出后再 SIGKILL 整组一次，清掉关了输出还在跑的孙进程；
// 包装脚本自己收到 SIGINT/SIGTERM 时也先清掉整组再退出
export function runCodex(args, { cwd, timeoutMs, env = {}, bin, writable = codexTmpDirs() }) {
  return new Promise(resolve => {
    let child;
    try {
      const launch = launchCmd(bin, { writable });
      if (launch.error) throw Object.assign(new Error(launch.error), { code: 'UNTRUSTED' });
      child = spawn(launch.cmd, [...launch.args, ...args], { cwd, env: codexEnv(process.env, env, writable), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      resolve({ startError: error, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer = null;
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    const killGroup = sig => {
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const onParentSignal = sig => {
      killGroup('SIGTERM');
      setTimeout(() => {
        killGroup('SIGKILL');
        process.exit(sig === 'SIGINT' ? 130 : 143);
      }, 2000);
    };
    process.once('SIGINT', onParentSignal);
    process.once('SIGTERM', onParentSignal);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 10000);
    }, timeoutMs);
    const finish = result => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      killGroup('SIGKILL');
      process.removeListener('SIGINT', onParentSignal);
      process.removeListener('SIGTERM', onParentSignal);
      resolve(result);
    };
    child.on('error', error => finish({ startError: error, stdout, stderr }));
    child.on('close', (code, signal) => finish({ code, signal, timedOut, stdout, stderr }));
  });
}

// 读脚本自己目录里的文件：只认普通文件、只有一个硬链接，不跟随链接（O_NOFOLLOW），不是就当没有
export function readOwnFile(f) {
  let fd;
  try {
    fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    return st.isFile() && st.nlink === 1 ? fs.readFileSync(fd, 'utf8').trim() : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// 结果判定：纯函数，方便测试
export function judge({ run, last, before, after }) {
  if (run.startError) return { exit: EXIT.START_FAILED, label: 'START_FAILED', detail: `codex 启动失败：${run.startError.code || ''} ${run.startError.message}`.trim() };
  if (run.timedOut) return { exit: EXIT.TIMEOUT, label: 'TIMEOUT', detail: '超时，已终止 Codex 进程组' };
  if (run.signal) return { exit: EXIT.SIGNALED, label: 'SIGNALED', detail: `Codex 被信号 ${run.signal} 终止` };
  if (after?.error) return { exit: EXIT.UNEXPECTED_COMMIT, label: 'UNEXPECTED_COMMIT', detail: `派活后${after.error}，工作树的 git 数据可能被动过` };
  if (before && after && before.dotgit !== after.dotgit) return { exit: EXIT.UNEXPECTED_COMMIT, label: 'UNEXPECTED_COMMIT', detail: `工作树的 .git 文件被改了：${before.dotgit} → ${after.dotgit}` };
  if (before && after && (before.head !== after.head || before.branch !== after.branch || before.reflog !== after.reflog))
    return { exit: EXIT.UNEXPECTED_COMMIT, label: 'UNEXPECTED_COMMIT', detail: `工作树的提交、分支或 HEAD 记录被改了：${before.branch}@${before.head.slice(0, 7)}（reflog ${before.reflog}）→ ${after.branch}@${after.head.slice(0, 7)}（reflog ${after.reflog}）` };
  if (run.code !== 0) return { exit: EXIT.CODEX_FAILED, label: 'CODEX_FAILED', detail: `Codex 退出码 ${run.code}\n${errorLines(`${run.stderr || ''}\n${run.stdout || ''}`)}` };
  if (!last) return { exit: EXIT.OUTPUT_MISSING, label: 'OUTPUT_MISSING', detail: 'Codex 退出码 0，但没有留下最后一条回复' };
  return { exit: EXIT.OK, label: 'OK', detail: '' };
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 8).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    return EXIT.OK;
  }
  if (opts.error) {
    console.error(opts.error);
    return EXIT.BAD_INPUT;
  }
  const given = path.resolve(opts.worktree);
  if (!fs.existsSync(given) || !fs.statSync(given).isDirectory()) {
    console.error(`工作树不存在：${given}`);
    return EXIT.BAD_INPUT;
  }
  const wt = checkWorktree(given);
  if (wt.error) {
    console.error(wt.error);
    return EXIT.BAD_INPUT;
  }
  const foreign = foreignCodexConfigs(wt.root);
  if (foreign.length) {
    console.error(`这些系统级或项目级 Codex 配置会叠加到派出去的 Codex 上，可能放开权限或加载 MCP 服务，拒绝派活（移走或删掉后再派）：\n${foreign.join('\n')}`);
    return EXIT.BAD_INPUT;
  }
  const linked = hardLinked(wt.root);
  if (linked.errorCount) {
    console.error(`工作树没扫完（${linked.errorCount} 处读不了），没法确认里面没有指向外面的硬链接，拒绝派活（恢复权限或删掉后再派）：\n${linked.errors.join('\n')}`);
    return EXIT.BAD_INPUT;
  }
  if (linked.hits.length) {
    console.error(`工作树里有硬链接文件（另一个名字可能在工作树外，Codex 能经它改到外面那份），拒绝派活：\n${linked.hits.map(h => `${h.file}（链接数 ${h.nlink}）`).join('\n')}\n用 pnpm 装的依赖就是这样；改成复制方式重装（pnpm install --config.package-import-method=copy）或删掉 node_modules 再派`);
    return EXIT.BAD_INPUT;
  }
  const before = snapshot(wt.root, wt.git);
  if (before.error) {
    console.error(before.error);
    return EXIT.BAD_INPUT;
  }
  if (opts.resume) {
    const prev = sessionCwd(opts.resume);
    if (!prev) {
      console.error(`找不到会话 ${opts.resume} 的记录或工作目录，拒绝续接`);
      return EXIT.BAD_INPUT;
    }
    if (real(prev) !== wt.root) {
      console.error(`会话 ${opts.resume} 原来在 ${prev}，和这次的工作树 ${wt.root} 不同，拒绝续接`);
      return EXIT.BAD_INPUT;
    }
  } else if (before.status) {
    console.error(`工作树有没提交的改动，新开派活要干净的工作树（续接可以不干净）：\n${before.status}`);
    return EXIT.BAD_INPUT;
  }
  // Codex 能写的位置：工作树、临时目录。宿主机在派活后要读写的东西（回复文件、净化过的 git 副本、--out）都不能放在这里，
  // 否则 Codex 能把它们换成符号链接，让宿主机读出或覆盖工作树外的文件（Codex 0.166 自己写 -o 文件也会跟随链接，上游 0.168 才修）
  const writable = [wt.root, ...codexTmpDirs()];
  const codex = resolveBin(CODEX_NAME, { writable });
  if (codex.error) {
    console.error(codex.missing ? `codex 启动失败：${codex.error}` : codex.error);
    return codex.missing ? EXIT.START_FAILED : EXIT.BAD_INPUT;
  }
  const launch = launchCmd(codex.bin, { writable });
  if (launch.error) {
    console.error(launch.error);
    return EXIT.BAD_INPUT;
  }
  const outside = (p, what) => {
    const w = writable.find(d => inside(p, d));
    return w ? `${what}（${p}）在 Codex 能写的位置（${w}）里，派活后可能被换成链接，拒绝派活` : null;
  };
  let out = null;
  if (opts.out) {
    // 建目录之前，逐级查路径上已存在的每一段：这一段本身或它解析后的真实位置落在 Codex 能写的地方就拒绝
    // （工作树里的 output → ~/.ssh 这种目录链接，解析后在外面，但链接本身在工作树里，Codex 能改）。
    // 都不在，路径上每一段 Codex 都改不了，之后建目录、写文件不会被它重定向
    out = path.resolve(opts.out);
    const parts = out.split(path.sep).filter(Boolean);
    for (let i = 0; i <= parts.length; i++) {
      const p = path.sep + parts.slice(0, i).join(path.sep);
      const bad = (i > 0 && outside(p, '--out 的位置')) || ((fs.existsSync(p) || isLink(p)) && outside(real(p), '--out 的位置（解析后）'));
      if (bad) {
        console.error(bad);
        return EXIT.BAD_INPUT;
      }
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
  }
  const cache = path.join(os.homedir(), '.cache', 'codex-worker');
  fs.mkdirSync(cache, { recursive: true });
  const badCache = outside(real(cache), '脚本的工作目录');
  if (badCache) {
    console.error(badCache);
    return EXIT.BAD_INPUT;
  }
  const task = opts.task === '-' ? fs.readFileSync(0, 'utf8') : opts.task;
  const tmp = fs.mkdtempSync(path.join(real(cache), 'run-'));
  const lastFile = path.join(tmp, 'last.md');
  try {
    const view = gitView(wt.git, path.join(tmp, 'git'));
    if (view.error) {
      console.error(view.error);
      return EXIT.BAD_INPUT;
    }
    const run = await runCodex(buildArgs({ task, resume: opts.resume, lastFile, dir: wt.root, gitRoots: view.roots, model: opts.model, effort: opts.effort }), { cwd: wt.root, timeoutMs: opts.timeoutMin * 60000, env: view.env, bin: codex.bin, writable });
    const last = readOwnFile(lastFile);
    const after = snapshot(wt.root, wt.git);
    const verdict = judge({ run, last, before, after });
    if (out && last) {
      // 不跟随链接打开（O_NOFOLLOW），先不截断：打开后核实是普通文件、只有一个链接名（别处的硬链接别名会一起被改），
      // 再截断写入。位置已核实不在 Codex 能写的地方
      try {
        const fd = fs.openSync(out, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o644);
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile() || st.nlink !== 1) throw Object.assign(new Error(`不是只有一个链接名的普通文件（链接数 ${st.nlink}）`), { code: 'NOT_OWN_FILE' });
          fs.ftruncateSync(fd, 0);
          fs.writeSync(fd, last);
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        console.error(`--out 没写进去（${out}：${e.code === 'NOT_OWN_FILE' ? e.message : e.code || e.message}），回复只打印在下面`);
      }
    }
    const id = threadId(run.stdout) || opts.resume;
    console.log(last || '（Codex 没有留下最后一条回复）');
    console.error(`\n〔Codex ${opts.model} ${opts.effort}｜会话 ${id ?? '未知'}｜${verdict.label}〕`);
    console.error(`派活前：${before.branch}@${before.head.slice(0, 7)}${before.status ? `，已有改动：\n${before.status}` : '，干净'}`);
    console.error(after.error ? `派活后：${after.error}` : `派活后：${after.branch}@${after.head.slice(0, 7)}，工作树改动：\n${after.status || '（无）'}`);
    if (verdict.detail) console.error(verdict.detail);
    return verdict.exit;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
