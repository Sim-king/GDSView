const store = require('../../utils/store');
const gds = require('../../utils/gds');
const layersUtil = require('../../utils/layers');
const diffUtil = require('../../utils/diff');
const diffRenderer = require('../../utils/diff-renderer');
const orientation = require('../../utils/orientation');

const MAX_VERTS = 10000000;
const DARK_BG_KEY = 'gds_dark_bg';

function dist(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy) || 1;
}

function formatScaleLabel(um) {
  if (!isFinite(um) || um <= 0) return '';
  const clean = (v) => v.toFixed(2).replace(/\.?0+$/, '');
  if (um >= 1000) return clean(um / 1000) + ' mm';
  if (um >= 1) return clean(um) + ' μm';
  return Math.round(um * 1000) + ' nm';
}

function computeNiceScaleBar(scalePxPerUm) {
  if (!scalePxPerUm || !isFinite(scalePxPerUm) || scalePxPerUm <= 0) {
    return { width: 0, label: '' };
  }
  const targetPx = 86;
  const rawUm = targetPx / scalePxPerUm;
  if (!(rawUm > 0) || !isFinite(rawUm)) return { width: 0, label: '' };
  const exp = Math.floor(Math.log10(rawUm));
  const base = Math.pow(10, exp);
  const steps = [1, 2, 5, 10];
  let bestUm = base;
  let bestDiff = Infinity;
  for (let i = 0; i < steps.length; i++) {
    const cand = steps[i] * base;
    const px = cand * scalePxPerUm;
    if (px >= 42 && px <= 130) {
      const d = Math.abs(px - targetPx);
      if (d < bestDiff) {
        bestDiff = d;
        bestUm = cand;
      }
    }
  }
  return {
    width: Math.max(24, Math.min(140, Math.round(bestUm * scalePxPerUm))),
    label: formatScaleLabel(bestUm),
  };
}

function formatCoordPair(xUm, yUm) {
  const fmt = (v) => {
    if (!isFinite(v)) return '0';
    const s = v.toFixed(Math.abs(v) >= 10 ? 2 : 3).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
  };
  return fmt(xUm) + ', ' + fmt(yUm);
}

function formatFileMeta(f) {
  let detail = '';
  if (f && f.meta) {
    detail =
      layersUtil.formatLength(f.meta.wUm || 0) +
      '×' +
      layersUtil.formatLength(f.meta.hUm || 0) +
      ' · ' +
      (f.meta.layers || 0) +
      '层';
  }
  return {
    id: f.id,
    name: f.name,
    path: f.path,
    size: f.size || 0,
    sizeText: store.formatSize(f.size),
    detail,
  };
}

Page({
  data: {
    step: 'pick', // 'pick' | 'view'
    pickingSlot: 'A',
    fileA: null,
    fileB: null,
    cellA: '',
    cellB: '',
    cellSourceA: 'none', // 'none' | 'explicit' | 'auto' | 'fallback'
    cellSourceB: 'none', // 'none' | 'explicit' | 'auto' | 'fallback'
    cellsA: [],
    cellsB: [],
    cellDrawerOpen: false,
    cellDrawerSide: 'A',
    cellDrawerList: [],
    localFiles: [],
    busy: false,
    busyText: '',

    viewMode: 'xor', // 'xor' | 'diffOnly' | 'overlay' | 'onlyA' | 'onlyB'
    xorSupported: true,
    canvasError: '',
    darkBg: false,
    cvW: 375,
    cvH: 480,
    isLandscape: false,
    manualRotated: false,
    shellStyle: '',
    scaleText: '',
    scaleBar: { width: 0, label: '' },
    headerFlags: { incomplete: false, depthExceeded: false, refIncomplete: false, cellFallback: false, sampled: false },
    cellFallbackText: '',
    cellFallbackSide: '',
    scanScopeText: '',
    scanStale: false,

    unifiedLayers: [],
    visibleLayerCount: 0,
    hasHiddenLayers: false,
    layerDrawerOpen: false,
    diffDrawerOpen: false,
    drawerBodyH: 240,

    scanning: false,
    scanProgress: { percent: 0, stageText: '' },
    diffSummary: null,
    diffCounts: { all: 0, del: 0, add: 0, mod: 0 },
    diffFilter: 'all',
    filteredDiffs: [],
    activeDiffIdx: -1,
    activeDiff: null,
    markersVisible: true,
    markersView: [],
    focusView: null,
  },

  onLoad(options) {
    let darkBg = false;
    try {
      darkBg = !!wx.getStorageSync(DARK_BG_KEY);
    } catch (e) {}
    this.darkBg = darkBg;
    this.manualRotated = false;
    this.orientState = orientation.computeLayoutState(orientation.readWindowMetrics(), false);
    this.setData({
      darkBg,
      isLandscape: this.orientState.isLandscape,
      manualRotated: false,
      shellStyle: this.orientState.shellStyle,
    });

    this.diffCtx = null;
    this.diffRegions = [];
    this.diffActiveIdx = -1;
    this.diffRunner = null;
    this.diffSilentCancel = false;
    this.ctx = null;
    this.canvasNode = null;
    this.xorBuffers = null;
    this.previewCanvas = null;
    this.previewCtx = null;
    this.previewView = null;
    this.cvW = 0;
    this.cvH = 0;
    this.dpr = 1;
    this.topOffset = 0;
    this.leftOffset = 0;
    this.scale = 1; // px per um
    this.fitScale = 1;
    this.cx = 0; // shared world um
    this.cy = 0;
    this.touch = null;
    this.dirtyTimer = null;
    this.previewAt = 0;
    this.overlayAt = 0;
    this.initSeq = 0;
    this.cellSource = { A: 'none', B: 'none' };
    this.cellFallback = { A: null, B: null };

    this.refreshLocalFiles();

    // 若从版图预览页带入基准文件与当前单元，自动填入旧版 A 并聚焦选择新版 B
    const baseId = options && options.baseId ? String(options.baseId) : '';
    const baseCell = options && options.baseCell ? decodeURIComponent(String(options.baseCell)) : '';
    if (baseId) {
      const hit = (this.data.localFiles || []).find((f) => String(f.id) === baseId);
      if (hit) {
        const srcA = baseCell ? 'explicit' : 'none';
        this.cellSource.A = srcA;
        this.setData({ fileA: hit, cellA: baseCell, cellSourceA: srcA, pickingSlot: 'B' });
      }
    }
  },

  onResize(res) {
    const metrics = orientation.readWindowMetrics(res);
    if (this.orientState && metrics.sysLandscape !== this.orientState.sysLandscape) {
      this.manualRotated = false;
    }
    this.applyOrientationChange(metrics);
  },

  toggleRotate() {
    this.manualRotated = !this.manualRotated;
    this.applyOrientationChange(orientation.readWindowMetrics());
  },

  applyOrientationChange(metrics) {
    const next = orientation.computeLayoutState(metrics, this.manualRotated);
    const prev = this.orientState;
    const same =
      prev &&
      prev.winW === next.winW &&
      prev.winH === next.winH &&
      prev.isLandscape === next.isLandscape &&
      prev.manualRotated === next.manualRotated;
    this.orientState = next;
    if (same) return;

    const wasAtFit = !!(
      this.diffCtx &&
      this.fitScale > 0 &&
      Math.abs(this.scale - this.fitScale) <= this.fitScale * 0.08
    );
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.setData(
      {
        isLandscape: next.isLandscape,
        manualRotated: next.manualRotated,
        shellStyle: next.shellStyle,
      },
      () => {
        if (this.data.step !== 'view' || !this.diffCtx) return;
        this.resizeTimer = setTimeout(() => {
          this.resizeTimer = null;
          if (this.data.step !== 'view' || !this.diffCtx) return;
          this.initCanvas(!wasAtFit, true);
        }, 40);
      }
    );
  },

  onUnload() {
    this.initSeq = (this.initSeq || 0) + 1;
    this.stopDiffRunner(true);
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.ctx = null;
    this.canvasNode = null;
    this.xorBuffers = null;
    this.previewCanvas = null;
    this.previewCtx = null;
    this.diffCtx = null;
  },

  refreshLocalFiles() {
    const raw = store.list();
    const localFiles = raw.map(formatFileMeta);
    this.setData({ localFiles });
  },

  focusSlot(e) {
    const slot = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.slot;
    if (slot === 'A' || slot === 'B') this.setData({ pickingSlot: slot });
  },

  // 统一处理 A/B 槽位文件替换（最近文件与微信聊天导入共用）：
  // 替换哪一侧就清除该侧旧单元选择；若替换 A 且 B 未由用户明确选择（仅自动匹配或未确认替代），同步清空 B 的自动匹配状态以便按新 A 重新匹配，手选 B 完整保留。
  assignSlotFile(slot, fileItem) {
    if (!fileItem) return;
    if (!this.cellSource) this.cellSource = { A: 'none', B: 'none' };
    if (!this.cellFallback) this.cellFallback = { A: null, B: null };
    if (slot === 'A') {
      this.cellSource.A = 'none';
      this.cellFallback.A = null;
      const patch = {
        fileA: fileItem,
        cellA: '',
        cellSourceA: 'none',
        pickingSlot: this.data.fileB ? 'A' : 'B',
      };
      if (this.cellSource.B !== 'explicit') {
        this.cellSource.B = 'none';
        this.cellFallback.B = null;
        patch.cellB = '';
        patch.cellSourceB = 'none';
      }
      this.setData(patch);
    } else if (slot === 'B') {
      this.cellSource.B = 'none';
      this.cellFallback.B = null;
      this.setData({
        fileB: fileItem,
        cellB: '',
        cellSourceB: 'none',
        pickingSlot: this.data.fileA ? 'B' : 'A',
      });
    }
  },

  clearSlot(e) {
    const slot = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.slot;
    if (!this.cellSource) this.cellSource = { A: 'none', B: 'none' };
    if (!this.cellFallback) this.cellFallback = { A: null, B: null };
    if (slot === 'A') {
      this.cellSource.A = 'none';
      this.cellFallback.A = null;
      const patch = { fileA: null, cellA: '', cellSourceA: 'none', pickingSlot: 'A' };
      if (this.cellSource.B !== 'explicit') {
        this.cellSource.B = 'none';
        this.cellFallback.B = null;
        patch.cellB = '';
        patch.cellSourceB = 'none';
      }
      this.setData(patch);
    } else if (slot === 'B') {
      this.cellSource.B = 'none';
      this.cellFallback.B = null;
      this.setData({ fileB: null, cellB: '', cellSourceB: 'none', pickingSlot: 'B' });
    }
  },

  swapSlots() {
    if (!this.cellSource) this.cellSource = { A: 'none', B: 'none' };
    this.cellFallback = { A: null, B: null };
    const nextSrcA = this.cellSource.B === 'explicit' ? 'explicit' : 'none';
    const nextSrcB = this.cellSource.A === 'explicit' ? 'explicit' : 'none';
    const nextCellA = nextSrcA === 'explicit' ? this.data.cellB : '';
    const nextCellB = nextSrcB === 'explicit' ? this.data.cellA : '';
    this.cellSource = { A: nextSrcA, B: nextSrcB };
    this.setData({
      fileA: this.data.fileB,
      fileB: this.data.fileA,
      cellA: nextCellA,
      cellB: nextCellB,
      cellSourceA: nextSrcA,
      cellSourceB: nextSrcB,
    });
  },

  pickLocalFile(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const hit = (this.data.localFiles || []).find((f) => String(f.id) === String(id));
    if (!hit) return;
    this.assignSlotFile(this.data.pickingSlot === 'A' ? 'A' : 'B', hit);
  },

  async importForSlot(e) {
    const slot = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.slot) || this.data.pickingSlot;
    if (this.data.busy) return;
    let picked;
    try {
      picked = await store.chooseGdsFile();
    } catch (err) {
      if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
        wx.showModal({ title: '导入失败', content: (err && err.message) || '无法选择文件', showCancel: false });
      }
      return;
    }
    if (!picked) return;
    const record = store.importFile(picked);
    this.refreshLocalFiles();
    const item = formatFileMeta(record);
    this.assignSlotFile(slot === 'A' ? 'A' : 'B', item);
  },

  async parseVersionFile(fileItem, label, topCell) {
    let lastPct = -1;
    const scene = await gds.loadGdsStream(
      (onChunk) =>
        store.readFileChunks(fileItem.path, onChunk, {
          size: fileItem.size || 0,
          onProgress: (loaded, total) => {
            if (total > 2 * 1024 * 1024) {
              const pct = Math.min(99, Math.round((loaded / total) * 100));
              if (pct !== lastPct && (pct - lastPct >= 10 || pct >= 99)) {
                lastPct = pct;
                this.setData({ busyText: '解析' + label + ' ' + pct + '%…' });
              }
            }
          },
        }),
      {
        maxVerts: MAX_VERTS,
        topCell: topCell || undefined,
        onBeforeFlatten: () => this.setData({ busyText: '构建' + label + '视图…' }),
      }
    );
    layersUtil.assignColors(scene.layers);
    return scene;
  },

  buildCellFallbackState() {
    const fb = this.cellFallback || { A: null, B: null };
    const reasons = [];
    if (fb.A) {
      reasons.push(
        '旧版 A 未找到请求单元 ' + fb.A.requested + '，已自动改用 ' + fb.A.actual + '（未核对 ' + fb.A.requested + '）'
      );
    }
    if (fb.B) {
      reasons.push(
        '新版 B 未找到' +
          (fb.B.autoMatched ? '同名单元 ' : '请求单元 ') +
          fb.B.requested +
          '，已自动改用 ' +
          fb.B.actual +
          '（未核对 ' +
          fb.B.requested +
          '）'
      );
    }
    const side = fb.B ? 'B' : fb.A ? 'A' : '';
    return { active: reasons.length > 0, reasons, text: reasons.join('；'), side };
  },

  buildHeaderFlags(sceneA, sceneB) {
    const incomplete = !!((sceneA && sceneA.incomplete) || (sceneB && sceneB.incomplete));
    const depthExceeded = !!(
      (sceneA && sceneA.stats && sceneA.stats.maxDepthHit > 0) ||
      (sceneB && sceneB.stats && sceneB.stats.maxDepthHit > 0)
    );
    const refIncomplete = !!(
      (sceneA && sceneA.stats && (sceneA.stats.missingRefHit > 0 || sceneA.stats.cycleRefHit > 0)) ||
      (sceneB && sceneB.stats && (sceneB.stats.missingRefHit > 0 || sceneB.stats.cycleRefHit > 0))
    );
    const sampled = !!(
      (sceneA && sceneA.stats && (sceneA.stats.sampled || sceneA.stats.truncated)) ||
      (sceneB && sceneB.stats && (sceneB.stats.sampled || sceneB.stats.truncated))
    );
    const cellFallback = this.buildCellFallbackState().active;
    return { incomplete, depthExceeded, refIncomplete, cellFallback, sampled };
  },

  async startCompare() {
    const { fileA, fileB } = this.data;
    if (!fileA || !fileB || this.data.busy) return;
    this.stopDiffRunner(true);
    this.setData({ busy: true, busyText: '正在读取旧版 A…' });
    try {
      const prevSrc = this.cellSource || { A: 'none', B: 'none' };
      // 仅将明确来源为 explicit（或初始由外部直接传入 cell 且尚未标记为 auto/fallback）的单元视为手动指定
      const isExplicitA = prevSrc.A === 'explicit' || (prevSrc.A === 'none' && !!this.data.cellA);
      const isExplicitB = prevSrc.B === 'explicit' || (prevSrc.B === 'none' && !!this.data.cellB);
      const explicitCellA = isExplicitA ? this.data.cellA || '' : '';
      const explicitCellB = isExplicitB ? this.data.cellB || '' : '';
      const wantCellA = explicitCellA || undefined;
      const sceneA = await this.parseVersionFile(fileA, '旧版 A', wantCellA);
      const actualCellA = sceneA.activeCell || (sceneA.topCells && sceneA.topCells[0] && sceneA.topCells[0].name) || '';
      const fallbackA =
        wantCellA && actualCellA && actualCellA !== wantCellA
          ? { requested: wantCellA, actual: actualCellA, autoMatched: false }
          : null;
      const nextSrcA = fallbackA ? 'fallback' : explicitCellA ? 'explicit' : 'auto';

      // 若新版 B 未手动指定单元，按旧版 A 实际单元自动匹配；找不到同名则记为未确认替代（partial=true）
      const autoTargetB = !explicitCellB && actualCellA && actualCellA !== '__ALL__' ? actualCellA : '';
      const wantCellB = explicitCellB || autoTargetB || undefined;
      this.setData({ busyText: '正在读取新版 B…' });
      const sceneB = await this.parseVersionFile(fileB, '新版 B', wantCellB);
      const actualCellB = sceneB.activeCell || (sceneB.topCells && sceneB.topCells[0] && sceneB.topCells[0].name) || '';
      const fallbackB =
        wantCellB && actualCellB && actualCellB !== wantCellB
          ? { requested: wantCellB, actual: actualCellB, autoMatched: !explicitCellB && !!autoTargetB }
          : null;
      const nextSrcB = fallbackB ? 'fallback' : explicitCellB ? 'explicit' : 'auto';

      this.cellSource = { A: nextSrcA, B: nextSrcB };
      this.cellFallback = { A: fallbackA, B: fallbackB };
      const fbState = this.buildCellFallbackState();

      this.setData({ busyText: '对齐坐标与图层…' });
      const diffCtx = diffUtil.buildDiffContext(sceneA, sceneB);
      this.diffCtx = diffCtx;
      this.diffRegions = [];
      this.diffActiveIdx = -1;

      const cellsA = Array.isArray(sceneA.allCells) && sceneA.allCells.length ? sceneA.allCells : sceneA.topCells || [];
      const cellsB = Array.isArray(sceneB.allCells) && sceneB.allCells.length ? sceneB.allCells : sceneB.topCells || [];
      const headerFlags = this.buildHeaderFlags(sceneA, sceneB);

      this.setData(
        Object.assign(
          {
            busy: false,
            busyText: '',
            step: 'view',
            cellA: actualCellA,
            cellB: actualCellB,
            cellSourceA: nextSrcA,
            cellSourceB: nextSrcB,
            cellsA,
            cellsB,
            cellDrawerOpen: false,
            viewMode: 'xor',
            xorSupported: true,
            canvasError: '',
            headerFlags,
            cellFallbackText: fbState.text,
            cellFallbackSide: fbState.side,
            scanScopeText: '准备核对全图…',
            scanStale: false,
            layerDrawerOpen: false,
            diffDrawerOpen: false,
            scanning: false,
            diffSummary: null,
            diffCounts: { all: 0, del: 0, add: 0, mod: 0 },
            diffFilter: 'all',
            filteredDiffs: [],
            activeDiffIdx: -1,
            activeDiff: null,
            markersVisible: true,
            markersView: [],
            focusView: null,
          },
          this.buildUnifiedLayerState()
        ),
        () => {
          if (fbState.active && typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
            wx.showToast({ title: fbState.text, icon: 'none' });
          } else if (actualCellA && actualCellB && actualCellA !== actualCellB && typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
            wx.showToast({ title: '注意：A(' + actualCellA + ') 与 B(' + actualCellB + ') 单元名不同', icon: 'none' });
          }
          setTimeout(() => this.initCanvas(), 60);
        }
      );
    } catch (err) {
      this.setData({ busy: false, busyText: '' });
      if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
        wx.showModal({
          title: '对比启动失败',
          content: (err && err.message) || '无法解析所选 GDS 文件',
          showCancel: false,
        });
      }
    }
  },

  openCellDrawer(e) {
    const side = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.side;
    if (side !== 'A' && side !== 'B') return;
    const raw = side === 'A' ? this.data.cellsA || [] : this.data.cellsB || [];
    const cur = side === 'A' ? this.data.cellA : this.data.cellB;
    const otherRaw = side === 'A' ? this.data.cellsB || [] : this.data.cellsA || [];
    const otherSet = Object.create(null);
    for (let i = 0; i < otherRaw.length; i++) otherSet[otherRaw[i].name] = 1;
    const list = raw.map((c) => ({
      name: c.name,
      weight: c.weight || 0,
      isTop: !!c.isTop,
      inBoth: !!otherSet[c.name],
      active: c.name === cur,
    }));
    this.setData({
      cellDrawerOpen: true,
      cellDrawerSide: side,
      cellDrawerList: list,
      layerDrawerOpen: false,
      diffDrawerOpen: false,
    });
  },

  async pickDiffCell(e) {
    const name = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name;
    const syncBoth = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.sync);
    const side = this.data.cellDrawerSide;
    if (!name || !this.diffCtx || this.data.busy) return;
    if (!this.cellSource) this.cellSource = { A: 'none', B: 'none' };
    if (!this.cellFallback) this.cellFallback = { A: null, B: null };
    this.setData({ cellDrawerOpen: false });
    const cur = side === 'A' ? this.data.cellA : this.data.cellB;
    const hasSideFallback = !!(this.cellFallback && this.cellFallback[side]);
    if (!syncBoth && name === cur) {
      // 若当前侧处于自动替代状态，用户再次点选该单元即代表明确确认以此跨名组合对比，清除替代警告并重新核对
      if (hasSideFallback) {
        this.cellFallback[side] = null;
        this.cellSource[side] = 'explicit';
        const fbState = this.buildCellFallbackState();
        const headerFlags = this.buildHeaderFlags(this.diffCtx.sceneA, this.diffCtx.sceneB);
        this.setData(
          {
            cellSourceA: this.cellSource.A,
            cellSourceB: this.cellSource.B,
            headerFlags,
            cellFallbackText: fbState.text,
            cellFallbackSide: fbState.side,
          },
          () => this.runDiffScan(null)
        );
      } else if (this.cellSource[side] !== 'explicit') {
        // 用户在单元列表主动点选了当前自动匹配的单元，将其升级为明确手选（换版时予以保留）
        this.cellSource[side] = 'explicit';
        this.setData({
          cellSourceA: this.cellSource.A,
          cellSourceB: this.cellSource.B,
        });
      }
      return;
    }

    this.stopDiffRunner(true);
    this.setData({ busy: true, busyText: '切换单元 ' + name + '…' });
    try {
      let sceneA = this.diffCtx.sceneA;
      let sceneB = this.diffCtx.sceneB;
      let actA = this.data.cellA;
      if (side === 'A' || syncBoth) {
        sceneA = await this.parseVersionFile(this.data.fileA, '旧版 A', name);
        actA = sceneA.activeCell || name;
        if (actA !== name) {
          this.cellFallback.A = { requested: name, actual: actA, autoMatched: false };
          this.cellSource.A = 'fallback';
        } else {
          this.cellFallback.A = null;
          this.cellSource.A = 'explicit';
        }
      }
      if (side === 'B' || syncBoth) {
        sceneB = await this.parseVersionFile(this.data.fileB, '新版 B', name);
        const actB = sceneB.activeCell || name;
        if (actB !== name) {
          this.cellFallback.B = { requested: name, actual: actB, autoMatched: false };
          this.cellSource.B = 'fallback';
        } else {
          this.cellFallback.B = null;
          this.cellSource.B = 'explicit';
        }
      } else if (side === 'A' && this.cellSource.B !== 'explicit') {
        // 切换 A（匹配依据改变）且 B 未由用户明确手选时，按新 A 自动重新匹配 B；找不到同名则标记为未确认替代
        const autoTargetB = actA && actA !== '__ALL__' ? actA : '';
        sceneB = await this.parseVersionFile(this.data.fileB, '新版 B', autoTargetB || undefined);
        const actB = sceneB.activeCell || (sceneB.topCells && sceneB.topCells[0] && sceneB.topCells[0].name) || '';
        if (autoTargetB && actB && actB !== autoTargetB) {
          this.cellFallback.B = { requested: autoTargetB, actual: actB, autoMatched: true };
          this.cellSource.B = 'fallback';
        } else {
          this.cellFallback.B = null;
          this.cellSource.B = 'auto';
        }
      }
      const diffCtx = diffUtil.buildDiffContext(sceneA, sceneB);
      this.diffCtx = diffCtx;
      this.diffRegions = [];
      this.diffActiveIdx = -1;
      const fbState = this.buildCellFallbackState();
      const headerFlags = this.buildHeaderFlags(sceneA, sceneB);

      this.setData(
        Object.assign(
          {
            busy: false,
            busyText: '',
            cellA: sceneA.activeCell || name,
            cellB: sceneB.activeCell || this.data.cellB || name,
            cellSourceA: this.cellSource.A,
            cellSourceB: this.cellSource.B,
            headerFlags,
            cellFallbackText: fbState.text,
            cellFallbackSide: fbState.side,
            scanStale: false,
            activeDiffIdx: -1,
            activeDiff: null,
            markersView: [],
            focusView: null,
          },
          this.buildUnifiedLayerState()
        ),
        () => {
          this.fitToView();
          this.render(false);
          this.runDiffScan(null);
        }
      );
    } catch (err) {
      this.setData({ busy: false, busyText: '' });
      if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
        wx.showModal({ title: '切换单元失败', content: (err && err.message) || '无法加载该单元', showCancel: false });
      }
    }
  },

  backToPick() {
    this.stopDiffRunner(true);
    this.initSeq = (this.initSeq || 0) + 1;
    this.ctx = null;
    this.canvasNode = null;
    this.xorBuffers = null;
    this.previewCanvas = null;
    this.previewCtx = null;
    this.diffCtx = null;
    const src = this.cellSource || { A: 'none', B: 'none' };
    const nextPatch = {
      step: 'pick',
      layerDrawerOpen: false,
      diffDrawerOpen: false,
      cellDrawerOpen: false,
      cellFallbackText: '',
      cellFallbackSide: '',
      scanning: false,
    };
    // 仅保留用户/查看器明确选择（含已确认替代）的单元；成功自动匹配与未确认替代均清除，避免换版后误当成手选
    if (src.A !== 'explicit') {
      src.A = 'none';
      nextPatch.cellA = '';
      nextPatch.cellSourceA = 'none';
    }
    if (src.B !== 'explicit') {
      src.B = 'none';
      nextPatch.cellB = '';
      nextPatch.cellSourceB = 'none';
    }
    this.cellSource = src;
    this.cellFallback = { A: null, B: null };
    this.refreshLocalFiles();
    this.setData(nextPatch);
  },

  buildUnifiedLayerState() {
    const list = (this.diffCtx && this.diffCtx.unifiedLayers) || [];
    let visibleCount = 0;
    const out = list.map((U) => {
      if (U.visible) visibleCount++;
      return {
        key: U.key,
        label: U.label,
        color: U.color,
        status: U.status,
        countA: U.countA,
        countB: U.countB,
        visible: !!U.visible,
        hasDiff: U.status !== 'both' || (U.diffDel || 0) > 0 || (U.diffAdd || 0) > 0,
      };
    });
    return {
      unifiedLayers: out,
      visibleLayerCount: visibleCount,
      hasHiddenLayers: visibleCount < out.length,
    };
  },

  initCanvas(preserveView, skipRescan) {
    if (!this.diffCtx || this.data.step !== 'view') return;
    const seq = (this.initSeq || 0) + 1;
    this.initSeq = seq;

    const metrics = orientation.readWindowMetrics();
    const orient = this.orientState || orientation.computeLayoutState(metrics, !!this.manualRotated);
    this.orientState = orient;
    const isLand = !!orient.isLandscape;
    const shellW = orient.shellW || 375;
    const shellH = orient.shellH || 667;
    const dpr = Math.min(2, orient.dpr || 2);

    let estW;
    let estH;
    if (isLand) {
      estW = Math.max(200, Math.round(shellW - 54));
      estH = Math.max(160, Math.round(shellH - 70));
    } else {
      const rpx = shellW / 750;
      estW = Math.round(shellW);
      estH = Math.max(260, Math.round(shellH - (98 + 74 + 108) * rpx));
    }
    this.cvW = estW;
    this.cvH = estH;
    this.dpr = dpr;

    const calcDrawerBodyH = (ch) =>
      isLand ? Math.max(110, Math.round(ch - 120)) : Math.max(180, Math.min(300, Math.round(ch * 0.44)));

    this.setData(
      {
        cvW: estW,
        cvH: estH,
        drawerBodyH: calcDrawerBodyH(estH),
      },
      () => {
        if (seq !== this.initSeq) return;
        wx.createSelectorQuery()
          .in(this)
          .select('.stage')
          .boundingClientRect()
          .select('#diffCanvas')
          .fields({ node: true, size: true, rect: true })
          .exec((res) => {
            if (seq !== this.initSeq || !this.diffCtx) return;
            const stageRect = res && res[0];
            const cvHit = res && res[1];
            const node = cvHit && cvHit.node;
            const ctx = node && typeof node.getContext === 'function' ? node.getContext('2d') : null;
            if (!node || !ctx) {
              this.setData({
                canvasError: '画布初始化失败（当前环境暂不支持 Canvas 2D），但仍可查看几何差异列表',
                xorSupported: false,
                viewMode: 'overlay',
              });
              // 图形后端失败时依然独立运行几何差异扫描，确保不静音不卡空页
              if (!skipRescan) this.runDiffScan(null);
              return;
            }

            const mapped = orientation.mapRectFromPhysical(stageRect || cvHit, this.orientState);
            const cw = mapped && mapped.width > 50 ? Math.round(mapped.width) : estW;
            const ch = mapped && mapped.height > 50 ? Math.round(mapped.height) : estH;
            this.cvW = cw;
            this.cvH = ch;
            this.topOffset = mapped ? mapped.top : 0;
            this.leftOffset = mapped ? mapped.left : 0;
            const pw = Math.round(cw * dpr);
            const ph = Math.round(ch * dpr);
            node.width = pw;
            node.height = ph;
            this.canvasNode = node;
            this.ctx = ctx;

            // XOR 离屏合成缓冲（使用 1.5x 以内上限控制显存；若不支持则同步降级为红绿叠加模式与图例）
            const xorDpr = Math.min(1.5, dpr);
            this.xorBuffers = diffRenderer.createXorBuffers(
              Math.max(1, Math.round(cw * xorDpr)),
              Math.max(1, Math.round(ch * xorDpr))
            );
            const xorSupported = !!this.xorBuffers;
            const nextMode =
              !xorSupported && (this.data.viewMode === 'xor' || this.data.viewMode === 'diffOnly')
                ? 'overlay'
                : this.data.viewMode;
            this.setupPreviewCache(pw, ph);

            this.setData({
              cvW: cw,
              cvH: ch,
              canvasError: '',
              xorSupported,
              viewMode: nextMode,
              drawerBodyH: calcDrawerBodyH(ch),
            });
            if (!preserveView) {
              this.fitToView();
            } else if (this.diffCtx) {
              const b = this.diffCtx.bboxUm;
              const bw = Math.max(b.x1 - b.x0, 0.1);
              const bh = Math.max(b.y1 - b.y0, 0.1);
              this.fitScale = Math.min(this.cvW / bw, this.cvH / bh) * 0.86;
              if (this.scale < this.minScale()) this.scale = this.minScale();
              if (this.scale > this.maxScale()) this.scale = this.maxScale();
            }
            this.render(false);
            if (!skipRescan) this.runDiffScan(null);
          });
      }
    );
  },

  setupPreviewCache(pw, ph) {
    this.previewCanvas = null;
    this.previewCtx = null;
    this.previewView = null;
    if (typeof wx !== 'undefined' && typeof wx.createOffscreenCanvas === 'function') {
      try {
        const cv = wx.createOffscreenCanvas({ type: '2d', width: pw, height: ph });
        const ctx = cv && typeof cv.getContext === 'function' ? cv.getContext('2d') : null;
        if (ctx) {
          this.previewCanvas = cv;
          this.previewCtx = ctx;
        }
      } catch (e) {}
    }
  },

  capturePreviewCache() {
    if (!this.previewCtx || !this.previewCanvas || !this.canvasNode) return;
    try {
      this.previewCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.previewCtx.clearRect(0, 0, this.previewCanvas.width, this.previewCanvas.height);
      this.previewCtx.drawImage(this.canvasNode, 0, 0);
      this.previewView = {
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
        w: this.cvW,
        h: this.cvH,
      };
    } catch (e) {
      this.previewView = null;
    }
  },

  fitToView() {
    if (!this.diffCtx || !this.cvW || !this.cvH) return;
    const b = this.diffCtx.bboxUm;
    const w = Math.max(b.x1 - b.x0, 0.1);
    const h = Math.max(b.y1 - b.y0, 0.1);
    const s = Math.min(this.cvW / w, this.cvH / h) * 0.86;
    this.fitScale = s;
    this.scale = s;
    this.cx = (b.x0 + b.x1) * 0.5;
    this.cy = (b.y0 + b.y1) * 0.5;
  },

  minScale() {
    return (this.fitScale || 1) * 0.12;
  },

  maxScale() {
    return Math.max((this.fitScale || 1) * 6000, 500);
  },

  zoomAt(px, py, ratio) {
    const s = this.scale;
    let ns = s * ratio;
    const lo = this.minScale();
    const hi = this.maxScale();
    if (ns < lo) ns = lo;
    if (ns > hi) ns = hi;
    if (ns === s) return;
    const halfW = this.cvW * 0.5;
    const halfH = this.cvH * 0.5;
    const wx0 = (px - halfW) / s + this.cx;
    const wy0 = -(py - halfH) / s + this.cy;
    this.cx = wx0 - (px - halfW) / ns;
    this.cy = wy0 + (py - halfH) / ns;
    this.scale = ns;
  },

  worldToScreen(wx, wy) {
    return {
      x: (wx - this.cx) * this.scale + this.cvW * 0.5,
      y: -(wy - this.cy) * this.scale + this.cvH * 0.5,
    };
  },

  render(fast) {
    if (!this.diffCtx || !this.ctx || !this.cvW) return;
    const reqMode = this.data.viewMode || 'xor';
    const res = diffRenderer.renderDiffFrame(
      this.ctx,
      this.diffCtx,
      {
        w: this.cvW,
        h: this.cvH,
        dpr: this.dpr,
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
      },
      {
        mode: reqMode,
        darkBg: !!this.darkBg,
        fast: !!fast,
        xorBuffers: this.xorBuffers,
      }
    );
    if (res && res.usedMode && res.usedMode !== reqMode && (reqMode === 'xor' || reqMode === 'diffOnly')) {
      this.setData({ viewMode: res.usedMode, xorSupported: false });
    }
    if (!fast) {
      this.capturePreviewCache();
    }
    this.updateHud();
    this.updateMarkersOverlay(true);
  },

  renderPreview() {
    if (!this.ctx || !this.previewCanvas || !this.previewView) {
      const now = Date.now();
      if (now - (this.previewAt || 0) >= 40) {
        this.previewAt = now;
        this.render(true);
      }
      return;
    }
    const pv = this.previewView;
    const k = this.scale / pv.scale;
    const tx = this.cvW * 0.5 + (pv.cx - this.cx) * this.scale - k * (this.cvW * 0.5);
    const ty = this.cvH * 0.5 - (pv.cy - this.cy) * this.scale - k * (this.cvH * 0.5);
    const ctx = this.ctx;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    if (typeof ctx.setTransform === 'function') ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = this.darkBg ? '#0f131a' : '#ffffff';
    ctx.fillRect(0, 0, this.cvW, this.cvH);
    ctx.drawImage(this.previewCanvas, tx, ty, this.cvW * k, this.cvH * k);
    this.updateHud();
    this.updateMarkersOverlay(false);
  },

  scheduleQualityRender() {
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      this.render(false);
    }, 90);
  },

  updateHud() {
    if (!this.scale) return;
    const umPerPx = 1 / this.scale;
    const scaleText = '1 px ≈ ' + diffUtil.formatUm(umPerPx);
    const scaleBar = computeNiceScaleBar(this.scale);
    if (scaleText !== this.data.scaleText || scaleBar.width !== this.data.scaleBar.width || scaleBar.label !== this.data.scaleBar.label) {
      this.setData({ scaleText, scaleBar });
    }
  },

  // ---------- 触摸缩放与平移（A/B 完全同步） ----------

  touchPoint(t) {
    return orientation.mapTouchToLocal(t, this.leftOffset, this.topOffset, this.orientState);
  },

  onTouchStart(e) {
    const ts = e.touches;
    if (!ts || !ts.length || !this.diffCtx) return;
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
    const p0 = this.touchPoint(ts[0]);
    this.moved = false;
    this.startX = p0.x;
    this.startY = p0.y;
    this.startAt = Date.now();
    if (ts.length === 1) {
      this.touch = { mode: 'pan', x: p0.x, y: p0.y };
    } else {
      const p1 = this.touchPoint(ts[1]);
      this.touch = {
        mode: 'zoom',
        d: dist(p0, p1),
        mx: (p0.x + p1.x) * 0.5,
        my: (p0.y + p1.y) * 0.5,
      };
    }
  },

  onTouchMove(e) {
    const ts = e.touches;
    if (!ts || !ts.length || !this.touch) return;
    const p0 = this.touchPoint(ts[0]);
    if (!this.moved && (Math.abs(p0.x - this.startX) > 8 || Math.abs(p0.y - this.startY) > 8)) {
      this.moved = true;
    }
    if (ts.length >= 2) {
      const p1 = this.touchPoint(ts[1]);
      const d = dist(p0, p1);
      const mx = (p0.x + p1.x) * 0.5;
      const my = (p0.y + p1.y) * 0.5;
      if (this.touch.mode !== 'zoom') {
        this.touch = { mode: 'zoom', d, mx, my };
        return;
      }
      const ratio = d / this.touch.d;
      if (Math.abs(ratio - 1) > 0.0005) this.zoomAt(mx, my, ratio);
      const mv = Math.abs(mx - this.touch.mx) + Math.abs(my - this.touch.my);
      if (mv > 0.5) {
        this.cx -= (mx - this.touch.mx) / this.scale;
        this.cy += (my - this.touch.my) / this.scale;
      }
      this.touch.d = d;
      this.touch.mx = mx;
      this.touch.my = my;
      this.renderPreview();
      this.scheduleQualityRender();
      return;
    }
    if (this.touch.mode !== 'pan') {
      this.touch = { mode: 'pan', x: p0.x, y: p0.y };
      return;
    }
    const dx = p0.x - this.touch.x;
    const dy = p0.y - this.touch.y;
    this.touch.x = p0.x;
    this.touch.y = p0.y;
    if (!dx && !dy) return;
    this.cx -= dx / this.scale;
    this.cy += dy / this.scale;
    this.renderPreview();
    this.scheduleQualityRender();
  },

  onTouchEnd(e) {
    const left = e && e.touches ? e.touches.length : 0;
    if (left === 0) {
      const quick = !this.moved && Date.now() - this.startAt < 260;
      this.touch = null;
      if (this.dirtyTimer) {
        clearTimeout(this.dirtyTimer);
        this.dirtyTimer = null;
      }
      if (quick) {
        const now = Date.now();
        const dt = now - (this.lastTapAt || 0);
        const dx = Math.abs(this.startX - (this.lastTapX || 0));
        const dy = Math.abs(this.startY - (this.lastTapY || 0));
        if (dt < 320 && dx < 40 && dy < 40) {
          this.lastTapAt = 0;
          this.zoomAt(this.startX, this.startY, 2.2);
        } else {
          this.lastTapAt = now;
          this.lastTapX = this.startX;
          this.lastTapY = this.startY;
        }
      }
      this.render(false);
    } else if (left === 1) {
      const p = this.touchPoint(e.touches[0]);
      this.touch = { mode: 'pan', x: p.x, y: p.y };
    }
  },

  // ---------- 视图模式 / 图层 / 底色控制 ----------

  setViewMode(e) {
    const mode = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.mode;
    if (!mode || mode === this.data.viewMode) return;
    if (!this.data.xorSupported && (mode === 'xor' || mode === 'diffOnly')) {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '当前环境不支持离屏 XOR，已保持红绿叠加显示', icon: 'none' });
      }
      if (this.data.viewMode !== 'overlay') {
        this.setData({ viewMode: 'overlay' }, () => this.render(false));
      }
      return;
    }
    this.setData({ viewMode: mode }, () => this.render(false));
  },

  retryInitCanvas() {
    this.setData({ canvasError: '' }, () => this.initCanvas());
  },

  toggleDarkBg() {
    this.darkBg = !this.darkBg;
    try {
      wx.setStorageSync(DARK_BG_KEY, this.darkBg ? 1 : 0);
    } catch (e) {}
    this.setData({ darkBg: this.darkBg }, () => this.render(false));
  },

  handleFit() {
    this.fitToView();
    this.render(false);
  },

  handleZoomIn() {
    this.zoomAt(this.cvW * 0.5, this.cvH * 0.5, 1.5);
    this.render(false);
  },

  handleZoomOut() {
    this.zoomAt(this.cvW * 0.5, this.cvH * 0.5, 1 / 1.5);
    this.render(false);
  },

  getVisibleLayerSig() {
    const list = (this.diffCtx && this.diffCtx.unifiedLayers) || [];
    const keys = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].visible) keys.push(list[i].key);
    }
    keys.sort();
    return keys.join(',');
  },

  toggleUnifiedLayer(e) {
    const key = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key;
    if (!key || !this.diffCtx) return;
    const list = this.diffCtx.unifiedLayers;
    for (let i = 0; i < list.length; i++) {
      if (list[i].key === key) {
        list[i].visible = !list[i].visible;
        break;
      }
    }
    const stale = this.lastScanLayerSig !== undefined ? this.getVisibleLayerSig() !== this.lastScanLayerSig : true;
    this.setData(Object.assign({ scanStale: stale }, this.buildUnifiedLayerState()), () => this.render(false));
  },

  soloUnifiedLayer(e) {
    const key = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key;
    if (!key || !this.diffCtx) return;
    const list = this.diffCtx.unifiedLayers;
    for (let i = 0; i < list.length; i++) {
      list[i].visible = list[i].key === key;
    }
    const stale = this.lastScanLayerSig !== undefined ? this.getVisibleLayerSig() !== this.lastScanLayerSig : true;
    this.setData(Object.assign({ scanStale: stale }, this.buildUnifiedLayerState()), () => this.render(false));
  },

  showAllLayers() {
    if (!this.diffCtx) return;
    const list = this.diffCtx.unifiedLayers;
    for (let i = 0; i < list.length; i++) list[i].visible = true;
    const stale = this.lastScanLayerSig !== undefined ? this.getVisibleLayerSig() !== this.lastScanLayerSig : true;
    this.setData(Object.assign({ scanStale: stale }, this.buildUnifiedLayerState()), () => this.render(false));
  },

  openLayerDrawer() {
    this.setData({
      layerDrawerOpen: !this.data.layerDrawerOpen,
      diffDrawerOpen: false,
      cellDrawerOpen: false,
    });
  },

  openDiffDrawer() {
    this.setData({
      diffDrawerOpen: !this.data.diffDrawerOpen,
      layerDrawerOpen: false,
      cellDrawerOpen: false,
    });
  },

  closeDrawers() {
    this.setData({ layerDrawerOpen: false, diffDrawerOpen: false, cellDrawerOpen: false });
  },

  // ---------- 异步几何 XOR 差异扫描与跳转定位 ----------

  stopDiffRunner(silent) {
    const r = this.diffRunner;
    this.diffRunner = null;
    if (r) {
      if (silent) this.diffSilentCancel = true;
      r.cancel();
      this.diffSilentCancel = false;
    }
  },

  cancelScan() {
    if (this.diffRunner) this.diffRunner.cancel();
  },

  rescanAll() {
    this.setData({ diffDrawerOpen: false, layerDrawerOpen: false });
    this.runDiffScan(null);
  },

  rescanCurrentView() {
    if (!this.cvW || !this.cvH || !this.scale) return;
    const halfW = (this.cvW * 0.5) / this.scale;
    const halfH = (this.cvH * 0.5) / this.scale;
    const vb = {
      x0: this.cx - halfW,
      y0: this.cy - halfH,
      x1: this.cx + halfW,
      y1: this.cy + halfH,
    };
    this.setData({ diffDrawerOpen: false });
    this.runDiffScan(vb);
  },

  runDiffScan(viewBoxUm) {
    if (!this.diffCtx) return;
    this.stopDiffRunner(true);
    this.diffRegions = [];
    this.diffActiveIdx = -1;
    // 记录本次扫描启动时的可见图层签名，避免扫描途中切换图层在结束时被无条件清零
    const scanLayerSig = this.getVisibleLayerSig();
    this.lastScanLayerSig = scanLayerSig;
    this.setData({
      scanning: true,
      scanStale: false,
      scanProgress: { percent: 0, stageText: '准备对比图层…' },
      diffSummary: null,
      diffCounts: { all: 0, del: 0, add: 0, mod: 0 },
      filteredDiffs: [],
      activeDiffIdx: -1,
      activeDiff: null,
      markersView: [],
      focusView: null,
    });

    const fbState = this.buildCellFallbackState();
    const runner = diffUtil.createDiffRunner(
      this.diffCtx,
      { viewBoxUm, maxRegions: 200, extraPartialReasons: fbState.reasons },
      {
        sliceMs: 14,
        onProgress: (info) => {
          if (this.diffSilentCancel || this.diffRunner !== runner) return;
          this.setData({
            scanProgress: {
              percent: info.percent,
              stageText: info.stageText,
            },
          });
        },
        onDone: (res) => {
          if (this.diffSilentCancel) return;
          if (this.diffRunner === runner) this.diffRunner = null;
          this.diffRegions = res.regions || [];
          this.diffActiveIdx = -1;

          // 回写每层差异统计到统一图层列表
          const list = this.diffCtx ? this.diffCtx.unifiedLayers : [];
          for (let i = 0; i < list.length; i++) {
            const st = res.layerStats && res.layerStats[list[i].key];
            list[i].diffDel = st ? st.del : 0;
            list[i].diffAdd = st ? st.add : 0;
          }

          let statusText = '已按层核对所选范围（未发现差异，仅供参考）';
          if (res.cancelled) statusText = '对比已停止';
          else if (res.regions.length > 0) statusText = '共发现 ' + res.regions.length + ' 处差异区域';
          else if (res.status === 'empty') statusText = '当前范围无可对比图形';
          else if (res.partial) statusText = '已扫描范围暂未发现差异（非完整核对）';

          const scopeLabel = res.scope === 'viewport' ? '当前视野' : '全图';
          const tolLabel = diffUtil.formatUm(res.tolUm || 0.001);
          const scanScopeText =
            scopeLabel +
            ' · ' +
            (res.visibleLayersCount || 0) +
            '/' +
            (res.totalLayersCount || 0) +
            ' 层 · 边界容差 ' +
            tolLabel;

          const summary = {
            status: res.status,
            statusText,
            isClean: res.status === 'same' && !res.partial,
            partial: !!res.partial,
            total: res.regions.length,
            cancelled: !!res.cancelled,
            partialText: (res.partialReasons || []).join('；'),
            elapsedText: (res.elapsedMs / 1000).toFixed(2) + 's',
          };

          const isStale = this.getVisibleLayerSig() !== scanLayerSig;
          this.setData(
            Object.assign(
              {
                scanning: false,
                scanScopeText,
                scanStale: isStale,
                diffSummary: summary,
                diffCounts: res.counts || { all: 0, del: 0, add: 0, mod: 0 },
                diffFilter: 'all',
                filteredDiffs: this.buildFilteredDiffs('all'),
              },
              this.buildUnifiedLayerState()
            ),
            () => {
              this.updateMarkersOverlay(true);
            }
          );
        },
      }
    );
    this.diffRunner = runner;
    runner.start();
  },

  buildFilteredDiffs(filter) {
    const f = filter || this.data.diffFilter || 'all';
    const out = [];
    for (let i = 0; i < this.diffRegions.length; i++) {
      const r = this.diffRegions[i];
      if (f !== 'all' && r.kind !== f) continue;
      out.push({
        id: r.id,
        idx: i,
        num: r.num,
        kind: r.kind,
        kindLabel: r.kindLabel,
        layerLabel: r.layerLabel,
        summary: r.summary,
        coordText: formatCoordPair(r.absXUm, r.absYUm),
        active: i === this.diffActiveIdx,
      });
    }
    return out;
  },

  setDiffFilter(e) {
    const f = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.filter;
    if (!f) return;
    this.setData({
      diffFilter: f,
      filteredDiffs: this.buildFilteredDiffs(f),
    });
  },

  toggleMarkersVisible() {
    const next = !this.data.markersVisible;
    this.setData({ markersVisible: next }, () => this.updateMarkersOverlay(true));
  },

  focusDiffByIndex(idx) {
    if (!this.diffCtx || idx < 0 || idx >= this.diffRegions.length) return;
    const r = this.diffRegions[idx];
    this.diffActiveIdx = idx;

    // 若目标差异所在图层当前被隐藏，定位时自动重新打开显示
    let layerUpdated = false;
    const uList = this.diffCtx.unifiedLayers || [];
    for (let i = 0; i < uList.length; i++) {
      if (uList[i].key === r.layerKey && !uList[i].visible) {
        uList[i].visible = true;
        layerUpdated = true;
        break;
      }
    }

    const w = Math.max(r.x1 - r.x0, 2);
    const h = Math.max(r.y1 - r.y0, 2);
    const boxW = w * 3.8;
    const boxH = h * 3.8;
    let s = Math.min(this.cvW / boxW, this.cvH / boxH) * 0.85;
    s = Math.max(this.minScale(), Math.min(this.maxScale(), s));
    this.scale = s;
    this.cx = r.cx;
    this.cy = r.cy;

    this.setData(
      Object.assign(
        {
          diffDrawerOpen: false,
          layerDrawerOpen: false,
          markersVisible: true,
          activeDiffIdx: idx,
          activeDiff: {
            idx,
            orderText: idx + 1 + '/' + this.diffRegions.length,
            kind: r.kind,
            kindLabel: r.kindLabel,
            layerLabel: r.layerLabel,
            summary: r.summary,
            coordText: formatCoordPair(r.absXUm, r.absYUm),
          },
          filteredDiffs: this.buildFilteredDiffs(this.data.diffFilter),
        },
        layerUpdated
          ? Object.assign(
              {
                scanStale:
                  this.lastScanLayerSig !== undefined
                    ? this.getVisibleLayerSig() !== this.lastScanLayerSig
                    : this.data.scanStale,
              },
              this.buildUnifiedLayerState()
            )
          : {}
      ),
      () => this.render(false)
    );
  },

  onTapDiffRow(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (!isNaN(idx)) this.focusDiffByIndex(idx);
  },

  onTapMarker(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (!isNaN(idx)) this.focusDiffByIndex(idx);
  },

  prevDiff() {
    if (!this.diffRegions.length) return;
    const next = this.diffActiveIdx <= 0 ? this.diffRegions.length - 1 : this.diffActiveIdx - 1;
    this.focusDiffByIndex(next);
  },

  nextDiff() {
    if (!this.diffRegions.length) return;
    const next = (this.diffActiveIdx + 1) % this.diffRegions.length;
    this.focusDiffByIndex(next);
  },

  updateMarkersOverlay(force) {
    if (!this.data.markersVisible || !this.diffRegions.length || !this.cvW) {
      if ((this.data.markersView && this.data.markersView.length) || this.data.focusView) {
        this.setData({ markersView: [], focusView: null });
      }
      return;
    }
    const now = Date.now();
    if (!force && now - (this.overlayAt || 0) < 24) return;
    this.overlayAt = now;

    const markers = [];
    for (let i = 0; i < this.diffRegions.length && markers.length < 60; i++) {
      const r = this.diffRegions[i];
      const sp = this.worldToScreen(r.cx, r.cy);
      if (sp.x < -28 || sp.x > this.cvW + 28 || sp.y < -28 || sp.y > this.cvH + 28) continue;
      markers.push({
        id: r.id,
        idx: i,
        num: r.num,
        kind: r.kind,
        x: Math.round(sp.x * 10) / 10,
        y: Math.round(sp.y * 10) / 10,
        active: i === this.diffActiveIdx,
      });
    }

    let focusView = null;
    if (this.diffActiveIdx >= 0 && this.diffActiveIdx < this.diffRegions.length) {
      const r = this.diffRegions[this.diffActiveIdx];
      const pTL = this.worldToScreen(r.x0, r.y1);
      const pBR = this.worldToScreen(r.x1, r.y0);
      const cPt = this.worldToScreen(r.cx, r.cy);
      const boxW = Math.max(28, Math.min(this.cvW * 0.9, Math.abs(pBR.x - pTL.x)));
      const boxH = Math.max(28, Math.min(this.cvH * 0.9, Math.abs(pBR.y - pTL.y)));
      const boxL = cPt.x - boxW * 0.5;
      const boxT = cPt.y - boxH * 0.5;
      const tagX = Math.max(88, Math.min(this.cvW - 88, cPt.x));
      const tagY = boxT > 54 ? boxT - 14 : Math.min(this.cvH - 96, boxT + boxH + 14);
      focusView = {
        kind: r.kind,
        left: Math.round(boxL * 10) / 10,
        top: Math.round(boxT * 10) / 10,
        width: Math.round(boxW * 10) / 10,
        height: Math.round(boxH * 10) / 10,
        tagX: Math.round(tagX * 10) / 10,
        tagY: Math.round(tagY * 10) / 10,
        label: '#' + r.num + ' ' + r.kindLabel + ' · ' + r.layerLabel,
      };
    }

    this.setData({ markersView: markers, focusView });
  },
});
