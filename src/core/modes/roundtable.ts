// 圆桌讨论：成员轮流发言、互相回应；每轮后主持人判断是否达成共识；最后主持人总结
import type { Participant, RunContext, TurnResult } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { mapLimit } from '../util';
import { asArray, asBool, asObject, asString } from './common';

interface Entry {
  round: number;
  pid: string;
  name: string;
  text: string;
}

function parseConsensus(v: unknown) {
  const o = asObject(v);
  if (!('consensus' in o)) return null;
  return {
    consensus: asBool(o.consensus),
    summary: asString(o.summary),
    open: asArray(o.open_questions ?? o.openQuestions)
      .map((x) => asString(x))
      .filter(Boolean),
  };
}

const fmt = (entries: Entry[]) => entries.map((e) => `**[Round ${e.round}] ${e.name}:**\n${e.text}`).join('\n\n');

export async function runRoundtable(ctx: RunContext): Promise<void> {
  const members = ctx.byRole('member');
  const moderator = ctx.one('moderator');
  const rounds = ctx.optNumber('rounds', 3);
  const stopOnConsensus = ctx.optBool('stopOnConsensus', true);
  const parallel = ctx.optBool('parallel', false);
  const transcript: Entry[] = [];
  const seenUpTo = new Map<string, number>();

  const instructions = (r: number) =>
    [
      `Round ${r} of ${rounds}.`,
      'Give your view on the topic and engage with what the others said: agree or disagree with reasons, add missing considerations, correct mistakes, and move the group toward a well-founded conclusion.',
      'You may read the code in the working directory to support your points.',
      'Be concise (aim for under 300 words) and do not repeat points that were already made.',
    ].join(' ');

  const memberTurn = async (m: Participant, r: number, visible: Entry[]): Promise<TurnResult> => {
    const seen = seenUpTo.get(m.id) ?? 0;
    const fresh = visible.slice(seen).filter((e) => e.pid !== m.id);
    const full = join(
      preamble(ctx, m, { permission: 'read' }),
      section('Discussion topic', ctx.task),
      section('Discussion so far', visible.length ? fmt(visible) : 'Nobody has spoken yet — you open the discussion.'),
      section('Your turn', instructions(r)),
    );
    const delta = join(section('New messages since your last turn', fresh.length ? fmt(fresh) : '(none)'), section('Your turn', instructions(r)));
    seenUpTo.set(m.id, visible.length);
    return ctx.ask(m, delta, { title: `第 ${r} 轮发言`, permission: 'read', resume: true, fullPrompt: full });
  };

  let finalConsensus: string | undefined;
  for (let r = 1; r <= rounds; r++) {
    ctx.phase(`第 ${r} 轮讨论`, parallel ? '成员同时发言' : '成员依次发言');
    if (parallel) {
      const visible = [...transcript];
      const res = await mapLimit(members, ctx.maxParallel, (m) => memberTurn(m, r, visible));
      res.forEach((x, i) => {
        if (x.status === 'rejected') throw x.reason;
        if (x.value.ok) transcript.push({ round: r, pid: members[i].id, name: members[i].name, text: x.value.text });
        else ctx.note(`${members[i].name} 本轮发言失败：${x.value.error}`, 'warn');
      });
    } else {
      for (const m of members) {
        const t = await memberTurn(m, r, [...transcript]);
        if (t.ok) transcript.push({ round: r, pid: m.id, name: m.name, text: t.text });
        else ctx.note(`${m.name} 本轮发言失败：${t.error}`, 'warn');
      }
    }

    if (stopOnConsensus && r < rounds && transcript.length) {
      const prompt = join(
        preamble(ctx, moderator, { permission: 'read' }),
        `Round: ${r}`,
        section('Topic', ctx.task),
        section('Discussion transcript', fmt(transcript)),
        section('Your job', 'As the moderator, decide whether the participants have reached a substantive consensus on the main question (minor wording differences do not matter).'),
        jsonFormat({ consensus: false, summary: 'current state of agreement in 1-3 sentences', open_questions: ['remaining disagreement'] }),
      );
      const { data } = await ctx.askJson(moderator, prompt, { title: `判断共识（第 ${r} 轮后）`, permission: 'read', parse: parseConsensus });
      if (data?.consensus) {
        finalConsensus = data.summary;
        ctx.note(`主持人判断已达成共识：${data.summary}`, 'success');
        break;
      }
      if (data) ctx.note(`尚未达成共识：${data.summary}${data.open.length ? `（待解决：${data.open.join('；')}）` : ''}`, 'info');
    }
  }

  if (!transcript.length) throw new Error('没有任何成员成功发言');
  ctx.phase('总结', `${moderator.name} 输出结论`);
  const final = await ctx.ask(
    moderator,
    join(
      preamble(ctx, moderator, { permission: 'read' }),
      section('Topic', ctx.task),
      section('Full discussion', fmt(transcript)),
      finalConsensus ? section('Consensus you identified', finalConsensus) : '',
      section(
        'Your job',
        'Write the final conclusion for the user: the recommended answer or decision, the key reasons, points of agreement, remaining disagreements or risks, and concrete next steps. Use Markdown.',
      ),
    ),
    { title: '总结结论', permission: 'read' },
  );
  ctx.result('圆桌讨论结论', final.ok ? final.text : `主持人总结失败：${final.error}\n\n${fmt(transcript)}`, {
    rounds: Math.max(...transcript.map((e) => e.round)),
    consensus: Boolean(finalConsensus),
  });
}
