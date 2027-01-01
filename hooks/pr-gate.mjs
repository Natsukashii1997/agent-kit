#!/usr/bin/env node
// PR 正文检查和开 PR 之后的步骤（agent-kit#326）。只在命令里真有 gh pr 时启动（设置里的 if 条件）。
// 来由：近 30 天合并的 409 个 PR，73 个正文第一行不是 `Closes #`，75 个没有「测试」一栏；规则写在《工程流程》里，那份文档读完整的会话不到 5%。
//   PreToolUse：gh pr create、改正文的 gh pr edit，正文按仓库自己的 PR 模板核对：模板第一行是 Closes # 的要写真实的 issue 号，
//     模板里每个二级标题都要有、都要有内容。标准只在模板里，这里不另写一份。仓库没有模板的不管；
//     模板第一行不是 Closes # 的（别人的开源仓库）只查标题，不查分支名，也不给下一步。
//     开 PR 的分支名也在这时查：建分支时不查，30 天里 1,407 次建分支有 10% 不合命名，多数是验证用的临时分支。
//   PostToolUse：PR 开成了，把接下来的几步给主会话：审查、改动清单、交合并、装机，和哪些要先问常浩。
//     子 agent 开的 PR 不给：合并和装机由派它的会话决定。
// 正文写在变量里、别的脚本里，读不到的不拦。出任何错都放行（退出 0），原因写到 stderr。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, once, parseJson, readStdin, readings, segments, splitHeredocs, substitutions } from './lib/common.mjs';

const quiet = fn => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const VALUE_FLAGS = new Set(['--title', '-t', '--base', '-B', '--head', '-H', '--repo', '-R', '--label', '-l', '--assignee', '-a', '--reviewer', '-r', '--milestone', '-m', '--project', '-p', '--template', '-T', '--recover']);

// 命令里的每一条 gh pr create / edit：{ action, dir, body, given }。given：给没给正文；body：读得到的正文，读不到是 null。
// 写在命令替换里的也算（url=$(gh pr create …)），一层层往里看；heredoc 正文在最外层就拆走了，往里传（#344）
const isPr = t => path.basename(t[0] || '') === 'gh' && t[1] === 'pr' && ['create', 'new', 'edit'].includes(t[2]);
export function prCommands(command, cwd = process.cwd(), docs = null, depth = 0) {
  const { text, bodies } = docs ? { text: command, bodies: docs } : splitHeredocs(command);
  const found = [];
  let dir = cwd;
  const at = p => path.resolve(dir, p.replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, os.homedir()));
  // 同一条命令里先用 heredoc 写文件、再拿它当正文的，这时文件还没写出来，直接看 heredoc
  const written = file => bodies.findLast(b => {
    const m = b.opener.match(/(?:>\s*|\btee\s+(?:-a\s+)?)(['"]?)([^\s'"<>|;&]+)\1/);
    return m && at(m[2]) === at(file);
  })?.body;
  const fromFile = file => (/\$(?!\{?HOME\b)/.test(file) ? null : written(file) ?? quiet(() => fs.readFileSync(at(file), 'utf8')));
  for (const seg of segments(text)) {
    if (depth < 8) for (const inner of substitutions(seg)) found.push(...prCommands(inner, dir, bodies, depth + 1));
    const all = readings(seg);
    const t = all.find(isPr) ?? all[0];
    if (t[0] === 'cd' && t[1]) dir = at(t[1]);
    if (!isPr(t)) continue;
    const out = { action: t[2] === 'edit' ? 'edit' : 'create', dir, given: false, body: null, head: null };
    for (let i = 3; i < t.length; i++) {
      const [, flag, inline] = t[i].match(/^(--?[\w-]+)(?:=([\s\S]*))?$/) || [];
      if (!flag) continue;
      if (VALUE_FLAGS.has(flag)) {
        const value = inline ?? t[++i];
        if (flag === '--head' || flag === '-H') out.head = value ?? null;
        continue;
      }
      if (!['--body', '-b', '--body-file', '-F'].includes(flag)) continue;
      const value = inline ?? t[++i] ?? '';
      out.given = true;
      if (flag === '--body-file' || flag === '-F') out.body = value === '-' ? bodies.find(b => /\bgh\s+pr\b/.test(b.opener))?.body ?? null : fromFile(value);
      else {
        const here = value.match(/^\s*\$\(\s*cat\s+<<-?\s*(['"]?)(\w+)\1/);
        const file = value.match(/^\s*\$\(\s*(?:cat\s+|<\s*)(['"]?)([^<>)'"]+)\1\s*\)\s*$/);
        if (here) out.body = bodies.find(b => new RegExp(`<<-?\\s*['"]?${here[2]}\\b`).test(b.opener))?.body ?? null;
        else if (file) out.body = fromFile(file[2].trim());
        else out.body = /\$[\w({]|`/.test(value) && !/\n/.test(value) ? null : value;
      }
    }
    found.push(out);
  }
  return found;
}
export const prCommand = (command, cwd) => prCommands(command, cwd)[0] ?? null;

const bare = s => s.replace(/<!--[\s\S]*?-->/g, '').trim();
const first = s => bare(s).split('\n').find(l => l.trim())?.trim() || '';
// 二级标题 → 内容（去掉注释）
function sections(text) {
  const out = new Map();
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) out.set((cur = h[1]), '');
    else if (cur) out.set(cur, `${out.get(cur)}${line}\n`);
  }
  return new Map([...out].map(([k, v]) => [k, bare(v)]));
}
// 标题比对只看主干：「遗留 / 范围外发现」和「遗留」「遗留与范围外发现」算同一栏
const stem = h => h.replace(/[（(].*$/, '').split(/[\/、与和｜|]/)[0].replace(/\s+/g, '');

export function bodyProblems(body, template) {
  const out = [];
  if (/^Closes #/i.test(first(template)) && !/^Closes\s+(?:[\w.-]+\/[\w.-]+)?#\d+/i.test(first(body))) out.push('第一行要写「Closes #<真实的 issue 号>」（没有 issue 先开一张；一张 issue 分几个 PR 做的，给拆出去的部分各开一张）');
  const have = sections(body);
  for (const h of sections(template).keys()) {
    const hit = [...have].find(([k]) => stem(k).startsWith(stem(h)) || stem(h).startsWith(stem(k)));
    if (!hit) out.push(`缺「## ${h}」一栏`);
    else if (!hit[1]) out.push(`「## ${hit[0]}」是空的，没有就写「无」或「不涉及」`);
  }
  return out;
}

export function templateOf(dir) {
  const top = quiet(() => execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim());
  if (!top) return null;
  for (const f of ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'pull_request_template.md']) {
    const text = quiet(() => fs.readFileSync(path.join(top, f), 'utf8'));
    if (text) return { file: path.join(top, f), text };
  }
  return null;
}

const BRANCH = /^(?:claude|codex|hermes|agent|paios)\//;
const ours = template => /^Closes #/i.test(first(template.text));
export function branchProblem(cmd, template) {
  if (cmd.action !== 'create' || !ours(template)) return null;
  const name = cmd.head?.replace(/^[^:]*:/, '') || quiet(() => execFileSync('git', ['-C', cmd.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim());
  if (!name || name === 'HEAD' || /\$/.test(name) || BRANCH.test(name)) return null;
  if (/^(?:main|master)$/.test(name)) return `现在在 ${name} 上，不能从它开 PR：先 git switch -c claude/<issue号>-<短名>（Codex 用 codex/，Hermes 用 hermes/），提交后 git push -u origin <新名>`;
  return `分支名 ${name} 要改成 claude/<issue号>-<短名>（Codex 用 codex/，Hermes 用 hermes/）：git branch -m <新名>，git push -u origin <新名>`;
}

export function check(d) {
  const templates = once(templateOf);
  for (const cmd of prCommands(d.tool_input?.command || '', d.cwd)) {
    const out = checkOne(cmd, templates);
    if (out) return out;
  }
  return null;
}
function checkOne(cmd, templates) {
  if (cmd.action === 'edit' && !cmd.given) return null;
  const template = templates(cmd.dir);
  if (!template) return null;
  const branch = branchProblem(cmd, template);
  const problems = !cmd.given ? ['没给正文'] : cmd.body === null ? [] : bodyProblems(cmd.body, template.text);
  if (!problems.length) return branch ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: branch } } : null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `PR 正文没写全：${problems.join('；')}。照 ${template.file} 补齐再开。正文是所有者事后了解这次改动的入口，一分钟能读完，长日志放链接。${branch ? `另外，${branch}` : ''}` } };
}

export const nextSteps = (repo, pr) => `PR 开好了：${repo}#${pr}。这次任务写明只让开 PR、不让合并或装机的，到这里为止。其余的接着往下做，不用再问：
1. 派没参与写代码的子 agent 审查。看什么、怎么收尾由审查闸写进简报，未决 P0/P1 清零就停。
2. 有代码或测试改动的，提交推完后跑 node ~/Documents/ChatGPT/个人/work/agent-kit/tools/change-review.mjs pr 写改动清单。
3. 交合并：/usr/bin/python3 ~/.hermes/scripts/merge_act.py auto ${repo}#${pr}@<完整 HEAD> --wait，放后台跑，它等 CI 过了当场合；照它的输出办，说结果不明的不重试，原样告诉常浩。
4. 合上后主目录 git pull --ff-only，要装机、发布的做完，在真环境核实；出错先退回上一版再报告。
先停下请常浩回「合并」的：这个改动、合并或装机之后会自动发生的事里，有删数据、停服、花钱、给别人发消息、新建或轮换密钥、改权限（含转公开）、写真实业务数据；或者还有等他定的事。`;

export function after(d) {
  if (d.agent_id) return null;
  const cmd = prCommands(d.tool_input?.command || '', d.cwd).find(c => c.action === 'create');
  const said = typeof d.tool_response === 'string' ? d.tool_response : `${d.tool_response?.stdout || ''}\n${d.tool_response?.stderr || ''}`;
  const url = cmd && said.match(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/);
  const template = url && templateOf(cmd.dir);
  return template && ours(template) ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: nextSteps(url[1], url[2]) } } : null;
}

export const run = d => (d?.tool_name !== 'Bash' ? null : d.hook_event_name === 'PostToolUse' ? after(d) : check(d));

if (isEntry(import.meta.url)) {
  try {
    const out = run(parseJson(readStdin()));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stderr.write(`agent-kit pr-gate 出错，本次未检查：${err.message}\n`);
  }
  process.exitCode = 0;
}
