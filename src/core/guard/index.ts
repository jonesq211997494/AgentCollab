// 安全护栏（项目组「治理与规则」里设置的），分三层落实：
// 1. 每一步开始前，给 agent 的限制：禁止的命令、不许碰的文件、不用「完全放开」的模式（各 driver 尽力落实）；
// 2. 附在提示词后面的一段说明（所有 agent 都能看到）；
// 3. 每一步做完后，看这一步改了哪些文件：越界的自动还原（被撤销的版本先备份），删文件、严格模式下的改动问你保留还是撤销。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, opendir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { PermissionLevel } from '../../shared/types';
import type { GuardrailCheckResult, GuardrailPolicy, WorkbenchGroupMeta } from '../../shared/workbench';
import type { AgentGuard } from '../agents/types';
import { checkGuardrail } from '../budget';
import { matchGlob } from '../rules';

/** 「仅文档」模式能改的文件 */
export const DOC_EXTS = ['.md', '.markdown', '.tex', '.bib', '.txt', '.rst', '.org', '.csv', '.json'];
/** AgentCollab 自己写的规划文档、目录规则：不算 agent 越界 */
const APP_DIR = '.agentcollab/';

const trimCmd = (c: string) => c.trim().replace(/\s+/g, ' ');

/** 这一步给 agent 的限制（只读的一步也给：不许碰的文件连读都不让读） */
export function agentGuard(policy: GuardrailPolicy, permission: PermissionLevel): AgentGuard {
  const deny = new Set(policy.requireConfirmCommands.map(trimCmd).filter(Boolean));
  if (policy.blockGitPush) deny.add('git push');
  const only =
    permission === 'read' || policy.mode === 'standard'
      ? undefined
      : policy.allowedCommands.map(trimCmd).filter((c) => c && ![...deny].some((d) => c === d || c.startsWith(`${d} `)));
  return { policy, denyCommands: [...deny], ...(only ? { onlyCommands: only } : {}), noBypass: permission !== 'read' };
}

const MODE_LINE: Record<GuardrailPolicy['mode'], string> = {
  standard: '',
  docs_only: `Only edit documentation files (${DOC_EXTS.join(', ')}). Every other file is read-only for you; changes to them are reverted automatically.`,
  code_and_test: 'You may edit code. Only the whitelisted commands below may be run; other commands are blocked.',
  strict_confirm: 'Strict mode: after each of your steps the user reviews every file you changed and may undo it. Only the whitelisted commands below may be run.',
};

/** 附在提示词后面的护栏说明（英文，和其他提示词一样；agent 照「语言」要求回复） */
export function guardPromptNote(policy: GuardrailPolicy | undefined, cwd: string, projectKind?: WorkbenchGroupMeta['projectKind']): string {
  const lines = policy ? policyLines(policy, cwd) : [];
  if (projectKind === 'research') lines.push('This is a research / academic writing project: keep the existing structure, terminology and citations consistent, and prefer editing the documents over adding tooling.');
  else if (projectKind === 'coding') lines.push('This is a software project: keep changes focused and runnable, and follow the existing code style.');
  if (!lines.length) return '';
  const head = policy ? '## Guardrails set by the user for this project (enforced)' : '## About this project';
  return `\n\n---\n${head}\n${lines.map((l) => `- ${l}`).join('\n')}`;
}

function policyLines(policy: GuardrailPolicy, cwd: string): string[] {
  const lines: string[] = [];
  if (MODE_LINE[policy.mode]) lines.push(MODE_LINE[policy.mode]);
  if (policy.blockOutsideCwd) lines.push(`Do not read or write anything outside the project folder: ${cwd}`);
  if (policy.denyGlobs.length) lines.push(`Never read, create, modify or delete files matching: ${policy.denyGlobs.join(', ')}. Changes to them are reverted automatically.`);
  if (policy.allowGlobs.length) lines.push(`Only files matching these patterns may be changed: ${policy.allowGlobs.join(', ')}. Changes to other files are reverted automatically.`);
  if (policy.blockDelete) lines.push('Do not delete files. If something should be removed, say so in your reply and let the user decide.');
  if (policy.blockGitPush) lines.push('Never run `git push` or otherwise publish to a remote.');
  const confirm = policy.requireConfirmCommands.map(trimCmd).filter(Boolean);
  if (confirm.length) lines.push(`These commands need the user's confirmation, which is not available during the task, so do not run them: ${confirm.join(', ')}. Mention in your reply if one is needed.`);
  if (policy.mode !== 'standard') {
    const only = policy.allowedCommands.map(trimCmd).filter(Boolean);
    lines.push(only.length ? `Commands you may run: ${only.join(', ')}.` : 'Do not run shell commands.');
  }
  return lines;
}

// ---------------- 每一步做完后检查改动 ----------------

export interface GuardChange {
  /** 相对项目文件夹的路径（/ 分隔） */
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  /** 越界（自动还原）、要你确认（问你保留还是撤销）；没事的不列出来 */
  verdict: 'revert' | 'confirm';
  reason: string;
}

export interface GuardOutcome {
  /** 自动还原了的 */
  reverted: GuardChange[];
  /** 要你确认的（还没处理） */
  confirm: GuardChange[];
  /** 被撤销的版本备份在哪 */
  backupDir?: string;
}

interface GitRun {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runGit(args: string[], o: { cwd: string; index?: string; input?: string }): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...(o.index ? { GIT_INDEX_FILE: o.index } : {}) };
    const child = spawn('git', args, { cwd: o.cwd, env, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code }));
    if (o.input !== undefined) child.stdin.end(o.input);
    else child.stdin.end();
  });
}

const splitZ = (s: string) => s.split('\0').filter(Boolean);
const hashOf = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const posix = (p: string) => p.split(sep).join('/');
/** 扫描「不许碰的文件」时跳过的大目录 */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.cache', 'dist', 'build', 'out', 'target', '.gradle', '.idea']);
const SECRET_MAX = 2 * 1024 * 1024;
const SCAN_LIMIT = 20_000;

/**
 * 一个项目文件夹的改动检查：记下基线（git 树，不碰你的暂存区和提交），每一步做完和基线比，
 * 越界的还原、要确认的交给调用方问你；被撤销的版本备份到 backupRoot 下。
 * 不是 git 仓库的文件夹用数据目录里的影子仓库（和检查点共用）
 */
export class FileGuard {
  private gitDir = '';
  private work = '';
  private shadow = false;
  private tmp = '';
  private index = '';
  private base = '';
  /** 被 .gitignore 忽略、但命中「不许碰」的文件（.env 这类）：路径 → 内容（不在就是 null） */
  private secrets = new Map<string, Buffer | null>();
  private ready?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  /** 等你确认的改动：撤销时还原到这一步之前的样子 */
  private pending?: { paths: string[]; before: string };
  /** 正在这个文件夹里做的步数（没人在做时，开始新的一步前重新记基线） */
  active = 0;

  constructor(
    private readonly cwd: string,
    private readonly policy: () => GuardrailPolicy | undefined,
    private readonly o: { shadowRoot: string; backupRoot: string },
  ) {}

  /** 一个一个来（同一个文件夹里几个人同时做完时）。check、resolve 放在同一个 serial 里调用 */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn);
    this.chain = next;
    return next;
  }

  private async setup(): Promise<void> {
    this.work = await realpath(this.cwd);
    const top = await runGit(['rev-parse', '--absolute-git-dir'], { cwd: this.work }).catch(() => undefined);
    if (top && top.code === 0 && top.stdout.trim()) {
      this.gitDir = top.stdout.trim();
    } else {
      this.shadow = true;
      this.gitDir = join(this.o.shadowRoot, createHash('sha256').update(process.platform === 'win32' ? this.work.toLowerCase() : this.work).digest('hex').slice(0, 16));
      const head = await lstat(join(this.gitDir, 'HEAD')).catch(() => undefined);
      if (!head) {
        await mkdir(this.gitDir, { recursive: true });
        const r = await runGit(['-c', 'init.defaultBranch=main', 'init', '--bare', this.gitDir], { cwd: this.work });
        if (r.code !== 0) throw new Error(`没能建影子仓库：${r.stderr.trim()}`);
      }
      await mkdir(join(this.gitDir, 'info'), { recursive: true });
      await writeFile(join(this.gitDir, 'info', 'exclude'), '.git\nnode_modules/\n__pycache__/\n.venv/\n.next/\nout/\nbuild/\ndist/\ntarget/\n');
    }
    this.tmp = await mkdtemp(join(tmpdir(), 'agentcollab-guard-'));
    this.index = join(this.tmp, 'index');
  }

  private git(args: string[], o: { index?: string; input?: string } = {}): Promise<GitRun> {
    return runGit(['--git-dir', this.gitDir, '--work-tree', this.work, ...args], { cwd: this.work, ...o });
  }

  private async ok(args: string[], o: { index?: string; input?: string } = {}): Promise<string> {
    const r = await this.git(args, o);
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout;
  }

  /** 现在的文件（遵循 .gitignore；git 仓库里按真实的索引列，包括强行加进去的） */
  private async listFiles(): Promise<string[]> {
    const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'];
    const r = this.shadow ? await this.git(args) : await runGit(args, { cwd: this.work });
    if (r.code !== 0) throw new Error(`列文件失败：${r.stderr.trim().slice(0, 300)}`);
    const names: string[] = [];
    for (const name of new Set(splitZ(r.stdout))) {
      const st = await lstat(join(this.work, name)).catch(() => undefined);
      if (st && (st.isFile() || st.isSymbolicLink())) names.push(name);
    }
    return names;
  }

  /** 拍一张快照（返回 git 树）。索引留着，下次只重新算变了的文件 */
  private async snapshot(): Promise<string> {
    const names = await this.listFiles();
    const listFile = join(this.tmp, 'paths');
    const had = await lstat(this.index).catch(() => undefined);
    if (had) {
      const keep = new Set(names);
      const gone = splitZ(await this.ok(['ls-files', '-z'], { index: this.index })).filter((n) => !keep.has(n));
      if (gone.length) {
        await writeFile(listFile, gone.join('\0') + '\0');
        await this.ok(['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', `--pathspec-from-file=${listFile}`, '--pathspec-file-nul'], { index: this.index });
      }
    }
    if (names.length) {
      await writeFile(listFile, names.join('\0') + '\0');
      await this.ok(['--literal-pathspecs', 'add', '-f', `--pathspec-from-file=${listFile}`, '--pathspec-file-nul'], { index: this.index });
    }
    return (await this.ok(['write-tree'], { index: this.index })).trim();
  }

  private ignoredSecret(rel: string, tracked: Set<string>): boolean {
    const p = this.policy();
    if (!p?.denyGlobs.length || tracked.has(rel)) return false;
    return p.denyGlobs.some((g) => matchGlob(g, rel) || (!/[\\/]/.test(g) && matchGlob(g, rel.split('/').pop() ?? rel)));
  }

  /** 命中「不许碰」、又不在快照里（被 .gitignore 忽略）的文件：逐个记下内容 */
  private async scanSecrets(tracked: Set<string>): Promise<Map<string, Buffer | null>> {
    const found = new Map<string, Buffer | null>();
    if (!this.policy()?.denyGlobs.length) return found;
    let seen = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 8 || seen > SCAN_LIMIT) return;
      let handle;
      try {
        handle = await opendir(dir);
      } catch {
        return;
      }
      for await (const ent of handle) {
        if (++seen > SCAN_LIMIT) break;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!SKIP_DIRS.has(ent.name)) await walk(full, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const rel = posix(relative(this.work, full));
        if (!this.ignoredSecret(rel, tracked)) continue;
        const st = await lstat(full).catch(() => undefined);
        if (!st || st.size > SECRET_MAX) continue;
        found.set(rel, await readFile(full).catch(() => null));
      }
    };
    await walk(this.work, 0);
    return found;
  }

  /** 记下基线（开始一步之前，没有别人正在这个文件夹里做事时） */
  begin(): Promise<void> {
    return this.serial(async () => {
      this.ready ??= this.setup();
      await this.ready;
      this.base = await this.snapshot();
      this.secrets = await this.scanSecrets(new Set(await this.listFiles()));
    });
  }

  /**
   * 一步做完：和基线比，越界的自动还原（先备份），返回还原了什么、哪些要你确认。
   * 之后基线更新为检查后的样子（要确认的那些等 resolve 处理完再算）
   */
  async check(label: string): Promise<GuardOutcome> {
    await this.ready;
    const policy = this.policy();
    if (!policy || !this.base) return { reverted: [], confirm: [] };
    const before = this.base;
    const after = await this.snapshot();
    const changes: { path: string; kind: GuardChange['kind'] }[] = [];
    if (after !== this.base) {
      const out = await this.ok(['diff-tree', '-r', '-z', '--no-renames', '--name-status', this.base, after]);
      const parts = splitZ(out);
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const st = parts[i];
        changes.push({ path: parts[i + 1], kind: st.startsWith('A') ? 'added' : st.startsWith('D') ? 'deleted' : 'modified' });
      }
    }
    const reverted: GuardChange[] = [];
    const confirm: GuardChange[] = [];
    for (const c of changes) {
      const v = verdict(policy, this.work, c.path, c.kind);
      if (v) (v.requireConfirm && v.rule !== 'deny_glob' ? confirm : reverted).push({ ...c, verdict: v.requireConfirm && v.rule !== 'deny_glob' ? 'confirm' : 'revert', reason: v.reason ?? '' });
    }
    // 被忽略的「不许碰」的文件：内容变了、新建了、删掉了，都还原
    const tracked = new Set(await this.listFiles());
    const nowSecrets = await this.scanSecrets(tracked);
    const secretChanges: GuardChange[] = [];
    for (const [path, old] of this.secrets) {
      const now = nowSecrets.get(path);
      if (now === undefined) secretChanges.push({ path, kind: 'deleted', verdict: 'revert', reason: '命中「不许碰」的文件' });
      else if (old && now && hashOf(old) !== hashOf(now)) secretChanges.push({ path, kind: 'modified', verdict: 'revert', reason: '命中「不许碰」的文件' });
    }
    for (const path of nowSecrets.keys()) if (!this.secrets.has(path)) secretChanges.push({ path, kind: 'added', verdict: 'revert', reason: '命中「不许碰」的文件' });

    let backupDir: string | undefined;
    if (reverted.length || secretChanges.length) {
      backupDir = await this.backup([...reverted, ...secretChanges].map((c) => c.path), label);
      if (reverted.length) await this.restore(reverted.map((c) => c.path), this.base);
      for (const c of secretChanges) {
        const full = join(this.work, c.path);
        const old = this.secrets.get(c.path);
        if (old) {
          await mkdir(dirname(full), { recursive: true });
          await writeFile(full, old);
        } else await unlink(full).catch(() => undefined);
      }
    }
    // 新的基线：自动还原之后的样子；要你确认的先算进去，你选了撤销再还原
    this.base = reverted.length ? await this.snapshot() : after;
    this.secrets = secretChanges.length ? await this.scanSecrets(new Set(await this.listFiles())) : nowSecrets;
    this.pending = confirm.length ? { paths: confirm.map((c) => c.path), before } : undefined;
    return { reverted: [...reverted, ...secretChanges], confirm, ...(backupDir ? { backupDir } : {}) };
  }

  /** 你对要确认的改动的选择：保留（算数），或者撤销（还原到这一步之前，被撤销的版本先备份）。返回备份目录 */
  async resolve(keep: boolean, label: string): Promise<string | undefined> {
    const p = this.pending;
    this.pending = undefined;
    if (!p || keep) return undefined;
    const backupDir = await this.backup(p.paths, label);
    await this.restore(p.paths, p.before);
    this.base = await this.snapshot();
    return backupDir;
  }

  /** 把这些文件现在的样子复制到备份目录（被撤销的版本不丢）。一个都没复制（都是删掉的）返回 undefined */
  private async backup(paths: string[], label: string): Promise<string | undefined> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = join(this.o.backupRoot, `${stamp}-${label.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40)}`);
    let copied = 0;
    for (const rel of paths) {
      const from = join(this.work, rel);
      const st = await lstat(from).catch(() => undefined);
      if (!st?.isFile()) continue;
      const to = join(dir, rel);
      await mkdir(dirname(to), { recursive: true });
      if (await copyFile(from, to).then(() => true, () => false)) copied++;
    }
    return copied ? dir : undefined;
  }

  /** 把这些路径还原成 tree 里的样子（tree 里没有的就删掉） */
  private async restore(paths: string[], tree: string): Promise<void> {
    if (!paths.length) return;
    const listFile = join(this.tmp, 'restore');
    await writeFile(listFile, paths.join('\0') + '\0');
    const inTree = new Set(splitZ(await this.ok(['ls-tree', '-r', '-z', '--name-only', tree])));
    const back = paths.filter((p) => inTree.has(p));
    const drop = paths.filter((p) => !inTree.has(p));
    if (back.length) {
      const idx = join(this.tmp, 'restore-index');
      await this.ok(['read-tree', tree], { index: idx });
      // checkout-index 只写这些文件，不碰 HEAD、你的暂存区和别的文件
      await this.ok(['checkout-index', '-f', '-z', '--stdin'], { index: idx, input: back.join('\0') + '\0' });
      await rm(idx, { force: true });
    }
    for (const rel of drop) {
      const full = join(this.work, rel);
      if (!within(this.work, full)) continue;
      await unlink(full).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    if (this.tmp) await rm(this.tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** 一处改动违反了什么（没违反返回 undefined）。AgentCollab 自己的 .agentcollab/ 不算 */
export function verdict(policy: GuardrailPolicy, cwd: string, path: string, kind: GuardChange['kind']): GuardrailCheckResult | undefined {
  const r = checkGuardrail(policy, { action: kind === 'deleted' ? 'delete' : 'write', targetPath: path, cwd });
  if (r.allowed) return undefined;
  if (path.startsWith(APP_DIR) && r.rule !== 'deny_glob') return undefined;
  return r;
}

/** 给你看的一行：改了哪些文件 */
export function changeLines(changes: GuardChange[], max = 12): string {
  const word = { added: '新建', modified: '修改', deleted: '删除' } as const;
  const lines = changes.slice(0, max).map((c) => `- ${word[c.kind]} \`${c.path}\`${c.reason ? `（${c.reason.replace(/[。.]$/, '')}）` : ''}`);
  if (changes.length > max) lines.push(`- ……还有 ${changes.length - max} 个`);
  return lines.join('\n');
}
