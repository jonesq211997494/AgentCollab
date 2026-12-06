import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  abortMerge,
  addWorktree,
  changesSince,
  commitAll,
  concludeMerge,
  inspectRepo,
  mergeBranch,
  removeWorktree,
  revParse,
  safeRefName,
  snapshot,
} from '../src/core/git';
import { tempDir, tempRepo } from './helpers';

describe('git 辅助函数', () => {
  it('inspectRepo 识别非仓库目录', async () => {
    expect((await inspectRepo(tempDir())).isGit).toBe(false);
  });

  it('快照只统计之后的改动，不包含用户原有的未提交修改', async () => {
    const repo = await tempRepo();
    writeFileSync(join(repo, 'README.md'), '# demo\n用户自己的改动\n');
    writeFileSync(join(repo, 'old-untracked.txt'), 'x');
    const snap = await snapshot(repo);
    expect(snap).not.toBeNull();

    writeFileSync(join(repo, 'agent.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'README.md'), '# demo\n用户自己的改动\nagent 追加\n');
    const ch = await changesSince(repo, snap!, 10_000);
    expect(ch.empty).toBe(false);
    expect(ch.newFiles).toEqual(['agent.ts']);
    expect(ch.patch).toContain('+agent 追加');
    expect(ch.patch).not.toContain('+用户自己的改动');
    expect(ch.patch).toContain('export const a = 1;');
  });

  it('worktree + 合并 + 冲突处理', async () => {
    const repo = await tempRepo();
    const base = await revParse(repo, 'HEAD');
    const wtA = join(tempDir(), 'a');
    const wtB = join(tempDir(), 'b');
    await addWorktree(repo, wtA, 'collab/t/a', base);
    await addWorktree(repo, wtB, 'collab/t/b', base);
    writeFileSync(join(wtA, 'README.md'), '# A 的版本\n');
    writeFileSync(join(wtB, 'README.md'), '# B 的版本\n');
    expect(await commitAll(wtA, 'A')).toBe(true);
    expect(await commitAll(wtB, 'B')).toBe(true);
    expect(await commitAll(wtB, '没有改动')).toBe(false);

    expect((await mergeBranch(repo, 'collab/t/a', 'merge a')).ok).toBe(true);
    const m = await mergeBranch(repo, 'collab/t/b', 'merge b');
    expect(m.ok).toBe(false);
    expect(m.conflicts).toEqual(['README.md']);
    // 仍有冲突标记时不能结束合并
    expect(await concludeMerge(repo, m.conflicts)).toBe(false);
    writeFileSync(join(repo, 'README.md'), '# 合并后的版本\n');
    expect(await concludeMerge(repo, m.conflicts)).toBe(true);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# 合并后的版本\n');
    expect((await inspectRepo(repo)).dirty).toBe(false);

    await removeWorktree(repo, wtA);
    await removeWorktree(repo, wtB);
    await abortMerge(repo); // 没有进行中的合并时也不报错
  });

  it('safeRefName', () => {
    expect(safeRefName('T1-claude')).toBe('T1-claude');
    expect(safeRefName('子任务 / 1')).toBe('1');
    expect(safeRefName('///')).toBe('x');
  });
});
