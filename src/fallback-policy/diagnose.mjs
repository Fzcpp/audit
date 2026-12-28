import {
  FALLBACK_REASON_CODES,
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
} from '../runtime/metrics.mjs';
import { POLICY_STATE } from './policy.mjs';

const REASON_CODE_BY_ALIAS = (() => {
  const map = new Map();
  for (const key of FALLBACK_REASON_KEYS) {
    const code = FALLBACK_REASON_CODES[key];
    map.set(key, code);
    map.set(key.toLowerCase(), code);
    const lower = key.toLowerCase();
    const parts = lower.split('_');
    const camel = parts[0] + parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
    map.set(camel, code);
  }
  return map;
})();

function safeDescribe(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function safeGet(obj, key) {
  try {
    if (obj === null || obj === undefined) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function entry(code, fields) {
  const item = {
    code,
    key: FALLBACK_REASON_KEYS[code],
    ...fields,
  };
  for (const key of Object.keys(item)) {
    if (Array.isArray(item[key])) item[key] = Object.freeze(item[key].slice());
  }
  return Object.freeze({ ...item, recommendation: item.suggestion, fix: item.suggestion, known: true });
}

export const FALLBACK_DIAGNOSES = Object.freeze([
  entry(FALLBACK_REASON_CODES.OK, {
    name: 'OK',
    level: 'L1',
    tier: 1,
    isFallback: false,
    severity: 'ok',
    title: '正常（L1 命中，无降级）',
    description: '槽位更新命中 L1 直写/G0 准入，未触发降级，无需修复。',
    suggestion: '保持当前槽位准入与更新路径，无需修复。',
  }),
  entry(FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, {
    name: 'L1_ADMISSION_FAIL',
    level: 'L2',
    tier: 2,
    isFallback: true,
    severity: 'info',
    title: 'L1 准入失败（固有宽/布局非封闭）',
    description: '文本固有宽变化、未满足 intrinsicWidthIsolation 或 G0 平移 guard 未命中，更新从 L1 降入 L2 局部布局。',
    suggestion: '开启 intrinsicWidthIsolation 并固定文本槽宽高（overflow 裁剪/flex-shrink:0），纯位移走 G0 并保持 guard 的 width/metricsRev/rootPx 一致；无法封闭的槽位在调度器中承接 L2。',
    triggerExamples: ['text-slot-not-isolated', 'width-changed', 'state-patch-missing', 'g0-miss'],
  }),
  entry(FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE, {
    name: 'EXTRA_KEY_CHANGE',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'high',
    title: 'LK2 扩展键变化（无 Delta 表达能力）',
    description: '变更涉及 firstLine、transformCB、intrinsic、tag、colSpan 或 rowSpan 等无法走 LK2 Delta 的字段，L2 局部闭包失效升级 L3。',
    suggestion: '把 firstLine/transformCB/intrinsic/tag/colSpan/rowSpan 相关 DOM 拆到独立稳定的 L3 隔离子树或静态外置模板，避免高频修改 tag/跨包含块上下文；检查闭包引用选择器是否把无关节点卷入依赖扇出。',
  }),
  entry(FALLBACK_REASON_CODES.CONTEXT_FINGERPRINT_MISS, {
    name: 'CONTEXT_FINGERPRINT_MISS',
    level: 'L2',
    tier: 2,
    isFallback: true,
    severity: 'medium',
    title: '上下文指纹未命中',
    description: '模板上下文指纹（规则版本、媒体/容器查询、继承签名、rootPx 或 metricsRev）与预编译缓存不匹配，需走 L2 重算局部级联。',
    suggestion: '核对上下文指纹维度是否过度敏感（如把无关 CSS 变量或兄弟 class 算进闭包引用选择器），稳定父链 font/color/变量继承签名，按媒体/容器桶预分桶并提高骨架模板缓存覆盖。',
  }),
  entry(FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS, {
    name: 'FONT_NOT_VERIFIED_OR_CHAR_MISS',
    level: 'L2',
    tier: 2,
    isFallback: true,
    severity: 'medium',
    title: '字体指纹未验证或字符度量缺失',
    description: 'advanceProvider 缺失、抛错或返回非法宽度，或新字符未命中预烘字级 advance/kerning 表，L1 文本直写退入 L2 测量布局。',
    suggestion: '预烘 glyph advance/kerning 表并在启动期完成字体指纹抽样校验；对未覆盖字符使用字级 (fontKeyId, codePoint) advance 缓存按需补测，严禁逐前缀 slice + measureText。',
  }),
  entry(FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED, {
    name: 'BOX_TOLERANCE_EXCEEDED',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'critical',
    title: '盒几何误差超过容差（>0.5px）',
    description: 'G0 平移或 L2 LK2 局部布局回写后的盒坐标/尺寸与参照差值超过 0.5px 容差，为防止画面错位升级 L3 原 v2 管线。',
    suggestion: '排查步进 Math.fround 精度累积、包含块尺寸 guard 与 transform/滚动偏移叠加顺序；对误差来源子树禁用局部 G0 增量并改走完整局部 Full 或 L3，核对 intrinsicWidthIsolation 是否误开导致外溢未重排。',
  }),
  entry(FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED, {
    name: 'SELF_HEAL_FULL_FAILED',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'critical',
    title: '自愈 Full 重建失败',
    description: 'L2 会话在 RESYNC/协议错误后尝试隔离 Full 自愈仍返回非 0 status（或内核拒绝），无法恢复局部增量会话。',
    suggestion: '检查 tree_key 是否被 L2 与 L3/其他 writer 混用、NodeId 是否单调且插入顺序合法、Upsert 后是否绑定新 style_id/text_id 以及 font_metrics_id/metricsRev 是否一致；按 ID 高水位及时压缩会话表。',
  }),
  entry(FALLBACK_REASON_CODES.BRIDGE_REJECT, {
    name: 'BRIDGE_REJECT',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'high',
    title: 'innerHTML 桥白名单拒绝',
    description: 'innerHTML/insertAdjacentHTML 模板不满足桥安全白名单（如未注册 SVG、<style>、<script>、table 内部标签、实体/引号边界风险或键未命中上限），回退原管线 L3。',
    suggestion: '将固定图标 SVG 离线预编译注册为资产或图片槽/静态片段；纯文本 innerHTML 写入前置分流直改 Text 节点；复杂动态结构保留 L3 或扩展离线模板闭包覆盖，勿把对抗性插值强塞进骨架缓存。',
  }),
  entry(FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE, {
    name: 'UNSUPPORTED_CSS_OR_TREE',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'medium',
    title: '不支持的 CSS 特性或树形态',
    description: '遇到 IR 白名单外的 CSS 或结构（如 :has()、+/~ 兄弟组合符、UA <table> 布局、mask、复杂 filter/drop-shadow 等），直接归入 L3。',
    suggestion: '对 :has()/兄弟组合符改用祖先 class/属性状态开关并收紧闭包引用选择器；boxhead 等 UA <table> 子树与 mask/复杂 filter 子树显式划为独立 L3 隔离岛，或离线特化固定 filter 参数纹理；检查闭包引用选择器是否误把 :has 邻域纳入热更新路径。',
  }),
  entry(FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED, {
    name: 'GLOBAL_EPOCH_CHANGED',
    level: 'L2',
    tier: 2,
    isFallback: true,
    severity: 'medium',
    title: '全局环境代次（epoch）变化',
    description: 'viewport/DPR、rootPx、ACTIVE_RULES_VERSION 或 textMetricsEpoch/metricsRev 发生变化，使 G0 与样式缓存整体失效并转入 L2 重排。',
    suggestion: '将全局环境变更合并为低频批量事务并同步推进 metricsRev/rootPx/G0 guard；避免每帧或逐组件重复 bump epoch，字体加载完成后一次性刷新指纹与 advance 表，不在 resize 中间态连续触发全量失效。',
  }),
  entry(FALLBACK_REASON_CODES.CIRCUIT_OPEN, {
    name: 'CIRCUIT_OPEN',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'high',
    title: '熔断开启（实例被钉在 L3）',
    description: '同一实例在滑动窗口内 L3 回退超阈值触发熔断，或 pin 期间请求被 policy 直接路由至 L3（bypass-l3），不再重试 L1/L2。',
    suggestion: '查看该实例 topReasons 找到根因码（如 BRIDGE_REJECT、BOX_TOLERANCE_EXCEEDED、SELF_HEAL_FULL_FAILED）并优先治理根因；检查离屏/切屏事件是否正确调用 resetInstance/detach 解除 pin，避免将离屏组件长期留在熔断列表。',
  }),
  entry(FALLBACK_REASON_CODES.OTHER, {
    name: 'OTHER',
    level: 'L3',
    tier: 3,
    isFallback: true,
    severity: 'medium',
    title: '未分类降级原因',
    description: '调用方未提供有效 reasonCode（或仅给出自定义 reason 文本/未知异常），按保守策略归入 OTHER 并升级 L3。',
    suggestion: '在调用 updateTextSlot/fallbackToL3/routeUpdate 或自定义调度器时显式传入 FALLBACK_REASON_CODES 枚举值，捕获 attemptFn 异常时透传对应 reasonCode，避免根因被 OTHER 淹没。',
  }),
]);

export const REASON_DIAGNOSES = FALLBACK_DIAGNOSES;

const REASON_BY_CODE = new Map(FALLBACK_DIAGNOSES.map((item) => [item.code, item]));
const REASON_BY_KEY = new Map(FALLBACK_DIAGNOSES.map((item) => [item.key, item]));

export function getFallbackDiagnosis(codeOrKey) {
  let code = null;
  if (Number.isInteger(codeOrKey) && codeOrKey >= 0 && codeOrKey < FALLBACK_REASON_COUNT) {
    code = codeOrKey === 0 ? 0 : codeOrKey;
  } else if (typeof codeOrKey === 'string') {
    const trimmed = codeOrKey.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (num >= 0 && num < FALLBACK_REASON_COUNT) code = num;
    }
    if (code === null && REASON_BY_KEY.has(trimmed)) code = REASON_BY_KEY.get(trimmed).code;
    if (code === null && REASON_CODE_BY_ALIAS.has(trimmed)) code = REASON_CODE_BY_ALIAS.get(trimmed);
    if (code === null && REASON_CODE_BY_ALIAS.has(trimmed.toLowerCase())) code = REASON_CODE_BY_ALIAS.get(trimmed.toLowerCase());
  }
  if (code === null) return null;
  return REASON_BY_CODE.get(code);
}

function toFiniteNumber(value) {
  try {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
  } catch {
    return 0;
  }
}

function safeArrayFrom(value) {
  try {
    return Array.from(value);
  } catch {
    // A hostile element getter aborts Array.from wholesale; recover the
    // well-formed length and read each index behind its own guard so one
    // booby element degrades to UNKNOWN instead of dropping the whole list.
    try {
      const len = value.length;
      if (Number.isInteger(len) && len >= 0) {
        const out = new Array(len);
        for (let i = 0; i < len; i += 1) out[i] = safeGet(value, i);
        return out;
      }
    } catch {
      // fall through to the empty default
    }
    return [];
  }
}

function safeKeys(obj) {
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

export function diagnoseFallback(codeOrKey, extra = undefined) {
  const base = getFallbackDiagnosis(codeOrKey);
  if (!base) {
    const surfaced = typeof codeOrKey === 'number' && Number.isFinite(codeOrKey) ? codeOrKey : null;
    return {
      code: surfaced,
      key: 'UNKNOWN',
      name: 'UNKNOWN',
      level: 'L3',
      tier: 3,
      isFallback: true,
      severity: 'medium',
      title: '未知降级原因码',
      description: `未识别的降级原因标识：${safeDescribe(codeOrKey)}`,
      suggestion: '核对 reasonCode 是否属于 FALLBACK_REASON_CODES（0..11）并补齐枚举映射。',
      recommendation: '核对 reasonCode 是否属于 FALLBACK_REASON_CODES（0..11）并补齐枚举映射。',
      fix: '核对 reasonCode 是否属于 FALLBACK_REASON_CODES（0..11）并补齐枚举映射。',
      known: false,
      extra,
    };
  }
  if (extra === undefined) return base;
  return { ...base, known: true, extra };
}

export function diagnoseReasons(codes, countOrMeta = undefined) {
  const list = Array.isArray(codes) || ArrayBuffer.isView(codes)
    ? safeArrayFrom(codes)
    : codes && typeof codes === 'object'
      ? codes
      : [];
  const metaIsArray = Array.isArray(countOrMeta);
  const metaIsObject = countOrMeta !== null && typeof countOrMeta === 'object' && !metaIsArray;
  if (Array.isArray(list)) {
    return list.map((code, index) => diagnoseFallback(code, metaIsArray ? safeGet(countOrMeta, index) : undefined));
  }
  return safeKeys(list).map((key) => ({
    ...diagnoseFallback(key, metaIsObject ? safeGet(countOrMeta, key) : undefined),
    count: toFiniteNumber(safeGet(list, key)),
  }));
}

function readReasonCount(counts, key) {
  if (!counts || typeof counts !== 'object') return 0;
  let raw;
  try {
    const desc = Object.getOwnPropertyDescriptor(counts, key);
    if (desc && 'value' in desc) raw = desc.value;
    else if (desc && typeof desc.get === 'function') raw = counts[key];
    else if (!desc) raw = counts[key];
    else return 0;
  } catch {
    return 0;
  }
  if (raw === undefined || raw === null || raw === '') return 0;
  return toFiniteNumber(raw);
}

function safeInstanceObject(value) {
  if (!value || typeof value !== 'object') return null;
  const out = Object.create(null);
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const key of keys) {
    try {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && 'value' in desc) out[key] = desc.value;
      else if (desc && typeof desc.get === 'function') {
        try { out[key] = value[key]; } catch { out[key] = undefined; }
      }
    } catch {
      out[key] = undefined;
    }
  }
  return out;
}

export function diagnosePolicySnapshot(policySnapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawTopN = safeGet(opts, 'topN');
  const topN = Number.isInteger(rawTopN) && rawTopN > 0 ? rawTopN : 3;
  const snapshot = policySnapshot && typeof policySnapshot === 'object' ? policySnapshot : {};
  const snapInstances = safeGet(snapshot, 'instances');
  let rawInstances = [];
  if (Array.isArray(snapInstances)) {
    try {
      rawInstances = snapInstances.slice();
    } catch {
      rawInstances = [];
    }
  }
  const instances = [];
  for (const raw of rawInstances) {
    const inst = safeInstanceObject(raw);
    if (inst) instances.push(inst);
  }
  const reports = instances.map((inst) => {
    const counts = inst.reasonCountsByKey || inst.windowReasonCounts || {};
    const ranked = [];
    for (const key of FALLBACK_REASON_KEYS) {
      if (key === 'OK' || key === 'CIRCUIT_OPEN') continue;
      const count = readReasonCount(counts, key);
      if (count > 0) ranked.push({ code: FALLBACK_REASON_CODES[key], count });
    }
    ranked.sort((a, b) => b.count - a.count || a.code - b.code);
    const top = ranked.slice(0, topN).map((item) => ({
      ...getFallbackDiagnosis(item.code),
      count: item.count,
    }));
    const primary = top[0] || (inst.pinned
      ? getFallbackDiagnosis(FALLBACK_REASON_CODES.CIRCUIT_OPEN)
      : getFallbackDiagnosis(FALLBACK_REASON_CODES.OK));
    const retryAfterMs = toNonNegNumber(toFiniteNumber(inst.retryAfterMs));
    return {
      instanceId: inst.instanceId,
      state: inst.state || inst.phase || (inst.pinned ? POLICY_STATE.OPEN : POLICY_STATE.CLOSED),
      pinned: Boolean(inst.pinned),
      halfOpen: Boolean(inst.halfOpen),
      l3EventsInWindow: toNonNegNumber(toFiniteNumber(inst.l3EventsInWindow)),
      cooldownMs: toNonNegNumber(toFiniteNumber(inst.cooldownMs)),
      retryAfterMs,
      primary,
      topReasons: top,
      suggestion: inst.pinned
        ? `${primary.suggestion}（当前处于熔断 pin，剩余冷却约 ${Math.round(retryAfterMs)}ms）`
        : primary.suggestion,
    };
  });

  const pinnedInstancesRaw = safeGet(snapshot, 'pinnedInstances');
  const pinnedInstancesLen = Array.isArray(pinnedInstancesRaw) ? pinnedInstancesRaw.length : 0;
  return {
    timestamp: safeGet(snapshot, 'timestamp'),
    pinnedCount: Math.floor(safeNonNeg(() => safeGet(snapshot, 'pinnedCount') ?? pinnedInstancesLen)),
    halfOpenCount: Math.floor(safeNonNeg(() => safeGet(snapshot, 'halfOpenCount'))),
    closedCount: Math.floor(safeNonNeg(() => safeGet(snapshot, 'closedCount'))),
    instances: reports,
    circuits: reports.filter((item) => item.state !== POLICY_STATE.CLOSED),
  };
}

function toNonNegNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function safeNonNeg(indexed) {
  try {
    const value = typeof indexed === 'function' ? indexed() : indexed;
    return toNonNegNumber(toFiniteNumber(value));
  } catch {
    return 0;
  }
}

function readTierCount(tierCounts, lower, upper) {
  if (!tierCounts || typeof tierCounts !== 'object') return 0;
  const lowerValue = safeGet(tierCounts, lower);
  if (lowerValue !== undefined) return safeNonNeg(lowerValue);
  const upperValue = safeGet(tierCounts, upper);
  if (upperValue !== undefined) return safeNonNeg(upperValue);
  const slotKey = `${lower}Slots`;
  const slotValue = safeGet(tierCounts, slotKey);
  if (slotValue !== undefined) return safeNonNeg(slotValue);
  return 0;
}

function extractReasonArray(metricsObj) {
  if (!metricsObj || typeof metricsObj !== 'object') return null;
  const candidates = [
    safeGet(metricsObj, 'fallbackCounts'),
    safeGet(metricsObj, 'fallbackReasonCounts'),
    safeGet(metricsObj, 'fallbackReasons'),
    safeGet(metricsObj, 'reasonCounts'),
    safeGet(metricsObj, 'reasonCodes'),
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) || ArrayBuffer.isView(candidate)) return safeArrayFrom(candidate);
  }
  return null;
}

function normalizeFallbackCounts(metricsObj) {
  const counts = new Array(FALLBACK_REASON_COUNT).fill(0);
  const sourceMetrics = metricsObj && typeof metricsObj === 'object' ? metricsObj : {};

  const fromArray = extractReasonArray(sourceMetrics);
  if (fromArray) {
    for (let i = 0; i < FALLBACK_REASON_COUNT; i += 1) {
      counts[i] = safeNonNeg(() => fromArray[i]);
    }
  }

  const fallbackCountsRaw = safeGet(sourceMetrics, 'fallbackCounts');
  const keyMapSources = [
    safeGet(sourceMetrics, 'fallbackReasonCounts'),
    safeGet(sourceMetrics, 'fallbackReasons'),
    safeGet(sourceMetrics, 'reasonCounts'),
    safeGet(sourceMetrics, 'fallbacksByReason'),
    safeGet(sourceMetrics, 'fallbackCountsByKey'),
    fallbackCountsRaw && !Array.isArray(fallbackCountsRaw) && !ArrayBuffer.isView(fallbackCountsRaw) ? fallbackCountsRaw : null,
  ];
  for (const src of keyMapSources) {
    if (!src || Array.isArray(src) || ArrayBuffer.isView(src) || typeof src !== 'object') continue;
    for (const key of FALLBACK_REASON_KEYS) {
      const code = FALLBACK_REASON_CODES[key];
      const value = safeGet(src, key);
      if (value !== undefined) counts[code] = safeNonNeg(value);
    }
    for (const prop of safeKeys(src)) {
      const code = Number(prop);
      if (Number.isInteger(code) && String(code) === prop && code >= 0 && code < FALLBACK_REASON_COUNT) {
        counts[code] = safeNonNeg(safeGet(src, prop));
      }
    }
  }
  const reasonsByKey = safeGet(sourceMetrics, 'fallbackReasonsByKey');
  if (reasonsByKey && typeof reasonsByKey === 'object') {
    for (const key of FALLBACK_REASON_KEYS) {
      const code = FALLBACK_REASON_CODES[key];
      const value = safeGet(reasonsByKey, key);
      if (value !== undefined) counts[code] = safeNonNeg(value);
    }
  }
  return counts;
}

function deriveTierCounts(metricsObj, reasonCounts) {
  const safeMetrics = metricsObj && typeof metricsObj === 'object' ? metricsObj : {};
  const tc = safeGet(safeMetrics, 'tierCounts');
  let l1 = readTierCount(tc, 'l1', 'L1');
  let l2 = readTierCount(tc, 'l2', 'L2');
  let l3 = readTierCount(tc, 'l3', 'L3');
  const tiersRaw = safeGet(safeMetrics, 'tiers');
  if (l1 === 0 && l2 === 0 && l3 === 0 && tiersRaw) {
    l1 = readTierCount(tiersRaw, 'l1', 'L1');
    l2 = readTierCount(tiersRaw, 'l2', 'L2');
    l3 = readTierCount(tiersRaw, 'l3', 'L3');
  }
  let source = 'tierCounts';
  if (l1 + l2 + l3 === 0) {
    source = 'reasonCounts';
    l1 = Math.max(0, reasonCounts.reduce((sum, count, code) => sum + (code === 0 ? count : 0), 0));
    l2 = reasonCounts.reduce((sum, count, code) => {
      const item = REASON_BY_CODE.get(code);
      return sum + (item && item.tier === 2 && count > 0 ? count : 0);
    }, 0);
    l3 = reasonCounts.reduce((sum, count, code) => {
      const item = REASON_BY_CODE.get(code);
      return sum + (item && item.tier === 3 && count > 0 ? count : 0);
    }, 0);
  }
  const total = l1 + l2 + l3;
  return {
    l1,
    l2,
    l3,
    total,
    l1HitRate: total > 0 ? l1 / total : 0,
    l2HitRate: total > 0 ? l2 / total : 0,
    l3HitRate: total > 0 ? l3 / total : 0,
    source,
  };
}

function extractPolicyStats(policySnapshot) {
  const snap = policySnapshot && typeof policySnapshot === 'object' ? policySnapshot : null;
  const stats = {
    pinnedCount: 0,
    halfOpenCount: 0,
    openCount: 0,
    closedCount: 0,
    circuits: [],
    pinnedList: [],
    halfOpenTrials: 0,
    halfOpenSuccesses: 0,
    halfOpenFailures: 0,
    halfOpenSuccessRate: 0,
  };
  if (!snap) return stats;

  const snapInstances = safeGet(snap, 'instances');
  const hasInstances = Array.isArray(snapInstances);
  if (hasInstances) {
    let instanceRows;
    try {
      instanceRows = snapInstances.slice();
    } catch {
      instanceRows = [];
    }
    for (const rawInst of instanceRows) {
      const inst = safeInstanceObject(rawInst);
      if (!inst) continue;
      const state = inst.state || inst.phase || (inst.pinned ? POLICY_STATE.OPEN : POLICY_STATE.CLOSED);
      if (state === POLICY_STATE.OPEN || inst.pinned === true) stats.pinnedCount += 1;
      else if (state === POLICY_STATE.HALF_OPEN) stats.halfOpenCount += 1;
      else stats.closedCount += 1;
    }
  } else {
    stats.pinnedCount = safeNonNeg(safeGet(snap, 'pinnedCount') ?? safeGet(snap, 'pinnedInstanceCount'));
    stats.halfOpenCount = safeNonNeg(safeGet(snap, 'halfOpenCount'));
  }

  const sanitizeList = (list) => {
    let rows;
    try {
      rows = list.slice();
    } catch {
      return [];
    }
    return rows.map((item) => safeInstanceObject(item)).filter(Boolean);
  };
  const snapCircuits = safeGet(snap, 'circuits');
  const snapCircuitList = safeGet(snap, 'circuitList');
  const effectiveStateOf = (inst) => inst.state || inst.phase || (inst.pinned ? POLICY_STATE.OPEN : POLICY_STATE.CLOSED);
  if (Array.isArray(snapCircuits)) stats.circuits = sanitizeList(snapCircuits);
  else if (Array.isArray(snapCircuitList)) stats.circuits = sanitizeList(snapCircuitList);
  else if (hasInstances) stats.circuits = sanitizeList(snapInstances).filter((i) => effectiveStateOf(i) !== POLICY_STATE.CLOSED);

  const snapPinnedInstances = safeGet(snap, 'pinnedInstances');
  if (Array.isArray(snapPinnedInstances)) {
    try {
      stats.pinnedList = snapPinnedInstances.slice();
    } catch {
      stats.pinnedList = [];
    }
  } else stats.pinnedList = stats.circuits.filter((i) => i.pinned || effectiveStateOf(i) === POLICY_STATE.OPEN).map((i) => i.instanceId);

  const snapHalfOpen = safeGet(snap, 'halfOpen');
  if (snapHalfOpen && typeof snapHalfOpen === 'object') {
    stats.halfOpenTrials = safeNonNeg(safeGet(snapHalfOpen, 'trials'));
    stats.halfOpenSuccesses = safeNonNeg(safeGet(snapHalfOpen, 'successes'));
    stats.halfOpenFailures = safeNonNeg(safeGet(snapHalfOpen, 'failures'));
  } else {
    stats.halfOpenTrials = safeNonNeg(safeGet(snap, 'halfOpenTrials'));
    stats.halfOpenSuccesses = safeNonNeg(safeGet(snap, 'halfOpenSuccesses'));
    stats.halfOpenFailures = safeNonNeg(safeGet(snap, 'halfOpenFailures'));
  }
  if (stats.halfOpenTrials === 0 && (stats.halfOpenSuccesses > 0 || stats.halfOpenFailures > 0)) {
    stats.halfOpenTrials = stats.halfOpenSuccesses + stats.halfOpenFailures;
  }
  stats.halfOpenSuccessRate = stats.halfOpenTrials > 0 ? stats.halfOpenSuccesses / stats.halfOpenTrials : 0;
  stats.openCount = stats.pinnedCount;
  return stats;
}

export function summarizeFallbackMetrics(metricsObj = {}, policySnapshot = null) {
  const reasonCounts = normalizeFallbackCounts(metricsObj || {});
  const totalReasonEvents = reasonCounts.reduce((sum, value) => sum + value, 0);
  const nonOkReasonEvents = totalReasonEvents - reasonCounts[0];

  const tiers = deriveTierCounts(metricsObj || {}, reasonCounts);
  const policyStats = extractPolicyStats(policySnapshot);

  const reasonCountsByKey = {};
  const reasonShare = new Array(FALLBACK_REASON_COUNT).fill(0);
  const nonOkShare = new Array(FALLBACK_REASON_COUNT).fill(0);
  const byReason = [];
  const byKey = {};

  for (let code = 0; code < FALLBACK_REASON_COUNT; code += 1) {
    const info = REASON_BY_CODE.get(code);
    const count = reasonCounts[code];
    const share = totalReasonEvents > 0 ? count / totalReasonEvents : 0;
    const shareOfNonOk = nonOkReasonEvents > 0 && code !== 0 ? count / nonOkReasonEvents : 0;
    reasonCountsByKey[info.key] = count;
    reasonShare[code] = share;
    nonOkShare[code] = shareOfNonOk;

    const reportItem = {
      ...info,
      count,
      times: count,
      share,
      ratio: share,
      shareOfNonOk,
      percentage: share * 100,
    };
    byReason.push(reportItem);
    byKey[info.key] = reportItem;
  }

  const topReasons = byReason
    .filter((item) => item.code !== FALLBACK_REASON_CODES.OK && item.count > 0)
    .slice()
    .sort((a, b) => b.count - a.count || a.code - b.code);

  const policyView = policySnapshot ? diagnosePolicySnapshot(policySnapshot) : null;

  return {
    l1: tiers.l1,
    l2: tiers.l2,
    l3: tiers.l3,
    totalUpdates: tiers.total,
    l1HitRate: tiers.l1HitRate,
    l2HitRate: tiers.l2HitRate,
    l3HitRate: tiers.l3HitRate,
    hitRates: {
      l1: tiers.l1HitRate,
      l2: tiers.l2HitRate,
      l3: tiers.l3HitRate,
    },
    tierSource: tiers.source,
    fallbackCounts: reasonCounts,
    fallbackReasonCounts: reasonCounts.slice(),
    fallbackReasons: byKey,
    reasonCountsByKey,
    byReason,
    byKey,
    byCode: byReason.map((item) => ({ ...item })),
    reasonShare,
    nonOkReasonShare: nonOkShare,
    totalFallbackReasons: totalReasonEvents,
    nonOkFallbackReasons: nonOkReasonEvents,
    topReasons,
    pinnedCount: policyStats.pinnedCount,
    pinnedInstanceCount: policyStats.pinnedCount,
    pinnedInstances: policyStats.pinnedList,
    halfOpenCount: policyStats.halfOpenCount,
    openCount: policyStats.openCount,
    closedCount: policyStats.closedCount,
    halfOpenTrials: policyStats.halfOpenTrials,
    halfOpenSuccesses: policyStats.halfOpenSuccesses,
    halfOpenFailures: policyStats.halfOpenFailures,
    halfOpenSuccessRate: policyStats.halfOpenSuccessRate,
    halfOpen: {
      trials: policyStats.halfOpenTrials,
      successes: policyStats.halfOpenSuccesses,
      failures: policyStats.halfOpenFailures,
      successRate: policyStats.halfOpenSuccessRate,
    },
    circuits: policyStats.circuits,
    circuitList: policyStats.circuits,
    diagnosis: policyView,
  };
}

export { FALLBACK_REASON_CODES, FALLBACK_REASON_COUNT, FALLBACK_REASON_KEYS };

export default summarizeFallbackMetrics;
