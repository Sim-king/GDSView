/**
 * SVG 出图：给没有 canvas 的宿主环境用
 *
 * 复用 renderer.drawScene 的几何计算，只把 ctx 换成一个记录 SVG path 的收集器，
 * 保证两种载体画出来的东西完全一致。
 */

const { drawScene } = require('./renderer');
const { strokeToSvgShapes } = require('./annot-draw');

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64FromUtf8(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = bytes[i + 1];
    const b3 = bytes[i + 2];
    out += B64[b1 >> 2];
    out += B64[((b1 & 3) << 4) | ((b2 || 0) >> 4)];
    out += i + 1 < bytes.length ? B64[((b2 & 15) << 2) | ((b3 || 0) >> 6)] : '=';
    out += i + 2 < bytes.length ? B64[b3 & 63] : '=';
  }
  return out;
}

function createSvgContext(halfPixel, maxBytes) {
  const shapes = [];
  let parts = [];
  let pendingShape = null;
  let lastX = NaN;
  let lastY = NaN;
  let estBytes = 256;
  const limit = maxBytes > 0 ? maxBytes : 0;
  // 精细模式保留 0.5px 精度减少斜线锯齿，快速模式取整压小体积
  const round = halfPixel ? (v) => Math.round(v * 2) / 2 : (v) => Math.round(v);

  const ctx = {
    _aborted: false,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    setTransform() {},
    save() {},
    restore() {},
    fillRect(x, y, w, h) {
      if (this._aborted) return;
      if (w > 0 && h > 0) {
        shapes.push({ kind: 'rect', x: x, y: y, w: w, h: h, fill: this.fillStyle });
        estBytes += 64;
      }
    },
    beginPath() {
      parts = [];
      pendingShape = null;
      lastX = NaN;
      lastY = NaN;
    },
    moveTo(x, y) {
      if (this._aborted) return;
      const rx = round(x);
      const ry = round(y);
      const seg = 'M' + rx + ' ' + ry;
      parts.push(seg);
      estBytes += seg.length;
      if (limit && estBytes > limit) this._aborted = true;
      lastX = rx;
      lastY = ry;
    },
    lineTo(x, y) {
      if (this._aborted) return;
      const rx = round(x);
      const ry = round(y);
      // 跳过量化后重合的连续顶点，显著降低复杂曲线 SVG 字节数
      if (rx === lastX && ry === lastY) return;
      const seg = 'L' + rx + ' ' + ry;
      parts.push(seg);
      estBytes += seg.length;
      if (limit && estBytes > limit) this._aborted = true;
      lastX = rx;
      lastY = ry;
    },
    closePath() {
      if (this._aborted) return;
      parts.push('Z');
      estBytes += 1;
      lastX = NaN;
      lastY = NaN;
    },
    fill() {
      if (this._aborted) return;
      if (parts.length) {
        pendingShape = {
          kind: 'path',
          d: parts.join(''),
          fill: this.fillStyle,
          stroke: null,
          lw: 0,
        };
        shapes.push(pendingShape);
        estBytes += 80;
      }
    },
    stroke() {
      if (this._aborted) return;
      // 紧跟 fill 的 stroke 是同一形状的描边，合并成一个元素，避免 path 数据翻倍
      if (pendingShape) {
        pendingShape.stroke = this.strokeStyle;
        pendingShape.lw = this.lineWidth;
        pendingShape = null;
        estBytes += 40;
      } else if (parts.length) {
        shapes.push({
          kind: 'path',
          d: parts.join(''),
          fill: 'none',
          stroke: this.strokeStyle,
          lw: this.lineWidth,
        });
        estBytes += 90;
      }
      parts = [];
    },
  };
  return { ctx: ctx, shapes: shapes, getEstBytes: () => estBytes };
}

function buildSvg(shapes, w, h, bg) {
  const out = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h +
      '" viewBox="0 0 ' + w + ' ' + h + '">' +
      '<rect x="0" y="0" width="' + w + '" height="' + h + '" fill="' + (bg || '#ffffff') + '"/>',
  ];
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i];
    if (s.kind === 'rect') {
      out.push(
        '<rect x="' + s.x + '" y="' + s.y + '" width="' + s.w + '" height="' + s.h +
          '" fill="' + s.fill + '"/>'
      );
    } else if (s.stroke) {
      const cap = s.linecap ? ' stroke-linecap="' + s.linecap + '"' : '';
      out.push(
        '<path d="' + s.d + '" fill="' + s.fill + '" stroke="' + s.stroke +
          '" stroke-width="' + s.lw + '"' + cap + ' stroke-linejoin="round" fill-rule="nonzero"/>'
      );
    } else {
      out.push('<path d="' + s.d + '" fill="' + s.fill + '" fill-rule="nonzero"/>');
    }
  }
  out.push('</svg>');
  return out.join('');
}

/** 生成 SVG 文本（设置 maxBytes 时超限会立即提前中止，避免生成超大字符串卡死） */
function sceneToSvg(scene, view, opts) {
  const o = opts || {};
  const holder = createSvgContext(!o.fast && !o.forceBox && o.halfPixel !== false, o.maxBytes || 0);
  const drawOpts = Object.assign({}, o, { noBatch: true });
  const drawn = drawScene(holder.ctx, scene, view, drawOpts);
  if (holder.ctx._aborted) {
    return {
      svg: '',
      bytes: holder.getEstBytes(),
      drawn: drawn,
      aborted: true,
    };
  }
  if (Array.isArray(o.annotStrokes) && o.annotStrokes.length && scene) {
    const ox = (scene.origin && scene.origin.x) || 0;
    const oy = (scene.origin && scene.origin.y) || 0;
    const halfW = view.w / 2;
    const halfH = view.h / 2;
    const s = view.scale;
    const cx = view.cx;
    const cy = view.cy;
    const toScreen = (ax, ay) => ({
      x: (ax - ox - cx) * s + halfW,
      y: -(ay - oy - cy) * s + halfH,
    });
    for (let i = 0; i < o.annotStrokes.length; i++) {
      const shapes = strokeToSvgShapes(o.annotStrokes[i], toScreen);
      for (let j = 0; j < shapes.length; j++) holder.shapes.push(shapes[j]);
    }
  }
  const svg = buildSvg(holder.shapes, view.w, view.h, o.bg);
  return {
    svg: svg,
    bytes: svg.length,
    drawn: drawn,
    aborted: false,
  };
}

function svgToDataUri(svg) {
  return 'data:image/svg+xml;base64,' + base64FromUtf8(svg);
}

/** 生成可直接喂给 <image> 的 data URI */
function sceneToDataUri(scene, view, opts) {
  const result = sceneToSvg(scene, view, opts);
  return {
    uri: result.aborted ? '' : svgToDataUri(result.svg),
    bytes: result.bytes,
    drawn: result.drawn,
    aborted: result.aborted,
  };
}

module.exports = {
  sceneToSvg,
  svgToDataUri,
  sceneToDataUri,
  base64FromUtf8,
};
