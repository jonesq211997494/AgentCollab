// 项目组的页面：组里的记录（你的消息、负责人选的协同方式和安排、规划师的计划、成员干的活、监工的检查和验收、员工总结的经验、汇报员的汇报、结果），
// 底部的输入框（可以 @ 成员、@汇报员，可以给这一个任务指定协同方式），右边是实时状态、任务计划、项目蓝图、汇报员的最新汇报和成员（可以拉人进组、移出）。
import {
  ArrowDown,
  AtSign,
  Ban,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Crown,
  Flag,
  FolderOpen,
  GraduationCap,
  Hand,
  Hourglass,
  Megaphone,
  SendHorizontal,
  Settings2,
  ShieldCheck,
  ShieldX,
  Square,
  Trash2,
  UserPlus,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PERMISSION_LABELS } from '../../../shared/agents';
import {
  COORDINATOR_PID,
  MAX_GROUP_MEMBERS,
  REPORTER_NAME,
  REPORTER_PID,
  findMentions,
  isLedStyle,
  memberNames,
  memberRole,
  styleBlocker,
  styleName,
} from '../../../shared/groups';
import { MODES, MODE_MAP } from '../../../shared/modes';
import { PLANNER_NAME, PLANNER_PID, SUPERVISOR_NAME, SUPERVISOR_PID } from '../../../shared/oversight';
import { CHOOSER_PID, GROWTH_PID_PREFIX, rankStaff, skillLevel, topSkills } from '../../../shared/staff';
import type { AgentId, Employee, GroupConfig, GroupMember, GroupReporter, GroupStatus, GroupStyle, GroupSummary } from '../../../shared/types';
import { bridge, call, cleanError } from '../api';
import { addToGroup, askConfirm, deleteGroup, loadGroupView, navigateGroup, openEmployee, openEmployeeDialog, removeFromGroup, setSection, toast, useStore } from '../store';
import type { Item, RunView, TextPart, ToolPart, TurnView } from '../timeline';
import { Markdown } from './Markdown';
import { LessonsRow } from './Memory';
import { AcceptanceCard, BlueprintRow, BlueprintSide, PlanCard, PlanSide, SuperviseCard, oversightWho } from './Oversight';
import { EmployeeAvatar, SkillBadge, employeeLine } from './Staff';
import { AskCard, CheckCard, NoteRow, PhaseRow, ResultCard, TurnCard } from './Timeline';
import { AgentAvatar, Modal, ModeIcon, Spinner, fmtClock, fmtCost, fmtDuration, fmtTokens, roleLabel, useAgentMeta, useNow, SideBackdrop, SideToggle } from './ui';

/** 各项目组输入框里还没发出去的话（切到别的组再回来还在） */
const drafts = new Map<string, string>();

const clock = fmtClock;

function reportText(t: TurnView): string {
  if (t.text) return t.text;
  return t.parts
    .filter((p): p is TextPart => p.kind === 'text')
    .map((p) => p.text)
    .join('');
}

function reporterRule(r: GroupReporter): string {
  const when = [r.onStep ? '每完成一步' : '', r.everyMin ? `每 ${r.everyMin} 分钟` : '', '任务结束时'].filter(Boolean);
  return `${when.join('、')}汇报`;
}

const GROUP_STATUS: Record<GroupStatus, { label: string; cls: string }> = {
  idle: { label: '空闲', cls: 'idle' },
  running: { label: '干活中', cls: 'running' },
  waiting: { label: '等你回复', cls: 'waiting' },
};

export function GroupStatusBadge({ status }: { status: GroupStatus }) {
  const m = GROUP_STATUS[status];
  return (
    <span className={`status-badge ${m.cls}`}>
      {status === 'running' ? <Spinner size={13} /> : status === 'waiting' ? <Hourglass size={13} /> : <CircleCheck size={13} />}
      {m.label}
    </span>
  );
}

export function GroupPage({ groupId }: { groupId: string }) {
  const view = useStore((s) => s.groupViews[groupId]);
  const summary = useStore((s) => s.groups.find((g) => g.id === groupId));

  useEffect(() => {
    void loadGroupView(groupId);
  }, [groupId]);

  if (!view?.loaded || !view.groupConfig || !summary)
    return (
      <div className="page center muted">
        <Spinner /> 正在加载…
      </div>
    );
  return <GroupContent view={view} summary={summary} config={view.groupConfig} />;
}

/** 员工总结经验的回合：参与者编号是 grow- 加成员编号 */
function growthOf(pid: string): string | undefined {
  return pid.startsWith(GROWTH_PID_PREFIX) ? pid.slice(GROWTH_PID_PREFIX.length) : undefined;
}

function GroupContent({ view, summary, config }: { view: RunView; summary: GroupSummary; config: GroupConfig }) {
  const groupId = view.id;
  const meta = useAgentMeta();
  const names = memberNames(config.members, (id: AgentId) => meta(id, view.agentNames[id]).name);
  const busy = summary.status !== 'idle';
  // 负责人：选协同方式、自主协同时安排工作（固定用预设流程的组，你指定自主协同时也是他）
  const coordMember = config.members.find((m) => m.id === config.coordinator) ?? config.members[0];
  const coord = { name: coordMember ? names[coordMember.id] : '负责人', agent: coordMember?.agent };
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [stopping, setStopping] = useState(false);
  // 切到别的栏时来了新消息滚不动：切回来时再滚到最新
  const visible = useStore((s) => s.section === 'group');

  useEffect(() => {
    if (!busy) setStopping(false);
  }, [busy]);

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

  // 负责人在等你回复的那个问题（之后你还没说话；CEO 交代的任务不算回答）
  const pendingAsk = useMemo(() => {
    if (summary.status !== 'waiting') return undefined;
    for (let i = view.items.length - 1; i >= 0; i--) {
      const it = view.items[i];
      if (it.kind === 'message' && !it.from) return undefined;
      if (it.kind === 'decision' && it.action === 'ask') return it;
    }
    return undefined;
  }, [view.items, summary.status]);

  // 正在做的任务从第几条开始（之前任务里没回答的问题已经过期了）
  const openFrom = useMemo(() => {
    if (!view.openTask) return Infinity;
    const i = view.items.findIndex((it) => it.kind === 'task' && it.state === 'start' && it.taskId === view.openTask?.taskId);
    return i < 0 ? Infinity : i;
  }, [view.items, view.openTask]);

  const whoOf = (t: TurnView) => {
    if (t.pid === COORDINATOR_PID || t.pid === CHOOSER_PID) return coord.name;
    if (t.pid === REPORTER_PID) return REPORTER_NAME;
    const g = growthOf(t.pid);
    if (g) return names[g] ?? meta(t.agent, t.agentName).name;
    return oversightWho(t.pid)?.name ?? names[t.pid] ?? meta(t.agent, t.agentName).name;
  };
  // 这一回合是哪位员工（负责人的回合算负责人，总结经验算他自己）：时间线上用员工自己的头像
  const employees = useStore((s) => s.employees);
  const employeeOf = (t: TurnView): Employee | undefined => {
    const mid = t.pid === COORDINATOR_PID || t.pid === CHOOSER_PID ? coordMember?.id : (growthOf(t.pid) ?? t.pid);
    const m = config.members.find((x) => x.id === mid);
    return m?.employeeId ? employees.find((x) => x.id === m.employeeId) : undefined;
  };
  const roleOf = (t: TurnView) => {
    if (t.pid === COORDINATOR_PID) return '负责人 · 安排';
    if (t.pid === CHOOSER_PID) return '负责人 · 选协同方式';
    if (growthOf(t.pid)) return '总结经验';
    const ow = oversightWho(t.pid);
    if (ow) return ow.role;
    if (t.presetRole) return roleLabel(t.presetRole.mode, t.presetRole.role);
    const m = config.members.find((x) => x.id === t.pid);
    return m ? memberRole(config.style, m) : '已移出项目组';
  };

  // 最新的一版计划默认展开，旧的收起；监工检查里的验收标准用计划里的说法
  const latestPlanKey = useMemo(() => {
    for (let i = view.items.length - 1; i >= 0; i--) if (view.items[i].kind === 'plan') return view.items[i].key;
    return undefined;
  }, [view.items]);
  const critTexts = useMemo(() => Object.fromEntries((view.plan?.spec?.criteria ?? []).map((c) => [c.id, c.text])), [view.plan]);

  const stop = async () => {
    setStopping(true);
    try {
      await call('cancelGroupTask', groupId);
    } catch (e) {
      setStopping(false);
      toast(cleanError(e), 'error');
    }
  };
  const report = async () => {
    try {
      await call('requestGroupReport', groupId);
      toast('已经请汇报员汇报', 'info');
    } catch (e) {
      toast(cleanError(e), 'error');
    }
  };
  const remove = async () => {
    if (
      !(await askConfirm({
        title: `删除项目组「${config.name}」？`,
        body: `组里的记录会一起删掉，不能恢复。项目文件夹里的文件不受影响，员工和他们的经验都保留。${busy ? '正在做的事会被停止。' : ''}`,
        confirmText: '删除',
        danger: true,
      }))
    )
      return;
    await deleteGroup(groupId);
  };

  const running = Object.values(view.turns).filter((t) => t.state === 'running' && t.pid !== REPORTER_PID);
  const hasMessages = view.items.some((it) => it.kind === 'message');

  const renderItem = (it: Item, index: number) => {
    switch (it.kind) {
      case 'config':
        return <ConfigRow key={it.key} item={it} />;
      case 'message':
        return <MessageBubble key={it.key} item={it} names={names} />;
      case 'task':
        return <TaskRow key={it.key} item={it} />;
      case 'decision':
        return <DecisionCard key={it.key} item={it} names={names} coord={coord} pending={it === pendingAsk} />;
      case 'style':
        return <StyleRow key={it.key} item={it} names={names} config={config} coordName={coord.name} />;
      case 'growth':
        return <GrowthRow key={it.key} item={it} />;
      case 'phase':
        return <PhaseRow key={it.key} item={it} />;
      case 'note':
        return <NoteRow key={it.key} item={it} />;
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
      case 'blueprint':
        return <BlueprintRow key={it.key} item={it} />;
      case 'lessons':
        return <LessonsRow key={it.key} item={it} />;
      case 'ask': {
        const ask = view.asks[it.askId];
        return ask ? (
          <AskCard
            key={it.key}
            ask={ask}
            runId={groupId}
            canAnswer={busy && index > openFrom}
            onAnswer={(askId, choice, note) => call('answerGroup', groupId, askId, choice, note)}
          />
        ) : null;
      }
      case 'turn': {
        const t = view.turns[it.turnId];
        if (!t) return null;
        if (t.pid === REPORTER_PID) return <ReportCard key={it.key} turn={t} />;
        // 负责人选方式和做安排、规划师和监工、员工总结经验的回合先收起来，只占一行：它们的结论在各自的卡片里
        const isProcess = t.pid === COORDINATOR_PID || t.pid === CHOOSER_PID || Boolean(growthOf(t.pid)) || Boolean(oversightWho(t.pid));
        const e = employeeOf(t);
        return (
          <TurnCard
            key={it.key}
            turn={t}
            name={whoOf(t)}
            role={roleOf(t)}
            defaultCollapsed={isProcess}
            quiet={isProcess}
            avatar={e ? (size) => <EmployeeAvatar e={{ ...e, agent: t.agent }} size={size} badge={size >= 30} /> : undefined}
          />
        );
      }
      default:
        return null;
    }
  };

  return (
    <div className="run-page group-page">
      <header className="run-header">
        <div className="run-title-row">
          <span className="run-mode-icon">
            <Users size={18} />
          </span>
          <h1 title={config.name}>{config.name}</h1>
          <GroupStatusBadge status={summary.status} />
          <div className="run-actions">
            {config.reporter && (
              <button className="btn" onClick={() => void report()} title="请汇报员现在汇报一次进展">
                <Megaphone size={15} />
                立即汇报
              </button>
            )}
            {busy && (
              <button className="btn danger-outline" onClick={() => void stop()} disabled={stopping}>
                {stopping ? <Spinner size={14} /> : <Square size={14} />}
                停止
              </button>
            )}
            <button
              className="btn"
              onClick={() => navigateGroup({ page: 'edit', groupId })}
              disabled={busy}
              title={busy ? '有任务在做时不能改设置：等它做完或者先停止' : '改名字、成员、协同方式、规划师和监工、汇报员'}
            >
              <Settings2 size={15} />
              项目组设置
            </button>
            <button className="icon-btn" title="删除项目组" aria-label="删除项目组" onClick={() => void remove()}>
              <Trash2 size={15} />
            </button>
            <SideToggle />
          </div>
        </div>
        <div className="run-meta">
          <span>{styleName(config.style)}</span>
          <span>
            {config.members.length} 个成员
            {config.planner ? ` + ${PLANNER_NAME}` : ''}
            {config.supervisor ? ` + ${SUPERVISOR_NAME}` : ''}
            {config.reporter ? ' + 汇报员' : ''}
          </span>
          {view.totals.turns > 0 && (
            <span>
              {view.totals.turns} 次调用 · {fmtTokens(view.totals.input + view.totals.output)} tokens
              {view.totals.cost ? ` · ${fmtCost(view.totals.cost)}` : ''}
            </span>
          )}
          <button className="link mono" title="在文件管理器中打开" onClick={() => void bridge?.openPath(config.cwd)}>
            <FolderOpen size={13} /> {config.cwd}
          </button>
        </div>
      </header>

      <div className="run-body">
        <div className="group-main">
          <div className="timeline-wrap">
            <div className="timeline" ref={scrollRef} onScroll={onScroll}>
              {config.goal && (
                <div className="task-card">
                  <div className="task-label">项目说明</div>
                  <Markdown text={config.goal} />
                </div>
              )}
              {view.items.map(renderItem)}
              {!hasMessages && <Welcome config={config} names={names} coordName={coord.name} />}
              {busy && (
                <div className="working muted small">
                  {summary.status === 'waiting' ? (
                    <>
                      <Hand size={13} /> 在等你回复…
                    </>
                  ) : (
                    <>
                      <Spinner size={13} />
                      {running.length ? `${[...new Set(running.map(whoOf))].join('、')} 正在干活…` : '正在干活…'}
                    </>
                  )}
                </div>
              )}
            </div>
            {showJump && (
              <button className="jump-btn" onClick={jump}>
                <ArrowDown size={14} /> 跳到最新
              </button>
            )}
          </div>
          <Composer groupId={groupId} config={config} names={names} summary={summary} view={view} pendingQuestion={pendingAsk?.question} />
        </div>
        <SideBackdrop /> 
        <GroupSide view={view} config={config} summary={summary} names={names} coordId={coordMember?.id} whoOf={whoOf} onReport={() => void report()} />
      </div>
    </div>
  );
}

// ---------------- 时间线里项目组的卡片 ----------------

function Welcome({ config, names, coordName }: { config: GroupConfig; names: Record<string, string>; coordName: string }) {
  const learn = useStore((s) => s.settings?.growth.learn !== false);
  const sample = names[config.members[config.members.length > 1 ? 1 : 0]?.id] ?? '成员';
  const how =
    config.style === 'smart'
      ? `——${coordName}（负责人）先看这次要做什么、大家各自擅长什么，选一种协同方式、分好工再开干`
      : config.style === 'auto'
        ? `——${coordName}（负责人）安排谁做什么，做完写总结`
        : '——按这个流程完整跑一遍';
  return (
    <div className="group-welcome">
      <b>项目组准备好了，可以开始了</b>
      <ul>
        <li>
          直接说要做什么：交给全组，按「{styleName(config.style)}」协同{how}。想换一种，在输入框下面给这一个任务指定。
        </li>
        {(config.planner || config.supervisor) && (
          <li>
            {config.planner ? `${PLANNER_NAME}先判断任务大小，写好 spec（目标、范围、验收标准）和分工计划再开工` : ''}
            {config.planner && config.supervisor ? '；' : ''}
            {config.supervisor ? `${SUPERVISOR_NAME}干活时盯着进度防跑偏，做完逐条验收，没通过就返工` : ''}。只是问问题时不走这些。
          </li>
        )}
        <li>@ 某个成员：只让他回复，比如「@{sample} 看一下 README 写得清楚吗」。</li>
        {learn && <li>每个任务做完，参与干活的员工会各自总结经验（练到的技能、学到的门道），下次干相关的活带着；在「员工」栏里能看到每个人的成长。</li>}
        {config.reporter ? (
          <li>@汇报员：问它现在进展如何。它也会在{reporterRule(config.reporter).replace(/汇报$/, '')}主动向你汇报，窗口不在前台时弹系统通知。</li>
        ) : (
          <li>想随时知道进展：在「项目组设置」里加一个汇报员。</li>
        )}
      </ul>
    </div>
  );
}

function ConfigRow({ item }: { item: Extract<Item, { kind: 'config' }> }) {
  const c = item.config;
  const brief = `${styleName(c.style)} · ${c.members.length} 个成员${c.reporter ? ' + 汇报员' : ''}`;
  const changes = [
    item.joined?.length ? `${item.joined.join('、')} 加入了项目组` : '',
    item.left?.length ? `${item.left.join('、')} 离开了项目组` : '',
    item.styleFrom ? `协同方式从「${styleName(item.styleFrom)}」改成「${styleName(c.style)}」` : '',
  ].filter(Boolean);
  return (
    <div className="config-row muted small">
      <Users size={13} />
      <span>{item.reason === 'created' ? `项目组已建立 · ${brief}` : changes.length ? changes.join('；') : `项目组设置已修改 · ${brief}`}</span>
      <span className="push-right">{clock(item.ts)}</span>
    </div>
  );
}

function MessageBubble({ item, names }: { item: Extract<Item, { kind: 'message' }>; names: Record<string, string> }) {
  const targets = item.mentions.map((id) => (id === REPORTER_PID ? REPORTER_NAME : names[id])).filter(Boolean);
  // CEO 代你交代的任务：标出来，点一下回到 CEO 那里
  if (item.from?.kind === 'ceo')
    return (
      <div className="msg-row">
        <div className="msg-bubble from-ceo">
          <div className="msg-meta">
            <Crown size={11} /> {item.from.name}（CEO）代你交代 · {clock(item.ts)}
            {item.style && <span> · 指定用「{styleName(item.style)}」</span>}
            <button className="link small" onClick={() => setSection('ceo')}>
              回到 CEO
            </button>
          </div>
          <div className="msg-text">{item.text}</div>
        </div>
      </div>
    );
  return (
    <div className="msg-row">
      <div className="msg-bubble">
        <div className="msg-meta">
          你 · {clock(item.ts)}
          {targets.length > 0 && <span> · 对 {targets.map((n) => `@${n}`).join(' ')} 说</span>}
          {item.style && <span> · 指定用「{styleName(item.style)}」</span>}
        </div>
        <div className="msg-text">{item.text}</div>
      </div>
    </div>
  );
}

const TASK_END = {
  done: { icon: CircleCheck, text: '任务完成' },
  failed: { icon: CircleX, text: '任务没有完成' },
  cancelled: { icon: Ban, text: '已停止' },
  interrupted: { icon: CircleAlert, text: '已中断' },
} as const;

function TaskRow({ item }: { item: Extract<Item, { kind: 'task' }> }) {
  if (item.state === 'start') {
    return (
      <div className="phase-row task-divider">
        <span className="phase-line" />
        <span className="phase-title" title={item.title}>
          {item.taskKind === 'direct' ? <AtSign size={13} /> : <Flag size={13} />}
          {item.taskKind === 'direct' ? '直接对话' : `新任务 · ${styleName(item.style ?? 'auto')}`}
        </span>
        <span className="phase-line" />
      </div>
    );
  }
  // 直接对话顺利结束不用单独说
  if (item.taskKind === 'direct' && item.state === 'done') return null;
  // 做完了但监工验收没通过
  if (item.state === 'done' && item.accepted === false)
    return (
      <div className="status-row unaccepted">
        <ShieldX size={16} />
        <b>做完了，但{SUPERVISOR_NAME}验收没通过</b>
        <span className="status-error">差在哪看上面的验收结果，可以再交代一次</span>
      </div>
    );
  const m = TASK_END[item.state];
  const Icon = item.state === 'done' && item.accepted ? ShieldCheck : m.icon;
  return (
    <div className={`status-row ${item.state}`}>
      <Icon size={16} />
      <b>
        {item.taskKind === 'direct' && item.state === 'failed' ? '没有成员回复' : m.text}
        {item.state === 'done' && item.accepted ? ` · ${SUPERVISOR_NAME}验收通过` : ''}
      </b>
      {item.error && <span className="status-error">{item.error}</span>}
    </div>
  );
}

function DecisionCard({
  item,
  names,
  coord,
  pending,
}: {
  item: Extract<Item, { kind: 'decision' }>;
  names: Record<string, string>;
  coord: { name: string; agent?: AgentId };
  pending: boolean;
}) {
  if (item.action === 'finish')
    return (
      <div className="config-row muted small">
        <Flag size={13} />
        <span>
          {coord.name}（负责人）收尾总结 · 共 {item.step} 步
        </span>
      </div>
    );
  return (
    <div className={`decision-card ${item.action} ${pending ? 'pending' : ''}`}>
      <div className="decision-head">
        {coord.agent ? <AgentAvatar agent={coord.agent} size={22} /> : <Crown size={16} />}
        <b>{coord.name}</b>
        <span className="decision-tag">负责人</span>
        <span className="muted small">{item.action === 'ask' ? '问你' : `第 ${item.step} 步的安排`}</span>
        {item.parallel && <span className="chip">同时进行</span>}
        <span className="muted small push-right">{clock(item.ts)}</span>
      </div>
      {item.action === 'ask' ? (
        <>
          <div className="decision-question">{item.question}</div>
          {pending && <div className="decision-hint">在下面的输入框里回复就行，负责人看到后接着安排。</div>}
        </>
      ) : (
        <>
          {item.say && <div className="decision-say">{item.say}</div>}
          <ul className="decision-list">
            {item.assignments?.map((a) => (
              <li key={a.pid}>
                <b>@{names[a.pid] ?? '已移出的成员'}</b>
                <span>{a.instruction}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const STYLE_BY = { agent: '选了', user: '按你指定的用', only: '用', fallback: '先用' } as const;

/** 这个任务用的协同方式：负责人选的（和理由）、你指定的；预设流程时谁担任什么角色 */
function StyleRow({
  item,
  names,
  config,
  coordName,
}: {
  item: Extract<Item, { kind: 'style' }>;
  names: Record<string, string>;
  config: GroupConfig;
  coordName: string;
}) {
  const mode = item.style === 'auto' ? undefined : MODE_MAP[item.style];
  const who = item.by === 'agent' ? `${coordName}（负责人）` : '';
  const roles = item.roles && mode ? Object.entries(item.roles) : [];
  const out = roles.length ? config.members.filter((m) => !item.roles?.[m.id]).map((m) => names[m.id]) : [];
  return (
    <div className={`style-row ${item.by}`}>
      <div className="style-head">
        {mode ? <ModeIcon mode={mode.id} size={15} /> : <Wand2 size={15} />}
        <span>
          {who}
          {STYLE_BY[item.by]}「<b>{styleName(item.style)}</b>」
          {item.by === 'fallback' ? '（没选成）' : ''}
        </span>
        <span className="muted small push-right">{clock(item.ts)}</span>
      </div>
      {item.reason && <div className="style-reason">{item.reason}</div>}
      {roles.length > 0 && (
        <div className="style-roles">
          {roles.map(([pid, role]) => (
            <span key={pid} className="chip">
              <b>{names[pid] ?? '已移出的成员'}</b>&nbsp;·&nbsp;{roleLabel(mode?.id, role)}
            </span>
          ))}
          {out.length > 0 && <span className="muted small">{out.join('、')} 这次不参与</span>}
        </div>
      )}
    </div>
  );
}

/** 员工总结了这次学到的：练到的技能（升级了标出来）、新记的经验、帮上忙的旧经验 */
function GrowthRow({ item }: { item: Extract<Item, { kind: 'growth' }> }) {
  const e = useStore((s) => s.employees.find((x) => x.id === item.employeeId));
  const [open, setOpen] = useState(false);
  const ups = item.skills.filter((x) => skillLevel(x.xp).key !== skillLevel(x.before).key);
  const what = [
    item.skills.length ? `练了${item.skills.map((x) => `「${x.name}」`).join('')}` : '',
    item.notes.length ? `记下 ${item.notes.length} 条经验` : '',
    item.helped.length ? `${item.helped.join('、')} 帮上了忙` : '',
  ]
    .filter(Boolean)
    .join('，');
  return (
    <div className="growth-row">
      <button className="growth-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        {e ? <EmployeeAvatar e={e} size={18} badge={false} /> : <GraduationCap size={14} />}
        <span className="growth-text">
          <b>{item.name}</b> 总结了经验：{what}
        </span>
        {ups.map((x) => (
          <span key={x.name} className={`skill-badge ${skillLevel(x.xp).key}`}>
            {x.name} 升到{skillLevel(x.xp).label}
          </span>
        ))}
        <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && (
        <div className="growth-body">
          {item.notes.length > 0 && (
            <ul className="growth-notes">
              {item.notes.map((k) => (
                <li key={k.id}>
                  <span className="lesson-id">{k.id}</span>
                  {k.skill && <span className="chip accent">{k.skill}</span>}
                  <span>{k.text}</span>
                </li>
              ))}
            </ul>
          )}
          {item.skills.length > 0 && (
            <div className="growth-skills muted small">
              技能经验值：{item.skills.map((x) => `${x.name} ${x.before} → ${x.xp}`).join('；')}
            </div>
          )}
          <button className="link small" onClick={() => openEmployee(item.employeeId)}>
            打开{item.name}的档案
          </button>
        </div>
      )}
    </div>
  );
}

function ReportCard({ turn }: { turn: TurnView }) {
  const text = reportText(turn);
  return (
    <div className={`report-card ${turn.state}`}>
      <div className="report-head">
        <Megaphone size={14} />
        <b>{REPORTER_NAME}</b>
        <span className="report-kind">{turn.title}</span>
        {turn.state === 'running' && <Spinner size={12} />}
        <span className="muted small push-right">{clock(turn.startTs)}</span>
      </div>
      {text ? <Markdown text={text} /> : turn.state === 'running' ? <div className="muted small">正在整理进展…</div> : null}
      {turn.state === 'failed' && turn.error && (
        <div className="turn-error">
          <CircleAlert size={14} />
          <pre>{turn.error}</pre>
        </div>
      )}
    </div>
  );
}

// ---------------- 输入框 ----------------

/** 「这个任务用」下拉框里的一项：可以选的协同方式，用不了的写上原因 */
function styleChoices(config: GroupConfig): { id: GroupStyle; label: string; disabled?: boolean; why?: string }[] {
  const out: { id: GroupStyle; label: string; disabled?: boolean; why?: string }[] = [];
  if (config.style !== 'smart') out.push({ id: 'smart', label: '让负责人选（智能选择）' });
  if (config.style !== 'auto') out.push({ id: 'auto', label: '自主协同' });
  for (const m of MODES) {
    if (m.id === config.style) continue;
    const b = styleBlocker(m, config.members, { commands: config.options });
    // 不是 git 仓库的话开工时会问要不要初始化，不算用不了
    const blocked = b && b.code !== 'git' ? b : undefined;
    out.push({ id: m.id, label: m.name, disabled: Boolean(blocked), why: blocked?.code === 'people' ? '人手不够' : blocked ? '没填测试命令' : undefined });
  }
  return out;
}

function Composer({
  groupId,
  config,
  names,
  summary,
  view,
  pendingQuestion,
}: {
  groupId: string;
  config: GroupConfig;
  names: Record<string, string>;
  summary: GroupSummary;
  view: RunView;
  pendingQuestion?: string;
}) {
  const employees = useStore((s) => s.employees);
  const [text, setTextState] = useState(() => drafts.get(groupId) ?? '');
  /** 给这一个任务指定的协同方式（空：按项目组的设置）；发出去后恢复 */
  const [style, setStyle] = useState<GroupStyle | ''>('');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const setText = (t: string) => {
    drafts.set(groupId, t);
    setTextState(t);
  };

  useEffect(() => {
    if (pendingQuestion) ref.current?.focus();
  }, [pendingQuestion]);

  const insert = (name: string) => {
    const el = ref.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const head = `${before}${before && !/\s$/.test(before) ? ' ' : ''}@${name} `;
    setText(head + text.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(head.length, head.length);
    });
  };

  const choices = useMemo(() => styleChoices(config), [config]);
  // @ 了人：只让他们回复，用不上协同方式
  const mentioned = findMentions(text, names, Boolean(config.reporter)).length > 0;
  const styled = Boolean(style) && !pendingQuestion && !mentioned;

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    try {
      await call('sendGroupMessage', groupId, t, undefined, styled && style ? style : undefined);
      setText('');
      setStyle('');
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const busy = summary.status !== 'idle';
  // 正在做的任务是不是自主协同（这时你插的话负责人安排下一步时会看到）
  const current = view.openTask?.kind === 'task' ? (view.taskStyle?.taskId === view.openTask.taskId ? view.taskStyle.style : config.style) : undefined;
  const hint = pendingQuestion
    ? '负责人在等你回复：直接写你的回答'
    : busy
      ? current === 'auto'
        ? '成员正在干活。现在发的消息，负责人安排下一步时会看到'
        : '成员正在干活。现在发的消息会排队，做完这件再处理'
      : `不 @ 人：交给全组；@ 成员：只让他回复${config.reporter ? '；@汇报员：问进展' : ''}`;

  return (
    <div className="composer">
      <div className="composer-chips">
        {config.members.map((m) => (
          <button key={m.id} className="mention-chip" onClick={() => insert(names[m.id])} title={`@${names[m.id]}：只让他回复`}>
            {(() => {
              const e = m.employeeId ? employees.find((x) => x.id === m.employeeId) : undefined;
              return e ? <EmployeeAvatar e={{ ...e, agent: m.agent }} size={16} badge={false} /> : <AgentAvatar agent={m.agent} size={16} />;
            })()}
            @{names[m.id]}
          </button>
        ))}
        {config.reporter && (
          <button className="mention-chip reporter" onClick={() => insert(REPORTER_NAME)} title="@汇报员：问它现在进展如何">
            <Megaphone size={13} />@{REPORTER_NAME}
          </button>
        )}
      </div>
      <div className="composer-box">
        <textarea
          ref={ref}
          className="composer-input"
          rows={2}
          value={text}
          placeholder={pendingQuestion ? `回复负责人：${pendingQuestion}` : `在「${config.name}」里说点什么…`}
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
        <button className="btn primary" onClick={() => void send()} disabled={!text.trim() || sending}>
          {sending ? <Spinner size={15} /> : <SendHorizontal size={15} />}
          发送
        </button>
      </div>
      <div className="composer-hint muted small">
        {!pendingQuestion && (
          <select
            className={`input select composer-style ${style ? 'on' : ''}`}
            value={style}
            onChange={(e) => setStyle(e.target.value as GroupStyle | '')}
            title="给这一个任务指定协同方式（只对交给全组的任务有用，发出去后恢复成项目组的设置）"
            aria-label="这个任务的协同方式"
          >
            <option value="">按项目组设置（{styleName(config.style)}）</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id} disabled={c.disabled}>
                这次用：{c.label}
                {c.why ? `（${c.why}）` : ''}
              </option>
            ))}
          </select>
        )}
        <span>
          {style && mentioned && !pendingQuestion ? <span className="warn-text">@ 了成员：只让他回复，用不上指定的协同方式。</span> : hint} · Enter 发送，Shift + Enter 换行
          {summary.queued > 0 ? ` · 还有 ${summary.queued} 条排队` : ''}
        </span>
      </div>
    </div>
  );
}

// ---------------- 右栏 ----------------

function NowRow({ turn, who, now }: { turn: TurnView; who: string; now: number }) {
  const lastTool = [...turn.parts].reverse().find((p): p is ToolPart => p.kind === 'tool');
  return (
    <div className="now-row">
      <AgentAvatar agent={turn.agent} size={22} name={turn.agentName} />
      <div className="now-main">
        <div className="now-who">
          <b>{who}</b>
          <span className="muted small">{fmtDuration(now - turn.startTs)}</span>
        </div>
        <div className="now-what small">{turn.title}</div>
        {lastTool && <div className="now-tool muted small">{lastTool.title || lastTool.name}</div>}
      </div>
      <Spinner size={12} />
    </div>
  );
}

function GroupSide({
  view,
  config,
  summary,
  names,
  coordId,
  whoOf,
  onReport,
}: {
  view: RunView;
  config: GroupConfig;
  summary: GroupSummary;
  names: Record<string, string>;
  coordId?: string;
  whoOf: (t: TurnView) => string;
  onReport: () => void;
}) {
  const meta = useAgentMeta();
  const employees = useStore((s) => s.employees);
  const busy = summary.status !== 'idle';
  const now = useNow(busy);
  const [showHistory, setShowHistory] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const led = isLedStyle(config.style);

  const remove = async (m: GroupMember) => {
    const name = names[m.id];
    if (!(await askConfirm({ title: `把${name}移出「${config.name}」？`, body: '他在这个项目里的会话会结束；技能和经验都保留，以后还能再拉进来。', confirmText: '移出' }))) return;
    setRemoving(m.id);
    try {
      await removeFromGroup(view.id, m.id);
      toast(`${name}离开了「${config.name}」`, 'success');
    } catch (e) {
      toast(`没移出去：${cleanError(e)}`, 'error');
    } finally {
      setRemoving(undefined);
    }
  };
  const running = Object.values(view.turns).filter((t) => t.state === 'running' && t.pid !== REPORTER_PID);
  const reports = view.reports.map((id) => view.turns[id]).filter((t): t is TurnView => Boolean(t));
  const latest = [...reports].reverse().find((t) => t.state === 'running' || (t.state === 'ok' && reportText(t)));
  const history = reports.filter((t) => t !== latest && t.state === 'ok' && reportText(t)).reverse();

  return (
    <aside className="run-side group-side">
      <div className="side-section">
        <div className="side-title">实时状态</div>
        {view.openTask ? (
          <div className="now-task">
            <div className="now-task-title">
              {view.openTask.kind === 'direct' ? '直接对话' : '正在做'}：{view.openTask.title}
            </div>
            <div className="muted small">已经 {fmtDuration(now - view.openTask.startTs)}</div>
          </div>
        ) : (
          <div className="muted small">空闲。发一条消息开始干活。</div>
        )}
        {running.map((t) => (
          <NowRow key={t.turnId} turn={t} who={whoOf(t)} now={now} />
        ))}
        {summary.status === 'waiting' && (
          <div className="now-wait">
            <Hand size={13} /> 在等你回复
          </div>
        )}
        {summary.queued > 0 && <div className="muted small">还有 {summary.queued} 条消息排队</div>}
      </div>

      <PlanSide view={view} />
      <BlueprintSide groupId={view.id} blueprint={view.blueprint} hasPlanner={Boolean(config.planner)} writeDocs={Boolean(config.planner?.writeDocs)} />
      {config.planner === undefined && config.supervisor === undefined && (
        <div className="side-section">
          <div className="side-title">规划师和监工</div>
          <div className="muted small">
            这个项目组还没有。在「项目组设置」里打开后：每个任务先由{PLANNER_NAME}写 spec 和分工计划，{SUPERVISOR_NAME}盯着进度防跑偏、做完逐条验收。
          </div>
        </div>
      )}

      {(config.reporter || reports.length > 0) && (
        <div className="side-section">
          <div className="side-title side-title-row">
            <span>汇报员</span>
            {config.reporter && (
              <button className="link small" onClick={onReport}>
                立即汇报
              </button>
            )}
          </div>
          {config.reporter && (
            <div className="reporter-line">
              <AgentAvatar agent={config.reporter.agent} size={20} />
              <span>{meta(config.reporter.agent).name}</span>
              <span className="muted small">{reporterRule(config.reporter)}</span>
            </div>
          )}
          {latest ? (
            <div className="side-report">
              <div className="muted small">{latest.state === 'running' ? '正在整理…' : `${clock(latest.endTs ?? latest.startTs)} · ${latest.title}`}</div>
              {reportText(latest) && <Markdown text={reportText(latest)} />}
            </div>
          ) : (
            <div className="muted small">还没有汇报。干活时它会主动汇报，你也可以 @汇报员 问它。</div>
          )}
          {history.length > 0 && (
            <>
              <button className="link small" onClick={() => setShowHistory(!showHistory)}>
                {showHistory ? '收起之前的汇报' : `之前的汇报（${history.length}）`}
              </button>
              {showHistory &&
                history.map((t) => (
                  <div key={t.turnId} className="side-report old">
                    <div className="muted small">
                      {clock(t.endTs ?? t.startTs)} · {t.title}
                    </div>
                    <Markdown text={reportText(t)} />
                  </div>
                ))}
            </>
          )}
        </div>
      )}

      <div className="side-section">
        <div className="side-title side-title-row">
          <span>成员</span>
          <button
            className="link small"
            onClick={() => setInviting(true)}
            disabled={busy || config.members.length >= MAX_GROUP_MEMBERS}
            title={busy ? '有任务在做时不能改成员：等它做完或者先停止' : config.members.length >= MAX_GROUP_MEMBERS ? `最多 ${MAX_GROUP_MEMBERS} 个成员` : '从公司里拉员工进组'}
          >
            <UserPlus size={13} /> 拉人进组
          </button>
        </div>
        {config.members.map((m) => {
          const st = view.stats[m.id];
          const decide = m.id === coordId ? view.stats[COORDINATOR_PID] : undefined;
          const choose = m.id === coordId ? view.stats[CHOOSER_PID] : undefined;
          const turns = (st?.turns ?? 0) + (decide?.turns ?? 0) + (choose?.turns ?? 0);
          const tokens = (st ? st.input + st.output : 0) + (decide ? decide.input + decide.output : 0) + (choose ? choose.input + choose.output : 0);
          const current = st?.activeAgent ?? m.agent;
          const e: Employee | undefined = m.employeeId ? employees.find((x) => x.id === m.employeeId) : undefined;
          const skills = e ? topSkills(e.skills, 2) : [];
          return (
            <div className="pcard member-card" key={m.id}>
              {e ? <EmployeeAvatar e={{ ...e, agent: current }} size={30} /> : <AgentAvatar agent={current} size={30} name={view.agentNames[current]} />}
              <div className="pcard-main">
                <div className="pcard-name">
                  {e ? (
                    <button className="link" onClick={() => openEmployee(e.id)} title={`打开${e.name}的档案`}>
                      {names[m.id]}
                    </button>
                  ) : (
                    names[m.id]
                  )}
                  {led && m.id === coordId && (
                    <span className="decision-tag" title="负责人：选协同方式、安排谁做什么">
                      负责人
                    </span>
                  )}
                  {st?.running || decide?.running || choose?.running ? <Spinner size={12} /> : null}
                </div>
                <div className="pcard-role">
                  {memberRole(config.style, m)} · {PERMISSION_LABELS[m.permission]}
                  {e?.title ? ` · ${e.title}` : ''}
                </div>
                {skills.length > 0 && (
                  <div className="member-skills">
                    {skills.map((x) => (
                      <SkillBadge key={x.name} s={x} />
                    ))}
                  </div>
                )}
                <div className="pcard-stat">
                  {meta(m.agent).name}
                  {m.model ? ` · ${m.model}` : ''} · {turns} 次调用{tokens > 0 ? ` · ${fmtTokens(tokens)} tokens` : ''}
                </div>
              </div>
              {!busy && config.members.length > 1 && (
                <button className="icon-btn sm pcard-remove" title={`把${names[m.id]}移出项目组`} disabled={removing === m.id} onClick={() => void remove(m)}>
                  {removing === m.id ? <Spinner size={12} /> : <X size={13} />}
                </button>
              )}
            </div>
          );
        })}
        {[
          { pid: PLANNER_PID, cfg: config.planner, name: PLANNER_NAME, role: '写 spec 和分工计划，维护蓝图' },
          { pid: SUPERVISOR_PID, cfg: config.supervisor, name: SUPERVISOR_NAME, role: '盯进度防跑偏，收尾验收' },
        ].map(({ pid, cfg, name, role }) => {
          if (!cfg) return null;
          const st = view.stats[pid];
          const tokens = st ? st.input + st.output : 0;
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
                  {meta(cfg.agent).name} · {st?.turns ?? 0} 次调用{tokens > 0 ? ` · ${fmtTokens(tokens)} tokens` : ''}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {inviting && <InviteDialog groupId={view.id} view={view} config={config} onClose={() => setInviting(false)} />}
    </aside>
  );
}

/** 拉员工进组：按项目说明和最近的消息推荐，对口的、在这个项目干过的排在前面 */
function InviteDialog({ groupId, view, config, onClose }: { groupId: string; view: RunView; config: GroupConfig; onClose: () => void }) {
  const employees = useStore((s) => s.employees);
  const groups = useStore((s) => s.groups);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 预设流程里每个新人要担任一个还缺人的角色：能拉几位还看角色的空位
  const mode = isLedStyle(config.style) ? undefined : MODE_MAP[config.style];
  const roleRoom = mode ? mode.roles.reduce((n, r) => n + Math.max(0, r.max - config.members.filter((m) => m.role === r.key).length), 0) : Infinity;
  const rolesFull = Boolean(mode) && roleRoom === 0;
  const room = Math.min(MAX_GROUP_MEMBERS - config.members.length, roleRoom);
  const ranked = useMemo(() => {
    const recent = view.items
      .filter((it): it is Extract<Item, { kind: 'message' }> => it.kind === 'message')
      .slice(-6)
      .map((it) => it.text);
    const inTeam = new Set(config.members.map((m) => m.employeeId).filter((x): x is string => Boolean(x)));
    const cwd = config.cwd.replace(/[\\/]+$/, '');
    const inProject = new Set<string>();
    for (const g of groups) if (g.id !== groupId && g.cwd.replace(/[\\/]+$/, '') === cwd) for (const m of g.members) if (m.employeeId) inProject.add(m.employeeId);
    return rankStaff(employees, [config.name, config.goal ?? '', ...recent].join('\n'), { exclude: inTeam, inProject });
  }, [employees, groups, groupId, config, view.items]);

  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else if (next.size < room) next.add(id);
    setPicked(next);
    setError('');
  };
  const submit = async () => {
    if (!picked.size) return;
    setBusy(true);
    setError('');
    try {
      await addToGroup(groupId, [...picked]);
      const names = ranked.filter((r) => picked.has(r.employee.id)).map((r) => r.employee.name);
      toast(`${names.join('、')}加入了「${config.name}」`, 'success', { detail: '下一个任务起参与' });
      onClose();
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setBusy(false);
    }
  };
  const hire = () => {
    onClose();
    openEmployeeDialog({
      onDone: (e) =>
        void addToGroup(groupId, [e.id]).then(
          () => toast(`${e.name}加入了「${config.name}」`, 'success'),
          (err: unknown) => toast(`招好了，但没拉进组：${cleanError(err)}`, 'error'),
        ),
    });
  };

  return (
    <Modal
      title={`拉员工进「${config.name}」`}
      wide
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {error && <span className="form-error">{error}</span>}
          <button className="btn ghost foot-left" onClick={hire} disabled={busy}>
            <UserPlus size={14} />
            招聘新员工
          </button>
          <button className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy || !picked.size}>
            {busy ? <Spinner size={14} /> : <UserPlus size={14} />}
            拉进来{picked.size ? `（${picked.size}）` : ''}
          </button>
        </>
      }
    >
      <p className="muted small invite-intro">
        按项目说明和最近的消息推荐：技能对口的、在这个项目里干过的排在前面。拉进来后从下一个任务起参与{mode ? `，在「${mode.name}」里担任还缺人的角色` : ''}。
        {rolesFull ? '' : `还能拉 ${room} 位。`}
      </p>
      {rolesFull && mode && (
        <div className="banner warn invite-full">
          <CircleAlert size={16} />
          <div>
            「{mode.name}」的角色都有人了，现在拉不进新人。要再拉人：在「项目组设置」里把协同方式换成「智能选择」或者「自主协同」（负责人会按每个任务的需要安排人手）。
          </div>
        </div>
      )}
      {ranked.length === 0 ? (
        <div className="muted">公司里的员工都在这个项目组里了。可以招聘新员工。</div>
      ) : (
        <div className="invite-list">
          {ranked.map(({ employee: e, reasons }, i) => {
            const on = picked.has(e.id);
            return (
              <label key={e.id} className={`invite-item ${on ? 'on' : ''}`}>
                <input type="checkbox" checked={on} disabled={!on && picked.size >= room} onChange={() => toggle(e.id)} />
                <EmployeeAvatar e={e} size={32} />
                <span className="invite-main">
                  <span className="invite-name">
                    <b>{e.name}</b>
                    {i === 0 && reasons.length > 0 && <span className="chip accent">最对口</span>}
                    <span className="muted small ellipsis">{employeeLine(e)}</span>
                  </span>
                  {reasons.length > 0 && <span className="small invite-why">{reasons.join(' · ')}</span>}
                  <span className="member-skills">
                    {topSkills(e.skills, 4).map((x) => (
                      <SkillBadge key={x.name} s={x} />
                    ))}
                    <span className="muted small">参与过 {e.tasks} 个任务</span>
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
