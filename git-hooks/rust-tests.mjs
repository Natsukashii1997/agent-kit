// Rust 的测试写在哪、在什么条件下才编译（agent-kit#347）。多半不在 tests/ 目录里，而是写在源文件的 #[cfg(test)] 模块里，
// 或者放在 src/ 下的 tests.rs、x_tests.rs；没编译的测试不报错也不跑，所以挪位置、加编译条件都要看。
// change-guard.mjs 靠它认「动了原有测试」，line-rules.mjs 用同一份文件名写法。
// 按词法找，不解析语法：先抹掉注释、字符串、字符的内容，再认属性、数括号。
// 边界：测试只认没有 test 就不编译的模块（含 `mod x;` 声明、开头写 #![cfg(test)] 的文件）和带 #[test] 的函数。
// 零散的 #[cfg(test)] fn / use / const、平时也会编进去的 any(test, feature = "x")、文档注释里的示例，都算产品代码。
// 认不出的：#[cfg(test)] mod x; 指到的文件，名字不像测试的（support.rs、checks.rs），里面 #[test] 函数以外的辅助函数、共用断言；宏展开出来的用例；加 #[should_panic]、带值的提前返回（return Ok(());）、语句上的 cfg、断言包进 if false {}；
// 用例挪走时关掉了、原处或旁边又新写了一条同名的；src/ 里的提前返回在用例里往前挪；断言原样挪进新写的 #[ignore] 用例或没人调用的函数，用例整条套进函数体、常量里（cargo 不收）；产品模块自己加编译条件、不带 #[cfg(test)] 的声明删掉；Cargo.toml 里关掉测试的设置。
import path from 'node:path';

// tests.rs、x_tests.rs、tests_unix.rs、x_test.rs
export const RUST_TEST_FILE = /(?:^|[/_])tests?(?:_\w+)?\.rs$/;

// 用例的属性（#[test]、#[tokio::test]），和跳过用例的（#[ignore]、#[cfg_attr(…, ignore)]）
export const RUST_CASE = /^\s*#\s*\[\s*(?:\w+\s*::\s*)*(?:rs)?test\b/;
const SKIP = /#\s*\[\s*(?:cfg_attr\s*\(.*\b)?ignore\b/;
// 用例里的提前返回：return;、if … { return; }
const RETURN = /^\s*(?:\}\s*)?(?:(?:else\s+)?if\b.*|else\b)?\s*\breturn\b\s*;?\s*\}?\s*$/;

const flat = s => s.replace(/\s+/g, ' ').trim();
// 同样的参数只算一次；算到一半又问到自己的（互相声明的文件）得到 null
export const memo = f => {
  const seen = new Map();
  return (...args) => {
    const k = args.join('\0');
    if (!seen.has(k)) { seen.set(k, null); seen.set(k, f(...args)); }
    return seen.get(k);
  };
};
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
const condOf = body => { const m = body.match(/^\s*cfg\s*\(([^]*)\)\s*$/); return m ? flat(m[1]) : undefined; };

const ATTR = /\s*#\s*\[/y;
const ITEM = /\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*(mod|fn)\s+([\p{L}\p{N}_]+)/uy;

// 一份源码里的模块和函数。套着写的也列，外层在前：[{ from, at, to, mod, block, file, test, attrs, cfg }]。
// 行号从 1 起：from 是前面第一条属性，at 是 mod / fn 那一行，to 是收尾的括号或分号。
// mod 是模块名，函数没有；block 是写成「mod x {」的，不是的就是 `mod x;` 声明，file 是 #[path] 写明的文件。
// test：没有 test 就不编译的模块，或带 #[test] 的函数。attrs：前面的属性 [{ line, text }]，跨行写的并成一行；
// cfg：其中除 #[cfg(test)] 以外的编译条件 [{ line, text, cond }]。文件开头的 #![cfg(…)] 单列一项，at 是 0，管到文末
export function rustItems(text) {
  const code = blank(text);
  const rows = new Uint32Array(code.length + 1).fill(1);
  for (let i = 0; i < code.length; i++) rows[i + 1] = rows[i] + (code[i] === '\n' ? 1 : 0);
  const items = [];
  const next = /#\s*(!?)\s*\[|\b(?:mod|fn)\s+[\p{L}\p{N}_]/gu;
  for (let m; (m = next.exec(code));) {
    const from = rows[m.index];
    if (m[1]) {
      const end = closing(code, next.lastIndex - 1);
      const cond = condOf(text.slice(next.lastIndex, end));
      if (cond) items.push({ from, at: 0, to: rows[code.length], test: testOnly(cond), attrs: [], cfg: cond === 'test' ? [] : [{ line: from, text: flat(text.slice(m.index, end + 1)), cond }] });
      next.lastIndex = end + 1;
      continue;
    }
    const [attrs, cfg] = [[], []];
    let end = m.index, file;
    for (let a; (a = at(ATTR, code, end));) { // 一个条目前面的属性连着认完
      const [start, open] = [end + a[0].search(/\S/), end + a[0].length];
      end = closing(code, open - 1) + 1;
      const body = text.slice(open, end - 1);
      const attr = { line: rows[start], text: flat(text.slice(start, end)) };
      const cond = condOf(body);
      attrs.push(attr);
      if (cond) cfg.push({ ...attr, cond });
      file ??= body.match(/^\s*path\s*=\s*"([^"]+)"\s*$/)?.[1];
    }
    const item = at(ITEM, code, end);
    if (!item) { next.lastIndex = Math.max(next.lastIndex, end); continue; }
    const mod = item[1] === 'mod' ? item[2] : undefined;
    let k = end + item[0].length;
    while (k < code.length && code[k] !== '{' && code[k] !== ';') k = '(['.includes(code[k]) ? closing(code, k) + 1 : k + 1;
    items.push({
      from, at: rows[end + item[0].search(/\S/)], to: rows[code[k] === '{' ? closing(code, k) : Math.min(k, code.length - 1)],
      mod, block: Boolean(mod) && code[k] === '{', file, attrs,
      test: mod ? cfg.some(c => testOnly(c.cond)) : attrs.some(a => RUST_CASE.test(a.text)),
      cfg: cfg.filter(c => c.cond !== 'test'),
    });
    next.lastIndex = k + 1;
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

// 让第 i 项不跑的写法 [{ line, text, key }]：外面一层层和自己身上的编译条件；函数还有 #[ignore] 和里面的提前返回
function switches({ gated, lines }, i) {
  const gates = gated.filter(o => covers(o, i.at)).flatMap(o => o.cfg.map(c => ({ line: c.line, text: c.text, key: c.cond })));
  if (i.mod) return gates;
  const early = lines.slice(i.at, i.to).map((l, n) => ({ line: i.at + n + 1, text: flat(l) })).filter(l => RETURN.test(l.text));
  return [...gates, ...[...i.attrs.filter(a => SKIP.test(a.text)), ...early].map(a => ({ ...a, key: a.text }))];
}

// 一个 .rs 文件的改动按测试的眼光看。d 是 parseDiff 的一项，要带全部上下文（kept），好还原改前改后的全文。返回的一项多这些：
// 每行的 gate：编译条件；units：改之前写在测试里的模块、声明、函数，off 是让它不跑的写法；at：没改的行，改前第几行 → 改后第几行；
// now：改后的 { lines, items, gated }；fresh：加了哪几行；file：改后的文件名，删掉的是原来的；text：改后的全文。
// whole：整个文件都是测试。不是的只留写在里面的测试那几行，当成一个测试文件看：改之前没有测试的当成新建（old 空），改之后一段不剩的当成删掉（path 空）
export function rustView(d, whole) {
  const lay = pairs => pairs.reduce((out, [line, text]) => { out[line - 1] = text; return out; }, []);
  // gated：带编译条件的那几项。每一行都要查一遍，上万个函数的文件不能全扫
  const parse = lines => { const items = rustItems(lines.join('\n')); return { lines, items, gated: items.filter(i => i.cfg.length) }; };
  const kept = d.kept ?? [];
  const was = parse(lay([...d.removed.map(r => [r.line, r.text]), ...kept.map(k => [k.old, k.text])]));
  const now = parse(lay([...d.added.map(a => [a.line, a.text]), ...kept.map(k => [k.line, k.text])]));
  const removed = d.removed.map(r => ({ ...r, gate: gateAt(was.gated, r.line) }));
  const added = d.added.map(a => ({ ...a, gate: gateAt(now.gated, a.line) }));
  const [old, cur] = [rustTests(was.items), rustTests(now.items)];
  const units = was.items.filter(i => i.at && (whole || old.some(o => covers(o, i.at)))).map(i => ({ ...i, off: switches(was, i) }));
  const view = { ...d, removed, added, units, at: new Map(kept.map(k => [k.old, k.line])), now, fresh: new Set(added.map(a => a.line)), file: d.path ?? d.old, text: now.lines.join('\n') };
  if (whole) return view;
  // 整个模块都删了的，不算它的外壳（属性、mod x {、收尾的括号），只看里面的内容去了哪；同一行里还写着内容的不是外壳
  const gone = new Set(d.removed.map(r => r.line));
  const emptied = old.filter(i => i.block && was.lines.slice(i.at - 1, i.to).every((l, n) => !l.trim() || gone.has(i.at + n)));
  const [opens, shuts] = [/^[^{]*\{\s*\}?\s*(?:\/\/.*)?$/, /^\s*\}\s*(?:\/\/.*)?$/];
  const shell = line => emptied.some(i => (line >= i.from && line < i.at) || (line === i.at && opens.test(was.lines[line - 1])) || (line === i.to && shuts.test(was.lines[line - 1])));
  return {
    ...view,
    old: old.length ? d.old : null,
    path: cur.length ? d.path : null,
    removed: removed.filter(r => !shell(r.line) && old.some(i => covers(i, r.line))),
    added: added.filter(a => cur.some(i => covers(i, a.line))),
    part: true,
  };
}

// 原来的一项 unit，改后在 view 的第 line 行：item 是改后的那一项（包进注释了就没有），
// more 是新多出来的让它不跑的写法。按项比，不按行抵：#[ignore]、return; 每条用例都一样，别处删掉的同样一行不能算这一条的
export function rustCompare(unit, view, line) {
  const item = view.now.items.find(i => i.at === line && i.mod === unit.mod);
  const had = unit.off.map(s => s.key);
  const more = !item ? [] : switches(view.now, item).sort((a, b) => view.fresh.has(a.line) - view.fresh.has(b.line)).filter(s => {
    const k = had.indexOf(s.key);
    if (k >= 0) had.splice(k, 1);
    return k < 0;
  });
  return { item, more };
}

// cargo 自己会找、不用声明的入口：<包>/src/lib.rs、main.rs，src/bin/ 和 tests/ 下第一层的 x.rs、x/main.rs
const ENTRY = /^(?:(.*)\/)?(?:src\/(?:lib|main|bin\/[^/]+(?:\/main)?)|tests\/[^/]+(?:\/main)?)\.rs$/;

// 各个 .rs 文件有没有人声明、在什么条件下才编译。read(rev, file) 读一版文件，没有是空串
export function rustFiles(git, read) {
  const itemsOf = memo((rev, file) => rustItems(read(rev, file)));
  // parent 里的声明 i 指哪个文件（x.rs、x/mod.rs 两种写法都列）。beside：parent 的子模块跟它放同一个目录（入口、mod.rs、
  // 被 #[path] 指到的文件），其余的 x.rs 放在 x/ 里；写在「mod tests {」里面的再往下一层
  const targets = (parent, items, i, beside) => {
    const { dir, name } = path.posix.parse(parent);
    const inner = items.filter(o => o.block && covers(o, i.at)).map(o => o.mod);
    const home = path.posix.join(dir, beside ? '' : name, ...inner);
    return i.file ? [path.posix.join(inner.length ? home : dir, i.file)] : [`${i.mod}.rs`, `${i.mod}/mod.rs`].map(f => path.posix.join(home, f));
  };
  // { gate, beside }：声明它的 `mod x;` 带的条件，加上声明所在的文件自己的条件，一路查到包的入口；没人声明的是 null。
  // 先找同目录的文件和上一级的 <目录名>.rs，再往上一层找写在「mod tests {」里面的声明，最后找别处用 #[path] 写明的
  const lookup = memo((rev, file) => {
    const { dir, name } = path.posix.parse(file);
    const entry = file.match(ENTRY);
    if (entry && read(rev, path.posix.join(entry[1] ?? '', 'Cargo.toml'))) return { gate: '', beside: true };
    const [up, mod] = name === 'mod' ? [path.posix.dirname(dir), path.posix.basename(dir)] : [dir, name];
    const find = (pattern, ...where) => {
      let hits = '';
      try { hits = git('grep', '-lzE', '--no-color', '-e', pattern, rev, '--', ...where); } catch {} // 没找到时 git grep 退出码是 1
      const uses = hits.split('\0').filter(Boolean).flatMap(hit => {
        const parent = hit.slice(rev.length + 1);
        const items = itemsOf(rev, parent);
        const names = (i, beside) => i.mod && !i.block && targets(parent, items, i, beside).includes(file);
        if (!items.some(i => names(i, true) || names(i, false))) return []; // 同名的声明多半指别处，先粗筛，省得都往上查
        const above = lookup(rev, parent);
        return !above ? [] : items.filter(i => names(i, above.beside)).map(i => ({ gate: [above.gate, gateAt(items, i.at)].filter(Boolean).join(' && '), beside: name === 'mod' || Boolean(i.file) }));
      });
      return uses.find(u => !u.gate) ?? uses[0];
    };
    const word = mod.replace(/\W+/g, '.+');
    const decl = `mod[[:space:]]+${word}[[:space:]]*;`;
    const near = d => [`:(glob)${d}/*.rs`, `${d}.rs`];
    return find(decl, ...near(up)) ?? find(decl, ...near(path.posix.dirname(up))) ?? find(`[/"]${name === 'mod' ? `${word}/mod` : word}\\.rs"`, '*.rs') ?? null;
  });
  return {
    // 在什么条件下才编译：都没带条件是空串，没人声明是 null（写着用例也不跑）
    gate: (rev, file) => lookup(rev, file)?.gate ?? null,
    // parent 里的声明 i 指的文件，不存在是空
    target: (rev, parent, i) => targets(parent, itemsOf(rev, parent), i, lookup(rev, parent)?.beside).find(f => read(rev, f)),
    // 里面有没有测试：用例、测试模块，或再往下的声明
    holds: (rev, file) => itemsOf(rev, file).some(i => i.test || (i.mod && !i.block)),
  };
}
