// 文档指路检查（check-rules 的 docrefs 规则，agent-kit#332）：文档里指到的文件和小节要在。
// 来由：AGENTS.md 只留导航、操作细节搬进 docs/ 之后，指路的文字断了没人报错。原来三个仓库各写了一份，2026-12-24 收到这里。
// 查三种写法：
// 1. Markdown 链接 [字](路径#小节)：全部现行 .md。
// 2. 反引号里以仓库顶层目录开头的路径 `docs/x.md`：只查入口文档（ENTRY）和 AGENTS.md、CLAUDE.md 直接链接到的。
//    再往下的文档里，这种路径多半说的是别处的文件（用户的项目、运行时数据目录、上游），对着本仓库查全是误报。
// 3. 按标题引用的小节 AGENTS.md「某节」：全部文本文件；测试文件只查注释，字符串多半是样本。
// 不算断的：记录、计划和测试样本（RECORD、DATED）；写着别的仓库名、仓库外的目录的（elsewhere）；写明没有的、举例的（moot）；占位和通配（PLACEHOLDER）；
// 给别的项目用的技能文档里说的用户文件（skillRoot）；.gitignore 忽略的本机文件（ignored）；用到时再建的目录（LATER）。
// 只读某个提交里的内容，不看工作区（.gitignore 除外）。列出一个仓库里全部断了的（含原来就断、规则不拦的）：node git-hooks/doc-refs.mjs <仓库> [提交]
import path from 'node:path';
import { TEST_FILE, gitIn } from './change-guard.mjs';
import { isEntry } from './config.mjs';

const P = path.posix;
const ENTRY = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'CONTRIBUTING.md'];
// 写的是当时或将来的样子，或是测试样本，里面的路径和小节可以不在：按文件名、按目录、按路径里带的日期认
export const RECORD = /(?:^|\/)(?:CURRENT|HANDOFF|DECIDED|LESSONS|CHANGELOG|EVOLUTION|ROADMAP|来由)(?:-[^/]*)?\.md$|(?:^|\/)docs\/(?:.*\/)?(?:history|proposals|research|reviews|thinking-review|handoffs?|tasks)\/|(?:^|\/)(?:归档|archive|evidence|fixtures)\/|20\d{2}-?[01]\d-?[0-3]\d/;
const DATED = /^\s*\|\s*20\d{2}-\d{2}-\d{2}\s*\|/; // 表格第一格是日期：当天的记录
const LATER = /^docs\/(?:adr|history)$/;
const PLACEHOLDER = /[*<>{}$…|≤≥]|\.\.\.|YYYY|NNNN|\bN\b|xx|某|^(?:[A-Za-z]|url|URL|链接)$/;
// 紧挨在前面的词说明是别处的：带连字符的仓库名（agent-kit、digital-twin），或下面这些词
const OTHER = /(?:(?<![\w-])[a-z]\w*-[\w-]*\w|\b(?:[Pp]ost[Pp]ane|[Dd]igi[Ww]orld|[Hh]ermes|[Vv]ault)|数字分身|驿窗|牛马之家|数码世界|(?<!(?:本|同一|当前|这)[一-龥]{0,3})(?:仓库|项目)|骨架|引擎|上游|产出|产物|生成)\s*(?:的\s*)?[（(]?\s*$/;
// 同一句前面说了在仓库外的哪个目录下：「在 `~/x/` 下，……（`a/b.json`）」「数据目录下的 `a/b/`」
const UNDER = /(?:`[~/][^`]*`|(?:数据|状态)目录)\s*(?:下|里)/;
// 「都在 `~/x/`，……：」后面紧跟的表格、列表，说的也是那个目录里的
const LISTS_DIR = /`[~/][^`]*\/`[^。]*[：:]\s*$/, ROW = /^\s*(?:$|\||[-*+]\s|\d+[.)、]\s)/;
// 两处路径之间只有这些，算并列：前一处是别的仓库的，后一处也是
const LISTED = /^(?:（[^（）]*）|[\s、和与及或/])*$/;

// 名字从一串字的开头认起（前面的 (?<!…)），不然碰到很长的一行要逐字重试，会卡死
const SECTION = /(?:\]\((?<link>[^)\s#]+\.md)(?:#[^)\s]*)?\)|(?<name>(?<![\w./~\p{Script=Han}·-])[\w./~\p{Script=Han}·-]*[\w\p{Script=Han}·-]\.md|(?<![\w./-])[A-Z][A-Z-]{2,}))`?\s?(?:的\s?)?(?<list>(?:[、和]?「[^「」\n]+」)+)/gu;
const LINK = /\]\((?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\)/g;
const COMMENT = /^\s*(?:\/\/|\/?\*|#|--|<!--)/;

const decode = to => { try { return decodeURIComponent(to); } catch { return to; } };
// 路径后面跟的 #小节、?查询、:行号、::用例名 不算路径
const bare = to => to.replace(/[?#].*$|:[\d:].*$/, '');
const hashOf = to => to.match(/#(.*)$/)?.[1];
// 一处引用前后的文字。只取近处的，免得很长的一行每处都从头看
const around = (text, m) => [text.slice(Math.max(0, m.index - 2000), m.index), text.slice(m.index + m[0].length, m.index + m[0].length + 300)];

// 某个提交里的文件和目录（相对 git 跑的那个目录）
function tree(git, rev) {
  const files = new Set(git('ls-tree', '-r', '-z', '--name-only', rev, '.').split('\0').filter(Boolean));
  const dirs = new Set();
  for (const f of files) for (let d = P.dirname(f); d !== '.' && !dirs.has(d); d = P.dirname(d)) dirs.add(d);
  return { files, dirs };
}
// 路径在不在。上级是软链接或子模块的看不到里面，当作在
const exists = ({ files, dirs }, p) => {
  if (p === '.' || files.has(p) || dirs.has(p)) return true;
  for (let d = P.dirname(p); d !== '.' && d !== '..'; d = P.dirname(d)) if (files.has(d)) return true;
  return false;
};

// 一次读出很多文件里匹配的行：文件 → [{ line, text }]。显示用的选项写死，不受用户 git 设置影响
function grep(git, rev, match, where) {
  let out = '';
  try {
    out = git('grep', '-n', '-z', '-I', '-G', '--no-color', '--no-column', '--no-full-name', ...match, rev, '--', ...where);
  } catch (err) {
    if (err.status !== 1) throw err; // 1 是一行都没匹配上
  }
  const found = new Map();
  for (const row of out.split('\n')) {
    const [name, line, ...text] = row.split('\0');
    if (!text.length) continue;
    const file = name.slice(rev.length + 1);
    if (!found.has(file)) found.set(file, []);
    found.get(file).push({ line: Number(line), text: text.join('\0').replace(/\r$/, '') });
  }
  return found;
}

const plain = text => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*「」]/g, '').trim();
const slug = text => plain(text).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '').replace(/\s/g, '-');

// 一份 Markdown 里能被指到的：标题、加粗开头、列表项的开头词（names），和 #锚点（anchors）。
// 代码围栏里的行标出来；里面的标题是模板的小节，按名字找得到，没有锚点
export function outline(lines) {
  let fence = '';
  const names = [], anchors = new Set(), rows = [];
  for (const { line, text } of lines) {
    const mark = text.match(/^[\s>]*(`{3,}|~{3,})(.*)$/);
    if (mark && (!fence || (mark[1].startsWith(fence) && !mark[2].trim()))) {
      fence = fence ? '' : mark[1];
      continue;
    }
    rows.push({ line, text, fenced: Boolean(fence) });
    const heading = text.match(/^ {0,3}#{1,6}\s+(.*?)\s*#*$/)?.[1];
    if (heading !== undefined) names.push({ text: plain(heading) });
    if (fence) continue;
    if (heading !== undefined) {
      const base = slug(heading);
      let id = base;
      for (let n = 1; anchors.has(id); n += 1) id = `${base}-${n}`;
      anchors.add(id);
    }
    const item = text.match(/^[\s>]*(?:[-*+]|\d+[.)、])\s+(.*)$/)?.[1];
    const bold = (item ?? text.trimStart()).match(/^\*\*(.+?)\*\*/)?.[1];
    if (bold) names.push({ text: plain(bold) });
    else if (item) names.push({ text: plain(item), start: true });
    for (const [, id] of text.matchAll(/<[a-z][^>]*\s(?:id|name)=["']([^"']+)["']/gi)) anchors.add(id.toLowerCase());
  }
  return { rows, names, anchors };
}
// 名字要占满标题里的一段：「配置」算「五、配置」，「报告」不算「报告与验收」；一段的开头四个字以上对得上也算（「已定内容」对「已定内容要改，…」）。
// 列表项只认开头，而且要占满一段。十个字以上的当照抄原文，正文里有这句（不是又一处引用）就找得到
const EDGE = /[\s、，,：:；;。（）()·/|—–]/;
const inTitle = ({ text, start }, name) => {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    if ((at === 0 || (!start && EDGE.test(text[at - 1]))) && (end === text.length || EDGE.test(text[end]) || (!start && name.length >= 4))) return true;
    if (start) return false;
  }
  return false;
};
const hasSection = ({ names, rows }, name) => names.some(n => inTitle(n, name)) || (name.length >= 10 && rows.some(r => plain(r.text.replace(/「[^」]*」/g, '')).includes(name)));

const sentence = before => before.slice(Math.max(before.lastIndexOf('。'), before.lastIndexOf('；')) + 1);
const elsewhere = before => OTHER.test(before) || UNDER.test(sentence(before));
// 写明没有的、不一定有的、只是举例的，不是指路：
// 「原 …」「没有 …」「删掉了 …」「如 …」「… 一并删除」「…，有的话先看」「… 在 git 历史里」「从 …「某节」搬来」
const moot = (before, after) => /(?:(?<![还复])原|没有|(?<!正)如|(?:删掉|删除|移除|去掉)了)\s*$/.test(before)
  || /^\s*(?:(?:一并|已经?|也|都)(?:删|移除|去掉)|(?:删掉|删除|移除|去掉)了)/.test(after)
  || /^[^。；]{0,15}(?:有的话|没有(?:就|则|的话))/.test(after)
  || /^(?:(?!\.\s)[^。])*(?:\b(?:in|from) git history|(?:在|见|查)\s*git 历史)/i.test(after)
  || (/从\s*$/.test(before) && /^[^。；]*(?:搬|挪|移|拆|迁)/.test(after));

// .gitignore 忽略的本机文件，库里看不到。目录要带斜杠再问一遍，本机还没有这个目录时 git 才认得；
// 有一个路径穿过本机的软链接（worktree 里的 node_modules 常是），git 就整批报错：改成一个一个问，穿过去的也是本机才有的
function ignored(git, paths) {
  const ask = list => {
    try {
      return git('check-ignore', '--no-index', '--', ...list).split('\n');
    } catch (err) {
      if (err.status === 1) return []; // 一个都没被忽略
      return list.length > 1 ? list.flatMap(p => ask([p])) : list;
    }
  };
  return new Set(paths.length ? ask(paths.flatMap(p => [p, `${p}/`])).map(p => p.replace(/\/$/, '')) : []);
}

// 列出一个提交里断了的引用：[{ file, line, ref（原样）, why }]。
// alsoKnown：另外还认得的文件。比较两个提交时传另一边的：文件或整个目录被删了，指着它的反引号路径和小节引用才认得出来。
// everything：记录类的、所有文档里的反引号路径也查。给「原来断没断」当底用，不然文档搬了家、刚被入口链接到，旧断链会算成新的。
export function danglingRefs(git, rev = 'HEAD', { alsoKnown = [], everything = false } = {}) {
  const at = tree(git, rev);
  const known = new Set([...at.files, ...alsoKnown]);
  const top = new Set([...known].filter(f => f.includes('/')).map(f => f.split('/')[0]));
  const byName = Map.groupBy([...known].filter(f => f.endsWith('.md')), f => P.basename(f));
  // 软链接（CLAUDE.md 指向 AGENTS.md 的）和软链接目录里的读不到内容，不在 docs 里，小节就不核对
  const docs = new Map([...grep(git, rev, ['-e', ''], ['*.md'])].map(([file, lines]) => [file, outline(lines)]));
  const code = grep(git, rev, ['-e', '「', '--and', '(', '-e', '\\.md', '-e', '[A-Z][A-Z][A-Z]', ')'], ['.', ':!*.md', ':!*.html']);

  const nav = new Set(ENTRY);
  for (const from of ['AGENTS.md', 'CLAUDE.md']) for (const { text } of docs.get(from)?.rows ?? []) for (const [, a, b] of text.matchAll(LINK)) nav.add(P.normalize(bare(decode(a ?? b))));
  // 给别的项目用的技能（有 SKILL.md 的目录）；.agents/、.claude/ 下的是给本仓库用的，当普通文档
  const skillRoot = file => {
    for (let d = P.dirname(file); d !== '.'; d = P.dirname(d)) if (known.has(P.join(d, 'SKILL.md'))) return d.startsWith('.') ? '.' : d;
    return '.';
  };

  const found = [];
  const missing = (hit, target) => { if (!LATER.test(target)) found.push({ ...hit, target, why: `没有 ${target}` }); };
  const noSection = (hit, target) => found.push({ ...hit, why: `${target} 里没有这一节` });
  const checkHash = (hit, target, hash) => { if (hash && !/^L\d+(?:-L?\d+)?$/.test(hash) && docs.has(target) && !docs.get(target).anchors.has(slug(hash))) noSection(hit, target); };

  const links = (file, line, text) => {
    for (const [, a, b] of text.replace(/`[^`]*`/g, '').matchAll(LINK)) {
      const raw = a ?? b, to = decode(raw), p = bare(to), hash = hashOf(to);
      if (/^(?:[a-z][a-z\d+.-]*:|[/~])/i.test(to) || PLACEHOLDER.test(p) || PLACEHOLDER.test(hash ?? '') || (p && !/[./]/.test(p) && !/^[A-Z]+$/.test(p))) continue;
      const target = p ? P.normalize(P.join(P.dirname(file), p)).replace(/\/$/, '') : file;
      if (target.startsWith('..')) continue;
      const hit = { file, line, ref: `](${raw})` };
      if (exists(at, target)) checkHash(hit, target, hash);
      else missing(hit, target);
    }
  };

  // 从文档自己的目录往上，一级一级拼起来找
  const upward = (file, to, root, has) => {
    const hits = [];
    for (let d = P.dirname(file); ; d = P.dirname(d)) {
      const t = P.normalize(P.join(d, to)).replace(/\/$/, '');
      if (!t.startsWith('..') && has(t)) hits.push(t);
      if (d === root || d === '.') return hits;
    }
  };

  const ticks = (file, line, text) => {
    let foreignEnd = -1;
    // 反引号成对认，不然「`npm test`、`docs/x.md`」会拿前一段的收尾配后一段的开头。带空格的是命令，不是路径
    for (const m of text.matchAll(/(?<!`)`([^`]+)`(?!`)/g)) {
      const p = bare(m[1]), hash = hashOf(m[1]), [before, after] = around(text, m);
      if (elsewhere(before) || (foreignEnd >= 0 && LISTED.test(text.slice(foreignEnd, m.index)))) { foreignEnd = m.index + m[0].length; continue; }
      const target = P.normalize(p).replace(/\/$/, '');
      if (/\s/.test(p) || !p.includes('/') || !top.has(p.split('/')[0]) || PLACEHOLDER.test(m[1]) || moot(before, after)) continue;
      const hit = { file, line, ref: m[0] };
      const [there] = upward(file, p, '.', t => exists(at, t));
      if (there) checkHash(hit, there, hash);
      else missing(hit, target);
    }
  };

  const saidElsewhere = new Set(); // 这份文档里说过是别处的小节，后面再提不用每次写「项目 …」
  const sections = (file, line, text) => {
    const root = skillRoot(file);
    const inRoot = f => root === '.' || f.startsWith(`${root}/`);
    // 说的是哪份文档：按路径往上找；没写目录的，再按文件名在全仓库找。
    // 技能文档先在自己目录里找，而且 AGENTS.md、README.md 这类不按文件名找：说的是用户项目的，目录里就算带着一份骨架也不是它。
    // 自己目录里没有、写了目录、仓库里正好有这份的，说的是本仓库的；记录类除外，用户项目多半也有一份
    const resolve = to => {
      const near = upward(file, to, root, t => known.has(t) && inRoot(t));
      if (near.length || (root !== '.' && ENTRY.includes(to))) return near;
      if (to.includes('/')) return [P.normalize(to)].filter(t => known.has(t) && !RECORD.test(t));
      return (byName.get(to) ?? []).filter(f => inRoot(f) && !RECORD.test(f));
    };
    for (const m of text.matchAll(SECTION)) {
      const { link, name, list } = m.groups;
      const [lead, after] = around(text, m), before = lead.replace(link ? /\[[^[\]]*$/ : /[`[]+$/, ''); // 链接自己的文字不算「前面的词」
      const written = link ?? name, names = [...list.matchAll(/「([^」]+)」/g)].map(x => x[1]);
      const said = section => `${file}\0${written}\0${section}`;
      if (elsewhere(before)) for (const section of names) saidElsewhere.add(said(section));
      if (elsewhere(before) || moot(before, after)) continue;
      if (/^[a-z]+:|^[/~]/.test(written) || PLACEHOLDER.test(written)) continue;
      let to = written, targets;
      if (link) targets = [P.normalize(P.join(P.dirname(file), link))];
      else {
        if (!to.endsWith('.md')) to += '.md';
        // 中文紧贴着路径写的（见docs/x.md），从中文和英文交界处再试
        for (const s of [to, ...[...to.matchAll(/(?<=\p{Script=Han})(?=[\w.])/gu)].map(x => to.slice(x.index))]) if ((targets = resolve(s)).length) { to = s; break; }
        if (!targets.length && root === '.' && top.has(to.split('/')[0]) && to.includes('/')) targets = [P.normalize(to)];
      }
      if (!targets.length || P.basename(targets[0]) === 'CURRENT.md') continue; // CURRENT.md 的小节会归档，不拿来核对
      const there = targets.filter(t => at.files.has(t));
      for (const section of names) {
        if (!plain(section) || PLACEHOLDER.test(section) || saidElsewhere.has(said(section))) continue;
        const hit = { file, line, ref: `${written}「${section}」` };
        if (!there.length) { if (!link) missing(hit, targets[0]); } // 链接本身断了的，上面 links 已经报过
        else if (!there.some(t => !docs.has(t) || hasSection(docs.get(t), plain(section)))) noSection(hit, there[0]);
      }
    }
  };

  for (const [file, { rows }] of docs) {
    if (RECORD.test(file) && !everything) continue;
    let listsDir = false;
    for (const { line, text, fenced } of rows) {
      if (DATED.test(text) && !everything) continue;
      if (!ROW.test(text)) listsDir = LISTS_DIR.test(text);
      if (!fenced) links(file, line, text);
      if (!fenced && !listsDir && (nav.has(file) || everything)) ticks(file, line, text);
      sections(file, line, text);
    }
  }
  for (const [file, lines] of code) {
    if (RECORD.test(file) && !everything) continue;
    for (const { line, text } of lines) if (!TEST_FILE.test(file) || COMMENT.test(text)) sections(file, line, text);
  }
  if (everything) return found; // 当底用的，多列几处本机文件不碍事，省一次查询
  const local = ignored(git, [...new Set(found.map(r => r.target).filter(Boolean))]);
  return found.filter(r => !local.has(r.target));
}

// 从 base 到 rev 之间弄断的和新写就断的：rev 里断了、base 里没断的。改了名的文档按原来的名字比
export function newlyDangling(git, base, rev = 'HEAD') {
  if (git('rev-parse', `${rev}^{commit}`).trim() === base) return [];
  const [was, now] = [tree(git, base).files, tree(git, rev).files];
  const bad = danglingRefs(git, rev, { alsoKnown: was });
  if (!bad.length) return [];
  const renamed = new Map();
  const names = git('diff', '--name-status', '-z', '--relative', '--find-renames', '--diff-filter=R', base, rev).split('\0');
  for (let i = 0; i + 2 < names.length; i += 3) renamed.set(names[i + 2], names[i + 1]);
  const old = new Set(danglingRefs(git, base, { alsoKnown: now, everything: true }).map(r => `${r.file}\0${r.ref}`));
  return bad.filter(r => !old.has(`${renamed.get(r.file) ?? r.file}\0${r.ref}`));
}

if (isEntry(import.meta.url)) {
  try {
    const all = danglingRefs(gitIn(path.resolve(process.argv[2] || '.')), process.argv[3]);
    for (const r of all) console.log(`${r.file}:${r.line}  ${r.ref}：${r.why}`);
    console.log(`共 ${all.length} 处`);
  } catch (err) {
    console.error(`列不出来：${err.message}`);
    process.exitCode = 1;
  }
}
