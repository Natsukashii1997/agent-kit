#!/usr/bin/env node
// 改坏验红：把代码故意改坏一处，看测试会不会红。全程在副本里做，真源码一个字不动，中途断了也没有要还原的东西（全局坑 G-40）。
//
// 用法（在仓库里跑，目录就是测试该在的目录）：
//   node <agent-kit>/tools/mutate.mjs 'node --test tests/a.test.mjs' <<'EOF'
//   [{ "file": "src/a.mjs", "from": "if (x > 0)", "to": "if (x >= 0)" }]
//   EOF
//   --timeout <秒>：每跑一次测试最多等多久，默认 300；到点没跑完按「测出来了」算
//
// 先跑一遍没改过的，不是绿的就停。from 要在文件里正好出现一次，没找到、有好几处都报错，不会拿没改成的当「没测出来」。
// 全部测出来退出码 0；有没测出来的 1；用法不对、没改之前就是红的 2。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry, parseJson, readStdin } from '../hooks/lib/common.mjs';

// 仓库整个抄一份（macOS 用写时复制，不占空间）；.claude/worktrees 里是别的检出，不抄
export function copyRepo(root) {
  const to = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutate-')));
  const cp = (from, dest) => execFileSync('cp', [...(process.platform === 'darwin' ? ['-c'] : []), '-Rp', from, dest]);
  for (const name of fs.readdirSync(root)) {
    if (name !== '.claude') cp(path.join(root, name), path.join(to, name));
    else for (const sub of fs.readdirSync(path.join(root, name)).filter(n => n !== 'worktrees')) {
      fs.mkdirSync(path.join(to, name), { recursive: true });
      cp(path.join(root, name, sub), path.join(to, name, sub));
    }
  }
  return to;
}

export function mutate({ cwd, test, mutations, timeout = 300, log = console.log }) {
  if (!test || !Array.isArray(mutations) || !mutations.length || mutations.some(m => !m?.file || !m.from || typeof m.to !== 'string' || m.from === m.to)) {
    log('用法：node mutate.mjs \'<测试命令>\'，要改坏的从标准输入给，写成 JSON：[{"file":"…","from":"原文","to":"改成"}]');
    return 2;
  }
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  const root = top.status === 0 ? top.stdout.trim() : fs.realpathSync(cwd);
  const copy = copyRepo(root);
  const at = path.join(copy, path.relative(root, fs.realpathSync(cwd)));
  const run = () => spawnSync('/bin/sh', ['-c', test], { cwd: at, encoding: 'utf8', timeout: timeout * 1000, killSignal: 'SIGKILL', maxBuffer: 1 << 28 });
  try {
    const clean = run();
    if (clean.status !== 0) {
      log(`没改之前测试就不是绿的，先修好再来：\n${`${clean.stdout}${clean.stderr}`.trim().split('\n').slice(-15).join('\n')}`);
      return 2;
    }
    let missed = 0;
    for (const { file, from, to } of mutations) {
      const target = path.resolve(at, file);
      const name = `${file}「${from.trim().split('\n')[0].slice(0, 60)}」`;
      const src = target.startsWith(`${copy}${path.sep}`) && fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      const times = src === null ? 0 : src.split(from).length - 1;
      if (times !== 1) {
        log(`没改成：${name}${src === null ? '找不到这个文件' : times ? `有 ${times} 处，from 多带几个字` : '文件里没有这段原文'}`);
        return 2;
      }
      fs.writeFileSync(target, src.replace(from, () => to));
      const r = run();
      fs.writeFileSync(target, src);
      if (r.status === 0) missed += 1;
      const why = `${r.stdout}\n${r.stderr}`.split('\n').find(l => /^\s*(?:not ok|✖|✘|×|FAIL|E\s)|\b\w*(?:Error|panicked)\b/.test(l));
      log(r.status === 0 ? `没测出来：${name}` : `测出来了：${name}${r.error?.code === 'ETIMEDOUT' ? '（跑到时限没结束）' : why ? `（${why.trim().slice(0, 100)}）` : ''}`);
    }
    log(missed ? `${mutations.length} 处里有 ${missed} 处改坏了测试还是绿的` : `${mutations.length} 处都测出来了`);
    return missed ? 1 : 0;
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--timeout');
  const timeout = i < 0 ? 300 : Number(args.splice(i, 2)[1]);
  process.exitCode = mutate({ cwd: process.cwd(), test: args[0], mutations: parseJson(readStdin()), timeout });
}
