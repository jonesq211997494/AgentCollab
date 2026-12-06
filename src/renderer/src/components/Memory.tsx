// 「设置 → 错误记忆」：所有项目共用的错误记忆——agent 在工作中犯过的错，和以后怎么避免。
// 全由 agent 自动记：任务里出了错，结束时监工（没配监工就是记录员）总结教训（又犯了就记次数）；
// 你在这里浏览、修改、停用、置顶、删除，不用自己记。
// 开工前按这次的要求挑相关的：规划师写进计划，成员干活时带着，监工盯着别再犯。
import { Check, ChevronRight, Eye, EyeOff, FolderOpen, NotebookPen, Pencil, Pin, PinOff, Search, Settings2, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { LESSON_BY_LABEL, LESSON_LIMITS, MEMORY_NAME, PER_TASK, RECORDED_BY_NAME, RECORDER_NAME, SEVERITY_LABEL, STATUS_LABEL, folderName } from '../../../shared/memory';
import { PLANNER_NAME, SUPERVISOR_NAME } from '../../../shared/oversight';
import type { AgentId, Lesson, LessonInput, LessonRef, LessonScope, LessonSeverity, LessonSource, MemorySettings } from '../../../shared/types';
import { bridge, cleanError } from '../api';
import {
  addedAgentIds,
  clearMemoryFocus,
  closeLessonDialog,
  loadLessons,
  openLessonDialog,
  openMemory,
  patchLesson,
  removeLesson,
  saveLesson,
  saveSettings,
  toast,
  useStore,
} from '../store';
import type { Item } from '../timeline';
import { EmptyState, Modal, Spinner, Toggle, fmtClock, fmtTime, relTime, useAgentMeta } from './ui';

type Filter = 'all' | 'active' | 'pending' | 'off';
type Sort = 'recent' | 'count' | 'used';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '生效中' },
  { id: 'pending', label: '等你确认' },
  { id: 'off', label: '已停用' },
];

const SORTS: { id: Sort; label: string }[] = [
  { id: 'recent', label: '最近犯的在前' },
  { id: 'count', label: '犯得多的在前' },
  { id: 'used', label: '最近提醒的在前' },
];

const SEVERITIES: LessonSeverity[] = ['high', 'medium', 'low'];

function sourceText(s: LessonSource): string {
  return s.kind === 'group' ? `项目组「${s.name}」${s.task ? `的任务「${s.task}」` : ''}` : `协同运行「${s.task}」${s.name ? `（${s.name}）` : ''}`;
}

function matches(l: Lesson, q: string): boolean {
  if (!q) return true;
  const hay = [l.id, l.title, l.mistake, l.lesson, l.project ?? '', ...l.tags].join('\n').toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

// ---------------- 「错误记忆」页 ----------------

export function MemoryPage() {
  const lessons = useStore((s) => s.lessons);
  const hasSettings = useStore((s) => Boolean(s.settings));
  const visible = useStore((s) => s.section === 'settings' && s.settingsTab === 'memory');
  const focus = useStore((s) => s.memoryFocus);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('recent');
  /** 从时间线点进来的那一条：滚过去、闪一下 */
  const [flash, setFlash] = useState<string>();

  useEffect(() => {
    if (visible) void loadLessons();
  }, [visible]);

  useEffect(() => {
    if (!focus || !visible || !lessons) return;
    clearMemoryFocus();
    if (!lessons.some((l) => l.id === focus)) {
      toast(`${focus} 已经不在了（可能被删掉了）`, 'warn');
      return;
    }
    setQ('');
    setFilter('all');
    setFlash(focus);
  }, [focus, visible, lessons]);

  useEffect(() => {
    if (!flash) return;
    const t1 = setTimeout(() => document.getElementById(`lesson-${flash}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60);
    const t2 = setTimeout(() => setFlash(undefined), 2600);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [flash]);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, active: 0, pending: 0, off: 0 };
    for (const l of lessons ?? []) {
      c.all++;
      c[l.status]++;
    }
    return c;
  }, [lessons]);

  const list = useMemo(() => {
    const key = (l: Lesson) => (sort === 'count' ? l.count : sort === 'used' ? (l.lastUsedAt ?? 0) : l.lastSeenAt);
    return (lessons ?? [])
      .filter((l) => (filter === 'all' || l.status === filter) && matches(l, q.trim()))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || key(b) - key(a) || b.lastSeenAt - a.lastSeenAt);
  }, [lessons, filter, q, sort]);

  return (
    <div className="page memory-page">
      <div className="page-inner">
        <header className="page-header">
          <h1>{MEMORY_NAME}</h1>
          {/* 中文里换行会多出一个空格，所以拼成一整段 */}
          <p className="muted">
            {`agent 在工作中犯过的错，和以后怎么避免。由 agent 自动记：任务里出了错，结束时${SUPERVISOR_NAME}（没配${SUPERVISOR_NAME}就是${RECORDER_NAME}）总结教训记在这里，`}
            {`你可以浏览、修改、停用、置顶或删除。所有项目共用：每个任务开工前挑出相关的几条，${PLANNER_NAME}写进计划，成员干活时带着，${SUPERVISOR_NAME}盯着别再犯。`}
          </p>
        </header>

        {hasSettings && <MemorySettingsCard />}

        {!lessons ? (
          <div className="memory-loading muted">
            <Spinner /> 正在读取…
          </div>
        ) : lessons.length === 0 ? (
          <EmptyMemory />
        ) : (
          <>
            <div className="memory-toolbar">
              <div className="search">
                <Search size={14} />
                <input className="input" placeholder="搜索标题、内容、标签、编号" value={q} onChange={(e) => setQ(e.target.value)} />
              </div>
              <div className="seg" role="tablist" aria-label="按状态筛选">
                {FILTERS.map((f) => (
                  <button key={f.id} role="tab" aria-selected={filter === f.id} className={`seg-btn ${filter === f.id ? 'active' : ''}`} onClick={() => setFilter(f.id)}>
                    {f.label}
                    <span className={`seg-count ${f.id === 'pending' && counts.pending ? 'warn' : ''}`}>{counts[f.id]}</span>
                  </button>
                ))}
              </div>
              <select className="input select memory-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="排序">
                {SORTS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            {list.length === 0 ? (
              <div className="memory-none muted">没有符合条件的。</div>
            ) : (
              <div className="lesson-list">
                {list.map((l) => (
                  <LessonCard key={l.id} l={l} flash={flash === l.id} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** 怎么记、怎么用：平时收成一行，点开改 */
function MemorySettingsCard() {
  const m = useStore((s) => s.settings!.memory);
  const [open, setOpen] = useState(false);
  const [per, setPer] = useState(String(m.perTask));
  useEffect(() => setPer(String(m.perTask)), [m.perTask]);
  const save = (patch: Partial<MemorySettings>) => void saveSettings({ memory: { ...m, ...patch } });
  const summary = [
    m.record ? '出错时自动总结教训' : '不自动记',
    m.use ? `每个任务最多提醒 ${m.perTask} 条` : '不提醒团队',
    m.confirmNew ? '新记的先等你确认' : '新记的直接生效',
  ].join(' · ');
  return (
    <section className={`card memory-settings ${open ? 'open' : ''}`}>
      <button className="memory-settings-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Settings2 size={15} />
        <b>怎么记、怎么用</b>
        {!open && <span className="muted small memory-settings-summary">{summary}</span>}
        <span className="push-right"><ChevronRight size={15} className={`chev${open ? ' open' : ''}`} /></span>
      </button>
      {open && (
        <div className="memory-settings-body">
          <div className="setting">
            <div>
              <div className="setting-name">出错时自动总结教训</div>
              <div
                className="muted small"
                title={`验收没通过、跑偏、计划被打回、评审打回、验证没通过、你中途纠正都算出错。没配${SUPERVISOR_NAME}的任务由${RECORDER_NAME}来记（用${PLANNER_NAME}的 agent，没有${PLANNER_NAME}就用第一个成员的，只读）；和以前记过的一样就只记次数`}
              >
                任务里出了错，结束时由{SUPERVISOR_NAME}（没配就是{RECORDER_NAME}）把教训记下来。只有出错的任务多一次 agent 调用。
              </div>
            </div>
            <Toggle checked={m.record} onChange={(v) => save({ record: v })} />
          </div>
          <div className="setting">
            <div>
              <div className="setting-name">开工前提醒团队</div>
              <div className="muted small">
                按这次的要求挑相关的交给{PLANNER_NAME}挑选，再附在发给成员的提示词里；{SUPERVISOR_NAME}也会盯着。关掉后出了错照样会自动记，只是不提醒。
              </div>
            </div>
            <Toggle checked={m.use} onChange={(v) => save({ use: v })} />
          </div>
          <div className="setting">
            <div>
              <div className="setting-name">新记的先等我确认</div>
              <div className="muted small">打开后，agent 新记的放在「等你确认」里，你确认之后才会提醒团队。</div>
            </div>
            <Toggle checked={m.confirmNew} onChange={(v) => save({ confirmNew: v })} />
          </div>
          <div className="setting">
            <div>
              <div className="setting-name">每个任务最多提醒几条</div>
              <div className="muted small">
                {PER_TASK.min}–{PER_TASK.max} 条，置顶的排在最前；@ 成员直接对话时最多 3 条。条数越多，每次调用多花的 token 越多。
              </div>
            </div>
            <input
              className="input num"
              type="number"
              min={PER_TASK.min}
              max={PER_TASK.max}
              value={per}
              onChange={(e) => setPer(e.target.value)}
              onBlur={() => save({ perTask: Number(per) || PER_TASK.default })}
            />
          </div>
        </div>
      )}
    </section>
  );
}

function EmptyMemory() {
  return (
    <EmptyState className="memory-empty" icon={<NotebookPen size={22} />} title="还没有记下任何错误">
      不用自己记：任务里出了错，{SUPERVISOR_NAME}（没配就是{RECORDER_NAME}）会在任务结束时把教训记在这里，之后开工前提醒大家。
    </EmptyState>
  );
}

function LessonCard({ l, flash }: { l: Lesson; flash: boolean }) {
  const meta = useAgentMeta();
  const [confirmDel, setConfirmDel] = useState(false);
  const src = l.sources[0];
  return (
    <article id={`lesson-${l.id}`} className={`lesson-card ${l.status} ${flash ? 'flash' : ''}`}>
      <div className="lesson-head">
        <span className="lesson-id">{l.id}</span>
        <b className="lesson-title">{l.title}</b>
        {l.pinned && (
          <span className="chip accent" title="置顶：适用的任务总会提醒，排在最前">
            <Pin size={11} /> 置顶
          </span>
        )}
        <span className={`sev ${l.severity}`}>{SEVERITY_LABEL[l.severity]}</span>
        {l.status !== 'active' && <span className={`chip ${l.status === 'pending' ? 'warn' : ''}`}>{STATUS_LABEL[l.status]}</span>}
        <div className="lesson-actions">
          {l.status === 'pending' && (
            <button className="btn xs primary" onClick={() => void patchLesson(l.id, { status: 'active' }, `${l.id} 确认了，之后相关的任务会提醒团队`)}>
              <Check size={13} /> 确认
            </button>
          )}
          <button
            className="btn ghost xs"
            title={l.pinned ? '取消置顶' : '置顶：适用的任务总会提醒，排在最前'}
            aria-label={l.pinned ? '取消置顶' : '置顶'}
            onClick={() => void patchLesson(l.id, { pinned: !l.pinned })}
          >
            {l.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
          <button
            className="btn ghost xs"
            title={l.status === 'off' ? '启用：之后相关的任务会提醒' : '停用：先不提醒（记得太多时会先清理停用的）'}
            aria-label={l.status === 'off' ? '启用' : '停用'}
            onClick={() => void patchLesson(l.id, { status: l.status === 'off' ? 'active' : 'off' }, l.status === 'off' ? `${l.id} 启用了` : `${l.id} 停用了`)}
          >
            {l.status === 'off' ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button className="btn ghost xs" title="修改" aria-label="修改" onClick={() => openLessonDialog(l.id)}>
            <Pencil size={14} />
          </button>
          {confirmDel ? (
            <span className="confirm-inline">
              <button className="btn xs danger-outline" onClick={() => void removeLesson(l.id)}>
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
      <div className="lesson-body">
        {l.mistake && (
          <div className="lesson-line">
            <span className="lesson-label">犯过的错</span>
            <span className="lesson-text">{l.mistake}</span>
          </div>
        )}
        <div className="lesson-line">
          <span className="lesson-label do">以后怎么做</span>
          <span className="lesson-text">{l.lesson}</span>
        </div>
      </div>
      <div className="lesson-meta">
        <span className="chip" title={l.project}>
          {l.scope === 'global' ? '所有项目' : `只在项目「${folderName(l.project ?? '')}」`}
        </span>
        {l.agents.map((a) => (
          <span key={a} className="chip" title="只提醒用这个 agent 的成员">
            {meta(a).name}
          </span>
        ))}
        {l.tags.map((t) => (
          <span key={t} className="chip tag">
            #{t}
          </span>
        ))}
        <span className="lesson-stats">
          犯过 {l.count} 次 · 提醒过 {l.uses} 次 · {LESSON_BY_LABEL[l.by] ?? LESSON_BY_LABEL.supervisor} · 最近一次 {relTime(l.lastSeenAt)}
        </span>
      </div>
      {src && (
        <div className="lesson-source" title={fmtTime(src.ts)}>
          最近一次在{sourceText(src)}
          {l.sources.length > 1 ? `，之前还有 ${l.sources.length - 1} 处` : ''}
        </div>
      )}
    </article>
  );
}

// ---------------- 改一条（只能改 agent 记下的，不能自己新加） ----------------

export function LessonDialog() {
  const dlg = useStore((s) => s.lessonDialog);
  const lessons = useStore((s) => s.lessons);
  if (!dlg) return null;
  const cur = lessons?.find((l) => l.id === dlg.id);
  if (cur) return <LessonForm key={cur.id} cur={cur} />;
  return (
    <Modal title="修改错误记忆" onClose={closeLessonDialog}>
      {lessons ? (
        <div className="muted">这条错误记忆已经不在了。</div>
      ) : (
        <div className="muted">
          <Spinner /> 正在读取…
        </div>
      )}
    </Modal>
  );
}

function LessonForm({ cur }: { cur: Lesson }) {
  const settings = useStore((s) => s.settings);
  const meta = useAgentMeta();
  const [title, setTitle] = useState(cur.title);
  const [mistake, setMistake] = useState(cur.mistake);
  const [lesson, setLesson] = useState(cur.lesson);
  const [scope, setScope] = useState<LessonScope>(cur.scope);
  const [project, setProject] = useState(cur.project ?? settings?.lastCwd ?? '');
  const [agents, setAgents] = useState<AgentId[]>(cur.agents);
  const [severity, setSeverity] = useState<LessonSeverity>(cur.severity);
  const [tags, setTags] = useState(cur.tags.join('，'));
  const [pinned, setPinned] = useState(cur.pinned);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // 可选的 agent：你添加的（包括演示 agent，如果显示的话），再加上这条里已经有、但后来删掉了的
  const options = [...new Set([...addedAgentIds(settings), ...agents])];
  const toggleAgent = (a: AgentId) => setAgents((list) => (list.includes(a) ? list.filter((x) => x !== a) : [...list, a]));

  const pick = async () => {
    const p = await bridge?.pickFolder(project || undefined);
    if (p) setProject(p);
  };

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const input: LessonInput = {
        title: title.trim(),
        mistake: mistake.trim(),
        lesson: lesson.trim(),
        scope,
        ...(scope === 'project' ? { project: project.trim() } : {}),
        agents,
        severity,
        tags: tags
          .split(/[,，、\s]+/)
          .map((t) => t.trim().replace(/^#/, ''))
          .filter(Boolean),
        pinned,
      };
      const l = await saveLesson(cur.id, input);
      toast(`${l.id} 改好了`, 'success');
      closeLessonDialog();
    } catch (e) {
      setErr(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = Boolean(title.trim() && lesson.trim() && (scope === 'global' || project.trim()));

  return (
    <Modal
      title={
        <span className="modal-title-icon">
          <NotebookPen size={16} /> 修改错误记忆 {cur.id}
        </span>
      }
      onClose={closeLessonDialog}
      busy={busy}
      wide
      footer={
        <>
          {err && <span className="form-error">{err}</span>}
          <button className="btn" onClick={closeLessonDialog} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={busy || !ready}>
            {busy ? <Spinner /> : <Check size={14} />} 保存
          </button>
        </>
      }
    >
      <div className="lesson-form">
        <label className="field">
          <span className="field-label">这是什么错（标题）</span>
          <input className="input" value={title} maxLength={LESSON_LIMITS.title} placeholder="比如：交付前没有跑测试" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">
            犯过的错<span className="muted small">（怎么发生的、怎么发现的，选填）</span>
          </span>
          <textarea
            className="input textarea"
            rows={3}
            value={mistake}
            maxLength={LESSON_LIMITS.mistake}
            placeholder="比如：改完代码就说做好了，验收时测试有 3 个没通过"
            onChange={(e) => setMistake(e.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">以后怎么做</span>
          <textarea
            className="input textarea"
            rows={3}
            value={lesson}
            maxLength={LESSON_LIMITS.lesson}
            placeholder="写成能照着做的规则，比如：说「做完了」之前先跑一遍 npm test，全部通过再交"
            onChange={(e) => setLesson(e.target.value)}
          />
        </label>
        <div className="field">
          <span className="field-label">适用范围</span>
          <div className="seg">
            {(['global', 'project'] as LessonScope[]).map((s) => (
              <button key={s} type="button" className={`seg-btn ${scope === s ? 'active' : ''}`} onClick={() => setScope(s)}>
                {s === 'global' ? '所有项目' : '只在一个项目里'}
              </button>
            ))}
          </div>
          {scope === 'project' && (
            <div className="row">
              <input className="input mono grow" value={project} placeholder="项目文件夹（它的子文件夹也算）" onChange={(e) => setProject(e.target.value)} />
              <button type="button" className="btn" onClick={() => void pick()}>
                <FolderOpen size={14} /> 选择…
              </button>
            </div>
          )}
        </div>
        <div className="field">
          <span className="field-label">
            和哪个 agent 有关<span className="muted small">（不选就是所有 agent；选了只提醒用这些 agent 的成员）</span>
          </span>
          <div className="chip-picks">
            {options.map((a) => (
              <button key={a} type="button" className={`chip-pick ${agents.includes(a) ? 'on' : ''}`} aria-pressed={agents.includes(a)} onClick={() => toggleAgent(a)}>
                {agents.includes(a) && <Check size={12} />}
                {meta(a).name}
              </button>
            ))}
            {!options.length && <span className="muted small">还没有添加 agent</span>}
          </div>
        </div>
        <div className="field-row">
          <div className="field">
            <span className="field-label">严重程度</span>
            <div className="seg">
              {SEVERITIES.map((s) => (
                <button key={s} type="button" className={`seg-btn ${severity === s ? 'active' : ''}`} onClick={() => setSeverity(s)}>
                  {SEVERITY_LABEL[s]}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            <span className="field-label">
              标签<span className="muted small">（用逗号隔开，帮着挑相关的）</span>
            </span>
            <input className="input" value={tags} placeholder="比如：测试，git" onChange={(e) => setTags(e.target.value)} />
          </label>
        </div>
        <Toggle checked={pinned} onChange={setPinned}>
          置顶：适用的任务总会提醒这一条
        </Toggle>
        <div className="muted small">
          {cur.by === 'user' ? '你' : RECORDED_BY_NAME[cur.by] ?? SUPERVISOR_NAME}在 {fmtTime(cur.createdAt)} 记的，犯过 {cur.count} 次，提醒过 {cur.uses} 次。
        </div>
      </div>
    </Modal>
  );
}

// ---------------- 时间线上 ----------------

function LessonRefLine({ l, tag }: { l: LessonRef; tag?: string }) {
  return (
    <li>
      <button className="lesson-ref" onClick={() => openMemory(l.id)} title="在「设置 → 错误记忆」里查看">
        <span className="lesson-id">{l.id}</span>
        <span className="lesson-ref-text">
          <b>{l.title}</b>
          {tag && <span className="chip">{tag}</span>}
          <span className="muted"> {l.lesson}</span>
        </span>
      </button>
    </li>
  );
}

/** 时间线上的错误记忆：提醒了团队哪几条（收着），监工或记录员新记了哪几条（展开） */
export function LessonsRow({ item }: { item: Extract<Item, { kind: 'lessons' }> }) {
  const [open, setOpen] = useState(item.mode === 'recorded');
  const head =
    item.mode === 'used' ? (
      <>
        提醒了团队 {item.lessons.length} 条错误记忆<span className="muted">（{item.by === 'planner' ? `${PLANNER_NAME}挑的` : '按相关程度挑的'}）</span>
      </>
    ) : (
      <>
        {RECORDED_BY_NAME[item.recordedBy ?? 'supervisor']}把这次的教训记进了错误记忆：
        {[
          item.lessons.length ? `新记 ${item.lessons.length} 条${item.pending ? '（等你确认）' : ''}` : '',
          item.repeated.length ? `又犯了 ${item.repeated.length} 条以前记过的` : '',
        ]
          .filter(Boolean)
          .join('，')}
      </>
    );
  return (
    <div className={`lessons-row ${item.mode}`}>
      <button className="lessons-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <NotebookPen size={13} />
        <span>{head}</span>
        <span className="muted small push-right">{fmtClock(item.ts)}</span>
        <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && (
        <ul className="lessons-list">
          {item.lessons.map((l) => (
            <LessonRefLine key={l.id} l={l} tag={item.mode === 'recorded' ? (item.pending ? '新记 · 等你确认' : '新记') : l.count > 1 ? `犯过 ${l.count} 次` : undefined} />
          ))}
          {item.repeated.map((l) => (
            <LessonRefLine key={`again-${l.id}`} l={l} tag={`又犯了 · 一共 ${l.count} 次`} />
          ))}
        </ul>
      )}
    </div>
  );
}
