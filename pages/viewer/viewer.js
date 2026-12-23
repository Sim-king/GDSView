const layersUtil = require('../../utils/layers');
const gds = require('../../utils/gds');
const store = require('../../utils/store');
const version = require('../../utils/version');
const drc = require('../../utils/drc');
const { drawScene, createSceneRenderer, snapPoint } = require('../../utils/renderer');
const { sceneToSvg, svgToDataUri } = require('../../utils/svg');
const annotDraw = require('../../utils/annot-draw');
const orientation = require('../../utils/orientation');

const BG_LIGHT = '#ffffff';
const BG_DARK = '#0f131a';
const DARK_BG_KEY = 'gds_dark_bg';
const MAX_VERTS = 10000000;
const SVG_MAX_BYTES = 520000;
const RULER_HIT_PX = 26;
const RULER_SNAP_PX = 18;
const ERASER_HIT_PX = 18;
const MINI_W = 112;
const MINI_H = 84;
const MINI_SVG_MAX_BYTES = 48000;
const ANNOT_COLORS = ['#ef4444', '#2563eb', '#16a34a', '#d97706', '#9333ea'];

function distPointToSeg2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx - px;
  const cy = ay + t * dy - py;
  return cx * cx + cy * cy;
}

function dist(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy) || 1;
}

function formatScaleLabel(um) {
  if (!isFinite(um) || um <= 0) return '';
  const clean = (v) => {
    const s = v.toFixed(2);
    return s.replace(/\.?0+$/, '');
  };
  if (um >= 1000) return clean(um / 1000) + ' mm';
  if (um >= 1) return clean(um) + ' μm';
  return Math.round(um * 1000) + ' nm';
}

function computeNiceScaleBar(dbUnitUm, scale) {
  if (!dbUnitUm || !scale || !isFinite(scale) || scale <= 0) {
    return { width: 0, label: '' };
  }
  const targetPx = 86;
  const rawUm = (targetPx * dbUnitUm) / scale;
  if (!(rawUm > 0) || !isFinite(rawUm)) return { width: 0, label: '' };
  const exp = Math.floor(Math.log10(rawUm));
  const base = Math.pow(10, exp);
  const steps = [1, 2, 5, 10];
  let bestUm = base;
  let bestDiff = Infinity;
  for (let i = 0; i < steps.length; i++) {
    const candUm = steps[i] * base;
    const px = (candUm / dbUnitUm) * scale;
    if (px >= 42 && px <= 130) {
      const diff = Math.abs(px - targetPx);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestUm = candUm;
      }
    }
  }
  const width = Math.round((bestUm / dbUnitUm) * scale);
  return {
    width: Math.max(24, Math.min(140, width)),
    label: formatScaleLabel(bestUm),
  };
}

Page({
  data: {
    name: '',
    ready: false,
    statsText: '',
    scaleText: '',
    panelOpen: false,
    panelBodyH: 200,
    cellPanelOpen: false,
    cellPanelBodyH: 200,
    cellViewMode: 'tree',
    cellQuery: '',
    allCells: [],
    cellTree: [],
    hasSubCells: false,
    isViewingSubCell: false,
    filteredCells: [],
    hasPreSolo: false,
    wireframe: false,
    darkBg: false,
    rulerMode: false,
    rulerOrtho: true,
    ruler: { hasP1: false, hasP2: false },
    annotMode: false,
    annotTool: 'pen',
    annotColor: ANNOT_COLORS[0],
    annotColors: ANNOT_COLORS,
    annotVisible: true,
    annotCount: 0,
    annotUnsaved: false,
    canUndoAnnot: false,
    annotNotesView: [],
    textEditor: { open: false, id: '', value: '', ax: 0, ay: 0, color: ANNOT_COLORS[0] },
    shareSheet: {
      open: false,
      rendering: false,
      imagePath: '',
      readySeq: 0,
      watermark: true,
      includeOverlay: true,
      hasExtraOverlay: false,
      coverageWarn: '',
      errorText: '',
    },
    regionMode: false,
    regionPanelOpen: false,
    regionPanelBodyH: 200,
    regions: [],
    activeRegionId: '',
    regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
    lastBoxRegion: null,
    regionEditor: { open: false, id: '', value: '', x0: 0, y0: 0, x1: 0, y1: 0 },
    drcPanelOpen: false,
    drcTab: 'config',
    drcRunning: false,
    drcVisible: true,
    drcBodyH: 260,
    drcListH: 200,
    drcLargeHint: false,
    drcPresets: drc.PRESETS,
    drcLayerLabels: [],
    drcConfig: Object.assign({}, drc.DEFAULT_CONFIG, {
      enableBreak: true,
      minWidthStr: String(drc.DEFAULT_CONFIG.minWidthUm),
      minSpaceStr: String(drc.DEFAULT_CONFIG.minSpaceUm),
      minAngleStr: String(drc.DEFAULT_CONFIG.minAngleDeg),
      breakMaxGapStr: String(drc.DEFAULT_CONFIG.breakMaxGapUm),
    }),
    drcInputErrors: {},
    drcProgress: {
      percent: 0,
      stageText: '',
      processedText: '0',
      totalText: '0',
      errorCount: 0,
      elapsedText: '0.0s',
    },
    drcFilter: 'all',
    drcErrorsCount: 0,
    drcFilteredErrors: [],
    drcCounts: { all: 0, width: 0, space: 0, angle: 0, overlap: 0, break: 0 },
    drcSummary: null,
    drcActiveIdx: -1,
    drcActiveError: null,
    drcMarkersView: [],
    drcFocusView: null,
    minimapOpen: true,
    minimap: {
      ready: false,
      src: '',
      w: MINI_W,
      h: MINI_H,
      vpLeft: 0,
      vpTop: 0,
      vpW: MINI_W,
      vpH: MINI_H,
      zoomText: '1×',
      isPoint: false,
    },
    scaleBar: { width: 0, label: '' },
    truncated: false,
    incomplete: false,
    depthExceeded: false,
    refIncomplete: false,
    lowPrecision: false,
    topCells: [],
    activeCell: '',
    activeCellLabel: '',
    layers: [],
    visibleLayerCount: 0,
    hasHiddenLayers: false,
    versionText: '',
    cvW: 0,
    cvH: 0,
    isLandscape: false,
    manualRotated: false,
    shellStyle: '',
    canvasTip: '',
    renderMode: '',
    svgSrc: '',
    imgTransform: '',
  },

  onLoad(options) {
    let darkBg = false;
    try {
      if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
        darkBg = !!wx.getStorageSync(DARK_BG_KEY);
      }
    } catch (e) {
      darkBg = false;
    }
    this.darkBg = darkBg;
    this.manualRotated = false;
    this.orientState = orientation.computeLayoutState(orientation.readWindowMetrics(), false);
    this.setData({
      versionText: version.getVersionLabel(),
      darkBg,
      isLandscape: this.orientState.isLandscape,
      manualRotated: false,
      shellStyle: this.orientState.shellStyle,
    });
    this.fileId = (options && options.id) || '';
    this.scale = 1;
    this.cx = 0;
    this.cy = 0;
    this.hasView = false;
    this.wireframe = false;
    this.rulerMode = false;
    this.rulerOrtho = true;
    this.rulerP1 = null;
    this.rulerP2 = null;
    this.rulerAt = 0;
    this.annotMode = false;
    this.annotTool = 'pen';
    this.annotColor = ANNOT_COLORS[0];
    this.annotVisible = true;
    this.annots = { strokes: [], notes: [] };
    this.activeStroke = null;
    this.annotUndoStack = [];
    this.annotAt = 0;
    this.regionMode = false;
    this.regions = [];
    this.activeRegionId = '';
    this.lastBoxRegion = null;
    this.regionBoxAt = 0;
    this.minimapMeta = null;
    this.minimapRect = null;
    this.minimapAt = 0;
    this.drcRunner = null;
    this.drcErrors = [];
    this.drcActiveIdx = -1;
    this.drcAt = 0;
    this.drcVisible = true;
    const savedDrc = store.getDrcConfig();
    if (savedDrc) {
      const merged = Object.assign({}, drc.DEFAULT_CONFIG, { enableBreak: true }, savedDrc);
      this.setData({
        drcConfig: Object.assign({}, merged, {
          minWidthStr: String(merged.minWidthUm),
          minSpaceStr: String(merged.minSpaceUm),
          minAngleStr: String(merged.minAngleDeg),
          breakMaxGapStr: String(merged.breakMaxGapUm),
        }),
      });
    }
    this.preSoloMask = null;
    this.pendingRestoreView = null;
    this.dirtyTimer = null;
    this.imageTimer = null;
    this.drawTimer = null;
    this.initFallbackTimer = null;
    this.previewTimer = null;
    this.previewAt = 0;
    this.cacheCanvas = null;
    this.cacheCtx = null;
    this.cacheView = null;
    this.drawSeq = 0;
    this.initSeq = 0;
    this.renderJobId = 0;
    this.sliceTimer = null;

    const app = getApp();
    const cache = app.globalData.sceneCache;
    if (cache && cache.scene && (!this.fileId || String(cache.id) === String(this.fileId))) {
      this.applyScene(cache.name, cache.scene);
    } else {
      this.reloadById();
    }
  },

  onHide() {
    this.persistViewState();
  },

  onResize(res) {
    const metrics = orientation.readWindowMetrics(res);
    // 物理屏幕发生真实横竖屏切换时自动解除手动旋转覆盖，避免双重旋转
    if (this.orientState && metrics.sysLandscape !== this.orientState.sysLandscape) {
      this.manualRotated = false;
    }
    this.applyOrientationChange(metrics, true);
  },

  toggleRotate() {
    if (this.renderMode === 'canvas') {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '当前模式不支持手动旋转，请横握手机自动横屏', icon: 'none' });
      }
      return;
    }
    this.manualRotated = !this.manualRotated;
    this.applyOrientationChange(orientation.readWindowMetrics(), true);
  },

  applyOrientationChange(metrics, preserveView) {
    const next = orientation.computeLayoutState(metrics, this.manualRotated);
    const prev = this.orientState;
    const same =
      prev &&
      prev.winW === next.winW &&
      prev.winH === next.winH &&
      prev.isLandscape === next.isLandscape &&
      prev.manualRotated === next.manualRotated;
    this.orientState = next;
    this.minimapRect = null;
    if (same) return;

    const wasAtFit = !!(
      this.hasView &&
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
        if (!this.scene) return;
        this.resizeTimer = setTimeout(() => {
          this.resizeTimer = null;
          if (!this.scene) return;
          this.initCanvas(!!(preserveView && !wasAtFit));
        }, 40);
      }
    );
  },

  onUnload() {
    this.persistViewState();
    this.drawSeq = (this.drawSeq || 0) + 1;
    this.initSeq = (this.initSeq || 0) + 1;
    this.exportSeq = (this.exportSeq || 0) + 1;
    this.cancelProgressiveRender();
    this.stopDrcRunner(true);
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    if (this.imageTimer) clearTimeout(this.imageTimer);
    if (this.drawTimer) clearTimeout(this.drawTimer);
    if (this.initFallbackTimer) clearTimeout(this.initFallbackTimer);
    if (this.previewTimer) clearTimeout(this.previewTimer);
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.ctx = null;
    this.canvasNode = null;
    this.cacheCanvas = null;
    this.cacheCtx = null;
    this.cacheView = null;
    this.scene = null;
  },

  cancelProgressiveRender() {
    this.renderJobId = (this.renderJobId || 0) + 1;
    if (this.sliceTimer) {
      clearTimeout(this.sliceTimer);
      this.sliceTimer = null;
    }
  },

  // 缓存没有时按 id 从本机文件重建
  reloadById() {
    const id = String(this.fileId || '');
    if (!id) {
      this.failBack('缺少版图标识，请回到列表重新打开。');
      return;
    }

    const record = store.get(id);
    if (!record) {
      this.failBack('本机文件已不存在，请回到列表重新导入。');
      return;
    }
    wx.showLoading({ title: '解析版图…', mask: true });
    getApp().globalData.sceneCache = null;
    const saved = store.getViewState(record.id);
    const preferredCell = saved && saved.cell ? saved.cell : undefined;
    gds
      .loadGdsStream(
        (onChunk) => store.readFileChunks(record.path, onChunk, { size: record.size || 0 }),
        { maxVerts: MAX_VERTS, topCell: preferredCell }
      )
      .then((scene) => {
        layersUtil.assignColors(scene.layers);
        getApp().globalData.sceneCache = { id: record.id, name: record.name, scene };
        wx.hideLoading();
        this.applyScene(record.name, scene);
      })
      .catch((error) => {
        wx.hideLoading();
        this.failBack((error && error.message) || '无法读取该文件');
      });
  },

  failBack(message) {
    wx.showModal({
      title: '加载失败',
      content: message,
      showCancel: false,
      success: () => wx.navigateBack(),
    });
  },

  applyScene(name, scene, skipRestore) {
    this.scene = scene;
    this.rulerP1 = null;
    this.rulerP2 = null;
    this.preSoloMask = null;
    this.hasView = false;
    this.pendingRestoreView = null;

    if (this.fileId) {
      store.touchOpened(this.fileId);
    }

    const activeCell = scene.activeCell || scene.topCell || '';
    const saved = !skipRestore && this.fileId ? store.getViewState(this.fileId) : null;
    if (saved) {
      if (typeof saved.wireframe === 'boolean') {
        this.wireframe = saved.wireframe;
      }
      if (Array.isArray(saved.hiddenLayers) && saved.hiddenLayers.length && scene.layers.length > 1) {
        const hiddenSet = Object.create(null);
        for (let i = 0; i < saved.hiddenLayers.length; i++) hiddenSet[saved.hiddenLayers[i]] = 1;
        let visCnt = 0;
        for (let i = 0; i < scene.layers.length; i++) {
          const L = scene.layers[i];
          L.visible = !hiddenSet[L.label];
          if (L.visible) visCnt++;
        }
        if (visCnt === 0) {
          for (let i = 0; i < scene.layers.length; i++) scene.layers[i].visible = true;
        }
      }
      if (
        (!saved.cell || saved.cell === activeCell) &&
        isFinite(saved.scale) &&
        saved.scale > 0 &&
        isFinite(saved.cx) &&
        isFinite(saved.cy)
      ) {
        this.pendingRestoreView = saved;
      }
    }

    const b = scene.bbox;
    const wUm = (b.x1 - b.x0) * scene.dbUnitUm;
    const hUm = (b.y1 - b.y0) * scene.dbUnitUm;
    const st = scene.stats;
    const polyLabel =
      st.totalPolys && st.totalPolys > st.polys
        ? st.polys + '/' + st.totalPolys + ' 图形'
        : st.polys + ' 图形';
    const topCells = Array.isArray(scene.topCells) ? scene.topCells : [];
    const allCells = Array.isArray(scene.allCells) && scene.allCells.length ? scene.allCells : topCells.map((c) => Object.assign({ isTop: true, refCount: 0, childCount: 0 }, c));
    const cellTree = Array.isArray(scene.cellTree) && scene.cellTree.length
      ? scene.cellTree
      : allCells.map((c, idx) => ({
          key: '0:' + c.name + ':' + idx,
          name: c.name,
          depth: 0,
          isTop: !!c.isTop,
          weight: c.weight || 0,
          instances: 1,
          childCount: c.childCount || 0,
          reused: false,
        }));
    const hasSubCells = allCells.length > topCells.length;
    const isViewingSubCell =
      activeCell !== '__ALL__' && !topCells.some((tc) => tc.name === activeCell);
    const activeCellLabel = activeCell === '__ALL__' ? '全部顶层' : activeCell;
    const parts = [
      layersUtil.formatLength(wUm) + ' × ' + layersUtil.formatLength(hUm),
      polyLabel,
      scene.layers.length + ' 层',
      scene.cells + ' cell',
    ];
    const layerState = this.syncLayersData();
    const isIncomplete = !!scene.incomplete;
    const savedAnnots = this.fileId ? store.getAnnotations(this.fileId, activeCell) : { strokes: [], notes: [] };
    this.annots = {
      strokes: Array.isArray(savedAnnots.strokes)
        ? savedAnnots.strokes.map((st) => ({
            id: st.id,
            kind: st.kind || 'pen',
            color: st.color || ANNOT_COLORS[0],
            widthPx: st.widthPx || 3,
            pts: Array.isArray(st.pts) ? st.pts.slice() : [],
          }))
        : [],
      notes: Array.isArray(savedAnnots.notes)
        ? savedAnnots.notes.map((n) => ({
            id: n.id,
            x: n.x,
            y: n.y,
            text: n.text || '',
            color: n.color || ANNOT_COLORS[0],
          }))
        : [],
    };
    this.activeStroke = null;
    this.annotUndoStack = [];
    const annotCount = this.annots.strokes.length + this.annots.notes.length;
    const savedRegions = this.fileId ? store.getRegions(this.fileId, activeCell) : [];
    this.regions = Array.isArray(savedRegions)
      ? savedRegions.map((r) => ({
          id: r.id,
          name: r.name || '区域',
          x0: r.x0,
          y0: r.y0,
          x1: r.x1,
          y1: r.y1,
        }))
      : [];
    this.activeRegionId = '';
    this.lastBoxRegion = null;
    this.regionMode = false;
    this.stopDrcRunner(true);
    this.drcErrors = [];
    this.drcActiveIdx = -1;
    const drcLayerLabels = (scene.layers || []).map((L) => L.label);
    const totalScenePolys = (st && st.polys) || 0;
    const prevDrcCfg = this.data.drcConfig || drc.DEFAULT_CONFIG;
    const nextDrcCfg = Object.assign({}, prevDrcCfg, {
      scope: totalScenePolys > 15000 ? 'viewport' : prevDrcCfg.scope || 'all',
      targetLayerIndex:
        prevDrcCfg.targetLayerIndex >= drcLayerLabels.length ? -1 : prevDrcCfg.targetLayerIndex,
      overlapLayerA: drcLayerLabels.length ? Math.min(prevDrcCfg.overlapLayerA || 0, drcLayerLabels.length - 1) : 0,
      overlapLayerB:
        drcLayerLabels.length > 1
          ? Math.min(
              prevDrcCfg.overlapLayerB === prevDrcCfg.overlapLayerA ? 1 : prevDrcCfg.overlapLayerB || 1,
              drcLayerLabels.length - 1
            )
          : 0,
      enableOverlap: drcLayerLabels.length >= 2 ? !!prevDrcCfg.enableOverlap : false,
    });
    const regionState = this.buildRegionsData();
    this.setData(
      Object.assign(
        {
          name: name || 'layout.gds',
          ready: true,
          wireframe: !!this.wireframe,
          truncated: !!st.truncated || !!st.sampled,
          incomplete: isIncomplete,
          depthExceeded: !!(st && st.maxDepthHit > 0),
          refIncomplete: !!(st && (st.missingRefHit > 0 || st.cycleRefHit > 0)),
          lowPrecision: !scene.highPrecision,
          topCells,
          allCells,
          cellTree,
          hasSubCells,
          isViewingSubCell,
          activeCell,
          activeCellLabel,
          cellPanelOpen: false,
          cellViewMode: hasSubCells ? 'tree' : 'all',
          cellQuery: '',
          filteredCells: this.buildFilteredCells(allCells, cellTree, hasSubCells ? 'tree' : 'all', '', activeCell),
          statsText: parts.join(' · '),
          ruler: { hasP1: false, hasP2: false },
          annotCount,
          annotUnsaved: false,
          canUndoAnnot: false,
          annotNotesView: [],
          textEditor: { open: false, id: '', value: '', ax: 0, ay: 0, color: this.annotColor },
          shareSheet: {
            open: false,
            rendering: false,
            imagePath: '',
            readySeq: 0,
            watermark: true,
            includeOverlay: true,
            hasExtraOverlay: false,
            coverageWarn: '',
            errorText: '',
          },
          regionMode: false,
          regionPanelOpen: false,
          activeRegionId: '',
          regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
          lastBoxRegion: null,
          regionEditor: { open: false, id: '', value: '', x0: 0, y0: 0, x1: 0, y1: 0 },
          drcPanelOpen: false,
          drcTab: 'config',
          drcRunning: false,
          drcLargeHint: totalScenePolys > 15000,
          drcLayerLabels,
          drcConfig: nextDrcCfg,
          drcFilter: 'all',
          drcErrorsCount: 0,
          drcFilteredErrors: [],
          drcCounts: { all: 0, width: 0, space: 0, angle: 0, overlap: 0, break: 0 },
          drcSummary: null,
          drcActiveIdx: -1,
          drcActiveError: null,
          drcMarkersView: [],
          drcFocusView: null,
          minimap: {
            ready: false,
            src: '',
            w: MINI_W,
            h: MINI_H,
            vpLeft: 0,
            vpTop: 0,
            vpW: MINI_W,
            vpH: MINI_H,
            zoomText: '1×',
            isPoint: false,
          },
        },
        layerState,
        regionState
      ),
      () => {
        this.rebuildMinimap();
        setTimeout(() => this.initCanvas(), 60);
      }
    );
    if (isIncomplete && !this.incompleteNotified) {
      this.incompleteNotified = true;
      this.showIncompleteInfo();
    }
  },

  persistViewState() {
    if (!this.fileId || !this.scene || !this.hasView) return;
    const hiddenLayers = [];
    for (let i = 0; i < this.scene.layers.length; i++) {
      if (!this.scene.layers[i].visible) hiddenLayers.push(this.scene.layers[i].label);
    }
    store.saveViewState(this.fileId, {
      cell: this.data.activeCell || '',
      cx: this.cx,
      cy: this.cy,
      scale: this.scale,
      hiddenLayers,
      wireframe: !!this.wireframe,
    });
  },

  showFileInfo() {
    if (!this.scene) return;
    const lines = [
      '文件：' + (this.data.name || ''),
      this.data.activeCellLabel ? '当前单元：' + this.data.activeCellLabel : '',
      '概况：' + (this.data.statsText || ''),
      this.data.scaleText ? '比例：' + this.data.scaleText : '',
      this.data.incomplete ? '状态：文件不完整（部分恢复预览）' : '',
      this.data.truncated ? '状态：已采样（测距读数为近似值）' : '',
      this.data.lowPrecision ? '精度：单精度坐标池（大版图防溢出，远端测距含近似误差）' : '精度：双精度坐标池',
      this.data.depthExceeded
        ? '层级：存在 ' +
          ((this.scene.stats && this.scene.stats.maxDepthHit) || 0) +
          ' 处超深层引用未展开' +
          (this.scene.stats && this.scene.stats.skippedDepthCells && this.scene.stats.skippedDepthCells.length
            ? '（如 ' + this.scene.stats.skippedDepthCells.slice(0, 3).join('、') + '）'
            : '')
        : '',
      this.scene.stats && this.scene.stats.missingRefHit > 0
        ? '引用缺失：跳过 ' +
          this.scene.stats.missingRefHit +
          ' 处未定义单元引用' +
          (this.scene.stats.skippedMissingCells && this.scene.stats.skippedMissingCells.length
            ? '（如 ' + this.scene.stats.skippedMissingCells.slice(0, 3).join('、') + '）'
            : '')
        : '',
      this.scene.stats && this.scene.stats.cycleRefHit > 0
        ? '循环引用：跳过 ' +
          this.scene.stats.cycleRefHit +
          ' 处循环单元引用' +
          (this.scene.stats.skippedCycleCells && this.scene.stats.skippedCycleCells.length
            ? '（如 ' + this.scene.stats.skippedCycleCells.slice(0, 3).join('、') + '）'
            : '')
        : '',
    ].filter(Boolean);
    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      const canCompare = !!this.fileId && !!store.get(String(this.fileId));
      wx.showModal({
        title: '版图信息',
        content: lines.join('\n'),
        showCancel: canCompare,
        cancelText: '关闭',
        confirmText: canCompare ? '版本对比(XOR)' : '知道了',
        success: (res) => {
          if (canCompare && res && res.confirm) {
            const cellParam = this.data.activeCell
              ? '&baseCell=' + encodeURIComponent(String(this.data.activeCell))
              : '';
            wx.navigateTo({ url: '/pages/diff/diff?baseId=' + encodeURIComponent(String(this.fileId)) + cellParam });
          }
        },
      });
    }
  },

  buildFilteredCells(allCells, cellTree, mode, query, activeCell) {
    const q = String(query || '').trim().toLowerCase();
    const list = Array.isArray(allCells) ? allCells : [];
    const tree = Array.isArray(cellTree) ? cellTree : [];
    const out = [];
    // 搜索态或「全部」态：按去重后的全量单元平铺展示
    if (q || mode !== 'tree' || !tree.length) {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (q && c.name.toLowerCase().indexOf(q) < 0) continue;
        out.push({
          key: 'flat:' + c.name,
          name: c.name,
          depth: 0,
          indentPx: 0,
          isTop: !!c.isTop,
          weightText: this.formatCount(c.weight) + ' 图元',
          metaText: c.refCount > 0 ? '被引用 ' + this.formatCount(c.refCount) + ' 次' : '',
          reused: false,
          active: c.name === activeCell,
        });
      }
      return out;
    }
    // 层级树态：按顶层 -> 子单元缩进展示
    for (let i = 0; i < tree.length; i++) {
      const node = tree[i];
      const depth = Math.min(8, Math.max(0, node.depth || 0));
      out.push({
        key: node.key || depth + ':' + node.name + ':' + i,
        name: node.name,
        depth,
        indentPx: depth * 18,
        isTop: !!node.isTop,
        weightText: this.formatCount(node.weight) + ' 图元',
        metaText: depth > 0 && node.instances > 1 ? '×' + this.formatCount(node.instances) : '',
        reused: !!node.reused,
        active: node.name === activeCell,
      });
    }
    return out;
  },

  showIncompleteInfo() {
    const reasons =
      this.scene && Array.isArray(this.scene.incompleteReasons) && this.scene.incompleteReasons.length
        ? this.scene.incompleteReasons.join('、')
        : '文件可能在传输中截断';
    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '文件不完整',
        content: '检测到该 GDSII 文件不完整（' + reasons + '），当前仅展示已恢复的部分内容，请勿据此做最终工程判断。',
        showCancel: false,
      });
    }
  },

  showDepthInfo() {
    const st = (this.scene && this.scene.stats) || {};
    const skipped = Array.isArray(st.skippedDepthCells) ? st.skippedDepthCells : [];
    const detail = skipped.length ? '未展开单元包括：' + skipped.slice(0, 5).join('、') + '。' : '';
    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '层级深度超限',
        content: '检测到超过 512 层的深层单元引用（共跳过 ' + (st.maxDepthHit || 0) + ' 处），当前视图与 DRC 检查结果不完整。' + detail,
        showCancel: false,
      });
    }
  },

  showRefIncompleteInfo() {
    const st = (this.scene && this.scene.stats) || {};
    const parts = [];
    if (st.missingRefHit > 0) {
      const mCells = Array.isArray(st.skippedMissingCells) ? st.skippedMissingCells : [];
      parts.push(
        '缺失单元引用 ' +
          st.missingRefHit +
          ' 处' +
          (mCells.length ? '（' + mCells.slice(0, 5).join('、') + '）' : '')
      );
    }
    if (st.cycleRefHit > 0) {
      const cCells = Array.isArray(st.skippedCycleCells) ? st.skippedCycleCells : [];
      parts.push(
        '循环单元引用 ' +
          st.cycleRefHit +
          ' 处' +
          (cCells.length ? '（' + cCells.slice(0, 5).join('、') + '）' : '')
      );
    }
    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '引用未完整展开',
        content:
          '检测到' +
          (parts.join('，') || '异常单元引用') +
          '已跳过，当前视图、测距与 DRC 均为部分结果，请勿据此做最终工程判断。',
        showCancel: false,
      });
    }
  },

  handleSwitchCell() {
    const allList = this.data.allCells || [];
    if (allList.length <= 1) return;
    const open = !this.data.cellPanelOpen;
    const mode = this.data.hasSubCells ? this.data.cellViewMode || 'tree' : 'all';
    const filtered = this.buildFilteredCells(allList, this.data.cellTree || [], mode, '', this.data.activeCell);
    const hasAllTopsRow = (this.data.topCells || []).length > 1 ? 1 : 0;
    const totalRows = filtered.length + hasAllTopsRow;
    this.setData({
      cellPanelOpen: open,
      panelOpen: false,
      regionPanelOpen: false,
      drcPanelOpen: false,
      cellQuery: '',
      cellViewMode: mode,
      filteredCells: filtered,
      cellPanelBodyH: this.computePanelBodyH(Math.max(1, totalRows)),
    });
    if (!open && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  setCellViewMode(e) {
    const mode = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.mode;
    if (!mode || mode === this.data.cellViewMode) return;
    const filtered = this.buildFilteredCells(
      this.data.allCells || [],
      this.data.cellTree || [],
      mode,
      this.data.cellQuery,
      this.data.activeCell
    );
    const hasAllTopsRow = !this.data.cellQuery && (this.data.topCells || []).length > 1 ? 1 : 0;
    this.setData({
      cellViewMode: mode,
      filteredCells: filtered,
      cellPanelBodyH: this.computePanelBodyH(Math.max(1, filtered.length + hasAllTopsRow)),
    });
  },

  backToPrimaryTopCell() {
    const tops = this.data.topCells || [];
    if (!tops.length) return;
    this.setData({ cellPanelOpen: false });
    if (tops[0].name === this.data.activeCell) return;
    this.switchTopCell(tops[0].name);
  },

  closeCellPanel() {
    if (!this.data.cellPanelOpen) return;
    this.setData({ cellPanelOpen: false });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  onCellSearchInput(e) {
    const q = (e && e.detail && e.detail.value) || '';
    const filtered = this.buildFilteredCells(
      this.data.allCells || [],
      this.data.cellTree || [],
      this.data.cellViewMode,
      q,
      this.data.activeCell
    );
    const hasAllTopsRow = !q && (this.data.topCells || []).length > 1 ? 1 : 0;
    this.setData({
      cellQuery: q,
      filteredCells: filtered,
      cellPanelBodyH: this.computePanelBodyH(Math.max(1, filtered.length + hasAllTopsRow)),
    });
  },

  clearCellSearch() {
    this.onCellSearchInput({ detail: { value: '' } });
  },

  pickTopCell(e) {
    const target = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name;
    if (!target) return;
    if (target !== '__ALL__') {
      const info = (this.data.allCells || []).find((c) => c.name === target);
      if (info && !info.weight) {
        if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
          wx.showToast({ title: '该单元不含几何图形', icon: 'none' });
        }
        return;
      }
    }
    this.setData({ cellPanelOpen: false });
    if (target === this.data.activeCell) {
      if (this.renderMode === 'canvas') {
        this.ctx = null;
        this.canvasNode = null;
        setTimeout(() => this.initCanvas(true), 80);
      }
      return;
    }
    this.switchTopCell(target);
  },

  switchTopCell(cellName) {
    const id = String(this.fileId || '');
    const record = id ? store.get(id) : null;
    if (!record) {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '临时文件无法切换单元', icon: 'none' });
      }
      return;
    }
    if (typeof wx.showLoading === 'function') {
      wx.showLoading({ title: '切换单元…', mask: true });
    }
    getApp().globalData.sceneCache = null;
    gds
      .loadGdsStream(
        (onChunk) => store.readFileChunks(record.path, onChunk, { size: record.size || 0 }),
        { maxVerts: MAX_VERTS, topCell: cellName }
      )
      .then((scene) => {
        layersUtil.assignColors(scene.layers);
        getApp().globalData.sceneCache = { id: record.id, name: record.name, scene };
        if (typeof wx.hideLoading === 'function') wx.hideLoading();
        this.applyScene(record.name, scene, true);
        this.persistViewState();
      })
      .catch((error) => {
        if (typeof wx.hideLoading === 'function') wx.hideLoading();
        if (typeof wx.showModal === 'function') {
          wx.showModal({
            title: '切换失败',
            content: (error && error.message) || '无法读取该单元',
            showCancel: false,
          });
        }
      });
  },

  getBgColor() {
    return this.darkBg ? BG_DARK : BG_LIGHT;
  },

  isCanvasHidden() {
    return !!(
      (this.data.panelOpen ||
        this.data.cellPanelOpen ||
        this.data.regionPanelOpen ||
        this.data.drcPanelOpen ||
        (this.data.textEditor && this.data.textEditor.open) ||
        (this.data.regionEditor && this.data.regionEditor.open) ||
        (this.data.shareSheet && this.data.shareSheet.open)) &&
      this.renderMode === 'canvas'
    );
  },

  computePanelBodyH(layerCount) {
    const w = this.cvW || 375;
    const h = this.cvH || 480;
    const isLand = !!(this.orientState && this.orientState.isLandscape);
    const count = Math.max(1, layerCount || 0);
    if (isLand) {
      const rowH = 38;
      const capH = Math.max(110, Math.round(h - 92));
      return Math.min(capH, count * rowH);
    }
    const rpx = w / 750;
    const rowH = Math.max(40, Math.round(78 * rpx));
    const capH = Math.max(120, Math.min(280, Math.round(h * 0.42)));
    return Math.min(capH, count * rowH);
  },

  syncLayersData() {
    const list = this.scene ? this.scene.layers : [];
    const layers = [];
    let visibleCount = 0;
    let soloIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].visible) {
        visibleCount++;
        soloIdx = i;
      }
      const totalCount = list[i].totalCount || list[i].count;
      const countText =
        totalCount > list[i].count
          ? list[i].count + '/' + totalCount + ' 图形'
          : list[i].count + ' 图形';
      layers.push({
        index: i,
        label: list[i].label,
        color: list[i].color,
        count: list[i].count,
        totalCount,
        countText,
        visible: list[i].visible,
        solo: false,
      });
    }
    if (visibleCount === 1 && list.length > 1 && soloIdx >= 0) {
      layers[soloIdx].solo = true;
    }
    return {
      layers,
      visibleLayerCount: visibleCount,
      hasHiddenLayers: visibleCount < list.length,
      hasPreSolo: !!(this.preSoloMask && this.preSoloMask.length === list.length),
      panelBodyH: this.computePanelBodyH(list.length),
    };
  },

  buildLayerData() {
    return this.syncLayersData().layers;
  },

  initCanvas(preserveView) {
    if (this.isCanvasHidden()) {
      this.ctx = null;
      this.canvasNode = null;
      return;
    }
    const seq = ++this.initSeq;
    this.drawSeq = (this.drawSeq || 0) + 1;
    this.cancelProgressiveRender();
    if (this.drawTimer) {
      clearTimeout(this.drawTimer);
      this.drawTimer = null;
    }
    if (this.initFallbackTimer) {
      clearTimeout(this.initFallbackTimer);
      this.initFallbackTimer = null;
    }

    const metrics = orientation.readWindowMetrics();
    const orient = this.orientState || orientation.computeLayoutState(metrics, !!this.manualRotated);
    this.orientState = orient;
    const isLand = !!orient.isLandscape;
    const shellW = orient.shellW || 375;
    const shellH = orient.shellH || 600;
    let w;
    let h;
    let topH;
    if (isLand) {
      topH = 40;
      const railW = 54;
      w = Math.max(200, Math.round(shellW - railW));
      h = Math.max(160, Math.round(shellH - topH));
    } else {
      const rpx = shellW / 750;
      // 顶栏 112rpx + 工具栏 132rpx 之外都是画面
      topH = Math.round(112 * rpx);
      w = Math.round(shellW);
      h = Math.max(180, Math.round(shellH - topH - Math.round(132 * rpx)));
    }
    const pixelRatio = Math.min(Math.max(orient.dpr || 1, 1), 3);

    this.topOffset = topH;
    this.leftOffset = 0;
    this.dpr = 1;
    this.cvW = w;
    this.cvH = h;
    this.drawing = false;
    this.pendingRender = false;
    this.pendingFast = undefined;
    this.ctx = null;
    this.canvasNode = null;
    this.cacheCanvas = null;
    this.cacheCtx = null;
    this.cacheView = null;

    const startRender = () => {
      if (seq !== this.initSeq || this.isCanvasHidden()) return;
      if (!preserveView || !this.hasView) {
        this.fitToView();
        if (this.pendingRestoreView) {
          const rv = this.pendingRestoreView;
          this.pendingRestoreView = null;
          if (rv.scale >= this.minScale() && rv.scale <= this.maxScale()) {
            this.scale = rv.scale;
            this.cx = rv.cx;
            this.cy = rv.cy;
          }
        }
      } else if (this.scene && this.cvW && this.cvH) {
        // 横竖屏切换且保持局部缩放中心时，同步更新 fitScale 以匹配新画布比例
        const b = this.scene.bbox;
        const bw = Math.max(b.x1 - b.x0, 1);
        const bh = Math.max(b.y1 - b.y0, 1);
        this.fitScale = Math.min(this.cvW / bw, this.cvH / bh) * 0.88;
        if (this.scale < this.minScale()) this.scale = this.minScale();
        if (this.scale > this.maxScale()) this.scale = this.maxScale();
      }
      this.render(false);
      this.updateHud(true);
      if (this.rulerP1) this.updateRulerOverlay(true);
      this.updateAnnotOverlay(true);
      this.updateMinimapViewport(true);
    };

    const fallbackLegacyOrImage = () => {
      if (seq !== this.initSeq || this.isCanvasHidden()) return;
      if (this.initFallbackTimer) {
        clearTimeout(this.initFallbackTimer);
        this.initFallbackTimer = null;
      }
      const canLegacy = typeof wx.createCanvasContext === 'function';
      this.renderMode = canLegacy ? 'canvas' : 'image';
      this.dpr = 1;
      const bodyH = this.computePanelBodyH(this.scene ? this.scene.layers.length : 0);
      const drcHeights = this.computeDrcHeights();
      this.setData(
        Object.assign({ cvW: w, cvH: h, panelBodyH: bodyH, renderMode: this.renderMode, canvasTip: '' }, drcHeights),
        () => {
          if (seq !== this.initSeq || this.isCanvasHidden()) return;
          if (this.renderMode === 'canvas') {
            try {
              this.ctx = wx.createCanvasContext('gdsCanvas', this);
            } catch (e) {
              this.ctx = null;
              this.renderMode = 'image';
              this.setData({ renderMode: 'image' });
            }
          }
          startRender();
        }
      );
    };

    // 优先使用 Canvas 2D（支持真实 dpr 且同步渲染不丢帧），不支持时自动降级到旧版 Canvas 或 SVG
    if (typeof wx.createSelectorQuery === 'function') {
      this.renderMode = 'canvas2d';
      const bodyH = this.computePanelBodyH(this.scene ? this.scene.layers.length : 0);
      const drcHeights = this.computeDrcHeights();
      this.setData(
        Object.assign({ cvW: w, cvH: h, panelBodyH: bodyH, renderMode: 'canvas2d', canvasTip: '' }, drcHeights),
        () => {
          if (seq !== this.initSeq || this.isCanvasHidden()) return;
          let settled = false;
          const finishFallback = () => {
            if (settled || seq !== this.initSeq) return;
            settled = true;
            fallbackLegacyOrImage();
          };
          this.initFallbackTimer = setTimeout(finishFallback, 260);
          try {
            wx.createSelectorQuery()
              .in(this)
              .select('.stage')
              .boundingClientRect()
              .select('#gdsCanvas')
              .fields({ node: true, size: true, rect: true })
              .exec((res) => {
                if (settled || seq !== this.initSeq || this.isCanvasHidden()) return;
                const stageRaw = res && res.length > 1 ? res[0] : null;
                const hit = res && res.length > 1 ? res[1] : res && res[0];
                const node = hit && hit.node;
                const ctx = node && typeof node.getContext === 'function' ? node.getContext('2d') : null;
                if (!ctx) {
                  finishFallback();
                  return;
                }
                settled = true;
                if (this.initFallbackTimer) {
                  clearTimeout(this.initFallbackTimer);
                  this.initFallbackTimer = null;
                }
                const mapped = orientation.mapRectFromPhysical(stageRaw || hit, this.orientState);
                const cw = mapped && mapped.width > 50 ? Math.round(mapped.width) : w;
                const ch = mapped && mapped.height > 50 ? Math.round(mapped.height) : h;
                if (mapped) {
                  this.topOffset = mapped.top;
                  this.leftOffset = mapped.left;
                }
                const pw = Math.round(cw * pixelRatio);
                const ph = Math.round(ch * pixelRatio);
                this.cvW = cw;
                this.cvH = ch;
                this.dpr = pixelRatio;
                node.width = pw;
                node.height = ph;
                this.canvasNode = node;
                this.ctx = ctx;
                this.setupOffscreenCache(pw, ph);
                if (cw !== w || ch !== h) {
                  const nextBodyH = this.computePanelBodyH(this.scene ? this.scene.layers.length : 0);
                  this.setData(Object.assign({ cvW: cw, cvH: ch, panelBodyH: nextBodyH }, this.computeDrcHeights()));
                }
                startRender();
              });
          } catch (e) {
            finishFallback();
          }
        }
      );
      return;
    }

    fallbackLegacyOrImage();
  },

  setupOffscreenCache(pw, ph) {
    this.cacheCanvas = null;
    this.cacheCtx = null;
    this.cacheView = null;
    if (typeof wx !== 'undefined' && typeof wx.createOffscreenCanvas === 'function') {
      try {
        const off = wx.createOffscreenCanvas({ type: '2d', width: pw, height: ph });
        const octx = off && typeof off.getContext === 'function' ? off.getContext('2d') : null;
        if (octx) {
          this.cacheCanvas = off;
          this.cacheCtx = octx;
        }
      } catch (e) {
        this.cacheCanvas = null;
        this.cacheCtx = null;
      }
    }
  },

  captureCanvasCache() {
    if (!this.cacheCtx || !this.cacheCanvas || !this.canvasNode) return;
    if (typeof this.cacheCtx.drawImage !== 'function') return;
    try {
      if (typeof this.cacheCtx.setTransform === 'function') {
        this.cacheCtx.setTransform(1, 0, 0, 1, 0, 0);
      }
      if (typeof this.cacheCtx.clearRect === 'function') {
        this.cacheCtx.clearRect(0, 0, this.cacheCanvas.width, this.cacheCanvas.height);
      }
      this.cacheCtx.drawImage(this.canvasNode, 0, 0);
      this.cacheView = {
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
        w: this.cvW,
        h: this.cvH,
      };
    } catch (e) {
      this.cacheView = null;
    }
  },

  computePreviewTransform() {
    const cv = this.cacheView;
    if (!cv || !cv.scale) return null;
    const k = this.scale / cv.scale;
    const tx = (this.cvW / 2) * (1 - k) + (cv.cx - this.cx) * this.scale;
    const ty = (this.cvH / 2) * (1 - k) + (this.cy - cv.cy) * this.scale;
    return { k, tx, ty };
  },

  renderPreview() {
    const scene = this.scene;
    if (!scene || !this.cvW || this.isCanvasHidden()) return;
    this.cancelProgressiveRender();

    // 1) Canvas 2D：用离屏位图做 1ms 平移/缩放预览，彻底摆脱交互期全量矢量重绘
    if (this.renderMode === 'canvas2d') {
      const ctx = this.ctx;
      if (!ctx) return;
      if (this.cacheCanvas && this.cacheView && typeof ctx.drawImage === 'function') {
        const tf = this.computePreviewTransform();
        if (tf) {
          // 单次连续捏合超过 3.5x 或缩到 0.3x 以下时顺手刷新一次矢量缓存，避免糊掉
          if (tf.k > 3.5 || tf.k < 0.3) {
            this.render(false);
            return;
          }
          if (typeof ctx.setTransform === 'function') {
            ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
          }
          ctx.fillStyle = this.getBgColor();
          ctx.fillRect(0, 0, this.cvW, this.cvH);
          ctx.drawImage(this.cacheCanvas, tf.tx, tf.ty, this.cvW * tf.k, this.cvH * tf.k);
          this.drawAnnotationsOnCanvas(ctx);
          this.updateHud();
          return;
        }
      }
      // 无离屏缓存时按 32ms 节流快速重绘
      const now = Date.now();
      if (now - (this.previewAt || 0) >= 32) {
        this.previewAt = now;
        this.render(true);
      }
      return;
    }

    // 2) SVG <image> 模式：交互期间仅改 CSS transform，不重新拼 SVG / 不传大 base64
    if (this.renderMode === 'image') {
      if (this.cacheView && this.data.svgSrc) {
        const tf = this.computePreviewTransform();
        if (tf) {
          const now = Date.now();
          if (now - (this.previewAt || 0) >= 24) {
            this.previewAt = now;
            const css =
              'translate3d(' +
              tf.tx.toFixed(1) +
              'px,' +
              tf.ty.toFixed(1) +
              'px,0) scale(' +
              tf.k.toFixed(4) +
              ')';
            this.setData({ imgTransform: css });
            this.updateHud();
          }
          return;
        }
      }
      this.scheduleImageRender(true);
      return;
    }

    // 3) 旧版 Canvas：32ms 节流避免触控事件打爆跨层队列
    const now = Date.now();
    if (now - (this.previewAt || 0) >= 32) {
      this.previewAt = now;
      this.render(true);
    }
  },

  fitToView() {
    if (!this.scene || !this.cvW) return;
    const b = this.scene.bbox;
    const w = Math.max(b.x1 - b.x0, 1);
    const h = Math.max(b.y1 - b.y0, 1);
    const s = Math.min(this.cvW / w, this.cvH / h) * 0.88;
    this.fitScale = s;
    this.scale = s;
    this.cx = (b.x0 + b.x1) / 2;
    this.cy = (b.y0 + b.y1) / 2;
    this.hasView = true;
  },

  minScale() {
    return (this.fitScale || 1) * 0.12;
  },

  maxScale() {
    return (this.fitScale || 1) * 6000;
  },

  zoomAt(px, py, ratio) {
    const s = this.scale;
    let ns = s * ratio;
    const lo = this.minScale();
    const hi = this.maxScale();
    if (ns < lo) ns = lo;
    if (ns > hi) ns = hi;
    if (ns === s) return;
    const halfW = this.cvW / 2;
    const halfH = this.cvH / 2;
    const wx0 = (px - halfW) / s + this.cx;
    const wy0 = -(py - halfH) / s + this.cy;
    this.cx = wx0 - (px - halfW) / ns;
    this.cy = wy0 + (py - halfH) / ns;
    this.scale = ns;
  },

  render(fast) {
    const scene = this.scene;
    if (!scene || !this.cvW) return;
    if (this.isCanvasHidden()) return;

    if (this.renderMode === 'image') {
      this.scheduleImageRender(!!fast);
      return;
    }

    const ctx = this.ctx;
    if (!ctx) return;

    // Canvas 2D 分帧渐进渲染：小版图/局部放大首片 (<16ms) 同步画完；超大版图自动切片续画，绝不白屏卡死
    if (this.renderMode === 'canvas2d') {
      this.cancelProgressiveRender();
      const jobId = this.renderJobId;
      const job = createSceneRenderer(
        ctx,
        scene,
        {
          w: this.cvW,
          h: this.cvH,
          dpr: this.dpr,
          scale: this.scale,
          cx: this.cx,
          cy: this.cy,
        },
        {
          fast: !!fast,
          wire: !!this.wireframe,
          bg: this.getBgColor(),
          outline: !fast,
          outlineWidth: 0.5,
          maxOutlinePolys: 4000,
        }
      );

      const finishJob = () => {
        this.drawn = job.result;
        if (!fast) {
          this.captureCanvasCache();
        }
        // 在离屏纯版图缓存采集之后再叠加绘制手写标注，使手写/擦除可直接复绘离屏缓存实现 60fps 零版图重绘
        this.drawAnnotationsOnCanvas(ctx);
        if (this.data.canvasTip) {
          this.setData({ canvasTip: '' });
        }
        this.updateHud();
      };

      // 首片 16ms 同步推进：常规与局部视图一次完成，无额外延迟
      if (job.step(16)) {
        finishJob();
        return;
      }

      // 超大版图：首片已上屏，提示进度并分帧续画，保证手势与返回按钮随时响应
      if (!this.data.canvasTip) {
        this.setData({ canvasTip: '正在加载版图细节…' });
      }
      this.updateHud();
      const pump = () => {
        this.sliceTimer = null;
        if (jobId !== this.renderJobId || this.isCanvasHidden() || !this.ctx) return;
        if (job.step(16)) {
          finishJob();
          return;
        }
        this.sliceTimer = setTimeout(pump, 0);
      };
      this.sliceTimer = setTimeout(pump, 0);
      return;
    }

    if (this.drawing) {
      // 上一帧还没提交完：记下来等释放后补画。
      // 松手时的精细帧绝不能被快速帧覆盖，否则画面会卡在 fast 模式。
      this.pendingRender = true;
      this.pendingFast =
        this.pendingFast === undefined ? !!fast : this.pendingFast && !!fast;
      return;
    }
    this.drawn = drawScene(
      ctx,
      scene,
      {
        w: this.cvW,
        h: this.cvH,
        dpr: this.dpr,
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
      },
      { fast: !!fast, wire: !!this.wireframe, bg: this.getBgColor() }
    );
    this.drawAnnotationsOnCanvas(ctx);
    if (typeof ctx.draw === 'function') {
      const seq = ++this.drawSeq;
      this.drawing = true;
      let done = false;
      const release = () => {
        if (done || seq !== this.drawSeq) return;
        done = true;
        if (this.drawTimer) {
          clearTimeout(this.drawTimer);
          this.drawTimer = null;
        }
        this.drawing = false;
        if (this.pendingRender) {
          const nextFast = this.pendingFast;
          this.pendingRender = false;
          this.pendingFast = undefined;
          this.render(nextFast);
        }
      };
      try {
        ctx.draw(false, release);
      } catch (e) {
        release();
      }
      this.drawTimer = setTimeout(release, 400);
    }
    this.updateHud();
  },

  scheduleImageRender(quick) {
    // 精细请求优先，不被后续快绘覆盖
    if (this.imageTimer) {
      this.pendingQuick = this.pendingQuick && quick;
      return;
    }
    this.pendingQuick = quick;
    this.imageTimer = setTimeout(() => {
      this.imageTimer = null;
      this.renderImage(this.pendingQuick);
    }, quick ? 80 : 100);
  },

  renderImage(quick) {
    if (!this.scene || !this.cvW || this.isCanvasHidden()) return;
    const view = {
      w: this.cvW,
      h: this.cvH,
      dpr: 1,
      scale: this.scale,
      cx: this.cx,
      cy: this.cy,
    };
    const baseOpts = {
      wire: !!this.wireframe,
      bg: this.getBgColor(),
      outline: true,
      outlineWidth: 0.5,
      maxOutlinePolys: 4000,
      annotStrokes: this.annotVisible ? this.getRenderStrokes() : [],
    };
    const totalPolys = (this.scene.stats && this.scene.stats.polys) || 0;
    try {
      // 拖动中先出轻量化版保流畅，大于 8px 的图形依然保持真实轮廓
      if (quick) {
        let fastSvg = sceneToSvg(
          this.scene,
          view,
          Object.assign({}, baseOpts, {
            fast: true,
            minStep: 3,
            halfPixel: false,
            stride: totalPolys > 15000 ? Math.max(4, Math.ceil(totalPolys / 6000)) : 1,
            maxBytes: SVG_MAX_BYTES,
          })
        );
        if (fastSvg.aborted || !fastSvg.svg) {
          fastSvg = sceneToSvg(
            this.scene,
            view,
            Object.assign({}, baseOpts, {
              fast: true,
              forceBox: true,
              minStep: 4,
              halfPixel: false,
              stride: Math.max(8, Math.ceil(totalPolys / 4000)),
            })
          );
        }
        this.drawn = fastSvg.drawn;
        this.cacheView = {
          scale: this.scale,
          cx: this.cx,
          cy: this.cy,
          w: this.cvW,
          h: this.cvH,
        };
        this.setData({ svgSrc: svgToDataUri(fastSvg.svg), imgTransform: '', canvasTip: '' });
        this.updateHud();
        return;
      }

      // 仅对最终命中的那一次 SVG 做 Base64 编码；每次尝试都带 maxBytes，超限立即提前中止避免卡死
      const nearFit = this.fitScale && this.scale <= this.fitScale * 1.15;
      let out = sceneToSvg(
        this.scene,
        view,
        Object.assign({}, baseOpts, {
          fast: false,
          minStep: nearFit && totalPolys > 20000 ? 1.8 : 0.7,
          halfPixel: !(nearFit && totalPolys > 20000),
          stride: 1,
          maxBytes: SVG_MAX_BYTES,
        })
      );

      // 超出 SVG 体积上限时，先加大曲线简化步长（保留全部图形真实形状）
      if (out.aborted || out.bytes > SVG_MAX_BYTES) {
        const steps = [2.2, 4.0];
        for (let i = 0; i < steps.length && (out.aborted || out.bytes > SVG_MAX_BYTES); i++) {
          out = sceneToSvg(
            this.scene,
            view,
            Object.assign({}, baseOpts, {
              fast: false,
              minStep: steps[i],
              halfPixel: false,
              stride: 1,
              maxBytes: SVG_MAX_BYTES,
            })
          );
        }
      }

      // 仍超上限时按步长逐步抽稀；只在极端步长下才迫不得已退成包围盒块
      let usedStride = 1;
      let usedForceBox = false;
      if (out.aborted || out.bytes > SVG_MAX_BYTES) {
        for (let stride = 2; stride <= 64; stride *= 2) {
          usedStride = stride;
          usedForceBox = stride >= 32;
          out = sceneToSvg(
            this.scene,
            view,
            Object.assign({}, baseOpts, {
              fast: stride >= 8,
              forceBox: usedForceBox,
              minStep: 2.5,
              halfPixel: false,
              stride: stride,
              maxBytes: SVG_MAX_BYTES,
            })
          );
          if (!out.aborted && out.bytes <= SVG_MAX_BYTES) break;
        }
      }

      // 终极兜底：超大版图确保一定出图不白屏
      if (out.aborted || !out.svg) {
        usedStride = Math.max(64, Math.ceil(totalPolys / 5000));
        usedForceBox = true;
        out = sceneToSvg(
          this.scene,
          view,
          Object.assign({}, baseOpts, {
            fast: true,
            forceBox: true,
            minStep: 4,
            halfPixel: false,
            stride: usedStride,
          })
        );
      }

      this.drawn = out.drawn;
      this.cacheView = {
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
        w: this.cvW,
        h: this.cvH,
      };
      let tipText = '';
      if (usedStride > 1 || usedForceBox) {
        const halfW = (this.cvW / 2) / this.scale;
        const halfH = (this.cvH / 2) / this.scale;
        const vx0 = this.cx - halfW;
        const vx1 = this.cx + halfW;
        const vy0 = this.cy - halfH;
        const vy1 = this.cy + halfH;
        let visCandidates = 0;
        const ls = this.scene.layers || [];
        for (let li = 0; li < ls.length; li++) {
          const L = ls[li];
          if (!L.visible) continue;
          const bb = L.bb;
          const n = L.n.length;
          for (let i = 0; i < n; i++) {
            const p = i * 4;
            if (bb[p + 2] >= vx0 && bb[p] <= vx1 && bb[p + 3] >= vy0 && bb[p + 1] <= vy1) {
              visCandidates++;
            }
          }
        }
        const drawnPolys = out.drawn && typeof out.drawn.polys === 'number' ? out.drawn.polys : Number(out.drawn) || 0;
        if (visCandidates > drawnPolys) {
          tipText = '当前画面已简化（绘制 ' + drawnPolys + ' / 可见 ' + visCandidates + '，放大查看完整细节）';
        }
      }
      this.setData({ svgSrc: svgToDataUri(out.svg), imgTransform: '', canvasTip: tipText });
    } catch (e) {
      this.setData({
        canvasTip: '出图失败：' + ((e && e.message) || '未知错误'),
      });
    }
    this.updateHud();
  },

  updateHud(force) {
    const now = Date.now();
    if (!force && now - (this.hudAt || 0) < 160) return;
    this.hudAt = now;
    if (!this.scene || !this.scale) return;
    const umPerPx = this.scene.dbUnitUm / this.scale;
    let text;
    if (umPerPx >= 1) {
      text = '1 px ≈ ' + umPerPx.toFixed(2) + ' μm';
    } else {
      text = '1 px ≈ ' + (umPerPx * 1000).toFixed(1) + ' nm';
    }
    this.setData({
      scaleText: text,
      scaleBar: computeNiceScaleBar(this.scene.dbUnitUm, this.scale),
    });
  },

  worldToScreen(wx, wy) {
    return {
      x: (wx - this.cx) * this.scale + this.cvW / 2,
      y: -(wy - this.cy) * this.scale + this.cvH / 2,
    };
  },

  hitRulerHandle(pt) {
    if (this.rulerP2) {
      const s2 = this.worldToScreen(this.rulerP2.wx, this.rulerP2.wy);
      if (Math.hypot(pt.x - s2.x, pt.y - s2.y) <= RULER_HIT_PX) return 'p2';
    }
    if (this.rulerP1) {
      const s1 = this.worldToScreen(this.rulerP1.wx, this.rulerP1.wy);
      if (Math.hypot(pt.x - s1.x, pt.y - s1.y) <= RULER_HIT_PX) return 'p1';
    }
    return null;
  },

  snapWorldPoint(px, py, refPoint) {
    return snapPoint(
      this.scene,
      {
        w: this.cvW,
        h: this.cvH,
        scale: this.scale,
        cx: this.cx,
        cy: this.cy,
      },
      px,
      py,
      RULER_SNAP_PX,
      {
        ref: refPoint || null,
        ortho: !!(this.rulerOrtho && refPoint),
      }
    );
  },

  placeRulerAt(px, py) {
    if (!this.scene || !this.cvW) return;
    if (!this.rulerP1 || this.rulerP2) {
      this.rulerP1 = this.snapWorldPoint(px, py, null);
      this.rulerP2 = null;
    } else {
      this.rulerP2 = this.snapWorldPoint(px, py, this.rulerP1);
    }
    this.updateRulerOverlay(true);
  },

  formatSnapLabel(snapped) {
    if (snapped === 'perp') return '垂直吸附';
    if (snapped === 'ortho') return '正交锁定';
    if (snapped === 'vertex') return '吸附顶点';
    if (snapped === 'edge') return '吸附边缘';
    return '';
  },

  formatPointSummary(pt) {
    if (!pt || !pt.snapped) return '自由点';
    const kindMap = {
      perp: '垂直吸附',
      ortho: '正交锁定',
      vertex: '顶点',
      edge: '边缘',
    };
    const kind = kindMap[pt.snapped] || '吸附点';
    return pt.layerLabel ? pt.layerLabel + ' ' + kind : kind;
  },

  updateRulerOverlay(force) {
    if (!this.rulerP1) {
      if (this.data.ruler && this.data.ruler.hasP1) {
        this.setData({ ruler: { hasP1: false, hasP2: false } });
      }
      return;
    }
    const now = Date.now();
    if (!force && now - (this.rulerAt || 0) < 24) return;
    this.rulerAt = now;

    const p1 = this.rulerP1;
    const s1 = this.worldToScreen(p1.wx, p1.wy);
    const out = {
      hasP1: true,
      hasP2: false,
      x1: Math.round(s1.x * 10) / 10,
      y1: Math.round(s1.y * 10) / 10,
      snap1: !!p1.snapped,
      snap2: false,
      snapLabel: this.formatSnapLabel(p1.snapped),
      showGuides: false,
    };

    if (this.rulerP2) {
      const p2 = this.rulerP2;
      const s2 = this.worldToScreen(p2.wx, p2.wy);
      const dxPx = s2.x - s1.x;
      const dyPx = s2.y - s1.y;
      const len = Math.sqrt(dxPx * dxPx + dyPx * dyPx);
      const deg = (Math.atan2(dyPx, dxPx) * 180) / Math.PI;

      const um = this.scene ? this.scene.dbUnitUm : 1;
      const dxUm = Math.abs(p2.wx - p1.wx) * um;
      const dyUm = Math.abs(p2.wy - p1.wy) * um;
      const distUm = Math.sqrt(dxUm * dxUm + dyUm * dyUm);

      const rawMx = (s1.x + s2.x) * 0.5;
      const rawMy = (s1.y + s2.y) * 0.5;
      const minMx = Math.min(48, this.cvW * 0.5);
      const maxMx = Math.max(minMx, this.cvW - 48);
      const minMy = Math.min(92, this.cvH * 0.5);
      const maxMy = Math.max(minMy, this.cvH - 28);
      out.hasP2 = true;
      out.x2 = Math.round(s2.x * 10) / 10;
      out.y2 = Math.round(s2.y * 10) / 10;
      out.len = Math.round(len * 10) / 10;
      out.deg = Math.round(deg * 100) / 100;
      out.mx = Math.round(Math.max(minMx, Math.min(maxMx, rawMx)) * 10) / 10;
      out.my = Math.round(Math.max(minMy, Math.min(maxMy, rawMy)) * 10) / 10;
      const isApprox = !!(this.data.truncated || this.data.lowPrecision);
      const isPartialView = !!(this.data.incomplete || this.data.depthExceeded || this.data.refIncomplete);
      out.distText = layersUtil.formatLength(distUm);
      out.approx = isApprox;
      out.partialView = isPartialView;
      out.approxReason = this.data.truncated
        ? '采样近似'
        : this.data.lowPrecision
          ? '单精度近似'
          : isPartialView
            ? '部分展开'
            : '';
      out.distDisplay = isApprox ? '≈ ' + out.distText : out.distText;
      out.dxText = layersUtil.formatLength(dxUm);
      out.dyText = layersUtil.formatLength(dyUm);
      out.snap2 = !!p2.snapped;
      out.snapLabel = this.formatSnapLabel(p2.snapped) || out.snapLabel;
      const l1 = p1.layerLabel || '';
      const l2 = p2.layerLabel || '';
      out.layerHint = l1 && l2 ? (l1 === l2 ? l1 : l1 + ' → ' + l2) : l1 || l2 || '';

      if (Math.abs(dxPx) > 10 && Math.abs(dyPx) > 10) {
        out.showGuides = true;
        out.gx = Math.round(Math.min(s1.x, s2.x) * 10) / 10;
        out.gw = Math.round(Math.abs(dxPx) * 10) / 10;
        out.gy = Math.round(Math.min(s1.y, s2.y) * 10) / 10;
        out.gh = Math.round(Math.abs(dyPx) * 10) / 10;
      }
    }

    this.setData({ ruler: out });
  },

  toggleRulerOrtho() {
    this.rulerOrtho = !this.rulerOrtho;
    this.setData({ rulerOrtho: this.rulerOrtho });
    // 切到垂直模式时，如果已有 A、B 两点，立即将 B 重新垂直吸附到目标边或正交轴
    if (this.rulerOrtho && this.rulerP1 && this.rulerP2) {
      const s2 = this.worldToScreen(this.rulerP2.wx, this.rulerP2.wy);
      this.rulerP2 = this.snapWorldPoint(s2.x, s2.y, this.rulerP1);
      this.updateRulerOverlay(true);
    }
  },

  toggleRuler() {
    if (this.data.panelOpen) {
      this.closePanel();
    }
    if (this.data.cellPanelOpen) {
      this.closeCellPanel();
    }
    if (this.data.drcPanelOpen) {
      this.closeDrcPanel();
    }
    if (this.annotMode) {
      this.annotMode = false;
      this.activeStroke = null;
      this.setData({ annotMode: false });
    }
    if (this.regionMode || this.data.regionPanelOpen) {
      this.regionMode = false;
      this.setData({
        regionMode: false,
        regionPanelOpen: false,
        regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
      });
    }
    this.rulerMode = !this.rulerMode;
    // 退出测距时如果只点了起点还没成对，清理掉孤立起点
    if (!this.rulerMode && this.rulerP1 && !this.rulerP2) {
      this.rulerP1 = null;
      this.setData({ rulerMode: false, ruler: { hasP1: false, hasP2: false } });
      return;
    }
    this.setData({ rulerMode: this.rulerMode });
  },

  /* ---------- 版图标注（手写 / 文字 / 擦除 / 持久化记忆） ---------- */

  screenToAbs(px, py) {
    const ox = (this.scene && this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene && this.scene.origin && this.scene.origin.y) || 0;
    return {
      ax: (px - this.cvW / 2) / this.scale + this.cx + ox,
      ay: -(py - this.cvH / 2) / this.scale + this.cy + oy,
    };
  },

  absToScreen(ax, ay) {
    const ox = (this.scene && this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene && this.scene.origin && this.scene.origin.y) || 0;
    return {
      x: (ax - ox - this.cx) * this.scale + this.cvW / 2,
      y: -(ay - oy - this.cy) * this.scale + this.cvH / 2,
    };
  },

  getRenderStrokes() {
    const base = (this.annots && this.annots.strokes) || [];
    if (this.activeStroke && this.activeStroke.pts && this.activeStroke.pts.length >= 2) {
      return base.concat([this.activeStroke]);
    }
    return base;
  },

  drawAnnotationsOnCanvas(ctx) {
    if (!ctx || !this.scene || !this.annotVisible) return;
    const strokes = this.getRenderStrokes();
    if (!strokes.length) return;
    if (typeof ctx.save === 'function') ctx.save();
    if (this.renderMode === 'canvas2d' && typeof ctx.setTransform === 'function') {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }
    if (typeof ctx.setLineCap === 'function') {
      ctx.setLineCap('round');
      ctx.setLineJoin('round');
    } else {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    }
    const ox = (this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene.origin && this.scene.origin.y) || 0;
    const halfW = this.cvW / 2;
    const halfH = this.cvH / 2;
    const s = this.scale;
    const cx = this.cx;
    const cy = this.cy;
    const toScreen = (ax, ay) => ({
      x: (ax - ox - cx) * s + halfW,
      y: -(ay - oy - cy) * s + halfH,
    });

    for (let i = 0; i < strokes.length; i++) {
      annotDraw.drawAnnotStroke(ctx, strokes[i], toScreen);
    }
    if (typeof ctx.restore === 'function') ctx.restore();
  },

  redrawAnnotationsFast() {
    if (!this.scene || !this.cvW || this.isCanvasHidden()) return;
    if (this.renderMode === 'canvas2d') {
      const ctx = this.ctx;
      if (!ctx) return;
      if (this.cacheCanvas && this.cacheView && typeof ctx.drawImage === 'function') {
        const tf = this.computePreviewTransform();
        if (tf) {
          if (typeof ctx.setTransform === 'function') {
            ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
          }
          ctx.fillStyle = this.getBgColor();
          ctx.fillRect(0, 0, this.cvW, this.cvH);
          ctx.drawImage(this.cacheCanvas, tf.tx, tf.ty, this.cvW * tf.k, this.cvH * tf.k);
          this.drawAnnotationsOnCanvas(ctx);
          return;
        }
      }
      this.render(false);
      return;
    }
    if (this.renderMode === 'canvas') {
      this.render(false);
    }
  },

  updateAnnotOverlay(force) {
    this.updateDrcOverlay(force);
    const notes = (this.annots && this.annots.notes) || [];
    if (!this.annotVisible || !notes.length || !this.scene || !this.cvW) {
      if (this.data.annotNotesView && this.data.annotNotesView.length) {
        this.setData({ annotNotesView: [] });
      }
      return;
    }
    const now = Date.now();
    if (!force && now - (this.annotAt || 0) < 24) return;
    this.annotAt = now;
    const out = [];
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const sp = this.absToScreen(n.x, n.y);
      if (sp.x < -140 || sp.x > this.cvW + 140 || sp.y < -60 || sp.y > this.cvH + 60) {
        continue;
      }
      out.push({
        id: n.id,
        x: Math.round(sp.x * 10) / 10,
        y: Math.round(sp.y * 10) / 10,
        text: n.text,
        color: n.color || ANNOT_COLORS[0],
      });
    }
    this.setData({ annotNotesView: out });
  },

  cloneAnnots() {
    return {
      strokes: this.annots.strokes.map((st) => ({
        id: st.id,
        kind: st.kind || 'pen',
        color: st.color,
        widthPx: st.widthPx,
        pts: st.pts.slice(),
      })),
      notes: this.annots.notes.map((n) => ({
        id: n.id,
        x: n.x,
        y: n.y,
        text: n.text,
        color: n.color,
      })),
    };
  },

  pushAnnotUndo() {
    this.annotUndoStack.push(this.cloneAnnots());
    if (this.annotUndoStack.length > 30) {
      this.annotUndoStack.shift();
    }
  },

  saveAnnots() {
    if (!this.fileId) return true;
    const ok = store.saveAnnotations(this.fileId, this.data.activeCell || '', this.annots);
    if (!ok) {
      if (!this.data.annotUnsaved) this.setData({ annotUnsaved: true });
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '标注保存失败（存储空间可能不足），请点重试', icon: 'none' });
      }
      return false;
    }
    if (this.data.annotUnsaved) this.setData({ annotUnsaved: false });
    return true;
  },

  retrySaveAnnots() {
    if (this.saveAnnots()) {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '标注已保存', icon: 'none' });
      }
    }
  },

  syncAnnotMeta() {
    const count =
      ((this.annots && this.annots.strokes.length) || 0) +
      ((this.annots && this.annots.notes.length) || 0);
    this.setData({
      annotCount: count,
      canUndoAnnot: this.annotUndoStack.length > 0,
    });
  },

  toggleAnnot() {
    if (this.data.panelOpen) this.closePanel();
    if (this.data.cellPanelOpen) this.closeCellPanel();
    if (this.data.regionPanelOpen) this.closeRegionPanel();
    if (this.data.drcPanelOpen) this.closeDrcPanel();
    if (this.regionMode) {
      this.regionMode = false;
      this.setData({
        regionMode: false,
        regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
      });
    }
    if (this.rulerMode) {
      this.rulerMode = false;
      this.setData({ rulerMode: false });
    }
    this.annotMode = !this.annotMode;
    this.activeStroke = null;
    if (this.annotMode && !this.annotVisible) {
      this.annotVisible = true;
      this.setData({ annotMode: true, annotVisible: true });
      this.redrawAnnotationsFast();
      if (this.renderMode === 'image') this.render(false);
      this.updateAnnotOverlay(true);
      return;
    }
    this.setData({ annotMode: this.annotMode });
  },

  selectAnnotTool(e) {
    const tool = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tool;
    if (!tool) return;
    this.annotTool = tool;
    this.activeStroke = null;
    this.setData({ annotTool: tool });
  },

  selectAnnotColor(e) {
    const color = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.color;
    if (!color) return;
    this.annotColor = color;
    this.setData({ annotColor: color });
  },

  toggleAnnotVisible() {
    this.annotVisible = !this.annotVisible;
    this.setData({ annotVisible: this.annotVisible });
    this.redrawAnnotationsFast();
    if (this.renderMode === 'image') this.render(false);
    this.updateAnnotOverlay(true);
  },

  undoAnnot() {
    if (!this.annotUndoStack.length) return;
    this.annots = this.annotUndoStack.pop();
    this.activeStroke = null;
    this.saveAnnots();
    this.syncAnnotMeta();
    this.redrawAnnotationsFast();
    if (this.renderMode === 'image') this.render(false);
    this.updateAnnotOverlay(true);
  },

  clearAnnots() {
    const total = this.annots.strokes.length + this.annots.notes.length;
    if (!total) return;
    const doClear = () => {
      this.pushAnnotUndo();
      this.annots = { strokes: [], notes: [] };
      this.activeStroke = null;
      this.saveAnnots();
      this.syncAnnotMeta();
      this.redrawAnnotationsFast();
      if (this.renderMode === 'image') this.render(false);
      this.updateAnnotOverlay(true);
    };
    if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '清空标注',
        content: '将清空当前单元的全部 ' + total + ' 条手写与文字标注（可点撤销恢复）。',
        confirmColor: '#dc2626',
        success: (res) => {
          if (res && res.confirm) doClear();
        },
      });
    } else {
      doClear();
    }
  },

  eraseAt(px, py, swipeCtx) {
    if (!this.scene || !this.annotVisible) return false;
    const r2 = ERASER_HIT_PX * ERASER_HIT_PX;
    let hitStrokeIdx = -1;
    let hitNoteIdx = -1;

    // 1) 命中文字标注（锚点或胶囊区域）
    const notes = this.annots.notes;
    for (let i = notes.length - 1; i >= 0; i--) {
      const sp = this.absToScreen(notes[i].x, notes[i].y);
      const dx = px - sp.x;
      const dy = py - sp.y;
      const estW = Math.min(200, Math.max(44, (notes[i].text.length || 1) * 13 + 22));
      const inPill = px >= sp.x - 12 && px <= sp.x + estW + 14 && py >= sp.y - 20 && py <= sp.y + 20;
      if (dx * dx + dy * dy <= 24 * 24 || inPill) {
        hitNoteIdx = i;
        break;
      }
    }

    // 2) 命中图形标注（手写 / 框选 / 圈选 / 箭头）
    const strokes = this.annots.strokes;
    if (hitNoteIdx < 0) {
      const toScreen = (ax, ay) => this.absToScreen(ax, ay);
      for (let i = strokes.length - 1; i >= 0; i--) {
        if (annotDraw.hitTestStroke(strokes[i], px, py, ERASER_HIT_PX, toScreen)) {
          hitStrokeIdx = i;
          break;
        }
      }
    }

    if (hitNoteIdx < 0 && hitStrokeIdx < 0) return false;
    if (swipeCtx && !swipeCtx.snapshotTaken) {
      this.pushAnnotUndo();
      swipeCtx.snapshotTaken = true;
    } else if (!swipeCtx) {
      this.pushAnnotUndo();
    }

    if (hitNoteIdx >= 0) {
      notes.splice(hitNoteIdx, 1);
      this.updateAnnotOverlay(true);
    }
    if (hitStrokeIdx >= 0) {
      strokes.splice(hitStrokeIdx, 1);
      this.redrawAnnotationsFast();
    }
    this.syncAnnotMeta();
    return true;
  },

  openTextEditorAt(px, py) {
    const abs = this.screenToAbs(px, py);
    this.setData({
      textEditor: {
        open: true,
        id: '',
        value: '',
        ax: abs.ax,
        ay: abs.ay,
        color: this.annotColor,
      },
    });
  },

  onTapAnnotNote(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (!id) return;
    const notes = this.annots.notes;
    const idx = notes.findIndex((n) => n.id === id);
    if (idx < 0) return;
    if (this.annotMode && this.annotTool === 'eraser') {
      this.pushAnnotUndo();
      notes.splice(idx, 1);
      this.saveAnnots();
      this.syncAnnotMeta();
      this.updateAnnotOverlay(true);
      return;
    }
    const n = notes[idx];
    this.setData({
      textEditor: {
        open: true,
        id: n.id,
        value: n.text,
        ax: n.x,
        ay: n.y,
        color: n.color || this.annotColor,
      },
    });
  },

  onTextEditorInput(e) {
    const val = (e && e.detail && e.detail.value) || '';
    this.setData({ 'textEditor.value': val });
  },

  selectEditorColor(e) {
    const color = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.color;
    if (!color) return;
    this.annotColor = color;
    this.setData({ 'textEditor.color': color, annotColor: color });
  },

  closeTextEditor() {
    const wasOpen = this.data.textEditor && this.data.textEditor.open;
    if (!wasOpen) return;
    this.setData({
      textEditor: { open: false, id: '', value: '', ax: 0, ay: 0, color: this.annotColor },
    });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  confirmTextEditor() {
    const ed = this.data.textEditor;
    if (!ed || !ed.open) return;
    const text = String(ed.value || '').trim();
    if (!text) {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '请输入标注文字', icon: 'none' });
      }
      return;
    }
    this.pushAnnotUndo();
    if (ed.id) {
      const target = this.annots.notes.find((n) => n.id === ed.id);
      if (target) {
        target.text = text;
        target.color = ed.color || this.annotColor;
      }
    } else {
      this.annots.notes.push({
        id: 'n' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        x: ed.ax,
        y: ed.ay,
        text,
        color: ed.color || this.annotColor,
      });
    }
    this.saveAnnots();
    this.syncAnnotMeta();
    this.closeTextEditor();
    this.updateAnnotOverlay(true);
  },

  deleteEditingNote() {
    const ed = this.data.textEditor;
    if (!ed || !ed.id) return;
    const idx = this.annots.notes.findIndex((n) => n.id === ed.id);
    if (idx >= 0) {
      this.pushAnnotUndo();
      this.annots.notes.splice(idx, 1);
      this.saveAnnots();
      this.syncAnnotMeta();
    }
    this.closeTextEditor();
    this.updateAnnotOverlay(true);
  },

  noop() {},

  /* ---------- 区域显示模式（拉框放大 + 视窗书签记忆） ---------- */

  formatRegionSize(x0, y0, x1, y1) {
    const um = this.scene ? this.scene.dbUnitUm : 0.001;
    return (
      layersUtil.formatLength(Math.abs(x1 - x0) * um) +
      ' × ' +
      layersUtil.formatLength(Math.abs(y1 - y0) * um)
    );
  },

  buildRegionsData() {
    const list = this.regions || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      out.push({
        id: r.id,
        name: r.name,
        sizeText: this.formatRegionSize(r.x0, r.y0, r.x1, r.y1),
        active: r.id === this.activeRegionId,
      });
    }
    return {
      regions: out,
      regionPanelBodyH: this.computePanelBodyH(Math.max(1, out.length)),
    };
  },

  saveRegions() {
    if (!this.fileId) return true;
    return store.saveRegions(this.fileId, this.data.activeCell || '', this.regions);
  },

  openRegionEntry() {
    if (this.data.panelOpen) this.closePanel();
    if (this.data.cellPanelOpen) this.closeCellPanel();
    if (this.data.drcPanelOpen) this.closeDrcPanel();
    if (this.rulerMode) {
      this.rulerMode = false;
      this.setData({ rulerMode: false });
    }
    if (this.annotMode) {
      this.annotMode = false;
      this.activeStroke = null;
      this.setData({ annotMode: false });
    }
    // 尚无已存区域时直接进入拉框模式，已有区域时弹出悬浮区域列表方便一键聚焦
    if (!this.regions.length) {
      this.startRegionBox();
      return;
    }
    this.regionMode = false;
    this.setData(
      Object.assign(
        {
          regionMode: false,
          regionPanelOpen: true,
          regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
        },
        this.buildRegionsData()
      )
    );
  },

  startRegionBox() {
    if (this.data.panelOpen) this.closePanel();
    if (this.data.cellPanelOpen) this.closeCellPanel();
    if (this.data.drcPanelOpen) this.closeDrcPanel();
    const wasPanelOpen = this.data.regionPanelOpen;
    if (this.rulerMode) {
      this.rulerMode = false;
      this.setData({ rulerMode: false });
    }
    if (this.annotMode) {
      this.annotMode = false;
      this.activeStroke = null;
      this.setData({ annotMode: false });
    }
    this.regionMode = true;
    this.lastBoxRegion = null;
    this.setData({
      regionMode: true,
      regionPanelOpen: false,
      lastBoxRegion: null,
      regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
    });
    if (wasPanelOpen && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  exitRegionMode() {
    this.regionMode = false;
    this.lastBoxRegion = null;
    this.setData({
      regionMode: false,
      lastBoxRegion: null,
      regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
    });
  },

  openRegionListFromBar() {
    this.regionMode = false;
    this.setData(
      Object.assign(
        {
          regionMode: false,
          regionPanelOpen: true,
          regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
        },
        this.buildRegionsData()
      )
    );
  },

  closeRegionPanel() {
    if (!this.data.regionPanelOpen) return;
    this.setData({ regionPanelOpen: false });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  focusRegionBounds(x0, y0, x1, y1, regionId) {
    if (!this.scene || !this.cvW || !this.cvH) return;
    const ox = (this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene.origin && this.scene.origin.y) || 0;
    const rx0 = Math.min(x0, x1) - ox;
    const rx1 = Math.max(x0, x1) - ox;
    const ry0 = Math.min(y0, y1) - oy;
    const ry1 = Math.max(y0, y1) - oy;
    const w = Math.max(rx1 - rx0, 1e-6);
    const h = Math.max(ry1 - ry0, 1e-6);
    let s = Math.min(this.cvW / w, this.cvH / h) * 0.92;
    const lo = this.minScale();
    const hi = this.maxScale();
    if (s < lo) s = lo;
    if (s > hi) s = hi;
    this.scale = s;
    this.cx = (rx0 + rx1) * 0.5;
    this.cy = (ry0 + ry1) * 0.5;
    this.hasView = true;
    this.activeRegionId = regionId || '';
    this.setData(Object.assign({ activeRegionId: this.activeRegionId }, this.buildRegionsData()));
    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);
    this.persistViewState();
  },

  focusSavedRegion(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (!id) return;
    const target = this.regions.find((r) => r.id === id);
    if (!target) return;
    const wasPanelOpen = this.data.regionPanelOpen;
    this.setData({ regionPanelOpen: false });
    this.focusRegionBounds(target.x0, target.y0, target.x1, target.y1, target.id);
    if (wasPanelOpen && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  saveLastBoxRegion() {
    const box = this.lastBoxRegion;
    if (!box) return;
    this.setData({
      regionEditor: {
        open: true,
        id: '',
        value: '区域 ' + (this.regions.length + 1),
        x0: box.x0,
        y0: box.y0,
        x1: box.x1,
        y1: box.y1,
      },
    });
  },

  saveCurrentViewAsRegion() {
    if (!this.scene || !this.cvW || !this.cvH) return;
    const pTL = this.screenToAbs(0, 0);
    const pBR = this.screenToAbs(this.cvW, this.cvH);
    const x0 = Math.min(pTL.ax, pBR.ax);
    const x1 = Math.max(pTL.ax, pBR.ax);
    const y0 = Math.min(pTL.ay, pBR.ay);
    const y1 = Math.max(pTL.ay, pBR.ay);
    this.setData({
      regionPanelOpen: false,
      regionEditor: {
        open: true,
        id: '',
        value: '区域 ' + (this.regions.length + 1),
        x0,
        y0,
        x1,
        y1,
      },
    });
  },

  renameRegion(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const target = this.regions.find((r) => r.id === id);
    if (!target) return;
    this.setData({
      regionEditor: {
        open: true,
        id: target.id,
        value: target.name,
        x0: target.x0,
        y0: target.y0,
        x1: target.x1,
        y1: target.y1,
      },
    });
  },

  deleteRegion(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const idx = this.regions.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const removed = this.regions[idx];
    const prevActive = this.activeRegionId;
    this.regions.splice(idx, 1);
    if (this.activeRegionId === id) this.activeRegionId = '';
    if (!this.saveRegions()) {
      this.regions.splice(idx, 0, removed);
      this.activeRegionId = prevActive;
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '删除书签失败，请重试', icon: 'none' });
      }
      return;
    }
    this.setData(
      Object.assign(
        {
          activeRegionId: this.activeRegionId,
          regionPanelOpen: this.regions.length > 0 ? this.data.regionPanelOpen : false,
        },
        this.buildRegionsData()
      )
    );
    if (!this.regions.length && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  onRegionEditorInput(e) {
    const val = (e && e.detail && e.detail.value) || '';
    this.setData({ 'regionEditor.value': val });
  },

  closeRegionEditor() {
    if (!this.data.regionEditor || !this.data.regionEditor.open) return;
    this.setData({
      regionEditor: { open: false, id: '', value: '', x0: 0, y0: 0, x1: 0, y1: 0 },
    });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  confirmRegionEditor() {
    const ed = this.data.regionEditor;
    if (!ed || !ed.open) return;
    const name = String(ed.value || '').trim() || '区域 ' + (this.regions.length + 1);
    const prevRegions = this.regions.map((r) => Object.assign({}, r));
    const prevActiveId = this.activeRegionId;
    const prevLastBox = this.lastBoxRegion ? Object.assign({}, this.lastBoxRegion) : null;
    let savedId = ed.id;
    if (ed.id) {
      const target = this.regions.find((r) => r.id === ed.id);
      if (target) target.name = name;
    } else {
      savedId = 'r' + Date.now() + '_' + Math.floor(Math.random() * 1000);
      this.regions.unshift({
        id: savedId,
        name,
        x0: ed.x0,
        y0: ed.y0,
        x1: ed.x1,
        y1: ed.y1,
      });
      this.activeRegionId = savedId;
      if (this.lastBoxRegion) {
        this.lastBoxRegion = Object.assign({}, this.lastBoxRegion, { saved: true });
      }
    }
    const ok = this.saveRegions();
    if (!ok) {
      // 持久化失败：回滚内存状态并保留当前编辑弹窗与草稿，绝不谎报保存成功
      this.regions = prevRegions;
      this.activeRegionId = prevActiveId;
      this.lastBoxRegion = prevLastBox;
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        wx.showToast({ title: '区域保存失败（存储空间可能不足），请重试', icon: 'none' });
      }
      return;
    }
    this.setData(
      Object.assign(
        {
          activeRegionId: this.activeRegionId,
          lastBoxRegion: this.lastBoxRegion,
          regionEditor: { open: false, id: '', value: '', x0: 0, y0: 0, x1: 0, y1: 0 },
        },
        this.buildRegionsData()
      )
    );
    if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
      wx.showToast({ title: ed.id ? '已更新名称' : '已记住区域', icon: 'none' });
    }
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  clearRuler() {
    this.rulerP1 = null;
    this.rulerP2 = null;
    this.setData({ ruler: { hasP1: false, hasP2: false } });
  },

  copyRuler() {
    const r = this.data.ruler;
    if (!r || !r.hasP2 || !r.distText) return;
    const head = this.data.name + (this.data.activeCellLabel ? ' · ' + this.data.activeCellLabel : '');
    const isPerp =
      (this.rulerP2 && (this.rulerP2.snapped === 'perp' || this.rulerP2.snapped === 'ortho')) ||
      false;
    const metricPrefix = isPerp ? '垂直距离 ' : '距离 ';
    const valLine =
      metricPrefix +
      (r.approx ? '≈ ' : '') +
      r.distText +
      ' · Δx ' +
      r.dxText +
      ' · Δy ' +
      r.dyText +
      (r.approx ? ' [' + (r.approxReason || '近似值') + ']' : '') +
      (r.partialView ? ' [部分展开]' : '');
    const ptLine =
      'A: ' +
      this.formatPointSummary(this.rulerP1) +
      ' · B: ' +
      this.formatPointSummary(this.rulerP2);
    const text = head + '\n' + valLine + '\n' + ptLine;
    if (typeof wx !== 'undefined' && typeof wx.setClipboardData === 'function') {
      try {
        wx.setClipboardData({
          data: text,
          success: () => {
            if (typeof wx.showToast === 'function') {
              wx.showToast({ title: '已复制测量摘要', icon: 'none' });
            }
          },
        });
      } catch (e) {}
    }
  },

  scheduleQualityRender() {
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      this.render(false);
    }, 170);
  },

  // canvas 事件自带元素内坐标；普通元素只有 clientX/clientY，需要减去容器偏移
  touchPoint(touch) {
    return orientation.mapTouchToLocal(touch, this.leftOffset, this.topOffset, this.orientState);
  },

  onTouchStart(e) {
    const ts = e.touches;
    if (!ts || !ts.length) return;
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
      if (this.regionMode) {
        this.touch = { mode: 'box-region', sx: p0.x, sy: p0.y, ex: p0.x, ey: p0.y };
        return;
      }
      if (this.annotMode && this.annotTool === 'pen') {
        const abs = this.screenToAbs(p0.x, p0.y);
        this.activeStroke = {
          id: 's' + Date.now() + '_' + Math.floor(Math.random() * 1000),
          kind: 'pen',
          color: this.annotColor,
          widthPx: 3,
          pts: [abs.ax, abs.ay],
        };
        this.touch = { mode: 'draw-annot', lastX: p0.x, lastY: p0.y };
        this.redrawAnnotationsFast();
        return;
      }
      if (this.annotMode && (this.annotTool === 'rect' || this.annotTool === 'oval' || this.annotTool === 'arrow')) {
        const abs = this.screenToAbs(p0.x, p0.y);
        this.activeStroke = {
          id: 's' + Date.now() + '_' + Math.floor(Math.random() * 1000),
          kind: this.annotTool,
          color: this.annotColor,
          widthPx: 3,
          pts: [abs.ax, abs.ay, abs.ax, abs.ay],
        };
        this.touch = { mode: 'draw-shape', sx: p0.x, sy: p0.y, ex: p0.x, ey: p0.y };
        this.redrawAnnotationsFast();
        return;
      }
      if (this.annotMode && this.annotTool === 'eraser') {
        this.touch = { mode: 'erase-annot', snapshotTaken: false };
        this.eraseAt(p0.x, p0.y, this.touch);
        return;
      }
      // 命中尺子端点 A/B 时先标记候选拖动，手指实际移动后才真正拖动端点，避免短距离轻点落 B 被抢占
      const handle = this.rulerP1 ? this.hitRulerHandle(p0) : null;
      if (handle) {
        this.touch = { mode: 'drag-ruler', which: handle, dragged: false };
      } else {
        this.touch = { mode: 'pan', x: p0.x, y: p0.y };
      }
    } else {
      if (this.activeStroke) {
        this.activeStroke = null;
        this.redrawAnnotationsFast();
      }
      if (this.data.regionBox && this.data.regionBox.active) {
        this.setData({ regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' } });
      }
      const p1 = this.touchPoint(ts[1]);
      this.touch = {
        mode: 'zoom',
        d: dist(p0, p1),
        mx: (p0.x + p1.x) / 2,
        my: (p0.y + p1.y) / 2,
      };
    }
  },

  onTouchMove(e) {
    const ts = e.touches;
    if (!ts || !ts.length || !this.touch) return;
    const p0 = this.touchPoint(ts[0]);
    if (!this.moved) {
      if (Math.abs(p0.x - this.startX) > 8 || Math.abs(p0.y - this.startY) > 8) {
        this.moved = true;
      }
    }

    // 单指拉框选区放大（纯视图层虚线框，零版图重绘）
    if (ts.length === 1 && this.touch.mode === 'box-region') {
      this.touch.ex = p0.x;
      this.touch.ey = p0.y;
      const now = Date.now();
      if (now - (this.regionBoxAt || 0) >= 16) {
        this.regionBoxAt = now;
        const left = Math.max(0, Math.min(this.touch.sx, p0.x));
        const top = Math.max(0, Math.min(this.touch.sy, p0.y));
        const right = Math.min(this.cvW, Math.max(this.touch.sx, p0.x));
        const bottom = Math.min(this.cvH, Math.max(this.touch.sy, p0.y));
        const width = Math.max(0, right - left);
        const height = Math.max(0, bottom - top);
        const a1 = this.screenToAbs(left, top);
        const a2 = this.screenToAbs(right, bottom);
        this.setData({
          regionBox: {
            active: width >= 4 || height >= 4,
            left: Math.round(left * 10) / 10,
            top: Math.round(top * 10) / 10,
            width: Math.round(width * 10) / 10,
            height: Math.round(height * 10) / 10,
            sizeText: this.formatRegionSize(a1.ax, a1.ay, a2.ax, a2.ay),
          },
        });
      }
      return;
    }

    // 单指手写绘制（复用离屏版图缓存，60fps 零版图重绘）
    if (ts.length === 1 && this.touch.mode === 'draw-annot' && this.activeStroke) {
      const dx = p0.x - this.touch.lastX;
      const dy = p0.y - this.touch.lastY;
      if (dx * dx + dy * dy >= 9) {
        const abs = this.screenToAbs(p0.x, p0.y);
        this.activeStroke.pts.push(abs.ax, abs.ay);
        this.touch.lastX = p0.x;
        this.touch.lastY = p0.y;
        this.redrawAnnotationsFast();
      }
      return;
    }

    // 单指几何标注（圈选 / 框选 / 箭头实时拖拽）
    if (ts.length === 1 && this.touch.mode === 'draw-shape' && this.activeStroke) {
      const abs = this.screenToAbs(p0.x, p0.y);
      this.activeStroke.pts[2] = abs.ax;
      this.activeStroke.pts[3] = abs.ay;
      this.touch.ex = p0.x;
      this.touch.ey = p0.y;
      const now = Date.now();
      if (now - (this.shapePreviewAt || 0) >= 16) {
        this.shapePreviewAt = now;
        this.redrawAnnotationsFast();
      }
      return;
    }

    // 单指橡皮擦滑动擦除命中的手写笔画或文字标注
    if (ts.length === 1 && this.touch.mode === 'erase-annot') {
      this.eraseAt(p0.x, p0.y, this.touch);
      return;
    }

    // 单指拖拽尺子端点微调（支持实时垂直吸附，零版图重绘）
    if (ts.length === 1 && this.touch.mode === 'drag-ruler') {
      if (!this.touch.dragged) {
        if (Math.abs(p0.x - this.startX) <= 6 && Math.abs(p0.y - this.startY) <= 6) {
          return;
        }
        this.touch.dragged = true;
        this.moved = true;
      }
      if (this.touch.which === 'p2') {
        this.rulerP2 = this.snapWorldPoint(p0.x, p0.y, this.rulerP1);
      } else {
        this.rulerP1 = this.snapWorldPoint(p0.x, p0.y, this.rulerP2);
      }
      this.updateRulerOverlay(false);
      return;
    }

    if (ts.length >= 2) {
      if (this.activeStroke) {
        this.activeStroke = null;
        this.redrawAnnotationsFast();
      }
      if (this.data.regionBox && this.data.regionBox.active) {
        this.setData({ regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' } });
      }
      const p1 = this.touchPoint(ts[1]);
      const d = dist(p0, p1);
      const mx = (p0.x + p1.x) / 2;
      const my = (p0.y + p1.y) / 2;
      if (this.touch.mode !== 'zoom') {
        this.touch = { mode: 'zoom', d, mx, my };
        return;
      }
      const ratio = d / this.touch.d;
      const moved = Math.abs(mx - this.touch.mx) + Math.abs(my - this.touch.my);
      if (Math.abs(ratio - 1) > 0.0005) {
        this.zoomAt(mx, my, ratio);
      }
      if (moved > 0.5) {
        this.cx -= (mx - this.touch.mx) / this.scale;
        this.cy += (my - this.touch.my) / this.scale;
      }
      this.touch.d = d;
      this.touch.mx = mx;
      this.touch.my = my;
      this.renderPreview();
      if (this.rulerP1) this.updateRulerOverlay(false);
      this.updateAnnotOverlay(false);
      this.updateMinimapViewport(false);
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
    if (this.rulerP1) this.updateRulerOverlay(false);
    this.updateAnnotOverlay(false);
    this.updateMinimapViewport(false);
    this.scheduleQualityRender();
  },

  onTouchEnd(e) {
    const left = e && e.touches ? e.touches.length : 0;
    if (left === 0) {
      const touchState = this.touch;
      const wasBoxRegion = touchState && touchState.mode === 'box-region';
      const wasDrawAnnot = touchState && touchState.mode === 'draw-annot';
      const wasDrawShape = touchState && touchState.mode === 'draw-shape';
      const wasEraseAnnot = touchState && touchState.mode === 'erase-annot';
      const wasDragRuler = touchState && touchState.mode === 'drag-ruler';
      const wasDraggedRuler = !!(wasDragRuler && touchState.dragged);
      const quick = !this.moved && Date.now() - this.startAt < 260;
      this.touch = null;
      if (this.dirtyTimer) {
        clearTimeout(this.dirtyTimer);
        this.dirtyTimer = null;
      }
      if (wasBoxRegion) {
        const leftPx = Math.max(0, Math.min(touchState.sx, touchState.ex));
        const topPx = Math.max(0, Math.min(touchState.sy, touchState.ey));
        const rightPx = Math.min(this.cvW, Math.max(touchState.sx, touchState.ex));
        const bottomPx = Math.min(this.cvH, Math.max(touchState.sy, touchState.ey));
        const wPx = rightPx - leftPx;
        const hPx = bottomPx - topPx;
        this.setData({
          regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
        });
        if (wPx >= 16 && hPx >= 16) {
          const a1 = this.screenToAbs(leftPx, topPx);
          const a2 = this.screenToAbs(rightPx, bottomPx);
          const x0 = Math.min(a1.ax, a2.ax);
          const x1 = Math.max(a1.ax, a2.ax);
          const y0 = Math.min(a1.ay, a2.ay);
          const y1 = Math.max(a1.ay, a2.ay);
          this.lastBoxRegion = {
            x0,
            y0,
            x1,
            y1,
            sizeText: this.formatRegionSize(x0, y0, x1, y1),
            saved: false,
          };
          this.setData({ lastBoxRegion: this.lastBoxRegion });
          this.focusRegionBounds(x0, y0, x1, y1, '');
        }
        return;
      }
      if (wasDrawAnnot) {
        const stroke = this.activeStroke;
        this.activeStroke = null;
        if (stroke && stroke.pts && stroke.pts.length >= 2) {
          this.pushAnnotUndo();
          this.annots.strokes.push(stroke);
          this.saveAnnots();
          this.syncAnnotMeta();
          this.redrawAnnotationsFast();
          if (this.renderMode === 'image') this.render(false);
        }
        return;
      }
      if (wasDrawShape) {
        const stroke = this.activeStroke;
        this.activeStroke = null;
        const dragPx = Math.hypot((touchState.ex || 0) - (touchState.sx || 0), (touchState.ey || 0) - (touchState.sy || 0));
        if (stroke && stroke.pts && stroke.pts.length >= 4 && dragPx >= 8) {
          this.pushAnnotUndo();
          this.annots.strokes.push(stroke);
          this.saveAnnots();
          this.syncAnnotMeta();
          this.redrawAnnotationsFast();
          if (this.renderMode === 'image') this.render(false);
        } else {
          this.redrawAnnotationsFast();
        }
        return;
      }
      if (wasEraseAnnot) {
        if (touchState.snapshotTaken) {
          this.saveAnnots();
          this.syncAnnotMeta();
          if (this.renderMode === 'image') this.render(false);
        }
        return;
      }
      if (wasDraggedRuler) {
        this.updateRulerOverlay(true);
        return;
      }
      if (quick && this.annotMode && this.annotTool === 'text') {
        this.openTextEditorAt(this.startX, this.startY);
        return;
      }
      if (quick && this.rulerMode) {
        this.placeRulerAt(this.startX, this.startY);
        return;
      }
      if (wasDragRuler) {
        return;
      }
      // 非测距/非标注模式下双击放大
      if (quick && !this.annotMode) {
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
      if (this.rulerP1) this.updateRulerOverlay(true);
      this.updateAnnotOverlay(true);
      this.updateMinimapViewport(true);
      this.updateHud(true);
    } else if (left === 1) {
      const p = this.touchPoint(e.touches[0]);
      this.touch = { mode: 'pan', x: p.x, y: p.y };
    }
  },

  handleFit() {
    this.fitToView();
    this.activeRegionId = '';
    this.lastBoxRegion = null;
    this.setData(Object.assign({ activeRegionId: '', lastBoxRegion: null }, this.buildRegionsData()));
    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);
    this.persistViewState();
  },

  handleZoomIn() {
    this.zoomAt(this.cvW / 2, this.cvH / 2, 1.7);
    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);
  },

  handleZoomOut() {
    this.zoomAt(this.cvW / 2, this.cvH / 2, 1 / 1.7);
    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);
  },

  toggleWireframe() {
    this.wireframe = !this.wireframe;
    this.cacheView = null;
    this.setData({ wireframe: this.wireframe });
    this.render(false);
    this.persistViewState();
  },

  toggleDarkBg() {
    this.darkBg = !this.darkBg;
    try {
      if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
        wx.setStorageSync(DARK_BG_KEY, this.darkBg);
      }
    } catch (e) {}
    this.cacheView = null;
    this.setData({ darkBg: this.darkBg });
    this.render(false);
    this.rebuildMinimap();
  },

  togglePanel() {
    const open = !this.data.panelOpen;
    if (open && this.regionMode) this.regionMode = false;
    this.setData({
      panelOpen: open,
      cellPanelOpen: false,
      regionPanelOpen: false,
      drcPanelOpen: false,
      regionMode: open ? false : this.regionMode,
      panelBodyH: this.computePanelBodyH(this.scene ? this.scene.layers.length : 0),
    });
    if (!open && this.renderMode === 'canvas') {
      // 仅旧版原生 Canvas 在打开面板时卸载，收起后需重建并保持当前缩放与视野位置
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  closePanel() {
    if (!this.data.panelOpen) return;
    this.setData({ panelOpen: false });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      this.cacheCanvas = null;
      this.cacheCtx = null;
      this.cacheView = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  onLayerBarTouchStart(e) {
    const t = e && e.changedTouches && e.changedTouches[0];
    this.layerSwipeY = orientation.mapClientYToLogical(t, this.orientState);
  },

  onLayerBarTouchEnd(e) {
    if (this.layerSwipeY === null || this.layerSwipeY === undefined) return;
    const t = e && e.changedTouches && e.changedTouches[0];
    const endY = orientation.mapClientYToLogical(t, this.orientState);
    const startY = this.layerSwipeY;
    this.layerSwipeY = null;
    if (endY === null) return;
    const dy = endY - startY;
    if (!this.data.panelOpen && dy < -24) {
      this.togglePanel();
    } else if (this.data.panelOpen && dy > 24) {
      this.closePanel();
    }
  },

  toggleLayer(e) {
    if (!this.scene || !this.scene.layers) return;
    const idx = e.currentTarget.dataset.index;
    const L = this.scene.layers[idx];
    if (!L) return;
    L.visible = !L.visible;
    let anyVisible = false;
    for (let i = 0; i < this.scene.layers.length; i++) {
      if (this.scene.layers[i].visible) anyVisible = true;
    }
    if (!anyVisible) {
      L.visible = true;
      wx.showToast({ title: '至少保留一个图层', icon: 'none' });
      this.setData(this.syncLayersData());
      return;
    }
    this.preSoloMask = null;
    this.cacheView = null;
    this.setData(this.syncLayersData());
    this.render(false);
    this.rebuildMinimap();
    this.persistViewState();
  },

  soloLayer(e) {
    if (!this.scene || !this.scene.layers) return;
    const idx = Number(e.currentTarget.dataset.index);
    const list = this.scene.layers;
    if (idx < 0 || idx >= list.length) return;
    let visibleCount = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i].visible) visibleCount++;
    }
    const alreadySolo = visibleCount === 1 && list[idx].visible;
    if (alreadySolo) {
      // 退出独显：优先恢复进入「仅看」前的图层组合，保留原先隐藏的辅助/标记层
      if (this.preSoloMask && this.preSoloMask.length === list.length) {
        let restored = 0;
        for (let i = 0; i < list.length; i++) {
          list[i].visible = !!this.preSoloMask[i];
          if (list[i].visible) restored++;
        }
        if (restored === 0) {
          for (let i = 0; i < list.length; i++) list[i].visible = true;
        }
      } else {
        for (let i = 0; i < list.length; i++) list[i].visible = true;
      }
      this.preSoloMask = null;
    } else {
      // 首次进入「仅看」时记住当前可见层组合；连续独显其他层时保持原组合不被覆盖
      if (!this.preSoloMask) {
        this.preSoloMask = list.map((item) => !!item.visible);
      }
      for (let i = 0; i < list.length; i++) {
        list[i].visible = i === idx;
      }
    }
    this.cacheView = null;
    this.setData(this.syncLayersData());
    this.render(false);
    this.rebuildMinimap();
    this.persistViewState();
  },

  restorePreSolo() {
    if (!this.scene || !this.scene.layers || !this.preSoloMask) return;
    const list = this.scene.layers;
    if (this.preSoloMask.length === list.length) {
      let restored = 0;
      for (let i = 0; i < list.length; i++) {
        list[i].visible = !!this.preSoloMask[i];
        if (list[i].visible) restored++;
      }
      if (restored === 0) {
        for (let i = 0; i < list.length; i++) list[i].visible = true;
      }
    }
    this.preSoloMask = null;
    this.cacheView = null;
    this.setData(this.syncLayersData());
    this.render(false);
    this.rebuildMinimap();
    this.persistViewState();
  },

  showAllLayers() {
    if (!this.scene || !this.scene.layers) return;
    for (let i = 0; i < this.scene.layers.length; i++) {
      this.scene.layers[i].visible = true;
    }
    this.preSoloMask = null;
    this.cacheView = null;
    this.setData(this.syncLayersData());
    this.render(false);
    this.rebuildMinimap();
    this.persistViewState();
  },

  /* ---------- 全局缩略导航地图（右上角实时缩略图 + 视野框 + 点按/拖拽跳转） ---------- */

  rebuildMinimap() {
    const scene = this.scene;
    if (!scene || !scene.bbox) return;
    const b = scene.bbox;
    const bw = Math.max(b.x1 - b.x0, 1);
    const bh = Math.max(b.y1 - b.y0, 1);
    const miniScale = Math.min(MINI_W / bw, MINI_H / bh) * 0.88;
    const miniCx = (b.x0 + b.x1) * 0.5;
    const miniCy = (b.y0 + b.y1) * 0.5;
    this.minimapMeta = { scale: miniScale, cx: miniCx, cy: miniCy, w: MINI_W, h: MINI_H };

    const totalPolys = (scene.stats && scene.stats.polys) || 0;
    const view = { w: MINI_W, h: MINI_H, dpr: 1, scale: miniScale, cx: miniCx, cy: miniCy };
    const bg = this.getBgColor();
    let stride = totalPolys > 2500 ? Math.max(2, Math.ceil(totalPolys / 2200)) : 1;
    let out = null;
    try {
      out = sceneToSvg(scene, view, {
        fast: true,
        forceBox: totalPolys > 3000,
        wire: false,
        bg,
        outline: false,
        minStep: 2,
        halfPixel: false,
        stride,
        maxBytes: MINI_SVG_MAX_BYTES,
      });
      if (out.aborted || !out.svg) {
        out = sceneToSvg(scene, view, {
          fast: true,
          forceBox: true,
          wire: false,
          bg,
          outline: false,
          minStep: 3,
          halfPixel: false,
          stride: Math.max(stride * 3, Math.ceil(totalPolys / 900)),
          maxBytes: MINI_SVG_MAX_BYTES,
        });
      }
    } catch (e) {
      out = null;
    }

    const src = out && out.svg ? svgToDataUri(out.svg) : '';
    this.setData({
      'minimap.ready': true,
      'minimap.src': src,
      'minimap.w': MINI_W,
      'minimap.h': MINI_H,
    });
    this.updateMinimapViewport(true);
  },

  updateMinimapViewport(force) {
    const meta = this.minimapMeta;
    if (!meta || !this.scene || !this.cvW || !this.cvH || !this.scale) return;
    const now = Date.now();
    if (!force && now - (this.minimapAt || 0) < 24) return;
    this.minimapAt = now;

    const halfW = (this.cvW / 2) / this.scale;
    const halfH = (this.cvH / 2) / this.scale;
    const vx0 = this.cx - halfW;
    const vx1 = this.cx + halfW;
    const vy0 = this.cy - halfH;
    const vy1 = this.cy + halfH;

    const rawL = (vx0 - meta.cx) * meta.scale + meta.w / 2;
    const rawR = (vx1 - meta.cx) * meta.scale + meta.w / 2;
    const rawT = -(vy1 - meta.cy) * meta.scale + meta.h / 2;
    const rawB = -(vy0 - meta.cy) * meta.scale + meta.h / 2;

    const rawW = rawR - rawL;
    const rawH = rawB - rawT;
    const isPoint = rawW < 10 || rawH < 10;

    let vpLeft;
    let vpTop;
    let vpW;
    let vpH;
    if (isPoint) {
      // 深度放大时缩成 10x10 px 红色定位靶框，绝不消失
      const cxPx = Math.max(5, Math.min(meta.w - 5, (rawL + rawR) * 0.5));
      const cyPx = Math.max(5, Math.min(meta.h - 5, (rawT + rawB) * 0.5));
      vpW = 10;
      vpH = 10;
      vpLeft = cxPx - 5;
      vpTop = cyPx - 5;
    } else {
      const clL = Math.max(0, Math.min(meta.w, rawL));
      const clR = Math.max(0, Math.min(meta.w, rawR));
      const clT = Math.max(0, Math.min(meta.h, rawT));
      const clB = Math.max(0, Math.min(meta.h, rawB));
      vpW = Math.max(10, clR - clL);
      vpH = Math.max(10, clB - clT);
      vpLeft = Math.max(0, Math.min(meta.w - vpW, clL));
      vpTop = Math.max(0, Math.min(meta.h - vpH, clT));
    }

    const ratio = this.fitScale ? this.scale / this.fitScale : 1;
    let zoomText;
    if (ratio >= 100) zoomText = Math.round(ratio) + '×';
    else if (ratio >= 10) zoomText = ratio.toFixed(1).replace(/\.0$/, '') + '×';
    else zoomText = ratio.toFixed(1).replace(/\.0$/, '') + '×';

    this.setData({
      'minimap.vpLeft': Math.round(vpLeft * 10) / 10,
      'minimap.vpTop': Math.round(vpTop * 10) / 10,
      'minimap.vpW': Math.round(vpW * 10) / 10,
      'minimap.vpH': Math.round(vpH * 10) / 10,
      'minimap.isPoint': isPoint,
      'minimap.zoomText': zoomText,
    });
  },

  toggleMinimap() {
    const open = !this.data.minimapOpen;
    this.minimapRect = null;
    this.setData({ minimapOpen: open });
    if (open) {
      if (!this.data.minimap.src) this.rebuildMinimap();
      else this.updateMinimapViewport(true);
    }
  },

  jumpFromMinimapLocal(mx, my) {
    const meta = this.minimapMeta;
    if (!meta || !this.scene || !this.scale) return;
    const x = Math.max(0, Math.min(meta.w, mx));
    const y = Math.max(0, Math.min(meta.h, my));
    this.cx = (x - meta.w / 2) / meta.scale + meta.cx;
    this.cy = -(y - meta.h / 2) / meta.scale + meta.cy;
    this.renderPreview();
    if (this.rulerP1) this.updateRulerOverlay(false);
    this.updateAnnotOverlay(false);
    this.updateMinimapViewport(false);
  },

  resolveMinimapPoint(touch, cb) {
    if (!touch) return;
    const isRot = !!(this.orientState && this.orientState.manualRotated);
    if (!isRot && typeof touch.x === 'number' && typeof touch.y === 'number') {
      cb(touch.x, touch.y);
      return;
    }
    if (this.minimapRect) {
      const pt = orientation.mapTouchToLocal(touch, this.minimapRect.left, this.minimapRect.top, this.orientState);
      cb(pt.x, pt.y);
      return;
    }
    if (typeof wx !== 'undefined' && typeof wx.createSelectorQuery === 'function') {
      wx.createSelectorQuery()
        .in(this)
        .select('#minimapBox')
        .boundingClientRect((rect) => {
          const mapped = orientation.mapRectFromPhysical(rect, this.orientState);
          if (mapped && mapped.width) {
            this.minimapRect = mapped;
            const pt = orientation.mapTouchToLocal(touch, mapped.left, mapped.top, this.orientState);
            cb(pt.x, pt.y);
          }
        })
        .exec();
    }
  },

  onMinimapTouchStart(e) {
    const t = e && e.touches && e.touches[0];
    if (!t) return;
    // 每次按下刷新一次定位框，避免顶部栏显隐切换后缓存坐标偏移
    this.minimapRect = null;
    this.resolveMinimapPoint(t, (mx, my) => this.jumpFromMinimapLocal(mx, my));
  },

  onMinimapTouchMove(e) {
    const t = e && e.touches && e.touches[0];
    if (!t) return;
    this.resolveMinimapPoint(t, (mx, my) => this.jumpFromMinimapLocal(mx, my));
  },

  onMinimapTouchEnd() {
    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);
    this.persistViewState();
  },

  // ---------- 轻量化异步 DRC 检查与错误定位 ----------

  computeDrcHeights() {
    const h = this.cvH || 500;
    if (this.orientState && this.orientState.isLandscape) {
      const bodyH = Math.max(120, Math.round(h - 118));
      const listH = Math.max(100, Math.round(h - 172));
      return { drcBodyH: bodyH, drcListH: listH };
    }
    const bodyH = Math.max(210, Math.min(340, Math.round(h * 0.52)));
    const listH = Math.max(150, Math.min(260, Math.round(h * 0.36)));
    return { drcBodyH: bodyH, drcListH: listH };
  },

  openDrcPanel() {
    if (!this.scene) return;
    if (this.data.panelOpen) this.closePanel();
    if (this.data.cellPanelOpen) this.closeCellPanel();
    if (this.data.regionPanelOpen) this.closeRegionPanel();
    if (this.regionMode) {
      this.regionMode = false;
      this.setData({
        regionMode: false,
        regionBox: { active: false, left: 0, top: 0, width: 0, height: 0, sizeText: '' },
      });
    }
    if (this.annotMode) {
      this.annotMode = false;
      this.activeStroke = null;
      this.setData({ annotMode: false });
    }
    if (this.rulerMode) {
      this.rulerMode = false;
      this.setData({ rulerMode: false });
    }
    const open = !this.data.drcPanelOpen;
    const heights = this.computeDrcHeights();
    const nextTab = this.data.drcRunning
      ? 'config'
      : this.drcErrors.length > 0 && this.data.drcSummary
        ? 'results'
        : this.data.drcTab || 'config';
    this.setData(
      Object.assign(
        {
          drcPanelOpen: open,
          drcTab: nextTab,
        },
        heights
      )
    );
    if (!open && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  closeDrcPanel() {
    if (!this.data.drcPanelOpen) return;
    this.setData({ drcPanelOpen: false });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  switchDrcTab(e) {
    const tab = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tab;
    if (!tab || this.data.drcRunning) return;
    this.setData({ drcTab: tab });
  },

  persistDrcConfig(cfg) {
    const c = cfg || this.data.drcConfig;
    if (!c) return;
    store.saveDrcConfig({
      scope: c.scope,
      enableWidth: !!c.enableWidth,
      minWidthUm: Number(c.minWidthUm) || 0.2,
      enableSpace: !!c.enableSpace,
      minSpaceUm: Number(c.minSpaceUm) || 0.2,
      enableAngle: !!c.enableAngle,
      minAngleDeg: Number(c.minAngleDeg) || 45,
      enableOverlap: !!c.enableOverlap,
      enableBreak: !!c.enableBreak,
      breakMaxGapUm: Number(c.breakMaxGapUm) || 1.0,
    });
  },

  setDrcScope(e) {
    const scope = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.scope;
    if (!scope) return;
    const next = Object.assign({}, this.data.drcConfig, { scope });
    this.setData({ drcConfig: next });
    this.persistDrcConfig(next);
  },

  applyDrcPreset(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const preset = drc.PRESETS.find((p) => p.id === id);
    if (!preset) return;
    const next = Object.assign({}, this.data.drcConfig, {
      minWidthUm: preset.minWidthUm,
      minSpaceUm: preset.minSpaceUm,
      minAngleDeg: preset.minAngleDeg,
      breakMaxGapUm: preset.breakMaxGapUm || 1,
      minWidthStr: String(preset.minWidthUm),
      minSpaceStr: String(preset.minSpaceUm),
      minAngleStr: String(preset.minAngleDeg),
      breakMaxGapStr: String(preset.breakMaxGapUm || 1),
    });
    this.setData({ drcConfig: next });
    this.persistDrcConfig(next);
  },

  selectDrcTargetLayer(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index);
    if (isNaN(idx)) return;
    const next = Object.assign({}, this.data.drcConfig, { targetLayerIndex: idx });
    this.setData({ drcConfig: next });
  },

  toggleDrcRule(e) {
    const key = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key;
    if (!key) return;
    const cur = this.data.drcConfig || drc.DEFAULT_CONFIG;
    if (key === 'enableOverlap' && (!this.scene || !this.scene.layers || this.scene.layers.length < 2)) {
      wx.showToast({ title: '至少需要 2 个图层', icon: 'none' });
      return;
    }
    const next = Object.assign({}, cur, { [key]: !cur[key] });
    this.setData({ drcConfig: next });
    this.persistDrcConfig(next);
  },

  onDrcInput(e) {
    const field = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.field;
    const raw = (e && e.detail && e.detail.value) || '';
    if (!field) return;
    const strField =
      field === 'minWidthUm'
        ? 'minWidthStr'
        : field === 'minSpaceUm'
          ? 'minSpaceStr'
          : field === 'breakMaxGapUm'
            ? 'breakMaxGapStr'
            : 'minAngleStr';
    const num = parseFloat(raw);
    const next = Object.assign({}, this.data.drcConfig, { [strField]: raw });
    const errs = Object.assign({}, this.data.drcInputErrors || {});
    delete errs[field];
    if (isFinite(num) && num > 0 && (field !== 'minAngleDeg' || num < 180)) {
      next[field] = num;
      this.persistDrcConfig(next);
    }
    this.setData({ drcConfig: next, drcInputErrors: errs });
  },

  onDrcOverlapLayerA(e) {
    const val = Number(e && e.detail && e.detail.value);
    if (isNaN(val)) return;
    const cur = this.data.drcConfig;
    const next = Object.assign({}, cur, { overlapLayerA: val });
    if (next.overlapLayerB === val && this.scene && this.scene.layers && this.scene.layers.length > 1) {
      next.overlapLayerB = val === 0 ? 1 : 0;
    }
    this.setData({ drcConfig: next });
  },

  onDrcOverlapLayerB(e) {
    const val = Number(e && e.detail && e.detail.value);
    if (isNaN(val)) return;
    const cur = this.data.drcConfig;
    const next = Object.assign({}, cur, { overlapLayerB: val });
    if (next.overlapLayerA === val && this.scene && this.scene.layers && this.scene.layers.length > 1) {
      next.overlapLayerA = val === 0 ? 1 : 0;
    }
    this.setData({ drcConfig: next });
  },

  stopDrcRunner(silent) {
    const runner = this.drcRunner;
    this.drcRunner = null;
    if (runner) {
      if (silent) {
        // 静默销毁时不触发旧回调覆盖新页面状态
        this.drcSilentCancel = true;
      }
      runner.cancel();
      this.drcSilentCancel = false;
    }
  },

  formatCount(n) {
    const v = Math.max(0, Math.floor(n || 0));
    if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    return String(v);
  },

  startDrcCheck() {
    if (!this.scene || !this.scene.layers || !this.scene.layers.length) return;
    const cfg = Object.assign({}, this.data.drcConfig);
    const inputErrors = {};

    const parseStrictPositive = (raw) => {
      const s = String(raw === undefined || raw === null ? '' : raw).trim();
      if (!s || !/^\d+(\.\d+)?$/.test(s)) return NaN;
      const v = Number(s);
      return isFinite(v) && v > 0 ? v : NaN;
    };

    if (cfg.enableWidth) {
      const minW = parseStrictPositive(cfg.minWidthStr);
      if (!isFinite(minW)) inputErrors.minWidthUm = '请输入大于 0 的线宽';
      else cfg.minWidthUm = minW;
    }
    if (cfg.enableSpace) {
      const minS = parseStrictPositive(cfg.minSpaceStr);
      if (!isFinite(minS)) inputErrors.minSpaceUm = '请输入大于 0 的间距';
      else cfg.minSpaceUm = minS;
    }
    if (cfg.enableAngle) {
      const minA = parseStrictPositive(cfg.minAngleStr);
      if (!isFinite(minA) || minA < 1 || minA >= 180) inputErrors.minAngleDeg = '请输入 1~179 之间的角度';
      else cfg.minAngleDeg = minA;
    }
    if (cfg.enableBreak) {
      const maxGap = parseStrictPositive(cfg.breakMaxGapStr);
      if (!isFinite(maxGap)) inputErrors.breakMaxGapUm = '请输入大于 0 的最大断口';
      else cfg.breakMaxGapUm = maxGap;
    }

    if (Object.keys(inputErrors).length > 0) {
      this.setData({ drcInputErrors: inputErrors });
      wx.showToast({ title: '请修正标红的规则门限', icon: 'none' });
      return;
    }

    const hasAnyRule =
      cfg.enableWidth ||
      cfg.enableSpace ||
      cfg.enableAngle ||
      cfg.enableBreak ||
      (cfg.enableOverlap && this.scene.layers.length >= 2 && cfg.overlapLayerA !== cfg.overlapLayerB);

    if (!hasAnyRule) {
      wx.showToast({ title: '请至少开启一项有效规则', icon: 'none' });
      return;
    }

    this.setData({ drcConfig: cfg, drcInputErrors: {} });
    this.persistDrcConfig(cfg);
    this.stopDrcRunner(true);

    // 若为当前视野模式，传入当前实际可见画布区域（扣减底部图层快捷条遮挡高度）对应的世界坐标范围
    if (cfg.scope === 'viewport' && this.cvW && this.cvH && this.scale) {
      const isLand = !!(this.orientState && this.orientState.isLandscape);
      let landDockPx = 38;
      if (isLand && !this.manualRotated) {
        try {
          const wi =
            typeof wx !== 'undefined' && typeof wx.getWindowInfo === 'function'
              ? wx.getWindowInfo()
              : typeof wx !== 'undefined' && typeof wx.getSystemInfoSync === 'function'
                ? wx.getSystemInfoSync()
                : null;
          if (wi && wi.safeArea && typeof wi.safeArea.bottom === 'number' && wi.windowHeight > wi.safeArea.bottom) {
            landDockPx = 36 + Math.min(40, Math.max(0, Math.round(wi.windowHeight - wi.safeArea.bottom)));
          }
        } catch (e) {}
      }
      const dockPx =
        this.scene.layers.length > 0 && this.renderMode !== 'canvas'
          ? Math.min(Math.round(this.cvH * 0.25), isLand ? landDockPx : Math.round((this.cvW / 750) * 78))
          : 0;
      const halfW = (this.cvW / 2) / this.scale;
      const halfH = (this.cvH / 2) / this.scale;
      cfg.viewBox = {
        x0: this.cx - halfW,
        y0: this.cy - (this.cvH / 2 - dockPx) / this.scale,
        x1: this.cx + halfW,
        y1: this.cy + halfH,
      };
    } else {
      cfg.viewBox = null;
    }

    this.drcErrors = [];
    this.drcActiveIdx = -1;
    this.drcVisible = true;
    this.setData({
      drcRunning: true,
      drcVisible: true,
      drcFilter: 'all',
      drcErrorsCount: 0,
      drcFilteredErrors: [],
      drcActiveIdx: -1,
      drcActiveError: null,
      drcMarkersView: [],
      drcFocusView: null,
      drcSummary: null,
      drcProgress: {
        percent: 0,
        stageText: '准备检查任务…',
        processedText: '0',
        totalText: '0',
        errorCount: 0,
        elapsedText: '0.0s',
      },
    });

    const runner = drc.createDrcRunner(this.scene, cfg, {
      sliceMs: 14,
      onProgress: (info) => {
        if (this.drcSilentCancel || this.drcRunner !== runner) return;
        this.setData({
          drcProgress: {
            percent: info.percent,
            stageText: info.stageText,
            processedText: this.formatCount(info.processed),
            totalText: this.formatCount(info.total),
            errorCount: info.errorCount,
            elapsedText: (info.elapsedMs / 1000).toFixed(1) + 's',
          },
        });
      },
      onDone: (res) => {
        if (this.drcSilentCancel) return;
        if (this.drcRunner === runner) this.drcRunner = null;
        this.drcErrors = res.errors || [];
        this.drcActiveIdx = -1;
        const status = res.status || (res.cancelled ? 'cancelled' : this.drcErrors.length > 0 ? 'fail' : 'empty');
        let statusTitle = '完整检查完成（0 违规）';
        if (status === 'fail') statusTitle = '发现 ' + this.drcErrors.length + ' 处问题';
        else if (status === 'cancelled') statusTitle = '检查已停止（未完成全部检查）';
        else if (status === 'empty') statusTitle = res.emptyReason || '未检查到可分析图元（覆盖 0 项）';
        else if (status === 'partial') statusTitle = '仅检查已保留图形（0 违规，非完整通过）';

        let scopeLabel = '全版图';
        if (res.scope === 'viewport') {
          if (res.viewBox && this.scene && this.scene.dbUnitUm) {
            const vw = Math.max(0, res.viewBox.x1 - res.viewBox.x0) * this.scene.dbUnitUm;
            const vh = Math.max(0, res.viewBox.y1 - res.viewBox.y0) * this.scene.dbUnitUm;
            scopeLabel = '当前视野 ' + drc.formatUm(vw) + '×' + drc.formatUm(vh);
          } else {
            scopeLabel = '当前视野';
          }
        }
        const layersText = (res.checkedLayers || []).slice(0, 4).join('、') + ((res.checkedLayers || []).length > 4 ? ' 等' : '');
        const rulesText = (res.appliedRules || []).join(' · ');
        const coverageText =
          res.totalSourcePolys > res.retainedPolys
            ? '保留 ' + this.formatCount(res.retainedPolys) + '/' + this.formatCount(res.totalSourcePolys) + ' 图形，执行 ' + this.formatCount(res.processed) + '/' + this.formatCount(res.total) + ' 项'
            : '执行 ' + this.formatCount(res.processed) + '/' + this.formatCount(res.total) + ' 项';

        const summary = {
          status,
          statusTitle,
          isPass: status === 'pass',
          partial: !!res.partial,
          partialReasons: res.partialReasons || [],
          partialText: (res.partialReasons || []).join('；'),
          total: this.drcErrors.length,
          processedText: this.formatCount(res.processed),
          totalWorkText: this.formatCount(res.total),
          coverageText,
          cellLabel: res.activeCell || this.data.activeCellLabel || '',
          layersText,
          rulesText,
          elapsedText: (res.elapsedMs / 1000).toFixed(2) + 's',
          hitCap: !!res.hitCap,
          maxErrors: res.maxErrors,
          cancelled: !!res.cancelled,
          sampled: !!res.sampled,
          scopeLabel,
        };
        const filtered = this.buildDrcFilteredErrors('all');
        const heights = this.computeDrcHeights();
        this.setData(
          Object.assign(
            {
              drcRunning: false,
              drcTab: 'results',
              drcFilter: 'all',
              drcErrorsCount: this.drcErrors.length,
              drcCounts: res.counts || { all: 0, width: 0, space: 0, angle: 0, overlap: 0, break: 0 },
              drcFilteredErrors: filtered,
              drcSummary: summary,
              drcActiveIdx: -1,
              drcActiveError: null,
            },
            heights
          )
        );
        this.updateDrcOverlay(true);
        if (!this.data.drcPanelOpen) {
          wx.showToast({
            title: 'DRC：' + statusTitle,
            icon: 'none',
          });
        }
      },
    });
    this.drcRunner = runner;
    runner.start();
  },

  cancelDrcCheck() {
    if (!this.drcRunner) return;
    this.drcRunner.cancel();
  },

  backgroundDrcCheck() {
    this.closeDrcPanel();
  },

  buildDrcFilteredErrors(filter) {
    const f = filter || this.data.drcFilter || 'all';
    const out = [];
    for (let i = 0; i < this.drcErrors.length; i++) {
      const e = this.drcErrors[i];
      if (f !== 'all' && e.type !== f) continue;
      out.push({
        idx: i,
        id: e.id,
        type: e.type,
        typeLabel: e.typeLabel,
        layer: e.layer,
        layerColor: e.layerColor,
        summary: e.summary,
        active: i === this.drcActiveIdx,
      });
    }
    return out;
  },

  setDrcFilter(e) {
    const filter = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.filter;
    if (!filter) return;
    this.setData({
      drcFilter: filter,
      drcFilteredErrors: this.buildDrcFilteredErrors(filter),
    });
  },

  focusDrcErrorByIndex(idx, keepPanel) {
    if (!this.scene || !this.cvW || !this.cvH) return;
    if (idx < 0 || idx >= this.drcErrors.length) return;
    const err = this.drcErrors[idx];
    this.drcActiveIdx = idx;
    this.drcVisible = true;

    // 计算舒适的聚焦包围盒（保证细节清晰又保留周边上下文）
    const w = Math.max((err.x1 || err.cx) - (err.x0 || err.cx), (this.scene.dbUnitUm ? 0.5 / this.scene.dbUnitUm : 500));
    const h = Math.max((err.y1 || err.cy) - (err.y0 || err.cy), (this.scene.dbUnitUm ? 0.5 / this.scene.dbUnitUm : 500));
    const padW = w * 2.2;
    const padH = h * 2.2;
    const boxW = w + padW * 2;
    const boxH = h + padH * 2;

    let s = Math.min(this.cvW / boxW, this.cvH / boxH) * 0.85;
    const lo = this.minScale();
    const hi = this.maxScale();
    if (s < lo) s = lo;
    if (s > hi) s = hi;
    this.scale = s;
    this.cx = err.cx;
    this.cy = err.cy;
    this.hasView = true;

    const wasPanelOpen = this.data.drcPanelOpen;
    this.setData({
      drcPanelOpen: keepPanel ? wasPanelOpen : false,
      drcVisible: true,
      drcActiveIdx: idx,
      drcActiveError: {
        idx,
        orderText: idx + 1 + '/' + this.drcErrors.length,
        type: err.type,
        typeLabel: err.typeLabel,
        layer: err.layer,
        summary: err.summary,
      },
      drcFilteredErrors: this.buildDrcFilteredErrors(this.data.drcFilter),
    });

    this.render(false);
    if (this.rulerP1) this.updateRulerOverlay(true);
    this.updateAnnotOverlay(true);
    this.updateMinimapViewport(true);
    this.updateHud(true);

    if (!keepPanel && wasPanelOpen && this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  onTapDrcErrorItem(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (isNaN(idx)) return;
    this.focusDrcErrorByIndex(idx, false);
  },

  onTapDrcCanvasMarker(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (isNaN(idx)) return;
    this.focusDrcErrorByIndex(idx, false);
  },

  prevDrcError() {
    if (!this.drcErrors.length) return;
    const next = this.drcActiveIdx <= 0 ? this.drcErrors.length - 1 : this.drcActiveIdx - 1;
    this.focusDrcErrorByIndex(next, false);
  },

  nextDrcError() {
    if (!this.drcErrors.length) return;
    const next = (this.drcActiveIdx + 1) % this.drcErrors.length;
    this.focusDrcErrorByIndex(next, false);
  },

  openDrcListFromBar() {
    const heights = this.computeDrcHeights();
    this.setData(Object.assign({ drcPanelOpen: true, drcTab: 'results' }, heights));
  },

  toggleDrcVisible() {
    this.drcVisible = !this.drcVisible;
    this.setData({ drcVisible: this.drcVisible });
    this.updateDrcOverlay(true);
  },

  clearDrcResults() {
    this.stopDrcRunner(true);
    this.drcErrors = [];
    this.drcActiveIdx = -1;
    this.setData({
      drcRunning: false,
      drcErrorsCount: 0,
      drcFilteredErrors: [],
      drcCounts: { all: 0, width: 0, space: 0, angle: 0, overlap: 0, break: 0 },
      drcSummary: null,
      drcActiveIdx: -1,
      drcActiveError: null,
      drcMarkersView: [],
      drcFocusView: null,
      drcTab: 'config',
    });
  },

  updateDrcOverlay(force) {
    if (!this.drcVisible || !this.drcErrors || !this.drcErrors.length || !this.scene || !this.cvW) {
      if ((this.data.drcMarkersView && this.data.drcMarkersView.length) || this.data.drcFocusView) {
        this.setData({ drcMarkersView: [], drcFocusView: null });
      }
      return;
    }
    const now = Date.now();
    if (!force && now - (this.drcAt || 0) < 24) return;
    this.drcAt = now;

    const markers = [];
    const maxPins = 60;
    for (let i = 0; i < this.drcErrors.length; i++) {
      const e = this.drcErrors[i];
      const sp = this.worldToScreen(e.cx, e.cy);
      if (sp.x < -30 || sp.x > this.cvW + 30 || sp.y < -30 || sp.y > this.cvH + 30) continue;
      markers.push({
        idx: i,
        id: e.id,
        type: e.type,
        num: i + 1,
        x: Math.round(sp.x * 10) / 10,
        y: Math.round(sp.y * 10) / 10,
        active: i === this.drcActiveIdx,
      });
      if (markers.length >= maxPins) break;
    }

    let focusView = null;
    if (this.drcActiveIdx >= 0 && this.drcActiveIdx < this.drcErrors.length) {
      const err = this.drcErrors[this.drcActiveIdx];
      const pTL = this.worldToScreen(err.x0, err.y1);
      const pBR = this.worldToScreen(err.x1, err.y0);
      const cPt = this.worldToScreen(err.cx, err.cy);
      const rawW = Math.abs(pBR.x - pTL.x);
      const rawH = Math.abs(pBR.y - pTL.y);
      const boxW = Math.max(28, Math.min(this.cvW * 0.9, rawW));
      const boxH = Math.max(28, Math.min(this.cvH * 0.9, rawH));
      const boxL = cPt.x - boxW * 0.5;
      const boxT = cPt.y - boxH * 0.5;

      let hasLine = false;
      let lx = 0;
      let ly = 0;
      let lLen = 0;
      let lDeg = 0;
      if (typeof err.p1x === 'number' && typeof err.p2x === 'number') {
        const s1 = this.worldToScreen(err.p1x, err.p1y);
        const s2 = this.worldToScreen(err.p2x, err.p2y);
        const dx = s2.x - s1.x;
        const dy = s2.y - s1.y;
        const distPx = Math.hypot(dx, dy);
        if (distPx >= 2 && distPx <= Math.max(this.cvW, this.cvH) * 2) {
          hasLine = true;
          lx = Math.round(s1.x * 10) / 10;
          ly = Math.round(s1.y * 10) / 10;
          lLen = Math.round(distPx * 10) / 10;
          lDeg = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI) * 10) / 10;
        }
      }

      const tagX = Math.max(90, Math.min(this.cvW - 90, cPt.x));
      const tagY = boxT > 52 ? boxT - 12 : Math.min(this.cvH - 90, boxT + boxH + 14);
      focusView = {
        type: err.type,
        left: Math.round(boxL * 10) / 10,
        top: Math.round(boxT * 10) / 10,
        width: Math.round(boxW * 10) / 10,
        height: Math.round(boxH * 10) / 10,
        hasLine,
        lx,
        ly,
        lLen,
        lDeg,
        tagX: Math.round(tagX * 10) / 10,
        tagY: Math.round(tagY * 10) / 10,
        label: '#' + (this.drcActiveIdx + 1) + ' ' + err.summary,
      };
    }

    this.setData({ drcMarkersView: markers, drcFocusView: focusView });
  },

  // ---------- 截图标注合成与一键转发 ----------

  formatCoordUm(um) {
    if (!isFinite(um)) return '0';
    const abs = Math.abs(um);
    const dec = abs >= 1000 ? 2 : abs >= 10 ? 2 : 3;
    const s = um.toFixed(dec).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
  },

  buildWatermarkInfo() {
    if (!this.scene || !this.scale) return null;
    const ox = (this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene.origin && this.scene.origin.y) || 0;
    const dbUm = this.scene.dbUnitUm || 0.001;
    const cxUm = (ox + this.cx) * dbUm;
    const cyUm = (oy + this.cy) * dbUm;
    const bar = computeNiceScaleBar(dbUm, this.scale);
    const coordTag = this.data.isViewingSubCell ? '单元局部中心' : '中心';
    const warnFlags = [];
    if (this.data.incomplete) warnFlags.push('不完整');
    if (this.data.truncated) warnFlags.push('已采样');
    if (this.data.depthExceeded) warnFlags.push('深度超限');
    if (this.data.refIncomplete) warnFlags.push('引用缺失');
    const warnSuffix = warnFlags.length ? ' · ' + warnFlags.join('/') : '';
    return {
      scaleWidthPx: bar.width || 0,
      scaleLabel: bar.label || '',
      fileName: this.data.name || 'layout.gds',
      cellLabel: (this.data.activeCellLabel || '') + warnSuffix,
      centerText: coordTag + ' (' + this.formatCoordUm(cxUm) + ', ' + this.formatCoordUm(cyUm) + ') μm',
    };
  },

  paintSnapshotComposite(ctx, expDpr, opts) {
    const w = this.cvW;
    const h = this.cvH;
    const bg = this.getBgColor();
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(expDpr, 0, 0, expDpr, 0, 0);
    }
    if (typeof ctx.setFillStyle === 'function') {
      ctx.setFillStyle(bg);
    } else {
      ctx.fillStyle = bg;
    }
    ctx.fillRect(0, 0, w, h);

    // 1) 版图画面（优先复用高质量离屏纯版图缓存，异常或不匹配时直接重绘）
    let copied = false;
    const canReuseCache =
      this.renderMode === 'canvas2d' &&
      this.cacheCanvas &&
      this.cacheView &&
      typeof ctx.drawImage === 'function' &&
      Math.abs(this.cacheView.scale - this.scale) <= 1e-9 * Math.max(1, this.scale) &&
      Math.abs(this.cacheView.cx - this.cx) <= 1e-6 &&
      Math.abs(this.cacheView.cy - this.cy) <= 1e-6 &&
      this.cacheView.w === w &&
      this.cacheView.h === h;
    if (canReuseCache) {
      try {
        ctx.drawImage(this.cacheCanvas, 0, 0, w, h);
        copied = true;
      } catch (e) {
        copied = false;
      }
    }
    if (!copied) {
      drawScene(
        ctx,
        this.scene,
        { w, h, dpr: expDpr, scale: this.scale, cx: this.cx, cy: this.cy },
        {
          fast: false,
          wire: !!this.wireframe,
          bg,
          outline: true,
          outlineWidth: 0.5,
          maxOutlinePolys: 4000,
        }
      );
      if (typeof ctx.setTransform === 'function') {
        ctx.setTransform(expDpr, 0, 0, expDpr, 0, 0);
      }
    }

    const ox = (this.scene.origin && this.scene.origin.x) || 0;
    const oy = (this.scene.origin && this.scene.origin.y) || 0;
    const halfW = w / 2;
    const halfH = h / 2;
    const s = this.scale;
    const cx = this.cx;
    const cy = this.cy;
    const toScreen = (ax, ay) => ({
      x: (ax - ox - cx) * s + halfW,
      y: -(ay - oy - cy) * s + halfH,
    });

    // 2) 全部可见标注（圈选 / 框选 / 箭头 / 手写 / 文字批注气泡）
    if (this.annotVisible && this.annots) {
      if (typeof ctx.save === 'function') ctx.save();
      if (typeof ctx.setLineCap === 'function') {
        ctx.setLineCap('round');
        ctx.setLineJoin('round');
      } else {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
      }
      const strokes = this.annots.strokes || [];
      for (let i = 0; i < strokes.length; i++) {
        annotDraw.drawAnnotStroke(ctx, strokes[i], toScreen);
      }
      const notes = this.annots.notes || [];
      for (let i = 0; i < notes.length; i++) {
        const sp = toScreen(notes[i].x, notes[i].y);
        annotDraw.drawNoteBubble(ctx, notes[i], sp, this.darkBg, w, h);
      }
      if (typeof ctx.restore === 'function') ctx.restore();
    }

    // 3) 可选叠加测距标尺与 DRC 高亮
    if (opts.includeOverlay) {
      if (this.data.ruler && this.data.ruler.hasP1) {
        if (typeof ctx.save === 'function') ctx.save();
        annotDraw.drawRulerOnCanvas(ctx, this.data.ruler, this.darkBg);
        if (typeof ctx.restore === 'function') ctx.restore();
      }
      if (
        this.drcVisible &&
        ((this.data.drcMarkersView && this.data.drcMarkersView.length) || this.data.drcFocusView)
      ) {
        if (typeof ctx.save === 'function') ctx.save();
        annotDraw.drawDrcOnCanvas(ctx, this.data.drcMarkersView, this.data.drcFocusView);
        if (typeof ctx.restore === 'function') ctx.restore();
      }
    }

    // 4) 可选工程水印（左下比例尺 + 右下文件/单元/当前中心坐标）
    if (opts.watermark) {
      const wm = this.buildWatermarkInfo();
      if (wm) {
        if (typeof ctx.save === 'function') ctx.save();
        annotDraw.drawEngineeringWatermark(ctx, w, h, wm, this.darkBg);
        if (typeof ctx.restore === 'function') ctx.restore();
      }
    }
  },

  openShareSheet() {
    if (!this.scene || !this.cvW || !this.cvH) return;
    if (this.data.panelOpen) this.closePanel();
    if (this.data.cellPanelOpen) this.closeCellPanel();
    if (this.data.regionPanelOpen) this.closeRegionPanel();
    if (this.data.drcPanelOpen) this.closeDrcPanel();
    if (this.data.textEditor && this.data.textEditor.open) this.closeTextEditor();

    const hasExtraOverlay = !!(
      (this.data.ruler && this.data.ruler.hasP1) ||
      (this.drcVisible && this.drcErrors && this.drcErrors.length > 0)
    );
    const prev = this.data.shareSheet || {};
    const watermark = prev.watermark !== false;
    const includeOverlay = hasExtraOverlay ? prev.includeOverlay !== false : false;
    const covParts = [];
    if (this.data.incomplete) covParts.push('原始文件不完整');
    if (this.data.truncated) covParts.push('当前视图已采样');
    if (this.data.depthExceeded) covParts.push('存在超深层引用未展开');
    if (this.data.refIncomplete) covParts.push('存在缺失或循环单元引用已跳过');
    const coverageWarn = covParts.length ? '提示：' + covParts.join('、') : '';

    this.exportSeq = (this.exportSeq || 0) + 1;
    this.setData(
      {
        shareSheet: {
          open: true,
          rendering: true,
          imagePath: '',
          readySeq: 0,
          watermark,
          includeOverlay,
          hasExtraOverlay,
          coverageWarn,
          errorText: '',
        },
      },
      () => {
        setTimeout(() => this.generateShareSnapshot(), 50);
      }
    );
  },

  closeShareSheet() {
    if (!this.data.shareSheet || !this.data.shareSheet.open) return;
    this.exportSeq = (this.exportSeq || 0) + 1;
    this.setData({
      'shareSheet.open': false,
      'shareSheet.rendering': false,
      'shareSheet.imagePath': '',
      'shareSheet.readySeq': 0,
    });
    if (this.renderMode === 'canvas') {
      this.ctx = null;
      this.canvasNode = null;
      setTimeout(() => this.initCanvas(true), 80);
    }
  },

  toggleShareWatermark() {
    if (!this.data.shareSheet || !this.data.shareSheet.open) return;
    const next = !this.data.shareSheet.watermark;
    // 切换任一选项立即作废旧图路径与批次号，杜绝在生成中或失败时误发上一张带水印/旧选项图片
    this.exportSeq = (this.exportSeq || 0) + 1;
    this.setData(
      {
        'shareSheet.watermark': next,
        'shareSheet.rendering': true,
        'shareSheet.imagePath': '',
        'shareSheet.readySeq': 0,
        'shareSheet.errorText': '',
      },
      () => this.generateShareSnapshot()
    );
  },

  toggleShareOverlay() {
    if (!this.data.shareSheet || !this.data.shareSheet.open) return;
    const next = !this.data.shareSheet.includeOverlay;
    this.exportSeq = (this.exportSeq || 0) + 1;
    this.setData(
      {
        'shareSheet.includeOverlay': next,
        'shareSheet.rendering': true,
        'shareSheet.imagePath': '',
        'shareSheet.readySeq': 0,
        'shareSheet.errorText': '',
      },
      () => this.generateShareSnapshot()
    );
  },

  generateShareSnapshot() {
    if (!this.scene || !this.cvW || !this.cvH) return;
    const seq = (this.exportSeq || 0) + 1;
    this.exportSeq = seq;
    this.setData({
      'shareSheet.rendering': true,
      'shareSheet.imagePath': '',
      'shareSheet.readySeq': 0,
      'shareSheet.errorText': '',
    });
    const sheet = this.data.shareSheet || {};
    const opts = {
      watermark: !!sheet.watermark,
      includeOverlay: !!sheet.includeOverlay,
    };

    const finishOk = (path) => {
      if (seq !== this.exportSeq) return;
      this.setData({
        'shareSheet.rendering': false,
        'shareSheet.imagePath': path,
        'shareSheet.readySeq': seq,
        'shareSheet.errorText': '',
      });
    };
    const finishErr = (msg) => {
      if (seq !== this.exportSeq) return;
      this.setData({
        'shareSheet.rendering': false,
        'shareSheet.imagePath': '',
        'shareSheet.readySeq': 0,
        'shareSheet.errorText': msg || '截图生成失败，请重试',
      });
    };

    if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') {
      finishErr('当前环境不支持导出图片');
      return;
    }

    wx.createSelectorQuery()
      .in(this)
      .select('#exportCanvas')
      .fields({ node: true })
      .exec((res) => {
        if (seq !== this.exportSeq) return;
        const node = res && res[0] && res[0].node;
        const ctx = node && typeof node.getContext === 'function' ? node.getContext('2d') : null;
        if (!node || !ctx) {
          finishErr('导出画布未就绪，请重试');
          return;
        }
        try {
          const expDpr = Math.min(2, this.dpr || 2);
          const pw = Math.max(1, Math.round(this.cvW * expDpr));
          const ph = Math.max(1, Math.round(this.cvH * expDpr));
          node.width = pw;
          node.height = ph;
          this.paintSnapshotComposite(ctx, expDpr, opts);
          wx.canvasToTempFilePath({
            canvas: node,
            x: 0,
            y: 0,
            width: this.cvW,
            height: this.cvH,
            destWidth: pw,
            destHeight: ph,
            fileType: 'png',
            quality: 1,
            success: (out) => {
              if (out && out.tempFilePath) finishOk(out.tempFilePath);
              else finishErr('未获取到导出图片路径');
            },
            fail: (err) => {
              finishErr((err && err.errMsg) || '图片导出失败，请重试');
            },
          });
        } catch (e) {
          finishErr((e && e.message) || '截图合成异常，请重试');
        }
      });
  },

  getReadySnapshotPath() {
    const s = this.data.shareSheet;
    if (!s || !s.open || s.rendering || s.errorText || !s.imagePath) return '';
    if (s.readySeq !== this.exportSeq) return '';
    return s.imagePath;
  },

  previewSnapshotImage() {
    const path = this.getReadySnapshotPath();
    if (!path || typeof wx === 'undefined' || typeof wx.previewImage !== 'function') return;
    wx.previewImage({ current: path, urls: [path] });
  },

  shareSnapshotToWechat() {
    const path = this.getReadySnapshotPath();
    if (!path) {
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        const msg =
          this.data.shareSheet && this.data.shareSheet.errorText
            ? '截图生成失败，请先点重新生成'
            : '图片正在生成，请稍候';
        wx.showToast({ title: msg, icon: 'none' });
      }
      return;
    }
    const fallbackPreview = () => {
      if (typeof wx !== 'undefined' && typeof wx.previewImage === 'function') {
        wx.previewImage({ current: path, urls: [path] });
        if (typeof wx.showToast === 'function') {
          wx.showToast({ title: '长按图片即可转发给好友或微信群', icon: 'none' });
        }
      }
    };
    if (typeof wx !== 'undefined' && typeof wx.showShareImageMenu === 'function') {
      wx.showShareImageMenu({
        path,
        fail: (err) => {
          const msg = String((err && err.errMsg) || '').toLowerCase();
          if (msg.indexOf('cancel') >= 0) return;
          fallbackPreview();
        },
      });
    } else {
      fallbackPreview();
    }
  },

  saveSnapshotToAlbum() {
    const path = this.getReadySnapshotPath();
    if (!path || typeof wx === 'undefined' || typeof wx.saveImageToPhotosAlbum !== 'function') {
      if (!path && typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        const msg =
          this.data.shareSheet && this.data.shareSheet.errorText
            ? '截图生成失败，请先点重新生成'
            : '图片正在生成，请稍候';
        wx.showToast({ title: msg, icon: 'none' });
      }
      return;
    }
    wx.saveImageToPhotosAlbum({
      filePath: path,
      success: () => {
        if (typeof wx.showToast === 'function') {
          wx.showToast({ title: '已保存到系统相册', icon: 'success' });
        }
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '').toLowerCase();
        if (msg.indexOf('cancel') >= 0) return;
        if (msg.indexOf('auth') >= 0 || msg.indexOf('deny') >= 0 || msg.indexOf('authorize') >= 0) {
          if (typeof wx.showModal === 'function') {
            wx.showModal({
              title: '需要相册权限',
              content: '保存截图需要开启「添加到相册」权限，是否前往设置？',
              confirmText: '去设置',
              success: (r) => {
                if (r && r.confirm && typeof wx.openSetting === 'function') {
                  wx.openSetting();
                }
              },
            });
          }
          return;
        }
        if (typeof wx.showToast === 'function') {
          wx.showToast({ title: '保存失败，可点击图片长按保存', icon: 'none' });
        }
      },
    });
  },
});
