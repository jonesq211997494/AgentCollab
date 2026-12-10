// 「设置」栏：上面一排分页——常规（外观、运行、员工成长、演示）、Agent 管理、协同运行（按固定流程跑一次的多 agent 协作）、
// CLI（直接用各家 CLI 的窗口）、错误记忆。以前它们在最左侧的切换栏上，现在都收在这里。
// 协同运行、CLI、错误记忆的页面一直保留着（来回切换不丢正在编辑的内容），常规和 Agent 管理第一次打开时才加载。
import { Bot, Clock, NotebookPen, Radio, Settings, SlidersHorizontal, SquareTerminal, Workflow, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { useCli } from '../cli';
import { openSettings, useStore, type SettingsTab } from '../store';
import { AgentsPage } from './AgentsPage';
import { AutomationsPage } from './AutomationsPage';
import { CliHistoryPage, CliNewPage, CliSidebar, CliWindowPage, useCliActiveCount } from './Cli';
import { MemoryPage } from './Memory';
import { NewRunPage } from './NewRunPage';
import { RemoteAccessPage } from './RemoteAccessPage';
import { RunPage } from './RunPage';
import { SettingsPage } from './SettingsPage';
import { Sidebar } from './Sidebar';

export const SETTINGS_TAB_META: Record<SettingsTab, { label: string; title: string; Icon: LucideIcon }> = {
  general: { label: '常规', title: '外观、运行、员工成长、演示 Agent', Icon: SlidersHorizontal },
  agents: { label: 'Agent 管理', title: '添加、安装、登录员工和协作用到的 agent', Icon: Bot },
  collab: { label: '协同运行', title: '按固定流程跑一次的多 agent 协作：流水线、主控分派、竞赛、评审…', Icon: Workflow },
  cli: { label: 'CLI 窗口', title: '直接用 Claude Code、Codex、Gemini CLI：终端和会话窗口两种方式，关掉再打开还能接着聊', Icon: SquareTerminal },
  memory: { label: '错误记忆', title: 'agent 犯过的错和以后怎么避免，所有项目共用（agent 自动记，你可以浏览和修改）', Icon: NotebookPen },
  automations: { label: '定时巡检', title: '周期 / Cron 后台自动巡检代码仓库与科研文档，并进入待审查队列', Icon: Clock },
  remote: { label: '远程与微信', title: '企业微信智能机器人双向群聊桥接，以及局域网 / Tailscale 远程控制面', Icon: Radio },
};

const ORDER: SettingsTab[] = ['general', 'agents', 'collab', 'cli', 'memory', 'automations', 'remote'];

function Count({ n, cls = '', title }: { n: number; cls?: string; title: string }) {
  if (n <= 0) return null;
  return (
    <span className={`hub-count ${cls}`} title={title}>
      {n > 99 ? '99+' : n}
    </span>
  );
}

export function SettingsHub() {
  const tab = useStore((s) => s.settingsTab);
  const route = useStore((s) => s.route);
  const cliRoute = useCli((s) => s.route);
  const runsActive = useStore((s) => s.runs.filter((r) => r.status === 'running' || r.status === 'waiting').length);
  const memoryUnread = useStore((s) => s.memoryUnread);
  const memoryPending = useStore((s) => s.lessons?.filter((l) => l.status === 'pending').length ?? 0);
  const agentProblems = useStore((s) => s.agents?.filter((a) => a.id !== 'mock' && (!a.installed || a.loggedIn === false)).length ?? 0);
  const cliActive = useCliActiveCount();
  // 常规、Agent 管理第一次打开时才加载（Agent 管理一打开就会检测本机），之后一直保留
  const [opened, setOpened] = useState<Set<SettingsTab>>(() => new Set([tab]));
  if (!opened.has(tab)) setOpened(new Set([...opened, tab]));

  const badge = (id: SettingsTab) => {
    if (id === 'agents') return <Count n={agentProblems} cls="warn" title={`${agentProblems} 个 agent 没装好或者没登录`} />;
    if (id === 'collab') return <Count n={runsActive} cls="soft" title={`${runsActive} 个协作正在进行`} />;
    if (id === 'cli') return <Count n={cliActive} cls="soft" title={`${cliActive} 个 CLI 窗口正在运行`} />;
    if (id === 'memory')
      return memoryUnread > 0 ? (
        <Count n={memoryUnread} cls={memoryPending ? 'warn' : ''} title={`新记了 ${memoryUnread} 条${memoryPending ? `，${memoryPending} 条等你确认` : ''}`} />
      ) : (
        <Count n={memoryPending} cls="warn" title={`${memoryPending} 条等你确认`} />
      );
    return null;
  };

  return (
    <>
      <div className="hub-bar">
        <div className="hub-title">
          <Settings size={16} />
          设置
        </div>
        <div className="hub-tabs" role="tablist" aria-label="设置的分页">
          {ORDER.map((id) => {
            const { label, title, Icon } = SETTINGS_TAB_META[id];
            const current = tab === id;
            return (
              <button
                key={id}
                role="tab"
                aria-selected={current}
                className={`hub-tab ${current ? 'active' : ''}`}
                title={title}
                onClick={() => openSettings(id)}
              >
                <Icon size={15} strokeWidth={current ? 2.2 : 1.9} />
                {label}
                {!current && badge(id)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="hub-body">
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'general'}>
          {opened.has('general') && (
            <main className="main">
              <SettingsPage />
            </main>
          )}
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'agents'}>
          {opened.has('agents') && (
            <main className="main">
              <AgentsPage />
            </main>
          )}
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'collab'}>
          <Sidebar />
          <main className="main">
            {route.page === 'new' && <NewRunPage />}
            {route.page === 'run' && <RunPage key={route.runId} runId={route.runId} />}
          </main>
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'cli'}>
          <CliSidebar />
          <main className="main">
            {cliRoute.page === 'new' && <CliNewPage />}
            {cliRoute.page === 'window' && <CliWindowPage key={cliRoute.id} id={cliRoute.id} />}
            {cliRoute.page === 'history' && <CliHistoryPage key={`${cliRoute.item.agent}:${cliRoute.item.sessionId}`} item={cliRoute.item} />}
          </main>
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'memory'}>
          <main className="main">
            <MemoryPage />
          </main>
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'automations'}>
          {opened.has('automations') && (
            <main className="main">
              <AutomationsPage />
            </main>
          )}
        </div>
        <div className="hub-panel" role="tabpanel" hidden={tab !== 'remote'}>
          {opened.has('remote') && (
            <main className="main">
              <RemoteAccessPage />
            </main>
          )}
        </div>
      </div>
    </>
  );
}
