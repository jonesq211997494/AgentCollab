// CLI 窗口的终端：用 xterm.js 显示 CLI 自己的交互界面（和在系统终端里用一样）。
// 打开时先把后端存着的屏幕写进来，再接着写实时输出（只接同一次启动、编号更大的），
// 所以切到别的窗口再切回来、关掉程序再打开，都能看到之前的内容。
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { CircleAlert, Info, Play, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CLI_COLS, CLI_ROWS, type CliAttach, type CliWindow } from '../../../shared/cli';
import { call, cleanError } from '../api';
import { onCliData, takeAutostart } from '../cli';
import { Spinner } from './ui';

/** 终端一直用深色：三家 CLI 默认的配色都是给深色背景设计的 */
const THEME: ITheme = {
  background: '#15161c',
  foreground: '#e4e4ea',
  cursor: '#e4e4ea',
  cursorAccent: '#15161c',
  selectionBackground: 'rgba(120, 140, 255, 0.35)',
  black: '#1f2028',
  red: '#f07070',
  green: '#6fcf8f',
  yellow: '#e6c36a',
  blue: '#6ea8f5',
  magenta: '#c290f2',
  cyan: '#5dcfcf',
  white: '#d6d6de',
  brightBlack: '#6e6f7c',
  brightRed: '#ff8f8f',
  brightGreen: '#8fe3ab',
  brightYellow: '#f4d88c',
  brightBlue: '#8fc0ff',
  brightMagenta: '#d8adff',
  brightCyan: '#86e5e5',
  brightWhite: '#ffffff',
};

function monoFont(): string {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace';
  } catch {
    return 'monospace';
  }
}

interface Chunk {
  gen: number;
  seq: number;
  data: string;
}

export function CliTerminalView({ w }: { w: CliWindow }) {
  const id = w.id;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /**
   * gen / seq：现在显示的是第几次启动的终端、接到了第几批输出；attaching：正在取屏幕，这期间推来的输出先存在 pending 里；
   * req：最近一次取屏幕的请求（旧请求的结果不要）
   */
  const st = useRef({ gen: -1, seq: 0, attaching: true, pending: [] as Chunk[], running: false, req: 0, starting: false });
  const [ready, setReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  const running = w.term === 'running';

  // 窗口的状态变了（终端退出了、在别处启动了）：输入跟着停 / 开
  useEffect(() => {
    st.current.running = running;
  }, [running]);

  /** 按显示区域的大小调整终端的行列数；变了返回 true */
  const fitNow = (): boolean => {
    const host = hostRef.current;
    const fit = fitRef.current;
    const term = termRef.current;
    // 栏目藏起来时（display: none）量不出大小，等显示出来再调整
    if (!host || !fit || !term || host.clientWidth < 40 || host.clientHeight < 40) return false;
    const before = `${term.cols}x${term.rows}`;
    try {
      fit.fit();
    } catch {
      return false;
    }
    return `${term.cols}x${term.rows}` !== before;
  };

  /** 把终端大小告诉 CLI（它会按新的大小重画） */
  const pushSize = () => {
    const term = termRef.current;
    if (term && st.current.running) void call('cliResize', id, term.cols, term.rows).catch(() => undefined);
  };

  /** 写入取到的屏幕，再接上这期间推来的输出 */
  const apply = (a: CliAttach) => {
    const term = termRef.current;
    if (!term) return;
    const s = st.current;
    term.reset();
    // 正在运行的：先按 CLI 那边的大小写屏幕（光标位置才对得上），写完再按窗口调整
    if (a.running && a.cols > 0 && a.rows > 0) term.resize(a.cols, a.rows);
    if (a.screen) term.write(a.screen);
    s.gen = a.gen;
    s.seq = a.seq;
    s.running = a.running;
    const later = s.pending.filter((p) => p.gen === a.gen && p.seq > a.seq).sort((x, y) => x.seq - y.seq);
    const newer = s.pending.some((p) => p.gen > a.gen);
    s.pending = [];
    s.attaching = false;
    for (const p of later) {
      if (p.seq <= s.seq) continue;
      s.seq = p.seq;
      term.write(p.data);
    }
    term.write('', () => {
      fitNow();
      pushSize();
    });
    setReady(true);
    // 取屏幕的时候又启动了一次（别的地方点的）：重新取
    if (newer) void attach();
  };

  const attach = async () => {
    const s = st.current;
    const token = ++s.req;
    s.attaching = true;
    s.pending = [];
    try {
      const a = await call('cliAttach', id);
      if (token === s.req) apply(a);
    } catch (e) {
      if (token === s.req) {
        s.attaching = false;
        setError(cleanError(e));
        setReady(true);
      }
    }
  };

  const start = async () => {
    const s = st.current;
    if (s.starting) return;
    s.starting = true;
    setStarting(true);
    setError(undefined);
    setNote(undefined);
    fitNow();
    const term = termRef.current;
    const token = ++s.req;
    s.attaching = true;
    s.pending = [];
    try {
      const a = await call('cliStart', id, term?.cols ?? CLI_COLS, term?.rows ?? CLI_ROWS);
      if (token === s.req) {
        apply(a);
        if (a.note) setNote(a.note);
        termRef.current?.focus();
      }
    } catch (e) {
      if (token === s.req) s.attaching = false;
      setError(cleanError(e));
    } finally {
      s.starting = false;
      setStarting(false);
    }
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const font = monoFont();
    const term = new Terminal({
      fontFamily: font,
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      theme: THEME,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    fitNow();
    // 等宽字体（随程序打包的网页字体）第一次用时才加载：加载好后重新量字符大小，不然格子对不齐
    const first = `13px ${font.split(',')[0].trim()}`;
    if (document.fonts && !document.fonts.check(first)) {
      void document.fonts
        .load(first)
        .then(() => {
          if (disposed) return;
          term.options.fontFamily = 'monospace';
          term.options.fontFamily = font;
          if (fitNow()) pushSize();
        })
        .catch(() => undefined);
    }

    const off = onCliData(id, (gen, seq, data) => {
      const s = st.current;
      if (s.attaching) {
        s.pending.push({ gen, seq, data });
        return;
      }
      if (gen > s.gen) {
        void attach();
        return;
      }
      if (gen !== s.gen || seq <= s.seq) return;
      s.seq = seq;
      term.write(data);
    });
    const send = (d: string) => {
      if (st.current.running) void call('cliInput', id, d).catch(() => undefined);
    };
    const subs = [term.onData(send), term.onBinary(send)];
    // Ctrl+Shift+C 复制选中的文字，Ctrl+Shift+V 粘贴（Ctrl+C 照常发给 CLI）
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return true;
      const k = e.key.toLowerCase();
      if (k === 'c') {
        const sel = term.getSelection();
        if (sel) void navigator.clipboard?.writeText(sel).catch(() => undefined);
        e.preventDefault();
        return false;
      }
      if (k === 'v') {
        e.preventDefault();
        void navigator.clipboard
          ?.readText()
          .then((t) => {
            if (t && st.current.running && !disposed) term.paste(t);
          })
          .catch(() => undefined);
        return false;
      }
      return true;
    });

    // 窗口大小变了（包括从别的栏目切回来）：重新量，告诉 CLI
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!disposed && fitNow()) pushSize();
      }, 60);
    });
    ro.observe(host);

    void (async () => {
      await attach();
      if (disposed) return;
      // 刚新开的窗口：直接启动 CLI
      if (takeAutostart(id)) await start();
      else if (st.current.running) term.focus();
    })();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      ro.disconnect();
      off();
      for (const s of subs) s.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // 组件按窗口编号区分（换窗口时重新创建），这里只在创建时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const resumeLabel = w.sessionId ? '接着这个会话' : w.agent === 'codex' && w.term !== 'none' ? '接着上次的会话' : `启动 ${w.agentName}`;
  const showStart = ready && !running && !starting;

  return (
    <div className="cli-term-wrap">
      {note && (
        <div className="cli-term-bar info">
          <Info size={14} />
          <span>{note}</span>
          <button className="icon-btn sm" title="关掉提示" aria-label="关掉提示" onClick={() => setNote(undefined)}>
            <X size={13} />
          </button>
        </div>
      )}
      {error && (
        <div className="cli-term-bar error">
          <CircleAlert size={14} />
          <span>{error}</span>
          <button className="icon-btn sm" title="关掉提示" aria-label="关掉提示" onClick={() => setError(undefined)}>
            <X size={13} />
          </button>
        </div>
      )}
      <div className="cli-term" onClick={() => termRef.current?.focus()}>
        <div className="cli-term-host" ref={hostRef} />
        {!ready && (
          <div className="cli-term-overlay">
            <Spinner size={16} />
          </div>
        )}
        {starting && (
          <div className="cli-term-overlay">
            <Spinner size={16} /> 正在启动 {w.agentName}…
          </div>
        )}
        {showStart && w.term === 'none' && !w.hasScreen && (
          <div className="cli-term-overlay">
            <div className="cli-term-start">
              <div className="muted">
                {w.sessionId ? `接着 ${w.agentName} 的会话 ${w.sessionId.slice(0, 8)}…` : `在 ${w.cwd} 里打开 ${w.agentName}`}
              </div>
              <button className="btn primary" onClick={() => void start()}>
                <Play size={15} />
                {resumeLabel}
              </button>
            </div>
          </div>
        )}
      </div>
      {showStart && (w.term !== 'none' || w.hasScreen) && (
        <div className="cli-term-foot">
          <span className="muted small">
            {w.term === 'exited'
              ? `${w.agentName} 已退出${w.exitCode !== undefined && w.exitCode !== null && w.exitCode !== 0 ? `（退出码 ${w.exitCode}）` : ''}。上面是退出时的屏幕`
              : `上面是上次的屏幕`}
            {w.sessionId ? '；会话还在，可以接着聊' : ''}
          </span>
          <button className="btn primary sm" onClick={() => void start()}>
            <Play size={14} />
            {resumeLabel}
          </button>
        </div>
      )}
      {running && <div className="cli-term-tip muted small">Ctrl + Shift + C 复制选中的文字 · Ctrl + Shift + V 粘贴 · 在 CLI 里退出（比如 /exit）或者点上面的「结束终端」</div>}
    </div>
  );
}
