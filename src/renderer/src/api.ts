// 与后端通信：桌面版走 Electron 预加载脚本（window.collab），网页调试模式走 WebSocket。
import type { CollabApi, CollabBridge, PushMessage } from '../../shared/types';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

function createWsBridge(cfg: { url: string; token: string }): CollabBridge {
  let ready: Promise<WebSocket> | null = null;
  let seq = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Set<(m: PushMessage) => void>();

  const connect = (): Promise<WebSocket> => {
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
          resolve(sock);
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
      sock.onclose = () => {
        if (ready === p) ready = null;
        for (const w of pending.values()) w.reject(new Error('与后端的连接已断开'));
        pending.clear();
        if (!opened) reject(new Error('无法连接后端服务，请确认 npm run web 仍在运行'));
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

  void connect();
  return {
    platform: 'web',
    call: ((method: string, ...args: unknown[]) => rpc(method, args)) as CollabBridge['call'],
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pickFolder: async () => null,
    openPath: async (path) => {
      await rpc('openPath', [path]);
    },
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    monitorCall: (cmd, args) => rpc('monitorCall', [cmd, args ?? {}]),
    monitorState: () => rpc('monitorState', []) as ReturnType<CollabBridge['monitorState']>,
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
