/**
 * GDSView A/B 对比选单元与换文件回归测试（零网络、零外部依赖，真实 Page 方法 + 真实 GDS 解析与 Diff 引擎）
 * 运行方式：node tests/diff-cell-selection.cjs
 *
 * 覆盖场景：
 * 1) 查看器带入子单元 AUX + 聊天导入替换 A（旧 A/新 A/B 均有相同 AUX，新 A 与 B 的 TOP 分别为 20/25 μm）-> 清除旧 cellA，正常对比 TOP/TOP 并检出 1 处差异；
 * 2) 查看器带入子单元 AUX + 最近文件列表替换 A -> 与聊天导入行为完全一致，检出 TOP 差异；
 * 3) 仅替换 A 或仅替换 B（最近文件 / 聊天导入两种入口）-> 只清该侧旧单元选择，绝不干扰另一侧已有有效选择；
 * 4) 自动匹配不到预期同名 Cell（A 选 AUX，B 无 AUX 自动改用同形 TOP）-> 不得返回完整无差异 same，必须持久显示替代信息并标为 partial；重扫与返回再进均保持 partial；
 * 5) 用户主动确认替代单元或主动跨名选择 Cell（AUX vs ALT_SAME / ALT_DIFF）-> 保留跨名比较能力，按正常完整核对输出结果；
 * 6) 将 A 切至与 B 替代单元相同的 TOP -> 自动清除已失效的 B 替代警告。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');

// --- 极简 GDSII 二进制编码器 ---
function gdsReal8(val) {
  const b = Buffer.alloc(8);
  if (val === 0) return b;
  const sign = val < 0 ? 0x80 : 0;
  let v = Math.abs(val);
  let exp = 0;
  while (v >= 1) {
    v /= 16;
    exp++;
  }
  while (v < 1 / 16) {
    v *= 16;
    exp--;
  }
  b[0] = sign | ((exp + 64) & 0x7f);
  for (let i = 1; i < 8; i++) {
    v *= 256;
    const d = Math.floor(v);
    b[i] = d & 0xff;
    v -= d;
  }
  return b;
}

function rec(tag, payload) {
  const data = payload || Buffer.alloc(0);
  const out = Buffer.alloc(4 + data.length);
  out.writeUInt16BE(4 + data.length, 0);
  out.writeUInt16BE(tag, 2);
  if (data.length) data.copy(out, 4);
  return out;
}

function recStr(tag, s) {
  const raw = Buffer.from(s, 'ascii');
  const padded = raw.length % 2 === 1 ? Buffer.concat([raw, Buffer.from([0])]) : raw;
  return rec(tag, padded);
}

function recI2(tag, ...vals) {
  const b = Buffer.alloc(vals.length * 2);
  vals.forEach((v, i) => b.writeInt16BE(v, i * 2));
  return rec(tag, b);
}

function recI4(tag, vals) {
  const b = Buffer.alloc(vals.length * 4);
  vals.forEach((v, i) => b.writeInt32BE(Math.round(v), i * 4));
  return rec(tag, b);
}

function rectXY(x0, y0, x1, y1) {
  return [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0];
}

function buildGdsBytes(cellsSpec) {
  const chunks = [
    recI2(0x0002, 600),
    rec(0x0102, Buffer.alloc(24)),
    recStr(0x0206, 'CELL_SEL'),
    rec(0x0305, Buffer.concat([gdsReal8(1e-3), gdsReal8(1e-9)])),
  ];
  for (const cell of cellsSpec) {
    chunks.push(rec(0x0502, Buffer.alloc(24)));
    chunks.push(recStr(0x0606, cell.name));
    for (const el of cell.elements) {
      if (el.kind === 'boundary') {
        chunks.push(rec(0x0800), recI2(0x0d02, el.layer || 1), recI2(0x0e02, el.datatype || 0), recI4(0x1003, el.xy), rec(0x1100));
      } else if (el.kind === 'sref') {
        chunks.push(rec(0x0a00), recStr(0x1206, el.sname), recI4(0x1003, el.xy || [0, 0]), rec(0x1100));
      }
    }
    chunks.push(rec(0x0700));
  }
  chunks.push(rec(0x0400));
  return Buffer.concat(chunks);
}

// --- 最小微信小程序宿主桩（支持 storage、fs、chooseMessageFile、canvas、Page） ---
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdsview-cell-sel-'));
const storage = Object.create(null);
const toasts = [];
const modals = [];
let nextChosenFile = null;

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

global.wx = {
  env: { USER_DATA_PATH: tmpDir },
  getStorageSync(k) {
    return storage[k];
  },
  setStorageSync(k, v) {
    storage[k] = structuredClone(v);
  },
  removeStorageSync(k) {
    delete storage[k];
  },
  getWindowInfo() {
    return { windowWidth: 390, windowHeight: 844, pixelRatio: 2, safeArea: { top: 47, bottom: 810, left: 0, right: 390 } };
  },
  getSystemInfoSync() {
    return { windowWidth: 390, windowHeight: 844, pixelRatio: 2 };
  },
  showToast(opts) {
    toasts.push(opts && opts.title ? String(opts.title) : '');
  },
  showModal(opts) {
    modals.push(opts);
  },
  chooseMessageFile(opts) {
    if (!nextChosenFile) {
      if (opts && opts.fail) opts.fail({ errMsg: 'chooseMessageFile:fail cancel' });
      return;
    }
    const f = nextChosenFile;
    nextChosenFile = null;
    if (opts && opts.success) opts.success({ tempFiles: [f] });
  },
  getFileSystemManager() {
    return {
      accessSync(p) {
        fs.accessSync(p);
      },
      mkdirSync(p, recursive) {
        fs.mkdirSync(p, { recursive: !!recursive });
      },
      copyFileSync(src, dst) {
        fs.copyFileSync(src, dst);
      },
      statSync(p) {
        const s = fs.statSync(p);
        return { size: s.size, isDirectory: () => s.isDirectory() };
      },
      openSync({ filePath }) {
        return fs.openSync(filePath, 'r');
      },
      readSync({ fd, arrayBuffer, offset, length, position }) {
        const view = Buffer.from(arrayBuffer, offset || 0, length);
        const bytesRead = fs.readSync(fd, view, 0, length, position);
        return { bytesRead };
      },
      closeSync({ fd }) {
        fs.closeSync(fd);
      },
      readFileSync(p) {
        return toArrayBuffer(fs.readFileSync(p));
      },
      readFile({ filePath, position, length, success, fail }) {
        try {
          const full = fs.readFileSync(filePath);
          const pos = position || 0;
          const end = length !== undefined ? Math.min(full.length, pos + length) : full.length;
          const slice = full.subarray(pos, end);
          if (typeof success === 'function') success({ data: toArrayBuffer(slice) });
        } catch (err) {
          if (typeof fail === 'function') fail({ errMsg: err.message });
        }
      },
      unlinkSync(p) {
        fs.unlinkSync(p);
      },
    };
  },
  createSelectorQuery() {
    const q = {
      in() {
        return q;
      },
      select() {
        return q;
      },
      fields() {
        return q;
      },
      boundingClientRect() {
        return q;
      },
      exec(cb) {
        if (typeof cb === 'function') cb([null]);
      },
    };
    return q;
  },
};

let diffPageSpec = null;
global.Page = (spec) => {
  diffPageSpec = spec;
};

const store = require(path.join(root, 'utils/store.js'));
require(path.join(root, 'pages/diff/diff.js'));
assert(diffPageSpec, 'pages/diff/diff.js must register Page');

function createDiffPageInstance() {
  const page = {
    ...diffPageSpec,
    data: structuredClone(diffPageSpec.data),
    setData(patch, cb) {
      for (const [k, v] of Object.entries(patch || {})) {
        if (k.includes('.')) {
          const parts = k.split('.');
          let cur = this.data;
          for (let i = 0; i < parts.length - 1; i++) {
            if (!cur[parts[i]]) cur[parts[i]] = {};
            cur = cur[parts[i]];
          }
          cur[parts[parts.length - 1]] = structuredClone(v);
        } else {
          this.data[k] = structuredClone(v);
        }
      }
      if (typeof cb === 'function') cb();
    },
  };
  return page;
}

function evt(dataset) {
  return { currentTarget: { dataset } };
}

function waitUntil(condFn, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (condFn()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitUntil timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function writeTmpGds(fileName, cellsSpec) {
  const p = path.join(tmpDir, fileName);
  const bytes = buildGdsBytes(cellsSpec);
  fs.writeFileSync(p, bytes);
  return { path: p, name: fileName, size: bytes.length };
}

async function runTests() {
  // 构造全部合成 GDS 测试文件
  // 1) oldA: TOP(15x10) 引用 AUX(5x5)
  const rawOldA = writeTmpGds('oldA.gds', [
    { name: 'AUX', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
    {
      name: 'TOP',
      elements: [
        { kind: 'boundary', layer: 1, xy: rectXY(0, 0, 15000, 10000) },
        { kind: 'sref', sname: 'AUX', xy: [0, 20000] },
      ],
    },
  ]);
  // 2) newA: AUX(5x5 同形) + TOP(20x10)
  const rawNewA = writeTmpGds('newA.gds', [
    { name: 'AUX', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
    {
      name: 'TOP',
      elements: [
        { kind: 'boundary', layer: 1, xy: rectXY(0, 0, 20000, 10000) },
        { kind: 'sref', sname: 'AUX', xy: [0, 20000] },
      ],
    },
  ]);
  // 3) fileB: AUX(5x5 同形) + TOP(25x10, 仅相对 newA 的 TOP 宽 20->25 μm 有 1 处差异) + 独立可选单元 SUB_B(8x8)
  const rawB = writeTmpGds('fileB.gds', [
    { name: 'AUX', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
    { name: 'SUB_B', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 8000, 8000) }] },
    {
      name: 'TOP',
      elements: [
        { kind: 'boundary', layer: 1, xy: rectXY(0, 0, 25000, 10000) },
        { kind: 'sref', sname: 'AUX', xy: [0, 20000] },
      ],
    },
  ]);
  // 4) fileB_noAux: 不含 AUX；默认主顶层 TOP（权重大于单块独立子单元）与 AUX 几何完全同形(5x5)，另含 ALT_SAME(5x5) 和 ALT_DIFF(9x5)
  const rawBNoAux = writeTmpGds('fileB_noAux.gds', [
    { name: 'ALT_SAME', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
    { name: 'ALT_DIFF', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 9000, 5000) }] },
    {
      name: 'TOP',
      elements: [
        { kind: 'boundary', layer: 1, xy: rectXY(0, 0, 2500, 5000) },
        { kind: 'boundary', layer: 1, xy: rectXY(2500, 0, 5000, 5000) },
      ],
    },
  ]);

  // 5) newA_topOnly: 仅含一个 5×5 μm 的 TOP（恰好与 fileB 的 AUX 同形），用于复现换版后漏报
  const rawNewATopOnly = writeTmpGds('newA_topOnly.gds', [
    { name: 'TOP', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
  ]);
  // 6) newA_missingName: 仅含一个 5×5 μm 的 NEW_TOP（与 fileB_noAux 的默认 TOP 同形，但 B 中不存在 NEW_TOP）
  const rawNewAMissingName = writeTmpGds('newA_missingName.gds', [
    { name: 'NEW_TOP', elements: [{ kind: 'boundary', layer: 1, xy: rectXY(0, 0, 5000, 5000) }] },
  ]);

  const recOldA = store.importFile(rawOldA);
  const recNewA = store.importFile(rawNewA);
  const recB = store.importFile(rawB);
  const recBNoAux = store.importFile(rawBNoAux);
  const recNewATopOnly = store.importFile(rawNewATopOnly);
  const recNewAMissingName = store.importFile(rawNewAMissingName);

  // =========================================================================
  // T1 (P1 精确复现): 查看器带入 AUX -> 聊天导入替换 A -> 检出 TOP(20 vs 25 μm) 差异
  // =========================================================================
  {
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
    assert.strictEqual(page.data.fileA.id, recOldA.id);
    assert.strictEqual(page.data.cellA, 'AUX');

    // 通过聊天导入替换 A（传入 newA）
    nextChosenFile = rawNewA;
    await page.importForSlot(evt({ slot: 'A' }));
    assert.strictEqual(page.data.cellA, '', 'importForSlot(A) must clear stale cellA');

    // 选择 B（fileB）
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recB.id }));
    assert.strictEqual(page.data.cellB, '');

    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);

    assert.strictEqual(page.data.cellA, 'TOP', 'replaced A should compare TOP, not stale AUX');
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.diffSummary.status, 'diff');
    assert.strictEqual(page.data.diffSummary.partial, false);
    assert.strictEqual(page.data.diffCounts.all, 1, 'TOP 20um vs 25um must report 1 diff region');
    console.log('[PASS] T1: Viewer AUX -> chat import replaces A -> compares TOP/TOP and catches 20 vs 25 um diff');
  }

  // =========================================================================
  // T2 (P1 入口一致性): 查看器带入 AUX -> 最近文件列表替换 A -> 与聊天导入一致
  // =========================================================================
  {
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
    page.focusSlot(evt({ slot: 'A' }));
    page.pickLocalFile(evt({ id: recNewA.id }));
    assert.strictEqual(page.data.cellA, '', 'pickLocalFile(A) must clear stale cellA');

    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recB.id }));

    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);

    assert.strictEqual(page.data.cellA, 'TOP');
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.diffSummary.status, 'diff');
    assert.strictEqual(page.data.diffCounts.all, 1);
    console.log('[PASS] T2: Viewer AUX -> recent-file replaces A -> consistent with chat import (TOP/TOP diff=1)');
  }

  // =========================================================================
  // T3 (P1 互不干扰): 替换 B 不清除 A 的有效 AUX；替换 A 不清除 B 的有效 SUB_B（两种入口均覆盖）
  // =========================================================================
  {
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });

    // 3a) 聊天导入替换 B，不干扰 A 的 AUX
    nextChosenFile = rawB;
    await page.importForSlot(evt({ slot: 'B' }));
    assert.strictEqual(page.data.cellA, 'AUX', 'replacing B via chat import must preserve A cell=AUX');
    assert.strictEqual(page.data.cellB, '');

    // 3b) 最近文件再次替换 B，仍不干扰 A 的 AUX
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recB.id }));
    assert.strictEqual(page.data.cellA, 'AUX', 'replacing B via recent list must preserve A cell=AUX');
    assert.strictEqual(page.data.cellB, '');

    // 启动对比：A=AUX，B 自动匹配到同名 AUX（两版 AUX 同形 -> same, partial=false）
    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'AUX');
    assert.strictEqual(page.data.diffSummary.status, 'same');
    assert.strictEqual(page.data.diffSummary.partial, false);

    // 在视图页将 B 主动切到 SUB_B，再点换版本
    page.openCellDrawer(evt({ side: 'B' }));
    await page.pickDiffCell(evt({ name: 'SUB_B' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellB, 'SUB_B');

    page.backToPick();
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'SUB_B');

    // 3c) 聊天导入替换 A -> 清 cellA，不干扰 B 的 SUB_B
    nextChosenFile = rawNewA;
    await page.importForSlot(evt({ slot: 'A' }));
    assert.strictEqual(page.data.cellA, '', 'replacing A via chat import must clear cellA');
    assert.strictEqual(page.data.cellB, 'SUB_B', 'replacing A via chat import must preserve valid cellB=SUB_B');

    // 3d) 最近文件替换 B -> 清 cellB，不干扰 A 的当前选择
    page.setData({ cellA: 'AUX' });
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recB.id }));
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, '', 'replacing B via recent list must clear cellB');
    console.log('[PASS] T3: Replacing A or B via either entry clears only that slot cell and preserves the other side');
  }

  // =========================================================================
  // T4 (P2 匹配缺失): A=AUX，B 不含 AUX（默认 TOP 恰好与 AUX 同形）-> 必须持久显示替代并标为 partial，绝不输出完整 same
  // =========================================================================
  {
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recBNoAux.id }));

    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);

    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.headerFlags.cellFallback, true, 'headerFlags.cellFallback must be true');
    assert(page.data.cellFallbackText.includes('AUX') && page.data.cellFallbackText.includes('TOP'));
    assert.strictEqual(page.data.diffSummary.status, 'partial', 'auto-fallback match miss must NEVER report clean status=same');
    assert.strictEqual(page.data.diffSummary.partial, true);
    assert.strictEqual(page.data.diffSummary.isClean, false);
    assert(page.data.diffSummary.partialText.includes('未找到同名单元 AUX') && page.data.diffSummary.partialText.includes('TOP'));

    // 4a) 未确认前手动重扫仍保持 partial
    page.rescanAll();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.diffSummary.status, 'partial');
    assert.strictEqual(page.data.diffSummary.partial, true);
    assert.strictEqual(page.data.diffSummary.isClean, false);

    // 4b) 点换版本后再重新开始对比，未经确认的自动替代 TOP 不能被固化成“手动已选 TOP”
    page.backToPick();
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, '', 'unconfirmed auto-fallback cellB must be cleared on backToPick');
    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.diffSummary.status, 'partial');
    assert.strictEqual(page.data.diffSummary.partial, true);
    console.log('[PASS] T4: Missing auto-match target persistently flags cellFallback + partial (never clean same), survives rescan & backToPick');

    // =========================================================================
    // T5 (P2 用户确认与主动跨名比较): 确认当前替代单元 / 主动选 ALT_SAME / 主动选 ALT_DIFF
    // =========================================================================
    // 5a) 用户在 B 单元抽屉再次点击 TOP 确认该跨名组合 -> 清除替代告警，正常输出 same/partial=false
    page.openCellDrawer(evt({ side: 'B' }));
    await page.pickDiffCell(evt({ name: 'TOP' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.headerFlags.cellFallback, false);
    assert.strictEqual(page.data.cellFallbackText, '');
    assert.strictEqual(page.data.diffSummary.status, 'same');
    assert.strictEqual(page.data.diffSummary.partial, false);
    assert.strictEqual(page.data.diffSummary.isClean, true);

    // 5b) 用户主动跨名选择 B=ALT_SAME（与 A=AUX 同形）-> 完整无差异
    page.openCellDrawer(evt({ side: 'B' }));
    await page.pickDiffCell(evt({ name: 'ALT_SAME' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'ALT_SAME');
    assert.strictEqual(page.data.headerFlags.cellFallback, false);
    assert.strictEqual(page.data.diffSummary.status, 'same');
    assert.strictEqual(page.data.diffSummary.partial, false);

    // 5c) 用户主动跨名选择 B=ALT_DIFF（9x5 vs 5x5）-> 检出 1 处差异，partial=false
    page.openCellDrawer(evt({ side: 'B' }));
    await page.pickDiffCell(evt({ name: 'ALT_DIFF' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'ALT_DIFF');
    assert.strictEqual(page.data.headerFlags.cellFallback, false);
    assert.strictEqual(page.data.diffSummary.status, 'diff');
    assert.strictEqual(page.data.diffSummary.partial, false);
    assert.strictEqual(page.data.diffCounts.all, 1);

    // 5d) 处于 B 自动替代 TOP 状态时，把 A 主动切到 TOP -> 两边已同名，自动清除 B 的替代警告
    page.backToPick();
    page.setData({ cellA: 'AUX', cellB: '' });
    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.headerFlags.cellFallback, true);
    page.openCellDrawer(evt({ side: 'A' }));
    await page.pickDiffCell(evt({ name: 'TOP' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'TOP');
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.headerFlags.cellFallback, false);
    assert.strictEqual(page.data.diffSummary.status, 'diff');
    assert.strictEqual(page.data.diffSummary.partial, false);

    console.log('[PASS] T5: User-confirmed fallback & intentional cross-name cell comparison (ALT_SAME / ALT_DIFF / sync-A-to-TOP) all verified');
  }

  // =========================================================================
  // T6 (本轮 P1 精确复现): 查看器带入 A=AUX，首次自动匹配 AUX/AUX -> 点「换版本」->
  //    分别用最近文件与微信聊天替换 A（新 A 只有 5×5 TOP，与 B 的 AUX 同形；B 的 TOP 含 25×10 与位移后 AUX）
  //    -> 两入口均必须重新匹配为 TOP/TOP 并检出 2 处差异，不得错比 TOP/AUX 报 0 差异
  // =========================================================================
  for (const replaceMode of ['recent', 'chat']) {
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recB.id }));

    // 首次自动匹配为 AUX/AUX
    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, 'AUX');
    assert.strictEqual(page.data.cellSourceA, 'explicit');
    assert.strictEqual(page.data.cellSourceB, 'auto');
    assert.strictEqual(page.data.diffSummary.status, 'same');
    assert.strictEqual(page.data.diffSummary.partial, false);

    // 点「换版本」：成功自动匹配的 B 不得固化为手动选择
    page.backToPick();
    assert.strictEqual(page.data.cellA, 'AUX');
    assert.strictEqual(page.data.cellB, '', `[${replaceMode}] auto-matched cellB must be cleared on backToPick`);
    assert.strictEqual(page.data.cellSourceB, 'none');

    // 分别用最近文件 / 微信聊天替换 A
    if (replaceMode === 'recent') {
      page.focusSlot(evt({ slot: 'A' }));
      page.pickLocalFile(evt({ id: recNewATopOnly.id }));
    } else {
      nextChosenFile = rawNewATopOnly;
      await page.importForSlot(evt({ slot: 'A' }));
    }
    assert.strictEqual(page.data.cellA, '');
    assert.strictEqual(page.data.cellB, '');

    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellA, 'TOP', `[${replaceMode}] expected cellA=TOP`);
    assert.strictEqual(page.data.cellB, 'TOP', `[${replaceMode}] expected B to re-auto-match TOP (not stale AUX)`);
    assert.strictEqual(page.data.cellSourceA, 'auto');
    assert.strictEqual(page.data.cellSourceB, 'auto');
    assert.strictEqual(page.data.diffSummary.status, 'diff', `[${replaceMode}] expected status=diff on TOP/TOP`);
    assert.strictEqual(page.data.diffSummary.partial, false);
    assert.strictEqual(page.data.diffCounts.all, 2, `[${replaceMode}] expected 2 diff regions (25x10 rect + shifted AUX)`);
  }
  console.log('[PASS] T6: Post-backToPick A replacement (recent & chat) re-auto-matches B to TOP/TOP and catches 2 diffs');

  // =========================================================================
  // T7 (手选 B 保留): 用户明确手选 B（含点选当前自动匹配项升级为手选、或确认替代单元）后换 A，B 必须保留
  // =========================================================================
  {
    // 7a) 首次自动匹配 AUX/AUX 后，用户在 B 抽屉主动点选 AUX 升级为明确手选 -> 换版替 A -> B 仍保留 AUX
    for (const replaceMode of ['recent', 'chat']) {
      const page = createDiffPageInstance();
      page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
      page.focusSlot(evt({ slot: 'B' }));
      page.pickLocalFile(evt({ id: recB.id }));
      await page.startCompare();
      await waitUntil(() => page.data.diffSummary && !page.data.scanning);
      assert.strictEqual(page.data.cellSourceB, 'auto');

      // 用户主动在 B 抽屉点选 AUX（明确手选）
      page.openCellDrawer(evt({ side: 'B' }));
      await page.pickDiffCell(evt({ name: 'AUX' }));
      assert.strictEqual(page.data.cellSourceB, 'explicit');

      page.backToPick();
      assert.strictEqual(page.data.cellB, 'AUX', `[${replaceMode}] explicitly selected cellB=AUX must survive backToPick`);
      if (replaceMode === 'recent') {
        page.focusSlot(evt({ slot: 'A' }));
        page.pickLocalFile(evt({ id: recNewATopOnly.id }));
      } else {
        nextChosenFile = rawNewATopOnly;
        await page.importForSlot(evt({ slot: 'A' }));
      }
      assert.strictEqual(page.data.cellA, '');
      assert.strictEqual(page.data.cellB, 'AUX', `[${replaceMode}] replacing A must preserve explicitly selected cellB=AUX`);
      assert.strictEqual(page.data.cellSourceB, 'explicit');

      await page.startCompare();
      await waitUntil(() => page.data.diffSummary && !page.data.scanning);
      assert.strictEqual(page.data.cellA, 'TOP');
      assert.strictEqual(page.data.cellB, 'AUX');
      assert.strictEqual(page.data.cellSourceB, 'explicit');
      assert.strictEqual(page.data.headerFlags.cellFallback, false);
      assert.strictEqual(page.data.diffSummary.status, 'same');
      assert.strictEqual(page.data.diffSummary.partial, false);
    }

    // 7b) 用户明确确认 B 的自动替代 TOP 后，换版替 A 仍保留已确认的 B=TOP
    const page = createDiffPageInstance();
    page.onLoad({ baseId: recOldA.id, baseCell: 'AUX' });
    page.focusSlot(evt({ slot: 'B' }));
    page.pickLocalFile(evt({ id: recBNoAux.id }));
    await page.startCompare();
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellSourceB, 'fallback');

    page.openCellDrawer(evt({ side: 'B' }));
    await page.pickDiffCell(evt({ name: 'TOP' }));
    await waitUntil(() => page.data.diffSummary && !page.data.scanning);
    assert.strictEqual(page.data.cellSourceB, 'explicit');

    page.backToPick();
    assert.strictEqual(page.data.cellB, 'TOP');
    page.focusSlot(evt({ slot: 'A' }));
    page.pickLocalFile(evt({ id: recNewAMissingName.id }));
    assert.strictEqual(page.data.cellB, 'TOP');
    assert.strictEqual(page.data.cellSourceB, 'explicit');
    console.log('[PASS] T7: Explicitly selected or confirmed B cell is preserved across backToPick & A replacement (recent & chat)');
  }

  // =========================================================================
  // T8 (A 换版或视图内切换 A 导致重新匹配 B 且 B 缺同名单元): 仍必须标为未确认替代 partial（绝不报完整 same）
  // =========================================================================
  {
    // 8a) 换版后新 A 顶层为 NEW_TOP（5×5），B（fileB_noAux）无 NEW_TOP 回退到同形 TOP（5×5）-> partial
    const page1 = createDiffPageInstance();
    page1.onLoad({ baseId: recOldA.id, baseCell: 'TOP' });
    page1.focusSlot(evt({ slot: 'B' }));
    page1.pickLocalFile(evt({ id: recBNoAux.id }));
    await page1.startCompare();
    await waitUntil(() => page1.data.diffSummary && !page1.data.scanning);
    assert.strictEqual(page1.data.cellSourceB, 'auto');

    page1.backToPick();
    page1.focusSlot(evt({ slot: 'A' }));
    page1.pickLocalFile(evt({ id: recNewAMissingName.id }));
    await page1.startCompare();
    await waitUntil(() => page1.data.diffSummary && !page1.data.scanning);
    assert.strictEqual(page1.data.cellA, 'NEW_TOP');
    assert.strictEqual(page1.data.cellB, 'TOP');
    assert.strictEqual(page1.data.cellSourceB, 'fallback');
    assert.strictEqual(page1.data.headerFlags.cellFallback, true);
    assert.strictEqual(page1.data.diffSummary.status, 'partial');
    assert.strictEqual(page1.data.diffSummary.partial, true);
    assert.strictEqual(page1.data.diffSummary.isClean, false);
    assert(page1.data.diffSummary.partialText.includes('NEW_TOP') && page1.data.diffSummary.partialText.includes('TOP'));

    // 8b) 视图内从 A=TOP/B=TOP(auto) 直接把 A 切到 AUX（B 无 AUX 且未手选）-> B 重新匹配并标记未确认替代 partial
    const page2 = createDiffPageInstance();
    page2.onLoad({ baseId: recOldA.id });
    page2.focusSlot(evt({ slot: 'B' }));
    page2.pickLocalFile(evt({ id: recBNoAux.id }));
    await page2.startCompare();
    await waitUntil(() => page2.data.diffSummary && !page2.data.scanning);
    assert.strictEqual(page2.data.cellA, 'TOP');
    assert.strictEqual(page2.data.cellB, 'TOP');
    assert.strictEqual(page2.data.cellSourceB, 'auto');

    page2.openCellDrawer(evt({ side: 'A' }));
    await page2.pickDiffCell(evt({ name: 'AUX' }));
    await waitUntil(() => page2.data.diffSummary && !page2.data.scanning);
    assert.strictEqual(page2.data.cellA, 'AUX');
    assert.strictEqual(page2.data.cellB, 'TOP');
    assert.strictEqual(page2.data.cellSourceA, 'explicit');
    assert.strictEqual(page2.data.cellSourceB, 'fallback');
    assert.strictEqual(page2.data.headerFlags.cellFallback, true);
    assert.strictEqual(page2.data.diffSummary.status, 'partial');
    assert.strictEqual(page2.data.diffSummary.partial, true);
    assert.strictEqual(page2.data.diffSummary.isClean, false);
    console.log('[PASS] T8: Re-matching B on new A or view-stage A switch flags missing target as partial (never clean same)');
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL CELL SELECTION REGRESSION TESTS PASSED!');
}

runTests().catch((err) => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (e) {}
  console.error(err);
  process.exit(1);
});
