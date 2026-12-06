// 规划师和监工：项目组和协同运行共用。
// - 规划师：开工前把你的要求写成 spec（目标、范围、验收标准）和协同计划，有不清楚的先问你；项目组里还维护项目蓝图。
// - 监工：复杂的任务先审计划；做的过程中按复杂度隔几步检查一次（某一步做得太久也会去看一眼），发现跑偏、停滞及时纠正，
//   连续停滞就请规划师重新规划；收尾前按验收标准逐条验收，没通过就返工（有轮数上限）。
// 力度随任务复杂度变化：问答不规划也不验收，简单的只验收，越复杂查得越勤（参考 Anthropic 多 agent 研究系统的「按复杂度分配投入」）。
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join as pjoin, resolve } from 'node:path';
import {
  MAX_REPLANS,
  PLANNER_NAME,
  PLANNER_PID,
  STALL_LIMIT,
  SUPERVISOR_NAME,
  SUPERVISOR_PID,
  VERDICT_LABEL,
  COMPLEXITY_LABEL,
} from '../../shared/oversight';
import { RECORDER_PID } from '../../shared/memory';
import type { CriterionCheck, PlanStep, PlannerConfig, RunEventBody, SupervisorConfig, TaskComplexity } from '../../shared/types';
import type { Participant, RunContext } from '../engine/context';
import { join, preamble, section } from '../engine/prompts';
import { git } from '../git';
import { clip } from '../group/prompts';
import { parseReflection } from '../memory/parse';
import { CancelledError, errorMessage } from '../util';
import { extractBlueprint, parseAcceptance, parseCheck, parsePlan, parseReview, proseOf, type ParsedAcceptance, type ParsedCheck, type ParsedPlan } from './parse';
import {
  planMarkdown,
  plannerPrompts,
  plannerRevisePrompt,
  specBrief,
  supervisorAcceptPrompts,
  supervisorCheckPrompts,
  supervisorReflectPrompts,
  supervisorReviewPrompts,
  tailLog,
  taskCard,
  type LogLine,
  type OversightEnv,
  type PlanState,
  type ReviseReason,
  type SupervisorInput,
} from './prompts';

export { planMarkdown, taskCard, type PlanState } from './prompts';

/** 规划师和监工需要的服务（项目组和协同运行各自提供） */
export interface OversightHost {
  /** 团队情况（每次用的时候现取：组里的语言、成员可能变） */
  env(): OversightEnv;
  /** 规划时参考的之前的对话 */
  history?(): string;
  /** 项目蓝图（项目组才有） */
  blueprint?: { get(): string | undefined; set(markdown: string): void };
  /** 规划师有不清楚、又必须先弄清楚的地方：问你，返回你的回答（空字符串表示跳过，按规划师的假设做） */
  askUser(question: string): Promise<string>;
  /** 计划里写的负责人（M2、称呼、角色）→ 参与者编号和称呼 */
  resolveOwner(ref: string): { id: string; name: string } | undefined;
  /** 现在谁在做什么（不提供就用自己记的） */
  now?(): string;
  /** 值得马上告诉你的事（跑偏、停滞、卡住） */
  alert?(text: string): void;
  /** 写 spec.md 的目录（.agentcollab）；不写就不传 */
  docsDir?: string;
  /**
   * 监工的提醒怎么交给团队。
   * conversation：发到组里（自主协同：主持和成员下一步都看得到，任务卡里也有）；
   * prompt：附在之后发给成员的提示词后面（预设流程：流程是固定的，只能这样提醒）。
   */
  steer: 'conversation' | 'prompt';
  /** 这些参与者的回合不记进动态（自主协同的主持：它的决定另外记） */
  skipPids?: string[];
}

interface Track {
  pid: string;
  title: string;
  start: number;
  toolIds: Set<string>;
  tools: string[];
  edits: string[];
  counts: Record<string, number>;
  /** 监工已经看过几次 */
  peeks: number;
}

export const DOCS_DIR = '.agentcollab';

/**
 * 准备 .agentcollab 目录。在 git 仓库里把它加进 .git/info/exclude（只在本机生效，不改 .gitignore），
 * 免得规划文档出现在成员的改动、评审的 diff 和提交里。
 */
export async function prepareDocsDir(cwd: string): Promise<string> {
  const dir = pjoin(cwd, DOCS_DIR);
  await mkdir(dir, { recursive: true });
  try {
    const r = await git(cwd, ['rev-parse', '--git-path', 'info/exclude'], 15_000);
    const out = r.stdout.trim();
    if (r.code === 0 && out) {
      const file = resolve(cwd, out);
      const text = await readFile(file, 'utf8').catch(() => '');
      const has = text.split(/\r?\n/).some((l) => [DOCS_DIR, `${DOCS_DIR}/`, `/${DOCS_DIR}`, `/${DOCS_DIR}/`].includes(l.trim()));
      if (!has) {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, `${text && !text.endsWith('\n') ? '\n' : ''}# AgentCollab 的规划文档（只在本机忽略）\n${DOCS_DIR}/\n`);
      }
    }
  } catch {
    /* 不是 git 仓库，或者没装 git */
  }
  return dir;
}

function fmtSecs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function toolSummary(t?: Track): string {
  if (!t || !t.toolIds.size) return '';
  const parts: string[] = [];
  const edit = t.counts.edit ?? 0;
  const shell = t.counts.shell ?? 0;
  const reads = (t.counts.read ?? 0) + (t.counts.search ?? 0);
  if (edit) parts.push(`${edit} edit(s)${t.edits.length ? ` (${t.edits.slice(0, 4).join(', ')})` : ''}`);
  if (shell) parts.push(`${shell} command(s)`);
  if (reads) parts.push(`${reads} read/search`);
  return parts.length ? ` — ${parts.join(', ')}` : '';
}

const REVISE_TITLE: Record<ReviseReason, string> = {
  review: '按监工的意见修改计划',
  user: '按你的意见修改计划',
  answers: '按你的回答完善计划',
  replan: '重新规划',
};

/** 验收没通过的地方，写成返工的清单 */
export function gapsText(r: Pick<ParsedAcceptance, 'criteria' | 'issues' | 'summary'>): string {
  const lines: string[] = [];
  for (const c of r.criteria) if (c.status === 'unmet' || c.status === 'partial') lines.push(`- ${c.id} (${c.status}) ${c.text}${c.note ? ` — ${c.note}` : ''}`);
  for (const i of r.issues) lines.push(`- [${i.severity.toUpperCase()}] ${i.description}${i.file ? ` (${i.file})` : ''}`);
  if (!lines.length && r.summary) lines.push(`- ${r.summary}`);
  return lines.join('\n');
}

export class Oversight {
  readonly planner?: Participant;
  readonly supervisor?: Participant;
  plan?: PlanState;
  /** 各条验收标准的状态（监工最近一次的判断） */
  readonly status = new Map<string, CriterionCheck>();
  /** 监工最新的提醒（任务卡里带上） */
  guidance = '';
  /** 连续几次没有进展 */
  stall = 0;
  replans = 0;
  /** 验收结果：undefined 表示没有验收 */
  accepted?: boolean;
  /** 你确认计划时补充的要求 */
  private readonly userNotes: string[] = [];
  private readonly log: LogLine[] = [];
  /** 监工看到了第几条动态 */
  private seen = 0;
  /** 监工看过的计划版本 */
  private sawPlan = 0;
  private checks = 0;
  private turnsDone = 0;
  private readonly tracks = new Map<string, Track>();
  /** 监工的调用一个接一个来（它只有一个会话） */
  private queue: Promise<unknown> = Promise.resolve();
  private checkQueued = false;
  private peeking = false;
  private peekTimer?: NodeJS.Timeout;
  private watching = false;
  private stallAlerted = false;
  private fullPlanPrompt = '';
  /** 规划师回复里带的蓝图（补发 JSON 时它不一定再写一遍，所以从每次回复里收） */
  private pendingBlueprint?: string;
  private lastResult = '';
  private docsWarned = false;
  /** 监工已经在提示词里看过这次提醒团队的错误记忆 */
  private lessonsSeen = false;
  private readonly unsub: () => void;

  constructor(
    private readonly ctx: RunContext,
    private readonly cfg: { planner?: PlannerConfig | null; supervisor?: SupervisorConfig | null },
    private readonly host: OversightHost,
  ) {
    if (cfg.planner) {
      this.planner = ctx.extra({ id: PLANNER_PID, role: PLANNER_NAME, agent: cfg.planner.agent, model: cfg.planner.model, permission: 'read', label: PLANNER_NAME });
    }
    if (cfg.supervisor) {
      this.supervisor = ctx.extra({
        id: SUPERVISOR_PID,
        role: SUPERVISOR_NAME,
        agent: cfg.supervisor.agent,
        model: cfg.supervisor.model,
        permission: 'read',
        label: SUPERVISOR_NAME,
      });
    }
    this.unsub = ctx.onEvent((e) => this.observe(e));
  }

  /** 没有计划时按「中等」对待（只有监工的时候） */
  get complexity(): TaskComplexity {
    return this.plan?.complexity ?? 'standard';
  }

  /** 这个任务有监工把关（问答类的不用） */
  get supervised(): boolean {
    return Boolean(this.supervisor) && this.complexity !== 'trivial';
  }

  get fixRounds(): number {
    return Math.max(0, this.cfg.supervisor?.fixRounds ?? 0);
  }

  /** 给主持、成员看的任务卡（me：看的人，计划里他负责的步骤会标出来） */
  card(me?: string): string {
    return taskCard(this.plan, this.status, { me, guidance: [this.guidance, ...this.userNotes.map((n) => `User's extra instruction: ${n}`)].filter(Boolean).join('\n') });
  }

  /** 这个任务已经有结果了（预设流程正常跑完会发结果；中途被你取消的没有） */
  get hasResult(): boolean {
    return Boolean(this.lastResult);
  }

  /** 附在协作模式任务后面的 spec */
  brief(): string {
    if (!this.plan?.spec) return '';
    return [specBrief(this.plan), ...this.userNotes.map((n) => `User's extra instruction: ${n}`)].join('\n');
  }

  /** 你补充的要求（确认计划时、任务卡住你回答时写的）：之后的任务卡里都带上 */
  addUserNote(text: string): void {
    this.userNotes.push(clip(text, 1000));
    this.addLine(`The user added an instruction: ${clip(text, 800)}`);
  }

  /** 记一条动态（主持的决定、你插的话这类上下文里看不到的事） */
  addLine(text: string): void {
    this.log.push({ ts: Date.now(), text: clip(text, 1500) });
  }

  /**
   * 记一条出错的迹象（验收没通过、跑偏、计划被打回…）：交给这个任务的错误记忆，任务结束时据此总结教训。
   * 验证没通过、评审打回、你中途插话由错误记忆自己收集（没有规划师和监工的任务也要记）。
   */
  private mistake(text: string): void {
    this.ctx.memory?.mistake(text);
  }

  private nameOf(pid: string): string {
    return this.ctx.participants.find((p) => p.id === pid)?.name ?? pid;
  }

  private skip(pid: string): boolean {
    return pid === PLANNER_PID || pid === SUPERVISOR_PID || pid === RECORDER_PID || Boolean(this.host.skipPids?.includes(pid));
  }

  private observe(e: RunEventBody): void {
    switch (e.type) {
      case 'turn.start':
        if (!this.skip(e.pid)) this.tracks.set(e.turnId, { pid: e.pid, title: e.title, start: Date.now(), toolIds: new Set(), tools: [], edits: [], counts: {}, peeks: 0 });
        break;
      case 'turn.event': {
        const t = this.tracks.get(e.turnId);
        const ev = e.event;
        if (t && ev.type === 'tool' && !t.toolIds.has(ev.id)) {
          t.toolIds.add(ev.id);
          t.counts[ev.kind] = (t.counts[ev.kind] ?? 0) + 1;
          const title = clip(ev.title || ev.name, 120);
          t.tools.push(title);
          if (t.tools.length > 6) t.tools.shift();
          if (ev.kind === 'edit' && t.edits.length < 8) t.edits.push(title);
        }
        break;
      }
      case 'turn.end': {
        if (e.pid === PLANNER_PID && e.ok) {
          const bp = extractBlueprint(e.text);
          if (bp) this.pendingBlueprint = bp;
        }
        const t = this.tracks.get(e.turnId);
        this.tracks.delete(e.turnId);
        if (this.skip(e.pid) || e.cancelled) break;
        const who = this.nameOf(e.pid);
        const what = t ? ` "${t.title}"` : '';
        this.turnsDone++;
        if (e.ok) this.addLine(`${who} finished${what} in ${fmtSecs(e.durationMs)}${toolSummary(t)}. Reply: ${clip(e.text, 900)}`);
        else this.addLine(`${who} failed${what}: ${clip(e.error ?? 'unknown error', 300)}`);
        if (this.watching) this.afterTurn(!e.ok);
        break;
      }
      case 'check':
        // 没通过算不算出错，由错误记忆判断（预期失败的不算）
        this.addLine(`Check \`${e.command}\` ${e.ok ? 'passed' : `failed (exit ${e.exitCode ?? '?'}): ${clip(e.output.slice(-600), 600)}`}${e.label ? ` [${e.label}]` : ''}`);
        break;
      case 'phase':
        this.addLine(`Phase: ${e.title}${e.detail ? ` — ${e.detail}` : ''}`);
        break;
      case 'note':
        if (e.level === 'warn' || e.level === 'error') this.addLine(`Note: ${clip(e.text, 300)}`);
        break;
      case 'ask':
        this.addLine(`Asked the user: ${clip(e.question, 300)}`);
        break;
      case 'answer':
        this.addLine(`The user chose: ${e.choice}${e.note ? ` (${clip(e.note, 300)})` : ''}`);
        break;
      case 'result':
        this.lastResult = `${e.title}\n\n${e.markdown}`;
        this.addLine(`Result posted: ${e.title} — ${clip(e.markdown, 1200)}`);
        break;
    }
  }

  // ---------------- 规划 ----------------

  /** 开工前：规划（有问题先问你）→ 复杂的先由监工审计划 → 需要的话请你确认；然后开始盯着 */
  async prepare(): Promise<void> {
    if (this.planner) {
      await this.makePlan();
      if (this.plan && this.plan.complexity !== 'trivial') {
        await this.resolveQuestions();
        if (this.supervisor && this.plan.complexity === 'complex') await this.reviewPlan();
        if (this.cfg.planner?.approve) await this.approval();
      }
    }
    // 错误记忆：规划师挑了就提醒它挑的（问答类的没挑就只带置顶的），没挑或者没有规划师就按相关程度取前几条
    this.ctx.memory?.apply(this.plan?.useLessons ?? (this.plan?.complexity === 'trivial' ? [] : undefined));
    if (this.supervised && (this.cfg.supervisor?.peekMin ?? 0) > 0) this.startPeeks(this.cfg.supervisor!.peekMin);
    await this.writeDocs();
  }

  private async makePlan(): Promise<void> {
    const p = this.planner!;
    const env = this.host.env();
    const withBlueprint = Boolean(this.host.blueprint);
    const pr = plannerPrompts(env, { blueprint: this.host.blueprint?.get(), history: this.host.history?.(), withBlueprint, lessons: this.ctx.memory?.plannerText() });
    this.fullPlanPrompt = pr.full;
    this.ctx.phase('规划', `${PLANNER_NAME}把要求写成 spec 和协同计划`);
    const { turn, data } = await this.ctx.askJson(p, pr.delta, { title: '制定 spec 和计划', permission: 'read', resume: true, fullPrompt: pr.full, parse: parsePlan });
    if (!turn.ok || !data) {
      this.ctx.note(`${PLANNER_NAME}这次没能做出计划${turn.ok ? '（回复的格式不对）' : `（${clip(turn.error ?? '未知错误', 160)}）`}，直接开始。`, 'warn');
      return;
    }
    this.adopt(data, 'initial', turn.text);
  }

  private adopt(data: ParsedPlan, reason: ReviseReason | 'initial', text: string): void {
    const steps: PlanStep[] = data.steps.map(({ ownerRef, ...s }) => {
      const o = ownerRef ? this.host.resolveOwner(ownerRef) : undefined;
      return { ...s, ...(o ? { owner: o.id, ownerName: o.name } : ownerRef ? { ownerName: ownerRef } : {}) };
    });
    // 编号和内容都没变的验收标准，保留监工之前的判断
    const old = this.plan?.spec?.criteria ?? [];
    for (const id of [...this.status.keys()]) {
      const now = data.spec?.criteria.find((c) => c.id === id);
      if (!now || old.find((c) => c.id === id)?.text !== now.text) this.status.delete(id);
    }
    const version = (this.plan?.version ?? 0) + 1;
    const summary = data.summary || clip(proseOf(text), 300);
    // 修改计划时没再写 use_lessons：沿用上一版挑的
    const useLessons = data.useLessons ?? this.plan?.useLessons;
    this.plan = { version, complexity: data.complexity, summary, ...(data.spec ? { spec: data.spec } : {}), steps, ...(useLessons ? { useLessons } : {}) };
    this.emit({ type: 'plan', version, reason, complexity: data.complexity, summary, ...(data.spec ? { spec: data.spec } : {}), steps });
    const bp = this.pendingBlueprint;
    this.pendingBlueprint = undefined;
    if (bp && this.host.blueprint && bp !== this.host.blueprint.get()?.trim()) this.host.blueprint.set(bp);
  }

  /** 规划师修改计划；改不成就按原计划继续 */
  private async revise(reason: ReviseReason, feedback: string, progress?: string): Promise<boolean> {
    const p = this.planner;
    if (!p) return false;
    const prompt = plannerRevisePrompt(reason, feedback, progress);
    const { turn, data } = await this.ctx.askJson(p, prompt, {
      title: REVISE_TITLE[reason],
      permission: 'read',
      resume: true,
      fullPrompt: join(this.fullPlanPrompt, prompt),
      parse: parsePlan,
    });
    if (!turn.ok || !data) {
      this.ctx.note(`${PLANNER_NAME}没能修改计划${turn.ok ? '（回复的格式不对）' : `（${clip(turn.error ?? '未知错误', 160)}）`}，按原来的计划继续。`, 'warn');
      return false;
    }
    this.adopt(data, reason, turn.text);
    return true;
  }

  /** 规划师有不弄清楚就没法开工的问题：先问你（只问一轮，之后它按假设做） */
  private async resolveQuestions(): Promise<void> {
    const qs = this.plan?.spec?.questions.filter((q) => q.blocking) ?? [];
    if (!qs.length) return;
    const question = qs.map((q, i) => `${qs.length > 1 ? `${i + 1}. ` : ''}${q.text}`).join('\n');
    const answer = (await this.host.askUser(question)).trim();
    if (!answer) {
      this.ctx.note(`你跳过了${PLANNER_NAME}的问题，按它的假设继续。`);
      return;
    }
    this.addLine(`The user answered the planner's questions: ${clip(answer, 800)}`);
    await this.revise('answers', `Questions:\n${question}\n\nAnswer:\n${answer}`);
  }

  /** 复杂的任务：监工先审计划，有问题让规划师改一次 */
  private async reviewPlan(): Promise<void> {
    const r = await this.serial(() => this.superviseTurn('审查计划', supervisorReviewPrompts(this.host.env(), this.input()), parseReview));
    if (!r) return;
    this.emit({ type: 'supervise', kind: 'review', verdict: r.approved ? 'approved' : 'revise', summary: r.suggestions, issues: r.issues });
    if (!r.approved) this.mistake(`The supervisor sent the first plan back: ${clip([...r.issues, r.suggestions].filter(Boolean).join('; '), 500)}`);
    if (!r.approved) await this.revise('review', [r.issues.map((i) => `- ${i}`).join('\n'), r.suggestions].filter(Boolean).join('\n\n'));
  }

  /** 计划先给你过目：开工 / 按你的意见改 / 取消 */
  private async approval(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const plan = this.plan!;
      const ans = await this.ctx.askUser(
        `${PLANNER_NAME}定好了计划（${COMPLEXITY_LABEL[plan.complexity]}），按这个开工吗？`,
        [
          { id: 'go', label: '开工', primary: true },
          { id: 'revise', label: '按我的意见修改' },
          { id: 'cancel', label: '取消这个任务', danger: true },
        ],
        { detail: planMarkdown(plan), allowNote: true },
      );
      if (ans.choice === 'cancel') throw new CancelledError('你取消了这个任务');
      if (ans.choice !== 'revise') {
        if (ans.note?.trim()) this.addUserNote(ans.note.trim());
        return;
      }
      this.mistake(`The user asked the planner to change the plan${ans.note?.trim() ? `: ${clip(ans.note.trim(), 500)}` : ''}`);
      await this.revise('user', ans.note?.trim() || 'Please improve the plan.');
      if (this.plan?.complexity === 'trivial') return;
    }
  }

  // ---------------- 监工 ----------------

  private input(): SupervisorInput {
    const plan = this.plan;
    const statusLines = plan?.spec?.criteria
      .map((c) => this.status.get(c.id))
      .filter((s): s is CriterionCheck => Boolean(s && s.status !== 'unknown'))
      .map((s) => `- ${s.id}: ${s.status}${s.note ? ` — ${clip(s.note, 200)}` : ''}`)
      .join('\n');
    const card = plan?.spec
      ? join(this.brief(), statusLines ? `Your latest view of the criteria:\n${statusLines}` : '', this.guidance ? `Your latest guidance: ${clip(this.guidance, 600)}` : '')
      : '';
    const lessons = this.ctx.memory?.supervisorText() ?? '';
    return {
      card,
      since: tailLog(this.log.slice(this.seen)),
      all: tailLog(this.log),
      now: this.host.now?.() ?? this.nowText(),
      planChanged: (plan?.version ?? 0) !== this.sawPlan,
      lessons,
      lessonsNew: Boolean(lessons) && !this.lessonsSeen,
    };
  }

  /** 现在谁在做什么（自己记的） */
  private nowText(): string {
    const now = Date.now();
    const lines = [...this.tracks.values()].map(
      (t) => `- ${this.nameOf(t.pid)}: "${t.title}" — working for ${fmtSecs(now - t.start)}${t.tools.length ? `; latest actions: ${t.tools.slice(-3).join(' | ')}` : ''}`,
    );
    return lines.length ? lines.join('\n') : 'Nobody is working on a step right now.';
  }

  /** 监工的调用排队一个一个来 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async superviseTurn<T>(title: string, pr: { full: string; delta: string }, parse: (v: unknown) => T | null): Promise<T | null> {
    const upTo = this.log.length;
    const version = this.plan?.version ?? 0;
    const { turn, data } = await this.ctx.askJson(this.supervisor!, pr.delta, { title, permission: 'read', resume: true, fullPrompt: pr.full, parse });
    if (!turn.ok || !data) {
      this.ctx.note(`${SUPERVISOR_NAME}这次没能${title}${turn.ok ? '（回复的格式不对）' : `：${clip(turn.error ?? '未知错误', 160)}`}。`, 'warn');
      return null;
    }
    this.seen = upTo;
    this.sawPlan = version;
    if (this.ctx.memory?.given.length) this.lessonsSeen = true;
    return data;
  }

  /** 自主协同：做完第几步之后要不要检查（有人失败了一定查；复杂的每步查，中等的隔一步查，简单的不查） */
  checkDue(workSteps: number, failed: boolean): boolean {
    if (!this.supervised) return false;
    if (failed) return true;
    if (this.complexity === 'complex') return true;
    return this.complexity === 'standard' && workSteps % 2 === 0;
  }

  /** 检查进展。peek：某一步做得太久，看一眼 */
  checkpoint(trigger: string, kind: 'checkpoint' | 'peek' = 'checkpoint'): Promise<ParsedCheck | null> {
    if (!this.supervisor) return Promise.resolve(null);
    return this.serial(async () => {
      // 上次看过之后没有新动态：不用再查
      if (kind === 'checkpoint' && this.log.length <= this.seen && (this.plan?.version ?? 0) === this.sawPlan) return null;
      const n = ++this.checks;
      const pr = supervisorCheckPrompts(this.host.env(), this.input(), { n, trigger });
      const r = await this.superviseTurn(kind === 'peek' ? '看一眼进展' : `检查进展（第 ${n} 次）`, pr, parseCheck);
      if (!r) return null;
      const known = new Set(this.plan?.spec?.criteria.map((c) => c.id) ?? []);
      for (const c of r.criteria) if (!known.size || known.has(c.id)) this.status.set(c.id, c);
      const bad = r.verdict === 'drifting' || r.verdict === 'stalled';
      if (bad) this.mistake(`Supervisor check ${n}: ${r.verdict} — ${clip(r.summary || r.issues.join('; ') || r.guidance, 500)}`);
      if (bad) this.stall++;
      else if (r.verdict !== 'blocked') this.stall = Math.max(0, this.stall - 1);
      this.guidance = [r.guidance, r.askUser ? `Ask the user: ${r.askUser}` : ''].filter(Boolean).join('\n');
      if (this.host.steer === 'prompt') this.ctx.setGuidance(r.verdict === 'on_track' || r.verdict === 'done' ? '' : this.guidance);
      this.emit({
        type: 'supervise',
        kind,
        verdict: r.verdict,
        ...(r.progress !== undefined ? { progress: r.progress } : {}),
        summary: r.summary,
        issues: r.issues,
        ...(r.guidance ? { guidance: r.guidance } : {}),
        criteria: r.criteria,
        stall: this.stall,
      });
      if (bad || r.verdict === 'blocked') this.host.alert?.(`${VERDICT_LABEL[r.verdict]}：${r.summary || r.issues[0] || r.guidance || ''}`);
      if (this.host.steer === 'prompt' && this.stall >= STALL_LIMIT && !this.stallAlerted) {
        this.stallAlerted = true;
        this.ctx.note(`${SUPERVISOR_NAME}连续 ${this.stall} 次判断没有进展。预设流程没法中途改计划，可以看看情况，需要的话停止任务、换个说法再发。`, 'warn');
      }
      await this.writeDocs();
      return r;
    });
  }

  /**
   * 连续停滞到上限之后怎么办：还能重新规划就请规划师重新规划；规划次数用完了（或者没有规划师）就该问你了。
   * 返回 ok（没到上限）、replanned、escalate。
   */
  async handleStall(): Promise<'ok' | 'replanned' | 'escalate'> {
    if (this.stall < STALL_LIMIT) return 'ok';
    this.stall = 0;
    if (this.planner && this.replans < MAX_REPLANS) {
      this.replans++;
      const findings = this.guidance || 'The team is not making progress.';
      this.ctx.note(`${SUPERVISOR_NAME}连续两次判断没有进展，请${PLANNER_NAME}重新规划（第 ${this.replans} 次）。`, 'warn');
      if (await this.revise('replan', findings, this.card())) return 'replanned';
    }
    return 'escalate';
  }

  /** 验收：先运行检查命令（如果有），再由监工逐条核对验收标准 */
  accept(round: number, claim: string, o: { canFix: boolean; worktreeHint?: boolean }): Promise<ParsedAcceptance | null> {
    if (!this.supervisor) return Promise.resolve(null);
    return this.serial(async () => {
      const cmd = this.cfg.supervisor?.checkCommand?.trim();
      const check = cmd ? { command: cmd, ...(await this.ctx.check(cmd, this.ctx.cwd, `验收前检查（第 ${round} 轮）`)) } : undefined;
      const pr = supervisorAcceptPrompts(this.host.env(), this.input(), { round, claim: clip(claim, 6000), check, worktreeHint: o.worktreeHint });
      const r = await this.superviseTurn(`验收（第 ${round} 轮）`, pr, (v) => parseAcceptance(v, this.plan?.spec?.criteria ?? []));
      if (!r) {
        this.accepted = undefined;
        return null;
      }
      // 检查命令没通过就不能算验收通过
      if (check && !check.ok) {
        if (r.passed) r.summary = `${r.summary ? `${r.summary} ` : ''}（检查命令没有通过，不能算验收通过）`;
        r.passed = false;
        r.issues.unshift({ severity: 'high', description: `检查命令 \`${check.command}\` 没有通过（退出码 ${check.exitCode ?? '?'}）` });
      }
      for (const c of r.criteria) if (c.status !== 'unknown') this.status.set(c.id, { id: c.id, status: c.status, ...(c.note ? { note: c.note } : {}) });
      const final = r.passed || !o.canFix || round > this.fixRounds;
      this.accepted = r.passed;
      if (!r.passed) this.mistake(`Acceptance round ${round} did not pass: ${clip(gapsText(r).replace(/\n/g, ' '), 500)}`);
      this.guidance = r.passed ? '' : `The supervisor did not accept the work (round ${round}). Fix these gaps:\n${gapsText(r)}`;
      this.emit({
        type: 'acceptance',
        round,
        passed: r.passed,
        final,
        summary: r.summary,
        criteria: r.criteria,
        issues: r.issues,
        ...(check ? { check: { command: check.command, ok: check.ok } } : {}),
      });
      if (!r.passed && final) this.host.alert?.(`验收没有通过：${r.summary || gapsText(r).split('\n')[0] || ''}`);
      await this.writeDocs();
      return r;
    });
  }

  // ---------------- 预设流程 ----------------

  /** 预设流程：每有成员做完一步，到了该查的时候就在旁边查一次（不挡着流程往下走） */
  watch(): void {
    this.watching = true;
  }

  private afterTurn(failed: boolean): void {
    if (!this.supervised || this.checkQueued || this.ctx.signal.aborted) return;
    const due = failed || this.complexity === 'complex' || (this.complexity === 'standard' && this.turnsDone % 2 === 0);
    if (!due) return;
    this.checkQueued = true;
    void this.checkpoint(`after ${this.turnsDone} completed step(s)`)
      .catch(() => undefined)
      .finally(() => {
        this.checkQueued = false;
      });
  }

  /** 等监工手上的检查做完 */
  async idle(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  /** 预设流程做完之后：验收，没通过让能改文件的人返工，再验收（有轮数上限） */
  async finalize(fixer: Participant | undefined, o: { worktreeHint?: boolean } = {}): Promise<void> {
    if (!this.supervised) return;
    this.watching = false;
    await this.idle();
    this.ctx.phase('验收', `${SUPERVISOR_NAME}按验收标准逐条核对`);
    let claim = this.lastResult || 'The collaboration finished (see the activity).';
    for (let round = 1; ; round++) {
      const r = await this.accept(round, claim, { canFix: Boolean(fixer), worktreeHint: o.worktreeHint });
      if (!r || r.passed || !fixer || round > this.fixRounds) {
        if (r && !r.passed && !fixer && round === 1) this.ctx.note('这个协作模式里没有能改文件的角色，验收没通过的地方需要你看一下。', 'warn');
        return;
      }
      this.ctx.phase('返工', `${fixer.name} 按验收意见修改（第 ${round} 轮）`);
      const prompt = join(
        preamble(this.ctx, fixer, { permission: fixer.permission }),
        section('Task', this.ctx.task),
        section(`The supervisor did not accept the work yet (acceptance round ${round})`, gapsText(r)),
        section('Your job', 'Fix exactly these gaps: do not redo work that was accepted and do not expand the scope. Then reply with what you changed and how you verified it.'),
      );
      const t = await this.ctx.ask(fixer, prompt, { title: `按验收意见返工（第 ${round} 轮）` });
      if (!t.ok) {
        this.ctx.note(`${fixer.name} 返工失败：${clip(t.error ?? '未知错误', 160)}`, 'warn');
        return;
      }
      claim = `${fixer.name} fixed the gaps from acceptance round ${round}:\n\n${t.text}`;
    }
  }

  // ---------------- 错误记忆 ----------------

  /**
   * 任务结束：这次出过错就总结教训，记进错误记忆（所有项目共用）。有监工时由监工总结（它一直看着，知道来龙去脉）；
   * 只有规划师、没有监工时由记录员总结（见 memory/index.ts）。没出过错不总结（不多花一次调用）。
   */
  async reflect(): Promise<void> {
    const mem = this.ctx.memory;
    if (!mem) return;
    // 监工可能还在检查（定时看一眼），等它看完：检查里发现的问题也算
    await this.idle();
    await mem.reflect(
      this.supervisor
        ? (o) => this.serial(() => this.superviseTurn('总结教训', supervisorReflectPrompts(this.host.env(), this.input(), o), parseReflection))
        : undefined,
    );
  }

  // ---------------- 其他 ----------------

  /** 某一步做得太久：监工定时去看一眼（只看、不打断） */
  private startPeeks(min: number): void {
    if (this.peekTimer) return;
    const ms = min * 60_000;
    this.peekTimer = setInterval(() => this.peekTick(ms), Math.max(200, Math.min(30_000, ms / 4)));
    this.peekTimer.unref?.();
  }

  private peekTick(ms: number): void {
    if (this.peeking || this.ctx.signal.aborted) return;
    const now = Date.now();
    for (const t of this.tracks.values()) {
      if (now - t.start < (t.peeks + 1) * ms) continue;
      t.peeks++;
      this.peeking = true;
      const mins = Math.max(1, Math.round((now - t.start) / 60_000));
      const trigger = `${this.nameOf(t.pid)} has been working on "${t.title}" for ${mins} minute(s)${
        t.tools.length ? `; latest actions: ${t.tools.slice(-4).join(' | ')}` : ''
      }. Judge from what you can see (you may glance at the files it touched) whether this step is still on track with the spec and its assignment. Keep it short.`;
      void this.checkpoint(trigger, 'peek')
        .catch(() => undefined)
        .finally(() => {
          this.peeking = false;
        });
      return;
    }
  }

  private emit(e: RunEventBody): void {
    this.ctx.emit(e);
  }

  /** 写 .agentcollab/spec.md（开了「写进项目文件夹」才写） */
  private async writeDocs(): Promise<void> {
    const dir = this.host.docsDir;
    const plan = this.plan;
    if (!dir || !plan?.spec) return;
    try {
      const status = [...this.status.values()].length ? this.status : undefined;
      const text = [
        '<!-- AgentCollab 的规划师和监工写的，每次规划、检查、验收后更新；在这里改不会被读回 -->',
        `# 当前任务的 spec 和计划（第 ${plan.version} 版，${COMPLEXITY_LABEL[plan.complexity]}）`,
        '',
        '## 你的要求',
        '',
        this.ctx.baseTask,
        '',
        '## Spec',
        '',
        planMarkdown(plan, status),
        this.accepted !== undefined ? `\n## 验收\n\n${this.accepted ? '通过' : '没有通过'}` : '',
        '',
      ].join('\n');
      await writeFile(pjoin(dir, 'spec.md'), text);
    } catch (e) {
      if (!this.docsWarned) {
        this.docsWarned = true;
        this.ctx.note(`没能把 spec 写进项目文件夹：${clip(errorMessage(e), 160)}`, 'warn');
      }
    }
  }

  dispose(): void {
    if (this.peekTimer) clearInterval(this.peekTimer);
    this.peekTimer = undefined;
    this.watching = false;
    this.unsub();
    this.ctx.setGuidance('');
  }
}

/** 预设流程里返工的人：按模式找能改原目录文件的角色（在 worktree 里做事的模式不返工） */
const FIX_ROLE: Partial<Record<string, string>> = { pipeline: 'implementer', tdd: 'implementer' };

/**
 * 跑一个协作模式，加上规划师和监工：先规划，把 spec 附在任务后面；做的时候监工在旁边查；做完验收，没通过就返工。
 * 没有规划师和监工时就是直接跑。
 */
export async function runWithOversight(ctx: RunContext, ov: Oversight | undefined, run: () => Promise<void>): Promise<void> {
  if (!ov) {
    // 没有规划师和监工：按相关程度提醒前几条错误记忆；出过错（验证没通过、评审打回）由记录员总结记下
    ctx.memory?.apply();
    await run();
    await ctx.memory?.reflect();
    return;
  }
  try {
    await ov.prepare();
    const brief = ov.brief();
    if (brief) ctx.setBrief(brief);
    ov.watch();
    await run();
    // 流程中途结束了（比如你在确认计划时选了取消）：没有可验收的
    if (ov.hasResult) {
      const role = FIX_ROLE[ctx.config.mode];
      const fixer = role ? ctx.participants.find((p) => p.role === role && p.permission !== 'read') : undefined;
      await ov.finalize(fixer, { worktreeHint: ctx.config.mode === 'lead' || ctx.config.mode === 'arena' });
    }
    await ov.reflect();
  } finally {
    await ov.idle();
    ov.dispose();
  }
}
