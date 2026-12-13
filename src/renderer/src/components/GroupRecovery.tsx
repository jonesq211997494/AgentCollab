import { useCallback, useEffect, useRef, useState } from 'react';
import type { RecoveryCommand, RecoveryView } from '../../../shared/types';
import { bridge, cleanError } from '../api';
import { Modal, Spinner } from './ui';

const stateLabels = { pending: '待执行', uncertain: '结果不确定', done: '已完成', skipped: '已跳过' };

/** 只在组空闲时挂载。旧断点即使不再允许恢复，也要能查看和丢弃。 */
export function GroupRecovery({ groupId }: { groupId: string }) {
  const [view, setView] = useState<RecoveryView | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const request = useRef(0);

  const send = useCallback(async (command: RecoveryCommand) => {
    if (bridge?.platform !== 'desktop' || !bridge.recovery) return;
    const seq = ++request.current;
    setError('');
    setSubmitting(command.action !== 'inspect');
    try {
      const next = await bridge.recovery(groupId, command);
      if (seq === request.current) setView(next);
    } catch (err) {
      if (seq !== request.current) return;
      // 版本或工作区可能已变，不能带着旧确认重试。
      setView(null);
      setError(cleanError(err));
    } finally {
      if (seq === request.current) {
        setSubmitting(false);
        setOpen(false);
      }
    }
  }, [groupId]);

  useEffect(() => {
    void send({ action: 'inspect' });
    return () => { request.current++; };
  }, [send]);

  const refresh = () => {
    setView(null);
    void send({ action: 'inspect' });
  };
  if (error) return (
    <div className="banner error" role="alert">
      <span className="grow">断点操作失败：{error}</span>
      <button className="btn sm" onClick={refresh}>重新检查</button>
    </div>
  );
  if (!view) return null;
  return (
    <>
      <div className="banner warn">
        <span className="grow">{view.damaged ? '分派断点损坏，无法恢复。请核对后隔离文件。' : `第 ${view.step} 步有分派断点${view.blocked ? `，暂不能恢复：${view.blocked}` : '，请核对执行情况'}`}</span>
        <button className="btn sm" disabled={submitting} onClick={refresh}>重新检查</button>
        <button className="btn sm" disabled={submitting} onClick={() => setOpen(true)}>查看断点</button>
      </div>
      {open && (
        <RecoveryDialog key={view.revision} view={view} busy={submitting} onClose={() => setOpen(false)} send={send} />
      )}
    </>
  );
}

function RecoveryDialog({ view, busy, onClose, send }: {
  view: RecoveryView;
  busy: boolean;
  onClose: () => void;
  send: (command: RecoveryCommand) => Promise<void>;
}) {
  const [skip, setSkip] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<'resume' | 'discard' | null>(null);
  const pending = view.assignments.filter((a) => a.state === 'pending').length;
  const uncertain = view.assignments.filter((a) => a.state === 'uncertain');
  const canResume = !view.blocked && pending > 0 && uncertain.every((a) => skip.includes(a.pid));

  const submit = () => {
    if (busy) return;
    if (confirm === 'discard') {
      void send({ action: 'discard', revision: view.revision, confirmed: true });
    } else if (confirm === 'resume' && canResume) {
      void send({ action: 'resume', revision: view.revision, confirmed: true, skipUncertain: uncertain.map((a) => a.pid) });
    }
  };

  return (
    <Modal
      title={view.damaged ? '隔离损坏的分派断点' : `第 ${view.step} 步 · 分派断点`}
      onClose={onClose}
      busy={busy}
      footer={confirm ? (
        <>
          <button className="btn" disabled={busy} onClick={() => setConfirm(null)}>返回核对</button>
          <button className={`btn ${confirm === 'discard' ? 'danger' : 'primary'}`} disabled={busy} onClick={submit}>
            {busy && <Spinner />}
            {confirm === 'discard' ? (view.damaged ? '确认隔离文件' : '确认丢弃断点') : `确认恢复 ${pending} 项后停止`}
          </button>
        </>
      ) : (
        <>
          <button className="btn danger foot-left" onClick={() => setConfirm('discard')}>{view.damaged ? '隔离损坏断点' : '丢弃断点'}</button>
          <button className="btn" onClick={onClose}>暂不处理</button>
          {!view.damaged && <button className="btn primary" disabled={!canResume} onClick={() => setConfirm('resume')}>恢复待执行项</button>}
        </>
      )}
    >
      {!view.damaged && <div className="muted small mono">任务 {view.taskId} · 版本 {view.revision}</div>}
      {view.blocked && <div className="banner warn">无法恢复：{view.blocked}</div>}
      {view.damaged ? (
        <div>{confirm === 'discard' ? '确认隔离后，项目组可以接收新任务。' : '请先核对已完成的工作，避免重复执行。'}原文件会在同一目录中保留为 .damaged 文件。不会执行任务，也不会回滚项目文件。</div>
      ) : confirm === 'discard' ? (
        <div className="banner warn">丢弃后无法再从此断点恢复。已修改的项目文件不会回滚。</div>
      ) : (
        <>
          <div>{pending ? `只执行本批次的 ${pending} 个待执行项，完成后停止，不继续下一步。` : '本批次没有待执行项，无需恢复。'}</div>
          {uncertain.length > 0 && (
            <div className="banner warn">结果不确定的工作可能已经执行。请逐项核对并确认跳过，不会重新执行。</div>
          )}
        </>
      )}
      {view.assignments.map((a) => (
        <div className="task-card" key={a.pid}>
          <div className="task-label">{a.name} · {stateLabels[a.state]}</div>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{a.instruction}</div>
          {a.state === 'uncertain' && !view.blocked && pending > 0 && confirm !== 'discard' && (
            <label className="row">
              <input
                type="checkbox"
                checked={skip.includes(a.pid)}
                disabled={!!confirm}
                onChange={(e) => setSkip(e.target.checked ? [...skip, a.pid] : skip.filter((pid) => pid !== a.pid))}
              />
              已核对，确认跳过 {a.name} 的这项工作
            </label>
          )}
        </div>
      ))}
    </Modal>
  );
}
