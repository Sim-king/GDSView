/**
 * 版图渲染：把展平后的多边形画到 canvas 2d 上
 * 与页面解耦，方便单独验证
 *
 * view = { w, h, dpr, scale, cx, cy }   scale 单位：屏幕 px / 数据库单位
 * opts = { fast, wire, bg }
 */

const TINY = 0.02; // 屏幕尺寸小于该值（两边都小）直接丢弃
const FLAT = 1.6; // 小于该值用包围盒矩形代替真实轮廓
const FAST_FLAT = 8; // 拖动/缩放中仅对小于该像素尺寸的图元退成包围盒，大图形仍保持真实轮廓
const GRID_SIZE = 32; // 32x32 均匀网格空间索引
const GRID_MIN_POLYS = 512; // 单层图元数达到该阈值后惰性建立网格索引
const BATCH_POLYS = 3500; // 单次 fill/stroke 路径最大图元数，避免 Skia/CoreGraphics 巨型 Path 卡死白屏
const BATCH_VERTS = 16000; // 单次 fill/stroke 路径最大顶点数

// 复用屏幕像素占位位图（每层亚像素小图形同像素只画一次，大幅消除全览过绘）
let sharedOcc = null;
let sharedOccSize = 0;

function getOccBitset(w, h) {
  const bytes = ((w * h + 7) >> 3) || 1;
  if (!sharedOcc || sharedOccSize < bytes) {
    sharedOcc = new Uint8Array(bytes);
    sharedOccSize = bytes;
  } else {
    sharedOcc.fill(0, 0, bytes);
  }
  return sharedOcc;
}

function ensureLayerGrid(L) {
  if (L._gridReady) return L._grid;
  L._gridReady = true;
  const total = L.n.length;
  const bb = L.bb;
  if (total < GRID_MIN_POLYS) {
    L._grid = null;
    return null;
  }

  let lx0 = Infinity;
  let ly0 = Infinity;
  let lx1 = -Infinity;
  let ly1 = -Infinity;
  for (let i = 0; i < total; i++) {
    const b4 = i * 4;
    if (bb[b4] < lx0) lx0 = bb[b4];
    if (bb[b4 + 1] < ly0) ly0 = bb[b4 + 1];
    if (bb[b4 + 2] > lx1) lx1 = bb[b4 + 2];
    if (bb[b4 + 3] > ly1) ly1 = bb[b4 + 3];
  }
  const spanX = lx1 - lx0;
  const spanY = ly1 - ly0;
  if (!(spanX > 0) || !(spanY > 0)) {
    L._grid = null;
    return null;
  }

  const G = GRID_SIZE;
  const cellTotal = G * G;
  const invW = G / spanX;
  const invH = G / spanY;
  const counts = new Uint32Array(cellTotal);
  let largeCount = 0;

  // 第一遍：统计每个网格桶与跨格大图元数量
  for (let i = 0; i < total; i++) {
    const b4 = i * 4;
    let gx0 = Math.floor((bb[b4] - lx0) * invW);
    let gy0 = Math.floor((bb[b4 + 1] - ly0) * invH);
    let gx1 = Math.floor((bb[b4 + 2] - lx0) * invW);
    let gy1 = Math.floor((bb[b4 + 3] - ly0) * invH);
    if (gx0 < 0) gx0 = 0;
    else if (gx0 >= G) gx0 = G - 1;
    if (gx1 < 0) gx1 = 0;
    else if (gx1 >= G) gx1 = G - 1;
    if (gy0 < 0) gy0 = 0;
    else if (gy0 >= G) gy0 = G - 1;
    if (gy1 < 0) gy1 = 0;
    else if (gy1 >= G) gy1 = G - 1;

    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) <= 4) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const row = gy * G;
        for (let gx = gx0; gx <= gx1; gx++) counts[row + gx]++;
      }
    } else {
      largeCount++;
    }
  }

  // 构建紧凑 CSR 索引（零碎对象分配）
  const offsets = new Uint32Array(cellTotal + 1);
  for (let c = 0; c < cellTotal; c++) offsets[c + 1] = offsets[c] + counts[c];
  const cursor = offsets.slice();
  const indices = new Uint32Array(offsets[cellTotal]);
  const large = new Uint32Array(largeCount);
  let largePos = 0;

  for (let i = 0; i < total; i++) {
    const b4 = i * 4;
    let gx0 = Math.floor((bb[b4] - lx0) * invW);
    let gy0 = Math.floor((bb[b4 + 1] - ly0) * invH);
    let gx1 = Math.floor((bb[b4 + 2] - lx0) * invW);
    let gy1 = Math.floor((bb[b4 + 3] - ly0) * invH);
    if (gx0 < 0) gx0 = 0;
    else if (gx0 >= G) gx0 = G - 1;
    if (gx1 < 0) gx1 = 0;
    else if (gx1 >= G) gx1 = G - 1;
    if (gy0 < 0) gy0 = 0;
    else if (gy0 >= G) gy0 = G - 1;
    if (gy1 < 0) gy1 = 0;
    else if (gy1 >= G) gy1 = G - 1;

    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) <= 4) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const row = gy * G;
        for (let gx = gx0; gx <= gx1; gx++) {
          indices[cursor[row + gx]++] = i;
        }
      }
    } else {
      large[largePos++] = i;
    }
  }

  L._grid = {
    size: G,
    x0: lx0,
    y0: ly0,
    x1: lx1,
    y1: ly1,
    invW,
    invH,
    offsets,
    indices,
    large,
    seen: new Uint32Array(total),
    stamp: 0,
  };
  return L._grid;
}

/**
 * 创建可分帧执行的渲染任务：
 * - step(budgetMs)：在时间预算内推进绘制（budgetMs <= 0 表示一次性画完），返回 true 表示全部完成
 * - 内置路径分批提交（避免单次 beginPath/fill 塞进数十万图元导致 Canvas 白屏卡死）
 * - 内置亚像素屏幕占位去重（全览几十万细碎图元时每个屏幕像素每层最多画 1 个 1px 块）
 */
function createSceneRenderer(ctx, scene, view, opts) {
  const o = opts || {};
  const W = Math.max(1, Math.round(view.w));
  const H = Math.max(1, Math.round(view.h));
  const dpr = view.dpr || 1;
  const s = view.scale;
  const cx = view.cx;
  const cy = view.cy;

  const halfW = W / 2;
  const halfH = H / 2;
  const vx0 = cx - halfW / s;
  const vx1 = cx + halfW / s;
  const vy0 = cy - halfH / s;
  const vy1 = cy + halfH / s;

  const sxk = s;
  const sxb = halfW - cx * s;
  const syk = -s;
  const syb = halfH + cy * s;

  const coords = scene.coords;
  const layers = scene.layers;
  const wire = !!o.wire;
  const fast = !!o.fast;
  const forceBox = !!o.forceBox;
  const flatLimit = fast ? FAST_FLAT : FLAT;
  const minStep =
    typeof o.minStep === 'number' ? o.minStep : fast ? 2.5 : 0.35;
  const stride = o.stride > 1 ? Math.floor(o.stride) : 1;
  const maxOutlinePolys = o.maxOutlinePolys || 0;
  const batchPolys = o.noBatch ? 1e9 : o.batchPolys || BATCH_POLYS;
  const batchVerts = o.noBatch ? 1e9 : o.batchVerts || BATCH_VERTS;

  // 判断当前是否处于局部放大视野；全览首帧不急着建 32x32 网格，避免打开瞬间卡顿
  const sb = scene.bbox;
  const sceneArea = sb ? Math.max(1, (sb.x1 - sb.x0) * (sb.y1 - sb.y0)) : 0;
  const viewArea = (vx1 - vx0) * (vy1 - vy0);
  const zoomedIn = sceneArea > 0 && viewArea < sceneArea * 0.65;

  const result = { polys: 0, layers: 0, verts: 0, visited: 0, aborted: false };

  let started = false;
  let done = false;
  let li = 0;
  let layerState = null;

  const flushBatch = (L, state) => {
    if (!state.batchPolys) return;
    if (wire) {
      ctx.strokeStyle = L.color;
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      ctx.fillStyle = L.fill || L.color;
      ctx.fill();
      if (o.outline && (!maxOutlinePolys || state.totalDrew <= maxOutlinePolys)) {
        ctx.strokeStyle = L.color;
        ctx.lineWidth = o.outlineWidth || 0.5;
        ctx.stroke();
      }
    }
    state.batchPolys = 0;
    state.batchVerts = 0;
    ctx.beginPath();
  };

  const initLayer = (L) => {
    const total = L.n.length;
    if (!L.visible || !total) return null;

    // 只有局部放大（或已建好网格）才使用网格索引，避免全览首帧建表耗时
    const grid = L._gridReady ? L._grid : zoomedIn ? ensureLayerGrid(L) : null;
    if (grid && (grid.x0 > vx1 || grid.x1 < vx0 || grid.y0 > vy1 || grid.y1 < vy0)) {
      return null;
    }

    let mode = 'linear';
    let gridMeta = null;
    if (grid && stride === 1) {
      const G = grid.size;
      let cx0 = Math.floor((vx0 - grid.x0) * grid.invW);
      let cy0 = Math.floor((vy0 - grid.y0) * grid.invH);
      let cx1 = Math.floor((vx1 - grid.x0) * grid.invW);
      let cy1 = Math.floor((vy1 - grid.y0) * grid.invH);
      if (cx0 < 0) cx0 = 0;
      else if (cx0 >= G) cx0 = G - 1;
      if (cx1 < 0) cx1 = 0;
      else if (cx1 >= G) cx1 = G - 1;
      if (cy0 < 0) cy0 = 0;
      else if (cy0 >= G) cy0 = G - 1;
      if (cy1 < 0) cy1 = 0;
      else if (cy1 >= G) cy1 = G - 1;
      const cellCount = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
      if (cellCount <= G * G * 0.6) {
        mode = 'grid';
        let stamp = ++grid.stamp;
        if (stamp >= 0xfffffff0) {
          grid.seen.fill(0);
          stamp = 1;
          grid.stamp = 1;
        }
        gridMeta = {
          grid,
          stamp,
          phase: 'large',
          largeIdx: 0,
          cx0,
          cx1,
          cy0,
          cy1,
          gx: cx0,
          gy: cy0,
          cellPos: -1,
          cellEnd: -1,
        };
      }
    }

    // 图元较多且可能出现亚像素重绘时启用屏幕占位位图去重
    const useOcc = total >= 2000 && !wire;
    const occ = useOcc ? getOccBitset(W, H) : null;

    ctx.beginPath();
    return {
      L,
      oArr: L.o,
      nArr: L.n,
      bb: L.bb,
      total,
      mode,
      linearIdx: 0,
      gridMeta,
      occ,
      batchPolys: 0,
      batchVerts: 0,
      totalDrew: 0,
    };
  };

  const drawOne = (state, i) => {
    result.visited++;
    const bb = state.bb;
    const b4 = i * 4;
    const px0 = bb[b4];
    const py0 = bb[b4 + 1];
    const px1 = bb[b4 + 2];
    const py1 = bb[b4 + 3];
    if (px0 > vx1 || px1 < vx0 || py0 > vy1 || py1 < vy0) return;

    const rx0 = px0 * sxk + sxb;
    const rx1 = px1 * sxk + sxb;
    const ry0 = py1 * syk + syb;
    const ry1 = py0 * syk + syb;
    const pw = rx1 - rx0;
    const ph = ry1 - ry0;
    if (pw < TINY && ph < TINY) return;

    if (forceBox || (pw < flatLimit && ph < flatLimit)) {
      // 亚像素屏幕占位去重：同一图层落在同一屏幕像素上的无数微图形只画 1 次
      if (state.occ && pw < 1.5 && ph < 1.5) {
        const mx = ((rx0 + rx1) * 0.5) | 0;
        const my = ((ry0 + ry1) * 0.5) | 0;
        if (mx >= 0 && mx < W && my >= 0 && my < H) {
          const bitIdx = my * W + mx;
          const byteIdx = bitIdx >> 3;
          const mask = 1 << (bitIdx & 7);
          if (state.occ[byteIdx] & mask) return;
          state.occ[byteIdx] |= mask;
        }
      }
      let qx0 = rx0;
      let qx1 = rx1;
      let qy0 = ry0;
      let qy1 = ry1;
      if (pw < 1) {
        const mid = (rx0 + rx1) * 0.5;
        qx0 = mid - 0.5;
        qx1 = mid + 0.5;
      }
      if (ph < 1) {
        const mid = (ry0 + ry1) * 0.5;
        qy0 = mid - 0.5;
        qy1 = mid + 0.5;
      }
      // 与世界坐标 CCW 多边形（经 Y 轴翻转映射到屏幕 CCW）保持一致绕向，避免同层小图元与大图元重叠产生反绕向挖空
      ctx.moveTo(qx0, qy1);
      ctx.lineTo(qx1, qy1);
      ctx.lineTo(qx1, qy0);
      ctx.lineTo(qx0, qy0);
      ctx.closePath();
      state.batchPolys++;
      state.batchVerts += 4;
      state.totalDrew++;
      result.verts += 4;
      if (state.batchPolys >= batchPolys || state.batchVerts >= batchVerts) {
        flushBatch(state.L, state);
      }
      return;
    }

    const start = state.oArr[i] * 2;
    const cnt = state.nArr[i];
    const x0 = coords[start] * sxk + sxb;
    const y0 = coords[start + 1] * syk + syb;
    ctx.moveTo(x0, y0);
    let emitted = 1;
    if (minStep > 0 && cnt > 4) {
      // 按屏幕像素距离过滤亚像素微步，但强制保留所有桥接跳变端点（入边或出边 >= jumpThresh），
      // 防止多孔多边形（如光子晶体一排小圆孔）的桥接出口被跳过而拉出斜向割线或蝴蝶结
      const jumpThresh = minStep * 1.8;
      let lx = x0;
      let ly = y0;
      let prevX = x0;
      let prevY = y0;
      for (let k = 1; k < cnt; k++) {
        const idx = start + k * 2;
        const sx = coords[idx] * sxk + sxb;
        const sy = coords[idx + 1] * syk + syb;
        const stepFromLast = Math.abs(sx - lx) + Math.abs(sy - ly);
        if (stepFromLast < minStep) {
          const inDist = Math.abs(sx - prevX) + Math.abs(sy - prevY);
          const nextK = k + 1 < cnt ? k + 1 : 0;
          const nIdx = start + nextK * 2;
          const nx = coords[nIdx] * sxk + sxb;
          const ny = coords[nIdx + 1] * syk + syb;
          const outDist = Math.abs(nx - sx) + Math.abs(ny - sy);
          if (inDist < jumpThresh && outDist < jumpThresh) {
            prevX = sx;
            prevY = sy;
            continue;
          }
        }
        ctx.lineTo(sx, sy);
        lx = sx;
        ly = sy;
        prevX = sx;
        prevY = sy;
        emitted++;
      }
      if (emitted < 3) {
        const mid = start + (cnt >> 1) * 2;
        const end = start + (cnt - 1) * 2;
        ctx.lineTo(coords[mid] * sxk + sxb, coords[mid + 1] * syk + syb);
        ctx.lineTo(coords[end] * sxk + sxb, coords[end + 1] * syk + syb);
        emitted += 2;
      }
    } else {
      for (let k = 1; k < cnt; k++) {
        const idx = start + k * 2;
        ctx.lineTo(coords[idx] * sxk + sxb, coords[idx + 1] * syk + syb);
      }
      emitted = cnt;
    }
    ctx.closePath();
    state.batchPolys++;
    state.batchVerts += emitted;
    state.totalDrew++;
    result.verts += emitted;
    if (state.batchPolys >= batchPolys || state.batchVerts >= batchVerts) {
      flushBatch(state.L, state);
    }
  };

  const step = (budgetMs) => {
    if (done) return true;
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;

    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (!started) {
      started = true;
      ctx.fillStyle = o.bg || '#0b0e14';
      ctx.fillRect(0, 0, W, H);
    }

    let checkOps = 0;

    while (li < layers.length) {
      if (ctx._aborted) {
        result.aborted = true;
        done = true;
        return true;
      }
      if (!layerState) {
        layerState = initLayer(layers[li]);
        if (!layerState) {
          li++;
          continue;
        }
      }

      const st = layerState;
      let layerDone = false;

      if (st.mode === 'linear') {
        while (st.linearIdx < st.total) {
          drawOne(st, st.linearIdx);
          st.linearIdx += stride;
          if (ctx._aborted) {
            result.aborted = true;
            done = true;
            return true;
          }
          if (deadline && (++checkOps & 255) === 0 && Date.now() >= deadline) {
            flushBatch(st.L, st);
            return false;
          }
        }
        layerDone = true;
      } else {
        const gm = st.gridMeta;
        const grid = gm.grid;
        if (gm.phase === 'large') {
          const large = grid.large;
          while (gm.largeIdx < large.length) {
            drawOne(st, large[gm.largeIdx++]);
            if (ctx._aborted) {
              result.aborted = true;
              done = true;
              return true;
            }
            if (deadline && (++checkOps & 255) === 0 && Date.now() >= deadline) {
              flushBatch(st.L, st);
              return false;
            }
          }
          gm.phase = 'cells';
        }
        const offsets = grid.offsets;
        const indices = grid.indices;
        const seen = grid.seen;
        const G = grid.size;
        while (gm.gy <= gm.cy1) {
          while (gm.gx <= gm.cx1) {
            if (gm.cellPos < 0) {
              const c = gm.gy * G + gm.gx;
              gm.cellPos = offsets[c];
              gm.cellEnd = offsets[c + 1];
            }
            while (gm.cellPos < gm.cellEnd) {
              const idx = indices[gm.cellPos++];
              if (seen[idx] === gm.stamp) continue;
              seen[idx] = gm.stamp;
              drawOne(st, idx);
              if (ctx._aborted) {
                result.aborted = true;
                done = true;
                return true;
              }
              if (deadline && (++checkOps & 255) === 0 && Date.now() >= deadline) {
                flushBatch(st.L, st);
                return false;
              }
            }
            gm.gx++;
            gm.cellPos = -1;
          }
          gm.gy++;
          gm.gx = gm.cx0;
        }
        layerDone = true;
      }

      if (layerDone) {
        flushBatch(st.L, st);
        if (st.totalDrew > 0) {
          result.polys += st.totalDrew;
          result.layers++;
        }
        layerState = null;
        li++;
        if (deadline && Date.now() >= deadline) {
          return false;
        }
      }
    }

    done = true;
    return true;
  };

  return {
    step,
    result,
    get progress() {
      if (done || !layers.length) return 1;
      return Math.min(0.99, li / layers.length);
    },
  };
}

function drawScene(ctx, scene, view, opts) {
  const job = createSceneRenderer(ctx, scene, view, opts);
  job.step(0);
  return job.result;
}

/**
 * 尺子吸附：基于图层空间网格快速查找屏幕点附近最近的图形顶点、边缘投影点或垂直垂足
 * opts = { ref, ortho }：
 * - ortho=true 且提供起点 ref 时，若手指命中某条边，直接从 ref 向该边作精确垂足（支持水平、竖直及任意角度斜边）；
 *   若未命中可作垂足的边，则锁定到过 ref 的水平/竖直/起点边法线方向（正交测距）。
 * 返回 { wx, wy, snapped: 'perp' | 'ortho' | 'vertex' | 'edge' | null, edgeUx?, edgeUy? }
 */
function snapPoint(scene, view, px, py, radiusPx, opts) {
  const o = opts || {};
  const ref = o.ref || null;
  const ortho = !!(o.ortho && ref);
  const s = view.scale || 1;
  const wx = (px - view.w / 2) / s + view.cx;
  const wy = -(py - view.h / 2) / s + view.cy;
  if (!scene || !scene.layers || !scene.layers.length) {
    return { wx, wy, snapped: null };
  }

  const rPx = radiusPx > 0 ? radiusPx : 18;
  const rW = rPx / s;
  const qx0 = wx - rW;
  const qx1 = wx + rW;
  const qy0 = wy - rW;
  const qy1 = wy + rW;

  let bestVertD2 = rW * rW;
  let bestVertX = wx;
  let bestVertY = wy;
  let bestVertLayer = '';
  let foundVert = false;

  const edgeRW = rW * 0.9;
  let bestEdgeD2 = edgeRW * edgeRW;
  let bestEdgeX = wx;
  let bestEdgeY = wy;
  let bestEdgeUx = 0;
  let bestEdgeUy = 0;
  let bestEdgeLayer = '';
  let foundEdge = false;

  // 垂直吸附：找离手指最近且 ref 垂足落在该线段上的边，同时排除 ref 自己所在的同一条边
  const minRefDist2 = (0.5 / s) * (0.5 / s);
  let bestPerpFingerD2 = rW * rW;
  let bestPerpX = wx;
  let bestPerpY = wy;
  let bestPerpUx = 0;
  let bestPerpUy = 0;
  let bestPerpLayer = '';
  let foundPerp = false;

  const coords = scene.coords;
  const layers = scene.layers;

  for (let li = 0; li < layers.length; li++) {
    const L = layers[li];
    if (!L.visible) continue;
    const layerLabel = L.label || 'L' + L.layer + '/' + L.datatype;
    const oArr = L.o;
    const nArr = L.n;
    const bb = L.bb;
    const total = nArr.length;
    if (!total) continue;

    const grid = ensureLayerGrid(L);
    if (grid && (grid.x0 > qx1 || grid.x1 < qx0 || grid.y0 > qy1 || grid.y1 < qy0)) {
      continue;
    }

    const testPoly = (i) => {
      const b4 = i * 4;
      if (bb[b4] > qx1 || bb[b4 + 2] < qx0 || bb[b4 + 1] > qy1 || bb[b4 + 3] < qy0) return;

      const start = oArr[i] * 2;
      const cnt = nArr[i];
      if (cnt < 2) return;

      // 消去 GDSII 带孔多边形的往返重合接缝段（含不等长共线重叠，如外边合并桥接边），仅对物理真实边界子段与顶点执行吸附
      const subtractOpposingIntervals = (kEdge, ax, ay, bx, by) => {
        const ex = bx - ax;
        const ey = by - ay;
        const len = Math.hypot(ex, ey);
        if (len <= 1e-6) return null;
        if (cnt < 6) return [[0, len]];
        const ux = ex / len;
        const uy = ey / len;
        const cuts = [];
        for (let m = 0; m < cnt; m++) {
          if (m === kEdge) continue;
          const mPrev = m === 0 ? cnt - 1 : m - 1;
          const cx = coords[start + mPrev * 2];
          const cy = coords[start + mPrev * 2 + 1];
          const dx = coords[start + m * 2];
          const dy = coords[start + m * 2 + 1];
          const fx = dx - cx;
          const fy = dy - cy;
          const flen = Math.hypot(fx, fy);
          if (flen <= 1e-6) continue;
          if ((ux * fx + uy * fy) / flen > -0.9999) continue;
          const perp = Math.abs((cx - ax) * uy - (cy - ay) * ux);
          if (perp > 1e-4) continue;
          const t0 = (cx - ax) * ux + (cy - ay) * uy;
          const t1 = (dx - ax) * ux + (dy - ay) * uy;
          const lo = Math.max(0, Math.min(t0, t1));
          const hi = Math.min(len, Math.max(t0, t1));
          if (hi - lo > 1e-5) cuts.push([lo, hi]);
        }
        if (!cuts.length) return [[0, len]];
        cuts.sort((a, b) => a[0] - b[0]);
        const rem = [];
        let cur = 0;
        for (let c = 0; c < cuts.length; c++) {
          if (cuts[c][0] > cur + 1e-5) rem.push([cur, cuts[c][0]]);
          if (cuts[c][1] > cur) cur = cuts[c][1];
        }
        if (len > cur + 1e-5) rem.push([cur, len]);
        return rem;
      };

      const checkVertex = (vx, vy) => {
        const vdx = vx - wx;
        const vdy = vy - wy;
        const vd2 = vdx * vdx + vdy * vdy;
        if (vd2 < bestVertD2) {
          bestVertD2 = vd2;
          bestVertX = vx;
          bestVertY = vy;
          bestVertLayer = layerLabel;
          foundVert = true;
        }
      };

      let ax = coords[start + (cnt - 1) * 2];
      let ay = coords[start + (cnt - 1) * 2 + 1];
      for (let k = 0; k < cnt; k++) {
        const bx = coords[start + k * 2];
        const by = coords[start + k * 2 + 1];

        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        if (maxX >= qx0 && minX <= qx1 && maxY >= qy0 && minY <= qy1) {
          const exFull = bx - ax;
          const eyFull = by - ay;
          const fullLen = Math.hypot(exFull, eyFull);
          if (fullLen > 1e-6) {
            const subSegs = subtractOpposingIntervals(k, ax, ay, bx, by);
            if (subSegs && subSegs.length) {
              const uxFull = exFull / fullLen;
              const uyFull = eyFull / fullLen;
              for (let si = 0; si < subSegs.length; si++) {
                const sax = ax + uxFull * subSegs[si][0];
                const say = ay + uyFull * subSegs[si][0];
                const sbx = ax + uxFull * subSegs[si][1];
                const sby = ay + uyFull * subSegs[si][1];

                // 1) 物理真实边界端点吸附
                checkVertex(sax, say);
                checkVertex(sbx, sby);

                // 2) 边缘投影吸附 & 垂直吸附
                const sMinX = sax < sbx ? sax : sbx;
                const sMaxX = sax > sbx ? sax : sbx;
                const sMinY = say < sby ? say : sby;
                const sMaxY = say > sby ? say : sby;
                if (sMaxX >= qx0 && sMinX <= qx1 && sMaxY >= qy0 && sMinY <= qy1) {
                  const ex = sbx - sax;
                  const ey = sby - say;
                  const len2 = ex * ex + ey * ey;
                  if (len2 > 1e-12) {
                    const tFinger = ((wx - sax) * ex + (wy - say) * ey) / len2;
                    const tfClamped = tFinger < 0 ? 0 : tFinger > 1 ? 1 : tFinger;
                    const projX = sax + tfClamped * ex;
                    const projY = say + tfClamped * ey;
                    const edx = projX - wx;
                    const edy = projY - wy;
                    const ed2 = edx * edx + edy * edy;

                    if (tFinger > 0 && tFinger < 1 && ed2 < bestEdgeD2) {
                      const invLen = 1 / Math.sqrt(len2);
                      bestEdgeD2 = ed2;
                      bestEdgeX = projX;
                      bestEdgeY = projY;
                      bestEdgeUx = ex * invLen;
                      bestEdgeUy = ey * invLen;
                      bestEdgeLayer = layerLabel;
                      foundEdge = true;
                    }

                    if (ortho && ed2 < bestPerpFingerD2) {
                      const tPerp = ((ref.wx - sax) * ex + (ref.wy - say) * ey) / len2;
                      if (tPerp >= -1e-6 && tPerp <= 1 + 1e-6) {
                        const tp = tPerp < 0 ? 0 : tPerp > 1 ? 1 : tPerp;
                        const fx = sax + tp * ex;
                        const fy = say + tp * ey;
                        const rdx = fx - ref.wx;
                        const rdy = fy - ref.wy;
                        if (rdx * rdx + rdy * rdy >= minRefDist2) {
                          const invLen = 1 / Math.sqrt(len2);
                          bestPerpFingerD2 = ed2;
                          bestPerpX = fx;
                          bestPerpY = fy;
                          bestPerpUx = ex * invLen;
                          bestPerpUy = ey * invLen;
                          bestPerpLayer = layerLabel;
                          foundPerp = true;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        ax = bx;
        ay = by;
      }
    };

    if (grid) {
      const G = grid.size;
      let cx0 = Math.floor((qx0 - grid.x0) * grid.invW);
      let cy0 = Math.floor((qy0 - grid.y0) * grid.invH);
      let cx1 = Math.floor((qx1 - grid.x0) * grid.invW);
      let cy1 = Math.floor((qy1 - grid.y0) * grid.invH);
      if (cx0 < 0) cx0 = 0;
      else if (cx0 >= G) cx0 = G - 1;
      if (cx1 < 0) cx1 = 0;
      else if (cx1 >= G) cx1 = G - 1;
      if (cy0 < 0) cy0 = 0;
      else if (cy0 >= G) cy0 = G - 1;
      if (cy1 < 0) cy1 = 0;
      else if (cy1 >= G) cy1 = G - 1;

      const large = grid.large;
      for (let k = 0; k < large.length; k++) testPoly(large[k]);

      let stamp = ++grid.stamp;
      const seen = grid.seen;
      if (stamp >= 0xfffffff0) {
        seen.fill(0);
        stamp = 1;
        grid.stamp = 1;
      }
      const offsets = grid.offsets;
      const indices = grid.indices;
      for (let gy = cy0; gy <= cy1; gy++) {
        const row = gy * G;
        for (let gx = cx0; gx <= cx1; gx++) {
          const c = row + gx;
          const end = offsets[c + 1];
          for (let p = offsets[c]; p < end; p++) {
            const idx = indices[p];
            if (seen[idx] === stamp) continue;
            seen[idx] = stamp;
            testPoly(idx);
          }
        }
      }
    } else {
      for (let i = 0; i < total; i++) testPoly(i);
    }
  }

  if (ortho) {
    if (foundPerp) {
      return {
        wx: bestPerpX,
        wy: bestPerpY,
        snapped: 'perp',
        layerLabel: bestPerpLayer,
        edgeUx: bestPerpUx,
        edgeUy: bestPerpUy,
      };
    }
    // 未命中可作垂足的边：将目标点投影到过 ref 的最佳正交/法线轴上（保证测得精确垂直分量）
    const tx = foundVert ? bestVertX : foundEdge ? bestEdgeX : wx;
    const ty = foundVert ? bestVertY : foundEdge ? bestEdgeY : wy;
    const vx = tx - ref.wx;
    const vy = ty - ref.wy;
    const vLen = Math.sqrt(vx * vx + vy * vy);
    if (vLen < 1e-9) {
      return { wx: ref.wx, wy: ref.wy, snapped: 'ortho', layerLabel: '' };
    }
    // 候选轴：水平、竖直，以及起点边法线（支持斜波导空白处拖拉）
    const axes = [
      [1, 0],
      [0, 1],
    ];
    if (typeof ref.edgeUx === 'number' && typeof ref.edgeUy === 'number') {
      const m = Math.hypot(ref.edgeUx, ref.edgeUy);
      if (m > 0.5) axes.push([-ref.edgeUy, ref.edgeUx]);
    }
    let bestAx = axes[0];
    let bestAbsCos = -1;
    let bestProj = 0;
    for (let i = 0; i < axes.length; i++) {
      const proj = vx * axes[i][0] + vy * axes[i][1];
      const absCos = Math.abs(proj) / vLen;
      if (absCos > bestAbsCos) {
        bestAbsCos = absCos;
        bestAx = axes[i];
        bestProj = proj;
      }
    }
    return {
      wx: ref.wx + bestProj * bestAx[0],
      wy: ref.wy + bestProj * bestAx[1],
      snapped: 'ortho',
      layerLabel: foundVert ? bestVertLayer : foundEdge ? bestEdgeLayer : '',
    };
  }

  if (foundVert) {
    return { wx: bestVertX, wy: bestVertY, snapped: 'vertex', layerLabel: bestVertLayer };
  }
  if (foundEdge) {
    return {
      wx: bestEdgeX,
      wy: bestEdgeY,
      snapped: 'edge',
      layerLabel: bestEdgeLayer,
      edgeUx: bestEdgeUx,
      edgeUy: bestEdgeUy,
    };
  }
  return { wx, wy, snapped: null, layerLabel: '' };
}

module.exports = { drawScene, createSceneRenderer, ensureLayerGrid, snapPoint };
