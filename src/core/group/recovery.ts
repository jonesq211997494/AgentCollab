import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GroupEvent, RecoveryView } from '../../shared/types';
import type { Assignment } from './scheduler';

export const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const exec = promisify(execFile);

/** Bind the journal to this directory, HEAD, index and the bytes of dirty/untracked files.
 * Use NUL-separated paths, not the display-oriented (truncated) git output. */
export async function workspace(cwd: string): Promise<string> {
  const dir = await realpath(cwd);
  const info = await lstat(dir, { bigint: true });
  if (!info.isDirectory() || resolve(cwd) !== dir) throw new Error('无法确认项目目录');
  const git = async (...args: string[]) => (await exec('git', ['--no-optional-locks', ...args], {
    cwd: dir, windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
  const [root, head, branch, index, paths, changes] = await Promise.all([
    git('rev-parse','--show-toplevel'), git('rev-parse','--verify','HEAD'), git('rev-parse','--abbrev-ref','HEAD'),
    git('ls-files','--stage','-z'), git('ls-files','--others','--exclude-standard','-z'),
    git('diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z','HEAD','--','.'),
  ]);
  if (resolve(root.trim()) !== dir || /(^|\x00)160000 /.test(index)) throw new Error('断点仅支持无子模块的 Git 根目录');
  const hash = createHash('sha256').update(JSON.stringify([dir,String(info.dev),String(info.ino),head,branch,index]));
  let remaining = 128 * 1024 * 1024;
  const names = [...new Set((paths + changes).split('\0').filter(Boolean))].sort();
  if (names.length > 3000) throw new Error('工作区改动过多');
  for (const name of names) {
    const file = resolve(dir, name);
    const rel = relative(dir, file);
    if (!rel || isAbsolute(rel) || rel.split(sep).includes('..') || /[:�]/.test(name)) throw new Error('无法核对工作区路径');
    const st = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    hash.update(JSON.stringify([name, st?.mode, st?.size]));
    if (!st) continue;
    if (!st.isFile() || st.nlink !== 1 || await realpath(file) !== file || (remaining -= st.size) < 0) throw new Error('无法核对工作区文件');
    hash.update(await readFile(file));
  }
  return hash.digest('hex');
}

export type Progress = Assignment & { state: 'pending' | 'uncertain' | 'done' | 'skipped' };
export interface Journal {
  version: 1;
  groupId: string;
  taskId: string;
  msgIds: string[];
  identity: string;
  evidence: string;
  tree: string;
  step: number;
  parallel: boolean;
  assignments: Progress[];
  revision: string;
  closed?: boolean;
}

/** Only malformed content in an otherwise safe regular file may be quarantined. */
export class DamagedJournal extends Error {
  readonly revision = randomUUID();
  constructor(readonly fingerprint: string) {
    super('断点格式或校验失败，不能恢复');
  }
}

/** One durable batch per group. Serialize transitions even when multiple workers finish together.
 * A rejected write poisons this run: subsequent turns cannot start on a stale ledger. */
export class BatchJournal {
  private queue = Promise.resolve();
  private readonly file: string;
  constructor(directory: string, private readonly group: string, private readonly cwd: string) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(group)) throw new Error('项目组编号无效');
    this.file = join(directory,group,'pending-batch.json');
  }

  private async checkDirectory() {
    const dir = dirname(this.file);
    if (!(await lstat(dir)).isDirectory() || relative(dir, await realpath(dir))) throw new Error('断点目录无效');
  }

  async read(): Promise<Journal | undefined> {
    await this.checkDirectory();
    const st = await lstat(this.file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!st) return;
    if (!st.isFile() || st.size > 2_000_000 || st.nlink !== 1) throw new Error('断点文件不可信');
    const bytes = await readFile(this.file);
    try {
      return this.decode(bytes.toString('utf8'));
    } catch {
      const fingerprint = createHash('sha256').update(JSON.stringify([st.dev, st.ino, st.ctimeMs])).update(bytes).digest('hex');
      throw new DamagedJournal(fingerprint);
    }
  }

  // Keep the original bytes for manual inspection. An unsafe path or an IO error never reaches here.
  async quarantine(damaged: DamagedJournal): Promise<void> {
    try {
      await this.read();
    } catch (err) {
      if (err instanceof DamagedJournal && err.fingerprint === damaged.fingerprint) {
        await rename(this.file, `${this.file}.${randomUUID()}.damaged`);
        return;
      }
    }
    throw new Error('断点已变化，请重新检查');
  }

  private decode(text: string): Journal | undefined {
    const { data, checksum } = JSON.parse(text) as {data: Journal; checksum: string};
    if (!data || ![data.identity, data.tree, data.evidence].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        typeof data.parallel !== 'boolean' || typeof data.taskId !== 'string' || typeof data.revision !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.revision) || (data.closed !== undefined && typeof data.closed !== 'boolean') ||
        checksum !== digest(data) || data.version !== 1 || data.groupId !== this.group || !data.taskId || !data.revision ||
        !Number.isSafeInteger(data.step) || data.step < 1 || !Array.isArray(data.msgIds) || !data.msgIds.length || data.msgIds.some(id => typeof id !== 'string' || !id) ||
        !Array.isArray(data.assignments) || !data.assignments.length || new Set(data.assignments.map(a => a.pid)).size !== data.assignments.length ||
        data.assignments.some(a => typeof a.pid !== 'string' || typeof a.instruction !== 'string' || !['pending','uncertain','done','skipped'].includes(a.state))) {
      throw new Error('断点格式或校验失败，不能恢复');
    }
    return data.closed ? undefined : data;
  }

  save(data: Journal, change: () => void, refresh = true): Promise<void> {
    return this.queue = this.queue.then(async () => {
      await this.checkDirectory();
      change();
      data.revision = randomUUID();
      if (refresh) data.tree = await workspace(this.cwd);
      const text = JSON.stringify({data,checksum:digest(data)});
      if (Buffer.byteLength(text) > 2_000_000) throw new Error('断点过大');
      const tmp = `${this.file}.${data.revision}.tmp`;
      await writeFile(tmp,text,{flag:'wx',mode:0o600,flush:true});
      try { await rename(tmp,this.file); } finally { await unlink(tmp).catch(() => {}); }
    });
  }

  close(data: Journal) {
    return this.save(data, () => { data.closed = true; }, false).then(() => unlink(this.file));
  }
}

// The event queue can swallow IO errors: verify the persisted source before a batch can start.
export function batchSource(events: GroupEvent[], data: Journal) {
  const start = events.find(e => e.type === 'group.task' && e.taskId === data.taskId && e.state === 'start');
  const decision = events.find(e => e.type === 'group.decision' && e.taskId === data.taskId && e.step === data.step);
  const pairs = (items: Assignment[]) => items.map(a => [a.pid, a.instruction]);
  if (start?.type !== 'group.task' || start.kind !== 'task' || !start.msgIds || digest(start.msgIds) !== digest(data.msgIds) ||
      decision?.type !== 'group.decision' || decision.action !== 'assign' || decision.parallel !== data.parallel ||
      digest(pairs(decision.assignments ?? [])) !== digest(pairs(data.assignments))) throw new Error('分派记录不完整');
  const messages = data.msgIds.map(msgId => {
    const e = events.find(e => e.type === 'group.message' && e.msgId === msgId);
    if (e?.type !== 'group.message' || e.from || e.cwd || e.mentions.length || e.seq >= start.seq) throw new Error('原始消息无效');
    return { msgId, text:e.text, context:e.context, mentions:[], ts:e.ts, style:'auto' as const };
  });
  return { messages, evidence:digest([messages, decision, start]) };
}

export function preview(data: Journal, names: Record<string,string>, blocked?: string): RecoveryView {
  return { revision:data.revision, taskId:data.taskId, step:data.step, blocked,
    assignments:data.assignments.map(({pid,instruction,state}) => ({pid,name:names[pid] ?? pid,instruction,state})) };
}
