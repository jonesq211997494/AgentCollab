import { findMentions, memberNames, REPORTER_ALIASES, REPORTER_NAME, REPORTER_PID } from '../../shared/groups';
import type { AgentId, CollabApi, GroupDetail, GroupEvent, GroupSummary } from '../../shared/types';
import type { CageNodeStatus, WeComSyncResult } from '../../shared/workbench';
import { buildGroupCatalogCard, statusNames } from './formatter';
import type { WeComTemplateCard } from './protocol';

export interface CommandHost extends Pick<CollabApi, 'listGroups' | 'getGroup' | 'sendGroupMessage' | 'cancelGroupTask' | 'requestGroupReport' | 'answerGroup'> {
  nameOf(id: AgentId): string;
  getCageStatus(cwd: string): Promise<CageNodeStatus>;
}

export interface CommandContext {
  groupId?: string;
  syncedGroupIds?: Set<string>;
  replayHistoryCount: number;
  syncGroups(): Promise<WeComSyncResult>;
  replayHistory(groupId: string, count?: number): Promise<{ count: number; chunks: string[] }>;
  checkActive(): void;
  bind(groupId: string | null): void;
  recordEcho(groupId: string, text: string): () => void;
}
export type CommandOutput = string | { text: string; card?: WeComTemplateCard; followUpChunks?: string[] };

export function stripLeadingBotMention(text: string, memberNamesList: string[], hasReporter: boolean): string {
  const trimmed = text.trim();
  const mention = /^@([^\s@]+)(?:\s+|$)/u.exec(trimmed);
  if (!mention) return trimmed;
  const lower = trimmed.toLowerCase();
  const names = hasReporter ? [...memberNamesList, ...REPORTER_ALIASES] : memberNamesList;
  // Some generated names contain spaces, e.g. "Claude Code #2".
  const isMember = names.some(name => {
    const prefix = `@${name.toLowerCase()}`;
    return lower.startsWith(prefix) && (!lower[prefix.length] || /\s/u.test(lower[prefix.length]));
  });
  return isMember ? trimmed : trimmed.slice(mention[0].length);
}

const help = [
  '**AgentCollab 企业微信指令**',
  '`/groups` 项目组列表 · `/bind 序号|名称|ID` 绑定当前会话（也可用 `/use`） · `/unbind` 解除绑定',
  '`/sync` 同步项目组 · `/history [条数]` 回放历史 · 绑定时加 `--no-history` 可跳过回放',
  '`/status` 查看项目组、待决事项和 Claude Cage 状态',
  '`/answer 序号|选项ID|选项名 [补充说明]` 回答提问，也可以直接回复数字',
  '`/stop` 停止任务 · `/report` 请求汇报 · `/help` 查看帮助',
  '直接发消息即可交给项目组，使用 @成员 可指定回复的人。',
].join('\n');

function pendingAsk(events: GroupEvent[]) {
  const answered = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'answer') answered.add(e.askId);
    if (e.type === 'ask' && !answered.has(e.askId)) return e;
  }
}

function roster(names: Record<string, string>, reporter: boolean) {
  const labels = Object.values(names);
  if (reporter) labels.push(REPORTER_NAME);
  return labels.map(n => `@${n}`).join('、') || '暂无成员';
}

function cageInfo(c: CageNodeStatus) {
  const lines = [`Claude Cage：${c.connected ? '在线' : '离线'} · ${c.mountActive ? `已挂载 (${c.mode})` : '未挂载'}`];
  lines.push(`席位：${!c.seat ? '未知' : c.seat.anyBusy ? `占用中 ${c.seat.holder}`.trim() : '空闲'}`);
  const quota = c.quota;
  const limits = [quota?.fiveHourPercent !== undefined && `5h ${quota.fiveHourPercent}%`,
    quota?.sevenDayPercent !== undefined && `7d ${quota.sevenDayPercent}%`].filter(Boolean);
  if (limits.length) lines.push(`官方额度：${limits.join(' · ')}`);
  return lines.join('\n');
}

function matchAnswer(input: string, options: { id: string; label: string }[]) {
  // Prefer the longest complete option name (labels and supplementary notes can both contain spaces).
  const choices = options.flatMap((option, i) => [String(i + 1), option.id, option.label].map(key => ({ key, option })));
  const match = choices.filter(c => c.key).sort((a, b) => b.key.length - a.key.length).find(({ key }) =>
    input === key || (input.startsWith(key) && /\s/u.test(input[key.length] ?? '')));
  if (match) return { option: match.option, note: input.slice(match.key.length).trim() || undefined };
}

async function bindGroup(host: CommandHost, ctx: CommandContext, target: GroupSummary, history: boolean): Promise<{ text: string; followUpChunks: string[] }> {
  const { config } = await host.getGroup(target.id);
  ctx.checkActive();
  ctx.bind(target.id);
  const names = memberNames(config.members, id => host.nameOf(id));
  const text = `已绑定项目组「${target.name}」。成员：${roster(names, Boolean(config.reporter))}`;
  const followUpChunks = history && ctx.replayHistoryCount > 0 ? (await ctx.replayHistory(target.id, ctx.replayHistoryCount)).chunks : [];
  return { text, followUpChunks };
}

/**
 * A card button click. The returned card is the catalog after the click (the new binding marked as selected)
 * so the bridge can replace the clicked card with aibot_respond_update_msg; the text goes out as a push.
 */
export async function handleCardEvent(host: CommandHost, ctx: CommandContext, eventKey: string):
Promise<{ text: string; card?: WeComTemplateCard; followUpChunks?: string[] }> {
  const groups = await host.listGroups();
  ctx.checkActive();
  const target = eventKey.startsWith('ac:bind:') && groups.find(g => g.id === eventKey.slice('ac:bind:'.length));
  if (!target) {
    const catalog = buildGroupCatalogCard(groups, ctx.groupId, ctx.syncedGroupIds);
    return { text: eventKey === 'ac:list' ? catalog.markdown : '目录已更新，请使用 /groups 重新选择项目组。', card: catalog.card };
  }
  const bound = await bindGroup(host, ctx, target, true);
  return { ...bound, card: buildGroupCatalogCard(groups, target.id, ctx.syncedGroupIds).card };
}

export async function handleCommand(host: CommandHost, ctx: CommandContext, raw: string): Promise<CommandOutput> {
  const { groupId } = ctx;
  let detail: GroupDetail | undefined;
  // Only a leading mention needs a roster before parsing. /bind and /groups still work if the old group was deleted.
  if (groupId && raw.trimStart().startsWith('@')) detail = await host.getGroup(groupId).catch(() => undefined);
  ctx.checkActive();
  const namesFor = (d: GroupDetail) => memberNames(d.config.members, id => host.nameOf(id));
  const text = stripLeadingBotMention(raw, detail ? Object.values(namesFor(detail)) : [], Boolean(detail?.config.reporter));
  const [, token = '', arg = ''] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(text) ?? [];
  const command = token.toLowerCase();
  switch (command) {
    case '/help': case '/h': case '帮助': return help;
    case '/sync': case '/同步': case '/groups': case '/list': case '/ls': {
      const sync = command === '/sync' || command === '/同步' ? await ctx.syncGroups() : undefined;
      const catalog = buildGroupCatalogCard(await host.listGroups(), groupId, ctx.syncedGroupIds);
      return { text: sync ? `${sync.summary}\n\n${catalog.markdown}` : catalog.markdown, card: catalog.card };
    }
    case '/bind': case '/use': {
      const groups = await host.listGroups();
      const query = arg.replace(/(?:^|\s)--no-history(?=\s|$)/gi, '').trim().toLowerCase();
      const partial = query ? groups.filter(g => g.name.toLowerCase().includes(query)) : [];
      const target = (/^[1-9]\d*$/.test(query) && groups[Number(query) - 1]) ||
        groups.find(g => g.id.toLowerCase() === query || g.name.toLowerCase() === query) || (partial.length === 1 && partial[0]);
      if (!target) return `请使用 /bind 序号、名称或 ID 选择项目组。\n${buildGroupCatalogCard(groups, groupId, ctx.syncedGroupIds).markdown}`;
      return bindGroup(host, ctx, target, !/(?:^|\s)--no-history(?:\s|$)/i.test(arg));
    }
    case '/unbind': ctx.bind(null); return '已解除当前会话的显式绑定。如已设置默认项目组，后续消息将发往默认组。';
  }
  if (!groupId) return `此会话还未绑定项目组。请用 /bind 序号 绑定。\n${buildGroupCatalogCard(await host.listGroups()).markdown}`;
  if (['/history', '/replay', '/历史'].includes(command)) {
    if (arg && !/^-?\d+$/.test(arg)) return '请使用 /history [条数]（1 到 30）。';
    const count = arg ? Math.max(1, Math.min(30, Number(arg))) : ctx.replayHistoryCount || 8;
    const history = await ctx.replayHistory(groupId, count);
    return { text: history.chunks[0] || '暂无可回放的历史记录。', followUpChunks: history.chunks.slice(1) };
  }
  detail ??= await host.getGroup(groupId);
  ctx.checkActive();
  const names = namesFor(detail);
  const reporter = Boolean(detail.config.reporter);
  const groupName = detail.config.name;
  const ask = pendingAsk(detail.events);
  switch (command) {
    case '/status': {
      const lines = [`**【${groupName}】${statusNames[detail.summary.status]}**`, `成员：${roster(names, reporter)}`];
      if (ask) lines.push(`待回复：${ask.question}`, ...ask.options.map((o, i) => `${i + 1}. ${o.label}`));
      try { lines.push(cageInfo(await host.getCageStatus(detail.config.cwd))); }
      catch { lines.push('Claude Cage：暂时无法获取状态'); }
      return lines.join('\n');
    }
    case '/stop': case '/cancel': await host.cancelGroupTask(groupId); return `已请求停止「${groupName}」的任务。`;
    case '/report': await host.requestGroupReport(groupId); return `已向「${groupName}」请求汇报。`;
    case '/answer': case '/a': {
      if (!ask) return '当前没有待回复的提问。';
      const match = matchAnswer(arg, ask.options);
      if (!match) return `请选择有效选项：\n${ask.options.map((o, i) => `${i + 1}. ${o.label}`).join('\n')}`;
      await host.answerGroup(groupId, ask.askId, match.option.id, match.note);
      return `已确认「${match.option.label}」。`;
    }
  }
  if (text.startsWith('/') || !text) return help;
  const quick = /^\d+$/.test(text) && ask?.options[Number(text) - 1];
  if (ask && quick) {
    await host.answerGroup(groupId, ask.askId, quick.id);
    return `已确认「${quick.label}」。`;
  }
  const mentions = findMentions(text, names, reporter);
  const forget = ctx.recordEcho(groupId, text);
  try { await host.sendGroupMessage(groupId, text, mentions); }
  catch (error) { forget(); throw error; }
  const targets = mentions.map(id => `@${id === REPORTER_PID ? REPORTER_NAME : names[id]}`).join('、');
  return `已送达「${groupName}」${targets ? `：${targets}` : '。'}`;
}
