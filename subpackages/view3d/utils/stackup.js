/**
 * 工艺层叠（Stackup）模型与文件级稀疏持久化管理
 *
 * 核心不变量：
 * 1) 模板默认高度/厚度/角色始终按「全文件稳定 Layer/Datatype 清单（catalogLayers）」计算，
 *    切换子 Cell 仅过滤当前显示图层，绝不会因局部层序变化而重算 Z₀ 或角色；
 * 2) 导入工艺规则按 Layer/Datatype 与已指定字段合并，绝不清空未出现在规则中的其他图层已保存参数；
 * 3) 本机自定义规则模板按规范化内容指纹（fingerprint）去重，同名不同内容自动分配唯一 ID 与后缀并存，
 *    绝不静默覆盖旧模板；
 * 4) 所有持久化写入接口均如实返回写入成功/失败状态，不向调用方掩盖存储失败。
 */

const { computeRuleFingerprint } = require('./stackup-rules');

const STORAGE_KEY = 'gds_view3d_stackup_v1';
const CUSTOM_RULES_KEY = 'gds_view3d_custom_rules_v1';
const MAX_CUSTOM_RULES = 12;

const PRESETS = [
  {
    id: 'auto',
    name: '自动阶梯（参考）',
    shortName: '自动',
    desc: '按全文件图层顺序等距堆叠的参考示意，可手动核对每层 Z₀ 与厚度',
    substrate: { name: '衬底 (Substrate)', thicknessUm: 1.2, color: '#94a3b8', opacity: 0.42 },
  },
  {
    id: 'soi',
    name: '硅光 SOI（参考）',
    shortName: '硅光',
    desc: 'SiO₂ 埋氧 + 波导/加热器/过孔/金属参考层叠（导入版图按层序假设，需按 PDK 核对）',
    substrate: { name: 'SiO₂ BOX 埋氧层', thicknessUm: 2.0, color: '#60a5fa', opacity: 0.28 },
  },
  {
    id: 'tfln',
    name: '薄膜铌酸锂（参考）',
    shortName: 'TFLN',
    desc: 'SiO₂ 下包层 + 铌酸锂脊波导 + 电极参考假设',
    substrate: { name: 'SiO₂ 下包层', thicknessUm: 2.0, color: '#818cf8', opacity: 0.28 },
  },
  {
    id: 'cmos',
    name: 'CMOS 多层（参考）',
    shortName: 'CMOS',
    desc: '硅衬底 + 有源/多晶硅 + 多层金属互连参考假设',
    substrate: { name: 'Si 衬底', thicknessUm: 1.5, color: '#64748b', opacity: 0.45 },
  },
];

const SOI_ASSUMED_ROLES = [
  { role: '参考 · Si 浅刻蚀', z0Um: 0.0, thicknessUm: 0.09, opacity: 0.86 },
  { role: '参考 · Si 波导', z0Um: 0.0, thicknessUm: 0.22, opacity: 0.96 },
  { role: '参考 · 加热器层', z0Um: 1.0, thicknessUm: 0.14, opacity: 0.95 },
  { role: '参考 · 过孔 Via1', z0Um: 1.14, thicknessUm: 0.36, opacity: 0.95 },
  { role: '参考 · 金属 M1', z0Um: 1.5, thicknessUm: 0.45, opacity: 0.96 },
  { role: '参考 · 过孔 Via2', z0Um: 1.95, thicknessUm: 0.35, opacity: 0.95 },
  { role: '参考 · 顶层焊盘', z0Um: 2.3, thicknessUm: 0.65, opacity: 0.98 },
];

const TFLN_ASSUMED_ROLES = [
  { role: '参考 · LN 薄板', z0Um: 0.0, thicknessUm: 0.30, opacity: 0.84 },
  { role: '参考 · LN 脊波导', z0Um: 0.30, thicknessUm: 0.30, opacity: 0.96 },
  { role: '参考 · 金属电极', z0Um: 0.70, thicknessUm: 0.55, opacity: 0.98 },
  { role: '参考 · 顶层焊盘', z0Um: 1.45, thicknessUm: 0.60, opacity: 0.96 },
];

const CMOS_ASSUMED_ROLES = [
  { role: '参考 · 有源区', z0Um: 0.0, thicknessUm: 0.18, opacity: 0.92 },
  { role: '参考 · 多晶硅', z0Um: 0.20, thicknessUm: 0.16, opacity: 0.95 },
  { role: '参考 · 接触孔', z0Um: 0.36, thicknessUm: 0.34, opacity: 0.92 },
  { role: '参考 · 金属 M1', z0Um: 0.70, thicknessUm: 0.32, opacity: 0.95 },
  { role: '参考 · 通孔 Via1', z0Um: 1.02, thicknessUm: 0.30, opacity: 0.90 },
  { role: '参考 · 金属 M2', z0Um: 1.32, thicknessUm: 0.42, opacity: 0.95 },
  { role: '参考 · 顶层金属', z0Um: 1.95, thicknessUm: 0.65, opacity: 0.98 },
];

function clamp(v, lo, hi) {
  if (!isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function getPresetMeta(presetId) {
  for (let i = 0; i < PRESETS.length; i++) {
    if (PRESETS[i].id === presetId) return PRESETS[i];
  }
  return PRESETS[0];
}

function layerKeyOf(L) {
  return (L && L.key) || ((L.layer | 0) + '/' + (L.datatype | 0));
}

function buildCatalogIndexMap(layers, catalogLayers) {
  const seen = Object.create(null);
  const all = [];
  const pushList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      if (!it) continue;
      const layer = it.layer | 0;
      const datatype = it.datatype | 0;
      const key = it.key || (layer + '/' + datatype);
      if (seen[key]) continue;
      seen[key] = true;
      all.push({ key, layer, datatype });
    }
  };
  pushList(catalogLayers);
  pushList(layers);
  all.sort((a, b) => a.layer - b.layer || a.datatype - b.datatype);

  const indexMap = Object.create(null);
  for (let i = 0; i < all.length; i++) {
    indexMap[all[i].key] = i;
  }
  return indexMap;
}

/**
 * 统计规则在全文件图层目录和当前 Cell 中的命中数量
 */
function countRuleMatches(catalogLayers, currentLayers, ruleLayerMap) {
  const map = ruleLayerMap || {};
  const catalogIndex = buildCatalogIndexMap(currentLayers, catalogLayers);
  const catalogKeys = Object.keys(catalogIndex);
  let fileMatched = 0;
  for (let i = 0; i < catalogKeys.length; i++) {
    if (map[catalogKeys[i]]) fileMatched++;
  }
  const curList = Array.isArray(currentLayers) ? currentLayers : [];
  let cellMatched = 0;
  for (let i = 0; i < curList.length; i++) {
    if (map[layerKeyOf(curList[i])]) cellMatched++;
  }
  return {
    fileTotal: catalogKeys.length,
    fileMatched,
    cellTotal: curList.length,
    cellMatched,
  };
}

function isProcessGeometryPatch(patch) {
  if (!patch || typeof patch !== 'object') return false;
  return (
    typeof patch.z0Um === 'number' ||
    typeof patch.thicknessUm === 'number' ||
    (typeof patch.role === 'string' && patch.role.trim().length > 0)
  );
}

/**
 * 为一组解析后的 scene.layers 生成工艺层叠表
 */
function buildStackup(layers, presetId, opts) {
  const list = Array.isArray(layers) ? layers : [];
  const basePresetId = presetId === 'custom_rule' ? ((opts && opts.basePresetId) || 'auto') : (presetId || 'auto');
  const preset = getPresetMeta(basePresetId);
  const explicitMap = opts && opts.layerMap ? opts.layerMap : null;
  const matchKeysArr = opts && Array.isArray(opts.matchCountKeys) ? opts.matchCountKeys : null;
  const matchKeySet = matchKeysArr ? Object.create(null) : null;
  if (matchKeySet) {
    for (let i = 0; i < matchKeysArr.length; i++) matchKeySet[matchKeysArr[i]] = true;
  }
  const catalogIndex = buildCatalogIndexMap(list, opts && opts.catalogLayers);
  const items = [];
  let matchedExplicitCount = 0;

  for (let i = 0; i < list.length; i++) {
    const L = list[i];
    const key = layerKeyOf(L);
    const label = L.label || ('L' + (L.layer | 0) + '/' + (L.datatype | 0));
    const slotIdx = typeof catalogIndex[key] === 'number' ? catalogIndex[key] : i;

    let color = L.color || '#2563eb';
    let role = '参考 · 阶梯层 #' + (slotIdx + 1);
    let z0Um = round3(slotIdx * 0.42);
    let thicknessUm = 0.28;
    let opacity = 0.94;
    let visible = L.visible !== false;
    let z0Assumed = true;
    let thickAssumed = true;
    let assumed = true;

    // 先算出底层参考模板值（供未命中层或部分字段缺失的层回落）
    if (preset.id === 'soi') {
      const spec = SOI_ASSUMED_ROLES[slotIdx];
      if (spec) {
        role = spec.role;
        z0Um = spec.z0Um;
        thicknessUm = spec.thicknessUm;
        opacity = spec.opacity;
      } else {
        const extra = slotIdx - SOI_ASSUMED_ROLES.length + 1;
        role = '参考 · 扩展层 #' + extra;
        z0Um = round3(2.95 + extra * 0.75);
        thicknessUm = 0.5;
        opacity = 0.95;
      }
    } else if (preset.id === 'tfln') {
      const spec = TFLN_ASSUMED_ROLES[slotIdx];
      if (spec) {
        role = spec.role;
        z0Um = spec.z0Um;
        thicknessUm = spec.thicknessUm;
        opacity = spec.opacity;
      } else {
        const extra = slotIdx - TFLN_ASSUMED_ROLES.length + 1;
        role = '参考 · 上层 #' + extra;
        z0Um = round3(1.45 + extra * 0.75);
        thicknessUm = 0.45;
        opacity = 0.94;
      }
    } else if (preset.id === 'cmos') {
      const spec = CMOS_ASSUMED_ROLES[slotIdx];
      if (spec) {
        role = spec.role;
        z0Um = spec.z0Um;
        thicknessUm = spec.thicknessUm;
        opacity = spec.opacity;
      } else {
        const extra = slotIdx - CMOS_ASSUMED_ROLES.length + 1;
        role = '参考 · 高层金属 #' + extra;
        z0Um = round3(1.95 + extra * 0.95);
        thicknessUm = 0.65;
        opacity = 0.96;
      }
    }

    const explicit = explicitMap && explicitMap[key];
    if (explicit) {
      if (!matchKeySet || matchKeySet[key]) matchedExplicitCount++;
      if (explicit.role || explicit.name) role = explicit.role || explicit.name;
      const hasZ0 = typeof explicit.z0Um === 'number';
      const hasThick = typeof explicit.thicknessUm === 'number';
      if (hasZ0) z0Um = round3(clamp(explicit.z0Um, -50, 200));
      if (hasThick) thicknessUm = round3(clamp(explicit.thicknessUm, 0.02, 50));
      if (typeof explicit.opacity === 'number') opacity = round3(clamp(explicit.opacity, 0.12, 1));
      if (explicit.color && /^#[0-9a-fA-F]{6}$/.test(explicit.color)) color = explicit.color;
      if (typeof explicit.visible === 'boolean') visible = explicit.visible;

      // 字段级参考标记：任一几何字段为参考，整层即为参考
      if (typeof explicit.z0Assumed === 'boolean') {
        z0Assumed = explicit.z0Assumed;
      } else {
        z0Assumed = hasZ0 ? explicit.assumed === true : true;
      }
      if (typeof explicit.thickAssumed === 'boolean') {
        thickAssumed = explicit.thickAssumed;
      } else {
        thickAssumed = hasThick ? explicit.assumed === true : true;
      }
      assumed = !!(z0Assumed || thickAssumed);
    }

    items.push({
      key,
      layer: L.layer | 0,
      datatype: L.datatype | 0,
      label,
      role,
      color,
      z0Um,
      thicknessUm,
      opacity,
      visible,
      z0Assumed,
      thickAssumed,
      assumed,
      catalogOrder: slotIdx,
      order: i,
      count: L.count || 0,
      totalCount: L.totalCount || L.count || 0,
    });
  }

  const substrate = Object.assign({ visible: true }, preset.substrate);
  if (opts && opts.substrateOverride && typeof opts.substrateOverride === 'object') {
    Object.assign(substrate, opts.substrateOverride);
  }

  return {
    presetId: presetId === 'custom_rule' ? 'custom_rule' : preset.id,
    basePresetId: preset.id,
    ruleId: (opts && opts.ruleId) || '',
    ruleName: (opts && opts.ruleName) || '',
    ruleFingerprint: (opts && opts.ruleFingerprint) || '',
    ruleMatchedCount: matchedExplicitCount,
    assumed: items.some((it) => !!it.assumed),
    substrate,
    layers: items,
  };
}

function patchLayerEntry(entry, patch) {
  if (!entry || !patch) return entry;
  const next = Object.assign({}, entry);
  let z0Assumed = typeof entry.z0Assumed === 'boolean' ? entry.z0Assumed : !!entry.assumed;
  let thickAssumed = typeof entry.thickAssumed === 'boolean' ? entry.thickAssumed : !!entry.assumed;

  const hasZ0Patch = typeof patch.z0Um === 'number';
  const hasThickPatch = typeof patch.thicknessUm === 'number';
  const hasRolePatch = typeof patch.role === 'string' && patch.role.trim().length > 0;

  if (hasZ0Patch) next.z0Um = round3(clamp(patch.z0Um, -50, 200));
  if (hasThickPatch) next.thicknessUm = round3(clamp(patch.thicknessUm, 0.02, 50));
  if (typeof patch.opacity === 'number') next.opacity = round3(clamp(patch.opacity, 0.12, 1));
  if (typeof patch.visible === 'boolean') next.visible = patch.visible;
  if (hasRolePatch) next.role = patch.role.trim().slice(0, 24);
  if (typeof patch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.color)) next.color = patch.color;

  // 严格单字段语义：改 Z₀ 仅解除 z0Assumed，改厚度仅解除 thickAssumed，绝不隐式确认另一未编辑字段
  if (typeof patch.z0Assumed === 'boolean') {
    z0Assumed = patch.z0Assumed;
  } else if (hasZ0Patch) {
    z0Assumed = false;
  }

  if (typeof patch.thickAssumed === 'boolean') {
    thickAssumed = patch.thickAssumed;
  } else if (hasThickPatch) {
    thickAssumed = false;
  }

  if (typeof patch.assumed === 'boolean' && typeof patch.z0Assumed !== 'boolean' && typeof patch.thickAssumed !== 'boolean') {
    if (patch.assumed === true) {
      z0Assumed = true;
      thickAssumed = true;
    } else if (entry.z0Assumed === true && entry.thickAssumed === true) {
      z0Assumed = false;
      thickAssumed = false;
    }
  }

  next.z0Assumed = !!z0Assumed;
  next.thickAssumed = !!thickAssumed;
  next.assumed = !!(next.z0Assumed || next.thickAssumed);
  return next;
}

function computeLayerTransform(entry, metrics, controls) {
  const m = metrics || {};
  const c = controls || {};
  const umToScene = m.umToScene > 0 ? m.umToScene : 1;
  const baseExag = m.defaultZExaggeration > 0 ? m.defaultZExaggeration : 1;
  const zScale = clamp(typeof c.zScale === 'number' ? c.zScale : 1, 0.2, 100);
  const explode = clamp(typeof c.explode === 'number' ? c.explode : 0, 0, 1);
  const explodeStep = m.explodeStepScene > 0 ? m.explodeStepScene : 6;

  const effScale = umToScene * baseExag * zScale;
  const order = typeof entry.order === 'number' ? entry.order : 0;
  const z0Um = typeof entry.z0Um === 'number' ? entry.z0Um : 0;
  const thickUm = Math.max(0.02, typeof entry.thicknessUm === 'number' ? entry.thicknessUm : 0.25);

  const yPos = z0Um * effScale + order * explode * explodeStep;
  const yHeight = Math.max(0.05, thickUm * effScale);
  return {
    yPos,
    yHeight,
    yTop: yPos + yHeight,
  };
}

/**
 * 严格读取文件级偏好存储：
 * - 首次使用（undefined / null / ''）：{ ok: true, value: {}, empty: true, error: '' }
 * - 读取异常或格式损坏（非 plain object）：{ ok: false, value: null, empty: false, error: 'read_error' | 'corrupt_data' | 'no_storage' }
 * 所有写入路径必须先检验 ok === true，防止读失败后拿空集合整表回写覆盖其他文件设置。
 */
function readSavedPrefsStrict() {
  if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
    return { ok: false, value: null, empty: false, error: 'no_storage' };
  }
  let raw;
  try {
    raw = wx.getStorageSync(STORAGE_KEY);
  } catch (e) {
    return { ok: false, value: null, empty: false, error: 'read_error' };
  }
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: {}, empty: true, error: '' };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, value: raw, empty: false, error: '' };
  }
  return { ok: false, value: null, empty: false, error: 'corrupt_data' };
}

function readSavedPrefs() {
  const res = readSavedPrefsStrict();
  return res.ok && res.value ? res.value : {};
}

function writeSavedPrefs(all) {
  try {
    if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function') return false;
    const keys = Object.keys(all);
    if (keys.length > 20) {
      keys.sort((a, b) => (all[b].updatedAt || 0) - (all[a].updatedAt || 0));
      for (let i = 20; i < keys.length; i++) delete all[keys[i]];
    }
    wx.setStorageSync(STORAGE_KEY, all);
    return true;
  } catch (e) {
    return false;
  }
}

function extractLayerMap(savedEntry) {
  const map = Object.create(null);
  if (!savedEntry || typeof savedEntry !== 'object') return map;
  if (savedEntry.layerMap && typeof savedEntry.layerMap === 'object') {
    const keys = Object.keys(savedEntry.layerMap);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (savedEntry.layerMap[k]) map[k] = Object.assign({}, savedEntry.layerMap[k]);
    }
  }
  if (Array.isArray(savedEntry.layers)) {
    for (let i = 0; i < savedEntry.layers.length; i++) {
      const it = savedEntry.layers[i];
      if (it && it.key && !map[it.key]) map[it.key] = Object.assign({}, it);
    }
  }
  return map;
}

function describeCustomProcessStateFromRecord(saved) {
  if (!saved || typeof saved !== 'object') {
    return {
      hasCustom: false,
      customKeys: [],
      ruleId: '',
      ruleName: '',
      ruleFingerprint: '',
      ruleLayerKeys: [],
    };
  }
  const map = extractLayerMap(saved);
  const keys = Object.keys(map);
  const customKeys = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (isProcessGeometryPatch(map[k])) customKeys.push(k);
  }
  const imp = saved.importedRule ? saved.importedRule : null;
  const ruleName = imp && imp.name ? String(imp.name) : '';
  const ruleId = imp && imp.id ? String(imp.id) : '';
  const ruleFingerprint = imp && imp.fingerprint ? String(imp.fingerprint) : '';
  const ruleLayerKeys = imp && imp.layerMap ? Object.keys(imp.layerMap) : [];
  return {
    hasCustom: customKeys.length > 0 || !!ruleName,
    customKeys,
    ruleId,
    ruleName,
    ruleFingerprint,
    ruleLayerKeys,
  };
}

/**
 * 严格单次读取并推导自定义工艺状态：区分首次使用、已有记录、读取失败与数据损坏
 */
function describeCustomProcessStateStrict(fileKey) {
  if (!fileKey) {
    return Object.assign(
      { ok: true, error: '', empty: true, record: null },
      describeCustomProcessStateFromRecord(null)
    );
  }
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) {
    return Object.assign(
      { ok: false, error: readRes.error, empty: false, record: null },
      describeCustomProcessStateFromRecord(null)
    );
  }
  const saved = readRes.value[String(fileKey)] || null;
  return Object.assign(
    { ok: true, error: '', empty: !saved, record: saved },
    describeCustomProcessStateFromRecord(saved)
  );
}

function getSavedCustomGeometryLayers(fileKey) {
  const st = describeCustomProcessStateStrict(fileKey);
  return st.ok ? st.customKeys : [];
}

function describeCustomProcessState(fileKey) {
  const st = describeCustomProcessStateStrict(fileKey);
  return {
    hasCustom: st.hasCustom,
    customKeys: st.customKeys,
    ruleId: st.ruleId,
    ruleName: st.ruleName,
    ruleFingerprint: st.ruleFingerprint,
    ruleLayerKeys: st.ruleLayerKeys,
  };
}

function findRuleOverwriteKeysFromState(state, incomingRuleLayerMap) {
  const incoming = incomingRuleLayerMap || {};
  const st = state || {};
  const seen = Object.create(null);
  const out = [];
  const checkKey = (k) => {
    if (!seen[k] && incoming[k]) {
      seen[k] = true;
      out.push(k);
    }
  };
  const customKeys = st.customKeys || [];
  const ruleLayerKeys = st.ruleLayerKeys || [];
  for (let i = 0; i < customKeys.length; i++) checkKey(customKeys[i]);
  for (let i = 0; i < ruleLayerKeys.length; i++) checkKey(ruleLayerKeys[i]);
  return out;
}

/**
 * 严格单次读取并计算导入规则时实际会被覆盖的已有自定义图层
 */
function findRuleOverwriteKeysStrict(fileKey, incomingRuleLayerMap) {
  const st = describeCustomProcessStateStrict(fileKey);
  if (!st.ok) {
    return { ok: false, error: st.error, record: null, state: st, overwriteKeys: [] };
  }
  return {
    ok: true,
    error: '',
    record: st.record,
    state: st,
    overwriteKeys: findRuleOverwriteKeysFromState(st, incomingRuleLayerMap),
  };
}

/**
 * 找出导入新规则时实际会被覆盖的已有自定义图层（只报告交集）
 */
function findRuleOverwriteKeys(fileKey, incomingRuleLayerMap) {
  const res = findRuleOverwriteKeysStrict(fileKey, incomingRuleLayerMap);
  return res.ok ? res.overwriteKeys : [];
}

function saveLayerFieldPatch(fileKey, layerKey, patch, meta) {
  if (!fileKey || !layerKey || !patch) return false;
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) return false;
  const all = readRes.value;
  const fk = String(fileKey);
  const prev = all[fk] || {};
  const map = extractLayerMap(prev);
  const cur = map[layerKey] ? Object.assign({}, map[layerKey]) : {};
  const m = meta || {};

  const hasZ0 = typeof patch.z0Um === 'number';
  const hasThick = typeof patch.thicknessUm === 'number';
  if (hasZ0) cur.z0Um = round3(clamp(patch.z0Um, -50, 200));
  if (hasThick) cur.thicknessUm = round3(clamp(patch.thicknessUm, 0.02, 50));
  if (typeof patch.opacity === 'number') cur.opacity = round3(clamp(patch.opacity, 0.12, 1));
  if (typeof patch.visible === 'boolean') cur.visible = patch.visible;
  if (typeof patch.role === 'string' && patch.role.trim()) cur.role = patch.role.trim().slice(0, 24);
  if (typeof patch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.color)) cur.color = patch.color;

  // 严格按本次修改的字段写入对应字段级参考标记，绝不顺带确认另一未改字段
  delete cur.assumed;
  if (hasZ0) {
    cur.z0Assumed = typeof m.nextZ0Assumed === 'boolean' ? m.nextZ0Assumed : false;
  }
  if (hasThick) {
    cur.thickAssumed = typeof m.nextThickAssumed === 'boolean' ? m.nextThickAssumed : false;
  }

  map[layerKey] = cur;
  all[fk] = {
    presetId: m.presetId || prev.presetId || 'auto',
    basePresetId: prev.basePresetId || (prev.presetId && prev.presetId !== 'custom_rule' ? prev.presetId : 'auto'),
    substrateVisible:
      typeof m.substrateVisible === 'boolean'
        ? m.substrateVisible
        : typeof prev.substrateVisible === 'boolean'
          ? prev.substrateVisible
          : true,
    importedRule: prev.importedRule || null,
    layerMap: map,
    updatedAt: Date.now(),
  };
  return writeSavedPrefs(all);
}

function saveSubstrateVisible(fileKey, visible, presetId) {
  if (!fileKey) return false;
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) return false;
  const all = readRes.value;
  const fk = String(fileKey);
  const prev = all[fk] || {};
  all[fk] = {
    presetId: presetId || prev.presetId || 'auto',
    basePresetId: prev.basePresetId || (prev.presetId && prev.presetId !== 'custom_rule' ? prev.presetId : 'auto'),
    substrateVisible: !!visible,
    importedRule: prev.importedRule || null,
    layerMap: extractLayerMap(prev),
    updatedAt: Date.now(),
  };
  return writeSavedPrefs(all);
}

function savePresetSelection(fileKey, presetId, substrateVisible) {
  if (!fileKey) return false;
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) return false;
  const all = readRes.value;
  const fk = String(fileKey);
  const prev = all[fk] || {};
  const oldMap = extractLayerMap(prev);
  const nextMap = Object.create(null);
  const keys = Object.keys(oldMap);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const item = oldMap[k];
    const kept = {};
    if (typeof item.visible === 'boolean') kept.visible = item.visible;
    if (typeof item.opacity === 'number') kept.opacity = item.opacity;
    if (Object.keys(kept).length > 0) nextMap[k] = kept;
  }
  all[fk] = {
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
  return writeSavedPrefs(all);
}

/**
 * 按 Layer/Datatype 与已指定字段合并新规则到文件记录：
 * - 未出现在新规则中的图层（无论是手动修改还是旧规则定义）原封不动保留！
 * - 出现在新规则中的图层仅更新新规则显式指定的字段，未指定显示属性时保留旧显隐/透明度。
 */
function buildMergedImportedRecord(prev, rule, substrateVisible) {
  const prevEntry = prev || {};
  const prevRule = prevEntry.importedRule || null;
  const prevRuleMap = (prevRule && prevRule.layerMap) || {};
  const prevManualMap = extractLayerMap(prevEntry);

  const mergedRuleMap = Object.create(null);
  const prevRuleKeys = Object.keys(prevRuleMap);
  for (let i = 0; i < prevRuleKeys.length; i++) {
    const k = prevRuleKeys[i];
    mergedRuleMap[k] = Object.assign({}, prevRuleMap[k]);
  }

  const nextManualMap = Object.create(null);
  const prevManualKeys = Object.keys(prevManualMap);
  for (let i = 0; i < prevManualKeys.length; i++) {
    const k = prevManualKeys[i];
    nextManualMap[k] = Object.assign({}, prevManualMap[k]);
  }

  const incomingMap = rule.layerMap || {};
  const incomingKeys = Object.keys(incomingMap);
  for (let i = 0; i < incomingKeys.length; i++) {
    const k = incomingKeys[i];
    const inc = incomingMap[k];
    const oldRuleItem = mergedRuleMap[k] || {};
    const oldManual = nextManualMap[k] || {};

    // 按字段合并进规则表：保留旧规则/旧手调的另一项及其独立参考状态
    const mergedItem = Object.assign({}, oldRuleItem);
    let z0Assumed =
      typeof oldRuleItem.z0Assumed === 'boolean'
        ? oldRuleItem.z0Assumed
        : typeof oldRuleItem.z0Um === 'number'
          ? oldRuleItem.assumed === true
          : true;
    let thickAssumed =
      typeof oldRuleItem.thickAssumed === 'boolean'
        ? oldRuleItem.thickAssumed
        : typeof oldRuleItem.thicknessUm === 'number'
          ? oldRuleItem.assumed === true
          : true;

    if (typeof oldManual.z0Um === 'number') {
      mergedItem.z0Um = oldManual.z0Um;
      z0Assumed = typeof oldManual.z0Assumed === 'boolean' ? oldManual.z0Assumed : false;
    }
    if (typeof oldManual.thicknessUm === 'number') {
      mergedItem.thicknessUm = oldManual.thicknessUm;
      thickAssumed = typeof oldManual.thickAssumed === 'boolean' ? oldManual.thickAssumed : false;
    }

    const incHasZ0 = typeof inc.z0Um === 'number';
    const incHasThick = typeof inc.thicknessUm === 'number';
    if (incHasZ0) {
      mergedItem.z0Um = inc.z0Um;
      z0Assumed = typeof inc.z0Assumed === 'boolean' ? inc.z0Assumed : inc.assumed === true;
    }
    if (incHasThick) {
      mergedItem.thicknessUm = inc.thicknessUm;
      thickAssumed = typeof inc.thickAssumed === 'boolean' ? inc.thickAssumed : inc.assumed === true;
    }
    if (inc.role) mergedItem.role = inc.role;
    if (typeof inc.opacity === 'number') mergedItem.opacity = inc.opacity;
    if (inc.color) mergedItem.color = inc.color;
    if (typeof inc.visible === 'boolean') mergedItem.visible = inc.visible;

    mergedItem.z0Assumed = typeof mergedItem.z0Um === 'number' ? !!z0Assumed : true;
    mergedItem.thickAssumed = typeof mergedItem.thicknessUm === 'number' ? !!thickAssumed : true;
    mergedItem.assumed = !!(mergedItem.z0Assumed || mergedItem.thickAssumed);
    mergedItem.key = k;
    mergedRuleMap[k] = mergedItem;

    // 清理已被新规则覆盖的手调字段及整层 assumed，避免旧手调 Z₀ 抹掉新导入厚度的显式 assumed=true
    if (nextManualMap[k]) {
      const m = Object.assign({}, nextManualMap[k]);
      delete m.assumed;
      if (incHasZ0) {
        delete m.z0Um;
        delete m.z0Assumed;
      }
      if (incHasThick) {
        delete m.thicknessUm;
        delete m.thickAssumed;
      }
      if (inc.role) delete m.role;
      if (typeof inc.opacity === 'number') delete m.opacity;
      if (inc.color) delete m.color;
      if (typeof inc.visible === 'boolean') delete m.visible;
      // 未被新规则覆盖的手调字段若仍在，保留其自身字段与字段级参考位
      if (typeof m.z0Um !== 'number') delete m.z0Assumed;
      if (typeof m.thicknessUm !== 'number') delete m.thickAssumed;
      if (Object.keys(m).length > 0) nextManualMap[k] = m;
      else delete nextManualMap[k];
    }
  }

  const mergedSubstrate = rule.substrate
    ? Object.assign({}, (prevRule && prevRule.substrate) || {}, rule.substrate)
    : (prevRule && prevRule.substrate) || null;

  const ruleSubVis =
    rule.substrate && typeof rule.substrate.visible === 'boolean'
      ? rule.substrate.visible
      : typeof substrateVisible === 'boolean'
        ? substrateVisible
        : typeof prevEntry.substrateVisible === 'boolean'
          ? prevEntry.substrateVisible
          : true;

  const basePresetId =
    prevEntry.basePresetId ||
    (prevEntry.presetId && prevEntry.presetId !== 'custom_rule' ? prevEntry.presetId : 'auto');

  const fp = rule.fingerprint || computeRuleFingerprint(rule);
  return {
    presetId: 'custom_rule',
    basePresetId,
    substrateVisible: ruleSubVis,
    importedRule: {
      id: rule.id || '',
      name: String(rule.name || '自定义工艺规则').slice(0, 28),
      fingerprint: fp,
      lastRuleKeys: incomingKeys.slice(),
      layerMap: mergedRuleMap,
      substrate: mergedSubstrate,
    },
    layerMap: nextManualMap,
    updatedAt: Date.now(),
  };
}

/**
 * 将新规则按 Layer/Datatype 合并保存到文件偏好，返回 { ok: boolean, error?: string, record }
 * - 读取失败或数据格式异常时绝不调用 setStorageSync 整表回写；
 * - 仅当调用方传入可信的 fallbackPrevRecord 时才返回内存合并预览 record，否则 record 为 null 避免以空记录误导预览。
 */
function saveImportedRule(fileKey, rule, substrateVisible, optsOrFallback) {
  if (!fileKey || !rule || !rule.layerMap) return { ok: false, error: 'invalid_args', record: null };
  const opts =
    optsOrFallback && typeof optsOrFallback === 'object' &&
    (Object.prototype.hasOwnProperty.call(optsOrFallback, 'fallbackPrevRecord') ||
      Object.prototype.hasOwnProperty.call(optsOrFallback, 'basePresetId'))
      ? optsOrFallback
      : { fallbackPrevRecord: optsOrFallback || null };

  const readRes = readSavedPrefsStrict();
  const fk = String(fileKey);
  if (!readRes.ok) {
    if (!opts.fallbackPrevRecord) {
      return { ok: false, error: readRes.error, record: null };
    }
    const memRecord = buildMergedImportedRecord(opts.fallbackPrevRecord, rule, substrateVisible);
    if (opts.basePresetId && opts.basePresetId !== 'custom_rule') memRecord.basePresetId = opts.basePresetId;
    return { ok: false, error: readRes.error, record: memRecord };
  }
  const all = readRes.value;
  const record = buildMergedImportedRecord(all[fk], rule, substrateVisible);
  if (opts.basePresetId && opts.basePresetId !== 'custom_rule') {
    record.basePresetId = opts.basePresetId;
  }
  all[fk] = record;
  const ok = writeSavedPrefs(all);
  return { ok, error: ok ? '' : 'write_error', record };
}

function saveLayerPrefs(fileKey, stackup, opts) {
  if (!fileKey || !stackup) return false;
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) return false;
  const all = readRes.value;
  const fk = String(fileKey);
  const prev = all[fk] || {};
  const replaceAll = !!(opts && opts.replaceAll);
  const mergedMap = replaceAll ? Object.create(null) : extractLayerMap(prev);
  const list = Array.isArray(stackup.layers) ? stackup.layers : [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || !it.key) continue;
    const z0A = typeof it.z0Assumed === 'boolean' ? it.z0Assumed : !!it.assumed;
    const thA = typeof it.thickAssumed === 'boolean' ? it.thickAssumed : !!it.assumed;
    mergedMap[it.key] = {
      z0Um: it.z0Um,
      thicknessUm: it.thicknessUm,
      opacity: it.opacity,
      visible: it.visible !== false,
      role: it.role,
      z0Assumed: z0A,
      thickAssumed: thA,
    };
  }
  all[fk] = {
    presetId: stackup.presetId || prev.presetId || 'auto',
    basePresetId: prev.basePresetId || (prev.presetId && prev.presetId !== 'custom_rule' ? prev.presetId : 'auto'),
    substrateVisible: !(stackup.substrate && stackup.substrate.visible === false),
    importedRule: prev.importedRule || null,
    layerMap: mergedMap,
    updatedAt: Date.now(),
  };
  return writeSavedPrefs(all);
}

/**
 * 根据给定文件记录（来自存储或纯内存回退）解析当前 Cell 的层叠表
 */
function resolveStackupFromRecord(saved, layers, opts) {
  const o = opts || {};
  const importedRule = saved && saved.importedRule ? saved.importedRule : null;
  const presetId = (saved && saved.presetId) || o.fallbackPresetId || 'auto';
  const basePresetId = (saved && saved.basePresetId) || o.fallbackPresetId || 'auto';
  const effectiveLayerMap = o.layerMap || (importedRule && importedRule.layerMap) || null;

  const base = buildStackup(layers, presetId, {
    basePresetId,
    layerMap: effectiveLayerMap,
    matchCountKeys: importedRule && Array.isArray(importedRule.lastRuleKeys) ? importedRule.lastRuleKeys : null,
    catalogLayers: o.catalogLayers,
    substrateOverride: importedRule && importedRule.substrate ? importedRule.substrate : null,
    ruleId: (importedRule && importedRule.id) || '',
    ruleName: (importedRule && importedRule.name) || '',
    ruleFingerprint: (importedRule && importedRule.fingerprint) || '',
  });
  if (!saved) return base;

  if (typeof saved.substrateVisible === 'boolean') {
    base.substrate.visible = saved.substrateVisible;
  }
  const map = extractLayerMap(saved);
  base.layers = base.layers.map((it) => (map[it.key] ? patchLayerEntry(it, map[it.key]) : it));
  base.assumed = base.layers.some((it) => !!it.assumed);
  return base;
}

function applySavedPrefsStrict(fileKey, layers, opts) {
  if (!fileKey) {
    return { ok: true, error: '', record: null, stackup: resolveStackupFromRecord(null, layers, opts) };
  }
  const readRes = readSavedPrefsStrict();
  if (!readRes.ok) {
    return {
      ok: false,
      error: readRes.error,
      record: null,
      stackup: resolveStackupFromRecord(null, layers, opts),
    };
  }
  const saved = readRes.value[String(fileKey)] || null;
  return {
    ok: true,
    error: '',
    record: saved,
    stackup: resolveStackupFromRecord(saved, layers, opts),
  };
}

function applySavedPrefs(fileKey, layers, opts) {
  return applySavedPrefsStrict(fileKey, layers, opts).stackup;
}

// ---------- 本机可复用自定义工艺模板库（按内容指纹去重，同名不同内容并存） ----------

function readCustomRulesStrict() {
  if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
    return { ok: false, value: null, empty: false, error: 'no_storage' };
  }
  let raw;
  try {
    raw = wx.getStorageSync(CUSTOM_RULES_KEY);
  } catch (e) {
    return { ok: false, value: null, empty: false, error: 'read_error' };
  }
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: [], empty: true, error: '' };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, value: null, empty: false, error: 'corrupt_data' };
  }
  const normalized = raw
    .filter((it) => it && it.id && it.layerMap)
    .map((it) =>
      it.fingerprint ? it : Object.assign({}, it, { fingerprint: computeRuleFingerprint(it) })
    )
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { ok: true, value: normalized, empty: false, error: '' };
}

function listCustomRules() {
  const res = readCustomRulesStrict();
  return res.ok && Array.isArray(res.value) ? res.value : [];
}

function writeCustomRules(list) {
  try {
    if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function') return false;
    wx.setStorageSync(CUSTOM_RULES_KEY, list);
    return true;
  } catch (e) {
    return false;
  }
}

function allocateDistinctName(baseName, existingList) {
  const used = Object.create(null);
  for (let i = 0; i < existingList.length; i++) {
    if (existingList[i] && existingList[i].name) used[existingList[i].name] = true;
  }
  if (!used[baseName]) return baseName;
  for (let n = 2; n <= 99; n++) {
    const suffix = ' (' + n + ')';
    const cand = baseName.slice(0, Math.max(1, 28 - suffix.length)) + suffix;
    if (!used[cand]) return cand;
  }
  return baseName.slice(0, 22) + '_' + (Date.now() % 10000);
}

/**
 * 保存至本机自定义规则模板库：
 * - 读取异常或格式损坏时直接中止回写（不覆盖已有模板库）；
 * - 仅当内容指纹完全一致时复用旧模板；同名不同内容分配新 ID 与不重复后缀并存；
 * - 真实返回 { ok, error?, entry, deduplicated }。
 */
function saveCustomRuleTemplate(rule) {
  if (!rule || !rule.layerMap) return { ok: false, error: 'invalid_args', entry: null, deduplicated: false };
  const baseName = String(rule.name || '自定义工艺规则').trim().slice(0, 28) || '自定义工艺规则';
  const layerCount = Object.keys(rule.layerMap).length;
  if (!layerCount) return { ok: false, error: 'empty_rule', entry: null, deduplicated: false };

  const readRes = readCustomRulesStrict();
  if (!readRes.ok) {
    return { ok: false, error: readRes.error, entry: null, deduplicated: false };
  }

  const fingerprint = rule.fingerprint || computeRuleFingerprint(rule);
  const list = readRes.value.slice();
  const sameFpIdx = list.findIndex((it) => it && it.fingerprint === fingerprint);

  if (sameFpIdx >= 0) {
    const updated = Object.assign({}, list[sameFpIdx], { updatedAt: Date.now() });
    list[sameFpIdx] = updated;
    const ok = writeCustomRules(list);
    return { ok, error: ok ? '' : 'write_error', entry: ok ? updated : null, deduplicated: true };
  }

  const distinctName = allocateDistinctName(baseName, list);
  const entry = {
    id: 'cr_' + Date.now() + '_' + Math.floor(Math.random() * 100000),
    name: distinctName,
    format: rule.format || 'json',
    layerCount,
    fingerprint,
    layerMap: rule.layerMap,
    substrate: rule.substrate || null,
    updatedAt: Date.now(),
  };
  list.unshift(entry);
  if (list.length > MAX_CUSTOM_RULES) list.length = MAX_CUSTOM_RULES;
  const ok = writeCustomRules(list);
  return { ok, error: ok ? '' : 'write_error', entry: ok ? entry : null, deduplicated: false };
}

function deleteCustomRuleTemplate(id) {
  if (!id) return { ok: false, error: 'invalid_args', list: listCustomRules() };
  const readRes = readCustomRulesStrict();
  if (!readRes.ok) return { ok: false, error: readRes.error, list: [] };
  const next = readRes.value.filter((it) => it && String(it.id) !== String(id));
  const ok = writeCustomRules(next);
  return { ok, error: ok ? '' : 'write_error', list: ok ? next : readRes.value };
}

module.exports = {
  PRESETS,
  getPresetMeta,
  buildCatalogIndexMap,
  countRuleMatches,
  buildStackup,
  patchLayerEntry,
  computeLayerTransform,
  getSavedCustomGeometryLayers,
  describeCustomProcessStateFromRecord,
  describeCustomProcessStateStrict,
  describeCustomProcessState,
  findRuleOverwriteKeysFromState,
  findRuleOverwriteKeysStrict,
  findRuleOverwriteKeys,
  saveLayerFieldPatch,
  saveSubstrateVisible,
  savePresetSelection,
  buildMergedImportedRecord,
  saveImportedRule,
  saveLayerPrefs,
  resolveStackupFromRecord,
  applySavedPrefsStrict,
  applySavedPrefs,
  readSavedPrefsStrict,
  readCustomRulesStrict,
  listCustomRules,
  saveCustomRuleTemplate,
  deleteCustomRuleTemplate,
};
