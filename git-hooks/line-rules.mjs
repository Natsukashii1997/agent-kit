// 写进代码就认得出来的坑：只查本分支新加的行，一条一项，由 check-rules.mjs 调用（agent-kit#342）。
// 每项的真实错误样本和改好的写法在 tests/fixtures/line-rules.json，tests/line-rules.test.mjs 逐项真跑，没有样本的规则测试会红。
// 确实该这么写的，在那一行注释里写编号和理由，例如 `// G-30：量的就是真实截止时间，上限留了 5 倍余量`。
import { RUST_TEST_FILE } from './rust-tests.mjs';

const CODE = /\.(?:[cm]?[jt]sx?|py|sh|swift|rs|go|vue|svelte)$/;
const TEST = new RegExp(String.raw`(?:^|\/)(?:tests?|__tests__|Tests|e2e)\/|\.(?:test|spec)\.|(?:^|\/)test_|_test\.|${RUST_TEST_FILE.source}`);
const TEST_CODE = new RegExp(`^(?=.*(?:${TEST.source})).*${CODE.source}`);

// 测试拿真实耗时卡上限的写法，一种语言一条：[写法, 里面的数字按几秒算]
const SPENT = String.raw`\b(?:took|spent|elapsed)`;
const PY_CLOCK = String.raw`\w+\.(?:monotonic|perf_counter|time)\(\)\s*-\s*\w+`;
const PY_SPENT = String.raw`(?:${PY_CLOCK}|${SPENT})\s*,\s*(\d[\d_.]*)`;
const JS_CLOCK = String.raw`(?:\b(?:Date|performance)\.now\(\)\s*-\s*\w+|${SPENT})`;
const WALL_CLOCK = [
  [String.raw`${JS_CLOCK}\s*<=?\s*(\d[\d_]*)`, 0.001],
  [String.raw`${JS_CLOCK}\s*\)\s*\.toBeLessThan(?:OrEqual)?\(\s*(\d[\d_]*)`, 0.001],
  [String.raw`\bassert\s+${PY_CLOCK}\s*<=?\s*(\d[\d_.]*)`, 1],
  [String.raw`assertLess(?:Equal)?\(\s*${PY_SPENT}`, 1],
  [String.raw`\belapsed(?:\(\))?\s*<=?\s*(?:\w+::)*Duration::from_millis\((\d[\d_]*)`, 0.001],
  [String.raw`\belapsed(?:\(\))?\s*<=?\s*(?:\w+::)*Duration::from_secs\((\d[\d_]*)`, 1],
  [String.raw`\belapsed\(\)\.as_millis\(\)\s*<=?\s*(\d[\d_]*)`, 0.001],
  [String.raw`\belapsed\(\)\.as_secs(?:_f\d\d)?\(\)\s*<=?\s*(\d[\d_.]*)`, 1],
  [String.raw`\btimeIntervalSince\w*(?:\([^()]*\))?\s*<=?\s*(\d[\d_.]*)`, 1],
].map(([re, unit]) => [new RegExp(re), unit]);
// Python 的断言常拆成两行，数字在第二行：上一行停在 assertLess( 的，接回来再看
const SECOND_HALF = new RegExp(String.raw`^\s*${PY_SPENT}`);
const rejoin = (line, before) => (SECOND_HALF.test(line) && /assertLess(?:Equal)?\(\s*$/.test(before) ? `assertLess(${line.trim()}` : line);
// 轮询、等到什么为止、没到点先跳过的，不是断言
const WAITS = /^\s*(?:\}\s*)?(?:else\s+)?(?:while|if|until|guard)\b|\bwhile\s*\(/;
// 只给被测程序几秒，替身启动慢一点，时限就先到了。当环境变量传的才算：数字带引号，shell 里等号两边没空格，写在 env: { … } 里
const LIMIT = String.raw`_(?:BUDGET|TIMEOUT|DEADLINE)(?:_S(?:EC(?:OND)?S?)?)?`;
const SHORT_BUDGET = new RegExp(String.raw`${LIMIT}(?:["']?\s*[:=]\s*(["'])[1-9](?:\.\d+)?\1|=[1-9](?:\.\d+)?(?=\s|$))|\benv\s*[:=]\s*\{.*${LIMIT}["']?\s*:\s*[1-9](?:\.\d+)?(?=\s*[,}])`);

// 会写 launchd 任务的文件
const LAUNCHD = /\.(?:plist|sh|py|[cm]?[jt]s|swift)$/;
// launchd 起的第一个程序：ProgramArguments 的第一项，或者 Program
const FIRST_PROGRAM = /<key>Program(?:Arguments<\/key>\s*<array>|<\/key>)\s*<string>([^<\n]*)<\/string>/g;
// 是不是应用包里的程序：路径直接写着，或者写成变量（可以套一层转义函数）、同一个文件里给它赋的值是
const inBundle = (program, src) => {
  const name = program.startsWith('/') ? null : /^\W*(?:\w+\()?([A-Za-z_]\w*)/.exec(program)?.[1];
  return /\/Contents\/MacOS\//.test(program) || Boolean(name) && new RegExp(`\\b${name}\\s*=.*/Contents/MacOS/`).test(src);
};

// 每项 { kind, id, files, test(line, ctx), say }，exempt 是另外认的行内说明。ctx = { file, src: 这个文件现在的全文, before: 上一行, has(正则文本, 看哪些文件): 仓库别的代码文件里有没有 }
export const LINE_RULES = [
  {
    kind: 'localday', id: 'G-02', files: CODE, exempt: /北京时间/,
    test: (line, ctx) => !TEST.test(ctx.file) && /\.toISOString\(\)\s*\.(?:slice\(\s*0\s*,\s*10\s*\)|split\(\s*['"]T['"]\s*\)\s*\[0\])(?!\s*={2,3})/.test(line) && !/TZ|\+\s*8\s*\*|28_?800|\+08:00|T\d{2}:\d{2}:\d{2}Z/.test(line),
    say: '`toISOString()` 截前 10 位得到的是 UTC 的日期，北京时间 0 点到 8 点会算成前一天（全局坑 G-02）。用 `new Date(t).toLocaleDateString(\'sv-SE\', { timeZone: \'Asia/Shanghai\' })`；截的确实是北京时间，在行内注释写「北京时间」',
  },
  {
    kind: 'clock', id: 'G-30', files: TEST_CODE,
    test: (line, ctx) => {
      if (WAITS.test(line)) return false;
      if (SHORT_BUDGET.test(line)) return true;
      const text = rejoin(line, ctx.before);
      return WALL_CLOCK.some(([re, unit]) => Number(re.exec(text)?.[1].replaceAll('_', '')) * unit < 30);
    },
    say: '测试拿真实耗时卡了一个 30 秒以内的上限，或者只给被测程序几秒，机器一忙就偶发失败，放宽几秒治不好：上限 15 秒的跑出过 15.307 秒（全局坑 G-30）。验「到时限就停」「没等满」用测试自己的钟，或者验先后次序、调用次数；起进程、等握手单给一段充足的时间，不算在被测的时限里',
  },
  {
    kind: 'enoent', id: 'G-45', files: CODE,
    test: (line, ctx) => /ENOENT/.test(line) && /没有?安装|未安装|not[ _-]?installed/i.test(line) && !/^\s*(?:\/\/|#|\*)/.test(line) && !TEST.test(ctx.file), // G-45：规则自己
    say: '工作目录不存在时，起子进程同样报 `ENOENT`，会把装好的命令说成没安装（全局坑 G-45）。起进程前先建好工作目录；报「没安装」之前，先用不带 cwd 的 `--version` 探一次', // G-45：规则自己
  },
  {
    kind: 'openid', id: 'G-43', files: CODE,
    test: (line, ctx) => /\bou_[0-9a-f]{20,}/.test(line) && !TEST.test(ctx.file) && ctx.has('ou_[0-9a-f]{20,}', f => !TEST.test(f)),
    say: '飞书 open_id 按应用区分，换一个机器人就全部失效；仓库里已经有别的文件写了一个（全局坑 G-43）。只在一个模块里定义，别处引用',
  },
  {
    kind: 'fontcss', id: 'G-44', files: /\.(?:[cm]?[jt]sx?|css|scss|vue|svelte)$/,
    test: line => /@fontsource(?:-variable)?\/[^'"`]+['"`]/.test(line) && /\bimport\b|\brequire\b/.test(line) && !/latin/.test(line),
    say: '整包引入的西文字体自带一套窄版全角标点，会盖掉中文字体的「，。」（全局坑 G-44）。引它的 latin 子集，或自己写 `@font-face` 并限定 `unicode-range`',
  },
  {
    kind: 'keepalive', id: 'G-50', files: LAUNCHD,
    test: (line, ctx) => /<key>KeepAlive<\/key>\s*<(?:true|dict)|["']KeepAlive["']\s*:\s*(?:True|true|\{)/.test(line) && !TEST.test(ctx.file) && !/ProcessType/.test(ctx.src),
    say: '常驻服务没写 `ProcessType`，launchd 会限它的 CPU 和磁盘，机器一忙就超时（全局坑 G-50）。有人等着它响应的写 `Interactive`，后台跑的写 `Background`',
  },
  {
    kind: 'launchdapp', id: 'G-56', files: LAUNCHD,
    test: (line, ctx) => /<string>/.test(line) && !TEST.test(ctx.file) && [...ctx.src.matchAll(FIRST_PROGRAM)].some(m => line.includes(m[0].split('\n').at(-1).trim()) && inBundle(m[1], ctx.src)),
    say: 'launchd 直接起应用包里的程序：登录后它给起的程序记一条启动规则，自签的只能按哈希记，应用换一次新版就对不上，第一次启动被系统结束，屏幕上弹「意外退出」（全局坑 G-56）。第一项写 `/usr/bin/env`，应用的路径放第二项；有开发者签名的、每次换新版都重装任务的不受影响',
  },
  {
    kind: 'profiledir', id: 'G-52', files: CODE,
    test: (line, ctx) => /--user-data-dir=|\buserDataDir\b|launchPersistentContext\(/.test(line) && /mkdtemp/.test(ctx.src) && !/\brm(?:Sync|dirSync)?\(|rimraf|rmtree|removeItem|TemporaryDirectory|\brm -rf?\b/.test(ctx.src),
    say: '临时浏览器配置目录用完没删：以前两天堆出 424 个、14.8 GB（全局坑 G-52）。浏览器退出后删掉自己建的那个目录，出错的路径也要删；用 Playwright 的 `launch()` 就不用自己管',
  },
  {
    kind: 'chromestub', id: 'G-54', files: TEST,
    test: (line, ctx) => /\b(?:globalThis|window)\.chrome\s*=|\bconst chrome\s*=\s*\{/.test(line) && !/--load-extension/.test(ctx.src) && !ctx.has('--load-extension'),
    say: '插件测试全靠自己写的 `chrome` 替身，没有一条在真浏览器里装过插件：替身照想象写，测试全绿也说明不了什么（全局坑 G-54）。先加一条用 Playwright 加 `--load-extension` 的真实测试',
  },
  {
    kind: 'reinject', id: 'G-35', files: /(?:^|\/)(?:manifest\.json|wxt\.config\.[jt]s)$/,
    test: (line, ctx) => /["']?content_scripts["']?\s*:/.test(line) && !ctx.has('scripting\\.executeScript|registerContentScripts'),
    say: '插件更新后，已经打开的标签页里还是旧脚本，和新后台断开，功能会卡住（全局坑 G-35）。后台在 `runtime.onInstalled` 里用 `scripting.executeScript` 给已开的标签页补装一次',
  },
];

// 这一行撞上了哪几条；on(kind) 决定哪几条开着
export function brokenBy(line, ctx, on = () => true) {
  return LINE_RULES.filter(r => on(r.kind) && r.files.test(ctx.file) && !(r.exempt ?? /$^/).test(line) && !new RegExp(`${r.id}[：:]\\s*\\S`).test(line) && r.test(line, ctx));
}

// 一份代码里写死的取值清单：三个以上连着写的字符串或数字，用逗号或竖线隔开（数组、集合、联合类型、match 分支）。
// 命令参数（有 - 或 + 开头的）不算。返回 [{ key, set, line }]
const ITEM = String.raw`(?:"[^"\n]{1,40}"|'[^'\n]{1,40}'|(?<![\w.$-])\d[\d_]*(?![\w.]))`;
const LIST = new RegExp(`${ITEM}(?:\\s*[,|]\\s*${ITEM}){2,}`, 'g');
export function valueLists(src) {
  return [...src.matchAll(LIST)].map(m => {
    const set = [...new Set(m[0].match(new RegExp(ITEM, 'g')).map(v => v.replace(/^['"]|['"]$/g, '')))].sort();
    return { key: JSON.stringify(set), set, line: src.slice(0, m.index).split('\n').length };
  }).filter(l => l.set.length >= 3 && !l.set.some(v => /^[-+]|^\W*$/.test(v)));
}

// 改了一份取值清单，还有别处留着改之前的那一份（全局坑 G-31）：before、after 是同一个文件改前改后的全文，
// othersWith(取值) 给出写着这个值的别的代码文件 [{ file, src }]。返回 [{ line, set, file, at }]：本文件第 line 行改了，file 第 at 行还是旧的
export function staleCopies(file, before, after, othersWith) {
  const [was, now] = [valueLists(before), valueLists(after)];
  const count = (lists, key) => lists.filter(l => l.key === key).length;
  const out = [];
  for (const key of new Set(was.map(l => l.key))) {
    if (count(now, key) >= count(was, key)) continue;
    const old = was.find(l => l.key === key);
    const next = now.find(l => !count(was, l.key) && l.set.filter(v => old.set.includes(v)).length >= Math.max(2, old.set.length / 2));
    if (!next) continue;
    const longest = old.set.reduce((a, b) => (b.length > a.length ? b : a));
    for (const o of [{ file, src: after }, ...othersWith(longest)]) {
      const lines = o.src.split('\n');
      const kept = l => lines.slice(Math.max(0, l.line - 2), l.line).some(t => /G-31[：:]\s*\S/.test(t));
      for (const l of valueLists(o.src)) if (l.key === key && !kept(l)) out.push({ line: next.line, set: old.set, file: o.file, at: l.line });
    }
  }
  return out;
}
export const isTestFile = file => TEST.test(file);
export const isCode = file => CODE.test(file);
