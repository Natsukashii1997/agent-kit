// LESSONS.md 里留着正文的卡，各在什么时候送出去（agent-kit#342）。机器判不了写得对不对，只认得出「正在写这类代码」：命中就送那句话，不拦。
// 每张卡都要有会碰到的样例和盲测成绩（tests/fixtures/lesson-cards.json），tests/lesson-contract.test.mjs 核对。
import { contents } from './writing.mjs';

// 读文件出了错又当没事：JS、Python、Swift、Rust。第一组括号是读的那个路径，写在里面时才有。
// 重复的部分都要有唯一的断法，不然碰上一长串斜杠、一行几万字的文件会算到钩子超时，这一次的检查就全跳过了（#343 审查 P2-05）
const JS = String.raw`\}\s*catch\s*(?:\(\w*\))?\s*\{\s*(?:\/\/[^\n]*\n\s*)*(?:return\b[^\n;]{0,60};?\s*(?:\/\/[^\n]*\n\s*)*)?\}|\.catch\(\s*\(?\w*\)?\s*=>\s*(?:null|undefined|\[\]|''|\(?\{)`;
const PY = String.raw`except[^\n]*:\s*(?:return\b[^\n]{0,30}|pass\b|\w+\s*=\s*(?:\{\}|\[\]|None))`;
const RS = String.raw`[^\n;]{0,120}(?:\.ok\(\)|unwrap_or)`;
const SWALLOWS = [
  String.raw`readFile(?:Sync)?\(\s*([\w$.]+(?:\([^()\n]*\))?)?[\s\S]{0,300}?(?:${JS})`,
  String.raw`(?:(?<![\w.])([\w.]+)|\))\.read_text\([\s\S]{0,300}?${PY}`,
  String.raw`(?<!\bos\.|\w)open\(\s*(?:([\w.]+)(?![\w.]|\s*=))?(?![^\n()]{0,60}['"][wax][bt+]*['"])[\s\S]{0,300}?${PY}`, // 为写而打开的、参数名（encoding=）不算
  String.raw`try\?\s*(?=Data\(contentsOf|JSONDecoder|PropertyListDecoder)(?:[^\n]{0,120}?contentsOf:\s*([\w.]+))?`,
  String.raw`read_to_string\(&?([\w.]+(?:\(\))?)?${RS}`,
  String.raw`from_(?:str|slice|reader)\(${RS}`,
].map(s => new RegExp(s, 'g'));
const swallows = code => SWALLOWS.some(re => code.search(re) >= 0);

// 又把同一个路径写回去：读失败那一次，用户的数据就被默认值盖掉了
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const savesTo = file => {
  const p = String.raw`(?<![\w$.])${escape(file)}(?![\w$(])`;
  return new RegExp(String.raw`(?<!\b(?:def|function|func|fn)\s+)\b\w*(?:write|rename|replace|save|dump)\w*\([^;\n]{0,80}${p}|${p}\.write_text\(|open\(\s*${p}\s*,\s*['"]w`, 'i');
};
const wipes = code => SWALLOWS.some(re => [...code.matchAll(re)].some(m => m[1] && savesTo(m[1]).test(code)));

// 正在跑 hermes，写成命令、写在参数数组里都算；中间隔着 python 的是目录名叫 hermes
const HERMES = String.raw`\bhermes['"]?[\s,[](?:(?!python)[^\n;|&]){0,160}?`;
const SETS = String.raw`${HERMES}\bconfig['"]?[\s,]{1,3}['"]?set\b`;
const HERMES_SETS = new RegExp(SETS);
const HERMES_MODEL = new RegExp(String.raw`${SETS}['"]?[\s,]{1,3}['"]?[\w.]{0,60}?(?:model|fallback)|${HERMES}(?<![\w-])(?:-m|--model)(?![\w-])`); // 换了模型、配了备用，接着多半就要试一次回退
const HERMES_ASKS = new RegExp(String.raw`${HERMES}(?<![\w-])-z(?![\w-])`);
// 测试或改坏验证里真去跑安装，换了家目录、锁这几样
const TESTS_INSTALL = [/\b(?:test|it|describe)\(|\bdef test_|#\[test\]|\bfunc test\w*\(|改坏|反向验证|故障注入/, /\binstall(?:er)?\.(?:mjs|py|sh|js|main|run)\b|\binstall\w*\(|--install\b|--apply\b/i, /\bHOME\b|LOCK\b/];
const HEADLESS = /\bclaude['"]?[\s,[(][\s\S]{0,300}?(?<![\w-])(?:-p|--print)(?![\w-])/;

// 传进来的是 writing()：code 是这次执行和写下的全部代码，added 是写进项目文件的，files 是要写的项目文件
export const CARDS = {
  'G-13': w => HERMES_MODEL.test(w.code) || (HERMES_ASKS.test(w.code) && /fallback|备用|回退/i.test(w.code)),
  'G-22': w => /osascript|NSAppleScript|NSWorkspace\.shared\.open|Command::new\("(?:\/usr\/bin\/)?open"\)|openExternal\(/i.test(w.added),
  'G-24': w => /CliGovernor|governor_evict|claude:\/\/|[\s'"]-p\b[\s\S]{0,200}?--resume\b|--resume\b[\s\S]{0,200}?[\s'"]-p\b/i.test(w.code),
  'G-25': w => /stopped responding|outstanding_host_request|Logs\/Claude\b[^\n]{0,300}timed out after|timed out after[^\n]{0,300}Logs\/Claude\b/i.test(w.code),
  'G-29': w => HERMES_SETS.test(w.code) || TESTS_INSTALL.every(re => re.test(w.added)),
  // 新写的代码在吞；或者要改的文件本来就在吞、还会写回去：往里加要紧的数据，数据跟着丢
  'G-39': w => swallows(w.added) || contents(w.files).some(wipes),
  'G-51': w => HEADLESS.test(w.code) && /--append-system-prompt|CLAUDE\.md/.test(w.code),
};
