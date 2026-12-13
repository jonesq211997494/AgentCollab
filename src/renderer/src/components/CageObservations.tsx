import * as React from 'react';
import { observedQuota, readDiagnostics } from '../../../core/cage/diagnostics';
import type { CageNodeStatus } from '../../../shared/workbench';

const labels = {
  unknown: '未知',
  'logged-in': '已登录', 'logged-out': '未登录',
  idle: '空闲', busy: '忙碌',
  matched: '匹配', mismatch: '不匹配', none: '无',
  vps: 'VPS', vmware: 'VMware', mounted: '已挂载', unmounted: '未挂载',
  ready: '就绪', disabled: '已停用', unavailable: '不可用',
  ro: '只读', rw: '读写',
};

const percent = (value?: number | null) => value == null ? '未知' : `${value}%`;

export function CageObservations({ cage }: { cage: CageNodeStatus }) {
  const [tick, refresh] = React.useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  const legacy = cage.sourceVersion === 'legacy';
  const unsupported = cage.sourceVersion === 'unsupported';
  const data = legacy || unsupported ? undefined : readDiagnostics(cage.readOnly, now);
  const version = legacy ? '旧版' : unsupported ? '不支持' : data || cage.sourceVersion === 'v1' ? 'v1' : '未知';
  const quota = observedQuota(cage.quota, now);
  const checked = cage.authCheckedAt;
  const hintUntil = legacy && typeof cage.loggedIn === 'boolean' && typeof checked === 'number' &&
    Number.isSafeInteger(checked) && checked > 0 && checked <= now ? checked + 15_000 : 0;

  // 仅在下一项到期时重算；各组使用自己的时间戳，不依赖后续推送。
  const next = Math.min(...[
    data?.account.expiresAt, data?.seat.expiresAt, data?.authorization.expiresAt,
    data?.mount.expiresAt, data?.compute.expiresAt, hintUntil,
    quota?.fetchedAt ? quota.fetchedAt + 60_000 : 0,
  ].filter((t): t is number => typeof t === 'number' && t > now));
  React.useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => refresh(), Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [next, tick]);

  const projects = data?.authorization.projectCount;
  const running = data?.compute.runningCount;
  return (
    <div className="small muted">
      {cage.acpEndpoint === 'changed' && <div role="alert">Cage 版本路径已变化。请在 Agent 管理中编辑该成员，核对新路径后保存；不会自动切换。</div>}
      {(cage.acpEndpoint === 'missing' || cage.acpEndpoint === 'invalid') && <div role="alert">当前 Cage 启动描述符缺失或无效，请在 Cage 核对版本。</div>}
      <div>诊断版本：{version}</div>
      <div>账号：{labels[data?.account.state ?? 'unknown']}
        {hintUntil > now && `（旧版登录提示：${cage.loggedIn ? '已登录' : '未登录'}）`}
      </div>
      <div>席位：{labels[data?.seat.state ?? 'unknown']}</div>
      <div>授权汇总：{labels[data?.authorization.state ?? 'unknown']}
        {projects != null && `（${projects} 个项目）`}
      </div>
      <div>挂载环境：{labels[data?.mount.mode ?? 'unknown']} · 状态：{labels[data?.mount.state ?? 'unknown']}</div>
      <div>算力：{labels[data?.compute.state ?? 'unknown']}
        {running != null && `（运行中 ${running}）`}
      </div>
      <div>授权汇总仅对比两端登记表，不代表本项目已获授权。算力桥就绪不保证 GPU 或执行权限。</div>
      {cage.enrolled && <div>本地登记模式（静态）：{labels[cage.mode] ?? '未知'}</div>}
      {cage.quota?.supported === true && (
        <div>配额：{quota ? `5 小时 ${percent(quota.fiveHourPercent)} · 7 天 ${percent(quota.sevenDayPercent)}` : '未知'}</div>
      )}
    </div>
  );
}
