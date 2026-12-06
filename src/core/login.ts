// 在 AgentCollab 里运行 agent 自己的登录命令，不需要终端：
// claude auth login、codex login 这类命令在没有终端时也能用——它们会自己打开浏览器，同时把链接打印出来，
// 需要时等你粘贴网页上显示的授权码。这里把输出按行推给界面，挑出里面的链接，命令停下来等输入时提示你。
// 账号和密码只在浏览器里、在各家自己的登录页上输入，AgentCollab 碰不到。
import spawn from 'cross-spawn';
import type { ChildProcess } from 'node:child_process';
import { killTree } from './process';
import { errorMessage } from './util';

export interface LoginSink {
  line(text: string): void;
  url(url: string): void;
  /** 命令打印了半行就停下来了（多半是在等输入，比如「Paste code here if prompted >」） */
  prompt(text: string): void;
}

export interface LoginResult {
  ok: boolean;
  error?: string;
}

export interface LoginHandle {
  /** 把一行文字交给命令的标准输入（授权码之类） */
  write(text: string): void;
  cancel(): void;
  readonly done: Promise<LoginResult>;
}

// 颜色、光标移动等控制序列，以及 OSC（比如终端里的超链接）
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const URL_RE = /https?:\/\/[^\s"'<>`]+/g;

/**
 * 把输出切成一行一行：去掉控制字符；用 \r 原地刷新的进度行只留最后的样子；
 * 没有换行、又停了一会儿的半行，当作在等输入。
 */
export class OutputLines {
  private buf = '';
  private timer?: NodeJS.Timeout;
  private readonly seen = new Set<string>();

  constructor(
    private readonly sink: LoginSink,
    private readonly idleMs = 300,
  ) {}

  push(chunk: string): void {
    this.buf += chunk;
    const parts = this.buf.split('\n');
    this.buf = parts.pop() ?? '';
    for (const p of parts) this.emit(p, false);
    clearTimeout(this.timer);
    if (this.buf) this.timer = setTimeout(() => this.flushPartial(), this.idleMs);
  }

  end(): void {
    clearTimeout(this.timer);
    const rest = this.buf;
    this.buf = '';
    if (rest) this.emit(rest, false);
  }

  private flushPartial(): void {
    const rest = this.buf;
    this.buf = '';
    if (rest) this.emit(rest, true);
  }

  private emit(raw: string, partial: boolean): void {
    let t = raw.replace(ANSI, '');
    if (t.includes('\r')) t = t.split('\r').filter(Boolean).pop() ?? '';
    // eslint-disable-next-line no-control-regex
    t = t.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd();
    if (!t.trim()) return;
    if (t.length > 2000) t = `${t.slice(0, 2000)}…`;
    this.sink.line(t);
    for (const m of t.matchAll(URL_RE)) {
      const u = m[0].replace(/[),.;:!?，。]+$/, '');
      if (!this.seen.has(u)) {
        this.seen.add(u);
        this.sink.url(u);
      }
    }
    if (partial) this.sink.prompt(t);
  }
}

/** 运行登录命令；标准输入一直开着，等你在界面上粘贴授权码 */
export function runLoginCommand(o: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  sink: LoginSink;
  timeoutMs: number;
}): LoginHandle {
  let child: ChildProcess | undefined;
  let cancelled = false;
  let timedOut = false;
  const out = new OutputLines(o.sink);
  const done = new Promise<LoginResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: LoginResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      out.end();
      resolve(r);
    };
    try {
      child = spawn(o.command, o.args, {
        cwd: o.cwd,
        env: o.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX 下放进独立进程组，取消时连同它启动的子进程一起结束
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      finish({ ok: false, error: `无法启动：${errorMessage(e)}` });
      return;
    }
    const proc = child;
    timer = setTimeout(() => {
      timedOut = true;
      killTree(proc);
    }, o.timeoutMs);
    proc.stdout!.setEncoding('utf8');
    proc.stderr!.setEncoding('utf8');
    proc.stdout!.on('data', (d: string) => out.push(d));
    proc.stderr!.on('data', (d: string) => out.push(d));
    proc.stdin!.on('error', () => {
      /* 进程退出后再写会 EPIPE，由 close 统一处理 */
    });
    proc.on('error', (err) => {
      setTimeout(() => finish({ ok: false, error: `无法启动：${err.message}` }), 50);
    });
    proc.on('close', (code, signal) => {
      if (cancelled) finish({ ok: false, error: '已取消' });
      else if (timedOut) finish({ ok: false, error: `等了 ${Math.round(o.timeoutMs / 60_000)} 分钟还没完成，已经停止` });
      else if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: `登录命令没有成功（${signal ? `被信号 ${signal} 结束` : `退出码 ${code ?? '未知'}`}）` });
    });
  });
  return {
    write: (text) => {
      try {
        child?.stdin?.write(`${text}\n`);
      } catch {
        /* 由 close 统一处理 */
      }
    },
    cancel: () => {
      cancelled = true;
      if (child && child.exitCode === null && child.signalCode === null) killTree(child);
    },
    done,
  };
}
