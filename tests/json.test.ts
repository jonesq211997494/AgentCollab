import { describe, expect, it } from 'vitest';
import { asBool, extractJson } from '../src/core/json';

describe('extractJson', () => {
  it('取最后一个 ```json 代码块', () => {
    const text = '先给个例子：\n```json\n{"a":1}\n```\n最终结论：\n```json\n{"approved": true, "issues": []}\n```';
    expect(extractJson(text)).toEqual({ approved: true, issues: [] });
  });

  it('整段就是 JSON', () => {
    expect(extractJson('  {"x": [1,2,3]}  ')).toEqual({ x: [1, 2, 3] });
  });

  it('容忍尾随逗号', () => {
    expect(extractJson('```json\n{"a": [1, 2,], "b": 3,}\n```')).toEqual({ a: [1, 2], b: 3 });
  });

  it('没有代码块时从文末找配对的大括号，字符串里的括号不干扰', () => {
    const text = '分析如下……结论 {"winner": "pro", "reasoning": "因为 {a} 和 }b{ 都不影响"} 完毕';
    expect(extractJson(text)).toEqual({ winner: 'pro', reasoning: '因为 {a} 和 }b{ 都不影响' });
  });

  it('无效内容返回 undefined', () => {
    expect(extractJson('没有任何 JSON')).toBeUndefined();
    expect(extractJson('')).toBeUndefined();
    expect(extractJson(undefined)).toBeUndefined();
  });

  it('asBool 宽松识别中英文', () => {
    expect(asBool(true)).toBe(true);
    expect(asBool('yes')).toBe(true);
    expect(asBool('通过')).toBe(true);
    expect(asBool('false')).toBe(false);
    expect(asBool(0)).toBe(false);
  });
});
