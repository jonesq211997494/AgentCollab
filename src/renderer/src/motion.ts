// 全局的小动效，不用改各个组件：
// 1. 分段按钮（.seg 里的 .seg-btn）：选中的底块从原来的位置滑到新位置（FLIP：算出位移，交给 CSS 动画）；
// 2. 时间线（.timeline）：新来的一两条轻微上移淡入；一次来很多条（刚打开、加载历史）不做，历史也不做。
// 系统打开「减少动态效果」时，CSS 里把位移去掉，只留淡入（见 styles.css 的 prefers-reduced-motion）。

/** 一次最多给几条新条目做动画：再多就是加载历史，不动 */
const FRESH_MAX = 3;

/** 每组分段按钮上一次选中的是哪个、在哪 */
const lastActive = new WeakMap<Element, { el: Element; left: number; width: number }>();

function segOf(btn: Element): Element | null {
  const seg = btn.parentElement;
  return seg && seg.classList.contains('seg') ? seg : null;
}

function remember(seg: Element): void {
  const el = seg.querySelector(':scope > .seg-btn.active');
  if (!el) return;
  const r = el.getBoundingClientRect();
  lastActive.set(seg, { el, left: r.left, width: r.width });
}

function slide(btn: HTMLElement): void {
  const seg = segOf(btn);
  if (!seg) return;
  const prev = lastActive.get(seg);
  const r = btn.getBoundingClientRect();
  lastActive.set(seg, { el: btn, left: r.left, width: r.width });
  // 第一次见到、藏着（宽度 0）或者还是同一个：不动
  if (!prev || prev.el === btn || !prev.width || !r.width) return;
  btn.style.setProperty('--seg-from-x', `${prev.left - r.left}px`);
  btn.style.setProperty('--seg-from-s', String(prev.width / r.width));
  btn.classList.remove('seg-moving');
  void btn.offsetWidth; // 重新开始动画
  btn.classList.add('seg-moving');
}

function markFresh(el: Element): void {
  if (!(el instanceof HTMLElement)) return;
  el.classList.add('fresh');
  el.addEventListener('animationend', () => el.classList.remove('fresh'), { once: true });
}

export function initMotion(root: HTMLElement = document.body): () => void {
  // 先记下现在各组分段按钮选中的位置
  for (const seg of root.querySelectorAll('.seg')) remember(seg);

  const obs = new MutationObserver((records) => {
    const added = new Map<Element, Element[]>();
    for (const m of records) {
      if (m.type === 'attributes') {
        const t = m.target as HTMLElement;
        if (t.classList.contains('seg-btn') && t.classList.contains('active') && !(m.oldValue ?? '').split(/\s+/).includes('active')) slide(t);
        continue;
      }
      // 新出现的分段按钮组：记下初始位置
      for (const n of m.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.classList.contains('seg')) remember(n);
        else for (const seg of n.querySelectorAll('.seg')) remember(seg);
      }
      // 已经在的时间线里新加的直接子元素
      const parent = m.target as Element;
      if (parent.classList?.contains('timeline') && m.addedNodes.length) {
        const list = added.get(parent) ?? [];
        for (const n of m.addedNodes) if (n instanceof Element) list.push(n);
        added.set(parent, list);
      }
    }
    for (const list of added.values()) if (list.length <= FRESH_MAX) list.forEach(markFresh);
  });
  obs.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  return () => obs.disconnect();
}
