import { CircleAlert, FolderOpen, GitBranch, Info, Play, Plus, TriangleAlert, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { PERMISSION_HELP, PERMISSION_LABELS, isNativeAgent } from '../../../shared/agents';
import { COMMON_OPTIONS, MODES, MODE_MAP, type ModeDef, type OptionDef, type RoleDef } from '../../../shared/modes';
import type { AgentId, FolderInfo, ParticipantConfig, PermissionLevel } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import {
  addedAgentIds,
  agentUsable,
  defaultOversight,
  defaultParticipants,
  isAddedAgent,
  newDraft,
  newParticipantId,
  openAddAgent,
  openAuthDialog,
  openSettings,
  startRun,
  updateDraft,
  useStore,
  type Draft,
} from '../store';
import { ADD_AGENT } from './AgentSelect';
import { OversightFields } from './Oversight';
import { AgentAvatar, ModeIcon, Spinner, Toggle, useAgentMeta, useCustomAgents } from './ui';

export const PERMS: PermissionLevel[] = ['read', 'edit', 'full'];

export function NewRunPage() {
  const draft = useStore((s) => s.draft);
  const settings = useStore((s) => s.settings);
  const agents = useStore((s) => s.agents);
  // 添加了的原生适配 agent 检测完后再生成默认草稿，这样默认分配会避开未安装/未登录的（ACP 的可能要检测很久，不等它们）
  const nativesKnown = Boolean(settings && settings.nativeAgents.every((id) => agents?.some((a) => a.id === id)));

  useEffect(() => {
    if (!draft && settings && nativesKnown) useStore.setState({ draft: newDraft() });
  }, [draft, settings, nativesKnown]);

  if (!draft)
    return (
      <div className="page center muted">
        <Spinner /> 正在检测本机的 agent…
      </div>
    );
  return <DraftForm draft={draft} />;
}

function DraftForm({ draft }: { draft: Draft }) {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const custom = useCustomAgents();
  const meta = useAgentMeta();
  const mode = MODE_MAP[draft.mode];
  const [folder, setFolder] = useState<FolderInfo | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const p = draft.cwd.trim();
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
  }, [draft.cwd]);

  const selectMode = (m: ModeDef) => {
    if (m.id === draft.mode) return;
    updateDraft({
      mode: m.id,
      participants: defaultParticipants(m.id, agents, settings),
      options: Object.fromEntries([...m.options, ...COMMON_OPTIONS].map((o) => [o.key, draft.options[o.key] ?? o.default])),
    });
    setError('');
  };

  const setParticipants = (participants: ParticipantConfig[]) => updateDraft({ participants });
  const setOption = (key: string, v: unknown) => updateDraft({ options: { ...draft.options, [key]: v } });

  /** 用到的所有 agent：参与者、规划师、监工 */
  const usedAgents: AgentId[] = useMemo(
    () => [...draft.participants.map((p) => p.agent), ...(draft.planner ? [draft.planner.agent] : []), ...(draft.supervisor ? [draft.supervisor.agent] : [])],
    [draft.participants, draft.planner, draft.supervisor],
  );

  const agentChoices: AgentId[] = useMemo(() => {
    const list: AgentId[] = addedAgentIds(settings, false);
    if (settings?.showMockAgent || usedAgents.includes('mock')) list.push('mock');
    // 复制来的旧配置里可能有已经删掉或者还没添加的 agent，留在列表里好让你看到并换掉
    for (const a of usedAgents) if (!list.includes(a)) list.push(a);
    return list;
  }, [settings, usedAgents]);

  const oversightFallback = useMemo(() => {
    const o = defaultOversight();
    return { planner: o.planner.agent, supervisor: o.supervisor.agent };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, settings]);

  const warnings = useMemo(() => {
    const out: { level: 'warn' | 'error'; text: string; action?: { label: string; run: () => void } }[] = [];
    for (const id of new Set(usedAgents)) {
      const m = meta(id);
      if (!isAddedAgent(settings, id)) {
        out.push({
          level: 'error',
          text: isNativeAgent(id) ? `${m.name} 还没有添加：先添加它（右上角「添加 agent」），或者给用到它的角色换一个` : `「${m.name}」已经被删除，请给用到它的角色换一个 agent`,
        });
        continue;
      }
      const s = agents?.find((a) => a.id === id);
      if (!s) continue;
      if (!s.installed) {
        out.push({ level: 'error', text: isNativeAgent(id) ? `${m.name} 未安装：可以在「设置 → Agent 管理」一键安装` : `${m.name} 现在用不了：${s.detail ?? '启动失败'}` });
      } else if (s.loggedIn === false) {
        out.push({ level: 'warn', text: `${m.name} 尚未登录：先登录一次，或者填 API Key`, action: { label: '登录与 API', run: () => openAuthDialog(id) } });
      }
    }
    if (draft.participants.some((p) => p.permission === 'full'))
      out.push({ level: 'warn', text: '有参与者设置为「完全自主」：会跳过所有确认和沙箱，可执行任意命令。请只在可回滚的环境中使用。' });
    if (folder?.isGit && folder.dirty && (draft.mode === 'lead' || draft.mode === 'arena'))
      out.push({ level: 'warn', text: '工作区有未提交的修改。各 agent 的 worktree 基于最近一次提交创建，未提交的修改不会带进去。建议先提交。' });
    if (folder && folder.exists && folder.isDir && !folder.isGit && mode.git === 'required')
      out.push({ level: 'warn', text: `「${mode.name}」需要 git 仓库，开始后会询问是否初始化。` });
    return out;
  }, [draft.participants, usedAgents, draft.mode, agents, folder, mode, settings, meta]);

  const added = addedAgentIds(settings, false);
  const noAgentAdded = added.length === 0;
  const noAgentReady =
    !noAgentAdded &&
    agents &&
    !settings?.nativeAgents.some((a) => agentUsable(agents, a)) &&
    !custom.some((c) => agents.some((s) => s.id === c.id && s.installed && s.loggedIn !== false));
  const canStart = !starting && draft.task.trim() && draft.cwd.trim() && !warnings.some((w) => w.level === 'error');

  const submit = async () => {
    if (!canStart) return;
    setStarting(true);
    setError('');
    try {
      await startRun(draft);
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setStarting(false);
    }
  };

  const pickFolder = async () => {
    const p = await bridge?.pickFolder(draft.cwd || undefined);
    if (p) updateDraft({ cwd: p });
  };

  const build = MODES.filter((m) => m.category === 'build');
  const think = MODES.filter((m) => m.category === 'think');

  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-header">
          <h1>新建协作</h1>
          <p className="muted">选一种协作方式，把任务交给多个 agent 一起完成。</p>
        </header>

        {(noAgentAdded || noAgentReady) && (
          <div className="banner warn">
            <TriangleAlert size={16} />
            <div>
              {noAgentAdded ? (
                <>
                  还没有添加 agent。先添加要参与协作的 agent（能自动找到本机装好的，没装的可以一键安装）：
                  <button className="btn sm primary banner-btn" onClick={() => openAddAgent('local')}>
                    添加 agent
                  </button>
                </>
              ) : (
                <>
                  你添加的 agent 现在都用不了（没装好或者没登录）。请到「设置 → Agent 管理」，在卡片上点「登录与 API」登录或者填 API Key：
                  <button className="btn sm primary banner-btn" onClick={() => openSettings('agents')}>
                    去 Agent 管理
                  </button>
                </>
              )}
              <div className="banner-more">
                {settings?.showMockAgent ? (
                  <>
                    也可以先用演示 Agent 体验完整流程：
                    <button
                      className="btn sm banner-btn"
                      onClick={() => updateDraft({ participants: draft.participants.map((p) => ({ ...p, agent: 'mock' as AgentId, model: undefined })) })}
                    >
                      全部换成演示 Agent
                    </button>
                  </>
                ) : (
                  '也可以在「设置」里开启「演示 Agent」离线体验各种协作流程。'
                )}
              </div>
            </div>
          </div>
        )}

        <section className="card">
          <div className="card-title">
            <span className="step">1</span>协作模式
          </div>
          <div className="mode-group-label">动手干活 · 会修改代码</div>
          <div className="mode-grid">
            {build.map((m) => (
              <ModeCard key={m.id} mode={m} selected={m.id === draft.mode} onSelect={() => selectMode(m)} />
            ))}
          </div>
          <div className="mode-group-label">动脑讨论 · 只读，不改文件</div>
          <div className="mode-grid">
            {think.map((m) => (
              <ModeCard key={m.id} mode={m} selected={m.id === draft.mode} onSelect={() => selectMode(m)} />
            ))}
          </div>
          <div className="mode-detail">
            <div className="mode-detail-title">
              <ModeIcon mode={mode.id} size={18} />
              {mode.name}
            </div>
            <p>{mode.description}</p>
            <p className="muted small">设计参考：{mode.inspiredBy}</p>
          </div>
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">2</span>工作目录
          </div>
          <div className="row">
            <input
              className="input grow mono"
              placeholder="项目所在的文件夹，例如 /home/me/my-project"
              value={draft.cwd}
              onChange={(e) => updateDraft({ cwd: e.target.value })}
              spellCheck={false}
            />
            {bridge?.platform === 'desktop' && (
              <button className="btn" onClick={() => void pickFolder()}>
                <FolderOpen size={15} />
                选择…
              </button>
            )}
          </div>
          <FolderLine folder={folder} mode={mode} />
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">3</span>
            {mode.taskLabel}
          </div>
          <textarea
            className="input textarea"
            rows={5}
            placeholder={mode.taskPlaceholder}
            value={draft.task}
            onChange={(e) => updateDraft({ task: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void submit();
            }}
          />
          <input
            className="input"
            placeholder="标题（可选，默认取第一行）"
            value={draft.title}
            onChange={(e) => updateDraft({ title: e.target.value })}
          />
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">4</span>参与的 Agent
          </div>
          <div className="roles">
            {mode.roles.map((role) => (
              <RoleBlock
                key={role.key}
                role={role}
                participants={draft.participants}
                agentChoices={agentChoices}
                onChange={setParticipants}
              />
            ))}
          </div>
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">5</span>规划师和监工
          </div>
          <OversightFields
            planner={draft.planner}
            supervisor={draft.supervisor}
            choices={agentChoices}
            fallback={oversightFallback}
            workers={draft.participants.filter((p) => p.permission !== 'read').map((p) => p.agent)}
            style={draft.mode}
            onPlanner={(planner) => updateDraft({ planner })}
            onSupervisor={(supervisor) => updateDraft({ supervisor })}
          />
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">6</span>选项
          </div>
          <div className="options">
            {[...mode.options, ...COMMON_OPTIONS].map((o) => (
              <OptionField key={o.key} def={o} value={draft.options[o.key]} onChange={(v) => setOption(o.key, v)} />
            ))}
          </div>
        </section>

        {warnings.length > 0 && (
          <div className="warnings">
            {warnings.map((w, i) => (
              <div key={i} className={`banner ${w.level}`}>
                {w.level === 'error' ? <CircleAlert size={16} /> : <TriangleAlert size={16} />}
                <div>
                  {w.text}
                  {w.action && (
                    <button className="btn sm banner-btn" onClick={w.action.run}>
                      {w.action.label}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {error && (
          <div className="banner error">
            <CircleAlert size={16} />
            <div>{error}</div>
          </div>
        )}

        <div className="start-bar">
          <span className="muted small">Ctrl + Enter 也可以开始</span>
          <button className="btn primary lg" disabled={!canStart} onClick={() => void submit()}>
            {starting ? <Spinner size={16} /> : <Play size={16} />}
            开始协作
          </button>
        </div>
      </div>
    </div>
  );
}

export function ModeCard({ mode, selected, onSelect }: { mode: ModeDef; selected: boolean; onSelect: () => void }) {
  return (
    <button className={`mode-card ${selected ? 'selected' : ''}`} onClick={onSelect}>
      <span className="mode-card-icon">
        <ModeIcon mode={mode.id} size={18} />
      </span>
      <span className="mode-card-name">{mode.name}</span>
      <span className="mode-card-short">{mode.short}</span>
      {mode.git === 'required' && <span className="mode-tag">需要 git</span>}
    </button>
  );
}

export function FolderLine({ folder, mode }: { folder: FolderInfo | null; mode: Pick<ModeDef, 'git' | 'writes'> }) {
  if (!folder) return <div className="hint muted">agent 会在这个目录里阅读和修改代码。</div>;
  if (!folder.exists)
    return (
      <div className="hint danger">
        <CircleAlert size={14} /> 目录不存在
      </div>
    );
  if (!folder.isDir)
    return (
      <div className="hint danger">
        <CircleAlert size={14} /> 这不是一个文件夹
      </div>
    );
  if (folder.isGit)
    return (
      <div className="hint">
        <GitBranch size={14} />
        Git 仓库 · 分支 <b>{folder.branch ?? '（游离 HEAD）'}</b>
        {!folder.head && ' · 还没有任何提交'}
        {folder.dirty && <span className="warn-text"> · 有未提交的修改</span>}
      </div>
    );
  return (
    <div className="hint muted">
      <Info size={14} />
      不是 git 仓库。
      {mode.git === 'required'
        ? '这个模式需要 git，开始后会询问是否初始化。'
        : mode.writes
          ? '建议使用 git，方便查看每一轮的改动、隔离多个 agent 的修改以及回滚。'
          : '讨论类模式不需要 git。'}
    </div>
  );
}

function RoleBlock({
  role,
  participants,
  agentChoices,
  onChange,
}: {
  role: RoleDef;
  participants: ParticipantConfig[];
  agentChoices: AgentId[];
  onChange: (ps: ParticipantConfig[]) => void;
}) {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const meta = useAgentMeta();
  const mine = participants.filter((p) => p.role === role.key);
  const update = (id: string, patch: Partial<ParticipantConfig>) =>
    onChange(participants.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  const remove = (id: string) => onChange(participants.filter((p) => p.id !== id));
  const add = () => {
    const used = new Set(mine.map((p) => p.agent));
    const next =
      agentChoices.find((a) => a !== 'mock' && isAddedAgent(settings, a) && !used.has(a) && agentUsable(agents, a)) ?? mine[mine.length - 1]?.agent ?? agentChoices[0] ?? 'mock';
    const idx = participants.lastIndexOf(mine[mine.length - 1]);
    const np: ParticipantConfig = { id: newParticipantId(), role: role.key, agent: next, permission: role.defaultPermission };
    const copy = participants.slice();
    copy.splice(idx >= 0 ? idx + 1 : copy.length, 0, np);
    onChange(copy);
  };
  const suffix = (a: AgentId) => {
    if (!isAddedAgent(settings, a)) return isNativeAgent(a) ? '（未添加）' : '（已删除）';
    const s = agents?.find((x) => x.id === a);
    if (!s) return '';
    if (!s.installed) return '（未安装）';
    if (s.loggedIn === false) return '（未登录）';
    return '';
  };

  return (
    <div className="role">
      <div className="role-head">
        <div>
          <span className="role-name">{role.label}</span>
          <span className="role-desc">{role.description}</span>
        </div>
        <span className="role-count">{role.min === role.max ? `${role.min} 个` : `${role.min}–${role.max} 个`}</span>
      </div>
      {mine.map((p) => (
        <div className="prow" key={p.id}>
          <AgentAvatar agent={p.agent} size={26} />
          <select
            className="input select"
            value={p.agent}
            onChange={(e) => {
              // 最后一项「添加 agent…」打开添加对话框，不改选择
              if (e.target.value === ADD_AGENT) openAddAgent('local');
              else update(p.id, { agent: e.target.value as AgentId });
            }}
          >
            {agentChoices.map((a) => (
              <option key={a} value={a}>
                {meta(a).name}
                {suffix(a)}
              </option>
            ))}
            <option value={ADD_AGENT}>＋ 添加 agent…</option>
          </select>
          <input
            className="input model"
            placeholder={meta(p.agent).modelHint ? `模型：${meta(p.agent).modelHint}` : '模型（默认）'}
            value={p.model ?? ''}
            onChange={(e) => update(p.id, { model: e.target.value })}
            disabled={p.agent === 'mock'}
            spellCheck={false}
          />
          {role.permissionFixed ? (
            <span className="perm-fixed" title={PERMISSION_HELP[role.defaultPermission]}>
              {PERMISSION_LABELS[role.defaultPermission]}
            </span>
          ) : (
            <select
              className={`input select perm ${p.permission === 'full' ? 'danger' : ''}`}
              value={p.permission}
              title={PERMISSION_HELP[p.permission]}
              onChange={(e) => update(p.id, { permission: e.target.value as PermissionLevel })}
            >
              {PERMS.map((l) => (
                <option key={l} value={l}>
                  {PERMISSION_LABELS[l]}
                </option>
              ))}
            </select>
          )}
          <button className="icon-btn" title="移除" aria-label="移除" disabled={mine.length <= role.min} onClick={() => remove(p.id)}>
            <X size={15} />
          </button>
        </div>
      ))}
      {mine.length < role.max && (
        <button className="btn ghost sm add-btn" onClick={add}>
          <Plus size={14} />
          添加{role.label}
        </button>
      )}
    </div>
  );
}

export function OptionField({ def, value, onChange }: { def: OptionDef; value: unknown; onChange: (v: unknown) => void }) {
  if (def.type === 'boolean') {
    return (
      <div className="option">
        <Toggle checked={value === undefined ? Boolean(def.default) : Boolean(value)} onChange={onChange}>
          {def.label}
        </Toggle>
        {def.help && <div className="hint muted">{def.help}</div>}
      </div>
    );
  }
  if (def.type === 'number') {
    return (
      <div className="option">
        <label className="option-label">{def.label}</label>
        <input
          className="input num"
          type="number"
          min={def.min}
          max={def.max}
          value={value === undefined || value === '' ? String(def.default) : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
        />
        {def.help && <div className="hint muted">{def.help}</div>}
      </div>
    );
  }
  return (
    <div className="option wide">
      <label className="option-label">
        {def.label}
        {def.required && <span className="req">*</span>}
      </label>
      <input
        className="input mono"
        placeholder={def.placeholder}
        value={typeof value === 'string' ? value : String(def.default ?? '')}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
      />
      {def.help && <div className="hint muted">{def.help}</div>}
    </div>
  );
}
