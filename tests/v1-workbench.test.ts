import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointManager, parseUnifiedDiff } from '../src/core/diff';
import { buildSummaryHandoff, exportGroupReport } from '../src/core/export';
import { formatAttachmentHint, listWorkspaceFiles, loadSlashPrompts, saveAttachment } from '../src/core/workspace/files';
import type { GroupConfig, GroupEvent, GroupEventBody } from '../src/shared/types';

const tempDirs: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'collab-v1-')); tempDirs.push(root);
  const cwd = join(root, 'research space'), data = join(root, 'data');
  await mkdir(cwd); return { cwd, data, root, manager: new CheckpointManager(data) };
}
afterEach(async () => { await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 }))); });
async function put(dir: string, path: string, text: string) {
  const target = join(dir, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, text);
}
const get = (dir: string, path: string) => readFile(join(dir, path), 'utf8');
const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout.trim();
const normalized = (s: string) => s.replace(/\r\n/g, '\n');

describe('unified diff', () => {
  it('decodes Git paths, file modes, binary changes and both line number spaces', () => {
    const files = parseUnifiedDiff(`diff --git a/paper.md b/paper.md
--- a/paper.md
+++ b/paper.md
@@ -2,2 +2,2 @@ title
 context
-old
+new
@@ -20 +20,2 @@
 last
+++literally starts with pluses
\\ No newline at end of file
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
diff --git a/x b/x
deleted file mode 100644
--- a/x
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
diff --git "a/old name" "b/\\346\\226\\207.tex"
similarity index 100%
rename from old name
rename to "\\346\\226\\207.tex"`);
    expect(files.map(f => [f.path, f.status, f.additions, f.deletions])).toEqual([['paper.md', 'modified', 2, 1], ['new.txt', 'added', 1, 0], ['x', 'deleted', 0, 1], ['logo.png', 'modified', 0, 0], ['文.tex', 'renamed', 0, 0]]);
    expect(files[0].hunks[0].lines).toEqual([{ type: 'context', oldLine: 2, newLine: 2, text: 'context' }, { type: 'del', oldLine: 3, text: 'old' }, { type: 'add', newLine: 3, text: 'new' }]);
    expect(files[0].hunks[1]).toMatchObject({ oldStart: 20, oldLines: 1, newLines: 2, lines: [{ type: 'context' }, { type: 'add', newLine: 21, text: '++literally starts with pluses' }] });
    expect(files[3].binary).toBe(true); expect(files[4].isDoc).toBe(true);
  });
});

describe('checkpoints', () => {
  it('snapshots the working copy independently of HEAD and the real staged index, and can undo revert', async () => {
    const { manager, data, cwd } = await fixture(); const groupId = 'git-group';
    await git(cwd, 'init'); await git(cwd, 'config', 'core.autocrlf', 'false');
    await put(cwd, 'tracked.md', 'initial\n'); await put(cwd, '.gitignore', '*.log\n');
    expect((await manager.commitChanges(cwd, 'First commit')).ok).toBe(true);
    expect((await manager.commitChanges(cwd, 'Nothing')).ok).toBe(false);
    const head = await git(cwd, 'rev-parse', 'HEAD');
    await put(cwd, 'tracked.md', 'staged\n'); await git(cwd, 'add', 'tracked.md');
    await put(cwd, 'tracked.md', 'work in progress\n'); await put(cwd, 'untracked.txt', 'not yet added\n');
    const check = await manager.createCheckpoint({ groupId, cwd, label: 'Before edits', turnId: 'turn1' });
    expect(check.mode).toBe('git'); expect(check.fileCount).toBe(3); expect((await new CheckpointManager(data).listCheckpoints(groupId))[0]).toEqual(check);
    expect(await git(cwd, 'show', ':tracked.md')).toBe('staged'); expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(head);
    const historical = await manager.getCheckpointDiff(groupId, check.id);
    expect(historical.files.map(f => f.path)).toEqual(['tracked.md', 'untracked.txt']);
    await put(cwd, 'tracked.md', 'changed\n'); await rm(join(cwd, 'untracked.txt')); await put(cwd, 'extra.ts', 'export {};\n'); await put(cwd, 'keep.log', 'ignored\n');
    const diff = await manager.getWorkspaceDiff({ cwd, groupId });
    expect(diff.files.find(f => f.path === 'tracked.md')?.hunks[0].lines).toEqual([{ type: 'del', oldLine: 1, text: 'work in progress' }, { type: 'add', newLine: 1, text: 'changed' }]);
    expect(diff.files.map(f => f.status)).toEqual(['added', 'modified', 'deleted']);
    expect((await manager.getCheckpointDiff(groupId, check.id, { toWorkingTree: true })).files).toEqual(diff.files);
    expect(await manager.getWorkspaceDiff({ cwd, groupId, baseCheckpointId: check.id, maxFiles: 1 })).toMatchObject({ truncated: true, totalAdditions: 2, totalDeletions: 2 });
    const result = await manager.revertToCheckpoint(groupId, check.id);
    expect(result.restoredRef).toBe(check.ref); expect(await get(cwd, 'tracked.md')).toBe('work in progress\n'); expect(await get(cwd, 'untracked.txt')).toBe('not yet added\n'); expect(existsSync(join(cwd, 'extra.ts'))).toBe(false);
    expect(await get(cwd, 'keep.log')).toBe('ignored\n'); expect(await git(cwd, 'show', ':tracked.md')).toBe('staged'); expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect((await manager.listCheckpoints(groupId)).map(c => c.id)).toEqual([result.backupCheckpointId, check.id]);
    await manager.revertToCheckpoint(groupId, result.backupCheckpointId);
    expect(await get(cwd, 'tracked.md')).toBe('changed\n'); expect(await get(cwd, 'extra.ts')).toBe('export {};\n');
  }, 60_000);
  it('uses only an external shadow repo for research files and skips bulky/ignored files', async () => {
    const { cwd, data, manager } = await fixture(); const groupId = 'thesis';
    for (const [path, text] of [['论文.md', 'draft\n'], ['paper.tex', 'section\n'], ['ref.bib', 'citation\n'], ['node_modules/pkg/a', 'ignore me']]) await put(cwd, path, text);
    const large = await open(join(cwd, 'large.bin'), 'w'); try { await large.truncate(20 * 1024 * 1024 + 1); } finally { await large.close(); }
    expect(await manager.getWorkspaceDiff({ cwd, groupId })).toMatchObject({ mode: 'shadow', files: [] });
    const base = await manager.createCheckpoint({ cwd, groupId, label: 'draft' });
    expect(base.fileCount).toBe(3); expect((await readdir(join(data, 'shadow-repos')))[0]).toMatch(/^[0-9a-f]{16}$/);
    expect((await manager.getCheckpointDiff(groupId, base.id)).files.every(f => f.status === 'added')).toBe(true);
    await put(cwd, '论文.md', 'revised\n'); await rm(join(cwd, 'paper.tex')); await put(cwd, 'notes.org', 'todo\n');
    expect((await manager.getWorkspaceDiff({ cwd, groupId })).files.map(f => [f.path, f.status, f.isDoc])).toEqual([['notes.org', 'added', true], ['paper.tex', 'deleted', true], ['论文.md', 'modified', true]]);
    await manager.revertToCheckpoint(groupId, base.id); expect(normalized(await get(cwd, '论文.md'))).toBe('draft\n'); expect(normalized(await get(cwd, 'paper.tex'))).toBe('section\n');
    expect(existsSync(join(cwd, '.git'))).toBe(false); expect(existsSync(join(cwd, 'notes.org'))).toBe(false); expect(existsSync(join(cwd, 'large.bin'))).toBe(true);
    expect(await manager.commitChanges(cwd, 'nope')).toMatchObject({ ok: false, action: 'commit' }); expect(await manager.createPullRequest(cwd, { title: 'nope' })).toMatchObject({ ok: false, action: 'pr' });
  }, 60_000);
  it('refuses to overwrite an excluded file that the safety backup cannot restore', async () => {
    const { cwd, manager } = await fixture(); await put(cwd, 'notes.txt', 'tracked in checkpoint\n');
    const check = await manager.createCheckpoint({ groupId: 'guard', cwd, label: 'original' });
    await put(cwd, '.gitignore', 'notes.txt\n'); await put(cwd, 'notes.txt', 'private untracked content\n');
    await expect(manager.revertToCheckpoint('guard', check.id)).rejects.toThrow();
    expect(await get(cwd, 'notes.txt')).toBe('private untracked content\n');
    expect((await manager.listCheckpoints('guard')).length).toBe(2);
  }, 60_000);
  it('scopes snapshots in a repo subdirectory to the selected workspace', async () => {
    const { cwd, manager } = await fixture(); await git(cwd, 'init');
    await put(cwd, 'sub/base.txt', 'baseline\n'); await put(cwd, 'outside.txt', 'unrelated\n');
    await manager.commitChanges(cwd, 'initial'); const sub = join(cwd, 'sub');
    await put(sub, 'base.txt', 'snapshot\n'); const base = await manager.createCheckpoint({ groupId: 'sub', cwd: sub, label: 'before' });
    expect(base.fileCount).toBe(1); expect((await manager.getCheckpointDiff('sub', base.id)).files.map(f => f.path)).toEqual(['base.txt']);
    await put(cwd, 'outside.txt', 'leave alone!\n'); await put(sub, 'base.txt', 'changed\n');
    await manager.revertToCheckpoint('sub', base.id); expect(normalized(await get(sub, 'base.txt'))).toBe('snapshot\n'); expect(await get(cwd, 'outside.txt')).toBe('leave alone!\n');
  }, 60_000);
});

describe('rich workspace input', () => {
  it('scores filenames before directory matches, supports fuzzy matches, and skips generated trees', async () => {
    const { cwd } = await fixture(); for (const path of ['src/paper.tex', 'paper/other.ts', 'lib/sample.PDF', '.git/hidden.md', 'node_modules/x/sample.pdf', 'build/report.csv']) await put(cwd, path, 'data');
    expect((await listWorkspaceFiles(cwd, 'PAPER', 1))[0]).toMatchObject({ path: 'src/paper.tex', isDoc: true, size: 4 });
    expect((await listWorkspaceFiles(cwd, 'smpd'))[0]).toMatchObject({ path: 'lib/sample.PDF', ext: '.pdf', isDoc: true });
    expect((await listWorkspaceFiles(cwd)).map(f => f.path)).toEqual(['lib/sample.PDF', 'paper/other.ts', 'src/paper.tex']);
  });
  it('loads both template roots and built-in coding and research prompts', async () => {
    const { cwd } = await fixture(); await put(cwd, '.agentcollab/prompts/cite.md', '---\r\ntitle: "Verify sources"\r\ndescription: Check citations\r\ncategory: research\r\n---\r\nCheck each claim.'); await put(cwd, '.claude/commands/lint.md', 'Run lint.');
    const list = await loadSlashPrompts(cwd); expect(list).toContainEqual(expect.objectContaining({ source: 'project', name: 'cite', title: 'Verify sources', category: 'research', description: 'Check citations', body: 'Check each claim.' }));
    expect(list).toContainEqual(expect.objectContaining({ source: 'claude', category: 'custom', body: 'Run lint.' }));
    expect(new Set(list.filter(x => x.source === 'builtin').map(x => x.category))).toEqual(new Set(['coding', 'research']));
  });
  it('stores base64 attachments within their group and rejects oversized or malformed data', async () => {
    const { data } = await fixture(); const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrGQAAAAASUVORK5CYII=';
    const upload = { name: '../../test[1].png', dataBase64: `data:image/png;base64,${base64}`, mime: 'image/png' };
    const a = await saveAttachment(data, '../escape', upload);
    expect(relative(join(data, 'attachments'), a.path)).not.toMatch(/^\.\./); expect(a.name).toBe('test[1].png'); expect(a.isImage).toBe(true); expect(await readFile(a.path)).toEqual(Buffer.from(base64, 'base64'));
    expect(formatAttachmentHint([a])).toContain('test\\[1\\].png'); expect(formatAttachmentHint([])).toBe('');
    await expect(saveAttachment(data, 'g', { ...upload, dataBase64: 'A'.repeat(20 * 1024 * 1024 + 4) })).rejects.toThrow('15 MB');
    await expect(saveAttachment(data, 'g', { ...upload, dataBase64: 'AA=A' })).rejects.toThrow('base64');
  });
});

const config: GroupConfig = { name: 'Thesis <script>', cwd: 'C:/work', style: 'auto', goal: 'Verify the references', members: [{ id: 'm1', label: 'Writer', agent: 'mock', permission: 'read' }], options: {} };
const blueprint = { version: 2, by: 'user' as const, markdown: 'Methods and milestones', updatedAt: 10 };
const history: GroupEventBody[] = [
  { type: 'group.message', text: 'Check section 3 <img src=x onerror=alert(1)>', msgId: 'm', mentions: [] },
  { type: 'group.task', taskId: 't', title: 'Review thesis', kind: 'task', state: 'start' },
  { type: 'plan', reason: 'initial', version: 1, complexity: 'simple', summary: 'Audit plan', steps: [] },
  { type: 'group.decision', taskId: 't', step: 1, action: 'assign', assignments: [{ pid: 'm1', instruction: 'Verify citations' }] },
  { type: 'turn.event', turnId: 'u', pid: 'm1', event: { type: 'tool', id: '1', name: 'Read', kind: 'read', title: '', status: 'running' } },
  { type: 'turn.event', turnId: 'u', pid: 'm1', event: { type: 'tool', id: '1', name: 'Read', kind: 'read', title: '', status: 'done', output: 'VERBOSE_TOOL_OUTPUT' } },
  { type: 'turn.event', turnId: 'u', pid: 'm1', event: { type: 'usage', usage: { inputTokens: 12 } } },
  { type: 'turn.end', turnId: 'u', pid: 'm1', text: 'References verified.', usage: { inputTokens: 12, outputTokens: 8, costUsd: 0.1 }, ok: true, durationMs: 100 },
  { type: 'acceptance', round: 1, passed: true, final: true, summary: 'Looks good', criteria: [], issues: [] },
  { type: 'ask', askId: 'q', question: 'Publish now?', options: [] },
];
const events: GroupEvent[] = history.map((e, i) => ({ ...e, seq: i + 1, ts: 100 + i })).reverse();
describe('report and handoff', () => {
  it('exports chronological Markdown and safely escaped, printable HTML', async () => {
    const { root } = await fixture(); const markdown = await exportGroupReport({ config, events, blueprint, format: 'markdown', outputDir: root });
    expect(await readFile(markdown.savedPath!, 'utf8')).toBe(markdown.content);
    for (const text of ['Methods and milestones', 'Writer', 'Review thesis', '负责人的安排 · 分派', 'Writer：Verify citations', 'Audit plan', 'References verified.', '验收 · 通过', '你的消息', 'Read × 1', 'Token 合计：20', '$0.1000']) expect(markdown.content).toContain(text);
    // 报告是中文的：不再出现英文的段落标题
    for (const text of ['Decision', 'Acceptance', 'Total tokens', 'Timeline', 'Group metadata']) expect(markdown.content).not.toContain(text);
    expect(markdown.filename).toMatch(/^战报-/);
    expect(markdown.content.indexOf('Check section 3')).toBeLessThan(markdown.content.indexOf('Review thesis')); expect(markdown.content).not.toContain('VERBOSE_TOOL_OUTPUT');
    const html = await exportGroupReport({ config, events, blueprint, format: 'html' }); expect(html.content).toContain('@media print'); expect(html.content).toContain('&lt;img'); expect(html.content).not.toMatch(/<img|<script>/); expect(html.content).toContain('<h1>'); expect(html.savedPath).toBeUndefined();
  });
  it('preserves each class of context without tool output or stream duplication, even with a long blueprint', () => {
    const opts = { config, events, blueprint: { ...blueprint, markdown: blueprint.markdown.repeat(1000) }, maxChars: 460 };
    const handoff = buildSummaryHandoff(opts); expect(handoff).toEqual(buildSummaryHandoff({ ...opts, events: [...events].reverse() }));
    expect(handoff.charCount).toBe(handoff.summary.length); expect(handoff.charCount).toBeLessThanOrEqual(460); expect(handoff.messageCount).toBe(1); expect(handoff.turnCount).toBe(1);
    for (const text of [config.goal!, 'Methods and milestones', 'Review thesis', 'Publish now?', 'Check section 3', 'References verified.', 'Verify citations']) expect(handoff.summary).toContain(text);
    expect(handoff.summary.startsWith('接着「Thesis <script>」之前的工作。')).toBe(true);
    expect(handoff.summary).toContain('成员的结论：');
    expect(handoff.summary).not.toContain('VERBOSE_TOOL_OUTPUT'); expect(buildSummaryHandoff({ ...opts, maxChars: 0 }).charCount).toBe(0);
  });
});
