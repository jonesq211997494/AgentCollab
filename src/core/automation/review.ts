import { realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { AutomationPreview, AutomationRunRecord } from '../../shared/workbench';
import { git, inspectRepo } from '../git';

export type StoredRun = AutomationRunRecord & { baseRoot?: string; baseBranch?: string | null; baseHead?: string; reviewHead?: string };
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function checked(dir: string, ...args: string[]) {
  const r = await git(dir, args);
  if (r.code !== 0 && args[0] === 'worktree' && args[1] === 'remove') {
    throw new Error('无法移除巡检工作区。请先核实目录是否被锁定、占用或有新文件，再重试。');
  }
  if (r.code !== 0) throw new Error(`无法确认 Git ${args[0]} 的结果：${r.stderr.trim().slice(0, 240) || '命令未成功'}`);
  return r.stdout;
}

/** 仅操作由本次巡检创建的目录和分支；不能把被替换的目录当成原来的工作树。 */
export async function verifyTree(dir: string, run: StoredRun) {
  const { baseRoot: root, worktreePath: tree, branch, baseHead: base } = run;
  if (!root || !tree || !branch || !base || !oid.test(base) || !/^[a-f0-9-]{36}$/.test(run.id) ||
      branch !== `agentcollab/auto-${run.id}` || relative(join(dir, 'worktrees', run.id), tree) ||
      relative(realpathSync(tree), join(realpathSync(dir), 'worktrees', run.id))) {
    throw new Error('巡检目录或分支与运行记录不符，已保留现场，请手动核对');
  }
  const [wt, common, original] = await Promise.all([
    inspectRepo(tree), checked(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    checked(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
  ]);
  if (wt.branch !== branch || !wt.root || relative(realpathSync(wt.root), realpathSync(tree)) ||
      relative(realpathSync(common.trim()), realpathSync(original.trim())) || !wt.head || !oid.test(wt.head)) {
    throw new Error('巡检工作区已切换仓库或分支，已停止操作');
  }
  if (run.reviewHead && wt.head !== run.reviewHead) throw new Error('巡检提交已变化，不能处理旧快照，请手动核对');
  await checked(tree, 'merge-base', '--is-ancestor', base, wt.head);
  return { root, tree, branch, base, head: wt.head };
}

export async function requireClean(tree: string, includeIgnored = false) {
  const status = await checked(tree, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none', ...(includeIgnored ? ['--ignored'] : []));
  if (status.trim()) throw new Error(includeIgnored ? '巡检目录还有未提交、新增或被忽略的文件，请先自行保留或移走，再处理' : '原仓库还有未提交的改动，请先提交或妥善保存并清空工作区');
}

export async function reviewDiff(tree: string, base: string, head: string) {
  const common = ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color'];
  const [stat, patch] = await Promise.all([
    checked(tree, ...common, '--stat', base, head, '--'),
    checked(tree, ...common, base, head, '--'),
  ]);
  if (!stat.trim() && patch.trim()) throw new Error('无法确认改动统计，已保留巡检目录');
  return { stat: stat.trim().slice(0, 20000), patch: patch.slice(0, 80000), truncated: patch.length > 80000 || stat.length > 20000 };
}

export async function preview(dir: string, run: StoredRun): Promise<AutomationPreview> {
  const { root, tree, base, head } = await verifyTree(dir, run);
  const [repo, diff] = await Promise.all([inspectRepo(root), reviewDiff(tree, base, head)]);
  let blocked: string | undefined;
  try {
    await requireClean(tree, true);
  } catch (err) { blocked = (err as Error).message; }
  const mergeBlocked = !repo.branch || repo.branch !== run.baseBranch || !repo.head
    ? `请先将原仓库切回 ${run.baseBranch || '原分支（巡检开始时为分离状态）'}`
    : repo.dirty ? '原仓库有未提交的改动' : undefined;
  return { ...diff, head, base, targetHead: repo.head ?? undefined, targetBranch: run.baseBranch ?? undefined,
    legacy: !run.reviewHead, blocked, mergeBlocked, jobName: run.jobName, status: run.status };
}

// Never force-remove or prune unrelated worktrees. Delete the ref only if it still points at the reviewed object.
export async function cleanup(dir: string, run: StoredRun) {
  const { root, tree, branch, head } = await verifyTree(dir, run);
  await requireClean(tree, true);
  if (run.status === 'merged') {
    // 若原分支后来被重置或删掉，可能只剩工作树分支指向已审查提交，不再自动删除。
    if (!run.baseBranch) throw new Error('无法确认原分支');
    await checked(root, 'merge-base', '--is-ancestor', head, 'refs/heads/' + run.baseBranch);
  }
  await checked(root, 'worktree', 'remove', tree);
  delete run.worktreePath;
  try {
    const ref = 'refs/heads/' + branch;
    const worktrees = await checked(root, 'worktree', 'list', '--porcelain', '-z');
    if (worktrees.split('\0').includes('branch ' + ref)) throw new Error('分支已被其他工作区占用');
    await checked(root, 'update-ref', '--no-deref', '-d', ref, head);
  } catch (e) {
    throw new Error('临时目录已移除，请手动核对分支 ' + branch + '：' + (e as Error).message);
  }
  delete run.branch;
}
