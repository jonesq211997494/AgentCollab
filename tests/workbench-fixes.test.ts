// 工作台修复的回归测试：定时巡检真的交给项目组并等它做完（worktree 隔离、丢弃、目标被删）、
// 目录规则随消息交给 agent 但不进你的消息；预算熔断在任务中途拦；安全护栏真的落实；手机远程访问能连上；
// 用外部程序打开文件夹不出错；一键招团队不用演示 agent；一键提交照你的身份和签名；一键 PR 先推送
import { execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { guardBlocks } from '../src/core/agents/acp';
import { claudeSpec } from '../src/core/agents/claude';
import { codexSpec } from '../src/core/agents/codex';
import { mockDriver } from '../src/core/agents/mock';
import type { AgentRunOptions } from '../src/core/agents/types';
import { checkGuardrail, normalizeGuardrailPolicy } from '../src/core/budget';
import { FileGuard, agentGuard, guardPromptNote } from '../src/core/guard';
import { launchCandidates, openInApp } from '../src/core/launch';
import { RemoteControlServer } from '../src/core/remote/server';
import type { AppService } from '../src/core/service';
import { sleep } from '../src/core/util';
import type { GroupConfig, GroupEvent, PushMessage } from '../src/shared/types';
import { DEFAULT_GUARDRAIL_POLICY, type AutomationRunRecord } from '../src/shared/workbench';
import { createService, stubDriver, tempDir, tempRepo } from './helpers';

const services: AppService[] = [];
const track = (s: AppService) => (services.push(s), s);
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown(2000);
});

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await sleep(25);
  }
}

const ofType = <T extends GroupEvent['type']>(events: GroupEvent[], type: T) =>
  events.filter((e): e is Extract<GroupEvent, { type: T }> => e.type === type);

function group(cwd: string, over: Partial<GroupConfig> = {}): GroupConfig {
  return {
    name: '巡检测试组',
    cwd,
    style: 'auto',
    members: [
      { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
      { id: 'b', agent: 'mock', permission: 'edit', label: '乙', duty: '负责动手' },
    ],
    options: {},
    ...over,
  };
}

const mockFiles = (dir: string) => (existsSync(join(dir, 'mock-output')) ? readdirSync(join(dir, 'mock-output')) : []);

async function finished(svc: AppService, runId: string): Promise<AutomationRunRecord> {
  return until(async () => {
    const run = (await svc.wbListAutomationRuns(50)).find((r) => r.id === runId);
    return run && run.status !== 'running' ? run : undefined;
  }, '巡检跑完', 60_000);
}

describe('定时巡检', () => {
  it('开了 worktree 隔离：立即返回「运行中」，项目组在 worktree 里做完才进待审查；原目录不动，丢弃后什么都不留', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    const id = await svc.createGroup(group(repo));
    const job = await svc.wbCreateAutomation({
      name: '夜间巡检',
      targetKind: 'group',
      targetId: id,
      prompt: '检查一下项目，顺手补一份说明',
      useWorktree: true,
      schedule: { kind: 'interval', intervalMin: 600 },
      enabled: false,
    });
    const started = await svc.wbRunAutomationNow(job.id);
    expect(started.status).toBe('running');

    const run = await finished(svc, started.id);
    expect(run.status).toBe('pending_review');
    expect(run.target).toBe('项目组「巡检测试组」');
    expect(run.worktreePath).toBeTruthy();
    expect(run.diffStat).toContain('mock-output');
    // 改动在 worktree 里，原来的工作区一个文件都没多
    expect(mockFiles(repo)).toEqual([]);
    expect(mockFiles(run.worktreePath!).length).toBeGreaterThan(0);

    // 组里看得出是定时巡检交下来的、在 worktree 里做的；agent 拿到的文件夹是 worktree
    const ev = (await svc.getGroup(id)).events;
    const msg = ofType(ev, 'group.message')[0];
    expect(msg.from).toEqual({ kind: 'automation', name: '夜间巡检' });
    expect(msg.cwd).toBe(run.workdir);
    const work = ofType(ev, 'turn.start').filter((t) => t.pid === 'b');
    expect(work.length).toBeGreaterThan(0);
    expect(work.every((t) => t.cwd === run.workdir)).toBe(true);
    expect(ofType(ev, 'group.task').map((t) => t.state)).toEqual(['start', 'done']);

    // 待办里有「巡检待审查」
    const inbox = await svc.wbListInbox();
    expect(inbox.some((i) => i.kind === 'automation_review' && i.refId === run.id)).toBe(true);

    const discarded = await svc.wbDecideAutomationRun(run.id, 'discarded', await svc.wbPreviewAutomationRun(run.id));
    expect(discarded.status).toBe('discarded');
    expect(existsSync(run.worktreePath!)).toBe(false);
    expect(mockFiles(repo)).toEqual([]);
  }, 90_000);

  it('采纳：合并进原来的分支', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    const id = await svc.createGroup(group(repo));
    const job = await svc.wbCreateAutomation({
      name: '补文档',
      targetKind: 'group',
      targetId: id,
      prompt: '补一份说明',
      useWorktree: true,
      schedule: { kind: 'interval', intervalMin: 600 },
      enabled: false,
    });
    const run = await finished(svc, (await svc.wbRunAutomationNow(job.id)).id);
    expect(run.status).toBe('pending_review');
    expect((await svc.wbDecideAutomationRun(run.id, 'merged', await svc.wbPreviewAutomationRun(run.id))).status).toBe('merged');
    expect(mockFiles(repo).length).toBeGreaterThan(0);
    expect(existsSync(run.worktreePath!)).toBe(false);
  }, 90_000);

  it('没开隔离：在项目组自己的文件夹里做，做完记为「已完成」，不进待审查', async () => {
    const svc = track(createService());
    const dir = tempDir('ac-auto-plain-');
    const id = await svc.createGroup(group(dir));
    const job = await svc.wbCreateAutomation({
      name: '日报',
      targetKind: 'group',
      targetId: id,
      prompt: '整理一下今天的进展',
      schedule: { kind: 'daily', time: '09:00' },
      enabled: false,
    });
    const run = await finished(svc, (await svc.wbRunAutomationNow(job.id)).id);
    expect(run.status).toBe('done');
    expect(run.summary.length).toBeGreaterThan(0);
    expect(run.worktreePath).toBeUndefined();
    expect(mockFiles(dir).length).toBeGreaterThan(0);
  }, 90_000);

  it('目标项目组已经删除：这次巡检记为失败，说明原因', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(group(tempDir('ac-auto-gone-')));
    const job = await svc.wbCreateAutomation({
      name: '孤儿巡检',
      targetKind: 'group',
      targetId: id,
      prompt: '看看进展',
      schedule: { kind: 'interval', intervalMin: 600 },
      enabled: false,
    });
    await svc.deleteGroup(id);
    const run = await finished(svc, (await svc.wbRunAutomationNow(job.id)).id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('已经被删除');
  }, 30_000);

  it('不是 git 仓库却要 worktree 隔离：记为失败，不在原目录里乱做', async () => {
    const svc = track(createService());
    const dir = tempDir('ac-auto-nogit-');
    const id = await svc.createGroup(group(dir));
    const job = await svc.wbCreateAutomation({
      name: '隔离巡检',
      targetKind: 'group',
      targetId: id,
      prompt: '改点东西',
      useWorktree: true,
      schedule: { kind: 'interval', intervalMin: 600 },
      enabled: false,
    });
    const run = await finished(svc, (await svc.wbRunAutomationNow(job.id)).id);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('不是 git 仓库');
    expect(mockFiles(dir)).toEqual([]);
    expect(ofType((await svc.getGroup(id)).events, 'group.message')).toEqual([]);
  }, 30_000);

  it('巡检的任务在做时你说的话不并进去，等它做完单独处理', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    const id = await svc.createGroup(group(repo));
    const job = await svc.wbCreateAutomation({
      name: '慢巡检',
      targetKind: 'group',
      targetId: id,
      prompt: '检查项目',
      useWorktree: true,
      schedule: { kind: 'interval', intervalMin: 600 },
      enabled: false,
    });
    const started = await svc.wbRunAutomationNow(job.id);
    await until(async () => ofType((await svc.getGroup(id)).events, 'group.task').length > 0, '巡检任务开始');
    await svc.sendGroupMessage(id, '顺便帮我看看 README');
    await finished(svc, started.id);
    const ev = await until(async () => {
      const d = await svc.getGroup(id);
      const ends = ofType(d.events, 'group.task').filter((t) => t.state !== 'start');
      return ends.length >= 2 && d.summary.status === 'idle' ? d.events : undefined;
    }, '两个任务都做完', 60_000);
    const starts = ofType(ev, 'group.task').filter((t) => t.state === 'start');
    expect(starts).toHaveLength(2);
    const msgs = ofType(ev, 'group.message');
    expect(starts[0].msgIds).toEqual([msgs[0].msgId]);
    expect(starts[1].msgIds).toEqual([msgs[1].msgId]);
    // 你的那条在项目组自己的文件夹里做
    const second = ofType(ev, 'turn.start').filter((t) => t.turnId.startsWith('k2.') && t.pid === 'b');
    expect(second.every((t) => t.cwd === repo)).toBe(true);
  }, 120_000);
});

describe('目录规则', () => {
  it('匹配到的规则随消息交给 agent，但不出现在你的消息里（只标出规则名）', async () => {
    const svc = track(createService());
    const dir = tempDir('ac-rules-');
    mkdirSync(join(dir, '.agentcollab', 'rules'), { recursive: true });
    writeFileSync(join(dir, '.agentcollab', 'rules', 'style.md'), '---\nalwaysApply: true\n---\n所有回答都用表格列出改动。\n');
    const id = await svc.createGroup(group(dir));
    await svc.sendGroupMessage(id, '整理一下说明文档');
    const ev = await until(async () => {
      const d = await svc.getGroup(id);
      return ofType(d.events, 'group.task').some((t) => t.state !== 'start') && d.summary.status === 'idle' ? d.events : undefined;
    }, '任务做完');
    const msg = ofType(ev, 'group.message')[0];
    expect(msg.text).toBe('整理一下说明文档');
    expect(msg.rules).toEqual(['style']);
    expect(msg.context).toContain('所有回答都用表格列出改动');
    // 负责人安排时看得到规则
    const lead = ofType(ev, 'turn.start').find((t) => t.pid === 'coordinator' || t.title.startsWith('安排第'));
    expect(lead?.prompt).toContain('所有回答都用表格列出改动');
  }, 60_000);
});

/** 等第 n 个任务结束、项目组空下来 */
async function settled(svc: AppService, id: string, n = 1): Promise<GroupEvent[]> {
  return until(async () => {
    const d = await svc.getGroup(id);
    return ofType(d.events, 'group.task').filter((t) => t.state !== 'start').length >= n && d.summary.status === 'idle' ? d.events : undefined;
  }, '任务结束', 60_000);
}

const budgetAsk = (svc: AppService, id: string) =>
  until(async () => ofType((await svc.getGroup(id)).events, 'ask').find((a) => a.question.startsWith('预算用完了')), '预算询问');

describe('预算熔断', () => {
  // 演示 agent 一步就用掉几百上千 Token：第一步做完就超了
  const tight = { enabled: true, maxTokens: 50, maxCostUsd: 0, warnRatio: 0.8, pauseOnExceed: true };

  it('任务做到一半用完预算：下一步开始前停下来问你；选停下就停，之后的新消息不再开始', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(group(tempDir('ac-budget-stop-')));
    await svc.wbSaveGroupMeta(id, { budget: tight });
    await svc.sendGroupMessage(id, '整理一下说明文档');
    const ask = await budgetAsk(svc, id);
    expect(ask.options.map((o) => o.id)).toEqual(['stop', 'continue']);
    expect(ask.question).not.toContain('。。');
    const before = await svc.getGroup(id);
    expect(before.summary.status).toBe('waiting');
    const turns = ofType(before.events, 'turn.start').length;
    expect(turns).toBeGreaterThan(0);

    await svc.answerGroup(id, ask.askId, 'stop');
    const ev = await settled(svc, id);
    const end = ofType(ev, 'group.task').find((t) => t.state !== 'start')!;
    expect(end.state).toBe('cancelled');
    expect(end.error).toContain('预算用完了');
    expect(ofType(ev, 'turn.start')).toHaveLength(turns);

    const status = await svc.wbGetBudgetStatus(id);
    expect(status.state).toBe('exceeded');
    expect(status.by).toBe('tokens');
    await expect(svc.sendGroupMessage(id, '再做一个')).rejects.toThrow(/治理与规则/);
  }, 60_000);

  it('选「让这个任务做完」：只放行这一个任务，同一个任务里不再反复问', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(group(tempDir('ac-budget-go-')));
    await svc.wbSaveGroupMeta(id, { budget: tight });
    await svc.sendGroupMessage(id, '整理一下说明文档');
    await svc.answerGroup(id, (await budgetAsk(svc, id)).askId, 'continue');
    const ev = await settled(svc, id);
    expect(ofType(ev, 'group.task').find((t) => t.state !== 'start')!.state).toBe('done');
    expect(ofType(ev, 'ask').filter((a) => a.question.startsWith('预算用完了'))).toHaveLength(1);
  }, 60_000);

  it('关掉「到了上限就停下来」：只在组里提醒一次，不拦', async () => {
    const svc = track(createService());
    const id = await svc.createGroup(group(tempDir('ac-budget-warn-')));
    await svc.wbSaveGroupMeta(id, { budget: { ...tight, pauseOnExceed: false } });
    await svc.sendGroupMessage(id, '整理一下说明文档');
    const ev = await settled(svc, id);
    expect(ofType(ev, 'group.task').find((t) => t.state !== 'start')!.state).toBe('done');
    expect(ofType(ev, 'ask')).toEqual([]);
    expect(ofType(ev, 'note').filter((n) => n.text.startsWith('预算提醒'))).toHaveLength(1);
    // 不拦的话新消息照样能发
    await svc.sendGroupMessage(id, '再做一个');
  }, 60_000);
});

/** 目录下所有文件（相对路径） */
function walk(root: string, dir = root): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(root, full));
    else out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

describe('安全护栏', () => {
  it('越界的改动做完这一步就还原并备份；删文件停下来问你，选撤销就恢复', async () => {
    const seen: AgentRunOptions[] = [];
    // 「乙」用一个会越界的 agent：写私钥、改被忽略的 .env、删 README
    const editor = stubDriver('claude', {
      run: async (o) => {
        if (o.permission !== 'read' && !seen.length) {
          seen.push(o);
          writeFileSync(join(o.cwd, 'leaked.pem'), 'secret\n');
          writeFileSync(join(o.cwd, '.env'), 'TOKEN=changed\n');
          rmSync(join(o.cwd, 'README.md'), { force: true });
        }
        return mockDriver.run(o);
      },
    });
    const dataDir = tempDir('ac-guard-data-');
    const svc = track(createService(dataDir, { claude: editor }));
    const repo = await tempRepo();
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    writeFileSync(join(repo, '.env'), 'TOKEN=original\n');
    const id = await svc.createGroup(
      group(repo, {
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
          { id: 'b', agent: 'claude', permission: 'full', label: '乙', duty: '负责动手' },
        ],
      }),
    );
    await svc.wbSaveGroupMeta(id, { guardrail: { ...DEFAULT_GUARDRAIL_POLICY, blockDelete: true } });
    await svc.sendGroupMessage(id, '整理一下项目');

    const ask = await until(async () => ofType((await svc.getGroup(id)).events, 'ask').find((a) => a.question.includes('删了')), '删除询问');
    expect(ask.question).toContain('1 个文件');
    // 越界的已经还原：私钥删掉了，.env 回到原样；README 还删着，等你决定
    expect(existsSync(join(repo, 'leaked.pem'))).toBe(false);
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('TOKEN=original\n');
    expect(existsSync(join(repo, 'README.md'))).toBe(false);
    await svc.answerGroup(id, ask.askId, 'undo');
    const ev = await settled(svc, id);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# demo\n');
    // 正常的改动不受影响
    expect(mockFiles(repo).length).toBeGreaterThan(0);

    const note = ofType(ev, 'note').find((n) => n.text.includes('越界'));
    expect(note?.mistake).toBe(true);
    expect(note?.text).toContain('leaked.pem');
    expect(note?.text).toContain('.env');
    // 被撤销的版本留了备份
    const backups = walk(join(dataDir, 'guard-backups'));
    expect(backups.some((f) => f.endsWith('/leaked.pem'))).toBe(true);
    expect(backups.some((f) => f.endsWith('/.env'))).toBe(true);
    expect(backups.some((f) => f.endsWith('/README.md'))).toBe(false); // 删掉的文件没有「现在的版本」可备份

    // 交给 agent 的限制：不跳过权限、git push 禁止，提示词里写明了
    expect(seen[0].guard?.noBypass).toBe(true);
    expect(seen[0].guard?.denyCommands).toContain('git push');
    expect(seen[0].prompt).toContain('Guardrails set by the user for this project');
  }, 90_000);

  it('关掉护栏就不检查', async () => {
    const editor = stubDriver('claude', {
      run: async (o) => {
        if (o.permission !== 'read') writeFileSync(join(o.cwd, 'leaked.pem'), 'secret\n');
        return mockDriver.run(o);
      },
    });
    const svc = track(createService(tempDir('ac-guard-off-'), { claude: editor }));
    const dir = tempDir('ac-guard-off-work-');
    const id = await svc.createGroup(
      group(dir, {
        members: [
          { id: 'a', agent: 'mock', permission: 'read', label: '甲', duty: '负责安排' },
          { id: 'b', agent: 'claude', permission: 'edit', label: '乙', duty: '负责动手' },
        ],
      }),
    );
    await svc.wbSaveGroupMeta(id, { guardrail: { ...DEFAULT_GUARDRAIL_POLICY, enabled: false } });
    await svc.sendGroupMessage(id, '整理一下项目');
    const ev = await settled(svc, id);
    expect(existsSync(join(dir, 'leaked.pem'))).toBe(true);
    expect(ofType(ev, 'note').some((n) => n.text.includes('安全护栏'))).toBe(false);
  }, 60_000);

  it('不是 git 仓库也能查：只改文档时改了代码会被还原；严格模式的改动撤销后回到这一步之前', async () => {
    const dir = tempDir('ac-guard-plain-');
    writeFileSync(join(dir, 'paper.tex'), 'v1');
    writeFileSync(join(dir, 'main.py'), 'print(1)\n');
    const root = tempDir('ac-guard-root-');
    let policy = normalizeGuardrailPolicy({ mode: 'docs_only' });
    const g = new FileGuard(dir, () => policy, { shadowRoot: join(root, 'shadow'), backupRoot: join(root, 'backup') });
    try {
      await g.begin();
      writeFileSync(join(dir, 'paper.tex'), 'v2');
      writeFileSync(join(dir, 'main.py'), 'print(2)\n');
      writeFileSync(join(dir, 'tool.ts'), 'x');
      mkdirSync(join(dir, '.agentcollab'), { recursive: true });
      writeFileSync(join(dir, '.agentcollab', 'state.bin'), 'app');
      const out = await g.check('甲');
      expect(out.reverted.map((c) => c.path).sort()).toEqual(['main.py', 'tool.ts']);
      expect(out.confirm).toEqual([]);
      expect(readFileSync(join(dir, 'main.py'), 'utf8')).toBe('print(1)\n');
      expect(existsSync(join(dir, 'tool.ts'))).toBe(false);
      expect(readFileSync(join(dir, 'paper.tex'), 'utf8')).toBe('v2');
      expect(existsSync(join(dir, '.agentcollab', 'state.bin'))).toBe(true); // AgentCollab 自己的目录不算越界
      expect(readFileSync(join(out.backupDir!, 'main.py'), 'utf8')).toBe('print(2)\n');
      expect(existsSync(join(dir, '.git'))).toBe(false); // 影子仓库在数据目录里，不往你的文件夹里放东西

      policy = normalizeGuardrailPolicy({ mode: 'strict_confirm' });
      writeFileSync(join(dir, 'paper.tex'), 'v3');
      const out2 = await g.check('乙');
      expect(out2.reverted).toEqual([]);
      expect(out2.confirm.map((c) => c.path)).toEqual(['paper.tex']);
      const backup = await g.resolve(false, '乙');
      expect(readFileSync(join(dir, 'paper.tex'), 'utf8')).toBe('v2');
      expect(readFileSync(join(backup!, 'paper.tex'), 'utf8')).toBe('v3');

      // 保留：什么都不动
      writeFileSync(join(dir, 'paper.tex'), 'v4');
      expect((await g.check('丙')).confirm).toHaveLength(1);
      expect(await g.resolve(true, '丙')).toBeUndefined();
      expect(readFileSync(join(dir, 'paper.tex'), 'utf8')).toBe('v4');
    } finally {
      await g.dispose();
    }
  }, 30_000);

  it('git 仓库里只查这一步的改动，不碰你的暂存区和提交', async () => {
    const repo = await tempRepo();
    writeFileSync(join(repo, 'mine.txt'), '我自己改的，还没提交\n');
    const root = tempDir('ac-guard-root-');
    const g = new FileGuard(repo, () => normalizeGuardrailPolicy({ denyGlobs: ['secrets/**'] }), { shadowRoot: join(root, 's'), backupRoot: join(root, 'b') });
    try {
      await g.begin();
      mkdirSync(join(repo, 'secrets'));
      writeFileSync(join(repo, 'secrets', 'k.txt'), 'x');
      writeFileSync(join(repo, 'notes.md'), 'ok');
      const out = await g.check('乙');
      expect(out.reverted.map((c) => c.path)).toEqual(['secrets/k.txt']);
      expect(existsSync(join(repo, 'secrets', 'k.txt'))).toBe(false);
      expect(readFileSync(join(repo, 'mine.txt'), 'utf8')).toBe('我自己改的，还没提交\n');
      expect(readFileSync(join(repo, 'notes.md'), 'utf8')).toBe('ok');
      const { execFileSync } = await import('node:child_process');
      // 你的暂存区里什么都没多
      expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
    } finally {
      await g.dispose();
    }
  }, 30_000);

  it('Claude Code：有护栏时不跳过权限；git push、要确认的命令、不许碰的文件写进禁止规则', () => {
    const policy = normalizeGuardrailPolicy({ mode: 'code_and_test', allowedCommands: ['npm test', 'rm -rf build'], requireConfirmCommands: ['rm '] });
    const base = { prompt: 'x', cwd: '/w', settings: {} } as unknown as AgentRunOptions;
    const args = claudeSpec.buildArgs({ ...base, permission: 'full', guard: agentGuard(policy, 'full') }, []);
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const allow = args[args.indexOf('--allowedTools') + 1].split(',');
    expect(allow).toEqual(expect.arrayContaining(['Bash(npm test)', 'Bash(npm test *)', 'WebFetch']));
    expect(allow).not.toContain('Bash');
    expect(allow).not.toContain('Bash(rm -rf build)'); // 白名单里和「要确认」冲突的不放行
    const deny = args[args.indexOf('--disallowedTools') + 1].split(',');
    expect(deny).toEqual(expect.arrayContaining(['Bash(git push)', 'Bash(git push *)', 'Bash(rm)', 'Bash(rm *)', 'Read(.env*)', 'Edit(**/*.pem)']));

    // 「标准」级别：命令不限，但仍不跳过权限
    const std = claudeSpec.buildArgs({ ...base, permission: 'full', guard: agentGuard(normalizeGuardrailPolicy({}), 'full') }, []);
    expect(std[std.indexOf('--allowedTools') + 1].split(',')).toContain('Bash');
    expect(std).not.toContain('--dangerously-skip-permissions');
    // 没开护栏：和以前一样
    expect(claudeSpec.buildArgs({ ...base, permission: 'full' }, [])).toContain('--dangerously-skip-permissions');
    // 只读的一步：不许碰的文件也不让读
    const ro = claudeSpec.buildArgs({ ...base, permission: 'read', guard: agentGuard(policy, 'read') }, []);
    expect(ro[ro.indexOf('--disallowedTools') + 1].split(',')).toContain('Read(.env*)');
  });

  it('Codex：有护栏时「完全自主」也用 workspace-write 沙箱', () => {
    const base = { prompt: 'x', cwd: '/w', settings: {} } as unknown as AgentRunOptions;
    const sandbox = (o: Partial<AgentRunOptions>) => {
      const a = codexSpec.buildArgs({ ...base, ...o } as AgentRunOptions, []);
      return a[a.indexOf('--sandbox') + 1];
    };
    expect(sandbox({ permission: 'full' })).toBe('danger-full-access');
    expect(sandbox({ permission: 'full', guard: agentGuard(normalizeGuardrailPolicy({}), 'full') })).toBe('workspace-write');
    expect(sandbox({ permission: 'read', guard: agentGuard(normalizeGuardrailPolicy({}), 'read') })).toBe('read-only');
  });

  it('ACP agent：请求权限时按护栏判断', () => {
    const guard = agentGuard(normalizeGuardrailPolicy({ mode: 'docs_only', blockDelete: true, allowedCommands: ['npm test'] }), 'full');
    const cwd = '/w';
    expect(guardBlocks(guard, 'execute', { command: 'git push origin main' }, undefined, cwd)).toBeTruthy();
    expect(guardBlocks(guard, 'execute', { command: 'npm test' }, undefined, cwd)).toBeUndefined();
    expect(guardBlocks(guard, 'execute', { command: 'node x.js' }, undefined, cwd)).toBeTruthy(); // 白名单外
    expect(guardBlocks(guard, 'edit', { path: '/w/paper.md' }, undefined, cwd)).toBeUndefined();
    expect(guardBlocks(guard, 'edit', { path: '/w/src/a.ts' }, undefined, cwd)).toBeTruthy(); // 只改文档
    expect(guardBlocks(guard, 'edit', {}, [{ path: '/etc/hosts' }], cwd)).toBeTruthy(); // 出了项目文件夹
    expect(guardBlocks(guard, 'delete', { path: '/w/old.md' }, undefined, cwd)).toBeTruthy();
    expect(guardBlocks(guard, 'read', { path: '/w/.env' }, undefined, cwd)).toBeTruthy();
    expect(guardBlocks(guard, 'read', { path: '/w/src/a.ts' }, undefined, cwd)).toBeUndefined();
    expect(guardBlocks(undefined, 'execute', { command: 'git push' }, undefined, cwd)).toBeUndefined();
  });

  it('「要你确认的命令」按整词算，不误伤', () => {
    const p = normalizeGuardrailPolicy({ requireConfirmCommands: ['rm ', 'git reset --hard', 'curl '] });
    const shell = (command: string) => checkGuardrail(p, { action: 'shell', command, cwd: '/w' });
    for (const c of ['rm -rf dist', 'git rm a.txt', 'ls && rm x', 'git  reset   --hard HEAD~1', 'CURL example.com']) expect(shell(c).allowed).toBe(false);
    for (const c of ['npm run format', 'cat ./rm-notes.md', 'git reset --soft HEAD~1', 'echo curly']) expect(shell(c).allowed).toBe(true);
  });

  it('提示词里写明护栏和项目形态（没开护栏只写项目形态）', () => {
    const note = guardPromptNote(normalizeGuardrailPolicy({ mode: 'code_and_test', allowedCommands: ['npm test'] }), '/w', 'research');
    expect(note).toContain('research');
    expect(note).toContain('npm test');
    expect(note).toContain('git push');
    const kindOnly = guardPromptNote(undefined, '/w', 'coding');
    expect(kindOnly).toContain('software project');
    expect(kindOnly).not.toContain('Guardrails');
  });
});

describe('远程访问', () => {
  type Frame = { hello?: boolean; push?: PushMessage; id?: number; result?: unknown; error?: string };
  const servers: RemoteControlServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop();
  });
  function remote(staticDir?: string, push?: { fn?: (m: PushMessage) => void }) {
    const s = new RemoteControlServer({
      dataDir: tempDir('ac-remote-'),
      ...(staticDir ? { staticDir } : {}),
      apiHandler: async (method) => (method === 'listGroups' ? [{ id: 'g1', name: '前端组', status: 'idle', updatedAt: 1 }] : null),
      subscribePush: (fn) => {
        if (push) push.fn = fn;
        return () => undefined;
      },
    });
    servers.push(s);
    return s;
  }
  async function socket(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const frames: Frame[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as Frame));
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
    await new Promise((r, j) => {
      ws.once('open', r);
      ws.once('error', j);
    });
    return { ws, frames, closed };
  }

  it('手机打开配对链接：页面先加载连回来的脚本（页面和脚本里都没有令牌），令牌对了能调用、能收到推送', async () => {
    const staticDir = tempDir('ac-remote-static-');
    // 和打包出来的页面一样带着 CSP
    writeFileSync(
      join(staticDir, 'index.html'),
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'" /><title>x</title></head><body></body></html>`,
    );
    const push: { fn?: (m: PushMessage) => void } = {};
    const st = await remote(staticDir, push).start({ port: 0 });
    const base = `http://127.0.0.1:${st.port}`;

    for (const path of ['/', '/?token=' + st.token, '/some/deep/link']) {
      const html = await (await fetch(base + path)).text();
      expect(html).toContain('<head><script src="./agentcollab-remote.js"></script>');
      expect(html).toContain(`connect-src 'self' ws://127.0.0.1:${st.port} wss://127.0.0.1:${st.port}`);
      expect(html).not.toContain(st.token);
    }
    const boot = await fetch(base + '/agentcollab-remote.js');
    expect(boot.headers.get('content-type')).toContain('javascript');
    const js = await boot.text();
    expect(js).toContain('__COLLAB_WS__');
    expect(js).toContain('remote:true');
    expect(js).not.toContain(st.token);

    const { ws, frames } = await socket(st.port);
    ws.send(JSON.stringify({ type: 'hello', token: st.token }));
    await until(() => frames.find((f) => f.hello), '握手');
    ws.send(JSON.stringify({ id: 1, method: 'listGroups', args: [] }));
    expect((await until(() => frames.find((f) => f.id === 1), '调用')).result).toEqual([{ id: 'g1', name: '前端组', status: 'idle', updatedAt: 1 }]);
    ws.send(JSON.stringify({ id: 2, method: 'monitorCall', args: [] }));
    expect((await until(() => frames.find((f) => f.id === 2), '调用')).error).toBe('这个操作不能远程调用');
    push.fn!({ kind: 'automations' });
    expect(await until(() => frames.find((f) => f.push), '推送')).toEqual({ push: { kind: 'automations' } });
    ws.close();
  });

  it('令牌不对：连接被拒（4001），接口返回中文原因', async () => {
    const st = await remote().start({ port: 0 });
    const { ws, closed } = await socket(st.port);
    ws.send(JSON.stringify({ type: 'hello', token: 'f'.repeat(32) }));
    expect(await closed).toBe(4001);
    const res = await fetch(`http://127.0.0.1:${st.port}/api/mobile-summary`);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('配对令牌不对');
    const ok = await fetch(`http://127.0.0.1:${st.port}/api/mobile-summary`, { headers: { Authorization: `Bearer ${st.token}` } });
    expect(await ok.json()).toEqual({ totalGroups: 1, groups: [{ id: 'g1', name: '前端组', status: 'idle', updatedAt: 1 }] });
  });

  it('端口被占用：说清楚是哪个端口', async () => {
    const st = await remote().start({ port: 0 });
    await expect(remote().start({ port: st.port })).rejects.toThrow(`端口 ${st.port} 已经被别的程序占用了`);
  });
});

/** 假的 spawn：按命令名决定结果（没装 / 退出码 / 一直开着），记下试过哪些命令 */
type FakeOutcome = 'missing' | 'stay' | { exit: number };
function fakeSpawn(outcomes: Record<string, FakeOutcome>) {
  const tried: { cmd: string; args: string[]; o: SpawnOptions }[] = [];
  const spawn = (cmd: string, args: string[], o: SpawnOptions): ChildProcess => {
    tried.push({ cmd, args, o });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined }) as unknown as ChildProcess;
    const outcome = outcomes[cmd] ?? 'missing';
    setImmediate(() => {
      if (outcome === 'missing') {
        child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
        return;
      }
      child.emit('spawn');
      if (outcome !== 'stay') child.emit('exit', outcome.exit, null);
    });
    return child;
  };
  return { spawn, tried };
}

describe('用外部程序打开文件夹', () => {
  it('没装的跳过试下一个：Linux 上没有 code 就用 codium', async () => {
    const dir = tempDir('ac-open-');
    const f = fakeSpawn({ codium: { exit: 0 } });
    expect(await openInApp('vscode', dir, { spawn: f.spawn, platform: 'linux' })).toEqual({ ok: true });
    expect(f.tried.map((t) => t.cmd)).toEqual(['code', 'codium']);
    expect(f.tried[1]).toMatchObject({ args: [dir], o: { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true } });
  });

  it('启动器以非零退出就换下一个；启动后一直开着没出错就算打开了', async () => {
    const dir = tempDir('ac-open-');
    const f = fakeSpawn({ 'xdg-open': { exit: 4 }, gio: 'stay' });
    expect(await openInApp('explorer', dir, { spawn: f.spawn, platform: 'linux' })).toEqual({ ok: true });
    expect(f.tried.map((t) => t.cmd)).toEqual(['xdg-open', 'gio']);
  });

  it('都没装：说清楚怎么办，不抛错', async () => {
    const dir = tempDir('ac-open-');
    const code = await openInApp('vscode', dir, { spawn: fakeSpawn({}).spawn, platform: 'win32' });
    expect(code.ok).toBe(false);
    expect(code.message).toContain('没找到 VS Code 的命令行 code');
    expect(await openInApp('terminal', dir, { spawn: fakeSpawn({}).spawn, platform: 'linux' })).toEqual({ ok: false, message: '没找到能打开的终端程序' });
  });

  it('spawn 直接抛错（比如 Windows 上的 EINVAL）：返回原因，不变成没人接的错误', async () => {
    const dir = tempDir('ac-open-');
    const tried: string[] = [];
    const spawn = (cmd: string): ChildProcess => {
      tried.push(cmd);
      throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
    };
    const r = await openInApp('terminal', dir, { spawn, platform: 'win32' });
    expect(tried).toEqual(['wt.exe', 'powershell.exe']);
    expect(r).toEqual({ ok: false, message: '没找到能打开的终端程序（spawn EINVAL）' });
  });

  it('Windows：explorer.exe 成功了也返回 1，不当成失败；终端路径里的单引号转义好', async () => {
    const dir = tempDir('ac-open-');
    const f = fakeSpawn({ 'explorer.exe': { exit: 1 } });
    expect(await openInApp('explorer', dir, { spawn: f.spawn, platform: 'win32' })).toEqual({ ok: true });
    const term = launchCandidates('terminal', "C:\\Users\\o'neil\\proj", 'win32');
    expect(term.map((c) => c.cmd)).toEqual(['wt.exe', 'powershell.exe']);
    expect(term[1].args.at(-1)).toBe("Set-Location -LiteralPath 'C:\\Users\\o''neil\\proj'");
    expect(term.every((c) => c.visible)).toBe(true);
  });

  it('文件夹不存在、不认识的程序：直接说明，什么都不启动', async () => {
    const f = fakeSpawn({ code: { exit: 0 } });
    const gone = await openInApp('vscode', join(tempDir('ac-open-'), 'gone'), { spawn: f.spawn });
    expect(gone).toMatchObject({ ok: false, message: expect.stringContaining('文件夹不存在') });
    const odd = await openInApp('notepad' as never, tempDir('ac-open-'), { spawn: f.spawn });
    expect(odd).toMatchObject({ ok: false, message: expect.stringContaining('不认识的程序') });
    expect(f.tried).toEqual([]);
  });
});

describe('一键招团队', () => {
  it('一个 agent 都没添加：说清楚先去添加，不拿演示 agent 凑数', async () => {
    const svc = track(createService(undefined, {}, []));
    await expect(svc.wbHireTeamPreset('coding')).rejects.toThrow('还没有添加任何 agent');
    expect(await svc.listEmployees()).toEqual([]);
  });

  it('用你添加的 agent，优先装好并登录了的', async () => {
    const svc = track(createService(undefined, { codex: stubDriver('codex', { detect: async () => ({ id: 'codex', installed: false }) }) }, ['codex', 'claude']));
    await svc.getAgents();
    const hired = await svc.wbHireTeamPreset('coding');
    expect(hired.length).toBeGreaterThan(1);
    expect(new Set(hired.map((e) => e.agent))).toEqual(new Set(['claude']));
  });
});

const gitOut = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('一键提交和开 PR', () => {
  // 不受这台电脑上全局 git 设置的影响：每个用例都从「全局什么都没配」开始
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'PATH']) saved[k] = process.env[k];
    const empty = join(tempDir('ac-gitcfg-'), 'empty.gitconfig');
    writeFileSync(empty, '');
    process.env.GIT_CONFIG_GLOBAL = empty;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('用仓库里配置的身份提交，签名设置也照你的（不偷偷关掉）', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    gitOut(repo, ['config', 'user.name', '仓库里的名字']);
    gitOut(repo, ['config', 'user.email', 'me@example.com']);
    const signing = process.platform !== 'win32';
    if (signing) {
      // 假的 gpg：git 签名时会调用它；提交里有签名，说明签名没被关掉
      const gpg = join(tempDir('ac-gpg-'), 'fake-gpg');
      writeFileSync(gpg, '#!/bin/sh\ncat >/dev/null\nprintf \'\\n[GNUPG:] SIG_CREATED D 1 8 00 1700000000 FAKE\\n\' >&2\nprintf -- \'-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n\'\n');
      chmodSync(gpg, 0o755);
      gitOut(repo, ['config', 'gpg.program', gpg]);
      gitOut(repo, ['config', 'commit.gpgsign', 'true']);
    }
    const id = await svc.createGroup(group(repo));
    writeFileSync(join(repo, 'notes.md'), '说明\n');
    expect(await svc.wbCommitChanges(id, '补一份说明')).toMatchObject({ ok: true, message: '已提交' });
    expect(gitOut(repo, ['log', '-1', '--format=%an|%ae|%s'])).toBe('仓库里的名字|me@example.com|补一份说明');
    if (signing) expect(gitOut(repo, ['cat-file', '-p', 'HEAD'])).toContain('gpgsig');
    expect(await svc.wbCommitChanges(id, '再提交一次')).toMatchObject({ ok: false, message: '没有要提交的改动' });
  });

  it('仓库和全局都没配身份：补上 AgentCollab 的身份，照样能提交', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    const id = await svc.createGroup(group(repo));
    writeFileSync(join(repo, 'notes.md'), '说明\n');
    expect(await svc.wbCommitChanges(id, '补一份说明')).toMatchObject({ ok: true });
    expect(gitOut(repo, ['log', '-1', '--format=%an|%ae'])).toBe('AgentCollab|agent-collab@localhost');
  });

  it.skipIf(process.platform === 'win32')('一键 PR：默认分支上不开、有没提交的改动不开；在别的分支上先推送（设好上游）再开', async () => {
    const svc = track(createService());
    const repo = await tempRepo();
    gitOut(repo, ['branch', '-M', 'main']);
    const remote = tempDir('ac-remote-');
    gitOut(remote, ['init', '--bare', '-q']);
    gitOut(repo, ['remote', 'add', 'origin', remote]);
    // 假的 gh：默认分支是 main，开 PR 时打印链接；每次调用记下参数
    const bin = tempDir('ac-gh-');
    const log = join(bin, 'calls.log');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\necho "$@" >> '${log}'\ncase "$1" in\n  --version) echo "gh version 2.0.0" ;;\n  repo) echo main ;;\n  pr) echo "https://github.com/demo/repo/pull/7" ;;\nesac\n`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;

    const id = await svc.createGroup(group(repo));
    expect(await svc.wbCreatePr(id, { title: '加说明' })).toMatchObject({ ok: false, message: expect.stringContaining('现在在默认分支「main」上') });
    gitOut(repo, ['switch', '-q', '-c', 'feature/notes']);
    writeFileSync(join(repo, 'notes.md'), '说明\n');
    expect(await svc.wbCreatePr(id, { title: '加说明' })).toMatchObject({ ok: false, message: expect.stringContaining('还有没提交的改动') });
    expect(await svc.wbCommitChanges(id, '加说明')).toMatchObject({ ok: true });

    expect(await svc.wbCreatePr(id, { title: '加说明', body: '正文' })).toMatchObject({ ok: true, message: '已开 PR', url: 'https://github.com/demo/repo/pull/7' });
    expect(gitOut(remote, ['rev-parse', 'refs/heads/feature/notes'])).toBe(gitOut(repo, ['rev-parse', 'HEAD']));
    expect(gitOut(repo, ['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe('origin/feature/notes');
    expect(readFileSync(log, 'utf8')).toContain('pr create --title 加说明 --body 正文');

    // 再提交一次再开：推到已有的上游
    writeFileSync(join(repo, 'more.md'), '补充\n');
    expect(await svc.wbCommitChanges(id, '补充')).toMatchObject({ ok: true });
    expect(await svc.wbCreatePr(id, { title: '加说明' })).toMatchObject({ ok: true });
    expect(gitOut(remote, ['rev-parse', 'refs/heads/feature/notes'])).toBe(gitOut(repo, ['rev-parse', 'HEAD']));
  });
});
