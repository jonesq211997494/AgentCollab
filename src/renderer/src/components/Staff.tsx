// 「员工」栏：公司的 AI 员工。左边是名单（招聘新员工），右边是选中的员工的档案：资料、所在项目组、技能和等级、学到的经验。
// 员工在各个项目组里复用；每做完一个任务自己总结经验（练到的技能经验值加一、记下以后用得上的门道），慢慢成为某个方向的专家，
// 负责人安排工作、选协同方式时会看各人的专长。经验由员工自己记，你在这里浏览、修改、删除，不用自己写。
import { BriefcaseBusiness, Check, FolderOpen, GraduationCap, Lightbulb, Pencil, Search, Trash2, UserPlus, UsersRound, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { folderName } from '../../../shared/memory';
import { SKILL_LEVELS, STAFF_LIMITS, focusOf, nextLevel, skillLevel, topSkills } from '../../../shared/staff';
import type { AgentId, Employee, EmployeeSkill, KnowledgeNote } from '../../../shared/types';
import { cleanError } from '../api';
import { wbHireTeamPreset } from '../workbenchApi';
import {
  addToGroup,
  addedAgentIds,
  closeEmployeeDialog,
  defaultStaffAgent,
  askConfirm,
  fireEmployee,
  hireEmployee,
  hireStarterTeam,
  openEmployeeDialog,
  openGroup,
  openSettings,
  removeEmployeeNote,
  saveEmployeeNote,
  selectEmployee,
  toast,
  updateEmployee,
  useStore,
  type EmployeeDialogState,
} from '../store';
import { AgentSelect } from './AgentSelect';
import { AgentAvatar, EmptyState, SideHead, Modal, Spinner, fmtTime, relTime, useAgentMeta, useNow } from './ui';

// ---------------- 头像 ----------------

const PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#d97706', '#ef4444', '#8b5cf6', '#db2777', '#0d9488', '#ea580c', '#64748b'];

function colorOf(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** 员工的头像：名字的第一个字，右下角是他用的 agent */
export function EmployeeAvatar({ e, size = 28, badge = true }: { e: Pick<Employee, 'id' | 'name' | 'agent'>; size?: number; badge?: boolean }) {
  const meta = useAgentMeta();
  const first = [...e.name.trim()][0] ?? '?';
  return (
    <span className="emp-avatar" style={{ width: size, height: size }} title={`${e.name}（用 ${meta(e.agent).name} 干活）`}>
      <span className="emp-face" style={{ background: colorOf(e.id), fontSize: Math.round(size * 0.44) }}>
        {first}
      </span>
      {badge && size >= 22 && (
        <span className="emp-badge">
          <AgentAvatar agent={e.agent} size={Math.max(12, Math.round(size * 0.45))} />
        </span>
      )}
    </span>
  );
}

/** 一句话说清楚这个员工：岗位、主攻或者最强的技能 */
export function employeeLine(e: Pick<Employee, 'title' | 'focus' | 'skills'>): string {
  const f = focusOf(e);
  const top = topSkills(e.skills, 1)[0];
  const parts = [e.title?.trim(), f ? `主攻${f.text}` : top ? `${top.name}${skillLevel(top.xp).label}` : ''].filter(Boolean);
  return parts.join(' · ') || '新人';
}

/** 技能的等级标签 */
export function SkillBadge({ s, short }: { s: EmployeeSkill; short?: boolean }) {
  const lv = skillLevel(s.xp);
  const next = nextLevel(s.xp);
  return (
    <span className={`skill-badge ${lv.key}`} title={`${s.name}：${lv.label}，做过 ${s.xp} 个任务${next ? `，再做 ${next.need} 个升到${next.label}` : ''}`}>
      {short ? s.name : `${s.name} · ${lv.label}`}
    </span>
  );
}

// ---------------- 侧栏 ----------------

function matches(e: Employee, q: string): boolean {
  if (!q) return true;
  const hay = [e.name, e.title ?? '', e.focus ?? '', e.intro ?? '', ...e.skills.map((s) => s.name)].join('\n').toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function StaffSidebar() {
  const employees = useStore((s) => s.employees);
  const selected = useStore((s) => s.staffSelected);
  const groups = useStore((s) => s.groups);
  const [q, setQ] = useState('');
  const list = useMemo(() => employees.filter((e) => matches(e, q.trim())), [employees, q]);
  const current = employees.some((e) => e.id === selected) ? selected : employees[0]?.id;

  return (
    <aside className="sidebar">
      <SideHead title="员工" count={employees.length}>
        <button className="btn sm" onClick={() => openEmployeeDialog({})}>
          <UserPlus size={14} />
          招聘员工
        </button>
      </SideHead>

      {employees.length > 6 && (
        <div className="search side-search">
          <Search size={14} />
          <input className="input" placeholder="搜名字、岗位、技能" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}

      <nav className="run-list">
        {employees.length === 0 && <div className="side-empty">还没有员工</div>}
        {employees.length > 0 && list.length === 0 && <div className="side-empty">没有符合条件的。</div>}
        {list.map((e) => {
          const teams = groups.filter((g) => g.members.some((m) => m.employeeId === e.id)).length;
          return (
            <button key={e.id} className={`run-item staff-item ${current === e.id ? 'active' : ''}`} onClick={() => selectEmployee(e.id)} title={e.name}>
              <EmployeeAvatar e={e} size={30} />
              <span className="run-item-main">
                <span className="run-item-title">{e.name}</span>
                <span className="run-item-meta ellipsis">{employeeLine(e)}</span>
              </span>
              <span className="staff-item-side" title={`参与过 ${e.tasks} 个任务${teams ? `，在 ${teams} 个项目组里` : ''}`}>
                {e.tasks}
                <span className="muted"> 个任务</span>
              </span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

// ---------------- 档案 ----------------

export function StaffPage() {
  const employees = useStore((s) => s.employees);
  const selected = useStore((s) => s.staffSelected);
  const e = employees.find((x) => x.id === selected) ?? employees[0];
  if (!e) return <StaffEmpty />;
  return <EmployeeProfile key={e.id} e={e} />;
}

function StaffEmpty() {
  const [hiring, setHiring] = useState(false);
  const starter = async () => {
    setHiring(true);
    try {
      const members = await hireStarterTeam();
      if (members[0]?.employeeId) selectEmployee(members[0].employeeId);
      toast('招好了三位员工：统筹、开发、审查', 'success', { detail: '可以在资料里改名字、岗位和用的 agent' });
    } catch (err) {
      toast(`招聘失败：${cleanError(err)}`, 'error');
    } finally {
      setHiring(false);
    }
  };
  const starterResearch = async () => {
    setHiring(true);
    try {
      const added = await wbHireTeamPreset('research');
      if (added[0]?.id) selectEmployee(added[0].id);
      toast(`招好了科研写作小队：${added.map((x) => x.name).join('、')}`, 'success', { detail: '审稿人适合绑定只读评审节点（如 Cage-Claude）' });
    } catch (err) {
      toast(`招聘失败：${cleanError(err)}`, 'error');
    } finally {
      setHiring(false);
    }
  };
  return (
    <div className="page empty-page">
      <EmptyState
        className="staff-empty"
        icon={<BriefcaseBusiness size={22} />}
        title="公司里还没有员工"
        actions={
          <>
            <button className="btn primary" onClick={() => openEmployeeDialog({})}>
              <UserPlus size={15} />
              招聘员工
            </button>
            <button className="btn" onClick={() => void starter()} disabled={hiring}>
              {hiring ? <Spinner size={14} /> : <UsersRound size={15} />}
              招聘研发小队
            </button>
            <button className="btn" onClick={() => void starterResearch()} disabled={hiring}>
              {hiring ? <Spinner size={14} /> : <GraduationCap size={15} />}
              招聘科研写作小队
            </button>
          </>
        }
      >
        每位员工用一个 agent 干活，可以在各个项目组里复用，做完任务会自己总结经验、越干越熟练。
      </EmptyState>
    </div>
  );
}

function EmployeeProfile({ e }: { e: Employee }) {
  const meta = useAgentMeta();
  const groups = useStore((s) => s.groups);
  const learnOff = useStore((s) => s.settings?.growth.learn === false);
  const now = useNow(true, 60_000);
  const mine = groups.filter((g) => g.members.some((m) => m.employeeId === e.id));
  const others = groups.filter((g) => !mine.includes(g));
  const f = focusOf(e);
  const [inviting, setInviting] = useState(false);

  const fire = async () => {
    if (mine.length) {
      toast(`${e.name}还在这些项目组里：${mine.map((g) => `「${g.name}」`).join('、')}`, 'warn', { detail: '先在项目组里把他移出，再解聘' });
      return;
    }
    if (!(await askConfirm({ title: `解聘${e.name}？`, body: `他的技能和 ${e.notes.length} 条经验会一起删掉，不能恢复。`, confirmText: '解聘', danger: true }))) return;
    try {
      await fireEmployee(e.id);
      toast(`已解聘${e.name}`, 'success');
    } catch (err) {
      toast(`没解聘成：${cleanError(err)}`, 'error');
    }
  };

  const invite = async (groupId: string) => {
    const g = groups.find((x) => x.id === groupId);
    if (!g) return;
    setInviting(true);
    try {
      await addToGroup(groupId, [e.id]);
      toast(`已把${e.name}拉进「${g.name}」`, 'success', { detail: '下一个任务起参与', action: () => openGroup(groupId) });
    } catch (err) {
      toast(`没拉进去：${cleanError(err)}`, 'error');
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="page staff-page">
      <div className="page-inner">
        <header className="staff-head">
          <EmployeeAvatar e={e} size={56} />
          <div className="staff-head-main">
            <h1>{e.name}</h1>
            <div className="staff-head-sub">
              {e.title && <span className="staff-title">{e.title}</span>}
              {f && (
                <span className="chip accent" title={f.auto ? '没定主攻方向：按练得最多的技能自动定的' : '主攻方向'}>
                  主攻：{f.text}
                  {f.auto ? '（自动）' : ''}
                </span>
              )}
              <span className="staff-agent">
                <AgentAvatar agent={e.agent} size={16} />
                {meta(e.agent).name}
                {e.model ? ` · ${e.model}` : ''}
              </span>
            </div>
            <div className="muted small">
              参与过 {e.tasks} 个任务 · {e.skills.length} 项技能 · {e.notes.length} 条经验
              {e.lastWorkAt ? ` · 最近干活 ${relTime(e.lastWorkAt, now)}` : ''} · {new Date(e.createdAt).toLocaleDateString()} 入职
            </div>
          </div>
          <div className="row staff-actions">
            <button className="btn" onClick={() => openEmployeeDialog({ id: e.id })}>
              <Pencil size={14} />
              编辑资料
            </button>
            <button className="icon-btn" title={mine.length ? '还在项目组里，先移出才能解聘' : '解聘'} aria-label={mine.length ? '还在项目组里，先移出才能解聘' : '解聘'} onClick={() => void fire()}>
              <Trash2 size={15} />
            </button>
          </div>
        </header>

        {e.intro && <p className="staff-intro">{e.intro}</p>}

        {learnOff && (
          <div className="banner info">
            <Lightbulb size={16} />
            <div>
              「任务结束后总结经验」现在是关着的：员工照样干活、记任务数，但不会再学到新东西。
              <button className="btn sm banner-btn" onClick={() => openSettings('general')}>
                去打开
              </button>
            </div>
          </div>
        )}

        <section className="card">
          <div className="card-title">
            <UsersRound size={15} />
            所在项目组
          </div>
          {mine.length ? (
            <div className="staff-groups">
              {mine.map((g) => {
                const m = g.members.find((x) => x.employeeId === e.id);
                return (
                  <button key={g.id} className="chip-pick" onClick={() => openGroup(g.id)} title={`打开「${g.name}」`}>
                    {g.name}
                    {g.status !== 'idle' && <span className="muted">（{g.status === 'waiting' ? '等你回复' : '干活中'}）</span>}
                    {m && m.name !== e.name ? <span className="muted"> · {m.name}</span> : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="muted small">还没进任何项目组。哪个项目需要他，就把他拉进那个项目组。</div>
          )}
          {others.length > 0 && (
            <div className="row">
              <select
                className="input select staff-invite"
                value=""
                disabled={inviting}
                onChange={(ev) => ev.target.value && void invite(ev.target.value)}
                aria-label="拉进项目组"
              >
                <option value="">拉进项目组…</option>
                {others.map((g) => (
                  <option key={g.id} value={g.id} disabled={g.status !== 'idle'}>
                    {g.name}
                    {g.status !== 'idle' ? '（有任务在做，等做完再拉）' : ''}
                  </option>
                ))}
              </select>
              {inviting && <Spinner size={14} />}
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <GraduationCap size={15} />
            技能
            <span className="muted small card-title-note">用一项技能做完一个任务，经验值加一：{SKILL_LEVELS.map((l) => `${l.label}${l.min ? ` ${l.min}` : ''}`).join(' → ')}</span>
          </div>
          <SkillList skills={e.skills} />
        </section>

        <section className="card">
          <div className="card-title">
            <Lightbulb size={15} />
            经验
            <span className="muted small card-title-note">
              {e.notes.length} / {STAFF_LIMITS.notes}
            </span>
          </div>
          <NotesList e={e} />
        </section>
      </div>
    </div>
  );
}

function SkillList({ skills }: { skills: EmployeeSkill[] }) {
  const list = topSkills(skills, skills.length);
  if (!list.length) return <div className="muted small">还没有练过的技能。做完任务后他会总结这次练到了哪些技能，做得越多等级越高。</div>;
  return (
    <div className="skill-list">
      {list.map((s) => {
        const lv = skillLevel(s.xp);
        const next = nextLevel(s.xp);
        const pct = next ? Math.round(((s.xp - lv.min) / (s.xp + next.need - lv.min)) * 100) : 100;
        return (
          <div className="skill-row" key={s.name}>
            <span className="skill-name">{s.name}</span>
            <span className={`skill-badge ${lv.key}`}>{lv.label}</span>
            <span className="progress skill-progress" title={next ? `再做 ${next.need} 个任务升到${next.label}` : '已经是最高级'}>
              <span className="progress-track">
                <span className={`progress-fill ${lv.key}`} style={{ width: `${pct}%` }} />
              </span>
            </span>
            <span className="muted small skill-xp">
              {s.xp} 个任务{next ? ` · 再 ${next.need} 个升${next.label}` : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ---------------- 经验 ----------------

function NotesList({ e }: { e: Employee }) {
  const [q, setQ] = useState('');
  const [skill, setSkill] = useState('');
  const [editing, setEditing] = useState<string>();
  const skills = useMemo(() => [...new Set(e.notes.map((k) => k.skill).filter((x): x is string => Boolean(x)))], [e.notes]);
  const list = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return [...e.notes]
      .filter((k) => (!skill || k.skill === skill) && words.every((w) => `${k.id} ${k.text} ${k.skill ?? ''}`.toLowerCase().includes(w)))
      .sort((a, b) => b.helped - a.helped || b.updatedAt - a.updatedAt);
  }, [e.notes, q, skill]);

  if (!e.notes.length)
    return (
      <div className="muted small">
        还没有记下经验。每做完一个任务，他会回顾一下，把以后用得上的门道记在这里（每次最多 3 条）；之后干相关的活会带着。你可以修改或删除，不用自己写。
      </div>
    );
  return (
    <>
      {e.notes.length > 4 && (
        <div className="memory-toolbar">
          <div className="search">
            <Search size={14} />
            <input className="input" placeholder="搜索经验" value={q} onChange={(ev) => setQ(ev.target.value)} />
          </div>
          {skills.length > 1 && (
            <select className="input select memory-sort" value={skill} onChange={(ev) => setSkill(ev.target.value)} aria-label="按技能筛选">
              <option value="">全部技能</option>
              {skills.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {list.length === 0 ? (
        <div className="memory-none muted">没有符合条件的。</div>
      ) : (
        <div className="lesson-list">
          {list.map((k) =>
            editing === k.id ? (
              <NoteEditor key={k.id} e={e} k={k} onDone={() => setEditing(undefined)} />
            ) : (
              <NoteCard key={k.id} e={e} k={k} onEdit={() => setEditing(k.id)} />
            ),
          )}
        </div>
      )}
    </>
  );
}

function NoteCard({ e, k, onEdit }: { e: Employee; k: KnowledgeNote; onEdit: () => void }) {
  const [confirmDel, setConfirmDel] = useState(false);
  return (
    <article className="lesson-card note-card">
      <div className="lesson-head">
        <span className="lesson-id">{k.id}</span>
        {k.skill && <span className="chip accent">{k.skill}</span>}
        <span className="chip tag" title={k.project}>
          {k.scope === 'project' && k.project ? (
            <>
              <FolderOpen size={11} />
              &nbsp;只在 {folderName(k.project)}
            </>
          ) : (
            '各个项目通用'
          )}
        </span>
        {k.helped > 0 && (
          <span className="chip on" title="总结经验时他说这条帮上了忙">
            帮上忙 {k.helped} 次
          </span>
        )}
        <div className="lesson-actions">
          <button className="btn ghost xs" title="修改" aria-label="修改" onClick={onEdit}>
            <Pencil size={14} />
          </button>
          {confirmDel ? (
            <span className="confirm-inline">
              <button className="btn xs danger-outline" onClick={() => void removeEmployeeNote(e.id, k.id)}>
                删除
              </button>
              <button className="btn ghost xs" onClick={() => setConfirmDel(false)}>
                取消
              </button>
            </span>
          ) : (
            <button className="btn ghost xs" title="删除" aria-label="删除" onClick={() => setConfirmDel(true)}>
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="lesson-text">{k.text}</div>
      <div className="lesson-meta">
        <span className="lesson-stats">
          带着干活 {k.uses} 次{k.lastUsedAt ? `（最近 ${relTime(k.lastUsedAt)}）` : ''}
        </span>
        {k.source && (
          <span className="lesson-source">
            · 学自「{k.source.group}」的任务「{k.source.task}」 · {fmtTime(k.source.ts)}
          </span>
        )}
      </div>
    </article>
  );
}

function NoteEditor({ e, k, onDone }: { e: Employee; k: KnowledgeNote; onDone: () => void }) {
  const groups = useStore((s) => s.groups);
  const [text, setText] = useState(k.text);
  const [skill, setSkill] = useState(k.skill ?? '');
  const [scope, setScope] = useState(k.scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 只在某个项目里适用：原来记着的项目，没有就用学到它的那个项目组的文件夹
  const project = k.project ?? groups.find((g) => g.id === k.source?.groupId)?.cwd;
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await saveEmployeeNote(e.id, k.id, { text, skill, scope, ...(scope === 'project' && project ? { project } : {}) });
      onDone();
    } catch (err) {
      setError(cleanError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="lesson-card note-card editing">
      <div className="lesson-head">
        <span className="lesson-id">{k.id}</span>
        <b className="small">修改这条经验</b>
      </div>
      <textarea className="input textarea" rows={3} maxLength={STAFF_LIMITS.note} value={text} onChange={(ev) => setText(ev.target.value)} />
      <div className="row note-edit-row">
        <input
          className="input"
          list={`skills-${e.id}`}
          placeholder="属于哪项技能（可选）"
          maxLength={STAFF_LIMITS.skill}
          value={skill}
          onChange={(ev) => setSkill(ev.target.value)}
        />
        <datalist id={`skills-${e.id}`}>
          {e.skills.map((s) => (
            <option key={s.name} value={s.name} />
          ))}
        </datalist>
        <select className="input select" value={scope} onChange={(ev) => setScope(ev.target.value as KnowledgeNote['scope'])} aria-label="适用范围">
          <option value="global">各个项目通用</option>
          <option value="project" disabled={!project}>
            {project ? `只在 ${folderName(project)}` : '只在某个项目（不知道是哪个）'}
          </option>
        </select>
      </div>
      <div className="row end">
        {error && <span className="form-error">{error}</span>}
        <button className="btn sm" onClick={onDone} disabled={busy}>
          取消
        </button>
        <button className="btn sm primary" onClick={() => void save()} disabled={busy || !text.trim()}>
          {busy ? <Spinner size={13} /> : <Check size={13} />}
          保存
        </button>
      </div>
    </article>
  );
}

// ---------------- 招聘 / 修改资料 ----------------

export function EmployeeDialog({ state }: { state: EmployeeDialogState }) {
  const employees = useStore((s) => s.employees);
  const settings = useStore((s) => s.settings);
  const meta = useAgentMeta();
  const editing = state.id ? employees.find((x) => x.id === state.id) : undefined;
  const [f, setF] = useState(() => ({
    name: editing?.name ?? state.preset?.name ?? '',
    agent: (editing?.agent ?? state.preset?.agent ?? defaultStaffAgent()) as AgentId,
    model: editing?.model ?? state.preset?.model ?? '',
    title: editing?.title ?? state.preset?.title ?? '',
    focus: editing?.focus ?? state.preset?.focus ?? '',
    intro: editing?.intro ?? state.preset?.intro ?? '',
    skills: editing ? topSkills(editing.skills, editing.skills.length).map((s) => s.name) : (state.preset?.skills ?? []),
  }));
  const [skillText, setSkillText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const patch = (p: Partial<typeof f>) => {
    setF({ ...f, ...p });
    setError('');
  };

  const choices = useMemo(() => {
    const list: AgentId[] = addedAgentIds(settings, false);
    if (settings?.showMockAgent || f.agent === 'mock') list.push('mock');
    if (!list.includes(f.agent)) list.push(f.agent);
    return list;
  }, [settings, f.agent]);

  if (state.id && !editing)
    return (
      <Modal title="修改员工资料" onClose={closeEmployeeDialog}>
        <div className="muted">这个员工已经不在了（可能被解聘了）。</div>
      </Modal>
    );

  const addSkill = () => {
    const n = skillText.trim().replace(/\s+/g, ' ').slice(0, STAFF_LIMITS.skill);
    if (n && !f.skills.some((s) => s.toLowerCase() === n.toLowerCase()) && f.skills.length < STAFF_LIMITS.skills) patch({ skills: [...f.skills, n] });
    setSkillText('');
  };
  const removed = editing ? editing.skills.filter((s) => s.xp > 0 && !f.skills.some((x) => x.toLowerCase() === s.name.toLowerCase())) : [];

  const submit = async () => {
    if (busy) return;
    const pending = skillText.trim() ? [...f.skills, skillText.trim().slice(0, STAFF_LIMITS.skill)] : f.skills;
    setBusy(true);
    setError('');
    try {
      const input = { name: f.name.trim(), agent: f.agent, model: f.model.trim(), title: f.title.trim(), focus: f.focus.trim(), intro: f.intro.trim(), skills: pending };
      const e = editing ? await updateEmployee(editing.id, input) : await hireEmployee(input);
      closeEmployeeDialog();
      if (!editing) {
        if (!state.onDone) selectEmployee(e.id);
        toast(`已招聘${e.name}`, 'success');
      }
      state.onDone?.(e);
    } catch (err) {
      setError(cleanError(err));
    } finally {
      setBusy(false);
    }
  };

  const hint = meta(f.agent).modelHint;
  return (
    <Modal
      title={editing ? `修改${editing.name}的资料` : '招聘员工'}
      onClose={closeEmployeeDialog}
      busy={busy}
      footer={
        <>
          {error && <span className="form-error">{error}</span>}
          <button className="btn" onClick={closeEmployeeDialog} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy || !f.name.trim()}>
            {busy ? <Spinner size={14} /> : editing ? <Check size={14} /> : <UserPlus size={14} />}
            {editing ? '保存' : '招聘'}
          </button>
        </>
      }
    >
      <div className="lesson-form">
        <div className="field-row">
          <label className="field">
            <span className="field-label">名字</span>
            <input
              className="input"
              placeholder="例如「小林」「后端老王」"
              maxLength={STAFF_LIMITS.name}
              value={f.name}
              onChange={(ev) => patch({ name: ev.target.value })}
            />
            <span className="hint muted">在项目组里 @ 他用的就是这个名字，所有员工不重名</span>
          </label>
          <label className="field">
            <span className="field-label">岗位</span>
            <input className="input" placeholder="例如「前端工程师」「测试工程师」" maxLength={STAFF_LIMITS.title} value={f.title} onChange={(ev) => patch({ title: ev.target.value })} />
          </label>
        </div>
        <div className="field-row">
          <div className="field">
            <span className="field-label">用哪个 agent 干活</span>
            <AgentSelect value={f.agent} choices={choices} onChange={(agent) => patch({ agent, model: '' })} />
          </div>
          <label className="field">
            <span className="field-label">模型</span>
            <input
              className="input"
              placeholder={hint ? `默认；例如 ${hint}` : '默认'}
              value={f.model}
              disabled={f.agent === 'mock'}
              spellCheck={false}
              onChange={(ev) => patch({ model: ev.target.value })}
            />
          </label>
        </div>
        {editing && (editing.agent !== f.agent || (editing.model ?? '') !== f.model.trim()) && (
          <div className="hint muted">换了 agent 或模型后，他在各个项目组里的会话从下一个任务起重新开始；技能和经验都保留。</div>
        )}
        <label className="field">
          <span className="field-label">主攻方向</span>
          <input
            className="input"
            placeholder="可选；不填就按练得最多的技能来定"
            maxLength={STAFF_LIMITS.focus}
            value={f.focus}
            onChange={(ev) => patch({ focus: ev.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">介绍</span>
          <textarea
            className="input textarea"
            rows={3}
            placeholder="可选：擅长什么、做事的风格。负责人安排工作、选协同方式时会参考"
            maxLength={STAFF_LIMITS.intro}
            value={f.intro}
            onChange={(ev) => patch({ intro: ev.target.value })}
          />
        </label>
        <div className="field">
          <span className="field-label">技能</span>
          <div className="chip-picks">
            {f.skills.map((name) => {
              const have = editing?.skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
              return (
                <span key={name} className="chip-pick on">
                  {name}
                  {have && have.xp > 0 ? <span className="muted"> · {skillLevel(have.xp).label}</span> : null}
                  <button className="chip-x" aria-label={`去掉${name}`} onClick={() => patch({ skills: f.skills.filter((x) => x !== name) })}>
                    <X size={11} />
                  </button>
                </span>
              );
            })}
            <input
              className="input chip-input"
              placeholder={f.skills.length ? '再加一项，回车' : '例如「React 前端」，回车添加'}
              value={skillText}
              maxLength={STAFF_LIMITS.skill}
              onChange={(ev) => setSkillText(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  addSkill();
                }
              }}
              onBlur={addSkill}
            />
          </div>
          <span className="hint muted">
            {editing ? '新加的从「入门」开始；做完任务后他会自己总结练到了哪些技能。' : '可选：先写上他擅长的，从「入门」开始；之后做完任务他会自己总结练到了哪些技能，越练等级越高。'}
            {removed.length > 0 && <span className="warn-text"> 去掉的「{removed.map((s) => s.name).join('、')}」连同经验值一起删掉。</span>}
          </span>
        </div>
      </div>
    </Modal>
  );
}
