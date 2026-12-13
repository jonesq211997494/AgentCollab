// 内置演示 Agent：不调用任何模型，按提示词里要求的 JSON 字段返回确定性的模拟结果。
// 用途：离线体验各协作模式的流程、自动化测试。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStatus } from '../../shared/types';
import { newId, sleep } from '../util';
import type { AgentDriver, AgentRunOptions, AgentRunResult } from './types';

function labels(prompt: string, word: string): string[] {
  const set = new Set<string>();
  for (const m of prompt.matchAll(new RegExp(`${word} ([A-Z])\\b`, 'g'))) set.add(m[1]);
  return [...set].sort();
}

function jsonBlock(obj: unknown): string {
  return `\n\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

interface MockPlan {
  text: string;
  writeFile?: boolean;
}

/** 项目组的汇报员：汇报进展或者回答你的问题 */
function reporterPlan(p: string): MockPlan {
  if (p.includes("answer the user's question")) return { text: '这是汇报员的回答：目前大家在按安排推进，没有遇到阻塞。' };
  if (p.includes('the task just ended')) return { text: '- 结果：任务已经完成\n- 改动：成员按安排完成了各自的部分\n- 建议：检查一下 mock-output/ 里的文件' };
  return { text: '- 进展：有成员完成了一步\n- 现在：其余成员还在处理\n- 需要你做的：暂时没有' };
}

/** 提示词里某一节的内容（## 标题 到下一个 ## 标题） */
function sectionOf(p: string, title: string): string {
  const i = p.indexOf(`## ${title}`);
  if (i < 0) return '';
  const rest = p.slice(i + title.length + 3);
  const j = rest.search(/\n## /);
  return (j < 0 ? rest : rest.slice(0, j)).trim();
}

/**
 * 规划师：按你的要求里的字眼决定复杂度（「请问」问答、「简单」、「复杂」，默认中等），
 * 「先确认需求」时先问你一个问题；还没有蓝图时写一份；重新规划时把「跑偏」改成「纠偏」（演示重新规划之后回到正轨）。
 */
function plannerPlan(p: string): MockPlan {
  const revising = p.includes('## Revise the plan');
  const request = sectionOf(p, "The user's request") || /Goal: (.+)/.exec(p)?.[1] || '按你的回答完善后的目标';
  const replan = revising && p.includes('stalled or drifting');
  const req = replan ? request.replace(/跑偏/g, '纠偏') : request;
  const complexity = /请问|问一下/.test(req) && !revising ? 'trivial' : req.includes('复杂') ? 'complex' : req.includes('简单') ? 'simple' : 'standard';
  if (complexity === 'trivial') return { text: '这只是个问题，不用计划。' + jsonBlock({ complexity, summary: '直接回答你的问题。' }) };
  // 成员编号（自主协同：M1、M2…，跳过主持）或者预设流程的角色
  const team = sectionOf(p, 'Team (who will do the work)') || p;
  const ms = [...team.matchAll(/^- (M\d+) · .*?$/gm)].filter((m) => !m[0].includes('(coordinator')).map((m) => m[1]);
  const roles = /one of the roles in the flow \(([^)]+)\)/.exec(p)?.[1].split(/,\s*/) ?? [];
  const owners = ms.length ? ms : roles.length ? roles : ['M1'];
  const goal = `完成：${req.split('\n')[0].slice(0, 80)}`;
  const askFirst = !revising && req.includes('先确认需求');
  const steps =
    complexity === 'simple'
      ? [{ id: 'S1', title: '完成你要求的改动', owner: owners[0], depends_on: [], deliverable: '改动和说明', covers: ['A1', 'A2'] }]
      : [
          { id: 'S1', title: '实现主要部分', owner: owners[0], depends_on: [], deliverable: '主要改动', covers: ['A1'] },
          { id: 'S2', title: '补充测试和说明', owner: owners[1] ?? owners[0], depends_on: complexity === 'complex' ? ['S1'] : [], deliverable: '测试和文档', covers: ['A2'] },
        ];
  // 错误记忆的候选：都用上，标着「无关」的不用（离线演示「规划师挑相关的」）
  const cands = sectionOf(p, 'Lessons from past mistakes (candidates)');
  const useLessons = cands ? [...cands.matchAll(/^- (L\d+)(.*)$/gm)].filter((m) => !m[2].includes('无关')).map((m) => m[1]) : undefined;
  const blueprint = p.includes('(none yet') ? '<blueprint>\n# 项目蓝图\n\n## 目标\n演示项目：体验规划师和监工。\n\n## 里程碑\n- [进行中] 第一个任务\n</blueprint>\n\n' : '';
  return {
    text:
      `${revising ? '按新的情况调整了计划。' : '我把要求整理成 spec 和计划。'}\n\n${blueprint}` +
      jsonBlock({
        complexity,
        summary: revising ? '调整后的计划。' : '先实现主要部分，再补测试和说明。',
        spec: {
          goal,
          in_scope: ['你要求的改动'],
          out_of_scope: ['和要求无关的重构'],
          requirements: ['按要求完成改动'],
          acceptance: [
            { id: 'A1', text: '主要改动完成', verify: '查看 mock-output/ 里的文件' },
            { id: 'A2', text: '有测试和说明', verify: '查看说明文件' },
          ],
          constraints: ['不要改动无关文件'],
          assumptions: ['沿用现有的项目结构'],
          risks: [],
        },
        questions: askFirst ? [{ question: '这次的改动要兼容旧版本吗？', blocking: true }] : [],
        steps,
        ...(useLessons ? { use_lessons: useLessons } : {}),
      }),
  };
}

/**
 * 监工：计划都通过；检查进展时，目标里有「跑偏」就判跑偏（重新规划后目标变成「纠偏」，回到正轨）；
 * 验收时目标里有「返工」，第 1 轮不通过（演示返工），之后通过。
 */
function supervisorPlan(p: string): MockPlan {
  if (p.includes('"plan_ok"')) return { text: '计划覆盖了要求，验收标准可以验证。' + jsonBlock({ plan_ok: true, issues: [], suggestions: '' }) };
  if (p.includes('"verdict"')) {
    // 只看 spec 那一节（你的原话里有「跑偏」不算，重新规划之后目标里就没有了）
    if (sectionOf(p, 'Spec and plan').includes('跑偏')) {
      return {
        text:
          '成员在做和目标无关的事。' +
          jsonBlock({ verdict: 'drifting', progress: 20, criteria: [{ id: 'A1', status: 'partial', note: '只做了一部分' }], issues: ['偏离了目标'], guidance: '回到 spec 的目标上', ask_user: '' }),
      };
    }
    return {
      text:
        '进展正常。' +
        jsonBlock({ verdict: 'on_track', progress: 60, criteria: [{ id: 'A1', status: 'met', note: '主要改动已完成' }], issues: [], guidance: '接着完成剩下的步骤', ask_user: '' }),
    };
  }
  const round = Number(/Acceptance check, round (\d+)/.exec(p)?.[1] ?? '1');
  const fail = p.includes('返工') && round === 1;
  return {
    text:
      (fail ? '还差测试和说明。' : '逐条核对过了，都满足。') +
      jsonBlock({
        passed: !fail,
        summary: fail ? '主要改动完成了，但还缺测试和说明。' : '验收标准都满足了。',
        criteria: [
          { id: 'A1', status: 'met', note: '查看了改动' },
          { id: 'A2', status: fail ? 'unmet' : 'met', note: fail ? '没有找到说明文件' : '说明文件齐全' },
        ],
        issues: fail ? [{ severity: 'high', description: '缺少测试和说明', file: 'mock-output/' }] : [],
      }),
  };
}

/**
 * 监工（没配监工时是记录员）总结教训：按出错的迹象记——验收没通过、跑偏或停滞、评审打回、验证没通过、你中途插话各记一条；
 * 已经记过的（提醒过团队的、相似的里面有同样标题的）报「又犯了」，不重复记。
 */
function reflectPlan(p: string): MockPlan {
  const signs = sectionOf(p, 'Signs that something went wrong in this task');
  const known = new Map<string, string>();
  for (const t of ['Lessons the team was given for this task', 'Similar lessons already recorded']) {
    for (const m of sectionOf(p, t).matchAll(/^- (L\d+)(?: \[[^\]]*\])? (.+?) — /gm)) known.set(m[2].trim(), m[1]);
  }
  const want: { title: string; mistake: string; lesson: string; scope: 'global' | 'project'; severity: string; tags: string[] }[] = [];
  if (/Acceptance round \d+ did not pass/.test(signs)) {
    want.push({
      title: '交付前先补齐测试和说明',
      mistake: '第一轮验收时缺少测试和说明，被监工打回重做。',
      lesson: '交付前对照验收标准逐条自查，测试和说明要和代码一起交。',
      scope: 'global',
      severity: 'high',
      tags: ['测试', '文档'],
    });
  }
  if (/Supervisor check \d+: (drifting|stalled)/.test(signs)) {
    want.push({
      title: '做之前先对照 spec 的目标',
      mistake: '成员做了和目标无关的事，监工判断偏离目标，重新规划后才回到正轨。',
      lesson: '开工前和每做完一步都对照 spec 的目标和范围，范围外的事先不做。',
      scope: 'project',
      severity: 'medium',
      tags: ['规划'],
    });
  }
  if (/轮未通过|复核未通过/.test(signs)) {
    want.push({
      title: '提交评审前先自查错误处理和测试',
      mistake: '第一轮评审发现缺少错误处理和单元测试，打回给实现者修复。',
      lesson: '提交评审前先检查边界输入的错误处理，并给新函数补上单元测试。',
      scope: 'global',
      severity: 'medium',
      tags: ['评审', '测试'],
    });
  }
  if (/Verification .* failed/.test(signs)) {
    want.push({
      title: '说做完之前先跑一遍验证',
      mistake: '改完之后验证命令没有通过。',
      lesson: '说「做完了」之前先自己跑一遍验证命令，确认通过再交。',
      scope: 'project',
      severity: 'medium',
      tags: ['测试'],
    });
  }
  if (signs.includes('The user stepped in')) {
    want.push({
      title: '动手前先看组里的最新消息',
      mistake: '你在任务进行中补充了要求，团队一开始没有照着做。',
      lesson: '每一步开始前先看组里有没有新的要求，有就先按新的要求调整。',
      scope: 'global',
      severity: 'medium',
      tags: ['沟通'],
    });
  }
  const lessons = want.filter((w) => !known.has(w.title)).map((w) => ({ ...w, agents: [] }));
  const repeated = want.filter((w) => known.has(w.title)).map((w) => known.get(w.title));
  return { text: `回顾了这次出的问题，记下 ${lessons.length} 条新的教训${repeated.length ? `，${repeated.length} 条是以前犯过的` : ''}。` + jsonBlock({ lessons, repeated }) };
}

/**
 * 项目组的主持：第 1 步把活分给其他成员（只有自己时分给自己），之后收尾。
 * 你的消息里有「先问我」时，第 1 步先问你一句（离线体验「主持先问你」）；你回复后再分活。
 */
function coordinatorPlan(p: string): MockPlan {
  const step = Number(/Step: (\d+)/.exec(p)?.[1] ?? '1');
  const canAssign = p.includes('"action": "assign"');
  const ids = [...(/Member ids: (.+)/.exec(p)?.[1] ?? 'M1 = 成员').matchAll(/(M\d+) = [^,]*?( \(you\))?(?:,|$)/g)];
  const others = ids.filter((m) => !m[2]).map((m) => m[1]);
  const targets = others.length ? others : ids.map((m) => m[1]).slice(0, 1);
  // 上次安排之后组里只有你说的话（比如回复了主持的问题）：还没人干活，接着分活
  const fresh = p.split('## New in the group since your last decision')[1]?.split('## Your job')[0] ?? '';
  const speakers = [...fresh.matchAll(/^\*\*\[(.+?)\]\*\*/gm)].map((m) => m[1]);
  const onlyUser = speakers.length > 0 && speakers.every((s) => s === 'User');
  // 监工验收没通过、或者说跑偏了：接着安排（返工、纠偏）
  const redo = fresh.includes('NOT passed') || fresh.includes('Checkpoint: drifting');
  if (canAssign && step <= 1 && p.includes('先问我')) {
    return { text: '开始之前想先确认一下。' + jsonBlock({ action: 'ask_user', question: '这次先做哪一部分？直接在组里回复就行。' }) };
  }
  if (canAssign && (step <= 1 || onlyUser || redo)) {
    return {
      text:
        '先让大家分头处理。' +
        jsonBlock({
          action: 'assign',
          say: '我先把工作分给大家。',
          assignments: targets.map((member) => ({ member, instruction: '按你的职责处理用户的要求，完成后在组里说明结果。' })),
          parallel: targets.length > 1,
        }),
    };
  }
  return { text: '大家都完成了，我来总结。' + jsonBlock({ action: 'finish', summary: '大家完成了分配的工作：\n\n- 成员各自完成了自己的部分\n- 结果都已发到组里' }) };
}

/** 预设流程里各角色练到的技能（离线演示员工成长） */
const ROLE_SKILL: Record<string, string> = {
  planner: '方案规划',
  implementer: '编码实现',
  reviewer: '代码评审',
  lead: '任务拆解',
  worker: '编码实现',
  tester: '测试',
  contestant: '编码实现',
  member: '技术讨论',
  moderator: '主持讨论',
  chair: '方案决策',
  pro: '论证',
  con: '论证',
  judge: '方案决策',
  aggregator: '代码评审',
};

/**
 * 员工总结经验：练到的技能——已经有技能就接着练第一项，预设流程里按角色，否则「通用开发」；
 * 学到一条经验（每次都一样，演示「很像的不重复记」）；带着的旧经验都说帮上了忙。
 */
function growthPlan(p: string): MockPlan {
  const current = /^- (.+?) — (novice|skilled|proficient|expert)/m.exec(sectionOf(p, 'Your current skills'))?.[1];
  const role = /Your role in the "[a-z]+" flow: ([a-z]+)/.exec(p)?.[1];
  const skill = current ?? (role ? ROLE_SKILL[role] : undefined) ?? '通用开发';
  const used = [...sectionOf(p, 'Know-how you had for this task').matchAll(/^- (K\d+)/gm)].map((m) => m[1]);
  return {
    text:
      '回顾了这次做的事，记下学到的。' +
      jsonBlock({
        skills: [skill],
        notes: [{ text: '先读相关代码和说明再动手，改完自己跑一遍验证，再说明改了哪些文件。', skill, scope: 'global' }],
        used,
      }),
  };
}

/** 项目负责人选协同方式：按要求里的字眼选（没有对得上的、或者这次用不了，就自主协同），角色按成员顺序分 */
function chooserPlan(p: string): MockPlan {
  const req = sectionOf(p, "The user's request");
  const want: [RegExp, string][] = [
    [/评审|审查|review/i, 'review'],
    [/辩论|正反/, 'debate'],
    [/圆桌|讨论/, 'roundtable'],
    [/委员会|会审/, 'council'],
    [/流水线/, 'pipeline'],
    [/测试驱动|tdd/i, 'tdd'],
    [/分头|子任务/, 'lead'],
    [/擂台|竞赛/, 'arena'],
  ];
  const styles = sectionOf(p, 'Choose how the team works');
  const hit = want.find(([re, id]) => re.test(req) && styles.includes(`- "${id}" — `))?.[1];
  if (!hit) return { text: '这次的要求比较开放，我按步骤安排。' + jsonBlock({ style: 'auto', reason: '要求比较开放，由负责人按步骤安排最灵活。' }) };
  const line = styles.split('\n').find((l) => l.startsWith(`- "${hit}" — `)) ?? '';
  const roleSpecs = [...(/Roles: (.+)\.$/.exec(line)?.[1] ?? '').matchAll(/([a-z]+) \((\d+)/g)].map((m) => ({ key: m[1], min: Number(m[2]) }));
  const ids = [...sectionOf(p, 'Team members').matchAll(/^- (M\d+) · /gm)].map((m) => m[1]);
  const roles: Record<string, string> = {};
  let i = 0;
  for (const r of roleSpecs) for (let n = 0; n < r.min && i < ids.length; n++) roles[ids[i++]] = r.key;
  return { text: `这次的活很适合「${hit}」。` + jsonBlock({ style: hit, roles, reason: `这次的要求正好是这种活，按「${hit}」的流程做，按专长分好了角色。` }) };
}

/**
 * CEO：按你最新那句话里的字眼决定做什么（离线演示和测试用）。
 * 「招」招一个测试工程师；「建…组」加一个绝对路径就用它组建项目组；「交给 / 安排」把任务交给项目组；
 * 「进展」先查看第一个项目组、下一步再回复；「解聘」提议解聘；「调整 / 岗位」改第一个员工的岗位。
 * 项目组交回结果时汇报；你批准、拒绝提议时回应一句；有事没办成时下一步说明
 */
function ceoPlan(p: string): MockPlan {
  const job = sectionOf(p, 'Your job as CEO');
  const trigger = /Trigger: ([a-z ]+)/.exec(job)?.[1]?.trim() ?? 'user message';
  const step = Number(/Step: (\d+)/.exec(job)?.[1] ?? '1');
  const company = sectionOf(p, 'Company now');
  const said = sectionOf(p, 'New since your last step') || sectionOf(p, 'Conversation so far (oldest first)');
  const entries = said.split(/\n\n(?=\*\*\[)/);
  const lastOf = (who: RegExp) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const m = /^\*\*\[([^\]]+)\]\*\* ([\s\S]*)$/.exec(entries[i].trim());
      if (m && who.test(m[1])) return { who: m[1], text: m[2].trim() };
    }
    return undefined;
  };
  const say = (reply: string, actions: unknown[] = []) => ({ text: '（演示 CEO）我看了看公司现在的情况。' + jsonBlock({ reply, actions }) });
  if (trigger === 'team result') {
    const t = lastOf(/^Team "/);
    const group = t ? t.who.replace(/^Team "(.*)"$/, '$1') : '项目组';
    const done = t ? /\bis DONE\b/.test(t.text) : false;
    const task = t ? /Task "([^"]*)"/.exec(t.text)?.[1] ?? '' : '';
    return say(done ? `「${group}」做完了「${task}」，结果已经交回来了，你可以去项目组里看看改动。` : `「${group}」这次没做成「${task}」，我先把情况告诉你，需要的话我再安排一次。`);
  }
  if (trigger === 'decision') {
    const d = lastOf(/^Decision$/);
    return say(d && d.text.includes('APPROVED') ? '好的，已经按你批准的办了。' : '好的，那就先不这么做。');
  }
  if (step >= 2) {
    // 「**[Action result]** 查看 (look) done: 查看了「x」的情况」→「查看了「x」的情况」
    const what = (e: string) => e.replace(/^\*\*\[Action result\]\*\* /, '').split('\n')[0].replace(/^.*?\((?:[a-z_]+)\) (?:done|FAILED): /, '');
    const failed = entries.filter((e) => e.startsWith('**[Action result]**') && e.includes('FAILED'));
    if (failed.length) return say(`有 ${failed.length} 件事没办成：${what(failed[0])}`);
    const looked = entries.find((e) => e.startsWith('**[Action result]**') && e.includes('(look) done'));
    return say(looked ? `我看过了：${what(looked)}，目前进展正常。` : '都办好了。');
  }
  const last = lastOf(/^User$/)?.text ?? '';
  const names = [...company.matchAll(/^- E\d+ · (.+?) — /gm)].map((m) => m[1].trim());
  const teams = [...company.matchAll(/^- (T\d+) · "([^"]+)"/gm)].map((m) => ({ code: m[1], name: m[2] }));
  const agent = /^- ([\w.-]+) \(/m.exec(company.slice(company.indexOf('Agents (AI tools)')))?.[1] ?? 'mock';
  if (/进展/.test(last) && teams.length) return say('', [{ type: 'look', team: teams[0].code }]);
  const actions: Record<string, unknown>[] = [];
  let hired = '';
  if (/招/.test(last)) {
    hired = '小测';
    for (let i = 2; names.includes(hired); i++) hired = `小测${i}`;
    actions.push({ type: 'hire', name: hired, title: '测试工程师', focus: '自动化测试', intro: '负责写测试、找问题。', skills: ['测试'], agent, reason: '需要有人专门写测试' });
  }
  let team = teams[0]?.code ?? '';
  const folder = /(?:^|[\s在用到])((?:\/|~\/|[a-zA-Z]:[\\/])[^\s，。；、]+)/.exec(last)?.[1];
  if (/建/.test(last) && /组/.test(last) && folder) {
    const name = /建(?:一个|个)?([^\s，。在用]{1,12}?组)/.exec(last)?.[1] ?? '新项目组';
    const members = hired ? [hired] : names.length ? ['E1'] : [];
    actions.push({ type: 'create_team', name, folder, members, lead: members[0] ?? '', goal: '演示：CEO 组建的项目组' });
    team = name;
  }
  if (/交给|安排/.test(last) && team) actions.push({ type: 'assign', team, task: `请完成：${last.slice(0, 120)}` });
  if (/解聘/.test(last) && names.length) {
    // 「解聘小测2」：名字互相包含时认最长的那个
    const who = names.filter((n) => last.includes(n)).sort((a, b) => b.length - a.length)[0] ?? `E${names.length}`;
    actions.push({ type: 'fire', employee: who, reason: '你让我解聘' });
  }
  if (/调整|岗位/.test(last) && names.length) actions.push({ type: 'update_employee', employee: 'E1', title: '高级工程师', skills: ['代码评审'] });
  const label: Record<string, string> = { hire: '招人', create_team: '组建项目组', assign: '安排任务', fire: '提议解聘', update_employee: '调整岗位' };
  const reply = actions.length
    ? `好的，我来安排：${actions.map((a) => label[String(a.type)] ?? String(a.type)).join('、')}。`
    : `收到。公司现在有 ${names.length} 名员工、${teams.length} 个项目组，有事随时找我。`;
  return say(reply, actions);
}

function plan(o: AgentRunOptions): MockPlan {
  const p = o.prompt;
  const round = Number(/Round: (\d+)/.exec(p)?.[1] ?? '1');

  // CEO 的提示词里带着整段对话（里面可能有别的标记），最先认
  if (p.includes('## Your job as CEO')) return ceoPlan(p);

  // 选协同方式、总结经验的提示词标题很特别，最先认
  if (p.includes('## Choose how the team works')) return chooserPlan(p);
  if (p.includes('## Reflect and grow')) return growthPlan(p);
  // 项目组的提示词里可能带着之前的回复（里面有别的 JSON 字段），先认项目组的
  if (p.includes("As the group's progress reporter")) return reporterPlan(p);
  if (p.includes('## Lessons to record')) return reflectPlan(p);
  if (p.includes('"complexity"') || p.includes('## Revise the plan')) return plannerPlan(p);
  if (p.includes('"plan_ok"') || p.includes('"verdict"') || p.includes('"passed"')) return supervisorPlan(p);
  if (p.includes('"action": "finish"')) return coordinatorPlan(p);
  if (p.includes('"approved"')) {
    const approved = round >= 2;
    return {
      text:
        (approved ? '复查了最新改动，之前的问题都已修复，可以通过。' : '发现两个问题需要修复后再提交。') +
        jsonBlock({
          approved,
          summary: approved ? '改动符合需求，测试通过。' : '整体方向正确，但缺少错误处理和测试。',
          issues: approved
            ? []
            : [
                { severity: 'high', description: '缺少对空输入的错误处理' },
                { severity: 'medium', description: '没有为新函数补充单元测试' },
              ],
        }),
    };
  }
  if (p.includes('"subtasks"')) {
    return {
      text:
        '我把任务拆成三个子任务，其中第三个依赖前两个。' +
        jsonBlock({
          summary: '先并行完成数据层与界面层，再做集成。',
          subtasks: [
            { id: 'T1', title: '实现数据层', description: '编写数据读写模块', assignee: 'W1', dependsOn: [] },
            { id: 'T2', title: '实现界面层', description: '编写展示组件', assignee: 'W2', dependsOn: [] },
            { id: 'T3', title: '集成与收尾', description: '把数据层接入界面并补充说明文档', assignee: 'W1', dependsOn: ['T1', 'T2'] },
          ],
        }),
    };
  }
  if (p.includes('"scores"')) {
    const ls = labels(p, 'Solution');
    return {
      text:
        '逐个阅读了各方案的改动。' +
        jsonBlock({
          scores: ls.map((l, i) => ({ solution: l, score: 8 - i, comment: `方案 ${l} 结构清晰${i ? '，但细节略少' : ''}` })),
          best: ls[0] ?? 'A',
        }),
    };
  }
  if (p.includes('"ranking"')) {
    const ls = labels(p, 'Answer');
    return { text: '比较了各个答案的准确性与完整度。' + jsonBlock({ ranking: ls, comments: Object.fromEntries(ls.map((l) => [l, `答案 ${l} 观点明确`])) }) };
  }
  if (p.includes('"consensus"')) {
    const consensus = round >= 2;
    return {
      text:
        (consensus ? '各方观点已基本一致。' : '仍有分歧，需要继续讨论。') +
        jsonBlock({ consensus, summary: consensus ? '大家同意采用方案一。' : '在性能与可维护性的取舍上仍有分歧。', open_questions: consensus ? [] : ['是否需要缓存层？'] }),
    };
  }
  if (p.includes('"winner"')) {
    return {
      text: '综合双方论证，正方论据更充分。' + jsonBlock({ winner: 'pro', reasoning: '正方给出了可验证的收益，反方的风险可以通过渐进迁移缓解。', recommendation: '分阶段推进，先做试点。' }),
    };
  }
  if (p.includes('"findings"')) {
    return {
      text:
        '按分配的视角检查完毕。' +
        jsonBlock({
          findings: [
            { severity: 'high', title: '未校验用户输入', file: 'src/app.ts', line: 42, detail: '直接拼接到查询语句中', suggestion: '使用参数化查询' },
            { severity: 'low', title: '函数过长', file: 'src/app.ts', line: 10, detail: '超过 80 行', suggestion: '拆分为小函数' },
          ],
        }),
    };
  }
  const writes = o.permission !== 'read';
  // 提示词里带着错误记忆：回复里说一句记着哪几条（离线演示「成员收到了提醒」）
  const remembered = [...sectionOf(p, 'Lessons from past mistakes (avoid repeating them)').matchAll(/^- (L\d+)/gm)].map((m) => m[1]);
  // 带着自己的经验：也说一句（离线演示「员工带着经验干活」）
  const knowhow = [...sectionOf(p, 'Your know-how (notes you wrote for yourself after earlier tasks)').matchAll(/^- (K\d+)/gm)].map((m) => m[1]);
  const memo =
    (remembered.length ? `\n\n（记着之前的教训：${remembered.join('、')}）` : '') + (knowhow.length ? `\n\n（用上了自己的经验：${knowhow.join('、')}）` : '');
  return {
    text:
      (writes
        ? `已完成本步骤：新增了一个说明文件，并检查了相关代码。\n\n- 改动：mock-output/ 下新增文件\n- 状态：完成`
        : `这是演示 Agent 的回答（第 ${round} 轮）。\n\n1. 先梳理现有代码结构；\n2. 再权衡几种方案的利弊；\n3. 建议采用最简单、可回滚的方案。`) + memo,
    writeFile: writes,
  };
}

export const mockDriver: AgentDriver = {
  id: 'mock',
  async detect(): Promise<AgentStatus> {
    return { id: 'mock', installed: true, version: '内置', loggedIn: true };
  },
  async run(o): Promise<AgentRunResult> {
    const sessionId = o.resumeSessionId ?? newId('mock');
    try {
      o.onEvent({ type: 'session', sessionId, model: 'mock' });
      const p = plan(o);
      o.onEvent({ type: 'tool', id: 't1', name: 'Read', kind: 'read', title: '读取项目结构', status: 'running' });
      await sleep(120, o.signal);
      o.onEvent({ type: 'tool', id: 't1', name: 'Read', kind: 'read', title: '读取项目结构', status: 'done', output: '(模拟输出)' });
      if (p.writeFile) {
        const dir = join(o.cwd, 'mock-output');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${newId('change')}.md`);
        writeFileSync(file, `# 演示改动\n\n由演示 Agent 生成。\n`);
        o.onEvent({ type: 'tool', id: 't2', name: 'Write', kind: 'edit', title: `写入 ${file}`, status: 'done' });
      }
      for (let i = 0; i < p.text.length; i += 24) {
        await sleep(15, o.signal);
        o.onEvent({ type: 'text', text: p.text.slice(i, i + 24), delta: true });
      }
      const usage = { inputTokens: Math.ceil(o.prompt.length / 4), outputTokens: Math.ceil(p.text.length / 4) };
      o.onEvent({ type: 'usage', usage });
      return { ok: true, text: p.text, fullText: p.text, sessionId, usage };
    } catch {
      return { ok: false, text: '', cancelled: true, error: '已取消' };
    }
  },
};
