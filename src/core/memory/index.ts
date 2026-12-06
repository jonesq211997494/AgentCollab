// 错误记忆：所有项目共用一份「agent 犯过的错和以后怎么避免」。
// - 记：都由 agent 自动记。任务里出错的迹象（验收没通过、跑偏、计划被打回、验证命令失败、评审打回、你中途纠正…）在这里收集，
//   任务结束时总结成教训：有监工的由监工总结（见 oversight/index.ts 的 reflect）；没配监工的由记录员总结——
//   用规划师的 agent，没有规划师就用第一个成员的，只读、新开一个会话。和已经记过的一样就算又犯了一次（记次数），不重复记。
//   你在「记忆」一栏里浏览、修改、停用、置顶、删除。
// - 用：开工前按相关程度挑候选给规划师，规划师挑和这次相关的（写进 spec 的约束、验收标准）；
//   挑好的附在发给成员的提示词里（每个会话一次），监工也知道要盯着哪些。没有规划师时按相关程度取前几条。
// 参考 Reflexion（失败后用语言总结教训）、ExpeL（跨任务积累经验，重复的投票加权而不是重复记）。
import { REPORTER_PID } from '../../shared/groups';
import { DIRECT_LESSONS, PLANNER_CANDIDATES, RECORDER_NAME, RECORDER_PID } from '../../shared/memory';
import { PLANNER_PID, SUPERVISOR_PID } from '../../shared/oversight';
import type { AgentId, Lesson, LessonRef, LessonSource, MemorySettings, RunEventBody } from '../../shared/types';
import type { RunContext } from '../engine/context';
import { clip } from '../group/prompts';
import { taskLanguage } from '../oversight/team';
import { CancelledError, errorMessage } from '../util';
import { parseReflection, type ParsedReflection } from './parse';
import { lessonLine, plannerLessonsText, recorderReflectPrompt, supervisorLessonsText, type ReflectInput } from './prompts';
import { detectStack, rankLessons } from './select';
import type { LessonStore } from './store';

export { parseReflection, type ParsedReflection } from './parse';
export { lessonLine, membersBlock, type ReflectInput } from './prompts';
export { detectStack, projectKey, rankLessons, sameProject, similarity, terms } from './select';
export { LessonStore, type ReflectedLesson } from './store';

export function lessonRef(l: Lesson): LessonRef {
  return { id: l.id, title: l.title, lesson: l.lesson, scope: l.scope, count: l.count };
}

export interface TaskMemoryOptions {
  store: LessonStore;
  settings: MemorySettings;
  cwd: string;
  /** 这次的要求（可以再加上项目说明）：按它挑相关的 */
  task: string;
  /** 记下来的错误是在哪儿犯的 */
  source: LessonSource;
  /** 没配监工时，记录员用谁的 agent（规划师的）；不给就用这个任务里第一个成员的 */
  recorder?: { agent: AgentId; model?: string };
  /** 写给人看的内容用什么语言（不给就按这次的要求判断） */
  language?: string;
}

/** 有监工时由监工总结：给它材料，它回总结（没总结成返回 null） */
export type SupervisorReflect = (o: ReflectInput) => Promise<ParsedReflection | null>;

/** 这些参与者的回合不算团队干的活（规划师、监工、记录员、汇报员） */
const NOT_TEAM = new Set<string>([PLANNER_PID, SUPERVISOR_PID, RECORDER_PID, REPORTER_PID]);
/** 一个任务最多留几条出错的迹象、几行过程 */
const MAX_MISTAKES = 16;
const MAX_LOG = 24;

/** 一个任务的错误记忆 */
export class TaskMemory {
  /** 这次提醒团队的 */
  given: Lesson[] = [];
  /** 这个任务里出错的迹象（同样的只记一次）：任务结束时据此总结教训 */
  readonly mistakes: string[] = [];
  /** 团队做了什么（简短的；没配监工时给记录员看） */
  private readonly log: string[] = [];
  private result = '';
  private readonly titles = new Map<string, string>();
  private applied = false;

  private constructor(
    private readonly ctx: RunContext,
    private readonly o: TaskMemoryOptions,
    /** 按相关程度排好的候选（给规划师挑） */
    readonly candidates: Lesson[],
  ) {}

  /** 开工前建好（读出记忆、按相关程度排好），挂到 ctx.memory 上，并开始收集出错的迹象 */
  static async attach(ctx: RunContext, o: TaskMemoryOptions): Promise<TaskMemory> {
    let candidates: Lesson[] = [];
    if (o.settings.use) {
      await o.store.load();
      const agents = [...new Set(ctx.participants.map((p) => p.agent))];
      const stack = await detectStack(o.cwd).catch(() => new Set<string>());
      candidates = rankLessons(o.store.list(), { cwd: o.cwd, text: o.task, agents, stack }).slice(0, PLANNER_CANDIDATES);
    }
    const m = new TaskMemory(ctx, o, candidates);
    ctx.memory = m;
    ctx.onEvent((e) => m.observe(e));
    return m;
  }

  private line(l: Lesson, detail = false): string {
    return lessonLine(l, { nameOf: (id) => this.ctx.agentName(id), detail });
  }

  lines(list: Lesson[]): string {
    return list.map((l) => this.line(l)).join('\n');
  }

  /** 规划师看的候选；没有就是空字符串 */
  plannerText(): string {
    return this.candidates.length ? plannerLessonsText(this.candidates.map((l) => this.line(l, true)).join('\n')) : '';
  }

  /** 监工要盯着的：这次提醒过团队的 */
  supervisorText(): string {
    return this.given.length ? supervisorLessonsText(this.lines(this.given)) : '';
  }

  /**
   * 定下来这次提醒团队的：规划师挑了就用它挑的（置顶的总带上），没挑就按相关程度取前几条。
   * 只定一次；之后发给成员的提示词里都带上（同一个会话在一个任务里只发一次）。
   */
  apply(picked?: string[], max = this.o.settings.perTask): void {
    if (this.applied) return;
    this.applied = true;
    if (!this.o.settings.use || !this.candidates.length) return;
    let by: 'planner' | 'auto' = 'auto';
    let list = [...this.candidates];
    if (picked) {
      by = 'planner';
      const want = new Set(picked.map((s) => s.toUpperCase()));
      list = list.filter((l) => l.pinned || want.has(l.id));
    }
    list = list.slice(0, Math.max(0, max));
    if (!list.length) return;
    this.given = list;
    this.ctx.setLessons(list.map((l) => ({ id: l.id, agents: l.agents, line: this.line(l) })));
    this.ctx.emit({ type: 'lessons.used', by, lessons: list.map(lessonRef) });
    this.o.store.markUsed(list.map((l) => l.id));
  }

  /** 直接对话（@ 成员）：少带几条 */
  applyDirect(): void {
    this.apply(undefined, Math.min(DIRECT_LESSONS, this.o.settings.perTask));
  }

  /** 总结时参考的：已经记过、和这次相关、但没提醒团队的（免得重复记） */
  similar(): Lesson[] {
    const given = new Set(this.given.map((l) => l.id));
    return this.candidates.filter((l) => !given.has(l.id)).slice(0, 8);
  }

  // ---------------- 出错的迹象 ----------------

  /** 记一条出错的迹象（同样的只记一次，最多留最近 16 条） */
  mistake(text: string): void {
    const t = clip(text.replace(/\s+/g, ' ').trim(), 600);
    if (!t || this.mistakes.includes(t)) return;
    this.mistakes.push(t);
    if (this.mistakes.length > MAX_MISTAKES) this.mistakes.shift();
  }

  /** 项目组：任务进行中你在组里插话（不是回答提问）——可能是在纠正团队，总结时判断 */
  userInterjected(text: string): void {
    this.mistake(`The user stepped in while the team was working (judge whether this corrects a mistake): ${clip(text, 500)}`);
  }

  private nameOf(pid: string): string {
    return this.ctx.participants.find((p) => p.id === pid)?.name ?? pid;
  }

  private addLog(text: string): void {
    this.log.push(text);
    if (this.log.length > MAX_LOG) this.log.shift();
  }

  /** 验证没通过、评审或复核打回算出错；同时记下团队做了什么（给记录员看） */
  private observe(e: RunEventBody): void {
    switch (e.type) {
      case 'turn.start':
        if (!NOT_TEAM.has(e.pid)) this.titles.set(e.turnId, e.title);
        break;
      case 'turn.end': {
        const title = this.titles.get(e.turnId);
        this.titles.delete(e.turnId);
        if (NOT_TEAM.has(e.pid) || e.cancelled) break;
        const what = title ? ` "${clip(title, 80)}"` : '';
        this.addLog(
          e.ok
            ? `${this.nameOf(e.pid)} finished${what}: ${clip(e.text.replace(/\s+/g, ' '), 300)}`
            : `${this.nameOf(e.pid)} failed${what}: ${clip(e.error ?? 'unknown error', 200)}`,
        );
        break;
      }
      case 'check':
        this.addLog(`Check \`${clip(e.command, 120)}\` ${e.ok ? 'passed' : `failed (exit ${e.exitCode ?? '?'})`}${e.label ? ` [${e.label}]` : ''}`);
        // 预期失败的（TDD 先写的测试）不算；验收前的检查没通过会算进验收结果
        if (!e.ok && !/预期失败|验收前检查/.test(e.label ?? '')) {
          this.mistake(`Verification \`${clip(e.command, 120)}\`${e.label ? ` [${e.label}]` : ''} failed (exit ${e.exitCode ?? '?'}): ${clip(e.output.slice(-300), 300)}`);
        }
        break;
      case 'note':
        if (e.mistake) {
          this.mistake(e.text);
          this.addLog(`Note: ${clip(e.text, 300)}`);
        }
        break;
      case 'result':
        this.result = `${e.title}\n\n${clip(e.markdown, 1500)}`;
        break;
    }
  }

  // ---------------- 总结教训 ----------------

  /** 这个任务用到的 agent：id = 名字 — 谁在用 */
  private agentList(): { ids: AgentId[]; text: string } {
    const by = new Map<AgentId, string[]>();
    for (const p of this.ctx.participants) by.set(p.agent, [...(by.get(p.agent) ?? []), p.name]);
    const ids = [...by.keys()];
    return { ids, text: ids.map((a) => `- ${a} = ${this.ctx.agentName(a)} — used by ${by.get(a)!.join(', ')}`).join('\n') };
  }

  /**
   * 任务结束：这次出过错就总结教训，记进错误记忆（所有项目共用）。没出过错不总结（不多花一次调用）。
   * supervisor：有监工时由监工总结（它一直看着，知道来龙去脉）；不给就请记录员总结。
   */
  async reflect(supervisor?: SupervisorReflect): Promise<void> {
    if (!this.o.settings.record || !this.mistakes.length || this.ctx.signal.aborted) return;
    const agents = this.agentList();
    const input: ReflectInput = { mistakes: this.mistakes.splice(0), given: this.lines(this.given), similar: this.lines(this.similar()), agents: agents.text };
    try {
      const r = supervisor ? await supervisor(input) : await this.recorderReflect(input);
      if (r) await this.record(r, agents.ids, supervisor ? 'supervisor' : 'recorder');
    } catch (e) {
      if (e instanceof CancelledError || this.ctx.signal.aborted) return;
      this.ctx.note(`没能把这次的教训记进错误记忆：${clip(errorMessage(e), 160)}`, 'warn');
    }
  }

  /** 没配监工：请记录员总结（规划师或第一个成员用的 agent；只读、新开一个会话） */
  private async recorderReflect(input: ReflectInput): Promise<ParsedReflection | null> {
    const who = this.o.recorder ?? this.ctx.participants[0];
    if (!who) return null;
    const p = this.ctx.extra({ id: RECORDER_PID, role: RECORDER_NAME, agent: who.agent, model: who.model, permission: 'read', label: RECORDER_NAME });
    const prompt = recorderReflectPrompt({
      ...input,
      task: this.ctx.baseTask,
      cwd: this.o.cwd,
      language: this.o.language ?? taskLanguage(this.ctx.baseTask),
      log: this.log,
      result: this.result,
    });
    const { turn, data } = await this.ctx.askJson(p, prompt, { title: '总结教训', permission: 'read', parse: parseReflection });
    if (!turn.ok || !data) {
      this.ctx.note(`${RECORDER_NAME}这次没能总结教训${turn.ok ? '（回复的格式不对）' : `：${clip(turn.error ?? '未知错误', 160)}`}。`, 'warn');
      return null;
    }
    return data;
  }

  /** 记下总结出来的；agents 是这个任务用到的 agent（说「和某个 agent 有关」时只认这些） */
  async record(r: ParsedReflection, agents: AgentId[], by: 'supervisor' | 'recorder' = 'supervisor'): Promise<void> {
    if (!r.lessons.length && !r.repeated.length) return;
    const res = await this.o.store.record(r.lessons, r.repeated, { cwd: this.o.cwd, source: this.o.source, confirmNew: this.o.settings.confirmNew, agents, by });
    if (!res.added.length && !res.repeated.length) return;
    this.ctx.emit({
      type: 'lessons.recorded',
      added: res.added.map(lessonRef),
      repeated: res.repeated.map(lessonRef),
      pending: this.o.settings.confirmNew && res.added.length > 0,
      by,
    });
  }
}
