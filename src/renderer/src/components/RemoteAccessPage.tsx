// 「设置 → 远程与微信」：企业微信智能机器人双向群聊桥接，以及按需开启的局域网 / Tailscale 远程控制面。
import { Copy, KeyRound, Power, Radio, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { RemoteServerStatus } from '../../../shared/workbench';
import { cleanError } from '../api';
import { toast } from '../store';
import { wbGetRemoteStatus, wbRotateRemoteToken, wbStartRemote, wbStopRemote } from '../workbenchApi';
import { WeComBridgePanel } from './WeComBridgePanel';
import { Spinner } from './ui';

export function RemoteAccessPage() {
  const [status, setStatus] = useState<RemoteServerStatus>();
  const [port, setPort] = useState(17890);
  const [allowLan, setAllowLan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);

  const load = useCallback(async () => {
    try {
      const s = await wbGetRemoteStatus();
      setStatus(s);
      setPort(s.port || 17890);
      setAllowLan(s.host === '0.0.0.0');
    } catch (e) {
      toast(`读取远程服务状态失败：${cleanError(e)}`, 'error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleServer = async () => {
    setBusy(true);
    try {
      const next = status?.running
        ? await wbStopRemote()
        : await wbStartRemote({ port, allowLan, host: allowLan ? '0.0.0.0' : '127.0.0.1', enabled: true });
      setStatus(next);
      toast(next.running ? '远程控制面已启动' : '远程控制面已停止', 'success');
    } catch (e) {
      toast(`切换失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const rotate = async () => {
    setBusy(true);
    try {
      const next = await wbRotateRemoteToken();
      setStatus(next);
      toast('已重置访问令牌，旧链接将立即失效', 'info');
    } catch (e) {
      toast(`重置失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制${label}`, 'success');
    } catch {
      toast('复制失败，请手动选中复制', 'warn');
    }
  };

  return (
    <div className="page">
      <div className="page-inner narrow">
        <header className="page-header with-action">
          <div>
            <h1>远程访问与企业微信联动</h1>
            <p className="muted">通过企业微信智能机器人长连接双向联动项目组（微信可直接收发），也可按需开启局域网 / Tailscale 手机端控制面。</p>
          </div>
          <button
            className="btn"
            onClick={() => {
              void load();
              setRefreshSeq((n) => n + 1);
            }}
            disabled={busy}
          >
            <RefreshCw size={14} /> 刷新
          </button>
        </header>

        <WeComBridgePanel refreshSignal={refreshSeq} />

        <div className="section-head">
          <h2>局域网 / Tailscale 远程控制面</h2>
          <span className="muted small">默认关闭，按需开启后可在手机或平板浏览器实时监控与审批</span>
        </div>

        <section className="card">
          <div className="card-title">
            <Radio size={16} />
            <span>远程服务状态</span>
            <span className={`chip ${status?.running ? 'ok' : 'cx-simple'}`}>{status?.running ? '运行中' : '已关闭'}</span>
            {status?.running && <span className="muted small push-right">在线客户端：{status.clientCount}</span>}
          </div>

          <div className="setting">
            <div>
              <div className="setting-name">允许局域网 / Tailscale 访问</div>
              <div className="muted small">关闭时仅监听 127.0.0.1；开启后监听 0.0.0.0，配合手机同一局域网或 Tailscale IP 使用。</div>
            </div>
            <label className="toggle">
              <input type="checkbox" checked={allowLan} disabled={status?.running} onChange={(e) => setAllowLan(e.target.checked)} />
              <span className="toggle-track">
                <span className="toggle-thumb" />
              </span>
            </label>
          </div>

          <div className="setting">
            <div>
              <div className="setting-name">监听端口</div>
              <div className="muted small">修改端口前请先停止服务。</div>
            </div>
            <input
              className="input num"
              type="number"
              min={1024}
              max={65535}
              disabled={status?.running}
              value={port}
              onChange={(e) => setPort(Number(e.target.value) || 17890)}
            />
          </div>

          <div className="row">
            <button className={`btn ${status?.running ? 'danger-outline' : 'primary'}`} onClick={() => void toggleServer()} disabled={busy}>
              {busy ? <Spinner size={14} /> : <Power size={14} />}
              {status?.running ? '停止远程服务' : '启动远程控制面'}
            </button>
            {status?.running && (
              <button className="btn" onClick={() => void rotate()} disabled={busy}>
                <KeyRound size={14} /> 重置令牌
              </button>
            )}
          </div>
        </section>

        {status?.running && (
          <section className="card">
            <div className="card-title">
              <Smartphone size={16} />
              <span>配对连接地址</span>
            </div>
            <div className="banner info small">
              <ShieldCheck size={15} />
              <span>
                手机浏览器打开配对链接就能用：看项目组、发消息、回答询问。链接里带着访问令牌（重置前一直有效）：拿到它的人能做你在电脑上能做的所有事，包括让 agent
                改文件、运行命令，别发给别人；担心泄露就点「重置令牌」，旧链接马上失效。连接是 http、不加密，只在可信的局域网或 Tailscale 里用。手机上没有用量监控，也打不开电脑上的文件夹。
              </span>
            </div>
            <div className="option">
              <span className="option-label">一键配对链接（手机浏览器打开）</span>
              <div className="row">
                <input className="input grow mono" readOnly value={status.pairingUrl} />
                <button className="btn" onClick={() => void copy(status.pairingUrl, '配对链接')}>
                  <Copy size={14} /> 复制
                </button>
              </div>
            </div>
            {status.urls.length > 0 && (
              <div className="option">
                <span className="option-label">可用网卡地址</span>
                <div className="remote-url-list">
                  {status.urls.map((u) => {
                    const full = `${u}/?token=${status.token}`;
                    return (
                      <div key={u} className="row">
                        <code className="grow ellipsis">{full}</code>
                        <button className="btn xs" onClick={() => void copy(full, '地址')}>
                          <Copy size={12} /> 复制
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
