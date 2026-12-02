#!/usr/bin/env node
// 判断两个提交相对主分支的改动是不是同一份（《工程流程》第 5 节「审查做完」：变基后原审查结论还算不算数）。
//   node tools/same-change.mjs <受审 SHA> <当前 HEAD> [--base origin/main] [--repo <目录>]
// 退出码：0 同一份改动（审查结论照样有效）；1 不是同一份（重新送审）；2 算不出（参数不对、提交不存在、分叉点不唯一、改动为空、命令出错），一律当不是同一份。
//
// 做法：不比 diff 文字，直接比 Git 记录的对象号。对每个提交，取它和主分支的唯一分叉点，把两棵完整的树（`git ls-tree -r -z --full-tree`）逐个路径对照，
// 找出改过的路径，每个记成「路径、改前的模式和对象号、改后的模式和对象号」。两个提交的这份清单一模一样才算同一份：
// - 改后一样：改动结果逐字节相同（对象号就是内容的哈希，子模块记的是它指向的提交）；
// - 改前也一样：PR 改过的文件，主分支在变基期间没动过；动过就算不同、重新送审（改动周围的条件变了，原来的审查看的不是现在的上下文）。
// 主分支动的是 PR 没碰的文件，照样算同一份。只用底层命令（不受 diff 配置、子目录、颜色、编码影响），输出按 latin1 读（一字节一字符，不丢字节），关掉替换对象。
// 前两版先用 git patch-id、后用 diff 文字比，都被找到能把不同改动算成一样的反例（agent-kit#201 第 1–3 轮审查），所以换成比对象号。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const git = (repo, args) => {
  const r = spawnSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    encoding: 'latin1',
    maxBuffer: 1 << 30,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(' ')} 出错：${(r.stderr || String(r.error)).trim().split('\n')[0]}`);
  return r.stdout;
};

// 路径 → 「模式 类型 对象号」
const treeOf = (repo, commit) => {
  const entries = new Map();
  for (const rec of git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) throw new Error(`读不懂 ls-tree 输出：${JSON.stringify(rec.slice(0, 80))}`);
    entries.set(rec.slice(tab + 1), rec.slice(0, tab));
  }
  return entries;
};

export const changeOf = (repo, sha, base) => {
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).trim();
  const forks = git(repo, ['merge-base', '--all', base, commit]).trim().split('\n').filter(Boolean);
  if (forks.length !== 1) throw new Error(`${sha} 和 ${base} 的分叉点有 ${forks.length} 个，不唯一`);
  const before = treeOf(repo, forks[0]);
  const after = treeOf(repo, commit);
  const changed = [];
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(p) ?? '-';
    const b = after.get(p) ?? '-';
    if (a !== b) changed.push(`${p}\0${a}\0${b}`);
  }
  if (!changed.length) throw new Error(`${sha} 相对 ${base} 没有改动`);
  return changed.sort().join('\n');
};

export const compare = (repo, reviewed, head, base = 'origin/main') => {
  try {
    return changeOf(repo, reviewed, base) === changeOf(repo, head, base)
      ? { code: 0, text: '同一份改动：审查结论照样有效' }
      : { code: 1, text: '不是同一份改动（改后内容不同，或主分支动过 PR 改的文件）：重新送审' };
  } catch (e) {
    return { code: 2, text: `算不出，按不是同一份处理、重新送审：${e.message}` };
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
