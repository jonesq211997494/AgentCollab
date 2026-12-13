import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutomationManager } from '../src/core/automation';
import { reviewDiff, type StoredRun } from '../src/core/automation/review';
import { commitAll, git, initRepo, revParse } from '../src/core/git';
import { execShell, which } from '../src/core/process';
import { computeNextRun, upcomingRuns } from '../src/shared/schedule';
import type { AutomationJobInput } from '../src/shared/workbench';

const roots: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'ac-review-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const input: AutomationJobInput = {
  name: '测试巡检', targetKind: 'group', prompt: 'review', enabled: false,
  useWorktree: true, schedule: { kind: 'daily', time: '09:00' },
};
const win = process.platform === 'win32';
const setup = win ? 'setup.ps1' : 'setup.sh';
async function fixture() {
  const data = temp(), root = join(data, '项目 repo');
  mkdirSync(join(root, '.agentcollab'), { recursive: true });
  writeFileSync(join(root, '.agentcollab', setup), 'exit 44\n');
  writeFileSync(join(root, '.gitignore'), 'cache.bin\n');
  writeFileSync(join(root, 'base'), 'start\n');
  await initRepo(root);
  const manager = new AutomationManager(data, { execute: async (_j, dir) => {
    writeFileSync(join(dir, 'report.txt'), '可审查的改动\n');
    return { summary: 'ok' };
  } });
  const job = manager.createJob({ ...input, cwd: root });
  return { data, root, manager, job };
}
async function pending() {
  const f = await fixture();
  const run = await f.manager.runJobNow(f.job.id);
  expect(run, run.error).toMatchObject({ status: 'pending_review' });
  const snapshot = await f.manager.previewRun(run.id);
  return { ...f, run, id: run.id, tree: run.worktreePath!, snapshot };
}
async function gitOk(dir: string, ...args: string[]) {
  const r = await git(dir, args);
  expect(r.code, r.stderr).toBe(0);
}

describe('巡检提交与工作区', () => {
  it('留空不执行仓库自带的失败脚本；没有预览或快照错误则不行动', async () => {
    const { manager, id, tree, root, snapshot } = await pending();
    expect(snapshot.patch).toContain('+可审查的改动');
    expect(snapshot.legacy).toBe(false);
    expect(snapshot.targetHead).toBe(snapshot.base);
    await expect(manager.decideRun(id, 'discarded')).rejects.toThrow('预览');
    await expect(manager.decideRun(id, 'merged', { ...snapshot, head: snapshot.base })).rejects.toThrow('过期');
    await expect(manager.decideRun(id, 'cleanup', snapshot)).rejects.toThrow('已合并');
    expect(existsSync(tree)).toBe(true);
    expect(await revParse(root, 'HEAD')).toBe(snapshot.base);
  });
  it('绝对、越界和非隔离脚本均被拒绝，失败记录只允许清理', async () => {
    const { manager, job, root } = await fixture();
    manager.updateJob(job.id, { setupScript: '../' + setup });
    const r = await manager.runJobNow(job.id);
    expect(r.error).toContain('不在巡检目录');
    const preview = await manager.previewRun(r.id);
    await expect(manager.decideRun(r.id, 'merged', preview)).rejects.toThrow('不能合并');
    expect((await manager.decideRun(r.id, 'discarded', preview)).status).toBe('discarded');
    manager.updateJob(job.id, { setupScript: join(root, '.agentcollab', setup) });
    expect((await manager.runJobNow(job.id)).error).toContain('相对脚本');
    manager.updateJob(job.id, { useWorktree: false });
    expect((await manager.runJobNow(job.id)).error).toContain('只有隔离');
  });
  it('工作树父目录被链接到外部时不在那里创建任何工作目录', async () => {
    const { manager, job, data } = await fixture();
    const external = temp();
    symlinkSync(external, join(data, 'automations', 'worktrees'), win ? 'junction' : 'dir');
    const r = await manager.runJobNow(job.id);
    expect(r.error).toContain('不能指向其他位置');
    expect(existsSync(join(external, r.id))).toBe(false);
  });
  it.each(['later.txt', 'cache.bin', 'base'])('审查后出现未跟踪、忽略或已修改文件 %s 时保留现场', async name => {
    const { id, manager, tree, snapshot } = await pending();
    const file = join(tree, name);
    writeFileSync(file, '保留');
    expect((await manager.previewRun(id)).blocked).toContain('未提交');
    for (const action of ['discarded', 'merged'] as const) {
      await expect(manager.decideRun(id, action, snapshot)).rejects.toThrow('未提交');
      expect(readFileSync(file, 'utf8')).toBe('保留');
    }
  });
  it('巡检分支推进后，不能合并或删除另一份提交，重启后也会阻止', async () => {
    const { id, data, tree, snapshot } = await pending();
    writeFileSync(join(tree, 'later'), 'new');
    await commitAll(tree, 'later');
    const reopened = new AutomationManager(data);
    for (const action of ['merged', 'discarded'] as const) {
      await expect(reopened.decideRun(id, action, snapshot)).rejects.toThrow('提交已变化');
    }
    expect(existsSync(join(tree, 'later'))).toBe(true);
  });
  it('原仓库换分支、提交推进、存在暂存文件都会阻止旧快照合并', async () => {
    const { manager, id, root, snapshot } = await pending();
    await gitOk(root, 'switch', '-c', 'other');
    expect((await manager.previewRun(id)).mergeBlocked).toContain('切回');
    await expect(manager.decideRun(id, 'merged', snapshot)).rejects.toThrow('分支或提交');
    await gitOk(root, 'switch', snapshot.targetBranch!);
    writeFileSync(join(root, 'change'), 'new');
    await gitOk(root, 'add', 'change');
    await expect(manager.decideRun(id, 'merged', snapshot)).rejects.toThrow('未提交');
    await commitAll(root, 'change');
    await expect(manager.decideRun(id, 'merged', snapshot)).rejects.toThrow('分支或提交');
    expect(existsSync(join(root, 'report.txt'))).toBe(false);
  });
  it('临时分支更名，或工作区被其他仓库替换时不删除', async () => {
    const { manager, id, tree, snapshot, run } = await pending();
    await gitOk(tree, 'switch', '-c', 'unexpected');
    await expect(manager.decideRun(id, 'discarded', snapshot)).rejects.toThrow('切换');
    const { renameSync } = await import('node:fs');
    renameSync(tree, tree + '.old');
    mkdirSync(tree);
    await initRepo(tree);
    await gitOk(tree, 'switch', '-c', run.branch!);
    await expect(manager.previewRun(id)).rejects.toThrow('切换');
    expect(existsSync(tree)).toBe(true);
  });
  it('合并后 worktree 被锁：保留合并结果，解锁后只能单独清理，不能重复合并', async () => {
    const { data, manager, id, tree, root, snapshot } = await pending();
    await gitOk(root, 'worktree', 'lock', tree);
    const merged = await manager.decideRun(id, 'merged', snapshot);
    expect(merged.status).toBe('merged');
    expect(merged.cleanupWarning).toContain('清理未完成');
    expect(readFileSync(join(root, 'report.txt'), 'utf8')).toContain('可审查');
    const head = await revParse(root, 'HEAD');
    const reopened = new AutomationManager(data);
    const retry = await reopened.previewRun(id);
    await expect(reopened.decideRun(id, 'merged', retry)).rejects.toThrow('不能重复');
    await gitOk(root, 'worktree', 'unlock', tree);
    expect((await reopened.decideRun(id, 'cleanup', retry)).cleanupWarning).toBeUndefined();
    expect(existsSync(tree)).toBe(false);
    expect(await revParse(root, 'HEAD')).toBe(head);
    expect(reopened.listRuns(0)).toEqual([]);
  });
  it('目录移除而分支被锁：保留警告和分支信息，不再列入待审或展示已删除路径', async () => {
    const { root, run, manager, id, snapshot, tree } = await pending();
    const branch = run.branch!;
    writeFileSync(join(root, '.git', 'refs', 'heads', branch + '.lock'), '', { flag: 'wx' });
    const r = await manager.decideRun(id, 'discarded', snapshot);
    expect(r).toMatchObject({ status: 'discarded', branch });
    expect(r.cleanupWarning).toContain(branch);
    expect(r.worktreePath).toBeUndefined();
    expect(existsSync(tree)).toBe(false);
    expect(await revParse(root, branch)).toBe(snapshot.head);
    expect(manager.listRuns(0)).toHaveLength(1);
  });
  it('旧记录明确标注，提交后来的变化仍需重新核对', async () => {
    const { data, id, tree } = await pending();
    const file = join(data, 'automations', 'runs.json');
    const records: StoredRun[] = JSON.parse(readFileSync(file, 'utf8'));
    delete records[0].reviewHead;
    writeFileSync(file, JSON.stringify(records));
    const m = new AutomationManager(data);
    const p = await m.previewRun(id);
    expect(p.legacy).toBe(true);
    writeFileSync(join(tree, 'new'), 'new');
    await commitAll(tree, 'new');
    await expect(m.decideRun(id, 'discarded', p)).rejects.toThrow('过期');
  });
  it('超长预览明确截断，Git 失败不能算无改动', async () => {
    const { root } = await fixture();
    const base = await revParse(root, 'HEAD');
    writeFileSync(join(root, 'big'), 'x\n'.repeat(50000));
    await commitAll(root, 'big');
    const diff = await reviewDiff(root, base, await revParse(root, 'HEAD'));
    expect(diff.truncated).toBe(true);
    expect(diff.patch.length).toBe(80000);
    await expect(reviewDiff(root, base, '0'.repeat(40))).rejects.toThrow('Git');
  });
  it('超过 200 条普通记录后仍保留待审、失败现场和清理警告，重启和限量不会隐藏', async () => {
    const data = temp();
    const path = join(data, 'automations');
    mkdirSync(path);
    const history = Array.from({ length: 230 }, (_, i) => ({ id: String(i), status: 'done' }));
    writeFileSync(join(path, 'runs.json'), JSON.stringify([...history, { id: 'a', status: 'pending_review' },
      { id: 'b', status: 'failed', worktreePath: 'hold' }, { id: 'c', status: 'merged', cleanupWarning: 'hold' }]));
    const m = new AutomationManager(data, { execute: async () => ({ summary: 'ok' }) });
    await m.runJobNow(m.createJob({ ...input, useWorktree: false }).id);
    const reopened = new AutomationManager(data);
    for (const n of [0, 30, 50]) {
      expect(reopened.listRuns(n).slice(-3).map(r => r.id)).toEqual(['a', 'b', 'c']);
      expect(reopened.listRuns(n)).toHaveLength(n + 3);
    }
  });
});

describe('时间预览及平台命令', () => {
  it('每种计划给出与后端相同的三次严格未来时间，无效计划没有预览', () => {
    const now = +new Date(2026, 11, 12, 9, 0);
    for (const spec of [{ kind: 'daily', time: '09:00' }, { kind: 'weekly', weekday: 3, time: '23:59' },
      { kind: 'interval', intervalMin: 3 }, { kind: 'cron', cron: '15 8 * * 1-5' }] as const) {
      let cursor = now;
      const dates = upcomingRuns(spec, now);
      expect(dates).toHaveLength(3);
      for (const date of dates) {
        expect(date).toBeGreaterThan(cursor);
        expect(date).toBe(computeNextRun(spec, cursor));
        cursor = date;
      }
    }
    for (const spec of [{ kind: 'daily', time: '24:00' }, { kind: 'interval', intervalMin: 0.1 },
      { kind: 'cron', cron: '0 0 31 2 *' }, { kind: 'cron', cron: '*/0 * * * *' }] as const) {
      expect(upcomingRuns(spec, now)).toEqual([]);
      expect(() => new AutomationManager(temp()).createJob({ ...input, schedule: spec })).toThrow('触发时间');
    }
  });
  it('带有空格、中文、引号的验证命令保留参数和非零退出码；Windows 优先使用 .cmd', async () => {
    const cwd = temp();
    const file = join(cwd, 'hello world.cjs');
    writeFileSync(file, 'console.log(process.argv[2]); process.exit(7)');
    const r = await execShell(`"${process.execPath}" "${file}" "中文 & test"`, { cwd, env: process.env });
    expect(r).toMatchObject({ code: 7, output: '中文 & test', timedOut: false });
    writeFileSync(join(cwd, 'fake'), '#!/bin/sh');
    writeFileSync(join(cwd, 'fake.cmd'), '@exit /b 0');
    expect(which('fake', { PATH: cwd })).toBe(join(cwd, win ? 'fake.cmd' : 'fake'));
  });
});
