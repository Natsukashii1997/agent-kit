// 这次在执行什么、写什么代码、写进哪些文件（agent-kit#342）。pitfalls.mjs 拦、lessons-remind.mjs 提醒，都用这一套。
// 代码多半不是用改文件的工具写的：2026-12-11 起 14 天，项目里的代码文件用命令写了（cat > x <<EOF、python 读出来替换再写回）3,351 次，
// Edit、Write 只有 243 次。只看改文件的工具，九成多看不见。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flow, splitHeredocs, stripControl, stripHeredocBodies, stripWrappers, tokenize } from './common.mjs';

export const inside = (p, dir) => p === dir || p.startsWith(`${dir}/`);
// 写成绝对路径；还带着变量、命令替换的，或者不知道在哪个目录的，返回 null
export const absolute = (p, dir) => {
  if (/[$`]/.test(p)) return null;
  if (p === '~' || p.startsWith('~/')) return path.join(os.homedir(), p.slice(1));
  return path.isAbsolute(p) ? path.normalize(p) : dir && path.resolve(dir, p);
};
// 用完就扔的地方：系统和会话的临时目录、试验目录（~/Sandbox）
export const isScratch = p => /^\/(?:private\/)?(?:tmp|var\/folders)\//.test(p) || inside(p, path.join(os.homedir(), 'Sandbox'));

// 把命令拆成一段段，跟着 cd 换目录，前面赋过的值代进变量。返回 [{ words, raw, seg, dir, fn }]：
// words 去掉了开头的赋值和 sudo 之类的包装，raw 没去；dir 推不出来是 null；fn 是写在哪个 shell 函数里，不在函数里是 null
export function steps(command, cwd) {
  let vars = new Map([['HOME', os.homedir()], ['PWD', cwd], ['TMPDIR', os.tmpdir()]]);
  const fill = w => w.replace(/\$\{([A-Za-z_]\w*)(?::-[^{}$`]*)?\}|\$([A-Za-z_]\w*)/g, (all, a, b) => vars.get(a ?? b) ?? all);
  let dir = cwd ?? null;
  const out = [];
  const outer = []; // 括号里换的目录、赋的变量，出了括号就不算数
  const fns = []; // 一层花括号一个：函数体记名字，别的花括号跟外面一样
  const events = flow(stripHeredocBodies(command));
  events.forEach(({ type, kind, seg }, i) => {
    if (kind === '(' && type === 'open') outer.push([dir, new Map(vars)]);
    if (kind === '(' && type === 'close') [dir, vars] = outer.pop();
    if (kind === '{' && type === 'open') fns.push(defines(events, i) ?? fns.at(-1) ?? null);
    if (kind === '{' && type === 'close') fns.pop();
    if (type !== 'cmd') return;
    const raw = stripControl(tokenize(seg)).map(fill);
    for (const w of raw[0] === 'export' ? raw.slice(1) : raw) {
      const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(w);
      if (!m) break;
      vars.set(m[1], m[2]);
    }
    const words = stripWrappers([...raw]);
    if (words[0] === 'cd') vars.set('PWD', (dir = absolute(words[1] ?? '~', dir)) ?? undefined);
    out.push({ words, raw, seg, dir, fn: fns.at(-1) ?? null });
  });
  return out;
}

// 第 i 个事件的花括号是不是函数体：前面是 `名字 ( )` 或 `function 名字`。是就返回名字
function defines(events, i) {
  const [name, open, close] = events.slice(Math.max(i - 3, 0), i);
  if (i >= 3 && name.type === 'cmd' && open.kind === '(' && open.type === 'open' && close.kind === '(' && close.type === 'close') return name.seg.split(/\s+/).at(-1);
  return /^function\s+(\S+)$/.exec(events[i - 1]?.seg ?? '')?.[1];
}

// 按真正执行的先后排：函数体排到调用它的地方，$1 换成调用时给的参数；没调用过的不算
export function inOrder(cmds) {
  const bodies = new Map();
  for (const s of cmds) if (s.fn) bodies.set(s.fn, [...(bodies.get(s.fn) ?? []), s]);
  let room = 2000; // 函数套函数会越展越多，展到这么多就不再展
  const call = (s, depth) => {
    const body = depth < 4 && bodies.get(s.words[0]);
    if (!body || (room -= body.length) < 0) return [s];
    const given = w => w.replace(/\$\{?([1-9])\}?/g, (all, n) => s.words[n] ?? all);
    return [s, ...body.flatMap(b => call({ ...b, words: b.words.map(given) }, depth + 1))];
  };
  return cmds.filter(s => !s.fn).flatMap(s => call(s, 0));
}

// dir 所在的检出：{ root, worktree, shared }。worktree 的 .git 是个文件；shared 指同一个仓库还有别的检出。
// 目录还不存在的（同一条命令里刚要建的 worktree）认不准，不能往上找到主目录头上；没权限看的也当认不准
export function checkout(dir) {
  try {
    for (let d = dir && fs.existsSync(dir) ? dir : null; d; d = path.dirname(d)) {
      const st = fs.statSync(path.join(d, '.git'), { throwIfNoEntry: false });
      if (st) {
        const linked = path.join(d, '.git', 'worktrees');
        return { root: d, worktree: st.isFile(), shared: st.isFile() || (fs.existsSync(linked) && fs.readdirSync(linked).length > 0) };
      }
      if (d === path.dirname(d)) break;
    }
  } catch {}
  return null;
}

// 几个文件现在的内容，一个文件一段；不是文件、没权限、太大的跳过，宁可少报
export const contents = files =>
  files.slice(0, 20).flatMap(f => {
    try {
      const st = fs.statSync(f);
      return st.isFile() && st.size < 5e5 ? [fs.readFileSync(f, 'utf8')] : [];
    } catch {
      return [];
    }
  });

// 要看的东西可能在文件里别处：这次改的、代码里提到的源文件，读出来一起看
const SOURCE = /(?<![^\s"'`()=,;<>])[^\s"'`()=,;<>]+\.(?:swift|rs|[cm]?[jt]sx?|py|sh)\b/g;
export const sources = c => [c.file, ...(c.code.match(SOURCE) ?? [])].filter(Boolean);
export const nearby = c => contents([...new Set(sources(c))].map(f => absolute(f, c.input.cwd)).filter(Boolean)).join('\n');

const PATCH = /^\*\*\* Begin Patch/m;
const strings = x => [x].flat().filter(s => typeof s === 'string');

// 返回：
//   command 命令原文；cmds 拆成一段段的命令；script 命令加上写进 shell 脚本的内容
//   code    正在写或正在跑的代码：命令、内联脚本、写进文件的内容，文档不算
//   file    改文件的工具正在改的那个文件
//   files   这次要写的项目文件（在某个 git 检出里的，绝对路径，文档不算）；临时脚本不在里面
//   added   写进这些文件的内容
export function writing(input) {
  const ti = input?.tool_input ?? {};
  // Codex 的补丁放在 command、input 还是 patch 里，各版本不一样；也有写成 shell 命令的。命令也可能是一串参数
  const patch = [ti.command, ti.input, ti.patch].flatMap(strings).filter(s => PATCH.test(s)).join('\n');
  const command = input?.tool_name === 'apply_patch' ? '' : strings(ti.command).join('\n');
  const { text, bodies } = splitHeredocs(command);
  const cmds = steps(command, input?.cwd);
  const scripts = bodies.filter(b => /\.(?:sh|zsh|bash|command)\b|\b(?:ba|z)?sh\b/.test(b.opener)).map(b => b.body);
  if (/\.(?:sh|zsh|bash|command)$/.test(ti.file_path ?? '')) scripts.push(String(ti.content ?? ti.new_string ?? ''));
  const targets = [ti.file_path, ti.notebook_path, ...[...patch.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map(m => m[1].trim())].filter(f => typeof f === 'string');
  const isDoc = targets.length > 0 && targets.every(f => /\.md$/i.test(f));
  const inline = [...bodies.filter(b => !/\.md\b/i.test(b.opener) && !PATCH.test(b.body)).map(b => b.body), ...cmds.flatMap(inlineArg)];
  const edits = isDoc ? [] : [ti.content, ti.new_string, ti.new_source, ...[ti.edits ?? []].flat().map(e => e?.new_string), ...patch.split('\n').filter(l => l.startsWith('+')).map(l => l.slice(1))];
  const join = parts => parts.filter(x => typeof x === 'string').join('\n');
  const files = isDoc ? [] : [...targets.map(f => absolute(f, input.cwd)), ...writtenBy(cmds, inline)];
  const project = [...new Set(files)].filter(f => f && !/\.md$/i.test(f) && checkout(nearest(path.dirname(f))));
  return { command, cmds, script: [text, ...scripts].join('\n'), code: join([isDoc ? '' : text, ...inline, ...edits]), file: targets[0], files: project, added: project.length ? join([...inline, ...edits]) : '' };
}

// 还没建的目录，往上找到已有的那一层
const nearest = dir => (fs.existsSync(dir) || dir === path.dirname(dir) ? dir : nearest(path.dirname(dir)));

// 命令要写哪些文件：重定向和 tee 写到的、sed -i 和 perl -i 改的，内联脚本里点了名、又有写文件动作的
export const RUNS_CODE = /^(?:python[\d.]*|node|ruby|perl)$/;
const inlineArg = ({ words }) => (RUNS_CODE.test(path.basename(words[0] ?? '')) ? words.filter((_, i) => /^-(?:c|e|p|-eval)$/.test(words[i - 1] ?? '')) : []);
const WRITES = /open\([^\n)]*,\s*['"][wa]|\bwrite_text\(|\bwriteFile(?:Sync)?\(/;
export function writtenBy(cmds, inline) {
  const named = inline.filter(b => WRITES.test(b)).flatMap(code => sources({ code }));
  return cmds.flatMap(({ words, dir }) => {
    const name = path.basename(words[0] ?? ''), rest = words.slice(1).filter(w => !w.startsWith('-'));
    const to = words.flatMap((w, i) => (/^>{1,2}$/.test(w) ? [words[i + 1]] : /^>{1,2}[^&]/.test(w) ? [w.replace(/^>+/, '')] : []));
    if (name === 'tee' || (/^(?:g?sed|perl)$/.test(name) && words.some(w => /^-\w*i/.test(w)))) to.push(...rest);
    if (RUNS_CODE.test(name)) to.push(...named);
    return to.filter(f => f && /^[^\n]*\.\w+$/.test(f)).map(f => absolute(f, dir));
  });
}
