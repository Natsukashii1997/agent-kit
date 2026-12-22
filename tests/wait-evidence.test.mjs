import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,waitsOf,windowOf,summarize,formatSummary} from '../tools/owner-wait.mjs';
const win=windowOf({days:1,end:'2026-12-10'});
const entry=(uuid,type,text,t)=>JSON.stringify({type,timestamp:new Date(win.start+t).toISOString(),uuid,message:{content:[{type:'text',text}]}});
const line=(why,id='a',t=1)=>entry(id,'assistant','**当前状态**：〔等你操作〕\n**下一步**：回复『验收』。'+why,t);
const user=entry('b','user','验收',200);
const sum=(rows)=>summarize(rows,win,win.end);
const get=(...x)=>sum(waitsOf(x,'demo'));
const ask=(status,word)=>get(entry('a','assistant',`**当前状态**：〔${status}〕\n**下一步**：回复『${word}』。`,1),entry('b','user',word,200));
test('验收、授权不因短回复变成可代批：〔等你操作〕、验收、授权都不算可以不问',()=>{
  for (const [status,word] of [['等你操作','验收'],['等你操作','好了'],['等你决定','验收'],['等你决定','授权']]){
    const s=ask(status,word);
    assert.equal(s.avoidable.count,0,status+word);
    assert.equal(s.shouldAsk.count,1,status+word);
    assert.doesNotMatch(formatSummary(s),/可以不问|常浩花了|自动批准/);
    assert.equal(s.evidence.answeredByStatus[status],1);
  }
  assert.equal(ask('等你决定','合并').avoidable.count,1,'对照：给得出推荐的合并，照旧按关键词算');
});
test('没有回复的算还在等',()=>{
  const open=get(line(''));
  assert.equal(open.answered.count,0);assert.equal(open.open.count,1);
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
test('明细外无原话，问答框只有工具结果能算答复',()=>{
  const use=JSON.stringify({type:'assistant',timestamp:new Date(win.start+5),message:{content:[{type:'tool_use',id:'q',name:'AskUserQuestion',input:{questions:[{question:'保密字段',options:[{label:'A'}]}]}}]}});
  const s=get(use,JSON.stringify({type:'user',timestamp:new Date(win.start+1000),message:{content:[{type:'tool_result',tool_use_id:'q'}]},toolUseResult:{answers:{'保密字段':'A'}}}));
  const {rows,...rest}=s;
  assert.equal(rest.answered.count,1);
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
