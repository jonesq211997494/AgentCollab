// git 辅助：仓库检测、worktree 隔离、改动快照与 diff、合并。
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execCapture } from './process';
import { truncate } from './util';

/** 自动提交时使用的身份，避免用户没配置 user.name 时提交失败 */
const IDENT = ['-c', 'user.name=AgentCollab', '-c', 'user.email=agent-collab@localhost', '-c', 'commit.gpgsign=false'];

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export async function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  const r = await execCapture('git', args, { cwd, timeoutMs });
  if (r.error) throw new Error(`无法运行 git：${r.error}`);
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/**
 * 替你提交、合并时用的身份：仓库里配置了 user.name 和 user.email 就用你自己的（签名等设置也照你的）；
 * 缺了哪个才补上 AgentCollab 的，免得提交失败
 */
export async function userIdentArgs(cwd: string): Promise<string[]> {
  const [n, e] = await Promise.all([git(cwd, ['config', 'user.name']), git(cwd, ['config', 'user.email'])]);
  const has = (r: GitResult) => r.code === 0 && Boolean(r.stdout.trim());
  return [...(has(n) ? [] : ['-c', 'user.name=AgentCollab']), ...(has(e) ? [] : ['-c', 'user.email=agent-collab@localhost'])];
}

async function gitOk(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.filter((a) => !a.startsWith('user.')).join(' ')} 失败：${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

const lines = (s: string) =>
  s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

export interface RepoInfo {
  isGit: boolean;
  root?: string;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean;
}

export async function inspectRepo(cwd: string): Promise<RepoInfo> {
  let r: GitResult;
  try {
    r = await git(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    return { isGit: false };
  }
  if (r.code !== 0) return { isGit: false };
  const root = r.stdout.trim();
  const [branchR, headR, statusR] = await Promise.all([
    git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(cwd, ['status', '--porcelain']),
  ]);
  return {
    isGit: true,
    root,
    branch: branchR.code === 0 ? branchR.stdout.trim() : null,
    head: headR.code === 0 ? headR.stdout.trim() : null,
    dirty: statusR.stdout.trim().length > 0,
  };
}

/** git init + 提交当前所有文件（遵循 .gitignore） */
export async function initRepo(cwd: string): Promise<void> {
  const info = await inspectRepo(cwd);
  if (!info.isGit) await gitOk(cwd, ['init']);
  await gitOk(cwd, ['add', '-A']);
  await gitOk(cwd, [...IDENT, 'commit', '--allow-empty', '--no-verify', '-m', 'AgentCollab: 初始提交']);
}

/** 提交工作区全部改动，没有改动返回 false */
export async function commitAll(dir: string, message: string): Promise<boolean> {
  await gitOk(dir, ['add', '-A']);
  const st = await git(dir, ['diff', '--cached', '--quiet']);
  if (st.code === 0) return false;
  await gitOk(dir, [...IDENT, 'commit', '--no-verify', '-m', message]);
  return true;
}

export async function revParse(cwd: string, ref: string): Promise<string> {
  return gitOk(cwd, ['rev-parse', ref]);
}

export async function addWorktree(repoRoot: string, dir: string, branch: string, base: string): Promise<void> {
  await gitOk(repoRoot, ['worktree', 'add', '-b', branch, dir, base]);
}

export async function removeWorktree(repoRoot: string, dir: string): Promise<void> {
  await git(repoRoot, ['worktree', 'remove', '--force', dir]);
  await git(repoRoot, ['worktree', 'prune']);
}

export async function diffBetween(cwd: string, base: string, target: string, maxChars: number): Promise<{ stat: string; patch: string }> {
  const [stat, patch] = await Promise.all([git(cwd, ['diff', '--stat', `${base}..${target}`]), git(cwd, ['diff', `${base}..${target}`])]);
  return { stat: stat.stdout.trim(), patch: truncate(patch.stdout, maxChars) };
}

// ---- 改动快照：只看 agent 在本次运行中做的改动，不把用户原有的未提交修改算进来 ----

export interface Snapshot {
  base: string;
  untracked: string[];
}

export async function snapshot(cwd: string): Promise<Snapshot | null> {
  const info = await inspectRepo(cwd);
  if (!info.isGit || !info.head) return null;
  // stash create 会把当前未提交的已跟踪文件做成一个提交对象，但不改动工作区和 stash 列表
  const stash = (await git(cwd, [...IDENT, 'stash', 'create'])).stdout.trim();
  const untracked = lines((await git(cwd, ['ls-files', '--others', '--exclude-standard'])).stdout);
  return { base: stash || info.head, untracked };
}

export interface Changes {
  stat: string;
  patch: string;
  newFiles: string[];
  empty: boolean;
}

export async function changesSince(cwd: string, snap: Snapshot, maxChars: number): Promise<Changes> {
  const [stat, patch, others] = await Promise.all([
    git(cwd, ['diff', '--stat', snap.base]),
    git(cwd, ['diff', snap.base]),
    git(cwd, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const before = new Set(snap.untracked);
  const newFiles = lines(others.stdout).filter((f) => !before.has(f));
  let body = patch.stdout;
  // 新增的未跟踪文件不在 git diff 里，把内容附上（限量）
  for (const f of newFiles.slice(0, 20)) {
    try {
      const full = join(cwd, f);
      if (statSync(full).size > 200_000) {
        body += `\n### 新文件 ${f}（过大，未展示内容）\n`;
        continue;
      }
      body += `\n### 新文件 ${f}\n\`\`\`\n${truncate(readFileSync(full, 'utf8'), 4000)}\n\`\`\`\n`;
    } catch {
      /* 忽略读取失败 */
    }
  }
  const statText = [stat.stdout.trim(), newFiles.length ? `新文件：${newFiles.join(', ')}` : ''].filter(Boolean).join('\n');
  return { stat: statText, patch: truncate(body, maxChars), newFiles, empty: !stat.stdout.trim() && newFiles.length === 0 };
}

// ---- 合并 ----

export async function conflictedFiles(cwd: string): Promise<string[]> {
  return lines((await git(cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout);
}

/** 合并分支。asUser：你决定合并的（比如采纳定时巡检的结果），用你自己的 git 身份 */
export async function mergeBranch(cwd: string, branch: string, message: string, opts: { asUser?: boolean } = {}): Promise<{ ok: boolean; conflicts: string[]; output: string }> {
  const ident = opts.asUser ? await userIdentArgs(cwd) : IDENT;
  // 人工审查的合并不能覆盖原工作区里同名的忽略文件，也不要隐式暂存用户修改。
  const protections = opts.asUser ? ['--no-overwrite-ignore', '--no-autostash', '--no-squash', '--commit'] : [];
  const r = await git(cwd, [...ident, 'merge', '--no-ff', '--no-edit', ...protections, '-m', message, branch]);
  if (r.code === 0) return { ok: true, conflicts: [], output: r.stdout.trim() };
  return { ok: false, conflicts: await conflictedFiles(cwd), output: `${r.stdout}\n${r.stderr}`.trim() };
}

export async function abortMerge(cwd: string): Promise<void> {
  await git(cwd, ['merge', '--abort']);
}

/** 冲突已被手工（agent）解决后完成合并；仍有冲突标记则返回 false */
export async function concludeMerge(cwd: string, files: string[]): Promise<boolean> {
  for (const f of files) {
    try {
      const text = readFileSync(join(cwd, f), 'utf8');
      if (/^(<{7}|>{7})( |$)/m.test(text)) return false;
    } catch {
      /* 文件被删除也算解决 */
    }
  }
  await gitOk(cwd, ['add', '-A']);
  await gitOk(cwd, [...IDENT, 'commit', '--no-verify', '--no-edit']);
  return true;
}

export function safeRefName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
}
