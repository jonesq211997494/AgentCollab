// Electron 主进程：创建窗口，把界面的调用转发给 AppService（协作）和 MonitorService（用量监控），
// 并把运行事件、用量事件推送回界面。
//
// 启动参数：--background 只在后台（托盘）运行、不弹窗口（开机自启时用）；
// --toggle-float 显示 / 隐藏用量悬浮窗（程序没在运行时以后台方式启动并打开悬浮窗），可以绑到系统快捷键上。
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, net, shell, type MenuItemConstructorOptions } from 'electron';
import { join } from 'node:path';
import { getAgentEnv } from '../core/env';
import { scanWindowsAgents } from '../core/windows-agents';
import { setAgentQuotaSink } from '../core/agent-quota';
import { claudeDesktopHost } from '../core/desktop';
import { MonitorService, monitorOptionsFromEnv } from '../core/monitor';
import { AppService } from '../core/service';
import { API_METHODS, type CollabApi, type PushMessage } from '../shared/types';
import { MonitorHost } from './monitor-host';
import { resourceRoot } from './paths';
import { mainRendererUrl, recoveryHandler } from './recovery';
import { Updater } from './updater';
import { electronSecretBox } from './secret-box';

const BACKGROUND_FLAG = '--background';
const TOGGLE_FLOAT_FLAG = '--toggle-float';

app.setName('AgentCollab');
// 可用环境变量指定数据目录（便携使用、测试时与正式数据隔离）
if (process.env.AGENT_COLLAB_DATA) app.setPath('userData', process.env.AGENT_COLLAB_DATA);

// 只允许运行一个实例，避免两个进程同时写同一份运行记录（再次启动时把参数交给已经在运行的那一份）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

// 下载 ACP 目录和 agent 时用 Chromium 的网络栈，跟随系统代理设置；「登录与 API」里的密钥用系统钥匙串加密
const service = new AppService({
  dataDir: app.getPath('userData'),
  fetch: (url, init) => net.fetch(url, init),
  secretBox: electronSecretBox,
  // 「用 Claude 桌面端授权」：claude:// 链接交给系统，由 Claude 桌面端打开（只放行授权链接）
  claudeDesktop: claudeDesktopHost((link) => shell.openExternal(link)),
  staticDir: join(__dirname, '../renderer'),
});
const monitor = new MonitorService(monitorOptionsFromEnv(resourceRoot(), (line) => console.error(`[用量监控] ${line}`)));
// Claude Code 运行时报告的 5 小时 / 每周额度已用比例，记进「用量」（它的日志里没有这些，见 core/agent-quota.ts）
setAgentQuotaSink((readings) => {
  for (const r of readings) {
    void monitor
      .call('record_quota', { agent: r.agent, limit: r.limit, usedPct: r.usedPct, resetsAt: r.resetsAt ?? null, windowMin: r.windowMin, ts: r.ts })
      .catch(() => undefined);
  }
});
const rendererUrl = mainRendererUrl(join(__dirname, '../renderer/index.html'), app.isPackaged, process.env.ELECTRON_RENDERER_URL);
let mainWindow: BrowserWindow | null = null;
let quitting = false;

const host = new MonitorHost({
  monitor,
  service,
  showWindow,
  requestQuit,
  getWindow: () => mainWindow,
});

// 软件更新（见 updater.ts）：状态推给界面；安装前和退出一样，还有协作在运行时先问
const updater = new Updater(app.getPath('userData'), {
  push: (state) => broadcast({ kind: 'update', state }),
  confirmInstall: () => confirmStopRuns('重启并安装新版本'),
  // 和正常退出一样收尾（停掉协作、存下 CLI 窗口、停用量监控子进程），不然旧版的子进程留着，AppImage 退不干净
  beforeInstall: () => shutdownForQuit(),
  log: (line) => console.error(`[软件更新] ${line}`),
});

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** url 是不是和主界面（mainUrl）同一个位置下的 monitor.html（后面可以带 #参数） */
function isMonitorPage(url: string, mainUrl: string): boolean {
  try {
    const u = new URL(url);
    const want = new URL('monitor.html', mainUrl);
    return u.protocol === want.protocol && u.host === want.host && u.pathname === want.pathname && !u.search;
  } catch {
    return false;
  }
}

function broadcast(msg: PushMessage): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('collab:push', msg);
  }
}

/** 打开窗口后要去的地方：某个项目组，或者 CEO 那一栏 */
type OpenTarget = { groupId: string } | 'ceo';

/** 打开主窗口（关掉后重建）；monitor 为 true 时切到用量监控，给了 open 时打开那个项目组或者 CEO */
function showWindow(monitorSection = false, open?: OpenTarget): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    createWindow(monitorSection, open);
    return;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  if (monitorSection) win.webContents.send('collab:push', { kind: 'showMonitor' } satisfies PushMessage);
  if (open === 'ceo') win.webContents.send('collab:push', { kind: 'showCeo' } satisfies PushMessage);
  else if (open) win.webContents.send('collab:push', { kind: 'showGroup', groupId: open.groupId } satisfies PushMessage);
}

/** 窗口在前台（这时界面自己提示，不弹系统通知） */
function windowFocused(): boolean {
  const win = mainWindow;
  return Boolean(win && !win.isDestroyed() && win.isVisible() && win.isFocused());
}

/** 项目组上次弹「进展汇报」「监工提醒」通知的时间（每个组每种最多两分钟一条，任务完成、等你回复不受限制） */
const lastGroupReport = new Map<string, number>();

/** 项目组的通知：窗口不在前台时弹系统通知（在前台时界面自己提示），点一下打开那个项目组 */
function groupNotice(msg: Extract<PushMessage, { kind: 'groupNotice' }>): void {
  if (windowFocused()) return;
  // 自动汇报、监工提醒各自最多 2 分钟弹一次；你问的问题、等你回复、任务结束都照常弹
  if (msg.level === 'report' || msg.level === 'alert') {
    const key = `${msg.level}:${msg.groupId}`;
    const last = lastGroupReport.get(key) ?? 0;
    if (Date.now() - last < 2 * 60_000) return;
    lastGroupReport.set(key, Date.now());
  }
  host.showNotice(msg.title, msg.body, () => showWindow(false, { groupId: msg.groupId }));
}

/** CEO 的通知（回复了你、有提议等你批准、交下去的任务结束了）：窗口不在前台时弹系统通知，点一下打开 CEO 那一栏 */
function ceoNotice(msg: Extract<PushMessage, { kind: 'ceoNotice' }>): void {
  if (windowFocused()) return;
  host.showNotice(msg.title, msg.body, () => showWindow(false, 'ceo'));
}

/** 还有协作在运行时问一下要不要停掉；没有在运行的、或者你点了「停止并…」时返回 true */
function confirmStopRuns(action = '退出'): boolean {
  const n = service.activeCount;
  if (!n) return true;
  const opts: Electron.MessageBoxSyncOptions = {
    type: 'warning',
    buttons: [`停止并${action}`, '取消'],
    defaultId: 1,
    cancelId: 1,
    title: '还有协作正在进行',
    message: `还有 ${n} 个协作正在运行。`,
    detail: `${action}会停止所有正在运行的 agent。已经完成的修改会保留在磁盘上。`,
  };
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const r = win ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts);
  return r !== 1;
}

/** 真正退出程序。还有协作在运行时先确认（关闭窗口留在托盘时，这是唯一会停掉协作的地方） */
function requestQuit(): void {
  if (confirmStopRuns()) app.quit();
}

function createWindow(monitorSection = false, open?: OpenTarget): void {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'AgentCollab · 多 Agent 协同',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161a' : '#f6f7f9',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  // 通常等首帧绘制完（ready-to-show）再显示，避免闪烁。但在部分 Wayland 或没有 GPU 加速的
  // 环境（如虚拟机）里，隐藏的窗口根本不会绘制，ready-to-show 永远不触发，
  // 所以页面加载结束（成功或失败）时也一定把窗口显示出来。
  const reveal = (): void => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  };
  win.once('ready-to-show', reveal);
  win.webContents.once('did-finish-load', reveal);
  win.webContents.once('did-fail-load', reveal);

  // 外部链接用系统浏览器打开，窗口本身（包括嵌入的用量监控页）不跳转到其他页面
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      if (isHttpUrl(url)) void shell.openExternal(url);
    }
  });
  // 子框架只允许打开和主界面同目录的用量监控页（monitor.html）
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame || isMonitorPage(e.url, win.webContents.getURL())) return;
    e.preventDefault();
    if (isHttpUrl(e.url)) void shell.openExternal(e.url);
  });

  win.on('close', (e) => {
    if (quitting) return;
    // 关闭窗口后留在托盘：协作和用量监控在后台继续
    if (host.keepRunning) {
      host.noteHidden();
      return;
    }
    const n = service.activeCount;
    if (!n) return;
    const r = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['停止并退出', '取消'],
      defaultId: 1,
      cancelId: 1,
      title: '还有协作正在进行',
      message: `还有 ${n} 个协作正在运行。`,
      detail: '退出会停止所有正在运行的 agent。已经完成的修改会保留在磁盘上。',
    });
    if (r === 1) e.preventDefault();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  const hash = monitorSection ? 'monitor' : open === 'ceo' ? 'ceo' : open ? `group=${encodeURIComponent(open.groupId)}` : undefined;
  void win.loadURL(rendererUrl + (hash ? '#' + hash : ''));
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: '文件',
      submenu: [
        ...(isMac ? [{ role: 'close' as const, label: '关闭窗口' }] : []),
        { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => requestQuit() },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function registerIpc(): void {
  ipcMain.handle('collab:scanLaunchers', async ({ sender, senderFrame }, pick: boolean, command?: string) => {
    if (process.platform !== 'win32' || !mainWindow || sender !== mainWindow.webContents ||
        !senderFrame || senderFrame !== sender.mainFrame || senderFrame.url.split('#', 1)[0] !== rendererUrl) {
      throw new Error('仅允许 Windows 桌面主窗口扫描');
    }
    let root: string | undefined;
    if (pick) {
      const result = await dialog.showOpenDialog(mainWindow, { title: '选择软件安装目录', properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths[0]) return null;
      root = result.filePaths[0];
    }
    return scanWindowsAgents(await getAgentEnv(), root, typeof command === 'string' ? command : undefined);
  });
  ipcMain.handle('collab:recovery', recoveryHandler(() => mainWindow, rendererUrl, (id, command) => service.recovery(id, command)));
  ipcMain.handle('collab:call', async (_e, method: string, args: unknown) => {
    if (!API_METHODS.includes(method as keyof CollabApi)) throw new Error(`未知的方法：${method}`);
    const fn = service[method as keyof CollabApi] as (...a: unknown[]) => Promise<unknown>;
    return fn.apply(service, Array.isArray(args) ? args : []);
  });
  ipcMain.handle('collab:pickFolder', async (e, defaultPath?: string) => {
    const owner = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const opts: Electron.OpenDialogOptions = {
      title: '选择工作目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined,
    };
    const r = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('collab:openPath', async (_e, p: string) => {
    if (typeof p === 'string' && p) await shell.openPath(p);
  });
  ipcMain.handle('collab:openExternal', async (_e, url: string) => {
    if (typeof url === 'string' && isHttpUrl(url)) await shell.openExternal(url);
  });
  ipcMain.handle('monitor:call', async (_e, cmd: unknown, args: unknown) => {
    if (typeof cmd !== 'string') throw new Error('命令名不对');
    return monitor.callFromUi(cmd, isPlainObject(args) ? args : {});
  });
  ipcMain.handle('monitor:state', () => monitor.state);
  ipcMain.handle('update:state', () => updater.state);
  ipcMain.handle('update:configure', (_e, c: unknown) => updater.configure(isPlainObject(c) ? c : {}));
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:download', () => updater.download());
  ipcMain.handle('update:install', () => updater.install());
  service.on('push', (msg: PushMessage) => {
    broadcast(msg);
    if (msg.kind === 'groupNotice') groupNotice(msg);
    else if (msg.kind === 'ceoNotice') ceoNotice(msg);
  });
  monitor.on('event', (name: string, payload: unknown) => {
    // host:// 开头的由 MonitorHost 处理（通知、托盘、打开窗口），tp:// 开头的转给监控界面
    if (name.startsWith('tp://')) broadcast({ kind: 'monitorEvent', name, payload });
  });
  monitor.on('state', (state) => broadcast({ kind: 'monitorState', state }));
}

app.on('second-instance', (_e, argv) => {
  if (argv.includes(TOGGLE_FLOAT_FLAG)) {
    void monitor.call('float_toggle').catch(() => undefined);
    return;
  }
  // 已经在运行时，开机自启再拉起的那一份不弹窗口
  if (!argv.includes(BACKGROUND_FLAG)) showWindow();
});

app.whenReady().then(async () => {
  if (!gotLock) return;
  await service.init();
  void service.getAgents(); // 后台预先检测各 CLI
  buildMenu();
  registerIpc();
  monitor.start();
  updater.start();
  await host.init();
  const toggleFloat = process.argv.includes(TOGGLE_FLOAT_FLAG);
  if (toggleFloat) void monitor.call('float_enable').catch(() => undefined);
  if (!toggleFloat && !process.argv.includes(BACKGROUND_FLAG)) createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/** 退出前的收尾：先停掉正在运行的协作、CLI 窗口（存下屏幕）和用量监控子进程 */
async function shutdownForQuit(): Promise<void> {
  quitting = true;
  host.destroy();
  updater.stop();
  service.cancelLogins();
  await Promise.allSettled([service.shutdown(), monitor.stop()]);
}

app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  void shutdownForQuit().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  // 关闭窗口后留在托盘（或者 macOS 的习惯）：不退出
  if (host.keepRunning || process.platform === 'darwin') return;
  app.quit();
});
