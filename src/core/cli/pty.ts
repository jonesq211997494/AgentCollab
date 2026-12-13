// 终端会话：用 node-pty 在伪终端里运行 CLI 的交互界面，同时把输出喂给一个看不见的 xterm（@xterm/headless），
// 随时能把屏幕（连同颜色和往上翻的内容）序列化下来：界面中途打开时先显示它，关掉程序时存到磁盘，下次打开还能看到。
// 做法参考 orca（github.com/stablyai/orca）的终端：node-pty + @xterm/headless + @xterm/addon-serialize。
import type { IPty } from 'node-pty';
import crossSpawn from 'cross-spawn';
import * as serializeNs from '@xterm/addon-serialize';
import * as headlessNs from '@xterm/headless';

type HeadlessTerminal = import('@xterm/headless').Terminal;
type Serializer = import('@xterm/addon-serialize').SerializeAddon;
type PtyModule = typeof import('node-pty');

/**
 * 这两个包同时有 CommonJS 和 ES 模块两种写法：打包时用的是 ES 模块（有具名导出），
 * 直接用 Node 运行（测试、网页调试模式）时用的是 CommonJS（具名导出可能在 default 里面）。两种都兼容。
 */
function pick<T>(ns: unknown, name: string): T {
  const o = ns as Record<string, unknown> & { default?: Record<string, unknown> };
  const v = o[name] ?? o.default?.[name];
  if (!v) throw new Error(`终端组件缺少 ${name}`);
  return v as T;
}
const headless = { Terminal: pick<typeof import('@xterm/headless').Terminal>(headlessNs, 'Terminal') };
const serialize = { SerializeAddon: pick<typeof import('@xterm/addon-serialize').SerializeAddon>(serializeNs, 'SerializeAddon') };

/** 屏幕往上最多留这么多行 */
export const SCROLLBACK = 5000;
/** 存到磁盘的屏幕最多带这么多行往上翻的内容 */
const SAVED_SCROLLBACK = 3000;
/** 存到磁盘的屏幕最大长度（字符），超过了就少带一些往上翻的内容 */
const SAVED_MAX = 2_000_000;
/** 输出攒这么久再推给界面（打字时也不会觉得慢） */
const FLUSH_MS = 16;

let ptyModule: Promise<PtyModule> | undefined;

/** 用到时才加载 node-pty（它要编译；没编译好时只是终端用不了，程序其他部分照常） */
export function loadPty(): Promise<PtyModule> {
  ptyModule ??= import('node-pty')
    .then((m) => ((m as unknown as { default?: PtyModule }).default?.spawn ? (m as unknown as { default: PtyModule }).default : m))
    .catch((e: unknown) => {
      ptyModule = undefined;
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`终端组件 node-pty 用不了：${msg.split('\n')[0]}。在项目文件夹里运行 npm run build:pty 编译它，然后重新打开 AgentCollab。`);
    });
  return ptyModule;
}

export interface TermStartOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  /** 一批输出（已经写进看不见的终端了）；seq 每批加一 */
  onData: (data: string, seq: number) => void;
  /** CLI 退出了（这时屏幕已经是最后的样子；返回的 Promise 结束之前看不见的终端都还在，可以存屏幕） */
  onExit: (exitCode: number | null, signal: number | undefined) => void | Promise<void>;
}

const clampSize = (n: number, lo: number, hi: number, d: number) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d);

export class TermSession {
  readonly pid: number;
  private readonly pty: IPty;
  private readonly term: HeadlessTerminal;
  private readonly ser: Serializer;
  private pending = '';
  private timer?: NodeJS.Timeout;
  private _seq = 0;
  private _running = true;
  private _cols: number;
  private _rows: number;
  /** 退出了（或者被结束了）：exitCode 有值 */
  exitCode: number | null = null;
  readonly exited: Promise<void>;

  private constructor(pty: IPty, term: HeadlessTerminal, ser: Serializer, o: TermStartOptions) {
    this.pty = pty;
    this.term = term;
    this.ser = ser;
    this.pid = pty.pid;
    this._cols = term.cols;
    this._rows = term.rows;
    pty.onData((d) => {
      this.term.write(d);
      this.pending += d;
      this.timer ??= setTimeout(() => this.flush(o.onData), FLUSH_MS);
    });
    this.exited = new Promise((resolve) => {
      pty.onExit(({ exitCode, signal }) => {
        this.flush(o.onData);
        this._running = false;
        this.exitCode = exitCode;
        // 等看不见的终端把剩下的输出处理完，屏幕才完整
        this.term.write('', () => {
          void Promise.resolve()
            .then(() => o.onExit(exitCode, signal || undefined))
            .catch(() => undefined)
            .finally(() => resolve());
        });
      });
    });
  }

  static async start(o: TermStartOptions): Promise<TermSession> {
    const pty = await loadPty();
    const cols = clampSize(o.cols, 20, 500, 100);
    const rows = clampSize(o.rows, 5, 300, 30);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env)) if (typeof v === 'string') env[k] = v;
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    if (!env.LANG && !env.LC_ALL && process.platform !== 'win32') env.LANG = 'C.UTF-8';
    // ConPTY 不能直接启动 npm 的 .cmd 垫片。沿用 cross-spawn 对批处理参数的转义，
    // 已转义的 cmd 命令行按原样交给 node-pty，不能再由它套一轮引号。
    let command = o.command;
    let args: string | string[] = o.args;
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
      const { _parse } = crossSpawn as typeof crossSpawn & {
        _parse(command: string, args: string[], options: object): { command: string; args: string[]; options: { windowsVerbatimArguments?: boolean } };
      };
      if (!_parse) throw new Error('当前版本的 cross-spawn 不支持 Windows 批处理命令');
      const parsed = _parse(command, args, { env, cwd: o.cwd });
      if (!parsed.options.windowsVerbatimArguments) throw new Error('无法准备 Windows 批处理命令');
      command = parsed.command;
      args = parsed.args.join(' ');
    }
    // 使用 node-pty 自带的 ConPTY。关闭时由它释放控制台，不再另起进程附加到正在退出的控制台。
    const p = pty.spawn(command, args, {
      name: 'xterm-256color', cols, rows, cwd: o.cwd, env,
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
    });
    const term = new headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    const ser = new serialize.SerializeAddon();
    term.loadAddon(ser as never);
    return new TermSession(p, term, ser, o);
  }

  get running(): boolean {
    return this._running;
  }
  get seq(): number {
    return this._seq;
  }
  get cols(): number {
    return this._cols;
  }
  get rows(): number {
    return this._rows;
  }

  private flush(onData: TermStartOptions['onData']): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.pending) return;
    const data = this.pending;
    this.pending = '';
    onData(data, ++this._seq);
  }

  /** 你敲的键 */
  write(data: string): void {
    if (this._running) this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    const c = clampSize(cols, 20, 500, this._cols);
    const r = clampSize(rows, 5, 300, this._rows);
    if (c === this._cols && r === this._rows) return;
    this._cols = c;
    this._rows = r;
    this.term.resize(c, r);
    if (this._running) {
      try {
        this.pty.resize(c, r);
      } catch {
        /* 进程刚好退出了 */
      }
    }
  }

  /**
   * 现在的屏幕和它对应的输出编号：编号不大于 seq 的输出都已经在屏幕里了，之后的要接着写。
   * 先把还没推出去的输出推出去，再等看不见的终端处理完到这里为止的输出，然后序列化。
   */
  snapshot(onData: TermStartOptions['onData'], scrollback?: number): Promise<{ screen: string; seq: number }> {
    this.flush(onData);
    const seq = this._seq;
    return new Promise((resolve) => {
      this.term.write('', () => resolve({ screen: this.serialize(scrollback), seq }));
    });
  }

  /** 存到磁盘用的屏幕（往上翻的内容少带一些，太长了再减） */
  savedScreen(): Promise<string> {
    return new Promise((resolve) => {
      this.term.write('', () => {
        let lines = SAVED_SCROLLBACK;
        let s = this.serialize(lines);
        while (s.length > SAVED_MAX && lines > 100) {
          lines = Math.floor(lines / 2);
          s = this.serialize(lines);
        }
        resolve(s.length > SAVED_MAX ? s.slice(-SAVED_MAX) : s);
      });
    });
  }

  private serialize(scrollback?: number): string {
    try {
      return this.ser.serialize(scrollback === undefined ? {} : { scrollback });
    } catch {
      return '';
    }
  }

  /** 结束 CLI（先发挂断信号，过一会儿还没退出就强制结束） */
  kill(): void {
    if (!this._running) return;
    try {
      this.pty.kill(process.platform === 'win32' ? undefined : 'SIGHUP');
    } catch {
      /* 已经退出了 */
    }
    const t = setTimeout(() => {
      if (!this._running) return;
      try {
        this.pty.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
      } catch {
        /* 已经退出了 */
      }
    }, 3000);
    t.unref?.();
  }

  /** 结束 CLI，退出之后释放看不见的终端 */
  dispose(): void {
    this.kill();
    void this.exited.then(() => {
      if (this.timer) clearTimeout(this.timer);
      this.term.dispose();
    });
  }
}
