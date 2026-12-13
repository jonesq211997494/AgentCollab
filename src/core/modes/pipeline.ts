// 流水线：规划 → 实现 → 评审（不通过则带着问题清单回到实现者）
import type { RunContext, TurnResult } from '../engine/context';
import { issuesList, join, jsonFormat, preamble, section } from '../engine/prompts';
import { changesSince, snapshot, type Changes } from '../git';
import { CancelledError, mapLimit } from '../util';
import { parseVerdict, replyOf, severityCounts, who, type Issue, type Verdict } from './common';

export async function runPipeline(ctx: RunContext): Promise<void> {
  const planner = ctx.one('planner');
  const implementer = ctx.one('implementer');
  const reviewers = ctx.byRole('reviewer');
  const maxRounds = ctx.optNumber('maxRounds', 3);
  const checkCommand = ctx.optString('checkCommand');
  const approvePlan = ctx.optBool('approvePlan', true);

  // ---------- 1. 规划 ----------
  ctx.phase('规划', `${planner.name} 分析代码并制定实施计划`);
  const planPrompt = join(
    preamble(ctx, planner, { permission: 'read' }),
    section('Task', ctx.task),
    section(
      'Your job',
      [
        `Study the relevant code in the working directory and write a concrete implementation plan that ${implementer.name} will follow. Do not modify any files.`,
        'The plan must include:',
        '1. A short summary of the approach.',
        '2. The files to create or modify, and what changes in each.',
        '3. Ordered, step-by-step instructions.',
        `4. How to verify the result (tests to add or run${checkCommand ? `; the orchestrator will run \`${checkCommand}\` after implementation` : ''}).`,
        '5. Risks and open questions.',
        'Be concise and actionable. Reply with the plan in Markdown.',
      ].join('\n'),
    ),
  );
  let planTurn = await ctx.ask(planner, planPrompt, { title: '制定实施计划', permission: 'read' });
  if (!planTurn.ok) throw new Error(`规划失败：${planTurn.error}`);
  let plan = planTurn.text;

  if (approvePlan) {
    for (let revision = 0; revision < 5; revision++) {
      const ans = await ctx.askUser(
        '是否按这个计划开始实现？',
        [
          { id: 'approve', label: '批准，开始实现', primary: true },
          { id: 'revise', label: '按我的意见重新规划' },
          { id: 'cancel', label: '取消运行', danger: true },
        ],
        { detail: plan, allowNote: true, planApproval: true },
      );
      if (ans.choice === 'cancel') {
        throw new CancelledError('你取消了运行。');
      }
      if (ans.choice === 'approve') {
        if (ans.note?.trim()) plan += `\n\n**Additional instructions from the user:** ${ans.note.trim()}`;
        break;
      }
      if (ans.choice !== 'revise' || revision === 4) throw new CancelledError('计划未获批准，已停止实现');
      const feedback = ans.note?.trim() || 'Please improve the plan.';
      const revisePrompt = `The user reviewed your plan and requested changes:\n\n${feedback}\n\nRevise the plan accordingly and reply with the complete updated plan.`;
      planTurn = await ctx.ask(planner, revisePrompt, {
        title: '根据意见修改计划',
        permission: 'read',
        resume: true,
        fullPrompt: join(planPrompt, section('Your previous plan', plan), revisePrompt),
      });
      if (!planTurn.ok) throw new Error(`修改计划失败：${planTurn.error}`);
      plan = planTurn.text;
    }
  }

  // ---------- 2. 实现 ↔ 评审 循环 ----------
  const snap = await snapshot(ctx.cwd);
  if (!snap) ctx.note('工作目录不是 git 仓库：评审者将直接阅读文件来检查改动。', 'info');

  const implPrompt = join(
    preamble(ctx, implementer, { permission: 'edit' }),
    section('Task', ctx.task),
    section(`Implementation plan (by ${planner.name})`, plan),
    section(
      'Your job',
      [
        'Implement the plan in the working directory. Make the actual file changes — do not just describe them.',
        checkCommand ? `After you finish, the orchestrator will run \`${checkCommand}\` to verify your work.` : '',
        'When done, reply with a short report: files changed, any deviation from the plan and why, anything left undone.',
      ]
        .filter(Boolean)
        .join('\n'),
    ),
  );

  let issues: Issue[] = [];
  let checkFailure: string | undefined;
  let implTurn: TurnResult | undefined;
  let lastVerdicts: { name: string; verdict: Verdict | null }[] = [];
  let approved = false;
  let round = 0;
  let changes: Changes | undefined;
  const history: string[] = [];

  for (round = 1; round <= maxRounds; round++) {
    ctx.phase(`第 ${round} 轮 · 实现`, round === 1 ? `${implementer.name} 按计划修改代码` : `${implementer.name} 根据评审意见修复`);
    if (round === 1) {
      implTurn = await ctx.ask(implementer, implPrompt, { title: '按计划实现', permission: 'edit', allowCommands: checkCommand ? [checkCommand] : [] });
    } else {
      const fixPrompt = join(
        `Round: ${round}`,
        'Your previous implementation was reviewed and needs fixes.',
        section('Review feedback', issuesList(issues)),
        checkFailure ? section(`Verification failed: \`${checkCommand}\``, '```\n' + checkFailure + '\n```') : '',
        'Fix all of the issues in the working directory, then reply with a short report of what you changed.',
      );
      implTurn = await ctx.ask(implementer, fixPrompt, {
        title: `根据评审意见修复（第 ${round} 轮）`,
        permission: 'edit',
        resume: true,
        fullPrompt: join(implPrompt, section('Previous rounds', history.join('\n\n')), fixPrompt),
        allowCommands: checkCommand ? [checkCommand] : [],
      });
    }
    if (!implTurn.ok) throw new Error(`实现失败：${implTurn.error}`);

    let check: { ok: boolean; exitCode: number | null; output: string } | undefined;
    if (checkCommand) {
      check = await ctx.check(checkCommand, ctx.cwd, `第 ${round} 轮验证`);
      checkFailure = check.ok ? undefined : check.output;
    }
    changes = snap ? await changesSince(ctx.cwd, snap, 40_000) : undefined;

    ctx.phase(`第 ${round} 轮 · 评审`, reviewers.map((r) => r.name).join('、'));
    const reviewPrompt = (reviewerIdx: number) =>
      join(
        preamble(ctx, reviewers[reviewerIdx], { permission: 'read' }),
        `Round: ${round}`,
        section('Task', ctx.task),
        section('Plan', plan),
        section(`Implementer's report (${implementer.name})`, replyOf(implTurn!)),
        changes
          ? section(
              'Changes made in this run',
              changes.empty
                ? '(no file changes detected)'
                : `${changes.stat}\n\n\`\`\`diff\n${changes.patch}\n\`\`\`\n(If this is truncated or you need more context, read the files in the working directory.)`,
            )
          : section('Changes', 'Not a git repository — inspect the files in the working directory directly.'),
        check
          ? section(
              `Verification: \`${checkCommand}\` → ${check.ok ? 'PASSED' : `FAILED (exit code ${check.exitCode})`}`,
              check.ok ? '' : '```\n' + check.output.slice(-6000) + '\n```',
            )
          : '',
        round > 1 ? section('Issues raised in the previous round (check they are fixed)', issuesList(issues)) : '',
        section(
          'Your job',
          'Review the changes critically against the task and the plan: correctness, edge cases, missing requirements, tests, code quality, security. Only block approval for real problems (bugs, missing requirements, failing verification), not for style nitpicks.',
        ),
        jsonFormat(
          {
            approved: false,
            summary: 'one-paragraph verdict',
            issues: [{ severity: 'high', description: 'what is wrong and how to fix it', file: 'path/to/file (optional)' }],
          },
          'Set "approved" to true only if the work is complete and correct. severity is one of: high, medium, low.',
        ),
      );

    const results = await mapLimit(reviewers, ctx.maxParallel, (r, i) =>
      ctx.askJson(r, reviewPrompt(i), { title: `评审（第 ${round} 轮）`, permission: 'read', parse: parseVerdict }),
    );
    lastVerdicts = results.map((res, i) => ({
      name: who(reviewers[i]),
      verdict: res.status === 'fulfilled' ? res.value.data : null,
    }));
    for (const res of results) if (res.status === 'rejected') throw res.reason;

    const allApproved = lastVerdicts.every((v) => v.verdict?.approved);
    const reviewerIssues = lastVerdicts.flatMap((v) =>
      v.verdict ? (v.verdict.approved ? [] : v.verdict.issues) : [{ severity: 'medium', description: `${v.name} 没有给出可解析的评审结论` }],
    );
    issues = [
      ...reviewerIssues,
      ...(check && !check.ok ? [{ severity: 'high', description: `Verification command \`${checkCommand}\` failed (exit code ${check.exitCode}).` }] : []),
    ];
    history.push(`Round ${round} review feedback:\n${issuesList(issues)}`);

    if (allApproved && (!check || check.ok)) {
      approved = true;
      ctx.note(`第 ${round} 轮评审全部通过 ✅`, 'success');
      break;
    }
    ctx.note(
      `第 ${round} 轮未通过：${issues.length} 个问题${severityCounts(issues) ? `（${severityCounts(issues)}）` : ''}${round < maxRounds ? '，打回给实现者修复。' : '。'}`,
      'warn',
      { mistake: true },
    );
  }

  // ---------- 3. 结果 ----------
  const finalRound = Math.min(round, maxRounds);
  const md = [
    approved ? `**结论：评审通过 ✅**（共 ${finalRound} 轮）` : `**结论：达到最大轮数（${maxRounds}）仍未通过 ⚠️**`,
    '',
    `- 规划：${who(planner)}`,
    `- 实现：${who(implementer)}`,
    `- 评审：${reviewers.map(who).join('、')}`,
    '',
    '### 评审意见',
    ...lastVerdicts.map((v) => `- **${v.name}**：${v.verdict ? `${v.verdict.approved ? '通过' : '不通过'} — ${v.verdict.summary}` : '无可解析结论'}`),
    !approved && issues.length ? `\n### 遗留问题\n${issuesList(issues)}` : '',
    changes && !changes.empty ? `\n### 改动概览\n\`\`\`\n${changes.stat}\n\`\`\`` : '',
    implTurn ? `\n### 实现者最终报告\n${implTurn.text}` : '',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
  ctx.result(approved ? '流水线完成' : '流水线结束（未完全通过）', md, { approved, rounds: finalRound });
}
