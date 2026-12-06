// 用 Claude 桌面端给 CLI 授权（「登录与 API」里的「用 Claude 桌面端授权」）。
//
// 桌面端的登录不和 Claude Code CLI 共用：它自己加密存着，CLI 读不到（官方没有提供共用的办法，
// 见 anthropics/claude-code#62206）。硬读出来就是取走它的登录凭据，盗号软件就是这么干的，所以不做。
//
// 这里做的是：照常运行 CLI 自己的登录（claude auth login），把它打印的授权链接
//   https://claude.com/cai/oauth/authorize?…（或者旧版的 https://claude.ai/oauth/authorize?…）
// 换成 claude://claude.ai/oauth/authorize?…（参数原样不动），交给桌面端打开。桌面端已经登录了，
// 你点「授权」，再把页面上显示的授权码粘贴回来，CLI 就登录好了。
// - 令牌只在 CLI 和 Anthropic 之间传，AgentCollab 不经手；授权的是桌面端现在登录的那个账号。
// - 桌面端处理 claude://claude.ai/<路径> 时，在它的窗口里打开 https://claude.ai/<路径>，查询参数原样带上
//   （只去掉 gb_、ef_ 开头的调试参数）；/oauth/authorize 是它明确放行的路径。
// - 授权后跳回本机（http://localhost:…/callback）那种链接，在桌面端里不一定跳得回来，
//   所以优先用显示授权码的那个（redirect_uri 是 platform.claude.com/oauth/code/callback）。
// - 登录命令带上 BROWSER=true：Claude Code 用 BROWSER 指定的程序打开浏览器，true 什么都不做，就不会再弹出浏览器。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runProcess, which } from './process';

/** 测试、端到端检查时用：1 当作装了桌面端，0 当作没装（不去查本机） */
export const CLAUDE_DESKTOP_ENV = 'AGENT_COLLAB_CLAUDE_DESKTOP';

/**
 * fallbackMs：只看到跳回本机的那种链接时，再等这么久，还没有显示授权码的那种就用它；
 * missingMs：这么久还没从输出里找到授权链接，就说一声（让你改用浏览器里的链接）。
 */
export const desktopTuning = { fallbackMs: 1500, missingMs: 10_000 };

/** 主进程提供：认出桌面端、交给它打开链接 */
export interface ClaudeDesktopHost {
  detect(): Promise<boolean>;
  open(link: string): Promise<void>;
}

const AUTHORIZE_HOSTS: Record<string, string> = {
  'claude.com': '/cai/oauth/authorize',
  'www.claude.com': '/cai/oauth/authorize',
  'claude.ai': '/oauth/authorize',
};

function parse(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** 是不是 Claude 订阅账号（claude.ai）的授权链接：只认官方地址和授权码方式要的参数 */
function claudeAuthorizeUrl(url: string): URL | undefined {
  const u = parse(url.trim());
  if (!u || u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return undefined;
  if (AUTHORIZE_HOSTS[u.hostname.toLowerCase()] !== u.pathname) return undefined;
  const p = u.searchParams;
  if (p.get('response_type') !== 'code' || !p.get('client_id') || !p.get('code_challenge') || !p.get('state') || !p.get('redirect_uri')) return undefined;
  return u;
}

/** CLI 打印的授权链接 → 交给桌面端打开的链接；别的链接（包括 Console 账号的）返回 undefined */
export function desktopAuthorizeLink(url: string): string | undefined {
  const u = claudeAuthorizeUrl(url);
  return u ? `claude://claude.ai/oauth/authorize${u.search}` : undefined;
}

/** 授权后跳回本机（CLI 自己收）的链接；在桌面端里不一定跳得回来 */
export function redirectsToLocalhost(url: string): boolean {
  const u = claudeAuthorizeUrl(url);
  const r = u ? parse(u.searchParams.get('redirect_uri') ?? '') : undefined;
  if (!r) return false;
  const h = r.hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

/** 交给桌面端之前再核对一遍：只打开上面换出来的那种链接 */
export function isDesktopAuthorizeLink(link: string): boolean {
  const u = parse(link);
  return Boolean(
    u && u.protocol === 'claude:' && u.host === 'claude.ai' && u.pathname === '/oauth/authorize' && !u.hash && !u.username && u.searchParams.get('response_type') === 'code',
  );
}

/**
 * 装没装 Claude 桌面端（能不能处理 claude:// 链接）。
 * Linux 看 claude:// 交给谁处理（xdg-mime）；macOS 看「应用程序」里有没有 Claude.app；Windows 看它的安装目录。
 */
export async function detectClaudeDesktop(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const forced = env[CLAUDE_DESKTOP_ENV]?.trim();
  if (forced === '1') return true;
  if (forced === '0') return false;
  if (process.platform === 'darwin') return ['/Applications/Claude.app', join(homedir(), 'Applications/Claude.app')].some((p) => existsSync(p));
  if (process.platform === 'win32') return Boolean(env.LOCALAPPDATA) && existsSync(join(env.LOCALAPPDATA!, 'AnthropicClaude'));
  const xdg = which('xdg-mime', env);
  if (!xdg) return false;
  const r = await runProcess({ command: xdg, args: ['query', 'default', 'x-scheme-handler/claude'], cwd: homedir(), env, timeoutMs: 5000 });
  return r.exitCode === 0 && /claude[^/\s]*\.desktop$/i.test(r.stdout.trim());
}

/** 桌面版用：先认出桌面端，打开前再核对链接（网页调试模式没有这种登录方式） */
export function claudeDesktopHost(open: (link: string) => Promise<void>, env: NodeJS.ProcessEnv = process.env): ClaudeDesktopHost {
  return {
    detect: () => detectClaudeDesktop(env),
    open: async (link) => {
      if (!isDesktopAuthorizeLink(link)) throw new Error('这不是 Claude 桌面端的授权链接');
      await open(link);
    },
  };
}
