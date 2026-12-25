#!/usr/bin/env node
// Bash 预检（只装 Claude Code，#49）：命令里出现会被 Claude Code 内置「危险 rm」安全检查拦下的写法时，当场拒绝并说明怎么改写。
//
// 为什么要有：这个检查在 bypass 模式下也要求人工批准。本机的批准请求会被驿窗的 PermissionRequest 钩子接走，
// Claude 窗口里不弹；没人点的话，约 16 分钟后桌面版判会话「Claude Code stopped responding」（2026-11-09 一天 6 次）。
// 提前拒绝，Claude 当场改写重试，会话不会卡住。
//
// 只会更早拒绝，从不替安全检查放行；拿不准的写法一律不管，交给 Claude Code 自己判断。
// 规则来自近 14 天 66280 条真实 Bash 记录里被拦或卡死的 41 条，分两类：
//   rm   ：rm/rmdir 的目标 Claude Code 解析不出来（变量加通配符、整目录通配、可能为空的变量、前两段都是变量的路径）
//   parse：命令里有 Claude Code 解析不了的写法（`$$(`、`\\$(`）
// 另有两类不是为了防卡住（2026-11-19）：
//   kill ：宽泛的 `pkill -f`（模式里没有路径、端口号、文件名，如 'pnpm test'、'cargo test'），会杀掉别的会话正在跑的同名进程（全局坑 G-32）
//   env  ：读别的进程的环境变量（`ps eww`、`ps -E`、`/proc/<pid>/environ`），会把登录令牌明文打进会话记录（全局坑 G-42）
// 命中记一行到状态目录的 bash-precheck-hits.jsonl（时间、会话、目录、类别，不记命令内容）。
import fs from 'node:fs';
import path from 'node:path';
import { closeOf, flow, isEntry, parseJson, readStdin, segments, stateDir, stripControl, stripHeredocBodies, stripWrappers, tokenize } from './lib/common.mjs';

// 一条命令里在 rm 之前赋过值的变量：名字 → { value, sure }（X=… 开头的段，或 export X=…）。
// 循环变量、read 读进来的没有能推出来的值，value 记 null；同一个变量赋过几次，取离 rm 最近的一次；unset 过的当没赋过。
// sure：这次赋值肯定执行了，而且带得出来。在循环、条件、括号里赋的，跟在 &&、||、| 后面赋的都不算
// （Claude Code 2.1.335 实测也一律不认）。单引号里的 $ 是普通字符，记 literal，不再往下推。
// 根本留不下来的不记，当没赋过：命令前面的临时赋值（D=/a env true），管道第一段和放到后台的整串里的（D=/a | cat、D=/a && ls &）。
function assignedBefore(events, index) {
  const names = new Map();
  for (const { type, seg, op, next, bg, depth } of events.slice(0, index)) {
    if (type !== 'cmd') continue;
    const sure = depth === 0 && !['&&', '||', '|'].includes(op);
    // $( … ) 里有空格、路径里有转义的空格（Application\ Support），先换成一个词，免得后半截被当成赋值后面跟着的命令
    let t = stripControl(tokenize(blankSubst(seg, '$(_)').replace(/\\\s/g, '_')));
    const declares = ['export', 'local', 'readonly', 'declare', 'typeset'].includes(t[0]);
    if (declares) t = t.slice(1);
    if (t[0] === 'unset') for (const w of t.slice(1)) names.delete(w);
    // for X in …：循环变量；read [-r] X Y：读进来的变量
    if (t[0] === 'for' && t[1]) names.set(t[1], { value: null, sure });
    // `IFS= read -r d`：read 前面可以带赋值
    const cmd = stripWrappers(t);
    if (cmd[0] === 'read') for (const w of cmd.slice(1)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) names.set(w, { value: null, sure });
    const isAssign = w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
    const temporary = !declares && t.some(w => !isAssign(w) && !/^\d*[<>]/.test(w));
    if (temporary || next === '|' || bg) continue;
    for (const w of t) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
      if (!m) continue;
      names.set(m[1], { value: m[2], sure, literal: new RegExp(`(^|\\s)${m[1]}='[^']*'(\\s|$)`).test(seg) });
    }
  }
  return names;
}

// 目标里引用的变量：[{ name, guarded }]，guarded 指写成 ${X:?…}（变量为空时 shell 直接报错）。
function varRefs(target) {
  const refs = [];
  for (const m of target.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:\?[^}]*)?[^}]*\}|\$([A-Za-z_][A-Za-z0-9_]*)/g))
    refs.push({ name: m[1] || m[3], guarded: Boolean(m[2]) });
  return refs;
}

// 变量能不能一路推到写死的值（环境里有值的也算）。循环变量、read、命令替换得来的，和不一定执行过的赋值都推不到。
function isLiteral(name, assigned, env, depth = 0) {
  if (!assigned.has(name)) return Boolean(env[name]);
  const { value, sure, literal } = assigned.get(name);
  if (!value || !sure || depth > 8) return false;
  if (literal) return true;
  if (value.includes('$(') || value.includes('`')) return false;
  return varRefs(value).every(r => isLiteral(r.name, assigned, env, depth + 1));
}

// 变量为空时就剩 `/` 或根下一层的路径，Claude Code 一律要求批准。两种：
// - 前两段都以变量开头：`$D/$n`、`$D/$n/x`、`$D/$n.log`。第一段写成 ${D:?}、两个变量都推得到写死的值、
//   两段之间夹着固定的名字（`$D/cache/$n`）时放行；
// - 变量后面只剩斜杠：`$d/`。只有直接写在 rm 后面、变量又是写死的值时放行，先拼进别的变量（p="$D/"）一律拦。
// 目标整个是一个变量时（`$p`、`${p:?}`）看它是怎么拼出来的：守护写在 rm 这一步没用，要写在拼路径那一步。
// 边界按 Claude Code 2.1.335 逐条实测（2026-12-10，见测试），不是照文案猜的。
const NAME = '[A-Za-z_][A-Za-z0-9_]*';
const LEADING_VARS = new RegExp(`^\\$(?:\\{(${NAME})\\}|(${NAME}))\\/(?:\\$(?:\\{(${NAME})[^}]*\\}|(${NAME}))|$)`);
const WHOLE_VAR = new RegExp(`^\\$(?:\\{(${NAME})(?::\\?[^}]*)?\\}|(${NAME}))$`);
function unresolvedLeadingVars(target, assigned, env) {
  const whole = WHOLE_VAR.exec(target);
  const from = whole && assigned.get(whole[1] || whole[2]);
  if (from?.literal) return null;
  const built = from?.value || target;
  const m = LEADING_VARS.exec(built);
  if (!m) return null;
  const first = m[1] || m[2];
  const second = m[3] || m[4];
  if (second ? isLiteral(first, assigned, env) && isLiteral(second, assigned, env) : built === target && isLiteral(first, assigned, {})) return null;
  return { path: built, first, slash: !second };
}

function rmTargets(tokens) {
  const words = stripWrappers(tokens);
  if (!words.length || !/^(rm|rmdir)$/.test(path.basename(words[0]))) return null;
  const targets = [];
  let opts = true;
  for (const w of words.slice(1)) {
    if (opts && w === '--') {
      opts = false;
      continue;
    }
    if (opts && w.startsWith('-')) continue;
    targets.push(w);
  }
  return targets;
}

// 检查 rm 的每个目标。返回 { kind, target, detail } 或 null。
// env：钩子和 Claude Code 是同一份环境变量；变量在这里有非空值，Claude Code 也不会当它可能为空。
export function checkRm(command, env = process.env) {
  const events = flow(stripHeredocBodies(command));
  for (let i = 0; i < events.length; i++) {
    const targets = events[i].type === 'cmd' && rmTargets(tokenize(events[i].seg));
    if (!targets) continue;
    const assigned = assignedBefore(events, i);
    for (const target of targets) {
      const refs = varRefs(target);
      const unguarded = refs.filter(r => !r.guarded);
      // ${D:?} 里的问号是守护，不是通配符。后面真有通配符、又有没守护的变量时照旧拦：D 不为空不等于删的范围对
      const glob = /[*?[]/.test(target.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}]*\}/g, ''));
      if (target.includes('$(') || target.includes('`'))
        return { kind: 'rm-substitution', target, detail: '目标里有命令替换，Claude Code 算不出它会删什么' };
      if (target === '*' || /\/\*$/.test(target))
        return { kind: 'rm-whole-dir', target, detail: '目标是「整个目录里的所有东西」' };
      if (glob && unguarded.length)
        return { kind: 'rm-var-glob', target, detail: `目标里既有变量（$${unguarded[0].name}）又有通配符` };
      const maybeEmpty = unguarded.find(r => !assigned.has(r.name) && !env[r.name]);
      if (maybeEmpty)
        return { kind: 'rm-unset-var', target, detail: `变量 $${maybeEmpty.name} 在这条命令里没有赋值，可能为空` };
      const leading = unresolvedLeadingVars(target, assigned, env);
      if (leading)
        return {
          kind: 'rm-var-path',
          target,
          first: leading.first,
          detail: `路径 "${leading.path}" ${leading.slash ? '变量后面只剩斜杠' : '前两段都是变量'}，变量为空时就成了根目录`,
        };
    }
  }
  return null;
}

// Claude Code 解析不了的写法。返回 { kind, target, detail } 或 null。
export function checkParse(command) {
  const dd = /(^|[^.\w$])\$\$\(/.exec(command);
  if (dd) return { kind: 'parse-dollar-dollar', target: '$$(', detail: '命令里有 `$$(`（多见于 heredoc 里嵌的前端代码）' };
  if (/\\\\\$\(/.test(command)) return { kind: 'parse-escaped-subst', target: '\\\\$(', detail: '命令里有 `\\\\$(`：两个反斜杠后面的 `$(` 会真的开启命令替换' };
  return null;
}

// 宽泛的 pkill -f（含 -9f 这类合写、--full）。返回 { kind, target, detail } 或 null。
// 带参数的选项（-u root、-t ttys001 等）跳过它的值；第一个不以 - 开头的词是匹配模式，之后不再看选项。
// 「宽泛」：模式里没有能把范围收到自己身上的锚点：路径（含 /）、端口号这类 4 位以上数字、带扩展名的文件名
// （wb_server.py、http.server）。近 14 天 95567 条真实 Bash 里 pkill -f 有 320 条，多数是按端口或脚本名精确重启
// 自己的开发服务，全拦误伤太大；L-33、L-37 的 'pnpm test'、'cargo test --workspace' 都没有锚点。
export function isBroadPattern(pattern) {
  const p = pattern.replace(/^['"]|['"]$/g, '');
  if (!p.trim()) return true;
  return !/\//.test(p) && !/\d{4,}/.test(p) && !/\w\.[A-Za-z]/.test(p);
}

const PKILL_ARG_OPTS = new Set(['-c', '-F', '-g', '-G', '-j', '-P', '-s', '-t', '-T', '-u', '-U']);
export function checkKill(command) {
  for (const seg of segments(stripHeredocBodies(command))) {
    const words = stripWrappers(tokenize(seg));
    if (!words.length || path.basename(words[0]) !== 'pkill') continue;
    let full = false;
    let pattern = '';
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (w === '--') {
        pattern = words[i + 1] ?? '';
        break;
      }
      if (w === '--full') full = true;
      else if (PKILL_ARG_OPTS.has(w)) i++;
      else if (/^-[A-Za-z0-9]+$/.test(w)) {
        if (/^-\d+$/.test(w) || /^-[A-Z]+$/.test(w)) continue; // 信号：-9、-KILL
        if (w.slice(1).includes('f')) full = true;
      } else {
        pattern = w;
        break;
      }
    }
    if (full && isBroadPattern(pattern))
      return { kind: 'kill-pkill-broad', target: pattern || seg, detail: '`pkill -f` 按整条命令行匹配本机所有进程、不分是谁开的，这个模式里没有路径、端口号或文件名能把范围收到自己身上' };
  }
  return null;
}

// 命令替换 $( … ) 和 ` … ` 里面的命令（含嵌套），segments 把它们整段算在一个词里，这里单独拿出来看。
// 碰到没收尾的就停，剩下的由 segments 粗切着看：每处都要读到末尾才知道，几千处会把钩子拖到超时。
function substBodies(command) {
  const out = [];
  for (let i = 0; i < command.length; i++) {
    if (command[i] === '\\') {
      i++;
      continue;
    }
    if ((command[i] === '$' && command[i + 1] === '(') || command[i] === '`') {
      const open = command[i] === '`' ? i : i + 1;
      const end = closeOf(command, open);
      const body = command.slice(open + 1, end);
      out.push(body);
      if (end === command.length) break;
      out.push(...substBodies(body));
      i = end;
    }
  }
  return out;
}

// 读别的进程的环境变量（全局坑 G-42，2026-11-19）。返回 { kind, target, detail } 或 null。
// ps：带横线的选项里只有大写 E 显示环境变量（macOS 的 -e 是「所有进程」，不拦）；不带横线的 BSD 写法只认第一个参数
// （macOS 的 ps 只在第一个参数认它，后面的不带横线的词会报 illegal argument），里面有 e 或 E 就算（e、eww、auxe）。
// 带参数的选项（-o 格式、-p 进程号等）跳过它的值，值里的字母不算；$( … ) 里的命令另外单独看。
// /proc/<pid>/environ：读它的命令（cat、xargs、重定向）；echo、printf、git、gh 里只是提到的不算。
const PS_ARG = new Set(['G', 'M', 'N', 'O', 'U', 'g', 'o', 'p', 't', 'u']);
const ENVIRON = /^<?\/proc\/[^/\s]+\/environ$/;
const MENTION_ONLY = new Set(['echo', 'printf', 'git', 'gh']);

function psShowsEnv(args) {
  if (/^[A-Za-z]+$/.test(args[0] ?? '') && /[eE]/.test(args[0])) return true;
  for (let i = 0; i < args.length; i++) {
    if (!/^-[A-Za-z]+$/.test(args[i])) continue;
    const letters = args[i].slice(1);
    for (let j = 0; j < letters.length; j++) {
      if (letters[j] === 'E') return true;
      if (PS_ARG.has(letters[j])) {
        if (j === letters.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

// 把 $( … ) 和 ` … ` 整段换成一个占位词，免得里面的 head、sed 被当成 ps 的参数。
function blankSubst(seg, mark = '_') {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    if ((seg[i] === '$' && seg[i + 1] === '(') || seg[i] === '`') {
      i = closeOf(seg, seg[i] === '`' ? i : i + 1);
      out += mark;
    } else out += seg[i];
  }
  return out;
}

export function checkEnv(command) {
  const stripped = stripHeredocBodies(command);
  for (const seg of [stripped, ...substBodies(stripped)].flatMap(segments)) {
    const words = stripWrappers(tokenize(blankSubst(seg)));
    if (!words.length) continue;
    const name = path.basename(words[0]);
    if (name === 'ps' && psShowsEnv(words.slice(1)))
      return { kind: 'env-ps-environment', target: seg, detail: '`ps` 带了显示环境变量的选项（`-E`，或不带横线的 `e`），会把进程的环境变量连值一起打出来' };
    if (MENTION_ONLY.has(name)) continue;
    const file = words.find(w => ENVIRON.test(w));
    if (file) return { kind: 'env-proc-environ', target: file.replace(/^</, ''), detail: '`/proc/<进程号>/environ` 是那个进程的全部环境变量，连值一起' };
  }
  return null;
}

export function check(command, env = process.env) {
  if (typeof command !== 'string' || !command) return null;
  return checkParse(command) || checkRm(command, env) || checkKill(command) || checkEnv(command);
}

const FIX = {
  'rm-whole-dir': '把通配符收窄到要删的文件类型（例如 `shots/*.png`），或者写明文件名；确实要清空整个目录时，按字面路径删掉这个目录再重建。',
  'rm-var-glob': '变量写成 `"${变量:?}"`，变量为空时 shell 会直接报错、不会去删，例如 `rm -f "${S:?}"/*.png`；或者把变量换成字面路径。',
  'rm-unset-var': '变量写成 `"${变量:?}"`，或者在同一条命令里先给它赋值。',
  'rm-var-path':
    '能写死路径就直接写死（最稳）。要用变量，在拼路径那一步给第一段加守护，例如 `p="${D:?}/$n"` 再 `rm -rf -- "$p"`，或直接 `rm -rf -- "${D:?}/$n"`。只在 rm 那一步写 `"${p:?}"` 没用：p 不为空，空的是拼它的变量。',
  'rm-substitution': '先把命令替换的结果存进变量并检查不为空，再用 `"${变量:?}"` 删；或者写明路径。',
  'parse-dollar-dollar': '要嵌的代码先用 Write 工具写成文件（放 scratchpad），再用一条简单命令执行它；不要把代码放在 heredoc 或引号里。',
  'parse-escaped-subst': '把这段文字放进单引号，或者先用 Write 工具写成文件再用；不要在双引号里写 `\\\\$(`。',
  'kill-pkill-broad': '停自己开的后台任务用任务 ID（Claude Code 的 TaskStop，或 shell 里记下的 `$!`）。确实要按进程停：先 `pgrep -fl \'<写到本 worktree 绝对路径的模式>\'` 看清是哪几个 PID（列表里包着这条命令的 shell 自己也会出现，别杀它），再 `kill <PID>`；或者把模式写到能只认出自己的程度（本 worktree 的绝对路径、自己的端口号、脚本文件名）。',
};

const ENV_FIX = [
  '想知道进程是谁：优先用程序自己的记录，或 `ps -o pid,ppid,comm`，不列完整参数。',
  '只核实当前环境中指定名称是否存在：`node -p \'Object.hasOwn(process.env,"NAME")\'`（把 NAME 换成待核名称）。不要按行切分环境，值里可能带换行。',
  '存在不代表非空或有效。核对其他进程或实际生效情况，只看经授权的脱敏状态或只读功能探测结果，不读凭据。',
].join('\n- ');

export function reasonFor(hit) {
  if (hit.kind.startsWith('env-'))
    return [
      `agent-kit 预检已拦下（${hit.kind}）：${hit.detail}：\`${hit.target}\`。`,
      'Claude 桌面版等程序把登录令牌放在子进程的环境变量里，打出来就原样进了会话记录（磁盘瘦身 L-13 第②点：`ps eww` 的输出里有登录令牌明文）。见全局坑 G-42。',
      `怎么改：\n- ${ENV_FIX}`,
      '不要换一种写法去读同样的内容（套进 `bash -c`、用 Python 读进程参数）；这条拦的是「把值打出来」，不是某个命令。',
    ].join('\n');
  if (hit.kind.startsWith('kill-'))
    return [
      `agent-kit 预检已拦下（${hit.kind}）：${hit.detail}：\`${hit.target}\`。`,
      '并行的会话、子 agent 共用这台机器，按命令名广撒会把别人正在跑的同名进程也杀掉（驿窗 #261 中断了 #264、#265 的全量测试）；包着这条命令的 shell 命令行里也有这串字，也可能把自己杀了（驿窗 L-37，未能排除）。见全局坑 G-32。',
      `怎么改：${FIX[hit.kind]}`,
    ].join('\n');
  return [
    `agent-kit 预检已拦下（${hit.kind}）：这条命令会触发 Claude Code 内置的「危险 rm」安全检查。${hit.detail}：\`${hit.target}\`。`,
    '这个检查在 bypass 模式下也要人批准，而本机的批准请求会被驿窗接走、Claude 窗口里不弹，没人点的话会话会卡约 16 分钟后被判「stopped responding」。',
    `怎么改：${hit.first ? FIX[hit.kind].replaceAll('{D:?}', `{${hit.first}:?}`) : FIX[hit.kind]}`,
    '改写后的命令要同样安全、删的范围不变大；这不是绕过检查，是换成 Claude Code 解析得了的写法。',
  ].join('\n');
}

export function hookOutput(hit) {
  if (!hit) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reasonFor(hit) },
  });
}

function logHit(input, hit) {
  if (process.env.AGENT_KIT_NO_LOG) return;
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const row = { time: new Date().toISOString(), session: input.session_id || null, cwd: input.cwd || null, kind: hit.kind };
  fs.appendFileSync(path.join(dir, 'bash-precheck-hits.jsonl'), `${JSON.stringify(row)}\n`);
}

export function run(input) {
  if (input?.tool_name && input.tool_name !== 'Bash') return '';
  const hit = check(input?.tool_input?.command);
  if (!hit) return '';
  try {
    logHit(input, hit);
  } catch {}
  return hookOutput(hit);
}

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()) || {});
    if (out) process.stdout.write(out);
  } catch (err) {
    process.stderr.write(`agent-kit bash-precheck 出错，本次未检查：${err.message}\n`);
    process.exitCode = 1;
  }
}
