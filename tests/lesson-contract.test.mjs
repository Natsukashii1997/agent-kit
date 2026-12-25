// 用真实 LESSONS 源和钩子的最终输出取证。以下字符串只作匹配输入，不运行其中的命令。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LESSONS_FILE, parseLessons, findHits, formatReminder, run } from '../hooks/lessons-remind.mjs';

const source = readFileSync(LESSONS_FILE, 'utf8');
const cards = parseLessons(source);
const active = cards.filter(c => c.triggers?.length);
const byId = new Map(cards.map(c => [c.id, c]));

test('经验卡按原文定位，编号不重复，旧编号只指向已有的独立条目', () => {
  const heads = [...source.matchAll(/^## (G-\d+)\s+/gm)].map(m => m[1]);
  assert.deepEqual(heads, cards.map(c => c.id));
  assert.equal(byId.size, cards.length);
  for (const c of cards) {
    assert.ok(source.split('\n')[c.line - 1].startsWith('## ' + c.id + ' '), c.id);
    if (c.status !== '并入') continue;
    assert.ok(byId.has(c.mergedInto), c.id);
    assert.notEqual(byId.get(c.mergedInto).status, '并入', c.id);
    assert.deepEqual(c.triggers, [], c.id);
  }
});

test('每张有触发词的卡都显示来自本卡的做法，不能只给标题、切断代码或截断括号', () => {
  assert.ok(active.length > 0);
  const lines = source.split('\n');
  for (const c of active) {
    const stop = cards[cards.indexOf(c)+1]?.line - 1;
    const body = lines.slice(c.line, Number.isFinite(stop) ? stop : undefined);
    const pos = body.findIndex(line => line.startsWith('- 正确做法：'));
    assert.ok(pos >= 0, c.id);
    const inline = body[pos].slice('- 正确做法：'.length).trim();
    const nested = body.slice(pos+1).find(s => s.trim())?.match(/^\s+(?:[-*]|\d+[.)、])\s+(.+)/)?.[1]?.trim();
    assert.ok(c.fix?.trim(), c.id + ' 做法被漏读');
    assert.equal(c.fix, inline || nested, c.id + ' 做法串到了别的字段');
    const shown = formatReminder([c], 'LESSONS.md').split('第 '+c.line+' 行）：')[1]?.trim();
    assert.ok(shown && c.fix.startsWith(shown), c.id + ' 未送出本卡做法');
    assert.equal((shown.match(/`/g) || []).length % 2, 0, c.id);
    assert.equal((shown.match(/（/g) || []).length, (shown.match(/）/g) || []).length, c.id);
    assert.doesNotMatch(shown, /(?:…|\.\.\.)$/u, c.id + ' 应保留完整意思');
  }
});

// 给每张已启用卡一条具体输入，不由触发词列表反推期待结果。新卡应同时增加一条输入。
const examples = {
  'G-01':'/tmp/demo','G-02':'row.created.slice(0,16)','G-04':'git add -A','G-05':'LaunchAgents',
  'G-07':'createServer()','G-08':'set -eu','G-11':'new KeyboardEvent()','G-12':'sleep 7200',
  'G-13':'model_cooldowns','G-14':'hermes cron rm probe','G-17':'WKWebView','G-18':'launchctl bootout',
  'G-19':'EnvironmentVariables','G-20':'DarkWake','G-24':'governor_evict','G-25':'stopped responding',
  'G-26':'approval_mode','G-27':'auth login','G-28':'const claude = 1','G-29':'故意改坏',
  'G-30':'set_timeout','G-31':'reload_preferences','G-32':'pkill -f','G-33':'evaluateJavaScript',
  'G-34':'class FakeRuntime','G-35':'runtime.sendMessage','G-36':'prompt-textarea','G-37':'cghidEventTap',
  'G-38':'resolvingSymlinksInPath','G-39':'allocatedSize','G-40':'验红','G-41':'trashItem(at: target)',
  'G-42':'ps eww','G-43':'ou_999bbb','G-44':'@font-face','G-45':'spawnSync(bin, args, { cwd })',
  'G-46':'core.hooksPath','G-50':'ProcessType','G-51':'--append-system-prompt-file','G-52':'userDataDir',
  'G-53':'APP_DATA_DIR=/tmp/x /Applications/Demo.app/Contents/MacOS/Demo','G-54':'globalThis.chrome = {}',
  'G-55': "const inUse = processes.includes('Google Chrome.app/Contents/MacOS');", // 只认进程，提醒但不拦；拦的写法见 formal-chrome.test.mjs
};
test('真实卡片经工具输入送到提醒出口。文档编辑不触发，提醒不放行也不拒绝', () => {
  assert.deepEqual(Object.keys(examples).sort(), active.map(c => c.id).sort());
  const prev = process.env.AGENT_KIT_NO_LOG;
  try {
    process.env.AGENT_KIT_NO_LOG = '1';
    for (const [id, content] of Object.entries(examples)) {
      const write = file_path => ({tool_name:'Write',cwd:'/fixture/repo',tool_input:{file_path,content}});
      const request = write('/fixture/repo/sample.js');
      assert.ok(findHits(cards, request).some(h => h.entry.id === id), id);
      assert.equal(run(write('/fixture/repo/sample.md'), source), '', id);
      const ctx = JSON.parse(run(request,source)).hookSpecificOutput;
      assert.equal(ctx.permissionDecision, undefined);
      assert.equal(ctx.hookEventName, 'PreToolUse');
      assert.ok(ctx.additionalContext.includes('- ' + id + ' '), id);
      assert.ok(ctx.additionalContext.includes('第 ' + byId.get(id).line + ' 行）：'), id);
    }
  } finally {
    if (prev === undefined) delete process.env.AGENT_KIT_NO_LOG;
    else process.env.AGENT_KIT_NO_LOG = prev;
  }
});
