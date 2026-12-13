// 统一「待办」收件箱：集中展示各项目组等你回复、CEO 提议、预算暂停、定时巡检待审查、待确认错误记忆。
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  Crown,
  Hand,
  Inbox,
  NotebookPen,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { InboxItem, InboxItemKind } from '../../../shared/workbench';
import { bridge, cleanError } from '../api';
import { AutomationReview } from './AutomationReview';
import { openGroup, openSettings, setSection, toast, useStore } from '../store';
import { wbListInbox } from '../workbenchApi';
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
  const [reviewId, setReviewId] = useState<string>();
  const [error, setError] = useState(false);
  const seq = useRef(0);
  const now = useNow(true, 30_000);

  const load = useCallback(async () => {
    const request = ++seq.current;
    setLoading(true);
    try {
      const list = await wbListInbox();
      if (seq.current !== request) return;
      setError(false);
      setItems(list);
    } catch (e) {
      if (seq.current !== request) return;
      setError(true);
      toast(`加载待办失败：${cleanError(e)}`, 'error');
    } finally {
      if (seq.current === request) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, groups, ceo?.pending, ceo?.status, lessons?.length]);

  useEffect(() => {
    const off = bridge?.subscribe(msg => { if (msg.kind === 'automations') void load(); });
    return () => { seq.current++; off?.(); };
  }, [load]);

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

        {reviewId && <AutomationReview key={reviewId} id={reviewId} close={() => setReviewId(undefined)} refresh={() => void load()} />}
        {error && <p role="alert" className="danger">待办同步失败，请刷新后核对。</p>}
        {!loading && !error && items.length === 0 ? (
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
                            <button className="btn sm primary" disabled={error} onClick={() => setReviewId(item.refId)}>审查改动</button>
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
