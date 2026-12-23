const gds = require('../../../../utils/gds');
const layersUtil = require('../../../../utils/layers');
const store = require('../../../../utils/store');
const orientation = require('../../../../utils/orientation');

const { createScopedThreejs } = require('../../lib/threejs-miniprogram');
const stackupUtil = require('../../utils/stackup');
const stackupRules = require('../../utils/stackup-rules');
const meshBuilder = require('../../utils/mesh-builder');
const { createScene3DController } = require('../../utils/scene3d');
const { createDemoRingModulatorGds, DEMO_SOI_LAYER_MAP } = require('../../utils/demo-gds');

// 3D 渲染建议阈值：超过时提示用户优先导入更小器件或切换单 Cell
const WARN_FILE_BYTES = 3 * 1024 * 1024; // 3 MB
const WARN_POLY_COUNT = 8000;
const PARSE_MAX_VERTS = 1600000; // 3D 入口适度收紧展平顶点预算，保护手机内存

function formatUmSpan(wUm, hUm) {
  return layersUtil.formatLength(wUm || 0) + ' × ' + layersUtil.formatLength(hUm || 0);
}

function formatZFactor(metrics, zScale) {
  const base = metrics && metrics.defaultZExaggeration > 0 ? metrics.defaultZExaggeration : 1;
  const total = Math.round(base * (zScale || 1) * 10) / 10;
  return 'Z×' + (total >= 10 ? Math.round(total) : total.toFixed(1));
}

function cloneFileRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const copy = {
    presetId: rec.presetId || 'auto',
    basePresetId: rec.basePresetId || (rec.presetId && rec.presetId !== 'custom_rule' ? rec.presetId : 'auto'),
    substrateVisible: typeof rec.substrateVisible === 'boolean' ? rec.substrateVisible : true,
    importedRule: null,
    layerMap: Object.create(null),
    updatedAt: rec.updatedAt || 0,
  };
  if (rec.importedRule && typeof rec.importedRule === 'object') {
    const ir = rec.importedRule;
    const irMap = Object.create(null);
    if (ir.layerMap && typeof ir.layerMap === 'object') {
      const ks = Object.keys(ir.layerMap);
      for (let i = 0; i < ks.length; i++) {
        if (ir.layerMap[ks[i]]) irMap[ks[i]] = Object.assign({}, ir.layerMap[ks[i]]);
      }
    }
    copy.importedRule = {
      id: ir.id || '',
      name: ir.name || '',
      fingerprint: ir.fingerprint || '',
      lastRuleKeys: Array.isArray(ir.lastRuleKeys) ? ir.lastRuleKeys.slice() : null,
      layerMap: irMap,
      substrate: ir.substrate ? Object.assign({}, ir.substrate) : null,
    };
  }
  if (rec.layerMap && typeof rec.layerMap === 'object') {
    const ks = Object.keys(rec.layerMap);
    for (let i = 0; i < ks.length; i++) {
      if (rec.layerMap[ks[i]]) copy.layerMap[ks[i]] = Object.assign({}, rec.layerMap[ks[i]]);
    }
  }
  if (Array.isArray(rec.layers)) {
    for (let i = 0; i < rec.layers.length; i++) {
      const it = rec.layers[i];
      if (it && it.key && !copy.layerMap[it.key]) copy.layerMap[it.key] = Object.assign({}, it);
    }
  }
  return copy;
}

function applyPresetToRecord(rec, presetId, substrateVisible) {
  const prev = rec || {};
  const oldMap = prev.layerMap || {};
  const nextMap = Object.create(null);
  const ks = Object.keys(oldMap);
  for (let i = 0; i < ks.length; i++) {
    const item = oldMap[ks[i]];
    if (!item) continue;
    const kept = {};
    if (typeof item.visible === 'boolean') kept.visible = item.visible;
    if (typeof item.opacity === 'number') kept.opacity = item.opacity;
    if (Object.keys(kept).length > 0) nextMap[ks[i]] = kept;
  }
  return {
    presetId: presetId || 'auto',
    basePresetId: presetId || 'auto',
    substrateVisible:
      typeof substrateVisible === 'boolean'
        ? substrateVisible
        : typeof prev.substrateVisible === 'boolean'
          ? prev.substrateVisible
          : true,
    importedRule: null,
    layerMap: nextMap,
    updatedAt: Date.now(),
  };
}

function applyLayerPatchToRecord(rec, layerKey, patch, meta) {
  const m = meta || {};
  const next = cloneFileRecord(rec) || {
    presetId: m.presetId || 'auto',
    basePresetId: m.presetId && m.presetId !== 'custom_rule' ? m.presetId : 'auto',
    substrateVisible: typeof m.substrateVisible === 'boolean' ? m.substrateVisible : true,
    importedRule: null,
    layerMap: Object.create(null),
    updatedAt: Date.now(),
  };
  const cur = next.layerMap[layerKey] ? Object.assign({}, next.layerMap[layerKey]) : {};
  const hasZ0 = typeof patch.z0Um === 'number';
  const hasThick = typeof patch.thicknessUm === 'number';
  if (hasZ0) cur.z0Um = Math.round(Math.max(-50, Math.min(200, patch.z0Um)) * 1000) / 1000;
  if (hasThick) cur.thicknessUm = Math.round(Math.max(0.02, Math.min(50, patch.thicknessUm)) * 1000) / 1000;
  if (typeof patch.opacity === 'number') {
    cur.opacity = Math.round(Math.max(0.12, Math.min(1, patch.opacity)) * 1000) / 1000;
  }
  if (typeof patch.visible === 'boolean') cur.visible = patch.visible;
  if (typeof patch.role === 'string' && patch.role.trim()) cur.role = patch.role.trim().slice(0, 24);
  if (typeof patch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.color)) cur.color = patch.color;
  delete cur.assumed;
  if (hasZ0) cur.z0Assumed = typeof m.nextZ0Assumed === 'boolean' ? m.nextZ0Assumed : false;
  if (hasThick) cur.thickAssumed = typeof m.nextThickAssumed === 'boolean' ? m.nextThickAssumed : false;
  next.layerMap[layerKey] = cur;
  if (m.presetId) next.presetId = m.presetId;
  if (typeof m.substrateVisible === 'boolean') next.substrateVisible = m.substrateVisible;
  next.updatedAt = Date.now();
  return next;
}

function buildEffectiveRecord(baseRecord, pending, fallbackPresetId) {
  let rec = cloneFileRecord(baseRecord);
  if (!pending) return rec;
  if (pending.presetId) {
    rec = applyPresetToRecord(rec, pending.presetId, pending.substrateVisible);
  }
  if (pending.importedRule) {
    rec = stackupUtil.buildMergedImportedRecord(rec, pending.importedRule, pending.substrateVisible);
    if (pending.presetId && pending.presetId !== 'custom_rule') {
      rec.basePresetId = pending.presetId;
    }
  }
  if (typeof pending.substrateVisible === 'boolean') {
    if (!rec) {
      rec = {
        presetId: fallbackPresetId || 'auto',
        basePresetId: fallbackPresetId && fallbackPresetId !== 'custom_rule' ? fallbackPresetId : 'auto',
        substrateVisible: pending.substrateVisible,
        importedRule: null,
        layerMap: Object.create(null),
        updatedAt: Date.now(),
      };
    } else {
      rec.substrateVisible = pending.substrateVisible;
    }
  }
  if (pending.layerPatches) {
    const ks = Object.keys(pending.layerPatches);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      const item = pending.layerPatches[k];
      if (!item || !item.patch || Object.keys(item.patch).length === 0) continue;
      rec = applyLayerPatchToRecord(rec, k, item.patch, {
        presetId: (rec && rec.presetId) || fallbackPresetId || 'auto',
        substrateVisible: rec ? rec.substrateVisible : undefined,
        nextZ0Assumed: item.nextZ0Assumed,
        nextThickAssumed: item.nextThickAssumed,
      });
    }
  }
  return rec;
}

function prunePendingPatchesByRule(layerPatches, ruleLayerMap) {
  if (!layerPatches || !ruleLayerMap) return;
  const ks = Object.keys(ruleLayerMap);
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i];
    const item = layerPatches[k];
    if (!item || !item.patch) continue;
    const inc = ruleLayerMap[k];
    if (!inc) continue;
    const p = Object.assign({}, item.patch);
    if (typeof inc.z0Um === 'number') delete p.z0Um;
    if (typeof inc.thicknessUm === 'number') delete p.thicknessUm;
    if (inc.role) delete p.role;
    if (typeof inc.opacity === 'number') delete p.opacity;
    if (inc.color) delete p.color;
    if (typeof inc.visible === 'boolean') delete p.visible;
    if (Object.keys(p).length > 0) {
      layerPatches[k] = Object.assign({}, item, { patch: p });
    } else {
      delete layerPatches[k];
    }
  }
}

function prunePendingGeometryOnPreset(layerPatches) {
  if (!layerPatches) return;
  const ks = Object.keys(layerPatches);
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i];
    const item = layerPatches[k];
    if (!item || !item.patch) {
      delete layerPatches[k];
      continue;
    }
    const kept = {};
    if (typeof item.patch.visible === 'boolean') kept.visible = item.patch.visible;
    if (typeof item.patch.opacity === 'number') kept.opacity = item.patch.opacity;
    if (Object.keys(kept).length > 0) {
      layerPatches[k] = { patch: kept };
    } else {
      delete layerPatches[k];
    }
  }
}

/**
 * 从解析后的 GDS Library 提取全文件稳定的 Layer/Datatype 清单（跨 Cell 不变）
 */
function collectLibraryCatalogLayers(lib) {
  const seen = Object.create(null);
  const out = [];
  const cells = lib && lib.cells;
  if (!cells) return out;
  const names = Object.keys(cells);
  for (let i = 0; i < names.length; i++) {
    const cell = cells[names[i]];
    const els = cell && cell.elements;
    if (!els) continue;
    for (let j = 0; j < els.length; j++) {
      const el = els[j];
      if (!el || (el.kind !== 'poly' && el.kind !== 'path')) continue;
      const layer = el.layer | 0;
      const datatype = el.datatype | 0;
      const key = layer + '/' + datatype;
      if (seen[key]) continue;
      seen[key] = true;
      out.push({ key, layer, datatype });
    }
  }
  out.sort((a, b) => a.layer - b.layer || a.datatype - b.datatype);
  return out;
}

function confirmActionModal(title, content, confirmText, cancelText) {
  return new Promise((resolve) => {
    if (typeof wx === 'undefined' || typeof wx.showModal !== 'function') {
      resolve(true);
      return;
    }
    const cText = String(confirmText || '继续').slice(0, 4);
    const xText = String(cancelText || '取消').slice(0, 4);
    wx.showModal({
      title,
      content,
      confirmText: cText,
      cancelText: xText,
      success: (res) => resolve(!!(res && res.confirm)),
      fail: () => {
        showToast('确认弹窗打开失败，请重试');
        resolve(false);
      },
    });
  });
}

function confirmLargeFileModal(title, content) {
  return confirmActionModal(title, content, '继续生成', '换小文件');
}

function showToast(title, icon) {
  if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
    wx.showToast({ title, icon: icon || 'none', duration: 2200 });
  }
}

function chooseRuleFileFromChat() {
  return new Promise((resolve, reject) => {
    if (typeof wx === 'undefined' || typeof wx.chooseMessageFile !== 'function') {
      reject(new Error('当前环境不支持从微信聊天选择文件'));
      return;
    }
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      success: (res) => {
        const f = res && res.tempFiles && res.tempFiles[0];
        if (!f) {
          resolve(null);
          return;
        }
        resolve({
          name: f.name || 'stackup.json',
          size: Number(f.size) || 0,
          path: f.path,
        });
      },
      fail: (err) => {
        if (err && /cancel/i.test(err.errMsg || '')) {
          resolve(null);
          return;
        }
        reject(new Error((err && err.errMsg) || '选择规则文件失败'));
      },
    });
  });
}

function readRuleTextFile(filePath) {
  return new Promise((resolve, reject) => {
    if (typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') {
      reject(new Error('当前环境不支持读取文件'));
      return;
    }
    let manager;
    try {
      manager = wx.getFileSystemManager();
    } catch (e) {
      reject(new Error('无法获取文件系统接口'));
      return;
    }
    manager.readFile({
      filePath,
      encoding: 'utf8',
      success: (res) => {
        if (typeof res.data === 'string') {
          resolve(res.data);
        } else {
          reject(new Error('无法按 UTF-8 文本读取该文件'));
        }
      },
      fail: (err) => reject(new Error((err && err.errMsg) || '读取规则文件失败')),
    });
  });
}

Page({
  data: {
    mode: 'pick', // 'pick' | 'view'
    isLandscape: false,
    busy: false,
    busyText: '',

    // 选文件页
    localFiles: [],
    presets: stackupUtil.PRESETS,

    // 当前 3D 模型信息
    fileName: '',
    fileKey: '',
    activeCell: '',
    cellCount: 0,
    allCells: [],
    filteredCells: [],
    cellSearch: '',
    isDemo: false,

    // 视图指标与完整性/降级提示（源完整性与渲染抽稀严格分离）
    sizeSummary: '',
    statsSummary: '',
    zFactorLabel: 'Z×1.0',
    sourceIncomplete: false,
    sourceIncompleteBanner: '',
    renderTruncated: false,
    renderTruncatedBanner: '',
    partial: false,
    partialBanner: '',
    stackupAssumed: false,
    webglError: '',

    // 交互控制
    theme: 'dark', // 'dark' | 'light'
    presetId: 'auto',
    zScalePct: 100, // 对应 zScale = zScalePct / 100（范围 20..800 => 0.2x..8.0x）
    explodePct: 0, // 0..100 => explode 0..1
    clipAxis: 'none', // 'none' | 'x' | 'y'
    clipPosPct: 0, // -100..100 => -1..1
    showEdges: true,
    showSubstrate: true,
    showGrid: true,
    panelCollapsed: false,
    cleanMode: false,

    // 抽屉状态
    drawer: 'none', // 'none' | 'stackup' | 'cells'
    stackupLayers: [],
    substrateInfo: null,
    activeRuleId: '',
    activeRuleName: '',
    activeRuleFingerprint: '',
    activeRuleSummary: '',
    saveFailedNotice: '',
    customRules: [],
  },

  onLoad() {
    this._scene = null;
    this._stackup = null;
    this._meshData = null;
    this._controller = null;
    this._canvas = null;
    this._source = null; // { kind: 'demo', layerMap } | { kind: 'file', record }
    this._fileCatalogLayers = null;
    this._demoEditedKeys = Object.create(null);
    this._demoRuleName = '';
    this._demoRuleId = '';
    this._demoRuleFingerprint = '';
    this._demoRuleLayerMap = null;
    this._demoSubstrateOverride = null;
    this._trustedFileRecord = null;
    this._pendingUnsaved = null;
    this._lastSaveWarnAt = 0;
    this._loadSeq = 0;

    const m = orientation.readWindowMetrics();
    this.setData({
      isLandscape: !!m.sysLandscape,
      customRules: this._loadCustomRulesView(),
    });
    this.refreshLocalFiles();
  },

  onShow() {
    if (this.data.mode === 'pick') {
      this.refreshLocalFiles();
    }
  },

  onResize(res) {
    const m = orientation.readWindowMetrics(res);
    if (!!m.sysLandscape !== this.data.isLandscape) {
      this.setData({ isLandscape: !!m.sysLandscape });
    }
    if (this.data.mode === 'view' && this._controller) {
      setTimeout(() => this._syncCanvasSize(), 80);
    }
  },

  onUnload() {
    this._loadSeq++;
    this._dispose3D();
    this._scene = null;
    this._meshData = null;
    this._source = null;
    this._fileCatalogLayers = null;
    this._demoRuleName = '';
    this._demoRuleId = '';
    this._demoRuleFingerprint = '';
    this._demoRuleLayerMap = null;
    this._demoSubstrateOverride = null;
    this._trustedFileRecord = null;
    this._pendingUnsaved = null;
    this._lastSaveWarnAt = 0;
  },

  _getPendingForCurrentFile(fileKey) {
    const fk = fileKey || this.data.fileKey;
    if (!fk || !this._pendingUnsaved || this._pendingUnsaved.fileKey !== fk) return null;
    return this._pendingUnsaved;
  },

  _ensurePendingUnsaved(fileKey) {
    const fk = fileKey || this.data.fileKey;
    if (!this._pendingUnsaved || this._pendingUnsaved.fileKey !== fk) {
      this._pendingUnsaved = {
        fileKey: fk,
        presetId: null,
        presetConfirmed: false,
        importedRule: null,
        substrateVisible: null,
        layerPatches: Object.create(null),
      };
    }
    return this._pendingUnsaved;
  },

  _clearPendingUnsaved() {
    this._pendingUnsaved = null;
    if (this.data.saveFailedNotice) {
      this.setData({ saveFailedNotice: '' });
    }
  },

  _hasPendingUnsaved(fileKey) {
    const p = this._getPendingForCurrentFile(fileKey);
    if (!p) return false;
    const ks = Object.keys(p.layerPatches || {});
    const hasPatches = ks.some((k) => {
      const it = p.layerPatches[k];
      return !!(it && it.patch && Object.keys(it.patch).length > 0);
    });
    return !!(p.presetId || p.importedRule || typeof p.substrateVisible === 'boolean' || hasPatches);
  },

  _getTrustedRecordForCurrentFile(fileKey) {
    const fk = fileKey || this.data.fileKey;
    if (!fk || !this._trustedFileRecord || this._trustedFileRecord.fileKey !== fk) {
      return { hasTrusted: false, record: null };
    }
    return { hasTrusted: true, record: this._trustedFileRecord.record };
  },

  _setTrustedRecord(fileKey, record) {
    if (!fileKey) return;
    this._trustedFileRecord = { fileKey, record: cloneFileRecord(record) };
  },

  _notifySaveFailure(toastMsg, noticeMsg) {
    const notice = noticeMsg || '部分设置未保存到本机，点击此处重试保存';
    if (this.data.saveFailedNotice !== notice) {
      this.setData({ saveFailedNotice: notice });
    }
    const now = Date.now();
    if (!this._lastSaveWarnAt || now - this._lastSaveWarnAt >= 1500) {
      this._lastSaveWarnAt = now;
      showToast(toastMsg || '本机存储保存失败，仅本次预览生效，可点击重试');
    }
  },

  _loadCustomRulesView() {
    return stackupUtil.listCustomRules().map((r) => ({
      id: r.id,
      name: r.name,
      fingerprint: r.fingerprint || '',
      layerCount: r.layerCount || 0,
      format: (r.format || 'json').toUpperCase(),
    }));
  },

  _buildRuleSummary(stackup) {
    if (!stackup || !stackup.ruleName) return '';
    const total = (stackup.layers && stackup.layers.length) || 0;
    const matched = stackup.ruleMatchedCount || 0;
    return '已命中 ' + matched + '/' + total + ' 层';
  },

  refreshLocalFiles() {
    const raw = store.list();
    const localFiles = raw.map((f) => {
      const bytes = Number(f.size) || 0;
      const polys = (f.meta && (f.meta.totalPolys || f.meta.polys)) || 0;
      const isLarge = bytes > WARN_FILE_BYTES || polys > WARN_POLY_COUNT;
      let metaText = store.formatSize(bytes);
      if (f.meta) {
        metaText += ' · ' + (f.meta.layers || 0) + ' 层 · ' + polys + ' 图形';
      }
      return {
        id: f.id,
        name: f.name,
        size: bytes,
        polys,
        isLarge,
        metaText,
      };
    });
    this.setData({ localFiles });
  },

  // ---------- 入口：内置示例 / 微信聊天导入 / 本机已有版图 ----------

  async handleOpenDemo() {
    if (this.data.busy) return;
    this.setData({ busy: true, busyText: '生成示例硅光器件…' });
    try {
      const buf = createDemoRingModulatorGds();
      const lib = gds.parseLibrary(buf);
      const catalogLayers = collectLibraryCatalogLayers(lib);
      const scene = gds.flatten(lib, { maxVerts: PARSE_MAX_VERTS });
      lib.cells = null;
      layersUtil.assignColors(scene.layers);
      this._source = { kind: 'demo', layerMap: DEMO_SOI_LAYER_MAP };
      this._fileCatalogLayers = catalogLayers;
      this._demoEditedKeys = Object.create(null);
      this._demoRuleName = '';
      this._demoRuleId = '';
      this._demoRuleFingerprint = '';
      this._demoRuleLayerMap = null;
      this._demoSubstrateOverride = null;
      await this._enterViewWithScene(scene, {
        fileName: 'SOI_微环调制器示例.gds',
        fileKey: '__demo_soi_ring__',
        fallbackPresetId: 'soi',
        layerMap: DEMO_SOI_LAYER_MAP,
        catalogLayers,
        ignoreSavedPrefs: true,
        isDemo: true,
      });
    } catch (err) {
      showToast('示例加载失败：' + (err && err.message ? err.message : '未知错误'));
    } finally {
      this.setData({ busy: false, busyText: '' });
    }
  },

  async handleImportChat() {
    if (this.data.busy) return;
    let picked;
    try {
      picked = await store.chooseGdsFile();
    } catch (err) {
      showToast((err && err.message) || '导入失败');
      return;
    }
    if (!picked) return;

    const bytes = Number(picked.size) || 0;
    if (bytes > WARN_FILE_BYTES) {
      const ok = await confirmLargeFileModal(
        '文件较大，建议优先用小版图',
        '当前文件约 ' +
          store.formatSize(bytes) +
          '，超出 3D 示意图推荐规模（≤ 2 MB）。\n\n大芯片完整 3D 展示可能自动抽稀或耗时较长，建议导入单个器件/子模块，或在打开后切换至单个 Cell。是否继续？'
      );
      if (!ok) return;
    }

    this.setData({ busy: true, busyText: '保存并解析版图…' });
    try {
      const record = store.importFile(picked);
      this.refreshLocalFiles();
      await this._openFileRecord(record, null, false);
    } catch (err) {
      showToast('解析失败：' + ((err && err.message) || '未知错误'));
      this.setData({ busy: false, busyText: '' });
    }
  },

  async handlePickLocal(e) {
    if (this.data.busy) return;
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (!id) return;
    const record = store.get(id);
    if (!record) {
      showToast('未找到该文件，请重新导入');
      this.refreshLocalFiles();
      return;
    }

    const bytes = Number(record.size) || 0;
    const polys = (record.meta && (record.meta.totalPolys || record.meta.polys)) || 0;
    if (bytes > WARN_FILE_BYTES || polys > WARN_POLY_COUNT) {
      const reason =
        bytes > WARN_FILE_BYTES
          ? '体积约 ' + store.formatSize(bytes)
          : '包含约 ' + polys + ' 个图形';
      const ok = await confirmLargeFileModal(
        '版图规模较大',
        '「' +
          record.name +
          '」' +
          reason +
          '。\n\n3D 示意图适合展示器件或子单元；超预算图形会自动按面积优先抽稀，进入后也可点击顶部切换单个 Cell。是否继续？'
      );
      if (!ok) return;
    }

    this.setData({ busy: true, busyText: '读取并解析版图…' });
    try {
      await this._openFileRecord(record, null, false);
    } catch (err) {
      showToast('解析失败：' + ((err && err.message) || '未知错误'));
      this.setData({ busy: false, busyText: '' });
    }
  },

  async _openFileRecord(record, targetCell, keepPreset) {
    const seq = ++this._loadSeq;
    let lastPct = -1;
    const parser = gds.createStreamParser();
    await store.readFileChunks(record.path, (u8) => parser.feed(u8), {
      size: record.size || 0,
      onProgress: (loaded, total) => {
        if (total > 1024 * 1024) {
          const pct = Math.min(99, Math.round((loaded / total) * 100));
          if (pct !== lastPct && (pct - lastPct >= 10 || pct >= 99)) {
            lastPct = pct;
            this.setData({ busyText: '读取版图 ' + pct + '%…' });
          }
        }
      },
    });
    if (seq !== this._loadSeq) return;
    const lib = parser.finish();
    const catalogLayers = collectLibraryCatalogLayers(lib);
    this.setData({ busyText: '构建 3D 几何网格…' });
    await new Promise((r) => setTimeout(r, 0));
    if (seq !== this._loadSeq) {
      lib.cells = null;
      return;
    }
    const scene = gds.flatten(lib, {
      maxVerts: PARSE_MAX_VERTS,
      topCell: targetCell || undefined,
    });
    lib.cells = null;
    if (seq !== this._loadSeq) return;
    layersUtil.assignColors(scene.layers);
    this._source = { kind: 'file', record };
    this._fileCatalogLayers = catalogLayers;
    await this._enterViewWithScene(scene, {
      fileName: record.name,
      fileKey: 'file:' + record.id,
      fallbackPresetId: keepPreset ? this.data.presetId : 'auto',
      catalogLayers,
      isDemo: false,
    });
    this.setData({ busy: false, busyText: '' });
  },

  async _enterViewWithScene(scene, opts) {
    this._scene = scene;
    const isSameFile = !opts.isDemo && !opts.ignoreSavedPrefs && !!this._getPendingForCurrentFile(opts.fileKey);
    const pendingToKeep = isSameFile ? this._pendingUnsaved : null;
    const noticeToKeep = isSameFile ? this.data.saveFailedNotice : '';

    let stackup;
    if (opts.ignoreSavedPrefs) {
      this._trustedFileRecord = null;
      stackup = stackupUtil.buildStackup(scene.layers, opts.fallbackPresetId || 'auto', {
        layerMap: opts.layerMap,
        catalogLayers: opts.catalogLayers,
      });
    } else {
      const readRes = stackupUtil.applySavedPrefsStrict(opts.fileKey, scene.layers, {
        fallbackPresetId: opts.fallbackPresetId || 'auto',
        layerMap: opts.layerMap,
        catalogLayers: opts.catalogLayers,
      });
      let baseRecord = null;
      if (readRes.ok) {
        this._setTrustedRecord(opts.fileKey, readRes.record);
        baseRecord = readRes.record;
      } else {
        const cached = this._getTrustedRecordForCurrentFile(opts.fileKey);
        if (cached.hasTrusted) {
          baseRecord = cached.record;
        } else {
          this._trustedFileRecord = null;
        }
      }
      if (pendingToKeep) {
        const effectiveRec = buildEffectiveRecord(baseRecord, pendingToKeep, opts.fallbackPresetId || 'auto');
        stackup = stackupUtil.resolveStackupFromRecord(effectiveRec, scene.layers, {
          fallbackPresetId: opts.fallbackPresetId || 'auto',
          layerMap: opts.layerMap,
          catalogLayers: opts.catalogLayers,
        });
      } else if (readRes.ok) {
        stackup = readRes.stackup;
      } else if (baseRecord) {
        stackup = stackupUtil.resolveStackupFromRecord(baseRecord, scene.layers, {
          fallbackPresetId: opts.fallbackPresetId || 'auto',
          layerMap: opts.layerMap,
          catalogLayers: opts.catalogLayers,
        });
      } else {
        stackup = readRes.stackup;
      }
    }
    this._stackup = stackup;

    this.setData({ busyText: '生成 3D 立体网格…' });
    const meshData = meshBuilder.buildSceneMeshes(scene, stackup);
    this._meshData = meshData;

    const allCells = (scene.allCells || []).map((c) => ({
      name: c.name,
      isTop: !!c.isTop,
      polys: c.polys || 0,
    }));

    const st = meshData.stats;
    const mt = meshData.metrics;
    const sizeSummary = formatUmSpan(mt.spanUmX, mt.spanUmY);
    const statsSummary =
      st.layerCount + ' 层 · ' + st.renderedPolys + ' 图形 · ' + Math.round(st.triangles / 100) / 10 + 'k 面';

    const sourceIncomplete = !!st.sourceIncomplete;
    const sourceIncompleteBanner = sourceIncomplete
      ? '源版图不完整：' + (st.sourceIncompleteReasons || []).join('；')
      : '';

    const renderTruncated = !!st.renderTruncated;
    const renderTruncatedBanner = renderTruncated
      ? '3D 视图已简化/省略：' +
        (st.renderTruncatedReasons && st.renderTruncatedReasons.length
          ? st.renderTruncatedReasons.join('；')
          : '已抽稀显示 ' + st.renderedPolys + ' / ' + (scene.stats.totalPolys || st.inputPolys) + ' 图形')
      : '';

    const partialBanner = [sourceIncompleteBanner, renderTruncatedBanner].filter(Boolean).join('；');

    const zScalePct = 100;
    const wasView = this.data.mode === 'view';

    await new Promise((resolve) => {
      this.setData(
        {
          mode: 'view',
          fileName: opts.fileName,
          fileKey: opts.fileKey,
          activeCell: scene.activeCell || scene.topCell || '',
          cellCount: scene.cells || allCells.length,
          allCells,
          filteredCells: allCells,
          cellSearch: '',
          isDemo: !!opts.isDemo,
          sizeSummary,
          statsSummary,
          zFactorLabel: formatZFactor(mt, zScalePct / 100),
          sourceIncomplete,
          sourceIncompleteBanner,
          renderTruncated,
          renderTruncatedBanner,
          partial: !!st.partial,
          partialBanner,
          stackupAssumed: !!stackup.assumed,
          webglError: '',
          presetId: stackup.presetId || 'auto',
          zScalePct,
          explodePct: 0,
          clipAxis: 'none',
          clipPosPct: 0,
          showSubstrate: !(stackup.substrate && stackup.substrate.visible === false),
          drawer: 'none',
          cleanMode: false,
          stackupLayers: stackup.layers,
          substrateInfo: stackup.substrate,
          activeRuleId: stackup.ruleId || '',
          activeRuleName: stackup.ruleName || '',
          activeRuleFingerprint: stackup.ruleFingerprint || '',
          activeRuleSummary: this._buildRuleSummary(stackup),
          saveFailedNotice: noticeToKeep,
          customRules: this._loadCustomRulesView(),
        },
        resolve
      );
    });
    if (!isSameFile) {
      this._pendingUnsaved = null;
      this._lastSaveWarnAt = 0;
    }

    if (wasView && this._controller) {
      this._controller.loadMeshes(meshData, stackup, this._collectControls());
    } else {
      await this._initWebGLCanvas();
    }
  },

  _collectControls() {
    return {
      theme: this.data.theme,
      zScale: this.data.zScalePct / 100,
      explode: this.data.explodePct / 100,
      showEdges: !!this.data.showEdges,
      showSubstrate: !!this.data.showSubstrate,
      showGrid: !!this.data.showGrid,
      clipAxis: this.data.clipAxis,
      clipPos: this.data.clipPosPct / 100,
    };
  },

  _initWebGLCanvas() {
    return new Promise((resolve) => {
      if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') {
        this.setData({ webglError: '当前环境不支持 WebGL 画布' });
        resolve();
        return;
      }
      const query = wx.createSelectorQuery().in(this);
      query
        .select('#view3d-canvas')
        .fields({ node: true, size: true })
        .exec((res) => {
          const item = res && res[0];
          if (!item || !item.node) {
            this.setData({ webglError: '未能获取 WebGL 画布，请重试或升级微信版本' });
            resolve();
            return;
          }
          try {
            this._dispose3D();
            const canvas = item.node;
            const win = orientation.readWindowMetrics();
            const dpr = Math.min(2, Math.max(1, win.dpr || 1));
            const w = Math.max(1, Math.round(item.width || win.w || 360));
            const h = Math.max(1, Math.round(item.height || win.h || 480));
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            this._canvas = canvas;

            const THREE = createScopedThreejs(canvas);
            const ctrl = createScene3DController({
              THREE,
              canvas,
              width: w,
              height: h,
              dpr,
            });
            this._controller = ctrl;
            if (this._meshData && this._stackup) {
              ctrl.loadMeshes(this._meshData, this._stackup, this._collectControls());
            }
          } catch (err) {
            this.setData({
              webglError: 'WebGL 3D 初始化失败：' + ((err && err.message) || '设备不支持'),
            });
          }
          resolve();
        });
    });
  },

  _syncCanvasSize() {
    if (!this._controller || typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') {
      return;
    }
    wx.createSelectorQuery()
      .in(this)
      .select('#view3d-canvas')
      .fields({ size: true })
      .exec((res) => {
        const item = res && res[0];
        if (!item || !item.width || !item.height || !this._controller) return;
        this._controller.resize(item.width, item.height);
      });
  },

  _dispose3D() {
    if (this._controller) {
      try {
        this._controller.dispose();
      } catch (e) {}
      this._controller = null;
    }
    this._canvas = null;
  },

  // ---------- 3D 画布手势 ----------

  onCanvasTouchStart(e) {
    if (this._controller) this._controller.onTouchStart(e);
  },

  onCanvasTouchMove(e) {
    if (this._controller) this._controller.onTouchMove(e);
  },

  onCanvasTouchEnd(e) {
    if (this._controller) this._controller.onTouchEnd(e);
  },

  // ---------- 顶部工具与视角 ----------

  handleBackToPick() {
    this._loadSeq++;
    this._dispose3D();
    this._scene = null;
    this._meshData = null;
    this._stackup = null;
    this._source = null;
    this._fileCatalogLayers = null;
    this._trustedFileRecord = null;
    this._pendingUnsaved = null;
    this._lastSaveWarnAt = 0;
    this.setData({
      mode: 'pick',
      drawer: 'none',
      cleanMode: false,
      saveFailedNotice: '',
      webglError: '',
    });
    this.refreshLocalFiles();
  },

  handlePresetView(e) {
    const view = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.view;
    if (!view || !this._controller) return;
    this._controller.setPresetView(view);
  },

  handleZoomIn() {
    if (this._controller) this._controller.zoomBy(0.8);
  },

  handleZoomOut() {
    if (this._controller) this._controller.zoomBy(1.25);
  },

  handleToggleTheme() {
    const next = this.data.theme === 'dark' ? 'light' : 'dark';
    this.setData({ theme: next });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { theme: next });
    }
  },

  handleToggleCleanMode() {
    this.setData({
      cleanMode: !this.data.cleanMode,
      drawer: 'none',
    });
  },

  handleTogglePanel() {
    this.setData({ panelCollapsed: !this.data.panelCollapsed });
  },

  handleToggleEdges() {
    const next = !this.data.showEdges;
    this.setData({ showEdges: next });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { showEdges: next });
    }
  },

  handleToggleSubstrate() {
    const next = !this.data.showSubstrate;
    if (this._stackup && this._stackup.substrate) {
      this._stackup.substrate.visible = next;
      if (!this.data.isDemo) {
        const savedOk = stackupUtil.saveSubstrateVisible(this.data.fileKey, next, this._stackup.presetId);
        if (!savedOk) {
          this._ensurePendingUnsaved().substrateVisible = next;
          this._notifySaveFailure('衬底设置保存失败，仅本次生效，请点击重试');
        } else {
          const cached = this._getTrustedRecordForCurrentFile();
          if (cached.hasTrusted) {
            const nextRec = cloneFileRecord(cached.record) || {
              presetId: this._stackup.presetId || 'auto',
              basePresetId: this._stackup.presetId !== 'custom_rule' ? this._stackup.presetId : 'auto',
              substrateVisible: next,
              importedRule: null,
              layerMap: Object.create(null),
              updatedAt: Date.now(),
            };
            nextRec.substrateVisible = next;
            this._setTrustedRecord(this.data.fileKey, nextRec);
          } else {
            const st = stackupUtil.describeCustomProcessStateStrict(this.data.fileKey);
            if (st.ok) this._setTrustedRecord(this.data.fileKey, st.record);
          }
          const pending = this._getPendingForCurrentFile();
          if (pending) {
            if (!pending.presetId && !(pending.importedRule && pending.importedRule.substrate && typeof pending.importedRule.substrate.visible === 'boolean')) {
              pending.substrateVisible = null;
            }
            if (!this._hasPendingUnsaved()) this._clearPendingUnsaved();
          }
        }
      }
    }
    this.setData({ showSubstrate: next });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { showSubstrate: next });
    }
  },

  handleToggleGrid() {
    const next = !this.data.showGrid;
    this.setData({ showGrid: next });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { showGrid: next });
    }
  },

  // ---------- 滑块：Z 轴夸大、层间爆炸、截面剖切 ----------

  onZScaleChanging(e) {
    const val = Number(e && e.detail && e.detail.value) || 100;
    this._applyZScale(val);
  },

  onZScaleChange(e) {
    const val = Number(e && e.detail && e.detail.value) || 100;
    this._applyZScale(val);
  },

  _applyZScale(val) {
    const clamped = Math.max(20, Math.min(800, Math.round(val)));
    const zScale = clamped / 100;
    this.setData({
      zScalePct: clamped,
      zFactorLabel: formatZFactor(this._meshData && this._meshData.metrics, zScale),
    });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { zScale });
    }
  },

  onExplodeChanging(e) {
    const val = Number(e && e.detail && e.detail.value) || 0;
    this._applyExplode(val);
  },

  onExplodeChange(e) {
    const val = Number(e && e.detail && e.detail.value) || 0;
    this._applyExplode(val);
  },

  _applyExplode(val) {
    const clamped = Math.max(0, Math.min(100, Math.round(val)));
    this.setData({ explodePct: clamped });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, { explode: clamped / 100 });
    }
  },

  handleClipAxis(e) {
    const axis = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.axis;
    if (!axis) return;
    const nextAxis = this.data.clipAxis === axis ? 'none' : axis;
    this.setData({ clipAxis: nextAxis });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, {
        clipAxis: nextAxis,
        clipPos: this.data.clipPosPct / 100,
      });
    }
  },

  onClipPosChanging(e) {
    const val = Number(e && e.detail && e.detail.value) || 0;
    this._applyClipPos(val);
  },

  onClipPosChange(e) {
    const val = Number(e && e.detail && e.detail.value) || 0;
    this._applyClipPos(val);
  },

  _applyClipPos(val) {
    const clamped = Math.max(-100, Math.min(100, Math.round(val)));
    this.setData({ clipPosPct: clamped });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, {
        clipAxis: this.data.clipAxis,
        clipPos: clamped / 100,
      });
    }
  },

  // ---------- 工艺预设与逐层层叠编辑 ----------

  _getCustomProcessState() {
    if (this.data.isDemo) {
      const keys = Object.keys(this._demoEditedKeys || {});
      return {
        hasCustom: keys.length > 0 || !!this._demoRuleName,
        customKeys: keys,
        ruleId: this._demoRuleId || '',
        ruleName: this._demoRuleName || '',
        ruleFingerprint: this._demoRuleFingerprint || '',
        ruleLayerKeys: this._demoRuleLayerMap ? Object.keys(this._demoRuleLayerMap) : [],
      };
    }
    return stackupUtil.describeCustomProcessState(this.data.fileKey);
  },

  _findRuleOverwriteKeys(incomingLayerMap) {
    if (this.data.isDemo) {
      const incoming = incomingLayerMap || {};
      const seen = Object.create(null);
      const out = [];
      const add = (k) => {
        if (!seen[k] && incoming[k]) {
          seen[k] = true;
          out.push(k);
        }
      };
      const edited = Object.keys(this._demoEditedKeys || {});
      for (let i = 0; i < edited.length; i++) add(edited[i]);
      const prevRule = Object.keys(this._demoRuleLayerMap || {});
      for (let i = 0; i < prevRule.length; i++) add(prevRule[i]);
      return out;
    }
    return stackupUtil.findRuleOverwriteKeys(this.data.fileKey, incomingLayerMap);
  },

  _formatCustomOverrideHint(state) {
    const parts = [];
    if (state.ruleName) parts.push('已导入规则「' + state.ruleName + '」');
    if (state.customKeys && state.customKeys.length > 0) {
      const preview =
        state.customKeys.length > 4
          ? state.customKeys.slice(0, 4).join(', ') + ' 等 ' + state.customKeys.length + ' 层'
          : state.customKeys.join(', ');
      parts.push('手动调整过图层（' + preview + '）');
    }
    return parts.join('，且');
  },

  async handleSelectPreset(e) {
    const presetId = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (!presetId || !this._scene || presetId === this.data.presetId) return;

    const explicitMap =
      this._source && this._source.kind === 'demo' && presetId === 'soi'
        ? this._source.layerMap
        : null;
    let next;
    if (this.data.isDemo) {
      const customState = this._getCustomProcessState();
      if (customState.hasCustom) {
        const targetMeta = stackupUtil.getPresetMeta(presetId);
        const ok = await confirmActionModal(
          '切换工艺模板将重置已调参数',
          '当前文件' +
            this._formatCustomOverrideHint(customState) +
            '。\n\n切换为「' +
            targetMeta.name +
            '」将重置全文件各层的工艺高度与厚度（保留显隐与透明度）。是否继续？',
          '确认切换',
          '取消'
        );
        if (!ok) return;
      }
      const prevDisplay = Object.create(null);
      const prevLayers = (this._stackup && this._stackup.layers) || [];
      for (let i = 0; i < prevLayers.length; i++) {
        const it = prevLayers[i];
        if (it && it.key) {
          prevDisplay[it.key] = { visible: it.visible !== false, opacity: it.opacity };
        }
      }
      this._demoEditedKeys = Object.create(null);
      this._demoRuleName = '';
      this._demoRuleId = '';
      this._demoRuleFingerprint = '';
      this._demoRuleLayerMap = null;
      this._demoSubstrateOverride = null;
      next = stackupUtil.buildStackup(this._scene.layers, presetId, {
        layerMap: explicitMap,
        catalogLayers: this._fileCatalogLayers,
      });
      next.layers = next.layers.map((it) =>
        prevDisplay[it.key] ? stackupUtil.patchLayerEntry(it, prevDisplay[it.key]) : it
      );
      next.substrate.visible = this.data.showSubstrate;
    } else {
      // 02：严格读取一次存储记录；读取失败或数据损坏时立即停止切换，绝不写入、绝不入队重试
      const strictState = stackupUtil.describeCustomProcessStateStrict(this.data.fileKey);
      if (!strictState.ok) {
        showToast('无法读取原有设置，已暂停切换，请重试');
        return;
      }
      this._setTrustedRecord(this.data.fileKey, strictState.record);

      const pending = this._getPendingForCurrentFile();
      const effectiveBase = buildEffectiveRecord(strictState.record, pending, this.data.presetId);
      const effectiveState = stackupUtil.describeCustomProcessStateFromRecord(effectiveBase);
      const seenKeys = Object.create(null);
      const mergedKeys = [];
      const addKey = (k) => {
        if (k && !seenKeys[k]) {
          seenKeys[k] = true;
          mergedKeys.push(k);
        }
      };
      (strictState.customKeys || []).forEach(addKey);
      (effectiveState.customKeys || []).forEach(addKey);
      const combinedState = {
        hasCustom: !!(strictState.hasCustom || effectiveState.hasCustom),
        customKeys: mergedKeys,
        ruleName: effectiveState.ruleName || strictState.ruleName || '',
      };

      if (combinedState.hasCustom) {
        const targetMeta = stackupUtil.getPresetMeta(presetId);
        const ok = await confirmActionModal(
          '切换工艺模板将重置已调参数',
          '当前文件' +
            this._formatCustomOverrideHint(combinedState) +
            '。\n\n切换为「' +
            targetMeta.name +
            '」将重置全文件各层的工艺高度与厚度（保留显隐与透明度）。是否继续？',
          '确认切换',
          '取消'
        );
        if (!ok) return;
      }

      const savedOk = stackupUtil.savePresetSelection(this.data.fileKey, presetId, this.data.showSubstrate);
      if (!savedOk) {
        const p = this._ensurePendingUnsaved();
        p.presetId = presetId;
        p.presetConfirmed = true;
        p.importedRule = null;
        prunePendingGeometryOnPreset(p.layerPatches);
        this._notifySaveFailure('本机存储保存失败，预设切换仅本次生效，可点击重试');
        const memRec = buildEffectiveRecord(strictState.record, p, presetId);
        next = stackupUtil.resolveStackupFromRecord(memRec, this._scene.layers, {
          fallbackPresetId: presetId,
          catalogLayers: this._fileCatalogLayers,
        });
      } else {
        const savedRec = applyPresetToRecord(strictState.record, presetId, this.data.showSubstrate);
        this._setTrustedRecord(this.data.fileKey, savedRec);
        if (pending) {
          pending.presetId = null;
          pending.presetConfirmed = false;
          pending.importedRule = null;
          pending.substrateVisible = null;
          prunePendingGeometryOnPreset(pending.layerPatches);
          if (!this._hasPendingUnsaved()) this._clearPendingUnsaved();
        }
        const previewRec = this._hasPendingUnsaved()
          ? buildEffectiveRecord(savedRec, this._getPendingForCurrentFile(), presetId)
          : savedRec;
        next = stackupUtil.resolveStackupFromRecord(previewRec, this._scene.layers, {
          fallbackPresetId: presetId,
          catalogLayers: this._fileCatalogLayers,
        });
      }
    }
    this._stackup = next;
    this.setData({
      presetId: next.presetId,
      stackupAssumed: !!next.assumed,
      stackupLayers: next.layers,
      substrateInfo: next.substrate,
      activeRuleId: next.ruleId || '',
      activeRuleName: next.ruleName || '',
      activeRuleFingerprint: next.ruleFingerprint || '',
      activeRuleSummary: this._buildRuleSummary(next),
    });
    if (this._controller) {
      this._controller.updateStackupAndControls(next, this._collectControls());
    }
  },

  async _applyRuleObject(rule, opts) {
    const o = opts || {};
    if (!rule || !rule.layerMap || !this._scene) return { ok: false, applied: false };

    const ruleFp = rule.fingerprint || stackupRules.computeRuleFingerprint(rule);
    const matchInfo = stackupUtil.countRuleMatches(
      this._fileCatalogLayers,
      this._scene.layers,
      rule.layerMap
    );

    // P2-1：全文件 0 层命中时绝不应用或改写当前版图；聊天导入仅尝试收藏到模板库
    if (matchInfo.fileMatched === 0) {
      if (o.saveAsTemplate) {
        const tplRes = stackupUtil.saveCustomRuleTemplate(Object.assign({}, rule, { fingerprint: ruleFp }));
        this.setData({ customRules: this._loadCustomRulesView() });
        if (tplRes.ok) {
          showToast(
            '规则与当前版图无匹配层（0/' + matchInfo.fileTotal + '），未改动当前层叠，已收藏至我的规则'
          );
          return { ok: true, applied: false, templateSaved: true, fileSaved: false };
        }
        showToast('规则无匹配层，且本机存储写入失败，未能收藏模板');
        return { ok: false, applied: false, templateSaved: false, fileSaved: false };
      }
      showToast('该规则与当前版图无匹配层（0/' + matchInfo.fileTotal + '），未套用');
      return { ok: false, applied: false, templateSaved: false, fileSaved: false };
    }

    let customState;
    let overwriteKeys;
    let strictOverwriteRes = null;
    let diskRecord = null;
    let effectiveBase = null;
    const pending = this.data.isDemo ? null : this._getPendingForCurrentFile();

    if (this.data.isDemo) {
      customState = this._getCustomProcessState();
      overwriteKeys = this._findRuleOverwriteKeys(rule.layerMap);
    } else {
      strictOverwriteRes = stackupUtil.findRuleOverwriteKeysStrict(this.data.fileKey, rule.layerMap);
      if (strictOverwriteRes.ok) {
        this._setTrustedRecord(this.data.fileKey, strictOverwriteRes.record);
        diskRecord = strictOverwriteRes.record;
      } else {
        // 05：读取失败时，仅当存在同文件的可信完整记录才允许合并预览；否则保留原视图并提示稍后重试
        const cached = this._getTrustedRecordForCurrentFile();
        if (!cached.hasTrusted) {
          showToast('无法读取原有设置，暂未导入，请稍后重试');
          return { ok: false, applied: false, fileSaved: false, templateSaved: false };
        }
        diskRecord = cached.record;
      }
      effectiveBase = buildEffectiveRecord(diskRecord, pending, this.data.presetId);
      customState = stackupUtil.describeCustomProcessStateFromRecord(effectiveBase);
      overwriteKeys = stackupUtil.findRuleOverwriteKeysFromState(customState, rule.layerMap);
    }

    // P2-2：仅当规范化内容指纹严格一致、无待保存规则/预设且受影响图层无额外手动改动时才短路
    const hasManualOnRuleLayers = (customState.customKeys || []).some((k) => !!rule.layerMap[k]);
    const hasPendingRuleOrPreset = !!(pending && (pending.importedRule || pending.presetId));
    const sameActiveRule =
      this.data.presetId === 'custom_rule' &&
      !hasPendingRuleOrPreset &&
      (!strictOverwriteRes || strictOverwriteRes.ok) &&
      customState.ruleFingerprint &&
      customState.ruleFingerprint === ruleFp &&
      !hasManualOnRuleLayers;
    if (o.skipIfSame && sameActiveRule) {
      return { ok: true, applied: false, skipped: true };
    }

    // 仅当本次规则会覆盖已有自定义图层时弹窗确认，并明确说明未在规则中的图层保持不变
    if (overwriteKeys.length > 0) {
      const preview =
        overwriteKeys.length > 4
          ? overwriteKeys.slice(0, 4).join(', ') + ' 等 ' + overwriteKeys.length + ' 层'
          : overwriteKeys.join(', ');
      const skipHint =
        rule.skippedRows > 0 ? '\n（另有 ' + rule.skippedRows + ' 行无效定义已跳过）' : '';
      const ok = await confirmActionModal(
        '合并工艺规则将更新已有层',
        '规则「' +
          rule.name +
          '」将按层合并，更新图层（' +
          preview +
          '）的高度或厚度；未在规则中的其他图层保持现有设置不变。' +
          skipHint +
          '\n是否继续？',
        o.confirmLabel || '确认合并',
        '取消'
      );
      if (!ok) return { ok: false, applied: false, cancelled: true };
    }

    let tplRes = null;
    if (o.saveAsTemplate) {
      tplRes = stackupUtil.saveCustomRuleTemplate(Object.assign({}, rule, { fingerprint: ruleFp }));
    }

    const effectiveRule = Object.assign({}, rule, {
      id: (tplRes && tplRes.entry && tplRes.entry.id) || rule.id || '',
      name: (tplRes && tplRes.entry && tplRes.entry.name) || rule.name,
      fingerprint: ruleFp,
    });

    let next;
    let fileSaved = true;
    let fileSaveError = '';

    if (this.data.isDemo) {
      // 内置示例同样按 Layer/Datatype 与字段级合并，保留未在规则中的图层及已有衬底设置
      const prevMap = Object.create(null);
      const prevLayers = (this._stackup && this._stackup.layers) || [];
      for (let i = 0; i < prevLayers.length; i++) {
        const it = prevLayers[i];
        if (!it || !it.key) continue;
        prevMap[it.key] = {
          key: it.key,
          z0Um: it.z0Um,
          thicknessUm: it.thicknessUm,
          role: it.role,
          opacity: it.opacity,
          color: it.color,
          visible: it.visible !== false,
          z0Assumed: typeof it.z0Assumed === 'boolean' ? it.z0Assumed : !!it.assumed,
          thickAssumed: typeof it.thickAssumed === 'boolean' ? it.thickAssumed : !!it.assumed,
          assumed: !!it.assumed,
        };
      }
      const incKeys = Object.keys(effectiveRule.layerMap);
      for (let i = 0; i < incKeys.length; i++) {
        const k = incKeys[i];
        const inc = effectiveRule.layerMap[k];
        const merged = Object.assign({}, prevMap[k] || {});
        let z0Assumed = typeof merged.z0Assumed === 'boolean' ? merged.z0Assumed : true;
        let thickAssumed = typeof merged.thickAssumed === 'boolean' ? merged.thickAssumed : true;
        if (typeof inc.z0Um === 'number') {
          merged.z0Um = inc.z0Um;
          z0Assumed = typeof inc.z0Assumed === 'boolean' ? inc.z0Assumed : inc.assumed === true;
        }
        if (typeof inc.thicknessUm === 'number') {
          merged.thicknessUm = inc.thicknessUm;
          thickAssumed = typeof inc.thickAssumed === 'boolean' ? inc.thickAssumed : inc.assumed === true;
        }
        if (inc.role) merged.role = inc.role;
        if (typeof inc.opacity === 'number') merged.opacity = inc.opacity;
        if (inc.color) merged.color = inc.color;
        if (typeof inc.visible === 'boolean') merged.visible = inc.visible;
        merged.z0Assumed = typeof merged.z0Um === 'number' ? !!z0Assumed : true;
        merged.thickAssumed = typeof merged.thicknessUm === 'number' ? !!thickAssumed : true;
        merged.assumed = !!(merged.z0Assumed || merged.thickAssumed);
        prevMap[k] = merged;
        if (this._demoEditedKeys) delete this._demoEditedKeys[k];
      }

      // 衬底按字段合并：未提供衬底或仅更新部分字段时，保留当前衬底的其余属性
      const mergedDemoSub = effectiveRule.substrate
        ? Object.assign({}, this._demoSubstrateOverride || {}, effectiveRule.substrate)
        : this._demoSubstrateOverride
          ? Object.assign({}, this._demoSubstrateOverride)
          : null;
      this._demoSubstrateOverride = mergedDemoSub;

      this._demoRuleId = effectiveRule.id;
      this._demoRuleName = effectiveRule.name;
      this._demoRuleFingerprint = ruleFp;
      this._demoRuleLayerMap = prevMap;

      next = stackupUtil.buildStackup(this._scene.layers, 'custom_rule', {
        basePresetId: 'soi',
        layerMap: prevMap,
        matchCountKeys: incKeys,
        catalogLayers: this._fileCatalogLayers,
        substrateOverride: mergedDemoSub,
        ruleId: effectiveRule.id,
        ruleName: effectiveRule.name,
        ruleFingerprint: ruleFp,
      });
      if (!(effectiveRule.substrate && typeof effectiveRule.substrate.visible === 'boolean')) {
        next.substrate.visible = this.data.showSubstrate;
      }
    } else {
      // 01 (R9)：保存新规则前先解决尚未落盘的旧预设，绝不让旧预设在新规则之后被重试覆盖
      if (strictOverwriteRes && strictOverwriteRes.ok && pending && pending.presetId) {
        let allowPresetBase = !!pending.presetConfirmed || !strictOverwriteRes.state.hasCustom;
        if (!allowPresetBase) {
          const targetMeta = stackupUtil.getPresetMeta(pending.presetId);
          allowPresetBase = await confirmActionModal(
            '切换工艺模板将重置已调参数',
            '当前文件' +
              this._formatCustomOverrideHint(strictOverwriteRes.state) +
              '。\n\n是否先应用未保存的「' +
              targetMeta.name +
              '」基础模板，再合并本次导入的规则？',
            '确认切换',
            '取消'
          );
          if (!allowPresetBase) {
            pending.presetId = null;
            pending.presetConfirmed = false;
            effectiveBase = buildEffectiveRecord(diskRecord, pending, this.data.presetId);
          }
        }
        if (pending.presetId && allowPresetBase) {
          const presetSubVis =
            typeof pending.substrateVisible === 'boolean' ? pending.substrateVisible : this.data.showSubstrate;
          const presetOk = stackupUtil.savePresetSelection(this.data.fileKey, pending.presetId, presetSubVis);
          if (presetOk) {
            diskRecord = applyPresetToRecord(diskRecord, pending.presetId, presetSubVis);
            this._setTrustedRecord(this.data.fileKey, diskRecord);
            pending.presetId = null;
            pending.presetConfirmed = false;
            if (typeof pending.substrateVisible === 'boolean') pending.substrateVisible = null;
          }
        }
      }

      const saveRes = stackupUtil.saveImportedRule(this.data.fileKey, effectiveRule, this.data.showSubstrate, {
        fallbackPrevRecord: effectiveBase,
        basePresetId: pending && pending.presetId ? pending.presetId : undefined,
      });
      fileSaved = !!saveRes.ok;
      fileSaveError = saveRes.error || '';

      if (!fileSaved) {
        if (!saveRes.record) {
          showToast('无法读取原有设置，暂未导入，请稍后重试');
          return { ok: false, applied: false, fileSaved: false, templateSaved: tplRes ? !!tplRes.ok : null };
        }
        const p2 = this._ensurePendingUnsaved();
        p2.importedRule = effectiveRule;
        if (effectiveRule.substrate && typeof effectiveRule.substrate.visible === 'boolean') {
          p2.substrateVisible = null;
        }
        prunePendingPatchesByRule(p2.layerPatches, effectiveRule.layerMap);
        const previewRec = buildEffectiveRecord(
          saveRes.record,
          { layerPatches: p2.layerPatches, substrateVisible: p2.substrateVisible },
          'custom_rule'
        );
        next = stackupUtil.resolveStackupFromRecord(previewRec, this._scene.layers, {
          fallbackPresetId: 'custom_rule',
          catalogLayers: this._fileCatalogLayers,
        });
      } else {
        this._setTrustedRecord(this.data.fileKey, saveRes.record);
        if (pending) {
          pending.importedRule = null;
          pending.presetId = null;
          pending.presetConfirmed = false;
          if (effectiveRule.substrate && typeof effectiveRule.substrate.visible === 'boolean') {
            pending.substrateVisible = null;
          }
          prunePendingPatchesByRule(pending.layerPatches, effectiveRule.layerMap);
          if (!this._hasPendingUnsaved()) this._clearPendingUnsaved();
        }
        const previewRec = this._hasPendingUnsaved()
          ? buildEffectiveRecord(saveRes.record, this._getPendingForCurrentFile(), 'custom_rule')
          : saveRes.record;
        next = stackupUtil.resolveStackupFromRecord(previewRec, this._scene.layers, {
          fallbackPresetId: 'custom_rule',
          catalogLayers: this._fileCatalogLayers,
        });
      }
    }

    this._stackup = next;
    const nextSubVis = !(next.substrate && next.substrate.visible === false);
    this.setData({
      presetId: next.presetId,
      showSubstrate: nextSubVis,
      stackupAssumed: !!next.assumed,
      stackupLayers: next.layers,
      substrateInfo: next.substrate,
      activeRuleId: next.ruleId || '',
      activeRuleName: next.ruleName || '',
      activeRuleFingerprint: next.ruleFingerprint || '',
      activeRuleSummary: this._buildRuleSummary(next),
      customRules: this._loadCustomRulesView(),
    });
    if (this._controller) {
      this._controller.updateStackupAndControls(next, this._collectControls());
    }

    const templateFailed = !!(tplRes && !tplRes.ok);
    const skipNote = rule.skippedRows > 0 ? '（跳过 ' + rule.skippedRows + ' 行无效项）' : '';
    const isReadFail = fileSaveError === 'read_error' || fileSaveError === 'corrupt_data';

    // P2-4 / 读失败保护：如实反馈本地存储读写结果，绝不把失败说成「规则已保存」
    if (!fileSaved && templateFailed) {
      const msg = isReadFail
        ? '本机存储读取异常，已中止覆写以保护原有设置，本次仅内存预览'
        : '本机存储写入失败：规则仅本次生效，模板与版图设置均未保存';
      this._notifySaveFailure(msg, '规则未保存到本机，点击重试');
      return { ok: false, applied: true, fileSaved: false, templateSaved: false };
    }
    if (!fileSaved) {
      const msg = isReadFail
        ? '本机存储读取异常，已中止覆写，规则仅本次预览生效'
        : '本机存储写入失败：规则仅本次生效，重开将丢失';
      this._notifySaveFailure(msg, '规则未保存到本机，点击重试');
      return { ok: false, applied: true, fileSaved: false, templateSaved: tplRes ? !!tplRes.ok : null };
    }
    if (templateFailed) {
      showToast('已应用至当前版图（命中 ' + matchInfo.fileMatched + '/' + matchInfo.fileTotal + ' 层），但模板库写入失败');
      return { ok: false, applied: true, fileSaved: true, templateSaved: false };
    }

    if (matchInfo.fileMatched < matchInfo.fileTotal) {
      showToast(
        '已合并命中 ' + matchInfo.fileMatched + '/' + matchInfo.fileTotal + ' 层，其余层保持原设置' + skipNote
      );
    } else {
      showToast('已套用全部 ' + matchInfo.fileMatched + ' 层工艺规则' + skipNote, 'success');
    }
    return { ok: true, applied: true, fileSaved: true, templateSaved: tplRes ? !!tplRes.ok : null };
  },

  async handleImportRuleChat() {
    if (!this._scene || this.data.busy) return;
    let picked;
    try {
      picked = await chooseRuleFileFromChat();
    } catch (err) {
      showToast((err && err.message) || '选择规则文件失败');
      return;
    }
    if (!picked) return;

    if (picked.size > stackupRules.MAX_RULE_BYTES) {
      showToast('规则文件超过 512 KB，请勿误选 GDS 版图');
      return;
    }

    let text;
    try {
      text = await readRuleTextFile(picked.path);
    } catch (err) {
      showToast((err && err.message) || '读取规则文件失败');
      return;
    }

    let rule;
    try {
      rule = stackupRules.parseStackupRuleText(text, picked.name);
    } catch (err) {
      showToast((err && err.message) || '规则文件解析失败');
      return;
    }

    // 重复层定义存在参数冲突时绝不静默覆盖，明确列出冲突行与字段让用户决定
    if (rule.duplicateConflicts && rule.duplicateConflicts.length > 0) {
      const conflicts = rule.duplicateConflicts;
      const lines = conflicts.slice(0, 3).map((c) => {
        const rows = [c.firstRow, c.secondRow].filter(Boolean).join(' 与 ');
        return '• ' + c.key + (rows ? '（' + rows + '）' : '') + '：' + c.changedFields.join('、') + '不同';
      });
      if (conflicts.length > 3) lines.push('…等共 ' + conflicts.length + ' 处冲突');
      const ok = await confirmActionModal(
        '规则含重复冲突图层',
        '文件内存在冲突的重复层定义：\n' + lines.join('\n') + '\n\n继续导入将采用后一项定义，是否继续？',
        '用后一项',
        '取消导入'
      );
      if (!ok) return;
    }

    await this._applyRuleObject(rule, {
      saveAsTemplate: true,
      confirmLabel: '确认导入',
      skipIfSame: false,
    });
  },

  async handleApplyCustomRule(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    if (!id || !this._scene) return;
    const list = stackupUtil.listCustomRules();
    const rule = list.find((it) => it && String(it.id) === String(id));
    if (!rule) {
      showToast('未找到该规则模板');
      this.setData({ customRules: this._loadCustomRulesView() });
      return;
    }
    await this._applyRuleObject(rule, {
      saveAsTemplate: false,
      confirmLabel: '确认套用',
      skipIfSame: true,
    });
  },

  async handleDeleteCustomRule(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const name = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || '该规则';
    if (!id) return;
    const ok = await confirmActionModal(
      '删除已存规则模板',
      '确定从本机模板列表移除「' + name + '」？不会影响当前已打开版图的显示。',
      '确认删除',
      '取消'
    );
    if (!ok) return;
    const delRes = stackupUtil.deleteCustomRuleTemplate(id);
    this.setData({ customRules: this._loadCustomRulesView() });
    if (delRes && delRes.ok) {
      showToast('已移除规则模板');
    } else {
      showToast('删除模板失败，请重试');
    }
  },

  handleCopyRuleJson() {
    if (!this._stackup) return;
    if (typeof wx === 'undefined' || typeof wx.setClipboardData !== 'function') {
      showToast('当前环境不支持复制到剪贴板');
      return;
    }
    const json = stackupRules.exportStackupRuleJson(this._stackup, {
      name: this.data.activeRuleName || this.data.fileName || 'GDSView 3D 规则',
      fileName: this.data.fileName,
    });
    wx.setClipboardData({
      data: json,
      success: () => showToast('已复制规则 JSON，可保存为 .json 发微信导入', 'success'),
      fail: () => showToast('复制失败，请稍后重试'),
    });
  },

  handleOpenDrawer(e) {
    const name = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.drawer;
    if (!name) return;
    this.setData({ drawer: this.data.drawer === name ? 'none' : name });
  },

  handleCloseDrawer() {
    this.setData({ drawer: 'none' });
  },

  handleLayerToggleVisible(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (!this._stackup || !this._stackup.layers[idx]) return;
    const cur = this._stackup.layers[idx];
    this._patchLayerAt(idx, { visible: !cur.visible });
  },

  handleLayerStepZ(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const idx = Number(ds.idx);
    const delta = Number(ds.delta) || 0;
    if (!this._stackup || !this._stackup.layers[idx]) return;
    const cur = this._stackup.layers[idx];
    this._patchLayerAt(idx, { z0Um: cur.z0Um + delta });
  },

  handleLayerStepThick(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const idx = Number(ds.idx);
    const delta = Number(ds.delta) || 0;
    if (!this._stackup || !this._stackup.layers[idx]) return;
    const cur = this._stackup.layers[idx];
    this._patchLayerAt(idx, { thicknessUm: cur.thicknessUm + delta });
  },

  handleLayerCycleOpacity(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    if (!this._stackup || !this._stackup.layers[idx]) return;
    const cur = this._stackup.layers[idx];
    let nextOp = 0.96;
    if (cur.opacity > 0.8) nextOp = 0.55;
    else if (cur.opacity > 0.4) nextOp = 0.28;
    else nextOp = 0.96;
    this._patchLayerAt(idx, { opacity: nextOp });
  },

  _patchLayerAt(idx, patch) {
    const list = this._stackup.layers.slice();
    const target = list[idx];
    if (!target) return;
    list[idx] = stackupUtil.patchLayerEntry(target, patch);
    const updated = list[idx];
    const stillAssumed = list.some((it) => it && !!it.assumed);
    this._stackup = Object.assign({}, this._stackup, { layers: list, assumed: stillAssumed });
    if (this.data.isDemo) {
      if (typeof patch.z0Um === 'number' || typeof patch.thicknessUm === 'number' || typeof patch.role === 'string') {
        this._demoEditedKeys[target.key] = true;
      }
    } else {
      // 03：先合并同层尚未保存的字段与本次修改再写入，保留厚度、Z₀ 及其各自参考标记
      const pending = this._getPendingForCurrentFile();
      const prevPending = pending && pending.layerPatches && pending.layerPatches[target.key];
      const combinedPatch =
        prevPending && prevPending.patch
          ? Object.assign({}, prevPending.patch, patch)
          : Object.assign({}, patch);
      const patchMeta = {
        presetId: this._stackup.presetId,
        substrateVisible: this.data.showSubstrate,
        nextZ0Assumed: updated.z0Assumed,
        nextThickAssumed: updated.thickAssumed,
      };
      const savedOk = stackupUtil.saveLayerFieldPatch(this.data.fileKey, target.key, combinedPatch, patchMeta);
      if (!savedOk) {
        const p = this._ensurePendingUnsaved();
        p.layerPatches[target.key] = {
          patch: combinedPatch,
          nextZ0Assumed: updated.z0Assumed,
          nextThickAssumed: updated.thickAssumed,
        };
        this._notifySaveFailure('层叠修改保存失败，仅本次生效，可点击重试');
      } else {
        const cached = this._getTrustedRecordForCurrentFile();
        if (cached.hasTrusted) {
          this._setTrustedRecord(
            this.data.fileKey,
            applyLayerPatchToRecord(cached.record, target.key, combinedPatch, patchMeta)
          );
        } else {
          const st = stackupUtil.describeCustomProcessStateStrict(this.data.fileKey);
          if (st.ok) this._setTrustedRecord(this.data.fileKey, st.record);
        }
        if (pending) {
          const olderPendingCanOverwrite = !!(
            pending.presetId ||
            (pending.importedRule && pending.importedRule.layerMap && pending.importedRule.layerMap[target.key])
          );
          if (olderPendingCanOverwrite) {
            pending.layerPatches[target.key] = {
              patch: combinedPatch,
              nextZ0Assumed: updated.z0Assumed,
              nextThickAssumed: updated.thickAssumed,
            };
          } else if (pending.layerPatches && pending.layerPatches[target.key]) {
            delete pending.layerPatches[target.key];
          }
          if (!this._hasPendingUnsaved()) this._clearPendingUnsaved();
        }
      }
    }
    this.setData({ stackupLayers: list, stackupAssumed: stillAssumed });
    if (this._controller) {
      this._controller.updateStackupAndControls(this._stackup, this._collectControls());
    }
  },

  async handleRetrySaveStackup() {
    if (this.data.isDemo || !this.data.fileKey || !this._stackup) {
      this._clearPendingUnsaved();
      return;
    }
    // 01：没有待保存项时直接返回，绝不调用 saveLayerPrefs 把整个视图写回
    if (!this._hasPendingUnsaved()) {
      this._clearPendingUnsaved();
      return;
    }
    const p = this._getPendingForCurrentFile();
    if (!p) {
      this._clearPendingUnsaved();
      return;
    }

    let allOk = true;
    let cancelledReset = false;

    if (p.presetId) {
      const strictState = stackupUtil.describeCustomProcessStateStrict(this.data.fileKey);
      if (!strictState.ok) {
        this._lastSaveWarnAt = Date.now();
        showToast('无法读取原有设置，暂无法重试保存，请稍后重试');
        return;
      }
      if (strictState.hasCustom && !p.presetConfirmed) {
        const targetMeta = stackupUtil.getPresetMeta(p.presetId);
        const confirmed = await confirmActionModal(
          '切换工艺模板将重置已调参数',
          '当前文件' +
            this._formatCustomOverrideHint(strictState) +
            '。\n\n切换为「' +
            targetMeta.name +
            '」将重置全文件各层的工艺高度与厚度（保留显隐与透明度）。是否继续？',
          '确认切换',
          '取消'
        );
        if (!confirmed) {
          p.presetId = null;
          p.presetConfirmed = false;
          cancelledReset = true;
        } else {
          p.presetConfirmed = true;
        }
      }
      if (p.presetId) {
        const subVis = typeof p.substrateVisible === 'boolean' ? p.substrateVisible : this.data.showSubstrate;
        const ok = stackupUtil.savePresetSelection(this.data.fileKey, p.presetId, subVis);
        if (ok) {
          p.presetId = null;
          p.presetConfirmed = false;
          if (typeof p.substrateVisible === 'boolean') p.substrateVisible = null;
        } else {
          allOk = false;
        }
      }
    }

    if (allOk && p.importedRule) {
      const subVis = typeof p.substrateVisible === 'boolean' ? p.substrateVisible : this.data.showSubstrate;
      const res = stackupUtil.saveImportedRule(this.data.fileKey, p.importedRule, subVis);
      if (res.ok) {
        p.importedRule = null;
      } else {
        allOk = false;
      }
    }

    if (allOk && typeof p.substrateVisible === 'boolean') {
      const ok = stackupUtil.saveSubstrateVisible(this.data.fileKey, p.substrateVisible, this._stackup.presetId);
      if (ok) p.substrateVisible = null;
      else allOk = false;
    }

    if (allOk && p.layerPatches) {
      const ks = Object.keys(p.layerPatches);
      for (let i = 0; i < ks.length; i++) {
        const k = ks[i];
        const item = p.layerPatches[k];
        if (!item || !item.patch || Object.keys(item.patch).length === 0) {
          delete p.layerPatches[k];
          continue;
        }
        const ok = stackupUtil.saveLayerFieldPatch(this.data.fileKey, k, item.patch, {
          presetId: this._stackup.presetId,
          substrateVisible: this.data.showSubstrate,
          nextZ0Assumed: item.nextZ0Assumed,
          nextThickAssumed: item.nextThickAssumed,
        });
        if (ok) {
          delete p.layerPatches[k];
        } else {
          allOk = false;
          break;
        }
      }
    }

    if (allOk) {
      this._clearPendingUnsaved();
      // 05：保存成功后用真实落盘记录重新解析当前 Cell，保证预览、复制 JSON 与重开结果完全一致
      if (this._scene) {
        const refreshed = stackupUtil.applySavedPrefsStrict(this.data.fileKey, this._scene.layers, {
          fallbackPresetId: this._stackup.presetId || 'auto',
          catalogLayers: this._fileCatalogLayers,
        });
        if (refreshed.ok) {
          this._setTrustedRecord(this.data.fileKey, refreshed.record);
          const next = refreshed.stackup;
          this._stackup = next;
          const nextSubVis = !(next.substrate && next.substrate.visible === false);
          this.setData({
            presetId: next.presetId,
            showSubstrate: nextSubVis,
            stackupAssumed: !!next.assumed,
            stackupLayers: next.layers,
            substrateInfo: next.substrate,
            activeRuleId: next.ruleId || '',
            activeRuleName: next.ruleName || '',
            activeRuleFingerprint: next.ruleFingerprint || '',
            activeRuleSummary: this._buildRuleSummary(next),
          });
          if (this._controller) {
            this._controller.updateStackupAndControls(next, this._collectControls());
          }
        }
      }
      showToast(cancelledReset ? '已取消模板重置并保留原有设置' : '层叠设置已保存到本机', 'success');
    } else {
      this._lastSaveWarnAt = Date.now();
      showToast('本机存储仍不可用，保存失败，请稍后重试');
    }
  },

  // ---------- Cell 切换（大版图选单器件看 3D） ----------

  onCellSearchInput(e) {
    const q = String((e && e.detail && e.detail.value) || '').trim();
    const kw = q.toLowerCase();
    const all = this.data.allCells || [];
    this.setData({
      cellSearch: q,
      filteredCells: kw ? all.filter((c) => c.name.toLowerCase().indexOf(kw) >= 0) : all,
    });
  },

  async handleSwitchCell(e) {
    const cellName = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.cell;
    if (!cellName || cellName === this.data.activeCell) {
      this.setData({ drawer: 'none' });
      return;
    }
    if (!this._source || this._source.kind !== 'file' || !this._source.record) {
      this.setData({ drawer: 'none' });
      return;
    }
    this.setData({ drawer: 'none', busy: true, busyText: '切换单元 ' + cellName + '…' });
    try {
      await this._openFileRecord(this._source.record, cellName, true);
    } catch (err) {
      showToast('切换单元失败：' + ((err && err.message) || '未知错误'));
      this.setData({ busy: false, busyText: '' });
    }
  },

  // ---------- 导出高清 3D 示意图 ----------

  async handleExportImage() {
    if (!this._canvas || !this._controller) {
      showToast('画布尚未就绪');
      return;
    }
    if (typeof wx === 'undefined' || typeof wx.canvasToTempFilePath !== 'function') {
      showToast('当前环境不支持截图导出');
      return;
    }
    if (this.data.sourceIncomplete || this.data.renderTruncated) {
      const reasons = [];
      if (this.data.sourceIncompleteBanner) reasons.push('• ' + this.data.sourceIncompleteBanner);
      if (this.data.renderTruncatedBanner) reasons.push('• ' + this.data.renderTruncatedBanner);
      const ok = await confirmActionModal(
        '当前 3D 视图不完整',
        reasons.join('\n') + '\n\n导出的示意图可能缺少部分结构，请勿作为完整版图验收定稿。是否仍要保存？',
        '仍要存图',
        '取消'
      );
      if (!ok) return;
    }
    this._controller.renderNow();
    wx.canvasToTempFilePath({
      canvas: this._canvas,
      fileType: 'png',
      quality: 1,
      success: (res) => {
        const tempFilePath = res && res.tempFilePath;
        if (!tempFilePath) {
          showToast('导出失败，请重试');
          return;
        }
        wx.saveImageToPhotosAlbum({
          filePath: tempFilePath,
          success: () => showToast('3D 示意图已保存到相册', 'success'),
          fail: (err) => {
            const msg = (err && err.errMsg) || '';
            if (msg.indexOf('auth deny') >= 0 || msg.indexOf('authorize') >= 0) {
              wx.showModal({
                title: '需要相册权限',
                content: '请在小程序设置中允许保存图片到相册，以便导出高清 3D 示意图。',
                confirmText: '去设置',
                success: (m) => {
                  if (m && m.confirm && typeof wx.openSetting === 'function') {
                    wx.openSetting();
                  }
                },
              });
            } else {
              showToast('已取消或保存失败');
            }
          },
        });
      },
      fail: () => showToast('导出画布失败，请稍后重试'),
    });
  },
});
