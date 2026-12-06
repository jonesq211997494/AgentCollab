// 主控分派：主控拆解任务（带依赖的 DAG）→ 工作者在独立 worktree 并行执行 → 顺序合并到集成分支 → 主控验收
import type { Participant, RunContext, Worktree } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { abortMerge, commitAll, concludeMerge, diffBetween, inspectRepo, mergeBranch, revParse } from '../git';
import { CancelledError, Mutex, errorMessage, truncate } from '../util';
import { asArray, asObject, asString, mdEscape, replyOf, who } from './common';

interface Subtask {
  id: string;
  title: string;
  description: string;
  assignee: string;
  dependsOn: string[];
}

interface Plan {
  summary: string;
  subtasks: Subtask[];
}

type State = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

interface SubtaskState {
  task: Subtask;
  worker: Participant;
  status: State;
  report?: string;
  error?: string;
  branch?: string;
  changed?: boolean;
}

const STATUS_LABEL: Record<State, string> = { pending: '等待', running: '进行中', done: '✅ 完成', failed: '❌ 失败', skipped: '⏭ 跳过' };

function parsePlan(v: unknown): Plan | null {
  const o = asObject(v);
  const raw = asArray(o.subtasks);
  if (!raw.length) return null;
  const subtasks: Subtask[] = raw.map((x, i) => {
    const s = asObject(x);
    return {
      id: asString(s.id).trim() || `T${i + 1}`,
      title: asString(s.title).trim() || `子任务 ${i + 1}`,
      description: asString(s.description ?? s.details ?? s.instructions),
      assignee: asString(s.assignee ?? s.worker).trim(),
      dependsOn: asArray(s.dependsOn ?? s.depends_on ?? s.dependencies)
        .map((d) => asString(d).trim())
        .filter(Boolean),
    };
  });
  const ids = new Set<string>();
  for (const s of subtasks) {
    let id = s.id;
    for (let k = 2; ids.has(id); k++) id = `${s.id}_${k}`;
    s.id = id;
    ids.add(id);
  }
  for (const s of subtasks) s.dependsOn = [...new Set(s.dependsOn.filter((d) => d !== s.id && ids.has(d)))];
  return { summary: asString(o.summary), subtasks };
}

/** 去掉循环依赖（Kahn 拓扑排序，卡住时清掉一个节点未满足的依赖） */
function breakCycles(subtasks: Subtask[]): boolean {
  const remaining = new Map(subtasks.map((s) => [s.id, s]));
  const done = new Set<string>();
  let broke = false;
  while (remaining.size) {
    const ready = [...remaining.values()].filter((s) => s.dependsOn.every((d) => done.has(d)));
    if (!ready.length) {
      const first = remaining.values().next().value as Subtask;
      first.dependsOn = first.dependsOn.filter((d) => done.has(d));
      broke = true;
      continue;
    }
    for (const s of ready) {
      done.add(s.id);
      remaining.delete(s.id);
    }
  }
  return broke;
}

function resolveWorker(assignee: string, workers: Participant[], index: number): Participant {
  const m = /^W(\d+)$/i.exec(assignee);
  if (m) {
    const w = workers[Number(m[1]) - 1];
    if (w) return w;
  }
  const a = assignee.toLowerCase();
  const byName = workers.find((w) => a && (w.name.toLowerCase().includes(a) || a.includes(w.agent)));
  return byName ?? workers[index % workers.length];
}

function planMarkdown(plan: Plan, states: SubtaskState[]): string {
  return [
    plan.summary ? `**总体思路：** ${plan.summary}` : '',
    '',
    '| 编号 | 子任务 | 负责人 | 依赖 |',
    '|---|---|---|---|',
    ...states.map((s) => `| ${s.task.id} | ${mdEscape(s.task.title)} | ${s.worker.name} | ${s.task.dependsOn.join(', ') || '—'} |`),
    '',
    ...states.map((s) => `**${s.task.id} · ${s.task.title}**：${s.task.description}`),
  ].join('\n');
}

export async function runLead(ctx: RunContext): Promise<void> {
  const lead = ctx.one('lead');
  const workers = ctx.byRole('worker');
  const maxSubtasks = ctx.optNumber('maxSubtasks', 4);
  const approvePlan = ctx.optBool('approvePlan', true);
  const checkCommand = ctx.optString('checkCommand');

  const repo = await ctx.ensureRepo(false, '主控分派会让多个工作者并行修改代码，需要用 git worktree 把它们隔离开，完成后再合并到一起。');
  const useWorktrees = Boolean(repo);
  if (repo?.dirty) ctx.note('工作区有未提交的修改：子任务将基于最近一次提交（HEAD）进行，这些未提交的修改不会被包含。', 'warn');

  // ---------- 1. 拆解 ----------
  ctx.phase('拆解任务', `${lead.name} 把任务拆成可并行的子任务`);
  const workerList = workers.map((w, i) => `- W${i + 1}: ${w.name}`).join('\n');
  const decomposePrompt = join(
    preamble(ctx, lead, { permission: 'read' }),
    section('Task', ctx.task),
    section(
      'Your job',
      [
        `You are the lead. Study the codebase, then split the task into at most ${maxSubtasks} subtasks for these workers:`,
        workerList,
        '',
        'Guidelines:',
        "- Each subtask must be self-contained: exactly what to do, which files to touch, acceptance criteria. Workers cannot see each other's conversations.",
        '- Prefer subtasks that touch DIFFERENT files so they can run in parallel without merge conflicts.',
        '- Use "dependsOn" when a subtask needs the result of another; subtasks without dependencies run in parallel.',
        '- Assign each subtask to a worker id (W1, W2, …) and balance the load.',
        '- Do not modify any files in this step.',
      ].join('\n'),
    ),
    jsonFormat({
      summary: 'overall approach in 1-3 sentences',
      subtasks: [{ id: 'T1', title: 'short title', description: 'detailed instructions and acceptance criteria', assignee: 'W1', dependsOn: [] }],
    }),
  );
  let { turn, data } = await ctx.askJson(lead, decomposePrompt, { title: '拆解任务', permission: 'read', parse: parsePlan });
  if (!data) throw new Error(`主控没有给出可用的拆解方案：${turn.error ?? '无法解析 JSON'}`);
  let plan: Plan = data;

  const buildStates = (p: Plan): SubtaskState[] => {
    if (p.subtasks.length > maxSubtasks) {
      ctx.note(`主控给出了 ${p.subtasks.length} 个子任务，只保留前 ${maxSubtasks} 个。`, 'warn');
      p.subtasks = p.subtasks.slice(0, maxSubtasks);
      const ids = new Set(p.subtasks.map((s) => s.id));
      for (const s of p.subtasks) s.dependsOn = s.dependsOn.filter((d) => ids.has(d));
    }
    if (breakCycles(p.subtasks)) ctx.note('拆解方案中存在循环依赖，已自动去掉部分依赖关系。', 'warn');
    return p.subtasks.map((t, i) => ({ task: t, worker: resolveWorker(t.assignee, workers, i), status: 'pending' as State }));
  };
  let states = buildStates(plan);

  if (approvePlan) {
    for (let revision = 0; revision < 5; revision++) {
      const ans = await ctx.askUser(
        `是否按这个方案分派 ${states.length} 个子任务？`,
        [
          { id: 'approve', label: '批准，开始执行', primary: true },
          { id: 'revise', label: '按我的意见重新拆解' },
          { id: 'cancel', label: '取消运行', danger: true },
        ],
        { detail: planMarkdown(plan, states), allowNote: true },
      );
      if (ans.choice === 'cancel') {
        ctx.note('你取消了运行。', 'warn');
        return;
      }
      if (ans.choice === 'approve') break;
      const feedback = `The user asked you to revise the breakdown:\n\n${ans.note?.trim() || 'Please improve it.'}\n\nReply with the complete revised breakdown in the same JSON format.`;
      ({ turn, data } = await ctx.askJson(lead, feedback, {
        title: '根据意见重新拆解',
        permission: 'read',
        resume: true,
        fullPrompt: join(decomposePrompt, section('Your previous breakdown', planMarkdown(plan, states)), feedback),
        parse: parsePlan,
      }));
      if (!data) throw new Error(`重新拆解失败：${turn.error ?? '无法解析 JSON'}`);
      plan = data;
      states = buildStates(plan);
    }
  }

  // ---------- 2. 执行 ----------
  let integ: Worktree | undefined;
  const baseCommit = repo?.head ?? undefined;
  try {
    if (useWorktrees && baseCommit) integ = await ctx.createWorktree('integration', baseCommit);
    const workDir = integ?.dir ?? ctx.cwd;
    const mergeLock = new Mutex();

    const runSubtask = async (st: SubtaskState) => {
      const t = st.task;
      const w = st.worker;
      let wt: Worktree | undefined;
      if (integ) wt = await ctx.createWorktree(`${t.id}-${w.activeAgent}`, await revParse(integ.dir, 'HEAD'));
      const dir = wt?.dir ?? ctx.cwd;
      const completed = states.filter((s) => s.status === 'done' && t.dependsOn.includes(s.task.id));
      const prompt = join(
        preamble(ctx, w, { cwd: dir, permission: 'edit' }),
        section('Overall task (context only)', ctx.task),
        section(`Overall plan by the lead (${lead.name})`, plan.summary),
        section(`Your subtask: ${t.id} — ${t.title}`, t.description),
        completed.length
          ? section(
              'Already completed subtasks (their changes are already in your working copy)',
              completed.map((c) => `- ${c.task.id} ${c.task.title}: ${truncate(c.report ?? '', 600)}`).join('\n'),
            )
          : '',
        section(
          'Rules',
          [
            '- Only do YOUR subtask; other workers handle the other subtasks in parallel.',
            '- Make the real file changes in the working directory. Do not run git commit — the orchestrator commits for you.',
            '- Finish with a short report: files changed, what you did, anything incomplete.',
          ].join('\n'),
        ),
      );
      const res = await ctx.ask(w, prompt, { title: `子任务 ${t.id}：${t.title}`, cwd: dir, permission: 'edit' });
      if (!res.ok) throw new Error(res.error ?? '执行失败');
      st.report = res.text;

      if (wt && integ) {
        const integDir = integ.dir;
        st.changed = await commitAll(wt.dir, `${t.id}: ${t.title}`);
        st.branch = wt.branch;
        if (!st.changed) {
          ctx.note(`子任务 ${t.id} 没有产生文件改动。`, 'info');
        } else {
          await mergeLock.run(async () => {
            const m = await mergeBranch(integDir, wt.branch, `合并子任务 ${t.id}: ${t.title}`);
            if (m.ok) {
              ctx.note(`子任务 ${t.id} 已合并到集成分支。`, 'success');
              return;
            }
            if (!m.conflicts.length) {
              await abortMerge(integDir).catch(() => undefined);
              throw new Error(`合并失败：${truncate(m.output, 400)}`);
            }
            ctx.note(`合并子任务 ${t.id} 时出现冲突（${m.conflicts.join(', ')}），交给 ${lead.name} 解决。`, 'warn');
            const resolvePrompt = join(
              preamble(ctx, lead, { cwd: integDir, permission: 'edit' }),
              `Merging the branch of subtask ${t.id} ("${t.title}") into the integration branch produced merge conflicts in:`,
              m.conflicts.map((f) => `- ${f}`).join('\n'),
              section('What that subtask was supposed to do', t.description),
              'Resolve every conflict in the working directory so that BOTH sides\' intended changes are preserved. Remove all conflict markers (<<<<<<<, =======, >>>>>>>). Do NOT run git commit — the orchestrator will commit. Reply with a short summary of how you resolved them.',
            );
            const r = await ctx.ask(lead, resolvePrompt, { title: `解决合并冲突（${t.id}）`, cwd: integDir, permission: 'edit' });
            const resolved = r.ok && (await concludeMerge(integDir, m.conflicts));
            if (!resolved) {
              await abortMerge(integDir).catch(() => undefined);
              throw new Error('合并冲突未能解决，已放弃该子任务的改动');
            }
            ctx.note(`冲突已解决，子任务 ${t.id} 已合并。`, 'success');
          });
        }
      }
      st.status = 'done';
    };

    ctx.phase('执行子任务', useWorktrees ? '无依赖的子任务在各自的 worktree 中并行执行' : '按依赖顺序在原目录依次执行');
    await schedule(ctx, states, useWorktrees ? ctx.maxParallel : 1, runSubtask);

    // ---------- 3. 验收 ----------
    ctx.phase('整体验收', `${lead.name} 检查集成结果并修补`);
    let check = checkCommand ? await ctx.check(checkCommand, workDir, '集成后验证') : undefined;
    const combined = integ && baseCommit ? await diffBetween(integ.dir, baseCommit, 'HEAD', 30_000) : undefined;
    const results = states
      .map((s) => `- ${s.task.id} ${s.task.title} (${who(s.worker)}): ${STATUS_LABEL[s.status]}${s.error ? ` — ${s.error}` : ''}\n  ${truncate(s.report ?? '', 800)}`)
      .join('\n');
    const finalPrompt = join(
      preamble(ctx, lead, { cwd: workDir, permission: 'edit' }),
      section('Task', ctx.task),
      section('Subtask results', results),
      combined ? section('Combined changes so far', `${combined.stat}\n\n\`\`\`diff\n${combined.patch}\n\`\`\``) : '',
      check
        ? section(`Verification \`${checkCommand}\` → ${check.ok ? 'PASSED' : `FAILED (exit code ${check.exitCode})`}`, check.ok ? '' : '```\n' + check.output.slice(-6000) + '\n```')
        : '',
      section(
        'Your job',
        'All successful subtask results are now in the working directory. Review the combined result for integration problems (inconsistent interfaces, missing glue code, broken imports, failing verification, unfinished subtasks) and FIX them directly. Then reply with a final summary for the user: what was built, how the pieces fit together, and anything still missing.',
      ),
    );
    const finalTurn = await ctx.ask(lead, finalPrompt, {
      title: '整体验收与收尾',
      cwd: workDir,
      permission: 'edit',
      allowCommands: checkCommand ? [checkCommand] : [],
    });
    if (check && !check.ok) check = await ctx.check(checkCommand, workDir, '修补后再次验证');
    if (integ) await commitAll(integ.dir, '主控整体验收与修补');

    // ---------- 4. 结果与合并 ----------
    const doneCount = states.filter((s) => s.status === 'done').length;
    const finalDiff = integ && baseCommit ? await diffBetween(integ.dir, baseCommit, 'HEAD', 1) : undefined;
    const md = [
      `**子任务完成情况：${doneCount}/${states.length}**${check ? `　·　验证：${check.ok ? '✅ 通过' : '❌ 未通过'}` : ''}`,
      '',
      '| 编号 | 子任务 | 执行者 | 状态 |',
      '|---|---|---|---|',
      ...states.map((s) => `| ${s.task.id} | ${mdEscape(s.task.title)} | ${who(s.worker)} | ${STATUS_LABEL[s.status]}${s.error ? `：${mdEscape(truncate(s.error, 80))}` : ''} |`),
      '',
      '### 主控总结',
      replyOf(finalTurn),
      finalDiff?.stat ? `\n### 改动概览\n\`\`\`\n${finalDiff.stat}\n\`\`\`` : '',
      integ ? `\n集成分支：\`${integ.branch}\`` : '',
    ].join('\n');
    ctx.result('主控分派完成', md, { subtasks: states.map((s) => ({ id: s.task.id, status: s.status, worker: s.worker.id })) });

    if (integ && finalDiff?.stat) {
      const current = await inspectRepo(ctx.cwd);
      const ans = await ctx.askUser(
        `把集成分支合并到当前分支（${current.branch ?? 'HEAD'}）吗？`,
        [
          { id: 'merge', label: '合并到当前分支', primary: true },
          { id: 'keep', label: '暂不合并，保留分支' },
        ],
        { detail: `集成分支 \`${integ.branch}\` 相对起点的改动：\n\n\`\`\`\n${finalDiff.stat}\n\`\`\`` },
      );
      if (ans.choice === 'merge') {
        const m = await mergeBranch(ctx.root ?? ctx.cwd, integ.branch, 'AgentCollab：合并主控分派结果');
        if (m.ok) ctx.note(`已合并到 ${current.branch ?? '当前分支'}。`, 'success');
        else {
          if (m.conflicts.length) await abortMerge(ctx.root ?? ctx.cwd).catch(() => undefined);
          ctx.note(`自动合并失败，已保留分支 ${integ.branch}，可手动合并：\n${truncate(m.output, 600)}`, 'error');
        }
      } else {
        ctx.note(`已保留分支 ${integ.branch}，之后可用 git merge 手动合并。`, 'info');
      }
    }
  } finally {
    await ctx.cleanupWorktrees();
  }
}

/** 按依赖关系调度子任务：依赖完成的子任务并行执行，依赖失败的跳过 */
async function schedule(
  ctx: RunContext,
  states: SubtaskState[],
  limit: number,
  run: (st: SubtaskState) => Promise<void>,
): Promise<void> {
  const byId = new Map(states.map((s) => [s.task.id, s]));
  const running = new Set<Promise<void>>();
  for (;;) {
    ctx.throwIfCancelled();
    for (const st of states) {
      if (st.status !== 'pending') continue;
      const bad = st.task.dependsOn.find((d) => ['failed', 'skipped'].includes(byId.get(d)?.status ?? ''));
      if (bad) {
        st.status = 'skipped';
        st.error = `依赖的子任务 ${bad} 未完成`;
        ctx.note(`子任务 ${st.task.id} 被跳过：${st.error}。`, 'warn');
      }
    }
    const ready = states.filter((s) => s.status === 'pending' && s.task.dependsOn.every((d) => byId.get(d)?.status === 'done'));
    for (const st of ready) {
      if (running.size >= limit) break;
      st.status = 'running';
      const p: Promise<void> = run(st)
        .catch((e) => {
          if (e instanceof CancelledError) throw e;
          st.status = 'failed';
          st.error = errorMessage(e);
          ctx.note(`子任务 ${st.task.id} 失败：${st.error}`, 'error');
        })
        .finally(() => running.delete(p));
      p.catch(() => undefined);
      running.add(p);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  for (const st of states) {
    if (st.status === 'pending') {
      st.status = 'skipped';
      st.error = '依赖未满足';
    }
  }
}
