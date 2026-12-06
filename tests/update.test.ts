import { describe, expect, it } from 'vitest';
import { effectiveUpdateUrl, normalizeUpdateUrl, parseUpdateConfig, releaseNotesText } from '../src/shared/update';

describe('更新地址', () => {
  it('整理地址：补 /，空的返回空', () => {
    expect(normalizeUpdateUrl('  https://example.com/agentcollab ')).toBe('https://example.com/agentcollab/');
    expect(normalizeUpdateUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/');
    expect(normalizeUpdateUrl('')).toBe('');
    expect(normalizeUpdateUrl(undefined)).toBe('');
  });
  it('不合法的地址抛出说明', () => {
    expect(() => normalizeUpdateUrl('example.com')).toThrow('不是一个网址');
    expect(() => normalizeUpdateUrl('file:///tmp/x')).toThrow('https://');
    expect(() => normalizeUpdateUrl('https://u:p@example.com/')).toThrow('账号密码');
    expect(() => normalizeUpdateUrl('https://example.com/#a')).toThrow('#');
  });
  it('读回的配置：坏字段丢掉', () => {
    expect(parseUpdateConfig({ url: 'ftp://x', autoCheck: 'yes', extra: 1 })).toEqual({ url: '', autoCheck: true });
    expect(parseUpdateConfig({ url: 'https://a.b/c/', autoCheck: false })).toEqual({ url: 'https://a.b/c/', autoCheck: false });
    expect(parseUpdateConfig(null)).toEqual({ url: '', autoCheck: true });
  });
  it('设置里的优先，其次打包时的，都没有就不检查', () => {
    expect(effectiveUpdateUrl({ url: 'https://s/', autoCheck: true }, 'https://b/')).toEqual({ url: 'https://s/', source: 'settings' });
    expect(effectiveUpdateUrl({ url: '', autoCheck: true }, 'https://b')).toEqual({ url: 'https://b/', source: 'build' });
    expect(effectiveUpdateUrl({ url: '', autoCheck: true }, 'bad')).toEqual({ url: '', source: 'none' });
    expect(effectiveUpdateUrl({ url: '', autoCheck: true }, '')).toEqual({ url: '', source: 'none' });
  });
  it('更新说明去掉 HTML', () => {
    expect(releaseNotesText('<p>修复 <b>A</b></p><ul><li>一</li><li>二</li></ul>')).toBe('修复 A\n· 一\n· 二');
    expect(releaseNotesText([{ version: '0.2.0', note: '新功能' }, { note: '' }])).toBe('0.2.0\n新功能');
    expect(releaseNotesText(null)).toBeUndefined();
  });
});
