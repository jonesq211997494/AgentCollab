import { randomUUID } from 'node:crypto';
import { REPORTER_NAME, REPORTER_PID } from '../../shared/groups';
import { PLANNER_NAME, PLANNER_PID, SUPERVISOR_NAME, SUPERVISOR_PID } from '../../shared/oversight';
import { CHOOSER_PID, GROWTH_PID_PREFIX } from '../../shared/staff';
import type { GroupDetail, GroupEventBody, GroupSummary } from '../../shared/types';
import type { WeComBotConfig } from '../../shared/workbench';
import type { WeComTemplateCard } from './protocol';

export const statusNames = { idle: '🟢空闲', running: '🟡运行中', waiting: '🟠等待回复' };

// SDK 注释：按钮文案建议不超过 10 个字。按码位截断，不会切开表情。
const BUTTON_TEXT_MAX = 10;
const buttonText = (text: string) => Array.from(text).slice(0, BUTTON_TEXT_MAX).join('');

function catalogLines(groups: GroupSummary[], boundGroupId?: string, syncedGroupIds?: Set<string>) {
  return groups.map((g, i) => `${i + 1}. ${g.name} · ${statusNames[g.status]} · ${g.members.length}人` +
    (g.id === boundGroupId ? ' ★已绑定' : '') + (syncedGroupIds?.has(g.id) ? ' 🔗已建企微群' : ''));
}

/**
 * Catalog as Markdown plus a button card. Pass the clicked card's task_id to build the replacement for
 * aibot_respond_update_msg; WeCom only updates a card whose task_id matches the one it sent.
 */
export function buildGroupCatalogCard(groups: GroupSummary[], boundGroupId?: string, syncedGroupIds?: Set<string>, taskId?: string):
{ card?: WeComTemplateCard; markdown: string } {
  if (!groups.length) return { markdown: '暂无项目组，请先在 AgentCollab 中创建项目组。' };
  const markdown = ['**项目组列表**', ...catalogLines(groups, boundGroupId, syncedGroupIds)].join('\n');
  const buttons = groups.slice(0, groups.length > 6 ? 5 : 6).map(g => ({
    text: buttonText(g.name) || buttonText(g.id), style: g.id === boundGroupId ? 1 : 2, key: 'ac:bind:' + g.id,
  }));
  if (groups.length > 6) buttons.push({ text: '查看全部', style: 2, key: 'ac:list' });
  return { markdown, card: { card_type: 'button_interaction', main_title: { title: 'AgentCollab 项目组目录',
    desc: `共 ${groups.length} 个项目组，点击按钮切换当前会话绑定` }, button_list: buttons, task_id: taskId || 'ac_cat_' + randomUUID().slice(0, 12) } };
}

/** Plain-text welcome for enter_chat (msgtype text renders no Markdown). Kept within 2048 bytes. */
export function buildWelcomeText(groups: GroupSummary[], boundGroupId?: string, syncedGroupIds?: Set<string>, maxBytes = 2048): string {
  const head = '你好，这里是 AgentCollab。直接发消息就会交给当前会话绑定的项目组。';
  const tail = '发送 /bind 序号 绑定当前会话，/help 查看全部指令。';
  if (!groups.length) return `${head}\n暂无项目组，请先在 AgentCollab 中创建项目组。\n/help 查看全部指令。`;
  const lines = [head, '项目组：'];
  const rows = catalogLines(groups, boundGroupId, syncedGroupIds);
  const more = (n: number) => `……共 ${groups.length} 个项目组，发送 /groups 查看全部（还有 ${n} 个）`;
  const size = (extra: string[]) => Buffer.byteLength([...lines, ...extra, tail].join('\n'));
  for (let i = 0; i < rows.length; i++) {
    const rest = rows.length - i - 1;
    if (size(rest ? [rows[i], more(rest)] : [rows[i]]) > maxBytes) { lines.push(more(rows.length - i)); break; }
    lines.push(rows[i]);
  }
  lines.push(tail);
  return lines.join('\n');
}

function splitText(text: string, chars: number, bytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = start, size = 0, paragraph = start, line = start;
    while (end < text.length) {
      const cp = text.codePointAt(end)!;
      const width = cp > 0xffff ? 2 : 1;
      size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (size > bytes || end + width - start > chars) break;
      end += width;
      if (cp === 10) {
        if (line === end - 1 && line > start) paragraph = end;
        line = end;
      }
    }
    if (end === start) throw new RangeError('分段上限不足以容纳一个字符和页码');
    if (end < text.length) end = paragraph > start ? paragraph : line > start ? line : end;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function chunkMarkdownForWeCom(text: string, maxChars = 3500, maxBytes = 3900): string[] {
  if (!text) return [];
  if (text.length <= maxChars && Buffer.byteLength(text) <= maxBytes) return [text];
  // Reserve the actual digit width. Page numbering itself can push N from 9 to 10.
  for (let digits = 1; ; digits++) {
    const prefixLength = 2 * digits + 4;
    const parts = splitText(text, maxChars - prefixLength, maxBytes - prefixLength);
    if (String(parts.length).length <= digits) return parts.map((part, i) => `(${i + 1}/${parts.length})\n${part}`);
  }
}

const speakers: Record<string, string> = {
  [REPORTER_PID]: REPORTER_NAME, [PLANNER_PID]: PLANNER_NAME, [SUPERVISOR_PID]: SUPERVISOR_NAME,
};

export function formatGroupEvent(event: GroupEventBody, groupName: string, names: Record<string, string>,
  config: Pick<WeComBotConfig, 'pushMode' | 'pushTurns' | 'pushAsks' | 'pushTaskStatus'>): string | undefined {
  const full = config.pushMode === 'full';
  switch (event.type) {
    case 'turn.end': {
      if (!config.pushTurns || event.pid.startsWith(GROWTH_PID_PREFIX) || (!full && event.pid === CHOOSER_PID)) return;
      const text = event.text.trim();
      if (!text && event.ok) return;
      const speaker = names[event.pid] ?? speakers[event.pid] ?? event.pid;
      const timing = full ? ` · ${(event.durationMs / 1000).toFixed(1)}s` : '';
      const body = text || (!full && event.error) || '回合未完成';
      const error = full && !event.ok && event.error ? `\n> 错误：${event.error}` : '';
      return `**【${groupName}】${speaker}**${timing}${event.ok ? '' : ' ❌'}\n${body}${error}`;
    }
    case 'ask':
      if (!config.pushAsks) return;
      return [`**❓【${groupName}】${event.question}**`, event.detail, ...event.options.map((o, i) => `${i + 1}. ${o.label}`),
        '> 直接回复 `/answer 1`（或仅回复数字 `1`）即可确认继续，可附补充说明。'].filter(Boolean).join('\n');
    case 'group.task':
      if (!config.pushTaskStatus) return;
      switch (event.state) {
        case 'done': return `**✅【${groupName}】任务已完成**：${event.title}${event.accepted === undefined ? '' : event.accepted ? '（验收通过）' : '（未通过验收）'}`;
        case 'failed': return `**❌【${groupName}】任务失败**：${event.title}${event.error ? `\n> 错误：${event.error}` : ''}`;
        case 'cancelled': return `**⏹【${groupName}】任务已中止**：${event.title}`;
        case 'interrupted': return `**⏹【${groupName}】任务已中断**：${event.title}`;
        case 'start': return full ? `**▶【${groupName}】任务已开始**：${event.title}` : undefined;
      }
      return;
    case 'result':
      if (config.pushTaskStatus) return `**📄【${groupName}】${event.title || '任务结果'}**\n${event.markdown}`;
      return;
    case 'group.message':
      if (full || event.from) {
        const who = event.from?.kind === 'ceo' ? `CEO(${event.from.name})` : event.from?.kind === 'automation' ? `定时巡检(${event.from.name})` : '电脑端';
        return `**💬【${groupName}】${who}**：${event.text}`;
      }
      return;
  }
}

export function formatHistoryReplay(detail: GroupDetail, names: Record<string, string>, count: number,
  opts: Pick<WeComBotConfig, 'pushMode' | 'pushTurns' | 'pushAsks' | 'pushTaskStatus' | 'maxMsgChars'>) {
  const name = detail.config.name;
  const limit = Math.max(1, Math.min(30, Math.trunc(count) || 1));
  const items: string[] = [];
  let lastSeq: number | undefined;
  for (let i = detail.events.length - 1; i >= 0 && items.length < limit; i--) {
    const event = detail.events[i];
    if (event.type === 'group.task' && event.state === 'start') continue;
    const text = event.type === 'group.message' ? `**🧑【${name}】指令**：${event.text}` : formatGroupEvent(event, name, names, opts);
    if (!text) continue;
    lastSeq ??= event.seq;
    items.push(text);
  }
  const text = items.length ? `**📜【${name}】历史记录同步（最近 ${items.length} 条）**\n\n${items.reverse().join('\n\n')}` : '';
  // `text` lets a sender split for its own channel (the REST fallback allows only 2048 bytes per message).
  return { text, chunks: chunkMarkdownForWeCom(text, opts.maxMsgChars), count: items.length, lastSeq };
}
