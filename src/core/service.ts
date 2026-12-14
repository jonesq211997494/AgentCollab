// 应用服务：管理协作运行的生命周期、事件流、持久化与 agent 检测。
// Electron 主进程和网页调试服务器共用这一层；界面通过 CollabApi 调用它，并订阅 'push' 消息。
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  DEFAULT_BUDGET_POLICY,
  TEAM_PRESETS,
  type AttachmentUpload,
  type AutomationJob,
  type AutomationJobInput,
  type AutomationPreview,
  type ReviewSnapshot,
  type ReviewAction,
  type AutomationRunRecord,
  type BudgetStatus,
  type CageNodeStatus,
  type CheckpointRecord,
  type DocSearchResult,
  type ExportReportResult,
  type ExtractedArtifact,
  type GitDeliveryResult,
  type InboxItem,
  type PreviewUrlHint,
  type RemoteServerConfig,
  type RemoteServerStatus,
  type SavedAttachment,
  type SlashPromptTemplate,
  type SummaryHandoffResult,
  type TeamPresetId,
  type WeComBotConfigPatch,
  type WeComBotStatus,
  type WorkbenchGroupMeta,
  type WorkspaceDiffResult,
  type WorkspaceFileItem,
  type WorkspaceRule,
} from '../shared/workbench';
import {
  BUILTIN_AGENTS,
  NATIVE_API_FIELDS,
  NATIVE_LOGINS,
  NATIVE_LOGOUT,
  NATIVE_PACKAGES,
  NATIVE_TERMINAL_LOGIN,
  agentMeta,
  isNativeAgent,
} from '../shared/agents';
import { joinArgs, quoteArg } from '../shared/args';
import type { CliAttach, CliHistoryList, CliHistoryQuery, CliTranscript, CliWindow, CliWindowInput, CliWindowPatch } from '../shared/cli';
import { MAX_GROUP_MEMBERS, REPORTER_ALIASES, bestRole, defaultGroupOptions, groupOptionDefs, isGroupStyle, isLedStyle, memberNames, roleCandidate } from '../shared/groups';
import { normalizeCeoConfig } from '../shared/ceo';
import { normalizeMemorySettings } from '../shared/memory';
import { GROWTH_PID_PREFIX, normalizeGrowthSettings } from '../shared/staff';
import { FIX_ROUNDS, OVERSIGHT_NAMES, PEEK_MIN, PLANNER_NAME, SUPERVISOR_NAME } from '../shared/oversight';
import { MODE_MAP, defaultOptions, type OptionDef } from '../shared/modes';
import {
  NATIVE_AGENT_IDS,
  type AccountInput,
  type AccountPatch,
  type AcpRegistryView,
  type AddAgentInput,
  type AgentAccountsInfo,
  type AgentAuthInfo,
  type AgentId,
  type AgentStatus,
  type CeoConfig,
  type CeoDetail,
  type CeoSummary,
  type CollabApi,
  type CustomAgentDef,
  type CustomAgentInput,
  type Employee,
  type EmployeeInput,
  type EmployeePatch,
  type FolderInfo,
  type GroupBlueprint,
  type GroupConfig,
  type GroupDetail,
  type GroupMember,
  type GroupReporter,
  type PlannerConfig,
  type SupervisorConfig,
  type GroupStyle,
  type MessageSource,
  type GroupSummary,
  type KnowledgeInput,
  type Lesson,
  type LessonInput,
  type LoginEvent,
  type LoginMethod,
  type ModeId,
  type NativeAgentId,
  type NativeCandidate,
  type PushMessage,
  type RunConfig,
  type RunEvent,
  type RunEventBody,
  type RunStatus,
  type RunSummary,
  type Settings,
  type SettingsPatch,
} from '../shared/types';
import { AccountManager } from './accounts';
import { DRIVERS } from './agents';
import { argsFor, commandFor, startAcpLogin } from './agents/acp';
import { customDriver, newCustomId, normalizeCustomAgent } from './agents/custom';
import { findLocalAcp } from './agents/local';
import { AcpRegistry, installBinary, planInstall, registryView, removeInstall, type FetchFn } from './agents/registry';
import type { AgentDriver } from './agents/types';
import { CliManager } from './cli/manager';
import { RunContext, type AccountHooks } from './engine/context';
import { mergeDelta } from './engine/events';
import { findNpm, getAgentEnv, npmGlobalDirs, resetAgentEnvCache } from './env';
import { inspectRepo } from './git';
import { GroupRuntime, type GroupHost, type GroupPolicies } from './group/runtime';
import { CeoRuntime, type CeoHost, type CeoSnapshot, type CeoTeamInput, type CeoTeamView } from './ceo';
import { LessonStore, TaskMemory } from './memory';
import { EmployeeStore } from './staff';
import { DOCS_DIR, Oversight, prepareDocsDir, runWithOversight } from './oversight';
import { modeFlow, modeOwnerHint, resolveRole, taskLanguage } from './oversight/team';
import { MODE_RUNNERS } from './modes';
import { runLoginCommand, type LoginHandle, type LoginSink } from './login';
import { desktopAuthorizeLink, desktopTuning, redirectsToLocalhost, type ClaudeDesktopHost } from './desktop';
import { runProcess, which } from './process';
import { SecretStore, plainBox, redactDeep, redactText, type SecretBox } from './secrets';
import { CeoStore, GroupStore, RunStore, loadSettings, saveSettings, type GroupRecord } from './store';
import { CancelledError, errorMessage, newId, sleep, tailLines } from './util';
import { CheckpointManager } from './diff';
import { listWorkspaceFiles, loadSlashPrompts, saveAttachment } from './workspace/files';
import { buildSummaryHandoff, exportGroupReport } from './export';
import { deleteWorkspaceRule, formatRulesForPrompt, loadWorkspaceRules, saveWorkspaceRule } from './rules';
import { evaluateBudget, groupUsage, normalizeBudgetPolicy, normalizeGuardrailPolicy, WorkbenchPolicyStore } from './budget';
import { extractArtifactsFromEvents, saveArtifactToFile } from './artifacts';
import { detectCageStatus, isCageAcp } from './cage/status';
import { LocalDocIndex } from './search/docs';
import { AutomationManager, type AutomationExecContext } from './automation';
import { RemoteControlServer } from './remote/server';
import { openInApp, type ExternalApp } from './launch';
import { WeComBridge } from './wecom/bridge';
import { collectInboxItems } from './inbox';

interface ActiveRun {
  summary: RunSummary;
  controller: AbortController;
  /** 已经发出的事件（供界面中途打开时补齐） */
  events: RunEvent[];
  /** 尚未发出的事件（文本增量会在这里合并） */
  buffer: RunEventBody[];
  seq: number;
  timer?: NodeJS.Timeout;
  waiters: Map<string, (a: { choice: string; note?: string }) => void>;
  done?: Promise<void>;
  /** 这次运行用到的 agent 的密钥：事件发出去之前从里面抹掉 */
  secrets: string[];
}

export interface ServiceOptions {
  dataDir: string;
  /** 测试时可注入 driver（没注入的自定义 agent 按定义创建） */
  drivers?: Partial<Record<AgentId, AgentDriver>>;
  /** 下载 ACP 目录和 agent 用的 fetch（Electron 里传 net.fetch，走系统代理） */
  fetch?: FetchFn;
  /** ACP 目录的地址（测试时换成本地文件） */
  registrySource?: () => string;
  /** 一键安装用的 npm（测试时换成假的；不传就用环境变量 AGENT_COLLAB_NPM 或 PATH 里的 npm） */
  npm?: string;
  /** 加密「登录与 API」里的密钥（桌面版用 Electron 的 safeStorage；不传就明文保存） */
  secretBox?: () => SecretBox;
  /** 文本增量的合并发送间隔 */
  flushMs?: number;
  /** 「CLI」一栏找三家会话文件用的用户目录（测试时换成临时目录） */
  cliHome?: string;
  /** 「用 Claude 桌面端授权」：认出桌面端、交给它打开授权页（桌面版、网页版传；不传就没有这种登录方式） */
  claudeDesktop?: ClaudeDesktopHost;
  /** 远程控制面服务静态前端目录（Electron 打包后指向 out/renderer） */
  staticDir?: string;
}

/** 登录最多等这么久（在浏览器里慢慢操作也够用） */
const LOGIN_TIMEOUT = 15 * 60_000;

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const PERMISSIONS = ['read', 'edit', 'full'] as const;
/** 成员编号：界面生成的（字母数字），不能和汇报员、负责人（主持）、你等的编号撞上 */
const MEMBER_ID = /^[A-Za-z0-9_-]{1,40}$/;
const RESERVED_IDS = new Set(['reporter', 'coordinator', 'planner', 'supervisor', 'recorder', 'chooser', 'user', 'system', 'ceo']);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const sameName = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();

async function openExternalUrlSafe(url: string): Promise<{ ok: boolean; error?: string }> {
  if (process.versions.electron) {
    try {
      const mod = await import('electron');
      const electronShell =
        mod?.shell ?? (mod as unknown as { default?: { shell?: { openExternal?: (u: string) => Promise<void> } } })?.default?.shell;
      if (electronShell && typeof electronShell.openExternal === 'function') {
        await electronShell.openExternal(url);
        return { ok: true };
      }
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return { ok: true };
  }
  try {
    const [cmd, args] =
      process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : process.platform === 'darwin'
          ? ['open', [url]]
          : ['xdg-open', [url]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/** 按选项定义整理：数字限制在范围内，没填的用默认值 */
function normalizeOptions(defs: OptionDef[], input: unknown): Record<string, unknown> {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    const v = src[d.key];
    if (d.type === 'number') {
      const n = typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
      out[d.key] = Number.isFinite(n) ? clamp(Math.round(n), d.min ?? -Infinity, d.max ?? Infinity) : d.default;
    } else if (d.type === 'boolean') out[d.key] = typeof v === 'boolean' ? v : d.default;
    else out[d.key] = typeof v === 'string' ? v.trim().slice(0, 2000) : d.default;
    if (d.required && !String(out[d.key] ?? '').trim()) throw new Error(`请填写「${d.label}」`);
  }
  return out;
}

/** 列表里用的概要（去掉配置和运行状态） */
function groupSummary(r: GroupRecord): GroupSummary {
  const { config: _config, state: _state, ...rest } = r;
  return { ...rest };
}

/** npm 安装失败时的说明：最后几行输出，加上常见原因的提示 */
function installFailure(name: string, pkg: string, tail: string[]): string {
  const out = tail.join('\n');
  const lines = [`安装 ${name} 失败`, out.split('\n').slice(-6).join('\n')];
  if (/EACCES|EPERM|permission denied/i.test(out)) {
    lines.push(`npm 的全局目录没有写入权限。可以在终端里自己运行 sudo npm install -g ${pkg}，或者按 npm 文档把全局目录改到你的用户目录下，然后回来点「重新检测」。`);
  } else if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|network|proxy/i.test(out)) {
    lines.push('连不上 npm 仓库。请检查网络和代理设置（npm config get proxy）；国内网络可以换镜像：npm config set registry https://registry.npmmirror.com');
  }
  return lines.filter(Boolean).join('\n');
}

export class AppService extends EventEmitter implements CollabApi {
  readonly dataDir: string;
  private readonly store: RunStore;
  private readonly drivers: Partial<Record<AgentId, AgentDriver>>;
  private readonly flushMs: number;
  private readonly fetchFn: FetchFn;
  private readonly registry: AcpRegistry;
  private settings!: Settings;
  private readonly active = new Map<string, ActiveRun>();
  /** 各 agent 的检测结果：进行中的和已完成的 */
  private readonly statusPromises = new Map<AgentId, Promise<AgentStatus>>();
  private readonly statusCache = new Map<AgentId, AgentStatus>();
  /** 正在从目录添加或者正在一键安装的 agent（防止重复点击） */
  private readonly installing = new Set<string>();
  private readonly npmPath?: string;
  private readonly secrets: SecretStore;
  /** 正在进行的登录 */
  private readonly logins = new Map<string, { agent: AgentId; handle: LoginHandle }>();
  /** 「用 Claude 桌面端授权」用的：认出桌面端、交给它打开链接 */
  private readonly claudeDesktop?: ClaudeDesktopHost;
  /** 桌面端装没装（查一次记一会儿） */
  private desktopCheck?: { at: number; result: Promise<boolean> };
  /** ACP agent 上次检测时报告的登录方式（重新检测期间也能用） */
  private readonly lastAuthMethods = new Map<AgentId, NonNullable<AgentStatus['authMethods']>>();
  private readonly groupStore: GroupStore;
  /** 打开过的项目组（用到时才从磁盘读出来） */
  private readonly groups = new Map<string, GroupRuntime>();
  private readonly groupLoads = new Map<string, Promise<GroupRuntime | undefined>>();
  private readonly groupHost: GroupHost;
  /** CEO（整个公司只有一个；启动时读出来） */
  private readonly ceoStore: CeoStore;
  private ceo?: CeoRuntime;
  private readonly ceoHost: CeoHost;
  /** 错误记忆（所有项目共用） */
  private readonly lessons: LessonStore;
  /** 员工名册（所有项目组共用） */
  private readonly staff: EmployeeStore;
  /** 「CLI」一栏的窗口 */
  private readonly cli: CliManager;
  /** 一个 CLI 登录的几个账号（额度用完时换着用） */
  private readonly accounts: AccountManager;
  /** 给运行上下文用的账号接口 */
  private readonly accountHooks: AccountHooks;
  /** V1/V2/V3 通用工作台子系统 */
  private readonly checkpoints: CheckpointManager;
  private readonly wbPolicies: WorkbenchPolicyStore;
  private readonly docIndex: LocalDocIndex;
  private readonly automations: AutomationManager;
  private readonly remoteServer: RemoteControlServer;
  private readonly wecomBridge: WeComBridge;
  private shuttingDown = false;
  private ready?: Promise<void>;

  constructor(o: ServiceOptions) {
    super();
    this.dataDir = o.dataDir;
    this.store = new RunStore(o.dataDir);
    this.groupStore = new GroupStore(o.dataDir);
    this.ceoStore = new CeoStore(o.dataDir);
    this.drivers = o.drivers ?? DRIVERS;
    this.flushMs = o.flushMs ?? 60;
    this.fetchFn = o.fetch ?? ((url, init) => fetch(url, init));
    this.registry = new AcpRegistry(o.dataDir, this.fetchFn, o.registrySource);
    this.npmPath = o.npm;
    this.claudeDesktop = o.claudeDesktop;
    this.secrets = new SecretStore(o.dataDir, o.secretBox ?? (() => plainBox));
    this.lessons = LessonStore.at(o.dataDir, (lessons, added) => this.push({ kind: 'lessons', lessons, added }));
    this.staff = EmployeeStore.at(o.dataDir, (employees, levelUps) => this.push({ kind: 'employees', employees, ...(levelUps ? { levelUps } : {}) }));
    this.accounts = new AccountManager(o.dataDir, {
      // 查各账号登录了没有：不带「登录与 API」里的 API Key（带了的话每个账号都显示能用）
      baseEnv: () => getAgentEnv(),
      loginCheck: async (agent, env) => {
        const d = this.driverFor(agent);
        if (!d) return null;
        const st = await d.detect(env, this.settings.agents[agent] ?? {});
        return st.installed ? (st.loggedIn ?? null) : null;
      },
      nameOf: (agent) => this.nameOf(agent),
      changed: (info, activeChanged) => {
        this.push({ kind: 'accounts', info });
        // 换了账号：这个 agent 的状态（登录了没有）跟着变，重新检测
        if (activeChanged) {
          this.forgetStatus(info.agent);
          void getAgentEnv().then((env) => this.detect(info.agent, env));
        }
      },
      ...(o.cliHome ? { home: o.cliHome } : {}),
    });
    this.accountHooks = {
      current: (agent) => this.accounts.current(agent),
      onLimit: (agent, accountId, hit, ui) => this.accounts.onLimit(agent, accountId, hit, ui),
      prepareResume: (agent, sessionId, cwd, style) => this.accounts.prepareResume(agent, sessionId, cwd, style),
    };
    this.groupHost = {
      rulesFor: async (cwd, text) => {
        const refs = [...text.matchAll(/(?:^|\s)#([^\s#]+)/g)].map(m => m[1]);
        const matched = (await loadWorkspaceRules(cwd, refs)).filter(r => r.matched && r.body);
        return matched.length ? formatRulesForPrompt(matched, 3000).trim() : '';
      },
      limited: id => {
        const account = this.accounts.active(id);
        return !!account && this.accounts.isLimited(account);
      },
      policies: (groupId) => this.groupPolicies(groupId),
      settings: () => this.settings,
      drivers: () => this.currentDrivers(),
      agentEnv: (ids) => this.agentEnvFor(ids),
      accounts: this.accountHooks,
      secretValues: (ids) => this.secrets.secretValues(ids),
      statuses: () => this.knownStatuses(),
      env: () => getAgentEnv(),
      // 项目组的动静 CEO 也要知道（它交下去的任务做完了没有）
      push: (m) => {
        this.push(m);
        this.ceo?.observeGroup(m);
      },
      store: this.groupStore,
      lessons: this.lessons,
      staff: this.staff,
      worktreeBase: () => this.settings.worktreeDir || join(this.dataDir, 'worktrees'),
      checkAgents: (ids) => this.checkAgentsUsable(ids),
      knownAgent: (id) => this.agentIds().includes(id),
      nameOf: (id) => this.nameOf(id),
      flushMs: this.flushMs,
    };
    this.ceoHost = {
      settings: () => this.settings,
      drivers: () => this.currentDrivers(),
      agentEnv: (ids) => this.agentEnvFor(ids),
      accounts: this.accountHooks,
      secretValues: (ids) => this.secrets.secretValues(ids),
      statuses: () => this.knownStatuses(),
      env: () => getAgentEnv(),
      push: (m) => this.push(m),
      store: this.ceoStore,
      checkAgents: (ids) => this.checkAgentsUsable(ids),
      nameOf: (id) => this.nameOf(id),
      worktreeBase: () => this.settings.worktreeDir || join(this.dataDir, 'worktrees'),
      staff: () => this.staff.list(),
      teams: () => this.ceoTeams(),
      snapshot: () => this.ceoSnapshot(),
      ops: {
        hire: async (input) => {
          if (typeof input.agent !== 'string' || !input.agent) throw new Error('请选择新员工用哪个 agent 干活');
          this.requireKnownAgent(input.agent, '新员工');
          this.checkNotCeoName(input.name);
          return this.staff.create(input);
        },
        updateEmployee: (id, patch) => this.updateEmployee(id, patch),
        fire: (id) => this.fireEmployee(id),
        createTeam: (input) => this.createCeoTeam(input),
        addToTeam: (groupId, ids) => this.addToTeam(groupId, ids),
        removeFromTeam: async (groupId, employeeId) => {
          const rt = await this.group(groupId);
          if (rt.running) throw new Error(`「${rt.config.name}」正在做任务，等它做完再调人`);
          await this.removeMember(rt, employeeId);
        },
        assign: async (groupId, task, style, from) => {
          const rt = await this.group(groupId);
          const msgId = await this.dispatchGroup(rt, task, { style, from });
          return { msgId, trace: rt.trace(msgId) };
        },
        trace: async (groupId, msgIds) => {
          const rt = await this.loadGroup(groupId);
          return rt ? new Map(msgIds.map((id) => [id, rt.trace(id)] as const)) : undefined;
        },
        teamBrief: async (groupId) => (await this.group(groupId)).brief(),
      },
      flushMs: this.flushMs,
    };
    this.cli = new CliManager(o.dataDir, {
      settings: () => this.settings,
      push: (m) => this.push(m),
      requireKnownAgent: (id) => this.requireKnownAgent(id),
      checkAgentsUsable: (ids) => this.checkAgentsUsable(ids),
      driverFor: (id) => this.driverFor(id),
      nameOf: (id) => this.nameOf(id),
      agentEnv: async (id) => this.envFor(id, await getAgentEnv()),
      prepareResume: (id, sessionId, cwd, style) => this.accounts.prepareResume(id, sessionId, cwd, style).catch(() => ({ resume: true })),
      accountOf: (id) => this.accounts.current(id),
      onChatLimit: (id, accountId, limit) => this.accounts.autoNext(id, accountId, limit),
      secretValues: (ids) => this.secrets.secretValues(ids),
      nativeCommand: (id) => this.nativeCommand(id),
      inspectFolder: (p) => this.inspectFolder(p),
      flushMs: this.flushMs,
      ...(o.cliHome ? { home: o.cliHome } : {}),
    });
    this.checkpoints = new CheckpointManager(o.dataDir);
    this.wbPolicies = new WorkbenchPolicyStore(o.dataDir);
    this.docIndex = new LocalDocIndex();
    this.automations = new AutomationManager(o.dataDir, {
      // 跑的时候按项目组现在的文件夹来（建巡检后改过文件夹也不会跑错地方）
      resolveCwd: async (job) => {
        if (job.targetKind !== 'group') return undefined;
        if (!job.targetId) throw new Error('这个巡检没有指定项目组');
        const rt = await this.loadGroup(job.targetId);
        if (!rt) throw new Error('目标项目组已经被删除了，请修改或删除这个巡检');
        return rt.config.cwd;
      },
      execute: (job, workdir, ctx) => this.runAutomation(job, workdir, ctx),
      onChange: () => this.push({ kind: 'automations' }),
    });
    this.wecomBridge = new WeComBridge(o.dataDir, {
      listGroups: () => this.listGroups(),
      getGroup: id => this.getGroup(id),
      nameOf: id => this.nameOf(id),
      sendGroupMessage: (id, text, mentions) => this.sendGroupMessage(id, text, mentions),
      cancelGroupTask: id => this.cancelGroupTask(id),
      answerGroup: async () => { throw new Error('请使用绑定会话的一次性审批编号，或在本机回答'); },
      answerApproval: async (id, task, ask, choice) => {
        const rt = this.groups.get(id);
        if (!rt) throw new Error('该任务已结束');
        rt.answerApproval(task, ask, choice);
      },
      requestGroupReport: id => this.requestGroupReport(id),
      getCageStatus: cwd => this.wbGetCageStatus(cwd),
      subscribePush: fn => {
        this.on('push', fn);
        return () => this.off('push', fn);
      },
      onStatusChange: status => this.push({ kind: 'wecomStatus', status }),
    });
    this.remoteServer = new RemoteControlServer({
      dataDir: o.dataDir,
      staticDir: o.staticDir,
      apiHandler: async (method, args) => {
        const fn = this[method as keyof CollabApi] as (...a: unknown[]) => Promise<unknown>;
        if (typeof fn !== 'function') throw new Error(`未知的方法：${method}`);
        return fn.apply(this, args);
      },
      subscribePush: (fn) => {
        this.on('push', fn);
        return () => this.off('push', fn);
      },
    });
  }

  /** 加载设置；把上次应用退出时还在运行的记录（和项目组里的任务）标记为「已中断」 */
  init(): Promise<void> {
    this.ready ??= (async () => {
      this.settings = await loadSettings(this.dataDir);
      await this.secrets.load();
      await this.accounts.load();
      await this.store.init();
      for (const s of await this.store.list()) {
        if (s.status === 'running' || s.status === 'waiting') {
          await this.store.saveSummary({ ...s, status: 'interrupted', error: '应用在运行过程中被关闭', updatedAt: Date.now() });
        }
      }
      await this.groupStore.init();
      await this.staff.load();
      for (const r of await this.groupStore.list()) {
        if (r.status !== 'idle' || r.state?.openTask) await this.loadGroup(r.id);
      }
      await this.migrateStaff();
      await this.ceoStore.init();
      this.ceo = await CeoRuntime.load(this.ceoHost);
      // 上次关掉时交给项目组、还没做完的任务：记下结果（不再处理）
      await this.ceo.reconcileAll().catch((e) => console.error('[ceo] 核对交下去的任务失败', e));
      await this.cli.init();
      this.automations.startScheduler(60_000);
      if (this.remoteServer.getConfig().enabled) {
        await this.remoteServer.start().catch((e) => console.error('[remote] 自动启动远程控制面失败', e));
      }
      const wecom = this.wecomBridge.getStatus();
      if (!this.shuttingDown && wecom.enabled && wecom.botId && wecom.hasSecret) this.wecomBridge.start();
    })();
    return this.ready;
  }

  private push(msg: PushMessage): void {
    this.emit('push', msg);
  }

  // ---------------- agents ----------------

  /** 你添加的 agent（原生适配的、ACP / 命令行的），加上演示用的 mock（界面上按设置决定显示不显示） */
  private agentIds(): AgentId[] {
    return [...this.settings.nativeAgents, 'mock', ...this.settings.customAgents.map((d) => d.id)];
  }

  private nameOf(id: AgentId): string {
    return agentMeta(id, this.settings.customAgents).name;
  }

  /** 有正在进行的协作（或者项目组里正在做的事）在用这个 agent */
  private inUse(id: AgentId): boolean {
    return (
      [...this.active.values()].some((r) => r.summary.participants.some((p) => p.agent === id)) ||
      [...this.groups.values()].some((g) => g.busy && g.usesAgent(id)) ||
      Boolean(this.ceo?.running && this.ceo.usesAgent(id)) ||
      this.cli.usesAgent(id)
    );
  }

  /** 现在能用的 driver（开始一次运行或者一个任务时固定下来，中途改了 agent 的定义不影响它） */
  private currentDrivers(): Record<AgentId, AgentDriver> {
    const drivers: Record<AgentId, AgentDriver> = {};
    for (const a of this.agentIds()) {
      const d = this.driverFor(a);
      if (d) drivers[a] = d;
    }
    return drivers;
  }

  /**
   * 调用 agent 时要加的变量：「登录与 API」里设置的（开始时取好，只传给它自己），
   * 加上现在用的账号的配置目录（每一步调用时现取：换了账号，下一步就用新的）
   */
  private agentEnvFor(ids: AgentId[]): (agent: AgentId) => Record<string, string> {
    const secrets: Record<AgentId, Record<string, string>> = {};
    for (const a of ids) {
      const v = this.secrets.values(a);
      if (Object.keys(v).length) secrets[a] = v;
    }
    return (agent) => ({ ...(secrets[agent] ?? {}), ...this.accounts.env(agent) });
  }

  /** 这个 agent 添加了没有；没有就抛出说明 */
  private requireKnownAgent(id: AgentId, who = ''): void {
    if (this.agentIds().includes(id)) return;
    const prefix = who ? `${who}用的 ` : '';
    throw new Error(
      isNativeAgent(id)
        ? `${prefix}${BUILTIN_AGENTS[id].name} 还没有添加。请先在「设置 → Agent 管理」添加它`
        : `${prefix}agent 不存在：${String(id)}（可能已经被删除）`,
    );
  }

  /**
   * 这些 agent 现在能不能用：添加了、装好了。不能用时抛出说明（怎么装、去哪儿改）。
   * 返回检测时显示还没登录的那些（调用可能失败，提醒一下）。
   */
  private async checkAgentsUsable(ids: AgentId[]): Promise<AgentId[]> {
    const list = [...new Set(ids)];
    for (const id of list) this.requireKnownAgent(id);
    const statuses = await this.getAgents().catch(() => undefined);
    const notLoggedIn: AgentId[] = [];
    for (const id of list) {
      const s = statuses?.find((x) => x.id === id);
      if (!s) continue;
      if (s.loggedIn === false) notLoggedIn.push(id);
      if (s.installed) continue;
      const m = agentMeta(id, this.settings.customAgents);
      if (isNativeAgent(id)) throw new Error(`${m.name} 未安装或找不到可执行文件。可以在「设置 → Agent 管理」一键安装（${m.install}）`);
      throw new Error(`${m.name} 现在用不了：${s.detail ?? '启动失败'}。请在「设置 → Agent 管理」检查它的设置。`);
    }
    return notLoggedIn;
  }

  private driverFor(id: AgentId): AgentDriver | undefined {
    const injected = this.drivers[id];
    if (injected) return injected;
    const def = this.settings.customAgents.find((d) => d.id === id);
    if (!def) return undefined;
    const extra = this.secrets.values(id);
    return customDriver(Object.keys(extra).length ? { ...def, env: { ...(def.env ?? {}), ...extra } } : def);
  }

  /** 这个 agent 运行时的环境：基础环境加上「登录与 API」里设置的变量，再加上现在用的账号的配置目录 */
  private envFor(id: AgentId, base: NodeJS.ProcessEnv, withAccount = true): NodeJS.ProcessEnv {
    const extra = { ...this.secrets.values(id), ...(withAccount ? this.accounts.env(id) : {}) };
    return Object.keys(extra).length ? { ...base, ...extra } : base;
  }

  async getAgents(refresh = false): Promise<AgentStatus[]> {
    await this.init();
    if (refresh) {
      resetAgentEnvCache();
      this.statusPromises.clear();
    }
    const env = await getAgentEnv();
    return Promise.all(this.agentIds().map((id) => this.detect(id, env)));
  }

  /** 检测一个 agent；结果缓存起来，改了它的设置或定义时才重新检测 */
  private detect(id: AgentId, env: NodeJS.ProcessEnv): Promise<AgentStatus> {
    const cached = this.statusPromises.get(id);
    if (cached) return cached;
    const driver = this.driverFor(id);
    const p: Promise<AgentStatus> = (
      driver
        ? driver.detect(this.envFor(id, env), this.settings.agents[id] ?? {})
        : Promise.resolve<AgentStatus>({ id, installed: false, detail: '未知的 agent' })
    )
      .catch((e): AgentStatus => ({ id, installed: false, detail: errorMessage(e) }))
      .then((r) => {
        const s: AgentStatus = { ...r, id, ...(this.secrets.hasSecrets(id) ? { apiConfigured: true } : {}) };
        if (r.authMethods) this.lastAuthMethods.set(id, r.authMethods);
        if (this.statusPromises.get(id) === p) {
          this.statusCache.set(id, s);
          this.push({ kind: 'agentStatus', status: s });
        }
        return s;
      });
    this.statusPromises.set(id, p);
    return p;
  }

  private forgetStatus(id: AgentId): void {
    this.statusPromises.delete(id);
    this.statusCache.delete(id);
  }

  /** 已经检测完的结果（不等待正在进行的检测） */
  private knownStatuses(): AgentStatus[] {
    return this.agentIds()
      .map((id) => this.statusCache.get(id))
      .filter((s): s is AgentStatus => Boolean(s));
  }

  // ---------------- 自己添加的 agent ----------------

  async getAcpRegistry(refresh = false): Promise<AcpRegistryView> {
    await this.init();
    const r = await this.registry.get(refresh);
    const env = await getAgentEnv();
    const npm = npmGlobalDirs(env);
    return registryView(r.data, env, this.settings.customAgents, { error: r.error, stale: r.stale }, (e) => findLocalAcp(e, env, npm));
  }

  /** 原生适配的三家在本机的情况（没添加的也检测，好让你知道装了没有） */
  async scanNativeAgents(refresh = false): Promise<NativeCandidate[]> {
    await this.init();
    if (refresh) {
      resetAgentEnvCache();
      for (const id of NATIVE_AGENT_IDS) this.forgetStatus(id);
    }
    const env = await getAgentEnv();
    return Promise.all(
      NATIVE_AGENT_IDS.map(async (id) => ({
        id,
        status: await this.detect(id, env),
        added: this.settings.nativeAgents.includes(id),
        install: BUILTIN_AGENTS[id].install,
      })),
    );
  }

  async addAgent(input: AddAgentInput): Promise<Settings> {
    await this.init();
    if (input?.source === 'native') return this.addNative(input.id, input.path);
    let def: CustomAgentDef;
    if (input?.source === 'registry') def = await this.defFromRegistry(String(input.registryId ?? ''), input.useLocal === true);
    else if (input?.source === 'manual') {
      const n = normalizeCustomAgent(input.def);
      def = { ...n, id: newCustomId(n.name, this.agentIds()) };
    } else throw new Error('不认识的添加方式');
    const regId = def.registry?.id;
    if (regId && this.settings.customAgents.some((d) => d.registry?.id === regId)) {
      await removeInstall(this.dataDir, def.registry?.installDir).catch(() => undefined);
      throw new Error(`${def.name} 已经添加过了`);
    }
    if (this.agentIds().includes(def.id)) def.id = newCustomId(def.name, this.agentIds());
    return this.updateCustomAgents((list) => [...list, def], def.id);
  }

  /** 按目录条目生成定义；useLocal 时用本机装好的程序，否则按 npx / uvx / 下载程序（下载在这里完成） */
  private async defFromRegistry(registryId: string, useLocal: boolean): Promise<CustomAgentDef> {
    if (this.settings.customAgents.some((d) => d.registry?.id === registryId)) throw new Error('这个 agent 已经添加过了');
    if (this.installing.has(registryId)) throw new Error('正在添加这个 agent，请稍等');
    this.installing.add(registryId);
    try {
      const e = await this.registry.find(registryId);
      if (!e) throw new Error(`ACP 目录里没有「${registryId}」`);
      const env = await getAgentEnv();
      const info = {
        name: e.name,
        kind: 'acp' as const,
        ...(e.description ? { description: e.description } : {}),
        ...(e.icon ? { icon: e.icon } : {}),
        ...(e.website ? { website: e.website } : {}),
      };
      if (useLocal) {
        const local = findLocalAcp(e, env, npmGlobalDirs(env));
        if (!local) throw new Error(`本机没有找到 ${e.name}（可能已经卸载了），可以改用目录里的方式添加`);
        return {
          id: newCustomId(e.id, this.agentIds()),
          ...info,
          command: local.command,
          args: local.args,
          ...(Object.keys(local.env).length ? { env: local.env } : {}),
          registry: { id: e.id, version: local.version ?? '', via: 'local' },
        };
      }
      const plan = planInstall(e, env);
      if ('unavailable' in plan) throw new Error(`${e.name} 在这台电脑上用不了：${plan.unavailable}`);
      let command: string;
      let installDir: string | undefined;
      if (plan.via === 'binary') {
        const r = await installBinary(this.dataDir, e, plan.dist, env, this.fetchFn);
        command = r.command;
        installDir = r.installDir;
      } else command = plan.command;
      return {
        id: newCustomId(e.id, this.agentIds()),
        ...info,
        command,
        args: plan.args,
        ...(Object.keys(plan.env).length ? { env: plan.env } : {}),
        registry: { id: e.id, version: e.version, via: plan.via, ...(installDir ? { installDir } : {}) },
      };
    } finally {
      this.installing.delete(registryId);
    }
  }

  /** 添加原生适配的一家（没装也可以先加上，卡片上会提示安装，或者在「高级设置」里填路径） */
  private async addNative(id: NativeAgentId, path?: string): Promise<Settings> {
    if (!isNativeAgent(id)) throw new Error(`不认识的 agent：${String(id)}`);
    if (this.settings.nativeAgents.includes(id)) throw new Error(`${BUILTIN_AGENTS[id].name} 已经添加过了`);
    if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path))) throw new Error('请提供可执行文件的完整路径');
    const agent = { ...this.settings.agents[id] };
    if (path) agent.path = path;
    const next = {
      ...this.settings,
      nativeAgents: [...this.settings.nativeAgents, id],
      agents: { ...this.settings.agents, [id]: agent },
    };
    await saveSettings(this.dataDir, next);
    this.settings = next;
    if (path) this.forgetStatus(id);
    return structuredClone(next);
  }

  /**
   * 一键安装原生适配的一家：运行 npm install -g <包>，输出逐行推给界面（agentInstall）。
   * 装好后重新检测并添加。不会用 sudo；全局目录没有写权限时，提示你在终端里自己装。
   */
  async installAgent(id: NativeAgentId): Promise<Settings> {
    await this.init();
    if (!isNativeAgent(id)) throw new Error('只有 Claude Code、Codex CLI、Gemini CLI 可以一键安装；其他 agent 从 ACP 目录添加时会自动下载');
    const name = BUILTIN_AGENTS[id].name;
    if (this.installing.has(id)) throw new Error(`正在安装 ${name}，请稍等`);
    this.installing.add(id);
    try {
      const env = await getAgentEnv();
      const npm = this.npmPath ?? findNpm(env);
      if (!npm) throw new Error(`没有找到 npm。一键安装要用 Node.js 自带的 npm（https://nodejs.org），装好后点「重新检测」再试；也可以按 ${name} 的官方说明自己安装。`);
      const args = ['install', '-g', NATIVE_PACKAGES[id], '--no-fund', '--no-audit'];
      const say = (line: string) => this.push({ kind: 'agentInstall', id, line: line.length > 400 ? `${line.slice(0, 400)}…` : line });
      say(`$ npm ${args.join(' ')}`);
      const tail: string[] = [];
      const onLine = (line: string) => {
        const t = line.trimEnd();
        if (!t.trim()) return;
        tail.push(t);
        if (tail.length > 12) tail.shift();
        say(t);
      };
      let errBuf = '';
      const r = await runProcess({
        command: npm,
        args,
        cwd: homedir(),
        env,
        timeoutMs: 15 * 60_000,
        onLine,
        onStderr: (chunk) => {
          errBuf += chunk;
          const lines = errBuf.split(/\r?\n/);
          errBuf = lines.pop() ?? '';
          lines.forEach(onLine);
        },
      });
      if (errBuf) onLine(errBuf);
      if (r.spawnError) throw new Error(`运行 npm 失败：${r.spawnError}`);
      if (r.timedOut) throw new Error('安装超过 15 分钟还没完成，已停止。请检查网络，或者在终端里自己运行安装命令。');
      if (r.exitCode !== 0) throw new Error(installFailure(name, NATIVE_PACKAGES[id], tail));
      // npm 的全局目录可能是刚建的；重新解析 PATH，再检测一次
      resetAgentEnvCache();
      this.forgetStatus(id);
      const status = await this.detect(id, await getAgentEnv());
      say(status.installed ? `安装完成：${status.version ?? name}` : `安装完成，但还是找不到 ${BUILTIN_AGENTS[id].command} 命令：${status.detail ?? ''}`);
      return this.settings.nativeAgents.includes(id) ? structuredClone(this.settings) : await this.addNative(id);
    } finally {
      this.installing.delete(id);
    }
  }

  async updateAgent(id: string, input: CustomAgentInput): Promise<Settings> {
    await this.init();
    const old = this.settings.customAgents.find((d) => d.id === id);
    if (!old) throw new Error('找不到这个 agent（可能已经被删除）');
    if (isCageAcp(old) && this.inUse(id)) throw new Error('Cage 成员正在使用中，任务结束后再核对路径');
    const def: CustomAgentDef = { ...normalizeCustomAgent(input), id };
    if (old.registry) def.registry = old.registry;
    if (!def.icon && old.icon) def.icon = old.icon;
    return this.updateCustomAgents((list) => list.map((d) => (d.id === id ? def : d)), id);
  }

  async removeAgent(id: string): Promise<Settings> {
    await this.init();
    if (isNativeAgent(id) && this.settings.nativeAgents.includes(id)) {
      if (this.inUse(id)) throw new Error(`有正在进行的协作在用 ${this.nameOf(id)}，请先停止那次协作再删除`);
      // 只是从列表里拿掉：不卸载它的命令行，路径、模型这些设置也留着，下次添加时还能用
      this.settings = { ...this.settings, nativeAgents: this.settings.nativeAgents.filter((a) => a !== id) };
      await saveSettings(this.dataDir, this.settings);
      return structuredClone(this.settings);
    }
    const def = this.settings.customAgents.find((d) => d.id === id);
    if (!def) throw new Error('找不到这个 agent（可能已经被删除）');
    if (this.inUse(id)) throw new Error(`有正在进行的协作在用 ${def.name}，请先停止那次协作再删除`);
    const next = await this.updateCustomAgents((list) => list.filter((d) => d.id !== id), id, true);
    await removeInstall(this.dataDir, def.registry?.installDir).catch(() => undefined);
    await this.secrets.remove(id).catch(() => undefined);
    this.lastAuthMethods.delete(id);
    for (const l of this.logins.values()) if (l.agent === id) l.handle.cancel();
    return next;
  }

  private async updateCustomAgents(fn: (list: CustomAgentDef[]) => CustomAgentDef[], id: AgentId, removed = false): Promise<Settings> {
    const agents = { ...this.settings.agents };
    if (removed) delete agents[id];
    else agents[id] ??= {};
    this.settings = { ...this.settings, customAgents: fn(this.settings.customAgents), agents };
    this.forgetStatus(id);
    await saveSettings(this.dataDir, this.settings);
    return structuredClone(this.settings);
  }

  // ---------------- 登录与 API ----------------

  /** 能在「登录与 API」里设置的 agent：添加了的（原生适配的三家没添加也行，命令行是你自己的） */
  private requireAuthAgent(id: AgentId): void {
    if (id === 'mock') throw new Error('演示 agent 不需要登录');
    if (isNativeAgent(id)) return;
    if (!this.settings.customAgents.some((d) => d.id === id)) throw new Error('找不到这个 agent（可能已经被删除）');
  }

  /** 原生适配的那家要运行的命令（「高级设置」里填了路径就用那个） */
  private nativeCommand(id: NativeAgentId): string {
    return this.settings.agents[id]?.path?.trim() || BUILTIN_AGENTS[id].command;
  }

  /** ACP agent 报告的登录方式：用最近一次检测的结果；还没检测过就先检测 */
  private async acpAuthMethods(id: AgentId): Promise<NonNullable<AgentStatus['authMethods']>> {
    const known = this.statusCache.get(id)?.authMethods ?? this.lastAuthMethods.get(id);
    if (known) return known;
    const st = await this.detect(id, await getAgentEnv());
    return st.authMethods ?? this.lastAuthMethods.get(id) ?? [];
  }

  private async loginMethods(id: AgentId): Promise<LoginMethod[]> {
    if (isNativeAgent(id)) {
      const cmd = quoteArg(this.nativeCommand(id));
      // 「用 Claude 桌面端授权」只在装了桌面端时列出来
      const desktop = NATIVE_LOGINS[id].some((m) => m.desktop) && (await this.desktopAvailable());
      return NATIVE_LOGINS[id]
        .filter((m) => !m.desktop || desktop)
        .map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description,
          kind: m.acp ? ('acp' as const) : ('cli' as const),
          commandLine: `${cmd} ${joinArgs(m.acp ? m.acp.args : (m.args ?? []))}`,
          ...(m.desktop ? { desktop: true } : {}),
        }));
    }
    const def = this.settings.customAgents.find((d) => d.id === id);
    if (def?.kind !== 'acp') return [];
    const settings = this.settings.agents[id] ?? {};
    const launch = [quoteArg(commandFor(def, settings)), joinArgs(argsFor(def, settings))].filter(Boolean).join(' ');
    return (await this.acpAuthMethods(id)).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      kind: m.run ? ('cli' as const) : ('acp' as const),
      commandLine: m.run ? (m.command ?? launch) : launch,
    }));
  }

  async getAgentAuth(id: AgentId): Promise<AgentAuthInfo> {
    await this.init();
    this.requireAuthAgent(id);
    const def = this.settings.customAgents.find((d) => d.id === id);
    const methods = await this.loginMethods(id);
    let terminalHint: string | undefined;
    let logoutCommand: string | undefined;
    if (isNativeAgent(id)) {
      terminalHint = [quoteArg(this.nativeCommand(id)), joinArgs(NATIVE_TERMINAL_LOGIN[id])].filter(Boolean).join(' ');
      const out = NATIVE_LOGOUT[id];
      if (out) logoutCommand = `${quoteArg(this.nativeCommand(id))} ${joinArgs(out)}`;
    } else {
      terminalHint = methods.find((m) => m.kind === 'cli')?.commandLine ?? (def?.login?.trim() || undefined);
    }
    return {
      id,
      methods,
      ...(logoutCommand ? { logoutCommand } : {}),
      fields: isNativeAgent(id) ? NATIVE_API_FIELDS[id] : [],
      vars: this.secrets.list(id),
      storage: this.secrets.storage,
      ...(terminalHint ? { terminalHint } : {}),
    };
  }

  async setAgentSecrets(id: AgentId, patch: Record<string, string | null>): Promise<AgentAuthInfo> {
    await this.init();
    this.requireAuthAgent(id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('要保存的内容格式不对');
    await this.secrets.update(id, patch);
    // 换了密钥，登录状态可能跟着变：重新检测（结果通过 agentStatus 推送）
    this.forgetStatus(id);
    void getAgentEnv().then((env) => this.detect(id, env));
    return this.getAgentAuth(id);
  }

  private pushLogin(loginId: string, agent: AgentId, event: LoginEvent, secrets: string[]): void {
    this.push({ kind: 'login', loginId, agent, event: redactDeep(event, secrets) });
  }

  /**
   * 启动登录。原生适配的三家用它们自己的登录命令（Gemini CLI 用 ACP 的 authenticate），
   * 不带「登录与 API」里设置的变量（比如第三方接口地址），免得账号的令牌被发到别处；
   * 你添加的 ACP agent 按它自己报告的方式登录，带上它的变量。
   */
  private launchLogin(id: AgentId, methodId: string, base: NodeJS.ProcessEnv, sink: LoginSink): LoginHandle {
    if (isNativeAgent(id)) {
      const m = NATIVE_LOGINS[id].find((x) => x.id === methodId);
      if (!m) throw new Error('不认识的登录方式');
      const command = this.nativeCommand(id);
      const resolved = which(command, base);
      if (!resolved) throw new Error(`找不到 ${command} 命令。请先安装 ${BUILTIN_AGENTS[id].name}（「设置 → Agent 管理」可以一键安装），或者在「高级设置」里填它的路径`);
      if (m.acp) {
        sink.line(`$ ${quoteArg(command)} ${joinArgs(m.acp.args)}`);
        return startAcpLogin({ command: resolved, args: m.acp.args, env: base, methodId: m.acp.methodId, sink, timeoutMs: LOGIN_TIMEOUT });
      }
      const args = m.args ?? [];
      sink.line(`$ ${quoteArg(command)} ${joinArgs(args)}`);
      return runLoginCommand({ command: resolved, args, env: base, cwd: homedir(), sink, timeoutMs: LOGIN_TIMEOUT });
    }
    const def = this.settings.customAgents.find((d) => d.id === id);
    if (def?.kind !== 'acp') throw new Error(`${this.nameOf(id)} 没有可以在这里发起的登录方式`);
    if (isCageAcp(def)) throw new Error('请在 Cage 本机界面核对登录');
    const m = (this.statusCache.get(id)?.authMethods ?? this.lastAuthMethods.get(id))?.find((x) => x.id === methodId);
    if (!m) throw new Error('这个登录方式已经不在了，请点「重新检测」后再试');
    const settings = this.settings.agents[id] ?? {};
    const env = { ...base, ...(def.env ?? {}), ...this.secrets.values(id) };
    const command = commandFor(def, settings);
    const resolved = which(command, env);
    if (!resolved) throw new Error(`找不到命令 ${command}`);
    if (m.run) {
      sink.line(`$ ${m.command ?? `${quoteArg(command)} ${joinArgs(m.run.args)}`}`);
      return runLoginCommand({ command: resolved, args: m.run.args, env: { ...env, ...m.run.env }, cwd: homedir(), sink, timeoutMs: LOGIN_TIMEOUT });
    }
    sink.line(`$ ${quoteArg(command)} ${joinArgs(argsFor(def, settings))}`);
    return startAcpLogin({ command: resolved, args: argsFor(def, settings), env, methodId: m.id, sink, timeoutMs: LOGIN_TIMEOUT });
  }

  /** 装没装 Claude 桌面端：查一次记 30 秒（每次打开「登录与 API」都要问） */
  private desktopAvailable(): Promise<boolean> {
    const host = this.claudeDesktop;
    if (!host) return Promise.resolve(false);
    const now = Date.now();
    if (!this.desktopCheck || now - this.desktopCheck.at > 30_000) {
      this.desktopCheck = { at: now, result: host.detect().catch(() => false) };
    }
    return this.desktopCheck.result;
  }

  /**
   * 「用 Claude 桌面端授权」：从登录命令的输出里挑出授权链接，换成 claude:// 链接交给桌面端打开（见 desktop.ts）。
   * 优先用显示授权码的那个；只看到跳回本机的那种时，等一会儿再用它；一直没找到就说一声，让你改用浏览器里的链接。
   */
  private desktopRelay(say: (e: LoginEvent) => void): { url(u: string): void; stop(): void } {
    const host = this.claudeDesktop;
    let done = false;
    let fallback: string | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;
    let missingTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      done = true;
      clearTimeout(fallbackTimer);
      clearTimeout(missingTimer);
    };
    const open = (link: string) => {
      if (done) return;
      stop();
      if (!host) {
        say({ type: 'desktop', ok: false, error: '这个版本不能打开 Claude 桌面端' });
        return;
      }
      host.open(link).then(
        () => say({ type: 'desktop', ok: true }),
        (e) => say({ type: 'desktop', ok: false, error: errorMessage(e) }),
      );
    };
    missingTimer = setTimeout(() => {
      if (done) return;
      if (fallback) return open(fallback);
      stop();
      say({ type: 'desktop', ok: false, error: '登录命令的输出里没有找到 Claude 订阅账号的授权链接' });
    }, desktopTuning.missingMs);
    return {
      url: (u) => {
        if (done) return;
        const link = desktopAuthorizeLink(u);
        if (!link) return;
        if (!redirectsToLocalhost(u)) return open(link);
        if (fallback) return;
        fallback = link;
        fallbackTimer = setTimeout(() => open(link), desktopTuning.fallbackMs);
      },
      stop,
    };
  }

  /** 给哪个账号登录、退出：不传就是现在用的那个；不能分账号的 agent 没有账号 */
  private accountFor(id: AgentId, accountId?: string): string | undefined {
    if (!isNativeAgent(id)) return undefined;
    if (accountId === undefined || accountId === null || accountId === '') return this.accounts.active(id)?.id;
    const acc = this.accounts.find(id, String(accountId));
    if (!acc) throw new Error('找不到这个账号（可能已经删掉了）');
    return acc.id;
  }

  async startLogin(id: AgentId, methodId: string, accountId?: string): Promise<string> {
    await this.init();
    this.requireAuthAgent(id);
    if ([...this.logins.values()].some((l) => l.agent === id)) throw new Error(`${this.nameOf(id)} 正在登录，请先完成或取消那一次`);
    // 给哪个账号登录：登录命令带上那个账号的配置目录，登录信息就存进那个目录
    const account = this.accountFor(id, accountId);
    const accountEnv = account ? this.accounts.envOf(id, account) : {};
    // 用 Claude 桌面端授权：授权页交给桌面端打开；BROWSER=true 让 CLI 不再自己打开浏览器
    const viaDesktop = isNativeAgent(id) && Boolean(NATIVE_LOGINS[id].find((m) => m.id === String(methodId ?? ''))?.desktop);
    if (viaDesktop && !(await this.desktopAvailable())) throw new Error('没有找到 Claude 桌面端。装好并登录桌面端后点「重新检测」，或者换一种登录方式');
    const loginId = newId('login');
    const secrets = this.secrets.secretValues([id]);
    const say = (event: LoginEvent) => this.pushLogin(loginId, id, event, secrets);
    const desktop = viaDesktop ? this.desktopRelay(say) : undefined;
    const sink: LoginSink = {
      line: (text) => say({ type: 'line', text }),
      url: (url) => {
        say({ type: 'url', url });
        desktop?.url(url);
      },
      prompt: (text) => say({ type: 'prompt', text }),
    };
    const env = { ...(await getAgentEnv()), ...accountEnv, ...(viaDesktop && process.platform !== 'win32' ? { BROWSER: 'true' } : {}) };
    let handle: LoginHandle;
    try {
      handle = this.launchLogin(id, String(methodId ?? ''), env, sink);
    } catch (e) {
      desktop?.stop();
      throw e;
    }
    this.logins.set(loginId, { agent: id, handle });
    void handle.done.then(async (r) => {
      desktop?.stop();
      this.logins.delete(loginId);
      if (account) this.accounts.forgetLogin(id, account);
      if (!r.ok && r.error === '已取消') {
        say({ type: 'end', ok: false, error: r.error });
        return;
      }
      const notLoggedIn = '登录过程结束了，但重新检测时它还是显示没有登录。可以再试一次，或者换一种登录方式';
      // 给现在没在用的账号登录：查那个账号的登录状态（agent 的状态说的是现在用的账号，不变）
      if (account && account !== this.accounts.active(id)?.id) {
        const info = await this.accounts.info(id, { check: true }).catch(() => undefined);
        if (info) this.push({ kind: 'accounts', info });
        const loggedIn = info?.accounts.find((a) => a.id === account)?.loggedIn;
        if (r.ok && loggedIn === false) say({ type: 'end', ok: false, error: notLoggedIn });
        else say({ type: 'end', ok: r.ok, ...(r.error ? { error: r.error } : {}) });
        return;
      }
      // 登录完成后重新检测，用检测结果确认是不是真的登录上了
      let status: AgentStatus | undefined;
      try {
        this.forgetStatus(id);
        status = await this.detect(id, await getAgentEnv());
      } catch {
        status = undefined;
      }
      if (account) void this.accounts.info(id, { check: true }).then((info) => this.push({ kind: 'accounts', info }), () => undefined);
      if (r.ok && status?.loggedIn === false) {
        say({ type: 'end', ok: false, error: notLoggedIn, status });
      } else say({ type: 'end', ok: r.ok, ...(r.error ? { error: r.error } : {}), ...(status ? { status } : {}) });
    });
    return loginId;
  }

  async loginInput(loginId: string, text: string): Promise<void> {
    const l = this.logins.get(loginId);
    if (!l) throw new Error('这次登录已经结束了');
    const t = String(text ?? '').trim();
    if (t.length > 4096 || /[\r\n\0]/.test(t)) throw new Error('只能输入一行文字');
    l.handle.write(t);
    this.pushLogin(loginId, l.agent, { type: 'line', text: t ? `› 已发送你输入的内容（${t.length} 个字符）` : '› 已发送回车' }, []);
  }

  async cancelLogin(loginId: string): Promise<void> {
    this.logins.get(loginId)?.handle.cancel();
  }

  /** 结束所有正在进行的登录（退出应用时） */
  cancelLogins(): void {
    for (const l of this.logins.values()) l.handle.cancel();
  }

  async logoutAgent(id: AgentId, accountId?: string): Promise<AgentStatus> {
    await this.init();
    this.requireAuthAgent(id);
    const args = isNativeAgent(id) ? NATIVE_LOGOUT[id] : undefined;
    if (!isNativeAgent(id) || !args) throw new Error(`${this.nameOf(id)} 没有退出登录的命令`);
    // 退出哪个账号：带上那个账号的配置目录
    const account = this.accountFor(id, accountId);
    const env = { ...(await getAgentEnv()), ...(account ? this.accounts.envOf(id, account) : {}) };
    const command = this.nativeCommand(id);
    const resolved = which(command, env);
    if (!resolved) throw new Error(`找不到 ${command} 命令`);
    const r = await runProcess({ command: resolved, args, cwd: homedir(), env, timeoutMs: 60_000 });
    if (r.spawnError) throw new Error(`运行 ${command} 失败：${r.spawnError}`);
    if (r.timedOut) throw new Error('退出登录超过 1 分钟还没完成，已经停止');
    if (r.exitCode !== 0) throw new Error(`退出登录没有成功：${tailLines(r.stderr || r.stdout, 4) || `退出码 ${r.exitCode ?? '未知'}`}`);
    if (account) {
      this.accounts.forgetLogin(id, account);
      void this.accounts.info(id, { check: true }).then((info) => this.push({ kind: 'accounts', info }), () => undefined);
      // 退出的不是现在用的账号：现在用的那个不受影响
      if (account !== this.accounts.active(id)?.id) return this.statusCache.get(id) ?? this.detect(id, await getAgentEnv());
    }
    this.forgetStatus(id);
    return this.detect(id, await getAgentEnv());
  }

  // ---------------- 账号（一个 CLI 登录几个账号，额度用完时换着用） ----------------

  async getAccounts(id: AgentId): Promise<AgentAccountsInfo> {
    await this.init();
    // 打开「登录与 API」时看的：重新查一遍各账号登录了没有（在终端里登录、退出过的也对得上）
    this.accounts.forgetLogin(id);
    return this.accounts.info(id, { check: true });
  }

  async addAccount(id: AgentId, input: AccountInput): Promise<AgentAccountsInfo> {
    await this.init();
    this.requireAuthAgent(id);
    return this.accounts.add(id, input);
  }

  async updateAccount(id: AgentId, accountId: string, patch: AccountPatch): Promise<AgentAccountsInfo> {
    await this.init();
    return this.accounts.update(id, String(accountId ?? ''), patch ?? {});
  }

  async removeAccount(id: AgentId, accountId: string, deleteDir?: boolean): Promise<AgentAccountsInfo> {
    await this.init();
    const acc = String(accountId ?? '');
    if ([...this.logins.values()].some((l) => l.agent === id)) throw new Error(`${this.nameOf(id)} 正在登录，等登录结束（或者取消）再删账号`);
    return this.accounts.remove(id, acc, deleteDir === true);
  }

  async switchAccount(id: AgentId, accountId: string): Promise<AgentAccountsInfo> {
    await this.init();
    return this.accounts.switchTo(id, String(accountId ?? ''));
  }

  async setAccountOptions(id: AgentId, options: { autoSwitch?: boolean; lean?: boolean }): Promise<AgentAccountsInfo> {
    await this.init();
    return this.accounts.setOptions(id, options ?? {});
  }

  // ---------------- settings ----------------

  async getSettings(): Promise<Settings> {
    await this.init();
    return structuredClone(this.settings);
  }

  async saveSettings(patch: SettingsPatch): Promise<Settings> {
    await this.init();
    // 添加、删除 agent 只能通过 addAgent / updateAgent / removeAgent
    const { customAgents: _custom, nativeAgents: _native, ...rest } = patch as Partial<Settings>;
    const next: Settings = {
      ...this.settings,
      ...rest,
      agents: { ...this.settings.agents },
      nativeAgents: this.settings.nativeAgents,
      customAgents: this.settings.customAgents,
    };
    if (patch.agents) {
      const known = new Set(this.agentIds());
      for (const id of Object.keys(patch.agents)) {
        if (!known.has(id)) continue;
        next.agents[id] = { ...(this.settings.agents[id] ?? {}), ...patch.agents[id] };
      }
    }
    next.maxParallel = clamp(Math.round(Number(next.maxParallel) || 3), 1, 8);
    next.turnTimeoutMin = clamp(Math.round(Number(next.turnTimeoutMin) || 30), 1, 600);
    if (typeof next.worktreeDir === 'string') next.worktreeDir = next.worktreeDir.trim() || undefined;
    next.closeToTray = next.closeToTray === true;
    next.memory = normalizeMemorySettings({ ...this.settings.memory, ...(patch.memory ?? {}) });
    next.growth = normalizeGrowthSettings({ ...this.settings.growth, ...(patch.growth ?? {}) });
    await saveSettings(this.dataDir, next);
    this.settings = next;
    for (const id of Object.keys(patch.agents ?? {})) this.forgetStatus(id);
    return structuredClone(next);
  }

  // ---------------- 运行记录 ----------------

  async listRuns(): Promise<RunSummary[]> {
    await this.init();
    const list = await this.store.list();
    return list.map((s) => this.active.get(s.id)?.summary ?? s);
  }

  async getRunEvents(runId: string): Promise<RunEvent[]> {
    await this.init();
    const run = this.active.get(runId);
    if (run) return [...run.events];
    return this.store.readEvents(runId);
  }

  async deleteRun(runId: string): Promise<void> {
    await this.init();
    const run = this.active.get(runId);
    if (run) {
      await this.cancelRun(runId);
      await run.done;
    }
    await this.store.remove(runId);
    this.push({ kind: 'runDeleted', runId });
  }

  async inspectFolder(path: string): Promise<FolderInfo> {
    const p = resolve(expandHome((path ?? '').trim() || '.'));
    try {
      const st = await stat(p);
      if (!st.isDirectory()) return { path: p, exists: true, isDir: false, isGit: false };
    } catch {
      return { path: p, exists: false, isDir: false, isGit: false };
    }
    const info = await inspectRepo(p);
    return { path: p, exists: true, isDir: true, ...info };
  }

  /** 正在进行的协作，加上有任务在做的项目组 */
  get activeCount(): number {
    return this.active.size + [...this.groups.values()].filter((g) => g.running).length + (this.ceo?.running ? 1 : 0);
  }

  // ---------------- 启动 / 控制运行 ----------------

  private normalize(config: RunConfig): RunConfig {
    const mode = MODE_MAP[config.mode];
    if (!mode) throw new Error(`未知的协作模式：${String(config.mode)}`);
    const usedIds = new Set<string>();
    const participants = (config.participants ?? []).map((p, i) => {
      const role = mode.roles.find((r) => r.key === p.role);
      let id = (p.id ?? '').trim() || `p${i + 1}`;
      if (usedIds.has(id)) id = `${id}_${i + 1}`;
      usedIds.add(id);
      return {
        id,
        role: p.role,
        agent: p.agent,
        model: p.model?.trim() || undefined,
        permission: role?.permissionFixed ? role.defaultPermission : p.permission,
        label: p.label?.trim() || undefined,
      };
    });
    return {
      title: config.title?.trim() || undefined,
      task: (config.task ?? '').trim(),
      mode: config.mode,
      cwd: resolve(expandHome((config.cwd ?? '').trim())),
      participants,
      options: { ...defaultOptions(mode), ...(config.options ?? {}) },
      planner: this.normalizePlanner(config.planner),
      supervisor: this.normalizeSupervisor(config.supervisor),
    };
  }

  private async validate(c: RunConfig): Promise<void> {
    const mode = MODE_MAP[c.mode];
    if (!c.task) throw new Error(`请填写「${mode.taskLabel}」`);
    if (!(c.cwd ?? '').trim()) throw new Error('请选择工作目录');
    const folder = await this.inspectFolder(c.cwd);
    if (!folder.exists) throw new Error(`工作目录不存在：${c.cwd}`);
    if (!folder.isDir) throw new Error(`工作目录不是文件夹：${c.cwd}`);
    for (const p of c.participants) {
      if (!mode.roles.some((r) => r.key === p.role)) throw new Error(`「${mode.name}」模式没有「${p.role}」这个角色`);
      this.requireKnownAgent(p.agent);
      if (!PERMISSIONS.includes(p.permission)) throw new Error(`未知的权限：${String(p.permission)}`);
    }
    this.checkRoleCounts(mode.id, c.participants);
    for (const o of mode.options) {
      if (o.required && !String(c.options[o.key] ?? '').trim()) throw new Error(`请填写「${o.label}」`);
    }
    await this.checkAgentsUsable([...c.participants.map((p) => p.agent), ...(c.planner ? [c.planner.agent] : []), ...(c.supervisor ? [c.supervisor.agent] : [])]);
  }

  /** 每个角色的人数在范围内 */
  private checkRoleCounts(modeId: ModeId, list: { role?: string }[]): void {
    for (const r of MODE_MAP[modeId].roles) {
      const n = list.filter((p) => p.role === r.key).length;
      if (n < r.min) throw new Error(`「${r.label}」至少需要 ${r.min} 个`);
      if (n > r.max) throw new Error(`「${r.label}」最多 ${r.max} 个`);
    }
  }

  async startRun(config: RunConfig): Promise<string> {
    await this.init();
    const cfg = this.normalize(config);
    await this.validate(cfg);
    const mode = MODE_MAP[cfg.mode];
    const id = newId('run');
    const now = Date.now();
    const firstLine = cfg.task.split(/\r?\n/).find((l) => l.trim())?.trim() ?? mode.name;
    const summary: RunSummary = {
      id,
      title: cfg.title || (firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine),
      mode: cfg.mode,
      status: 'running',
      cwd: cfg.cwd,
      createdAt: now,
      updatedAt: now,
      participants: cfg.participants.map((p) => ({
        id: p.id,
        role: p.role,
        agent: p.agent,
        label: p.label,
        agentName: agentMeta(p.agent, this.settings.customAgents).name,
      })),
    };
    const run: ActiveRun = { summary, controller: new AbortController(), events: [], buffer: [], seq: 0, waiters: new Map(), secrets: [] };
    this.active.set(id, run);
    await this.store.saveSummary(summary);
    this.push({ kind: 'run', summary });
    this.emitEvent(run, { type: 'run.start', config: cfg });
    this.emitEvent(run, { type: 'run.status', status: 'running' });

    if (this.settings.lastCwd !== cfg.cwd) {
      this.settings = { ...this.settings, lastCwd: cfg.cwd };
      saveSettings(this.dataDir, this.settings).catch(() => undefined);
    }

    // 提醒可能还没登录的 agent
    const failover = cfg.options.failover !== false;
    for (const a of new Set(cfg.participants.map((p) => p.agent))) {
      const s = this.statusCache.get(a);
      if (s?.loggedIn === false) {
        const m = agentMeta(a, this.settings.customAgents);
        this.emitEvent(run, {
          type: 'note',
          level: 'warn',
          text: `${m.name} 似乎还没有登录（可以在「设置 → Agent 管理」它的卡片上点「登录与 API」登录，或者填 API Key），调用可能失败${failover ? '；失败时会自动换其他 agent 接手' : ''}。`,
        });
      }
    }

    // 这次运行用到的驱动在开始时固定下来，运行中改了 agent 的定义不影响它
    const drivers = this.currentDrivers();
    const env = await getAgentEnv();
    // 各 agent 在「登录与 API」里设置的变量，只传给它自己；密钥类的值从事件里抹掉
    const agentEnv = this.agentEnvFor(Object.keys(drivers));
    run.secrets = this.secrets.secretValues(Object.keys(drivers));
    const ctx = new RunContext({
      runId: id,
      config: cfg,
      settings: structuredClone(this.settings),
      env,
      agentEnv,
      accounts: this.accountHooks,
      ...(run.secrets.length ? { redact: (t: string) => redactText(t, run.secrets) } : {}),
      drivers,
      agentStatus: () => this.knownStatuses(),
      emit: (e) => this.emitEvent(run, e),
      signal: run.controller.signal,
      worktreeBase: this.settings.worktreeDir || join(this.dataDir, 'worktrees'),
      waitAnswer: (askId) => this.waitAnswer(run, askId),
    });
    run.done = this.execute(run, ctx);
    return id;
  }

  private async execute(run: ActiveRun, ctx: RunContext): Promise<void> {
    let status: RunStatus = 'done';
    let error: string | undefined;
    try {
      const mode = run.summary.mode;
      await this.attachMemory(run, ctx);
      await runWithOversight(ctx, await this.runOversight(ctx), () => MODE_RUNNERS[mode](ctx));
    } catch (e) {
      if (e instanceof CancelledError || run.controller.signal.aborted) status = 'cancelled';
      else {
        status = 'failed';
        error = redactText(errorMessage(e), run.secrets);
      }
    }
    this.emitEvent(run, { type: 'run.status', status, error });
    run.summary = { ...run.summary, status, error, updatedAt: Date.now() };
    await this.store.saveSummary(run.summary);
    this.active.delete(run.summary.id);
    this.push({ kind: 'run', summary: run.summary });
  }

  /**
   * 这次运行要用的错误记忆（所有项目共用的那一份）：按任务挑相关的；
   * 出了错，结束时自动总结教训（有监工是监工，没有就请记录员——用规划师的 agent，没有规划师就用第一个参与者的）
   */
  private async attachMemory(run: ActiveRun, ctx: RunContext): Promise<void> {
    const c = ctx.config as RunConfig;
    try {
      await TaskMemory.attach(ctx, {
        store: this.lessons,
        settings: this.settings.memory,
        cwd: c.cwd,
        task: c.task,
        source: { kind: 'run', id: run.summary.id, name: MODE_MAP[c.mode]?.name ?? c.mode, task: run.summary.title, ts: Date.now() },
        recorder: c.planner ? { agent: c.planner.agent, model: c.planner.model } : undefined,
      });
    } catch (e) {
      ctx.note(`没能读取错误记忆，这次不提醒：${errorMessage(e)}`, 'warn');
    }
  }

  /** 协作运行的规划师和监工（设置了才有） */
  private async runOversight(ctx: RunContext): Promise<Oversight | undefined> {
    const c = ctx.config as RunConfig;
    if (!c.planner && !c.supervisor) return undefined;
    const mode = MODE_MAP[c.mode];
    let docsDir: string | undefined;
    if (c.planner?.writeDocs) {
      try {
        docsDir = await prepareDocsDir(c.cwd);
      } catch (e) {
        ctx.note(`没能在工作目录里建 ${DOCS_DIR} 目录：${errorMessage(e)}`, 'warn');
      }
    }
    const team = ctx.participants.map((p) => `- ${p.name} — ${p.roleLabel} (${p.role}) — ${p.permission === 'read' ? 'read-only' : 'can edit files'}`).join('\n');
    return new Oversight(
      ctx,
      { planner: c.planner, supervisor: c.supervisor },
      {
        env: () => ({
          where: `a team of AI agents working in the "${mode.name}" collaboration mode`,
          team,
          style: modeFlow(mode),
          ownerHint: modeOwnerHint(mode),
          cwd: c.cwd,
          language: taskLanguage(ctx.baseTask),
          task: ctx.baseTask,
        }),
        askUser: async (question) => {
          const a = await ctx.askUser(
            `${PLANNER_NAME}有问题要先问你`,
            [
              { id: 'answer', label: '提交回答', primary: true },
              { id: 'skip', label: '跳过，按规划师的假设做' },
            ],
            { detail: `${question}\n\n在下面的输入框里写回答。`, allowNote: true },
          );
          return a.choice === 'skip' ? '' : (a.note ?? '');
        },
        resolveOwner: (ref) => resolveRole(ref, mode, ctx.participants),
        docsDir,
        steer: 'prompt',
      },
    );
  }

  private waitAnswer(run: ActiveRun, askId: string): Promise<{ choice: string; note?: string }> {
    return new Promise((resolvePromise, reject) => {
      const signal = run.controller.signal;
      if (signal.aborted) return reject(new CancelledError());
      const onAbort = () => {
        run.waiters.delete(askId);
        reject(new CancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      run.waiters.set(askId, (a) => {
        signal.removeEventListener('abort', onAbort);
        run.waiters.delete(askId);
        resolvePromise(a);
      });
    });
  }

  async answer(runId: string, askId: string, choice: string, note?: string): Promise<void> {
    const run = this.active.get(runId);
    if (!run) throw new Error('这次协作已经结束');
    const w = run.waiters.get(askId);
    if (!w) throw new Error('这个问题已经回答过了');
    const n = note?.trim() || undefined;
    this.emitEvent(run, { type: 'answer', askId, choice, note: n });
    w({ choice, note: n });
  }

  async cancelRun(runId: string): Promise<void> {
    const run = this.active.get(runId);
    if (!run || run.controller.signal.aborted) return;
    this.emitEvent(run, { type: 'note', level: 'warn', text: '正在停止，已通知各 agent 结束当前操作…' });
    run.controller.abort();
  }

  /** 退出应用前停止所有运行（最多等待几秒）；CLI 窗口存下屏幕再结束 */
  async shutdown(timeoutMs = 5000): Promise<void> {
    this.shuttingDown = true;
    this.wecomBridge.dispose();
    this.cancelLogins();
    this.automations.dispose();
    const runs = [...this.active.values()];
    for (const r of runs) r.controller.abort();
    const groups = [...this.groups.values()].map((g) => g.shutdown());
    const ceo = this.ceo?.shutdown();
    await Promise.race([
      Promise.all([...runs.map((r) => r.done), ...groups, ceo, this.cli.shutdown(timeoutMs), this.remoteServer.stop().catch(() => undefined)]),
      sleep(timeoutMs),
    ]);
    await this.lessons.flush().catch(() => undefined);
    await this.staff.flush().catch(() => undefined);
  }

  // ---------------- CLI 窗口 ----------------

  async listCliWindows(): Promise<CliWindow[]> {
    await this.init();
    return this.cli.list();
  }

  async createCliWindow(input: CliWindowInput): Promise<CliWindow> {
    await this.init();
    return this.cli.create(input);
  }

  async updateCliWindow(id: string, patch: CliWindowPatch): Promise<CliWindow> {
    await this.init();
    return this.cli.update(id, patch);
  }

  async deleteCliWindow(id: string): Promise<void> {
    await this.init();
    return this.cli.remove(id);
  }

  async cliStart(id: string, cols: number, rows: number): Promise<CliAttach> {
    await this.init();
    return this.cli.start(id, cols, rows);
  }

  async cliAttach(id: string): Promise<CliAttach> {
    await this.init();
    return this.cli.attach(id);
  }

  cliInput(id: string, data: string): Promise<void> {
    return this.cli.input(id, data);
  }

  cliResize(id: string, cols: number, rows: number): Promise<void> {
    return this.cli.resize(id, cols, rows);
  }

  async cliStop(id: string): Promise<void> {
    await this.init();
    return this.cli.stop(id);
  }

  async cliSend(id: string, text: string): Promise<void> {
    await this.init();
    return this.cli.send(id, text);
  }

  cliCancel(id: string): Promise<void> {
    return this.cli.cancel(id);
  }

  async getCliTranscript(id: string): Promise<CliTranscript> {
    await this.init();
    return this.cli.transcript(id);
  }

  async listCliHistory(query?: CliHistoryQuery): Promise<CliHistoryList> {
    await this.init();
    return this.cli.history(query);
  }

  async getCliHistorySession(agent: NativeAgentId, sessionId: string): Promise<CliTranscript> {
    await this.init();
    return this.cli.historySession(agent, sessionId);
  }

  // ---------------- 错误记忆 ----------------

  /** 所有记下的错误（最近犯的在前） */
  async listLessons(): Promise<Lesson[]> {
    await this.lessons.load();
    return this.lessons.list();
  }

  /** 改一条（也用来停用、启用、置顶、确认 agent 新记的）；教训只由 agent 自动记，这里不能新加 */
  updateLesson(id: string, patch: Partial<LessonInput>): Promise<Lesson> {
    return this.lessons.update(String(id ?? ''), patch && typeof patch === 'object' ? patch : {});
  }

  deleteLesson(id: string): Promise<void> {
    return this.lessons.remove(String(id ?? ''));
  }

  // ---------------- 员工 ----------------

  /** 公司里的员工（按入职先后） */
  async listEmployees(): Promise<Employee[]> {
    await this.init();
    return this.staff.list();
  }

  /** 招一个员工：起名字、选 agent（和模型），可以写岗位、主攻方向、介绍和已经会的技能 */
  async createEmployee(input: EmployeeInput): Promise<Employee> {
    await this.init();
    const x = (input && typeof input === 'object' ? input : {}) as EmployeeInput;
    if (typeof x.agent !== 'string' || !x.agent) throw new Error('请选择这个员工用哪个 agent 干活');
    this.requireKnownAgent(x.agent, '这个员工');
    this.checkNotCeoName(String(x.name ?? ''));
    return this.staff.create(x);
  }

  /**
   * 改员工的资料。名字、agent、模型会跟着改到他所在的项目组里，所以这些项目组得空着（没有任务在做）；
   * 岗位、主攻方向、介绍、技能随时能改，下一个任务就用上。
   */
  async updateEmployee(id: string, patch: EmployeePatch): Promise<Employee> {
    await this.init();
    const cur = this.staff.get(String(id ?? ''));
    if (!cur) throw new Error('这个员工已经不在了');
    const p = (patch && typeof patch === 'object' ? patch : {}) as EmployeePatch;
    if (p.name !== undefined && !sameName(String(p.name), cur.name)) this.checkNotCeoName(String(p.name));
    if (p.agent !== undefined && p.agent !== cur.agent) {
      if (typeof p.agent !== 'string' || !p.agent) throw new Error('请选择这个员工用哪个 agent 干活');
      this.requireKnownAgent(p.agent, '这个员工');
    }
    const changes =
      (p.name !== undefined && oneLine(String(p.name)) !== cur.name) ||
      (p.agent !== undefined && p.agent !== cur.agent) ||
      (p.model !== undefined && String(p.model ?? '').trim() !== (cur.model ?? ''));
    const groups = changes ? await this.groupsWith(cur.id) : [];
    const busy = groups.find((g) => g.running);
    if (busy) throw new Error(`${cur.name}所在的项目组「${busy.config.name}」正在做任务，等它做完（或者先停止）再改名字、agent 或模型`);
    if (p.agent && !['claude', 'codex', 'mock'].includes(p.agent) && groups.some(g => g.config.reviewerId === cur.id)) {
      throw new Error('请先更换独立审查员，再切换到不支持只读审查的 Agent');
    }
    const e = await this.staff.update(cur.id, p);
    if (e.name !== cur.name || e.agent !== cur.agent || (e.model ?? '') !== (cur.model ?? '')) {
      for (const g of groups) {
        try {
          await g.updateConfig({ ...g.config, members: g.config.members.map((m) => (m.employeeId === e.id ? this.asMember(m, e) : m)) });
        } catch (err) {
          console.error('[staff] 没能把员工的新资料同步到项目组', err);
        }
      }
    }
    return e;
  }

  /** 解聘：还在项目组里的不能解聘（先移出来） */
  async deleteEmployee(id: string): Promise<void> {
    await this.init();
    const e = this.staff.get(String(id ?? ''));
    if (!e) return;
    const groups = await this.groupsWith(e.id);
    if (groups.length) throw new Error(`${e.name}还在这些项目组里：${groups.map((g) => `「${g.config.name}」`).join('、')}。先把他移出这些项目组，再解聘`);
    await this.staff.remove(e.id);
  }

  /** 改员工的一条经验（经验都是员工自己总结的，这里不能新加） */
  async updateEmployeeNote(id: string, noteId: string, patch: KnowledgeInput): Promise<Employee> {
    await this.init();
    return this.staff.updateNote(String(id ?? ''), String(noteId ?? ''), patch && typeof patch === 'object' ? patch : {});
  }

  async deleteEmployeeNote(id: string, noteId: string): Promise<Employee> {
    await this.init();
    return this.staff.removeNote(String(id ?? ''), String(noteId ?? ''));
  }

  /** 员工在项目组里的样子：agent、模型、称呼都跟着员工走 */
  private asMember(m: GroupMember, e: Employee): GroupMember {
    const out: GroupMember = { ...m, employeeId: e.id, agent: e.agent, label: e.name };
    if (e.model) out.model = e.model;
    else delete out.model;
    return out;
  }

  /** 有这个员工的项目组 */
  private async groupsWith(employeeId: string): Promise<GroupRuntime[]> {
    const out: GroupRuntime[] = [];
    for (const r of await this.groupStore.list()) {
      const cfg = this.groups.get(r.id)?.config ?? r.config;
      if (cfg?.reviewerId !== employeeId && !cfg?.members?.some((m) => m.employeeId === employeeId)) continue;
      const rt = await this.loadGroup(r.id);
      if (rt) out.push(rt);
    }
    return out;
  }

  /**
   * 以前建的项目组里的成员还不是员工：打开应用时给他们建档——按称呼和 agent 找员工，没有就招一个，
   * 之后同一个人可以在各个项目组里复用。只做一次（建了档的成员带着员工编号）。
   */
  private async migrateStaff(): Promise<void> {
    for (const r of await this.groupStore.list()) {
      if (!r.config?.members?.some((m) => !m.employeeId)) continue;
      try {
        const rt = await this.loadGroup(r.id);
        if (!rt || rt.running) continue;
        const names = memberNames(rt.config.members, (a) => this.nameOf(a));
        const members: GroupMember[] = [];
        for (const m of rt.config.members) {
          const have = m.employeeId ? this.staff.get(m.employeeId) : undefined;
          const e = have ?? (await this.staff.ensure({ name: names[m.id], agent: m.agent, model: m.model }));
          members.push(this.asMember(m, e));
        }
        await rt.adoptMembers(members);
      } catch (e) {
        console.error('[staff] 给项目组成员建档失败', e);
      }
    }
  }

  // ---------------- 项目组 ----------------

  /** 从磁盘读出一个项目组（同一个组只读一次） */
  private loadGroup(id: string): Promise<GroupRuntime | undefined> {
    const have = this.groups.get(id);
    if (have) return Promise.resolve(have);
    let p = this.groupLoads.get(id);
    if (!p) {
      p = GroupRuntime.load(this.groupHost, String(id ?? ''))
        .then((rt) => {
          if (rt && this.groupLoads.get(id) === p) this.groups.set(id, rt);
          return rt;
        })
        .finally(() => this.groupLoads.delete(id));
      this.groupLoads.set(id, p);
    }
    return p;
  }

  private async group(id: string): Promise<GroupRuntime> {
    await this.init();
    const rt = await this.loadGroup(id);
    if (!rt) throw new Error('找不到这个项目组（可能已经被删除）');
    return rt;
  }

  async listGroups(): Promise<GroupSummary[]> {
    await this.init();
    const list = await this.groupStore.list();
    return list.map((r) => this.groups.get(r.id)?.summary() ?? groupSummary(r));
  }

  async getGroup(groupId: string): Promise<GroupDetail> {
    const rt = await this.group(groupId);
    const blueprint = rt.blueprint;
    return { summary: rt.summary(), config: structuredClone(rt.config), events: [...rt.events], ...(blueprint ? { blueprint: { ...blueprint } } : {}) };
  }

  /**
   * 整理并检查项目组的设置（新建和修改共用）。成员都是员工：agent、模型、称呼跟着员工走，
   * 权限、职责、角色是这个项目组里的。没给员工编号的成员（以前的、直接给 agent 的）按称呼和 agent 找员工，没有就招一个。
   */
  private async normalizeGroup(input: GroupConfig): Promise<GroupConfig> {
    const c = (input && typeof input === 'object' ? input : {}) as Partial<GroupConfig>;
    const name = String(c.name ?? '').trim();
    if (!name) throw new Error('请给项目组起个名字');
    if (name.length > 60) throw new Error('项目组的名字最多 60 个字');
    const cwdRaw = String(c.cwd ?? '').trim();
    if (!cwdRaw) throw new Error('请选择项目文件夹');
    const folder = await this.inspectFolder(cwdRaw);
    if (!folder.exists) throw new Error(`项目文件夹不存在：${folder.path}`);
    if (!folder.isDir) throw new Error(`这不是文件夹：${folder.path}`);
    const goal = typeof c.goal === 'string' ? c.goal.trim() : '';
    if (goal.length > 4000) throw new Error('项目说明最多 4000 个字');
    if (!isGroupStyle(c.style)) throw new Error(`不认识的协同方式：${String(c.style)}`);
    const style: GroupStyle = c.style;
    const mode = isLedStyle(style) ? undefined : MODE_MAP[style];

    const raw = Array.isArray(c.members) ? c.members : [];
    if (!raw.length) throw new Error('项目组里至少要有 1 个成员');
    if (raw.length > MAX_GROUP_MEMBERS) throw new Error(`项目组里最多 ${MAX_GROUP_MEMBERS} 个成员`);
    await this.staff.load();
    const used = new Set<string>();
    // 先检查每个成员填的，再找（或招）员工
    const checked = raw.map((m, i) => {
      const x = (m && typeof m === 'object' ? m : {}) as Partial<GroupMember>;
      let id = typeof x.id === 'string' && MEMBER_ID.test(x.id) && !RESERVED_IDS.has(x.id) && !x.id.startsWith(GROWTH_PID_PREFIX) ? x.id : '';
      if (!id || used.has(id)) id = newId('m');
      used.add(id);
      const who = `第 ${i + 1} 个成员`;
      const employeeId = typeof x.employeeId === 'string' && x.employeeId ? x.employeeId : undefined;
      const label = typeof x.label === 'string' ? x.label.trim() : '';
      if (!employeeId) {
        if (typeof x.agent !== 'string' || !x.agent) throw new Error(`请给${who}选一个员工`);
        this.requireKnownAgent(x.agent, who);
        if (label.length > 40) throw new Error(`${who}的称呼太长了（最多 40 个字）`);
        if (label.includes('@')) throw new Error(`${who}的称呼里不能有 @`);
      }
      const duty = typeof x.duty === 'string' ? x.duty.trim() : '';
      if (duty.length > 500) throw new Error(`${who}的职责写得太长了（最多 500 个字）`);
      const role = mode && typeof x.role === 'string' && x.role ? x.role : undefined;
      const def = mode && role ? mode.roles.find((r) => r.key === role) : undefined;
      if (mode && !def) throw new Error(`请给${who}选一个「${mode.name}」里的角色`);
      const permission = def?.permissionFixed ? def.defaultPermission : PERMISSIONS.includes(x.permission as never) ? x.permission! : 'read';
      const model = typeof x.model === 'string' ? x.model.trim().slice(0, 200) : '';
      return { id, who, employeeId, agent: x.agent, model, label, permission, role, duty };
    });
    if (mode) this.checkRoleCounts(mode.id, checked);
    // 没给员工编号的成员：用以前在组里的称呼（没起名字的按 agent 名称编号）找员工
    const legacy = memberNames(
      checked.filter((x) => !x.employeeId).map((x) => ({ id: x.id, agent: x.agent!, label: x.label })),
      (a) => this.nameOf(a),
    );
    // 称呼不能重复（@ 的时候要分得清），也不能和汇报员、规划师、监工、记录员撞上
    const taken = new Set<string>();
    for (const x of checked) {
      if (x.employeeId) continue;
      const shown = legacy[x.id];
      const n = shown.trim().toLowerCase();
      if (REPORTER_ALIASES.some((a) => a.toLowerCase() === n)) throw new Error(`成员不能叫「${shown}」（这是汇报员的称呼）`);
      if (OVERSIGHT_NAMES.some((a) => a.toLowerCase() === n)) throw new Error(`成员不能叫「${shown}」（这是规划师、监工或记录员的称呼）`);
      if (taken.has(n)) throw new Error(`有两个成员都叫「${shown}」，请给其中一个起个别的称呼`);
      taken.add(n);
    }
    const members: GroupMember[] = [];
    const seen = new Set<string>();
    for (const x of checked) {
      let e: Employee | undefined;
      if (x.employeeId) {
        e = this.staff.get(x.employeeId);
        if (!e) throw new Error(`${x.who}对应的员工已经不在了（可能被解聘了），请重新选一个`);
      } else e = await this.staff.ensure({ name: legacy[x.id], agent: x.agent!, model: x.model });
      this.requireKnownAgent(e.agent, `员工「${e.name}」`);
      if (seen.has(e.id)) throw new Error(`「${e.name}」在项目组里出现了两次`);
      seen.add(e.id);
      members.push(
        this.asMember(
          { id: x.id, agent: e.agent, permission: x.permission, ...(x.role ? { role: x.role } : {}), ...(x.duty ? { duty: x.duty } : {}) },
          e,
        ),
      );
    }
    // 称呼（员工的名字）不能和汇报员、规划师、监工、记录员撞上（员工之间本来就不重名）
    for (const m of members) {
      const n = (m.label ?? '').trim().toLowerCase();
      if (REPORTER_ALIASES.some((a) => a.toLowerCase() === n)) throw new Error(`成员不能叫「${m.label}」（这是汇报员的称呼）`);
      if (OVERSIGHT_NAMES.some((a) => a.toLowerCase() === n)) throw new Error(`成员不能叫「${m.label}」（这是规划师、监工或记录员的称呼）`);
    }
    const reviewer = typeof c.reviewerId === 'string' && c.reviewerId ? this.staff.get(c.reviewerId) : undefined;
    if (c.reviewerId && (!reviewer || seen.has(reviewer.id) || !['claude', 'codex', 'mock'].includes(reviewer.agent))) {
      throw new Error('请选一位不参与实现、支持只读审查的独立员工');
    }
    if (reviewer) this.requireKnownAgent(reviewer.agent, '独立审查员');
    const coordinator = members.some((m) => m.id === c.coordinator) ? c.coordinator! : members[0].id;

    let reporter: GroupReporter | null = null;
    if (c.reporter && typeof c.reporter === 'object') {
      const r = c.reporter;
      if (typeof r.agent !== 'string' || !r.agent) throw new Error('请给汇报员选一个 agent');
      this.requireKnownAgent(r.agent, '汇报员');
      const model = typeof r.model === 'string' ? r.model.trim().slice(0, 200) : '';
      reporter = {
        agent: r.agent,
        ...(model ? { model } : {}),
        onStep: r.onStep !== false,
        everyMin: clamp(Math.round(Number(r.everyMin) || 0), 0, 120),
      };
    }
    return {
      name,
      cwd: folder.path,
      ...(goal ? { goal } : {}),
      style,
      members,
      coordinator,
      options: normalizeOptions(groupOptionDefs(style), { ...defaultGroupOptions(style), ...(c.options ?? {}) }),
      reporter,
      planner: this.normalizePlanner(c.planner),
      supervisor: this.normalizeSupervisor(c.supervisor),
      ...(c.smartScheduling === true ? { smartScheduling: true } : {}),
      ...(c.checkpoint === true ? { checkpoint: true } : {}),
      ...(reviewer ? { reviewerId: reviewer.id } : {}),
    };
  }

  /** 规划师的设置（新建项目组、开始协作共用）；没设置返回 null */
  private normalizePlanner(input: unknown): PlannerConfig | null {
    if (!input || typeof input !== 'object') return null;
    const r = input as Partial<PlannerConfig>;
    if (typeof r.agent !== 'string' || !r.agent) throw new Error(`请给${PLANNER_NAME}选一个 agent`);
    this.requireKnownAgent(r.agent, PLANNER_NAME);
    const model = typeof r.model === 'string' ? r.model.trim().slice(0, 200) : '';
    return { agent: r.agent, ...(model ? { model } : {}), approve: r.approve === true, writeDocs: r.writeDocs === true };
  }

  private normalizeSupervisor(input: unknown): SupervisorConfig | null {
    if (!input || typeof input !== 'object') return null;
    const r = input as Partial<SupervisorConfig>;
    if (typeof r.agent !== 'string' || !r.agent) throw new Error(`请给${SUPERVISOR_NAME}选一个 agent`);
    this.requireKnownAgent(r.agent, SUPERVISOR_NAME);
    const model = typeof r.model === 'string' ? r.model.trim().slice(0, 200) : '';
    const num = (v: unknown, d: { default: number; min: number; max: number }) => {
      const n = Number(v);
      return Number.isFinite(n) && v !== null && v !== '' ? clamp(Math.round(n), d.min, d.max) : d.default;
    };
    const checkCommand = typeof r.checkCommand === 'string' ? r.checkCommand.trim().slice(0, 500) : '';
    return {
      agent: r.agent,
      ...(model ? { model } : {}),
      fixRounds: num(r.fixRounds, FIX_ROUNDS),
      peekMin: num(r.peekMin, PEEK_MIN),
      ...(checkCommand ? { checkCommand } : {}),
    };
  }

  async createGroup(config: GroupConfig): Promise<string> {
    await this.init();
    const cfg = await this.normalizeGroup(config);
    const id = newId('group');
    const rt = await GroupRuntime.create(this.groupHost, id, cfg);
    this.groups.set(id, rt);
    if (this.settings.lastCwd !== cfg.cwd) {
      this.settings = { ...this.settings, lastCwd: cfg.cwd };
      saveSettings(this.dataDir, this.settings).catch(() => undefined);
    }
    this.wecomBridge.onGroupChanged('created', id);
    return id;
  }

  async updateGroup(groupId: string, config: GroupConfig): Promise<GroupSummary> {
    const rt = await this.group(groupId);
    await rt.updateConfig(await this.normalizeGroup(config));
    this.wecomBridge.onGroupChanged('updated', groupId);
    return rt.summary();
  }

  async deleteGroup(groupId: string): Promise<void> {
    await this.init();
    const rt = this.groups.get(groupId) ?? (await this.groupLoads.get(groupId));
    this.groups.delete(groupId);
    this.wbPolicies.delete(groupId);
    await rt?.dispose();
    await this.groupStore.remove(groupId);
    this.wecomBridge.onGroupChanged('deleted', groupId);
    this.push({ kind: 'groupDeleted', groupId });
  }

  /** style：这条消息（交给全组的任务）用哪种协同方式；不给就按项目组的设置 */
  /** Desktop recovery has a dedicated, origin-checked IPC channel. Not a web API. */
  async recovery(groupId: string, command: import('../shared/types').RecoveryCommand) {
    const rt = await this.group(groupId);
    return rt.recovery(command, () => this.assertBudget(groupId));
  }

  async sendGroupMessage(groupId: string, text: string, mentions?: string[], style?: GroupStyle): Promise<void> {
    const rt = await this.group(groupId);
    await this.dispatchGroup(rt, text, { mentions, style });
  }

  /**
   * 往项目组里交一条消息（你发的、CEO 交下来的、定时巡检到点交下来的都走这里）：
   * 开了预算熔断、已经超了就不交；匹配到的目录规则随消息交给 agent（不显示在你的消息里）。返回消息编号
   */
  private async dispatchGroup(
    rt: GroupRuntime,
    text: string,
    o: { mentions?: string[]; style?: GroupStyle; from?: MessageSource; cwd?: string } = {},
  ): Promise<string> {
    await this.assertBudget(rt.id);
    const t = String(text ?? '');
    let context: string | undefined;
    let rules: string[] = [];
    try {
      const refs = [...t.matchAll(/(?:^|\s)#([^\s#]+)/g)].map((m) => m[1]);
      const matched = (await loadWorkspaceRules(rt.config.cwd, refs)).filter((r) => r.matched && r.body);
      const block = matched.length ? formatRulesForPrompt(matched, 3000) : '';
      if (block) {
        context = block;
        rules = matched.map((r) => r.name);
      }
    } catch {
      /* 规则读不出来就不带 */
    }
    return rt.send(t, o.mentions ?? [], o.style, o.from, { ...(context ? { context, rules } : {}), ...(o.cwd ? { cwd: o.cwd } : {}) });
  }

  /** 开了预算熔断、已经用到上限：不再开始新任务 */
  private async assertBudget(groupId: string): Promise<void> {
    const meta = this.wbPolicies.get(groupId);
    if (!meta.budget?.enabled || !meta.budget.pauseOnExceed) return;
    const b = await this.wbGetBudgetStatus(groupId);
    if (b.state !== 'exceeded') return;
    const why = (b.message ?? '已经用到预算上限了').replace(/[。.\s]+$/, '');
    throw new Error(`${why}。请在项目组顶栏的「治理与规则」（盾牌图标）里调高上限，或者关掉「到了上限就停下来」再继续。`);
  }

  /**
   * 定时巡检到点：交给项目组（开了 worktree 隔离就在巡检自己的 worktree 里做）或 CEO，等它做完，
   * 结果写进巡检记录。目标没了、做失败了、被停止了都算这次巡检失败
   */
  private async runAutomation(job: AutomationJob, workdir: string, ctx: AutomationExecContext): Promise<{ summary: string }> {
    await this.init();
    const text = `[定时巡检 · ${job.name}]\n${job.prompt}`;
    const word: Record<string, string> = { failed: '失败了', cancelled: '被停止了', interrupted: '被中断了' };
    const tick = () => sleep(1000, ctx.signal).catch(() => {
      throw new Error('巡检被停止了');
    });
    if (job.targetKind === 'ceo') {
      const ceo = this.ceo;
      if (!ceo?.config) throw new Error('还没有任命 CEO，没法交给 CEO 巡检');
      ctx.onTarget?.(`CEO（${ceo.config.name}）`);
      const msgId = ceo.send(text);
      for (;;) {
        const t = ceo.traceMessage(msgId);
        if (t.state === 'gone') throw new Error('CEO 没有收到这次巡检');
        if (t.state === 'ended') {
          if (t.end !== 'done') throw new Error(t.error ? `CEO 处理${word[t.end] ?? '没有完成'}：${t.error}` : `CEO 处理${word[t.end] ?? '没有完成'}`);
          return { summary: (t.reply ?? 'CEO 处理完了，没有回复。').slice(0, 4000) };
        }
        await tick();
      }
    }
    if (!job.targetId) throw new Error('这个巡检没有指定项目组');
    const rt = await this.loadGroup(job.targetId);
    if (!rt) throw new Error('目标项目组已经被删除了，请修改或删除这个巡检');
    ctx.onTarget?.(`项目组「${rt.config.name}」`);
    const msgId = await this.dispatchGroup(rt, text, { from: { kind: 'automation', name: job.name }, ...(ctx.isolated ? { cwd: workdir } : {}) });
    try {
      for (;;) {
        if (rt.removed) throw new Error('目标项目组在巡检过程中被删除了');
        const t = rt.trace(msgId);
        if (t.state === 'gone') throw new Error('巡检任务没有做：排队时被停止了');
        if (t.state === 'ended') {
          if (t.end !== 'done') throw new Error(t.error ? `项目组的任务${word[t.end] ?? '没有完成'}：${t.error}` : `项目组的任务${word[t.end] ?? '没有完成'}`);
          const result = (t.result ?? '项目组做完了，没有留下总结。').slice(0, 4000);
          return { summary: t.accepted === false ? `（监工验收没通过）\n${result}` : result };
        }
        await tick();
      }
    } catch (e) {
      // 巡检被删了、应用要关了：组里这个任务也停下来（别的排队消息照常处理）
      if (ctx.signal.aborted && !rt.removed && !this.shuttingDown) rt.cancelMessage(msgId, `定时巡检「${job.name}」被停止了`);
      throw e;
    }
  }

  async cancelGroupTask(groupId: string): Promise<void> {
    await this.init();
    this.groups.get(groupId)?.cancel();
  }

  async answerGroup(groupId: string, askId: string, choice: string, note?: string): Promise<void> {
    await this.init();
    const rt = this.groups.get(groupId);
    if (!rt) throw new Error('这个任务已经结束了');
    rt.answer(String(askId ?? ''), String(choice ?? ''), note);
  }

  async requestGroupReport(groupId: string): Promise<void> {
    const rt = await this.group(groupId);
    rt.requestReport('manual');
  }

  async saveGroupBlueprint(groupId: string, markdown: string): Promise<GroupBlueprint> {
    const rt = await this.group(groupId);
    return { ...rt.saveBlueprint(String(markdown ?? '')) };
  }

  // ---------------- CEO ----------------

  /** CEO 的对话和现在的状态（还没任命时 summary 里没有 config） */
  async getCeo(): Promise<CeoDetail> {
    await this.init();
    const c = this.ceo!;
    return { summary: c.summary(), events: [...c.events] };
  }

  /** 任命 CEO，或者改它的设置（称呼、用哪个 agent、经营方针、招人要不要先问你、人数上限、要不要主动汇报） */
  async setupCeo(config: CeoConfig): Promise<CeoSummary> {
    await this.init();
    const cfg = normalizeCeoConfig(config);
    this.requireKnownAgent(cfg.agent, 'CEO ');
    const clash = this.staff.list().find((e) => sameName(e.name, cfg.name));
    if (clash) throw new Error(`已经有一个叫「${clash.name}」的员工了，给 CEO 换个称呼吧`);
    await this.ceo!.setup(cfg);
    return this.ceo!.summary();
  }

  async sendCeoMessage(text: string): Promise<void> {
    await this.init();
    this.ceo!.send(String(text ?? ''));
  }

  async updateCeoBoard(command: import('../shared/ceoBoard').BoardCommand): Promise<void> {
    await this.init();
    this.ceo!.updateBoard(command);
  }

  async cancelCeo(): Promise<void> {
    await this.init();
    this.ceo!.cancel();
  }

  /** 批准或者拒绝 CEO 的提议（招聘、解聘） */
  async decideCeoProposal(proposalId: string, approve: boolean, note?: string): Promise<void> {
    await this.init();
    await this.ceo!.decide(String(proposalId ?? ''), approve === true, typeof note === 'string' ? note : undefined);
  }

  async answerCeo(askId: string, choice: string, note?: string): Promise<void> {
    await this.init();
    this.ceo!.answer(String(askId ?? ''), String(choice ?? ''), note);
  }

  /** 员工的名字不能和 CEO 的称呼撞上（对话里分不清是谁） */
  private checkNotCeoName(name: string): void {
    const ceo = this.ceo?.config?.name;
    if (ceo && sameName(name, ceo)) throw new Error(`「${oneLine(name)}」是 CEO 的称呼，换个名字吧`);
  }

  /** CEO 眼里的项目组（按建立先后） */
  private async ceoTeams(): Promise<CeoTeamView[]> {
    const list = await this.groupStore.list();
    return list
      .filter((r) => r.config)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => {
        const rt = this.groups.get(r.id);
        const cfg = rt?.config ?? r.config;
        const sum = rt?.summary() ?? groupSummary(r);
        const names = memberNames(cfg.members, (a) => this.nameOf(a));
        return {
          id: r.id,
          name: cfg.name,
          cwd: cfg.cwd,
          style: cfg.style,
          status: sum.status,
          createdAt: r.createdAt,
          ...(cfg.goal ? { goal: cfg.goal } : {}),
          members: cfg.members.map((m) => ({
            ...(m.employeeId ? { employeeId: m.employeeId } : {}),
            name: names[m.id],
            lead: m.id === cfg.coordinator && isLedStyle(cfg.style),
            permission: m.permission,
          })),
          queued: sum.queued,
          ...(sum.preview ? { preview: sum.preview } : {}),
        };
      });
  }

  /** 公司现在的样子：员工、项目组、员工能用的 agent（演示 agent 只在设置里打开了、或者已经有人在用时才算） */
  private async ceoSnapshot(): Promise<CeoSnapshot> {
    const teams = await this.ceoTeams();
    const employees = this.staff.list();
    const statuses = this.knownStatuses();
    const ids: AgentId[] = [...this.settings.nativeAgents, ...this.settings.customAgents.map((d) => d.id)];
    if (this.settings.showMockAgent || this.ceo?.config?.agent === 'mock' || employees.some((e) => e.agent === 'mock')) ids.push('mock');
    const agents = ids.map((id) => {
      const st = statuses.find((x) => x.id === id);
      const ready = id === 'mock' || Boolean(st?.installed && st.loggedIn !== false);
      const note = ready ? undefined : !st ? 'not checked yet' : !st.installed ? 'not installed' : 'not logged in';
      return { id, name: this.nameOf(id), ready, ...(note ? { note } : {}) };
    });
    return { employees, teams, agents };
  }

  /** CEO 组建的项目组：成员都能改文件（不给完全权限），智能选择协同方式，规划师和监工用 CEO 的 agent，不配汇报员（CEO 向你汇报） */
  private async createCeoTeam(input: CeoTeamInput): Promise<{ id: string; name: string; cwd: string }> {
    const ceo = this.ceo?.config;
    if (!ceo) throw new Error('还没有任命 CEO');
    const members: GroupMember[] = input.memberIds.map((id) => {
      const e = this.staff.get(id);
      if (!e) throw new Error('有个员工已经不在了');
      return this.asMember({ id: newId('m'), agent: e.agent, permission: 'edit' }, e);
    });
    const lead = members.find((m) => m.employeeId === input.leadId) ?? members[0];
    const oversight = { agent: ceo.agent, ...(ceo.model ? { model: ceo.model } : {}) };
    const id = await this.createGroup({
      name: input.name,
      cwd: input.cwd,
      ...(input.goal ? { goal: input.goal } : {}),
      style: input.style,
      members,
      coordinator: lead?.id,
      options: {},
      reporter: null,
      planner: { ...oversight, approve: false, writeDocs: false },
      supervisor: { ...oversight, fixRounds: FIX_ROUNDS.default, peekMin: PEEK_MIN.default },
    } as GroupConfig);
    const rt = this.groups.get(id)!;
    return { id, name: rt.config.name, cwd: rt.config.cwd };
  }

  /**
   * 把员工调进项目组（和界面上「拉人进组」一样）：负责人主持的方式直接加；预设流程放进还能加人、最对口的角色。
   * 项目组得空着。返回调进去的人的名字
   */
  private async addToTeam(groupId: string, employeeIds: string[]): Promise<string[]> {
    const rt = await this.group(groupId);
    if (rt.running) throw new Error(`「${rt.config.name}」正在做任务，等它做完再调人`);
    const c = rt.config;
    if (c.reviewerId && employeeIds.includes(c.reviewerId)) throw new Error('独立审查员不可调入实现组');
    const have = new Set(c.members.map((m) => m.employeeId));
    const add: Employee[] = [];
    for (const id of employeeIds) {
      const e = this.staff.get(id);
      if (e && !have.has(e.id) && !add.some((x) => x.id === e.id)) add.push(e);
    }
    if (!add.length) return [];
    if (c.members.length + add.length > MAX_GROUP_MEMBERS) throw new Error(`项目组里最多 ${MAX_GROUP_MEMBERS} 个成员`);
    const members = [...c.members];
    for (const e of add) {
      const m = this.asMember({ id: newId('m'), agent: e.agent, permission: 'edit' }, e);
      if (!isLedStyle(c.style)) {
        const mode = MODE_MAP[c.style];
        const room = mode.roles.filter((r) => members.filter((x) => x.role === r.key).length < r.max);
        const def = bestRole(roleCandidate(m, e), room);
        if (!def) throw new Error(`「${c.name}」用的「${mode.name}」流程角色都满了，调不进人（可以请你在项目组设置里换成「智能选择」）`);
        m.role = def.key;
        if (def.permissionFixed) m.permission = def.defaultPermission;
      }
      members.push(m);
    }
    await rt.updateConfig(await this.normalizeGroup({ ...c, members }));
    return add.map((e) => e.name);
  }

  /** 把员工移出项目组；他是负责人时换成第一个成员。组里至少要留 1 个人 */
  private async removeMember(rt: GroupRuntime, employeeId: string): Promise<void> {
    const c = rt.config;
    const target = c.members.find((m) => m.employeeId === employeeId);
    if (!target) throw new Error(`他不在「${c.name}」里`);
    const members = c.members.filter((m) => m.id !== target.id);
    if (!members.length) throw new Error(`「${c.name}」里至少要留 1 个成员`);
    const coordinator = c.coordinator && c.coordinator !== target.id ? c.coordinator : members[0].id;
    await rt.updateConfig(await this.normalizeGroup({ ...c, members, coordinator }));
  }

  /** CEO 的解聘（你批准之后）：先把他移出所在的项目组（这些组得空着，也不能只剩他一个），再解聘 */
  private async fireEmployee(id: string): Promise<{ teams: string[] }> {
    const e = this.staff.get(String(id ?? ''));
    if (!e) throw new Error('这个员工已经不在了');
    const groups = await this.groupsWith(e.id);
    const busy = groups.find((g) => g.running);
    if (busy) throw new Error(`${e.name}所在的项目组「${busy.config.name}」正在做任务，等它做完再解聘`);
    if (groups.some(g => g.config.reviewerId === id)) throw new Error('请先在项目组设置中更换独立审查员');
    const only = groups.find((g) => g.config.members.length <= 1);
    if (only) throw new Error(`${e.name}是项目组「${only.config.name}」唯一的成员，先给这个组调别人进去，再解聘`);
    for (const g of groups) await this.removeMember(g, e.id);
    await this.staff.remove(e.id);
    return { teams: groups.map((g) => g.config.name) };
  }

  // ---------------- V1/V2/V3 通用工作台（编程 + 科研/文档） ----------------

  async wbListCheckpoints(groupId: string): Promise<CheckpointRecord[]> {
    await this.init();
    return this.checkpoints.listCheckpoints(String(groupId ?? ''));
  }

  async wbCreateCheckpoint(groupId: string, label: string, turnId?: string): Promise<CheckpointRecord> {
    const rt = await this.group(groupId);
    return this.checkpoints.createCheckpoint({
      groupId,
      cwd: rt.config.cwd,
      label: String(label ?? '').trim() || '工作区快照',
      ...(turnId ? { turnId } : {}),
    });
  }

  async wbGetDiff(groupId: string, baseCheckpointId?: string): Promise<WorkspaceDiffResult> {
    const rt = await this.group(groupId);
    return this.checkpoints.getWorkspaceDiff({
      groupId,
      cwd: rt.config.cwd,
      ...(baseCheckpointId ? { baseCheckpointId } : {}),
    });
  }

  async wbRevertCheckpoint(groupId: string, checkpointId: string): Promise<{ ok: boolean; restoredRef: string; backupCheckpointId: string }> {
    await this.group(groupId);
    return this.checkpoints.revertToCheckpoint(groupId, checkpointId);
  }

  async wbCommitChanges(groupId: string, message: string): Promise<GitDeliveryResult> {
    const rt = await this.group(groupId);
    return this.checkpoints.commitChanges(rt.config.cwd, String(message ?? '').trim());
  }

  async wbCreatePr(groupId: string, opts: { title: string; body?: string; draft?: boolean }): Promise<GitDeliveryResult> {
    const rt = await this.group(groupId);
    return this.checkpoints.createPullRequest(rt.config.cwd, opts);
  }

  async wbListFiles(cwd: string, query?: string, limit?: number): Promise<WorkspaceFileItem[]> {
    await this.init();
    const target = resolve(expandHome(String(cwd ?? '')));
    return listWorkspaceFiles(target, query, limit);
  }

  async wbListSlashPrompts(cwd?: string): Promise<SlashPromptTemplate[]> {
    await this.init();
    const target = cwd ? resolve(expandHome(String(cwd))) : undefined;
    return loadSlashPrompts(target);
  }

  async wbSaveAttachment(groupId: string, upload: AttachmentUpload): Promise<SavedAttachment> {
    await this.group(groupId);
    return saveAttachment(this.dataDir, groupId, upload);
  }

  async wbExportReport(groupId: string, format: 'markdown' | 'html', saveToDisk = false): Promise<ExportReportResult> {
    const rt = await this.group(groupId);
    const outputDir = saveToDisk ? join(rt.config.cwd, '.agentcollab', 'reports') : undefined;
    return exportGroupReport({
      config: structuredClone(rt.config),
      events: [...rt.events],
      blueprint: rt.blueprint ? { ...rt.blueprint } : undefined,
      format: format === 'html' ? 'html' : 'markdown',
      ...(outputDir ? { outputDir } : {}),
    });
  }

  async wbBuildSummaryHandoff(groupId: string): Promise<SummaryHandoffResult> {
    const rt = await this.group(groupId);
    return buildSummaryHandoff({
      config: structuredClone(rt.config),
      events: [...rt.events],
      blueprint: rt.blueprint ? { ...rt.blueprint } : undefined,
    });
  }

  async wbOpenExternalApp(cwd: string, app: ExternalApp): Promise<{ ok: boolean; message?: string }> {
    await this.init();
    return openInApp(app, resolve(expandHome(String(cwd ?? ''))));
  }

  async wbGetGroupMeta(groupId: string): Promise<WorkbenchGroupMeta> {
    await this.init();
    return this.wbPolicies.get(String(groupId ?? ''));
  }

  async wbSaveGroupMeta(groupId: string, patch: Partial<WorkbenchGroupMeta>): Promise<WorkbenchGroupMeta> {
    await this.group(groupId);
    return this.wbPolicies.set(groupId, patch ?? {});
  }

  async wbGetBudgetStatus(groupId: string): Promise<BudgetStatus> {
    const rt = await this.group(groupId);
    return this.budgetOf(rt);
  }

  private budgetOf(rt: GroupRuntime): BudgetStatus {
    const policy = normalizeBudgetPolicy(this.wbPolicies.get(rt.id).budget ?? DEFAULT_BUDGET_POLICY);
    return evaluateBudget(policy, groupUsage(rt.events));
  }

  /** 项目组的工作台策略（每一步现取）：开了预算熔断、开了安全护栏、选了项目形态才有 */
  private groupPolicies(groupId: string): GroupPolicies | undefined {
    let meta: WorkbenchGroupMeta;
    try {
      meta = this.wbPolicies.get(groupId);
    } catch {
      return undefined;
    }
    const budget = meta.budget?.enabled ? normalizeBudgetPolicy(meta.budget) : undefined;
    const guardrail = meta.guardrail ? normalizeGuardrailPolicy(meta.guardrail) : undefined;
    const projectKind = meta.projectKind && meta.projectKind !== 'auto' ? meta.projectKind : undefined;
    const rt = this.groups.get(groupId);
    if ((!budget || !rt) && !guardrail?.enabled && !projectKind) return undefined;
    return {
      ...(budget && rt ? { budget: () => this.budgetOf(rt), pauseOnExceed: budget.pauseOnExceed } : {}),
      ...(guardrail?.enabled ? { guardrail } : {}),
      ...(projectKind ? { projectKind } : {}),
      shadowRoot: join(this.dataDir, 'shadow-repos'),
      backupRoot: join(this.dataDir, 'guard-backups', groupId.replace(/[^\w-]/g, '_')),
    };
  }

  async wbListRules(cwd: string, activePaths?: string[]): Promise<WorkspaceRule[]> {
    await this.init();
    return loadWorkspaceRules(resolve(expandHome(String(cwd ?? ''))), activePaths);
  }

  async wbSaveRule(
    cwd: string,
    input: { name: string; description: string; globs: string[]; alwaysApply: boolean; body: string },
  ): Promise<WorkspaceRule> {
    await this.init();
    return saveWorkspaceRule(resolve(expandHome(String(cwd ?? ''))), input);
  }

  async wbDeleteRule(cwd: string, name: string): Promise<void> {
    await this.init();
    await deleteWorkspaceRule(resolve(expandHome(String(cwd ?? ''))), name);
  }

  async wbGetArtifacts(groupId: string): Promise<{ artifacts: ExtractedArtifact[]; previewUrls: PreviewUrlHint[] }> {
    const rt = await this.group(groupId);
    return extractArtifactsFromEvents([...rt.events]);
  }

  async wbSaveArtifact(groupId: string, artifact: ExtractedArtifact, filename?: string): Promise<{ path: string }> {
    const rt = await this.group(groupId);
    const savedPath = await saveArtifactToFile(rt.config.cwd, artifact, filename);
    return { path: savedPath };
  }

  async wbGetCageStatus(cwd?: string, live?: boolean, force?: boolean): Promise<CageNodeStatus> {
    await this.init();
    const status = await detectCageStatus({
      projectDir: cwd ? resolve(expandHome(String(cwd))) : undefined,
      customAgents: this.settings.customAgents,
    });
    // Do not export configured project paths through IPC or the mobile API.
    delete status.inheritedFrom;
    delete status.projectDir;
    return status;
  }

  async wbOpenCageView(
    view: 'collab' | 'accounts' | 'storage',
    projectDir?: string,
  ): Promise<{ ok: boolean; url: string; error?: string }> {
    await this.init();
    const safeView = view === 'accounts' || view === 'storage' ? view : 'collab';
    const normDir = projectDir && String(projectDir).trim() ? resolve(expandHome(String(projectDir).trim())) : undefined;
    const cage = await this.wbGetCageStatus(normDir, false, false);
    const rawBase = (cage.cageUiUrl || 'http://127.0.0.1:18924').trim();
    const base = (/^https?:\/\//i.test(rawBase) ? rawBase : 'http://127.0.0.1:18924').replace(/\/+$/, '');
    const url = `${base}#${safeView}${normDir ? `?dir=${encodeURIComponent(normDir)}` : ''}`;

    // A deep link may open an existing UI, never infer or spawn a server from an ACP path.
    const opened = await openExternalUrlSafe(url);
    return opened.ok ? { ok: true, url } : { ok: false, url, error: opened.error };
  }

  async wbHireTeamPreset(presetId: TeamPresetId): Promise<Employee[]> {
    await this.init();
    const preset = TEAM_PRESETS[presetId] ?? TEAM_PRESETS.coding;
    // 用你添加的 agent：优先装好、登录了的；一个都没添加就说清楚（不拿演示 agent 凑数）
    const added: AgentId[] = [...this.settings.nativeAgents, ...this.settings.customAgents.map((d) => d.id)];
    if (!added.length) throw new Error('还没有添加任何 agent：先在「设置 → Agent 管理」里添加一个（比如 Claude Code），再招团队');
    const statuses = this.knownStatuses();
    const defaultAgent = added.find((id) => statuses.some((st) => st.id === id && st.installed && st.loggedIn !== false)) ?? added[0];
    const cageAgent = this.settings.customAgents.find((a) => /cage/i.test(a.name) || /cage-acp/i.test(a.args.join(' ')))?.id;
    const created: Employee[] = [];
    for (const m of preset.members) {
      let name = m.name;
      let suffix = 2;
      while (this.staff.list().some((e) => sameName(e.name, name))) {
        name = `${m.name}${suffix++}`;
      }
      const chosenAgent = presetId === 'research' && m.defaultPermission === 'read' && cageAgent ? cageAgent : defaultAgent;
      const emp = await this.staff.create({
        name,
        agent: chosenAgent,
        title: m.title,
        focus: m.focus,
        intro: m.intro,
        skills: m.skills,
      });
      created.push(emp);
    }
    return created;
  }

  async wbSearchDocs(cwd: string, query: string, opts?: { limit?: number; extFilter?: string[] }): Promise<DocSearchResult> {
    await this.init();
    return this.docIndex.search(resolve(expandHome(String(cwd ?? ''))), String(query ?? ''), opts);
  }

  async wbListAutomations(): Promise<AutomationJob[]> {
    await this.init();
    return this.automations.listJobs();
  }

  async wbCreateAutomation(input: AutomationJobInput): Promise<AutomationJob> {
    await this.init();
    return this.automations.createJob(input);
  }

  async wbUpdateAutomation(id: string, patch: Partial<AutomationJobInput>): Promise<AutomationJob> {
    await this.init();
    return this.automations.updateJob(id, patch);
  }

  async wbDeleteAutomation(id: string): Promise<void> {
    await this.init();
    this.automations.deleteJob(id);
  }

  /** 立即跑一次：马上返回（状态「运行中」），跑完时通过推送让界面刷新 */
  async wbRunAutomationNow(id: string): Promise<AutomationRunRecord> {
    await this.init();
    const { run, done } = this.automations.startJob(String(id ?? ''));
    void done;
    return run;
  }

  async wbListAutomationRuns(limit?: number): Promise<AutomationRunRecord[]> {
    await this.init();
    return this.automations.listRuns(limit);
  }

  async wbPreviewAutomationRun(runId: string): Promise<AutomationPreview> {
    await this.init();
    return this.automations.previewRun(runId);
  }

  async wbDecideAutomationRun(runId: string, decision: ReviewAction, expected: ReviewSnapshot): Promise<AutomationRunRecord> {
    await this.init();
    return this.automations.decideRun(runId, decision, expected);
  }

  async wbGetRemoteStatus(): Promise<RemoteServerStatus> {
    await this.init();
    return this.remoteServer.getStatus();
  }

  async wbStartRemote(override?: Partial<RemoteServerConfig>): Promise<RemoteServerStatus> {
    await this.init();
    return this.remoteServer.start(override);
  }

  async wbStopRemote(): Promise<RemoteServerStatus> {
    await this.init();
    return this.remoteServer.stop();
  }

  async wbRotateRemoteToken(): Promise<RemoteServerStatus> {
    await this.init();
    return this.remoteServer.rotateToken();
  }

  async wbGetWeComStatus(): Promise<WeComBotStatus> {
    await this.init();
    return this.wecomBridge.getStatus();
  }

  async wbSaveWeComConfig(patch: WeComBotConfigPatch): Promise<WeComBotStatus> {
    await this.init();
    return this.wecomBridge.saveConfig(patch);
  }

  async wbStartWeCom(): Promise<WeComBotStatus> {
    await this.init();
    return this.wecomBridge.start();
  }

  async wbStopWeCom(): Promise<WeComBotStatus> {
    await this.init();
    return this.wecomBridge.stop();
  }

  async wbBindWeComChat(chatId: string, groupId: string | null): Promise<WeComBotStatus> {
    await this.init();
    return this.wecomBridge.bindChat(chatId, groupId);
  }

  async wbTestWeComPush(chatId?: string, text?: string): Promise<{ ok: boolean; error?: string }> {
    await this.init();
    return this.wecomBridge.testPush(chatId, text);
  }

  async wbSyncWeComGroups(opts?: { groupId?: string; replayHistory?: boolean }) {
    await this.init();
    return this.wecomBridge.syncGroups(opts);
  }

  async wbReplayWeComHistory(groupId: string, opts?: { chatId?: string; count?: number }) {
    await this.init();
    return this.wecomBridge.replayHistory(groupId, opts);
  }

  async wbGetWeComEgressIp(viaCageSsh?: boolean) {
    await this.init();
    return this.wecomBridge.getEgressIp(viaCageSsh);
  }

  async wbListInbox(): Promise<InboxItem[]> {
    await this.init();
    const groups = await this.listGroups();
    const budgetPaused: { groupId: string; groupName: string; message: string; ts: number }[] = [];
    for (const g of groups) {
      const meta = this.wbPolicies.get(g.id);
      if (!meta.budget?.enabled) continue;
      const b = await this.wbGetBudgetStatus(g.id).catch(() => undefined);
      if (b && b.state === 'exceeded') {
        budgetPaused.push({ groupId: g.id, groupName: g.name, message: b.message ?? '已达到预算上限', ts: g.updatedAt });
      }
    }
    return collectInboxItems({
      groups,
      ceo: this.ceo?.summary(),
      ceoEvents: this.ceo ? [...this.ceo.events] : [],
      automationRuns: this.automations.listRuns(0),
      lessons: this.lessons.list(),
      budgetPaused,
    });
  }

  // ---------------- 事件流 ----------------

  private emitEvent(run: ActiveRun, body: RunEventBody): void {
    if (body.type === 'turn.event') {
      const merged = mergeDelta(run.buffer[run.buffer.length - 1], body);
      if (merged) run.buffer[run.buffer.length - 1] = merged;
      else run.buffer.push(body);
      run.timer ??= setTimeout(() => this.flush(run), this.flushMs);
      return;
    }
    run.buffer.push(body);
    this.flush(run);
    if (body.type === 'ask') this.setStatus(run, 'waiting');
    else if (body.type === 'answer' && run.waiters.size <= 1) this.setStatus(run, 'running');
  }

  private flush(run: ActiveRun): void {
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (!run.buffer.length) return;
    const ts = Date.now();
    // agent 有可能把拿到的密钥打印出来（比如回显环境变量）：落盘和推送之前抹掉
    const events = run.buffer.splice(0).map((b) => ({ ...redactDeep(b, run.secrets), seq: ++run.seq, ts }) as RunEvent);
    run.events.push(...events);
    void this.store.appendEvents(run.summary.id, events);
    this.push({ kind: 'events', runId: run.summary.id, events });
  }

  private setStatus(run: ActiveRun, status: RunStatus): void {
    if (run.summary.status === status) return;
    run.summary = { ...run.summary, status, updatedAt: Date.now() };
    void this.store.saveSummary(run.summary);
    this.push({ kind: 'run', summary: run.summary });
  }
}
