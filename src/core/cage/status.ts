import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConnection } from 'node:net';
import type { CustomAgentDef } from '../../shared/types';
import type { CageNodeStatus, CageQuotaInfo, CageSeatInfo } from '../../shared/workbench';

type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const nonEmptyStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;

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

function parseQuota(raw: unknown): CageQuotaInfo | undefined {
  const q = object(raw);
  if (typeof q.supported !== 'boolean') return undefined;
  const fiveHourPercent = num(q.fiveHourPercent);
  const fiveHourResetsAt = nonEmptyStr(q.fiveHourResetsAt);
  const sevenDayPercent = num(q.sevenDayPercent);
  const sevenDayResetsAt = nonEmptyStr(q.sevenDayResetsAt);
  const fetchedAt = num(q.fetchedAt);
  return {
    supported: q.supported,
    ...(fiveHourPercent !== undefined ? { fiveHourPercent } : {}),
    ...(fiveHourResetsAt !== undefined ? { fiveHourResetsAt } : {}),
    ...(sevenDayPercent !== undefined ? { sevenDayPercent } : {}),
    ...(sevenDayResetsAt !== undefined ? { sevenDayResetsAt } : {}),
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
  };
}

function parseSeat(raw: unknown): CageSeatInfo | undefined {
  const s = object(raw);
  if (typeof s.anyBusy !== 'boolean' && typeof s.holder !== 'string') return undefined;
  return {
    anyBusy: Boolean(s.anyBusy),
    collabBusy: Boolean(s.collabBusy),
    ptyClaudeBusy: Boolean(s.ptyClaudeBusy),
    desktopRunning: Boolean(s.desktopRunning),
    localVmActive: Boolean(s.localVmActive),
    holder: typeof s.holder === 'string' ? s.holder : '',
  };
}

function applySeat(status: CageNodeStatus, raw: unknown, ts: number, seatState: { ts: number }, preferOnTie = false): void {
  const seat = parseSeat(raw);
  if (!seat) return;
  if (!status.seat || ts > seatState.ts || (preferOnTie && ts >= seatState.ts)) {
    status.seat = seat;
    seatState.ts = ts;
  }
}

async function state(dir: string, name: string): Promise<unknown> {
  try {
    const file = path.join(dir, name), info = await lstat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return undefined;
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch { return undefined; }
}
function localDaemonAlive(port: unknown): Promise<boolean> {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const finish = (ok: boolean) => { clearTimeout(timer); socket.destroy(); resolve(ok); };
    const timer = setTimeout(() => finish(false), 250);
    socket.once('error', () => finish(false)).once('connect', () => finish(true));
  });
}
async function existingFile(p: string | undefined): Promise<string | undefined> {
  if (!p || /^(?:\\\\|\/\/)/.test(p)) return undefined;
  try {
    const info = await lstat(p);
    if (info.isFile()) return path.resolve(p);
  } catch {}
  return undefined;
}

function isUsableNodeCommand(cmd: unknown): cmd is string {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const base = path.basename(cmd.trim()).toLowerCase();
  if (base === 'node' || base === 'node.exe') return true;
  return false;
}

function applyAuthSnapshot(status: CageNodeStatus, raw: unknown, seatState: { ts: number }, sourceFallback?: string): void {
  const snap = object(raw);
  const quota = parseQuota(snap.quota);
  if (quota && (!status.quota || (quota.fetchedAt ?? 0) >= (status.quota.fetchedAt ?? 0))) {
    status.quota = quota;
  }
  const snapTs = num(snap.checkedAt) ?? num(snap.updatedAt) ?? 0;
  applySeat(status, snap.seat, snapTs, seatState, sourceFallback === 'live-ssh');

  if (typeof snap.loggedIn !== 'boolean') return;
  status.loggedIn = snap.loggedIn;
  if (typeof snap.activeId === 'string' && snap.activeId) status.accountId = snap.activeId;
  if (typeof snap.activeName === 'string' && snap.activeName) status.accountName = snap.activeName;
  if (typeof snap.email === 'string') status.accountEmail = snap.email || undefined;
  if (typeof snap.subscriptionType === 'string') status.subscriptionType = snap.subscriptionType || undefined;
  if (typeof snap.authMethod === 'string') status.authMethod = snap.authMethod || undefined;
  if (typeof snap.sharedHistory === 'boolean') status.sharedHistory = snap.sharedHistory;
  if (typeof snap.checkedAt === 'number' && Number.isFinite(snap.checkedAt)) status.authCheckedAt = snap.checkedAt;
  status.authSource = typeof snap.source === 'string' ? snap.source : sourceFallback;
}

function runLiveAuthProbe(command: string, scriptPath: string, force: boolean): Promise<Obj | undefined> {
  return new Promise((resolve) => {
    const args = [scriptPath, '--probe-auth', ...(force ? ['--force'] : [])];
    execFile(command, args, { timeout: 10_000, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err || !stdout) { resolve(undefined); return; }
      const lines = String(stdout).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && typeof parsed === 'object') { resolve(parsed as Obj); return; }
        } catch {}
      }
      resolve(undefined);
    });
  });
}

function describeQuota(quota: CageQuotaInfo | undefined): string {
  if (!quota || !quota.supported) return '';
  const parts: string[] = [];
  if (quota.fiveHourPercent !== undefined) parts.push(`5h ${Math.round(quota.fiveHourPercent)}%`);
  if (quota.sevenDayPercent !== undefined) parts.push(`7d ${Math.round(quota.sevenDayPercent)}%`);
  return parts.join(' · ');
}

function describeSeat(seat: CageSeatInfo | undefined): string {
  if (!seat) return '';
  if (!seat.anyBusy) return '席位空闲';
  if (seat.collabBusy) return '席位协同运行中';
  if (seat.ptyClaudeBusy) return '席位被 Cage 终端占用';
  if (seat.desktopRunning) return '席位被桌面版占用';
  if (seat.localVmActive) return '席位被本地 VM 占用';
  if (seat.holder) return `席位被 ${seat.holder} 占用`;
  return '席位占用中';
}

function describeCageDetail(status: CageNodeStatus): string {
  const accLabel = status.accountName || status.accountId || '默认主号';
  const sub = status.subscriptionType ? status.subscriptionType.toUpperCase() : '';
  const extra = [sub, status.accountEmail].filter(Boolean).join(' · ');
  const authPart = status.loggedIn === true
    ? `云端已登录：${accLabel}${extra ? ` (${extra})` : ''}`
    : status.loggedIn === false
      ? `云端 Claude CLI 未登录（当前：${accLabel}）`
      : '';
  const telemetry = [describeQuota(status.quota), describeSeat(status.seat)].filter(Boolean).join(' · ');
  if (authPart) {
    const connPart = status.connected ? '后台挂载在线' : '按需自动拉起挂载';
    return [authPart, connPart, telemetry].filter(Boolean).join(' · ');
  }
  return telemetry ? `${status.detail} · ${telemetry}` : status.detail;
}

export async function detectCageStatus(opts: { projectDir?: string; customAgents?: CustomAgentDef[]; cageDir?: string; live?: boolean; force?: boolean } = {}): Promise<CageNodeStatus> {
  const { projectDir } = opts;
  const agent = opts.customAgents?.find(a => a.kind === 'acp' && [a.id, a.name, a.command, ...a.args].some(s => /(?:^|[^a-z0-9])cage(?:$|[^a-z0-9])/i.test(s)));
  const script = agent && [agent.command, ...agent.args].find(s => /(?:^|[\\/])cage-acp\.mjs$/i.test(s));
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.claude-cage');
  const dirs = opts.cageDir ? [opts.cageDir] : [agent?.env?.CAGE_APP_DATA_DIR, process.env.CAGE_APP_DATA_DIR,
    path.join(base, 'ClaudeCage'), script && path.dirname(script), script && path.dirname(path.dirname(script))];
  const status: CageNodeStatus = { available: !!agent, connected: false, enrolled: false, mountActive: false,
    mode: 'unknown', checkedAt: Date.now(), projectDir,
    addedAgentId: agent?.id,
    acpScriptPath: script,
    acpCommand: agent && isUsableNodeCommand(agent.command) ? agent.command : 'node',
    detail: agent ? '已配置 Cage ACP；暂无本地连接记录。' : '未发现 Cage 配置或本地状态。' };
  const seatState = { ts: -1 };
  for (const dir of new Set(dirs)) {
    // Do not follow UNC paths to a network share just to render node status.
    if (!dir || /^(?:\\\\|\/\/)/.test(dir)) continue;
    const [daemonFile, collabFile, projects, mounts, endpointFile, accountFile] = await Promise.all(
      ['mount-daemon.json', 'collab-state.json', 'collab-projects.json', 'live-mounts.json', 'acp-endpoint.json', 'account-status.json'].map(f => state(dir, f))
    );
    const ep = object(endpointFile);
    if (!status.acpScriptPath && Array.isArray(ep.args) && typeof ep.args[0] === 'string') {
      const found = await existingFile(ep.args[0]);
      if (found) {
        status.acpScriptPath = found;
        if (isUsableNodeCommand(ep.command) && (ep.command === 'node' || await existingFile(ep.command))) {
          status.acpCommand = ep.command;
        }
      }
    }
    if (accountFile !== undefined) {
      applyAuthSnapshot(status, accountFile, seatState, 'snapshot');
    }
    if ([daemonFile, collabFile, projects, mounts, endpointFile, accountFile].every(v => v === undefined)) continue;
    const daemon = object(daemonFile), collab = object(collabFile);
    const snapshotMatch = collab.projectDir ? isSameOrInside(collab.projectDir, projectDir) : undefined;
    const snapshot = !projectDir || !collab.projectDir || Boolean(snapshotMatch) ? collab : {};
    const projectMatch = findDeepestMatch<unknown>(projects, p => typeof p === 'string' ? p : object(p).path, projectDir);
    const mountMatch = findDeepestMatch<unknown>(mounts, m => object(m).localPath, projectDir);
    const project = projectMatch?.item;
    const mount = mountMatch?.item;
    const live = await localDaemonAlive(daemon.ctlPort);
    status.available = true;
    status.connected = daemon.connected === true || collab.connected === true || live;
    status.mountActive = snapshot.mountActive === true || daemon.mountActive === true || (!!mount && live);
    status.enrolled = project !== undefined || snapshot.enrolled === true;
    const projectObj = object(project);
    const rawMode = projectObj.mode ?? snapshot.mode ?? daemon.mode;
    const effectiveMode: CageNodeStatus['mode'] = object(mount).readOnly === true
      ? 'ro'
      : rawMode === 'rw' || rawMode === 'ro'
        ? rawMode
        : project !== undefined
          ? 'ro'
          : 'unknown';
    status.mode = effectiveMode;
    if (project !== undefined) {
      status.localExecAllowed = Boolean(projectObj.localExec && effectiveMode === 'rw');
    } else if (typeof snapshot.localExec === 'boolean') {
      status.localExecAllowed = Boolean(snapshot.localExec && effectiveMode === 'rw');
    }
    if (projectMatch && !projectMatch.exact) {
      status.inheritedFrom = projectMatch.parentPath;
    } else if (!projectMatch && mountMatch && !mountMatch.exact) {
      status.inheritedFrom = mountMatch.parentPath;
    } else if (!projectMatch && !mountMatch && snapshotMatch && !snapshotMatch.exact) {
      status.inheritedFrom = snapshotMatch.parentPath;
    }
    if (typeof collab.localExecReady === 'boolean') status.localExecReady = collab.localExecReady;
    const uiUrl = nonEmptyStr(collab.cageUiUrl);
    if (uiUrl) status.cageUiUrl = uiUrl;
    if (typeof collab.cageUiRunning === 'boolean') status.cageUiRunning = collab.cageUiRunning;
    const collabTs = num(collab.updatedAt) ?? num(collab.checkedAt) ?? 0;
    applySeat(status, collab.seat, collabTs, seatState, true);
    const collabQuota = parseQuota(collab.quota);
    if (collabQuota && (!status.quota || (collabQuota.fetchedAt ?? 0) >= (status.quota.fetchedAt ?? 0))) {
      status.quota = collabQuota;
    }
    status.projectDir ??= typeof snapshot.projectDir === 'string' ? snapshot.projectDir : undefined;
    status.detail = status.connected ? '本地 Cage 节点报告在线；未探测远程 SSH。' : '发现 Cage 本地状态，未确认节点在线。';
    break;
  }

  // Auto-discover local cage-acp.mjs in production (only when cageDir is not pinned by isolated tests)
  if (!opts.cageDir && !status.acpScriptPath) {
    const cwdDir = process.cwd();
    const candidates = [
      process.env.CAGE_ACP_SCRIPT,
      path.resolve(cwdDir, '..', 'claude-cage-ui', 'collab', 'cage-acp.mjs'),
      path.join(base, 'Programs', 'ClaudeCage', 'resources', 'app', 'collab', 'cage-acp.mjs'),
      path.join(os.homedir(), 'claude-cage-ui', 'collab', 'cage-acp.mjs'),
    ];
    for (const c of candidates) {
      const found = await existingFile(c);
      if (found) {
        status.acpScriptPath = found;
        status.acpCommand = 'node';
        status.available = true;
        if (!agent && status.detail === '未发现 Cage 配置或本地状态。') {
          status.detail = '已检测到本机 Claude Cage，可一键添加为 Cage-Claude。';
        }
        break;
      }
    }
  }

  // Optional live VPS auth probe via cage-acp.mjs --probe-auth (skipped in isolated tests with cageDir)
  if (!opts.cageDir && opts.live && status.acpScriptPath) {
    const stale = !status.authCheckedAt || Date.now() - status.authCheckedAt > 15_000;
    if (opts.force || stale) {
      const probed = await runLiveAuthProbe(status.acpCommand || 'node', status.acpScriptPath, Boolean(opts.force));
      if (probed) applyAuthSnapshot(status, probed, seatState, 'live-ssh');
    }
  }

  status.detail = describeCageDetail(status);
  return status;
}
