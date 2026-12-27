/**
 * air-layout 引擎入口：wasm 能力探测 + 适配器接口 + JS 主实现桥接。
 *
 * 结论（M515 调研）：现有 `audit-layout-kernel` 的 LK2/AUDIT ABI 消费的是 64B 节点记录 +
 * style_id 样式池（池内为 CSS 名/值的 JSON 或 typed wire StyleRecord，由 Rust 侧 `style.rs`
 * 解析 `serde_json::Value`），与 air-contracts 的 80-word 扁平 `StyleRecord` 树差距过大；
 * 文本布局在 Rust 侧走 TextBundle/字体度量表，不接注入式 `measureTextRun` 回调。
 * 因此本阶段主实现为确定性纯 JS（`source: 'js'`），wasm 侧保留：
 *   - `probeWasmLayoutSupport(wasmBytes, { WebAssemblyModule })` 能力探测；
 *   - `WASM_MIGRATION_GAPS`：后续 Rust 内核专项需要补齐的精确 API 缺口清单；
 *   - `createWasmLayoutAdapter` / `createLayoutEngine` 适配器接口；
 * 未覆盖特性一律由 JS 精算并标注 `source: 'js'`。
 */

import { createJsLayout, LAYOUT_ENGINE_SOURCE } from './js-layout.mjs';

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
  // 本阶段不桥接任何 wasm 实现：即使探测到未来 ABI 也先走 JS（source: 'js'）。
  result.usableForAirStyleTree = false;
  return result;
}

/**
 * wasm 适配器接口（保留）。始终返回可用的 JS 引擎；wasm 探测结果写入 capabilities。
 * @param {{ wasmBytes?: any, WebAssemblyModule?: object, getStyleRecord?: Function, styleOf?: Function, measureTextRun?: Function, getFlexBasis?: Function, getGridStyle?: Function, getRootFontSize?: Function, rootFontSize?: number, getMarginAuto?: Function, getVerticalAlign?: Function, getAspectRatio?: Function, getIntrinsicSize?: Function, getPseudoStyle?: Function, getPseudoBox?: Function, getPseudoContent?: Function, getTableStyle?: Function, getTableSpan?: Function }} [options]
 */
export function createWasmLayoutAdapter(options = {}) {
  return createLayoutEngine(options);
}

/**
 * 创建布局引擎。返回对象：
 *   - `layoutTree(rootNode, { getStyleRecord, viewport, measureTextRun?, getFlexBasis?, getGridStyle?, getRootFontSize?, rootFontSize?, getMarginAuto?, getVerticalAlign?, getAspectRatio?, getIntrinsicSize?, getPseudoStyle?, getPseudoBox?, getPseudoContent?, getTableStyle?, getTableSpan? })`
 *     → `{ nodes: Map<node, LayoutBox>, pseudos: Map<originNode, Map<'::before'|'::after', LayoutBox>>, sticky: Map<node, StickyMeta>, source: 'js'|'wasm', stats }`（`sticky` 为 M845 Phase A 旁带元数据：sticky 盒按流内静态位置布局、inset 不平移 `LayoutBox`，元数据含静态边框盒 / margin 盒 / 解析后 inset（px 或 null）/ 父 content-box 钳制 CB / inset 解析 CB / 子树 `[start,end)` 记录区间；滚动期位移由宿主 scroll 层计算）
 *   - `layoutPseudos(rootNode, options)` → 仅返回本次布局的 `pseudos` Map（等价于 `layoutTree(...).pseudos`）
 *   - `layoutSticky(rootNode, options)` → 仅返回本次布局的 `sticky` Map（等价于 `layoutTree(...).sticky`，M845）
 *   - `getStats()` → `{ nodeCount, measuredTextNodes, layoutPasses }`
 *   - `resetStats()`
 *   - `getCapabilities()` → `{ engine, source, wasm: probeResult, gaps }`
 *   - `source`（'js'）
 *
 * `getStyleRecord(node)` 优先于同义别名 `styleOf(node)`（runtime 注入名），两者都可作为
 * 引擎级默认或单次调用参数；都缺省时默认样式源探查节点字段 `styleRecord`>`record`>`style`
 * 的真实 StyleRecord（M794）。
 * `measureTextRun({ text, style, record, maxWidth?, availableWidth? })` 在行内格式化时收到包含块
 * content 宽度（`maxWidth` 与 `availableWidth` 同值）；返回 `{ width, height, lines? }`。
 * `getMarginAuto(node)` 可返回对象 / 数组 / 字符串（CSS 简写或边名列表）/ 布尔 `true` 以标记
 * auto margin；也可由 StyleRecord 的 NaN margin 槽位或 style 字符串字段提供（见 js-layout.mjs）。
 * 伪元素回调 `getPseudoStyle(originNode, '::before'|'::after')` 返回伪元素 StyleRecord（或
 * `{ style, content?, marginAuto? }` 描述对象）；`getPseudoBox` 为同一契约别名（优先于 getPseudoStyle）；
 * `getPseudoContent(originNode, pseudo)` 返回 CSS content / 原始文本 / `{ content | text }`。伪元素盒
 * 以源元素首（::before）/尾（::after）子项参与布局并写入 `pseudos`；未提供伪元素回调时 `pseudos` 为空
 * Map 且节点布局与旧行为一致。`measureTextRun`、`getMarginAuto`、`getVerticalAlign`、`getPseudoStyle`、`getPseudoBox`、
 * `getPseudoContent` 均可作为引擎级默认，被单次 `layoutTree` 调用参数覆盖。
 * `getVerticalAlign(node)` 返回 `baseline|top|middle|bottom|text-top|text-bottom`
 * 字符串（M658 旁路通道，未声明/空串偏移为 0，显式 `baseline` 对齐行基线），也可由 style 字符串字段给出（见 js-layout.mjs）。
 * `getAspectRatio(node)` 返回 CSS `aspect-ratio` 声明（M813 旁路通道，`16 / 9` / `2` / 数字 /
 * 描述对象，或 style 字符串字段 `aspectRatio`/`aspect-ratio`）；`getIntrinsicSize(node)` 返回替换元素
 * 固有尺寸 `{ width, height }`（或节点 `naturalWidth`/`naturalHeight`）。两者均可作为引擎级默认。
 * `getTableStyle(node)` 返回表格五属性（M868 旁路通道，`{ tableLayout, borderCollapse,
 * borderSpacing, captionSide, emptyCells }`，M858 side-record 契约）；`getTableSpan(node)`
 * 返回 `{ colspan|colSpan, rowspan|rowSpan }` 或 `[colspan, rowspan]`；两者也可经 style
 * 字符串字段给出（见 js-layout.mjs）。两者均可作为引擎级默认，被单次调用参数覆盖。
 */
export function createLayoutEngine(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const js = createJsLayout({
    getStyleRecord: opts.getStyleRecord,
    styleOf: opts.styleOf,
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

  function layoutTree(rootNode, callOptions = {}) {
    const res = js.layoutTree(rootNode, callOptions);
    return {
      nodes: res.nodes,
      pseudos: res.pseudos,
      sticky: res.sticky,
      source: LAYOUT_ENGINE_SOURCE,
      stats: res.stats,
    };
  }

  function layoutPseudos(rootNode, callOptions = {}) {
    return js.layoutTree(rootNode, callOptions).pseudos;
  }

  function layoutSticky(rootNode, callOptions = {}) {
    return js.layoutTree(rootNode, callOptions).sticky;
  }

  return {
    name: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    layoutTree,
    layoutPseudos,
    layoutSticky,
    getStats() {
      return js.getStats();
    },
    resetStats() {
      js.resetStats();
    },
    getCapabilities() {
      return {
        engine: capabilities.engine,
        source: capabilities.source,
        wasm: Object.assign({}, capabilities.wasm),
        gaps: capabilities.gaps,
      };
    },
  };
}
