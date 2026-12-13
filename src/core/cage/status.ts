import { readDiagnostics, observedQuota } from './diagnostics';
import { lstat, realpath, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CustomAgentDef } from '../../shared/types';
import type { CageNodeStatus } from '../../shared/workbench';

type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface PathMatch {
  exact: boolean;
  depth: number;
  parentPath: string;
}

function isSameOrInside(parent: unknown, child: string | undefined): PathMatch | undefined {
  if (typeof parent !== 'string' || !parent.trim() || !child) return undefined;
  if (/^(?:\\\\|\/\/)/.test(parent)) return undefined;
  const normParent = normalizeFsPath(parent);
  const normChild = normalizeFsPath(child);
  const rel = path.relative(normParent, normChild);
  if (rel === '') return { exact: true, depth: normParent.length, parentPath: parent };
  if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel)) {
    return { exact: false, depth: normParent.length, parentPath: parent };
  }
  return undefined;
}

interface AncestorMatch<T> extends PathMatch {
  item: T;
}

function findDeepestMatch<T>(list: unknown, getPath: (item: T) => unknown, targetDir: string | undefined): AncestorMatch<T> | undefined {
  if (!Array.isArray(list) || !targetDir) return undefined;
  let best: AncestorMatch<T> | undefined;
  for (const item of list as T[]) {
    const m = isSameOrInside(getPath(item), targetDir);
    if (!m) continue;
    if (!best || (m.exact && !best.exact) || (m.exact === best.exact && m.depth > best.depth)) {
      best = { item, ...m };
    }
  }
  return best;
}

async function state(dir: string, name: string): Promise<unknown> {
  try {
    const file = path.join(dir, name), info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) return undefined;
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch { return undefined; }
}
function localAbsolute(p: unknown): p is string {
  if (typeof p !== 'string' || !path.isAbsolute(p) || /^(?:[\\/]{2})/.test(p) || /[\0\r\n]/.test(p)) return false;
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(p) || p.slice(2).includes(':'))) return false;
  return !p.split(/[\\/]/).some(s => s === '..' || s === '.');
}

async function localPath(p: unknown, directory = false): Promise<string | undefined> {
  if (!localAbsolute(p)) return;
  const file = path.resolve(p);
  try {
    let current = path.parse(file).root;
    for (const piece of file.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, piece);
      const st = await lstat(current);
      if (st.isSymbolicLink() || (current !== file ? !st.isDirectory() : directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) return;
    }
    if (file !== path.parse(file).root && normalizeFsPath(await realpath(file)) === normalizeFsPath(file)) return file;
  } catch { /* unavailable */ }
  return;
}

export function isCageAcp(a: CustomAgentDef): boolean {
  return a.kind === 'acp' && (a.env?.CAGE_PINNED_MEMBER === '1' || a.args.some(s => /(?:^|[\\/])cage-acp\.mjs$/i.test(s)));
}

/** Discovery is not execution authority. Do not combine a command from one version with another version's script. */
async function endpoint(raw: unknown) {
  const ep = object(raw);
  if ((ep.kind !== undefined && ep.kind !== 'acp') || !Array.isArray(ep.args) || ep.args.length !== 1) return;
  const script = await localPath(ep.args[0]);
  if (!script || path.basename(script).toLowerCase() !== 'cage-acp.mjs') return;
  if (ep.command === 'node') return {script, command:'node'};
  const command = await localPath(ep.command);
  if (!command || path.basename(command).toLowerCase() !== 'node.exe') return;
  const bin = path.dirname(command), collab = path.dirname(script);
  if (path.basename(bin).toLowerCase() !== 'runtime' || path.basename(collab).toLowerCase() !== 'collab' ||
      normalizeFsPath(path.dirname(bin)) !== normalizeFsPath(path.dirname(collab))) return;
  return {script, command};
}

function sameCommand(a: string,b: string) {
  return a === b || (localAbsolute(a) && localAbsolute(b) && normalizeFsPath(a) === normalizeFsPath(b));
}

function uiOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?\/?$/.test(raw)) return;
  try { return new URL(raw).origin; } catch { return; }
}

// live/force are retained for older callers, but viewing status never probes or runs a CLI.
export async function detectCageStatus(opts: { projectDir?: string; customAgents?: CustomAgentDef[]; cageDir?: string; live?: boolean; force?: boolean } = {}): Promise<CageNodeStatus> {
  const { projectDir } = opts;
  const agent = opts.customAgents?.find(isCageAcp);
  const script = agent?.args.find(s => /(?:^|[\\/])cage-acp\.mjs$/i.test(s));
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.claude-cage');
  const dirs = [opts.cageDir || agent?.env?.CAGE_APP_DATA_DIR || process.env.CAGE_APP_DATA_DIR || path.join(base, 'ClaudeCage')];
  const managed = !!agent && path.basename(path.dirname(agent.command)).toLowerCase() === 'runtime';
  const status: CageNodeStatus = { available: !!agent, connected: false, enrolled: false, mountActive: false,
    mode: 'unknown', checkedAt: Date.now(), projectDir,
    addedAgentId: agent?.id,
    ...(managed ? {acpEndpoint:'missing' as const} : {}),
    detail: agent ? '已配置 Cage ACP；暂无本地连接记录。' : '未发现 Cage 配置或本地状态。' };
  for (const dir of new Set(dirs)) {
    if (!await localPath(dir, true)) continue;
    const [daemonFile, collabFile, projects, mounts, endpointFile, accountFile] = await Promise.all(
      ['mount-daemon.json', 'collab-state.json', 'collab-projects.json', 'live-mounts.json', 'acp-endpoint.json', 'account-status.json'].map(f => state(dir, f))
    );
    const descriptor = await lstat(path.join(dir,'acp-endpoint.json')).catch(e => e.code === 'ENOENT' ? undefined : null);
    if (descriptor !== undefined || endpointFile !== undefined) {
      status.available = true;
      const ep = descriptor?.isFile() ? await endpoint(endpointFile) : undefined;
      if (!ep) status.acpEndpoint = 'invalid';
      else {
        status.acpCommand = ep.command;
        status.acpScriptPath = ep.script;
        status.acpEndpoint = !agent || (agent.args.length === 1 && !!script && sameCommand(script,ep.script) && sameCommand(agent.command,ep.command))
          ? 'current' : 'changed';
      }
    }
    if ([daemonFile, collabFile, projects, mounts, endpointFile, accountFile].every(v => v === undefined)) continue;
    const collab = object(collabFile), account = object(accountFile);
    status.available = true;
    const now = Date.now();
    const ro = readDiagnostics(collab.readOnly, now);
    status.sourceVersion = ro ? 'v1' : 'readOnly' in collab ? 'unsupported' : 'legacy';
    status.readOnly = ro;
    if (ro) {
      status.mountActive = ro.mount.state === 'mounted';
      status.connected = status.mountActive;
      if (ro.account.state !== 'unknown') {
        status.loggedIn = ro.account.state === 'logged-in';
        status.authCheckedAt = ro.account.checkedAt!;
      }
      if (ro.compute.state !== 'unknown') status.localExecReady = ro.compute.state === 'ready';
    }
    if (status.sourceVersion === 'legacy' && account.ok === true && typeof account.loggedIn === 'boolean' &&
        typeof account.checkedAt === 'number' && Number.isSafeInteger(account.checkedAt) && account.checkedAt > 0 &&
        account.checkedAt <= now && now - account.checkedAt < 15000) {
      status.loggedIn = account.loggedIn;
      status.authCheckedAt = account.checkedAt;
    }
    if (status.sourceVersion !== 'unsupported') status.quota = observedQuota(account.quota, now);
    status.cageUiUrl = uiOrigin(collab.cageUiUrl);
    status.detail = status.sourceVersion === 'unsupported' ? '未知快照版本' : ro ? 'Cage 只读快照' : '旧版缓存，动态状态未知';
    if (status.loggedIn !== undefined) status.detail += status.loggedIn ? ' · 已登录' : ' · 未登录';
    // Static configuration is never used to fill in a missing live observation.
    const projectMatch = findDeepestMatch<unknown>(projects, p => typeof p === 'string' ? p : object(p).path, projectDir);
    const mountMatch = findDeepestMatch<unknown>(mounts, m => object(m).localPath, projectDir);
    const project = projectMatch?.item;
    const mount = mountMatch?.item;
    status.enrolled = project !== undefined;
    const projectObj = object(project);
    const rawMode = projectObj.mode;
    const effectiveMode: CageNodeStatus['mode'] = object(mount).readOnly === true
      ? 'ro'
      : rawMode === 'rw' || rawMode === 'ro'
        ? rawMode
        : project !== undefined
          ? 'ro'
          : 'unknown';
    status.mode = effectiveMode;
    if (project !== undefined) status.localExecAllowed = projectObj.localExec === true && effectiveMode === 'rw';
    if (projectMatch && !projectMatch.exact) status.inheritedFrom = projectMatch.parentPath;
    break;
  }

  if (!status.acpEndpoint && agent?.command === 'node' && agent.args.length === 1 && script && await localPath(script)) {
    status.acpScriptPath = script;
    status.acpCommand = agent.command;
  }
  return status;
}
