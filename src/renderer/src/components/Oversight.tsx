// 规划师和监工在界面上的样子：时间线里的计划卡片、监工的检查、验收卡片、蓝图更新；
// 右边栏的任务计划和项目蓝图（可以查看、修改）；新建协作、项目组设置里的规划师和监工。
import {
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  ClipboardList,
  Eye,
  MapIcon,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Target,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { PERMISSION_HELP, PERMISSION_LABELS } from '../../../shared/agents';
import {
  COMPLEXITY_HELP,
  COMPLEXITY_LABEL,
  CRITERION_LABEL,
  FIX_ROUNDS,
  PEEK_MIN,
  PLANNER_NAME,
  PLANNER_PID,
  SUPERVISOR_NAME,
  SUPERVISOR_PID,
  VERDICT_LABEL,
  defaultPlanner,
  defaultSupervisor,
} from '../../../shared/oversight';
import type {
  AgentId,
  CriterionCheck,
  CriterionStatus,
  GroupStyle,
  PlannerConfig,
  SupervisorConfig,
  SuperviseVerdict,
  TaskComplexity,
} from '../../../shared/types';
import { RECORDER_NAME, RECORDER_PID } from '../../../shared/memory';
import { call, cleanError } from '../api';
import { askConfirm, toast } from '../store';
import type { Item, PlanView, RunView } from '../timeline';
import { AgentSelect } from './AgentSelect';
import { Markdown } from './Markdown';
import { AgentAvatar, Modal, Spinner, Toggle, fmtClock, relTime, useAgentMeta } from './ui';

/** 蓝图最多多少字（和后端一样） */
const BLUEPRINT_MAX = 20_000;

/** 规划师、监工、记录员的回合在时间线上怎么称呼；不是它们时返回 undefined */
export function oversightWho(pid: string): { name: string; role: string } | undefined {
  if (pid === PLANNER_PID) return { name: PLANNER_NAME, role: '写 spec 和计划' };
  if (pid === SUPERVISOR_PID) return { name: SUPERVISOR_NAME, role: '盯进度、验收' };
  if (pid === RECORDER_PID) return { name: RECORDER_NAME, role: '总结教训' };
  return undefined;
}

// ---------------- 小部件 ----------------

const CRIT_ICON: Record<CriterionStatus, LucideIcon> = { met: CircleCheck, partial: CircleDot, unmet: CircleX, unknown: CircleDashed };
const CRIT_SCORE: Record<CriterionStatus, number> = { met: 1, partial: 0.5, unmet: 0, unknown: 0 };

interface CritRow {
  id: string;
  text?: string;
  status?: CriterionStatus;
  note?: string;
  verify?: string;
}

/** 验收标准：前面的小圆圈是状态（满足、部分满足、没满足、还看不出） */
function CriteriaList({ items, compact }: { items: CritRow[]; compact?: boolean }) {
  return (
    <ul className={`crit-list ${compact ? 'compact' : ''}`}>
      {items.map((c) => {
        const st = c.status ?? 'unknown';
        const Icon = CRIT_ICON[st];
        return (
          <li key={c.id} className={`crit ${st}`} title={compact ? [CRITERION_LABEL[st], c.note].filter(Boolean).join('：') : undefined}>
            <span className="crit-mark" title={compact ? undefined : CRITERION_LABEL[st]}>
              <Icon size={14} />
            </span>
            <span className="crit-id">{c.id}</span>
            <span className="crit-main">
              <span className="crit-text">{c.text || CRITERION_LABEL[st]}</span>
              {!compact && c.note && <span className="crit-note">{c.note}</span>}
              {!compact && c.verify && <span className="crit-verify">怎么验：{c.verify}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function Progress({ value }: { value: number }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <span className="progress" title={`大约完成了 ${v}%`}>
      <span className="progress-track">
        <span className="progress-fill" style={{ width: `${v}%` }} />
      </span>
      <span className="progress-num">{v}%</span>
    </span>
  );
}

const VERDICT_TONE: Record<SuperviseVerdict, 'ok' | 'warn' | 'bad'> = {
  on_track: 'ok',
  done: 'ok',
  approved: 'ok',
  drifting: 'warn',
  revise: 'warn',
  stalled: 'warn',
  blocked: 'bad',
};

function Verdict({ v }: { v: SuperviseVerdict }) {
  return <span className={`verdict ${VERDICT_TONE[v]}`}>{VERDICT_LABEL[v]}</span>;
}

function Bullets({ list }: { list: string[] }) {
  return (
    <ul className="plan-bullets">
      {list.map((x, i) => (
        <li key={i}>{x}</li>
      ))}
    </ul>
  );
}

// ---------------- 时间线 ----------------

const PLAN_REASON: Record<PlanView['reason'], string> = {
  initial: '',
  review: `按${SUPERVISOR_NAME}的意见改过`,
  user: '按你的意见改过',
  answers: '按你的回答补充过',
  replan: '重新规划',
};

/** 规划师的计划：最新的一版默认展开，旧的收起 */
export function PlanCard({ item, criteria, latest }: { item: Extract<Item, { kind: 'plan' }>; criteria?: Record<string, CriterionCheck>; latest: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [more, setMore] = useState(false);
  const shown = open ?? latest;
  const spec = item.spec;
  if (item.complexity === 'trivial')
    return (
      <div className="oversight-line">
        <ClipboardList size={13} />
        <span>
          <b>{PLANNER_NAME}</b>：只是问问题，不做计划、不验收，直接回答。
        </span>
      </div>
    );
  const reason = PLAN_REASON[item.reason];
  const details: [string, string[]][] = spec
    ? (
        [
          ['要做的', spec.scopeIn],
          ['不做的', spec.scopeOut],
          ['需求', spec.requirements],
          ['约束', spec.constraints],
          ['假设', spec.assumptions],
          ['风险', spec.risks],
        ] as [string, string[]][]
      ).filter(([, list]) => list.length > 0)
    : [];
  const questions = spec?.questions ?? [];
  return (
    <div className={`plan-card ${latest ? '' : 'old'}`}>
      <button className="plan-head" onClick={() => setOpen(!shown)}>
        <ClipboardList size={15} />
        <b>{PLANNER_NAME}</b>
        <span className="decision-tag">{item.version > 1 ? `计划 · 第 ${item.version} 版` : '计划'}</span>
        {reason && <span className="muted small">{reason}</span>}
        <span className={`chip cx-${item.complexity}`} title={COMPLEXITY_HELP[item.complexity]}>
          {COMPLEXITY_LABEL[item.complexity]}任务
        </span>
        <span className="muted small push-right">{fmtClock(item.ts)}</span>
        <ChevronRight size={14} className={`chev${shown ? ' open' : ''}`} />
      </button>
      {item.summary && <div className="plan-summary">{item.summary}</div>}
      {shown && (
        <div className="plan-body">
          {spec?.goal && (
            <div className="plan-goal">
              <Target size={14} />
              <span>{spec.goal}</span>
            </div>
          )}
          {spec && spec.criteria.length > 0 && (
            <div className="plan-sec">
              <div className="plan-sec-title">
                验收标准<span className="muted small">（{SUPERVISOR_NAME}最后逐条验收）</span>
              </div>
              <CriteriaList
                items={spec.criteria.map((c) => ({
                  ...c,
                  status: latest ? criteria?.[c.id]?.status : undefined,
                  note: latest ? criteria?.[c.id]?.note : undefined,
                }))}
              />
            </div>
          )}
          {item.steps.length > 0 && (
            <div className="plan-sec">
              <div className="plan-sec-title">分工和步骤</div>
              <ol className="plan-steps">
                {item.steps.map((s) => (
                  <li key={s.id} className={s.done ? 'done' : ''}>
                    <span className="crit-id">{s.id}</span>
                    <span className="plan-step-main">
                      <span className="plan-step-title">
                        {s.title}
                        {s.done && <span className="chip ok">已完成</span>}
                      </span>
                      <span className="plan-step-meta">
                        {s.ownerName && (
                          <span>
                            负责：<b>{s.ownerName}</b>
                          </span>
                        )}
                        {s.dependsOn.length > 0 && <span>等 {s.dependsOn.join('、')} 做完</span>}
                        {s.criteria.length > 0 && <span>对应 {s.criteria.join('、')}</span>}
                        {s.deliverable && <span>交付：{s.deliverable}</span>}
                      </span>
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          {questions.length > 0 && (
            <div className="plan-sec">
              <div className="plan-sec-title">要问你的</div>
              <ul className="plan-bullets">
                {questions.map((q, i) => (
                  <li key={i}>
                    {q.text}
                    <span className={`chip ${q.blocking ? 'warn' : ''}`}>{q.blocking ? '要先回答' : '先按假设做'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {details.length > 0 && (
            <>
              <button className="link small plan-more" onClick={() => setMore(!more)}>
                {more ? '收起 spec 的其余部分' : `展开 spec 的其余部分（${details.map(([t]) => t).join('、')}）`}
              </button>
              {more &&
                details.map(([title, list]) => (
                  <div className="plan-sec" key={title}>
                    <div className="plan-sec-title">{title}</div>
                    <Bullets list={list} />
                  </div>
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

const CHECK_KIND = { review: '审查计划', checkpoint: '检查进展', peek: '看一眼进展' } as const;

/** 监工审查计划、检查进展：按计划进行的收成一行，有问题的展开 */
export function SuperviseCard({ item, texts }: { item: Extract<Item, { kind: 'supervise' }>; texts?: Record<string, string> }) {
  const tone = VERDICT_TONE[item.verdict];
  const [open, setOpen] = useState<boolean | null>(null);
  const hasBody = Boolean(item.summary || item.issues.length || item.guidance || item.criteria?.length);
  const shown = hasBody && (open ?? tone !== 'ok');
  return (
    <div className={`supervise-card ${tone}`}>
      <button className="supervise-head" onClick={() => setOpen(!shown)} disabled={!hasBody}>
        <Eye size={14} />
        <b>{SUPERVISOR_NAME}</b>
        <span className="muted small">{CHECK_KIND[item.checkKind]}</span>
        <Verdict v={item.verdict} />
        {item.progress !== undefined && <Progress value={item.progress} />}
        {!shown && item.summary && <span className="supervise-summary">{item.summary}</span>}
        <span className="muted small push-right">{fmtClock(item.ts)}</span>
        {hasBody && <ChevronRight size={14} className={`chev${shown ? ' open' : ''}`} />}
      </button>
      {shown && (
        <div className="supervise-body">
          {item.summary && <div>{item.summary}</div>}
          {item.issues.length > 0 && <Bullets list={item.issues} />}
          {item.guidance && (
            <div className="supervise-guidance">
              <b>{item.checkKind === 'review' ? '修改意见' : '纠偏意见'}</b>
              <span>{item.guidance}</span>
            </div>
          )}
          {item.criteria && item.criteria.length > 0 && <CriteriaList items={item.criteria.map((c) => ({ ...c, text: texts?.[c.id] }))} />}
          {item.stall ? <div className="muted small">已经连续 {item.stall} 次没有明显进展</div> : null}
        </div>
      )}
    </div>
  );
}

const SEVERITY = { high: '严重', medium: '一般', low: '小问题' } as const;

/** 监工验收：逐条标准的结论、发现的问题、检查命令 */
export function AcceptanceCard({ item }: { item: Extract<Item, { kind: 'acceptance' }> }) {
  const [open, setOpen] = useState(true);
  const cls = item.passed ? 'passed' : item.final ? 'failed' : 'fixing';
  const Icon = item.passed ? ShieldCheck : item.final ? ShieldX : ShieldAlert;
  const met = item.criteria.filter((c) => c.status === 'met').length;
  return (
    <div className={`acceptance-card ${cls}`}>
      <button className="acceptance-head" onClick={() => setOpen(!open)}>
        <Icon size={16} />
        <b>{item.passed ? '验收通过' : '验收没通过'}</b>
        <span className="muted small">
          {SUPERVISOR_NAME} · 第 {item.round} 轮
        </span>
        {item.criteria.length > 0 && (
          <span className="chip">
            {met}/{item.criteria.length} 条满足
          </span>
        )}
        {item.check && (
          <span className={`chip ${item.check.ok ? 'ok' : 'bad'}`} title={item.check.command}>
            检查命令{item.check.ok ? '通过' : '没通过'}
          </span>
        )}
        <span className="muted small push-right">{fmtClock(item.ts)}</span>
        <ChevronRight size={14} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && (
        <div className="acceptance-body">
          {item.summary && <Markdown text={item.summary} />}
          {item.criteria.length > 0 && <CriteriaList items={item.criteria} />}
          {item.issues.length > 0 && (
            <div className="plan-sec">
              <div className="plan-sec-title">发现的问题</div>
              <ul className="issue-list">
                {item.issues.map((x, i) => (
                  <li key={i}>
                    <span className={`sev ${x.severity}`}>{SEVERITY[x.severity]}</span>
                    <span>
                      {x.description}
                      {x.file && <code className="issue-file">{x.file}</code>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!item.passed && (
            <div className="acceptance-next">
              {item.final
                ? '不再返工了（返工轮数用完了，或者这种协作方式里没有能改文件的角色）。可以看看上面差在哪，再交代一次。'
                : '差的地方已经交给大家返工，改完再验收一次。'}
            </div>
          )}

        </div>
      )}
    </div>
  );
}

/** 时间线上的「蓝图更新了」：点开看那一版 */
export function BlueprintRow({ item }: { item: Extract<Item, { kind: 'blueprint' }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="blueprint-row">
      <button className="blueprint-head" onClick={() => setOpen(!open)}>
        <MapIcon size={13} />
        <span>
          项目蓝图更新到第 {item.version} 版<span className="muted">（{item.by === 'user' ? '你改的' : `${PLANNER_NAME}写的`}）</span>
        </span>
        <span className="muted small push-right">{fmtClock(item.ts)}</span>
        <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && (
        <div className="blueprint-body">
          {item.markdown.trim() ? <Markdown text={item.markdown} /> : <div className="muted small">（清空了）</div>}
        </div>
      )}
    </div>
  );
}

// ---------------- 右边栏 ----------------

/** 当前任务的计划和进度：目标、进度条、监工最近的判断、验收结论、各条验收标准、步骤 */
export function PlanSide({ view }: { view: RunView }) {
  const plan = view.plan;
  if (!plan) return null;
  const crit = plan.spec?.criteria ?? [];
  const score = crit.length ? crit.reduce((n, c) => n + CRIT_SCORE[view.criteria[c.id]?.status ?? 'unknown'], 0) / crit.length : 0;
  const check = view.lastCheck;
  const acc = view.acceptance;
  const progress = acc?.passed
    ? 100
    : check && check.checkKind !== 'review' && check.progress !== undefined
      ? check.progress
      : score > 0
        ? Math.round(score * 100)
        : undefined;
  return (
    <div className="side-section">
      <div className="side-title side-title-row">
        <span>任务计划</span>
        <span className={`chip cx-${plan.complexity}`} title={COMPLEXITY_HELP[plan.complexity]}>
          {COMPLEXITY_LABEL[plan.complexity]}
          {plan.version > 1 ? ` · 第 ${plan.version} 版` : ''}
        </span>
      </div>
      {plan.complexity === 'trivial' ? (
        <div className="muted small">只是问问题，不做计划、不验收。</div>
      ) : (
        <div className="side-plan">
          {plan.spec?.goal && <div className="side-goal">{plan.spec.goal}</div>}
          {progress !== undefined && <Progress value={progress} />}
          {check && (
            <div className="side-check" title={check.summary}>
              <Eye size={12} />
              <span>{SUPERVISOR_NAME}</span>
              <Verdict v={check.verdict} />
              <span className="muted small push-right">{fmtClock(check.ts)}</span>
            </div>
          )}
          {acc && (
            <div className={`side-accept ${acc.passed ? 'passed' : acc.final ? 'failed' : 'fixing'}`}>
              {acc.passed ? <ShieldCheck size={13} /> : acc.final ? <ShieldX size={13} /> : <ShieldAlert size={13} />}
              第 {acc.round} 轮验收{acc.passed ? '通过' : acc.final ? '没通过' : '没通过，在返工'}
            </div>
          )}
          {crit.length > 0 && (
            <CriteriaList compact items={crit.map((c) => ({ id: c.id, text: c.text, status: view.criteria[c.id]?.status, note: view.criteria[c.id]?.note }))} />
          )}
          {plan.steps.length > 0 && (
            <ol className="side-steps">
              {plan.steps.map((s) => (
                <li key={s.id} className={s.done ? 'done' : ''} title={[s.title, s.ownerName && `负责：${s.ownerName}`].filter(Boolean).join('\n')}>
                  <span className="crit-id">{s.id}</span>
                  <span className="side-step-title">{s.title}</span>
                  {s.ownerName && <span className="side-step-owner">{s.ownerName}</span>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

/** 项目组的项目蓝图：看最新的一版，点开查看全文、修改 */
export function BlueprintSide({
  groupId,
  blueprint,
  hasPlanner,
  writeDocs,
}: {
  groupId: string;
  blueprint?: RunView['blueprint'];
  hasPlanner: boolean;
  writeDocs: boolean;
}) {
  const [open, setOpen] = useState(false);
  const bp = blueprint?.markdown.trim() ? blueprint : undefined;
  if (!bp && !hasPlanner) return null;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpen(true);
    }
  };
  return (
    <div className="side-section">
      <div className="side-title side-title-row">
        <span>项目蓝图</span>
        <button className="link small" onClick={() => setOpen(true)}>
          {bp ? '查看和修改' : '自己先写'}
        </button>
      </div>
      {bp ? (
        <>
          <div className="muted small">
            第 {bp.version} 版 · {bp.by === 'user' ? '你改的' : `${PLANNER_NAME}写的`} · {relTime(bp.ts)}
          </div>
          <div className="side-blueprint" role="button" tabIndex={0} onClick={() => setOpen(true)} onKeyDown={onKey} title="点开查看全文、修改">
            <Markdown text={bp.markdown} />
          </div>
        </>
      ) : (
        <div className="muted small">
          还没有。{PLANNER_NAME}第一次做计划时会写：项目的目标、架构、约定、里程碑和关键决定。之后每个任务都参考它，需要时更新。
        </div>
      )}
      {open && <BlueprintDialog groupId={groupId} blueprint={bp} writeDocs={writeDocs} onClose={() => setOpen(false)} />}
    </div>
  );
}

function BlueprintDialog({
  groupId,
  blueprint,
  writeDocs,
  onClose,
}: {
  groupId: string;
  blueprint?: RunView['blueprint'];
  writeDocs: boolean;
  onClose: () => void;
}) {
  const current = blueprint?.markdown ?? '';
  // 没动过就一直显示最新的一版（规划师可能正在更新）；动过以后显示你改的
  const [draft, setDraft] = useState<string | null>(null);
  const [editBase, setEditBase] = useState(0);
  const [tab, setTab] = useState<'view' | 'edit'>(current ? 'view' : 'edit');
  const [saving, setSaving] = useState(false);
  const text = draft ?? current;
  const dirty = draft !== null && draft.trim() !== current.trim();
  const conflict = dirty && (blueprint?.version ?? 0) !== editBase;
  const tooLong = text.trim().length > BLUEPRINT_MAX;

  const edit = (v: string) => {
    if (draft === null) setEditBase(blueprint?.version ?? 0);
    setDraft(v);
  };
  const close = async () => {
    if (dirty && !(await askConfirm({ title: '改的内容还没保存', body: '关掉后这次的修改会丢掉。', confirmText: '不保存，关掉', danger: true }))) return;
    onClose();
  };
  const save = async () => {
    setSaving(true);
    try {
      await call('saveGroupBlueprint', groupId, text);
      toast(`蓝图已保存：${PLANNER_NAME}下次做计划时按新的来`, 'success');
      onClose();
    } catch (e) {
      toast(cleanError(e), 'error');
      setSaving(false);
    }
  };

  return (
    <Modal
      wide
      busy={saving}
      onClose={close}
      title={
        <span className="modal-title-icon">
          <MapIcon size={16} />
          项目蓝图{blueprint ? ` · 第 ${blueprint.version} 版` : ''}
        </span>
      }
      footer={
        <>
          <span className={`small foot-left ${tooLong ? 'danger' : 'muted'}`}>
            {text.trim().length} / {BLUEPRINT_MAX} 字
          </span>
          <button className="btn" onClick={close} disabled={saving}>
            {dirty ? '取消' : '关闭'}
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={saving || !dirty || tooLong}>
            {saving && <Spinner size={14} />}
            保存
          </button>
        </>
      }
    >
      <div className="seg">
        <button className={`seg-btn ${tab === 'view' ? 'active' : ''}`} onClick={() => setTab('view')}>
          预览
        </button>
        <button className={`seg-btn ${tab === 'edit' ? 'active' : ''}`} onClick={() => setTab('edit')}>
          修改
        </button>
      </div>
      {tab === 'view' ? (
        <div className="blueprint-view">{text.trim() ? <Markdown text={text} /> : <div className="muted">（还是空的，点「修改」写一份）</div>}</div>
      ) : (
        <textarea
          className="input textarea mono blueprint-edit"
          rows={18}
          value={text}
          onChange={(e) => edit(e.target.value)}
          placeholder={'用 Markdown 写，比如：\n## 目标\n## 架构\n## 约定\n## 里程碑\n## 关键决定'}
          spellCheck={false}
        />
      )}
      {conflict && (
        <div className="banner warn">
          <TriangleAlert size={16} />
          <div>
            {PLANNER_NAME}刚把蓝图更新到了第 {blueprint?.version} 版。保存会用你改的内容覆盖它（想先看新的：取消后重新打开）。
          </div>
        </div>
      )}
      <div className="hint muted">
        蓝图是整个项目的全貌：目标、架构、约定、里程碑、关键决定。{PLANNER_NAME}每次做计划时先读它，计划完按需要更新；你改的也会被它读到。
        {writeDocs ? '同时会写到项目文件夹的 .agentcollab/blueprint.md。' : ''}
      </div>
    </Modal>
  );
}

// ---------------- 设置 ----------------

/** 各种协作方式和规划师、监工怎么配合（设置页上的提示） */
export function oversightModeHint(style: GroupStyle): string | undefined {
  switch (style) {
    case 'pipeline':
      return `这个模式里的「规划者」负责实施方案，${PLANNER_NAME}在它之前定 spec 和验收标准；验收没通过时由「实现者」返工。`;
    case 'tdd':
      return `${PLANNER_NAME}的验收标准会交给「测试者」参考；验收没通过时由「实现者」返工。`;
    case 'lead':
      return `「主控」负责拆子任务，${PLANNER_NAME}在它之前定 spec 和验收标准。这个模式验收没通过时只报告、不自动返工。`;
    case 'arena':
      return '这个模式验收没通过时只报告、不自动返工。';
    case 'roundtable':
    case 'council':
    case 'debate':
    case 'review':
      return `讨论类的模式不改文件：${SUPERVISOR_NAME}验收没通过时只报告、不返工。`;
    case 'smart':
      return `负责人选了哪种方式，${PLANNER_NAME}和${SUPERVISOR_NAME}就按那种方式配合；选了讨论类的流程时，验收没通过只报告、不返工。`;
    default:
      return undefined;
  }
}

function OversightAgentRow({
  agent,
  model,
  choices,
  modelTip,
  onAgent,
  onModel,
}: {
  agent: AgentId;
  model?: string;
  choices: AgentId[];
  modelTip: string;
  onAgent: (a: AgentId) => void;
  onModel: (m: string) => void;
}) {
  const meta = useAgentMeta();
  const hint = meta(agent).modelHint;
  return (
    <div className="prow">
      <AgentAvatar agent={agent} size={26} />
      <AgentSelect value={agent} choices={choices} onChange={onAgent} />
      <input
        className="input model"
        placeholder={hint ? `模型：${hint}` : modelTip}
        value={model ?? ''}
        onChange={(e) => onModel(e.target.value)}
        disabled={agent === 'mock'}
        spellCheck={false}
      />
      <span className="perm-fixed" title={PERMISSION_HELP.read}>
        {PERMISSION_LABELS.read}
      </span>
    </div>
  );
}

const LEVELS: TaskComplexity[] = ['trivial', 'simple', 'standard', 'complex'];

const intIn = (v: string, r: { min: number; max: number }) => Math.max(r.min, Math.min(r.max, Math.round(Number(v) || 0)));

/** 新建协作、项目组设置里的「规划师和监工」 */
export function OversightFields({
  planner,
  supervisor,
  choices,
  fallback,
  workers,
  style,
  onPlanner,
  onSupervisor,
}: {
  planner?: PlannerConfig | null;
  supervisor?: SupervisorConfig | null;
  choices: AgentId[];
  /** 打开时默认用哪个 agent */
  fallback: { planner: AgentId; supervisor: AgentId };
  /** 干活的成员用的 agent（监工和它们全是同一个时提醒一下） */
  workers: AgentId[];
  style: GroupStyle;
  onPlanner: (p: PlannerConfig | null) => void;
  onSupervisor: (s: SupervisorConfig | null) => void;
}) {
  const patchP = (p: Partial<PlannerConfig>) => planner && onPlanner({ ...planner, ...p });
  const patchS = (p: Partial<SupervisorConfig>) => supervisor && onSupervisor({ ...supervisor, ...p });
  const sameAgent = Boolean(supervisor && workers.length > 0 && workers.every((a) => a === supervisor.agent) && choices.some((a) => a !== supervisor.agent));
  const modeHint = oversightModeHint(style);
  return (
    <div className="oversight-fields">
      <div className="oversight-block">
        <Toggle checked={Boolean(planner)} onChange={(on) => onPlanner(on ? defaultPlanner(fallback.planner) : null)}>
          <b>{PLANNER_NAME}</b>：开工前写 spec 和分工计划，维护项目蓝图
        </Toggle>
        <div className="hint muted">
          每个任务先判断复杂度：只是问问题就直接回答；要动手的写 spec（目标、范围、验收标准）和分工计划（谁做哪一步、先后顺序），大家按计划干活。有不问清楚就没法做的，先问你。
        </div>
        {planner && (
          <>
            <OversightAgentRow
              agent={planner.agent}
              model={planner.model}
              choices={choices}
              modelTip="模型（默认；规划用强一点的模型更好）"
              onAgent={(agent) => patchP({ agent, model: undefined })}
              onModel={(model) => patchP({ model })}
            />
            <div className="options">
              <div className="option">
                <Toggle checked={planner.approve} onChange={(approve) => patchP({ approve })}>
                  计划先给我过目
                </Toggle>
                <div className="hint muted">你同意了再开工，也可以提意见让它改（只是问问题的不用过目）</div>
              </div>
              <div className="option">
                <Toggle checked={planner.writeDocs} onChange={(writeDocs) => patchP({ writeDocs })}>
                  写进项目文件夹
                </Toggle>
                <div className="hint muted">把 spec 和蓝图写到 .agentcollab/ 目录，方便你和 agent 随时翻看（git 仓库里会自动忽略这个目录）</div>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="oversight-block">
        <Toggle checked={Boolean(supervisor)} onChange={(on) => onSupervisor(on ? defaultSupervisor(fallback.supervisor) : null)}>
          <b>{SUPERVISOR_NAME}</b>：盯着进度防跑偏，收尾前按验收标准验收
        </Toggle>
        <div className="hint muted">
          {style === 'auto' || style === 'smart'
            ? `干活时隔几步检查一次进展：跑偏了及时纠正，连续没进展就请${PLANNER_NAME}重新规划，再不行问你；做完后逐条验收，没通过就返工。只读，不改文件。`
            : '干活时隔几步检查一次进展，跑偏了把纠偏意见附在之后发给大家的提示词里；做完后逐条验收，没通过就返工。只读，不改文件。'}
        </div>
        {supervisor && (
          <>
            <OversightAgentRow
              agent={supervisor.agent}
              model={supervisor.model}
              choices={choices}
              modelTip="模型（默认）"
              onAgent={(agent) => patchS({ agent, model: undefined })}
              onModel={(model) => patchS({ model })}
            />
            {sameAgent && <div className="hint warn-text">建议给{SUPERVISOR_NAME}换一个和干活的成员不同的 agent：换个模型来检查，更容易发现问题。</div>}
            <div className="options">
              <div className="option">
                <label className="option-label">验收没通过时最多返工几轮</label>
                <input
                  className="input num"
                  type="number"
                  min={FIX_ROUNDS.min}
                  max={FIX_ROUNDS.max}
                  value={String(supervisor.fixRounds)}
                  onChange={(e) => patchS({ fixRounds: intIn(e.target.value, FIX_ROUNDS) })}
                />
                <div className="hint muted">0 表示只验收、不返工</div>
              </div>
              <div className="option">
                <label className="option-label">一步做了多久去看一眼（分钟）</label>
                <input
                  className="input num"
                  type="number"
                  min={PEEK_MIN.min}
                  max={PEEK_MIN.max}
                  value={String(supervisor.peekMin)}
                  onChange={(e) => patchS({ peekMin: intIn(e.target.value, PEEK_MIN) })}
                />
                <div className="hint muted">某一步做得很久时去看看有没有跑偏（不打断它），0 表示不看</div>
              </div>
              <div className="option wide">
                <label className="option-label">验收前先运行的检查命令（可选）</label>
                <input
                  className="input mono"
                  placeholder="例如 npm test 或 pytest -q"
                  value={supervisor.checkCommand ?? ''}
                  maxLength={500}
                  onChange={(e) => patchS({ checkCommand: e.target.value })}
                  spellCheck={false}
                />
                <div className="hint muted">在项目文件夹里运行，没通过就算验收没通过</div>
              </div>
            </div>
          </>
        )}
      </div>

      {(planner || supervisor) && (
        <details className="oversight-levels">
          <summary>监督的力度按任务复杂度自动调整：简单的少花时间，复杂的多把关</summary>
          <ul>
            {LEVELS.map((k) => (
              <li key={k}>
                <b>{COMPLEXITY_LABEL[k]}</b>：{COMPLEXITY_HELP[k]}
              </li>
            ))}
          </ul>
          {!planner && <div className="muted small">没有{PLANNER_NAME}时按「中等」来：没有写好的验收标准，{SUPERVISOR_NAME}对照你的原话验收。</div>}
        </details>
      )}
      {modeHint && (planner || supervisor) && <div className="hint muted">{modeHint}</div>}
    </div>
  );
}
