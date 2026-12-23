#!/usr/bin/env node
// 领航员的钩子（agent-kit#315）：登记过步骤单的 skill，AI 不能悄悄跳步，该停给本人看的地方必须停。
// 由 gate.sh 调用：node gate.mjs <进度目录> <事件>，标准输入是 Claude Code 给钩子的 JSON。
//
// AI 不用学任何命令，只管写文件和回复；程序看文件、看回复、直接读本人的回话：
//   start   调用 skill（本人打命令，或 AI 调 Skill 工具）：建中间稿文件夹，把第 1 步和手册给 AI
//   prompt  本人发消息：整句就是「确认」这类词才算点头，往下走一步；其余照常办，这一步继续等。
//           后台报信、别的会话来话时，提醒 AI 带上重新请他点头的那句原话
//           他先拖附件再打命令时，应用不当命令展开，也在这里认出来开始
//   tool    写文件、跑命令之前：后面步骤的文件和成品写不进去
//   after   写完、跑完之后：当前一步齐了就给下一步；后面的文件提前冒出来就记下、不算数
//   asked   应用内问答框答完：里面选了「确认」也算点头
//   stop    收尾：要点头的内容得原样贴给本人看；没做完不让收尾，连拦 3 次就放开并直接提醒本人
//   session 压缩、重开之后：把当前一步重新给 AI
// 程序自己出错、进度丢了，都放行，并直接告诉本人这次没人把关。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, readStdin } from '../lib/common.mjs';
import {
  alsoAnswers, append, askAgain, asksConfirm, asksOwner, checkStep, claimsConfirm, clock, closing, commandIn, confirms, coverage, drift, earlyFiles, extraQuestions, filesOf, finalProblems, findSkill, fold, hasReceipt, HERE, isLast,
  lineName, loadRoute, lockedWhy, markFile, missingLines, ONLY, places, plain, pushesSkip, readLog, readReply, readText, receipt, sentTooEarly, SHOWN_AT, speaker,
  stepName, takenAs, typedIsOwner, WAYS, webLocked, writeTargets,
} from './core.mjs';

const MAX_BLOCKS = 3;
const MANUAL_MAX = 8000; // 钩子一次最多给 AI 一万字符，手册太长就让它自己读
const PASTE = '先用两三句说清这一步定了什么、最该看哪一处，再把文件内容原样贴进回复。不改写、不缩写，直接贴，不放进代码框。';
// 请他点头的那句话，AI 照抄：贴稿那条写三种回法，之后再请他写领航停在哪
const nodLine = (st, first) => `${st.blocks ? ONLY : ''}${first ? WAYS : askAgain(st)}`;
const OWN_WORD = '这条里别处不要再提『确认』两个字；别的事要他回话，让他回那件事自己的词，比如『发周报』。';
// 收尾规矩里有「下一步」这一行的，写在那里就够了；结尾再单写一遍，他要把同一句看两次
const onlyOnce = (line, others) => `把这句原样写进收尾的「下一步」，整条回复里只写这一遍，${others}：${line}没有「下一步」这一行的，单独写在结尾。`;
const threeWays = st => `${onlyOnce(nodLine(st, true), '这一行不写别的事')}${OWN_WORD}真有要他选的事，稿子里先按你推荐的写好，再在结尾列出来问，这样他回『确认』或『都按推荐』就不用再改；没有就不问。请他点头只写这一行，别自己再加『没问题就往下走』这类话；跟这一步无关的事，这条先不提，等他点头以后再说。不要推荐『后面不用停』和『别管流程』。`;
const sayAgain = st => `${onlyOnce(nodLine(st), '同一行还有别的事就写在它前面')}${OWN_WORD}也不用跟他解释。`;
const notOurs = (s, st, first) => `「${quote(s, 60)}」这句不对：请他点头的这条里，『确认』两个字只能出现在程序给的那句话里。该改的先改进稿子，再整份重贴；拿不准的，稿子按你推荐的写好，在结尾列出来问；稿子没动就补发一小段，不用重贴。${OWN_WORD}结尾原样写：${nodLine(st, first)}`;
const askBox = st => `第 ${st.i + 1} 步「${stepName(st)}」可以往下走吗`;
const quote = (s, n = 40) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\s+/g, ' ');

// 直接提醒本人。桌面应用里 systemMessage 显不显示还没验过，所以能给 AI 带话的时机，让它再转告一遍（收尾时带不了话）
const relay = text => `把这句原样告诉本人：${text}`;
const tell = (d, text) => ({
  systemMessage: text,
  ...(d?.hook_event_name && d.hook_event_name !== 'Stop' && { hookSpecificOutput: { hookEventName: d.hook_event_name, additionalContext: relay(text) } }),
});

function session(event, d, { base, env, home }) {
  const sid = d.session_id;
  const c = {
    event, d, base, env, home, sid,
    log: e => append(base, sid, e),
    state: () => fold(readLog(base, sid)),
    say: text => (text ? { hookSpecificOutput: { hookEventName: d.hook_event_name, additionalContext: text } } : null),
    unmark: () => fs.rmSync(markFile(base, sid), { force: true }),
  };
  c.block = reason => {
    const st = c.state();
    if (st.blocks >= MAX_BLOCKS) return { systemMessage: `领航提醒：${st.skill} 停在第 ${st.i + 1} 步「${stepName(st)}」，还没走完。回『继续』让它接着做。` };
    c.log({ ev: 'block', why: reason.slice(0, 80) });
    const last = st.blocks === MAX_BLOCKS - 1 ? `\n这是第 ${MAX_BLOCKS} 次，再停就不拦了。做不下去的，在答复里照实写停在第 ${st.i + 1} 步「${stepName(st)}」、卡在哪。` : '';
    return { decision: 'block', reason: reason + last };
  };
  return c;
}

// 当前这一步讲给 AI 听
function brief(c, st) {
  const step = c.route.steps[stepName(st)];
  const total = st.label ? `／${st.steps.length}` : '';
  const last = isLast(st);
  const out = [`领航：${st.skill} 第 ${st.i + 1}${total} 步「${stepName(st)}」。`, ...step.do, `写到：${filesOf(st, c.route).map(f => f.path).join('　')}`];
  if (st.i === 0) out.push('选「单子外」的，贴稿时要写明：点头之后领航就结束，后面没人把关。');
  if (step.pause && last) out.push(`这是最后一步，写好就交给本人。${PASTE}`);
  else if (step.pause && !st.nostop) out.push(`这一步要本人点头，写好就给他看，然后结束本轮。${PASTE}${threeWays(st)}`);
  else out.push('这一步不用停，文件齐了程序会给你下一步。');
  if (!last) out.push('后面步骤的文件和成品现在写不进去，提前写了也不算数。');
  const manual = step.manual && st.skillDir ? readText(path.join(st.skillDir, step.manual)) : null;
  if (manual && manual.length <= MANUAL_MAX) out.push(`\n这一步的手册（${step.manual}）全文：\n${manual.trim()}`);
  else if (step.manual) out.push(`这一步的手册：${st.skillDir ? path.join(st.skillDir, step.manual) : step.manual}，先读完再动手。`);
  return out.join('\n');
}

const finishText = st => `全部走完。交付时把下面的回执原样贴在答复里，不要改写：\n${receipt(st)}`;

// 当前一步的文件齐了就往下推，连着几步都齐就一直推。要给本人看的停在原地（show）
function progress(c) {
  let moved = false;
  for (;;) {
    const st = c.state();
    if (st.end) return { st, moved };
    const check = checkStep(st, c.route);
    const p = check.plan;
    const key = x => JSON.stringify([x.label, x.open, x.steps, x.product, x.keep]);
    if (p && !p.problems.length && key(p) !== key(st)) {
      const { problems, ...plan } = p;
      c.log({ ev: 'plan', ...plan });
      continue;
    }
    if (!check.ok) return { st, check, moved };
    if (c.route.steps[stepName(st)].pause && (!st.nostop || isLast(st))) return { st, check, moved, show: true };
    c.log({ ev: 'pass', step: stepName(st), files: filesOf(st, c.route).map(f => path.basename(f.path)) });
    if (isLast(st)) c.log({ ev: 'end', how: 'finished' });
    moved = true;
  }
}

function noteEarly(c) {
  const st = c.state();
  if (st.end) return '';
  const files = earlyFiles(st, c.route);
  if (!files.length) return '';
  c.log({ ev: 'early', files });
  return `${files.map(f => `「${path.basename(f)}」`).join('')}现在还不该有：才第 ${st.i + 1} 步「${stepName(st)}」，提前写的不算数，已经记进回执，到那一步要重写。先把当前这一步做完。`;
}

// ———— 各个时机 ————

function start(c) {
  const { d, env, home } = c;
  const name = c.name || String(d.command_name || d.tool_input?.skill || '').split(':').pop();
  const route = loadRoute(name, { env });
  // 无人值守的运行没人能点头，不管；测试和试跑用 CO_DRIVER_HEADLESS=1 打开
  if (!route || (env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli' && env.CO_DRIVER_HEADLESS !== '1')) return null;
  const now = new Date();
  const live = c.state();
  if (live && !live.end && fs.existsSync(markFile(c.base, c.sid))) {
    // 本人打一次命令，应用可能先后报两次（展开命令、AI 再调一次工具），刚开始的不重复说
    const events = readLog(c.base, c.sid);
    if (d.agent_id || events.slice(events.findLastIndex(e => e.ev === 'start') + 1).every(e => e.ev === 'prompt')) return null;
    return c.say(`${live.skill} 的领航还在进行：第 ${live.i + 1} 步「${stepName(live)}」，${live.shown ? `稿子给他看过，正等他点头。${sayAgain(live)}` : '接着做这一步。'}本人想另起一份，先请他回『别管流程』关掉这份，再重新打命令。`);
  }
  if (!route.approved.date && !route.ready) return null; // 没点过头的，装上也什么都不做
  if (!route.ready) {
    // 他打一次命令，应用先后报「展开命令」和「发消息」，AI 可能再调一次工具：只在发消息那次说，10 分钟内不重复
    if (d.hook_event_name === 'UserPromptExpansion' || readLog(c.base, c.sid).some(e => e.ev === 'stale' && now - e.t < 600000)) return null;
    c.log({ ev: 'stale', skill: name });
    return tell(d, `${name} 的领航步骤单在本人点头之后又改过，这次没有启用。`);
  }
  if (d.agent_id) return tell(d, `${name} 是在子 agent 里调用的，没法停下来给本人看，领航没有启动。`);

  const root = env.CLAUDE_PROJECT_DIR || d.cwd;
  const stamp = clock(now).replace(/\D/g, '');
  let dir = path.join(root, `领航稿-${name}-${stamp.slice(0, 4)}-${stamp.slice(4)}`);
  if (fs.existsSync(dir)) dir += `-${String(now.getSeconds()).padStart(2, '0')}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), '*\n'); // 中间稿可能有内部内容，不让它跟着提交出去
  const skillDir = findSkill(name, root, home);
  c.route = route;
  c.log({ ev: 'start', skill: name, root, dir, skillDir, by: d.hook_event_name });
  const { running } = places(c.base);
  fs.mkdirSync(running, { recursive: true });
  // 做到一半就没再打开过的会话，标记满 30 天清掉；记录留着
  for (const f of fs.readdirSync(running)) if (now - fs.statSync(path.join(running, f)).mtimeMs > 30 * 86400000) fs.rmSync(path.join(running, f), { force: true });
  fs.writeFileSync(markFile(c.base, c.sid), '');
  const changed = drift(route, skillDir);
  const old = changed.length ? `领航提醒：${name} 的步骤单是按 ${route.version} 写的，之后 ${changed.join('、')} 改过。这次照旧把关，步骤单要找时间复核。` : '';
  return {
    ...c.say([
      `${name} 配了领航步骤单，已经开始。一次只做当前一步；要本人点头的步骤，本人的回话由程序直接读，你不能替他确认，他下单时写得再细也不算点头。`,
      '本人说的是别的事，照常办，办完提一句领航停在哪一步。缺材料或有歧义，先停下来问清楚，不自己定。',
      ...(old ? [relay(old)] : []),
      '',
      brief(c, c.state()),
    ].join('\n')),
    ...(old && { systemMessage: old }),
  };
}

function confirm(c, text, reply) {
  const st = c.state();
  const nostop = reply.kind === 'nostop';
  c.log({ ev: 'yes', step: stepName(st), quote: quote(text), nostop });
  // 「可以」「直接做完」没写明答的是哪件；「继续」「开始」本来说得清，那条里还说了别的事就难讲
  const unsure = nostop ? !/后面/.test(text) : !reply.clear || (reply.go && st.multi);
  const first = out => {
    if (!unsure) return out;
    const note = takenAs(st, quote(text), nostop);
    out.hookSpecificOutput.additionalContext = `${relay(note)}先说这句，再动手。\n${out.hookSpecificOutput.additionalContext}`;
    return { ...out, systemMessage: [note, out.systemMessage].filter(Boolean).join('\n') };
  };
  if (st.open) {
    c.log({ ev: 'end', how: 'unguarded' });
    c.unmark();
    return first({ ...c.say('本人已点头。这种做法不在步骤单上，后面照 skill 原文做，领航到此为止。'), systemMessage: `领航提醒：这次的做法不在 ${st.skill} 的步骤单上，后面没人把关。` });
  }
  const p = progress(c);
  return first(c.say(`本人已点头${nostop ? '，后面不用停，一路做完，中间稿一份不能少' : ''}。\n${p.st.end ? finishText(p.st) : brief(c, p.st)}`));
}

function turnOff(c, text) {
  c.log({ ev: 'end', how: 'off', quote: quote(text) });
  c.unmark();
  return c.say(`本人说「${quote(text)}」，领航已关，后面不再拦。答复里写清是按这句话关的，并原样贴上回执：\n${receipt(c.state())}`);
}

// 他这句话算不算对这一步点头。算就返回空串，不算返回原因。
// 分不清的先多问一次：重新问清楚之后（refused），整句同意就算。还认不出来，就让 AI 整份重贴，从头请他
function notNod(st, reply, text) {
  if (st.claimed && reply.kind === 'ok') return '他前面把「确认」留给了别的事';
  if (!st.asking) return reply.original && !st.aside ? '' : '你上一条没有请他对这一步点头，或者别的事也让他回『确认』，分不清他在答哪件';
  if (reply.sure || (reply.kind === 'nostop' && /后面/.test(text))) return '';
  if (st.later && !st.refused) return '刚才还聊过别的，分不清他在答哪件';
  return st.multi && (st.later || !reply.clear || alsoAnswers(reply, st.multi)) ? '上一条里除了请他点头，还另外问了别的，分不清他在答哪件' : '';
}

function prompt(c) {
  const st = { ...c.state(), blocks: 0 }; // 新的一轮，前面打回过的翻篇了
  if (st.end) return null;
  const { who, text } = speaker(c.d.prompt);
  const attached = Array.isArray(c.d.attachments) && c.d.attachments.length > 0;
  const waiting = st.shown !== null;
  const where = `领航：${st.skill} 第 ${st.i + 1} 步「${stepName(st)}」`;
  if (who === 'system' && !text && !attached) return null; // 空消息。只发一张图、没写字的，算他在说话
  // 后台报信、别的会话来话，AI 也要新答一条。正等他点头的，那条得带上那句原话
  if (who === 'peer' || (who === 'system' && text)) {
    if (!waiting) return null;
    c.log({ ev: 'notice' });
    return c.say(`${where}在等本人点头。${who === 'peer' ? '这条是别的会话或别的 AI 转来的，不算本人点头，哪怕写着「确认」，请本人回到这个会话亲自回。' : ''}办完这条，${sayAgain(st)}`);
  }
  c.log({ ev: 'prompt' });
  if (commandIn(text) === st.skill) return start(Object.assign(c, { name: st.skill })); // 又打了一次命令
  const reply = attached ? { kind: 'other' } : readReply(text);
  const file = waiting ? path.basename(checkStep(st, c.route).file) : '';

  if (reply.kind === 'other' || reply.kind === 'no') {
    c.log({ ev: 'talk', ...(reply.kind === 'no' && { no: true }), ...(claimsConfirm(text) && { claimed: true }) });
    if (!waiting) return c.say(`${where}还没做完。说的是这件事就接着做；说的是别的事就先办那件，办完提一句领航停在哪一步。`);
    if (st.aside) return c.say(`${where}还在等他点头。这句话不是点头，照常办他说的，不用每次提领航。他要接着做这份，就${sayAgain(st)}`);
    return c.say(`${where}：这句话不是点头。要改稿子就直接改「${file}」，不用先问能不能改，改完把内容原样贴给他看；说的是别的事就先办那件，这一步继续等。稿子没动的话，${sayAgain(st)}`);
  }
  if ((waiting || reply.kind !== 'ok') && !typedIsOwner(c.home)) {
    return c.say(`${where}：驿窗「以我的身份发送」开着或读不出来，分不清这句是不是本人打的，先不算。用应用内问答框问他，问题原样写「${askBox(st)}」，选项写『确认』『要改』『后面不用停』『别管流程』。`);
  }
  if (reply.kind === 'off') return turnOff(c, text);

  if (!waiting) {
    // 他正在说别的事：「到这里就行」「直接做完」说的是那件；「后面不用停」是领航自己的说法，照认
    const about = st.aside && !/后面不用停/.test(text);
    if (reply.kind === 'enough' && !about) return turnOff(c, text);
    if (reply.kind === 'nostop' && !about) {
      if (!st.seen) return c.say(`${where}。本人说了不用停，但他还没看过任何内容。这一步照样停一次给他看，看过之后他再这么说，就一路做完。\n${brief(c, st)}`);
      c.log({ ev: 'nostop', quote: quote(text) });
      return c.say(`本人说后面不用停。中间稿一份不能少，照样一步一步做。\n${brief(c, c.state())}`);
    }
    if (st.aside && st.asking && reply.clear) c.log({ ev: 'back' }); // AI 刚提过领航停在哪，他说「继续」就是催这份活
    return c.say(`${where}还没做完，也还没给本人看过这一步的内容，这句话不算对它点头。说的是这件事就接着做；说的是别的事就先办那件，办完提一句领航停在哪一步。`);
  }
  const why = notNod(st, reply, text) || (sentTooEarly(st, c.d.transcript_path, text) ? '这句是在稿子贴出来之前发的，他那时还没看到' : '');
  if (why) c.log({ ev: 'refused' });
  if (why) return c.say(`${where}：${why}，「${quote(text)}」不算对它点头。先照这句话办。${st.refused
    ? `他回了不止一次都没认出来，别再让他猜：把「${file}」整份重贴一遍，这条里不问别的事。${PASTE}${threeWays(st)}`
    : `稿子要跟着改就改完重新贴给他看；不用改就${sayAgain(st)}`}`);
  if (reply.kind === 'enough') return turnOff(c, text);
  const check = checkStep(st, c.route);
  if (!check.ok || check.digest !== st.shown.digest) return c.say(`${where}：本人点头了，但「${file}」在给他看过之后又改过，不算。把现在的内容原样贴给他，再请他回一次。`);
  return confirm(c, text, reply);
}

// 问答框里点的头：问题要写明是哪一步、能不能往下走，免得把答别的事的「确认」算进来
function asked(c) {
  const st = c.state();
  if (st.end || c.d.agent_id) return null;
  const r = c.d.tool_response ?? c.d.tool_result ?? {};
  const all = Object.entries((typeof r === 'string' ? parseJson(r) : r)?.answers || {});
  const mine = all.filter(([q, a]) => typeof a === 'string' && plain(q).includes(plain(askBox(st)))).map(([, a]) => a.replace(/\s*[（(](?:推荐|Recommended)[）)]\s*$/i, ''));
  const pick = mine.map(a => ({ a, r: readReply(a) })).find(x => ['off', 'nostop'].includes(x.r.kind) || x.r.sure);
  if (!pick) return null;
  if (pick.r.kind === 'off') return turnOff(c, pick.a);
  if (!st.shown || checkStep(st, c.route).digest !== st.shown.digest) return null;
  return confirm(c, pick.a, pick.r);
}

// 工具要写的文件：参数名像路径的都算，一层套一层的也看
function pathsIn(input, key = '') {
  if (typeof input === 'string') return /path|file|dest|target|name|^as$/i.test(key) && input.length < 500 ? [input] : [];
  if (Array.isArray(input)) return input.flatMap(x => pathsIn(x, key));
  return input && typeof input === 'object' ? Object.entries(input).flatMap(([k, v]) => pathsIn(v, k)) : [];
}

// 只管会写东西的：读旧网页、打开页面、搜索不拦
const BUILT_IN = /^(?:Bash|Write|Edit|MultiEdit|NotebookEdit|Artifact|AskUserQuestion)$/;
const WRITES = /write|edit|create|save|move|copy|rename|upload|publish|export|append|update|put|download|process/i;
const isWriter = name => (name.startsWith('mcp__') ? WRITES.test(name.split('__').pop()) : BUILT_IN.test(name));

function tool(c) {
  const { d } = c;
  const st = c.state();
  if (st.end || !isWriter(d.tool_name || '')) return null;
  const input = d.tool_input || {};
  const deny = why => {
    c.log({ ev: 'deny', why: why.slice(0, 120) });
    return { hookSpecificOutput: { hookEventName: d.hook_event_name, permissionDecision: 'deny', permissionDecisionReason: `领航：${why}。现在是第 ${st.i + 1} 步「${stepName(st)}」，先做完这一步。只有本人自己回『别管流程』才会放开。` } };
  };
  if (d.tool_name === 'AskUserQuestion') {
    const check = checkStep(st, c.route);
    const wants = /确认|往下走|可以吗|行吗|点头/.test(JSON.stringify(input));
    if (c.route.steps[stepName(st)].pause && !st.nostop && !st.shown && !st.aside && (check.ok || wants)) return deny('请本人点头不用弹窗，他在弹窗里看不到全文。把文件内容原样贴进回复，再结束本轮');
    return null;
  }
  const own = p => p.startsWith(`${c.base}${path.sep}`) || p.startsWith(HERE);
  let targets;
  if (typeof input.command === 'string') {
    const cmd = input.command.replace(/\\ /g, ' ').replace(/~(?=\/)|\$\{?HOME\}?/g, c.home);
    if (cmd.includes(c.base) || cmd.includes(path.join(HERE, 'gate'))) return deny('领航的进度只能由程序改');
    targets = writeTargets(input.command, d.cwd);
  } else {
    if (/^Artifact$|publish|create_from_type/i.test(d.tool_name || '') && webLocked(st, c.route) && !st.aside) return deny('还没到发布成品的时候');
    targets = pathsIn(input).map(p => path.resolve(d.cwd || st.root, p.replace(/^~(?=\/)/, c.home)));
    if (targets.some(own)) return deny('领航的进度只能由程序改');
  }
  const why = targets.map(t => lockedWhy(st, c.route, t)).find(Boolean);
  return why ? deny(why) : null;
}

function after(c) {
  if (c.d.agent_id) return null; // 子 agent 写的，等主会话下一次动作再看，免得下一步只告诉了子 agent
  const early = noteEarly(c);
  const p = progress(c);
  let text = '';
  let key = '';
  if (p.st.end) [text, key] = [finishText(p.st), 'end'];
  else if (p.moved) [text, key] = [brief(c, p.st), `step:${p.st.i}`];
  else if (p.show && p.st.shown?.digest !== p.check.digest) {
    key = `show:${p.check.digest}`;
    text = isLast(p.st)
      ? `「${path.basename(p.check.file)}」齐了，这是最后一步。${PASTE}回执在收尾时给你。`
      : `「${path.basename(p.check.file)}」齐了，给本人看，然后结束本轮，等他点头。${PASTE}${threeWays(p.st)}`;
  } else if (p.check && !p.check.ok && p.check.started) [text, key] = [`第 ${p.st.i + 1} 步「${stepName(p.st)}」还差：${p.check.problems.join('；')}。`, `gap:${p.check.problems.join()}`];
  if (p.st.aside && p.check?.touched >= p.st.asides.at(-1)[0]) c.log({ ev: 'back' });
  if (!key || p.st.told === key) text = '';
  else c.log({ ev: 'told', key });
  return c.say([early, text].filter(Boolean).join('\n'));
}

function handIn(c, m) {
  const st = c.state();
  const bad = st.receipt || st.blocks >= MAX_BLOCKS ? [] : finalProblems(st, c.route);
  if (bad.length) {
    c.log({ ev: 'reopen' });
    return c.block(`走完之后成品又动过，现在不合格：${bad.join('；')}。改好再收尾，回执会重新给你。`);
  }
  if (st.receipt || hasReceipt(st, m)) {
    if (!st.receipt) c.log({ ev: 'receipt' });
    c.unmark();
    return null;
  }
  if (st.blocks === 0) return c.block(`交付时要把回执原样贴出来，不能改写。补发一小段就行，前面的答复不用重发：\n${receipt(st)}`);
  c.log({ ev: 'receipt', by: 'program' });
  c.unmark();
  return { systemMessage: receipt(st) };
}

function stop(c) {
  noteEarly(c);
  const p = progress(c);
  const { st } = p;
  const last = String(c.d.last_assistant_message || '');
  const { said, early, from } = closing(c.d);
  if (st.end === 'finished') return handIn(c, said);
  if (st.end) return null;
  if (pushesSkip(last)) return c.block('不要劝本人关掉后面的确认。补发一小段更正就行，写清你推荐哪种改法、或者说明没有要改的；稿子贴过的不用重贴。');
  // 他在办别的，这一步还没给他看过：记下 AI 提没提领航停在哪，好认他下一句「继续」是催哪件
  if (st.aside && !st.shown && /领航/.test(said) !== st.asking) c.log({ ev: 'asking', on: !st.asking, multi: '', from });
  const step = c.route.steps[stepName(st)];
  const name = `第 ${st.i + 1} 步「${stepName(st)}」`;
  if (p.show) {
    const text = readText(p.check.file);
    const pasted = coverage(text, said) >= SHOWN_AT;
    const again = st.shown?.digest === p.check.digest && (st.justShown || !pasted); // 这一轮贴过了又补几句，或者没重贴、只是再请他一次
    const first = pasted || !again || st.justShown;
    const { asked, other } = isLast(st) ? {} : confirms(st, text, said, { first, early });
    const multi = extraQuestions(st, text, `${early}\n${said}`).join('\n').normalize('NFKC').toLowerCase().slice(0, 1000) || (st.justShown ? st.multi : ''); // 会话记录读不到时，贴稿那条里问过的还记着
    const back = { ...st, blocks: st.blocks + 1 }; // 打回之后补的话，写法按打回过的来
    if (again) {
      const on = (first || asked) && !other;
      if (!(st.justShown || st.later) || on !== st.asking || multi !== st.multi) c.log({ ev: 'asking', on, multi, from });
      return other && (first || asked) ? c.block(notOurs(other, back, first)) : null; // 没在请他点头的，他回「确认」本来就不算，不用打回
    }
    if (!pasted && st.aside && !st.shown) return null; // 稿子刚写好他就问起别的，先答他，贴稿等回到这一步
    if (!pasted) return c.block(`${name}要给本人看的是「${path.basename(p.check.file)}」的原文，回复里没有贴全，或者改写过。${PASTE}${isLast(st) ? '' : threeWays(back)}`);
    const missing = missingLines(p.check.plan ? text : '', said);
    if (missing.length) return c.block(`开头三行要原样给本人看到，回复里缺：${missing.join('　')}。补发一小段写上就行，稿子不用重贴。`);
    if (other) return c.block(notOurs(other, back, first));
    c.log({ ev: 'shown', step: stepName(st), digest: p.check.digest, multi, from });
    if (st.open) return { systemMessage: `领航提醒：这次的做法不在 ${st.skill} 的步骤单上。回『确认』之后领航就结束，后面没人把关。` };
    if (!isLast(st)) return null;
    c.log({ ev: 'end', how: 'finished' });
    return handIn(c, said);
  }
  // 他插进来问别的事，后台还在跑，或者定了时间回来接着看：不拦
  if (st.aside || c.d.background_tasks?.length || c.d.session_crons?.some(x => !x.recurring)) return null;
  if (p.moved) return c.block(`前面的齐了，还没做完，接着做。\n${brief(c, st)}`); // 后台或子 agent 写完的，下一步还没告诉过它
  const file = path.basename(p.check.file);
  if (step.pause && !st.nostop && asksConfirm(last)) return c.block(`${name}${p.check.started ? `还差：${p.check.problems.join('；')}` : '还没写进文件'}，这时候请本人确认不算数。先把「${file}」写好，再把内容原样贴进回复。`);
  if (asksOwner(said)) {
    c.log({ ev: 'ask', step: stepName(st) });
    return null;
  }
  return c.block(`${name}还没做完：${p.check.problems.join('；')}。接着做，做完再收尾；要先问本人，就把问题写清楚。`);
}

function resume(c) {
  const st = c.state();
  if (st.end) return st.end === 'finished' ? c.say(finishText(st)) : null;
  if (st.shown) c.log({ ev: 'notice' }); // AI 接着说的话，也要带上那句原话才算在请他
  const wait = (st.shown ? `\n内容已经给本人看过，正在等他点头，他没回就不要往下做。要再请他一次，${sayAgain(st)}` : '') + (st.aside ? '\n本人最近在说别的事，先接着办那件。' : '');
  return c.say(`会话压缩或重开过，领航还在进行。走法：${lineName(st)}。${wait}\n${brief(c, st)}`);
}

const EVENTS = { start, prompt, tool, after, asked, stop, session: resume };

export function handle(event, d, { base, env = process.env, home = env.HOME || os.homedir() }) {
  const c = session(event, d, { base, env, home });
  if (event === 'start') return start(c);
  if (!d.session_id || !fs.existsSync(markFile(base, d.session_id))) {
    const { who, text } = event === 'prompt' ? speaker(d.prompt) : {};
    return who === 'owner' && (c.name = commandIn(text)) ? start(c) : null;
  }
  const st = c.state();
  c.route = st && loadRoute(st.skill, { env });
  if (!st || !c.route || !fs.existsSync(st.dir)) {
    c.unmark();
    return tell(d, `领航提醒：${st ? '中间稿文件夹或步骤单' : '进度记录'}不见了，这次后面没人把关。要接着把关，重新打一次命令。`);
  }
  return EVENTS[event](c);
}

// 程序出错：放行，直接告诉本人。同一个会话 10 分钟内只说一次
export function fault(err, d, base) {
  const file = path.join(places(base).fault, path.basename(markFile(base, d?.session_id)));
  let quiet = false;
  try {
    quiet = Date.now() - fs.statSync(file).mtimeMs < 600000;
  } catch {}
  try {
    fs.mkdirSync(places(base).fault, { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} ${err?.stack || err}\n`);
  } catch {}
  return quiet ? null : tell(d, `领航程序出错，这一下没人把关。原因记在 ${file}`);
}

if (isEntry(import.meta.url)) {
  const [base, event] = process.argv.slice(2);
  const d = parseJson(readStdin());
  let out = null;
  try {
    if (d && base && Object.hasOwn(EVENTS, event)) out = handle(event, d, { base });
  } catch (err) {
    out = fault(err, d, base);
  }
  if (out) process.stdout.write(JSON.stringify(out));
  process.exit(0);
}
