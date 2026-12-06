// 项目组的提示词：成员干活、回复 @ 他的消息、负责人（主持）安排下一步、汇报员汇报。
// 和协作模式一样用英文写（指令遵循更稳），要求 agent 用你在组里用的语言回答。
import { COORDINATOR_PID, isLedStyle, memberRole } from '../../shared/groups';
import type { AgentId, GroupConfig, PermissionLevel } from '../../shared/types';
import { ACCESS, join, section } from '../engine/prompts';

/** 聊天记录里的一条（给成员和主持看的） */
export interface ConvEntry {
  /** user：你；system：结果；COORDINATOR_PID：主持的安排；其余是成员编号 */
  who: string;
  name: string;
  text: string;
  ts: number;
  /** 你发的消息的编号 */
  msgId?: string;
  failed?: boolean;
}

/** 给汇报员看的动态（比聊天记录多了工具调用、验证命令、提示等） */
export interface ActivityLine {
  ts: number;
  text: string;
}

export interface PromptEnv {
  config: GroupConfig;
  /** 成员编号 → 组里的称呼 */
  names: Record<string, string>;
  agentName: (id: AgentId) => string;
  conv: ConvEntry[];
  /** 成员的专长（成员编号 → 岗位、主攻、技能等级；不是员工或者还没有专长的没有） */
  staff?: Record<string, string>;
}

export interface PromptPair {
  /** 没有可以续接的会话时发的完整提示词 */
  full: string;
  /** 续接会话时只发新的部分 */
  delta: string;
  /** 这次看到了第几条聊天记录（发完后记下来，下次只发后面的） */
  upTo: number;
}

const ACCESS_SHORT: Record<PermissionLevel, string> = { read: 'read-only', edit: 'can edit files', full: 'full access' };

export function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…(truncated)` : t;
}

export function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** 回答用什么语言：组名、项目说明或你发的消息里有中文就明确要求中文 */
export function languageRule(env: Pick<PromptEnv, 'config' | 'conv'>): string {
  const texts = [env.config.name, env.config.goal ?? '', ...env.conv.filter((e) => e.who === 'user').map((e) => e.text)];
  if (texts.some((t) => CJK.test(t))) return 'Write everything for humans in Simplified Chinese (简体中文) — the language the user uses in this group.';
  return 'Write everything for humans in the same natural language the user uses in this group.';
}

/** 聊天记录：最近的若干条（太长就从前面截掉） */
export function recentConv(entries: ConvEntry[], maxEntries = 30, maxChars = 24_000, perEntry = 3000): string {
  const out: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const line = `**[${e.name}]** ${clip(e.text, perEntry)}`;
    if (out.length >= maxEntries || (out.length && used + line.length > maxChars)) {
      omitted = i + 1;
      break;
    }
    out.unshift(line);
    used += line.length;
  }
  if (!out.length) return '';
  return (omitted ? `(${omitted} earlier messages omitted)\n\n` : '') + out.join('\n\n');
}

export function teamList(env: PromptEnv, o: { ids: boolean; me?: string }): string {
  const c = env.config;
  return c.members
    .map((m, i) => {
      const who = `${env.names[m.id]} (${env.agentName(m.agent)})`;
      const duty = isLedStyle(c.style) ? m.duty?.trim() || 'general member' : memberRole(c.style, m);
      const spec = env.staff?.[m.id];
      const marks = [m.id === c.coordinator && isLedStyle(c.style) ? 'coordinator' : '', m.id === o.me ? 'you' : ''].filter(Boolean);
      return `- ${o.ids ? `M${i + 1} · ` : ''}${who} — ${duty} — ${ACCESS_SHORT[m.permission]}${spec ? ` — specialties: ${spec}` : ''}${marks.length ? ` (${marks.join(', ')})` : ''}`;
    })
    .join('\n');
}

function notes(env: PromptEnv): string {
  return section('Group notes (pinned by the user)', env.config.goal ?? '');
}

/** 成员干活或者回复 @ 他的消息 */
export function memberPrompts(
  env: PromptEnv,
  me: { id: string; permission: PermissionLevel },
  ask: { kind: 'assign'; instruction: string; from: string } | { kind: 'direct'; text: string },
  seen: number,
  /** 规划师的任务卡（交给全组的任务才有） */
  card = '',
): PromptPair {
  const c = env.config;
  const m = c.members.find((x) => x.id === me.id);
  const name = env.names[me.id] ?? me.id;
  const coord = isLedStyle(c.style) && c.coordinator ? env.names[c.coordinator] : undefined;
  const intro = [
    `You are **${name}**, a member of the AI agent work group "${c.name}" in AgentCollab.${m?.duty?.trim() && isLedStyle(c.style) ? ` Your responsibility in the group: ${m.duty.trim()}.` : ''}`,
    coord ? `The group's coordinator is ${coord}; it decides who does what next. The user (a human) can also talk to the group.` : 'The user (a human) talks to the group.',
    '',
    'Group members:',
    teamList(env, { ids: false, me: me.id }),
    '',
    `Project folder (your working directory): ${c.cwd}`,
    `Access: ${ACCESS[me.permission]}`,
    `Language: ${languageRule(env)}`,
    "Other members only see your final reply, so make it self-contained: what you did (files changed, commands run, results) or what you found. If you need something from another member, say so and mention them as @name — the coordinator will route it.",
  ].join('\n');
  const job =
    ask.kind === 'assign'
      ? section(`Your assignment (from ${ask.from})`, ask.instruction)
      : section(
          'The user is talking to you directly',
          `${ask.text}\n\nReply to the user. If they asked you to do something, do it within your access level and report what you did.`,
        );
  const fresh = env.conv.slice(seen).filter((e) => e.who !== me.id);
  return {
    full: join(intro, notes(env), section('Group conversation so far (oldest first)', recentConv(env.conv) || '(no messages yet)'), card, job),
    delta: join(section('New in the group since your last turn', recentConv(fresh, 40, 30_000) || '(nothing new)'), card, job),
    upTo: env.conv.length,
  };
}

function decisionFormat(finishOnly: boolean): string {
  const finish = '```json\n{"action": "finish", "summary": "final summary for the user in Markdown: what was done, results, what they should check"}\n```';
  if (finishOnly)
    return ['## Response format', 'First write a few sentences of reasoning. Then END your reply with exactly ONE fenced JSON block:', '', finish, 'The JSON must be valid.'].join('\n');
  return [
    '## Response format',
    'First write a few sentences of reasoning. Then END your reply with exactly ONE fenced JSON block — one of these three shapes:',
    '',
    '```json\n{"action": "assign", "say": "one or two sentences to the group about the plan", "assignments": [{"member": "M2", "instruction": "exactly what to do, self-contained"}], "parallel": false}\n```',
    '```json\n{"action": "ask_user", "question": "what you need the user to tell or decide"}\n```',
    finish,
    'The JSON must be valid: double-quoted keys and strings, no comments, no trailing commas.',
  ].join('\n');
}

/** 主持安排下一步 */
export function coordinatorPrompts(
  env: PromptEnv,
  o: { step: number; maxSteps: number; finishNow: boolean; card?: string; planned?: boolean; supervised?: boolean },
  seen: number,
): PromptPair {
  const c = env.config;
  const me = c.coordinator ?? c.members[0]?.id;
  const name = (me && env.names[me]) || 'Coordinator';
  const ids = c.members.map((m, i) => `M${i + 1} = ${env.names[m.id]}${m.id === me ? ' (you)' : ''}`).join(', ');
  const intro = [
    `You are **${name}**, the coordinator of the AI agent work group "${c.name}" in AgentCollab. You plan the work, assign it to members (you may assign work to yourself too — you will do it in a separate step), keep things moving, ask the user only when really needed, and wrap up when the user's request is handled. In this step you only DECIDE; do not change any files.`,
    '',
    'Group members:',
    teamList(env, { ids: true, me }),
    '',
    `Project folder: ${c.cwd}`,
    `Language: ${languageRule(env)}`,
  ].join('\n');
  const guide = o.finishNow
    ? 'You have reached the step limit for this request. Finish now with action "finish": summarize for the user what was done, what is left, and anything they should check.'
    : [
        'Decide the next step toward completing the user\'s latest request(s).',
        '- "assign": give one or more members a concrete, self-contained instruction. Members see the group conversation plus your instruction. Pick members whose responsibility, specialties and access fit — prefer the member who is most experienced in the kind of work (see "specialties"); read-only members cannot change files. Set "parallel": true only for independent work that does not touch the same files.',
        '- "ask_user": ask the user when you need information or a decision you cannot make yourself.',
        '- "finish": the request is handled (or cannot proceed). Write the final summary for the user.',
        'If a member asked another member for help, usually assign that. Do not redo work that is already done, and keep the number of steps small. If the user only asked a question that you can answer from the conversation, finish right away with the answer.',
        o.planned
          ? 'The planner has made a spec and a plan (see the task card). Follow it: assign the steps whose dependencies are done — independent steps in parallel when they do not touch the same files — adapt when reality differs, and do not start work that is out of scope.'
          : '',
        o.supervised
          ? 'A supervisor (监工) watches the work. Take its guidance seriously. When you finish, the supervisor checks the result against the acceptance criteria; if it does not pass, you continue by assigning fixes for exactly the gaps it lists. Do not finish while acceptance criteria are clearly unmet.'
          : '',
      ]
        .filter(Boolean)
        .join('\n');
  const job = join(section('Your job', `Step: ${o.step} (at most ${o.maxSteps} steps for this request)\nMember ids: ${ids}\n\n${guide}`), decisionFormat(o.finishNow));
  const fresh = env.conv.slice(seen).filter((e) => e.who !== COORDINATOR_PID);
  // 续接会话时，每个任务的第一步也带上成员名单（成员可能换了，专长也在长）
  const team = o.step === 1 ? section('Group members now (duties, access and specialties may have changed)', teamList(env, { ids: true, me })) : '';
  return {
    full: join(intro, notes(env), section('Group conversation so far (oldest first)', recentConv(env.conv) || '(no messages yet)'), o.card, job),
    delta: join(section('New in the group since your last decision', recentConv(fresh, 40, 30_000) || '(nothing new)'), team, o.card, job),
    upTo: env.conv.length,
  };
}

/** 汇报员：汇报进展，或者回答你的问题 */
export function reporterPrompts(
  env: PromptEnv,
  o: { reason: 'step' | 'interval' | 'final' | 'manual'; question?: string; now: string; since: ActivityLine[]; context: ActivityLine[] },
): { full: string; delta: string } {
  const c = env.config;
  const intro = [
    `You are the progress reporter (汇报员) of the AI agent work group "${c.name}" in AgentCollab. You do not do the work yourself: you watch what the members do and keep the user (a busy human) informed.`,
    '',
    'Group members:',
    teamList(env, { ids: false }),
    '',
    `Project folder: ${c.cwd} (you may read files to check details, read-only — keep it quick)`,
    `Language: ${languageRule(env)}`,
  ].join('\n');
  let job: string;
  if (o.question)
    job = `As the group's progress reporter, answer the user's question based on the group activity: ${o.question}\nBe direct and concise.`;
  else if (o.reason === 'final')
    job =
      "As the group's progress reporter, the task just ended. Write the final report for the user: the outcome, what changed (files, decisions), problems or risks, and what the user should check or do next. At most 8 short bullet points.";
  else
    job =
      "As the group's progress reporter, write a short progress update for the user: what got done since your last report, what is happening right now, problems or risks, and whether the user needs to do anything. 2-5 short bullet points, under 120 words. Do not repeat earlier reports. No JSON.";
  const lines = (list: ActivityLine[]) => list.map((l) => `[${hhmm(l.ts)}] ${l.text}`).join('\n');
  return {
    full: join(intro, notes(env), section('Group activity (oldest first)', lines(o.context) || '(nothing yet)'), section('Right now', o.now), section('Your job', job)),
    delta: join(section('New activity since your last report', lines(o.since) || '(nothing new)'), section('Right now', o.now), section('Your job', job)),
  };
}

/** 动态列表截短：最多 n 条、总长不超过 maxChars（留最近的） */
export function tailActivity(list: ActivityLine[], n = 80, maxChars = 16_000): ActivityLine[] {
  const out: ActivityLine[] = [];
  let used = 0;
  for (let i = list.length - 1; i >= 0 && out.length < n; i--) {
    used += list[i].text.length + 8;
    if (out.length && used > maxChars) break;
    out.unshift(list[i]);
  }
  return out;
}
