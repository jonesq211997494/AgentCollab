// 软件更新：检查、下载、退出并安装（electron-updater，更新文件放在一个 https 目录里，见 docs/发布与更新.md）。
//
// - 地址可以在「设置 → 常规 → 软件更新」里填，也可以发版时写进 package.json 的 agentcollab.updateUrl；
//   两个都没有时什么都不做（这就是「预留的接口」：以后有了服务器，填上地址、上传新版本就能用）。
// - 不自动下载：有新版本时告诉你，你点了「下载」才下；下好后点「重启并安装」。
// - 只有安装版能更新：Windows 的安装程序（NSIS）、Linux 的 AppImage 和 .deb。从源码运行（开发、npm start）时只显示版本号。
// - 下载的文件按 latest*.yml 里的 sha512 校验，对不上就不装。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import type { UpdateState } from '../shared/types';
import {
  DEFAULT_UPDATE_CONFIG,
  UPDATE_TIMING,
  effectiveUpdateUrl,
  normalizeUpdateUrl,
  parseUpdateConfig,
  releaseNotesText,
  type UpdateConfig,
} from '../shared/update';

type AutoUpdater = (typeof import('electron-updater'))['autoUpdater'];

export interface UpdaterHost {
  /** 状态变了：推给界面 */
  push(state: UpdateState): void;
  /** 安装前：还有协作在运行时问一下，返回 false 就不装 */
  confirmInstall(): boolean;
  /** 安装前做退出前的收尾（停掉协作和子进程，标记正在退出，免得关窗口时又留在托盘） */
  beforeInstall(): Promise<void>;
  log?(line: string): void;
}

/** 测试、调试用：AGENTCOLLAB_UPDATE_URL 覆盖打包时的默认地址；AGENTCOLLAB_UPDATE_DEV=1 让源码运行时也能检查 */
const ENV_URL = 'AGENTCOLLAB_UPDATE_URL';
const ENV_DEV = 'AGENTCOLLAB_UPDATE_DEV';

function readBuildUrl(): string {
  if (process.env[ENV_URL]) return process.env[ENV_URL]!;
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { agentcollab?: { updateUrl?: unknown } };
    return typeof pkg.agentcollab?.updateUrl === 'string' ? pkg.agentcollab.updateUrl : '';
  } catch {
    return '';
  }
}

/** 这种运行方式能不能自动更新；不能的话说明原因 */
function support(): { ok: boolean; reason?: string } {
  const dev = process.env[ENV_DEV] === '1';
  if (!app.isPackaged && !dev) return { ok: false, reason: '现在是从源码运行的，不能自动更新；安装版才能。' };
  if (process.platform === 'win32' || process.platform === 'darwin') return { ok: true };
  if (process.platform === 'linux') {
    if (process.env.APPIMAGE || dev) return { ok: true };
    // electron-builder 打 .deb 时在 resources 里写一个 package-type 文件，electron-updater 靠它认出安装方式
    try {
      const type = readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim();
      if (type === 'deb') return { ok: true };
    } catch {
      // 没有这个文件：不是 deb
    }
    return { ok: false, reason: '这种安装方式不能自动更新，请下载新的安装包（AppImage 或 .deb 才能自动更新）。' };
  }
  return { ok: false, reason: '这个系统不支持自动更新。' };
}

export class Updater {
  private cfg: UpdateConfig = { ...DEFAULT_UPDATE_CONFIG };
  private readonly file: string;
  private readonly buildUrl = readBuildUrl();
  private readonly sup = support();
  private st: Omit<UpdateState, 'version' | 'supported' | 'reason' | 'url' | 'urlSource' | 'buildUrl' | 'autoCheck'> = { phase: 'idle' };
  private au?: AutoUpdater;
  private feed = '';
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private checking?: Promise<UpdateState>;

  constructor(
    dataDir: string,
    private readonly host: UpdaterHost,
  ) {
    this.file = join(dataDir, 'update.json');
    try {
      if (existsSync(this.file)) this.cfg = parseUpdateConfig(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      this.cfg = { ...DEFAULT_UPDATE_CONFIG };
    }
  }

  get state(): UpdateState {
    const { url, source } = effectiveUpdateUrl(this.cfg, this.buildUrl);
    return {
      version: app.getVersion(),
      supported: this.sup.ok,
      ...(this.sup.reason ? { reason: this.sup.reason } : {}),
      url,
      urlSource: source,
      buildUrl: effectiveUpdateUrl({ url: '', autoCheck: false }, this.buildUrl).url,
      autoCheck: this.cfg.autoCheck,
      ...this.st,
    };
  }

  /** 启动后：按设置安排自动检查 */
  start(): void {
    this.schedule();
  }

  stop(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }

  configure(c: { url?: unknown; autoCheck?: unknown }): UpdateState {
    const next = { ...this.cfg };
    if (c.url !== undefined) next.url = normalizeUpdateUrl(c.url);
    if (typeof c.autoCheck === 'boolean') next.autoCheck = c.autoCheck;
    const changedUrl = next.url !== this.cfg.url;
    this.cfg = next;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.cfg, null, 2)}\n`);
    // 地址换了：之前查到的结果作废
    if (changedUrl && this.st.phase !== 'downloading' && this.st.phase !== 'downloaded') this.st = { phase: 'idle' };
    this.schedule();
    return this.emit();
  }

  check(quiet = false): Promise<UpdateState> {
    if (this.checking) return this.checking;
    this.checking = this.doCheck(quiet).finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  async download(): Promise<UpdateState> {
    if (this.st.phase === 'downloaded' || this.st.phase === 'downloading') return this.state;
    if (this.st.phase !== 'available') throw new Error('还没有查到新版本，先点「检查更新」');
    const au = await this.updater();
    this.st = { ...this.st, phase: 'downloading', progress: 0, error: undefined };
    this.emit();
    try {
      await au.downloadUpdate();
      this.st = { ...this.st, phase: 'downloaded', progress: 1 };
    } catch (e) {
      this.st = { ...this.st, phase: 'error', progress: undefined, error: `下载失败：${message(e)}` };
    }
    return this.emit();
  }

  async install(): Promise<void> {
    if (this.st.phase !== 'downloaded' || !this.au) throw new Error('新版本还没有下载好');
    if (!this.host.confirmInstall()) return;
    this.stop();
    await this.host.beforeInstall();
    // 静默安装（Windows 不再弹安装向导），装好后自动打开新版本
    setImmediate(() => this.au!.quitAndInstall(true, true));
  }

  private async doCheck(quiet: boolean): Promise<UpdateState> {
    const s = this.state;
    if (!s.supported) throw new Error(s.reason ?? '不能自动更新');
    if (!s.url) throw new Error('还没有更新地址：在下面填上放更新文件的网址');
    if (s.phase === 'downloading' || s.phase === 'downloaded') return s;
    const au = await this.updater();
    if (this.feed !== s.url) {
      au.setFeedURL({ provider: 'generic', url: s.url });
      this.feed = s.url;
    }
    const before = this.st;
    this.st = { phase: 'checking', checkedAt: before.checkedAt };
    this.emit();
    try {
      const r = await au.checkForUpdates();
      const info = r?.updateInfo;
      const newer = Boolean(r?.isUpdateAvailable) && info && info.version !== app.getVersion();
      this.st = newer
        ? {
            phase: 'available',
            checkedAt: Date.now(),
            available: { version: info.version, notes: releaseNotesText(info.releaseNotes), date: info.releaseDate || undefined },
          }
        : { phase: 'latest', checkedAt: Date.now() };
    } catch (e) {
      // 自动检查失败（没联网之类）不打扰：回到之前的状态，只记日志
      if (quiet) {
        this.host.log?.(`自动检查更新失败：${message(e)}`);
        this.st = before;
      } else this.st = { phase: 'error', checkedAt: Date.now(), error: `检查失败：${message(e)}` };
    }
    return this.emit();
  }

  /** 用到时才加载 electron-updater */
  private async updater(): Promise<AutoUpdater> {
    if (this.au) return this.au;
    const { autoUpdater } = await import('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = false;
    if (process.env[ENV_DEV] === '1') autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.logger = { info: () => undefined, warn: (m: unknown) => this.host.log?.(String(m)), error: (m: unknown) => this.host.log?.(String(m)), debug: () => undefined };
    autoUpdater.on('download-progress', (p: { percent: number }) => {
      if (this.st.phase !== 'downloading') return;
      const progress = Math.max(0, Math.min(1, p.percent / 100));
      // 每 2% 推一次，免得刷屏
      if (Math.floor(progress * 50) === Math.floor((this.st.progress ?? 0) * 50)) return;
      this.st = { ...this.st, progress };
      this.emit();
    });
    this.au = autoUpdater;
    return autoUpdater;
  }

  private schedule(): void {
    this.stop();
    const s = this.state;
    if (!s.supported || !s.autoCheck || !s.url) return;
    const run = () => void this.check(true).catch((e) => this.host.log?.(`自动检查更新失败：${message(e)}`));
    this.first = setTimeout(run, UPDATE_TIMING.firstMs);
    this.timer = setInterval(run, UPDATE_TIMING.everyMs);
    this.first.unref?.();
    this.timer.unref?.();
  }

  private emit(): UpdateState {
    const s = this.state;
    this.host.push(s);
    return s;
  }
}

function message(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  // electron-updater 的错误里可能带整段响应，截短
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}
