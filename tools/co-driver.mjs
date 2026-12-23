#!/usr/bin/env node
// 领航员的步骤单和进度（agent-kit#315）。步骤单在 hooks/co-driver/routes/<skill 名>.json，程序照它把关，说明见 docs/领航员.md。
//   node tools/co-driver.mjs show <skill>                   把步骤单印成给本人看的样子（直接从那份 JSON 生成）
//   node tools/co-driver.mjs approve <skill> --quote "原话"  本人看过、点头之后登记：日期、原话、步骤内容和原 skill 的指纹
//   node tools/co-driver.mjs status                         正在领航的会话走到第几步
// 装进设置的几处和实跑自检也在这里，给 install.mjs、doctor.mjs 用
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clock, drift, fileDigest, findSkill, fold, lineName, loadRoute, places, readLog, routeDigest, routeFile, stepName } from '../hooks/co-driver/core.mjs';
import { isEntry, stateDir } from '../hooks/lib/common.mjs';

// 会写东西的工具：改文件、跑命令、发布，还有名字里带这些词的连接器
const WRITERS = 'Bash|Write|Edit|MultiEdit|NotebookEdit|Artifact|mcp__.*(?:write|edit|create|save|move|copy|rename|upload|publish|export|append|update|put|download|process).*';
// [设置里的事件, 匹配哪些工具或来源, 交给 gate.sh 的时机]
export const MOUNTS = [
  ['UserPromptExpansion', '', 'start'],
  ['UserPromptSubmit', '', 'prompt'],
  ['SessionStart', 'compact|resume', 'session'],
  ['PreToolUse', 'Skill', 'start'],
  ['PreToolUse', `${WRITERS}|AskUserQuestion`, 'tool'],
  ['PostToolUse', `${WRITERS}|Agent|Task`, 'after'],
  ['PostToolUse', 'AskUserQuestion', 'asked'],
  ['Stop', '', 'stop'],
];
export const gateCommand = (node, runtime, at, base = path.join(path.dirname(runtime), 'co-driver')) => `sh "${path.join(runtime, 'hooks', 'co-driver', 'gate.sh')}" "${node}" "${base}" ${at}`;

const sh = (command, { input, env }) => {
  const r = spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
};
// 装机自检和体检共用：照给的命令真走两步。调用 skill 要给出第 1 步，这时写成品网页要被拦。
// 进度和中间稿都落在临时目录。没问题返回空串
export function probe(commandAt, run = sh) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-codriver-probe-'));
  const env = { CLAUDE_PROJECT_DIR: tmp, CO_DRIVER_UNAPPROVED: '1', CO_DRIVER_HEADLESS: '1' };
  const at = (event, input) => run(commandAt(event, path.join(tmp, 'state')), { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'probe', cwd: tmp, ...input }) });
  const said = r => r.stderr || r.stdout || `退出码 ${r.code}，没有输出`;
  try {
    const a = at('start', { tool_name: 'Skill', tool_input: { skill: 'report-page' } });
    if (a.code !== 0 || !a.stdout.includes('第 1 步')) return `调用 report-page 没给出第 1 步（${said(a)}）`;
    const b = at('tool', { tool_name: 'Write', tool_input: { file_path: path.join(tmp, 'x.html'), content: '' } });
    return b.code === 0 && b.stdout.includes('"deny"') ? '' : `第 1 步就能写成品网页，没拦下（${said(b)}）`;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const CHECKS = f => [
  f.min > 1 && `不少于 ${f.min} 字`,
  f.must && (f.mustHint ? '用了 skill 自带的样式' : `写了${f.must.map(m => m.replace(/\[.*?\]/g, '').replace('|', ' 或 ')).join('、')}`),
  f.plan && '开头三行写清走法、成品、真名怎么处理',
  f.clean && '没有名单上的真名，文件名也查',
  f.audit && '自动验收通过，而且是网页最后一次改动之后验的',
].filter(Boolean).join('，');

// 给本人看的步骤单
export function sheet(route) {
  const out = [`# ${route.skill} 领航步骤单`, '', `按 ${route.skill} ${route.version} 写。为什么要管：${route.why}`, '', '## 走哪条路', '', '**加粗**的步骤要本人点头才往下走。走哪条由 AI 在第 1 步写明，本人点头就算定下。', '', '| 走法 | 什么时候用 | 步骤 |', '|---|---|---|'];
  const mark = n => (route.steps[n].pause ? `**${n}**` : n);
  for (const [name, l] of Object.entries(route.lines)) out.push(`| ${name} | ${l.when} | ${l.steps.map(mark).join(' → ')}${l.unguarded ? '，点头后领航结束，后面没人把关' : ''} |`);
  const ends = Object.entries(route.lines).filter(([, l]) => Object.keys(l.until).length > 1).map(([n, l]) => `${n}可以只做到${Object.keys(l.until).slice(0, -1).join('、')}`);
  if (ends.length) out.push('', `${ends.join('；')}。`);
  const gives = Object.keys(route.steps).filter(n => route.steps[n].deliver);
  if (gives.length) out.push('', `做到${gives.join('、')}的，可以另交一份文档，比如 Word。要网页就得走到网页那一步，其余走法不出成品。`);
  if (route.differs?.length) out.push('', '## 和原 skill 不一样的地方', '', ...route.differs.map(x => `- ${x}`));
  out.push('', '## 每一步交什么，程序查什么', '', '| 步骤 | 交什么 | 程序查什么 |', '|---|---|---|');
  for (const [name, s] of Object.entries(route.steps)) s.files.forEach((f, i) => out.push(`| ${i ? '' : mark(name)} | ${f.product ? '成品网页' : f.name} | ${CHECKS(f) || '有没有'} |`));
  out.push('', '程序只查得到有没有、写没写，查不了写得好不好。', '', '## 给 AI 的原话', '', '到哪一步给哪一步，连同 skill 自己那一步的手册全文。');
  for (const [name, s] of Object.entries(route.steps)) out.push('', `### ${name}${s.pause ? '（要本人点头）' : ''}`, '', ...s.do.map(x => `- ${x}`), ...(s.manual ? [`- 手册：${s.manual}`] : []));
  return out.join('\n');
}

function approve(skill, quote, env, home) {
  const route = loadRoute(skill, { env });
  const dir = findSkill(skill, process.cwd(), home);
  if (!route) throw new Error(`没有 ${skill} 的步骤单`);
  if (!quote?.trim()) throw new Error('要写本人点头的原话：--quote "……"');
  if (!dir) throw new Error(`这台机器上没装 ${skill}，记不了它现在的样子`);
  const { ready, ...data } = route;
  const manuals = [...new Set(Object.values(route.steps).map(s => s.manual).filter(Boolean))];
  data.files = Object.fromEntries(['SKILL.md', ...manuals].map(f => [f, fileDigest(path.join(dir, f))]));
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  data.approved = { date, quote, digest: routeDigest(route) };
  fs.writeFileSync(routeFile(skill, env), `${JSON.stringify(data, null, 2)}\n`);
  return `已登记：${date} 本人回「${quote}」。装机之后生效。`;
}

function status(base) {
  let ids = [];
  try {
    ids = fs.readdirSync(places(base).running);
  } catch {}
  const rows = ids.map(id => {
    const st = fold(readLog(base, id));
    return st ? `${id}｜${st.skill}｜${lineName(st)}｜第 ${st.i + 1} 步「${stepName(st)}」${st.shown ? '，等本人点头' : ''}｜${clock(st.started)} 开始｜${st.dir}` : `${id}｜记录读不到`;
  });
  return rows.join('\n') || '现在没有会话在领航';
}

if (isEntry(import.meta.url)) {
  const [cmd, skill, ...rest] = process.argv.slice(2);
  const { env } = process;
  const home = env.HOME || os.homedir();
  try {
    if (cmd === 'show' && skill) {
      const route = loadRoute(skill, { env });
      if (!route) throw new Error(`没有 ${skill} 的步骤单`);
      const changed = drift(route, findSkill(skill, process.cwd(), home));
      console.log(sheet(route));
      if (changed.length) console.error(`提醒：${changed.join('、')} 在点头之后改过，步骤单要复核`);
    } else if (cmd === 'approve' && skill) console.log(approve(skill, rest[rest.indexOf('--quote') + 1 || rest.length], env, home));
    else if (cmd === 'status') console.log(status(path.join(stateDir(env), 'co-driver')));
    else throw new Error('用法：co-driver.mjs show <skill> ｜ approve <skill> --quote "原话" ｜ status');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
