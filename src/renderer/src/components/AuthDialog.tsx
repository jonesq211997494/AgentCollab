// 「登录与 API」对话框：在 AgentCollab 里直接登录 agent（运行它自己的登录命令，或者通过 ACP 请它登录），
// 以及给它配置 API Key、接口地址这类环境变量（加密保存，只在运行它时传给它）。
// 原生适配的三家可以登录几个账号（每个账号一个配置目录），额度用完时一键换着用。
// 账号和密码只在浏览器里、各家自己的登录页上输入；这里只显示登录命令的输出和链接，需要时把授权码交给它。
import {
  AppWindow,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleHelp,
  CircleX,
  ExternalLink,
  Hourglass,
  LogIn,
  LogOut,
  Pencil,
  RefreshCw,
  Send,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DEFAULT_ACCOUNT_DIR, formatClock } from '../../../shared/accounts';
import { ACCOUNT_DIR_VAR, ACCOUNT_SHARED_FILES, agentMeta, isNativeAgent, isSecretName } from '../../../shared/agents';
import type { AgentAccountView, AgentAccountsInfo, AgentAuthInfo, AgentId, AgentStatus, NativeAgentId } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import {
  addAgentAccount,
  cancelAgentLogin,
  clearAgentLogin,
  closeAuthDialog,
  loadAccounts,
  refreshAgents,
  removeAgentAccount,
  scanNatives,
  sendLoginInput,
  setAccountAutoSwitch,
  setAccountLean,
  startAgentLogin,
  switchAgentAccount,
  toast,
  updateAgentAccount,
  useStore,
  type LoginState,
} from '../store';
import { AgentAvatar, CopyButton, Modal, Spinner, useCustomAgents } from './ui';

const STORAGE_NOTE: Record<AgentAuthInfo['storage'], string> = {
  keychain: '加密后保存在本机（用系统的钥匙串加密）。',
  basic: '这台电脑上没有可用的系统钥匙串，只做了简单加密，保存的文件只有你自己能读。',
  plain: '网页调试模式没有系统钥匙串，以明文保存在数据目录的 secrets.json 里（只有你自己能读）。',
};

export function AuthDialog({ id }: { id: AgentId }) {
  const custom = useCustomAgents();
  const meta = agentMeta(id, custom);
  const status = useStore((s) => s.agents?.find((a) => a.id === id) ?? s.natives?.find((n) => n.id === id)?.status);
  const login = useStore((s) => s.logins[id]);
  const [info, setInfo] = useState<AgentAuthInfo>();
  const [loadError, setLoadError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const exists = isNativeAgent(id) || custom.some((c) => c.id === id);
  const native = isNativeAgent(id);
  const accounts = useStore((s) => s.accounts[id]);
  /** 下面「登录账号」给哪个账号登录（默认是现在用的） */
  const [target, setTarget] = useState<string>();
  useEffect(() => {
    if (native) void loadAccounts(id);
  }, [id, native]);
  const list = accounts?.accounts ?? [];
  const multi = list.length > 1;
  const selected = list.find((a) => a.id === target) ?? list.find((a) => a.active);
  const selectedActive = !selected || selected.active;
  // 选中的账号登录了没有：现在用的那个看 agent 的检测结果，别的看账号自己的
  const selectedLoggedIn = selectedActive ? status?.loggedIn : selected?.loggedIn;

  // 状态变了（检测完、登录完、保存了密钥）就重新读一次：ACP agent 的登录方式要检测后才知道
  useEffect(() => {
    let alive = true;
    call('getAgentAuth', id).then(
      (i) => {
        if (!alive) return;
        setInfo(i);
        setLoadError(undefined);
      },
      (e: unknown) => {
        if (alive) setLoadError(cleanError(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [id, status]);

  // agent 被删掉了：关掉
  useEffect(() => {
    if (!exists) closeAuthDialog();
  }, [exists]);

  const recheck = async () => {
    setChecking(true);
    try {
      await refreshAgents(true);
      if (isNativeAgent(id)) await Promise.all([scanNatives(false), loadAccounts(id)]);
    } finally {
      setChecking(false);
    }
  };

  const installed = !status || status.installed;
  const kind = custom.find((c) => c.id === id)?.kind;
  return (
    <Modal
      wide
      title={
        <span className="auth-title">
          <AgentAvatar agent={id} size={22} />
          登录与 API · {meta.name}
        </span>
      }
      onClose={closeAuthDialog}
    >
      <div className="auth-status-row">
        <AuthStatus status={status} kind={kind} account={multi ? list.find((a) => a.active)?.name : undefined} />
        <button className="btn sm push-right" onClick={() => void recheck()} disabled={checking}>
          {checking ? <Spinner size={13} /> : <RefreshCw size={13} />}
          重新检测
        </button>
      </div>

      {!info ? (
        loadError ? (
          <div className="danger small pre">{loadError}</div>
        ) : (
          <div className="muted center-row">
            <Spinner /> 正在读取…
          </div>
        )
      ) : (
        <>
          {native && accounts?.supported && (
            <AccountsSection id={id as NativeAgentId} name={meta.name} info={accounts} selected={selected?.id} onSelect={setTarget} />
          )}
          <section className="auth-section">
            <h3>
              登录账号
              {multi && selected && <span className="auth-target">给「{selected.name}」登录</span>}
            </h3>
            {multi && selected && !selectedActive && (
              <p className="muted small">
                「{selected.name}」现在没在用：登录信息存进它自己的目录，不影响现在用的「{list.find((a) => a.active)?.name}」。
              </p>
            )}
            {info.methods.length === 0 ? (
              <p className="muted small">
                {meta.name} 没有可以在这里发起的登录方式。
                {info.terminalHint ? '请按它的说明登录：' : '请按它自己的说明登录，或者在下面填 API Key。'}
                {info.terminalHint && <code>{info.terminalHint}</code>}
              </p>
            ) : (
              <div className="auth-method-list">
                {info.methods.map((m) => (
                  <div className="auth-method-row" key={m.id} data-method={m.id}>
                    <div className="auth-method-main">
                      <div className="auth-method-name">{m.name}</div>
                      {m.description && <div className="muted small">{m.description}</div>}
                    </div>
                    <button
                      className={`btn sm ${selectedLoggedIn === false ? 'primary' : ''}`}
                      disabled={Boolean(login?.running) || !installed}
                      title={installed ? `运行 ${m.commandLine}${m.desktop ? '，授权页在 Claude 桌面端里打开' : ''}` : '还没有安装'}
                      onClick={() => void startAgentLogin(id, m, multi && selected ? { id: selected.id, name: selected.name } : undefined)}
                    >
                      {m.desktop ? <AppWindow size={13} /> : <LogIn size={13} />}
                      {m.desktop ? '去授权' : '登录'}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {login && <LoginConsole agent={id} login={login} />}
            {info.methods.length > 0 && (
              <p className="muted small">
                {info.methods.some((m) => m.desktop)
                  ? '用 Claude 桌面端授权时，授权页在桌面端里打开；别的方式在浏览器里打开。账号和密码只在各家自己的页面上输入，AgentCollab 不经手。'
                  : '登录页会在浏览器里打开，账号和密码只在各家自己的登录页上输入，AgentCollab 不经手。'}
                {info.terminalHint && (
                  <>
                    也可以在终端里自己运行 <code>{info.terminalHint}</code>
                    <CopyButton text={info.terminalHint} label="" />
                    {id === 'gemini' ? '，在它首次启动的界面里选登录方式。' : '。'}
                  </>
                )}
              </p>
            )}
            {info.logoutCommand && status?.installed && selectedLoggedIn !== false && (
              <LogoutRow
                agent={id}
                name={meta.name}
                command={info.logoutCommand}
                account={multi && selected ? { id: selected.id, name: selected.name, active: selected.active } : undefined}
              />
            )}
          </section>

          <section className="auth-section">
            <h3>API Key 与接口</h3>
            <ApiSection id={id} name={meta.name} info={info} onChange={setInfo} />
          </section>
        </>
      )}
    </Modal>
  );
}

function AuthStatus({ status, kind, account }: { status?: AgentStatus; kind?: 'acp' | 'cli'; account?: string }) {
  const who = account ? `现在用「${account}」：` : '';
  if (!status)
    return (
      <span className="state unknown">
        <Spinner size={13} /> 正在检测…
      </span>
    );
  if (!status.installed)
    return (
      <span className="state off">
        <CircleX size={14} /> {status.broken ? '启动失败' : '没有找到它的命令'}
        {status.detail && <span className="muted auth-status-detail">{status.detail}</span>}
      </span>
    );
  if (status.loggedIn === true)
    return (
      <span className="state on">
        <CircleCheck size={14} /> {who}已就绪{status.apiConfigured ? '（配置了 API Key）' : '（已登录）'}
      </span>
    );
  if (status.loggedIn === false)
    return (
      <span className="state warn">
        <CircleAlert size={14} /> {who}还没有登录：用下面任意一种方式登录，或者填 API Key
      </span>
    );
  return (
    <span className="state unknown">
      <CircleHelp size={14} />
      {kind === 'cli'
        ? '已找到命令。普通命令行 agent 看不出有没有登录，调用失败时看它的报错'
        : kind === 'acp'
          ? '已启动，登录状态未知。能用就不用管，调用失败时再登录'
          : '登录状态检测不出来（凭据可能在系统钥匙串里）。能用就不用管，调用失败时再登录'}
    </span>
  );
}

/** 登录过程：链接、输出、等待输入时的输入框、结果 */
function LoginConsole({ agent, login }: { agent: AgentId; login: LoginState }) {
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [login.lines.length]);

  const send = async () => {
    setSending(true);
    try {
      await sendLoginInput(agent, code);
      setCode('');
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setSending(false);
    }
  };

  const cls = login.running ? 'running' : login.ok ? 'ok' : 'fail';
  return (
    <div className={`login-console ${cls}`}>
      <div className="login-console-head">
        {login.running ? (
          <>
            <Spinner size={13} /> 正在{login.accountName ? `给「${login.accountName}」` : ''}
            {login.desktop ? '用 Claude 桌面端授权…' : `用「${login.methodName}」登录…`}
          </>
        ) : login.ok ? (
          <>
            <CircleCheck size={14} /> {login.accountName ? `「${login.accountName}」` : ''}登录成功
          </>
        ) : (
          <>
            <CircleAlert size={14} /> 登录没有完成
          </>
        )}
        <span className="push-right">
          {login.running ? (
            <button className="btn sm" onClick={() => void cancelAgentLogin(agent)} disabled={!login.loginId}>
              取消
            </button>
          ) : (
            <button className="btn ghost xs" onClick={() => clearAgentLogin(agent)} title="收起" aria-label="收起">
              <X size={14} />
            </button>
          )}
        </span>
      </div>
      {login.desktop && login.running && <DesktopAuthBanner login={login} />}
      {login.urls.length > 0 && (
        <div className="login-urls">
          {login.urls.map((u) => (
            <div className="login-url" key={u}>
              <code title={u}>{u}</code>
              <button className="btn sm" onClick={() => void bridge?.openExternal(u)}>
                <ExternalLink size={13} />
                打开
              </button>
              <CopyButton text={u} label="" />
            </div>
          ))}
          {login.running && (
            <div className="muted small">
              {login.desktop
                ? '浏览器里授权时，浏览器里要登录同一个 Claude 账号。'
                : '浏览器没有自动打开的话，点「打开」，或者把链接复制到浏览器里。'}
            </div>
          )}
        </div>
      )}
      {login.lines.length > 0 && (
        <pre className="login-log mono small" ref={logRef}>
          {login.lines.join('\n')}
        </pre>
      )}
      {login.running && login.kind === 'cli' && (
        <form
          className="login-input"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            className="input mono grow"
            value={code}
            autoComplete="off"
            spellCheck={false}
            placeholder={login.prompt ? '在这里输入，回车发送' : '网页上显示了授权码的话，粘贴到这里'}
            onChange={(e) => setCode(e.target.value)}
          />
          <button className="btn sm primary" type="submit" disabled={sending || !login.loginId}>
            {sending ? <Spinner size={13} /> : <Send size={13} />}
            发送
          </button>
        </form>
      )}
      {login.running && login.prompt && login.kind === 'cli' && <div className="small warn-text">它在等你输入：{login.prompt}</div>}
      {!login.running && login.error && <div className="danger small pre">{login.error}</div>}
    </div>
  );
}

/** 「用 Claude 桌面端授权」：授权页交给桌面端了没有、接下来怎么做 */
function DesktopAuthBanner({ login }: { login: LoginState }) {
  const open = login.desktopOpen;
  if (!open)
    return (
      <div className="banner info desktop-auth" data-desktop="pending">
        <Spinner size={13} />
        <span>正在把授权页交给 Claude 桌面端…</span>
      </div>
    );
  if (!open.ok)
    return (
      <div className="banner warn desktop-auth" data-desktop="failed">
        <CircleAlert size={14} />
        <span>
          没能交给 Claude 桌面端{open.error ? `：${open.error}` : ''}。可以点下面链接旁的「打开」在浏览器里授权，或者换一种登录方式。
        </span>
      </div>
    );
  // 能交出去不等于桌面端会显示：有的桌面端版本只是跳到前台，不出授权页（见 desktop.ts），所以给一个在浏览器里打开的按钮
  const browserUrl = browserAuthorizeUrl(login.urls);
  return (
    <div className="banner info desktop-auth" data-desktop="opened">
      <AppWindow size={14} />
      <div className="desktop-auth-body">
        <span>已交给 Claude 桌面端：出现授权页就点「授权」，把授权码粘贴到下面，点「发送」。</span>
        {browserUrl && (
          <span className="desktop-auth-fallback">
            桌面端只跳到了前台、没出现授权页？
            <button className="btn sm" onClick={() => void bridge?.openExternal(browserUrl)}>
              <ExternalLink size={13} />
              在浏览器里打开
            </button>
            <span className="muted">授权后同样把授权码粘贴到下面</span>
          </span>
        )}
      </div>
    </div>
  );
}

/** 在浏览器里授权用哪个链接：跳回本机的那种（授权后自动完成）优先，没有就用显示授权码的那种 */
function browserAuthorizeUrl(urls: string[]): string | undefined {
  const authorize = urls.filter((u) => /^https:\/\/[^/]+\/(cai\/)?oauth\/authorize\?/.test(u));
  const local = authorize.find((u) => {
    try {
      const h = new URL(new URL(u).searchParams.get('redirect_uri') ?? '').hostname;
      return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    } catch {
      return false;
    }
  });
  return local ?? authorize[0];
}

function LogoutRow({ agent, name, command, account }: { agent: AgentId; name: string; command: string; account?: { id: string; name: string; active: boolean } }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const st = await call('logoutAgent', agent, account?.id);
      if (account && !account.active) toast(`已退出「${account.name}」的登录`, 'success');
      else toast(st.loggedIn === true ? `已退出 ${name} 的账号（配置的 API Key 还在，所以仍然可用）` : `已退出 ${name}${account ? `「${account.name}」` : ''}的登录`, 'success');
      setConfirm(false);
    } catch (e) {
      toast(`退出登录失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="auth-logout">
      {confirm ? (
        <>
          <span className="small">
            {account ? (
              <>
                会运行 <code>{command}</code>，退出「{account.name}」的登录（别的账号不受影响）。
              </>
            ) : (
              <>
                会运行 <code>{command}</code>，退出 {name} 在这台电脑上的登录（终端里用的也是这一个）。
              </>
            )}
          </span>
          <span className="row">
            <button className="btn sm danger-outline" disabled={busy} onClick={() => void run()}>
              {busy ? <Spinner size={13} /> : <LogOut size={13} />}
              退出登录
            </button>
            <button className="btn sm" disabled={busy} onClick={() => setConfirm(false)}>
              取消
            </button>
          </span>
        </>
      ) : (
        <button className="link small" onClick={() => setConfirm(true)}>
          <LogOut size={12} /> {account ? `退出「${account.name}」的登录` : '退出登录'}
        </button>
      )}
    </div>
  );
}

/** 预置的字段（原生适配的三家），加上任意环境变量 */
function ApiSection({ id, name, info, onChange }: { id: AgentId; name: string; info: AgentAuthInfo; onChange: (i: AgentAuthInfo) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [newName, setNewName] = useState('');
  const [newValue, setNewValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const current = new Map(info.vars.map((v) => [v.name, v]));
  const fieldNames = new Set(info.fields.map((f) => f.name));
  const others = info.vars.filter((v) => !fieldNames.has(v.name));
  const changed = Object.entries(values).filter(([, v]) => v.trim());

  const save = async (patch: Record<string, string | null>, done: string): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      onChange(await call('setAgentSecrets', id, patch));
      toast(done, 'success', { detail: '正在重新检测' });
      return true;
    } catch (e) {
      setError(cleanError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveFields = async () => {
    const patch = Object.fromEntries(changed.map(([k, v]) => [k, v.trim()]));
    if (await save(patch, '已保存')) setValues({});
  };

  const addVar = async () => {
    const k = newName.trim();
    if (await save({ [k]: newValue.trim() }, `已保存 ${k}`)) {
      setNewName('');
      setNewValue('');
    }
  };

  return (
    <div className="api-section">
      {info.fields.map((f) => {
        const cur = current.get(f.name);
        const inputId = `api-${f.name}`;
        return (
          <div className="field" key={f.name} data-field={f.name}>
            <label className="field-label" htmlFor={inputId}>
              {f.label} <span className="mono muted small">{f.name}</span>
              {cur && !cur.unreadable && <span className="chip on">已设置</span>}
            </label>
            <div className="row">
              <input
                id={inputId}
                className="input mono grow"
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                placeholder={cur ? (cur.unreadable ? cur.hint : `当前：${cur.hint}（填新的会替换）`) : f.placeholder}
                value={values[f.name] ?? ''}
                onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
              />
              {cur && (
                <button className="btn sm" disabled={busy} onClick={() => void save({ [f.name]: null }, `已清除 ${f.label}`)}>
                  清除
                </button>
              )}
            </div>
            {f.help && <span className="muted small">{f.help}</span>}
          </div>
        );
      })}
      {info.fields.length > 0 && (
        <div className="row end">
          <button className="btn sm primary" disabled={busy || changed.length === 0} onClick={() => void saveFields()}>
            {busy && <Spinner size={13} />}
            保存
          </button>
        </div>
      )}

      <div className="field">
        <span className="field-label">{info.fields.length ? '其他环境变量' : '环境变量'}</span>
        {others.length > 0 && (
          <div className="secret-list">
            {others.map((v) => (
              <div className="secret-row" key={v.name}>
                <code>{v.name}</code>
                <span className={`small ellipsis secret-hint ${v.unreadable ? 'danger' : 'muted'}`} title={v.hint}>
                  {v.hint}
                </span>
                <button className="btn ghost xs" title={`删除 ${v.name}`} aria-label={`删除 ${v.name}`} disabled={busy} onClick={() => void save({ [v.name]: null }, `已删除 ${v.name}`)}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <form
          className="secret-add"
          onSubmit={(e) => {
            e.preventDefault();
            void addVar();
          }}
        >
          <input
            className="input mono"
            placeholder="变量名，如 OPENAI_API_KEY"
            value={newName}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setNewName(e.target.value)}
          />
          <input
            className="input mono grow"
            type={!newName.trim() || isSecretName(newName) ? 'password' : 'text'}
            placeholder="值"
            value={newValue}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setNewValue(e.target.value)}
          />
          <button className="btn sm" type="submit" disabled={busy || !newName.trim() || !newValue.trim()}>
            添加
          </button>
        </form>
        <span className="muted small">
          {isNativeAgent(id)
            ? '上面没有的变量（比如代理 HTTPS_PROXY、模型相关的设置）可以加在这里。'
            : `${name} 认哪些变量请看它自己的文档（常见的如 OPENAI_API_KEY、ANTHROPIC_API_KEY、GEMINI_API_KEY）。`}
        </span>
      </div>
      {error && <div className="danger small pre">{error}</div>}
      <p className="muted small">
        {STORAGE_NOTE[info.storage]}只在运行 {name} 时作为环境变量传给它，验证命令和别的 agent 拿不到；运行记录里出现这些密钥时会换成 ***。
      </p>
    </div>
  );
}

// ---------------- 账号 ----------------

/** 一个账号的状态：额度用完了 / 已登录 / 没登录 / 看不出来 */
export function AccountState({ a }: { a: AgentAccountView }) {
  if (a.limited)
    return (
      <span className="state warn" title={a.limit?.text}>
        <Hourglass size={13} /> 额度用完了{a.limit?.resetsAt ? ` · 预计 ${formatClock(a.limit.resetsAt)} 恢复` : ''}
      </span>
    );
  if (a.loggedIn === true)
    return (
      <span className="state on">
        <CircleCheck size={13} /> 已登录
      </span>
    );
  if (a.loggedIn === false)
    return (
      <span className="state warn">
        <CircleAlert size={13} /> 没登录
      </span>
    );
  if (a.loggedIn === null)
    return (
      <span className="state unknown" title="凭据可能在系统钥匙串里，看不出来；能用就不用管">
        <CircleHelp size={13} /> 看不出来
      </span>
    );
  return (
    <span className="state unknown">
      <Spinner size={12} /> 检测中
    </span>
  );
}

/** 这个 agent 登录的几个账号：换着用、加、改名、删；点一行就在下面给它登录 */
function AccountsSection({
  id,
  name,
  info,
  selected,
  onSelect,
}: {
  id: NativeAgentId;
  name: string;
  info: AgentAccountsInfo;
  selected?: string;
  onSelect: (accountId: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const multi = info.accounts.length > 1;
  return (
    <section className="auth-section accounts-section">
      <h3>
        账号
        <span className="muted small">{multi ? `${info.accounts.length} 个，点一行在下面给它登录` : '可以登录几个账号，额度用完时一键换'}</span>
        {!adding && (
          <button className="btn sm push-right" onClick={() => setAdding(true)}>
            <UserPlus size={13} />
            加账号
          </button>
        )}
      </h3>
      <div className="account-list">
        {info.accounts.map((a) => (
          <AccountRow key={a.id} agent={id} a={a} selected={multi && a.id === selected} multi={multi} onSelect={() => onSelect(a.id)} />
        ))}
      </div>
      {adding && (
        <AddAccountForm
          agent={id}
          onDone={(newId) => {
            setAdding(false);
            if (newId) onSelect(newId);
          }}
        />
      )}
      {multi && (
        <label className="check-row small">
          <input type="checkbox" checked={info.autoSwitch} onChange={(e) => void setAccountAutoSwitch(id, e.target.checked)} />
          额度用完时自动换到下一个能用的账号接着做（不弹卡片问我；CLI 会话窗口里自动把那条消息再发一次）
        </label>
      )}
      {multi && (
        <label className="check-row small" title="新账号用不上旧账号的缓存，接着会话要把整段历史重新处理一遍；精简后通常能少一半左右">
          <input type="checkbox" checked={info.lean} onChange={(e) => void setAccountLean(id, e.target.checked)} />
          换号时精简上下文（推荐）：你说的话、agent 的回复和每一步操作都带过去；较早的、能重新拿到的工具输出（读过的文件、命令输出、搜索结果）不带，需要时新账号重新读取，省新账号的额度
        </label>
      )}
      <p className="muted small">
        {multi
          ? '一个账号的额度用完了：任务和项目组里会弹出卡片，一键换成别的账号把那一步重新做；CLI 会话窗口里点「换成…再发一次」。也可以随时在这里、Agent 卡片上或者 CLI 窗口顶上换。'
          : `比如你有两个 ${name} 账号：加一个账号、给它登录，一个账号的额度用完了，就能一键换另一个接着做。`}
        每个账号用自己的配置目录（<code>{info.dirVar}</code>），登录信息和会话记录分开存，都由 {name} 自己管；
        换账号时 Claude Code 的会话会复制到新账号里接着聊；Codex、Gemini 接不上原来的会话，会开新会话、把之前对话的记录带过去。
      </p>
      <p className="muted small">只用你自己的账号：各家的条款都不允许把账号或登录信息给别人用。几个账号轮流用合不合各家的条款，请自己看一下。</p>
    </section>
  );
}

function AccountRow({ agent, a, selected, multi, onSelect }: { agent: NativeAgentId; a: AgentAccountView; selected: boolean; multi: boolean; onSelect: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(a.name);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteDir, setDeleteDir] = useState(true);
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast(done, 'success');
      return true;
    } catch (e) {
      toast(cleanError(e), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const rename = async () => {
    if (newName.trim() === a.name) return setRenaming(false);
    if (await act(() => updateAgentAccount(agent, a.id, { name: newName }))) setRenaming(false);
  };

  return (
    <div className={`account-row${selected ? ' selected' : ''}${a.active ? ' active' : ''}`} data-account={a.name} onClick={multi ? onSelect : undefined}>
      {multi && <span className="account-radio">{selected ? <CircleDot size={15} /> : <Circle size={15} />}</span>}
      <div className="account-main">
        {renaming ? (
          <form
            className="account-rename"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void rename();
            }}
          >
            <input className="input" autoFocus value={newName} maxLength={30} onChange={(e) => setNewName(e.target.value)} />
            <button className="btn sm primary" type="submit" disabled={busy || !newName.trim()}>
              保存
            </button>
            <button className="btn sm" type="button" onClick={() => setRenaming(false)}>
              取消
            </button>
          </form>
        ) : (
          <div className="account-name">
            {a.name}
            {a.active && <span className="chip on">正在用</span>}
          </div>
        )}
        <div className="muted small mono ellipsis" title={a.dir ?? DEFAULT_ACCOUNT_DIR[agent]}>
          {a.isDefault ? `CLI 平常用的目录（${DEFAULT_ACCOUNT_DIR[agent]}）` : a.dir}
        </div>
      </div>
      <AccountState a={a} />
      <div className="account-actions" onClick={(e) => e.stopPropagation()}>
        {!a.active && (
          <button className={`btn sm${a.loggedIn !== false && !a.limited ? ' primary' : ''}`} disabled={busy} onClick={() => void switchAgentAccount(agent, a.id)}>
            换成它
          </button>
        )}
        {a.limit && (
          <button className="btn ghost xs" disabled={busy} title="额度已经恢复了：清掉「额度用完」的记号" onClick={() => void act(() => updateAgentAccount(agent, a.id, { clearLimit: true }))}>
            已恢复
          </button>
        )}
        {!renaming && (
          <button
            className="btn ghost xs"
            title="改名" aria-label="改名"
            onClick={() => {
              setNewName(a.name);
              setRenaming(true);
            }}
          >
            <Pencil size={13} />
          </button>
        )}
        {!a.isDefault && (
          <button className="btn ghost xs" title="删除这个账号" aria-label="删除这个账号" onClick={() => setConfirmDelete(true)}>
            <Trash2 size={13} />
          </button>
        )}
      </div>
      {confirmDelete && (
        <div className="account-confirm" onClick={(e) => e.stopPropagation()}>
          <span className="small">删除「{a.name}」？{a.active ? '删掉后换回默认账号。' : ''}</span>
          {a.managed && (
            <label className="check-row small">
              <input type="checkbox" checked={deleteDir} onChange={(e) => setDeleteDir(e.target.checked)} />
              连它的配置目录一起删（登录信息、会话记录，删了找不回来）
            </label>
          )}
          <span className="row">
            <button className="btn sm danger-outline" disabled={busy} onClick={() => void act(() => removeAgentAccount(agent, a.id, Boolean(a.managed) && deleteDir), `已删除「${a.name}」`)}>
              删除
            </button>
            <button className="btn sm" disabled={busy} onClick={() => setConfirmDelete(false)}>
              取消
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

function AddAccountForm({ agent, onDone }: { agent: NativeAgentId; onDone: (newId?: string) => void }) {
  const [name, setName] = useState('');
  const [copy, setCopy] = useState(true);
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const shared = ACCOUNT_SHARED_FILES[agent];

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const before = new Set((useStore.getState().accounts[agent]?.accounts ?? []).map((a) => a.id));
      const info = await addAgentAccount(agent, { name, ...(dir.trim() ? { dir: dir.trim() } : { copySettings: copy }) });
      const added = info.accounts.find((a) => !before.has(a.id));
      toast(`加好了「${added?.name ?? name.trim()}」`, 'success', {
        detail: added?.loggedIn === true ? '这个目录里已经登录过了，可以直接用' : '在下面「登录账号」里给它登录一次',
      });
      onDone(added?.id);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="account-add"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="row">
        <input
          className="input grow"
          autoFocus
          maxLength={30}
          placeholder="给账号起个名字，比如「副号」，或者邮箱的前半段"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button className="btn sm primary" type="submit" disabled={busy || !name.trim()}>
          {busy && <Spinner size={13} />}
          加上
        </button>
        <button className="btn sm" type="button" disabled={busy} onClick={() => onDone()}>
          取消
        </button>
      </div>
      {!dir.trim() && (
        <label className="check-row small">
          <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
          带上默认账号的个人设置（{shared.join('、')}；不带登录信息和会话记录）
        </label>
      )}
      <details className="account-add-adv">
        <summary className="small">用一个已经登录过的配置目录</summary>
        <input
          className="input mono"
          placeholder={`比如 ~/.${agent}-work（在终端里用 ${ACCOUNT_DIR_VAR[agent]}=… 登录过的）`}
          value={dir}
          spellCheck={false}
          onChange={(e) => setDir(e.target.value)}
        />
        <span className="muted small">不填就新建一个目录（放在 AgentCollab 的数据目录里）。你指定的目录删账号时不会被删。</span>
      </details>
      {error && <div className="danger small pre">{error}</div>}
    </form>
  );
}
