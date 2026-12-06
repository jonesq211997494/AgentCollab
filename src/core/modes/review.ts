// 多视角评审：按视角把审查分给多个 agent 并行进行 → 汇总者去重、排序、输出报告
import type { RunContext } from '../engine/context';
import { join, jsonFormat, preamble, section } from '../engine/prompts';
import { changesSince, inspectRepo } from '../git';
import { mapLimit } from '../util';
import { SEVERITY_LABEL, asArray, asNumber, asObject, asString } from './common';

interface Finding {
  severity: string;
  title: string;
  file: string;
  line: number;
  detail: string;
  suggestion: string;
}

function parseFindings(v: unknown): Finding[] | null {
  const o = asObject(v);
  if (!('findings' in o)) return null;
  return asArray(o.findings)
    .map((x) => {
      const f = asObject(x);
      const sev = asString(f.severity, 'medium').toLowerCase();
      return {
        severity: ['critical', 'high', 'medium', 'low'].includes(sev) ? sev : 'medium',
        title: asString(f.title ?? f.issue),
        file: asString(f.file),
        line: asNumber(f.line, 0),
        detail: asString(f.detail ?? f.description),
        suggestion: asString(f.suggestion ?? f.fix),
      };
    })
    .filter((f) => f.title || f.detail);
}

const fmtFinding = (f: Finding, i: number) =>
  `${i + 1}. [${f.severity.toUpperCase()}] ${f.title}${f.file ? ` — ${f.file}${f.line ? `:${f.line}` : ''}` : ''}\n   ${f.detail}${f.suggestion ? `\n   Suggestion: ${f.suggestion}` : ''}`;

export async function runReview(ctx: RunContext): Promise<void> {
  const reviewers = ctx.byRole('reviewer');
  const agg = ctx.one('aggregator');
  let lenses = ctx
    .optString('lenses', '正确性与边界条件, 安全, 性能, 可维护性')
    .split(/[,，、;；\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lenses.length) lenses = ['正确性', '安全', '性能', '可维护性'];
  // 视角多于评审者时轮流分配；评审者多于视角时，多人覆盖同一视角
  const assignment = reviewers.map((_, i) =>
    lenses.length >= reviewers.length ? lenses.filter((_, k) => k % reviewers.length === i) : [lenses[i % lenses.length]],
  );

  let diffSection = '';
  if (ctx.optBool('diffOnly', false)) {
    const info = await inspectRepo(ctx.cwd);
    if (info.isGit && info.head) {
      const ch = await changesSince(ctx.cwd, { base: info.head, untracked: [] }, 40_000);
      if (ch.empty) ctx.note('没有未提交的改动，将按评审范围审查代码。', 'info');
      else diffSection = section('Uncommitted changes to focus on', `${ch.stat}\n\n\`\`\`diff\n${ch.patch}\n\`\`\``);
    } else {
      ctx.note('不是 git 仓库，无法只看未提交的改动，将按评审范围审查代码。', 'info');
    }
  }

  ctx.phase('并行评审', reviewers.map((r, i) => `${r.name}：${assignment[i].join('、')}`).join('；'));
  const res = await mapLimit(reviewers, ctx.maxParallel, (r, i) =>
    ctx.askJson(
      r,
      join(
        preamble(ctx, r, { permission: 'read' }),
        section('Review scope', ctx.task),
        diffSection,
        section('Your perspectives', `You are responsible for: **${assignment[i].join(', ')}**. Other reviewers cover other perspectives, so stay focused on yours.`),
        section(
          'Your job',
          'Inspect the relevant code in the working directory carefully. Report only real, specific findings, with file and line where possible. Do not modify any files. An empty findings list is fine if you find nothing.',
        ),
        jsonFormat({
          findings: [
            { severity: 'critical | high | medium | low', title: 'short title', file: 'path/to/file', line: 0, detail: 'what is wrong and why it matters', suggestion: 'how to fix it' },
          ],
        }),
      ),
      { title: `评审：${assignment[i].join('、')}`, permission: 'read', parse: parseFindings },
    ),
  );
  const byReviewer: { name: string; lenses: string[]; findings: Finding[] | null }[] = [];
  res.forEach((r, i) => {
    if (r.status === 'rejected') throw r.reason;
    byReviewer.push({ name: reviewers[i].name, lenses: assignment[i], findings: r.value.data });
    if (!r.value.data) ctx.note(`${reviewers[i].name} 没有给出可解析的评审结果。`, 'warn');
  });
  const all = byReviewer.flatMap((b) => b.findings ?? []);
  ctx.note(`共收到 ${all.length} 条发现，交给 ${agg.name} 汇总去重。`, 'info');

  ctx.phase('汇总', `${agg.name} 去重、排序并输出报告`);
  const final = await ctx.ask(
    agg,
    join(
      preamble(ctx, agg, { permission: 'read' }),
      section('Review scope', ctx.task),
      section(
        'Findings from reviewers',
        byReviewer.map((b) => `### ${b.name} (${b.lenses.join(', ')})\n${b.findings?.length ? b.findings.map(fmtFinding).join('\n') : '(no findings)'}`).join('\n\n'),
      ),
      section(
        'Your job',
        [
          'Merge these findings into ONE final review report for the user:',
          '- Remove duplicates and merge overlapping findings; drop findings you can verify are wrong (you may read the code).',
          '- Sort by severity (critical → low). For each: title, location, explanation, suggested fix.',
          '- End with a short overall assessment and the top 3 priorities.',
          'Use Markdown.',
        ].join('\n'),
      ),
    ),
    { title: '汇总评审报告', permission: 'read' },
  );

  const order = ['critical', 'high', 'medium', 'low'];
  const fallback = [...all].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)).map(fmtFinding).join('\n');
  const counts = order.map((s) => `${SEVERITY_LABEL[s]} ${all.filter((f) => f.severity === s).length}`).join(' · ');
  ctx.result('多视角评审报告', `${final.ok ? final.text : `汇总失败（${final.error}），以下为原始发现：\n\n${fallback}`}\n\n---\n原始发现统计：${counts}`, {
    findings: all.length,
  });
}
