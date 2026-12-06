// 并行竞赛 + 匿名互评：每个参赛者在独立 worktree 实现同一任务 → 匿名交叉打分 → 你选择合并哪个方案
import type { Participant, RunContext, TurnResult, Worktree } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { abortMerge, commitAll, diffBetween, inspectRepo, mergeBranch } from '../git';
import { letter, mapLimit, shuffle, truncate } from '../util';
import { asArray, asNumber, asObject, asString, mdEscape, who } from './common';

interface Solution {
  c: Participant;
  wt: Worktree;
  turn?: TurnResult;
  changed: boolean;
  stat: string;
  patch: string;
  check?: { ok: boolean; exitCode: number | null; output: string };
  scores: { by: string; score: number; comment: string }[];
  bestVotes: number;
}

const normLabel = (s: string) => (/[A-Z]/.exec(s.toUpperCase().replace(/^(SOLUTION|ANSWER|方案|答案)\s*/i, ''))?.[0] ?? '');

function parseScores(v: unknown, labels: string[]) {
  const o = asObject(v);
  const scores = asArray(o.scores)
    .map((x) => {
      const s = asObject(x);
      return {
        label: normLabel(asString(s.solution ?? s.label ?? s.id)),
        score: Math.max(0, Math.min(10, asNumber(s.score, Number.NaN))),
        comment: asString(s.comment ?? s.reason ?? s.notes),
      };
    })
    .filter((s) => labels.includes(s.label) && Number.isFinite(s.score));
  if (!scores.length) return null;
  const best = normLabel(asString(o.best));
  return { scores, best: labels.includes(best) ? best : undefined };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export async function runArena(ctx: RunContext): Promise<void> {
  const contestants = ctx.byRole('contestant');
  if (contestants.length < 2) throw new Error('并行竞赛至少需要 2 个参赛者');
  const checkCommand = ctx.optString('checkCommand');
  const repo = await ctx.ensureRepo(true, '并行竞赛需要用 git worktree 给每个参赛者一份独立的代码副本。');
  if (!repo?.head) throw new Error('需要一个有提交记录的 git 仓库');
  if (repo.dirty) ctx.note('工作区有未提交的修改：参赛者将基于最近一次提交（HEAD）工作，未提交的修改不会被包含。', 'warn');
  const base = repo.head;

  try {
    ctx.phase('准备', '为每个参赛者创建独立的 worktree');
    const sols: Solution[] = [];
    for (const c of contestants) {
      sols.push({ c, wt: await ctx.createWorktree(`${c.id}-${c.agent}`, base), changed: false, stat: '', patch: '', scores: [], bestVotes: 0 });
    }

    // ---------- 1. 并行实现 ----------
    ctx.phase('并行实现', contestants.map((c) => c.name).join(' vs '));
    const implPrompt = (s: Solution) =>
      join(
        preamble(ctx, s.c, { cwd: s.wt.dir, permission: 'edit' }),
        section('Task', ctx.task),
        section(
          'Rules',
          [
            '- You are competing with other agents who solve the same task independently in their own copies of the repository. Your solution will be anonymously reviewed and scored by them.',
            '- Implement a complete, correct and clean solution directly in the working directory. Add or update tests where reasonable.',
            checkCommand ? `- The command \`${checkCommand}\` will be run on your solution.` : '',
            '- Do not run git commit; the orchestrator does it.',
            '- Finish with a concise summary of your approach and the files you changed.',
          ]
            .filter(Boolean)
            .join('\n'),
        ),
      );
    const impl = await mapLimit(sols, ctx.maxParallel, (s) =>
      ctx.ask(s.c, implPrompt(s), { title: '独立实现', cwd: s.wt.dir, permission: 'edit', allowCommands: checkCommand ? [checkCommand] : [] }),
    );
    impl.forEach((r, i) => {
      if (r.status === 'rejected') throw r.reason;
      sols[i].turn = r.value;
    });
    for (const s of sols) {
      s.changed = await commitAll(s.wt.dir, `${s.c.name} 的方案`);
      const d = await diffBetween(s.wt.dir, base, 'HEAD', 30_000);
      s.stat = d.stat;
      s.patch = d.patch;
    }

    if (checkCommand) {
      ctx.phase('运行验证', `在每个方案中运行 ${checkCommand}`);
      for (const s of sols) if (s.turn?.ok && s.changed) s.check = await ctx.check(checkCommand, s.wt.dir, `${s.c.name} 的方案`);
    }

    const valid = sols.filter((s) => s.turn?.ok && s.changed);
    for (const s of sols.filter((x) => !valid.includes(x))) {
      ctx.note(`${s.c.name} 的方案无效：${s.turn?.ok ? '没有产生任何文件改动' : (s.turn?.error ?? '执行失败')}`, 'warn');
    }
    if (!valid.length) {
      ctx.result('竞赛结束：没有有效方案', '所有参赛者都没有产出可用的改动。');
      return;
    }

    // ---------- 2. 匿名互评 ----------
    if (valid.length >= 2) {
      ctx.phase('匿名互评', '每位参赛者评审其他人的方案（匿名、顺序随机）');
      const seed = [...ctx.runId].reduce((a, ch) => a + ch.charCodeAt(0), 0);
      const reviewers = sols.filter((s) => s.turn?.ok);
      const reviews = await mapLimit(reviewers, ctx.maxParallel, async (rev, ri) => {
        const others = shuffle(
          valid.filter((s) => s !== rev),
          seed + ri * 7919,
        );
        if (!others.length) return null;
        const labeled = others.map((s, k) => ({ label: letter(k), s }));
        const prompt = join(
          preamble(ctx, rev.c, { cwd: rev.wt.dir, permission: 'read' }),
          section('Task', ctx.task),
          'You implemented your own solution to this task in your working directory. Now review the OTHER solutions below. They are anonymized and shuffled; judge them only on merit.',
          ...labeled.map(({ label, s }) =>
            section(
              `Solution ${label}`,
              [
                `**Author's summary:**\n${truncate(s.turn?.text ?? '', 2000)}`,
                s.check ? `**Verification \`${checkCommand}\`:** ${s.check.ok ? 'PASSED' : `FAILED (exit code ${s.check.exitCode})`}` : '',
                `**Diff stat:**\n${s.stat}`,
                '```diff\n' + s.patch + '\n```',
              ]
                .filter(Boolean)
                .join('\n\n'),
            ),
          ),
          section('Your job', 'Score each solution from 1 to 10 for correctness, completeness, code quality and tests. Be strict and specific; point out concrete bugs.'),
          jsonFormat({ scores: labeled.map(({ label }) => ({ solution: label, score: 7, comment: 'strengths and weaknesses' })), best: labeled[0].label }),
        );
        const { data } = await ctx.askJson(rev.c, prompt, {
          title: '匿名评审其他方案',
          cwd: rev.wt.dir,
          permission: 'read',
          parse: (v) => parseScores(v, labeled.map((l) => l.label)),
        });
        if (!data) {
          ctx.note(`${rev.c.name} 没有给出可解析的评分，忽略其评审。`, 'warn');
          return null;
        }
        for (const sc of data.scores) {
          const target = labeled.find((l) => l.label === sc.label)?.s;
          target?.scores.push({ by: rev.c.name, score: sc.score, comment: sc.comment });
        }
        const best = labeled.find((l) => l.label === data.best)?.s;
        if (best) best.bestVotes++;
        return data;
      });
      for (const r of reviews) if (r.status === 'rejected') throw r.reason;
    }

    // ---------- 3. 排名 ----------
    const ranking = [...valid].sort(
      (a, b) =>
        avg(b.scores.map((x) => x.score)) - avg(a.scores.map((x) => x.score)) ||
        Number(b.check?.ok ?? 0) - Number(a.check?.ok ?? 0) ||
        b.bestVotes - a.bestVotes,
    );
    const md = [
      '| 排名 | 参赛者 | 平均分 | 获评最佳 | 验证 | 分支 |',
      '|---|---|---|---|---|---|',
      ...ranking.map(
        (s, i) =>
          `| ${i === 0 ? '🏆 1' : i + 1} | ${who(s.c)} | ${s.scores.length ? avg(s.scores.map((x) => x.score)).toFixed(1) : '—'} | ${s.bestVotes} | ${s.check ? (s.check.ok ? '✅' : '❌') : '—'} | \`${s.wt.branch}\` |`,
      ),
      '',
      ...ranking.map((s) =>
        [
          `### ${s.c.name}`,
          `**作者说明：** ${truncate(s.turn?.text ?? '', 1200)}`,
          s.scores.length ? s.scores.map((x) => `- ${x.by} 打 ${x.score} 分：${mdEscape(x.comment)}`).join('\n') : '',
          '```\n' + s.stat + '\n```',
        ]
          .filter(Boolean)
          .join('\n\n'),
      ),
    ].join('\n');
    ctx.result('竞赛结果', md, { ranking: ranking.map((s) => ({ participant: s.c.id, branch: s.wt.branch, avg: avg(s.scores.map((x) => x.score)) })) });

    // ---------- 4. 合并 ----------
    const current = await inspectRepo(ctx.cwd);
    const ans = await ctx.askUser(
      `要把哪个方案合并到当前分支（${current.branch ?? 'HEAD'}）？`,
      [
        ...ranking.map((s, i) => ({ id: s.c.id, label: `${i === 0 ? '🏆 ' : ''}${s.c.name}${s.scores.length ? `（${avg(s.scores.map((x) => x.score)).toFixed(1)} 分）` : ''}`, primary: i === 0 })),
        { id: 'none', label: '都不合并（保留分支）' },
      ],
      { detail: '未合并的方案会保留在各自的分支上，之后可以用 git 手动查看或合并。' },
    );
    const chosen = ranking.find((s) => s.c.id === ans.choice);
    if (chosen) {
      const m = await mergeBranch(ctx.root ?? ctx.cwd, chosen.wt.branch, `AgentCollab：采用 ${chosen.c.name} 的方案`);
      if (m.ok) ctx.note(`已把 ${chosen.c.name} 的方案合并到 ${current.branch ?? '当前分支'}。`, 'success');
      else {
        if (m.conflicts.length) await abortMerge(ctx.root ?? ctx.cwd).catch(() => undefined);
        ctx.note(`自动合并失败，方案仍保留在分支 ${chosen.wt.branch}：\n${truncate(m.output, 600)}`, 'error');
      }
    } else {
      ctx.note(`没有合并任何方案。各方案分支：${ranking.map((s) => s.wt.branch).join('、')}`, 'info');
    }
  } finally {
    await ctx.cleanupWorktrees();
  }
}
