#!/usr/bin/env node
// 判断两个提交相对主分支的改动是不是同一份（《工程流程》第 5 节「审查做完」：变基后原审查结论还算不算数）。
//   node tools/same-change.mjs <受审 SHA> <当前 HEAD> [--base origin/main] [--repo <目录>]
// 退出码：0 同一份改动（审查结论照样有效）；1 不是同一份（重新送审）；2 算不出（命令出错、提交不存在、改动为空，一律当不是同一份）。
// 做法：各取 `git diff <和主分支的分叉点> <提交>` 的完整输出，只去掉记录前后文件对象号的 `index` 行（变基后主分支动过的文件，这一行会变），
// 其余逐字节比较：文件、行号、上下文、空白都算。不用 `git patch-id`：它忽略行号和空白，同一行插进两个不同函数会算成一样（agent-kit#201 审查）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_LINE = /^index [0-9a-f]+\.\.[0-9a-f]+( [0-7]+)?$/;

const git = (repo, args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(' ')} 出错：${(r.stderr || String(r.error)).trim().split('\n')[0]}`);
  return r.stdout;
};

export const changeOf = (repo, sha, base) => {
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).trim();
  const fork = git(repo, ['merge-base', base, commit]).trim();
  const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', fork, commit]);
  if (!diff.trim()) throw new Error(`${sha} 相对 ${base} 没有改动`);
  return diff.split('\n').filter(line => !INDEX_LINE.test(line)).join('\n');
};

export const compare = (repo, reviewed, head, base = 'origin/main') => {
  try {
    return changeOf(repo, reviewed, base) === changeOf(repo, head, base)
      ? { code: 0, text: '同一份改动：审查结论照样有效' }
      : { code: 1, text: '不是同一份改动：重新送审' };
  } catch (e) {
    return { code: 2, text: `算不出，按不是同一份处理、重新送审：${e.message}` };
  }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = name => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const base = opt('--base') ?? 'origin/main';
  const repo = opt('--repo') ?? process.cwd();
  if (args.length !== 2) {
    console.error('用法：node tools/same-change.mjs <受审 SHA> <当前 HEAD> [--base origin/main] [--repo <目录>]');
    process.exit(2);
  }
  const r = compare(repo, args[0], args[1], base);
  console.log(r.text);
  process.exit(r.code);
}
