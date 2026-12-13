// 最左侧的切换栏：CEO（替你管理所有员工和项目组、直接和你对接）/ 项目组（员工一起干活）/ 员工（公司的 AI 员工，越干越熟练）/ 用量（各 agent 的 token、费用和额度）；
// 最下面是设置（常规、Agent 接入、协同运行、CLI、错误记忆都在里面）。
// 各栏的页面都一直保留着，来回切换不会丢掉正在编辑的内容。
import { Activity, BriefcaseBusiness, Crown, Inbox, Search, Settings, UsersRound, type LucideIcon } from 'lucide-react';
import { setCmdOpen, setSection, useStore, type Section } from '../store';
import { useCliActiveCount } from './Cli';
import { Logo } from './ui';
import { useEffect, useState } from 'react';
import { bridge } from '../api';
import { wbListAutomationRuns } from '../workbenchApi';

const ITEMS: { id: Exclude<Section, 'settings'>; label: string; title: string; Icon: LucideIcon }[] = [
  { id: 'ceo', label: 'CEO', title: 'CEO：替你管理所有员工和项目组、直接和你对接；你只管说要做什么，它安排人手，需要时招聘新员工，做完向你汇报', Icon: Crown },
  { id: 'inbox', label: '待办', title: '待我处理：集中查看所有项目组等你回复、CEO 审批、预算暂停与后台巡检待审查结果', Icon: Inbox },
  { id: 'group', label: '项目组', title: '项目组：一个项目一个组，把员工拉进来一起干活，负责人按需要选协同方式，汇报员随时向你汇报', Icon: UsersRound },
  { id: 'staff', label: '员工', title: '员工：公司的 AI 员工，在各个项目组里复用，每做完一个任务总结经验、技能越练越熟', Icon: BriefcaseBusiness },
  { id: 'monitor', label: '用量', title: '用量监控：各 agent 的 token、费用和额度', Icon: Activity },
];

function count(n: number): string {
  return n > 99 ? '99+' : String(n);
}

export function AppRail() {
  const section = useStore((s) => s.section);
  const unread = useStore((s) => s.monitorUnread);
  const failed = useStore((s) => s.monitor?.phase === 'failed');
  // 「CEO」：你不在时它说的话、提议、交回的结果；有提议等你批准时标出来
  const ceoUnread = useStore((s) => s.ceoUnread);
  const ceoWaiting = useStore((s) => s.ceo?.status === 'waiting');
  const ceoPending = useStore((s) => s.ceo?.pending ?? 0);
  // 「项目组」：没看的消息条数；有组在等你回复时标出来
  const groupUnread = useStore((s) => Object.values(s.groupUnread).reduce((a, b) => a + b, 0));
  const groupWaitingCount = useStore((s) => s.groups.filter((g) => g.status === 'waiting').length);
  const groupWaiting = groupWaitingCount > 0;
  // 「员工」：你不在时有几次升级
  const staffUnread = useStore((s) => s.staffUnread);
  // 「设置」：错误记忆新记的、等你确认的；协同运行和 CLI 窗口里正在进行的
  const memoryUnread = useStore((s) => s.memoryUnread);
  const memoryPending = useStore((s) => s.lessons?.filter((l) => l.status === 'pending').length ?? 0);
  const runsActive = useStore((s) => s.runs.filter((r) => r.status === 'running' || r.status === 'waiting').length);
  const cliActive = useCliActiveCount();
  const [reviewCount, setReviewCount] = useState(0);
  useEffect(() => {
    let seq = 0;
    const load = async () => {
      const request = ++seq;
      try {
        const runs = await wbListAutomationRuns(0);
        if (request === seq) setReviewCount(runs.filter(r => r.status === 'pending_review').length);
      } catch { /* 连接断开时保留最后一次计数 */ }
    };
    void load();
    const off = bridge?.subscribe(msg => { if (msg.kind === 'automations') void load(); });
    return () => { seq++; off?.(); };
  }, []);

  const mark = (id: Section) => {
    if (section === id) return id === 'monitor' && failed ? <span className="rail-dot warn" title="用量监控已停止" /> : null;
    if (id === 'ceo') {
      if (ceoUnread > 0)
        return (
          <span className={`rail-count ${ceoWaiting ? 'warn' : ''}`} title={`CEO 有 ${ceoUnread} 条新消息${ceoWaiting ? '，有提议等你批准' : ''}`}>
            {count(ceoUnread)}
          </span>
        );
      if (ceoWaiting) return <span className="rail-dot warn" title="CEO 有提议等你批准" />;
    }
    if (id === 'inbox') {
      const pendingTotal = groupWaitingCount + ceoPending + memoryPending + reviewCount;
      if (pendingTotal > 0)
        return (
          <span className="rail-count warn" title={`${pendingTotal} 项待我处理`}>
            {count(pendingTotal)}
          </span>
        );
    }
    if (id === 'group') {
      if (groupUnread > 0)
        return (
          <span className={`rail-count ${groupWaiting ? 'warn' : ''}`} title={`${groupUnread} 条新消息${groupWaiting ? '，有项目组在等你回复' : ''}`}>
            {count(groupUnread)}
          </span>
        );
      if (groupWaiting) return <span className="rail-dot warn" title="有项目组在等你回复" />;
    }
    if (id === 'staff' && staffUnread > 0)
      return (
        <span className="rail-count" title={`员工升级了 ${staffUnread} 次`}>
          {count(staffUnread)}
        </span>
      );
    if (id === 'monitor') {
      if (unread > 0) return <span className="rail-dot" title={`${unread} 条新的用量提醒`} />;
      if (failed) return <span className="rail-dot warn" title="用量监控已停止" />;
    }
    if (id === 'settings') {
      if (memoryUnread > 0)
        return (
          <span className={`rail-count ${memoryPending ? 'warn' : ''}`} title={`错误记忆新记了 ${memoryUnread} 条${memoryPending ? `，${memoryPending} 条等你确认` : ''}`}>
            {count(memoryUnread)}
          </span>
        );
      if (memoryPending > 0) return <span className="rail-dot warn" title={`${memoryPending} 条错误记忆等你确认`} />;
      const busy = runsActive + cliActive;
      if (busy > 0)
        return (
          <span className="rail-count soft" title={[runsActive ? `${runsActive} 个协作正在进行` : '', cliActive ? `${cliActive} 个 CLI 窗口正在运行` : ''].filter(Boolean).join('，')}>
            {count(busy)}
          </span>
        );
    }
    return null;
  };

  const button = (id: Section, label: string, title: string, Icon: LucideIcon) => {
    const current = section === id;
    return (
      <button
        key={id}
        className={`rail-btn ${current ? 'active' : ''}`}
        aria-current={current ? 'page' : undefined}
        title={title}
        onClick={() => setSection(id)}
      >
        <Icon size={20} strokeWidth={current ? 2.2 : 1.9} />
        <span>{label}</span>
        {mark(id)}
      </button>
    );
  };

  return (
    <nav className="rail" aria-label="切换栏目">
      <div className="rail-logo" title="AgentCollab">
        <Logo />
      </div>
      {ITEMS.map(({ id, label, title, Icon }) => button(id, label, title, Icon))}
      <div className="rail-spacer" />
      <button className="rail-btn" title="全局命令面板（Ctrl+K）" aria-label="全局命令面板" onClick={() => setCmdOpen(true)}>
        <Search size={18} strokeWidth={1.9} />
        <span>速搜</span>
      </button>
      {button('settings', '设置', '设置：常规、Agent 接入、协同运行、CLI 窗口、错误记忆、定时巡检、远程访问', Settings)}
    </nav>
  );
}
