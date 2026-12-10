import { CircleAlert, CircleCheck, CircleHelp, CircleX, Download, ExternalLink, Hourglass, KeyRound, Pencil, Plus, RefreshCw, Shield, Trash2, UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatClock } from '../../../shared/accounts';
import { BUILTIN_AGENTS, customAgentMeta, isNativeAgent, type AgentMeta } from '../../../shared/agents';
import type { AgentId, AgentSettings, AgentStatus, CustomAgentDef, NativeAgentId } from '../../../shared/types';
import type { CageNodeStatus } from '../../../shared/workbench';
import { bridge, cleanError } from '../api';
import {
  addCageClaudeAgent,
  addNativeAgents,
  installNativeAgent,
  loadAccounts,
  openAddAgent,
  openAuthDialog,
  refreshAgents,
  removeAgent,
  saveSettings,
  scanNatives,
  switchAgentAccount,
  toast,
  useStore,
} from '../store';
import { wbGetCageStatus } from '../workbenchApi';
import { EditAgentDialog, InstallLog } from './AgentDialog';
import { AgentAvatar, CopyButton, Spinner, useCustomAgents } from './ui';

function isCageCustomAgent(def?: CustomAgentDef): boolean {
  return Boolean(
    def &&
      def.kind === 'acp' &&
      [def.id, def.name, def.command, ...def.args].some((s) => /(?:^|[^a-z0-9])cage(?:$|[^a-z0-9])/i.test(s)),
  );
}

export function AgentsPage() {
  const agents = useStore((s) => s.agents);
  const loading = useStore((s) => s.agentsLoading);
  const settings = useStore((s) => s.settings);
  const custom = useCustomAgents();
  const [editing, setEditing] = useState<CustomAgentDef>();
  const [cage, setCage] = useState<CageNodeStatus>();
  const [addingCage, setAddingCage] = useState(false);
  const [probingCage, setProbingCage] = useState(false);
  const lastAuthSigRef = useRef<string>('');
  const natives = settings?.nativeAgents ?? [];
  const status = (id: AgentId) => agents?.find((a) => a.id === id);
  const empty = natives.length === 0 && custom.length === 0;
  const hasCage = Boolean(cage?.addedAgentId || custom.some(isCageCustomAgent));
  // 各家登录的几个账号（卡片上一键换）
  const nativeKey = natives.join(',');
  useEffect(() => {
    for (const id of nativeKey ? nativeKey.split(',') : []) void loadAccounts(id);
  }, [nativeKey]);

  const pollCage = async (live: boolean, force = false) => {
    if (force) setProbingCage(true);
    try {
      const next = await wbGetCageStatus(undefined, live, force);
      setCage(next);
      const sig = `${String(next.loggedIn)}|${next.accountId ?? ''}|${next.accountEmail ?? ''}|${next.subscriptionType ?? ''}`;
      if (lastAuthSigRef.current && lastAuthSigRef.current !== sig && typeof next.loggedIn === 'boolean') {
        lastAuthSigRef.current = sig;
        if (hasCage) void refreshAgents(true);
        if (next.loggedIn) {
          toast(`检测到 Cage 账号已登录：${next.accountName || next.accountId || '默认主号'}${next.accountEmail ? ` (${next.accountEmail})` : ''}`, 'success');
        } else {
          toast('检测到 Cage Claude 账号已退出登录', 'info');
        }
      } else if (!lastAuthSigRef.current && typeof next.loggedIn === 'boolean') {
        lastAuthSigRef.current = sig;
      }
    } catch {
      /* ignore transient poll failures */
    } finally {
      if (force) setProbingCage(false);
    }
  };

  useEffect(() => {
    void pollCage(false, false).then(() => pollCage(true, false));
    const fastTimer = setInterval(() => {
      if (!document.hidden) void pollCage(false, false);
    }, 8000);
    const liveTimer = setInterval(() => {
      if (!document.hidden) void pollCage(true, false);
    }, 60000);
    const onFocus = () => {
      if (!document.hidden) void pollCage(true, false);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      clearInterval(fastTimer);
      clearInterval(liveTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [custom.length]);

  const handleQuickAddCage = async () => {
    setAddingCage(true);
    try {
      const def = await addCageClaudeAgent(cage?.acpScriptPath, cage?.acpCommand);
      toast(`已一键添加 ${def.name}`, 'success', { detail: '正在检测 Cage ACP 握手连接…' });
      void pollCage(true, false);
    } catch (e) {
      toast(`添加 Cage-Claude 失败：${cleanError(e)}`, 'error');
    } finally {
      setAddingCage(false);
    }
  };

  const handleRefreshCageAuth = async () => {
    await pollCage(true, true);
    if (hasCage) void refreshAgents(true);
  };

  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-header with-action">
          <div>
            <h1>Agent 管理</h1>
            <p className="muted" title="Claude Code、Codex CLI、Gemini CLI 有原生适配；其他支持 ACP 协议的工具（Qwen Code、Kimi、OpenCode、GitHub Copilot 等）可以从目录一键添加；普通命令行工具也能手动接入">
              员工和协同运行用到的 agent 都在这里添加，用的是你自己的账号。
            </p>
          </div>
          <div className="row">
            {!hasCage && cage?.acpScriptPath && (
              <button
                className="btn"
                onClick={() => void handleQuickAddCage()}
                disabled={addingCage}
                title={`自动接入 ${cage.acpScriptPath}`}
              >
                {addingCage ? <Spinner size={14} /> : <Shield size={14} />}
                一键添加 Cage-Claude
              </button>
            )}
            <button className="btn primary" onClick={() => openAddAgent('local')}>
              <Plus size={14} />
              添加 agent
            </button>
            <button className="btn" onClick={() => void refreshAgents(true)} disabled={loading || empty}>
              {loading ? <Spinner size={14} /> : <RefreshCw size={14} />}
              重新检测
            </button>
          </div>
        </header>

        {empty ? (
          <GetStarted cage={cage} addingCage={addingCage} onAddCage={handleQuickAddCage} />
        ) : (
          <div className="agent-cards">
            {natives.map((id) => (
              <AgentCard key={id} id={id} meta={BUILTIN_AGENTS[id]} status={status(id)} settings={settings?.agents[id] ?? {}} />
            ))}
            {custom.map((d) => (
              <AgentCard
                key={d.id}
                id={d.id}
                meta={customAgentMeta(d)}
                def={d}
                status={status(d.id)}
                settings={settings?.agents[d.id] ?? {}}
                cage={isCageCustomAgent(d) ? cage : undefined}
                probingCage={isCageCustomAgent(d) ? probingCage : false}
                onRefreshCage={isCageCustomAgent(d) ? handleRefreshCageAuth : undefined}
                onEdit={() => setEditing(d)}
              />
            ))}
          </div>
        )}

        {settings?.showMockAgent && (
          <>
            <div className="section-head">
              <h2>演示 Agent</h2>
              <span className="muted small">在「设置」里打开的，不调用任何模型</span>
            </div>
            <div className="agent-cards">
              <AgentCard id="mock" meta={BUILTIN_AGENTS.mock} status={status('mock')} settings={{}} />
            </div>
          </>
        )}

        <details className="help-more">
          <summary>怎么添加和登录 agent</summary>
          <ol className="steps">
            <li>
              点右上角「添加 agent」。「本机」一页列出这台电脑上已经装好的 agent，点「添加」即可；Claude Code、Codex CLI、Gemini CLI 没装的话可以一键安装（运行
              npm install -g，需要 Node.js）。
            </li>
            <li>其他 agent 在「ACP 目录」里一键添加，或者在「手动添加」里填启动命令。</li>
            <li>
              点卡片上的「登录与 API」登录：Claude Code、Codex CLI 运行它们自己的登录命令，Gemini CLI 和 ACP agent 由 AgentCollab 请它们发起登录。登录页在浏览器里打开，账号密码只在各家自己的页面上输入；要粘贴授权码时，粘贴到对话框里。
            </li>
            <li>
              也可以在同一个对话框里填 API Key、第三方接口地址：加密保存在本机，只在运行这个 agent 时传给它。登录或保存后会自动重新检测。
            </li>
          </ol>
          <p className="muted small">
            删除 agent 只是把它从列表里拿掉，不会卸载它的命令行。装在非标准位置的，可以在卡片的「高级设置」里填写可执行文件的完整路径。启动 AgentCollab 之前设好的环境变量（如
            ANTHROPIC_API_KEY）同样有效。
          </p>
        </details>
      </div>
      {editing && <EditAgentDialog def={editing} onClose={() => setEditing(undefined)} />}
    </div>
  );
}

/** 一个 agent 都还没添加时：检测本机装了哪几家，一键全部添加 */
function GetStarted({
  cage,
  addingCage,
  onAddCage,
}: {
  cage?: CageNodeStatus;
  addingCage?: boolean;
  onAddCage?: () => Promise<void>;
}) {
  const natives = useStore((s) => s.natives);
  const loading = useStore((s) => s.nativesLoading);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void scanNatives(false);
  }, []);
  const found = (natives ?? []).filter((n) => n.status.installed && !n.added);

  const addAll = async () => {
    setBusy(true);
    try {
      await addNativeAgents(found.map((n) => n.id));
      toast(`已添加 ${found.map((n) => BUILTIN_AGENTS[n.id].name).join('、')}`, 'success');
    } catch (e) {
      toast(`添加失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card get-started">
      <div className="card-title">还没有添加 agent</div>
      {!natives && loading ? (
        <div className="muted center-row">
          <Spinner /> 正在检测本机装了哪些 agent…
        </div>
      ) : found.length ? (
        <>
          <div>在这台电脑上找到了：</div>
          <div className="found-list">
            {found.map((n) => (
              <span className="found-item" key={n.id}>
                <AgentAvatar agent={n.id} size={24} />
                <span>{BUILTIN_AGENTS[n.id].name}</span>
                {n.status.version && <span className="muted small">{n.status.version}</span>}
                {n.status.loggedIn === false && <span className="warn-text small">未登录</span>}
              </span>
            ))}
          </div>
          <div className="row">
            <button className="btn primary" disabled={busy} onClick={() => void addAll()}>
              {busy ? <Spinner size={14} /> : <Plus size={14} />}
              全部添加
            </button>
            {cage?.acpScriptPath && !cage.addedAgentId && onAddCage && (
              <button className="btn" disabled={addingCage} onClick={() => void onAddCage()}>
                {addingCage ? <Spinner size={14} /> : <Shield size={14} />}
                一键添加 Cage-Claude
              </button>
            )}
            <button className="btn" onClick={() => openAddAgent('local')}>
              挑着添加，或者添加别的…
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="muted">这台电脑上没有找到 Claude Code、Codex CLI、Gemini CLI。可以一键安装它们，也可以一键接入 Claude Cage 或从 ACP 目录添加别的 agent。</div>
          <div className="row">
            {cage?.acpScriptPath && !cage.addedAgentId && onAddCage && (
              <button className="btn primary" disabled={addingCage} onClick={() => void onAddCage()}>
                {addingCage ? <Spinner size={14} /> : <Shield size={14} />}
                一键添加 Cage-Claude
              </button>
            )}
            <button className={cage?.acpScriptPath && !cage.addedAgentId ? 'btn' : 'btn primary'} onClick={() => openAddAgent('local')}>
              <Plus size={14} />
              添加 agent
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function LoginState({ s, kind }: { s?: AgentStatus; kind?: 'acp' | 'cli' }) {
  if (!s)
    return (
      <span className="state unknown">
        <Spinner size={13} /> 检测中
      </span>
    );
  if (!s.installed)
    return (
      <span className="state off">
        <CircleX size={14} /> {s.broken ? '启动失败' : kind ? '找不到命令' : '未安装'}
      </span>
    );
  if (s.loggedIn === true)
    return (
      <span className="state on">
        <CircleCheck size={14} /> 已就绪
      </span>
    );
  if (s.loggedIn === false)
    return (
      <span className="state warn">
        <CircleAlert size={14} /> 未登录
      </span>
    );
  return (
    <span className="state unknown">
      <CircleHelp size={14} /> {kind === 'cli' ? '已找到命令' : kind === 'acp' ? '已启动，登录状态未知' : '已安装，登录状态未知'}
    </span>
  );
}

function AgentCard({
  id,
  meta,
  def,
  status,
  settings,
  cage,
  probingCage,
  onRefreshCage,
  onEdit,
}: {
  id: AgentId;
  meta: AgentMeta;
  def?: CustomAgentDef;
  status?: AgentStatus;
  settings: AgentSettings;
  cage?: CageNodeStatus;
  probingCage?: boolean;
  onRefreshCage?: () => Promise<void>;
  onEdit?: () => void;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [form, setForm] = useState<AgentSettings>(settings);
  const install = useStore((s) => s.installs[id]);
  const loggingIn = useStore((s) => Boolean(s.logins[id]?.running));
  useEffect(() => setForm(settings), [settings]);
  const dirty = (form.path ?? '') !== (settings.path ?? '') || (form.model ?? '') !== (settings.model ?? '') || (form.extraArgs ?? '') !== (settings.extraArgs ?? '');
  const native = isNativeAgent(id);
  const removable = native || Boolean(def);
  const effectiveStatus: AgentStatus | undefined =
    cage && typeof cage.loggedIn === 'boolean'
      ? {
          id,
          installed: status?.installed ?? true,
          ...status,
          loggedIn: cage.loggedIn,
          detail: status?.detail || cage.detail,
        }
      : status;

  return (
    <div className="agent-card" data-agent={id}>
      <div className="agent-card-head">
        <AgentAvatar agent={id} size={40} />
        <div className="agent-card-title">
          <div className="agent-name">{meta.name}</div>
          <div className="muted small">{native ? `${meta.vendor} · 原生适配` : meta.vendor}</div>
        </div>
        <LoginState s={effectiveStatus} kind={def?.kind} />
      </div>
      {cage && typeof cage.loggedIn === 'boolean' && (
        <div
          className={`banner ${cage.loggedIn ? 'info' : 'warn'}`}
          data-cage-auth-banner="true"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px' }}
        >
          <div className="small" style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>
              {cage.loggedIn
                ? `已同步云端 Cage 账号：${cage.accountName || cage.accountId || '默认主号'}${cage.subscriptionType ? ` · ${cage.subscriptionType.toUpperCase()}` : ''}`
                : `云端 Cage Claude CLI 尚未登录（当前：${cage.accountName || cage.accountId || '默认主号'}）`}
            </div>
            <div className="muted" style={{ marginTop: 2 }}>
              {cage.accountEmail ? `${cage.accountEmail} · ` : ''}
              {cage.sharedHistory ? '上下文全局共享 · ' : ''}
              自动监测中{cage.authCheckedAt ? `（${formatClock(cage.authCheckedAt)} 核验）` : ''}
            </div>
          </div>
          {onRefreshCage && (
            <button
              className="btn sm"
              disabled={probingCage}
              onClick={() => void onRefreshCage()}
              title="立即通过 SSH 实测东京 VPS 上的最新 Claude 登录状态"
            >
              {probingCage ? <Spinner size={12} /> : <RefreshCw size={12} />}
              刷新状态
            </button>
          )}
        </div>
      )}
      {def?.description && (
        <div className="small clamp-2" title={def.description}>
          {def.description}
        </div>
      )}
      {(status?.installed || def) && (
        <div className="agent-info">
          {status?.version && (
            <div>
              <span className="muted">版本</span> {status.version}
              {status.title && status.title !== meta.name && <span className="muted"> · 自称 {status.title}</span>}
            </div>
          )}
          {def && (
            <div className="mono small ellipsis" title={meta.command}>
              $ {meta.command}
            </div>
          )}
          {!def && status?.path && (
            <div className="mono small ellipsis" title={status.path}>
              {status.path}
            </div>
          )}
        </div>
      )}
      {status?.detail && <div className="agent-detail muted small">{status.detail}</div>}

      {native && status && !status.installed && (
        <div className="cmds">
          <div className="cmd">
            <span className="cmd-label">安装</span>
            <code>{meta.install}</code>
            <CopyButton text={meta.install} label="" />
            <button className="btn sm primary" disabled={install?.running} onClick={() => void installNativeAgent(id as NativeAgentId).catch(() => undefined)}>
              {install?.running ? <Spinner size={13} /> : <Download size={13} />}
              {install?.running ? '安装中…' : '一键安装'}
            </button>
          </div>
        </div>
      )}
      {native && install && (install.running || install.error || (status && !status.installed)) && <InstallLog state={install} />}
      {id === 'mock' && <p className="muted small">内置的演示 agent，不调用任何模型，用于离线体验协作流程和自动化测试。</p>}

      {native && <AccountSwitch id={id} />}
      {id !== 'mock' && (
        <div className="agent-auth">
          <button className={`btn sm ${status?.installed && status.loggedIn === false ? 'primary' : ''}`} onClick={() => openAuthDialog(id)}>
            <KeyRound size={13} />
            登录与 API
          </button>
          {status?.apiConfigured && <span className="chip on">已配置 API Key</span>}
          {loggingIn && (
            <span className="muted small agent-auth-busy">
              <Spinner size={12} /> 正在登录…
            </span>
          )}
        </div>
      )}
      {def?.login && (
        <div className="small">
          <span className="muted">登录：</span>
          {def.login}
        </div>
      )}

      {id !== 'mock' && (
        <div className="agent-card-foot">
          <button className="link small" onClick={() => setAdvanced(!advanced)}>
            {advanced ? '收起高级设置' : '高级设置'}
          </button>
          {onEdit && (
            <button className="link small" onClick={onEdit}>
              <Pencil size={12} /> 修改
            </button>
          )}
          {meta.docs && (
            <button className="link small" onClick={() => void bridge?.openExternal(meta.docs)}>
              {def ? '主页' : '官方文档'} <ExternalLink size={12} />
            </button>
          )}
          {removable &&
            (confirmDelete ? (
              <span className="confirm-inline push-right">
                <span className="small">{def?.registry?.installDir ? '删除它和下载的文件？' : native ? '从列表移除？（不会卸载）' : '删除？'}</span>
                <button className="link small danger" onClick={() => void removeAgent(id)}>
                  {native ? '移除' : '删除'}
                </button>
                <button className="link small" onClick={() => setConfirmDelete(false)}>
                  取消
                </button>
              </span>
            ) : (
              <button className="link small danger push-right" onClick={() => setConfirmDelete(true)}>
                <Trash2 size={12} /> {native ? '移除' : '删除'}
              </button>
            ))}
        </div>
      )}
      {advanced && (
        <div className="agent-adv">
          {!def && (
            <label>
              可执行文件路径
              <input className="input mono" placeholder={`留空则从 PATH 查找 ${meta.command}`} value={form.path ?? ''} onChange={(e) => setForm({ ...form, path: e.target.value })} />
            </label>
          )}
          <label>
            默认模型
            <input className="input mono" placeholder={meta.modelHint} value={form.model ?? ''} onChange={(e) => setForm({ ...form, model: e.target.value })} />
          </label>
          <label>
            额外参数
            <input className="input mono" placeholder="附加到每次调用的命令行参数" value={form.extraArgs ?? ''} onChange={(e) => setForm({ ...form, extraArgs: e.target.value })} />
          </label>
          <div className="row end">
            <button
              className="btn primary sm"
              disabled={!dirty}
              onClick={() =>
                void saveSettings({ agents: { [id]: { path: form.path?.trim() || undefined, model: form.model?.trim() || undefined, extraArgs: form.extraArgs?.trim() || undefined } } })
              }
            >
              保存
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 卡片上的账号：登录了几个账号时一键换；现在用的额度用完了标出来 */
function AccountSwitch({ id }: { id: AgentId }) {
  const info = useStore((s) => s.accounts[id]);
  const list = info?.accounts ?? [];
  if (list.length < 2) return null;
  const active = list.find((a) => a.active);
  return (
    <div className="agent-account" data-accounts={list.length}>
      <UserRound size={13} className="muted" />
      <span className="muted small">账号</span>
      <select className="input sm" value={info?.active} title="换账号：之后的调用都用它" onChange={(e) => void switchAgentAccount(id, e.target.value)}>
        {list.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.limited ? '（额度用完了）' : a.loggedIn === false ? '（没登录）' : ''}
          </option>
        ))}
      </select>
      {active?.limited && (
        <span className="chip warn" title={active.limit?.text}>
          <Hourglass size={11} />
          额度用完了{active.limit?.resetsAt ? ` · 预计 ${formatClock(active.limit.resetsAt)} 恢复` : ''}
        </span>
      )}
    </div>
  );
}
