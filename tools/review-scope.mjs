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
// 说得清哪里对不上的错，命令行原样打印；git 和 JSON 的报错可能带进不受信任的内容，只给一句笼统的。
class Mismatch extends Error {}
const isAncestor=(cwd,a,b)=>{try{git(cwd,'merge-base','--is-ancestor',a,b);return true;}catch{return false;}};
// 平台事件里的基线会比检出的合并测试提交旧：开 PR 之后目标分支前进了，再普通推送，事件里还是旧基线（#360）。
// 头部必须完全对上。基线旧了，只有它是合并测试提交第一个父提交的祖先，才改按那个父提交算；其余一律不放过。
export function eventScope(cwd,event){
  const base=event?.pull_request?.base?.sha, head=event?.pull_request?.head?.sha;
  if(!full.test(base)||!full.test(head))throw new Mismatch('平台事件里缺少完整的基线或头部版本。');
  const [merge,...parents]=git(cwd,'show','-s','--format=%H %P','HEAD').toString().trim().split(' ');
  const retry='变基到最新的目标分支再推一次；重跑用的是同一份事件，结果不会变。';
  if(parents.length!==2)throw new Mismatch(`当前检出的 ${merge} 有 ${parents.length} 个父提交，不是平台的合并测试提交。检查工作流的检出步骤有没有改 ref。`);
  if(parents[1]!==head)throw new Mismatch(`头部版本对不上：平台事件里是 ${head}，合并测试提交 ${merge} 里是 ${parents[1]}。${retry}`);
  if(parents[0]!==base&&!isAncestor(cwd,base,parents[0]))throw new Mismatch(`基线版本对不上：平台事件里是 ${base}，合并测试提交 ${merge} 里是 ${parents[0]}，确认不了前者是后者的祖先。先看目标分支的历史有没有被改写，再${retry}`);
  return scope(cwd,parents[0],head);
}
if(isEntry(import.meta.url)){
  try{
    const [a,b]=process.argv.slice(2);
    if (a==='--ci'){
      const event=JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH)), r=eventScope(process.cwd(),event), old=event.pull_request.base.sha;
      // 不把不受信任的文件名写成工作流命令或 Markdown。
      const tags=['执行与配置','规则与定稿','测试','移除或类型替换'];
      const text='复核对象 '+r.head+'，改动文件 '+r.changes.length+'。'+tags.map(t=>t+' '+r.changes.filter(x=>x.tags.includes(t)).length).join('，')+'，未分类 '+r.changes.filter(x=>!x.tags.length).length+'。仅列复核范围，分类可重叠，未核验审批或上线。'+(old===r.base?'':'平台事件里的基线 '+old+' 已落后，按合并测试提交里的 '+r.base+' 算。')+'\n';
      if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,text);
      console.log(text);
    }else console.log(JSON.stringify(scope(process.cwd(),a,b),null,2));
  }catch(e){console.error('版本或改动无法核对。'+(e instanceof Mismatch?e.message:'检查平台事件与 Git 历史。'));process.exitCode=1;}
}
