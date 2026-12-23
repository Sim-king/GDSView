/**
 * 内置轻量 3D 示例版图生成器（7 层硅光 SOI 热光微环调制器）
 *
 * 包含显式 Layer/Datatype → 工艺材料/Z 范围映射（DEMO_SOI_LAYER_MAP）：
 *   1/0  Si 浅刻蚀 Slab        Z = 0.00–0.09 µm
 *   2/0  Si 220nm 波导芯层     Z = 0.00–0.22 µm（与上方电极层间保留 0.78 µm 绝缘间距）
 *  10/0  TiN 弧形加热器与端子  Z = 1.00–1.14 µm（左右端子分别接弧形加热器两端）
 *  15/0  导电过孔 Via1         Z = 1.14–1.50 µm（零间隙垂直连通 TiN 端子与 M1）
 *  20/0  金属互连 M1           Z = 1.50–1.95 µm（左右独立走线，无旁路短接）
 *  25/0  导电过孔 Via2         Z = 1.95–2.30 µm（零间隙垂直连通 M1 与 Pad）
 *  30/0  顶层金焊盘 Pad        Z = 2.30–2.95 µm（左右独立电极焊盘）
 */

const DEMO_SOI_LAYER_MAP = {
  '1/0': { role: 'Si 浅刻蚀 Slab', z0Um: 0.0, thicknessUm: 0.09, opacity: 0.86, color: '#38bdf8' },
  '2/0': { role: 'Si 220nm 波导', z0Um: 0.0, thicknessUm: 0.22, opacity: 0.96, color: '#2563eb' },
  '10/0': { role: 'TiN 加热器', z0Um: 1.0, thicknessUm: 0.14, opacity: 0.96, color: '#ef4444' },
  '15/0': { role: '过孔 Via1 (TiN-M1)', z0Um: 1.14, thicknessUm: 0.36, opacity: 0.96, color: '#a855f7' },
  '20/0': { role: '金属互连 M1', z0Um: 1.5, thicknessUm: 0.45, opacity: 0.96, color: '#f59e0b' },
  '25/0': { role: '过孔 Via2 (M1-Pad)', z0Um: 1.95, thicknessUm: 0.35, opacity: 0.96, color: '#14b8a6' },
  '30/0': { role: '顶层焊盘 Pad', z0Um: 2.3, thicknessUm: 0.65, opacity: 0.98, color: '#eab308' },
};

function encodeGdsReal8(val) {
  const out = new Uint8Array(8);
  if (val === 0) return out;
  let v = val;
  let sign = 0;
  if (v < 0) {
    sign = 0x80;
    v = -v;
  }
  let exp = 0;
  while (v >= 1) {
    v /= 16;
    exp++;
  }
  while (v < 1 / 16) {
    v *= 16;
    exp--;
  }
  out[0] = sign | ((exp + 64) & 0x7f);
  for (let i = 1; i < 8; i++) {
    v *= 256;
    const b = Math.floor(v);
    out[i] = b & 0xff;
    v -= b;
  }
  return out;
}

function makeRec(type, payload) {
  const len = 4 + (payload ? payload.length : 0);
  const u8 = new Uint8Array(len);
  u8[0] = (len >> 8) & 0xff;
  u8[1] = len & 0xff;
  u8[2] = (type >> 8) & 0xff;
  u8[3] = type & 0xff;
  if (payload) u8.set(payload, 4);
  return u8;
}

function recInt16(type, vals) {
  const p = new Uint8Array(vals.length * 2);
  const dv = new DataView(p.buffer);
  for (let i = 0; i < vals.length; i++) dv.setInt16(i * 2, vals[i], false);
  return makeRec(type, p);
}

function recStr(type, str) {
  const len = str.length + (str.length % 2);
  const p = new Uint8Array(len);
  for (let i = 0; i < str.length; i++) p[i] = str.charCodeAt(i) & 0x7f;
  return makeRec(type, p);
}

function recXY(pts) {
  const p = new Uint8Array(pts.length * 4);
  const dv = new DataView(p.buffer);
  for (let i = 0; i < pts.length; i++) dv.setInt32(i * 4, Math.round(pts[i]), false);
  return makeRec(0x1003, p);
}

function pushBoundary(recs, layer, dt, ptsUm) {
  const xy = [];
  for (let i = 0; i < ptsUm.length; i++) {
    xy.push(Math.round(ptsUm[i] * 1000));
  }
  xy.push(xy[0], xy[1]);
  recs.push(makeRec(0x0800));
  recs.push(recInt16(0x0d02, [layer]));
  recs.push(recInt16(0x0e02, [dt]));
  recs.push(recXY(xy));
  recs.push(makeRec(0x1100));
}

function pushRect(recs, layer, dt, x0, y0, x1, y1) {
  pushBoundary(recs, layer, dt, [x0, y0, x1, y0, x1, y1, x0, y1]);
}

function pushArcStrip(recs, layer, dt, cx, cy, rIn, rOut, a0, a1, segs) {
  const pts = [];
  for (let i = 0; i <= segs; i++) {
    const a = a0 + ((a1 - a0) * i) / segs;
    pts.push(cx + Math.cos(a) * rOut, cy + Math.sin(a) * rOut);
  }
  for (let i = segs; i >= 0; i--) {
    const a = a0 + ((a1 - a0) * i) / segs;
    pts.push(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
  }
  pushBoundary(recs, layer, dt, pts);
}

/**
 * 构建示例硅光微环调制器 GDSII Buffer（单位 1 nm，总尺寸约 70 × 30 µm）
 */
function createDemoRingModulatorGds() {
  const recs = [];
  recs.push(recInt16(0x0002, [600])); // HEADER
  recs.push(recInt16(0x0102, [2026, 12, 6, 12, 0, 0, 2026, 12, 6, 12, 0, 0])); // BGNLIB
  recs.push(recStr(0x0206, 'SOI_RING_DEMO')); // LIBNAME
  const units = new Uint8Array(16);
  units.set(encodeGdsReal8(1e-3), 0); // user unit = 1 µm
  units.set(encodeGdsReal8(1e-9), 8); // db unit = 1 nm
  recs.push(makeRec(0x0305, units));

  recs.push(recInt16(0x0502, [2026, 12, 6, 12, 0, 0, 2026, 12, 6, 12, 0, 0])); // BGNSTR
  recs.push(recStr(0x0606, 'RING_MODULATOR')); // STRNAME

  // Layer 1/0: Si 浅刻蚀 Slab (Z = 0.00–0.09 µm)
  pushRect(recs, 1, 0, -20, -14, 20, 14);

  // Layer 2/0: Si 220nm 波导芯层 (Z = 0.00–0.22 µm)
  pushRect(recs, 2, 0, -30, -11.4, 30, -10.8); // Bus 直波导
  pushRect(recs, 2, 0, -30, 10.8, 30, 11.4); // Drop 直波导
  pushArcStrip(recs, 2, 0, 0, 0, 9.6, 10.35, 0, Math.PI, 28);
  pushArcStrip(recs, 2, 0, 0, 0, 9.6, 10.35, Math.PI, Math.PI * 2, 28);
  for (let i = 0; i < 4; i++) {
    const gx = -30 - i * 1.4;
    pushRect(recs, 2, 0, gx - 0.7, -12.6, gx, -9.6);
    pushRect(recs, 2, 0, -gx, 9.6, -gx + 0.7, 12.6);
  }

  // Layer 10/0: TiN 弧形加热器 + 左右引出端子 (Z = 1.00–1.14 µm，与波导绝缘间距 0.78 µm)
  pushArcStrip(recs, 10, 0, 0, 0, 9.3, 10.65, Math.PI * 0.16, Math.PI * 0.84, 24);
  pushRect(recs, 10, 0, -13.5, 4.1, -8.0, 5.5); // 左端子（包住弧段左端）
  pushRect(recs, 10, 0, 8.0, 4.1, 13.5, 5.5); // 右端子（包住弧段右端）

  // Layer 15/0: 导电过孔 Via1 (Z = 1.14–1.50 µm，紧贴 TiN 顶面与 M1 底面)
  pushRect(recs, 15, 0, -13.0, 4.35, -11.8, 5.25);
  pushRect(recs, 15, 0, -11.2, 4.35, -10.0, 5.25);
  pushRect(recs, 15, 0, 10.0, 4.35, 11.2, 5.25);
  pushRect(recs, 15, 0, 11.8, 4.35, 13.0, 5.25);

  // Layer 20/0: 金属互连 M1 (Z = 1.50–1.95 µm，左右独立走线，无旁路短接)
  pushRect(recs, 20, 0, -23.5, 3.6, -9.6, 6.0);
  pushRect(recs, 20, 0, 9.6, 3.6, 23.5, 6.0);

  // Layer 25/0: 导电过孔 Via2 (Z = 1.95–2.30 µm，紧贴 M1 顶面与 Pad 底面)
  pushRect(recs, 25, 0, -22.8, 4.0, -21.2, 5.6);
  pushRect(recs, 25, 0, -20.6, 4.0, -19.4, 5.6);
  pushRect(recs, 25, 0, 19.4, 4.0, 20.6, 5.6);
  pushRect(recs, 25, 0, 21.2, 4.0, 22.8, 5.6);

  // Layer 30/0: 顶层金焊盘 Pad (Z = 2.30–2.95 µm)
  pushRect(recs, 30, 0, -30, -2, -19, 11);
  pushRect(recs, 30, 0, 19, -2, 30, 11);

  recs.push(makeRec(0x0700)); // ENDSTR
  recs.push(makeRec(0x0400)); // ENDLIB

  let total = 0;
  for (let i = 0; i < recs.length; i++) total += recs[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < recs.length; i++) {
    out.set(recs[i], off);
    off += recs[i].length;
  }
  return out;
}

module.exports = {
  DEMO_SOI_LAYER_MAP,
  createDemoRingModulatorGds,
};
