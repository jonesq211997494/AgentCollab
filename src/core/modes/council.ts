// 委员会：独立作答 → 匿名互评排名（Borda 计分）→ 主席综合出最终答案
import type { Participant, RunContext, TurnResult } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { letter, mapLimit, shuffle } from '../util';
import { asArray, asObject, asString, mdEscape } from './common';

const normLabel = (s: string) => (/[A-Z]/.exec(s.toUpperCase().replace(/^(ANSWER|SOLUTION|方案|答案)\s*/i, ''))?.[0] ?? '');

function parseRanking(v: unknown, labels: string[]) {
  const o = asObject(v);
  const raw = asArray(o.ranking)
    .map((x) => normLabel(asString(x)))
    .filter((l) => labels.includes(l));
  if (!raw.length) return null;
  const ranking = [...new Set(raw)];
  for (const l of labels) if (!ranking.includes(l)) ranking.push(l);
  const comments: Record<string, string> = {};
  const c = o.comments;
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    for (const [k, val] of Object.entries(c)) comments[normLabel(k)] = asString(val);
  } else if (Array.isArray(c)) {
    for (const item of c) {
      const it = asObject(item);
      comments[normLabel(asString(it.answer ?? it.label))] = asString(it.comment ?? it.critique);
    }
  }
  return { ranking, comments };
}

interface Answer {
  m: Participant;
  turn: TurnResult;
  points: number;
}

export async function runCouncil(ctx: RunContext): Promise<void> {
  const members = ctx.byRole('member');
  const chair = ctx.one('chair');
  const peerReview = ctx.optBool('peerReview', true);

  // ---------- 1. 独立作答 ----------
  ctx.phase('独立作答', `${members.length} 位委员各自回答，互不可见`);
  const answerPrompt = (m: Participant) =>
    join(
      preamble(ctx, m, { permission: 'read' }),
      section('Question', ctx.task),
      section(
        'Your job',
        'Answer the question independently and as well as you can. You may read the code in the working directory to ground your answer. Be accurate and specific, and say so when you are unsure.',
      ),
    );
  const res = await mapLimit(members, ctx.maxParallel, (m) => ctx.ask(m, answerPrompt(m), { title: '独立作答', permission: 'read' }));
  const answers: Answer[] = [];
  res.forEach((r, i) => {
    if (r.status === 'rejected') throw r.reason;
    if (r.value.ok && r.value.text.trim()) answers.push({ m: members[i], turn: r.value, points: 0 });
    else ctx.note(`${members[i].name} 未能作答：${r.value.error ?? '空回复'}`, 'warn');
  });
  if (!answers.length) throw new Error('所有委员都未能给出答案');

  // ---------- 2. 匿名互评 ----------
  const critiques: string[] = [];
  const doReview = peerReview && answers.length >= 2;
  if (doReview) {
    ctx.phase('匿名互评', '委员们匿名评审并给其他人的答案排名');
    const seed = [...ctx.runId].reduce((a, ch) => a + ch.charCodeAt(0), 0);
    const reviews = await mapLimit(answers, ctx.maxParallel, async (rev, ri) => {
      const labeled = shuffle(
        answers.filter((a) => a !== rev),
        seed + ri * 104729,
      ).map((a, k) => ({ label: letter(k), a }));
      const prompt = join(
        preamble(ctx, rev.m, { permission: 'read' }),
        section('Question', ctx.task),
        'Other council members answered this question independently. Their answers are anonymized and shuffled:',
        ...labeled.map(({ label, a }) => section(`Answer ${label}`, a.turn.text)),
        section('Your job', 'Evaluate each answer for accuracy, completeness and insight, and point out concrete errors. Then rank them from best to worst.'),
        jsonFormat({ ranking: labeled.map((l) => l.label), comments: Object.fromEntries(labeled.map((l) => [l.label, 'critique'])) }),
      );
      const { data } = await ctx.askJson(rev.m, prompt, {
        title: '匿名评审与排名',
        permission: 'read',
        parse: (v) => parseRanking(v, labeled.map((l) => l.label)),
      });
      if (!data) {
        ctx.note(`${rev.m.name} 没有给出可解析的排名，忽略其评审。`, 'warn');
        return;
      }
      const n = labeled.length;
      data.ranking.forEach((label, k) => {
        const a = labeled.find((l) => l.label === label)?.a;
        if (a) a.points += n - 1 - k; // Borda 计分
      });
      for (const [label, text] of Object.entries(data.comments)) {
        const a = labeled.find((l) => l.label === label)?.a;
        if (a && text) critiques.push(`- On ${a.m.name}'s answer (reviewed by ${rev.m.name}): ${text}`);
      }
    });
    for (const r of reviews) if (r.status === 'rejected') throw r.reason;
  }

  // ---------- 3. 主席综合 ----------
  ctx.phase('主席综合', `${chair.name} 综合所有答案给出最终答案`);
  const ordered = [...answers].sort((a, b) => b.points - a.points);
  const chairPrompt = join(
    preamble(ctx, chair, { permission: 'read' }),
    section('Question', ctx.task),
    section(
      'Council answers',
      ordered.map((a) => `### ${a.m.name}${doReview ? ` (peer-review Borda points: ${a.points})` : ''}\n${a.turn.text}`).join('\n\n'),
    ),
    critiques.length ? section('Peer critiques', critiques.join('\n')) : '',
    section(
      'Your job',
      'As the chair, write the single best final answer to the question for the user: combine the strongest points of the answers and correct the errors the reviewers found. You may read the code to resolve disagreements. Do not describe the review process unless it matters for the answer. Use Markdown.',
    ),
  );
  const final = await ctx.ask(chair, chairPrompt, { title: '综合最终答案', permission: 'read' });
  if (!final.ok) throw new Error(`主席综合失败：${final.error}`);

  const table = doReview
    ? ['', '---', '**互评得分（Borda）**', '', '| 委员 | 得分 |', '|---|---|', ...ordered.map((a) => `| ${mdEscape(a.m.name)} | ${a.points} |`)].join('\n')
    : '';
  ctx.result('委员会最终答案', `${final.text}${table}`, { points: Object.fromEntries(ordered.map((a) => [a.m.id, a.points])) });
}
