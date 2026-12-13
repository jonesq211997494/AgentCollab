import { Check, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AutomationPreview, ReviewAction } from '../../../shared/workbench';
import { cleanError } from '../api';
import { toast } from '../store';
import { wbDecideAutomationRun, wbPreviewAutomationRun } from '../workbenchApi';
import { Modal, Spinner } from './ui';

/** 待办和设置使用同一份预览，动作只提交画面上实际显示的快照。 */
export function AutomationReview({ id, close, refresh }: { id: string; close: () => void; refresh: () => void }) {
  const [data, setData] = useState<AutomationPreview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [choice, setChoice] = useState<ReviewAction>();
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    setData(undefined);
    setChoice(undefined);
    setError('');
    wbPreviewAutomationRun(id).then(r => { if (active) setData(r); }, e => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [id, revision]);

  const confirm = async () => {
    if (!data || !choice || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const r = await wbDecideAutomationRun(id, choice, { head: data.head, targetHead: data.targetHead });
      if (r.status !== (choice === 'cleanup' ? 'merged' : choice)) throw new Error('未确认处理结果，请刷新列表核对');
      if (r.cleanupWarning) toast(r.cleanupWarning, 'warn');
      else if (choice === 'cleanup') toast('临时工作区和分支已清理，未重新合并', 'success');
      else toast(choice === 'merged' ? '已采纳巡检改动，临时工作区已清理' : '已丢弃巡检改动，临时工作区已清理', 'success');
      close();
    } catch (e) {
      setError(cleanError(e));
      setChoice(undefined);
      setData(undefined);
    } finally {
      setBusy(false);
      pending.current = false;
      refresh();
    }
  };
  const merge = choice === 'merged';
  const cleanup = data?.status === 'merged';
  const short = (s?: string) => s?.slice(0, 10) || '未知';
  return (
    <Modal title="审查巡检改动" wide busy={busy} onClose={close} footer={
      choice ? <>
        <button className="btn" disabled={busy} onClick={() => setChoice(undefined)}>返回预览</button>
        <button className={`btn ${merge ? 'primary' : 'danger'}`} disabled={busy} onClick={() => void confirm()}>
          {busy && <Spinner size={14} />} {merge ? '确认合并' : cleanup ? '确认清理' : '确认丢弃'}
        </button>
      </> : <>
        <button className="btn" onClick={close}>关闭</button>
        {(error || data) && <button className="btn" onClick={() => setRevision(r => r + 1)}>重新核对</button>}
        {data && <button className="btn" disabled={!!data.blocked} onClick={() => setChoice(cleanup ? 'cleanup' : 'discarded')}><Trash2 size={14} /> {cleanup ? '仅清理' : '丢弃'}</button>}
        {data?.status === 'pending_review' && <button className="btn primary" disabled={!!data.blocked || !!data.mergeBlocked} onClick={() => setChoice('merged')}><Check size={14} /> 合并采纳</button>}
      </>
    }>
      {error ? <p className="danger" role="alert">{error}</p> : !data ? <Spinner size={16} /> : <>
        <strong>{data.jobName}</strong>
        <p className="muted small">巡检基线 <code>{short(data.base)}</code> → 审查提交 <code>{short(data.head)}</code>　目标 {data.targetBranch || '未指定'} · <code>{short(data.targetHead)}</code></p>
        {choice && <p role="alert" className={merge ? '' : 'danger'}>{merge
          ? `将提交 ${short(data.head)} 合并到 ${data.targetBranch}，随后清理临时工作区和分支。`
          : cleanup ? '已合并。只删除本次巡检的临时目录和分支，不会再次合并。'
          : '将删除此巡检的临时工作区和分支，未合并的改动将丢失。此操作不可撤销。'}</p>}
        {data.legacy && <p className="muted small">没有保存完成时的提交编号。请仔细核对当前提交，再决定是否处理。</p>}
        {!cleanup && data.base !== data.targetHead && <p className="muted small">原分支已变化。下方是巡检相对原始基线的改动，不是最终合并结果。</p>}
        {data.blocked && <p className="danger small">{data.blocked}。这里只展示已提交内容。</p>}
        {data.status === 'pending_review' && data.mergeBlocked && <p className="danger small">{data.mergeBlocked}，暂不能合并。</p>}
        {data.truncated && <p className="danger small">预览已截断。请在 Git 中核对完整差异后再处理。</p>}
        <pre className="auto-diff-stat mono">{data.stat || '没有已提交的文件改动'}</pre>
        {data.patch && <pre className="auto-diff-stat review-patch mono" tabIndex={0} aria-label="巡检提交差异">{data.patch}</pre>}
      </>}
    </Modal>
  );
}
