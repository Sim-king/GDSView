/**
 * 层配色：基于黄金角准随机色相 + 32 位雪崩哈希饱和度/亮度生成的连续高对比度配色，
 * 彻底消除固定小色板（如 mod 23 / mod 31）导致的周期性撞色（如 20/0 与 113/0 同色），
 * 浅/深画布均清晰可辨，且按 (layer, datatype) 确定性映射，跨版本增删层时同一层号配色保持恒定
 */

const FILL_ALPHA = 0.45;

function hexToRgba(hex, alpha) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}

function hslToRgb(hDeg, sPct, lPct) {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = sPct / 100;
  const l = lPct / 100;
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r;
  let g;
  let b;
  if (s === 0) {
    r = l;
    g = l;
    b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return [r, g, b];
}

function srgbToLinear(c) {
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb) {
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

function rgbToHex(rgb) {
  const to2 = (v) => {
    const n = Math.max(0, Math.min(255, Math.round(v * 255))).toString(16);
    return n.length < 2 ? '0' + n : n;
  };
  return '#' + to2(rgb[0]) + to2(rgb[1]) + to2(rgb[2]);
}

function hashLayerPair(layer, datatype) {
  let x =
    (Math.imul((layer | 0) ^ 0x9e3779b9, 0x85ebca6b) ^
      Math.imul((datatype | 0) ^ 0xc2b2ae35, 0x27d4eb2f)) >>>
    0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function colorForLayer(layer, datatype) {
  const l = Number(layer) | 0;
  const d = Number(datatype) | 0;
  const frac = (x) => x - Math.floor(x);
  const hMix = hashLayerPair(l, d);
  // 黄金角准随机色相 + 高阶分组相位偏移（既保持相邻/十进制倍层号色相最大分离，又打破 mod N 与斐波那契周期撞色）
  const tierShift = (l >> 5) * 0.2928932188134525 + ((hMix & 0x3ff) / 1024) * 0.045;
  const hFrac = frac(0.61 + l * 0.6180339887498949 + d * 0.3819660112501051 + tierShift);
  const sFrac = ((hMix >>> 10) & 0x3ff) / 1023;
  const lFrac = ((hMix >>> 20) & 0x3ff) / 1023;
  const hDeg = hFrac * 360;
  const sPct = 66 + sFrac * 24; // 66%..90% 高饱和清晰色
  // 用 WCAG 相对亮度二分定标至 [0.145, 0.255]，保证任意色相在白底 (#fff) 与深底 (#0f131a) 下对比度均 >= 3.4
  const targetLum = 0.145 + lFrac * 0.11;
  let lo = 16;
  let hi = 72;
  let bestRgb = null;
  for (let it = 0; it < 10; it++) {
    const mid = (lo + hi) * 0.5;
    const rgb = hslToRgb(hDeg, sPct, mid);
    bestRgb = rgb;
    if (relativeLuminance(rgb) < targetLum) lo = mid;
    else hi = mid;
  }
  return rgbToHex(bestRgb);
}

function assignColors(layers) {
  const used = Object.create(null);
  for (let i = 0; i < layers.length; i++) {
    const L = layers[i];
    let color = colorForLayer(L.layer, L.datatype);
    // 同文件兜底去重：正常层号（0..2000）本身零碰撞，仅当极端超多层偶发 RGB 8-bit 舍入重合时步进避让
    if (used[color]) {
      for (let attempt = 1; attempt <= 64; attempt++) {
        const cand = colorForLayer(L.layer, (L.datatype | 0) + attempt * 131);
        if (!used[cand]) {
          color = cand;
          break;
        }
      }
    }
    used[color] = 1;
    L.color = color;
    // 填充半透明：大面积覆盖层不会把下面的结构完全盖死
    L.fill = hexToRgba(L.color, FILL_ALPHA);
    L.visible = true;
    L.label = 'L' + L.layer + '/' + L.datatype;
  }
  return layers;
}

function formatLength(um) {
  if (!isFinite(um)) return '-';
  if (um >= 10000) return (um / 1000).toFixed(2) + ' mm';
  if (um >= 1000) return (um / 1000).toFixed(3) + ' mm';
  if (um >= 10) return um.toFixed(1) + ' μm';
  if (um >= 1) return um.toFixed(2) + ' μm';
  const nm = um * 1000;
  if (nm > 0 && nm < 100) {
    return nm.toFixed(1).replace(/\.0$/, '') + ' nm';
  }
  return nm.toFixed(0) + ' nm';
}

module.exports = {
  assignColors,
  colorForLayer,
  formatLength,
  hexToRgba,
  FILL_ALPHA,
};
