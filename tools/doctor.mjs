#!/usr/bin/env node
// 第 3 件（含第 5 件的比对）：agent-kit 自检。只查 agent-kit 自己装进本机的东西和它管的约定：
// 权限规则与 hook 装没装、能不能真跑；两份全局指令是否一致；自动记忆状态；坑提醒命中；可选查各仓库本地 main 有没有没推的提交；
// 各仓库的 git 钩子真生效没有（设了 core.hooksPath 的仓库和 worktree，共用实现装没装，CI 用的版本落后没有）。
// launchd、Hermes 定时任务、crontab 的体检归 my-skills 的 automation-checkup（my-skills#30），这里不重复做。
//   node tools/doctor.mjs              体检，结果打在屏幕上，同时存一份报告
//   node tools/doctor.mjs --json       输出 JSON（给定时任务或别的脚本用）
//   node tools/doctor.mjs --no-save    不存报告
//   node tools/doctor.mjs --config <文件>   指定配置；默认读状态目录里的 doctor.json，没有就只做内置检查
// 报告存在状态目录 doctor/ 下（macOS：~/Library/Application Support/agent-kit/doctor/），
// 第一行写开始时间、最后一行写 exit N（G-12 的写法）。有 ✗ 时退出码为 1。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry, readPause, stateDir } from '../hooks/lib/common.mjs';
import { inspect } from './global-instructions.mjs';
import { drift, findSkill, loadRoute } from '../hooks/co-driver/core.mjs';
import { MOUNTS, probe } from './co-driver.mjs';
import { gatesProbe, isOurHook, ourClaudeEvents, ourHookGroups, REMIND_PROBES, RETIRED_HOOKS, skillGateProblems } from './install.mjs';
import { HOOK_NAMES } from '../git-hooks/config.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK = { ok: '✓', warn: '⚠', fail: '✗', info: '·' };

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout ?? 20000, input: opts.input, env: { ...process.env, ...(opts.env || {}) } });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

const readText = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

const jsonOr = (text, fallback = {}) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

// ---------- 解析函数（单独导出，测试直接测） ----------

// 2026-10-27 那次的形态（#76）：远端 main 有 1 个提交，本地 main 领先 3 个没推，从本地 main 拉分支再加一个自己的提交。
// 全在临时目录里，git 不读本机的全局和系统配置；用完由调用方删 root。run 同 runDoctor 的 run（测试可注入）。
export function pushLeakFixture(run = defaultRun, ahead = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-push-'));
  const remote = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'agent-kit', GIT_AUTHOR_EMAIL: 'agent-kit@example.invalid', GIT_COMMITTER_NAME: 'agent-kit', GIT_COMMITTER_EMAIL: 'agent-kit@example.invalid' };
  const git = (...args) => {
    const r = run('git', args, { env });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}：${r.stderr || r.stdout || `退出码 ${r.code}`}`);
    return r.stdout;
  };
  try {
    git('init', '-q', '--bare', '-b', 'main', remote);
    git('init', '-q', '-b', 'main', work);
    git('-C', work, 'commit', '-q', '--allow-empty', '-m', '已推的提交');
    git('-C', work, 'remote', 'add', 'origin', remote);
    git('-C', work, 'push', '-q', 'origin', 'main');
    for (let i = 1; i <= ahead; i++) git('-C', work, 'commit', '-q', '--allow-empty', '-m', `别的会话没推的提交 ${i}`);
    git('-C', work, 'switch', '-q', '-c', 'claude/probe');
    git('-C', work, 'commit', '-q', '--allow-empty', '-m', '分支自己的提交');
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
  return { root, work, git };
}

// ---------- 各项检查：每项返回 { name, status, detail[] } ----------

function checkHooks({ home, run, env, dir }) {
  const results = [];
  const settings = jsonOr(readText(path.join(home, '.claude', 'settings.json')));
  if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) {
    results.push({ name: 'Claude 设置里的 hooks 结构', status: 'fail', detail: ['hooks 必须是按事件名分组的对象'] });
    return results;
  }
  const malformedHookEvent = Object.entries(settings.hooks || {}).find(([, groups]) => !Array.isArray(groups) || groups.some(group => !Array.isArray(group?.hooks)));
  if (malformedHookEvent) {
    results.push({ name: 'Claude 设置里的 hooks 结构', status: 'fail', detail: [`hooks.${malformedHookEvent[0]} 必须是数组，且每组的 hooks 也必须是数组`] });
    return results;
  }
  const cfg = JSON.parse(readText(path.join(KIT, 'config', 'claude-permissions.json')));
  const missing = [...cfg.deny.filter(r => !(settings.permissions?.deny || []).includes(r)), ...cfg.ask.filter(r => !(settings.permissions?.ask || []).includes(r))];
  const hookCmds = (settings.hooks?.PreToolUse || []).flatMap(g => (g.hooks || []).map(h => h.command || ''));
  const hasGuard = hookCmds.some(c => c.includes('hooks/guard-git.mjs'));
  const hasRemind = hookCmds.some(c => c.includes('hooks/lessons-remind.mjs'));
  const hasSkill = (settings.hooks?.PostToolUse || []).some(g => (g.hooks || []).some(h => (h.command || '').includes('hooks/skill-usage.mjs')));
  const promptCmds = (settings.hooks?.UserPromptSubmit || []).flatMap(g => (g.hooks || []).map(h => h.command || ''));
  const hasPrecheck = hookCmds.some(c => c.includes('hooks/bash-precheck.mjs'));
  // 首轮整理（#65）：启动和发消息两处都要指向 runtime 副本，真实配置要在状态目录
  const ORGANIZE = 'hooks/session-organize-once/session_organize_once.py';
  const startCmds = (settings.hooks?.SessionStart || []).flatMap(g => (g.hooks || []).map(h => h.command || ''));
  const runtimeHooks = path.join(dir, 'runtime', 'hooks');
  const organizeOk = cmds => cmds.some(c => c.includes(ORGANIZE) && c.includes(runtimeHooks));
  const hasOrganize = organizeOk(startCmds) && organizeOk(promptCmds);
  const organizeConfig = fs.existsSync(path.join(dir, 'session-organize-once', 'config.json'));
  // 已经拆掉的 hook 还挂着（装的是旧版，或有人手动加回来）。是不是自家的，和安装时清旧条目用同一个判断：按脚本位置认
  const retired = Object.values(settings.hooks || {}).flatMap(gs => gs.flatMap(g => g.hooks)).filter(h => isOurHook(h, { state: dir, home })).flatMap(h => RETIRED_HOOKS.filter(f => h.command.includes(`hooks/${f}`)));
  // 收尾检查（#254、#305）
  const stopCmds = (settings.hooks?.Stop || []).flatMap(g => (g.hooks || []).map(h => h.command || ''));
  // 只认安装写进去的那种形状：「"<node>" "<runtime>/hooks/wrapup-guard.mjs"」，脚本路径要是解释器的参数，不能只出现在注释里
  const wrapupScript = path.join(runtimeHooks, 'wrapup-guard.mjs');
  const wrapupCmd = stopCmds.find(c => /^"[^"]+" "([^"]+)"$/.exec(c)?.[1] === wrapupScript);
  const hasWrapup = Boolean(wrapupCmd);
  // 领航员（#315）：几处都要挂上，同样只认安装写进去的那种命令
  const gate = path.join(runtimeHooks, 'co-driver', 'gate.sh');
  const gateState = path.join(dir, 'co-driver');
  const gates = new Map(Object.entries(settings.hooks || {}).flatMap(([event, gs]) => gs.flatMap(g => g.hooks.flatMap(h => {
    const m = /^sh "([^"]+)" "[^"]+" "([^"]+)" (\w+)$/.exec(h.command || '');
    return m?.[1] === gate && m[2] === gateState ? [[`${event} ${g.matcher || ''} ${m[3]}`, h.command]] : [];
  }))));
  const noGate = MOUNTS.filter(m => !gates.has(m.join(' ')));
  if (!missing.length && hasGuard && hasRemind && hasSkill && hasPrecheck && hasOrganize && organizeConfig && hasWrapup && !noGate.length && !retired.length) results.push({ name: 'Claude 权限规则与 hook', status: 'ok', detail: [`${cfg.deny.length} 条拒绝规则${cfg.ask.length ? `、${cfg.ask.length} 条先问规则` : ''}、7 个 hook 都在（首轮整理挂启动和发消息两处，领航员挂 ${MOUNTS.length} 处），首轮整理的配置在状态目录`] });
  else
    results.push({
      name: 'Claude 权限规则与 hook',
      status: 'warn',
      detail: [
        ...(missing.length ? [`缺 ${missing.length} 条权限规则，例如 ${missing[0]}`] : []),
        ...(!hasGuard ? ['没装 guard-git'] : []),
        ...(!hasRemind ? ['没装 lessons-remind'] : []),
        ...(!hasSkill ? ['没装 skill-usage（skill 调用日志）'] : []),
        ...(!hasPrecheck ? ['没装 bash-precheck（Bash 预检，防会话卡在没人点的安全检查批准上）'] : []),
        ...(!hasWrapup ? ['没装 wrapup-guard（收尾检查，Stop 钩子），或命令不是「"<node>" "<runtime 副本>/hooks/wrapup-guard.mjs"」'] : []),
        ...(noGate.length ? [`领航员缺 ${noGate.length} 处：${noGate.map(([e, , at]) => `${e} ${at}`).join('、')}`] : []),
        ...(!hasOrganize ? ['首轮整理钩子没装，或还指向 ~/.claude/hooks 下的旧位置（启动和发消息两处都要指向 runtime 副本）'] : []),
        ...(!organizeConfig ? ['状态目录里没有首轮整理配置 session-organize-once/config.json'] : []),
        ...(retired.length ? [`已拆的 hook 还挂着：${[...new Set(retired)].join('、')}`] : []),
        '装法：node tools/install.mjs --apply',
      ],
    });

  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const codexHooks = jsonOr(readText(path.join(codexHome, 'hooks.json')));
  // 脚本名出现过不能证明会被触发。按安装器生成的命令格式、脚本位置、事件匹配范围核对，不执行设置里的任意命令。
  const bound = (file, matcher) => {
    const script = path.join(runtimeHooks, file);
    const groups = codexHooks.hooks?.PreToolUse || [];
    const bindings = groups.flatMap(g => (g.hooks || []).flatMap(h => {
      const m = /^"([^"]+)" "([^"]+)"$/.exec(h.command);
      return h.type === 'command' && m?.[2] === script ? [{ matcher:g.matcher, node:m[1] }] : [];
    }));
    if (bindings.length !== 1 || bindings[0].matcher !== matcher) return false;
    // 不运行配置里的命令。只核对解释器与当前 Node 是否是同一可执行文件。
    try {
      const node = bindings[0].node;
      fs.accessSync(node, fs.constants.X_OK);
      return path.isAbsolute(node) && fs.realpathSync(node) === fs.realpathSync(process.execPath);
    } catch { return false; }
  };
  const rulesNow = readText(path.join(codexHome, 'rules', 'agent-kit.rules'));
  const rulesSrc = readText(path.join(KIT, 'config', 'codex', 'agent-kit.rules'));
  const codexProblems = [
    ...(!bound('guard-git.mjs', 'Bash') ? ['guard-git 缺失、重复、解释器、位置或匹配范围不符'] : []),
    ...(!bound('lessons-remind.mjs', 'Bash|apply_patch|Edit|Write') ? ['lessons-remind 缺失、重复、解释器、位置或匹配范围不符'] : []),
    ...(rulesNow === null ? ['没装 rules/agent-kit.rules'] : rulesNow !== rulesSrc ? ['rules/agent-kit.rules 和仓库里的版本不一致，重跑安装'] : []),
  ];
  results.push(
    codexProblems.length
      ? { name: 'Codex hook 与执行策略', status: 'warn', detail: [...codexProblems, '装法：node tools/install.mjs --apply'] }
      : { name: 'Codex hook 与执行策略', status: 'ok', detail: ['2 个 hook 的解释器、配置和 agent-kit.rules 已核对。宿主信任与触发须另验'] },
  );

  // 装的是状态目录 runtime/ 里的副本（hook 脚本、LESSONS.md）：仓库里改了 hooks/ 或 LESSONS.md（比如加了新坑的检查），要重装才生效
  const runtime = path.join(dir, 'runtime');
  let stale = [];
  const files = ['LESSONS.md', ...['hooks', 'git-hooks'].flatMap(d => fs.readdirSync(path.join(KIT, d), { recursive: true }).filter(f => (/\.(?:mjs|py|sh|json)$/.test(f) || f === 'pre-push' || f === 'commit-msg' || f.endsWith(`${path.sep}pre-push`) || f.endsWith(`${path.sep}commit-msg`)) && !f.includes('__pycache__')).map(f => path.join(d, f)))];
  // 只要 Claude 或 Codex 的任何一个事件里还有任何一条命令指向 agent-kit 钩子脚本（成对的只剩一处也算），或运行目录还在，就查副本（#181 审查 P2-04）
  // 有意按字符串包含做保守匹配：命令里只是提到脚本路径（注释、echo 的参数）也算装着，最多多报一次副本不一致，不会漏查（#181 审查 P3-04）
  const kitScripts = files.filter(f => /\.(?:mjs|py|sh)$/.test(f));
  const everyCmd = obj => Object.values(obj?.hooks || {}).flatMap(gs => (Array.isArray(gs) ? gs : []).flatMap(g => (g.hooks || []).map(h => h.command || '')));
  const anyKitHook = [...everyCmd(settings), ...everyCmd(codexHooks)].some(c => kitScripts.some(f => c.includes(f)));
  if (anyKitHook || fs.existsSync(runtime)) {
    stale = files.filter(f => readText(path.join(KIT, f)) !== readText(path.join(runtime, f)));
    results.push(
      stale.length
        ? { name: '已装的 hook 与仓库一致', status: 'warn', detail: [`${stale.join('、')} 和仓库里的不一样`, '仓库在 main 上、拉到最新后重跑 node tools/install.mjs --apply；仓库不在 main 上时这条可以忽略'] }
        : { name: '已装的 hook 与仓库一致', status: 'ok', detail: [`${runtime} 和仓库一致`] },
    );
  }

  // 两个 hook 真跑一次（装了但跑不起来，hook 默认放行，平时看不出来）。
  // 装了就原样执行设置里写的那条命令，这样 node 路径失效（比如 Homebrew 升级）也查得出来。
  const installed = file => hookCmds.find(c => c.includes(`hooks/${file}`));
  const runHook = (file, input, extraEnv = {}) => {
    const c = installed(file);
    // 钩子的状态目录跟体检用同一个：平时就是本机默认目录，测试里是假 home 下的临时目录，不碰真实状态（#162 审查 P2-02）
    const opts = { input: JSON.stringify(input), env: { AGENT_KIT_STATE_DIR: dir, ...extraEnv } };
    return c ? run('/bin/sh', ['-c', c], opts) : run(process.execPath, [path.join(KIT, 'hooks', file)], opts);
  };
  const g = runHook('guard-git.mjs', { tool_name: 'Bash', tool_input: { command: 'git push -f origin main' } });
  // 收尾检查（#254）：原样执行设置里 Stop 的那条命令，喂一份写着「未验证」的〔已结束〕，应拦下
  if (wrapupCmd) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-doctor-wrapup-'));
    try {
      const t = path.join(tmp, 't.jsonl');
      fs.writeFileSync(t, [
        { type: 'user', message: { content: 'doctor' } },
        { type: 'assistant', message: { id: 'd2', content: [{ type: 'text', text: '改好了，线上未验证。\n**当前状态**：〔已结束〕doctor' }] } },
      ].map(x => JSON.stringify(x)).join('\n'));
      const w = run('/bin/sh', ['-c', wrapupCmd], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'doctor', transcript_path: t }), env: { AGENT_KIT_NO_LOG: '1', AGENT_KIT_STATE_DIR: tmp } });
      let decision = null;
      try {
        decision = JSON.parse(w.stdout).decision;
      } catch {}
      const off = fs.existsSync(path.join(dir, 'wrapup-guard.off'));
      results.push(w.code === 0 && decision === 'block'
        ? off
          ? { name: 'wrapup-guard 实跑', status: 'warn', detail: ['按设置里 Stop 的命令实跑能拦，但状态目录里有 wrapup-guard.off，实际已关闭；要打开就删掉这个文件'] }
          : { name: 'wrapup-guard 实跑', status: 'ok', detail: ['按设置里 Stop 的命令实跑：写着「未验证」的〔已结束〕被拦下；状态目录里没有关闭开关'] }
        : { name: 'wrapup-guard 实跑', status: 'fail', detail: [`写着「未验证」的〔已结束〕没被拦下（输出要是 decision 为 block 的 JSON）：${w.stderr || w.stdout || `退出码 ${w.code}`}`] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  // 审查闸和 PR 正文检查（#326）：挂的事件、匹配范围和条件要和安装器写的一致，再按设置里的命令实跑
  const wanted = Object.entries(ourClaudeEvents(process.execPath, path.join(dir, 'runtime'), 'python3')).flatMap(([event, gs]) => gs.map(g => ({ event, matcher: g.matcher || '', cond: g.hooks[0].if || '', file: /hooks\/((?:review|pr)-gate\.mjs)"$/.exec(g.hooks[0].command)?.[1] })).filter(g => g.file));
  const mounted = wanted.map(w => (settings.hooks?.[w.event] || []).flatMap(g => ((g.matcher || '') === w.matcher ? g.hooks || [] : [])).find(h => (h.if || '') === w.cond && /^"[^"]+" "([^"]+)"$/.exec(h.command || '')?.[1] === path.join(runtimeHooks, w.file))?.command);
  const unmounted = wanted.filter((_, i) => !mounted[i]);
  const gateProblems = unmounted.length ? [] : gatesProbe(file => mounted[wanted.findIndex(w => w.file === file)]);
  const gateOff = fs.existsSync(path.join(dir, 'review-gate.off'));
  results.push(
    unmounted.length
      ? { name: '审查闸和 PR 正文检查', status: 'warn', detail: [`缺 ${unmounted.length} 处：${unmounted.map(w => `${w.event} ${w.file}`).join('、')}`, '装法：node tools/install.mjs --apply'] }
      : gateProblems.length
        ? { name: '审查闸和 PR 正文检查', status: 'fail', detail: gateProblems }
        : { name: '审查闸和 PR 正文检查', status: gateOff ? 'warn' : 'ok', detail: [gateOff ? '实跑正常，但状态目录里有 review-gate.off，审查闸实际已关闭；要打开就删掉这个文件' : '按设置里的命令实跑：审查范围写进简报，缺结论的打回，清零后的复审和没写全的 PR 正文被拦下'] },
  );
  // skill 自带的闸，会话重开后接着管（#354）：挂的事件、匹配范围和命令要和安装器写的一致，再照那条命令实跑
  const skillGate = ourHookGroups('claude', process.execPath, path.join(dir, 'runtime'), '').find(x => x.hooks[0].command.includes('hooks/skill-gate.sh'));
  const heldBy = (settings.hooks?.PreToolUse || []).flatMap(x => (x.matcher === skillGate.matcher ? x.hooks || [] : [])).find(h => /^(sh "[^"]+") "[^"]+"$/.exec(h.command || '')?.[1] === skillGate.hooks[0].command.replace(/ "[^"]*"$/, ''));
  const gateBad = heldBy ? skillGateProblems((input, extra) => {
    const r = run('/bin/sh', ['-c', heldBy.command], { input, env: extra });
    return { ...r, status: r.code };
  }) : [];
  results.push(!heldBy
    ? { name: 'skill 的闸重开后接着管', status: 'warn', detail: ['没装 skill-gate：会话退出重开后，自动化体检的点名闸不起作用', '装法：node tools/install.mjs --apply'] }
    : gateBad.length
      ? { name: 'skill 的闸重开后接着管', status: 'fail', detail: gateBad }
      : { name: 'skill 的闸重开后接着管', status: 'ok', detail: ['按设置里的命令实跑：留过条子的会话交给闸，别的会话放过'] });
  // 领航员（#315）：照设置里的命令走两步，进度换到临时目录；顺带看步骤单本人点过头没有、原 skill 后来改过没有
  if (!noGate.length) {
    const cmdAt = at => gates.get(MOUNTS.find(m => m[2] === at && m[0] !== 'UserPromptExpansion').join(' '));
    const bad = probe((at, state) => cmdAt(at).replace(`"${gateState}"`, `"${state}"`), (command, opts) => run('/bin/sh', ['-c', command], opts));
    const routes = fs.readdirSync(path.join(KIT, 'hooks', 'co-driver', 'routes')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
    const notes = routes.flatMap(name => {
      const route = loadRoute(name, { env: {} });
      const changed = drift(route, findSkill(name, home, home));
      return [...(route.ready ? [] : [`${name} 的步骤单还没给本人点头，或点头后又改过，没有启用`]), ...(changed.length ? [`${name} 的 ${changed.join('、')} 在步骤单点头之后改过，要复核`] : [])];
    });
    results.push(bad
      ? { name: '领航员实跑', status: 'fail', detail: [bad] }
      : { name: '领航员实跑', status: notes.length ? 'warn' : 'ok', detail: ['按设置里的命令实跑：调用 report-page 给出第 1 步，提前写网页被拦下', ...notes] });
  }
  // 推送前检查（#76）：在临时仓库里摆出 10-27 的形态，推分支应被拦下
  let leak;
  try {
    const fx = pushLeakFixture(run);
    try {
      leak = runHook('guard-git.mjs', { tool_name: 'Bash', cwd: fx.work, tool_input: { command: 'git push -u origin claude/probe' } });
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  } catch (err) {
    leak = { code: null, stdout: '', stderr: `摆不出临时仓库：${err.message}` };
  }
  const p = runHook('bash-precheck.mjs', { tool_name: 'Bash', tool_input: { command: 'cd /x && rm -f "$O"/*.zip' } }, { AGENT_KIT_NO_LOG: '1' });
  // G-55：只把内容交给钩子判断，不会真的执行
  const missed = REMIND_PROBES.map(([what, tool_name, tool_input]) => [what, runHook('lessons-remind.mjs', { session_id: `doctor-${Date.now()}`, tool_name, tool_input }, { AGENT_KIT_NO_LOG: '1', AGENT_KIT_NO_DEDUPE: '1' })])
    .filter(([, f]) => f.code !== 0 || !f.stdout.includes('"deny"'));
  const okG = g.code === 0 && g.stdout.includes('"deny"');
  const okL = leak.code === 0 && leak.stdout.includes('"deny"') && leak.stdout.includes('origin/main');
  const okP = p.code === 0 && p.stdout.includes('"deny"');
  // 已装的 guard-git 是推送前检查（#76）之前的旧副本：只差这一项时给 ⚠ 提示重装，不报 ✗
  const leakOnlyStale = okG && !missed.length && okP && !okL && stale.includes(path.join('hooks', 'guard-git.mjs'));
  results.push(
    leakOnlyStale
      ? { name: 'hook 实跑自检', status: 'warn', detail: ['强推 main、后台启动正式版 Chrome 被拦下；rm 变量加通配符被预检拦下', '已装的 guard-git 是旧副本，还没有推送前检查（#76）：仓库在 main 上、拉到最新后重跑 node tools/install.mjs --apply'] }
      : okG && okL && okP && !missed.length
      ? { name: 'hook 实跑自检', status: 'ok', detail: [`强推 main 被拦下；带着本地 main 没推的提交推分支被拦下；rm 变量加通配符被预检拦下；后台启动正式版 Chrome 被拦下，写进脚本的也拦下（${hasGuard && hasRemind && hasPrecheck ? '按设置里的命令实跑' : '有没装的，用仓库里的脚本试跑'}）`] }
      : {
          name: 'hook 实跑自检',
          status: 'fail',
          detail: [
            ...(!okG ? [`guard-git 没拦下强推 main：${g.stderr || g.stdout || `退出码 ${g.code}`}`] : []),
            ...(!okL ? [`guard-git 没拦下带着本地 main 没推的提交的推送：${leak.stderr || leak.stdout || `退出码 ${leak.code}`}`] : []),
            ...missed.map(([what, f]) => `lessons-remind 没拦下${what}：${f.stderr || f.stdout || `退出码 ${f.code}`}`),
            ...(!okP ? [`bash-precheck 没拦下 rm 变量加通配符：${p.stderr || p.stdout || `退出码 ${p.code}`}`] : []),
          ],
        },
  );
  return results;
}

// 全局指令进 git（#13）：已装的 CLAUDE.md / AGENTS.md 应等于「仓库版 global/ + 本机个人段」。
// 不一致多半是有人直接改了已装的文件：改动没进 PR、也没版本记录。
function checkGlobalInstructions({ home, env, dir }) {
  return inspect({ home, env, dir }).map(r => {
    const name = `全局指令 ${r.tool} 与仓库版一致`;
    if (r.status === 'same') return { name, status: 'ok', detail: [`${r.dest} = global/ 仓库版 + 个人段`] };
    if (r.status === 'missing-personal') return { name, status: 'warn', detail: [`个人段缺 ${r.missing.join('、')}，应在 ${r.personal}`] };
    if (r.status === 'no-base') return { name, status: 'warn', detail: ['仓库里没有 global/ 仓库版'] };
    return {
      name,
      status: 'warn',
      detail: [`${r.dest} 第 ${r.diff.line} 行起和仓库版不同`, `已装：${r.diff.installed}`, `仓库：${r.diff.composed}`, '改全局指令要改 global/ 走 PR，合并后在 main 上跑 node tools/global-instructions.mjs --apply；仓库不在 main 上时这条可以忽略'],
    };
  });
}

function checkAutoMemory({ home }) {
  const settings = jsonOr(readText(path.join(home, '.claude', 'settings.json')));
  const v = settings.autoMemoryEnabled;
  if (v === false) return { name: 'Claude 自动记忆', status: 'ok', detail: ['已关闭（autoMemoryEnabled: false）'] };
  return {
    name: 'Claude 自动记忆',
    status: 'info',
    detail: [v === true ? '已开启' : '没设置，按官方默认是开启的', '它会不经批准把纠正记成笔记；要关就在 Claude 里打开 /memory 切换，留着就每周整理时看一眼 ~/.claude/projects/*/memory/'],
  };
}

// 驿窗「以我的身份发送」开着时，智能体经驿窗发的话去掉来源标签、按用户输入提交，
// 文字上分不出是不是常浩本人（《工程流程》第 5 节「谁说的算常浩本人」）。
// 只有明确读到 false 才给 ✓；开着、读不了、读不懂、字段缺失或不是布尔值都报 ⚠（确认不了按开着处理）。
export const POSTPANE_SETTINGS = home => path.join(home, 'Library', 'Application Support', 'app.postpane.mac', 'settings.json');

function checkPostpaneIdentity({ home }) {
  const name = '驿窗「以我的身份发送」';
  const file = POSTPANE_SETTINGS(home);
  const unsure = why => ({ name, status: 'warn', detail: [`${why}，确认不了开关状态；确认前按开着处理，要常浩本人回话的事用应用内问答框`] });
  try {
    fs.statSync(file);
  } catch (err) {
    // 只有确实不存在才算「没装」；父目录没权限这类错误不能当成没有文件
    if (err.code === 'ENOENT') return { name, status: 'info', detail: ['没有驿窗设置文件（没装驿窗或还没打开过），没查；用到驿窗转来的话之前按开着处理'] };
    return unsure(`驿窗设置文件查不了（${err.code || err.message}）`);
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return unsure(`驿窗设置文件读不了（${err.code || err.message}）`);
  }
  if (!text.trim()) return unsure('驿窗设置文件是空的');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unsure('驿窗设置文件读不懂');
  }
  const isObj = o => o !== null && typeof o === 'object' && !Array.isArray(o);
  if (!isObj(parsed)) return unsure('驿窗设置文件的顶层不是对象');
  // 有 settings 就只认 settings 里的；settings 不是对象时不退回去读顶层
  if ('settings' in parsed && !isObj(parsed.settings)) return unsure('驿窗设置里的 settings 不是对象');
  const holder = 'settings' in parsed ? parsed.settings : parsed;
  const v = holder.agentMessagesAsUser;
  if (v === false) return { name, status: 'ok', detail: ['关着（驿窗侧栏和输入框打的字算常浩本人）'] };
  if (v === true) {
    return {
      name,
      status: 'warn',
      detail: ['开着：智能体经驿窗发的话和常浩打的字分不出来。开着期间文字只用于普通对话和合并，其余要他本人回话的事用应用内问答框', '要关：驿窗设置页里标橙色「注意」的那个开关'],
    };
  }
  return unsure(`驿窗设置里的 agentMessagesAsUser 是 ${JSON.stringify(v)}（缺失或不是布尔值）`);
}

// 分开数「真正提醒」和「关键词匹配」（瘦身提案 M4）：同一会话同一条只提醒一次，匹配数会把常见词放大几十倍。
// 按提醒次数排，每条写「提醒 X 次（Y 个会话）/ 匹配 Z 次」。
// 7 天窗口跨过「坑提醒规则改了之后的重装」（install-manifest.json 的 remindChangedAt）时按它切开：主数只算改后的，
// 改前的只给一个每会话条数作对照。不切的话两套规则的数混在一起，量不出改了有没有用（#133，瘦身装机后报 3.9、实测 3.1）。
// 执行前拦下的（denied，如「G-04 shared-add」）单独数，不混进提醒的平均数。
function tallyHits(rows) {
  const by = {};
  const blocked = {};
  const sessions = new Set();
  for (const row of rows) {
    if (row.denied) {
      const e = (blocked[row.denied] ||= { times: 0, projects: new Set(), sessions: new Set() });
      e.times += 1;
      e.sessions.add(row.session);
      if (row.cwd) e.projects.add(path.basename(row.cwd));
      continue;
    }
    sessions.add(row.session);
    for (const id of row.ids || []) {
      const e = (by[id] ||= { matched: 0, reminded: 0, projects: new Set(), sessions: new Set() });
      e.matched += 1;
      if (row.cwd) e.projects.add(path.basename(row.cwd));
    }
    for (const id of row.reminded || []) {
      const e = (by[id] ||= { matched: 0, reminded: 0, projects: new Set(), sessions: new Set() });
      e.reminded += 1;
      e.sessions.add(row.session);
    }
  }
  const list = Object.entries(by).sort((x, y) => y[1].reminded - x[1].reminded || y[1].matched - x[1].matched);
  const total = list.reduce((n, [, e]) => n + e.reminded, 0);
  const blocks = Object.entries(blocked).sort((x, y) => y[1].times - x[1].times);
  return { list, total, sessions: sessions.size, perSession: (total / Math.max(sessions.size, 1)).toFixed(1), blocks };
}

// doctor 和每周整理共用命中行读取、时间窗口、重装切点及计数口径。
export function summarizeLessonHits({ dir, now }) {
  const since = now - 7 * 864e5;
  const rows = (readText(path.join(dir, 'lessons-hits.jsonl')) || '').split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line);
      const at = Date.parse(row.time);
      return Number.isFinite(at) && at >= since && at <= now ? [{ ...row, at }] : [];
    } catch {
      return [];
    }
  });
  const manifest = jsonOr(readText(path.join(dir, 'install-manifest.json')));
  // 旧版安装记录没有 remindChangedAt，退回上次安装时间（下次重装起就准了）
  const changed = Date.parse(manifest.remindChangedAt || manifest.installedAt);
  const cut = changed > since && changed <= now ? changed : null;
  const after = tallyHits(cut ? rows.filter(r => r.at >= cut) : rows);
  const before = cut ? tallyHits(rows.filter(r => r.at < cut)) : null;
  const day = ms => new Date(ms + 8 * 3600e3).toISOString().slice(5, 16).replace('T', ' '); // 北京时间
  // 两边共用的说明文字：主数前的「规则哪天重装后」抬头，和重装前的对照行（没有就是 null）
  const head = cut ? `提醒规则 ${day(cut)} 重装后（${((now - cut) / 864e5).toFixed(1)} 天）：` : '';
  const beforeLine = cut && before.sessions ? `重装前（同一窗口里的 ${((cut - since) / 864e5).toFixed(1)} 天，旧规则）：平均每会话 ${before.perSession} 条，只作对照` : null;
  return { since, cut, after, before, head, beforeLine };
}

function checkLessonHits({ now, dir }) {
  const { after, head, beforeLine } = summarizeLessonHits({ dir, now });
  const name = '近 7 天坑提醒';
  const detail = after.list.length
    ? [`${head}一共提醒 ${after.total} 次，${after.sessions} 个会话，平均每会话 ${after.perSession} 条`, after.list.map(([id, e]) => `${id} 提醒 ${e.reminded} 次（${e.sessions.size} 个会话）/ 匹配 ${e.matched} 次`).join('、')]
    : [`${head}没有命中（或 hook 还没装）`];
  if (after.blocks.length) detail.push(`执行前拦下：${after.blocks.map(([what, e]) => `${what} ${e.times} 次（${e.sessions.size} 个会话）`).join('、')}`);
  if (beforeLine) detail.push(beforeLine);
  return { name, status: 'info', detail };
}

// thinking-review 的两层（#35）：几个会话调用了 skill，几个真的发起了「思维评审｜」接力。跨模型审核暂停着的话在这里提一句。
export const HANDOFFS_FILE = home => path.join(home, 'Library', 'Application Support', 'app.postpane.mac', 'chatgpt', 'handoffs.json');

function checkThinkingReview({ now, dir, home, env }) {
  const since = now - 7 * 864e5;
  const rows = file =>
    (readText(path.join(dir, file)) || '').split('\n').flatMap(l => {
      try {
        const r = JSON.parse(l);
        return Date.parse(r.time) >= since ? [r] : [];
      } catch {
        return [];
      }
    });
  const judged = new Set(rows('skill-usage.jsonl').filter(r => /thinking-review$/.test(r.skill || '')).map(r => r.session));
  const handoffs = jsonOr(readText(env.POSTPANE_HANDOFFS || HANDOFFS_FILE(home)));
  const relayed = new Set((Array.isArray(handoffs) ? handoffs : []).filter(h => String(h.title || '').startsWith('思维评审｜') && Number(h.createdAt) >= since).map(h => h.claudeSession));
  const pause = readPause(path.join(dir, 'change-guard'));
  return {
    name: '近 7 天思维评审触发',
    status: 'info',
    detail: [
      ...(pause ? [`跨模型审核从 ${pause.since} 起暂停（${pause.reason}）：Claude 写的由另开的 Claude 审；常浩说恢复后跑 change-review.mjs resume`] : []),
      `调用 thinking-review 的会话 ${judged.size} 个，发起「思维评审｜」接力 ${relayed.size} 个`,
    ],
  };
}

function checkRepos({ config, run }) {
  return (config.repos || []).map(repo => {
    const name = `仓库 ${path.basename(repo)}`;
    const branch = config.mainBranch || 'main';
    const perm = s => /Operation not permitted|EPERM/i.test(s);
    if (config.fetch !== false) {
      const f = run('git', ['-C', repo, 'fetch', '--quiet', 'origin', branch], { timeout: 30000 });
      if (f.code !== 0)
        return { name, status: 'warn', detail: [perm(f.stderr) ? '没有权限读取这个目录（从 launchd 跑时见 G-05）' : `git fetch 失败：${f.stderr.trim().split('\n')[0]}`] };
    }
    const ahead = run('git', ['-C', repo, 'log', '--format=%h %s', `origin/${branch}..${branch}`]);
    if (ahead.code !== 0) return { name, status: 'warn', detail: [perm(ahead.stderr) ? '没有权限读取（G-05）' : `git log 失败：${ahead.stderr.trim().split('\n')[0]}`] };
    const commits = ahead.stdout.trim().split('\n').filter(Boolean);
    const dirty = run('git', ['-C', repo, 'status', '--porcelain']).stdout.trim().split('\n').filter(Boolean).length;
    const tail = dirty ? `；主目录有 ${dirty} 个没提交的改动` : '';
    if (commits.length)
      return { name, status: 'warn', detail: [`本地 ${branch} 比远端多 ${commits.length} 个提交，推之前按《工程流程》5.1 先列给常浩看${tail}`, ...commits.slice(0, 5)] };
    return { name, status: dirty ? 'info' : 'ok', detail: [`本地 ${branch} 没有未推的提交${tail}`] };
  });
}

// 仓库钩子（复盘 P6 2026-11-20；只留一份 #133）：查的是真生效没有，不只是配置字符串。
// - 项目目录下每个仓库的每个 worktree（git worktree list，含 .claude/worktrees 下的）：设了 core.hooksPath 的，
//   这个检出里得有那个目录、目录里的钩子得能执行，否则推送前、提交前检查悄悄不跑 → ✗；带钩子却没设 → ⚠（有意停用时可忽略）。
// - 转发找的共用实现（状态目录 runtime/git-hooks）不在 → ✗：所有转发仓库推送、提交都会被拦下。
// - 冻结项目（digital-twin projects.json 里 category 为「冻结」的条目，projects 和 inventory 都认；2026-12-02 起冻结项目移到 inventory）
//   只报会坏事的（上面两条），不报「还是旧副本」。
// 只读，不替你装。项目目录默认 ~/Documents/ChatGPT/个人/work，可用 doctor.json 的 workRoot 或 AGENT_KIT_WORK_ROOT 覆盖（同 weekly-review）；
// 名册默认 <项目目录>/digital-twin/projects.json，可用 doctor.json 的 projectsFile 覆盖。
export const FORWARD_MARK = 'runtime/git-hooks/';
const GIT_HOOKS = HOOK_NAMES;
// 有意少装钩子的仓库，只认这里登记的（常浩定过才登记，改要走 agent-kit 的 PR）；不让被查的仓库自己声明（#141 审查 P1-02）。
// 键是仓库 origin 的「所有者/仓库名」（不分大小写），值是这个仓库要装的入口。不按目录名认：别的仓库放进同名目录拿不到例外（#141 第 3 轮审查 P1-02）
export const HOOK_EXCEPTIONS = {
  // 2026-11-20 常浩定：digital-twin 只装 commit-msg，不装 pre-push（全量要好几分钟，靠 CI 和合并前跑；digital-twin docs/DECIDED.md 有登记）
  'natsukashii1997/digital-twin': ['commit-msg'],
};

// origin 地址 → 「所有者/仓库名」小写；认不出返回 null。三种写法分开认，从头到尾整串对上、主机名正好是 github.com 才算，
// 不从地址中间截 github.com（https://evil.example/path/github.com/x/y 这种不认，#141 审查 P1-02）：
//   https://github.com[:443]/<所有者>/<仓库>[.git][/]   ssh://git@github.com[:端口]/<所有者>/<仓库>[.git]   git@github.com:<所有者>/<仓库>[.git]
const ORIGIN_FORMS = [
  // https 只认默认端口：不写，或写明 :443（#141 审查 P2-10）
  /^https:\/\/github\.com(?::443)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i,
];
export function originSlug(url) {
  const text = String(url || '').trim();
  for (const re of ORIGIN_FORMS) {
    const m = text.match(re);
    if (m) return `${m[1]}/${m[2]}`.toLowerCase();
  }
  return null;
}

// 这个仓库要装的入口：origin 对得上登记的才按登记的，否则两个都要
export function wantedHooks(repo, run) {
  const out = run('git', ['-C', repo, 'remote', 'get-url', 'origin']);
  const slug = out.code === 0 ? originSlug(out.stdout) : null;
  return (slug && HOOK_EXCEPTIONS[slug]) || GIT_HOOKS;
}

function frozenRepos(file, home) {
  const data = jsonOr(readText(file), null);
  if (!data) return { set: new Set(), note: `读不到名册 ${file}，冻结项目按普通仓库查` };
  const expand = p => path.resolve(String(p || '').replace(/^~(?=\/|$)/, home));
  const entries = [...(data.projects || []), ...(data.inventory || [])];
  return { set: new Set(entries.filter(p => p.category === '冻结' && p.path).map(p => expand(p.path))) };
}

// git worktree list --porcelain → [{ path, branch }]，第一个是主检出；目录已经不在的跳过。
// 列不出来时返回 null：只查主检出会把别的 worktree 漏掉，调用方要报「查不全」（#141 审查 P2-02）
function worktrees(repo, run) {
  const out = run('git', ['-C', repo, 'worktree', 'list', '--porcelain']);
  if (out.code !== 0) return null;
  const list = [];
  for (const block of out.stdout.split('\n\n')) {
    const p = block.match(/^worktree (.+)$/m)?.[1];
    if (p && fs.existsSync(p)) list.push({ path: p, branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1] || '（分离头）' });
  }
  return list.length ? list : [{ path: repo, branch: '' }];
}

// 路径确实没了（被删掉）才算；没权限、读不出（EACCES、EPERM、EIO 等）不算，那是还在、只是有问题
const PATH_GONE = new Set(['ENOENT', 'ENOTDIR']);
function pathGone(p) {
  try {
    fs.statSync(p);
    return false;
  } catch (e) {
    return PATH_GONE.has(e.code);
  }
}

// 两个入口分别查：缺 pre-push 推送前不查，缺 commit-msg 修复提交不查「同类：」，哪个缺都是 ✗（#141 审查 P1-02）。
// wanted：这个仓库要装的入口，默认两个都要，HOOK_EXCEPTIONS 里登记过的按登记的；可执行位、旧副本也只看要装的（#141 审查 P2-07）
export function inspectGitHooks(hooksDir, wanted = GIT_HOOKS) {
  const hooks = GIT_HOOKS.filter(h => fs.existsSync(path.join(hooksDir, h)));
  const missing = wanted.filter(h => !hooks.includes(h));
  const notExec = hooks.filter(h => wanted.includes(h) && !(fs.statSync(path.join(hooksDir, h)).mode & 0o111));
  const forward = hooks.filter(h => (readText(path.join(hooksDir, h)) || '').includes(FORWARD_MARK));
  return { hooks, missing, notExec, forward, copies: hooks.filter(h => wanted.includes(h) && !forward.includes(h)) };
}

function checkRepoHooks({ config, env, home, run, dir }) {
  const name = '仓库钩子生效';
  const root = config.workRoot || env.AGENT_KIT_WORK_ROOT || path.join(home, 'Documents', 'ChatGPT', '个人', 'work');
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory());
  } catch {
    return [{ name, status: 'info', detail: [`没找到项目目录 ${root}，不查`] }];
  }
  const frozen = frozenRepos(config.projectsFile || path.join(root, 'digital-twin', 'projects.json'), home);
  const fail = [];
  const warn = [];
  const notes = frozen.note ? [frozen.note] : [];
  let checked = 0;
  let forwarders = 0;
  // 只认主仓库（.git 是目录）；项目目录里直接放着的 worktree（.git 是文件）由它的主仓库列出来
  const repos = entries.map(e => path.join(root, e.name)).filter(r => {
    try {
      return fs.statSync(path.join(r, '.git')).isDirectory();
    } catch {
      return false;
    }
  });
  for (const repo of repos) {
    const isFrozen = frozen.set.has(path.resolve(repo));
    const wanted = wantedHooks(repo, run);
    const noDir = [];
    const oldCopies = [];
    const list = worktrees(repo, run);
    if (!list) warn.push(`${path.basename(repo)}：git worktree list 跑不起来，只查了主检出，别的 worktree 没查（查不全）`);
    // 别的会话随时在建、删自己的 worktree：列出来时还在、查到一半没了的，这处的结果整个不算（它已经不存在，没有钩子要查），
    // 不能让一处的 ENOENT 把整个体检和每周汇总带崩，也不能把「读不出」「目录不在」「没有钩子」误报成钩子问题。
    // 每处先记在 out 里，查完再确认目录还在才并进总账；只认 ENOENT、ENOTDIR 是「没了」（没权限读不算），
    // 吞掉的异常也只限这两种，别的错照旧抛。主检出（i === 0）不走这条。
    (list || [{ path: repo, branch: '' }]).forEach((wt, i) => {
      const out = { warn: [], fail: [], noDir: [], oldCopies: [], checked: 0, forwarders: 0 };
      let err = null;
      try {
        checkOne(wt, i, out);
      } catch (e) {
        err = e;
      }
      if (i > 0 && (!err || PATH_GONE.has(err.code)) && pathGone(wt.path)) return;
      if (err) throw err;
      warn.push(...out.warn);
      fail.push(...out.fail);
      noDir.push(...out.noDir);
      oldCopies.push(...out.oldCopies);
      checked += out.checked;
      forwarders += out.forwarders;
    });
    function checkOne(wt, i, out) {
      const { warn, fail, noDir, oldCopies } = out;
      const rel = path.relative(fs.realpathSync(repo), fs.realpathSync(wt.path));
      const label = i === 0 ? path.basename(repo) : `${path.basename(repo)} 的 worktree ${rel.startsWith('..') ? wt.path : rel}（${wt.branch}）`;
      // --path：和 git 自己一样展开 ~/（#141 审查）
      // 退出码 1 是没设；别的非零是读不出来，不能当成没设（#141 审查 P2-02）
      const cfg = run('git', ['-C', wt.path, 'config', '--path', 'core.hooksPath']);
      if (cfg.code !== 0 && cfg.code !== 1) return warn.push(`${label}：读不出 core.hooksPath（退出码 ${cfg.code}），这处没查（查不全）`);
      const hp = cfg.code === 0 ? cfg.stdout.trim() : '';
      if (!hp) {
        // 带钩子却没设：只看主检出，worktree 跟着主仓库的配置走
        if (i === 0 && GIT_HOOKS.some(h => fs.existsSync(path.join(wt.path, 'scripts', 'hooks', h))))
          warn.push(`${label}：带了 scripts/hooks 却没设 core.hooksPath，推送前、提交前检查不跑（有意停用时可忽略）。装：git -C "${wt.path}" config core.hooksPath scripts/hooks`);
        return;
      }
      out.checked += 1;
      const hooksDir = path.resolve(wt.path, hp);
      if (hp === '/dev/null') return warn.push(`${label}：core.hooksPath 指向 /dev/null，钩子停用了（有意停用时可忽略）`);
      if (!fs.existsSync(hooksDir) || !fs.statSync(hooksDir).isDirectory()) return noDir.push(i === 0 ? '主检出' : label.slice(path.basename(repo).length + ' 的 worktree '.length));
      const h = inspectGitHooks(hooksDir, wanted);
      if (!h.hooks.length) return fail.push(`${label}：core.hooksPath=${hp}，目录里没有 pre-push 和 commit-msg，钩子不跑`);
      if (h.missing.length) fail.push(`${label}：core.hooksPath=${hp}，目录里缺 ${h.missing.join('、')}，${h.missing.includes('pre-push') ? '推送前不查规则、不跑测试' : '修复提交不查「同类：」'}`);
      if (h.notExec.length) fail.push(`${label}：${h.notExec.join('、')} 没有可执行位，git 会跳过它（chmod +x "${hooksDir}/${h.notExec[0]}"）`);
      out.forwarders += h.forward.length;
      // 旧副本：主检出单列一行；别的 worktree 按仓库合成一行（从那里推送、提交跑的还是旧版，#141 审查 P2-07）
      if (i > 0 && !isFrozen && h.copies.length) oldCopies.push(label.slice(path.basename(repo).length + ' 的 worktree '.length));
      if (i === 0 && !isFrozen && (h.copies.length || fs.existsSync(path.join(wt.path, 'scripts', 'check-rules.mjs'))))
        warn.push(`${label}：${[...h.copies, ...(fs.existsSync(path.join(wt.path, 'scripts', 'check-rules.mjs')) ? ['scripts/check-rules.mjs'] : [])].join('、')} 还是仓库自己的副本，没换成转发到 agent-kit 共用实现（#133）`);
    }
    if (oldCopies.length)
      warn.push(`${path.basename(repo)}：${oldCopies.length} 处 worktree 的钩子还是仓库自己的旧副本，从那里推送、提交跑的是旧版：${oldCopies.slice(0, 3).join('、')}${oldCopies.length > 3 ? ` 等 ${oldCopies.length} 处` : ''}（用完的可以清掉，还要用的先变基到 main）`);
    // 同一仓库里设了 core.hooksPath、检出里却没有那个目录的，合成一行：多是钩子进 main 之前开的旧 worktree，从那里推送、提交都不查
    if (noDir.length)
      fail.push(`${path.basename(repo)}：${noDir.length} 处检出设了 core.hooksPath，检出里却没有那个目录，钩子不跑：${noDir.slice(0, 3).join('、')}${noDir.length > 3 ? ` 等 ${noDir.length} 处` : ''}${noDir.includes('主检出') ? '' : '（都是 worktree：用完的可以清掉，还要用的先变基到 main）'}`);
  }
  // 共用实现：转发找的就是这几样
  const rt = path.join(dir, 'runtime', 'git-hooks');
  const missing = ['pre-push', 'commit-msg', 'pre-push.mjs', 'commit-msg.mjs', 'check-rules.mjs', 'doc-refs.mjs', 'config.mjs'].filter(f => !fs.existsSync(path.join(rt, f)));
  const rtNotExec = GIT_HOOKS.filter(f => !missing.includes(f) && !(fs.statSync(path.join(rt, f)).mode & 0o111));
  // 有仓库在用转发时才是 ✗（它们的推送、提交真会被拦下）；还没有仓库用转发时只提醒，免得体检一直报 ✗ 被当成噪音（#141 审查）
  if (missing.length || rtNotExec.length)
    (forwarders ? fail : warn).unshift(`运行目录 ${rt} ${missing.length ? `缺 ${missing.join('、')}` : `里 ${rtNotExec.join('、')} 没有可执行位`}：${forwarders ? `转发到这里的 ${forwarders} 个钩子推送、提交都会被拦下` : '还没有仓库用转发，换上转发前要装好'}。装法：在 agent-kit 主目录、main 上跑 node tools/install.mjs --apply`);
  const results = [];
  const status = fail.length ? 'fail' : warn.length ? 'warn' : 'ok';
  results.push({
    name,
    status,
    detail: status === 'ok' ? [`${checked} 处设了 core.hooksPath 的检出都能跑，其中转发 ${forwarders} 个；共用实现在 ${rt}`, ...notes] : [...fail, ...warn, ...notes],
  });
  const ci = checkCiRefs(entries.map(e => path.join(root, e.name)).filter(r => !frozen.set.has(path.resolve(r))), run);
  if (ci) results.push(ci);
  return results;
}

export const FIXED_REF = /^[0-9a-f]{40}$/;

// CI 上要跑规则检查的仓库检出 agent-kit 的固定提交（#133）。那个提交里的共用实现和本仓库当前的不一样时，本机推送前查的和 CI 查的不是同一版
function checkCiRefs(repos, run) {
  const used = [];
  for (const repo of repos) {
    const wf = path.join(repo, '.github', 'workflows');
    if (!fs.existsSync(wf)) continue;
    for (const f of fs.readdirSync(wf).filter(f => /\.ya?ml$/.test(f))) {
      for (const c of agentKitCheckouts(readText(path.join(wf, f)) || '')) used.push({ repo: path.basename(repo), file: `.github/workflows/${f}`, ...c });
    }
  }
  if (!used.length) return null;
  const name = 'CI 用的共用规则检查版本';
  const noRef = used.filter(u => !u.ref);
  const files = ['git-hooks/check-rules.mjs', 'git-hooks/doc-refs.mjs', 'git-hooks/config.mjs'];
  const stale = [];
  // ref 只认完整提交号（常浩 2026-11-29 定，#141 审查 P2-08）：分支会跟着动；标签名固定，GitHub 上也能被删了重建、指到别的提交，
  // 本机比的那版就不是 CI 跑的那版。提交号不会变，不用联网核对。
  // 40 位十六进制不一定是提交：tree 对象号也能 git show <号>:<文件>，内容比得上，CI 却检出不了，所以先查对象类型（#141 审查 P2-11）。
  // 只认 git 输出的小写写法：大写本机 git 认，CI 的 checkout 认不认没核实过，按不认报
  for (const u of used.filter(u => u.ref)) {
    const where = `${u.repo}（${u.file}）检出 agent-kit 用的 ref「${u.ref}」`;
    if (!FIXED_REF.test(u.ref)) {
      stale.push(/^[0-9a-f]{40}$/i.test(u.ref) ? `${where}有大写字母：改成 git rev-parse 输出的小写写法` : `${where}不是完整提交号：分支和标签都可能被移动，改成 40 位提交号`);
      continue;
    }
    const type = run('git', ['-C', KIT, 'cat-file', '-t', u.ref]);
    if (type.code !== 0) {
      stale.push(`${where}在本机 agent-kit 里找不到：提交号写错，或本机没拉到这个提交（先 git -C "${KIT}" fetch 再查）`);
      continue;
    }
    if (type.stdout.trim() !== 'commit') {
      stale.push(`${where}是 ${type.stdout.trim()} 对象，不是提交：CI 检出不了，改成提交号（git rev-parse 某个提交得到的那个）`);
      continue;
    }
    const diff = files.filter(f => {
      const r = run('git', ['-C', KIT, 'show', `${u.ref}:${f}`]);
      return r.code !== 0 || r.stdout !== readText(path.join(KIT, f));
    });
    if (diff.length) stale.push(`${u.repo}（${u.file}）用 agent-kit ${u.ref}：${diff.join('、')} 和本仓库当前的不一样（取不到也算）。本机推送前查的和 CI 查的不是同一版：把这个仓库 CI 的 ref 改成 agent-kit main 当前的完整提交号`);
  }
  for (const u of noRef) stale.push(`${u.repo}（${u.file}）检出 agent-kit 没写 ref：用的是默认分支的最新版，本机推送前查的和 CI 查的对不上时看不出来。写成完整提交号`);
  return stale.length ? { name, status: 'warn', detail: stale } : { name, status: 'ok', detail: [`${used.map(u => `${u.repo} 用 ${u.ref}`).join('、')}，和本仓库当前的共用实现一致`] };
}

// workflow 里检出 agent-kit 的每一步：{ repository（所有者/agent-kit）, ref（没写给 null）}。同一步 with: 里键的顺序随意，中间夹别的键也认（#141 审查）
export function agentKitCheckouts(text) {
  const lines = text.split('\n');
  const indent = l => l.match(/^\s*/)[0].length;
  const refs = [];
  lines.forEach((l, i) => {
    const repo = l.match(/^\s*repository:\s*['"]?([\w.-]+\/agent-kit)['"]?\s*(#.*)?$/);
    if (!repo) return;
    const n = indent(l);
    let a = i;
    let b = i;
    while (a > 0 && lines[a - 1].trim() && indent(lines[a - 1]) === n) a -= 1;
    while (b < lines.length - 1 && lines[b + 1].trim() && indent(lines[b + 1]) === n) b += 1;
    const ref = lines.slice(a, b + 1).map(x => x.match(/^\s*ref:\s*['"]?([\w./-]+)/)).find(Boolean);
    refs.push({ repository: repo[1], ref: ref ? ref[1] : null });
  });
  return refs;
}

// 合并了没拉（复盘评审「合并了 ≠ 生效了」，#163）：项目目录下各仓库的主目录落后远端 main 几个提交。
// 从主目录运行的仓库（skill 链接、常驻任务）落后就是合并了没生效。不联网，按上次 fetch 的远端引用算；只读，不替你拉。
function checkMainBehind({ config, env, home, run }) {
  const name = '合并了没拉';
  const root = config.workRoot || env.AGENT_KIT_WORK_ROOT || path.join(home, 'Documents', 'ChatGPT', '个人', 'work');
  const branch = config.mainBranch || 'main';
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'));
  } catch {
    return { name, status: 'info', detail: [`没找到项目目录 ${root}，不查`] };
  }
  const isMainCheckout = r => {
    try {
      return fs.statSync(path.join(r, '.git')).isDirectory();
    } catch {
      return false;
    }
  };
  const repos = entries.map(e => path.join(root, e.name)).filter(isMainCheckout);
  const behind = [];
  const unknown = [];
  for (const r of repos) {
    const out = run('git', ['-C', r, 'rev-list', '--count', `${branch}..origin/${branch}`]);
    const n = Number(out.stdout.trim());
    if (out.code === 0 && out.stdout.trim() !== '' && Number.isInteger(n)) {
      if (n > 0) behind.push({ r, n });
      continue;
    }
    // 不猜原因：有报错就带上第一行，没有就只说没拿到结果
    const why = (out.stderr || '').trim().split('\n')[0].slice(0, 80);
    unknown.push(`${path.basename(r)}（${why || '没拿到结果'}）`);
  }
  const tail = unknown.length ? [`查不了的仓库：${unknown.join('；')}`] : [];
  // 只有纳入检查的仓库全都查到了、而且都不落后，才给 ✓；有一个查不了就只给提示
  if (!behind.length) return { name, status: unknown.length ? 'info' : 'ok', detail: [`${repos.length - unknown.length} 个仓库的主目录都不落后远端 ${branch}（按上次 fetch 算）`, ...tail] };
  behind.sort((a, b) => b.n - a.n);
  return {
    name,
    status: 'info',
    detail: [
      `${behind.length} 个仓库的主目录落后远端 ${branch}（按上次 fetch 算）。从主目录运行的仓库落后，就是合并了没生效；拉不拉按《工程流程》第 5 节：`,
      ...behind.map(({ r, n }) => `  ${path.basename(r)}：落后 ${n} 个提交`),
      ...tail,
    ],
  };
}

export function runDoctor(deps = {}) {
  const env = deps.env || process.env;
  const home = deps.home || os.homedir();
  const ctx = {
    env,
    home,
    run: deps.run || defaultRun,
    now: deps.now ?? Date.now(),
    dir: deps.dir || stateDir(env, deps.platform || process.platform, home),
    config: deps.config || {},
  };
  return [
    ...checkHooks(ctx),
    ...checkGlobalInstructions(ctx),
    checkAutoMemory(ctx),
    checkPostpaneIdentity(ctx),
    checkLessonHits(ctx),
    checkThinkingReview(ctx),
    ...checkRepos(ctx),
    ...checkRepoHooks(ctx),
    checkMainBehind(ctx),
  ];
}

export function formatReport(results, startedAt) {
  const lines = [`开始 ${startedAt}`];
  for (const r of results) {
    lines.push(`${MARK[r.status]} ${r.name}`);
    for (const d of r.detail) lines.push(`    ${d}`);
  }
  const n = s => results.filter(r => r.status === s).length;
  lines.push(`合计：✓${n('ok')} ⚠${n('warn')} ✗${n('fail')}`);
  return lines;
}

function main(argv = process.argv.slice(2)) {
  const startedAt = new Date().toISOString();
  const dir = stateDir();
  const cfgIdx = argv.indexOf('--config');
  const cfgFile = cfgIdx >= 0 ? argv[cfgIdx + 1] : path.join(dir, 'doctor.json');
  let config = {};
  const cfgText = readText(cfgFile);
  if (cfgText) config = JSON.parse(cfgText);
  else if (cfgIdx >= 0) throw new Error(`读不到配置 ${cfgFile}`);
  const results = runDoctor({ config, dir });
  const code = results.some(r => r.status === 'fail') ? 1 : 0;
  if (argv.includes('--json')) console.log(JSON.stringify({ startedAt, config: cfgText ? cfgFile : null, results, exit: code }, null, 2));
  else console.log([...formatReport(results, startedAt), cfgText ? `配置：${cfgFile}` : `没有配置文件（${cfgFile}），只做了内置检查；样例见 tools/doctor.example.json`].join('\n'));
  if (!argv.includes('--no-save')) {
    const out = path.join(dir, 'doctor');
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, `doctor-${startedAt.replace(/[-:]/g, '').slice(0, 13)}.txt`);
    fs.writeFileSync(file, `${[...formatReport(results, startedAt), `exit ${code}`].join('\n')}\n`);
    const old = fs.readdirSync(out).filter(f => f.startsWith('doctor-')).sort().slice(0, -60);
    for (const f of old) fs.rmSync(path.join(out, f));
  }
  return code;
}

if (isEntry(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`体检中断：${err.message}`);
    process.exitCode = 2;
  }
}
