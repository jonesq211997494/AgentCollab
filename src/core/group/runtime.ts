// 一个项目组（代码里叫 group）在运行时的状态：你发的消息排队、交给全组的任务和直接对话、汇报员，以及事件的记录和推送。
// 同一个组同一时间只做一件事（成员会接着自己上次的会话，并发会互相打架）；汇报员另走一条线，和干活同时进行。
// 每个交给全组的任务开工前先定下这次的协同方式：你指定的、项目组定好的，或者（智能选择时）由负责人按这次的要求和组里的人来选。
import { join as pjoin } from 'node:path';
import { writeFile } from 'node:fs/promises';
import {
  COORDINATOR_PID,
  REPORTER_NAME,
  REPORTER_PID,
  assignRoles,
  feasibleStyles,
  findMentions,
  firstLine,
  isGroupStyle,
  isLedStyle,
  memberNames,
  memberRole,
  roleCandidate,
  styleBlocker,
  styleName,
  type RoleCandidate,
} from '../../shared/groups';
import { MODES, MODE_MAP, defaultOptions } from '../../shared/modes';
import { COMPLEXITY_LABEL, PLANNER_NAME, PLANNER_PID, SUPERVISOR_NAME, SUPERVISOR_PID, VERDICT_LABEL } from '../../shared/oversight';
import { RECORDED_BY_NAME, RECORDER_NAME, RECORDER_PID } from '../../shared/memory';
import { CHOOSER_PID, CHOOSER_TITLE, GROWTH_PID_PREFIX, staffLine } from '../../shared/staff';
import type {
  AgentId,
  AgentStatus,
  AskOption,
  GroupBlueprint,
  GroupConfig,
  GroupEvent,
  GroupEventBody,
  GroupMember,
  GroupNoticeLevel,
  GroupStatus,
  GroupStyle,
  GroupSummary,
  GroupTaskState,
  MessageSource,
  ModeId,
  ParticipantConfig,
  PushMessage,
  Settings,
  TaskStyle,
} from '../../shared/types';
import type { AgentDriver } from '../agents/types';
import { RunContext, type AccountHooks, type TurnHooks, type TurnInfo } from '../engine/context';
import { FileGuard, agentGuard, changeLines, guardPromptNote } from '../guard';
import type { BudgetStatus, GuardrailPolicy, WorkbenchGroupMeta } from '../../shared/workbench';
import { mergeDelta } from '../engine/events';
import { inspectRepo } from '../git';
import { isPlanDecision } from '../wecom/approvals';
import { costs, schedule, usable, type Assignment } from './scheduler';
import { batchSource, BatchJournal, DamagedJournal, digest, preview, workspace, type Journal } from './recovery';
import { captureReview, reviewTask } from './review';
import type { RecoveryCommand, RecoveryView } from '../../shared/types';
import { MODE_RUNNERS } from '../modes';
import { redactDeep, redactText } from '../secrets';
import { emptyGroupState, type GroupRecord, type GroupStore } from '../store';
import { CancelledError, errorMessage, newId, sleep } from '../util';
import { TaskMemory, type LessonStore } from '../memory';
import { DOCS_DIR, Oversight, prepareDocsDir, runWithOversight } from '../oversight';
import { AUTO_FLOW, modeFlow, modeOwnerHint, resolveRole } from '../oversight/team';
import { TaskGrowth, chooserPrompt, parseChoice, type EmployeeStore } from '../staff';
import { resolveMember, runAuto, runDirect } from './auto';
import { clip, hhmm, languageRule, recentConv, reporterPrompts, tailActivity, teamList, type ActivityLine, type ConvEntry, type PromptEnv } from './prompts';

/** 项目组需要的服务（由 AppService 提供） */
export interface GroupHost {
  rulesFor?(cwd: string, text: string): Promise<string>;
  limited?(agent: AgentId): boolean;
  settings(): Settings;
  /** 现在能用的 driver（开始任务时固定下来） */
  drivers(): Record<AgentId, AgentDriver>;
  /** 调用 agent 时要加的变量（「登录与 API」里设置的，加上现在用的账号的配置目录；每一步现取） */
  agentEnv(ids: AgentId[]): (agent: AgentId) => Record<string, string>;
  /** 多账号：额度用完时换账号接着做 */
  accounts?: AccountHooks;
  /** 这些 agent 的密钥（从事件里抹掉） */
  secretValues(ids: AgentId[]): string[];
  statuses(): AgentStatus[];
  env(): Promise<NodeJS.ProcessEnv>;
  push(msg: PushMessage): void;
  store: GroupStore;
  /** 错误记忆（所有项目共用） */
  lessons: LessonStore;
  /** 员工名册（所有项目组共用） */
  staff: EmployeeStore;
  worktreeBase(): string;
  /** 这些 agent 现在能不能用（添加了、装好了）；不能用时抛出说明。返回检测时显示还没登录的那些 */
  checkAgents(ids: AgentId[]): Promise<AgentId[]>;
  /** 这个 agent 还在不在（没被删除） */
  knownAgent(id: AgentId): boolean;
  nameOf(id: AgentId): string;
  flushMs: number;
  /** 工作台策略（预算熔断、安全护栏、项目形态）：项目组设置了才有 */
  policies?(groupId: string): GroupPolicies | undefined;
}

/** 项目组的工作台策略（每一步现取，任务中途改了设置下一步就生效） */
export interface GroupPolicies {
  /** 开了预算熔断：现在用了多少 */
  budget?: () => BudgetStatus;
  /** 用到上限时停下来问你（关掉就只提醒） */
  pauseOnExceed?: boolean;
  /** 开了安全护栏 */
  guardrail?: GuardrailPolicy;
  projectKind?: WorkbenchGroupMeta['projectKind'];
  /** 不是 git 仓库的文件夹记改动用的影子仓库放哪、被撤销的改动备份到哪 */
  shadowRoot: string;
  backupRoot: string;
}

/** 你发的、还没处理的消息 */
export interface PendingMsg {
  msgId: string;
  text: string;
  /** @ 到的成员编号（不含汇报员） */
  mentions: string[];
  ts: number;
  /** 你指定这次用的协同方式（只对交给全组的任务有用；不指定就按项目组的设置） */
  style?: GroupStyle;
  /** 不是你亲自发的：CEO 交给这个组的任务、定时巡检到点交下来的（单独成一个任务，不当作对提问的回复，也不并进正在做的任务） */
  from?: MessageSource;
  /** 随消息交给 agent、不显示在你消息里的内容（匹配到的目录规则） */
  context?: string;
  /** 这个任务在哪个文件夹里做（定时巡检的独立 worktree）；不填就是项目组的文件夹 */
  cwd?: string;
}

/** agent 看到的消息：你说的话，加上随消息带的目录规则 */
export function messageForAgents(m: { text: string; context?: string }): string {
  return m.context ? `${m.text}\n\n${m.context}` : m.text;
}

/** 发消息时可以附带的：目录规则（给 agent 看、不显示在你的消息里）、这个任务的文件夹 */
export interface SendExtra {
  context?: string;
  rules?: string[];
  cwd?: string;
}

interface Batch { log: BatchJournal; data: Journal }
interface Job {
  msgIds: string[];
  batch?: Batch;
  resumed?: boolean;
  identity?: string;
  review?: Awaited<ReturnType<typeof reviewTask>>;
  reviewerKey?: string;
  taskId: string;
  kind: 'task' | 'direct';
  title: string;
  controller: AbortController;
  done: Promise<void>;
  /** 规划师和监工（交给全组的任务，组里设置了才有） */
  ov?: Oversight;
  /** 这个任务的错误记忆（收集出错的迹象，任务结束时自动总结教训） */
  mem?: TaskMemory;
  /** 这个任务实际用的设置（智能选择、你指定的方式会换成这次的协同方式和角色） */
  cfg: GroupConfig;
  /** 员工这次带着的经验、做了什么（任务结束时各自总结经验） */
  growth?: TaskGrowth;
  /** CEO 交下来的任务（结果由 CEO 向你汇报，组里不再单独通知你完成没完成） */
  byCeo?: boolean;
  /** 定时巡检交下来的任务（在自己的文件夹里做；你这时在组里说的话不并进来，等它做完再处理） */
  byAutomation?: boolean;
  /** 这个任务在哪个文件夹里做（不是项目组的文件夹时才有） */
  cwd?: string;
  /** 预算：提醒过了、你让这个任务超出预算继续做、按你的选择停下了 */
  budgetWarned?: boolean;
  budgetOverride?: boolean;
  budgetStopped?: boolean;
  /** 安全护栏：每个文件夹一个改动检查；出过问题（比如没装 git）这个任务就不再检查 */
  guards?: Map<string, FileGuard>;
  guardBroken?: boolean;
}

/** CEO 交给项目组的一条消息现在怎么样了 */
export type MsgTrace =
  | { state: 'queued' }
  | { state: 'running'; taskId: string }
  | { state: 'ended'; taskId: string; end: GroupTaskState; error?: string; accepted?: boolean; result?: string }
  /** 没了：排队时被停止了，或者应用关掉时还在排队 */
  | { state: 'gone' };

/** 告诉负责人某种方式为什么这次用不了 */
const BLOCK_WHY = { people: 'not enough members for its roles', command: 'needs a test command, which is not set', git: 'needs a git repository' };

/** 正在进行的回合（给汇报员看「现在谁在做什么」） */
interface TurnTrack {
  pid: string;
  title: string;
  startTs: number;
  toolIds: Set<string>;
  tools: string[];
  edits: string[];
  counts: Record<string, number>;
}

type ReportReason = 'step' | 'interval' | 'final' | 'manual';

/** 自动汇报之间至少隔这么久，挨得近的合并成一次 */
const REPORT_GAP_MS = 30_000;
/** 汇报员连续失败几次后暂停自动汇报 */
const REPORT_MAX_FAILURES = 3;
const MAX_MESSAGE = 20_000;

const TASK_WORD: Record<GroupTaskState, string> = {
  start: 'started',
  done: 'finished',
  failed: 'failed',
  cancelled: 'was stopped by the user',
  interrupted: 'was interrupted (the app was closed)',
};
const TASK_LABEL: Record<GroupTaskState, string> = { start: '开始', done: '完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };

function fmtSecs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function toolSummary(t?: TurnTrack): string {
  if (!t || !t.toolIds.size) return '';
  const parts: string[] = [];
  const edit = t.counts.edit ?? 0;
  const shell = t.counts.shell ?? 0;
  const reads = (t.counts.read ?? 0) + (t.counts.search ?? 0);
  if (edit) parts.push(`${edit} edit(s)${t.edits.length ? ` (${t.edits.slice(0, 4).join(', ')})` : ''}`);
  if (shell) parts.push(`${shell} command(s)`);
  if (reads) parts.push(`${reads} read/search`);
  const other = t.toolIds.size - edit - shell - reads;
  if (other > 0) parts.push(`${other} other action(s)`);
  return ` — ${parts.join(', ')}`;
}

function decisionText(e: Extract<GroupEventBody, { type: 'group.decision' }>, names: Record<string, string>): string {
  if (e.action === 'ask') return `Asked the user: ${e.question ?? ''}`;
  if (e.action === 'finish') return e.say ? `Says the work is done and hands it to the supervisor for acceptance.` : 'Wrapped up the request (summary posted as the result).';
  const list = (e.assignments ?? []).map((a) => `${names[a.pid] ?? a.pid} → ${a.instruction}`).join('; ');
  return `${e.say ? `${e.say} ` : ''}Assigned${e.parallel ? ' (in parallel)' : ''}: ${list}`;
}

type PlanEvent = Extract<GroupEventBody, { type: 'plan' }>;
type SuperviseEvent = Extract<GroupEventBody, { type: 'supervise' }>;
type AcceptanceEvent = Extract<GroupEventBody, { type: 'acceptance' }>;

/** 规划师的计划在聊天记录里的样子（主持和成员看的，简短；完整的在任务卡里） */
function planConvText(e: PlanEvent): string {
  if (e.complexity === 'trivial') return `This request is just a question or a chat — no plan needed. ${e.summary}`.trim();
  const head = `${e.reason === 'initial' ? 'Plan' : 'Revised plan'} v${e.version} (${e.complexity}): ${e.summary}`;
  const spec = e.spec;
  const lines = [head];
  if (spec) {
    lines.push(`Goal: ${spec.goal}`);
    if (spec.criteria.length) lines.push(`Acceptance criteria: ${spec.criteria.map((c) => `${c.id} ${clip(c.text, 160)}`).join('; ')}`);
    const q = spec.questions.filter((x) => x.blocking);
    if (q.length) lines.push(`Questions for the user: ${q.map((x) => x.text).join(' / ')}`);
  }
  if (e.steps.length) lines.push(`Steps: ${e.steps.map((s) => `${s.id} ${clip(s.title, 100)}${s.ownerName ? ` (${s.ownerName})` : ''}`).join('; ')}`);
  return lines.join('\n');
}

function superviseConvText(e: SuperviseEvent): string {
  if (e.kind === 'review') return `Plan review: ${e.verdict === 'approved' ? 'the plan looks fine' : 'the plan needs changes'}. ${e.issues.join(' / ')}`.trim();
  return [
    `${e.kind === 'peek' ? 'Quick look' : 'Checkpoint'}: ${e.verdict}${e.progress !== undefined ? ` (about ${e.progress}% done)` : ''}. ${e.summary}`.trim(),
    e.issues.length ? `Issues: ${e.issues.join(' / ')}` : '',
    e.guidance ? `Guidance: ${e.guidance}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function acceptanceConvText(e: AcceptanceEvent): string {
  const gaps = [
    ...e.criteria.filter((c) => c.status === 'unmet' || c.status === 'partial').map((c) => `${c.id} (${c.status}) ${clip(c.text, 160)}${c.note ? ` — ${clip(c.note, 300)}` : ''}`),
    ...e.issues.map((i) => `[${i.severity}] ${clip(i.description, 300)}${i.file ? ` (${i.file})` : ''}`),
  ];
  if (e.passed) return `Acceptance round ${e.round}: PASSED. ${e.summary}`.trim();
  return [
    `Acceptance round ${e.round}: NOT passed. ${e.summary}`.trim(),
    gaps.length ? `Gaps to fix:\n${gaps.map((g) => `- ${g}`).join('\n')}` : '',
    e.final ? 'No more fix rounds — the task ends here.' : 'The coordinator should assign members to fix exactly these gaps, then finish again.',
  ]
    .filter(Boolean)
    .join('\n');
}

export class GroupRuntime {
  record: GroupRecord;
  readonly events: GroupEvent[] = [];
  /** 聊天记录（给成员和主持看） */
  readonly conv: ConvEntry[] = [];
  /** 动态（给汇报员看） */
  readonly activity: ActivityLine[] = [];
  /** 各参与者的 CLI 会话（和运行上下文共用，下一个任务接着用） */
  readonly sessions: Map<string, string>;
  private seq = 0;
  private buffer: GroupEventBody[] = [];
  private timer?: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;
  private secrets: string[] = [];
  private readonly turns = new Map<string, TurnTrack>();
  /** 读出来的记录里开始了、没有结束的回合（上次关掉应用时正在做的） */
  private readonly dangling = new Map<string, string>();
  private pending: PendingMsg[] = [];
  private job?: Job;
  private recovering = false;
  private recoveryCancelled = false;
  private damaged?: DamagedJournal;
  private outstanding = false;
  private readonly waiters = new Map<string, (a: { choice: string; note?: string }) => void>();
  private replyWaiter?: (m: PendingMsg[]) => void;
  /** 当前（或最近一个）任务在动态里从第几条开始 */
  private taskStart = 0;
  private disposed = false;
  /** 最近结束的任务是成功还是失败（最后的汇报据此决定通知的说法） */
  private finalState: GroupTaskState = 'done';
  /** 正在退出应用：被打断的任务记为「已中断」而不是「已停止」 */
  private closing = false;
  /** 已经提醒过「似乎还没登录」的 agent（每次启动应用只提醒一次） */
  private readonly warned = new Set<AgentId>();
  // ---- 汇报员 ----
  private readonly reporterController = new AbortController();
  private reportBusy = false;
  private reportDirty = false;
  private reportTick = false;
  private reportFinal = false;
  private reportManual = false;
  private readonly questions: string[] = [];
  private lastReportAt = 0;
  private reportFailures = 0;
  private reportTimer?: NodeJS.Timeout;
  private reportInterval?: NodeJS.Timeout;
  private reportRun: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: GroupHost,
    record: GroupRecord,
    events: GroupEvent[] = [],
  ) {
    this.record = record;
    this.sessions = new Map(Object.entries(record.state.sessions ?? {}));
    for (const e of events) {
      this.events.push(e);
      this.seq = Math.max(this.seq, e.seq);
      if (e.type === 'turn.start') this.dangling.set(e.turnId, e.pid);
      else if (e.type === 'turn.end') this.dangling.delete(e.turnId);
      this.observe(e, false);
    }
    // 重放出来还没结束的回合不算数（上次没做完就被关掉了）
    this.turns.clear();
  }

  /** 从磁盘读出来；上次关掉时还在做的任务标记为「已中断」 */
  static async load(host: GroupHost, id: string): Promise<GroupRuntime | undefined> {
    const record = await host.store.readMeta(id);
    if (!record || !record.config) return undefined;
    record.state = { ...emptyGroupState(), ...(record.state ?? {}) };
    record.queued = 0;
    const rt = new GroupRuntime(host, record, await host.store.readEvents(id));
    // 上次没做完的回合补一个「已中断」的结束，界面上就不会一直转圈
    for (const [turnId, pid] of rt.dangling) {
      rt.emit({ type: 'turn.end', turnId, pid, ok: false, text: '', error: 'AgentCollab 被关闭了，这一步没有做完', durationMs: 0, cancelled: true });
    }
    rt.dangling.clear();
    // A resumed task's start can reach events.jsonl before its openTask reaches meta.json.
    // Reconstruct only a matching, unfinished recovery; never rerun it on load.
    const journal = await rt.journal().read().catch(() => null);
    rt.outstanding = journal !== undefined;
    const last = rt.events.findLast(e => e.type === 'group.task');
    if (journal && !record.state.openTask && last?.type === 'group.task' && last.state === 'start' &&
        last.kind === 'task' && last.resumedFrom === journal.taskId && last.taskId !== journal.taskId &&
        last.msgIds && digest(last.msgIds) === digest(journal.msgIds) &&
        !rt.events.some(e => e.type === 'group.task' && e.taskId === last.taskId && e !== last)) {
      try {
        if (batchSource(rt.events, journal).evidence === journal.evidence) {
          record.state.openTask = { taskId: last.taskId, kind: last.kind, title: last.title };
          record.state.taskSeq++;
        }
      } catch { /* Without a matching source the batch remains blocked for manual inspection. */ }
    }
    if (record.status !== 'idle' || record.state.openTask) rt.markInterrupted();
    return rt;
  }

  static async create(host: GroupHost, id: string, config: GroupConfig): Promise<GroupRuntime> {
    const now = Date.now();
    const record: GroupRecord = {
      id,
      name: config.name,
      cwd: config.cwd,
      style: config.style,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      members: [],
      queued: 0,
      config,
      state: emptyGroupState(),
    };
    const rt = new GroupRuntime(host, record);
    rt.record = { ...rt.record, ...rt.summaryFields() };
    rt.emit({ type: 'group.config', config, reason: 'created' });
    await rt.save();
    host.push({ kind: 'group', summary: rt.summary() });
    return rt;
  }

  get id(): string {
    return this.record.id;
  }

  get config(): GroupConfig {
    return this.record.config;
  }

  /** 有任务在做 */
  get running(): boolean {
    return Boolean(this.job) || this.recovering;
  }

  /** 有任务在做或者汇报员在汇报（这时不能删它用到的 agent） */
  get busy(): boolean {
    return this.running || this.reportBusy;
  }

  usesAgent(id: AgentId): boolean {
    const c = this.config;
    return (!!c.reviewerId && this.host.staff.get(c.reviewerId)?.agent === id) || c.members.some((m) => m.agent === id) || c.reporter?.agent === id || c.planner?.agent === id || c.supervisor?.agent === id;
  }

  get blueprint(): GroupBlueprint | undefined {
    return this.record.state.blueprint;
  }

  summary(): GroupSummary {
    const { config: _config, state: _state, ...rest } = this.record;
    return { ...rest };
  }

  names(): Record<string, string> {
    return memberNames(this.config.members, (a) => this.host.nameOf(a));
  }

  /** 正在做的任务用的设置（这次的协同方式和角色）；没有任务时就是项目组的设置 */
  private get cfg(): GroupConfig {
    return this.job?.cfg ?? this.config;
  }

  promptEnv(): PromptEnv {
    const c = this.cfg;
    return { config: c, names: this.names(), agentName: (a) => this.host.nameOf(a), conv: this.conv, staff: this.staffLines(c) };
  }

  /** 成员的专长：岗位、主攻、技能等级（给负责人、规划师、成员看） */
  private staffLines(c: GroupConfig): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of c.members) {
      const e = m.employeeId ? this.host.staff.get(m.employeeId) : undefined;
      const line = e ? staffLine(e) : '';
      if (line) out[m.id] = line;
    }
    return out;
  }

  /** 这个员工在不在这个项目组里 */
  usesEmployee(id: string): boolean {
    return this.config.reviewerId === id || this.config.members.some((m) => m.employeeId === id);
  }

  seenOf(pid: string): number {
    return this.record.state.seen[pid] ?? 0;
  }

  markSeen(pid: string, upTo: number): void {
    this.record.state.seen[pid] = upTo;
    this.scheduleSave();
  }

  private coordinatorName(names = this.names()): string {
    const c = this.config;
    return names[c.coordinator ?? ''] ?? names[c.members[0]?.id ?? ''] ?? 'Coordinator';
  }

  private summaryFields(): Pick<GroupSummary, 'name' | 'cwd' | 'style' | 'members' | 'reporter' | 'planner' | 'supervisor'> {
    const c = this.config;
    const names = this.names();
    const role = (r?: { agent: AgentId } | null) => (r ? { agent: r.agent, name: this.host.nameOf(r.agent) } : undefined);
    return {
      name: c.name,
      cwd: c.cwd,
      style: c.style,
      members: c.members.map((m) => ({ id: m.id, agent: m.agent, name: names[m.id], ...(m.employeeId ? { employeeId: m.employeeId } : {}) })),
      reporter: role(c.reporter),
      planner: role(c.planner),
      supervisor: role(c.supervisor),
    };
  }

  /** 事件里参与者编号对应的称呼（成员、主持、汇报员、规划师、监工、记录员） */
  private whoName(pid: string, names = this.names()): string {
    if (pid === COORDINATOR_PID) return `${this.coordinatorName(names)} (coordinator)`;
    if (pid === PLANNER_PID) return `${PLANNER_NAME} (planner)`;
    if (pid === SUPERVISOR_PID) return `${SUPERVISOR_NAME} (supervisor)`;
    if (pid === RECORDER_PID) return `${RECORDER_NAME} (recorder)`;
    if (pid === CHOOSER_PID) return `${this.coordinatorName(names)} (project lead)`;
    if (pid.startsWith(GROWTH_PID_PREFIX)) return `${names[pid.slice(GROWTH_PID_PREFIX.length)] ?? pid} (reflecting on the task)`;
    if (pid === REPORTER_PID) return REPORTER_NAME;
    return names[pid] ?? pid;
  }

  // ---------------- 保存与推送 ----------------

  save(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    // 删掉了就不再写（不然会把目录又建出来）
    if (this.disposed) return Promise.resolve();
    this.record.state.sessions = Object.fromEntries(this.sessions);
    return this.host.store.saveMeta(this.record);
  }

  private scheduleSave(): void {
    if (this.saveTimer || this.disposed) return;
    this.saveTimer = setTimeout(() => void this.save(), 400);
  }

  private touch(patch: Partial<GroupSummary>): void {
    if (this.disposed) return;
    this.record = { ...this.record, ...patch, updatedAt: Date.now() };
    this.host.push({ kind: 'group', summary: this.summary() });
    this.scheduleSave();
  }

  private setStatus(status: GroupStatus): void {
    if (this.record.status !== status) this.touch({ status });
  }

  private preview(text: string): void {
    this.touch({ preview: clip(text.replace(/\s+/g, ' '), 120) });
  }

  private notice(level: GroupNoticeLevel, body: string): void {
    if (this.disposed) return;
    const n = this.config.name;
    const title = {
      report: `「${n}」进展汇报`,
      answer: `「${n}」汇报员回答了你`,
      ask: `「${n}」在等你回复`,
      done: `「${n}」任务完成`,
      failed: `「${n}」任务没有完成`,
      alert: `「${n}」监工提醒`,
    }[level];
    this.host.push({ kind: 'groupNotice', groupId: this.id, title, body: clip(body.replace(/\s+/g, ' '), 200), level });
  }

  emit(body: GroupEventBody): void {
    if (this.disposed) return;
    if (body.type === 'turn.event') {
      const merged = mergeDelta(this.buffer[this.buffer.length - 1], body);
      if (merged) this.buffer[this.buffer.length - 1] = merged;
      else this.buffer.push(body);
      this.timer ??= setTimeout(() => this.flush(), this.host.flushMs);
      return;
    }
    if (body.type === 'ask' && body.planApproval && (this.job?.byAutomation || this.job?.byCeo || this.job?.cfg.style !== 'pipeline')) {
      body = { ...body, planApproval: undefined };
    }
    this.buffer.push(body);
    this.flush();
    if (body.type === 'ask') {
      this.setStatus('waiting');
      this.notice('ask', body.question);
    } else if (body.type === 'answer' && this.waiters.size === 0) this.setStatus('running');
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.buffer.length || this.disposed) return;
    const ts = Date.now();
    // agent 有可能把拿到的密钥打印出来：落盘和推送之前抹掉
    const events = this.buffer.splice(0).map((b) => ({ ...redactDeep(b, this.secrets), seq: ++this.seq, ts }) as GroupEvent);
    this.events.push(...events);
    void this.host.store.appendEvents(this.id, events);
    this.host.push({ kind: 'groupEvents', groupId: this.id, events });
    // 推送之后再更新记录：这里可能触发汇报，新事件的编号要排在后面
    for (const e of events) this.observe(e, true);
  }

  /** 把事件记进聊天记录和动态（重放历史时 live 为 false：不触发汇报、不更新列表预览） */
  private observe(e: GroupEvent, live: boolean): void {
    const names = this.names();
    const line = (text: string) => this.activity.push({ ts: e.ts, text: clip(text, 1200) });
    switch (e.type) {
      case 'group.config':
        if (e.reason === 'updated') line(`The user changed the group settings (${styleName(e.config.style)}, ${e.config.members.length} members).`);
        break;
      case 'group.message':
        if (e.from) {
          // CEO 替你交下来的任务：组里的人看到的是 CEO 说的；定时巡检：你事先设好、到点交下来的
          const automation = e.from.kind === 'automation';
          const who = automation ? `Scheduled check "${e.from.name}" (set up by the user)` : `${e.from.name} (CEO, on behalf of the user)`;
          const where = e.cwd ? `\n\n(Work in this folder for this task: ${e.cwd})` : '';
          this.conv.push({ who: 'user', name: who, text: `${messageForAgents(e)}${where}`, ts: e.ts, msgId: e.msgId });
          line(`${who}: ${clip(e.text, 800)}`);
          if (live) {
            this.preview(automation ? `定时巡检「${e.from.name}」：${e.text}` : `${e.from.name}：${e.text}`);
            this.job?.ov?.addLine(`${who} (in the group): ${clip(e.text, 800)}`);
          }
          break;
        }
        this.conv.push({ who: 'user', name: 'User', text: messageForAgents(e), ts: e.ts, msgId: e.msgId });
        line(`User: ${clip(e.text, 800)}`);
        if (live) {
          this.preview(`你：${e.text}`);
          // 任务进行中你插的话，监工也要知道
          this.job?.ov?.addLine(`User (in the group): ${clip(e.text, 800)}`);
          // 不是在回答提问、也不只是问汇报员：可能是在纠正团队（任务结束时由监工或记录员判断要不要记成教训）
          const onlyReporter = e.mentions.length > 0 && e.mentions.every((m) => m === REPORTER_PID);
          if (this.job?.kind === 'task' && !this.job.byAutomation && !this.replyWaiter && !onlyReporter) this.job.mem?.userInterjected(e.text);
        }
        break;
      case 'lessons.used':
        line(`The team was reminded of lessons from past mistakes: ${e.lessons.map((l) => `${l.id} ${clip(l.title, 80)}`).join('; ')}`);
        break;
      case 'lessons.recorded': {
        const by = e.by ?? 'supervisor';
        const parts = [...e.added.map((l) => `${l.id} ${clip(l.title, 80)} (new)`), ...e.repeated.map((l) => `${l.id} ${clip(l.title, 80)} (happened again)`)];
        line(`${RECORDED_BY_NAME[by]} (${by}) recorded lessons from this task's mistakes: ${parts.join('; ')}`);
        if (live && e.added.length) this.preview(`${RECORDED_BY_NAME[by]}：把这次犯的错记进了错误记忆（${e.added.map((l) => l.title).join('、')}）`);
        break;
      }
      case 'group.blueprint':
        line(`The project blueprint was updated by ${e.by === 'user' ? 'the user' : 'the planner'} (version ${e.version}).`);
        break;
      case 'group.style': {
        const lead = this.coordinatorName(names);
        const how = e.by === 'user' ? 'The user chose' : e.by === 'agent' ? `${lead} (project lead) chose` : 'Using';
        const roles = e.roles ? ` Roles: ${Object.entries(e.roles).map(([id, r]) => `${names[id] ?? id} → ${r}`).join(', ')}.` : '';
        line(`${how} the ${styleName(e.style)} (${e.style}) collaboration style for this task.${e.reason ? ` ${e.reason}` : ''}${roles}`);
        if (live) this.preview(`${e.by === 'user' ? '按你指定的' : e.by === 'agent' ? `${lead}选了` : '这次用'}「${styleName(e.style)}」${e.reason ? `：${e.reason}` : ''}`);
        break;
      }
      case 'staff.growth': {
        const parts = [e.skills.length ? `practiced ${e.skills.map((s) => s.name).join(', ')}` : '', e.notes.length ? `learned ${e.notes.length} new note(s)` : ''].filter(Boolean);
        line(`${e.name} reflected on the task: ${parts.join('; ') || 'nothing new'}.`);
        break;
      }
      case 'plan': {
        const text = planConvText(e);
        this.conv.push({ who: PLANNER_PID, name: `${PLANNER_NAME} (planner)`, text, ts: e.ts });
        line(`${PLANNER_NAME} (planner): ${text}`);
        if (live) {
          this.preview(`${PLANNER_NAME}：${e.complexity === 'trivial' ? '这是个问答，不用计划' : `定好了计划（${COMPLEXITY_LABEL[e.complexity]}，${e.steps.length} 步）`}`);
          if (this.job) this.requestReport('step');
        }
        break;
      }
      case 'supervise': {
        const text = superviseConvText(e);
        line(`${SUPERVISOR_NAME} (supervisor): ${text}`);
        // 按计划进行的检查不打扰大家（任务卡里有监工的最新提醒）；有问题的发到组里
        if (e.verdict !== 'on_track' && e.verdict !== 'approved') {
          this.conv.push({ who: SUPERVISOR_PID, name: `${SUPERVISOR_NAME} (supervisor)`, text, ts: e.ts });
          if (live) this.preview(`${SUPERVISOR_NAME}：${VERDICT_LABEL[e.verdict]}${e.summary ? `，${e.summary}` : ''}`);
        }
        break;
      }
      case 'acceptance': {
        const text = acceptanceConvText(e);
        this.conv.push({ who: SUPERVISOR_PID, name: `${SUPERVISOR_NAME} (supervisor)`, text, ts: e.ts });
        line(`${SUPERVISOR_NAME} (supervisor): ${text}`);
        if (live) {
          this.preview(`${SUPERVISOR_NAME}：验收${e.passed ? '通过' : '没通过'}${e.summary ? `，${e.summary}` : ''}`);
          if (this.job) this.requestReport('step');
        }
        break;
      }
      case 'group.task':
        if (e.state === 'start') {
          this.taskStart = this.activity.length;
          line(`${e.kind === 'direct' ? 'The user asked specific members directly' : 'New task for the group'}: ${e.title}`);
        } else {
          const acc = e.accepted === undefined ? '' : e.accepted ? ' (accepted by the supervisor)' : ' (NOT accepted by the supervisor)';
          line(`${e.kind === 'direct' ? 'Direct question' : 'Task'} ${TASK_WORD[e.state]}${acc}${e.error ? `: ${clip(e.error, 300)}` : ''}`);
          if (live && e.kind === 'task') this.preview(`任务${TASK_LABEL[e.state]}${e.accepted === false ? '（验收没通过）' : ''}：${e.title}`);
        }
        break;
      case 'group.decision': {
        const coord = this.coordinatorName(names);
        const text = decisionText(e, names);
        this.conv.push({ who: COORDINATOR_PID, name: `${coord} (coordinator)`, text, ts: e.ts });
        line(`${coord} (coordinator): ${text}`);
        if (live) {
          this.preview(`${coord}：${e.action === 'ask' ? (e.question ?? '') : e.action === 'finish' ? '收尾总结' : e.say || '安排了下一步'}`);
          // 员工总结经验时要知道负责人让他做了什么
          if (e.action === 'assign') for (const a of e.assignments ?? []) this.job?.growth?.assigned(a.pid, a.instruction, `${coord} (coordinator)`);
        }
        break;
      }
      case 'turn.start':
        if (e.pid !== REPORTER_PID) this.turns.set(e.turnId, { pid: e.pid, title: e.title, startTs: e.ts, toolIds: new Set(), tools: [], edits: [], counts: {} });
        break;
      case 'turn.event': {
        const t = this.turns.get(e.turnId);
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
        const t = this.turns.get(e.turnId);
        this.turns.delete(e.turnId);
        if (e.pid === REPORTER_PID) {
          if (live && e.ok && e.text.trim()) this.preview(`${REPORTER_NAME}：${e.text}`);
          break;
        }
        // 规划师、监工、记录员、选协同方式、总结经验的结论另有事件（plan、supervise、acceptance、lessons.recorded、group.style、staff.growth），回复原文不进聊天记录
        if (e.pid === PLANNER_PID || e.pid === SUPERVISOR_PID || e.pid === RECORDER_PID || e.pid === CHOOSER_PID || e.pid.startsWith(GROWTH_PID_PREFIX)) {
          if (!e.ok && !e.cancelled) line(`${this.whoName(e.pid, names)} failed: ${clip(e.error ?? '', 300)}`);
          break;
        }
        if (e.pid === COORDINATOR_PID) {
          if (!e.ok && !e.cancelled) line(`${this.coordinatorName(names)} (coordinator) could not decide the next step: ${clip(e.error ?? '', 300)}`);
          break;
        }
        const who = names[e.pid] ?? e.pid;
        const what = t ? ` "${t.title}"` : '';
        if (e.ok) {
          this.conv.push({ who: e.pid, name: who, text: e.text, ts: e.ts });
          line(`${who} finished${what} in ${fmtSecs(e.durationMs)}${toolSummary(t)}. Reply: ${clip(e.text, 600)}`);
          if (live) this.preview(`${who}：${e.text}`);
        } else if (!e.cancelled) {
          this.conv.push({ who: e.pid, name: who, text: `(this step failed: ${clip(e.error ?? 'unknown error', 400)})`, ts: e.ts, failed: true });
          line(`${who} failed${what}: ${clip(e.error ?? '', 300)}`);
        }
        if (live && this.job && !e.cancelled) this.requestReport('step');
        break;
      }
      case 'note':
        line(`Note: ${e.text}`);
        break;
      case 'phase':
        line(`Phase: ${e.title}${e.detail ? ` — ${e.detail}` : ''}`);
        break;
      case 'check':
        line(`Check \`${e.command}\` ${e.ok ? 'passed' : `failed (exit ${e.exitCode ?? '?'})`}${e.label ? ` [${e.label}]` : ''}`);
        if (live && this.job) this.requestReport('step');
        break;
      case 'ask':
        line(`Waiting for the user to decide: ${e.question}`);
        break;
      case 'answer':
        line(`The user chose: ${e.choice}${e.note ? ` (${e.note})` : ''}`);
        break;
      case 'result':
        this.conv.push({ who: 'system', name: 'Result', text: `${e.title}\n\n${e.markdown}`, ts: e.ts });
        line(`Result posted: ${e.title}`);
        break;
    }
  }

  // ---------------- 消息与任务 ----------------

  /**
   * 你在组里说话。@ 了汇报员：汇报员回答；@ 了成员：只让他们回复（直接对话）；都没 @：交给全组的任务。
   * 有任务在做时先排队（自主协同的主持会在安排下一步时看到）；主持在等你回答时，这条就是回答。
   * from：CEO 交下来的任务、定时巡检到点交下来的——不认 @（整个组来做），单独成一个任务。
   * extra：随消息交给 agent 的目录规则（不显示在你的消息里）、这个任务的文件夹（定时巡检的 worktree）。返回这条消息的编号
   */
  send(text: string, mentions: string[] = [], style?: GroupStyle | null, from?: MessageSource, extra: SendExtra = {}): string {
    if (this.disposed) throw new Error('这个项目组已经被删除了');
    if (this.closing || this.recovering || this.outstanding || this.job?.resumed) throw new Error('请先在桌面核对未处理的分派断点，或等待恢复结束');
    const t = String(text ?? '').trim();
    if (!t) throw new Error('消息是空的');
    if (t.length > MAX_MESSAGE) throw new Error(`消息太长了（最多 ${MAX_MESSAGE} 个字）`);
    let want: GroupStyle | undefined;
    if (style !== undefined && style !== null && (style as unknown) !== '') {
      if (!isGroupStyle(style)) throw new Error(`不认识的协同方式：${String(style)}`);
      want = style;
    }
    const c = this.config;
    const names = this.names();
    const valid = new Set([...c.members.map((m) => m.id), ...(c.reporter ? [REPORTER_PID] : [])]);
    const given = !from && Array.isArray(mentions) ? mentions.filter((m): m is string => typeof m === 'string' && valid.has(m)) : [];
    const ids = from ? [] : [...new Set([...given, ...findMentions(t, names, Boolean(c.reporter))])];
    const toReporter = ids.includes(REPORTER_PID);
    const targets = ids.filter((id) => id !== REPORTER_PID);
    // 要用到的 agent 被删掉了：先别发，提示去改项目组设置
    const needed = targets.length ? c.members.filter((m) => targets.includes(m.id)) : toReporter ? [] : c.members;
    for (const m of needed) {
      if (!this.host.knownAgent(m.agent)) throw new Error(`成员「${names[m.id]}」用的 agent 已经被删除了，请先在员工资料里给他换一个`);
    }
    if (toReporter && c.reporter && !this.host.knownAgent(c.reporter.agent)) throw new Error('汇报员用的 agent 已经被删除了，请先在项目组设置里换一个');
    // 你指定了这次的协同方式（只对交给全组的任务有用）：人手不够、缺测试命令的先说
    const wholeTeam = !targets.length && !toReporter;
    if (want && wholeTeam && want !== c.style && !isLedStyle(want)) {
      const b = styleBlocker(MODE_MAP[want], c.members, { commands: c.options });
      if (b && b.code !== 'git') throw new Error(b.text);
    }

    const source: MessageSource | undefined = from ? { kind: from.kind === 'automation' ? 'automation' : 'ceo', name: String(from.name ?? '') } : undefined;
    const context = typeof extra.context === 'string' && extra.context.trim() ? extra.context.trim() : undefined;
    const rules = Array.isArray(extra.rules) ? extra.rules.filter((r): r is string => typeof r === 'string' && Boolean(r)) : [];
    const cwd = typeof extra.cwd === 'string' && extra.cwd.trim() ? extra.cwd.trim() : undefined;
    const msg: PendingMsg = {
      msgId: newId('msg'),
      text: t,
      mentions: targets,
      ts: Date.now(),
      ...(want && wholeTeam ? { style: want } : {}),
      ...(source ? { from: source } : {}),
      ...(context ? { context } : {}),
      ...(cwd && wholeTeam ? { cwd } : {}),
    };
    this.emit({
      type: 'group.message',
      msgId: msg.msgId,
      text: t,
      mentions: ids,
      ...(msg.style ? { style: msg.style } : {}),
      ...(msg.from ? { from: msg.from } : {}),
      ...(context ? { context } : {}),
      ...(context && rules.length ? { rules } : {}),
      ...(msg.cwd ? { cwd: msg.cwd } : {}),
    });
    if (toReporter) {
      this.questions.push(t);
      this.schedulePump(0);
      if (!targets.length) return msg.msgId;
    }
    if (this.replyWaiter && !msg.from) {
      const w = this.replyWaiter;
      this.replyWaiter = undefined;
      w([msg]);
      return msg.msgId;
    }
    this.pending.push(msg);
    if (this.job) {
      this.touch({ queued: this.pending.length });
      const absorbs = this.job.kind === 'task' && this.job.cfg.style === 'auto' && !msg.style && !msg.from && !msg.cwd && !this.job.byAutomation;
      this.emit({ type: 'note', level: 'info', text: absorbs ? '负责人会在安排下一步时看到这条消息。' : '这条消息会在当前的事做完后处理。' });
    } else this.startNext();
    return msg.msgId;
  }

  /**
   * 自主协同：负责人安排下一步之前，把排队的消息拿走（它们已经在组里的记录里了）；
   * 指定了协同方式的、CEO 和定时巡检交下来的另起一个任务，不拿；定时巡检的任务在做时你说的话也不拿（等它做完再处理）
   */
  takePending(): PendingMsg[] {
    if (this.job?.byAutomation) return [];
    const own = (m: PendingMsg) => !m.style && !m.from && !m.cwd;
    const taken = this.pending.filter(own);
    if (!taken.length) return [];
    this.pending = this.pending.filter((m) => !own(m));
    this.touch({ queued: this.pending.length });
    return taken;
  }

  /** 自主协同：主持问了你，等你在组里回复（已经有排队的消息就直接拿来） */
  waitForReply(signal: AbortSignal, question: string): Promise<PendingMsg[]> {
    const queued = this.takePending();
    if (queued.length) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new CancelledError());
      const onAbort = () => {
        this.replyWaiter = undefined;
        reject(new CancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.replyWaiter = (m) => {
        signal.removeEventListener('abort', onAbort);
        this.setStatus('running');
        resolve(m);
      };
      this.setStatus('waiting');
      this.notice('ask', question);
    });
  }

  private startNext(): void {
    if (this.job || this.disposed) return;
    if (!this.pending.length) {
      this.touch({ status: 'idle', queued: 0 });
      return;
    }
    const first = this.pending[0];
    let batch: PendingMsg[];
    // 定时巡检交下来的每条单独成一个任务（各有各的文件夹）
    if (first.mentions.length || first.from?.kind === 'automation' || first.cwd) batch = [this.pending.shift()!];
    else {
      // 连续几条没 @ 人、协同方式一样（都是你说的，或者都是 CEO 交下来的）的合成一个任务
      const n = this.pending.findIndex(
        (m) => m.mentions.length > 0 || m.style !== first.style || m.from?.kind !== first.from?.kind || m.cwd !== first.cwd,
      );
      batch = this.pending.splice(0, n < 0 ? this.pending.length : n);
    }
    this.startJob(first.mentions.length ? 'direct' : 'task', batch);
  }

  private startJob(kind: 'task' | 'direct', msgs: PendingMsg[], resume?: Batch): void {
    const c = this.config;
    const seq = ++this.record.state.taskSeq;
    const taskId = newId('task');
    const title = firstLine(msgs.map((m) => m.text).join('\n'), 60) || (kind === 'direct' ? '直接对话' : '任务');
    const byCeo = msgs.some((m) => m.from?.kind === 'ceo');
    const byAutomation = msgs.some((m) => m.from?.kind === 'automation');
    const cwd = kind === 'task' ? msgs[0].cwd : undefined;
    const job: Job = {
      msgIds: msgs.map(m => m.msgId),
      ...(resume ? { batch: resume, resumed: true, identity: resume.data.identity } : {}),
      taskId,
      kind,
      title,
      controller: new AbortController(),
      done: Promise.resolve(),
      cfg: cwd ? { ...c, cwd } : c,
      ...(byCeo ? { byCeo } : {}),
      ...(byAutomation ? { byAutomation } : {}),
      ...(cwd ? { cwd } : {}),
    };
    this.job = job;
    this.record.state.openTask = { taskId, title, kind };
    this.touch({ status: 'running', queued: this.pending.length });
    const asked = kind === 'task' ? msgs.find((m) => m.style)?.style : undefined;
    this.emit({
      type: 'group.task',
      taskId,
      state: 'start',
      kind,
      title,
      ...(kind === 'task' ? { style: asked ?? c.style } : {}),
      msgIds: job.msgIds,
      ...(resume ? { resumedFrom: resume.data.taskId } : {}),
    });
    if (kind === 'task' && !resume) this.startReportInterval();
    job.done = this.executeJob(job, msgs, `k${seq}.`);
  }

  private async executeJob(job: Job, msgs: PendingMsg[], prefix: string): Promise<void> {
    let state: GroupTaskState = 'done';
    let error: string | undefined;
    try {
      const signal = job.controller.signal;
      if (job.resumed && job.batch) {
        job.cfg = this.taskConfig({style: 'auto'});
        const {data} = job.batch;
        const pending = data.assignments.filter(a => a.state === 'pending');
        const participants = this.groupParticipants(false).filter(p => pending.some(a => a.pid === p.id));
        if (participants.length !== pending.length || await workspace(job.cfg.cwd) !== data.tree) throw new Error('恢复时项目已变化');
        const task = msgs.map(messageForAgents).join('\n\n');
        const ctx = await this.context({ taskId: job.taskId, mode: 'group', task, participants, prefix, shared: false, signal, job, options: {failover:false} });
        this.emit({type:'note',level:'info',text:'人工确认恢复第 ' + data.step + ' 步，仅执行尚未开始的分派。'});
        // Recovery deliberately does not call the coordinator, re-use old sessions or run additional phases.
        for (const a of pending) {
          const p = ctx.participants.find(p => p.id === a.pid)!;
          const result = await this.recordTurn(a.pid, () => ctx.ask(p,
            '你正在恢复中断的分派。只执行以下未开始的一项，不要重做其他成员的工作。\n' + a.instruction +
            '\n\n原任务背景（不是新的分派）：\n' + task,
            {title:'恢复分派', fixedIdentity:true, resume:false}));
          ctx.throwIfCancelled();
          if (!result.ok) throw new Error('恢复的回合未完成，剩余分派已暂停');
        }
        ctx.result('分派恢复结束', '仅执行了已确认的待执行项；原任务仍需要人工核对和验收。');
      } else if (job.kind === 'direct') {
        const participants = this.groupParticipants(false).filter((p) => msgs[0].mentions.includes(p.id));
        await this.checkAgents(participants);
        const ctx = await this.context({ taskId: job.taskId, mode: 'group', task: messageForAgents(msgs[0]), participants, prefix, shared: true, signal, job });
        await this.memory(ctx, job, msgs);
        await this.staffUp(ctx, job, msgs, true);
        await runDirect(this, ctx, msgs[0]);
      } else {
        // 这次用哪种协同方式：你指定的、项目组定好的，或者（智能选择时）请负责人按这次的要求和组里的人来选
        job.cfg = this.taskConfig(await this.chooseStyle(job, msgs, prefix, signal));
        // 定时巡检的任务在它自己的文件夹（worktree）里做
        if (job.cwd) job.cfg = { ...job.cfg, cwd: job.cwd };
        const c = job.cfg;
        const start = this.events.length;
        const reviewer = c.reviewerId ? this.reviewer() : undefined;
        if (reviewer) job.reviewerKey = this.reviewerIdentity(reviewer);
        const base = reviewer ? await captureReview(c.cwd) : null;
        if (c.style === 'auto') {
          if (c.checkpoint && !job.byAutomation && !job.byCeo && !job.cwd) {
            job.identity = this.batchIdentity();
            await workspace(c.cwd);
          }
          const participants = this.groupParticipants(true);
          const required = c.smartScheduling ? participants.filter(p => p.id === COORDINATOR_PID) : participants;
          await this.checkAgents([...required, ...this.oversightParticipants()]);
          if (c.smartScheduling && !this.schedulingCandidates().some(m => m.id === c.coordinator && usable(m))) {
            throw new Error('智能调度：负责人当前不可用，请核对登录、安装与额度');
          }
          const task = msgs.map(messageForAgents).join('\n\n');
          const ctx = await this.context({ taskId: job.taskId, mode: 'group', task, participants, prefix, shared: !job.cwd, signal, job });
          await this.memory(ctx, job, msgs);
          await this.staffUp(ctx, job, msgs);
          job.ov = await this.oversight(ctx, msgs);
          try {
            await runAuto(this, ctx, job.taskId, job.ov);
            // 这次出过错：总结教训，记进错误记忆（有监工就是监工，没有就请记录员）
            if (job.ov) await job.ov.reflect();
            else await job.mem?.reflect();
          } finally {
            // 监工可能还在看某一步（定时看一眼），等它看完再结束任务
            await job.ov?.idle();
            job.ov?.dispose();
          }
        } else {
          const style = c.style as ModeId;
          const participants = this.presetParticipants();
          await this.checkAgents([...participants, ...this.oversightParticipants()]);
          // 预设流程每个任务从头跑（它们的提示词是按一次完整的流程写的），不接着上次的会话
          const ctx = await this.context({ taskId: job.taskId, mode: style, task: this.presetTask(msgs), participants, prefix, shared: false, signal, job });
          await this.memory(ctx, job, msgs);
          await this.staffUp(ctx, job, msgs);
          job.ov = await this.oversight(ctx, msgs);
          await runWithOversight(ctx, job.ov, () => MODE_RUNNERS[style](ctx));
        }
        if (reviewer) {
          try {
            const p = this.reviewer();
            const unavailable = await this.host.checkAgents([p.agent]);
            if (unavailable.length || this.host.limited?.(p.agent) || this.reviewerIdentity(p) !== job.reviewerKey) throw new Error();
            const ctx = await this.context({ taskId:job.taskId, mode:'group', task:msgs.map(messageForAgents).join('\n\n'),
              participants:[p], prefix:prefix+'review.', shared:false, signal, job, options:{failover:false} });
            job.review = await reviewTask(ctx, base, this.events.slice(start));
          } catch (err) {
            if (signal.aborted || err instanceof CancelledError) throw new CancelledError();
            job.review = {verdict:'unknown', summary:'身份、可用性或审查环境无法确认。'};
          }
          if (signal.aborted) throw new CancelledError();
          const label = {approved:'通过',needs_changes:'需修改',unknown:'待核对'}[job.review.verdict];
          this.emit({type:'note',level:job.review.verdict === 'approved' ? 'info' : 'warn',text:'独立审查 · ' +label+'：'+job.review.summary});
        }
      }
    } catch (e) {
      if (e instanceof CancelledError || job.controller.signal.aborted) {
        state = this.closing ? 'interrupted' : 'cancelled';
        if (this.closing) error = 'AgentCollab 在任务进行中被关闭了';
        else if (job.budgetStopped) error = '预算用完了，按你的选择停下了这个任务';
      }
      else {
        state = 'failed';
        error = redactText(errorMessage(e), this.secrets);
      }
    }
    if (job.batch) {
      const {log,data} = job.batch;
      if (state === 'interrupted' || state === 'failed') this.outstanding = true;
      else {
        try { await log.close(data); }
        catch { state = 'failed'; error = '无法关闭分派断点，需人工核对'; this.outstanding = true; }
      }
      if (this.outstanding) {
        this.pending = [];
        this.emit({type:'note',level:'warn',text:'本批次已暂停。请在桌面核对断点；队列中的其他消息未执行。'});
      }
    }
    // 员工各自总结这次学到的（被停止、被中断的不总结；总结时被停止，任务照样算做完了）
    if (!this.outstanding && job.growth && (state === 'done' || state === 'failed') && !this.disposed && !this.closing) {
      try {
        await job.growth.learn();
      } catch (e) {
        if (!(e instanceof CancelledError) && !job.controller.signal.aborted) {
          this.emit({ type: 'note', level: 'warn', text: `员工没能总结这次的经验：${clip(errorMessage(e), 160)}` });
        }
      }
    }
    this.finishJob(job, state, error);
  }

  /** 分角色时看的：成员的权限和本事（岗位、主攻、技能、介绍、职责） */
  private candidates(): RoleCandidate[] {
    return this.config.members.map((m) => roleCandidate(m, m.employeeId ? this.host.staff.get(m.employeeId) : undefined));
  }

  /**
   * 这个任务用哪种协同方式。你在消息里指定了就用你的（预设流程按专长分角色）；项目组定好了固定的方式就照设置来；
   * 智能选择时请负责人看这次的要求和组里的人来选、分好角色（只读、新开一个会话），选不成就用自主协同。
   */
  private async chooseStyle(job: Job, msgs: PendingMsg[], prefix: string, signal: AbortSignal): Promise<{ style: TaskStyle; roles?: Record<string, string> }> {
    const c = this.config;
    const asked = msgs.find((m) => m.style)?.style;
    const want = asked ?? c.style;
    const announce = (style: TaskStyle, by: 'agent' | 'user' | 'only' | 'fallback', reason?: string, roles?: Record<string, string>) =>
      this.emit({ type: 'group.style', taskId: job.taskId, style, by, ...(reason ? { reason } : {}), ...(roles ? { roles } : {}) });
    if (want !== 'smart') {
      if (!asked || asked === c.style) return { style: want };
      if (want === 'auto') {
        announce('auto', 'user');
        return { style: 'auto' };
      }
      const roles = assignRoles(MODE_MAP[want], this.candidates());
      if (!roles) throw new Error(styleBlocker(MODE_MAP[want], c.members)?.text ?? `组里的人不够用「${styleName(want)}」`);
      announce(want, 'user', undefined, roles);
      return { style: want, roles };
    }
    const cands = this.candidates();
    const folder = job.cfg.cwd;
    const git = await inspectRepo(folder)
      .then((r) => r.isGit && Boolean(r.head))
      .catch(() => undefined);
    const feasible = feasibleStyles(cands, { commands: c.options, git });
    if (feasible.length === 1) {
      announce('auto', 'only', c.members.length < 2 ? '组里只有一个人，用自主协同' : '组里的人只够用自主协同');
      return { style: 'auto' };
    }
    const lead = c.members.find((m) => m.id === c.coordinator) ?? c.members[0];
    const names = this.names();
    await this.checkAgents([{ id: CHOOSER_PID, role: CHOOSER_TITLE, agent: lead.agent, model: lead.model, permission: 'read' }]);
    const ctx = await this.context({ taskId: job.taskId, mode: 'group', task: msgs.map(messageForAgents).join('\n\n'), participants: [], prefix: `${prefix}s`, shared: false, signal, job });
    const p = ctx.extra({ id: CHOOSER_PID, role: CHOOSER_TITLE, agent: lead.agent, model: lead.model, permission: 'read', label: names[lead.id] });
    const env = this.promptEnv();
    const ids = new Set(msgs.map((m) => m.msgId));
    const prompt = chooserPrompt({
      lead: names[lead.id],
      team: c.name,
      cwd: folder,
      task: ctx.baseTask,
      notes: c.goal,
      members: teamList(env, { ids: true, me: lead.id }),
      styles: feasible,
      unavailable: MODES.filter((m) => !feasible.includes(m.id)).map((m) => `${m.id} (${BLOCK_WHY[styleBlocker(m, cands, { commands: c.options, git })?.code ?? 'people']})`),
      history: recentConv(this.conv.filter((e) => !e.msgId || !ids.has(e.msgId)), 6, 4000, 600),
      language: languageRule(env),
    });
    const { turn, data } = await ctx.askJson(p, prompt, {
      title: CHOOSER_TITLE,
      permission: 'read',
      parse: (v) => parseChoice(v, { feasible, members: c.members, resolveMember: (ref) => resolveMember(ref, env) }),
    });
    if (!turn.ok || !data) {
      announce('auto', 'fallback', turn.ok ? `${names[lead.id]}的回复格式不对，先用自主协同` : `${names[lead.id]}没能选（${clip(turn.error ?? '未知错误', 80)}），先用自主协同`);
      return { style: 'auto' };
    }
    if (data.style === 'auto') {
      announce('auto', 'agent', data.reason || undefined);
      return { style: 'auto' };
    }
    // 负责人没分角色或者分得不对（人数、权限）：按专长重新分
    const roles = data.roles ?? assignRoles(MODE_MAP[data.style], cands);
    if (!roles) {
      announce('auto', 'fallback', `组里的人不够用「${styleName(data.style)}」，先用自主协同`);
      return { style: 'auto' };
    }
    announce(data.style, 'agent', data.reason || undefined, roles);
    return { style: data.style, roles };
  }

  /** 这次用的设置：选到自主协同就是自主协同；选到预设流程，就是分到角色的成员和这个流程的选项 */
  private taskConfig(choice: { style: TaskStyle; roles?: Record<string, string> }): GroupConfig {
    const c = this.config;
    if (choice.style === c.style && !choice.roles) return c;
    if (choice.style === 'auto') return { ...c, style: 'auto', coordinator: c.coordinator ?? c.members[0]?.id };
    const roles = choice.roles ?? {};
    const mode = MODE_MAP[choice.style];
    return {
      ...c,
      style: choice.style,
      // 讨论、评审这类角色只读（和协同运行里一样）
      members: c.members
        .filter((m) => roles[m.id])
        .map((m) => {
          const def = mode.roles.find((r) => r.key === roles[m.id]);
          return { ...m, role: roles[m.id], permission: def?.permissionFixed ? def.defaultPermission : m.permission };
        }),
      // 这个流程的默认选项，加上项目组里设置的（测试命令、失败转移等）；没设置过「先由我确认」的就不停下来问
      options: { ...defaultOptions(mode), approvePlan: false, approveTests: false, ...c.options },
    };
  }

  /** 这个任务里的员工：带上各自的经验，记下各自做了什么（任务结束时总结经验） */
  private async staffUp(ctx: RunContext, job: Job, msgs: PendingMsg[], direct = false): Promise<void> {
    const c = this.cfg;
    const members: Record<string, string> = {};
    for (const p of ctx.participants) {
      const m = c.members.find((x) => x.id === p.id);
      if (m?.employeeId) members[p.id] = m.employeeId;
    }
    if (!Object.keys(members).length) return;
    try {
      job.growth = await TaskGrowth.attach(ctx, {
        store: this.host.staff,
        settings: this.host.settings().growth,
        cwd: c.cwd,
        task: [msgs.map((m) => m.text).join('\n\n'), c.goal ?? ''].join('\n'),
        team: c.name,
        source: { groupId: this.id, group: c.name, task: job.title, ts: Date.now() },
        members,
        language: languageRule(this.promptEnv()),
        emit: (e) => this.emit(e),
        direct,
      });
    } catch (e) {
      this.emit({ type: 'note', level: 'warn', text: `没能读取员工的经验，这次不带：${clip(errorMessage(e), 160)}` });
    }
  }

  private finishJob(job: Job, state: GroupTaskState, error?: string): void {
    if (this.job !== job) return;
    for (const g of job.guards?.values() ?? []) void g.dispose();
    this.stopReportInterval();
    this.replyWaiter = undefined;
    this.turns.clear();
    // 有监工验收过才有结论（被停止、失败的任务不算）
    const accepted = state !== 'done' ? undefined : job.resumed ? false : job.review
      ? job.review.verdict === 'approved' && job.ov?.accepted !== false && (!job.ov?.supervised || job.ov.accepted === true)
      : job.ov?.accepted;
    this.emit({
      type: 'group.task',
      taskId: job.taskId,
      state,
      kind: job.kind,
      title: job.title,
      ...(error ? { error } : {}),
      ...(accepted !== undefined ? { accepted } : {}),
      ...(job.review ? {review:job.review} : {}),
      ...(job.resumed ? {resumedFrom:job.batch?.data.taskId} : {}),
    });
    this.job = undefined;
    delete this.record.state.openTask;
    if (job.kind === 'task' && !this.disposed && !job.resumed) {
      // 汇报员做最后的汇报（成功时它的汇报就是「任务完成」的通知）；没有汇报员时直接通知
      if (state === 'done' || state === 'failed') {
        this.finalState = state === 'done' && accepted !== false ? 'done' : 'failed';
        this.requestReport('final');
      }
      // 验收没通过的已经由监工提醒过了（alert）；CEO 交下来的任务由 CEO 告诉你结果
      if (job.byCeo) {
        /* CEO 会汇报 */
      } else if (state === 'done' && job.review && accepted === false) this.notice('alert', '独立审查或监工验收未通过，请核对任务结果');
      else if (state === 'done' && accepted !== false && !this.config.reporter) this.notice('done', job.title);
      else if (state === 'failed') this.notice('failed', error ?? job.title);
    }
    if (this.pending.length) this.startNext();
    else this.touch({ status: 'idle', queued: 0 });
    void this.save();
  }

  /** 停止正在做的事；排队的消息也不再处理 */
  cancel(): void {
    if (this.recovering && !this.job) this.recoveryCancelled = true;
    const job = this.job;
    const dropped = this.pending.length;
    this.pending = [];
    if (dropped) this.touch({ queued: 0 });
    if (!job || job.controller.signal.aborted) return;
    this.emit({
      type: 'note',
      level: 'warn',
      text: dropped ? `正在停止，已通知各 agent 结束手上的操作；排队的 ${dropped} 条消息也不再处理。` : '正在停止，已通知各 agent 结束手上的操作…',
    });
    job.controller.abort();
  }

  /** 项目组被删除了（定时巡检等着它时用） */
  get removed(): boolean {
    return this.disposed;
  }

  /** 只停下某一条消息的事（定时巡检被删除、应用关闭时）：还在排队就拿掉，正在做就停下这个任务；别的排队消息照常处理 */
  cancelMessage(msgId: string, why = '这条消息的任务被停止了'): void {
    const i = this.pending.findIndex((m) => m.msgId === msgId);
    if (i >= 0) {
      this.pending.splice(i, 1);
      this.touch({ queued: this.pending.length });
      this.emit({ type: 'note', level: 'info', text: `${why}（还在排队，不再处理）。` });
      return;
    }
    const t = this.trace(msgId);
    const job = this.job;
    if (t.state !== 'running' || !job || job.taskId !== t.taskId || job.controller.signal.aborted) return;
    this.emit({ type: 'note', level: 'warn', text: `${why}，正在通知各 agent 结束手上的操作…` });
    job.controller.abort();
  }

  answerApproval(task: string, ask: string, choice: string): void {
    const job = this.job;
    const e = this.events.findLast(e => e.type === 'ask');
    if (!job || job.taskId !== task || job.cfg.style !== 'pipeline' || job.controller.signal.aborted ||
        job.byAutomation || job.byCeo || this.closing || this.disposed || !this.waiters.has(ask) ||
        e?.type !== 'ask' || e.askId !== ask || !isPlanDecision(e) || !['approve','cancel'].includes(choice)) {
      throw new Error('审批已失效或必须在本机决定');
    }
    this.answer(ask, choice);
  }

  /** 回答预设流程里需要你决定的问题 */
  answer(askId: string, choice: string, note?: string): void {
    const w = this.waiters.get(askId);
    if (!w) throw new Error(this.job ? '这个问题已经回答过了' : '这个任务已经结束了');
    const ask = this.events.findLast(e => e.type === 'ask' && e.askId === askId);
    if (ask?.type !== 'ask' || !ask.options.some(o => o.id === choice)) throw new Error('无效的审批选项');
    this.waiters.delete(askId);
    const n = typeof note === 'string' ? note.trim() || undefined : undefined;
    this.emit({ type: 'answer', askId, choice: String(choice), note: n });
    w({ choice: String(choice), note: n });
  }

  private waitAnswer(askId: string, signal: AbortSignal): Promise<{ choice: string; note?: string }> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new CancelledError());
      const onAbort = () => {
        this.waiters.delete(askId);
        reject(new CancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(askId, (a) => {
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(askId);
        resolve(a);
      });
    });
  }

  // ---------------- 运行上下文 ----------------

  /** 开始前检查要用的 agent；似乎还没登录的提醒一下（失败时会自动换别的 agent 接手） */
  private async checkAgents(participants: ParticipantConfig[]): Promise<void> {
    const notLoggedIn = await this.host.checkAgents(participants.map((p) => p.agent));
    const failover = this.config.options.failover !== false;
    for (const a of notLoggedIn) {
      if (this.warned.has(a)) continue;
      this.warned.add(a);
      this.emit({
        type: 'note',
        level: 'warn',
        text: `${this.host.nameOf(a)} 似乎还没有登录（可以在「设置 → Agent 管理」它的卡片上点「登录与 API」登录，或者填 API Key），调用可能失败${failover ? '；失败时会自动换其他 agent 接手' : ''}。`,
      });
    }
  }

  /** 自主协同和直接对话：成员（分工写在 role 里）；自主协同再加上做安排的负责人（主持） */
  private reviewer(): ParticipantConfig {
    const e = this.cfg.reviewerId && this.host.staff.get(this.cfg.reviewerId);
    if (!e || this.config.members.some(m => m.employeeId === e.id) || !['claude','codex','mock'].includes(e.agent) || !this.host.knownAgent(e.agent)) {
      throw new Error('独立审查员必须是支持只读审查的组外员工');
    }
    return { id:'independent-review', role:'独立审查员', label:e.name, agent:e.agent, permission:'read',
      model:e.model || this.host.settings().agents[e.agent]?.model?.trim() || undefined };
  }

  private reviewerIdentity(p: ParticipantConfig) {
    return digest([this.cfg.reviewerId, p, this.host.accounts?.current(p.agent)?.id]);
  }

  private journal() { return new BatchJournal(this.host.store.dir, this.id, this.config.cwd); }

  private batchIdentity() {
    const cfg = this.taskConfig({style:'auto'});
    const settings = this.host.settings();
    const policy = this.host.policies?.(this.id);
    const people = [...cfg.members.map(m => m.employeeId), cfg.reviewerId].map(id => {
      const e = id ? this.host.staff.get(id) : undefined;
      return e && [e.id, e.agent, e.name, e.model, e.title, e.focus];
    });
    const agents = cfg.members.map(m => m.agent);
    if (cfg.reviewerId) agents.push(this.reviewer().agent);
    return digest([this.config, cfg, people, policy?.guardrail, policy?.projectKind, agents.map(id => [id,
      this.host.accounts?.current(id)?.id, settings.agents[id], settings.customAgents.find(d => d.id === id)])]);
  }

  async beginBatch(step: number, assignments: Assignment[], parallel: boolean) {
    const job = this.job;
    if (!job?.identity) return;
    if (this.batchIdentity() !== job.identity || job.batch) throw new Error('分派身份已变化或已有待处理断点');
    const log = this.journal();
    if (await log.read()) throw new Error('已有待处理断点');
    const data: Journal = {version:1, groupId:this.id, taskId:job.taskId, msgIds:job.msgIds, identity:job.identity,
      tree:'', step, parallel, revision:'', evidence:'', assignments:assignments.map(({pid,instruction}) => ({pid,instruction:redactText(instruction,this.secrets),state:'pending'}))};
    await this.save();
    const source = batchSource(await this.host.store.readEvents(this.id), data);
    data.evidence = source.evidence;
    await log.save(data, () => {});
    job.batch = {data,log};
  }

  async recordTurn<T extends {ok:boolean}>(pid: string, work: () => Promise<T>): Promise<T> {
    const job = this.job;
    if (!job?.batch) return work();
    const {data, log} = job.batch;
    const item = data.assignments.find(a => a.pid === pid);
    if (!item) throw new Error('该成员没有待执行分派');
    if (job.controller.signal.aborted) throw new CancelledError();
    await log.save(data, () => {
      // Queued writes can outlive cancellation. Leave unstarted work pending without poisoning the close queue.
      if (job.controller.signal.aborted) return;
      if (item.state !== 'pending' || data.identity !== this.batchIdentity()) throw new Error('分派已执行或成员身份变化');
      item.state = 'uncertain';
    }, false);
    if (job.controller.signal.aborted) throw new CancelledError();
    const result = await work();
    if (job.controller.signal.aborted) throw new CancelledError();
    if (!result.ok) throw new Error('成员回合未完成，分派已暂停，请核对断点');
    await log.save(data, () => { item.state = 'done'; });
    return result;
  }

  async endBatch() {
    const job = this.job;
    if (!job?.batch) return;
    await job.batch.log.close(job.batch.data);
    job.batch = undefined;
  }

  async recovery(command: RecoveryCommand, budget: () => Promise<void>): Promise<RecoveryView | null> {
    if (this.running || this.disposed || this.closing || this.pending.length) {
      if (command.action === 'inspect') return null;
      throw new Error('请等项目组空闲后重新核对');
    }
    this.recovering = true;
    this.recoveryCancelled = false;
    const checkActive = () => {
      if (this.recoveryCancelled || this.closing || this.disposed) throw new Error('已取消恢复，断点保留');
    };
    try {
      const log = this.journal();
      let data: Journal | undefined;
      try {
        data = await log.read();
      } catch (err) {
        this.outstanding = true;
        if (!(err instanceof DamagedJournal)) throw new Error('断点无法读取或路径不安全，请在本机检查文件');
        if (command.action === 'inspect') {
          this.damaged = err;
          return { damaged: true, revision: err.revision, taskId: '', step: 0, assignments: [], blocked: '文件格式或校验不正确' };
        }
        const prior = this.damaged;
        if (command.action !== 'discard' || !command.confirmed || !prior || command.revision !== prior.revision ||
            prior.fingerprint !== err.fingerprint) throw new Error('断点损坏或已变化，请重新核对');
        checkActive();
        await log.quarantine(prior);
        this.damaged = undefined;
        this.outstanding = false;
        return null;
      }
      this.damaged = undefined;
      this.outstanding = !!data;
      if (!data) {
        if (command.action !== 'inspect') throw new Error('断点已失效');
        return null;
      }
      if (command.action !== 'inspect' && (command.confirmed !== true || data.revision !== command.revision)) throw new Error('断点已更新，请重新核对');
      if (command.action === 'discard') {
        await log.close(data);
        this.outstanding = false;
        return null;
      }
      const names = this.names();
      let messages: PendingMsg[] = [];
      let blocked = '';
      try {
        if (!this.config.checkpoint || this.batchIdentity() !== data.identity) throw new Error();
        const source = batchSource(this.events, data);
        if (source.evidence !== data.evidence) throw new Error();
        messages = source.messages;
        const latest = this.events.findLast(e => e.type === 'group.task');
        if (latest?.type !== 'group.task' || (latest.taskId !== data.taskId && latest.resumedFrom !== data.taskId &&
            !this.events.some(e => e.type === 'group.task' && e.taskId === latest.taskId && e.resumedFrom === data.taskId)) ||
            !['failed','interrupted'].includes(latest.state)) throw new Error();
        const lastMessage = this.events.findLast(e => e.type === 'group.message');
        if (lastMessage?.type !== 'group.message' || lastMessage.msgId !== data.msgIds.at(-1)) throw new Error();
        for (const m of messages) {
          if ((await this.host.rulesFor?.(this.config.cwd, m.text) ?? '') !== (m.context ?? '')) throw new Error();
        }
        if (await workspace(this.config.cwd) !== data.tree) blocked = '项目目录、Git 状态或工作区内容已变化';
      } catch { blocked = '任务记录、工作区、规则或成员身份无法确认'; }
      if (command.action === 'inspect') return preview(data,names,blocked || undefined);
      if (command.action !== 'resume' || blocked) throw new Error(blocked || '无效的断点操作');
      const uncertain = data.assignments.filter(a => a.state === 'uncertain');
      const pending = data.assignments.filter(a => a.state === 'pending');
      if (!pending.length || !Array.isArray(command.skipUncertain) || command.skipUncertain.length !== uncertain.length ||
          !uncertain.every(a => command.skipUncertain.includes(a.pid))) throw new Error('请逐项核对并确认跳过全部不确定的分派');
      checkActive();
      await budget();
      checkActive();
      const agents = pending.map(a => this.config.members.find(m => m.id === a.pid)?.agent);
      if (agents.some(id => !id) || (await this.host.checkAgents(agents as AgentId[])).length || agents.some(id => id && this.host.limited?.(id))) {
        throw new Error('待执行成员不可用，请核对安装、登录和额度');
      }
      checkActive();
      if (digest(await log.read() ?? null) !== digest(data) || this.batchIdentity() !== data.identity) throw new Error('断点或环境已变化');
      await log.save(data, () => {
        checkActive();
        for (const a of uncertain) a.state = 'skipped';
      }, false);
      checkActive();
      this.outstanding = false;
      this.startJob('task',messages,{log,data});
      return null;
    } finally { this.recovering = false; }
  }

  private schedulingCandidates() {
    const settings = this.host.settings();
    const statuses = this.host.statuses();
    const price = costs(this.events);
    return this.cfg.members.map(m => {
      const model = m.model?.trim() || settings.agents[m.agent]?.model?.trim() || undefined;
      const def = settings.customAgents?.find(d => d.id === m.agent);
      return {
        ...roleCandidate(m, m.employeeId ? this.host.staff.get(m.employeeId) : undefined), model,
        status: statuses.find(s => s.id === m.agent), cost: price({ agent: m.agent, model }),
        pinned: def?.kind === 'acp' && def.env?.CAGE_PINNED_MEMBER === '1', limited: !!this.host.limited?.(m.agent),
      };
    });
  }

  route(assignments: Assignment[], task: string) {
    if (!this.cfg.smartScheduling) return assignments;
    const routed = schedule(assignments, this.schedulingCandidates(), task);
    const names = this.names();
    this.emit({ type: 'note', level: 'info', text: '智能调度：' + routed.map(a => names[a.pid] + '（' + a.reason + '）').join('；') });
    return routed;
  }

  private groupParticipants(withCoordinator: boolean): ParticipantConfig[] {
    const c = this.cfg;
    const names = this.names();
    const list: ParticipantConfig[] = c.members.map((m) => ({
      id: m.id,
      role: memberRole(c.style, m),
      agent: m.agent,
      model: m.model,
      permission: m.permission,
      label: names[m.id],
    }));
    if (withCoordinator) {
      const coord = c.members.find((m) => m.id === c.coordinator) ?? c.members[0];
      if (coord) list.push({ id: COORDINATOR_PID, role: '负责人', agent: coord.agent, model: coord.model, permission: 'read', label: names[coord.id] });
    }
    return list;
  }

  /** 规划师和监工（只用来检查 agent 能不能用；调用时由监督模块自己建） */
  private oversightParticipants(): ParticipantConfig[] {
    const c = this.config;
    const out: ParticipantConfig[] = [];
    if (c.planner) out.push({ id: PLANNER_PID, role: PLANNER_NAME, agent: c.planner.agent, model: c.planner.model, permission: 'read' });
    if (c.supervisor) out.push({ id: SUPERVISOR_PID, role: SUPERVISOR_NAME, agent: c.supervisor.agent, model: c.supervisor.model, permission: 'read' });
    return out;
  }

  /**
   * 这个任务要用的错误记忆（所有项目共用的那一份）：按这次的要求和项目说明挑相关的；
   * 任务里出了错，结束时自动总结教训（有监工是监工，没有就请记录员——用规划师的 agent，没有规划师就用第一个成员的）
   */
  private async memory(ctx: RunContext, job: Job, msgs: PendingMsg[]): Promise<void> {
    const c = job.cfg;
    try {
      job.mem = await TaskMemory.attach(ctx, {
        store: this.host.lessons,
        settings: this.host.settings().memory,
        cwd: c.cwd,
        task: [msgs.map((m) => m.text).join('\n\n'), c.goal ?? ''].join('\n'),
        source: { kind: 'group', id: this.id, name: c.name, task: job.title, ts: Date.now() },
        recorder: c.planner ? { agent: c.planner.agent, model: c.planner.model } : undefined,
        language: languageRule(this.promptEnv()),
      });
    } catch (e) {
      this.emit({ type: 'note', level: 'warn', text: `没能读取错误记忆，这次不提醒：${clip(errorMessage(e), 160)}` });
    }
  }

  /** 交给全组的任务：组里设置了规划师或监工，就请他们来规划和把关 */
  private async oversight(ctx: RunContext, msgs: PendingMsg[]): Promise<Oversight | undefined> {
    const c = this.cfg;
    if (!c.planner && !c.supervisor) return undefined;
    const auto = c.style === 'auto';
    const mode = auto ? undefined : MODE_MAP[c.style as ModeId];
    const task = msgs.map(messageForAgents).join('\n\n');
    const ids = new Set(msgs.map((m) => m.msgId));
    let docsDir: string | undefined;
    if (c.planner?.writeDocs) {
      try {
        docsDir = await prepareDocsDir(c.cwd);
        await this.writeBlueprintDoc();
      } catch (e) {
        this.emit({ type: 'note', level: 'warn', text: `没能在项目文件夹里建 ${DOCS_DIR} 目录：${clip(errorMessage(e), 160)}` });
      }
    }
    return new Oversight(
      ctx,
      { planner: c.planner, supervisor: c.supervisor },
      {
        env: () => {
          const env = this.promptEnv();
          return {
            where: `the AI agent work group "${c.name}"`,
            team: teamList(env, { ids: auto }),
            style: auto ? AUTO_FLOW : modeFlow(mode!),
            ownerHint: auto ? 'a member id such as "M2"' : modeOwnerHint(mode!),
            cwd: c.cwd,
            language: languageRule(env),
            notes: c.goal,
            task,
          };
        },
        history: () => recentConv(this.conv.filter((e) => !e.msgId || !ids.has(e.msgId)), 10, 8000, 1200),
        blueprint: { get: () => this.record.state.blueprint?.markdown, set: (md) => this.setBlueprint(md, 'planner') },
        askUser: async (question) => {
          this.emit({ type: 'note', level: 'info', text: `${PLANNER_NAME}有问题要先问你：\n${question}\n\n直接在项目组里回复就行（不想回答可以说「按你的假设做」）。` });
          const reply = await this.waitForReply(ctx.signal, `${PLANNER_NAME}的问题：${question}`);
          return reply.map((m) => m.text).join('\n\n');
        },
        resolveOwner: (ref) => {
          const env = this.promptEnv();
          if (auto) {
            const id = resolveMember(ref, env);
            return id ? { id, name: env.names[id] } : undefined;
          }
          return resolveRole(ref, mode!, ctx.participants);
        },
        now: () => this.nowText(),
        alert: (text) => this.notice('alert', text),
        docsDir,
        steer: auto ? 'conversation' : 'prompt',
        skipPids: [COORDINATOR_PID],
      },
    );
  }

  // ---------------- 项目蓝图 ----------------

  /** 更新项目蓝图（规划师规划时，或者你在界面上改） */
  private setBlueprint(markdown: string, by: 'planner' | 'user'): GroupBlueprint {
    const md = markdown.trim().slice(0, 20_000);
    const bp: GroupBlueprint = { markdown: md, version: (this.record.state.blueprint?.version ?? 0) + 1, updatedAt: Date.now(), by };
    this.record.state.blueprint = bp;
    this.emit({ type: 'group.blueprint', markdown: md, version: bp.version, by });
    this.scheduleSave();
    void this.writeBlueprintDoc();
    return bp;
  }

  /** 你在界面上改蓝图 */
  saveBlueprint(markdown: string): GroupBlueprint {
    if (this.disposed) throw new Error('这个项目组已经被删除了');
    const md = String(markdown ?? '').trim();
    if (md.length > 20_000) throw new Error('蓝图太长了（最多 20000 个字）');
    if (md === (this.record.state.blueprint?.markdown ?? '')) return this.record.state.blueprint ?? { markdown: '', version: 0, updatedAt: Date.now(), by: 'user' };
    return this.setBlueprint(md, 'user');
  }

  /** 开了「写进项目文件夹」时，把蓝图写到 .agentcollab/blueprint.md */
  private async writeBlueprintDoc(): Promise<void> {
    const bp = this.record.state.blueprint;
    if (!this.config.planner?.writeDocs || !bp?.markdown) return;
    try {
      await writeFile(
        pjoin(this.cfg.cwd, DOCS_DIR, 'blueprint.md'),
        `<!-- AgentCollab 项目组「${this.config.name}」的项目蓝图（第 ${bp.version} 版）。在 AgentCollab 里修改；直接改这个文件会被覆盖 -->\n\n${bp.markdown}\n`,
      );
    } catch {
      /* 目录还没建好（第一次任务开始时会建），下次再写 */
    }
  }

  /** 预设流程：担任了角色的成员（智能选择、你指定方式时没分到角色的这次旁听） */
  private presetParticipants(): ParticipantConfig[] {
    const names = this.names();
    return this.cfg.members
      .filter((m) => m.role)
      .map((m) => ({ id: m.id, role: m.role ?? '', agent: m.agent, model: m.model, permission: m.permission, label: names[m.id] }));
  }

  /** 预设流程的任务：你的消息，加上项目说明和组里之前的对话（供参考） */
  private presetTask(msgs: PendingMsg[]): string {
    const ids = new Set(msgs.map((m) => m.msgId));
    // 之前回复里的 JSON（评审结果、计划等）去掉：只是参考，免得 agent 照着错误的格式回答
    const earlier = recentConv(
      this.conv
        .filter((e) => !e.msgId || !ids.has(e.msgId))
        .map((e) => ({ ...e, text: e.text.replace(/```json[\s\S]*?```/gi, '(structured data omitted)') })),
      8,
      6000,
      1500,
    );
    const goal = this.config.goal?.trim();
    return [
      msgs.map(messageForAgents).join('\n\n'),
      goal ? `---\n**Project notes (pinned in the work group):**\n${goal}` : '',
      earlier ? `---\n**Earlier in this work group (for reference):**\n\n${earlier}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private async context(o: {
    taskId: string;
    mode: ModeId | 'group';
    task: string;
    participants: ParticipantConfig[];
    prefix: string;
    shared: boolean;
    signal: AbortSignal;
    options?: Record<string, unknown>;
    /** 任务里的上下文：每一步过预算熔断和安全护栏 */
    job?: Job;
  }): Promise<RunContext> {
    const settings = structuredClone(this.host.settings());
    const drivers = this.host.drivers();
    const env = await this.host.env();
    const ids = Object.keys(drivers);
    const secrets = this.host.secretValues(ids);
    this.secrets = secrets;
    return new RunContext({
      runId: o.taskId,
      config: { task: o.task, mode: o.mode, cwd: this.cfg.cwd, participants: o.participants, options: o.options ?? this.cfg.options },
      settings,
      env,
      agentEnv: this.host.agentEnv(ids),
      ...(this.host.accounts ? { accounts: this.host.accounts } : {}),
      ...(secrets.length ? { redact: (t: string) => redactText(t, secrets) } : {}),
      drivers,
      agentStatus: () => this.host.statuses(),
      emit: (e) => this.emit(e as GroupEventBody),
      signal: o.signal,
      worktreeBase: this.host.worktreeBase(),
      waitAnswer: (askId) => this.waitAnswer(askId, o.signal),
      idPrefix: o.prefix,
      ...(o.shared ? { sessions: this.sessions, groupId: this.id } : o.job?.resumed ? { groupId: this.id } : {}),
      ...(o.job && this.host.policies ? { turnHooks: this.turnHooks(o.job) } : {}),
    });
  }

  // ---------------- 预算熔断、安全护栏 ----------------

  /** 任务里每一步的护栏：开始前过预算、记下改动基线；给 agent 的限制和说明；做完后检查改动 */
  private turnHooks(job: Job): TurnHooks {
    return {
      before: async (ctx, t) => {
        const pol = this.host.policies?.(this.id);
        await this.budgetGate(ctx, job, pol);
        if (job.identity && job.identity !== this.batchIdentity()) throw new Error('任务身份或策略已变化，停止执行');
        if (job.reviewerKey && t.pid === 'independent-review' && this.reviewerIdentity(this.reviewer()) !== job.reviewerKey) throw new Error('审查员身份变化');
        if (t.permission === 'read' || !pol?.guardrail || job.guardBroken) return;
        const g = this.guardFor(job, t.cwd, pol);
        // 没人在这个文件夹里做事：重新记基线（之前你自己改的不算这一步的）
        if (g.active === 0) {
          try {
            await g.begin();
          } catch (e) {
            job.guardBroken = true;
            this.emit({ type: 'note', level: 'warn', text: `安全护栏没法记录改动（${clip(errorMessage(e), 160)}），这个任务里不再检查文件改动；命令限制照常。` });
            return;
          }
        }
        g.active++;
      },
      limits: (t) => {
        const pol = this.host.policies?.(this.id);
        if (!pol?.guardrail && !pol?.projectKind) return undefined;
        const note = guardPromptNote(pol.guardrail, t.cwd, pol.projectKind);
        const guard = pol.guardrail ? agentGuard(pol.guardrail, t.permission) : undefined;
        return { ...(note ? { note } : {}), ...(guard ? { guard } : {}) };
      },
      after: async (ctx, t) => {
        if (t.permission === 'read' || job.guardBroken) return;
        const g = job.guards?.get(t.cwd);
        if (!g || g.active === 0) return;
        g.active--;
        await g.serial(() => this.reviewChanges(ctx, job, g, t));
      },
    };
  }

  /** 预算：到了提醒线说一声；用完了（开了「到了上限就停下来」）先问你停下还是让这个任务做完 */
  private async budgetGate(ctx: RunContext, job: Job, pol: GroupPolicies | undefined): Promise<void> {
    const b = pol?.budget?.();
    if (!b || b.state === 'ok' || job.budgetOverride) return;
    const why = (b.message ?? '').replace(/[。.\s]+$/, '');
    if (b.state === 'warn' || !pol?.pauseOnExceed) {
      if (!job.budgetWarned) {
        job.budgetWarned = true;
        this.emit({ type: 'note', level: 'warn', text: `预算提醒：${why || '快用到上限了'}。` });
      }
      return;
    }
    const ans = await this.askInTask(
      ctx,
      `预算用完了：${why || '已经用到上限'}`,
      [
        { id: 'stop', label: '停下这个任务', primary: true },
        { id: 'continue', label: '让这个任务做完' },
      ],
      { detail: '这个项目组开了预算熔断。选「让这个任务做完」只放行这一个任务，下一个任务开始前还会拦；要调高上限，在项目组顶栏的「治理与规则」（盾牌图标）里改。' },
    );
    if (ans.choice === 'continue') {
      job.budgetOverride = true;
      this.emit({ type: 'note', level: 'info', text: '按你的选择，这个任务超出预算继续做完。' });
      return;
    }
    job.budgetStopped = true;
    this.emit({ type: 'note', level: 'warn', text: '预算用完了，按你的选择停下这个任务。' });
    job.controller.abort();
    throw new CancelledError();
  }

  /** 任务里停下来问你（预算、护栏）：项目组显示「在等你回复」并通知你，回答后接着做 */
  private async askInTask(ctx: RunContext, question: string, options: AskOption[], o: { detail?: string }): Promise<{ choice: string; note?: string }> {
    this.setStatus('waiting');
    this.notice('ask', question);
    try {
      return await ctx.askUser(question, options, o);
    } finally {
      if (this.job && !this.disposed && !this.waiters.size) this.setStatus('running');
    }
  }

  private guardFor(job: Job, cwd: string, pol: GroupPolicies): FileGuard {
    job.guards ??= new Map();
    let g = job.guards.get(cwd);
    if (!g) {
      g = new FileGuard(cwd, () => this.host.policies?.(this.id)?.guardrail, { shadowRoot: pol.shadowRoot, backupRoot: pol.backupRoot });
      job.guards.set(cwd, g);
    }
    return g;
  }

  /** 一步做完：越界的改动已经自动还原，说一声；要你确认的（删文件、严格模式）问你保留还是撤销 */
  private async reviewChanges(ctx: RunContext, job: Job, g: FileGuard, t: TurnInfo & { cancelled: boolean }): Promise<void> {
    let out;
    try {
      out = await g.check(t.name);
    } catch (e) {
      job.guardBroken = true;
      this.emit({ type: 'note', level: 'warn', text: `安全护栏检查改动时出错（${clip(errorMessage(e), 160)}），这个任务里不再检查文件改动。` });
      return;
    }
    if (out.reverted.length) {
      this.emit({
        type: 'note',
        level: 'warn',
        text: `安全护栏：${t.name}这一步有 ${out.reverted.length} 处改动越界，已经还原：\n${changeLines(out.reverted)}${out.backupDir ? `\n\n被撤销的版本备份在 ${out.backupDir}` : ''}`,
        mistake: true,
      });
    }
    if (!out.confirm.length) return;
    if (t.cancelled || job.controller.signal.aborted) {
      // 任务被停止了，没法问你：先留着，告诉你在哪
      await g.resolve(true, t.name);
      this.emit({ type: 'note', level: 'warn', text: `安全护栏：${t.name}停下前改了这些文件，按规定要你确认，但任务已经停止，先保留了：\n${changeLines(out.confirm)}` });
      return;
    }
    const deletes = out.confirm.filter((c) => c.kind === 'deleted');
    const question = deletes.length === out.confirm.length ? `${t.name}删了 ${deletes.length} 个文件，保留这些删除吗？` : `${t.name}这一步改了 ${out.confirm.length} 个文件，保留这些改动吗？`;
    const ans = await this.askInTask(
      ctx,
      question,
      [
        { id: 'keep', label: '保留', primary: true },
        { id: 'undo', label: '撤销这些改动', danger: true },
      ],
      { detail: `安全护栏要求这类改动先经你确认：\n${changeLines(out.confirm, 20)}\n\n撤销会把这些文件还原到这一步之前的样子（被撤销的版本另外备份，不会丢）。` },
    );
    const backup = await g.resolve(ans.choice !== 'undo', t.name);
    if (ans.choice === 'undo') {
      this.emit({ type: 'note', level: 'info', text: `已撤销 ${out.confirm.length} 处改动。${backup ? `被撤销的版本备份在 ${backup}` : ''}` });
    }
  }

  // ---------------- 汇报员 ----------------

  /**
   * 请汇报员汇报。step：有成员做完一步；interval：定时；final：任务结束；manual：你点了「立即汇报」。
   * 自动汇报挨得近的合并成一次（至少隔 30 秒），汇报员正在汇报时先记下来，做完再说。
   */
  requestReport(reason: ReportReason): void {
    const r = this.config.reporter;
    if (!r) {
      if (reason === 'manual') throw new Error('这个项目组没有汇报员，可以在项目组设置里加一个');
      return;
    }
    if (this.disposed) return;
    if (reason === 'manual') this.reportManual = true;
    else if (reason === 'final') this.reportFinal = true;
    else {
      if (reason === 'step' && !r.onStep) return;
      if (this.reportFailures >= REPORT_MAX_FAILURES) return;
      if (reason === 'interval') this.reportTick = true;
      else this.reportDirty = true;
    }
    this.schedulePump(0);
  }

  private schedulePump(ms: number): void {
    if (this.disposed) return;
    if (this.reportTimer) {
      if (ms > 0) return;
      clearTimeout(this.reportTimer);
    }
    this.reportTimer = setTimeout(() => {
      this.reportTimer = undefined;
      this.pumpReporter();
    }, ms);
  }

  private pumpReporter(): void {
    if (this.reportBusy || this.disposed || !this.config.reporter) return;
    let next: { reason: ReportReason; question?: string } | undefined;
    if (this.questions.length) next = { reason: 'manual', question: this.questions.shift() };
    else if (this.reportManual || this.reportFinal) {
      next = { reason: this.reportFinal ? 'final' : 'manual' };
      this.reportManual = this.reportFinal = this.reportDirty = this.reportTick = false;
    } else if (this.reportDirty || this.reportTick) {
      // 有新动态才汇报；定时汇报时有人正在干活也算（长时间的一步，汇报它做到哪了）
      const news = this.activity.length > this.record.state.reported || (this.reportTick && this.turns.size > 0);
      if (!news) {
        this.reportDirty = this.reportTick = false;
        return;
      }
      const wait = this.lastReportAt + REPORT_GAP_MS - Date.now();
      if (wait > 0) {
        this.schedulePump(wait);
        return;
      }
      this.reportDirty = this.reportTick = false;
      next = { reason: 'step' };
    }
    if (!next) return;
    this.reportBusy = true;
    const { reason, question } = next;
    this.reportRun = this.runReport(reason, question).finally(() => {
      this.reportBusy = false;
      if (!this.disposed) this.schedulePump(0);
    });
  }

  private async runReport(reason: ReportReason, question?: string): Promise<void> {
    const r = this.config.reporter;
    if (!r) return;
    const upTo = this.activity.length;
    try {
      const seq = ++this.record.state.reportSeq;
      const ctx = await this.context({
        taskId: `${this.id}-report`,
        mode: 'group',
        task: question ?? '',
        participants: [{ id: REPORTER_PID, role: REPORTER_NAME, agent: r.agent, model: r.model, permission: 'read', label: REPORTER_NAME }],
        prefix: `r${seq}.`,
        shared: true,
        signal: this.reporterController.signal,
        options: { failover: true },
      });
      const fromTask = this.activity.slice(this.taskStart);
      const pr = reporterPrompts(this.promptEnv(), {
        reason,
        question,
        now: this.nowText(),
        since: tailActivity(this.activity.slice(this.record.state.reported)),
        context: tailActivity(fromTask.length ? fromTask : this.activity),
      });
      const title = question ? '回答你的问题' : reason === 'final' ? '任务汇报' : '进展汇报';
      const t = await ctx.ask(ctx.participants[0], pr.delta, { title, permission: 'read', resume: true, fullPrompt: pr.full });
      const finalDone = reason === 'final' && !question && this.finalState === 'done';
      if (t.ok) {
        if (!question) this.record.state.reported = upTo;
        this.lastReportAt = Date.now();
        this.reportFailures = 0;
        // 你问的问题单独标出来（不和定时汇报一起限流）
        this.notice(finalDone ? 'done' : question ? 'answer' : 'report', t.text);
      } else {
        if (finalDone) this.notice('done', '任务完成了（汇报员这次没能写汇报）');
        this.reportFailures++;
        this.emit({
          type: 'note',
          level: 'warn',
          text: `汇报员这次没能${question ? '回答' : '汇报'}：${clip(t.error ?? '未知错误', 200)}${
            this.reportFailures >= REPORT_MAX_FAILURES ? '。已经连续失败几次，先暂停自动汇报；可以点「立即汇报」再试，或者在项目组设置里换一个汇报员' : ''
          }`,
        });
      }
      this.scheduleSave();
    } catch (e) {
      if (e instanceof CancelledError || this.reporterController.signal.aborted) return;
      this.reportFailures++;
      this.emit({ type: 'note', level: 'warn', text: `汇报员出错了：${clip(errorMessage(e), 200)}` });
    }
  }

  // ---------------- 给 CEO 看的 ----------------

  /** CEO 交下来的一条消息现在怎么样了：还在排队、哪个任务在做、做完了（带上结果）、没了 */
  trace(msgId: string): MsgTrace {
    if (this.pending.some((m) => m.msgId === msgId)) return { state: 'queued' };
    let start = -1;
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.type === 'group.task' && e.state === 'start' && e.msgIds?.includes(msgId)) {
        start = i;
        break;
      }
    }
    if (start < 0) return { state: 'gone' };
    const taskId = (this.events[start] as Extract<GroupEvent, { type: 'group.task' }>).taskId;
    const members = new Set(this.config.members.map((m) => m.id));
    let result: string | undefined;
    let reply: string | undefined;
    for (let i = start + 1; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.type === 'result') result = `${e.title}\n\n${e.markdown}`;
      else if (e.type === 'turn.end' && e.ok && e.text.trim() && members.has(e.pid)) reply = e.text;
      else if (e.type === 'group.task' && e.taskId === taskId && e.state !== 'start') {
        const text = result ?? reply;
        return {
          state: 'ended',
          taskId,
          end: e.state,
          ...(e.error ? { error: e.error } : {}),
          ...(e.accepted !== undefined ? { accepted: e.accepted } : {}),
          ...(text ? { result: text } : {}),
        };
      }
    }
    return { state: 'running', taskId };
  }

  /** 给 CEO 看的这个组的情况：设置、成员、现在在做什么、最近的动态 */
  brief(): string {
    const c = this.config;
    const names = this.names();
    const staff = this.staffLines(c);
    const lines = [`Team "${c.name}" — folder: ${c.cwd} — collaboration style: ${styleName(c.style)} (${c.style}) — status: ${this.record.status}`];
    if (c.goal?.trim()) lines.push(`Team notes: ${clip(c.goal, 600)}`);
    lines.push('Members:');
    for (const m of c.members) {
      const lead = m.id === c.coordinator && isLedStyle(c.style) ? ' (lead)' : '';
      lines.push(`- ${names[m.id]}${lead} — ${m.permission}${m.duty?.trim() ? ` — duty: ${clip(m.duty, 120)}` : ''}${staff[m.id] ? ` — ${staff[m.id]}` : ''}`);
    }
    lines.push('', 'Right now:', this.nowText());
    const bp = this.record.state.blueprint?.markdown;
    if (bp?.trim()) lines.push('', 'Project blueprint (excerpt):', clip(bp, 1500));
    const recent = tailActivity(this.activity, 40, 5000);
    if (recent.length) lines.push('', 'Recent activity (oldest first):', ...recent.map((l) => `[${hhmm(l.ts)}] ${l.text}`));
    return lines.join('\n');
  }

  /** 「现在」的情况：谁在做什么、在不在等你 */
  private nowText(): string {
    const names = this.names();
    const out: string[] = [];
    if (this.job) out.push(`${this.job.kind === 'direct' ? 'Members are replying to the user directly' : 'Task in progress'}: ${this.job.title}`);
    else out.push('No task is running right now.');
    const now = Date.now();
    for (const t of this.turns.values()) {
      const who = this.whoName(t.pid, names);
      out.push(`- ${who}: "${t.title}" — working for ${fmtSecs(now - t.startTs)}${t.tools.length ? `; latest actions: ${t.tools.slice(-3).join(' | ')}` : ''}`);
    }
    if (this.record.status === 'waiting') out.push('The group is waiting for the user to reply or decide.');
    if (this.pending.length) out.push(`${this.pending.length} message(s) from the user are queued.`);
    return out.join('\n');
  }

  private startReportInterval(): void {
    this.stopReportInterval();
    const min = this.config.reporter?.everyMin ?? 0;
    if (min > 0) this.reportInterval = setInterval(() => this.requestReport('interval'), min * 60_000);
  }

  private stopReportInterval(): void {
    if (this.reportInterval) clearInterval(this.reportInterval);
    this.reportInterval = undefined;
  }

  // ---------------- 设置、删除、退出 ----------------

  async updateConfig(config: GroupConfig): Promise<void> {
    if (this.running) throw new Error('项目组里有任务在做，等它做完或者先停止，再改设置');
    this.record = { ...this.record, config };
    this.record = { ...this.record, ...this.summaryFields(), updatedAt: Date.now() };
    this.reportFailures = 0;
    this.emit({ type: 'group.config', config, reason: 'updated' });
    await this.save();
    this.host.push({ kind: 'group', summary: this.summary() });
  }

  /** 以前的成员建好员工档案后换上（不算你改了设置，不发事件） */
  async adoptMembers(members: GroupMember[]): Promise<void> {
    if (this.job || this.disposed) return;
    this.record = { ...this.record, config: { ...this.config, members } };
    this.record = { ...this.record, ...this.summaryFields() };
    await this.save();
    this.host.push({ kind: 'group', summary: this.summary() });
  }

  /** 上次关掉时还在做的任务：标记为「已中断」 */
  markInterrupted(): void {
    const open = this.record.state.openTask;
    if (open) {
      const last = this.events.findLast(e => e.type === 'group.task');
      // A terminal event can also reach disk before the corresponding idle meta.
      if (!last || (last.type === 'group.task' && last.taskId === open.taskId && last.state === 'start')) {
        this.emit({ type: 'group.task', taskId: open.taskId, state: 'interrupted', kind: open.kind, title: open.title,
          ...(last?.resumedFrom ? { resumedFrom: last.resumedFrom } : {}), error: 'AgentCollab 在任务进行中被关闭了' });
      }
    }
    delete this.record.state.openTask;
    this.record = { ...this.record, status: 'idle', queued: 0, updatedAt: Date.now() };
    void this.save();
  }

  /** 删除前：停掉一切，之后不再写盘 */
  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.saveTimer);
    clearTimeout(this.reportTimer);
    this.stopReportInterval();
    this.pending = [];
    this.replyWaiter = undefined;
    this.job?.controller.abort();
    this.reporterController.abort();
    await Promise.race([Promise.allSettled([this.job?.done, this.reportRun]), sleep(5000)]);
  }

  /** 退出应用前：停掉正在做的事，记下结果 */
  async shutdown(): Promise<void> {
    this.closing = true;
    // 排队的消息不跨重启保存：在组里说一声，免得以为还会接着处理
    if (this.pending.length) {
      this.emit({ type: 'note', level: 'warn', text: `AgentCollab 关闭时还有 ${this.pending.length} 条消息在排队，没有处理；需要的话再发一次。` });
    }
    this.pending = [];
    this.stopReportInterval();
    clearTimeout(this.reportTimer);
    this.reporterController.abort();
    this.job?.controller.abort();
    await Promise.allSettled([this.job?.done, this.reportRun]);
    this.flush();
    await this.save();
  }
}
