import { CageObservations } from './CageObservations';
// 「添加 agent」对话框：本机（原生适配的三家 + 本机已经装好的 ACP agent，没装的可以一键安装）、ACP 目录、手动填写。
// 修改已添加的 ACP / 命令行 agent 也用这里的表单。
import { CircleAlert, Download, ExternalLink, RefreshCw, Search, Shield } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { agentColor, agentInitials, BUILTIN_AGENTS } from '../../../shared/agents';
import { formatEnvLines, joinArgs, parseEnvLines, splitArgs } from '../../../shared/args';
import { NATIVE_AGENT_IDS, type AcpRegistryAgent, type AgentLocation, type CustomAgentDef, type CustomAgentInput, type NativeAgentId, type PermissionLevel } from '../../../shared/types';
import type { CageNodeStatus } from '../../../shared/workbench';
import { bridge, cleanError } from '../api';
import {
  addAgent,
  addCageClaudeAgent,
  addNativeAgents,
  closeAddAgent,
  installNativeAgent,
  loadRegistry,
  openAuthDialog,
  scanNatives,
  toast,
  updateAgent,
  useNativeLauncher,
  useStore,
  type AddAgentTab,
  type InstallState,
} from '../store';
import { wbGetCageStatus, wbOpenCageView } from '../workbenchApi';
import { AgentAvatar, Avatar, Modal, Spinner } from './ui';

const TABS: { key: AddAgentTab; label: string }[] = [
  { key: 'local', label: '本机' },
  ...(bridge?.scanLaunchers ? [{ key: 'scan' as const, label: '扫描本机' }] : []),
  { key: 'registry', label: 'ACP 目录' },
  { key: 'manual', label: '手动添加' },
];

/** 全局的「添加 agent」对话框（openAddAgent 打开） */
export function AddAgentDialog() {
  const initial = useStore((s) => s.addDialog);
  const [tab, setTab] = useState<AddAgentTab>(initial ?? 'local');
  const [launcher, setLauncher] = useState<AgentLocation>();
  const [busy, setBusy] = useState(false);
  // 一键安装可能要几分钟：装的时候也可以关掉对话框，进度在卡片上接着显示
  const installing = useStore((s) => Object.values(s.installs).some((i) => i.running));
  return (
    <Modal title="添加 agent" onClose={closeAddAgent} busy={busy && !installing} wide>
      <div className="seg dialog-tabs">
        {TABS.map((t) => (
          <button key={t.key} className={`seg-btn ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)} disabled={busy && !installing}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'local' && <LocalTab setBusy={setBusy} onBrowse={() => setTab('registry')} />}
      {tab === 'registry' && <RegistryList setBusy={setBusy} />}
      {tab === 'scan' && <LauncherScan setBusy={setBusy} onManual={(item) => { setLauncher(item); setTab('manual'); }} />}
      {tab === 'manual' && <AgentForm launcher={launcher} onDone={closeAddAgent} setBusy={setBusy} />}
    </Modal>
  );
}

function LauncherScan({ onManual, setBusy }: { onManual: (item: AgentLocation) => void; setBusy: (busy: boolean) => void }) {
  const [items, setItems] = useState<AgentLocation[]>([]);
  const [command, setCommand] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState('');
  const [error, setError] = useState('');
  const settings = useStore((s) => s.settings);
  const agents = useStore((s) => s.agents);

  async function scan(pick: boolean) {
    setLoading(true);
    setError('');
    try {
      const result = await bridge?.scanLaunchers?.(pick, command.trim());
      if (result) setItems(result);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void scan(false); }, []);

  async function apply(id: NativeAgentId, path: string) {
    setBusy(true);
    setSaving(path);
    try {
      await useNativeLauncher(id, path);
      closeAddAgent();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setSaving('');
      setBusy(false);
    }
  }

  return (
    <>
      <p className="muted small">扫描 PATH、常用安装目录和 Codex 桌面版。选择可信的程序后，原生 Agent 会保存路径并运行检测。</p>
      <div className="row">
        <input className="input" aria-label="额外命令名" placeholder="额外命令名，如 myagent" value={command} maxLength={64} onChange={(e) => setCommand(e.target.value)} />
        <button className="btn" disabled={loading || !!saving} onClick={() => void scan(false)}>重新扫描</button>
        <button className="btn" disabled={loading || !!saving} onClick={() => void scan(true)}>选择安装目录</button>
      </div>
      {error && <div className="banner error">{error}</div>}
      {loading ? <Spinner /> : !items.length ? <p className="muted">没有找到启动程序，请选择安装目录。</p> : (
        <div className="registry-list">
          {items.map((item) => {
            const id = NATIVE_AGENT_IDS.find((key) => key === item.command);
            const active = agents?.find((a) => a.id === id && a.path?.toLowerCase() === item.path.toLowerCase());
            const added = id && settings?.nativeAgents.includes(id);
            return (
              <div className="registry-item" key={item.path}>
                <AgentAvatar agent={item.command} size={34} />
                <div className="registry-main">
                  <div className="registry-name">
                    {id ? BUILTIN_AGENTS[id].name : item.command}
                    <span className="muted small">{item.source}</span>
                    {active?.version && <span className="chip on">{active.version}</span>}
                  </div>
                  <code className="registry-hint">{item.path}</code>
                  {item.issue && <div className="warn-text small">{item.issue}</div>}
                </div>
                <button className="btn sm" disabled={!!saving || !!item.issue} onClick={() => id ? void apply(id, item.path) : onManual(item)}>
                  {saving === item.path ? '检测中…' : !id ? '填入命令' : !added ? '添加并检测' : active ? '使用此路径' : '切换并检测'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

export function EditAgentDialog({ def, onClose }: { def: CustomAgentDef; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`修改 ${def.name}`} onClose={onClose} busy={busy} wide>
      <AgentForm def={def} onDone={onClose} setBusy={setBusy} />
    </Modal>
  );
}

/** 一键安装的输出：最后几行，出错时显示原因 */
export function InstallLog({ state }: { state: InstallState }) {
  const tail = state.lines.slice(-6).join('\n');
  return (
    <div className="install-log">
      {state.running && (
        <div className="small muted center-row">
          <Spinner size={12} /> 正在安装…
        </div>
      )}
      {tail && <pre className="mono small">{tail}</pre>}
      {state.error && <div className="danger small pre">{state.error}</div>}
    </div>
  );
}

// ---------------- 本机 ----------------

function LocalTab({ setBusy, onBrowse }: { setBusy: (b: boolean) => void; onBrowse: () => void }) {
  const natives = useStore((s) => s.natives);
  const nativesLoading = useStore((s) => s.nativesLoading);
  const registry = useStore((s) => s.registry);
  const registryLoading = useStore((s) => s.registryLoading);
  const installs = useStore((s) => s.installs);
  const customAgents = useStore((s) => s.settings?.customAgents ?? []);
  const [cage, setCage] = useState<CageNodeStatus>();
  const [adding, setAdding] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    void scanNatives(false);
    void loadRegistry(false);
    void wbGetCageStatus().then(setCage).catch(() => undefined);
  }, []);

  const cageAdded = Boolean(
    cage?.addedAgentId ||
      customAgents.some((a) => a.kind === 'acp' && [a.id, a.name, a.command, ...a.args].some((s) => /(?:^|[^a-z0-9])cage(?:$|[^a-z0-9])/i.test(s))),
  );
  const addCage = () =>
    run('cage-claude', async () => {
      const def = await addCageClaudeAgent(cage?.acpScriptPath, cage?.acpCommand);
      toast(`已一键添加 ${def.name}`, 'success', { detail: '仅核对本地路径，不启动服务。' });
      void wbGetCageStatus().then(setCage).catch(() => undefined);
    });
  const openCageAccounts = async () => {
    try {
      const res = await wbOpenCageView('accounts');
      if (!res.ok) toast(res.error || '未能打开 Claude Cage', 'warn');
    } catch (e) {
      toast(`打开 Claude Cage 失败：${cleanError(e)}`, 'error');
    }
  };

  const addable = (natives ?? []).filter((n) => n.status.installed && !n.added).map((n) => n.id);
  const localAcp = (registry?.agents ?? []).filter((a) => a.local && !a.builtin);

  const run = async (key: string, fn: () => Promise<void>) => {
    setAdding(key);
    setBusy(true);
    setErrors(({ [key]: _drop, ...rest }) => rest);
    try {
      await fn();
    } catch (e) {
      setErrors((m) => ({ ...m, [key]: cleanError(e) }));
    } finally {
      setAdding(undefined);
      setBusy(false);
    }
  };
  const addNative = (ids: NativeAgentId[]) =>
    run(ids.length > 1 ? 'all' : ids[0], async () => {
      await addNativeAgents(ids);
      toast(`已添加 ${ids.map((i) => BUILTIN_AGENTS[i].name).join('、')}`, 'success');
    });
  // 安装不占着对话框：可以关掉，进度在卡片上接着显示
  const install = (id: NativeAgentId) => {
    setErrors(({ [id]: _drop, ...rest }) => rest);
    installNativeAgent(id).catch(() => undefined);
  };
  const addLocal = (a: AcpRegistryAgent) =>
    run(a.id, async () => {
      const def = await addAgent({ source: 'registry', registryId: a.id, useLocal: true });
      toast(`已添加 ${def?.name ?? a.name}`, 'success', { detail: '正在检测能不能连上…' });
    });

  return (
    <div className="registry">
      <div className="section-head">
        <h3>原生适配</h3>
        <span className="muted small">AgentCollab 直接驱动它们的官方命令行，效果最好</span>
        <span className="push-right row">
          {addable.length > 1 && (
            <button className="btn sm primary" disabled={Boolean(adding)} onClick={() => void addNative(addable)}>
              {adding === 'all' && <Spinner size={13} />}
              全部添加（{addable.length}）
            </button>
          )}
          <button className="btn sm" onClick={() => void scanNatives(true)} disabled={nativesLoading} title="重新检测本机">
            {nativesLoading ? <Spinner size={13} /> : <RefreshCw size={13} />}
            重新检测
          </button>
        </span>
      </div>
      <div className="registry-list">
        {NATIVE_AGENT_IDS.map((id) => {
          const c = natives?.find((n) => n.id === id);
          const m = BUILTIN_AGENTS[id];
          const st = c?.status;
          const inst = installs[id];
          return (
            <div className="registry-item" key={id} data-native={id}>
              <AgentAvatar agent={id} size={34} />
              <div className="registry-main">
                <div className="registry-name">
                  {m.name}
                  <span className="muted small">{m.vendor}</span>
                  {st?.installed && st.version && <span className="chip">{st.version}</span>}
                </div>
                <div className="registry-desc small">
                  {!c ? (
                    <span className="muted">检测中…</span>
                  ) : st?.installed ? (
                    <>
                      <span className="state-text on">本机已安装</span>
                      {st.loggedIn === false && (
                        <span className="warn-text">
                          {' · 还没登录'}
                          {c?.added ? (
                            <>
                              （
                              <button className="link small" onClick={() => openAuthDialog(id)}>
                                登录与 API
                              </button>
                              ）
                            </>
                          ) : (
                            '（添加后在卡片上点「登录与 API」）'
                          )}
                        </span>
                      )}
                      {st.path && <span className="mono muted"> · {st.path}</span>}
                    </>
                  ) : (
                    <span className="muted">{st?.missingRuntime ? '缺少运行环境' : st?.broken ? '启动失败' : '本机没有找到'}{st?.detail ? `（${st.detail}）` : ''}</span>
                  )}
                </div>
                {c && !st?.installed && !c.added && (
                  <>
                    <code className="registry-hint">{c.install}</code>
                    <div className="small muted">
                      装在别的位置？
                      <button className="link small" disabled={Boolean(adding)} onClick={() => void addNative([id])}>
                        先添加，再在卡片的「高级设置」里填路径
                      </button>
                    </div>
                  </>
                )}
                {inst && (inst.running || inst.error || !c?.added) && <InstallLog state={inst} />}
                {errors[id] && <div className="danger small pre">{errors[id]}</div>}
              </div>
              <div className="registry-action">
                {c?.added ? (
                  <span className="state on">已添加</span>
                ) : !c ? (
                  <Spinner />
                ) : st?.installed ? (
                  <button className="btn sm primary" disabled={Boolean(adding)} onClick={() => void addNative([id])}>
                    {adding === id && <Spinner size={13} />}
                    添加
                  </button>
                ) : (
                  <button className="btn sm primary" disabled={Boolean(inst?.running)} onClick={() => install(id)}>
                    {inst?.running ? <Spinner size={13} /> : <Download size={13} />}
                    {inst?.running ? '安装中…' : '一键安装并添加'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <p className="muted small">一键安装运行上面那条 npm 命令（需要 Node.js），装好后自动添加。之后在卡片上点「登录与 API」登录一次，或者填 API Key。</p>

      <div className="section-head">
        <h3>隔离环境（Claude Cage）</h3>
        <span className="muted small">通过本机 Claude Cage 接入 Claude Code</span>
      </div>
      <div className="registry-list">
        <div className="registry-item" data-cage-card="true">
          <Avatar color="#c96442" short="CC" size={34} />
          <div className="registry-main">
            <div className="registry-name">
              Cage-Claude
              <span className="chip on">ACP</span>
              <span className="chip">本机快照</span>
            </div>
            {cage?.available && <CageObservations cage={cage} />}
            <div className="registry-desc small">
              {cage?.acpScriptPath ? (
                <span className="state-text on">已发现本地 Cage ACP，授权请在 Cage 中确认。</span>
              ) : (
                <span className="muted">未自动检测到本地 cage-acp.mjs（请先启动一次 Claude Cage，或在「手动添加」中填写路径）</span>
              )}
            </div>
            {(cage?.available || cage?.acpScriptPath) && (
              <div className="registry-meta small">
                <button
                  type="button"
                  className="link small"
                  onClick={() => void openCageAccounts()}
                  title="在 Claude Cage 中查看实时配额、登录或切换副号"
                >
                  打开 Cage 账号/额度 <ExternalLink size={11} />
                </button>
              </div>
            )}
            {errors['cage-claude'] && <div className="danger small pre">{errors['cage-claude']}</div>}
          </div>
          <div className="registry-action">
            {cageAdded ? (
              <span className="state on">已添加</span>
            ) : (
              <button
                className="btn sm primary"
                disabled={Boolean(adding) || !cage?.acpScriptPath}
                onClick={() => void addCage()}
                title={cage?.acpScriptPath ? '自动填入启动命令与 CAGE_PINNED_MEMBER=1 并立即添加' : '请先启动 Claude Cage 以便自动发现路径'}
              >
                {adding === 'cage-claude' ? <Spinner size={13} /> : <Shield size={13} />}
                一键添加
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="section-head">
        <h3>本机找到的其他 agent</h3>
        <span className="muted small">ACP 目录里、这台电脑上已经装好的</span>
      </div>
      {!registry && registryLoading ? (
        <div className="muted center-row">
          <Spinner /> 正在读取 ACP 目录…
        </div>
      ) : localAcp.length ? (
        <div className="registry-list">
          {localAcp.map((a) => (
            <div className="registry-item" key={a.id}>
              <Avatar color={agentColor(`x-${a.id}`)} short={agentInitials(a.name)} icon={a.icon} size={34} />
              <div className="registry-main">
                <div className="registry-name">
                  {a.name}
                  {a.local?.version && <span className="chip">{a.local.version}</span>}
                </div>
                {a.description && <div className="registry-desc">{a.description}</div>}
                <code className="registry-hint">{a.local!.commandLine}</code>
                {a.local!.foundBy === 'path' && <div className="small muted">按程序名找到的，添加后会检测它是不是支持 ACP。</div>}
                {errors[a.id] && <div className="danger small pre">{errors[a.id]}</div>}
              </div>
              <div className="registry-action">
                {a.addedAs ? (
                  <span className="state on">已添加</span>
                ) : (
                  <button className="btn sm primary" disabled={Boolean(adding)} onClick={() => void addLocal(a)}>
                    {adding === a.id && <Spinner size={13} />}
                    添加
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="muted small">
          {registry?.error && !registry.agents.length ? `读取 ACP 目录失败：${registry.error}。` : '没有找到。'}
          其他 agent 可以在
          <button className="link small" onClick={onBrowse}>
            「ACP 目录」
          </button>
          里添加：npx / uvx 方式不用先装，第一次启动时会自动下载。
        </div>
      )}
    </div>
  );
}

// ---------------- ACP 目录 ----------------

const VIA_LABEL: Record<string, string> = { npx: 'npx', uvx: 'uvx', binary: '下载程序' };

function RegistryList({ setBusy }: { setBusy: (b: boolean) => void }) {
  const registry = useStore((s) => s.registry);
  const loading = useStore((s) => s.registryLoading);
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    void loadRegistry(false);
  }, []);

  const list = useMemo(() => {
    const all = registry?.agents ?? [];
    const k = q.trim().toLowerCase();
    const hit = k ? all.filter((a) => `${a.name} ${a.id} ${a.description} ${a.authors.join(' ')}`.toLowerCase().includes(k)) : all;
    // 本机装好的排最前，其次能直接添加的，再次已添加的，用不了的放最后
    const rank = (a: AcpRegistryAgent) => (a.addedAs ? 2 : a.local ? 0 : a.unavailable ? 3 : 1);
    return [...hit].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }, [registry, q]);

  const add = async (a: AcpRegistryAgent, useLocal: boolean) => {
    setAdding(a.id);
    setBusy(true);
    setErrors(({ [a.id]: _drop, ...rest }) => rest);
    try {
      const def = await addAgent({ source: 'registry', registryId: a.id, useLocal });
      toast(`已添加 ${def?.name ?? a.name}`, 'success', {
        detail: useLocal ? '正在检测能不能连上…' : a.via === 'binary' ? '已下载并校验，正在检测…' : '正在检测（第一次启动要先下载，可能要等一会儿）…',
      });
    } catch (e) {
      setErrors((m) => ({ ...m, [a.id]: cleanError(e) }));
    } finally {
      setAdding(undefined);
      setBusy(false);
    }
  };

  return (
    <div className="registry">
      <p className="muted small" title="ACP（Agent Client Protocol）是 Zed、JetBrains 等编辑器用来接入各种 coding agent 的开放协议">
        ACP 开放目录里的 agent，添加后在卡片上点「登录与 API」登录或者填 API Key。
      </p>
      <div className="row">
        <div className="search">
          <Search size={14} />
          <input className="input grow" placeholder="搜索名称、作者或说明" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <button className="btn sm" onClick={() => void loadRegistry(true)} disabled={loading} title="重新拉取目录">
          {loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
          刷新
        </button>
      </div>
      {registry?.error && (
        <div className={`banner ${registry.agents.length ? 'warn' : 'error'}`}>
          <CircleAlert size={16} />
          <div>
            {registry.error}
            {registry.stale && '。下面是上次保存的目录。'}
          </div>
        </div>
      )}
      {!registry && loading && (
        <div className="muted center-row">
          <Spinner /> 正在拉取目录…
        </div>
      )}
      {registry && !registry.error && (
        <div className="muted small">
          共 {registry.agents.length} 个{registry.fetchedAt ? ` · 更新于 ${new Date(registry.fetchedAt).toLocaleString()}` : ''}
        </div>
      )}
      <div className="registry-list">
        {list.map((a) => (
          <div className={`registry-item ${a.unavailable && !a.addedAs && !a.local ? 'dim' : ''}`} key={a.id}>
            <Avatar color={agentColor(`x-${a.id}`)} short={agentInitials(a.name)} icon={a.icon} size={34} />
            <div className="registry-main">
              <div className="registry-name">
                {a.name}
                <span className="muted small">{a.version}</span>
                {a.builtin && (
                  <span
                    className="chip"
                    title={`${BUILTIN_AGENTS[a.builtin].name} 有原生适配（在「本机」里添加，直接驱动它的官方命令行，效果更好）。这里添加的是它的 ACP 版。`}
                  >
                    有原生适配
                  </span>
                )}
                {a.local && !a.addedAs && <span className="chip on">本机已安装</span>}
                {a.via && !a.addedAs && !a.local && <span className="chip">{VIA_LABEL[a.via]}</span>}
              </div>
              {a.description && <div className="registry-desc">{a.description}</div>}
              <div className="registry-meta muted small">
                {a.authors.length > 0 && <span>{a.authors.join('、')}</span>}
                {a.license && <span>{a.license}</span>}
                {a.website && (
                  <button className="link small" onClick={() => void bridge?.openExternal(a.website!)}>
                    主页 <ExternalLink size={11} />
                  </button>
                )}
              </div>
              {!a.addedAs && (a.local ? <code className="registry-hint">{a.local.commandLine}</code> : a.installHint && <code className="registry-hint">{a.installHint}</code>)}
              {a.local && !a.addedAs && a.via && (
                <div className="small muted">
                  不想用本机的？
                  <button className="link small" disabled={Boolean(adding)} onClick={() => void add(a, false)}>
                    改用 {VIA_LABEL[a.via]} 添加（{a.installHint}）
                  </button>
                </div>
              )}
              {a.unavailable && !a.addedAs && !a.local && <div className="warn-text small">{a.unavailable}</div>}
              {errors[a.id] && <div className="danger small pre">{errors[a.id]}</div>}
            </div>
            <div className="registry-action">
              {a.addedAs ? (
                <span className="state on">已添加</span>
              ) : (
                <button className="btn sm primary" disabled={(Boolean(a.unavailable) && !a.local) || Boolean(adding)} onClick={() => void add(a, Boolean(a.local))}>
                  {adding === a.id ? <Spinner size={13} /> : a.via === 'binary' && !a.local ? <Download size={13} /> : null}
                  {adding === a.id ? (a.via === 'binary' && !a.local ? '下载中…' : '添加中…') : a.via === 'binary' && !a.local ? '下载并添加' : '添加'}
                </button>
              )}
            </div>
          </div>
        ))}
        {registry && !list.length && <div className="muted center-row">{q ? '没有匹配的 agent' : '目录是空的'}</div>}
      </div>
      <p className="muted small">
        「本机已安装」的用你电脑上的程序；npx / uvx 方式第一次启动时由它们自己下载对应版本的包；「下载程序」方式由 AgentCollab 下载压缩包、核对 sha256 后解压到数据目录，删除 agent
        时一起删掉。
      </p>
    </div>
  );
}

// ---------------- 手动填写 / 修改 ----------------

interface FormState {
  kind: 'acp' | 'cli';
  name: string;
  commandLine: string;
  env: string;
  description: string;
  website: string;
  login: string;
  promptVia: 'stdin' | 'arg';
  output: 'text' | 'json';
  resultPath: string;
  perm: Record<PermissionLevel, string>;
  modelArgs: string;
}

function toForm(d?: CustomAgentDef): FormState {
  return {
    kind: d?.kind ?? 'acp',
    name: d?.name ?? '',
    commandLine: d ? joinArgs([d.command, ...d.args]) : '',
    env: formatEnvLines(d?.env),
    description: d?.description ?? '',
    website: d?.website ?? '',
    login: d?.login ?? '',
    promptVia: d?.promptVia ?? 'stdin',
    output: d?.output ?? 'text',
    resultPath: d?.resultPath ?? '',
    perm: {
      read: joinArgs(d?.permArgs?.read ?? []),
      edit: joinArgs(d?.permArgs?.edit ?? []),
      full: joinArgs(d?.permArgs?.full ?? []),
    },
    modelArgs: joinArgs(d?.modelArgs ?? []),
  };
}

function fromForm(f: FormState, icon?: string): CustomAgentInput {
  const [command = '', ...args] = splitArgs(f.commandLine);
  const { env, errors } = parseEnvLines(f.env);
  if (errors.length) throw new Error(`环境变量：${errors[0]}`);
  const def: CustomAgentInput = {
    name: f.name.trim(),
    kind: f.kind,
    command,
    args,
    env,
    description: f.description.trim() || undefined,
    website: f.website.trim() || undefined,
    login: f.login.trim() || undefined,
    icon,
  };
  if (f.kind === 'cli') {
    def.promptVia = f.promptVia;
    def.output = f.output;
    def.resultPath = f.output === 'json' ? f.resultPath.trim() || undefined : undefined;
    def.permArgs = { read: splitArgs(f.perm.read), edit: splitArgs(f.perm.edit), full: splitArgs(f.perm.full) };
    def.modelArgs = splitArgs(f.modelArgs);
  }
  return def;
}

const PERM_FIELDS: { key: PermissionLevel; label: string; placeholder: string }[] = [
  { key: 'read', label: '只读', placeholder: '如 --read-only（留空则不加）' },
  { key: 'edit', label: '可改文件', placeholder: '如 --auto-edit' },
  { key: 'full', label: '完全自主', placeholder: '如 --yolo' },
];

function AgentForm({ def, launcher, onDone, setBusy }: { def?: CustomAgentDef; launcher?: AgentLocation; onDone: () => void; setBusy: (b: boolean) => void }) {
  const [f, setF] = useState<FormState>(() => {
    const form = toForm(def);
    if (!launcher) return form;
    const args = launcher.command === 'pi' ? ['--print', '--no-session'] : [];
    return { ...form, name: launcher.command, kind: 'cli', commandLine: joinArgs([launcher.path, ...args]) };
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [cage, setCage] = useState<CageNodeStatus>();
  const set = (patch: Partial<FormState>) => setF((x) => ({ ...x, ...patch }));
  const fromRegistry = Boolean(def?.registry);

  useEffect(() => {
    if (!def || def.kind === 'acp') void wbGetCageStatus().then(setCage).catch(() => undefined);
  }, [def]);

  const fillCagePreset = () => {
    if (!cage?.acpScriptPath) return;
    set({
      kind: 'acp',
      name: 'Cage-Claude',
      commandLine: joinArgs([cage.acpCommand || 'node', cage.acpScriptPath]),
      env: 'CAGE_PINNED_MEMBER=1',
      description: '通过 Claude Cage 云端轨道 1 隔离环境接入 Claude Code（支持全局共享上下文、目录权限控制）',
      login: '在 Claude Cage 左侧「Claude 账号」中一键登录与切换多账号',
    });
    toast('已自动填入 Cage-Claude 配置，点下方「添加」即可保存', 'info');
  };

  const submit = async () => {
    setError('');
    let input: CustomAgentInput;
    try {
      input = fromForm(f, def?.icon);
      if (!input.name) throw new Error('请填写名称');
      if (!input.command) throw new Error('请填写启动命令');
    } catch (e) {
      setError(cleanError(e));
      return;
    }
    setSaving(true);
    setBusy(true);
    try {
      if (def) {
        await updateAgent(def.id, input);
        toast(`已保存 ${input.name}`, 'success');
      } else {
        const added = await addAgent({ source: 'manual', def: input });
        toast(`已添加 ${added?.name ?? input.name}`, 'success', { detail: '正在检测…' });
      }
      onDone();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setSaving(false);
      setBusy(false);
    }
  };

  return (
    <form
      className="agent-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="field">
        {def && cage?.addedAgentId === def.id && cage.acpEndpoint === 'changed' && cage.acpScriptPath && (
          <div className="banner info">检测到 Cage 版本路径变化。请核对填入的命令，再手动保存。
            <button type="button" className="btn sm" onClick={() => set({commandLine:joinArgs([cage.acpCommand!,cage.acpScriptPath!])})}>填入当前版本路径</button>
          </div>
        )}
        {!def && cage?.acpScriptPath && !cage.addedAgentId && (
          <div className="banner info" style={{ marginBottom: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <span className="small">检测到本机 Claude Cage，可直接填入 ACP 配置，无需手动输入路径与环境变量。</span>
            <button type="button" className="btn sm primary" onClick={fillCagePreset}>
              <Shield size={13} />
              一键填入 Cage-Claude
            </button>
          </div>
        )}
        <span className="field-label">接入方式</span>
        <div className="seg">
          <button type="button" className={`seg-btn ${f.kind === 'acp' ? 'active' : ''}`} onClick={() => set({ kind: 'acp' })}>
            ACP 协议（推荐）
          </button>
          <button type="button" className={`seg-btn ${f.kind === 'cli' ? 'active' : ''}`} onClick={() => set({ kind: 'cli' })} disabled={fromRegistry}>
            普通命令行
          </button>
        </div>
        <span className="muted small">
          {f.kind === 'acp'
            ? '工具启动后通过标准输入输出说 ACP 协议（比如 gemini --acp）。能看到它的思考和工具调用，能续接会话，改文件、跑命令前会征求同意，由 AgentCollab 按参与者的权限放行或拒绝。'
            : '每次调用运行一条命令，把提示词交给它，它打印出来的内容就是回复。不能续接会话（每次都发完整上下文），权限只能靠下面填的参数交给它自己执行。'}
        </span>
      </div>

      <label className="field">
        <span className="field-label">
          名称<span className="req">*</span>
        </span>
        <input className="input" value={f.name} maxLength={40} placeholder="显示在界面上的名字，如 Qwen Code" onChange={(e) => set({ name: e.target.value })} />
      </label>

      <label className="field">
        <span className="field-label">
          启动命令<span className="req">*</span>
        </span>
        <input
          className="input mono"
          value={f.commandLine}
          spellCheck={false}
          placeholder={f.kind === 'acp' ? '如 gemini --acp' : '如 my-agent --no-color'}
          onChange={(e) => set({ commandLine: e.target.value })}
        />
        <span className="muted small">程序名（从 PATH 里找）或完整路径，后面跟参数。参数或路径里有空格时用单引号括起来。</span>
      </label>

      {f.kind === 'cli' && (
        <>
          <div className="field-row">
            <div className="field">
              <span className="field-label">提示词怎么交给它</span>
              <div className="seg">
                <button type="button" className={`seg-btn ${f.promptVia === 'stdin' ? 'active' : ''}`} onClick={() => set({ promptVia: 'stdin' })}>
                  标准输入
                </button>
                <button type="button" className={`seg-btn ${f.promptVia === 'arg' ? 'active' : ''}`} onClick={() => set({ promptVia: 'arg' })}>
                  命令行参数
                </button>
              </div>
              {f.promptVia === 'arg' && <span className="muted small">在启动命令里写 {'{prompt}'} 指定位置（如 -p {'{prompt}'}），不写就放在最后。提示词很长时可能超过系统限制。</span>}
            </div>
            <div className="field">
              <span className="field-label">输出格式</span>
              <div className="seg">
                <button type="button" className={`seg-btn ${f.output === 'text' ? 'active' : ''}`} onClick={() => set({ output: 'text' })}>
                  纯文本
                </button>
                <button type="button" className={`seg-btn ${f.output === 'json' ? 'active' : ''}`} onClick={() => set({ output: 'json' })}>
                  JSON
                </button>
              </div>
              {f.output === 'json' && (
                <input
                  className="input mono"
                  value={f.resultPath}
                  spellCheck={false}
                  placeholder="回复所在的字段，如 result 或 response.text"
                  onChange={(e) => set({ resultPath: e.target.value })}
                />
              )}
            </div>
          </div>

          <div className="field">
            <span className="field-label">各权限追加的参数</span>
            <div className="perm-args">
              {PERM_FIELDS.map((p) => (
                <label key={p.key}>
                  <span className="muted small">{p.label}</span>
                  <input
                    className="input mono"
                    value={f.perm[p.key]}
                    spellCheck={false}
                    placeholder={p.placeholder}
                    onChange={(e) => set({ perm: { ...f.perm, [p.key]: e.target.value } })}
                  />
                </label>
              ))}
            </div>
            <span className="muted small">按参与者的权限追加对应参数。没填的权限下，AgentCollab 没法限制它改文件或执行命令，运行时会在时间线上提醒。</span>
          </div>

          <label className="field">
            <span className="field-label">指定模型时追加的参数</span>
            <input className="input mono" value={f.modelArgs} spellCheck={false} placeholder="如 --model {model}" onChange={(e) => set({ modelArgs: e.target.value })} />
          </label>
        </>
      )}

      <label className="field">
        <span className="field-label">环境变量</span>
        <textarea
          className="input textarea mono"
          rows={3}
          value={f.env}
          spellCheck={false}
          placeholder={'一行一个，如\nOPENAI_BASE_URL=https://example.com/v1'}
          onChange={(e) => set({ env: e.target.value })}
        />
        <span className="muted small">
          只传给这个 agent，明文保存在设置文件里，适合接口地址这类不敏感的设置。API Key、Token 请在添加后点卡片上的「登录与 API」填写（加密保存）。
        </span>
      </label>

      <div className="field-row">
        <label className="field">
          <span className="field-label">登录说明</span>
          <input className="input" value={f.login} placeholder="如：先运行 xxx login" onChange={(e) => set({ login: e.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">主页</span>
          <input className="input" value={f.website} placeholder="https://…" onChange={(e) => set({ website: e.target.value })} />
        </label>
      </div>

      <label className="field">
        <span className="field-label">说明</span>
        <input className="input" value={f.description} placeholder="可以不填" onChange={(e) => set({ description: e.target.value })} />
      </label>

      {error && (
        <div className="banner error">
          <CircleAlert size={16} />
          <div className="pre">{error}</div>
        </div>
      )}
      <div className="row end">
        <button type="button" className="btn" onClick={onDone} disabled={saving}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={saving}>
          {saving && <Spinner size={13} />}
          {def ? '保存' : '添加'}
        </button>
      </div>
    </form>
  );
}
