// 生成应用图标 resources/icon.svg 和 resources/icon.png（512×512）。
// 图案与界面侧边栏的 logo 一致：深色圆角方块 + 三个代表不同 agent 的彩色圆点。
// PNG 用内置的小型光栅化器直接生成，不依赖任何图像工具。用法：node scripts/make-icon.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 512;

// 图形定义（SVG 与 PNG 共用）
const BG = '#1c2027';
const box = { x: 32, y: 32, size: 448, radius: 126 };
const rim = { width: 8, color: '#ffffff', opacity: 0.12 }; // 内描边，深色背景下也能看清轮廓
// 三个圆点排成等边三角形，彼此留出间隙（小尺寸下不会糊成一团），整体居中
const dots = [
  { cx: 186, cy: 196, r: 62, color: '#d97757' }, // Claude
  { cx: 326, cy: 196, r: 62, color: '#10a37f' }, // Codex
  { cx: 256, cy: 317, r: 62, color: '#4f7cf7' }, // Gemini
];

function svg() {
  const inset = rim.width / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">`,
    `  <rect x="${box.x}" y="${box.y}" width="${box.size}" height="${box.size}" rx="${box.radius}" fill="${BG}"/>`,
    `  <rect x="${box.x + inset}" y="${box.y + inset}" width="${box.size - rim.width}" height="${box.size - rim.width}" rx="${box.radius - inset}" fill="none" stroke="${rim.color}" stroke-opacity="${rim.opacity}" stroke-width="${rim.width}"/>`,
    ...dots.map((d) => `  <circle cx="${d.cx}" cy="${d.cy}" r="${d.r}" fill="${d.color}"/>`),
    '</svg>',
    '',
  ].join('\n');
}

// ---- 光栅化：用有向距离场计算每个像素的覆盖率（自带抗锯齿），再按 over 规则叠加 ----
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
const cover = (sd) => Math.min(1, Math.max(0, 0.5 - sd));

function sdRoundRect(px, py, inset) {
  const half = box.size / 2 - inset;
  const r = box.radius - inset;
  const c = box.x + box.size / 2;
  const qx = Math.abs(px - c) - (half - r);
  const qy = Math.abs(py - c) - (half - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function png() {
  const layers = [
    { color: hex(BG), alpha: (x, y) => cover(sdRoundRect(x, y, 0)) },
    { color: hex(rim.color), alpha: (x, y) => rim.opacity * (cover(sdRoundRect(x, y, 0)) - cover(sdRoundRect(x, y, rim.width))) },
    ...dots.map((d) => ({ color: hex(d.color), alpha: (x, y) => cover(Math.hypot(x - d.cx, y - d.cy) - d.r) })),
  ];
  const rowBytes = SIZE * 4 + 1;
  const raw = Buffer.alloc(rowBytes * SIZE);
  for (let y = 0; y < SIZE; y++) {
    raw[y * rowBytes] = 0; // 过滤类型：None
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0, a = 0; // 预乘 alpha
      for (const l of layers) {
        const la = l.alpha(x + 0.5, y + 0.5);
        if (la <= 0) continue;
        r = l.color[0] * la + r * (1 - la);
        g = l.color[1] * la + g * (1 - la);
        b = l.color[2] * la + b * (1 - la);
        a = la + a * (1 - la);
      }
      const o = y * rowBytes + 1 + x * 4;
      raw[o] = a ? Math.round((r / a) * 255) : 0;
      raw[o + 1] = a ? Math.round((g / a) * 255) : 0;
      raw[o + 2] = a ? Math.round((b / a) * 255) : 0;
      raw[o + 3] = Math.round(a * 255);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = join(root, 'resources');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'icon.svg'), svg());
writeFileSync(join(out, 'icon.png'), png());
console.log('已生成 resources/icon.svg 和 resources/icon.png');
