// 全局命令面板（Ctrl+K / Cmd+K）：快速跳转项目组、员工、待办、设置与常用操作。
import {
  Activity,
  Bot,
  BriefcaseBusiness,
  Clock,
  Crown,
  Inbox,
  Moon,
  NotebookPen,
  Plus,
  Radio,
  Search,
  SlidersHorizontal,
  SquareTerminal,
  Sun,
  UsersRound,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  navigateGroup,
  openEmployee,
  openEmployeeDialog,
  openGroup,
  openSettings,
  setSection,
  setTheme,
  toast,
  useStore,
} from '../store';
import { wbHireTeamPreset } from '../workbenchApi';
import { cleanError } from '../api';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords: string;
  Icon: LucideIcon;
  run: () => void | Promise<void>;
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const groups = useStore((s) => s.groups);
  const employees = useStore((s) => s.employees);
  const theme = useStore((s) => s.theme);
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [
      { id: 'nav-inbox', group: '导航', label: '打开待办收件箱', hint: '待审批与待回复汇总', keywords: 'inbox todo 待办 收件箱', Icon: Inbox, run: () => setSection('inbox') },
      { id: 'nav-ceo', group: '导航', label: '切到 CEO', hint: '公司管理与任务派发', keywords: 'ceo 老板 统筹', Icon: Crown, run: () => setSection('ceo') },
      { id: 'nav-group', group: '导航', label: '切到项目组', hint: '多 Agent 协作工作区', keywords: 'group 项目组 群', Icon: UsersRound, run: () => setSection('group') },
      { id: 'nav-staff', group: '导航', label: '切到员工花名册', hint: '查看员工技能与经验', keywords: 'staff employee 员工', Icon: BriefcaseBusiness, run: () => setSection('staff') },
      { id: 'nav-monitor', group: '导航', label: '切到用量监控', hint: 'Token、费用与额度', keywords: 'usage monitor 用量 token', Icon: Activity, run: () => setSection('monitor') },
      { id: 'set-general', group: '设置', label: '设置 · 常规', keywords: 'settings general 常规 外观', Icon: SlidersHorizontal, run: () => openSettings('general') },
      { id: 'set-agents', group: '设置', label: '设置 · Agent 管理', keywords: 'agents acp claude codex gemini', Icon: Bot, run: () => openSettings('agents') },
      { id: 'set-collab', group: '设置', label: '设置 · 协同运行', keywords: 'collab run 协同 流水线', Icon: Workflow, run: () => openSettings('collab') },
      { id: 'set-cli', group: '设置', label: '设置 · CLI 窗口', keywords: 'cli terminal 终端', Icon: SquareTerminal, run: () => openSettings('cli') },
      { id: 'set-memory', group: '设置', label: '设置 · 错误记忆', keywords: 'memory lessons 错误 记忆', Icon: NotebookPen, run: () => openSettings('memory') },
      { id: 'set-auto', group: '设置', label: '设置 · 定时巡检', hint: '自动化任务与待审队列', keywords: 'automation cron schedule 定时 巡检 审查', Icon: Clock, run: () => openSettings('automations') },
      { id: 'set-remote', group: '设置', label: '设置 · 远程访问', hint: '局域网 / Tailscale 手机控制面', keywords: 'remote lan mobile tailscale 远程 手机', Icon: Radio, run: () => openSettings('remote') },
      {
        id: 'act-new-group',
        group: '快捷操作',
        label: '新建项目组',
        hint: '代码仓库或科研文档目录',
        keywords: 'new create group 新建 项目组',
        Icon: Plus,
        run: () => {
          setSection('group');
          navigateGroup({ page: 'new' });
        },
      },
      { id: 'act-hire', group: '快捷操作', label: '招聘新员工', keywords: 'hire staff 招聘 员工', Icon: BriefcaseBusiness, run: () => openEmployeeDialog({}) },
      {
        id: 'act-hire-research',
        group: '快捷操作',
        label: '一键招聘科研写作小队',
        hint: '文献核查 + 论文主笔 + 审稿人',
        keywords: 'research academic paper 科研 论文 开题 审稿',
        Icon: UsersRound,
        run: async () => {
          try {
            const added = await wbHireTeamPreset('research');
            toast(`已组建科研写作小队（${added.map((e) => e.name).join('、')}）`, 'success');
            setSection('staff');
          } catch (e) {
            toast(`招聘失败：${cleanError(e)}`, 'error');
          }
        },
      },
      {
        id: 'act-theme',
        group: '快捷操作',
        label: theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
        keywords: 'theme light dark 浅色 深色 外观',
        Icon: theme === 'dark' ? Sun : Moon,
        run: () => setTheme(theme === 'dark' ? 'light' : 'dark'),
      },
    ];

    for (const g of groups) {
      list.push({
        id: `grp-${g.id}`,
        group: '项目组',
        label: g.name,
        hint: g.cwd,
        keywords: `group 项目组 ${g.name} ${g.cwd}`,
        Icon: UsersRound,
        run: () => openGroup(g.id),
      });
    }
    for (const e of employees) {
      list.push({
        id: `emp-${e.id}`,
        group: '员工',
        label: e.name,
        hint: e.title || e.focus || e.agent,
        keywords: `staff 员工 ${e.name} ${e.title ?? ''} ${e.focus ?? ''} ${e.skills.map((s) => s.name).join(' ')}`,
        Icon: BriefcaseBusiness,
        run: () => openEmployee(e.id),
      });
    }
    return list;
  }, [groups, employees, theme]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 18);
    const terms = q.split(/\s+/).filter(Boolean);
    return actions
      .filter((a) => {
        const hay = `${a.label} ${a.hint ?? ''} ${a.group} ${a.keywords}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 20);
  }, [actions, query]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  if (!open) return null;

  const exec = (item: PaletteAction | undefined) => {
    if (!item) return;
    onClose();
    void item.run();
  };

  return (
    <div className="modal-mask cmd-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmd-dialog" role="dialog" aria-modal="true" aria-label="全局命令面板">
        <div className="cmd-head">
          <Search size={16} className="muted" />
          <input
            ref={inputRef}
            className="cmd-input"
            placeholder="搜索项目组、员工、设置或快捷操作…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                exec(filtered[idx]);
              }
            }}
          />
          <kbd className="cmd-kbd">ESC</kbd>
        </div>
        <div className="cmd-list">
          {filtered.length === 0 ? (
            <div className="cmd-empty muted small">没有匹配的命令或项目</div>
          ) : (
            filtered.map((item, i) => (
              <button
                key={item.id}
                type="button"
                className={`cmd-item ${i === idx ? 'active' : ''}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => exec(item)}
              >
                <item.Icon size={15} className="cmd-item-icon" />
                <span className="cmd-item-main">
                  <span className="cmd-item-label">{item.label}</span>
                  {item.hint && <span className="cmd-item-hint ellipsis">{item.hint}</span>}
                </span>
                <span className="cmd-item-group">{item.group}</span>
              </button>
            ))
          )}
        </div>
        <div className="cmd-foot muted small">
          <span>↑↓ 选择 · Enter 执行 · Ctrl+K 随时唤出</span>
        </div>
      </div>
    </div>
  );
}
