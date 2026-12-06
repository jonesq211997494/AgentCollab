// 「设置 → 常规」：外观、运行、员工成长、软件更新、演示 Agent
import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { KNOWHOW_PER_TASK } from '../../../shared/staff';
import type { GrowthSettings } from '../../../shared/types';
import { saveSettings, setTheme, useStore, type Theme } from '../store';
import { Toggle } from './ui';
import { UpdateCard } from './UpdateCard';

function GrowthCard({ g }: { g: GrowthSettings }) {
  const [per, setPer] = useState(String(g.perTask));
  useEffect(() => setPer(String(g.perTask)), [g.perTask]);
  const save = (patch: Partial<GrowthSettings>) => void saveSettings({ growth: { ...g, ...patch } });
  return (
    <section className="card">
      <div className="card-title">员工成长</div>
      <div className="setting">
        <div>
          <div className="setting-name">任务结束后总结经验</div>
          <div className="muted small" title="练到的技能经验值加一，攒够了升级（入门 → 熟练 → 精通 → 专家），学到的门道每次最多记 3 条；只是问答的任务、被停止的任务不总结；关掉后照样记任务数">
            任务做完后，参与的员工各自回顾练到的技能和学到的门道。每人多一次只读的 agent 调用。
          </div>
        </div>
        <Toggle checked={g.learn} onChange={(v) => save({ learn: v })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">干活时带上自己的经验</div>
          <div className="muted small">按这次的要求挑出员工自己记下的相关经验，附在发给他的提示词后面；负责人和规划师安排工作时也会看各人的专长。</div>
        </div>
        <Toggle checked={g.use} onChange={(v) => save({ use: v })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">每次最多带几条经验</div>
          <div className="muted small">
            {KNOWHOW_PER_TASK.min}–{KNOWHOW_PER_TASK.max} 条；@ 成员直接对话时最多 3 条。条数越多，每次调用多花的 token 越多。
          </div>
        </div>
        <input
          className="input num"
          type="number"
          min={KNOWHOW_PER_TASK.min}
          max={KNOWHOW_PER_TASK.max}
          value={per}
          onChange={(e) => setPer(e.target.value)}
          onBlur={() => save({ perTask: Number(per) || KNOWHOW_PER_TASK.default })}
        />
      </div>
    </section>
  );
}

export function SettingsPage() {
  const settings = useStore((s) => s.settings);
  const theme = useStore((s) => s.theme);
  const [maxParallel, setMaxParallel] = useState(String(settings?.maxParallel ?? 3));
  const [timeout, setTimeoutMin] = useState(String(settings?.turnTimeoutMin ?? 30));
  const [worktreeDir, setWorktreeDir] = useState(settings?.worktreeDir ?? '');

  useEffect(() => {
    setMaxParallel(String(settings?.maxParallel ?? 3));
    setTimeoutMin(String(settings?.turnTimeoutMin ?? 30));
    setWorktreeDir(settings?.worktreeDir ?? '');
  }, [settings]);

  if (!settings) return null;
  const themes: { id: Theme; label: string; icon: typeof Sun }[] = [
    { id: 'system', label: '跟随系统', icon: Monitor },
    { id: 'light', label: '浅色', icon: Sun },
    { id: 'dark', label: '深色', icon: Moon },
  ];

  return (
    <div className="page">
      <div className="page-inner narrow">
        <header className="page-header">
          <h1>常规</h1>
          <p className="muted">外观、运行、员工成长、软件更新和演示 Agent。</p>
        </header>

        <section className="card">
          <div className="card-title">外观</div>
          <div className="seg">
            {themes.map((t) => (
              <button key={t.id} className={`seg-btn ${theme === t.id ? 'active' : ''}`} onClick={() => setTheme(t.id)}>
                <t.icon size={14} />
                {t.label}
              </button>
            ))}
          </div>
        </section>

        <section className="card">
          <div className="card-title">运行</div>
          <div className="setting">
            <div>
              <div className="setting-name">最大并行数</div>
              <div className="muted small">同时运行的 agent 数量上限（项目组里同时安排几个人、并行竞赛、委员会、多视角评审、员工总结经验时会并行调用）</div>
            </div>
            <input
              className="input num"
              type="number"
              min={1}
              max={8}
              value={maxParallel}
              onChange={(e) => setMaxParallel(e.target.value)}
              onBlur={() => void saveSettings({ maxParallel: Number(maxParallel) })}
            />
          </div>
          <div className="setting">
            <div>
              <div className="setting-name">单次调用超时（分钟）</div>
              <div className="muted small">一个 agent 的一次调用超过这个时间会被终止</div>
            </div>
            <input
              className="input num"
              type="number"
              min={1}
              max={600}
              value={timeout}
              onChange={(e) => setTimeoutMin(e.target.value)}
              onBlur={() => void saveSettings({ turnTimeoutMin: Number(timeout) })}
            />
          </div>
          <div className="setting column">
            <div>
              <div className="setting-name">worktree 存放目录</div>
              <div className="muted small">主控分派、并行竞赛模式会为每个 agent 创建独立的 git worktree；留空使用应用数据目录</div>
            </div>
            <input
              className="input mono"
              placeholder="留空使用默认位置"
              value={worktreeDir}
              onChange={(e) => setWorktreeDir(e.target.value)}
              onBlur={() => void saveSettings({ worktreeDir })}
            />
          </div>
        </section>

        <GrowthCard g={settings.growth} />

        <UpdateCard />

        <section className="card">
          <div className="card-title">演示</div>
          <div className="setting">
            <div>
              <div className="setting-name">显示「演示 Agent」</div>
              <div className="muted small">内置的模拟 agent，不调用任何模型，用来离线体验项目组、员工成长和各协作模式的完整流程</div>
            </div>
            <Toggle checked={settings.showMockAgent} onChange={(v) => void saveSettings({ showMockAgent: v })} />
          </div>
        </section>
      </div>
    </div>
  );
}
