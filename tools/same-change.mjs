#!/usr/bin/env node
// 判断原来的审查结论对当前 HEAD 还算不算数（《工程流程》第 5 节「审查做完」）。
//   node tools/same-change.mjs <受审 SHA> <当前 HEAD> [--base origin/main] [--repo <目录>]
// 退出码：0 算数；1 不算数（重新送审）；2 算不出（参数不对、提交不存在、分叉点不唯一、没有改动、命令出错），一律当不算数。
//
// 判定只有一条：两个提交各自和主分支的唯一分叉点，完整内容一样（树对象号相同），两个提交的完整内容也一样，才算数。
// 也就是说，主分支在这期间有任何内容变化（哪怕动的是 PR 没碰的文件，它也可能是 PR 依赖的代码），都要重新送审；
// 这个工具只放行「内容一点没变、只是提交历史变了」的情况：改提交说明、压缩或拆分提交、在内容没变的主分支上重新变基。
// 树对象号是整棵目录树的哈希，文件内容、权限、符号链接、子模块指针、空目录都包含在内，不受 diff 配置、编码、子目录影响。
// 主分支先解析成一个固定的提交号，整个比较都用它。关掉替换对象。
// 前三版（patch-id、比 diff 文字、只比 PR 改过的路径）都被找到能把不该算数的情况算成算数的反例（agent-kit#201 第 1–4 轮审查），所以收到最严。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const git = (repo, args) => {
  const r = spawnSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    encoding: 'latin1',
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(' ')} 出错：${(r.stderr || String(r.error)).trim().split('\n')[0]}`);
  return r.stdout.trim();
};

const commitOf = (repo, rev) => git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
const treeOf = (repo, commit) => git(repo, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);

// 返回 { baseTree, tree }：分叉点的树、提交的树
export const snapshot = (repo, sha, baseCommit) => {
  const commit = commitOf(repo, sha);
  const forks = git(repo, ['merge-base', '--all', baseCommit, commit]).split('\n').filter(Boolean);
  if (forks.length !== 1) throw new Error(`${sha} 和主分支的分叉点有 ${forks.length} 个，不唯一`);
  const baseTree = treeOf(repo, forks[0]);
  const tree = treeOf(repo, commit);
  if (baseTree === tree) throw new Error(`${sha} 相对主分支没有改动`);
  return { baseTree, tree };
};

export const compare = (repo, reviewed, head, base = 'origin/main') => {
  try {
    const baseCommit = commitOf(repo, base);
    const a = snapshot(repo, reviewed, baseCommit);
    const b = snapshot(repo, head, baseCommit);
    if (a.baseTree !== b.baseTree) return { code: 1, text: '主分支内容在这期间变过：重新送审' };
    if (a.tree !== b.tree) return { code: 1, text: '改动内容不同：重新送审' };
    return { code: 0, text: '内容完全一样，只是提交历史变了：审查结论照样有效' };
  } catch (e) {
    return { code: 2, text: `算不出，按不算数处理、重新送审：${e.message}` };
  }
};

const USAGE = '用法：node tools/same-change.mjs <受审 SHA> <当前 HEAD> [--base origin/main] [--repo <目录>]';

// 参数不对一律抛错（退出码 2），不静默用默认值。
export const parseArgs = argv => {
  const opts = { base: 'origin/main', repo: process.cwd() };
  const shas = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' || a === '--repo') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('-')) throw new Error(`${a} 后面要跟一个值`);
      opts[a.slice(2)] = v;
      i++;
    } else if (a.startsWith('-')) {
      throw new Error(`不认识的参数 ${a}`);
    } else {
      shas.push(a);
    }
  }
  if (shas.length !== 2) throw new Error('要正好两个提交');
  return { ...opts, reviewed: shas[0], head: shas[1] };
};

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  const r = compare(args.repo, args.reviewed, args.head, args.base);
  console.log(r.text);
  process.exit(r.code);
}
