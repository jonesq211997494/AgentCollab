import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { API_METHODS, type GroupSummary, type PushMessage } from '../../shared/types';
import type { RemoteServerConfig, RemoteServerStatus } from '../../shared/workbench';

type Options = { dataDir: string; staticDir?: string; apiHandler: (method: string, args: unknown[]) => Promise<unknown>; subscribePush: (fn: (msg: PushMessage) => void) => () => void };
const defaults: RemoteServerConfig = { enabled: false, host: '127.0.0.1', port: 17890, allowLan: false };
const methods = new Set<string>(API_METHODS);
const mobile = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentCollab 移动控制台</title>
<style>body{font:16px/1.6 system-ui;max-width:40rem;margin:auto;padding:1rem}button,input{font:inherit;padding:.5rem}li{padding:.5rem 0}</style>
<h1>AgentCollab 移动控制台</h1><form><label>配对令牌 <input name="token" type="password" required autocomplete="off"></label> <button>刷新项目组</button></form><p role="status"></p><ul></ul>
<script>const f=document.querySelector('form'),s=document.querySelector('p'),l=document.querySelector('ul');f.token.value=new URLSearchParams(location.search).get('token')||'';history.replaceState(null,'',location.pathname);async function refresh(){try{const r=await fetch('/api/mobile-summary',{headers:{Authorization:'Bearer '+f.token.value}});if(!r.ok)throw Error(r.status===401?'配对令牌无效':'无法获取项目组');const d=await r.json();l.replaceChildren();for(const g of d.groups){const i=document.createElement('li');i.textContent=g.name+' · '+g.status;l.append(i)}s.textContent='项目组：'+d.totalGroups}catch(e){s.textContent=e.message;l.replaceChildren()}}f.onsubmit=e=>{e.preventDefault();refresh()};if(f.token.value)refresh()</script></html>`;
/** 手机打开应用页面时先跑的脚本（同源的文件，页面的 CSP 允许） */
const BOOT_PATH = '/agentcollab-remote.js';
/**
 * 从配对链接里取令牌，存进这个标签页（刷新还在）、从地址栏去掉，再告诉页面用 WebSocket 连回这台电脑。
 * 令牌不写进页面和脚本（它们谁都能打开），只在你扫的链接里
 */
const BOOT_JS =
  '(function(){var q=new URLSearchParams(location.search),t=q.get("token");' +
  'try{if(t)sessionStorage.setItem("agentcollab-remote-token",t);else t=sessionStorage.getItem("agentcollab-remote-token")}catch(e){}' +
  'if(q.has("token")){q.delete("token");var s=q.toString();history.replaceState(null,"",location.pathname+(s?"?"+s:"")+location.hash)}' +
  'window.__COLLAB_WS__={url:(location.protocol==="https:"?"wss://":"ws://")+location.host+"/",token:t||"",remote:true}})();\n';
/** 应用页面：先加载上面的脚本；CSP 里写明可以连回这台电脑的 WebSocket（有的手机浏览器不把 ws 算进 'self'） */
function withBoot(html: string, host: string | undefined): string {
  let out = html.includes('<head>') ? html.replace('<head>', () => `<head><script src=".${BOOT_PATH}"></script>`) : `<script src=".${BOOT_PATH}"></script>${html}`;
  if (host && /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host)) {
    out = out.replace(/(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/, (all, a: string, csp: string, b: string) =>
      /connect-src/.test(csp) ? all : `${a}${csp}; connect-src 'self' ws://${host} wss://${host}${b}`,
    );
  }
  return out;
}
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
const freshToken = () => randomBytes(16).toString('hex');
const loopback = (host: string) => ['127.0.0.1', 'localhost', '::1'].includes(host);
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };

export class RemoteControlServer {
  private config: RemoteServerConfig;
  private file: string;
  private token: string;
  private server?: Server;
  private wss?: WebSocketServer;
  private unsubscribe?: () => void;
  private clients = new Set<WebSocket>();
  private transition: Promise<unknown> = Promise.resolve();

  constructor(private opts: Options) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, 'remote-server.json');
    const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {};
    this.config = this.normalize({ ...defaults, ...saved });
    this.token = typeof saved.token === 'string' && /^[a-f0-9]{32}$/.test(saved.token) ? saved.token : freshToken();
    if (saved.token !== this.token) this.persist();
  }
  private normalize(c: RemoteServerConfig): RemoteServerConfig {
    if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error('端口号要在 0 到 65535 之间');
    const allowLan = c.allowLan === true;
    return { enabled: c.enabled === true, port: c.port, host: !allowLan && !loopback(c.host) ? '127.0.0.1' : c.host, allowLan };
  }
  private persist() {
    writeFileSync(this.file + '.tmp', JSON.stringify({ ...this.config, token: this.token }, null, 2), { mode: 0o600 }); renameSync(this.file + '.tmp', this.file);
  }
  private valid(token: unknown) {
    if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(this.token));
  }
  getConfig(): RemoteServerConfig { return { ...this.config }; }
  getStatus(): RemoteServerStatus {
    const address = this.server?.address(), running = !!this.server?.listening;
    const { host, allowLan } = this.config, port = typeof address === 'object' && address ? address.port : this.config.port;
    const all = host === '0.0.0.0' || host === '::';
    const hosts = new Set<string>();
    if (all || loopback(host)) hosts.add(host === '::1' ? '::1' : '127.0.0.1');
    if (allowLan && all) for (const list of Object.values(networkInterfaces())) for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) hosts.add(item.address);
    }
    if (!all) hosts.add(host);
    const urls = [...hosts].map(h => `http://${h.includes(':') ? '[' + h + ']' : h}:${port}`);
    const base = allowLan ? urls.find(u => !/^http:\/\/(127\.|localhost|\[::1\])/.test(u)) ?? urls[0] : urls[0];
    return { running, host, port, urls, token: this.token, pairingUrl: `${base}/?token=${this.token}`, clientCount: this.clients.size };
  }
  rotateToken(): RemoteServerStatus {
    this.token = freshToken(); this.persist();
    for (const ws of this.clients) ws.close(4001, '配对令牌已重置');
    this.clients.clear(); return this.getStatus();
  }

  private async http(req: IncomingMessage, res: ServerResponse) {
    const reply = (code: number, body: string | Buffer, type = 'text/plain; charset=utf-8') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET') return reply(405, '不支持这种请求');
    const raw = req.url ?? '/';
    let path: string;
    try { path = decodeURIComponent(raw.split('?')[0]); } catch { return reply(400, '地址不对'); }
    if (!path.startsWith('/') || path.includes('\\') || path.includes('\0') || path.includes(':') || path.split('/').includes('..')) return reply(403, '不允许访问');
    if (path === '/health') return reply(200, '{"ok":true}', 'application/json');
    if (path === BOOT_PATH) return reply(200, BOOT_JS, mime['.js']);
    if (path === '/api/mobile-summary') {
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? new URL(raw, 'http://localhost').searchParams.get('token');
      if (!this.valid(token)) return reply(401, '配对令牌不对');
      const rows = await this.opts.apiHandler('listGroups', []) as GroupSummary[];
      const groups = rows.slice(0, 100).map(({ id, name, status, updatedAt }) => ({ id, name, status, updatedAt }));
      return reply(200, JSON.stringify({ totalGroups: rows.length, groups }), 'application/json');
    }
    if (!this.opts.staticDir) return reply(200, mobile, mime['.html']);
    const root = await realpath(this.opts.staticDir);
    let file = resolve(root, '.' + path);
    if (!inside(root, file)) return reply(403, '不允许访问');
    if (!(await stat(file).catch(() => null))?.isFile()) file = join(root, 'index.html');
    const real = await realpath(file).catch(() => null);
    if (!real) return reply(404, '找不到这个文件');
    if (!inside(root, real)) return reply(403, '不允许访问');
    // 应用页面：带上连回来的脚本，手机打开就能用
    if (real === join(root, 'index.html')) return reply(200, withBoot(await readFile(real, 'utf8'), req.headers.host), mime['.html']);
    return reply(200, await readFile(real), mime[extname(real).toLowerCase()] || 'application/octet-stream');
  }

  private connect(ws: WebSocket, req: IncomingMessage) {
    const send = (msg: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
    const deny = () => { this.clients.delete(ws); ws.close(4001, '配对令牌不对'); };
    const timer = setTimeout(deny, 5000); timer.unref();
    ws.on('error', () => ws.terminate());
    ws.once('close', () => { clearTimeout(timer); this.clients.delete(ws); });
    const auth = (token: unknown) => { clearTimeout(timer); if (!this.valid(token)) return deny(); this.clients.add(ws); send({ hello: true }); };
    const token = new URLSearchParams((req.url || '').split('?')[1]).get('token');
    if (token !== null) { auth(token); if (!this.clients.has(ws)) return; }
    ws.on('message', async raw => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { ws.close(1007, '消息格式不对'); return; }
      if (!msg || typeof msg !== 'object') return ws.close(1007, '消息格式不对');
      if (msg.type === 'hello') return auth(msg.token);
      if (!this.clients.has(ws)) return deny();
      const { id, method, args = [] } = msg;
      if (!(typeof id === 'number' || typeof id === 'string') || !Array.isArray(args)) return send({ id, error: '请求格式不对' });
      if (!methods.has(method)) return send({ id, error: '这个操作不能远程调用' });
      try { const result = await this.opts.apiHandler(method, args); if (this.clients.has(ws)) send({ id, result: result ?? null }); }
      catch (e) { send({ id, error: e instanceof Error ? e.message : String(e) }); }
    });
  }

  private serialize(fn: () => Promise<RemoteServerStatus>) {
    const next = this.transition.then(fn, fn); this.transition = next.catch(() => {}); return next;
  }
  start(override: Partial<RemoteServerConfig> = {}): Promise<RemoteServerStatus> {
    return this.serialize(async () => {
      if (this.server?.listening && !Object.keys(override).length) return this.getStatus();
      const config = this.normalize({ ...this.config, ...override, enabled: true });
      if (override.allowLan && !override.host && loopback(config.host)) config.host = '0.0.0.0';
      await this.close();
      const server = this.server = createServer((req, res) => { void this.http(req, res).catch(() => { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('请求失败'); }); });
      this.wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024 });
      // ws forwards the underlying HTTP server's 'error' event. Reject listen failures
      // through start(), rather than leaving an unhandled EventEmitter error.
      this.wss.on('error', () => {});
      this.wss.on('connection', (ws, req) => this.connect(ws, req));
      try {
        await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(config.port, config.host, () => { server.off('error', fail); ok(); }); });
        this.unsubscribe = this.opts.subscribePush(push => {
          const frame = JSON.stringify({ push });
          for (const ws of this.clients) if (ws.readyState === WebSocket.OPEN) ws.send(frame);
        });
        this.config = config; this.persist(); return this.getStatus();
      } catch (e) { await this.close(); throw listenError(e, config); }
    });
  }
  private async close() {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    const { wss, server } = this; this.wss = undefined; this.server = undefined;
    if (wss) { for (const ws of wss.clients) ws.terminate(); await new Promise<void>(done => wss.close(() => done())); }
    this.clients.clear();
    if (server?.listening) await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  }
  stop(): Promise<RemoteServerStatus> {
    return this.serialize(async () => { await this.close(); this.config.enabled = false; this.persist(); return this.getStatus(); });
  }
}

/** 监听失败的常见原因说成人话 */
function listenError(e: unknown, c: RemoteServerConfig): Error {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'EADDRINUSE') return new Error(`端口 ${c.port} 已经被别的程序占用了，换一个端口再开`);
  if (code === 'EACCES') return new Error(`没有权限监听端口 ${c.port}（1024 以下的端口要管理员权限），换一个大点的端口再开`);
  if (code === 'EADDRNOTAVAIL') return new Error(`这台电脑上没有地址 ${c.host}，检查一下监听地址`);
  return e instanceof Error ? e : new Error(String(e));
}
