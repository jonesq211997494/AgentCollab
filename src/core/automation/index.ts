import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AutomationJob, AutomationJobInput, AutomationRunRecord, ReviewAction, ReviewSnapshot } from '../../shared/workbench';
import { abortMerge, addWorktree, commitAll, inspectRepo, mergeBranch } from '../git';
import { runProcess } from '../process';

import { computeNextRun } from '../../shared/schedule';
import { cleanup, preview, requireClean, reviewDiff, verifyTree, type StoredRun } from './review';
export { computeNextRun };

/** 巡检交给谁去做：项目组或 CEO。signal 在应用关闭、巡检被删时触发 */
export interface AutomationExecContext {
  signal: AbortSignal;
  /** 这次是在独立 worktree 里做（不是项目组自己的文件夹） */
  isolated: boolean;
  /** 开始执行了（项目组接下了任务）：顺手记下执行对象 */
  onTarget?: (target: string) => void;
}

type Hooks = {
  execute?: (job: AutomationJob, workdir: string, ctx: AutomationExecContext) => Promise<{ summary: string; diffStat?: string }>;
  /** 跑的时候再查一次要在哪个文件夹里做（项目组改过文件夹就用新的）；不提供就用建巡检时记下的 */
  resolveCwd?: (job: AutomationJob) => Promise<string | undefined> | string | undefined;
  onChange?: () => void;
};
function load<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data)) throw new Error(`定时巡检的记录文件格式不对：${file}`);
  return data;
}

async function runSetup(job: AutomationJob, dir: string, signal: AbortSignal) {
  const script = job.setupScript?.trim();
  if (!script) return;
  const win = process.platform === 'win32';
  if (isAbsolute(script) || script.includes(':') || !script.toLowerCase().endsWith(win ? '.ps1' : '.sh')) {
    throw new Error('请指定巡检目录内的相对脚本路径（Windows 用 .ps1，其他系统用 .sh）');
  }
  if (script.split(/[\\/]/).includes('..')) throw new Error('初始化脚本不在巡检目录内');
  const file = realpathSync(resolve(dir, script));
  const rel = relative(realpathSync(dir), file);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('初始化脚本不在巡检目录内');
  const result = await runProcess({
    command: win ? 'powershell.exe' : 'sh',
    args: win ? ['-NoProfile', '-NonInteractive', '-File', file] : [file],
    cwd: dir,
    env: process.env,
    signal,
    timeoutMs: 120_000,
  });
  if (signal.aborted || result.cancelled) throw new Error('巡检被停止了');
  if (result.timedOut) throw new Error(`初始化脚本 2 分钟还没跑完：${file}`);
  if (result.exitCode !== 0) throw new Error(`初始化脚本失败（${file}）：${(result.spawnError || result.stderr.trim() || `退出码 ${result.exitCode}`).slice(0, 600)}`);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** 给界面看的记录（不带原仓库的内部信息） */
const publicRun = ({ baseRoot: _r, baseBranch: _b, baseHead: _h, reviewHead: _review, ...run }: StoredRun): AutomationRunRecord => ({ ...run });

export class AutomationManager {
  private dir: string;
  private jobs: AutomationJob[];
  private runs: StoredRun[];
  private timer?: NodeJS.Timeout;
  /** 正在跑的巡检：jobId → 停止用的开关 */
  private active = new Map<string, AbortController>();
  private reviews = new Set<string>();
  private disposed = false;

  constructor(dataDir: string, private hooks: Hooks = {}) {
    this.dir = resolve(dataDir, 'automations');
    mkdirSync(this.dir, { recursive: true });
    this.jobs = load(join(this.dir, 'jobs.json'));
    this.runs = load(join(this.dir, 'runs.json'));
    let interrupted = false;
    for (const run of this.runs) if (run.status === 'running') {
      const error = 'AgentCollab 在巡检进行中被关闭了，这次没有跑完';
      Object.assign(run, { status: 'failed', error, summary: run.summary || error, finishedAt: Date.now() });
      interrupted = true;
    }
    if (interrupted) this.save('runs');
  }

  private save(key: 'jobs' | 'runs') {
    const file = join(this.dir, `${key}.json`);
    writeFileSync(file + '.tmp', JSON.stringify(this[key], null, 2), { mode: 0o600 });
    renameSync(file + '.tmp', file);
    this.hooks.onChange?.();
  }

  private next(job: AutomationJob) {
    const next = computeNextRun(job.schedule);
    if (next === undefined) throw new Error('触发时间设置得不对，请检查频率、时间或 Cron 表达式');
    return job.enabled ? next : undefined;
  }
  listJobs(): AutomationJob[] { return structuredClone(this.jobs); }
  createJob(input: AutomationJobInput): AutomationJob {
    const job: AutomationJob = { ...structuredClone(input), id: randomUUID(), createdAt: Date.now() };
    job.nextRunAt = this.next(job);
    this.jobs.push(job); this.save('jobs');
    return structuredClone(job);
  }
  updateJob(id: string, patch: Partial<AutomationJobInput>): AutomationJob {
    const idx = this.jobs.findIndex(j => j.id === id);
    if (idx < 0) throw new Error('找不到这个定时巡检，可能已经被删除了');
    const job = { ...this.jobs[idx], ...structuredClone(patch), id };
    if (patch.schedule || patch.enabled !== undefined) job.nextRunAt = this.next(job);
    this.jobs[idx] = job; this.save('jobs');
    return structuredClone(job);
  }
  deleteJob(id: string): boolean {
    const idx = this.jobs.findIndex(j => j.id === id);
    if (idx < 0) return false;
    this.jobs.splice(idx, 1); this.save('jobs');
    // 正在跑的那次停下来（结果记为失败，已经建的 worktree 留着，可以在记录里丢弃）
    this.active.get(id)?.abort();
    return true;
  }
  startScheduler(pollMs = 30_000) {
    this.stopScheduler();
    const tick = () => {
      if (this.disposed) return;
      for (const job of this.jobs) if (job.enabled && job.nextRunAt !== undefined && job.nextRunAt <= Date.now() && !this.active.has(job.id)) {
        try {
          void this.startJob(job.id).done;
        } catch (error) {
          console.error('[automation] 定时巡检没能开始', error);
        }
      }
    };
    this.timer = setInterval(tick, Math.max(1, pollMs)); this.timer.unref(); tick();
  }
  stopScheduler() { clearInterval(this.timer); this.timer = undefined; }

  /** 应用关闭：不再按时触发，正在等的巡检停下来（记为失败） */
  dispose() {
    this.disposed = true;
    this.stopScheduler();
    for (const c of this.active.values()) c.abort();
  }

  /** 跑一次巡检，等它跑完再返回（测试、脚本用；界面上用 startJob，马上返回） */
  async runJobNow(id: string): Promise<AutomationRunRecord> {
    return this.startJob(id).done;
  }

  /**
   * 开始跑一次巡检：马上返回这次的记录（状态「运行中」），done 在跑完后给出最终结果。
   * 开了 worktree 隔离：在独立的 worktree 分支里做，做完把改动提交到那个分支，有改动就进待审查；
   * 没开隔离、交给 CEO 的、开了隔离但没改文件的，跑完直接记为完成
   */
  startJob(id: string): { run: AutomationRunRecord; done: Promise<AutomationRunRecord> } {
    if (this.disposed) throw new Error('AgentCollab 正在关闭');
    const job = this.jobs.find(j => j.id === id);
    if (!job) throw new Error('找不到这个定时巡检，可能已经被删除了');
    if (this.active.has(id)) throw new Error('这个巡检正在跑，等这次跑完再试');
    const controller = new AbortController();
    this.active.set(id, controller);
    const run: StoredRun = { id: randomUUID(), jobId: id, jobName: job.name, status: 'running', summary: '', startedAt: Date.now() };
    this.runs.unshift(run);
    // 记录只留最近 200 条（还在待审查、有 worktree 的不删）
    if (this.runs.length > 200) this.runs = this.runs.filter((r, i) => i < 200 || this.needsAttention(r));
    job.lastRunAt = run.startedAt;
    job.nextRunAt = job.enabled ? computeNextRun(job.schedule, run.startedAt) : undefined;
    try {
      this.save('jobs');
      this.save('runs');
    } catch (error) {
      this.active.delete(id);
      throw error;
    }
    const done = this.execute(structuredClone(job), run, controller.signal).finally(() => this.active.delete(id));
    return { run: publicRun(run), done };
  }

  private async execute(job: AutomationJob, run: StoredRun, signal: AbortSignal): Promise<AutomationRunRecord> {
    try {
      const base = this.hooks.resolveCwd ? await this.hooks.resolveCwd(job) : job.cwd;
      if (signal.aborted) throw new Error('巡检被停止了');
      if (job.useWorktree && !base) throw new Error('找不到巡检工作目录，未降级到非隔离执行');
      if (!job.useWorktree && job.setupScript?.trim()) throw new Error('只有隔离巡检允许初始化脚本');
      let dir = base ? resolve(base) : this.dir;
      if (base && !existsSync(dir)) throw new Error(`工作文件夹不存在：${dir}`);
      let isolated = false;
      if (job.useWorktree && base) {
        const repo = await inspectRepo(dir);
        if (!repo.isGit || !repo.root) throw new Error(`「${dir}」不是 git 仓库，没法在独立的 worktree 里巡检。请先把它变成 git 仓库，或者关掉这个巡检的「Worktree 隔离」`);
        if (!repo.head) throw new Error('这个 git 仓库还没有任何提交，没法建 worktree。先提交一次再试');
        const path = join(this.dir, 'worktrees', run.id), branch = `agentcollab/auto-${run.id}`;
        mkdirSync(join(this.dir, 'worktrees'), { recursive: true });
        if (relative(realpathSync(join(this.dir, 'worktrees')), join(realpathSync(this.dir), 'worktrees'))) {
          throw new Error('巡检目录不能指向其他位置');
        }
        await addWorktree(repo.root, path, branch, repo.head);
        Object.assign(run, { worktreePath: path, branch, baseRoot: repo.root, baseBranch: repo.branch, baseHead: repo.head });
        const realRoot = (() => { try { return realpathSync(repo.root); } catch { return resolve(repo.root); } })();
        const realDir = (() => { try { return realpathSync(dir); } catch { return dir; } })();
        const sub = relative(realRoot, realDir);
        if (sub === '..' || sub.startsWith('..' + sep) || isAbsolute(sub)) throw new Error('项目不在原仓库内');
        dir = join(path, sub);
        const actual = relative(realpathSync(path), realpathSync(dir));
        if (actual === '..' || actual.startsWith('..' + sep) || isAbsolute(actual)) throw new Error('项目不在巡检工作区内');
        isolated = true;
      }
      run.workdir = dir;
      this.save('runs');
      if (signal.aborted) throw new Error('巡检被停止了');
      if (isolated) await runSetup(job, dir, signal);
      if (signal.aborted) throw new Error('巡检被停止了');
      if (!this.hooks.execute) throw new Error('没有可以执行巡检的对象');
      const result = await this.hooks.execute(job, dir, {
        signal,
        isolated,
        onTarget: (target) => { run.target = target; this.save('runs'); },
      });
      if (signal.aborted) throw new Error('巡检被停止了');
      run.summary = result.summary;
      // 状态最后一起改：提交、比对 worktree 的时候别人（界面、待办）看到的还是「运行中」，
      // 不会先闪一下「已完成」再变「待审查」
      let status: AutomationRunRecord['status'] = 'done';
      let diffStat = result.diffStat;
      if (run.worktreePath && run.branch && run.baseHead && run.baseRoot) {
        // agent 的改动可能还没提交：只在这个独立的 worktree 里提交，不碰原来的工作区
        await verifyTree(this.dir, run);
        if (signal.aborted) throw new Error('巡检被停止了');
        await commitAll(run.worktreePath, `AgentCollab 定时巡检：${job.name}`);
        const { tree, base, head } = await verifyTree(this.dir, run);
        run.reviewHead = head;
        const { stat } = await reviewDiff(tree, base, head);
        if (signal.aborted) throw new Error('巡检被停止了');
        if (stat) {
          diffStat = stat;
          status = 'pending_review';
        } else {
          // 没改任何文件：没什么要审查的，worktree 和分支直接清掉
          await cleanup(this.dir, run);
        }
      }
      run.diffStat = diffStat;
      run.status = status;
    } catch (error) {
      run.status = 'failed'; run.error = errText(error); run.summary = run.summary || run.error;
    } finally {
      run.finishedAt = Date.now();
      try { this.save('runs'); } catch (error) { console.error('[automation] 保存巡检记录失败', error); }
    }
    return publicRun(run);
  }

  private needsAttention(run: StoredRun) {
    return run.status === 'running' || run.status === 'pending_review' || Boolean(run.worktreePath || run.cleanupWarning);
  }

  listRuns(limit = 50): AutomationRunRecord[] {
    // 只限制普通历史，未决事项始终可见。
    let remaining = Math.max(0, Math.floor(limit));
    return this.runs.filter(r => this.needsAttention(r) || remaining-- > 0).map(publicRun);
  }

  private reviewable(id: string): StoredRun {
    const run = this.runs.find(r => r.id === id);
    if (!run) throw new Error('找不到这次巡检的记录');
    if (run.status === 'merged' && run.cleanupWarning && run.worktreePath && run.reviewHead) return run;
    if (run.status !== 'pending_review' && !(run.status === 'failed' && run.worktreePath)) {
      throw new Error(run.status === 'running' ? '这次巡检还在跑，跑完再审查' : '这次巡检不在待审查状态');
    }
    return run;
  }

  async previewRun(id: string) {
    return preview(this.dir, this.reviewable(id));
  }

  async decideRun(runId: string, decision: ReviewAction, expected?: ReviewSnapshot): Promise<AutomationRunRecord> {
    if (decision !== 'merged' && decision !== 'discarded' && decision !== 'cleanup') throw new Error('无效的巡检操作');
    const run = this.reviewable(runId);
    if ((decision === 'cleanup') !== (run.status === 'merged')) throw new Error('只有已合并且待清理的巡检可以单独清理，不能重复处理');
    if (decision === 'merged' && run.status !== 'pending_review') throw new Error('失败的巡检不能合并');
    if (!expected?.head) throw new Error('请先预览并确认本次巡检改动');
    const key = run.baseRoot ?? run.id;
    if (this.reviews.has(key)) throw new Error('这个仓库正在处理另一次审查，请稍后再试');
    this.reviews.add(key);
    try {
      const { root, tree, head } = await verifyTree(this.dir, run);
      if (head !== expected.head) throw new Error('预览已过期，请重新审查');
      await requireClean(tree, true);
      run.reviewHead = head;
      if (decision === 'merged') {
        await requireClean(root);
        const repo = await inspectRepo(root);
        if (!repo.branch || repo.branch !== run.baseBranch || !repo.head || repo.head !== expected.targetHead) {
          throw new Error('原仓库分支或提交已变化，请切回原分支并重新预览');
        }
        // 传递已审查的提交，不使用随时可能被推进的分支名。
        const merged = await mergeBranch(root, head, '采纳定时巡检的结果：' + run.jobName, { asUser: true });
        if (!merged.ok) {
          if (merged.conflicts.length) await abortMerge(root);
          throw new Error(merged.conflicts.length ? '合并有冲突，已尝试中止，请核对：' + merged.conflicts.slice(0, 5).join('、') : '合并失败：' + merged.output.slice(0, 400));
        }
        // 合并已发生。清理失败不能把它报成未合并，也不能重复应用。
        run.status = 'merged';
        run.cleanupWarning = '已经合并，清理尚未确认，请核对工作区和分支';
        this.save('runs');
      }
      try {
        await cleanup(this.dir, run);
        delete run.cleanupWarning;
      } catch (e) {
        // 目录还在时，丢弃失败可重新预览。目录已删但删分支失败则不能再显示为待审查。
        if (decision === 'discarded' && run.worktreePath) throw e;
        const result = decision === 'discarded' ? '临时目录已移除' : '已经合并';
        run.cleanupWarning = result + '，清理未完成：' + errText(e);
      }
      if (decision !== 'cleanup') run.status = decision;
      this.save('runs');
      return publicRun(run);
    } finally { this.reviews.delete(key); }
  }
}
