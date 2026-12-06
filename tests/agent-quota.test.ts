// Claude Code 运行时报告的 5 小时 / 每周额度：从 rate_limit_event 里取出来，交给「用量」
import { afterEach, describe, expect, it } from 'vitest';
import { claudeQuotaReadings, reportAgentQuota, setAgentQuotaSink, type AgentQuotaReading } from '../src/core/agent-quota';
import { createClaudeParser } from '../src/core/agents/claude';

let off: (() => void) | undefined;
afterEach(() => {
  off?.();
  off = undefined;
});

describe('Claude Code 额度读数', () => {
  const T = 1_800_000_000_000;

  it('unifiedWindows 里的 5 小时和每周：0–1 换成百分比，秒换成毫秒', () => {
    const r = claudeQuotaReadings(
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.42, resetsAt: 1_800_003_600 },
          seven_day: { utilization: 0.18, resetsAt: 1_800_300_000, status: 'allowed' },
          overage: { utilization: 0.5, resetsAt: 1 },
        },
      },
      T,
    );
    expect(r).toEqual([
      { agent: 'claude-code', limit: 'five_hour', usedPct: 42, resetsAt: 1_800_003_600_000, windowMin: 300, ts: T },
      { agent: 'claude-code', limit: 'seven_day', usedPct: 18, resetsAt: 1_800_300_000_000, windowMin: 10_080, ts: T },
    ]);
  });

  it('只带当前那一种额度（老版本）也认；不认识的、没有比例的、不是对象的都跳过', () => {
    expect(claudeQuotaReadings({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.91, resetsAt: 1_800_300_000 }, T)).toEqual([
      { agent: 'claude-code', limit: 'seven_day', usedPct: 91, resetsAt: 1_800_300_000_000, windowMin: 10_080, ts: T },
    ]);
    expect(claudeQuotaReadings({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1 }, T)).toEqual([]);
    expect(claudeQuotaReadings({ rateLimitType: 'overage', utilization: 0.5 }, T)).toEqual([]);
    expect(claudeQuotaReadings({ unifiedWindows: { seven_day: { utilization: 'x' } } }, T)).toEqual([]);
    expect(claudeQuotaReadings(null, T)).toEqual([]);
    expect(claudeQuotaReadings([1, 2], T)).toEqual([]);
    // 超出范围的夹到 0–100
    expect(claudeQuotaReadings({ unifiedWindows: { five_hour: { utilization: 1.3 } } }, T)[0]).toMatchObject({ usedPct: 100 });
    expect(claudeQuotaReadings({ unifiedWindows: { five_hour: { utilization: 1.3 } } }, T)[0].resetsAt).toBeUndefined();
  });

  it('解析 stream-json 时把读数交出去；没人接、接的人出错都不影响运行', () => {
    const got: AgentQuotaReading[][] = [];
    off = setAgentQuotaSink((r) => got.push(r));
    const p = createClaudeParser(() => undefined);
    p.line({ type: 'system', subtype: 'init', session_id: 's1' });
    p.line({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 1_800_003_600 }, seven_day: { utilization: 0.3, resetsAt: 1_800_300_000 } } },
    });
    p.line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
    p.line({ type: 'result', subtype: 'success', is_error: false, result: '好了', session_id: 's1' });
    const r = p.finish({ exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false });
    expect(r).toMatchObject({ ok: true, text: '好了' });
    expect(got).toHaveLength(1);
    expect(got[0].map((x) => [x.limit, x.usedPct])).toEqual([
      ['five_hour', 10],
      ['seven_day', 30],
    ]);

    off();
    off = setAgentQuotaSink(() => {
      throw new Error('boom');
    });
    expect(() => reportAgentQuota([got[0][0]])).not.toThrow();
    off();
    off = undefined;
    expect(() => reportAgentQuota([got[0][0]])).not.toThrow();
  });
});
