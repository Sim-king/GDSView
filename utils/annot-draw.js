/**
 * 版图标注绘制、擦除命中与工程截图水印合成工具
 *
 * 兼容：
 * - Canvas 2D（真机主路径 & 导出高清 PNG 合成）
 * - 旧版小程序 Canvas（setStrokeStyle / setFillStyle / setLineWidth / setFontSize）
 * - SVG 降级渲染（strokeToSvgShapes）
 */

function setStroke(ctx, color, lw) {
  if (typeof ctx.setStrokeStyle === 'function') {
    ctx.setStrokeStyle(color);
    ctx.setLineWidth(lw);
  } else {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
  }
}

function setFill(ctx, color) {
  if (typeof ctx.setFillStyle === 'function') {
    ctx.setFillStyle(color);
  } else {
    ctx.fillStyle = color;
  }
}

function setFont(ctx, px, bold) {
  const size = Math.max(9, Math.round(px || 12));
  if (typeof ctx.setFontSize === 'function' && !('font' in ctx)) {
    ctx.setFontSize(size);
  } else {
    ctx.font = (bold ? '600 ' : '') + size + 'px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  }
}

function hexToRgba(hex, alpha) {
  const s = String(hex || '').trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (!m) return 'rgba(239, 68, 68, ' + alpha + ')';
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  if (rr > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  if (rr > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  if (rr > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  if (rr > 0) ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function measureTextWidth(ctx, text, fontPx) {
  const s = String(text || '');
  if (!s) return 0;
  if (typeof ctx.measureText === 'function') {
    try {
      const m = ctx.measureText(s);
      if (m && isFinite(m.width) && m.width > 0) return m.width;
    } catch (e) {
      // 降级按字符估算
    }
  }
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    w += s.charCodeAt(i) > 255 ? fontPx : fontPx * 0.6;
  }
  return w;
}

function fitText(ctx, text, maxW, fontPx) {
  const s = String(text || '');
  if (!s || maxW <= 12) return '';
  if (measureTextWidth(ctx, s, fontPx) <= maxW) return s;
  let lo = 1;
  let hi = s.length;
  let best = '…';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = s.slice(0, mid) + '…';
    if (measureTextWidth(ctx, cand, fontPx) <= maxW) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function distPointToSeg2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-6) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + t * dx;
  const qy = ay + t * dy;
  const ex = px - qx;
  const ey = py - qy;
  return ex * ex + ey * ey;
}

// 计算箭头几何（返回箭头尖端、两翼点与箭杆终点）
function computeArrowGeom(x0, y0, x1, y1, lw) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;
  const ux = dx / len;
  const uy = dy / len;
  const headLen = Math.max(11, Math.min(20, len * 0.32, (lw || 3) * 5.2));
  const wingHalf = headLen * 0.44;
  const bx = x1 - ux * headLen;
  const by = y1 - uy * headLen;
  const px = -uy;
  const py = ux;
  return {
    len,
    shaftEndX: x1 - ux * (headLen * 0.72),
    shaftEndY: y1 - uy * (headLen * 0.72),
    tipX: x1,
    tipY: y1,
    leftX: bx + px * wingHalf,
    leftY: by + py * wingHalf,
    rightX: bx - px * wingHalf,
    rightY: by - py * wingHalf,
  };
}

/**
 * 在 Canvas 上绘制单条标注图形（手写 pen / 框选 rect / 圈选 oval / 箭头 arrow）
 * @param {object} ctx Canvas 2D 或旧版 Canvas 上下文
 * @param {object} st { kind?, color, widthPx, pts }
 * @param {function} toScreen (ax, ay) => { x, y }
 */
function drawAnnotStroke(ctx, st, toScreen) {
  const pts = st && st.pts;
  if (!pts || pts.length < 2) return;
  const kind = st.kind || 'pen';
  const color = st.color || '#ef4444';
  const lw = st.widthPx || 3;

  if (kind === 'rect' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const x = Math.min(p0.x, p1.x);
    const y = Math.min(p0.y, p1.y);
    const w = Math.abs(p1.x - p0.x);
    const h = Math.abs(p1.y - p0.y);
    if (w < 1 && h < 1) return;
    roundedRectPath(ctx, x, y, Math.max(w, 1), Math.max(h, 1), Math.min(6, Math.min(w, h) * 0.15));
    setFill(ctx, hexToRgba(color, 0.1));
    ctx.fill();
    setStroke(ctx, color, lw);
    ctx.stroke();
    return;
  }

  if (kind === 'oval' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const cx = (p0.x + p1.x) * 0.5;
    const cy = (p0.y + p1.y) * 0.5;
    const rx = Math.abs(p1.x - p0.x) * 0.5;
    const ry = Math.abs(p1.y - p0.y) * 0.5;
    if (rx < 1 && ry < 1) return;
    const segs = 48;
    ctx.beginPath();
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ex = cx + Math.max(rx, 0.5) * Math.cos(a);
      const ey = cy + Math.max(ry, 0.5) * Math.sin(a);
      if (i === 0) ctx.moveTo(ex, ey);
      else ctx.lineTo(ex, ey);
    }
    ctx.closePath();
    setFill(ctx, hexToRgba(color, 0.1));
    ctx.fill();
    setStroke(ctx, color, lw);
    ctx.stroke();
    return;
  }

  if (kind === 'arrow' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const g = computeArrowGeom(p0.x, p0.y, p1.x, p1.y, lw);
    if (!g) return;
    // 箭杆
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(g.shaftEndX, g.shaftEndY);
    setStroke(ctx, color, lw);
    ctx.stroke();
    // 实心三角箭头
    ctx.beginPath();
    ctx.moveTo(g.tipX, g.tipY);
    ctx.lineTo(g.leftX, g.leftY);
    ctx.lineTo(g.rightX, g.rightY);
    ctx.closePath();
    setFill(ctx, color);
    ctx.fill();
    return;
  }

  // 默认手写折线 / 二次贝塞尔平滑曲线
  const hasQuad = typeof ctx.quadraticCurveTo === 'function';
  ctx.beginPath();
  setStroke(ctx, color, lw);
  const p0 = toScreen(pts[0], pts[1]);
  ctx.moveTo(p0.x, p0.y);
  if (pts.length === 2) {
    ctx.lineTo(p0.x + 0.1, p0.y);
  } else if (pts.length === 4 || !hasQuad) {
    for (let k = 2; k < pts.length; k += 2) {
      const pk = toScreen(pts[k], pts[k + 1]);
      ctx.lineTo(pk.x, pk.y);
    }
  } else {
    let px = p0.x;
    let py = p0.y;
    for (let k = 2; k < pts.length - 2; k += 2) {
      const pn = toScreen(pts[k], pts[k + 1]);
      ctx.quadraticCurveTo(px, py, (px + pn.x) * 0.5, (py + pn.y) * 0.5);
      px = pn.x;
      py = pn.y;
    }
    const pe = toScreen(pts[pts.length - 2], pts[pts.length - 1]);
    ctx.quadraticCurveTo(px, py, pe.x, pe.y);
  }
  ctx.stroke();
}

/**
 * 橡皮擦命中检测（支持 pen / rect / oval / arrow）
 */
function hitTestStroke(st, px, py, hitPx, toScreen) {
  const pts = st && st.pts;
  if (!pts || pts.length < 2) return false;
  const r2 = hitPx * hitPx;
  const kind = st.kind || 'pen';

  if (kind === 'rect' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const x0 = Math.min(p0.x, p1.x);
    const y0 = Math.min(p0.y, p1.y);
    const x1 = Math.max(p0.x, p1.x);
    const y1 = Math.max(p0.y, p1.y);
    return (
      distPointToSeg2(px, py, x0, y0, x1, y0) <= r2 ||
      distPointToSeg2(px, py, x1, y0, x1, y1) <= r2 ||
      distPointToSeg2(px, py, x1, y1, x0, y1) <= r2 ||
      distPointToSeg2(px, py, x0, y1, x0, y0) <= r2
    );
  }

  if (kind === 'oval' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const cx = (p0.x + p1.x) * 0.5;
    const cy = (p0.y + p1.y) * 0.5;
    const rx = Math.max(1, Math.abs(p1.x - p0.x) * 0.5);
    const ry = Math.max(1, Math.abs(p1.y - p0.y) * 0.5);
    const segs = 24;
    let prevX = cx + rx;
    let prevY = cy;
    for (let i = 1; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const curX = cx + rx * Math.cos(a);
      const curY = cy + ry * Math.sin(a);
      if (distPointToSeg2(px, py, prevX, prevY, curX, curY) <= r2) return true;
      prevX = curX;
      prevY = curY;
    }
    return false;
  }

  if (kind === 'arrow' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    if (distPointToSeg2(px, py, p0.x, p0.y, p1.x, p1.y) <= r2) return true;
    const g = computeArrowGeom(p0.x, p0.y, p1.x, p1.y, st.widthPx || 3);
    if (!g) return false;
    return (
      distPointToSeg2(px, py, g.tipX, g.tipY, g.leftX, g.leftY) <= r2 ||
      distPointToSeg2(px, py, g.tipX, g.tipY, g.rightX, g.rightY) <= r2
    );
  }

  let prev = toScreen(pts[0], pts[1]);
  if (pts.length === 2) {
    const dx = px - prev.x;
    const dy = py - prev.y;
    return dx * dx + dy * dy <= r2;
  }
  for (let k = 2; k < pts.length; k += 2) {
    const cur = toScreen(pts[k], pts[k + 1]);
    if (distPointToSeg2(px, py, prev.x, prev.y, cur.x, cur.y) <= r2) return true;
    prev = cur;
  }
  return false;
}

/**
 * 将单条标注转为 SVG path 列表（用于 SVG 降级模式同步显示框选/圈选/箭头/手写）
 */
function strokeToSvgShapes(st, toScreen) {
  const pts = st && st.pts;
  if (!pts || pts.length < 2) return [];
  const kind = st.kind || 'pen';
  const color = st.color || '#ef4444';
  const lw = st.widthPx || 3;
  const r1 = (v) => Math.round(v * 10) / 10;

  if (kind === 'rect' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const x0 = r1(Math.min(p0.x, p1.x));
    const y0 = r1(Math.min(p0.y, p1.y));
    const x1 = r1(Math.max(p0.x, p1.x));
    const y1 = r1(Math.max(p0.y, p1.y));
    return [
      {
        kind: 'path',
        d: 'M' + x0 + ' ' + y0 + 'L' + x1 + ' ' + y0 + 'L' + x1 + ' ' + y1 + 'L' + x0 + ' ' + y1 + 'Z',
        fill: hexToRgba(color, 0.1),
        stroke: color,
        lw,
        linecap: 'round',
      },
    ];
  }

  if (kind === 'oval' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const cx = (p0.x + p1.x) * 0.5;
    const cy = (p0.y + p1.y) * 0.5;
    const rx = Math.max(0.5, Math.abs(p1.x - p0.x) * 0.5);
    const ry = Math.max(0.5, Math.abs(p1.y - p0.y) * 0.5);
    const segs = 36;
    const parts = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ex = r1(cx + rx * Math.cos(a));
      const ey = r1(cy + ry * Math.sin(a));
      parts.push((i === 0 ? 'M' : 'L') + ex + ' ' + ey);
    }
    parts.push('Z');
    return [
      {
        kind: 'path',
        d: parts.join(''),
        fill: hexToRgba(color, 0.1),
        stroke: color,
        lw,
        linecap: 'round',
      },
    ];
  }

  if (kind === 'arrow' && pts.length >= 4) {
    const p0 = toScreen(pts[0], pts[1]);
    const p1 = toScreen(pts[2], pts[3]);
    const g = computeArrowGeom(p0.x, p0.y, p1.x, p1.y, lw);
    if (!g) return [];
    return [
      {
        kind: 'path',
        d: 'M' + r1(p0.x) + ' ' + r1(p0.y) + 'L' + r1(g.shaftEndX) + ' ' + r1(g.shaftEndY),
        fill: 'none',
        stroke: color,
        lw,
        linecap: 'round',
      },
      {
        kind: 'path',
        d:
          'M' +
          r1(g.tipX) +
          ' ' +
          r1(g.tipY) +
          'L' +
          r1(g.leftX) +
          ' ' +
          r1(g.leftY) +
          'L' +
          r1(g.rightX) +
          ' ' +
          r1(g.rightY) +
          'Z',
        fill: color,
        stroke: 'none',
        lw: 0,
      },
    ];
  }

  const segs = [];
  for (let k = 0; k < pts.length; k += 2) {
    const p = toScreen(pts[k], pts[k + 1]);
    segs.push((k === 0 ? 'M' : 'L') + r1(p.x) + ' ' + r1(p.y));
  }
  if (pts.length === 2) {
    const p = toScreen(pts[0], pts[1]);
    segs.push('L' + r1(p.x + 0.1) + ' ' + r1(p.y));
  }
  return [
    {
      kind: 'path',
      d: segs.join(''),
      fill: 'none',
      stroke: color,
      lw,
      linecap: 'round',
    },
  ];
}

/**
 * 导出截图用：绘制单条文字批注锚点与胶囊气泡
 */
function drawNoteBubble(ctx, note, sp, darkBg, cvW, cvH) {
  if (!note || !note.text) return;
  if (sp.x < -20 || sp.x > cvW + 20 || sp.y < -20 || sp.y > cvH + 20) return;
  const color = note.color || '#ef4444';
  const fontPx = 12;
  setFont(ctx, fontPx, true);
  const maxTextW = Math.max(80, Math.min(200, cvW - 40));
  const label = fitText(ctx, note.text, maxTextW, fontPx);
  const tw = measureTextWidth(ctx, label, fontPx);
  const pillW = tw + 16;
  const pillH = 24;

  // 锚点圆点（外白环 + 彩色芯）
  ctx.beginPath();
  ctx.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
  setFill(ctx, '#ffffff');
  ctx.fill();
  ctx.beginPath();
  ctx.arc(sp.x, sp.y, 3.5, 0, Math.PI * 2);
  setFill(ctx, color);
  ctx.fill();

  // 胶囊默认位于锚点右上方，靠近右边或顶部自动翻转防裁切
  let bx = sp.x + 8;
  let by = sp.y - pillH - 4;
  if (bx + pillW > cvW - 8) bx = Math.max(8, sp.x - pillW - 8);
  if (by < 8) by = Math.min(cvH - pillH - 8, sp.y + 8);

  roundedRectPath(ctx, bx, by, pillW, pillH, 6);
  setFill(ctx, darkBg ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.95)');
  ctx.fill();
  setStroke(ctx, color, 1.5);
  ctx.stroke();

  if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('middle');
  else ctx.textBaseline = 'middle';
  if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('left');
  else ctx.textAlign = 'left';
  setFill(ctx, color);
  ctx.fillText(label, bx + 8, by + pillH * 0.5);
}

/**
 * 导出截图用：绘制当前可见的测距标尺
 */
function drawRulerOnCanvas(ctx, ruler, darkBg) {
  if (!ruler || !ruler.hasP1) return;
  if (ruler.showGuides) {
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([4, 4]);
    setStroke(ctx, 'rgba(37, 99, 235, 0.55)', 1.2);
    ctx.beginPath();
    ctx.moveTo(ruler.gx, ruler.y1);
    ctx.lineTo(ruler.gx + ruler.gw, ruler.y1);
    ctx.moveTo(ruler.x2, ruler.gy);
    ctx.lineTo(ruler.x2, ruler.gy + ruler.gh);
    ctx.stroke();
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
  }
  if (ruler.hasP2 && ruler.len > 0.5) {
    setStroke(ctx, '#2563eb', 2.2);
    ctx.beginPath();
    ctx.moveTo(ruler.x1, ruler.y1);
    ctx.lineTo(ruler.x2, ruler.y2);
    ctx.stroke();
  }
  const drawPt = (x, y, tag, snapped) => {
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    setFill(ctx, snapped ? 'rgba(16, 185, 129, 0.24)' : 'rgba(37, 99, 235, 0.2)');
    ctx.fill();
    setStroke(ctx, snapped ? '#059669' : '#2563eb', 1.8);
    ctx.stroke();
    setFont(ctx, 10, true);
    if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('middle');
    else ctx.textBaseline = 'middle';
    if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('center');
    else ctx.textAlign = 'center';
    setFill(ctx, snapped ? '#059669' : '#2563eb');
    ctx.fillText(tag, x + 12, y - 10);
  };
  drawPt(ruler.x1, ruler.y1, 'A', ruler.snap1);
  if (ruler.hasP2) {
    drawPt(ruler.x2, ruler.y2, 'B', ruler.snap2);
    const label = ruler.distDisplay || '';
    if (label) {
      setFont(ctx, 12, true);
      const tw = measureTextWidth(ctx, label, 12);
      const pw = tw + 16;
      const ph = 22;
      const bx = ruler.mx - pw * 0.5;
      const by = ruler.my - ph - 8;
      roundedRectPath(ctx, bx, by, pw, ph, 11);
      setFill(ctx, darkBg ? 'rgba(30, 41, 59, 0.94)' : 'rgba(15, 23, 42, 0.88)');
      ctx.fill();
      setFill(ctx, '#ffffff');
      if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('center');
      else ctx.textAlign = 'center';
      if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('middle');
      else ctx.textBaseline = 'middle';
      ctx.fillText(label, ruler.mx, by + ph * 0.5);
    }
  }
}

/**
 * 导出截图用：绘制当前可见的 DRC 高亮框与定位标号
 */
function drawDrcOnCanvas(ctx, markers, focusView) {
  const palette = {
    width: '#dc2626',
    space: '#ea580c',
    angle: '#ca8a04',
    overlap: '#9333ea',
    break: '#0891b2',
  };
  if (focusView) {
    const c = palette[focusView.type] || '#dc2626';
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([5, 4]);
    roundedRectPath(ctx, focusView.left, focusView.top, focusView.width, focusView.height, 4);
    setFill(ctx, hexToRgba(c, 0.14));
    ctx.fill();
    setStroke(ctx, c, 2);
    ctx.stroke();
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
    if (focusView.label) {
      setFont(ctx, 11, true);
      const tw = measureTextWidth(ctx, focusView.label, 11);
      const pw = tw + 14;
      const ph = 22;
      const bx = focusView.tagX - pw * 0.5;
      const by = focusView.tagY - ph * 0.5;
      roundedRectPath(ctx, bx, by, pw, ph, 6);
      setFill(ctx, c);
      ctx.fill();
      setFill(ctx, '#ffffff');
      if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('center');
      else ctx.textAlign = 'center';
      if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('middle');
      else ctx.textBaseline = 'middle';
      ctx.fillText(focusView.label, focusView.tagX, focusView.tagY);
    }
  }
  if (Array.isArray(markers)) {
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const c = palette[m.type] || '#dc2626';
      const r = m.active ? 10 : 8;
      ctx.beginPath();
      ctx.arc(m.x, m.y, r, 0, Math.PI * 2);
      setFill(ctx, c);
      ctx.fill();
      setStroke(ctx, '#ffffff', 1.8);
      ctx.stroke();
      setFont(ctx, 10, true);
      setFill(ctx, '#ffffff');
      if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('center');
      else ctx.textAlign = 'center';
      if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('middle');
      else ctx.textBaseline = 'middle';
      ctx.fillText(String(m.num), m.x, m.y + 0.5);
    }
  }
}

/**
 * 导出截图用：在画面底部绘制简洁高对比度工程水印（左下比例尺 + 右下文件/单元/中心坐标）
 */
function drawEngineeringWatermark(ctx, w, h, info, darkBg) {
  if (!info) return;
  const pad = 10;
  const bg = darkBg ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.9)';
  const border = darkBg ? 'rgba(255, 255, 255, 0.18)' : 'rgba(15, 23, 42, 0.14)';
  const fg = darkBg ? '#f1f5f9' : '#0f172a';
  const subFg = darkBg ? '#cbd5e1' : '#475569';
  const barH = 38;
  const barY = h - barH - pad;

  // 1) 左下角比例尺卡片（精确匹配导出画面像素比例）
  let scaleCardEnd = pad;
  if (info.scaleWidthPx > 10 && info.scaleLabel) {
    const sw = Math.min(Math.round(info.scaleWidthPx), Math.round(w * 0.42));
    const cardW = Math.max(sw + 18, 66);
    roundedRectPath(ctx, pad, barY, cardW, barH, 8);
    setFill(ctx, bg);
    ctx.fill();
    setStroke(ctx, border, 1);
    ctx.stroke();

    setFont(ctx, 11, true);
    if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('left');
    else ctx.textAlign = 'left';
    if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('top');
    else ctx.textBaseline = 'top';
    setFill(ctx, fg);
    ctx.fillText(info.scaleLabel, pad + 9, barY + 6);

    const rx0 = pad + 9;
    const rx1 = rx0 + sw;
    const ry = barY + 29;
    ctx.beginPath();
    ctx.moveTo(rx0, ry - 4);
    ctx.lineTo(rx0, ry);
    ctx.lineTo(rx1, ry);
    ctx.lineTo(rx1, ry - 4);
    setStroke(ctx, fg, 1.8);
    ctx.stroke();

    scaleCardEnd = pad + cardW + 8;
  }

  // 2) 右下角工程信息水印（文件名·单元 + 当前中心绝对坐标）
  const availW = Math.max(96, w - scaleCardEnd - pad);
  const titleRaw = (info.fileName || 'GDS') + (info.cellLabel ? ' · ' + info.cellLabel : '');
  const coordRaw = info.centerText || '';
  setFont(ctx, 10, true);
  const title = fitText(ctx, titleRaw, availW - 18, 10);
  const titleW = measureTextWidth(ctx, title, 10);
  setFont(ctx, 10, false);
  const coord = fitText(ctx, coordRaw, availW - 18, 10);
  const coordW = measureTextWidth(ctx, coord, 10);

  const infoW = Math.min(availW, Math.max(titleW, coordW) + 18);
  const infoX = w - pad - infoW;
  roundedRectPath(ctx, infoX, barY, infoW, barH, 8);
  setFill(ctx, bg);
  ctx.fill();
  setStroke(ctx, border, 1);
  ctx.stroke();

  if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign('left');
  else ctx.textAlign = 'left';
  if (typeof ctx.setTextBaseline === 'function') ctx.setTextBaseline('top');
  else ctx.textBaseline = 'top';

  setFont(ctx, 10, true);
  setFill(ctx, fg);
  ctx.fillText(title, infoX + 9, barY + 6);
  if (coord) {
    setFont(ctx, 10, false);
    setFill(ctx, subFg);
    ctx.fillText(coord, infoX + 9, barY + 21);
  }
}

module.exports = {
  hexToRgba,
  drawAnnotStroke,
  hitTestStroke,
  strokeToSvgShapes,
  drawNoteBubble,
  drawRulerOnCanvas,
  drawDrcOnCanvas,
  drawEngineeringWatermark,
};
