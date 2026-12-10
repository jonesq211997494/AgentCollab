// 通用的小组件与格式化函数
import {
  Ban,
  Check,
  ChevronLeft,
  CircleAlert,
  CircleCheck,
  CircleX,
  Copy,
  FlaskConical,
  Hourglass,
  Landmark,
  LoaderCircle,
  MessagesSquare,
  Network,
  PanelRight,
  Scale,
  ScanSearch,
  Sparkles,
  TriangleAlert,
  Trophy,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { agentMeta, type AgentMeta } from '../../../shared/agents';
import { MODE_MAP } from '../../../shared/modes';
import type { AgentId, CustomAgentDef, ModeId, RunConfig, RunStatus } from '../../../shared/types';
import { answerConfirm, setPhoneDetail, setSideOpen, useStore } from '../store';

const MODE_ICONS: Record<string, LucideIcon> = { Workflow, Network, MessagesSquare, Trophy, Landmark, Scale, FlaskConical, ScanSearch };

/** 应用的标志（三个点是三家 agent 的颜色），放在最左侧切换栏的最上面 */
export function Logo() {
  return (
    <span className="logo" aria-hidden>
      <span />
      <span />
      <span />
    </span>
  );
}

/** 侧栏顶上：这一栏的标题（带个数）和主要操作 */
export function SideHead({ title, count, children }: { title: string; count?: number; children?: ReactNode }) {
  return (
    <div className="side-head">
      <h2>
        {title}
        {count ? <span className="side-head-count">{count}</span> : null}
      </h2>
      {children}
    </div>
  );
}

/** 空状态：一个图标、一句话、一个主按钮，在区域里居中 */
export function EmptyState({ icon, title, children, actions, className }: { icon: ReactNode; title: string; children?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={`empty-state${className ? ` ${className}` : ''}`}>
      <span className="empty-state-icon">{icon}</span>
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  );
}

/** 软件自己的确认对话框：标题说要做什么，正文说后果；删除类用红色按钮，焦点先落在「取消」上 */
export function ConfirmDialog() {
  const req = useStore((s) => s.confirmReq);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!req) return;
    (req.danger ? cancelRef : okRef).current?.focus();
    // 捕获阶段先拦下 Esc：确认框可能叠在别的对话框上，只关确认框
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      answerConfirm(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [req]);
  if (!req) return null;
  return (
    <div className="modal-mask confirm-mask" onMouseDown={(e) => e.target === e.currentTarget && answerConfirm(false)}>
      <div className={`modal confirm-dialog${req.danger ? ' danger' : ''}`} role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
        <div className="confirm-main">
          {req.danger && (
            <span className="confirm-icon">
              <TriangleAlert size={18} />
            </span>
          )}
          <div className="confirm-text">
            <div className="confirm-title" id="confirm-title">
              {req.title}
            </div>
            {req.body && (
              <p className="confirm-body" id="confirm-body">
                {req.body}
              </p>
            )}
          </div>
        </div>
        <div className="modal-foot">
          <button ref={cancelRef} className="btn" onClick={() => answerConfirm(false)}>
            取消
          </button>
          <button ref={okRef} className={`btn ${req.danger ? 'danger' : 'primary'}`} onClick={() => answerConfirm(true)}>
            {req.confirmText ?? '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 窄窗口里打开 / 收起右侧栏的按钮（宽窗口里右侧栏一直在，按钮藏起来） */
export function SideToggle() {
  const open = useStore((s) => s.sideOpen);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSideOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <button className={`btn ghost side-toggle${open ? ' active' : ''}`} title={open ? '收起侧栏' : '打开侧栏：实时状态、计划和成员'} aria-label={open ? '收起侧栏' : '打开侧栏：实时状态、计划和成员'} aria-expanded={open} onClick={() => setSideOpen(!open)}>
      <PanelRight size={16} />
    </button>
  );
}

/** 手机上（很窄的屏幕）详情页顶上的「返回列表」；宽屏上藏起来 */
export function PhoneBack({ section, label }: { section: 'group' | 'staff'; label: string }) {
  return (
    <button className="btn ghost phone-back" onClick={() => setPhoneDetail(section, false)}>
      <ChevronLeft size={16} /> {label}
    </button>
  );
}

/** 窄窗口里右侧栏打开时，点旁边空白处收起 */
export function SideBackdrop() {
  const open = useStore((s) => s.sideOpen);
  return open ? <div className="side-backdrop" onClick={() => setSideOpen(false)} /> : null;
}

export function ModeIcon({ mode, size = 16 }: { mode: ModeId; size?: number }) {
  const Icon = MODE_ICONS[MODE_MAP[mode]?.icon ?? ''] ?? Sparkles;
  return <Icon size={size} strokeWidth={1.8} />;
}

const NO_CUSTOM: CustomAgentDef[] = [];

/** 你添加的 agent（来自设置） */
export function useCustomAgents(): CustomAgentDef[] {
  return useStore((s) => s.settings?.customAgents ?? NO_CUSTOM);
}

/** 任何 agent 的显示信息；fallbackName 用于记录里已经被删掉的自定义 agent */
export function useAgentMeta(): (id: AgentId, fallbackName?: string) => AgentMeta {
  const custom = useCustomAgents();
  return useCallback((id: AgentId, fallbackName?: string) => agentMeta(id, custom, fallbackName), [custom]);
}

export function Avatar({ color, short, icon, size = 28, title }: { color: string; short: string; icon?: string; size?: number; title?: string }) {
  return (
    <span className="avatar" title={title} style={{ background: color, width: size, height: size, fontSize: Math.round(size * (short.length > 1 ? 0.38 : 0.46)) }}>
      {icon ? (
        // 图标多是单色 SVG：当作蒙版，统一画成白色，深浅主题下都看得清
        <span className="avatar-icon" style={{ WebkitMaskImage: `url("${icon}")`, maskImage: `url("${icon}")` }} />
      ) : (
        short
      )}
    </span>
  );
}

export function AgentAvatar({ agent, size = 28, title, name }: { agent: AgentId; size?: number; title?: string; name?: string }) {
  const m = agentMeta(agent, useCustomAgents(), name);
  return <Avatar color={m.color} short={m.short} icon={m.icon} size={size} title={title ?? m.name} />;
}

/** 对话框：点遮罩或按 Esc 关闭（busy 时不关） */
export function Modal({
  title,
  onClose,
  busy,
  wide,
  children,
  footer,
}: {
  title: ReactNode;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    const first = boxRef.current?.querySelector<HTMLElement>('input, textarea, select');
    first?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" ref={boxRef}>
        <div className="modal-head">
          <div className="modal-title">{title}</div>
          <button className="btn ghost xs" onClick={onClose} disabled={busy} title="关闭" aria-label="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle size={size} className="spin" />;
}

export const STATUS_META: Record<RunStatus, { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'running' },
  waiting: { label: '等你决定', cls: 'waiting' },
  done: { label: '已完成', cls: 'done' },
  failed: { label: '失败', cls: 'failed' },
  cancelled: { label: '已停止', cls: 'cancelled' },
  interrupted: { label: '已中断', cls: 'interrupted' },
};

export function StatusIcon({ status, size = 14 }: { status: RunStatus; size?: number }) {
  switch (status) {
    case 'running':
      return <Spinner size={size} />;
    case 'waiting':
      return <Hourglass size={size} />;
    case 'done':
      return <CircleCheck size={size} />;
    case 'failed':
      return <CircleX size={size} />;
    case 'cancelled':
      return <Ban size={size} />;
    default:
      return <CircleAlert size={size} />;
  }
}

export function StatusBadge({ status }: { status: RunStatus }) {
  const m = STATUS_META[status];
  return (
    <span className={`status-badge ${m.cls}`}>
      <StatusIcon status={status} size={13} />
      {m.label}
    </span>
  );
}

export function CopyButton({ text, label = '复制', className = '' }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={`btn ghost xs ${className}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
      title={label}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
      {label && <span>{done ? '已复制' : label}</span>}
    </button>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <label className={`toggle ${disabled ? 'disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track">
        <span className="toggle-thumb" />
      </span>
      {children && <span className="toggle-label">{children}</span>}
    </label>
  );
}

export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export function fmtTokens(n: number | undefined): string {
  if (!n) return '0';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export function fmtCost(n: number | undefined): string {
  if (!n) return '';
  return n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`;
}

export function relTime(ts: number, now = Date.now()): string {
  const d = now - ts;
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  const date = new Date(ts);
  if (d < 7 * 86_400_000) return `${Math.floor(d / 86_400_000)} 天前`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 时:分（时间线里用） */
export function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 与后端 RunContext 相同的命名规则：同一个 agent 出现多次时加编号 */
export function participantNames(config: RunConfig | undefined, nameOf: (id: AgentId) => string = (id) => agentMeta(id).name): Record<string, string> {
  const out: Record<string, string> = {};
  if (!config) return out;
  const count = new Map<AgentId, number>();
  for (const p of config.participants) count.set(p.agent, (count.get(p.agent) ?? 0) + 1);
  const seen = new Map<AgentId, number>();
  for (const p of config.participants) {
    const n = (seen.get(p.agent) ?? 0) + 1;
    seen.set(p.agent, n);
    const base = nameOf(p.agent);
    out[p.id] = p.label?.trim() || ((count.get(p.agent) ?? 0) > 1 ? `${base} #${n}` : base);
  }
  return out;
}

export function roleLabel(mode: ModeId | undefined, role: string): string {
  return (mode && MODE_MAP[mode]?.roles.find((r) => r.key === role)?.label) || role;
}
