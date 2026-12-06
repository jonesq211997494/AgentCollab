// 挑员工这次干活要带着的经验：适用于这个项目的（所有项目都适用的、或者就是这个项目的），
// 和这次要求的字眼重合多的、以前帮上过忙的、这个项目专属的优先。
import { terms } from '../../shared/text';
import type { Employee, KnowledgeNote } from '../../shared/types';
import { sameProject } from '../memory/select';

export function noteApplies(k: KnowledgeNote, cwd: string): boolean {
  return k.scope === 'global' || sameProject(k.project, cwd);
}

export function rankNotes(e: Pick<Employee, 'notes'>, o: { cwd: string; text: string }): KnowledgeNote[] {
  const q = terms(o.text);
  const scored = e.notes
    .filter((k) => noteApplies(k, o.cwd))
    .map((k) => {
      let hit = 0;
      for (const w of terms(`${k.text} ${k.skill ?? ''}`)) if (q.has(w)) hit++;
      const score =
        Math.min(6, hit) * 2 +
        (k.scope === 'project' ? 2 : 0) +
        Math.log2(1 + k.helped) * 1.5 +
        // 很少用、从没帮上忙的旧经验往后排一点
        (k.uses >= 5 && !k.helped ? -1 : 0);
      return { k, score };
    });
  return scored.sort((a, b) => b.score - a.score || b.k.updatedAt - a.k.updatedAt).map((x) => x.k);
}
