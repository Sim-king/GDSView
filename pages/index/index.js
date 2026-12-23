const store = require('../../utils/store');
const gds = require('../../utils/gds');
const layersUtil = require('../../utils/layers');
const version = require('../../utils/version');
const changelog = require('../../utils/changelog');
const orientation = require('../../utils/orientation');

const MAX_VERTS = 10000000;

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return (
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes())
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function metaFromScene(scene) {
  const w = (scene.bbox.x1 - scene.bbox.x0) * scene.dbUnitUm;
  const h = (scene.bbox.y1 - scene.bbox.y0) * scene.dbUnitUm;
  return {
    polys: scene.stats.polys,
    totalPolys: scene.stats.totalPolys || scene.stats.polys,
    layers: scene.layers.length,
    cells: scene.cells,
    wUm: Math.round(w * 1000) / 1000,
    hUm: Math.round(h * 1000) / 1000,
    sampled: !!(scene.stats.sampled || scene.stats.truncated),
    incomplete: !!scene.incomplete,
  };
}

function detailText(widthUm, heightUm, layers, polys) {
  return [
    layersUtil.formatLength(widthUm || 0) + ' × ' + layersUtil.formatLength(heightUm || 0),
    (layers || 0) + ' 层',
    (polys || 0) + ' 图形',
  ].join(' · ');
}

/** 把版本数据转成页面直接可用的结构 */
function buildLogs(limit) {
  const all = changelog.getReleases();
  const list = limit > 0 ? all.slice(0, limit) : all;
  return list.map((rel) => ({
    version: 'v' + rel.version,
    date: rel.date ? rel.date.slice(5) : '',
    items: rel.items.map((it) => ({
      text: it.text,
      tag: it.tag,
      tagText: changelog.TAG_TEXT[it.tag] || '',
    })),
  }));
}

Page({
  data: {
    files: [],
    filteredFiles: [],
    searchQuery: '',
    totalSizeText: '',
    versionText: '',
    busy: false,
    busyText: '',
    notice: null,
    pendingCleanupCount: 0,
    isLandscape: false,
    logList: [],
    logAll: false,
    logMore: false,
  },

  onShow() {
    const m = orientation.readWindowMetrics();
    this.setData({ versionText: version.getVersionLabel(), isLandscape: !!m.sysLandscape });
    if (store.getPendingCleanupCount() > 0) {
      store.cleanupPendingAuxData();
    }
    this.refresh();
    this.syncChangelog();
  },

  onResize(res) {
    const m = orientation.readWindowMetrics(res);
    if (!!m.sysLandscape !== this.data.isLandscape) {
      this.setData({ isLandscape: !!m.sysLandscape });
    }
  },

  handleRetryCleanup() {
    const res = store.cleanupPendingAuxData();
    this.refresh();
    if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
      wx.showToast({
        title: res.remainingCount === 0 ? '残留标注与书签已清理' : '仍有 ' + res.remainingCount + ' 组清理失败，请稍后重试',
        icon: 'none',
      });
    }
  },

  /** 更新日志与新功能提醒：只在第一次进页面时算一次提醒 */
  syncChangelog() {
    if (!this.data.logList.length) {
      this.setData({ logList: buildLogs(2), logMore: changelog.getReleases().length > 2 });
    }
    if (this.data.notice) return;
    const n = changelog.getNotice(version.VERSION);
    if (!n) return;
    const f = n.features;
    this.setData({
      notice: {
        count: n.count,
        summary: f.length > 1 ? f[0] + ' 等' : f[0],
      },
    });
  },

  /** 点提醒条：展开全部日志并标记已读 */
  handleNotice() {
    changelog.markSeen(version.VERSION);
    this.setData({ notice: null, logAll: true, logList: buildLogs(0) });
  },

  /** 关掉提醒条 */
  handleNoticeClose() {
    changelog.markSeen(version.VERSION);
    this.setData({ notice: null });
  },

  toggleLog() {
    const open = !this.data.logAll;
    this.setData({ logAll: open, logList: buildLogs(open ? 0 : 2) });
  },

  handleOpenDiff() {
    if (this.data.busy) return;
    wx.navigateTo({ url: '/pages/diff/diff' });
  },

  handleOpen3D() {
    if (this.data.busy) return;
    wx.navigateTo({ url: '/subpackages/view3d/pages/view3d/view3d' });
  },

  refresh() {
    const raw = store.list();
    let totalBytes = 0;
    const files = raw.map((f, idx) => {
      totalBytes += Number(f.size) || 0;
      const item = {
        id: f.id,
        name: f.name,
        sizeText: store.formatSize(f.size),
        dateText: formatDate(f.lastOpenedAt || f.importedAt),
        detail: '尚未解析',
        sampled: false,
        incomplete: false,
        recent: idx === 0 && !!f.lastOpenedAt,
        temp: f.persistent === false,
      };
      if (f.meta) {
        item.detail = detailText(
          f.meta.wUm,
          f.meta.hUm,
          f.meta.layers,
          f.meta.totalPolys || f.meta.polys
        );
        item.sampled = !!f.meta.sampled;
        item.incomplete = !!f.meta.incomplete;
      }
      return item;
    });
    const q = String(this.data.searchQuery || '').trim().toLowerCase();
    const filteredFiles = q
      ? files.filter((it) => it.name.toLowerCase().indexOf(q) >= 0)
      : files;
    this.setData({
      files,
      filteredFiles,
      totalSizeText: totalBytes > 0 ? store.formatSize(totalBytes) : '',
      pendingCleanupCount: store.getPendingCleanupCount(),
    });
  },

  onSearchInput(e) {
    const q = (e && e.detail && e.detail.value) || '';
    const kw = q.trim().toLowerCase();
    const all = this.data.files || [];
    this.setData({
      searchQuery: q,
      filteredFiles: kw ? all.filter((it) => it.name.toLowerCase().indexOf(kw) >= 0) : all,
    });
  },

  clearSearch() {
    this.setData({
      searchQuery: '',
      filteredFiles: this.data.files || [],
    });
  },

  async parseLocal(record) {
    getApp().globalData.sceneCache = null;
    const saved = store.getViewState(record.id);
    let lastPct = -1;
    const scene = await gds.loadGdsStream(
      (onChunk) =>
        store.readFileChunks(record.path, onChunk, {
          size: record.size || 0,
          onProgress: (loaded, total) => {
            if (total > 2 * 1024 * 1024) {
              const pct = Math.min(99, Math.round((loaded / total) * 100));
              if (pct !== lastPct && (pct - lastPct >= 8 || pct >= 99)) {
                lastPct = pct;
                this.setData({ busyText: '读取解析 ' + pct + '%…' });
              }
            }
          },
        }),
      {
        maxVerts: MAX_VERTS,
        topCell: saved && saved.cell ? saved.cell : undefined,
        onBeforeFlatten: () => this.setData({ busyText: '构建版图视图…' }),
      }
    );
    layersUtil.assignColors(scene.layers);
    const meta = metaFromScene(scene);
    store.updateMeta(record.id, meta);
    return scene;
  },

  async handleImport() {
    if (this.data.busy) return;
    let picked;
    try {
      picked = await store.chooseGdsFile();
    } catch (error) {
      wx.showModal({ title: '导入失败', content: error.message, showCancel: false });
      return;
    }
    if (!picked) return;

    this.setData({ busy: true, busyText: '读取解析版图…' });
    await sleep(30);
    try {
      // 先释放上一份版图缓存，给 iOS 微信腾出峰值解析内存
      getApp().globalData.sceneCache = null;
      let lastPct = -1;
      const scene = await gds.loadGdsStream(
        (onChunk) =>
          store.readFileChunks(picked.path, onChunk, {
            size: picked.size || 0,
            onProgress: (loaded, total) => {
              if (total > 2 * 1024 * 1024) {
                const pct = Math.min(99, Math.round((loaded / total) * 100));
                if (pct !== lastPct && (pct - lastPct >= 8 || pct >= 99)) {
                  lastPct = pct;
                  this.setData({ busyText: '读取解析 ' + pct + '%…' });
                }
              }
            },
          }),
        {
          maxVerts: MAX_VERTS,
          onBeforeFlatten: () => this.setData({ busyText: '构建版图视图…' }),
        }
      );
      layersUtil.assignColors(scene.layers);
      const record = store.importFile(picked);
      if (!record.saveFailed) {
        store.updateMeta(record.id, metaFromScene(scene));
      }
      getApp().globalData.sceneCache = { id: record.id, name: record.name, scene };
      this.setData({ busy: false });
      this.refresh();
      if (record.saveFailed && typeof wx.showToast === 'function') {
        wx.showToast({ title: '本次已打开，保存列表失败', icon: 'none', duration: 2400 });
      }
      wx.navigateTo({ url: '/pages/viewer/viewer?id=' + record.id });
    } catch (error) {
      this.setData({ busy: false });
      wx.showModal({
        title: '导入失败',
        content: (error && error.message) || '未知错误',
        showCancel: false,
      });
    }
  },

  async handleOpen(e) {
    if (this.data.busy) return;
    const id = e.currentTarget.dataset.id;
    const cache = getApp().globalData.sceneCache;
    if (cache && String(cache.id) === String(id) && cache.scene) {
      wx.navigateTo({ url: '/pages/viewer/viewer?id=' + id });
      return;
    }
    const record = store.get(id);
    if (!record) {
      wx.showToast({ title: '文件不存在', icon: 'none' });
      this.refresh();
      return;
    }
    this.setData({ busy: true, busyText: '解析版图…' });
    await sleep(30);
    try {
      const scene = await this.parseLocal(record);
      getApp().globalData.sceneCache = { id: record.id, name: record.name, scene };
      this.setData({ busy: false });
      this.refresh();
      wx.navigateTo({ url: '/pages/viewer/viewer?id=' + record.id });
    } catch (error) {
      this.setData({ busy: false });
      wx.showModal({
        title: '打开失败',
        content: (error && error.message) || '未知错误',
        showCancel: false,
      });
    }
  },

  handleDelete(e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name;
    wx.showModal({
      title: '删除本机文件',
      content: '「' + name + '」会从这台手机删除，无法恢复。',
      confirmColor: '#d93025',
      success: (res) => {
        if (!res.confirm) return;
        const ret = store.remove(id);
        if (ret && ret.ok === false) {
          wx.showModal({
            title: '删除失败',
            content: ret.error || '删除未能完成，请重试。',
            showCancel: false,
          });
          this.refresh();
          return;
        }
        if (ret && ret.partialCleanup && ret.cleanupMessage) {
          wx.showToast({ title: ret.cleanupMessage, icon: 'none', duration: 3000 });
        }
        const cache = getApp().globalData.sceneCache;
        if (cache && String(cache.id) === String(id)) {
          getApp().globalData.sceneCache = null;
        }
        this.refresh();
      },
    });
  },

});
