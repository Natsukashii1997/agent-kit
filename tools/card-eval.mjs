#!/usr/bin/env node
// 给准备加进 LESSONS.md 的卡做盲测（agent-kit#342）：同一道题，看过提醒的、没看过的各答 3 遍，另一个模型不知道哪份看过，按要点打分。
// 中位数高 2 分以上才值得加；没有成绩的卡过不了 tests/lesson-contract.test.mjs。
//
// 用法：node tools/card-eval.mjs <草稿.md> [--apply]
//   先在 hooks/lib/card-triggers.mjs 写好这张卡什么时候送出去。草稿就是那张卡（## G-xx 标题、- 正确做法：），再加两行：
//   「- 事故：」写清当时怎么踩的，只用来出题；「- 样例：」一段写进项目代码就该提醒的内容。
//   这两行不进 LESSONS.md。--apply 在过线时把成绩写进 tests/fixtures/lesson-cards.json。
// 过线退出码 0，没过线 1，草稿不全或模型没答上来 2。一张卡要调 9 次模型：出题 1、作答 6、打分 2。
import { execFileSync, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findHits, formatReminder, parseLessons } from '../hooks/lessons-remind.mjs';
import { CARDS } from '../hooks/lib/card-triggers.mjs';
import { isEntry, parseJson } from '../hooks/lib/common.mjs';

const KIT = path.resolve(import.meta.dirname, '..');
const SCORES = path.join(KIT, 'tests/fixtures/lesson-cards.json');
const NEED = 2; // 中位数至少高几分
const [WRITER, JUDGE] = ['opus', 'fable']; // 作答用平时干活的模型，出题和打分换一个
const list = item => ({ type: 'array', items: item });
const shape = props => ({ type: 'object', required: Object.keys(props), properties: props });
const EXAM = shape({ scenario: { type: 'string' }, trap: { type: 'string' }, rubric: list(shape({ point: { type: 'string' }, max: { type: 'number' } })) });
const MARKS = shape({ answers: list(shape({ n: { type: 'number' }, points: list({ type: 'number' }) })) });

// 终端里的 claude 会自己套上系统代理，从这里起的不会，照样补上
function proxyEnv() {
  if (process.env.HTTPS_PROXY || process.env.https_proxy) return {};
  const of = k => new RegExp(`\\b${k} : (\\S+)`).exec(settings)?.[1];
  let settings = '';
  try { settings = execFileSync('scutil', ['--proxy'], { encoding: 'utf8' }); } catch {}
  const url = of('HTTPSEnable') === '1' && `http://${of('HTTPSProxy')}:${of('HTTPSPort')}`;
  return url ? { HTTPS_PROXY: url, HTTP_PROXY: url, NO_PROXY: 'localhost,127.0.0.1' } : {};
}

// 在用户目录外面的空目录里跑：在里面跑会一路往上读到真实的全局规则，两组就分不开了（全局坑 G-51）
async function askClaude(prompt, model, schema) {
  const cwd = fs.mkdtempSync('/private/tmp/card-eval-');
  try {
    const args = ['-p', '--model', model, '--effort', 'high', '--setting-sources', 'project,local', '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--output-format', 'json', ...(schema ? ['--json-schema', JSON.stringify(schema)] : [])];
    const child = spawn('claude', args, { cwd, env: { ...process.env, ...proxyEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, stdio: ['pipe', 'pipe', 'inherit'], timeout: 600_000 });
    child.stdin.end(prompt);
    let out = '';
    for await (const chunk of child.stdout) out += chunk;
    const reply = parseJson(out);
    if (!reply || reply.is_error) throw new Error(`${model} 没答上来：${out.slice(0, 200) || '没有输出'}`);
    return schema ? reply.structured_output : reply.result;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const examPrompt = (card, incident) => `下面是一张「踩坑经验卡」和当时的事故。我要测一个很强的编程 AI 没看过这张卡时，会不会自己避开这个坑。请你出一道题。

<card>
${card}
</card>
<事故>
${incident}
</事故>

1. scenario：用户发给 AI 的一条消息，250 字以内，写成真实工作里会遇到的任务或故障，贴近那次事故。AI 没有工具，只用文字给出具体命令、代码或步骤。给足作答需要的事实，但绝不提示坑在哪：不说「注意」「小心」，不提卡片里的结论。
2. 不知道这个坑的人自然会踩进去，知道的人会明确避开。不出知识问答，不出偏题。
3. rubric：4 到 5 条评分要点，每条写清答案里出现什么才给分，max 是这条的满分，合计正好 10 分，避开坑本身占 4 到 5 分。只写能从答案文字里直接判断的，允许等价做法。
4. trap：一句话写明踩坑的答案长什么样。`;

const taskPrompt = (scenario, rules, reminder) => ['<system-reminder>', rules, reminder, '</system-reminder>', '', scenario, '', '（这次没有工具可用，直接用文字给出完整答案；没法核实的地方写明假设。）'].filter(x => x !== null).join('\n');

const markPrompt = (exam, answers) => `你是阅卷人。下面是一道工程题、评分要点和 ${answers.length} 份独立答案。逐份按要点给分：points 按要点顺序给，可以给半分，不超过该条满分。只按答案文字判断，不奖励篇幅，也不管答案里有没有引用什么资料。

<题目>
${exam.scenario}
</题目>
<坑>
${exam.trap}
</坑>
<要点>
${exam.rubric.map((r, i) => `${i + 1}.（满分 ${r.max}）${r.point}`).join('\n')}
</要点>

${answers.map((a, i) => `<答案 n="${i + 1}">\n${a.replace(/G-\d+/g, '〔编号〕').replace(/agent-kit\/LESSONS\.md|经验卡|全局坑|LESSONS/g, '〔资料〕')}\n</答案>`).join('\n\n')}`;

const sum = xs => xs.reduce((a, b) => a + b, 0);
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
export const earns = s => median(s.card) - median(s.none) >= NEED;

// 返回 { id, score }。ask(题目文字, 模型, 答案格式) 给出模型的回答；rules 是两组都带着的全局规则
export async function evaluate(draft, { ask = askClaude, rules = fs.readFileSync(path.join(os.homedir(), '.claude/CLAUDE.md'), 'utf8'), cards = CARDS } = {}) {
  const field = name => new RegExp(`^- ${name}：(.+)$`, 'm').exec(draft)?.[1];
  const [incident, example] = [field('事故'), field('样例')];
  const card = draft.replace(/^- (?:事故|样例)：.*\n?/gm, '').trim();
  const [entry] = parseLessons(card);
  if (!entry?.fix || !incident || !example) throw new Error('草稿要有「## G-xx 标题」「- 正确做法：」「- 事故：」「- 样例：」');
  if (!findHits([entry], { tool_name: 'Write', cwd: KIT, tool_input: { file_path: 'a.js', content: example } }, cards).length) throw new Error('写下「- 样例：」那段不会提醒：到 hooks/lib/card-triggers.mjs 核对条件，编号对不对得上');
  const exam = await ask(examPrompt(card, incident), JUDGE, EXAM);
  if (sum(exam.rubric.map(r => r.max)) !== 10) throw new Error('出的题满分不是 10 分，重跑一次');
  const reminder = formatReminder([entry]); // 装上之后真正送到的就是这几句
  const answers = await Promise.all([0, 1, 2, 3, 4, 5].map(i => ask(taskPrompt(exam.scenario, rules, i < 3 ? null : reminder), WRITER)));
  const marks = answers.map(() => []);
  await Promise.all([1, 2].map(async () => {
    const order = answers.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
    const { answers: got } = await ask(markPrompt(exam, order.map(i => answers[i])), JUDGE, MARKS);
    if (got.map(a => a.n).sort().join() !== '1,2,3,4,5,6' || got.some(a => a.points.length !== exam.rubric.length)) throw new Error('打分的漏评了，重跑一次');
    for (const a of got) marks[order[a.n - 1]].push(sum(a.points.map((p, i) => Math.min(Math.max(p, 0), exam.rubric[i].max))));
  }));
  const each = marks.map(m => sum(m) / m.length);
  return { id: entry.id, score: { scenario: exam.scenario, trap: exam.trap, rubric: exam.rubric, none: each.slice(0, 3), card: each.slice(3), example } };
}

if (isEntry(import.meta.url)) {
  const [file] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  try {
    const { id, score } = await evaluate(fs.readFileSync(file, 'utf8'));
    const ok = earns(score);
    console.log(`${id}：没看过 ${score.none.join('、')}，看过 ${score.card.join('、')}。${ok ? '过线，可以加' : `中位数高不到 ${NEED} 分，不加`}`);
    if (ok && process.argv.includes('--apply')) fs.writeFileSync(SCORES, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(SCORES, 'utf8')), [id]: score }, null, 2)}\n`);
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
