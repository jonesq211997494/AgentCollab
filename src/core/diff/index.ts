import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, open, opendir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { CheckpointRecord, DiffFileEntry, DiffHunk, GitDeliveryResult, SnapshotMode, WorkspaceDiffResult } from '../../shared/workbench';
import { inspectRepo, userIdentArgs } from '../git';

const exec = promisify(execFile);
const doc = /\.(?:md|markdown|tex|bib|txt|rst|org)$/i;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const groupKey = (s: string) => /^[a-z0-9_-]{1,100}$/i.test(s) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(s) ? s : `~${hash(s)}`;
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
const ident = ['-c', 'user.name=AgentCollab', '-c', 'user.email=agent-collab@localhost', '-c', 'commit.gpgsign=false'];
const splitPaths = (s: string) => s.split('\0').filter(Boolean);

// Git's quoted filenames are C strings: octal escapes encode individual UTF-8 bytes.
function unquote(s: string): string {
  if (!s.startsWith('"')) return s;
  const parts = s.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/g) ?? [];
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  return Buffer.concat(parts.map(p => /^\\[0-7]/.test(p) ? Buffer.from([parseInt(p.slice(1), 8)]) : Buffer.from(p.startsWith('\\') ? escapes[p[1]] ?? p[1] : p))).toString();
}

export function parseUnifiedDiff(raw: string): DiffFileEntry[] {
  const files: DiffFileEntry[] = [];
  let file: DiffFileEntry | undefined, hunk: DiffHunk | undefined, old = 0, next = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const match = line.slice(11).match(/^(?:"(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
      const path = unquote(match?.[1] ?? '').replace(/^b\//, '');
      file = { path, status: 'modified', isDoc: doc.test(path), additions: 0, deletions: 0, hunks: [] };
      files.push(file); hunk = undefined;
    } else if (!file) continue;
    else if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      old = +m[1]; next = +m[3];
      hunk = { header: line, oldStart: old, newStart: next, oldLines: Number(m[2] ?? 1), newLines: Number(m[4] ?? 1), lines: [] };
      file.hunks.push(hunk);
    } else if (hunk) {
      const text = line.slice(1);
      if (line[0] === '+') { hunk.lines.push({ type: 'add', newLine: next++, text }); file.additions++; }
      if (line[0] === '-') { hunk.lines.push({ type: 'del', oldLine: old++, text }); file.deletions++; }
      if (line[0] === ' ') hunk.lines.push({ type: 'context', oldLine: old++, newLine: next++, text });
    } else if (line.startsWith('new file mode')) file.status = 'added';
    else if (line.startsWith('deleted file mode')) file.status = 'deleted';
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
    else if (line.startsWith('rename to ') || line.startsWith('+++ ') || line.startsWith('--- ')) {
      const renamed = line.startsWith('rename');
      const path = unquote((renamed ? line.slice(10) : line.slice(4)).split('\t')[0]);
      if (path === '/dev/null') file.status = line.startsWith('---') ? 'added' : 'deleted';
      else { file.path = renamed ? path : path.replace(/^[ab]\//, ''); file.isDoc = doc.test(file.path); }
      if (renamed) file.status = 'renamed';
    }
  }
  return files;
}

async function run(command: string, args: string[], cwd: string, index?: string) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', ...(index ? { GIT_INDEX_FILE: index } : {}) };
  const result = await exec(command, args, { cwd, env, windowsHide: true, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  return result.stdout;
}
/** 命令失败时给你看的原因：优先用它自己的错误输出 */
function failure(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  const text = (e.stderr || e.stdout || e.message || String(err)).trim();
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
interface Workspace { cwd: string; mode: SnapshotMode; gitDir: string; head?: string; prefix: string }
const git = (w: Workspace, args: string[], index?: string) => run('git', ['--git-dir', w.gitDir, '--work-tree', w.cwd, ...args], w.cwd, index);
async function scratch<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'agentcollab-index-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function within(base: string, path: string) {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
async function largeBinary(path: string, size: number) {
  if (size <= 20 * 1024 * 1024) return false;
  const file = await open(path, 'r');
  try {
    const sample = Buffer.allocUnsafe(8192);
    const { bytesRead } = await file.read(sample, 0, sample.length, 0);
    return sample.subarray(0, bytesRead).includes(0) || /\.(?:zip|pdf|docx|png|jpe?g|mp[34]|mov|bin|7z|gz)$/i.test(path);
  } finally { await file.close(); }
}
// read-tree can overwrite ignored files. Before adding any target path, make sure
// every object that would have to move out of its way is present in the undo tree.
async function checkRestoreCollisions(w: Workspace, backup: string, target: string) {
  const added = splitPaths(await git(w, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', backup, target, '--']));
  if (!added.length) return;
  const saved = new Set(splitPaths(await git(w, ['ls-tree', '-rz', '--name-only', backup])));
  const inspect = async (name: string): Promise<void> => {
    const path = join(w.cwd, name);
    const st = await lstat(path);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      for await (const item of await opendir(path)) await inspect(`${name}/${item.name}`);
    } else if (!saved.has(name)) throw new Error(`这个文件不在自动备份里，回退会覆盖它，所以没有回退：${name}`);
  };
  const checked = new Set<string>();
  for (const name of added) {
    const parts = name.split('/');
    try {
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        if (checked.has(parent)) continue;
        const st = await lstat(join(w.cwd, parent));
        if (!st.isDirectory() || st.isSymbolicLink()) {
          if (!saved.has(parent)) throw new Error(`被一个不在自动备份里的文件挡住了，没有回退：${parent}`);
          break;
        }
        checked.add(parent);
      }
      await inspect(name);
    } catch (err) { if (!missing(err) && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err; }
  }
}
const queues = new Map<string, Promise<unknown>>();
async function serialized<T>(key: string, fn: () => Promise<T>) {
  const task = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(key, task);
  try { return await task; } finally { if (queues.get(key) === task) queues.delete(key); }
}

type CreateOpts = { groupId: string; cwd: string; label: string; turnId?: string };
export class CheckpointManager {
  private readonly dataDir: string;
  constructor(dataDir: string) { this.dataDir = resolve(dataDir); }
  private metadata(groupId: string) { return join(this.dataDir, 'checkpoints', groupKey(groupId) + '.json'); }

  async listCheckpoints(groupId: string): Promise<CheckpointRecord[]> {
    try { return JSON.parse(await readFile(this.metadata(groupId), 'utf8')); }
    catch (err) { if (missing(err)) return []; throw err; }
  }
  private async workspace(path: string): Promise<Workspace> {
    const cwd = await realpath(path);
    if (within(cwd, this.dataDir)) throw new Error('检查点的数据不能放在项目文件夹里面');
    const info = await inspectRepo(cwd);
    if (info.isGit) {
      const gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], cwd)).trim();
      const prefix = (await run('git', ['rev-parse', '--show-prefix'], cwd)).trimEnd().replace(/\/$/, '');
      return { cwd, mode: 'git', gitDir, prefix, head: info.head ?? undefined };
    }
    const gitDir = join(this.dataDir, 'shadow-repos', hash(process.platform === 'win32' ? cwd.toLowerCase() : cwd));
    await serialized(gitDir, async () => {
      try { await access(join(gitDir, 'HEAD')); } catch (err) {
        if (!missing(err)) throw err;
        await mkdir(gitDir, { recursive: true });
        await run('git', ['-c', 'init.defaultBranch=main', 'init', '--bare', gitDir], cwd);
      }
      await writeFile(join(gitDir, 'info', 'exclude'), '.git\nnode_modules/\n__pycache__/\n.venv/\n.next/\nout/\nbuild/\ndist/\ntarget/\n');
    });
    return { cwd, mode: 'shadow', gitDir, prefix: '' };
  }

  // Enumerate with the real index (including force-added ignored files), but construct
  // a *workspace-relative* tree in a disposable index, even for repo subdirectories.
  private async capture(w: Workspace) {
    return scratch(async dir => {
      const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'];
      const listed = w.mode === 'git' ? await run('git', args, w.cwd) : await git(w, args);
      const names: string[] = [];
      for (const name of new Set(splitPaths(listed))) {
        try {
          const st = await lstat(join(w.cwd, name));
          if (!(st.isFile() || st.isSymbolicLink())) continue;
          if (w.mode === 'shadow' && st.isFile() && await largeBinary(join(w.cwd, name), st.size)) continue;
          names.push(name);
        } catch (err) { if (!missing(err) && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err; }
      }
      const index = join(dir, 'index');
      if (names.length) {
        const paths = join(dir, 'paths');
        await writeFile(paths, names.join('\0') + '\0');
        await git(w, ['--literal-pathspecs', 'add', '-f', `--pathspec-from-file=${paths}`, '--pathspec-file-nul'], index);
      }
      return { tree: (await git(w, ['write-tree'], index)).trim(), count: names.length };
    });
  }
  private empty(w: Workspace) { return scratch(async dir => (await git(w, ['write-tree'], join(dir, 'index'))).trim()); }
  private async headTree(w: Workspace) {
    if (!w.head) return this.empty(w);
    if (!w.prefix) return w.head;
    // Look up the directory itself; it need not contain any subdirectories.
    const root = (await run('git', ['rev-parse', '--show-toplevel'], w.cwd)).trim();
    const entry = await run('git', ['--literal-pathspecs', 'ls-tree', '-z', w.head, '--', w.prefix], root);
    return /^040000 tree ([a-f0-9]+)\t/.exec(entry)?.[1] ?? this.empty(w);
  }
  private async persist(opts: CreateOpts, w: Workspace) {
    const records = await this.listCheckpoints(opts.groupId);
    const prev = records.find(r => r.cwd === w.cwd && r.mode === w.mode);
    const snapshot = await this.capture(w);
    let parent = prev?.ref ?? w.head;
    if (!prev && w.head && w.prefix) parent = (await git(w, [...ident, 'commit-tree', await this.headTree(w), '-m', '项目文件夹的基线'])).trim();
    const commit = (await git(w, [...ident, 'commit-tree', snapshot.tree, ...(parent ? ['-p', parent] : []), '-m', opts.label || '检查点'])).trim();
    const id = randomUUID();
    const ref = `refs/agentcollab/checkpoints/${groupKey(opts.groupId).replace('~', 'key-')}/${id}`;
    await git(w, ['update-ref', ref, commit]);
    const record: CheckpointRecord = { id, ref, groupId: opts.groupId, cwd: w.cwd, mode: w.mode, label: opts.label, turnId: opts.turnId, createdAt: Date.now(), fileCount: snapshot.count };
    const file = this.metadata(opts.groupId);
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${id}.tmp`;
    try { await writeFile(temp, JSON.stringify([record, ...records]), 'utf8'); await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
    return record;
  }
  createCheckpoint(opts: CreateOpts): Promise<CheckpointRecord> {
    return serialized(this.metadata(opts.groupId), async () => this.persist(opts, await this.workspace(opts.cwd)));
  }
  private async diff(w: Workspace, from: string, to: string, baseLabel: string, maxFiles?: number): Promise<WorkspaceDiffResult> {
    const raw = await git(w, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-M', from, to, '--']);
    const all = parseUnifiedDiff(raw);
    const files = all.slice(0, maxFiles === undefined ? all.length : Math.max(0, maxFiles));
    return { mode: w.mode, cwd: w.cwd, baseLabel, files, totalAdditions: all.reduce((n, f) => n + f.additions, 0), totalDeletions: all.reduce((n, f) => n + f.deletions, 0), truncated: files.length < all.length };
  }
  async getWorkspaceDiff(opts: { groupId: string; cwd: string; baseCheckpointId?: string; maxFiles?: number }): Promise<WorkspaceDiffResult> {
    const w = await this.workspace(opts.cwd);
    const base = (await this.listCheckpoints(opts.groupId)).find(r => r.cwd === w.cwd && r.mode === w.mode && (!opts.baseCheckpointId || opts.baseCheckpointId === r.id));
    if (!base && opts.baseCheckpointId) throw new Error('这个项目文件夹里没有这个检查点');
    if (!base && w.mode === 'shadow') return { mode: w.mode, cwd: w.cwd, baseLabel: '还没有检查点', files: [], totalAdditions: 0, totalDeletions: 0 };
    return this.diff(w, base?.ref ?? await this.headTree(w), (await this.capture(w)).tree, base?.label ?? (w.head ? '最近一次提交' : '空白（还没有提交）'), opts.maxFiles);
  }
  private async lookup(groupId: string, id: string) {
    const r = (await this.listCheckpoints(groupId)).find(item => item.id === id);
    if (!r) throw new Error('找不到这个检查点');
    const w = await this.workspace(r.cwd);
    if (r.mode !== w.mode) throw new Error('项目文件夹的仓库变了（比如新建或删除了 .git），这个检查点用不了了');
    return { r, w };
  }
  async getCheckpointDiff(groupId: string, checkpointId: string, opts?: { toWorkingTree?: boolean }): Promise<WorkspaceDiffResult> {
    const { r, w } = await this.lookup(groupId, checkpointId);
    if (opts?.toWorkingTree) return this.diff(w, r.ref, (await this.capture(w)).tree, r.label);
    const parent = (await git(w, ['rev-list', '--parents', '-1', r.ref])).trim().split(' ')[1];
    return this.diff(w, parent ?? await this.empty(w), r.ref, parent ? '上一个检查点' : '空白（还没有提交）');
  }
  revertToCheckpoint(groupId: string, checkpointId: string): Promise<{ ok: boolean; restoredRef: string; backupCheckpointId: string }> {
    return serialized(this.metadata(groupId), async () => {
      const { r, w } = await this.lookup(groupId, checkpointId);
      const backup = await this.persist({ groupId, cwd: w.cwd, label: `回退前的自动备份：${r.label}` }, w);
      await checkRestoreCollisions(w, backup.ref, r.ref);
      await scratch(async dir => {
        const index = join(dir, 'index');
        await git(w, ['read-tree', backup.ref], index);
        await git(w, ['update-index', '--refresh'], index);
        // Two-tree merge refuses to clobber unrelated untracked files or concurrent edits.
        // Unlike reset --hard / clean, it touches neither HEAD nor the user's staged index.
        await git(w, ['read-tree', '-u', '-m', backup.ref, r.ref], index);
      });
      return { ok: true, restoredRef: r.ref, backupCheckpointId: backup.id };
    });
  }
  /** 一键提交：用你在这个仓库里配置的身份和签名设置（缺身份时才补 AgentCollab 的，免得提交失败） */
  async commitChanges(cwd: string, message: string): Promise<GitDeliveryResult> {
    const action = 'commit' as const;
    try {
      if (!(await inspectRepo(cwd)).isGit) return { ok: false, action, message: '这个文件夹不是 git 仓库' };
      if (!message.trim()) return { ok: false, action, message: '请填写提交说明' };
      if (!(await run('git', ['status', '--porcelain'], cwd)).trim()) return { ok: false, action, message: '没有要提交的改动' };
      await run('git', ['add', '-A'], cwd);
      await run('git', [...(await userIdentArgs(cwd)), 'commit', '-m', message], cwd);
      return { ok: true, action, message: '已提交', commitHash: (await run('git', ['rev-parse', 'HEAD'], cwd)).trim() };
    } catch (err) { return { ok: false, action, message: `提交失败：${failure(err)}` }; }
  }

  /**
   * 一键 PR：当前分支推到远端（还没有上游就建一个），再用 gh 开 PR。
   * 在默认分支上不开（PR 要从别的分支发起）
   */
  async createPullRequest(cwd: string, opts: { title: string; body?: string; draft?: boolean }): Promise<GitDeliveryResult> {
    const action = 'pr' as const;
    const fail = (message: string): GitDeliveryResult => ({ ok: false, action, message });
    try {
      if (!(await inspectRepo(cwd)).isGit) return fail('这个文件夹不是 git 仓库');
      if (!opts.title?.trim()) return fail('请填写 PR 标题');
      try { await run('gh', ['--version'], cwd); } catch { return fail('没找到 GitHub CLI（gh）：装好并运行 gh auth login 登录后再试'); }
      let defaultBranch = '';
      try { defaultBranch = (await run('gh', ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], cwd)).trim(); }
      catch (err) { return fail(`这个仓库没有能访问的 GitHub 远端：检查 git remote 和 gh 的登录状态（${failure(err)}）`); }
      const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
      if (!branch || branch === 'HEAD') return fail('现在不在任何分支上（detached HEAD）：先切到一个分支再开 PR');
      if (defaultBranch && branch === defaultBranch) {
        return fail(`现在在默认分支「${branch}」上，PR 要从别的分支发起：先新建一个分支（比如 git switch -c 新分支名）并提交，再开 PR`);
      }
      if ((await run('git', ['status', '--porcelain'], cwd)).trim()) return fail('还有没提交的改动：先「一键提交」，再开 PR');
      // 推到远端：有上游就推到上游，没有就推到 origin（没有 origin 用第一个远端）并设为上游
      const remotes = (await run('git', ['remote'], cwd)).split(/\s+/).filter(Boolean);
      if (!remotes.length) return fail('这个仓库还没有远端（git remote），没法开 PR');
      const upRemote = (await run('git', ['config', '--get', `branch.${branch}.remote`], cwd).catch(() => '')).trim();
      const upMerge = (await run('git', ['config', '--get', `branch.${branch}.merge`], cwd).catch(() => '')).trim();
      try {
        if (upRemote && upRemote !== '.' && upMerge) await run('git', ['push', upRemote, `HEAD:${upMerge}`], cwd);
        else await run('git', ['push', '-u', remotes.includes('origin') ? 'origin' : remotes[0], 'HEAD'], cwd);
      } catch (err) { return fail(`推送分支「${branch}」失败：${failure(err)}`); }
      try {
        const output = await run('gh', ['pr', 'create', '--title', opts.title, '--body', opts.body ?? '', ...(opts.draft ? ['--draft'] : [])], cwd);
        return { ok: true, action, message: opts.draft ? '已开草稿 PR' : '已开 PR', url: output.trim().split(/\s+/).at(-1) };
      } catch (err) {
        const text = failure(err);
        // 这个分支已经有 PR：新的提交已经推上去了，PR 自动更新
        const existing = /already exists[\s\S]*?(https:\/\/\S+)/i.exec(text)?.[1];
        if (existing) return { ok: true, action, message: '这个分支已经有 PR 了，刚推上去的提交会出现在里面', url: existing };
        if (/No commits between/i.test(text)) return fail(`分支「${branch}」和「${defaultBranch || '默认分支'}」之间没有新的提交，没什么可以开 PR 的`);
        return fail(`开 PR 失败：${text}`);
      }
    } catch (err) { return fail(`开 PR 失败：${failure(err)}`); }
  }
}
