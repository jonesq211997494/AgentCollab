// 员工：公司里的 AI 员工，可以在不同的项目组里复用，越干越熟练。
// - 带着经验干活：开工前按这次的要求挑出员工自己记下的相关经验（每人最多几条），附在发给他的提示词后面（每个会话一次）。
// - 总结经验：任务结束后（被停止的不算），参与干活的员工各自回顾一次（只读、新开一个会话、并行）：
//   练到了哪些技能（经验值加一，攒够了升级：入门 → 熟练 → 精通 → 专家）、学到了什么（最多 3 条）、哪些旧经验帮上了忙。
// - 专长：项目负责人、规划师安排工作和选协同方式时能看到每个人的岗位、主攻和技能等级，活自然会落到擅长的人身上。
// 参考 Generative Agents（反思沉淀成长期记忆）、ChatDev 经验共学（Experiential Co-Learning）、Voyager（技能库越用越多）。
import { GROWTH_PID_PREFIX, GROWTH_TITLE } from '../../shared/staff';
import type { GroupEventBody, GrowthSettings, KnowledgeNote, RunEventBody, StaffSource } from '../../shared/types';
import type { RunContext } from '../engine/context';
import { clip } from '../group/prompts';
import { CancelledError, errorMessage, mapLimit } from '../util';
import { parseGrowth } from './parse';
import { growthPrompt, knowhowBlock, noteLine } from './prompts';
import { rankNotes } from './select';
import type { EmployeeStore } from './store';

export { parseChoice, parseGrowth, resolveStyle, type ParsedChoice } from './parse';
export { STYLE_GUIDE, chooserPrompt, growthPrompt, knowhowBlock, noteLine } from './prompts';
export { noteApplies, rankNotes } from './select';
export { EmployeeStore, type GrowthRecord, type Learned, type LearnedNote, type LevelUp } from './store';

/** 直接对话（@ 成员）时少带几条 */
const DIRECT_KNOWHOW = 3;
/** 一个员工在一个任务里最多记几件事 */
const MAX_WORK = 12;

export interface TaskGrowthOptions {
  store: EmployeeStore;
  settings: GrowthSettings;
  cwd: string;
  /** 这次的要求（再加上项目说明）：按它挑相关的经验 */
  task: string;
  /** 项目组的名字 */
  team: string;
  source: StaffSource;
  /** 这个任务里的成员（参与者编号 → 员工编号） */
  members: Record<string, string>;
  language: string;
  /** 发项目组的事件（员工总结了经验） */
  emit: (e: GroupEventBody) => void;
  /** 直接对话：少带几条经验，不总结 */
  direct?: boolean;
}

/** 一个任务里员工的成长 */
export class TaskGrowth {
  /** 每个成员这次带着的经验 */
  readonly given = new Map<string, KnowledgeNote[]>();
  private readonly work = new Map<string, string[]>();
  /** 每个成员做成了几步 */
  private readonly done = new Map<string, number>();
  private readonly context: string[] = [];
  private readonly titles = new Map<string, string>();
  private result = '';
  /** 规划师说这只是个问答：不用总结 */
  private trivial = false;

  private constructor(
    private readonly ctx: RunContext,
    private readonly o: TaskGrowthOptions,
  ) {}

  /** 开工前建好：挑好每个员工要带着的经验，开始记录各自做了什么 */
  static async attach(ctx: RunContext, o: TaskGrowthOptions): Promise<TaskGrowth> {
    await o.store.load();
    const g = new TaskGrowth(ctx, o);
    if (o.settings.use) g.inject(o.direct ? Math.min(DIRECT_KNOWHOW, o.settings.perTask) : o.settings.perTask);
    for (const p of ctx.participants) {
      if (o.members[p.id] && p.roleLabel && ctx.config.mode !== 'group') g.addWork(p.id, `Your role in the "${ctx.config.mode}" flow: ${p.role} (${p.roleLabel})`);
    }
    ctx.onEvent((e) => g.observe(e));
    return g;
  }

  private inject(max: number): void {
    for (const [pid, empId] of Object.entries(this.o.members)) {
      const e = this.o.store.get(empId);
      if (!e?.notes.length) continue;
      const picked = rankNotes(e, { cwd: this.o.cwd, text: this.o.task }).slice(0, Math.max(0, max));
      if (!picked.length) continue;
      this.given.set(pid, picked);
      this.ctx.setKnowhow(pid, knowhowBlock(picked.map(noteLine)));
      this.o.store.markUsed(empId, picked.map((k) => k.id));
    }
  }

  private addWork(pid: string, line: string): void {
    const list = this.work.get(pid) ?? [];
    list.push(`- ${line}`);
    if (list.length > MAX_WORK) list.splice(1, 1);
    this.work.set(pid, list);
  }

  private addContext(line: string): void {
    this.context.push(`- ${line}`);
    if (this.context.length > 10) this.context.shift();
  }

  /** 自主协同：负责人给成员安排的活 */
  assigned(pid: string, instruction: string, from: string): void {
    if (this.o.members[pid]) this.addWork(pid, `Assignment from ${from}: ${clip(instruction.replace(/\s+/g, ' '), 400)}`);
  }

  private observe(e: RunEventBody): void {
    switch (e.type) {
      case 'turn.start':
        if (this.o.members[e.pid]) this.titles.set(e.turnId, e.title);
        break;
      case 'turn.end': {
        const title = this.titles.get(e.turnId);
        this.titles.delete(e.turnId);
        if (!this.o.members[e.pid] || e.cancelled) break;
        const what = title ? ` "${clip(title, 80)}"` : '';
        if (e.ok) {
          this.done.set(e.pid, (this.done.get(e.pid) ?? 0) + 1);
          this.addWork(e.pid, `You finished${what}. Your reply: ${clip(e.text.replace(/\s+/g, ' '), 500)}`);
        } else this.addWork(e.pid, `Your step${what} failed: ${clip(e.error ?? 'unknown error', 200)}`);
        break;
      }
      case 'check':
        this.addContext(`Check \`${clip(e.command, 120)}\` ${e.ok ? 'passed' : `failed (exit ${e.exitCode ?? '?'})`}${e.label ? ` [${e.label}]` : ''}`);
        break;
      case 'note':
        if (e.mistake) this.addContext(`Problem found: ${clip(e.text, 300)}`);
        break;
      case 'plan':
        if (e.complexity === 'trivial') this.trivial = true;
        else if (e.version === 1 || e.reason === 'replan') this.trivial = false;
        break;
      case 'supervise':
        if (e.verdict === 'drifting' || e.verdict === 'stalled') this.addContext(`Supervisor: the work was ${e.verdict}. ${clip(e.summary, 200)}`);
        break;
      case 'acceptance':
        this.addContext(
          `Acceptance round ${e.round}: ${e.passed ? 'passed' : 'NOT passed'}. ${clip(e.summary, 200)}${
            e.passed ? '' : ` Gaps: ${clip([...e.criteria.filter((c) => c.status !== 'met').map((c) => c.text), ...e.issues.map((i) => i.description)].join('; '), 300)}`
          }`,
        );
        break;
      case 'result':
        this.result = `${e.title}\n\n${clip(e.markdown, 1200)}`;
        break;
    }
  }

  /** 做成过至少一步的成员 */
  workers(): string[] {
    return [...this.done.keys()].filter((pid) => this.o.members[pid]);
  }

  /**
   * 任务结束：做成过至少一步的员工任务数加一；开着「总结经验」时各自总结（并行；只是个问答的不总结）。
   * 被停止了就不再总结（已经记下的不受影响）。
   */
  async learn(): Promise<void> {
    if (this.o.direct) return;
    const pids = this.workers();
    if (!pids.length) return;
    await this.o.store.recordWork(pids.map((pid) => this.o.members[pid]));
    if (!this.o.settings.learn || this.trivial || this.ctx.signal.aborted) return;
    await mapLimit(pids, this.ctx.maxParallel, (pid) => this.grow(pid));
  }

  private async grow(pid: string): Promise<void> {
    const empId = this.o.members[pid];
    const e = this.o.store.get(empId);
    const member = this.ctx.participants.find((p) => p.id === pid);
    if (!e || !member) return;
    try {
      const p = this.ctx.extra({ id: `${GROWTH_PID_PREFIX}${pid}`, role: GROWTH_TITLE, agent: member.agent, model: member.model, permission: 'read', label: e.name });
      const prompt = growthPrompt({
        employee: e,
        team: this.o.team,
        cwd: this.o.cwd,
        task: this.ctx.baseTask,
        work: this.work.get(pid) ?? [],
        context: this.context,
        result: this.result,
        given: (this.given.get(pid) ?? []).map(noteLine),
        language: this.o.language,
      });
      const { turn, data } = await this.ctx.askJson(p, prompt, { title: GROWTH_TITLE, permission: 'read', parse: parseGrowth });
      if (!turn.ok || !data) {
        if (!this.ctx.signal.aborted) this.ctx.note(`${e.name}这次没能总结经验${turn.ok ? '（回复的格式不对）' : `：${clip(turn.error ?? '未知错误', 160)}`}。`, 'warn');
        return;
      }
      const rec = await this.o.store.recordGrowth(empId, data, { cwd: this.o.cwd, source: this.o.source });
      if (!rec || (!rec.notes.length && !rec.skills.length && !rec.helped.length)) return;
      this.o.emit({
        type: 'staff.growth',
        pid,
        employeeId: empId,
        name: e.name,
        notes: rec.notes.map((k) => ({ id: k.id, text: k.text, ...(k.skill ? { skill: k.skill } : {}) })),
        skills: rec.skills,
        helped: rec.helped,
      });
    } catch (err) {
      if (err instanceof CancelledError || this.ctx.signal.aborted) return;
      this.ctx.note(`${e.name}总结经验时出错了：${clip(errorMessage(err), 160)}`, 'warn');
    }
  }
}
