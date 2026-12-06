// 「项目组」栏的侧边栏：新建项目组、项目组列表（最近有动静的在前，显示最新一句话和未读数）
import { Plus } from 'lucide-react';
import { styleName } from '../../../shared/groups';
import type { GroupSummary } from '../../../shared/types';
import { navigateGroup, useStore } from '../store';
import { EmployeeAvatar } from './Staff';
import { AgentAvatar, SideHead, StatusIcon, relTime, useNow } from './ui';

/** 项目组的头像：前三个成员的头像叠在一起 */
export function GroupAvatars({ members, size = 22 }: { members: GroupSummary['members']; size?: number }) {
  const shown = members.slice(0, 3);
  return (
    <span className="group-avatars" style={{ width: size + (shown.length - 1) * Math.round(size * 0.45) }}>
      {shown.map((m, i) => (
        <span key={m.id} className="group-avatar" style={{ left: i * Math.round(size * 0.45), zIndex: 3 - i }}>
          {m.employeeId ? (
            <EmployeeAvatar e={{ id: m.employeeId, name: m.name, agent: m.agent }} size={size} badge={false} />
          ) : (
            <AgentAvatar agent={m.agent} size={size} name={m.name} title={m.name} />
          )}
        </span>
      ))}
    </span>
  );
}

export function GroupSidebar() {
  const groups = useStore((s) => s.groups);
  const route = useStore((s) => s.groupRoute);
  const unread = useStore((s) => s.groupUnread);
  const now = useNow(true, 30_000);
  const current = 'groupId' in route ? route.groupId : undefined;

  return (
    <aside className="sidebar">
      <SideHead title="项目组" count={groups.length}>
        <button className={`btn sm ${route.page === 'new' ? 'is-current' : ''}`} onClick={() => navigateGroup({ page: 'new' })}>
          <Plus size={14} />
          新建项目组
        </button>
      </SideHead>

      <nav className="run-list">
        {groups.length === 0 && <div className="side-empty">还没有项目组</div>}
        {groups.map((g) => {
          const n = unread[g.id] ?? 0;
          return (
            <button
              key={g.id}
              className={`run-item group-item ${current === g.id ? 'active' : ''}`}
              onClick={() => navigateGroup({ page: 'group', groupId: g.id })}
              title={g.name}
            >
              <GroupAvatars members={g.members} />
              <span className="run-item-main">
                <span className="run-item-title">{g.name}</span>
                <span className="run-item-meta ellipsis">{g.preview || `${styleName(g.style)} · ${g.members.length} 个成员`}</span>
              </span>
              <span className="group-item-side">
                <span className="group-item-time">{relTime(g.updatedAt, now)}</span>
                {g.status !== 'idle' ? (
                  <span className={`run-item-status ${g.status}`} title={g.status === 'waiting' ? '在等你回复' : '正在干活'}>
                    <StatusIcon status={g.status} size={13} />
                  </span>
                ) : n > 0 ? (
                  <span className="unread-badge">{n > 99 ? '99+' : n}</span>
                ) : null}
              </span>
            </button>
          );
        })}
      </nav>

    </aside>
  );
}
