/**
 * GDS 版图 → 3D 立体网格构建引擎（纯数据层，不依赖 DOM 或 WebGL）
 *
 * 坐标系映射（Three.js 右手 Y-up，与 2D 俯视图方向完全一致，无镜像）：
 *   3D.x = (layoutX - centerX) * xyScale
 *   3D.y = localY ∈ [0, 1]（渲染期由 layerGroup.position.y / scale.y 实时映射真实 z0 / 厚度 / Z倍率 / 爆炸）
 *   3D.z = -(layoutY - centerY) * xyScale
 *
 * 完整性与预算保障：
 * - 独立传递源版图完整性（文件截断、缺失子单元引用、循环引用、超层级深度跳过）与 3D 渲染抽稀/截断状态；
 * - maxTriangles 为严格硬上限：发射每个多边形前先核算剩余预算，容量不足时按剩余预算保轮廓简化或跳过，
 *   任何情况下实际生成三角面数均不会超过 maxTriangles，且必定标记 renderTruncated / partial 并给出原因；
 * - 按图层合并为 Uint16Array 分块（每块 <= 65532 顶点），兼容全量机型。
 */

const { earcut } = require('./earcut');

const WORLD_SPAN = 100;
const MAX_VERTS_PER_CHUNK = 65532;
const DEFAULT_MAX_POLYS = 12000;
const DEFAULT_MAX_TRIANGLES = 180000;
const DEFAULT_MAX_EDGE_SEGS = 90000;

function createChunkBuilder() {
  return {
    positions: [],
    normals: [],
    indices: [],
    vertCount: 0,
    chunks: [],
  };
}

function flushChunk(cb) {
  if (!cb.vertCount || !cb.indices.length) return;
  cb.chunks.push({
    positions: new Float32Array(cb.positions),
    normals: new Float32Array(cb.normals),
    indices: new Uint16Array(cb.indices),
    vertexCount: cb.vertCount,
    triangleCount: (cb.indices.length / 3) | 0,
  });
  cb.positions = [];
  cb.normals = [];
  cb.indices = [];
  cb.vertCount = 0;
}

function ensureChunkSpace(cb, needVerts) {
  if (cb.vertCount + needVerts > MAX_VERTS_PER_CHUNK) {
    flushChunk(cb);
  }
}

function pushVert(cb, x, y, z, nx, ny, nz) {
  cb.positions.push(x, y, z);
  cb.normals.push(nx, ny, nz);
  return cb.vertCount++;
}

/**
 * 轴对齐矩形快路径（24 顶点 / 12 三角形，每面独立法线保证棱角清晰）
 */
function emitBox(cb, edgePositions, x0, y0, x1, y1, collectEdges) {
  ensureChunkSpace(cb, 24);
  const z0 = -y0;
  const z1 = -y1;

  // 顶面 (+Y)
  const t0 = pushVert(cb, x0, 1, z0, 0, 1, 0);
  const t1 = pushVert(cb, x1, 1, z0, 0, 1, 0);
  const t2 = pushVert(cb, x1, 1, z1, 0, 1, 0);
  const t3 = pushVert(cb, x0, 1, z1, 0, 1, 0);
  cb.indices.push(t0, t1, t2, t0, t2, t3);

  // 底面 (-Y)
  const b0 = pushVert(cb, x0, 0, z0, 0, -1, 0);
  const b1 = pushVert(cb, x1, 0, z0, 0, -1, 0);
  const b2 = pushVert(cb, x1, 0, z1, 0, -1, 0);
  const b3 = pushVert(cb, x0, 0, z1, 0, -1, 0);
  cb.indices.push(b0, b2, b1, b0, b3, b2);

  // 前侧 (+Z，外法线 (0, 0, 1))
  const f0 = pushVert(cb, x0, 0, z0, 0, 0, 1);
  const f1 = pushVert(cb, x1, 0, z0, 0, 0, 1);
  const f2 = pushVert(cb, x1, 1, z0, 0, 0, 1);
  const f3 = pushVert(cb, x0, 1, z0, 0, 0, 1);
  cb.indices.push(f0, f1, f2, f0, f2, f3);

  // 右侧 (+X，外法线 (1, 0, 0))
  const r0 = pushVert(cb, x1, 0, z0, 1, 0, 0);
  const r1 = pushVert(cb, x1, 0, z1, 1, 0, 0);
  const r2 = pushVert(cb, x1, 1, z1, 1, 0, 0);
  const r3 = pushVert(cb, x1, 1, z0, 1, 0, 0);
  cb.indices.push(r0, r1, r2, r0, r2, r3);

  // 后侧 (-Z，外法线 (0, 0, -1))
  const k0 = pushVert(cb, x1, 0, z1, 0, 0, -1);
  const k1 = pushVert(cb, x0, 0, z1, 0, 0, -1);
  const k2 = pushVert(cb, x0, 1, z1, 0, 0, -1);
  const k3 = pushVert(cb, x1, 1, z1, 0, 0, -1);
  cb.indices.push(k0, k1, k2, k0, k2, k3);

  // 左侧 (-X，外法线 (-1, 0, 0))
  const l0 = pushVert(cb, x0, 0, z1, -1, 0, 0);
  const l1 = pushVert(cb, x0, 0, z0, -1, 0, 0);
  const l2 = pushVert(cb, x0, 1, z0, -1, 0, 0);
  const l3 = pushVert(cb, x0, 1, z1, -1, 0, 0);
  cb.indices.push(l0, l1, l2, l0, l2, l3);

  if (collectEdges) {
    const ey = 1.003;
    edgePositions.push(
      x0, ey, z0, x1, ey, z0,
      x1, ey, z0, x1, ey, z1,
      x1, ey, z1, x0, ey, z1,
      x0, ey, z1, x0, ey, z0
    );
  }
  return 12;
}

/**
 * 清洗多边形顶点：去相邻重合点、去首尾闭合点，确保顶面为 2D 逆时针（CCW）
 */
function sanitizeRing(coords, start, count, cx, cy, xyScale) {
  const raw = [];
  const eps = 1e-6;
  for (let k = 0; k < count; k++) {
    const idx = start + k * 2;
    const x = (coords[idx] - cx) * xyScale;
    const y = (coords[idx + 1] - cy) * xyScale;
    if (!isFinite(x) || !isFinite(y)) continue;
    const len = raw.length;
    if (len >= 2 && Math.abs(x - raw[len - 2]) <= eps && Math.abs(y - raw[len - 1]) <= eps) {
      continue;
    }
    raw.push(x, y);
  }
  while (
    raw.length >= 6 &&
    Math.abs(raw[0] - raw[raw.length - 2]) <= eps &&
    Math.abs(raw[1] - raw[raw.length - 1]) <= eps
  ) {
    raw.pop();
    raw.pop();
  }
  const n = raw.length >> 1;
  if (n < 3) return null;

  let area2 = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    area2 += raw[j * 2] * raw[i * 2 + 1] - raw[i * 2] * raw[j * 2 + 1];
  }
  if (Math.abs(area2) <= 1e-10) return null;

  if (area2 < 0) {
    for (let l = 0, r = n - 1; l < r; l++, r--) {
      const tx = raw[l * 2];
      const ty = raw[l * 2 + 1];
      raw[l * 2] = raw[r * 2];
      raw[l * 2 + 1] = raw[r * 2 + 1];
      raw[r * 2] = tx;
      raw[r * 2 + 1] = ty;
    }
  }
  return raw;
}

/**
 * 判断 4 顶点 CCW 环是否为轴对齐矩形
 */
function tryAxisAlignedRect(ring) {
  if (ring.length !== 8) return null;
  const x0 = ring[0], y0 = ring[1];
  const x1 = ring[2], y1 = ring[3];
  const x2 = ring[4], y2 = ring[5];
  const x3 = ring[6], y3 = ring[7];
  const tol = 1e-5;
  const horizFirst = Math.abs(y0 - y1) <= tol && Math.abs(x1 - x2) <= tol && Math.abs(y2 - y3) <= tol && Math.abs(x3 - x0) <= tol;
  const vertFirst = Math.abs(x0 - x1) <= tol && Math.abs(y1 - y2) <= tol && Math.abs(x2 - x3) <= tol && Math.abs(y3 - y0) <= tol;
  if (!horizFirst && !vertFirst) return null;
  const minX = Math.min(x0, x1, x2, x3);
  const maxX = Math.max(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxY = Math.max(y0, y1, y2, y3);
  if (maxX - minX <= tol || maxY - minY <= tol) return null;
  return { x0: minX, y0: minY, x1: maxX, y1: maxY };
}

/**
 * 计算单多边形挤出的精确三角面上界：
 * - 轴对齐矩形：12 面
 * - 任意 n 顶点简单多边形：顶面 <= n-2，底面 <= n-2，侧壁 <= 2n，总计严格 <= 4n - 4
 */
function estimatePolyMaxTriangles(ring, rect) {
  if (rect) return 12;
  const n = ring.length >> 1;
  return Math.max(0, 4 * n - 4);
}

/**
 * 将高顶点多边形按目标顶点数等弧长/等步长简化，以严格适配剩余三角面预算
 */
function simplifyRingToMaxVerts(ring, maxVerts) {
  const n = ring.length >> 1;
  if (maxVerts < 3 || n <= maxVerts) return ring;
  const sampled = [];
  const step = n / maxVerts;
  const eps = 1e-6;
  for (let k = 0; k < maxVerts; k++) {
    const idx = Math.min(n - 1, Math.floor(k * step)) * 2;
    const x = ring[idx];
    const y = ring[idx + 1];
    const len = sampled.length;
    if (len >= 2 && Math.abs(x - sampled[len - 2]) <= eps && Math.abs(y - sampled[len - 1]) <= eps) {
      continue;
    }
    sampled.push(x, y);
  }
  while (
    sampled.length >= 6 &&
    Math.abs(sampled[0] - sampled[sampled.length - 2]) <= eps &&
    Math.abs(sampled[1] - sampled[sampled.length - 1]) <= eps
  ) {
    sampled.pop();
    sampled.pop();
  }
  const m = sampled.length >> 1;
  if (m < 3) return null;
  let area2 = 0;
  for (let i = 0, j = m - 1; i < m; j = i++) {
    area2 += sampled[j * 2] * sampled[i * 2 + 1] - sampled[i * 2] * sampled[j * 2 + 1];
  }
  if (Math.abs(area2) <= 1e-10) return null;
  if (area2 < 0) {
    for (let l = 0, r = m - 1; l < r; l++, r--) {
      const tx = sampled[l * 2];
      const ty = sampled[l * 2 + 1];
      sampled[l * 2] = sampled[r * 2];
      sampled[l * 2 + 1] = sampled[r * 2 + 1];
      sampled[r * 2] = tx;
      sampled[r * 2 + 1] = ty;
    }
  }
  return sampled;
}

function ringBoundsBox(ring) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i];
    const y = ring[i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!(x1 > x0 + 1e-6 && y1 > y0 + 1e-6)) return null;
  return { x0, y0, x1, y1 };
}

/**
 * 任意简单多边形挤出（顶面 + 底面 + 独立法线侧壁）
 */
function emitExtrudedPolygon(cb, edgePositions, ring, rect, collectEdges) {
  if (rect) {
    return emitBox(cb, edgePositions, rect.x0, rect.y0, rect.x1, rect.y1, collectEdges);
  }

  const n = ring.length >> 1;
  const tris = earcut(ring, null, 2);
  if (!tris.length) return 0;

  let addedTris = 0;

  // 1) 顶面与底面
  const capVerts = n * 2;
  if (capVerts <= MAX_VERTS_PER_CHUNK) {
    ensureChunkSpace(cb, capVerts);
    const topBase = cb.vertCount;
    for (let i = 0; i < n; i++) {
      pushVert(cb, ring[i * 2], 1, -ring[i * 2 + 1], 0, 1, 0);
    }
    const botBase = cb.vertCount;
    for (let i = 0; i < n; i++) {
      pushVert(cb, ring[i * 2], 0, -ring[i * 2 + 1], 0, -1, 0);
    }

    for (let t = 0; t < tris.length; t += 3) {
      let i0 = tris[t];
      let i1 = tris[t + 1];
      let i2 = tris[t + 2];
      const ax = ring[i0 * 2], ay = ring[i0 * 2 + 1];
      const bx = ring[i1 * 2], by = ring[i1 * 2 + 1];
      const cx = ring[i2 * 2], cy = ring[i2 * 2 + 1];
      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (cross < 0) {
        const tmp = i1;
        i1 = i2;
        i2 = tmp;
      }
      cb.indices.push(topBase + i0, topBase + i1, topBase + i2);
      cb.indices.push(botBase + i0, botBase + i2, botBase + i1);
      addedTris += 2;
    }
  }

  // 2) 垂直侧壁
  const ey = 1.003;
  for (let i = 0; i < n; i++) {
    const j = i + 1 < n ? i + 1 : 0;
    const xa = ring[i * 2];
    const ya = ring[i * 2 + 1];
    const xb = ring[j * 2];
    const yb = ring[j * 2 + 1];
    const dx = xb - xa;
    const dy = yb - ya;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-7) continue;

    const nx = dy / len;
    const nz = dx / len;
    const za = -ya;
    const zb = -yb;

    ensureChunkSpace(cb, 4);
    const v0 = pushVert(cb, xa, 0, za, nx, 0, nz);
    const v1 = pushVert(cb, xb, 0, zb, nx, 0, nz);
    const v2 = pushVert(cb, xb, 1, zb, nx, 0, nz);
    const v3 = pushVert(cb, xa, 1, za, nx, 0, nz);
    cb.indices.push(v0, v1, v2, v0, v2, v3);
    addedTris += 2;

    if (collectEdges) {
      edgePositions.push(xa, ey, za, xb, ey, zb);
    }
  }

  return addedTris;
}

function formatNamePreview(names) {
  if (!Array.isArray(names) || !names.length) return '';
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? shown + ' 等 ' + names.length + ' 个' : shown;
}

/**
 * 独立汇总源版图完整性（文件结构截断、缺失子单元引用、循环引用、超层级深度跳过）
 */
function inspectSourceIntegrity(scene) {
  const st = (scene && scene.stats) || {};
  const reasons = [];

  const fileIncomplete = !!(scene && scene.incomplete);
  if (fileIncomplete) {
    const rawReasons = Array.isArray(scene.incompleteReasons) && scene.incompleteReasons.length
      ? scene.incompleteReasons.join('；')
      : 'GDS 文件不完整或存在截断记录';
    reasons.push('源文件异常：' + rawReasons);
  }

  const missingRefHit = st.missingRefHit | 0;
  const skippedMissingCells = Array.isArray(st.skippedMissingCells) ? st.skippedMissingCells.slice() : [];
  if (missingRefHit > 0) {
    const suffix = formatNamePreview(skippedMissingCells);
    reasons.push('缺失子单元引用（' + missingRefHit + ' 处' + (suffix ? '：' + suffix : '') + '）');
  }

  const cycleRefHit = st.cycleRefHit | 0;
  const skippedCycleCells = Array.isArray(st.skippedCycleCells) ? st.skippedCycleCells.slice() : [];
  if (cycleRefHit > 0) {
    const suffix = formatNamePreview(skippedCycleCells);
    reasons.push('跳过循环引用（' + cycleRefHit + ' 处' + (suffix ? '：' + suffix : '') + '）');
  }

  const maxDepthHit = st.maxDepthHit | 0;
  const skippedDepthCells = Array.isArray(st.skippedDepthCells) ? st.skippedDepthCells.slice() : [];
  if (maxDepthHit > 0) {
    const suffix = formatNamePreview(skippedDepthCells);
    reasons.push('超出层级深度上限（' + maxDepthHit + ' 处' + (suffix ? '：' + suffix : '') + '）');
  }

  const sourceIncomplete =
    fileIncomplete ||
    !!st.hierarchyIncomplete ||
    missingRefHit > 0 ||
    cycleRefHit > 0 ||
    maxDepthHit > 0;

  if (sourceIncomplete && !reasons.length) {
    reasons.push('源版图存在未完整展开的层级引用');
  }

  return {
    sourceIncomplete,
    sourceIncompleteReasons: reasons,
    fileIncomplete,
    missingRefHit,
    skippedMissingCells,
    cycleRefHit,
    skippedCycleCells,
    maxDepthHit,
    skippedDepthCells,
  };
}

/**
 * 将整个 GDS scene 构建为按层分组的 3D 网格数据包
 */
function buildSceneMeshes(scene, stackup, options) {
  if (!scene || !scene.layers || !scene.bbox) {
    throw new Error('无效的版图场景数据');
  }

  const opts = options || {};
  const maxPolys = Math.max(1, typeof opts.maxPolys === 'number' ? Math.floor(opts.maxPolys) : DEFAULT_MAX_POLYS);
  const maxTriangles = Math.max(
    1,
    typeof opts.maxTriangles === 'number' ? Math.floor(opts.maxTriangles) : DEFAULT_MAX_TRIANGLES
  );
  const maxEdgeSegs = Math.max(0, typeof opts.maxEdgeSegs === 'number' ? opts.maxEdgeSegs : DEFAULT_MAX_EDGE_SEGS);

  const bbox = scene.bbox;
  const dbUnitUm = scene.dbUnitUm > 0 ? scene.dbUnitUm : 0.001;
  const spanDbX = Math.max(1e-6, bbox.x1 - bbox.x0);
  const spanDbY = Math.max(1e-6, bbox.y1 - bbox.y0);
  const spanDb = Math.max(spanDbX, spanDbY);
  const spanUmX = spanDbX * dbUnitUm;
  const spanUmY = spanDbY * dbUnitUm;
  const spanUm = Math.max(spanUmX, spanUmY, 1e-3);

  const cx = (bbox.x0 + bbox.x1) * 0.5;
  const cy = (bbox.y0 + bbox.y1) * 0.5;
  const xyScale = WORLD_SPAN / spanDb;
  const umToScene = WORLD_SPAN / spanUm;

  const stackLayers = (stackup && stackup.layers) || [];
  let maxStackTopUm = 0;
  for (let i = 0; i < stackLayers.length; i++) {
    const top = (stackLayers[i].z0Um || 0) + (stackLayers[i].thicknessUm || 0.25);
    if (top > maxStackTopUm) maxStackTopUm = top;
  }
  if (maxStackTopUm < 0.2) maxStackTopUm = 1.0;
  const naturalHeightScene = maxStackTopUm * umToScene;
  const targetHeightScene = 16;
  let defaultZExaggeration = naturalHeightScene > 0 ? targetHeightScene / naturalHeightScene : 1;
  defaultZExaggeration = Math.max(1, Math.min(80, Math.round(defaultZExaggeration * 10) / 10));

  const layerCount = scene.layers.length;
  const explodeStepScene = layerCount > 1 ? Math.max(3, Math.min(10, 32 / layerCount)) : 6;

  // 1) 独立采集源版图完整性（与 3D 渲染抽稀分离）
  const integrity = inspectSourceIntegrity(scene);

  // 2) 统计输入图形总数与多边形预算抽稀
  let totalInputPolys = 0;
  for (let li = 0; li < scene.layers.length; li++) {
    totalInputPolys += scene.layers[li].count || 0;
  }

  let selectedByLayer = null;
  let renderTruncated = false;
  const renderTruncatedReasons = [];

  if (scene.stats && (scene.stats.sampled || scene.stats.truncated)) {
    renderTruncated = true;
    renderTruncatedReasons.push('解析阶段已按顶点预算抽稀（仅显示部分图形或简化轮廓）');
  }

  if (totalInputPolys > maxPolys) {
    renderTruncated = true;
    renderTruncatedReasons.push(
      '图形数超过 3D 渲染预算（' + totalInputPolys + ' > ' + maxPolys + '），已按面积优先保留主结构'
    );
    const candidates = [];
    for (let li = 0; li < scene.layers.length; li++) {
      const L = scene.layers[li];
      const bb = L.bb;
      const cnt = L.count || 0;
      for (let i = 0; i < cnt; i++) {
        const w = Math.abs(bb[i * 4 + 2] - bb[i * 4]);
        const h = Math.abs(bb[i * 4 + 3] - bb[i * 4 + 1]);
        candidates.push({ li, i, area: w * h });
      }
    }
    candidates.sort((a, b) => b.area - a.area);
    selectedByLayer = new Array(scene.layers.length);
    for (let li = 0; li < scene.layers.length; li++) selectedByLayer[li] = [];
    const limit = Math.min(maxPolys, candidates.length);
    for (let k = 0; k < limit; k++) {
      selectedByLayer[candidates[k].li].push(candidates[k].i);
    }
  }

  const coords = scene.coords;
  const layerMeshes = [];
  let totalPolysRendered = 0;
  let totalTriangles = 0;
  let totalVertices = 0;
  let totalEdgeSegs = 0;
  let simplifiedByTriangleBudget = 0;
  let skippedByTriangleBudget = 0;

  for (let li = 0; li < scene.layers.length; li++) {
    const L = scene.layers[li];
    const key = L.key || (L.layer + '/' + L.datatype);
    const cb = createChunkBuilder();
    const edgePositions = [];
    const oArr = L.o;
    const nArr = L.n;
    const indicesToBuild = selectedByLayer ? selectedByLayer[li] : null;
    const iterCount = indicesToBuild ? indicesToBuild.length : (L.count || 0);
    let layerRendered = 0;

    for (let idx = 0; idx < iterCount; idx++) {
      const pi = indicesToBuild ? indicesToBuild[idx] : idx;
      const start = oArr[pi] * 2;
      const vCnt = nArr[pi];
      let ring = sanitizeRing(coords, start, vCnt, cx, cy, xyScale);
      if (!ring) continue;

      let rect = tryAxisAlignedRect(ring);
      let estMax = estimatePolyMaxTriangles(ring, rect);
      const rem = maxTriangles - totalTriangles;

      // 严格硬上限：发射前检查剩余预算，容量不足时先尝试简化适配，仍放不下则跳过
      if (estMax > rem) {
        if (rem < 12) {
          skippedByTriangleBudget++;
          continue;
        }
        const n = ring.length >> 1;
        let fitted = false;
        if (!rect && n > 4) {
          const maxVertsFit = Math.floor((rem + 4) / 4);
          if (maxVertsFit >= 4) {
            const simp = simplifyRingToMaxVerts(ring, maxVertsFit);
            if (simp) {
              const simpRect = tryAxisAlignedRect(simp);
              const simpEst = estimatePolyMaxTriangles(simp, simpRect);
              if (simpEst <= rem) {
                ring = simp;
                rect = simpRect;
                estMax = simpEst;
                fitted = true;
                simplifiedByTriangleBudget++;
              }
            }
          }
          if (!fitted) {
            const box = ringBoundsBox(ring);
            if (box && 12 <= rem) {
              rect = box;
              estMax = 12;
              fitted = true;
              simplifiedByTriangleBudget++;
            }
          }
        }
        if (!fitted) {
          skippedByTriangleBudget++;
          continue;
        }
      }

      const collectEdges = totalEdgeSegs + (ring.length >> 1) <= maxEdgeSegs;
      const tris = emitExtrudedPolygon(cb, edgePositions, ring, rect, collectEdges);
      if (tris > 0) {
        totalTriangles += tris;
        totalPolysRendered++;
        layerRendered++;
        if (collectEdges) totalEdgeSegs += ring.length >> 1;
      }
    }

    flushChunk(cb);
    for (let c = 0; c < cb.chunks.length; c++) {
      totalVertices += cb.chunks[c].vertexCount;
    }

    layerMeshes.push({
      key,
      layer: L.layer | 0,
      datatype: L.datatype | 0,
      label: L.label || ('L' + L.layer + '/' + L.datatype),
      color: L.color || '#2563eb',
      renderedPolys: layerRendered,
      inputPolys: L.count || 0,
      chunks: cb.chunks,
      edgePositions: edgePositions.length ? new Float32Array(edgePositions) : null,
    });
  }

  if (simplifiedByTriangleBudget > 0) {
    renderTruncated = true;
    renderTruncatedReasons.push(
      '三角面预算上限（' + maxTriangles + '）触发：' + simplifiedByTriangleBudget + ' 个高顶点图形已简化轮廓'
    );
  }
  if (skippedByTriangleBudget > 0) {
    renderTruncated = true;
    renderTruncatedReasons.push(
      '三角面预算上限（' + maxTriangles + '）已满：省略 ' + skippedByTriangleBudget + ' 个图形'
    );
  }

  const partial = integrity.sourceIncomplete || renderTruncated;
  const partialReasons = integrity.sourceIncompleteReasons.concat(renderTruncatedReasons);
  const sceneWidth = spanDbX * xyScale;
  const sceneDepth = spanDbY * xyScale;

  return {
    metrics: {
      spanUmX: Math.round(spanUmX * 1000) / 1000,
      spanUmY: Math.round(spanUmY * 1000) / 1000,
      spanUm: Math.round(spanUm * 1000) / 1000,
      sceneWidth,
      sceneDepth,
      umToScene,
      defaultZExaggeration,
      explodeStepScene,
      worldSpan: WORLD_SPAN,
    },
    stats: {
      inputPolys: totalInputPolys,
      renderedPolys: totalPolysRendered,
      triangles: totalTriangles,
      maxTriangles,
      vertices: totalVertices,
      layerCount: layerMeshes.length,
      simplifiedByTriangleBudget,
      skippedByTriangleBudget,
      sourceIncomplete: integrity.sourceIncomplete,
      sourceIncompleteReasons: integrity.sourceIncompleteReasons,
      sourceIntegrity: integrity,
      renderTruncated,
      renderTruncatedReasons,
      partial,
      partialReasons,
    },
    layers: layerMeshes,
  };
}

module.exports = {
  WORLD_SPAN,
  MAX_VERTS_PER_CHUNK,
  DEFAULT_MAX_POLYS,
  DEFAULT_MAX_TRIANGLES,
  sanitizeRing,
  tryAxisAlignedRect,
  estimatePolyMaxTriangles,
  inspectSourceIntegrity,
  buildSceneMeshes,
};
