/**
 * air-font-bake 工具统一入口：离线字体子集与字形图集烘焙规划。
 *
 * - charset.mjs    : 从游戏站点文本文件采集字符集（确定性排序去重、ASCII 95 可打印字符常驻）
 * - subset.mjs     : fontTools subset / varLib.instancer / selftest argv 构建器、runCommand 注入执行、
 *                    OFL 再分发策略守卫、SFNT OS/2 sxHeight（x-height 字体单位）解析
 * - atlas-plan.mjs : 基于真实 audit-font-shaper wasm（fs_glyph_bbox + fs_advance_of）与 air-font
 *                    createGlyphAtlas 的确定性字形图集规划 manifest（1 相位 / 4 相位子像素）
 *
 * 本工具仅使用 Node 内置模块，不依赖第三方 npm 包；fontTools 相关命令只生成 argv 或经注入 runner 执行。
 */

export * from './charset.mjs';
export * from './subset.mjs';
export * from './atlas-plan.mjs';
