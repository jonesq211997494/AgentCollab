import { randomUUID } from 'node:crypto';

export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
export type ChatType = 'single' | 'group';
export interface WeComTemplateCard {
  card_type: 'button_interaction';
  main_title: { title: string; desc?: string };
  sub_title_text?: string;
  horizontal_content_list?: { keyname: string; value: string }[];
  button_list: { text: string; style: number; key: string }[];
  task_id: string;
}
type Dict = Record<string, unknown>;

export interface WeComFrame {
  cmd?: string;
  headers?: { req_id?: string };
  body?: Dict;
  errcode?: number;
  errmsg?: string;
}

function object(value: unknown): Dict {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Dict : {};
}

function content(value: unknown): string {
  const text = object(value).content;
  return typeof text === 'string' ? text : '';
}

export function parseFrame(raw: string): WeComFrame | undefined {
  try {
    const frame = object(JSON.parse(raw));
    const reqId = object(frame.headers).req_id;
    return {
      cmd: typeof frame.cmd === 'string' ? frame.cmd : undefined,
      headers: typeof reqId === 'string' ? { req_id: reqId } : undefined,
      body: object(frame.body),
      errcode: typeof frame.errcode === 'number' ? frame.errcode : undefined,
      errmsg: typeof frame.errmsg === 'string' ? frame.errmsg : undefined,
    };
  } catch { return undefined; }
}

export function parseCallback(frame: WeComFrame) {
  const body = frame.body ?? {};
  const from = object(body.from);
  const userId = String(from.userid ?? '');
  const chatType: ChatType = body.chattype === 'group' || body.chat_type === 2 ? 'group' : 'single';
  const chatId = String(body.chatid || body.roomid || (chatType === 'single' ? userId : ''));
  const reqId = frame.headers?.req_id;
  if (!chatId || !reqId) return;

  let text = '';
  switch (body.msgtype) {
    case 'text': text = content(body.text); break;
    case 'voice': text = content(body.voice); break;
    case 'mixed': {
      const items = object(body.mixed).msg_item;
      if (Array.isArray(items)) text = items.map(object).map(item => item.msgtype === 'text' ? content(item.text) : '[图片]').join('\n');
      break;
    }
    case 'image': text = '[收到图片]'; break;
    case 'file': text = '[收到文件]'; break;
    case 'video': text = '[收到视频]'; break;
  }
  const quote = content(object(body.quote).text);
  const event = object(body.event);
  const cardEvent = object(event.template_card_event);
  const eventKey = cardEvent.event_key ?? event.event_key;
  const taskId = cardEvent.task_id ?? event.task_id;
  return {
    reqId, msgId: String(body.msgid ?? ''), chatId, chatType, userId,
    userName: typeof from.name === 'string' ? from.name : undefined,
    text: quote ? `${text}\n\n> 引用：${quote}` : text,
    eventType: event.eventtype ?? body.eventtype,
    eventKey: typeof eventKey === 'string' ? eventKey : undefined,
    taskId: typeof taskId === 'string' ? taskId : undefined,
  };
}

export type Callback = NonNullable<ReturnType<typeof parseCallback>>;

/** eventtype of an aibot_event_callback frame, read without requiring a chat or sender (disconnected_event has neither). */
export function eventTypeOf(frame: WeComFrame): string | undefined {
  const body = frame.body ?? {};
  const type = object(body.event).eventtype ?? body.eventtype;
  return typeof type === 'string' ? type : undefined;
}

/** An error code returned by WeCom, either as a long-connection ack or from a REST call. */
export class WeComApiError extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

// 全局错误码 https://developer.work.weixin.qq.com/document/path/90313 :
// 45009 接口调用超过限制, 45033 接口并发调用超过限制, 846607 智能机器人发送消息频率超限,
// 810002 消息发送限制（回复时间或条数）, 701134 操作过于频繁。
const RATE_LIMIT_CODES = new Set([45009, 45033, 846607, 810002, 701134]);
export function isRateLimitError(error: unknown): error is WeComApiError {
  return error instanceof WeComApiError && RATE_LIMIT_CODES.has(error.code);
}

function request(cmd: string, body?: Dict): WeComFrame {
  return { cmd, headers: { req_id: randomUUID() }, ...(body ? { body } : {}) };
}

export const subscribeFrame = (botId: string, secret: string) => request('aibot_subscribe', { bot_id: botId, secret });
export const pingFrame = () => request('ping');
export const pushFrame = (chatId: string, type: ChatType, text: string) => request('aibot_send_msg', {
  chatid: chatId, chat_type: type === 'group' ? 2 : 1, msgtype: 'markdown', markdown: { content: text },
});
export const replyFrame = (reqId: string, text: string): WeComFrame => ({
  cmd: 'aibot_respond_msg', headers: { req_id: reqId },
  body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: text } },
});

// Welcome text for enter_chat. It must reuse the event's req_id and be sent within 5 seconds.
// The official example only shows msgtype text, so the catalog card is pushed separately with aibot_send_msg.
export const welcomeFrame = (reqId: string, text: string): WeComFrame => ({
  cmd: 'aibot_respond_welcome_msg', headers: { req_id: reqId }, body: { msgtype: 'text', text: { content: text } },
});
// Replaces the clicked card. Only valid for template_card_event, within 5 seconds, with the clicked card's task_id.
// Without userids WeCom replaces the card for everyone in the conversation, which matches a per-chat binding.
export const updateCardFrame = (reqId: string, card: WeComTemplateCard): WeComFrame => ({
  cmd: 'aibot_respond_update_msg', headers: { req_id: reqId }, body: { response_type: 'update_template_card', template_card: card },
});
export const pushCardFrame = (chatId: string, type: ChatType, card: WeComTemplateCard): WeComFrame => request('aibot_send_msg', {
  chatid: chatId, chat_type: type === 'group' ? 2 : 1, msgtype: 'template_card', template_card: card,
});
