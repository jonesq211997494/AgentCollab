import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { styleName } from '../../shared/groups';
import type { CriterionStatus, GroupBlueprint, GroupConfig, GroupEvent, GroupTaskState, SuperviseVerdict, Usage } from '../../shared/types';
import type { ExportReportResult, SummaryHandoffResult } from '../../shared/workbench';

type History = { config: GroupConfig; events: GroupEvent[]; blueprint?: GroupBlueprint };
type Section = { title: string; text: string; depth: 2 | 3 };
const ordered = (events: GroupEvent[]) => [...events].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
/** 本地时间，比如 2026-12-10 21:30:05 */
const date = (ts: number) => {
  const d = new Date(ts), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const STATE: Record<GroupTaskState, string> = { start: '开始', done: '完成', failed: '失败', cancelled: '被停止', interrupted: '被中断' };
const ACTION: Record<'assign' | 'ask' | 'finish', string> = { assign: '分派', ask: '问你', finish: '收尾' };
const VERDICT: Record<SuperviseVerdict, string> = { on_track: '正常', drifting: '跑偏了', stalled: '卡住了', blocked: '被挡住了', done: '做完了', approved: '通过', revise: '要修改' };
const CRITERION: Record<CriterionStatus, string> = { met: '达到', partial: '部分达到', unmet: '没达到', unknown: '不确定' };
/** 消息是谁发的：你、定时巡检，还是 CEO */
const sender = (e: Extract<GroupEvent, { type: 'group.message' }>) =>
  e.from?.kind === 'automation' ? `定时巡检「${e.from.name}」` : e.from?.kind === 'ceo' ? `CEO（${e.from.name}）` : '你';
const decision = (e: Extract<GroupEvent, { type: 'group.decision' }>, names?: Map<string, string>) =>
  [e.say, e.question, ...e.assignments?.map(a => `${names?.get(a.pid) ?? a.pid}：${a.instruction}`) ?? []].filter(Boolean).join('\n');
const escape = (s: string) => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
function clip(s: string, size: number) { return s.length <= size ? s : size < 2 ? '…'.slice(0, size) : s.slice(0, size - 1) + '…'; }

function sections({ config, events, blueprint }: History, generated: string): Section[] {
  const members = config.members.map(m => `${m.label || m.id}（${m.agent}）`).join('、') || '—';
  const result: Section[] = [{ depth: 2, title: '项目组信息', text: [`项目文件夹：${config.cwd}`, `协同方式：${styleName(config.style)}`, `成员：${members}`, `导出时间：${generated}`, config.goal && `目标：${config.goal}`].filter(Boolean).join('\n') }];
  if (blueprint) result.push({ depth: 2, title: `项目蓝图 · 第 ${blueprint.version} 版`, text: blueprint.markdown });
  result.push({ depth: 2, title: '过程记录', text: '' });
  const tools = new Map<string, Map<string, string>>(), titles = new Map<string, string>(), usage = new Map<string, Usage>();
  const names = new Map(config.members.map(m => [m.id, m.label || m.id]));
  for (const e of ordered(events)) {
    const entry = (title: string, text: string) => result.push({ depth: 3, title: `${date(e.ts)} · ${title}`, text });
    switch (e.type) {
      case 'group.task': entry(`任务 · ${e.title}`, [STATE[e.state] ?? e.state, e.error, e.accepted !== undefined && `验收：${e.accepted ? '通过' : '没通过'}`].filter(Boolean).join(' · ')); break;
      case 'group.message': entry(`${sender(e)}的消息`, e.text); break;
      case 'group.decision': entry(`负责人的安排 · ${ACTION[e.action] ?? e.action}`, decision(e, names)); break;
      case 'ask': entry('问你', e.question); break;
      case 'answer': entry('你的回答', [e.choice, e.note].filter(Boolean).join(' · ')); break;
      case 'turn.start': titles.set(e.turnId, e.title); entry(`开始一步 · ${names.get(e.pid) ?? e.pid}`, e.title); break;
      case 'turn.event':
        if (e.event.type === 'usage') usage.set(e.turnId, { ...usage.get(e.turnId), ...e.event.usage });
        if (e.event.type === 'tool') {
          const seen = tools.get(e.turnId) ?? new Map<string, string>();
          seen.set(e.event.id, e.event.name || e.event.kind); tools.set(e.turnId, seen);
        }
        break;
      case 'turn.end': {
        if (e.usage) usage.set(e.turnId, { ...usage.get(e.turnId), ...e.usage });
        const counts = new Map<string, number>();
        for (const tool of tools.get(e.turnId)?.values() ?? []) counts.set(tool, 1 + (counts.get(tool) ?? 0));
        const stats = [...counts].map(([name, n]) => `${name} × ${n}`).join('、') || '无';
        entry(`做完一步 · ${names.get(e.pid) ?? e.pid}`, [titles.get(e.turnId), `用到的工具：${stats}`, e.ok ? '' : `失败：${e.error ?? '原因不明'}`, e.text].filter(Boolean).join('\n\n')); break;
      }
      case 'plan': entry(`规划 · 第 ${e.version} 版`, [e.summary, e.spec?.goal, ...e.steps.map(s => `${s.id}：${s.title}${s.deliverable ? ' —— ' + s.deliverable : ''}`)].filter(Boolean).join('\n')); break;
      case 'supervise': entry(`监工检查 · ${VERDICT[e.verdict] ?? e.verdict}`, [e.summary, ...e.issues, e.guidance].filter(Boolean).join('\n')); break;
      case 'acceptance': entry(`验收 · ${e.passed ? '通过' : '没通过'}`, [e.summary, ...e.criteria.map(c => `${CRITERION[c.status] ?? c.status}：${c.text}`), ...e.issues.map(i => i.description)].join('\n')); break;
      case 'result': entry(`结果 · ${e.title}`, e.markdown); break;
    }
  }
  let input = 0, output = 0, cached = 0, cost = 0;
  for (const u of usage.values()) { input += u.inputTokens ?? 0; output += u.outputTokens ?? 0; cached += u.cachedTokens ?? 0; cost += u.costUsd ?? 0; }
  result.push({ depth: 2, title: '用量合计', text: `Token 合计：${input + output}（输入 ${input}，输出 ${output}，其中缓存 ${cached}）\n费用（agent 报告的）：$${cost.toFixed(4)}` });
  return result;
}
const css = `body{max-width:52rem;margin:3rem auto;padding:0 1.5rem;color:#222;font:16px/1.55 system-ui,sans-serif}h1,h2,h3{line-height:1.25;overflow-wrap:anywhere}h2{border-bottom:1px solid #bbb;padding-bottom:.3em}h3{font-size:1.05em}p{white-space:pre-wrap;overflow-wrap:anywhere}@media print{body{margin:0;max-width:none;font-size:11pt}h1,h2,h3{break-after:avoid}@page{margin:18mm}}`;
export async function exportGroupReport(opts: History & { format: 'markdown' | 'html'; outputDir?: string }): Promise<ExportReportResult> {
  const generated = date(Date.now()), title = oneLine(opts.config.name) || '项目组战报';
  const blocks = sections(opts, generated);
  const html = opts.format === 'html';
  const content = html
    ? `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>${css}</style></head><body><main><h1>${escape(title)}</h1>\n${blocks.map(b => `<section><h${b.depth}>${escape(b.title)}</h${b.depth}>${b.text ? `<p>${escape(b.text)}</p>` : ''}</section>`).join('\n')}\n</main></body></html>\n`
    : [`# ${title}`, ...blocks.map(b => `${'#'.repeat(b.depth)} ${b.title}${b.text ? '\n\n' + b.text : ''}`)].join('\n\n') + '\n';
  const filename = `战报-${title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 50)}-${randomUUID().slice(0, 8)}.${html ? 'html' : 'md'}`;
  const report: ExportReportResult = { format: opts.format, content, filename };
  if (opts.outputDir) {
    const dir = resolve(opts.outputDir);
    await mkdir(dir, { recursive: true });
    report.savedPath = join(dir, filename);
    await writeFile(report.savedPath, content, { flag: 'wx', encoding: 'utf8' });
  }
  return report;
}

export function buildSummaryHandoff(opts: History & { maxChars?: number }): SummaryHandoffResult {
  const { config, blueprint } = opts;
  const requests: string[] = [], conclusions: string[] = [], decisions: string[] = [];
  const open = new Map<string, string>();
  const names = new Map(config.members.map(m => [m.id, m.label || m.id]));
  let turnCount = 0, messageCount = 0;
  for (const e of ordered(opts.events)) {
    switch (e.type) {
      case 'group.message': requests.push(e.text); messageCount++; break;
      case 'group.task':
        if (e.state === 'start' || e.state === 'interrupted' || e.state === 'failed') open.set(`task:${e.taskId}`, `${e.title}（${e.state === 'start' ? '没做完' : STATE[e.state]}）`);
        else open.delete(`task:${e.taskId}`);
        break;
      case 'ask': open.set(`ask:${e.askId}`, e.question); break;
      case 'answer': open.delete(`ask:${e.askId}`); decisions.push(e.note ? `${e.choice}：${e.note}` : e.choice); break;
      case 'group.decision': decisions.push(`${ACTION[e.action] ?? e.action}：${decision(e, names)}`); break;
      case 'turn.end': turnCount++; conclusions.push(`${names.get(e.pid) ?? e.pid}：${e.text || e.error || '（没有回复）'}`); break;
      case 'result': conclusions.push(`${e.title}：${e.markdown}`); break;
      case 'acceptance': conclusions.push(`${e.passed ? '验收通过' : '验收没通过'}：${e.summary}`); break;
    }
  }
  // 先按种类分配篇幅再截断：很长的蓝图或者早先的要求，不能把最近的决定和结论挤出去
  const recent = (items: string[]) => items.slice(-6).reverse().map(s => clip(oneLine(s), 700)).join('\n');
  const fields = [ ['目标', oneLine(config.goal || config.name)], ['还没完成的任务和问题', recent([...open.values()])], ['提过的要求', recent(requests)], ['成员的结论', recent(conclusions)], ['做过的决定', recent(decisions)], ['项目蓝图', oneLine(blueprint?.markdown ?? '')] ].filter(([, value]) => value);
  const limit = Math.max(0, Math.floor(opts.maxChars ?? 8000));
  const intro = `接着「${oneLine(config.name)}」之前的工作。`;
  let room = Math.max(0, limit - intro.length - fields.reduce((n, [key]) => n + key.length + 3, 0));
  const allocated = fields.map(() => 0);
  for (const index of fields.map((_, i) => i).sort((a, b) => fields[a][1].length - fields[b][1].length)) {
    const count = allocated.filter((v) => !v).length;
    allocated[index] = Math.min(fields[index][1].length, Math.floor(room / count));
    room -= allocated[index];
  }
  const summary = clip([intro, ...fields.map(([key, value], i) => `${key}：${clip(value, allocated[i])}`)].join('\n\n'), limit);
  return { summary, charCount: summary.length, turnCount, messageCount };
}
