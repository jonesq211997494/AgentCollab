// CEO：替你管理整个公司（所有员工和项目组）、直接和你对接的那个人。
// 你只跟 CEO 说要做什么；它决定交给哪个项目组、谁来做，人手不够就招人（按设置直接招，或者先问你）、调人进组，
// 解聘一定先问你；交给项目组的任务做完了，它向你汇报。
// CEO 自己只读、不改文件：它的 agent 在数据目录下一个空文件夹里思考，事情都通过 CeoOps（由 AppService 提供）去做。
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse as parsePath, resolve } from 'node:path';
import { CEO_ACTION_LABEL, CEO_LIMITS, CEO_MAX_STEPS, CEO_PID } from '../../shared/ceo';
import { MAX_GROUP_MEMBERS, firstLine, isGroupStyle } from '../../shared/groups';
import { skillLevel } from '../../shared/staff';
import type {
  AgentId,
  AgentStatus,
  CeoConfig,
  CeoEvent,
  CeoEventBody,
  CeoHireInput,
  CeoNoticeLevel,
  CeoStatus,
  CeoSummary,
  CeoTrigger,
  CeoTurnState,
  Employee,
  EmployeePatch,
  GroupStyle,
  PushMessage,
  Settings,
} from '../../shared/types';
import type { AgentDriver } from '../agents/types';
import { RunContext, type AccountHooks } from '../engine/context';
import { mergeDelta } from '../engine/events';
import { clip, type ConvEntry } from '../group/prompts';
import type { MsgTrace } from '../group/runtime';
import { redactDeep, redactText } from '../secrets';
import { emptyCeoState, type CeoDelegation, type CeoProposalRecord, type CeoRecord, type CeoStore } from '../store';
import { CancelledError, errorMessage, newId } from '../util';
import { parseCeoDecision, withoutJson, type CeoAction, type CeoDecision } from './parse';
import { ceoPrompts, employeeCode, teamCode, type CeoPromptEnv, type CeoSnapshot, type CeoTeamView } from './prompts';

export { parseCeoDecision } from './parse';
export type { CeoSnapshot, CeoTeamView } from './prompts';

/** CEO 的记录只有一条，编号固定 */
export const CEO_RECORD_ID = 'office';

/** 连续处理几次项目组交回的结果（中间你没说话）后先停下来，免得项目组一直失败、CEO 一直重派 */
const AUTO_PASS_LIMIT = 8;

/** CEO 组建项目组 */
export interface CeoTeamInput {
  name: string;
  cwd: string;
  goal?: string;
  memberIds: string[];
  leadId?: string;
  style: GroupStyle;
}

/** CEO 做事要用的（由 AppService 提供；出错时抛出给 CEO 看的说明） */
export interface CeoOps {
  hire(input: CeoHireInput): Promise<Employee>;
  /** 只改资料（岗位、主攻、介绍、技能） */
  updateEmployee(id: string, patch: Pick<EmployeePatch, 'title' | 'focus' | 'intro' | 'skills'>): Promise<Employee>;
  /** 解聘：先从他所在的（空闲的）项目组里移出来；返回移出的项目组 */
  fire(id: string): Promise<{ teams: string[] }>;
  createTeam(input: CeoTeamInput): Promise<{ id: string; name: string; cwd: string }>;
  /** 返回调进去的人的名字（已经在组里的不算） */
  addToTeam(groupId: string, employeeIds: string[]): Promise<string[]>;
  removeFromTeam(groupId: string, employeeId: string): Promise<void>;
  /** 把任务交给项目组：返回消息编号和它现在的情况（组里空着就已经开工了） */
  assign(groupId: string, task: string, style: GroupStyle | undefined, from: { kind: 'ceo'; name: string }): Promise<{ msgId: string; trace: MsgTrace }>;
  /** 交下去的几条消息现在怎么样了；项目组已经不在了返回空 */
  trace(groupId: string, msgIds: string[]): Promise<Map<string, MsgTrace> | undefined>;
  /** 给 CEO 看的项目组情况 */
  teamBrief(groupId: string): Promise<string>;
}

/** CEO 需要的服务（由 AppService 提供） */
export interface CeoHost {
  settings(): Settings;
  drivers(): Record<AgentId, AgentDriver>;
  agentEnv(ids: AgentId[]): (agent: AgentId) => Record<string, string>;
  accounts?: AccountHooks;
  secretValues(ids: AgentId[]): string[];
  statuses(): AgentStatus[];
  env(): Promise<NodeJS.ProcessEnv>;
  push(msg: PushMessage): void;
  store: CeoStore;
  /** 这些 agent 现在能不能用；不能用时抛出说明。返回检测时显示还没登录的那些 */
  checkAgents(ids: AgentId[]): Promise<AgentId[]>;
  nameOf(id: AgentId): string;
  worktreeBase(): string;
  /** 现在的员工（按入职先后） */
  staff(): Employee[];
  /** 现在的项目组（按建立先后） */
  teams(): Promise<CeoTeamView[]>;
  /** 公司现在的样子（给 CEO 看） */
  snapshot(): Promise<CeoSnapshot>;
  ops: CeoOps;
  flushMs: number;
}

/** CEO 对话里的一条；trigger：要 CEO 处理的事（你的话、项目组交回的结果、你对提议的决定） */
type CeoConv = ConvEntry & { trigger?: CeoTrigger };

/** 做一件事的结果：做成了（给你看的一句话），或者变成了等你批准的提议 */
interface ActOutcome {
  text: string;
  employeeId?: string;
  groupId?: string;
  detail?: string;
  proposed?: boolean;
}

interface Pass {
  turnKey: string;
  controller: AbortController;
  done: Promise<void>;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const expandHome = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p);

/** 存在的文件夹的完整路径；不存在、不是文件夹时为空 */
async function existingDir(raw: string): Promise<string | undefined> {
  const t = raw.trim();
  if (!t) return undefined;
  const p = resolve(expandHome(t));
  try {
    return (await stat(p)).isDirectory() ? p : undefined;
  } catch {
    return undefined;
  }
}

/** 路径后面紧跟着的中文（「在/home/me/app里建组」）：一个字一个字去掉，直到找到存在的文件夹 */
async function resolveMention(raw: string): Promise<string | undefined> {
  let s = raw;
  for (let i = 0; i < 24 && s.length > 1; i++) {
    const p = await existingDir(s);
    if (p) return p;
    if (!/[\u3400-\u9fff\uf900-\ufaff]$/.test(s)) return undefined;
    s = s.slice(0, -1);
  }
  return undefined;
}

/** 根目录和你的主目录太大了，不能自动当成项目文件夹 */
function tooBroad(p: string): boolean {
  return p === parsePath(p).root || p === resolve(homedir());
}

/**
 * 你说的话里提到的文件夹路径（/开头、~/开头、C:\ 这样的）。网址里的不算（前面紧挨着字母、数字的不算）
 */
export function mentionedFolders(texts: string[]): string[] {
  const out: string[] = [];
  const re = /(?:~|[A-Za-z]:)?[\\/][^\s"'`，。；、！？（）()【】「」『』《》<>|*?]*/g;
  for (const t of texts) {
    for (const m of t.matchAll(re)) {
      const at = m.index ?? 0;
      const before = at > 0 ? t[at - 1] : '';
      if (before && /[A-Za-z0-9_.\-:/\\~]/.test(before)) continue;
      const raw = m[0].replace(/[.,:;!?。，、：；]+$/, '');
      if (raw.startsWith('//') || raw.startsWith('\\\\') || raw.length < 2) continue;
      if (!out.includes(raw)) out.push(raw);
    }
  }
  return out.slice(-40);
}

const TEAM_STATE_WORD: Record<'done' | 'failed' | 'cancelled' | 'interrupted' | 'waiting', string> = {
  done: 'is DONE',
  failed: 'FAILED',
  cancelled: 'was stopped by the user',
  interrupted: 'was interrupted (the app was closed)',
  waiting: 'is waiting for the user to reply in the team',
};

import { CeoBoard, progress, type BoardCommand, type BoardItem } from '../../shared/ceoBoard';

export class CeoRuntime {
  private board = new CeoBoard();
  private currentItems: BoardItem[] = [];
  record: CeoRecord;
  readonly events: CeoEvent[] = [];
  /** CEO 的对话记录（给 CEO 看的） */
  readonly conv: CeoConv[] = [];
  /** CEO 的 CLI 会话（接着上次的对话） */
  readonly sessions: Map<string, string>;
  private seq = 0;
  private buffer: CeoEventBody[] = [];
  private timer?: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;
  private secrets: string[] = [];
  /** 读出来的记录里开始了、没有结束的回合 */
  private readonly dangling = new Map<string, string>();
  private readonly waiters = new Map<string, (a: { choice: string; note?: string }) => void>();
  /** 提议的说明（编号 → 说明；对话记录里写你的决定时用） */
  private readonly proposalText = new Map<string, string>();
  /** 最后一件要 CEO 处理的事在对话里的位置 */
  private lastTrigger = -1;
  /** 正在处理的这一步看到了第几条（排队的事从这之后算） */
  private sentUpTo = 0;
  /** 连续处理项目组结果的次数（你说话、做决定时清零） */
  private autoPasses = 0;
  private pass?: Pass;
  private closing = false;
  private disposed = false;
  /** 已经提醒过「似乎还没登录」的 agent */
  private readonly warned = new Set<AgentId>();

  constructor(
    private readonly host: CeoHost,
    record: CeoRecord,
    events: CeoEvent[] = [],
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
    this.sentUpTo = record.state.seen;
  }

  /** 从磁盘读出来（还没任命过就是空的）；上次关掉时正在处理的事标记为「已中断」 */
  static async load(host: CeoHost): Promise<CeoRuntime> {
    const now = Date.now();
    const saved = await host.store.readMeta(CEO_RECORD_ID);
    const record: CeoRecord = saved ?? { id: CEO_RECORD_ID, createdAt: now, updatedAt: now, state: emptyCeoState() };
    record.state = { ...emptyCeoState(), ...(record.state ?? {}) };
    const rt = new CeoRuntime(host, record, saved ? await host.store.readEvents(CEO_RECORD_ID) : []);
    for (const [turnId, pid] of rt.dangling) {
      rt.emit({ type: 'turn.end', turnId, pid, ok: false, text: '', error: 'AgentCollab 被关闭了，这一步没有做完', durationMs: 0, cancelled: true });
    }
    rt.dangling.clear();
    // 结果已经记进对话、但应用关掉前没来得及存下来的：不再算没做完（免得重复汇报）
    const ended = new Set(rt.events.flatMap((e) => (e.type === 'ceo.team' && e.state !== 'waiting' && e.msgId ? [e.msgId] : [])));
    const decided = new Set(rt.events.flatMap((e) => (e.type === 'ceo.decision' ? [e.proposalId] : [])));
    record.state.delegations = record.state.delegations.filter((d) => !ended.has(d.msgId));
    record.state.proposals = record.state.proposals.filter((p) => !decided.has(p.proposalId));
    const open = record.state.openTurn;
    if (open) {
      rt.emit({ type: 'ceo.turn', turnKey: open.turnKey, state: 'interrupted', trigger: open.trigger, title: open.title, error: 'AgentCollab 在 CEO 处理事情时被关闭了' });
      delete record.state.openTurn;
      void rt.save();
    }
    rt.currentItems = [...rt.board.items.values()].filter(item => item.request);
    rt.finishItems('上次安排已中断，请先核对项目组进展');
    return rt;
  }

  get config(): CeoConfig | undefined {
    return this.record.config;
  }

  /** CEO 正在想、在安排 */
  get running(): boolean {
    return Boolean(this.pass);
  }

  usesAgent(id: AgentId): boolean {
    return this.record.config?.agent === id;
  }

  get status(): CeoStatus {
    if (this.pass) return 'running';
    return this.record.state.proposals.length ? 'waiting' : 'idle';
  }

  summary(): CeoSummary {
    const r = this.record;
    return {
      ...(r.config ? { config: { ...r.config } } : {}),
      status: this.status,
      queued: this.queuedCount(),
      pending: r.state.proposals.length,
      delegated: r.state.delegations.length,
      board: [...this.board.items.values()].map(item => structuredClone(item)),
      tasks: r.state.delegations.map((d) => ({ groupId: d.groupId, group: d.group, title: d.title, started: Boolean(d.taskId), ts: d.ts })),
      updatedAt: r.updatedAt,
      ...(r.preview ? { preview: r.preview } : {}),
    };
  }

  /** 等 CEO 处理的事（处理上一件事时你又说的话、项目组交回来的结果） */
  private queuedCount(): number {
    const from = Math.max(this.record.state.seen, this.pass ? this.sentUpTo : 0);
    let n = 0;
    for (let i = from; i < this.conv.length; i++) if (this.conv[i].trigger) n++;
    return n;
  }

  // ---------------- 保存与推送 ----------------

  save(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    // 还没任命过 CEO：不建目录
    if (this.disposed || (!this.record.config && !this.events.length)) return Promise.resolve();
    this.record.state.sessions = Object.fromEntries(this.sessions);
    return this.host.store.saveMeta(this.record);
  }

  private scheduleSave(): void {
    if (this.saveTimer || this.disposed) return;
    this.saveTimer = setTimeout(() => void this.save(), 400);
  }

  private touch(patch: Partial<Pick<CeoRecord, 'preview'>> = {}): void {
    if (this.disposed) return;
    this.record = { ...this.record, ...patch, updatedAt: Date.now() };
    this.host.push({ kind: 'ceo', summary: this.summary() });
    this.scheduleSave();
  }

  private preview(text: string): void {
    this.touch({ preview: clip(text.replace(/\s+/g, ' '), 120) });
  }

  private notice(level: CeoNoticeLevel, body: string): void {
    if (this.disposed) return;
    const n = this.record.config?.name ?? 'CEO';
    const title = { reply: `${n} 回复了你`, ask: `${n} 在等你决定`, done: `${n}：项目组完成了任务`, failed: `${n}：有件事没办成` }[level];
    this.host.push({ kind: 'ceoNotice', title, body: clip(body.replace(/\s+/g, ' '), 200), level });
  }

  emit(body: CeoEventBody): void {
    if (this.disposed) return;
    if (body.type === 'turn.event') {
      const merged = mergeDelta(this.buffer[this.buffer.length - 1], body);
      if (merged) this.buffer[this.buffer.length - 1] = merged;
      else this.buffer.push(body);
      this.timer ??= setTimeout(() => this.flush(), this.host.flushMs);
      return;
    }
    this.buffer.push(body);
    this.flush();
    if (body.type === 'ask') this.notice('ask', body.question);
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.buffer.length || this.disposed) return;
    const ts = Date.now();
    const events = this.buffer.splice(0).map((b) => ({ ...redactDeep(b, this.secrets), seq: ++this.seq, ts }) as CeoEvent);
    this.events.push(...events);
    void this.host.store.appendEvents(CEO_RECORD_ID, events);
    this.host.push({ kind: 'ceoEvents', events });
    for (const e of events) this.observe(e, true);
  }

  private addConv(e: CeoConv): void {
    this.conv.push(e);
    if (e.trigger) this.lastTrigger = this.conv.length - 1;
  }

  /** 把事件记进 CEO 的对话记录（重放历史时 live 为 false：不更新预览） */
  private observe(e: CeoEvent, live: boolean): void {
    this.board.observe(e);
    const name = this.record.config?.name ?? 'CEO';
    switch (e.type) {
      case 'ceo.config':
        if (e.reason === 'updated') {
          const c = e.config;
          this.addConv({
            who: 'system',
            name: 'Settings',
            text: `The user updated your settings: you are called ${c.name}; hiring: ${c.hire === 'ask' ? 'ask the user first' : 'hire directly when needed'}; headcount limit ${c.maxStaff}; ${c.report ? 'report' : 'do not report'} team results to the user.${c.guidance ? ` Guidance: ${clip(c.guidance, 1500)}` : ' No special guidance.'}`,
            ts: e.ts,
          });
        }
        break;
      case 'ceo.message':
        this.addConv({ who: 'user', name: 'User', text: e.text, ts: e.ts, msgId: e.msgId, trigger: 'message' });
        if (live) this.preview(`你：${e.text}`);
        break;
      case 'ceo.reply':
        this.addConv({ who: 'ceo', name: `${name} (you)`, text: e.text, ts: e.ts });
        if (live) this.preview(`${name}：${e.text}`);
        break;
      case 'ceo.action': {
        const what = `${CEO_ACTION_LABEL[e.action]} (${e.action}) ${e.ok ? 'done' : 'FAILED'}: ${e.text}${e.error ? ` — reason: ${e.error}` : ''}`;
        this.addConv({ who: 'system', name: 'Action result', text: e.detail ? `${what}\n${e.detail}` : what, ts: e.ts, ...(e.ok ? {} : { failed: true }) });
        if (live && e.ok && e.action !== 'look') this.preview(`${name}：${e.text}`);
        break;
      }
      case 'ceo.proposal':
        this.proposalText.set(e.proposalId, e.text);
        this.addConv({ who: 'system', name: 'Proposal', text: `Proposed, waiting for the user's approval: ${e.text}${e.reason ? ` (reason: ${e.reason})` : ''}`, ts: e.ts });
        if (live) this.preview(`等你批准：${e.text}`);
        break;
      case 'ceo.decision': {
        const what = this.proposalText.get(e.proposalId) ?? 'your proposal';
        const result = e.approved ? (e.ok === false ? ` — but it could not be carried out: ${e.error ?? 'unknown error'}` : ' — it has been carried out.') : '';
        this.addConv({
          who: 'system',
          name: 'Decision',
          text: `The user ${e.approved ? 'APPROVED' : 'REJECTED'}: ${what}${e.note ? ` (user's note: ${e.note})` : ''}${result}`,
          ts: e.ts,
          trigger: 'decision',
        });
        if (live) this.preview(`你${e.approved ? '批准' : '拒绝'}了：${what}`);
        break;
      }
      case 'ceo.team': {
        const acc = e.accepted === undefined ? '' : e.accepted ? ' (accepted by the supervisor)' : ' (NOT accepted by the supervisor)';
        const report = (e.state === 'done' || e.state === 'failed') && this.record.config?.report !== false;
        this.addConv({
          who: 'team',
          name: `Team "${e.group}"`,
          text: `Task "${e.title}" ${TEAM_STATE_WORD[e.state]}${acc}.${e.text ? `\n${clip(e.text, 4000)}` : ''}`,
          ts: e.ts,
          ...(report ? { trigger: 'team' as const } : {}),
        });
        if (live) {
          const word = { done: '做完了', failed: '没做成', cancelled: '被停止了', interrupted: '被中断了', waiting: '在等你回复' }[e.state];
          this.preview(`「${e.group}」${word}：${e.title}`);
        }
        break;
      }
      case 'note':
        if (e.level === 'warn' || e.level === 'error') this.addConv({ who: 'system', name: 'Note', text: e.text, ts: e.ts });
        break;
      case 'turn.end':
        if (live && !e.ok && !e.cancelled) this.preview(`${name}：这一步失败了`);
        break;
    }
  }

  // ---------------- 你和 CEO ----------------

  /** 任命 CEO，或者改它的设置 */
  async setup(config: CeoConfig): Promise<void> {
    const created = !this.record.config;
    const cur = this.record.config;
    if (!created && JSON.stringify(config) === JSON.stringify(cur)) return;
    if (this.pass && cur && (cur.agent !== config.agent || (cur.model ?? '') !== (config.model ?? ''))) {
      throw new Error('CEO 正在处理事情：等它处理完（或者先停止）再换 agent 或模型');
    }
    this.record = { ...this.record, config, updatedAt: Date.now() };
    this.emit({ type: 'ceo.config', config, reason: created ? 'created' : 'updated' });
    await this.save();
    this.host.push({ kind: 'ceo', summary: this.summary() });
  }

  /** 你对 CEO 说话：CEO 空着就马上处理；正在处理别的事时排队，处理完接着看。返回这条消息的编号 */
  updateBoard(command: BoardCommand): void {
    if (!this.record.config || this.closing || this.disposed) throw new Error('CEO 暂不可用');
    const clean = (text: string) => {
      const value = text.trim();
      if (!value || value.length > 1000) throw new Error('每条事项请输入 1 至 1000 字');
      return value;
    };
    let items: BoardItem[];
    let mode: 'draft' | 'plan' | 'run' = 'draft';
    if (command.op === 'add') {
      mode = command.mode;
      const lines = command.text.split(/\r?\n/).filter(line => line.trim());
      if (!lines.length || lines.length > 20 || command.text.length > 12000 || !['draft', 'plan', 'run'].includes(mode)) throw new Error('一次提交 1 至 20 条，合计最多 12000 字');
      items = lines.map(line => ({ id: newId('item'), title: clean(line), tasks: [], updated: Date.now() }));
    } else {
      const original = this.board.items.get(command.id);
      if (!original) throw new Error('事项不存在');
      const item = structuredClone(original);
      const { active, status } = progress(item);
      if (active && command.op !== 'pin') throw new Error('事项正在处理');
      switch (command.op) {
        case 'archive': item.archived = true; break;
        case 'restore': item.archived = false; break;
        case 'pin': item.pinned = !item.pinned; break;
        case 'accept':
          if (status !== '待验收') throw new Error('子任务尚未全部完成');
          item.accepted = true;
          break;
        case 'edit': case 'run': case 'plan':
          if (item.archived || item.tasks.length) throw new Error('不能重复提交已分派事项');
          if (command.op === 'edit') { item.title = clean(command.text); delete item.note; }
          else mode = command.op;
          break;
        default: throw new Error('无效操作');
      }
      items = [item];
    }
    if (mode !== 'draft' && (this.pass || this.queuedCount())) throw new Error('CEO 正在处理其他消息，请先存为待办');
    this.emit({ type: 'ceo.board', items });
    if (mode !== 'draft') {
      const instruction = mode === 'plan' ? '仅提供分工计划，等待我确认，不执行任何动作。' : '请按事项拆分任务并分派。每个 assign 必须带对应的 itemId，不要重复派单。';
      this.send(`${instruction}\n${items.map(item => `[itemId=${item.id}] ${item.title}`).join('\n')}`, items.map(item => item.id), mode === 'plan');
    }
    this.touch();
  }

  private finishItems(note: string): void {
    if (!this.currentItems.length) return;
    const items = this.currentItems.map(entry => {
      const item = structuredClone(this.board.items.get(entry.id)!);
      delete item.request;
      delete item.planning;
      item.note = note || '尚未派单，请查看 CEO 对话';
      return item;
    });
    this.currentItems = [];
    this.emit({ type: 'ceo.board', items });
  }

  send(text: string, boardIds?: string[], planOnly?: boolean): string {
    if (this.disposed) throw new Error('CEO 已经下班了');
    if (!this.record.config) throw new Error('还没有任命 CEO');
    const t = String(text ?? '').trim();
    if (!t) throw new Error('消息是空的');
    if (t.length > CEO_LIMITS.message) throw new Error(`消息太长了（最多 ${CEO_LIMITS.message} 个字）`);
    const msgId = newId('msg');
    this.emit({ type: 'ceo.message', msgId, text: t, ...(boardIds ? { boardIds, planOnly } : {}) });
    this.autoPasses = 0;
    this.kick();
    return msgId;
  }

  /**
   * 你说的一条话 CEO 处理到哪了（定时巡检交给 CEO 时用）：还在排队、正在处理、处理完了（带上 CEO 这次的回复）、没了。
   * 排着队、CEO 却空着（上一件事失败或被停止后不会自己接着来）时，让它接着处理
   */
  traceMessage(msgId: string):
    | { state: 'queued' }
    | { state: 'running' }
    | { state: 'ended'; end: CeoTurnState; reply?: string; error?: string }
    | { state: 'gone' } {
    if (this.disposed) return { state: 'gone' };
    const at = this.events.findIndex((e) => e.type === 'ceo.message' && e.msgId === msgId);
    if (at < 0) return { state: 'gone' };
    let start = -1;
    for (let i = at + 1; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.type === 'ceo.turn' && e.state === 'start') {
        start = i;
        break;
      }
    }
    if (start < 0) {
      if (!this.pass) this.kick();
      return { state: 'queued' };
    }
    const key = (this.events[start] as Extract<CeoEvent, { type: 'ceo.turn' }>).turnKey;
    const replies: string[] = [];
    for (let i = start + 1; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.type === 'ceo.reply') replies.push(e.text);
      else if (e.type === 'ceo.turn' && e.turnKey === key && e.state !== 'start') {
        return { state: 'ended', end: e.state, ...(replies.length ? { reply: replies.join('\n\n') } : {}), ...(e.error ? { error: e.error } : {}) };
      }
    }
    return { state: 'running' };
  }

  /** 停下 CEO 手上的事（排队的事留着，下次你说话时一起看） */
  cancel(): void {
    const pass = this.pass;
    if (!pass || pass.controller.signal.aborted) return;
    this.emit({ type: 'note', level: 'info', text: '正在停止 CEO 手上的事…' });
    pass.controller.abort();
  }

  /** 回答 CEO 处理事情时问你的问题（比如账号额度用完了怎么办） */
  answer(askId: string, choice: string, note?: string): void {
    const w = this.waiters.get(askId);
    if (!w) throw new Error(this.pass ? '这个问题已经回答过了' : 'CEO 手上的事已经结束了');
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

  /** 批准或者拒绝 CEO 的提议（招聘、解聘）；批准了马上办。之后 CEO 接着处理 */
  async decide(proposalId: string, approve: boolean, note?: string): Promise<void> {
    const list = this.record.state.proposals;
    const i = list.findIndex((p) => p.proposalId === proposalId);
    if (i < 0) throw new Error('这个提议已经处理过了');
    const p = list[i];
    list.splice(i, 1);
    let ok: boolean | undefined;
    let error: string | undefined;
    let employeeId = p.employeeId;
    if (approve) {
      try {
        if (p.action === 'hire' && p.hire) {
          const cfg = this.record.config;
          const n = this.host.staff().length;
          if (cfg && n >= cfg.maxStaff) throw new Error(`公司已经有 ${n} 名员工，到了人数上限 ${cfg.maxStaff}（可以在 CEO 设置里调高）`);
          employeeId = (await this.host.ops.hire(p.hire)).id;
        } else if (p.action === 'fire' && p.employeeId) {
          await this.host.ops.fire(p.employeeId);
        }
        ok = true;
      } catch (e) {
        ok = false;
        error = clip(errorMessage(e), 300);
      }
    }
    const n = typeof note === 'string' ? note.trim().slice(0, 2000) || undefined : undefined;
    this.emit({
      type: 'ceo.decision',
      proposalId,
      approved: approve,
      ...(ok !== undefined ? { ok } : {}),
      ...(error ? { error } : {}),
      ...(employeeId ? { employeeId } : {}),
      ...(n ? { note: n } : {}),
    });
    this.autoPasses = 0;
    void this.save();
    this.kick();
  }

  // ---------------- CEO 处理事情 ----------------

  /** 有没看过的事就开始处理（已经在处理时，处理完会接着看） */
  private kick(): void {
    if (this.pass || this.closing || this.disposed || !this.record.config) {
      this.touch();
      return;
    }
    const seen = this.record.state.seen;
    if (this.lastTrigger < seen) {
      this.touch();
      return;
    }
    const kinds = new Set<CeoTrigger>();
    let latestUser = '';
    let latestTeam = '';
    for (let i = seen; i < this.conv.length; i++) {
      const e = this.conv[i];
      if (!e.trigger) continue;
      kinds.add(e.trigger);
      if (e.trigger === 'message') latestUser = e.text;
      if (e.trigger === 'team') latestTeam = e.name.replace(/^Team "(.*)"$/, '$1');
    }
    const trigger: CeoTrigger = kinds.has('message') ? 'message' : kinds.has('team') ? 'team' : 'decision';
    // 项目组交回的结果接连不断（中间你没说话）：先停下来，免得失败了又派、派了又失败
    if (trigger === 'team') {
      if (this.autoPasses >= AUTO_PASS_LIMIT) {
        this.touch();
        return;
      }
      this.autoPasses++;
      if (this.autoPasses === AUTO_PASS_LIMIT) {
        this.emit({ type: 'note', level: 'info', text: `CEO 已经连续处理了 ${AUTO_PASS_LIMIT} 次项目组交回的结果，这次处理完先停下来；之后的结果等你说话时一起看。` });
      }
    }
    const title =
      trigger === 'message' ? firstLine(latestUser, 60) || '你的消息' : trigger === 'team' ? `「${latestTeam || '项目组'}」交回了结果` : '你对提议的决定';
    const turnKey = `p${++this.record.state.turnSeq}`;
    const pass: Pass = { turnKey, controller: new AbortController(), done: Promise.resolve() };
    this.pass = pass;
    pass.done = this.runPass(pass, trigger, title);
  }

  private async runPass(pass: Pass, trigger: CeoTrigger, title: string): Promise<void> {
    this.currentItems = [...this.board.items.values()].filter(item => item.request);
    this.record.state.openTurn = { turnKey: pass.turnKey, title, trigger };
    this.emit({ type: 'ceo.turn', turnKey: pass.turnKey, state: 'start', trigger, title });
    this.touch();
    let state: CeoTurnState = 'done';
    let error: string | undefined;
    try {
      await this.think(pass, trigger, title);
    } catch (e) {
      if (e instanceof CancelledError || pass.controller.signal.aborted) state = this.closing ? 'interrupted' : 'cancelled';
      else {
        state = 'failed';
        error = redactText(errorMessage(e), this.secrets);
      }
    }
    if (this.pass !== pass) return;
    if (this.currentItems.length) {
      const reply = this.events.at(-1);
      this.finishItems(error || (reply?.type === 'ceo.reply' ? reply.text.slice(0, 1800) : '请查看 CEO 对话，核对派单情况'));
    }
    delete this.record.state.openTurn;
    this.emit({
      type: 'ceo.turn',
      turnKey: pass.turnKey,
      state,
      trigger,
      title,
      ...(error ? { error: clip(error, 600) } : {}),
      ...(state === 'interrupted' ? { error: 'AgentCollab 在 CEO 处理事情时被关闭了' } : {}),
    });
    if (state === 'failed') this.notice('failed', error ?? title);
    this.pass = undefined;
    this.sentUpTo = this.record.state.seen;
    void this.save();
    // 处理的时候又来了新的事：接着处理（失败、被停止时不自动接着来，等你下次说话）
    if (state === 'done') this.kick();
    else this.touch();
  }

  private async context(pass: Pass, cfg: CeoConfig): Promise<RunContext> {
    const settings = structuredClone(this.host.settings());
    const drivers = this.host.drivers();
    const env = await this.host.env();
    const ids = Object.keys(drivers);
    const secrets = this.host.secretValues(ids);
    this.secrets = secrets;
    const cwd = join(this.host.store.dir, CEO_RECORD_ID, 'workspace');
    await mkdir(cwd, { recursive: true });
    return new RunContext({
      runId: `ceo-${pass.turnKey}`,
      config: {
        task: '',
        mode: 'group',
        cwd,
        participants: [{ id: CEO_PID, role: 'CEO', agent: cfg.agent, ...(cfg.model ? { model: cfg.model } : {}), permission: 'read', label: cfg.name }],
        options: { failover: true },
      },
      settings,
      env,
      agentEnv: this.host.agentEnv(ids),
      ...(this.host.accounts ? { accounts: this.host.accounts } : {}),
      ...(secrets.length ? { redact: (t: string) => redactText(t, secrets) } : {}),
      drivers,
      agentStatus: () => this.host.statuses(),
      emit: (e) => this.emit(e as CeoEventBody),
      signal: pass.controller.signal,
      worktreeBase: this.host.worktreeBase(),
      waitAnswer: (askId) => this.waitAnswer(askId, pass.controller.signal),
      idPrefix: `${pass.turnKey}.`,
      sessions: this.sessions,
    });
  }

  /** CEO 想一步、做一步：查看了资料、有事没办成时接着想（最多几步），最后给你回复 */
  private async think(pass: Pass, trigger: CeoTrigger, title: string): Promise<void> {
    const signal = pass.controller.signal;
    const cfg = this.record.config;
    if (!cfg) throw new Error('还没有任命 CEO');
    const notLoggedIn = await this.host.checkAgents([cfg.agent]);
    for (const a of notLoggedIn) {
      if (this.warned.has(a)) continue;
      this.warned.add(a);
      this.emit({
        type: 'note',
        level: 'info',
        text: `${this.host.nameOf(a)} 似乎还没有登录（可以在「设置 → Agent 管理」它的卡片上点「登录与 API」），CEO 这一步可能失败；失败时会自动换其他 agent 接手。`,
      });
    }
    const ctx = await this.context(pass, cfg);
    const me = ctx.participants[0];
    let reply = '';
    const done: string[] = [];
    for (let step = 1; step <= CEO_MAX_STEPS; step++) {
      ctx.throwIfCancelled();
      const last = step === CEO_MAX_STEPS;
      const now = this.record.config ?? cfg;
      const snap = await this.host.snapshot();
      const pr = ceoPrompts(await this.promptEnv(now, snap), { trigger, step, last }, this.record.state.seen);
      this.sentUpTo = pr.upTo;
      const { turn, data } = await ctx.askJson<CeoDecision>(me, pr.delta, {
        title: step === 1 ? title : `${title}（第 ${step} 步）`,
        resume: true,
        fullPrompt: pr.full,
        permission: 'read',
        parse: parseCeoDecision,
      });
      if (!turn.ok) throw new Error(turn.error || 'CEO 这一步失败了');
      this.record.state.seen = pr.upTo;
      this.scheduleSave();
      let d = data;
      if (!d) {
        const prose = withoutJson(turn.text).trim();
        if (!prose) throw new Error('CEO 的回复不符合格式，也没有说什么');
        d = { reply: prose, actions: [], skipped: [] };
        this.emit({ type: 'note', level: 'warn', text: 'CEO 这次没有按格式写要做的事，只把它说的话转给你。' });
      }
      if (last && d.actions.some((a) => a.type === 'look')) {
        d.actions = d.actions.filter((a) => a.type !== 'look');
        d.skipped.push('"look" is not allowed in the last step');
      }
      if (d.skipped.length) {
        this.emit({ type: 'note', level: 'warn', text: `CEO 有 ${d.skipped.length} 件事没写清楚，没有做：${d.skipped.join('；')}` });
      }
      if (this.currentItems.some(item => item.planning)) {
        reply = d.reply || '没有返回计划，请重新规划';
        break;
      }
      const r = await this.execute(d.actions, snap, signal);
      done.push(...r.done);
      if (d.reply.trim()) reply = d.reply.trim();
      if (last || !(r.looked || r.failed || d.skipped.length)) break;
    }
    if (!reply && done.length) reply = `已经办了：\n${done.map((t) => `- ${t}`).join('\n')}`;
    if (reply) {
      this.emit({ type: 'ceo.reply', text: reply });
      this.notice('reply', reply);
    } else {
      this.emit({ type: 'note', level: 'info', text: 'CEO 这次没有要对你说的。' });
    }
  }

  private async promptEnv(config: CeoConfig, snap: CeoSnapshot): Promise<CeoPromptEnv> {
    return {
      config,
      snap,
      conv: this.conv,
      delegations: this.record.state.delegations,
      proposals: this.record.state.proposals,
      folders: await this.allowedFolders(snap.teams),
    };
  }

  /** CEO 可以拿来组建项目组的文件夹：已有项目组的，加上你在对话里提到过的（得存在；根目录、主目录不算） */
  private async allowedFolders(teams: CeoTeamView[]): Promise<string[]> {
    const out: string[] = [];
    for (const t of teams) if (!out.includes(t.cwd)) out.push(t.cwd);
    const said = this.conv.filter((e) => e.who === 'user').map((e) => e.text);
    for (const raw of mentionedFolders(said)) {
      const p = await resolveMention(raw);
      if (p && !tooBroad(p) && !out.includes(p)) out.push(p);
    }
    return out;
  }

  /** 按顺序做 CEO 决定的事；没做成的记下原因（下一步告诉它） */
  private async execute(actions: CeoAction[], snap: CeoSnapshot, signal: AbortSignal): Promise<{ looked: boolean; failed: number; done: string[] }> {
    let looked = false;
    let failed = 0;
    const done: string[] = [];
    for (const a of actions) {
      if (signal.aborted) throw new CancelledError();
      try {
        const r = await this.act(a, snap);
        if (r.proposed) continue;
        this.emit({
          type: 'ceo.action',
          action: a.type,
          ok: true,
          text: r.text,
          ...(r.employeeId ? { employeeId: r.employeeId } : {}),
          ...(r.groupId ? { groupId: r.groupId } : {}),
          ...(r.detail ? { detail: r.detail } : {}),
        });
        if (a.type === 'look') looked = true;
        else done.push(r.text);
      } catch (e) {
        if (e instanceof CancelledError) throw e;
        failed++;
        this.emit({ type: 'ceo.action', action: a.type, ok: false, text: describe(a), error: clip(errorMessage(e), 400) });
      }
    }
    return { looked, failed, done };
  }

  /** 员工：E3 这样的编号（按 CEO 这一步看到的名单），或者名字 */
  private findEmployee(ref: string, snap: CeoSnapshot): Employee {
    const r = ref.trim().replace(/^["'「『“]+|["'」』”]+$/g, '');
    const live = this.host.staff();
    const m = /^E(\d+)(?![\w-])/i.exec(r);
    if (m) {
      const e = snap.employees[Number(m[1]) - 1];
      const cur = e && live.find((x) => x.id === e.id);
      if (cur) return cur;
      throw new Error(`没有编号是 E${m[1]} 的员工`);
    }
    const e = live.find((x) => same(x.name, r)) ?? live.find((x) => x.id === r);
    if (e) return e;
    throw new Error(`公司里没有「${r}」这个员工`);
  }

  /** 项目组：T2 这样的编号（按 CEO 这一步看到的名单），或者名字 */
  private async findTeam(ref: string, snap: CeoSnapshot): Promise<CeoTeamView> {
    const r = ref.trim().replace(/^["'「『“]+|["'」』”]+$/g, '');
    const live = await this.host.teams();
    const m = /^T(\d+)(?![\w-])/i.exec(r);
    if (m) {
      const t = snap.teams[Number(m[1]) - 1];
      const cur = t && live.find((x) => x.id === t.id);
      if (cur) return cur;
      throw new Error(`没有编号是 T${m[1]} 的项目组`);
    }
    const t = live.find((x) => same(x.name, r)) ?? live.find((x) => x.id === r);
    if (t) return t;
    throw new Error(`没有叫「${r}」的项目组`);
  }

  /** 招人用的 agent：CEO 写的编号或名称；没写就用 CEO 自己的 */
  private pickAgent(want: string | undefined, snap: CeoSnapshot, fallback: AgentId): AgentId {
    if (!want) return fallback;
    const a = snap.agents.find((x) => same(x.id, want)) ?? snap.agents.find((x) => same(x.name, want));
    if (a) return a.id;
    throw new Error(`没有「${want}」这个 agent（能用的：${snap.agents.map((x) => x.id).join('、') || '还没有添加任何 agent'}）`);
  }

  private propose(p: Omit<CeoProposalRecord, 'proposalId' | 'ts'>): ActOutcome {
    const rec: CeoProposalRecord = { ...p, proposalId: newId('prop'), ts: Date.now() };
    this.record.state.proposals.push(rec);
    this.emit({
      type: 'ceo.proposal',
      proposalId: rec.proposalId,
      action: rec.action,
      text: rec.text,
      ...(rec.reason ? { reason: rec.reason } : {}),
      ...(rec.hire ? { hire: rec.hire } : {}),
      ...(rec.employeeId ? { employeeId: rec.employeeId } : {}),
    });
    this.notice('ask', `${rec.text}${rec.reason ? `：${rec.reason}` : ''}`);
    this.touch();
    return { text: rec.text, proposed: true };
  }

  private async act(a: CeoAction, snap: CeoSnapshot): Promise<ActOutcome> {
    const cfg = this.record.config!;
    switch (a.type) {
      case 'hire': {
        const name = a.name.trim();
        if (same(name, cfg.name)) throw new Error(`「${name}」是 CEO 自己的称呼，给新员工换个名字`);
        const live = this.host.staff();
        if (live.some((e) => same(e.name, name))) throw new Error(`已经有一个叫「${name}」的员工了`);
        const waiting = this.record.state.proposals.filter((p) => p.action === 'hire');
        if (waiting.some((p) => same(p.hire?.name ?? '', name))) throw new Error(`招聘「${name}」已经在等你批准了`);
        if (live.length + waiting.length >= cfg.maxStaff) {
          throw new Error(`公司已经有 ${live.length} 名员工${waiting.length ? `（另有 ${waiting.length} 个招聘在等你批准）` : ''}，到了人数上限 ${cfg.maxStaff}`);
        }
        const agent = this.pickAgent(a.agent, snap, cfg.agent);
        const input: CeoHireInput = {
          name,
          agent,
          ...(a.model ? { model: a.model } : {}),
          ...(a.title ? { title: a.title } : {}),
          ...(a.focus ? { focus: a.focus } : {}),
          ...(a.intro ? { intro: a.intro } : {}),
          ...(a.skills.length ? { skills: a.skills } : {}),
        };
        const who = `「${name}」${a.title ? `（${a.title}）` : ''}`;
        if (cfg.hire === 'ask') return this.propose({ action: 'hire', text: `招聘${who}，用 ${this.host.nameOf(agent)}`, ...(a.reason ? { reason: a.reason } : {}), hire: input });
        const e = await this.host.ops.hire(input);
        return { text: `招聘了${who}，用 ${this.host.nameOf(e.agent)}`, employeeId: e.id };
      }
      case 'create_team': {
        const name = a.name.trim();
        if (name.length > 60) throw new Error('项目组的名字最多 60 个字');
        const live = await this.host.teams();
        if (live.some((t) => same(t.name, name))) throw new Error(`已经有一个叫「${name}」的项目组了`);
        const folder = await existingDir(a.folder);
        if (!folder) throw new Error(`文件夹不存在：${a.folder}`);
        const allowed = await this.allowedFolders(live);
        if (!allowed.includes(folder)) {
          throw new Error(`「${folder}」不是你给过的文件夹，也不是已有项目组的文件夹。CEO 只能用这些文件夹组建项目组——请让你的老板在对话里告诉你要用的文件夹`);
        }
        const people: Employee[] = [];
        for (const ref of a.members) {
          const e = this.findEmployee(ref, snap);
          if (!people.some((x) => x.id === e.id)) people.push(e);
        }
        const lead = a.lead ? this.findEmployee(a.lead, snap) : undefined;
        if (lead && !people.some((x) => x.id === lead.id)) people.unshift(lead);
        if (!people.length) throw new Error('项目组里至少要有 1 个成员');
        if (people.length > MAX_GROUP_MEMBERS) throw new Error(`项目组里最多 ${MAX_GROUP_MEMBERS} 个成员`);
        const style: GroupStyle = a.style === 'auto' ? 'auto' : 'smart';
        const t = await this.host.ops.createTeam({ name, cwd: folder, ...(a.goal ? { goal: a.goal } : {}), memberIds: people.map((e) => e.id), ...(lead ? { leadId: lead.id } : {}), style });
        return { text: `组建了项目组「${t.name}」：${people.map((e) => e.name).join('、')}${lead ? `，${lead.name}负责` : ''}（${t.cwd}）`, groupId: t.id };
      }
      case 'add_to_team': {
        const team = await this.findTeam(a.team, snap);
        const people = a.members.map((r) => this.findEmployee(r, snap));
        const added = await this.host.ops.addToTeam(team.id, people.map((e) => e.id));
        if (!added.length) return { text: `${people.map((e) => e.name).join('、')}已经在「${team.name}」里了`, groupId: team.id };
        return { text: `把 ${added.join('、')} 调进了「${team.name}」`, groupId: team.id };
      }
      case 'remove_from_team': {
        const team = await this.findTeam(a.team, snap);
        const e = this.findEmployee(a.member, snap);
        await this.host.ops.removeFromTeam(team.id, e.id);
        return { text: `把 ${e.name} 调出了「${team.name}」`, groupId: team.id, employeeId: e.id };
      }
      case 'assign': {
        const item = a.itemId ? this.currentItems.find(entry => entry.id === a.itemId) : this.currentItems.length === 1 ? this.currentItems[0] : undefined;
        if (!item && (a.itemId || this.currentItems.length)) throw new Error('assign 需要本轮事项的正确 itemId');
        const team = await this.findTeam(a.team, snap);
        const style = a.style && isGroupStyle(a.style) ? a.style : undefined;
        const { msgId, trace } = await this.host.ops.assign(team.id, a.task, style, { kind: 'ceo', name: cfg.name });
        const d: CeoDelegation = { groupId: team.id, group: team.name, msgId, title: firstLine(a.task, 60), ts: Date.now(), ...(trace.state === 'running' ? { taskId: trace.taskId } : {}) };
        this.record.state.delegations.push(d);
        if (item) this.emit({ type: 'ceo.link', id: item.id, task: { msgId, groupId: team.id, group: team.name, title: d.title, state: d.taskId ? '执行中' : '排队中' } });
        this.touch();
        return { text: `把任务交给了「${team.name}」：${d.title}${trace.state === 'queued' ? '（组里正在做别的，排在后面）' : ''}`, groupId: team.id };
      }
      case 'update_employee': {
        const e = this.findEmployee(a.employee, snap);
        const patch: Pick<EmployeePatch, 'title' | 'focus' | 'intro' | 'skills'> = {};
        const changed: string[] = [];
        if (a.title !== undefined) {
          patch.title = a.title;
          changed.push(a.title ? `岗位改成「${a.title}」` : '去掉了岗位');
        }
        if (a.focus !== undefined) {
          patch.focus = a.focus;
          changed.push(a.focus ? `主攻改成「${a.focus}」` : '去掉了主攻方向');
        }
        if (a.intro !== undefined) {
          patch.intro = a.intro;
          changed.push('改了介绍');
        }
        if (a.skills?.length) {
          // 只加不删：员工练出来的技能（经验值）不能被 CEO 一句话抹掉
          const have = e.skills.map((s) => s.name);
          const add = a.skills.filter((s) => !have.some((h) => same(h, s)));
          if (add.length) {
            patch.skills = [...have, ...add];
            changed.push(`加了技能 ${add.join('、')}`);
          }
        }
        if (!changed.length) return { text: `${e.name}的资料不用改`, employeeId: e.id };
        await this.host.ops.updateEmployee(e.id, patch);
        return { text: `调整了 ${e.name}：${changed.join('，')}`, employeeId: e.id };
      }
      case 'fire': {
        const e = this.findEmployee(a.employee, snap);
        if (this.record.state.proposals.some((p) => p.action === 'fire' && p.employeeId === e.id)) throw new Error(`解聘「${e.name}」已经在等你批准了`);
        const where = snap.teams.filter((t) => t.members.some((m) => m.employeeId === e.id)).map((t) => `「${t.name}」`);
        return this.propose({
          action: 'fire',
          text: `解聘「${e.name}」${e.title ? `（${e.title}）` : ''}${where.length ? `，会先把他移出 ${where.join('、')}` : ''}`,
          ...(a.reason ? { reason: a.reason } : {}),
          employeeId: e.id,
        });
      }
      case 'look': {
        if (a.team) {
          const team = await this.findTeam(a.team, snap);
          const detail = await this.host.ops.teamBrief(team.id);
          return { text: `查看了「${team.name}」的情况`, groupId: team.id, detail: clip(detail, 6000) };
        }
        const e = this.findEmployee(a.employee ?? '', snap);
        return { text: `查看了 ${e.name} 的资料`, employeeId: e.id, detail: this.employeeBrief(e, snap) };
      }
    }
  }

  /** 给 CEO 看的员工资料 */
  private employeeBrief(e: Employee, snap: CeoSnapshot): string {
    const code = employeeCode(snap, e.id);
    const lines = [`Employee ${code ? `${code} · ` : ''}${e.name}${e.title ? ` — ${e.title}` : ''}`];
    lines.push(`Agent: ${e.agent} (${this.host.nameOf(e.agent)})${e.model ? `, model ${e.model}` : ''}`);
    if (e.focus) lines.push(`Focus: ${e.focus}`);
    if (e.intro) lines.push(`Intro: ${e.intro}`);
    lines.push(`Skills: ${e.skills.length ? e.skills.map((s) => `${s.name} (${skillLevel(s.xp).key}, ${s.xp} task${s.xp === 1 ? '' : 's'})`).join(', ') : '(none yet)'}`);
    lines.push(`Tasks done: ${e.tasks}`);
    const teams = snap.teams.filter((t) => t.members.some((m) => m.employeeId === e.id));
    lines.push(
      `Teams: ${teams.length ? teams.map((t) => `${teamCode(snap, t.id)} "${t.name}"${t.members.find((m) => m.employeeId === e.id)?.lead ? ' (lead)' : ''}`).join(', ') : '(none)'}`,
    );
    const notes = e.notes.slice(-8);
    if (notes.length) lines.push('Know-how they learned (most recent):', ...notes.map((n) => `- ${clip(n.text, 200)}${n.skill ? ` [${n.skill}]` : ''}`));
    return lines.join('\n');
  }

  // ---------------- 交给项目组的任务 ----------------

  /** 项目组那边有动静：看看交给它的任务怎么样了 */
  observeGroup(msg: PushMessage): void {
    if (this.disposed) return;
    const dels = this.record.state.delegations;
    if (!dels.length) return;
    switch (msg.kind) {
      case 'groupEvents':
        if (dels.some((d) => d.groupId === msg.groupId) && msg.events.some((e) => e.type === 'group.task')) void this.reconcile(msg.groupId);
        break;
      case 'group':
        if (msg.summary.status === 'idle' && !msg.summary.queued && dels.some((d) => d.groupId === msg.summary.id && !d.taskId)) void this.reconcile(msg.summary.id);
        break;
      case 'groupNotice': {
        if (msg.level !== 'ask') break;
        const d = dels.find((x) => x.groupId === msg.groupId && x.taskId) ?? dels.find((x) => x.groupId === msg.groupId);
        if (!d || d.asked === msg.body) break;
        d.asked = msg.body;
        this.emit({ type: 'ceo.team', groupId: d.groupId, group: d.group, msgId: d.msgId, ...(d.taskId ? { taskId: d.taskId } : {}), title: d.title, state: 'waiting', text: msg.body });
        this.scheduleSave();
        break;
      }
      case 'groupDeleted':
        for (const d of dels.filter((x) => x.groupId === msg.groupId)) this.finishDelegation(d, 'cancelled', { error: '项目组被删除了' });
        break;
    }
  }

  /** 启动时：上次没做完的（应用关掉时还在做、还在排队的）记下结果，不再处理 */
  async reconcileAll(): Promise<void> {
    const ids = [...new Set(this.record.state.delegations.map((d) => d.groupId))];
    for (const id of ids) await this.reconcile(id, true);
  }

  private async reconcile(groupId: string, onLoad = false): Promise<void> {
    const mine = this.record.state.delegations.filter((d) => d.groupId === groupId);
    if (!mine.length) return;
    const traces = await this.host.ops.trace(groupId, mine.map((d) => d.msgId)).catch(() => undefined);
    if (!traces) {
      for (const d of mine) this.finishDelegation(d, onLoad ? 'interrupted' : 'cancelled', { error: '项目组已经不在了' }, onLoad);
      return;
    }
    for (const d of mine) {
      const t = traces.get(d.msgId);
      if (!t || t.state === 'queued') continue;
      if (t.state === 'running') {
        if (d.taskId !== t.taskId) {
          d.taskId = t.taskId;
          this.emit({ type: 'ceo.started', msgId: d.msgId });
          this.touch();
        }
      } else if (t.state === 'ended') {
        const end = t.end === 'start' ? 'interrupted' : t.end;
        this.finishDelegation(d, end, { error: t.error, result: t.result, accepted: t.accepted, taskId: t.taskId }, onLoad);
      } else {
        this.finishDelegation(d, onLoad ? 'interrupted' : 'cancelled', { error: onLoad ? 'AgentCollab 关闭时这个任务还在排队' : '还在排队时被停止了（项目组里点了停止）' }, onLoad);
      }
    }
  }

  /** 交给项目组的任务结束了：记进对话；开着「主动汇报」时 CEO 接着处理（向你汇报、需要时重派），否则只提醒你 */
  private finishDelegation(
    d: CeoDelegation,
    state: 'done' | 'failed' | 'cancelled' | 'interrupted',
    o: { error?: string; result?: string; accepted?: boolean; taskId?: string },
    quiet = false,
  ): void {
    const list = this.record.state.delegations;
    const i = list.findIndex((x) => x.msgId === d.msgId);
    if (i < 0) return;
    list.splice(i, 1);
    const text = state === 'done' ? o.result : [o.error, o.result].filter(Boolean).join('\n\n');
    const taskId = o.taskId ?? d.taskId;
    this.emit({
      type: 'ceo.team',
      groupId: d.groupId,
      group: d.group,
      msgId: d.msgId,
      ...(taskId ? { taskId } : {}),
      title: d.title,
      state,
      ...(text ? { text: clip(text, 4000) } : {}),
      ...(o.accepted !== undefined ? { accepted: o.accepted } : {}),
    });
    // 正在退出：马上存（定时存可能来不及）
    if (this.closing) void this.save();
    else this.scheduleSave();
    if (quiet || (state !== 'done' && state !== 'failed')) {
      this.touch();
      return;
    }
    if (this.record.config?.report !== false) this.kick();
    else {
      this.notice(state === 'done' ? 'done' : 'failed', `「${d.group}」：${d.title}`);
      this.touch();
    }
  }

  // ---------------- 退出 ----------------

  /** 退出应用前：停下手上的事，记下结果 */
  async shutdown(): Promise<void> {
    this.closing = true;
    this.pass?.controller.abort();
    await Promise.allSettled([this.pass?.done]);
    this.flush();
    await this.save();
  }
}

/** 没做成的事是什么（给你看的一句话） */
function describe(a: CeoAction): string {
  switch (a.type) {
    case 'hire':
      return `招聘「${a.name}」${a.title ? `（${a.title}）` : ''}`;
    case 'create_team':
      return `组建项目组「${a.name}」（${a.folder}）`;
    case 'add_to_team':
      return `把 ${a.members.join('、')} 调进 ${a.team}`;
    case 'remove_from_team':
      return `把 ${a.member} 调出 ${a.team}`;
    case 'assign':
      return `给 ${a.team} 安排任务：${firstLine(a.task, 60)}`;
    case 'update_employee':
      return `调整 ${a.employee} 的资料`;
    case 'fire':
      return `解聘 ${a.employee}`;
    case 'look':
      return `查看 ${a.team ?? a.employee ?? ''}`;
  }
}
