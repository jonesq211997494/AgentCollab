// 「设置 → 协同运行」的侧栏：新建协作、协作记录（按固定流程跑一次的多 agent 协作）
import { Plus } from 'lucide-react';
import { MODE_MAP } from '../../../shared/modes';
import { navigate, useStore } from '../store';
import { ModeIcon, STATUS_META, StatusIcon, relTime, useNow } from './ui';

export function Sidebar() {
  const runs = useStore((s) => s.runs);
  const route = useStore((s) => s.route);
  const now = useNow(true, 30_000);
  const currentRun = route.page === 'run' ? route.runId : undefined;

  return (
    <aside className="sidebar">
      <div className="side-intro muted small">按固定流程跑一次的多 agent 协作（流水线、竞赛、评审…）。日常干活用「项目组」更方便。</div>

      <button className={`btn primary block ${route.page === 'new' ? 'is-current' : ''}`} onClick={() => navigate({ page: 'new' })}>
        <Plus size={16} />
        新建协作
      </button>

      <div className="side-label">协作记录</div>
      <nav className="run-list">
        {runs.length === 0 && <div className="side-empty">还没有协作记录。新建一个试试吧。</div>}
        {runs.map((r) => (
          <button
            key={r.id}
            className={`run-item ${currentRun === r.id ? 'active' : ''}`}
            onClick={() => navigate({ page: 'run', runId: r.id })}
            title={r.title}
          >
            <span className="run-item-icon">
              <ModeIcon mode={r.mode} size={15} />
            </span>
            <span className="run-item-main">
              <span className="run-item-title">{r.title}</span>
              <span className="run-item-meta">
                {MODE_MAP[r.mode]?.name ?? r.mode} · {relTime(r.createdAt, now)}
              </span>
            </span>
            <span className={`run-item-status ${STATUS_META[r.status].cls}`} title={STATUS_META[r.status].label}>
              <StatusIcon status={r.status} size={14} />
            </span>
          </button>
        ))}
      </nav>

    </aside>
  );
}
