/**
 * 3D 工艺厚度规则解析与导出器（纯 JS，无 DOM 依赖）
 *
 * 工程与科研严谨性约束：
 * 1) 区分「未提供字段」与「字段格式或单位无效」（例如不支持的 nm 单位、非数值、厚度 <= 0）：
 *    遇到无效字段时绝不静默回落默认，直接拒绝该行并记录具体字段/原因（invalidEntries）；
 * 2) 保留参考假设标记（assumed）：
 *    - 导出 JSON 包含每层的 assumed 字段，复制参考模板再导入时不会误变成已核对；
 *    - 仅提供 Z₀ 或厚度之一（另一项缺失需回落默认）时，该层仍保持 assumed=true；
 *    - 仅当同时提供合法 Z₀ 与厚度且未标 assumed=true 时，该层才视为已核对（assumed=false）；
 * 3) 提供规范化内容指纹 computeRuleFingerprint(rule)，用于模板去重与生效判定，避免同名不同内容互相覆盖；
 * 4) 单文件上限 512 KB，拒绝含 NUL 字节的二进制文件（防误选 .gds）。
 */

const MAX_RULE_BYTES = 512 * 1024;
const MAX_RULE_LAYERS = 256;
const MIN_Z0_UM = -50;
const MAX_Z0_UM = 200;
const MIN_THICK_UM = 0.02;
const MAX_THICK_UM = 50;
const MIN_SUB_THICK_UM = 0.2;
const MAX_SUB_THICK_UM = 50;

function clamp(v, lo, hi) {
  if (!isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

/**
 * 1 pm（1e-6 µm）十进制舍入：消除 IEEE-754 二进制减法尾差（如 0.30 - 0.28 = 0.019999999999999962），
 * 同时保留对真实越界值（如 0.0199 / 50.0001）的严格判定
 */
function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

function stripBom(str) {
  if (!str) return '';
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

/**
 * 严格解析非负整数（0..65535）：拒绝小数（如 "2.5"）及带尾随字符（如 "0oops"）
 */
function parseStrictNonNegInt(val) {
  if (typeof val === 'number') {
    if (Number.isInteger(val) && val >= 0 && val <= 65535) return val;
    return null;
  }
  if (typeof val === 'string') {
    const s = val.trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    if (Number.isSafeInteger(n) && n >= 0 && n <= 65535) return n;
  }
  return null;
}

/**
 * 联合解析 key / layer / datatype，并校验复合键与独立列之间是否存在冲突：
 * - 单数字 key（如 key=2）若同时提供了 datatype=7，组合为 2/7（不再忽略 datatype）；
 * - 复合 key（如 key=2/0）若与独立列 layer/datatype 数值冲突，直接返回冲突原因。
 */
function parseLayerKeyDetailed(rawKey, rawLayer, rawDatatype) {
  const hasKey = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';
  const hasLayer = rawLayer !== undefined && rawLayer !== null && String(rawLayer).trim() !== '';
  const hasDt = rawDatatype !== undefined && rawDatatype !== null && String(rawDatatype).trim() !== '';

  let explicitLayer = null;
  if (hasLayer) {
    explicitLayer = parseStrictNonNegInt(rawLayer);
    if (explicitLayer === null) {
      return { ok: false, reason: 'layer「' + rawLayer + '」不是合法非负整数（0–65535）' };
    }
  }
  let explicitDt = null;
  if (hasDt) {
    explicitDt = parseStrictNonNegInt(rawDatatype);
    if (explicitDt === null) {
      return { ok: false, reason: 'datatype「' + rawDatatype + '」不是合法非负整数（0–65535）' };
    }
  }

  if (hasKey) {
    const s = String(rawKey).trim().replace(/^[lL]\s*/, '');
    const m = /^(\d+)\s*[/:\s_,;-]\s*(\d+)$/.exec(s);
    if (m) {
      const kLayer = parseStrictNonNegInt(m[1]);
      const kDt = parseStrictNonNegInt(m[2]);
      if (kLayer === null || kDt === null) {
        return { ok: false, reason: 'key「' + rawKey + '」超出图层号范围（0–65535）' };
      }
      if (hasLayer && explicitLayer !== kLayer) {
        return { ok: false, reason: '复合 key「' + rawKey + '」与 layer「' + rawLayer + '」冲突' };
      }
      if (hasDt && explicitDt !== kDt) {
        return { ok: false, reason: '复合 key「' + rawKey + '」与 datatype「' + rawDatatype + '」冲突' };
      }
      return { ok: true, key: kLayer + '/' + kDt, layer: kLayer, datatype: kDt };
    }
    const single = parseStrictNonNegInt(s);
    if (single !== null) {
      if (hasLayer && explicitLayer !== single) {
        return { ok: false, reason: '单数字 key「' + rawKey + '」与 layer「' + rawLayer + '」冲突' };
      }
      const dt = hasDt ? explicitDt : 0;
      return { ok: true, key: single + '/' + dt, layer: single, datatype: dt };
    }
    return { ok: false, reason: '无法识别的 key「' + rawKey + '」' };
  }

  if (hasLayer) {
    const dt = hasDt ? explicitDt : 0;
    return { ok: true, key: explicitLayer + '/' + dt, layer: explicitLayer, datatype: dt };
  }
  return { ok: false, reason: '缺少图层编号（key 或 layer）' };
}

function parseLayerKey(rawKey, rawLayer, rawDatatype) {
  const res = parseLayerKeyDetailed(rawKey, rawLayer, rawDatatype);
  if (!res.ok) return null;
  return { key: res.key, layer: res.layer, datatype: res.datatype };
}

function firstPresent(obj, keys) {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const v = obj[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    return { provided: true, key: k, value: v };
  }
  return { provided: false, key: '', value: undefined };
}

/**
 * 严格解析微米（µm）数值字段：区分未提供与无效格式/不支持单位（如 nm）
 */
function parseUmNumberField(fieldInfo) {
  if (!fieldInfo.provided) {
    return { provided: false, valid: true, value: NaN, reason: '' };
  }
  const v = fieldInfo.value;
  if (typeof v === 'number') {
    if (isFinite(v)) return { provided: true, valid: true, value: v, reason: '' };
    return { provided: true, valid: false, value: NaN, reason: fieldInfo.key + ' 不是有限数值' };
  }
  const raw = String(v).trim();
  const s = raw.replace(/\s*(um|µm|μm)$/i, '');
  if (!s || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) {
    return {
      provided: true,
      valid: false,
      value: NaN,
      reason: fieldInfo.key + '「' + raw + '」格式或单位无效（仅支持 µm 数值）',
    };
  }
  const n = Number(s);
  if (!isFinite(n)) {
    return { provided: true, valid: false, value: NaN, reason: fieldInfo.key + '「' + raw + '」数值溢出' };
  }
  return { provided: true, valid: true, value: n, reason: '' };
}

function parseOpacityField(opInfo, modeInfo) {
  if (opInfo.provided) {
    const raw = String(opInfo.value).trim();
    const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(raw);
    if (pct) {
      return { provided: true, valid: true, value: round3(clamp(Number(pct[1]) / 100, 0.12, 1)), reason: '' };
    }
    const n = Number(raw);
    if (isFinite(n) && n > 0 && n <= 100) {
      const norm = n > 1 ? n / 100 : n;
      return { provided: true, valid: true, value: round3(clamp(norm, 0.12, 1)), reason: '' };
    }
    return { provided: true, valid: false, value: undefined, reason: 'opacity「' + raw + '」无效' };
  }
  if (modeInfo.provided) {
    const m = String(modeInfo.value).trim();
    const pct = /(\d+(?:\.\d+)?)\s*%/.exec(m);
    if (pct) return { provided: true, valid: true, value: round3(clamp(Number(pct[1]) / 100, 0.12, 1)), reason: '' };
    if (m.indexOf('轻') >= 0) return { provided: true, valid: true, value: 0.28, reason: '' };
    if (m.indexOf('半') >= 0) return { provided: true, valid: true, value: 0.55, reason: '' };
    if (m.indexOf('实') >= 0) return { provided: true, valid: true, value: 0.96, reason: '' };
    return { provided: true, valid: false, value: undefined, reason: 'opacityMode「' + m + '」无效' };
  }
  return { provided: false, valid: true, value: undefined, reason: '' };
}

function parseBoolField(info) {
  if (!info.provided) return { provided: false, valid: true, value: undefined, reason: '' };
  const v = info.value;
  if (typeof v === 'boolean') return { provided: true, valid: true, value: v, reason: '' };
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === '是') {
    return { provided: true, valid: true, value: true, reason: '' };
  }
  if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '否') {
    return { provided: true, valid: true, value: false, reason: '' };
  }
  return { provided: true, valid: false, value: undefined, reason: info.key + '「' + v + '」不是有效布尔值' };
}

function parseHexColorField(info) {
  if (!info.provided) return { provided: false, valid: true, value: undefined, reason: '' };
  const s = String(info.value).trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return { provided: true, valid: true, value: s.toLowerCase(), reason: '' };
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return {
      provided: true,
      valid: true,
      value: ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase(),
      reason: '',
    };
  }
  return { provided: true, valid: false, value: undefined, reason: info.key + '「' + s + '」不是合法 #RRGGBB 色值' };
}

/**
 * 规范化一条图层规则对象：返回 { ok, item?, reason?, keyHint? }
 * 当提供外层映射键 fallbackKey 时，同时校验内层显式声明的 key / layer / datatype 是否与外层键一致。
 */
function normalizeRuleItem(raw, fallbackKey) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, keyHint: String(fallbackKey || ''), reason: '图层条目不是有效对象' };
  }
  const innerKeyInfo = firstPresent(raw, ['key', 'layerKey', 'gds', 'gds_layer', 'gdsLayer']);
  const layerInfo = firstPresent(raw, ['layer', 'layer_num', 'layerNum', 'l']);
  const dtInfo = firstPresent(raw, ['datatype', 'dt', 'data_type', 'dataType', 'd']);

  let lk;
  if (fallbackKey !== undefined) {
    const outerRes = parseLayerKeyDetailed(fallbackKey, undefined, undefined);
    if (!outerRes.ok) {
      return { ok: false, keyHint: String(fallbackKey), reason: outerRes.reason || '外层图层编号无效' };
    }
    if (innerKeyInfo.provided || layerInfo.provided) {
      const innerRes = parseLayerKeyDetailed(
        innerKeyInfo.provided ? innerKeyInfo.value : undefined,
        layerInfo.provided ? layerInfo.value : undefined,
        dtInfo.provided ? dtInfo.value : undefined
      );
      if (!innerRes.ok) {
        return {
          ok: false,
          keyHint: outerRes.key,
          reason: '外层键「' + outerRes.key + '」内层声明无效：' + innerRes.reason,
        };
      }
      if (innerRes.key !== outerRes.key) {
        return {
          ok: false,
          keyHint: outerRes.key,
          reason: '外层键「' + outerRes.key + '」与内层声明「' + innerRes.key + '」冲突',
        };
      }
    } else if (dtInfo.provided) {
      const innerDt = parseStrictNonNegInt(dtInfo.value);
      if (innerDt === null) {
        return {
          ok: false,
          keyHint: outerRes.key,
          reason: '外层键「' + outerRes.key + '」内层 datatype「' + dtInfo.value + '」无效',
        };
      }
      if (innerDt !== outerRes.datatype) {
        return {
          ok: false,
          keyHint: outerRes.key,
          reason: '外层键「' + outerRes.key + '」与内层 datatype「' + dtInfo.value + '」冲突',
        };
      }
    }
    lk = outerRes;
  } else {
    const lkRes = parseLayerKeyDetailed(
      innerKeyInfo.provided ? innerKeyInfo.value : undefined,
      layerInfo.provided ? layerInfo.value : undefined,
      dtInfo.provided ? dtInfo.value : undefined
    );
    if (!lkRes.ok) {
      const hint = innerKeyInfo.provided ? String(innerKeyInfo.value) : layerInfo.provided ? String(layerInfo.value) : '';
      return { ok: false, keyHint: hint, reason: lkRes.reason || '缺少或无法识别的图层编号（Layer/Datatype）' };
    }
    lk = lkRes;
  }

  const z0Res = parseUmNumberField(
    firstPresent(raw, ['z0Um', 'z0_um', 'z0', 'zmin', 'z_min', 'zMin', 'z_bottom', 'zBottom'])
  );
  if (!z0Res.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + z0Res.reason };
  if (z0Res.provided && (z0Res.value < MIN_Z0_UM || z0Res.value > MAX_Z0_UM)) {
    return {
      ok: false,
      keyHint: lk.key,
      reason:
        lk.key +
        ': z0Um「' +
        z0Res.value +
        '」超出支持范围 [' +
        MIN_Z0_UM +
        ', ' +
        MAX_Z0_UM +
        '] µm',
    };
  }

  const thickRes = parseUmNumberField(
    firstPresent(raw, ['thicknessUm', 'thickness_um', 'thickness', 'thick', 'h', 'height', 'heightUm'])
  );
  if (!thickRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + thickRes.reason };
  if (thickRes.provided && (thickRes.value < MIN_THICK_UM || thickRes.value > MAX_THICK_UM)) {
    return {
      ok: false,
      keyHint: lk.key,
      reason:
        lk.key +
        ': thicknessUm「' +
        thickRes.value +
        '」超出支持范围 [' +
        MIN_THICK_UM +
        ', ' +
        MAX_THICK_UM +
        '] µm',
    };
  }

  const z1Res = parseUmNumberField(firstPresent(raw, ['z1Um', 'z1_um', 'z1', 'zmax', 'z_max', 'zMax', 'z_top', 'zTop']));
  if (!z1Res.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + z1Res.reason };

  let derivedThick = thickRes.value;
  let hasThick = thickRes.provided;
  if (!hasThick && z0Res.provided && z1Res.provided) {
    const diffUm = round6(z1Res.value - z0Res.value);
    if (diffUm <= 0) {
      return { ok: false, keyHint: lk.key, reason: lk.key + ': z1 必须大于 z0' };
    }
    if (diffUm < MIN_THICK_UM || diffUm > MAX_THICK_UM) {
      return {
        ok: false,
        keyHint: lk.key,
        reason:
          lk.key +
          ': 由 z1-z0 推算的厚度「' +
          diffUm +
          '」超出支持范围 [' +
          MIN_THICK_UM +
          ', ' +
          MAX_THICK_UM +
          '] µm',
      };
    }
    derivedThick = diffUm;
    hasThick = true;
  }

  if (!z0Res.provided && !hasThick) {
    return { ok: false, keyHint: lk.key, reason: lk.key + ': 需至少提供 z0Um 或 thicknessUm' };
  }

  const opRes = parseOpacityField(
    firstPresent(raw, ['opacity', 'alpha']),
    firstPresent(raw, ['opacityMode', 'opacity_mode'])
  );
  if (!opRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + opRes.reason };

  const colorRes = parseHexColorField(firstPresent(raw, ['color', 'hex', 'fill']));
  if (!colorRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + colorRes.reason };

  const visRes = parseBoolField(firstPresent(raw, ['visible', 'show']));
  if (!visRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + visRes.reason };

  const assumedRes = parseBoolField(firstPresent(raw, ['assumed', 'isAssumed', 'referenceOnly']));
  if (!assumedRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + assumedRes.reason };

  const z0AssumedRes = parseBoolField(firstPresent(raw, ['z0Assumed', 'z0_assumed']));
  if (!z0AssumedRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + z0AssumedRes.reason };

  const thickAssumedRes = parseBoolField(firstPresent(raw, ['thickAssumed', 'thick_assumed', 'thicknessAssumed']));
  if (!thickAssumedRes.valid) return { ok: false, keyHint: lk.key, reason: lk.key + ': ' + thickAssumedRes.reason };

  const out = {
    key: lk.key,
    layer: lk.layer,
    datatype: lk.datatype,
  };
  if (z0Res.provided) out.z0Um = round3(z0Res.value);
  if (hasThick) out.thicknessUm = round3(derivedThick);

  const roleInfo = firstPresent(raw, ['name', 'role', 'label', 'material']);
  if (roleInfo.provided && typeof roleInfo.value === 'string' && roleInfo.value.trim()) {
    out.role = roleInfo.value.trim().slice(0, 24);
  }
  if (opRes.provided) out.opacity = opRes.value;
  if (colorRes.provided) out.color = colorRes.value;
  if (visRes.provided) out.visible = visRes.value;

  // 字段级参考标记：优先使用显式字段标记，缺省回退至整层 assumed；未提供数值的字段始终为参考态
  const fallbackAssumed = assumedRes.value === true;
  out.z0Assumed = z0Res.provided
    ? (z0AssumedRes.provided ? z0AssumedRes.value : fallbackAssumed)
    : true;
  out.thickAssumed = hasThick
    ? (thickAssumedRes.provided ? thickAssumedRes.value : fallbackAssumed)
    : true;
  out.assumed = !!(out.z0Assumed || out.thickAssumed);

  return { ok: true, item: out };
}

function normalizeSubstrate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sub = {};
  if (typeof raw.name === 'string' && raw.name.trim()) sub.name = raw.name.trim().slice(0, 24);
  const thick = parseUmNumberField(firstPresent(raw, ['thicknessUm', 'thickness_um', 'thickness', 'h']));
  if (thick.provided) {
    if (!thick.valid) throw new Error('substrate: ' + thick.reason);
    if (thick.value < MIN_SUB_THICK_UM || thick.value > MAX_SUB_THICK_UM) {
      throw new Error(
        'substrate.thicknessUm「' +
          thick.value +
          '」超出支持范围 [' +
          MIN_SUB_THICK_UM +
          ', ' +
          MAX_SUB_THICK_UM +
          '] µm'
      );
    }
    sub.thicknessUm = round3(thick.value);
  }
  const color = parseHexColorField(firstPresent(raw, ['color', 'hex']));
  if (color.provided) {
    if (!color.valid) throw new Error('substrate: ' + color.reason);
    sub.color = color.value;
  }
  const op = parseOpacityField(firstPresent(raw, ['opacity']), firstPresent(raw, ['opacityMode']));
  if (op.provided) {
    if (!op.valid) throw new Error('substrate: ' + op.reason);
    sub.opacity = op.value;
  }
  const vis = parseBoolField(firstPresent(raw, ['visible']));
  if (vis.provided) {
    if (!vis.valid) throw new Error('substrate: ' + vis.reason);
    sub.visible = vis.value;
  }
  return Object.keys(sub).length ? sub : null;
}

/**
 * 计算规则的确定性规范化内容指纹（不依赖模板名称，用于去重和变更检测）
 */
function computeRuleFingerprint(rule) {
  const map = (rule && rule.layerMap) || {};
  const keys = Object.keys(map).sort();
  const normLayers = keys.map((k) => {
    const it = map[k] || {};
    const z0A = typeof it.z0Assumed === 'boolean' ? it.z0Assumed : !!it.assumed;
    const thA = typeof it.thickAssumed === 'boolean' ? it.thickAssumed : !!it.assumed;
    return [
      k,
      typeof it.z0Um === 'number' ? round3(it.z0Um) : null,
      typeof it.thicknessUm === 'number' ? round3(it.thicknessUm) : null,
      it.role || null,
      typeof it.opacity === 'number' ? round3(it.opacity) : null,
      it.color || null,
      typeof it.visible === 'boolean' ? it.visible : null,
      z0A,
      thA,
      !!(z0A || thA),
    ];
  });
  const sub = rule && rule.substrate ? rule.substrate : null;
  const normSub = sub
    ? [
        sub.name || null,
        typeof sub.thicknessUm === 'number' ? round3(sub.thicknessUm) : null,
        sub.color || null,
        typeof sub.opacity === 'number' ? round3(sub.opacity) : null,
        typeof sub.visible === 'boolean' ? sub.visible : null,
      ]
    : null;

  const canonical = JSON.stringify({ layers: normLayers, substrate: normSub });
  // 双 32 位 FNV-1a 哈希 + 长度，确定性且低碰撞
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (
    'fp_' +
    keys.length +
    '_' +
    canonical.length +
    '_' +
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0')
  );
}

const DIFF_FIELD_LABELS = [
  ['z0Um', 'Z₀'],
  ['thicknessUm', '厚度'],
  ['role', '角色名'],
  ['opacity', '透明度'],
  ['color', '颜色'],
  ['visible', '显隐'],
  ['z0Assumed', 'Z₀参考标记'],
  ['thickAssumed', '厚度参考标记'],
];

/**
 * 对比两条同层规则记录的差异字段；返回空数组表示完全一致（可安全去重）
 */
function diffRuleItems(prevItem, nextItem) {
  const changed = [];
  for (let i = 0; i < DIFF_FIELD_LABELS.length; i++) {
    const field = DIFF_FIELD_LABELS[i][0];
    const label = DIFF_FIELD_LABELS[i][1];
    const a = prevItem[field];
    const b = nextItem[field];
    if (a !== b) changed.push({ field, label, prev: a, next: b });
  }
  return changed;
}

/**
 * 扫描原始 JSON 文本，按对象作用域检测是否存在同名重复成员键（如 {"layers":{"2/0":...,"2/0":...}}）。
 * 正确处理嵌套对象/数组、转义引号与 Unicode 转义；不同对象中重复出现同名字段（如 thicknessUm）不会误报。
 */
function findDuplicateJsonObjectKey(text) {
  const len = text.length;
  let i = 0;
  // 栈元素：{ type: 'obj', keys: Set, expectKey: boolean } | { type: 'arr' }
  const stack = [];

  const skipWs = () => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };

  const readJsonString = () => {
    const start = i;
    i++; // 跳过开头 "
    while (i < len) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        const raw = text.slice(start, i);
        try {
          return JSON.parse(raw);
        } catch (e) {
          return null;
        }
      }
      i++;
    }
    return null;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = text[i];
    const top = stack.length ? stack[stack.length - 1] : null;

    if (ch === '{') {
      if (top && top.type === 'obj') top.expectKey = false;
      stack.push({ type: 'obj', keys: new Set(), expectKey: true });
      i++;
      continue;
    }
    if (ch === '}') {
      if (top && top.type === 'obj') stack.pop();
      i++;
      continue;
    }
    if (ch === '[') {
      if (top && top.type === 'obj') top.expectKey = false;
      stack.push({ type: 'arr' });
      i++;
      continue;
    }
    if (ch === ']') {
      if (top && top.type === 'arr') stack.pop();
      i++;
      continue;
    }
    if (ch === ',') {
      if (top && top.type === 'obj') top.expectKey = true;
      i++;
      continue;
    }
    if (ch === ':') {
      if (top && top.type === 'obj') top.expectKey = false;
      i++;
      continue;
    }
    if (ch === '"') {
      const decoded = readJsonString();
      if (decoded === null) return null; // 交给后续 JSON.parse 报具体语法错误
      if (top && top.type === 'obj' && top.expectKey) {
        skipWs();
        if (i < len && text[i] === ':') {
          if (top.keys.has(decoded)) {
            return decoded;
          }
          top.keys.add(decoded);
          top.expectKey = false;
        }
      }
      continue;
    }
    i++;
  }
  return null;
}

function parseJsonRule(text, fallbackName) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('JSON 格式错误：' + (e && e.message ? e.message : '无法解析'));
  }

  const dupKey = findDuplicateJsonObjectKey(text);
  if (dupKey !== null) {
    throw new Error('JSON 对象中存在重复成员键「' + dupKey + '」，请改用数组形式或移除重复键');
  }

  let ruleName = fallbackName || '自定义工艺规则';
  let substrate = null;
  const layerMap = Object.create(null);
  const currentRowOf = Object.create(null);
  const invalidEntries = [];
  const duplicateConflicts = [];
  let dedupedDuplicates = 0;
  let validCount = 0;
  let skippedRows = 0;

  const acceptItem = (raw, fk, rowLabel) => {
    const res = normalizeRuleItem(raw, fk);
    if (!res.ok) {
      skippedRows++;
      if (invalidEntries.length < 20) {
        const prefix = rowLabel ? rowLabel + ' · ' : '';
        invalidEntries.push({ row: rowLabel || '', key: res.keyHint || '', reason: prefix + res.reason });
      }
      return;
    }
    const item = res.item;
    if (!layerMap[item.key]) {
      if (validCount >= MAX_RULE_LAYERS) {
        skippedRows++;
        return;
      }
      validCount++;
      currentRowOf[item.key] = rowLabel || '';
      layerMap[item.key] = item;
      return;
    }
    const diffs = diffRuleItems(layerMap[item.key], item);
    if (diffs.length === 0) {
      dedupedDuplicates++;
      return;
    }
    duplicateConflicts.push({
      key: item.key,
      firstRow: currentRowOf[item.key] || '',
      secondRow: rowLabel || '',
      changedFields: diffs.map((d) => d.label),
      diffs,
      firstItem: layerMap[item.key],
      secondItem: item,
    });
    layerMap[item.key] = item;
    currentRowOf[item.key] = rowLabel || '';
  };

  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) acceptItem(data[i], undefined, '第 ' + (i + 1) + ' 项');
  } else if (data && typeof data === 'object') {
    const nameInfo = firstPresent(data, ['name', 'title', 'device', 'pdk']);
    if (nameInfo.provided && typeof nameInfo.value === 'string' && nameInfo.value.trim()) {
      ruleName = nameInfo.value.trim().slice(0, 28);
    }
    if (data.substrate && typeof data.substrate === 'object') {
      substrate = normalizeSubstrate(data.substrate);
    }
    if (Array.isArray(data.layers)) {
      for (let i = 0; i < data.layers.length; i++) acceptItem(data.layers[i], undefined, '第 ' + (i + 1) + ' 项');
    } else if (data.layers && typeof data.layers === 'object') {
      const ks = Object.keys(data.layers);
      for (let i = 0; i < ks.length; i++) acceptItem(data.layers[ks[i]], ks[i], '键 ' + ks[i]);
    } else if (data.layerMap && typeof data.layerMap === 'object') {
      const ks = Object.keys(data.layerMap);
      for (let i = 0; i < ks.length; i++) acceptItem(data.layerMap[ks[i]], ks[i], '键 ' + ks[i]);
    } else {
      const ks = Object.keys(data);
      for (let i = 0; i < ks.length; i++) {
        if (parseLayerKey(ks[i])) acceptItem(data[ks[i]], ks[i], '键 ' + ks[i]);
      }
    }
  } else {
    throw new Error('规则 JSON 顶层必须是对象或数组');
  }

  if (validCount === 0) {
    const detail = invalidEntries.length ? '（' + invalidEntries[0].reason + '）' : '';
    throw new Error('未在 JSON 中找到有效的图层厚度定义' + detail);
  }

  const rule = {
    format: 'json',
    name: ruleName,
    layerCount: validCount,
    skippedRows,
    invalidEntries,
    dedupedDuplicates,
    duplicateConflicts,
    hasDuplicateConflicts: duplicateConflicts.length > 0,
    substrate,
    layerMap,
  };
  rule.fingerprint = computeRuleFingerprint(rule);
  return rule;
}

function splitCsvLine(line, sep) {
  const cells = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuote = !inQuote;
      }
    } else if (!inQuote && ch === sep) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

const CSV_HEADER_ALIASES = {
  key: 'key',
  layerkey: 'key',
  gds: 'key',
  gdslayer: 'key',
  layer: 'layer',
  layernum: 'layer',
  l: 'layer',
  datatype: 'datatype',
  dt: 'datatype',
  d: 'datatype',
  z0: 'z0Um',
  z0um: 'z0Um',
  zmin: 'z0Um',
  zbottom: 'z0Um',
  z1: 'z1Um',
  z1um: 'z1Um',
  zmax: 'z1Um',
  ztop: 'z1Um',
  thickness: 'thicknessUm',
  thicknessum: 'thicknessUm',
  thick: 'thicknessUm',
  h: 'thicknessUm',
  height: 'thicknessUm',
  heightum: 'thicknessUm',
  name: 'name',
  role: 'name',
  label: 'name',
  material: 'name',
  opacity: 'opacity',
  alpha: 'opacity',
  opacitymode: 'opacityMode',
  color: 'color',
  hex: 'color',
  visible: 'visible',
  show: 'visible',
  assumed: 'assumed',
  referenceonly: 'assumed',
  z0assumed: 'z0Assumed',
  thickassumed: 'thickAssumed',
  thicknessassumed: 'thickAssumed',
};

function normalizeHeaderToken(tok) {
  const clean = String(tok || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-()µμ]+/g, '');
  return CSV_HEADER_ALIASES[clean] || '';
}

function parseCsvRule(text, fallbackName) {
  const rawLines = text.split(/\r?\n/);
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const ln = rawLines[i].trim();
    if (!ln || ln.startsWith('#') || ln.startsWith('//')) continue;
    lines.push({ text: ln, lineNo: i + 1 });
  }
  if (lines.length < 2) {
    throw new Error('表格规则至少需要 1 行表头与 1 行图层数据');
  }

  const headLine = lines[0].text;
  let sep = ',';
  if (headLine.indexOf('\t') >= 0) sep = '\t';
  else if (headLine.indexOf(',') < 0 && headLine.indexOf(';') >= 0) sep = ';';

  const headers = splitCsvLine(headLine, sep).map(normalizeHeaderToken);
  const hasIdCol = headers.indexOf('key') >= 0 || headers.indexOf('layer') >= 0;
  const hasZCol =
    headers.indexOf('z0Um') >= 0 ||
    headers.indexOf('thicknessUm') >= 0 ||
    headers.indexOf('z1Um') >= 0;
  if (!hasIdCol || !hasZCol) {
    throw new Error('表头未识别到图层列（key 或 layer）与高度/厚度列（z0_um / thickness_um）');
  }

  const layerMap = Object.create(null);
  const currentRowOf = Object.create(null);
  const invalidEntries = [];
  const duplicateConflicts = [];
  let dedupedDuplicates = 0;
  let validCount = 0;
  let skippedRows = 0;

  for (let r = 1; r < lines.length; r++) {
    const rowLabel = '第 ' + lines[r].lineNo + ' 行';
    const cols = splitCsvLine(lines[r].text, sep);
    const rowObj = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c] && c < cols.length) rowObj[headers[c]] = cols[c];
    }
    const res = normalizeRuleItem(rowObj);
    if (!res.ok) {
      skippedRows++;
      if (invalidEntries.length < 20) {
        invalidEntries.push({ row: rowLabel, lineNo: lines[r].lineNo, key: res.keyHint || '', reason: rowLabel + ' · ' + res.reason });
      }
      continue;
    }
    const item = res.item;
    if (!layerMap[item.key]) {
      if (validCount >= MAX_RULE_LAYERS) {
        skippedRows++;
        continue;
      }
      validCount++;
      currentRowOf[item.key] = rowLabel;
      layerMap[item.key] = item;
      continue;
    }
    const diffs = diffRuleItems(layerMap[item.key], item);
    if (diffs.length === 0) {
      dedupedDuplicates++;
      continue;
    }
    duplicateConflicts.push({
      key: item.key,
      firstRow: currentRowOf[item.key] || '',
      secondRow: rowLabel,
      changedFields: diffs.map((d) => d.label),
      diffs,
      firstItem: layerMap[item.key],
      secondItem: item,
    });
    layerMap[item.key] = item;
    currentRowOf[item.key] = rowLabel;
  }

  if (validCount === 0) {
    const detail = invalidEntries.length ? '（' + invalidEntries[0].reason + '）' : '';
    throw new Error('未在表格中找到有效的图层厚度行' + detail);
  }

  const rule = {
    format: 'csv',
    name: (fallbackName || 'CSV 工艺规则').slice(0, 28),
    layerCount: validCount,
    skippedRows,
    invalidEntries,
    dedupedDuplicates,
    duplicateConflicts,
    hasDuplicateConflicts: duplicateConflicts.length > 0,
    substrate: null,
    layerMap,
  };
  rule.fingerprint = computeRuleFingerprint(rule);
  return rule;
}

function cleanRuleDisplayName(fileName) {
  if (!fileName) return '自定义工艺规则';
  const base = String(fileName)
    .replace(/^.*[\\/]/, '')
    .replace(/\.(json|csv|tsv|txt)$/i, '')
    .trim();
  return (base || '自定义工艺规则').slice(0, 28);
}

function parseStackupRuleText(rawText, fileName) {
  if (typeof rawText !== 'string') {
    throw new Error('规则文件内容无效，请选择文本格式的 .json / .csv / .txt 文件');
  }
  if (rawText.length === 0) {
    throw new Error('规则文件为空');
  }
  if (rawText.length > MAX_RULE_BYTES) {
    throw new Error('规则文件过大（上限 512 KB），请勿误选 GDS 版图文件');
  }
  if (rawText.indexOf('\u0000') >= 0) {
    throw new Error('检测到二进制内容，请选择 UTF-8 文本格式的 JSON 或 CSV 工艺规则文件');
  }

  const noBom = stripBom(rawText);
  const trimmed = noBom.trim();
  if (!trimmed) {
    throw new Error('规则文件为空');
  }

  const fallbackName = cleanRuleDisplayName(fileName);
  const lowerName = String(fileName || '').toLowerCase();
  const looksJson = trimmed[0] === '{' || trimmed[0] === '[' || lowerName.endsWith('.json');
  if (looksJson) {
    return parseJsonRule(trimmed, fallbackName);
  }
  // CSV 保留原始开头空行与换行，确保错误及冲突行号与原文件严格一致
  return parseCsvRule(noBom, fallbackName);
}

/**
 * 导出当前 3D 层叠配置为规范 JSON 字符串（保留 assumed 标记，避免参考值往返变成已核对）
 */
function exportStackupRuleJson(stackup, meta) {
  const m = meta || {};
  const list = (stackup && stackup.layers) || [];
  const sub = stackup && stackup.substrate;
  const payload = {
    name: m.name || 'GDSView 3D 工艺规则',
    sourceFile: m.fileName || '',
    containsAssumedLayers: list.some((it) => !!it.assumed),
    substrate: sub
      ? {
          name: sub.name || '衬底',
          thicknessUm: sub.thicknessUm || 1.2,
          color: sub.color || '#94a3b8',
          opacity: typeof sub.opacity === 'number' ? sub.opacity : 0.35,
          visible: sub.visible !== false,
        }
      : undefined,
    layers: list.map((it) => {
      const z0Assumed = typeof it.z0Assumed === 'boolean' ? it.z0Assumed : !!it.assumed;
      const thickAssumed = typeof it.thickAssumed === 'boolean' ? it.thickAssumed : !!it.assumed;
      return {
        key: it.key,
        name: it.role || it.label,
        z0Um: it.z0Um,
        thicknessUm: it.thicknessUm,
        opacity: it.opacity,
        color: it.color,
        visible: it.visible !== false,
        z0Assumed,
        thickAssumed,
        assumed: !!(z0Assumed || thickAssumed),
      };
    }),
  };
  return JSON.stringify(payload, null, 2);
}

module.exports = {
  MAX_RULE_BYTES,
  MAX_RULE_LAYERS,
  parseLayerKey,
  computeRuleFingerprint,
  parseStackupRuleText,
  exportStackupRuleJson,
};
