// 协作运行上下文：各协作模式通过它调用 agent、与用户交互、运行验证命令、管理 worktree。
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { carryText } from '../../shared/accounts';
import { agentMeta, isNativeAgent } from '../../shared/agents';
import { MODE_MAP } from '../../shared/modes';
import type {
  AgentId,
  AgentSettings,
  AgentStatus,
  AskOption,
  ModeId,
  ParticipantConfig,
  PermissionLevel,
  RunConfig,
  RunEventBody,
  Settings,
  Usage,
  UsageLimit,
} from '../../shared/types';
import type { CarryResult, LimitDecision, LimitUi } from '../accounts';
import type { AgentDriver, AgentGuard, AgentRunResult } from '../agents/types';
import { addWorktree, inspectRepo, initRepo, removeWorktree, safeRefName, type RepoInfo } from '../git';
import type { HandoffStyle } from '../handoff';
import { extractJson } from '../json';
import type { TaskMemory } from '../memory';
import { membersBlock } from '../memory/prompts';
import { execShell } from '../process';
import { CancelledError, errorMessage, truncate } from '../util';

/** 运行上下文的配置：协作模式之一，或者项目组（group：自主协同、直接对话，提示词由项目组自己写） */
export type ContextConfig = Omit<RunConfig, 'mode'> & { mode: ModeId | 'group' };

export interface Participant {
  id: string;
  role: string;
  roleLabel: string;
  agent: AgentId;
  /** 失败转移后实际在用的 agent */
  activeAgent: AgentId;
  /** activeAgent 的显示名称 */
  activeName: string;
  model?: string;
  permission: PermissionLevel;
  name: string;
}

export interface TurnResult {
  ok: boolean;
  text: string;
  fullText: string;
  error?: string;
  sessionId?: string;
  usage?: Usage;
  durationMs: number;
  participant: Participant;
  agent: AgentId;
  /** 失败是因为账号的额度用完了（accountId 是当时用的账号） */
  limit?: UsageLimit;
}

/** 多账号：现在用哪个账号、额度用完了怎么办、换了账号接着会话（由 AppService 提供） */
export interface AccountHooks {
  /** 现在用的账号；multi：这个 agent 登录了不止一个账号 */
  current(agent: AgentId): { id: string; name: string; multi: boolean } | undefined;
  /** 碰到额度上限：换账号、等额度恢复（返回 retry，这一步重来），或者照常失败 */
  onLimit(agent: AgentId, accountId: string, hit: UsageLimit, ui: LimitUi): Promise<LimitDecision>;
  /**
   * 接着会话之前把会话记录带到现在的账号里（能精简就精简）；接不上时 resume 为 false（改成重新发送完整说明），
   * handoff 是原来会话里做过的操作
   */
  prepareResume(agent: AgentId, sessionId: string, cwd: string, style?: HandoffStyle): Promise<CarryResult>;
}

export interface AskOptions {
  /** Do not retry a failed turn under a different account, agent or fresh session. */
  fixedIdentity?: boolean;
  title: string;
  cwd?: string;
  /** 本次调用需要的权限，会被限制在参与者配置的权限之内 */
  permission?: PermissionLevel;
  /** 若该参与者在此目录已有会话，则续接会话，只发送 prompt（增量）；否则发送 fullPrompt */
  resume?: boolean;
  fullPrompt?: string;
  failover?: boolean;
  allowCommands?: string[];
}

export interface Worktree {
  name: string;
  dir: string;
  branch: string;
  base: string;
}

/** 一步的基本情况（给护栏看） */
export interface TurnInfo {
  pid: string;
  name: string;
  agent: AgentId;
  title: string;
  cwd: string;
  permission: PermissionLevel;
}

/** 每一步的护栏（项目组的预算熔断、安全护栏） */
export interface TurnHooks {
  /** 开始前：预算用完了先问你（选停下就抛出 CancelledError）；记下改动的基线 */
  before?(ctx: RunContext, t: TurnInfo): Promise<void>;
  /** 这一步给 agent 的限制、附在提示词后面的说明 */
  limits?(t: TurnInfo): { guard?: AgentGuard; note?: string } | undefined;
  /** 做完后：检查改了哪些文件（cancelled 时只自动还原、不问你） */
  after?(ctx: RunContext, t: TurnInfo & { ok: boolean; cancelled: boolean }): Promise<void>;
}

export interface RunDeps {
  runId: string;
  config: ContextConfig;
  /** 回合、提问、验证命令编号的前缀（项目组里每个任务一个上下文，加前缀免得编号重复） */
  idPrefix?: string;
  /** 各参与者的 CLI 会话。项目组传进来同一份，下一个任务还能接着上次的对话 */
  sessions?: Map<string, string>;
  groupId?: string;
  settings: Settings;
  env: NodeJS.ProcessEnv;
  /**
   * 调用这个 agent 时要加的变量：「登录与 API」里设置的（API Key 等），加上现在用的账号的配置目录。
   * 每一步调用时现取（换了账号，下一步就用新的）；验证命令拿不到
   */
  agentEnv?: (agent: AgentId) => Record<string, string> | undefined;
  /** 多账号（不传就没有换账号这回事） */
  accounts?: AccountHooks;
  /** 把 agent 回复里出现的密钥换成 ***（回复会被转给别的 agent，也会记进运行记录） */
  redact?: (text: string) => string;
  drivers: Record<AgentId, AgentDriver>;
  agentStatus: () => AgentStatus[] | undefined;
  emit: (e: RunEventBody) => void;
  signal: AbortSignal;
  worktreeBase: string;
  waitAnswer: (askId: string) => Promise<{ choice: string; note?: string }>;
  /** 每一步的护栏（不传就没有） */
  turnHooks?: TurnHooks;
}

const REVIEW_PID = 'independent-review';
// 驱动的用量对象可能附带原始响应；字段名和数值都要检查，不透传扩展字段。
const reviewMetrics = [
  'inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens', 'cachedTokens',
  'cacheReadTokens', 'cacheWriteTokens', 'cacheCreationTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens',
  'costUsd',
];
function reviewUsage(usage?: Usage): Usage | undefined {
  if (!usage) return undefined;
  const metrics: Record<string, number> = {};
  for (const key of reviewMetrics) {
    const value: unknown = Object.getOwnPropertyDescriptor(usage, key)?.value;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) metrics[key] = value;
  }
  return Object.keys(metrics).length ? metrics : undefined;
}

const PERM_RANK: Record<PermissionLevel, number> = { read: 0, edit: 1, full: 2 };
const capPermission = (want: PermissionLevel, max: PermissionLevel): PermissionLevel =>
  PERM_RANK[want] <= PERM_RANK[max] ? want : max;

export class RunContext {
  readonly runId: string;
  readonly config: ContextConfig;
  /** 你写的任务（不含规划师的 spec） */
  readonly baseTask: string;
  readonly cwd: string;
  readonly participants: Participant[];
  readonly worktrees: Worktree[] = [];
  private readonly sessions: Map<string, string>;
  /** 同一次独立评审（包括补发 JSON）不能悄悄换人、换模型或换账号。 */
  private reviewIdentity?: { agent: AgentId; model?: string; accountId?: string };
  private readonly idPrefix: string;
  private turnSeq = 0;
  private askSeq = 0;
  private checkSeq = 0;
  private repoRoot?: string;
  /** 规划师的 spec（任务卡）：附在任务后面，各协作模式的提示词里都会带上 */
  private brief = '';
  /** 监工最新的提醒：附在发给团队成员的提示词后面 */
  private guidance = '';
  /** 规划师、监工这类不在团队名单里的参与者 */
  private readonly extras = new Set<string>();
  private readonly listeners = new Set<(e: RunEventBody) => void>();
  /** 这个任务的错误记忆（开工前挂上：挑相关的提醒团队，任务出过错时记下新的） */
  memory?: TaskMemory;
  /** 提醒团队的错误记忆（agents 不为空时只提醒用这些 agent 的成员） */
  private lessons: { id: string; agents: AgentId[]; line: string }[] = [];
  /** 已经提醒过的会话（续接的会话在一个任务里只发一次） */
  private readonly lessonsSent = new Set<string>();
  /** 项目组里员工自己的经验（参与者编号 → 附在提示词后面的一节） */
  private readonly knowhow = new Map<string, string>();
  /** 已经带上经验的会话（续接的会话在一个任务里只发一次） */
  private readonly knowhowSent = new Set<string>();
  /** 已经带上护栏说明的会话（续接的会话在一个任务里只发一次） */
  private readonly guardSent = new Set<string>();

  constructor(private readonly d: RunDeps) {
    this.runId = d.runId;
    this.config = d.config;
    this.baseTask = d.config.task.trim();
    this.cwd = d.config.cwd;
    this.sessions = d.sessions ?? new Map();
    this.idPrefix = d.idPrefix ?? '';
    const mode = d.config.mode === 'group' ? undefined : MODE_MAP[d.config.mode];
    const countByAgent = new Map<AgentId, number>();
    for (const p of d.config.participants) countByAgent.set(p.agent, (countByAgent.get(p.agent) ?? 0) + 1);
    const seen = new Map<AgentId, number>();
    this.participants = d.config.participants.map((p) => {
      const n = (seen.get(p.agent) ?? 0) + 1;
      seen.set(p.agent, n);
      const base = this.agentName(p.agent);
      const name = p.label?.trim() || ((countByAgent.get(p.agent) ?? 0) > 1 ? `${base} #${n}` : base);
      return {
        id: p.id,
        role: p.role,
        roleLabel: mode?.roles.find((r) => r.key === p.role)?.label ?? p.role,
        agent: p.agent,
        activeAgent: p.agent,
        activeName: base,
        model: p.model?.trim() || undefined,
        permission: p.permission,
        name,
      };
    });
  }

  get signal(): AbortSignal {
    return this.d.signal;
  }

  /** 检查待发送或发布的文本会不会被当前脱敏规则改写，不向调用方暴露规则或密钥。 */
  needsRedaction(text: string): boolean {
    const redact = this.d.redact;
    return redact ? redact(text) !== text : false;
  }

  /** 任务：你写的要求，有规划师时后面跟着它写的 spec */
  get task(): string {
    return this.brief ? `${this.baseTask}\n\n${this.brief}` : this.baseTask;
  }

  /** 规划师定好计划后，把 spec 附在任务后面 */
  setBrief(text: string): void {
    this.brief = text.trim();
  }

  /** 监工的提醒：之后发给团队成员的提示词都带上（空字符串表示不再提醒） */
  setGuidance(text: string): void {
    this.guidance = text.trim();
  }

  /** 这次要提醒团队的错误记忆（每条一行） */
  setLessons(list: { id: string; agents: AgentId[]; line: string }[]): void {
    this.lessons = list;
    this.lessonsSent.clear();
  }

  /** 这个员工（参与者编号）这次带着的经验；空字符串表示不带 */
  setKnowhow(pid: string, block: string): void {
    if (block.trim()) this.knowhow.set(pid, block);
    else this.knowhow.delete(pid);
    for (const k of [...this.knowhowSent]) if (k.startsWith(`${pid}|`)) this.knowhowSent.delete(k);
  }

  /** 发给这个成员（用这个 agent 时）的错误记忆那一节；规划师、监工另有自己的 */
  private lessonsFor(p: Participant, agent: AgentId): string {
    if (!this.lessons.length || this.extras.has(p.id)) return '';
    const lines = this.lessons.filter((l) => !l.agents.length || l.agents.includes(agent)).map((l) => l.line);
    return lines.length ? membersBlock(lines) : '';
  }

  /** 发出一个事件（规划、监工检查、验收这类事件由监督模块发出） */
  emit(e: RunEventBody): void {
    this.d.emit(e);
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        console.error('[context] listener', err);
      }
    }
  }

  /** 订阅这个上下文发出的事件（监工用它记录进展）；返回取消订阅的函数 */
  onEvent(fn: (e: RunEventBody) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 不在团队名单里的参与者（规划师、监工）：可以调用，但协作模式看不到他们，也不会收到监工的提醒 */
  extra(c: ParticipantConfig): Participant {
    const base = this.agentName(c.agent);
    this.extras.add(c.id);
    return {
      id: c.id,
      role: c.role,
      roleLabel: c.role,
      agent: c.agent,
      activeAgent: c.agent,
      activeName: base,
      model: c.model?.trim() || undefined,
      permission: c.permission,
      name: c.label?.trim() || base,
    };
  }

  /** agent 的显示名称（内置的，或者你添加的） */
  agentName(id: AgentId): string {
    return agentMeta(id, this.d.settings.customAgents).name;
  }

  get maxParallel(): number {
    return Math.max(1, this.d.settings.maxParallel || 1);
  }

  throwIfCancelled(): void {
    if (this.d.signal.aborted) throw new CancelledError();
  }

  // ---- 选项 ----
  optNumber(key: string, fallback: number): number {
    const v = Number(this.config.options[key]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  }
  optBool(key: string, fallback: boolean): boolean {
    const v = this.config.options[key];
    return typeof v === 'boolean' ? v : fallback;
  }
  optString(key: string, fallback = ''): string {
    const v = this.config.options[key];
    return typeof v === 'string' ? v.trim() : fallback;
  }

  // ---- 参与者 ----
  byRole(role: string): Participant[] {
    return this.participants.filter((p) => p.role === role);
  }
  one(role: string): Participant {
    const p = this.byRole(role)[0];
    if (!p) throw new Error(`缺少角色：${MODE_MAP[this.config.mode as ModeId]?.roles.find((r) => r.key === role)?.label ?? role}`);
    return p;
  }
  teamList(): string {
    return this.participants.map((p) => `- ${p.name} — ${p.roleLabel}`).join('\n');
  }

  // ---- 时间线 ----
  phase(title: string, detail?: string): void {
    this.emit({ type: 'phase', title, detail });
  }
  /** o.mistake：团队自己的评审、复核打回了工作（监工总结错误记忆时参考） */
  note(text: string, level: 'info' | 'success' | 'warn' | 'error' = 'info', o: { mistake?: boolean } = {}): void {
    this.emit({ type: 'note', level, text, ...(o.mistake ? { mistake: true } : {}) });
  }
  result(title: string, markdown: string, data?: unknown): void {
    this.emit({ type: 'result', title, markdown, data });
  }

  /** Opt-in only: ACP members that bind a remote session to a specific group seat. */
  private pinned(agent: AgentId): boolean {
    return this.d.settings.customAgents?.some(d => d.id === agent && d.kind === 'acp' && d.env?.CAGE_PINNED_MEMBER === '1') ?? false;
  }

  // ---- 调用 agent ----
  async ask(p: Participant, prompt: string, o: AskOptions): Promise<TurnResult> {
    this.throwIfCancelled();
    // 唯一入口按编号收紧，包括 extra() 和 askJson() 的补发；不能由调用方关闭或让其他成员继承。
    if (p.id === REVIEW_PID) {
      if (!['claude', 'codex', 'mock'].includes(p.agent) || p.activeAgent !== p.agent) {
        return {
          ok: false, error: '独立评审仅支持指定的 Claude、Codex 或 mock，不能替换身份。',
          participant: p, agent: p.agent, text: '', fullText: '', durationMs: 0,
        };
      }
      const review: AskOptions = { title: o.title, fullPrompt: o.fullPrompt, fixedIdentity: true, resume: false, failover: false };
      return this.runTurn(p, p.agent, prompt, review, o.cwd ?? this.cwd, 'read');
    }
    if (this.guidance && !this.extras.has(p.id)) {
      const g = `\n\n---\n## Note from the supervisor (keep your work aligned with it)\n${this.guidance}\n(Keep following the response format requested above, if any.)`;
      prompt += g;
      if (o.fullPrompt !== undefined) o = { ...o, fullPrompt: o.fullPrompt + g };
    }
    const cwd = o.cwd ?? this.cwd;
    const permission = capPermission(o.permission ?? p.permission, p.permission);
    let first = await this.runTurn(p, p.activeAgent, prompt, o, cwd, permission);
    if (o.fixedIdentity || this.pinned(p.activeAgent)) return first; // Do not replay this job under another agent or account.
    // 账号的额度用完了：换个账号（自动换，或者问你），或者等额度恢复，然后这一步重来
    for (let n = 0; !first.ok && first.limit?.accountId && this.d.accounts && n < 6; n++) {
      const decision = await this.d.accounts.onLimit(first.agent, first.limit.accountId, first.limit, {
        who: p.name,
        signal: this.d.signal,
        note: (text, level) => this.note(text, level ?? 'info'),
        askUser: (question, options, x) => this.askUser(question, options, x),
      });
      if (decision !== 'retry') break;
      first = await this.runTurn(p, p.activeAgent, prompt, o, cwd, permission);
    }
    if (first.ok) return first;

    const failover = o.failover ?? this.optBool('failover', true);
    if (!failover) return first;
    const alt = this.pickFallback(p.activeAgent);
    if (!alt) return first;
    this.note(`${p.name} 这一步失败（${truncate(first.error ?? '未知错误', 160)}），改由 ${this.agentName(alt)} 接手${p.roleLabel}的工作。`, 'warn');
    const replaced = p.activeAgent;
    p.activeAgent = alt;
    p.activeName = this.agentName(alt);
    return this.runTurn(p, alt, prompt, { ...o, resume: false }, cwd, permission, replaced);
  }

  /**
   * 挑一个接手的 agent：只在你添加了的里面挑，原生适配的在前，然后是 ACP / 命令行的；本次运行里已经在用的优先。
   * 原生适配的还没检测完也可以选（检测很快，多半能用）；ACP / 命令行的只在检测过、确认能用时才会被选上。
   */
  private pickFallback(failed: AgentId): AgentId | undefined {
    if (failed === 'mock') return undefined;
    const statuses = this.d.agentStatus();
    const order: AgentId[] = [...(this.d.settings.nativeAgents ?? []), ...(this.d.settings.customAgents ?? []).map((c) => c.id)].filter(
      (a) => this.d.drivers[a],
    );
    const used = new Set(this.participants.map((p) => p.activeAgent));
    const sorted = [...order.filter((a) => used.has(a)), ...order.filter((a) => !used.has(a))];
    return sorted.find((a) => {
      if (a === failed || this.pinned(a)) return false;
      const s = statuses?.find((x) => x.id === a);
      if (!s) return isNativeAgent(a);
      return s.installed && s.loggedIn !== false;
    });
  }

  private async runTurn(
    p: Participant,
    agent: AgentId,
    prompt: string,
    o: AskOptions,
    cwd: string,
    permission: PermissionLevel,
    replacing?: AgentId,
  ): Promise<TurnResult> {
    const turnId = `${this.idPrefix}t${++this.turnSeq}`;
    const review = p.id === REVIEW_PID;
    const sessionKey = `${p.id}|${agent}|${cwd}`;
    let resumeId = o.resume ? this.sessions.get(sessionKey) : undefined;
    let identityError: string | undefined;
    // 换过账号：会话记录跟到现在的账号里（Claude Code 复制过去，较早的工具输出精简掉）；
    // 接不上就开新会话，发这一步的完整说明，再附上原来会话里做过的操作（结果不带，需要时重新读取）
    let handoff = '';
    const pinned = !review && this.pinned(agent);
    if (resumeId && this.d.accounts && !pinned) {
      const prep = await this.d.accounts.prepareResume(agent, resumeId, cwd, 'actions').catch((): CarryResult => ({ resume: !o.fixedIdentity }));
      if (o.fixedIdentity && (!prep.resume || prep.from !== undefined || prep.to !== undefined || prep.stats || prep.handoff)) {
        // 固定身份时不能带到另一个账号，也不能删掉原会话、改发完整提示词。
        identityError = '固定身份无法在原账号续接会话，已停止本次调用。';
      } else if (!prep.resume) {
        this.sessions.delete(sessionKey);
        resumeId = undefined;
        handoff = prep.handoff?.text ?? '';
        this.note(`${p.name} 换了账号，接不上之前的会话：这一步重新发送完整说明${handoff ? '，附上原来会话里做过的操作' : ''}。`, 'info');
      } else if (prep.stats) {
        this.note(`${p.name} 换到「${prep.to ?? '现在的账号'}」接着之前的会话：${carryText(prep.stats)}。`, 'info');
      }
    }
    this.throwIfCancelled();
    let actualPrompt = resumeId ? prompt : (o.fullPrompt ?? prompt);
    if (handoff) actualPrompt += `\n\n${handoff}`;
    // 错误记忆：新开的会话每次都带上；续接的会话在这个任务里只发一次
    const lessons = review ? '' : this.lessonsFor(p, agent);
    if (lessons && (!resumeId || !this.lessonsSent.has(sessionKey))) actualPrompt += lessons;
    if (lessons) this.lessonsSent.add(sessionKey);
    // 员工自己的经验：和错误记忆一样，每个会话在这个任务里只带一次
    const knowhow = review || this.extras.has(p.id) ? '' : (this.knowhow.get(p.id) ?? '');
    if (knowhow && (!resumeId || !this.knowhowSent.has(sessionKey))) actualPrompt += knowhow;
    if (knowhow) this.knowhowSent.add(sessionKey);
    const agentSettings: AgentSettings = review ? {} : (this.d.settings.agents[agent] ?? {});
    const model = (agent === p.agent ? p.model : undefined) || agentSettings.model?.trim() || undefined;
    // 护栏：预算用完了先问你；记下改动的基线；这一步的限制和说明
    const hooks = this.d.turnHooks;
    const title = review ? '独立评审' : o.title;
    const info: TurnInfo = { pid: p.id, name: review ? title : p.name, agent, title, cwd, permission };
    if (hooks?.before) await hooks.before(this, info);
    const limits = review ? undefined : hooks?.limits?.(info);
    if (limits?.note && (!resumeId || !this.guardSent.has(sessionKey))) actualPrompt += limits.note;
    if (limits?.note) this.guardSent.add(sessionKey);
    // 这一步用的账号和它的环境（一起取，免得对不上）
    const account = this.d.accounts?.current(agent);
    const extraEnv = this.d.agentEnv?.(agent);
    this.emit({
      type: 'turn.start',
      turnId,
      pid: p.id,
      agent,
      agentName: this.agentName(agent),
      model,
      title,
      prompt: review ? '' : actualPrompt,
      cwd,
      permission,
      replacing,
      ...(!review && account?.multi ? { account: account.name } : {}),
    });

    const started = Date.now();
    let r: AgentRunResult;
    try {
      if (identityError) throw new Error(identityError);
      const driver = this.d.drivers[agent];
      if (!driver) throw new Error(`找不到 ${this.agentName(agent)}（可能已经被删除）`);
      if (review) {
        const identity = this.reviewIdentity ??= { agent, model, accountId: account?.id };
        if (driver.id !== agent || identity.agent !== agent || identity.model !== model || identity.accountId !== account?.id) {
          throw new Error('独立评审身份已更改，已停止本次调用。');
        }
      }
      r = await driver.run({
        ...(review ? { independentReview: true } : {}),
        prompt: actualPrompt,
        cwd,
        permission,
        model,
        resumeSessionId: resumeId,
        ...(pinned && this.d.groupId ? { pinnedMember: { groupId: this.d.groupId, memberId: p.id } } : {}),
        signal: this.d.signal,
        timeoutMs: Math.max(1, this.d.settings.turnTimeoutMin) * 60_000,
        onEvent: (event) => {
          // 独立评审的流事件可能包含原始材料、工具参数或未校验的结论。
          if (review) return;
          this.emit({ type: 'turn.event', turnId, pid: p.id, event });
        },
        settings: agentSettings,
        env: extraEnv && Object.keys(extraEnv).length ? { ...this.d.env, ...extraEnv } : this.d.env,
        allowCommands: o.allowCommands,
        ...(limits?.guard ? { guard: limits.guard } : {}),
      });
    } catch (e) {
      r = { ok: false, text: '', error: errorMessage(e) };
    }
    if (review) r = { ...r, sessionId: undefined };
    else if (o.fixedIdentity && resumeId && r.sessionId && r.sessionId !== resumeId) {
      r = { ok: false, text: '', error: '固定身份续接时返回了另一个会话。', usage: r.usage, cancelled: r.cancelled };
    }
    const redact = this.d.redact;
    if (redact) {
      r = {
        ...r,
        text: redact(r.text ?? ''),
        ...(r.fullText !== undefined ? { fullText: redact(r.fullText) } : {}),
        ...(r.error !== undefined ? { error: redact(r.error) } : {}),
      };
    }
    const durationMs = Date.now() - started;
    if (r.sessionId) this.sessions.set(sessionKey, r.sessionId);
    const limit = !r.ok && r.limit ? { ...r.limit, ...(account ? { accountId: account.id } : {}) } : undefined;
    // 只收窄事件，不改写交给 reviewTask 校验的回复。最终结论由项目组发布。
    this.emit({
      type: 'turn.end',
      turnId,
      pid: p.id,
      durationMs,
      ...(review ? {
        ok: r.ok === true,
        cancelled: r.cancelled === true,
        text: '',
        usage: reviewUsage(r.usage),
      } : {
        ok: r.ok,
        cancelled: r.cancelled,
        text: r.text ?? '',
        error: r.error,
        usage: r.usage,
        sessionId: r.sessionId,
        ...(limit ? { limit } : {}),
      }),
    });
    const stopped = Boolean(r.cancelled || this.d.signal.aborted);
    if (hooks?.after) {
      try {
        await hooks.after(this, { ...info, ok: r.ok, cancelled: stopped });
      } catch (e) {
        if (!stopped) throw e;
      }
    }
    if (stopped) throw new CancelledError();

    // 额度用完了：不是会话的问题，不用重发；交给 ask() 换账号或者照常失败
    if (limit) {
      return {
        ok: false,
        text: r.text ?? '',
        fullText: r.fullText || r.text || '',
        error: r.error,
        sessionId: r.sessionId,
        usage: r.usage,
        durationMs,
        participant: p,
        agent,
        limit,
      };
    }

    // 续接会话失败（会话过期、CLI 不支持等）时，丢掉会话重新发送完整上下文
    if (!r.ok && resumeId && !pinned && !o.fixedIdentity) {
      this.sessions.delete(sessionKey);
      this.note(`${p.name} 续接会话失败，改为重新发送完整上下文。`, 'warn');
      return this.runTurn(p, agent, o.fullPrompt ?? prompt, { ...o, resume: false }, cwd, permission, replacing);
    }

    return {
      ok: r.ok,
      text: r.text ?? '',
      fullText: r.fullText || r.text || '',
      error: r.error,
      sessionId: r.sessionId,
      usage: r.usage,
      durationMs,
      participant: p,
      agent,
    };
  }

  /** 调用 agent 并要求其在回复末尾给出 JSON；解析失败时让它补发一次 */
  async askJson<T>(
    p: Participant,
    prompt: string,
    o: AskOptions & { parse: (v: unknown) => T | null; retries?: number },
  ): Promise<{ turn: TurnResult; data: T | null }> {
    let turn = await this.ask(p, prompt, o);
    const tryParse = (t: TurnResult) => {
      if (!t.ok) return null;
      return o.parse(extractJson(t.text)) ?? o.parse(extractJson(t.fullText));
    };
    let data = tryParse(turn);
    let retries = o.retries ?? 1;
    while (!data && turn.ok && retries-- > 0) {
      const fix =
        'Your previous reply did not contain the required JSON block, or it was invalid. Reply again with ONLY the JSON object inside a ```json fenced block, exactly in the format requested earlier.';
      turn = await this.ask(p, fix, {
        ...o,
        title: `${o.title}（补发 JSON）`,
        resume: true,
        permission: 'read',
        fullPrompt: `${o.fullPrompt ?? prompt}\n\n---\n${fix}`,
      });
      data = tryParse(turn);
    }
    return { turn, data };
  }

  // ---- 与用户交互 ----
  async askUser(
    question: string,
    options: AskOption[],
    o: { detail?: string; allowNote?: boolean; planApproval?: true } = {},
  ): Promise<{ choice: string; note?: string }> {
    this.throwIfCancelled();
    const askId = `${this.idPrefix}a${++this.askSeq}`;
    this.emit({ type: 'ask', askId, question, detail: o.detail, options, allowNote: o.allowNote, ...(o.planApproval ? { planApproval: true } : {}) });
    return this.d.waitAnswer(askId);
  }

  // ---- 验证命令 ----
  async check(command: string, cwd = this.cwd, label?: string): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
    this.throwIfCancelled();
    const checkId = `${this.idPrefix}c${++this.checkSeq}`;
    const started = Date.now();
    const r = await execShell(command, { cwd, env: this.d.env, signal: this.d.signal, timeoutMs: 15 * 60_000 });
    if (r.cancelled) throw new CancelledError();
    const ok = r.code === 0;
    const output = truncate(r.output || r.error || (r.timedOut ? '命令超时' : ''), 12_000);
    this.emit({ type: 'check', checkId, command, cwd, ok, exitCode: r.code, output, durationMs: Date.now() - started, label });
    return { ok, exitCode: r.code, output };
  }

  // ---- git / worktree ----
  /**
   * 确保工作目录是有提交记录的 git 仓库。
   * required=false 时用户可以选择「不用 git」，此时返回 null。
   */
  async ensureRepo(required: boolean, why: string): Promise<RepoInfo | null> {
    let info = await inspectRepo(this.cwd);
    if (info.isGit && info.head) {
      this.repoRoot = info.root;
      return info;
    }
    const options: AskOption[] = [{ id: 'init', label: info.isGit ? '创建初始提交' : '初始化 git 仓库并提交现有文件', primary: true }];
    if (!required) options.push({ id: 'shared', label: '不使用 git，直接在原目录按顺序执行' });
    options.push({ id: 'cancel', label: '取消运行', danger: true });
    const detail = info.isGit
      ? `${why}\n\n这个仓库还没有任何提交，需要先创建一个初始提交作为基线。`
      : `${why}\n\n选择初始化后会在 \`${this.cwd}\` 执行 \`git init\`，并把现有文件（遵循 .gitignore）提交为初始版本。`;
    const ans = await this.askUser(info.isGit ? '仓库还没有提交记录' : '当前目录不是 git 仓库', options, { detail });
    if (ans.choice === 'cancel') throw new CancelledError('用户取消了运行');
    if (ans.choice === 'shared') return null;
    await initRepo(this.cwd);
    this.note('已初始化 git 仓库并创建初始提交。', 'success');
    info = await inspectRepo(this.cwd);
    this.repoRoot = info.root;
    return info;
  }

  async createWorktree(name: string, base: string): Promise<Worktree> {
    if (!this.repoRoot) throw new Error('尚未确认 git 仓库');
    const safe = safeRefName(name);
    const dir = join(this.d.worktreeBase, this.runId, safe);
    const branch = `collab/${this.runId.slice(-8)}/${safe}`;
    await mkdir(dirname(dir), { recursive: true });
    await addWorktree(this.repoRoot, dir, branch, base);
    const wt: Worktree = { name, dir, branch, base };
    this.worktrees.push(wt);
    return wt;
  }

  /** 删除本次运行创建的 worktree 目录（分支保留，方便你检查或合并） */
  async cleanupWorktrees(): Promise<void> {
    if (!this.repoRoot) return;
    for (const wt of this.worktrees.splice(0)) {
      try {
        await removeWorktree(this.repoRoot, wt.dir);
      } catch {
        /* 忽略 */
      }
    }
  }

  get root(): string | undefined {
    return this.repoRoot;
  }
}
