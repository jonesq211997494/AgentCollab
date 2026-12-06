// 账号：同一个 CLI 登录几个账号（比如两个 Claude 账号），一个账号的额度用完了，一键换另一个接着做。
// 每个账号一个配置目录（Claude Code 的 CLAUDE_CONFIG_DIR、Codex CLI 的 CODEX_HOME、Gemini CLI 的 GEMINI_CLI_HOME），
// 登录信息、会话记录各存各的，都由 CLI 自己管；「默认账号」就是 CLI 平常用的目录（~/.claude 这些），不改环境变量。
// 名单存在 <数据目录>/accounts.json：只有名字、目录、额度用完的记号，不存任何凭据。
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_ACCOUNT, formatClock } from '../shared/accounts';
import { ACCOUNT_DIR_VAR, ACCOUNT_SHARED_FILES, isNativeAgent } from '../shared/agents';
import type {
  AccountInput,
  AccountPatch,
  AgentAccount,
  AgentAccountView,
  AgentAccountsInfo,
  AgentId,
  AskOption,
  CarryStats,
  NativeAgentId,
  UsageLimit,
} from '../shared/types';
import { claudeSlug, findSessionFile, readTranscript } from './cli/history';
import { buildHandoff, trimClaudeSession, type HandoffStyle } from './handoff';
import { CancelledError, newId, truncate } from './util';

export { DEFAULT_ACCOUNT, formatClock };
const DEFAULT_NAME = '默认账号';
const MAX_ACCOUNTS = 12;
/** 额度用完、又看不出什么时候恢复：这么久之内不再自动换回它 */
const UNKNOWN_RESET_MS = 60 * 60_000;
/** 登录状态查一次管多久 */
const LOGIN_TTL = 60_000;
/** 你选了「不换了」之后这么久之内，同一个账号又碰到上限的步骤直接算失败（并行的几步不重复问你） */
const DECLINE_MS = 2 * 60_000;
/** 等额度恢复时多等一会儿（恢复时间是 CLI 估的，掐着点去可能还没恢复）；测试时改小 */
export const accountTiming = { waitExtraMs: 30_000 };

interface AgentEntry {
  active: string;
  autoSwitch: boolean;
  /** 换号时精简上下文（默认开；关掉就原样带过去） */
  lean: boolean;
  list: AgentAccount[];
}

/** 接着一个会话之前，把它带到现在的账号的结果 */
export interface CarryResult {
  /** 能接着原来的会话（在现在的账号里了，或者交给 CLI 自己判断） */
  resume: boolean;
  /** 从哪个账号带过来的、带到哪个账号（真的带了才有） */
  from?: string;
  to?: string;
  /** 接着原来的会话，较早的工具输出没带过去：精简前后多大（没精简掉什么就没有） */
  stats?: CarryStats;
  /** 接不上原来的会话：之前对话的精简记录（加在新会话的第一条消息里） */
  handoff?: { text: string; stats: CarryStats };
}

interface AccountFile {
  version: 1;
  agents: Partial<Record<NativeAgentId, AgentEntry>>;
}

/** AccountManager 需要的服务（由 AppService 提供） */
export interface AccountHost {
  /** 运行这个 CLI 的基础环境：系统环境加上「登录与 API」里的变量（不含账号的目录） */
  baseEnv(agent: NativeAgentId): Promise<NodeJS.ProcessEnv>;
  /** 用这个环境查登录状态：true/false，看不出来是 null */
  loginCheck(agent: NativeAgentId, env: NodeJS.ProcessEnv): Promise<boolean | null>;
  nameOf(agent: AgentId): string;
  /** 账号变了：推给界面；activeChanged 时还要重新检测这个 agent */
  changed(info: AgentAccountsInfo, activeChanged: boolean): void;
  /** 家目录（测试时换成临时目录） */
  home?: string;
}

/** 碰到额度上限的那一步怎么和你说话（运行上下文提供） */
export interface LimitUi {
  /** 谁碰到的（显示用） */
  who: string;
  signal: AbortSignal;
  note(text: string, level?: 'info' | 'warn'): void;
  askUser(question: string, options: AskOption[], o?: { detail?: string }): Promise<{ choice: string; note?: string }>;
}

export type LimitDecision = 'retry' | 'fail';

const isNative = (a: AgentId): a is NativeAgentId => isNativeAgent(a);

export class AccountManager {
  private data: AccountFile = { version: 1, agents: {} };
  private loaded?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  /** 登录状态（账号 → 结果和查的时间） */
  private readonly logins = new Map<string, { at: number; value: Promise<boolean | null> }>();
  /** 正在等你决定换不换账号的（同一个 agent 同时只问一次，其他碰到上限的步骤等同一个答复） */
  private readonly pending = new Map<NativeAgentId, Promise<LimitDecision>>();
  /** 现在用的账号换了的时候叫醒（等额度恢复的步骤：你换了账号就不用再等） */
  private readonly switchWaiters = new Set<() => void>();
  /** 刚选了「不换了」的账号（加了、换了、删了账号或者清掉记号后忘掉） */
  private readonly declined = new Map<NativeAgentId, { accountId: string; at: number }>();

  constructor(
    private readonly dataDir: string,
    private readonly host: AccountHost,
  ) {}

  private get file(): string {
    return join(this.dataDir, 'accounts.json');
  }

  /** AgentCollab 建的账号目录都在这下面 */
  private get managedRoot(): string {
    return join(this.dataDir, 'accounts');
  }

  private get home(): string {
    return this.host.home ?? homedir();
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      let raw: Partial<AccountFile> = {};
      try {
        raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<AccountFile>;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          // 文件坏了：留一份，换成空的（账号目录还在，重新加回来就能用）
          await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => undefined);
        }
      }
      const agents: AccountFile['agents'] = {};
      for (const [id, e] of Object.entries(raw.agents ?? {})) {
        if (!isNative(id as AgentId) || !e || typeof e !== 'object') continue;
        const list: AgentAccount[] = [];
        for (const a of Array.isArray(e.list) ? e.list : []) {
          if (!a || typeof a.id !== 'string' || typeof a.name !== 'string') continue;
          if (list.some((x) => x.id === a.id)) continue;
          const acc: AgentAccount = { id: a.id, name: a.name.slice(0, 40) || DEFAULT_NAME, createdAt: Number(a.createdAt) || Date.now() };
          if (a.id !== DEFAULT_ACCOUNT) {
            if (typeof a.dir !== 'string' || !isAbsolute(a.dir)) continue;
            acc.dir = a.dir;
            if (a.managed) acc.managed = true;
          }
          if (a.limit && typeof a.limit.text === 'string' && Number(a.limit.at)) {
            acc.limit = { at: Number(a.limit.at), text: a.limit.text, ...(Number(a.limit.resetsAt) ? { resetsAt: Number(a.limit.resetsAt) } : {}) };
          }
          list.push(acc);
        }
        const entry = this.withDefault({ active: String(e.active ?? DEFAULT_ACCOUNT), autoSwitch: Boolean(e.autoSwitch), lean: e.lean !== false, list });
        agents[id as NativeAgentId] = entry;
      }
      this.data = { version: 1, agents };
    })();
    return this.loaded;
  }

  private withDefault(e: AgentEntry): AgentEntry {
    const list = e.list.some((a) => a.id === DEFAULT_ACCOUNT) ? e.list : [{ id: DEFAULT_ACCOUNT, name: DEFAULT_NAME, createdAt: 0 }, ...e.list];
    const sorted = [...list.filter((a) => a.id === DEFAULT_ACCOUNT), ...list.filter((a) => a.id !== DEFAULT_ACCOUNT)];
    const active = sorted.some((a) => a.id === e.active) ? e.active : DEFAULT_ACCOUNT;
    return { active, autoSwitch: e.autoSwitch, lean: e.lean, list: sorted };
  }

  private entry(agent: NativeAgentId): AgentEntry {
    return this.data.agents[agent] ?? this.withDefault({ active: DEFAULT_ACCOUNT, autoSwitch: false, lean: true, list: [] });
  }

  private setEntry(agent: NativeAgentId, e: AgentEntry): void {
    this.data = { version: 1, agents: { ...this.data.agents, [agent]: this.withDefault(e) } };
  }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, snapshot, { mode: 0o600 });
        await rename(tmp, this.file);
      });
    return this.writing;
  }

  // ---------------- 查 ----------------

  list(agent: AgentId): AgentAccount[] {
    return isNative(agent) ? this.entry(agent).list : [];
  }

  find(agent: AgentId, id: string): AgentAccount | undefined {
    return this.list(agent).find((a) => a.id === id);
  }

  /** 现在用的账号；不能分账号的 agent 没有 */
  active(agent: AgentId): AgentAccount | undefined {
    if (!isNative(agent)) return undefined;
    const e = this.entry(agent);
    return e.list.find((a) => a.id === e.active) ?? e.list[0];
  }

  /** 给运行记录用：现在用的账号，multi 表示这个 agent 登录了不止一个账号 */
  current(agent: AgentId): { id: string; name: string; multi: boolean } | undefined {
    const a = this.active(agent);
    if (!a) return undefined;
    return { id: a.id, name: a.name, multi: this.list(agent).length > 1 };
  }

  /** 这个账号要加的环境变量（默认账号不加） */
  envOf(agent: AgentId, id: string): Record<string, string> {
    if (!isNative(agent)) return {};
    const a = this.find(agent, id);
    return a?.dir ? { [ACCOUNT_DIR_VAR[agent]]: a.dir } : {};
  }

  /** 现在用的账号要加的环境变量 */
  env(agent: AgentId): Record<string, string> {
    const a = this.active(agent);
    return a ? this.envOf(agent, a.id) : {};
  }

  /** 额度用完了、还没到恢复的时候 */
  isLimited(a: AgentAccount, now = Date.now()): boolean {
    if (!a.limit) return false;
    return a.limit.resetsAt ? a.limit.resetsAt > now : now - a.limit.at < UNKNOWN_RESET_MS;
  }

  private loginKey(agent: NativeAgentId, id: string): string {
    return `${agent}|${id}`;
  }

  /** 登录状态（查过的一分钟内不再查） */
  private loginStatus(agent: NativeAgentId, id: string, fresh = false): Promise<boolean | null> {
    const key = this.loginKey(agent, id);
    const cached = this.logins.get(key);
    if (cached && !fresh && Date.now() - cached.at < LOGIN_TTL) return cached.value;
    const value = (async () => {
      const env = { ...(await this.host.baseEnv(agent)), ...this.envOf(agent, id) };
      return this.host.loginCheck(agent, env);
    })().catch(() => null);
    this.logins.set(key, { at: Date.now(), value });
    return value;
  }

  /** 登录、退出之后：下次重新查 */
  forgetLogin(agent: AgentId, id?: string): void {
    if (!isNative(agent)) return;
    for (const k of [...this.logins.keys()]) if (k.startsWith(`${agent}|`) && (!id || k === this.loginKey(agent, id))) this.logins.delete(k);
  }

  /** 已经查过的登录状态（不等） */
  private knownLogin(agent: NativeAgentId, id: string): Promise<boolean | null> | undefined {
    const c = this.logins.get(this.loginKey(agent, id));
    return c && Date.now() - c.at < LOGIN_TTL ? c.value : undefined;
  }

  /** 给界面看的名单；check：没查过登录状态的先查一遍 */
  async info(agent: AgentId, o: { check?: boolean } = {}): Promise<AgentAccountsInfo> {
    await this.load();
    if (!isNative(agent)) return { agent, supported: false, active: DEFAULT_ACCOUNT, autoSwitch: false, lean: true, accounts: [] };
    const e = this.entry(agent);
    const now = Date.now();
    const accounts = await Promise.all(
      e.list.map(async (a): Promise<AgentAccountView> => {
        const p = o.check ? this.loginStatus(agent, a.id) : this.knownLogin(agent, a.id);
        const loggedIn = p ? await p : undefined;
        return {
          ...a,
          isDefault: a.id === DEFAULT_ACCOUNT,
          active: a.id === e.active,
          limited: this.isLimited(a, now),
          ...(loggedIn !== undefined ? { loggedIn } : {}),
        };
      }),
    );
    return { agent, supported: true, dirVar: ACCOUNT_DIR_VAR[agent], active: e.active, autoSwitch: e.autoSwitch, lean: e.lean, accounts };
  }

  private async changed(agent: NativeAgentId, activeChanged: boolean): Promise<void> {
    if (activeChanged) for (const w of [...this.switchWaiters]) w();
    this.host.changed(await this.info(agent), activeChanged);
  }

  // ---------------- 改 ----------------

  private requireNative(agent: AgentId): NativeAgentId {
    if (!isNative(agent)) throw new Error('只有 Claude Code、Codex CLI、Gemini CLI 能登录几个账号换着用');
    return agent;
  }

  private checkName(agent: NativeAgentId, name: unknown, except?: string): string {
    const n = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
    if (!n) throw new Error('给账号起个名字（比如「主号」「副号」、或者邮箱的前半段）');
    if (n.length > 30) throw new Error('账号名字最多 30 个字');
    if (this.entry(agent).list.some((a) => a.id !== except && a.name === n)) throw new Error(`已经有叫「${n}」的账号了`);
    return n;
  }

  /** 默认账号的配置目录（Gemini CLI 的是家目录，文件在它下面的 .gemini 里） */
  private defaultDir(agent: NativeAgentId, env: NodeJS.ProcessEnv): string {
    const v = env[ACCOUNT_DIR_VAR[agent]]?.trim();
    if (v && isAbsolute(v)) return resolve(v);
    if (agent === 'claude') return join(this.home, '.claude');
    if (agent === 'codex') return join(this.home, '.codex');
    return this.home;
  }

  /** 这个账号的配置目录 */
  async dirOf(agent: NativeAgentId, id: string): Promise<string> {
    const a = this.find(agent, id);
    if (a?.dir) return a.dir;
    return this.defaultDir(agent, await this.host.baseEnv(agent));
  }

  async add(agent: AgentId, input: AccountInput): Promise<AgentAccountsInfo> {
    await this.load();
    const id0 = this.requireNative(agent);
    const e = this.entry(id0);
    if (e.list.length >= MAX_ACCOUNTS) throw new Error(`一个 agent 最多 ${MAX_ACCOUNTS} 个账号`);
    const name = this.checkName(id0, input?.name);
    const id = newId('acc');
    const base = await this.host.baseEnv(id0);
    const defaultDir = resolve(this.defaultDir(id0, base));
    let dir: string;
    let managed = false;
    const given = typeof input?.dir === 'string' ? input.dir.trim() : '';
    if (given) {
      const abs = resolve(given.replace(/^~(?=$|[\\/])/, this.home));
      if (!isAbsolute(given) && !given.startsWith('~')) throw new Error('配置目录要写完整的路径（比如 /home/你/.claude-work）');
      const st = await stat(abs).catch(() => undefined);
      if (!st?.isDirectory()) throw new Error(`找不到这个文件夹：${abs}`);
      if (abs === defaultDir) throw new Error('这就是默认账号用的目录，不用再加一次');
      if (e.list.some((a) => a.dir && resolve(a.dir) === abs)) throw new Error('已经有账号在用这个目录了');
      dir = abs;
    } else {
      dir = join(this.managedRoot, id0, id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      managed = true;
      if (input?.copySettings) await this.copySettings(id0, defaultDir, dir);
    }
    const acc: AgentAccount = { id, name, dir, ...(managed ? { managed: true } : {}), createdAt: Date.now() };
    this.setEntry(id0, { ...e, list: [...e.list, acc] });
    this.declined.delete(id0);
    await this.save();
    await this.changed(id0, false);
    return this.info(id0, { check: true });
  }

  /** 把默认账号的个人设置复制到新账号的目录（不带登录信息、会话记录） */
  private async copySettings(agent: NativeAgentId, from: string, to: string): Promise<void> {
    const src = agent === 'gemini' ? join(from, '.gemini') : from;
    const dst = agent === 'gemini' ? join(to, '.gemini') : to;
    for (const item of ACCOUNT_SHARED_FILES[agent]) {
      const s = join(src, item);
      if (!existsSync(s)) continue;
      await mkdir(dst, { recursive: true });
      await cp(s, join(dst, item), { recursive: true, force: false, errorOnExist: false, dereference: true }).catch(() => undefined);
    }
  }

  async update(agent: AgentId, id: string, patch: AccountPatch): Promise<AgentAccountsInfo> {
    await this.load();
    const a0 = this.requireNative(agent);
    const e = this.entry(a0);
    const cur = e.list.find((a) => a.id === id);
    if (!cur) throw new Error('找不到这个账号（可能已经删掉了）');
    const next: AgentAccount = { ...cur };
    if (patch?.name !== undefined) next.name = this.checkName(a0, patch.name, id);
    if (patch?.clearLimit) {
      delete next.limit;
      this.declined.delete(a0);
    }
    this.setEntry(a0, { ...e, list: e.list.map((a) => (a.id === id ? next : a)) });
    await this.save();
    await this.changed(a0, false);
    return this.info(a0);
  }

  async remove(agent: AgentId, id: string, deleteDir = false): Promise<AgentAccountsInfo> {
    await this.load();
    const a0 = this.requireNative(agent);
    if (id === DEFAULT_ACCOUNT) throw new Error('默认账号不能删（它就是 CLI 平常用的那个）');
    const e = this.entry(a0);
    const cur = e.list.find((a) => a.id === id);
    if (!cur) throw new Error('找不到这个账号（可能已经删掉了）');
    const wasActive = e.active === id;
    this.setEntry(a0, { ...e, active: wasActive ? DEFAULT_ACCOUNT : e.active, list: e.list.filter((a) => a.id !== id) });
    this.declined.delete(a0);
    await this.save();
    this.forgetLogin(a0, id);
    // 只删 AgentCollab 自己建的目录（在数据目录的 accounts 下面），你指定的已有目录不动
    if (deleteDir && cur.managed && cur.dir) {
      const rel = relative(this.managedRoot, cur.dir);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) await rm(cur.dir, { recursive: true, force: true });
    }
    await this.changed(a0, wasActive);
    return this.info(a0);
  }

  async switchTo(agent: AgentId, id: string): Promise<AgentAccountsInfo> {
    await this.load();
    const a0 = this.requireNative(agent);
    const e = this.entry(a0);
    if (!e.list.some((a) => a.id === id)) throw new Error('找不到这个账号（可能已经删掉了）');
    this.declined.delete(a0);
    if (e.active !== id) {
      this.setEntry(a0, { ...e, active: id });
      await this.save();
      await this.changed(a0, true);
    }
    return this.info(a0);
  }

  async setOptions(agent: AgentId, o: { autoSwitch?: boolean; lean?: boolean }): Promise<AgentAccountsInfo> {
    await this.load();
    const a0 = this.requireNative(agent);
    const e = this.entry(a0);
    this.setEntry(a0, {
      ...e,
      ...(typeof o?.autoSwitch === 'boolean' ? { autoSwitch: o.autoSwitch } : {}),
      ...(typeof o?.lean === 'boolean' ? { lean: o.lean } : {}),
    });
    await this.save();
    await this.changed(a0, false);
    return this.info(a0);
  }

  /** 记下这个账号的额度用完了（界面上显示，换账号时跳过它） */
  async markLimited(agent: AgentId, id: string, limit: UsageLimit): Promise<void> {
    await this.load();
    if (!isNative(agent)) return;
    const e = this.entry(agent);
    if (!e.list.some((a) => a.id === id)) return;
    const mark = { at: Date.now(), text: truncate(limit.text || '额度用完了', 300), ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) };
    this.setEntry(agent, { ...e, list: e.list.map((a) => (a.id === id ? { ...a, limit: mark } : a)) });
    await this.save();
    await this.changed(agent, false);
  }

  // ---------------- 额度用完了 ----------------

  /**
   * 会话窗口里发的消息碰到额度上限：记下这个账号用完了；打开了「自动换账号」就换到下一个能用的账号
   * （别处已经换过了就用现在的），返回换过去的账号，会话窗口用它重发这条消息。没换返回 undefined（界面上一键换）。
   */
  async autoNext(agent: AgentId, accountId: string, hit: UsageLimit): Promise<AgentAccount | undefined> {
    await this.load();
    if (!isNative(agent)) return undefined;
    await this.markLimited(agent, accountId, hit);
    if (!this.entry(agent).autoSwitch) return undefined;
    const now = this.active(agent);
    if (now && now.id !== accountId) return this.isLimited(now) ? undefined : now;
    const next = (await this.candidates(agent, accountId))[0];
    if (!next) return undefined;
    await this.switchTo(agent, next.id);
    return next;
  }

  /** 可以换过去的账号：登录了（或者看不出来）、额度没用完。登录状态重新查一遍（可能刚在别处登录过） */
  private async candidates(agent: NativeAgentId, failed: string): Promise<AgentAccount[]> {
    const now = Date.now();
    const list = this.entry(agent).list.filter((a) => a.id !== failed && !this.isLimited(a, now));
    const checked = await Promise.all(list.map(async (a) => ({ a, loggedIn: await this.loginStatus(agent, a.id, true) })));
    return checked.filter((x) => x.loggedIn !== false).map((x) => x.a);
  }

  /**
   * 运行中的一步碰到额度上限：换账号（自动换，或者问你）、等额度恢复，或者照常失败。
   * 返回 retry 时这一步用现在的账号重来；同一个 agent 同时只问你一次，别的步骤等同一个答复。
   */
  async onLimit(agent: AgentId, accountId: string, hit: UsageLimit, ui: LimitUi): Promise<LimitDecision> {
    await this.load();
    if (!isNative(agent)) return 'fail';
    await this.markLimited(agent, accountId, hit);
    const name = this.host.nameOf(agent);
    let waited = false;
    for (;;) {
      if (ui.signal.aborted) throw new CancelledError();
      const now = this.active(agent);
      if (now && now.id !== accountId) {
        ui.note(`${ui.who} 碰到了额度上限；${name} 已经换成「${now.name}」，这一步用它重做。`, 'info');
        return 'retry';
      }
      const d = this.declined.get(agent);
      if (d?.accountId === accountId && Date.now() - d.at < DECLINE_MS) {
        ui.note(`${ui.who} 也碰到了 ${name} 的额度上限；刚才选了不换账号，这一步也算没做成。`, 'warn');
        return 'fail';
      }
      const pending = this.pending.get(agent);
      if (pending) {
        if (!waited) ui.note(`${name} 的额度用完了，正在等你决定换不换账号（${ui.who} 这一步先等着）。`, 'warn');
        waited = true;
        try {
          return await abortable(pending, ui.signal);
        } catch (e) {
          if (ui.signal.aborted) throw e;
          continue; // 问你的那一步被停掉了：这一步自己来问
        }
      }
      const p = this.decide(agent, accountId, hit, ui);
      this.pending.set(agent, p);
      try {
        return await p;
      } finally {
        if (this.pending.get(agent) === p) this.pending.delete(agent);
      }
    }
  }

  private async decide(agent: NativeAgentId, accountId: string, hit: UsageLimit, ui: LimitUi): Promise<LimitDecision> {
    const name = this.host.nameOf(agent);
    const failed = this.find(agent, accountId);
    const label = failed?.name ?? '这个账号';
    const others = this.entry(agent).list.filter((a) => a.id !== accountId);
    const when = hit.resetsAt && hit.resetsAt > Date.now() ? `，预计 ${formatClock(hit.resetsAt)} 恢复` : '';
    // 只有一个账号：不拦着（照常失败，打开了失败转移的话换别的 agent 接手），提醒一下可以加账号
    if (!others.length) {
      ui.note(
        `${name} 的额度用完了${when}。可以在「设置 → Agent 管理」它的卡片上点「登录与 API」再加一个账号，下次额度用完时一键换过去接着做。`,
        'warn',
      );
      return 'fail';
    }
    for (;;) {
      if (ui.signal.aborted) throw new CancelledError();
      const now = this.active(agent);
      if (now && now.id !== accountId) return 'retry';
      const cands = await this.candidates(agent, accountId);
      const e = this.entry(agent);
      if (e.autoSwitch && cands[0]) {
        await this.switchTo(agent, cands[0].id);
        ui.note(`${name} 的「${label}」额度用完了${when}，自动换成「${cands[0].name}」接着做。`, 'warn');
        return 'retry';
      }
      const options: AskOption[] = cands.map((c, i) => ({ id: `switch:${c.id}`, label: `换成「${c.name}」继续`, primary: i === 0 }));
      if (hit.resetsAt && hit.resetsAt > Date.now()) {
        options.push({ id: 'wait', label: `等到 ${formatClock(hit.resetsAt)} 额度恢复后继续`, primary: !cands.length });
      }
      options.push({ id: 'recheck', label: '重新检查账号' });
      options.push({ id: 'fail', label: '不换了，这一步算失败' });
      const lines = [`${ui.who} 这一步没做成：${hit.text}`];
      if (!cands.length) {
        lines.push(
          `别的账号现在都用不了（没登录，或者额度也用完了）。可以在「设置 → Agent 管理」${name} 卡片上的「登录与 API」里登录别的账号、或者加一个新账号，再点「重新检查账号」。`,
        );
      } else {
        lines.push(
          agent === 'claude'
            ? `换过去之后这一步会重新做，之前的对话会复制到新账号接着用${e.lean ? '（较早的、能重新拿到的工具输出不带过去，省新账号的额度；需要时它会重新读取）' : ''}。`
            : `换过去之后这一步会重新做。${name} 接不上原来的会话，会开新会话，把这一步的完整说明和之前做过的操作带过去。`,
        );
      }
      const a = await ui.askUser(`${name} 的「${label}」额度用完了${when}`, options, { detail: lines.join('\n\n') });
      if (a.choice.startsWith('switch:')) {
        const target = this.find(agent, a.choice.slice('switch:'.length));
        if (!target) continue;
        await this.switchTo(agent, target.id);
        ui.note(`换成 ${name} 的「${target.name}」，接着做。`, 'info');
        return 'retry';
      }
      if (a.choice === 'wait' && hit.resetsAt) {
        await this.waitReset(agent, accountId, hit.resetsAt, ui);
        return 'retry';
      }
      if (a.choice === 'recheck') {
        this.forgetLogin(agent);
        continue;
      }
      this.declined.set(agent, { accountId, at: Date.now() });
      return 'fail';
    }
  }

  /** 等到额度恢复（多等一会儿）；你在设置里换了账号就不再等 */
  private async waitReset(agent: NativeAgentId, accountId: string, resetsAt: number, ui: LimitUi): Promise<void> {
    ui.note(`等到 ${formatClock(resetsAt)} ${this.host.nameOf(agent)} 的额度恢复后接着做（可以随时停止；在设置里换了账号也会马上接着做）。`, 'info');
    await new Promise<void>((resolvePromise, reject) => {
      const done = () => {
        clearTimeout(t);
        this.switchWaiters.delete(onSwitch);
        ui.signal.removeEventListener('abort', onAbort);
      };
      const t = setTimeout(
        () => {
          done();
          resolvePromise();
        },
        Math.max(0, resetsAt - Date.now()) + accountTiming.waitExtraMs,
      );
      const onSwitch = () => {
        if (this.active(agent)?.id === accountId) return;
        done();
        resolvePromise();
      };
      const onAbort = () => {
        done();
        reject(new CancelledError());
      };
      this.switchWaiters.add(onSwitch);
      ui.signal.addEventListener('abort', onAbort, { once: true });
    });
    if (this.active(agent)?.id === accountId) await this.update(agent, accountId, { clearLimit: true }).catch(() => undefined);
  }

  // ---------------- 会话跟着账号走（精简交接，见 handoff.ts） ----------------

  /**
   * 接着一个 CLI 会话之前：会话记录在不在现在这个账号的目录里，不在就带过来。
   * - Claude Code：从别的账号复制过来（别的账号里有更新的也是）；打开了「精简上下文」时，较早的、能重新拿到的工具输出换成占位说明。
   * - Codex、Gemini：复制了也不一定接得上。只在别的账号里找得到时返回 resume: false，并把原来的对话整理成一段精简记录
   *   （style：会话窗口、终端、协同运行各用各的样子），调用的地方开新会话、把记录带上。
   * 哪儿都找不到的交给 CLI 自己判断。
   */
  async prepareResume(agent: AgentId, sessionId: string, cwd: string, style: HandoffStyle = 'chat'): Promise<CarryResult> {
    await this.load();
    if (!isNative(agent) || this.list(agent).length < 2) return { resume: true };
    const active = this.active(agent);
    if (!active) return { resume: true };
    const lean = this.entry(agent).lean;
    if (agent === 'claude') return this.carryClaude(sessionId, cwd, active, lean, style);
    const base = await this.host.baseEnv(agent);
    const here = await findSessionFile({ home: this.home, env: { ...base, ...this.envOf(agent, active.id) } }, agent, sessionId, cwd, []).catch(() => undefined);
    if (here) return { resume: true };
    for (const a of this.list(agent)) {
      if (a.id === active.id) continue;
      const there = await findSessionFile({ home: this.home, env: { ...base, ...this.envOf(agent, a.id) } }, agent, sessionId, cwd, []).catch(() => undefined);
      if (!there) continue;
      const handoff = await this.handoffFrom(agent, there, style, !lean).catch(() => undefined);
      return { resume: false, from: a.name, to: active.name, ...(handoff ? { handoff } : {}) };
    }
    return { resume: true };
  }

  /** 把一个会话文件里的对话整理成精简记录 */
  private async handoffFrom(agent: NativeAgentId, file: string, style: HandoffStyle, full: boolean): Promise<CarryResult['handoff']> {
    const t = await readTranscript(agent, file, { max: Infinity });
    return buildHandoff(t.messages, style, full);
  }

  /** Claude Code 的会话文件：<配置目录>/projects/<路径改成的文件夹名>/<编号>.jsonl（旁边可能还有同名文件夹） */
  private async claudeFile(root: string, sessionId: string, cwd: string): Promise<{ file: string; mtime: number } | undefined> {
    const name = `${sessionId}.jsonl`;
    const direct = join(root, 'projects', claudeSlug(cwd), name);
    const st = await stat(direct).catch(() => undefined);
    if (st?.isFile()) return { file: direct, mtime: st.mtimeMs };
    const dirs = await readdir(join(root, 'projects')).catch(() => [] as string[]);
    for (const d of dirs) {
      const f = join(root, 'projects', d, name);
      const s = await stat(f).catch(() => undefined);
      if (s?.isFile()) return { file: f, mtime: s.mtimeMs };
    }
    return undefined;
  }

  private async carryClaude(sessionId: string, cwd: string, active: AgentAccount, lean: boolean, style: HandoffStyle): Promise<CarryResult> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return { resume: true };
    const roots = new Map<string, string>();
    for (const a of this.list('claude')) roots.set(a.id, resolve(await this.dirOf('claude', a.id)));
    const target = roots.get(active.id);
    if (!target) return { resume: true };
    let newest: { file: string; mtime: number; root: string } | undefined;
    for (const root of new Set(roots.values())) {
      const f = await this.claudeFile(root, sessionId, cwd);
      if (f && (!newest || f.mtime > newest.mtime)) newest = { ...f, root };
    }
    if (!newest) return { resume: true }; // 哪个账号里都没找到：交给 CLI 自己判断
    if (newest.root === target) return { resume: true };
    const fromId = [...roots].find(([, r]) => r === newest.root)?.[0];
    const from = this.list('claude').find((a) => a.id === fromId)?.name;
    const names = { ...(from ? { from } : {}), to: active.name };
    const rel = relative(newest.root, newest.file);
    const dest = join(target, rel);
    try {
      await mkdir(join(dest, '..'), { recursive: true });
      let stats: CarryStats | undefined;
      if (lean) {
        const t = trimClaudeSession(await readFile(newest.file, 'utf8'));
        await writeFile(dest, t.text, { mode: 0o600 });
        await chmod(dest, 0o600).catch(() => undefined);
        if (t.stats.masked) stats = t.stats;
      } else await cp(newest.file, dest, { force: true });
      // 子代理、存到文件里的大段工具结果放在旁边的同名文件夹里
      const side = newest.file.replace(/\.jsonl$/, '');
      if (existsSync(side)) await cp(side, dest.replace(/\.jsonl$/, ''), { recursive: true, force: true });
      return { resume: true, ...names, ...(stats ? { stats } : {}) };
    } catch {
      // 复制不过去：开新会话，带上整理过的记录
      const handoff = await this.handoffFrom('claude', newest.file, style, !lean).catch(() => undefined);
      return { resume: false, ...names, ...(handoff ? { handoff } : {}) };
    }
  }
}

/** 等一个 promise，停止时不再等（promise 本身不受影响） */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => reject(new CancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
