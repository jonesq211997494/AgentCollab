import { useState } from 'react';
import { ClipboardList, Pin } from 'lucide-react';
import { progress, type BoardCommand, type BoardItem } from '../../../shared/ceoBoard';
import { call, cleanError } from '../api';
import { openGroup, toast } from '../store';
import './board.css';

export function BoardPanel({ items, running }: { items: BoardItem[]; running: boolean }) {
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [archive, setArchive] = useState(false);
  const [search, setSearch] = useState('');
  const active = items.filter(item => !item.archived);
  const visible = items.filter(item => !!item.archived === archive && item.title.includes(search.trim()))
    .reverse().sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned));
  const send = async (command: BoardCommand) => {
    if (busy) return;
    setBusy(true);
    try {
      await call('updateCeoBoard', command);
      if (command.op === 'add' || command.op === 'edit') {
        setEditing(undefined);
        setText('');
        setSearch('');
      }
    } catch (error) {
      toast(cleanError(error), 'error');
    } finally {
      setBusy(false);
    }
  };
  return <details open className="side-section ceo-board">
    <summary><ClipboardList size={16} />事项清单 <span className="muted small" aria-live="polite">
      {active.filter(item => progress(item).active).length} 进行中 · {active.filter(item => item.accepted).length}/{active.length} 完成
    </span></summary>
    {!archive && <>
      <textarea aria-label="事项内容" disabled={busy} rows={3} maxLength={editing ? 1000 : 12000} value={text}
        onChange={event => setText(event.target.value)} placeholder="写下要做的事，每行一条…" />
      <div className="board-actions">
        {editing ? <>
          <button disabled={busy} onClick={() => { setEditing(undefined); setText(''); }}>取消</button>
          <button className="board-main" disabled={busy || !text.trim()} onClick={() => send({ op: 'edit', id: editing, text })}>保存修改</button>
        </> : <>
          <button disabled={busy || !text.trim()} onClick={() => send({ op: 'add', mode: 'draft', text })}>存待办</button>
          <button disabled={busy || running || !text.trim()} onClick={() => send({ op: 'add', mode: 'plan', text })}>先规划</button>
          <button className="board-main" disabled={busy || running || !text.trim()} onClick={() => send({ op: 'add', mode: 'run', text })}>交给 CEO</button>
        </>}
      </div>
      {running && <div className="muted small">CEO 正忙，可先保存待办。</div>}
    </>}
    <div className="board-actions">
      <input aria-label="搜索事项" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索事项" />
      <button disabled={!!editing || busy} onClick={() => { setArchive(!archive); setSearch(''); }}>{archive ? '返回清单' : `归档 ${items.length - active.length}`}</button>
    </div>
    <div className="board-list">
      {!visible.length && <div className="muted small">{search ? '没有匹配项' : archive ? '暂无归档' : '提交后，可在这里跟踪分工和进度。'}</div>}
      {visible.map(item => {
        const { status, done, active: working } = progress(item);
        const total = item.tasks.length;
        const id = item.id;
        const current = item.tasks.find(task => task.state === '待回复') ?? item.tasks.find(task => task.state === '执行中');
        return <details key={id} className="board-card">
          <summary>
            <div className="board-line"><strong>{item.pinned && <Pin size={12} />}{item.title}</strong>
              <span aria-live="polite" className={status === '需处理' || status === '待回复' ? 'board-warn' : ''}>{status}</span></div>
            {!!total && <div className="board-line muted small"><progress aria-label="已完成子任务" value={done} max={total} />{done}/{total} · {Math.round(done * 100 / total)}%</div>}
            {current && <div className="muted small">{current.group} · {current.title}</div>}
          </summary>
          <div className="small muted">更新于 {new Date(item.updated).toLocaleString()}</div>
          {item.note && <div className="board-note">{item.note}</div>}
          {item.tasks.map(task => <div key={task.msgId} className="board-task">
            <button onClick={() => openGroup(task.groupId)}>{task.group} ↗</button> · {task.state} · {task.title}
            {task.result && <details><summary>查看反馈</summary><div className="board-note">{task.result}</div></details>}
          </div>)}
          <div className="board-actions">
            {!archive && <button disabled={busy} onClick={() => send({ op: 'pin', id })}>{item.pinned ? '取消置顶' : '置顶'}</button>}
            {!archive && !working && !total && <>
              <button disabled={busy || !!text || !!editing} onClick={() => { setEditing(id); setText(item.title); }}>编辑</button>
              <button disabled={busy || running || !!editing} onClick={() => send({ op: 'plan', id })}>规划</button>
              <button disabled={busy || running || !!editing} className="board-main" onClick={() => send({ op: 'run', id })}>执行</button>
            </>}
            {status === '待验收' && !archive && <button disabled={busy} className="board-main" onClick={() => send({ op: 'accept', id })}>确认完成</button>}
            {!working && <button disabled={busy || !!editing} onClick={() => send({ op: archive ? 'restore' : 'archive', id })}>{archive ? '恢复' : '归档'}</button>}
          </div>
        </details>;
      })}
    </div>
  </details>;
}
