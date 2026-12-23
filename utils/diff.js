/**
 * GDSII 版本差异对比（XOR）异步几何扫描引擎
 *
 * 设计特点：
 * - 统一绝对坐标对齐：自动消除两版本因 bbox 变化导致的 origin 偏移，并兼容不同 dbUnitUm（如 1nm vs 0.1nm）；
 * - 逐层精确对比（按 layer/datatype 匹配），避免异层图形互相遮蔽掩盖真实改动；
 * - 两阶段过滤：先以绕向/起点无关的规范几何签名 O(N) 秒消未改动图元，再对差异候选执行空间网格 + 边内缩/内部多点覆盖校验，避免切块重拼导致的假差异，并精准定位大图形上的局部微改；
 * - 全程分帧时间片推进（默认 14ms/片），实时回报进度、支持取消与结果上限保护，超大版图不卡死。
 */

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

/**
 * 构建双版本统一坐标系与统一图层映射
 * 所有几何与视图统一在共享局部微米坐标系 (worldX, worldY) 下：
 *   absUm = refUm + worldUm
 *   worldX_A = coordX_A * dbA + offAX
 *   worldX_B = coordX_B * dbB + offBX
 */
function buildDiffContext(sceneA, sceneB) {
  const dbA = (sceneA && sceneA.dbUnitUm) || 0.001;
  const dbB = (sceneB && sceneB.dbUnitUm) || 0.001;
  const orgAX = (sceneA && sceneA.origin && sceneA.origin.x) || 0;
  const orgAY = (sceneA && sceneA.origin && sceneA.origin.y) || 0;
  const orgBX = (sceneB && sceneB.origin && sceneB.origin.x) || 0;
  const orgBY = (sceneB && sceneB.origin && sceneB.origin.y) || 0;

  const bbA = (sceneA && sceneA.bbox) || { x0: 0, y0: 0, x1: 0, y1: 0 };
  const bbB = (sceneB && sceneB.bbox) || { x0: 0, y0: 0, x1: 0, y1: 0 };

  const absAx0 = (orgAX + bbA.x0) * dbA;
  const absAy0 = (orgAY + bbA.y0) * dbA;
  const absAx1 = (orgAX + bbA.x1) * dbA;
  const absAy1 = (orgAY + bbA.y1) * dbA;

  const absBx0 = (orgBX + bbB.x0) * dbB;
  const absBy0 = (orgBY + bbB.y0) * dbB;
  const absBx1 = (orgBX + bbB.x1) * dbB;
  const absBy1 = (orgBY + bbB.y1) * dbB;

  const unionAbsX0 = Math.min(absAx0, absBx0);
  const unionAbsY0 = Math.min(absAy0, absBy0);
  const unionAbsX1 = Math.max(absAx1, absBx1);
  const unionAbsY1 = Math.max(absAy1, absBy1);

  const refXUm = (unionAbsX0 + unionAbsX1) * 0.5;
  const refYUm = (unionAbsY0 + unionAbsY1) * 0.5;

  const offAX = orgAX * dbA - refXUm;
  const offAY = orgAY * dbA - refYUm;
  const offBX = orgBX * dbB - refXUm;
  const offBY = orgBY * dbB - refYUm;

  const bboxUm = {
    x0: unionAbsX0 - refXUm,
    y0: unionAbsY0 - refYUm,
    x1: unionAbsX1 - refXUm,
    y1: unionAbsY1 - refYUm,
  };

  // 构建按 layer/datatype 匹配的统一图层列表
  const mapA = Object.create(null);
  const mapB = Object.create(null);
  const layersA = (sceneA && sceneA.layers) || [];
  const layersB = (sceneB && sceneB.layers) || [];
  const keyMeta = Object.create(null);

  const layerKeyOf = (L) => {
    if (L && L.key) return String(L.key);
    if (L && typeof L.layer === 'number') return L.layer + '/' + (L.datatype || 0);
    return String((L && L.label) || '0/0');
  };

  for (let i = 0; i < layersA.length; i++) {
    const L = layersA[i];
    const k = layerKeyOf(L);
    mapA[k] = i;
    keyMeta[k] = {
      key: k,
      label: L.label || 'L' + k,
      layer: typeof L.layer === 'number' ? L.layer : 0,
      datatype: typeof L.datatype === 'number' ? L.datatype : 0,
      color: L.color || '#2563eb',
    };
  }
  for (let i = 0; i < layersB.length; i++) {
    const L = layersB[i];
    const k = layerKeyOf(L);
    mapB[k] = i;
    if (!keyMeta[k]) {
      keyMeta[k] = {
        key: k,
        label: L.label || 'L' + k,
        layer: typeof L.layer === 'number' ? L.layer : 0,
        datatype: typeof L.datatype === 'number' ? L.datatype : 0,
        color: L.color || '#16a34a',
      };
    }
  }

  const unifiedLayers = Object.keys(keyMeta)
    .map((k) => {
      const m = keyMeta[k];
      const idxA = mapA[k] !== undefined ? mapA[k] : -1;
      const idxB = mapB[k] !== undefined ? mapB[k] : -1;
      const countA = idxA >= 0 ? (layersA[idxA].n ? layersA[idxA].n.length : 0) : 0;
      const countB = idxB >= 0 ? (layersB[idxB].n ? layersB[idxB].n.length : 0) : 0;
      const status = idxA >= 0 && idxB >= 0 ? 'both' : idxA >= 0 ? 'onlyA' : 'onlyB';
      return {
        key: m.key,
        label: m.label,
        layer: m.layer,
        datatype: m.datatype,
        color: m.color,
        indexA: idxA,
        indexB: idxB,
        countA,
        countB,
        status,
        visible: true,
        diffDel: 0,
        diffAdd: 0,
      };
    })
    .sort((a, b) => a.layer - b.layer || a.datatype - b.datatype || (a.key < b.key ? -1 : 1));

  // 计算坐标匹配容差（双精度 1nm 基准，单精度按最大坐标幅值自动吸收 ULP 量化误差）
  const maxAbsDbA = Math.max(Math.abs(bbA.x0), Math.abs(bbA.x1), Math.abs(bbA.y0), Math.abs(bbA.y1), 1);
  const maxAbsDbB = Math.max(Math.abs(bbB.x0), Math.abs(bbB.x1), Math.abs(bbB.y0), Math.abs(bbB.y1), 1);
  const ulpUmA = sceneA && sceneA.highPrecision ? 0 : maxAbsDbA * 1.1920929e-7 * dbA;
  const ulpUmB = sceneB && sceneB.highPrecision ? 0 : maxAbsDbB * 1.1920929e-7 * dbB;
  const tolUm = Math.max(0.001, Math.max(dbA, dbB) * 0.75, Math.max(ulpUmA, ulpUmB) * 3.5);

  return {
    sceneA,
    sceneB,
    dbA,
    dbB,
    offAX,
    offAY,
    offBX,
    offBY,
    refXUm,
    refYUm,
    bboxUm,
    unifiedLayers,
    tolUm,
  };
}

// 有效顶点数（去除末尾与首点重合的闭合点）
function effectiveVertCount(coords, off, n, epsDb) {
  let m = n;
  while (
    m > 2 &&
    Math.abs(coords[off + (m - 1) * 2] - coords[off]) <= epsDb &&
    Math.abs(coords[off + (m - 1) * 2 + 1] - coords[off + 1]) <= epsDb
  ) {
    m--;
  }
  return m;
}

// 射线法判断共享 μm 点 (px, py) 是否落在场景某多边形内（含边界容差 tolUm）
function pointInPolyUm(px, py, coords, off, n, dbUm, offX, offY, tolUm) {
  let inside = false;
  const tol2 = tolUm * tolUm;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = coords[off + i * 2] * dbUm + offX;
    const yi = coords[off + i * 2 + 1] * dbUm + offY;
    const xj = coords[off + j * 2] * dbUm + offX;
    const yj = coords[off + j * 2 + 1] * dbUm + offY;
    // 点落在边界容差内直接视为被覆盖（防亚纳米数值抖动误报）
    const dx = xj - xi;
    const dy = yj - yi;
    const len2 = dx * dx + dy * dy;
    if (len2 > 1e-12) {
      let t = ((px - xi) * dx + (py - yi) * dy) / len2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = px - (xi + t * dx);
      const ey = py - (yi + t * dy);
      if (ex * ex + ey * ey <= tol2) return true;
    }
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// 严格内点判定（不给边界宽容，用于筛选确定位于多边形内部的探针点）
function pointStrictlyInPolyUm(px, py, coords, off, n, dbUm, offX, offY, tolUm) {
  let inside = false;
  const tol2 = tolUm * tolUm;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = coords[off + i * 2] * dbUm + offX;
    const yi = coords[off + i * 2 + 1] * dbUm + offY;
    const xj = coords[off + j * 2] * dbUm + offX;
    const yj = coords[off + j * 2 + 1] * dbUm + offY;
    const dx = xj - xi;
    const dy = yj - yi;
    const len2 = dx * dx + dy * dy;
    if (len2 > 1e-12) {
      let t = ((px - xi) * dx + (py - yi) * dy) / len2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = px - (xi + t * dx);
      const ey = py - (yi + t * dy);
      if (ex * ex + ey * ey <= tol2) return false;
    }
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// 计算绕向无关、起点无关的规范几何签名（用于 O(N) 秒消未改动图元）
function polySignature(coords, off, n, dbUm, offX, offY, qStep) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let area2 = 0;
  let sumQx = 0;
  let sumQy = 0;
  let xorH = 0;
  let count = 0;

  let prevX = NaN;
  let prevY = NaN;
  for (let i = 0; i < n; i++) {
    const x = coords[off + i * 2] * dbUm + offX;
    const y = coords[off + i * 2 + 1] * dbUm + offY;
    if (count > 0 && Math.abs(x - prevX) <= qStep * 0.25 && Math.abs(y - prevY) <= qStep * 0.25) {
      continue;
    }
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
    if (count > 0) {
      area2 += prevX * y - x * prevY;
    }
    const qx = Math.round(x / qStep);
    const qy = Math.round(y / qStep);
    sumQx += qx;
    sumQy += qy;
    const h = (Math.imul(qx | 0, 73856093) ^ Math.imul(qy | 0, 19349663)) | 0;
    xorH = (xorH ^ h) | 0;
    prevX = x;
    prevY = y;
    count++;
  }
  if (count >= 3) {
    const fx = coords[off] * dbUm + offX;
    const fy = coords[off + 1] * dbUm + offY;
    area2 += prevX * fy - fx * prevY;
  }
  const qx0 = Math.round(x0 / qStep);
  const qy0 = Math.round(y0 / qStep);
  const qx1 = Math.round(x1 / qStep);
  const qy1 = Math.round(y1 / qStep);
  const qArea = Math.round(Math.abs(area2) * 0.5 / (qStep * qStep));
  return qx0 + ',' + qy0 + ',' + qx1 + ',' + qy1 + '|' + count + '|' + qArea + '|' + sumQx + ',' + sumQy + '|' + xorH;
}

// 均匀空间哈希网格（共享 μm 坐标）
function createLayerGridUm(layer, indices, dbUm, offX, offY) {
  const bb = layer.bb;
  const count = indices.length;
  if (!count) return { cells: new Map(), large: [], cellSize: 1, ox: 0, oy: 0, cols: 1, cBias: 0 };
  let gx0 = Infinity;
  let gy0 = Infinity;
  let gx1 = -Infinity;
  let gy1 = -Infinity;
  let sumSpan = 0;
  let samples = 0;
  const step = count > 256 ? Math.ceil(count / 256) : 1;
  for (let k = 0; k < count; k++) {
    const p4 = indices[k] * 4;
    const x0 = bb[p4] * dbUm + offX;
    const y0 = bb[p4 + 1] * dbUm + offY;
    const x1 = bb[p4 + 2] * dbUm + offX;
    const y1 = bb[p4 + 3] * dbUm + offY;
    if (x0 < gx0) gx0 = x0;
    if (y0 < gy0) gy0 = y0;
    if (x1 > gx1) gx1 = x1;
    if (y1 > gy1) gy1 = y1;
    if (k % step === 0) {
      sumSpan += Math.max(x1 - x0, y1 - y0);
      samples++;
    }
  }
  const avgSpan = samples > 0 ? sumSpan / samples : 1;
  const worldSpan = Math.max(gx1 - gx0, gy1 - gy0, 1);
  let cellSize = Math.max(avgSpan * 1.5, worldSpan / 600, 0.5);
  if (!(cellSize > 0) || !isFinite(cellSize)) cellSize = 1;

  const cols = 2097152;
  const cBias = 1048576;
  const cells = new Map();
  const large = [];
  for (let k = 0; k < count; k++) {
    const p4 = indices[k] * 4;
    const c0 = Math.floor((bb[p4] * dbUm + offX - gx0) / cellSize);
    const r0 = Math.floor((bb[p4 + 1] * dbUm + offY - gy0) / cellSize);
    const c1 = Math.floor((bb[p4 + 2] * dbUm + offX - gx0) / cellSize);
    const r1 = Math.floor((bb[p4 + 3] * dbUm + offY - gy0) / cellSize);
    if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAX_POLY_CELLS) {
      large.push(k);
      continue;
    }
    for (let r = r0; r <= r1; r++) {
      const rKey = r * cols;
      for (let c = c0; c <= c1; c++) {
        const key = rKey + (c + cBias);
        let arr = cells.get(key);
        if (!arr) {
          arr = [];
          cells.set(key, arr);
        }
        arr.push(k);
      }
    }
  }
  return { cells, large, cellSize, ox: gx0, oy: gy0, cols, cBias };
}

// 生成量化有向边键（保留绕向以区分材料在左侧还是右侧，防止重叠图形反绕向边错误对消）
function edgeKeyUm(ax, ay, bx, by, eqStep) {
  const qa = Math.round(ax / eqStep);
  const qb = Math.round(ay / eqStep);
  const qc = Math.round(bx / eqStep);
  const qd = Math.round(by / eqStep);
  return qa + ',' + qb + '>' + qc + ',' + qd;
}

// 统计某侧未匹配多边形集合中每条量化有向边的出现频次
function buildEdgeCountMap(layer, coords, dbUm, offX, offY, polyList, epsDb, eqStep) {
  const map = new Map();
  const o = layer.o;
  const nArr = layer.n;
  for (let p = 0; p < polyList.length; p++) {
    const pi = polyList[p];
    const off = o[pi] * 2;
    const cnt = effectiveVertCount(coords, off, nArr[pi], epsDb);
    if (cnt < 2) continue;
    for (let i = 0; i < cnt; i++) {
      const i2 = (i + 1) % cnt;
      const ax = coords[off + i * 2] * dbUm + offX;
      const ay = coords[off + i * 2 + 1] * dbUm + offY;
      const bx = coords[off + i2 * 2] * dbUm + offX;
      const by = coords[off + i2 * 2 + 1] * dbUm + offY;
      if (Math.abs(bx - ax) <= eqStep * 0.25 && Math.abs(by - ay) <= eqStep * 0.25) continue;
      const ek = edgeKeyUm(ax, ay, bx, by, eqStep);
      map.set(ek, (map.get(ek) || 0) + 1);
    }
  }
  return map;
}

// Liang-Barsky 线段-视口裁剪：当长边穿越局部视野时返回视野内可见子段，确保探针落入视野
function clipSegToBox(ax, ay, bx, by, box) {
  if (!box) return { ax, ay, bx, by };
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const clip = (p, q) => {
    if (Math.abs(p) <= 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !clip(-dx, ax - box.x0) ||
    !clip(dx, box.x1 - ax) ||
    !clip(-dy, ay - box.y0) ||
    !clip(dy, box.y1 - ay)
  ) {
    return null;
  }
  return {
    ax: ax + t0 * dx,
    ay: ay + t0 * dy,
    bx: ax + t1 * dx,
    by: ay + t1 * dy,
  };
}

// 快速检测某包围盒是否与指定侧任意图元包围盒相交（可选跳过 skipPolyIdx 自身）
function hasAnyPolyOverlapInGrid(layer, dbUm, offX, offY, grid, indices, qx0, qy0, qx1, qy1, tolUm, skipPolyIdx) {
  if (!layer || !indices.length || !grid) return false;
  const bb = layer.bb;
  const { cells, large, cellSize, ox, oy, cols, cBias } = grid;
  const skip = skipPolyIdx === undefined ? -1 : skipPolyIdx;
  const checkK = (k) => {
    const pi = indices[k];
    if (pi === skip) return false;
    const p4 = pi * 4;
    const x0 = bb[p4] * dbUm + offX;
    const y0 = bb[p4 + 1] * dbUm + offY;
    const x1 = bb[p4 + 2] * dbUm + offX;
    const y1 = bb[p4 + 3] * dbUm + offY;
    return !(x1 < qx0 - tolUm || x0 > qx1 + tolUm || y1 < qy0 - tolUm || y0 > qy1 + tolUm);
  };
  for (let b = 0; b < large.length; b++) {
    if (checkK(large[b])) return true;
  }
  const c0 = Math.floor((qx0 - tolUm - ox) / cellSize);
  const r0 = Math.floor((qy0 - tolUm - oy) / cellSize);
  const c1 = Math.floor((qx1 + tolUm - ox) / cellSize);
  const r1 = Math.floor((qy1 + tolUm - oy) / cellSize);
  if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAX_POLY_CELLS * 2) {
    for (let k = 0; k < indices.length; k++) {
      if (checkK(k)) return true;
    }
    return false;
  }
  for (let r = r0; r <= r1; r++) {
    const rKey = r * cols;
    for (let c = c0; c <= c1; c++) {
      const bucket = cells.get(rKey + (c + cBias));
      if (!bucket) continue;
      for (let b = 0; b < bucket.length; b++) {
        if (checkK(bucket[b])) return true;
      }
    }
  }
  return false;
}

// 收集线段 (ax,ay)->(bx,by) 与某侧邻域多边形全部边产生的交点及共线端点切分参数 t ∈ (0, 1)
// 用于平面剖分（Planar Arrangement）子段级 XOR 探测，杜绝重叠图元遮挡边中点导致局部孔洞/缺口漏检
function collectEdgeSplitsFromSide(
  ax,
  ay,
  bx,
  by,
  segLen,
  tolUm,
  layer,
  coords,
  dbUm,
  offX,
  offY,
  grid,
  indices,
  stampArr,
  stampObj,
  epsDb,
  skipPolyIdx,
  outTs
) {
  if (!layer || !indices.length || !grid || segLen <= tolUm) return;
  const ex0 = (ax < bx ? ax : bx) - tolUm;
  const ex1 = (ax > bx ? ax : bx) + tolUm;
  const ey0 = (ay < by ? ay : by) - tolUm;
  const ey1 = (ay > by ? ay : by) + tolUm;
  const ux = bx - ax;
  const uy = by - ay;
  const invSegLen2 = 1 / (segLen * segLen);
  const tEps = Math.min(0.25, (tolUm * 0.75) / segLen);
  const colTol = tolUm * 2;

  const bb = layer.bb;
  const o = layer.o;
  const nArr = layer.n;
  const { cells, large, cellSize, ox, oy, cols, cBias } = grid;
  stampObj.val++;
  const stamp = stampObj.val;

  const checkPolyK = (k) => {
    if (stampArr[k] === stamp) return;
    stampArr[k] = stamp;
    const pj = indices[k];
    if (pj === skipPolyIdx) return;
    const p4 = pj * 4;
    const px0 = bb[p4] * dbUm + offX;
    const py0 = bb[p4 + 1] * dbUm + offY;
    const px1 = bb[p4 + 2] * dbUm + offX;
    const py1 = bb[p4 + 3] * dbUm + offY;
    if (px1 < ex0 || px0 > ex1 || py1 < ey0 || py0 > ey1) return;

    const off = o[pj] * 2;
    const cnt = effectiveVertCount(coords, off, nArr[pj], epsDb);
    if (cnt < 2) return;

    let cx = coords[off + (cnt - 1) * 2] * dbUm + offX;
    let cy = coords[off + (cnt - 1) * 2 + 1] * dbUm + offY;
    for (let i = 0; i < cnt; i++) {
      const dx = coords[off + i * 2] * dbUm + offX;
      const dy = coords[off + i * 2 + 1] * dbUm + offY;
      const sx0 = cx < dx ? cx : dx;
      const sx1 = cx > dx ? cx : dx;
      const sy0 = cy < dy ? cy : dy;
      const sy1 = cy > dy ? cy : dy;
      if (!(sx1 < ex0 || sx0 > ex1 || sy1 < ey0 || sy0 > ey1)) {
        const vx = dx - cx;
        const vy = dy - cy;
        const vLen = Math.hypot(vx, vy);
        if (vLen > 1e-12) {
          const denom = ux * vy - uy * vx;
          const wx = cx - ax;
          const wy = cy - ay;
          if (Math.abs(denom) > 1e-9 * segLen * vLen) {
            const t = (wx * vy - wy * vx) / denom;
            if (t > tEps && t < 1 - tEps) {
              const s = (wx * uy - wy * ux) / denom;
              const sEps = Math.min(0.25, tolUm / vLen);
              if (s >= -sEps && s <= 1 + sEps) {
                outTs.push(t);
              }
            }
          } else {
            // 平行/共线边：若垂距在容差内，将两端点投影到当前边作为切分点
            const perpDist = Math.abs(wx * uy - wy * ux) / segLen;
            if (perpDist <= colTol) {
              const tC = (wx * ux + wy * uy) * invSegLen2;
              const tD = ((dx - ax) * ux + (dy - ay) * uy) * invSegLen2;
              if (tC > tEps && tC < 1 - tEps) outTs.push(tC);
              if (tD > tEps && tD < 1 - tEps) outTs.push(tD);
            }
          }
        }
      }
      cx = dx;
      cy = dy;
    }
  };

  for (let b = 0; b < large.length; b++) checkPolyK(large[b]);
  const c0 = Math.floor((ex0 - ox) / cellSize);
  const r0 = Math.floor((ey0 - oy) / cellSize);
  const c1 = Math.floor((ex1 - ox) / cellSize);
  const r1 = Math.floor((ey1 - oy) / cellSize);
  if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAX_POLY_CELLS * 2) {
    for (let k = 0; k < indices.length; k++) checkPolyK(k);
    return;
  }
  for (let r = r0; r <= r1; r++) {
    const rKey = r * cols;
    for (let c = c0; c <= c1; c++) {
      const bucket = cells.get(rKey + (c + cBias));
      if (!bucket) continue;
      for (let b = 0; b < bucket.length; b++) checkPolyK(bucket[b]);
    }
  }
}

// 创建可分帧续算的重叠候选扩充器：
// 将与未匹配多边形存在包围盒相交的已匹配多边形补充进边界核验集，
// 防止「实心板 + 阵列块」与「阵列块（带局部缺口）」因阶段 0 抵消掉共享块而漏测缺口边界；
// 每次时间片耗尽时精确保存游标并在下一帧续扫；若触及预算上限 maxAdd 且确认仍有未收录候选，显式置 truncated=true
function createOverlapExpander(
  seedList,
  seedL,
  seedDb,
  seedOffX,
  seedOffY,
  targetList,
  targetL,
  targetDb,
  targetOffX,
  targetOffY,
  targetGrid,
  targetIdx,
  targetStamp,
  targetStampObj,
  tolUm,
  maxAdd
) {
  const empty = !seedList.length || !targetL || !targetGrid || !targetIdx.length;
  return {
    seedList,
    seedL,
    seedDb,
    seedOffX,
    seedOffY,
    targetList,
    targetL,
    targetDb,
    targetOffX,
    targetOffY,
    targetGrid,
    targetIdx,
    targetStamp,
    targetStampObj,
    tolUm,
    maxAdd,
    existing: empty ? null : new Set(targetList),
    seedIdx: 0,
    mode: empty ? 'done' : 'seed',
    qx0: 0,
    qy0: 0,
    qx1: 0,
    qy1: 0,
    c0: 0,
    r0: 0,
    c1: 0,
    r1: 0,
    stamp: 0,
    largeIdx: 0,
    linIdx: 0,
    r: 0,
    c: 0,
    bIdx: 0,
    added: 0,
    truncated: false,
  };
}

function stepOverlapExpand(ex, deadline) {
  if (!ex || ex.mode === 'done') return true;
  const sBb = ex.seedL.bb;
  const tBb = ex.targetL.bb;
  const { cells, large, cellSize, ox, oy, cols, cBias } = ex.targetGrid;
  const targetIdx = ex.targetIdx;
  const targetStamp = ex.targetStamp;
  const existing = ex.existing;
  let ops = 0;

  const visitK = (k) => {
    if (targetStamp[k] === ex.stamp) return false;
    targetStamp[k] = ex.stamp;
    const pj = targetIdx[k];
    if (existing.has(pj)) return false;
    const t4 = pj * 4;
    const tx0 = tBb[t4] * ex.targetDb + ex.targetOffX;
    const ty0 = tBb[t4 + 1] * ex.targetDb + ex.targetOffY;
    const tx1 = tBb[t4 + 2] * ex.targetDb + ex.targetOffX;
    const ty1 = tBb[t4 + 3] * ex.targetDb + ex.targetOffY;
    if (tx1 < ex.qx0 || tx0 > ex.qx1 || ty1 < ex.qy0 || ty0 > ex.qy1) return false;
    if (ex.added >= ex.maxAdd) {
      ex.truncated = true;
      ex.mode = 'done';
      return true;
    }
    existing.add(pj);
    ex.targetList.push(pj);
    ex.added++;
    return false;
  };

  while (ex.mode !== 'done') {
    if (ex.mode === 'seed') {
      if (ex.seedIdx >= ex.seedList.length) {
        ex.mode = 'done';
        return true;
      }
      const p4 = ex.seedList[ex.seedIdx++] * 4;
      ex.qx0 = sBb[p4] * ex.seedDb + ex.seedOffX - ex.tolUm;
      ex.qy0 = sBb[p4 + 1] * ex.seedDb + ex.seedOffY - ex.tolUm;
      ex.qx1 = sBb[p4 + 2] * ex.seedDb + ex.seedOffX + ex.tolUm;
      ex.qy1 = sBb[p4 + 3] * ex.seedDb + ex.seedOffY + ex.tolUm;
      ex.targetStampObj.val++;
      ex.stamp = ex.targetStampObj.val;
      ex.largeIdx = 0;
      ex.mode = 'large';
    } else if (ex.mode === 'large') {
      while (ex.largeIdx < large.length) {
        if (visitK(large[ex.largeIdx++])) return true;
        if ((++ops & 255) === 0 && Date.now() >= deadline) return false;
      }
      const c0 = Math.floor((ex.qx0 - ox) / cellSize);
      const r0 = Math.floor((ex.qy0 - oy) / cellSize);
      const c1 = Math.floor((ex.qx1 - ox) / cellSize);
      const r1 = Math.floor((ex.qy1 - oy) / cellSize);
      if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAX_POLY_CELLS * 2) {
        ex.linIdx = 0;
        ex.mode = 'linear';
      } else {
        ex.c0 = c0;
        ex.r0 = r0;
        ex.c1 = c1;
        ex.r1 = r1;
        ex.r = r0;
        ex.c = c0;
        ex.bIdx = 0;
        ex.mode = 'grid';
      }
    } else if (ex.mode === 'linear') {
      while (ex.linIdx < targetIdx.length) {
        if (visitK(ex.linIdx++)) return true;
        if ((++ops & 255) === 0 && Date.now() >= deadline) return false;
      }
      ex.mode = 'seed';
    } else if (ex.mode === 'grid') {
      while (ex.r <= ex.r1) {
        const rKey = ex.r * cols;
        while (ex.c <= ex.c1) {
          const bucket = cells.get(rKey + (ex.c + cBias));
          if (bucket) {
            while (ex.bIdx < bucket.length) {
              if (visitK(bucket[ex.bIdx++])) return true;
              if ((++ops & 255) === 0 && Date.now() >= deadline) return false;
            }
          }
          ex.bIdx = 0;
          ex.c++;
          if ((++ops & 255) === 0 && Date.now() >= deadline) return false;
        }
        ex.c = ex.c0;
        ex.r++;
      }
      ex.mode = 'seed';
    }
  }
  return true;
}

// 按局部空间连通半径将同一多边形上的分散差异命中盒（[x0,y0,x1,y1] 四元组）拆分为独立局部簇
// 连续未覆盖子段自带完整起止跨度，相邻子段与端头自动合并为同一差异区域；遥远分散孔洞保持独立定位
function emitLocalHitClusters(hitBoxes, kind, layerKey, layerLabel, clampBox, localRad, pushRaw, layerStatsEntry) {
  if (!hitBoxes.length) return true;
  const locals = [];
  for (let i = 0; i < hitBoxes.length; i += 4) {
    const bx0 = hitBoxes[i];
    const by0 = hitBoxes[i + 1];
    const bx1 = hitBoxes[i + 2];
    const by1 = hitBoxes[i + 3];
    let firstMatch = -1;
    for (let j = 0; j < locals.length; j++) {
      const c = locals[j];
      if (!c) continue;
      if (bx0 <= c.x1 + localRad && bx1 >= c.x0 - localRad && by0 <= c.y1 + localRad && by1 >= c.y0 - localRad) {
        if (firstMatch < 0) {
          firstMatch = j;
          if (bx0 < c.x0) c.x0 = bx0;
          if (by0 < c.y0) c.y0 = by0;
          if (bx1 > c.x1) c.x1 = bx1;
          if (by1 > c.y1) c.y1 = by1;
        } else {
          const m = locals[firstMatch];
          if (c.x0 < m.x0) m.x0 = c.x0;
          if (c.y0 < m.y0) m.y0 = c.y0;
          if (c.x1 > m.x1) m.x1 = c.x1;
          if (c.y1 > m.y1) m.y1 = c.y1;
          locals[j] = null;
        }
      }
    }
    if (firstMatch < 0) {
      locals.push({ x0: bx0, y0: by0, x1: bx1, y1: by1 });
    }
  }

  for (let j = 0; j < locals.length; j++) {
    const c = locals[j];
    if (!c) continue;
    if (kind === 'del') layerStatsEntry.del++;
    else layerStatsEntry.add++;
    const padX = c.x1 - c.x0 < 0.5 ? 0.25 : 0;
    const padY = c.y1 - c.y0 < 0.5 ? 0.25 : 0;
    let rx0 = c.x0 - padX;
    let ry0 = c.y0 - padY;
    let rx1 = c.x1 + padX;
    let ry1 = c.y1 + padY;
    if (clampBox) {
      if (rx0 < clampBox.x0) rx0 = clampBox.x0;
      if (ry0 < clampBox.y0) ry0 = clampBox.y0;
      if (rx1 > clampBox.x1) rx1 = clampBox.x1;
      if (ry1 > clampBox.y1) ry1 = clampBox.y1;
    }
    const cx = (c.x0 + c.x1) * 0.5;
    const cy = (c.y0 + c.y1) * 0.5;
    if (
      !pushRaw({
        kind,
        layerKey,
        layerLabel,
        x: cx,
        y: cy,
        x0: rx0,
        y0: ry0,
        x1: rx1,
        y1: ry1,
      })
    ) {
      return false;
    }
  }
  return true;
}

// 采集多边形包围盒内的 3×3 均匀内部探测点
function sampleInteriorGridProbes(coords, off, n, dbUm, offX, offY, bx0, by0, bx1, by1, tolUm, viewBoxUm, outPts) {
  outPts.length = 0;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= tolUm * 2 || bh <= tolUm * 2) return;
  const strictEps = tolUm * 0.25;
  const rx0 = viewBoxUm ? Math.max(bx0, viewBoxUm.x0) : bx0;
  const ry0 = viewBoxUm ? Math.max(by0, viewBoxUm.y0) : by0;
  const rx1 = viewBoxUm ? Math.min(bx1, viewBoxUm.x1) : bx1;
  const ry1 = viewBoxUm ? Math.min(by1, viewBoxUm.y1) : by1;
  if (rx1 <= rx0 + tolUm || ry1 <= ry0 + tolUm) return;
  const fracs = [0.5, 0.2, 0.8];
  for (let fy = 0; fy < 3; fy++) {
    const py = ry0 + (ry1 - ry0) * fracs[fy];
    for (let fx = 0; fx < 3; fx++) {
      const px = rx0 + (rx1 - rx0) * fracs[fx];
      if (pointStrictlyInPolyUm(px, py, coords, off, n, dbUm, offX, offY, strictEps)) {
        outPts.push(px, py);
      }
    }
  }
}

function collectLayerIndicesUm(layer, dbUm, offX, offY, viewBoxUm) {
  const n = layer.n ? layer.n.length : 0;
  if (!viewBoxUm) {
    const out = new Uint32Array(n);
    for (let i = 0; i < n; i++) out[i] = i;
    return out;
  }
  const bb = layer.bb;
  const vx0 = (viewBoxUm.x0 - offX) / dbUm;
  const vy0 = (viewBoxUm.y0 - offY) / dbUm;
  const vx1 = (viewBoxUm.x1 - offX) / dbUm;
  const vy1 = (viewBoxUm.y1 - offY) / dbUm;
  const list = [];
  for (let i = 0; i < n; i++) {
    const p4 = i * 4;
    if (bb[p4 + 2] < vx0 || bb[p4] > vx1 || bb[p4 + 3] < vy0 || bb[p4 + 1] > vy1) continue;
    list.push(i);
  }
  return new Uint32Array(list);
}

/**
 * 创建分帧异步 XOR 几何差异扫描器
 */
function createDiffRunner(diffCtx, options, callbacks) {
  const opts = options || {};
  const cbs = callbacks || {};
  const sliceMs = Math.max(4, Math.min(40, opts.sliceMs || 14));
  const maxRegions = Math.max(20, Math.min(500, opts.maxRegions || 200));
  const maxRawDiffs = maxRegions * 8;
  const maxOverlapExpand =
    typeof opts.maxOverlapExpand === 'number' && opts.maxOverlapExpand >= 0 ? opts.maxOverlapExpand : 200000;
  const viewBoxUm = opts.viewBoxUm || null;
  const extraPartialReasons = Array.isArray(opts.extraPartialReasons)
    ? opts.extraPartialReasons.filter((s) => typeof s === 'string' && s.trim())
    : [];

  const { sceneA, sceneB, dbA, dbB, offAX, offAY, offBX, offBY, refXUm, refYUm, bboxUm, unifiedLayers, tolUm } = diffCtx;
  const coordsA = (sceneA && sceneA.coords) || new Float32Array(0);
  const coordsB = (sceneB && sceneB.coords) || new Float32Array(0);
  const epsDbA = Math.max(1e-5, tolUm / dbA);
  const epsDbB = Math.max(1e-5, tolUm / dbB);
  const qStep = Math.max(tolUm, 0.001);
  const edgeQStep = qStep * 0.5;
  const worldSpan = Math.max(bboxUm.x1 - bboxUm.x0, bboxUm.y1 - bboxUm.y0, 1);
  const viewSpan = viewBoxUm ? Math.max(viewBoxUm.x1 - viewBoxUm.x0, viewBoxUm.y1 - viewBoxUm.y0, 1) : worldSpan;
  const clusterRad = Math.max(1.5, Math.min(25, viewSpan * 0.012));

  const selectedKeys = Array.isArray(opts.layerKeys) && opts.layerKeys.length ? Object.create(null) : null;
  if (selectedKeys) {
    for (let i = 0; i < opts.layerKeys.length; i++) selectedKeys[opts.layerKeys[i]] = 1;
  }

  let visibleLayersCount = 0;
  let hiddenLayersCount = 0;
  const tasks = [];
  for (let i = 0; i < unifiedLayers.length; i++) {
    const U = unifiedLayers[i];
    const included = selectedKeys ? !!selectedKeys[U.key] : !!U.visible;
    if (!included) {
      hiddenLayersCount++;
      continue;
    }
    visibleLayersCount++;
    const LA = U.indexA >= 0 ? sceneA.layers[U.indexA] : null;
    const LB = U.indexB >= 0 ? sceneB.layers[U.indexB] : null;
    const idxA = LA ? collectLayerIndicesUm(LA, dbA, offAX, offAY, viewBoxUm) : new Uint32Array(0);
    const idxB = LB ? collectLayerIndicesUm(LB, dbB, offBX, offBY, viewBoxUm) : new Uint32Array(0);
    if (!idxA.length && !idxB.length) continue;
    tasks.push({
      U,
      LA,
      LB,
      idxA,
      idxB,
      phase: 0, // 0: 签名秒消, 1: 建网格并校核A未匹配, 2: 校核B未匹配
      cursor: 0,
      total: idxA.length + idxB.length,
      sigMapA: null,
      unmatchedA: [],
      unmatchedB: [],
      overlapExpA2B: null,
      overlapExpB2A: null,
      overlapExpanded: false,
      edgeCountsA: null,
      edgeCountsB: null,
      edgeCursor: 0,
      curIntHits: [],
      curExtHits: [],
      gridA: null,
      gridB: null,
      stampA: null,
      stampB: null,
      stampValA: 0,
      stampValB: 0,
      delCount: 0,
      addCount: 0,
    });
  }

  let totalWork = 0;
  for (let i = 0; i < tasks.length; i++) totalWork += tasks[i].total;

  const rawDiffs = [];
  const layerStats = Object.create(null);
  let doneWork = 0;
  let taskIdx = 0;
  let startedAt = 0;
  let timer = null;
  let finished = false;
  let cancelled = false;
  let hitCap = false;
  let overlapTruncated = false;
  let lastProgressAt = 0;

  function pushRaw(item) {
    rawDiffs.push(item);
    if (rawDiffs.length >= maxRawDiffs) {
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
    const cur = tasks[taskIdx];
    cbs.onProgress({
      percent: finished ? 100 : pct,
      stageText: cur ? '对比图层 ' + cur.U.label : '汇总差异区域…',
      processed: doneWork,
      total: totalWork,
      diffCount: rawDiffs.length,
      elapsedMs: startedAt ? now - startedAt : 0,
    });
  }

  // 将邻近差异点按图层做连通聚类（支持链式包围盒邻近合并，避免顺序敏感导致拆分或错误跨越）
  function clusterRawDiffs() {
    const rawClusters = [];

    for (let i = 0; i < rawDiffs.length; i++) {
      const d = rawDiffs[i];
      let firstMatch = -1;
      for (let j = 0; j < rawClusters.length; j++) {
        const c = rawClusters[j];
        if (!c || c.layerKey !== d.layerKey) continue;
        if (
          d.x0 <= c.x1 + clusterRad &&
          d.x1 >= c.x0 - clusterRad &&
          d.y0 <= c.y1 + clusterRad &&
          d.y1 >= c.y0 - clusterRad
        ) {
          if (firstMatch < 0) {
            firstMatch = j;
            if (d.x0 < c.x0) c.x0 = d.x0;
            if (d.y0 < c.y0) c.y0 = d.y0;
            if (d.x1 > c.x1) c.x1 = d.x1;
            if (d.y1 > c.y1) c.y1 = d.y1;
            if (d.kind === 'del') c.delCount++;
            else c.addCount++;
          } else {
            const m = rawClusters[firstMatch];
            if (c.x0 < m.x0) m.x0 = c.x0;
            if (c.y0 < m.y0) m.y0 = c.y0;
            if (c.x1 > m.x1) m.x1 = c.x1;
            if (c.y1 > m.y1) m.y1 = c.y1;
            m.delCount += c.delCount;
            m.addCount += c.addCount;
            rawClusters[j] = null;
          }
        }
      }
      if (firstMatch < 0) {
        rawClusters.push({
          layerKey: d.layerKey,
          layerLabel: d.layerLabel,
          x0: d.x0,
          y0: d.y0,
          x1: d.x1,
          y1: d.y1,
          anchorX: d.x,
          anchorY: d.y,
          delCount: d.kind === 'del' ? 1 : 0,
          addCount: d.kind === 'add' ? 1 : 0,
        });
      }
    }

    const clusters = [];
    for (let j = 0; j < rawClusters.length; j++) {
      if (rawClusters[j]) clusters.push(rawClusters[j]);
    }

    clusters.sort(
      (a, b) =>
        (a.layerLabel < b.layerLabel ? -1 : a.layerLabel > b.layerLabel ? 1 : 0) ||
        a.x0 - b.x0 ||
        b.y1 - a.y1
    );

    const capped = clusters.length > maxRegions;
    const list = capped ? clusters.slice(0, maxRegions) : clusters;
    const regions = list.map((c, idx) => {
      const kind = c.delCount > 0 && c.addCount > 0 ? 'mod' : c.delCount > 0 ? 'del' : 'add';
      const kindLabel = kind === 'mod' ? '修改' : kind === 'del' ? '删除' : '新增';
      const cx = (c.x0 + c.x1) * 0.5;
      const cy = (c.y0 + c.y1) * 0.5;
      const sizeW = Math.max(0, c.x1 - c.x0);
      const sizeH = Math.max(0, c.y1 - c.y0);
      const summary =
        kind === 'mod'
          ? '删 ' + c.delCount + ' / 增 ' + c.addCount + ' · ' + formatUm(Math.max(sizeW, sizeH))
          : kind === 'del'
            ? '仅旧版 A（' + c.delCount + ' 处）· ' + formatUm(Math.max(sizeW, sizeH))
            : '仅新版 B（' + c.addCount + ' 处）· ' + formatUm(Math.max(sizeW, sizeH));
      return {
        id: 'diff_' + (idx + 1),
        idx,
        num: idx + 1,
        kind,
        kindLabel,
        layerKey: c.layerKey,
        layerLabel: c.layerLabel,
        cx,
        cy,
        absXUm: refXUm + cx,
        absYUm: refYUm + cy,
        x0: c.x0,
        y0: c.y0,
        x1: c.x1,
        y1: c.y1,
        delCount: c.delCount,
        addCount: c.addCount,
        summary,
      };
    });
    return { regions, capped };
  }

  function complete() {
    if (finished) return;
    finished = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const elapsedMs = startedAt ? Date.now() - startedAt : 0;
    const { regions, capped } = clusterRawDiffs();
    if (capped) hitCap = true;

    const counts = { all: regions.length, del: 0, add: 0, mod: 0 };
    for (let i = 0; i < regions.length; i++) {
      counts[regions[i].kind]++;
    }

    const sampledA = !!(sceneA && sceneA.stats && (sceneA.stats.sampled || sceneA.stats.truncated));
    const sampledB = !!(sceneB && sceneB.stats && (sceneB.stats.sampled || sceneB.stats.truncated));
    const incompleteA = !!(sceneA && sceneA.incomplete);
    const incompleteB = !!(sceneB && sceneB.incomplete);
    const depthA = (sceneA && sceneA.stats && sceneA.stats.maxDepthHit) || 0;
    const depthB = (sceneB && sceneB.stats && sceneB.stats.maxDepthHit) || 0;
    const missingA = (sceneA && sceneA.stats && sceneA.stats.missingRefHit) || 0;
    const missingB = (sceneB && sceneB.stats && sceneB.stats.missingRefHit) || 0;
    const cycleA = (sceneA && sceneA.stats && sceneA.stats.cycleRefHit) || 0;
    const cycleB = (sceneB && sceneB.stats && sceneB.stats.cycleRefHit) || 0;
    const scopedViewport = !!viewBoxUm;

    const partialReasons = [];
    if (cancelled) partialReasons.push('对比已提前停止');
    if (incompleteA) partialReasons.push('旧版 A 文件不完整');
    if (incompleteB) partialReasons.push('新版 B 文件不完整');
    if (depthA > 0 || depthB > 0) {
      partialReasons.push(
        '存在超深层引用未展开（A: ' + depthA + ' 处 / B: ' + depthB + ' 处）'
      );
    }
    if (missingA > 0 || missingB > 0) {
      partialReasons.push(
        '存在缺失单元引用未展开（A: ' + missingA + ' 处 / B: ' + missingB + ' 处）'
      );
    }
    if (cycleA > 0 || cycleB > 0) {
      partialReasons.push(
        '存在循环单元引用已跳过（A: ' + cycleA + ' 处 / B: ' + cycleB + ' 处）'
      );
    }
    if (sampledA || sampledB) partialReasons.push('大版图已采样，仅核对保留图形');
    if (hiddenLayersCount > 0) partialReasons.push('已隐藏 ' + hiddenLayersCount + ' 个图层（未参与对比）');
    if (scopedViewport) partialReasons.push('仅核对当前局部视野');
    if (overlapTruncated) partialReasons.push('重叠候选图元超过单次预算上限，部分重叠区域未完整核对');
    if (hitCap) partialReasons.push('差异区域超过 ' + maxRegions + ' 处，已截断展示前 ' + maxRegions + ' 处');
    for (let i = 0; i < extraPartialReasons.length; i++) {
      partialReasons.push(extraPartialReasons[i]);
    }

    const partial = !!(
      cancelled ||
      hitCap ||
      overlapTruncated ||
      incompleteA ||
      incompleteB ||
      depthA > 0 ||
      depthB > 0 ||
      missingA > 0 ||
      missingB > 0 ||
      cycleA > 0 ||
      cycleB > 0 ||
      sampledA ||
      sampledB ||
      hiddenLayersCount > 0 ||
      scopedViewport ||
      extraPartialReasons.length > 0
    );

    let status = 'same';
    if (cancelled) status = 'cancelled';
    else if (doneWork === 0) status = 'empty';
    else if (regions.length > 0) status = 'diff';
    else if (partial) status = 'partial';

    if (typeof cbs.onProgress === 'function') {
      cbs.onProgress({
        percent: cancelled ? (totalWork > 0 ? Math.floor((doneWork / totalWork) * 100) : 0) : 100,
        stageText: cancelled ? '已停止对比' : '对比完成',
        processed: doneWork,
        total: totalWork,
        diffCount: regions.length,
        elapsedMs,
      });
    }
    if (typeof cbs.onDone === 'function') {
      cbs.onDone({
        regions,
        counts,
        layerStats,
        status,
        partial,
        partialReasons,
        cancelled,
        hitCap,
        overlapTruncated,
        tolUm,
        scope: scopedViewport ? 'viewport' : 'all',
        visibleLayersCount,
        totalLayersCount: unifiedLayers.length,
        hiddenLayersCount,
        incompleteA,
        incompleteB,
        depthA,
        depthB,
        missingA,
        missingB,
        cycleA,
        cycleB,
        sampledA,
        sampledB,
        elapsedMs,
        processed: doneWork,
        total: totalWork,
      });
    }
  }

  const probeBuf = [];

  function isCoveredBySide(px, py, layer, coords, dbUm, offX, offY, grid, indices, stampArr, stampObj) {
    if (!layer || !indices.length || !grid) return false;
    const bb = layer.bb;
    const o = layer.o;
    const nArr = layer.n;
    const { cells, large, cellSize, ox, oy, cols, cBias } = grid;
    const c = Math.floor((px - ox) / cellSize);
    const r = Math.floor((py - oy) / cellSize);
    stampObj.val++;
    const stamp = stampObj.val;
    const epsDb = Math.max(1e-5, tolUm / dbUm);

    const testIdx = (k) => {
      if (stampArr[k] === stamp) return false;
      stampArr[k] = stamp;
      const pi = indices[k];
      const p4 = pi * 4;
      const x0 = bb[p4] * dbUm + offX;
      const y0 = bb[p4 + 1] * dbUm + offY;
      const x1 = bb[p4 + 2] * dbUm + offX;
      const y1 = bb[p4 + 3] * dbUm + offY;
      if (px < x0 - tolUm || px > x1 + tolUm || py < y0 - tolUm || py > y1 + tolUm) return false;
      const off = o[pi] * 2;
      const cnt = effectiveVertCount(coords, off, nArr[pi], epsDb);
      if (cnt < 3) return false;
      return pointInPolyUm(px, py, coords, off, cnt, dbUm, offX, offY, tolUm);
    };

    for (let dr = -1; dr <= 1; dr++) {
      const rKey = (r + dr) * cols;
      for (let dc = -1; dc <= 1; dc++) {
        const bucket = cells.get(rKey + (c + dc + cBias));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          if (testIdx(bucket[b])) return true;
        }
      }
    }
    for (let b = 0; b < large.length; b++) {
      if (testIdx(large[b])) return true;
    }
    return false;
  }

  function step(budgetMs) {
    if (finished || cancelled) return true;
    if (!startedAt) startedAt = Date.now();
    if (!tasks.length) {
      complete();
      return true;
    }

    const deadline = Date.now() + (budgetMs > 0 ? budgetMs : sliceMs);

    while (taskIdx < tasks.length && !hitCap && !cancelled) {
      const task = tasks[taskIdx];
      const { U, LA, LB, idxA, idxB } = task;
      if (!layerStats[U.key]) layerStats[U.key] = { del: 0, add: 0 };

      // 单侧独占层：所有在视野内的图形直接计为删除（仅A）或新增（仅B）
      if (!LA || !LB) {
        const isOnlyA = !!LA;
        const L = isOnlyA ? LA : LB;
        const idx = isOnlyA ? idxA : idxB;
        const db = isOnlyA ? dbA : dbB;
        const ox = isOnlyA ? offAX : offBX;
        const oy = isOnlyA ? offAY : offBY;
        const bb = L.bb;
        const kind = isOnlyA ? 'del' : 'add';
        while (task.cursor < idx.length && !hitCap) {
          const pi = idx[task.cursor++];
          doneWork++;
          const p4 = pi * 4;
          const x0 = bb[p4] * db + ox;
          const y0 = bb[p4 + 1] * db + oy;
          const x1 = bb[p4 + 2] * db + ox;
          const y1 = bb[p4 + 3] * db + oy;
          const cx = (x0 + x1) * 0.5;
          const cy = (y0 + y1) * 0.5;
          if (isOnlyA) layerStats[U.key].del++;
          else layerStats[U.key].add++;
          if (!pushRaw({ kind, layerKey: U.key, layerLabel: U.label, x: cx, y: cy, x0, y0, x1, y1 })) break;
          if ((task.cursor & 63) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        if (task.cursor >= idx.length) taskIdx++;
        continue;
      }

      // 双侧共有层 —— 阶段 0：规范几何签名 O(N) 快速对消完全相同的多边形
      if (task.phase === 0) {
        if (!task.sigMapA) {
          task.sigMapA = new Map();
          task.phase0Stage = 'A';
          task.subCursor = 0;
        }
        if (task.phase0Stage === 'A') {
          const oA = LA.o;
          const nA = LA.n;
          while (task.subCursor < idxA.length) {
            const k = task.subCursor++;
            const pi = idxA[k];
            doneWork++;
            const off = oA[pi] * 2;
            const cnt = effectiveVertCount(coordsA, off, nA[pi], epsDbA);
            const sig = polySignature(coordsA, off, cnt, dbA, offAX, offAY, qStep);
            let arr = task.sigMapA.get(sig);
            if (!arr) {
              arr = [];
              task.sigMapA.set(sig, arr);
            }
            arr.push(pi);
            if ((task.subCursor & 63) === 0 && Date.now() >= deadline) {
              emitProgress(false);
              return false;
            }
          }
          task.phase0Stage = 'B';
          task.subCursor = 0;
        }
        if (task.phase0Stage === 'B') {
          const oB = LB.o;
          const nB = LB.n;
          while (task.subCursor < idxB.length) {
            const k = task.subCursor++;
            const pi = idxB[k];
            doneWork++;
            const off = oB[pi] * 2;
            const cnt = effectiveVertCount(coordsB, off, nB[pi], epsDbB);
            const sig = polySignature(coordsB, off, cnt, dbB, offBX, offBY, qStep);
            const arr = task.sigMapA.get(sig);
            if (arr && arr.length > 0) {
              arr.pop(); // 1对1对消完全相同多边形
            } else {
              task.unmatchedB.push(pi);
            }
            if ((task.subCursor & 63) === 0 && Date.now() >= deadline) {
              emitProgress(false);
              return false;
            }
          }
          // 剩余未被对消的 A 侧图元进入待验证列表
          task.sigMapA.forEach((arr) => {
            for (let i = 0; i < arr.length; i++) task.unmatchedA.push(arr[i]);
          });
          task.sigMapA = null;

          if (!task.unmatchedA.length && !task.unmatchedB.length) {
            taskIdx++;
            continue;
          }
          // 补充剩余覆盖校核工作量，保证进度平滑
          const extra = task.unmatchedA.length + task.unmatchedB.length;
          totalWork += extra;
          task.total += extra;
          task.phase = 1;
          task.subCursor = 0;
          task.edgeCursor = 0;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
      }

      // 阶段 1 & 阶段 2 共用：对单侧未匹配图元执行无跳边、全轮廓时间片覆盖验证与局部簇拆分
      if (task.phase === 1 || task.phase === 2) {
        if (!task.gridA && (task.unmatchedA.length > 0 || task.unmatchedB.length > 0)) {
          task.gridA = createLayerGridUm(LA, idxA, dbA, offAX, offAY);
          task.stampA = new Int32Array(idxA.length);
          task.stampObjA = { val: 0 };
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        if (!task.gridB && (task.unmatchedA.length > 0 || task.unmatchedB.length > 0)) {
          task.gridB = createLayerGridUm(LB, idxB, dbB, offBX, offBY);
          task.stampB = new Int32Array(idxB.length);
          task.stampObjB = { val: 0 };
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        // 分帧续算重叠候选扩充：将与未匹配多边形存在包围盒重叠的已匹配多边形纳入边界核验集；
        // 超过单次预算上限 maxOverlapExpand 且确有未收录候选时标记 overlapTruncated -> partial=true
        if (!task.overlapExpanded && (task.unmatchedA.length > 0 || task.unmatchedB.length > 0)) {
          if (!task.overlapExpA2B) {
            const origA = task.unmatchedA.slice();
            const origB = task.unmatchedB.slice();
            task.overlapExpA2B = createOverlapExpander(
              origA,
              LA,
              dbA,
              offAX,
              offAY,
              task.unmatchedB,
              LB,
              dbB,
              offBX,
              offBY,
              task.gridB,
              idxB,
              task.stampB,
              task.stampObjB,
              tolUm,
              maxOverlapExpand
            );
            task.overlapExpB2A = createOverlapExpander(
              origB,
              LB,
              dbB,
              offBX,
              offBY,
              task.unmatchedA,
              LA,
              dbA,
              offAX,
              offAY,
              task.gridA,
              idxA,
              task.stampA,
              task.stampObjA,
              tolUm,
              maxOverlapExpand
            );
          }
          if (task.overlapExpA2B.mode !== 'done') {
            const before = task.overlapExpA2B.added;
            const doneA2B = stepOverlapExpand(task.overlapExpA2B, deadline);
            const delta = task.overlapExpA2B.added - before;
            if (delta > 0) {
              totalWork += delta;
              task.total += delta;
            }
            if (task.overlapExpA2B.truncated) overlapTruncated = true;
            if (!doneA2B) {
              emitProgress(false);
              return false;
            }
          }
          if (task.overlapExpB2A.mode !== 'done') {
            const before = task.overlapExpB2A.added;
            const doneB2A = stepOverlapExpand(task.overlapExpB2A, deadline);
            const delta = task.overlapExpB2A.added - before;
            if (delta > 0) {
              totalWork += delta;
              task.total += delta;
            }
            if (task.overlapExpB2A.truncated) overlapTruncated = true;
            if (!doneB2A) {
              emitProgress(false);
              return false;
            }
          }
          task.overlapExpanded = true;
          task.overlapExpA2B = null;
          task.overlapExpB2A = null;
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }
        // 当双侧均有未匹配图元时，按 0.5*qStep 统计有向边频次：仅在无同侧重叠时 O(N) 秒消未改动旧边
        if (task.unmatchedA.length > 0 && task.unmatchedB.length > 0 && !task.edgeCountsA) {
          task.edgeCountsA = buildEdgeCountMap(LA, coordsA, dbA, offAX, offAY, task.unmatchedA, epsDbA, edgeQStep);
          task.edgeCountsB = buildEdgeCountMap(LB, coordsB, dbB, offBX, offBY, task.unmatchedB, epsDbB, edgeQStep);
          if (Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }

        const isSideA = task.phase === 1;
        const list = isSideA ? task.unmatchedA : task.unmatchedB;
        const ownL = isSideA ? LA : LB;
        const ownCoords = isSideA ? coordsA : coordsB;
        const ownDb = isSideA ? dbA : dbB;
        const ownOffX = isSideA ? offAX : offBX;
        const ownOffY = isSideA ? offAY : offBY;
        const ownEpsDb = isSideA ? epsDbA : epsDbB;
        const ownGrid = isSideA ? task.gridA : task.gridB;
        const ownIdx = isSideA ? idxA : idxB;
        const ownStamp = isSideA ? task.stampA : task.stampB;
        const ownStampObj = isSideA ? task.stampObjA : task.stampObjB;
        const ownEdgeCounts = isSideA ? task.edgeCountsA : task.edgeCountsB;

        const oppL = isSideA ? LB : LA;
        const oppCoords = isSideA ? coordsB : coordsA;
        const oppDb = isSideA ? dbB : dbA;
        const oppOffX = isSideA ? offBX : offAX;
        const oppOffY = isSideA ? offBY : offAY;
        const oppEpsDb = isSideA ? epsDbB : epsDbA;
        const oppGrid = isSideA ? task.gridB : task.gridA;
        const oppIdx = isSideA ? idxB : idxA;
        const oppStamp = isSideA ? task.stampB : task.stampA;
        const oppStampObj = isSideA ? task.stampObjB : task.stampObjA;
        const oppEdgeCounts = isSideA ? task.edgeCountsB : task.edgeCountsA;

        const intKind = isSideA ? 'del' : 'add';
        const extKind = isSideA ? 'add' : 'del';
        const ownBb = ownL.bb;
        const ownO = ownL.o;
        const ownN = ownL.n;

        const strictEps = tolUm * 0.25;
        const tightInset = tolUm * 1.6;
        const outsetNear = tolUm * 1.6;
        const strictOutTol = tolUm * 0.5;
        const inView = (px, py) =>
          !viewBoxUm || (px >= viewBoxUm.x0 && px <= viewBoxUm.x1 && py >= viewBoxUm.y0 && py <= viewBoxUm.y1);

        while (task.subCursor < list.length && !hitCap) {
          const pi = list[task.subCursor];
          const p4 = pi * 4;
          const x0 = ownBb[p4] * ownDb + ownOffX;
          const y0 = ownBb[p4 + 1] * ownDb + ownOffY;
          const x1 = ownBb[p4 + 2] * ownDb + ownOffX;
          const y1 = ownBb[p4 + 3] * ownDb + ownOffY;
          const bw = x1 - x0;
          const bh = y1 - y0;
          const off = ownO[pi] * 2;
          const cnt = effectiveVertCount(ownCoords, off, ownN[pi], ownEpsDb);

          // 快速通道：包围盒与对侧无任何图元相交 -> 整块图形为纯删除/纯新增，无需逐边探测
          if (
            task.edgeCursor === 0 &&
            !hasAnyPolyOverlapInGrid(oppL, oppDb, oppOffX, oppOffY, oppGrid, oppIdx, x0, y0, x1, y1, tolUm)
          ) {
            task.subCursor++;
            doneWork++;
            const rx0 = viewBoxUm ? Math.max(x0, viewBoxUm.x0) : x0;
            const ry0 = viewBoxUm ? Math.max(y0, viewBoxUm.y0) : y0;
            const rx1 = viewBoxUm ? Math.min(x1, viewBoxUm.x1) : x1;
            const ry1 = viewBoxUm ? Math.min(y1, viewBoxUm.y1) : y1;
            if (rx1 >= rx0 && ry1 >= ry0) {
              if (intKind === 'del') layerStats[U.key].del++;
              else layerStats[U.key].add++;
              if (
                !pushRaw({
                  kind: intKind,
                  layerKey: U.key,
                  layerLabel: U.label,
                  x: (rx0 + rx1) * 0.5,
                  y: (ry0 + ry1) * 0.5,
                  x0: rx0,
                  y0: ry0,
                  x1: rx1,
                  y1: ry1,
                })
              ) {
                break;
              }
            }
            if ((task.subCursor & 15) === 0 && Date.now() >= deadline) {
              emitProgress(false);
              return false;
            }
            continue;
          }

          // 首片：采集包围盒内 3×3 均匀内部点（确保即使极端互补边界也能捕获内部材料差）
          if (task.edgeCursor === 0) {
            task.curIntHits.length = 0;
            task.curExtHits.length = 0;
            sampleInteriorGridProbes(
              ownCoords,
              off,
              cnt,
              ownDb,
              ownOffX,
              ownOffY,
              x0,
              y0,
              x1,
              y1,
              tolUm,
              viewBoxUm,
              probeBuf
            );
            for (let p = 0; p < probeBuf.length; p += 2) {
              const px = probeBuf[p];
              const py = probeBuf[p + 1];
              if (!isCoveredBySide(px, py, oppL, oppCoords, oppDb, oppOffX, oppOffY, oppGrid, oppIdx, oppStamp, oppStampObj)) {
                task.curIntHits.push(px, py, px, py);
              }
            }
          }

          // 逐边全覆盖平面剖分探测：按同侧/对侧交点切分为基本子段后逐子段探测中点，确保任意局部孔洞、重叠拼缝与微边移零漏检
          const canCheckInterior = bw > tolUm * 2 && bh > tolUm * 2;
          const minDimQuarter = Math.min(bw, bh) * 0.25;
          const hasOwnOverlap = hasAnyPolyOverlapInGrid(ownL, ownDb, ownOffX, ownOffY, ownGrid, ownIdx, x0, y0, x1, y1, tolUm, pi);
          const allowEdgeSkip = !hasOwnOverlap && !!(ownEdgeCounts && oppEdgeCounts);
          const splitTs = [];
          let pausedMidPoly = false;
          while (task.edgeCursor < cnt) {
            const ei = task.edgeCursor++;
            const ei2 = (ei + 1) % cnt;
            const ax = ownCoords[off + ei * 2] * ownDb + ownOffX;
            const ay = ownCoords[off + ei * 2 + 1] * ownDb + ownOffY;
            const bx = ownCoords[off + ei2 * 2] * ownDb + ownOffX;
            const by = ownCoords[off + ei2 * 2 + 1] * ownDb + ownOffY;
            const dx = bx - ax;
            const dy = by - ay;
            const rawLen = Math.hypot(dx, dy);
            if (rawLen <= tolUm * 1.5) continue;

            if (allowEdgeSkip) {
              const ek = edgeKeyUm(ax, ay, bx, by, edgeQStep);
              if (ownEdgeCounts.get(ek) === oppEdgeCounts.get(ek)) continue;
            }

            const seg = viewBoxUm ? clipSegToBox(ax, ay, bx, by, viewBoxUm) : { ax, ay, bx, by };
            if (!seg) continue;

            const segDx = seg.bx - seg.ax;
            const segDy = seg.by - seg.ay;
            const segLen = Math.hypot(segDx, segDy);
            if (segLen <= tolUm * 1.5) continue;

            const nx = -segDy / segLen;
            const ny = segDx / segLen;

            // 收集当前边与同侧（除自身外）及对侧邻域多边形的全部交点/共线切分点
            splitTs.length = 0;
            splitTs.push(0, 1);
            if (hasOwnOverlap) {
              collectEdgeSplitsFromSide(
                seg.ax,
                seg.ay,
                seg.bx,
                seg.by,
                segLen,
                tolUm,
                ownL,
                ownCoords,
                ownDb,
                ownOffX,
                ownOffY,
                ownGrid,
                ownIdx,
                ownStamp,
                ownStampObj,
                ownEpsDb,
                pi,
                splitTs
              );
            }
            collectEdgeSplitsFromSide(
              seg.ax,
              seg.ay,
              seg.bx,
              seg.by,
              segLen,
              tolUm,
              oppL,
              oppCoords,
              oppDb,
              oppOffX,
              oppOffY,
              oppGrid,
              oppIdx,
              oppStamp,
              oppStampObj,
              oppEpsDb,
              -1,
              splitTs
            );
            if (splitTs.length > 2) splitTs.sort((u, v) => u - v);

            const minStepT = Math.max(1e-7, (tolUm * 1.5) / segLen);
            let prevT = splitTs[0];
            for (let si = 1; si < splitTs.length; si++) {
              const curT = splitTs[si];
              if (curT - prevT <= minStepT) continue;
              const subLen = (curT - prevT) * segLen;
              const t0Sub = prevT;
              const tMid = (t0Sub + curT) * 0.5;
              prevT = curT;

              const sx0 = seg.ax + segDx * t0Sub;
              const sy0 = seg.ay + segDy * t0Sub;
              const sx1 = seg.ax + segDx * curT;
              const sy1 = seg.ay + segDy * curT;
              const subBx0 = sx0 < sx1 ? sx0 : sx1;
              const subBy0 = sy0 < sy1 ? sy0 : sy1;
              const subBx1 = sx0 > sx1 ? sx0 : sx1;
              const subBy1 = sy0 > sy1 ? sy0 : sy1;

              const mx = seg.ax + segDx * tMid;
              const my = seg.ay + segDy * tMid;

              // (1) 边内缩探针：捕获真实删除/新增、局部微改与 1nm 级边移（记录完整未覆盖子段跨度）
              if (canCheckInterior) {
                const inset = Math.min(tightInset, subLen * 0.25, minDimQuarter);
                if (inset > strictEps) {
                  for (let sgn = -1; sgn <= 1; sgn += 2) {
                    const px = mx + nx * inset * sgn;
                    const py = my + ny * inset * sgn;
                    if (
                      inView(px, py) &&
                      pointStrictlyInPolyUm(px, py, ownCoords, off, cnt, ownDb, ownOffX, ownOffY, strictEps) &&
                      !isCoveredBySide(px, py, oppL, oppCoords, oppDb, oppOffX, oppOffY, oppGrid, oppIdx, oppStamp, oppStampObj)
                    ) {
                      task.curIntHits.push(subBx0, subBy0, subBx1, subBy1);
                      break;
                    }
                  }
                }
              }

              // (2) 边外扩探针：精准捕获多孔版图新增/填平的内孔、重叠围孔、内凹缺口与反方向微边移
              const deep = subLen > tolUm * 20 ? Math.min(subLen * 0.25, 0.25) : 0;
              const hasDeep = deep > outsetNear * 2;
              let extHit = false;
              for (let pass = 0; pass < (hasDeep ? 2 : 1) && !extHit; pass++) {
                const dOff = pass === 0 ? outsetNear : deep;
                for (let sgn = -1; sgn <= 1; sgn += 2) {
                  const px = mx + nx * dOff * sgn;
                  const py = my + ny * dOff * sgn;
                  if (
                    inView(px, py) &&
                    !pointInPolyUm(px, py, ownCoords, off, cnt, ownDb, ownOffX, ownOffY, strictOutTol) &&
                    !isCoveredBySide(px, py, ownL, ownCoords, ownDb, ownOffX, ownOffY, ownGrid, ownIdx, ownStamp, ownStampObj) &&
                    isCoveredBySide(px, py, oppL, oppCoords, oppDb, oppOffX, oppOffY, oppGrid, oppIdx, oppStamp, oppStampObj)
                  ) {
                    task.curExtHits.push(subBx0, subBy0, subBx1, subBy1);
                    extHit = true;
                    break;
                  }
                }
              }
            }

            if ((ei & 31) === 31 && Date.now() >= deadline) {
              pausedMidPoly = true;
              break;
            }
          }

          if (pausedMidPoly) {
            emitProgress(false);
            return false;
          }

          // 当前多边形探测结束：按局部连通半径拆分多处分散差异（避免双孔合并为落空巨框）
          task.edgeCursor = 0;
          task.subCursor++;
          doneWork++;

          if (task.curIntHits.length > 0) {
            if (
              !emitLocalHitClusters(
                task.curIntHits,
                intKind,
                U.key,
                U.label,
                { x0, y0, x1, y1 },
                clusterRad,
                pushRaw,
                layerStats[U.key]
              )
            ) {
              task.curIntHits.length = 0;
              task.curExtHits.length = 0;
              break;
            }
          }
          if (!hitCap && task.curExtHits.length > 0) {
            if (
              !emitLocalHitClusters(
                task.curExtHits,
                extKind,
                U.key,
                U.label,
                null,
                clusterRad,
                pushRaw,
                layerStats[U.key]
              )
            ) {
              task.curIntHits.length = 0;
              task.curExtHits.length = 0;
              break;
            }
          }
          task.curIntHits.length = 0;
          task.curExtHits.length = 0;

          if ((task.subCursor & 15) === 0 && Date.now() >= deadline) {
            emitProgress(false);
            return false;
          }
        }

        if (task.subCursor >= list.length) {
          if (task.phase === 1) {
            task.phase = 2;
            task.subCursor = 0;
            task.edgeCursor = 0;
          } else {
            task.edgeCountsA = null;
            task.edgeCountsB = null;
            taskIdx++;
          }
        }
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
  formatUm,
  buildDiffContext,
  createDiffRunner,
};
