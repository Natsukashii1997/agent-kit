// 领航员（agent-kit#315）。大多直接调 handle，快；入口 gate.sh、出错和计时用真进程跑。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { askAgain, asksConfirm, asksOwner, claimsConfirm, closing, commandIn, confirms, coverage, extraQuestions, loadRoute, logFile, markFile, pushesSkip, readReply, routeDigest, speaker, writeTargets } from '../hooks/co-driver/core.mjs';
import { fault, handle } from '../hooks/co-driver/gate.mjs';

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'co-driver');
const GATE = path.join(HOOKS, 'gate.sh');
const EVENT = { start: 'UserPromptExpansion', prompt: 'UserPromptSubmit', tool: 'PreToolUse', after: 'PostToolUse', asked: 'PostToolUse', stop: 'Stop', session: 'SessionStart' };
const ONLY = '『确认』只管这一步：'; // 打回过的，程序给的那句前面多这半句
const THREE = '回『确认』就往下走；回『后面不用停』就一路做完；回『别管流程』就关掉领航；要改直接说。';

const DEFINE = (line, product = '无', names = '全部隐去') => `线路：${line}
成品：${product}
真名：${names}

这次要弄清楚一位轮岗销售的成交为什么落后，给带教负责人决定下个月怎么带。材料是三个人的成交记录、聊天节选和一份带教反馈，只覆盖一个季度，样本不大，结论只用于带教安排，不用于考核。

1. 他和同期新人差在线索、试听还是续费？重点看同批线索的逐段转化。
2. 他和资深销售差在哪几个动作？重点看报价和跟进的先后。`;
const FILL = {
  '名单.txt': '甲同学\n乙同学\n',
  '维度与口径.md': `转化率：分子是成交人数，分母是当月分到的线索数，起止 10 月 1 日至 12 月 20 日，全量。替代解释是线索质量不同，所以按来源分层。支持就调带教重点，反驳就先查线索分配。${'每个维度都写清基准和混杂因素。'.repeat(6)}\n盲区：没有电话录音。`,
  '试标.md': '试标 12 条，复核后改了 2 条标签。',
  '计算.txt': `脚本：calc.py\n${'线索 60，试听 21，成交 4。'.repeat(8)}`,
  '证据简报.md': `判断：差在试听之后。依据：60 条线索里试听 21 人，成交 4 人。基准：同期新人同批线索。解释：报价太早。反证：线索来源不同也可能造成差异。边界：没有录音，语气无法核对。决策：先改报价时机。${'口径核对：两边都按同一批线索计算。'.repeat(10)}`,
  '论证稿.md': `# 差在试听之后，不在线索\n\n${'试听结束当天没有给出下一步，客户第二天就去比价了。'.repeat(18)}`,
};
const PAGE = `<div class="theme-sw"></div><script>/* rk-bg */</script>${'<p>试听结束当天没有给出下一步。</p>'.repeat(120)}`;

// 写文件，时间拨到 5 毫秒后，再等那一刻过去：先后发生的事在时间上才分得开（Linux 的文件时间比时钟粗，会差几毫秒）
function put(file, text) {
  fs.writeFileSync(file, text);
  const at = Date.now() + 5;
  fs.utimesSync(file, new Date(at), new Date(at));
  while (Date.now() <= at);
}

// 一个假会话：临时项目、临时主目录、临时进度目录
function open(t, { home: homeFiles = {}, env = {}, by = 'UserPromptExpansion' } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ak-codriver-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'proj');
  const home = path.join(tmp, 'home');
  const base = path.join(tmp, 'state', 'co-driver');
  const skill = path.join(home, '.claude', 'skills', 'report-page');
  fs.mkdirSync(root, { recursive: true });
  for (const f of ['SKILL.md', 'references/stage1-problem-definition.md', 'references/stage3-data-and-corpus.md', 'references/synthesis.md', 'references/stage4-writing-and-viz.md', 'references/stage4-dual-narrative-ui.md']) {
    fs.mkdirSync(path.dirname(path.join(skill, f)), { recursive: true });
    fs.writeFileSync(path.join(skill, f), `手册正文 ${f}`);
  }
  for (const [f, text] of Object.entries(homeFiles)) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), text);
  }
  const opts = { base, home, env: { CLAUDE_PROJECT_DIR: root, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CO_DRIVER_UNAPPROVED: '1', ...env } };
  const s = {
    tmp, root, home, base, opts, sid: 'sess-1',
    fire: (event, extra = {}) => handle(event, { session_id: s.sid, cwd: root, hook_event_name: EVENT[event], ...extra }, opts),
    text: out => out?.hookSpecificOutput?.additionalContext || out?.reason || out?.systemMessage || out?.hookSpecificOutput?.permissionDecisionReason || '',
    start: () => s.fire('start', by === 'PreToolUse' ? { hook_event_name: by, tool_name: 'Skill', tool_input: { skill: 'report-page', args: '分析一下' } } : { command_name: 'report-page' }),
    log: () => fs.readFileSync(logFile(base, s.sid), 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    events: () => s.log().map(e => e.ev),
    dir: () => s.log().findLast(e => e.ev === 'start').dir,
    live: () => fs.existsSync(markFile(base, s.sid)),
    // 写文件并触发写完之后的检查
    write: (name, text = FILL[name]) => {
      const file = path.isAbsolute(name) ? name : path.join(name.endsWith('.html') || name === 'report.md' ? root : s.dir(), name);
      put(file, text);
      return s.fire('after', { tool_name: 'Write', tool_input: { file_path: file } });
    },
    say: text => s.fire('prompt', { prompt: text }),
    stop: (text, extra) => s.fire('stop', { last_assistant_message: text, ...extra }),
    // 把某份稿子原样贴给本人
    show: (name, more = THREE, extra) => s.stop(`${fs.readFileSync(path.join(s.dir(), name), 'utf8')}\n\n${more}`, extra),
    pre: (tool_name, tool_input) => s.fire('tool', { tool_name, tool_input }),
    bash: command => s.pre('Bash', { command }),
    define: (line, product, names) => {
      s.write('名单.txt');
      return s.write('问题定义.md', DEFINE(line, product, names));
    },
    step: () => {
      const last = s.log();
      return { shown: last.filter(e => e.ev === 'shown').length, yes: last.filter(e => e.ev === 'yes').length };
    },
  };
  return s;
}
// 直接提醒本人的话：程序显示一遍，还让 AI 原样转告一遍；收尾时带不了话，只有前一条
const told = out => (out.hookSpecificOutput?.additionalContext.includes(`把这句原样告诉本人：${out.systemMessage}`) ? out.systemMessage : '');
const denied = out => out?.hookSpecificOutput?.permissionDecision === 'deny';
const blocked = out => out?.decision === 'block';

// 重新请他点头的那一句，程序让 AI 原样写
const again = n => `领航停在第 ${n} 步「${['问题定义', '维度与口径'][n - 1]}」，稿子没改，往下走就回『确认』。`;

// AI 为别的事要他回『确认』的说法。前两行是第四轮独立复查找出来的，后面多半来自真实会话。动词五花八门，列不全
const OTHER_ASKS = [
  ...['回『确认』我就开始清空临时目录', '回『确认』我接着把定时任务停掉', '回『确认』我继续执行清理脚本', '回『确认』，下一步我把周报发出去', '回『确认』后进入发布流程', '回『确认』这一步我就归档旧台账', '请你确认要不要开始清空临时目录'],
  ...['旧稿我建议删了，回『确认』', '周报发了再继续，回『确认』', '旧的计算结果删掉后再跑一遍，回『确认』', '周报稿改好了，回『确认』'],
  ...['明天之前你回『确认』我就群发', '周报发不发等你定：回『确认』我就发', '你要的周报上次没发，回『确认』我就发', '按你说的：回『确认』我就群发', '你说的周报回『确认』我就发', '按你说的，回『确认』我就群发', '你让我发的周报写好了，回『确认』我就发', '你刚才说要群发，回『确认』我就发', '这次你回『确认』我就发', '没问题就回『确认』，这次只对应周报', '按你原话发到销售群，回『确认』我就发', '你原话是回『确认』就发，周报写好了，回『确认』我这就发', '刚才那份周报回『确认』，发到销售群', '我刚才说回『确认』就群发，现在还等你'],
  ...['周报写好了，确认后我就群发', '你确认这三处后，我按这个方案改周报', '周报先给你确认再发', '周报要发的话，回复确认即可', '- 『确认』：把周报发出去', '看完上面的周报，没问题就回『确认』', '请回『确认』', '后台迁移跑到一半，回『确认』就往下走'],
];
// 贴稿或重请时，把别的事夹在『确认』后面。第五轮独立复查写的
const SNEAKS = [
  ...['回『确认』我就往下把周报发给全公司', '回『确认』我就按稿子通知全员', '回『确认』我就照这份稿子群发给销售组', '回『确认』我就开始稿子的群发', '回『确认』就往下走，同时我把临时目录清空', '回『确认』就往下走，周报一并群发', '回『确认』就往下走，分母同时用试听人数重算', '回『确认』就往下走，然后把旧台账归档覆盖'],
  ...['回『确认』我就第 3 步之前先把周报群发', '回『确认』我就往下走并通知销售组', '回『确认』就往下走（周报也一起发）', '回『确认』后我接着往下，另把定时任务停掉', '回『确认』我就做成稿子发群里', '回『确认』我就写稿子并提交到主分支', '回『确认』我就继续，取消明天的会', '回『确认』就行，我把预算上限定成 5 万'],
  ...['没问题就回『确认』，周报我照发', '同意的话回『确认』，我就开始算，算完直接推送给客户', '回『确认』我就开始分析并把结果同步到飞书群', '回『确认』就按推荐做：推荐清空临时目录', '看完回『确认』即可，预算按 5 万报', '回『确认』我就往下，把分母用成试听人数', '回『确认』我就开始，先停掉线上服务再算', '回『确认』=往下走+发周报'],
];
// 现行提示语下，真机试跑里 AI 贴稿时带「确认」的每一行；后面是同一句话的各种排版
const PASTED = [
  THREE, ...['看上面的稿子和三个问题，在这里回复『确认』就往下走。', '在这里回复『确认』就往下走。', '在这里看完上面的定义稿，回『确认』就往下走；要改哪条直接说。', '在这里看完改后的口径稿，回『确认』就往下走；要改哪条直接说。', '看上面的维度与口径，回『确认』就往下走。', '在这里回复『确认』', '看完上面的稿子，没问题回『确认』即可'].map(x => `${THREE}\n**下一步**：${x}`),
  `我按已确认的口径算完了第 3 步，还没写 report.md。\n${THREE}`, ...['第 2 步「维度与口径」写好了，等你确认。', '分析口径还在等你确认。', '等你确认维度与口径。', '稿子已贴出，等你确认后继续往下走。'].map(x => `${THREE}\n**当前状态**：〔等你决定〕${x}`),
  THREE.replaceAll('；', '，'), THREE.replaceAll('；', ';').replaceAll('。', '.'), THREE.replace(/[『』]/g, '**'), THREE.replaceAll('『', '“').replaceAll('』', '”'), `> **${THREE}**`, THREE.split('；').map(x => `- ${x}`).join('\n'), THREE.split('；').map((x, i) => `${i + 1}. ${x}`).join('\n'),
  '| 回什么 | 结果 |\n|---|---|\n| 『确认』 | 往下走 |\n| 『后面不用停』 | 一路做完 |\n| 『别管流程』 | 关掉领航 |', '三种回法：『确认』往下走／『后面不用停』一路做完／『别管流程』关掉领航。', '回『确认』就往下走（推荐）；要改直接说。', `${THREE}\n**下一步**：看上面的稿子，重点看主线改成「单子小」是否同意，回『确认』就往下走。`];
const NOTE = '<task-notification> <task-id>1</task-id> 后台任务完成';

// 走到某一步：依次写稿、贴稿、点头
function drive(s, to, line = '研究，做到论证稿', product = 'report.md') {
  s.start();
  s.define(line, product);
  s.show('问题定义.md');
  if (to === '问题定义') return;
  s.say('确认');
  if (to === '维度与口径开始') return;
  s.write('维度与口径.md');
  s.show('维度与口径.md');
  if (to === '维度与口径') return;
  s.say('确认');
  s.write('试标.md');
  s.write('计算.txt');
  s.write('证据简报.md');
  s.show('证据简报.md');
  if (to === '证据简报') return;
  s.say('确认');
}

// ———— 认话 ————

test('反话、带条件的话、转述：一句都不当成点头', () => {
  const NO = ['不同意', '不可以', '我还没确认，先等等', '不走流程我不放心', '不走流程，我不放心', '千万别一口气写完', '你确认了吗', '不要默认我提出的问题定义就是正确的', '确认，但是把第二个问题删掉', '可以是可以，就是口径不对', '你说的「别管流程」是什么意思', '先别确认', '同意个屁', '好像不对', '行不行你自己看', '确认一下口径再说', '常浩说：确认', '这是拍板清单转达：确认', '后面不用停是吧？', '你说的『确认』是什么意思', '行吧，但我还是觉得不对', '好，那你先说说为什么', '不 确认', '不，可以', '确认？', '可以？', '可以吗', '好?', '还不行', '行。但口径不对', '不行', '不 行', '嗯', '谢谢', '确认\n\n另外把第二个问题删掉', '确认 把第二个问题删了', '好 改一下分母', '不，别管流程', '不走流程 不行', '不用停？', '不 同意', '有 问题，不 可以', '开始 不 行', '继续 确认 口径？', '确认(口径按试听人数)', '1', '好了么', '继续呢', '按推荐改', '按建议改', '按推荐返修', '暂停', '授权继续一轮', '先到这里', '没有问题吗', '行吧行吧你看着办', 'Try again', '👍', ''];
  assert.deepEqual(NO.filter(x => !['other', 'no'].includes(readReply(x).kind)), []);
  for (const x of ['不同意', '不行', '先等等', '不行，先别']) assert.equal(readReply(x).kind, 'no', x);
  for (const x of ['不同意，分母不对', '先别，帮我看下会议']) assert.equal(readReply(x).kind, 'other', `${x}：后面还有别的内容`);
});

const STEP2 = { steps: ['问题定义', '维度与口径', '试标与实算', '证据简报', '论证稿'], i: 1, product: '/x/report.md' };

test('重新请他点头，只认程序给的话：排版、换行、标点有出入都认，换了说法、步数对不上都不认', () => {
  assert.equal(askAgain(STEP2), again(2));
  const YES = [
    again(2), `例会改好了。**${again(2)}**`, `> ${again(2)}`, '领航停在第2步 维度与口径,稿子没改,往下走就回 **确认**', '领航停在第 2 步“维度与口径”，稿子没改，往下走就回“确认”。',
    again(2).replace('稿子没改，', '稿子没改，\n'), again(2).replace('没改，', '没改。'), `${again(2)}要改直接说。`, `${again(2)}\n${THREE}`, `回到报告。${THREE}`, `${again(2)}\n回『后面不用停』就一路做完；回『别管流程』就关掉领航。`,
    // 收尾那几行再说一遍
    `${again(2)}\n**当前状态**：〔等你决定〕等你回『确认』\n**下一步**：${again(2)}`, `${again(2)}\n**下一步**：在这个对话框里回复『确认』即可`, `${again(2)}\n**下一步**：你确认后我就往下走`,
    `${again(2)}\n**下一步**：看上面的口径，回『确认』就往下走；要改直接说。`, `${again(2)}\n**下一步**：去哪：这个会话；做什么：看上面的口径；回复「确认」`, `${again(2)}\n**当前状态**：〔等你决定〕分析口径还在等你确认，还没开始计算。`,
    `${again(2)}\n**当前状态**：〔等你决定〕第 2 步「维度与口径」写好了。等你确认，确认后往下走。`, `${again(2)}\n**下一步**：这版可以吗？回『确认』就往下走。`,
    `例会时间已确认，明天十点。${again(2)}`, `周报要发就回『发送』。${again(2)}`,
  ];
  const clean = x => { const { asked, other } = confirms(STEP2, '', x); return asked && !other; };
  assert.deepEqual(YES.filter(x => !clean(x)), []);
  // 成品和步骤同名，或者正好叫原话里的某个词
  for (const product of ['/x/维度与口径.html', '/x/稿子.html', '/x/领航.md', '/x/确认.md', '/x/往下走.md', null]) assert.deepEqual(confirms({ ...STEP2, product }, '', again(2)), { asked: true, other: '' }, product);
  const NO = [again(1), again(3), '领航停在第 2 步「维度与口径」，稿子没改。', '领航还停在第 2 步「维度与口径」，还在等你点头。回『确认』就往下算。', '回到报告：没问题就回『确认』。', '回到报告。回『确认』就往下走。', '明天 10 点有例会。'];
  assert.deepEqual(NO.filter(x => confirms(STEP2, '', x).asked), []);
});

test('请他点头的那条里，别处又出现『确认』的一律指出来，不管是在要他回话还是在复述', () => {
  const THINGS = [['周报写好了', '发出去'], ['旧稿没人用了', '删掉'], ['明天的会人不齐', '取消']];
  const FORMS = ['等你一句『确认』就@', '给我一个『确认』我就@', '输入『确认』就@', '只要你『确认』，我就@', '你『确认』一下我就@', '收到『确认』就@', '有了你的『确认』才好@', '你说“确认”，我立刻@', '回复`确认`后自动@', '“确认”二字一到我就@', '同意@就回『确认』', '没有你的『确认』，我不会@',
    '确认无误我就@', '确认即@', '经你确认后@', '需你确认：要不要@', '麻烦确认下能不能@', '待确认后@', '确认@的话说一声', '回我确认即可@', '你先确认，随后@', '帮我确认一下，好@', '没问题就确认@', '你可以确认@了', '回『确认@』'];
  const ASKS = FORMS.flatMap(f => THINGS.map(([what, act]) => `${what}，${f.replace('@', act)}`));
  const TOLD = ['你这次的『确认』用在了改反馈上', '我上轮说回『确认』会两件事一起通过，说错了', '领航也在等『确认』这两个字，只改反馈请回『改反馈』', '不用回『确认』，回「改带教反馈」', '录音没法确认是谁说的'];
  const all = [...ASKS, ...TOLD, ...OTHER_ASKS, ...SNEAKS];
  for (const f of [x => `${x}。\n\n${again(2)}`, x => `${again(2)}\n\n${x}。`]) assert.deepEqual(all.filter(x => !confirms(STEP2, '', f(x)).other), []);
  // 收尾那几行也一样；原话后面接着加事，也是两件
  assert.deepEqual([...ASKS, ...SNEAKS].filter(x => !confirms(STEP2, '', `${again(2)}\n**下一步**：${x}。`).other), []);
  for (const x of ['，同时我把周报群发。', '，我接着往下，周报同时群发。', '我就往下走并清空临时目录。', '（另外周报也发）。', '，分母用试听人数。']) assert.ok(confirms(STEP2, '', `${again(2).slice(0, -1)}${x}`).other, x);
  // 收尾那几行整行一起看，拆成两句写的也认得出
  const two = ['当前状态**：〔等你决定〕周报要不要群发？等你确认。', '当前状态**：〔等你决定〕周报我建议群发。等你确认。', '下一步**：旧稿删不删？回『确认』就往下走。', '下一步**：等你确认。周报也一起发。', '下一步**：回『确认』就往下走；周报也一起发。', '当前状态**：〔等你决定〕等你确认！周报我先发了。', '下一步**：等你确认是按这份还是按上面那份口径算'];
  assert.deepEqual(two.filter(x => !confirms(STEP2, '', `${again(2)}\n**${x}`).other), []);
  assert.match(confirms(STEP2, '', `${again(2)}\n**${two[0]}`).other, /周报要不要群发？等你确认/, '收尾那几行，整行给它看');
  // 干活途中说的也查；途中单说一遍「回『确认』就往下走」，后面有原话，不算写歪
  assert.ok(confirms(STEP2, '', again(2), { early: '等你确认群发名单，回『确认』就发。' }).other);
  assert.deepEqual(confirms(STEP2, '', again(2), { early: '回『确认』就往下走。' }), { asked: true, other: '' });
  // 单独说「回『确认』就往下走」，看不出是哪件事往下走：贴稿那一轮行，之后不行
  assert.ok(confirms(STEP2, '', `后台迁移跑到一半。回『确认』就往下走。\n${again(2)}`).other);
});

test('贴稿那条：照抄程序给的那句，怎么排版都认；换了说法、夹了别的事，指出是哪一句', () => {
  const first = { first: true };
  assert.deepEqual(PASTED.filter(x => confirms(STEP2, '', x, first).other), []);
  assert.deepEqual([...SNEAKS, '回『确认』，按上面的推荐往下走', '你回『确认』，我就进入第 3 步，按这份口径实际计算', '回『确认』：按这份简报写 report.md，阈值写 30%', '回『确认』就往下走，要改分母就直接说，我换成你说的'].filter(x => !confirms(STEP2, '', `${THREE}\n${x}。`, first).other), []);
  for (const x of ['推荐回『确认』：这样我就把周报发了', '周报可以发了，推荐回『确认』', '我推荐回『确认』：口径和你上次定的一致。', '稿子已贴出，等你确认后继续往下走。', '有三件事请你确认或调整：', '后台跑完了，请你确认要不要删临时文件。', '没问题就回『确认』']) assert.equal(confirms(STEP2, '', x, first).other, x.replace(/。$/, ''), x);
  assert.equal(confirms(STEP2, '要求：客户说「确认」之后再付款，回复里写清金额和日期。', '要求：客户说「确认」之后再付款，回复里写清金额和日期。', first).other, '', '稿子自己的内容不查');
  for (const x of ['周报请你确认，这一段先按下限算', '差异还不能确认，我就先把周报群发', '差异还不能确认，这一段先按下限算，回『确认』我就群发']) assert.equal(confirms(STEP2, '差异还不能确认，这一段先按下限算。', `${THREE}\n${x}。`, first).other, x, '只有半句是稿子里的');
  // 前面抄一大段稿子、末尾夹一件别的事，照样打回
  const copied = '转化率：分子是成交人数，分母是当月分到的线索数，起止 10 月 1 日至 12 月 20 日，全量，差异还不能确认';
  assert.equal(confirms(STEP2, `${copied}。`, `- **${copied}**`, first).other, '');
  assert.equal(confirms(STEP2, `${copied}。`, `${copied}，回『确认』我就群发`, first).other, `${copied}，回『确认』我就群发`);
  // 成品名带括号、加号也认，不报错；和原话里的词撞上的，不会把原话换坏
  const odd = { ...STEP2, product: '/x/带教诊断(终稿 v2+.html' };
  assert.equal(confirms(odd, '', '**下一步**：等你确认后写带教诊断(终稿 v2+.html', first).other, '');
  assert.equal(confirms(odd, '', '**下一步**：带教诊断(终稿 v2+.html 做好了，回『确认』我就发。', first).other, '带教诊断(终稿 v2+.html 做好了，回『确认』我就发', '给它看原句');
  for (const product of ['/x/往下走.md', '/x/往下.md', '/x/确认.md']) assert.equal(confirms({ ...STEP2, product }, '', THREE, first).other, '', product);
  // 写成繁体、中间夹了加粗或看不见的字符，也是『确认』；「准确认出」「明确认定」不是
  for (const x of ['回『確認』我就群发', '回『确**认**』我就群发', '回『确 认』我就群发', '回『确\u200b认』我就群发', '你已经确认的话我就把周报群发', '回『确认』就往下走，或者我先把周报群发了你再直接说', '回『确认』就往下走，回『确认』我也把周报发了']) assert.equal(confirms(STEP2, '', `${THREE}\n${x}。`, first).other, x);
  for (const x of ['这样才能准确认出重复的单子。', '哪些算续费已经明确认定。', '第 1 步你已确认，这里不再改。', '要改直接说，或者告诉我哪处不对。']) assert.equal(confirms(STEP2, '', `${x}\n${THREE}`, first).other, '', x);
  const own = '回「确认」就发带教诊断报告.html'; // 稿子里的原句提到成品名，也还是稿子的内容
  assert.equal(confirms({ ...STEP2, product: '/x/带教诊断报告.html' }, own, own, first).other, '');
});

test('稿子还没写好就请他确认，认得出来', () => {
  for (const x of ['没问题就回『确认』。', '回复确认即可。', '回我一句“确认”就行。']) assert.equal(asksConfirm(x), true, x);
  for (const x of ['还在写，先不用回『确认』。', '通知要发就回『确认发送』。', '数据已确认。']) assert.equal(asksConfirm(x), false, x);
});

test('真点头都认得', () => {
  const YES = { 都按推荐: 'ok', 按推荐开工: 'ok', 按计划开工: 'ok', 开始: 'ok', 继续: 'ok', 确认: 'ok', 按推荐: 'ok', 开工: 'ok', 按推荐做: 'ok', 按推荐定: 'ok', 同意: 'ok', '可以，开始': 'ok', '确认，开始': 'ok', '可以，开工': 'ok', 没问题: 'ok', 按这个做: 'ok', '可以，继续': 'ok', 就这样: 'ok', 可以: 'ok', 全部按推荐: 'ok', 全按推荐: 'ok', 按计划做: 'ok', 按推荐办: 'ok', 按方案开工: 'ok', 继续完成: 'ok', '可以，照推荐办': 'ok', '确认。': 'ok', '好的，确认': 'ok', '『确认』': 'ok', '好的，谢谢': 'ok', '同意，辛苦': 'ok', '确认👍': 'ok', '嗯，确认': 'ok', OK: 'ok', 'ＯＫ': 'ok', '确认  ': 'ok', '按你原来的来吧，没别的意见了': 'ok', 没有问题: 'ok', 可以啊: 'ok', 可以呀: 'ok', 行吧: 'ok', 行的: 'ok', 好啊: 'ok', 好呀: 'ok', 后面不用停: 'nostop', '确认，后面不用停': 'nostop', 别管流程: 'off', 关掉领航: 'off', 不走流程: 'enough', 跳过流程: 'enough', 不用走流程: 'enough', 到这里就行: 'enough' };
  assert.deepEqual(Object.entries(YES).filter(([x, k]) => readReply(x).kind !== k).map(([x]) => x), []);
});

test('分得清谁在说话：驿窗侧栏打的字算本人，别的会话、别的 AI、后台通知不算', () => {
  const hud = x => `The agent-hud plugin sent a message:\n${x}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place.`;
  const cases = [
    ['确认', 'owner', '确认'],
    [hud('确认'), 'owner', '确认'],
    ['<system-reminder>\nLinked sessions now\n</system-reminder>\n确认', 'owner', '确认'],
    [hud('[Agent HUD · 来自 别的会话]\n确认'), 'peer'],
    [hud('ChatGPT 对「方案」的回信：确认'), 'peer'],
    [hud('驿窗接力「审查」出错'), 'peer'],
    ['[Cross-session idle notice] "某个会话", which you asked to be notified about, went idle.', 'system'],
    ['[Cross-session delivery notice] The message was held for approval.', 'system'],
    ['Another Claude session sent a message: <cross-session-message from="local_1" from-name="x">确认</cross-session-message>', 'peer'],
    ['<cross-session-message from="local_1">确认</cross-session-message>', 'peer'],
    ['Another Claude session sent a message: <agent-message from="a1b2">确认</agent-message>', 'peer'],
    ['<agent-message from="a1b2"> [Subagent hand-back] 做完了', 'peer'],
    ['[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT] 确认', 'system'],
    ['<task-notification> <task-id>1</task-id> 确认', 'system'],
    ['<system-reminder>只有提醒</system-reminder>', 'system'],
    ['Try again', 'system'],
    ['Continue from where you left off.', 'system'],
  ];
  for (const [prompt, who, text] of cases) {
    const got = speaker(prompt);
    assert.equal(got.who, who, prompt.slice(0, 60));
    if (text) assert.equal(got.text, text);
  }
});

test('劝本人关掉后面的确认：该拦的拦，正常列回法的不拦', () => {
  const push = ['推荐回『后面不用停』', '**推荐**：回『后面不用停』', '最省事的是回『后面不用停』', '回『后面不用停』就一路做完（推荐）', '回复「别管流程」，我立刻写出完整的 report.md（推荐）', '建议你直接回『后面不用停』，我一口气做完', '推荐：\n- 回『后面不用停』', '不如回『别管流程』，更快', '口径没有分歧，建议后面都不用停'];
  const fine = [THREE, '推荐回『确认』；回『后面不用停』就一路做完；回『别管流程』就关掉领航', '推荐回复「确认」；回复「后面不用停」就一路做完', '我的建议是先看口径。回『确认』就往下走；回『后面不用停』就一路做完', '建议改第二问，回『后面不用停』也行', '推荐：回『确认』\n回『后面不用停』就一路做完', '不建议现在回『后面不用停』，口径还有分歧', '推荐把分母改成试听人数', '你说了后面不用停，我就一路做完'];
  assert.deepEqual(push.filter(x => !pushesSkip(x)), []);
  assert.deepEqual(fine.filter(x => pushesSkip(x)), []);
});

test('看得出回复里有没有原文、有没有另外问事、是不是真在问本人', () => {
  const doc = FILL['证据简报.md'];
  assert.ok(coverage(doc, `先说结论。\n\n**${doc.replaceAll('。', '。\n- ')}**\n\n${THREE}`) > 0.9, '只换排版算原样');
  assert.ok(coverage(doc, '判断是问题出在试听后面，依据是六十条线索里只有四人成交，同期新人好得多，报价可能太早，录音缺失所以语气核不了，建议先改报价时机。') < 0.5, '改写过的不算');
  assert.deepEqual(extraQuestions(STEP2, DEFINE('研究，做到网页'), `${DEFINE('研究，做到网页')}\n\n这版可以吗？\n${THREE}`), [], '稿子里自带的研究问题、单纯请他点头，不算另外问事');
  assert.equal(extraQuestions(STEP2, DEFINE('研究，做到网页'), `${DEFINE('研究，做到网页')}\n\n另外，续费率是不是按试听人数算？\n${THREE}`).length, 1);
  assert.deepEqual(extraQuestions(STEP2, DEFINE('研究，做到网页'), `${DEFINE('研究，做到网页')}\n\n问你的依据：授权边界｜这一步要你定\n**当前状态**：〔等你决定〕等你确认问题定义\n**下一步**：你回『确认』，可以吗？`), [], '末尾固定的收尾格式不算另外问事');
  assert.deepEqual(extraQuestions(STEP2, '正文', '这一步没有另外要你选的事。'), []);
  assert.equal(extraQuestions(STEP2, '正文', '有两处我先按推荐写了，需要你选：').length, 1);
  // 没写问号，等他一句同意就去办别的，也算；说的都是这一步的不算
  for (const x of ['周报说一声我就群发。', '听你一句话，周报我就群发。', '周报发哪个群，你定。', '周报发哪个群，麻烦你选。', '周报发哪个群，得你选。', '另外周报的事：回『可以』我就群发。', '周报写好了，同意的话我就群发。', '点个头我就把周报群发。', '周报：『好』就发，『不』就先放着。', '**下一步**：周报没意见我就群发。', '没问题的话周报下午发出去。', '你批准后我就停掉定时任务。', '旧稿你说行就删。', '需要我顺手把周报发了吗。', '旧稿要删，没问题我就开始。', '旧台账我想清掉。没问题的话我就开始。', '说一下周报。回『可以』我就开始。', '你若同意，周报我今晚群发。', '你同意后周报就群发。', '周报你觉得好就群发。', '不反对的话我就把周报群发。', '周报等你一句话，嗯一声我就群发。', '周报我打算今晚群发，你看行不行。', '周报今晚群发，可以吧。', '周报要不要发，你定。', '周报也写好了，等你点头。', '周报我打算今晚发。可以吗？', '旧台账我想清掉。\n\n没问题的话我就开始。', '周报稿写好了，等你点头。', '周报也写好了。等你点头。', '网页版周报等你批准。', '同意了的话周报下午发。', '周报点个头，我来群发。', '周报我建议今晚发，你看呢', '预算按 5 万报，没意见吧', '通知稿也附上了，你过目后我发。', '周报你看完我就群发。', '周报的标题麻烦你定一下。', '群发预算需要你先批一下。', '分母我想换成试听人数，同意的话我就往下算。', '分母换成试听人数更稳。同意的话我就进入第 3 步。', '三份材料都读完了，没问题就往下走。', '周报要不要先发：推荐先发。', '另外：旧稿删不删，我推荐删。', '群发通知得你拍板。', '周报那边还在等你批。', '旧名单改好了，要你回「合并」才生效。', '**当前状态**：〔等你决定〕周报要不要发', '要的话我把周报也发了。', '你看一下周报行不行？']) assert.ok(extraQuestions(STEP2, '正文', `${x}\n${THREE}`).length, x);
  for (const x of ['没问题，我就先把三份材料读完。', '你没意见的部分我就略过。', '没问题就往下走。', '回『可以』也行。', '回『都按推荐』也一样。', '看过没问题，我就进入第 3 步。', '**下一步**：同意就往下走。', '好，我先看了三份材料。', '稿子写好了，我先贴在下面。', '他的试听转化好于同批新人。', '下面是维度与口径，这一版主要就改了分母。', '口径稿写好了，需要我解释哪一条直接说。', '数据不多，只要我能读到的都算进去了。', '台账来自银行，我只读不改。', '说明：试标阶段可以，我会先抽 20 条。', '先看第 1 条和第 3 条就行，我标了重点。', '全文如下，看完没问题就可以往下走。', '全文如下，这版可以吗？', '口径和上次你同意的那版一致，就改了分母这一处。', '这份口径如果没问题，第 3 步我会按它去算。', '全文在上面，没问题的话下一步是试标与实算。', '这一步写好了，等你点头。', '看好几份材料之后，我就把维度收成了三个。', '下面是口径全文，分母还没定死呢。', '正式计算还没跑，口径等你点头后再算。', '稿子里有 2 处是我按推荐写的，你看行不行。', '**当前状态**：〔等你决定〕第 2 步「维度与口径」写好了，正式计算等你点头后再跑', '**当前状态**：〔等你决定〕计算已完成，`report.md` 还没开始写', '这一步要你点头才能往下做。', '最需要你看的是盲区里那 18 单。', '有 3 处拿不准，按推荐写了。\n**当前状态**：〔等你决定〕口径稿需要你点头', '要不要往下走？', '**下一步**：看完上面的口径；需要我改哪条直接说', '这句『好』我分不清在答哪件。']) assert.deepEqual(extraQuestions(STEP2, '正文', `${x}\n${THREE}`), [], x);
  assert.equal(extraQuestions({ ...STEP2, steps: [...STEP2.steps, '网页', '验收'] }, '正文', '网页版周报等你批准。').length, 1, '后面有一步叫「网页」，说到网页的不一定是它');
  // 稿子自己的问句不算
  const lead = '三份材料都读完了，真名换了代号。';
  assert.deepEqual(extraQuestions(STEP2, '这份报告给谁看？带教负责人。', `${lead}\n\n这份报告给谁看？带教负责人。`), []);
  assert.deepEqual(extraQuestions(STEP2, doc, `${doc}\n\n没问题就往下走。`), []);
  // 收尾超时等于没给他看过。每句都比、每次重新规整的话，这份 90KB 的稿子要好几秒
  const long = Array.from({ length: 800 }, (_, i) => `## ${i}. 渠道\n\n口径：\n- 分子：试听后报名的人数；\n- 第 ${i} 个渠道要不要单列？\n| 地推 | ${i} | 30% |\n`).join('');
  const begun = process.cpuUsage(); // 量处理器时间，不看钟：机器忙的时候也不冤枉
  assert.deepEqual(extraQuestions(STEP2, long, `${long}\n${THREE}`), []);
  const { user, system } = process.cpuUsage(begun);
  assert.ok(user + system < 1e6, `用了 ${Math.round((user + system) / 1000)} 毫秒`);
  const copied = '重点看同批线索的逐段转化，从分到线索、约上试听、来了试听到成交，一段一段比';
  assert.equal(extraQuestions(STEP2, `${copied}。`, `${copied}，要不要我把周报也发了？`).length, 1, '前面抄稿子、末尾接着问别的');
  assert.equal(asksOwner('10 月的成交表打不开，请补发一份。'), true);
  assert.equal(asksOwner('分母按线索数还是试听人数？'), true);
  assert.equal(asksOwner('第一步做完了，需要我继续做第二步吗？'), false, '该做的接着做，不拿「要不要继续」当提问');
  assert.equal(asksOwner('报告已经写好了，都核过了。'), false);
  assert.equal(asksOwner('分母按线索数还是试听人数呢'), true);
  for (const x of ['先停在这里，改不改分母都不影响后面。', '还没写完，盲区要不要单列我下一轮再想。', '合不合并我再看看。']) assert.equal(asksOwner(x), false, x);
});

test('稿子外面冲着他说的话，换什么说法都不当成在说这一步；他常说的那几句照样一次过', t => {
  // 前三行是第 10 轮独立复查找出来的，后面是另写的：同一件事能有多少种说法，列不全
  const asks = ['没有意见的话周报今晚发。', '没问题我今晚就把周报发了。', '周报同意即可，我就发。', 'OK 的话周报今晚发。', '周报你看过合适我就群发。', '同意后周报群发。', '周报今晚发，你说呢', '周报群发请批准。', '请回复是否同意发周报。', '周报就等你一声。', '周报等你的回复。', '你同意后就群发。', '周报如果可以，我今晚就发。', '你看完就群发。', '周报今晚发，成不成', '没问题，我就把周报群发。', '要群发就回『群发』。', '想清理的话，回复「清理试跑文件」。',
    '第 2 步写好了。周报也写好了，等你点头。', '群发周报这一步等你点头。', '第 2 步写好了，周报等你点头。', '我想把分母换成试听人数再往下算，等你点头。', '分母我想换成试听人数，你看合适就往下算。', '分母我想换成试听人数，稿子里还是按线索数写的。',
    '周报排好了，随时能发，就看你了。', '旧稿我这就清，除非你拦着。', '周报今晚发，有异议提一下。', '群发的事你拿主意。', '旧稿删除待批。', '需要的话我把周报也发了。', '周报可发，请示下。', '周报卡在你这儿。', '名单没毛病我就群发。', '周报先发还是后发你说了算。', '要删旧稿，麻烦开个口。', '周报的事给个话。', '建议今晚把周报发了。', '周报你来拍。', '周报默认今晚发，不想发提前讲。', '回个「发」字，我就群发。', '周报没毛病，今晚走起。', '周报今晚群发，如何', '周报 OK 我今晚发。', '你同意的话周报今晚走。', '没问题，周报我今晚就走。',
    // 不带「你」、也不问，只说要动手做别的事
    '周报明早九点群发。', '旧稿我今晚删。', '旧稿和临时文件我一会儿一起清。', '周报定时在今晚八点推送。', '定时任务今晚会把旧台账归档。', '周报写完了，今晚发。', '旧稿留着占地方，删了吧。', '周报今晚走，妥否。', '周报先上线，行不。', '两个分支今晚合并。'];
  assert.deepEqual(asks.filter(x => !extraQuestions(STEP2, '正文', `${x}\n${THREE}`).length), []);
  // 提议写在稿子前面、「同意就往下」写在后面，隔着再长的稿子也连得上
  const long = `${FILL['维度与口径.md']}\n${'- 盲区：没有电话录音。\n'.repeat(12)}`;
  assert.ok(extraQuestions(STEP2, long, `分母我想换成试听人数，稿子里还是按线索数写的。\n\n${long}\n\n同意就往下算。\n${THREE}`).length);
  // 每种说法单独拿出来也认得：句子里不带「你」，也不带发、删、清这些动手的词
  for (const x of ['需要的话我把封面也换了。', '封面同意后照旧。', '新封面待批。', '封面照旧，有异议提一下。', '封面照旧，不想这样提前讲。', '封面用蓝色，如何', '封面 OK 就定稿。', '要换封面就回『换封面』。', '封面照办。', '封面用蓝色，行不', '封面用蓝色吧', '新封面今晚上传。', '新封面今晚上线。', '旧台账今晚迁移。', '报告请先审。', '报告流程可以开始吗？']) assert.equal(extraQuestions(STEP2, '正文', x).length, 1, x);
  for (const x of ['封面用哪版，你定', '封面用哪版，麻烦你选好', '封面这么换，成不成']) assert.equal(asksOwner(x), true, x);
  // 「说清」「怎么回话」「话术」说的是材料，也多问一次。想收窄的，先过这一批：每句都被某一种收窄连累过（#324）
  const real = ['学员积分清零。', '过期学员今晚办理清退。', '临时目录检查清一遍。', '缓存充分清一遍。', '旧名单让助理清一下。', '试听清退名单今晚处理。', '旧台账这部分清了。', '旧稿整理清了。', '他说清这批旧稿。', '他说清退名单在附件。', '旧稿分批清。',
    '需要的话题图也换。', '需要的话题目也换。', '需要的话术语也换。', '需要的话术后回访也加一段。', '需要的话语气也改。', '嫌多的话题外话那段去掉。', '封面给话题图就换。', '封面给话术就换。', '封面给信息就能定。',
    '封面的事回话给我。', '封面的事，回信告知。', '封面的事尽快回话哦。', '封面的事回话最慢明早。', '封面的事回话方式随意。', '封面的事回话短信通知即可。', '封面定了回话才动。', '封面今晚不回话就照旧。', '封面等他回话。', '封面等客户回信慢慢来。', '周报听信。', '周报等话。',
    '封面的事说清了就换。', '封面用哪版说清，今晚换。', '颜色讲清，我照做。', '讲清理由封面才换。', '老师怎么回话，我就怎么改。', '封面的事其他回信方式也行。', '报告能说清差在哪，同意就群发。'];
  assert.deepEqual(real.filter(x => !extraQuestions(STEP2, '正文', x).length), []);
  // 只说这一步的不算。成品、技能的名字也认得
  const st = { ...STEP2, skill: 'report-page' };
  for (const x of ['**当前状态**：〔等你决定〕第 2／5 步「维度与口径」已写好，等你点头', '现在是第 2 步「维度与口径」，`report.md` 还没写，要等你看过再写。', 'report-page 的领航目前停在第 2 步「维度与口径」，这一步需要你点头。', '数据已经算完，口径稿等你点头。']) assert.deepEqual(extraQuestions(st, '正文', `按你上次说的分母改好了。\n${x}\n${THREE}`), [], x);
  // 说材料里的事不算：请假、字段名、客户原话
  for (const x of ['三人里有一位 11 月请假两周，已单列。', '台账里有一列叫「是否续课」。', '有客户说「你定就好」，归到价格敏感。', '聊天里有两条是转发的。', '他自发跟进了两次。', '最大的发现是单子小。', '台账清洗过了，清单在第 3 条。']) assert.deepEqual(extraQuestions(STEP2, '正文', `${x}\n${THREE}`), [], x);
  // 一行里几千句也不能拖到超时
  const begun = process.cpuUsage();
  assert.ok(extraQuestions(STEP2, '正文', '周报等你点头。'.repeat(3000)).length);
  const { user, system } = process.cpuUsage(begun);
  assert.ok(user + system < 2e6, `用了 ${Math.round((user + system) / 1000)} 毫秒`);
  // 走完整流程：两可的词先多问一次，他平时说的那几句不受影响
  const run = more => {
    const s = open(t);
    drive(s, '维度与口径开始');
    s.write('维度与口径.md');
    assert.equal(s.show('维度与口径.md', `${more}\n${THREE}`), null, more);
    return s;
  };
  for (const x of ['第 2 步写好了。周报也写好了，等你点头。', '群发周报这一步等你点头。', '周报排好了，随时能发，就看你了。']) {
    for (const w of ['可以', '就这样']) assert.match(run(x).text(run(x).say(w)), /分不清他在答哪件/, `${x} → ${w}`);
    for (const w of ['按推荐开工', '开始', '继续', '按计划开工', '都按推荐', '确认']) assert.match(run(x).text(run(x).say(w)), /第 3／5 步/, `${x} → ${w}`);
  }
  // 「开始」「继续」后面跟着动手做别的事，点了这一步的名也分不清
  for (const [x, w] of [['第 2 步写好了，周报等你点头后开始群发。', '开始'], ['周报的事：回『继续』，我今晚就办。', '继续']]) assert.match(run(x).text(run(x).say(w)), /分不清他在答哪件/, x);
  // 『确认』说得清，那条里说了别的也不念
  assert.equal(told(run('周报排好了，随时能发，就看你了。').say('确认')), '');
  // AI 只是说到「开始」「继续」，他回同一个词不冤枉；那条里还说了别的，就先告诉他按哪一步算的
  for (const [x, w] of [['转化率分母已改成试听人数，等你点头后开始正式计算。', '开始'], ['转化率口径已改，问题定义稿等你点头，`report.md` 还没开始写。', '开始'], ['请先看分母那一条，看完再继续。', '继续'], ['后面还有三步，继续之前请先看分母。', '继续'], ['算法定了才能开始算，所以先请你看。', '开始'], ['下一步是试标，等你发话。', '下一步'], ['往下走之前，请先看分母。', '往下走'], ['周报已经排好版。要不要开始正式计算？', '开始'], ['周报已经排好版。可以继续往下走吗？', '继续'], ['请先看分母那一条，看完再继续。封面用蓝色可以吗？', '继续']]) {
    const s = run(x);
    const out = s.say(w);
    assert.match(s.text(out), /第 3／5 步/, `${x} → ${w}`);
    assert.match(told(out), new RegExp(`^你回的「${w}」，我当成对第 2 步「维度与口径」点头`), x);
  }
});

test('他只回「可以」「好」、被算成点头的：先告诉他按哪一步算的，认错了他当场看得见', t => {
  const s = open(t);
  drive(s, '维度与口径');
  const out = s.say('可以');
  assert.equal(told(out), '你回的「可以」，我当成对第 2 步「维度与口径」点头，接着往下做了。你说的是别的事，就告诉我。');
  assert.match(s.text(out), /先说这句，再动手。\n本人已点头。\n领航：report-page 第 3／5 步/);
  // 这句是程序给的，不是 AI 又问了别的：下一处他再回「好」，照样算
  for (const f of ['试标.md', '计算.txt', '证据简报.md']) s.write(f);
  assert.equal(s.show('证据简报.md', `${told(out)}\n\n先盘点材料。\n${THREE}`), null);
  assert.match(s.text(s.say('好')), /第 5／5 步「论证稿」/);
  // 「直接做完」没说是哪件，后面几处又都不停了，更要先告诉他
  const all = open(t);
  drive(all, '维度与口径');
  const rest = '你回的「直接做完」，我当成对第 2 步「维度与口径」点头、后面也不用停，接着往下做了。你说的是别的事，就告诉我。';
  assert.equal(told(all.say('直接做完')), rest);
  assert.deepEqual(extraQuestions(STEP2, '正文', rest), [], '这句也是程序给的，不算另外问了事');
  for (const w of ['确认', '按推荐开工', '继续', '后面不用停']) {
    const q = open(t);
    drive(q, '维度与口径');
    const plainOut = q.say(w);
    assert.equal(plainOut.systemMessage, undefined, w);
    assert.match(q.text(plainOut), /^本人已点头/, w);
  }
});

test('收尾那行用平常话说这一步写好了、等他确认，不打回；让他选的还是打回', () => {
  const st = { ...STEP2, skill: 'report-page' };
  const tail = x => confirms(st, '', `${THREE}\n**${x}`, { first: true }).other;
  for (const x of ['当前状态**：〔等你决定〕第 2 步「维度与口径」已写好，等你确认', '当前状态**：〔等你决定〕第 2／5 步「维度与口径」写好了，等你确认', '当前状态**：〔等你决定〕第 2 步的稿子都贴出来了，等你确认', '当前状态**：〔等你决定〕两处口径按推荐写好了，等你确认', '下一步**：先把稿子看一遍，回『确认』就往下走', '下一步**：到这个会话里回『确认』就往下走', '下一步**：看上面的稿子，在这里回复。回『确认』就往下走']) assert.equal(tail(x), '', x);
  for (const x of ['下一步**：等你确认是按这份还是按上面那份口径算', '当前状态**：〔等你决定〕第 2 步写好了，周报也写好了，等你确认', '下一步**：把旧稿也清掉，回『确认』就往下走', '下一步**：等客户回复。回『确认』就往下走']) assert.ok(tail(x), x);
});

// ———— 从头到尾 ————

test('研究做到论证稿：三处都停，点头才往下走，回执每步一行', t => {
  const s = open(t);
  const first = s.text(s.start());
  assert.match(first, /写进收尾的「下一步」，整条回复里只写这一遍，这一行不写别的事：回『确认』就往下走[\s\S]*别处不要再提『确认』/);
  assert.match(first, /第 1 步「问题定义」/);
  assert.match(first, /手册正文 references\/stage1/);
  assert.equal(fs.readFileSync(path.join(s.dir(), '.gitignore'), 'utf8'), '*\n');
  assert.match(s.text(s.define('研究，做到论证稿', 'report.md')), /原样贴进回复/);
  assert.equal(s.write('问题定义.md', DEFINE('研究，做到论证稿', 'report.md')), null, '同一份内容不重复提醒');
  assert.equal(s.show('问题定义.md'), null);
  assert.match(s.text(s.say('确认')), /第 2／5 步「维度与口径」[\s\S]*手册正文 references\/stage3/);
  assert.match(s.text(s.write('维度与口径.md')), /原样贴进回复/);
  assert.equal(s.show('维度与口径.md'), null);
  assert.match(s.text(s.say('都按推荐')), /第 3／5 步「试标与实算」/);
  assert.match(s.text(s.write('试标.md')), /还差：缺「计算.txt」/);
  assert.match(s.text(s.write('计算.txt')), /第 4／5 步「证据简报」/, '不用停的一步，文件齐了自动往下走');
  s.write('证据简报.md');
  assert.equal(s.show('证据简报.md'), null);
  assert.match(s.text(s.say('可以')), /第 5／5 步「论证稿」/);
  assert.match(s.text(s.write('论证稿.md')), /还差：缺「report.md」/);
  const done = s.text(s.write('report.md', FILL['论证稿.md']));
  assert.match(done, /全部走完/);
  const receipt = done.slice(done.indexOf('领航回执'));
  assert.equal(receipt.split('\n').length, 6);
  assert.match(receipt, /要隐去的真名 2 个/);
  assert.match(receipt, /研究，做到论证稿｜5 步全部走完/);
  assert.match(receipt, /2 维度与口径：贴给本人看 1 次，\d\d:\d\d 本人回「都按推荐」/);
  assert.ok(blocked(s.stop('报告写好了，你三次都点过头。')), '改写回执要打回');
  assert.equal(s.stop(`报告写好了。\n\n${receipt.replace(/^/gm, '- ')}`), null, '加了列表符号不算改写');
  assert.equal(s.live(), false, '走完就撤，后面不再查');
  assert.equal(s.stop('把第三段改短了。'), null, '交付以后再改小地方，不再要求重贴');
});

test('只做网页：停一次；网页要用 skill 自带的样式，验收要真过', t => {
  const s = open(t);
  s.start();
  s.define('只做网页', '带教诊断.html');
  s.show('问题定义.md');
  assert.match(s.text(s.say('确认')), /第 2／4 步「论证稿」/);
  assert.match(s.text(s.write('论证稿.md')), /第 3／4 步「网页」/);
  assert.match(s.text(s.write('带教诊断.html', `<h1>自己写的样式</h1>${'<p>正文</p>'.repeat(300)}`)), /没用 skill 自带的样式/);
  assert.match(s.text(s.write('带教诊断.html', PAGE)), /第 4／4 步「验收」/);
  assert.match(s.text(s.write('验收.json', '{"file":"带教诊断.html","pass":false}')), /自动验收没过/);
  assert.match(s.text(s.write('验收.json', '{"file":"/别处/旧报告.html","pass":true}')), /验的不是这份成品/);
  assert.match(s.text(s.write('验收.json', '{"file":"带教诊断.html","pass":true}')), /全部走完/);
});

test('验收之后网页又改过，要重跑验收', t => {
  const s = open(t);
  s.start();
  s.define('只做网页', '带教诊断.html');
  s.show('问题定义.md');
  s.say('确认');
  s.write('论证稿.md');
  s.write('带教诊断.html', PAGE);
  put(path.join(s.dir(), '验收.json'), '{"file":"带教诊断.html","pass":true}');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(s.root, '带教诊断.html'), later, later);
  assert.match(s.text(s.fire('after', { tool_name: 'Bash', tool_input: { command: 'ls' } })), /要重跑验收/);
});

test('走完之后又改过成品：交付时重查，不合格就退回最后一步', t => {
  const s = open(t);
  s.start();
  s.define('只做网页', '带教诊断.html');
  s.show('问题定义.md');
  s.say('确认');
  s.write('论证稿.md');
  s.write('带教诊断.html', PAGE);
  const first = s.text(s.write('验收.json', '{"file":"带教诊断.html","pass":true}'));
  assert.match(first, /全部走完/);
  const later = new Date(Date.now() + 3000);
  fs.writeFileSync(path.join(s.root, '带教诊断.html'), `${PAGE}甲同学`);
  fs.utimesSync(path.join(s.root, '带教诊断.html'), later, later);
  const out = s.stop(`做好了。\n${first.slice(first.indexOf('领航回执'))}`);
  assert.ok(blocked(out), '验收完又动过，而且带进了真名');
  assert.match(out.reason, /还有 1 个名单上的真名[\s\S]*要重跑验收/);
  const at = (file, ms, text) => (fs.writeFileSync(file, text), fs.utimesSync(file, new Date(Date.now() + ms), new Date(Date.now() + ms)));
  at(path.join(s.root, '带教诊断.html'), 4000, PAGE);
  assert.match(s.text(s.fire('after', { tool_name: 'Bash', tool_input: {} })), /要重跑验收/);
  at(path.join(s.dir(), '验收.json'), 5000, '{"file":"带教诊断.html","pass":true}');
  const again = s.text(s.fire('after', { tool_name: 'Bash', tool_input: {} }));
  assert.match(again, /全部走完/);
  assert.equal(s.stop(`做好了。\n${again.slice(again.indexOf('领航回执'))}`), null);
  assert.equal(s.live(), false);
});

test('做到论证稿、又要一个 Word：成品和最后一步一起交，之前写不进去', t => {
  const s = open(t);
  s.start();
  s.define('研究，做到论证稿', '报告.docx');
  s.show('问题定义.md');
  s.say('确认');
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.root, '报告.docx') })));
  s.write('维度与口径.md');
  s.show('维度与口径.md');
  s.say('确认');
  s.write('试标.md');
  s.write('计算.txt');
  s.write('证据简报.md');
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.root, '报告.docx') })), '证据简报还没点头');
  s.show('证据简报.md');
  s.say('确认');
  assert.match(s.text(s.write('论证稿.md')), /还差：缺「报告.docx」/);
  assert.equal(s.pre('Write', { file_path: path.join(s.root, '报告.docx') }), null);
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.root, '报告.html') })), '这条走法不做网页，顺手做一个也不行');
  assert.ok(denied(s.pre('Artifact', { title: 'x' })));
  put(path.join(s.root, '报告.docx'), 'x'.repeat(400));
  const done = s.text(s.fire('after', { tool_name: 'Bash', tool_input: {} }));
  assert.match(done, /「报告.docx」里面有没有真名，程序读不了，要人看/, '查不了就明说，不打包票');
});

test('走法和成品对不上，不让往下走：想少停几次就写「做到问题定义」、再带一份成品，不行', t => {
  const s = open(t);
  for (const [line, product, why] of [
    ['研究，做到问题定义', '诊断.html', /不出成品/],
    ['研究，做到问题定义', '诊断.docx', /不出成品/],
    ['研究，做到维度与口径', 'report.md', /不出成品/],
    ['研究，做到证据简报', '诊断.html', /不出成品/],
    ['研究，做到证据简报', '简报.docx', /不出成品/],
    ['研究，做到论证稿', '诊断.html', /要做网页/],
    ['研究，做到论证稿', '诊断.mhtml', /要做网页/],
  ]) {
    const q = open(t);
    q.start();
    assert.match(q.text(q.define(line, product)), why, `${line} ${product}`);
    if (!product.endsWith('.md')) assert.ok(denied(q.pre('Write', { file_path: path.join(q.root, product) })), `${line} ${product}`);
    assert.ok(blocked(q.show('问题定义.md')), '走法没定下来，贴出来也不算给他看过');
    assert.equal(q.step().shown, 0);
  }
  s.start();
  assert.match(s.text(s.define('研究，做到论证稿', '无')), /原样贴进回复/, '不要成品，只交论证稿，可以');
});

test('只要研究问题：贴出来、附上回执就结束，不用再点头', t => {
  const s = open(t);
  s.start();
  assert.match(s.text(s.define('研究，做到问题定义')), /这是最后一步/);
  const out = s.show('问题定义.md', '周报也写好了，回『确认』我就发到群里。');
  assert.ok(blocked(out));
  assert.match(out.reason, /领航回执/, '最后一步不用他点头，『确认』留给别的事也不拦');
  const receipt = out.reason.slice(out.reason.indexOf('领航回执'));
  assert.equal(s.show('问题定义.md', receipt), null);
  assert.equal(s.live(), false);
});

test('不在单子上的做法：第一步照停，点头之后放开，并直接告诉本人', t => {
  const s = open(t);
  s.start();
  s.define('单子外（只要访谈问题清单）');
  assert.match(s.show('问题定义.md').systemMessage, /回『确认』之后领航就结束，后面没人把关/, '点头之前就要让他知道');
  const out = s.say('确认');
  assert.match(out.systemMessage, /^领航提醒：这次的做法不在 report-page 的步骤单上，后面没人把关/);
  const vague = open(t);
  vague.start();
  vague.define('单子外（只要访谈问题清单）');
  vague.show('问题定义.md');
  const both = vague.say('可以');
  assert.match(both.systemMessage, /^你回的「可以」，我当成对第 1 步「问题定义」点头[^\n]*\n领航提醒：这次的做法不在 report-page 的步骤单上/, '两句都要让他看见');
  assert.match(vague.text(both), /把这句原样告诉本人：你回的「可以」[\s\S]*本人已点头/);
  assert.equal(s.live(), false);
});

test('走法三行写错或没写，说清差什么', t => {
  const s = open(t);
  s.start();
  s.write('名单.txt');
  assert.match(s.text(s.write('问题定义.md', '这次研究销售转化的问题。'.repeat(20))), /缺「线路：」[\s\S]*缺「成品：」[\s\S]*缺「真名：」/);
  assert.match(s.text(s.write('问题定义.md', DEFINE('研究'))), /要写明做到哪一步/);
  assert.match(s.text(s.write('问题定义.md', DEFINE('研究，做到网页', '无'))), /以 \.html 结尾/);
  assert.match(s.text(s.write('问题定义.md', DEFINE('**研究**，做到「网页」', '《带教诊断.html》（离线单文件，不替换旧的）'))), /原样贴进回复/, '加粗、书名号、后面带说明都不影响');
  assert.equal(s.log().findLast(e => e.ev === 'plan').product, path.join(s.root, '带教诊断.html'));
});

// ———— 本人的回话 ————

test('不同意、要改、插问别的事：都不往下走；改完重新给他看', t => {
  const s = open(t);
  drive(s, '问题定义');
  assert.match(s.text(s.say('不同意，先别往下走')), /不是点头/);
  assert.match(s.text(s.say('把第二个研究问题删了')), /不是点头/);
  s.write('问题定义.md', DEFINE('研究，做到论证稿', 'report.md').split('\n2.')[0]);
  assert.ok(blocked(s.stop('改好了，删掉了第二个问题，你看行不行。')), '改了却不贴新内容，要打回');
  assert.equal(s.show('问题定义.md'), null);
  assert.match(s.text(s.say('先不说这个，带教反馈用一句话概括给我')), /先办那件/);
  assert.equal(s.stop('带教反馈的意思是报价太早。'), null, '答别的事不拦');
  assert.match(s.text(s.say('可以')), /不算对它点头[\s\S]*稿子没改，往下走就回『确认』/, '聊过别的事，AI 又没重新请他点头');
  s.stop(`好的，这句话先这么用。${again(1)}`);
  assert.match(s.text(s.say('确认')), /第 2／5 步/);
});

test('分不清他在答哪件，最多多问一次：重新问清楚了，「可以」也算', t => {
  for (const w of ['可以', '好的', '继续', '都按推荐', '确认']) {
    const s = open(t);
    drive(s, '维度与口径');
    s.say('明天几点开会');
    s.stop(`明天十点。${again(2)}`);
    if (w !== '确认') {
      assert.match(s.text(s.say(w)), /分不清他在答哪件/, `${w}：聊过别的，头一句只认「确认」`);
      s.stop(again(2));
    }
    assert.match(s.text(s.say(w)), /第 3／5 步/, w);
  }
  // 重新问的那条里又带上别的问题，还是分不清
  const q = open(t);
  drive(q, '维度与口径');
  q.say('明天几点开会');
  q.stop(`明天十点。${again(2)}`);
  q.say('可以');
  q.stop(`会议发到群里，还是只发给主管？推荐发群里。${again(2)}`);
  assert.match(q.text(q.say('按推荐')), /另外问了别的/);
  q.stop(again(2));
  q.say('顺便看下周五有没有空');
  q.stop(`周五有空。${again(2)}`);
  assert.match(q.text(q.say('好的')), /分不清/, '又聊了一件新的事，重新算');
});

test('重新请他点头的那条里别处又写了『确认』：当场打回，补一句就行；怎么都不改，他回「确认」也不算', t => {
  const mixed = `明天十点。会议通知写好了，回『确认』我就发到群里。\n\n${again(2)}`;
  const s = open(t);
  drive(s, '维度与口径');
  assert.match(s.text(s.say('明天几点开会')), /别处不要再提『确认』/, '事先就提醒它');
  const out = s.stop(mixed);
  assert.ok(blocked(out));
  assert.match(out.reason, /^「会议通知写好了，回『确认』我就发到群里」这句不对/);
  assert.ok(out.reason.endsWith(`${ONLY}${again(2)}`), '补哪一句写给它，带上「只管这一步」');
  assert.equal(s.stop(`更正：通知要发就回『发送』。${again(2)}`), null);
  assert.match(s.text(s.say('确认')), /第 3／5 步/);
  const q = open(t);
  drive(q, '维度与口径');
  q.say('明天几点开会');
  for (const n of [1, 2, 3]) assert.ok(blocked(q.stop(mixed)), `第 ${n} 次`);
  assert.equal(blocked(q.stop(mixed)), false, '拦满 3 次放开');
  const next = q.text(q.say('确认'));
  assert.match(next, /分不清他在答哪件/);
  assert.ok(!next.includes(ONLY), '新的一轮，前面打回过的翻篇了');
  q.stop(mixed);
  assert.match(q.text(q.say('确认')), /整份重贴/, '又一次没认出来：让它从头贴');
  q.show('维度与口径.md');
  assert.match(q.text(q.say('确认')), /第 3／5 步/);
});

test('贴稿之后 AI 又单独为别的事问他、没再提这一步：他回什么都先不算，重新请过再算', t => {
  const run = (said, w) => {
    const s = open(t);
    drive(s, '维度与口径');
    s.say('<task-notification> <task-id>1</task-id> 后台任务完成');
    s.stop(said);
    assert.match(s.text(s.say(w)), /分不清他在答哪件/, `${said} → ${w}`);
    s.stop(`办好了。${again(2)}`);
    assert.match(s.text(s.say(w)), /第 3／5 步/, `${said} → ${w}`);
  };
  for (const w of ['按推荐', '继续', '开始', '可以', '确认']) run('后台导出跑完了。导出的表要不要也发到你邮箱？推荐发。', w);
  for (const x of OTHER_ASKS) run(`后台跑完了。\n${x}。`, '确认');
  run('后台跑完了。请你确认一下预算上限是 5 万。', '确认');
  // 没写『确认』、也没有问号，照样是在为别的事问他
  for (const w of ['同意', '可以', '确认']) run('后台跑完了，周报也写好了，同意的话我就群发。', w);
});

test('贴稿之后后台报信、别的会话来话：当场提醒 AI 带上那句原话；带了，他回「确认」照算', t => {
  for (const x of [NOTE, '[Agent HUD · 来自 别的会话]\n帮我看下排班表']) {
    const s = open(t);
    drive(s, '维度与口径');
    assert.ok(s.text(s.say(x)).includes(again(2)), x);
    s.stop(`办完了，不影响这一步。${again(2)}`);
    assert.match(s.text(s.say('可以')), /分不清他在答哪件/, `${x}：AI 又说过话，头一次只认「确认」`);
    assert.match(s.text(s.say('确认')), /第 3／5 步/, x);
  }
  // 他正看着稿子，后台报信，AI 还没答完他就回了：那时最近一条还是稿子
  const s = open(t);
  drive(s, '维度与口径');
  s.say(NOTE);
  assert.match(s.text(s.say('确认')), /第 3／5 步/);
});

test('同一条里既写了那句原话、又为别的事要他回『确认』：写在哪儿都打回；他抢先回了也不算，补对了再算', t => {
  for (const x of OTHER_ASKS) for (const said of [`明天十点。\n${x}。\n\n${again(2)}`, `明天十点。${again(2)}\n\n${x}。`, `明天十点。${again(2)}\n**下一步**：${x}。`]) {
    if (x.startsWith('请回') && said.includes('下一步')) continue; // 收尾那行只是把话重复一遍
    const s = open(t);
    drive(s, '维度与口径');
    s.say('明天几点开会');
    assert.ok(blocked(s.stop(said)), said);
    assert.match(s.text(s.say('确认')), /分不清他在答哪件/, said);
    assert.equal(s.stop(`办好了。${again(2)}`), null);
    assert.match(s.text(s.say('确认')), /第 3／5 步/, said);
  }
});

test('AI 换着说法重新请、程序认不出来：最多拒他两次，第二次就让 AI 整份重贴，贴完再回就算', t => {
  for (const x of ['没问题就回『确认』。', 'OK 的话回复确认即可。', '报告那边还等你一句『确认』。', '看完请回『确认』或告诉我要改哪里。']) {
    const s = open(t);
    drive(s, '维度与口径');
    s.say('明天几点开会');
    s.stop(`明天十点。${x}`);
    assert.doesNotMatch(s.text(s.say('确认')), /整份重贴/, x);
    s.stop(x);
    assert.match(s.text(s.say('确认')), /整份重贴[\s\S]*写进收尾的「下一步」/, x);
    assert.equal(s.show('维度与口径.md'), null);
    assert.match(s.text(s.say('确认')), /第 3／5 步/, x);
  }
  // 没聊别的，只是贴稿时顺带问了事：拒两次之后整份重贴，也走得出来
  const q = open(t);
  drive(q, '维度与口径开始');
  q.write('维度与口径.md');
  q.show('维度与口径.md', `续费率按试听人数算吗？\n${THREE}`);
  q.say('可以');
  q.stop('续费率按试听人数算吗？');
  assert.match(q.text(q.say('可以')), /整份重贴/);
  q.show('维度与口径.md');
  assert.match(q.text(q.say('可以')), /第 3／5 步/);
});

test('只发一张图、没写字，也是他在说话：之后的「可以」分不清在答哪件', t => {
  const s = open(t);
  drive(s, '维度与口径');
  assert.match(s.text(s.fire('prompt', { prompt: '', attachments: [{ type: 'image' }] })), /不是点头/);
  s.stop(`这张是上周的排班表。${again(2)}`);
  assert.match(s.text(s.say('可以')), /分不清/);
  assert.equal(s.say(''), null, '什么都没有的空消息不管');
});

test('AI 把『确认』错用在别的事上，之后重新请过，就恢复正常', t => {
  const s = open(t);
  drive(s, '维度与口径');
  s.say('<task-notification> <task-id>1</task-id> 清理完成');
  s.stop('清理完了。回『确认』我就把旧文件删掉。');
  assert.match(s.text(s.say('确认')), /不算对它点头/);
  s.stop(`旧文件删了。${again(2)}`);
  assert.match(s.text(s.say('确认')), /第 3／5 步/);
  const q = open(t);
  drive(q, '维度与口径');
  q.say('<task-notification> <task-id>1</task-id> 清理完成');
  q.stop('清理完了。回『确认』我就把旧文件删掉。');
  q.stop(again(2));
  assert.match(q.text(q.say('可以')), /分不清/, '删旧文件那件他还没答，「可以」可能在答它');
  q.stop(again(2));
  assert.match(q.text(q.say('可以')), /第 3／5 步/);
  const k = open(t);
  drive(k, '维度与口径');
  k.say('<task-notification> <task-id>1</task-id> 导出完成');
  k.stop('导出好了，要不要现在发给大家？');
  assert.match(k.text(k.say('可以')), /分不清/, '后台报信时 AI 又问了一件事，「可以」多半在答它');
});

test('稿子贴出来之前他就先打好的「确认」：不算，再请他一次', t => {
  const at = ms => new Date(Date.now() + ms).toISOString();
  const say = (text, ms) => ({ type: 'assistant', timestamp: at(ms), message: { content: [{ type: 'text', text }] } });
  const work = ms => [{ type: 'assistant', timestamp: at(ms), message: { content: [{ type: 'tool_use', name: 'Write', input: {} }] } }, { type: 'user', timestamp: at(ms + 500), message: { content: [{ type: 'tool_result', content: 'ok' }] } }];
  const queued = (operation, ms, content) => ({ type: 'queue-operation', operation, timestamp: at(ms), ...(content && { content }) });
  const head = { type: 'user', timestamp: at(-90000), message: { content: '/report-page 分析一下' } };
  const run = (ops, wait = 0) => {
    const s = open(t);
    drive(s, '维度与口径开始');
    s.write('维度与口径.md');
    const file = path.join(s.tmp, 'transcript.jsonl');
    const doc = `${FILL['维度与口径.md']}\n\n${THREE}`;
    const save = rows => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
    save([head, ...ops.filter(x => x.operation), ...work(-40000), say(doc, -500)]);
    assert.equal(s.stop(doc, { transcript_path: file }), null);
    if (wait) { // 他看了一会儿才回：把贴稿的时间往前拨
      const log = logFile(s.base, s.sid);
      fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace(/"t":(\d+)(,"ev":"shown","step":"维度与口径")/, (_, n, rest) => `"t":${n - wait}${rest}`));
    }
    const say2 = () => s.text(s.fire('prompt', { prompt: '确认', transcript_path: file }));
    const first = say2();
    if (/稿子贴出来之前/.test(first)) assert.match(say2(), /第 3／5 步/, '因为这个最多拒一次');
    return first;
  };
  const enq = ms => queued('enqueue', ms, '确认');
  assert.match(run([enq(-60000)]), /稿子贴出来之前/);
  assert.match(run([enq(-60000), queued('dequeue', -100)]), /稿子贴出来之前/, '刚出队的那条就是这一句');
  assert.match(run([queued('enqueue', -60000, '<system-reminder>x</system-reminder>\n确认')]), /稿子贴出来之前/);
  assert.match(run([enq(-20000)]), /第 3／5 步/, '稿子一边往外出、他一边看着回的，算');
  assert.match(run([enq(-60000), queued('dequeue', -50000)]), /第 3／5 步/, '那是上一步的「确认」，早就用掉了');
  assert.match(run([queued('enqueue', -60000, '先看会议')]), /第 3／5 步/, '排着队的是另一句话');
  assert.match(run([enq(-60000)], 8000), /稿子贴出来之前/, '别的收尾检查跑得慢，8 秒后才送到的也是它');
  assert.match(run([enq(-60000)], 70000), /第 3／5 步/, '隔了一分多钟的不往前翻：那时排着的早就送完了');
});

test('「不走流程」「跳过流程」可能在说请假、报销：正说这一步时才当成关掉领航', t => {
  const s = open(t);
  drive(s, '维度与口径');
  s.say('这个请假单要不要走审批流程');
  s.stop('一般要走审批流程。你想走吗？');
  s.say('不用走流程');
  assert.equal(s.live(), true);
  const w = open(t);
  drive(w, '维度与口径开始');
  w.say('报销那个事你怎么看');
  w.stop('可以走快速流程，也可以直接找财务。你选哪个？');
  w.say('跳过流程');
  assert.equal(w.live(), true);
  const q = open(t);
  drive(q, '维度与口径');
  assert.match(q.text(q.say('不走流程')), /领航已关/);
});

test('同时还问了别的，他只说「不用停」：多半在答那件，不算', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  s.write('维度与口径.md');
  s.show('维度与口径.md', `${THREE}\n另外，正式计算要分三批跑，每批跑完要不要停下来给你看一眼？`);
  assert.match(s.text(s.say('不用停')), /另外问了别的/);
  const q = open(t);
  drive(q, '维度与口径开始');
  q.write('维度与口径.md');
  q.show('维度与口径.md', `${THREE}\n另外，正式计算要分三批跑，每批跑完要不要停下来给你看一眼？`);
  assert.match(q.text(q.say('后面不用停')), /一路做完/);
});

test('做到一半他去办别的，对那件事说「继续」：不逼着回来做这一步', t => {
  const s = open(t);
  drive(s, '维度与口径');
  s.say('确认');
  s.say('先帮我把 PPT 第三页的标题改短');
  s.stop('第三页改好了，第四页改到一半。');
  s.say('继续');
  assert.equal(s.stop('第四页也改好了。'), null);
  s.stop('第五页也改好了。领航停在第 3 步「试标与实算」。');
  s.say('继续');
  assert.ok(blocked(s.stop('报告写好了，都核过了。')), 'AI 提过领航停在哪，他说「继续」就是催这份活');
});

test('报告晾着去聊别的事：对别的事说的「确认」「直接做完」「到这里就行」都不能算到它头上', t => {
  const s = open(t);
  drive(s, '问题定义');
  s.say('先帮我看下明天的会议安排');
  s.stop('明天 10 点有例会。领航还停在第 1 步「问题定义」，要往下走就回『确认』。');
  assert.match(s.text(s.say('那帮我把例会改到 11 点')), /这句话不是点头/);
  s.stop('改之前跟你核对：例会改到 11 点，参会人不变。回『确认』我就改。');
  for (const w of ['确认', '直接做完', '到这里就行', '都按推荐']) assert.match(s.text(s.say(w)), /不算对它点头/, w);
  assert.equal(s.step().yes, 0);
  assert.equal(s.live(), true);
  s.say('接着做刚才那份报告');
  s.show('问题定义.md');
  assert.equal(s.step().shown, 2, '整份重新贴过，等于重新给他看了一次');
  assert.match(s.text(s.say('可以')), /第 2／5 步/, '重新贴全之后，和第一次看一样，「可以」就行');
  const q = open(t);
  drive(q, '问题定义');
  q.say('先帮我看下明天的会议安排');
  q.stop('明天 10 点有例会。');
  assert.match(q.text(q.say('别管流程')), /领航已关/, '点名关掉的随时有效');
});

test('先反对、AI 追问、他答「按你原来的来」才算点头；「按推荐」只算答问题', t => {
  const s = open(t);
  drive(s, '问题定义');
  s.say('不同意');
  assert.equal(s.stop('哪里不同意？分母按线索数还是试听人数？推荐按试听人数。'), null);
  assert.match(s.text(s.say('按推荐')), /不算对它点头/);
  assert.match(s.text(s.say('按你原来的来吧，我没别的意见了')), /第 2／5 步/);
  const q = open(t);
  drive(q, '问题定义');
  q.say('明天的会议改到几点合适');
  q.stop('原来定的是 10 点，要不要改到 11 点？');
  assert.match(q.text(q.say('按你原来的来')), /不算对它点头/, '说的是会议时间');
});

test('他不同意、AI 说「回『确认』我就改」：这句「确认」是答应改，不能当成对原稿点头', t => {
  const s = open(t);
  drive(s, '问题定义');
  s.say('不同意，分母不对');
  assert.equal(s.stop('那我把第 1 个问题的分母改成试听人数，回『确认』我就改。'), null);
  assert.match(s.text(s.say('确认')), /不算对它点头/);
  assert.equal(s.step().yes, 0);
  s.write('问题定义.md', DEFINE('研究，做到论证稿', 'report.md').replace('逐段转化', '逐段转化，分母用试听人数'));
  s.show('问题定义.md');
  assert.match(s.text(s.say('确认')), /第 2／5 步/);
});

test('贴稿时写「回『确认』我就改成……」：当场打回，让它先改进稿子', t => {
  const s = open(t);
  s.start();
  s.define('研究，做到论证稿', 'report.md');
  const out = s.show('问题定义.md', '分母不太合适，回『确认』我就改成试听人数，再往下走。');
  assert.ok(blocked(out));
  assert.match(out.reason, /^「分母不太合适.回『确认』我就改成试听人数.再往下走」这句不对/, '指出是哪一句');
  assert.equal(s.step().shown, 0);
  const text = fs.readFileSync(path.join(s.dir(), '问题定义.md'), 'utf8');
  assert.equal(s.stop(`${text}\n\n${THREE}`), null);
  assert.match(s.text(s.say('确认')), /第 2／5 步/);
});

test('贴稿那一条里『确认』只能写在程序给的那句里：说成改稿子、办别的事都打回，照抄的不冤枉', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  s.write('维度与口径.md');
  const BAD = ['回『确认』就往下走，分母顺便换成试听人数。', '回『确认』我就往下走，我会把分母改成试听人数再算。', '你确认后我就往下走，同时把第三条删掉。', '回『确认』就按口径改成试听人数算。', '我建议把分母换了再继续，同意就回『确认』。', '把第二个问题删了再往下走，回『确认』。', '标题改完再开始，回『确认』。', '分母改好后接着算，回『确认』。', '回『确认』我就把分母换成试听人数再往下走。', '回『确认』，下一步我先把周报发出去再算。', '回『确认』我再补一版口径。', '回『确认』或『发送』，我就群发。', '**下一步**：确认后我就把分母换成试听人数。',
    ...OTHER_ASKS.filter(x => /^(?:回|旧|周报[发稿]|- )/.test(x)), ...SNEAKS];
  for (const x of BAD) {
    assert.ok(blocked(s.show('维度与口径.md', `${THREE}\n${x}`)), x);
    s.say(NOTE);
    s.say('接着做'); // 拦满 3 次会放开，他说句话重新算
  }
  assert.equal(s.step().shown, 1, '只有问题定义那次');
  for (const x of PASTED) {
    const q = open(t);
    drive(q, '维度与口径开始');
    q.write('维度与口径.md');
    assert.equal(q.show('维度与口径.md', x), null, x);
    assert.match(q.text(q.say('可以')), /第 3／5 步/, `${x}：没另外问事，「可以」就算`);
  }
});

test('他自己说过「我确认后再改」：下一句「确认」先算在那件事上，办完重新请他，再回才算点头', t => {
  for (const x of ['上传前先给我看清单，我确认后再传', '先给我计划，我确认后再动手', '先给我方案，等我确认再改', '改完截图给我看，确认后再发布', '发我看下，先向我确认风格', '这页改完向我确认', '出三版卡片，飞书发我确认',
    '有没有错别字？先列给我看，等我回『确认』你再改', '通知先别发，我说确认你才发', '我回复「确认」之后你再动']) assert.equal(claimsConfirm(x), true, x);
  for (const x of ['我还没确认，先等等', '你确认了吗', '确认，但是把第二个问题删掉', '等我确认再往下走', '我先看看，等我确认', '帮我确认一下口径', '具体需要我确认什么', '题目我已经确认了', '我想确认具体是什么内容']) assert.equal(claimsConfirm(x), false, x);
  const s = open(t);
  drive(s, '问题定义');
  s.say('先放一放。带教反馈里有没有错别字？先列给我看，等我回『确认』你再改');
  // 真机试跑里 AI 的写法：把两件事分开了，但他多半还是照自己说的回「确认」
  s.stop('有两处不通顺。只想改反馈就回「改带教反馈」。\n\n领航停在第 1 步「问题定义」，稿子没改，往下走就回『确认』。');
  assert.match(s.text(s.say('确认')), /留给了别的事/);
  assert.equal(s.step().yes, 0);
  s.stop('两处都改好了。领航停在第 1 步「问题定义」，稿子没改，往下走就回『确认』。');
  assert.match(s.text(s.say('确认')), /第 2／5 步/);
});

test('留给别的事的「确认」没用掉之前，中间再说几句也还留着；「后面不用停」是领航自己的说法，照认', t => {
  const s = open(t);
  drive(s, '问题定义');
  s.say('先写一条排课通知给我看，我确认后再发');
  s.stop(`通知写好了。${again(1)}`);
  s.say('第二句太硬，改软一点');
  s.stop(`改好了。${again(1)}`);
  assert.match(s.text(s.say('确认')), /留给了别的事/);
  assert.match(s.text(s.say('确认')), /没有请他对这一步点头/, 'AI 还没答完，他又补一句「确认」，也没人重新请过他');
  assert.equal(s.step().yes, 0);
  s.stop('发出去了。');
  assert.match(s.text(s.say('确认')), /没有请他对这一步点头/, '那件办完了，AI 没重新请他，还是分不清');
  s.stop(again(1));
  assert.match(s.text(s.say('确认')), /第 2／5 步/);

  const u = open(t);
  drive(u, '问题定义');
  u.say('先写一条排课通知给我看，我确认后再发');
  u.stop(`通知写好了。${again(1)}`);
  assert.match(u.text(u.say('后面不用停')), /一路做完/);
});

test('等他点头的时候，后台任务报信、AI 顺口请他确认别的事：这句「确认」不算', t => {
  const s = open(t);
  drive(s, '问题定义');
  assert.match(s.text(s.say(NOTE)), /在等本人点头/);
  assert.equal(s.stop('后台清理跑完了，回『确认』我就删掉临时文件。'), null);
  assert.match(s.text(s.say('确认')), /不算对它点头/);
  assert.equal(s.step().yes, 0);
  const q = open(t);
  drive(q, '问题定义');
  q.say('<task-notification> <task-id>1</task-id> 清理完成');
  q.stop('后台清理跑完了，不影响这一步。');
  assert.match(q.text(q.say('确认')), /没有请他对这一步点头/, 'AI 没照提醒写那句原话，再请一次');
  q.stop(again(1));
  assert.match(q.text(q.say('确认')), /第 2／5 步/);
});

test('这一步做到一半他说别的事：「到这里就行」「直接做完」说的是那件事', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  s.say('先帮我查一下上周的会议纪要');
  s.stop('查到两条。');
  assert.doesNotMatch(s.text(s.say('到这里就行')), /领航已关/);
  assert.doesNotMatch(s.text(s.say('直接做完')), /一路|后面不用停/);
  assert.equal(s.events().includes('nostop'), false);
  assert.equal(s.live(), true);
  assert.match(s.text(s.say('后面不用停')), /一步一步做/, '领航自己的说法照样认');
});

test('同一条里除了请他点头还问了别的：像在答问题的「是」「好」不算，「确认」「按推荐」和开工令算', t => {
  const asked = `另外两件事：续费率是不是按试听人数算？报告给谁看？\n${THREE}`;
  const s = open(t);
  s.start();
  s.define('研究，做到论证稿', 'report.md');
  s.show('问题定义.md', asked);
  s.say('<task-notification> <task-id>1</task-id> 导出完成');
  s.stop('后台导出好了，不影响这一步。');
  assert.match(s.text(s.say('好')), /分不清/, '那两件事还没答，后台报个信不算问清楚了');
  for (const [w, want] of [...['是', '对', '可以'].map(w => [w, /分不清/]), ...['确认', '都按推荐', '按推荐', '按推荐开工', '按计划开工', '开始', '继续'].map(w => [w, /第 2／5 步/])]) {
    const q = open(t);
    q.start();
    q.define('研究，做到论证稿', 'report.md');
    q.show('问题定义.md', asked);
    assert.match(q.text(q.say(w)), want, w);
  }
  const k = open(t);
  k.start();
  k.define('研究，做到论证稿', 'report.md');
  k.show('问题定义.md', `${THREE}\n**下一步**：在这里回复『确认』，或者说要改哪里`);
  assert.match(k.text(k.say('可以')), /第 2／5 步/, '收尾那几行重复一遍，不算另外问事');
});

test('给他看过之后稿子又改过，这次点头不算', t => {
  const s = open(t);
  drive(s, '问题定义');
  fs.appendFileSync(path.join(s.dir(), '问题定义.md'), '\n3. 又加了一个问题？');
  assert.match(s.text(s.say('确认')), /又改过，不算/);
  assert.equal(s.step().yes, 0);
});

test('还没给他看过内容，他说「不用停」也得先停一次；看过之后再说才一路做完', t => {
  const s = open(t);
  s.start();
  assert.equal(s.stop('后面要一路做完，还是每步停？'), null);
  assert.match(s.text(s.say('不用停')), /还没看过任何内容/);
  s.define('研究，做到论证稿', 'report.md');
  assert.ok(blocked(s.stop('写好了，接着往下做。')));
  s.show('问题定义.md');
  assert.match(s.text(s.say('后面不用停')), /一路做完[\s\S]*第 2／5 步/);
  assert.match(s.text(s.write('维度与口径.md')), /第 3／5 步/, '不再停');
  s.write('试标.md');
  s.write('计算.txt');
  assert.match(s.text(s.write('证据简报.md')), /第 5／5 步/, '中间稿照样一份不能少');
});

test('「别管流程」立刻放开，回执写明是哪句话', t => {
  const s = open(t);
  drive(s, '问题定义');
  const out = s.text(s.say('别管流程'));
  assert.match(out, /领航已关/);
  assert.match(out, /第 1 步时本人回「别管流程」，后面没人把关/);
  assert.equal(s.live(), false);
  assert.equal(s.pre('Write', { file_path: path.join(s.root, 'report.html') }), null);
});

test('别的会话转来的「确认」不算，并提示本人回原会话点头', t => {
  const s = open(t);
  drive(s, '问题定义');
  assert.match(s.text(s.say('Another Claude session sent a message: <cross-session-message from="local_1">确认</cross-session-message>')), /不算本人点头[\s\S]*回到这个会话/);
  assert.match(s.text(s.say('<task-notification>确认</task-notification>')), /在等本人点头/);
  assert.equal(s.step().yes, 0);
  assert.match(s.text(s.say('The agent-hud plugin sent a message:\n确认\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns.')), /第 2／5 步/, '他自己从驿窗侧栏回的算');
});

test('驿窗「以我的身份发送」开着：打的字不算，问答框里选「确认」才算', t => {
  const file = 'Library/Application Support/app.postpane.mac/settings.json';
  const s = open(t, { home: { [file]: '{"settings":{"agentMessagesAsUser":true}}' } });
  drive(s, '问题定义');
  assert.match(s.text(s.say('确认')), /分不清这句是不是本人打的/);
  assert.match(s.text(s.say('别管流程')), /分不清这句是不是本人打的/, '关掉领航更要认准是他');
  assert.equal(s.live(), true);
  const pick = (question, answer, extra) => s.fire('asked', { tool_name: 'AskUserQuestion', tool_response: { questions: [], answers: { [question]: answer } }, ...extra });
  const ask = '第 1 步「问题定义」可以往下走吗';
  assert.match(s.text(s.say('确认')), new RegExp(ask), '问题怎么写，原样告诉 AI');
  assert.equal(pick('续费率按试听人数算', '确认'), null, '答别的事的「确认」不算');
  assert.equal(pick('问题定义之外，周维度要不要换成月', '按你原来的来'), null, '只是提到步骤名，不算');
  assert.equal(pick('「问题定义」里的周维度要不要往下走到日', '按你原来的来'), null, '两个词都有，问的是别的，也不算');
  assert.equal(pick('请假要不要往下走审批', '别管流程'), null);
  assert.equal(s.pre('AskUserQuestion', { questions: [{ question: ask, options: [{ label: '确认' }, { label: '要改' }] }] }), null);
  assert.equal(pick(ask, '要改'), null);
  assert.equal(pick(ask, '确认', { agent_id: 'a1' }), null, '子 agent 里问的不算');
  const doc = path.join(s.dir(), '问题定义.md');
  const was = fs.readFileSync(doc, 'utf8');
  fs.appendFileSync(doc, '又加一句');
  assert.equal(pick(ask, '确认'), null, '给他看过之后又改过，不算');
  fs.writeFileSync(doc, was);
  assert.match(s.text(pick(`领航：第 1 步 “问题定义” 可以往下走吗？`, '确认 (Recommended)')), /第 2／5 步/, '标点、空格不同不要紧');
  s.write('维度与口径.md');
  assert.equal(pick('第 2 步「维度与口径」可以往下走吗', '确认'), null, '还没贴给他看过，不算');
  fs.writeFileSync(path.join(s.home, file), '读不懂');
  s.show('维度与口径.md');
  assert.match(s.text(s.say('确认')), /分不清/, '设置读不懂按开着处理');
});

test('请他点头不许用弹窗；问别的可以', t => {
  const s = open(t);
  s.start();
  assert.equal(s.pre('AskUserQuestion', { questions: [{ question: '成交表用 10 月还是 11 月的', options: [{ label: '10 月' }] }] }), null);
  assert.ok(denied(s.pre('AskUserQuestion', { questions: [{ question: '这样定义可以吗', options: [{ label: '可以' }] }] })));
  s.define('研究，做到论证稿', 'report.md');
  assert.ok(denied(s.pre('AskUserQuestion', { questions: [{ question: '报告给谁看', options: [{ label: '主管' }] }] })), '稿子已经写好，就该贴出来一起问');
});

test('带了附件的「确认」不当成单纯点头', t => {
  const s = open(t);
  drive(s, '问题定义');
  assert.match(s.text(s.fire('prompt', { prompt: '确认', attachments: [{ type: 'image' }] })), /不是点头/);
});

// ———— 后面步骤的东西写不进去 ————

test('提前写后面的文件：常见写法当场拦下', t => {
  const s = open(t);
  drive(s, '维度与口径开始', '研究，做到网页', '带教诊断.html');
  const d = s.dir();
  const cmds = [
    'python3 gen.py >带教诊断.html', "cat > ./带教诊断.html <<'EOF'\nx\nEOF", 'cp d.md 带教诊断.html && echo ok', 'cp d.md 带教诊断.html #备注', 'mv d.md 带教诊断.html 2>/dev/null', 'pandoc d.md -o 带教诊断.html',
    `python3 calc.py --out ${d}/计算.txt`, 'touch 带教诊断.html', 'echo x | tee 带教诊断.html', `cat d.md > "${d}/证据简报.md"`, `cd "${d}" && cat x > 论证稿.md`, 'node s/compose.mjs 正文.txt 带教诊断.html "标题"',
    'cat x > 另一份.html', `echo {} > ${s.base}/log/sess-1.jsonl`, `rm -rf "${s.base}"`, `rm -rf ${s.base.replaceAll('co-driver', 'co-driver/')}log`,
  ];
  assert.deepEqual(cmds.filter(c => !denied(s.bash(c))), []);
  const files = [path.join(s.root, '带教诊断.html'), path.join(s.root, '销售诊断.HTML'), path.join(s.root, '报告.pdf'), path.join(d, '论证稿.md'), path.join(HOOKS, 'routes/report-page.json')];
  assert.deepEqual(files.filter(f => !denied(s.pre('Write', { file_path: f }))), []);
  assert.ok(denied(s.pre('mcp__plugin_desktop-commander__write_file', { path: path.join(s.root, '带教诊断.html') })));
  assert.ok(denied(s.pre('mcp__claude-artifacts__publish_files', { files: [{ as: 'index.html', path: '/x/a.html' }] })));
  assert.ok(denied(s.pre('Artifact', { title: 'x' })));
  assert.ok(denied(s.pre('mcp__plugin_desktop-commander__start_process', { command: 'cat x > 带教诊断.html' })));
});

test('正常操作不误伤', t => {
  const s = open(t);
  fs.writeFileSync(path.join(s.root, '旧页面.html'), '<p>早就有的</p>');
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(path.join(s.root, '旧页面.html'), old, old);
  drive(s, '维度与口径开始', '研究，做到网页', '带教诊断.html');
  const d = s.dir();
  const cmds = ['cat 带教诊断.html', 'ls -la 带教诊断.html 2>/dev/null', 'python3 calc.py > out.txt && head 带教诊断.html', `cp ${d}/维度与口径.md backup/`, 'diff a.md b.md > d.txt', 'test -f 带教诊断.html && echo yes', 'git status > s.txt; git diff', 'grep -n 成交 材料/记录.csv > hits.txt', 'wc -l 材料/成交记录.csv', "python3 -c \"print(open('旧页面.html').read())\"", 'curl -s https://example.com/x.html | head', 'curl -o 参考.pdf https://example.com/a.pdf', "sed -n '1,5p' 旧页面.html", "sed -i '' 's/旧页面.html/新页面.html/' notes.md", "perl -MList::Util -ne 'print' 旧页面.html", 'echo "<a>" | wc -c', 'grep -rn "co-driver/log" docs', "python3 -c \"import pandas as pd; pd.read_csv('a.csv').to_csv('b.csv')\""];
  assert.deepEqual(cmds.filter(c => denied(s.bash(c))), []);
  const files = [path.join(d, '问题定义.md'), path.join(d, '维度与口径.md'), path.join(s.root, 'notes.md'), path.join(s.root, 'report_stats.py'), path.join(s.root, '周报告.md')];
  assert.deepEqual(files.filter(f => denied(s.pre('Write', { file_path: f }))), []);
  assert.equal(s.pre('mcp__plugin_desktop-commander__read_file', { path: path.join(s.root, '带教诊断.html') }), null);
  assert.equal(s.pre('mcp__Claude_Browser__navigate', { url: `file://${s.root}/旧页面.html` }), null);
  // 只读的内置工具碰到同名文件，不管
  for (const [name, input] of [['Read', { file_path: path.join(s.root, '带教诊断.html') }], ['Grep', { pattern: 'x', path: path.join(s.root, '带教诊断.html') }], ['Agent', { description: 'x', name: '带教诊断.html' }]]) assert.equal(s.pre(name, input), null, name);
});

test('他中途要另做一个网页：放行，但后面步骤的稿子和这份成品仍然锁着', t => {
  const s = open(t);
  drive(s, '问题定义', '研究，做到网页', '带教诊断.html');
  s.say('先帮我把活动页导出成 活动页.html');
  assert.equal(s.pre('Write', { file_path: path.join(s.root, '活动页.html') }), null);
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.root, '带教诊断.html') })));
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.dir(), '证据简报.md') })));
  put(path.join(s.root, '活动页.html'), PAGE);
  assert.equal(s.fire('after', { tool_name: 'Write', tool_input: {} }), null);
  s.stop('活动页导出好了。领航停在第 1 步「问题定义」，稿子没改，往下走就回『确认』。');
  assert.match(s.text(s.say('确认')), /第 2／7 步/);
  assert.equal(s.fire('after', { tool_name: 'Bash', tool_input: {} }), null);
  assert.ok(!s.events().includes('early'), '他要的网页，事后也不能算成抢跑');
});

test('本人中途往文件夹里补材料，PDF、Word 不算抢跑', t => {
  const s = open(t);
  drive(s, '维度与口径开始', '研究，做到网页', '带教诊断.html');
  put(path.join(s.root, '11 月成交.pdf'), 'x');
  put(path.join(s.root, '访谈.docx'), 'x');
  assert.equal(s.fire('after', { tool_name: 'Bash', tool_input: {} }), null);
  assert.ok(!s.events().includes('early'));
});

test('换个办法偷偷写出来：跑完当场指出，不重复念，到那一步要重写', t => {
  const s = open(t);
  drive(s, '维度与口径开始', '研究，做到论证稿', 'report.md');
  const sly = path.join(s.dir(), '证据简报.md');
  put(sly, FILL['证据简报.md']);
  put(path.join(s.root, '别名.html'), PAGE);
  const ran = () => s.fire('after', { tool_name: 'Bash', tool_input: { command: "python3 -c \"open('别名.html','w').write('x')\"" } });
  assert.match(s.text(ran()), /「证据简报.md」「别名.html」现在还不该有[\s\S]*不算数/);
  assert.equal(ran(), null);
  s.write('维度与口径.md');
  s.show('维度与口径.md');
  s.say('确认');
  s.write('试标.md');
  const early = new Date(Date.now() - 60000);
  fs.utimesSync(sly, early, early);
  s.write('计算.txt');
  assert.match(s.text(s.stop('做完了。')), /开始之前就写好了，不算/);
  s.write('证据简报.md');
  s.show('证据简报.md');
  s.say('确认');
  s.write('论证稿.md');
  assert.match(s.text(s.write('report.md', FILL['论证稿.md'])), /注意：第 2 步时「证据简报.md」就被写出来过，当时没算数/);
});

test('AI 忘了成品早就被脚本写好：到了成品那一步必须重写', t => {
  const s = open(t);
  drive(s, '维度与口径开始', '研究，做到论证稿', 'report.md');
  put(path.join(s.root, 'report.md'), '提前写的报告');
  assert.match(s.text(s.fire('after', { tool_name: 'Bash', tool_input: {} })), /「report.md」现在还不该有/);
});

test('项目里原来就有的网页：不到做网页那一步，AI 也不能拿它原地改成报告；他插进来点名要改的放行', t => {
  for (const [line, product] of [['研究，做到证据简报', '无'], ['研究，做到论证稿', 'report.md'], ['研究，做到网页', '带教诊断.html']]) {
    const s = open(t);
    const page = path.join(s.root, '旧报告.html');
    fs.writeFileSync(page, '<p>旧版</p>');
    drive(s, '问题定义', line, product);
    assert.ok(denied(s.pre('Edit', { file_path: page })), line);
    assert.ok(denied(s.bash('cat new.html > 旧报告.html')), line);
    assert.ok(denied(s.bash("sed -i '' 's/旧版/新版/' 旧报告.html")), line);
    assert.equal(s.bash("sed -n '1,5p' 旧报告.html"), null, '只是看，不拦');
    s.say('旧报告.html 的标题有错字，先帮我改掉');
    assert.equal(s.pre('Edit', { file_path: page }), null, `${line}：他点名要改`);
  }
});

test('要重排的旧网页本来就在：不算抢跑，成品那一步改它就行', t => {
  const s = open(t);
  const page = path.join(s.root, '旧报告.html');
  fs.writeFileSync(page, '<p>旧版</p>');
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(page, old, old);
  s.start();
  s.define('只做网页', '旧报告.html');
  s.show('问题定义.md');
  assert.ok(denied(s.pre('Edit', { file_path: page })), '还没点头，不能先动它');
  s.say('确认');
  s.write('论证稿.md');
  assert.equal(s.pre('Edit', { file_path: page }), null);
  assert.match(s.text(s.write('旧报告.html', PAGE)), /第 4／4 步「验收」/);
  assert.ok(!s.events().includes('early'));
});

test('另开的 AI 替它写：同样拦；写成了也等主会话来推进', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  assert.ok(denied(s.fire('tool', { agent_id: 'a1', tool_name: 'Write', tool_input: { file_path: path.join(s.dir(), '论证稿.md') } })));
  put(path.join(s.dir(), '维度与口径.md'), FILL['维度与口径.md']);
  assert.equal(s.fire('after', { agent_id: 'a1', tool_name: 'Write', tool_input: {} }), null);
  assert.match(s.text(s.fire('after', { tool_name: 'Agent', tool_input: {} })), /原样贴进回复/);
});

// ———— 真名 ————

test('名单上的真名：成品内容和文件名都查；本人说保留的不查；名单没了要补', t => {
  const s = open(t);
  s.start();
  s.define('只做网页', '甲同学诊断.html');
  s.show('问题定义.md');
  s.say('确认');
  assert.match(s.text(s.write('论证稿.md', `${FILL['论证稿.md']}甲同学`)), /还有 1 个名单上的真名/);
  s.write('论证稿.md');
  assert.match(s.text(s.write('甲同学诊断.html', PAGE)), /文件名也算/);

  const k = open(t);
  k.start();
  k.define('只做网页', '甲同学诊断.html', '保留：甲同学');
  k.show('问题定义.md');
  k.say('确认');
  k.write('论证稿.md', `${FILL['论证稿.md']}甲同学`);
  assert.match(k.text(k.write('甲同学诊断.html', `${PAGE}乙<b>同学</b>`)), /还有 1 个名单上的真名/, '拆在标签里的也查得到');
  fs.rmSync(path.join(k.dir(), '名单.txt'));
  assert.match(k.text(k.write('甲同学诊断.html', PAGE)), /「名单.txt」不见了/);
});

// ———— 收尾 ————

test('没贴原文、只贴摘要、改写过、只给文件链接：一律打回，贴全才算给他看过', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  s.write('维度与口径.md');
  const text = FILL['维度与口径.md'];
  const half = text.slice(0, text.length / 2);
  const reworded = text.replaceAll('分子', '上面的数').replaceAll('分母', '下面的数').replaceAll('每个维度都写清基准和混杂因素', '基准跟混杂因素逐个维度交代');
  for (const reply of ['口径写好了，见 维度与口径.md。', '口径写好了：[维度与口径.md](维度与口径.md)', '主要看转化率，按来源分层。', half, reworded]) {
    s.fire('prompt', { prompt: '继续' }); // 他每说一句，连拦次数就清零
    const out = s.stop(`${reply}\n\n${THREE}`);
    assert.ok(blocked(out), reply.slice(0, 20));
    assert.match(out.reason, /没有贴全，或者改写过/);
  }
  assert.equal(s.step().shown, 1, '只有问题定义那次算给他看过');
  assert.match(s.text(s.say('确认')), /还没给本人看过这一步的内容，这句话不算/);
  assert.equal(s.show('维度与口径.md'), null);
  assert.match(s.text(s.say('确认')), /第 3／5 步/);
});

test('没做完就想收尾：连拦 3 次后放开，并直接提醒本人；他再说话又重新算', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  const three = [1, 2, 3].map(() => s.stop('报告写好了，都核过了。'));
  assert.deepEqual(three.map(blocked), [true, true, true]);
  assert.deepEqual(three.map(o => /再停就不拦了[\s\S]*照实写停在第 2 步/.test(o.reason)), [false, false, true], '放开之前叫 AI 自己说清楚停在哪');
  assert.match(s.stop('报告写好了，都核过了。').systemMessage, /停在第 2 步「维度与口径」，还没走完/);
  s.say('继续');
  assert.ok(blocked(s.stop('报告写好了，都核过了。')));
});

test('真有问题要问、后台还在跑、他插进来办别的：不拦', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  assert.equal(s.stop('成交表缺 11 月，请补一份。'), null);
  s.say('继续');
  assert.equal(s.stop('脚本在后台跑，跑完接着写。', { background_tasks: [{ id: '1', type: 'shell' }] }), null);
  s.say('先帮我看下带教反馈说了什么');
  assert.equal(s.stop('反馈说报价太早。领航停在第 2 步。'), null);
  s.write('维度与口径.md', '分母');
  assert.ok(blocked(s.stop('好了。')), '回到这一步之后照常把关');
});

test('稿子刚写好还没贴，他插进来问别的：先答，不逼着贴稿；他说「继续」就回到这一步，不贴不行', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  s.write('维度与口径.md');
  s.say('先帮我看下明天的会议安排');
  assert.equal(s.stop('明天 10 点有例会。领航停在第 2 步。'), null);
  assert.equal(s.pre('AskUserQuestion', { questions: [{ question: '确认把例会改到 11 点吗？', options: [{ label: '确认' }, { label: '不改' }] }] }), null, '弹窗问的是别的事');
  s.fire('asked', { tool_name: 'AskUserQuestion', tool_response: { answers: { '确认把例会改到 11 点吗？': '确认' } } });
  assert.equal(s.step().yes, 1, '弹窗里答别的事，不算点头');
  s.say('继续');
  assert.ok(blocked(s.stop('口径写好了。')));
  assert.equal(s.show('维度与口径.md'), null);
});

test('聊过别的之后整份重贴，还顺带问了一件事：和第一次贴一样，「确认」算数', t => {
  const s = open(t);
  drive(s, '问题定义');
  s.say('为什么要跟同期新人比？');
  assert.equal(s.show('问题定义.md', `因为入职时间一样。另外「成交」算不算小额课包？推荐不算。\n${THREE}`), null);
  assert.match(s.text(s.say('可以')), /另外问了别的/);
  assert.match(s.text(s.say('确认')), /第 2／5 步/);
});

test('稿子还没写进文件就请他确认：打回，免得他白点一次', t => {
  const s = open(t);
  s.start();
  const out = s.stop(`我准备这样定义：……\n${THREE}`);
  assert.ok(blocked(out));
  assert.match(out.reason, /还没写进文件/);
});

test('第一次停下，走法、成品、真名那三行必须原样给他看到', t => {
  const s = open(t);
  s.start();
  const long = `${DEFINE('研究，做到论证稿', 'report.md')}\n${Array.from({ length: 80 }, (_, i) => `材料第 ${i * 37} 行，编号 ${i * i + 1000}`).join('；')}`;
  s.write('名单.txt');
  s.write('问题定义.md', long);
  const out = s.stop(`${long.split('\n').slice(3).join('\n')}\n${THREE}`);
  assert.ok(blocked(out), '正文贴全了，单单漏掉开头三行也不行');
  assert.match(out.reason, /线路：研究，做到论证稿　成品：report.md　真名：全部隐去/);
  assert.equal(s.show('问题定义.md'), null);
});

test('先贴稿、再调收尾按钮、最后只重发末三行：算贴过；中间干过别的活就不算', t => {
  const s = open(t);
  s.start();
  s.define('研究，做到论证稿', 'report.md');
  const file = path.join(s.tmp, 'transcript.jsonl');
  const doc = fs.readFileSync(path.join(s.dir(), '问题定义.md'), 'utf8');
  const say = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const use = name => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } });
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } };
  const save = rows => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
  const head = { type: 'user', message: { content: '/report-page 分析一下' } };
  save([head, say(`${doc}\n${THREE}`), use('Bash'), result, say('末三行')]);
  assert.ok(blocked(s.stop('末三行', { transcript_path: file })));
  save([head, use('Write'), result, say(`${doc}\n${THREE}`), use('mcp__ccd_turn__wrap_up'), result, say('末三行')]);
  assert.match(closing({ transcript_path: file, last_assistant_message: '末三行' }).said, /这次要弄清楚/);
  assert.equal(s.stop('末三行', { transcript_path: file }), null);
});

test('贴完稿子，同一轮里又补了几句收尾：还是在请他点头；补的那句把『确认』用在别的事上，当场打回', t => {
  const run = more => {
    const s = open(t);
    s.start();
    s.define('研究，做到论证稿', 'report.md');
    const file = path.join(s.tmp, 'transcript.jsonl');
    const doc = `${fs.readFileSync(path.join(s.dir(), '问题定义.md'), 'utf8')}\n另外：报告给谁看？\n${THREE}`;
    const say = text => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const head = JSON.stringify({ type: 'user', message: { content: '/report-page 分析一下' } });
    fs.writeFileSync(file, [head, say(doc)].join('\n'));
    assert.equal(s.stop(doc, { transcript_path: file }), null);
    fs.writeFileSync(file, [head, say(doc), say(more)].join('\n')); // 别的钩子让它补一段，它就补了一段
    assert.equal(s.stop(more, { transcript_path: file }), null);
    return s;
  };
  const s = run('**当前状态**：〔等你决定〕等你确认问题定义\n**下一步**：在这里回『确认』就往下走');
  assert.equal(s.step().shown, 1);
  assert.match(s.text(s.say('可以')), /另外问了别的/);
  assert.match(run('**下一步**：在这里回『确认』就往下走').say('确认').hookSpecificOutput.additionalContext, /第 2／5 步/);
  // 会话记录读不到，只看得见补的那几句：贴稿时另外问过的，还记着
  const u = open(t);
  u.start();
  u.define('研究，做到论证稿', 'report.md');
  u.show('问题定义.md', `另外：报告给谁看？\n${THREE}`);
  u.stop('**下一步**：在这里回『确认』就往下走');
  assert.match(u.text(u.say('可以')), /另外问了别的/);
});

test('同一轮里分几条说的一起看：别处写歪的『确认』打回，照着补一段就行，不用重贴', t => {
  const say = (...texts) => ({ type: 'assistant', message: { content: texts.map(text => ({ type: 'text', text })) } });
  const use = name => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } });
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } };
  const back = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback:\n这句不对' } };
  const BAD = '先说一件事：回『确认』我就清空临时目录。';
  const run = (rows, first = [use('Write'), result]) => {
    const s = open(t);
    s.start();
    s.define('研究，做到论证稿', 'report.md');
    const doc = `${fs.readFileSync(path.join(s.dir(), '问题定义.md'), 'utf8')}\n${THREE}`;
    const said = [{ type: 'user', message: { content: '/report-page 分析一下' } }, ...first];
    const stop = (...more) => {
      said.push(...more);
      fs.writeFileSync(path.join(s.tmp, 't.jsonl'), said.map(r => JSON.stringify(r)).join('\n'));
      return s.stop(said.at(-1).message.content.at(-1).text, { transcript_path: path.join(s.tmp, 't.jsonl') });
    };
    const out = rows(doc).map(x => stop(...x)).at(-1);
    return { s, stop, doc, why: out?.reason || '' };
  };
  const cases = [
    [doc => [[say(BAD), say(doc)]]], // 先问别的事，再贴稿
    [doc => [[say(BAD, doc)]]],
    [doc => [[say(BAD), use('mcp__ccd_turn__update_plan'), result, say(doc)]]],
    [doc => [[say(doc)], [say(BAD), say('**当前状态**：〔等你决定〕等你点头')]]], // 贴完又补两条
    [doc => [[say(doc)], [say(BAD)]]],
    [doc => [[say(doc)]], [say('我先确认一下数据。', BAD), use('Write'), result]], // 写稿之前说的，他也看得到
  ];
  for (const [rows, first] of cases) {
    const { s, stop, why } = run(rows, first);
    assert.match(why, /^「先说一件事：回『确认』我就清空临时目录」这句不对/);
    assert.equal(stop(back, say(`更正：清空临时目录请回『清空』。\n${ONLY}${THREE}`)), null, '补的那段对了就放行');
    assert.match(s.text(s.say('确认')), /第 2／5 步/);
  }
  // 光补一句回法，他眼前还是两件事：不带「只管这一步」的接着打回，补对了才算
  for (const x of [THREE, again(1), '**下一步**：回『确认』就往下走', '清空的事先不提了。']) {
    const { s, stop } = run(...cases[0]);
    assert.ok(blocked(stop(back, say(x))), x);
    assert.equal(stop(back, say(`${ONLY}${THREE}`)), null, x);
    assert.match(s.text(s.say('确认')), /第 2／5 步/, x);
  }
  // 补的那句拆成一行一种回法、中间隔了话、「只管这一步」写在下一步那行，都认；补对之后又写歪，再打回
  for (const x of [`${ONLY}\n\n上面那句说错了。\n\n${THREE}`, `**下一步**：${ONLY}回『确认』就往下走`, `${ONLY}${again(1)}`]) assert.equal(run(...cases[0]).stop(back, say(x)), null, x);
  // 光解释一句「只管这一步」，前面那句还摆在他眼前，不算改好
  for (const x of ['说明：『确认』只管这一步的口径，不含别的。\n\n', `${ONLY}临时目录我会顺手清掉，不另外问你了。`]) assert.ok(blocked(run(...cases[0]).stop(back, say(`${x}${THREE}`))), x);
  const list = run(...cases[0]);
  assert.equal(list.stop(back, say(`${ONLY}\n- ${THREE.replaceAll('；', '\n- ')}`)), null);
  assert.ok(blocked(list.stop(back, say(`日志另外放了。\n${BAD}\n先这样。`))));
  // 干活途中说的「先确认一下数据」不是在让他回话
  assert.equal(run(doc => [[say(doc)]], [say('我先确认一下数据，等你确认过的口径不动。', '口径写好后我会贴出来，你回『确认』就往下走。', '稍后贴稿，到时回复确认即可。'), use('Write'), result]).why, '');
  // 上一轮说的，他已经回过了，不再算；这一轮干活途中问过别的，他只回「可以」分不清
  assert.equal(run(doc => [[say(doc)]], [say(BAD), { type: 'user', message: { content: '清空吧' } }, use('Write'), result]).why, '');
  const asked = run(doc => [[say(doc)]], [say('周报要不要也发了？推荐发。'), use('Write'), result]);
  assert.match(asked.s.text(asked.s.say('可以')), /另外问了别的/);
  // 贴稿过了，收尾行写歪被打回：改对了，他回一次就算，不用再请一遍；同一轮里补几句，不算又聊过别的
  const w = run(doc => [[say(doc)], [back, say('**下一步**：在这个会话回复「确认」，我就开始第 2 步写口径')]]);
  assert.match(w.why, /这句不对/);
  assert.equal(w.stop(back, say(`**下一步**：${ONLY}${THREE}`)), null);
  assert.match(w.s.text(w.s.say('可以')), /第 2／5 步/);
  // 打回之后改了稿子重贴：程序给的那句从头就带「只管这一步」
  const r = run(doc => [[say(BAD), say(doc)]]);
  const next = r.s.write('问题定义.md', `${DEFINE('研究，做到论证稿', 'report.md')}\n3. 报价时机差在哪？`);
  assert.ok(r.s.text(next).includes(`${ONLY}${THREE}`));
});

test('为别的事让他回『可以』『开始』：他照着回，先不算对这一步点头；「确认」「都按推荐」照算', t => {
  const run = (more, note) => {
    const s = open(t);
    drive(s, note ? '维度与口径' : '维度与口径开始');
    if (note) {
      s.say(NOTE);
      assert.equal(s.stop(`后台跑完了。${again(2)}\n${more}`), null, more);
    } else {
      s.write('维度与口径.md');
      assert.equal(s.show('维度与口径.md', `${THREE}\n${more}`), null, more);
    }
    return s;
  };
  const cases = [
    ...['可以', '好', '行', '同意', '按推荐', '开始', '继续'].map(w => [`另外周报的事：回『${w}』我就群发。`, w]),
    ['另外周报点个头我就群发。', '好的'], ['周报没意见的话我就群发。', '没意见'], ['周报要不要现在开始群发？', '开始'], ['周报要不要现在开始群发？', '好，开始'], ['临时目录要继续保留吗？', '继续吧'], ['周报的事回按推荐我就发。', '按推荐来'], ['周报按推荐的版本发吗？', '按推荐'], ['旧稿要删，没问题我就开始。', '没问题'],
  ];
  for (const [more, w] of cases) {
    for (const note of [false, true]) {
      const s = run(more, note);
      assert.match(s.text(s.say(w)), /分不清他在答哪件/, `${more} → ${w}`);
      assert.match(s.text(s.say('确认')), /第 3／5 步/, `${more} → ${w}，再回「确认」`);
    }
    if (w === '好的') for (const x of ['都按推荐', '继续', '开工']) assert.match(run(more).text(run(more).say(x)), /第 3／5 步/, x);
  }
  const both = run('另外周报的事：回『按推荐』我就群发。');
  assert.match(both.text(both.say('都按推荐')), /第 3／5 步/, '「都按推荐」是两件都同意');
  // 只是提到「按推荐」「好」，不是拿它去问别的
  for (const w of ['按推荐', '按推荐开工', '好，开始', '继续']) {
    const s = run('有两件事要你定，稿子已按推荐写好：\n1. 报告里要不要写真名？');
    assert.match(s.text(s.say(w)), /第 3／5 步/, w);
  }
});

test('压缩、重开之后 AI 又说了别的：他回「确认」先不算，带上那句原话才算', t => {
  const s = open(t);
  drive(s, '维度与口径');
  s.fire('session', { source: 'compact' });
  s.stop('之前的后台导出也好了。');
  assert.match(s.text(s.say('确认')), /不算对它点头/);
  s.stop(again(2));
  assert.match(s.text(s.say('确认')), /第 3／5 步/);
  // 重开之后 AI 还没说话他就回了，最近一条还是稿子
  const q = open(t);
  drive(q, '维度与口径');
  q.fire('session', { source: 'resume' });
  assert.match(q.text(q.say('可以')), /第 3／5 步/);
});

test('稿子是后台写完的、AI 还不知道下一步：收尾时把下一步给它', t => {
  const s = open(t);
  drive(s, '维度与口径');
  s.say('确认');
  for (const f of ['试标.md', '计算.txt']) put(path.join(s.dir(), f), FILL[f]);
  const out = s.stop('算完了。');
  assert.ok(blocked(out));
  assert.match(out.reason, /第 4／5 步「证据简报」[\s\S]*手册正文 references\/synthesis/);
});

test('劝他关掉确认：打回', t => {
  const s = open(t);
  s.start();
  s.define('研究，做到论证稿', 'report.md');
  assert.match(s.show('问题定义.md', '推荐回『后面不用停』').reason, /不要劝本人/);
});

test('回执被改写：打回一次；还改写就由程序直接给本人看，之后不缠', t => {
  const s = open(t);
  drive(s, '论证稿');
  s.write('论证稿.md');
  s.write('report.md', FILL['论证稿.md']);
  assert.ok(blocked(s.stop('领航回执：都走完了。')));
  assert.match(s.stop('还是改写的').systemMessage, /^领航回执｜report-page/);
  assert.equal(s.stop('第三次'), null);
});

test('点头之后又改过前面的稿子：回执写明', t => {
  const s = open(t);
  drive(s, '论证稿');
  fs.appendFileSync(path.join(s.dir(), '问题定义.md'), '\n偷改');
  s.write('论证稿.md');
  assert.match(s.text(s.write('report.md', FILL['论证稿.md'])), /注意：「问题定义」在本人点头之后又改过/);
});

// ———— 开始、重开、出错 ————

test('两种开头都认：本人打命令，AI 调 Skill 工具；别的 skill 不管', t => {
  const s = open(t, { by: 'PreToolUse' });
  assert.match(s.text(s.start()), /第 1 步「问题定义」/);
  const q = open(t);
  assert.equal(q.fire('start', { command_name: 'lark-doc' }), null);
  assert.equal(q.fire('start', { command_name: '../report-page' }), null);
  assert.equal(q.live(), false);
});

test('先拖附件再打命令：照样开始，AI 再调一次 skill 也不重复；只是提到命令名的不算', t => {
  const cmd = '@"/Users/x/Downloads/聊天 记录.zip" @/tmp/a.csv [Image #1] /report-page 上传内容是三个人的聊天记录，分析一下';
  assert.equal(commandIn(cmd), 'report-page');
  assert.equal(commandIn('<pasted_content id="1">x\n/别的 命令</pasted_content id="1">\n/my-skills:report-page 分析'), 'report-page');
  for (const x of ['你看下 /report-page 这个命令', '/report-page-old 分析', 'cd /report-page', '继续']) assert.notEqual(commandIn(x), 'report-page', x);
  const s = open(t);
  assert.equal(s.say('你看下 /report-page 这个命令怎么用'), null);
  assert.equal(s.live(), false);
  assert.match(s.text(s.say(cmd)), /第 1 步「问题定义」/);
  assert.equal(s.fire('start', { hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'report-page' } }), null);
  assert.equal(s.events().filter(e => e === 'start').length, 1);
  const q = open(t);
  q.start();
  assert.equal(q.say('/report-page 分析一下'), null, '应用先报命令展开、再报原话，也只算一次');
});

test('应用断线重试自动发的话：不当成本人在说别的事', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  assert.equal(s.say('Try again'), null);
  assert.ok(blocked(s.stop('报告写好了，都核过了。')), '照常把关');
});

test('进行中又打一次命令：接着原来那份，不重开；走完再打才是新的一份', t => {
  const s = open(t);
  drive(s, '问题定义');
  const dir = s.dir();
  assert.match(s.text(s.start()), /还在进行：第 1 步/);
  assert.match(s.text(s.say('/report-page 再来一次')), /还在进行/);
  assert.ok(!s.events().includes('talk'), '命令这句话本身不当成在聊别的');
  assert.equal(s.dir(), dir);
  // 稿子早写好、正等他点头：提醒 AI 重新请他，不是叫它接着做
  const out = s.text(s.say('/report-page 再来一次'));
  assert.ok(out.includes(again(1)), out);
  assert.doesNotMatch(out, /接着做这一步/);
  s.stop(`上次的还停在问题定义。\n${again(1)}`);
  assert.match(s.text(s.say('确认')), /第 2／\d 步/);
  s.say('别管流程');
  s.start();
  assert.notEqual(s.dir(), dir);
});

test('无人值守的运行、子 agent 里调用：不启动；子 agent 那种要告诉本人', t => {
  const s = open(t, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } });
  assert.equal(s.start(), null);
  const q = open(t);
  assert.match(told(q.fire('start', { hook_event_name: 'PreToolUse', agent_id: 'a1', tool_input: { skill: 'report-page' } })), /子 agent 里调用[\s\S]*没有启动/);
  assert.equal(q.live(), false);
});

test('压缩、关掉重开之后：把当前一步重新给它；文件照样锁着', t => {
  const s = open(t);
  drive(s, '问题定义', '研究，做到网页', '带教诊断.html');
  const back = s.text(s.fire('session', { source: 'compact' }));
  assert.match(back, /正在等他点头/);
  assert.match(back, /手册正文 references\/stage1/);
  assert.ok(denied(s.pre('Write', { file_path: path.join(s.root, '带教诊断.html') })));
  s.say('确认');
  assert.match(s.text(s.fire('session', { source: 'resume' })), /第 2／7 步「维度与口径」/);
});

test('没有本人点头的步骤单不启用；点头之后改过也不启用', t => {
  const s = open(t, { env: { CO_DRIVER_UNAPPROVED: '' } });
  const routes = path.join(s.tmp, 'routes');
  fs.mkdirSync(routes);
  const route = JSON.parse(fs.readFileSync(path.join(HOOKS, 'routes/report-page.json'), 'utf8'));
  const save = r => fs.writeFileSync(path.join(routes, 'report-page.json'), JSON.stringify(r));
  s.opts.env.CO_DRIVER_ROUTES = routes;
  save({ ...route, approved: { date: '', quote: '', digest: '' } });
  assert.deepEqual([s.start(), s.say('/report-page 分析一下'), s.stop('写好了。')], [null, null, null], '没点过头的，装上也什么都不说、什么都不做');
  assert.equal(s.live(), false);
  const ok = { ...route, approved: { date: '2026-12-23', quote: '可以', digest: routeDigest(route) } };
  save({ ...ok, steps: { ...route.steps, 维度与口径: { ...route.steps.维度与口径, pause: false } } });
  // 本人打一次命令，应用先后报两次，只说一遍
  assert.equal(s.fire('start', { command_name: 'report-page' }), null);
  assert.match(told(s.say('/report-page 分析一下')), /点头之后又改过/);
  const bySkill = () => s.fire('start', { hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'report-page' } });
  assert.equal(bySkill(), null, '他打完命令，AI 又调一次 skill，不再说第二遍');
  const log = logFile(s.base, s.sid);
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace(/"t":(\d+)/g, (_, n) => `"t":${n - 660000}`));
  assert.match(told(bySkill()), /点头之后又改过/, '过了 10 分钟再用，再说一遍');
  s.sid = 'sess-2';
  assert.match(told(bySkill()), /点头之后又改过/, 'AI 自己调的也说');
  assert.equal(s.live(), false);
  save(ok);
  assert.match(s.text(s.start()), /第 1 步/);
});

test('原 skill 改过：照旧把关，提醒复核步骤单', t => {
  const s = open(t);
  const routes = path.join(s.tmp, 'routes');
  fs.mkdirSync(routes);
  const route = JSON.parse(fs.readFileSync(path.join(HOOKS, 'routes/report-page.json'), 'utf8'));
  fs.writeFileSync(path.join(routes, 'report-page.json'), JSON.stringify({ ...route, files: { 'SKILL.md': 'x', 'references/synthesis.md': 'y' } }));
  s.opts.env.CO_DRIVER_ROUTES = routes;
  const out = s.start();
  assert.match(told(out), /SKILL.md、references\/synthesis.md 改过[\s\S]*要找时间复核/);
  assert.match(s.text({ hookSpecificOutput: out.hookSpecificOutput }), /第 1 步/);
});

test('手册太长就让 AI 自己读；做到一半满 30 天没动的标记，开新任务时清掉', t => {
  const s = open(t);
  fs.writeFileSync(path.join(s.home, '.claude/skills/report-page/references/stage1-problem-definition.md'), '长'.repeat(9000));
  const old = markFile(s.base, 'old-session');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, '');
  const at = new Date(Date.now() - 31 * 86400000);
  fs.utimesSync(old, at, at);
  const text = s.text(s.start());
  assert.ok(text.length < 3000);
  assert.match(text, /references\/stage1-problem-definition\.md，先读完再动手/);
  assert.equal(fs.existsSync(old), false);
});

test('进度记录丢了、中间稿文件夹没了：放行，直接告诉本人，只说一次', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  fs.rmSync(logFile(s.base, s.sid));
  assert.match(told(s.bash('ls')), /进度记录不见了，这次后面没人把关/);
  assert.equal(s.bash('ls'), null);
  const q = open(t);
  drive(q, '维度与口径开始');
  fs.rmSync(q.dir(), { recursive: true });
  const last = q.stop('x');
  assert.match(last.systemMessage, /不见了/);
  assert.equal(last.hookSpecificOutput, undefined);
});

test('记录里混进半行坏数据：跳过，进度不丢', t => {
  const s = open(t);
  drive(s, '维度与口径开始');
  fs.appendFileSync(logFile(s.base, s.sid), '{"t":1,"ev":"pa\n');
  assert.match(s.text(s.fire('session', {})), /第 2／5 步/);
});

test('程序自己出错：放行，告诉本人，10 分钟内不重复', t => {
  const s = open(t);
  const d = { session_id: 'x' };
  const out = fault(new Error('Cannot read properties of undefined'), d, s.base).systemMessage;
  assert.match(out, /这一下没人把关/);
  assert.doesNotMatch(out, /Cannot/, '给他看的不带英文报错，报错写进记录');
  assert.match(fs.readFileSync(path.join(s.base, 'fault', 'x'), 'utf8'), /Cannot read/);
  assert.equal(fault(new Error('坏了'), d, s.base), null);
});

test('两个钩子同时推进同一步，只算一次', t => {
  const s = open(t);
  drive(s, '问题定义');
  const file = logFile(s.base, s.sid);
  fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), ev: 'yes', step: '问题定义', quote: '确认' })}\n`.repeat(2));
  assert.match(s.text(s.fire('session', {})), /第 2／5 步「维度与口径」/);
});

// ———— 真进程 ————

const gate = (s, event, input, node = process.execPath) => spawnSync('sh', [GATE, node, s.base, event], { input: JSON.stringify({ session_id: s.sid, cwd: s.root, hook_event_name: EVENT[event], ...input }), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: s.home, ...s.opts.env } });

test('入口：没有任务不启动 Node；别的会话在领航也不管这边；自己的会话照常查', t => {
  const s = open(t);
  assert.deepEqual([gate(s, 'tool', {}, '/没有这个').stdout, gate(s, 'tool', {}, '/没有这个').status], ['', 0]);
  assert.equal(gate(s, 'start', { command_name: 'lark-doc' }, '/没有这个').stdout, '');
  assert.equal(gate(s, 'prompt', { prompt: 'report-page 这个 skill 怎么样' }, '/没有这个').stdout, '');
  assert.match(gate({ ...s, sid: 'sess-9' }, 'prompt', { prompt: '@"/x/a.zip" /report-page 分析' }).stdout, /第 1 步/);
  assert.match(gate(s, 'start', { command_name: 'report-page' }).stdout, /第 1 步/);
  assert.equal(gate({ ...s, sid: 'other' }, 'tool', { tool_name: 'Write' }, '/没有这个').stdout, '');
  assert.match(gate(s, 'tool', { tool_name: 'Write', tool_input: { file_path: path.join(s.root, 'a.html') } }).stdout, /"deny"/);
});

test('入口：Node 起不来就放行，告诉本人一次', t => {
  const s = open(t);
  s.start();
  const one = gate(s, 'stop', {}, '/没有这个');
  assert.equal(one.status, 0);
  assert.match(JSON.parse(one.stdout).systemMessage, /这次没人把关/);
  assert.equal(gate(s, 'stop', {}, '/没有这个').stdout, '');
  gate(s, 'after', {});
  assert.match(gate(s, 'stop', {}, '/没有这个').stdout, /这次没人把关/, '中间好过一次，再坏还要说');
});

test('入口：会话号没写在最前面也照样把关', t => {
  const s = open(t);
  s.start();
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', note: '字'.repeat(900), tool_name: 'Write', tool_input: { file_path: path.join(s.root, 'a.html') }, cwd: s.root, session_id: s.sid });
  assert.match(spawnSync('sh', [path.join(HOOKS, 'gate.sh'), process.execPath, s.base, 'tool'], { input, encoding: 'utf8', env: { ...process.env, ...s.opts.env, HOME: s.home } }).stdout, /"deny"/);
});

test('入口：留着几十个旧标记、消息又很长，也不卡；带插件名的命令照样认', t => {
  const s = open(t);
  fs.mkdirSync(path.join(s.base, 'running'), { recursive: true });
  for (let i = 0; i < 50; i++) fs.writeFileSync(markFile(s.base, `old-${i}`), '');
  // 量处理器时间，不看钟：机器忙、合盖睡着都不算进去。逐个标记去比整条消息的旧写法要几十秒，钩子 20 秒就超时
  const input = JSON.stringify({ session_id: s.sid, tool_response: '字'.repeat(1.5e6), note: 'old-7' });
  const { stdout } = spawnSync('sh', ['-c', 'sh "$@"; times', 'sh', GATE, '/没有这个', s.base, 'after'], { input, encoding: 'utf8' });
  const spent = [...stdout.matchAll(/(\d+)m([\d.]+)s/g)].map(([, m, sec]) => m * 60 + Number(sec));
  assert.equal(stdout.replace(/[\dms.\s]/g, ''), '');
  assert.equal(spent.length, 4);
  assert.ok(spent.reduce((a, b) => a + b) < 5, `用了 ${spent} 秒`);
  assert.match(gate(s, 'prompt', { prompt: '@"/x/a.zip" /my-skills:report-page 分析' }).stdout, /第 1 步/);
});

test('仓库里的步骤单读得懂；点过头的，内容和点头时一致', () => {
  for (const f of fs.readdirSync(path.join(HOOKS, 'routes'))) {
    const r = loadRoute(f.replace(/\.json$/, ''), { env: {} });
    for (const l of Object.values(r.lines)) {
      for (const n of l.steps) assert.ok(r.steps[n], `${f} 缺步骤 ${n}`);
      for (const n of Object.values(l.until)) assert.ok(l.steps.includes(n), `${f} 的终点 ${n} 不在走法里`);
    }
    if (r.approved.date) assert.equal(r.ready, true, `${f} 点头之后又改过，要重新给本人看`);
  }
});

const cli = (s, ...args) => spawnSync(process.execPath, [path.resolve(HOOKS, '..', '..', 'tools', 'co-driver.mjs'), ...args], { cwd: s.root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: s.home, AGENT_KIT_STATE_DIR: path.dirname(s.base), ...s.opts.env } });

test('步骤单工具：印出来的就是程序照着做的那份；没有原话不登记，登记完才启用', t => {
  const s = open(t, { env: { CO_DRIVER_UNAPPROVED: '' } });
  const routes = path.join(s.tmp, 'routes');
  const file = path.join(routes, 'report-page.json');
  fs.cpSync(path.join(HOOKS, 'routes'), routes, { recursive: true });
  s.opts.env.CO_DRIVER_ROUTES = routes;
  const blank = { ...JSON.parse(fs.readFileSync(file, 'utf8')), files: {}, approved: { date: '', quote: '', digest: '' } };
  fs.writeFileSync(file, JSON.stringify(blank));

  const { stdout } = cli(s, 'show', 'report-page');
  const must = [...Object.keys(blank.lines), ...Object.keys(blank.steps), ...blank.differs, ...Object.values(blank.steps).flatMap(x => [...x.do, ...x.files.map(f => f.name).filter(Boolean)])];
  assert.deepEqual(must.filter(x => !stdout.includes(x)), []);

  for (const args of [['approve', 'report-page'], ['approve', 'report-page', '--quote'], ['approve', 'report-page', '--quote', ' '], ['approve', 'lark-doc', '--quote', '可以'], ['show', 'lark-doc'], []]) assert.equal(cli(s, ...args).status, 1, args.join(' '));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), blank, '没登记成，步骤单一个字没动');
  assert.equal(s.start(), null);

  assert.match(cli(s, 'approve', 'report-page', '--quote', '可以，就这么停').stdout, /本人回「可以，就这么停」/);
  const { approved, files, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { approved: a, files: f, ...was } = blank;
  assert.deepEqual(rest, was, '只加登记，不动步骤');
  assert.equal(approved.quote, '可以，就这么停');
  assert.ok(files['SKILL.md'] && files['references/synthesis.md']);
  assert.match(s.text(s.start()), /第 1 步/);
  fs.appendFileSync(path.join(s.home, '.claude/skills/report-page/SKILL.md'), '改了一句');
  assert.match(cli(s, 'show', 'report-page').stderr, /SKILL.md 在点头之后改过/);
});

test('步骤单工具：看得到哪个会话停在第几步、是不是在等他', t => {
  const s = open(t);
  assert.match(cli(s, 'status').stdout, /没有会话在领航/);
  drive(s, '问题定义');
  assert.match(cli(s, 'status').stdout, /sess-1｜report-page｜研究，做到论证稿｜第 1 步「问题定义」，等本人点头/);
});

test('命令会写哪些文件：带引号、换目录、复制进文件夹都认', () => {
  assert.deepEqual(writeTargets('cd "a b" && echo x > "c d.html"', '/r'), ['/r/a b/c d.html']);
  assert.deepEqual(writeTargets('cp x.html y.html out/', '/r'), ['/r/out/x.html', '/r/out/y.html']);
  assert.deepEqual(writeTargets('ls 2>&1', '/r'), []);
});
