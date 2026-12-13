// 自主协同：主持（组里的一个成员）每一步看完组里的对话，决定让谁做什么、要不要先问你、什么时候收尾。
// 直接对话：你 @ 了哪些成员，就按顺序让他们回复（后面的人能看到前面的人说了什么）。
import { COORDINATOR_PID, firstLine } from '../../shared/groups';
import { SUPERVISOR_NAME } from '../../shared/oversight';
import type { RunContext, TurnResult } from '../engine/context';
import type { Oversight } from '../oversight';
import { CancelledError, mapLimit } from '../util';
import { clip, coordinatorPrompts, memberPrompts, type PromptEnv } from './prompts';
import type { GroupRuntime, PendingMsg } from './runtime';

export type Decision =
  | { action: 'assign'; say?: string; assignments: { pid: string; instruction: string }[]; parallel: boolean }
  | { action: 'ask'; question: string }
  | { action: 'finish'; summary: string };

type MemberAsk = Parameters<typeof memberPrompts>[2];

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** 把主持写的成员（M2、称呼或者成员编号）认成成员编号；认不出返回 undefined */
export function resolveMember(ref: unknown, env: Pick<PromptEnv, 'config' | 'names'>): string | undefined {
  const members = env.config.members;
  if (typeof ref === 'number') return members[ref - 1]?.id;
  const r = str(ref).replace(/^@/, '').trim();
  if (!r) return undefined;
  const m = /^M(\d+)\b/i.exec(r);
  if (m) return members[Number(m[1]) - 1]?.id;
  const lower = r.toLowerCase();
  return (members.find((x) => (env.names[x.id] ?? '').trim().toLowerCase() === lower) ?? members.find((x) => x.id === r))?.id;
}

/** 解析主持的安排；格式不对返回 null（会请它补发一次） */
export function parseDecision(v: unknown, env: Pick<PromptEnv, 'config' | 'names'>, finishOnly: boolean): Decision | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const action = str(o.action).toLowerCase().replace(/[\s-]+/g, '_');
  if (action === 'finish' || action === 'done' || action === 'complete') {
    return { action: 'finish', summary: str(o.summary) || str(o.message) || str(o.text) };
  }
  if (finishOnly) return null;
  if (action === 'ask_user' || action === 'ask') {
    const question = str(o.question) || str(o.message);
    return question ? { action: 'ask', question } : null;
  }
  if (action !== 'assign') return null;
  const merged = new Map<string, string>();
  for (const a of Array.isArray(o.assignments) ? o.assignments : []) {
    if (!a || typeof a !== 'object') continue;
    const x = a as Record<string, unknown>;
    const pid = resolveMember(x.member ?? x.to ?? x.id, env);
    const instruction = str(x.instruction) || str(x.task);
    if (!pid || !instruction) continue;
    // 同一个人被安排了两次：合成一条
    merged.set(pid, merged.has(pid) ? `${merged.get(pid)}\n\n${instruction}` : instruction);
  }
  if (!merged.size) return null;
  const assignments = [...merged].map(([pid, instruction]) => ({ pid, instruction }));
  return { action: 'assign', say: str(o.say) || undefined, assignments, parallel: o.parallel === true && assignments.length > 1 };
}

/** 去掉回复末尾的 JSON 代码块（主持没给出有效安排时，把它说的话当作总结） */
export function withoutJson(text: string): string {
  return text.replace(/```(?:json)?\s*[{[][\s\S]*?```\s*$/i, '').trim();
}

function shortTitle(ask: MemberAsk): string {
  return ask.kind === 'assign' ? firstLine(ask.instruction, 40) || '负责人安排的工作' : '回复你';
}

/** 让一个成员做一步：接着它上次的会话，只发组里新的消息；没有会话（或续接失败）时发完整的上下文 */
async function memberTurn(rt: GroupRuntime, ctx: RunContext, pid: string, ask: MemberAsk, ov?: Oversight): Promise<TurnResult> {
  const p = ctx.participants.find((x) => x.id === pid);
  if (!p) throw new Error(`项目组里没有这个成员：${pid}`);
  const pr = memberPrompts(rt.promptEnv(), { id: p.id, permission: p.permission }, ask, rt.seenOf(pid), ov?.card(pid));
  const t = await ctx.ask(p, pr.delta, { title: shortTitle(ask), resume: true, fixedIdentity: ask.kind === 'assign' && !!(rt.config.smartScheduling || rt.config.checkpoint), fullPrompt: pr.full });
  if (t.ok) rt.markSeen(pid, pr.upTo);
  return t;
}

/**
 * 自主协同：一步一步来，直到主持收尾（或者到了步数上限，请它收尾）。
 * 有规划师时先规划（主持按计划安排）；有监工时隔几步检查一次进展，连续停滞就重新规划、再不行问你；
 * 主持收尾时监工验收，没通过就把差的地方发到组里，主持接着安排返工（有轮数上限）。
 */
export async function runAuto(rt: GroupRuntime, ctx: RunContext, taskId: string, ov?: Oversight): Promise<void> {
  const coord = ctx.participants.find((p) => p.id === COORDINATOR_PID);
  if (!coord) throw new Error('这个项目组还没有负责人');
  const base = Math.max(1, Math.round(ctx.optNumber('maxSteps', 8)));
  let maxSteps = base;
  if (ov) await ov.prepare();
  else ctx.memory?.apply();
  /** 做了几步事（主持问你的那几步不算） */
  let workSteps = 0;
  /** 第几轮验收 */
  let round = 0;
  /** 你让主持直接收尾 */
  let forceFinish = false;
  for (let step = 1; ; step++) {
    ctx.throwIfCancelled();
    // 做事期间你发的消息已经在聊天记录里了，从排队里拿掉：主持这一步就能看到
    rt.takePending();
    const finishNow = forceFinish || step > maxSteps;
    const env = rt.promptEnv();
    const pr = coordinatorPrompts(
      env,
      { step, maxSteps, finishNow, card: ov?.card(), planned: Boolean(ov?.plan?.spec), supervised: ov?.supervised },
      rt.seenOf(COORDINATOR_PID),
    );
    const { turn, data } = await ctx.askJson(coord, pr.delta, {
      fixedIdentity: !!(rt.config.smartScheduling || rt.config.checkpoint),
      title: finishNow ? '收尾总结' : `安排第 ${step} 步`,
      permission: 'read',
      resume: true,
      fullPrompt: pr.full,
      parse: (v) => parseDecision(v, env, finishNow),
    });
    if (!turn.ok) throw new Error(`负责人（${coord.name}）没能安排下一步：${turn.error ?? '未知错误'}`);
    rt.markSeen(COORDINATOR_PID, pr.upTo);

    if (!data || data.action === 'finish') {
      if (!data) ctx.note('负责人没有按格式给出安排，把它的回复当作总结。', 'warn');
      const summary = (data?.action === 'finish' && data.summary) || withoutJson(turn.text) || turn.text.trim();
      if (ov?.supervised) {
        round++;
        rt.emit({ type: 'group.decision', taskId, step, action: 'finish', say: `做完了，交给${SUPERVISOR_NAME}验收。` });
        ov.addLine(`Coordinator says the work is done. Summary: ${clip(summary, 1500)}`);
        const acc = await ov.accept(round, summary, { canFix: true });
        if (acc && !acc.passed && round <= ov.fixRounds) {
          // 返工：差的地方已经发到组里了，主持接着安排；多给几步
          maxSteps = Math.max(maxSteps, step) + Math.max(2, Math.ceil(base / 2));
          forceFinish = false;
          continue;
        }
      } else rt.emit({ type: 'group.decision', taskId, step, action: 'finish' });
      ctx.result('任务总结', summary || '（负责人没有写总结）');
      return;
    }
    if (data.action === 'ask') {
      rt.emit({ type: 'group.decision', taskId, step, action: 'ask', question: data.question });
      ov?.addLine(`Coordinator asked the user: ${data.question}`);
      // 你在组里回复后接着安排（回复已经在聊天记录里了）
      await rt.waitForReply(ctx.signal, data.question);
      continue;
    }
    data.assignments = rt.route(data.assignments, ctx.task);
    rt.emit({ type: 'group.decision', taskId, step, action: 'assign', say: data.say, assignments: data.assignments, parallel: data.parallel });
    ov?.addLine(
      `Coordinator assigned${data.parallel ? ' (in parallel)' : ''}: ${data.assignments.map((a) => `${env.names[a.pid] ?? a.pid} → ${clip(a.instruction, 300)}`).join('; ')}`,
    );
    const from = `${coord.name} (coordinator)`;
    await rt.beginBatch(step, data.assignments, data.parallel);
    const work = (a: { pid: string; instruction: string }) => rt.recordTurn(a.pid,
      () => memberTurn(rt, ctx, a.pid, { kind: 'assign', instruction: a.instruction, from }, ov));
    let failed = false;
    if (data.parallel) {
      const res = await mapLimit(data.assignments, ctx.maxParallel, work);
      if (ctx.signal.aborted) throw new CancelledError();
      const rejected = res.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected) throw rejected.reason;
      failed = res.some((r) => r.status === 'fulfilled' && !r.value.ok);
    } else {
      for (const a of data.assignments) failed = !(await work(a)).ok || failed;
    }
    // 成员失败了也继续：失败的情况在聊天记录里，主持下一步会看到并决定怎么办
    await rt.endBatch();
    workSteps++;
    if (ov?.checkDue(workSteps, failed)) {
      await ov.checkpoint(`after step ${step} (${workSteps} work step(s) so far${failed ? '; a member failed in this step' : ''})`);
      if ((await ov.handleStall()) === 'escalate') {
        const ans = await ctx.askUser(
          `${SUPERVISOR_NAME}发现任务一直没有进展，要怎么办？`,
          [
            { id: 'continue', label: '继续', primary: true },
            { id: 'finish', label: '让负责人收尾' },
            { id: 'stop', label: '停止任务', danger: true },
          ],
          { detail: ov.guidance || undefined, allowNote: true },
        );
        if (ans.choice === 'stop') throw new CancelledError('你停止了任务');
        if (ans.choice === 'finish') forceFinish = true;
        if (ans.note?.trim()) ov.addUserNote(ans.note.trim());
      }
    }
  }
}

/** 直接对话：@ 到的成员按顺序回复；一个都没回成就算失败 */
export async function runDirect(rt: GroupRuntime, ctx: RunContext, msg: PendingMsg): Promise<void> {
  ctx.memory?.applyDirect();
  let ok = 0;
  let lastError = '';
  for (const pid of msg.mentions) {
    ctx.throwIfCancelled();
    // 随消息带的目录规则也交给他（不显示在你的消息里）
    const t = await memberTurn(rt, ctx, pid, { kind: 'direct', text: msg.context ? `${msg.text}\n\n${msg.context}` : msg.text });
    if (t.ok) ok++;
    else lastError = t.error ?? '';
  }
  if (!ok) throw new Error(lastError || '没有成员回复');
}
