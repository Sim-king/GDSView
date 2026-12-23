/**
 * 双版本 GDS 像素级逐层 XOR & 叠加对比渲染器（Canvas 2D）
 *
 * 核心特性：
 * - 零抗锯齿紫/棕边伪影（Zero-Halo）：利用 `difference` (|A-B|) 再与 A/B 各自 `multiply` 精确分离删除 (A\B, 红) 与新增 (B\A, 绿)，未改动图元连边缘抗锯齿像素都完全归零；
 * - 逐层独立执行 XOR，避免高层的未改动大块图形遮盖底层改动；
 * - 所有差异像素最后统一叠画在未改动底图之上，任何细微修改一目了然；
 * - 支持 5 种查看模式：xor（红删/绿增/灰未变）、diffOnly（仅显示差异）、overlay（红绿半透明叠加）、onlyA（仅旧版 A）、onlyB（仅新版 B）；
 * - 兼容浅色与深色画布底色；若设备不支持 OffscreenCanvas，自动降级为半透明叠加模式绝不白屏。
 */

function createOffscreenBuffer(pw, ph) {
  if (typeof wx === 'undefined' || typeof wx.createOffscreenCanvas !== 'function') return null;
  try {
    const cv = wx.createOffscreenCanvas({ type: '2d', width: pw, height: ph });
    const ctx = cv && typeof cv.getContext === 'function' ? cv.getContext('2d') : null;
    if (!ctx) return null;
    return { canvas: cv, ctx, pw, ph };
  } catch (e) {
    return null;
  }
}

function createXorBuffers(pw, ph) {
  const bufA = createOffscreenBuffer(pw, ph);
  const bufB = createOffscreenBuffer(pw, ph);
  const bufDiff = createOffscreenBuffer(pw, ph);
  const scratch = createOffscreenBuffer(pw, ph);
  const diffOverlay = createOffscreenBuffer(pw, ph);
  if (!bufA || !bufB || !bufDiff || !scratch || !diffOverlay) return null;
  return { pw, ph, bufA, bufB, bufDiff, scratch, diffOverlay };
}

function drawSingleLayer(ctx, scene, layerIdx, offX, offY, view, fillColor, strokeColor, fast) {
  if (!scene || layerIdx < 0 || !scene.layers || !scene.layers[layerIdx]) return 0;
  const L = scene.layers[layerIdx];
  const nArr = L.n;
  const oArr = L.o;
  const bb = L.bb;
  const coords = scene.coords;
  const total = nArr ? nArr.length : 0;
  if (!total || !coords) return 0;

  const dbUm = scene.dbUnitUm || 0.001;
  const w = view.w;
  const h = view.h;
  const s = view.scale; // px per um
  const halfW = w * 0.5;
  const halfH = h * 0.5;

  // 视口裁剪（转回该场景原生 db 单位）
  const vx0 = (view.cx - halfW / s - offX) / dbUm;
  const vx1 = (view.cx + halfW / s - offX) / dbUm;
  const vy0 = (view.cy - halfH / s - offY) / dbUm;
  const vy1 = (view.cy + halfH / s - offY) / dbUm;

  const sxk = dbUm * s;
  const sxb = (offX - view.cx) * s + halfW;
  const syk = -dbUm * s;
  const syb = -(offY - view.cy) * s + halfH;

  const minStep = fast ? 2.5 : 0.7;
  const maxBatchPolys = 256;
  const maxBatchVerts = 4096;

  // 亚像素占位去重位图（避免全图视野重复绘制数万微图元）
  const W = Math.max(1, Math.ceil(w));
  const H = Math.max(1, Math.ceil(h));
  const occ = total > 800 ? new Uint8Array((W * H + 7) >> 3) : null;

  let batchPolys = 0;
  let batchVerts = 0;
  let drew = 0;

  const flush = () => {
    if (!batchPolys) return;
    if (fillColor) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }
    ctx.beginPath();
    batchPolys = 0;
    batchVerts = 0;
  };

  ctx.beginPath();
  for (let i = 0; i < total; i++) {
    const b4 = i * 4;
    const bx0 = bb[b4];
    const by0 = bb[b4 + 1];
    const bx1 = bb[b4 + 2];
    const by1 = bb[b4 + 3];
    if (bx1 < vx0 || bx0 > vx1 || by1 < vy0 || by0 > vy1) continue;

    const rx0 = bx0 * sxk + sxb;
    const rx1 = bx1 * sxk + sxb;
    const ry1 = by0 * syk + syb;
    const ry0 = by1 * syk + syb;
    const pw = rx1 - rx0;
    const ph = ry1 - ry0;

    if (pw < 2.2 && ph < 2.2) {
      if (occ && pw < 1.4 && ph < 1.4) {
        const mx = ((rx0 + rx1) * 0.5) | 0;
        const my = ((ry0 + ry1) * 0.5) | 0;
        if (mx >= 0 && mx < W && my >= 0 && my < H) {
          const bitIdx = my * W + mx;
          const byteIdx = bitIdx >> 3;
          const mask = 1 << (bitIdx & 7);
          if (occ[byteIdx] & mask) continue;
          occ[byteIdx] |= mask;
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
      ctx.moveTo(qx0, qy1);
      ctx.lineTo(qx1, qy1);
      ctx.lineTo(qx1, qy0);
      ctx.lineTo(qx0, qy0);
      ctx.closePath();
      batchPolys++;
      batchVerts += 4;
      drew++;
      if (batchPolys >= maxBatchPolys || batchVerts >= maxBatchVerts) flush();
      continue;
    }

    const start = oArr[i] * 2;
    const cnt = nArr[i];
    if (cnt < 3) continue;
    const x0 = coords[start] * sxk + sxb;
    const y0 = coords[start + 1] * syk + syb;
    ctx.moveTo(x0, y0);
    let emitted = 1;
    if (minStep > 0 && cnt > 4) {
      const jumpThresh = minStep * 1.8;
      let lx = x0;
      let ly = y0;
      let prevX = x0;
      let prevY = y0;
      for (let k = 1; k < cnt; k++) {
        const idx = start + k * 2;
        const sx = coords[idx] * sxk + sxb;
        const sy = coords[idx + 1] * syk + syb;
        if (Math.abs(sx - lx) + Math.abs(sy - ly) < minStep) {
          const inDist = Math.abs(sx - prevX) + Math.abs(sy - prevY);
          const nextK = k + 1 < cnt ? k + 1 : 0;
          const nIdx = start + nextK * 2;
          const outDist = Math.abs(coords[nIdx] * sxk + sxb - sx) + Math.abs(coords[nIdx + 1] * syk + syb - sy);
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
    batchPolys++;
    batchVerts += emitted;
    drew++;
    if (batchPolys >= maxBatchPolys || batchVerts >= maxBatchVerts) flush();
  }
  flush();
  return drew;
}

function resetBuf(buf, dpr, fillBg) {
  const c = buf.ctx;
  c.globalCompositeOperation = 'source-over';
  c.globalAlpha = 1;
  if (typeof c.setTransform === 'function') c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = fillBg;
  c.fillRect(0, 0, buf.pw, buf.ph);
  if (typeof c.setTransform === 'function') c.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/**
 * 渲染一帧双版本对比画面
 * @param {object} ctx 主 Canvas 2D 上下文
 * @param {object} diffCtx buildDiffContext() 返回的统一对齐上下文
 * @param {object} view { w, h, dpr, scale, cx, cy }
 * @param {object} opts { mode, darkBg, fast, xorBuffers }
 * @returns {{ drawnA: number, drawnB: number, usedMode: string }}
 */
function renderDiffFrame(ctx, diffCtx, view, opts) {
  const o = opts || {};
  const mode = o.mode || 'xor';
  const darkBg = !!o.darkBg;
  const fast = !!o.fast;
  const dpr = view.dpr || 1;
  const w = view.w;
  const h = view.h;
  const bg = darkBg ? '#0f131a' : '#ffffff';

  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const { sceneA, sceneB, offAX, offAY, offBX, offBY, unifiedLayers } = diffCtx;
  let drawnA = 0;
  let drawnB = 0;

  // 1) 仅旧版 A 或 仅新版 B（便于快速 A/B 切换闪视核对）
  if (mode === 'onlyA' || mode === 'onlyB') {
    const isA = mode === 'onlyA';
    const sc = isA ? sceneA : sceneB;
    const ox = isA ? offAX : offBX;
    const oy = isA ? offAY : offBY;
    for (let i = 0; i < unifiedLayers.length; i++) {
      const U = unifiedLayers[i];
      if (!U.visible) continue;
      const li = isA ? U.indexA : U.indexB;
      if (li < 0) continue;
      const L = sc.layers[li];
      const baseColor = (L && L.color) || U.color || (isA ? '#ef4444' : '#16a34a');
      ctx.globalAlpha = 0.72;
      const d = drawSingleLayer(ctx, sc, li, ox, oy, view, baseColor, baseColor, fast);
      if (isA) drawnA += d;
      else drawnB += d;
    }
    ctx.globalAlpha = 1;
    return { drawnA, drawnB, usedMode: mode };
  }

  // 2) 像素级逐层 XOR（红 = 删除 A\B，绿 = 新增 B\A，灰 = 未变 A∩B）
  const bufs = o.xorBuffers;
  if ((mode === 'xor' || mode === 'diffOnly') && bufs) {
    const showUnchanged = mode === 'xor';
    const { bufA, bufB, bufDiff, scratch, diffOverlay } = bufs;
    const pw = bufs.pw;
    const ph = bufs.ph;
    const bufDpr = pw / Math.max(1, w);

    // 初始化差异累加层：深底用黑（screen 叠加），浅底用白（multiply 叠加）
    resetBuf(diffOverlay, bufDpr, darkBg ? '#000000' : '#ffffff');

    const dCtx = diffOverlay.ctx;
    const sCtx = scratch.ctx;
    const dfCtx = bufDiff.ctx;

    for (let i = 0; i < unifiedLayers.length; i++) {
      const U = unifiedLayers[i];
      if (!U.visible) continue;
      const hasA = U.indexA >= 0;
      const hasB = U.indexB >= 0;

      // 单侧独占层直接绘入差异累加层（省去双缓冲光栅化）
      if (hasA && !hasB) {
        dCtx.globalCompositeOperation = darkBg ? 'screen' : 'multiply';
        if (typeof dCtx.setTransform === 'function') dCtx.setTransform(bufDpr, 0, 0, bufDpr, 0, 0);
        drawnA += drawSingleLayer(dCtx, sceneA, U.indexA, offAX, offAY, view, darkBg ? '#ff453a' : '#ef4444', null, fast);
        continue;
      }
      if (!hasA && hasB) {
        dCtx.globalCompositeOperation = darkBg ? 'screen' : 'multiply';
        if (typeof dCtx.setTransform === 'function') dCtx.setTransform(bufDpr, 0, 0, bufDpr, 0, 0);
        drawnB += drawSingleLayer(dCtx, sceneB, U.indexB, offBX, offBY, view, darkBg ? '#22c55e' : '#16a34a', null, fast);
        continue;
      }
      if (!hasA && !hasB) continue;

      // 双侧共有层：先在黑底上分别光栅化白色二值掩膜 A、B
      resetBuf(bufA, bufDpr, '#000000');
      const dA = drawSingleLayer(bufA.ctx, sceneA, U.indexA, offAX, offAY, view, '#ffffff', null, fast);
      resetBuf(bufB, bufDpr, '#000000');
      const dB = drawSingleLayer(bufB.ctx, sceneB, U.indexB, offBX, offBY, view, '#ffffff', null, fast);
      drawnA += dA;
      drawnB += dB;
      if (!dA && !dB) continue;

      // bufDiff = |A - B|（所有未改动像素含抗锯齿边界像素均精确归零）
      dfCtx.globalCompositeOperation = 'source-over';
      if (typeof dfCtx.setTransform === 'function') dfCtx.setTransform(1, 0, 0, 1, 0, 0);
      dfCtx.drawImage(bufA.canvas, 0, 0);
      dfCtx.globalCompositeOperation = 'difference';
      dfCtx.drawImage(bufB.canvas, 0, 0);

      // (a) 未改动区域 A ∩ B（浅灰底图）
      if (showUnchanged && dA > 0 && dB > 0) {
        sCtx.globalCompositeOperation = 'source-over';
        if (typeof sCtx.setTransform === 'function') sCtx.setTransform(1, 0, 0, 1, 0, 0);
        sCtx.drawImage(bufA.canvas, 0, 0);
        sCtx.globalCompositeOperation = 'multiply';
        sCtx.drawImage(bufB.canvas, 0, 0);
        if (darkBg) {
          sCtx.fillStyle = '#475569';
          sCtx.fillRect(0, 0, pw, ph);
          ctx.globalCompositeOperation = 'screen';
        } else {
          // #ffffff - #342a1e = #cbd5e1（清爽浅灰底图，白底 multiply 零影响）
          sCtx.fillStyle = '#342a1e';
          sCtx.fillRect(0, 0, pw, ph);
          sCtx.globalCompositeOperation = 'difference';
          sCtx.fillStyle = '#ffffff';
          sCtx.fillRect(0, 0, pw, ph);
          ctx.globalCompositeOperation = 'multiply';
        }
        ctx.drawImage(scratch.canvas, 0, 0, w, h);
      }

      // (b) 仅旧版删除区域 A \ B（鲜红高亮）
      if (dA > 0) {
        sCtx.globalCompositeOperation = 'source-over';
        if (typeof sCtx.setTransform === 'function') sCtx.setTransform(1, 0, 0, 1, 0, 0);
        sCtx.drawImage(bufDiff.canvas, 0, 0);
        sCtx.globalCompositeOperation = 'multiply';
        sCtx.drawImage(bufA.canvas, 0, 0);
        if (darkBg) {
          sCtx.fillStyle = '#ff453a';
          sCtx.fillRect(0, 0, pw, ph);
          dCtx.globalCompositeOperation = 'screen';
        } else {
          // #ffffff - #10bbbb = #ef4444（纯正鲜红）
          sCtx.fillStyle = '#10bbbb';
          sCtx.fillRect(0, 0, pw, ph);
          sCtx.globalCompositeOperation = 'difference';
          sCtx.fillStyle = '#ffffff';
          sCtx.fillRect(0, 0, pw, ph);
          dCtx.globalCompositeOperation = 'multiply';
        }
        if (typeof dCtx.setTransform === 'function') dCtx.setTransform(1, 0, 0, 1, 0, 0);
        dCtx.drawImage(scratch.canvas, 0, 0);
      }

      // (c) 仅新版新增区域 B \ A（鲜绿高亮）
      if (dB > 0) {
        sCtx.globalCompositeOperation = 'source-over';
        if (typeof sCtx.setTransform === 'function') sCtx.setTransform(1, 0, 0, 1, 0, 0);
        sCtx.drawImage(bufDiff.canvas, 0, 0);
        sCtx.globalCompositeOperation = 'multiply';
        sCtx.drawImage(bufB.canvas, 0, 0);
        if (darkBg) {
          sCtx.fillStyle = '#22c55e';
          sCtx.fillRect(0, 0, pw, ph);
          dCtx.globalCompositeOperation = 'screen';
        } else {
          // #ffffff - #e95cb5 = #16a34a（纯正鲜绿）
          sCtx.fillStyle = '#e95cb5';
          sCtx.fillRect(0, 0, pw, ph);
          sCtx.globalCompositeOperation = 'difference';
          sCtx.fillStyle = '#ffffff';
          sCtx.fillRect(0, 0, pw, ph);
          dCtx.globalCompositeOperation = 'multiply';
        }
        if (typeof dCtx.setTransform === 'function') dCtx.setTransform(1, 0, 0, 1, 0, 0);
        dCtx.drawImage(scratch.canvas, 0, 0);
      }
    }

    // 统一将所有差异红绿高亮叠绘到最顶层，绝不被未改动图层遮盖
    ctx.globalCompositeOperation = darkBg ? 'screen' : 'multiply';
    ctx.drawImage(diffOverlay.canvas, 0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    return { drawnA, drawnB, usedMode: mode };
  }

  // 3) 叠加对比模式（或不支持 OffscreenCanvas 时的可靠降级）：旧版红半透明 + 新版绿半透明
  const delFill = darkBg ? 'rgba(255, 69, 58, 0.48)' : 'rgba(239, 68, 68, 0.44)';
  const delStroke = darkBg ? 'rgba(255, 105, 97, 0.85)' : 'rgba(220, 38, 38, 0.8)';
  const addFill = darkBg ? 'rgba(34, 197, 94, 0.48)' : 'rgba(22, 163, 74, 0.44)';
  const addStroke = darkBg ? 'rgba(74, 222, 128, 0.85)' : 'rgba(21, 128, 61, 0.8)';
  for (let i = 0; i < unifiedLayers.length; i++) {
    const U = unifiedLayers[i];
    if (!U.visible) continue;
    if (U.indexA >= 0) {
      drawnA += drawSingleLayer(ctx, sceneA, U.indexA, offAX, offAY, view, delFill, delStroke, fast);
    }
    if (U.indexB >= 0) {
      drawnB += drawSingleLayer(ctx, sceneB, U.indexB, offBX, offBY, view, addFill, addStroke, fast);
    }
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  return { drawnA, drawnB, usedMode: 'overlay' };
}

module.exports = {
  createXorBuffers,
  renderDiffFrame,
};
