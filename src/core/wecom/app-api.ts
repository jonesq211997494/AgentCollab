import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { WeComAppSyncConfig } from '../../shared/workbench';
import { WeComApiError } from './protocol';

export const DEFAULT_WECOM_API_BASE = 'https://qyapi.weixin.qq.com';
/** appchat/send：markdown.content 最长 2048 个字节（UTF-8），见 https://developer.work.weixin.qq.com/document/path/90248 */
export const APPCHAT_MARKDOWN_MAX_BYTES = 2048;
export function deterministicWeComChatId(groupId: string): string {
  return 'ac' + createHash('sha256').update(groupId).digest('hex').slice(0, 24);
}

export function readCageSshConfig(cageDir?: string) {
  const dirs = cageDir ? [cageDir] : [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ClaudeCage'), join(homedir(), '.claude-cage')];
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const c = JSON.parse(readFileSync(join(dir, 'app-config.json'), 'utf8').replace(/^\uFEFF/, ''));
      const vmIp = c.vmIp?.trim(), sshKey = c.sshKey?.trim(), vmUser = (c.vmUser ?? 'root').trim();
      const sshPort = Number(c.sshPort || 22);
      if (vmIp && sshKey && /^[a-z\d][\w.:-]*$/i.test(vmIp) && /^[\w][\w.-]*$/.test(vmUser) &&
          Number.isInteger(sshPort) && sshPort > 0 && sshPort <= 65535) return { vmIp: String(vmIp), sshKey: String(sshKey), vmUser: String(vmUser), sshPort };
    } catch { /* Missing or incomplete Cage installations are optional. */ }
  }
}

type AppConfig = Pick<WeComAppSyncConfig, 'corpId' | 'appSecret' | 'apiBaseUrl' | 'viaCageSsh'>;
interface Request { url: string; method: 'GET' | 'POST'; body?: unknown; viaCageSsh: boolean; timeoutMs: number }
interface ResponseText { status: number; text: string }
type Transport = (req: Request) => Promise<ResponseText>;
type ApiResult = { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number; chatid?: string; chat_info?: unknown };
const missingCage = '未检测到 Claude Cage VPS SSH 配置，请先在 Claude Cage 中配置 VPS 或关闭 VPS 转发。';
const invalidTokens = new Set([40014, 42001, 41001, 40001]);

export function validateApiUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('请输入有效的企业微信 API 地址'); }
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.test(raw) && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((!local && !/^https:\/\//i.test(raw)) || url.username || url.password) throw new Error('企业微信 API 地址必须使用 HTTPS（本机测试除外）');
  return url;
}

// OpenSSH joins remote command arguments for the remote login shell. Quote this static
// script as one POSIX shell argument. All request-specific data travels over stdin.
const remoteScript = `async function run() {
  let input = ''; process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { url, method, body, timeoutMs } = JSON.parse(input);
  const res = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  process.stdout.write(JSON.stringify({ status: res.status, text: await res.text() }));
} run().catch(() => { process.exitCode = 1; });`;
const quotedScript = "'" + remoteScript.replaceAll("'", "'\\''") + "'";

const defaultTransport: Transport = async ({ url, method, body, viaCageSsh, timeoutMs }) => {
  validateApiUrl(url);
  if (!viaCageSsh) {
    const res = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  }
  const cage = readCageSshConfig();
  if (!cage) throw new Error(missingCage);
  return new Promise<ResponseText>((resolve, reject) => {
    const child = spawn('ssh', ['-i', cage.sshKey, '-p', String(cage.sshPort), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new', `${cage.vmUser}@${cage.vmIp}`, 'node', '-e', quotedScript],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const fail = () => { child.kill(); reject(new Error('Claude Cage VPS SSH 转发失败，请检查 SSH 配置、远端 Node 和网络。')); };
    const timer = setTimeout(fail, timeoutMs + 1000);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 2_000_000) fail();
    });
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return fail();
      try {
        const result = JSON.parse(output);
        if (!Number.isInteger(result.status) || typeof result.text !== 'string') return fail();
        resolve(result);
      } catch { fail(); }
    });
    child.stdin.end(JSON.stringify({ url, method, body, timeoutMs }));
  });
};

function check(result: ApiResult) {
  if (!result.errcode) return;
  if (result.errcode === 60020) throw new WeComApiError('企业微信拒绝了当前出口 IP（错误码 60020）：请将出口 IP 加入自建应用「企业可信 IP」，或开启「通过 Claude Cage VPS 固定 IP 转发」。', 60020);
  throw new WeComApiError(`企业微信 API 错误 ${result.errcode}：${result.errmsg ?? '请求失败'}`, result.errcode);
}

export class WeComAppApiClient {
  private readonly transport: Transport;
  private readonly tokens = new Map<string, Promise<{ value: string; until: number }>>();
  constructor(options: { transport?: Transport } = {}) { this.transport = options.transport ?? defaultTransport; }

  private async request(cfg: AppConfig, path: string, params: Record<string, string>, body?: unknown): Promise<ApiResult> {
    const url = validateApiUrl(cfg.apiBaseUrl || DEFAULT_WECOM_API_BASE);
    url.pathname = url.pathname.replace(/\/$/, '') + path;
    url.search = new URLSearchParams(params).toString();
    const res = await this.transport({ url: url.href, method: body === undefined ? 'GET' : 'POST', body, viaCageSsh: cfg.viaCageSsh, timeoutMs: 15000 });
    if (res.status < 200 || res.status >= 300) throw new Error(`企业微信 API 返回 HTTP ${res.status}`);
    try {
      const data = JSON.parse(res.text);
      if (data && typeof data.errcode === 'number') {
        if (typeof data.errmsg === 'string') {
          for (const secret of [cfg.appSecret, params.access_token]) {
            if (secret) data.errmsg = data.errmsg.replaceAll(secret, '****');
          }
        }
        return data;
      }
    } catch { /* Never include the raw response (which may contain credentials). */ }
    throw new Error('企业微信 API 返回了无效的数据');
  }

  private async token(cfg: AppConfig, key: string): Promise<string> {
    const pending = this.tokens.get(key);
    if (pending) {
      const token = await pending;
      if (token.until > Date.now()) return token.value;
      if (this.tokens.get(key) !== pending) return this.token(cfg, key);
    }
    const load = this.request(cfg, '/cgi-bin/gettoken', { corpid: cfg.corpId, corpsecret: cfg.appSecret }).then(r => {
      check(r);
      if (!r.access_token) throw new Error('企业微信未返回 access_token');
      return { value: r.access_token, until: Date.now() + Math.max(60, (r.expires_in ?? 7200) - 120) * 1000 };
    });
    this.tokens.set(key, load);
    try { return (await load).value; }
    catch (err) { if (this.tokens.get(key) === load) this.tokens.delete(key); throw err; }
  }

  private async call(cfg: AppConfig, action: string, params: Record<string, string> = {}, body?: unknown) {
    const key = `${cfg.apiBaseUrl}|${cfg.corpId}|${cfg.appSecret}|${cfg.viaCageSsh}`;
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(cfg, key);
      const current = this.tokens.get(key);
      const r = await this.request(cfg, '/cgi-bin/appchat/' + action, { access_token: token, ...params }, body);
      if (!invalidTokens.has(r.errcode ?? 0)) return r;
      if (this.tokens.get(key) === current) this.tokens.delete(key);
      if (attempt) return r;
    }
  }

  async createAppChat(cfg: AppConfig, input: { name: string; owner?: string; userlist: string[]; chatid: string }) {
    const r = await this.call(cfg, 'create', {}, { ...input, name: input.name.slice(0, 50), owner: input.owner || input.userlist[0] });
    if (r.errcode === 86215 || /chatid\s+(?:already\s+)?exist/i.test(r.errmsg ?? '')) return { chatId: input.chatid, alreadyExisted: true };
    check(r);
    return { chatId: r.chatid || input.chatid, alreadyExisted: false };
  }
  async updateAppChat(cfg: AppConfig, input: { chatid: string; name: string }) {
    check(await this.call(cfg, 'update', {}, { chatid: input.chatid, name: input.name.slice(0, 50) }));
  }
  async getAppChat(cfg: AppConfig, chatid: string) {
    const r = await this.call(cfg, 'get', { chatid });
    check(r);
    return r;
  }
  async sendAppChatMarkdown(cfg: AppConfig, chatid: string, content: string) {
    check(await this.call(cfg, 'send', {}, { chatid, msgtype: 'markdown', markdown: { content }, safe: 0 }));
  }
  async probeEgressIp(viaCageSsh: boolean) {
    const source = viaCageSsh ? 'cage-ssh' as const : 'direct' as const;
    const cage = viaCageSsh ? readCageSshConfig() : undefined;
    if (viaCageSsh && !cage) return { ok: false, source, error: missingCage };
    try {
      const res = await this.transport({ url: 'https://api.ipify.org?format=json', method: 'GET', viaCageSsh, timeoutMs: 5000 });
      const ip = JSON.parse(res.text).ip;
      if (res.status !== 200 || typeof ip !== 'string' || !isIPv4(ip)) throw new Error();
      return { ok: true, source, ip };
    } catch {
      if (cage && isIPv4(cage.vmIp)) return { ok: true, source: 'cage-config' as const, ip: cage.vmIp };
      return { ok: false, source, error: '无法查询出口 IPv4 地址，请检查网络连接。' };
    }
  }
}
