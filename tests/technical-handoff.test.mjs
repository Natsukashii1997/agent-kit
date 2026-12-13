import test from 'node:test';
import assert from 'node:assert/strict';
import {run} from '../hooks/wrapup-guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home=()=>fs.mkdtempSync(path.join(os.tmpdir(),'stop-offload-'));
function check(t,status,next,done='代码已改，没跑测试',once=false){
 const dir=home();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const f=path.join(dir,'turn.jsonl');fs.writeFileSync(f,JSON.stringify({type:'user',message:{content:'只交代码和说明'}}));
 const text='**本次完成**：'+done+'\n**当前状态**：〔'+status+'〕技术验证未完成\n**下一步**：'+next;
 return run({last_assistant_message:text,transcript_path:f,stop_hook_active:once},{AGENT_KIT_NO_LOG:'1',AGENT_KIT_STATE_DIR:dir});
}
test('没有执行条件时不交给本人跑命令，Stop 最多提示一次',t=>{
 for(const next of ['你在本目录用 node 跑几组用例','你在本地工作副本跑一下项目的测试','你（或下一个能跑命令的会话）在本工作副本里写用例跑一遍']){
  assert.equal(check(t,'等你操作',next)?.decision,'block');assert.equal(check(t,'等你操作',next,undefined,true),null);
 }
});
test('验收、登录、否定、受阻和引用不打回，明确没跑测试又声称结束时提醒',t=>{
 assert.equal(check(t,'已结束','本任务已结束。')?.decision,'block');
 for(const next of ['你在桌面登录后由执行方跑测试','你看证据验收','不用你跑测试','不需要你在本机运行测试','稍后本人查看结果'])assert.equal(check(t,'等你操作',next),null);
 assert.equal(check(t,'受阻','由能执行命令的环境补验'),null);
 assert.equal(check(t,'已结束','本任务已结束。','修复了「没跑测试」误报，回归通过'),null);
});
test('不混淆测试版应用与测试命令，运行措辞也适用',t=>{
 assert.equal(check(t,'等你操作','请你运行测试版应用'),null);
 assert.equal(check(t,'等你操作','请你运行「npm test」')?.decision,'block');
 for(const done of ['没有运行测试','还没跑自动化测试'])assert.equal(check(t,'已结束','结束',done)?.decision,'block');
});
test('带环境和对象的代跑要求，与本人解锁环境后执行方继续分开',t=>{
 for(const msg of ['你在工作副本跑这个项目的解析测试','你在能执行命令的环境里，用重放记录喂给 `parse` 跑一遍','你或下一个能跑命令的会话，用 node 跑三种情况']){
   assert.equal(check(t,'等你操作',msg)?.decision,'block');
 }
 for(const msg of ['你在能执行命令的机器上登录，由执行方跑一遍','你只需验收，我用 node 跑测试','你在机器上授权后由助手跑测试','你在命令行不用跑测试','你在测试环境打开页面看一下','请你在本机运行测试版应用'])assert.equal(check(t,'等你操作',msg),null);
});

test('AK291-P1-01 代跑不随状态、引号或前面的登录动作消失', t => {
  for (const status of ['等你操作','受阻','已结束','后台进行中','等你决定']) {
    for (const next of ['请你在本机跑 `npm test`', '请你在测试环境用 node 跑一下项目的测试',
      '请你在本机用 node 跑一下项目测试', '你登录后运行「node --test」', '请你授权后运行测试',
      '请你解锁。请你在终端里执行 “npm test”', '你只需在本机执行 npm test', '请你运行「npm test」']) {
      const r = check(t, status, next, '交付了代码');
      assert.match(r?.reason || '', /跑测试交给/, status + next);
    }
  }
  for (const next of ['请你在测试环境登录后由我跑测试', '你无需执行 `npm test`', '请你只看结果，AI 跑测试',
    '你在测试环境试用测试版应用', '请你确认「你运行测试」是误报', '请你登录，接下来由执行方跑测试',
    '你在命令行不用跑测试','你不必亲自执行命令','你在本机运行测试服客户端']) {
    assert.equal(check(t,'受阻',next),null,next);
  }
});
test('AK291-P1-02 直接或倒序声明没有测试与已经补跑分开',t=>{
  for (const phrase of ['未跑测试','测试未运行','测试未跑','尚未执行测试','测试尚未执行','未运行单元测试','未跑过自动化测试','没有执行测试']) {
    assert.match(check(t,'已结束','结束','代码已改，'+phrase)?.reason||'',/已结束/,phrase);
    assert.equal(check(t,'受阻','由执行方补验',phrase),null);
  }
  for (const done of ['修复了「测试未运行」这条提示，回归通过','之前未跑测试现已补跑通过','无需测试的说明已移除','测试未运行到超时，已通过']) {
    assert.equal(check(t,'已结束','结束',done),null,done);
  }
});

test('AK291-P1-01 本人代跑的命令和动作可以前后互换', t => {
  const missed = [];
  const steps = [
    '请你用 `npm test` 跑一下', '请你把 `npm test` 跑一下', '请你自己把测试跑一下',
    '请你在本机先执行这条命令：`npm test`', '请你在本机用 `npm test` 验证一下',
    '请你把这组用例执行一遍', '常浩，请把回归测试补跑一下', '请你运行以下指令：npm test',
    '请你在本机把 npm test 这条命令执行一下', '请你执行：`node --test`',
    '请你在本机用 pytest 验证', '请你跑这个项目的所有测试', '你把这条测试命令在本机跑一遍',
    '请你用「pnpm run test」复验', '请你用 go test ./... 验证一下', '请你先登录，再把单元测试跑完',
  ];
  for (const next of steps) {
    const r = check(t, '受阻', next);
    if (!r?.reason?.includes('跑测试交给')) missed.push(next);
  }
  assert.deepEqual(missed, []);
});
test('AK291-P1-01 允许查看测试结果、授权、否定和执行方接手', t => {
  for (const next of [
    '请你看一下 `npm test` 的结果', '请你验收测试结果', '请你只需授权，由我用 npm test 验证一下',
    '你不必把测试跑一遍', '请你不要用 npm test 验证', '你无需在本机运行这条命令：npm test',
    '请你把测试结果发给我', '你看测试运行截图', '你确认测试报告里是否写了运行时间',
    '请你在测试环境运行测试版应用', '你只需登录，测试交给执行方跑一下', '你不用自己把测试跑完',
    '请你确认是否允许我执行这条命令：`npm test`', '请你授权我用 npm test 跑一下',
    '请你在本机查看 npm test 运行日志', '请你只确认“把测试跑一下”是误报',
  ]) assert.equal(check(t, '受阻', next), null, next);
});

test('AK291-P1-01 直接请求按称呼和动作交叉核验，包含逗号后的请求', t => {
  const subjects = ['你','常浩','请你','麻烦你','麻烦常浩','能否请你','能否麻烦你','可以请常浩',
    '能不能请你','劳烦您','辛苦你','请帮忙','请在本机','还请你','需要你','由你','请您','这边要麻烦你'];
  const requests = ['把测试跑一下','执行 `npm test`','在本机用 npm test 验证一下'];
  const missed = [];
  for (const who of subjects) for (const action of requests) {
    for (const intro of ['', '代码已交，']) {
      const msg = intro + who + action;
      if (!check(t,'受阻',msg)?.reason?.includes('跑测试交给')) missed.push(msg);
    }
  }
  assert.equal(missed.length, 0, JSON.stringify(missed.slice(0,6)));
});
test('AK291-P1-01 客气称呼不改变授权、否定、本人查看及执行方负责的边界', t => {
  for (const who of ['麻烦你','麻烦常浩','能否请你','辛苦您','请']) {
    for (const rest of ['授权我执行 npm test','允许执行方跑测试','只确认是否允许 AI 运行测试',
      '不用自己把测试跑一遍','不要在本机执行 `npm test`','看一下 npm test 的测试结果',
      '查看测试运行日志','登录后我会执行 npm test','在测试环境登录，后续由执行方把测试跑完']) {
      assert.equal(check(t,'受阻',who+rest), null, who+rest);
    }
  }
  for (const next of ['我替你跑测试','我帮你执行 npm test','不麻烦你把测试跑一遍','无需请常浩运行测试',
    '不用你执行 npm test','由我给你跑测试','请执行方跑测试','请在有权限的环境由我执行测试',
    '麻烦你回复「交给我执行 npm test」','我会告诉你测试运行结果']) {
    assert.equal(check(t,'受阻',next), null, next);
  }
});

test('AK291-P1-01 说话人请本人代跑与本人授权说话人执行分开', t => {
  for (const next of ['我需要你运行测试','我想请常浩把测试跑一下','我希望您执行 npm test',
    '我这边要麻烦你帮忙跑一下测试','我还需要请你跑测试']) {
    assert.match(check(t,'受阻',next)?.reason || '', /跑测试交给/, next);
  }
  for (const next of ['我不需要你运行测试','我会帮你执行 npm test','我希望你授权我跑测试',
    '我需要你验收测试结果','我需要你先登录，之后我把测试跑完']) {
    assert.equal(check(t,'受阻',next), null, next);
  }
});
