// 网页调试模式：不依赖 Electron，在浏览器里使用同一套界面（npm run web）。
// 后端 AppService 跑在本进程里，界面通过 WebSocket 调用；只监听本机地址，并校验 Origin 和一次性令牌。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { MonitorService, monitorOptionsFromEnv } from '../core/monitor';
import { AppService } from '../core/service';
import { API_METHODS, type CollabApi, type PushMessage } from '../shared/types';

const HOST = process.env.AC_HOST || '127.0.0.1';
const PORT = Number(process.env.AC_PORT || 5173);
const WS_PORT = Number(process.env.AC_WS_PORT || PORT + 1);
const DATA_DIR = process.env.AGENT_COLLAB_DATA || join(homedir(), '.agent-collab-web');
const TOKEN = randomBytes(16).toString('hex');

type ClientMsg = { type: 'hello'; token: string } | { id: number; method: string; args?: unknown[] };

function openWithSystem(target: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(cmd, [target], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* 忽略 */
  }
}

async function main(): Promise<void> {
  const service = new AppService({ dataDir: DATA_DIR });
  await service.init();
  void service.getAgents();

  // 用量监控：和桌面版用同一个子进程；窗口、托盘、对话框这些桌面功能在网页里没有
  const monitor = new MonitorService(monitorOptionsFromEnv(resolve(__dirname, '../..'), (line) => console.error(`[用量监控] ${line}`)));
  const desktopOnly = (what: string) => () => {
    throw new Error(`网页调试模式下不能${what}，请在桌面版里操作`);
  };
  monitor.handle('quit_app', desktopOnly('退出程序'));
  monitor.handle('autostart', () => false);
  monitor.handle('set_autostart', desktopOnly('设置开机自启'));
  monitor.handle('export_usage', desktopOnly('导出文件'));
  monitor.handle('reveal_export', desktopOnly('打开文件夹'));
  monitor.handle('host_info', () => ({ platform: 'web', closeToTray: false, toggleFloatCommand: '' }));
  monitor.handle('set_close_to_tray', desktopOnly('设置托盘'));
  monitor.start();

  const allowedOrigins = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
  const wss = new WebSocketServer({
    host: HOST,
    port: WS_PORT,
    verifyClient: ({ origin }: { origin: string; req: IncomingMessage }) => allowedOrigins.has(origin),
  });
  const clients = new Set<WebSocket>();

  const broadcast = (msg: PushMessage): void => {
    const data = JSON.stringify({ push: msg });
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
  };
  service.on('push', broadcast);
  monitor.on('event', (name: string, payload: unknown) => {
    if (name.startsWith('tp://')) broadcast({ kind: 'monitorEvent', name, payload });
  });
  monitor.on('state', (state) => broadcast({ kind: 'monitorState', state }));

  wss.on('connection', (ws) => {
    let authed = false;
    const timer = setTimeout(() => !authed && ws.close(4001, 'unauthorized'), 5000);
    ws.on('close', () => {
      clearTimeout(timer);
      clients.delete(ws);
    });
    ws.on('message', async (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw)) as ClientMsg;
      } catch {
        return;
      }
      if ('type' in msg) {
        if (msg.type === 'hello' && msg.token === TOKEN) {
          authed = true;
          clearTimeout(timer);
          clients.add(ws);
          ws.send(JSON.stringify({ hello: true }));
        } else ws.close(4001, 'unauthorized');
        return;
      }
      if (!authed) return;
      const { id, method } = msg;
      const args = Array.isArray(msg.args) ? msg.args : [];
      try {
        let result: unknown;
        if (method === 'openPath') {
          if (typeof args[0] === 'string') openWithSystem(args[0]);
        } else if (method === 'monitorCall') {
          const [cmd, cmdArgs] = args;
          if (typeof cmd !== 'string') throw new Error('命令名不对');
          const plain = typeof cmdArgs === 'object' && cmdArgs !== null && !Array.isArray(cmdArgs);
          result = await monitor.callFromUi(cmd, plain ? (cmdArgs as Record<string, unknown>) : {});
        } else if (method === 'monitorState') {
          result = monitor.state;
        } else if (API_METHODS.includes(method as keyof CollabApi)) {
          const fn = service[method as keyof CollabApi] as (...a: unknown[]) => Promise<unknown>;
          result = await fn.apply(service, args);
        } else throw new Error(`未知的方法：${method}`);
        ws.send(JSON.stringify({ id, result: result ?? null }));
      } catch (e) {
        ws.send(JSON.stringify({ id, error: e instanceof Error ? e.message : String(e) }));
      }
    });
  });

  // 动态导入：vite 是纯 ESM 包
  const { createServer } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const { default: tailwindcss } = await import('@tailwindcss/vite');
  const vite = await createServer({
    configFile: false,
    root: resolve(__dirname, '../renderer'),
    plugins: [
      react(),
      // 用量监控页（monitor.html）的样式用 Tailwind
      tailwindcss(),
      {
        name: 'agent-collab:web-bridge',
        // 只给主界面注入连接信息；用量监控页（monitor.html）经主界面中转，用不着
        transformIndexHtml: (html: string, ctx: { path: string }) =>
          ctx.path.endsWith('/monitor.html')
            ? html
            : html.replace('<head>', `<head>\n    <script>window.__COLLAB_WS__=${JSON.stringify({ url: `ws://${HOST}:${WS_PORT}`, token: TOKEN })}</script>`),
      },
    ],
    server: { host: HOST, port: PORT, strictPort: true },
  });
  await vite.listen();
  console.log(`\nAgentCollab 网页调试模式已启动：http://${HOST}:${PORT}/`);
  console.log(`数据目录：${DATA_DIR}\n`);

  const stop = async () => {
    await Promise.allSettled([service.shutdown(3000), monitor.stop()]);
    await vite.close();
    wss.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
