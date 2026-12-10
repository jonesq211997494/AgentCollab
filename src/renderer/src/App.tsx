import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { bridge } from './api';
import { AddAgentDialog } from './components/AgentDialog';
import { AuthDialog } from './components/AuthDialog';
import { AppRail } from './components/AppRail';
import { CeoPage } from './components/Ceo';
import { CommandPalette } from './components/CommandPalette';
import { GroupEmpty, GroupFormPage } from './components/GroupForm';
import { GroupPage } from './components/GroupPage';
import { GroupSidebar } from './components/GroupSidebar';
import { InboxPage } from './components/InboxPage';
import { LessonDialog } from './components/Memory';
import { MonitorView } from './components/MonitorView';
import { SETTINGS_TAB_META, SettingsHub } from './components/SettingsHub';
import { EmployeeDialog, StaffPage, StaffSidebar } from './components/Staff';
import { ConfirmDialog, PhoneBack, Spinner } from './components/ui';
import { initCli } from './cli';
import { clearToasts, dismissToast, initApp, setCmdOpen, useStore, type Section } from './store';

const TOAST_ICONS = { info: Info, success: CircleCheck, warn: TriangleAlert, error: CircleAlert };

/** 窗口标题里各栏目的名字（设置另外带上分页） */
const SECTION_TITLES: Record<Exclude<Section, 'settings'>, string> = { ceo: 'CEO', inbox: '待办', group: '项目组', staff: '员工', monitor: '用量监控' };

/** 同时最多显示几条提示：多的收成「还有 N 条」（还在页面里，只是先藏起来，到时间照样消失） */
const TOASTS_SHOWN = 2;

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const hiddenCount = Math.max(0, toasts.length - TOASTS_SHOWN);
  return (
    <div className="toasts" aria-live="polite">
      {hiddenCount > 0 && (
        <button type="button" className="toast-more" onClick={clearToasts} title="清掉所有提示">
          还有 {hiddenCount} 条提示 · 全部清除
        </button>
      )}
      {toasts.map((t, i) => {
        const hidden = i < hiddenCount;
        const Icon = TOAST_ICONS[t.level];
        const content = (
          <>
            <Icon size={15} />
            <span>
              {t.text}
              {t.detail && <span className="toast-detail">{t.detail}</span>}
            </span>
          </>
        );
        const action = t.action;
        return action ? (
          <button
            key={t.id}
            type="button"
            hidden={hidden}
            className={`toast ${t.level} clickable`}
            onClick={() => {
              action();
              dismissToast(t.id);
            }}
          >
            {content}
          </button>
        ) : (
          <div key={t.id} hidden={hidden} className={`toast ${t.level}`} onClick={() => dismissToast(t.id)}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

export function App() {
  const ready = useStore((s) => s.ready);
  const initError = useStore((s) => s.initError);
  const groupRoute = useStore((s) => s.groupRoute);
  const theme = useStore((s) => s.theme);
  const section = useStore((s) => s.section);
  const sideOpen = useStore((s) => s.sideOpen);
  // 手机上项目组、员工两栏：看详情时藏起列表（宽屏上不影响）
  const phoneDetail = useStore((s) => (section === 'group' || section === 'staff') && Boolean(s.phoneDetail[section]));
  const settingsTab = useStore((s) => s.settingsTab);
  const addDialog = useStore((s) => s.addDialog);
  const authDialog = useStore((s) => s.authDialog);
  const lessonDialog = useStore((s) => Boolean(s.lessonDialog));
  const employeeDialog = useStore((s) => s.employeeDialog);
  const cmdOpen = useStore((s) => s.cmdOpen);
  // 用量监控页第一次切过去时才加载，之后一直保留
  const [monitorOpened, setMonitorOpened] = useState(section === 'monitor');
  if (section === 'monitor' && !monitorOpened) setMonitorOpened(true);

  useEffect(() => {
    void initApp();
    void initCli();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen(!useStore.getState().cmdOpen);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = theme;
  }, [theme]);

  // 窗口标题跟着栏目走
  useEffect(() => {
    document.title = section === 'settings' ? `AgentCollab · 设置 · ${SETTINGS_TAB_META[settingsTab].label}` : `AgentCollab · ${SECTION_TITLES[section]}`;
  }, [section, settingsTab]);

  if (!bridge || initError)
    return (
      <div className="boot">
        <CircleAlert size={20} />
        <div>
          <b>{bridge?.remote ? '连不上电脑上的 AgentCollab' : '无法连接后端'}</b>
          <p className="muted">{initError ?? '请通过 npm run dev（桌面版）或 npm run web（浏览器调试模式）启动 AgentCollab。'}</p>
          {bridge?.remote && (
            <button className="btn sm" onClick={() => location.reload()}>
              重试
            </button>
          )}
        </div>
      </div>
    );
  if (!ready)
    return (
      <div className="boot">
        <Spinner size={18} /> 正在启动…
      </div>
    );

  return (
    <div className={`app${sideOpen ? ' side-open' : ''}${phoneDetail ? ' phone-detail' : ''}`}>
      <AppRail />
      <div className="app-section" hidden={section !== 'ceo'}>
        <main className="main">
          <CeoPage />
        </main>
      </div>
      <div className="app-section" hidden={section !== 'inbox'}>
        <main className="main">
          {section === 'inbox' && <InboxPage />}
        </main>
      </div>
      <div className="app-section with-list" hidden={section !== 'group'}>
        <GroupSidebar />
        <main className="main">
          <PhoneBack section="group" label="项目组" />
          {groupRoute.page === 'empty' && <GroupEmpty />}
          {groupRoute.page === 'new' && <GroupFormPage />}
          {groupRoute.page === 'edit' && <GroupFormPage key={`edit-${groupRoute.groupId}`} groupId={groupRoute.groupId} />}
          {groupRoute.page === 'group' && <GroupPage key={groupRoute.groupId} groupId={groupRoute.groupId} />}
        </main>
      </div>
      <div className="app-section with-list" hidden={section !== 'staff'}>
        <StaffSidebar />
        <main className="main">
          <PhoneBack section="staff" label="员工" />
          <StaffPage />
        </main>
      </div>
      <div className="app-section settings-hub" hidden={section !== 'settings'}>
        <SettingsHub />
      </div>
      {monitorOpened && <MonitorView active={section === 'monitor'} />}
      {addDialog && section !== 'monitor' && <AddAgentDialog />}
      {authDialog && section !== 'monitor' && <AuthDialog key={authDialog} id={authDialog} />}
      {lessonDialog && section !== 'monitor' && <LessonDialog />}
      {employeeDialog && section !== 'monitor' && <EmployeeDialog key={employeeDialog.id ?? 'new'} state={employeeDialog} />}
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
      <Toasts />
      <ConfirmDialog />
    </div>
  );
}
