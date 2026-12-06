// 主界面（父页面）和嵌在 iframe 里的用量监控页（monitor.html，界面来自 TokenPulse）之间的消息。
// 用量监控页拿不到预加载脚本注入的 window.collab：它的调用和要订阅的事件都经主界面中转，
// 主界面再走 Electron IPC（桌面版）或 WebSocket（网页调试模式）。

export type MonitorTheme = 'system' | 'light' | 'dark';

/** 用量监控页 → 主界面 */
export type FrameToHost =
  /** 页面开始接收消息了：请主界面把当前主题和是否显示发过来 */
  | { tp: 'hello' }
  /** 调用用量监控的命令，主界面用 result 回复 */
  | { tp: 'call'; id: number; cmd: string; args: Record<string, unknown> }
  /** 在用量监控页里改了主题：整个程序一起换 */
  | { tp: 'theme'; theme: MonitorTheme };

/** 主界面 → 用量监控页 */
export type HostToFrame =
  | { tp: 'state'; theme: MonitorTheme; visible: boolean }
  | { tp: 'result'; id: number; ok?: unknown; err?: string }
  /** 用量监控推来的事件（tp://status、tp://usage 等） */
  | { tp: 'event'; name: string; payload: unknown }
  | { tp: 'theme'; theme: MonitorTheme }
  /** 「用量」这一栏是否正在显示：不显示时不刷新界面、不轮询 */
  | { tp: 'visible'; visible: boolean }
  /** 用量监控进程重新启动过：重新查询全部数据 */
  | { tp: 'reset' };

/** iframe 地址上的参数（monitor.html#theme=…&platform=…）：页面一加载就要用，等不及消息 */
export interface MonitorFrameParams {
  theme: MonitorTheme;
  platform: 'desktop' | 'web';
}

export function isMonitorTheme(v: unknown): v is MonitorTheme {
  return v === 'system' || v === 'light' || v === 'dark';
}

/**
 * postMessage 的目标源：http(s) 下限定同源；file://（桌面正式版）的源是不透明的，只能写 *。
 * 两边收消息时都核对 e.source，只认对方的窗口。
 */
export function frameTargetOrigin(): string {
  return /^https?:$/.test(location.protocol) ? location.origin : '*';
}
