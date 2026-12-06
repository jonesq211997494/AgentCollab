// 软件更新的地址和配置：主进程（src/main/updater.ts）和测试共用的纯函数。
//
// 更新地址是放更新文件的目录网址（https），里面有 electron-builder 生成的
//   latest.yml（Windows）、latest-linux.yml（Linux）和对应的安装包。
// 地址的来源，前面的优先：
//   1. 设置里填的（「设置 → 常规 → 软件更新」，存在数据目录的 update.json）；
//   2. 打包时写进去的默认地址：package.json 的 agentcollab.updateUrl（发版时填上，见 docs/发布与更新.md）；
//   3. 都没有：不检查，界面上说明怎么填。

export interface UpdateConfig {
  /** 设置里填的地址；空字符串表示用打包时的默认地址 */
  url: string;
  autoCheck: boolean;
}

export const DEFAULT_UPDATE_CONFIG: UpdateConfig = { url: '', autoCheck: true };

/** 自动检查：启动后多久第一次检查、之后每隔多久 */
export const UPDATE_TIMING = { firstMs: 15_000, everyMs: 6 * 60 * 60_000 };

/**
 * 整理一个更新地址：去掉首尾空白，只认 http(s)，不带账号密码、#；末尾补上 /。
 * 空的返回 ''；不合法的抛出说明。
 */
export function normalizeUpdateUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t) return '';
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new Error('更新地址不是一个网址');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('更新地址要以 https:// 开头');
  if (u.username || u.password) throw new Error('更新地址里不要带账号密码');
  if (u.hash) throw new Error('更新地址里不要带 #');
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.toString();
}

/** 读回来的配置（文件可能被改坏）：不认识的字段丢掉，坏的地址当作没填 */
export function parseUpdateConfig(raw: unknown): UpdateConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  let url = '';
  try {
    url = normalizeUpdateUrl(o.url);
  } catch {
    url = '';
  }
  return { url, autoCheck: typeof o.autoCheck === 'boolean' ? o.autoCheck : DEFAULT_UPDATE_CONFIG.autoCheck };
}

/** 实际用哪个地址 */
export function effectiveUpdateUrl(cfg: UpdateConfig, buildUrl: string): { url: string; source: 'settings' | 'build' | 'none' } {
  if (cfg.url) return { url: cfg.url, source: 'settings' };
  let b = '';
  try {
    b = normalizeUpdateUrl(buildUrl);
  } catch {
    b = '';
  }
  return b ? { url: b, source: 'build' } : { url: '', source: 'none' };
}

/** 更新说明可能是字符串、也可能是每个版本一段（electron-updater 的 releaseNotes） */
export function releaseNotesText(notes: unknown): string | undefined {
  if (typeof notes === 'string') return stripHtml(notes).trim() || undefined;
  if (Array.isArray(notes)) {
    const parts = notes
      .map((n) => (n && typeof n === 'object' ? (n as { version?: unknown; note?: unknown }) : {}))
      .map((n) => {
        const body = typeof n.note === 'string' ? stripHtml(n.note).trim() : '';
        return body ? (typeof n.version === 'string' ? `${n.version}\n${body}` : body) : '';
      })
      .filter(Boolean);
    return parts.length ? parts.join('\n\n') : undefined;
  }
  return undefined;
}

function stripHtml(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h\d)>/gi, '\n')
    .replace(/<li>/gi, '· ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n');
}
