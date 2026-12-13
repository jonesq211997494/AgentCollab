// 「CEO」栏：你和 CEO 的对话。CEO 替你管理整个公司（所有员工和项目组）、直接和你对接：你只说要做什么，
// 它决定交给哪个项目组、由谁来做，人手不够就招聘新员工、组建项目组，做完了向你汇报。
// 还没任命时是任命表单；任命后左边是对话（你的话、CEO 的回复、它做了的事、等你批准的提议、项目组交回的结果），
// 右边是公司概况（实时状态、交下去的任务、等你批准的提议、员工、项目组）。
import {
  ArrowDown,
  Ban,
  Check,
  CircleAlert,
  CircleCheck,
  CircleX,
  ClipboardList,
  Crown,
  Eye,
  FolderOpen,
  Hand,
  Hourglass,
  IdCard,
  SendHorizontal,
  Settings2,
  ShieldCheck,
  ShieldX,
  Square,
  UserMinus,
  UserPlus,
  UserX,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CEO_ACTION_LABEL, CEO_HIRE_LABEL, CEO_LIMITS, CEO_PID, defaultCeoConfig } from '../../../shared/ceo';
import { folderName } from '../../../shared/memory';
import { SUPERVISOR_NAME } from '../../../shared/oversight';
import type { AgentId, CeoActionType, CeoConfig, CeoHirePolicy, CeoStatus, CeoSummary } from '../../../shared/types';
import { call, cleanError } from '../api';
import { addedAgentIds, defaultStaffAgent, loadCeo, openAddAgent, openEmployee, openGroup, setupCeo, toast, useStore } from '../store';
import type { Item, ProposalView, RunView } from '../timeline';
import { AgentSelect } from './AgentSelect';
import { BoardPanel } from './BoardPanel';
import { GroupStatusBadge } from './GroupPage';
import { Markdown } from './Markdown';
import { EmployeeAvatar, employeeLine } from './Staff';
import { AskCard, NoteRow, PhaseRow, TurnCard } from './Timeline';
import { AgentAvatar, Modal, Spinner, Toggle, fmtClock, fmtCost, fmtDuration, fmtTokens, useAgentMeta, useNow, SideBackdrop, SideToggle } from './ui';

const clock = fmtClock;

/** 输入框里还没发出去的话（切到别的栏目再回来还在） */
let draftText = '';

export function CeoPage() {
  const ceo = useStore((s) => s.ceo);
  const view = useStore((s) => s.ceoView);

  useEffect(() => {
    void loadCeo();
  }, []);

  if (!ceo || !view.loaded)
    return (
      <div className="page center muted">
        <Spinner /> 正在加载…
      </div>
    );
  if (!ceo.config) return <CeoAppoint />;
  return <CeoContent summary={ceo} config={ceo.config} view={view} />;
}

// ---------------- 状态 ----------------

const CEO_STATUS: Record<CeoStatus, { label: string; cls: string }> = {
  idle: { label: '空闲', cls: 'idle' },
  running: { label: '在想、在安排', cls: 'running' },
  waiting: { label: '等你批准', cls: 'waiting' },
};

function CeoStatusBadge({ status }: { status: CeoStatus }) {
  const m = CEO_STATUS[status];
  return (
    <span className={`status-badge ${m.cls}`}>
      {status === 'running' ? <Spinner size={13} /> : status === 'waiting' ? <Hourglass size={13} /> : <CircleCheck size={13} />}
      {m.label}
    </span>
  );
}

/** CEO 的头像：一顶皇冠 */
export function CeoAvatar({ size = 28 }: { size?: number }) {
  return (
    <span className="ceo-avatar" style={{ width: size, height: size }} aria-hidden>
      <Crown size={Math.round(size * 0.52)} />
    </span>
  );
}

// ---------------- 任命和设置 ----------------

/** 表单里的 CEO 设置（人数上限先存成文字，方便输入） */
interface CeoDraft {
  name: string;
  agent: AgentId;
  model: string;
  guidance: string;
  hire: CeoHirePolicy;
  maxStaff: string;
  report: boolean;
}

function draftOf(c: CeoConfig): CeoDraft {
  return { name: c.name, agent: c.agent, model: c.model ?? '', guidance: c.guidance ?? '', hire: c.hire, maxStaff: String(c.maxStaff), report: c.report };
}

function configOf(d: CeoDraft): CeoConfig {
  const n = Math.round(Number(d.maxStaff));
  return {
    name: d.name.trim(),
    agent: d.agent,
    ...(d.model.trim() ? { model: d.model.trim() } : {}),
    ...(d.guidance.trim() ? { guidance: d.guidance.trim() } : {}),
    hire: d.hire,
    maxStaff: Number.isFinite(n) && n > 0 ? n : CEO_LIMITS.defaultStaff,
    report: d.report,
  };
}

function CeoFields({ f, onChange, lockAgent }: { f: CeoDraft; onChange: (p: Partial<CeoDraft>) => void; lockAgent?: boolean }) {
  const settings = useStore((s) => s.settings);
  const staff = useStore((s) => s.employees.length);
  const meta = useAgentMeta();
  const choices = useMemo(() => {
    const list: AgentId[] = addedAgentIds(settings, false);
    if (settings?.showMockAgent || f.agent === 'mock') list.push('mock');
    if (!list.includes(f.agent)) list.push(f.agent);
    return list;
  }, [settings, f.agent]);
  const hint = meta(f.agent).modelHint;
  const max = Math.round(Number(f.maxStaff));

  return (
    <div className="lesson-form ceo-form">
      <div className="field-row">
        <label className="field">
          <span className="field-label">称呼</span>
          <input
            className="input"
            placeholder="例如「CEO」「王总」"
            maxLength={CEO_LIMITS.name}
            value={f.name}
            onChange={(e) => onChange({ name: e.target.value })}
          />
          <span className="hint muted">对话里、它交给项目组的任务上显示的名字，不能和员工重名</span>
        </label>
        <label className="field">
          <span className="field-label">公司人数上限</span>
          <input
            className="input"
            type="number"
            min={CEO_LIMITS.minStaff}
            max={CEO_LIMITS.maxStaff}
            value={f.maxStaff}
            onChange={(e) => onChange({ maxStaff: e.target.value })}
          />
          <span className="hint muted">
            现在有 {staff} 名员工；CEO 招人不会超过这个数（{CEO_LIMITS.minStaff}–{CEO_LIMITS.maxStaff}）
            {Number.isFinite(max) && max > 0 && max < staff && <span className="warn-text">比现在的人数少：CEO 不会再招人，也不会因此裁人</span>}
          </span>
        </label>
      </div>
      <div className="field-row">
        <div className="field">
          <span className="field-label">用哪个 agent 思考</span>
          <AgentSelect value={f.agent} choices={choices} onChange={(agent) => onChange({ agent, model: '' })} disabled={lockAgent} />
          <span className="hint muted">
            {lockAgent ? 'CEO 正在处理事情：等它处理完（或者先停止）再换' : 'CEO 只管人和安排、不改文件（只读）。它招人时没指定 agent 就用这个'}
          </span>
        </div>
        <label className="field">
          <span className="field-label">模型</span>
          <input
            className="input"
            placeholder={hint ? `默认；例如 ${hint}` : '默认'}
            value={f.model}
            disabled={f.agent === 'mock' || lockAgent}
            spellCheck={false}
            onChange={(e) => onChange({ model: e.target.value })}
          />
        </label>
      </div>
      <div className="field">
        <span className="field-label">招人</span>
        <div className="seg" role="radiogroup" aria-label="招人">
          {(['auto', 'ask'] as const).map((h) => (
            <button key={h} type="button" role="radio" aria-checked={f.hire === h} className={`seg-btn ${f.hire === h ? 'active' : ''}`} onClick={() => onChange({ hire: h })}>
              {CEO_HIRE_LABEL[h]}
            </button>
          ))}
        </div>
        <span className="hint muted">
          {f.hire === 'ask' ? '每次招人先提议，你点了「批准」才招' : '缺对口的人、人手不够时直接招（不超过人数上限）'}；解聘一定先问你
        </span>
      </div>
      <Toggle checked={f.report} onChange={(report) => onChange({ report })}>
        交下去的任务做完后，由 CEO 主动向我汇报结果（关掉的话只提醒一下）
      </Toggle>
      <label className="field">
        <span className="field-label">经营方针</span>
        <textarea
          className="input textarea"
          rows={4}
          maxLength={CEO_LIMITS.guidance}
          placeholder="可选：你希望 CEO 怎么管。例如「能用现有员工就不招人」「前端的活交给小林」「汇报控制在三行以内」"
          value={f.guidance}
          onChange={(e) => onChange({ guidance: e.target.value })}
        />
        <span className="hint muted">每次都会告诉它，它会照着做</span>
      </label>
    </div>
  );
}

function CeoAppoint() {
  const settings = useStore((s) => s.settings);
  const [f, setF] = useState<CeoDraft>(() => draftOf(defaultCeoConfig(defaultStaffAgent())));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const noAgent = addedAgentIds(settings, false).length === 0 && !settings?.showMockAgent;

  const appoint = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const s = await setupCeo(configOf(f));
      toast(`${s.config?.name ?? 'CEO'} 上任了`, 'success', { detail: '有事直接跟它说' });
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-inner narrow ceo-appoint">
        <div className="ceo-appoint-intro">
          <span className="empty-state-icon">
            <Crown size={22} />
          </span>
          <h2>给公司任命一位 CEO</h2>
          <p className="muted">你只说要做什么，CEO 安排项目组和人手，做完向你汇报。它只管人和安排，自己不改文件。</p>
          <ul className="ceo-points muted small">
            <li>组建项目组只用你在对话里给过的文件夹（写完整路径）和已有项目组的文件夹</li>
            <li>招人可以直接招，也可以先问你；解聘一定先问你</li>
          </ul>
        </div>
        <div className="card">
          <div className="card-title">CEO 的设置</div>
          {noAgent && (
            <div className="banner warn small">
              <CircleAlert size={15} />
              <span>
                还没有添加 agent：CEO 和员工都要用 agent 来思考、干活。
                <button className="link" onClick={() => openAddAgent('local')}>
                  添加 agent
                </button>
              </span>
            </div>
          )}
          <CeoFields
            f={f}
            onChange={(p) => {
              setF({ ...f, ...p });
              setError('');
            }}
          />
          <div className="row ceo-appoint-foot">
            {error && <span className="form-error">{error}</span>}
            <button className="btn primary" onClick={() => void appoint()} disabled={busy}>
              {busy ? <Spinner size={14} /> : <Crown size={15} />}
              任命
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CeoSettingsDialog({ config, running, onClose }: { config: CeoConfig; running: boolean; onClose: () => void }) {
  const [f, setF] = useState<CeoDraft>(() => draftOf(config));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await setupCeo(configOf(f));
      toast('已保存 CEO 的设置', 'success');
      onClose();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="CEO 设置"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {error && <span className="form-error">{error}</span>}
          <button className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={busy}>
            {busy ? <Spinner size={14} /> : <Check size={14} />}
            保存
          </button>
        </>
      }
    >
      <CeoFields
        f={f}
        lockAgent={running}
        onChange={(p) => {
          setF({ ...f, ...p });
          setError('');
        }}
      />
    </Modal>
  );
}

// ---------------- 对话 ----------------

function CeoContent({ summary, config, view }: { summary: CeoSummary; config: CeoConfig; view: RunView }) {
  const meta = useAgentMeta();
  const staff = useStore((s) => s.employees.length);
  // 这一栏藏着的时候来了新消息滚不动：切回来时再滚到最新
  const visible = useStore((s) => s.section === 'ceo');
  const running = summary.status === 'running';
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setShowJump(true);
  }, [view.lastSeq, visible]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (stick.current) setShowJump(false);
  };
  const jump = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setShowJump(false);
  };

  // 正在处理的事从第几条开始（之前没回答的问题已经过期了）
  const openFrom = useMemo(() => {
    const cur = view.ceoTurn;
    if (!cur) return Infinity;
    for (let i = view.items.length - 1; i >= 0; i--) {
      const it = view.items[i];
      if (it.kind === 'ceoTurn' && it.state === 'start' && it.turnKey === cur.turnKey) return i;
    }
    return Infinity;
  }, [view.items, view.ceoTurn]);

  const stop = async () => {
    setStopping(true);
    try {
      await call('cancelCeo');
    } catch (e) {
      setStopping(false);
      toast(cleanError(e), 'error');
    }
  };

  const st = view.stats[CEO_PID];
  const hasMessages = view.items.some((it) => it.kind === 'ceoMessage');

  const renderItem = (it: Item, index: number) => {
    switch (it.kind) {
      case 'ceoConfig':
        return <CeoConfigRow key={it.key} item={it} />;
      case 'ceoMessage':
        return (
          <div key={it.key} className="msg-row">
            <div className="msg-bubble">
              <div className="msg-meta">你 · {clock(it.ts)}</div>
              <div className="msg-text">{it.text}</div>
            </div>
          </div>
        );
      case 'ceoReply':
        return <CeoReply key={it.key} item={it} name={config.name} />;
      case 'ceoAction':
        return <ActionRow key={it.key} item={it} />;
      case 'ceoProposal': {
        const p = view.proposals[it.proposalId];
        return p ? <ProposalCard key={it.key} p={p} name={config.name} /> : null;
      }
      case 'ceoTeam':
        return <TeamResultRow key={it.key} item={it} expanded={it.state === 'waiting' || !config.report} />;
      case 'ceoTurn':
        return <TurnEndRow key={it.key} item={it} name={config.name} />;
      case 'note':
        return <NoteRow key={it.key} item={it} />;
      case 'phase':
        return <PhaseRow key={it.key} item={it} />;
      case 'ask': {
        const ask = view.asks[it.askId];
        return ask ? (
          <AskCard
            key={it.key}
            ask={ask}
            runId="ceo"
            canAnswer={running && index > openFrom}
            onAnswer={(askId, choice, note) => call('answerCeo', askId, choice, note)}
          />
        ) : null;
      }
      case 'turn': {
        const t = view.turns[it.turnId];
        // CEO 想的过程先收起来：它对你说的话、做了的事在下面单独列出
        return t ? <TurnCard key={it.key} turn={t} name={config.name} role="想一想、做安排" defaultCollapsed quiet avatar={(size) => <CeoAvatar size={size} />} /> : null;
      }
      default:
        return null;
    }
  };

  return (
    <div className="run-page ceo-page">
      <header className="run-header">
        <div className="run-title-row">
          <span className="run-mode-icon">
            <Crown size={18} />
          </span>
          <h1 title={config.name}>{config.name}</h1>
          <CeoStatusBadge status={summary.status} />
          <div className="run-actions">
            {running && (
              <button className="btn danger-outline" onClick={() => void stop()} disabled={stopping} title="让 CEO 停下手上的事（已经交给项目组的任务不受影响）">
                {stopping ? <Spinner size={14} /> : <Square size={14} />}
                停止
              </button>
            )}
            <button className="btn" onClick={() => setEditing(true)} title="改称呼、用的 agent、招人方式、人数上限、经营方针">
              <Settings2 size={15} />
              CEO 设置
            </button>
            <SideToggle />
          </div>
        </div>
        <div className="run-meta">
          <span className="ceo-meta-agent">
            <AgentAvatar agent={config.agent} size={16} />
            {meta(config.agent).name}
            {config.model ? ` · ${config.model}` : ''}
          </span>
          <span>{CEO_HIRE_LABEL[config.hire]}</span>
          <span>
            员工 {staff} / {config.maxStaff}
          </span>
          <span>{config.report ? '做完主动汇报' : '做完只提醒'}</span>
          {st && st.turns > 0 && (
            <span>
              {st.turns} 次调用 · {fmtTokens(st.input + st.output)} tokens
              {st.cost ? ` · ${fmtCost(st.cost)}` : ''}
            </span>
          )}
        </div>
      </header>

      <div className="run-body">
        <div className="group-main">
          <div className="timeline-wrap">
            <div className="timeline" ref={scrollRef} onScroll={onScroll}>
              {view.items.map(renderItem)}
              {!hasMessages && <CeoWelcome config={config} />}
              {running && (
                <div className="working muted small">
                  <Spinner size={13} />
                  {config.name} 正在想、在安排…
                </div>
              )}
              {!running && summary.pending > 0 && (
                <div className="working muted small">
                  <Hand size={13} /> 有 {summary.pending} 个提议等你批准
                </div>
              )}
            </div>
            {showJump && (
              <button className="jump-btn" onClick={jump}>
                <ArrowDown size={14} /> 跳到最新
              </button>
            )}
          </div>
          <CeoComposer config={config} summary={summary} />
        </div>
        <SideBackdrop /> 
        <CeoSide view={view} summary={summary} config={config} />
      </div>
      {editing && <CeoSettingsDialog config={config} running={running} onClose={() => setEditing(false)} />}
    </div>
  );
}

function CeoWelcome({ config }: { config: CeoConfig }) {
  const n = config.name;
  return (
    <div className="group-welcome">
      <b>{n} 上任了，有事直接跟它说</b>
      <ul>
        <li>
          说你想做什么，比如「在 ~/projects/todo 里做一个待办清单网页」。{n}会看公司里谁合适：交给合适的项目组；没有就组建一个，人手不够就
          {config.hire === 'ask' ? '提议招人（你批准了才招）' : '招聘新员工'}。
        </li>
        <li>要组建新项目组时，在消息里写上项目文件夹的完整路径（文件夹要先建好）。{n}只用你给过的文件夹和已有项目组的文件夹。</li>
        <li>
          {config.report ? `交下去的任务做完了，${n}会主动告诉你结果；` : '交下去的任务做完了会提醒你（在「CEO 设置」里打开主动汇报，就由 CEO 来总结）；'}
          窗口不在前台时弹系统通知。
        </li>
        <li>问它公司的情况、让它调整人手：「现在谁在忙？」「前端组进展怎么样？」「把小林调到测试组」「给小林加上测试的技能」。</li>
        <li>解聘员工一定先问你。{n}自己不改文件，活都由项目组干；它交下去的任务在各个项目组里也看得到。</li>
      </ul>
    </div>
  );
}

function CeoConfigRow({ item }: { item: Extract<Item, { kind: 'ceoConfig' }> }) {
  const meta = useAgentMeta();
  const c = item.config;
  const brief = `用 ${meta(c.agent).name}${c.model ? `（${c.model}）` : ''} · ${CEO_HIRE_LABEL[c.hire]} · 人数上限 ${c.maxStaff}${c.report ? ' · 做完主动汇报' : ''}`;
  return (
    <div className="config-row muted small">
      <Crown size={13} />
      <span>{item.reason === 'created' ? `任命了 CEO「${c.name}」 · ${brief}` : `CEO 的设置已修改 · 「${c.name}」 · ${brief}`}</span>
      <span className="push-right">{clock(item.ts)}</span>
    </div>
  );
}

function CeoReply({ item, name }: { item: Extract<Item, { kind: 'ceoReply' }>; name: string }) {
  return (
    <div className="ceo-reply">
      <CeoAvatar size={30} />
      <div className="ceo-reply-bubble">
        <div className="ceo-reply-meta">
          <b>{name}</b> · {clock(item.ts)}
        </div>
        <Markdown text={item.text} />
      </div>
    </div>
  );
}

const ACTION_ICON: Record<CeoActionType, LucideIcon> = {
  hire: UserPlus,
  create_team: UsersRound,
  add_to_team: UserPlus,
  remove_from_team: UserMinus,
  assign: ClipboardList,
  update_employee: IdCard,
  fire: UserX,
  look: Eye,
};

function ActionRow({ item }: { item: Extract<Item, { kind: 'ceoAction' }> }) {
  const [open, setOpen] = useState(false);
  const hasGroup = useStore((s) => Boolean(item.groupId) && s.groups.some((g) => g.id === item.groupId));
  const hasEmployee = useStore((s) => Boolean(item.employeeId) && s.employees.some((e) => e.id === item.employeeId));
  const Icon = item.ok ? ACTION_ICON[item.action] : CircleX;
  // 外面一层占满时间线的宽度（居中），里面一层往右缩进，和 CEO 的回复对齐
  return (
    <div className="ceo-action-row">
      <div className={`ceo-action ${item.ok ? 'ok' : 'failed'} ${item.action}`}>
        <div className="ceo-action-line">
          <Icon size={14} />
          <span className="ceo-action-tag">{CEO_ACTION_LABEL[item.action]}</span>
          <span className="ceo-action-text">{item.ok ? item.text : `没办成：${item.text}`}</span>
          {item.detail && (
            <button className="link small" onClick={() => setOpen(!open)}>
              {open ? '收起' : '看了什么'}
            </button>
          )}
          {item.ok && hasGroup && item.action !== 'look' && (
            <button className="link small" onClick={() => openGroup(item.groupId!)}>
              打开项目组
            </button>
          )}
          {item.ok && !item.groupId && hasEmployee && item.action !== 'look' && (
            <button className="link small" onClick={() => openEmployee(item.employeeId!)}>
              看档案
            </button>
          )}
          <span className="push-right muted small">{clock(item.ts)}</span>
        </div>
        {!item.ok && item.error && <div className="ceo-action-error small">{item.error}</div>}
        {open && item.detail && <pre className="ceo-action-detail">{item.detail}</pre>}
      </div>
    </div>
  );
}

function ProposalCard({ p, name }: { p: ProposalView; name: string }) {
  const meta = useAgentMeta();
  const hasEmployee = useStore((s) => Boolean(p.decision?.employeeId) && s.employees.some((e) => e.id === p.decision?.employeeId));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'yes' | 'no' | null>(null);
  const d = p.decision;

  const decide = async (approve: boolean) => {
    setBusy(approve ? 'yes' : 'no');
    try {
      await call('decideCeoProposal', p.proposalId, approve, note.trim() || undefined);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const h = p.hire;
  return (
    <div className={`ask-card ceo-proposal ${d ? 'answered' : 'pending'}`}>
      <div className="ask-head">
        {p.action === 'hire' ? <UserPlus size={16} /> : <UserX size={16} />}
        <span>{d ? '你的决定' : `${name} 的提议，等你批准`}</span>
      </div>
      <div className="ask-question">{p.text}</div>
      {h && (
        <div className="ceo-hire-brief small">
          <AgentAvatar agent={h.agent} size={18} />
          <span>
            {meta(h.agent).name}
            {h.model ? ` · ${h.model}` : ''}
          </span>
          {h.focus && <span className="muted">主攻：{h.focus}</span>}
          {(h.skills ?? []).map((s) => (
            <span key={s} className="chip">
              {s}
            </span>
          ))}
          {h.intro && <div className="muted ceo-hire-intro">{h.intro}</div>}
        </div>
      )}
      {p.reason && <div className="ask-detail muted">理由：{p.reason}</div>}
      {d ? (
        <div className={`ask-answer ${d.approved && d.ok === false ? 'warn-text' : ''}`}>
          {d.approved ? d.ok === false ? <CircleAlert size={15} /> : <CircleCheck size={15} /> : <Ban size={15} />}
          {d.approved ? (d.ok === false ? `你批准了，但没办成：${d.error ?? '原因不明'}` : p.action === 'hire' ? '你批准了，已经招进来' : '你批准了，已经解聘') : '你拒绝了'}
          {d.note && <span className="ask-note">：{d.note}</span>}
          {d.approved && d.ok !== false && hasEmployee && (
            <button className="link small" onClick={() => openEmployee(d.employeeId!)}>
              看档案
            </button>
          )}
        </div>
      ) : (
        <>
          <textarea
            className="input textarea"
            rows={2}
            placeholder="补充说明（可选）：比如为什么拒绝、换谁更合适"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="ask-actions">
            <button className="btn primary" disabled={busy !== null} onClick={() => void decide(true)}>
              {busy === 'yes' && <Spinner size={14} />}
              批准
            </button>
            <button className="btn" disabled={busy !== null} onClick={() => void decide(false)}>
              {busy === 'no' && <Spinner size={14} />}
              拒绝
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const TEAM_WORD = { done: '做完了', failed: '没做成', cancelled: '被停止了', interrupted: '被中断了', waiting: '在等你回复' } as const;

function TeamResultRow({ item, expanded }: { item: Extract<Item, { kind: 'ceoTeam' }>; expanded: boolean }) {
  const exists = useStore((s) => s.groups.some((g) => g.id === item.groupId));
  const [open, setOpen] = useState(expanded);
  const unaccepted = item.state === 'done' && item.accepted === false;
  const Icon =
    item.state === 'done'
      ? unaccepted
        ? ShieldX
        : item.accepted
          ? ShieldCheck
          : CircleCheck
      : item.state === 'failed'
        ? CircleX
        : item.state === 'waiting'
          ? Hand
          : item.state === 'cancelled'
            ? Ban
            : CircleAlert;
  return (
    <div className={`ceo-team ${unaccepted ? 'unaccepted' : item.state}`}>
      <div className="ceo-team-head">
        <Icon size={15} />
        <b>
          「{item.group}」{TEAM_WORD[item.state]}
        </b>
        {item.state === 'done' && item.accepted === true && <span className="chip ok">{SUPERVISOR_NAME}验收通过</span>}
        {unaccepted && <span className="chip bad">{SUPERVISOR_NAME}验收没通过</span>}
        <span className="ceo-team-title" title={item.title}>
          {item.title}
        </span>
        {item.text && !open && (
          <button className="link small" onClick={() => setOpen(true)}>
            {item.state === 'waiting' ? '看问题' : '看结果'}
          </button>
        )}
        {exists && (
          <button className="link small push-right" onClick={() => openGroup(item.groupId)}>
            {item.state === 'waiting' ? '去回复' : '打开项目组'}
          </button>
        )}
      </div>
      {item.text && open && (
        <div className="ceo-team-text">
          <Markdown text={item.text} />
        </div>
      )}
    </div>
  );
}

function TurnEndRow({ item, name }: { item: Extract<Item, { kind: 'ceoTurn' }>; name: string }) {
  if (item.state === 'start' || item.state === 'done') return null;
  const m = {
    failed: { Icon: CircleX, text: `${name} 没能处理完「${item.title}」` },
    cancelled: { Icon: Ban, text: '已停止' },
    interrupted: { Icon: CircleAlert, text: '已中断' },
  }[item.state];
  return (
    <div className={`status-row ${item.state}`}>
      <m.Icon size={16} />
      <b>{m.text}</b>
      {item.error && <span className="status-error">{item.error}</span>}
      {item.state === 'failed' && <span className="status-error muted">可以再说一次；总是失败的话，在「CEO 设置」里换个 agent。</span>}
    </div>
  );
}

function CeoComposer({ config, summary }: { config: CeoConfig; summary: CeoSummary }) {
  const [text, setTextState] = useState(() => draftText);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const setText = (t: string) => {
    draftText = t;
    setTextState(t);
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    try {
      await call('sendCeoMessage', t);
      setText('');
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const n = config.name;
  const hint =
    summary.status === 'running'
      ? `${n}正在处理上一件事：现在发的消息会排队，处理完接着看`
      : summary.pending
        ? `有 ${summary.pending} 个提议等你批准（点上面卡片里的「批准」或「拒绝」）`
        : `${n}会安排合适的项目组和员工；要组建新项目组，在消息里写上文件夹的完整路径`;

  return (
    <div className="composer">
      <div className="composer-box composer-dock">
        <textarea
          ref={ref}
          className="composer-input"
          rows={2}
          value={text}
          placeholder={`对 ${n} 说点什么…`}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onKeyDown={(e) => {
            // 输入法正在选字时的回车不算发送
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !composing.current && e.keyCode !== 229) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            <span className="composer-shortcut">Enter 发送 · Shift+Enter 换行</span>
          </div>
          <div className="composer-toolbar-right">
            <button className="btn primary" onClick={() => void send()} disabled={!text.trim() || sending}>
              {sending ? <Spinner size={14} /> : <SendHorizontal size={14} />}
              发送
            </button>
          </div>
        </div>
      </div>
      <div className="composer-hint muted small">
        <span>
          {hint}
          {summary.queued > 0 ? ` · 还有 ${summary.queued} 件事排队` : ''}
        </span>
      </div>
    </div>
  );
}

// ---------------- 右栏：公司概况 ----------------

function CeoSide({ view, summary, config }: { view: RunView; summary: CeoSummary; config: CeoConfig }) {
  const employees = useStore((s) => s.employees);
  const groups = useStore((s) => s.groups);
  const running = summary.status === 'running';
  const now = useNow(running);
  const [busy, setBusy] = useState<string>();
  const pending = Object.values(view.proposals).filter((p) => !p.decision);
  // 员工在哪些项目组、有没有在干活
  const teamsOf = (id: string) => groups.filter((g) => g.members.some((m) => m.employeeId === id));

  const decide = async (p: ProposalView, approve: boolean) => {
    setBusy(p.proposalId);
    try {
      await call('decideCeoProposal', p.proposalId, approve);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <aside className="run-side ceo-side">
      <BoardPanel items={summary.board ?? []} running={running} />
      <div className="side-section">
        <div className="side-title">实时状态</div>
        {running && view.ceoTurn ? (
          <div className="now-task">
            <div className="now-task-title">正在处理：{view.ceoTurn.title}</div>
            <div className="muted small">已经 {fmtDuration(now - view.ceoTurn.startTs)}</div>
          </div>
        ) : (
          <div className="muted small">空闲。有事直接跟 {config.name} 说。</div>
        )}
        {summary.queued > 0 && <div className="muted small">还有 {summary.queued} 件事等它处理</div>}
      </div>

      {pending.length > 0 && (
        <div className="side-section">
          <div className="side-title">等你批准</div>
          {pending.map((p) => (
            <div key={p.proposalId} className="ceo-side-proposal">
              <div className="small">{p.text}</div>
              <div className="row">
                <button className="btn primary xs" disabled={busy !== undefined} onClick={() => void decide(p, true)}>
                  {busy === p.proposalId && <Spinner size={12} />}
                  批准
                </button>
                <button className="btn xs" disabled={busy !== undefined} onClick={() => void decide(p, false)}>
                  拒绝
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="side-section">
        <div className="side-title">交下去的任务</div>
        {summary.tasks.length === 0 && <div className="muted small">没有还在做的。</div>}
        {summary.tasks.map((t) => {
          const g = groups.find((x) => x.id === t.groupId);
          return (
            <div key={`${t.groupId}-${t.ts}`} className="ceo-task">
              <div className="ceo-task-head">
                {g ? (
                  <button className="link" onClick={() => openGroup(t.groupId)} title={`打开「${t.group}」`}>
                    {t.group}
                  </button>
                ) : (
                  <span>{t.group}</span>
                )}
                <span className={`chip ${g?.status === 'waiting' ? 'warn' : t.started ? 'ok' : ''}`}>
                  {g?.status === 'waiting' ? '等你回复' : t.started ? '在做' : '排队中'}
                </span>
              </div>
              <div className="muted small ellipsis" title={t.title}>
                {t.title}
              </div>
            </div>
          );
        })}
      </div>

      <div className="side-section">
        <div className="side-title side-title-row">
          <span>
            员工 {employees.length} / {config.maxStaff}
          </span>
        </div>
        {employees.length === 0 && <div className="muted small">还没有员工：有活时 {config.name} 会按需要招人。</div>}
        {employees.map((e) => {
          const teams = teamsOf(e.id);
          const working = teams.some((g) => g.status === 'running');
          return (
            <button key={e.id} className="ceo-person" onClick={() => openEmployee(e.id)} title={`打开${e.name}的档案`}>
              <EmployeeAvatar e={e} size={26} />
              <span className="ceo-person-main">
                <span className="ceo-person-name">
                  {e.name}
                  {working && <span className="chip ok">在干活</span>}
                </span>
                <span className="muted small ellipsis">
                  {[employeeLine(e), teams.length ? `在 ${teams.map((g) => `「${g.name}」`).join('')}` : '没在项目组里'].filter(Boolean).join(' · ')}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="side-section">
        <div className="side-title">项目组 {groups.length}</div>
        {groups.length === 0 && <div className="muted small">还没有项目组：{config.name} 需要时会组建（用你给的文件夹）。</div>}
        {groups.map((g) => (
          <button key={g.id} className="ceo-person" onClick={() => openGroup(g.id)} title={`打开「${g.name}」`}>
            <span className="ceo-team-icon">
              <UsersRound size={15} />
            </span>
            <span className="ceo-person-main">
              <span className="ceo-person-name">
                {g.name}
                <GroupStatusBadge status={g.status} />
              </span>
              <span className="muted small ellipsis" title={g.cwd}>
                <FolderOpen size={11} /> {folderName(g.cwd)} · {g.members.length} 人{g.queued ? ` · ${g.queued} 条排队` : ''}
              </span>
            </span>
          </button>
        ))}
      </div>
      <div className="muted small ceo-side-foot">{config.name} 交下去的任务在各个项目组里也看得到，标着「{config.name}（CEO）代你交代」。</div>
    </aside>
  );
}
