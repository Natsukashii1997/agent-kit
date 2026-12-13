import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,waitsOf,windowOf,summarize,formatSummary} from '../tools/owner-wait.mjs';
import {BASIS_KINDS} from '../hooks/wrapup-guard.mjs';
const win=windowOf({days:1,end:'2026-12-10'});
const entry=(uuid,type,text,t)=>JSON.stringify({type,timestamp:new Date(win.start+t).toISOString(),uuid,message:{content:[{type:'text',text}]}});
const line=(why,id='a',t=1)=>entry(id,'assistant','**当前状态**：〔等你操作〕\n**下一步**：回复『验收』。'+why,t);
const user=entry('b','user','验收',200);
const sum=(rows)=>summarize(rows,win,win.end);
const get=(...x)=>sum(waitsOf(x,'demo'));
test('先看明示类别，验收、授权不因短回复变成可代批',()=>{
  for (const kind of BASIS_KINDS){
    const detail=kind==='锁定内容'?'2026-12-02「验收条目」':kind==='品味'?'预览：https://example.invalid/':'具体个人验收动作';
    const s=get(line('问你的依据：'+kind+'｜'+detail),user);
    assert.equal(s.evidence.declared[kind],1);
    assert.equal(s.avoidable.count,0);
    assert.doesNotMatch(formatSummary(s),/可以不问|常浩花了|自动批准/);
    assert.equal(s.evidence.answeredByStatus['等你操作'],1);
  }
});
test('有两条、伪类别、空依据、无依据、没有回复各自可辨',()=>{
  for(const why of ['问你的依据：许可｜权限改动','问你的依据：硬清单｜空','问你的依据：硬清单｜先不要做\n问你的依据：本人操作｜本人验收']){
    assert.equal(get(line(why),user).evidence.invalid,1);
  }
  assert.equal(get(line(''),user).evidence.missing,1);
  const s=get(line('问你的依据：本人操作｜本人验收'));
  assert.equal(s.answered.count,0);assert.equal(s.open.count,1);
  assert.deepEqual(s.evidence.declared,{});
});
test('同一轮重发只取最终状态，跨文件冲突不按扫描先后断言',()=>{
  assert.equal(get(line(''),entry('xx','assistant','**当前状态**：〔已结束〕完成',3),user).answered.count,0);
  const a=waitsOf([line('')],'fA'),b=waitsOf([line(''),user],'fB');
  for(const list of [[...a,...b],[...b,...a]]){
    const s=sum(list);assert.equal(s.evidence.conflicts,1);assert.equal(s.answered.count+s.open.count,0);
  }
  const s=sum([...b,...b]);assert.equal(s.answered.count,1);assert.equal(s.evidence.duplicates,1);
});
test('不把负时长、缺标识、失败扫描或损坏的行报成正常空周',()=>{
  const s=get(line('', 'a',400),user);
  assert.equal(s.evidence.badRecords,1);assert.equal(s.answered.count,0);
  assert.equal(get(line('',null),user).evidence.badRecords,1);
  const x=mkdtempSync(join(tmpdir(),'kit-metric-'));
  try{
    assert.equal(collect({root:join(x,'gone'),win}).errors,1);
    mkdirSync(join(x,'p'));
    writeFileSync(join(x,'p','s.jsonl'),line('')+'\n{broken\n'+user);
    const scan=collect({root:x,win});
    assert.equal(scan.errors,1);assert.equal(scan.events.length,0);
    assert.match(formatSummary(summarize(scan.events,win,win.end,scan)),/不完整/);
  }finally{rmSync(x,{recursive:true,force:true})}
});
test('明细外无原话。问题框没有字段则不凑原因，只有工具结果能算答复',()=>{
  const use=JSON.stringify({type:'assistant',timestamp:new Date(win.start+5),message:{content:[{type:'tool_use',id:'q',name:'AskUserQuestion',input:{questions:[{question:'保密字段',options:[{label:'A'}]}]}}]}});
  const s=get(use,JSON.stringify({type:'user',timestamp:new Date(win.start+1000),message:{content:[{type:'tool_result',tool_use_id:'q'}]},toolUseResult:{answers:{'保密字段':'A'}}}));
  const {rows,...rest}=s;
  assert.equal(rest.evidence.noField,1);assert.equal(rest.evidence.missing,0);
  assert.ok(!JSON.stringify(rest).includes('保密字段'));
});
test('无成功回答、答非所问或部分缺项的问答框归未知，不能推定本人已答',()=>{
 for (const answers of [{},[],{别题:'A'},{甲:'',乙:'B'},{甲:'A'},{甲:'A',乙:'   '}]){
  const use=JSON.stringify({type:'assistant',timestamp:new Date(win.start+5),message:{content:[{type:'tool_use',id:'q',name:'AskUserQuestion',input:{questions:[{question:'甲'},{question:'乙'}]}}]}});
  const s=get(use,JSON.stringify({type:'user',timestamp:new Date(win.start+100),message:{content:[{type:'tool_result',tool_use_id:'q'}]},toolUseResult:{answers}}));
  assert.equal(s.answered.count,0);assert.equal(s.evidence.badRecords,1);
 }
});
test('反对、带条件和疑问均非同意，避免把一句反驳算成推荐',async()=>{
 const {replyClass}=await import('../tools/owner-wait.mjs');
 assert.equal(replyClass('都按推荐'),'recommended');
 for (const text of ['不同意，拒绝按推荐执行','按推荐？','等核实再按推荐','别授权','授权失败','不要按推荐'])assert.equal(replyClass(text),'own',text);
});
