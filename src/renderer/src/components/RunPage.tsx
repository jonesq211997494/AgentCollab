import { ArrowDown, Clock, CopyPlus, FolderOpen, Square, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PERMISSION_LABELS } from '../../../shared/agents';
import { COMMON_OPTIONS, MODE_MAP } from '../../../shared/modes';
import { PLANNER_NAME, PLANNER_PID, SUPERVISOR_NAME, SUPERVISOR_PID } from '../../../shared/oversight';
import type { AgentId } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import { askConfirm, draftFromConfig, loadRun, navigate, toast, useStore } from '../store';
import { FINAL_STATUSES, type RunView } from '../timeline';
import { Markdown } from './Markdown';
import { LessonsRow } from './Memory';
import { AcceptanceCard, PlanCard, PlanSide, SuperviseCard, oversightWho } from './Oversight';
import { AskCard, CheckCard, NoteRow, PhaseRow, ResultCard, StatusRow, TurnCard } from './Timeline';
import {
  AgentAvatar,
  ModeIcon,
  Spinner,
  StatusBadge,
  fmtCost,
  fmtDuration,
  fmtTime,
  fmtTokens,
  participantNames,
  useAgentMeta,
  roleLabel,
  useNow,
  SideBackdrop,
  SideToggle,
} from './ui';

export function RunPage({ runId }: { runId: string }) {
  const view = useStore((s) => s.views[runId]);
  const summary = useStore((s) => s.runs.find((r) => r.id === runId));

  useEffect(() => {
    void loadRun(runId);
  }, [runId]);

  if (!view || !view.loaded)
    return (
      <div className="page center muted">
        <Spinner /> 正在加载…
      </div>
    );
  return <RunContent view={view} title={summary?.title ?? '协作'} status={summary?.status ?? view.status ?? 'running'} createdAt={summary?.createdAt} />;
}

function RunContent({ view, title, status, createdAt }: { view: RunView; title: string; status: NonNullable<RunView['status']>; createdAt?: number }) {
  const config = view.config;
  const active = !FINAL_STATUSES.includes(status);
  const now = useNow(active);
  const meta = useAgentMeta();
  const nameOf = (id: AgentId) => meta(id, view.agentNames[id]).name;
  const names = participantNames(config, nameOf);
  const mode = config ? MODE_MAP[config.mode] : undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [stopping, setStopping] = useState(false);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setShowJump(true);
  }, [view.lastSeq]);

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

  const start = view.startTs ?? createdAt ?? now;
  const elapsed = (active ? now : (view.endTs ?? now)) - start;

  const stop = async () => {
    setStopping(true);
    try {
      await call('cancelRun', view.id);
    } catch (e) {
      toast(cleanError(e), 'error');
    }
  };
  const remove = async () => {
    if (!(await askConfirm({ title: '删除这条协作记录？', body: '记录删掉后不能恢复；代码和 git 分支不受影响。', confirmText: '删除', danger: true }))) return;
    try {
      await call('deleteRun', view.id);
      toast('已删除', 'success');
    } catch (e) {
      toast(cleanError(e), 'error');
    }
  };
  const reuse = () => {
    if (!config) return;
    useStore.setState({ draft: draftFromConfig(config) });
    navigate({ page: 'new' });
  };

  // 最新的一版计划默认展开；监工检查里的验收标准用计划里的说法
  const latestPlanKey = useMemo(() => {
    for (let i = view.items.length - 1; i >= 0; i--) if (view.items[i].kind === 'plan') return view.items[i].key;
    return undefined;
  }, [view.items]);
  const critTexts = useMemo(() => Object.fromEntries((view.plan?.spec?.criteria ?? []).map((c) => [c.id, c.text])), [view.plan]);
  const oversight = [
    { pid: PLANNER_PID, cfg: config?.planner, name: PLANNER_NAME, role: '写 spec 和分工计划' },
    { pid: SUPERVISOR_PID, cfg: config?.supervisor, name: SUPERVISOR_NAME, role: '盯进度防跑偏，收尾验收' },
  ];

  const customOptions = mode
    ? [...mode.options, ...COMMON_OPTIONS].filter((o) => config && config.options[o.key] !== undefined && config.options[o.key] !== '' && config.options[o.key] !== o.default)
    : [];

  return (
    <div className="run-page">
      <header className="run-header">
        <div className="run-title-row">
          {config && (
            <span className="run-mode-icon">
              <ModeIcon mode={config.mode} size={18} />
            </span>
          )}
          <h1 title={title}>{title}</h1>
          <StatusBadge status={status} />
          <div className="run-actions">
            {active ? (
              <button className="btn danger-outline" onClick={() => void stop()} disabled={stopping}>
                {stopping ? <Spinner size={14} /> : <Square size={14} />}
                停止
              </button>
            ) : (
              <>
                <button className="btn" onClick={reuse} disabled={!config}>
                  <CopyPlus size={15} />
                  以此为模板新建
                </button>
                <button className="icon-btn" title="删除记录" aria-label="删除记录" onClick={() => void remove()}>
                  <Trash2 size={15} />
                </button>
              </>
            )}
            <SideToggle />
          </div>
        </div>
        <div className="run-meta">
          <span>{mode?.name}</span>
          <span>
            <Clock size={13} /> {fmtDuration(elapsed)}
          </span>
          {view.totals.turns > 0 && (
            <span>
              {view.totals.turns} 次调用 · {fmtTokens(view.totals.input + view.totals.output)} tokens
              {view.totals.cost ? ` · ${fmtCost(view.totals.cost)}` : ''}
            </span>
          )}
          {config && (
            <button className="link mono" title="在文件管理器中打开" onClick={() => void bridge?.openPath(config.cwd)}>
              <FolderOpen size={13} /> {config.cwd}
            </button>
          )}
        </div>
      </header>

      <div className="run-body">
        <div className="timeline-wrap">
          <div className="timeline" ref={scrollRef} onScroll={onScroll}>
            {config && (
              <div className="task-card">
                <div className="task-label">{mode?.taskLabel ?? '任务'}</div>
                <Markdown text={config.task} />
              </div>
            )}
            {view.items.map((it) => {
              switch (it.kind) {
                case 'phase':
                  return <PhaseRow key={it.key} item={it} />;
                case 'note':
                  return <NoteRow key={it.key} item={it} />;
                case 'status':
                  return <StatusRow key={it.key} item={it} />;
                case 'check':
                  return <CheckCard key={it.key} item={it} />;
                case 'result':
                  return <ResultCard key={it.key} item={it} />;
                case 'plan':
                  return <PlanCard key={it.key} item={it} criteria={view.criteria} latest={it.key === latestPlanKey} />;
                case 'supervise':
                  return <SuperviseCard key={it.key} item={it} texts={critTexts} />;
                case 'acceptance':
                  return <AcceptanceCard key={it.key} item={it} />;
                case 'lessons':
                  return <LessonsRow key={it.key} item={it} />;
                case 'ask': {
                  const ask = view.asks[it.askId];
                  return ask ? <AskCard key={it.key} ask={ask} runId={view.id} canAnswer={active} /> : null;
                }
                case 'turn': {
                  const t = view.turns[it.turnId];
                  if (!t) return null;
                  const ow = oversightWho(t.pid);
                  const p = config?.participants.find((x) => x.id === t.pid);
                  return (
                    <TurnCard
                      key={it.key}
                      turn={t}
                      name={ow?.name ?? names[t.pid] ?? t.pid}
                      role={ow?.role ?? roleLabel(config?.mode, p?.role ?? '')}
                      // 规划师、监工、记录员的回合先收起来：结论在计划、检查、验收、错误记忆的卡片里
                      defaultCollapsed={Boolean(ow)}
                      quiet={Boolean(ow)}
                    />
                  );
                }
                default:
                  return null;
              }
            })}
            {active && status === 'running' && (
              <div className="working muted small">
                <Spinner size={13} /> 协作进行中…
              </div>
            )}
          </div>
          {showJump && (
            <button className="jump-btn" onClick={jump}>
              <ArrowDown size={14} /> 跳到最新
            </button>
          )}
        </div>

        <SideBackdrop />
        <aside className="run-side">
          <PlanSide view={view} />
          <div className="side-section">
            <div className="side-title">参与者</div>
            {config?.participants.map((p) => {
              const st = view.stats[p.id];
              const current = st?.activeAgent ?? p.agent;
              return (
                <div className="pcard" key={p.id}>
                  <AgentAvatar agent={current} size={30} name={view.agentNames[current]} />
                  <div className="pcard-main">
                    <div className="pcard-name">
                      {names[p.id]}
                      {st?.running ? <Spinner size={12} /> : null}
                    </div>
                    <div className="pcard-role">
                      {roleLabel(config.mode, p.role)} · {PERMISSION_LABELS[p.permission]}
                      {p.model ? ` · ${p.model}` : ''}
                    </div>
                    {current !== p.agent && <div className="pcard-swap">已由 {nameOf(current)} 接手</div>}
                    <div className="pcard-stat">
                      {st?.turns ?? 0} 次调用
                      {st && st.input + st.output > 0 ? ` · ${fmtTokens(st.input + st.output)} tokens` : ''}
                      {st?.cost ? ` · ${fmtCost(st.cost)}` : ''}
                    </div>
                  </div>
                </div>
              );
            })}
            {oversight.map(({ pid, cfg, name, role }) => {
              if (!cfg) return null;
              const st = view.stats[pid];
              const current = st?.activeAgent ?? cfg.agent;
              return (
                <div className="pcard oversight" key={pid}>
                  <AgentAvatar agent={current} size={30} name={view.agentNames[current]} />
                  <div className="pcard-main">
                    <div className="pcard-name">
                      {name}
                      {st?.running ? <Spinner size={12} /> : null}
                    </div>
                    <div className="pcard-role">
                      {role} · {PERMISSION_LABELS.read}
                      {cfg.model ? ` · ${cfg.model}` : ''}
                    </div>
                    <div className="pcard-stat">
                      {nameOf(cfg.agent)} · {st?.turns ?? 0} 次调用
                      {st && st.input + st.output > 0 ? ` · ${fmtTokens(st.input + st.output)} tokens` : ''}
                      {st?.cost ? ` · ${fmtCost(st.cost)}` : ''}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          {config && (
            <div className="side-section">
              <div className="side-title">运行信息</div>
              <dl className="kv">
                <div className="kv-row">
                  <dt>模式</dt>
                  <dd>{mode?.name}</dd>
                </div>
                {createdAt && (
                  <div className="kv-row">
                    <dt>开始于</dt>
                    <dd>{fmtTime(createdAt)}</dd>
                  </div>
                )}
                {customOptions.map((o) => (
                  <div key={o.key} className="kv-row">
                    <dt>{o.label}</dt>
                    <dd>{typeof config.options[o.key] === 'boolean' ? (config.options[o.key] ? '是' : '否') : String(config.options[o.key])}</dd>
                  </div>
                ))}
              </dl>
              {view.error && <div className="side-error">{view.error}</div>}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
