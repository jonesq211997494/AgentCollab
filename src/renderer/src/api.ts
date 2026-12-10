// 与后端通信：桌面版走 Electron 预加载脚本（window.collab）；网页调试模式和手机远程访问走 WebSocket。
import type { CollabApi, CollabBridge, PushMessage } from '../../shared/types';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
type WsConfig = { url: string; token: string; remote?: boolean };

/** 远程访问：令牌不对（服务端用这个关闭码拒绝） */
const CLOSE_UNAUTHORIZED = 4001;

const REMOTE_NO_TOKEN = '缺少配对令牌：请用电脑上 AgentCollab「设置 → 远程与微信」里的配对链接打开这个页面。';
const REMOTE_BAD_TOKEN = '配对令牌不对，或者已经在电脑上重置过了：请在电脑上 AgentCollab「设置 → 远程与微信」里复制新的配对链接再打开。';
const REMOTE_UNREACHABLE = '连不上电脑上的 AgentCollab：确认它还开着、远程访问没有停，手机和电脑在同一个网络里（或者都连着 Tailscale）。';

/** 给你看的提示（界面层在 store 里注册；这里不反过来引用 store） */
let notify: ((text: string) => void) | undefined;
export function setNotifier(fn: (text: string) => void): void {
  notify = fn;
}

/** 断线后过一会儿自动重连（手机锁屏、切后台、换网络都会断） */
const RETRY_MS = [1000, 2000, 5000, 10_000, 15_000];

function createWsBridge(cfg: WsConfig): CollabBridge {
  const remote = cfg.remote === true;
  let ready: Promise<WebSocket> | null = null;
  let seq = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Set<(m: PushMessage) => void>();
  /** 连上过：之后断了就自动重连，重连后让界面重新拉一遍数据 */
  let everOpened = false;
  /** 令牌不对：不再重连 */
  let fatal: string | undefined;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const failMessage = (code: number): string => {
    if (!remote) return '无法连接后端服务，请确认 npm run web 仍在运行';
    return code === CLOSE_UNAUTHORIZED ? REMOTE_BAD_TOKEN : REMOTE_UNREACHABLE;
  };

  const scheduleRetry = (): void => {
    if (retryTimer || fatal) return;
    const wait = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)];
    retries++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect().catch(() => scheduleRetry());
    }, wait);
  };

  const connect = (): Promise<WebSocket> => {
    if (fatal) return Promise.reject(new Error(fatal));
    if (remote && !cfg.token) return Promise.reject(new Error(REMOTE_NO_TOKEN));
    if (ready) return ready;
    const p = new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(cfg.url);
      let opened = false;
      sock.onopen = () => sock.send(JSON.stringify({ type: 'hello', token: cfg.token }));
      sock.onmessage = (ev) => {
        let msg: { hello?: boolean; push?: PushMessage; id?: number; result?: unknown; error?: string };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.hello) {
          opened = true;
          const again = everOpened;
          everOpened = true;
          retries = 0;
          resolve(sock);
          // 断开期间漏掉的推送补不回来：让界面重新拉一遍
          if (again) window.dispatchEvent(new Event('collab-reconnected'));
          return;
        }
        if (msg.push) {
          for (const l of listeners) l(msg.push);
          return;
        }
        const w = msg.id !== undefined ? pending.get(msg.id) : undefined;
        if (!w || msg.id === undefined) return;
        pending.delete(msg.id);
        if (msg.error !== undefined) w.reject(new Error(msg.error));
        else w.resolve(msg.result);
      };
      sock.onclose = (ev) => {
        if (ready === p) ready = null;
        for (const w of pending.values()) w.reject(new Error(remote ? '和电脑的连接断开了，正在重连，稍后再试' : '与后端的连接已断开'));
        pending.clear();
        if (remote && ev.code === CLOSE_UNAUTHORIZED) fatal = REMOTE_BAD_TOKEN;
        if (!opened) reject(new Error(failMessage(ev.code)));
        if (everOpened && !fatal) scheduleRetry();
      };
    });
    ready = p;
    p.catch(() => undefined);
    return p;
  };

  const rpc = async (method: string, args: unknown[]): Promise<unknown> => {
    const sock = await connect();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sock.send(JSON.stringify({ id, method, args }));
    });
  };

  if (remote) {
    // 回到前台、网络恢复时马上重连，不等定时器
    const wake = (): void => {
      if (document.visibilityState !== 'visible' || ready || fatal || !everOpened) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      connect().catch(() => scheduleRetry());
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
  }

  void connect().catch(() => undefined);
  const noMonitor = (): Promise<never> => Promise.reject(new Error('手机上看不了用量，请在电脑上的 AgentCollab 里看。'));
  return {
    platform: 'web',
    ...(remote ? { remote: true } : {}),
    call: ((method: string, ...args: unknown[]) => rpc(method, args)) as CollabBridge['call'],
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pickFolder: async () => null,
    openPath: async (path) => {
      if (remote) {
        // 手机上打不开电脑里的文件夹：告诉你路径
        notify?.(`这个文件夹在电脑上：${path}`);
        return;
      }
      await rpc('openPath', [path]);
    },
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    monitorCall: (cmd, args) => (remote ? noMonitor() : rpc('monitorCall', [cmd, args ?? {}])),
    monitorState: () => (remote ? noMonitor() : (rpc('monitorState', []) as ReturnType<CollabBridge['monitorState']>)),
  };
}

export const bridge: CollabBridge | null = window.collab ?? (window.__COLLAB_WS__ ? createWsBridge(window.__COLLAB_WS__) : null);

export function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

export function call<K extends keyof CollabApi>(method: K, ...args: Parameters<CollabApi[K]>): ReturnType<CollabApi[K]> {
  if (!bridge) return Promise.reject(new Error('没有可用的后端')) as ReturnType<CollabApi[K]>;
  return (bridge.call(method, ...args) as Promise<unknown>).catch((e: unknown) => {
    throw new Error(cleanError(e));
  }) as ReturnType<CollabApi[K]>;
}
