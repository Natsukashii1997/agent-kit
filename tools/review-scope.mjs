// 从 Git 对象取两个提交的真实改动，供 CI 复核。文件名不作为授权，不接收提交方的风险标签、测试结论、审批或回执。
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {isEntry} from '../hooks/lib/common.mjs';
const full=/^[0-9a-f]{40}$/;
const git=(cwd,...args)=>execFileSync('git',['--no-replace-objects',...args],{cwd,maxBuffer:16<<20,stdio:['ignore','pipe','pipe']});
function object(cwd,id) {
  if(!full.test(id)||git(cwd,'cat-file','-t',id).toString().trim()!=='commit') throw Error('需要实际完整提交');
  return git(cwd,'rev-parse',id+'^{tree}').toString().trim();
}
export function scope(cwd,base,head) {
  object(cwd,base);
  const tree=object(cwd,head);
  const ancestors=git(cwd,'merge-base','--all',base,head).toString().trim().split('\n');
  if(ancestors.length!==1||!full.test(ancestors[0])) throw Error('共同祖先不唯一');
  // 关闭 rename 推断，两端都看，使用 NUL 避免中文、空格和换行造成边界错误。
  const raw=git(cwd,'diff','--name-status','--no-renames','-z','--no-ext-diff','--no-textconv',ancestors[0],head,'--');
  const parts=new TextDecoder('utf-8',{fatal:true}).decode(raw).split('\0');
  if(parts.pop()!==''||parts.length%2)throw Error('改动清单不完整');
  const changes=[];
  for(let i=0;i<parts.length;i+=2){
    const op=parts[i], file=parts[i+1];
    if(!/^[ADMT]$/.test(op)||!file)throw Error('文件状态不明');
    const tags=[];
    if(file==='scripts/hooks.json'||/^(?:hooks|git-hooks|config|\.github|tools)\//i.test(file))tags.push('执行与配置');
    if(/^(?:global\/|README\.md$|AGENTS\.md$|CLAUDE\.md$|LESSONS\.md$|docs\/(?:DECIDED|授权分级|子agent须知|主线清单|机器执行层)\.md$|工程流程\.md$|协同\/)/i.test(file))tags.push('规则与定稿');
    if(/^(?:tests?|__tests__)\/|\.(test|spec)\./i.test(file))tags.push('测试');
    if(op==='D'||op==='T')tags.push('移除或类型替换');
    changes.push({op,file,tags});
  }
  return {base,ancestor:ancestors[0],head,tree,changes};
}
export function eventScope(cwd,event){
  const pr=event?.pull_request;
  if(!pr?.base?.sha||!pr?.head?.sha)throw Error('缺少平台提供的版本');
  const result=scope(cwd,pr.base.sha,pr.head.sha);
  const actual=git(cwd,'show','-s','--format=%H %P','HEAD').toString().trim().split(' ');
  if(actual.length!==3||actual[1]!==result.base||actual[2]!==result.head)throw Error('当前检出与平台合并测试提交不一致');
  return result;
}
if(isEntry(import.meta.url)){
  try{
    const [a,b]=process.argv.slice(2);
    if (a==='--ci'){
      const r=eventScope(process.cwd(),JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH)));
      // 不把不受信任的文件名写成工作流命令或 Markdown。
      const tags=['执行与配置','规则与定稿','测试','移除或类型替换'];
      const text='复核对象 '+r.head+'，改动文件 '+r.changes.length+'。'+tags.map(t=>t+' '+r.changes.filter(x=>x.tags.includes(t)).length).join('，')+'，未分类 '+r.changes.filter(x=>!x.tags.length).length+'。仅列复核范围，分类可重叠，未核验审批或上线。\n';
      if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,text);
      console.log(text);
    }else console.log(JSON.stringify(scope(process.cwd(),a,b),null,2));
  }catch{console.error('版本或改动无法核对，检查平台事件与 Git 历史。');process.exitCode=1;}
}
