// 桌面版里用量监控的外壳。子进程（TokenPulse 核心）做不了的事由这里负责：
// 托盘、系统通知、导出时的保存对话框、在文件管理器里显示导出的文件、开机自启，
// 以及"关闭窗口后留在托盘里继续运行"。
import {
  Menu,
  Notification,
  Tray,
  app,
  dialog,
  nativeImage,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type SaveDialogOptions,
} from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MonitorService } from '../core/monitor';
import type { AppService } from '../core/service';
import { resourceRoot } from './paths';

export interface MonitorHostOptions {
  monitor: MonitorService;
  service: AppService;
  /** 打开（必要时新建）主窗口；monitor 为 true 时切到用量监控 */
  showWindow: (monitor?: boolean) => void;
  /** 退出程序（有协作在运行时先确认） */
  requestQuit: () => void;
  getWindow: () => BrowserWindow | null;
}

/** 子进程推来的托盘内容（host://tray） */
interface TrayInfo {
  today: string;
  quota: string;
  paused: boolean;
  float: boolean;
}

/** 子进程请求弹的系统通知（host://notify） */
interface Notice {
  title: string;
  body: string;
  level?: string;
}

/** 界面上"数据源与设置"页用到的宿主信息 */
export interface HostInfo {
  platform: 'desktop';
  closeToTray: boolean;
  /** 开关悬浮窗的命令，可以绑到系统快捷键上 */
  toggleFloatCommand: string;
}

/** Desktop Entry 里 Exec 的参数转义（同 scripts/linux-shortcut.mjs） */
function execArg(s: string): string {
  return `"${s.replace(/[\\"`$]/g, (c) => `\\${c}`).replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
}

/** 给人看、复制到终端或快捷键设置里用的命令行 */
function shellArg(s: string): string {
  if (process.platform === 'win32') return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export class MonitorHost {
  private tray: Tray | null = null;
  private trayInfo: TrayInfo | null = null;
  /** 上次设置托盘菜单时的内容：没变就不重建（Linux 上重建会让打开着的菜单闪一下） */
  private trayKey = '';
  private closeToTray = false;
  private lastExport: string | null = null;
  private readonly notes = new Set<Notification>();
  private hiddenNoticeShown = false;

  constructor(private readonly o: MonitorHostOptions) {
    const m = o.monitor;
    m.handle('quit_app', () => {
      o.requestQuit();
      return null;
    });
    m.handle('autostart', () => this.autostartEnabled());
    m.handle('set_autostart', (a) => this.setAutostart(a.enabled === true));
    m.handle('export_usage', (a) => this.exportUsage(a));
    m.handle('reveal_export', () => this.revealExport());
    m.handle('host_info', () => this.hostInfo());
    m.handle('set_close_to_tray', (a) => this.setCloseToTray(a.enabled === true));
    m.on('event', (name: string, payload: unknown) => this.onEvent(name, payload));
    m.on('state', () => this.refreshTray());
  }

  async init(): Promise<void> {
    const s = await this.o.service.getSettings();
    this.closeToTray = s.closeToTray;
    this.refreshTray();
  }

  /** 关闭窗口后留在托盘里继续运行 */
  get keepRunning(): boolean {
    return this.closeToTray;
  }

  hostInfo(): HostInfo {
    return { platform: 'desktop', closeToTray: this.closeToTray, toggleFloatCommand: this.commandLine('--toggle-float') };
  }

  /** 窗口关了、程序留在后台：第一次提示一下怎么找回来 */
  noteHidden(): void {
    if (this.hiddenNoticeShown) return;
    this.hiddenNoticeShown = true;
    this.notify({
      title: 'AgentCollab 仍在后台运行',
      body: '用量监控、提醒和悬浮窗照常工作，正在进行的协作也会继续。从托盘图标或再次启动 AgentCollab 打开窗口，托盘菜单里可以退出。',
    });
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  // ---------------- 子进程事件 ----------------

  private onEvent(name: string, payload: unknown): void {
    if (name === 'host://notify') this.notify(payload as Notice);
    else if (name === 'host://tray') {
      this.trayInfo = payload as TrayInfo;
      this.refreshTray();
    } else if (name === 'host://open') this.o.showWindow(true);
  }

  private notify(n: Notice): void {
    if (!n?.title) return;
    this.showNotice(n.title, n.body ?? '', () => this.o.showWindow(true));
  }

  /** 弹一条系统通知，点一下执行 onClick（项目组的汇报也走这里） */
  showNotice(title: string, body: string, onClick: () => void): void {
    if (!Notification.isSupported()) return;
    const note = new Notification({ title, body, icon: this.iconPath() });
    // 拿着引用，点击事件才不会因为对象被回收而丢掉
    this.notes.add(note);
    const drop = (): void => {
      this.notes.delete(note);
    };
    note.on('click', () => {
      drop();
      onClick();
    });
    note.on('close', drop);
    note.show();
    setTimeout(drop, 30 * 60_000).unref();
  }

  // ---------------- 托盘 ----------------

  /** 用量监控可用、或开了"关闭窗口后留在托盘"时显示托盘图标 */
  refreshTray(): void {
    const phase = this.o.monitor.state.phase;
    const want = phase !== 'missing' || this.closeToTray;
    if (!want) {
      this.destroy();
      this.trayKey = '';
      return;
    }
    const t = this.trayInfo;
    const running = phase === 'running';
    const key = JSON.stringify([phase, t]);
    if (this.tray && key === this.trayKey) return;
    this.trayKey = key;
    if (!this.tray) {
      const img = nativeImage.createFromPath(this.iconPath());
      this.tray = new Tray(img.isEmpty() ? img : img.resize({ width: 64, height: 64 }));
      // Windows / macOS 上单击图标打开窗口；Linux 上单击总是弹菜单
      this.tray.on('click', () => this.o.showWindow());
    }
    const items: MenuItemConstructorOptions[] = [
      { label: '打开 AgentCollab', click: () => this.o.showWindow() },
      { label: '用量监控', enabled: phase !== 'missing', click: () => this.o.showWindow(true) },
      {
        label: '悬浮窗',
        type: 'checkbox',
        checked: Boolean(t?.float),
        enabled: running,
        click: () => void this.o.monitor.call('float_toggle').catch(() => undefined),
      },
      { type: 'separator' },
    ];
    if (phase === 'missing') items.push({ label: '用量监控组件还没有构建', enabled: false });
    else if (!running) items.push({ label: phase === 'failed' ? '用量监控已停止' : '用量监控正在启动…', enabled: false });
    else if (t) {
      items.push(
        { label: t.today, enabled: false },
        { label: t.quota, enabled: false },
        {
          label: t.paused ? '继续采集' : '暂停采集',
          click: () => void this.o.monitor.call('set_paused', { paused: !t.paused }).catch(() => undefined),
        },
      );
    }
    items.push({ type: 'separator' }, { label: '退出 AgentCollab', click: () => this.o.requestQuit() });
    this.tray.setContextMenu(Menu.buildFromTemplate(items));
    this.tray.setToolTip(t && running ? `AgentCollab · ${t.today}\n${t.quota}` : 'AgentCollab');
  }

  // ---------------- 宿主命令 ----------------

  private async setCloseToTray(on: boolean): Promise<HostInfo> {
    await this.o.service.saveSettings({ closeToTray: on });
    this.closeToTray = on;
    this.refreshTray();
    return this.hostInfo();
  }

  /** 弹出保存对话框，再让子进程导出到选好的路径；取消时返回 null */
  private async exportUsage(a: Record<string, unknown>): Promise<unknown> {
    const kind = String(a.kind ?? '');
    const format = String(a.format ?? '');
    const since = typeof a.since === 'number' ? a.since : null;
    // 顺便由子进程检查 kind / format 是否合法
    const name = String(await this.o.monitor.call('export_name', { kind, format }));
    const opts: SaveDialogOptions = {
      title: '导出用量',
      defaultPath: join(app.getPath('downloads'), name),
      buttonLabel: '导出',
      filters: [format === 'json' ? { name: 'JSON（*.json）', extensions: ['json'] } : { name: 'CSV 表格（*.csv）', extensions: ['csv'] }],
      properties: ['showOverwriteConfirmation', 'createDirectory'],
    };
    const win = this.o.getWindow();
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    const done = await this.o.monitor.call('export_to', { kind, format, since, path: r.filePath });
    this.lastExport = r.filePath;
    return done;
  }

  /** 在文件管理器里显示刚导出的文件（只认这次运行里导出过的，界面传不进别的路径） */
  private revealExport(): null {
    if (!this.lastExport) throw new Error('还没有导出过文件');
    shell.showItemInFolder(this.lastExport);
    return null;
  }

  // ---------------- 开机自启 ----------------

  /** 重新启动本程序要用的命令：打包版是可执行文件本身；开发版是 electron + 项目目录 */
  private launch(): { exe: string; args: string[] } {
    const args: string[] = [];
    if (app.commandLine.hasSwitch('no-sandbox')) args.push('--no-sandbox');
    if (!app.isPackaged) args.push(app.getAppPath());
    return { exe: process.execPath, args };
  }

  private commandLine(flag: string): string {
    const { exe, args } = this.launch();
    return [exe, ...args].map(shellArg).concat(flag).join(' ');
  }

  /** 与 package.json 的 desktopName 一致（同时也是 Wayland 的 app_id 和图标名） */
  private desktopId(): string {
    try {
      const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { desktopName?: string };
      if (pkg.desktopName) return pkg.desktopName.replace(/\.desktop$/, '');
    } catch {
      /* 用默认名 */
    }
    return 'AgentCollab';
  }

  private autostartFile(): string {
    const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    return join(configHome, 'autostart', `${this.desktopId()}.desktop`);
  }

  private autostartEnabled(): boolean {
    if (process.platform === 'linux') return existsSync(this.autostartFile());
    const { args } = this.launch();
    return app.getLoginItemSettings({ path: process.execPath, args: [...args, '--background'] }).openAtLogin;
  }

  /** 登录后以后台方式启动（不弹窗口，只有托盘），返回设置后的状态 */
  private async setAutostart(on: boolean): Promise<boolean> {
    const { exe, args } = this.launch();
    if (process.platform === 'linux') {
      const file = this.autostartFile();
      if (on) {
        const exec = [execArg(exe), ...args.map((a) => (a.startsWith('--') ? a : execArg(a))), '--background'].join(' ');
        const entry = [
          '[Desktop Entry]',
          'Type=Application',
          'Version=1.5',
          'Name=AgentCollab',
          'Comment=登录后在后台运行 AgentCollab，持续监控 AI agent 的用量',
          `Exec=${exec}`,
          `Icon=${this.desktopId()}`,
          'Terminal=false',
          'X-GNOME-Autostart-enabled=true',
          '',
        ].join('\n');
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, entry, 'utf8');
      } else await rm(file, { force: true });
    } else {
      app.setLoginItemSettings({ openAtLogin: on, path: exe, args: [...args, '--background'] });
    }
    return this.autostartEnabled();
  }

  private iconPath(): string {
    return join(resourceRoot(), 'resources', 'icon.png');
  }
}
