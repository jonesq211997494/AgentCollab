import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseRuleMarkdown, matchGlob, loadWorkspaceRules, saveWorkspaceRule, deleteWorkspaceRule, formatRulesForPrompt } from '../src/core/rules';
import { normalizeBudgetPolicy, evaluateBudget, normalizeGuardrailPolicy, checkGuardrail, WorkbenchPolicyStore } from '../src/core/budget';
import { extractArtifactsFromText, extractArtifactsFromEvents, saveArtifactToFile } from '../src/core/artifacts';
import { detectCageStatus } from '../src/core/cage/status';
import { buildAcpPromptBlocks, pickMode } from '../src/core/agents/acp';
import { AppService } from '../src/core/service';
import type { GroupEvent, CustomAgentDef } from '../src/shared/types';
import type { GuardrailCheckInput, GuardrailPolicy } from '../src/shared/workbench';

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(path.join(os.tmpdir(), 'agentcollab-v2-')); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(cwd, { recursive: true, force: true }); });

const rule = { name: '文档规范', description: 'A: "quote"\n# more', globs: ['**/*.{md,tex}', 'paper/?'], alwaysApply: false, body: '# 正文\n请校对。' };
describe('workspace rules', () => {
  it('parses delimited metadata without treating body lines as metadata', () => {
    const meta = { path: '.cursor/rules/work.mdc', source: 'cursor' as const };
    const parsed = parseRuleMarkdown('---\r\ndescription: "Style: docs"\r\nglobs: "src/**/*.{ts,tsx}, **/*.md"\r\nalwaysApply: true\r\n---\r\n body\n---\nmore', meta);
    expect(parsed).toMatchObject({ name: 'work', description: 'Style: docs', globs: ['src/**/*.{ts,tsx}', '**/*.md'], alwaysApply: true, body: 'body\n---\nmore' });
    expect(parseRuleMarkdown('---\nno closing delimiter', meta)).toMatchObject({ globs: [], alwaysApply: false, body: '---\nno closing delimiter' });
    expect(parseRuleMarkdown('No header', meta).body).toBe('No header');
  });
  it.each([
    ['a/*', 'a/b', true], ['a/*', 'a/b/c', false], ['**/*.md', 'paper.md', true], ['**/*.md', 'a/b/paper.md', true],
    ['src\\**\\?.{ts,js}', 'src/lib/a.js', true], ['src/**/?.{ts,js}', 'src/aa.ts', false], ['a+b.ts', 'aab.ts', false],
    ['a/**', 'a/b/c', true], ['*.txt', 'x/notes.txt', false],
  ] as const)('matches %s against %s', (pattern, p, expected) => { expect(matchGlob(pattern, p)).toBe(expected); });
  it('round-trips quoted metadata, applies globs to active paths, formats only matches, deletes local rules', async () => {
    expect(await loadWorkspaceRules(cwd)).toEqual([]);
    const saved = await saveWorkspaceRule(cwd, rule);
    expect(saved).toMatchObject(rule);
    const dir = path.join(cwd, '.cursor', 'rules'); await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'all.mdc'), '---\nalwaysApply: true\n---\nRead me');
    await writeFile(path.join(dir, 'unused.md'), '---\nglobs:\n  - "src/*.js"\n---\nUnmatched advice');
    await writeFile(path.join(dir, 'skip.txt'), 'skip');
    expect((await loadWorkspaceRules(cwd)).map(r => r.matched)).toEqual([false, true, false]);
    const rules = await loadWorkspaceRules(cwd, [path.join(cwd, 'paper', 'main.tex')]);
    expect(rules.map(r => [r.source, r.matched])).toEqual([['agentcollab', true], ['cursor', true], ['cursor', false]]);
    const prompt = formatRulesForPrompt(rules);
    expect(prompt).toContain(rule.body); expect(prompt).toContain('Read me'); expect(prompt).not.toContain('Unmatched advice');
    expect(formatRulesForPrompt(rules, 10)).toHaveLength(10); expect(formatRulesForPrompt([])).toBe('');
    await deleteWorkspaceRule(cwd, saved.name); expect(await loadWorkspaceRules(cwd)).toHaveLength(2);
  });
  it.each(['../other', '..\\other', 'C:other', 'CON', '.', '/'])('rejects unsafe rule name %s', async name => {
    await expect(saveWorkspaceRule(cwd, { ...rule, name })).rejects.toThrow();
    await expect(deleteWorkspaceRule(cwd, name)).rejects.toThrow();
  });
  it('never writes through an existing redirected workspace directory', async () => {
    const other = path.join(cwd, 'other'); await mkdir(other);
    await symlink(other, path.join(cwd, '.agentcollab'), 'junction');
    await expect(saveWorkspaceRule(cwd, rule)).rejects.toThrow();
  });
});
describe('budget and permissions', () => {
  const budget = normalizeBudgetPolicy({ enabled: true, maxCostUsd: 10, maxTokens: 100 });
  it.each([[0, 0, 'ok'], [7.9, 79, 'ok'], [8, 1, 'warn'], [0, 80, 'warn'], [10, 0, 'exceeded'], [0, 101, 'exceeded']] as const)('cost %d, tokens %d: %s', (costUsd, tokens, state) => {
    const status = evaluateBudget(budget, { costUsd, tokens });
    expect(status).toMatchObject({ costRatio: costUsd / 10, tokenRatio: tokens / 100, state });
    if (state !== 'ok') expect(status.message).toMatch(/[一-鿿]/);
  });
  it('handles disabled policy, unset limits, and malformed numbers', () => {
    expect(evaluateBudget({ ...budget, enabled: false }, { costUsd: 20, tokens: 200 }).state).toBe('ok');
    expect(evaluateBudget({ ...budget, maxCostUsd: 0, maxTokens: undefined }, { costUsd: 20, tokens: 200 })).toMatchObject({ state: 'ok', costRatio: 0, tokenRatio: 0 });
    expect(normalizeBudgetPolicy({ warnRatio: NaN })).toEqual(normalizeBudgetPolicy(null));
    const copy = normalizeGuardrailPolicy(null); copy.denyGlobs.length = 0; expect(normalizeGuardrailPolicy().denyGlobs).toContain('.env*');
  });
  function check(input: Omit<GuardrailCheckInput, 'cwd'>, policy: Partial<GuardrailPolicy> = {}) {
    return checkGuardrail(normalizeGuardrailPolicy(policy), { ...input, cwd });
  }
  it('prioritizes containment and deny rules even in confirmation modes', () => {
    expect(check({ action: 'delete', targetPath: '../sibling/a.md' }, { mode: 'strict_confirm' })).toMatchObject({ allowed: false, rule: 'outside_cwd', requireConfirm: false });
    for (const p of ['.env', 'sub/.env.local', 'a.pem', 'a/b/c.pem']) expect(check({ action: 'write', targetPath: p })).toMatchObject({ allowed: false, requireConfirm: false, rule: 'deny_glob' });
    expect(check({ action: 'write', targetPath: '..notes.md' }).allowed).toBe(true);
    expect(check({ action: 'write', targetPath: 'a.md' }, { allowGlobs: ['lib/**'] }).allowed).toBe(false);
  });
  it('enforces document extensions and delete and strict confirmations', () => {
    for (const p of ['paper.tex', 'README.md', 'FOO.BIB']) expect(check({ action: 'write', targetPath: p }, { mode: 'docs_only' }).allowed).toBe(true);
    expect(check({ action: 'write', targetPath: 'foo.ts' }, { mode: 'docs_only' })).toMatchObject({ allowed: false, rule: 'docs_only' });
    expect(check({ action: 'delete', targetPath: 'foo.txt' }, { blockDelete: true })).toMatchObject({ allowed: false, rule: 'block_delete', requireConfirm: true });
    for (const action of ['write', 'delete', 'shell'] as const) expect(check({ action, targetPath: 'a.md', command: 'npm test' }, { mode: 'strict_confirm' })).toMatchObject({ allowed: false, rule: 'strict_confirm', requireConfirm: true });
    expect(check({ action: 'read', targetPath: 'index.ts' }, { mode: 'strict_confirm' }).allowed).toBe(true);
  });
  it('gates shell commands by mode without approving compound commands or lookalike prefixes', () => {
    const shell = (command: string) => check({ action: 'shell', command }, { mode: 'code_and_test' });
    expect(shell('npm test')).toEqual({ allowed: true, requireConfirm: false });
    expect(shell('npm run build --silent').allowed).toBe(true);
    expect(check({ action: 'write', targetPath: 'src/index.ts' }, { mode: 'code_and_test' }).allowed).toBe(true);
    for (const cmd of ['node tool.js', 'npm tester', 'npm test && node tool.js']) expect(shell(cmd)).toMatchObject({ allowed: false, requireConfirm: true });
    expect(shell('git   push origin')).toMatchObject({ allowed: false, requireConfirm: false, rule: 'block_git_push' });
    expect(shell('CuRL example.com')).toMatchObject({ allowed: false, requireConfirm: true, rule: 'confirm_command' });
  });
  it('persists nested group patches without losing other groups or producing shared mutable settings', async () => {
    const store = new WorkbenchPolicyStore(cwd);
    store.set('a', { projectKind: 'research', guardrail: { mode: 'docs_only' }, budget, useWorktree: true, worktreeBranch: 'draft', setupScript: 'setup.sh' });
    store.set('a', { budget: { enabled: false } }); store.set('b', { projectKind: 'coding' });
    const reopened = new WorkbenchPolicyStore(cwd);
    expect(reopened.get('a')).toMatchObject({ budget: { ...budget, enabled: false }, guardrail: { mode: 'docs_only' }, projectKind: 'research', useWorktree: true, worktreeBranch: 'draft', setupScript: 'setup.sh' });
    expect(Object.keys(reopened.list())).toEqual(['a', 'b']);
    reopened.delete('a'); expect(JSON.parse(await readFile(path.join(cwd, 'workbench-meta.json'), 'utf8'))).toEqual({ b: { projectKind: 'coding' } });
  });
});

const fence = (lang: string, content: string) => '```' + lang + '\n' + content + '\n```';
const equation = '\\sum_{i=0}^{n} x_i^2 + y_i^2';
const table = '| Label | Score |\n| :--- | ---: |\n| A | 10 |\n| B | 20 |';
describe('artifacts and preview hints', () => {
  it('extracts in document order, derives titles and stable IDs, and honors equation and row minimums', () => {
    const text = [fence('mermaid', 'graph LR; A-->B'), '# View', fence('HTML', '<p>hey</p>'), fence('svg', '<svg/>'),
      '## Formula', fence('math', 'x^2'), '$$\n' + equation + '\n$$', '$$x$$', '## Data', table, '', table.split('\n').slice(0, 3).join('\n')].join('\n');
    const meta = { turnId: 'one', author: 'A', createdAt: 123 };
    const result = extractArtifactsFromText(text, meta);
    expect(result.map(a => a.kind)).toEqual(['mermaid', 'html', 'svg', 'latex', 'latex', 'table']);
    expect(result.map(a => a.title)).toEqual(['Mermaid 流程图', 'View', 'View', 'Formula', 'Formula', 'Data']);
    expect(result[4]).toMatchObject({ ...meta, content: equation }); expect(result[5].content).toBe(table);
    expect(extractArtifactsFromText(text, meta)).toEqual(result);
    expect(new Set(result.map(a => a.id)).size).toBe(6);
    expect(extractArtifactsFromText(fence('txt', '$$' + equation + '$$\n' + table))).toEqual([]);
  });
  const chunk = (seq: number, turnId: string, text: string): GroupEvent => ({ type: 'turn.event', seq, ts: seq, pid: 'writer', turnId, event: { type: 'text', delta: true, text } });
  it('reassembles interleaved turns, ignores reasoning and replaces partial text with the final snapshot', () => {
    const events: GroupEvent[] = [chunk(1, 'a', '```mer'), chunk(2, 'b', 'old text'), chunk(3, 'a', 'maid\ngraph TD\n```\nhttp://local'),
      chunk(4, 'a', 'host:5173 and http://127.0.0.1:3000/docs.'),
      { type: 'turn.event', seq: 5, ts: 5, pid: 'writer', turnId: 'a', event: { type: 'reasoning', text: 'http://localhost:7777' } },
      { type: 'turn.end', seq: 6, ts: 6, pid: 'writer', turnId: 'b', text: fence('htm', '<p/>') + '\nhttp://localhost:5173/ http://localhost:80@external.test', ok: true, durationMs: 2 }];
    const { artifacts, previewUrls } = extractArtifactsFromEvents(events);
    expect(artifacts.map(a => [a.kind, a.turnId, a.author])).toEqual([['mermaid', 'a', 'writer'], ['html', 'b', 'writer']]);
    expect(previewUrls.map(h => h.url)).toEqual(['http://localhost:5173', 'http://127.0.0.1:3000/docs']);
    expect(previewUrls[0]).toMatchObject({ turnId: 'a' });
  });
  it('accepts flattened text imports', () => {
    const flat = ['```tex\n', 'a=b\n```'].map((text, seq) => ({ type: 'turn.text', text, delta: true, turnId: 'x', ts: seq, seq }));
    expect(extractArtifactsFromEvents(flat as unknown as GroupEvent[]).artifacts[0]).toMatchObject({ kind: 'latex', content: 'a=b' });
  });
  it('saves raw content with appropriate extensions and refuses traversal', async () => {
    const blocks = [fence('mermaid', 'graph TD'), fence('htm', '<p/>'), fence('svg', '<svg/>'), fence('latex', equation), table].join('\n');
    const artifacts = extractArtifactsFromText(blocks);
    const files = await Promise.all(artifacts.map(a => saveArtifactToFile(cwd, a)));
    expect(files.map(f => path.extname(f))).toEqual(['.mmd', '.html', '.svg', '.tex', '.md']);
    expect(await readFile(files[0], 'utf8')).toBe('graph TD');
    expect(await saveArtifactToFile(cwd, artifacts[0], 'diagram')).toBe(path.join(realpathSync(cwd), '.agentcollab', 'artifacts', 'diagram.mmd'));
    await expect(saveArtifactToFile(cwd, artifacts[0], '../escape')).rejects.toThrow();
    await expect(saveArtifactToFile(cwd, { ...artifacts[0], id: '..\\escape' })).rejects.toThrow();
  });
});
describe('local Cage status', () => {
  const mockAgent = (): CustomAgentDef => ({ id: 'x-custom', name: 'Cage-Claude', kind: 'acp', command: 'node', args: [path.join(cwd, 'cage-acp.mjs')] });
  it('handles missing state, configured but offline, and incomplete JSON', async () => {
    expect(await detectCageStatus({ cageDir: cwd })).toMatchObject({ available: false, connected: false, enrolled: false, mode: 'unknown' });
    await writeFile(path.join(cwd, 'mount-daemon.json'), '{');
    expect(await detectCageStatus({ cageDir: cwd, customAgents: [mockAgent()] })).toMatchObject({ available: true, connected: false, mountActive: false });
  });
  it('discovers local state via an ACP script without executing it', async () => {
    vi.stubEnv('LOCALAPPDATA', cwd); vi.stubEnv('CAGE_APP_DATA_DIR', '');
    await writeFile(path.join(cwd, 'mount-daemon.json'), JSON.stringify({ connected: true, mountActive: true }));
    await writeFile(path.join(cwd, 'collab-state.json'), JSON.stringify({ projectDir: cwd, mode: 'rw', enrolled: true }));
    expect(await detectCageStatus({ projectDir: cwd, customAgents: [mockAgent()] })).toMatchObject({ available: true, connected: true, mountActive: true, projectDir: cwd, mode: 'rw', enrolled: true });
  });
  it('matches native project registry and respects read-only mount state', async () => {
    const enrolledRoot = path.join(cwd, 'enrolled');
    const unrelatedSibling = path.join(cwd, 'enrolled-other');
    await writeFile(path.join(cwd, 'collab-projects.json'), JSON.stringify([{ path: enrolledRoot, mode: 'rw', localExec: true }]));
    await writeFile(path.join(cwd, 'live-mounts.json'), JSON.stringify([{ localPath: enrolledRoot, readOnly: true }]));
    const roExact = await detectCageStatus({ projectDir: enrolledRoot, cageDir: cwd });
    expect(roExact).toMatchObject({
      mode: 'ro',
      enrolled: true,
      localExecAllowed: false,
      connected: false,
      mountActive: false,
    });
    expect(roExact.inheritedFrom).toBeUndefined();
    expect(await detectCageStatus({ projectDir: unrelatedSibling, cageDir: cwd })).toMatchObject({ mode: 'unknown', enrolled: false });
  });
  it('supports deepest-ancestor subdirectory inheritance and localExecAllowed', async () => {
    const workspace = path.join(cwd, 'workspace');
    const appDir = path.join(workspace, 'app');
    const nestedDir = path.join(appDir, 'packages', 'web');
    const roNestedDir = path.join(workspace, 'docs', 'chapter1');
    await writeFile(
      path.join(cwd, 'collab-projects.json'),
      JSON.stringify([
        { path: workspace, mode: 'ro', localExec: true },
        { path: appDir, mode: 'rw', localExec: true },
      ]),
    );
    await writeFile(
      path.join(cwd, 'live-mounts.json'),
      JSON.stringify([{ localPath: workspace, readOnly: false }]),
    );

    const inheritedRw = await detectCageStatus({ projectDir: nestedDir, cageDir: cwd });
    expect(inheritedRw).toMatchObject({
      enrolled: true,
      mode: 'rw',
      localExecAllowed: true,
      inheritedFrom: appDir,
    });

    const inheritedRo = await detectCageStatus({ projectDir: roNestedDir, cageDir: cwd });
    expect(inheritedRo).toMatchObject({
      enrolled: true,
      mode: 'ro',
      localExecAllowed: false,
      inheritedFrom: workspace,
    });

    const exactApp = await detectCageStatus({ projectDir: appDir, cageDir: cwd });
    expect(exactApp).toMatchObject({
      enrolled: true,
      mode: 'rw',
      localExecAllowed: true,
    });
    expect(exactApp.inheritedFrom).toBeUndefined();
  });
  it('parses quota, newer seat snapshot, localExecReady, and cageUiUrl into status and detail', async () => {
    await writeFile(
      path.join(cwd, 'account-status.json'),
      JSON.stringify({
        ok: true,
        loggedIn: true,
        activeId: 'main',
        activeName: '主号',
        subscriptionType: 'max',
        checkedAt: 1000,
        quota: {
          supported: true,
          fiveHourPercent: 27,
          fiveHourResetsAt: '2026-12-07T20:00:00Z',
          sevenDayPercent: 14,
          sevenDayResetsAt: null,
          fetchedAt: 1000,
        },
        seat: {
          anyBusy: false,
          collabBusy: false,
          ptyClaudeBusy: false,
          desktopRunning: false,
          localVmActive: false,
          holder: '',
        },
      }),
    );
    await writeFile(
      path.join(cwd, 'collab-state.json'),
      JSON.stringify({
        connected: true,
        localExecReady: true,
        localExecPort: 18925,
        cageUiUrl: 'http://127.0.0.1:18924',
        cageUiRunning: true,
        updatedAt: 2000,
        seat: {
          anyBusy: true,
          collabBusy: false,
          ptyClaudeBusy: true,
          desktopRunning: false,
          localVmActive: false,
          holder: 'cage-pty',
        },
      }),
    );

    const newerCollab = await detectCageStatus({ cageDir: cwd });
    expect(newerCollab).toMatchObject({
      available: true,
      connected: true,
      localExecReady: true,
      cageUiUrl: 'http://127.0.0.1:18924',
      cageUiRunning: true,
      quota: {
        supported: true,
        fiveHourPercent: 27,
        fiveHourResetsAt: '2026-12-07T20:00:00Z',
        sevenDayPercent: 14,
        fetchedAt: 1000,
      },
      seat: {
        anyBusy: true,
        collabBusy: false,
        ptyClaudeBusy: true,
        desktopRunning: false,
        localVmActive: false,
        holder: 'cage-pty',
      },
    });
    expect(newerCollab.quota?.sevenDayResetsAt).toBeUndefined();
    expect(newerCollab.detail).toContain('5h 27%');
    expect(newerCollab.detail).toContain('7d 14%');
    expect(newerCollab.detail).toContain('席位被 Cage 终端占用');

    // When account-status.json has a newer timestamp, its seat snapshot wins.
    await writeFile(
      path.join(cwd, 'account-status.json'),
      JSON.stringify({
        ok: true,
        loggedIn: true,
        activeId: 'main',
        activeName: '主号',
        checkedAt: 5000,
        quota: { supported: true, fiveHourPercent: 27, sevenDayPercent: 14, fetchedAt: 5000 },
        seat: {
          anyBusy: false,
          collabBusy: false,
          ptyClaudeBusy: false,
          desktopRunning: false,
          localVmActive: false,
          holder: '',
        },
      }),
    );
    const newerAccount = await detectCageStatus({ cageDir: cwd });
    expect(newerAccount.seat?.anyBusy).toBe(false);
    expect(newerAccount.detail).toContain('席位空闲');
  });
  it('discovers acp-endpoint.json for one-click Cage-Claude add and tracks addedAgentId', async () => {
    const fakeScript = path.join(cwd, 'cage-acp.mjs');
    await writeFile(fakeScript, '// fake acp\n');
    await writeFile(path.join(cwd, 'acp-endpoint.json'), JSON.stringify({
      name: 'Cage-Claude',
      kind: 'acp',
      command: 'node',
      args: [fakeScript],
      env: { CAGE_PINNED_MEMBER: '1' },
    }));
    const beforeAdd = await detectCageStatus({ cageDir: cwd });
    expect(beforeAdd).toMatchObject({ available: true, acpScriptPath: path.resolve(fakeScript), acpCommand: 'node', addedAgentId: undefined });
    const afterAdd = await detectCageStatus({ cageDir: cwd, customAgents: [mockAgent()] });
    expect(afterAdd.addedAgentId).toBe('x-custom');
  });
  it('reads live account-status.json snapshot for automatic Cage login monitoring', async () => {
    await writeFile(path.join(cwd, 'account-status.json'), JSON.stringify({
      ok: true,
      loggedIn: true,
      activeId: 'default',
      activeName: '默认主号',
      email: 'user@example.com',
      subscriptionType: 'pro',
      authMethod: 'claude.ai',
      sharedHistory: true,
      checkedAt: Date.now(),
    }));
    const loggedInState = await detectCageStatus({ cageDir: cwd });
    expect(loggedInState).toMatchObject({
      available: true,
      loggedIn: true,
      accountId: 'default',
      accountName: '默认主号',
      accountEmail: 'user@example.com',
      subscriptionType: 'pro',
      sharedHistory: true,
    });
    expect(loggedInState.detail).toContain('默认主号');
    expect(loggedInState.detail).toContain('PRO');

    await writeFile(path.join(cwd, 'account-status.json'), JSON.stringify({
      ok: true,
      loggedIn: false,
      activeId: 'default',
      activeName: '默认主号',
      checkedAt: Date.now(),
    }));
    const loggedOutState = await detectCageStatus({ cageDir: cwd });
    expect(loggedOutState.loggedIn).toBe(false);
    expect(loggedOutState.detail).toContain('未登录');
  });
});

describe('Cage ACP 3rd-tier modes, image pass-through, and deep-link view', () => {
  it('picks acceptEdits+localExec for full permission without escalating edit permission', () => {
    const cageModes = {
      availableModes: [
        { id: 'acceptEdits+localExec', name: 'Accept Edits + Local Exec' },
        { id: 'acceptEdits', name: 'Accept Edits' },
        { id: 'read-only', name: 'Read Only' },
      ],
    };
    expect(pickMode(cageModes, 'full')?.id).toBe('acceptEdits+localExec');
    expect(pickMode(cageModes, 'edit')?.id).toBe('acceptEdits');
    expect(pickMode(cageModes, 'read')?.id).toBe('read-only');

    const cageTwoTier = {
      availableModes: [
        { id: 'read-only', name: 'Read Only' },
        { id: 'acceptEdits', name: 'Accept Edits' },
      ],
    };
    expect(pickMode(cageTwoTier, 'full')?.id).toBe('acceptEdits');
    expect(pickMode(cageTwoTier, 'edit')?.id).toBe('acceptEdits');
    expect(pickMode(cageTwoTier, 'read')?.id).toBe('read-only');

    const cageOnlyExec = { availableModes: [{ id: 'read-only' }, { id: 'acceptEdits+localExec' }] };
    expect(pickMode(cageOnlyExec, 'edit')).toBeUndefined();
    expect(pickMode(cageOnlyExec, 'full')?.id).toBe('acceptEdits+localExec');
  });

  it('serializes valid local image files <= 6 MB as ACP image blocks and preserves single-text prompts otherwise', async () => {
    expect(await buildAcpPromptBlocks('plain prompt')).toEqual([{ type: 'text', text: 'plain prompt' }]);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webpBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPdata', 'binary');
    const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');

    const pngPath = path.join(cwd, 'shot.png');
    const jpgPath = path.join(cwd, 'photo.jpg');
    const webpPath = path.join(cwd, 'fig.webp');
    const gifPath = path.join(cwd, 'anim.gif');
    const fakePngPath = path.join(cwd, 'fake.png');
    const hugePngPath = path.join(cwd, 'huge.png');

    await writeFile(pngPath, pngBytes);
    await writeFile(jpgPath, jpgBytes);
    await writeFile(webpPath, webpBytes);
    await writeFile(gifPath, gifBytes);
    await writeFile(fakePngPath, Buffer.from('not really a png'));
    await writeFile(hugePngPath, Buffer.concat([pngBytes, Buffer.alloc(6 * 1024 * 1024)]));

    const blocks = await buildAcpPromptBlocks('check these images', [
      pngPath,
      { path: jpgPath },
      webpPath,
      gifPath,
      fakePngPath,
      hugePngPath,
      path.join(cwd, 'missing.png'),
    ]);
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toEqual({ type: 'text', text: 'check these images' });
    expect(blocks[1]).toEqual({ type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' });
    expect(blocks[2]).toEqual({ type: 'image', data: jpgBytes.toString('base64'), mimeType: 'image/jpeg' });
    expect(blocks[3]).toEqual({ type: 'image', data: webpBytes.toString('base64'), mimeType: 'image/webp' });
    expect(blocks[4]).toEqual({ type: 'image', data: gifBytes.toString('base64'), mimeType: 'image/gif' });

    const attDir = path.join(cwd, 'attachments', 'g1');
    await mkdir(attDir, { recursive: true });
    const savedShot = path.join(attDir, 'abc-paste.png');
    await writeFile(savedShot, pngBytes);
    const attachedPrompt = `看看截图\n\n[附件]\n- 图片 paste.png: \`${savedShot}\`\n- 图片 outside.png: \`${pngPath}\``;
    const fromPrompt = await buildAcpPromptBlocks(attachedPrompt);
    expect(fromPrompt).toHaveLength(2);
    expect(fromPrompt[1]).toEqual({ type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' });
  });

  it('builds deep-link URLs safely in wbOpenCageView without crashing in headless test mode', async () => {
    const cageData = path.join(cwd, 'cage-data');
    await mkdir(cageData, { recursive: true });
    await writeFile(path.join(cageData, 'collab-state.json'), JSON.stringify({ cageUiUrl: 'http://127.0.0.1:19999/' }));
    vi.stubEnv('CAGE_APP_DATA_DIR', cageData);

    const svc = new AppService({ dataDir: path.join(cwd, 'ac-data') });
    const collabRes = await svc.wbOpenCageView('collab', cwd);
    expect(collabRes).toEqual({
      ok: true,
      url: `http://127.0.0.1:19999#collab?dir=${encodeURIComponent(path.resolve(cwd))}`,
    });

    const accountsRes = await svc.wbOpenCageView('accounts');
    expect(accountsRes).toEqual({
      ok: true,
      url: 'http://127.0.0.1:19999#accounts',
    });
    await svc.shutdown(500);
  });
});
