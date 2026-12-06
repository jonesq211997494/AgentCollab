// 「CLI」一栏的界面状态：窗口列表、当前页面、各窗口的会话记录（会话窗口用）、历史会话列表和预览。
// 终端的实时输出不放进状态里：按窗口分发给终端组件（onCliData），由它自己写进终端。
import { create } from 'zustand';
import type { CliHistoryItem, CliHistoryList, CliHistoryQuery, CliTranscript, CliView, CliWindow, CliWindowInput, CliWindowPatch } from '../../shared/cli';
import type { NativeAgentId, PushMessage, RunEvent } from '../../shared/types';
import { bridge, call, cleanError } from './api';
import { toast } from './store';
import { applyEvents, emptyView, type RunView } from './timeline';

/** 「CLI」栏的页面：新开窗口、某个窗口、某个历史会话的预览 */
export type CliRoute = { page: 'new' } | { page: 'window'; id: string } | { page: 'history'; item: CliHistoryItem };
/** 侧栏的两页：窗口（AgentCollab 里开的）/ 历史会话（CLI 自己存的） */
export type CliTab = 'windows' | 'history';

/** 一个窗口在会话窗口模式下显示的东西 */
export interface CliChat {
  transcript?: CliTranscript;
  loading: boolean;
  error?: string;
  /** 正在处理（以及刚处理完、还没重新读记录）的消息 */
  live: RunView;
}

export interface CliPreview {
  transcript?: CliTranscript;
  loading: boolean;
  error?: string;
}

interface CliState {
  /** 窗口列表读出来了 */
  loaded: boolean;
  /** 最新开的在前 */
  windows: CliWindow[];
  route: CliRoute;
  tab: CliTab;
  chats: Record<string, CliChat>;
  history?: CliHistoryList;
  historyLoading: boolean;
  historyError?: string;
  historyQuery: CliHistoryQuery;
  /** 历史会话的预览（键：agent:会话编号） */
  previews: Record<string, CliPreview>;
}

const KEY = 'agent-collab-cli';

/** 记在本机的：上次看的窗口、侧栏哪一页、历史会话的筛选、上次新开窗口时选的 */
interface Saved {
  windowId?: string;
  tab?: CliTab;
  agent?: NativeAgentId;
  all?: boolean;
  lastAgent?: string;
  lastCwd?: string;
  lastView?: CliView;
}

function readSaved(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Saved) : {};
  } catch {
    return {};
  }
}

function writeSaved(patch: Partial<Saved>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readSaved(), ...patch }));
  } catch {
    /* 忽略 */
  }
}

/** 上次新开窗口时选的 agent、文件夹、方式 */
export function lastNewWindow(): Pick<Saved, 'lastAgent' | 'lastCwd' | 'lastView'> {
  const s = readSaved();
  return { lastAgent: s.lastAgent, lastCwd: s.lastCwd, lastView: s.lastView };
}

const saved = readSaved();

export const useCli = create<CliState>(() => ({
  loaded: false,
  windows: [],
  route: { page: 'new' },
  tab: saved.tab === 'history' ? 'history' : 'windows',
  chats: {},
  historyLoading: false,
  historyQuery: { ...(saved.agent ? { agent: saved.agent } : {}), ...(saved.all ? { all: true } : {}) },
  previews: {},
}));

const set = useCli.setState;
const get = useCli.getState;

// ---------------- 终端的实时输出 ----------------

export type CliDataListener = (gen: number, seq: number, data: string) => void;
const dataListeners = new Map<string, Set<CliDataListener>>();

/** 订阅一个窗口的终端输出；返回取消订阅的函数 */
export function onCliData(id: string, cb: CliDataListener): () => void {
  let s = dataListeners.get(id);
  if (!s) {
    s = new Set();
    dataListeners.set(id, s);
  }
  s.add(cb);
  return () => {
    const cur = dataListeners.get(id);
    cur?.delete(cb);
    if (cur && !cur.size) dataListeners.delete(id);
  };
}

// ---------------- 推送 ----------------

function upsert(list: CliWindow[], w: CliWindow): CliWindow[] {
  const i = list.findIndex((x) => x.id === w.id);
  if (i >= 0) {
    const next = list.slice();
    next[i] = w;
    return next;
  }
  return [w, ...list].sort((a, b) => b.createdAt - a.createdAt);
}

function onPush(msg: PushMessage): void {
  switch (msg.kind) {
    case 'cliData': {
      const s = dataListeners.get(msg.id);
      if (s) for (const cb of s) cb(msg.gen, msg.seq, msg.data);
      break;
    }
    case 'cliWindow': {
      const w = msg.window;
      const prev = get().windows.find((x) => x.id === w.id);
      set((s) => ({ windows: upsert(s.windows, w) }));
      // 终端退出了、消息处理完了：会话文件里有了新内容，打开过会话窗口的重新读一遍
      if (prev && get().chats[w.id] && ((prev.term === 'running' && w.term !== 'running') || (prev.busy && !w.busy))) scheduleReload(w.id);
      break;
    }
    case 'cliWindowDeleted':
      dropWindow(msg.id);
      break;
    case 'cliEvents': {
      const c = get().chats[msg.id];
      if (!c) break;
      loadBuffers.get(msg.id)?.push(...msg.events);
      set((s) => {
        const cur = s.chats[msg.id];
        return cur ? { chats: { ...s.chats, [msg.id]: { ...cur, live: applyEvents(cur.live, msg.events) } } } : {};
      });
      if (msg.events.some((e) => e.type === 'turn.end')) scheduleReload(msg.id);
      break;
    }
  }
}

function dropWindow(id: string): void {
  set((s) => {
    const windows = s.windows.filter((w) => w.id !== id);
    const chats = { ...s.chats };
    delete chats[id];
    if (!(s.route.page === 'window' && s.route.id === id)) return { windows, chats };
    const route: CliRoute = windows[0] ? { page: 'window', id: windows[0].id } : { page: 'new' };
    return { windows, chats, route };
  });
  const r = get().route;
  if (r.page === 'window') writeSaved({ windowId: r.id });
}

// ---------------- 初始化、页面 ----------------

let initialized = false;

export async function initCli(): Promise<void> {
  if (initialized || !bridge) return;
  initialized = true;
  bridge.subscribe(onPush);
  try {
    const windows = await call('listCliWindows');
    const want = windows.find((w) => w.id === saved.windowId) ?? windows[0];
    set({ windows, loaded: true, route: want ? { page: 'window', id: want.id } : { page: 'new' } });
  } catch (e) {
    set({ loaded: true });
    toast(`读取 CLI 窗口失败：${cleanError(e)}`, 'error');
  }
  if (get().tab === 'history') void loadHistory();
}

export function navigateCli(route: CliRoute): void {
  set({ route });
  if (route.page === 'window') writeSaved({ windowId: route.id });
}

export function setCliTab(tab: CliTab): void {
  set({ tab });
  writeSaved({ tab });
  // 每次切过来都重新读一遍（CLI 在外面可能又开了会话；读过的文件有缓存，很快）
  if (tab === 'history' && !get().historyLoading) void loadHistory();
}

// ---------------- 窗口 ----------------

/** 刚新开、要马上启动终端的窗口（终端组件第一次显示时启动一次） */
const autostart = new Set<string>();

export function takeAutostart(id: string): boolean {
  return autostart.delete(id);
}

/** 新开一个窗口（或者打开已经在用这个会话的窗口）；出错时抛出 */
export async function openCliWindow(input: CliWindowInput): Promise<CliWindow> {
  // 新窗口的推送可能比返回值先到：按调用之前的列表判断是不是已有的窗口
  const before = new Set(get().windows.map((x) => x.id));
  const w = await call('createCliWindow', input);
  const existed = before.has(w.id);
  set((s) => ({ windows: upsert(s.windows, w), tab: 'windows' }));
  writeSaved({ tab: 'windows' });
  if (!existed && w.view === 'terminal') autostart.add(w.id);
  // 已经有窗口在用这个会话：切到要的方式
  if (existed && w.view !== input.view && w.term !== 'running' && !w.busy) await patchCliWindow(w.id, { view: input.view });
  navigateCli({ page: 'window', id: w.id });
  return w;
}

/** 改标题、切换方式、改权限和模型；出错时提示 */
export async function patchCliWindow(id: string, patch: CliWindowPatch): Promise<boolean> {
  try {
    const w = await call('updateCliWindow', id, patch);
    set((s) => ({ windows: upsert(s.windows, w) }));
    return true;
  } catch (e) {
    toast(cleanError(e), 'error');
    return false;
  }
}

export async function removeCliWindow(id: string): Promise<void> {
  try {
    await call('deleteCliWindow', id);
    dropWindow(id);
  } catch (e) {
    toast(`删除失败：${cleanError(e)}`, 'error');
  }
}

// ---------------- 会话窗口 ----------------

/** 正在读记录的窗口：这期间推来的事件先记下，读完后接在后面 */
const loadBuffers = new Map<string, RunEvent[]>();
const loading = new Map<string, Promise<void>>();
/** 读的过程中又要求重新读的 */
const again = new Set<string>();
const reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleReload(id: string, ms = 200): void {
  const t = reloadTimers.get(id);
  if (t) clearTimeout(t);
  reloadTimers.set(
    id,
    setTimeout(() => {
      reloadTimers.delete(id);
      if (get().chats[id]) void loadChat(id);
    }, ms),
  );
}

/** 读（或者重新读）一个窗口的会话记录 */
export function loadChat(id: string): Promise<void> {
  const cur = loading.get(id);
  if (cur) {
    again.add(id);
    return cur;
  }
  set((s) => ({ chats: { ...s.chats, [id]: { ...(s.chats[id] ?? { live: emptyView(id) }), loading: true, error: undefined } } }));
  loadBuffers.set(id, []);
  const job = call('getCliTranscript', id)
    .then(
      (t) => {
        const buffered = loadBuffers.get(id) ?? [];
        set((s) => {
          if (!s.windows.some((w) => w.id === id)) return {};
          // 先放正在处理的那条消息，再把编号之前的都算作已读，最后接上读的过程中推来的
          let live = applyEvents(emptyView(id), t.live ?? []);
          if ((t.seq ?? 0) > live.lastSeq) live = { ...live, lastSeq: t.seq ?? 0 };
          live = applyEvents(live, buffered);
          return { chats: { ...s.chats, [id]: { transcript: t, loading: false, live } } };
        });
      },
      (e: unknown) => {
        set((s) => {
          const c = s.chats[id];
          return c ? { chats: { ...s.chats, [id]: { ...c, loading: false, error: cleanError(e) } } } : {};
        });
      },
    )
    .finally(() => {
      loading.delete(id);
      loadBuffers.delete(id);
      if (again.delete(id)) void loadChat(id);
    });
  loading.set(id, job);
  return job;
}

/** 在会话窗口里发一条消息；出错时抛出 */
export async function sendChat(id: string, text: string): Promise<void> {
  if (!get().chats[id]) await loadChat(id);
  await call('cliSend', id, text);
}

export async function cancelChat(id: string): Promise<void> {
  try {
    await call('cliCancel', id);
  } catch (e) {
    toast(cleanError(e), 'error');
  }
}

// ---------------- 历史会话 ----------------

let historySeq = 0;

/** 按现在的筛选条件读历史会话列表 */
export async function loadHistory(): Promise<void> {
  const mine = ++historySeq;
  set({ historyLoading: true, historyError: undefined });
  try {
    const history = await call('listCliHistory', get().historyQuery);
    if (mine === historySeq) set({ history, historyLoading: false });
  } catch (e) {
    if (mine === historySeq) set({ historyLoading: false, historyError: cleanError(e) });
  }
}

export function setHistoryQuery(patch: Partial<CliHistoryQuery>): void {
  const historyQuery = { ...get().historyQuery, ...patch };
  for (const k of Object.keys(historyQuery) as (keyof CliHistoryQuery)[]) if (historyQuery[k] === undefined || historyQuery[k] === '') delete historyQuery[k];
  set({ historyQuery });
  writeSaved({ agent: historyQuery.agent, all: historyQuery.all });
}

export function previewKey(agent: string, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/** 读一个历史会话的内容（预览用） */
export async function loadPreview(agent: NativeAgentId, sessionId: string): Promise<void> {
  const key = previewKey(agent, sessionId);
  set((s) => ({ previews: { ...s.previews, [key]: { ...(s.previews[key] ?? {}), loading: true, error: undefined } } }));
  try {
    const transcript = await call('getCliHistorySession', agent, sessionId);
    set((s) => ({ previews: { ...s.previews, [key]: { transcript, loading: false } } }));
  } catch (e) {
    set((s) => ({ previews: { ...s.previews, [key]: { ...(s.previews[key] ?? {}), loading: false, error: cleanError(e) } } }));
  }
}

/** 记下这次新开窗口时选的（下次默认用） */
export function rememberNewWindow(agent: string, cwd: string, view: CliView): void {
  writeSaved({ lastAgent: agent, lastCwd: cwd, lastView: view });
}

/** 正在用的窗口：终端在运行，或者会话窗口里有消息在处理 */
export function isActiveWindow(w: CliWindow): boolean {
  return w.term === 'running' || w.busy;
}
