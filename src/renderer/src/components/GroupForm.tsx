// 新建项目组和项目组设置：名字和项目文件夹、项目说明、成员（公司里的员工，按项目推荐）、协同方式（智能选择、自主协同或者预设流程）、
// 规划师和监工、汇报员、选项。
import { CircleAlert, Crown, FolderOpen, Plus, Save, Sparkles, TriangleAlert, UserPlus, UsersRound, Wand2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PERMISSION_HELP, PERMISSION_LABELS, isNativeAgent } from '../../../shared/agents';
import { AUTO_STYLE, MAX_GROUP_MEMBERS, SMART_STYLE, feasibleStyles, groupOptionDefs, isLedStyle, roleNeedsEdit, styleBlocker, styleName } from '../../../shared/groups';
import { MODES, MODE_MAP, type ModeDef } from '../../../shared/modes';
import { rankStaff, topSkills } from '../../../shared/staff';
import type { AgentId, Employee, FolderInfo, GroupConfig, GroupMember, GroupReporter, GroupStyle, PermissionLevel } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import {
  addedAgentIds,
  createGroup,
  defaultOversight,
  fitRoles,
  hireStarterTeam,
  isAddedAgent,
  loadGroupView,
  memberOf,
  navigateGroup,
  newGroupDraft,
  openAddAgent,
  openAuthDialog,
  openEmployee,
  openEmployeeDialog,
  saveGroup,
  toast,
  useStore,
} from '../store';
import { AgentSelect } from './AgentSelect';
import { OversightFields } from './Oversight';
import { FolderLine, ModeCard, OptionField, PERMS } from './NewRunPage';
import { EmployeeAvatar, SkillBadge, employeeLine } from './Staff';
import { AgentAvatar, EmptyState, ModeIcon, Spinner, Toggle, useAgentMeta } from './ui';

/** 还没有项目组：一句话说明，点按钮再进表单；这时 CEO 组建了项目组就直接打开它 */
export function GroupEmpty() {
  const first = useStore((s) => s.groups[0]?.id);
  useEffect(() => {
    if (first) navigateGroup({ page: 'group', groupId: first });
  }, [first]);
  return (
    <div className="page empty-page">
      <EmptyState
        icon={<UsersRound size={22} />}
        title="还没有项目组"
        actions={
          <button className="btn primary" onClick={() => navigateGroup({ page: 'new' })}>
            <Plus size={15} />
            新建项目组
          </button>
        }
      >
        一个项目一个组：选好项目文件夹，把员工拉进来一起干活。
      </EmptyState>
    </div>
  );
}

function isGitRoot(folder: FolderInfo | null): boolean {
  if (!folder?.exists || !folder.isDir || !folder.isGit || !folder.root) return false;
  const normalize = (path: string) => {
    const p = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^(?:[a-z]:|\/\/)/i.test(p) ? p.toLowerCase() : p;
  };
  return normalize(folder.path) === normalize(folder.root);
}

export function GroupFormPage({ groupId }: { groupId?: string }) {
  return groupId ? <EditGroup groupId={groupId} /> : <NewGroup />;
}

function NewGroup() {
  const draft = useStore((s) => s.groupDraft);
  const settings = useStore((s) => s.settings);
  const agents = useStore((s) => s.agents);
  const groups = useStore((s) => s.groups);
  // 添加了的原生适配 agent 检测完后再生成默认成员，这样会避开未安装 / 未登录的
  const nativesKnown = Boolean(settings && settings.nativeAgents.every((id) => agents?.some((a) => a.id === id)));

  useEffect(() => {
    if (!draft && settings && nativesKnown) useStore.setState({ groupDraft: newGroupDraft() });
  }, [draft, settings, nativesKnown]);

  if (!draft)
    return (
      <div className="page center muted">
        <Spinner /> 正在检测本机的 agent…
      </div>
    );
  return (
    <GroupForm
      value={draft}
      isNew
      onChange={(groupDraft) => useStore.setState({ groupDraft })}
      latest={() => useStore.getState().groupDraft ?? draft}
      onSubmit={async (c) => {
        await createGroup(c);
      }}
      onCancel={groups.length ? () => navigateGroup({ page: 'group', groupId: groups[0].id }) : undefined}
    />
  );
}

function EditGroup({ groupId }: { groupId: string }) {
  const config = useStore((s) => s.groupViews[groupId]?.groupConfig);
  const status = useStore((s) => s.groups.find((g) => g.id === groupId)?.status);
  const [value, setValue] = useState<GroupConfig | undefined>(undefined);
  const ref = useRef<GroupConfig | undefined>(undefined);
  ref.current = value;
  /** 有规划师和监工之前建的组：表单里先帮你打开 */
  const [upgraded, setUpgraded] = useState(false);

  useEffect(() => {
    void loadGroupView(groupId);
  }, [groupId]);
  useEffect(() => {
    if (value || !config) return;
    const v = structuredClone(config);
    if (v.planner === undefined && v.supervisor === undefined) {
      Object.assign(v, defaultOversight());
      setUpgraded(true);
    }
    setValue(v);
  }, [config, value]);

  if (!value)
    return (
      <div className="page center muted">
        <Spinner /> 正在加载…
      </div>
    );
  return (
    <GroupForm
      value={value}
      onChange={setValue}
      latest={() => ref.current ?? value}
      upgraded={upgraded}
      busy={status !== undefined && status !== 'idle'}
      onSubmit={(c) => saveGroup(groupId, c)}
      onCancel={() => navigateGroup({ page: 'group', groupId })}
    />
  );
}

// ---------------- 成员 ----------------

function MemberRow({
  member: m,
  employee: e,
  mode,
  coordinator,
  canRemove,
  onChange,
  onRemove,
  onCoordinator,
}: {
  member: GroupMember;
  employee?: Employee;
  /** 预设流程（负责人主持的方式不传） */
  mode?: ModeDef;
  /** 负责人主持的方式：这个成员是不是负责人 */
  coordinator?: boolean;
  canRemove: boolean;
  onChange: (p: Partial<GroupMember>) => void;
  onRemove: () => void;
  onCoordinator?: () => void;
}) {
  const meta = useAgentMeta();
  const role = mode?.roles.find((r) => r.key === m.role);
  const skills = e ? topSkills(e.skills, 3) : [];
  return (
    <div className={`member-row ${coordinator ? 'is-coord' : ''}`}>
      <div className="prow">
        {e ? <EmployeeAvatar e={e} size={30} /> : <AgentAvatar agent={m.agent} size={30} />}
        <div className="member-who">
          <div className="member-name">
            {e ? (
              <button className="link" onClick={() => openEmployee(e.id)} title="打开员工档案">
                {e.name}
              </button>
            ) : (
              <b>{m.label || meta(m.agent).name}</b>
            )}
            <span className="muted small ellipsis">{e ? employeeLine(e) : m.employeeId ? '这个员工已经不在了，请移出' : '老成员：保存时自动建员工档案'}</span>
          </div>
          {skills.length > 0 && (
            <div className="member-skills">
              {skills.map((s) => (
                <SkillBadge key={s.name} s={s} />
              ))}
            </div>
          )}
        </div>
        {mode && (
          <select
            className={`input select member-role ${role ? '' : 'danger'}`}
            value={m.role ?? ''}
            onChange={(ev) => {
              const r = mode.roles.find((x) => x.key === ev.target.value);
              onChange(r ? { role: r.key, permission: r.permissionFixed ? r.defaultPermission : m.permission } : { role: undefined });
            }}
            title="他在这个流程里担任的角色"
          >
            {!role && <option value="">选角色…</option>}
            {mode.roles.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        )}
        {role?.permissionFixed ? (
          <span className="perm-fixed" title={PERMISSION_HELP[role.defaultPermission]}>
            {PERMISSION_LABELS[role.defaultPermission]}
          </span>
        ) : (
          <select
            className={`input select perm ${m.permission === 'full' ? 'danger' : ''}`}
            value={m.permission}
            title={`在这个项目里的权限：${PERMISSION_HELP[m.permission]}`}
            onChange={(ev) => onChange({ permission: ev.target.value as PermissionLevel })}
          >
            {PERMS.map((l) => (
              <option key={l} value={l}>
                {PERMISSION_LABELS[l]}
              </option>
            ))}
          </select>
        )}
        <button className="icon-btn" title="移出项目组" aria-label="移出项目组" disabled={!canRemove} onClick={onRemove}>
          <X size={15} />
        </button>
      </div>
      {onCoordinator && (
        <div className="prow member-sub">
          <input
            className="input grow"
            placeholder="在这个项目里的职责（可选）：例如「负责后端和数据库」。负责人按职责和专长安排工作"
            value={m.duty ?? ''}
            maxLength={500}
            onChange={(ev) => onChange({ duty: ev.target.value })}
          />
          <label className={`coord-pick ${coordinator ? 'on' : ''}`} title="负责人：选协同方式、安排谁做什么、要不要问你，最后写总结">
            <input type="radio" name="coordinator" checked={Boolean(coordinator)} onChange={onCoordinator} />
            <Crown size={13} />
            负责人
          </label>
        </div>
      )}
    </div>
  );
}

/** 按项目推荐的员工：点一下拉进来 */
function Recommend({ c, employees, onAdd, onHire }: { c: GroupConfig; employees: Employee[]; onAdd: (e: Employee) => void; onHire: () => void }) {
  const groups = useStore((s) => s.groups);
  const [all, setAll] = useState(false);
  // 在同一个项目文件夹的组里干过的也加分
  const sameProject = useMemo(() => {
    const cwd = c.cwd.trim().replace(/[\\/]+$/, '');
    const ids = new Set<string>();
    if (!cwd) return ids;
    for (const g of groups) if (g.cwd.replace(/[\\/]+$/, '') === cwd) for (const m of g.members) if (m.employeeId) ids.add(m.employeeId);
    return ids;
  }, [groups, c.cwd]);
  const ranked = useMemo(() => {
    const inTeam = new Set(c.members.map((m) => m.employeeId).filter((x): x is string => Boolean(x)));
    return rankStaff(employees, `${c.name}\n${c.goal ?? ''}`, { exclude: inTeam, inProject: sameProject });
  }, [employees, c.name, c.goal, c.members, sameProject]);
  const full = c.members.length >= MAX_GROUP_MEMBERS;
  const shown = all ? ranked : ranked.slice(0, 4);
  return (
    <div className="recommend">
      <div className="recommend-head">
        <span className="muted small">
          {ranked.length ? (c.goal?.trim() ? '按项目说明推荐的员工，点一下拉进来' : '公司里的其他员工（写了项目说明会按需要推荐），点一下拉进来') : '公司里的员工都在这个组里了'}
        </span>
        <button className="btn ghost sm add-btn" onClick={onHire} disabled={full}>
          <UserPlus size={14} />
          招聘新员工
        </button>
      </div>
      {shown.length > 0 && (
        <div className="recommend-list">
          {shown.map(({ employee: e, reasons }) => (
            <button key={e.id} className="recommend-item" onClick={() => onAdd(e)} disabled={full} title={full ? `最多 ${MAX_GROUP_MEMBERS} 个成员` : `把${e.name}拉进来`}>
              <EmployeeAvatar e={e} size={26} />
              <span className="recommend-main">
                <b>{e.name}</b>
                <span className="muted small ellipsis">{reasons.length ? reasons.join(' · ') : employeeLine(e)}</span>
              </span>
              <Plus size={14} className="recommend-plus" />
            </button>
          ))}
        </div>
      )}
      {ranked.length > 4 && (
        <button className="link small" onClick={() => setAll(!all)}>
          {all ? '收起' : `还有 ${ranked.length - 4} 位`}
        </button>
      )}
    </div>
  );
}

// ---------------- 表单 ----------------

function GroupForm({
  value: c,
  onChange,
  latest,
  isNew,
  upgraded,
  busy,
  onSubmit,
  onCancel,
}: {
  value: GroupConfig;
  onChange: (c: GroupConfig) => void;
  /** 最新的值（招聘对话框关掉时用） */
  latest: () => GroupConfig;
  isNew?: boolean;
  /** 有规划师和监工之前建的组，表单里已经帮你打开了 */
  upgraded?: boolean;
  /** 组里有任务在做（这时不能保存设置） */
  busy?: boolean;
  onSubmit: (c: GroupConfig) => Promise<void>;
  onCancel?: () => void;
}) {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const employees = useStore((s) => s.employees);
  const meta = useAgentMeta();
  const desktop = bridge?.platform === 'desktop';
  const { style } = c;
  const led = isLedStyle(style);
  const mode = led ? undefined : MODE_MAP[style];
  const [folder, setFolder] = useState<FolderInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [hiring, setHiring] = useState(false);
  const [error, setError] = useState('');
  const byId = useMemo(() => new Map(employees.map((e) => [e.id, e] as const)), [employees]);

  const patch = (p: Partial<GroupConfig>) => {
    onChange({ ...c, ...p });
    setError('');
  };
  const patchReporter = (p: Partial<GroupReporter>) => c.reporter && patch({ reporter: { ...c.reporter, ...p } });

  useEffect(() => {
    const p = c.cwd.trim();
    setFolder(null);
    if (!p) return;
    // 切换项目目录后，不要用上一个目录的 Git 检查结果开启断点。
    let current = true;
    const t = setTimeout(() => {
      void call('inspectFolder', p)
        .then((info) => {
          if (current) setFolder(info);
        })
        .catch(() => undefined);
    }, 300);
    return () => {
      current = false;
      clearTimeout(t);
    };
  }, [c.cwd]);

  const selectStyle = (style: GroupStyle) => {
    if (style === c.style) return;
    const members = fitRoles(style, c.members, employees);
    patch({
      style,
      members,
      ...(desktop && !isLedStyle(style) ? { smartScheduling: undefined, checkpoint: undefined } : {}),
      coordinator: members.some((m) => m.id === c.coordinator) ? c.coordinator : undefined,
      options: Object.fromEntries(groupOptionDefs(style).map((o) => [o.key, c.options[o.key] ?? o.default])),
    });
  };

  /** 换了成员后：预设流程重新分角色，负责人不在了换成第一个 */
  const withMembers = (base: GroupConfig, members: GroupMember[]): GroupConfig => {
    const fitted = isLedStyle(base.style) ? members : fitRoles(base.style, members, employees);
    return { ...base, members: fitted, coordinator: fitted.some((m) => m.id === base.coordinator) ? base.coordinator : fitted[0]?.id };
  };
  const addEmployee = (e: Employee, base: GroupConfig = c) => {
    if (base.members.some((m) => m.employeeId === e.id) || base.members.length >= MAX_GROUP_MEMBERS) return;
    onChange(withMembers(base, [...base.members, memberOf(e)]));
    setError('');
  };
  const removeMember = (id: string) => patch(withMembers(c, c.members.filter((m) => m.id !== id)));
  const setMember = (id: string, p: Partial<GroupMember>) => patch({ members: c.members.map((m) => (m.id === id ? { ...m, ...p } : m)) });

  const hire = () => openEmployeeDialog({ onDone: (e) => addEmployee(e, latest()) });

  const starter = async () => {
    setHiring(true);
    try {
      const added = await hireStarterTeam();
      const base = latest();
      const next = withMembers(base, [...base.members, ...added].slice(0, MAX_GROUP_MEMBERS));
      onChange(base.members.length ? next : { ...next, coordinator: added[0]?.id });
      toast('招好了三位员工：统筹、开发、审查', 'success', { detail: '已经拉进这个项目组，可以在「员工」栏里改他们的资料' });
    } catch (err) {
      setError(`招聘失败：${cleanError(err)}`);
    } finally {
      setHiring(false);
    }
  };

  /** 成员用的 agent（跟着员工走） */
  const memberAgents: AgentId[] = useMemo(() => c.members.map((m) => (m.employeeId ? (byId.get(m.employeeId)?.agent ?? m.agent) : m.agent)), [c.members, byId]);
  const reviewers = employees.filter(
    (e) => ['claude', 'codex', 'mock'].includes(e.agent) && !c.members.some((m) => m.employeeId === e.id),
  );
  const reviewer = reviewers.find((e) => e.id === c.reviewerId);
  const canCheckpoint = isGitRoot(folder) && folder?.head !== null;

  /** 组里用到的所有 agent：成员、汇报员、规划师、监工、独立审查员 */
  const usedAgents: AgentId[] = useMemo(
    () => [
      ...memberAgents,
      ...(c.reporter ? [c.reporter.agent] : []),
      ...(c.planner ? [c.planner.agent] : []),
      ...(c.supervisor ? [c.supervisor.agent] : []),
      ...(reviewer ? [reviewer.agent] : []),
    ],
    [memberAgents, c.reporter, c.planner, c.supervisor, reviewer],
  );

  const choices: AgentId[] = useMemo(() => {
    const list: AgentId[] = addedAgentIds(settings, false);
    if (settings?.showMockAgent || usedAgents.includes('mock')) list.push('mock');
    // 旧设置里可能有已经删掉或者还没添加的 agent，留在列表里好让你看到并换掉
    for (const a of usedAgents) if (!list.includes(a)) list.push(a);
    return list;
  }, [settings, usedAgents]);

  const oversightFallback = useMemo(() => {
    const o = defaultOversight();
    return { planner: o.planner.agent, supervisor: o.supervisor.agent };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, settings]);

  const coordId = c.members.some((m) => m.id === c.coordinator) ? c.coordinator : c.members[0]?.id;
  const git = folder?.exists && folder.isDir ? folder.isGit : undefined;
  const usable = feasibleStyles(c.members, { commands: c.options, git });
  const blocker = mode ? styleBlocker(mode, c.members, { commands: c.options, git }) : undefined;

  const warnings = useMemo(() => {
    const out: { level: 'warn' | 'error'; text: string; action?: { label: string; run: () => void } }[] = [];
    for (const id of new Set(usedAgents)) {
      const m = meta(id);
      if (!isAddedAgent(settings, id)) {
        out.push({ level: 'error', text: isNativeAgent(id) ? `${m.name} 还没有添加：先添加它，或者换一个 agent` : `「${m.name}」已经被删除，请换一个 agent` });
        continue;
      }
      const s = agents?.find((a) => a.id === id);
      if (!s) continue;
      const reserve = c.smartScheduling && c.style === 'auto' && ![memberAgents[c.members.findIndex(m => m.id === coordId)],
        reviewer?.agent, c.reporter?.agent, c.planner?.agent, c.supervisor?.agent].includes(id);
      if (!s.installed) out.push({ level: reserve ? 'warn' : 'error', text: isNativeAgent(id) ? `${m.name} 未安装：可以在「设置 → Agent 管理」一键安装` : `${m.name} 现在用不了：${s.detail ?? '启动失败'}` });
      else if (s.loggedIn === false)
        out.push({ level: 'warn', text: `${m.name} 尚未登录：先登录一次，或者填 API Key`, action: { label: '登录与 API', run: () => openAuthDialog(id) } });
    }
    if (desktop && c.reviewerId && !reviewer) {
      out.push({ level: 'error', text: '独立审查员已入组、离职或不支持只读审查，请重新选择或取消审查。' });
    }
    if (desktop && led && c.checkpoint && !canCheckpoint) {
      out.push({ level: 'error', text: '尚未确认项目是已有提交的 Git 根目录。请核对项目文件夹，或关闭分派断点。' });
    }
    const gone = c.members.filter((m) => m.employeeId && !byId.has(m.employeeId));
    if (gone.length) out.push({ level: 'error', text: `有 ${gone.length} 个成员对应的员工已经不在了（可能被解聘了），请把他们移出` });
    if (mode) {
      for (const r of mode.roles) {
        const holders = c.members.filter((m) => m.role === r.key);
        const n = holders.length;
        if (n < r.min || n > r.max)
          out.push({ level: 'error', text: `「${mode.name}」的「${r.label}」要 ${r.min === r.max ? r.min : `${r.min}–${r.max}`} 个，现在 ${n} 个` });
        if (roleNeedsEdit(r) && holders.some((m) => m.permission === 'read')) out.push({ level: 'warn', text: `「${r.label}」要改文件，但有人在这个项目里的权限是「只读」` });
      }
      const idle = c.members.filter((m) => !m.role);
      if (idle.length) out.push({ level: 'error', text: `有 ${idle.length} 个成员在「${mode.name}」里没有角色：给他们选一个，或者移出` });
    }
    if (c.members.some((m) => m.permission === 'full'))
      out.push({ level: 'warn', text: '有成员设置为「完全自主」：会跳过所有确认和沙箱，可执行任意命令。请只在可回滚的环境中使用。' });
    if (folder && folder.exists && folder.isDir && !folder.isGit && mode?.git === 'required')
      out.push({ level: 'warn', text: `「${mode.name}」需要 git 仓库，每个任务开始时会询问是否初始化。` });
    return out;
  }, [c, coordId, memberAgents, reviewer, desktop, led, canCheckpoint, usedAgents, agents, settings, meta, folder, mode, byId]);

  const noAgentAdded = addedAgentIds(settings, false).length === 0 && !settings?.showMockAgent;
  const canSave = !saving && !busy && c.name.trim() && c.cwd.trim() && c.members.length > 0 && !warnings.some((w) => w.level === 'error');

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      await onSubmit({ ...c, name: c.name.trim(), cwd: c.cwd.trim(), goal: c.goal?.trim() || undefined, coordinator: coordId });
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  const pickFolder = async () => {
    const p = await bridge?.pickFolder(c.cwd || undefined);
    if (p) patch({ cwd: p });
  };

  const build = MODES.filter((m) => m.category === 'build');
  const think = MODES.filter((m) => m.category === 'think');
  const ledCard = (style: 'smart' | 'auto') => {
    const info = style === 'smart' ? SMART_STYLE : AUTO_STYLE;
    return (
      <button className={`mode-card ${c.style === style ? 'selected' : ''}`} onClick={() => selectStyle(style)}>
        <span className="mode-card-icon">{style === 'smart' ? <Wand2 size={18} strokeWidth={1.8} /> : <Sparkles size={18} strokeWidth={1.8} />}</span>
        <span className="mode-card-name">{info.name}</span>
        <span className="mode-card-short">{info.short}</span>
        {style === 'smart' && <span className="mode-tag rec">推荐</span>}
      </button>
    );
  };

  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-header">
          <h1>{isNew ? '新建项目组' : '项目组设置'}</h1>
          <p className="muted">
            {isNew
              ? '一个项目组对应一个项目：从公司里挑几位员工进组，在组里交代任务、随时插话。每个任务怎么协作可以交给负责人按需要选，也可以自己定；做完后员工各自总结经验，越干越熟练。'
              : '改完保存后，下一个任务按新设置来。成员在这个项目里的会话会保留（换了 agent 的员工重新开始）。'}
          </p>
        </header>

        {noAgentAdded && (
          <div className="banner warn">
            <TriangleAlert size={16} />
            <div>
              还没有添加 agent。员工要用 agent 干活，先添加（能自动找到本机装好的，没装的可以一键安装）：
              <button className="btn sm primary banner-btn" onClick={() => openAddAgent('local')}>
                添加 agent
              </button>
              <div className="banner-more">也可以在「设置 → 常规」里开启「演示 Agent」离线体验项目组。</div>
            </div>
          </div>
        )}
        {busy && (
          <div className="banner warn">
            <TriangleAlert size={16} />
            <div>组里有任务在做。等它做完或者先停止，才能保存设置。</div>
          </div>
        )}
        {upgraded && (
          <div className="banner info">
            <Sparkles size={16} />
            <div>这个项目组是在有「规划师和监工」之前建的：下面已经帮你打开了，保存后从下一个任务开始生效。不想要可以关掉再保存。</div>
          </div>
        )}

        <section className="card">
          <div className="card-title">
            <span className="step">1</span>名字和项目
          </div>
          <input className="input" placeholder="项目组的名字，例如「官网改版」" value={c.name} maxLength={60} onChange={(e) => patch({ name: e.target.value })} />
          <div className="row">
            <input
              className="input grow mono"
              placeholder="项目文件夹：成员在这里读写代码，例如 /home/me/my-project"
              value={c.cwd}
              onChange={(e) => patch({ cwd: e.target.value })}
              spellCheck={false}
            />
            {bridge?.platform === 'desktop' && (
              <button className="btn" onClick={() => void pickFolder()}>
                <FolderOpen size={15} />
                选择…
              </button>
            )}
          </div>
          <FolderLine folder={folder} mode={mode ?? { git: 'preferred', writes: true }} />
          <textarea
            className="input textarea"
            rows={3}
            placeholder="项目说明（可选）：项目背景、要做什么、约定和注意事项——每个成员干活前都会看到，也用来推荐合适的员工"
            value={c.goal ?? ''}
            maxLength={4000}
            onChange={(e) => patch({ goal: e.target.value })}
          />
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">2</span>成员
            <span className="muted small card-title-note">
              {c.members.length} / {MAX_GROUP_MEMBERS}
            </span>
          </div>
          {employees.length === 0 && c.members.length === 0 ? (
            <div className="banner info">
              <UsersRound size={16} />
              <div>
                公司里还没有员工。员工用 agent 干活，可以在各个项目组里复用，做完任务会自己总结经验、越来越熟练。
                <div className="row banner-actions">
                  <button className="btn sm primary" onClick={() => void starter()} disabled={hiring}>
                    {hiring ? <Spinner size={13} /> : <UsersRound size={14} />}
                    一键招聘三位（统筹、开发、审查）
                  </button>
                  <button className="btn sm" onClick={hire}>
                    <UserPlus size={14} />
                    自己招聘
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {c.members.length > 0 ? (
                <div className="members">
                  {c.members.map((m) => (
                    <MemberRow
                      key={m.id}
                      member={m}
                      employee={m.employeeId ? byId.get(m.employeeId) : undefined}
                      mode={mode}
                      coordinator={!mode && m.id === coordId}
                      canRemove={c.members.length > 1}
                      onChange={(p) => setMember(m.id, p)}
                      onRemove={() => removeMember(m.id)}
                      onCoordinator={mode ? undefined : () => patch({ coordinator: m.id })}
                    />
                  ))}
                </div>
              ) : (
                <div className="muted small">还没有成员：从下面挑几位员工拉进来。</div>
              )}
              <Recommend c={c} employees={employees} onAdd={(e) => addEmployee(e)} onHire={hire} />
              <div className="hint muted">
                {mode
                  ? `「${mode.name}」里每人担任一个角色（按专长分好了，可以改）；权限是他在这个项目里的。`
                  : '负责人每个任务开工前选协同方式、之后安排谁做什么；它做决定时只读，被安排干活时按自己在这个项目里的权限来。'}
              </div>
            </>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">3</span>协同方式
          </div>
          <div className="mode-group-label">交给负责人</div>
          <div className="mode-grid">
            {ledCard('smart')}
            {ledCard('auto')}
          </div>
          <div className="mode-group-label">固定用一种预设流程 · 动手干活（每个任务按流程完整跑一遍）</div>
          <div className="mode-grid">
            {build.map((m) => (
              <ModeCard key={m.id} mode={m} selected={m.id === c.style} onSelect={() => selectStyle(m.id)} />
            ))}
          </div>
          <div className="mode-group-label">固定用一种预设流程 · 动脑讨论（只读，不改文件）</div>
          <div className="mode-grid">
            {think.map((m) => (
              <ModeCard key={m.id} mode={m} selected={m.id === c.style} onSelect={() => selectStyle(m.id)} />
            ))}
          </div>
          <div className="mode-detail">
            <div className="mode-detail-title">
              {mode ? <ModeIcon mode={mode.id} size={18} /> : c.style === 'smart' ? <Wand2 size={18} /> : <Sparkles size={18} />}
              {styleName(c.style)}
            </div>
            <p>{mode ? mode.description : c.style === 'smart' ? SMART_STYLE.description : AUTO_STYLE.description}</p>
            {c.style === 'smart' && (
              <p className="small">
                按现在的成员，负责人能选：{usable.map((s) => styleName(s)).join('、')}。
                {usable.length < MODES.length + 1 && <span className="muted">其余的人手、权限不够或者缺测试命令（拉更多员工、在下面「选项」里填测试命令就能用）。</span>}
              </p>
            )}
            {blocker && blocker.code !== 'git' && <p className="small warn-text">{blocker.text}</p>}
            <p className="muted small">设计参考：{mode ? mode.inspiredBy : c.style === 'smart' ? SMART_STYLE.inspiredBy : AUTO_STYLE.inspiredBy}</p>
            <p className="muted small">不管选哪种，发消息时都可以给这一个任务另外指定协同方式。</p>
          </div>
          {desktop && led && (
            <>
              <div className="mode-group-label">自主协同选项（智能选择时，仅在选中自主协同时生效）</div>
              <div className="options">
                <div className="option">
                  <Toggle checked={!!c.smartScheduling} onChange={(smartScheduling) => patch({ smartScheduling })}>
                    智能调度
                  </Toggle>
                  <div className="hint muted">负责人分派工作时，在权限相同的成员中按专长和可用性调整人选。</div>
                </div>
                <div className="option">
                  <Toggle checked={!!c.checkpoint} disabled={!canCheckpoint && !c.checkpoint} onChange={(checkpoint) => patch({ checkpoint })}>
                    保存分派断点，手动恢复
                  </Toggle>
                  <div className="hint muted">
                    仅为手动发起的任务保存当前分派批次，项目须是已有提交、无子模块的 Git 根目录。中断后可在本机手动恢复，只做待执行项，做完就停止。
                  </div>
                </div>
              </div>
            </>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">4</span>规划师和监工
          </div>
          <OversightFields
            planner={c.planner}
            supervisor={c.supervisor}
            choices={choices}
            fallback={oversightFallback}
            workers={memberAgents}
            style={c.style}
            onPlanner={(planner) => patch({ planner })}
            onSupervisor={(supervisor) => patch({ supervisor })}
          />
          {desktop && (
            <div className="option">
              <label className="option-label" htmlFor="group-reviewer">独立审查员（可选）</label>
              <select
                id="group-reviewer"
                className="input select"
                value={c.reviewerId ?? ''}
                onChange={(e) => patch({ reviewerId: e.target.value || undefined })}
              >
                <option value="">不安排独立审查</option>
                {c.reviewerId && !reviewer && <option value={c.reviewerId} disabled>原审查员不可用，请重新选择</option>}
                {reviewers.map((e) => (
                  <option key={e.id} value={e.id}>{e.name} · {meta(e.agent).name}</option>
                ))}
              </select>
              <div className="hint muted">审查员只读，不参与实现。仅可选组外的 Claude、Codex 或演示员工。请在监工或流程中配置可信的验证命令；缺少本次改动或有效验证记录时，结果为「待核对」。</div>
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">5</span>汇报员
          </div>
          <Toggle
            checked={Boolean(c.reporter)}
            onChange={(on) => patch({ reporter: on ? { agent: memberAgents[0] ?? choices[0] ?? 'mock', onStep: true, everyMin: 10 } : null })}
          >
            安排一个汇报员，随时向你汇报进展
          </Toggle>
          <div className="hint muted">
            汇报员不干活（只读），只盯着组里的动静：每完成一步、定时、任务结束时用几句话告诉你做到哪了、有没有问题、要不要你做什么；窗口不在前台时弹系统通知。也可以随时 @汇报员 问它。
          </div>
          {c.reporter && (
            <>
              <div className="prow">
                <AgentAvatar agent={c.reporter.agent} size={26} />
                <AgentSelect value={c.reporter.agent} choices={choices} onChange={(agent) => patchReporter({ agent, model: undefined })} />
                <input
                  className="input model"
                  placeholder={meta(c.reporter.agent).modelHint ? `模型：${meta(c.reporter.agent).modelHint}` : '模型（默认；汇报用便宜快速的就够）'}
                  value={c.reporter.model ?? ''}
                  onChange={(e) => patchReporter({ model: e.target.value })}
                  disabled={c.reporter.agent === 'mock'}
                  spellCheck={false}
                />
                <span className="perm-fixed" title={PERMISSION_HELP.read}>
                  {PERMISSION_LABELS.read}
                </span>
              </div>
              <div className="options">
                <div className="option">
                  <Toggle checked={c.reporter.onStep} onChange={(onStep) => patchReporter({ onStep })}>
                    每完成一步汇报一次
                  </Toggle>
                  <div className="hint muted">挨得近的几步合并成一次（至少隔 30 秒）</div>
                </div>
                <div className="option">
                  <label className="option-label">定时汇报（分钟）</label>
                  <input
                    className="input num"
                    type="number"
                    min={0}
                    max={120}
                    value={String(c.reporter.everyMin)}
                    onChange={(e) => patchReporter({ everyMin: Math.max(0, Math.min(120, Math.round(Number(e.target.value) || 0))) })}
                  />
                  <div className="hint muted">干活时每隔多久汇报一次（某一步做得很久时有用），0 表示不定时</div>
                </div>
              </div>
            </>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span className="step">6</span>选项
          </div>
          <div className="options">
            {groupOptionDefs(c.style).map((o) => (
              <OptionField key={o.key} def={o} value={c.options[o.key]} onChange={(v) => patch({ options: { ...c.options, [o.key]: v } })} />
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
          <span className="muted small">{isNew ? '建好后在组里说要做什么就开始干活' : ''}</span>
          <div className="row end">
            {onCancel && (
              <button className="btn" onClick={onCancel} disabled={saving}>
                取消
              </button>
            )}
            <button className="btn primary lg" disabled={!canSave} onClick={() => void submit()}>
              {saving ? <Spinner size={16} /> : isNew ? <UsersRound size={16} /> : <Save size={16} />}
              {isNew ? '建立项目组' : '保存设置'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
