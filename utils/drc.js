/**
 * 轻量化异步 DRC 检查引擎
 *
 * 支持 5 类常用版图工艺规则：
 *   1. minWidth   最小线宽（同层图形窄颈/细线检查）
 *   2. minSpace   最小间距（同层相邻图形净空检查，贴合/重叠视为连通不误报）
 *   3. acuteAngle 尖角检查（多边形锐角顶点与锐角缺口检查，自动避开孔洞桥接线）
 *   4. overlap    指定层重叠（两指定图层发生实质面积重叠检查）
 *   5. wgBreak    波导断点检测（断口间隙、错位搭接、端面未接通目标检查，自动排除耦合器侧壁/圆孔/焊盘）
 *
 * 性能与防卡死设计：
 *   - 零顶点池拷贝，直接复用 scene.coords / layer.o / layer.n / layer.bb；
 *   - 均匀空间哈希网格（Uniform Grid）加速间距与层重叠近邻检索，避免 O(N^2)；
 *   - 全程时间片分帧执行（默认每片 14ms 让出主线程），实时上报阶段、进度与已发现问题数，支持随时取消；
 *   - 支持「当前视野」与「全版图」两种范围及错误上限保护，确保超大版图不卡死、不 OOM。
 */

const RULE_TYPES = {
  WIDTH: 'width',
  SPACE: 'space',
  ANGLE: 'angle',
  OVERLAP: 'overlap',
  BREAK: 'break',
};

const DEFAULT_CONFIG = {
  scope: 'viewport', // 'viewport' | 'all'
  targetLayerIndex: -1, // -1 表示全部可见层，>=0 表示指定单层
  enableWidth: true,
  minWidthUm: 0.2,
  enableSpace: true,
  minSpaceUm: 0.2,
  enableAngle: true,
  minAngleDeg: 45,
  enableOverlap: false,
  overlapLayerA: 0,
  overlapLayerB: 1,
  enableBreak: false,
  breakMaxGapUm: 1.0,
  breakMaxWidthUm: 4.0,
  maxErrors: 300,
};

const PRESETS = [
  { id: 'si_photonics', label: '硅光 0.2μm', minWidthUm: 0.2, minSpaceUm: 0.2, minAngleDeg: 45, breakMaxGapUm: 1 },
  { id: 'mems', label: 'MEMS 2μm', minWidthUm: 2, minSpaceUm: 2, minAngleDeg: 45, breakMaxGapUm: 5 },
  { id: 'pcb', label: '封装/PCB 20μm', minWidthUm: 20, minSpaceUm: 20, minAngleDeg: 45, breakMaxGapUm: 50 },
];

const RAD_TO_DEG = 180 / Math.PI;
const MAX_POLY_CELLS = 64;

function formatUm(um) {
  if (!isFinite(um) || um < 0) return '0 μm';
  const clean = (v) => v.toFixed(3).replace(/\.?0+$/, '');
  if (um >= 1000) return clean(um / 1000) + ' mm';
  if (um >= 1) return clean(um) + ' μm';
  const nm = um * 1000;
  if (nm >= 1) return (nm >= 100 ? Math.round(nm) : Number(nm.toFixed(1))) + ' nm';
  return (nm * 1000).toFixed(0) + ' pm';
}

function bbDist2(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  let dx = 0;
  if (ax1 < bx0) dx = bx0 - ax1;
  else if (bx1 < ax0) dx = ax0 - bx1;
  let dy = 0;
  if (ay1 < by0) dy = by0 - ay1;
  else if (by1 < ay0) dy = ay0 - by1;
  return dx * dx + dy * dy;
}

function isAxisAlignedRect(coords, off, n, eps) {
  let m = n;
  if (m >= 2) {
    const x0 = coords[off];
    const y0 = coords[off + 1];
    const xl = coords[off + (m - 1) * 2];
    const yl = coords[off + (m - 1) * 2 + 1];
    if (Math.abs(x0 - xl) <= eps && Math.abs(y0 - yl) <= eps) m--;
  }
  if (m !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) & 3;
    const dx = Math.abs(coords[off + j * 2] - coords[off + i * 2]);
    const dy = Math.abs(coords[off + j * 2 + 1] - coords[off + i * 2 + 1]);
    if (dx > eps && dy > eps) return false;
  }
  return true;
}

// 点到线段的最近点及距离平方
function pointToSegClosest(px, py, ax, ay, bx, by, out) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 1e-18) {
    t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  out.cx = cx;
  out.cy = cy;
  return ex * ex + ey * ey;
}

function orient2d(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(ax, ay, bx, by, px, py, eps) {
  return (
    px >= Math.min(ax, bx) - eps &&
    px <= Math.max(ax, bx) + eps &&
    py >= Math.min(ay, by) - eps &&
    py <= Math.max(ay, by) + eps
  );
}

// 线段是否相交（含端点接触）
function segsIntersect(ax, ay, bx, by, cx, cy, dx, dy, eps) {
  if (
    Math.max(ax, bx) < Math.min(cx, dx) - eps ||
    Math.max(cx, dx) < Math.min(ax, bx) - eps ||
    Math.max(ay, by) < Math.min(cy, dy) - eps ||
    Math.max(cy, dy) < Math.min(ay, by) - eps
  ) {
    return false;
  }
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  if (Math.abs(o1) <= eps && onSegment(ax, ay, bx, by, cx, cy, eps)) return true;
  if (Math.abs(o2) <= eps && onSegment(ax, ay, bx, by, dx, dy, eps)) return true;
  if (Math.abs(o3) <= eps && onSegment(cx, cy, dx, dy, ax, ay, eps)) return true;
  if (Math.abs(o4) <= eps && onSegment(cx, cy, dx, dy, bx, by, eps)) return true;
  return false;
}

// 线段严格交叉（仅穿越内部，用于层重叠判定）
function segsProperCross(ax, ay, bx, by, cx, cy, dx, dy, eps) {
  if (
    Math.max(ax, bx) <= Math.min(cx, dx) + eps ||
    Math.max(cx, dx) <= Math.min(ax, bx) + eps ||
    Math.max(ay, by) <= Math.min(cy, dy) + eps ||
    Math.max(cy, dy) <= Math.min(ay, by) + eps
  ) {
    return false;
  }
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  return (
    ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
    ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
  );
}

const _ptTmp = { cx: 0, cy: 0 };

// 两线段最近点对与距离平方；若相交返回 0
function segSegClosest(ax, ay, bx, by, cx, cy, dx, dy, eps, out) {
  if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy, eps)) {
    out.p1x = (ax + bx + cx + dx) * 0.25;
    out.p1y = (ay + by + cy + dy) * 0.25;
    out.p2x = out.p1x;
    out.p2y = out.p1y;
    return 0;
  }
  let best = pointToSegClosest(ax, ay, cx, cy, dx, dy, _ptTmp);
  out.p1x = ax;
  out.p1y = ay;
  out.p2x = _ptTmp.cx;
  out.p2y = _ptTmp.cy;

  let d = pointToSegClosest(bx, by, cx, cy, dx, dy, _ptTmp);
  if (d < best) {
    best = d;
    out.p1x = bx;
    out.p1y = by;
    out.p2x = _ptTmp.cx;
    out.p2y = _ptTmp.cy;
  }

  d = pointToSegClosest(cx, cy, ax, ay, bx, by, _ptTmp);
  if (d < best) {
    best = d;
    out.p1x = _ptTmp.cx;
    out.p1y = _ptTmp.cy;
    out.p2x = cx;
    out.p2y = cy;
  }

  d = pointToSegClosest(dx, dy, ax, ay, bx, by, _ptTmp);
  if (d < best) {
    best = d;
    out.p1x = _ptTmp.cx;
    out.p1y = _ptTmp.cy;
    out.p2x = dx;
    out.p2y = dy;
  }

  // 近平行对边：将最近点对取在两线段投影重叠区中点，避免落在端角或视野边界外
  if (best > 0) {
    const abx = bx - ax;
    const aby = by - ay;
    const cdx = dx - cx;
    const cdy = dy - cy;
    const lenA2 = abx * abx + aby * aby;
    const lenB2 = cdx * cdx + cdy * cdy;
    if (lenA2 > 0 && lenB2 > 0) {
      const cross = abx * cdy - aby * cdx;
      if (cross * cross <= 1e-6 * lenA2 * lenB2) {
        const tc = ((cx - ax) * abx + (cy - ay) * aby) / lenA2;
        const td = ((dx - ax) * abx + (dy - ay) * aby) / lenA2;
        const lo = Math.max(0, tc < td ? tc : td);
        const hi = Math.min(1, tc > td ? tc : td);
        if (hi > lo + 1e-6) {
          const tm = (lo + hi) * 0.5;
          const mx = ax + tm * abx;
          const my = ay + tm * aby;
          const dMid = pointToSegClosest(mx, my, cx, cy, dx, dy, _ptTmp);
          if (dMid <= best * (1 + 1e-5) + eps * eps) {
            out.p1x = mx;
            out.p1y = my;
            out.p2x = _ptTmp.cx;
            out.p2y = _ptTmp.cy;
            return dMid;
          }
        }
      }
    }
  }
  return best;
}

// Liang-Barsky 线段矩形裁剪（无临时数组分配，视野模式下用于裁剪穿越视口的长边）
const _clipTmpA = { ax: 0, ay: 0, bx: 0, by: 0 };
const _clipTmpB = { ax: 0, ay: 0, bx: 0, by: 0 };
function clipSegToBox(ax, ay, bx, by, x0, y0, x1, y1, out) {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  if (dx === 0) {
    if (ax < x0 || ax > x1) return false;
  } else {
    let r = (x0 - ax) / dx;
    let r2 = (x1 - ax) / dx;
    if (r > r2) {
      const tmp = r;
      r = r2;
      r2 = tmp;
    }
    if (r > t0) t0 = r;
    if (r2 < t1) t1 = r2;
    if (t0 > t1) return false;
  }
  if (dy === 0) {
    if (ay < y0 || ay > y1) return false;
  } else {
    let r = (y0 - ay) / dy;
    let r2 = (y1 - ay) / dy;
    if (r > r2) {
      const tmp = r;
      r = r2;
      r2 = tmp;
    }
    if (r > t0) t0 = r;
    if (r2 < t1) t1 = r2;
    if (t0 > t1) return false;
  }
  out.ax = ax + t0 * dx;
  out.ay = ay + t0 * dy;
  out.bx = ax + t1 * dx;
  out.by = ay + t1 * dy;
  return true;
}

// 射线法判断点是否在多边形严格内部（边界上返回 false）
function pointStrictlyInPoly(px, py, coords, off, n, eps) {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = coords[off + i * 2];
    const yi = coords[off + i * 2 + 1];
    const xj = coords[off + j * 2];
    const yj = coords[off + j * 2 + 1];
    // 点落在线段边界上视为非严格内部
    if (
      Math.abs(orient2d(xi, yi, xj, yj, px, py)) <= eps * (Math.abs(xj - xi) + Math.abs(yj - yi) + 1) &&
      onSegment(xi, yi, xj, yj, px, py, eps)
    ) {
      return false;
    }
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// 判断点是否在多边形内（含容差）
function pointInPoly(px, py, coords, off, n) {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = coords[off + i * 2];
    const yi = coords[off + i * 2 + 1];
    const xj = coords[off + j * 2];
    const yj = coords[off + j * 2 + 1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// 获取多边形实际有效顶点数（去除末尾与首点重合的闭合点）
function effectiveVertCount(coords, off, n, eps) {
  let m = n;
  while (m > 3) {
    const x0 = coords[off];
    const y0 = coords[off + 1];
    const xl = coords[off + (m - 1) * 2];
    const yl = coords[off + (m - 1) * 2 + 1];
    if (Math.abs(x0 - xl) <= eps && Math.abs(y0 - yl) <= eps) m--;
    else break;
  }
  return m;
}

// 提取多边形去除 GDSII 孔洞往返接缝（含等长、不等长及被切分的共线反向桥接边）后的物理真实边界线段
// 使用相对包围盒的局部直线距离与自适应 Float32 ULP 容差，避免 15mm+ 大芯片远端坐标溢出或 1~2nm 单精度量化导致接缝消去失败
function extractPhysicalSegments(coords, off, n, eps, highPrecision, bx0, by0) {
  // 4~5 顶点简单多边形不可能包含往返孔洞桥接边，直接跳过分桶与 atan2
  if (n < 6) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      const ax = coords[off + i * 2];
      const ay = coords[off + i * 2 + 1];
      const bx = coords[off + i2 * 2];
      const by = coords[off + i2 * 2 + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len <= eps) continue;
      out.push({
        ax,
        ay,
        bx,
        by,
        ux: dx / len,
        uy: dy / len,
        len,
        x0: ax < bx ? ax : bx,
        x1: ax > bx ? ax : bx,
        y0: ay < by ? ay : by,
        y1: ay > by ? ay : by,
        origIdx: i,
      });
    }
    return out;
  }

  const refX = isFinite(bx0) ? bx0 : coords[off] || 0;
  const refY = isFinite(by0) ? by0 : coords[off + 1] || 0;
  const coordMag = Math.max(Math.abs(refX), Math.abs(refY), 1);
  const f32Ulp = highPrecision === false ? coordMag * 1.1920929e-7 : 0;
  const lineTol = Math.max(eps * 20, 1e-3, f32Ulp * 2.5);
  const distInvStep = 1 / Math.max(lineTol, 0.05);
  const ANG_SCALE = 1000;
  const ANG_PI = Math.round(Math.PI * ANG_SCALE);
  const ANG_HALF_PI = ANG_PI >> 1;

  const rawSegs = [];
  for (let i = 0; i < n; i++) {
    const i2 = (i + 1) % n;
    const ax = coords[off + i * 2];
    const ay = coords[off + i * 2 + 1];
    const bx = coords[off + i2 * 2];
    const by = coords[off + i2 * 2 + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len <= eps) continue;
    const ux = dx / len;
    const uy = dy / len;
    // 规范方向映射到 [0, PI)，确保竖直边 (PI/2) 附近连续不跳变；水平/竖直边跳过 atan2 加速
    const flipped = uy < -1e-6 || (Math.abs(uy) <= 1e-6 && ux < 0);
    const cux = flipped ? -ux : ux;
    const cuy = flipped ? -uy : uy;
    let qAng;
    if (Math.abs(cuy) <= 1e-7) {
      qAng = 0;
    } else if (Math.abs(cux) <= 1e-7) {
      qAng = ANG_HALF_PI;
    } else {
      let ang = Math.atan2(cuy, cux);
      if (ang < 0) ang += Math.PI;
      if (ang >= Math.PI) ang -= Math.PI;
      qAng = Math.round(ang * ANG_SCALE);
      if (qAng >= ANG_PI) qAng = 0;
    }
    const lineDist = (ax - refX) * -cuy + (ay - refY) * cux;
    rawSegs.push({
      ax,
      ay,
      bx,
      by,
      ux,
      uy,
      len,
      cux,
      cuy,
      sign: flipped ? -1 : 1,
      lineDist,
      qAng,
      qDist: Math.round(lineDist * distInvStep),
      origIdx: i,
    });
  }

  const m = rawSegs.length;
  if (m < 6) {
    return rawSegs.map((s) => ({
      ax: s.ax,
      ay: s.ay,
      bx: s.bx,
      by: s.by,
      ux: s.ux,
      uy: s.uy,
      len: s.len,
      x0: s.ax < s.bx ? s.ax : s.bx,
      x1: s.ax > s.bx ? s.ax : s.bx,
      y0: s.ay < s.by ? s.ay : s.by,
      y1: s.ay > s.by ? s.ay : s.by,
      origIdx: s.origIdx,
    }));
  }

  // 按规范直线分桶，O(n) 快速定位可能存在共线反向重叠的接缝对（使用紧凑数值键避免大量字符串分配）
  const DIST_STRIDE = 4194304; // 2^22，单个多边形局部 qDist 远小于此跨度（若超范围自动退回字符串键）
  const DIST_BIAS = 2097152;
  let useNumKey = true;
  for (let i = 0; i < m; i++) {
    const qd = rawSegs[i].qDist;
    if (qd <= -2000000 || qd >= 2000000) {
      useNumKey = false;
      break;
    }
  }
  const makeKey = useNumKey ? (qa, qd) => qa * DIST_STRIDE + (qd + DIST_BIAS) : (qa, qd) => qa + ':' + qd;

  const posBuckets = new Map();
  const negBuckets = new Map();
  for (let i = 0; i < m; i++) {
    const s = rawSegs[i];
    const map = s.sign > 0 ? posBuckets : negBuckets;
    const key = makeKey(s.qAng, s.qDist);
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(i);
  }

  const out = [];
  const cuts = [];

  for (let i = 0; i < m; i++) {
    const s = rawSegs[i];
    const oppMap = s.sign > 0 ? negBuckets : posBuckets;
    cuts.length = 0;

    if (oppMap.size > 0) {
      for (let da = -1; da <= 1; da++) {
        let qa = s.qAng + da;
        let flipDist = false;
        if (qa < 0) {
          qa += ANG_PI;
          flipDist = true;
        } else if (qa >= ANG_PI) {
          qa -= ANG_PI;
          flipDist = true;
        }
        const qdCenter = flipDist ? -s.qDist : s.qDist;
        for (let dd = -1; dd <= 1; dd++) {
          const bucket = oppMap.get(makeKey(qa, qdCenter + dd));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const o = rawSegs[bucket[b]];
            if (s.ux * o.ux + s.uy * o.uy > -0.9999) continue;
            const perp = Math.abs((o.ax - s.ax) * s.uy - (o.ay - s.ay) * s.ux);
            if (perp > lineTol) continue;
            const t0 = (o.ax - s.ax) * s.ux + (o.ay - s.ay) * s.uy;
            const t1 = (o.bx - s.ax) * s.ux + (o.by - s.ay) * s.uy;
            const lo = Math.max(0, Math.min(t0, t1));
            const hi = Math.min(s.len, Math.max(t0, t1));
            if (hi - lo > lineTol) cuts.push([lo, hi]);
          }
        }
      }
    }

    if (!cuts.length) {
      out.push({
        ax: s.ax,
        ay: s.ay,
        bx: s.bx,
        by: s.by,
        ux: s.ux,
        uy: s.uy,
        len: s.len,
        x0: s.ax < s.bx ? s.ax : s.bx,
        x1: s.ax > s.bx ? s.ax : s.bx,
        y0: s.ay < s.by ? s.ay : s.by,
        y1: s.ay > s.by ? s.ay : s.by,
        origIdx: s.origIdx,
      });
      continue;
    }

    cuts.sort((a, b) => a[0] - b[0]);
    let cur = 0;
    for (let c = 0; c < cuts.length; c++) {
      if (cuts[c][0] > cur + lineTol) {
        const sax = s.ax + s.ux * cur;
        const say = s.ay + s.uy * cur;
        const sbx = s.ax + s.ux * cuts[c][0];
        const sby = s.ay + s.uy * cuts[c][0];
        out.push({
          ax: sax,
          ay: say,
          bx: sbx,
          by: sby,
          ux: s.ux,
          uy: s.uy,
          len: cuts[c][0] - cur,
          x0: sax < sbx ? sax : sbx,
          x1: sax > sbx ? sax : sbx,
          y0: say < sby ? say : sby,
          y1: say > sby ? say : sby,
          origIdx: s.origIdx,
        });
      }
      if (cuts[c][1] > cur) cur = cuts[c][1];
    }
    if (s.len > cur + lineTol) {
      const sax = s.ax + s.ux * cur;
      const say = s.ay + s.uy * cur;
      const sbx = s.ax + s.ux * s.len;
      const sby = s.ay + s.uy * s.len;
      out.push({
        ax: sax,
        ay: say,
        bx: sbx,
        by: sby,
        ux: s.ux,
        uy: s.uy,
        len: s.len - cur,
        x0: sax < sbx ? sax : sbx,
        x1: sax > sbx ? sax : sbx,
        y0: say < sby ? say : sby,
        y1: say > sby ? say : sby,
        origIdx: s.origIdx,
      });
    }
  }
  return out;
}

// 水平扫描线 y = ym 与多边形相交产生的实心 x 区间 [x0, x1, ...]
function polyHorizontalIntervals(coords, off, n, ym, out) {
  const xs = [];
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const yi = coords[off + i * 2 + 1];
    const yj = coords[off + j * 2 + 1];
    if ((yi > ym) !== (yj > ym)) {
      const xi = coords[off + i * 2];
      const xj = coords[off + j * 2];
      xs.push(xi + ((ym - yi) / (yj - yi)) * (xj - xi));
    }
  }
  if (xs.length < 2) return;
  xs.sort((a, b) => a - b);
  for (let i = 0; i + 1 < xs.length; i += 2) {
    out.push(xs[i], xs[i + 1]);
  }
}

// 任意方向射线 L(t) = (ox, oy) + t * (ux, uy) 与多边形相交产生的实心 1D 区间 [t0, t1]
function polyLineIntervals1D(coords, off, n, ox, oy, ux, uy, yShift, out) {
  const vx = -uy;
  const vy = ux;
  const ts = [];
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const dxI = coords[off + i * 2] - ox;
    const dyI = coords[off + i * 2 + 1] - oy;
    const dxJ = coords[off + j * 2] - ox;
    const dyJ = coords[off + j * 2 + 1] - oy;
    const yi = dxI * vx + dyI * vy - yShift;
    const yj = dxJ * vx + dyJ * vy - yShift;
    if ((yi > 0) !== (yj > 0)) {
      const xi = dxI * ux + dyI * uy;
      const xj = dxJ * ux + dyJ * uy;
      ts.push(xi + ((0 - yi) / (yj - yi)) * (xj - xi));
    }
  }
  if (ts.length < 2) return;
  ts.sort((a, b) => a - b);
  for (let i = 0; i + 1 < ts.length; i += 2) {
    out.push(ts[i], ts[i + 1]);
  }
}

// 沿线段 p1 -> p2 计算同层贴合/重叠邻接多边形并集后的真实物理线宽
// 自适应局部 Float32 ULP 与 1 db 网格取整微缝，避免 15mm+ 大芯片远端量化或阵列取整把整片材料拆成半宽误报
function measureMergedSpanWidth(p1x, p1y, p2x, p2y, coords, layer, selfPi, neighborPis, eps, highPrecision, minW, earlyStopMaxW) {
  const dx = p2x - p1x;
  const dy = p2y - p1y;
  const d = Math.hypot(dx, dy);
  if (d <= eps) return { width: d, p1x, p1y, p2x, p2y };
  const ux = dx / d;
  const uy = dy / d;
  const vx = -uy;
  const vy = ux;
  const o = layer.o;
  const nArr = layer.n;
  const bb = layer.bb;

  const coordMag = Math.max(Math.abs(p1x), Math.abs(p1y), Math.abs(p2x), Math.abs(p2y), 1);
  const f32Ulp = highPrecision === false ? coordMag * 1.1920929e-7 : 0;
  // 双精度下仅吸收不超过 minW 2% 且 <= 1.05 db 的整格取整微缝；单精度下按局部 2.5 ULP 吸收量化裂纹
  const gridCrackTol = highPrecision === false ? f32Ulp * 2.5 : Math.min(1.05, (minW || 0) * 0.02);
  const shiftStep = Math.max(eps * 10, 0.02, f32Ulp * 1.5);
  const shifts = [0, shiftStep, -shiftStep];
  const mergeTol = Math.max(eps * 20, 0.05, gridCrackTol);
  const bandTol = shiftStep + eps * 2;

  // 在 3 偏移循环外一次性做截面法向包围盒预筛与有效顶点数缓存，跳过 ~90% 不与切线相交的邻域图元
  const selfOff = o[selfPi] * 2;
  const nSelf = effectiveVertCount(coords, selfOff, nArr[selfPi], eps);
  const activeOffs = [];
  const activeNs = [];
  if (neighborPis && neighborPis.length) {
    for (let k = 0; k < neighborPis.length; k++) {
      const pi = neighborPis[k];
      if (bb) {
        const p4 = pi * 4;
        const x0 = bb[p4];
        const y0 = bb[p4 + 1];
        const x1 = bb[p4 + 2];
        const y1 = bb[p4 + 3];
        const minV = (vx >= 0 ? x0 - p1x : x1 - p1x) * vx + (vy >= 0 ? y0 - p1y : y1 - p1y) * vy;
        const maxV = (vx >= 0 ? x1 - p1x : x0 - p1x) * vx + (vy >= 0 ? y1 - p1y : y0 - p1y) * vy;
        if (minV > bandTol || maxV < -bandTol) continue;
      }
      const offK = o[pi] * 2;
      activeOffs.push(offK);
      activeNs.push(effectiveVertCount(coords, offK, nArr[pi], eps));
    }
  }

  let bestSpan = null;
  const raw = [];
  for (let s = 0; s < shifts.length; s++) {
    raw.length = 0;
    polyLineIntervals1D(coords, selfOff, nSelf, p1x, p1y, ux, uy, shifts[s], raw);
    for (let k = 0; k < activeOffs.length; k++) {
      polyLineIntervals1D(coords, activeOffs[k], activeNs[k], p1x, p1y, ux, uy, shifts[s], raw);
    }
    if (raw.length < 2) continue;
    const pairs = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (raw[i + 1] - raw[i] > eps * 0.5) pairs.push([raw[i], raw[i + 1]]);
    }
    if (!pairs.length) continue;
    pairs.sort((a, b) => a[0] - b[0]);
    const merged = [pairs[0]];
    for (let i = 1; i < pairs.length; i++) {
      const last = merged[merged.length - 1];
      if (pairs[i][0] <= last[1] + mergeTol) {
        if (pairs[i][1] > last[1]) last[1] = pairs[i][1];
      } else {
        merged.push(pairs[i]);
      }
    }
    const midT = d * 0.5;
    for (let i = 0; i < merged.length; i++) {
      if (merged[i][0] <= midT + mergeTol && merged[i][1] >= midT - mergeTol) {
        const w = merged[i][1] - merged[i][0];
        if (!bestSpan || w > bestSpan.width) {
          bestSpan = {
            width: w,
            p1x: p1x + ux * merged[i][0],
            p1y: p1y + uy * merged[i][0],
            p2x: p1x + ux * merged[i][1],
            p2y: p1y + uy * merged[i][1],
          };
          if (earlyStopMaxW > 0 && w > earlyStopMaxW) return bestSpan;
        }
        break;
      }
    }
  }
  return bestSpan || { width: d, p1x, p1y, p2x, p2y };
}

function pointInViewBox(px, py, vb, pad) {
  if (!vb) return true;
  const m = pad || 0;
  return px >= vb.x0 - m && px <= vb.x1 + m && py >= vb.y0 - m && py <= vb.y1 + m;
}

// 单多边形最小线宽检查（支持传入同层邻接图元以排除共边拼接导致的假细线，支持按 viewBox 严格限定视野内）
function checkPolyMinWidth(coords, off, rawN, bx0, by0, bx1, by1, minW, eps, layer, selfPi, neighborPis, highPrecision, viewBox) {
  const n = effectiveVertCount(coords, off, rawN, eps);
  if (n < 3) return null;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= eps || bh <= eps) return null;
  const hasNeighbors = !!(layer && neighborPis && neighborPis.length > 0);

  const refineWithNeighbors = (hit, forceCheckSelf) => {
    if (!hit) return null;
    if (!hasNeighbors && !forceCheckSelf) return hit;
    if (!layer) return hit;
    const res = measureMergedSpanWidth(
      hit.p1x,
      hit.p1y,
      hit.p2x,
      hit.p2y,
      coords,
      layer,
      selfPi,
      neighborPis || [],
      eps,
      highPrecision,
      minW
    );
    if (res.width >= minW - eps) return null;
    const pad = Math.max(res.width * 1.5, minW);
    return {
      measured: res.width,
      p1x: res.p1x,
      p1y: res.p1y,
      p2x: res.p2x,
      p2y: res.p2y,
      x0: Math.min(res.p1x, res.p2x) - pad,
      y0: Math.min(res.p1y, res.p2y) - pad,
      x1: Math.max(res.p1x, res.p2x) + pad,
      y1: Math.max(res.p1y, res.p2y) + pad,
    };
  };

  // 1) 正交矩形快路径（占常规版图绝大多数；视野模式下将标记与截面落在当前可见交集段内）
  if (isAxisAlignedRect(coords, off, rawN, eps)) {
    const w = bw < bh ? bw : bh;
    if (w < minW - eps) {
      const vx0 = viewBox ? Math.max(bx0, viewBox.x0) : bx0;
      const vx1 = viewBox ? Math.min(bx1, viewBox.x1) : bx1;
      const vy0 = viewBox ? Math.max(by0, viewBox.y0) : by0;
      const vy1 = viewBox ? Math.min(by1, viewBox.y1) : by1;
      if (viewBox && (vx1 < vx0 - eps || vy1 < vy0 - eps)) return null;
      if (viewBox && (vx0 > vx1 + eps || vy0 > vy1 + eps)) return null;
      const spanX0 = vx0 <= vx1 ? vx0 : bx0;
      const spanX1 = vx0 <= vx1 ? vx1 : bx1;
      const spanY0 = vy0 <= vy1 ? vy0 : by0;
      const spanY1 = vy0 <= vy1 ? vy1 : by1;
      if (!hasNeighbors) {
        const cx = (spanX0 + spanX1) * 0.5;
        const cy = (spanY0 + spanY1) * 0.5;
        const pad = Math.max(w * 1.5, minW);
        if (bw <= bh) {
          const mx = (bx0 + bx1) * 0.5;
          if (viewBox && !pointInViewBox(mx, cy, viewBox, eps)) return null;
          return { measured: w, p1x: bx0, p1y: cy, p2x: bx1, p2y: cy, x0: bx0 - pad, y0: cy - pad, x1: bx1 + pad, y1: cy + pad };
        }
        const my = (by0 + by1) * 0.5;
        if (viewBox && !pointInViewBox(cx, my, viewBox, eps)) return null;
        return { measured: w, p1x: cx, p1y: by0, p2x: cx, p2y: by1, x0: cx - pad, y0: by0 - pad, x1: cx + pad, y1: by1 + pad };
      }
      // 有同层邻接图元时，沿当前可见长轴段多截面检测
      const fracs = [0.5, 0.2, 0.8];
      let worst = null;
      for (let f = 0; f < fracs.length; f++) {
        const t = fracs[f];
        const cand =
          bw <= bh
            ? { measured: w, p1x: bx0, p1y: spanY0 + (spanY1 - spanY0) * t, p2x: bx1, p2y: spanY0 + (spanY1 - spanY0) * t }
            : { measured: w, p1x: spanX0 + (spanX1 - spanX0) * t, p1y: by0, p2x: spanX0 + (spanX1 - spanX0) * t, p2y: by1 };
        const checked = refineWithNeighbors(cand);
        if (checked && (!worst || checked.measured < worst.measured)) {
          const cmx = (checked.p1x + checked.p2x) * 0.5;
          const cmy = (checked.p1y + checked.p2y) * 0.5;
          if (!viewBox || pointInViewBox(cmx, cmy, viewBox, eps)) worst = checked;
        }
      }
      return worst;
    }
    return null;
  }

  // 2) 整体包络已经小于最小线宽
  if (bw < minW - eps && bh < minW - eps) {
    const cx = (bx0 + bx1) * 0.5;
    const cy = (by0 + by1) * 0.5;
    if (viewBox && !pointInViewBox(cx, cy, viewBox, 0)) return null;
    const w = bw < bh ? bw : bh;
    return refineWithNeighbors({
      measured: w,
      p1x: bw <= bh ? bx0 : cx,
      p1y: bw <= bh ? cy : by0,
      p2x: bw <= bh ? bx1 : cx,
      p2y: bw <= bh ? cy : by1,
      x0: bx0,
      y0: by0,
      x1: bx1,
      y1: by1,
    });
  }

  // 3) 任意多边形：先消去孔洞往返/不等长共线虚拟接缝边，视野模式下将边裁剪至 viewBox 后测宽（既防长边端点落在视野外，又防视野外违规遮蔽视野内）
  const allSegs = extractPhysicalSegments(coords, off, n, eps, highPrecision, bx0, by0);
  let segs = allSegs;
  if (viewBox) {
    const vx0 = viewBox.x0 - minW;
    const vy0 = viewBox.y0 - minW;
    const vx1 = viewBox.x1 + minW;
    const vy1 = viewBox.y1 + minW;
    segs = [];
    for (let i = 0; i < allSegs.length; i++) {
      const s = allSegs[i];
      if (s.x1 < vx0 || s.x0 > vx1 || s.y1 < vy0 || s.y0 > vy1) continue;
      if (!clipSegToBox(s.ax, s.ay, s.bx, s.by, vx0, vy0, vx1, vy1, _clipTmpA)) continue;
      const cax = _clipTmpA.ax;
      const cay = _clipTmpA.ay;
      const cbx = _clipTmpA.bx;
      const cby = _clipTmpA.by;
      if (Math.hypot(cbx - cax, cby - cay) <= eps) continue;
      segs.push({
        ax: cax,
        ay: cay,
        bx: cbx,
        by: cby,
        x0: cax < cbx ? cax : cbx,
        y0: cay < cby ? cay : cby,
        x1: cax > cbx ? cax : cbx,
        y1: cay > cby ? cay : cby,
        ux: s.ux,
        uy: s.uy,
        origIdx: s.origIdx,
      });
    }
  }
  const segCount = segs.length;
  if (segCount < 2) return null;
  const minW2 = minW * minW;
  const eps2 = eps * eps;
  const stride = segCount > 96 ? Math.ceil(segCount / 96) : 1;
  const out = { p1x: 0, p1y: 0, p2x: 0, p2y: 0 };
  let bestD2 = minW2;
  let bestHit = null;

  for (let i = 0; i < segCount; i += stride) {
    const sa = segs[i];
    for (let j = i + 1; j < segCount; j += stride) {
      const sb = segs[j];
      if (sa.origIdx === sb.origIdx) continue;
      if (bbDist2(sa.x0, sa.y0, sa.x1, sa.y1, sb.x0, sb.y0, sb.x1, sb.y1) >= bestD2) continue;
      // 仅对向边（夹角 > ~105°）视为图形两侧边界，避免圆弧/折角相邻离散段误报
      const dot = sa.ux * sb.ux + sa.uy * sb.uy;
      if (dot > -0.25) continue;

      const d2 = segSegClosest(sa.ax, sa.ay, sa.bx, sa.by, sb.ax, sb.ay, sb.bx, sb.by, eps, out);
      if (d2 <= eps2 || d2 >= bestD2) continue;

      const mx = (out.p1x + out.p2x) * 0.5;
      const my = (out.p1y + out.p2y) * 0.5;
      if (viewBox && !pointInViewBox(mx, my, viewBox, 0)) continue;
      if (pointInPoly(mx, my, coords, off, n)) {
        const cand = refineWithNeighbors(
          {
            measured: Math.sqrt(d2),
            p1x: out.p1x,
            p1y: out.p1y,
            p2x: out.p2x,
            p2y: out.p2y,
            x0: Math.min(out.p1x, out.p2x) - minW,
            y0: Math.min(out.p1y, out.p2y) - minW,
            x1: Math.max(out.p1x, out.p2x) + minW,
            y1: Math.max(out.p1y, out.p2y) + minW,
          },
          true
        );
        if (cand && cand.measured * cand.measured < bestD2) {
          const cmx = (cand.p1x + cand.p2x) * 0.5;
          const cmy = (cand.p1y + cand.p2y) * 0.5;
          if (!viewBox || pointInViewBox(cmx, cmy, viewBox, 0)) {
            bestD2 = cand.measured * cand.measured;
            bestHit = cand;
          }
        }
      }
    }
  }
  return bestHit;
}

// 单多边形内部窄凹槽/缺口检查（U 形、C 形、梳状结构开口间距 < minS）
function checkPolySelfNotch(coords, off, rawN, minS, eps, layer, neighborPis, highPrecision, bx0, by0, viewBox) {
  const n = effectiveVertCount(coords, off, rawN, eps);
  if (n <= 4) return null; // 三角形/四边形不含凹槽
  const allSegs = extractPhysicalSegments(coords, off, n, eps, highPrecision, bx0, by0);
  let segs = allSegs;
  if (viewBox) {
    const vx0 = viewBox.x0 - minS;
    const vy0 = viewBox.y0 - minS;
    const vx1 = viewBox.x1 + minS;
    const vy1 = viewBox.y1 + minS;
    segs = [];
    for (let i = 0; i < allSegs.length; i++) {
      const s = allSegs[i];
      if (s.x1 < vx0 || s.x0 > vx1 || s.y1 < vy0 || s.y0 > vy1) continue;
      if (!clipSegToBox(s.ax, s.ay, s.bx, s.by, vx0, vy0, vx1, vy1, _clipTmpA)) continue;
      const cax = _clipTmpA.ax;
      const cay = _clipTmpA.ay;
      const cbx = _clipTmpA.bx;
      const cby = _clipTmpA.by;
      if (Math.hypot(cbx - cax, cby - cay) <= eps) continue;
      segs.push({
        ax: cax,
        ay: cay,
        bx: cbx,
        by: cby,
        x0: cax < cbx ? cax : cbx,
        y0: cay < cby ? cay : cby,
        x1: cax > cbx ? cax : cbx,
        y1: cay > cby ? cay : cby,
        ux: s.ux,
        uy: s.uy,
        origIdx: s.origIdx,
      });
    }
  }
  const segCount = segs.length;
  if (segCount < 2) return null;
  const minS2 = minS * minS;
  const eps2 = eps * eps;
  const stride = segCount > 96 ? Math.ceil(segCount / 96) : 1;
  const out = { p1x: 0, p1y: 0, p2x: 0, p2y: 0 };
  let bestD2 = minS2;
  let bestHit = null;

  const isFilledByNeighbor = (px, py) => {
    if (!layer || !neighborPis || !neighborPis.length) return false;
    const o = layer.o;
    const nArr = layer.n;
    const bb = layer.bb;
    for (let k = 0; k < neighborPis.length; k++) {
      const pi = neighborPis[k];
      const p4 = pi * 4;
      if (px < bb[p4] - eps || px > bb[p4 + 2] + eps || py < bb[p4 + 1] - eps || py > bb[p4 + 3] + eps) continue;
      const offK = o[pi] * 2;
      if (pointInPoly(px, py, coords, offK, effectiveVertCount(coords, offK, nArr[pi], eps))) return true;
    }
    return false;
  };

  for (let i = 0; i < segCount; i += stride) {
    const sa = segs[i];
    for (let j = i + 1; j < segCount; j += stride) {
      const sb = segs[j];
      if (sa.origIdx === sb.origIdx) continue;
      if (bbDist2(sa.x0, sa.y0, sa.x1, sa.y1, sb.x0, sb.y0, sb.x1, sb.y1) >= bestD2) continue;
      const dot = sa.ux * sb.ux + sa.uy * sb.uy;
      if (dot > -0.25) continue;

      const d2 = segSegClosest(sa.ax, sa.ay, sa.bx, sa.by, sb.ax, sb.ay, sb.bx, sb.by, eps, out);
      if (d2 <= eps2 || d2 >= bestD2) continue;

      const mx = (out.p1x + out.p2x) * 0.5;
      const my = (out.p1y + out.p2y) * 0.5;
      if (viewBox && !pointInViewBox(mx, my, viewBox, 0)) continue;
      // 凹槽的特征：连线中点与四分点落在图形外部空隙，且未被同层邻接图形填平
      if (
        !pointInPoly(mx, my, coords, off, n) &&
        !pointInPoly(out.p1x * 0.75 + out.p2x * 0.25, out.p1y * 0.75 + out.p2y * 0.25, coords, off, n) &&
        !pointInPoly(out.p1x * 0.25 + out.p2x * 0.75, out.p1y * 0.25 + out.p2y * 0.75, coords, off, n) &&
        !isFilledByNeighbor(mx, my)
      ) {
        bestD2 = d2;
        const d = Math.sqrt(d2);
        const pad = Math.max(minS * 1.5, d * 2);
        bestHit = {
          measured: d,
          notch: true,
          p1x: out.p1x,
          p1y: out.p1y,
          p2x: out.p2x,
          p2y: out.p2y,
          x0: Math.min(out.p1x, out.p2x) - pad,
          y0: Math.min(out.p1y, out.p2y) - pad,
          x1: Math.max(out.p1x, out.p2x) + pad,
          y1: Math.max(out.p1y, out.p2y) + pad,
        };
      }
    }
  }
  return bestHit;
}

// 两同层多边形最小间距检查（接触或重叠视为连通，返回 null；视野模式下仅检查视野内间隙）
function checkPolyPairSpacing(coords, offA, rawNA, bbAx0, bbAy0, bbAx1, bbAy1, offB, rawNB, bbBx0, bbBy0, bbBx1, bbBy1, minS, eps, viewBox) {
  const minS2 = minS * minS;
  const bbD2 = bbDist2(bbAx0, bbAy0, bbAx1, bbAy1, bbBx0, bbBy0, bbBx1, bbBy1);
  if (bbD2 >= minS2) return null;

  const nA = effectiveVertCount(coords, offA, rawNA, eps);
  const nB = effectiveVertCount(coords, offB, rawNB, eps);
  if (nA < 3 || nB < 3) return null;

  // 正交矩形双快路径
  const rectA = isAxisAlignedRect(coords, offA, rawNA, eps);
  const rectB = isAxisAlignedRect(coords, offB, rawNB, eps);
  if (rectA && rectB) {
    if (bbD2 <= eps * eps) return null; // 相切或重叠，视为同一导通图形
    const d = Math.sqrt(bbD2);
    if (d >= minS - eps) return null;
    let ox0 = Math.max(bbAx0, bbBx0);
    let ox1 = Math.min(bbAx1, bbBx1);
    let oy0 = Math.max(bbAy0, bbBy0);
    let oy1 = Math.min(bbAy1, bbBy1);
    if (viewBox) {
      if (ox0 <= ox1) {
        ox0 = Math.max(ox0, viewBox.x0);
        ox1 = Math.min(ox1, viewBox.x1);
        if (ox1 < ox0 - eps) return null;
      }
      if (oy0 <= oy1) {
        oy0 = Math.max(oy0, viewBox.y0);
        oy1 = Math.min(oy1, viewBox.y1);
        if (oy1 < oy0 - eps) return null;
      }
    }
    const p1x = bbAx1 < bbBx0 ? bbAx1 : bbBx1 < bbAx0 ? bbAx0 : (ox0 + ox1) * 0.5;
    const p2x = bbAx1 < bbBx0 ? bbBx0 : bbBx1 < bbAx0 ? bbBx1 : p1x;
    const p1y = bbAy1 < bbBy0 ? bbAy1 : bbBy1 < bbAy0 ? bbAy0 : (oy0 + oy1) * 0.5;
    const p2y = bbAy1 < bbBy0 ? bbBy0 : bbBy1 < bbAy0 ? bbBy1 : p1y;
    if (viewBox && !pointInViewBox((p1x + p2x) * 0.5, (p1y + p2y) * 0.5, viewBox, 0)) return null;
    const pad = Math.max(minS * 1.5, d * 2);
    return {
      measured: d,
      p1x,
      p1y,
      p2x,
      p2y,
      x0: Math.min(p1x, p2x) - pad,
      y0: Math.min(p1y, p2y) - pad,
      x1: Math.max(p1x, p2x) + pad,
      y1: Math.max(p1y, p2y) + pad,
    };
  }

  const strideA = !viewBox && nA > 96 ? Math.ceil(nA / 96) : 1;
  const strideB = !viewBox && nB > 96 ? Math.ceil(nB / 96) : 1;
  const eps2 = eps * eps;
  const out = { p1x: 0, p1y: 0, p2x: 0, p2y: 0 };
  let bestD2 = minS2;
  let hasHit = false;
  let bp1x = 0;
  let bp1y = 0;
  let bp2x = 0;
  let bp2y = 0;

  for (let i = 0; i < nA; i += strideA) {
    const i2 = (i + 1) % nA;
    let ax = coords[offA + i * 2];
    let ay = coords[offA + i * 2 + 1];
    let bx = coords[offA + i2 * 2];
    let by = coords[offA + i2 * 2 + 1];
    if (viewBox) {
      if (!clipSegToBox(ax, ay, bx, by, viewBox.x0 - minS, viewBox.y0 - minS, viewBox.x1 + minS, viewBox.y1 + minS, _clipTmpA)) {
        continue;
      }
      ax = _clipTmpA.ax;
      ay = _clipTmpA.ay;
      bx = _clipTmpA.bx;
      by = _clipTmpA.by;
    }
    const eax0 = ax < bx ? ax : bx;
    const eax1 = ax > bx ? ax : bx;
    const eay0 = ay < by ? ay : by;
    const eay1 = ay > by ? ay : by;
    if (bbDist2(eax0, eay0, eax1, eay1, bbBx0, bbBy0, bbBx1, bbBy1) >= bestD2) continue;

    for (let j = 0; j < nB; j += strideB) {
      const j2 = (j + 1) % nB;
      let cx = coords[offB + j * 2];
      let cy = coords[offB + j * 2 + 1];
      let dx = coords[offB + j2 * 2];
      let dy = coords[offB + j2 * 2 + 1];
      if (viewBox) {
        if (!clipSegToBox(cx, cy, dx, dy, viewBox.x0 - minS, viewBox.y0 - minS, viewBox.x1 + minS, viewBox.y1 + minS, _clipTmpB)) {
          continue;
        }
        cx = _clipTmpB.ax;
        cy = _clipTmpB.ay;
        dx = _clipTmpB.bx;
        dy = _clipTmpB.by;
      }
      const ecx0 = cx < dx ? cx : dx;
      const ecx1 = cx > dx ? cx : dx;
      const ecy0 = cy < dy ? cy : dy;
      const ecy1 = cy > dy ? cy : dy;
      if (bbDist2(eax0, eay0, eax1, eay1, ecx0, ecy0, ecx1, ecy1) >= bestD2) continue;

      const d2 = segSegClosest(ax, ay, bx, by, cx, cy, dx, dy, eps, out);
      if (d2 <= eps2) return null; // 边相交/相切 -> 视为连通图形
      if (d2 < bestD2) {
        const mx = (out.p1x + out.p2x) * 0.5;
        const my = (out.p1y + out.p2y) * 0.5;
        if (viewBox && !pointInViewBox(mx, my, viewBox, 0)) continue;
        bestD2 = d2;
        hasHit = true;
        bp1x = out.p1x;
        bp1y = out.p1y;
        bp2x = out.p2x;
        bp2y = out.p2y;
      }
    }
  }

  if (!hasHit) return null;
  // 若 BBox 重叠，排除一方完全包含于另一方的情况（GDS 同层包含视为合并图形）
  if (bbD2 <= eps2) {
    if (
      pointInPoly(coords[offA], coords[offA + 1], coords, offB, nB) ||
      pointInPoly(coords[offB], coords[offB + 1], coords, offA, nA)
    ) {
      return null;
    }
  }

  const d = Math.sqrt(bestD2);
  if (d >= minS - eps) return null;
  const pad = Math.max(minS * 1.5, d * 2);
  return {
    measured: d,
    p1x: bp1x,
    p1y: bp1y,
    p2x: bp2x,
    p2y: bp2y,
    x0: Math.min(bp1x, bp2x) - pad,
    y0: Math.min(bp1y, bp2y) - pad,
    x1: Math.max(bp1x, bp2x) + pad,
    y1: Math.max(bp1y, bp2y) + pad,
  };
}

// 单多边形尖角检查（自动跳过正交矩形与孔洞桥接重复锚点；视野模式下仅检查视野内顶点）
function checkPolyAcuteAngle(coords, off, rawN, bx0, by0, bx1, by1, minAngleDeg, eps, minEdgeDb, viewBox) {
  const n = effectiveVertCount(coords, off, rawN, eps);
  if (n < 3) return null;
  if (isAxisAlignedRect(coords, off, rawN, eps)) return null;

  // 提取去重后的顶点数组，并标记重复出现的坐标（孔洞切桥锚点不误报尖角）
  const xs = [];
  const ys = [];
  for (let i = 0; i < n; i++) {
    const x = coords[off + i * 2];
    const y = coords[off + i * 2 + 1];
    if (xs.length > 0 && Math.abs(x - xs[xs.length - 1]) <= eps && Math.abs(y - ys[ys.length - 1]) <= eps) {
      continue;
    }
    xs.push(x);
    ys.push(y);
  }
  const m = xs.length;
  if (m < 3) return null;
  if (Math.abs(xs[0] - xs[m - 1]) <= eps && Math.abs(ys[0] - ys[m - 1]) <= eps) {
    xs.pop();
    ys.pop();
  }
  const k = xs.length;
  if (k < 3) return null;

  // 识别桥接锚点（多边形顶点序列中重复出现的坐标点）
  let repeatMap = null;
  if (k >= 6) {
    repeatMap = Object.create(null);
    for (let i = 0; i < k; i++) {
      const key = Math.round(xs[i] * 100) + ',' + Math.round(ys[i] * 100);
      repeatMap[key] = (repeatMap[key] || 0) + 1;
    }
  }

  let area2 = 0;
  for (let i = 0, j = k - 1; i < k; j = i++) {
    area2 += xs[j] * ys[i] - xs[i] * ys[j];
  }
  const winding = area2 >= 0 ? 1 : -1;
  const edgeFloor = Math.min(minEdgeDb, Math.max(eps * 4, Math.min(bx1 - bx0, by1 - by0) * 0.05));

  let sharpest = null;
  for (let i = 0; i < k; i++) {
    if (viewBox && !pointInViewBox(xs[i], ys[i], viewBox, 0)) continue;
    if (repeatMap) {
      const key = Math.round(xs[i] * 100) + ',' + Math.round(ys[i] * 100);
      if (repeatMap[key] > 1) continue;
    }
    const prev = (i - 1 + k) % k;
    const next = (i + 1) % k;
    const vx1 = xs[prev] - xs[i];
    const vy1 = ys[prev] - ys[i];
    const vx2 = xs[next] - xs[i];
    const vy2 = ys[next] - ys[i];
    const len1 = Math.hypot(vx1, vy1);
    const len2 = Math.hypot(vx2, vy2);
    if (len1 < edgeFloor || len2 < edgeFloor) continue;

    let cosA = (vx1 * vx2 + vy1 * vy2) / (len1 * len2);
    if (cosA > 1) cosA = 1;
    else if (cosA < -1) cosA = -1;
    const angleDeg = Math.acos(cosA) * RAD_TO_DEG;

    // 过滤 0° 退化折返尖刺（通常是桥接线或导出数值抖动）
    if (angleDeg < 0.5 || angleDeg >= minAngleDeg - 0.05) continue;

    // 区分外凸尖端与内凹尖缺口
    const cross = (xs[i] - xs[prev]) * (ys[next] - ys[i]) - (ys[i] - ys[prev]) * (xs[next] - xs[i]);
    const isConvex = winding * cross > 0;
    if (!sharpest || angleDeg < sharpest.angleDeg) {
      const arm = Math.min(len1, len2) * 0.45;
      const span = Math.max(arm * 2.5, minEdgeDb * 10);
      sharpest = {
        angleDeg,
        isConvex,
        vx: xs[i],
        vy: ys[i],
        p1x: xs[i] + (vx1 / len1) * arm,
        p1y: ys[i] + (vy1 / len1) * arm,
        p2x: xs[i] + (vx2 / len2) * arm,
        p2y: ys[i] + (vy2 / len2) * arm,
        x0: xs[i] - span,
        y0: ys[i] - span,
        x1: xs[i] + span,
        y1: ys[i] + span,
      };
    }
  }
  return sharpest;
}

// 两异层多边形是否发生实质面积重叠（视野模式下仅检查并裁剪至当前视野内交集）
function checkPolyPairOverlap(coords, offA, rawNA, bbAx0, bbAy0, bbAx1, bbAy1, offB, rawNB, bbBx0, bbBy0, bbBx1, bbBy1, eps, viewBox) {
  let ix0 = bbAx0 > bbBx0 ? bbAx0 : bbBx0;
  let iy0 = bbAy0 > bbBy0 ? bbAy0 : bbBy0;
  let ix1 = bbAx1 < bbBx1 ? bbAx1 : bbBx1;
  let iy1 = bbAy1 < bbBy1 ? bbAy1 : bbBy1;
  if (viewBox) {
    if (viewBox.x0 > ix0) ix0 = viewBox.x0;
    if (viewBox.y0 > iy0) iy0 = viewBox.y0;
    if (viewBox.x1 < ix1) ix1 = viewBox.x1;
    if (viewBox.y1 < iy1) iy1 = viewBox.y1;
  }
  if (ix1 - ix0 <= eps || iy1 - iy0 <= eps) return null;

  const nA = effectiveVertCount(coords, offA, rawNA, eps);
  const nB = effectiveVertCount(coords, offB, rawNB, eps);
  if (nA < 3 || nB < 3) return null;

  const rectA = isAxisAlignedRect(coords, offA, rawNA, eps);
  const rectB = isAxisAlignedRect(coords, offB, rawNB, eps);
  if (rectA && rectB) {
    return {
      x0: ix0,
      y0: iy0,
      x1: ix1,
      y1: iy1,
      cx: (ix0 + ix1) * 0.5,
      cy: (iy0 + iy1) * 0.5,
      ow: ix1 - ix0,
      oh: iy1 - iy0,
    };
  }

  // 1) 顶点或边中点严格落入另一图形内部（同时落在裁剪后的公共包围盒 ix0..ix1 × iy0..iy1 内）
  const stepA = !viewBox && nA > 48 ? Math.ceil(nA / 48) : 1;
  let testedA = 0;
  for (let i = 0; i < nA && testedA < 64; i += stepA) {
    const px = coords[offA + i * 2];
    const py = coords[offA + i * 2 + 1];
    if (px > ix0 + eps && px < ix1 - eps && py > iy0 + eps && py < iy1 - eps) {
      testedA++;
      if (pointStrictlyInPoly(px, py, coords, offB, nB, eps)) {
        return { x0: ix0, y0: iy0, x1: ix1, y1: iy1, cx: px, cy: py, ow: ix1 - ix0, oh: iy1 - iy0 };
      }
    }
    const i2 = (i + 1) % nA;
    const mx = (px + coords[offA + i2 * 2]) * 0.5;
    const my = (py + coords[offA + i2 * 2 + 1]) * 0.5;
    if (mx > ix0 + eps && mx < ix1 - eps && my > iy0 + eps && my < iy1 - eps) {
      testedA++;
      if (pointStrictlyInPoly(mx, my, coords, offB, nB, eps)) {
        return { x0: ix0, y0: iy0, x1: ix1, y1: iy1, cx: mx, cy: my, ow: ix1 - ix0, oh: iy1 - iy0 };
      }
    }
  }

  const stepB = !viewBox && nB > 48 ? Math.ceil(nB / 48) : 1;
  let testedB = 0;
  for (let j = 0; j < nB && testedB < 64; j += stepB) {
    const px = coords[offB + j * 2];
    const py = coords[offB + j * 2 + 1];
    if (px > ix0 + eps && px < ix1 - eps && py > iy0 + eps && py < iy1 - eps) {
      testedB++;
      if (pointStrictlyInPoly(px, py, coords, offA, nA, eps)) {
        return { x0: ix0, y0: iy0, x1: ix1, y1: iy1, cx: px, cy: py, ow: ix1 - ix0, oh: iy1 - iy0 };
      }
    }
    const j2 = (j + 1) % nB;
    const mx = (px + coords[offB + j2 * 2]) * 0.5;
    const my = (py + coords[offB + j2 * 2 + 1]) * 0.5;
    if (mx > ix0 + eps && mx < ix1 - eps && my > iy0 + eps && my < iy1 - eps) {
      testedB++;
      if (pointStrictlyInPoly(mx, my, coords, offA, nA, eps)) {
        return { x0: ix0, y0: iy0, x1: ix1, y1: iy1, cx: mx, cy: my, ow: ix1 - ix0, oh: iy1 - iy0 };
      }
    }
  }

  // 2) 边与边严格穿越交叉（验证交点本身落在 ix0..ix1 × iy0..iy1 内）
  const edgeStepA = !viewBox && nA > 96 ? Math.ceil(nA / 96) : 1;
  const edgeStepB = !viewBox && nB > 96 ? Math.ceil(nB / 96) : 1;
  for (let i = 0; i < nA; i += edgeStepA) {
    const i2 = (i + 1) % nA;
    const ax = coords[offA + i * 2];
    const ay = coords[offA + i * 2 + 1];
    const bx = coords[offA + i2 * 2];
    const by = coords[offA + i2 * 2 + 1];
    if (Math.max(ax, bx) <= ix0 + eps || Math.min(ax, bx) >= ix1 - eps || Math.max(ay, by) <= iy0 + eps || Math.min(ay, by) >= iy1 - eps) {
      continue;
    }
    for (let j = 0; j < nB; j += edgeStepB) {
      const j2 = (j + 1) % nB;
      const cx = coords[offB + j * 2];
      const cy = coords[offB + j * 2 + 1];
      const dx = coords[offB + j2 * 2];
      const dy = coords[offB + j2 * 2 + 1];
      if (Math.max(cx, dx) <= ix0 + eps || Math.min(cx, dx) >= ix1 - eps || Math.max(cy, dy) <= iy0 + eps || Math.min(cy, dy) >= iy1 - eps) {
        continue;
      }
      if (segsProperCross(ax, ay, bx, by, cx, cy, dx, dy, eps)) {
        const abx = bx - ax;
        const aby = by - ay;
        const cdx = dx - cx;
        const cdy = dy - cy;
        const denom = abx * cdy - aby * cdx;
        let px = (ix0 + ix1) * 0.5;
        let py = (iy0 + iy1) * 0.5;
        if (Math.abs(denom) > 1e-12) {
          const t = ((cx - ax) * cdy - (cy - ay) * cdx) / denom;
          px = ax + t * abx;
          py = ay + t * aby;
        }
        if (px > ix0 + eps && px < ix1 - eps && py > iy0 + eps && py < iy1 - eps) {
          return {
            x0: ix0,
            y0: iy0,
            x1: ix1,
            y1: iy1,
            cx: px,
            cy: py,
            ow: ix1 - ix0,
            oh: iy1 - iy0,
          };
        }
      }
    }
  }

  // 3) 水平扫描线带精确正面积交集判定（解决两层完全重合/局部重合凹多边形如 L 形漏报，同时保持共边/点接触为 0 面积不误报）
  const ys = [iy0, iy1];
  const yStepA = !viewBox && nA > 96 ? Math.ceil(nA / 96) : 1;
  for (let i = 0; i < nA; i += yStepA) {
    const y = coords[offA + i * 2 + 1];
    if (y > iy0 + eps && y < iy1 - eps) ys.push(y);
  }
  const yStepB = !viewBox && nB > 96 ? Math.ceil(nB / 96) : 1;
  for (let j = 0; j < nB; j += yStepB) {
    const y = coords[offB + j * 2 + 1];
    if (y > iy0 + eps && y < iy1 - eps) ys.push(y);
  }
  ys.sort((a, b) => a - b);
  const uniqY = [ys[0]];
  for (let i = 1; i < ys.length; i++) {
    if (ys[i] - uniqY[uniqY.length - 1] > eps) uniqY.push(ys[i]);
  }
  const slabStep = uniqY.length > 48 ? Math.ceil((uniqY.length - 1) / 48) : 1;
  const intA = [];
  const intB = [];
  for (let k = 0; k + 1 < uniqY.length; k += slabStep) {
    const y0 = uniqY[k];
    const y1 = uniqY[Math.min(uniqY.length - 1, k + slabStep)];
    if (y1 - y0 <= eps) continue;
    const ym = (y0 + y1) * 0.5;
    intA.length = 0;
    intB.length = 0;
    polyHorizontalIntervals(coords, offA, nA, ym, intA);
    if (intA.length < 2) continue;
    polyHorizontalIntervals(coords, offB, nB, ym, intB);
    if (intB.length < 2) continue;
    for (let ia = 0; ia + 1 < intA.length; ia += 2) {
      const a0 = intA[ia];
      const a1 = intA[ia + 1];
      for (let ib = 0; ib + 1 < intB.length; ib += 2) {
        let o0 = a0 > intB[ib] ? a0 : intB[ib];
        let o1 = a1 < intB[ib + 1] ? a1 : intB[ib + 1];
        if (o0 < ix0) o0 = ix0;
        if (o1 > ix1) o1 = ix1;
        if (o1 - o0 > eps) {
          return {
            x0: ix0,
            y0: iy0,
            x1: ix1,
            y1: iy1,
            cx: (o0 + o1) * 0.5,
            cy: ym,
            ow: ix1 - ix0,
            oh: iy1 - iy0,
          };
        }
      }
    }
  }
  return null;
}

// ---------- 波导断点检测几何原语 ----------

// 射线 (ox, oy) + t * (dx, dy) 与线段 (ax, ay)-(bx, by) 求交；返回最小 t > minT（无交返回 Infinity）
function raySegHitT(ox, oy, dx, dy, ax, ay, bx, by, minT, eps) {
  const sx = bx - ax;
  const sy = by - ay;
  const denom = dx * sy - dy * sx;
  if (Math.abs(denom) <= 1e-12) return Infinity;
  const qpx = ax - ox;
  const qpy = ay - oy;
  const t = (qpx * sy - qpy * sx) / denom;
  if (t <= minT) return Infinity;
  const u = (qpx * dy - qpy * dx) / denom;
  if (u < -eps || u > 1 + eps) return Infinity;
  return t;
}

// 射线命中物理线段集合（已去除孔洞虚拟桥接线）的最近正向距离 t（未命中返回 Infinity）
function raySegsHitT(ox, oy, dx, dy, segs, maxT, minT) {
  let best = Infinity;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const t = raySegHitT(ox, oy, dx, dy, s.ax, s.ay, s.bx, s.by, minT, 1e-6);
    if (t < best && t <= maxT) best = t;
  }
  return best;
}

// 合并闭合环上的连续共线冗余顶点（消除桥接线被剔除后留在外边界上的中点切分）
function simplifyCollinearLoop(rawXs, rawYs, eps) {
  const m = rawXs.length;
  if (m < 3) return null;
  let xs = rawXs;
  let ys = rawYs;
  for (let pass = 0; pass < 2; pass++) {
    const k = xs.length;
    if (k < 3) return null;
    const nxs = [];
    const nys = [];
    for (let i = 0; i < k; i++) {
      const prev = (i - 1 + k) % k;
      const next = (i + 1) % k;
      const ax = xs[i] - xs[prev];
      const ay = ys[i] - ys[prev];
      const bx = xs[next] - xs[i];
      const by = ys[next] - ys[i];
      const lenA = Math.hypot(ax, ay);
      const lenB = Math.hypot(bx, by);
      if (lenA <= eps || lenB <= eps) continue;
      const dot = ax * bx + ay * by;
      const cross = ax * by - ay * bx;
      // 同向共线（夹角 < ~0.6°）则剔除中间冗余顶点
      if (dot > 0 && cross * cross <= 1e-4 * (lenA * lenA) * (lenB * lenB)) continue;
      nxs.push(xs[i]);
      nys.push(ys[i]);
    }
    if (nxs.length === k) break;
    xs = nxs;
    ys = nys;
  }
  return xs.length >= 3 ? { xs, ys } : null;
}

// 从多边形重建不含虚拟桥接线的物理闭合轮廓环（孔洞多边形会干净拆分为外轮廓环 + 内孔环，并合并外边被桥接切开的共线段）
function buildPhysicalLoops(coords, off, n, eps, highPrecision, bx0, by0) {
  const rawXs = [];
  const rawYs = [];
  for (let i = 0; i < n; i++) {
    const x = coords[off + i * 2];
    const y = coords[off + i * 2 + 1];
    if (rawXs.length > 0 && Math.abs(x - rawXs[rawXs.length - 1]) <= eps && Math.abs(y - rawYs[rawYs.length - 1]) <= eps) {
      continue;
    }
    rawXs.push(x);
    rawYs.push(y);
  }
  if (rawXs.length >= 3 && Math.abs(rawXs[0] - rawXs[rawXs.length - 1]) <= eps && Math.abs(rawYs[0] - rawYs[rawYs.length - 1]) <= eps) {
    rawXs.pop();
    rawYs.pop();
  }
  const rawCount = rawXs.length;
  if (rawCount < 3) return [];

  const segs = extractPhysicalSegments(coords, off, n, eps, highPrecision, bx0, by0);
  if (segs.length < 3) return [];

  // 快路径：无任何虚拟桥接边被剔除，直接清洗共线顶点返回单环
  if (segs.length === rawCount) {
    const loop = simplifyCollinearLoop(rawXs, rawYs, eps);
    return loop ? [loop] : [];
  }

  // 存在虚拟桥接边（如圆孔/槽孔切桥多边形）：将剩余物理有向段首尾拼接成独立闭合环
  const coordMag = Math.max(Math.abs(bx0), Math.abs(by0), 1);
  const f32Ulp = highPrecision ? 0 : coordMag * 1.1920929e-7;
  const joinTol = Math.max(eps * 8, f32Ulp * 4, 0.05);
  const joinTol2 = joinTol * joinTol;
  const cellQ = Math.max(joinTol * 2, 0.1);
  const startBuckets = new Map();
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const key = Math.round((s.ax - bx0) / cellQ) + ':' + Math.round((s.ay - by0) / cellQ);
    let arr = startBuckets.get(key);
    if (!arr) {
      arr = [];
      startBuckets.set(key, arr);
    }
    arr.push(i);
  }

  const used = new Uint8Array(segs.length);
  const loops = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const first = segs[i];
    const lxs = [first.ax];
    const lys = [first.ay];
    let cur = first;
    let closed = false;
    let steps = 0;
    while (steps++ < segs.length) {
      const ex = cur.bx;
      const ey = cur.by;
      const closeDx = ex - first.ax;
      const closeDy = ey - first.ay;
      if (lxs.length >= 3 && closeDx * closeDx + closeDy * closeDy <= joinTol2) {
        closed = true;
        break;
      }
      lxs.push(ex);
      lys.push(ey);
      const qx = Math.round((ex - bx0) / cellQ);
      const qy = Math.round((ey - by0) / cellQ);
      let bestIdx = -1;
      let bestD2 = joinTol2;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const arr = startBuckets.get((qx + dx) + ':' + (qy + dy));
          if (!arr) continue;
          for (let b = 0; b < arr.length; b++) {
            const idx = arr[b];
            if (used[idx]) continue;
            const cand = segs[idx];
            const d2 = (cand.ax - ex) * (cand.ax - ex) + (cand.ay - ey) * (cand.ay - ey);
            if (d2 <= bestD2) {
              bestD2 = d2;
              bestIdx = idx;
            }
          }
        }
      }
      if (bestIdx < 0) break;
      used[bestIdx] = 1;
      cur = segs[bestIdx];
    }
    if (closed && lxs.length >= 3) {
      const loop = simplifyCollinearLoop(lxs, lys, eps);
      if (loop) loops.push(loop);
    }
  }
  return loops;
}

// 沿物理轮廓环平滑追踪一侧波导侧壁，返回连续侧壁长度及指定弧长 s1 / s2 处坐标
function traceWaveguideSidewall(xs, ys, k, startIdx, stepDir, maxDist, inX, inY, s1, s2, eps) {
  let acc = 0;
  let curIdx = startIdx;
  let prevUx = 0;
  let prevUy = 0;
  let hasPrev = false;
  let p1 = null;
  let p2 = null;

  for (let step = 0; step < k - 2 && acc < maxDist; step++) {
    const nextIdx = (curIdx + stepDir + k) % k;
    const ax = xs[curIdx];
    const ay = ys[curIdx];
    const bx = xs[nextIdx];
    const by = ys[nextIdx];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len <= eps) {
      curIdx = nextIdx;
      continue;
    }
    const ux = dx / len;
    const uy = dy / len;
    // 必须保持平滑延续（相邻段转折 <= ~35°）且整体朝波导内向延伸（<= ~63°）
    if (hasPrev && ux * prevUx + uy * prevUy < 0.82) break;
    if (ux * inX + uy * inY < 0.45) break;

    const nextAcc = acc + len;
    if (!p1 && nextAcc >= s1) {
      const t = (s1 - acc) / len;
      p1 = { x: ax + dx * t, y: ay + dy * t };
    }
    if (!p2 && nextAcc >= s2) {
      const t = (s2 - acc) / len;
      p2 = { x: ax + dx * t, y: ay + dy * t };
    }
    acc = nextAcc;
    prevUx = ux;
    prevUy = uy;
    hasPrev = true;
    curIdx = nextIdx;
  }

  return { run: acc, p1, p2 };
}

// 提取单个多边形上的真实波导端面端口：
// 1. 轴对齐 4 顶点矩形走零分配快路径（占 GDS 图元 70%+），跳过建环、atan2 与 14 次 pointInPoly；
// 2. 非矩形先做 O(n) 零分配候选角预筛（直接跳过圆孔/光栅圆盘/光滑环），再剔除孔洞虚拟桥接线并重建物理轮廓环；
// 3. 优先追踪两侧壁连续长度再做内点/截面校验，避免在复杂多孔大平板上做无谓 O(n) pointInPoly。
function extractWaveguidePorts(coords, off, rawN, bx0, by0, bx1, by1, polyIdx, minWDb, maxWDb, eps, highPrecision, dbUnitUm, outPorts) {
  const n = effectiveVertCount(coords, off, rawN, eps);
  if (n < 4) return;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  const minRunFloor = Math.max(minWDb * 1.55, 0.45 / dbUnitUm);
  if (Math.max(bw, bh) < minRunFloor) return;

  const coordMag = Math.max(Math.abs(bx0), Math.abs(by0), Math.abs(bx1), Math.abs(by1), 1);
  const f32Ulp = highPrecision ? 0 : coordMag * 1.1920929e-7;
  const seamTol = Math.max(eps * 20, 0.05, highPrecision ? 1.05 : f32Ulp * 2.5);

  // 快路径：4 顶点轴对齐矩形（零数组分配、零 Map/atan2、零 pointInPoly）
  if (n === 4) {
    let isAxisRect = true;
    for (let i = 0; i < 4; i++) {
      const px = coords[off + i * 2];
      const py = coords[off + i * 2 + 1];
      if (
        (Math.abs(px - bx0) > eps && Math.abs(px - bx1) > eps) ||
        (Math.abs(py - by0) > eps && Math.abs(py - by1) > eps)
      ) {
        isAxisRect = false;
        break;
      }
    }
    if (isAxisRect) {
      const horiz = bw >= bh;
      const w = horiz ? bh : bw;
      const len = horiz ? bw : bh;
      if (w < minWDb || w > maxWDb) return;
      if (len < Math.max(w * 1.55, 0.45 / dbUnitUm) || len < w * 1.75) return;
      const s1 = w * 0.45;
      const s2 = w * 1.1;
      const latProbe = Math.max(seamTol * 2.5, Math.min(w * 0.06, 0.025 / dbUnitUm));
      if (horiz) {
        const my = (by0 + by1) * 0.5;
        // 左端面 (nx = -1, ny = 0, tx = 0, ty = 1)
        outPorts.push({
          polyIdx, ax: bx0, ay: by0, bx: bx0, by: by1, x: bx0, y: my, nx: -1, ny: 0, tx: 0, ty: 1, w,
          sideRun: len, avgRun: len,
          p1Lx: bx0 + s1, p1Ly: by0, p1Rx: bx0 + s1, p1Ry: by1,
          p2Lx: bx0 + s2, p2Ly: by0, p2Rx: bx0 + s2, p2Ry: by1,
          lx1: bx0 + s1, ly1: by0 - latProbe, rx1: bx0 + s1, ry1: by1 + latProbe,
          lx2: bx0 + s2, ly2: by0 - latProbe, rx2: bx0 + s2, ry2: by1 + latProbe,
          lateralFree: null, connected: null, matched: false,
        });
        // 右端面 (nx = 1, ny = 0, tx = 0, ty = 1)
        outPorts.push({
          polyIdx, ax: bx1, ay: by0, bx: bx1, by: by1, x: bx1, y: my, nx: 1, ny: 0, tx: 0, ty: 1, w,
          sideRun: len, avgRun: len,
          p1Lx: bx1 - s1, p1Ly: by0, p1Rx: bx1 - s1, p1Ry: by1,
          p2Lx: bx1 - s2, p2Ly: by0, p2Rx: bx1 - s2, p2Ry: by1,
          lx1: bx1 - s1, ly1: by0 - latProbe, rx1: bx1 - s1, ry1: by1 + latProbe,
          lx2: bx1 - s2, ly2: by0 - latProbe, rx2: bx1 - s2, ry2: by1 + latProbe,
          lateralFree: null, connected: null, matched: false,
        });
      } else {
        const mx = (bx0 + bx1) * 0.5;
        // 下端面 (nx = 0, ny = -1, tx = 1, ty = 0)
        outPorts.push({
          polyIdx, ax: bx0, ay: by0, bx: bx1, by: by0, x: mx, y: by0, nx: 0, ny: -1, tx: 1, ty: 0, w,
          sideRun: len, avgRun: len,
          p1Lx: bx0, p1Ly: by0 + s1, p1Rx: bx1, p1Ry: by0 + s1,
          p2Lx: bx0, p2Ly: by0 + s2, p2Rx: bx1, p2Ry: by0 + s2,
          lx1: bx0 - latProbe, ly1: by0 + s1, rx1: bx1 + latProbe, ry1: by0 + s1,
          lx2: bx0 - latProbe, ly2: by0 + s2, rx2: bx1 + latProbe, ry2: by0 + s2,
          lateralFree: null, connected: null, matched: false,
        });
        // 上端面 (nx = 0, ny = 1, tx = 1, ty = 0)
        outPorts.push({
          polyIdx, ax: bx0, ay: by1, bx: bx1, by: by1, x: mx, y: by1, nx: 0, ny: 1, tx: 1, ty: 0, w,
          sideRun: len, avgRun: len,
          p1Lx: bx0, p1Ly: by1 - s1, p1Rx: bx1, p1Ry: by1 - s1,
          p2Lx: bx0, p2Ly: by1 - s2, p2Rx: bx1, p2Ry: by1 - s2,
          lx1: bx0 - latProbe, ly1: by1 - s1, rx1: bx1 + latProbe, ry1: by1 - s1,
          lx2: bx0 - latProbe, ly2: by1 - s2, rx2: bx1 + latProbe, ry2: by1 - s2,
          lateralFree: null, connected: null, matched: false,
        });
      }
      return;
    }
  }

  // O(n) 零分配光滑圆盘/八边形预筛：若整个多边形没有任何近垂直拐角（|cos| <= 0.45），绝不可能含波导端面
  if (n >= 8) {
    let hasNearRightAngle = false;
    for (let i = 0; i < n; i++) {
      const iPrev = (i - 1 + n) % n;
      const iNext = (i + 1) % n;
      const ax = coords[off + i * 2] - coords[off + iPrev * 2];
      const ay = coords[off + i * 2 + 1] - coords[off + iPrev * 2 + 1];
      const bx = coords[off + iNext * 2] - coords[off + i * 2];
      const by = coords[off + iNext * 2 + 1] - coords[off + i * 2 + 1];
      const l1 = ax * ax + ay * ay;
      const l2 = bx * bx + by * by;
      if (l1 <= eps * eps || l2 <= eps * eps) continue;
      const dot = ax * bx + ay * by;
      if (dot * dot <= 0.2025 * l1 * l2) {
        hasNearRightAngle = true;
        break;
      }
    }
    if (!hasNearRightAngle) return;
  }

  const loops = buildPhysicalLoops(coords, off, n, eps, highPrecision, bx0, by0);
  if (!loops.length) return;

  for (let li = 0; li < loops.length; li++) {
    const xs = loops[li].xs;
    const ys = loops[li].ys;
    const k = xs.length;
    if (k < 4) continue;

    for (let i = 0; i < k; i++) {
      const iNext = (i + 1) % k;
      const ax = xs[i];
      const ay = ys[i];
      const bx = xs[iNext];
      const by = ys[iNext];
      const edx = bx - ax;
      const edy = by - ay;
      const w = Math.hypot(edx, edy);
      if (w < minWDb || w > maxWDb) continue;

      // 紧邻两侧壁初始方向检查（约 71°~109°，兼容线性 taper，排除圆弧/斜角弦）
      const iPrev = (i - 1 + k) % k;
      const iNext2 = (i + 2) % k;
      const pDx = xs[iPrev] - ax;
      const pDy = ys[iPrev] - ay;
      const pLen = Math.hypot(pDx, pDy);
      const nDx = xs[iNext2] - bx;
      const nDy = ys[iNext2] - by;
      const nLen = Math.hypot(nDx, nDy);
      if (pLen <= eps || nLen <= eps) continue;

      const uex = edx / w;
      const uey = edy / w;
      const upx = pDx / pLen;
      const upy = pDy / pLen;
      const unx = nDx / nLen;
      const uny = nDy / nLen;

      if (Math.abs(uex * upx + uey * upy) > 0.32) continue;
      if (Math.abs(uex * unx + uey * uny) > 0.32) continue;
      if (upx * unx + upy * uny < 0.78) continue;

      // 确定指向波导外部的单位法线 (nx, ny)
      let inX = upx + unx;
      let inY = upy + uny;
      const inLen = Math.hypot(inX, inY);
      if (inLen <= 1e-6) continue;
      inX /= inLen;
      inY /= inLen;

      let nx = -uey;
      let ny = uex;
      if (nx * inX + ny * inY > 0) {
        nx = -nx;
        ny = -ny;
      }

      // 先沿两侧壁 O(1) 追踪连续长度，快速剔除方孔/光栅齿/短台阶，再执行 O(n) pointInPoly 实心验证
      const s1 = w * 0.45;
      const s2 = w * 1.1;
      const minSideRun = Math.max(w * 1.55, 0.45 / dbUnitUm);
      const maxWalk = Math.max(maxWDb * 1.85, w * 2.2, minSideRun * 1.25);
      const trA = traceWaveguideSidewall(xs, ys, k, i, -1, maxWalk, -nx, -ny, s1, s2, eps);
      if (trA.run < minSideRun || !trA.p1 || !trA.p2) continue;
      const trB = traceWaveguideSidewall(xs, ys, k, iNext, 1, maxWalk, -nx, -ny, s1, s2, eps);
      if (trB.run < minSideRun || !trB.p1 || !trB.p2) continue;
      if ((trA.run + trB.run) * 0.5 < w * 1.75) continue;

      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;

      // 端面内侧 3 点必为实心、端面外侧必为空腔（彻底排除内孔边界与残余内部切缝）
      const inProbe = Math.min(w * 0.14, pLen * 0.35, nLen * 0.35);
      const outProbe = Math.max(seamTol * 2.5, Math.min(w * 0.12, 0.05 / dbUnitUm));
      if (!pointInPoly(mx - nx * inProbe, my - ny * inProbe, coords, off, n)) continue;
      if (!pointInPoly(mx + uex * (w * 0.35) - nx * inProbe, my + uey * (w * 0.35) - ny * inProbe, coords, off, n)) continue;
      if (!pointInPoly(mx - uex * (w * 0.35) - nx * inProbe, my - uey * (w * 0.35) - ny * inProbe, coords, off, n)) continue;
      if (pointInPoly(mx + nx * outProbe, my + ny * outProbe, coords, off, n)) continue;

      // 通道截面验证：s1、s2 两处必须宽窄合理、内部连续实心（不含圆孔/镂空）、且外贴两侧壁在自身多边形之外（非大板台阶）
      const latProbe = Math.max(seamTol * 2.5, Math.min(w * 0.06, 0.025 / dbUnitUm));
      const checkSection = (Lpt, Rpt) => {
        const sdx = Rpt.x - Lpt.x;
        const sdy = Rpt.y - Lpt.y;
        const localW = Math.hypot(sdx, sdy);
        if (localW < w * 0.55 || localW > w * 1.85) return null;
        const lux = sdx / localW;
        const luy = sdy / localW;
        const cx = (Lpt.x + Rpt.x) * 0.5;
        const cy = (Lpt.y + Rpt.y) * 0.5;
        if (!pointInPoly(cx, cy, coords, off, n)) return null;
        if (!pointInPoly(cx - lux * localW * 0.25, cy - luy * localW * 0.25, coords, off, n)) return null;
        if (!pointInPoly(cx + lux * localW * 0.25, cy + luy * localW * 0.25, coords, off, n)) return null;
        const olx = Lpt.x - lux * latProbe;
        const oly = Lpt.y - luy * latProbe;
        const orx = Rpt.x + lux * latProbe;
        const ory = Rpt.y + luy * latProbe;
        if (pointInPoly(olx, oly, coords, off, n)) return null;
        if (pointInPoly(orx, ory, coords, off, n)) return null;
        return { olx, oly, orx, ory, lx: Lpt.x, ly: Lpt.y, rx: Rpt.x, ry: Rpt.y };
      };

      const sec1 = checkSection(trA.p1, trB.p1);
      if (!sec1) continue;
      const sec2 = checkSection(trA.p2, trB.p2);
      if (!sec2) continue;

      outPorts.push({
        polyIdx,
        ax,
        ay,
        bx,
        by,
        x: mx,
        y: my,
        nx,
        ny,
        tx: uex,
        ty: uey,
        w,
        sideRun: Math.min(trA.run, trB.run),
        avgRun: (trA.run + trB.run) * 0.5,
        p1Lx: sec1.lx,
        p1Ly: sec1.ly,
        p1Rx: sec1.rx,
        p1Ry: sec1.ry,
        p2Lx: sec2.lx,
        p2Ly: sec2.ly,
        p2Rx: sec2.rx,
        p2Ry: sec2.ry,
        lx1: sec1.olx,
        ly1: sec1.oly,
        rx1: sec1.orx,
        ry1: sec1.ory,
        lx2: sec2.olx,
        ly2: sec2.oly,
        rx2: sec2.orx,
        ry2: sec2.ory,
        lateralFree: null,
        connected: null,
        matched: false,
      });
    }
  }
}

// 轻量均匀空间哈希网格（加速间距与层重叠查询）
function createSpatialGrid(layer, indices, padDb) {
  const bb = layer.bb;
  const count = indices.length;
  if (count === 0) {
    return { cells: new Map(), large: [], cellSize: 1, ox: 0, oy: 0, cols: 1 };
  }
  let gx0 = Infinity;
  let gy0 = Infinity;
  let gx1 = -Infinity;
  let gy1 = -Infinity;
  let sumSpan = 0;
  const sampleStep = count > 256 ? Math.ceil(count / 256) : 1;
  let samples = 0;
  for (let k = 0; k < count; k++) {
    const p = indices[k] * 4;
    const x0 = bb[p];
    const y0 = bb[p + 1];
    const x1 = bb[p + 2];
    const y1 = bb[p + 3];
    if (x0 < gx0) gx0 = x0;
    if (y0 < gy0) gy0 = y0;
    if (x1 > gx1) gx1 = x1;
    if (y1 > gy1) gy1 = y1;
    if (k % sampleStep === 0) {
      sumSpan += Math.max(x1 - x0, y1 - y0);
      samples++;
    }
  }
  const avgSpan = samples > 0 ? sumSpan / samples : 1;
  const worldSpan = Math.max(gx1 - gx0, gy1 - gy0, 1);
  let cellSize = Math.max(padDb * 2.5, avgSpan * 1.5, worldSpan / 800);
  if (!(cellSize > 0) || !isFinite(cellSize)) cellSize = 1;
  const cols = 2097152;
  const cBias = 1048576;
  const cells = new Map();
  const large = [];

  for (let k = 0; k < count; k++) {
    const p = indices[k] * 4;
    const c0 = Math.floor((bb[p] - gx0) / cellSize);
    const r0 = Math.floor((bb[p + 1] - gy0) / cellSize);
    const c1 = Math.floor((bb[p + 2] - gx0) / cellSize);
    const r1 = Math.floor((bb[p + 3] - gy0) / cellSize);
    const spanCells = (c1 - c0 + 1) * (r1 - r0 + 1);
    if (spanCells > MAX_POLY_CELLS) {
      large.push(k);
      continue;
    }
    for (let r = r0; r <= r1; r++) {
      const rKey = r * cols;
      for (let c = c0; c <= c1; c++) {
        const key = rKey + (c + cBias);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(k);
      }
    }
  }

  return { cells, large, cellSize, ox: gx0, oy: gy0, cols, cBias };
}

/**
 * 收集图层在当前范围内的图元索引
 */
function collectLayerIndices(layer, viewBox, marginDb) {
  const n = layer.n.length;
  if (!viewBox) {
    const out = new Uint32Array(n);
    for (let i = 0; i < n; i++) out[i] = i;
    return out;
  }
  const vx0 = viewBox.x0 - marginDb;
  const vy0 = viewBox.y0 - marginDb;
  const vx1 = viewBox.x1 + marginDb;
  const vy1 = viewBox.y1 + marginDb;
  const bb = layer.bb;
  const list = [];
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (bb[p + 2] < vx0 || bb[p] > vx1 || bb[p + 3] < vy0 || bb[p + 1] > vy1) continue;
    list.push(i);
  }
  return Uint32Array.from(list);
}

/**
 * 创建可分片、可取消、实时回报进度的异步 DRC 检查器
 *
 * @param {object} scene     gds.js 生成的场景对象
 * @param {object} rawConfig 规则配置（见 DEFAULT_CONFIG）
 * @param {object} callbacks { onProgress(info), onDone(result), sliceMs }
 */
function createDrcRunner(scene, rawConfig, callbacks) {
  const cfg = Object.assign({}, DEFAULT_CONFIG, rawConfig || {});
  const cbs = callbacks || {};
  const sliceMs = Math.max(4, Math.min(40, cbs.sliceMs || 14));
  const dbUnitUm = (scene && scene.dbUnitUm) || 0.001;
  const coords = (scene && scene.coords) || new Float32Array(0);
  const layers = (scene && scene.layers) || [];
  const maxErrors = Math.max(10, Math.min(2000, Math.floor(cfg.maxErrors || 300)));

  const minWidthUm = Math.max(0, Number(cfg.minWidthUm) || 0);
  const minSpaceUm = Math.max(0, Number(cfg.minSpaceUm) || 0);
  const minAngleDeg = Math.max(1, Math.min(179, Number(cfg.minAngleDeg) || 45));
  const breakMaxGapUm = Math.max(0, Number(cfg.breakMaxGapUm) || 0);
  const breakMaxWidthUm = Math.max(0.5, Number(cfg.breakMaxWidthUm) || 4.0);

  const highPrecision = !!(scene && scene.highPrecision);
  const eps = Math.max(1e-6, highPrecision ? 1e-5 : 1e-3);
  const minWidthDb = minWidthUm / dbUnitUm;
  const minSpaceDb = minSpaceUm / dbUnitUm;
  const breakMaxGapDb = breakMaxGapUm / dbUnitUm;
  const breakMinWDb = Math.max(0.15 / dbUnitUm, eps * 20);
  // 候选端面提取允许低至 40nm 的子条，以便 4×125nm 等多路纵切波导先进入材料并集测宽，再按 breakMinWDb (150nm) 统一判定
  const breakRawMinWDb = Math.max(0.04 / dbUnitUm, eps * 20);
  const breakMaxWDb = Math.max(breakMinWDb * 2, breakMaxWidthUm / dbUnitUm);
  const minEdgeDb = Math.max(eps * 10, 0.002 / dbUnitUm); // 2nm 噪底，忽略亚纳米量化锯齿
  const viewBox = cfg.scope === 'viewport' && cfg.viewBox ? cfg.viewBox : null;

  // 选出参与 单层规则（线宽/间距/尖角）的图层
  const targetLayerIndices = [];
  if (typeof cfg.targetLayerIndex === 'number' && cfg.targetLayerIndex >= 0 && cfg.targetLayerIndex < layers.length) {
    targetLayerIndices.push(cfg.targetLayerIndex);
  } else {
    for (let i = 0; i < layers.length; i++) {
      if (layers[i].visible !== false) targetLayerIndices.push(i);
    }
  }

  // 构建有序任务列表（每个任务代表一个「规则 × 图层」阶段，方便精确算总进度）
  const tasks = [];
  const indexCache = Object.create(null);
  const getIndices = (li, margin) => {
    const key = li + ':' + (margin > 0 ? Math.round(margin * 10) : 0);
    if (!indexCache[key]) {
      indexCache[key] = collectLayerIndices(layers[li], viewBox, margin);
    }
    return indexCache[key];
  };

  // 统计本次涉及检查的图层与原始图元覆盖率（防止采样抽空或 0 图元覆盖误判“通过”）
  const checkedLayerSet = Object.create(null);
  const markCheckedLayer = (li) => {
    if (li >= 0 && li < layers.length) checkedLayerSet[li] = true;
  };
  const appliedRules = [];
  if (cfg.enableWidth && minWidthUm > 0) {
    appliedRules.push('线宽≥' + formatUm(minWidthUm));
    for (let k = 0; k < targetLayerIndices.length; k++) {
      const li = targetLayerIndices[k];
      markCheckedLayer(li);
      const idx = getIndices(li, 0);
      if (idx.length > 0) {
        // 视野模式下扩展近邻上下文，避免视口边缘处的拼接图元因邻块落在视野外而被误判为细线
        const ctxIdx = viewBox ? getIndices(li, Math.max(minWidthDb * 2, 1)) : idx;
        tasks.push({
          type: RULE_TYPES.WIDTH,
          label: '检查最小线宽 · ' + layers[li].label,
          li,
          indices: idx,
          ctxIndices: ctxIdx,
          total: idx.length,
          cursor: 0,
          grid: null,
          stampArr: null,
          stampVal: 0,
          dedup: Object.create(null),
        });
      }
    }
  }

  if (cfg.enableSpace && minSpaceUm > 0) {
    appliedRules.push('间距≥' + formatUm(minSpaceUm));
    for (let k = 0; k < targetLayerIndices.length; k++) {
      const li = targetLayerIndices[k];
      markCheckedLayer(li);
      const idx = getIndices(li, minSpaceDb);
      if (idx.length >= 1) {
        tasks.push({
          type: RULE_TYPES.SPACE,
          label: '检查最小间距 · ' + layers[li].label,
          li,
          indices: idx,
          total: idx.length,
          cursor: 0,
          grid: null,
          stampArr: null,
          stampVal: 0,
        });
      }
    }
  }

  if (cfg.enableAngle && minAngleDeg > 0) {
    appliedRules.push('尖角≥' + minAngleDeg + '°');
    for (let k = 0; k < targetLayerIndices.length; k++) {
      const li = targetLayerIndices[k];
      markCheckedLayer(li);
      const idx = getIndices(li, 0);
      if (idx.length > 0) {
        tasks.push({
          type: RULE_TYPES.ANGLE,
          label: '检查尖角 · ' + layers[li].label,
          li,
          indices: idx,
          total: idx.length,
          cursor: 0,
        });
      }
    }
  }

  if (cfg.enableOverlap && layers.length >= 2) {
    const la = Number(cfg.overlapLayerA);
    const lb = Number(cfg.overlapLayerB);
    if (la >= 0 && la < layers.length && lb >= 0 && lb < layers.length && la !== lb) {
      appliedRules.push('重叠:' + layers[la].label + '∩' + layers[lb].label);
      markCheckedLayer(la);
      markCheckedLayer(lb);
      const idxA = getIndices(la, 0);
      const idxB = getIndices(lb, 0);
      if (idxA.length > 0 && idxB.length > 0) {
        tasks.push({
          type: RULE_TYPES.OVERLAP,
          label: '检查层重叠 · ' + layers[la].label + ' ∩ ' + layers[lb].label,
          la,
          lb,
          idxA,
          idxB,
          total: idxA.length,
          cursor: 0,
          gridB: null,
          stampArr: null,
          stampVal: 0,
        });
      }
    }
  }

  if (cfg.enableBreak && breakMaxGapUm > 0) {
    appliedRules.push('波导断点≤' + formatUm(breakMaxGapUm));
    for (let k = 0; k < targetLayerIndices.length; k++) {
      const li = targetLayerIndices[k];
      markCheckedLayer(li);
      const idx = getIndices(li, 0);
      if (idx.length > 0) {
        const margin = Math.max(breakMaxGapDb * 2, breakMaxWDb);
        const ctxIdx = viewBox ? getIndices(li, margin) : idx;
        tasks.push({
          type: RULE_TYPES.BREAK,
          label: '检查波导断点 · ' + layers[li].label,
          li,
          indices: idx,
          ctxIndices: ctxIdx,
          // 总工作量 = 端口提取阶段 + 断点判定阶段（用于平滑推进进度条）
          total: ctxIdx.length + idx.length,
          cursor: 0,
          phase: 0, // 0: 建网格并提取端口, 1: 逐端口判连通/断口/错位
          extractCursor: 0,
          checkCursor: 0,
          polyGrid: null,
          stampArr: null,
          stampVal: 0,
          ports: [],
          portGrid: null,
          portCellSize: 1,
          inScopePolySet: null,
          dedup: Object.create(null),
        });
      }
    }
  }

  const checkedLayerKeys = Object.keys(checkedLayerSet);
  const checkedLayers = [];
  const missingLayerNotes = [];
  let totalSourcePolys = 0;
  let retainedPolys = 0;
  for (let i = 0; i < checkedLayerKeys.length; i++) {
    const L = layers[Number(checkedLayerKeys[i])];
    const ret = L.n ? L.n.length : 0;
    const src = L.totalCount || ret;
    totalSourcePolys += src;
    retainedPolys += ret;
    checkedLayers.push(L.label);
    if (src > ret) {
      missingLayerNotes.push(L.label + ' 仅保留 ' + ret + '/' + src);
    }
  }

  let totalWork = 0;
  for (let i = 0; i < tasks.length; i++) totalWork += tasks[i].total;

  const errors = [];
  let doneWork = 0;
  let taskIdx = 0;
  let startedAt = 0;
  let timer = null;
  let finished = false;
  let cancelled = false;
  let hitCap = false;
  let lastProgressAt = 0;
  let breakValidPortCount = 0;

  function pushError(err) {
    // 视野模式兜底约束：确保所有上报违规的定位锚点严格落在当前视野范围内
    if (viewBox && !pointInViewBox(err.cx, err.cy, viewBox, eps)) {
      return true;
    }
    err.id = 'drc_' + (errors.length + 1);
    errors.push(err);
    if (errors.length >= maxErrors) {
      hitCap = true;
      return false;
    }
    return true;
  }

  function emitProgress(force) {
    if (typeof cbs.onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 65) return;
    lastProgressAt = now;
    const pct = totalWork > 0 ? Math.min(99, Math.floor((doneWork / totalWork) * 100)) : 100;
    const curTask = tasks[taskIdx];
    cbs.onProgress({
      percent: finished ? 100 : pct,
      stageText: curTask ? curTask.label : '整理检查结果…',
      processed: doneWork,
      total: totalWork,
      errorCount: errors.length,
      elapsedMs: startedAt ? now - startedAt : 0,
    });
  }

  function complete() {
    if (finished) return;
    finished = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const elapsedMs = startedAt ? Date.now() - startedAt : 0;
    const counts = { all: errors.length, width: 0, space: 0, angle: 0, overlap: 0, break: 0 };
    for (let i = 0; i < errors.length; i++) {
      const t = errors[i].type;
      if (counts[t] !== undefined) counts[t]++;
    }
    if (typeof cbs.onProgress === 'function') {
      cbs.onProgress({
        percent: cancelled ? (totalWork > 0 ? Math.floor((doneWork / totalWork) * 100) : 0) : 100,
        stageText: cancelled ? '已停止检查' : '检查完成',
        processed: doneWork,
        total: totalWork,
        errorCount: errors.length,
        elapsedMs,
      });
    }
    const sampled = !!(scene && scene.stats && (scene.stats.sampled || scene.stats.truncated));
    const maxDepthHit = (scene && scene.stats && scene.stats.maxDepthHit) || 0;
    const missingRefHit = (scene && scene.stats && scene.stats.missingRefHit) || 0;
    const cycleRefHit = (scene && scene.stats && scene.stats.cycleRefHit) || 0;
    const incompleteFile = !!(scene && scene.incomplete);
    const partialReasons = [];
    if (cancelled) partialReasons.push('检查已提前停止，仅完成 ' + doneWork + '/' + totalWork + ' 项');
    if (hitCap) partialReasons.push('已达单次上限 ' + maxErrors + ' 条，建议缩小视野分块排查');
    if (sampled) partialReasons.push('版图已采样（仅检查当前保留图形）');
    if (missingLayerNotes.length > 0) partialReasons.push('部分层图元未保留完整：' + missingLayerNotes.slice(0, 3).join('、'));
    if (maxDepthHit > 0) partialReasons.push('存在 ' + maxDepthHit + ' 处超深层引用未展开');
    if (missingRefHit > 0) partialReasons.push('存在 ' + missingRefHit + ' 处缺失单元引用未展开');
    if (cycleRefHit > 0) partialReasons.push('存在 ' + cycleRefHit + ' 处循环单元引用已跳过');
    if (incompleteFile) partialReasons.push('原始 GDS 文件不完整');

    const hasPartial = !!(
      hitCap ||
      sampled ||
      missingLayerNotes.length > 0 ||
      maxDepthHit > 0 ||
      missingRefHit > 0 ||
      cycleRefHit > 0 ||
      incompleteFile
    );
    const breakOnlyZeroPorts =
      cfg.enableBreak &&
      !cfg.enableWidth &&
      !cfg.enableSpace &&
      !cfg.enableAngle &&
      !cfg.enableOverlap &&
      breakValidPortCount === 0 &&
      errors.length === 0;
    const emptyReason = breakOnlyZeroPorts
      ? '未识别到可检查波导端面（仅检查 ' + formatUm(breakMinWDb * dbUnitUm) + '~' + formatUm(breakMaxWDb * dbUnitUm) + ' 波导）'
      : '';
    let status;
    if (cancelled) status = 'cancelled';
    else if (doneWork === 0 || breakOnlyZeroPorts) status = 'empty';
    else if (errors.length > 0) status = 'fail';
    else if (hasPartial) status = 'partial';
    else status = 'pass';

    const finalAppliedRules = appliedRules.map((r) => {
      if (r.indexOf('波导断点≤') === 0) {
        return (
          r +
          '（识别 ' +
          breakValidPortCount +
          ' 端面，宽 ' +
          formatUm(breakMinWDb * dbUnitUm) +
          '~' +
          formatUm(breakMaxWDb * dbUnitUm) +
          '）'
        );
      }
      return r;
    });

    if (typeof cbs.onDone === 'function') {
      cbs.onDone({
        errors,
        counts,
        status,
        emptyReason,
        partial: hasPartial || cancelled,
        partialReasons,
        cancelled,
        hitCap,
        maxErrors,
        processed: doneWork,
        total: totalWork,
        totalSourcePolys,
        retainedPolys,
        checkedLayers,
        appliedRules: finalAppliedRules,
        breakStats: cfg.enableBreak
          ? {
              portCount: breakValidPortCount,
              minWidthUm: breakMinWDb * dbUnitUm,
              maxWidthUm: breakMaxWDb * dbUnitUm,
            }
          : null,
        activeCell: (scene && (scene.topCell || scene.activeCell)) || '',
        elapsedMs,
        sampled,
        maxDepthHit,
        missingRefHit,
        cycleRefHit,
        scope: viewBox ? 'viewport' : 'all',
        viewBox: viewBox ? { x0: viewBox.x0, y0: viewBox.y0, x1: viewBox.x1, y1: viewBox.y1 } : null,
      });
    }
  }

  // 推进一个时间片，返回 true 表示已完成
  function step(budgetMs) {
    if (finished || cancelled) return true;
    if (!startedAt) startedAt = Date.now();
    if (tasks.length === 0) {
      complete();
      return true;
    }

    const deadline = Date.now() + (budgetMs > 0 ? budgetMs : sliceMs);

    while (taskIdx < tasks.length && !hitCap && !cancelled) {
      const task = tasks[taskIdx];

      if (task.type === RULE_TYPES.WIDTH) {
        const L = layers[task.li];
        const idx = task.indices;
        const ctxIdx = task.ctxIndices || idx;
        const o = L.o;
        const nArr = L.n;
        const bb = L.bb;
        if (!task.grid && ctxIdx.length > 1) {
          task.grid = createSpatialGrid(L, ctxIdx, minWidthDb);
          task.stampArr = new Int32Array(ctxIdx.length);
          task.stampVal = 0;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        const grid = task.grid;
        const stampArr = task.stampArr;
        const neighBuf = [];

        while (task.cursor < idx.length) {
          const ka = task.cursor++;
          const pi = idx[ka];
          doneWork++;
          const p4 = pi * 4;
          const ax0 = bb[p4];
          const ay0 = bb[p4 + 1];
          const ax1 = bb[p4 + 2];
          const ay1 = bb[p4 + 3];

          // 先找可能与当前图形贴合/重叠的同层近邻（包含视野外接壤邻块，用于融合拼接导线/多孔阵列块，消除假细线）
          neighBuf.length = 0;
          if (grid) {
            const { cells, large, cellSize, ox, oy, cols, cBias } = grid;
            const c0 = Math.floor((ax0 - minWidthDb - ox) / cellSize);
            const r0 = Math.floor((ay0 - minWidthDb - oy) / cellSize);
            const c1 = Math.floor((ax1 + minWidthDb - ox) / cellSize);
            const r1 = Math.floor((ay1 + minWidthDb - oy) / cellSize);
            task.stampVal++;
            const stamp = task.stampVal;
            const addIfNear = (kb) => {
              if (stampArr[kb] === stamp) return;
              stampArr[kb] = stamp;
              const piB = ctxIdx[kb];
              if (piB === pi) return;
              const p4B = piB * 4;
              if (bbDist2(ax0, ay0, ax1, ay1, bb[p4B], bb[p4B + 1], bb[p4B + 2], bb[p4B + 3]) <= minWidthDb * minWidthDb) {
                neighBuf.push(piB);
              }
            };
            const qCells = (c1 - c0 + 1) * (r1 - r0 + 1);
            if (qCells <= MAX_POLY_CELLS * 2) {
              for (let r = r0; r <= r1; r++) {
                const rKey = r * cols;
                for (let c = c0; c <= c1; c++) {
                  const bucket = cells.get(rKey + (c + cBias));
                  if (!bucket) continue;
                  for (let b = 0; b < bucket.length; b++) addIfNear(bucket[b]);
                }
              }
            } else {
              for (let kb = 0; kb < ctxIdx.length; kb++) addIfNear(kb);
            }
            for (let b = 0; b < large.length; b++) addIfNear(large[b]);
          }

          const hit = checkPolyMinWidth(
            coords,
            o[pi] * 2,
            nArr[pi],
            ax0,
            ay0,
            ax1,
            ay1,
            minWidthDb,
            eps,
            L,
            pi,
            neighBuf,
            !!(scene && scene.highPrecision),
            viewBox
          );
          if (hit) {
            const cx = (hit.p1x + hit.p2x) * 0.5;
            const cy = (hit.p1y + hit.p2y) * 0.5;
            const dk =
              neighBuf.length > 0
                ? Math.round(cx / Math.max(minWidthDb * 0.5, eps)) + ',' + Math.round(cy / Math.max(minWidthDb * 0.5, eps))
                : '';
            if (!dk || !task.dedup[dk]) {
              if (dk) task.dedup[dk] = 1;
              const measuredUm = hit.measured * dbUnitUm;
              const ok = pushError({
                type: RULE_TYPES.WIDTH,
                typeLabel: '线宽',
                layer: L.label,
                layerColor: L.color || '#ef4444',
                summary: '线宽 ' + formatUm(measuredUm) + ' < ' + formatUm(minWidthUm),
                measuredUm,
                ruleUm: minWidthUm,
                cx,
                cy,
                x0: hit.x0,
                y0: hit.y0,
                x1: hit.x1,
                y1: hit.y1,
                p1x: hit.p1x,
                p1y: hit.p1y,
                p2x: hit.p2x,
                p2y: hit.p2y,
              });
              if (!ok) break;
            }
          }
          if ((task.cursor & 31) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
      } else if (task.type === RULE_TYPES.SPACE) {
        const L = layers[task.li];
        const idx = task.indices;
        const o = L.o;
        const nArr = L.n;
        const bb = L.bb;
        if (!task.grid) {
          task.grid = createSpatialGrid(L, idx, minSpaceDb);
          task.stampArr = new Int32Array(idx.length);
          task.stampVal = 0;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        const { cells, large, cellSize, ox, oy, cols, cBias } = task.grid;
        const stampArr = task.stampArr;
        const touchNeigh = [];

        while (task.cursor < idx.length) {
          const ka = task.cursor++;
          doneWork++;
          const piA = idx[ka];
          const p4A = piA * 4;
          const ax0 = bb[p4A];
          const ay0 = bb[p4A + 1];
          const ax1 = bb[p4A + 2];
          const ay1 = bb[p4A + 3];

          const c0 = Math.floor((ax0 - minSpaceDb - ox) / cellSize);
          const r0 = Math.floor((ay0 - minSpaceDb - oy) / cellSize);
          const c1 = Math.floor((ax1 + minSpaceDb - ox) / cellSize);
          const r1 = Math.floor((ay1 + minSpaceDb - oy) / cellSize);

          task.stampVal++;
          const stamp = task.stampVal;
          touchNeigh.length = 0;
          const testCandidate = (kb) => {
            if (kb === ka || stampArr[kb] === stamp) return true;
            stampArr[kb] = stamp;
            const piB = idx[kb];
            const p4B = piB * 4;
            if (bbDist2(ax0, ay0, ax1, ay1, bb[p4B], bb[p4B + 1], bb[p4B + 2], bb[p4B + 3]) <= eps * eps) {
              touchNeigh.push(piB);
            }
            if (kb < ka) return true;
            const hit = checkPolyPairSpacing(
              coords,
              o[piA] * 2,
              nArr[piA],
              ax0,
              ay0,
              ax1,
              ay1,
              o[piB] * 2,
              nArr[piB],
              bb[p4B],
              bb[p4B + 1],
              bb[p4B + 2],
              bb[p4B + 3],
              minSpaceDb,
              eps,
              viewBox
            );
            if (hit) {
              const measuredUm = hit.measured * dbUnitUm;
              return pushError({
                type: RULE_TYPES.SPACE,
                typeLabel: '间距',
                layer: L.label,
                layerColor: L.color || '#f97316',
                summary: '间距 ' + formatUm(measuredUm) + ' < ' + formatUm(minSpaceUm),
                measuredUm,
                ruleUm: minSpaceUm,
                cx: (hit.p1x + hit.p2x) * 0.5,
                cy: (hit.p1y + hit.p2y) * 0.5,
                x0: hit.x0,
                y0: hit.y0,
                x1: hit.x1,
                y1: hit.y1,
                p1x: hit.p1x,
                p1y: hit.p1y,
                p2x: hit.p2x,
                p2y: hit.p2y,
              });
            }
            return true;
          };

          // 防止单个超大图形跨格过多导致查询过慢
          const queryCells = (c1 - c0 + 1) * (r1 - r0 + 1);
          if (queryCells <= MAX_POLY_CELLS * 2) {
            outer: for (let r = r0; r <= r1; r++) {
              const rKey = r * cols;
              for (let c = c0; c <= c1; c++) {
                const bucket = cells.get(rKey + (c + cBias));
                if (!bucket) continue;
                for (let b = 0; b < bucket.length; b++) {
                  if (!testCandidate(bucket[b])) break outer;
                }
              }
            }
          } else {
            // 超大图形：线性快筛 bbox 距离
            for (let kb = 0; kb < idx.length; kb++) {
              if (!testCandidate(kb)) break;
            }
          }
          if (!hitCap && large.length > 0) {
            for (let b = 0; b < large.length; b++) {
              if (!testCandidate(large[b])) break;
            }
          }

          // 同一图形内部窄凹槽/缺口检查（如 U 形/梳状开口 < minSpace）
          if (!hitCap && nArr[piA] > 4) {
            const notchHit = checkPolySelfNotch(
              coords,
              o[piA] * 2,
              nArr[piA],
              minSpaceDb,
              eps,
              L,
              touchNeigh,
              !!(scene && scene.highPrecision),
              ax0,
              ay0,
              viewBox
            );
            if (notchHit) {
              const measuredUm = notchHit.measured * dbUnitUm;
              pushError({
                type: RULE_TYPES.SPACE,
                typeLabel: '间距',
                layer: L.label,
                layerColor: L.color || '#f97316',
                summary: '凹槽间距 ' + formatUm(measuredUm) + ' < ' + formatUm(minSpaceUm),
                measuredUm,
                ruleUm: minSpaceUm,
                cx: (notchHit.p1x + notchHit.p2x) * 0.5,
                cy: (notchHit.p1y + notchHit.p2y) * 0.5,
                x0: notchHit.x0,
                y0: notchHit.y0,
                x1: notchHit.x1,
                y1: notchHit.y1,
                p1x: notchHit.p1x,
                p1y: notchHit.p1y,
                p2x: notchHit.p2x,
                p2y: notchHit.p2y,
              });
            }
          }

          if (hitCap) break;
          if ((task.cursor & 7) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
      } else if (task.type === RULE_TYPES.ANGLE) {
        const L = layers[task.li];
        const idx = task.indices;
        const o = L.o;
        const nArr = L.n;
        const bb = L.bb;
        while (task.cursor < idx.length) {
          const pi = idx[task.cursor++];
          doneWork++;
          const p4 = pi * 4;
          const hit = checkPolyAcuteAngle(
            coords,
            o[pi] * 2,
            nArr[pi],
            bb[p4],
            bb[p4 + 1],
            bb[p4 + 2],
            bb[p4 + 3],
            minAngleDeg,
            eps,
            minEdgeDb,
            viewBox
          );
          if (hit) {
            const degStr = hit.angleDeg.toFixed(1).replace(/\.0$/, '') + '°';
            const ok = pushError({
              type: RULE_TYPES.ANGLE,
              typeLabel: '尖角',
              layer: L.label,
              layerColor: L.color || '#eab308',
              summary: (hit.isConvex ? '尖角 ' : '尖缺口 ') + degStr + ' < ' + minAngleDeg + '°',
              angleDeg: hit.angleDeg,
              ruleDeg: minAngleDeg,
              cx: hit.vx,
              cy: hit.vy,
              x0: hit.x0,
              y0: hit.y0,
              x1: hit.x1,
              y1: hit.y1,
              p1x: hit.p1x,
              p1y: hit.p1y,
              p2x: hit.p2x,
              p2y: hit.p2y,
            });
            if (!ok) break;
          }
          if ((task.cursor & 63) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
      } else if (task.type === RULE_TYPES.OVERLAP) {
        const LA = layers[task.la];
        const LB = layers[task.lb];
        const idxA = task.idxA;
        const idxB = task.idxB;
        const oA = LA.o;
        const nA = LA.n;
        const bbA = LA.bb;
        const oB = LB.o;
        const nB = LB.n;
        const bbB = LB.bb;

        if (!task.gridB) {
          task.gridB = createSpatialGrid(LB, idxB, 0);
          task.stampArr = new Int32Array(idxB.length);
          task.stampVal = 0;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        const { cells, large, cellSize, ox, oy, cols, cBias } = task.gridB;
        const stampArr = task.stampArr;

        while (task.cursor < idxA.length) {
          const ka = task.cursor++;
          doneWork++;
          const piA = idxA[ka];
          const p4A = piA * 4;
          const ax0 = bbA[p4A];
          const ay0 = bbA[p4A + 1];
          const ax1 = bbA[p4A + 2];
          const ay1 = bbA[p4A + 3];

          const c0 = Math.floor((ax0 - ox) / cellSize);
          const r0 = Math.floor((ay0 - oy) / cellSize);
          const c1 = Math.floor((ax1 - ox) / cellSize);
          const r1 = Math.floor((ay1 - oy) / cellSize);

          task.stampVal++;
          const stamp = task.stampVal;
          const testCandidate = (kb) => {
            if (stampArr[kb] === stamp) return true;
            stampArr[kb] = stamp;
            const piB = idxB[kb];
            const p4B = piB * 4;
            const hit = checkPolyPairOverlap(
              coords,
              oA[piA] * 2,
              nA[piA],
              ax0,
              ay0,
              ax1,
              ay1,
              oB[piB] * 2,
              nB[piB],
              bbB[p4B],
              bbB[p4B + 1],
              bbB[p4B + 2],
              bbB[p4B + 3],
              eps,
              viewBox
            );
            if (hit) {
              const owUm = hit.ow * dbUnitUm;
              const ohUm = hit.oh * dbUnitUm;
              return pushError({
                type: RULE_TYPES.OVERLAP,
                typeLabel: '重叠',
                layer: LA.label + ' ∩ ' + LB.label,
                layerColor: '#9333ea',
                summary: '层重叠（包围范围 ' + formatUm(owUm) + ' × ' + formatUm(ohUm) + '）',
                cx: hit.cx,
                cy: hit.cy,
                x0: hit.x0,
                y0: hit.y0,
                x1: hit.x1,
                y1: hit.y1,
              });
            }
            return true;
          };

          const queryCells = (c1 - c0 + 1) * (r1 - r0 + 1);
          if (queryCells <= MAX_POLY_CELLS * 2) {
            outerOv: for (let r = r0; r <= r1; r++) {
              const rKey = r * cols;
              for (let c = c0; c <= c1; c++) {
                const bucket = cells.get(rKey + (c + cBias));
                if (!bucket) continue;
                for (let b = 0; b < bucket.length; b++) {
                  if (!testCandidate(bucket[b])) break outerOv;
                }
              }
            }
          } else {
            for (let kb = 0; kb < idxB.length; kb++) {
              if (!testCandidate(kb)) break;
            }
          }
          if (!hitCap && large.length > 0) {
            for (let b = 0; b < large.length; b++) {
              if (!testCandidate(large[b])) break;
            }
          }

          if (hitCap) break;
          if ((task.cursor & 7) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
      } else if (task.type === RULE_TYPES.BREAK) {
        const L = layers[task.li];
        const idx = task.indices;
        const ctxIdx = task.ctxIndices || idx;
        const o = L.o;
        const nArr = L.n;
        const bb = L.bb;

        if (!task.polyGrid) {
          task.polyGrid = createSpatialGrid(L, ctxIdx, Math.max(breakMaxGapDb, breakMaxWDb * 0.65));
          task.stampArr = new Int32Array(ctxIdx.length);
          task.stampVal = 0;
          const scopeSet = Object.create(null);
          for (let i = 0; i < idx.length; i++) scopeSet[idx[i]] = 1;
          task.inScopePolySet = scopeSet;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }

        // 阶段 0：分帧提取全部上下文多边形的波导端面端口
        if (task.phase === 0) {
          while (task.extractCursor < ctxIdx.length) {
            const pi = ctxIdx[task.extractCursor++];
            task.cursor++;
            doneWork++;
            const p4 = pi * 4;
            extractWaveguidePorts(
              coords,
              o[pi] * 2,
              nArr[pi],
              bb[p4],
              bb[p4 + 1],
              bb[p4 + 2],
              bb[p4 + 3],
              pi,
              breakRawMinWDb,
              breakMaxWDb,
              eps,
              highPrecision,
              dbUnitUm,
              task.ports
            );
            if ((task.extractCursor & 31) === 0 && Date.now() >= deadline) {
              emitProgress(false);
              return false;
            }
          }
          // 端口空间哈希表（加速端面对端面的断口与错位检索）
          const pCell = Math.max(breakMaxGapDb * 2, breakMaxWDb, 1);
          const pGrid = new Map();
          for (let i = 0; i < task.ports.length; i++) {
            const pt = task.ports[i];
            const key = Math.floor(pt.x / pCell) + ':' + Math.floor(pt.y / pCell);
            let arr = pGrid.get(key);
            if (!arr) {
              arr = [];
              pGrid.set(key, arr);
            }
            arr.push(i);
          }
          task.portGrid = pGrid;
          task.portCellSize = pCell;
          task.phase = 1;
          // 同步校正剩余进度，保证进度平滑走向 100%
          const targetTotal = ctxIdx.length + task.ports.length;
          totalWork += targetTotal - task.total;
          task.total = targetTotal;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }

        // 阶段 1：逐端口检查真实波导侧壁外空腔 -> 端面连通性 -> 对向端面断口/错位 -> 端面正前方近距离未接通目标
        if (task.phase === 1) {
          const ports = task.ports;
          const pGrid = task.portGrid;
          const pCell = task.portCellSize;
          const scopeSet = task.inScopePolySet;
          const { cells, large, cellSize, ox, oy, cols, cBias } = task.polyGrid;
          const stampArr = task.stampArr;
          if (!task.physSegCache) task.physSegCache = new Map();
          const physSegCache = task.physSegCache;
          const neighPolys = [];
          const auxPolys = [];

          const queryPolysInBox = (qx0, qy0, qx1, qy1, excludePi, outList) => {
            outList.length = 0;
            const c0 = Math.floor((qx0 - ox) / cellSize);
            const r0 = Math.floor((qy0 - oy) / cellSize);
            const c1 = Math.floor((qx1 - ox) / cellSize);
            const r1 = Math.floor((qy1 - oy) / cellSize);
            task.stampVal++;
            const stamp = task.stampVal;
            const addCand = (kb) => {
              if (stampArr[kb] === stamp) return;
              stampArr[kb] = stamp;
              const piB = ctxIdx[kb];
              if (piB === excludePi) return;
              const p4B = piB * 4;
              if (bb[p4B + 2] < qx0 || bb[p4B] > qx1 || bb[p4B + 3] < qy0 || bb[p4B + 1] > qy1) return;
              outList.push(piB);
            };
            const qCells = (c1 - c0 + 1) * (r1 - r0 + 1);
            if (qCells <= MAX_POLY_CELLS * 2) {
              for (let r = r0; r <= r1; r++) {
                const rKey = r * cols;
                for (let c = c0; c <= c1; c++) {
                  const bucket = cells.get(rKey + (c + cBias));
                  if (!bucket) continue;
                  for (let b = 0; b < bucket.length; b++) addCand(bucket[b]);
                }
              }
            } else {
              for (let kb = 0; kb < ctxIdx.length; kb++) addCand(kb);
            }
            for (let b = 0; b < large.length; b++) addCand(large[b]);
          };

          const isPointInPolyIdx = (px, py, piB) => {
            const p4B = piB * 4;
            if (px < bb[p4B] - eps || px > bb[p4B + 2] + eps || py < bb[p4B + 1] - eps || py > bb[p4B + 3] + eps) {
              return false;
            }
            const offB = o[piB] * 2;
            return pointInPoly(px, py, coords, offB, effectiveVertCount(coords, offB, nArr[piB], eps));
          };

          const isPointInAny = (px, py, list) => {
            for (let k = 0; k < list.length; k++) {
              if (isPointInPolyIdx(px, py, list[k])) return true;
            }
            return false;
          };

          // 验证端口是否为独立波导通道（或沿长边切分的同层连续窄波导）：
          // 1) 若两侧壁外贴均为空腔 -> 直接通过；
          // 2) 若侧壁紧贴同层邻接图元 -> 用同层连续材料并集测宽，若合并后总宽仍在波导范围且满足细长比（如 500nm 波导纵切为两块 250nm），自动合并为完整波导端面；若合并后是宽平板/多孔阵列则剔除。
          if (!task.mergedPortDedup) task.mergedPortDedup = Object.create(null);
          if (!task.wideSlabCache) task.wideSlabCache = new Map();
          const wideSlabCache = task.wideSlabCache;
          const slabLineKey = (p1x, p1y, ux, uy) => {
            const flip = uy < -1e-6 || (Math.abs(uy) <= 1e-6 && ux < 0);
            const cux = flip ? -ux : ux;
            const cuy = flip ? -uy : uy;
            const qAng = Math.abs(cuy) <= 1e-5 ? 0 : Math.abs(cux) <= 1e-5 ? 157 : Math.round(Math.atan2(cuy, cux) * 100);
            const dist = p1x * -cuy + p1y * cux;
            const qDist = Math.round(dist * 0.5);
            return { key: qAng + ':' + qDist, cux, cuy };
          };
          const isPortLateralFree = (pt) => {
            if (pt.lateralFree !== null) return pt.lateralFree;
            const x0 = Math.min(pt.lx1, pt.rx1, pt.lx2, pt.rx2) - eps * 4;
            const y0 = Math.min(pt.ly1, pt.ry1, pt.ly2, pt.ry2) - eps * 4;
            const x1 = Math.max(pt.lx1, pt.rx1, pt.lx2, pt.rx2) + eps * 4;
            const y1 = Math.max(pt.ly1, pt.ry1, pt.ly2, pt.ry2) + eps * 4;
            queryPolysInBox(x0, y0, x1, y1, pt.polyIdx, auxPolys);
            const blocked =
              auxPolys.length > 0 &&
              (isPointInAny(pt.lx1, pt.ly1, auxPolys) ||
                isPointInAny(pt.rx1, pt.ry1, auxPolys) ||
                isPointInAny(pt.lx2, pt.ly2, auxPolys) ||
                isPointInAny(pt.rx2, pt.ry2, auxPolys));
            if (!blocked) {
              // 独立波导端面必须满足物理波导最小宽度（排除孤立 <150nm 细线/字体笔画）
              const ok = pt.w >= breakMinWDb;
              pt.lateralFree = ok;
              return ok;
            }

            // 宽平板连续区间缓存：若本端口 s1 截面落在已测得的 >breakMaxWDb 连续实心宽板区间内，O(1) 直接剔除
            const s1dx = pt.p1Rx - pt.p1Lx;
            const s1dy = pt.p1Ry - pt.p1Ly;
            const s1Len = Math.hypot(s1dx, s1dy) || 1;
            const s1Info = slabLineKey(pt.p1Lx, pt.p1Ly, s1dx / s1Len, s1dy / s1Len);
            const tMid = ((pt.p1Lx + pt.p1Rx) * 0.5) * s1Info.cux + ((pt.p1Ly + pt.p1Ry) * 0.5) * s1Info.cuy;
            const cachedSpans = wideSlabCache.get(s1Info.key);
            if (cachedSpans) {
              for (let ci = 0; ci < cachedSpans.length; ci += 2) {
                if (tMid >= cachedSpans[ci] && tMid <= cachedSpans[ci + 1]) {
                  pt.lateralFree = false;
                  return false;
                }
              }
            }

            // 侧壁存在邻接贴合图元：扩大至最大波导宽范围测量同层连续材料总宽度
            const padM = breakMaxWDb * 1.3;
            queryPolysInBox(pt.x - padM, pt.y - padM, pt.x + padM, pt.y + padM, pt.polyIdx, auxPolys);
            if (!auxPolys.length) {
              const ok = pt.w >= breakMinWDb;
              pt.lateralFree = ok;
              return ok;
            }
            const span1 = measureMergedSpanWidth(
              pt.p1Lx,
              pt.p1Ly,
              pt.p1Rx,
              pt.p1Ry,
              coords,
              L,
              pt.polyIdx,
              auxPolys,
              eps,
              highPrecision,
              pt.w,
              breakMaxWDb
            );
            const w1 = span1 ? span1.width : Infinity;
            if (!isFinite(w1) || w1 < breakMinWDb || w1 > breakMaxWDb) {
              if (span1 && isFinite(w1) && w1 > breakMaxWDb) {
                const ta = span1.p1x * s1Info.cux + span1.p1y * s1Info.cuy;
                const tb = span1.p2x * s1Info.cux + span1.p2y * s1Info.cuy;
                const lo = ta < tb ? ta : tb;
                const hi = ta < tb ? tb : ta;
                let arr = wideSlabCache.get(s1Info.key);
                if (!arr) {
                  arr = [];
                  wideSlabCache.set(s1Info.key, arr);
                }
                if (arr.length < 32) arr.push(lo, hi);
              }
              pt.lateralFree = false;
              return false;
            }
            // 按合并后的真实物理宽度先校核细长比，不通过直接短路跳过 span2
            const minMergedRun = Math.max(w1 * 1.55, 0.45 / dbUnitUm);
            if (pt.sideRun < minMergedRun || pt.avgRun < w1 * 1.75) {
              pt.lateralFree = false;
              return false;
            }
            const span2 = measureMergedSpanWidth(
              pt.p2Lx,
              pt.p2Ly,
              pt.p2Rx,
              pt.p2Ry,
              coords,
              L,
              pt.polyIdx,
              auxPolys,
              eps,
              highPrecision,
              pt.w,
              breakMaxWDb
            );
            const w2 = span2 ? span2.width : Infinity;
            if (!isFinite(w2) || w2 > breakMaxWDb || w2 < w1 * 0.6 || w2 > w1 * 1.65) {
              pt.lateralFree = false;
              return false;
            }
            // 将端口中心与宽度更新为合并后的完整波导端面，并验证合并端面内部连续实心（排除多孔平板）
            const s1Cx = (span1.p1x + span1.p2x) * 0.5;
            const s1Cy = (span1.p1y + span1.p2y) * 0.5;
            const projN = (pt.x - s1Cx) * pt.nx + (pt.y - s1Cy) * pt.ny;
            const mEx = s1Cx + pt.nx * projN;
            const mEy = s1Cy + pt.ny * projN;
            const inProbeM = Math.min(w1 * 0.14, pt.sideRun * 0.25);
            const solidUnion = (px, py) => isPointInPolyIdx(px, py, pt.polyIdx) || isPointInAny(px, py, auxPolys);
            if (
              !solidUnion(mEx - pt.nx * inProbeM, mEy - pt.ny * inProbeM) ||
              !solidUnion(mEx + pt.tx * (w1 * 0.35) - pt.nx * inProbeM, mEy + pt.ty * (w1 * 0.35) - pt.ny * inProbeM) ||
              !solidUnion(mEx - pt.tx * (w1 * 0.35) - pt.nx * inProbeM, mEy - pt.ty * (w1 * 0.35) - pt.ny * inProbeM)
            ) {
              pt.lateralFree = false;
              return false;
            }
            // 合并端面外侧微偏移不得被自身切分兄弟图元延伸堵死
            const mKey =
              Math.round(mEx / Math.max(w1 * 0.5, 1)) +
              ':' +
              Math.round(mEy / Math.max(w1 * 0.5, 1)) +
              ':' +
              Math.round(pt.nx * 10) +
              ':' +
              Math.round(pt.ny * 10);
            if (task.mergedPortDedup[mKey]) {
              pt.lateralFree = false;
              pt.matched = true;
              return false;
            }
            task.mergedPortDedup[mKey] = 1;
            pt.x = mEx;
            pt.y = mEy;
            pt.w = w1;
            pt.lateralFree = true;
            return true;
          };

          // 检查某端口正前方是否已经完整接通相邻同层图形
          const isPortConnected = (pt) => {
            if (pt.connected !== null) return pt.connected;
            const mag = Math.max(Math.abs(pt.x), Math.abs(pt.y), 1);
            const ulp = highPrecision ? 0 : mag * 1.1920929e-7;
            const sTol = Math.max(eps * 20, 0.05, highPrecision ? 1.05 : ulp * 2.5);
            const stepD = Math.max(sTol * 2, Math.min(pt.w * 0.08, breakMaxGapDb * 0.15));
            const r = pt.w * 0.6 + stepD * 2;
            queryPolysInBox(pt.x - r, pt.y - r, pt.x + r, pt.y + r, pt.polyIdx, auxPolys);
            if (!auxPolys.length) {
              pt.connected = false;
              return false;
            }
            const cMid = isPointInAny(pt.x + pt.nx * stepD, pt.y + pt.ny * stepD, auxPolys);
            const cL = isPointInAny(
              pt.x + pt.tx * (pt.w * 0.47) + pt.nx * stepD,
              pt.y + pt.ty * (pt.w * 0.47) + pt.ny * stepD,
              auxPolys
            );
            const cR = isPointInAny(
              pt.x - pt.tx * (pt.w * 0.47) + pt.nx * stepD,
              pt.y - pt.ty * (pt.w * 0.47) + pt.ny * stepD,
              auxPolys
            );
            pt.connected = cMid && cL && cR;
            return pt.connected;
          };

          // 惰性获取目标多边形去除虚拟桥接线后的物理边界段（避免射线命中圆孔横竖虚线）
          const getPhysicalSegs = (piB) => {
            let segs = physSegCache.get(piB);
            if (!segs) {
              const offB = o[piB] * 2;
              const nB = effectiveVertCount(coords, offB, nArr[piB], eps);
              const p4B = piB * 4;
              segs = extractPhysicalSegments(coords, offB, nB, eps, highPrecision, bb[p4B], bb[p4B + 1]);
              physSegCache.set(piB, segs);
            }
            return segs;
          };

          const minOffsetDb = Math.max(eps * 20, 0.02 / dbUnitUm); // >= 20nm 才算搭接错位，忽略亚 20nm 网格抖动

          while (task.checkCursor < ports.length && !hitCap) {
            const piIdx = task.checkCursor++;
            task.cursor++;
            doneWork++;
            const p = ports[piIdx];
            if (!scopeSet[p.polyIdx] || p.matched) continue;
            // 视野模式下仅检查落入当前视野内的波导端口，避免跨视口长波导上报屏幕外数毫米处的端点
            if (viewBox && !pointInViewBox(p.x, p.y, viewBox, 0)) continue;
            // 侧壁贴合邻接同层图元 -> 自动校核合并后连续材料宽度（支持纵切波导，剔除拼接宽平板）
            if (!isPortLateralFree(p)) continue;
            breakValidPortCount++;

            const coordMag = Math.max(Math.abs(p.x), Math.abs(p.y), 1);
            const f32Ulp = highPrecision ? 0 : coordMag * 1.1920929e-7;
            const seamTol = Math.max(eps * 20, 0.05, highPrecision ? 1.05 : f32Ulp * 2.5);
            const probeStep = Math.max(seamTol * 2, Math.min(p.w * 0.08, breakMaxGapDb * 0.15));

            // 1) 检查端面正前方近邻多边形：若左/中/右三点均落入相邻同层图形内，说明该端口完整接通
            const padQ = breakMaxGapDb + p.w;
            queryPolysInBox(p.x - padQ, p.y - padQ, p.x + padQ, p.y + padQ, p.polyIdx, neighPolys);

            const qMid = isPointInAny(p.x + p.nx * probeStep, p.y + p.ny * probeStep, neighPolys);
            const qLeft = isPointInAny(
              p.x + p.tx * (p.w * 0.47) + p.nx * probeStep,
              p.y + p.ty * (p.w * 0.47) + p.ny * probeStep,
              neighPolys
            );
            const qRight = isPointInAny(
              p.x - p.tx * (p.w * 0.47) + p.nx * probeStep,
              p.y - p.ty * (p.w * 0.47) + p.ny * probeStep,
              neighPolys
            );
            const fullyConnected = qMid && qLeft && qRight;
            p.connected = fullyConnected;
            if (fullyConnected) continue;

            // 2) 优先检索对向波导端口（捕获：a. 端面间断口间隙；b. 贴合但存在明显横向错位的波导接头）
            const padPortQ = breakMaxGapDb + Math.max(p.w, breakMaxWDb);
            const pc0 = Math.floor((p.x - padPortQ) / pCell);
            const pr0 = Math.floor((p.y - padPortQ) / pCell);
            const pc1 = Math.floor((p.x + padPortQ) / pCell);
            const pr1 = Math.floor((p.y + padPortQ) / pCell);

            let bestPair = null;
            for (let rr = pr0; rr <= pr1; rr++) {
              for (let cc = pc0; cc <= pc1; cc++) {
                const bucket = pGrid.get(cc + ':' + rr);
                if (!bucket) continue;
                for (let b = 0; b < bucket.length; b++) {
                  const pjIdx = bucket[b];
                  if (pjIdx === piIdx) continue;
                  const q = ports[pjIdx];
                  if (q.polyIdx === p.polyIdx || q.matched) continue;
                  // 必须互为对向端口（夹角 >= 150°）
                  if (p.nx * q.nx + p.ny * q.ny > -0.85) continue;
                  if (!isPortLateralFree(q)) continue;

                  const dx = q.x - p.x;
                  const dy = q.y - p.y;
                  const fwd = dx * p.nx + dy * p.ny;
                  const lat = Math.abs(dx * p.tx + dy * p.ty);
                  const maxW = p.w > q.w ? p.w : q.w;
                  const minW = p.w < q.w ? p.w : q.w;
                  const widthRatio = minW / maxW;

                  // (a) 端面间断口间隙：0 < fwd <= breakMaxGapDb，横向在波导包络内，且对侧端口未接通、断口中点确实为空腔
                  if (!qMid && fwd > seamTol && fwd <= breakMaxGapDb && lat <= maxW * 0.85 && widthRatio >= 0.45) {
                    if (isPortConnected(q)) continue;
                    const gmx = (p.x + q.x) * 0.5;
                    const gmy = (p.y + q.y) * 0.5;
                    if (isPointInPolyIdx(gmx, gmy, p.polyIdx) || isPointInAny(gmx, gmy, neighPolys)) continue;
                    const score = fwd + lat * 0.5;
                    if (!bestPair || score < bestPair.score) {
                      bestPair = { kind: 'gap', pjIdx, q, fwd, lat, score };
                    }
                  } else if (
                    // (b) 端面贴合/微重叠加横向错位（仅等宽或近等宽波导接头，排除宽 MMI 接窄波导）
                    Math.abs(fwd) <= Math.max(seamTol * 3, minW * 0.2) &&
                    widthRatio >= 0.78 &&
                    lat >= Math.max(minOffsetDb, seamTol * 3) &&
                    lat <= (p.w + q.w) * 0.45 &&
                    (qMid || qLeft || qRight) &&
                    (!qLeft || !qRight)
                  ) {
                    const score = lat;
                    if (!bestPair || score < bestPair.score) {
                      bestPair = { kind: 'offset', pjIdx, q, fwd, lat, score };
                    }
                  }
                }
              }
            }

            if (bestPair) {
              const q = bestPair.q;
              p.matched = true;
              q.matched = true;
              const loP = p.polyIdx < q.polyIdx ? p.polyIdx : q.polyIdx;
              const hiP = p.polyIdx < q.polyIdx ? q.polyIdx : p.polyIdx;
              const mx = (p.x + q.x) * 0.5;
              const my = (p.y + q.y) * 0.5;
              const dk = loP + ':' + hiP + ':' + Math.round(mx / Math.max(p.w, 1)) + ':' + Math.round(my / Math.max(p.w, 1));
              if (!task.dedup[dk]) {
                task.dedup[dk] = 1;
                const padBox = Math.max(p.w * 2, bestPair.kind === 'gap' ? bestPair.fwd * 1.5 : bestPair.lat * 3);
                const summary =
                  bestPair.kind === 'gap'
                    ? '波导断口 ' +
                      formatUm(bestPair.fwd * dbUnitUm) +
                      (bestPair.lat >= minOffsetDb ? ' · 错位 ' + formatUm(bestPair.lat * dbUnitUm) : '')
                    : '波导接头错位 ' + formatUm(bestPair.lat * dbUnitUm);
                const ok = pushError({
                  type: RULE_TYPES.BREAK,
                  typeLabel: '断点',
                  layer: L.label,
                  layerColor: '#0891b2',
                  summary,
                  gapUm: (bestPair.kind === 'gap' ? bestPair.fwd : bestPair.lat) * dbUnitUm,
                  cx: mx,
                  cy: my,
                  x0: Math.min(p.x, q.x) - padBox,
                  y0: Math.min(p.y, q.y) - padBox,
                  x1: Math.max(p.x, q.x) + padBox,
                  y1: Math.max(p.y, q.y) + padBox,
                  p1x: p.x,
                  p1y: p.y,
                  p2x: q.x,
                  p2y: q.y,
                });
                if (!ok) break;
              }
              continue;
            }

            // 3) 端面正前方近距离未接通目标（先按正前方射线锥包围盒预筛，再对命中的候选做去桥接三射线表决）
            if (!qMid && !qLeft && !qRight && neighPolys.length > 0) {
              let bestHitT = Infinity;
              const offSpan = p.w * 0.32;
              const rLx = p.x + p.tx * offSpan;
              const rLy = p.y + p.ty * offSpan;
              const rRx = p.x - p.tx * offSpan;
              const rRy = p.y - p.ty * offSpan;
              const eLx = rLx + p.nx * breakMaxGapDb;
              const eLy = rLy + p.ny * breakMaxGapDb;
              const eRx = rRx + p.nx * breakMaxGapDb;
              const eRy = rRy + p.ny * breakMaxGapDb;
              const coneX0 = Math.min(rLx, rRx, eLx, eRx) - eps;
              const coneY0 = Math.min(rLy, rRy, eLy, eRy) - eps;
              const coneX1 = Math.max(rLx, rRx, eLx, eRx) + eps;
              const coneY1 = Math.max(rLy, rRy, eLy, eRy) + eps;
              for (let k = 0; k < neighPolys.length; k++) {
                const piB = neighPolys[k];
                const p4B = piB * 4;
                if (bb[p4B + 2] < coneX0 || bb[p4B] > coneX1 || bb[p4B + 3] < coneY0 || bb[p4B + 1] > coneY1) {
                  continue;
                }
                const segsB = getPhysicalSegs(piB);
                if (!segsB.length) continue;
                const tC = raySegsHitT(p.x, p.y, p.nx, p.ny, segsB, breakMaxGapDb, seamTol);
                const tL = raySegsHitT(rLx, rLy, p.nx, p.ny, segsB, breakMaxGapDb, seamTol);
                const tR = raySegsHitT(rRx, rRy, p.nx, p.ny, segsB, breakMaxGapDb, seamTol);
                let hitCount = 0;
                if (tC <= breakMaxGapDb) hitCount++;
                if (tL <= breakMaxGapDb) hitCount++;
                if (tR <= breakMaxGapDb) hitCount++;
                if (hitCount < 2) continue;
                const tRep = tC <= breakMaxGapDb ? tC : Math.min(tL, tR);
                if (tRep < bestHitT) bestHitT = tRep;
              }
              if (bestHitT > seamTol && bestHitT <= breakMaxGapDb) {
                const hx = p.x + p.nx * bestHitT;
                const hy = p.y + p.ny * bestHitT;
                const mx = (p.x + hx) * 0.5;
                const my = (p.y + hy) * 0.5;
                if (!isPointInPolyIdx(mx, my, p.polyIdx) && !isPointInAny(mx, my, neighPolys)) {
                  const padBox = Math.max(p.w * 2, bestHitT * 1.5);
                  const ok = pushError({
                    type: RULE_TYPES.BREAK,
                    typeLabel: '断点',
                    layer: L.label,
                    layerColor: '#0891b2',
                    summary: '波导未接通 · 距目标 ' + formatUm(bestHitT * dbUnitUm),
                    gapUm: bestHitT * dbUnitUm,
                    cx: mx,
                    cy: my,
                    x0: Math.min(p.x, hx) - padBox,
                    y0: Math.min(p.y, hy) - padBox,
                    x1: Math.max(p.x, hx) + padBox,
                    y1: Math.max(p.y, hy) + padBox,
                    p1x: p.x,
                    p1y: p.y,
                    p2x: hx,
                    p2y: hy,
                  });
                  if (!ok) break;
                }
              }
            }

            if ((task.checkCursor & 15) === 0 && Date.now() >= deadline) {
              emitProgress(false);
              return false;
            }
          }
        }
      }

      if (task.cursor >= task.total) {
        taskIdx++;
      }
    }

    if (taskIdx >= tasks.length || hitCap || cancelled) {
      complete();
      return true;
    }
    emitProgress(false);
    return false;
  }

  function start() {
    if (finished || cancelled) return;
    startedAt = Date.now();
    emitProgress(true);
    const pump = () => {
      timer = null;
      if (finished || cancelled) return;
      const done = step(sliceMs);
      if (!done && !finished && !cancelled) {
        timer = setTimeout(pump, 0);
      }
    };
    timer = setTimeout(pump, 0);
  }

  function cancel() {
    if (finished) return;
    cancelled = true;
    complete();
  }

  return {
    start,
    step,
    cancel,
    getTotalWork: () => totalWork,
  };
}

module.exports = {
  RULE_TYPES,
  DEFAULT_CONFIG,
  PRESETS,
  formatUm,
  createDrcRunner,
};
