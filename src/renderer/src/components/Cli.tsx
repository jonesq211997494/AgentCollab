// 「设置 → CLI」：侧栏（窗口 / 历史会话）、新开窗口、窗口页（终端和会话窗口两种方式，随时切换）、历史会话的预览。
import {
  CircleAlert,
  ExternalLink,
  FolderOpen,
  History,
  Info,
  Link2,
  MessageSquareText,
  PanelsTopLeft,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  UserRound,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BUILTIN_AGENTS, PERMISSION_HELP, PERMISSION_LABELS, isNativeAgent } from '../../../shared/agents';
import { TERMINAL_AGENTS, baseName, canUseTerminal, type CliHistoryItem, type CliView, type CliWindow } from '../../../shared/cli';
import type { AgentId, FolderInfo, NativeAgentId, PermissionLevel } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import {
  isActiveWindow,
  lastNewWindow,
  loadHistory,
  loadPreview,
  navigateCli,
  openCliWindow,
  patchCliWindow,
  previewKey,
  rememberNewWindow,
  removeCliWindow,
  setCliTab,
  setHistoryQuery,
  useCli,
} from '../cli';
import { addedAgentIds, askConfirm, loadAccounts, openAddAgent, openAuthDialog, toast, useStore } from '../store';
import { AgentSelect } from './AgentSelect';
import { CliChatView, CliMessages } from './CliChat';
import { CliTerminalView } from './CliTerminal';
import { AgentAvatar, Spinner, relTime, useAgentMeta, useNow } from './ui';

const SHORT: Record<NativeAgentId, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const ENTRY: Record<NonNullable<CliHistoryItem['entry']>, string> = { cli: '命令行', desktop: '桌面版', sdk: '程序调用', ide: 'IDE' };
const FROM: Record<NonNullable<CliWindow['sessionFrom']>, string> = {
  preset: '开终端时指定的',
  detected: '从 CLI 的会话文件或者输出里找到的',
  reported: '会话窗口里 CLI 报告的',
  history: '从历史会话打开的',
};

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------- 侧栏 ----------------

export function CliSidebar() {
  const tab = useCli((s) => s.tab);
  const route = useCli((s) => s.route);
  const count = useCli((s) => s.windows.length);

  return (
    <aside className="sidebar">

      <button className={`btn primary block ${route.page === 'new' ? 'is-current' : ''}`} onClick={() => navigateCli({ page: 'new' })}>
        <Plus size={16} />
        新开窗口
      </button>

      <div className="seg cli-tabs" role="tablist" aria-label="窗口或者历史会话">
        <button role="tab" aria-selected={tab === 'windows'} className={`seg-btn ${tab === 'windows' ? 'active' : ''}`} onClick={() => setCliTab('windows')}>
          <PanelsTopLeft size={14} />
          窗口{count ? ` ${count}` : ''}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'history'}
          className={`seg-btn ${tab === 'history' ? 'active' : ''}`}
          onClick={() => setCliTab('history')}
          title="Claude Code、Codex、Gemini CLI 自己存的会话（AgentCollab 之外开的也在）"
        >
          <History size={14} />
          历史会话
        </button>
      </div>

      {tab === 'windows' ? <WindowList /> : <HistoryList />}

    </aside>
  );
}

function WindowState({ w }: { w: CliWindow }) {
  if (w.busy)
    return (
      <span className="run-item-status running" title="会话窗口里有消息在处理">
        <Spinner size={12} />
      </span>
    );
  if (w.term === 'running') return <span className="cli-live-dot" title="终端在运行" />;
  return (
    <span className="run-item-status" title={w.view === 'terminal' ? '终端' : '会话窗口'}>
      {w.view === 'terminal' ? <SquareTerminal size={13} /> : <MessageSquareText size={13} />}
    </span>
  );
}

function WindowList() {
  const windows = useCli((s) => s.windows);
  const loaded = useCli((s) => s.loaded);
  const route = useCli((s) => s.route);
  const now = useNow(true, 30_000);
  const current = route.page === 'window' ? route.id : undefined;
  return (
    <nav className="run-list">
      {loaded && windows.length === 0 && (
        <div className="side-empty">还没有窗口。新开一个：选一个 agent 和项目文件夹，用终端或者会话窗口跟它聊。关掉程序再打开，窗口和会话都还在。</div>
      )}
      {windows.map((w) => (
        <button
          key={w.id}
          className={`run-item cli-item ${current === w.id ? 'active' : ''}`}
          onClick={() => navigateCli({ page: 'window', id: w.id })}
          title={`${w.title}\n${w.cwd}`}
        >
          <AgentAvatar agent={w.agent} size={22} name={w.agentName} />
          <span className="run-item-main">
            <span className="run-item-title">{w.title}</span>
            <span className="run-item-meta ellipsis">{w.preview || baseName(w.cwd)}</span>
          </span>
          <span className="group-item-side">
            <span className="group-item-time">{relTime(w.updatedAt, now)}</span>
            <WindowState w={w} />
          </span>
        </button>
      ))}
    </nav>
  );
}

function HistoryList() {
  const history = useCli((s) => s.history);
  const loading = useCli((s) => s.historyLoading);
  const error = useCli((s) => s.historyError);
  const q = useCli((s) => s.historyQuery);
  const route = useCli((s) => s.route);
  const now = useNow(true, 60_000);
  const [text, setText] = useState(q.text ?? '');
  const selected = route.page === 'history' ? previewKey(route.item.agent, route.item.sessionId) : undefined;

  // 打字停下来再搜
  useEffect(() => {
    const v = text.trim();
    if (v === (useCli.getState().historyQuery.text ?? '')) return;
    const t = setTimeout(() => {
      setHistoryQuery({ text: v || undefined });
      void loadHistory();
    }, 300);
    return () => clearTimeout(t);
  }, [text]);

  const pickAgent = (agent?: NativeAgentId) => {
    setHistoryQuery({ agent });
    void loadHistory();
  };
  const notes = history?.sources.filter((s) => s.note) ?? [];
  const nothing = history && history.sources.length > 0 && history.sources.every((s) => s.found === 0);

  return (
    <>
      <div className="cli-hist-filters">
        <label className="cli-search">
          <Search size={14} />
          <input value={text} placeholder="搜索标题、文件夹、会话编号" spellCheck={false} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="cli-agent-chips">
          <button className={`cli-chip ${!q.agent ? 'on' : ''}`} onClick={() => pickAgent(undefined)}>
            全部
          </button>
          {TERMINAL_AGENTS.map((a) => (
            <button key={a} className={`cli-chip ${q.agent === a ? 'on' : ''}`} onClick={() => pickAgent(a)}>
              {SHORT[a]}
            </button>
          ))}
        </div>
      </div>
      <nav className="run-list">
        {loading && !history && (
          <div className="side-empty">
            <Spinner size={13} /> 正在读取…
          </div>
        )}
        {error && <div className="side-empty danger">读取失败：{error}</div>}
        {history && history.items.length === 0 && !loading && (
          <div className="side-empty">
            {q.text || q.agent
              ? '没有找到符合条件的会话。'
              : nothing
                ? '没找到 CLI 存的会话。在终端里用过 Claude Code、Codex 或者 Gemini CLI 之后，它们存的会话会列在这里。'
                : '没有可以显示的会话。'}
          </div>
        )}
        {history?.items.map((it) => {
          const key = previewKey(it.agent, it.sessionId);
          const meta = [it.cwd ? baseName(it.cwd) : '不知道文件夹', it.entry && it.entry !== 'cli' ? ENTRY[it.entry] : '', !it.interactive && it.entry !== 'sdk' ? '程序调用' : '']
            .filter(Boolean)
            .join(' · ');
          return (
            <button
              key={key}
              className={`run-item cli-item ${selected === key ? 'active' : ''}`}
              onClick={() => navigateCli({ page: 'history', item: it })}
              title={`${it.title}\n${it.cwd ?? ''}`}
            >
              <AgentAvatar agent={it.agent} size={22} />
              <span className="run-item-main">
                <span className="run-item-title">{it.title}</span>
                <span className="run-item-meta ellipsis">{meta}</span>
              </span>
              <span className="group-item-side">
                <span className="group-item-time">{relTime(it.updatedAt, now)}</span>
                {it.windowId && (
                  <span className="run-item-status" title="已经有窗口在用这个会话">
                    <Link2 size={12} />
                  </span>
                )}
              </span>
            </button>
          );
        })}
        {history && history.total > history.items.length && (
          <div className="side-empty">
            只列出了最近的 {history.items.length} 个（一共 {history.total} 个），更早的用搜索找。
          </div>
        )}
        {notes.map((s) => (
          <div key={s.agent} className="side-empty cli-source-note" title={s.dirs.join('\n')}>
            <Info size={12} /> {s.note}
          </div>
        ))}
      </nav>
      <div className="cli-hist-foot">
        <label className="cli-check" title="claude -p、codex exec 这类程序调用开的会话（包括 AgentCollab 协作和项目组里的调用）">
          <input
            type="checkbox"
            checked={Boolean(q.all)}
            onChange={(e) => {
              setHistoryQuery({ all: e.target.checked || undefined });
              void loadHistory();
            }}
          />
          也显示程序调用的{!q.all && history?.hidden ? `（${history.hidden} 个）` : ''}
        </label>
        <button className="icon-btn sm" title="重新读取" onClick={() => void loadHistory()} disabled={loading}>
          {loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
        </button>
      </div>
    </>
  );
}

// ---------------- 新开窗口 ----------------

export function CliNewPage() {
  const settings = useStore((s) => s.settings);
  const agents = useStore((s) => s.agents);
  const last = useMemo(() => lastNewWindow(), []);
  const choices = addedAgentIds(settings);
  const [picked, setPicked] = useState<AgentId | undefined>(last.lastAgent);
  const agent: AgentId | undefined = picked && choices.includes(picked) ? picked : (choices.find((a) => canUseTerminal(a)) ?? choices[0]);
  const [cwd, setCwd] = useState(() => last.lastCwd ?? settings?.lastCwd ?? '');
  const [view, setView] = useState<CliView>(last.lastView ?? 'terminal');
  const [title, setTitle] = useState('');
  const [model, setModel] = useState('');
  const [permission, setPermission] = useState<PermissionLevel>('edit');
  const [folder, setFolder] = useState<FolderInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const termOk = agent ? canUseTerminal(agent) : false;
  const effView: CliView = termOk ? view : 'chat';
  const status = agent ? agents?.find((a) => a.id === agent) : undefined;
  const meta = useAgentMeta();
  const agentName = agent ? meta(agent).name : '';

  useEffect(() => {
    const p = cwd.trim();
    if (!p) {
      setFolder(null);
      return;
    }
    const t = setTimeout(() => {
      call('inspectFolder', p)
        .then(setFolder)
        .catch(() => setFolder(null));
    }, 300);
    return () => clearTimeout(t);
  }, [cwd]);

  const pickFolder = async () => {
    const p = await bridge?.pickFolder(cwd || undefined);
    if (p) setCwd(p);
  };

  const canOpen = Boolean(agent && cwd.trim() && !busy && (!folder || (folder.exists && folder.isDir)));
  const submit = async () => {
    if (!agent || !canOpen) return;
    setBusy(true);
    setError('');
    try {
      await openCliWindow({
        agent,
        cwd: cwd.trim(),
        view: effView,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        permission,
      });
      rememberNewWindow(agent, cwd.trim(), effView);
      setTitle('');
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-inner narrow">
        <header className="page-header">
          <h1>新开 CLI 窗口</h1>
          <p className="muted" title="终端和会话窗口随时切换，用的是同一个会话；窗口和会话都会记下来，关掉程序再打开还能接着聊">
            直接用 Claude Code、Codex、Gemini 这些 CLI，终端和聊天两种用法随时切换。
          </p>
        </header>

        {!agent && (
          <div className="banner warn">
            <TriangleAlert size={16} />
            <div>
              还没有添加 agent。先添加一个（比如本机装好的 Claude Code），再来开窗口。
              <button className="btn sm banner-btn" onClick={() => openAddAgent('local')}>
                <Plus size={14} />
                添加 agent
              </button>
            </div>
          </div>
        )}

        <section className="card">
          <div className="card-title">
            <span className="step">1</span>Agent
          </div>
          {agent && <AgentSelect value={agent} choices={choices} onChange={setPicked} />}
          {agent && status && !status.installed && (
            <div className="hint warn-text">
              <TriangleAlert size={14} /> {agentName} 还没装好：先在「设置 → Agent 管理」里安装，或者在「设置」里填它的路径。
            </div>
          )}
          {agent && status?.installed && status.loggedIn === false && (
            <div className="hint warn-text">
              <TriangleAlert size={14} />
              {agentName} 还没登录。{termOk ? '在终端里打开时 CLI 会提示你登录；' : ''}用会话窗口要先登录。
              <button className="link" onClick={() => openAuthDialog(agent)}>
                登录与 API
              </button>
            </div>
          )}
          {agent && !termOk && (
            <div className="hint muted">
              <Info size={14} /> 这个 agent 只能用会话窗口（终端只支持 Claude Code、Codex CLI、Gemini CLI）。
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">2</span>工作目录
          </div>
          <div className="row">
            <input
              className="input grow mono"
              placeholder="项目所在的文件夹，例如 /home/me/my-project"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              spellCheck={false}
            />
            {bridge?.platform === 'desktop' && (
              <button className="btn" onClick={() => void pickFolder()}>
                <FolderOpen size={15} />
                选择…
              </button>
            )}
          </div>
          {folder && !folder.exists ? (
            <div className="hint danger">
              <CircleAlert size={14} /> 文件夹不存在
            </div>
          ) : folder && !folder.isDir ? (
            <div className="hint danger">
              <CircleAlert size={14} /> 这不是一个文件夹
            </div>
          ) : (
            <div className="hint muted">CLI 在这个文件夹里启动，会话也记在这个文件夹下面。</div>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">3</span>用哪种方式
          </div>
          <div className="cli-view-cards">
            <button
              className={`cli-view-card ${effView === 'terminal' ? 'active' : ''}`}
              disabled={!termOk}
              onClick={() => setView('terminal')}
              aria-pressed={effView === 'terminal'}
            >
              <span className="cli-view-card-head">
                <SquareTerminal size={18} />
                终端
              </span>
              <span className="muted small">CLI 自己的界面，和在系统终端里用一样：斜杠命令、确认提示、快捷键都能用。</span>
            </button>
            <button className={`cli-view-card ${effView === 'chat' ? 'active' : ''}`} onClick={() => setView('chat')} aria-pressed={effView === 'chat'}>
              <span className="cli-view-card-head">
                <MessageSquareText size={18} />
                会话窗口
              </span>
              <span className="muted small">像聊天一样一问一答，工具调用和思考过程整理成卡片。每条消息让 CLI 接着同一个会话处理。</span>
            </button>
          </div>
          <div className="field-row">
            <label className="field">
              <span className="field-label">模型（可选）</span>
              <input className="input" value={model} placeholder="留空用 agent 的默认设置" spellCheck={false} onChange={(e) => setModel(e.target.value)} />
            </label>
            <label className="field" title={PERMISSION_HELP[permission]}>
              <span className="field-label">会话窗口里的权限</span>
              <select className="input select" value={permission} onChange={(e) => setPermission(e.target.value as PermissionLevel)}>
                {(['read', 'edit', 'full'] as const).map((p) => (
                  <option key={p} value={p}>
                    {PERMISSION_LABELS[p]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="hint muted cli-hint">
            <Info size={14} />
            <span>会话窗口里：{PERMISSION_HELP[permission]}。终端里由 CLI 自己问你要不要执行。</span>
          </div>
          <label className="field">
            <span className="field-label">窗口标题（可选）</span>
            <input
              className="input"
              value={title}
              maxLength={80}
              placeholder="默认用 agent 和文件夹的名字，聊过之后换成会话的标题"
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
            />
          </label>
        </section>

        {error && (
          <div className="banner error">
            <CircleAlert size={16} />
            <div>{error}</div>
          </div>
        )}

        <div className="start-bar">
          <span className="muted small">关掉程序再打开，这个窗口和会话都还在</span>
          <button className="btn primary lg" disabled={!canOpen} onClick={() => void submit()}>
            {busy ? <Spinner size={16} /> : effView === 'terminal' ? <SquareTerminal size={16} /> : <MessageSquareText size={16} />}
            打开
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------- 窗口页 ----------------

export function CliWindowPage({ id }: { id: string }) {
  const w = useCli((s) => s.windows.find((x) => x.id === id));
  if (!w)
    return (
      <div className="page center muted">
        <Info size={16} /> 找不到这个窗口（可能已经被删除）。
      </div>
    );
  return <WindowView w={w} />;
}

function TitleEdit({ w }: { w: CliWindow }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(w.title);
  const cancelled = useRef(false);
  const save = async () => {
    setEditing(false);
    if (cancelled.current) return;
    const v = value.trim();
    if (v !== w.title) await patchCliWindow(w.id, { title: v });
  };
  if (editing)
    return (
      <input
        className="input cli-title-input"
        autoFocus
        value={value}
        maxLength={80}
        placeholder="留空恢复默认标题"
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            cancelled.current = true;
            e.currentTarget.blur();
          }
        }}
      />
    );
  return (
    <>
      <h1 title={w.title}>{w.title}</h1>
      <button
        className="icon-btn sm"
        title="改标题" aria-label="改标题"
        onClick={() => {
          cancelled.current = false;
          setValue(w.title);
          setEditing(true);
        }}
      >
        <Pencil size={13} />
      </button>
    </>
  );
}

function WindowView({ w }: { w: CliWindow }) {
  const termOk = canUseTerminal(w.agent);
  const termRunning = w.term === 'running';
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!termRunning) setStopping(false);
  }, [termRunning]);

  const setView = (view: CliView) => {
    if (view !== w.view) void patchCliWindow(w.id, { view });
  };
  const stop = async () => {
    setStopping(true);
    try {
      await call('cliStop', w.id);
    } catch (e) {
      setStopping(false);
      toast(cleanError(e), 'error');
    }
  };
  const remove = async () => {
    const keep = termOk && w.sessionId ? `${w.agentName} 自己存的会话不会删，之后还能在「历史会话」里找到。` : '';
    const extra = termRunning ? '\n\n终端里的 CLI 会被结束。' : w.busy ? '\n\n正在处理的消息会被停止。' : '';
    if (!(await askConfirm({ title: `删除窗口「${w.title}」？`, body: `AgentCollab 记下的屏幕和聊天记录会删掉，不能恢复。${keep}${extra.trim()}`, confirmText: '删除', danger: true }))) return;
    await removeCliWindow(w.id);
  };
  const copySession = () => {
    if (!w.sessionId) return;
    void navigator.clipboard
      ?.writeText(w.sessionId)
      .then(() => toast('已复制会话编号', 'success'))
      .catch(() => undefined);
  };

  return (
    <div className="run-page cli-page">
      <header className="run-header">
        <div className="run-title-row">
          <AgentAvatar agent={w.agent} size={24} name={w.agentName} />
          <TitleEdit key={w.id} w={w} />
          {termRunning ? (
            <span className="status-badge running">
              <span className="cli-live-dot" />
              终端运行中
            </span>
          ) : w.busy ? (
            <span className="status-badge running">
              <Spinner size={12} />
              正在回复
            </span>
          ) : null}
          <div className="run-actions">
            <div className="seg" role="tablist" aria-label="窗口的方式">
              <button
                role="tab"
                aria-selected={w.view === 'terminal'}
                className={`seg-btn ${w.view === 'terminal' && termOk ? 'active' : ''}`}
                disabled={!termOk}
                title={termOk ? 'CLI 自己的界面' : `${w.agentName} 不能在终端里打开`}
                onClick={() => setView('terminal')}
              >
                <SquareTerminal size={14} />
                终端
              </button>
              <button
                role="tab"
                aria-selected={w.view === 'chat' || !termOk}
                className={`seg-btn ${w.view === 'chat' || !termOk ? 'active' : ''}`}
                title="像聊天一样一问一答（和终端是同一个会话）"
                onClick={() => setView('chat')}
              >
                <MessageSquareText size={14} />
                会话窗口
              </button>
            </div>
            {termRunning && (
              <button className="btn danger-outline" onClick={() => void stop()} disabled={stopping} title="结束终端里的 CLI（会话还在，之后可以接着聊）">
                {stopping ? <Spinner size={14} /> : <Power size={14} />}
                结束终端
              </button>
            )}
            <button className="icon-btn" title="删除窗口" aria-label="删除窗口" onClick={() => void remove()}>
              <Trash2 size={15} />
            </button>
          </div>
        </div>
        <div className="run-meta">
          <span>{w.agentName}</span>
          {w.sessionId ? (
            <button className="link mono" title={`会话编号 ${w.sessionId}${w.sessionFrom ? `（${FROM[w.sessionFrom]}）` : ''}，点一下复制`} onClick={copySession}>
              会话 {w.sessionId.slice(0, 8)}
            </button>
          ) : (
            <span>{w.agent === 'codex' && w.term !== 'none' ? '还不知道会话编号' : '还没有会话'}</span>
          )}
          {w.model && <span>模型 {w.model}</span>}
          <AccountTag w={w} />
          <button className="link mono" title="在文件管理器中打开" onClick={() => void bridge?.openPath(w.cwd)}>
            <FolderOpen size={13} /> {w.cwd}
          </button>
        </div>
      </header>
      <div className="run-body cli-body">
        {w.view === 'terminal' && termOk ? <CliTerminalView key={w.id} w={w} /> : <CliChatView key={w.id} w={w} />}
      </div>
    </div>
  );
}

/**
 * 这个 agent 登录了几个账号时，窗口用的是哪个：点一下打开「登录与 API」换账号。
 * 终端开着的时候换了账号，终端里的还是原来的账号（重开终端才用新的，会话会跟过去）。
 */
function AccountTag({ w }: { w: CliWindow }) {
  const info = useStore((s) => s.accounts[w.agent]);
  const native = isNativeAgent(w.agent);
  useEffect(() => {
    if (native && !useStore.getState().accounts[w.agent]) void loadAccounts(w.agent);
  }, [w.agent, native]);
  const active = info?.accounts.find((a) => a.active);
  if (!native || !active || (info?.accounts.length ?? 0) < 2) return null;
  const stale = w.term === 'running' && w.account && w.account !== active.name;
  return (
    <button className="link" title="换账号：打开「登录与 API」" onClick={() => openAuthDialog(w.agent)} data-window-account={active.name}>
      <UserRound size={13} /> 账号 {stale ? `${w.account}（已换成「${active.name}」，重开终端后用它）` : active.name}
      {active.limited && !stale ? '（额度用完了）' : ''}
    </button>
  );
}

// ---------------- 历史会话 ----------------

export function CliHistoryPage({ item: routeItem }: { item: CliHistoryItem }) {
  const key = previewKey(routeItem.agent, routeItem.sessionId);
  // 列表重新读过的话用新的（比如已经开了窗口）
  const fresh = useCli((s) => s.history?.items.find((x) => x.agent === routeItem.agent && x.sessionId === routeItem.sessionId));
  const windowId = useCli((s) => s.windows.find((w) => w.agent === routeItem.agent && w.sessionId === routeItem.sessionId)?.id);
  const item = fresh ?? routeItem;
  const p = useCli((s) => s.previews[key]);
  const [cwd, setCwd] = useState(item.cwd ?? '');
  const [opening, setOpening] = useState<CliView | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const name = isNativeAgent(item.agent) ? BUILTIN_AGENTS[item.agent].name : item.agent;
  const t = p?.transcript;

  useEffect(() => {
    void loadPreview(routeItem.agent, routeItem.sessionId);
  }, [routeItem.agent, routeItem.sessionId]);

  // 读出来后先看最近的
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && t) el.scrollTop = el.scrollHeight;
  }, [t]);

  const folder = (item.cwd ?? cwd).trim();
  const open = async (view: CliView) => {
    if (!folder) {
      toast('先填一下接着聊时用的文件夹', 'warn');
      return;
    }
    setOpening(view);
    try {
      await openCliWindow({ agent: item.agent, cwd: folder, view, sessionId: item.sessionId });
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setOpening(null);
    }
  };
  const pickFolder = async () => {
    const d = await bridge?.pickFolder(cwd || undefined);
    if (d) setCwd(d);
  };

  return (
    <div className="run-page cli-page">
      <header className="run-header">
        <div className="run-title-row">
          <AgentAvatar agent={item.agent} size={24} />
          <h1 title={item.title}>{item.title}</h1>
          <div className="run-actions">
            {windowId ? (
              <button className="btn primary" onClick={() => navigateCli({ page: 'window', id: windowId })}>
                <ExternalLink size={15} />
                打开窗口
              </button>
            ) : (
              <>
                <button className="btn primary" disabled={opening !== null || !folder} onClick={() => void open('terminal')}>
                  {opening === 'terminal' ? <Spinner size={15} /> : <SquareTerminal size={15} />}
                  在终端里接着聊
                </button>
                <button className="btn" disabled={opening !== null || !folder} onClick={() => void open('chat')}>
                  {opening === 'chat' ? <Spinner size={15} /> : <MessageSquareText size={15} />}
                  在会话窗口里接着聊
                </button>
              </>
            )}
          </div>
        </div>
        <div className="run-meta">
          <span>{name}</span>
          {item.entry && <span>{ENTRY[item.entry]}开的</span>}
          {!item.interactive && item.entry !== 'sdk' && <span>程序调用</span>}
          <span title={new Date(item.updatedAt).toLocaleString()}>{relTime(item.updatedAt)}更新</span>
          <span>{fmtSize(item.size)}</span>
          {item.model && <span>模型 {item.model}</span>}
          {item.cwd && (
            <button className="link mono" title="在文件管理器中打开" onClick={() => void bridge?.openPath(item.cwd!)}>
              <FolderOpen size={13} /> {item.cwd}
            </button>
          )}
          <span className="mono" title={`${item.sessionId}\n${item.file}`}>
            会话 {item.sessionId.slice(0, 8)}
          </span>
        </div>
        {!item.cwd && !windowId && (
          <div className="row cli-hist-cwd">
            <input
              className="input grow mono"
              placeholder="读不出这个会话的工作目录：填一下接着聊时用的文件夹"
              value={cwd}
              spellCheck={false}
              onChange={(e) => setCwd(e.target.value)}
            />
            {bridge?.platform === 'desktop' && (
              <button className="btn" onClick={() => void pickFolder()}>
                <FolderOpen size={15} />
                选择…
              </button>
            )}
          </div>
        )}
      </header>
      <div className="run-body">
        <div className="timeline-wrap">
          <div className="timeline" ref={scrollRef}>
            {p?.loading && !t && (
              <div className="muted cli-loading">
                <Spinner size={14} /> 正在读取会话…
              </div>
            )}
            {p?.error && (
              <div className="note-row error">
                <CircleAlert size={14} />
                <span>读取失败：{p.error}</span>
              </div>
            )}
            {t?.note && (
              <div className="note-row info">
                <Info size={14} />
                <span>{t.note}</span>
              </div>
            )}
            {t?.truncated && <div className="cli-source muted small">会话太长，只显示了最近的部分</div>}
            {t && t.messages.length === 0 && !t.note && <div className="muted">这个会话里没有消息。</div>}
            {t && <CliMessages messages={t.messages} agent={item.agent} name={name} />}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 「CLI」栏在切换栏上的数字：正在用的窗口个数 */
export function useCliActiveCount(): number {
  return useCli((s) => s.windows.reduce((n, w) => n + (isActiveWindow(w) ? 1 : 0), 0));
}
