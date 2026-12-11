// 企业微信智能机器人：每个会话每分钟最多 30 条、每小时最多 1000 条，被动回复和主动推送共用这个额度。
// 见 https://developer.work.weixin.qq.com/document/path/101463 。超出时不丢消息，而是排到下一个可用的时间点再发。
export interface RateWindow { windowMs: number; max: number }
export const WECOM_CHAT_LIMITS: readonly RateWindow[] = [{ windowMs: 60_000, max: 30 }, { windowMs: 3_600_000, max: 1000 }];

export class ChatRateLimiter {
  // Per chat: reserved send times in ascending order (entries can lie in the future while messages wait).
  private readonly slots = new Map<string, number[]>();
  private readonly blocked = new Map<string, number>();
  private readonly longest: number;

  constructor(private readonly limits: readonly RateWindow[] = WECOM_CHAT_LIMITS, private readonly now = () => Date.now()) {
    this.longest = Math.max(...limits.map(l => l.windowMs));
  }

  /**
   * Reserves the earliest send time for this chat that keeps every window under its cap, after any earlier
   * reservation (so a chat's messages keep their order) and after any back-off from a WeCom rate-limit error.
   * Returns undefined and reserves nothing when that time would be later than `latest`.
   */
  reserve(chatId: string, latest = Infinity): number | undefined {
    const now = this.now();
    const list = (this.slots.get(chatId) ?? []).filter(t => t > now - this.longest);
    let at = Math.max(now, list.at(-1) ?? 0, this.blocked.get(chatId) ?? 0);
    // Every entry is <= at, so the window (at - windowMs, at] holds the newest entries. Moving `at` later
    // only shrinks the windows, so repeat until no cap is exceeded.
    for (let moved = true; moved;) {
      moved = false;
      for (const { windowMs, max } of this.limits) {
        const edge = list.length >= max ? list[list.length - max] + windowMs : 0;
        if (edge > at) { at = edge; moved = true; }
      }
    }
    if (list.length) this.slots.set(chatId, list); else this.slots.delete(chatId);
    if (at > latest) return;
    list.push(at);
    this.slots.set(chatId, list);
    if ((this.blocked.get(chatId) ?? 0) <= now) this.blocked.delete(chatId);
    return at;
  }

  /** WeCom reported a rate-limit error: nothing more goes to this chat before `until`. */
  block(chatId: string, until: number) {
    this.blocked.set(chatId, Math.max(until, this.blocked.get(chatId) ?? 0));
  }
}
