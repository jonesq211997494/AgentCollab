// 界面状态（zustand）：当前栏目（CEO / 项目组 / 员工 / 用量 / 设置）和设置里的分页（常规 / Agent 接入 / 协同运行 / CLI / 错误记忆；CLI 自己的状态在 cli.ts）、
// 路由、运行列表、各运行的时间线视图、CEO 和你的对话、项目组、员工、错误记忆、agent 状态、设置、新建草稿，
// 以及用量监控的运行状态和它推来的事件（转给嵌在 iframe 里的用量监控页）。
import { create } from 'zustand';
import { BUILTIN_AGENTS, isNativeAgent } from '../../shared/agents';
import { COORDINATOR_PID, MAX_GROUP_MEMBERS, assignRoles, bestRole, defaultGroupOptions, isLedStyle, roleCandidate } from '../../shared/groups';
import { rankStaff } from '../../shared/staff';
import { defaultPlanner, defaultSupervisor } from '../../shared/oversight';
import { MODE_MAP, defaultOptions } from '../../shared/modes';
import {
  type AccountInput,
  type AccountPatch,
  type AcpRegistryView,
  type AddAgentInput,
  type AgentAccountsInfo,
  type AgentId,
  type AgentStatus,
  type CeoConfig,
  type CeoEvent,
  type CeoNoticeLevel,
  type CeoSummary,
  type CustomAgentDef,
  type CustomAgentInput,
  type Employee,
  type EmployeeInput,
  type EmployeePatch,
  type GroupConfig,
  type GroupEvent,
  type GroupNoticeLevel,
  type GroupMember,
  type GroupStyle,
  type GroupSummary,
  type KnowledgeInput,
  type Lesson,
  type LessonInput,
  type LoginMethod,
  type ModeId,
  type MonitorState,
  type NativeAgentId,
  type NativeCandidate,
  type ParticipantConfig,
  type PermissionLevel,
  type PlannerConfig,
  type PushMessage,
  type RunConfig,
  type RunSummary,
  type Settings,
  type SettingsPatch,
  type SupervisorConfig,
  type UpdateState,
} from '../../shared/types';
import { bridge, call, cleanError, setNotifier } from './api';
import { applyEvents, emptyView, type RunView } from './timeline';

/** 「设置 → 协同运行」的页面：新建协作、一次协作的过程 */
export type Route = { page: 'new' } | { page: 'run'; runId: string };
/** 「项目组」栏的页面：新建项目组、项目组的对话、项目组设置 */
/** empty：还没有项目组时的空状态（点「新建项目组」再进表单） */
export type GroupRoute = { page: 'empty' } | { page: 'new' } | { page: 'group'; groupId: string } | { page: 'edit'; groupId: string };
export type Theme = 'system' | 'light' | 'dark';
/** 左侧切换栏：CEO / 待办 / 项目组 / 员工 / 用量；最下面是设置 */
export type Section = 'ceo' | 'inbox' | 'group' | 'staff' | 'monitor' | 'settings';
/** 「设置」里的分页：常规 / Agent 管理 / 协同运行 / CLI 窗口 / 错误记忆 / 定时巡检 / 远程访问 */
export type SettingsTab = 'general' | 'agents' | 'collab' | 'cli' | 'memory' | 'automations' | 'remote';
export const SETTINGS_TABS: SettingsTab[] = ['general', 'agents', 'collab', 'cli', 'memory', 'automations', 'remote'];

/** 「招聘员工」「修改员工资料」对话框 */
export interface EmployeeDialogState {
  /** 修改哪个员工；为空是招聘新员工 */
  id?: string;
  /** 招聘时预先填好的 */
  preset?: Partial<EmployeeInput>;
  /** 招好（改好）之后做的事，比如把他拉进正在编辑的项目组 */
  onDone?: (e: Employee) => void;
}

/** 「修改错误记忆」对话框（错误记忆都由 agent 自动记，这里只能改） */
export interface LessonDialogState {
  /** 改哪一条 */
  id: string;
}

export interface Draft {
  mode: ModeId;
  cwd: string;
  title: string;
  task: string;
  participants: ParticipantConfig[];
  options: Record<string, unknown>;
  /** 规划师（null：不要） */
  planner?: PlannerConfig | null;
  /** 监工（null：不要） */
  supervisor?: SupervisorConfig | null;
}

/** 一键安装的进度（按 agent 编号） */
export interface InstallState {
  running: boolean;
  lines: string[];
  error?: string;
}

export type AddAgentTab = 'local' | 'registry' | 'manual' | 'scan';

/** 一次登录的过程（按 agent 记，同一个 agent 同时只有一次） */
export interface LoginState {
  /** 后端返回编号之前推送就可能到了，所以可以暂时为空 */
  loginId?: string;
  methodId: string;
  methodName: string;
  kind: LoginMethod['kind'];
  running: boolean;
  lines: string[];
  /** 输出里出现过的链接（登录页） */
  urls: string[];
  /** 登录命令停下来等输入时打印的提示 */
  prompt?: string;
  ok?: boolean;
  error?: string;
  /** 给哪个账号登录（这个 agent 登录了几个账号时） */
  accountId?: string;
  accountName?: string;
  /** 「用 Claude 桌面端授权」：授权页交给桌面端打开 */
  desktop?: boolean;
  /** 交给桌面端了没有（还没结果时为空） */
  desktopOpen?: { ok: boolean; error?: string };
}

export interface Toast {
  id: number;
  text: string;
  /** 第二行的说明 */
  detail?: string;
  level: 'info' | 'success' | 'warn' | 'error';
  /** 点击提示时做的事 */
  action?: () => void;
}

interface State {
  ready: boolean;
  initError?: string;
  route: Route;
  runs: RunSummary[];
  views: Record<string, RunView>;
  agents?: AgentStatus[];
  agentsLoading: boolean;
  /** ACP 目录（打开「添加 agent」时加载） */
  registry?: AcpRegistryView;
  registryLoading: boolean;
  /** 原生适配的三家在本机的情况（打开「添加 agent」或者还没添加任何 agent 时检测） */
  natives?: NativeCandidate[];
  nativesLoading: boolean;
  installs: Record<string, InstallState>;
  /** 「添加 agent」对话框：打开时是哪一页 */
  addDialog?: AddAgentTab;
  /** 「登录与 API」对话框：给哪个 agent 打开的 */
  authDialog?: AgentId;
  logins: Record<string, LoginState>;
  /** 各 agent 登录的几个账号（打开「Agent 管理」或「登录与 API」时加载，之后跟着推送更新） */
  accounts: Record<string, AgentAccountsInfo>;
  settings?: Settings;
  draft?: Draft;
  toasts: Toast[];
  /** 软件自己的确认对话框（代替系统原生的 window.confirm） */
  confirmReq?: ConfirmRequest;
  /** 窄窗口里右侧栏是不是打开着（宽窗口里右侧栏一直显示） */
  sideOpen: boolean;
  /** 手机（很窄的屏幕）上项目组、员工这两栏现在看的是详情；否则看的是列表。宽屏上两样一起显示，用不到 */
  phoneDetail: Partial<Record<'group' | 'staff', boolean>>;
  theme: Theme;
  section: Section;
  settingsTab: SettingsTab;
  /** CEO 的状态（还没读出来时为空；还没任命时 config 为空） */
  ceo?: CeoSummary;
  /** 你和 CEO 的对话 */
  ceoView: RunView;
  /** 不在「CEO」栏时 CEO 新说的话、新的提议、项目组交回的结果 */
  ceoUnread: number;
  /** 用量监控（子进程）的状态；还没查到时为空 */
  monitor?: MonitorState;
  /** 软件更新的状态（设置 → 常规 → 软件更新）；还没读到时为空 */
  update?: UpdateState;
  /** 不在「用量」栏时收到的用量提醒条数（切换栏上的红点） */
  monitorUnread: number;
  /** 项目组列表（最近有动静的在前） */
  groups: GroupSummary[];
  groupRoute: GroupRoute;
  /** 各项目组的时间线 */
  groupViews: Record<string, RunView>;
  /** 没在看的项目组里新来的消息条数 */
  groupUnread: Record<string, number>;
  /** 新建项目组的草稿 */
  groupDraft?: GroupConfig;
  /** 员工（启动时读出来，之后跟着推送更新） */
  employees: Employee[];
  /** 「员工」栏里看的是谁 */
  staffSelected?: string;
  /** 不在「员工」栏时员工升级的次数（切换栏上的数字） */
  staffUnread: number;
  employeeDialog?: EmployeeDialogState;
  /** 错误记忆（所有项目共用；打开「错误记忆」时才加载，之后跟着推送更新） */
  lessons?: Lesson[];
  /** 没在看「错误记忆」时 agent 新记下的条数 */
  memoryUnread: number;
  /** 打开「错误记忆」时要突出显示的那一条 */
  memoryFocus?: string;
  lessonDialog?: LessonDialogState;
  /** 全局 Ctrl+K 命令面板 */
  cmdOpen: boolean;
}

function readTheme(): Theme {
  try {
    const t = localStorage.getItem('agent-collab-theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

const SECTION_KEY = 'agent-collab-section';
const SETTINGS_TAB_KEY = 'agent-collab-settings-tab';
const GROUP_KEY = 'agent-collab-group';
const STAFF_KEY = 'agent-collab-staff';

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 忽略 */
  }
}

/** 窗口带着 #group=编号 打开（点了项目组的通知）时要打开的项目组 */
function hashGroup(): string | undefined {
  const m = /^#group=(.+)$/.exec(location.hash);
  return m ? decodeURIComponent(m[1]) : undefined;
}

function isSettingsTab(v: unknown): v is SettingsTab {
  return SETTINGS_TABS.includes(v as SettingsTab);
}

/**
 * 启动时的栏目：窗口带着 #monitor 打开（托盘菜单、通知）时直接到用量，带着 #group= 时到项目组，带着 #ceo 时到 CEO，否则回到上次的栏目。
 * 以前单独的「协同」「CLI」「记忆」栏现在是设置里的分页：上次停在那里的，打开设置里对应的那一页。
 */
function readStart(): { section: Section; settingsTab: SettingsTab } {
  const tab = readLocal(SETTINGS_TAB_KEY);
  const settingsTab: SettingsTab = isSettingsTab(tab) ? tab : 'general';
  if (location.hash === '#monitor') return { section: 'monitor', settingsTab };
  if (hashGroup()) return { section: 'group', settingsTab };
  if (location.hash === '#ceo') return { section: 'ceo', settingsTab };
  const v = readLocal(SECTION_KEY);
  if (v === 'ceo' || v === 'inbox' || v === 'group' || v === 'staff' || v === 'monitor' || v === 'settings') return { section: v, settingsTab };
  if (v === 'collab' || v === 'cli' || v === 'memory') return { section: 'settings', settingsTab: v };
  return { section: 'group', settingsTab };
}

const start = readStart();

export const useStore = create<State>(() => ({
  ready: false,
  route: { page: 'new' },
  runs: [],
  views: {},
  agentsLoading: false,
  registryLoading: false,
  nativesLoading: false,
  installs: {},
  logins: {},
  accounts: {},
  toasts: [],
  sideOpen: false,
  phoneDetail: {},
  theme: readTheme(),
  section: start.section,
  settingsTab: start.settingsTab,
  ceoView: emptyView('ceo'),
  ceoUnread: 0,
  monitorUnread: 0,
  groups: [],
  groupRoute: { page: 'empty' },
  groupViews: {},
  groupUnread: {},
  employees: [],
  staffSelected: readLocal(STAFF_KEY) ?? undefined,
  staffUnread: 0,
  memoryUnread: 0,
  cmdOpen: false,
}));

const set = useStore.setState;
const get = useStore.getState;

export function setCmdOpen(open: boolean): void {
  set({ cmdOpen: open });
}

// ---------------- 通用 ----------------

let toastSeq = 0;
export function toast(text: string, level: Toast['level'] = 'info', extra?: Pick<Toast, 'detail' | 'action'>): void {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts, { id, text, level, ...extra }] }));
  const ms = extra?.action ? 9000 : level === 'error' ? 7000 : 3500;
  setTimeout(() => dismissToast(id), ms);
}

export function dismissToast(id: number): void {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function clearToasts(): void {
  set({ toasts: [] });
}

export interface ConfirmRequest {
  title: string;
  /** 一两句说清楚会发生什么、能不能恢复 */
  body?: string;
  confirmText?: string;
  /** 删除、解聘这类：红色按钮，默认焦点在「取消」上 */
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

/** 弹出软件自己的确认对话框，点确定返回 true */
export function askConfirm(req: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> {
  get().confirmReq?.resolve(false);
  return new Promise((resolve) => set({ confirmReq: { ...req, resolve } }));
}

export function answerConfirm(ok: boolean): void {
  const req = get().confirmReq;
  set({ confirmReq: undefined });
  req?.resolve(ok);
}

export function setSideOpen(open: boolean): void {
  set({ sideOpen: open });
}

/** 手机上从详情回到列表（或者反过来） */
export function setPhoneDetail(section: 'group' | 'staff', on: boolean): void {
  set((s) => ({ phoneDetail: { ...s.phoneDetail, [section]: on } }));
}

/** 正在看「设置 → 错误记忆」 */
function viewingMemory(s: State): boolean {
  return s.section === 'settings' && s.settingsTab === 'memory';
}

export function setSection(section: Section): void {
  writeLocal(SECTION_KEY, section);
  set(section === 'monitor' ? { section, monitorUnread: 0 } : section === 'staff' ? { section, staffUnread: 0 } : section === 'ceo' ? { section, ceoUnread: 0 } : { section });
  set({ sideOpen: false });
  entered();
}

/** 打开「设置」；tab：到哪一页（不给就停在上次那页） */
export function openSettings(tab?: SettingsTab): void {
  if (tab) {
    writeLocal(SETTINGS_TAB_KEY, tab);
    set({ settingsTab: tab });
  }
  setSection('settings');
}

/** 切到一个栏目（分页）之后：清掉那里的未读，加载要用的 */
function entered(): void {
  const s = get();
  if (viewingMemory(s)) {
    if (s.memoryUnread) set({ memoryUnread: 0 });
    void loadLessons();
  }
  if (s.section === 'group' && s.groupRoute.page === 'group') clearGroupUnread(s.groupRoute.groupId);
}

export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem('agent-collab-theme', theme);
  } catch {
    /* 忽略 */
  }
  set({ theme });
}

export function navigate(route: Route): void {
  set({ route });
  if (route.page === 'run') void loadRun(route.runId);
}

// ---------------- 初始化与推送 ----------------

type MonitorListener = (name: string, payload: unknown) => void;
const monitorListeners = new Set<MonitorListener>();

/** 订阅用量监控推来的事件（tp://…），转给用量监控页；返回取消订阅的函数 */
export function onMonitorEvent(cb: MonitorListener): () => void {
  monitorListeners.add(cb);
  return () => {
    monitorListeners.delete(cb);
  };
}

const ALERT_LEVEL: Record<string, Toast['level']> = { info: 'info', warning: 'warn', critical: 'error' };

/** 不在「用量」栏时来了额度、预算提醒：右下角提示一下，切换栏上显示红点（系统通知由主进程另外发） */
function onMonitorAlert(payload: unknown): void {
  if (get().section === 'monitor' || typeof payload !== 'object' || payload === null) return;
  const a = payload as { title?: unknown; body?: unknown; level?: unknown };
  if (typeof a.title !== 'string') return;
  set((s) => ({ monitorUnread: s.monitorUnread + 1 }));
  toast(`用量提醒：${a.title}`, ALERT_LEVEL[String(a.level)] ?? 'warn', {
    detail: typeof a.body === 'string' ? a.body : undefined,
    action: () => setSection('monitor'),
  });
}

/** 每个新版本只提醒一次 */
let updateToasted = '';
function onUpdate(state: UpdateState): void {
  set({ update: state });
  const v = state.available?.version;
  if (state.phase !== 'available' || !v || v === updateToasted) return;
  updateToasted = v;
  const s = get();
  if (s.section === 'settings' && s.settingsTab === 'general') return;
  toast(`有新版本 ${v}`, 'info', { detail: '到「设置 → 常规 → 软件更新」下载', action: () => openSettings('general') });
}

function onPush(msg: PushMessage): void {
  switch (msg.kind) {
    case 'monitorEvent':
      for (const cb of monitorListeners) cb(msg.name, msg.payload);
      if (msg.name === 'tp://alert') onMonitorAlert(msg.payload);
      break;
    case 'monitorState':
      set({ monitor: msg.state });
      break;
    case 'showMonitor':
      setSection('monitor');
      break;
    case 'update':
      onUpdate(msg.state);
      break;
    case 'events':
      set((s) => {
        const v = s.views[msg.runId];
        if (!v) return {};
        const next = v.loaded ? applyEvents(v, msg.events) : { ...v, pending: [...v.pending, ...msg.events] };
        return { views: { ...s.views, [msg.runId]: next } };
      });
      break;
    case 'run':
      set((s) => ({
        runs: [msg.summary, ...s.runs.filter((r) => r.id !== msg.summary.id)].sort((a, b) => b.createdAt - a.createdAt),
      }));
      break;
    case 'agentStatus':
      set((s) => {
        const st = msg.status;
        // 「本机」页里原生适配的三家（添加没添加都显示）
        const natives = s.natives?.map((n) => (n.id === st.id ? { ...n, status: st } : n));
        // 没添加的（比如检测本机时顺带检测的、刚删掉的）不放进 agent 列表
        if (!isAddedAgent(s.settings, st.id)) return natives ? { natives } : {};
        const list = s.agents ?? [];
        const i = list.findIndex((a) => a.id === st.id);
        return { agents: i >= 0 ? list.map((a, j) => (j === i ? st : a)) : [...list, st], ...(natives ? { natives } : {}) };
      });
      break;
    case 'login': {
      const e = msg.event;
      let ended: LoginState | undefined;
      set((s) => {
        const cur = s.logins[msg.agent];
        // 已经开始了另一次登录（或者没有记录）：旧的推送不要
        if (!cur || (cur.loginId && cur.loginId !== msg.loginId)) return {};
        const next: LoginState = { ...cur, loginId: msg.loginId };
        if (e.type === 'line') next.lines = [...cur.lines, e.text].slice(-300);
        else if (e.type === 'url') next.urls = cur.urls.includes(e.url) ? cur.urls : [...cur.urls, e.url];
        else if (e.type === 'prompt') next.prompt = e.text;
        else if (e.type === 'desktop') next.desktopOpen = { ok: e.ok, ...(e.error ? { error: e.error } : {}) };
        else {
          next.running = false;
          next.ok = e.ok;
          next.error = e.error;
          next.prompt = undefined;
          ended = next;
        }
        return { logins: { ...s.logins, [msg.agent]: next } };
      });
      if (ended?.ok && get().authDialog !== msg.agent) toast(`${agentName(msg.agent)}${ended.accountName ? `「${ended.accountName}」` : ''} 登录成功`, 'success');
      break;
    }
    case 'accounts':
      set((s) => ({ accounts: { ...s.accounts, [msg.info.agent]: msg.info } }));
      break;
    case 'agentInstall':
      set((s) => {
        const cur = s.installs[msg.id] ?? { running: true, lines: [] };
        return { installs: { ...s.installs, [msg.id]: { ...cur, lines: [...cur.lines, msg.line].slice(-200) } } };
      });
      break;
    case 'groupEvents':
      set((s) => {
        const v = s.groupViews[msg.groupId];
        const patch: Partial<State> = {};
        if (v) patch.groupViews = { ...s.groupViews, [msg.groupId]: v.loaded ? applyEvents(v, msg.events) : { ...v, pending: [...v.pending, ...msg.events] } };
        if (!viewingGroup(s, msg.groupId)) {
          const n = msg.events.filter(isUnreadEvent).length;
          if (n) patch.groupUnread = { ...s.groupUnread, [msg.groupId]: (s.groupUnread[msg.groupId] ?? 0) + n };
        }
        return patch;
      });
      break;
    case 'group':
      set((s) => ({ groups: sortGroups([msg.summary, ...s.groups.filter((g) => g.id !== msg.summary.id)]) }));
      break;
    case 'groupDeleted':
      set((s) => {
        const groupViews = { ...s.groupViews };
        delete groupViews[msg.groupId];
        const groupUnread = { ...s.groupUnread };
        delete groupUnread[msg.groupId];
        const groups = s.groups.filter((g) => g.id !== msg.groupId);
        const onIt = 'groupId' in s.groupRoute && s.groupRoute.groupId === msg.groupId;
        const groupRoute: GroupRoute = onIt ? (groups[0] ? { page: 'group', groupId: groups[0].id } : { page: 'empty' }) : s.groupRoute;
        return { groups, groupViews, groupUnread, groupRoute };
      });
      {
        const r = get().groupRoute;
        if (r.page === 'group') void loadGroupView(r.groupId);
      }
      break;
    case 'groupNotice':
      onGroupNotice(msg);
      break;
    case 'showGroup':
      setSection('group');
      navigateGroup({ page: 'group', groupId: msg.groupId });
      break;
    case 'ceoEvents':
      set((s) => {
        const v = s.ceoView;
        const ceoView = v.loaded ? applyEvents(v, msg.events) : { ...v, pending: [...v.pending, ...msg.events] };
        const n = s.section === 'ceo' ? 0 : msg.events.filter(isCeoUnread).length;
        return n ? { ceoView, ceoUnread: s.ceoUnread + n } : { ceoView };
      });
      break;
    case 'ceo':
      set({ ceo: msg.summary });
      break;
    case 'ceoNotice':
      onCeoNotice(msg);
      break;
    case 'showCeo':
      setSection('ceo');
      break;
    case 'employees':
      onEmployees(msg);
      break;
    case 'lessons': {
      const away = !viewingMemory(get());
      set((s) => ({ lessons: msg.lessons, ...(msg.added && away ? { memoryUnread: s.memoryUnread + msg.added } : {}) }));
      if (msg.added && away) {
        const confirm = get().settings?.memory.confirmNew;
        toast(`agent 把这次犯的错自动记进了错误记忆（${msg.added} 条）`, 'info', {
          detail: confirm ? '新记的要你确认之后才会提醒团队，点这里去看看' : '之后相关的任务会提醒团队，点这里查看',
          action: () => openMemory(),
        });
      }
      break;
    }
    case 'runDeleted':
      set((s) => {
        const views = { ...s.views };
        delete views[msg.runId];
        const route: Route = s.route.page === 'run' && s.route.runId === msg.runId ? { page: 'new' } : s.route;
        return { runs: s.runs.filter((r) => r.id !== msg.runId), views, route };
      });
      break;
  }
}

/**
 * 手机远程访问断线又连上了：断开期间漏掉的推送补不回来，
 * 重新拉一遍列表，正在看的项目组、CEO 的记录也重新读
 */
async function resync(): Promise<void> {
  try {
    const [runs, groups, employees] = await Promise.all([call('listRuns'), call('listGroups'), call('listEmployees')]);
    set({ runs, groups: sortGroups(groups), employees, groupViews: {}, views: {}, ceoView: emptyView('ceo') });
    const r = get().groupRoute;
    if (r.page === 'group') void loadGroupView(r.groupId);
    void loadCeo();
  } catch {
    // 又断了：下次连上再拉
  }
}

let initialized = false;
export async function initApp(): Promise<void> {
  if (initialized || !bridge) return;
  initialized = true;
  bridge.subscribe(onPush);
  setNotifier((text) => toast(text, 'info'));
  if (bridge.remote) window.addEventListener('collab-reconnected', () => void resync());
  // 用量监控的状态不影响启动：查不到就当作出错，界面上可以重试（手机远程访问时没有用量监控，不查）
  if (!bridge.remote)
    bridge.monitorState().then(
      (m) => set((s) => (s.monitor ? {} : { monitor: m })),
      (e: unknown) => set((s) => (s.monitor ? {} : { monitor: { phase: 'failed', error: `读取用量监控状态失败：${cleanError(e)}` } })),
    );
  bridge.update?.state().then(
    (u) => set((s) => (s.update ? {} : { update: u })),
    () => undefined,
  );
  try {
    const [runs, settings, groups, employees] = await Promise.all([call('listRuns'), call('getSettings'), call('listGroups'), call('listEmployees')]);
    const sorted = sortGroups(groups);
    // 项目组栏打开哪个组：通知点进来的；否则上次看的；否则最近有动静的；一个都没有就是「新建项目组」
    const want = hashGroup() ?? readLocal(GROUP_KEY) ?? undefined;
    const first = sorted.find((g) => g.id === want) ?? sorted[0];
    set((s) => ({
      runs,
      settings,
      groups: sorted,
      employees,
      staffSelected: employees.some((e) => e.id === s.staffSelected) ? s.staffSelected : employees[0]?.id,
      groupRoute: first ? { page: 'group', groupId: first.id } : { page: 'empty' },
      ready: true,
    }));
    if (first) void loadGroupView(first.id);
    entered();
    void loadCeo();
    void refreshAgents(false);
  } catch (e) {
    set({ initError: cleanError(e) });
  }
}

export async function loadRun(runId: string): Promise<void> {
  const existing = get().views[runId];
  if (existing?.loaded) return;
  if (!existing) set((s) => ({ views: { ...s.views, [runId]: emptyView(runId) } }));
  try {
    const events = await call('getRunEvents', runId);
    set((s) => {
      const v = s.views[runId] ?? emptyView(runId);
      if (v.loaded) return {};
      const merged = applyEvents({ ...v, pending: [] }, [...events, ...v.pending]);
      return { views: { ...s.views, [runId]: { ...merged, loaded: true } } };
    });
  } catch (e) {
    toast(`加载运行记录失败：${cleanError(e)}`, 'error');
  }
}

// ---------------- agents / 设置 ----------------

export async function refreshAgents(force: boolean): Promise<void> {
  set({ agentsLoading: true });
  try {
    const agents = await call('getAgents', force);
    set({ agents });
  } catch (e) {
    toast(`检测 agent 失败：${cleanError(e)}`, 'error');
  } finally {
    set({ agentsLoading: false });
  }
}

export async function loadRegistry(refresh: boolean): Promise<void> {
  if (get().registryLoading) return;
  set({ registryLoading: true });
  try {
    set({ registry: await call('getAcpRegistry', refresh) });
  } catch (e) {
    set({ registry: { agents: get().registry?.agents ?? [], error: cleanError(e), stale: Boolean(get().registry?.agents.length) } });
  } finally {
    set({ registryLoading: false });
  }
}

/** 你添加的 agent，按显示顺序：原生适配的、ACP / 命令行的；withMock 时最后加上演示 agent */
export function addedAgentIds(settings: Settings | undefined, withMock = Boolean(settings?.showMockAgent)): AgentId[] {
  if (!settings) return withMock ? ['mock'] : [];
  return [...settings.nativeAgents, ...settings.customAgents.map((c) => c.id), ...(withMock ? ['mock'] : [])];
}

/** 这个 agent 添加了没有（mock 算添加了，显示不显示看设置） */
export function isAddedAgent(settings: Settings | undefined, id: AgentId): boolean {
  if (id === 'mock') return true;
  if (!settings) return false;
  return isNativeAgent(id) ? settings.nativeAgents.includes(id) : settings.customAgents.some((c) => c.id === id);
}

function agentName(id: AgentId): string {
  if (isNativeAgent(id) || id === 'mock') return BUILTIN_AGENTS[id].name;
  return get().settings?.customAgents.find((c) => c.id === id)?.name ?? id;
}

// ---------------- 登录与 API ----------------

export function openAuthDialog(id: AgentId): void {
  set({ authDialog: id, addDialog: undefined });
}

export function closeAuthDialog(): void {
  set({ authDialog: undefined });
}

/** 开始登录：过程通过 login 推送显示在对话框里；启动失败时记在 logins 里。account：给哪个账号登录 */
export async function startAgentLogin(agent: AgentId, method: LoginMethod, account?: { id: string; name: string }): Promise<void> {
  set((s) => ({
    logins: {
      ...s.logins,
      [agent]: {
        methodId: method.id,
        methodName: method.name,
        kind: method.kind,
        running: true,
        lines: [],
        urls: [],
        ...(account ? { accountId: account.id, accountName: account.name } : {}),
        ...(method.desktop ? { desktop: true } : {}),
      },
    },
  }));
  try {
    const loginId = await call('startLogin', agent, method.id, account?.id);
    set((s) => {
      const cur = s.logins[agent];
      if (!cur || (cur.loginId && cur.loginId !== loginId)) return {};
      return { logins: { ...s.logins, [agent]: { ...cur, loginId } } };
    });
  } catch (e) {
    set((s) => {
      const cur = s.logins[agent];
      if (!cur || cur.loginId) return {};
      return { logins: { ...s.logins, [agent]: { ...cur, running: false, ok: false, error: cleanError(e) } } };
    });
  }
}

/** 把一行文字（授权码之类）交给正在运行的登录命令 */
export async function sendLoginInput(agent: AgentId, text: string): Promise<void> {
  const l = get().logins[agent];
  if (!l?.loginId || !l.running) throw new Error('这次登录已经结束了');
  await call('loginInput', l.loginId, text);
  set((s) => {
    const cur = s.logins[agent];
    return cur ? { logins: { ...s.logins, [agent]: { ...cur, prompt: undefined } } } : {};
  });
}

export async function cancelAgentLogin(agent: AgentId): Promise<void> {
  const l = get().logins[agent];
  if (l?.loginId) await call('cancelLogin', l.loginId).catch(() => undefined);
}

/** 清掉结束了的登录记录（对话框里「收起」） */
export function clearAgentLogin(agent: AgentId): void {
  set((s) => {
    if (s.logins[agent]?.running) return {};
    const logins = { ...s.logins };
    delete logins[agent];
    return { logins };
  });
}

// ---------------- 账号（一个 CLI 登录几个账号，额度用完时一键换） ----------------

/** 读一个 agent 的账号（会重新查各账号登录了没有） */
export async function loadAccounts(agent: AgentId): Promise<AgentAccountsInfo | undefined> {
  try {
    const info = await call('getAccounts', agent);
    set((s) => ({ accounts: { ...s.accounts, [agent]: info } }));
    return info;
  } catch {
    return undefined;
  }
}

function keepAccounts(info: AgentAccountsInfo): AgentAccountsInfo {
  set((s) => ({ accounts: { ...s.accounts, [info.agent]: info } }));
  return info;
}

/** 一键换账号：之后的调用都用它。换成了返回 true（换不了时提示原因） */
export async function switchAgentAccount(agent: AgentId, accountId: string): Promise<boolean> {
  try {
    const info = keepAccounts(await call('switchAccount', agent, accountId));
    const a = info.accounts.find((x) => x.id === accountId);
    toast(`${agentName(agent)} 换成了「${a?.name ?? accountId}」`, 'success', {
      detail: a?.loggedIn === false ? '这个账号还没登录：在「登录与 API」里给它登录' : '之后的调用都用这个账号；正在做的那一步做完才换',
    });
    return true;
  } catch (e) {
    toast(`换账号失败：${cleanError(e)}`, 'error');
    return false;
  }
}

export async function addAgentAccount(agent: AgentId, input: AccountInput): Promise<AgentAccountsInfo> {
  return keepAccounts(await call('addAccount', agent, input));
}

export async function updateAgentAccount(agent: AgentId, accountId: string, patch: AccountPatch): Promise<AgentAccountsInfo> {
  return keepAccounts(await call('updateAccount', agent, accountId, patch));
}

export async function removeAgentAccount(agent: AgentId, accountId: string, deleteDir: boolean): Promise<AgentAccountsInfo> {
  return keepAccounts(await call('removeAccount', agent, accountId, deleteDir));
}

export async function setAccountAutoSwitch(agent: AgentId, autoSwitch: boolean): Promise<void> {
  try {
    keepAccounts(await call('setAccountOptions', agent, { autoSwitch }));
  } catch (e) {
    toast(cleanError(e), 'error');
  }
}

/** 换号时精简上下文（较早的、能重新拿到的工具输出不带过去） */
export async function setAccountLean(agent: AgentId, lean: boolean): Promise<void> {
  try {
    keepAccounts(await call('setAccountOptions', agent, { lean }));
  } catch (e) {
    toast(cleanError(e), 'error');
  }
}

export function openAddAgent(tab: AddAgentTab = 'local'): void {
  set({ addDialog: tab });
}

export function closeAddAgent(): void {
  set({ addDialog: undefined });
}

/** 检测原生适配的三家（没添加的也检测） */
export async function scanNatives(refresh: boolean): Promise<void> {
  if (get().nativesLoading) return;
  set({ nativesLoading: true });
  try {
    set({ natives: await call('scanNativeAgents', refresh) });
  } catch (e) {
    toast(`检测本机的 agent 失败：${cleanError(e)}`, 'error');
  } finally {
    set({ nativesLoading: false });
  }
}

function markNative(id: AgentId, added: boolean): void {
  set((s) => ({ natives: s.natives?.map((n) => (n.id === id ? { ...n, added } : n)) }));
}

/** 添加原生适配的几家（「全部添加」一次加多个）；出错时抛出 */
export async function addNativeAgents(ids: NativeAgentId[]): Promise<void> {
  for (const id of ids) {
    const settings = await call('addAgent', { source: 'native', id });
    set({ settings });
    markNative(id, true);
  }
  void refreshAgents(false);
}

/** 扫描结果需用户选择后才会保存并实际运行检测。 */
export async function useNativeLauncher(id: NativeAgentId, path: string): Promise<void> {
  const settings = get().settings?.nativeAgents.includes(id)
    ? await call('saveSettings', { agents: { [id]: { path } } })
    : await call('addAgent', { source: 'native', id, path });
  set({ settings });
  markNative(id, true);
  await refreshAgents(false);
  void scanNatives(false);
}

/** 一键安装原生适配的一家（npm install -g），装好后自动添加；出错时记在 installs 里并抛出 */
export async function installNativeAgent(id: NativeAgentId): Promise<void> {
  set((s) => ({ installs: { ...s.installs, [id]: { running: true, lines: [] } } }));
  try {
    const settings = await call('installAgent', id);
    set((s) => ({ settings, installs: { ...s.installs, [id]: { ...(s.installs[id] ?? { lines: [] }), running: false } } }));
    markNative(id, true);
    void refreshAgents(false);
    void scanNatives(false);
    const st = get().natives?.find((n) => n.id === id)?.status;
    toast(
      `已安装并添加 ${BUILTIN_AGENTS[id].name}`,
      'success',
      st?.loggedIn === true ? undefined : { detail: '还要登录一次：点这里打开「登录与 API」', action: () => openAuthDialog(id) },
    );
  } catch (e) {
    const error = cleanError(e);
    set((s) => ({ installs: { ...s.installs, [id]: { ...(s.installs[id] ?? { lines: [] }), running: false, error } } }));
    throw e;
  }
}

/** 添加 agent；成功后重新检测（只检测新加的那个）并刷新目录里的「已添加」标记。出错时抛出，由对话框显示 */
export async function addAgent(input: AddAgentInput): Promise<CustomAgentDef | undefined> {
  const before = new Set(get().settings?.customAgents.map((c) => c.id));
  const settings = await call('addAgent', input);
  set({ settings });
  const added = settings.customAgents.find((c) => !before.has(c.id));
  void refreshAgents(false);
  if (get().registry) void call('getAcpRegistry', false).then((registry) => set({ registry }), () => undefined);
  return added;
}

/** 一键添加 Claude Cage 云端隔离 ACP 成员（自动识别已发现的 cage-acp.mjs，幂等防重复） */
export async function addCageClaudeAgent(overrideScript?: string, overrideCommand?: string): Promise<CustomAgentDef> {
  const existing = get().settings?.customAgents.find(
    (a) => a.kind === 'acp' && [a.id, a.name, a.command, ...a.args].some((s) => /(?:^|[^a-z0-9])cage(?:$|[^a-z0-9])/i.test(s)),
  );
  if (existing) return existing;
  const cage = await call('wbGetCageStatus', undefined);
  if ((overrideScript && overrideScript !== cage.acpScriptPath) || (overrideCommand && overrideCommand !== cage.acpCommand)) {
    throw new Error('Cage 路径已变化，请刷新后重新核对');
  }
  const script = (cage.acpScriptPath ?? '').trim();
  if (!script) {
    throw new Error('未自动找到 Claude Cage 的 cage-acp.mjs，请先启动一次 Claude Cage 或在「手动添加」中填写路径');
  }
  const command = cage.acpCommand || 'node';
  const added = await addAgent({
    source: 'manual',
    def: {
      name: 'Cage-Claude',
      kind: 'acp',
      command,
      args: [script],
      env: { CAGE_PINNED_MEMBER: '1' },
      description: '通过本机 Claude Cage 接入 Claude Code；项目授权请在 Cage 核对',
      login: '在 Claude Cage 左侧「Claude 账号」中一键登录与切换多账号',
    },
  });
  if (!added) throw new Error('添加 Cage-Claude 失败');
  return added;
}

export async function updateAgent(id: string, def: CustomAgentInput): Promise<void> {
  set({ settings: await call('updateAgent', id, def) });
  void refreshAgents(false);
}

export async function removeAgent(id: string): Promise<void> {
  try {
    set((s) => ({ agents: s.agents?.filter((a) => a.id !== id) }));
    const settings = await call('removeAgent', id);
    // 草稿里用到它的参与者先留着，新建页会提示换掉
    set({ settings });
    if (isNativeAgent(id)) markNative(id, false);
    if (get().registry) void call('getAcpRegistry', false).then((registry) => set({ registry }), () => undefined);
  } catch (e) {
    toast(`删除失败：${cleanError(e)}`, 'error');
    void refreshAgents(false);
  }
}

export async function saveSettings(patch: SettingsPatch): Promise<void> {
  try {
    const settings = await call('saveSettings', patch);
    set({ settings });
    if (patch.agents) void refreshAgents(false);
  } catch (e) {
    toast(`保存设置失败：${cleanError(e)}`, 'error');
  }
}

// ---------------- 新建草稿 ----------------

let pidSeq = 0;
export function newParticipantId(): string {
  return `p${Date.now().toString(36)}${(++pidSeq).toString(36)}`;
}

/** agent 是否可以选用（未检测到时默认可用） */
export function agentUsable(agents: AgentStatus[] | undefined, id: AgentId): boolean {
  const s = agents?.find((x) => x.id === id);
  return !s || (s.installed && s.loggedIn !== false);
}

/**
 * 新建协作时的默认分配：模式里写的默认 agent 你添加了、能用就用它；否则在你添加的、能用的 agent 里轮流分；
 * 一个能用的都没有时，开了演示 agent 就用演示 agent，不然先填你添加的第一个（新建页会提示问题）。
 */
export function defaultParticipants(modeId: ModeId, agents: AgentStatus[] | undefined, settings: Settings | undefined): ParticipantConfig[] {
  const mode = MODE_MAP[modeId];
  const added = addedAgentIds(settings, false);
  // 原生适配的还没检测完时当作能用；ACP / 命令行的要检测过、确认能用
  const usable = added.filter((id) => (isNativeAgent(id) ? agentUsable(agents, id) : agents?.some((s) => s.id === id && s.installed && s.loggedIn !== false)));
  const pick = (a: AgentId, i: number): AgentId => {
    if (usable.includes(a)) return a;
    if (usable.length) return usable[i % usable.length];
    if (settings?.showMockAgent) return 'mock';
    return added.length ? added[i % added.length] : a;
  };
  let i = 0;
  return mode.roles.flatMap((r) =>
    r.defaultAgents.map((a) => ({ id: newParticipantId(), role: r.key, agent: pick(a, i++), permission: r.defaultPermission })),
  );
}

export function newDraft(modeId: ModeId = 'pipeline', base?: Partial<Draft>): Draft {
  const s = get();
  const o = defaultOversight();
  return {
    mode: modeId,
    cwd: base?.cwd ?? s.settings?.lastCwd ?? '',
    title: base?.title ?? '',
    task: base?.task ?? '',
    participants: defaultParticipants(modeId, s.agents, s.settings),
    options: defaultOptions(MODE_MAP[modeId]),
    planner: base?.planner !== undefined ? base.planner : o.planner,
    supervisor: base?.supervisor !== undefined ? base.supervisor : o.supervisor,
  };
}

export function updateDraft(patch: Partial<Draft>): void {
  set((s) => ({ draft: { ...(s.draft ?? newDraft()), ...patch } }));
}

export function draftFromConfig(c: RunConfig): Draft {
  return {
    mode: c.mode,
    cwd: c.cwd,
    title: '',
    task: c.task,
    participants: c.participants.map((p) => ({ ...p, id: newParticipantId() })),
    options: { ...defaultOptions(MODE_MAP[c.mode]), ...c.options },
    planner: c.planner ? { ...c.planner } : null,
    supervisor: c.supervisor ? { ...c.supervisor } : null,
  };
}

export async function startRun(d: Draft): Promise<string> {
  const id = await call('startRun', {
    title: d.title,
    task: d.task,
    mode: d.mode,
    cwd: d.cwd,
    participants: d.participants,
    options: d.options,
    planner: d.planner ?? null,
    supervisor: d.supervisor ?? null,
  });
  set((s) => ({ draft: s.draft ? { ...s.draft, task: '', title: '' } : s.draft }));
  navigate({ page: 'run', runId: id });
  return id;
}

// ---------------- 项目组 ----------------

function sortGroups(list: GroupSummary[]): GroupSummary[] {
  return list.slice().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 你正在看这个项目组（切换栏在「项目组」，打开的正是这个组） */
function viewingGroup(s: State, groupId: string): boolean {
  return s.section === 'group' && s.groupRoute.page === 'group' && s.groupRoute.groupId === groupId;
}

/** 算「未读」的事件：成员和汇报员说的话、结果、需要你回答的 */
function isUnreadEvent(e: GroupEvent): boolean {
  return (
    (e.type === 'turn.end' && e.ok && e.pid !== COORDINATOR_PID) ||
    e.type === 'result' ||
    e.type === 'ask' ||
    (e.type === 'group.decision' && e.action === 'ask')
  );
}

function clearGroupUnread(groupId: string): void {
  if (!get().groupUnread[groupId]) return;
  set((s) => {
    const groupUnread = { ...s.groupUnread };
    delete groupUnread[groupId];
    return { groupUnread };
  });
}

const NOTICE_LEVEL: Record<GroupNoticeLevel, Toast['level']> = { report: 'info', answer: 'info', ask: 'warn', done: 'success', failed: 'error', alert: 'warn' };

/** 项目组的汇报、提问、完成：你没在看那个组时右下角提示一下（窗口不在前台时主进程另外弹系统通知） */
function onGroupNotice(msg: Extract<PushMessage, { kind: 'groupNotice' }>): void {
  if (viewingGroup(get(), msg.groupId) || !document.hasFocus()) return;
  toast(msg.title, NOTICE_LEVEL[msg.level] ?? 'info', {
    detail: msg.body,
    action: () => {
      setSection('group');
      navigateGroup({ page: 'group', groupId: msg.groupId });
    },
  });
}

export function navigateGroup(route: GroupRoute): void {
  set((s) => ({ groupRoute: route, phoneDetail: { ...s.phoneDetail, group: route.page !== 'empty' } }));
  if (route.page === 'group') {
    writeLocal(GROUP_KEY, route.groupId);
    clearGroupUnread(route.groupId);
  }
  if ('groupId' in route) void loadGroupView(route.groupId);
}

export async function loadGroupView(groupId: string): Promise<void> {
  const existing = get().groupViews[groupId];
  if (existing?.loaded) return;
  if (!existing) set((s) => ({ groupViews: { ...s.groupViews, [groupId]: emptyView(groupId) } }));
  try {
    const d = await call('getGroup', groupId);
    set((s) => {
      const v = s.groupViews[groupId] ?? emptyView(groupId);
      if (v.loaded) return {};
      const merged = applyEvents({ ...v, pending: [] }, [...d.events, ...v.pending]);
      return {
        groupViews: { ...s.groupViews, [groupId]: { ...merged, loaded: true } },
        groups: sortGroups([d.summary, ...s.groups.filter((g) => g.id !== groupId)]),
      };
    });
  } catch (e) {
    // 找不到（被删掉了）：从列表里拿掉
    set((s) => {
      const groupViews = { ...s.groupViews };
      delete groupViews[groupId];
      const groups = s.groups.filter((g) => g.id !== groupId);
      const onIt = 'groupId' in s.groupRoute && s.groupRoute.groupId === groupId;
      return { groupViews, groups, ...(onIt ? { groupRoute: (groups[0] ? { page: 'group', groupId: groups[0].id } : { page: 'empty' }) as GroupRoute } : {}) };
    });
    toast(`打开项目组失败：${cleanError(e)}`, 'error');
  }
}

let memberSeq = 0;
export function newMemberId(): string {
  return `m_${Date.now().toString(36)}${(++memberSeq).toString(36)}`;
}

/** 你添加的、能用的 agent（原生适配的还没检测完时当作能用；ACP / 命令行的要检测过） */
function usableAgents(agents: AgentStatus[] | undefined, settings: Settings | undefined): AgentId[] {
  return addedAgentIds(settings, false).filter((id) =>
    isNativeAgent(id) ? agentUsable(agents, id) : agents?.some((s) => s.id === id && s.installed && s.loggedIn !== false),
  );
}

/** 按顺序轮流挑能用的 agent；一个能用的都没有时，开了演示 agent 就用它，不然先填你添加的第一个（表单上会提示） */
function agentPicker(agents: AgentStatus[] | undefined, settings: Settings | undefined): (i: number) => AgentId {
  const usable = usableAgents(agents, settings);
  const added = addedAgentIds(settings, false);
  return (i) => {
    if (usable.length) return usable[i % usable.length];
    if (settings?.showMockAgent) return 'mock';
    return added.length ? added[i % added.length] : 'mock';
  };
}

/** 招聘员工时默认用的 agent：你添加的、能用的第一个 */
export function defaultStaffAgent(): AgentId {
  const s = get();
  return agentPicker(s.agents, s.settings)(0);
}

/** 规划师和监工默认都打开：规划师用第一个能用的 agent，监工尽量换一个（换个模型来检查更容易发现问题） */
export function defaultOversight(): { planner: PlannerConfig; supervisor: SupervisorConfig } {
  const s = get();
  const pick = agentPicker(s.agents, s.settings);
  return { planner: defaultPlanner(pick(0)), supervisor: defaultSupervisor(pick(1)) };
}

/** 员工进项目组：agent、模型、称呼跟着员工走；权限、职责、角色是这个组里的 */
export function memberOf(e: Employee, p: Partial<GroupMember> = {}): GroupMember {
  return { id: newMemberId(), employeeId: e.id, agent: e.agent, ...(e.model ? { model: e.model } : {}), label: e.name, permission: 'edit', ...p };
}

/**
 * 换协同方式（或者成员有变化）时重新分角色：负责人主持的方式（智能选择、自主协同）不分角色；
 * 预设流程按专长分（要改文件的角色给能改文件的人），人手不够分不了时按顺序先满足各角色的最少人数（表单上会提示缺什么）。
 * 多出来没有角色可担任的成员不带角色（表单上会提示移出）。
 */
export function fitRoles(style: GroupStyle, members: GroupMember[], employees: Employee[]): GroupMember[] {
  if (isLedStyle(style)) return members.map(({ role: _role, ...m }) => m);
  const mode = MODE_MAP[style];
  const byId = new Map(employees.map((e) => [e.id, e] as const));
  let roles = assignRoles(mode, members.map((m) => roleCandidate(m, m.employeeId ? byId.get(m.employeeId) : undefined)));
  if (!roles) {
    roles = {};
    const rest = members.map((m) => m.id);
    const count = (key: string) => Object.values(roles!).filter((k) => k === key).length;
    for (const r of mode.roles) for (let i = 0; i < r.min && rest.length; i++) roles[rest.shift()!] = r.key;
    for (const r of mode.roles) while (rest.length && count(r.key) < r.max) roles[rest.shift()!] = r.key;
  }
  return members.map((m) => {
    const def = mode.roles.find((r) => r.key === roles![m.id]);
    const { role: _role, ...rest } = m;
    if (!def) return rest;
    return { ...rest, role: def.key, permission: def.permissionFixed ? def.defaultPermission : m.permission };
  });
}

/** 公司里还没有员工时一键招聘的三位 */
const STARTER_STAFF: (Pick<EmployeeInput, 'name' | 'title' | 'intro' | 'skills'> & { permission: PermissionLevel; duty: string })[] = [
  {
    name: '统筹',
    title: '项目经理',
    intro: '理解需求、拆分任务、安排分工、检查结果',
    skills: ['需求分析', '任务拆分'],
    permission: 'read',
    duty: '统筹规划：理解需求、拆分任务、安排分工、检查结果',
  },
  {
    name: '开发',
    title: '开发工程师',
    intro: '动手实现：写代码、改文件、运行命令',
    skills: ['编码实现'],
    permission: 'edit',
    duty: '动手实现：写代码、改文件、运行命令',
  },
  {
    name: '审查',
    title: '质量工程师',
    intro: '审查把关：检查改动、找出问题和风险、补充测试',
    skills: ['代码评审', '测试'],
    permission: 'read',
    duty: '审查把关：检查改动、找出问题和风险、补充测试',
  },
];

/** 一键招聘三位（统筹、开发、审查，用你添加的、能用的 agent 轮流分），返回他们进项目组的样子；出错时抛出 */
export async function hireStarterTeam(): Promise<GroupMember[]> {
  const s = get();
  const pick = agentPicker(s.agents, s.settings);
  const taken = new Set(s.employees.map((e) => e.name.toLowerCase()));
  const out: GroupMember[] = [];
  for (const [i, d] of STARTER_STAFF.entries()) {
    let name = d.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${d.name} ${n}`;
    taken.add(name.toLowerCase());
    const e = await hireEmployee({ name, agent: pick(i), title: d.title, intro: d.intro, skills: d.skills });
    out.push(memberOf(e, { permission: d.permission, duty: d.duty }));
  }
  return out;
}

/** 新建项目组的默认成员：公司里干得最多的几个（agent 能用的优先），表单上按项目说明推荐，可以换 */
function defaultTeam(): GroupMember[] {
  const s = get();
  const usable = new Set(usableAgents(s.agents, s.settings));
  if (s.settings?.showMockAgent) usable.add('mock');
  const ranked = rankStaff(s.employees, '');
  const ok = ranked.filter((r) => usable.has(r.employee.agent));
  return (ok.length ? ok : ranked).slice(0, 3).map((r) => memberOf(r.employee));
}

export function newGroupDraft(): GroupConfig {
  const s = get();
  const pick = agentPicker(s.agents, s.settings);
  const style: GroupStyle = 'smart';
  return {
    name: '',
    cwd: s.settings?.lastCwd ?? '',
    goal: '',
    style,
    members: defaultTeam(),
    options: defaultGroupOptions(style),
    reporter: { agent: pick(0), onStep: true, everyMin: 10 },
    ...defaultOversight(),
  };
}

export async function createGroup(c: GroupConfig): Promise<string> {
  const id = await call('createGroup', c);
  set({ groupDraft: undefined });
  navigateGroup({ page: 'group', groupId: id });
  return id;
}

export async function saveGroup(groupId: string, c: GroupConfig): Promise<void> {
  await call('updateGroup', groupId, c);
  navigateGroup({ page: 'group', groupId });
}

export async function deleteGroup(groupId: string): Promise<void> {
  try {
    await call('deleteGroup', groupId);
    toast('已删除项目组', 'success');
  } catch (e) {
    toast(`删除失败：${cleanError(e)}`, 'error');
  }
}

// ---------------- CEO ----------------

/** 读出 CEO 的状态和对话（读之前收到的推送先攒着，读完合进去） */
export async function loadCeo(): Promise<void> {
  if (get().ceoView.loaded) return;
  try {
    const d = await call('getCeo');
    set((s) => {
      if (s.ceoView.loaded) return {};
      const merged = applyEvents({ ...s.ceoView, pending: [] }, [...d.events, ...s.ceoView.pending]);
      return { ceo: d.summary, ceoView: { ...merged, loaded: true } };
    });
  } catch (e) {
    toast(`读取 CEO 的记录失败：${cleanError(e)}`, 'error');
  }
}

/** 任命 CEO、改它的设置；出错时抛出（表单上显示） */
export async function setupCeo(config: CeoConfig): Promise<CeoSummary> {
  const summary = await call('setupCeo', config);
  set({ ceo: summary });
  return summary;
}

/** 算「未读」的：CEO 对你说的话、等你批准的提议、项目组交回的结果、问你的问题 */
function isCeoUnread(e: CeoEvent): boolean {
  return e.type === 'ceo.reply' || e.type === 'ceo.proposal' || e.type === 'ceo.team' || e.type === 'ask';
}

const CEO_NOTICE_LEVEL: Record<CeoNoticeLevel, Toast['level']> = { reply: 'info', ask: 'warn', done: 'success', failed: 'error' };

/** CEO 回复了、有事等你批准、交下去的任务结束了：你没在「CEO」栏时右下角提示一下（窗口不在前台时主进程另外弹系统通知） */
function onCeoNotice(msg: Extract<PushMessage, { kind: 'ceoNotice' }>): void {
  if (get().section === 'ceo' || !document.hasFocus()) return;
  toast(msg.title, CEO_NOTICE_LEVEL[msg.level] ?? 'info', { detail: msg.body, action: () => setSection('ceo') });
}

/** 打开某个项目组（从 CEO 的记录里点过去） */
export function openGroup(groupId: string): void {
  setSection('group');
  navigateGroup({ page: 'group', groupId });
}

// ---------------- 错误记忆 ----------------

let lessonsLoading: Promise<void> | undefined;

/** 读出错误记忆（已经有了就不再读，force 时重新读） */
export function loadLessons(force = false): Promise<void> {
  if (!force && get().lessons) return Promise.resolve();
  lessonsLoading ??= call('listLessons')
    .then((lessons) => set({ lessons }))
    .catch((e: unknown) => toast(`读取错误记忆失败：${cleanError(e)}`, 'error'))
    .finally(() => {
      lessonsLoading = undefined;
    });
  return lessonsLoading;
}

/** 打开「设置 → 错误记忆」；id：突出显示那一条 */
export function openMemory(id?: string): void {
  set({ memoryFocus: id });
  openSettings('memory');
}

export function clearMemoryFocus(): void {
  set({ memoryFocus: undefined });
}

export function openLessonDialog(id: string): void {
  void loadLessons();
  set({ lessonDialog: { id } });
}

export function closeLessonDialog(): void {
  set({ lessonDialog: undefined });
}

function putLesson(l: Lesson): void {
  set((s) => {
    if (!s.lessons) return {};
    const i = s.lessons.findIndex((x) => x.id === l.id);
    return { lessons: i >= 0 ? s.lessons.map((x, j) => (j === i ? l : x)) : [l, ...s.lessons] };
  });
}

/** 改一条；出错时抛出（对话框里显示） */
export async function saveLesson(id: string, input: LessonInput): Promise<Lesson> {
  const l = await call('updateLesson', id, input);
  putLesson(l);
  return l;
}

/** 置顶、停用、启用、确认这类小改动；done：改好后的提示 */
export async function patchLesson(id: string, patch: Partial<LessonInput>, done?: string): Promise<void> {
  try {
    putLesson(await call('updateLesson', id, patch));
    if (done) toast(done, 'success');
  } catch (e) {
    toast(`没改成：${cleanError(e)}`, 'error');
  }
}

export async function removeLesson(id: string): Promise<void> {
  try {
    await call('deleteLesson', id);
    set((s) => ({ lessons: s.lessons?.filter((l) => l.id !== id) }));
  } catch (e) {
    toast(`删除失败：${cleanError(e)}`, 'error');
  }
}

// ---------------- 员工 ----------------

function putEmployee(e: Employee): void {
  set((s) => {
    const i = s.employees.findIndex((x) => x.id === e.id);
    return { employees: i >= 0 ? s.employees.map((x, j) => (j === i ? e : x)) : [...s.employees, e] };
  });
}

/** 员工有变化（推送）：换成新的名单；有人升级了，你没在「员工」栏时提示一下 */
function onEmployees(msg: Extract<PushMessage, { kind: 'employees' }>): void {
  set((s) => ({
    employees: msg.employees,
    staffSelected: msg.employees.some((e) => e.id === s.staffSelected) ? s.staffSelected : msg.employees[0]?.id,
  }));
  const ups = msg.levelUps ?? [];
  if (!ups.length) return;
  if (get().section !== 'staff') set((s) => ({ staffUnread: s.staffUnread + ups.length }));
  for (const u of ups.slice(0, 3)) {
    toast(`${u.name}的「${u.skill}」升到了${u.level}`, 'success', { detail: '越干越熟练：点这里看看他学到了什么', action: () => openEmployee(u.employeeId) });
  }
}

/** 打开「员工」栏，看这个员工 */
export function openEmployee(id: string): void {
  selectEmployee(id);
  setSection('staff');
}

export function selectEmployee(id: string | undefined): void {
  if (id) writeLocal(STAFF_KEY, id);
  set((s) => ({ staffSelected: id, phoneDetail: { ...s.phoneDetail, staff: Boolean(id) } }));
}

export function openEmployeeDialog(state: EmployeeDialogState = {}): void {
  set({ employeeDialog: state });
}

export function closeEmployeeDialog(): void {
  set({ employeeDialog: undefined });
}

/** 招聘；出错时抛出（对话框里显示） */
export async function hireEmployee(input: EmployeeInput): Promise<Employee> {
  const e = await call('createEmployee', input);
  putEmployee(e);
  return e;
}

/** 改资料；出错时抛出 */
export async function updateEmployee(id: string, patch: EmployeePatch): Promise<Employee> {
  const e = await call('updateEmployee', id, patch);
  putEmployee(e);
  return e;
}

/** 解聘；还在项目组里的不能解聘（出错时抛出，由调用的地方提示） */
export async function fireEmployee(id: string): Promise<void> {
  await call('deleteEmployee', id);
  set((s) => {
    const employees = s.employees.filter((e) => e.id !== id);
    return { employees, staffSelected: s.staffSelected === id ? employees[0]?.id : s.staffSelected };
  });
}

/** 改一条经验；出错时抛出 */
export async function saveEmployeeNote(id: string, noteId: string, patch: KnowledgeInput): Promise<Employee> {
  const e = await call('updateEmployeeNote', id, noteId, patch);
  putEmployee(e);
  return e;
}

export async function removeEmployeeNote(id: string, noteId: string): Promise<void> {
  try {
    putEmployee(await call('deleteEmployeeNote', id, noteId));
  } catch (e) {
    toast(`删除失败：${cleanError(e)}`, 'error');
  }
}

/**
 * 把员工拉进项目组（直接保存设置，下一个任务起生效）。负责人主持的方式直接加；
 * 预设流程把他放进还能加人的角色（挑最对口的），角色都满了就说明。出错时抛出。
 */
export async function addToGroup(groupId: string, employeeIds: string[]): Promise<void> {
  const { config: c } = await call('getGroup', groupId);
  const s = get();
  const have = new Set(c.members.map((m) => m.employeeId));
  const add = employeeIds.map((id) => s.employees.find((e) => e.id === id)).filter((e): e is Employee => Boolean(e) && !have.has(e!.id));
  if (!add.length) return;
  if (c.members.length + add.length > MAX_GROUP_MEMBERS) throw new Error(`项目组里最多 ${MAX_GROUP_MEMBERS} 个成员`);
  const members = [...c.members];
  for (const e of add) {
    const m = memberOf(e);
    if (!isLedStyle(c.style)) {
      const mode = MODE_MAP[c.style];
      const room = mode.roles.filter((r) => members.filter((x) => x.role === r.key).length < r.max);
      const def = bestRole(roleCandidate(m, e), room);
      if (!def) throw new Error(`「${mode.name}」的角色都满了：换成「智能选择」或者「自主协同」才能再拉人（在项目组设置里改）`);
      m.role = def.key;
      if (def.permissionFixed) m.permission = def.defaultPermission;
    }
    members.push(m);
  }
  await call('updateGroup', groupId, { ...c, members });
}

/** 把成员移出项目组（直接保存设置）；他是负责人时换成第一个成员。出错时抛出 */
export async function removeFromGroup(groupId: string, memberId: string): Promise<void> {
  const { config: c } = await call('getGroup', groupId);
  const members = c.members.filter((m) => m.id !== memberId);
  if (members.length === c.members.length) return;
  if (!members.length) throw new Error('项目组里至少要留 1 个成员');
  const coordinator = c.coordinator && c.coordinator !== memberId ? c.coordinator : members[0].id;
  await call('updateGroup', groupId, { ...c, members, coordinator });
}
