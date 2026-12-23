/**
 * 轻量 GDSII 解析器
 * records 流解析 -> cell 树 -> 递归展平成扁平多边形（Float32 顶点池）
 *
 * 坐标约定：内部一律使用数据库单位（db unit）作为世界坐标。
 * 展示时用 dbUnitUm 换算成 μm。
 */

const MAX_DEPTH = 512;

// record 类型
const R_HEADER = 0x00;
const R_BGNLIB = 0x01;
const R_LIBNAME = 0x02;
const R_UNITS = 0x03;
const R_ENDLIB = 0x04;
const R_BGNSTR = 0x05;
const R_STRNAME = 0x06;
const R_ENDSTR = 0x07;
const R_BOUNDARY = 0x08;
const R_PATH = 0x09;
const R_SREF = 0x0a;
const R_AREF = 0x0b;
const R_TEXT = 0x0c;
const R_LAYER = 0x0d;
const R_DATATYPE = 0x0e;
const R_WIDTH = 0x0f;
const R_XY = 0x10;
const R_ENDEL = 0x11;
const R_SNAME = 0x12;
const R_COLROW = 0x13;
const R_NODE = 0x15;
const R_STRING = 0x19;
const R_STRANS = 0x1a;
const R_MAG = 0x1b;
const R_ANGLE = 0x1c;
const R_PATHTYPE = 0x21;
const R_BOX = 0x2d;
const R_BOXTYPE = 0x2e;
const R_BGNEXTN = 0x30;
const R_ENDEXTN = 0x31;

// 200 万顶点（32 MB）以内使用 Float64 顶点池保留完整双精度数据库坐标；超大版图自动切回 Float32 防止手机 OOM
const F64_MAX_NUMS = 4000000;
const F64_MAX_FILE_BYTES = 20 * 1024 * 1024;
const PATH_ROUND_SEGS = 8;

const OASIS_MAGIC = '%SEMI-OASIS';

/**
 * 流式 GDSII 解析器：支持按 2MB 分块喂入，避免 100MB 大文件在 iOS 微信同时常驻原始 ArrayBuffer 导致 OOM / NativeBuffer 超限
 */
function createStreamParser() {
  const cells = Object.create(null);
  const units = [0.001, 1e-9];
  let libname = '';
  let textCount = 0;
  let cur = null;
  let el = null;
  let records = 0;
  let totalBytes = 0;
  let headerChecked = false;
  let sawEndLib = false;
  let stopped = false;
  let truncatedRecord = false;
  let invalidRecordLen = false;
  let carry = null;

  const readString = (u8, off, n) => {
    let s = '';
    for (let i = 0; i < n; i++) {
      const c = u8[off + i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  };
  const readI2 = (u8, off) => {
    const v = ((u8[off] << 8) | u8[off + 1]) & 0xffff;
    return v > 32767 ? v - 65536 : v;
  };
  const readI4 = (u8, off) =>
    (u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3];
  const readReal8 = (u8, off) => {
    const b = u8[off];
    const neg = (b & 0x80) !== 0;
    const exp = (b & 0x7f) - 64;
    let mant = 0;
    for (let i = 1; i <= 7; i++) mant = mant * 256 + u8[off + i];
    const v = mant * 1.3877787807814457e-17 * Math.pow(16, exp); // mant / 2^56
    return neg ? -v : v;
  };
  const readXY = (u8, off, n) => {
    const count = n >> 3;
    // 用 Int32Array 保留 GDSII 原始 32 位整型坐标精度，内存占用与 Float32Array 相同
    const out = new Int32Array(count * 2);
    for (let i = 0, q = off; i < count; i++, q += 8) {
      out[i * 2] =
        (u8[q] << 24) | (u8[q + 1] << 16) | (u8[q + 2] << 8) | u8[q + 3];
      out[i * 2 + 1] =
        (u8[q + 4] << 24) | (u8[q + 5] << 16) | (u8[q + 6] << 8) | u8[q + 7];
    }
    return out;
  };

  const feed = (input) => {
    const chunk = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (!chunk.length) return !stopped;
    totalBytes += chunk.length;
    if (stopped) return false;

    let u8;
    if (carry && carry.length) {
      u8 = new Uint8Array(carry.length + chunk.length);
      u8.set(carry, 0);
      u8.set(chunk, carry.length);
      carry = null;
    } else {
      u8 = chunk;
    }

    const len = u8.length;
    if (!headerChecked) {
      if (len < 12) {
        carry = u8.slice(0);
        return true;
      }
      // OASIS 前缀快速识别
      let magicHead = '';
      for (let i = 0; i < 12; i++) magicHead += String.fromCharCode(u8[i]);
      if (magicHead.indexOf(OASIS_MAGIC) === 0) {
        throw new Error('这是 OASIS(.oas) 文件，当前版本仅支持 GDSII 格式');
      }
      if (u8[2] !== R_HEADER) {
        throw new Error('文件头不是 GDSII 的 HEADER 记录，可能不是版图文件');
      }
      headerChecked = true;
    }

    let p = 0;
    while (p + 4 <= len) {
      const rlen = (u8[p] << 8) | u8[p + 1];
      const rtype = u8[p + 2];
      if (rlen < 4) {
        invalidRecordLen = true;
        stopped = true;
        carry = null;
        return false;
      }
      if (p + rlen > len) {
        // 本条记录跨分块边界，留到下一块拼合
        break;
      }
      const off = p + 4;
      const dlen = rlen - 4;
      records++;

      switch (rtype) {
        case R_LIBNAME:
          libname = readString(u8, off, dlen);
          break;
        case R_UNITS:
          if (dlen >= 16) {
            units[0] = readReal8(u8, off);
            units[1] = readReal8(u8, off + 8);
          }
          break;
        case R_ENDLIB:
          sawEndLib = true;
          break;
        case R_BGNSTR:
          cur = { name: '', elements: [] };
          break;
        case R_STRNAME:
          if (cur) cur.name = readString(u8, off, dlen);
          break;
        case R_ENDSTR:
          if (cur && cur.name) cells[cur.name] = cur;
          cur = null;
          break;
        case R_BOUNDARY:
        case R_BOX:
          el = { kind: 'poly' };
          break;
        case R_PATH:
          el = { kind: 'path', width: 0, pathtype: 0, bgnextn: 0, endextn: 0 };
          break;
        case R_SREF:
          el = { kind: 'sref' };
          break;
        case R_AREF:
          el = { kind: 'aref', cols: 1, rows: 1 };
          break;
        case R_TEXT:
          el = { kind: 'text' };
          break;
        case R_NODE:
          el = null;
          break;
        case R_LAYER:
          if (el) el.layer = readI2(u8, off);
          break;
        case R_DATATYPE:
        case R_BOXTYPE:
          if (el) el.datatype = readI2(u8, off);
          break;
        case R_WIDTH:
          if (el) el.width = readI4(u8, off);
          break;
        case R_PATHTYPE:
          if (el) el.pathtype = readI2(u8, off);
          break;
        case R_BGNEXTN:
          if (el && dlen >= 4) el.bgnextn = readI4(u8, off);
          break;
        case R_ENDEXTN:
          if (el && dlen >= 4) el.endextn = readI4(u8, off);
          break;
        case R_XY:
          if (el) {
            // 单个图元的坐标可能被拆成多条 XY（单条 record 上限 64KB），必须续接而不是覆盖
            const seg = readXY(u8, off, dlen);
            if (!el.pts) {
              el.pts = seg;
            } else {
              const prevLen = el.pts.length;
              let from = 0;
              // 续接段有时会重复前一段的末点
              if (
                prevLen >= 2 &&
                seg.length >= 2 &&
                el.pts[prevLen - 2] === seg[0] &&
                el.pts[prevLen - 1] === seg[1]
              ) {
                from = 2;
              }
              const merged = new Int32Array(prevLen + seg.length - from);
              merged.set(el.pts, 0);
              merged.set(seg.subarray(from), prevLen);
              el.pts = merged;
            }
          }
          break;
        case R_SNAME:
          if (el) el.sname = readString(u8, off, dlen);
          break;
        case R_COLROW:
          if (el) {
            el.cols = readI2(u8, off);
            el.rows = readI2(u8, off + 2);
          }
          break;
        case R_STRANS:
          if (el) {
            const flags = ((u8[off] << 8) | u8[off + 1]) & 0xffff;
            el.refl = (flags & 0x8000) !== 0;
            el.absMag = (flags & 0x0004) !== 0;
            el.absAngle = (flags & 0x0002) !== 0;
          }
          break;
        case R_MAG:
          if (el) el.mag = readReal8(u8, off);
          break;
        case R_ANGLE:
          if (el) el.angle = readReal8(u8, off);
          break;
        case R_ENDEL:
          if (el && cur) {
            if (el.kind === 'poly') {
              if (el.pts && el.pts.length >= 6) cur.elements.push(el);
            } else if (el.kind === 'path') {
              // 两点直线 PATH 只有 4 个数字（2 个点），不能按 >=6 丢弃
              if (el.pts && el.pts.length >= 4) cur.elements.push(el);
            } else if (el.kind === 'sref') {
              if (el.sname && el.pts && el.pts.length >= 2) cur.elements.push(el);
            } else if (el.kind === 'aref') {
              if (el.sname && el.pts && el.pts.length >= 6) cur.elements.push(el);
            } else if (el.kind === 'text') {
              textCount++;
            }
          }
          el = null;
          break;
        default:
          break;
      }
      p += rlen;
      if (sawEndLib) {
        stopped = true;
        carry = null;
        return false;
      }
    }

    carry = p < len ? u8.slice(p) : null;
    return true;
  };

  const finish = () => {
    if (totalBytes < 16) {
      throw new Error('文件过小，不是有效的 GDSII 文件');
    }
    if (!sawEndLib && carry && carry.length > 0) {
      truncatedRecord = true;
    }
    carry = null;
    const unclosedStr = cur !== null;
    const unclosedEl = el !== null;
    const reasons = [];
    if (invalidRecordLen) reasons.push('记录头长度异常');
    if (truncatedRecord) reasons.push('末尾记录被截断');
    if (unclosedEl) reasons.push('存在未闭合图元');
    if (unclosedStr) reasons.push('存在未闭合单元（缺少 ENDSTR）');
    if (!sawEndLib) reasons.push('缺少文件结束标记 ENDLIB');
    const incomplete = reasons.length > 0;

    if (!records) throw new Error('未读取到任何 GDSII 记录');
    if (incomplete && Object.keys(cells).length === 0) {
      throw new Error('GDSII 文件不完整：' + reasons.join('，'));
    }

    return {
      libname,
      units,
      cells,
      textCount,
      bytes: totalBytes,
      integrity: {
        incomplete,
        reasons,
        sawEndLib,
        truncatedRecord,
        invalidRecordLen,
        unclosedStr,
        unclosedEl,
      },
    };
  };

  return { feed, finish };
}

function parseLibrary(input) {
  const parser = createStreamParser();
  parser.feed(input);
  return parser.finish();
}

/**
 * 把 cell 树展平为渲染数据
 * @param {object} lib parseLibrary 的结果
 * @param {object} options { maxVerts }
 */
function flatten(lib, options) {
  const t0 = Date.now();
  const opts = options || {};
  const maxVerts = opts.maxVerts || 220000;
  const cells = lib.cells;
  const names = Object.keys(cells);

  if (!names.length) throw new Error('文件里没有找到任何 cell（结构）');

  // 找顶层 cell：没有被其它 cell 引用的，同时构建完整父子引用图（供全量 Cell 层级树选择器使用）
  const referenced = Object.create(null);
  const refCount = Object.create(null);
  const ownPolysMap = Object.create(null);
  const childCountMap = Object.create(null);
  for (let i = 0; i < names.length; i++) {
    const parentName = names[i];
    const els = cells[parentName].elements;
    let own = 0;
    const kids = Object.create(null);
    for (let k = 0; k < els.length; k++) {
      const e = els[k];
      if (e.kind === 'poly' || e.kind === 'path') {
        own++;
      } else if (e.kind === 'sref') {
        referenced[e.sname] = 1;
        refCount[e.sname] = (refCount[e.sname] || 0) + 1;
        kids[e.sname] = (kids[e.sname] || 0) + 1;
      } else if (e.kind === 'aref') {
        const mult = Math.max(1, e.cols | 0) * Math.max(1, e.rows | 0);
        referenced[e.sname] = 1;
        refCount[e.sname] = (refCount[e.sname] || 0) + mult;
        kids[e.sname] = (kids[e.sname] || 0) + mult;
      }
    }
    ownPolysMap[parentName] = own;
    childCountMap[parentName] = kids;
  }
  let tops = names.filter((n) => !referenced[n] && cells[n].elements.length);
  if (!tops.length) tops = names.filter((n) => cells[n].elements.length).slice(0, 1);
  if (!tops.length) tops = names.slice(0, 1);
  const topSet = Object.create(null);
  for (let i = 0; i < tops.length; i++) topSet[tops[i]] = 1;

  // 估算各单元规模（按递归图元数降序），多顶层文件默认打开主单元而非叠画在一起
  const weightMemo = Object.create(null);
  const calcWeight = (cellName, stack) => {
    if (weightMemo[cellName] !== undefined) return weightMemo[cellName];
    const cell = cells[cellName];
    if (!cell || stack.indexOf(cellName) >= 0) return 0;
    const nextStack = stack.concat(cellName);
    let totalW = 0;
    const els = cell.elements;
    for (let i = 0; i < els.length; i++) {
      const e = els[i];
      if (e.kind === 'poly' || e.kind === 'path') {
        totalW += 1;
      } else if (e.kind === 'sref') {
        totalW += calcWeight(e.sname, nextStack);
      } else if (e.kind === 'aref') {
        const mult = Math.max(1, e.cols | 0) * Math.max(1, e.rows | 0);
        totalW += Math.min(mult, 100000) * Math.max(1, calcWeight(e.sname, nextStack));
      }
      if (totalW > 1e9) break;
    }
    weightMemo[cellName] = totalW;
    return totalW;
  };
  const topCells = tops
    .map((n) => ({ name: n, weight: calcWeight(n, []) }))
    .sort((pa, pb) => pb.weight - pa.weight || (pa.name < pb.name ? -1 : pa.name > pb.name ? 1 : 0));

  // 全量单元清单（顶层优先，其次按递归图元规模降序）
  const childListMap = Object.create(null);
  const allCells = names
    .map((n) => {
      const kidsObj = childCountMap[n] || {};
      const kidNames = Object.keys(kidsObj).filter((kn) => !!cells[kn]);
      kidNames.sort(
        (a, b) =>
          calcWeight(b, []) - calcWeight(a, []) ||
          (kidsObj[b] || 0) - (kidsObj[a] || 0) ||
          (a < b ? -1 : a > b ? 1 : 0)
      );
      childListMap[n] = kidNames.map((kn) => ({ name: kn, instances: kidsObj[kn] || 1 }));
      return {
        name: n,
        weight: calcWeight(n, []),
        ownPolys: ownPolysMap[n] || 0,
        isTop: !!topSet[n],
        refCount: refCount[n] || 0,
        childCount: kidNames.length,
      };
    })
    .sort(
      (a, b) =>
        (b.isTop ? 1 : 0) - (a.isTop ? 1 : 0) ||
        b.weight - a.weight ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );

  // 构建扁平化的安全层级树（防循环引用与菱形图指数膨胀，上限 600 行）
  const MAX_TREE_ROWS = 600;
  const MAX_TREE_DEPTH = 8;
  const cellTree = [];
  const expandedOnce = Object.create(null);
  const visitedInTree = Object.create(null);
  const treeStack = [];
  for (let i = topCells.length - 1; i >= 0; i--) {
    treeStack.push({ name: topCells[i].name, depth: 0, instances: 1, path: {} });
  }
  const drainTreeStack = () => {
    while (treeStack.length > 0 && cellTree.length < MAX_TREE_ROWS) {
      const cur = treeStack.pop();
      const kids = childListMap[cur.name] || [];
      const alreadyExpanded = !!expandedOnce[cur.name];
      cellTree.push({
        key: cur.depth + ':' + cur.name + ':' + cellTree.length,
        name: cur.name,
        depth: cur.depth,
        isTop: !!topSet[cur.name],
        weight: calcWeight(cur.name, []),
        instances: cur.instances,
        childCount: kids.length,
        reused: alreadyExpanded && kids.length > 0,
      });
      visitedInTree[cur.name] = 1;
      if (!alreadyExpanded && cur.depth < MAX_TREE_DEPTH && kids.length > 0) {
        expandedOnce[cur.name] = 1;
        const nextPath = Object.assign({}, cur.path);
        nextPath[cur.name] = 1;
        for (let k = kids.length - 1; k >= 0; k--) {
          const ch = kids[k];
          if (nextPath[ch.name]) continue; // 防循环引用
          treeStack.push({ name: ch.name, depth: cur.depth + 1, instances: ch.instances, path: nextPath });
        }
      }
    }
  };
  drainTreeStack();
  // 补充未被任何顶层可达的孤立/互引单元
  for (let i = 0; i < allCells.length && cellTree.length < MAX_TREE_ROWS; i++) {
    const c = allCells[i];
    if (!visitedInTree[c.name]) {
      treeStack.push({ name: c.name, depth: 0, instances: 1, path: {} });
      drainTreeStack();
    }
  }

  let activeTops;
  let activeCell;
  if (opts.topCell === '__ALL__') {
    activeTops = topCells.map((t) => t.name);
    activeCell = '__ALL__';
  } else if (opts.topCell && cells[opts.topCell]) {
    activeTops = [opts.topCell];
    activeCell = opts.topCell;
  } else {
    activeTops = [topCells[0].name];
    activeCell = topCells[0].name;
  }

  // 顶点缓冲：默认使用 Float64Array 保留完整双精度（即使是大文件中的小单元也不掉精度）；仅当实际顶点数超 F64_MAX_NUMS 时自动降级 Float32 防止手机 OOM
  let cap = 1 << 16;
  let useF64 = true;
  let buf = new Float64Array(cap);
  let w = 0; // 已写入的数字个数
  const layerMap = Object.create(null);
  const layerList = [];

  let hasOrigin = false;
  let originX = 0;
  let originY = 0;
  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  let polyCount = 0;
  let truncated = false;
  let stopped = false;

  // 超预算兜底：第二遍统计各图元顶点数与面积，第三遍优先通过多边形顶点抽稀保形（不再强转包围盒方块）
  let scanMode = false;
  let sampleStride = 1;
  let shapeIndex = 0;
  let scanCount = 0;
  let scanVerts = 0;
  let sx0 = Infinity;
  let sy0 = Infinity;
  let sx1 = -Infinity;
  let sy1 = -Infinity;
  let totalPolys = 0;
  let scanAreas = null;
  let scanVertsList = null;
  let scanLayerCounts = null;
  let keepMask = null;
  let vertCap = 0; // >0 时硬上限（兜底兼容）
  let vertFloor = 0; // 比例抽稀保底顶点数：<= vertFloor 的图元原样保留不抽稀
  let vertRatio = 1; // <1 时对超出 vertFloor 的顶点数按比例分配，避免长波导被固定上限压扁

  // Visvalingam-Whyatt 几何保形抽稀复用缓冲（零 GC 抖动，flatten 结束时释放）
  let vwCap = 0;
  let vwPrev = null;
  let vwNext = null;
  let vwHeap = null;
  let vwPos = null;
  let vwCost = null;
  let vwRemoved = null;
  let vwPinned = null;
  let vwHashCap = 0;
  let vwHash = null;
  const ensureVw = (n) => {
    if (vwCap < n) {
      let nc = vwCap || 256;
      while (nc < n) nc *= 2;
      vwPrev = new Int32Array(nc);
      vwNext = new Int32Array(nc);
      vwHeap = new Int32Array(nc);
      vwPos = new Int32Array(nc);
      vwCost = new Float64Array(nc);
      vwRemoved = new Uint8Array(nc);
      vwPinned = new Uint8Array(nc);
      vwCap = nc;
    }
    const needHash = n * 2;
    if (vwHashCap < needHash) {
      let hc = vwHashCap || 512;
      while (hc < needHash) hc *= 2;
      vwHash = new Int32Array(hc);
      vwHashCap = hc;
    }
  };

  const maxNums = maxVerts * 2 + 16;
  const ensure = (need) => {
    if (buf && w + need <= cap) return;
    let nc = cap || 1 << 16;
    while (nc < w + need) {
      nc = nc < (1 << 20) ? nc * 2 : Math.ceil(nc * 1.5);
    }
    if (nc > maxNums) nc = Math.max(w + need, maxNums);
    if (useF64 && nc > F64_MAX_NUMS) {
      useF64 = false;
    }
    const nb = useF64 ? new Float64Array(nc) : new Float32Array(nc);
    if (buf && w > 0) nb.set(buf.subarray(0, w));
    buf = nb;
    cap = nc;
  };

  const getLayer = (layer, datatype) => {
    const key = layer + '/' + datatype;
    let bucket = layerMap[key];
    if (!bucket) {
      bucket = { key, layer, datatype, o: [], n: [], bb: [], verts: 0, count: 0, totalCount: 0 };
      layerMap[key] = bucket;
      layerList.push(bucket);
    }
    return bucket;
  };

  // 几何保形抽稀（带桥接锚点保护的闭合 Visvalingam-Whyatt 最小面积消元）：
  // 1) 强制锁定所有重复坐标点（多孔多边形的桥接入/出口，pinned=1，代价=Infinity），绝不拆散孔洞桥接；
  // 2) 按局部几何误差（0°~90° 用三角形面积，>90° 锐角/发夹折返单调递增防止塌陷）从小到大动态消元；
  // 3) 自动保留蛇形波导全部 U 型弯顶点与直弯拐点，绝不因下标跳采拉出跨弯斜向割线。
  const calcVertexCost = (pts, p, i, q) => {
    const ax = pts[p * 2];
    const ay = pts[p * 2 + 1];
    const bx = pts[i * 2];
    const by = pts[i * 2 + 1];
    const cx = pts[q * 2];
    const cy = pts[q * 2 + 1];
    const dx1 = bx - ax;
    const dy1 = by - ay;
    const dx2 = cx - bx;
    const dy2 = cy - by;
    const dot = dx1 * dx2 + dy1 * dy2;
    if (dot >= 0) {
      const a2 = Math.abs(dx1 * dy2 - dy1 * dx2);
      return a2 >= 0 ? a2 : 0;
    }
    const l1 = dx1 * dx1 + dy1 * dy1;
    const l2 = dx2 * dx2 + dy2 * dy2;
    const s = Math.sqrt(l1 * l2) - dot;
    return s >= 0 ? s : 0;
  };

  const pickSmartIndices = (pts, n, targetN) => {
    const minTarget = targetN < 3 ? 3 : targetN;
    if (minTarget >= n) return null;

    ensureVw(n);
    const prev = vwPrev;
    const next = vwNext;
    const heap = vwHeap;
    const pos = vwPos;
    const cost = vwCost;
    const removed = vwRemoved;
    const pinned = vwPinned;
    removed.fill(0, 0, n);
    pinned.fill(0, 0, n);

    // 第一遍：用零字符串数值开放寻址哈希识别重合顶点（多孔桥接锚点），全部锁定
    let hSize = 16;
    while (hSize < n * 2) hSize <<= 1;
    const hMask = hSize - 1;
    const hash = vwHash;
    hash.fill(-1, 0, hSize);
    let bridgeCount = 0;

    for (let i = 0; i < n; i++) {
      const x = pts[i * 2];
      const y = pts[i * 2 + 1];
      const hx = (x | 0) ^ ((x * 1024) | 0);
      const hy = (y | 0) ^ ((y * 1024) | 0);
      let hVal = Math.imul(hx, 0x9e3779b1) ^ Math.imul(hy, 0x85ebca6b);
      let slot = (hVal ^ (hVal >>> 16)) & hMask;
      while (true) {
        const prevIdx = hash[slot];
        if (prevIdx === -1) {
          hash[slot] = i;
          break;
        }
        if (pts[prevIdx * 2] === x && pts[prevIdx * 2 + 1] === y) {
          if (!pinned[prevIdx]) {
            pinned[prevIdx] = 1;
            bridgeCount++;
          }
          if (!pinned[i]) {
            pinned[i] = 1;
            bridgeCount++;
          }
          break;
        }
        slot = (slot + 1) & hMask;
      }
    }

    // 至少完整保留所有桥接锚点，避免拆断孔洞桥接边产生斜向蝴蝶结
    const effTarget = bridgeCount > minTarget ? bridgeCount : minTarget;
    if (effTarget >= n) return null;

    // 初始化双向循环链表与顶点消元代价
    for (let i = 0; i < n; i++) {
      const p = i === 0 ? n - 1 : i - 1;
      const q = i === n - 1 ? 0 : i + 1;
      prev[i] = p;
      next[i] = q;
      cost[i] = pinned[i] ? Infinity : calcVertexCost(pts, p, i, q);
      heap[i] = i;
      pos[i] = i;
    }

    let heapSize = n;
    const siftUp = (h) => {
      const v = heap[h];
      const cv = cost[v];
      while (h > 0) {
        const ph = (h - 1) >> 1;
        const pv = heap[ph];
        if (cost[pv] <= cv) break;
        heap[h] = pv;
        pos[pv] = h;
        h = ph;
      }
      heap[h] = v;
      pos[v] = h;
    };

    const siftDown = (h) => {
      const v = heap[h];
      const cv = cost[v];
      const half = heapSize >> 1;
      while (h < half) {
        let ch = (h << 1) + 1;
        let cvMin = cost[heap[ch]];
        const rh = ch + 1;
        if (rh < heapSize) {
          const rCost = cost[heap[rh]];
          if (rCost < cvMin) {
            ch = rh;
            cvMin = rCost;
          }
        }
        if (cv <= cvMin) break;
        const mv = heap[ch];
        heap[h] = mv;
        pos[mv] = h;
        h = ch;
      }
      heap[h] = v;
      pos[v] = h;
    };

    // O(n) 自底向上建小根堆
    for (let h = (heapSize >> 1) - 1; h >= 0; h--) {
      siftDown(h);
    }

    let alive = n;
    while (alive > effTarget && heapSize > 0) {
      const v = heap[0];
      if (!(cost[v] < Infinity)) break;
      heapSize--;
      pos[v] = -1;
      if (heapSize > 0) {
        const lastV = heap[heapSize];
        heap[0] = lastV;
        pos[lastV] = 0;
        siftDown(0);
      }
      removed[v] = 1;
      alive--;

      const p = prev[v];
      const q = next[v];
      next[p] = q;
      prev[q] = p;

      if (!pinned[p]) {
        cost[p] = calcVertexCost(pts, prev[p], p, q);
        const ph = pos[p];
        if (ph >= 0) {
          siftUp(ph);
          siftDown(pos[p]);
        }
      }
      if (!pinned[q] && q !== p) {
        cost[q] = calcVertexCost(pts, p, q, next[q]);
        const qh = pos[q];
        if (qh >= 0) {
          siftUp(qh);
          siftDown(pos[q]);
        }
      }
    }

    const out = new Int32Array(alive);
    let outPos = 0;
    for (let i = 0; i < n; i++) {
      if (!removed[i]) out[outPos++] = i;
    }
    return outPos === alive ? out : out.subarray(0, outPos);
  };

  const calcTargetVerts = (n) => {
    let t = n;
    if (vertRatio < 1 && n > vertFloor) {
      t = vertFloor + Math.floor((n - vertFloor) * vertRatio);
    }
    if (vertCap > 0 && t > vertCap) {
      t = vertCap;
    }
    return t < 3 ? 3 : t;
  };

  // 变换矩阵 [a,b,c,d,e,f]：x' = a*x + c*y + e ; y' = b*x + d*y + f
  const emitPoly = (pts, n, layer, datatype, m) => {
    if (n < 3) return;
    // GDS 常把首点重复在末尾
    if (pts[0] === pts[(n - 1) * 2] && pts[1] === pts[(n - 1) * 2 + 1]) n--;
    if (n < 3) return;

    const idxNow = shapeIndex++;
    if (!scanMode) {
      if (keepMask) {
        if (!keepMask[idxNow]) return;
      } else if (sampleStride > 1 && idxNow % sampleStride !== 0) {
        return;
      }
    }

    const outN = !scanMode ? calcTargetVerts(n) : n;

    if (!scanMode && w / 2 + outN > maxVerts) {
      truncated = true;
      stopped = true;
      return;
    }

    const a = m[0];
    const b = m[1];
    const c = m[2];
    const d = m[3];
    const e = m[4];
    const f = m[5];
    const identity = a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0;
    const startVert = w >> 1;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    if (scanMode) {
      for (let i = 0; i < n; i++) {
        const x = pts[i * 2];
        const y = pts[i * 2 + 1];
        const tx = identity ? x : a * x + c * y + e;
        const ty = identity ? y : b * x + d * y + f;
        if (tx < minX) minX = tx;
        if (tx > maxX) maxX = tx;
        if (ty < minY) minY = ty;
        if (ty > maxY) maxY = ty;
      }
      scanCount++;
      scanVerts += n;
      if (scanAreas) {
        scanAreas.push((maxX - minX) * (maxY - minY));
        scanVertsList.push(n);
      }
      if (scanLayerCounts) {
        const lkey = layer + '/' + datatype;
        let lc = scanLayerCounts[lkey];
        if (!lc) {
          lc = { layer, datatype, totalCount: 0 };
          scanLayerCounts[lkey] = lc;
        }
        lc.totalCount++;
      }
      if (minX < sx0) sx0 = minX;
      if (minY < sy0) sy0 = minY;
      if (maxX > sx1) sx1 = maxX;
      if (maxY > sy1) sy1 = maxY;
      return;
    }

    const indices = outN < n ? pickSmartIndices(pts, n, outN) : null;
    const emitN = indices ? indices.length : n;
    if (emitN < 3) return;
    if (emitN > outN && w / 2 + emitN > maxVerts) {
      truncated = true;
      stopped = true;
      return;
    }

    ensure(emitN * 2);
    const w0 = w;

    for (let j = 0; j < emitN; j++) {
      const i = indices ? indices[j] : j;
      const x = pts[i * 2];
      const y = pts[i * 2 + 1];
      const tx = identity ? x : a * x + c * y + e;
      const ty = identity ? y : b * x + d * y + f;
      if (!hasOrigin) {
        originX = tx;
        originY = ty;
        hasOrigin = true;
      }
      const lx = tx - originX;
      const ly = ty - originY;
      buf[w++] = lx;
      buf[w++] = ly;
      if (lx < minX) minX = lx;
      if (lx > maxX) maxX = lx;
      if (ly < minY) minY = ly;
      if (ly > maxY) maxY = ly;
    }

    // 统一独立多边形绕向（CCW，总有符号面积 >= 0）：
    // 修复同层镜像 SREF/AREF 图形重叠区在 nonzero 批量填充下被抵消挖空的几何错误，
    // 同时单个带桥接孔洞的多边形整体反转后仍保持外逆内顺，内部孔洞不受影响。
    let area2 = 0;
    let pxPrev = buf[w - 2];
    let pyPrev = buf[w - 1];
    for (let p = w0; p < w; p += 2) {
      const pxCur = buf[p];
      const pyCur = buf[p + 1];
      area2 += pxPrev * pyCur - pxCur * pyPrev;
      pxPrev = pxCur;
      pyPrev = pyCur;
    }
    if (area2 < 0) {
      for (let lo = w0, hi = w - 2; lo < hi; lo += 2, hi -= 2) {
        const vx = buf[lo];
        const vy = buf[lo + 1];
        buf[lo] = buf[hi];
        buf[lo + 1] = buf[hi + 1];
        buf[hi] = vx;
        buf[hi + 1] = vy;
      }
    }

    const bucket = getLayer(layer, datatype);
    bucket.o.push(startVert);
    bucket.n.push(emitN);
    bucket.bb.push(minX, minY, maxX, maxY);
    bucket.verts += emitN;
    bucket.count++;
    polyCount++;

    if (minX < bx0) bx0 = minX;
    if (minY < by0) by0 = minY;
    if (maxX > bx1) bx1 = maxX;
    if (maxY > by1) by1 = maxY;
  };

  // PATH 转成单个连续带状多边形（斜接/倒角转角，避免转角凸出小方块和内部接缝）
  // 规范：WIDTH < 0 表示绝对宽度，不受父级 SREF/AREF 放大率 MAG 影响（先变换中心线再按原始绝对宽度展开）
  const emitPath = (el, m) => {
    const raw = el.pts;
    const rawN = raw.length >> 1;
    if (rawN < 2) return;
    const layer = el.layer | 0;
    const datatype = el.datatype | 0;
    const rawWidth = el.width || 0;
    const absWidth = rawWidth < 0;
    let hw = Math.abs(rawWidth) / 2;
    if (!(hw > 0)) hw = 0.5;
    const pt = el.pathtype | 0;
    let bgnExt = 0;
    let endExt = 0;
    const isRound = pt === 1;
    if (pt === 2) {
      bgnExt = hw;
      endExt = hw;
    } else if (pt === 4) {
      bgnExt = el.bgnextn || 0;
      endExt = el.endextn || 0;
    }

    // 过滤连续重合点（绝对宽度路径先将中心线变换至世界坐标，再以未缩放绝对宽度展开）
    const px = [];
    const py = [];
    for (let i = 0; i < rawN; i++) {
      const rx = raw[i * 2];
      const ry = raw[i * 2 + 1];
      const x = absWidth ? m[0] * rx + m[2] * ry + m[4] : rx;
      const y = absWidth ? m[1] * rx + m[3] * ry + m[5] : ry;
      const prev = px.length - 1;
      if (prev >= 0 && Math.abs(x - px[prev]) < 1e-9 && Math.abs(y - py[prev]) < 1e-9) {
        continue;
      }
      px.push(x);
      py.push(y);
    }
    const cnt = px.length;
    if (cnt < 2) return;

    const segN = cnt - 1;
    const ux = new Float64Array(segN);
    const uy = new Float64Array(segN);
    const nx = new Float64Array(segN);
    const ny = new Float64Array(segN);
    for (let i = 0; i < segN; i++) {
      const dx = px[i + 1] - px[i];
      const dy = py[i + 1] - py[i];
      const len = Math.sqrt(dx * dx + dy * dy);
      ux[i] = dx / len;
      uy[i] = dy / len;
      nx[i] = -uy[i] * hw;
      ny[i] = ux[i] * hw;
    }

    const closed =
      cnt >= 4 &&
      Math.abs(px[0] - px[cnt - 1]) < 1e-6 &&
      Math.abs(py[0] - py[cnt - 1]) < 1e-6;

    const left = [];
    const right = [];
    const addJoin = (x, y, u1x, u1y, n1x, n1y, u2x, u2y, n2x, n2y) => {
      const denom = 1 + (u1x * u2x + u1y * u2y);
      if (denom > 0.5) {
        const mx = (n1x + n2x) / denom;
        const my = (n1y + n2y) / denom;
        left.push(x + mx, y + my);
        right.push(x - mx, y - my);
      } else {
        // 锐角折返（>= 120°）用倒角，避免尖刺过长
        left.push(x + n1x, y + n1y, x + n2x, y + n2y);
        right.push(x - n1x, y - n1y, x - n2x, y - n2y);
      }
    };

    const startArc = [];
    const endArc = [];

    if (closed) {
      addJoin(
        px[0],
        py[0],
        ux[segN - 1],
        uy[segN - 1],
        nx[segN - 1],
        ny[segN - 1],
        ux[0],
        uy[0],
        nx[0],
        ny[0]
      );
    } else if (isRound) {
      left.push(px[0] + nx[0], py[0] + ny[0]);
      right.push(px[0] - nx[0], py[0] - ny[0]);
      for (let k = 1; k < PATH_ROUND_SEGS; k++) {
        const th = (k / PATH_ROUND_SEGS) * Math.PI;
        const cth = Math.cos(th);
        const sth = Math.sin(th);
        startArc.push(
          px[0] - cth * nx[0] - sth * ux[0] * hw,
          py[0] - cth * ny[0] - sth * uy[0] * hw
        );
      }
    } else {
      const sx = px[0] - ux[0] * bgnExt;
      const sy = py[0] - uy[0] * bgnExt;
      left.push(sx + nx[0], sy + ny[0]);
      right.push(sx - nx[0], sy - ny[0]);
    }

    for (let i = 1; i < segN; i++) {
      addJoin(
        px[i],
        py[i],
        ux[i - 1],
        uy[i - 1],
        nx[i - 1],
        ny[i - 1],
        ux[i],
        uy[i],
        nx[i],
        ny[i]
      );
    }

    if (closed) {
      left.push(left[0], left[1]);
      right.push(right[0], right[1]);
    } else if (isRound) {
      left.push(px[segN] + nx[segN - 1], py[segN] + ny[segN - 1]);
      right.push(px[segN] - nx[segN - 1], py[segN] - ny[segN - 1]);
      for (let k = 1; k < PATH_ROUND_SEGS; k++) {
        const th = (k / PATH_ROUND_SEGS) * Math.PI;
        const cth = Math.cos(th);
        const sth = Math.sin(th);
        endArc.push(
          px[segN] + cth * nx[segN - 1] + sth * ux[segN - 1] * hw,
          py[segN] + cth * ny[segN - 1] + sth * uy[segN - 1] * hw
        );
      }
    } else {
      const ex = px[segN] + ux[segN - 1] * endExt;
      const ey = py[segN] + uy[segN - 1] * endExt;
      left.push(ex + nx[segN - 1], ey + ny[segN - 1]);
      right.push(ex - nx[segN - 1], ey - ny[segN - 1]);
    }

    const totalNums = left.length + endArc.length + right.length + startArc.length;
    const poly = new Float64Array(totalNums);
    let pOut = 0;
    for (let i = 0; i < left.length; i++) poly[pOut++] = left[i];
    for (let i = 0; i < endArc.length; i++) poly[pOut++] = endArc[i];
    for (let j = right.length - 2; j >= 0; j -= 2) {
      poly[pOut++] = right[j];
      poly[pOut++] = right[j + 1];
    }
    for (let i = 0; i < startArc.length; i++) poly[pOut++] = startArc[i];
    emitPoly(poly, totalNums >> 1, layer, datatype, absWidth ? identity : m);
  };

  const localMatrix = (el) => {
    const mag = el.mag > 0 ? el.mag : 1;
    const ang = ((el.angle || 0) * Math.PI) / 180;
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    if (el.refl) {
      return [mag * cs, mag * sn, mag * sn, -mag * cs, 0, 0];
    }
    return [mag * cs, mag * sn, -mag * sn, mag * cs, 0, 0];
  };

  // 合成 SREF/AREF 变换矩阵：完整支持 GDSII STRANS 的镜像(bit0)、绝对倍率(bit13)与绝对角度(bit14)
  // 放置坐标 (tx, ty) 始终在父单元坐标系中由父矩阵 pm 变换；absMag/absAngle 覆盖子单元的累积倍率/角度
  const composeRefMatrix = (pm, el, tx, ty) => {
    const ex = pm[0] * tx + pm[2] * ty + pm[4];
    const ey = pm[1] * tx + pm[3] * ty + pm[5];
    if (!el.absMag && !el.absAngle) {
      const lm = localMatrix(el);
      return [
        pm[0] * lm[0] + pm[2] * lm[1],
        pm[1] * lm[0] + pm[3] * lm[1],
        pm[0] * lm[2] + pm[2] * lm[3],
        pm[1] * lm[2] + pm[3] * lm[3],
        ex,
        ey,
      ];
    }
    const pMag = Math.hypot(pm[0], pm[1]) || 1;
    const pAng = Math.atan2(pm[1], pm[0]);
    const pRefl = pm[0] * pm[3] - pm[1] * pm[2] < 0;
    const elMag = el.mag > 0 ? el.mag : 1;
    const elAng = ((el.angle || 0) * Math.PI) / 180;
    const elRefl = !!el.refl;

    const effMag = el.absMag ? elMag : pMag * elMag;
    const effRefl = pRefl !== elRefl;
    const effAng = el.absAngle ? elAng : pAng + (pRefl ? -elAng : elAng);
    const cs = Math.cos(effAng);
    const sn = Math.sin(effAng);
    if (effRefl) {
      return [effMag * cs, effMag * sn, effMag * sn, -effMag * cs, ex, ey];
    }
    return [effMag * cs, effMag * sn, -effMag * sn, effMag * cs, ex, ey];
  };

  const identity = [1, 0, 0, 1, 0, 0];
  let maxDepthHit = 0;
  let skippedDepthCells = Object.create(null);
  let missingRefHit = 0;
  let skippedMissingCells = Object.create(null);
  let cycleRefHit = 0;
  let skippedCycleCells = Object.create(null);

  // 显式栈遍历层级引用（含 O(depth) AREF 游标帧）：避免深层单元爆栈、避免巨型阵列占用临时栈内存，并完整记录超深/缺失/循环引用
  const walk = (rootCellName, rootM) => {
    const activeSet = Object.create(null);
    const frames = [];
    const rootCell = cells[rootCellName];
    if (!rootCell) return;
    frames.push({ kind: 'cell', cellName: rootCellName, els: rootCell.elements, idx: 0, m: rootM, depth: 0 });
    activeSet[rootCellName] = 1;

    while (frames.length > 0 && !stopped) {
      const fr = frames[frames.length - 1];
      if (fr.kind === 'aref') {
        if (fr.cc >= fr.cols) {
          frames.pop();
          continue;
        }
        const tx = fr.ox + fr.cvx * fr.cc + fr.rvx * fr.rr;
        const ty = fr.oy + fr.cvy * fr.cc + fr.rvy * fr.rr;
        fr.rr++;
        if (fr.rr >= fr.rows) {
          fr.rr = 0;
          fr.cc++;
        }
        const pm = fr.pm;
        const lin = fr.lin;
        const childM = [
          lin[0],
          lin[1],
          lin[2],
          lin[3],
          pm[0] * tx + pm[2] * ty + pm[4],
          pm[1] * tx + pm[3] * ty + pm[5],
        ];
        activeSet[fr.sname] = 1;
        frames.push({
          kind: 'cell',
          cellName: fr.sname,
          els: fr.childEls,
          idx: 0,
          m: childM,
          depth: fr.nextDepth,
        });
        continue;
      }

      if (fr.idx >= fr.els.length) {
        delete activeSet[fr.cellName];
        frames.pop();
        continue;
      }
      const el = fr.els[fr.idx++];
      if (el.kind === 'poly') {
        emitPoly(el.pts, el.pts.length >> 1, el.layer | 0, el.datatype | 0, fr.m);
      } else if (el.kind === 'path') {
        emitPath(el, fr.m);
      } else if (el.kind === 'sref') {
        const nextDepth = fr.depth + 1;
        if (nextDepth > MAX_DEPTH) {
          maxDepthHit++;
          skippedDepthCells[el.sname] = 1;
          continue;
        }
        const child = cells[el.sname];
        if (!child) {
          missingRefHit++;
          skippedMissingCells[el.sname] = 1;
          continue;
        }
        if (activeSet[el.sname]) {
          cycleRefHit++;
          skippedCycleCells[el.sname] = 1;
          continue;
        }
        activeSet[el.sname] = 1;
        frames.push({
          kind: 'cell',
          cellName: el.sname,
          els: child.elements,
          idx: 0,
          m: composeRefMatrix(fr.m, el, el.pts[0], el.pts[1]),
          depth: nextDepth,
        });
      } else if (el.kind === 'aref') {
        const nextDepth = fr.depth + 1;
        if (nextDepth > MAX_DEPTH) {
          maxDepthHit++;
          skippedDepthCells[el.sname] = 1;
          continue;
        }
        const child = cells[el.sname];
        if (!child) {
          missingRefHit++;
          skippedMissingCells[el.sname] = 1;
          continue;
        }
        if (activeSet[el.sname]) {
          cycleRefHit++;
          skippedCycleCells[el.sname] = 1;
          continue;
        }
        const lin = composeRefMatrix(fr.m, el, 0, 0);
        const cols = Math.max(1, el.cols | 0);
        const rows = Math.max(1, el.rows | 0);
        const ox = el.pts[0];
        const oy = el.pts[1];
        frames.push({
          kind: 'aref',
          sname: el.sname,
          childEls: child.elements,
          pm: fr.m,
          lin,
          cols,
          rows,
          cc: 0,
          rr: 0,
          ox,
          oy,
          cvx: (el.pts[2] - ox) / cols,
          cvy: (el.pts[3] - oy) / cols,
          rvx: (el.pts[4] - ox) / rows,
          rvy: (el.pts[5] - oy) / rows,
          nextDepth,
        });
      }
    }
  };

  const runPass = () => {
    stopped = false;
    shapeIndex = 0;
    maxDepthHit = 0;
    skippedDepthCells = Object.create(null);
    missingRefHit = 0;
    skippedMissingCells = Object.create(null);
    cycleRefHit = 0;
    skippedCycleCells = Object.create(null);
    for (let i = 0; i < activeTops.length; i++) {
      walk(activeTops[i], identity);
    }
  };

  const resetOutput = () => {
    w = 0;
    polyCount = 0;
    truncated = false;
    bx0 = Infinity;
    by0 = Infinity;
    bx1 = -Infinity;
    by1 = -Infinity;
    for (let i = 0; i < layerList.length; i++) delete layerMap[layerList[i].key];
    layerList.length = 0;
  };

  // 按图元复杂度比例分配顶点预算：
  // 1) 顶点数 <= floor 的简单多边形（矩形/光栅齿/小焊盘）原样保留零抽稀；
  // 2) 超出 floor 的部分按比例 ratio 分配剩余预算，确保长蛇形波导按自身复杂度拿到充足顶点，
  //    而不是与短圆弧共享同一个极小固定上限。
  const computeVertBudget = (vertsArr, mask, stride, budget) => {
    let sumAll = 0;
    for (let i = 0; i < vertsArr.length; i++) {
      if (mask) {
        if (!mask[i]) continue;
      } else if (stride > 1 && i % stride !== 0) {
        continue;
      }
      sumAll += vertsArr[i];
    }
    if (sumAll <= budget) return { floor: 0, ratio: 1 };

    const sumWithFloor = (f) => {
      let s = 0;
      for (let i = 0; i < vertsArr.length; i++) {
        if (mask) {
          if (!mask[i]) continue;
        } else if (stride > 1 && i % stride !== 0) {
          continue;
        }
        const v = vertsArr[i];
        s += v > f ? f : v;
      }
      return s;
    };

    // 优先保证至少 35% 预算用于复杂多边形的比例分配，同时尽可能让中小型图元零抽稀跳过
    const floorCandidates = [32, 24, 16, 12, 8, 4];
    let floor = 0;
    let sumFloor = 0;
    for (let c = 0; c < floorCandidates.length; c++) {
      const cand = floorCandidates[c];
      const sf = sumWithFloor(cand);
      if (sf <= budget * 0.65) {
        floor = cand;
        sumFloor = sf;
        break;
      }
    }

    if (!floor) {
      // 极高密度图元：二分寻找不超过 budget 的最大保底顶点数 [4..16]
      let lo = 4;
      let hi = 16;
      let bestF = 4;
      let bestSum = sumWithFloor(4);
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const sf = sumWithFloor(mid);
        if (sf <= budget) {
          bestF = mid;
          bestSum = sf;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      floor = bestF;
      sumFloor = bestSum;
    }

    const excess = sumAll - sumFloor;
    const rem = Math.max(0, budget - sumFloor);
    const ratio = excess > 0 ? Math.min(1, rem / excess) : 1;
    return { floor, ratio };
  };

  runPass();

  if (!polyCount && !truncated) {
    throw new Error('版图里没有可显示的图形（可能是纯文本或空 cell）');
  }

  totalPolys = polyCount;

  if (truncated) {
    // 扫描前先释放第一遍占用的顶点缓冲，避免大文件在 iOS 上同时持有 buf 与扫描数组导致峰值内存翻倍
    resetOutput();
    buf = null;
    cap = 0;

    // 第二遍：完整扫描，拿到真实包围盒、各层原始图形总数、图形顶点数/面积（不写顶点）
    scanMode = true;
    scanCount = 0;
    scanVerts = 0;
    scanAreas = [];
    scanVertsList = [];
    scanLayerCounts = Object.create(null);
    sx0 = Infinity;
    sy0 = Infinity;
    sx1 = -Infinity;
    sy1 = -Infinity;
    runPass();
    scanMode = false;

    if (scanCount) {
      totalPolys = scanCount;
      // 用真实包围盒中心作为相对原点，最大化 Float32 精度
      originX = (sx0 + sx1) * 0.5;
      originY = (sy0 + sy1) * 0.5;
      hasOrigin = true;

      const targetBudget = Math.max(16, Math.floor(maxVerts * 0.96));

      if (scanCount * 4 <= targetBudget) {
        // 所有图元都能放进预算：100% 保留图元，按复杂度比例分配顶点数并用几何保形抽稀
        keepMask = null;
        vertCap = 0;
        const vb = computeVertBudget(scanVertsList, null, 1, targetBudget);
        vertFloor = vb.floor;
        vertRatio = vb.ratio;
      } else {
        // 图元数量本身超上限（百万级阵列）：按面积降序保留主要图元，并为大面积复杂多边形预留基本轮廓预算
        const byArea = new Array(scanCount);
        for (let i = 0; i < scanCount; i++) byArea[i] = i;
        byArea.sort((a, b) => scanAreas[b] - scanAreas[a]);

        keepMask = new Uint8Array(scanCount);
        let accEst = 0;
        for (let k = 0; k < scanCount; k++) {
          const idx = byArea[k];
          const v = scanVertsList[idx];
          const est = v > 32 ? 32 : v;
          if (accEst + est > targetBudget && k > 0) {
            // 若已放不下 32 顶点预估，但当前是小图元（如 4 顶点矩形）仍可塞入剩余预算
            if (accEst + (v > 4 ? 4 : v) > targetBudget) break;
            accEst += v > 4 ? 4 : v;
          } else {
            accEst += est;
          }
          keepMask[idx] = 1;
        }
        vertCap = 0;
        const vb = computeVertBudget(scanVertsList, keepMask, 1, targetBudget);
        vertFloor = vb.floor;
        vertRatio = vb.ratio;
      }

      resetOutput();
      runPass();

      if (truncated) {
        // 若因多孔桥接锚点额外开销触发预算溢出，先收紧比例预算重试（不丢图元、不硬压到 16 顶点）
        const tightBudget = Math.max(16, Math.floor(targetBudget * 0.72));
        const vb2 = computeVertBudget(scanVertsList, keepMask, 1, tightBudget);
        vertFloor = vb2.floor;
        vertRatio = vb2.ratio;
        resetOutput();
        runPass();
      }

      if (truncated) {
        // 极端兜底：退回等步长采样，同时仍按比例保留长波导几何轮廓
        keepMask = null;
        vertCap = 0;
        sampleStride = Math.max(2, Math.ceil((scanCount * 16) / targetBudget));
        const vb3 = computeVertBudget(scanVertsList, null, sampleStride, Math.floor(targetBudget * 0.85));
        vertFloor = vb3.floor;
        vertRatio = vb3.ratio;
        resetOutput();
        runPass();
        if (truncated) {
          sampleStride = Math.max(2, sampleStride * 2);
          const vb4 = computeVertBudget(scanVertsList, null, sampleStride, Math.floor(targetBudget * 0.75));
          vertFloor = vb4.floor;
          vertRatio = vb4.ratio;
          resetOutput();
          runPass();
        }
      }

      if (scanCount && polyCount) {
        bx0 = sx0 - originX;
        by0 = sy0 - originY;
        bx1 = sx1 - originX;
        by1 = sy1 - originY;
      }
    }
  }

  // 采样模式下补回全部原始图层清单与各层总图形数，避免整层被静默删掉
  if (scanLayerCounts) {
    const lcKeys = Object.keys(scanLayerCounts);
    for (let i = 0; i < lcKeys.length; i++) {
      const info = scanLayerCounts[lcKeys[i]];
      const bucket = getLayer(info.layer, info.datatype);
      bucket.totalCount = info.totalCount;
    }
  }
  for (let i = 0; i < layerList.length; i++) {
    if (!layerList[i].totalCount) layerList[i].totalCount = layerList[i].count;
  }

  layerList.sort((pa, pb) => pa.layer - pb.layer || pa.datatype - pb.datatype);

  // 将普通 JS 数组转为 TypedArray，显著降低内存占用并加快视口遍历
  for (let i = 0; i < layerList.length; i++) {
    const L = layerList[i];
    L.o = new Uint32Array(L.o);
    L.n = new Uint32Array(L.n);
    L.bb = useF64 ? new Float64Array(L.bb) : new Float32Array(L.bb);
  }

  // 裁剪冗余尾缓冲，释放大文件展平产生的峰值内存
  const finalCoords = !buf
    ? new Float32Array(0)
    : w < cap * 0.7
      ? buf.slice(0, w)
      : buf.subarray(0, w);
  const sampledFlag = keepMask !== null || sampleStride > 1 || vertRatio < 1 || vertCap > 0;
  const integrity = lib.integrity || { incomplete: false, reasons: [] };
  scanAreas = null;
  scanVertsList = null;
  scanLayerCounts = null;
  keepMask = null;
  vwPrev = null;
  vwNext = null;
  vwHeap = null;
  vwPos = null;
  vwCost = null;
  vwRemoved = null;
  vwPinned = null;
  vwHash = null;

  return {
    libname: lib.libname,
    cells: names.length,
    topCell: activeCell === '__ALL__' ? activeTops.join(', ') : activeCell,
    activeCell,
    topCells,
    allCells,
    cellTree,
    incomplete: !!integrity.incomplete,
    incompleteReasons: integrity.reasons || [],
    highPrecision: useF64,
    dbUnitUm: (lib.units[1] || 1e-9) * 1e6,
    origin: { x: originX, y: originY },
    coords: finalCoords,
    layers: layerList,
    bbox: { x0: bx0, y0: by0, x1: bx1, y1: by1 },
    stats: {
      polys: polyCount,
      totalPolys: totalPolys || polyCount,
      verts: w >> 1,
      texts: lib.textCount,
      truncated,
      sampled: sampledFlag,
      maxDepthHit,
      skippedDepthCells: Object.keys(skippedDepthCells),
      missingRefHit,
      skippedMissingCells: Object.keys(skippedMissingCells),
      cycleRefHit,
      skippedCycleCells: Object.keys(skippedCycleCells),
      hierarchyIncomplete: maxDepthHit > 0 || missingRefHit > 0 || cycleRefHit > 0,
      bytes: lib.bytes,
      elapsedMs: Date.now() - t0,
    },
  };
}

function loadGds(input, options) {
  const lib = parseLibrary(input);
  const scene = flatten(lib, options);
  lib.cells = null;
  return scene;
}

async function loadGdsStream(readChunks, options) {
  const parser = createStreamParser();
  await readChunks((u8) => parser.feed(u8));
  const lib = parser.finish();
  if (options && typeof options.onBeforeFlatten === 'function') {
    options.onBeforeFlatten(lib);
    await new Promise((r) => setTimeout(r, 0));
  }
  const scene = flatten(lib, options);
  lib.cells = null;
  return scene;
}

module.exports = {
  loadGds,
  loadGdsStream,
  createStreamParser,
  parseLibrary,
  flatten,
};
