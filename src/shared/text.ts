// 文字的切词和相似度（后端挑错误记忆、员工的经验，界面推荐人选都用）。
// 中文按相邻两个字切词，英文按单词切（去掉常见的虚词）。不用向量库：记忆和经验最多几百条，按字眼就够了。

const EN_STOP = new Set(
  'the and for with that this from into your you are was were will not but all any can has have had its our out use using when then than them they what which who how why also just only very more most some such each other about after before over under again should would could must make made done does did per via etc'.split(
    ' ',
  ),
);
const CN_STOP = new Set(
  '一个 这个 那个 我们 你们 他们 可以 需要 进行 没有 如果 因为 所以 就是 什么 怎么 时候 一下 现在 然后 还是 已经 或者 以及 而且 但是 不是 这样 那样 这些 那些 之前 之后 的时 了一 是不 不要 一些 有些 所有 自己 应该 要求 问题 时候'.split(
    ' ',
  ),
);

/** 切词：英文单词（3 个字母以上）、中文相邻两个字 */
export function terms(text: string): Set<string> {
  const out = new Set<string>();
  const s = String(text ?? '').toLowerCase();
  for (const m of s.matchAll(/[a-z][a-z0-9_+#-]{2,30}/g)) {
    const w = m[0].replace(/[-_]+$/, '');
    if (w.length >= 3 && !EN_STOP.has(w)) out.add(w);
  }
  for (const m of s.matchAll(/[㐀-鿿]+/g)) {
    const run = m[0];
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!CN_STOP.has(bg)) out.add(bg);
    }
  }
  return out;
}

/** 两段话的相似度（字的二元组重合度，0~1）：判断监工写的「新」教训是不是和已经记过的一样 */
export function similarity(a: string, b: string): number {
  const grams = (t: string) => {
    const s = String(t ?? '')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
    const g = new Set<string>();
    for (let i = 0; i + 1 < s.length; i++) g.add(s.slice(i, i + 2));
    return g;
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const k of x) if (y.has(k)) both++;
  return both / (x.size + y.size - both);
}

