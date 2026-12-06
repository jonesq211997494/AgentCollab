// 测试驱动结对：测试者先写（失败的）测试 → 实现者写代码直到测试命令通过 → 测试者复核没有作弊
import type { RunContext } from '../engine/context';
import { issuesList, join, jsonFormat, preamble, section } from '../engine/prompts';
import { changesSince, snapshot } from '../git';
import { parseVerdict, who, type Issue } from './common';

const block = (s: string) => '```\n' + s.slice(-6000) + '\n```';

export async function runTdd(ctx: RunContext): Promise<void> {
  const tester = ctx.one('tester');
  const impl = ctx.one('implementer');
  const testCommand = ctx.optString('testCommand');
  if (!testCommand) throw new Error('测试驱动结对模式需要填写「测试命令」');
  const maxRounds = ctx.optNumber('maxRounds', 4);
  const approveTests = ctx.optBool('approveTests', false);

  // ---------- 1. 写测试 ----------
  ctx.phase('编写测试', `${tester.name} 根据需求编写测试`);
  const testTurn = await ctx.ask(
    tester,
    join(
      preamble(ctx, tester, { permission: 'edit' }),
      section('Feature requirements', ctx.task),
      section(
        'Your job',
        [
          `Write automated tests for these requirements BEFORE the implementation exists (${impl.name} will implement it afterwards). The tests must run with: \`${testCommand}\`.`,
          '- Cover the main behaviour, edge cases and error cases in the requirements.',
          '- Do NOT write the implementation itself (minimal stubs only if strictly needed for the tests to load).',
          '- The tests are expected to FAIL right now.',
          'Finish with a short summary: the test files you created, what they cover, and the exact interface (module paths, function names and signatures) the implementer must provide.',
        ].join('\n'),
      ),
    ),
    { title: '编写测试', permission: 'edit', allowCommands: [testCommand] },
  );
  if (!testTurn.ok) throw new Error(`编写测试失败：${testTurn.error}`);
  let run = await ctx.check(testCommand, ctx.cwd, '新测试（预期失败）');
  if (run.ok) ctx.note('新写的测试已经全部通过——可能功能已经存在，或者测试不够严格。', 'warn');

  if (approveTests) {
    const ans = await ctx.askUser(
      '测试已写好，是否让实现者开始编码？',
      [
        { id: 'approve', label: '开始实现', primary: true },
        { id: 'cancel', label: '取消运行', danger: true },
      ],
      { detail: testTurn.text },
    );
    if (ans.choice === 'cancel') {
      ctx.note('你取消了运行。', 'warn');
      return;
    }
  }

  // ---------- 2. 实现 ↔ 测试 ↔ 复核 ----------
  const snap = await snapshot(ctx.cwd);
  const implFull = join(
    preamble(ctx, impl, { permission: 'edit' }),
    section('Feature requirements', ctx.task),
    section(`Tests written by ${tester.name}`, testTurn.text),
    section(`Current output of \`${testCommand}\` (exit code ${run.exitCode})`, block(run.output)),
    section(
      'Your job',
      'Implement the feature so that all the tests pass. Do NOT modify or delete the tests, and do not special-case the test inputs — write a genuine implementation that satisfies the requirements. When done, reply with a short summary.',
    ),
  );

  let feedback: Issue[] = [];
  let approved = false;
  let passed = false;
  let round = 0;
  let lastImpl = '';
  for (round = 1; round <= maxRounds; round++) {
    ctx.phase(`第 ${round} 轮 · 实现`, `${impl.name} 编写/修复实现`);
    const delta = join(
      `Round: ${round}`,
      run.ok ? '' : section(`The tests still fail — latest output of \`${testCommand}\` (exit code ${run.exitCode})`, block(run.output)),
      feedback.length ? section(`Review feedback from ${tester.name}`, issuesList(feedback)) : '',
      'Fix the implementation (not the tests) and reply with a short summary.',
    );
    const it = await ctx.ask(impl, round === 1 ? implFull : delta, {
      title: round === 1 ? '编写实现' : `修复实现（第 ${round} 轮）`,
      permission: 'edit',
      resume: round > 1,
      fullPrompt: round === 1 ? implFull : join(implFull, delta),
      allowCommands: [testCommand],
    });
    if (!it.ok) throw new Error(`实现失败：${it.error}`);
    lastImpl = it.text;

    run = await ctx.check(testCommand, ctx.cwd, `第 ${round} 轮测试`);
    if (!run.ok) {
      passed = false;
      feedback = [];
      ctx.note(`第 ${round} 轮：测试未通过（退出码 ${run.exitCode}）。`, 'warn');
      continue;
    }
    passed = true;

    ctx.phase(`第 ${round} 轮 · 复核`, `${tester.name} 检查实现是否真实满足需求`);
    const changes = snap ? await changesSince(ctx.cwd, snap, 30_000) : undefined;
    const { data } = await ctx.askJson(
      tester,
      join(
        preamble(ctx, tester, { permission: 'read' }),
        `Round: ${round}`,
        section('Feature requirements', ctx.task),
        section('Status', `The tests now pass (\`${testCommand}\`).`),
        changes
          ? section(`Changes made by ${impl.name} after the tests were written`, `${changes.stat}\n\n\`\`\`diff\n${changes.patch}\n\`\`\``)
          : section('Changes', 'Not a git repository — inspect the files in the working directory directly.'),
        section(
          'Your job',
          'Verify the implementation is genuine: the tests were not weakened or deleted, nothing is hard-coded to the test inputs, and the requirements are really met (including cases your tests may have missed).',
        ),
        jsonFormat({ approved: true, summary: 'one-paragraph verdict', issues: [{ severity: 'high', description: 'problem and how to fix it' }] }),
      ),
      { title: `复核实现（第 ${round} 轮）`, permission: 'read', parse: parseVerdict },
    );
    if (data?.approved) {
      approved = true;
      ctx.note('测试通过，且测试者复核通过 ✅', 'success');
      break;
    }
    feedback = data?.issues.length ? data.issues : [{ severity: 'medium', description: data?.summary || '测试者没有给出可解析的复核结论' }];
    ctx.note(`复核未通过：${feedback.length} 个问题，交回实现者。`, 'warn', { mistake: true });
  }

  const finalRound = Math.min(round, maxRounds);
  const md = [
    approved
      ? `**结论：测试通过并复核通过 ✅**（${finalRound} 轮）`
      : passed
        ? `**结论：测试已通过，但复核仍有问题 ⚠️**`
        : `**结论：达到最大轮数（${maxRounds}），测试仍未通过 ❌**`,
    '',
    `- 测试者：${who(tester)}`,
    `- 实现者：${who(impl)}`,
    `- 测试命令：\`${testCommand}\`（最后一次退出码 ${run.exitCode}）`,
    !approved && feedback.length ? `\n### 遗留问题\n${issuesList(feedback)}` : '',
    `\n### 测试说明\n${testTurn.text}`,
    lastImpl ? `\n### 实现说明\n${lastImpl}` : '',
  ].join('\n');
  ctx.result(approved ? 'TDD 完成' : 'TDD 结束', md, { approved, passed, rounds: finalRound });
}
