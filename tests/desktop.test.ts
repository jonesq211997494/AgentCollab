// 「用 Claude 桌面端授权」：授权链接怎么换、打开前只放行哪些链接、怎么认出桌面端。
// 不会打开任何链接，也不碰本机装的桌面端（认桌面端时用假的 xdg-mime 或环境变量）。
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_DESKTOP_ENV,
  claudeDesktopHost,
  desktopAuthorizeLink,
  detectClaudeDesktop,
  isDesktopAuthorizeLink,
  redirectsToLocalhost,
} from '../src/core/desktop';
import { tempDir } from './helpers';

const Q =
  'code=true&client_id=c1&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference+user%3Aprofile&code_challenge=ch&code_challenge_method=S256&state=st';
const LOCAL_Q = Q.replace('https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback', 'http%3A%2F%2Flocalhost%3A54545%2Fcallback');
const LINK = `claude://claude.ai/oauth/authorize?${Q}`;

describe('授权链接换成交给桌面端的链接', () => {
  it('只换 Claude 订阅账号的授权链接，参数原样带上', () => {
    expect(desktopAuthorizeLink(`https://claude.com/cai/oauth/authorize?${Q}`)).toBe(LINK);
    expect(desktopAuthorizeLink(`https://www.claude.com/cai/oauth/authorize?${Q}`)).toBe(LINK);
    expect(desktopAuthorizeLink(`https://claude.ai/oauth/authorize?${Q}`)).toBe(LINK);
    expect(desktopAuthorizeLink(`  https://claude.com/cai/oauth/authorize?${Q}\n`)).toBe(LINK);
    for (const bad of [
      `https://platform.claude.com/oauth/authorize?${Q}`, // Console 账号的
      `http://claude.com/cai/oauth/authorize?${Q}`,
      `https://claude.com/oauth/authorize?${Q}`,
      `https://claude.ai/cai/oauth/authorize?${Q}`,
      `https://claude.com.example.org/cai/oauth/authorize?${Q}`,
      `https://evil.example/cai/oauth/authorize?${Q}`,
      `https://user@claude.com/cai/oauth/authorize?${Q}`,
      `https://claude.com:8443/cai/oauth/authorize?${Q}`,
      `https://claude.com/cai/oauth/authorize?${Q}#x`,
      `https://claude.com/cai/oauth/authorize?${Q.replace('response_type=code', 'response_type=token')}`,
      `https://claude.com/cai/oauth/authorize?${Q.replace('&state=st', '')}`,
      `https://claude.com/cai/oauth/authorize?${Q.replace('&code_challenge=ch', '')}`,
      `https://claude.com/cai/oauth/authorize?${Q.replace('client_id=c1&', '')}`,
      'https://claude.example/oauth/authorize?code=true&state=abc',
      'not a url',
    ]) {
      expect(desktopAuthorizeLink(bad), bad).toBeUndefined();
    }
  });

  it('看得出授权后跳不跳回本机', () => {
    expect(redirectsToLocalhost(`https://claude.com/cai/oauth/authorize?${LOCAL_Q}`)).toBe(true);
    expect(redirectsToLocalhost(`https://claude.com/cai/oauth/authorize?${LOCAL_Q.replace('localhost', '127.0.0.1')}`)).toBe(true);
    expect(redirectsToLocalhost(`https://claude.com/cai/oauth/authorize?${Q}`)).toBe(false);
    expect(redirectsToLocalhost('https://claude.example/x?redirect_uri=http%3A%2F%2Flocalhost%2F')).toBe(false);
  });

  it('打开前只放行换出来的那种链接', async () => {
    expect(isDesktopAuthorizeLink(LINK)).toBe(true);
    for (const bad of [
      `https://claude.ai/oauth/authorize?${Q}`,
      'claude://claude.ai/new?q=hi',
      'claude://code/new?folder=/tmp',
      `${LINK}#frag`,
      `claude://evil.example/oauth/authorize?${Q}`,
      `claude://x@claude.ai/oauth/authorize?${Q}`,
      'claude://claude.ai/oauth/authorize?state=x',
      'javascript:alert(1)',
    ]) {
      expect(isDesktopAuthorizeLink(bad), bad).toBe(false);
    }
    const opened: string[] = [];
    const host = claudeDesktopHost(async (l) => void opened.push(l), { [CLAUDE_DESKTOP_ENV]: '1' });
    await expect(host.open('claude://claude.ai/new?q=hi')).rejects.toThrow('不是 Claude 桌面端的授权链接');
    await host.open(LINK);
    expect(opened).toEqual([LINK]);
    expect(await host.detect()).toBe(true);
  });
});

describe('认出 Claude 桌面端', () => {
  it('环境变量可以直接指定（测试、端到端检查用）', async () => {
    expect(await detectClaudeDesktop({ [CLAUDE_DESKTOP_ENV]: '1' })).toBe(true);
    expect(await detectClaudeDesktop({ [CLAUDE_DESKTOP_ENV]: '0', PATH: '/usr/bin:/bin' })).toBe(false);
  });

  it.runIf(process.platform === 'linux')('Linux：看 claude:// 链接交给谁处理', async () => {
    const bin = tempDir('ac-xdg-');
    const xdg = (out: string) => {
      writeFileSync(join(bin, 'xdg-mime'), `#!/bin/sh\necho "${out}"\n`);
      chmodSync(join(bin, 'xdg-mime'), 0o755);
    };
    xdg('com.anthropic.Claude.desktop');
    expect(await detectClaudeDesktop({ PATH: bin })).toBe(true);
    xdg('');
    expect(await detectClaudeDesktop({ PATH: bin })).toBe(false);
    xdg('firefox.desktop');
    expect(await detectClaudeDesktop({ PATH: bin })).toBe(false);
    expect(await detectClaudeDesktop({ PATH: tempDir('ac-empty-') })).toBe(false);
  });
});
