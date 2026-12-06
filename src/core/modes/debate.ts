// 辩论 + 裁判：正方立论 → 反方立论并反驳 → 多轮反驳 → 裁判裁决并给出建议
import type { Participant, RunContext } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { asObject, asString } from './common';

type Side = 'pro' | 'con';

function parseJudgement(v: unknown) {
  const o = asObject(v);
  const w = asString(o.winner).toLowerCase();
  if (!w) return null;
  const winner: Side | 'tie' = /pro|for|affirm|正方|支持/.test(w) ? 'pro' : /con|against|neg|反方|反对/.test(w) ? 'con' : 'tie';
  return { winner, reasoning: asString(o.reasoning), recommendation: asString(o.recommendation) };
}

export async function runDebate(ctx: RunContext): Promise<void> {
  const pro = ctx.one('pro');
  const con = ctx.one('con');
  const judge = ctx.one('judge');
  const rounds = ctx.optNumber('rounds', 2);
  const transcript: { side: Side; name: string; label: string; text: string }[] = [];
  const fmt = () => transcript.map((t) => `**${t.label} — ${t.name} (${t.side === 'pro' ? 'FOR' : 'AGAINST'}):**\n${t.text}`).join('\n\n');

  const roleIntro = (side: Side) =>
    side === 'pro'
      ? `You argue FOR the motion. Your opponent (${con.name}) argues AGAINST it. ${judge.name} will judge the debate. You may read the code in the working directory to support your arguments with concrete evidence.`
      : `You argue AGAINST the motion. Your opponent (${pro.name}) argues FOR it. ${judge.name} will judge the debate. You may read the code in the working directory to support your arguments with concrete evidence.`;
  const base = (p: Participant, side: Side) => join(preamble(ctx, p, { permission: 'read' }), section('Motion', ctx.task), section('Your role', roleIntro(side)));

  // ---------- 立论 ----------
  ctx.phase('立论', `${pro.name}（正方） vs ${con.name}（反方）`);
  const proOpen = await ctx.ask(
    pro,
    join(base(pro, 'pro'), section('Your turn: opening statement', 'Present your strongest arguments with concrete evidence, in under 350 words.')),
    { title: '正方立论', permission: 'read', resume: true },
  );
  if (!proOpen.ok) throw new Error(`正方立论失败：${proOpen.error}`);
  transcript.push({ side: 'pro', name: pro.name, label: 'Opening', text: proOpen.text });

  const conOpen = await ctx.ask(
    con,
    join(
      base(con, 'con'),
      section(`Opponent's opening statement (${pro.name})`, proOpen.text),
      section('Your turn: opening statement', 'Present your strongest counter-arguments with concrete evidence and rebut the opponent where they are weakest, in under 350 words.'),
    ),
    { title: '反方立论', permission: 'read', resume: true },
  );
  if (!conOpen.ok) throw new Error(`反方立论失败：${conOpen.error}`);
  transcript.push({ side: 'con', name: con.name, label: 'Opening', text: conOpen.text });

  // ---------- 反驳 ----------
  const rebut = 'Rebut the opponent\'s latest points directly and reinforce your position with evidence. Under 300 words. Do not repeat yourself.';
  let lastPro = proOpen.text;
  let lastCon = conOpen.text;
  for (let i = 1; i <= rounds; i++) {
    ctx.phase(`第 ${i} 轮反驳`);
    for (const side of ['pro', 'con'] as Side[]) {
      const p = side === 'pro' ? pro : con;
      const opp = side === 'pro' ? con : pro;
      const latest = side === 'pro' ? lastCon : lastPro;
      const turnSpec = section(`Your turn: rebuttal ${i} of ${rounds}`, rebut);
      const t = await ctx.ask(p, join(section(`Opponent's latest argument (${opp.name})`, latest), turnSpec), {
        title: `${side === 'pro' ? '正方' : '反方'}反驳 ${i}`,
        permission: 'read',
        resume: true,
        fullPrompt: join(base(p, side), section('Debate so far', fmt()), turnSpec),
      });
      if (!t.ok) {
        ctx.note(`${p.name} 反驳失败：${t.error}`, 'warn');
        continue;
      }
      transcript.push({ side, name: p.name, label: `Rebuttal ${i}`, text: t.text });
      if (side === 'pro') lastPro = t.text;
      else lastCon = t.text;
    }
  }

  // ---------- 裁决 ----------
  ctx.phase('裁决', `${judge.name} 评判并给出建议`);
  const { turn, data } = await ctx.askJson(
    judge,
    join(
      preamble(ctx, judge, { permission: 'read' }),
      section('Motion', ctx.task),
      section('Debate transcript', fmt()),
      section(
        'Your job',
        'Judge the debate on the strength of evidence and reasoning, not rhetoric (you may check claims against the code). Then give your own practical recommendation on the motion for the user.',
      ),
      jsonFormat({ winner: 'pro | con | tie', reasoning: 'why, citing the decisive arguments', recommendation: 'what the user should actually do' }),
    ),
    { title: '裁决', permission: 'read', parse: parseJudgement },
  );
  const label = { pro: `正方（${pro.name}）胜`, con: `反方（${con.name}）胜`, tie: '平局' };
  const md = data
    ? [`**裁决：${label[data.winner]}**`, '', `**理由：** ${data.reasoning}`, '', `**建议：** ${data.recommendation}`].join('\n')
    : turn.ok
      ? turn.text
      : `裁判未能给出裁决：${turn.error}`;
  ctx.result('辩论裁决', md, data ?? undefined);
}
