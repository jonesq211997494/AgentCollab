// 用量监控：内置的 TokenPulse 核心（Rust，native/tokenpulse）作为子进程运行（`tokenpulse bridge`），
// 双方在标准输入输出上一行一个 JSON 通信。桌面版和网页调试模式共用这一层。
//
// - 请求 {"id":1,"cmd":"overview","args":{...}} → 应答 {"id":1,"ok":...} 或 {"id":1,"err":"..."}
// - 事件 {"event":"tp://usage","payload":...}：tp:// 开头的转给监控界面，host:// 开头的由宿主处理（通知、托盘、打开窗口）
// - 子进程意外退出时自动重启（间隔逐渐拉长），短时间内反复退出则不再重启
// - 关掉子进程的标准输入它就会自己收尾退出
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { MonitorState } from '../shared/types';

/** 监控界面可以直接调用的命令（与 TokenPulse 界面原来的 Tauri 命令一致）。其余命令只给宿主自己用 */
export const MONITOR_UI_COMMANDS: ReadonlySet<string> = new Set([
  'overview',
  'live',
  'sessions',
  'session_detail',
  'status',
  'set_paused',
  'quota_status',
  'official_quotas',
  'alert_log',
  'budgets',
  'save_budget',
  'delete_budget',
  'budget_options',
  'get_settings',
  'save_settings',
  'analytics',
  'sources',
  'model_prices',
  'save_price_override',
  'delete_price_override',
  'local_service',
]);

/** 宿主实现的命令（窗口、对话框、开机自启等子进程做不了的事） */
export type HostHandler = (args: Record<string, unknown>) => unknown;

export interface MonitorOptions {
  /** 子进程的路径；不存在时状态为 missing */
  bin: string | null;
  /** 数据库路径；不给时用 TokenPulse 的默认位置（~/.local/share/tokenpulse/usage.db，环境变量 TOKENPULSE_DB 可改） */
  db?: string;
  /** 额外指定的日志目录（--root），默认自动发现 */
  roots?: string[];
  /** 单个请求的超时，默认 60 秒（首次导入时分析页的查询可能比较慢） */
  timeoutMs?: number;
  /** 子进程的错误输出 */
  log?: (line: string) => void;
  /** 重启间隔（测试时调小） */
  restartDelays?: number[];
  /** 子进程的环境变量，默认继承本进程的（测试时用来隔离 HOME） */
  env?: NodeJS.ProcessEnv;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** 短时间内退出这么多次就不再重启 */
const MAX_CRASHES = 5;
const CRASH_WINDOW_MS = 120_000;
const DEFAULT_DELAYS = [1000, 2000, 5000, 10_000];
/** 关掉标准输入后等子进程自己退出的时间 */
const STOP_GRACE_MS = 4000;

/** 子进程可执行文件的默认位置：环境变量 AGENT_COLLAB_TOKENPULSE，或 resources/bin/<平台>-<架构>/tokenpulse */
export function resolveMonitorBin(root: string): string {
  const fromEnv = process.env.AGENT_COLLAB_TOKENPULSE;
  if (fromEnv) return fromEnv;
  const exe = process.platform === 'win32' ? 'tokenpulse.exe' : 'tokenpulse';
  return join(root, 'resources', 'bin', `${process.platform}-${process.arch}`, exe);
}

/**
 * 按环境变量组装选项（测试时把数据和正式数据分开）：
 * AGENT_COLLAB_MONITOR_DB 指定数据库，AGENT_COLLAB_MONITOR_ROOTS 指定日志目录（用系统的路径分隔符隔开）。
 */
export function monitorOptionsFromEnv(root: string, log?: (line: string) => void): MonitorOptions {
  const roots = (process.env.AGENT_COLLAB_MONITOR_ROOTS ?? '').split(delimiter).filter(Boolean);
  return { bin: resolveMonitorBin(root), db: process.env.AGENT_COLLAB_MONITOR_DB || undefined, roots, log };
}

export class MonitorService extends EventEmitter {
  private child?: ChildProcess;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly host = new Map<string, HostHandler>();
  private crashes: number[] = [];
  private stopping = false;
  private restartTimer?: NodeJS.Timeout;
  private stderrTail: string[] = [];
  private current: MonitorState = { phase: 'stopped' };

  constructor(private readonly opts: MonitorOptions) {
    super();
    // 界面上的「重新启动」「重新检测」：停止重启以后、或者组件刚构建好时手动再启动一次
    this.handle('restart_monitor', () => {
      this.restart();
      return this.state;
    });
  }

  /** 手动重新启动。正在运行或正在等待自动重启时什么也不做 */
  restart(): void {
    if (this.child || this.restartTimer) return;
    this.crashes = [];
    this.start();
  }

  get state(): MonitorState {
    return { ...this.current };
  }

  get running(): boolean {
    return this.current.phase === 'running' || this.current.phase === 'starting';
  }

  /** 注册宿主实现的命令；界面调用同名命令时交给它，不发给子进程 */
  handle(cmd: string, handler: HostHandler): void {
    this.host.set(cmd, handler);
  }

  /** 启动子进程。可执行文件不存在时状态为 missing，不报错 */
  start(): void {
    if (this.child) return;
    this.stopping = false;
    const bin = this.opts.bin;
    if (!bin || !existsSync(bin)) {
      this.setState({
        phase: 'missing',
        bin: bin ?? undefined,
        error: '用量监控组件还没有构建。在项目目录运行 npm run build:monitor（需要 Rust 工具链），然后重启 AgentCollab。',
      });
      return;
    }
    const args = ['bridge'];
    if (this.opts.db) args.push('--db', this.opts.db);
    for (const r of this.opts.roots ?? []) args.push('--root', r);
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.opts.env });
    } catch (e) {
      this.setState({ phase: 'failed', bin, error: `启动用量监控失败：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    this.child = child;
    this.stderrTail = [];
    this.setState({ phase: 'starting', bin });

    createInterface({ input: child.stdout! }).on('line', (line) => this.onLine(line));
    createInterface({ input: child.stderr! }).on('line', (line) => {
      if (!line.trim()) return;
      this.stderrTail = [...this.stderrTail.slice(-19), line];
      this.opts.log?.(line);
    });
    // 子进程已经退出时写标准输入会报 EPIPE，由 exit 事件统一处理
    child.stdin!.on('error', () => undefined);
    child.on('error', (e) => {
      // 例如没有执行权限：不会再有 exit 事件
      if (this.child !== child) return;
      this.child = undefined;
      this.rejectAll(new Error(`用量监控进程出错：${e.message}`));
      this.setState({ phase: 'failed', bin, error: `启动用量监控失败：${e.message}` });
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.onExit(code, signal);
    });
  }

  /** 界面发来的调用：只放行界面命令和宿主命令 */
  callFromUi(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
    const handler = this.host.get(cmd);
    if (handler) {
      try {
        return Promise.resolve(handler(args ?? {}));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
    if (!MONITOR_UI_COMMANDS.has(cmd)) return Promise.reject(new Error(`未知的命令：${cmd}`));
    return this.call(cmd, args);
  }

  /** 发命令给子进程（包括只给宿主用的命令） */
  call(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const child = this.child;
    if (!child || !child.stdin?.writable) {
      const why = this.current.error ?? (this.current.phase === 'stopped' ? '用量监控已停止' : '用量监控正在重启，请稍后再试');
      return Promise.reject(new Error(why));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`用量监控没有及时响应（${cmd}）`));
      }, this.opts.timeoutMs ?? 60_000);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  /** 停止子进程：关掉标准输入让它自己收尾，超时再杀 */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    if (child) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.stdin?.end();
      const timer = setTimeout(() => child.kill(), STOP_GRACE_MS);
      await exited;
      clearTimeout(timer);
    }
    this.child = undefined;
    this.rejectAll(new Error('用量监控已停止'));
    if (this.current.phase !== 'missing') this.setState({ phase: 'stopped', bin: this.current.bin });
  }

  private onLine(line: string): void {
    let msg: { id?: number; ok?: unknown; err?: string; event?: string; payload?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      this.opts.log?.(`无法解析的输出：${line.slice(0, 200)}`);
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (typeof msg.err === 'string') p.reject(new Error(msg.err));
      else p.resolve(msg.ok ?? null);
      return;
    }
    if (typeof msg.event === 'string') {
      // 第一条输出是采集状态：说明已经启动好了
      if (this.current.phase === 'starting') this.setState({ phase: 'running', bin: this.current.bin });
      this.emit('event', msg.event, msg.payload ?? null);
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const how = signal ? `信号 ${signal}` : `退出码 ${code}`;
    this.rejectAll(new Error(`用量监控进程退出了（${how}）`));
    if (this.stopping) return;
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    const detail = this.stderrTail.slice(-3).join('\n');
    const error = `用量监控进程意外退出（${how}）${detail ? `：${detail}` : ''}`;
    if (this.crashes.length >= MAX_CRASHES) {
      this.setState({ phase: 'failed', bin: this.current.bin, error: `${error}。短时间内反复退出，已停止重启。` });
      return;
    }
    const delays = this.opts.restartDelays ?? DEFAULT_DELAYS;
    const delay = delays[Math.min(this.crashes.length - 1, delays.length - 1)] ?? 1000;
    this.setState({ phase: 'restarting', bin: this.current.bin, error });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.stopping) this.start();
    }, delay);
  }

  private rejectAll(e: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
  }

  private setState(next: MonitorState): void {
    this.current = next;
    this.emit('state', this.state);
  }
}
