/**
 * 本机版图库：文件放在小程序沙箱里，元数据存本地 storage
 *
 * 注意：模块顶层不能直接访问 wx.env —— 某些预览容器没有该对象，
 * 会在页面注册阶段抛异常。所有环境相关的东西都惰性获取。
 */

const STORAGE_KEY = 'gds_files_v2';
const VIEW_STATE_KEY = 'gds_view_state_v1';
const ANNOT_KEY = 'gds_annotations_v1';
const REGION_KEY = 'gds_regions_v1';
const ANNOT_ITEM_PREFIX = 'gds_annot_v2::';
const ANNOT_INDEX_KEY = 'gds_annot_keys_v2';
const REGION_ITEM_PREFIX = 'gds_region_v2::';
const REGION_INDEX_KEY = 'gds_region_keys_v2';
const PENDING_CLEANUP_KEY = 'gds_pending_cleanup_v1';
const DRC_CONFIG_KEY = 'gds_drc_config_v1';

function fs() {
  try {
    return wx.getFileSystemManager();
  } catch (e) {
    return null;
  }
}

function baseDir() {
  try {
    if (typeof wx !== 'undefined' && wx.env && wx.env.USER_DATA_PATH) {
      return wx.env.USER_DATA_PATH;
    }
  } catch (e) {
    // 环境不支持，走降级
  }
  return '';
}

function fileDir() {
  const base = baseDir();
  return base ? base + '/gds' : '';
}

function ensureDir() {
  const dir = fileDir();
  if (!dir) return '';
  const manager = fs();
  if (!manager) return '';
  try {
    manager.accessSync(dir);
    return dir;
  } catch (e) {
    try {
      manager.mkdirSync(dir, true);
      return dir;
    } catch (err) {
      return '';
    }
  }
}

function safeName(name) {
  return String(name || 'layout.gds')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 60);
}

function readIndex() {
  try {
    const raw = wx.getStorageSync(STORAGE_KEY);
    if (Array.isArray(raw)) return raw;
  } catch (e) {
    // 忽略
  }
  return [];
}

function writeIndex(list) {
  try {
    wx.setStorageSync(STORAGE_KEY, list);
    return true;
  } catch (e) {
    return false;
  }
}

function list() {
  return readIndex()
    .slice()
    .sort((a, b) => (b.lastOpenedAt || b.importedAt || 0) - (a.lastOpenedAt || a.importedAt || 0));
}

function readViewStates() {
  try {
    const raw = wx.getStorageSync(VIEW_STATE_KEY);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {}
  return {};
}

function getViewState(id) {
  if (!id) return null;
  const map = readViewStates();
  return map[String(id)] || null;
}

function saveViewState(id, state) {
  if (!id || !state) return false;
  const map = readViewStates();
  map[String(id)] = Object.assign({}, state, { updatedAt: Date.now() });
  const keys = Object.keys(map);
  if (keys.length > 20) {
    keys.sort((a, b) => (map[b].updatedAt || 0) - (map[a].updatedAt || 0));
    for (let i = 20; i < keys.length; i++) delete map[keys[i]];
  }
  try {
    wx.setStorageSync(VIEW_STATE_KEY, map);
    return true;
  } catch (e) {
    return false;
  }
}

function readAllAnnotations() {
  try {
    const raw = wx.getStorageSync(ANNOT_KEY);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {}
  return {};
}

function annotStoreKey(id, cell) {
  return String(id || '') + '::' + String(cell || '');
}

function readKeyList(indexKey) {
  try {
    const raw = wx.getStorageSync(indexKey);
    if (Array.isArray(raw)) return raw;
  } catch (e) {}
  return [];
}

function addToKeyList(indexKey, itemKey) {
  const list = readKeyList(indexKey);
  if (list.indexOf(itemKey) >= 0) return true;
  list.push(itemKey);
  try {
    wx.setStorageSync(indexKey, list);
    return true;
  } catch (e) {
    return false;
  }
}

function removeFromKeyList(indexKey, itemKey) {
  const list = readKeyList(indexKey);
  const idx = list.indexOf(itemKey);
  if (idx < 0) return;
  list.splice(idx, 1);
  try {
    wx.setStorageSync(indexKey, list);
  } catch (e) {}
}

function getAnnotations(id, cell) {
  if (!id) return { strokes: [], notes: [] };
  const key = annotStoreKey(id, cell);
  try {
    const v2 = wx.getStorageSync(ANNOT_ITEM_PREFIX + key);
    if (v2 && typeof v2 === 'object' && !Array.isArray(v2)) {
      return {
        strokes: Array.isArray(v2.strokes) ? v2.strokes : [],
        notes: Array.isArray(v2.notes) ? v2.notes : [],
      };
    }
  } catch (e) {}
  const map = readAllAnnotations();
  const entry = map[key];
  if (!entry || typeof entry !== 'object') return { strokes: [], notes: [] };
  return {
    strokes: Array.isArray(entry.strokes) ? entry.strokes : [],
    notes: Array.isArray(entry.notes) ? entry.notes : [],
  };
}

function saveAnnotations(id, cell, data) {
  if (!id) return false;
  const key = annotStoreKey(id, cell);
  const fullKey = ANNOT_ITEM_PREFIX + key;
  const strokes = data && Array.isArray(data.strokes) ? data.strokes : [];
  const notes = data && Array.isArray(data.notes) ? data.notes : [];
  try {
    if (!strokes.length && !notes.length) {
      if (typeof wx.removeStorageSync === 'function') {
        wx.removeStorageSync(fullKey);
      } else {
        wx.setStorageSync(fullKey, null);
      }
      removeFromKeyList(ANNOT_INDEX_KEY, key);
      // 同步清理旧版聚合键里可能残留的条目
      const legacy = readAllAnnotations();
      if (legacy[key]) {
        delete legacy[key];
        try { wx.setStorageSync(ANNOT_KEY, legacy); } catch (e) {}
      }
      return true;
    }
    const prevIndexed = readKeyList(ANNOT_INDEX_KEY).indexOf(key) >= 0;
    const prevVal = prevIndexed ? wx.getStorageSync(fullKey) : undefined;
    wx.setStorageSync(fullKey, { strokes, notes, updatedAt: Date.now() });
    if (!addToKeyList(ANNOT_INDEX_KEY, key)) {
      // 索引登记失败：回滚本次数据写入，防止产生删除文件时无法追踪的孤立标注
      try {
        if (prevIndexed && prevVal !== undefined) {
          wx.setStorageSync(fullKey, prevVal);
        } else if (typeof wx.removeStorageSync === 'function') {
          wx.removeStorageSync(fullKey);
        } else {
          wx.setStorageSync(fullKey, null);
        }
      } catch (rollbackErr) {}
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function readAllRegions() {
  try {
    const raw = wx.getStorageSync(REGION_KEY);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {}
  return {};
}

function getRegions(id, cell) {
  if (!id) return [];
  const key = annotStoreKey(id, cell);
  try {
    const v2 = wx.getStorageSync(REGION_ITEM_PREFIX + key);
    if (v2 && Array.isArray(v2.list)) return v2.list;
  } catch (e) {}
  const map = readAllRegions();
  const entry = map[key];
  if (!entry || !Array.isArray(entry.list)) return [];
  return entry.list;
}

function saveRegions(id, cell, list) {
  if (!id) return false;
  const key = annotStoreKey(id, cell);
  const fullKey = REGION_ITEM_PREFIX + key;
  const arr = Array.isArray(list) ? list : [];
  try {
    if (!arr.length) {
      if (typeof wx.removeStorageSync === 'function') {
        wx.removeStorageSync(fullKey);
      } else {
        wx.setStorageSync(fullKey, null);
      }
      removeFromKeyList(REGION_INDEX_KEY, key);
      const legacy = readAllRegions();
      if (legacy[key]) {
        delete legacy[key];
        try { wx.setStorageSync(REGION_KEY, legacy); } catch (e) {}
      }
      return true;
    }
    const prevIndexed = readKeyList(REGION_INDEX_KEY).indexOf(key) >= 0;
    const prevVal = prevIndexed ? wx.getStorageSync(fullKey) : undefined;
    wx.setStorageSync(fullKey, { list: arr, updatedAt: Date.now() });
    if (!addToKeyList(REGION_INDEX_KEY, key)) {
      try {
        if (prevIndexed && prevVal !== undefined) {
          wx.setStorageSync(fullKey, prevVal);
        } else if (typeof wx.removeStorageSync === 'function') {
          wx.removeStorageSync(fullKey);
        } else {
          wx.setStorageSync(fullKey, null);
        }
      } catch (rollbackErr) {}
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function getDrcConfig() {
  try {
    const raw = wx.getStorageSync(DRC_CONFIG_KEY);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {}
  return null;
}

function saveDrcConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  try {
    wx.setStorageSync(DRC_CONFIG_KEY, cfg);
    return true;
  } catch (e) {
    return false;
  }
}

function touchOpened(id) {
  if (!id) return;
  const arr = readIndex();
  for (let i = 0; i < arr.length; i++) {
    if (String(arr[i].id) === String(id)) {
      arr[i].lastOpenedAt = Date.now();
      writeIndex(arr);
      return;
    }
  }
}

function get(id) {
  const arr = readIndex();
  for (let i = 0; i < arr.length; i++) {
    if (String(arr[i].id) === String(id)) return arr[i];
  }
  return null;
}

function isNotFoundFileErr(err) {
  const msg = String((err && (err.errMsg || err.message)) || err || '').toLowerCase();
  return msg.indexOf('no such file') >= 0 || msg.indexOf('enoent') >= 0 || msg.indexOf('not exist') >= 0;
}

function readPendingCleanupIds() {
  return readKeyList(PENDING_CLEANUP_KEY);
}

function writePendingCleanupIds(ids) {
  try {
    if (!ids.length) {
      if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(PENDING_CLEANUP_KEY);
      else wx.setStorageSync(PENDING_CLEANUP_KEY, []);
    } else {
      wx.setStorageSync(PENDING_CLEANUP_KEY, ids);
    }
    return true;
  } catch (e) {
    return false;
  }
}

function updatePendingCleanupId(id, hasLeftover) {
  const sid = String(id);
  const cur = readPendingCleanupIds();
  const next = cur.filter((x) => String(x) !== sid);
  if (hasLeftover) next.push(sid);
  if (next.length !== cur.length || (hasLeftover && cur.indexOf(sid) < 0)) {
    writePendingCleanupIds(next);
  }
}

function cleanupFileAuxData(id) {
  const sid = String(id);
  const prefix = sid + '::';
  try {
    const map = readViewStates();
    if (map[sid]) {
      delete map[sid];
      wx.setStorageSync(VIEW_STATE_KEY, map);
    }
  } catch (e) {}

  let leftoverAnnotKeys = 0;
  let leftoverRegionKeys = 0;
  let cleanedCount = 0;

  try {
    const aKeys = readKeyList(ANNOT_INDEX_KEY);
    const keepA = [];
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i].indexOf(prefix) === 0) {
        let deleted = false;
        try {
          if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(ANNOT_ITEM_PREFIX + aKeys[i]);
          else wx.setStorageSync(ANNOT_ITEM_PREFIX + aKeys[i], null);
          deleted = true;
        } catch (e) {
          deleted = false;
        }
        if (deleted) {
          cleanedCount++;
        } else {
          // 清理失败的标注键继续保留在索引中，方便后续重试清理，不产生无法追踪的残留
          keepA.push(aKeys[i]);
          leftoverAnnotKeys++;
        }
      } else {
        keepA.push(aKeys[i]);
      }
    }
    if (keepA.length !== aKeys.length) wx.setStorageSync(ANNOT_INDEX_KEY, keepA);
  } catch (e) {
    leftoverAnnotKeys++;
  }
  try {
    const amap = readAllAnnotations();
    let changed = false;
    const keys = Object.keys(amap);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) {
        delete amap[keys[i]];
        changed = true;
        cleanedCount++;
      }
    }
    if (changed) wx.setStorageSync(ANNOT_KEY, amap);
  } catch (e) {
    leftoverAnnotKeys++;
  }

  try {
    const rKeys = readKeyList(REGION_INDEX_KEY);
    const keepR = [];
    for (let i = 0; i < rKeys.length; i++) {
      if (rKeys[i].indexOf(prefix) === 0) {
        let deleted = false;
        try {
          if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(REGION_ITEM_PREFIX + rKeys[i]);
          else wx.setStorageSync(REGION_ITEM_PREFIX + rKeys[i], null);
          deleted = true;
        } catch (e) {
          deleted = false;
        }
        if (deleted) {
          cleanedCount++;
        } else {
          keepR.push(rKeys[i]);
          leftoverRegionKeys++;
        }
      } else {
        keepR.push(rKeys[i]);
      }
    }
    if (keepR.length !== rKeys.length) wx.setStorageSync(REGION_INDEX_KEY, keepR);
  } catch (e) {
    leftoverRegionKeys++;
  }
  try {
    const rmap = readAllRegions();
    let changed = false;
    const keys = Object.keys(rmap);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) {
        delete rmap[keys[i]];
        changed = true;
        cleanedCount++;
      }
    }
    if (changed) wx.setStorageSync(REGION_KEY, rmap);
  } catch (e) {
    leftoverRegionKeys++;
  }

  const partialCleanup = leftoverAnnotKeys > 0 || leftoverRegionKeys > 0;
  updatePendingCleanupId(sid, partialCleanup);

  const leftoverParts = [];
  if (leftoverAnnotKeys > 0) leftoverParts.push(leftoverAnnotKeys + ' 组标注');
  if (leftoverRegionKeys > 0) leftoverParts.push(leftoverRegionKeys + ' 组书签');
  return {
    partialCleanup,
    leftoverAnnotKeys,
    leftoverRegionKeys,
    cleanedCount,
    cleanupMessage: partialCleanup ? '文件已删除，但仍有 ' + leftoverParts.join('、') + ' 清理失败并保留待清理记录' : '',
  };
}

function getPendingCleanupCount() {
  const ids = readPendingCleanupIds();
  if (!ids.length) return 0;
  const prefixes = ids.map((id) => String(id) + '::');
  const matchAny = (k) => {
    for (let i = 0; i < prefixes.length; i++) {
      if (k.indexOf(prefixes[i]) === 0) return true;
    }
    return false;
  };
  let count = 0;
  const aKeys = readKeyList(ANNOT_INDEX_KEY);
  for (let i = 0; i < aKeys.length; i++) {
    if (matchAny(aKeys[i])) count++;
  }
  const rKeys = readKeyList(REGION_INDEX_KEY);
  for (let i = 0; i < rKeys.length; i++) {
    if (matchAny(rKeys[i])) count++;
  }
  if (count === 0) {
    // 索引已无对应残留键时同步清零待清理列表
    writePendingCleanupIds([]);
  }
  return count;
}

function cleanupPendingAuxData() {
  const ids = readPendingCleanupIds();
  if (!ids.length) return { ok: true, cleanedCount: 0, remainingCount: 0 };
  let totalCleaned = 0;
  let totalLeftover = 0;
  for (let i = 0; i < ids.length; i++) {
    const res = cleanupFileAuxData(ids[i]);
    totalCleaned += res.cleanedCount;
    totalLeftover += res.leftoverAnnotKeys + res.leftoverRegionKeys;
  }
  return {
    ok: totalLeftover === 0,
    cleanedCount: totalCleaned,
    remainingCount: totalLeftover,
  };
}

function remove(id) {
  const arr = readIndex();
  const next = [];
  let target = null;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (String(item.id) === String(id)) {
      target = item;
    } else {
      next.push(item);
    }
  }
  if (!target) {
    // 即使主列表项此前已删，仍继续尝试清理该 ID 残留的标注、书签与索引，确保删除重试幂等且彻底
    const aux = cleanupFileAuxData(id);
    return Object.assign({ ok: true, alreadyGone: true, list: list() }, aux);
  }

  // 两阶段一致性删除：先写回新索引；若索引写失败则不动副本与书签，若删副本失败则回滚索引以允许重试
  if (!writeIndex(next)) {
    return { ok: false, error: '更新本机文件列表失败，文件与标注均未删除，请稍后重试。', list: list() };
  }

  if (target.persistent && target.path) {
    const manager = fs();
    if (manager) {
      try {
        manager.unlinkSync(target.path);
      } catch (e) {
        if (!isNotFoundFileErr(e)) {
          writeIndex(arr);
          return { ok: false, error: '本机文件副本删除失败，列表项已保留以便重试。', list: list() };
        }
      }
    }
  }

  const aux = cleanupFileAuxData(id);
  return Object.assign({ ok: true, list: list() }, aux);
}

function updateMeta(id, meta) {
  const arr = readIndex();
  for (let i = 0; i < arr.length; i++) {
    if (String(arr[i].id) === String(id)) {
      arr[i].meta = meta;
      writeIndex(arr);
      return arr[i];
    }
  }
  return null;
}

/**
 * 把选中的临时文件收进沙箱并登记
 * 无沙箱目录时退化成临时文件（本次会话可用），并标记 persistent:false
 */
function importFile(picked) {
  const id = 'f' + Date.now() + Math.floor(Math.random() * 1000);
  let dest = picked.path;
  let persistent = false;
  const dir = ensureDir();
  if (dir) {
    const manager = fs();
    if (manager) {
      try {
        const target = dir + '/' + id + '_' + safeName(picked.name);
        manager.copyFileSync(picked.path, target);
        dest = target;
        persistent = true;
      } catch (e) {
        dest = picked.path;
      }
    }
  }
  const record = {
    id,
    name: picked.name || 'layout.gds',
    size: picked.size || 0,
    path: dest,
    importedAt: Date.now(),
    persistent,
    saveFailed: false,
    meta: null,
  };
  const arr = readIndex();
  arr.push(record);
  if (!writeIndex(arr)) {
    // 索引持久化失败：清理刚刚生成的孤立副本，明确标记本次为临时预览
    if (persistent && dest && dest !== picked.path) {
      const manager = fs();
      if (manager) {
        try {
          manager.unlinkSync(dest);
        } catch (e) {
          // 忽略清理失败
        }
      }
    }
    record.persistent = false;
    record.saveFailed = true;
    record.path = picked.path;
  }
  return record;
}

/**
 * 从微信聊天记录选一个版图文件
 * @returns {Promise<{name:string,size:number,path:string}|null>}
 */
function chooseGdsFile() {
  return new Promise((resolve, reject) => {
    if (typeof wx === 'undefined' || typeof wx.chooseMessageFile !== 'function') {
      reject(new Error('当前环境不支持选择文件'));
      return;
    }
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      success: (res) => {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) {
          resolve(null);
          return;
        }
        resolve({
          name: f.name || 'layout.gds',
          size: f.size || 0,
          path: f.path,
        });
      },
      fail: (err) => {
        if (err && /cancel/i.test(err.errMsg || '')) {
          resolve(null);
          return;
        }
        reject(new Error((err && err.errMsg) || '选择文件失败'));
      },
    });
  });
}

const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB：规避 iOS 微信单次 NativeBuffer 体积上限
const MIN_CHUNK_SIZE = 256 * 1024;

function getFileSize(path, knownSize) {
  return new Promise((resolve) => {
    const fallback = knownSize > 0 ? knownSize : 0;
    const manager = fs();
    if (manager && typeof manager.stat === 'function') {
      manager.stat({
        path,
        success: (res) => {
          const s = res && res.stats && typeof res.stats.size === 'number' ? res.stats.size : 0;
          resolve(s > 0 ? s : fallback);
        },
        fail: () => {
          if (typeof wx !== 'undefined' && typeof wx.getFileInfo === 'function') {
            wx.getFileInfo({
              filePath: path,
              success: (r) => resolve(r && r.size > 0 ? r.size : fallback),
              fail: () => resolve(fallback),
            });
          } else {
            resolve(fallback);
          }
        },
      });
      return;
    }
    if (typeof wx !== 'undefined' && typeof wx.getFileInfo === 'function') {
      wx.getFileInfo({
        filePath: path,
        success: (r) => resolve(r && r.size > 0 ? r.size : fallback),
        fail: () => resolve(fallback),
      });
      return;
    }
    resolve(fallback);
  });
}

function readChunkOnce(manager, filePath, position, length) {
  return new Promise((resolve, reject) => {
    const req = {
      filePath,
      success: (res) => resolve(res.data),
      fail: (err) => reject(new Error((err && err.errMsg) || '读取文件失败')),
    };
    if (typeof position === 'number' && typeof length === 'number') {
      req.position = position;
      req.length = length;
    }
    manager.readFile(req);
  });
}

function isNativeBufferLimitErr(err) {
  const msg = String((err && err.message) || err || '');
  return /native buffer|size limit|exceed/i.test(msg);
}

function isEofRangeErr(err) {
  const msg = String((err && err.message) || err || '');
  return /out of range|invalid position|eof|offset/i.test(msg);
}

/**
 * 分块流式读取文件：单次跨原生桥接 <= 2MB（遇限自动再降块），彻底避免大文件在 iOS 微信触发
 * `readFile:fail convert native buffer parameter fail. native buffer exceed size limit`
 * @param {string} path 文件路径
 * @param {(u8: Uint8Array, loaded: number, total: number) => boolean|void} onChunk 返回 false 可提前终止读取
 * @param {{ size?: number, chunkSize?: number, onProgress?: (loaded: number, total: number) => void }} options
 */
async function readFileChunks(path, onChunk, options) {
  const manager = fs();
  if (!manager) {
    throw new Error('当前环境不支持读取文件');
  }
  const opts = options || {};
  let chunkSize = opts.chunkSize || DEFAULT_CHUNK_SIZE;
  const totalSize = await getFileSize(path, opts.size || 0);

  // 小文件（<= chunkSize）仍单次读取，零额外开销并兼容不支持 position 的环境
  if (totalSize > 0 && totalSize <= chunkSize) {
    try {
      const data = await readChunkOnce(manager, path);
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      onChunk(u8, u8.length, totalSize);
      if (opts.onProgress) opts.onProgress(u8.length, totalSize);
      return;
    } catch (err) {
      if (!isNativeBufferLimitErr(err)) throw err;
      chunkSize = Math.max(MIN_CHUNK_SIZE, Math.floor(chunkSize / 2));
    }
  }

  let pos = 0;
  let lastYield = Date.now();
  while (totalSize === 0 || pos < totalSize) {
    const reqLen = totalSize > 0 ? Math.min(chunkSize, totalSize - pos) : chunkSize;
    let data;
    try {
      data = await readChunkOnce(manager, path, pos, reqLen);
    } catch (err) {
      // 某些机型 NativeBuffer 限制更严格：自动减半块大小重试（2MB -> 1MB -> 512KB -> 256KB）
      if (isNativeBufferLimitErr(err) && chunkSize > MIN_CHUNK_SIZE) {
        chunkSize = Math.max(MIN_CHUNK_SIZE, Math.floor(chunkSize / 2));
        continue;
      }
      if (totalSize === 0 && pos > 0 && isEofRangeErr(err)) {
        break;
      }
      throw err;
    }

    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!u8.length) break;
    pos += u8.length;
    const keepGoing = onChunk(u8, pos, totalSize);
    if (opts.onProgress) opts.onProgress(pos, totalSize);
    if (keepGoing === false) break;
    if (totalSize === 0 && u8.length < reqLen) break;

    // 每隔 ~40ms 让出一帧，保证 iOS 加载进度文字正常刷新且不触发主线程卡顿
    const now = Date.now();
    if (now - lastYield >= 40) {
      lastYield = now;
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

/** 读取文件为 ArrayBuffer（大文件自动分块拼接，规避 NativeBuffer 上限） */
async function readAsArrayBuffer(path, knownSize) {
  const manager = fs();
  if (!manager) {
    throw new Error('当前环境不支持读取文件');
  }
  const totalSize = await getFileSize(path, knownSize || 0);
  if (totalSize > 0 && totalSize <= DEFAULT_CHUNK_SIZE) {
    try {
      return await readChunkOnce(manager, path);
    } catch (err) {
      if (!isNativeBufferLimitErr(err)) throw err;
    }
  }
  const parts = [];
  let total = 0;
  await readFileChunks(
    path,
    (u8) => {
      parts.push(u8);
      total += u8.length;
    },
    { size: totalSize }
  );
  if (parts.length === 1 && parts[0].byteOffset === 0 && parts[0].byteLength === parts[0].buffer.byteLength) {
    return parts[0].buffer;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    merged.set(parts[i], off);
    off += parts[i].length;
  }
  return merged.buffer;
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

module.exports = {
  list,
  get,
  remove,
  getPendingCleanupCount,
  cleanupPendingAuxData,
  updateMeta,
  touchOpened,
  getViewState,
  saveViewState,
  getAnnotations,
  saveAnnotations,
  getRegions,
  saveRegions,
  getDrcConfig,
  saveDrcConfig,
  importFile,
  chooseGdsFile,
  readFileChunks,
  readAsArrayBuffer,
  formatSize,
};
