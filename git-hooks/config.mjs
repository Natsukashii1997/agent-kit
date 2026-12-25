// 各仓库的钩子差异只写在 scripts/hooks.json，共用实现（pre-push.mjs、check-rules.mjs）从这里读。
// 写法（全部可省，省了就用下面的默认值）：
// {
//   "说明": "给人看的备注，字符串或字符串数组，程序不读",
//   "prePushTests": "npm test",                 推送前跑的测试命令，交给 sh -c；全量超过 3 分钟的只放快的部分
//   "prePushTimeoutSec": 600,                    推送前测试的总超时，正整数秒，默认 600
//   "checkRules": false,                        不跑规则检查；或写成下面的对象，只写和默认值不同的项
//   "checkRules": {
//     "scan": ["src", "server"],                扫 G-02、G-07 和「只做电脑版」的源码目录，不存在的跳过；可以写多层路径如 apps/web/src
//     "scanSh": ["scripts", "bin"],             扫 G-08 的 shell 脚本目录
//     "exts": [".js", ".ts"],                   源码扩展名（「只做电脑版」另外还查 .css .scss .less .vue .svelte .html）
//     "skipDirs": ["node_modules"],             目录名等于这些的整个跳过
//     "allowedDeps": ["@playwright/test"],      package.json 依赖白名单，要加依赖先改这里并在交接里说明理由
//     "mobileOk": ["web/src/pages/m/**"],      常浩点名要手机版的文件（相对仓库根目录，* 不跨目录、** 跨目录、? 一个字符），不查「只做电脑版」；在「说明」里写哪天点的名
//     "budgets": { "LESSONS.md": 126000 },      规则文件的篇幅上限（字节），和默认的 AGENTS.md、CLAUDE.md 各 20000 合并；调高要在「说明」里写常浩哪天同意的
//     "ruleFiles": ["global/**/*.md"],          AGENTS.md、CLAUDE.md 之外还算规则文件的（写法同 mobileOk），变大时要在提交说明里写「强制：…」
//     "off": ["listen", "origin"]               关掉的规则（名字见 check-rules.mjs 的 RULES），在「说明」里写为什么
//   }
// }
// 拼错的键直接报错：写错一个字母就悄悄用默认值，比报错更难查。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 是不是被直接运行（node xxx.mjs）。比真实路径：临时目录在 macOS 上经过软链接（/var → /private/var）
export function isEntry(metaUrl) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export const CONFIG_FILE = path.join('scripts', 'hooks.json');

export const HOOK_NAMES = ['pre-push', 'commit-msg'];

export const DEFAULTS = {
  prePushTests: 'node --test tests/*.test.mjs',
  prePushTimeoutSec: 600,
  checkRules: {
    scan: ['src', 'server'],
    scanSh: ['scripts', 'bin'],
    exts: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.svelte'],
    skipDirs: ['node_modules'],
    allowedDeps: [],
    mobileOk: [],
    budgets: { 'AGENTS.md': 20_000, 'CLAUDE.md': 20_000 },
    ruleFiles: [],
    off: [],
  },
};

const NOTE = '说明';
const isNote = v => typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'));
const isList = v => Array.isArray(v) && v.every(x => typeof x === 'string');
const isRelative = p => Boolean(p) && !p.startsWith('/') && !p.split('/').includes('..');
// 一条篇幅上限写得对不对。改动门禁（change-guard.mjs 的 budgetChanges）也按它认，不另写一份
export const isBudget = (file, n) => isRelative(file) && !/[*?]/.test(file) && Number.isInteger(n) && n > 0;

// 读 <root>/scripts/hooks.json，和默认值合并。没有这个文件就全用默认值；写错了抛出带文件名的错误。
// ruleNames：check-rules 的规则名，用来查 off 里有没有写错的
export function readConfig(root, ruleNames = []) {
  const file = path.join(root, CONFIG_FILE);
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${CONFIG_FILE} 不是合法 JSON：${err.message}`);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${CONFIG_FILE} 要是一个 JSON 对象`);
  const bad = msg => new Error(`${CONFIG_FILE}：${msg}`);
  for (const [key, value] of Object.entries(raw)) {
    if (key === NOTE) {
      if (!isNote(value)) throw bad('「说明」要是字符串或字符串数组');
    } else if (key === 'prePushTests') {
      if (typeof value !== 'string' || !value.trim()) throw bad('prePushTests 要是非空字符串（交给 sh -c 跑的命令）');
    } else if (key === 'prePushTimeoutSec') {
      if (!Number.isSafeInteger(value) || value <= 0) throw bad('prePushTimeoutSec 要是正整数秒');
    } else if (key === 'checkRules') {
      if (value !== false && (!value || typeof value !== 'object' || Array.isArray(value))) throw bad('checkRules 要是 false 或对象');
    } else throw bad(`不认识的键「${key}」，能写的只有 说明、prePushTests、prePushTimeoutSec、checkRules`);
  }
  let checkRules = false;
  if (raw.checkRules !== false) {
    checkRules = { ...DEFAULTS.checkRules };
    for (const [key, value] of Object.entries(raw.checkRules || {})) {
      if (key === NOTE) continue;
      if (!(key in DEFAULTS.checkRules)) throw bad(`checkRules 里不认识的键「${key}」，能写的只有 ${Object.keys(DEFAULTS.checkRules).join('、')}`);
      if (key === 'budgets') {
        const ok = value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([f, n]) => isBudget(f, n));
        if (!ok) throw bad('checkRules.budgets 要写成 { "相对仓库根目录的文件": 字节数 }：文件写完整路径（不支持 * ? 通配），字节数是正整数');
        checkRules.budgets = { ...DEFAULTS.checkRules.budgets, ...value };
        continue;
      }
      if (!isList(value)) throw bad(`checkRules.${key} 要是字符串数组`);
      // 写了扫描目录却一个都不在（多是拼错，如 srcs）：规则检查等于没查还报通过，直接报错。写空数组是有意不扫，照常（#141 审查 P2-04）
      if ((key === 'scan' || key === 'scanSh') && value.length && !value.some(d => fs.existsSync(path.join(root, d))))
        throw bad(`checkRules.${key} 写的 ${value.join('、')} 一个都不存在，规则检查等于没查：改成实际的目录，有意不扫写 []`);
      if ((key === 'mobileOk' || key === 'ruleFiles') && !value.every(isRelative))
        throw bad(`checkRules.${key} 每项要是相对仓库根目录的路径（不以 / 开头、不含 ..），现在是 ${value.join('、')}`);
      if (key === 'exts' && value.some(e => !/^\.\w+$/.test(e))) throw bad(`checkRules.exts 每项要是「.js」这样以点开头的扩展名，现在是 ${value.join('、')}`);
      checkRules[key] = value;
    }
    const unknown = checkRules.off.filter(name => ruleNames.length && !ruleNames.includes(name));
    if (unknown.length) throw bad(`checkRules.off 里有不认识的规则 ${unknown.join('、')}，能关的只有 ${ruleNames.join('、')}`);
  }
  return {
    prePushTests: raw.prePushTests ?? DEFAULTS.prePushTests,
    prePushTimeoutSec: raw.prePushTimeoutSec ?? DEFAULTS.prePushTimeoutSec,
    checkRules,
  };
}
