// 项目组工作台扩展面板（V1/V2/V3 融合）：
// - DiffCheckpointPanel（V1）：Git 仓库 & 非 Git 论文目录通用的 Diff 审查、行内批注、按回合打快照/回滚、一键 Commit/PR
// - ArtifactsPreviewPanel（V2）：Mermaid / HTML / SVG / LaTeX / Markdown 表格产物渲染 + 本地网页预览 + 保存到项目
// - DocSearchPanel（V3）：纯本地科研文献/文档（.md/.tex/.bib/.docx/.pdf）检索与一键引用
// - ExportReportModal（V1）：战报导出（Markdown / HTML）与「从摘要新开会话」
// - PolicyRulesModal（V2）：项目形态、预算硬熔断、细粒度护栏白名单与目录规则（.agentcollab/rules/*.md）管理
// - GroupTerminalDrawer（V2）：底部可折叠终端抽屉（复用现有 CLI 终端 PTY + 外部编辑器/终端快捷打开）
import {
  BookOpen,
  Camera,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Layers,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  Sparkles,
  SquareTerminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_GUARDRAIL_POLICY,
  type CheckpointRecord,
  type DiffFileEntry,
  type DocSearchResult,
  type ExtractedArtifact,
  type GuardrailMode,
  type GuardrailPolicy,
  type PreviewUrlHint,
  type SummaryHandoffResult,
  type WorkbenchGroupMeta,
  type WorkspaceDiffResult,
  type WorkspaceRule,
} from '../../../shared/workbench';
import type { GroupConfig } from '../../../shared/types';
import { bridge, cleanError } from '../api';
import { askConfirm, openSettings, toast, useStore } from '../store';
import { navigateCli, openCliWindow, useCli } from '../cli';
import {
  wbBuildSummaryHandoff,
  wbCommitChanges,
  wbCreateCheckpoint,
  wbCreatePr,
  wbDeleteRule,
  wbExportReport,
  wbGetArtifacts,
  wbGetDiff,
  wbGetGroupMeta,
  wbListCheckpoints,
  wbListRules,
  wbOpenExternalApp,
  wbRevertCheckpoint,
  wbSaveArtifact,
  wbSaveGroupMeta,
  wbSaveRule,
  wbSearchDocs,
} from '../workbenchApi';
import { CliTerminalView } from './CliTerminal';
import { Markdown } from './Markdown';
import { Modal, Spinner, fmtTime } from './ui';

// ==================== V1：通用 Diff 审查 + Checkpoint 回滚 ====================

export function DiffCheckpointPanel({
  groupId,
  cwd,
  onInsertPrompt,
}: {
  groupId: string;
  cwd: string;
  onInsertPrompt: (text: string) => void;
}) {
  const [diff, setDiff] = useState<WorkspaceDiffResult>();
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [selectedBase, setSelectedBase] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [activeFile, setActiveFile] = useState<string>('');
  const [commentTarget, setCommentTarget] = useState<{ path: string; line: number; text: string } | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [commitMsg, setCommitMsg] = useState('');
  const [showDeliver, setShowDeliver] = useState(false);

  const load = useCallback(
    async (baseId?: string) => {
      setLoading(true);
      try {
        const [cps, d] = await Promise.all([wbListCheckpoints(groupId), wbGetDiff(groupId, baseId || undefined)]);
        setCheckpoints(cps);
        setDiff(d);
        if (d.files.length && (!activeFile || !d.files.some((f) => f.path === activeFile))) {
          setActiveFile(d.files[0].path);
        }
      } catch (e) {
        toast(`读取改动失败：${cleanError(e)}`, 'error');
      } finally {
        setLoading(false);
      }
    },
    [groupId, activeFile],
  );

  useEffect(() => {
    void load(selectedBase);
  }, [groupId, selectedBase]);

  const snap = async () => {
    setActing(true);
    try {
      const label = `手动快照 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
      await wbCreateCheckpoint(groupId, label);
      toast('已创建工作区快照', 'success');
      await load(selectedBase);
    } catch (e) {
      toast(`打快照失败：${cleanError(e)}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const revert = async (cp: CheckpointRecord) => {
    const ok = await askConfirm({
      title: `回滚工作区到「${cp.label}」？`,
      body: `将恢复 ${cwd} 下的文件到此快照状态。系统会先自动保存一份回滚前备份快照，误操作可再次恢复。`,
      confirmText: '确认回滚',
      danger: true,
    });
    if (!ok) return;
    setActing(true);
    try {
      await wbRevertCheckpoint(groupId, cp.id);
      toast(`已回滚到「${cp.label}」（已自动保存回滚前备份）`, 'success');
      setSelectedBase('');
      await load('');
    } catch (e) {
      toast(`回滚失败：${cleanError(e)}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const submitComment = () => {
    if (!commentTarget || !commentBody.trim()) return;
    const snippet = commentTarget.text.trim().slice(0, 120);
    onInsertPrompt(
      `请针对文件 \`${commentTarget.path}\` 第 ${commentTarget.line} 行（\`${snippet}\`）做如下修改：\n${commentBody.trim()}`,
    );
    setCommentTarget(null);
    setCommentBody('');
    toast('已将行内批注插入输入框，可 @ 指定成员处理', 'info');
  };

  const doCommit = async () => {
    if (!commitMsg.trim()) {
      toast('请填写提交说明', 'warn');
      return;
    }
    setActing(true);
    try {
      const r = await wbCommitChanges(groupId, commitMsg.trim());
      toast(r.message, r.ok ? 'success' : 'warn');
      if (r.ok) {
        setCommitMsg('');
        await load(selectedBase);
      }
    } catch (e) {
      toast(`提交失败：${cleanError(e)}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const doPr = async () => {
    setActing(true);
    try {
      const r = await wbCreatePr(groupId, { title: commitMsg.trim() || 'AgentCollab 更新', draft: false });
      toast(r.message, r.ok ? 'success' : 'warn', r.url ? { detail: r.url } : undefined);
    } catch (e) {
      toast(`创建 PR 失败：${cleanError(e)}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const currentFile: DiffFileEntry | undefined = diff?.files.find((f) => f.path === activeFile) ?? diff?.files[0];

  return (
    <div className="wb-panel">
      <div className="wb-toolbar">
        <span className={`chip ${diff?.mode === 'shadow' ? 'cx-complex' : 'cx-standard'}`}>
          {diff?.mode === 'shadow' ? '影子树快照（非 Git）' : 'Git 仓库'}
        </span>
        <div className="row push-right">
          <button className="btn xs" onClick={() => void snap()} disabled={acting} title="为当前文件状态打一个可回滚快照">
            {acting ? <Spinner size={12} /> : <Camera size={12} />} 打快照
          </button>
          <button className="icon-btn" onClick={() => void load(selectedBase)} disabled={loading} title="刷新改动">
            {loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
          </button>
        </div>
      </div>

      {/* 检查点列表 */}
      <div className="wb-subblock">
        <div className="side-title side-title-row">
          <span>回合快照（{checkpoints.length}）</span>
          {selectedBase && (
            <button className="link small" onClick={() => setSelectedBase('')}>
              看最新改动
            </button>
          )}
        </div>
        {checkpoints.length === 0 ? (
          <div className="muted small">还没有快照。点「打快照」或在发任务前会自动保存回滚点。</div>
        ) : (
          <div className="wb-cp-list">
            {checkpoints.slice(0, 6).map((cp) => (
              <div key={cp.id} className={`wb-cp-row ${selectedBase === cp.id ? 'active' : ''}`}>
                <button className="wb-cp-main" onClick={() => setSelectedBase(selectedBase === cp.id ? '' : cp.id)} title="点此对比该快照以来的改动">
                  <span className="wb-cp-label ellipsis">{cp.label}</span>
                  <span className="muted small">{fmtTime(cp.createdAt)}</span>
                </button>
                <button className="btn xs" disabled={acting} onClick={() => void revert(cp)} title="恢复工作区到此快照">
                  <RotateCcw size={11} /> 回滚
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Diff 文件列表与内容 */}
      <div className="wb-subblock">
        <div className="side-title side-title-row">
          <span>变更文件（{diff?.files.length ?? 0}）</span>
          {diff && (diff.totalAdditions > 0 || diff.totalDeletions > 0) && (
            <span className="mono small">
              <span className="diff-stat-add">+{diff.totalAdditions}</span>{' '}
              <span className="diff-stat-del">-{diff.totalDeletions}</span>
            </span>
          )}
        </div>
        {loading && !diff ? (
          <div className="muted small row">
            <Spinner size={13} /> 正在计算改动…
          </div>
        ) : !diff || diff.files.length === 0 ? (
          <div className="muted small">工作区相比基准「{diff?.baseLabel ?? '最新快照'}」暂无改动。</div>
        ) : (
          <>
            <div className="wb-file-tabs">
              {diff.files.map((f) => (
                <button
                  key={f.path}
                  className={`wb-file-pill ${currentFile?.path === f.path ? 'active' : ''}`}
                  onClick={() => setActiveFile(f.path)}
                  title={f.path}
                >
                  <span className="ellipsis">{f.path.split('/').pop()}</span>
                  <span className="diff-stat-add">+{f.additions}</span>
                  {f.deletions > 0 && <span className="diff-stat-del">-{f.deletions}</span>}
                </button>
              ))}
            </div>
            {currentFile && (
              <div className="wb-diff-box">
                <div className="wb-diff-head mono">
                  <span className="ellipsis" title={currentFile.path}>
                    {currentFile.path}
                  </span>
                  {currentFile.isDoc && <span className="chip">文档修订</span>}
                </div>
                {currentFile.binary ? (
                  <div className="muted small" style={{ padding: 10 }}>
                    二进制文件，暂不展开文本 Diff。
                  </div>
                ) : (
                  <div className="wb-diff-lines mono">
                    {currentFile.hunks.map((h, hi) => (
                      <div key={hi}>
                        <div className="wb-diff-hunk">{h.header}</div>
                        {h.lines.slice(0, 120).map((ln, li) => {
                          const lineNo = ln.newLine ?? ln.oldLine ?? 0;
                          return (
                            <div
                              key={li}
                              className={`wb-diff-line ${ln.type}`}
                              onClick={() =>
                                lineNo > 0 &&
                                setCommentTarget({ path: currentFile.path, line: lineNo, text: ln.text })
                              }
                              title="点击此行添加行内批注并发回输入框"
                            >
                              <span className="wb-diff-ln">{ln.oldLine ?? ''}</span>
                              <span className="wb-diff-ln">{ln.newLine ?? ''}</span>
                              <span className="wb-diff-sig">{ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}</span>
                              <span className="wb-diff-txt">{ln.text}</span>
                              <MessageSquarePlus size={11} className="wb-diff-cmt-icon" />
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {commentTarget && (
          <div className="wb-inline-cmt">
            <div className="small">
              批注 <code className="mono">{commentTarget.path}:{commentTarget.line}</code>
            </div>
            <textarea
              className="input textarea"
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              placeholder="写下你的修改意见，确认后插入底部输入框…"
            />
            <div className="row end">
              <button className="btn xs" onClick={() => setCommentTarget(null)}>
                取消
              </button>
              <button className="btn xs primary" onClick={submitComment} disabled={!commentBody.trim()}>
                插入批注
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Git 一键交付区 */}
      {diff?.mode === 'git' && (
        <div className="wb-subblock">
          <button className="link small" onClick={() => setShowDeliver(!showDeliver)}>
            <GitCommitHorizontal size={13} /> {showDeliver ? '收起 Git 提交 / PR' : 'Git 提交与一键提 PR'}
          </button>
          {showDeliver && (
            <div className="wb-deliver-box">
              <input
                className="input"
                placeholder="提交说明（如 feat: 完善章节与单测）"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
              />
              <div className="row">
                <button className="btn sm primary" disabled={acting || !commitMsg.trim()} onClick={() => void doCommit()}>
                  <GitCommitHorizontal size={13} /> 提交改动
                </button>
                <button className="btn sm" disabled={acting} onClick={() => void doPr()}>
                  <GitPullRequest size={13} /> 创建 PR
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ==================== V2：产物预览（Artifacts & 本地网页预览） ====================

const KIND_LABELS: Record<ExtractedArtifact['kind'], string> = {
  mermaid: 'Mermaid 图表',
  html: 'HTML 原型',
  svg: 'SVG 矢量图',
  latex: 'LaTeX 公式',
  table: '对比表格',
  code: '代码片段',
  markdown: 'Markdown',
};

function buildPreviewDoc(art: ExtractedArtifact): string {
  if (art.kind === 'html') return art.content;
  if (art.kind === 'svg') {
    return `<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#fff">${art.content}</body></html>`;
  }
  return '';
}

export function ArtifactsPreviewPanel({ groupId, refreshKey }: { groupId: string; refreshKey: number }) {
  const [artifacts, setArtifacts] = useState<ExtractedArtifact[]>([]);
  const [urls, setUrls] = useState<PreviewUrlHint[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string>('');
  const [showRaw, setShowRaw] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [customUrl, setCustomUrl] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await wbGetArtifacts(groupId);
      setArtifacts(res.artifacts);
      setUrls(res.previewUrls);
      if (res.artifacts.length && (!selectedId || !res.artifacts.some((a) => a.id === selectedId))) {
        setSelectedId(res.artifacts[res.artifacts.length - 1].id);
      }
    } catch (e) {
      toast(`提取产物失败：${cleanError(e)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [groupId, selectedId]);

  useEffect(() => {
    void load();
  }, [groupId, refreshKey]);

  const current = useMemo(() => artifacts.find((a) => a.id === selectedId) ?? artifacts[artifacts.length - 1], [artifacts, selectedId]);

  const copyArt = async (art: ExtractedArtifact) => {
    try {
      await navigator.clipboard.writeText(art.content);
      toast('已复制产物源码', 'success');
    } catch {
      toast('复制失败', 'warn');
    }
  };

  const saveArt = async (art: ExtractedArtifact) => {
    try {
      const r = await wbSaveArtifact(groupId, art);
      toast('已保存到项目目录', 'success', { detail: r.path });
    } catch (e) {
      toast(`保存失败：${cleanError(e)}`, 'error');
    }
  };

  return (
    <div className="wb-panel">
      <div className="wb-toolbar">
        <span className="muted small">共 {artifacts.length} 项可视化产物</span>
        <button className="icon-btn push-right" onClick={() => void load()} disabled={loading} title="重新提取">
          {loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
        </button>
      </div>

      {/* 本地开发服务预览 */}
      <div className="wb-subblock">
        <div className="side-title">
          <Globe size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
          本地网页预览
        </div>
        {urls.length > 0 && (
          <div className="wb-file-tabs">
            {urls.map((u) => (
              <button key={u.url} className={`wb-file-pill ${previewUrl === u.url ? 'active' : ''}`} onClick={() => setPreviewUrl(u.url)}>
                {u.url}
              </button>
            ))}
          </div>
        )}
        <div className="row">
          <input
            className="input grow mono"
            style={{ height: 28, fontSize: 12 }}
            placeholder="http://localhost:5173"
            value={customUrl}
            onChange={(e) => setCustomUrl(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(customUrl.trim()) && setPreviewUrl(customUrl.trim())}
          />
          <button
            className="btn xs"
            onClick={() => {
              const u = customUrl.trim();
              if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(u)) {
                toast('仅支持预览本机 localhost / 127.0.0.1 地址', 'warn');
                return;
              }
              setPreviewUrl(u);
            }}
          >
            预览
          </button>
          {previewUrl && (
            <button className="btn xs" onClick={() => setPreviewUrl('')}>
              关闭
            </button>
          )}
        </div>
        {previewUrl && <iframe className="wb-preview-frame" src={previewUrl} title="本地网页预览" sandbox="allow-scripts allow-forms allow-same-origin" />}
      </div>

      {/* 对话提取的 Mermaid / HTML / SVG / LaTeX / 表格 */}
      <div className="wb-subblock">
        <div className="side-title">对话产物（图表 / 公式 / 原型 / 表格）</div>
        {artifacts.length === 0 ? (
          <div className="muted small">
            当成员输出 Mermaid 流程图、HTML/SVG 原型、LaTeX 公式或 Markdown 对比表时，会自动提取到这里供渲染和保存。
          </div>
        ) : (
          <>
            <div className="wb-file-tabs">
              {artifacts.map((a) => (
                <button
                  key={a.id}
                  className={`wb-file-pill ${current?.id === a.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(a.id)}
                  title={`${KIND_LABELS[a.kind]} · ${a.title}`}
                >
                  <span className="muted">{a.kind.toUpperCase()}</span>
                  <span className="ellipsis">{a.title}</span>
                </button>
              ))}
            </div>
            {current && (
              <div className="wb-art-card">
                <div className="wb-art-head">
                  <span className="chip cx-complex">{KIND_LABELS[current.kind]}</span>
                  <div className="row push-right">
                    <button className="btn xs" onClick={() => setShowRaw(!showRaw)}>
                      <Code2 size={11} /> {showRaw ? '预览' : '源码'}
                    </button>
                    <button className="btn xs" onClick={() => void copyArt(current)} title="复制">
                      <Copy size={11} />
                    </button>
                    <button className="btn xs" onClick={() => void saveArt(current)} title="保存到 .agentcollab/artifacts/">
                      <Save size={11} />
                    </button>
                  </div>
                </div>
                <div className="wb-art-body">
                  {showRaw ? (
                    <pre className="wb-art-raw mono">{current.content}</pre>
                  ) : current.kind === 'html' || current.kind === 'svg' ? (
                    <iframe className="wb-preview-frame" srcDoc={buildPreviewDoc(current)} title={current.title} sandbox="allow-scripts" />
                  ) : current.kind === 'table' ? (
                    <Markdown text={current.content} />
                  ) : current.kind === 'latex' ? (
                    <div className="wb-latex-box mono">{current.content}</div>
                  ) : (
                    <pre className="wb-art-raw mono">{current.content}</pre>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ==================== V3：纯本地科研文献 / 文档检索 ====================

export function DocSearchPanel({ cwd, onInsertPrompt }: { cwd: string; onInsertPrompt: (text: string) => void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'docs' | 'code'>('all');
  const [result, setResult] = useState<DocSearchResult>();
  const [searching, setSearching] = useState(false);

  const runSearch = async (q = query, f = filter) => {
    setSearching(true);
    try {
      const extFilter =
        f === 'docs'
          ? ['.md', '.markdown', '.tex', '.bib', '.docx', '.pdf', '.txt', '.rst']
          : f === 'code'
            ? ['.ts', '.tsx', '.js', '.mjs', '.py', '.rs', '.go', '.css', '.json']
            : undefined;
      const res = await wbSearchDocs(cwd, q.trim(), { limit: 15, extFilter });
      setResult(res);
    } catch (e) {
      toast(`检索失败：${cleanError(e)}`, 'error');
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    void runSearch('', filter);
  }, [cwd]);

  return (
    <div className="wb-panel">
      <div className="wb-search-bar">
        <Search size={13} className="muted" />
        <input
          className="wb-search-input"
          placeholder="检索 .md / .tex / .bib / .docx / .pdf…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void runSearch(query, filter)}
        />
        <button className="btn xs primary" disabled={searching} onClick={() => void runSearch(query, filter)}>
          {searching ? <Spinner size={11} /> : '搜索'}
        </button>
      </div>

      <div className="row" style={{ flexWrap: 'wrap' }}>
        {(['all', 'docs', 'code'] as const).map((f) => (
          <button
            key={f}
            className={`wb-file-pill ${filter === f ? 'active' : ''}`}
            onClick={() => {
              setFilter(f);
              void runSearch(query, f);
            }}
          >
            {f === 'all' ? '全部' : f === 'docs' ? '论文/文档' : '源码'}
          </button>
        ))}
        {result && <span className="muted small push-right">已索引 {result.stats.indexedFiles} 个文件</span>}
      </div>

      <div className="wb-doc-hits">
        {!result ? (
          <div className="muted small">纯本地全文检索，不上传云端。</div>
        ) : !query.trim() ? (
          <div className="muted small">
            输入关键词（支持中文词组与英文术语）即可在 {result.stats.indexedFiles} 份本地资料中定位章节与行号，并一键引用到输入框。
          </div>
        ) : result.hits.length === 0 ? (
          <div className="muted small">没有找到包含「{result.query}」的片段。</div>
        ) : (
          result.hits.map((h, i) => (
            <div key={`${h.path}:${h.line ?? i}`} className="wb-doc-hit">
              <div className="wb-doc-hit-head">
                <BookOpen size={12} className="muted" />
                <span className="mono small ellipsis" title={h.path}>
                  {h.path}
                  {h.line ? `:${h.line}` : ''}
                </span>
                <button
                  className="link small push-right"
                  onClick={() =>
                    onInsertPrompt(`请参考 #${h.path}${h.line ? `（第 ${h.line} 行附近）` : ''}：\n> ${h.snippet.replace(/\n+/g, ' ')}\n`)
                  }
                >
                  引用
                </button>
              </div>
              {h.heading && <div className="wb-doc-heading small">{h.heading}</div>}
              <div className="wb-doc-snippet small">{h.snippet}</div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ==================== V1：导出战报 & 从摘要新开会话 ====================

export function ExportReportModal({
  groupId,
  groupName,
  onClose,
  onInjectSummary,
}: {
  groupId: string;
  groupName: string;
  onClose: () => void;
  onInjectSummary: (summary: string) => void;
}) {
  const [tab, setTab] = useState<'export' | 'handoff'>('export');
  const [format, setFormat] = useState<'markdown' | 'html'>('markdown');
  const [content, setContent] = useState('');
  const [savedPath, setSavedPath] = useState('');
  const [handoff, setHandoff] = useState<SummaryHandoffResult>();
  const [busy, setBusy] = useState(false);

  const generate = async (fmt = format, save = false) => {
    setBusy(true);
    try {
      const res = await wbExportReport(groupId, fmt, save);
      setContent(res.content);
      if (res.savedPath) {
        setSavedPath(res.savedPath);
        toast('战报已保存到项目目录', 'success', { detail: res.savedPath });
      }
    } catch (e) {
      toast(`导出失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const genSummary = async () => {
    setBusy(true);
    try {
      const res = await wbBuildSummaryHandoff(groupId);
      setHandoff(res);
    } catch (e) {
      toast(`提炼摘要失败：${cleanError(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (tab === 'export') void generate(format, false);
    else void genSummary();
  }, [tab, format]);

  const copyText = async (txt: string, label: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      toast(`已复制${label}`, 'success');
    } catch {
      toast('复制失败', 'warn');
    }
  };

  return (
    <Modal title={`战报导出与会话摘要 · ${groupName}`} wide onClose={onClose}>
      <div className="seg dialog-tabs">
        <button className={`seg-btn ${tab === 'export' ? 'active' : ''}`} onClick={() => setTab('export')}>
          <Download size={13} /> 导出评审/协同战报
        </button>
        <button className={`seg-btn ${tab === 'handoff' ? 'active' : ''}`} onClick={() => setTab('handoff')}>
          <Sparkles size={13} /> 从摘要新开会话
        </button>
      </div>

      {tab === 'export' ? (
        <>
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div className="seg">
              <button className={`seg-btn ${format === 'markdown' ? 'active' : ''}`} onClick={() => setFormat('markdown')}>
                Markdown (.md)
              </button>
              <button className={`seg-btn ${format === 'html' ? 'active' : ''}`} onClick={() => setFormat('html')}>
                独立网页 (.html)
              </button>
            </div>
            <div className="row">
              <button className="btn sm" disabled={busy || !content} onClick={() => void copyText(content, '战报内容')}>
                <Copy size={13} /> 复制内容
              </button>
              <button className="btn sm primary" disabled={busy} onClick={() => void generate(format, true)}>
                {busy ? <Spinner size={12} /> : <Save size={13} />} 保存到 .agentcollab/reports/
              </button>
            </div>
          </div>
          {savedPath && <div className="muted small mono">已保存：{savedPath}</div>}
          <pre className="wb-export-preview mono">{busy && !content ? '正在生成战报…' : content}</pre>
        </>
      ) : (
        <>
          <p className="muted small" style={{ margin: 0 }}>
            自动提炼本组的核心目标、蓝图要点、关键决定与最新结论，去掉冗长中间工具输出。可一键带入输入框或复制到新项目组接着推进。
          </p>
          {handoff && (
            <div className="muted small">
              提炼自 {handoff.turnCount} 次调用、{handoff.messageCount} 条消息 · 约 {handoff.charCount} 字
            </div>
          )}
          <pre className="wb-export-preview mono">{busy && !handoff ? '正在提炼精简摘要…' : handoff?.summary ?? ''}</pre>
          <div className="row end">
            <button className="btn sm" disabled={!handoff?.summary} onClick={() => handoff && void copyText(handoff.summary, '摘要')}>
              <Copy size={13} /> 复制摘要
            </button>
            <button
              className="btn sm primary"
              disabled={!handoff?.summary}
              onClick={() => {
                if (!handoff?.summary) return;
                onInjectSummary(`以下是此前讨论的精简背景摘要，请基于此继续下一步工作：\n\n${handoff.summary}\n\n下一步请：`);
                onClose();
                toast('已将精简摘要填入输入框', 'success');
              }}
            >
              带入输入框继续
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ==================== V2：预算硬熔断、细粒度护栏与目录规则弹窗 ====================

/** 用电脑上的程序打开项目文件夹；打不开时说明原因 */
async function openApp(cwd: string, app: 'explorer' | 'vscode' | 'cursor' | 'terminal'): Promise<void> {
  if (bridge?.remote) {
    toast('手机上没法打开电脑上的程序，请在电脑上操作', 'info');
    return;
  }
  try {
    const r = await wbOpenExternalApp(cwd, app);
    if (!r.ok) toast(r.message ?? '打开失败', 'error');
  } catch (e) {
    toast(`打开失败：${cleanError(e)}`, 'error');
  }
}

function splitList(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function listTexts(g: GuardrailPolicy) {
  return {
    deny: g.denyGlobs.join(', '),
    allow: g.allowGlobs.join(', '),
    cmds: g.allowedCommands.join(', '),
    confirm: g.requireConfirmCommands.join(', '),
  };
}

export function PolicyRulesModal({
  groupId,
  cwd,
  onClose,
  onSaved,
}: {
  groupId: string;
  cwd: string;
  onClose: () => void;
  onSaved: (meta: WorkbenchGroupMeta) => void;
}) {
  const [tab, setTab] = useState<'policy' | 'rules'>('policy');
  const [meta, setMeta] = useState<WorkbenchGroupMeta>({
    projectKind: 'auto',
    budget: { ...DEFAULT_BUDGET_POLICY },
    guardrail: { ...DEFAULT_GUARDRAIL_POLICY },
  });
  const [rules, setRules] = useState<WorkspaceRule[]>([]);
  const [ruleName, setRuleName] = useState('');
  const [ruleGlobs, setRuleGlobs] = useState('**/*.md, **/*.tex');
  const [ruleAlways, setRuleAlways] = useState(false);
  const [ruleDesc, setRuleDesc] = useState('');
  const [ruleBody, setRuleBody] = useState('');
  const [saving, setSaving] = useState(false);
  // 四个名单在输入框里是逗号分隔的文字，保存时再拆开（边打边拆会吃掉刚打的逗号）
  const [lists, setLists] = useState(() => listTexts(DEFAULT_GUARDRAIL_POLICY));

  const load = useCallback(async () => {
    try {
      const [m, r] = await Promise.all([wbGetGroupMeta(groupId), wbListRules(cwd)]);
      const guardrail = { ...DEFAULT_GUARDRAIL_POLICY, ...(m.guardrail ?? {}) };
      setMeta({
        projectKind: m.projectKind ?? 'auto',
        budget: { ...DEFAULT_BUDGET_POLICY, ...(m.budget ?? {}) },
        guardrail,
        useWorktree: Boolean(m.useWorktree),
        worktreeBranch: m.worktreeBranch ?? '',
        setupScript: m.setupScript ?? '',
      });
      setLists(listTexts(guardrail));
      setRules(r);
    } catch (e) {
      toast(`加载策略失败：${cleanError(e)}`, 'error');
    }
  }, [groupId, cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  const budget = meta.budget ?? DEFAULT_BUDGET_POLICY;
  const guardrail = meta.guardrail ?? DEFAULT_GUARDRAIL_POLICY;

  const saveMeta = async () => {
    setSaving(true);
    try {
      const saved = await wbSaveGroupMeta(groupId, {
        ...meta,
        guardrail: {
          ...guardrail,
          denyGlobs: splitList(lists.deny),
          allowGlobs: splitList(lists.allow),
          allowedCommands: splitList(lists.cmds),
          requireConfirmCommands: splitList(lists.confirm),
        },
      });
      onSaved(saved);
      toast('已保存预算和安全护栏，从下一步开始生效', 'success');
      onClose();
    } catch (e) {
      toast(`保存失败：${cleanError(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const addRule = async () => {
    if (!ruleName.trim() || !ruleBody.trim()) {
      toast('请填写规则名称与正文', 'warn');
      return;
    }
    setSaving(true);
    try {
      await wbSaveRule(cwd, {
        name: ruleName.trim(),
        description: ruleDesc.trim() || ruleName.trim(),
        globs: ruleGlobs
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        alwaysApply: ruleAlways,
        body: ruleBody.trim(),
      });
      setRuleName('');
      setRuleDesc('');
      setRuleBody('');
      toast('已保存规则到 .agentcollab/rules/', 'success');
      setRules(await wbListRules(cwd));
    } catch (e) {
      toast(`保存规则失败：${cleanError(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const delRule = async (name: string) => {
    try {
      await wbDeleteRule(cwd, name);
      setRules(await wbListRules(cwd));
      toast(`已删除规则「${name}」`, 'info');
    } catch (e) {
      toast(`删除失败：${cleanError(e)}`, 'error');
    }
  };

  return (
    <Modal
      title="治理与规则：预算熔断、安全护栏、目录规则"
      wide
      onClose={onClose}
      footer={
        tab === 'policy' ? (
          <>
            <button className="btn" onClick={onClose}>
              取消
            </button>
            <button className="btn primary" disabled={saving} onClick={() => void saveMeta()}>
              {saving ? <Spinner size={13} /> : <Check size={14} />} 保存策略
            </button>
          </>
        ) : undefined
      }
    >
      <div className="seg dialog-tabs">
        <button className={`seg-btn ${tab === 'policy' ? 'active' : ''}`} onClick={() => setTab('policy')}>
          <Shield size={13} /> 预算熔断与护栏
        </button>
        <button className={`seg-btn ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>
          <FileCode2 size={13} /> 目录规则（{rules.length}）
        </button>
      </div>

      {tab === 'policy' ? (
        <div className="wb-policy-form">
          <div className="options">
            <div className="option">
              <span className="option-label">项目形态</span>
              <select
                className="input select"
                value={meta.projectKind ?? 'auto'}
                onChange={(e) => setMeta({ ...meta, projectKind: e.target.value as WorkbenchGroupMeta['projectKind'] })}
              >
                <option value="auto">不指定</option>
                <option value="coding">编程开发项目</option>
                <option value="research">科研 / 论文文档项目</option>
              </select>
              <span className="muted small">选了会在每一步提醒 agent 这是什么项目、该注意什么。</span>
            </div>
          </div>

          <div className="wb-policy-group">
            <div className="setting">
              <div>
                <div className="setting-name">预算熔断</div>
                <div className="muted small">
                  按这个项目组一共用掉的费用或 Token 算。用到 80% 在组里提醒；到了上限，下一步开始前先停下来问你：停下这个任务，还是让它做完。超限后你的新消息、CEO
                  和定时巡检交下来的任务都不再开始。
                </div>
              </div>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={budget.enabled}
                  onChange={(e) => setMeta({ ...meta, budget: { ...budget, enabled: e.target.checked } })}
                />
                <span className="toggle-track">
                  <span className="toggle-thumb" />
                </span>
              </label>
            </div>
            {budget.enabled && (
              <>
                <div className="options">
                  <div className="option">
                    <span className="option-label">费用上限（美元，0 表示不按费用算）</span>
                    <input
                      className="input"
                      type="number"
                      step="0.5"
                      min={0}
                      value={budget.maxCostUsd ?? 2}
                      onChange={(e) => setMeta({ ...meta, budget: { ...budget, maxCostUsd: Number(e.target.value) || 0 } })}
                    />
                  </div>
                  <div className="option">
                    <span className="option-label">Token 上限（0 表示不按 Token 算）</span>
                    <input
                      className="input"
                      type="number"
                      step="50000"
                      min={0}
                      value={budget.maxTokens ?? 300000}
                      onChange={(e) => setMeta({ ...meta, budget: { ...budget, maxTokens: Number(e.target.value) || 0 } })}
                    />
                  </div>
                </div>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={budget.pauseOnExceed}
                    onChange={(e) => setMeta({ ...meta, budget: { ...budget, pauseOnExceed: e.target.checked } })}
                  />
                  <span className="toggle-track">
                    <span className="toggle-thumb" />
                  </span>
                  <span className="small">到了上限就停下来（关掉的话只在组里提醒，不拦）</span>
                </label>
              </>
            )}
          </div>

          <div className="wb-policy-group">
            <div className="setting">
              <div>
                <div className="setting-name">安全护栏</div>
                <div className="muted small">每一步开始前把限制交给 agent，做完后检查这一步改了哪些文件。</div>
              </div>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={guardrail.enabled !== false}
                  onChange={(e) => setMeta({ ...meta, guardrail: { ...guardrail, enabled: e.target.checked } })}
                />
                <span className="toggle-track">
                  <span className="toggle-thumb" />
                </span>
              </label>
            </div>
            {guardrail.enabled !== false && (
              <>
                <div className="option">
                  <span className="option-label">护栏级别</span>
                  <select
                    className="input select"
                    value={guardrail.mode}
                    onChange={(e) => setMeta({ ...meta, guardrail: { ...guardrail, mode: e.target.value as GuardrailMode } })}
                  >
                    <option value="standard">标准（照成员的权限来，加上下面的限制）</option>
                    <option value="docs_only">只改文档（.md/.tex/.bib/.txt 等，改别的文件会被还原；命令只能跑白名单）</option>
                    <option value="code_and_test">改代码 + 只跑白名单命令</option>
                    <option value="strict_confirm">严格（每一步改完文件都要你确认；命令只能跑白名单）</option>
                  </select>
                </div>
                <div className="wb-checks">
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={guardrail.blockDelete}
                      onChange={(e) => setMeta({ ...meta, guardrail: { ...guardrail, blockDelete: e.target.checked } })}
                    />
                    <span className="toggle-track">
                      <span className="toggle-thumb" />
                    </span>
                    <span className="small">删文件要你确认（写论文、改核心目录时推荐）</span>
                  </label>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={guardrail.blockGitPush}
                      onChange={(e) => setMeta({ ...meta, guardrail: { ...guardrail, blockGitPush: e.target.checked } })}
                    />
                    <span className="toggle-track">
                      <span className="toggle-thumb" />
                    </span>
                    <span className="small">拦下 git push（不让推到远端）</span>
                  </label>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={guardrail.blockOutsideCwd}
                      onChange={(e) => setMeta({ ...meta, guardrail: { ...guardrail, blockOutsideCwd: e.target.checked } })}
                    />
                    <span className="toggle-track">
                      <span className="toggle-thumb" />
                    </span>
                    <span className="small">不许读写项目文件夹之外的路径</span>
                  </label>
                </div>
                <div className="options">
                  <div className="option">
                    <span className="option-label">不许碰的文件（通配符，逗号分隔）</span>
                    <input className="input mono" value={lists.deny} onChange={(e) => setLists({ ...lists, deny: e.target.value })} placeholder=".env*, **/*.pem" />
                  </div>
                  <div className="option">
                    <span className="option-label">只许改这些文件（留空不限）</span>
                    <input className="input mono" value={lists.allow} onChange={(e) => setLists({ ...lists, allow: e.target.value })} placeholder="如 docs/**, **/*.tex" />
                  </div>
                </div>
                <div className="options">
                  <div className="option">
                    <span className="option-label">白名单命令（非「标准」级别时只能跑这些）</span>
                    <input className="input mono" value={lists.cmds} onChange={(e) => setLists({ ...lists, cmds: e.target.value })} placeholder="npm test, git status" />
                  </div>
                  <div className="option">
                    <span className="option-label">要你确认的命令（任务进行中没法问你，一律不让跑）</span>
                    <input className="input mono" value={lists.confirm} onChange={(e) => setLists({ ...lists, confirm: e.target.value })} placeholder="rm, git reset --hard" />
                  </div>
                </div>
                <div className="wb-policy-how muted small">
                  <b>怎么落实</b>
                  <ul>
                    <li>
                      所有 agent：每一步做完检查改动。碰了「不许碰的文件」、超出「只许改」的范围、「只改文档」时改了别的文件，自动还原（被撤销的版本备份在数据目录的
                      guard-backups 下）；删文件、严格级别下的改动，停下来问你保留还是撤销。
                    </li>
                    <li>Claude Code：不再用「跳过权限」模式，改文件只限项目文件夹；git push、要确认的命令、不许碰的文件（连读取）在它的权限规则里直接禁止。</li>
                    <li>Codex：「完全自主」的成员改用 workspace-write 沙箱（只能写项目文件夹，不能联网，git push 推不出去）。</li>
                    <li>ACP agent（比如 Cage）：每次请求权限时按护栏判断，越界的直接拒绝。</li>
                    <li>Gemini 和用命令行模板接入的 agent：命令和项目文件夹外的限制只能写进提示词，文件改动照样每一步检查。</li>
                  </ul>
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="wb-policy-form">
          <p className="muted small" style={{ margin: 0 }}>
            自动读取 <code>.agentcollab/rules/*.md</code> 与 <code>.cursor/rules/*.mdc</code>。按路径通配符（globs）自动注入给 Agent，互不干扰。
          </p>
          {rules.length > 0 && (
            <div className="wb-rules-list">
              {rules.map((r) => (
                <div key={r.id} className="wb-rule-row">
                  <div className="wb-rule-main">
                    <div className="row">
                      <b>{r.name}</b>
                      <span className="chip">{r.source === 'cursor' ? '.cursor' : '.agentcollab'}</span>
                      {r.alwaysApply ? <span className="chip cx-complex">总是生效</span> : <span className="chip mono">{r.globs.join(', ') || '*'}</span>}
                    </div>
                    <div className="muted small">{r.description}</div>
                  </div>
                  {r.source === 'agentcollab' && (
                    <button className="icon-btn" title="删除规则" onClick={() => void delRule(r.name)}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="wb-policy-group">
            <div className="setting-name">新增规则到 .agentcollab/rules/</div>
            <div className="options">
              <div className="option">
                <span className="option-label">规则名</span>
                <input className="input" placeholder="如 thesis-style 或 ui-guide" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
              </div>
              <div className="option">
                <span className="option-label">路径通配符（逗号分隔）</span>
                <input className="input mono" value={ruleGlobs} disabled={ruleAlways} onChange={(e) => setRuleGlobs(e.target.value)} />
              </div>
            </div>
            <div className="option">
              <span className="option-label">一句话说明</span>
              <input className="input" placeholder="如：修改论文草稿时遵守术语表与引用格式" value={ruleDesc} onChange={(e) => setRuleDesc(e.target.value)} />
            </div>
            <div className="option">
              <span className="option-label">规则正文（Markdown）</span>
              <textarea className="input textarea" rows={3} placeholder="写下该目录需遵守的规范…" value={ruleBody} onChange={(e) => setRuleBody(e.target.value)} />
            </div>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <label className="toggle">
                <input type="checkbox" checked={ruleAlways} onChange={(e) => setRuleAlways(e.target.checked)} />
                <span className="toggle-track">
                  <span className="toggle-thumb" />
                </span>
                <span className="small">全局总是生效（alwaysApply）</span>
              </label>
              <button className="btn sm primary" disabled={saving} onClick={() => void addRule()}>
                <Plus size={13} /> 添加规则
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ==================== V2：底部折叠终端抽屉 ====================

export function GroupTerminalDrawer({ config, open, onClose }: { config: GroupConfig; open: boolean; onClose: () => void }) {
  const windows = useCli((s) => s.windows);
  const agents = useStore((s) => s.agents);
  const [creating, setCreating] = useState(false);

  const matched = useMemo(() => {
    const norm = config.cwd.replace(/[\\/]+$/, '').toLowerCase();
    return windows.find((w) => w.cwd.replace(/[\\/]+$/, '').toLowerCase() === norm);
  }, [windows, config.cwd]);

  const nativeAgent = useMemo(() => {
    const memberNative = config.members.find((m) => m.agent === 'claude' || m.agent === 'codex' || m.agent === 'gemini')?.agent;
    if (memberNative) return memberNative;
    const anyNative = agents?.find((a) => (a.id === 'claude' || a.id === 'codex' || a.id === 'gemini') && a.installed)?.id;
    return anyNative;
  }, [config.members, agents]);

  const spawnTerminal = async () => {
    if (!nativeAgent) {
      toast('还没有安装本机 CLI Agent，可改用右上角「外部终端」打开', 'warn');
      return;
    }
    setCreating(true);
    try {
      await openCliWindow({ agent: nativeAgent, cwd: config.cwd, view: 'terminal', title: `${config.name} · 终端` });
    } catch (e) {
      toast(`打开终端失败：${cleanError(e)}`, 'error');
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  return (
    <div className="wb-term-drawer">
      <div className="wb-term-head">
        <span className="row small">
          <SquareTerminal size={14} />
          <b>工作区终端</b>
          <span className="muted mono ellipsis" style={{ maxWidth: 320 }}>
            {config.cwd}
          </span>
        </span>
        <div className="row">
          <button className="btn xs" onClick={() => void openApp(config.cwd, 'terminal')} title="打开系统终端">
            <ExternalLink size={11} /> 系统终端
          </button>
          <button className="btn xs" onClick={() => void openApp(config.cwd, 'vscode')} title="用 VS Code 打开">
            VS Code
          </button>
          {matched && (
            <button
              className="btn xs"
              onClick={() => {
                navigateCli({ page: 'window', id: matched.id });
                openSettings('cli');
              }}
            >
              放大查看
            </button>
          )}
          <button className="icon-btn" onClick={onClose} title="收起终端（Ctrl+`）">
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="wb-term-body">
        {matched ? (
          <CliTerminalView w={matched} />
        ) : (
          <div className="wb-term-empty">
            <span className="muted small">当前项目组尚未绑定内嵌 CLI 终端。</span>
            <div className="row">
              {nativeAgent && (
                <button className="btn sm primary" disabled={creating} onClick={() => void spawnTerminal()}>
                  {creating ? <Spinner size={12} /> : <SquareTerminal size={13} />} 在此目录启动 {nativeAgent} 终端
                </button>
              )}
              <button className="btn sm" onClick={() => void openApp(config.cwd, 'terminal')}>
                <ExternalLink size={13} /> 打开系统终端
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// 导出图标快捷映射给 GroupSide tab 栏复用
export const WB_SIDE_TABS = [
  { id: 'overview', label: '概览', Icon: Layers },
  { id: 'diff', label: '改动', Icon: FileDiff },
  { id: 'artifacts', label: '产物', Icon: FileText },
  { id: 'docs', label: '资料', Icon: BookOpen },
] as const;

export type WbSideTab = (typeof WB_SIDE_TABS)[number]['id'];
