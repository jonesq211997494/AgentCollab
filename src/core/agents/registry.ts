// ACP 目录（https://agentclientprotocol.com/registry）：列出市面上支持 ACP 的 agent，一键添加。
// 目录是一个公开的 JSON，每个 agent 给出启动方式：npx 包、uvx 包，或者各平台的可执行文件压缩包。
// npx / uvx 由它们自己下载和缓存；可执行文件由这里下载、校验 sha256、解压到数据目录的 agents/ 下。
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinArgs } from '../../shared/args';
import type { AcpRegistryAgent, AcpRegistryView, CustomAgentDef, LocalAcpInfo, NativeAgentId } from '../../shared/types';
import { execCapture, which } from '../process';
import { errorMessage, mapLimit, tailLines } from '../util';

export const DEFAULT_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
/** 多久之内的目录直接用缓存 */
const REGISTRY_TTL = 12 * 3600_000;
const MAX_REGISTRY_BYTES = 5 * 1024 * 1024;
const MAX_ICON_BYTES = 100 * 1024;
const MAX_ARCHIVE_BYTES = 800 * 1024 * 1024;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** 目录地址；可以用环境变量 AGENT_COLLAB_ACP_REGISTRY 换成镜像地址或本地文件 */
export function registrySource(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_COLLAB_ACP_REGISTRY?.trim() || DEFAULT_REGISTRY_URL;
}

const isLocalSource = (src: string) => !/^https?:\/\//i.test(src);

/** 目录里的这几个 agent 和原生适配的三家是同一个工具 */
export const BUILTIN_TWINS: Record<string, NativeAgentId> = {
  'claude-acp': 'claude',
  'claude-code-acp': 'claude',
  'codex-acp': 'codex',
  gemini: 'gemini',
};

// ---------------- 目录内容 ----------------

export interface PackageDist {
  package: string;
  args: string[];
  env: Record<string, string>;
}

export interface BinaryDist {
  archive: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
  sha256?: string;
}

export interface RegistryEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  website?: string;
  authors: string[];
  license?: string;
  iconUrl?: string;
  /** 下载好的图标（data: URL） */
  icon?: string;
  npx?: PackageDist;
  uvx?: PackageDist;
  binary?: Record<string, BinaryDist>;
}

export interface RegistryData {
  source: string;
  fetchedAt: number;
  agents: RegistryEntry[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
};
const strings = (v: unknown, maxItems: number, maxLen: number): string[] =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && x.length <= maxLen).slice(0, maxItems);
const urlOf = (v: unknown, scheme: RegExp): string | undefined => {
  const t = text(v, 2000);
  return t && scheme.test(t) ? t : undefined;
};
const httpUrl = (v: unknown) => urlOf(v, /^https?:\/\//i);
/** 要下载的东西只走 https（本地目录做测试或离线镜像时也允许 file://） */
const downloadUrl = (v: unknown, allowFile: boolean) => urlOf(v, allowFile ? /^(https|file):\/\//i : /^https:\/\//i);

function envRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(obj(v))) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof val === 'string') out[k] = val;
  }
  return out;
}

/** npm / PyPI 包名（含版本）：不能以 - 开头（否则会被当成 npx / uvx 的选项），不能有空白 */
function packageDist(v: unknown): PackageDist | undefined {
  const o = obj(v);
  const pkg = text(o.package, 200);
  if (!pkg || pkg.startsWith('-') || /\s/.test(pkg)) return undefined;
  return { package: pkg, args: strings(o.args, 30, 500), env: envRecord(o.env) };
}

/** 压缩包里的可执行文件路径：必须是相对路径，不能跳出解压目录 */
export function safeRelativeCmd(cmd: string): string | undefined {
  const c = cmd.trim().replace(/\\/g, '/');
  if (!c || c.startsWith('/') || /^[A-Za-z]:/.test(c)) return undefined;
  const parts = c.split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) return undefined;
  return parts.join('/');
}

function binaryDist(v: unknown, allowFile: boolean): Record<string, BinaryDist> | undefined {
  const out: Record<string, BinaryDist> = {};
  for (const [platform, raw] of Object.entries(obj(v))) {
    const o = obj(raw);
    const archive = downloadUrl(o.archive, allowFile);
    const cmd = typeof o.cmd === 'string' ? safeRelativeCmd(o.cmd) : undefined;
    if (!archive || !cmd || !/^[a-z0-9_-]+$/i.test(platform)) continue;
    const sha = text(o.sha256, 64);
    out[platform] = { archive, cmd, args: strings(o.args, 30, 500), env: envRecord(o.env), sha256: sha && /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : undefined };
  }
  return Object.keys(out).length ? out : undefined;
}

/** 解析目录 JSON；格式不对的条目跳过 */
export function parseRegistry(json: unknown, source = DEFAULT_REGISTRY_URL): RegistryEntry[] {
  const allowFile = isLocalSource(source);
  const list = Array.isArray(obj(json).agents) ? (obj(json).agents as unknown[]) : [];
  const seen = new Set<string>();
  const out: RegistryEntry[] = [];
  for (const raw of list) {
    const a = obj(raw);
    const id = text(a.id, 64);
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const d = obj(a.distribution);
    out.push({
      id,
      name: text(a.name, 80) ?? id,
      version: text(a.version, 40) ?? '',
      description: text(a.description, 600) ?? '',
      website: httpUrl(a.website) ?? httpUrl(a.repository),
      authors: strings(a.authors, 6, 120),
      license: text(a.license, 60),
      iconUrl: downloadUrl(a.icon, false),
      npx: packageDist(d.npx),
      uvx: packageDist(d.uvx),
      binary: binaryDist(d.binary, allowFile),
    });
  }
  return out;
}

// ---------------- 这台电脑能用哪种方式 ----------------

let muslCache: boolean | undefined;
function isMusl(): boolean {
  if (muslCache === undefined) {
    try {
      const header = obj(obj(process.report?.getReport()).header);
      muslCache = !header.glibcVersionRuntime;
    } catch {
      muslCache = false;
    }
  }
  return muslCache;
}

/** 目录里的平台名，按优先顺序（glibc 的 Linux 也能跑静态链接的 musl 版本） */
export function platformKeys(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string[] {
  const os = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : undefined;
  const a = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined;
  if (!os || !a) return [];
  const base = `${os}-${a}`;
  if (os !== 'linux') return [base];
  return platform === process.platform && isMusl() ? [`${base}-musl`] : [base, `${base}-musl`];
}

export type InstallPlan =
  | { via: 'npx' | 'uvx'; command: string; args: string[]; env: Record<string, string>; hint: string }
  | { via: 'binary'; platform: string; dist: BinaryDist; args: string[]; env: Record<string, string>; hint: string };

/** 挑安装方式：npx（需要 Node.js）> uvx（需要 uv）> 下载可执行文件 */
export function planInstall(e: RegistryEntry, env: NodeJS.ProcessEnv, platforms = platformKeys()): InstallPlan | { unavailable: string } {
  if (e.npx && which('npx', env)) {
    const args = ['-y', e.npx.package, ...e.npx.args];
    return { via: 'npx', command: 'npx', args, env: e.npx.env, hint: `npx ${joinArgs(args)}` };
  }
  if (e.uvx && which('uvx', env)) {
    const args = [e.uvx.package, ...e.uvx.args];
    return { via: 'uvx', command: 'uvx', args, env: e.uvx.env, hint: `uvx ${joinArgs(args)}` };
  }
  const platform = platforms.find((p) => e.binary?.[p]);
  if (platform && e.binary) {
    const dist = e.binary[platform];
    const file = basename(new URL(dist.archive).pathname) || dist.archive;
    return { via: 'binary', platform, dist, args: dist.args, env: dist.env, hint: `下载 ${file}（${platform}${dist.sha256 ? '，校验 sha256' : ''}）` };
  }
  const needs: string[] = [];
  if (e.npx) needs.push('Node.js（npx）');
  if (e.uvx) needs.push('uv（uvx）');
  if (needs.length) return { unavailable: `需要先安装 ${needs.join(' 或 ')}` };
  if (e.binary) return { unavailable: `没有适合这台电脑（${platforms[0] ?? `${process.platform}-${process.arch}`}）的版本` };
  return { unavailable: '目录里没有给出启动方式' };
}

/** 给界面看的目录：每个 agent 在这台电脑上能不能装、是不是已经装好了、是否已经添加 */
export function registryView(
  data: RegistryData | undefined,
  env: NodeJS.ProcessEnv,
  custom: CustomAgentDef[],
  extra: { error?: string; stale?: boolean } = {},
  /** 查这个 agent 在本机装好了没有（见 local.ts） */
  localOf?: (e: RegistryEntry) => LocalAcpInfo | undefined,
): AcpRegistryView {
  const agents: AcpRegistryAgent[] = (data?.agents ?? []).map((e) => {
    const plan = planInstall(e, env);
    const local = localOf?.(e);
    return {
      id: e.id,
      name: e.name,
      version: e.version,
      description: e.description,
      website: e.website,
      authors: e.authors,
      license: e.license,
      icon: e.icon,
      ...('unavailable' in plan ? { unavailable: plan.unavailable } : { via: plan.via, installHint: plan.hint }),
      addedAs: custom.find((d) => d.registry?.id === e.id)?.id,
      builtin: BUILTIN_TWINS[e.id],
      ...(local ? { local: { path: local.path, commandLine: local.commandLine, foundBy: local.foundBy, ...(local.version ? { version: local.version } : {}) } } : {}),
    };
  });
  return { agents, fetchedAt: data?.fetchedAt, ...extra };
}

// ---------------- 下载 ----------------

async function readCapped(res: Response, max: number, what: string): Promise<Buffer> {
  const len = Number(res.headers.get('content-length'));
  if (len > max) throw new Error(`${what}太大（${Math.round(len / 1024)} KB）`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error(`${what}太大（${Math.round(buf.length / 1024)} KB）`);
  return buf;
}

async function getBytes(fetchFn: FetchFn, url: string, max: number, timeoutMs: number, what: string): Promise<{ body: Buffer; type: string }> {
  if (/^file:\/\//i.test(url)) return { body: await readFile(fileURLToPath(url)), type: '' };
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) throw new Error(`下载${what}失败：HTTP ${res.status}`);
  return { body: await readCapped(res, max, what), type: res.headers.get('content-type') ?? '' };
}

/** 边下载边算 sha256，写到 dest */
async function downloadTo(fetchFn: FetchFn, url: string, dest: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  if (/^file:\/\//i.test(url)) {
    const body = await readFile(fileURLToPath(url));
    await writeFile(dest, body);
    return { sha256: hash.update(body).digest('hex'), size: body.length };
  }
  const res = await fetchFn(url, { signal: AbortSignal.timeout(20 * 60_000), redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}（${url}）`);
  const out = createWriteStream(dest);
  let size = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) throw new Error(`文件太大（超过 ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB），已停止下载`);
      hash.update(chunk);
      if (!out.write(chunk)) await once(out, 'drain');
    }
    await new Promise<void>((ok, fail) => out.end((err?: Error | null) => (err ? fail(err) : ok())));
  } catch (e) {
    out.destroy();
    throw e;
  }
  return { sha256: hash.digest('hex'), size };
}

const ICON_TYPES: Record<string, string> = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

/** 图标转成 data: URL（界面的 CSP 不允许加载外部图片；放在 <img> 里的 SVG 不会执行脚本） */
async function fetchIcon(fetchFn: FetchFn, url: string): Promise<string | undefined> {
  try {
    const { body, type } = await getBytes(fetchFn, url, MAX_ICON_BYTES, 10_000, '图标');
    const ext = /\.([a-z]+)(?:$|\?)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() ?? '';
    const mime = /^image\/(svg\+xml|png|jpeg|webp)/i.exec(type)?.[0].toLowerCase() ?? ICON_TYPES[ext];
    return mime ? `data:${mime};base64,${body.toString('base64')}` : undefined;
  } catch {
    return undefined;
  }
}

// ---------------- 目录缓存 ----------------

/** 拉取并缓存目录（内存一份，数据目录 acp-registry.json 一份，离线时用上次的副本） */
export class AcpRegistry {
  private data?: RegistryData;
  private loading?: Promise<{ data?: RegistryData; error?: string; stale?: boolean }>;
  private readonly file: string;

  constructor(
    dataDir: string,
    private readonly fetchFn: FetchFn = (url, init) => fetch(url, init),
    private readonly source = () => registrySource(),
  ) {
    this.file = join(dataDir, 'acp-registry.json');
  }

  private async readDisk(): Promise<RegistryData | undefined> {
    try {
      const d = JSON.parse(await readFile(this.file, 'utf8')) as RegistryData;
      return Array.isArray(d.agents) ? d : undefined;
    } catch {
      return undefined;
    }
  }

  private async download(): Promise<RegistryData> {
    const src = this.source();
    let raw: Buffer;
    if (isLocalSource(src)) raw = await readFile(src.startsWith('file://') ? fileURLToPath(src) : src);
    else raw = (await getBytes(this.fetchFn, src, MAX_REGISTRY_BYTES, 30_000, '目录')).body;
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new Error('目录不是有效的 JSON');
    }
    const agents = parseRegistry(json, src);
    if (!agents.length) throw new Error('目录里没有可用的 agent');
    // 图标：上次下载过的同一个地址直接复用
    const old = new Map((this.data ?? (await this.readDisk()))?.agents.map((a) => [a.iconUrl, a.icon]) ?? []);
    await mapLimit(agents, 8, async (a) => {
      if (!a.iconUrl) return;
      a.icon = old.get(a.iconUrl) ?? (await fetchIcon(this.fetchFn, a.iconUrl));
    });
    return { source: src, fetchedAt: Date.now(), agents };
  }

  async get(refresh = false): Promise<{ data?: RegistryData; error?: string; stale?: boolean }> {
    if (!this.data) this.data = await this.readDisk();
    const fresh = this.data && this.data.source === this.source() && Date.now() - this.data.fetchedAt < REGISTRY_TTL;
    if (fresh && !refresh) return { data: this.data };
    this.loading ??= (async () => {
      try {
        const d = await this.download();
        this.data = d;
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(this.file, JSON.stringify(d));
        return { data: d };
      } catch (e) {
        const why = `拉取 ACP 目录失败：${errorMessage(e)}`;
        return this.data ? { data: this.data, error: why, stale: true } : { error: why };
      } finally {
        this.loading = undefined;
      }
    })();
    return this.loading;
  }

  async find(id: string): Promise<RegistryEntry | undefined> {
    const { data, error } = await this.get();
    const hit = data?.agents.find((a) => a.id === id);
    if (!hit && error) throw new Error(error);
    return hit;
  }
}

// ---------------- 下载安装可执行文件 ----------------

const safeSegment = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';

/** p 是否在 dir 里面（防止压缩包里的路径跳出解压目录） */
export function isInside(dir: string, p: string): boolean {
  const rel = relative(resolve(dir), resolve(p));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function archiveKind(url: string): 'tar' | 'zip' | 'raw' {
  const path = new URL(url).pathname.toLowerCase();
  if (/\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2?|tar\.zst|tar)$/.test(path)) return 'tar';
  if (path.endsWith('.zip')) return 'zip';
  return 'raw';
}

async function extract(kind: 'tar' | 'zip', archive: string, dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const attempts: [string, string[]][] = [];
  if (kind === 'tar') attempts.push(['tar', ['-xf', archive, '-C', dir]]);
  else {
    if (process.platform === 'win32') attempts.push(['tar', ['-xf', archive, '-C', dir]]);
    attempts.push(['unzip', ['-q', '-o', archive, '-d', dir]]);
    attempts.push(['python3', ['-I', '-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archive, dir]]);
    if (process.platform !== 'win32') attempts.push(['bsdtar', ['-xf', archive, '-C', dir]]);
  }
  const errors: string[] = [];
  for (const [cmd, args] of attempts) {
    const resolved = which(cmd, env);
    if (!resolved) {
      errors.push(`没有 ${cmd}`);
      continue;
    }
    const r = await execCapture(resolved, args, { env, timeoutMs: 10 * 60_000 });
    if (r.code === 0) return;
    errors.push(`${cmd}：${tailLines(r.stderr || r.stdout || r.error || '', 3)}`);
  }
  throw new Error(`解压失败（${errors.join('；')}）`);
}

/**
 * 下载并解压目录里的可执行文件，放到 <数据目录>/agents/<目录编号>/<版本>/。
 * 有 sha256 时校验，对不上就删掉并报错。返回可执行文件的完整路径和安装目录。
 */
export async function installBinary(
  dataDir: string,
  e: RegistryEntry,
  dist: BinaryDist,
  env: NodeJS.ProcessEnv,
  fetchFn: FetchFn,
  log: (t: string) => void = () => undefined,
): Promise<{ command: string; installDir: string; verified: boolean }> {
  const root = join(dataDir, 'agents');
  const installDir = join(root, safeSegment(e.id), safeSegment(e.version || 'latest'));
  const staging = join(root, `.staging-${randomBytes(4).toString('hex')}`);
  await mkdir(staging, { recursive: true });
  try {
    const kind = archiveKind(dist.archive);
    const file = join(staging, kind === 'raw' ? 'download.bin' : `archive${kind === 'zip' ? '.zip' : '.tar'}`);
    log(`正在下载 ${dist.archive}`);
    const { sha256, size } = await downloadTo(fetchFn, dist.archive, file);
    if (dist.sha256 && sha256 !== dist.sha256) throw new Error(`下载的文件校验不通过（sha256 应为 ${dist.sha256}，实际是 ${sha256}），已删除`);
    log(`已下载 ${(size / 1024 / 1024).toFixed(1)} MB${dist.sha256 ? '，sha256 校验通过' : '（目录没有提供校验值）'}`);
    const out = join(staging, 'files');
    await mkdir(out);
    if (kind === 'raw') await copyFile(file, join(out, ...dist.cmd.split('/')));
    else await extract(kind, file, out, env);
    const cmdPath = join(out, ...dist.cmd.split('/'));
    if (!isInside(out, cmdPath) || !existsSync(cmdPath) || !(await stat(cmdPath)).isFile()) {
      throw new Error(`压缩包里没有找到 ${dist.cmd}`);
    }
    if (process.platform !== 'win32') await chmod(cmdPath, 0o755);
    await rm(installDir, { recursive: true, force: true });
    await mkdir(dirname(installDir), { recursive: true });
    await rename(out, installDir);
    return { command: join(installDir, ...dist.cmd.split('/')), installDir, verified: Boolean(dist.sha256) };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** 删除从目录下载安装的文件（只删数据目录 agents/ 下面的） */
export async function removeInstall(dataDir: string, installDir: string | undefined): Promise<void> {
  if (!installDir) return;
  const root = join(dataDir, 'agents');
  if (!isInside(root, installDir)) return;
  await rm(installDir, { recursive: true, force: true });
  // 版本目录删掉后，空了的 agent 目录也删掉（不空时 rmdir 会失败，忽略）
  const parent = dirname(resolve(installDir));
  if (isInside(root, parent)) await rmdir(parent).catch(() => undefined);
}
