import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {scope,eventScope} from '../tools/review-scope.mjs';
test('CI 用 Git 对象核对工作版本，并从两端发现真实删除、改名和测试改动',t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'scope-'));
 t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=fixture','-c','user.email=test@example.invalid',...args],{cwd:d}).toString().trim();
 git('init','-qb','main');
 const write=(n,s)=>{fs.mkdirSync(path.dirname(path.join(d,n)),{recursive:true});fs.writeFileSync(path.join(d,n),s)};
 const save=()=>{git('add','-f','--','.');git('commit','-qm','fixture');return git('rev-parse','HEAD')};
 for(const n of ['hooks/guard-git.mjs','tests/a.test.mjs','global/claude/CLAUDE.md','docs/DECIDED.md','old.txt'])write(n,'before');
 const base=save();git('switch','-qc','pr');
 fs.unlinkSync(path.join(d,'hooks/guard-git.mjs'));fs.unlinkSync(path.join(d,'tests/a.test.mjs'));
 fs.renameSync(path.join(d,'old.txt'),path.join(d,'new.txt'));
 for(const n of ['global/claude/CLAUDE.md','docs/DECIDED.md','scripts/hooks.json','docs/子agent须知.md','src/tokenizer.mjs','src/换\n行.md','src/café.md'])write(n,'after');
 const docs=['README.md','docs/机器执行层.md','docs/主线清单.md'];
 for (const name of docs) write(name,'scope');
 const head=save(),r=scope(d,base,head);
 const row=n=>r.changes.find(x=>x.file===n);
 assert.equal(r.tree,git('rev-parse','HEAD^{tree}'));
 assert.deepEqual(row('src/tokenizer.mjs').tags,[]);
 assert.ok(row('src/换\n行.md'));assert.equal(row('hooks/guard-git.mjs').op,'D');
 assert.equal(row('old.txt').op,'D');assert.equal(row('new.txt').op,'A');
 assert.equal(row('tests/a.test.mjs').tags[0],'测试');
 assert.equal(row('scripts/hooks.json').tags[0],'执行与配置');assert.equal(row('docs/子agent须知.md').tags[0],'规则与定稿');
 assert.equal(row('docs/DECIDED.md').tags[0],'规则与定稿');
 for(const name of docs)assert.ok(row(name).tags.includes('规则与定稿'),name);
 assert.equal(row('global/claude/CLAUDE.md').tags[0],'规则与定稿');
 assert.throws(()=>scope(d,base,'HEAD'));assert.throws(()=>scope(d,base,r.tree));
 const event={pull_request:{base:{sha:base},head:{sha:head},locked:[],priorTests:'unchanged',approved:true}};
 assert.throws(()=>eventScope(d,event));
 git('switch','-q','main');git('merge','--no-ff','-qm','merge',head);
 assert.deepEqual(eventScope(d,event),r);
 event.pull_request.head.sha=base;assert.throws(()=>eventScope(d,event));
});
test('目标分支前进后，事件里的旧基线按合并测试提交算；头部对不上、基线不是祖先的照旧失败（#360）',t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'scope-'));
 t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=fixture','-c','user.email=test@example.invalid',...args],{cwd:d}).toString().trim();
 const save=n=>{fs.writeFileSync(path.join(d,n),n);git('add','--',n);git('commit','-qm',n);return git('rev-parse','HEAD')};
 const event=(base,head)=>({pull_request:{base:{sha:base},head:{sha:head}}});
 git('init','-qb','main');const old=save('old.txt');
 git('switch','-qc','pr');const before=save('a.txt'),head=save('b.txt');
 git('switch','-qc','side',old);const side=save('side.txt');
 git('switch','-q','main');const fresh=save('main.txt');
 git('switch','-q','--detach');git('merge','--no-ff','-qm','merge',head);const merge=git('rev-parse','HEAD');
 git('switch','-q','main');const later=save('later.txt');git('switch','-q','--detach',merge);

 const r=eventScope(d,event(old,head));
 assert.deepEqual(r,scope(d,fresh,head));assert.deepEqual(r,eventScope(d,event(fresh,head)));
 assert.equal(r.base,fresh);assert.deepEqual(r.changes.map(x=>x.file),['a.txt','b.txt']);

 // 报错要写出对不上的两个版本
 const both=(base,h,...shas)=>assert.throws(()=>eventScope(d,event(base,h)),e=>shas.every(x=>e.message.includes(x)));
 for(const base of [old,fresh])both(base,before,'头部版本对不上',before,head);
 for(const base of [side,later,'f'.repeat(40)])both(base,head,'基线版本对不上',base,fresh);
 for(const bad of ['main',old.slice(0,7),undefined])both(bad,head,'缺少完整');

 const file=path.join(d,'event.json'),tool=path.resolve(import.meta.dirname,'../tools/review-scope.mjs');
 const ci=e=>{fs.writeFileSync(file,JSON.stringify(e));return spawnSync(process.execPath,[tool,'--ci'],{cwd:d,encoding:'utf8',env:{...process.env,GITHUB_EVENT_PATH:file,GITHUB_STEP_SUMMARY:''}})};
 const ok=ci(event(old,head));assert.equal(ok.status,0,ok.stderr);assert.match(ok.stdout,/改动文件 2。/);assert.ok(ok.stdout.includes(`${old} 已落后，按合并测试提交里的 ${fresh} 算`));
 assert.ok(!ci(event(fresh,head)).stdout.includes('已落后'));
 const bad=ci(event(old,before));assert.equal(bad.status,1);assert.ok([before,head,'再推一次'].every(x=>bad.stderr.includes(x)),bad.stderr);

 git('switch','-q','--detach',head);both(old,head,head,'不是平台的合并测试提交');
});
