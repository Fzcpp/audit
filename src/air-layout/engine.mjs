/**
 * air-layout 引擎入口：wasm 能力探测 + 适配器接口 + Rust ABI v2 布局桥接。
 *
 * 运行期布局由 `rust-layout.mjs` 经 `audit_layout_kernel.wasm` 的 `air_layout_*`
 * ABI v2 驱动（`source: 'wasm'`）；本模块保留：
 *   - `probeWasmLayoutSupport(wasmBytes, { WebAssemblyModule })` 能力探测；
 *   - `WASM_MIGRATION_GAPS`：历史 ABI 缺口说明（仅披露）；
 *   - `createWasmLayoutAdapter` / `createLayoutEngine` 适配器接口与结果缓存。
 */

import { createRustLayout, RUST_LAYOUT_SOURCE } from './rust-layout.mjs';
import { AUX_NONE, STYLE_U32, readStyleF32, readStyleU32 } from '../air-contracts/style-contract.mjs';
import { SIDE_TABLE_KIND } from '../air-contracts/style-side-tables-core.mjs';

export const LAYOUT_ENGINE_SOURCE = RUST_LAYOUT_SOURCE;

export const LAYOUT_ENGINE_NAME = 'air-layout';

/** 现有 LK2/AUDIT wasm 的关键导出（用于判定 ABI 是否在场）。 */
export const LK2_ABI_EXPORTS = Object.freeze([
  'audit_input_ptr',
  'audit_style_ptr',
  'audit_aux_ptr',
  'audit_output_ptr',
  'audit_output_stride',
  'audit_status',
  'audit_box_count',
  'audit_session_new',
  'audit_session_free',
  'audit_step',
]);

/** 未来 air-layout 专用 wasm ABI 期望导出（仅探测，本阶段不桥接）。 */
export const FUTURE_AIR_LAYOUT_ABI_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_tree',
  'air_layout_box_ptr',
  'air_layout_box_count',
  'air_layout_box_stride',
  'air_layout_style_record_ptr',
  'air_layout_style_record_stride',
]);

/** 要迁入 Rust 内核需补的精确 API 缺口清单。 */
export const WASM_MIGRATION_GAPS = Object.freeze([
  'style-record-abi: Rust 内核需要直接接收 air-contracts 的 80-word(320B) 扁平 StyleRecord（STYLE_U32 槽位 + UNIT/枚举常量），而非 style_id 指向的 CSS 名/值 JSON 或 90 键 typed wire StyleRecord（crates/audit-layout-kernel/src/style.rs 基于 serde_json::Value 解析）。',
  'flat-node-tree-abi: 需要无状态整树入口，直接接收「节点索引 + 父索引 + 子链 + 每个节点 1 条 StyleRecord + 可选文本 run 句柄」，不再依赖 audit_step 的增量节点记录(64B)、high_water/IS_NEW 约束与 style_id 池。',
  'text-measure-callback: 文本 run 宽度/行框需支持宿主注入的 measureTextRun 结果（每 run 的 width/height/lines[{x,y,w,h}] 输入数组），Rust 侧只做行内流排布与断行，不内置字体度量/TextBundle 编码。',
  'output-rich-boxes: 输出需要逐节点 border-box(x,y,w,h) + content-box(contentX/Y/W/H) + 行框列表 + scrollWidth + 祖先 overflow clipRect 交集 + 每盒 source 标记，现有 stride=12 SoA 列不含 lines/clipRect/scrollWidth。',
  'flex-basis-and-align-self: StyleRecord 无 flex-basis / align-self / align-content 槽位；内核若继续吃 80-word 记录，需要契约先加槽位或由宿主经侧表传入（当前 JS 通过 options.getFlexBasis 注入）。',
  'grid-style-side-table: StyleRecord 无 grid-template-columns/rows、grid-auto-flow、grid-auto-columns/rows、grid-column/row 线与 span、align-self/justify-self 槽位；当前由宿主经 options.getGridStyle(node) 传入原始 CSS 声明对象（camelCase/kebab-case 键，如 {gridTemplateColumns, gridColumn, gridAutoFlow, columnGap, alignItems}；与 air-style StyleResolver#getGridStyle 的结构化 Track[] 侧表 schema 不同，接线需适配器），由 JS 网格算法消费；Rust 内核需契约补槽位或侧表。JS 近似：不支持命名线/具名区域/grid-template-areas/subgrid；repeat(auto-fill|auto-fit) 只算 1 次；fit-content(x)→minmax(auto,x)；单轴显式+隐式轨道上限 1000（超限线号/跨度钳制）；轨道解析嵌套深度上限 32（超限截断）且单次解析子项访问预算 10000；项百分比 width 在 intrinsic contribution 中按 auto；justify/align-content 仅控制 auto 轨道拉伸。',
  'overlap-paint-order: 需要输出确定性绘制/命中序（含 position:fixed 逃逸 overflow 裁剪、absolute 按包含块 padding-box 定位且 clipRect 只沿包含块链交集），现有输出无裁剪/层叠语义字段。',
  'pseudo-element-box-layout: ::before/::after 生成内容盒由 JS 引擎按宿主回调 options.getPseudoStyle / options.getPseudoBox / options.getPseudoContent 合成（伪元素 StyleRecord + 内容文本经 measureTextRun 测量，作为源元素首/尾子项进入块/行内/flex/grid/定位/裁剪流程），结果在 result.pseudos 以 Map<originNode, Map<"::before"|"::after", LayoutBox>> 暴露；Rust ABI 需增加按源节点的伪元素样式/内容输入通道与伪元素盒输出记录。',
  'aspect-ratio-and-replaced-intrinsic: StyleRecord 无 aspect-ratio 槽位，JS 经 options.getAspectRatio(node) / style 字符串字段注入（M813）；替换元素固有尺寸经节点 naturalWidth/naturalHeight 或 options.getIntrinsicSize(node) 注入。M841 起 JS 侧另行从内联 `<svg>` 的 viewBox 与 width/height 属性推导固有尺寸/固有比。Rust ABI 需契约补 aspect-ratio 槽位（或侧表）与按节点的固有尺寸输入通道。',
  'sticky-positioning: position:sticky（枚举 4）在 Rust 内核无任何处理；JS 侧 M845 Phase A 按静态流位置布局并在结果旁带 sticky 侧带元数据（静态边框盒 / margin 盒 / 已解析 inset px 或 null / 父 content-box 钳制 CB / inset 解析 CB / 子树记录区间），滚动期位移由宿主 scroll 层计算。Rust 迁移需补 sticky 枚举的流内收集语义与同一侧带输出通道，或显式把 sticky 子树委托给 JS 引擎。',
  'table-layout-formatting: Rust 内核无表格格式化上下文（匿名盒 fixup、行优先占用放置、colspan/rowspan 展开、fixed/auto 列宽分配、border-separate 间距几何、caption 布局）；JS 侧 M868 已按 raw display（9..18，快照保留 rawDisplay、display 仍归一 BLOCK）分派 layoutTable，表格属性经 options.getTableStyle / getTableSpan 旁路通道注入（M858 五字段契约），collapse 冲突解析与折叠边框绘制未实现。Rust 迁移需补表格计划/放置输入通道与同一侧带输出通道，或显式把表格子树委托给 JS 引擎。',
]);

function isExportObject(exportsObj) {
  return !!exportsObj && typeof exportsObj === 'object';
}

function hasAllExports(exportsObj, names) {
  if (!isExportObject(exportsObj)) return false;
  for (let i = 0; i < names.length; i++) {
    if (exportsObj[names[i]] === undefined) return false;
  }
  return true;
}

/**
 * 探测 wasm 侧布局能力。永不抛错（除入参本身非法），失败落在返回对象的 available/reason 字段。
 * @param {ArrayBuffer|Uint8Array|object|null|undefined} wasmBytes
 * @param {{ WebAssemblyModule?: object }} [options]
 */
export function probeWasmLayoutSupport(wasmBytes, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const WA = opts.WebAssemblyModule || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
  const result = {
    provided: wasmBytes != null,
    available: false,
    validWasm: false,
    instantiated: false,
    lk2Abi: false,
    airLayoutAbi: false,
    usableForAirStyleTree: false,
    exports: [],
    missingLk2Exports: LK2_ABI_EXPORTS.slice(),
    missingAirLayoutExports: FUTURE_AIR_LAYOUT_ABI_EXPORTS.slice(),
    reason: '',
    gaps: WASM_MIGRATION_GAPS,
  };
  if (wasmBytes == null) {
    result.reason = 'NO_WASM_BYTES';
    return result;
  }
  if (!WA || typeof WA.Module !== 'function' || typeof WA.Instance !== 'function') {
    result.reason = 'NO_WEBASSEMBLY_MODULE';
    return result;
  }
  let exportsObj = null;
  try {
    let mod;
    if (typeof WA.Module === 'function' && wasmBytes instanceof WA.Module) {
      mod = wasmBytes;
    } else {
      mod = new WA.Module(wasmBytes);
    }
    result.validWasm = true;
    const instance = new WA.Instance(mod, {});
    exportsObj = instance && instance.exports ? instance.exports : null;
    result.instantiated = !!exportsObj;
  } catch (err) {
    result.reason = result.validWasm ? 'INSTANTIATION_FAILED' : 'INVALID_WASM';
    result.error = String((err && err.message) || err || 'wasm error');
    return result;
  }
  if (!isExportObject(exportsObj)) {
    result.reason = 'NO_EXPORTS';
    return result;
  }
  const names = Object.keys(exportsObj);
  result.exports = names;
  result.missingLk2Exports = LK2_ABI_EXPORTS.filter((n) => exportsObj[n] === undefined);
  result.missingAirLayoutExports = FUTURE_AIR_LAYOUT_ABI_EXPORTS.filter((n) => exportsObj[n] === undefined);
  result.lk2Abi = result.missingLk2Exports.length === 0;
  result.airLayoutAbi = result.missingAirLayoutExports.length === 0;
  if (result.airLayoutAbi) {
    result.reason = 'AIR_LAYOUT_ABI_DETECTED_NOT_BRIDGED';
  } else if (result.lk2Abi) {
    result.reason = 'LK2_ABI_INCOMPATIBLE_WITH_AIR_STYLE_RECORD';
  } else {
    result.reason = 'UNKNOWN_WASM_ABI';
  }
  // 探测仅披露能力；运行期布局始终由 rust-layout（ABI v2）驱动。
  result.usableForAirStyleTree = false;
  return result;
}

/**
 * wasm 适配器接口（保留）。返回对接 Rust ABI v2 的布局引擎；wasm 探测结果写入 capabilities。
 * @param {{ wasmBytes?: any, WebAssemblyModule?: object, getStyleRecord?: Function, styleOf?: Function, measureTextRun?: Function, getFlexBasis?: Function, getGridStyle?: Function, getRootFontSize?: Function, rootFontSize?: number, getMarginAuto?: Function, getVerticalAlign?: Function, getAspectRatio?: Function, getIntrinsicSize?: Function, getPseudoStyle?: Function, getPseudoBox?: Function, getPseudoContent?: Function, getTableStyle?: Function, getTableSpan?: Function }} [options]
 */
export function createWasmLayoutAdapter(options = {}) {
  return createLayoutEngine(options);
}

/**
 * 创建布局引擎。返回对象：
 *   - `layoutTree(rootNode, { getStyleRecord, viewport, measureTextRun?, getFlexBasis?, getGridStyle?, getRootFontSize?, rootFontSize?, getMarginAuto?, getVerticalAlign?, getAspectRatio?, getIntrinsicSize?, getPseudoStyle?, getPseudoBox?, getPseudoContent?, getTableStyle?, getTableSpan? })`
 *     → `{ nodes: Map<node, LayoutBox>, pseudos: Map<originNode, Map<'::before'|'::after', LayoutBox>>, sticky: Map<node, StickyMeta>, source: 'wasm', stats }`（`sticky` 为 M845 Phase A 旁带元数据：sticky 盒按流内静态位置布局、inset 不平移 `LayoutBox`，元数据含静态边框盒 / margin 盒 / 解析后 inset（px 或 null）/ 父 content-box 钳制 CB / inset 解析 CB / 子树 `[start,end)` 记录区间；滚动期位移由宿主 scroll 层计算）
 *   - `layoutPseudos(rootNode, options)` → 仅返回本次布局的 `pseudos` Map（等价于 `layoutTree(...).pseudos`）
 *   - `layoutSticky(rootNode, options)` → 仅返回本次布局的 `sticky` Map（等价于 `layoutTree(...).sticky`，M845）
 *   - `getLayoutBox(node)` / `layoutOf(node)` → 最近一次成功布局的盒（未布局返回 `null`）；`layoutBoxes()` → 新鲜 `Map<node, LayoutBox>` 快照（key 集合与最近一次 `result.nodes` 完全一致）。查找顺序：先按对象身份直接命中 `result.nodes`（两个活对象共享同一 `nodeId` 也绝不混淆）；若实参是节点形态对象（带 `nodeType`/`tag`/`children`/`record`/`style` 等）但未在 `result.nodes` 中，返回 `null`（已脱离当前树或从未参与本趟布局的节点绝不顶替同 `nodeId` 的其他节点）；纯 `nodeId` 标识（整数实参或裸 `{ nodeId }` 对象）在当前 pass 内 `nodeId` 唯一时解析到对应节点（`nodeId` 重复时返回 `null`）。别名对象与历史节点不会混入 `layoutBoxes()` 的 key。
 *   - `invalidateCache()`：清缓存并回退到「未布局」状态（`getLayoutBox` 返回 `null`、`layoutBoxes()` 为空 Map），下次 `layoutTree` 必定重跑。
 *   - 结果缓存（M1044）：同根、同 viewport 尺寸、同 `rootFontSize`/`textOverflow` 默认值、相同节点拓扑且全部输入快照未变时，`layoutTree` 直接返回缓存结果（同一 `result`/`nodes`/`box` 引用稳定，`layoutPasses` 不增长，`cacheHits` 计数）。快照覆盖全部 80 字 StyleRecord（`ArrayBuffer`/`{buffer}`/TypedArray/`{buffer,f32,u32}` 统一视图读取）、文本（`text`/`textContent`/`data`/`nodeValue`）、布局引擎读取的 style 字符串/简写/数组字段（含 `marginLeft` 等 camelCase 与数组简写）、`pseudoMarginAuto` 等旁路字段、SVG viewBox/尺寸与表格 span 属性、`TRANSFORM_REF` 引用的侧表条目值快照。各 hook 在 miss 布局时按 `rust` 引擎**实际发起的调用**录制参数与返回值：effective hook 函数引用不变时不重放（同函数闭包内部状态变化请传 `dirtyNodes`）；函数引用变化（如 assembly/runtime 每趟新建的包装闭包）时只重放已录制调用，返回值一致才命中（因此不会多调用原本不会触发的 hook，也不改变伪元素启用门等契约）。非空 `dirtyNodes`（数组/Set/Map 等）或 `invalidateCache()` 强制重跑。注意：`measureTextRun` 内部闭包状态变化无法被缓存感知——宿主应传 `dirtyNodes` 强制失效。
 *   - `getStats()` → `{ nodeCount, measuredTextNodes, layoutPasses, cacheHits, cacheMisses, dirtyForced }`（`layoutPasses` 为底层 Rust 引擎真实布局趟数，缓存命中不增长）
 *   - `resetStats()`（清零统计计数，不清布局缓存；`invalidateCache()` 才清缓存）
 *   - `getCapabilities()` → `{ engine, source, wasm: probeResult, gaps }`
 *   - `source`（'wasm'）
 *
 * `getStyleRecord(node)` 优先于同义别名 `styleOf(node)`（runtime 注入名），两者都可作为
 * 引擎级默认或单次调用参数；都缺省时默认样式源探查节点字段 `styleRecord`>`record`>`style`
 * 的真实 StyleRecord（M794）。
 * `measureTextRun({ text, style, record, maxWidth?, availableWidth? })` 在行内格式化时收到包含块
 * content 宽度（`maxWidth` 与 `availableWidth` 同值）；返回 `{ width, height, lines? }`。
 * `getMarginAuto(node)` 可返回对象 / 数组 / 字符串（CSS 简写或边名列表）/ 布尔 `true` 以标记
 * auto margin；也可由 StyleRecord 的 NaN margin 槽位或 style 字符串字段提供（见 rust-layout.mjs）。
 * 伪元素回调 `getPseudoStyle(originNode, '::before'|'::after')` 返回伪元素 StyleRecord（或
 * `{ style, content?, marginAuto? }` 描述对象）；`getPseudoBox` 为同一契约别名（优先于 getPseudoStyle）；
 * `getPseudoContent(originNode, pseudo)` 返回 CSS content / 原始文本 / `{ content | text }`。伪元素盒
 * 以源元素首（::before）/尾（::after）子项参与布局并写入 `pseudos`；未提供伪元素回调时 `pseudos` 为空
 * Map 且节点布局与旧行为一致。`measureTextRun`、`getMarginAuto`、`getVerticalAlign`、`getPseudoStyle`、`getPseudoBox`、
 * `getPseudoContent` 均可作为引擎级默认，被单次 `layoutTree` 调用参数覆盖。
 * `getVerticalAlign(node)` 返回 `baseline|top|middle|bottom|text-top|text-bottom`
 * 字符串（M658 旁路通道，未声明/空串偏移为 0，显式 `baseline` 对齐行基线），也可由 style 字符串字段给出（见 rust-layout.mjs）。
 * `getAspectRatio(node)` 返回 CSS `aspect-ratio` 声明（M813 旁路通道，`16 / 9` / `2` / 数字 /
 * 描述对象，或 style 字符串字段 `aspectRatio`/`aspect-ratio`）；`getIntrinsicSize(node)` 返回替换元素
 * 固有尺寸 `{ width, height }`（或节点 `naturalWidth`/`naturalHeight`）。两者均可作为引擎级默认。
 * `getTableStyle(node)` 返回表格五属性（M868 旁路通道，`{ tableLayout, borderCollapse,
 * borderSpacing, captionSide, emptyCells }`，M858 side-record 契约）；`getTableSpan(node)`
 * 返回 `{ colspan|colSpan, rowspan|rowSpan }` 或 `[colspan, rowspan]`；两者也可经 style
 * 字符串字段给出（见 rust-layout.mjs）。两者均可作为引擎级默认，被单次调用参数覆盖。
 */
export function createLayoutEngine(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rust = createRustLayout({
    getStyleRecord: opts.getStyleRecord,
    styleOf: opts.styleOf,
    getStyleRecordV2: opts.getStyleRecordV2,
    getStyleRecordV2SideTables: opts.getStyleRecordV2SideTables,
    sideTablesV2: opts.sideTablesV2,
    measureTextRun: opts.measureTextRun,
    getFlexBasis: opts.getFlexBasis,
    getGridStyle: opts.getGridStyle,
    getRootFontSize: opts.getRootFontSize,
    rootFontSize: opts.rootFontSize,
    getMarginAuto: opts.getMarginAuto,
    getVerticalAlign: opts.getVerticalAlign,
    getAspectRatio: opts.getAspectRatio,
    getIntrinsicSize: opts.getIntrinsicSize,
    getPseudoStyle: opts.getPseudoStyle,
    getPseudoBox: opts.getPseudoBox,
    getPseudoContent: opts.getPseudoContent,
    getFlexStyle: opts.getFlexStyle,
    getAlignSelf: opts.getAlignSelf,
    getAlignContent: opts.getAlignContent,
    getFlexOrder: opts.getFlexOrder,
    getTableStyle: opts.getTableStyle,
    getTableSpan: opts.getTableSpan,
    getMathLengthDecomps: opts.getMathLengthDecomps,
    mathLengthDecomps: opts.mathLengthDecomps,
    layoutWasmBytes: opts.layoutWasmBytes,
    layoutWasmExports: opts.layoutWasmExports,
    layoutExports: opts.layoutExports,
    layoutCore: opts.layoutCore,
    core: opts.core,
    unifiedCore: opts.unifiedCore,
    coreExports: opts.coreExports,
    wasmExports: opts.wasmExports,
    exports: opts.exports,
    layoutInstance: opts.layoutInstance,
    layoutWasmInstance: opts.layoutWasmInstance,
    wasmInstance: opts.wasmInstance,
    instance: opts.instance,
    layoutWasmModule: opts.layoutWasmModule,
    wasmBytes: opts.wasmBytes,
    wasmModule: opts.wasmModule,
    memory: opts.memory,
    sharedMemory: opts.sharedMemory,
    wasmMemory: opts.wasmMemory,
    layoutMemory: opts.layoutMemory,
    coreMemory: opts.coreMemory,
    WebAssemblyModule: opts.WebAssemblyModule,
    webAssemblyModule: opts.webAssemblyModule,
    viewport: opts.viewport,
    sideTables: opts.sideTables,
    getSideTables: opts.getSideTables,
  });
  const wasmProbe = probeWasmLayoutSupport(opts.wasmBytes, {
    WebAssemblyModule: opts.WebAssemblyModule,
  });
  const capabilities = {
    engine: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    wasm: wasmProbe,
    gaps: WASM_MIGRATION_GAPS,
  };

  // -- M1044: result cache + per-result box lookup --------------------------
  let cache = null;
  let lastResult = null;
  let lastById = null;
  let cacheHits = 0;
  let cacheMisses = 0;
  let dirtyForced = 0;
  const HOOK_NAMES = [
    'getFlexBasis', 'getGridStyle', 'getMarginAuto', 'getVerticalAlign', 'getAspectRatio',
    'getIntrinsicSize', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder',
    'getTableStyle', 'getTableSpan', 'getTextOverflow', 'getPseudoStyle', 'getPseudoBox',
    'getPseudoContent', 'getRootFontSize', 'getStyleRecordV2',
    'getMathLengthDecomps', 'getTextStyle',
  ];
  const hookSources = HOOK_NAMES;

  function safeGet(obj, key) {
    try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
  }
  function isTextLike(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number') return node.nodeType === 3;
    if (node.type === 'text' || node.type === '#text') return true;
    if (typeof node.text === 'string') {
      const kids = node.childNodes !== undefined ? node.childNodes : node.children;
      return !(kids && typeof kids.length === 'number' && kids.length > 0);
    }
    return false;
  }
  function childListOf(node) {
    if (!node || typeof node !== 'object') return null;
    const list = node.childNodes !== undefined ? node.childNodes : node.children;
    return list && typeof list.length === 'number' ? list : null;
  }
  function nodeTextOf(node) {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.text === 'string') return node.text;
    if (typeof node.textContent === 'string') return node.textContent;
    if (typeof node.data === 'string') return node.data;
    if (typeof node.nodeValue === 'string') return node.nodeValue;
    return '';
  }
  function collectNodes(root) {
    const out = [];
    const seen = new Set();
    const stack = [root];
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      out.push(node);
      if (isTextLike(node)) continue;
      const kids = childListOf(node);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }
  function isStyleRecordLike(value) {
    if (!value || typeof value !== 'object') return false;
    if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
    if (ArrayBuffer.isView(value)) return true;
    const bufIsAB = value.buffer instanceof ArrayBuffer
      || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
    if (bufIsAB && (!value.u32 || !value.f32)) return true;
    return !!value.f32 && !!value.u32 && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
  }
  // Raw 80-word snapshot via style-contract views (resolveViews parity for
  // ArrayBuffer / TypedArray / {buffer} / {buffer,f32,u32}). Raw u32 words
  // preserve every float bit pattern (NaN payloads, -0) and require no string
  // building. Reads all 80 words once per record into a flat per-tree array.
  function fillRecordWords(out, offset, record) {
    if (record == null || typeof record !== 'object') {
      for (let i = 0; i < 80; i++) out[offset + i] = 0xffffffff;
      return false;
    }
    try {
      let u32 = null;
      if (record instanceof ArrayBuffer || Object.prototype.toString.call(record) === '[object ArrayBuffer]') {
        if (record.byteLength >= 320) u32 = new Uint32Array(record, 0, 80);
      } else if (ArrayBuffer.isView(record)) {
        if (record.byteLength >= 320) u32 = new Uint32Array(record.buffer, record.byteOffset, 80);
      } else if (record.buffer instanceof ArrayBuffer && (!record.u32 || !record.f32)) {
        if (record.buffer.byteLength >= 320) u32 = new Uint32Array(record.buffer, 0, 80);
      } else if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= 80) {
        u32 = record.u32;
      }
      if (u32) {
        for (let i = 0; i < 80; i++) out[offset + i] = u32[i] >>> 0;
        return true;
      }
    } catch (_e) { /* fall through to style-contract readers */ }
    try {
      for (let i = 0; i < 80; i++) out[offset + i] = readStyleU32(record, i) >>> 0;
      return true;
    } catch (_e) {
      for (let i = 0; i < 80; i++) out[offset + i] = 0xffffffff;
      return false;
    }
  }
  function scalarValue(v, depth) {
    if (v == null) return v === null ? null : undefined;
    const t = typeof v;
    if (t !== 'object') return t === 'string' || t === 'number' || t === 'boolean' ? v : String(v);
    return scalarText(v, depth);
  }
  function fieldValue(v) {
    return v == null || v === '' ? null : scalarValue(v, 3);
  }

  function recordBitsText(record) {
    try {
      let s = '';
      for (let i = 0; i < 80; i++) s += readStyleU32(record, i).toString(36) + '.';
      return s;
    } catch (_e) { return 'rec-err'; }
  }
  function styleFieldsPartsText(source) {
    const parts = [];
    styleFieldsParts(source, parts, 0);
    return parts.join('|');
  }
  function scalarText(v, depth) {
    if (v == null) return '';
    const t = typeof v;
    if (t === 'string') return v;
    if (t === 'number') return Number.isNaN(v) ? 'NaN' : String(v);
    if (t === 'boolean' || t === 'bigint') return String(v);
    if (t !== 'object') return '';
    if (isStyleRecordLike(v)) return 'SR:' + recordBitsText(v) + '|' + styleFieldsPartsText(v);
    if (ArrayBuffer.isView(v)) {
      const len = Math.min(v.length, 64);
      let s = 'TA:';
      for (let i = 0; i < len; i++) s += String(v[i]) + ',';
      return s;
    }
    if (v instanceof ArrayBuffer || Object.prototype.toString.call(v) === '[object ArrayBuffer]') {
      return 'AB:' + new Uint32Array(v, 0, Math.min(80, Math.floor(v.byteLength / 4))).join(',');
    }
    if (depth <= 0) return 'obj';
    if (Array.isArray(v)) {
      let s = '[';
      for (let i = 0; i < v.length && i < 64; i++) s += scalarText(v[i], depth - 1) + ',';
      return s + ']';
    }
    let s = '{';
    try {
      const keys = Object.keys(v).sort();
      for (let i = 0; i < keys.length && i < 64; i++) s += keys[i] + ':' + scalarText(safeGet(v, keys[i]), depth - 1) + ',';
    } catch (_e) { return s + 'err'; }
    return s + '}';
  }

  const MARGIN_ALIAS_KEYS = [
    'top', 'mt', 'marginTop', 'margin-top',
    'right', 'mr', 'marginRight', 'margin-right',
    'bottom', 'mb', 'marginBottom', 'margin-bottom',
    'left', 'ml', 'marginLeft', 'margin-left',
    'block-start', 'block-end', 'inline-start', 'inline-end', 'marginAll', 'margins',
  ];
  const STYLE_DIRECT_KEYS = [
    'aspectRatio', 'aspect-ratio', 'verticalAlign', 'vertical-align',
    'textOverflow', 'text-overflow', 'alignSelf', 'align-self', 'alignContent', 'align-content',
    'order', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
    'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
    'margin',
    ...MARGIN_ALIAS_KEYS,
  ];
  const MARGIN_LOWER_KEYS = new Set([
    'margin', 'marginall',
    'top', 'mt', 'margintop', 'margin-top',
    'right', 'mr', 'marginright', 'margin-right',
    'bottom', 'mb', 'marginbottom', 'margin-bottom',
    'left', 'ml', 'marginleft', 'margin-left',
    'block-start', 'block-end', 'inline-start', 'inline-end',
  ]);
  function styleFieldsParts(source, sink, depth) {
    if (source == null || depth > 3) return;
    if (typeof source === 'string') {
      if (source) sink.push('#css', source);
      return;
    }
    if (typeof source !== 'object') return;
    try {
      for (let i = 0; i < STYLE_DIRECT_KEYS.length; i++) {
        const key = STYLE_DIRECT_KEYS[i];
        const val = fieldValue(source[key]);
        if (val !== null && val !== undefined && val !== '') sink.push(key, val);
      }
      const css = source.cssText;
      if (typeof css === 'string') {
        if (css) sink.push('#css', css);
      }
      if (typeof source.getPropertyValue === 'function') {
        const gp = source.getPropertyValue;
        for (let i = 0; i < GP_PROPS.length; i++) {
          const prop = GP_PROPS[i];
          try {
            const v = gp.call(source, prop);
            if (typeof v === 'string' && v.trim()) sink.push('gp:' + prop, v);
          } catch (_e) { /* ignore */ }
        }
      }
      try {
        const keys = Object.keys(source);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (!MARGIN_LOWER_KEYS.has(key.trim().toLowerCase())) continue;
          const val = fieldValue(source[key]);
          if (val !== null && val !== undefined && val !== '') sink.push(key, val);
        }
      } catch (_e) { /* ignore */ }
      const margins = source.margins;
      if (margins && typeof margins === 'object' && margins !== source) {
        styleFieldsParts(margins, sink, depth + 1);
      }
    } catch (_e) { sink.push('#err'); }
  }
  const GP_PROPS = [
    'aspect-ratio', 'vertical-align', 'text-overflow', 'align-self', 'align-content', 'order',
    'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
    'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  ];

  const NODE_EXTRA_KEYS = [
    'pseudoAspectRatio', 'aspectRatio', 'pseudoVerticalAlign', 'verticalAlign',
    'pseudoMarginAuto', 'textOverflow', 'text-overflow',
    'alignSelf', 'alignContent', 'order', 'tableStyle',
    'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
    'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
    'naturalWidth', 'naturalHeight',
    'colSpan', 'colspan', 'columnSpan', 'COLSPAN', 'rowSpan', 'rowspan', 'ROWSPAN', 'span', 'SPAN',
    'viewBox',
  ];
  const SVG_ATTR_NAMES = ['viewbox', 'width', 'height'];
  const SPAN_ATTR_NAMES = ['colspan', 'rowspan', 'colSpan', 'rowSpan', 'span'];
  const SPAN_MAP_KEYS = ['colspan', 'colSpan', 'rowspan', 'rowSpan', 'span'];
  const AT_KEYS = NODE_EXTRA_KEYS.map((k) => '@' + k);
  function styleFieldsOfNode(node, record) {
    const parts = [];
    try {
      styleFieldsParts(record, parts, 0);
      const style = node.style;
      if (style !== record) styleFieldsParts(style, parts, 0);
      const styleRecord = node.styleRecord;
      if (styleRecord !== record && styleRecord !== style) styleFieldsParts(styleRecord, parts, 0);
      const recordField = node.record;
      if (recordField !== record && recordField !== style && recordField !== styleRecord) styleFieldsParts(recordField, parts, 0);
      for (let i = 0; i < NODE_EXTRA_KEYS.length; i++) {
        const v = fieldValue(node[NODE_EXTRA_KEYS[i]]);
        if (v !== null && v !== undefined && v !== '') parts.push(AT_KEYS[i], v);
      }
      const tag = node._tagLower || node.tagName || node.tag || node.localName || node.nodeName;
      const isSvg = typeof tag === 'string' && tag.length === 3 && tag.toLowerCase() === 'svg';
      const hasGetAttr = typeof node.getAttribute === 'function';
      if (isSvg && hasGetAttr) {
        for (let i = 0; i < SVG_ATTR_NAMES.length; i++) {
          const name = SVG_ATTR_NAMES[i];
          const v = node.getAttribute(name);
          parts.push(SVG_ATTR_NAMES[i], v == null ? '' : String(v));
        }
      }
      if (hasGetAttr) {
        for (let i = 0; i < SPAN_ATTR_NAMES.length; i++) {
          const v = node.getAttribute(SPAN_ATTR_NAMES[i]);
          if (v !== null && v !== undefined && v !== '') parts.push(SPAN_ATTR_NAMES[i], v);
        }
      }
      if (isSvg) {
        const maps = [node._attrs, node.attributes];
        for (let m = 0; m < 2; m++) {
          const map = maps[m];
          if (!map || typeof map !== 'object') continue;
          try {
            if (map instanceof Map || typeof map.keys === 'function') {
              for (const k of map.keys()) {
                const lk = String(k).toLowerCase();
                if (lk === 'viewbox' || lk === 'width' || lk === 'height') parts.push('#sm', lk, map.get(k));
              }
            } else {
              const oks = Object.keys(map);
              for (let oi = 0; oi < oks.length; oi++) {
                const lk = String(oks[oi]).toLowerCase();
                if (lk === 'viewbox' || lk === 'width' || lk === 'height') parts.push('#sm', lk, map[oks[oi]]);
              }
            }
          } catch (_e) { /* ignore */ }
        }
      }
      const am = node.attributes;
      const am2 = node._attrs;
      for (let m = 0; m < SPAN_MAP_KEYS.length; m++) {
        const k = SPAN_MAP_KEYS[m];
        const v1 = am instanceof Map ? am.get(k) : am && typeof am === 'object' ? am[k] : undefined;
        const v2 = am2 instanceof Map ? am2.get(k) : am2 && typeof am2 === 'object' ? am2[k] : undefined;
        if (v1 !== undefined && v1 !== null && v1 !== '') parts.push('#m1', k, v1);
        if (v2 !== undefined && v2 !== null && v2 !== '') parts.push('#m2', k, v2);
      }
    } catch (_e) { parts.push('#node-err'); }
    return parts;
  }
  function fieldsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (x !== y && !(typeof x === 'number' && typeof y === 'number' && Number.isNaN(x) && Number.isNaN(y))) return false;
    }
    return true;
  }

  function styleGetterOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof co.getStyleRecord === 'function') return co.getStyleRecord;
    if (typeof co.styleOf === 'function') return co.styleOf;
    if (typeof opts.getStyleRecord === 'function') return opts.getStyleRecord;
    if (typeof opts.styleOf === 'function') return opts.styleOf;
    return null;
  }
  function defaultRecordOf(node) {
    const keys = ['styleRecord', 'record', 'style'];
    for (let i = 0; i < keys.length; i++) {
      const cand = safeGet(node, keys[i]);
      if (isStyleRecordLike(cand)) return cand;
    }
    return null;
  }
  function recordFor(node, getter) {
    if (getter) {
      try { return getter(node); } catch (_e) { return undefined; }
    }
    return defaultRecordOf(node);
  }

  function effectiveHook(callOptions, name) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, name);
    if (typeof v === 'function') return v;
    const dv = safeGet(opts, name);
    return typeof dv === 'function' ? dv : null;
  }
  function viewportOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    let vp = safeGet(co, 'viewport');
    if (!vp || typeof vp !== 'object') vp = safeGet(opts, 'viewport');
    if (!vp || typeof vp !== 'object') return null;
    // M1308: normalize the whole viewport surface that can influence layout
    // or cache reuse: scroll aliases {scrollLeft, scrollTop} fold into
    // scrollX/scrollY with the canonical field winning when present, and
    // dpr participates in the reuse key (assembly's sameViewport compares
    // width/height/dpr) so a pure dpr change cannot serve stale boxes.
    const scrollX = vp.scrollX !== undefined && vp.scrollX !== null ? Number(vp.scrollX) : Number(safeGet(vp, 'scrollLeft'));
    const scrollY = vp.scrollY !== undefined && vp.scrollY !== null ? Number(vp.scrollY) : Number(safeGet(vp, 'scrollTop'));
    const dpr = vp.dpr !== undefined && vp.dpr !== null ? Number(vp.dpr) : undefined;
    return { width: Number(vp.width), height: Number(vp.height), scrollX, scrollY, dpr };
  }
  function rootFontSizeOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, 'rootFontSize');
    if (v !== undefined && v !== null) return Number(v);
    const dv = safeGet(opts, 'rootFontSize');
    if (dv !== undefined && dv !== null) return Number(dv);
    return undefined;
  }
  function textOverflowDefaultOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, 'textOverflow');
    return v !== undefined ? v : safeGet(opts, 'textOverflow');
  }

  // StyleRecord v2: 128-word rows; ref words 108..119 address the typed
  // side tables (SIDE_TABLE_KIND order). rust-layout reads all 128 words,
  // so the cache fingerprint must cover every word, not just v1's 80.
  const V2_WORDS = 128;
  const V2_REF_FIRST = 108;
  const V2_REF_COUNT = SIDE_TABLE_KIND.length;
  function fillV2Words(out, offset, record) {
    // Mirrors rust-layout readV2Words acceptance: Uint32Array / {u32} /
    // ArrayBuffer / other integer views with word0 === 0 and reserved
    // words 120..127 === 0. Returns false (zero-filled) otherwise so a
    // v2-only mutation that flips validity still misses the cache.
    for (let i = 0; i < V2_WORDS; i++) out[offset + i] = 0xffffffff;
    if (!record || typeof record !== 'object') return false;
    try {
      let w = null;
      if (record instanceof Uint32Array && record.length >= V2_WORDS) w = record;
      else if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= V2_WORDS) w = record.u32;
      else if (record instanceof ArrayBuffer && record.byteLength >= V2_WORDS * 4) w = new Uint32Array(record, 0, V2_WORDS);
      else if (ArrayBuffer.isView(record) && record.byteLength >= V2_WORDS * 4 && !(record instanceof Float32Array)) {
        w = new Uint32Array(record.buffer, record.byteOffset, V2_WORDS);
      }
      if (!w || w.length < V2_WORDS || (w[0] >>> 0) !== 0) return false;
      for (let i = 120; i < 128; i++) if ((w[i] >>> 0) !== 0) return false;
      for (let i = 0; i < V2_WORDS; i++) out[offset + i] = w[i] >>> 0;
      return true;
    } catch (_e) { return false; }
  }
  function v2GetterOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = effectiveHook(co, 'getStyleRecordV2');
    return v;
  }
  function v2RecordFor(node, getter, v1WordsRow, v1Ok, v1Record) {
    // Mirror rust-layout resolveStyleFor precedence exactly:
    // 1) the v1-channel record itself wins when it carries >=128 valid
    //    v2 words (readV2Words acceptance: word0 === 0, words 120..127
    //    === 0) — hooked/stamped v2 are never consulted in that case;
    // 2) else hooked v2 wins; 3) else stamped v2 wins only when the
    //    stamped source (node.styleRecord) is absent/equal to the hooked
    //    v1 record or its v1 words equal the v1 record's; 4) else the
    //    v1 words convert. View {buffer}/ArrayBuffer records compare by
    //    identity here (same object => same words); a fresh-but-equal
    //    view object on the next pass would fall through to v1
    //    conversion — still a miss-safe fingerprint because the v1 row
    //    is fingerprinted separately.
    const carriesRecord = v1Record == null ? defaultRecordOf(node) : v1Record;
    if (carriesRecord != null && typeof carriesRecord === 'object') {
      const probe = new Uint32Array(V2_WORDS);
      if (fillV2Words(probe, 0, carriesRecord)) return [carriesRecord, null];
    }
    let hooked = null;
    if (getter) {
      try { hooked = getter(node, null); } catch (_e) { hooked = null; }
    }
    if (hooked) return [hooked, null];
    const stamped = safeGet(node, 'styleRecordV2');
    if (!stamped) return [null, null];
    // Swallow-check: stamped accepted only in the no-v1 / matching-v1 cases.
    if (!v1Ok) return [null, stamped];
    const stampedSource = safeGet(node, 'styleRecord');
    if (!stampedSource) return [null, stamped];
    const a = new Uint32Array(80);
    const b = new Uint32Array(80);
    const aOk = fillRecordWords(a, 0, stampedSource);
    const bOk = fillRecordWords(b, 0, v1WordsRow);
    void bOk;
    if (aOk) {
      let equal = true;
      for (let i = 0; i < 80; i++) if (a[i] !== v1WordsRow[i]) { equal = false; break; }
      if (equal) return [null, stamped];
    }
    return [null, null];
  }
  function sideTablesV2Of(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof safeGet(co, 'getStyleRecordV2SideTables') === 'function') {
      try { return co.getStyleRecordV2SideTables() || null; } catch (_e) { return null; }
    }
    if (safeGet(co, 'sideTablesV2') !== undefined) return safeGet(co, 'sideTablesV2') || null;
    if (typeof safeGet(opts, 'getStyleRecordV2SideTables') === 'function') {
      try { return opts.getStyleRecordV2SideTables() || null; } catch (_e) { return null; }
    }
    return safeGet(opts, 'sideTablesV2') || null;
  }
  function sideTablesFnOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof safeGet(co, 'getSideTables') === 'function') return safeGet(co, 'getSideTables');
    if (safeGet(co, 'sideTables') !== undefined) return safeGet(co, 'sideTables');
    if (typeof safeGet(opts, 'getSideTables') === 'function') return safeGet(opts, 'getSideTables');
    return safeGet(opts, 'sideTables');
  }
  function typedRowIsArrayForm(table) {
    return Array.isArray(table);
  }
  function typedEntryDesc(tables, kind, ref) {
    // 1-based ids into SIDE_TABLE_KIND arrays. Descriptor is a canonical
    // scalarText serialization (depth-bounded, sorted keys) so in-place
    // row mutations miss. Returns 'none'/'missing'/'err' sentinels.
    if (!tables || typeof tables !== 'object') return 'none';
    let table;
    try { table = tables[kind]; } catch (_e) { return 'err'; }
    if (!table || typeof table !== 'object') return 'none';
    let entry;
    try {
      if (typedRowIsArrayForm(table)) {
        if (!(ref >= 1 && ref <= table.length)) return 'missing';
        entry = table[ref - 1];
      } else if (ArrayBuffer.isView(table)) {
        entry = table[ref - 1];
      } else if (typeof table.get === 'function') {
        entry = table.get(ref);
      } else if (Object.prototype.hasOwnProperty.call(table, ref)) {
        entry = table[ref];
      } else if (Object.prototype.hasOwnProperty.call(table, ref - 1)) {
        entry = table[ref - 1];
      } else return 'missing';
    } catch (_e) { return 'err'; }
    if (entry == null) return 'none';
    return scalarText(entry, 4);
  }
  function typedSideEntries(tables, refsByKind) {
    // refsByKind: array of [kind, ref] (unique, sorted by kind then ref).
    const out = new Array(refsByKind.length);
    for (let i = 0; i < refsByKind.length; i++) {
      out[i] = typedEntryDesc(tables, refsByKind[i][0], refsByKind[i][1]);
    }
    return out;
  }

  function transformTableOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    let raw;
    if (typeof safeGet(co, 'getSideTables') === 'function') {
      try { raw = co.getSideTables(); } catch (_e) { raw = null; }
    } else if (safeGet(co, 'sideTables') !== undefined) {
      raw = safeGet(co, 'sideTables');
    } else if (typeof safeGet(opts, 'getSideTables') === 'function') {
      try { raw = opts.getSideTables(); } catch (_e) { raw = null; }
    } else {
      raw = safeGet(opts, 'sideTables');
    }
    try {
      let tables = typeof raw === 'function' ? raw() : raw;
      if (tables && typeof tables === 'object') {
        const t = tables.transforms !== undefined ? tables.transforms : tables.transform;
        return t && typeof t === 'object' ? t : null;
      }
    } catch (_e) { return null; }
    return null;
  }
  function transformEntryDesc(table, ref) {
    if (!table || typeof table !== 'object') return 'none';
    let entry;
    try {
      if (Array.isArray(table) || ArrayBuffer.isView(table)) entry = table[ref];
      else if (typeof table.get === 'function') entry = table.get(ref);
      else if (Object.prototype.hasOwnProperty.call(table, ref)) entry = table[ref];
      else return 'missing';
    } catch (_e) { return 'err'; }
    if (!entry || typeof entry !== 'object') return 'none';
    const m = safeGet(entry, 'matrix') !== undefined ? safeGet(entry, 'matrix') : entry;
    let matrixKey = '';
    if (Array.isArray(m) || ArrayBuffer.isView(m)) {
      for (let i = 0; i < 6; i++) matrixKey += String(Number(m[i])) + ',';
    } else {
      matrixKey = scalarText(m, 2);
    }
    const pair = (v) => (v && typeof v === 'object' ? String(Number(v[0])) + ',' + String(Number(v[1])) : '');
    return matrixKey + '|' + pair(safeGet(entry, 'pctW')) + '|' + pair(safeGet(entry, 'pctH'));
  }

  function captureSnapshot(rootNode, callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const getter = styleGetterOf(co);
    const v2Getter = v2GetterOf(co);
    const nodes = collectNodes(rootNode);
    const n = nodes.length;
    const vp = viewportOf(co);
    const meas = typeof safeGet(co, 'measureTextRun') === 'function' ? co.measureTextRun : (typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null);
    const rfs = rootFontSizeOf(co);
    const tod = textOverflowDefaultOf(co);
    const hookFns = hookSources.map((name) => effectiveHook(co, name));

    // Capture live values into immutable snapshots (numbers/strings/arrays)
    // so later in-place mutations never mutate the cached snapshot itself.
    const words = new Uint32Array(n * 80);
    const recOk = new Array(n);
    const texts = new Array(n);
    const fields = new Array(n);
    const childShapes = new Array(n);
    const transformRefs = [];
    const seenRef = new Set();
    // StyleRecord v2 fingerprints: [hooked, stamped] per node, 128 words
    // each; plus the set of referenced typed side-table rows (kind, ref).
    const v2Words = new Uint32Array(n * 2 * V2_WORDS);
    const v2Ok = new Array(n * 2);
    const refSeen = new Set();
    const typedRefs = [];
    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      const rec = recordFor(node, getter);
      recOk[i] = fillRecordWords(words, i * 80, rec);
      texts[i] = isTextLike(node) ? nodeTextOf(node) : '';
      fields[i] = styleFieldsOfNode(node, rec);
      const kids = childListOf(node);
      childShapes[i] = kids ? kids.length : -1;
      const ref = words[i * 80 + STYLE_U32.TRANSFORM_REF];
      if (recOk[i] && ref !== AUX_NONE && !seenRef.has(ref)) {
        seenRef.add(ref);
        transformRefs.push(ref);
      }
      const pair = v2RecordFor(node, v2Getter, words.subarray(i * 80, i * 80 + 80), recOk[i], rec);
      for (let s = 0; s < 2; s++) {
        const slot = i * 2 + s;
        v2Ok[slot] = fillV2Words(v2Words, slot * V2_WORDS, pair[s]);
        if (v2Ok[slot]) {
          for (let k = 0; k < V2_REF_COUNT; k++) {
            const r = v2Words[slot * V2_WORDS + V2_REF_FIRST + k] >>> 0;
            if (r !== 0) {
              const key = k + ':' + r;
              if (!refSeen.has(key)) { refSeen.add(key); typedRefs.push([SIDE_TABLE_KIND[k], r]); }
            }
          }
        }
      }
    }
    transformRefs.sort((a, b) => a - b);
    const table = transformTableOf(co);
    const transformVals = new Array(transformRefs.length);
    for (let i = 0; i < transformRefs.length; i++) {
      transformVals[i] = transformEntryDesc(table, transformRefs[i]);
    }
    typedRefs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const sideTablesV2 = sideTablesV2Of(co);
    const typedVals = typedSideEntries(sideTablesV2, typedRefs);
    const sideTablesFn = sideTablesFnOf(co);

    // Hook identities + pseudoEnabled gate (hook outputs are captured by
    // recording during a real pass and replayed lazily on identity change).
    const hookFnIds = new Array(hookSources.length);
    for (let h = 0; h < hookSources.length; h++) hookFnIds[h] = hookFns[h];
    const pseudoEnabled = typeof hookFns[HOOK_NAMES.indexOf('getPseudoStyle')] === 'function'
      || typeof hookFns[HOOK_NAMES.indexOf('getPseudoBox')] === 'function';

    return { rootNode, vp, meas, rfs, tod, pseudoEnabled, nodes, words, recOk, texts, fields, childShapes, hookFnIds, transformRefs, transformVals, v2Words, v2Ok, typedRefs, typedVals, sideTablesV2Fn: effectiveHook(co, 'getStyleRecordV2SideTables'), sideTablesV2Ref: sideTablesV2, sideTablesFn };
  }

  function dirtyHinted(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const d = safeGet(co, 'dirtyNodes');
    if (!d || (typeof d !== 'object' && typeof d !== 'function')) return false;
    if (typeof d.size === 'number') return d.size > 0;
    if (typeof d.length === 'number') return d.length > 0;
    return false;
  }

  function canReuse(cached, fresh) {
    if (!cached || !fresh || cached.rootNode !== fresh.rootNode) return false;
    if (!cached.vp || !fresh.vp) return false;
    const numEq = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
    if (!numEq(cached.vp.width, fresh.vp.width) || !numEq(cached.vp.height, fresh.vp.height)) return false;
    if (!numEq(cached.vp.scrollX, fresh.vp.scrollX) || !numEq(cached.vp.scrollY, fresh.vp.scrollY)) return false;
    if (!numEq(cached.vp.dpr, fresh.vp.dpr)) return false;
    if (cached.meas !== fresh.meas || !numEq(cached.rfs, fresh.rfs) || cached.tod !== fresh.tod) return false;
    const n = cached.nodes.length;
    if (n !== fresh.nodes.length) return false;

    // Fast node-identity & record-word pass first (cheapest rejection for
    // structural, style and text edits).
    const cw = cached.words;
    const fw = fresh.words;
    for (let i = 0; i < n; i++) {
      if (cached.nodes[i] !== fresh.nodes[i]) return false;
      if (cached.recOk[i] !== fresh.recOk[i] || cached.childShapes[i] !== fresh.childShapes[i]) return false;
      if (cached.texts[i] !== fresh.texts[i]) return false;
      const base = i * 80;
      for (let j = 0; j < 80; j++) {
        if (cw[base + j] !== fw[base + j]) return false;
      }
    }
    for (let i = 0; i < n; i++) {
      if (!fieldsEqual(cached.fields[i], fresh.fields[i])) return false;
    }

    // StyleRecord v2 (128 words, hooked + stamped per node): pure-v2
    // mutations (no v1 record change) must miss. Validity flips miss too.
    if (cached.v2Words && fresh.v2Words) {
      if (cached.v2Words.length !== fresh.v2Words.length) return false;
      for (let i = 0; i < cached.v2Ok.length; i++) {
        if (cached.v2Ok[i] !== fresh.v2Ok[i]) return false;
      }
      const cv = cached.v2Words;
      const fv = fresh.v2Words;
      for (let i = 0; i < cv.length; i++) {
        if (cv[i] !== fv[i]) return false;
      }
    } else if ((cached.v2Words != null) !== (fresh.v2Words != null)) return false;
    // Typed side tables: referenced rows (by kind, 1-based ref) must be
    // value-identical; a new table container or row content misses.
    if (cached.typedRefs && fresh.typedRefs) {
      if (cached.typedRefs.length !== fresh.typedRefs.length) return false;
      for (let i = 0; i < cached.typedRefs.length; i++) {
        if (cached.typedRefs[i][0] !== fresh.typedRefs[i][0]) return false;
        if (cached.typedRefs[i][1] !== fresh.typedRefs[i][1]) return false;
        if (cached.typedVals[i] !== fresh.typedVals[i]) return false;
      }
    }
    // Side-table provider identity: same fn + same container may still
    // hit via the row descriptors above; a changed provider with an
    // empty referenced-row set cannot affect layout (no refs), so only
    // the row comparison gates reuse. Container identity alone never hits
    // when rows changed (descriptors compare by value).

    // Transform side tables: compare value snapshots at referenced refs.
    if (cached.transformRefs.length !== fresh.transformRefs.length) return false;
    for (let i = 0; i < cached.transformRefs.length; i++) {
      if (cached.transformRefs[i] !== fresh.transformRefs[i]) return false;
      if (cached.transformVals[i] !== fresh.transformVals[i]) return false;
    }

    // Hook comparison via recorded calls (only what the layout engine actually asked):
    // - same fn reference → skip replay (caller uses dirtyNodes for closure state);
    // - different fn reference (assembly/runtime per-call wrapper closures) →
    //   replay the exact recorded argument tuples and compare return values.
    // No hook is ever invoked here that the layout engine did not invoke in the pass.
    if (cached.pseudoEnabled !== fresh.pseudoEnabled) return false;
    const recorded = cached.hookCalls;
    if (recorded) {
      for (let h = 0; h < hookSources.length; h++) {
        const oldFn = cached.hookFnIds[h];
        const newFn = fresh.hookFnIds[h];
        if (oldFn === newFn) continue;
        if (!oldFn || !newFn) return false;
        const log = recorded[h];
        if (!log) return false;
        if (log.size === 0) {
          continue;
        }
        if (!replayLogMatches(newFn, log)) return false;
      }
    }
    return true;
  }

  function valueEq(a, b, depth) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (isStyleRecordLike(a) && isStyleRecordLike(b)) {
      for (let i = 0; i < 80; i++) {
        try { if (readStyleU32(a, i) !== readStyleU32(b, i)) return false; } catch (_e) { return false; }
      }
      const pa = [];
      const pb = [];
      styleFieldsParts(a, pa, 0);
      styleFieldsParts(b, pb, 0);
      return fieldsEqual(pa, pb);
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!valueEq(a[i], b[i], depth - 1)) return false;
      return true;
    }
    if (depth <= 0) return false;
    try {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (let i = 0; i < ka.length; i++) {
        const k = ka[i];
        if (!Object.prototype.hasOwnProperty.call(b, k) || !valueEq(a[k], b[k], depth - 1)) return false;
      }
      return true;
    } catch (_e) { return false; }
  }

  function replayLogMatches(fn, log) {
    for (const [node, entries] of log) {
      if (Array.isArray(entries)) {
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          let v;
          try { v = fn(...e.args); } catch (_e) { return false; }
          if (!valueEq(e.val, v, 5)) return false;
        }
      } else {
        for (const [pseudo, e] of entries) {
          let v;
          try { v = fn(node, pseudo); } catch (_e) { return false; }
          if (!valueEq(e.val, v, 5)) return false;
        }
      }
    }
    return true;
  }

  // Wrap only the hooks that exist (never introduce a hook that the engine
  // would treat as present when it was absent — e.g. getGridStyle / pseudoEnabled).
  function buildRecordingOptions(co, recordedHooks) {
    const passOpts = Object.assign({}, co);
    for (let h = 0; h < hookSources.length; h++) {
      const name = hookSources[h];
      const fn = effectiveHook(co, name);
      if (!fn) continue;
      const log = new Map();
      recordedHooks[h] = log;
      const isPseudo = name === 'getPseudoStyle' || name === 'getPseudoBox' || name === 'getPseudoContent';
      passOpts[name] = function recordedHookCall(a0, a1) {
        let v;
        if (arguments.length >= 2) v = fn.call(this, a0, a1);
        else v = fn.call(this, a0);
        try {
          if (isPseudo) {
            let inner = log.get(a0);
            if (!inner) { inner = new Map(); log.set(a0, inner); }
            if (!inner.has(a1)) inner.set(a1, { args: [a0, a1], val: v });
          } else {
            let inner = log.get(a0);
            if (!inner) { inner = []; log.set(a0, inner); }
            if (inner.length === 0) inner.push({ args: [a0], val: v });
          }
        } catch (_recErr) { /* recording must never break layout */ }
        return v;
      };
    }
    return passOpts;
  }

  function buildById(result) {
    const byId = new Map();
    if (!result || !result.nodes) return byId;
    for (const key of result.nodes.keys()) {
      const node = key && typeof key === 'object' ? key : null;
      const id = node ? safeGet(node, 'nodeId') : (typeof key === 'number' && Number.isInteger(key) ? key : undefined);
      if (typeof id !== 'number' || !Number.isInteger(id)) continue;
      if (byId.has(id)) byId.set(id, null);
      else byId.set(id, node || key);
    }
    return byId;
  }
  const NODE_SHAPE_KEYS = ['nodeType', 'tag', 'tagName', 'childNodes', 'children', 'record', 'styleRecord', 'style', 'type'];
  function isNodeLike(obj) {
    for (let i = 0; i < NODE_SHAPE_KEYS.length; i++) {
      if (safeGet(obj, NODE_SHAPE_KEYS[i]) !== undefined) return true;
    }
    return false;
  }
  function getLayoutBox(node) {
    if (!lastResult || !lastResult.nodes) return null;
    const map = lastResult.nodes;
    if (node !== null && (typeof node === 'object' || typeof node === 'function')) {
      const direct = map.get(node);
      if (direct !== undefined) return direct;
      // A node-like object that is not a key of the current result was never
      // laid out in this pass (detached old-tree node or stranger). Never
      // substitute a different live node's box just because nodeId matches.
      if (isNodeLike(node)) return null;
    }
    // Pure id lookup (integer primitive or bare `{ nodeId }` token): resolve
    // only when `nodeId` uniquely identifies a key in the CURRENT result.
    // Duplicate nodeIds map to `null` (ambiguous); stale roots and
    // invalidateCache() leave `lastById` empty for old nodes.
    let id;
    if (typeof node === 'number' && Number.isInteger(node)) id = node;
    else if (node && typeof node === 'object') {
      const v = safeGet(node, 'nodeId');
      if (typeof v === 'number' && Number.isInteger(v)) id = v;
    }
    if (id !== undefined && lastById && lastById.has(id)) {
      const target = lastById.get(id);
      if (target !== null && target !== undefined) return map.get(target) ?? null;
    }
    return null;
  }
  function layoutBoxes() {
    if (!lastResult || !lastResult.nodes) return new Map();
    return new Map(lastResult.nodes);
  }
  function invalidateCache() {
    cache = null;
    lastResult = null;
    lastById = null;
  }

  function runLayout(rootNode, callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (!rootNode || typeof rootNode !== 'object') {
      const res = rust.layoutTree(rootNode, co);
      lastResult = null;
      lastById = null;
      cache = null;
      return res;
    }
    const forced = dirtyHinted(co);
    let fresh = cache && !forced ? captureSnapshot(rootNode, co) : null;
    if (cache && !forced && canReuse(cache.parts, fresh)) {
      cacheHits += 1;
      return cache.result;
    }
    if (forced) dirtyForced += 1;
    cacheMisses += 1;
    if (!fresh) fresh = captureSnapshot(rootNode, co);
    const recordedHooks = new Array(hookSources.length).fill(null);
    const passOpts = buildRecordingOptions(co, recordedHooks);
    // M1308: backfill an engine-level viewport default so per-call omissions
    // lay out (and fingerprint) against the live engine viewport instead of
    // throwing on a missing viewport. Per-call viewport always wins.
    if (!passOpts.viewport || typeof passOpts.viewport !== 'object') {
      const engineVp = safeGet(opts, 'viewport');
      if (engineVp && typeof engineVp === 'object') passOpts.viewport = engineVp;
    }
    // Forward engine-level v2 side-table providers when the call did not
    // supply one (rust-layout reads getStyleRecordV2SideTables from its
    // per-call/engine opts; the engine opts already carry the engine-level
    // hook, but an explicit call-level pass keeps call-wins semantics).
    if (passOpts.getStyleRecordV2SideTables === undefined && typeof safeGet(opts, 'getStyleRecordV2SideTables') === 'function') {
      passOpts.getStyleRecordV2SideTables = opts.getStyleRecordV2SideTables;
    }
    if (passOpts.sideTablesV2 === undefined && safeGet(opts, 'sideTablesV2') !== undefined) {
      passOpts.sideTablesV2 = opts.sideTablesV2;
    }
    const res = rust.layoutTree(rootNode, passOpts);
    // The pass itself can mutate stamped v2 records (resolver re-resolve
    // during layout); re-fingerprint so the cached snapshot describes the
    // inputs the pass actually consumed, not a pre-pass transient.
    const wrapped = {
      nodes: res.nodes,
      pseudos: res.pseudos,
      sticky: res.sticky,
      source: LAYOUT_ENGINE_SOURCE,
      stats: res.stats,
    };
    lastResult = wrapped;
    lastById = buildById(wrapped);
    fresh = captureSnapshot(rootNode, co);
    fresh.hookCalls = recordedHooks;
    cache = { root: rootNode, parts: fresh, result: wrapped };
    return wrapped;
  }
  function layoutTree(rootNode, callOptions = {}) {
    return runLayout(rootNode, callOptions);
  }

  function layoutPseudos(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).pseudos;
  }

  function layoutSticky(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).sticky;
  }

  return {
    name: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    layoutTree,
    layoutPseudos,
    layoutSticky,
    getLayoutBox,
    layoutBoxes,
    layoutOf: getLayoutBox,
    invalidateCache,
    getStats() {
      const s = rust.getStats();
      return {
        nodeCount: s.nodeCount,
        measuredTextNodes: s.measuredTextNodes,
        layoutPasses: s.layoutPasses,
        cacheHits,
        cacheMisses,
        dirtyForced,
      };
    },
    resetStats() {
      rust.resetStats();
      cacheHits = 0;
      cacheMisses = 0;
      dirtyForced = 0;
    },
    getCapabilities() {
      return {
        engine: capabilities.engine,
        source: capabilities.source,
        wasm: Object.assign({}, capabilities.wasm),
        gaps: capabilities.gaps,
      };
    },
    dispose() {
      if (typeof rust.dispose === 'function') rust.dispose();
      cache = null;
      lastResult = null;
      lastById = null;
    },
  };
}
