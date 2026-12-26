// Rust 的测试写在哪、在什么条件下才编译（agent-kit#347）。多半不在 tests/ 目录里，而是写在源文件的 #[cfg(test)] 模块里，
// 或者放在 src/ 下的 tests.rs、x_tests.rs；没编译的测试不报错也不跑，所以挪位置、加编译条件都要看。
// change-guard.mjs 靠它认「动了原有测试」，line-rules.mjs 用同一份文件名写法。
// 按词法找，不解析语法：先抹掉注释、字符串、字符的内容，再认属性、数括号。
// 边界：测试只认没有 test 就不编译的模块（含 `mod x;` 声明、开头写 #![cfg(test)] 的文件）和带 #[test] 的函数。
// 零散的 #[cfg(test)] fn / use / const、平时也会编进去的 any(test, feature = "x")、文档注释里的示例，都算产品代码；
// 宏展开出来的用例、语句上的 cfg、包进块注释的用例、产品模块自己加的编译条件、Cargo.toml 里关掉测试的设置，都认不出。
import path from 'node:path';

// tests.rs、x_tests.rs、tests_unix.rs、x_test.rs
export const RUST_TEST_FILE = /(?:^|[/_])tests?(?:_\w+)?\.rs$/;

const at = (re, text, i) => { re.lastIndex = i; return re.exec(text); };
// 单引号打头的是字符还是生命周期（'a）：后面隔一个字符就收尾的才是字符
const CHAR = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[^}]*\}|[^])|[^\\'\n])'/uy;
const WORD = /\w+/y;
const HASHES = /#*"/y;

// 注释、字符串、字符的内容换成空格，长度和换行不变：之后数括号、找属性不会被里面的字带偏
function blank(text) {
  const out = [];
  let i = 0, from = 0;
  const hide = to => { out.push(text.slice(from, i), text.slice(i, to).replace(/[^\n]/g, ' ')); i = from = Math.min(to, text.length); };
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') { const e = text.indexOf('\n', i); hide(e < 0 ? text.length : e); }
    else if (c === '/' && text[i + 1] === '*') { // 块注释可以套着写
      let j = i + 2;
      for (let depth = 1; j < text.length && depth; j++) {
        if (text.startsWith('/*', j)) { depth++; j++; } else if (text.startsWith('*/', j)) { depth--; j++; }
      }
      hide(j);
    } else if (c === '"') { let j = i + 1; while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1; hide(j + 1); }
    else if (c === "'") { const m = at(CHAR, text, i); if (m) hide(i + m[0].length); else i++; }
    else {
      const word = at(WORD, text, i)?.[0];
      const quote = word && /^[bc]?r$/.test(word) && at(HASHES, text, i + word.length)?.[0]; // r"…"、br#"…"#：里面的反斜杠不转义
      if (quote) { const end = `"${quote.slice(0, -1)}`; const e = text.indexOf(end, i + word.length + quote.length); hide(e < 0 ? text.length : e + end.length); }
      else i += word?.length ?? 1;
    }
  }
  return out.join('') + text.slice(from);
}

// code[open] 是左括号：配对的右括号在哪。没配上算到文末，宁可多认
function closing(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if ('([{'.includes(code[i])) depth++;
    else if (')]}'.includes(code[i]) && --depth === 0) return i;
  }
  return code.length - 1;
}

// 这个 cfg 条件没有 test 就不成立：test、all(test, unix)
function testOnly(cond) {
  const m = cond.trim().match(/^(all|any)\s*\(([^]*)\)$/);
  if (!m) return cond.trim() === 'test';
  const parts = [''];
  let depth = 0;
  for (const c of m[2]) {
    depth += (c === '(') - (c === ')');
    if (c === ',' && !depth) parts.push(''); else parts[parts.length - 1] += c;
  }
  const all = parts.filter(p => p.trim());
  return m[1] === 'all' ? all.some(testOnly) : all.length > 0 && all.every(testOnly);
}

// 属性是 cfg(…) 的，取里面的条件原文；不是返回空
const condOf = body => body.match(/^\s*cfg\s*\(([^]*)\)\s*$/)?.[1].replace(/\s+/g, ' ').trim();

const ATTR = /\s*#\s*\[/y;
const ITEM = /\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*(mod|fn)\s+(\w+)/y;

// 一份源码里的模块，和带属性的函数。套着写的也列，外层在前：[{ from, at, to, mod, block, file, test, cfg }]。
// 行号从 1 起：from 是前面第一条属性，at 是 mod / fn 那一行，to 是收尾的括号或分号。
// mod 是模块名，函数没有；block 是写成「mod x {」的，不是的就是 `mod x;` 声明，file 是 #[path] 写明的文件。
// test：没有 test 就不编译的模块，或带 #[test] 的函数。cfg：除 #[cfg(test)] 以外的编译条件 [{ line, cond }]；
// 文件开头的 #![cfg(…)] 单列一项，at 是 0，管到文末
export function rustItems(text) {
  const code = blank(text);
  const rows = new Uint32Array(code.length + 1).fill(1);
  for (let i = 0; i < code.length; i++) rows[i + 1] = rows[i] + (code[i] === '\n' ? 1 : 0);
  const items = [];
  const next = /#\s*(!?)\s*\[|\bmod\s+(\w+)\s*([;{])/g;
  for (let m; (m = next.exec(code));) {
    const from = rows[m.index];
    if (m[2]) { // 没带属性的模块
      const end = next.lastIndex - 1;
      const block = m[3] === '{';
      items.push({ from, at: from, to: rows[block ? closing(code, end) : end], mod: m[2], block, test: false, cfg: [] });
      continue;
    }
    if (m[1]) {
      const end = closing(code, next.lastIndex - 1);
      const cond = condOf(text.slice(next.lastIndex, end));
      if (cond) items.push({ from, at: 0, to: rows[code.length], test: testOnly(cond), cfg: cond === 'test' ? [] : [{ line: from, cond }] });
      next.lastIndex = end + 1;
      continue;
    }
    const cfg = [];
    let end = m.index, marked = false, file;
    for (let a; (a = at(ATTR, code, end));) { // 一个条目前面的属性连着认完
      const open = end + a[0].length;
      const line = rows[end + a[0].search(/\S/)];
      end = closing(code, open - 1) + 1;
      const body = text.slice(open, end - 1);
      const cond = condOf(body);
      if (cond) cfg.push({ line, cond });
      file ??= body.match(/^\s*path\s*=\s*"([^"]+)"\s*$/)?.[1];
      marked ||= /^\s*(?:\w+\s*::\s*)*(?:rs)?test\b/.test(body);
    }
    const item = at(ITEM, code, end);
    if (!item) { next.lastIndex = end; continue; }
    const mod = item[1] === 'mod' ? item[2] : undefined;
    let k = end + item[0].length;
    while (k < code.length && code[k] !== '{' && code[k] !== ';') k = '(['.includes(code[k]) ? closing(code, k) + 1 : k + 1;
    const block = Boolean(mod) && code[k] === '{';
    const to = code[k] === '{' ? closing(code, k) : Math.min(k, code.length - 1);
    items.push({
      from, at: rows[end + item[0].search(/\S/)], to: rows[to], mod, block, file,
      test: mod ? cfg.some(c => testOnly(c.cond)) : marked,
      cfg: cfg.filter(c => c.cond !== 'test'),
    });
    next.lastIndex = block ? k + 1 : to + 1;
  }
  return items;
}

const covers = (i, line) => line >= i.from && line <= i.to;
// 最外层的测试，套在测试模块里面的不重复列
export function rustTests(items) {
  const out = [];
  for (const i of items) if (i.test && !(out.at(-1)?.to >= i.from)) out.push(i);
  return out;
}
// 第 line 行在什么条件下才编译（不算 test）：外面一层层模块、函数、文件的条件连起来，没有是空串
const gateAt = (items, line) => items.flatMap(i => (covers(i, line) ? i.cfg.map(c => c.cond) : [])).join(' && ');

// 这份源码里有没有测试
export const hasRustTests = text => rustItems(text).some(i => i.test);

// 一个 .rs 文件的改动按测试的眼光看。d 是 parseDiff 的一项，要带全部上下文（kept），好还原改前改后的全文。返回的一项多这些：
// 每行的 gate：编译条件；加的行的 own：落在这次新写的用例里时，那个用例的 fn 行；
// narrowed：给原有的模块、函数新加的编译条件在哪几行（测试一字没动，却不一定还编译）；text：改后的全文。
// whole：整个文件都是测试。不是的只留写在里面的测试那几行，当成一个测试文件看：改之前没有测试的当成新建（old 空），改之后一段不剩的当成删掉（path 空）
export function rustView(d, whole) {
  const lay = pairs => pairs.reduce((out, [line, text]) => { out[line - 1] = text; return out; }, []);
  const kept = d.kept ?? [];
  const before = lay([...d.removed.map(r => [r.line, r.text]), ...kept.map(k => [k.old, k.text])]);
  const text = lay([...d.added.map(a => [a.line, a.text]), ...kept.map(k => [k.line, k.text])]).join('\n');
  const [was, now] = [rustItems(before.join('\n')), rustItems(text)];
  const removed = d.removed.map(r => ({ ...r, gate: gateAt(was, r.line) }));
  const added = d.added.map(a => ({ ...a, gate: gateAt(now, a.line) }));
  const fresh = new Map(added.map(a => [a.line, a]));
  for (const a of added) a.own = fresh.get(now.findLast(i => i.test && covers(i, a.line))?.at);
  const narrowed = new Set(now.filter(i => !fresh.has(i.at)).flatMap(i => i.cfg.map(c => c.line)).filter(line => fresh.has(line)));
  if (whole) return { ...d, removed, added, narrowed, text };
  const [old, cur] = [rustTests(was), rustTests(now)];
  // 整个模块都删了的，不算它的外壳（属性、mod x {、收尾的括号），只看里面的内容去了哪
  const gone = new Set(d.removed.map(r => r.line));
  const emptied = old.filter(i => i.block && before.slice(i.at - 1, i.to).every((l, n) => !l.trim() || gone.has(i.at + n)));
  const shell = line => emptied.some(i => (line >= i.from && line <= i.at) || line === i.to);
  return {
    old: old.length ? d.old : null,
    path: cur.length ? d.path : null,
    removed: removed.filter(r => !shell(r.line) && old.some(i => covers(i, r.line))),
    added: added.filter(a => cur.some(i => covers(i, a.line))),
    narrowed,
    text,
    part: true,
  };
}

// 这个 .rs 文件在什么条件下才编译：声明它的 `mod x;` 带的 cfg，加上声明所在的文件自己的条件，一路查到包的入口。
// 都没带条件是空串；没人声明、不是 .rs 的是 null（写着用例也不跑）。先找同目录的文件和上一级的 <目录名>.rs，
// 再往上一层找写在「mod tests {」里面的声明（x.rs 里的 mod tests { mod y; } 指 x/tests/y.rs），最后找别处用 #[path] 写明的；
// 包的入口（lib.rs、main.rs、src/bin/ 下的）、<包>/tests/ 下第一层的不用声明，cargo 自己会找。
// read(rev, file) 读一版文件，没有是空串；outer(file) 查声明所在的文件，调用方拿本函数加上缓存传进来
export function rustFileGate(git, rev, file, read, outer) {
  const { dir, name, ext } = path.posix.parse(file);
  if (ext !== '.rs') return null;
  if (name === 'lib' || name === 'main' || /(?:^|\/)src\/bin$/.test(dir)) return '';
  if (path.posix.basename(dir) === 'tests' && read(rev, path.posix.join(dir, '../Cargo.toml'))) return '';
  const [up, mod] = name === 'mod' ? [path.posix.dirname(dir), path.posix.basename(dir)] : [dir, name];
  const find = (pattern, ...where) => {
    let hits = '';
    try { hits = git('grep', '-lzE', '--no-color', '-e', pattern, rev, '--', ...where); } catch {} // 没找到时 git grep 退出码是 1
    const gates = hits.split('\0').filter(Boolean).flatMap(hit => {
      const parent = hit.slice(rev.length + 1);
      const own = path.posix.dirname(parent);
      const items = rustItems(read(rev, parent));
      const names = i => {
        const inner = items.filter(o => o.block && covers(o, i.at)).map(o => o.mod);
        if (i.file && !inner.length) return [path.posix.join(own, i.file)];
        const dirs = [own, parent.replace(/\.rs$/, '')].map(d => path.posix.join(d, ...inner));
        return dirs.flatMap(d => (i.file ? [i.file] : [`${i.mod}.rs`, `${i.mod}/mod.rs`]).map(f => path.posix.join(d, f)));
      };
      const found = items.filter(i => i.mod && !i.block && names(i).includes(file));
      const above = found.length ? outer(parent) : null;
      return above === null ? [] : found.map(i => [above, gateAt(items, i.at)].filter(Boolean).join(' && '));
    });
    return gates.includes('') ? '' : gates[0] ?? null;
  };
  const word = mod.replace(/\W/g, '.');
  const decl = `mod[[:space:]]+${word}[[:space:]]*;`;
  const beside = d => [`:(glob)${d}/*.rs`, `${d}.rs`];
  return find(decl, ...beside(up)) ?? find(decl, ...beside(path.posix.dirname(up))) ?? find(`[/"]${name === 'mod' ? `${word}/mod` : word}\\.rs"`, '*.rs');
}
