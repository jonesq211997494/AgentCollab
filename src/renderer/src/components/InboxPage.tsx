// 统一「待办」收件箱：集中展示各项目组等你回复、CEO 提议、预算暂停、定时巡检待审查、待确认错误记忆。
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Clock,
  Crown,
  Hand,
  Inbox,
  NotebookPen,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { InboxItem, InboxItemKind } from '../../../shared/workbench';
import { cleanError } from '../api';
import { openGroup, openSettings, setSection, toast, useStore } from '../store';
import { wbDecideAutomationRun, wbListInbox } from '../workbenchApi';
import { EmptyState, Spinner, relTime, useNow } from './ui';

const KIND_META: Record<InboxItemKind, { label: string; cls: string; Icon: typeof Hand }> = {
  group_waiting: { label: '等你回复', cls: 'warn', Icon: Hand },
  ceo_proposal: { label: 'CEO 提议', cls: 'warn', Icon: Crown },
  budget_paused: { label: '预算熔断', cls: 'bad', Icon: AlertTriangle },
  automation_review: { label: '巡检待审', cls: 'cx-standard', Icon: Clock },
  lesson_pending: { label: '待确认记忆', cls: 'cx-simple', Icon: NotebookPen },
};

export function InboxPage() {
  const groups = useStore((s) => s.groups);
  const ceo = useStore((s) => s.ceo);
  const lessons = useStore((s) => s.lessons);
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string>();
  const now = useNow(true, 30_000);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await wbListInbox();
      setItems(list);
    } catch (e) {
      toast(`加载待办失败：${cleanError(e)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, groups, ceo?.pending, ceo?.status, lessons?.length]);

  const jump = (item: InboxItem) => {
    if (item.kind === 'automation_review') {
      openSettings('automations');
      return;
    }
    if (item.kind === 'lesson_pending') {
      openSettings('memory');
      return;
    }
    if (item.targetSection === 'group' && item.groupId) {
      openGroup(item.groupId);
      return;
    }
    if (item.targetSection === 'ceo') {
      setSection('ceo');
      return;
    }
    openSettings('general');
  };

  const decideAuto = async (item: InboxItem, decision: 'merged' | 'discarded') => {
    if (!item.refId) return;
    setBusyId(item.id);
    try {
      await wbDecideAutomationRun(item.refId, decision);
      toast(decision === 'merged' ? '已采纳并合并巡检改动' : '已丢弃巡检改动并清理工作区', 'success');
      await load();
    } catch (e) {
      toast(`操作失败：${cleanError(e)}`, 'error');
    } finally {
      setBusyId(undefined);
    }
  };

  const high = items.filter((i) => i.priority === 'high');
  const normal = items.filter((i) => i.priority !== 'high');

  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-header with-action">
          <div>
            <h1>待我处理</h1>
            <p className="muted">集中查看所有项目组提问、CEO 审批、预算暂停与后台巡检待审查结果。</p>
          </div>
          <div className="row">
            <button className="btn" onClick={() => void load()} disabled={loading}>
              {loading ? <Spinner size={14} /> : <RefreshCw size={14} />}
              刷新
            </button>
          </div>
        </header>

        {!loading && items.length === 0 ? (
          <div className="card">
            <EmptyState
              icon={<Inbox size={22} />}
              title="所有事项均已清空"
              actions={
                <>
                  <button className="btn primary" onClick={() => setSection('group')}>
                    前往项目组
                  </button>
                  <button className="btn" onClick={() => openSettings('automations')}>
                    配置定时巡检
                  </button>
                </>
              }
            >
              当项目组等待回复、CEO 发起审批、任务触发预算上限或定时巡检产出待审改动时，都会第一时间汇总到这里。
            </EmptyState>
          </div>
        ) : (
          <>
            {high.length > 0 && (
              <section className="card">
                <div className="card-title">
                  <span>需优先处理</span>
                  <span className="chip warn">{high.length}</span>
                </div>
                <div className="inbox-list">
                  {high.map((item) => {
                    const meta = KIND_META[item.kind];
                    return (
                      <div key={item.id} className="inbox-row high">
                        <span className={`chip ${meta.cls}`}>
                          <meta.Icon size={12} /> {meta.label}
                        </span>
                        <div className="inbox-main">
                          <div className="inbox-title">{item.title}</div>
                          <div className="muted small">{item.subtitle}</div>
                        </div>
                        <span className="muted small">{relTime(item.ts, now)}</span>
                        <button className="btn sm primary" onClick={() => jump(item)}>
                          去处理 <ArrowRight size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {normal.length > 0 && (
              <section className="card">
                <div className="card-title">
                  <span>待审查与确认</span>
                  <span className="chip">{normal.length}</span>
                </div>
                <div className="inbox-list">
                  {normal.map((item) => {
                    const meta = KIND_META[item.kind];
                    const busy = busyId === item.id;
                    return (
                      <div key={item.id} className="inbox-row">
                        <span className={`chip ${meta.cls}`}>
                          <meta.Icon size={12} /> {meta.label}
                        </span>
                        <div className="inbox-main">
                          <div className="inbox-title">{item.title}</div>
                          <div className="muted small">{item.subtitle}</div>
                        </div>
                        <span className="muted small">{relTime(item.ts, now)}</span>
                        <div className="row">
                          {item.kind === 'automation_review' && item.refId && (
                            <>
                              <button className="btn sm primary" disabled={busy} onClick={() => void decideAuto(item, 'merged')}>
                                {busy ? <Spinner size={12} /> : <Check size={13} />} 采纳
                              </button>
                              <button className="btn sm" disabled={busy} onClick={() => void decideAuto(item, 'discarded')}>
                                <Trash2 size={13} /> 丢弃
                              </button>
                            </>
                          )}
                          <button className="btn sm" onClick={() => jump(item)}>
                            查看 <ArrowRight size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
