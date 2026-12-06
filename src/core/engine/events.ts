// 事件流的公共处理（协作运行和项目组共用）
import type { RunEventBody } from '../../shared/types';

type TurnEventBody = Extract<RunEventBody, { type: 'turn.event' }>;

/** 相邻的文本/思考增量合并成一条事件，减少推送和落盘次数；合并不了返回 null */
export function mergeDelta<T extends { type: string }>(prev: T | undefined, next: T): T | null {
  if (!prev || prev.type !== 'turn.event' || next.type !== 'turn.event') return null;
  const p = prev as unknown as TurnEventBody;
  const n = next as unknown as TurnEventBody;
  if (p.turnId !== n.turnId) return null;
  const a = p.event;
  const b = n.event;
  if (a.type === 'text' && b.type === 'text' && a.delta && b.delta) return { ...p, event: { ...a, text: a.text + b.text } } as unknown as T;
  if (a.type === 'reasoning' && b.type === 'reasoning' && a.delta && b.delta) return { ...p, event: { ...a, text: a.text + b.text } } as unknown as T;
  return null;
}
