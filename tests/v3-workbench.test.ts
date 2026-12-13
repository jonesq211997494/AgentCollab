import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { extractDocxText, extractPdfText, LocalDocIndex, tokenizeText } from '../src/core/search/docs';
import { AutomationManager, computeNextRun } from '../src/core/automation';
import { initRepo } from '../src/core/git';
import { RemoteControlServer } from '../src/core/remote/server';
import { collectInboxItems } from '../src/core/inbox';
import type { GroupSummary, Lesson, PushMessage } from '../src/shared/types';
import type { AutomationJobInput } from '../src/shared/workbench';

const temps: string[] = [];
async function temp() { const dir = await mkdtemp(join(tmpdir(), 'agentcollab-v3-')); temps.push(dir); return dir; }
afterEach(async () => { vi.useRealTimers(); await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5 }))); });

// Construct a ZIP with actual CRCs, deflated entries, descriptors, central directory and EOCD.
function docx() {
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>研究问题</w:t></w:r></w:p><w:p><w:r><w:t>消融实验 &amp; ablation study</w:t></w:r></w:p></w:body></w:document>',
  };
  const files: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const [path, text] of Object.entries(entries)) {
    const name = Buffer.from(path), raw = Buffer.from(text), data = deflateRawSync(raw);
    let crc = -1;
    for (const b of raw) { crc ^= b; for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    const h = Buffer.alloc(30), c = Buffer.alloc(46), descriptor = Buffer.alloc(16);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(name.length, 26);
    descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(~crc >>> 0, 4); descriptor.writeUInt32LE(data.length, 8); descriptor.writeUInt32LE(raw.length, 12);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 8); c.writeUInt16LE(8, 10); descriptor.copy(c, 16, 4);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    files.push(h, name, data, descriptor); central.push(c, name); offset += h.length + name.length + data.length + descriptor.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(3, 8); end.writeUInt16LE(3, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, cd, end]);
}

describe('local research index', () => {
  it('extracts a real Office ZIP and handles malformed or binary inputs without crashing', () => {
    expect(extractDocxText(docx())).toBe('研究问题\n消融实验 & ablation study');
    expect(extractDocxText(docx().subarray(0, 100))).toBe('');
    expect(extractPdfText(Buffer.from('%PDF-1.7\nBT (研究 \\(notes\\) + (nested)) Tj ET'))).toBe('研究 (notes) + (nested)');
    expect(extractPdfText(Buffer.from('%PDF-1.7\n研究问题 text block\n%%EOF'))).toBe('研究问题 text block');
    expect(extractPdfText(Buffer.from([0, 255, 2]))).toBe('');
    expect(tokenizeText('TEX研究问题')).toEqual(expect.arrayContaining(['tex', '研', '研究', '究问', '问题']));
  });
  it('ranks the exact Chinese phrase; returns its heading, line and in-line context', async () => {
    const dir = await temp(), index = new LocalDocIndex();
    await mkdir(join(dir, 'node_modules'));
    await Promise.all(Object.entries({ 'method.md': '# Methods\n' + 'padding '.repeat(35) + '文献综述细节', 'draft.tex': '\\section{文献}\n综述概览', 'refs.bib': '@article{a, title={Ablation methods}}', 'paper.docx': docx(), 'node_modules/hidden.md': '文献综述' }).map(([p, data]) => writeFile(join(dir, p), data)));
    const { hits, stats } = await index.search(dir, '文献综述');
    expect(stats).toMatchObject({ indexedFiles: 4, byExt: { '.md': 1, '.tex': 1, '.bib': 1, '.docx': 1 } });
    expect(hits[0]).toMatchObject({ path: 'method.md', heading: 'Methods', line: 2 });
    expect(hits[0].snippet).toContain('文献综述'); expect(hits[0].snippet.length).toBeLessThanOrEqual(220);
    expect((await index.search(dir, '消融实验', { limit: 1 })).hits[0]).toMatchObject({ path: 'paper.docx', line: 2 });
    expect((await index.search(dir, 'ABLATION', { extFilter: ['BIB'] })).hits.map(h => h.path)).toEqual(['refs.bib']);
    await writeFile(join(dir, 'refs.bib'), 'new bibliography'); await rm(join(dir, 'paper.docx'));
    expect((await index.indexFolder(dir)).indexedFiles).toBe(3); expect((await index.search(dir, 'ablation')).hits).toEqual([]);
    expect((await index.indexFolder(dir, { maxFileBytes: 1 })).indexedFiles).toBe(0);
    expect((await index.indexFolder(dir, { maxFiles: 1 })).indexedFiles).toBe(1);
  });
});

const jobInput: AutomationJobInput = { name: 'Literature audit', targetKind: 'ceo', prompt: 'Review papers', enabled: true, schedule: { kind: 'interval', intervalMin: 60 } };
const local = (day: number, hour: number, min = 0) => +new Date(2025, 0, day, hour, min);
describe('automation scheduler and review queue', () => {
  it('computes strictly future interval, wall-clock daily and weekly runs', () => {
    const from = local(6, 9, 30); // Monday
    expect(computeNextRun({ kind: 'interval', intervalMin: 15 }, from)).toBe(local(6, 9, 45));
    expect(computeNextRun({ kind: 'daily', time: '09:30' }, from)).toBe(local(7, 9, 30));
    expect(computeNextRun({ kind: 'weekly', weekday: 1, time: '09:30' }, from)).toBe(local(13, 9, 30));
    expect(computeNextRun({ kind: 'weekly', weekday: 5, time: '08:00' }, from)).toBe(local(10, 8));
    expect(computeNextRun({ kind: 'daily', time: '25:00' }, from)).toBeUndefined();
  });
  it('supports cron steps, lists, ranges, Sunday alias, DOM/DOW OR and leap years', () => {
    const cron = (expr: string, from = local(6, 9, 30)) => computeNextRun({ kind: 'cron', cron: expr }, from);
    expect(cron('*/15 8-10 * 1,3 1-5')).toBe(local(6, 9, 45));
    expect(cron('0 10 15 * 7')).toBe(local(12, 10));
    expect(cron('0 9 29 2 *')).toBe(+new Date(2028, 1, 29, 9));
    expect(cron('*/0 * * * *')).toBeUndefined(); expect(cron('1,? * * * *')).toBeUndefined();
  });
  it('persists CRUD, direct runs and decisions across manager instances', async () => {
    const dir = await temp(), execute = vi.fn(async () => ({ summary: 'Done', diffStat: '2 additions' }));
    const manager = new AutomationManager(dir, { execute });
    const job = manager.createJob({ ...jobInput, cwd: dir });
    expect(manager.updateJob(job.id, { name: 'Updated', enabled: false }).nextRunAt).toBeUndefined();
    const run = await manager.runJobNow(job.id);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'Updated' }), resolve(dir), expect.objectContaining({ isolated: false }));
    // 没开 worktree 隔离：没有可以合并或丢弃的东西，跑完直接记为完成
    expect(run).toMatchObject({ status: 'done', summary: 'Done', diffStat: '2 additions', workdir: resolve(dir) });
    expect(run.worktreePath).toBeUndefined();
    const next = new AutomationManager(dir); expect(next.listJobs()[0].lastRunAt).toBeDefined(); expect(next.listRuns()).toEqual([run]);
    await expect(next.decideRun(run.id, 'merged')).rejects.toThrow(/不在待审查/);
    expect(next.deleteJob(job.id)).toBe(true); expect(next.listJobs()).toEqual([]);
  });
  it('refuses worktree isolation outside a git repository instead of running in place', async () => {
    const dir = await temp(), execute = vi.fn(async () => ({ summary: 'should not run' }));
    const manager = new AutomationManager(dir, { execute });
    const run = await manager.runJobNow(manager.createJob({ ...jobInput, cwd: dir, useWorktree: true }).id);
    expect(run.status).toBe('failed'); expect(run.error).toMatch(/不是 git 仓库/); expect(execute).not.toHaveBeenCalled();
  });
  it('startJob returns at once; the run is marked done only when the target finished, and fails when it throws', async () => {
    const dir = await temp();
    let finish!: (v: { summary: string }) => void, fail!: (e: Error) => void;
    const execute = vi.fn(() => new Promise<{ summary: string }>((done, reject) => { finish = done; fail = reject; }));
    const manager = new AutomationManager(dir, { execute, resolveCwd: () => dir });
    const job = manager.createJob(jobInput);
    const started = manager.startJob(job.id);
    expect(started.run.status).toBe('running');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(manager.listRuns()[0].status).toBe('running');
    finish({ summary: '组里做完了' });
    expect((await started.done).status).toBe('done');
    const second = manager.startJob(job.id);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    fail(new Error('目标项目组已经被删除了'));
    expect(await second.done).toMatchObject({ status: 'failed', error: '目标项目组已经被删除了' });
  });
  it('deleting a job stops its running check', async () => {
    const dir = await temp();
    const manager = new AutomationManager(dir, { execute: (_job, _dir, ctx) => new Promise<{ summary: string }>((_ok, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('巡检被停止了')))) });
    const job = manager.createJob(jobInput);
    const { done } = manager.startJob(job.id);
    manager.deleteJob(job.id);
    expect(await done).toMatchObject({ status: 'failed', error: '巡检被停止了' });
  });
  it('never overlaps due runs of one job, and stops scheduling', async () => {
    const dir = await temp(); vi.useFakeTimers();
    let finish!: (v: { summary: string }) => void;
    const execute = vi.fn(() => new Promise<{ summary: string }>(done => { finish = done; }));
    const manager = new AutomationManager(dir, { execute }); const job = manager.createJob({ ...jobInput, schedule: { kind: 'interval', intervalMin: 1 } });
    try {
      manager.startScheduler(5000); await vi.advanceTimersByTimeAsync(125_000);
      expect(execute).toHaveBeenCalledTimes(1); await expect(manager.runJobNow(job.id)).rejects.toThrow(/正在跑/);
      manager.stopScheduler(); finish({ summary: 'ok' }); await vi.advanceTimersByTimeAsync(120_000);
      expect(execute).toHaveBeenCalledTimes(1); expect(manager.listRuns()[0].status).toBe('done');
    } finally { manager.stopScheduler(); }
  });
  it('records setup failure without executing the hook', async () => {
    const dir = await temp(), execute = vi.fn(); const manager = new AutomationManager(dir, { execute });
    const job = manager.createJob({ ...jobInput, cwd: dir, setupScript: 'missing-script' });
    expect((await manager.runJobNow(job.id)).status).toBe('failed'); expect(execute).not.toHaveBeenCalled();
  });
  it('sets up real isolated worktrees, snapshots edits, discards or merges after restart', async () => {
    const dir = await temp(), base = join(dir, 'base'), win = process.platform === 'win32';
    await mkdir(join(base, '.agentcollab'), { recursive: true });
    await writeFile(join(base, '.agentcollab', win ? 'setup.ps1' : 'setup.sh'), win ? "Set-Content -Path setup-marker -Value ready" : 'printf ready > setup-marker\n');
    await initRepo(base);
    const manager = new AutomationManager(dir, { execute: async (_job, path) => {
      expect(resolve(path)).not.toBe(resolve(base)); expect(existsSync(join(path, 'setup-marker'))).toBe(true);
      await writeFile(join(path, 'review.txt'), 'results'); return { summary: 'review me' };
    } });
    const job = manager.createJob({ ...jobInput, cwd: base, useWorktree: true });
    manager.updateJob(job.id, { setupScript: win ? '.agentcollab/setup.ps1' : '.agentcollab/setup.sh' });
    const first = await manager.runJobNow(job.id); expect(first.error).toBeUndefined();
    expect(first.diffStat).toContain('review.txt'); expect(first.branch).toBe(`agentcollab/auto-${first.id}`);
    expect(existsSync(join(base, 'review.txt'))).toBe(false);
    await manager.decideRun(first.id, 'discarded', await manager.previewRun(first.id)); expect(existsSync(first.worktreePath!)).toBe(false); expect(existsSync(join(base, 'review.txt'))).toBe(false);
    const second = await manager.runJobNow(job.id); manager.deleteJob(job.id);
    expect(new AutomationManager(dir).listRuns(1)[0].id).toBe(second.id);
    const reopened = new AutomationManager(dir);
    const merged = await reopened.decideRun(second.id, 'merged', await reopened.previewRun(second.id));
    expect(merged.status).toBe('merged'); expect(existsSync(second.worktreePath!)).toBe(false); expect(await readFile(join(base, 'review.txt'), 'utf8')).toBe('results');
  }, 60_000);
  it('a worktree check that changes nothing is done and cleans up its worktree and branch', async () => {
    const dir = await temp(), base = join(dir, 'base');
    await mkdir(base, { recursive: true }); await writeFile(join(base, 'a.txt'), 'a'); await initRepo(base);
    let seen = '';
    const manager = new AutomationManager(dir, { execute: async (_job, path, ctx) => { seen = path; expect(ctx.isolated).toBe(true); return { summary: '一切正常' }; } });
    const run = await manager.runJobNow(manager.createJob({ ...jobInput, cwd: base, useWorktree: true }).id);
    expect(run).toMatchObject({ status: 'done', summary: '一切正常' });
    expect(run.worktreePath).toBeUndefined(); expect(run.branch).toBeUndefined();
    expect(existsSync(seen)).toBe(false);
  }, 60_000);
});

const group: GroupSummary = { id: 'g', name: 'Research', cwd: '/not-exported', style: 'auto', status: 'waiting', createdAt: 1, updatedAt: 3, members: [], queued: 0 };
function frame(ws: WebSocket) { return once(ws, 'message').then(([raw]) => JSON.parse(String(raw))); }
describe('opt-in remote control', () => {
  it('pairs, authorizes RPCs, projects a small mobile summary, broadcasts, revokes and shuts down', async () => {
    const dir = await temp(); let push!: (m: PushMessage) => void;
    const unsubscribe = vi.fn(), apiHandler = vi.fn(async (method: string) => method === 'listGroups' ? [group] : 'ok');
    const opts = { dataDir: dir, apiHandler, subscribePush: (fn: typeof push) => { push = fn; return unsubscribe; } };
    const server = new RemoteControlServer(opts);
    expect(server.getConfig()).toEqual({ enabled: false, allowLan: false, host: '127.0.0.1', port: 17890 });
    try {
      const status = await server.start({ port: 0, host: '0.0.0.0' }), url = status.urls[0], wsUrl = url.replace('http:', 'ws:');
      expect(status.host).toBe('127.0.0.1'); expect(status.port).toBeGreaterThan(0); expect(status.pairingUrl).toBe(`${url}/?token=${status.token}`);
      expect(await (await fetch(url + '/health')).json()).toEqual({ ok: true }); expect(await (await fetch(url)).text()).toContain('移动控制台');
      expect((await fetch(url + '/api/mobile-summary')).status).toBe(401);
      const summary = await (await fetch(url + '/api/mobile-summary?token=' + status.token)).json(); expect(summary.groups[0]).not.toHaveProperty('cwd'); expect(summary.totalGroups).toBe(1);
      const bad = new WebSocket(wsUrl); const rejected = once(bad, 'close'); await once(bad, 'open'); bad.send(JSON.stringify({ type: 'hello', token: 'invalid' })); expect((await rejected)[0]).toBe(4001);
      const ws = new WebSocket(wsUrl); await once(ws, 'open'); const hello = frame(ws); ws.send(JSON.stringify({ type: 'hello', token: status.token })); expect(await hello).toEqual({ hello: true });
      const rpc = frame(ws); ws.send(JSON.stringify({ id: 2, method: 'getAgents', args: [] })); expect(await rpc).toEqual({ id: 2, result: 'ok' }); expect(apiHandler).toHaveBeenCalledWith('getAgents', []);
      const invalid = frame(ws); ws.send(JSON.stringify({ id: 3, method: 'unknown' })); expect(await invalid).toHaveProperty('error'); expect(apiHandler).not.toHaveBeenCalledWith('unknown', []);
      const event = frame(ws); push({ kind: 'runDeleted', runId: 'r' }); expect(await event).toEqual({ push: { kind: 'runDeleted', runId: 'r' } });
      const revoked = once(ws, 'close'), next = server.rotateToken(); expect(next.token).toMatch(/^[0-9a-f]{32}$/); expect(next.token).not.toBe(status.token); expect((await revoked)[0]).toBe(4001);
      expect((await fetch(url + '/api/mobile-summary?token=' + status.token)).status).toBe(401);
      const ws2 = new WebSocket(wsUrl + '/?token=' + next.token); expect(await frame(ws2)).toEqual({ hello: true });
      const closed = once(ws2, 'close'); expect((await server.stop()).running).toBe(false); await closed; expect(unsubscribe).toHaveBeenCalledOnce();
      const reload = new RemoteControlServer(opts); expect(reload.getStatus().token).toBe(next.token); expect(reload.getConfig().enabled).toBe(false);
    } finally { await server.stop(); }
  });
  it('serves static assets with SPA fallback and rejects encoded traversal', async () => {
    const dir = await temp(), web = join(dir, 'web'); await mkdir(web);
    await writeFile(join(web, 'index.html'), 'app shell'); await writeFile(join(web, 'main.js'), '/* js */');
    const server = new RemoteControlServer({ dataDir: dir, staticDir: web, apiHandler: async () => [], subscribePush: () => () => {} });
    try {
      const { urls: [url] } = await server.start({ port: 0 });
      // 应用页面带上连回来的脚本（手机打开就能连）
      expect(await (await fetch(url + '/deep/link')).text()).toBe('<script src="./agentcollab-remote.js"></script>app shell'); expect((await fetch(url + '/main.js')).headers.get('content-type')).toContain('javascript');
      expect((await fetch(url + '/..%2fremote-server.json')).status).toBe(403);
    } finally { await server.stop(); }
  });
});

describe('unified inbox', () => {
  it('filters resolved work and sorts all five sources by priority then timestamp', () => {
    const lesson: Lesson = { id: 'l', title: 'Review', lesson: 'action', mistake: '', scope: 'global', agents: [], tags: [], severity: 'low', status: 'pending', pinned: false, by: 'user', count: 1, uses: 0, createdAt: 1, updatedAt: 100, lastSeenAt: 1, sources: [] };
    const items = collectInboxItems({ groups: [group, { ...group, id: 'idle', status: 'idle' }], ceoEvents: [
      { seq: 1, ts: 1, type: 'ceo.proposal', proposalId: 'a', action: 'hire', text: 'old' }, { seq: 3, ts: 2, type: 'ceo.decision', proposalId: 'a', approved: false },
      { seq: 4, ts: 4, type: 'ceo.proposal', proposalId: 'b', action: 'hire', text: 'new' }],
      budgetPaused: [{ groupId: 'g', groupName: 'Research', message: 'Please confirm budget', ts: 2 }],
      automationRuns: [{ id: 'r', jobId: 'j', jobName: 'audit', summary: 'done', startedAt: 5, finishedAt: 6, status: 'pending_review' }], lessons: [lesson, { ...lesson, id: 'off', status: 'off' }] });
    expect(items.map(i => i.kind)).toEqual(['ceo_proposal', 'group_waiting', 'budget_paused', 'lesson_pending', 'automation_review']);
    expect(items[0].refId).toBe('b'); expect(items.map(i => i.priority)).toEqual(['high', 'high', 'high', 'normal', 'normal']);
  });
  it('falls back to the CEO pending count when event detail is unavailable', () => {
    expect(collectInboxItems({ groups: [], ceo: { status: 'waiting', pending: 2, queued: 0, delegated: 0, tasks: [], updatedAt: 123 } })).toEqual([expect.objectContaining({ kind: 'ceo_proposal', ts: 123 })]);
  });
});
