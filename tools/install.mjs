#!/usr/bin/env node
// 把 agent-kit 的机器执行层装进本机的 Claude Code 和 Codex（第 1、2 件）。
//   node tools/install.mjs            只预览会改什么，不写任何文件
//   node tools/install.mjs --apply    真正写入
//   node tools/install.mjs --uninstall [--apply]   去掉 agent-kit 加的东西，别的设置原样保留
//   --only claude | --only codex      只装一边
//   --allow-any-branch                允许不在 main 上装（只给测试和有意为之时用）
// 改的文件：~/.claude/settings.json（permissions.deny / ask、hooks.PreToolUse、hooks.PostToolUse 里的 skill-usage、
//          hooks.UserPromptSubmit 里的 thinking-review-nudge、首轮整理和上下文提醒、hooks.PostToolUse 里的上下文提醒、
//          hooks.SessionStart 里的首轮整理、hooks.Stop 里的收尾按钮框兜底 wrapup-guard 和先复述再动手的收尾补查 restate-guard，
//          hooks.UserPromptSubmit 里还有 restate-guard 的开工提醒）、
//          ~/.codex/hooks.json（hooks.PreToolUse）、~/.codex/rules/agent-kit.rules。
// 首轮整理钩子（#65）的真实配置放状态目录 session-organize-once/config.json，不进仓库；没有时从旧位置迁移或拷示例，已有的不覆盖。
// 上下文提醒钩子（#105）同样：配置和提醒记录放状态目录 context-handoff/，没有时从 ~/.claude/hooks/context-handoff/ 迁移。
// 写之前把原文件备份到状态目录 backups/<时间>/；hook 脚本、钩子读的 .md（如交接卡格式）和 LESSONS.md 复制到状态目录 runtime/ 再指向那里，
// 这样主目录换分支、停在冲突里、worktree 被删，都不影响已经装好的 hook。改了 hooks/ 或 LESSONS.md 要在 main 上重装才生效。
// 各仓库共用的 git 钩子（agent-kit#133）也复制到 runtime/git-hooks/：各仓库 scripts/hooks/ 里的转发找的就是这里，
// 不写任何设置文件；改了 git-hooks/ 同样要在 main 上重装，所有转发仓库一起生效。
// runtime/ 是指向 runtime-versions/<版本> 的符号链接，换版本是一次原子的 rename（见 copyRuntime）；同一时间只许一个安装（install.lock）。
// 本次新增了哪些权限规则记在状态目录 install-manifest.json，卸载只删这些，你自己原有的同名规则不动。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORGANIZE = 'session-organize-once/session_organize_once.py';
const HANDOFF = 'context-handoff/context_handoff.py';
const TIMEOUT_SEC = 10;
// guard-git 合并前要读 PR、在本地重算改动（agent-kit#210），给足时间：超时等于放行
const GUARD_TIMEOUT_SEC = 30;
const ORGANIZE_TIMEOUT_SEC = 5;
export const ORGANIZE_LEGACY_DIR = home => path.join(home, '.claude', 'hooks', 'session-organize-once');
export const HANDOFF_LEGACY_DIR = home => path.join(home, '.claude', 'hooks', 'context-handoff');

// 把命令按 shell 的规则拆成词，展开 ~ 和 $HOME（单引号里不展开）；引号没收尾就返回空
function shellWords(command, home) {
  const words = [];
  const part = /(\s+)|"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|((?:[^\s"'\\]|\\[\s\S])+)/y;
  let word = null;
  while (part.lastIndex < command.length) {
    const m = part.exec(command);
    if (!m) return [];
    if (m[1] !== undefined) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    let text = m[3];
    if (m[2] !== undefined) text = m[2].replace(/\\(["\\$`])|\$(?:HOME\b|\{HOME\})/g, (_, c) => c ?? home);
    if (m[4] !== undefined) {
      const tilde = word === null && /^~(?=\/|$)/.test(m[4]);
      text = (tilde ? home : '') + (tilde ? m[4].slice(1) : m[4]).replace(/\\([\s\S])|\$(?:HOME\b|\{HOME\})/g, (_, c) => c ?? home);
    }
    word = (word ?? '') + text;
  }
  if (word !== null) words.push(word);
  return words;
}

// 命令里跑的脚本：「解释器 脚本 …」的第二个词；env 开头的（/usr/bin/env python3 脚本）先跳过 env 和它的选项、变量
function scriptInCommand(command, home) {
  if (typeof command !== 'string') return null;
  const words = shellWords(command, home);
  if (path.basename(words[0] || '') === 'env') {
    words.shift();
    while (/^-|^\w+=/.test(words[0] || '')) words.shift();
  }
  return words[1] || null;
}

export function isOurHook(h, roots = {}) {
  const { kit = KIT, state = stateDir(), home = os.homedir() } = roots;
  const script = scriptInCommand(h?.command, home);
  if (!script || !path.isAbsolute(script)) return false;
  const resolved = path.resolve(script);
  const inside = (file, root) => file === root || file.startsWith(root + path.sep);
  const runtime = path.resolve(state, 'runtime', 'hooks');
  const kitHooks = path.resolve(kit, 'hooks');
  const worktrees = path.resolve(kit, '.claude', 'worktrees');
  if (inside(resolved, runtime) || inside(resolved, kitHooks) || (inside(resolved, worktrees) && /[\\/]hooks[\\/]/.test(resolved.slice(worktrees.length)))) return true;
  const legacyHooks = path.resolve(home, '.claude', 'hooks');
  if (!inside(resolved, legacyHooks)) return false;
  return [
    path.join(legacyHooks, 'session-organize-once', 'session_organize_once.py'),
    path.join(legacyHooks, 'context-handoff', 'context_handoff.py'),
  ].includes(resolved);
}

// Python 也用不随版本变的入口：python.org 安装包的 Versions/Current、Homebrew 的 bin
export function stablePython(exists = fs.existsSync) {
  for (const p of ['/Library/Frameworks/Python.framework/Versions/Current/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) if (exists(p)) return p;
  throw new Error('找不到 Python 3 的固定入口；请安装 Python，或将 python3 安装到 /Library/Frameworks/Python.framework/Versions/Current/bin/python3、/opt/homebrew/bin/python3、/usr/local/bin/python3、/usr/bin/python3 之一');
}

// 首轮整理钩子的命令：脚本在 runtime 副本里，配置和运行记录在状态目录（base 是状态目录下的 runtime/）
export function organizeCommand(python, base) {
  const dir = path.join(path.dirname(base), 'session-organize-once');
  return `"${python}" "${path.join(base, 'hooks', ORGANIZE)}" --config "${path.join(dir, 'config.json')}" --state-dir "${path.join(dir, 'state')}"`;
}

const organizeHook = (python, base) => ({ type: 'command', command: organizeCommand(python, base), timeout: ORGANIZE_TIMEOUT_SEC, statusMessage: '整理新会话' });

// 上下文提醒钩子（#105）的命令：同上，配置和提醒记录在状态目录 context-handoff/
export function handoffCommand(python, base) {
  const dir = path.join(path.dirname(base), 'context-handoff');
  return `"${python}" "${path.join(base, 'hooks', HANDOFF)}" --config "${path.join(dir, 'config.json')}" --state-dir "${path.join(dir, 'state')}"`;
}

// 发消息时显示「检查上下文用量」；工具调用后每次都跑，不显示，免得刷屏
const handoffHook = (python, base, statusMessage) => ({ type: 'command', command: handoffCommand(python, base), timeout: ORGANIZE_TIMEOUT_SEC, ...(statusMessage ? { statusMessage } : {}) });

// 新会话启动时的 hook（SessionStart）：只有 Claude 桌面应用的首轮整理（#65）
export function ourStartGroups(tool, python = stablePython(), base = KIT) {
  if (tool !== 'claude') return [];
  return [{ matcher: 'startup|fork', hooks: [organizeHook(python, base)] }];
}

// 首轮整理的真实配置：已有就不动；没有就从旧位置迁移，再没有就拷示例。返回一句说明
export function ensureOrganizeConfig(sd, home, { write = false, kit = KIT } = {}) {
  const dest = path.join(sd, 'session-organize-once', 'config.json');
  if (fs.existsSync(dest)) return `首轮整理配置已在 ${dest}，不动`;
  const legacy = path.join(ORGANIZE_LEGACY_DIR(home), 'config.json');
  const src = fs.existsSync(legacy) ? legacy : path.join(kit, 'config', 'session-organize-once.example.json');
  if (write) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return src === legacy ? `首轮整理配置从旧位置 ${legacy} 迁移到 ${dest}` : `首轮整理配置还没有，拷示例到 ${dest}（分区和项目要按本机改）`;
}

function readThresholds(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value) && value.every(Number.isFinite) ? value : null;
  } catch {
    return null;
  }
}

function writeThresholdsAtomic(file, values) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(values));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

function mergeHandoffState(legacyState, currentState) {
  let merged = 0;
  fs.mkdirSync(currentState, { recursive: true });
  const names = fs.readdirSync(legacyState).filter(f => f.endsWith('.json'));
  for (const name of names) {
    const oldFile = path.join(legacyState, name);
    const newFile = path.join(currentState, name);
    const oldValues = readThresholds(oldFile);
    if (!fs.existsSync(newFile)) {
      if (oldValues !== null) {
        writeThresholdsAtomic(newFile, [...new Set(oldValues)].sort((a, b) => a - b));
        merged++;
      }
      continue;
    }
    const newValues = readThresholds(newFile);
    if (oldValues === null && newValues !== null) continue;
    if (oldValues !== null && newValues === null) {
      writeThresholdsAtomic(newFile, [...new Set(oldValues)].sort((a, b) => a - b));
      merged++;
      continue;
    }
    if (oldValues === null && newValues === null) continue;
    writeThresholdsAtomic(newFile, [...new Set([...newValues, ...oldValues])].sort((a, b) => a - b));
    merged++;
  }
  return { merged, skipped: names.length - merged };
}

const sameDir = (a, b) => {
  try {
    return realDir(a) === realDir(b);
  } catch {
    return false;
  }
};

// 把旧位置的提醒记录并进新位置，旧 state 移进备份、原处换成指向新 state 的链接。返回要告诉用户的话。
// 旧记录没迁完只会多提醒一次，不值得让安装停在半路：任何一步出错都只提示，旧记录留着（#109 审查 P1-01）
function collectLegacyHandoffState(sd, home, { write = false } = {}) {
  const legacyState = path.join(HANDOFF_LEGACY_DIR(home), 'state');
  const currentState = path.join(sd, 'context-handoff', 'state');
  let info;
  try { info = fs.lstatSync(legacyState); } catch { return []; }
  // 新旧位置经链接指到同一个目录：已经共用，再移走就会链接到自己（P2-01）
  if (sameDir(legacyState, currentState)) return [];
  if (info.isSymbolicLink()) {
    if (path.resolve(path.dirname(legacyState), fs.readlinkSync(legacyState)) === path.resolve(currentState)) return [];
    return [`旧提醒记录路径 ${legacyState} 是指向别处的符号链接，不动`];
  }
  if (!info.isDirectory()) return [`旧提醒记录路径 ${legacyState} 不是目录（文件或其他类型），不动`];
  const backup = path.join(sd, 'backups', write ? `${stamp()}-${Date.now()}` : '<时间>', 'context-handoff-state');
  let kept = `旧记录原样留在 ${legacyState}`;
  try {
    if (!write) {
      const count = fs.readdirSync(legacyState).filter(f => f.endsWith('.json')).length;
      return [`${count ? `旧位置有 ${count} 条提醒记录待并入` : '旧位置没有提醒记录'}；旧 state 会移到 ${backup}，原处换成指向新 state 的符号链接`];
    }
    const { merged, skipped } = mergeHandoffState(legacyState, currentState);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    try {
      fs.renameSync(legacyState, backup);
      try {
        fs.symlinkSync(currentState, legacyState, 'dir');
      } catch (err) {
        try {
          fs.renameSync(backup, legacyState);
        } catch (back) {
          kept = `旧目录也放不回原处（${back.message}），旧记录完整留在 ${backup}`;
        }
        throw err;
      }
    } catch (err) {
      // 没移成或已放回去：空的备份目录不留；里面有东西时 rmdir 会失败，正好不动
      try { fs.rmdirSync(path.dirname(backup)); } catch {}
      throw err;
    }
    return [`旧位置的提醒记录已并入 ${merged} 条${skipped ? `（另有 ${skipped} 条读不出，没并入）` : ''}；旧 state 已移到 ${backup}，原处换成指向新 state 的符号链接`];
  } catch (err) {
    const how = err.code === 'EXDEV' ? `新旧位置不在同一个卷，移不过去：手动移走 ${legacyState} 后` : '处理好上面的原因后';
    return [`⚠ 旧提醒记录没有迁移完，不影响安装，只是可能多提醒一次。原因：${err.message}。${kept}。${how}重跑 node tools/install.mjs --apply`];
  }
}

// 上下文提醒的配置和记录：配置已有就不动，没有就从旧位置迁移或拷示例；同名记录合并阈值后收编旧 state。
export function ensureHandoffConfig(sd, home, { write = false, kit = KIT } = {}) {
  const dir = path.join(sd, 'context-handoff');
  const dest = path.join(dir, 'config.json');
  const legacy = HANDOFF_LEGACY_DIR(home);
  const notes = [];
  if (fs.existsSync(dest)) notes.push(`上下文提醒配置已在 ${dest}，不动`);
  else {
    const src = fs.existsSync(path.join(legacy, 'config.json')) ? path.join(legacy, 'config.json') : path.join(kit, 'config', 'context-handoff.example.json');
    if (write) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(src, dest);
    }
    notes.push(src.startsWith(legacy) ? `上下文提醒配置从旧位置 ${legacy} 迁移到 ${dest}` : `上下文提醒配置还没有，拷示例到 ${dest}`);
  }
  notes.push(...collectLegacyHandoffState(sd, home, { write }));
  return notes.join('；');
}

// Homebrew 的 node 真实路径带版本号（/opt/homebrew/Cellar/node/<版本>/bin/node），升级后旧路径会消失、hook 就静默失效；
// 优先用不随版本变的入口。
export function stableNode(execPath = process.execPath, exists = fs.existsSync) {
  if (!execPath.includes('/Cellar/')) return execPath;
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) if (exists(p)) return p;
  return execPath;
}

export function ourHookGroups(tool, node = stableNode(), base = KIT) {
  const cmd = file => `"${node}" "${path.join(base, 'hooks', file)}"`;
  const remindMatcher = tool === 'claude' ? 'Bash|Edit|Write|MultiEdit|NotebookEdit' : 'Bash|apply_patch|Edit|Write';
  return [
    { matcher: 'Bash', hooks: [{ type: 'command', command: cmd('guard-git.mjs'), timeout: GUARD_TIMEOUT_SEC }] },
    { matcher: remindMatcher, hooks: [{ type: 'command', command: cmd('lessons-remind.mjs'), timeout: TIMEOUT_SEC }] },
    // Bash 预检（#49）：提前拦下会触发 Claude Code 内置危险 rm 检查的写法。Codex 没有这个检查
    ...(tool === 'claude' ? [{ matcher: 'Bash', hooks: [{ type: 'command', command: cmd('bash-precheck.mjs'), timeout: TIMEOUT_SEC }] }] : []),
    // 连败刹车（#254）：本轮同一调用连续 3 次同样报错、其间没改过东西，第 4 次拒绝。所有工具都要过，不设 matcher
    ...(tool === 'claude' ? [{ hooks: [{ type: 'command', command: cmd('retry-brake.mjs'), timeout: TIMEOUT_SEC }] }] : []),
  ];
}

// 用户发消息时的 hook（UserPromptSubmit）：只有 Claude 的 thinking-review 准入提醒（#35）、首轮整理（#65）、上下文提醒（#105）
// 和先复述再动手的开工提醒（#261，只提醒不拦）
export function ourPromptGroups(tool, node = stableNode(), base = KIT, python = stablePython()) {
  if (tool !== 'claude') return [];
  return [
    { hooks: [{ type: 'command', command: `"${node}" "${path.join(base, 'hooks', 'thinking-review-nudge.mjs')}"`, timeout: TIMEOUT_SEC }] },
    { hooks: [organizeHook(python, base)] },
    { hooks: [handoffHook(python, base, '检查上下文用量')] },
    { hooks: [{ type: 'command', command: `"${node}" "${path.join(base, 'hooks', 'restate-guard.mjs')}"`, timeout: TIMEOUT_SEC }] },
  ];
}

// 调用后的 hook（PostToolUse）：Claude 的 skill 调用日志（Codex 没有 Skill 工具，由 my-skills 月度体检读会话记录补），
// 和上下文提醒（#105，长时间自主运行的一轮里也能及时提醒）
export function ourPostGroups(tool, node = stableNode(), base = KIT, python = stablePython()) {
  if (tool !== 'claude') return [];
  return [
    { matcher: 'Skill', hooks: [{ type: 'command', command: `"${node}" "${path.join(base, 'hooks', 'skill-usage.mjs')}"`, timeout: TIMEOUT_SEC }] },
    { hooks: [handoffHook(python, base)] },
  ];
}

// 一轮结束时的 hook（Stop）：只有 Claude 的收尾按钮框兜底（#150）和先复述再动手的收尾补查（#261）。Codex 没有 wrap_up 按钮框
export function ourStopGroups(tool, node = stableNode(), base = KIT) {
  if (tool !== 'claude') return [];
  return [
    { hooks: [{ type: 'command', command: `"${node}" "${path.join(base, 'hooks', 'wrapup-guard.mjs')}"`, timeout: TIMEOUT_SEC }] },
    // 先复述再动手（#261）：常浩亲手发的一轮整轮没写「我的理解」「三问」，拦一次
    { hooks: [{ type: 'command', command: `"${node}" "${path.join(base, 'hooks', 'restate-guard.mjs')}"`, timeout: TIMEOUT_SEC }] },
  ];
}

// 去掉某个事件下已有的 agent-kit hook（别人的 hook 原样保留），再按需加上新的
// mine 默认是 isOurHook：按脚本位置认，roots 指明 agent-kit 仓库、状态目录和 home（不传用本机默认）；只清某一条旧挂载时传更窄的判断
export function mergeHooks(config, groups, { remove = false, event = 'PreToolUse', roots, mine = h => isOurHook(h, roots) } = {}) {
  const out = structuredClone(config || {});
  out.hooks ||= {};
  const kept = (out.hooks[event] || [])
    .map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !mine(h)) }))
    .filter(g => g.hooks.length);
  out.hooks[event] = remove ? kept : [...kept, ...groups];
  if (!out.hooks[event].length) delete out.hooks[event];
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

export function mergeRules(settings, key, rules, { remove = false } = {}) {
  const out = structuredClone(settings || {});
  out.permissions ||= {};
  const cur = out.permissions[key] || [];
  out.permissions[key] = remove ? cur.filter(r => !rules.includes(r)) : [...cur, ...rules.filter(r => !cur.includes(r))];
  if (!out.permissions[key].length) delete out.permissions[key];
  if (!Object.keys(out.permissions).length) delete out.permissions;
  return out;
}

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} 不是合法 JSON，先手工修好再装（${err.message}）`);
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// 装之前先让两个 hook 各跑一次，确认在这台电脑上能用。只测脚本本身；写进设置的那条命令能不能跑，由 tools/doctor.mjs 测。
export function selfTest(base = KIT, node = process.execPath, python = stablePython()) {
  const run = (file, input, env = {}) =>
    spawnSync(node, [path.join(base, 'hooks', file)], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_NO_DEDUPE: '1', ...env },
      timeout: 10000,
    });
  const problems = [];
  const g = run('guard-git.mjs', { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
  if (g.status !== 0 || !String(g.stdout).includes('"deny"')) problems.push(`guard-git 没拦下强推 main（退出码 ${g.status}，${g.stderr || g.stdout}）`);
  // G-05 只在改文件时提醒（瘦身提案 S4），自检用「写一份 LaunchAgents 里的 plist」
  const r = run('lessons-remind.mjs', { session_id: 'selftest', tool_name: 'Write', tool_input: { file_path: '/x/Library/LaunchAgents/com.agent-kit.selftest.plist', content: '<plist/>' } });
  if (r.status !== 0 || !String(r.stdout).includes('G-05')) problems.push(`lessons-remind 没对写 plist 给出 G-05 提醒（退出码 ${r.status}，${r.stderr || r.stdout}）`);
  const s = run('skill-usage.mjs', { session_id: 'selftest', tool_name: 'Skill', tool_input: { skill: 'selftest' } });
  if (s.status !== 0) problems.push(`skill-usage 跑不起来（退出码 ${s.status}，${s.stderr || s.stdout}）`);
  // 用空的状态目录：本机关了提醒或暂停了跨模型审核（#311）时，脚本好好的也不会出声
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-nudge-'));
  const t = run('thinking-review-nudge.mjs', { session_id: 'selftest', hook_event_name: 'UserPromptSubmit', prompt: '这个思维评审一下' }, { AGENT_KIT_STATE_DIR: clean });
  fs.rmSync(clean, { recursive: true, force: true });
  if (t.status !== 0 || !String(t.stdout).includes('thinking-review')) problems.push(`thinking-review-nudge 没对「思维评审」给出提醒（退出码 ${t.status}，${t.stderr || t.stdout}）`);
  const b = run('bash-precheck.mjs', { tool_name: 'Bash', tool_input: { command: 'cd /x && rm -f "$O"/*.zip' } });
  if (b.status !== 0 || !String(b.stdout).includes('"deny"')) problems.push(`bash-precheck 没拦下 rm 变量加通配符（退出码 ${b.status}，${b.stderr || b.stdout}）`);
  // 连败刹车（#254）：同一调用连续 3 次同样报错，第 4 次应拒绝
  const rb = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-brake-'));
  const rbFile = path.join(rb, 't.jsonl');
  const failed = i => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'mcp__selftest__shot', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: true, content: 'needs one attached screen' }] } },
  ];
  fs.writeFileSync(rbFile, [{ type: 'user', message: { content: '自检' } }, ...failed(1), ...failed(2), ...failed(3)].map(x => JSON.stringify(x)).join('\n'));
  const k = spawnSync(node, [path.join(base, 'hooks', 'retry-brake.mjs')], {
    input: JSON.stringify({ session_id: 'selftest', transcript_path: rbFile, tool_name: 'mcp__selftest__shot', tool_input: {} }),
    encoding: 'utf8',
    env: { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: rb },
    timeout: 10000,
  });
  fs.rmSync(rb, { recursive: true, force: true });
  if (k.status !== 0 || !String(k.stdout).includes('"deny"')) problems.push(`retry-brake 没拦下连续 3 次同样报错后的第 4 次（退出码 ${k.status}，${k.stderr || k.stdout}）`);
  // 先复述再动手（#261）：发消息时注入开工提醒；常浩亲手发的一轮整轮没写复述，收尾拦一次
  const rs = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-restate-'));
  const rsFile = path.join(rs, 't.jsonl');
  fs.writeFileSync(rsFile, [
    { type: 'user', promptId: 'selftest-p', origin: { kind: 'human' }, message: { content: '自检' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '好的' }] } },
  ].map(x => JSON.stringify(x)).join('\n'));
  const restate = input => spawnSync(node, [path.join(base, 'hooks', 'restate-guard.mjs')], {
    input: JSON.stringify({ session_id: 'selftest', prompt_id: 'selftest-p', ...input }),
    encoding: 'utf8',
    env: { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: rs },
    timeout: 10000,
  });
  const q = restate({ hook_event_name: 'Stop', transcript_path: rsFile, last_assistant_message: '好的' });
  const q2 = restate({ hook_event_name: 'UserPromptSubmit', prompt: '自检' });
  fs.rmSync(rs, { recursive: true, force: true });
  if (q.status !== 0 || !String(q.stdout).includes('"block"')) problems.push(`restate-guard 没在收尾拦下没写复述的一轮（退出码 ${q.status}，${q.stderr || q.stdout}）`);
  if (q2.status !== 0 || !String(q2.stdout).includes('additionalContext')) problems.push(`restate-guard 发消息时没注入开工提醒（退出码 ${q2.status}，${q2.stderr || q2.stdout}）`);
  // 收尾按钮框兜底（#150）：〔等你决定〕却没带 ask 的 wrap_up，应拦下让模型补
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-wrapup-'));
  const wtFile = path.join(wt, 't.jsonl');
  fs.writeFileSync(wtFile, [
    { type: 'user', entrypoint: 'claude-desktop', message: { content: '自检' } },
    { type: 'attachment', attachment: { type: 'prompt_snapshot', tools: [{ name: 'mcp__ccd_turn__wrap_up' }] } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '**当前状态**：〔等你决定〕自检\n**下一步**：回复「合并」' }] } },
  ].map(x => JSON.stringify(x)).join('\n'));
  const w = spawnSync(node, [path.join(base, 'hooks', 'wrapup-guard.mjs')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'selftest', transcript_path: wtFile }),
    encoding: 'utf8',
    env: { ...process.env, AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: wt },
    timeout: 10000,
  });
  fs.rmSync(wt, { recursive: true, force: true });
  if (w.status !== 0 || !String(w.stdout).includes('"block"')) problems.push(`wrapup-guard 没对缺按钮框的〔等你决定〕要求补（退出码 ${w.status}，${w.stderr || w.stdout}）`);
  // 首轮整理（#65）：Python 能跑、示例配置能读；不在桌面应用里时应原样放行（输出 {}）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-organize-'));
  const env = { ...process.env };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const o = spawnSync(python, ['-B', path.join(base, 'hooks', ORGANIZE), '--config', path.join(base, 'config', 'session-organize-once.example.json'), '--state-dir', path.join(tmp, 'state')], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'selftest', source: 'startup' }),
    encoding: 'utf8',
    env,
    timeout: 10000,
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  if (o.status !== 0 || String(o.stdout).trim() !== '{}') problems.push(`首轮整理钩子跑不起来（${python}，退出码 ${o.status}，${o.stderr || o.stdout}）`);
  // 上下文提醒（#105）：用示例配置和一份越过 50% 的会话记录跑一次，应给出提醒
  const ht = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-handoff-'));
  const transcript = path.join(ht, 't.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 600000 } } })}\n`);
  const h = spawnSync(python, ['-B', path.join(base, 'hooks', HANDOFF), '--config', path.join(base, 'config', 'context-handoff.example.json'), '--state-dir', path.join(ht, 'state')], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'selftest', transcript_path: transcript }),
    encoding: 'utf8',
    timeout: 10000,
  });
  fs.rmSync(ht, { recursive: true, force: true });
  if (h.status !== 0 || !String(h.stdout).includes('上下文提醒')) problems.push(`上下文提醒钩子没对 60% 的会话给出提醒（${python}，退出码 ${h.status}，${h.stderr || h.stdout}）`);
  problems.push(...gitHooksSelfTest(base, node));
  return problems;
}

// 各仓库共用的 git 钩子（#133）：入口有可执行位；commit-msg 拦下没写「同类：」的修复提交；规则检查抓到截取 ISO 时间
export function gitHooksSelfTest(base = KIT, node = process.execPath) {
  const dir = path.join(base, 'git-hooks');
  const problems = [];
  for (const f of ['pre-push', 'commit-msg']) {
    try {
      if (!(fs.statSync(path.join(dir, f)).mode & 0o111)) problems.push(`git-hooks/${f} 没有可执行位，git 会跳过它`);
    } catch {
      problems.push(`缺 git-hooks/${f}`);
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-git-hooks-'));
  try {
    fs.writeFileSync(path.join(tmp, 'msg'), 'fix: 截断\n');
    const c = spawnSync(node, [path.join(dir, 'commit-msg.mjs'), path.join(tmp, 'msg')], { encoding: 'utf8', timeout: 10000 });
    if (c.status !== 1 || !String(c.stderr).includes('同类')) problems.push(`git-hooks/commit-msg.mjs 没拦下没写「同类：」的修复提交（退出码 ${c.status}，${c.stderr || c.stdout}）`);
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'show(item.createdAt.slice(0, 16));\n');
    const r = spawnSync(node, [path.join(dir, 'check-rules.mjs'), tmp], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 1 || !String(r.stderr).includes('G-02')) problems.push(`git-hooks/check-rules.mjs 没抓到截取 ISO 时间（退出码 ${r.status}，${r.stderr || r.stdout}）`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return problems;
}

// 只从 main 上、没有未提交改动、和 GitHub 上的 main 一致的主目录安装：hook 会在所有会话的每条命令前运行，
// 各仓库的提交、推送也都经过 runtime/git-hooks，必须是审过、合并过的版本（#141 审查 P1-03）。
// - 本地 main 有没推送的提交（没审过）、或落后远端（旧版本），都不装；连不上远端核对不了，也不装。
// - 装进去的东西（hooks/、git-hooks/、LESSONS.md）和安装器本身（tools/）、设置模板（config/、global/）有没提交的改动，不装。
// - git 命令本身失败按核对不了算，不当成「没有改动」。
// git 可注入，测试用
export function branchProblem(kit = KIT, git = args => spawnSync('git', ['-C', kit, ...args], { encoding: 'utf8', timeout: 60000 })) {
  const br = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (br.status !== 0) return '这个目录不是 git 仓库，认不出是不是 main 上的版本';
  if (br.stdout.trim() !== 'main') return `当前在 ${br.stdout.trim()} 分支上，不是 main`;
  const st = git(['status', '--porcelain', '--', 'hooks', 'git-hooks', 'tools', 'config', 'global', 'LESSONS.md']);
  if (st.status !== 0) return `git status 跑不起来（退出码 ${st.status}），核对不了有没有没提交的改动：${String(st.stderr || '').trim()}`;
  const dirty = st.stdout.trim();
  if (dirty) return `hooks/、git-hooks/、tools/、config/、global/ 或 LESSONS.md 有没提交的改动：\n${dirty}`;
  const head = git(['rev-parse', 'HEAD']);
  const remote = git(['ls-remote', 'origin', 'refs/heads/main']);
  const want = remote.status === 0 ? remote.stdout.trim().split(/\s/)[0] : '';
  if (head.status !== 0 || !want) return `连不上 GitHub 上的 main（${String(remote.stderr || '').trim() || `退出码 ${remote.status}`}），核对不了本地 main 是不是已合并的最新版：网络好了再装`;
  const local = head.stdout.trim();
  if (local !== want) return `本地 main（${local.slice(0, 7)}）和 GitHub 上的 main（${want.slice(0, 7)}）不一致：落后的先 git pull --ff-only；本地有没推送的提交（没审过）就不要装`;
  return null;
}

// 运行目录 runtime 是一个符号链接，指向 runtime-versions/ 下的一个完整版本。装新版本：先在 runtime-versions/ 里拷好一整份，
// 再做一个临时符号链接，一次 rename 换掉 runtime（换掉符号链接的 rename 是原子的）。各仓库的转发和 Claude、Codex 的 hook
// 随时都在读 runtime/…，任何时刻它都指向一份完整的版本；拷到一半被杀，runtime 还指着旧版本（#141 审查 P1-01）。
// 旧装法留下的 runtime 是真目录：第一次换装法时挪进 runtime-versions/ 再换上链接，两次 rename 之间有一次极短的空档，
// 只发生这一次，而且那时还没有仓库用转发（转发 PR 要等装好才合）；中途断了，重跑安装即可。
// 旧版本保留最近 2 份（还在跑的钩子可能正用着），再早的删掉。并发安装由 main() 的安装锁挡住。
export const RUNTIME_KEEP = 2;
// 拷完整、给完可执行位的版本才放这个标记；没有标记的是拷到一半断掉的，不算一份版本（#141 审查 P2-06）
export const RUNTIME_COMPLETE = '.complete';
export function copyRuntime(final, kit = KIT) {
  const versions = `${final}-versions`;
  fs.mkdirSync(versions, { recursive: true });
  const id = `${stamp()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const dest = path.join(versions, id);
  fs.mkdirSync(dest);
  try {
    const hooks = path.join(kit, 'hooks');
    // 只看 hooks/ 以下的相对路径：仓库本身放在 .claude/worktrees/ 这类点开头的目录里时，不能整份跳过；Python 缓存也不复制
    fs.cpSync(hooks, path.join(dest, 'hooks'), { recursive: true, filter: src => !path.relative(hooks, src).split(path.sep).some(p => p.startsWith('.') || p === '__pycache__') });
    fs.copyFileSync(path.join(kit, 'LESSONS.md'), path.join(dest, 'LESSONS.md'));
    // 各仓库共用的 git 钩子（#133）：两个入口显式给可执行位，不靠复制时带过去
    const gitHooks = path.join(kit, 'git-hooks');
    fs.cpSync(gitHooks, path.join(dest, 'git-hooks'), { recursive: true, filter: src => !path.relative(gitHooks, src).split(path.sep).some(p => p.startsWith('.')) });
    for (const f of ['pre-push', 'commit-msg', 'forward/pre-push', 'forward/commit-msg']) fs.chmodSync(path.join(dest, 'git-hooks', f), 0o755);
    fs.writeFileSync(path.join(dest, RUNTIME_COMPLETE), '');
  } catch (err) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  // 上次被杀留下的临时链接（安装锁保证这时没有别的安装在跑）
  const dir = path.dirname(final);
  const base = path.basename(final);
  for (const f of fs.readdirSync(dir)) if (f.startsWith(`${base}.link-`)) fs.rmSync(path.join(dir, f), { force: true });
  const link = `${final}.link-${process.pid}`;
  fs.symlinkSync(path.join(path.basename(versions), id), link);
  // 切换前 runtime 指着的那一版：一定留下（还在跑的钩子可能正用着它，也是回退用的上一版）
  let prev = null;
  let st = null;
  try {
    st = fs.lstatSync(final);
  } catch {}
  if (st?.isSymbolicLink()) prev = path.basename(fs.readlinkSync(final));
  else if (st) {
    prev = `legacy-${id}`;
    fs.renameSync(final, path.join(versions, prev));
    fs.writeFileSync(path.join(versions, prev, RUNTIME_COMPLETE), '');
  }
  fs.renameSync(link, final);
  // 留下当前这份、切换前那份，再加最近的完整版本凑够 RUNTIME_KEEP 份旧的；没有完成标记的（拷到一半断掉的）删掉
  const others = fs.readdirSync(versions).filter(f => f !== id && f !== prev);
  const done = others.filter(f => fs.existsSync(path.join(versions, f, RUNTIME_COMPLETE)));
  const keep = new Set(done.map(f => ({ f, t: fs.statSync(path.join(versions, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, RUNTIME_KEEP - (prev ? 1 : 0)).map(x => x.f));
  for (const f of others) if (!keep.has(f)) fs.rmSync(path.join(versions, f), { recursive: true, force: true });
}

// 安装锁：同一时间只让一个安装写设置文件和运行目录（#141 审查 P1-01、P1-04）。
// - 拿锁：mkdir install.lock，目录已经在（不管空的还是有内容的）就失败，谁建成谁持锁；建成后再写进程号和随机口令
//   （各自先写临时文件再改名，读的人看不到写了一半的）。不用 rename 换上一个写好的目录：目标是空目录时 rename 会把它替换掉，
//   别人刚建好、还没写进程号的锁会被抢走（#141 第 3 轮审查 P1-04）。
// - 锁里还没有口令（别人刚建好正在写，或上次写到一半被杀）：当成有人持锁，拒装。
// - 不自动回收旧锁：两个安装同时判定旧锁已死、一个删完重建、另一个再删，就会两个都以为自己持锁。
//   锁在、持锁进程已不在（上次被杀）时，拒装并说清楚，由人确认没有在装后手动删掉 install.lock。
// - 放锁只放自己的：口令对得上才删。
// 拿到返回口令；拿不到返回 { holder, alive, complete }（complete：锁里有没有口令）
export function takeInstallLock(sd, pid = process.pid, name = 'install.lock') {
  const lock = path.join(sd, name);
  fs.mkdirSync(sd, { recursive: true });
  try {
    fs.mkdirSync(lock);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const read = f => {
      try {
        return fs.readFileSync(path.join(lock, f), 'utf8').trim();
      } catch {
        return '';
      }
    };
    const holder = Number(read('pid')) || 0;
    let alive = false;
    try {
      alive = Boolean(holder) && (process.kill(holder, 0), true);
    } catch (e) {
      alive = e.code === 'EPERM';
    }
    return { holder, alive, complete: Boolean(read('token')) };
  }
  const token = `${pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const [f, text] of [['pid', String(pid)], ['token', token]]) {
    const tmp = path.join(lock, `.${f}.tmp`);
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, path.join(lock, f));
  }
  return { token };
}

// 安装要写的三个设置文件（install() 和安装锁都从这里取，免得两边算的不一样）
export function settingsFiles(home, env) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  return { claude: path.join(home, '.claude', 'settings.json'), codexHooks: path.join(codexHome, 'hooks.json'), codexRules: path.join(codexHome, 'rules', 'agent-kit.rules') };
}

// 目录 dir 的真实路径；还没建的，取最近一个已存在的上级的真实路径再接上没建的那几段。
// 半路碰到指向不存在位置的符号链接就报错：后面建目录会撞上它，也算不准最终写到哪里
export function realDir(dir) {
  const rest = [];
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    let link = false;
    try {
      link = fs.lstatSync(dir).isSymbolicLink();
    } catch {}
    if (link) throw new Error(`${dir} 是指向不存在位置的符号链接`);
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(fs.realpathSync(dir), ...rest);
}

// 设置文件本身是符号链接的，安装拒装（#141 审查 P1-04）：顺着文件链接去算锁该加在哪，相对链接、链接套目录链接的组合
// 一轮轮算漏，不如不支持。目录（~/.claude、CODEX_HOME、rules）是链接照常装：目录取真实路径，怎么组合都算得准
export function linkedSettings(home, env, { claude = true, codex = true } = {}) {
  const f = settingsFiles(home, env);
  const list = [...(claude ? [f.claude] : []), ...(codex ? [f.codexHooks, f.codexRules] : [])];
  return list.filter(p => {
    try {
      return fs.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

// 锁加在哪：这次要写的每个地方各一把（#141 审查 P1-04）。
// - Claude 设置目录 <home>/.claude、Codex 设置目录 CODEX_HOME（默认 <home>/.codex）、状态目录（运行目录、备份、manifest 在这里）；
// - 每个要写的设置文件所在目录的真实路径：上级目录是符号链接、指到共享位置时，两个 home 写的是同一个文件，锁也要加在同一处。
//   设置文件本身是链接的，在这里就拒装（见 linkedSettings）。
// 锁跟着写入目标走，不跟着 AGENT_KIT_STATE_DIR、XDG_STATE_HOME 这类会变的设置走。所有锁目录取真实路径后去重（同一个目录
// 只拿一次，不会自己挡自己），按路径排序，固定先后。返回 [{ dir, name }]；状态目录里叫 install.lock，别处叫 agent-kit-install.lock
export function installLocks(home, env, { claude = true, codex = true } = {}, platform = process.platform) {
  const linked = linkedSettings(home, env, { claude, codex });
  if (linked.length) throw new Error(`这些设置文件是符号链接，安装不支持：${linked.join('、')}。先删掉链接、把它指向的文件复制到原位置再装`);
  const files = settingsFiles(home, env);
  const list = [{ at: path.join(stateDir(env, platform, home), 'install.lock'), name: 'install.lock' }];
  const other = 'agent-kit-install.lock';
  if (claude) list.push({ at: path.join(home, '.claude', other) }, { at: files.claude });
  if (codex) list.push({ at: path.join(path.dirname(files.codexHooks), other) }, { at: files.codexHooks }, { at: files.codexRules });
  const seen = new Map();
  for (const l of list) {
    const dir = realDir(path.dirname(path.resolve(l.at)));
    const name = l.name || other;
    const key = path.join(dir, name);
    // 状态目录和设置目录是同一个目录时，两个名字各留一把也没关系：都是 mkdir 排他，只是多一把
    if (!seen.has(key)) seen.set(key, { dir, name });
  }
  return [...seen.keys()].sort().map(k => seen.get(k));
}

// 按顺序拿齐；有一把拿不到就把已拿的放掉，返回拿不到的那把在哪、谁持着
export function takeInstallLocks(locks, pid = process.pid) {
  const got = [];
  for (const l of locks) {
    const r = takeInstallLock(l.dir, pid, l.name);
    if (!r.token) {
      for (const g of got) releaseInstallLock(g.dir, g.token, g.name);
      return { ...r, ...l };
    }
    got.push({ ...l, token: r.token });
  }
  return { got };
}

export function releaseInstallLock(sd, token, name = 'install.lock') {
  const lock = path.join(sd, name);
  let mine = false;
  try {
    mine = fs.readFileSync(path.join(lock, 'token'), 'utf8') === token;
  } catch {}
  if (mine) fs.rmSync(lock, { recursive: true, force: true });
}

// pre-push → change-guard → hooks/lib/common.mjs。保留整条导入链。
function runtimeCleanupPlan(runtime) {
  const current = fs.lstatSync(runtime, { throwIfNoEntry: false });
  if (!current) return [];
  const base = fs.realpathSync(path.dirname(runtime));
  const root = fs.realpathSync(runtime);
  const direct = path.join(base, path.basename(runtime));
  if (root !== direct && path.dirname(root) !== direct + '-versions')
    throw Error('runtime 指向未知位置，未清理运行目录');
  // 只在确认是真目录的层级中枚举。既有 runtime 允许指向同级版本目录。
  const hooks = path.join(root, 'hooks');
  const lib = path.join(hooks, 'lib');
  for (const dir of [hooks, lib, path.join(root, 'git-hooks')]) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error('运行目录不完整，未清理');
  }
  if (!fs.lstatSync(path.join(lib, 'common.mjs')).isFile()) throw Error('Git 共用模块异常，未清理');
  return [[lib, ['common.mjs']], [hooks, ['lib']], [root, ['git-hooks', 'hooks']]];
}

export function removeRuntimeKeepGitHooks(runtime) {
  for (const [dir, keep] of runtimeCleanupPlan(runtime)) {
    for (const name of fs.readdirSync(dir)) {
      if (!keep.includes(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  }
}

// 坑提醒的规则（LESSONS.md 的「触发」行和 lessons-remind.mjs）上次真正变化的时间，doctor 按它切开「近 7 天坑提醒」，
// 免得把装机前后两套规则的提醒数混在一起算（#133）。和已装的副本一样就沿用旧时间；旧记录没有这一项时，退回上次安装时间
export const REMIND_FILES = ['LESSONS.md', path.join('hooks', 'lessons-remind.mjs')];
export function remindChangedAt(runtime, manifest, now, kit = KIT) {
  const read = file => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const changed = REMIND_FILES.some(f => read(path.join(kit, f)) !== read(path.join(runtime, f)));
  return changed ? now : manifest.remindChangedAt || manifest.installedAt || now;
}

// --apply 时整个过程（读设置、算改动、写设置、换运行目录）都在安装锁里：先读后写之间别的安装插进来，会拿旧内容盖掉它写的
export function main(argv = process.argv.slice(2), home = os.homedir(), env = process.env) {
  if (!argv.includes('--apply')) return install(argv, home, env);
  const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;
  let locks;
  try {
    locks = installLocks(home, env, { claude: !only || only === 'claude', codex: !only || only === 'codex' });
  } catch (err) {
    console.error(`安装停下，这次什么都没改：${err.message}`);
    return 1;
  }
  const lock = takeInstallLocks(locks);
  if (!lock.got) {
    const where = path.join(lock.dir, lock.name);
    console.error(lock.alive
      ? `另一个安装正在跑（进程 ${lock.holder}），这次什么都没改：等它跑完再装`
      : !lock.complete
        ? `有一把安装锁 ${where}，里面还没写完（别的安装刚拿到锁，或上次写到一半被打断）。这次什么都没改：稍等再装；一直这样就确认没有别的安装在跑，删掉这个目录（rm -r "${where}"）再装`
        : `有一把安装锁 ${where}，记的进程 ${lock.holder || '（读不出）'} 已经不在，多半是上次安装中途被打断。这次什么都没改：确认没有别的安装在跑，删掉这个目录（rm -r "${where}"）再装`);
    return 1;
  }
  try {
    return install(argv, home, env);
  } finally {
    for (const g of lock.got) releaseInstallLock(g.dir, g.token, g.name);
  }
}

function install(argv, home, env) {
  const apply = argv.includes('--apply');
  const remove = argv.includes('--uninstall');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;
  const doClaude = !only || only === 'claude';
  const doCodex = !only || only === 'codex';
  const sd = stateDir(env, process.platform, home);
  const runtime = path.join(sd, 'runtime');
  const hookRoots = { kit: KIT, state: sd, home };
  const manifestFile = path.join(sd, 'install-manifest.json');
  const manifest = readJson(manifestFile);
  const nextManifest = structuredClone(manifest);
  const plan = [];

  if (!remove) {
    const why = branchProblem();
    if (why && !argv.includes('--allow-any-branch')) {
      const msg = `不能从这里安装：${why}\n请在 agent-kit 主目录、main 分支、拉到最新后再装。`;
      if (apply) {
        console.error(`${msg}\n什么都没改。`);
        return 1;
      }
      plan.push(`⚠ ${msg}（预览照常显示，--apply 会被拒绝）`);
    }
    const problems = selfTest();
    if (problems.length) {
      console.error(`自检没通过，什么都没改：\n- ${problems.join('\n- ')}`);
      return 1;
    }
    plan.push('自检通过：guard-git 拦下了强推 main，lessons-remind 对写 plist 给出了 G-05 提醒，skill-usage 能跑，thinking-review-nudge 对「思维评审」给出了提醒，bash-precheck 拦下了 rm 变量加通配符，retry-brake 拦下了连续 3 次同样报错后的第 4 次，restate-guard 发消息时注入了开工提醒、收尾拦下了没写复述的一轮，首轮整理钩子用 Python 跑通，上下文提醒钩子对 60% 的会话给出了提醒，共用 git 钩子拦下了没写「同类：」的修复提交、规则检查抓到了截取 ISO 时间。');
    plan.push(`hook 脚本、钩子读的 .md 和 LESSONS.md 复制到 ${runtime}，设置里指向那里；共用 git 钩子复制到 ${path.join(runtime, 'git-hooks')}，各仓库 scripts/hooks/ 的转发找的是这里。`);
  }

  // 两端一起卸载前先检查目录，避免发现缺依赖时已经改完配置。真正清理时再核一次。
  if (remove && doClaude && doCodex) {
    try {
      runtimeCleanupPlan(runtime);
    } catch (err) {
      console.error(`卸载停下，设置文件没改。先检查 runtime 的路径和 Git 共用模块：${err.message}`);
      return 1;
    }
  }

  const writes = [];
  if (doClaude) {
    const file = settingsFiles(home, env).claude;
    const before = readJson(file);
    const cfg = JSON.parse(fs.readFileSync(path.join(KIT, 'config', 'claude-permissions.json'), 'utf8'));
    let after = before;
    nextManifest.claude ||= {};
    for (const key of ['deny', 'ask']) {
      const had = before.permissions?.[key] || [];
      const mine = manifest.claude?.[key] || [];
      if (remove) after = mergeRules(after, key, mine, { remove: true });
      else {
        // 以前装时加的、配置里已经去掉的规则，重装时一并去掉
        const dropped = mine.filter(r => !cfg[key].includes(r));
        after = mergeRules(mergeRules(after, key, dropped, { remove: true }), key, cfg[key]);
        // 记下「这次新加的」加上「以前装时加的、现在还在的」；你原来就有的同名规则不算
        nextManifest.claude[key] = [...new Set([...mine.filter(r => had.includes(r) && !dropped.includes(r)), ...cfg[key].filter(r => !had.includes(r))])];
      }
    }
    // 迁移旧的思维提醒，只认本工具生成的脚本参数。别的项目可能也有同名文件。
    const mine = h => {
      if (!h?.command?.includes?.('hooks/thinking-review-nudge.mjs')) return isOurHook(h, hookRoots);
      const script = /^"[^"]+" "([^"]+)"$/.exec(h.command)?.[1];
      return [runtime, KIT].some(root => script === path.join(root, 'hooks', 'thinking-review-nudge.mjs'));
    };
    // 卸载只按位置删、不放新的，不组命令：组命令要找 Python 固定入口，机器上没有时会抛错，连卸载也做不完（#109）
    const python = remove ? null : stablePython();
    const add = make => (remove ? [] : make());
    after = mergeHooks(after, add(() => ourHookGroups('claude', stableNode(), runtime)), { remove, mine });
    after = mergeHooks(after, add(() => ourPostGroups('claude', stableNode(), runtime, python)), { remove, event: 'PostToolUse', roots: hookRoots });
    after = mergeHooks(after, add(() => ourPromptGroups('claude', stableNode(), runtime, python)), { remove, event: 'UserPromptSubmit', mine });
    after = mergeHooks(after, add(() => ourStartGroups('claude', python, runtime)), { remove, event: 'SessionStart', roots: hookRoots });
    after = mergeHooks(after, add(() => ourStopGroups('claude', stableNode(), runtime)), { remove, event: 'Stop', roots: hookRoots });
    // 第一版 restate-guard 挂过 MessageDisplay，改设计后不再挂：重装时把旧的清掉（只清不加）。
    // 只认脚本是 runtime 副本的那一条，别处同名的 hooks/restate-guard.mjs 不动（#262 审查 P2-04）
    // 只认脚本是 runtime 副本那一条（node 路径可能随升级变过，不比）
    const legacyRestate = `"${path.join(runtime, 'hooks', 'restate-guard.mjs')}"`;
    after = mergeHooks(after, [], { remove: true, event: 'MessageDisplay', mine: h => typeof h.command === 'string' && h.command.endsWith(legacyRestate) });
    plan.push(`Claude Code：${file}`);
    if (!remove && !apply) plan.push(`  ${ensureOrganizeConfig(sd, home)}`, `  ${ensureHandoffConfig(sd, home)}`);
    if (remove) {
      plan.push(manifest.claude ? `  去掉安装时加的 ${(manifest.claude.deny || []).length} 条 deny、${(manifest.claude.ask || []).length} 条 ask 规则和本工具的 hook；你原有的同名规则不动；首轮整理、上下文提醒的配置和记录，wrapup-guard 的记录和 wrapup-guard.off 开关留在状态目录` : '  找不到安装记录，权限规则不动（只去掉本工具的 hook）');
      delete nextManifest.claude;
    } else {
      const n = key => nextManifest.claude[key].filter(r => !(before.permissions?.[key] || []).includes(r)).length;
      const gone = key => (before.permissions?.[key] || []).filter(r => !(after.permissions?.[key] || []).includes(r)).length;
      plan.push(`  permissions.deny 新增 ${n('deny')} 条、去掉 ${gone('deny')} 条，permissions.ask 新增 ${n('ask')} 条、去掉 ${gone('ask')} 条（已有的不重复加；去掉的是以前装进去、配置里已删的）；hooks.PreToolUse 放入 guard-git、lessons-remind、bash-precheck、retry-brake，hooks.PostToolUse 放入 skill-usage 和上下文提醒，hooks.UserPromptSubmit 放入 thinking-review-nudge、首轮整理、上下文提醒和 restate-guard，hooks.SessionStart 放入首轮整理，hooks.Stop 放入 wrapup-guard 和 restate-guard（旧的 agent-kit hook 和 ~/.claude/hooks 下的旧首轮整理、旧上下文提醒先去掉）`);
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) writes.push([file, `${JSON.stringify(after, null, 2)}\n`]);
    else plan.push('  没有变化');
  }
  if (doCodex) {
    const file = settingsFiles(home, env).codexHooks;
    const before = readJson(file);
    const after = mergeHooks(before, ourHookGroups('codex', stableNode(), runtime), { remove, roots: hookRoots });
    plan.push(`Codex：${file}`);
    plan.push(remove ? '  去掉 agent-kit 的 2 个 hook' : '  hooks.PreToolUse 放入 guard-git、lessons-remind');
    if (JSON.stringify(before) !== JSON.stringify(after)) writes.push([file, `${JSON.stringify(after, null, 2)}\n`]);
    else plan.push('  没有变化');
    const rules = settingsFiles(home, env).codexRules;
    plan.push(`Codex：${rules}`);
    if (remove) {
      plan.push(fs.existsSync(rules) ? '  删除这个文件' : '  本来就没有');
      if (fs.existsSync(rules)) writes.push([rules, null]);
    } else {
      const src = fs.readFileSync(path.join(KIT, 'config', 'codex', 'agent-kit.rules'), 'utf8');
      if (fs.existsSync(rules) && fs.readFileSync(rules, 'utf8') === src) plan.push('  已是最新');
      else {
        plan.push('  复制 config/codex/agent-kit.rules（禁止 / 先问的 git、gh 操作）');
        writes.push([rules, src]);
      }
    }
  }

  if (!apply) {
    console.log(`${plan.join('\n')}\n\n以上只是预览，没有改任何文件。确认后加 --apply 再跑一次。`);
    return 0;
  }
  const backups = path.join(sd, 'backups', stamp());
  for (const [file, content] of writes) {
    if (fs.existsSync(file)) {
      const bak = path.join(backups, file.replace(home, '~').replace(/[/\\]/g, '__'));
      fs.mkdirSync(backups, { recursive: true });
      fs.copyFileSync(file, bak);
      plan.push(`  已备份 ${file} → ${bak}`);
    }
    if (content === null) fs.rmSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
  if (remove) {
    if (!doClaude || !doCodex) plan.push(`只卸了一边，${runtime} 保留给另一边用。`);
    else {
      removeRuntimeKeepGitHooks(runtime);
      plan.push(`保留 ${path.join(runtime, 'git-hooks')} 和 hooks/lib/common.mjs。仓库的转发入口仍依赖它们。`);
    }
    if (nextManifest.claude) fs.writeFileSync(manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
    else fs.rmSync(manifestFile, { force: true });
  } else {
    const now = new Date().toISOString();
    nextManifest.remindChangedAt = remindChangedAt(runtime, manifest, now);
    copyRuntime(runtime);
    nextManifest.kit = KIT;
    nextManifest.installedAt = now;
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
    // 拷配置、迁旧记录放在最后：万一出错，runtime 和安装记录已经齐了，能用也能卸干净；输出照实际做了的写
    if (doClaude) plan.push('首轮整理和上下文提醒的配置、记录：', `  ${ensureOrganizeConfig(sd, home, { write: true })}`, `  ${ensureHandoffConfig(sd, home, { write: true })}`);
  }
  console.log(`${plan.join('\n')}\n\n已写入 ${writes.length} 个设置文件（JSON 会重排成 2 空格缩进，内容不变）。新开的 Claude Code / Codex 会话才生效；Claude 里可用 /hooks 查看，Codex 第一次可能要你确认信任这两个 hook。然后跑 node tools/doctor.mjs 核对。`);
  return 0;
}

if (isEntry(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`安装中断：${err.message}`);
    process.exitCode = 1;
  }
}
