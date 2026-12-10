// 「设置 → 定时巡检」：配置周期/Cron 后台自动化任务（可选 Git Worktree 隔离），并在待审查队列中一键采纳或丢弃。
import { Check, Clock, GitBranch, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { AutomationJob, AutomationJobInput, AutomationRunRecord, AutomationSchedule } from '../../../shared/workbench';
import { bridge, cleanError } from '../api';
import { askConfirm, toast, useStore } from '../store';
import {
  wbCreateAutomation,
  wbDecideAutomationRun,
  wbDeleteAutomation,
  wbListAutomationRuns,
  wbListAutomations,
  wbRunAutomationNow,
  wbUpdateAutomation,
} from '../workbenchApi';
import { EmptyState, Modal, Spinner, fmtTime } from './ui';

function fmtSchedule(s: AutomationSchedule): string {
  if (s.kind === 'interval') return `每 ${s.intervalMin ?? 60} 分钟`;
  if (s.kind === 'daily') return `每天 ${s.time || '09:00'}`;
  if (s.kind === 'weekly') {
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `每${days[s.weekday ?? 1] ?? '周一'} ${s.time || '09:00'}`;
  }
  return `Cron: ${s.cron || '0 9 * * *'}`;
}

const RUN_STATUS: Record<AutomationRunRecord['status'], { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'cx-standard' },
  pending_review: { label: '待审查', cls: 'warn' },
  done: { label: '已完成', cls: 'ok' },
  merged: { label: '已采纳', cls: 'ok' },
  discarded: { label: '已丢弃', cls: 'cx-simple' },
  failed: { label: '失败', cls: 'bad' },
};

export function AutomationsPage() {
  const groups = useStore((s) => s.groups);
  const [jobs, setJobs] = useState<AutomationJob[]>([]);
  const [runs, setRuns] = useState<AutomationRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [runningId, setRunningId] = useState<string>();
  const [decidingId, setDecidingId] = useState<string>();
  const [showNew, setShowNew] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [j, r] = await Promise.all([wbListAutomations(), wbListAutomationRuns(30)]);
      setJobs(j);
      setRuns(r);
    } catch (e) {
      if (!quiet) toast(`加载定时巡检失败：${cleanError(e)}`, 'error');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // 巡检开始、跑完、审查过：后台推过来，悄悄刷新
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = bridge?.subscribe((msg) => {
      if (msg.kind !== 'automations') return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(true), 150);
    });
    return () => {
      clearTimeout(timer);
      unsub?.();
    };
  }, [load]);

  const toggle = async (job: AutomationJob) => {
    try {
      await wbUpdateAutomation(job.id, { enabled: !job.enabled });
      await load();
    } catch (e) {
      toast(`更新失败：${cleanError(e)}`, 'error');
    }
  };

  const runNow = async (job: AutomationJob) => {
    setRunningId(job.id);
    try {
      await wbRunAutomationNow(job.id);
      toast(
        job.targetKind === 'ceo'
          ? `「${job.name}」已经交给 CEO，处理完会出现在下面的记录里`
          : `「${job.name}」已经交给项目组，做完会出现在下面的记录里${job.useWorktree ? '（改了文件的进待审查）' : ''}`,
        'success',
      );
      await load(true);
    } catch (e) {
      toast(`没能开始：${cleanError(e)}`, 'error');
    } finally {
      setRunningId(undefined);
    }
  };

  const remove = async (job: AutomationJob) => {
    if (!(await askConfirm({ title: `删除定时巡检「${job.name}」？`, body: '已生成的历史审查记录会保留。', confirmText: '删除', danger: true }))) return;
    try {
      await wbDeleteAutomation(job.id);
      await load();
    } catch (e) {
      toast(`删除失败：${cleanError(e)}`, 'error');
    }
  };

  const decide = async (run: AutomationRunRecord, decision: 'merged' | 'discarded') => {
    setDecidingId(run.id);
    try {
      await wbDecideAutomationRun(run.id, decision);
      toast(decision === 'merged' ? '已合并到原来的分支，临时 worktree 已清理' : run.worktreePath ? '已丢弃，临时 worktree 和分支已清理' : '已丢弃这条记录', 'success');
      await load();
    } catch (e) {
      toast(`处理失败：${cleanError(e)}`, 'error');
    } finally {
      setDecidingId(undefined);
    }
  };

  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-header with-action">
          <div>
            <h1>定时巡检与待审查队列</h1>
            <p className="muted">
              按日/周/Cron 把巡检指令交给项目组或 CEO，等它们做完把结果记下来。开了 Git Worktree 隔离的，项目组在独立分支里做，改了文件就进待审查，由你决定合并还是丢弃。
            </p>
          </div>
          <div className="row">
            <button className="btn" onClick={() => void load()} disabled={loading}>
              {loading ? <Spinner size={14} /> : <RefreshCw size={14} />} 刷新
            </button>
            <button className="btn primary" onClick={() => setShowNew(true)}>
              <Plus size={14} /> 新建巡检任务
            </button>
          </div>
        </header>

        <section className="card">
          <div className="card-title">
            <Clock size={16} />
            <span>巡检计划</span>
            <span className="chip">{jobs.length}</span>
          </div>
          {jobs.length === 0 ? (
            <EmptyState
              icon={<Clock size={22} />}
              title="还没有定时巡检任务"
              actions={
                <button className="btn primary" onClick={() => setShowNew(true)}>
                  <Plus size={14} /> 创建第一个巡检任务
                </button>
              }
            >
              例如：每天早上检查单测与依赖安全、每周五整理博士开题/实验进度周报。
            </EmptyState>
          ) : (
            <div className="auto-list">
              {jobs.map((job) => {
                const grp = groups.find((g) => g.id === job.targetId);
                return (
                  <div key={job.id} className="auto-row">
                    <div className="auto-main">
                      <div className="auto-head">
                        <b>{job.name}</b>
                        <span className="chip">{fmtSchedule(job.schedule)}</span>
                        <span className={`chip${job.targetKind === 'group' && !grp ? ' bad' : ''}`}>
                          {job.targetKind === 'ceo' ? 'CEO' : grp ? `项目组：${grp.name}` : '项目组已删除'}
                        </span>
                        {job.useWorktree && job.targetKind === 'group' && (
                          <span className="chip cx-standard">
                            <GitBranch size={11} /> Worktree 隔离
                          </span>
                        )}
                      </div>
                      <div className="muted small ellipsis">{job.prompt}</div>
                      <div className="muted small">
                        {job.nextRunAt && job.enabled ? `下次执行：${fmtTime(job.nextRunAt)}` : '已暂停'}
                        {job.lastRunAt ? ` · 上次：${fmtTime(job.lastRunAt)}` : ''}
                      </div>
                    </div>
                    <div className="row">
                      <label className="toggle" title={job.enabled ? '暂停' : '启用'}>
                        <input type="checkbox" checked={job.enabled} onChange={() => void toggle(job)} />
                        <span className="toggle-track">
                          <span className="toggle-thumb" />
                        </span>
                      </label>
                      {(() => {
                        const busy = runningId === job.id || runs.some((r) => r.jobId === job.id && r.status === 'running');
                        return (
                          <button className="btn sm" disabled={busy} onClick={() => void runNow(job)}>
                            {busy ? <Spinner size={12} /> : <Play size={12} />} {busy ? '正在跑' : '立即跑一次'}
                          </button>
                        );
                      })()}
                      <button className="icon-btn" title="删除" onClick={() => void remove(job)}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-title">
            <span>待审查与历史记录</span>
            <span className="chip warn">{runs.filter((r) => r.status === 'pending_review').length} 待审</span>
          </div>
          {runs.length === 0 ? (
            <div className="muted small">还没有巡检运行记录。点上面任务里的「立即跑一次」可以试跑。</div>
          ) : (
            <div className="auto-list">
              {runs.map((run) => {
                const st = RUN_STATUS[run.status];
                return (
                  <div key={run.id} className="auto-row">
                    <div className="auto-main">
                      <div className="auto-head">
                        <b>{run.jobName}</b>
                        <span className={`chip ${st.cls}`}>
                          {run.status === 'running' && <Spinner size={10} />} {st.label}
                        </span>
                        {run.branch && <span className="chip mono">{run.branch}</span>}
                        {run.target && <span className="chip">{run.target}</span>}
                        <span className="muted small">{fmtTime(run.startedAt)}</span>
                      </div>
                      {run.status === 'running' ? (
                        <div className="muted small">正在等执行对象做完…可以到对应的项目组或 CEO 那里看进度。</div>
                      ) : (
                        <div className="small auto-summary">{run.summary}</div>
                      )}
                      {run.diffStat && <pre className="auto-diff-stat mono">{run.diffStat}</pre>}
                      {run.error && <div className="danger small">{run.error}</div>}
                    </div>
                    {run.status === 'failed' && run.worktreePath && (
                      <div className="row">
                        <button className="btn sm" disabled={decidingId === run.id} onClick={() => void decide(run, 'discarded')}>
                          {decidingId === run.id ? <Spinner size={12} /> : <Trash2 size={13} />} 清理 worktree
                        </button>
                      </div>
                    )}
                    {run.status === 'pending_review' && (
                      <div className="row">
                        <button className="btn sm primary" disabled={decidingId === run.id} onClick={() => void decide(run, 'merged')}>
                          {decidingId === run.id ? <Spinner size={12} /> : <Check size={13} />} 合并采纳
                        </button>
                        <button className="btn sm" disabled={decidingId === run.id} onClick={() => void decide(run, 'discarded')}>
                          <Trash2 size={13} /> 丢弃
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {showNew && (
          <NewAutomationModal
            onClose={() => setShowNew(false)}
            onCreated={async () => {
              setShowNew(false);
              await load();
            }}
          />
        )}
      </div>
    </div>
  );
}

function NewAutomationModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const groups = useStore((s) => s.groups);
  const [name, setName] = useState('每日巡检与进度汇总');
  const [targetKind, setTargetKind] = useState<'group' | 'ceo'>(groups.length ? 'group' : 'ceo');
  const [targetId, setTargetId] = useState(groups[0]?.id ?? '');
  const [kind, setKind] = useState<AutomationSchedule['kind']>('daily');
  const [intervalMin, setIntervalMin] = useState(120);
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState(1);
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [useWorktree, setUseWorktree] = useState(false);
  const [setupScript, setSetupScript] = useState('');
  const [prompt, setPrompt] = useState('请检查当前项目最新进展、待办缺口与潜在风险，输出一份简明待审查报告。');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!name.trim() || !prompt.trim()) {
      toast('请填写任务名称和执行指令', 'warn');
      return;
    }
    if (targetKind === 'group' && !groups.some((g) => g.id === targetId)) {
      toast('请选择一个项目组（还没有项目组的话先建一个，或者交给 CEO）', 'warn');
      return;
    }
    setSaving(true);
    try {
      const grp = groups.find((g) => g.id === targetId);
      const input: AutomationJobInput = {
        name: name.trim(),
        targetKind,
        targetId: targetKind === 'group' ? targetId || undefined : undefined,
        // 记下建巡检时的文件夹（跑的时候按项目组现在的文件夹来）
        cwd: targetKind === 'group' ? grp?.cwd : undefined,
        prompt: prompt.trim(),
        useWorktree: targetKind === 'group' && useWorktree,
        setupScript: targetKind === 'group' && useWorktree ? setupScript.trim() || undefined : undefined,
        schedule: { kind, intervalMin, time, weekday, cron },
        enabled: true,
      };
      await wbCreateAutomation(input);
      toast('已创建定时巡检任务', 'success');
      await onCreated();
    } catch (e) {
      toast(`创建失败：${cleanError(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="新建定时巡检任务"
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={saving}>
            {saving ? <Spinner size={14} /> : <Check size={14} />} 保存
          </button>
        </>
      }
    >
      <div className="option">
        <span className="option-label">任务名称</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="options">
        <div className="option">
          <span className="option-label">执行对象</span>
          <select className="input select" value={targetKind} onChange={(e) => setTargetKind(e.target.value as 'group' | 'ceo')}>
            <option value="group">指定项目组</option>
            <option value="ceo">公司 CEO</option>
          </select>
        </div>
        {targetKind === 'group' && (
          <div className="option">
            <span className="option-label">项目组</span>
            <select className="input select" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <div className="options">
        <div className="option">
          <span className="option-label">触发频率</span>
          <select className="input select" value={kind} onChange={(e) => setKind(e.target.value as AutomationSchedule['kind'])}>
            <option value="daily">每天固定时间</option>
            <option value="weekly">每周固定时间</option>
            <option value="interval">每隔 N 分钟</option>
            <option value="cron">标准 5 段 Cron</option>
          </select>
        </div>
        {kind === 'interval' && (
          <div className="option">
            <span className="option-label">间隔（分钟）</span>
            <input className="input" type="number" min={5} value={intervalMin} onChange={(e) => setIntervalMin(Number(e.target.value) || 60)} />
          </div>
        )}
        {(kind === 'daily' || kind === 'weekly') && (
          <div className="option">
            <span className="option-label">时间（HH:MM）</span>
            <input className="input" value={time} onChange={(e) => setTime(e.target.value)} placeholder="09:00" />
          </div>
        )}
        {kind === 'weekly' && (
          <div className="option">
            <span className="option-label">星期</span>
            <select className="input select" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        )}
        {kind === 'cron' && (
          <div className="option">
            <span className="option-label">Cron 表达式</span>
            <input className="input mono" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" />
          </div>
        )}
      </div>
      <div className="option">
        <span className="option-label">巡检指令</span>
        <textarea className="input textarea" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </div>
      {targetKind === 'group' ? (
        <label className="toggle">
          <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} />
          <span className="toggle-track">
            <span className="toggle-thumb" />
          </span>
          <span className="small">在独立的 Git Worktree 分支里做（不碰原来的工作区；改了文件就进待审查，由你合并或丢弃。项目文件夹得是有提交的 git 仓库）</span>
        </label>
      ) : (
        <div className="muted small">交给 CEO 的巡检由 CEO 安排项目组去做，各项目组在自己的文件夹里干活，没有 worktree 隔离。</div>
      )}
      {targetKind === 'group' && useWorktree && (
        <div className="option">
          <span className="option-label">可选初始化脚本（在 worktree 里先跑一遍，比如装依赖）</span>
          <input
            className="input mono"
            value={setupScript}
            onChange={(e) => setSetupScript(e.target.value)}
            placeholder="留空就自动找 .agentcollab/setup.ps1（Windows）或 setup.sh"
          />
        </div>
      )}
    </Modal>
  );
}
