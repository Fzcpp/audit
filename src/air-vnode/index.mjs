/**
 * air-vnode：纯 JS VirtualDocument 模块（无浏览器 DOM 依赖，浏览器/wx 双可用）。
 *
 * 导入本模块零副作用：不启动浏览器、不访问宿主全局、不挂全局原型。
 * 仅从 air-contracts 引入 DIRTY/NODE_FLAGS/mergeDirtyMask 等契约位掩码，
 * 不重复定义字段偏移。
 *
 * VOID_TAGS / RAWTEXT_TAGS / RCDATA_TAGS 的唯一定义来源是 nodes.mjs；
 * html-parser.mjs 只保留解析器内部副本、不再导出，避免 `export *` 命名冲突。
 *
 * 选择器支持范围：tag、`#id`、`.class`、`[attr]`（含 ~= |= ^= $= *=）、`*`、
 * 后代/子(`>`)/相邻(`+`)/一般兄弟(`~`)组合、逗号列表、
 * `:not(<列表>)`/`:is(...)`/`:where(...)`/`:has(<rel>)`（M798）、
 * `:first-child`、`:last-child`、`:only-child`、
 * `:nth-child(an+b|odd|even|An+B of S)`、`:nth-last-child(...)`、
 * `:hover`/`:active`/`:focus`/`:focus-visible`/`:focus-within`/`:visited`/`:target`、
 * `:checked`/`:disabled`/`:enabled`/`:required`/`:optional`/`:valid`/`:invalid`/
 * `:in-range`/`:out-of-range`/`:indeterminate`/`:default`/`:placeholder-shown` 等状态伪类。
 * 语法错误抛 SelectorSyntaxError（TypeError 子类）；合法但未实现的伪类不抛错，
 * 查询返回 null/[]。
 */
export * from './nodes.mjs';
export * from './document.mjs';
export * from './events.mjs';
export * from './query.mjs';
export * from './query-core-adapter.mjs';
export * from './vq1-encode.mjs';
export * from './html-parser.mjs';
export * from './html-builder.mjs';
export * from './serialize.mjs';
export * from './style.mjs';
export * from './waapi.mjs';
export * from './helpers.mjs';
export { VOID_TAGS, RAWTEXT_TAGS, RCDATA_TAGS, VOID_ELEMENTS, RAWTEXT_ELEMENTS } from './nodes.mjs';
export * from '../air-contracts/vnode-contract.mjs';
export { NODE_FLAGS } from '../air-contracts/index.mjs';
