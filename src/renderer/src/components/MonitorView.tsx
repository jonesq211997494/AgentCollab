// 「用量」一栏：用量监控页（monitor.html，界面来自 TokenPulse）放在 iframe 里，这里在两边之间中转消息——
// 它的命令经这里交给后端，后端推来的事件经这里转给它（消息格式见 shared/monitor-frame.ts）。
// iframe 第一次切到这一栏时才创建，之后一直保留（切走时只是藏起来），页面里的状态不会丢。
import { CircleAlert, Hammer, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { frameTargetOrigin, isMonitorTheme, type FrameToHost, type HostToFrame } from '../../../shared/monitor-frame';
import type { MonitorState } from '../../../shared/types';
import { bridge, cleanError } from '../api';
import { onMonitorEvent, setTheme, toast, useStore } from '../store';
import { CopyButton, Spinner } from './ui';

const BUILD_CMD = 'npm run build:monitor';

export function MonitorView({ active }: { active: boolean }) {
  const state = useStore((s) => s.monitor);
  const phase = state?.phase;
  // 用量监控启动起来以后才创建 iframe；创建过就一直留着（之后停了、重启中也不拆，等它恢复）
  const [framed, setFramed] = useState(false);
  if (!framed && (phase === 'starting' || phase === 'running' || phase === 'restarting')) setFramed(true);

  let body;
  if (bridge?.remote)
    body = (
      <div className="monitor-empty">
        <div className="monitor-card">
          <span className="monitor-card-icon">
            <CircleAlert size={20} />
          </span>
          <h2>手机上看不了用量</h2>
          <p className="muted">用量监控跑在电脑上，请在电脑上的 AgentCollab 里打开「用量」查看。</p>
        </div>
      </div>
    );
  else if (framed) body = <MonitorFrame active={active} state={state} />;
  else if (phase === 'missing') body = <MonitorMissing state={state!} />;
  else if (phase === 'failed' || phase === 'stopped') body = <MonitorFailed state={state!} />;
  else
    body = (
      <div className="monitor-wait">
        <Spinner size={16} /> 正在连接用量监控…
      </div>
    );

  return (
    <section className="monitor-view" hidden={!active} aria-label="用量监控">
      {body}
    </section>
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function MonitorFrame({ active, state }: { active: boolean; state?: MonitorState }) {
  const theme = useStore((s) => s.theme);
  const ref = useRef<HTMLIFrameElement>(null);
  const activeRef = useRef(active);
  // 页面说"开始接收消息了"（或者加载完）之前先不显示，免得闪一下没套上主题的页面
  const [shown, setShown] = useState(false);
  // 地址只在创建时定下：之后换主题、显示与否都用消息告诉它，不重新加载
  const [src] = useState(() => `monitor.html#${new URLSearchParams({ theme, platform: bridge?.platform ?? 'web' })}`);

  const post = (msg: HostToFrame): void => {
    ref.current?.contentWindow?.postMessage(msg, frameTargetOrigin());
  };

  // 中转：页面的调用交给后端，后端推来的事件转给页面
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const win = ref.current?.contentWindow;
      if (!win || e.source !== win) return;
      const m = e.data as FrameToHost | null;
      if (!isPlainObject(m)) return;
      if (m.tp === 'hello') {
        setShown(true);
        post({ tp: 'state', theme: useStore.getState().theme, visible: activeRef.current });
      } else if (m.tp === 'call') {
        if (typeof m.id !== 'number' || typeof m.cmd !== 'string') return;
        const id = m.id;
        if (!bridge) {
          post({ tp: 'result', id, err: '没有可用的后端' });
          return;
        }
        bridge.monitorCall(m.cmd, isPlainObject(m.args) ? m.args : {}).then(
          (ok) => post({ tp: 'result', id, ok }),
          (err: unknown) => post({ tp: 'result', id, err: cleanError(err) }),
        );
      } else if (m.tp === 'theme' && isMonitorTheme(m.theme)) {
        setTheme(m.theme);
      }
    };
    window.addEventListener('message', onMessage);
    const off = onMonitorEvent((name, payload) => post({ tp: 'event', name, payload }));
    return () => {
      window.removeEventListener('message', onMessage);
      off();
    };
    // post 只读 ref，不需要作为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    post({ tp: 'theme', theme });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  useEffect(() => {
    activeRef.current = active;
    post({ tp: 'visible', visible: active });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // 用量监控（重新）启动好以后：之前失败的查询、错过的事件，让页面全部重新查一遍
  const phase = state?.phase;
  const [everRunning, setEverRunning] = useState(phase === 'running');
  if (phase === 'running' && !everRunning) setEverRunning(true);
  const prevPhase = useRef(phase);
  useEffect(() => {
    const prev = prevPhase.current;
    prevPhase.current = phase;
    if (phase === 'running' && prev !== undefined && prev !== 'running') post({ tp: 'reset' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  return (
    <>
      <MonitorBanner state={state} restarted={everRunning} />
      <div className="monitor-frame-wrap">
        <iframe
          ref={ref}
          className="monitor-frame"
          src={src}
          title="用量监控"
          allow="clipboard-read; clipboard-write"
          style={{ visibility: shown ? 'visible' : 'hidden' }}
          onLoad={() => setShown(true)}
        />
        {!shown && (
          <div className="monitor-wait">
            <Spinner size={16} /> 正在打开用量监控…
          </div>
        )}
      </div>
    </>
  );
}

/** iframe 已经在了、用量监控却没在正常运行时，在顶上提示一行 */
function MonitorBanner({ state, restarted }: { state?: MonitorState; restarted: boolean }) {
  const phase = state?.phase;
  if (phase === 'restarting')
    return (
      <div className="monitor-banner">
        <Spinner size={13} />
        <b>用量监控进程意外退出，正在重新启动…</b>
        {state?.error && <span className="detail">{state.error}</span>}
      </div>
    );
  if (phase === 'starting' && restarted)
    return (
      <div className="monitor-banner">
        <Spinner size={13} />
        <b>正在重新启动用量监控…</b>
      </div>
    );
  if (phase === 'failed' || phase === 'stopped')
    return (
      <div className="monitor-banner danger">
        <TriangleAlert size={15} />
        <b>{phase === 'failed' ? '用量监控已停止' : '用量监控没有在运行'}</b>
        <span className="detail" title={state?.error}>
          {state?.error ?? ''}
        </span>
        <RestartButton small />
      </div>
    );
  return null;
}

function RestartButton({ small, label = '重新启动' }: { small?: boolean; label?: string }) {
  const [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    if (!bridge) return;
    setBusy(true);
    try {
      await bridge.monitorCall('restart_monitor');
    } catch (e) {
      toast(`启动用量监控失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={`btn ${small ? 'sm' : 'primary'}`} onClick={() => void run()} disabled={busy}>
      {busy ? <Spinner size={13} /> : <RefreshCw size={small ? 13 : 15} />}
      {label}
    </button>
  );
}

/** 还没有构建用量监控组件（Rust 程序） */
function MonitorMissing({ state }: { state: MonitorState }) {
  return (
    <div className="monitor-empty">
      <div className="monitor-card">
        <span className="monitor-card-icon">
          <Hammer size={20} />
        </span>
        <h2>用量监控组件还没有构建</h2>
        <p className="muted">
          用量监控（TokenPulse）的采集核心是一个 Rust 程序，需要先编译一次。装好 Rust 工具链（rustup.rs）以后，在 AgentCollab 的项目目录里运行：
        </p>
        <div className="monitor-cmd">
          <code>{BUILD_CMD}</code>
          <CopyButton text={BUILD_CMD} />
        </div>
        <p className="muted small">
          Linux 上要先装 <code>libgtk-3-dev libssl-dev pkg-config</code>（悬浮窗用 GTK3）；不需要悬浮窗的话可以运行{' '}
          <code>{BUILD_CMD} -- --no-default-features</code>。
        </p>
        {state.bin && (
          <p className="muted small">
            构建结果会放在 <code className="break">{state.bin}</code>
          </p>
        )}
        <div className="monitor-actions">
          <RestartButton label="构建好了，重新检测" />
        </div>
      </div>
    </div>
  );
}

/** 用量监控启动失败（反复意外退出、没有执行权限等） */
function MonitorFailed({ state }: { state: MonitorState }) {
  return (
    <div className="monitor-empty">
      <div className="monitor-card">
        <span className="monitor-card-icon danger">
          <CircleAlert size={20} />
        </span>
        <h2>{state.phase === 'stopped' ? '用量监控没有在运行' : '用量监控没能启动'}</h2>
        {state.error && <pre className="monitor-error">{state.error}</pre>}
        <p className="muted small">协同功能不受影响。可以重新启动试试；如果一直失败，用终端启动 AgentCollab 能看到更详细的错误输出。</p>
        <div className="monitor-actions">
          <RestartButton />
        </div>
      </div>
    </div>
  );
}
