import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AutomationJob, AutomationJobInput, AutomationRunRecord, AutomationSchedule } from '../../shared/workbench';
import { abortMerge, addWorktree, commitAll, diffBetween, inspectRepo, mergeBranch, removeWorktree, git } from '../git';
import { runProcess } from '../process';

function cronField(expr: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of expr.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return;
    const [lo, hi] = match[1].split('-').map(Number);
    const start = match[1] === '*' ? min : lo;
    const end = match[1] === '*' ? max : hi ?? (match[2] ? max : lo);
    const step = Number(match[2] ?? 1);
    if (!Number.isSafeInteger(step) || step < 1 || start < min || end > max || start > end) return;
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

/** Wall-clock schedules use local time. Restricted cron day-of-month and weekday fields are ORed. */
export function computeNextRun(schedule: AutomationSchedule, fromMs = Date.now()): number | undefined {
  if (!Number.isFinite(new Date(fromMs).getTime())) return;
  if (schedule.kind === 'interval') {
    const interval = schedule.intervalMin ?? 0;
    const next = fromMs + interval * 60_000;
    return interval > 0 && Number.isFinite(next) ? next : undefined;
  }
  const day = new Date(fromMs);
  if (schedule.kind === 'daily' || schedule.kind === 'weekly') {
    const time = /^(\d\d):(\d\d)$/.exec(schedule.time ?? '');
    if (!time || +time[1] > 23 || +time[2] > 59) return;
    const weekly = schedule.kind === 'weekly', weekday = schedule.weekday ?? -1;
    if (weekly && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) return;
    if (weekly) day.setDate(day.getDate() + (weekday - day.getDay() + 7) % 7);
    day.setHours(+time[1], +time[2], 0, 0);
    if (+day <= fromMs) day.setDate(day.getDate() + (weekly ? 7 : 1));
    return +day;
  }
  const fields = (schedule.cron ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return;
  const [mins, hours, dom, months, dow] = fields.map((f, i) => cronField(f, [0, 0, 1, 1, 0][i], [59, 23, 31, 12, 7][i]));
  if (!mins || !hours || !dom || !months || !dow) return;
  if (dow.has(7)) dow.add(0);
  const sortedHours = [...hours].sort((a, b) => a - b), sortedMinutes = [...mins].sort((a, b) => a - b);
  day.setHours(0, 0, 0, 0);
  // Eight years covers a leap-day schedule across a non-leap century; skip entire nonmatching days.
  for (let i = 0; i <= 8 * 366; i++, day.setDate(day.getDate() + 1)) {
    if (!months.has(day.getMonth() + 1)) continue;
    const d = dom.has(day.getDate()), w = dow.has(day.getDay());
    if (!(fields[2].startsWith('*') || fields[4].startsWith('*') ? d && w : d || w)) continue;
    for (const h of sortedHours) for (const m of sortedMinutes) {
      const next = new Date(day); next.setHours(h, m, 0, 0);
      if (+next > fromMs && next.getHours() === h) return +next;
    }
  }
}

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
// Keep the original review destination even if a job is later edited or deleted.
type StoredRun = AutomationRunRecord & { baseRoot?: string; baseBranch?: string | null; baseHead?: string };
function load<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data)) throw new Error(`定时巡检的记录文件格式不对：${file}`);
  return data;
}

async function runSetup(job: AutomationJob, dir: string) {
  const win = process.platform === 'win32';
  const file = resolve(dir, job.setupScript || `.agentcollab/setup.${win ? 'ps1' : 'sh'}`);
  if (!job.setupScript && !existsSync(file)) return;
  if (!existsSync(file)) throw new Error(`找不到初始化脚本：${file}`);
  const result = await runProcess({
    command: win ? 'powershell.exe' : 'sh',
    args: win ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file] : [file],
    cwd: dir,
    env: process.env,
    timeoutMs: 120_000,
  });
  if (result.timedOut) throw new Error(`初始化脚本 2 分钟还没跑完：${file}`);
  if (result.exitCode !== 0) throw new Error(`初始化脚本失败（${file}）：${(result.spawnError || result.stderr.trim() || `退出码 ${result.exitCode}`).slice(0, 600)}`);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** 给界面看的记录（不带原仓库的内部信息） */
const publicRun = ({ baseRoot: _r, baseBranch: _b, baseHead: _h, ...run }: StoredRun): AutomationRunRecord => ({ ...run });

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
    if (this.runs.length > 200) this.runs = this.runs.filter((r, i) => i < 200 || r.status === 'pending_review' || r.status === 'running');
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
      const base = (await this.hooks.resolveCwd?.(job)) ?? job.cwd;
      let dir = base ? resolve(base) : this.dir;
      if (base && !existsSync(dir)) throw new Error(`工作文件夹不存在：${dir}`);
      let isolated = false;
      if (job.useWorktree && base) {
        const repo = await inspectRepo(dir);
        if (!repo.isGit || !repo.root) throw new Error(`「${dir}」不是 git 仓库，没法在独立的 worktree 里巡检。请先把它变成 git 仓库，或者关掉这个巡检的「Worktree 隔离」`);
        if (!repo.head) throw new Error('这个 git 仓库还没有任何提交，没法建 worktree。先提交一次再试');
        const path = join(this.dir, 'worktrees', run.id), branch = `agentcollab/auto-${run.id}`;
        mkdirSync(join(this.dir, 'worktrees'), { recursive: true });
        await addWorktree(repo.root, path, branch, repo.head);
        Object.assign(run, { worktreePath: path, branch, baseRoot: repo.root, baseBranch: repo.branch, baseHead: repo.head });
        const realRoot = (() => { try { return realpathSync(repo.root); } catch { return resolve(repo.root); } })();
        const realDir = (() => { try { return realpathSync(dir); } catch { return dir; } })();
        const sub = relative(realRoot, realDir);
        dir = sub && !sub.startsWith('..') && !/^[A-Za-z]:/.test(sub) ? join(path, sub) : path;
        isolated = true;
      }
      run.workdir = dir;
      this.save('runs');
      if (base) await runSetup(job, dir);
      if (signal.aborted) throw new Error('巡检被停止了');
      if (!this.hooks.execute) throw new Error('没有可以执行巡检的对象');
      const result = await this.hooks.execute(job, dir, {
        signal,
        isolated,
        onTarget: (target) => { run.target = target; this.save('runs'); },
      });
      run.summary = result.summary;
      // 状态最后一起改：提交、比对 worktree 的时候别人（界面、待办）看到的还是「运行中」，
      // 不会先闪一下「已完成」再变「待审查」
      let status: AutomationRunRecord['status'] = 'done';
      let diffStat = result.diffStat;
      if (run.worktreePath && run.branch && run.baseHead && run.baseRoot) {
        // agent 的改动可能还没提交：只在这个独立的 worktree 里提交，不碰原来的工作区
        await commitAll(run.worktreePath, `AgentCollab 定时巡检：${job.name}`);
        const stat = (await diffBetween(run.worktreePath, run.baseHead, run.branch, 20_000)).stat;
        if (stat) {
          diffStat = stat;
          status = 'pending_review';
        } else {
          // 没改任何文件：没什么要审查的，worktree 和分支直接清掉
          await removeWorktree(run.baseRoot, run.worktreePath).catch(() => {});
          if (!existsSync(run.worktreePath)) {
            await git(run.baseRoot, ['branch', '-D', run.branch]).catch(() => undefined);
            delete run.worktreePath;
            delete run.branch;
          }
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

  listRuns(limit = 50): AutomationRunRecord[] {
    return this.runs.slice(0, Math.max(0, limit)).map(publicRun);
  }

  async decideRun(runId: string, decision: 'merged' | 'discarded'): Promise<AutomationRunRecord> {
    const run = this.runs.find(r => r.id === runId);
    if (decision !== 'merged' && decision !== 'discarded') throw new Error('只能选择合并或丢弃');
    if (!run) throw new Error('找不到这次巡检的记录');
    if (!(run.status === 'pending_review' || (run.status === 'failed' && decision === 'discarded'))) {
      throw new Error(run.status === 'running' ? '这次巡检还在跑，跑完再审查' : '这次巡检不在待审查状态');
    }
    const key = run.baseRoot ?? run.id;
    if (this.reviews.has(key)) throw new Error('这个仓库正在处理另一次审查，请稍后再试');
    this.reviews.add(key);
    try {
      if (run.worktreePath && run.baseRoot && run.branch) {
        if (decision === 'merged') {
          const repo = await inspectRepo(run.baseRoot);
          if (!repo.isGit || !repo.branch || repo.branch !== run.baseBranch) {
            throw new Error(`合并前请把原仓库切回巡检开始时的分支「${run.baseBranch ?? '（当时不在分支上）'}」`);
          }
          if (repo.dirty) throw new Error('原仓库还有没提交的改动，请先提交或暂存，再合并巡检的结果');
          if ((await inspectRepo(run.worktreePath)).dirty) throw new Error('审查快照之后 worktree 里的文件又变了，请重新跑一次巡检');
          const merged = await mergeBranch(run.baseRoot, run.branch, `采纳定时巡检的结果：${run.jobName}`, { asUser: true });
          if (!merged.ok) {
            if (merged.conflicts.length) await abortMerge(run.baseRoot);
            throw new Error(merged.conflicts.length ? `合并有冲突（${merged.conflicts.slice(0, 5).join('、')}），已撤销这次合并。可以手动合并分支 ${run.branch}` : `合并失败：${merged.output.slice(0, 400)}`);
          }
        }
        await removeWorktree(run.baseRoot, run.worktreePath);
        if (existsSync(run.worktreePath)) throw new Error(`没能删掉巡检用的 worktree：${run.worktreePath}`);
        await git(run.baseRoot, ['branch', '-D', run.branch]);
      }
      run.status = decision; this.save('runs');
      return publicRun(run);
    } finally { this.reviews.delete(key); }
  }
}
