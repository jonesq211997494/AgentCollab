// 「设置 → 常规 → 软件更新」：当前版本、更新地址、检查 / 下载 / 重启并安装（主进程见 src/main/updater.ts）
import { useEffect, useState } from 'react';
import type { UpdateState } from '../../../shared/types';
import { bridge, cleanError } from '../api';
import { toast, useStore } from '../store';
import { Spinner, Toggle, fmtTime } from './ui';

function phaseText(u: UpdateState): string {
  switch (u.phase) {
    case 'checking':
      return '正在检查…';
    case 'latest':
      return '已经是最新版本';
    case 'available':
      return `有新版本 ${u.available?.version ?? ''}`;
    case 'downloading':
      return `正在下载 ${u.available?.version ?? ''}`;
    case 'downloaded':
      return `${u.available?.version ?? '新版本'} 已下载好，重启后安装`;
    case 'error':
      return u.error ?? '出错了';
    default:
      return u.url ? '还没检查过' : '';
  }
}

export function UpdateCard() {
  const u = useStore((s) => s.update);
  const api = bridge?.update;
  const [url, setUrl] = useState(u?.urlSource === 'settings' ? u.url : '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setUrl(u?.urlSource === 'settings' ? u.url : ''), [u?.url, u?.urlSource]);
  if (!u || !api) return null;

  const apply = (s: UpdateState) => useStore.setState({ update: s });
  const run = async (fn: () => Promise<UpdateState | void>) => {
    setBusy(true);
    try {
      const s = await fn();
      if (s) apply(s);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const saveUrl = () => {
    const now = u.urlSource === 'settings' ? u.url : '';
    if (url.trim() === now) return;
    void run(() => api.configure({ url }));
  };

  const working = busy || u.phase === 'checking' || u.phase === 'downloading';
  const pct = Math.round((u.progress ?? 0) * 100);
  const status = phaseText(u);
  return (
    <section className="card update-card">
      <div className="card-title">软件更新</div>
      <div className="setting">
        <div>
          <div className="setting-name">当前版本 {u.version}</div>
          <div className={`muted small ${u.phase === 'error' ? 'update-error' : ''}`}>
            {!u.supported
              ? u.reason
              : !u.url
                ? '还没有更新地址：发布者提供了地址后填在下面，就能在这里检查和安装新版本。'
                : status}
            {u.checkedAt && u.phase !== 'checking' ? `（${fmtTime(u.checkedAt)} 检查）` : ''}
          </div>
        </div>
        <div className="update-actions">
          {u.phase === 'downloading' ? (
            <span className="progress" title={`${pct}%`}>
              <span className="progress-track">
                <span className="progress-fill" style={{ width: `${pct}%` }} />
              </span>
              <span className="progress-num">{pct}%</span>
            </span>
          ) : null}
          {u.phase === 'available' ? (
            <button className="btn primary sm" disabled={working} onClick={() => void run(() => api.download())}>
              下载 {u.available?.version}
            </button>
          ) : u.phase === 'downloaded' ? (
            <button className="btn primary sm" disabled={busy} onClick={() => void run(() => api.install())}>
              重启并安装
            </button>
          ) : (
            <button className="btn sm" disabled={working || !u.supported || !u.url} onClick={() => void run(() => api.check())}>
              {u.phase === 'checking' ? <Spinner size={12} /> : null}
              检查更新
            </button>
          )}
        </div>
      </div>
      {u.available?.notes && (u.phase === 'available' || u.phase === 'downloading' || u.phase === 'downloaded') ? (
        <div className="update-notes">
          <div className="muted small">更新说明</div>
          <pre>{u.available.notes}</pre>
        </div>
      ) : null}
      <div className="setting column">
        <div>
          <div className="setting-name">更新地址</div>
          <div className="muted small">
            放更新文件（latest.yml、latest-linux.yml 和安装包）的网址。
            {u.buildUrl ? '留空就用这个版本自带的地址。' : '这个版本没有自带地址，留空就不检查。'}
          </div>
        </div>
        <input
          className="input mono"
          placeholder={u.buildUrl || 'https://…/agentcollab/'}
          value={url}
          disabled={busy}
          onChange={(e) => setUrl(e.target.value)}
          onBlur={saveUrl}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">自动检查</div>
          <div className="muted small">启动后和每隔 6 小时检查一次；有新版本只提醒，你点了才下载。</div>
        </div>
        <Toggle checked={u.autoCheck} onChange={(v) => void run(() => api.configure({ autoCheck: v }))} />
      </div>
    </section>
  );
}
