/**
 * GDSView 可重复离线回归测试套件（零网络、零外部依赖）
 * 运行方式：node tests/diff-regression.cjs
 *
 * 覆盖范围：
 * 1) 70×70 格（1 μm 方块，缺第 66 行第 12 列，0 起算）重叠候选分帧续扫：
 *    正序 / 倒序 / A-B 互换均检出唯一 1×1 μm 缺口，支持极短时间片多帧续扫；
 * 2) 等价版图零误报：完整 70×70（4900 块）+ 实心方形 vs 4900 块、无孔重叠拼接、完全相同版图；
 * 3) 重叠候选预算上限触发时诚实返回 partial（绝不返回完整无差异 same）并附带明确原因；
 * 4) 1/2/3 nm 边界容差对照：明确固定当前 1 nm 边界判定容差下的缝、孔、单边位移预期；
 * 5) 上轮审阅回归防退化：6×6 μm 重叠围孔、STRANS 绝对倍率/绝对角度（含镜像与 AREF）、缺失/循环引用部分结果透传。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const gds = require(path.join(root, 'utils/gds.js'));
const diff = require(path.join(root, 'utils/diff.js'));
const drc = require(path.join(root, 'utils/drc.js'));

// --- 辅助：构造测试场景（1 nm 数据库单位） ---
function rectF64(x0, y0, x1, y1) {
  return new Float64Array([x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]);
}

function makeScene(polys) {
  const lib = {
    libname: 'REGR',
    units: [0.001, 1e-9],
    bytes: 1024,
    textCount: 0,
    cells: {
      TOP: {
        name: 'TOP',
        elements: polys.map((pts) => ({ kind: 'poly', layer: 1, datatype: 0, pts })),
      },
    },
  };
  return gds.flatten(lib, { maxVerts: 500000 });
}

function runDiff(sceneA, sceneB, opts, stepMs) {
  const ctx = diff.buildDiffContext(sceneA, sceneB);
  let res = null;
  let steps = 0;
  const runner = diff.createDiffRunner(ctx, opts || {}, {
    onDone: (r) => {
      res = r;
    },
  });
  const budget = stepMs > 0 ? stepMs : 1000;
  while (!runner.step(budget)) {
    steps++;
  }
  steps++;
  assert(res, 'diff runner must invoke onDone');
  return { res, steps, ctx };
}

// --- 辅助：极简 GDSII 二进制编码器（用于真实二进制 STRANS / 缺失 / 循环引用测试） ---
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

function recU2(tag, val) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(val & 0xffff, 0);
  return rec(tag, b);
}

function recI4(tag, vals) {
  const b = Buffer.alloc(vals.length * 4);
  vals.forEach((v, i) => b.writeInt32BE(Math.round(v), i * 4));
  return rec(tag, b);
}

function buildGdsBuffer(cellsSpec) {
  const chunks = [
    recI2(0x0002, 600),
    rec(0x0102, Buffer.alloc(24)),
    recStr(0x0206, 'REGR_BIN'),
    rec(0x0305, Buffer.concat([gdsReal8(1e-3), gdsReal8(1e-9)])),
  ];
  for (const cell of cellsSpec) {
    chunks.push(rec(0x0502, Buffer.alloc(24)));
    chunks.push(recStr(0x0606, cell.name));
    for (const el of cell.elements) {
      if (el.kind === 'boundary') {
        chunks.push(rec(0x0800), recI2(0x0d02, el.layer || 1), recI2(0x0e02, el.datatype || 0), recI4(0x1003, el.xy), rec(0x1100));
      } else if (el.kind === 'sref') {
        chunks.push(rec(0x0a00), recStr(0x1206, el.sname));
        if (el.strans !== undefined) chunks.push(recU2(0x1a01, el.strans));
        if (el.mag !== undefined) chunks.push(rec(0x1b05, gdsReal8(el.mag)));
        if (el.angle !== undefined) chunks.push(rec(0x1c05, gdsReal8(el.angle)));
        chunks.push(recI4(0x1003, el.xy || [0, 0]), rec(0x1100));
      } else if (el.kind === 'aref') {
        chunks.push(rec(0x0b00), recStr(0x1206, el.sname));
        if (el.strans !== undefined) chunks.push(recU2(0x1a01, el.strans));
        if (el.mag !== undefined) chunks.push(rec(0x1b05, gdsReal8(el.mag)));
        if (el.angle !== undefined) chunks.push(rec(0x1c05, gdsReal8(el.angle)));
        chunks.push(recI2(0x1302, el.cols, el.rows), recI4(0x1003, el.xy), rec(0x1100));
      }
    }
    chunks.push(rec(0x0700));
  }
  chunks.push(rec(0x0400));
  const buf = Buffer.concat(chunks);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// =========================================================================
// 1. 70×70 格（缺第 66 行第 12 列，共 4899 块）：正序、倒序、A/B 互换 + 分帧续扫
// =========================================================================
function buildGrid70Tiles(skipRow, skipCol, reverse) {
  const tiles = [];
  for (let row = 0; row < 70; row++) {
    for (let col = 0; col < 70; col++) {
      if (row === skipRow && col === skipCol) continue;
      tiles.push(rectF64(col * 1000, row * 1000, (col + 1) * 1000, (row + 1) * 1000));
    }
  }
  if (reverse) tiles.reverse();
  return tiles;
}

{
  const solid70 = rectF64(0, 0, 70000, 70000);
  const tilesFwd = buildGrid70Tiles(66, 12, false);
  const tilesRev = buildGrid70Tiles(66, 12, true);
  assert.strictEqual(tilesFwd.length, 4899);
  assert.strictEqual(tilesRev.length, 4899);

  const sceneAFwd = makeScene([...tilesFwd, solid70]);
  const sceneBFwd = makeScene(tilesFwd);
  const sceneARev = makeScene([...tilesRev, solid70]);
  const sceneBRev = makeScene(tilesRev);

  const verifySingleHole = (label, res, expectedKind) => {
    assert.strictEqual(res.status, 'diff', `${label}: expected status=diff, got ${res.status}`);
    assert.strictEqual(res.partial, false, `${label}: expected partial=false`);
    assert.strictEqual(res.overlapTruncated, false, `${label}: expected overlapTruncated=false`);
    assert.strictEqual(res.regions.length, 1, `${label}: expected 1 diff region, got ${res.regions.length}`);
    const reg = res.regions[0];
    assert.strictEqual(reg.kind, expectedKind, `${label}: expected kind=${expectedKind}, got ${reg.kind}`);
    assert(Math.abs(reg.absXUm - 12.5) <= 0.05, `${label}: expected absXUm≈12.5, got ${reg.absXUm}`);
    assert(Math.abs(reg.absYUm - 66.5) <= 0.05, `${label}: expected absYUm≈66.5, got ${reg.absYUm}`);
    const w = reg.x1 - reg.x0;
    const h = reg.y1 - reg.y0;
    assert(w >= 1.0 - 1e-6 && w <= 1.6 && h >= 1.0 - 1e-6 && h <= 1.6, `${label}: expected ~1x1um hole box (with <=0.25um edge highlight pad), got ${w}x${h}`);
  };

  // 1a) 正序 A vs B（删除 1×1 μm 方孔）
  const rFwd = runDiff(sceneAFwd, sceneBFwd, {}, 1000);
  verifySingleHole('70x70 forward A->B', rFwd.res, 'del');

  // 1b) 正序 B vs A（互换 A/B：新增 1×1 μm 方孔）
  const rFwdSwap = runDiff(sceneBFwd, sceneAFwd, {}, 1000);
  verifySingleHole('70x70 forward B->A (swapped)', rFwdSwap.res, 'add');

  // 1c) 倒序 A vs B
  const rRev = runDiff(sceneARev, sceneBRev, {}, 1000);
  verifySingleHole('70x70 reverse A->B', rRev.res, 'del');

  // 1d) 倒序 B vs A（互换 A/B）
  const rRevSwap = runDiff(sceneBRev, sceneARev, {}, 1000);
  verifySingleHole('70x70 reverse B->A (swapped)', rRevSwap.res, 'add');

  // 1e) 极短时间片（1 ms）验证分帧续扫产出完全一致结果
  const rSliced = runDiff(sceneAFwd, sceneBFwd, { sliceMs: 4 }, 1);
  verifySingleHole('70x70 time-sliced (1ms/step)', rSliced.res, 'del');
  assert(rSliced.steps > 1, `expected multi-slice execution (>1 step), got ${rSliced.steps}`);

  console.log(`[PASS] 1. 70x70 grid (4899 tiles, missing r66/c12): fwd/rev/swapped/sliced(${rSliced.steps} steps) all found exact 1x1um hole`);

  // =========================================================================
  // 2. 等价版图零误报（完整 70×70 4900 块 + 实心方形 vs 4900 块）
  // =========================================================================
  const tilesFull = buildGrid70Tiles(-1, -1, false);
  assert.strictEqual(tilesFull.length, 4900);
  const sceneFullPlus = makeScene([...tilesFull, solid70]);
  const sceneFullTiles = makeScene(tilesFull);

  const eq1 = runDiff(sceneFullPlus, sceneFullTiles, {}, 1000).res;
  const eq2 = runDiff(sceneFullTiles, sceneFullPlus, {}, 1000).res;
  assert.strictEqual(eq1.status, 'same', `equivalent 4900+solid vs 4900 A->B must be same, got ${eq1.status}`);
  assert.strictEqual(eq1.regions.length, 0);
  assert.strictEqual(eq1.partial, false);
  assert.strictEqual(eq2.status, 'same', `equivalent 4900 vs 4900+solid B->A must be same, got ${eq2.status}`);
  assert.strictEqual(eq2.regions.length, 0);
  assert.strictEqual(eq2.partial, false);
  console.log('[PASS] 2. Equivalent 70x70 layout (4900 tiles + solid vs 4900 tiles): 0 false positives in both directions');

  // =========================================================================
  // 3. 重叠候选预算触发诚实性：绝不静默返回完整无差异 same
  // =========================================================================
  // 3a) maxOverlapExpand=1000 在正序 A->B 与 B->A（分别触发 overlapExpA2B 与 overlapExpB2A）均必须返回 partial 且给出明确原因
  for (const [label, s1, s2] of [
    ['trunc A->B', sceneAFwd, sceneBFwd],
    ['trunc B->A', sceneBFwd, sceneAFwd],
  ]) {
    const truncRes = runDiff(s1, s2, { maxOverlapExpand: 1000 }, 1000).res;
    assert.notStrictEqual(truncRes.status, 'same', `${label}: budget truncation must NEVER return full clean status=same`);
    assert.strictEqual(truncRes.status, 'partial', `${label}: expected status=partial on truncation with 0 hits, got ${truncRes.status}`);
    assert.strictEqual(truncRes.partial, true);
    assert.strictEqual(truncRes.overlapTruncated, true);
    assert(
      truncRes.partialReasons.some((r) => r.includes('重叠候选图元超过单次预算上限')),
      `${label}: partialReasons must explain overlap truncation, got: ${JSON.stringify(truncRes.partialReasons)}`
    );
  }

  // 3b) 恰好不越界（maxOverlapExpand=4899）不应误报截断
  const exactFitRes = runDiff(sceneAFwd, sceneBFwd, { maxOverlapExpand: 4899 }, 1000).res;
  assert.strictEqual(exactFitRes.overlapTruncated, false, 'exact fit maxOverlapExpand=4899 must not mark truncated');
  verifySingleHole('70x70 exact-fit budget=4899', exactFitRes, 'del');

  console.log('[PASS] 3. Overlap budget truncation honestly reports partial + reason (never clean same), exact-fit does not false-trigger');
}

// =========================================================================
// 4. 1 / 2 / 3 nm 缝、孔与单边位移对照（固定当前 1 nm 边界判定容差语义）
// =========================================================================
{
  const solid20 = makeScene([rectF64(0, 0, 20000, 20000)]);

  // 当前规则：tolUm = 1 nm（0.001 μm）为单侧边界判定容差，两侧轮廓各含 1 nm 覆盖容差：
  // - 贯穿缝（slit）与内孔（hole）：1 nm / 2 nm 被双侧边界容差吸收 -> same；3 nm 超过双侧容差 -> diff
  // - 单边外扩/内缩位移（edge shift）：1 / 2 / 3 nm 均稳定检出 -> diff
  const expected = {
    1: { slit: 'same', hole: 'same', shift: 'diff' },
    2: { slit: 'same', hole: 'same', shift: 'diff' },
    3: { slit: 'diff', hole: 'diff', shift: 'diff' },
  };

  for (const nm of [1, 2, 3]) {
    const slit = makeScene([rectF64(0, 0, 10000, 20000), rectF64(10000 + nm, 0, 20000, 20000)]);
    const hole = makeScene([
      rectF64(0, 0, 10000, 20000),
      rectF64(10000 + nm, 0, 20000, 20000),
      rectF64(0, 0, 20000, 10000),
      rectF64(0, 10000 + nm, 20000, 20000),
    ]);
    const shift = makeScene([rectF64(0, 0, 20000 + nm, 20000)]);

    for (const [kind, target] of [
      ['slit', slit],
      ['hole', hole],
      ['shift', shift],
    ]) {
      const rAB = runDiff(solid20, target, {}, 1000).res;
      const rBA = runDiff(target, solid20, {}, 1000).res;
      assert.strictEqual(rAB.tolUm, 0.001, 'default boundary tolerance should be 1 nm (0.001 um)');
      assert.strictEqual(rAB.status, expected[nm][kind], `${nm}nm ${kind} A->B expected ${expected[nm][kind]}, got ${rAB.status}`);
      assert.strictEqual(rBA.status, expected[nm][kind], `${nm}nm ${kind} B->A expected ${expected[nm][kind]}, got ${rBA.status}`);
    }
  }
  console.log('[PASS] 4. 1/2/3 nm controls locked (tolUm=1nm boundary tolerance): slit/hole [1:same, 2:same, 3:diff], edge-shift [1/2/3:diff]');
}

// =========================================================================
// 5. 界面口径核验 + 上轮审阅项回归（6×6 μm 围孔、STRANS 镜像+AREF、缺失/循环引用）
// =========================================================================
{
  const diffPageJs = fs.readFileSync(path.join(root, 'pages/diff/diff.js'), 'utf8');
  const diffPageWxml = fs.readFileSync(path.join(root, 'pages/diff/diff.wxml'), 'utf8');
  assert(diffPageJs.includes('边界容差'), 'pages/diff/diff.js should explicitly label 边界容差');
  assert(
    diffPageWxml.includes('边界容差') && diffPageWxml.includes('不等于最小可检缝宽/孔径'),
    'pages/diff/diff.wxml disclaimer should clarify boundary tolerance != min detectable gap/hole'
  );

  // 5a) 镜像父级 + AREF + absMag + absAngle 组合验证
  // 父 SREF: refl=true (0x8000), mag=2, angle=90deg
  // 子 AREF: absMag=true & absAngle=true (0x0006), mag=1, angle=0deg, 2x1 阵列（父局部列步进 5um）
  // 叶子 BAR: [0,0]..[2,1] um；经父镜像与子绝对角度 0deg 后，effRefl=true (y->-y), effAng=0, effMag=1 -> 每块尺寸精确 2×1 um
  // 父矩阵 pm = 2 * R(90) * ReflX = [0, 2, 2, 0, 0, 0]，故父局部 (5um, 0) 映射到世界 (0, 10um)
  const barXY = [0, 0, 2000, 0, 2000, 1000, 0, 1000, 0, 0];
  const sCombo = gds.loadGds(
    buildGdsBuffer([
      { name: 'BAR', elements: [{ kind: 'boundary', layer: 1, xy: barXY }] },
      {
        name: 'MID',
        elements: [{ kind: 'aref', sname: 'BAR', strans: 0x0006, mag: 1.0, angle: 0.0, cols: 2, rows: 1, xy: [0, 0, 10000, 0, 0, 5000] }],
      },
      {
        name: 'TOP',
        elements: [{ kind: 'sref', sname: 'MID', strans: 0x8000, mag: 2.0, angle: 90.0, xy: [0, 0] }],
      },
    ])
  );
  assert.strictEqual(sCombo.stats.polys, 2);
  const L1 = sCombo.layers[0];
  const b0W = (L1.bb[2] - L1.bb[0]) * sCombo.dbUnitUm;
  const b0H = (L1.bb[3] - L1.bb[1]) * sCombo.dbUnitUm;
  const b1Y1 = (sCombo.origin.y + L1.bb[7]) * sCombo.dbUnitUm;
  assert(Math.abs(b0W - 2.0) < 1e-6 && Math.abs(b0H - 1.0) < 1e-6, `reflected parent + AREF absMag|absAngle expected 2x1um, got ${b0W}x${b0H}`);
  assert(Math.abs(b1Y1 - 10.0) < 1e-6, `reflected 90deg 2x parent should map col step (5,0) to y=10um, got ${b1Y1}`);

  // 5b) 缺失与循环引用在 DRC 与 A/B Diff 中保持 partial
  const sBroken = gds.loadGds(
    buildGdsBuffer([
      {
        name: 'LOOP',
        elements: [
          { kind: 'boundary', layer: 1, xy: [4000, 0, 5000, 0, 5000, 1000, 4000, 1000, 4000, 0] },
          { kind: 'sref', sname: 'TOP', xy: [0, 0] },
        ],
      },
      {
        name: 'TOP',
        elements: [
          { kind: 'boundary', layer: 1, xy: [0, 0, 2000, 0, 2000, 2000, 0, 2000, 0, 0] },
          { kind: 'sref', sname: 'GHOST', xy: [0, 0] },
          { kind: 'sref', sname: 'LOOP', xy: [0, 0] },
        ],
      },
    ]),
    { topCell: 'TOP' }
  );
  assert.strictEqual(sBroken.stats.missingRefHit, 1);
  assert.strictEqual(sBroken.stats.cycleRefHit, 1);
  const diffBroken = runDiff(sBroken, sBroken, {}, 1000).res;
  assert.strictEqual(diffBroken.status, 'partial');
  assert.strictEqual(diffBroken.partial, true);
  let drcBroken = null;
  const drcRunner = drc.createDrcRunner(
    sBroken,
    { enableWidth: true, minWidthUm: 0.1, enableSpace: false, enableAngle: false, enableOverlap: false, enableBreak: false },
    { onDone: (r) => (drcBroken = r) }
  );
  while (!drcRunner.step(1000)) {}
  assert.strictEqual(drcBroken.status, 'partial');
  assert.strictEqual(drcBroken.partial, true);

  console.log('[PASS] 5. UI tolerance wording, reflected+AREF STRANS combo, & missing/cyclic ref partial status verified');
}

console.log('ALL REGRESSION TESTS IN tests/diff-regression.cjs PASSED!');
