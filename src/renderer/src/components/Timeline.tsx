// 运行时间线中的各类卡片：阶段、agent 回合、提示、需要你决定的问题、验证命令、结果、最终状态
import {
  Ban,
  Bot,
  Brain,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  FileText,
  Flag,
  Globe,
  Hand,
  Info,
  ListChecks,
  Pencil,
  Plug,
  Search,
  Sparkles,
  Hourglass,
  Terminal,
  TriangleAlert,
  UserRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { PERMISSION_LABELS } from '../../../shared/agents';
import type { ToolKind } from '../../../shared/types';
import { call, cleanError } from '../api';
import { toast } from '../store';
import { limitMessage, type AskView, type CheckView, type Item, type Part, type ToolPart, type TurnView } from '../timeline';
import { Markdown } from './Markdown';
import { AgentAvatar, CopyButton, Spinner, fmtCost, fmtDuration, fmtTokens, useAgentMeta, useNow } from './ui';

const TOOL_ICONS: Record<ToolKind, LucideIcon> = {
  read: FileText,
  search: Search,
  edit: Pencil,
  shell: Terminal,
  web: Globe,
  mcp: Plug,
  plan: ListChecks,
  agent: Bot,
  other: Wrench,
};

// ---------------- 阶段 / 提示 / 最终状态 ----------------

export function PhaseRow({ item }: { item: Extract<Item, { kind: 'phase' }> }) {
  return (
    <div className="phase-row">
      <span className="phase-line" />
      <span className="phase-title">
        <Flag size={13} />
        {item.title}
      </span>
      {item.detail && <span className="phase-detail">{item.detail}</span>}
      <span className="phase-line" />
    </div>
  );
}

const NOTE_ICONS = { info: Info, success: CircleCheck, warn: TriangleAlert, error: CircleAlert };

export function NoteRow({ item }: { item: Extract<Item, { kind: 'note' }> }) {
  const Icon = NOTE_ICONS[item.level];
  return (
    <div className={`note-row ${item.level}`}>
      <Icon size={14} />
      <Markdown text={item.text} className="inline" />
    </div>
  );
}

export function StatusRow({ item }: { item: Extract<Item, { kind: 'status' }> }) {
  const map = {
    done: { icon: CircleCheck, text: '协作完成' },
    failed: { icon: CircleX, text: '协作失败' },
    cancelled: { icon: Ban, text: '已停止' },
    interrupted: { icon: CircleAlert, text: '已中断' },
    running: { icon: Info, text: '运行中' },
    waiting: { icon: Info, text: '等待中' },
  } as const;
  const m = map[item.status];
  const Icon = m.icon;
  return (
    <div className={`status-row ${item.status}`}>
      <Icon size={16} />
      <b>{m.text}</b>
      {item.error && <span className="status-error">{item.error}</span>}
    </div>
  );
}

// ---------------- agent 回合 ----------------

function ToolRow({ part }: { part: ToolPart }) {
  const [open, setOpen] = useState(false);
  const Icon = TOOL_ICONS[part.toolKind] ?? Wrench;
  const hasOutput = Boolean(part.output?.trim());
  return (
    <div className={`tool-row ${part.status}`}>
      <button className="tool-head" onClick={() => hasOutput && setOpen(!open)} disabled={!hasOutput}>
        <Icon size={13} className="tool-icon" />
        <span className="tool-title">{part.title || part.name}</span>
        <span className="tool-status">
          {part.status === 'running' ? <Spinner size={12} /> : part.status === 'failed' ? <CircleX size={13} /> : <CircleCheck size={13} />}
        </span>
        {hasOutput && <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />}
      </button>
      {open && hasOutput && <pre className="tool-output">{part.output}</pre>}
    </div>
  );
}

export function ToolGroup({ parts }: { parts: ToolPart[] }) {
  const [expanded, setExpanded] = useState(false);
  const LIMIT = 4;
  const hidden = parts.length > LIMIT && !expanded ? parts.length - 3 : 0;
  return (
    <div className="tool-group">
      {hidden > 0 && (
        <button className="tool-more" onClick={() => setExpanded(true)}>
          <ChevronRight size={13} />
          还有 {hidden} 个操作
        </button>
      )}
      {parts.slice(hidden).map((p) => (
        <ToolRow key={p.id} part={p} />
      ))}
    </div>
  );
}

export function ReasoningBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button className="reasoning-head" onClick={() => setOpen(!open)}>
        <Brain size={13} />
        思考过程
        <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  );
}

/** 连续的工具调用合并成一组 */
export function groupParts(parts: Part[]): (Part | ToolPart[])[] {
  const out: (Part | ToolPart[])[] = [];
  for (const p of parts) {
    if (p.kind === 'tool') {
      const last = out[out.length - 1];
      if (Array.isArray(last)) last.push(p);
      else out.push([p]);
    } else out.push(p);
  }
  return out;
}

export const TurnCard = memo(function TurnCard({
  turn,
  name,
  role,
  defaultCollapsed,
  quiet,
  avatar,
}: {
  turn: TurnView;
  name: string;
  role: string;
  /** 一开始收起（项目组里主持做安排的回合，要看时再点开） */
  defaultCollapsed?: boolean;
  /** 过程性的回合（CEO 想一步、负责人做安排、总结经验、规划和监工）：不画卡片，收起时只占一行 */
  quiet?: boolean;
  /** 这个人自己的头像（员工、CEO）；不给就用 agent 的标志 */
  avatar?: (size: number) => ReactNode;
}) {
  const running = turn.state === 'running';
  const now = useNow(running);
  const [showPrompt, setShowPrompt] = useState(false);
  const [collapsed, setCollapsed] = useState(Boolean(defaultCollapsed));
  const [clamped, setClamped] = useState(true);
  const groups = groupParts(turn.parts);
  const textLen = turn.parts.reduce((n, p) => n + (p.kind === 'text' ? p.text.length : 0), 0);
  const long = !running && (textLen > 2400 || turn.parts.length > 14);
  const elapsed = running ? now - turn.startTs : turn.durationMs;
  const agentMeta = useAgentMeta();
  const meta = agentMeta(turn.agent, turn.agentName);

  return (
    <div className={`turn-card ${turn.state}${quiet ? ' quiet' : ''}${collapsed ? ' collapsed' : ''}`} style={{ ['--agent-color' as string]: meta?.color }}>
      <div className="turn-head" onClick={() => setCollapsed(!collapsed)}>
        {avatar ? avatar(quiet ? 22 : 30) : <AgentAvatar agent={turn.agent} size={quiet ? 22 : 30} name={turn.agentName} />}
        <div className="turn-who">
          <div className="turn-name">
            {name}
            <span className="turn-role">{role}</span>
            {turn.replacing && <span className="turn-replacing">代替 {agentMeta(turn.replacing, turn.replacingName).name}</span>}
          </div>
          <div className="turn-sub">
            {!(quiet && turn.title === role) && <span className="turn-title">{turn.title}</span>}
            {turn.account && (
              <span className="chip account-chip" title="这一步用的账号">
                <UserRound size={11} />
                {turn.account}
              </span>
            )}
            {!quiet && turn.model && <span className="chip">{turn.model}</span>}
            {!quiet && <span className={`chip perm-${turn.permission}`}>{PERMISSION_LABELS[turn.permission]}</span>}
          </div>
        </div>
        <div className="turn-state">
          {running ? <Spinner size={15} /> : turn.state === 'ok' ? <CircleCheck size={15} /> : turn.state === 'failed' ? <CircleX size={15} /> : <Ban size={15} />}
          <span>{fmtDuration(elapsed)}</span>
          <ChevronRight size={15} className={`chev${collapsed ? '' : ' open'}`} />
        </div>
      </div>

      {!collapsed && (
        <>
          <div className={`turn-body ${long && clamped ? 'clamped' : ''}`}>
            {groups.length === 0 && running && <div className="turn-waiting muted">正在思考…</div>}
            {groups.map((g, i) => {
              if (Array.isArray(g)) return <ToolGroup key={`g${i}`} parts={g} />;
              if (g.kind === 'text') return <Markdown key={i} text={g.text} />;
              if (g.kind === 'reasoning') return <ReasoningBlock key={i} text={g.text} />;
              if (g.kind === 'log')
                return (
                  <div key={i} className={`turn-log ${g.level}`}>
                    {g.text}
                  </div>
                );
              return null;
            })}
            {!running && groups.length === 0 && turn.text && <Markdown text={turn.text} />}
            {!running && groups.length === 0 && !turn.text && !turn.error && <div className="muted small">（没有输出）</div>}
            {long && clamped && (
              <div className="clamp-fade">
                <button className="btn sm" onClick={() => setClamped(false)}>
                  展开全文
                </button>
              </div>
            )}
          </div>
          {turn.error && turn.state === 'failed' && (
            <div className={`turn-error${turn.limit ? ' limit' : ''}`}>
              {turn.limit ? <Hourglass size={14} /> : <CircleAlert size={14} />}
              <pre>
                {limitMessage(turn)}
              </pre>
            </div>
          )}
          <div className="turn-foot">
            <button className="link small" onClick={() => setShowPrompt(!showPrompt)}>
              {showPrompt ? '收起提示词' : '查看提示词'}
            </button>
            {quiet && (turn.model || turn.permission) && (
              <span className="turn-foot-chips">
                {turn.model && <span className="chip">{turn.model}</span>}
                <span className={`chip perm-${turn.permission}`}>{PERMISSION_LABELS[turn.permission]}</span>
              </span>
            )}
            {turn.usage && (turn.usage.inputTokens || turn.usage.outputTokens) ? (
              <span className="muted small">
                输入 {fmtTokens(turn.usage.inputTokens)} · 输出 {fmtTokens(turn.usage.outputTokens)} tokens
                {turn.usage.costUsd ? ` · ${fmtCost(turn.usage.costUsd)}` : ''}
              </span>
            ) : null}
            {turn.text && !running && <CopyButton text={turn.text} label="复制回复" />}
          </div>
          {showPrompt && (
            <div className="prompt-box">
              <div className="prompt-meta muted small">工作目录：{turn.cwd}</div>
              <pre>{turn.prompt}</pre>
            </div>
          )}
        </>
      )}
    </div>
  );
});

// ---------------- 需要你决定 ----------------

export const AskCard = memo(function AskCard({
  ask,
  runId,
  canAnswer,
  onAnswer,
}: {
  ask: AskView;
  runId: string;
  canAnswer: boolean;
  /** 怎么提交回答（项目组用自己的接口）；默认回答协作运行里的问题 */
  onAnswer?: (askId: string, choice: string, note: string) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const answered = ask.answer;
  const chosen = answered ? (ask.options.find((o) => o.id === answered.choice)?.label ?? answered.choice) : '';

  const submit = async (choice: string) => {
    setBusy(choice);
    try {
      if (onAnswer) await onAnswer(ask.askId, choice, note);
      else await call('answer', runId, ask.askId, choice, note);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`ask-card ${answered ? 'answered' : canAnswer ? 'pending' : 'expired'}`}>
      <div className="ask-head">
        <Hand size={16} />
        <span>{answered ? '你的决定' : canAnswer ? '需要你决定' : '未回答'}</span>
      </div>
      <div className="ask-question">{ask.question}</div>
      {ask.detail && (
        <div className="ask-detail">
          <Markdown text={ask.detail} />
        </div>
      )}
      {answered ? (
        <div className="ask-answer">
          <CircleCheck size={15} />
          你选择了「{chosen}」{answered.note && <span className="ask-note">：{answered.note}</span>}
        </div>
      ) : canAnswer ? (
        <>
          {ask.allowNote && (
            <textarea
              className="input textarea"
              rows={2}
              placeholder="补充说明（可选）：例如需要调整的地方"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
          <div className="ask-actions">
            {ask.options.map((o) => (
              <button
                key={o.id}
                className={`btn ${o.primary ? 'primary' : o.danger ? 'danger-outline' : ''}`}
                disabled={busy !== null}
                onClick={() => void submit(o.id)}
              >
                {busy === o.id && <Spinner size={14} />}
                {o.label}
              </button>
            ))}
          </div>
        </>
      ) : (
        <div className="muted small">{onAnswer ? '任务已结束，这个问题没有被回答。' : '运行已结束，这个问题没有被回答。'}</div>
      )}
    </div>
  );
});

// ---------------- 验证命令 ----------------

export function CheckCard({ item }: { item: CheckView }) {
  const [open, setOpen] = useState(!item.ok);
  return (
    <div className={`check-card ${item.ok ? 'ok' : 'fail'}`}>
      <button className="check-head" onClick={() => setOpen(!open)}>
        {item.ok ? <CircleCheck size={15} /> : <CircleX size={15} />}
        <span className="check-label">{item.label ?? '验证命令'}</span>
        <code>{item.command}</code>
        <span className="check-meta">
          退出码 {item.exitCode ?? '—'} · {fmtDuration(item.durationMs)}
        </span>
        <ChevronRight size={14} className={`chev${open ? ' open' : ''}`} />
      </button>
      {open && <pre className="check-output">{item.output || '（没有输出）'}</pre>}
    </div>
  );
}

// ---------------- 结果 ----------------

export function ResultCard({ item }: { item: Extract<Item, { kind: 'result' }> }) {
  return (
    <div className="result-card">
      <div className="result-head">
        <Sparkles size={16} />
        <span>{item.title}</span>
        <CopyButton text={item.markdown} label="复制" className="push-right" />
      </div>
      <Markdown text={item.markdown} />
    </div>
  );
}
