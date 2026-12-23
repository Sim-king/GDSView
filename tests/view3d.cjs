/**
 * 3D 立体示意图（Three.js 独立分包）综合自动化测试
 * 运行方式：node tests/view3d.cjs
 *
 * 覆盖：
 * T1:  earcut 凹多边形/L形三角剖分面积守恒
 * T2:  demo-gds 生成 7 层 SOI 微环调制器并经 utils/gds.js 完整解析
 * T3:  stackup 4 套预设（标注参考假设）、显式 layerMap、参数夹紧与 Z/爆炸变换
 * T4:  mesh-builder 矩形快路径 + 凹多边形挤出 + 法线外指 + Uint16 分块 + 多边形预算抽稀
 * T5:  orbit-camera 单指旋转、阻尼惯性、双指缩放/平移、俯仰限幅与预设视角
 * T6:  scene3d 控制器接入真实 threejs-miniprogram (r108) 完成装载、更新与 dispose
 * T7:  view3d 页面基础端到端流程（示例、大文件提醒取消/继续、切 Cell、聊天导入、卸载释放）
 * T8:  [Dot P1 #1] 内置微环显式材质/Z 精确映射 + 3D 电学连通性（含 Via1/Via2 无间隙、无旁路短接、与波导绝缘）
 * T9:  [Dot P1 #2] 缺失子单元 / 循环引用 / 超深跳过独立上报 sourceIncomplete，与抽稀分离，存图弹窗提醒
 * T10: [Dot P2 #3] TOP→SUB→TOP 切 Cell 及子 Cell 保存后重开，文件级按 Layer/Datatype 完整保留层叠设置
 * T11: [Dot P2 #4] maxTriangles 严格硬上限（300 顶点圆单图越限简化、最后一图越限跳过、极小预算跳过）
 * T12: [Dot R2 P2] TOP(1/0,2/0)→SUB(2/0)→TOP 未编辑且仅点显隐/透明度时，2/0 保持全文件稳定 Z₀ 与角色不被改写
 * T13: [Dot R2 P3] 显隐/透明度与工艺假设标记分离，修改几何后重进合并重算 stackupAssumed 前后一致
 * T14: [Dot R3 P2] 重复点击当前预设短路无副作用；切换不同预设遇手动工艺改动时先弹窗确认（取消保留、确认重置并留显隐）
 * T15: [Dot R4 P2+P3] 微信 showModal 4 字按钮规范校验 + fail 降级提示 + 内置示例换模板保留显隐与透明度
 * T16: stackup-rules JSON/CSV 解析、往返无损导出、二进制/超限安全拒绝
 * T17: 微信导入工艺规则全流程（部分/全命中 assumed 判定、子 Cell 导入整文件生效、覆盖确认取消/确认、切内置模板保护）
 * T18: 自定义工艺模板跨文件复用、重复点击短路、删除确认与复制规则 JSON
 * T19: [Dot R5 P2-1] 部分规则按层合并保留未命中层的已调参数（2/0 保持 12/2.7）；全文件 0 命中不应用不改写当前版图
 * T20: [Dot R5 P2-2] 同名不同内容模板按指纹并存不互覆盖；旧版版图点击新版同名模板确认后正常更新生效
 * T21: [Dot R5 P2-3] 复制参考模板 JSON 再导入保留 assumed=true；单缺字段保留参考；非法单位如 220nm 拒绝不静默回落
 * T22: [Dot R5 P2-4] 本机存储写入失败时如实报告失败，绝不报「规则已保存」或「0 层命中」
 * T23: [Dot R6 P2-1] 手调 Z₀ 后局部导入显式 assumed=true 的厚度，保留 Z₀=7/厚=0.31 且重开与复制再导入均保持 assumed=true
 * T24: [Dot R6 P2-2] 严格整数 Layer/Datatype 与物理范围校验：拒绝 2.5/0oops、厚度 0.008、Z₀=250 等越界/非整数输入
 * T25: [Dot R6 P2-3] 内置示例导入不含衬底或仅含单字段衬底的局部规则时，按字段保留既有衬底厚度/颜色/透明度
 * T26: [Dot R6 P3] 内置示例仅导入 1/0 时规则栏按本次输入键准确显示「已命中 1/7 层」，不把保留旧层算作本次命中
 * T27: [Dot R7 P2] 单字段编辑绝不隐式确认另一字段；z0Assumed/thickAssumed 完整经由 JSON 导出、解析、指纹与重开往返保真（双方向）
 * T28: [Dot R7 P3] z1-z0 十进制边界精度（0.28→0.30=0.02 与 0.30→50.30=50 合法通过；0.0199 与 50.0001 真实越界拒绝）
 * T29: [审查 #1 高优] getStorageSync 读抛错或数据损坏时中止整表回写（写入次数=0），恢复后其他文件与模板完好无损
 * T30: [审查 #2 中优] 单数字 key 与显式 datatype 联合解析（2 + 7 -> 2/7），复合 key 与单列冲突拒绝并指出行号
 * T31: [审查 #3 中优] 重复层定义冲突绝不静默覆盖（报告冲突行与字段并弹窗确认），完全一致记录安全去重
 * T32: [审查 #4 中优] 手动层厚与衬底显隐保存失败给出合并提示与重试入口，恢复存储后重试可完整落盘
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const gds = require(path.join(ROOT, 'utils/gds'));
const layersUtil = require(path.join(ROOT, 'utils/layers'));

const { earcut } = require(path.join(ROOT, 'subpackages/view3d/utils/earcut'));
const stackupUtil = require(path.join(ROOT, 'subpackages/view3d/utils/stackup'));
const stackupRules = require(path.join(ROOT, 'subpackages/view3d/utils/stackup-rules'));
const meshBuilder = require(path.join(ROOT, 'subpackages/view3d/utils/mesh-builder'));
const { createOrbitCamera, MIN_PHI, MAX_PHI, MIN_RADIUS, MAX_RADIUS } = require(
  path.join(ROOT, 'subpackages/view3d/utils/orbit-camera')
);
const { createDemoRingModulatorGds, DEMO_SOI_LAYER_MAP } = require(
  path.join(ROOT, 'subpackages/view3d/utils/demo-gds')
);
const { createScene3DController } = require(path.join(ROOT, 'subpackages/view3d/utils/scene3d'));
const { createScopedThreejs } = require(path.join(ROOT, 'subpackages/view3d/lib/threejs-miniprogram'));

function triArea2D(ring, tris) {
  let sum = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i] * 2;
    const b = tris[i + 1] * 2;
    const c = tris[i + 2] * 2;
    const cross =
      (ring[b] - ring[a]) * (ring[c + 1] - ring[a + 1]) -
      (ring[b + 1] - ring[a + 1]) * (ring[c] - ring[a]);
    sum += Math.abs(cross) * 0.5;
  }
  return sum;
}

// 构造支持 BOUNDARY 与 SREF 的自定义 GDSII 二进制
function buildCustomGds(cellDefs) {
  function encodeReal8(val) {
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

  const recs = [];
  recs.push(recInt16(0x0002, [600]));
  recs.push(recInt16(0x0102, [2026, 12, 6, 0, 0, 0, 2026, 12, 6, 0, 0, 0]));
  recs.push(recStr(0x0206, 'TEST3D'));
  const units = new Uint8Array(16);
  units.set(encodeReal8(1e-3), 0);
  units.set(encodeReal8(1e-9), 8);
  recs.push(makeRec(0x0305, units));

  for (let c = 0; c < cellDefs.length; c++) {
    const cell = cellDefs[c];
    recs.push(recInt16(0x0502, [2026, 12, 6, 0, 0, 0, 2026, 12, 6, 0, 0, 0]));
    recs.push(recStr(0x0606, cell.name));
    const polys = cell.polys || [];
    for (let p = 0; p < polys.length; p++) {
      const poly = polys[p];
      const xy = [];
      for (let i = 0; i < poly.pts.length; i++) xy.push(Math.round(poly.pts[i] * 1000));
      xy.push(xy[0], xy[1]);
      recs.push(makeRec(0x0800));
      recs.push(recInt16(0x0d02, [poly.layer]));
      recs.push(recInt16(0x0e02, [poly.dt || 0]));
      recs.push(recXY(xy));
      recs.push(makeRec(0x1100));
    }
    const srefs = cell.srefs || [];
    for (let s = 0; s < srefs.length; s++) {
      const ref = srefs[s];
      recs.push(makeRec(0x0a00)); // SREF
      recs.push(recStr(0x1206, ref.sname)); // SNAME
      recs.push(recXY([Math.round((ref.x || 0) * 1000), Math.round((ref.y || 0) * 1000)]));
      recs.push(makeRec(0x1100)); // ENDEL
    }
    recs.push(makeRec(0x0700));
  }
  recs.push(makeRec(0x0400));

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

// 启动一个独立的模拟 view3d Page 实例（用于多组页面回归测试）
function mountMockView3dPage(opts) {
  const o = opts || {};
  const storage = o.storage || Object.create(null);
  const virtualFiles = o.virtualFiles || Object.create(null);
  const virtualTextFiles = o.virtualTextFiles || Object.create(null);
  const modalCalls = [];
  const toastCalls = [];
  const exportCalls = [];
  const clipboardCalls = [];
  let modalNextConfirm = !!o.modalNextConfirm;
  let modalShouldFail = false;
  let storageReadShouldFail = false;
  let storageReadFailRemaining = 0;
  let storageReadCount = 0;
  let storageWriteShouldFail = false;
  let storageWriteCount = 0;
  let nextChatPicked = o.chatPicked || { name: 'big_chip.gds', path: '/tmp/big.gds', size: 5 * 1024 * 1024 };

  global.wx = {
    env: { USER_DATA_PATH: '/user' },
    getStorageSync(k) {
      storageReadCount++;
      if (storageReadShouldFail) {
        throw new Error('getStorageSync:fail io error');
      }
      if (storageReadFailRemaining > 0) {
        storageReadFailRemaining--;
        throw new Error('getStorageSync:fail transient io error');
      }
      const v = storage[k];
      return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    },
    setStorageSync(k, v) {
      storageWriteCount++;
      if (storageWriteShouldFail) {
        throw new Error('setStorageSync:fail quota exceeded');
      }
      storage[k] = JSON.parse(JSON.stringify(v));
    },
    getSystemInfoSync() {
      return { windowWidth: 375, windowHeight: 667, pixelRatio: 2 };
    },
    showToast(cfg) {
      toastCalls.push(cfg);
    },
    setClipboardData(cfg) {
      clipboardCalls.push(cfg);
      if (cfg && cfg.success) cfg.success({});
    },
    showModal(cfg) {
      modalCalls.push(cfg);
      const confirmLen = cfg && cfg.confirmText ? Array.from(String(cfg.confirmText)).length : 0;
      const cancelLen = cfg && cfg.cancelText ? Array.from(String(cfg.cancelText)).length : 0;
      if (modalShouldFail || confirmLen > 4 || cancelLen > 4) {
        if (cfg && cfg.fail) {
          cfg.fail({ errMsg: 'showModal:fail button text exceeds 4 chars or failed' });
        }
        return;
      }
      if (cfg && cfg.success) cfg.success({ confirm: modalNextConfirm });
    },
    chooseMessageFile(cfg) {
      cfg.success({
        tempFiles: nextChatPicked ? [nextChatPicked] : [],
      });
    },
    canvasToTempFilePath(cfg) {
      exportCalls.push(cfg);
      if (cfg && cfg.success) cfg.success({ tempFilePath: '/tmp/export.png' });
    },
    saveImageToPhotosAlbum(cfg) {
      if (cfg && cfg.success) cfg.success({});
    },
    getFileSystemManager() {
      return {
        accessSync() {},
        mkdirSync() {},
        copyFileSync() {},
        readFile(cfg) {
          if (cfg && cfg.encoding === 'utf8') {
            if (Object.prototype.hasOwnProperty.call(virtualTextFiles, cfg.filePath)) {
              cfg.success({ data: virtualTextFiles[cfg.filePath] });
            } else {
              cfg.fail({ errMsg: 'readFile:fail no such text file' });
            }
            return;
          }
          const buf = virtualFiles[cfg.filePath] || o.defaultFileBuf;
          const pos = cfg.position || 0;
          const len = Math.min(cfg.length || buf.length, buf.length - pos);
          const slice = buf.slice(pos, pos + len);
          cfg.success({ data: slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) });
        },
      };
    },
    createSelectorQuery() {
      const fakeCanvas = {
        width: 375,
        height: 500,
        style: {},
        addEventListener() {},
        removeEventListener() {},
        requestAnimationFrame(cb) {
          return setTimeout(cb, 0);
        },
        cancelAnimationFrame(id) {
          clearTimeout(id);
        },
      };
      return {
        in() {
          return this;
        },
        select() {
          return this;
        },
        fields() {
          return this;
        },
        exec(cb) {
          cb([{ node: fakeCanvas, width: 375, height: 500 }]);
        },
      };
    },
  };

  const threeModPath = require.resolve(path.join(ROOT, 'subpackages/view3d/lib/threejs-miniprogram'));
  const origThreeExports = require(threeModPath);
  require.cache[threeModPath].exports = {
    createScopedThreejs(canvas) {
      const real = origThreeExports.createScopedThreejs(canvas);
      return Object.assign({}, real, {
        WebGLRenderer: function MockRenderer() {
          this.localClippingEnabled = false;
          this.setPixelRatio = () => {};
          this.setSize = () => {};
          this.setClearColor = () => {};
          this.render = () => {};
          this.dispose = () => {};
        },
      });
    },
  };

  let pageDef = null;
  global.Page = (def) => {
    pageDef = def;
  };
  const view3dPagePath = path.join(ROOT, 'subpackages/view3d/pages/view3d/view3d.js');
  delete require.cache[require.resolve(view3dPagePath)];
  require(view3dPagePath);

  const inst = Object.assign({}, pageDef);
  inst.data = JSON.parse(JSON.stringify(pageDef.data));
  inst.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (typeof cb === 'function') cb();
  };

  return {
    inst,
    storage,
    modalCalls,
    toastCalls,
    exportCalls,
    clipboardCalls,
    virtualTextFiles,
    setChatPicked(p) {
      nextChatPicked = p;
    },
    setModalConfirm(v) {
      modalNextConfirm = !!v;
    },
    setModalShouldFail(v) {
      modalShouldFail = !!v;
    },
    setStorageReadFail(v) {
      storageReadShouldFail = !!v;
    },
    setStorageReadFailCount(n) {
      storageReadFailRemaining = Math.max(0, Number(n) || 0);
    },
    getStorageReadCount() {
      return storageReadCount;
    },
    resetStorageReadCount() {
      storageReadCount = 0;
    },
    setStorageWriteFail(v) {
      storageWriteShouldFail = !!v;
    },
    getStorageWriteCount() {
      return storageWriteCount;
    },
    resetStorageWriteCount() {
      storageWriteCount = 0;
    },
    teardown() {
      inst.onUnload();
      require.cache[threeModPath].exports = origThreeExports;
      delete global.wx;
      delete global.Page;
    },
  };
}

// 2D 射线法点在多边形内 + 线段相交，用于 T8 精确 3D 导电路径连通性校验
function segsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const ccw = (p1x, p1y, p2x, p2y, p3x, p3y) =>
    (p3y - p1y) * (p2x - p1x) - (p2y - p1y) * (p3x - p1x);
  const d1 = ccw(ax, ay, bx, by, cx, cy);
  const d2 = ccw(ax, ay, bx, by, dx, dy);
  const d3 = ccw(cx, cy, dx, dy, ax, ay);
  const d4 = ccw(cx, cy, dx, dy, bx, by);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  return false;
}

function pointInPoly2D(px, py, pts) {
  let inside = false;
  const n = pts.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i * 2], yi = pts[i * 2 + 1];
    const xj = pts[j * 2], yj = pts[j * 2 + 1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function polysOverlap2D(a, b) {
  if (a.bb.x1 < b.bb.x0 - 1e-6 || b.bb.x1 < a.bb.x0 - 1e-6 || a.bb.y1 < b.bb.y0 - 1e-6 || b.bb.y1 < a.bb.y0 - 1e-6) {
    return false;
  }
  const na = a.pts.length >> 1;
  const nb = b.pts.length >> 1;
  for (let i = 0; i < na; i++) {
    if (pointInPoly2D(a.pts[i * 2], a.pts[i * 2 + 1], b.pts)) return true;
  }
  for (let i = 0; i < nb; i++) {
    if (pointInPoly2D(b.pts[i * 2], b.pts[i * 2 + 1], a.pts)) return true;
  }
  for (let i = 0; i < na; i++) {
    const i2 = (i + 1) % na;
    for (let j = 0; j < nb; j++) {
      const j2 = (j + 1) % nb;
      if (
        segsIntersect(
          a.pts[i * 2], a.pts[i * 2 + 1], a.pts[i2 * 2], a.pts[i2 * 2 + 1],
          b.pts[j * 2], b.pts[j * 2 + 1], b.pts[j2 * 2], b.pts[j2 * 2 + 1]
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function solidsTouch3D(a, b) {
  // Z 区间接触或重叠（含共享上下界面 |zTop_a - zBot_b| <= 1e-6）
  const zTouch = a.z1 >= b.z0 - 1e-6 && b.z1 >= a.z0 - 1e-6;
  if (!zTouch) return false;
  return polysOverlap2D(a, b);
}

const results = [];
async function runCase(name, fn) {
  await fn();
  results.push(name);
  console.log('[PASS]', name);
}

async function main() {
  // T1: earcut 凹 L 形多边形三角剖分面积守恒
  await runCase('T1 earcut concave L-shape triangulation preserves exact area', async () => {
    const lShape = [0, 0, 10, 0, 10, 4, 4, 4, 4, 10, 0, 10];
    const tris = earcut(lShape, null, 2);
    assert.strictEqual(tris.length, 4 * 3);
    const area = triArea2D(lShape, tris);
    assert(Math.abs(area - 64) < 1e-6, 'Expected area 64, got ' + area);
  });

  // T2: demo-gds 动态生成 7 层 SOI 微环调制器并由 utils/gds.js 完整解析
  await runCase('T2 demo 7-layer SOI ring modulator GDS parses cleanly via utils/gds.js', async () => {
    const buf = createDemoRingModulatorGds();
    assert(buf instanceof Uint8Array && buf.length > 300);
    const scene = gds.loadGds(buf);
    layersUtil.assignColors(scene.layers);
    assert.strictEqual(scene.topCell, 'RING_MODULATOR');
    assert.strictEqual(scene.layers.length, 7, 'Expected 7 layers (Slab/Si/TiN/Via1/M1/Via2/Pad)');
    assert(!scene.incomplete);
    assert.strictEqual(scene.stats.missingRefHit, 0);
  });

  // T3: stackup 4 套预设（标注参考假设）、显式映射与 O(1) 层叠变换
  await runCase('T3 stackup assumed presets, explicit layerMap, clamping, and transforms', async () => {
    const scene = gds.loadGds(createDemoRingModulatorGds());
    layersUtil.assignColors(scene.layers);
    for (const pid of ['auto', 'soi', 'tfln', 'cmos']) {
      const st = stackupUtil.buildStackup(scene.layers, pid);
      assert.strictEqual(st.presetId, pid);
      assert.strictEqual(st.assumed, true, 'Heuristic preset without explicit layerMap must mark assumed=true');
      assert(st.layers.every((it) => it.role.indexOf('参考') >= 0), 'Heuristic role should state 参考 assumption');
    }
    const explicit = stackupUtil.buildStackup(scene.layers, 'soi', { layerMap: DEMO_SOI_LAYER_MAP });
    assert.strictEqual(explicit.assumed, false, 'Explicit layerMap should mark assumed=false');

    const patched = stackupUtil.patchLayerEntry(explicit.layers[0], {
      z0Um: 999,
      thicknessUm: 0.001,
      opacity: 0.01,
    });
    assert.strictEqual(patched.z0Um, 200);
    assert.strictEqual(patched.thicknessUm, 0.02);
    assert.strictEqual(patched.opacity, 0.12);

    const metrics = { umToScene: 1.5, defaultZExaggeration: 4, explodeStepScene: 6 };
    const tf0 = stackupUtil.computeLayerTransform(explicit.layers[4], metrics, { zScale: 1, explode: 0 });
    const tf1 = stackupUtil.computeLayerTransform(explicit.layers[4], metrics, { zScale: 2, explode: 0.5 });
    assert(Math.abs(tf1.yHeight - tf0.yHeight * 2) < 1e-6);
    assert(tf1.yPos > tf0.yPos);
  });

  // T4: mesh-builder 几何完整性、法线外指校验、Uint16 分块与多边形预算抽稀
  await runCase('T4 mesh-builder box/concave extrude, unit normals, Uint16 chunks, and poly budget', async () => {
    const demoScene = gds.loadGds(createDemoRingModulatorGds());
    layersUtil.assignColors(demoScene.layers);
    const soi = stackupUtil.buildStackup(demoScene.layers, 'soi', { layerMap: DEMO_SOI_LAYER_MAP });
    const meshData = meshBuilder.buildSceneMeshes(demoScene, soi);
    assert.strictEqual(meshData.stats.partial, false);
    assert.strictEqual(meshData.stats.sourceIncomplete, false);
    assert.strictEqual(meshData.stats.renderTruncated, false);
    assert.strictEqual(meshData.layers.length, 7);

    for (const lm of meshData.layers) {
      assert(lm.chunks.length >= 1);
      for (const ch of lm.chunks) {
        assert(ch.indices instanceof Uint16Array);
        assert(ch.vertexCount <= meshBuilder.MAX_VERTS_PER_CHUNK);
        for (let i = 0; i < ch.indices.length; i++) assert(ch.indices[i] < ch.vertexCount);
        for (let v = 0; v < ch.vertexCount; v++) {
          const len = Math.hypot(ch.normals[v * 3], ch.normals[v * 3 + 1], ch.normals[v * 3 + 2]);
          assert(Math.abs(len - 1) < 1e-4);
        }
      }
    }

    const manyPolys = [{ layer: 1, pts: [0, 0, 20, 0, 20, 6, 6, 6, 6, 20, 0, 20] }];
    for (let i = 0; i < 250; i++) {
      const x = (i % 25) * 2;
      const y = Math.floor(i / 25) * 2;
      manyPolys.push({ layer: 2, pts: [x, y, x + 1, y, x + 1, y + 1, x, y + 1] });
    }
    const bigScene = gds.loadGds(buildCustomGds([{ name: 'BIG', polys: manyPolys }]));
    layersUtil.assignColors(bigScene.layers);
    const capped = meshBuilder.buildSceneMeshes(bigScene, stackupUtil.buildStackup(bigScene.layers, 'auto'), {
      maxPolys: 120,
    });
    assert.strictEqual(capped.stats.sourceIncomplete, false);
    assert.strictEqual(capped.stats.renderTruncated, true);
    assert.strictEqual(capped.stats.partial, true);
    assert.strictEqual(capped.stats.renderedPolys, 120);
    assert.strictEqual(capped.layers[0].renderedPolys, 1);
  });

  // T5: orbit-camera 手势与约束
  await runCase('T5 orbit-camera rotate, inertia, pinch zoom, pan, and presets', async () => {
    const cam = createOrbitCamera({ radius: 120 });
    const t0 = cam.state.theta;
    cam.onTouchStart({ touches: [{ clientX: 100, clientY: 200 }] });
    cam.onTouchMove({ touches: [{ clientX: 160, clientY: 140 }] }, 375, 667);
    assert(cam.state.theta < t0);
    assert(cam.state.phi >= MIN_PHI && cam.state.phi <= MAX_PHI);
    cam.onTouchEnd({ touches: [] });
    assert.strictEqual(cam.stepInertia(), true);

    const r0 = cam.state.radius;
    cam.onTouchStart({ touches: [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }] });
    cam.onTouchMove({ touches: [{ clientX: 50, clientY: 200 }, { clientX: 250, clientY: 200 }] }, 375, 667);
    assert(cam.state.radius < r0 && cam.state.radius >= MIN_RADIUS);
    cam.zoomBy(100);
    assert.strictEqual(cam.state.radius, MAX_RADIUS);
    cam.setPreset('top', 5);
    assert.strictEqual(cam.state.phi, MIN_PHI);
    assert.strictEqual(cam.state.targetY, 5);
  });

  // T6: scene3d + 真实 threejs-miniprogram (r108)
  await runCase('T6 scene3d integrates with real threejs-miniprogram r108 and disposes cleanly', async () => {
    const fakeCanvas = {
      width: 360,
      height: 480,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame(cb) {
        return setTimeout(cb, 0);
      },
      cancelAnimationFrame(id) {
        clearTimeout(id);
      },
    };
    const THREE = createScopedThreejs(fakeCanvas);
    let renderCalls = 0;
    let disposedRenderer = false;
    const THREEWithMockRenderer = Object.assign({}, THREE, {
      WebGLRenderer: function MockWebGLRenderer(cfg) {
        assert.strictEqual(cfg.preserveDrawingBuffer, true);
        this.localClippingEnabled = false;
        this.setPixelRatio = () => {};
        this.setSize = () => {};
        this.setClearColor = () => {};
        this.render = () => {
          renderCalls++;
        };
        this.dispose = () => {
          disposedRenderer = true;
        };
      },
    });
    const demoScene = gds.loadGds(createDemoRingModulatorGds());
    layersUtil.assignColors(demoScene.layers);
    const soi = stackupUtil.buildStackup(demoScene.layers, 'soi', { layerMap: DEMO_SOI_LAYER_MAP });
    const meshData = meshBuilder.buildSceneMeshes(demoScene, soi);
    const ctrl = createScene3DController({
      THREE: THREEWithMockRenderer,
      canvas: fakeCanvas,
      width: 360,
      height: 480,
      dpr: 2,
    });
    ctrl.loadMeshes(meshData, soi, { theme: 'dark', zScale: 1, explode: 0, showEdges: true, showSubstrate: true });
    ctrl.updateStackupAndControls(soi, { theme: 'light', zScale: 2.5, explode: 0.6, clipAxis: 'x', clipPos: 0.2 });
    ctrl.renderNow();
    assert(renderCalls >= 1);
    ctrl.dispose();
    assert.strictEqual(disposedRenderer, true);
  });

  // T7: view3d 页面基础端到端流程
  await runCase('T7 view3d page handles demo, large-file warning, chat import, and cleanup', async () => {
    const fileBuf = buildCustomGds([
      { name: 'TOP_CHIP', polys: [{ layer: 1, pts: [0, 0, 40, 0, 40, 20, 0, 20] }, { layer: 2, pts: [5, 5, 35, 5, 35, 15, 5, 15] }] },
      { name: 'SUB_CELL', polys: [{ layer: 1, pts: [0, 0, 10, 0, 10, 10, 0, 10] }] },
    ]);
    const storage = {
      gds_files_v2: [
        {
          id: 'f_big',
          name: 'huge_soc.gds',
          path: '/user/gds/big.gds',
          size: 6 * 1024 * 1024,
          importedAt: Date.now(),
          meta: { layers: 2, totalPolys: 15000, polys: 15000 },
        },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/big.gds': fileBuf },
      defaultFileBuf: fileBuf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      assert.strictEqual(inst.data.mode, 'pick');
      assert.strictEqual(inst.data.localFiles[0].isLarge, true);

      env.setModalConfirm(false);
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_big' } } });
      assert.strictEqual(inst.data.mode, 'pick');

      await inst.handleOpenDemo();
      assert.strictEqual(inst.data.mode, 'view');
      assert.strictEqual(inst.data.stackupLayers.length, 7);
      assert.strictEqual(inst.data.stackupAssumed, false);

      inst.handleBackToPick();
      assert.strictEqual(inst._controller, null);

      env.setModalConfirm(false);
      await inst.handleImportChat();
      assert.strictEqual(inst.data.mode, 'pick');

      env.setModalConfirm(true);
      await inst.handleImportChat();
      assert.strictEqual(inst.data.mode, 'view');
      assert.strictEqual(inst.data.fileName, 'big_chip.gds');
      assert.strictEqual(inst.data.stackupAssumed, true);
    } finally {
      env.teardown();
    }
  });

  // T8: [Dot P1 #1] 内置微环显式材质映射 + 3D 电学连通性 + 无旁路短接 + 与波导绝缘
  await runCase('T8 [P1-1] demo SOI exact layer mapping + 3D electrical continuity + no bypass short + waveguide insulation', async () => {
    const scene = gds.loadGds(createDemoRingModulatorGds());
    layersUtil.assignColors(scene.layers);
    const stack = stackupUtil.buildStackup(scene.layers, 'soi', { layerMap: DEMO_SOI_LAYER_MAP });
    assert.strictEqual(stack.assumed, false);

    // 1) 逐层校验 Layer/Datatype → 角色与精确 Z 区间
    const byKey = Object.create(null);
    for (const it of stack.layers) byKey[it.key] = it;
    assert.strictEqual(byKey['1/0'].role, 'Si 浅刻蚀 Slab');
    assert.strictEqual(byKey['1/0'].z0Um, 0);
    assert.strictEqual(byKey['1/0'].thicknessUm, 0.09);

    assert.strictEqual(byKey['2/0'].role, 'Si 220nm 波导');
    assert.strictEqual(byKey['2/0'].z0Um, 0);
    assert.strictEqual(byKey['2/0'].thicknessUm, 0.22);

    assert.strictEqual(byKey['10/0'].role, 'TiN 加热器');
    assert.strictEqual(byKey['10/0'].z0Um, 1.0);
    assert.strictEqual(byKey['10/0'].thicknessUm, 0.14);

    assert.strictEqual(byKey['15/0'].role, '过孔 Via1 (TiN-M1)');
    assert.strictEqual(byKey['15/0'].z0Um, 1.14);
    assert.strictEqual(byKey['15/0'].thicknessUm, 0.36);

    assert.strictEqual(byKey['20/0'].role, '金属互连 M1');
    assert.strictEqual(byKey['20/0'].z0Um, 1.5);
    assert.strictEqual(byKey['20/0'].thicknessUm, 0.45);

    assert.strictEqual(byKey['25/0'].role, '过孔 Via2 (M1-Pad)');
    assert.strictEqual(byKey['25/0'].z0Um, 1.95);
    assert.strictEqual(byKey['25/0'].thicknessUm, 0.35);

    assert.strictEqual(byKey['30/0'].role, '顶层焊盘 Pad');
    assert.strictEqual(byKey['30/0'].z0Um, 2.3);
    assert.strictEqual(byKey['30/0'].thicknessUm, 0.65);

    // 2) 提取全部 3D 实体（µm 坐标）校验电学拓扑
    const dbToUm = scene.dbUnitUm;
    const ox = scene.origin.x;
    const oy = scene.origin.y;
    const opticalSolids = [];
    const conductiveSolids = [];

    for (const L of scene.layers) {
      const spec = byKey[L.key];
      const z0 = spec.z0Um;
      const z1 = Math.round((spec.z0Um + spec.thicknessUm) * 1000) / 1000;
      for (let i = 0; i < L.count; i++) {
        const start = L.o[i] * 2;
        const cnt = L.n[i];
        const pts = [];
        for (let k = 0; k < cnt; k++) {
          pts.push((scene.coords[start + k * 2] + ox) * dbToUm, (scene.coords[start + k * 2 + 1] + oy) * dbToUm);
        }
        const bb = {
          x0: (L.bb[i * 4] + ox) * dbToUm,
          y0: (L.bb[i * 4 + 1] + oy) * dbToUm,
          x1: (L.bb[i * 4 + 2] + ox) * dbToUm,
          y1: (L.bb[i * 4 + 3] + oy) * dbToUm,
        };
        const solid = { key: L.key, cnt, pts, bb, z0, z1 };
        if (L.key === '1/0' || L.key === '2/0') opticalSolids.push(solid);
        else conductiveSolids.push(solid);
      }
    }

    // (a) 所有导电结构与 Si 波导/Slab 严格绝缘（Z 间隙 >= 0.78 µm，零接触）
    const maxOpticalZ = Math.max(...opticalSolids.map((s) => s.z1));
    const minCondZ = Math.min(...conductiveSolids.map((s) => s.z0));
    assert(minCondZ - maxOpticalZ >= 0.77, 'Conductive layers must be insulated above Si waveguide');
    for (const c of conductiveSolids) {
      for (const o of opticalSolids) {
        assert.strictEqual(solidsTouch3D(c, o), false, 'Conductive solid must never touch Si optical layer');
      }
    }

    // 定位左 Pad、右 Pad 与 TiN 弧形加热段（顶点数 > 10）
    const leftPadIdx = conductiveSolids.findIndex((s) => s.key === '30/0' && s.bb.x1 < 0);
    const rightPadIdx = conductiveSolids.findIndex((s) => s.key === '30/0' && s.bb.x0 > 0);
    const heaterArcIdx = conductiveSolids.findIndex((s) => s.key === '10/0' && s.cnt > 10);
    assert(leftPadIdx >= 0 && rightPadIdx >= 0 && heaterArcIdx >= 0);

    function reachable(startIdx, skipIdx) {
      const vis = new Set([startIdx]);
      const q = [startIdx];
      while (q.length) {
        const cur = q.shift();
        for (let nxt = 0; nxt < conductiveSolids.length; nxt++) {
          if (nxt === skipIdx || vis.has(nxt)) continue;
          if (solidsTouch3D(conductiveSolids[cur], conductiveSolids[nxt])) {
            vis.add(nxt);
            q.push(nxt);
          }
        }
      }
      return vis;
    }

    // (b) 左 Pad 通过 Via2->M1->Via1->左端子->TiN 弧->右端子->Via1->M1->Via2 完整连通至右 Pad
    const fullReach = reachable(leftPadIdx, -1);
    assert(fullReach.has(heaterArcIdx), 'Left Pad must connect to TiN heater arc via Via2/M1/Via1');
    assert(fullReach.has(rightPadIdx), 'Left Pad and Right Pad must form continuous circuit through heater');
    assert.strictEqual(fullReach.size, conductiveSolids.length, 'Every conductive solid must be part of the circuit');

    // (c) 移除 TiN 弧形加热器后，左右电极链必须彻底断开（无旁路短接）
    const withoutHeater = reachable(leftPadIdx, heaterArcIdx);
    assert.strictEqual(withoutHeater.has(rightPadIdx), false, 'Removing heater arc must isolate left & right pads (no bypass short)');
  });

  // T9: [Dot P1 #2] 源缺失引用 / 循环引用 / 超深度独立上报 sourceIncomplete，且存图提醒
  await runCase('T9 [P1-2] missing ref, cycle ref, and max depth report sourceIncomplete separately and gate export', async () => {
    // 1) 缺失子单元引用
    const missingBuf = buildCustomGds([
      {
        name: 'TOP_MISS',
        polys: [{ layer: 1, pts: [0, 0, 20, 0, 20, 20, 0, 20] }],
        srefs: [{ sname: 'MISSING_SUB', x: 5, y: 5 }],
      },
    ]);
    const missScene = gds.loadGds(missingBuf);
    layersUtil.assignColors(missScene.layers);
    assert.strictEqual(missScene.stats.missingRefHit, 1);
    const missMesh = meshBuilder.buildSceneMeshes(missScene, stackupUtil.buildStackup(missScene.layers, 'auto'));
    assert.strictEqual(missMesh.stats.sourceIncomplete, true, 'Missing ref must set sourceIncomplete=true');
    assert.strictEqual(missMesh.stats.renderTruncated, false, 'Missing ref must NOT be misreported as renderTruncated');
    assert.strictEqual(missMesh.stats.partial, true);
    assert(missMesh.stats.sourceIncompleteReasons.join(' ').indexOf('MISSING_SUB') >= 0);

    // 2) 循环引用 A -> B -> A
    const cycleBuf = buildCustomGds([
      { name: 'CELL_A', polys: [{ layer: 1, pts: [0, 0, 10, 0, 10, 10, 0, 10] }], srefs: [{ sname: 'CELL_B' }] },
      { name: 'CELL_B', polys: [{ layer: 2, pts: [2, 2, 8, 2, 8, 8, 2, 8] }], srefs: [{ sname: 'CELL_A' }] },
    ]);
    const cycleScene = gds.loadGds(cycleBuf, { topCell: 'CELL_A' });
    layersUtil.assignColors(cycleScene.layers);
    assert(cycleScene.stats.cycleRefHit >= 1);
    const cycleMesh = meshBuilder.buildSceneMeshes(cycleScene, stackupUtil.buildStackup(cycleScene.layers, 'auto'));
    assert.strictEqual(cycleMesh.stats.sourceIncomplete, true);
    assert.strictEqual(cycleMesh.stats.renderTruncated, false);
    assert(cycleMesh.stats.sourceIncompleteReasons.join(' ').indexOf('循环引用') >= 0);

    // 3) 超层级深度跳过（构造 520 层链式引用 > MAX_DEPTH=512）
    const deepCells = [];
    for (let d = 0; d < 520; d++) {
      deepCells.push({
        name: 'D_' + d,
        polys: d === 0 || d === 519 ? [{ layer: 1, pts: [0, 0, 5, 0, 5, 5, 0, 5] }] : [],
        srefs: d < 519 ? [{ sname: 'D_' + (d + 1) }] : [],
      });
    }
    const deepScene = gds.loadGds(buildCustomGds(deepCells), { topCell: 'D_0' });
    layersUtil.assignColors(deepScene.layers);
    assert(deepScene.stats.maxDepthHit >= 1);
    const deepMesh = meshBuilder.buildSceneMeshes(deepScene, stackupUtil.buildStackup(deepScene.layers, 'auto'));
    assert.strictEqual(deepMesh.stats.sourceIncomplete, true);
    assert.strictEqual(deepMesh.stats.renderTruncated, false);
    assert(deepMesh.stats.sourceIncompleteReasons.join(' ').indexOf('层级深度') >= 0);

    // 4) 页面级验证：告警分离展示 + 存图前弹窗提醒（取消不导出，确认才导出）
    const storage = {
      gds_files_v2: [
        { id: 'f_miss', name: 'missing_ref.gds', path: '/user/gds/miss.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/miss.gds': missingBuf },
      defaultFileBuf: missingBuf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_miss' } } });
      assert.strictEqual(inst.data.mode, 'view');
      assert.strictEqual(inst.data.sourceIncomplete, true);
      assert.strictEqual(inst.data.renderTruncated, false);
      assert(inst.data.sourceIncompleteBanner.indexOf('MISSING_SUB') >= 0);
      assert.strictEqual(inst.data.renderTruncatedBanner, '');

      // 点存图但取消：不应调用 canvasToTempFilePath
      env.setModalConfirm(false);
      await inst.handleExportImage();
      assert.strictEqual(env.modalCalls.length, 1, 'Export on incomplete model must show warning modal');
      assert(env.modalCalls[0].content.indexOf('MISSING_SUB') >= 0);
      assert.strictEqual(env.exportCalls.length, 0, 'Cancelling export warning must abort export');

      // 点存图并确认：执行导出
      env.setModalConfirm(true);
      await inst.handleExportImage();
      assert.strictEqual(env.exportCalls.length, 1, 'Confirming export warning should proceed with export');
    } finally {
      env.teardown();
    }
  });

  // T10: [Dot P2 #3] 切 Cell（TOP→SUB→TOP 及子 Cell 保存后重开）完整保留文件级 Layer/Datatype 层叠设置
  await runCase('T10 [P2-3] cell switching TOP->SUB->TOP and reopen preserve file-level layer stackup preferences', async () => {
    const multiCellBuf = buildCustomGds([
      {
        name: 'TOP_CHIP',
        polys: [
          { layer: 1, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, pts: [5, 5, 35, 5, 35, 15, 5, 15] },
        ],
      },
      {
        name: 'SUB_CELL',
        polys: [{ layer: 1, pts: [0, 0, 10, 0, 10, 10, 0, 10] }],
      },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_multi', name: 'multi_cell.gds', path: '/user/gds/multi.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/multi.gds': multiCellBuf },
      defaultFileBuf: multiCellBuf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_multi' } } });
      assert.strictEqual(inst.data.activeCell, 'TOP_CHIP');
      assert.strictEqual(inst.data.stackupLayers.length, 2);

      // TOP_CHIP: 把 1/0 厚度从 0.28 -> 0.38 并隐藏；把 2/0 厚度从 0.28 -> 0.48
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.48);

      // 切到 SUB_CELL（只有 1/0）：1/0 必须保持 0.38 且隐藏
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB_CELL' } } });
      assert.strictEqual(inst.data.activeCell, 'SUB_CELL');
      assert.strictEqual(inst.data.stackupLayers.length, 1);
      assert.strictEqual(inst.data.stackupLayers[0].key, '1/0');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38, 'SUB_CELL must keep 1/0 thickness 0.38');
      assert.strictEqual(inst.data.stackupLayers[0].visible, false, 'SUB_CELL must keep 1/0 hidden');

      // 在 SUB_CELL 中修改 1/0 的 z0Um (+0.2) 并触发文件级合并保存（不应抹掉 2/0 的 0.48！）
      inst.handleLayerStepZ({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.2);

      // 切回 TOP_CHIP：1/0 保留 0.38 / 隐藏 / z0=0.2，2/0 保留 0.48！
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP_CHIP' } } });
      assert.strictEqual(inst.data.activeCell, 'TOP_CHIP');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.2);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.48, '2/0 setting must survive save from SUB_CELL');

      // 退回选文件页并重开该文件：依然完整恢复
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_multi' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.2);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.48);
    } finally {
      env.teardown();
    }
  });

  // T11: [Dot P2 #4] maxTriangles 严格硬上限（单图越限简化、最后一图越限跳过、极小预算跳过）
  await runCase('T11 [P2-4] maxTriangles is a strict hard cap (single circle, last-poly overflow, tiny cap)', async () => {
    // 1) 单图越限：300 顶点近似圆（原本 1196 面），maxTriangles = 1000
    const circlePts = [];
    for (let i = 0; i < 300; i++) {
      const a = (2 * Math.PI * i) / 300;
      circlePts.push(10 + Math.cos(a) * 10, 10 + Math.sin(a) * 10);
    }
    const circleScene = gds.loadGds(buildCustomGds([{ name: 'CIRCLE', polys: [{ layer: 1, pts: circlePts }] }]));
    layersUtil.assignColors(circleScene.layers);
    const circleMesh = meshBuilder.buildSceneMeshes(
      circleScene,
      stackupUtil.buildStackup(circleScene.layers, 'auto'),
      { maxTriangles: 1000 }
    );
    assert(circleMesh.stats.triangles > 0 && circleMesh.stats.triangles <= 1000, 'Actual triangles must not exceed 1000, got ' + circleMesh.stats.triangles);
    assert.strictEqual(circleMesh.stats.simplifiedByTriangleBudget, 1);
    assert.strictEqual(circleMesh.stats.renderTruncated, true);
    assert.strictEqual(circleMesh.stats.partial, true);
    assert(circleMesh.stats.renderTruncatedReasons.length >= 1);

    // 2) 最后一图越限：3 个矩形（3×12=36 面），maxTriangles = 30 -> 仅发射 2 个（24 面），跳过第 3 个
    const threeRects = gds.loadGds(
      buildCustomGds([
        {
          name: 'RECTS',
          polys: [
            { layer: 1, pts: [0, 0, 5, 0, 5, 5, 0, 5] },
            { layer: 1, pts: [10, 0, 15, 0, 15, 5, 10, 5] },
            { layer: 1, pts: [20, 0, 25, 0, 25, 5, 20, 5] },
          ],
        },
      ])
    );
    layersUtil.assignColors(threeRects.layers);
    const lastOverflow = meshBuilder.buildSceneMeshes(
      threeRects,
      stackupUtil.buildStackup(threeRects.layers, 'auto'),
      { maxTriangles: 30 }
    );
    assert.strictEqual(lastOverflow.stats.triangles, 24);
    assert(lastOverflow.stats.triangles <= 30);
    assert.strictEqual(lastOverflow.stats.renderedPolys, 2);
    assert.strictEqual(lastOverflow.stats.skippedByTriangleBudget, 1);
    assert.strictEqual(lastOverflow.stats.renderTruncated, true);
    assert.strictEqual(lastOverflow.stats.partial, true);

    // 3) 极小预算：maxTriangles = 10（连 1 个 12 面盒也放不下）-> 跳过并严格保持 0 <= 10
    const tinyCap = meshBuilder.buildSceneMeshes(
      threeRects,
      stackupUtil.buildStackup(threeRects.layers, 'auto'),
      { maxTriangles: 10 }
    );
    assert.strictEqual(tinyCap.stats.triangles, 0);
    assert.strictEqual(tinyCap.stats.skippedByTriangleBudget, 3);
    assert.strictEqual(tinyCap.stats.renderTruncated, true);
    assert.strictEqual(tinyCap.stats.partial, true);
  });

  // T12: [Dot R2 P2] TOP(1/0,2/0)→SUB(2/0)→TOP：未编辑且子 Cell 只点显隐/透明度，绝不改写文件级 Z₀ 与角色
  await runCase('T12 [R2-P2] switching TOP(1/0,2/0)->SUB(2/0)->TOP & toggling visibility preserves file-wide Z0 and role', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, pts: [5, 5, 35, 5, 35, 15, 5, 15] },
        ],
      },
      {
        name: 'SUB',
        polys: [{ layer: 2, pts: [0, 0, 10, 0, 10, 10, 0, 10] }],
      },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_order', name: 'order_shift.gds', path: '/user/gds/order.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/order.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_order' } } });
      assert.strictEqual(inst.data.activeCell, 'TOP');
      assert.strictEqual(inst.data.stackupLayers[0].key, '1/0');
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0);
      assert.strictEqual(inst.data.stackupLayers[1].key, '2/0');
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 0.42);
      assert.strictEqual(inst.data.stackupLayers[1].role, '参考 · 阶梯层 #2');

      // 切到只含 2/0 的 SUB（事先未做任何编辑）：2/0 必须保持全文件稳定默认 Z0=0.42 和角色 #2
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      assert.strictEqual(inst.data.activeCell, 'SUB');
      assert.strictEqual(inst.data.stackupLayers.length, 1);
      assert.strictEqual(inst.data.stackupLayers[0].key, '2/0');
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.42, '2/0 must keep file-wide Z0=0.42 in SUB');
      assert.strictEqual(inst.data.stackupLayers[0].role, '参考 · 阶梯层 #2', '2/0 must keep role #2 in SUB');

      // 在 SUB 只点 2/0 显隐与透明度，检查稀疏存储绝不写入 z0Um/thicknessUm/role
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      inst.handleLayerCycleOpacity({ currentTarget: { dataset: { idx: 0 } } });
      const savedEntry = storage['gds_view3d_stackup_v1']['file:f_order'].layerMap['2/0'];
      assert.strictEqual(savedEntry.visible, false);
      assert.strictEqual(savedEntry.opacity, 0.55);
      assert.strictEqual(savedEntry.z0Um, undefined, 'Toggling display must not persist z0Um');
      assert.strictEqual(savedEntry.thicknessUm, undefined, 'Toggling display must not persist thicknessUm');
      assert.strictEqual(savedEntry.role, undefined, 'Toggling display must not persist role');

      // 切回 TOP：2/0 保留隐藏与半透，且 Z0 仍为 0.42、角色仍为 #2，不与 1/0 (Z0=0) 共面
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0);
      assert.strictEqual(inst.data.stackupLayers[1].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].opacity, 0.55);
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 0.42);
      assert.strictEqual(inst.data.stackupLayers[1].role, '参考 · 阶梯层 #2');

      // 退回重开文件，再次验证一致
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_order' } } });
      assert.strictEqual(inst.data.stackupLayers[1].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 0.42);
      assert.strictEqual(inst.data.stackupLayers[1].role, '参考 · 阶梯层 #2');

      // 切换到 SOI 参考预设：2/0 保留隐藏，且在 TOP 与 SUB 中保持一致的 SOI 槽位（#2: Si 波导 0.22）
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.modalCalls.length, 0, 'No modal needed when no process geometry was edited');
      assert.strictEqual(inst.data.stackupLayers[1].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.22);
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
    } finally {
      env.teardown();
    }
  });

  // T13: [Dot R2 P3] 显隐/透明度不影响 assumed，几何编辑后重进重算 stackupAssumed 前后一致
  await runCase('T13 [R2-P3] display toggles do not clear stackupAssumed; geometry edits persist consistently on reopen', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, pts: [5, 5, 35, 5, 35, 15, 5, 15] },
        ],
      },
      {
        name: 'SUB',
        polys: [{ layer: 2, pts: [0, 0, 10, 0, 10, 10, 0, 10] }],
      },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_assume', name: 'assume_check.gds', path: '/user/gds/assume.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/assume.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_assume' } } });
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 切到 SUB，仅点显隐与透明度：工艺假设提示绝不能消失
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      inst.handleLayerCycleOpacity({ currentTarget: { dataset: { idx: 0 } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'Visibility/opacity must not mark layer confirmed');
      assert.strictEqual(inst.data.stackupAssumed, true, 'stackupAssumed must remain true after display-only edits');

      // 退出重进并切到 SUB，结果必须完全一致（不反复变化）
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_assume' } } });
      assert.strictEqual(inst.data.stackupAssumed, true);
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 在 SUB 仅改 2/0 厚度时：thickAssumed=false 但 z0Assumed 仍为 true -> 整层仍保持 assumed=true
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 在 SUB 再核对 2/0 的 Z0 -> 两项均已核对 -> SUB 全部层 assumed=false
      inst.handleLayerStepZ({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, false);
      assert.strictEqual(inst.data.stackupAssumed, false);

      // 退出重开 TOP(1/0, 2/0)：2/0 已核对但 1/0 仍为参考假设 -> stackupAssumed=true
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_assume' } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);
      assert.strictEqual(inst.data.stackupLayers[1].assumed, false);
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 在 TOP 同时核对 1/0 的 Z0 与厚度 -> 全部层已核对 -> stackupAssumed=false，重进后依然为 false
      inst.handleLayerStepZ({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'Editing only Z0 must keep thickness assumed');
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupAssumed, false);

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_assume' } } });
      assert.strictEqual(inst.data.stackupLayers[0].assumed, false);
      assert.strictEqual(inst.data.stackupLayers[1].assumed, false);
      assert.strictEqual(inst.data.stackupAssumed, false, 'Confirmed geometry must keep stackupAssumed=false after reopen');
    } finally {
      env.teardown();
    }
  });

  // T14: [Dot R3 P2] 重复点击当前预设无副作用；切换不同预设遇已编辑工艺参数时先弹窗确认
  await runCase('T14 [R3-P2] re-clicking active preset is no-op; switching preset prompts before resetting custom geometry', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 25, 5, 25, 15, 5, 15] },
        ],
        srefs: [{ sname: 'SUB', x: 2, y: 2 }],
      },
      {
        name: 'SUB',
        polys: [{ layer: 2, dt: 1, pts: [0, 0, 10, 0, 10, 10, 0, 10] }],
      },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_preset', name: 'preset_guard.gds', path: '/user/gds/preset.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/preset.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_preset' } } });
      assert.strictEqual(inst.data.activeCell, 'TOP');
      assert.strictEqual(inst.data.presetId, 'auto');
      assert.strictEqual(inst.data.stackupLayers[0].key, '1/0');
      assert.strictEqual(inst.data.stackupLayers[2].key, '2/1');
      assert.strictEqual(inst.data.stackupLayers[2].z0Um, 0.84);

      // 1) 在 TOP 把 1/0 厚度从 0.28 改为 0.48
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48);

      // 2) 切到只含 2/1 的 SUB，重复点已选中的「自动」预设：应直接短路，无弹窗且不丢 1/0 设置
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      assert.strictEqual(inst.data.activeCell, 'SUB');
      assert.strictEqual(inst.data.stackupLayers.length, 1);
      assert.strictEqual(inst.data.stackupLayers[0].key, '2/1');
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.84);

      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'auto' } } });
      assert.strictEqual(env.modalCalls.length, 0, 'Re-clicking active preset must not open confirmation modal');
      assert.strictEqual(inst.data.presetId, 'auto');

      // 切回 TOP 和退回重开：1/0 厚度仍为 0.48
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48, '1/0 thickness must survive active-preset re-click');

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_preset' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48, '1/0 thickness must survive reopen after re-click');

      // 3) 切到 SUB 调 2/1 显隐与透明度，然后点击不同预设「soi」并取消：不切换、1/0 仍为 0.48
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      inst.handleLayerCycleOpacity({ currentTarget: { dataset: { idx: 0 } } });

      env.setModalConfirm(false);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.modalCalls.length, 1, 'Switching preset with custom geometry must prompt confirmation');
      assert(env.modalCalls[0].content.indexOf('1/0') >= 0, 'Confirmation prompt should mention edited layer 1/0');
      assert.strictEqual(inst.data.presetId, 'auto', 'Cancelling preset switch must stay on auto');

      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48, 'Cancelling preset switch must keep 1/0 thickness 0.48');

      // 4) 再次切到 SUB 点击「soi」并确认：切换成功、1/0 按 soi 重置，且 2/1 显隐与透明度保留
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      env.setModalConfirm(true);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.modalCalls.length, 2);
      assert.strictEqual(inst.data.presetId, 'soi');
      assert.strictEqual(inst.data.stackupLayers[0].visible, false, 'Confirmed preset switch should keep visibility');
      assert.strictEqual(inst.data.stackupLayers[0].opacity, 0.55, 'Confirmed preset switch should keep opacity');

      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.09, '1/0 should adopt SOI preset default after confirmation');
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      // 5) 此时已无手动工艺改动（仅保留显隐），切换到 cmos 不应再弹确认窗
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'cmos' } } });
      assert.strictEqual(env.modalCalls.length, 2, 'No extra confirmation modal when no custom geometry exists');
      assert.strictEqual(inst.data.presetId, 'cmos');
      assert.strictEqual(inst.data.stackupLayers[2].visible, false);
    } finally {
      env.teardown();
    }
  });

  // T15: [Dot R4 P2+P3] 微信 showModal 4 字规范 + fail 降级提示 + 内置示例换模板保留显隐与透明度
  await runCase('T15 [R4-P2/P3] modal buttons <= 4 chars, fail fallback notifies user, and demo preset switch keeps display prefs', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const storage = {
      gds_files_v2: [
        {
          id: 'f_big2',
          name: 'large.gds',
          path: '/user/gds/large.gds',
          size: 5 * 1024 * 1024,
          importedAt: Date.now(),
          meta: { layers: 1, totalPolys: 12000, polys: 12000 },
        },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/large.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();

      // 1) 大文件弹窗按钮必须 <= 4 字（换小文件 / 继续生成）
      env.setModalConfirm(false);
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_big2' } } });
      assert.strictEqual(env.modalCalls.length, 1);
      assert.strictEqual(env.modalCalls[0].confirmText, '继续生成');
      assert.strictEqual(env.modalCalls[0].cancelText, '换小文件');
      assert(Array.from(env.modalCalls[0].confirmText).length <= 4);
      assert(Array.from(env.modalCalls[0].cancelText).length <= 4);

      // 2) 内置示例：调整第 0 层厚度 + 隐藏 + 半透(0.55)
      await inst.handleOpenDemo();
      assert.strictEqual(inst.data.presetId, 'soi');
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      inst.handleLayerCycleOpacity({ currentTarget: { dataset: { idx: 0 } } });
      const editedThick = inst.data.stackupLayers[0].thicknessUm;
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].opacity, 0.55);

      // 3) 模拟 showModal 走 fail：不切模板、保留厚度并触发 toast 提示
      env.setModalShouldFail(true);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'tfln' } } });
      assert.strictEqual(inst.data.presetId, 'soi', 'Modal fail must keep active preset');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, editedThick);
      assert(env.toastCalls.length >= 1, 'Modal fail should notify user via toast');

      // 4) 恢复正常弹窗并确认切换到 tfln：按钮合法(<=4字)，厚度重置为 TFLN(0.3)，但显隐与透明度严格保留
      env.setModalShouldFail(false);
      env.setModalConfirm(true);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'tfln' } } });
      const lastModal = env.modalCalls[env.modalCalls.length - 1];
      assert.strictEqual(lastModal.confirmText, '确认切换');
      assert.strictEqual(lastModal.cancelText, '取消');
      assert(Array.from(lastModal.confirmText).length <= 4);
      assert(Array.from(lastModal.cancelText).length <= 4);

      assert.strictEqual(inst.data.presetId, 'tfln');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.3, 'Demo thickness should adopt TFLN default');
      assert.strictEqual(inst.data.stackupLayers[0].visible, false, 'Demo preset switch must preserve layer visibility');
      assert.strictEqual(inst.data.stackupLayers[0].opacity, 0.55, 'Demo preset switch must preserve layer opacity');
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 5) 切回 soi（此时无手动工艺改动，免弹窗）：继续保留显隐与透明度，恢复显式 SOI 映射
      const modalsBefore = env.modalCalls.length;
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.modalCalls.length, modalsBefore);
      assert.strictEqual(inst.data.presetId, 'soi');
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].opacity, 0.55);
      assert.strictEqual(inst.data.stackupAssumed, false);
    } finally {
      env.teardown();
    }
  });

  // T16: stackup-rules JSON/CSV 解析、往返无损导出与二进制/超限安全拒绝
  await runCase('T16 stackup-rules parses JSON/CSV, round-trips export, and rejects binary/oversized input', async () => {
    const jsonStr = JSON.stringify({
      device: 'SOI_220_PN',
      substrate: { name: 'SiO2 BOX', thicknessUm: 2.0, color: '#60a5fa', opacity: 0.3, visible: true },
      layers: [
        { key: '1/0', name: 'Si Slab', z0Um: 0, thicknessUm: 0.09, opacityMode: '半 (55%)' },
        { key: 'L2/0', name: 'Si Core', z0: 0.09, z1: 0.22, opacity: '96%', color: '#2563EB' },
        { layer: 10, datatype: 0, role: 'Contact', z0_um: '0.19 um', thickness_um: '0.61 µm' },
      ],
    });
    const parsedJson = stackupRules.parseStackupRuleText(jsonStr, 'soi.json');
    assert.strictEqual(parsedJson.format, 'json');
    assert.strictEqual(parsedJson.name, 'SOI_220_PN');
    assert.strictEqual(parsedJson.layerCount, 3);
    assert.strictEqual(parsedJson.layerMap['1/0'].opacity, 0.55);
    assert.strictEqual(parsedJson.layerMap['2/0'].thicknessUm, 0.13);
    assert.strictEqual(parsedJson.layerMap['2/0'].color, '#2563eb');
    assert.strictEqual(parsedJson.layerMap['10/0'].z0Um, 0.19);
    assert.strictEqual(parsedJson.layerMap['10/0'].thicknessUm, 0.61);
    assert.strictEqual(parsedJson.substrate.thicknessUm, 2.0);

    // CSV（带 BOM、注释、别名列与非法行过滤）
    const csvStr =
      '\uFEFF# 硅光 PDK 工艺表\n' +
      'layer,datatype,z0_um,thickness_um,name,opacity,color,visible\n' +
      '1,0,0,0.09,Si Slab,55%,#38bdf8,true\n' +
      '2,0,0.09,0.13,"Si, Core",0.96,#2563eb,true\n' +
      'bad,row,abc,def,ignored,,,\n';
    const parsedCsv = stackupRules.parseStackupRuleText(csvStr, 'my_pdk.csv');
    assert.strictEqual(parsedCsv.format, 'csv');
    assert.strictEqual(parsedCsv.name, 'my_pdk');
    assert.strictEqual(parsedCsv.layerCount, 2);
    assert.strictEqual(parsedCsv.skippedRows, 1);
    assert.strictEqual(parsedCsv.layerMap['2/0'].role, 'Si, Core');

    // 导出再解析往返无损
    const demoScene = gds.loadGds(createDemoRingModulatorGds());
    layersUtil.assignColors(demoScene.layers);
    const demoStack = stackupUtil.buildStackup(demoScene.layers, 'soi', { layerMap: DEMO_SOI_LAYER_MAP });
    const exported = stackupRules.exportStackupRuleJson(demoStack, { name: 'RoundTripSOI' });
    const reparsed = stackupRules.parseStackupRuleText(exported, 'rt.json');
    assert.strictEqual(reparsed.layerCount, 7);
    assert.strictEqual(reparsed.layerMap['10/0'].z0Um, 1.0);
    assert.strictEqual(reparsed.layerMap['30/0'].thicknessUm, 0.65);

    // 拒绝含 NUL 二进制、空文件与超大文件
    assert.throws(() => stackupRules.parseStackupRuleText('abc\u0000def', 'fake.gds'), /二进制/);
    assert.throws(() => stackupRules.parseStackupRuleText('   ', 'empty.json'), /为空/);
    assert.throws(() => stackupRules.parseStackupRuleText('a'.repeat(stackupRules.MAX_RULE_BYTES + 10), 'huge.json'), /过大/);
  });

  // T17: 微信聊天导入工艺规则全流程（部分/全命中、子 Cell 导入整文件生效、覆盖确认与切模板保护）
  await runCase('T17 WeChat rule import handles partial/full match, cross-cell apply, confirmation, and preset guard', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 25, 5, 25, 15, 5, 15] },
        ],
        srefs: [{ sname: 'SUB', x: 2, y: 2 }],
      },
      {
        name: 'SUB',
        polys: [{ layer: 2, dt: 1, pts: [0, 0, 10, 0, 10, 10, 0, 10] }],
      },
    ]);
    const partialRuleJson = JSON.stringify({
      name: 'Partial_PDK',
      layers: [
        { key: '1/0', name: 'Si Slab', z0Um: 0.0, thicknessUm: 0.09, opacity: 0.55 },
        { key: '2/1', name: 'Top Metal', z0Um: 1.8, thicknessUm: 0.8, opacity: 0.98 },
      ],
    });
    const fullCsv =
      'key,z0_um,thickness_um,name,opacity\n' +
      '1/0,0,0.09,Si Slab,55%\n' +
      '2/0,0.09,0.13,Si Waveguide,96%\n' +
      '2/1,1.8,0.8,Top Metal,98%\n';

    const storage = {
      gds_files_v2: [
        { id: 'f_rule', name: 'device.gds', path: '/user/gds/device.gds', size: 1024, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/device.gds': buf },
      virtualTextFiles: {
        '/tmp/partial.json': partialRuleJson,
        '/tmp/full.csv': fullCsv,
        '/tmp/bin.gds': 'GDS\u0000BIN',
      },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_rule' } } });
      assert.strictEqual(inst.data.activeCell, 'TOP');

      // 1) 误选二进制文件 -> 拦截并 toast 提示，状态不变
      env.setChatPicked({ name: 'wrong.gds', path: '/tmp/bin.gds', size: 120 });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.presetId, 'auto');
      assert(env.toastCalls.some((t) => t && t.title.indexOf('二进制') >= 0));

      // 2) 在只含 2/1 的子 Cell SUB 中导入 partial.json（含 1/0 与 2/1，不含 2/0）
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      env.setChatPicked({ name: 'partial.json', path: '/tmp/partial.json', size: partialRuleJson.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(env.modalCalls.length, 0, 'First rule import with no edits needs no overwrite prompt');
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.activeRuleName, 'Partial_PDK');
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 1.8);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.8);
      assert.strictEqual(inst.data.stackupAssumed, false, 'SUB only layer 2/1 matched rule -> assumed=false');

      // 3) 切回 TOP(1/0, 2/0, 2/1)：1/0 与 2/1 整文件生效，未定义的 2/0 保留参考默认且 assumed=true
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0.0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.09);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, false);
      assert.strictEqual(inst.data.stackupLayers[1].key, '2/0');
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 0.42);
      assert.strictEqual(inst.data.stackupLayers[1].assumed, true, 'Unmatched layer 2/0 must stay assumed=true');
      assert.strictEqual(inst.data.stackupLayers[2].z0Um, 1.8);
      assert.strictEqual(inst.data.stackupLayers[2].assumed, false);
      assert.strictEqual(inst.data.stackupAssumed, true, 'Partial rule match must keep stackupAssumed=true');

      // 4) 再次导入 full.csv 时必须弹窗确认（4 字按钮 确认导入/取消）；先点取消 -> 保持 Partial_PDK
      env.setChatPicked({ name: 'full.csv', path: '/tmp/full.csv', size: fullCsv.length });
      env.setModalConfirm(false);
      await inst.handleImportRuleChat();
      assert.strictEqual(env.modalCalls.length, 1);
      assert.strictEqual(env.modalCalls[0].confirmText, '确认导入');
      assert.strictEqual(inst.data.activeRuleName, 'Partial_PDK');

      // 5) 点确认导入 full.csv -> 全部 3/3 层命中，stackupAssumed=false，且重开文件保持一致
      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.activeRuleName, 'full');
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 0.09);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.13);
      assert.strictEqual(inst.data.stackupAssumed, false, 'All 3 layers matched -> stackupAssumed=false');

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_rule' } } });
      assert.strictEqual(inst.data.activeRuleName, 'full');
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.13);
      assert.strictEqual(inst.data.stackupAssumed, false);

      // 6) 点内置模板「自动」时应弹窗保护已导入规则，取消则保留规则
      env.setModalConfirm(false);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'auto' } } });
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.activeRuleName, 'full');
    } finally {
      env.teardown();
    }
  });

  // T18: 自定义规则模板跨文件复用、重复点击短路、删除确认与复制规则 JSON
  await runCase('T18 custom rule templates reuse across files, short-circuit re-click, delete safely, and copy JSON', async () => {
    const bufA = buildCustomGds([{ name: 'A', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] }]);
    const bufB = buildCustomGds([{ name: 'B', polys: [{ layer: 1, dt: 0, pts: [0, 0, 30, 0, 30, 30, 0, 30] }] }]);
    const ruleJson = JSON.stringify({
      name: 'Lab_SOI_PDK',
      layers: [{ key: '1/0', name: 'Lab Si', z0Um: 0.0, thicknessUm: 0.22, opacity: 0.95 }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'fA', name: 'chipA.gds', path: '/user/gds/a.gds', size: 512, importedAt: Date.now() },
        { id: 'fB', name: 'chipB.gds', path: '/user/gds/b.gds', size: 512, importedAt: Date.now() - 1000 },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/a.gds': bufA, '/user/gds/b.gds': bufB },
      virtualTextFiles: { '/tmp/lab.json': ruleJson },
      defaultFileBuf: bufA,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fA' } } });

      // 在 chipA 导入规则 -> 自动存入「我的规则」列表
      env.setChatPicked({ name: 'lab.json', path: '/tmp/lab.json', size: ruleJson.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.customRules.length, 1);
      const savedId = inst.data.customRules[0].id;
      assert.strictEqual(inst.data.customRules[0].name, 'Lab_SOI_PDK');

      // 重复点击当前已激活模板 -> 短路无弹窗
      const modalCountBefore = env.modalCalls.length;
      await inst.handleApplyCustomRule({ currentTarget: { dataset: { id: savedId } } });
      assert.strictEqual(env.modalCalls.length, modalCountBefore);

      // 复制规则 JSON -> 可被 parseStackupRuleText 无损解析
      inst.handleCopyRuleJson();
      assert.strictEqual(env.clipboardCalls.length, 1);
      const copied = stackupRules.parseStackupRuleText(env.clipboardCalls[0].data, 'clip.json');
      assert.strictEqual(copied.layerMap['1/0'].thicknessUm, 0.22);

      // 打开另一份文件 chipB -> 直接一键套用「我的规则」中的 Lab_SOI_PDK（无需再次从微信导入）
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fB' } } });
      assert.strictEqual(inst.data.presetId, 'auto');
      await inst.handleApplyCustomRule({ currentTarget: { dataset: { id: savedId } } });
      assert.strictEqual(inst.data.activeRuleName, 'Lab_SOI_PDK');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
      assert.strictEqual(inst.data.stackupAssumed, false);

      // 删除本机模板（先确认）：模板列表清空，但不影响 chipB 已应用的层叠设置
      env.setModalConfirm(true);
      await inst.handleDeleteCustomRule({ currentTarget: { dataset: { id: savedId, name: 'Lab_SOI_PDK' } } });
      assert.strictEqual(inst.data.customRules.length, 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
    } finally {
      env.teardown();
    }
  });

  // T19: [Dot R5 P2-1] 部分规则按层合并保留其他已调图层；全文件 0 命中绝不应用或写入当前版图
  await runCase('T19 [R5-P2-1] partial rule merges without resetting untouched layers; 0-match rule never alters layout', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 40, 0, 40, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 25, 5, 25, 15, 5, 15] },
        ],
      },
    ]);
    const onlyLayer1Json = JSON.stringify({
      name: 'Only_L1',
      layers: [{ key: '1/0', name: 'Si Core', z0Um: 0.0, thicknessUm: 0.22 }],
    });
    const noMatchJson = JSON.stringify({
      name: 'Unrelated_PDK',
      layers: [{ key: '99/0', name: 'Alien Layer', z0Um: 5.0, thicknessUm: 1.0 }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'f_merge', name: 'merge.gds', path: '/user/gds/merge.gds', size: 512, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/merge.gds': buf },
      virtualTextFiles: {
        '/tmp/only_l1.json': onlyLayer1Json,
        '/tmp/no_match.json': noMatchJson,
      },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_merge' } } });

      // 把 2/0 手动调到 Z0 = 12 µm、厚度 = 2.7 µm
      inst._patchLayerAt(1, { z0Um: 12.0, thicknessUm: 2.7 });
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 12.0);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 2.7);
      assert.strictEqual(inst.data.stackupLayers[1].assumed, false);

      // 仅导入 1/0（不含 2/0）：2/0 必须保持 12.0 / 2.7 不被重置！
      env.setChatPicked({ name: 'only_l1.json', path: '/tmp/only_l1.json', size: onlyLayer1Json.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, false);
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 12.0, 'Untouched 2/0 Z0 must remain 12.0');
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 2.7, 'Untouched 2/0 thickness must remain 2.7');
      assert.strictEqual(inst.data.stackupLayers[1].assumed, false);

      // 重开文件依然完整保留 1/0=0.22 与 2/0=12.0/2.7
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_merge' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
      assert.strictEqual(inst.data.stackupLayers[1].z0Um, 12.0);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 2.7);

      // 导入全文件 0 层命中的规则（99/0）：绝不改动当前版图，仅收藏至模板库
      env.setChatPicked({ name: 'no_match.json', path: '/tmp/no_match.json', size: noMatchJson.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.activeRuleName, 'Only_L1', '0-match rule must not replace active layout rule');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 2.7);
      assert(inst.data.customRules.some((r) => r.name === 'Unrelated_PDK'), '0-match chat import should still save template');
    } finally {
      env.teardown();
    }
  });

  // T20: [Dot R5 P2-2] 同名不同内容模板按内容指纹并存不互覆盖；另一版图套用新版同名模板正常更新
  await runCase('T20 [R5-P2-2] same-name rules with different content coexist by fingerprint and update other files', async () => {
    const bufA = buildCustomGds([{ name: 'A', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] }]);
    const bufB = buildCustomGds([{ name: 'B', polys: [{ layer: 1, dt: 0, pts: [0, 0, 30, 0, 30, 30, 0, 30] }] }]);
    const soiV1 = JSON.stringify({
      name: 'SOI',
      layers: [{ key: '1/0', name: 'Si V1', z0Um: 0.0, thicknessUm: 0.22 }],
    });
    const soiV2 = JSON.stringify({
      name: 'SOI',
      layers: [{ key: '1/0', name: 'Si V2', z0Um: 0.0, thicknessUm: 0.50 }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'fA', name: 'chipA.gds', path: '/user/gds/a.gds', size: 512, importedAt: Date.now() },
        { id: 'fB', name: 'chipB.gds', path: '/user/gds/b.gds', size: 512, importedAt: Date.now() - 1000 },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/a.gds': bufA, '/user/gds/b.gds': bufB },
      virtualTextFiles: { '/tmp/soi1.json': soiV1, '/tmp/soi2.json': soiV2 },
      defaultFileBuf: bufA,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fA' } } });

      // 1) 在 chipA 导入第一份 SOI (0.22)
      env.setChatPicked({ name: 'soi1.json', path: '/tmp/soi1.json', size: soiV1.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.customRules.length, 1);
      const idV1 = inst.data.customRules[0].id;
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);

      // 2) 切到 chipB 套用第一份 SOI (0.22)
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fB' } } });
      await inst.handleApplyCustomRule({ currentTarget: { dataset: { id: idV1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);

      // 3) 在 chipA 导入第二份同名 SOI (0.50)：绝不能覆盖第一份！模板库应有 2 份不同 ID/指纹
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fA' } } });
      env.setChatPicked({ name: 'soi2.json', path: '/tmp/soi2.json', size: soiV2.length });
      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.customRules.length, 2, 'Two different SOI rules must coexist in template library');
      const v2Entry = inst.data.customRules.find((r) => r.id !== idV1);
      assert(v2Entry && v2Entry.id !== idV1);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.50);

      // 4) 切回仍套用旧版 SOI (0.22) 的 chipB，点击新版 SOI 模板并确认：必须成功更新为 0.50！
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fB' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.22);
      env.setModalConfirm(true);
      await inst.handleApplyCustomRule({ currentTarget: { dataset: { id: v2Entry.id } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.50, 'Applying v2 SOI on file with v1 SOI must update to 0.50');
    } finally {
      env.teardown();
    }
  });

  // T21: [Dot R5 P2-3] 复制参考模板再导入保留 assumed=true；单缺字段保持 assumed；非法单位 220nm 拒绝不回落
  await runCase('T21 [R5-P2-3] copied assumed JSON stays assumed on re-import; partial & invalid-unit fields handled strictly', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    // 1) 无效单位 "220nm" 必须拒绝该行并报错，绝不能静默回落 0.28 µm
    const badUnitJson = JSON.stringify({
      name: 'BadUnit',
      layers: [{ key: '1/0', z0Um: 1, thicknessUm: '220nm' }],
    });
    assert.throws(
      () => stackupRules.parseStackupRuleText(badUnitJson, 'bad.json'),
      /单位无效/,
      'Unsupported nm unit must be rejected rather than silently falling back to default'
    );

    // 2) 仅提供 z0Um 未提供 thicknessUm -> 必须标记 assumed=true
    const partialFieldRule = stackupRules.parseStackupRuleText(
      JSON.stringify({ name: 'OnlyZ0', layers: [{ key: '1/0', z0Um: 1.0 }] }),
      'onlyz0.json'
    );
    assert.strictEqual(partialFieldRule.layerMap['1/0'].assumed, true);

    // 3) 页面级验证：自动模板（assumed=true）复制 JSON -> 再导入 -> 仍保持 stackupAssumed=true
    const storage = {
      gds_files_v2: [
        { id: 'f_rt', name: 'rt.gds', path: '/user/gds/rt.gds', size: 512, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/rt.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_rt' } } });
      assert.strictEqual(inst.data.stackupAssumed, true);

      inst.handleCopyRuleJson();
      const copiedText = env.clipboardCalls[0].data;
      env.virtualTextFiles['/tmp/copied.json'] = copiedText;
      env.setChatPicked({ name: 'copied.json', path: '/tmp/copied.json', size: copiedText.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'Re-importing copied reference JSON must preserve assumed=true');
      assert.strictEqual(inst.data.stackupAssumed, true, 'stackupAssumed must not disappear after copying and re-importing reference defaults');
    } finally {
      env.teardown();
    }
  });

  // T22: [Dot R5 P2-4] 本机存储写入失败时诚实报错，绝不谎报「规则已保存」或「0 层命中」
  await runCase('T22 [R5-P2-4] storage write failure reports save error honestly instead of saved or 0-match', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const validRule = JSON.stringify({
      name: 'SaveFailRule',
      layers: [{ key: '1/0', name: 'Thick Si', z0Um: 0.0, thicknessUm: 0.4 }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'f_sf', name: 'sf.gds', path: '/user/gds/sf.gds', size: 512, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/sf.gds': buf },
      virtualTextFiles: { '/tmp/sf.json': validRule },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_sf' } } });

      // 模拟 wx.setStorageSync 全部写入失败
      env.setStorageWriteFail(true);
      env.setChatPicked({ name: 'sf.json', path: '/tmp/sf.json', size: validRule.length });
      await inst.handleImportRuleChat();

      const lastToast = env.toastCalls[env.toastCalls.length - 1];
      assert(lastToast && lastToast.title.indexOf('写入失败') >= 0, 'Must report storage write failure, got: ' + (lastToast && lastToast.title));
      assert(lastToast.title.indexOf('规则已保存') < 0, 'Must NOT falsely say 规则已保存');
      assert(lastToast.title.indexOf('0 层命中') < 0, 'Must NOT misreport write failure as 0-layer match');
      assert.strictEqual(inst.data.customRules.length, 0, 'Template list must reflect actual empty storage');
      // 当次会话预览仍然正确展示本次规则 0.4 µm
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.4);

      // 重开文件后确实未持久化，回到默认 0.28 µm
      env.setStorageWriteFail(false);
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_sf' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.28);
    } finally {
      env.teardown();
    }
  });

  // T23: [Dot R6 P2-1] 手调 Z0 后局部导入 assumed=true 厚度，保持 assumed=true（含重开、复制再导入）
  await runCase('T23 [R6-P2-1] manual Z0 + imported assumed=true thickness keeps assumed=true across reopen and copy/re-import', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const refThickJson = JSON.stringify({
      name: 'RefThickOnly',
      layers: [{ key: '1/0', thicknessUm: 0.31, assumed: true }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'f1', name: 'a.gds', path: '/user/gds/a.gds', size: 512, importedAt: Date.now() },
        { id: 'f2', name: 'b.gds', path: '/user/gds/b.gds', size: 512, importedAt: Date.now() - 1000 },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/a.gds': buf, '/user/gds/b.gds': buf },
      virtualTextFiles: { '/tmp/ref_thick.json': refThickJson },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f1' } } });

      // 1) 手调 1/0 的 Z0 = 7 µm（仅 Z0 核对，厚度仍为参考态）
      inst._patchLayerAt(0, { z0Um: 7.0 });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 7.0);
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      // 2) 导入显式 assumed=true 的厚度 0.31 µm（覆盖交集确认）
      env.setChatPicked({ name: 'ref_thick.json', path: '/tmp/ref_thick.json', size: refThickJson.length });
      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 7.0, 'Manual Z0=7 must be preserved');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.31, 'Imported thickness=0.31 must apply');
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'Explicitly assumed imported thickness must make layer assumed=true');
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 3) 退出重开 f1：依然保持 Z0=7、厚=0.31、assumed=true
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f1' } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 7.0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.31);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'assumed=true must persist after reopen');
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 4) 复制 JSON 再导入到另一个文件 f2：依然保持 Z0=7、厚=0.31、assumed=true
      inst.handleCopyRuleJson();
      const copied = env.clipboardCalls[0].data;
      env.virtualTextFiles['/tmp/copied_ref.json'] = copied;
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f2' } } });
      env.setChatPicked({ name: 'copied_ref.json', path: '/tmp/copied_ref.json', size: copied.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 7.0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.31);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true, 'Copied JSON re-imported to another file must stay assumed=true');
      assert.strictEqual(inst.data.stackupAssumed, true);
    } finally {
      env.teardown();
    }
  });

  // T24: [Dot R6 P2-2] 严格整数图层号与范围校验：拒绝 2.5/0oops、厚度 0.008、Z0=250
  await runCase('T24 [R6-P2-2] rejects non-integer layer/datatype (2.5/0oops) and out-of-range z0/thickness (0.008 / 250)', async () => {
    // 1) CSV 2.5 / 0oops 不得被 parseInt 误解析为 2/0
    const badCsv = 'layer,datatype,z0_um,thickness_um\n2.5,0oops,2,0.22\n';
    assert.throws(() => stackupRules.parseStackupRuleText(badCsv, 'bad.csv'), /图层编号|有效/);

    // 2) 分列 JSON 2.5 / 0oops 与合法 layer + 非法 datatype 均拒绝
    assert.throws(
      () => stackupRules.parseStackupRuleText(JSON.stringify([{ layer: 2.5, datatype: '0oops', z0Um: 2, thicknessUm: 0.22 }]), 'b1.json'),
      /图层编号|有效/
    );
    assert.throws(
      () => stackupRules.parseStackupRuleText(JSON.stringify([{ layer: 2, datatype: '0oops', z0Um: 2, thicknessUm: 0.22 }]), 'b2.json'),
      /图层编号|有效/
    );

    // 3) 厚度 0.008 µm (< 0.02) 与 Z0 = 250 µm (> 200) 必须拒绝，不得静默改写
    assert.throws(
      () => stackupRules.parseStackupRuleText(JSON.stringify([{ key: '1/0', z0Um: 0, thicknessUm: 0.008 }]), 'thin.json'),
      /0\.008.*超出支持范围/
    );
    assert.throws(
      () => stackupRules.parseStackupRuleText(JSON.stringify([{ key: '1/0', z0Um: 250, thicknessUm: 0.22 }]), 'highz.json'),
      /250.*超出支持范围/
    );

    // 4) 混合有效与无效行：有效行入表，无效行记入 skippedRows 与 invalidEntries
    const mixed = JSON.stringify({
      name: 'MixedCheck',
      layers: [
        { layer: 1, datatype: 0, z0Um: 0, thicknessUm: 0.22 },
        { layer: 2.5, datatype: '0oops', z0Um: 2, thicknessUm: 0.22 },
        { key: '3/0', z0Um: 0, thicknessUm: 0.008 },
      ],
    });
    const parsed = stackupRules.parseStackupRuleText(mixed, 'mixed.json');
    assert.strictEqual(parsed.layerCount, 1);
    assert.strictEqual(parsed.skippedRows, 2);
    assert.strictEqual(parsed.invalidEntries.length, 2);
    assert.strictEqual(parsed.layerMap['2/0'], undefined);
    assert.strictEqual(parsed.layerMap['3/0'], undefined);
  });

  // T25 & T26: [Dot R6 P2-3 & P3] 内置示例衬底字段保留 + 规则栏准确显示本次命中 1/7 层
  await runCase('T25/T26 [R6-P2-3 & P3] demo preserves substrate fields across partial rules and reports exact 1/7 rule match count', async () => {
    const ruleWithSub = JSON.stringify({
      name: 'DemoSub8',
      substrate: { thicknessUm: 8.0, color: '#334155', opacity: 0.5 },
      layers: [{ key: '1/0', name: 'Custom Slab', z0Um: 0.0, thicknessUm: 0.12 }],
    });
    const ruleNoSub = JSON.stringify({
      name: 'DemoOnlyL1',
      layers: [{ key: '1/0', name: 'Updated Slab', z0Um: 0.0, thicknessUm: 0.15 }],
    });
    const rulePartialSub = JSON.stringify({
      name: 'DemoSubOpacityOnly',
      substrate: { opacity: 0.72 },
      layers: [{ key: '1/0', name: 'Updated Slab 2', z0Um: 0.0, thicknessUm: 0.18 }],
    });

    const env = mountMockView3dPage({
      virtualTextFiles: {
        '/tmp/d1.json': ruleWithSub,
        '/tmp/d2.json': ruleNoSub,
        '/tmp/d3.json': rulePartialSub,
      },
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handleOpenDemo();
      assert.strictEqual(inst.data.stackupLayers.length, 7);
      assert.strictEqual(inst.data.substrateInfo.thicknessUm, 2.0);

      // 1) 第一次导入：含 1/0 与衬底厚度 8 µm -> 命中数必须准确为 1/7（而非 7/7！）
      env.setChatPicked({ name: 'd1.json', path: '/tmp/d1.json', size: ruleWithSub.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.substrateInfo.thicknessUm, 8.0);
      assert.strictEqual(inst.data.substrateInfo.color, '#334155');
      assert.strictEqual(inst.data.substrateInfo.opacity, 0.5);
      assert.strictEqual(inst.data.activeRuleSummary, '已命中 1/7 层', 'Demo rule summary must count only incoming rule keys (1/7)');

      // 2) 第二次导入：不含 substrate 的局部规则 -> 衬底厚度必须仍保持 8 µm、颜色 #334155、透明度 0.5
      env.setChatPicked({ name: 'd2.json', path: '/tmp/d2.json', size: ruleNoSub.length });
      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.15);
      assert.strictEqual(inst.data.substrateInfo.thicknessUm, 8.0, 'Omitted substrate must preserve existing thickness 8 µm');
      assert.strictEqual(inst.data.substrateInfo.color, '#334155');
      assert.strictEqual(inst.data.substrateInfo.opacity, 0.5);
      assert.strictEqual(inst.data.activeRuleSummary, '已命中 1/7 层');

      // 3) 第三次导入：仅提供 substrate.opacity=0.72 -> 仅更新 opacity，厚度 8 µm 与颜色 #334155 依然保留
      env.setChatPicked({ name: 'd3.json', path: '/tmp/d3.json', size: rulePartialSub.length });
      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.substrateInfo.thicknessUm, 8.0, 'Partial substrate update must keep thickness 8 µm');
      assert.strictEqual(inst.data.substrateInfo.color, '#334155', 'Partial substrate update must keep color');
      assert.strictEqual(inst.data.substrateInfo.opacity, 0.72);
      assert.strictEqual(inst.data.activeRuleSummary, '已命中 1/7 层');
    } finally {
      env.teardown();
    }
  });

  // T27: [Dot R7 P2] 单字段编辑绝不隐式确认另一字段；字段级参考态经导出、指纹、导入与重开严格保真（双方向）
  await runCase('T27 [R7-P2] single-field edits keep other field assumed; field flags round-trip via JSON/fingerprint/reopen (both directions)', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const bothRefJson = JSON.stringify({
      name: 'BothRef',
      layers: [{ key: '1/0', z0Um: 7.0, thicknessUm: 0.31, assumed: true }],
    });
    const storage = {
      gds_files_v2: [
        { id: 'fA', name: 'fa.gds', path: '/user/gds/a.gds', size: 512, importedAt: Date.now() },
        { id: 'fB', name: 'fb.gds', path: '/user/gds/b.gds', size: 512, importedAt: Date.now() - 1000 },
        { id: 'fC', name: 'fc.gds', path: '/user/gds/c.gds', size: 512, importedAt: Date.now() - 2000 },
        { id: 'fD', name: 'fd.gds', path: '/user/gds/d.gds', size: 512, importedAt: Date.now() - 3000 },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: {
        '/user/gds/a.gds': buf,
        '/user/gds/b.gds': buf,
        '/user/gds/c.gds': buf,
        '/user/gds/d.gds': buf,
      },
      virtualTextFiles: { '/tmp/both_ref.json': bothRefJson },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();

      // 方向 1（改 Z0，不动厚度）：导入 [true, true] 后只点 Z0 调节 -> 必须为 [false, true]，重开不变
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fA' } } });
      env.setChatPicked({ name: 'both_ref.json', path: '/tmp/both_ref.json', size: bothRefJson.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);

      inst.handleLayerStepZ({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 7.2);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.31);
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true, 'Editing Z0 must NOT clear thickAssumed');
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);
      assert.strictEqual(inst.data.stackupAssumed, true);

      // 复制 [false, true] JSON 并验证指纹与 [true, true] 不同
      inst.handleCopyRuleJson();
      const copiedFT = env.clipboardCalls[env.clipboardCalls.length - 1].data;
      const parsedFT = stackupRules.parseStackupRuleText(copiedFT, 'ft.json');
      const parsedTT = stackupRules.parseStackupRuleText(
        JSON.stringify({ layers: [{ key: '1/0', z0Um: 7.2, thicknessUm: 0.31, assumed: true }] }),
        'tt.json'
      );
      assert.strictEqual(parsedFT.layerMap['1/0'].z0Assumed, false);
      assert.strictEqual(parsedFT.layerMap['1/0'].thickAssumed, true);
      assert.notStrictEqual(parsedFT.fingerprint, parsedTT.fingerprint, 'Fingerprints must distinguish [false,true] vs [true,true]');

      // 复制到 fB 导入，再只点一次 Z0 -> 仍为 [false, true]；重开 fB 仍为 [false, true]
      env.virtualTextFiles['/tmp/ft.json'] = copiedFT;
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fB' } } });
      env.setChatPicked({ name: 'ft.json', path: '/tmp/ft.json', size: copiedFT.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);

      inst.handleLayerStepZ({ currentTarget: { dataset: { idx: 0, delta: 0.2 } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fB' } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      // 方向 2（改厚度，不动 Z0）：导入 [true, true] 后只点厚度调节 -> 必须为 [true, false]，复制/重开均保持 [true, false]
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fC' } } });
      env.setChatPicked({ name: 'both_ref.json', path: '/tmp/both_ref.json', size: bothRefJson.length });
      await inst.handleImportRuleChat();
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true, 'Editing thickness must NOT clear z0Assumed');
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      inst.handleCopyRuleJson();
      const copiedTF = env.clipboardCalls[env.clipboardCalls.length - 1].data;
      env.virtualTextFiles['/tmp/tf.json'] = copiedTF;
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fD' } } });
      env.setChatPicked({ name: 'tf.json', path: '/tmp/tf.json', size: copiedTF.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'fD' } } });
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].assumed, true);
    } finally {
      env.teardown();
    }
  });

  // T28: [Dot R7 P3] z1-z0 精确边界 0.02 / 50 通过，两侧真实越界 0.0199 / 50.0001 拒绝
  await runCase('T28 [R7-P3] z1-z0 accepts exact 0.02 and 50 bounds despite float subtraction, rejects true out-of-range', async () => {
    const exactMin = stackupRules.parseStackupRuleText(
      JSON.stringify({ layers: [{ key: '1/0', z0Um: 0.28, z1Um: 0.30 }] }),
      'min20nm.json'
    );
    assert.strictEqual(exactMin.layerMap['1/0'].z0Um, 0.28);
    assert.strictEqual(exactMin.layerMap['1/0'].thicknessUm, 0.02);
    assert.strictEqual(exactMin.layerMap['1/0'].assumed, false);

    const exactMax = stackupRules.parseStackupRuleText(
      JSON.stringify({ layers: [{ key: '1/0', z0Um: 0.30, z1Um: 50.30 }] }),
      'max50um.json'
    );
    assert.strictEqual(exactMax.layerMap['1/0'].thicknessUm, 50);
    assert.strictEqual(exactMax.layerMap['1/0'].assumed, false);

    assert.throws(
      () =>
        stackupRules.parseStackupRuleText(
          JSON.stringify({ layers: [{ key: '1/0', z0Um: 0.28, z1Um: 0.2999 }] }),
          'below_min.json'
        ),
      /超出支持范围/
    );
    assert.throws(
      () =>
        stackupRules.parseStackupRuleText(
          JSON.stringify({ layers: [{ key: '1/0', z0Um: 0.30, z1Um: 50.3001 }] }),
          'above_max.json'
        ),
      /超出支持范围/
    );
  });

  // T29: [审查 #1 高优] 读取失败或数据损坏时绝不整表回写覆盖其他文件与模板库
  await runCase('T29 [R8-High-1] storage read failure/corruption aborts overwrite (0 writes) and preserves A/B/templates', async () => {
    const storage = Object.create(null);
    let readFail = false;
    let writeCount = 0;
    global.wx = {
      getStorageSync(k) {
        if (readFail) throw new Error('getStorageSync:fail transient read error');
        return storage[k] === undefined ? undefined : JSON.parse(JSON.stringify(storage[k]));
      },
      setStorageSync(k, v) {
        writeCount++;
        storage[k] = JSON.parse(JSON.stringify(v));
      },
    };
    try {
      // 1) 先正常写入 A、B 两个文件设置与原模板 Tpl_Orig
      assert.strictEqual(stackupUtil.saveLayerFieldPatch('file:A', '1/0', { z0Um: 1.5, thicknessUm: 0.35 }), true);
      assert.strictEqual(stackupUtil.saveLayerFieldPatch('file:B', '2/0', { z0Um: 2.5, thicknessUm: 0.55 }), true);
      const tplOrig = stackupUtil.saveCustomRuleTemplate({
        name: 'Tpl_Orig',
        layerMap: { '1/0': { key: '1/0', z0Um: 0, thicknessUm: 0.22 } },
      });
      assert.strictEqual(tplOrig.ok, true);

      // 2) 令 getStorageSync 抛错，保持 setStorageSync 正常 -> 保存文件 C 与新模板必须全部中止，写入次数严格为 0
      readFail = true;
      writeCount = 0;
      assert.strictEqual(stackupUtil.saveLayerFieldPatch('file:C', '1/0', { thicknessUm: 0.9 }), false);
      assert.strictEqual(stackupUtil.saveSubstrateVisible('file:C', false, 'auto'), false);
      assert.strictEqual(stackupUtil.savePresetSelection('file:C', 'soi', true), false);
      const impRes = stackupUtil.saveImportedRule('file:C', {
        name: 'RuleC',
        layerMap: { '1/0': { key: '1/0', z0Um: 0, thicknessUm: 0.4 } },
      }, true);
      assert.strictEqual(impRes.ok, false);
      assert.strictEqual(impRes.error, 'read_error');
      const tplNew = stackupUtil.saveCustomRuleTemplate({
        name: 'Tpl_New',
        layerMap: { '2/0': { key: '2/0', z0Um: 1, thicknessUm: 0.5 } },
      });
      assert.strictEqual(tplNew.ok, false);
      assert.strictEqual(tplNew.error, 'read_error');
      const delRes = stackupUtil.deleteCustomRuleTemplate(tplOrig.entry.id);
      assert.strictEqual(delRes.ok, false);
      assert.strictEqual(writeCount, 0, 'Must perform 0 setStorageSync calls when read fails');

      // 3) 恢复读取后，A、B 与原模板 Tpl_Orig 均完好无损
      readFail = false;
      const prefs = stackupUtil.readSavedPrefsStrict();
      assert.strictEqual(prefs.ok, true);
      assert.strictEqual(prefs.value['file:A'].layerMap['1/0'].thicknessUm, 0.35);
      assert.strictEqual(prefs.value['file:B'].layerMap['2/0'].thicknessUm, 0.55);
      assert.strictEqual(prefs.value['file:C'], undefined);
      const tpls = stackupUtil.listCustomRules();
      assert.strictEqual(tpls.length, 1);
      assert.strictEqual(tpls[0].name, 'Tpl_Orig');

      // 4) 存储数据格式损坏（非对象 / 非数组）时同样中止回写，写入次数为 0
      storage['gds_view3d_stackup_v1'] = 'corrupted_string';
      storage['gds_view3d_custom_rules_v1'] = { bad: true };
      writeCount = 0;
      assert.strictEqual(stackupUtil.saveLayerFieldPatch('file:C', '1/0', { thicknessUm: 0.9 }), false);
      assert.strictEqual(
        stackupUtil.saveCustomRuleTemplate({
          name: 'Tpl_X',
          layerMap: { '1/0': { key: '1/0', z0Um: 0, thicknessUm: 0.22 } },
        }).ok,
        false
      );
      assert.strictEqual(writeCount, 0, 'Must perform 0 setStorageSync calls on corrupt storage format');
    } finally {
      delete global.wx;
    }
  });

  // T30: [审查 #2 中优] 单数字 key 联合显式 datatype 解析，复合 key 与单列冲突拒绝并指出行号
  await runCase('T30 [R8-Med-2] numeric key combines with explicit datatype (2+7->2/7); conflicting key/datatype rejected with row info', async () => {
    const csvNumericKey = 'key,datatype,z0_um,thickness_um\n2,7,0,0.22\n';
    const parsedCsv = stackupRules.parseStackupRuleText(csvNumericKey, 'numkey.csv');
    assert.strictEqual(parsedCsv.layerCount, 1);
    assert(parsedCsv.layerMap['2/7'], 'key=2 + datatype=7 must map to 2/7, not 2/0');
    assert.strictEqual(parsedCsv.layerMap['2/0'], undefined);
    assert.strictEqual(parsedCsv.layerMap['2/7'].thicknessUm, 0.22);

    const jsonNumericKey = JSON.stringify([{ key: '2', datatype: 7, z0Um: 0, thicknessUm: 0.22 }]);
    const parsedJson = stackupRules.parseStackupRuleText(jsonNumericKey, 'numkey.json');
    assert(parsedJson.layerMap['2/7']);
    assert.strictEqual(parsedJson.layerMap['2/0'], undefined);

    // 复合 key=2/0 与 datatype=7 冲突：必须拒绝并指出具体行号（第 2 行）
    const conflictCsv = 'key,datatype,z0_um,thickness_um\n2/0,7,0,0.22\n';
    assert.throws(
      () => stackupRules.parseStackupRuleText(conflictCsv, 'conflict.csv'),
      /第 2 行.*冲突/
    );

    // 单数字 key=2 与 layer=3 冲突：拒绝并报错
    const conflictJson = JSON.stringify([{ key: 2, layer: 3, datatype: 0, z0Um: 0, thicknessUm: 0.22 }]);
    assert.throws(
      () => stackupRules.parseStackupRuleText(conflictJson, 'conflict.json'),
      /第 1 项.*冲突/
    );
  });

  // T31: [审查 #3 中优] 重复层定义冲突检测、弹窗明确选择与完全一致去重
  await runCase('T31 [R8-Med-3] duplicate conflicting layer definitions prompt explicitly; identical duplicates dedupe cleanly', async () => {
    const conflictCsv =
      'key,z0_um,thickness_um\n' +
      '2/0,1,0.22\n' +
      '2/0,0,0.44\n';
    const rCsv = stackupRules.parseStackupRuleText(conflictCsv, 'dup.csv');
    assert.strictEqual(rCsv.hasDuplicateConflicts, true);
    assert.strictEqual(rCsv.duplicateConflicts.length, 1);
    assert.strictEqual(rCsv.duplicateConflicts[0].key, '2/0');
    assert.strictEqual(rCsv.duplicateConflicts[0].firstRow, '第 2 行');
    assert.strictEqual(rCsv.duplicateConflicts[0].secondRow, '第 3 行');
    assert(rCsv.duplicateConflicts[0].changedFields.includes('Z₀'));
    assert(rCsv.duplicateConflicts[0].changedFields.includes('厚度'));

    const conflictJson = JSON.stringify([
      { key: '2/0', z0Um: 1, thicknessUm: 0.22 },
      { key: '2/0', z0Um: 0, thicknessUm: 0.44 },
    ]);
    const rJson = stackupRules.parseStackupRuleText(conflictJson, 'dup.json');
    assert.strictEqual(rJson.hasDuplicateConflicts, true);
    assert.strictEqual(rJson.duplicateConflicts.length, 1);

    // 完全一致的重复记录：安全去重，不报冲突
    const sameDupCsv = 'key,z0_um,thickness_um\n2/0,1,0.22\n2/0,1,0.22\n';
    const rSame = stackupRules.parseStackupRuleText(sameDupCsv, 'same.csv');
    assert.strictEqual(rSame.hasDuplicateConflicts, false);
    assert.strictEqual(rSame.dedupedDuplicates, 1);

    // 页面导入冲突文件：必须弹出 4 字合规确认窗，取消则不导入，确认采用后一项
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 2, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_dup', name: 'dup.gds', path: '/user/gds/dup.gds', size: 512, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/dup.gds': buf },
      virtualTextFiles: { '/tmp/dup.csv': conflictCsv },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_dup' } } });
      env.setChatPicked({ name: 'dup.csv', path: '/tmp/dup.csv', size: conflictCsv.length });

      env.setModalConfirm(false);
      await inst.handleImportRuleChat();
      assert.strictEqual(env.modalCalls.length, 1);
      assert.strictEqual(env.modalCalls[0].confirmText, '用后一项');
      assert.strictEqual(env.modalCalls[0].cancelText, '取消导入');
      assert(env.modalCalls[0].content.indexOf('第 2 行') >= 0 && env.modalCalls[0].content.indexOf('第 3 行') >= 0);
      assert.strictEqual(inst.data.presetId, 'auto', 'Cancelling duplicate-conflict modal must abort import');

      env.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.stackupLayers[0].z0Um, 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.44);
    } finally {
      env.teardown();
    }
  });

  // T32: [审查 #4 中优] 手动层厚与衬底显隐保存失败合并提示 + 重试落盘
  await runCase('T32 [R8-Med-4] manual thickness & substrate save failure surfaces coalesced notice and retry persists cleanly', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const storage = {
      gds_files_v2: [
        { id: 'f_man', name: 'man.gds', path: '/user/gds/man.gds', size: 512, importedAt: Date.now() },
      ],
    };
    const env = mountMockView3dPage({
      storage,
      virtualFiles: { '/user/gds/man.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_man' } } });
      assert.strictEqual(inst.data.saveFailedNotice, '');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.28);
      assert.strictEqual(inst.data.showSubstrate, true);

      // 模拟配额满写入失败，连续两次点厚度加号 + 点衬底开关
      env.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      inst.handleToggleSubstrate();

      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48);
      assert.strictEqual(inst.data.showSubstrate, false);
      assert(inst.data.saveFailedNotice.length > 0, 'Must expose retry notice on manual save failure');
      assert.strictEqual(env.toastCalls.length, 1, 'Rapid consecutive save failures should coalesce into 1 toast');

      // 恢复存储并点击重试保存 -> 清除告警，重开文件后 0.48 µm 与衬底隐藏均已持久落盘
      env.setStorageWriteFail(false);
      await inst.handleRetrySaveStackup();
      assert.strictEqual(inst.data.saveFailedNotice, '', 'Successful retry must clear saveFailedNotice');

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_man' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48, 'Retried thickness 0.48 must persist across reopen');
      assert.strictEqual(inst.data.showSubstrate, false, 'Retried substrate hidden state must persist across reopen');
    } finally {
      env.teardown();
    }
  });

  // T33: [R9-01 / R3 & R9] 新规则保存后按字段清理旧待保存编辑与旧预设，重试绝不回放覆盖，无待保存项时严格空操作
  await runCase('T33 [R9-01/R3/R9] newer imported rule supersedes stale pending edit & preset; empty retry is no-op', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 15, 5, 15, 15, 5, 15] },
        ],
      },
    ]);
    const rule064 = JSON.stringify({
      name: 'New_064',
      layers: [{ key: '1/0', z0Um: 0, thicknessUm: 0.64 }],
    });

    // Part A (R3): 1/0 增厚至 0.38 失败 -> 恢复后导入 1/0=0.64 -> 重试入口消失且重复触发重试仍保留 0.64
    const envA = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r3', name: 'r3.gds', path: '/user/gds/r3.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r3.gds': buf },
      virtualTextFiles: { '/tmp/new064.json': rule064 },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = envA;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r3' } } });
      envA.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert(inst.data.saveFailedNotice.length > 0);

      envA.setStorageWriteFail(false);
      envA.setChatPicked({ name: 'new064.json', path: '/tmp/new064.json', size: rule064.length });
      envA.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
      assert.strictEqual(inst.data.saveFailedNotice, '', 'Retry notice must clear once superseded by imported rule');

      envA.resetStorageWriteCount();
      await inst.handleRetrySaveStackup();
      await inst.handleRetrySaveStackup();
      assert.strictEqual(envA.getStorageWriteCount(), 0, 'Empty retry must be a strict no-op (never saveLayerPrefs)');

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r3' } } });
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
    } finally {
      envA.teardown();
    }

    // Part B (R3 扩展): 同层显隐与其他层厚度未被新规则覆盖时，仍保留待保存并在重试时一并落盘
    const envB = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r3b', name: 'r3b.gds', path: '/user/gds/r3b.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r3b.gds': buf },
      virtualTextFiles: { '/tmp/new064.json': rule064 },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = envB;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r3b' } } });
      envB.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } }); // 1/0 = 0.38
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } }); // 1/0 visible = false
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.2 } } }); // 2/0 = 0.48

      envB.setStorageWriteFail(false);
      envB.setChatPicked({ name: 'new064.json', path: '/tmp/new064.json', size: rule064.length });
      envB.setModalConfirm(true);
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.48);
      assert(inst.data.saveFailedNotice.length > 0, 'Unoverridden pending edits must keep retry notice visible');

      await inst.handleRetrySaveStackup();
      assert.strictEqual(inst.data.saveFailedNotice, '');
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r3b' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.48);
    } finally {
      envB.teardown();
    }

    // Part C (R9): 切换 SOI 预设保存失败 -> 恢复后导入 1/0=0.64 -> 重试与重开均为 custom_rule + 0.64
    const envC = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r9', name: 'r9.gds', path: '/user/gds/r9.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r9.gds': buf },
      virtualTextFiles: { '/tmp/new064.json': rule064 },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = envC;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r9' } } });
      envC.setStorageWriteFail(true);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(inst.data.presetId, 'soi');
      assert(inst.data.saveFailedNotice.length > 0);

      envC.setStorageWriteFail(false);
      envC.setChatPicked({ name: 'new064.json', path: '/tmp/new064.json', size: rule064.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
      assert.strictEqual(inst.data.saveFailedNotice, '');

      await inst.handleRetrySaveStackup();
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r9' } } });
      assert.strictEqual(inst.data.presetId, 'custom_rule');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.64);
    } finally {
      envC.teardown();
    }
  });

  // T34: [R9-02 / R2 & R11] 读取异常时阻止未经确认的预设重置（零写入、不入队、重试不能代替确认）
  await runCase('T34 [R9-02/R2/R11] storage read failure blocks unconfirmed preset reset (0 writes, never queued)', async () => {
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const env = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r2', name: 'r2.gds', path: '/user/gds/r2.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r2.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r2' } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);

      // R2: 仅第一次读取失败，后续正常 -> 单次严格读取即中止，0 写入、0 弹窗、保留 auto 与 0.38
      env.resetStorageReadCount();
      env.resetStorageWriteCount();
      env.setStorageReadFailCount(1);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.getStorageReadCount(), 1, 'Preset switch must check storage in a single strict read');
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(env.modalCalls.length, 0);
      assert.strictEqual(inst.data.presetId, 'auto');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert.strictEqual(inst.data.saveFailedNotice, '');
      assert(env.toastCalls.some((t) => t && t.title.indexOf('无法读取原有设置，已暂停切换，请重试') >= 0));

      // R11: 持续读取失败时切换 SOI -> 恢复后点重试 -> 仍 0 写入，不重置
      env.setStorageReadFail(true);
      env.resetStorageWriteCount();
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(inst.data.presetId, 'auto');
      assert.strictEqual(inst.data.saveFailedNotice, '');

      env.setStorageReadFail(false);
      await inst.handleRetrySaveStackup();
      assert.strictEqual(env.getStorageWriteCount(), 0, 'Retry must not trigger unconfirmed preset reset');

      // 恢复后再次点击 SOI：先点取消 -> 0 写入、保留 0.38；点确认切换 -> 替换为 SOI (0.09)
      env.setModalConfirm(false);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(env.modalCalls.length, 1);
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);

      env.setModalConfirm(true);
      await inst.handleSelectPreset({ currentTarget: { dataset: { id: 'soi' } } });
      assert.strictEqual(inst.data.presetId, 'soi');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.09);
    } finally {
      env.teardown();
    }
  });

  // T35: [R9-03 / R1] 按字段保留未保存编辑：厚度保存失败后恢复再改同层显隐，厚度与显隐一并保存不丢失
  await runCase('T35 [R9-03/R1] failed thickness + later visibility toggle on same layer persists both fields cleanly', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 15, 5, 15, 15, 5, 15] },
        ],
      },
    ]);
    const env = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r1', name: 'r1.gds', path: '/user/gds/r1.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r1.gds': buf },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r1' } } });

      // 1/0 连续两次改厚度（0.38 -> 0.48）失败，且 2/0 改厚度（0.38）也失败
      env.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 0, delta: 0.1 } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.1 } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48);
      assert(inst.data.saveFailedNotice.length > 0);

      // 恢复存储后只切换 1/0 显隐：1/0 的 0.48 与 visible=false 合并保存；因 2/0 仍待保存，告警不消失
      env.setStorageWriteFail(false);
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 0 } } });
      assert(inst.data.saveFailedNotice.length > 0, 'Other pending layer 2/0 must keep warning visible');

      // 切换 2/0 显隐 -> 全部待保存项落盘，告警清除
      inst.handleLayerToggleVisible({ currentTarget: { dataset: { idx: 1 } } });
      assert.strictEqual(inst.data.saveFailedNotice, '');

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r1' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.48);
      assert.strictEqual(inst.data.stackupLayers[0].visible, false);
      assert.strictEqual(inst.data.stackupLayers[0].thickAssumed, false);
      assert.strictEqual(inst.data.stackupLayers[0].z0Assumed, true);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);
      assert.strictEqual(inst.data.stackupLayers[1].visible, false);
    } finally {
      env.teardown();
    }
  });

  // T36: [R9-04 / R4] 同文件切换 Cell（含缺层子 Cell）保留未保存项；切换其他文件绝不串入
  await runCase('T36 [R9-04/R4] same-file cell switches TOP->SUB->NO_L2->TOP preserve pending edits; other file isolated', async () => {
    const bufA = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 15, 5, 15, 15, 5, 15] },
        ],
        refs: [{ sname: 'SUB', x: 0, y: 0 }, { sname: 'NO_L2', x: 30, y: 0 }],
      },
      { name: 'SUB', polys: [{ layer: 2, dt: 0, pts: [0, 0, 10, 0, 10, 10, 0, 10] }] },
      { name: 'NO_L2', polys: [{ layer: 1, dt: 0, pts: [0, 0, 10, 0, 10, 10, 0, 10] }] },
    ]);
    const bufB = buildCustomGds([
      { name: 'B_TOP', polys: [{ layer: 2, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const env = mountMockView3dPage({
      storage: {
        gds_files_v2: [
          { id: 'f_r4a', name: 'r4a.gds', path: '/user/gds/r4a.gds', size: 512, importedAt: Date.now() },
          { id: 'f_r4b', name: 'r4b.gds', path: '/user/gds/r4b.gds', size: 512, importedAt: Date.now() - 1000 },
        ],
      },
      virtualFiles: { '/user/gds/r4a.gds': bufA, '/user/gds/r4b.gds': bufB },
      defaultFileBuf: bufA,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r4a' } } });

      env.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.1 } } }); // 2/0 = 0.38
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);
      assert(inst.data.saveFailedNotice.length > 0);

      // 恢复存储后切到含 2/0 的 SUB -> 保留 0.38 与告警
      env.setStorageWriteFail(false);
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'SUB' } } });
      assert.strictEqual(inst.data.activeCell, 'SUB');
      assert.strictEqual(inst.data.stackupLayers[0].key, '2/0');
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.38);
      assert(inst.data.saveFailedNotice.length > 0);

      // 再切到不含 2/0 的 NO_L2 -> 2/0 待保存项仍保留，切回 TOP 后完好恢复
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'NO_L2' } } });
      assert(inst.data.saveFailedNotice.length > 0);
      await inst.handleSwitchCell({ currentTarget: { dataset: { cell: 'TOP' } } });
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      // 重试落盘并验证重开仍为 0.38
      await inst.handleRetrySaveStackup();
      assert.strictEqual(inst.data.saveFailedNotice, '');
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r4a' } } });
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      // 再次制造文件 A 未保存修改后打开文件 B：文件 B 绝不带入文件 A 的未保存编辑
      env.setStorageWriteFail(true);
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.2 } } }); // 0.58
      env.setStorageWriteFail(false);
      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r4b' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.28);
      assert.strictEqual(inst.data.saveFailedNotice, '');
    } finally {
      env.teardown();
    }
  });

  // T37: [R9-05 / R5] 读取失败导入部分规则后重试，页面预览、复制 JSON 与重开三处完全一致；无可信记录时中止导入
  await runCase('T37 [R9-05/R5] partial import under read failure keeps preview, copied JSON, and reopen consistent', async () => {
    const buf = buildCustomGds([
      {
        name: 'TOP',
        polys: [
          { layer: 1, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] },
          { layer: 2, dt: 0, pts: [5, 5, 15, 5, 15, 15, 5, 15] },
        ],
      },
    ]);
    const onlyL1 = JSON.stringify({
      name: 'Only_L1_065',
      layers: [{ key: '1/0', z0Um: 0, thicknessUm: 0.65 }],
    });
    const env = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r5', name: 'r5.gds', path: '/user/gds/r5.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r5.gds': buf },
      virtualTextFiles: { '/tmp/only_l1.json': onlyL1 },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r5' } } });
      inst.handleLayerStepThick({ currentTarget: { dataset: { idx: 1, delta: 0.1 } } }); // 2/0 = 0.38 已保存
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      // 读取失败时仅导入 1/0=0.65 -> 零写入，预览保留 2/0=0.38 且显示 1/0=0.65
      env.setStorageReadFail(true);
      env.resetStorageWriteCount();
      env.setChatPicked({ name: 'only_l1.json', path: '/tmp/only_l1.json', size: onlyL1.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.65);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      // 恢复并点击重试保存 -> 页面、复制 JSON、重开三处均为 1/0=0.65 与 2/0=0.38
      env.setStorageReadFail(false);
      await inst.handleRetrySaveStackup();
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.65);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      inst.handleCopyRuleJson();
      const exported = stackupRules.parseStackupRuleText(env.clipboardCalls[env.clipboardCalls.length - 1].data, 'copy.json');
      assert.strictEqual(exported.layerMap['1/0'].thicknessUm, 0.65);
      assert.strictEqual(exported.layerMap['2/0'].thicknessUm, 0.38);

      inst.handleBackToPick();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r5' } } });
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.65);
      assert.strictEqual(inst.data.stackupLayers[1].thicknessUm, 0.38);

      // 若打开文件时读取也失败（无可信记录），导入应直接中止、零写入且保持原视图不变
      inst.handleBackToPick();
      env.setStorageReadFail(true);
      await inst._enterViewWithScene(
        gds.loadGds(buf),
        { fileName: 'r5.gds', fileKey: 'file:f_r5', fallbackPresetId: 'auto', isDemo: false }
      );
      env.resetStorageWriteCount();
      await inst.handleImportRuleChat();
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.28, 'Without trusted record, read-fail import must not alter preview');
    } finally {
      env.teardown();
    }
  });

  // T38: [R9-06 / R7] 拦截 JSON 对象中的同名成员（含 Unicode 转义），不同对象同名属性不误报
  await runCase('T38 [R9-06/R7] rejects duplicate JSON object keys (including unicode escape) without false positives', async () => {
    const dupObj = '{"layers":{"2/0":{"thicknessUm":0.22},"2/0":{"thicknessUm":0.44}}}';
    assert.throws(() => stackupRules.parseStackupRuleText(dupObj, 'dup_obj.json'), /重复成员键.*2\/0/);

    const dupUnicode = '{"layers":{"2/0":{"thicknessUm":0.22},"2\\u002f0":{"thicknessUm":0.44}}}';
    assert.throws(() => stackupRules.parseStackupRuleText(dupUnicode, 'dup_u.json'), /重复成员键.*2\/0/);

    // 不同对象合法复用 thicknessUm 与含特殊字符的字符串值绝不误报
    const validSibling = '{"name":"a:b{c}d\\"e","layers":{"1/0":{"thicknessUm":0.22},"2/0":{"thicknessUm":0.44}}}';
    const parsed = stackupRules.parseStackupRuleText(validSibling, 'ok.json');
    assert.strictEqual(parsed.layerCount, 2);
    assert.strictEqual(parsed.layerMap['1/0'].thicknessUm, 0.22);
    assert.strictEqual(parsed.layerMap['2/0'].thicknessUm, 0.44);

    // 页面导入重复成员 JSON：0 写入、0 弹窗，文件设置与模板库均未改动
    const buf = buildCustomGds([
      { name: 'TOP', polys: [{ layer: 2, dt: 0, pts: [0, 0, 20, 0, 20, 20, 0, 20] }] },
    ]);
    const env = mountMockView3dPage({
      storage: {
        gds_files_v2: [{ id: 'f_r7', name: 'r7.gds', path: '/user/gds/r7.gds', size: 512, importedAt: Date.now() }],
      },
      virtualFiles: { '/user/gds/r7.gds': buf },
      virtualTextFiles: { '/tmp/dup_obj.json': dupObj },
      defaultFileBuf: buf,
    });
    try {
      const { inst } = env;
      inst.onLoad();
      await inst.handlePickLocal({ currentTarget: { dataset: { id: 'f_r7' } } });
      env.resetStorageWriteCount();
      env.setChatPicked({ name: 'dup_obj.json', path: '/tmp/dup_obj.json', size: dupObj.length });
      await inst.handleImportRuleChat();
      assert.strictEqual(env.getStorageWriteCount(), 0);
      assert.strictEqual(env.modalCalls.length, 0);
      assert.strictEqual(inst.data.stackupLayers[0].thicknessUm, 0.28);
      assert.strictEqual(inst.data.customRules.length, 0);
    } finally {
      env.teardown();
    }
  });

  // T39: [R9-07 / R8] 校验 JSON 对象外层映射键与内层 key/layer/datatype 一致性
  await runCase('T39 [R9-07/R8] rejects outer-vs-inner JSON layer key mismatch (0 writes) while keeping matching & key+dt valid', async () => {
    const mismatchJson = '{"layerMap":{"1/0":{"key":"2/0","thicknessUm":0.44}}}';
    assert.throws(() => stackupRules.parseStackupRuleText(mismatchJson, 'mismatch.json'), /1\/0.*2\/0.*冲突/);

    const mismatchLayer = '{"layerMap":{"1/0":{"layer":2,"datatype":0,"thicknessUm":0.44}}}';
    assert.throws(() => stackupRules.parseStackupRuleText(mismatchLayer, 'mismatch_l.json'), /1\/0.*2\/0.*冲突/);

    // 内外一致的对象映射正常导入
    const matchJson = '{"layerMap":{"1/0":{"key":"1/0","layer":1,"datatype":0,"thicknessUm":0.44}}}';
    const okRule = stackupRules.parseStackupRuleText(matchJson, 'match.json');
    assert.strictEqual(okRule.layerMap['1/0'].thicknessUm, 0.44);

    // 单数字 key=2 配合 datatype=7 依然解析为 2/7
    const dtJson = '{"layerMap":{"2/7":{"key":2,"datatype":7,"thicknessUm":0.33}}}';
    const dtRule = stackupRules.parseStackupRuleText(dtJson, 'dt.json');
    assert.strictEqual(dtRule.layerMap['2/7'].thicknessUm, 0.33);
  });

  // T40: [R9-08 / R6 & R10] 修正重复冲突中的动态来源行号/项号以及 CSV 前导空行行号
  await runCase('T40 [R9-08/R6/R10] reports accurate source rows for A-B-A conflicts and leading blank CSV lines', async () => {
    // R6: CSV A-B-A -> (第 2 行 vs 第 3 行) 与 (第 3 行 vs 第 4 行)
    const abaCsv = 'key,thickness_um\n2/0,0.22\n2/0,0.44\n2/0,0.22\n';
    const rCsv = stackupRules.parseStackupRuleText(abaCsv, 'aba.csv');
    assert.strictEqual(rCsv.duplicateConflicts.length, 2);
    assert.strictEqual(rCsv.duplicateConflicts[0].firstRow, '第 2 行');
    assert.strictEqual(rCsv.duplicateConflicts[0].secondRow, '第 3 行');
    assert.strictEqual(rCsv.duplicateConflicts[1].firstRow, '第 3 行');
    assert.strictEqual(rCsv.duplicateConflicts[1].secondRow, '第 4 行');

    // R6: JSON 数组 A-B-A -> (第 1 项 vs 第 2 项) 与 (第 2 项 vs 第 3 项)
    const abaJson = JSON.stringify([
      { key: '2/0', thicknessUm: 0.22 },
      { key: '2/0', thicknessUm: 0.44 },
      { key: '2/0', thicknessUm: 0.22 },
    ]);
    const rJson = stackupRules.parseStackupRuleText(abaJson, 'aba.json');
    assert.strictEqual(rJson.duplicateConflicts.length, 2);
    assert.strictEqual(rJson.duplicateConflicts[0].firstRow, '第 1 项');
    assert.strictEqual(rJson.duplicateConflicts[0].secondRow, '第 2 项');
    assert.strictEqual(rJson.duplicateConflicts[1].firstRow, '第 2 项');
    assert.strictEqual(rJson.duplicateConflicts[1].secondRow, '第 3 项');

    // R10: 表头前有两个空行（含 BOM）-> 第 4 行 与 第 5 行
    const blankLeadCsv = '\uFEFF\n\nkey,thickness_um\n2/0,0.22\n2/0,0.44\n';
    const rLead = stackupRules.parseStackupRuleText(blankLeadCsv, 'lead.csv');
    assert.strictEqual(rLead.duplicateConflicts.length, 1);
    assert.strictEqual(rLead.duplicateConflicts[0].firstRow, '第 4 行');
    assert.strictEqual(rLead.duplicateConflicts[0].secondRow, '第 5 行');
  });

  console.log('\nALL VIEW3D TESTS PASSED (' + results.length + '/' + results.length + ')');
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
