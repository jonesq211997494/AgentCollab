// 把后端的事件流（协作运行的、项目组的、CEO 的）归约成界面可直接渲染的时间线（增量、不可变更新）。
import { formatClock } from '../../shared/accounts';
import { REPORTER_PID } from '../../shared/groups';
import type {
  AgentEvent,
  AgentId,
  AskOption,
  CeoActionType,
  CeoConfig,
  CeoEvent,
  CeoHireInput,
  CeoTrigger,
  CeoTurnState,
  CriterionCheck,
  GroupConfig,
  GroupEvent,
  GroupStyle,
  MessageSource,
  GroupTaskState,
  LessonRef,
  ModeId,
  PermissionLevel,
  RunConfig,
  RunEvent,
  UsageLimit,
  OversightIssue,
  PlanStep,
  RunStatus,
  SuperviseVerdict,
  TaskComplexity,
  TaskSpec,
  TaskStyle,
  ToolKind,
  ToolStatus,
  Usage,
} from '../../shared/types';

/** 协作运行的事件、项目组的事件，或者 CEO 的事件 */
export type AnyEvent = RunEvent | GroupEvent | CeoEvent;

export type TextPart = { kind: 'text' | 'reasoning'; text: string; open: boolean };
export type ToolPart = { kind: 'tool'; id: string; name: string; toolKind: ToolKind; title: string; status: ToolStatus; output?: string };
export type LogPart = { kind: 'log'; level: 'info' | 'warn' | 'error'; text: string };
export type Part = TextPart | ToolPart | LogPart;

export interface TurnView {
  turnId: string;
  pid: string;
  agent: AgentId;
  /** agent 当时的名称（记录里存的；自定义 agent 删掉后也能显示） */
  agentName?: string;
  model?: string;
  title: string;
  prompt: string;
  cwd: string;
  permission: PermissionLevel;
  replacing?: AgentId;
  replacingName?: string;
  /** 用的哪个账号（这个 agent 登录了几个账号时） */
  account?: string;
  /** 失败是因为账号的额度用完了 */
  limit?: UsageLimit;
  startTs: number;
  endTs?: number;
  parts: Part[];
  state: 'running' | 'ok' | 'failed' | 'cancelled';
  text?: string;
  error?: string;
  usage?: Usage;
  durationMs?: number;
  /** 项目组的任务按预设流程跑时（负责人选的、你指定的）：这个成员在流程里担任的角色 */
  presetRole?: { mode: ModeId; role: string };
}

/** 项目组这个任务用的协同方式（负责人选的、你指定的…） */
export interface TaskStyleView {
  taskId: string;
  style: TaskStyle;
  by: 'agent' | 'user' | 'only' | 'fallback';
  reason?: string;
  roles?: Record<string, string>;
  ts: number;
}

export interface AskView {
  askId: string;
  question: string;
  detail?: string;
  options: AskOption[];
  allowNote?: boolean;
  answer?: { choice: string; note?: string };
  ts: number;
}

export interface CheckView {
  checkId: string;
  command: string;
  cwd: string;
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  label?: string;
}

/** 规划师的计划 */
export interface PlanView {
  version: number;
  reason: 'initial' | 'review' | 'user' | 'answers' | 'replan';
  complexity: TaskComplexity;
  summary: string;
  spec?: TaskSpec;
  steps: PlanStep[];
  ts: number;
}

export interface SuperviseView {
  /** review 审查计划；checkpoint 检查进展；peek 某一步做得太久时看一眼 */
  checkKind: 'review' | 'checkpoint' | 'peek';
  verdict: SuperviseVerdict;
  progress?: number;
  summary: string;
  issues: string[];
  guidance?: string;
  criteria?: CriterionCheck[];
  stall?: number;
  ts: number;
}

/** CEO 的提议（招聘、解聘）和你的决定 */
export interface ProposalView {
  proposalId: string;
  action: 'hire' | 'fire';
  text: string;
  reason?: string;
  hire?: CeoHireInput;
  employeeId?: string;
  ts: number;
  /** 你批准或者拒绝了；批准时 ok 是做成了没有 */
  decision?: { approved: boolean; ok?: boolean; error?: string; employeeId?: string; note?: string; ts: number };
}

export interface AcceptanceView {
  round: number;
  passed: boolean;
  final: boolean;
  summary: string;
  criteria: (CriterionCheck & { text: string })[];
  issues: OversightIssue[];
  check?: { command: string; ok: boolean };
  ts: number;
}

export type Item =
  | { kind: 'phase'; key: string; title: string; detail?: string; ts: number }
  | ({ kind: 'plan'; key: string } & PlanView)
  | ({ kind: 'supervise'; key: string } & SuperviseView)
  | ({ kind: 'acceptance'; key: string } & AcceptanceView)
  | { kind: 'blueprint'; key: string; version: number; by: 'planner' | 'user'; markdown: string; ts: number }
  /** 错误记忆：used 提醒了团队哪几条（by：规划师挑的 / 按相关程度挑的）；recorded 监工新记的（lessons）和又犯了的（repeated） */
  | {
      kind: 'lessons';
      key: string;
      mode: 'used' | 'recorded';
      /** 提醒的那几条是谁挑的（mode 为 used） */
      by?: 'planner' | 'auto';
      /** 谁记的（mode 为 recorded）：监工，或者没配监工时的记录员 */
      recordedBy?: 'supervisor' | 'recorder';
      lessons: LessonRef[];
      repeated: LessonRef[];
      pending?: boolean;
      ts: number;
    }
  | { kind: 'turn'; key: string; turnId: string }
  | { kind: 'note'; key: string; level: 'info' | 'success' | 'warn' | 'error'; text: string; ts: number }
  | { kind: 'ask'; key: string; askId: string }
  | ({ kind: 'check'; key: string } & CheckView)
  | { kind: 'result'; key: string; title: string; markdown: string }
  | { kind: 'status'; key: string; status: RunStatus; error?: string; ts: number }
  // ---- 项目组 ----
  /** 你在组里说的话；from：CEO 代你交代的任务、定时巡检到点交下来的；rules：随消息交给 agent 的目录规则（只显示名字） */
  | {
      kind: 'message';
      key: string;
      msgId: string;
      text: string;
      mentions: string[];
      style?: GroupStyle;
      from?: MessageSource;
      rules?: string[];
      cwd?: string;
      ts: number;
    }
  | ({ kind: 'style'; key: string } & TaskStyleView)
  /** 员工总结了这次学到的 */
  | {
      kind: 'growth';
      key: string;
      pid: string;
      employeeId: string;
      name: string;
      notes: { id: string; text: string; skill?: string }[];
      skills: { name: string; xp: number; before: number }[];
      helped: string[];
      ts: number;
    }
  | {
      kind: 'task';
      key: string;
      taskId: string;
      state: GroupTaskState;
      taskKind: 'task' | 'direct';
      title: string;
      style?: GroupStyle;
      error?: string;
      accepted?: boolean;
      ts: number;
    }
  | {
      kind: 'decision';
      key: string;
      taskId: string;
      step: number;
      action: 'assign' | 'ask' | 'finish';
      say?: string;
      assignments?: { pid: string; instruction: string }[];
      parallel?: boolean;
      question?: string;
      ts: number;
    }
  /** 项目组的设置：建立、修改（joined / left：这次拉进来、移出去的成员；styleFrom：协同方式从什么改过来） */
  | { kind: 'config'; key: string; reason: 'created' | 'updated'; config: GroupConfig; joined?: string[]; left?: string[]; styleFrom?: GroupStyle; ts: number }
  // ---- CEO ----
  /** 你对 CEO 说的话 */
  | { kind: 'ceoMessage'; key: string; msgId: string; text: string; ts: number }
  /** CEO 对你说的话 */
  | { kind: 'ceoReply'; key: string; text: string; ts: number }
  /** CEO 做了的事（招聘、组建项目组、安排任务……），做成了或者没做成 */
  | {
      kind: 'ceoAction';
      key: string;
      action: CeoActionType;
      ok: boolean;
      text: string;
      error?: string;
      employeeId?: string;
      groupId?: string;
      detail?: string;
      ts: number;
    }
  /** 等你批准的提议（内容和你的决定在 RunView.proposals 里） */
  | { kind: 'ceoProposal'; key: string; proposalId: string }
  /** CEO 交给项目组的任务结束了，或者组里在等你回复 */
  | {
      kind: 'ceoTeam';
      key: string;
      groupId: string;
      group: string;
      taskId?: string;
      title: string;
      state: 'done' | 'failed' | 'cancelled' | 'interrupted' | 'waiting';
      text?: string;
      accepted?: boolean;
      ts: number;
    }
  /** CEO 开始、结束处理一件事 */
  | { kind: 'ceoTurn'; key: string; turnKey: string; state: CeoTurnState; trigger: CeoTrigger; title: string; error?: string; ts: number }
  /** 任命了 CEO、改了它的设置 */
  | { kind: 'ceoConfig'; key: string; reason: 'created' | 'updated'; config: CeoConfig; ts: number };

export interface ParticipantStats {
  turns: number;
  input: number;
  output: number;
  cost: number;
  activeAgent?: AgentId;
  running: number;
}

export interface RunView {
  id: string;
  loaded: boolean;
  lastSeq: number;
  /** 历史事件加载完成前收到的实时事件 */
  pending: AnyEvent[];
  config?: RunConfig;
  status?: RunStatus;
  error?: string;
  startTs?: number;
  endTs?: number;
  items: Item[];
  turns: Record<string, TurnView>;
  asks: Record<string, AskView>;
  stats: Record<string, ParticipantStats>;
  totals: { input: number; output: number; cost: number; turns: number };
  /** 这次运行里出现过的 agent 名称（来自 turn.start） */
  agentNames: Record<AgentId, string>;
  /** 项目组：最新的设置 */
  groupConfig?: GroupConfig;
  /** 项目组：正在做的任务 */
  openTask?: { taskId: string; title: string; kind: 'task' | 'direct'; startTs: number };
  /** 项目组：当前（或最近一个）交给全组的任务用的协同方式 */
  taskStyle?: TaskStyleView;
  /** 项目组：汇报员的各次汇报（回合编号，先后顺序） */
  reports: string[];
  /** 当前（或最近一个）任务的计划：规划师最新的一版 */
  plan?: PlanView;
  /** 各条验收标准的状态（监工最近的判断） */
  criteria: Record<string, CriterionCheck>;
  /** 监工最近一次检查进展 */
  lastCheck?: SuperviseView;
  /** 最近一次验收 */
  acceptance?: AcceptanceView;
  /** 项目组：项目蓝图最新的一版（事件里的） */
  blueprint?: { markdown: string; version: number; by: 'planner' | 'user'; ts: number };
  /** CEO：提议（招聘、解聘）和你的决定 */
  proposals: Record<string, ProposalView>;
  /** CEO：最新的设置 */
  ceoConfig?: CeoConfig;
  /** CEO：正在处理的事 */
  ceoTurn?: { turnKey: string; title: string; trigger: CeoTrigger; startTs: number };
}

export const FINAL_STATUSES: RunStatus[] = ['done', 'failed', 'cancelled', 'interrupted'];

export function emptyView(id: string): RunView {
  return {
    id,
    loaded: false,
    lastSeq: 0,
    pending: [],
    items: [],
    turns: {},
    asks: {},
    stats: {},
    totals: { input: 0, output: 0, cost: 0, turns: 0 },
    agentNames: {},
    reports: [],
    criteria: {},
    proposals: {},
  };
}

function applyAgentEvent(t: TurnView, ev: AgentEvent): TurnView {
  switch (ev.type) {
    case 'text':
    case 'reasoning': {
      if (!ev.text) return t;
      const parts = t.parts.slice();
      const last = parts[parts.length - 1];
      if (ev.delta && last && last.kind === ev.type && last.open) parts[parts.length - 1] = { ...last, text: last.text + ev.text };
      else parts.push({ kind: ev.type, text: ev.text, open: Boolean(ev.delta) });
      return { ...t, parts };
    }
    case 'tool': {
      const parts = t.parts.slice();
      let idx = -1;
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        if (p.kind === 'tool' && p.id === ev.id) {
          idx = i;
          break;
        }
      }
      const prev = idx >= 0 ? (parts[idx] as ToolPart) : undefined;
      const next: ToolPart = {
        kind: 'tool',
        id: ev.id,
        name: ev.name || prev?.name || '',
        toolKind: ev.kind,
        title: ev.title || prev?.title || ev.name,
        status: ev.status,
        output: ev.output ?? prev?.output,
      };
      if (idx >= 0) parts[idx] = next;
      else parts.push(next);
      return { ...t, parts };
    }
    case 'usage':
      return { ...t, usage: { ...t.usage, ...ev.usage } };
    case 'session':
      return ev.model ? { ...t, model: ev.model } : t;
    case 'log':
      if (ev.level === 'info') return t;
      return { ...t, parts: [...t.parts, { kind: 'log', level: ev.level, text: ev.text }] };
    default:
      return t;
  }
}

/** 按 seq 增量应用事件；已应用过的事件会被忽略 */
export function applyEvents(view: RunView, events: AnyEvent[]): RunView {
  const fresh = events.filter((e) => e.seq > view.lastSeq).sort((a, b) => a.seq - b.seq);
  if (!fresh.length) return view;

  let items = view.items;
  let itemsCopied = false;
  const pushItem = (it: Item) => {
    if (!itemsCopied) {
      items = items.slice();
      itemsCopied = true;
    }
    items.push(it);
  };
  const turns = { ...view.turns };
  const asks = { ...view.asks };
  const stats = { ...view.stats };
  const totals = { ...view.totals };
  const agentNames = { ...(view.agentNames ?? {}) };
  let reports = view.reports ?? [];
  let criteria = view.criteria ?? {};
  const proposals = { ...(view.proposals ?? {}) };
  let { config, status, error, startTs, endTs, lastSeq, groupConfig, openTask, taskStyle, plan, lastCheck, acceptance, blueprint, ceoConfig, ceoTurn } = view;
  const stat = (pid: string): ParticipantStats => (stats[pid] = { ...(stats[pid] ?? { turns: 0, input: 0, output: 0, cost: 0, running: 0 }) });

  for (const e of fresh) {
    if (e.seq <= lastSeq) continue;
    lastSeq = e.seq;
    const key = `e${e.seq}`;
    switch (e.type) {
      case 'run.start':
        config = e.config;
        startTs = e.ts;
        break;
      case 'run.status':
        status = e.status;
        error = e.error;
        if (FINAL_STATUSES.includes(e.status)) {
          endTs = e.ts;
          pushItem({ kind: 'status', key, status: e.status, error: e.error, ts: e.ts });
        }
        break;
      case 'phase':
        pushItem({ kind: 'phase', key, title: e.title, detail: e.detail, ts: e.ts });
        break;
      case 'turn.start': {
        if (e.agentName) agentNames[e.agent] = e.agentName;
        // 按预设流程跑的任务：记下这个成员在流程里的角色（时间线上显示）
        const presetRole =
          openTask && taskStyle && taskStyle.taskId === openTask.taskId && taskStyle.style !== 'auto' && taskStyle.roles?.[e.pid]
            ? { mode: taskStyle.style, role: taskStyle.roles[e.pid] }
            : undefined;
        turns[e.turnId] = {
          turnId: e.turnId,
          pid: e.pid,
          agent: e.agent,
          agentName: e.agentName,
          model: e.model,
          title: e.title,
          prompt: e.prompt,
          cwd: e.cwd,
          permission: e.permission,
          replacing: e.replacing,
          replacingName: e.replacing ? agentNames[e.replacing] : undefined,
          ...(e.account ? { account: e.account } : {}),
          startTs: e.ts,
          parts: [],
          state: 'running',
          ...(presetRole ? { presetRole } : {}),
        };
        const s = stat(e.pid);
        s.activeAgent = e.agent;
        s.running += 1;
        if (e.pid === REPORTER_PID) reports = [...reports, e.turnId];
        pushItem({ kind: 'turn', key, turnId: e.turnId });
        break;
      }
      case 'turn.event': {
        const t = turns[e.turnId];
        if (t) turns[e.turnId] = applyAgentEvent(t, e.event);
        break;
      }
      case 'turn.end': {
        const t = turns[e.turnId];
        if (t) {
          const usage = e.usage ?? t.usage;
          turns[e.turnId] = {
            ...t,
            state: e.cancelled ? 'cancelled' : e.ok ? 'ok' : 'failed',
            text: e.text,
            error: e.error,
            usage,
            durationMs: e.durationMs,
            endTs: e.ts,
            ...(e.limit ? { limit: e.limit } : {}),
            parts: t.parts.map((p) => (p.kind === 'tool' && p.status === 'running' ? { ...p, status: e.ok ? 'done' : 'failed' } : p)),
          };
          const s = stat(e.pid);
          s.running = Math.max(0, s.running - 1);
          s.turns += 1;
          s.input += usage?.inputTokens ?? 0;
          s.output += usage?.outputTokens ?? 0;
          s.cost += usage?.costUsd ?? 0;
          totals.turns += 1;
          totals.input += usage?.inputTokens ?? 0;
          totals.output += usage?.outputTokens ?? 0;
          totals.cost += usage?.costUsd ?? 0;
        }
        break;
      }
      case 'note':
        pushItem({ kind: 'note', key, level: e.level, text: e.text, ts: e.ts });
        break;
      case 'ask':
        asks[e.askId] = { askId: e.askId, question: e.question, detail: e.detail, options: e.options, allowNote: e.allowNote, ts: e.ts };
        pushItem({ kind: 'ask', key, askId: e.askId });
        break;
      case 'answer': {
        const a = asks[e.askId];
        if (a) asks[e.askId] = { ...a, answer: { choice: e.choice, note: e.note } };
        break;
      }
      case 'check':
        pushItem({
          kind: 'check',
          key,
          checkId: e.checkId,
          command: e.command,
          cwd: e.cwd,
          ok: e.ok,
          exitCode: e.exitCode,
          output: e.output,
          durationMs: e.durationMs,
          label: e.label,
        });
        break;
      case 'result':
        pushItem({ kind: 'result', key, title: e.title, markdown: e.markdown });
        break;
      // ---- 规划师和监工 ----
      case 'plan': {
        plan = { version: e.version, reason: e.reason, complexity: e.complexity, summary: e.summary, spec: e.spec, steps: e.steps, ts: e.ts };
        // 新的验收标准：编号和内容都没变的保留之前的判断
        const keep: Record<string, CriterionCheck> = {};
        for (const c of e.spec?.criteria ?? []) if (criteria[c.id]) keep[c.id] = criteria[c.id];
        criteria = keep;
        pushItem({ kind: 'plan', key, ...plan });
        break;
      }
      case 'supervise': {
        lastCheck = { checkKind: e.kind, verdict: e.verdict, progress: e.progress, summary: e.summary, issues: e.issues, guidance: e.guidance, criteria: e.criteria, stall: e.stall, ts: e.ts };
        if (e.criteria?.length) {
          criteria = { ...criteria };
          for (const c of e.criteria) criteria[c.id] = c;
        }
        pushItem({ kind: 'supervise', key, ...lastCheck });
        break;
      }
      case 'acceptance': {
        acceptance = { round: e.round, passed: e.passed, final: e.final, summary: e.summary, criteria: e.criteria, issues: e.issues, check: e.check, ts: e.ts };
        criteria = { ...criteria };
        for (const c of e.criteria) if (c.status !== 'unknown') criteria[c.id] = { id: c.id, status: c.status, note: c.note };
        pushItem({ kind: 'acceptance', key, ...acceptance });
        break;
      }
      // ---- 错误记忆 ----
      case 'lessons.used':
        pushItem({ kind: 'lessons', key, mode: 'used', by: e.by, lessons: e.lessons, repeated: [], ts: e.ts });
        break;
      case 'lessons.recorded':
        pushItem({ kind: 'lessons', key, mode: 'recorded', recordedBy: e.by ?? 'supervisor', lessons: e.added, repeated: e.repeated, pending: e.pending, ts: e.ts });
        break;
      case 'group.blueprint':
        blueprint = { markdown: e.markdown, version: e.version, by: e.by, ts: e.ts };
        pushItem({ kind: 'blueprint', key, version: e.version, by: e.by, markdown: e.markdown, ts: e.ts });
        break;
      // ---- 项目组 ----
      case 'group.config': {
        const prev = groupConfig;
        const change: { joined?: string[]; left?: string[]; styleFrom?: GroupStyle } = {};
        if (prev && e.reason === 'updated') {
          const who = (m: GroupConfig['members'][number]) => m.employeeId ?? m.id;
          const before = new Set(prev.members.map(who));
          const after = new Set(e.config.members.map(who));
          const joined = e.config.members.filter((m) => !before.has(who(m))).map((m) => m.label || m.agent);
          const left = prev.members.filter((m) => !after.has(who(m))).map((m) => m.label || m.agent);
          if (joined.length) change.joined = joined;
          if (left.length) change.left = left;
          if (prev.style !== e.config.style) change.styleFrom = prev.style;
        }
        groupConfig = e.config;
        pushItem({ kind: 'config', key, reason: e.reason, config: e.config, ...change, ts: e.ts });
        break;
      }
      case 'group.message':
        pushItem({
          kind: 'message',
          key,
          msgId: e.msgId,
          text: e.text,
          mentions: e.mentions,
          ...(e.style ? { style: e.style } : {}),
          ...(e.from ? { from: e.from } : {}),
          ...(e.rules?.length ? { rules: e.rules } : {}),
          ...(e.cwd ? { cwd: e.cwd } : {}),
          ts: e.ts,
        });
        break;
      case 'group.task':
        if (e.state === 'start') {
          openTask = { taskId: e.taskId, title: e.title, kind: e.kind, startTs: e.ts };
          // 交给全组的新任务：计划、验收、协同方式从头来（直接对话不动它们）
          if (e.kind === 'task') {
            plan = lastCheck = acceptance = taskStyle = undefined;
            criteria = {};
          }
        } else {
          openTask = undefined;
          // 任务结束了还标着进行中的回合（应用被关掉时）算中断；汇报员另走一条线，只有「已中断」时才一起收掉
          for (const [id, t] of Object.entries(turns)) {
            if (t.state !== 'running' || (t.pid === REPORTER_PID && e.state !== 'interrupted')) continue;
            turns[id] = { ...t, state: 'cancelled', endTs: e.ts };
            const s = stat(t.pid);
            s.running = Math.max(0, s.running - 1);
          }
        }
        pushItem({ kind: 'task', key, taskId: e.taskId, state: e.state, taskKind: e.kind, title: e.title, style: e.style, error: e.error, accepted: e.accepted, ts: e.ts });
        break;
      case 'group.style':
        taskStyle = { taskId: e.taskId, style: e.style, by: e.by, reason: e.reason, roles: e.roles, ts: e.ts };
        pushItem({ kind: 'style', key, ...taskStyle });
        break;
      case 'staff.growth':
        pushItem({ kind: 'growth', key, pid: e.pid, employeeId: e.employeeId, name: e.name, notes: e.notes, skills: e.skills, helped: e.helped, ts: e.ts });
        break;
      case 'group.decision':
        pushItem({
          kind: 'decision',
          key,
          taskId: e.taskId,
          step: e.step,
          action: e.action,
          say: e.say,
          assignments: e.assignments,
          parallel: e.parallel,
          question: e.question,
          ts: e.ts,
        });
        break;
      // ---- CEO ----
      case 'ceo.config':
        ceoConfig = e.config;
        pushItem({ kind: 'ceoConfig', key, reason: e.reason, config: e.config, ts: e.ts });
        break;
      case 'ceo.message':
        pushItem({ kind: 'ceoMessage', key, msgId: e.msgId, text: e.text, ts: e.ts });
        break;
      case 'ceo.turn':
        if (e.state === 'start') ceoTurn = { turnKey: e.turnKey, title: e.title, trigger: e.trigger, startTs: e.ts };
        else {
          ceoTurn = undefined;
          // 这件事结束了还标着进行中的回合（应用被关掉时）算中断
          for (const [id, t] of Object.entries(turns)) {
            if (t.state !== 'running') continue;
            turns[id] = { ...t, state: 'cancelled', endTs: e.ts };
            const s = stat(t.pid);
            s.running = Math.max(0, s.running - 1);
          }
        }
        pushItem({ kind: 'ceoTurn', key, turnKey: e.turnKey, state: e.state, trigger: e.trigger, title: e.title, ...(e.error ? { error: e.error } : {}), ts: e.ts });
        break;
      case 'ceo.reply':
        pushItem({ kind: 'ceoReply', key, text: e.text, ts: e.ts });
        break;
      case 'ceo.action':
        pushItem({
          kind: 'ceoAction',
          key,
          action: e.action,
          ok: e.ok,
          text: e.text,
          ...(e.error ? { error: e.error } : {}),
          ...(e.employeeId ? { employeeId: e.employeeId } : {}),
          ...(e.groupId ? { groupId: e.groupId } : {}),
          ...(e.detail ? { detail: e.detail } : {}),
          ts: e.ts,
        });
        break;
      case 'ceo.proposal':
        proposals[e.proposalId] = {
          proposalId: e.proposalId,
          action: e.action,
          text: e.text,
          ...(e.reason ? { reason: e.reason } : {}),
          ...(e.hire ? { hire: e.hire } : {}),
          ...(e.employeeId ? { employeeId: e.employeeId } : {}),
          ts: e.ts,
        };
        pushItem({ kind: 'ceoProposal', key, proposalId: e.proposalId });
        break;
      case 'ceo.decision': {
        const p = proposals[e.proposalId];
        if (p) {
          proposals[e.proposalId] = {
            ...p,
            decision: {
              approved: e.approved,
              ...(e.ok !== undefined ? { ok: e.ok } : {}),
              ...(e.error ? { error: e.error } : {}),
              ...(e.employeeId ? { employeeId: e.employeeId } : {}),
              ...(e.note ? { note: e.note } : {}),
              ts: e.ts,
            },
          };
        }
        break;
      }
      case 'ceo.team':
        pushItem({
          kind: 'ceoTeam',
          key,
          groupId: e.groupId,
          group: e.group,
          ...(e.taskId ? { taskId: e.taskId } : {}),
          title: e.title,
          state: e.state,
          ...(e.text ? { text: e.text } : {}),
          ...(e.accepted !== undefined ? { accepted: e.accepted } : {}),
          ts: e.ts,
        });
        break;
    }
  }

  // 运行结束后，仍标记为进行中的回合视为已中断
  if (status && FINAL_STATUSES.includes(status)) {
    for (const [id, t] of Object.entries(turns)) {
      if (t.state === 'running') turns[id] = { ...t, state: 'cancelled', endTs: endTs ?? t.startTs };
    }
    for (const pid of Object.keys(stats)) if (stats[pid].running) stats[pid] = { ...stats[pid], running: 0 };
  }

  return {
    ...view,
    config,
    status,
    error,
    startTs,
    endTs,
    lastSeq,
    items,
    turns,
    asks,
    stats,
    totals,
    agentNames,
    groupConfig,
    openTask,
    taskStyle,
    reports,
    plan,
    criteria,
    lastCheck,
    acceptance,
    blueprint,
    proposals,
    ceoConfig,
    ceoTurn,
  };
}

/** 额度用完了的那一步怎么说：哪个账号、预计几点恢复、（会话窗口里）自动换成了哪个账号 */
export function limitMessage(turn: Pick<TurnView, 'account' | 'limit' | 'error'>): string {
  const l = turn.limit;
  if (!l) return turn.error ?? '';
  const who = turn.account ? `「${turn.account}」` : '账号';
  const when = l.resetsAt ? `（预计 ${formatClock(l.resetsAt)} 恢复）` : '';
  const moved = l.switchedTo ? `，自动换成「${l.switchedTo}」重发了这条消息` : '';
  return `${who}的额度用完了${when}${moved}：${turn.error || l.text}`;
}
