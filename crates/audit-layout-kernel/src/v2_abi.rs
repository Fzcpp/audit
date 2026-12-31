// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 会话级桥接层（`airlayoutv2abi`）：Header / 全量列 / 增量 / 文本运行 / relayout
//! 与富输出 SoA 视图的纯 Rust 安全封装 + 裸指针切片适配器。
//!
//! 对应 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3（ABI v2 输入 §3.3.1、输出 §3.3.2、入口
//! 导出清单）。本模块同时提供安全 Rust API 与 wasm `air_layout_*` C 导出面
//! （[`air_layout_abi_version`]、[`air_layout_session_new`]、[`air_layout_set_tree`]、
//! [`air_layout_apply_delta`]、[`air_layout_relayout`]、输出/行/sticky/clip/touched 指针与
//! 计数读取、文本运行/FontAsset 注册与 `air_layout_session_free`；详见文件后半部分
//! 「wasm `air_layout_*` C 导出面」）。导出层是 Rust API 的薄封装：
//!
//! - **句柄表**：`air_layout_session_new` 返回非零 u32 句柄，句柄表存于线程局部
//!   `RefCell`（wasm 单线程；不使用 `static mut`/无保护全局），`session_free` 移除条目，
//!   无效/已释放句柄一律返回 [`V2_ABI_ERR_INVALID_HANDLE`] 或空指针/0 计数。
//! - **指针校验（M209 零拷贝）**：`air_layout_*` 输入的数据/描述符/Header 指针必须落在共享
//!   `audit-arena` 单例 Layout 槽窗口内（见下），解析直接借用槽内切片（`&[T]`），不复制中间
//!   `Vec`；空指针（非零长度）→ [`V2_ABI_ERR_NULL_POINTER`]，未对齐 →
//!   [`V2_ABI_ERR_MISALIGNED_POINTER`]，长度超 [`V2_ABI_MAX_BYTES`] / 计数超上限 →
//!   [`V2_ABI_ERR_CAPACITY_EXCEEDED`]，越界/截断/跨槽/扩容重定位后的陈旧指针 →
//!   [`V2_ABI_ERR_ARENA_POINTER`]（43，携带 [`audit_arena::ArenaError::Bounds`]）。
//!   零长度输入不触碰指针（空指针也接受）。绝不 panic 跨 FFI（导出函数外层 `catch_unwind`
//!   仅作纵深防御；wasm 默认 abort 策略下所有不安全输入已在校验层被拒绝）。
//! - **输入暂存缓冲**：`air_layout_input_ptr` / `air_layout_input_capacity` /
//!   `air_layout_input_ensure_capacity` 经共享 `audit-arena` 单例的 Layout 槽提供
//!   64 字节对齐、跨调用持久的线性内存暂存区；容量按 64 字节向上取整，指针为槽基址。
//!   请求超过 64 MiB 或竞技场总上限时 fail-closed（返回空指针，不截断也不改动布局/
//!   容量/游标）；扩容可能重定位槽并增长线性内存，宿主必须按最新 `memory.buffer`
//!   重建视图。
//! - **输出指针**：`air_layout_output_ptr`（`RichOutputRow`，stride 136 B）与
//!   `air_layout_lines_ptr`（`RichLineRow`，stride 40 B）返回会话内部只读行的原始指针，
//!   仅在下一次修改该会话的导出调用之前有效；`air_layout_touched_ptr`（u32 行号，stride 4 B）
//!   与 `air_layout_touched_ranges_ptr`（u32 `[start, end]` 对，stride 8 B）同口径。
//!   空表/无效句柄返回空指针且 count 为 0。`air_layout_sticky_ptr/count` 返回
//!   `layout::positioning::solve_sticky_tree` 求得的紧凑 sticky 表（每行 64 B，布局见
//!   [`V2_ABI_STICKY_STRIDE_BYTES`]）；`air_layout_clip_ptr/count` 返回
//!   `layout::clip_resolve::resolve_clip_shape_for_box` 求得的可变长 resolved clip word
//!   流；`air_layout_pseudo_ptr/count` 返回每输出行 12 B 的 `(node_row, origin_row,
//!   pseudo_kind)` 伪盒元数据表。每行 `clip_rect`/`sticky_index`/`clip_resolved` 仍在输出
//!   行列内。新增导出：`air_layout_set_pseudo_specs`、`air_layout_set_clip_shapes`、
//!   `air_layout_pseudo_ptr`、`air_layout_pseudo_count`、`air_layout_set_side_tables`
//!   （ABI v2 共 34 个 `air_layout_*`）。
//!
//! # M205 `abi-v2` additive text outputs（Cargo feature `abi-v2`，默认关闭）
//!
//! Feature `abi-v2`（默认 off，v1 34 导出/行为保持不变）开启 CAP_TEXT 附加面：
//! `air_layout_set_text_options`（bit0 `V2_TEXT_OPT_RUST_PIPELINE`：kernel 从 typed
//! style + side tables（word-spacing 字段 21 / font-variant-numeric 字段 22）+ 已注册
//! FontChain 应用 text-transform / white-space / letter+word spacing / font-variant-numeric，
//! 消费原始文本；bit1 `V2_TEXT_OPT_EMIT_GLYPHS`：输出 64 B `LayoutGlyphRow` 行与 UTF-8
//! `text_out` 缓冲）、`air_layout_glyphs_stride/count/ptr`、`air_layout_text_out_ptr/len`。
//! `air_layout_register_font_asset` 在 feature 开启时同时接受 FAF1 单 face 与 FCH1 多 face
//! 链容器（magic `FCH1`，version 1，faceCount，`[offset,len]` 表；结构错误 →
//! [`V2_ABI_ERR_FONT_CHAIN_DECODE`] = 42，空链 → 26，坏 FAF1 face → 24，原子失败不污染注册表）。
//! 文本选项跨 `relayout` / `apply_delta` 保持，仅随会话 new/free 清除；flags = 0 时
//! `output_bytes` / `lines_bytes` 与 v1 逐字节一致，glyph/text 计数恒 0。
//!
//! M271 文本缺口（全部经既有输入/输出编码，导出面保持 default 34 / abi-v2 40 / abi-v3 44 不变）：
//! ① 软连字符 U+00AD 软折行行尾替换为 U+002D（`LINE_FLAG_SOFT_HYPHEN` + glyph bit7；连字符 advance
//! 由 provider FontChain U+002D 实测）；② `text-align: justify` 等额空格拉伸（`LINE_FLAG_JUSTIFY` +
//! 行宽对齐盒宽 + glyph `reserved0` 存 `justify_extra` f32 bits、`x` 已展开）；③ ellipsis 布局 flag
//! 权威 + provider U+2026 省略号 glyph 度量/选面（虚拟 glyph 槽 `V2_ABI_GLYPH_FLAG_ELLIPSIS`）。
//! 三者均 fail-safe：无法实测 provider 度量时不截断/不显形/不拉伸，绝不猜 em 比例。
//!
//! # M242 `abi-v3` handoff consumers（Cargo feature `abi-v3` = `["abi-v2"]`，默认关闭）
//!
//! Feature `abi-v3`（默认 off；隐含 `abi-v2`，v1/v2 产物与行为保持不变）开启 Stage 5
//! 跨内核 handoff 消费者切片 S5-2a 的 2 个导出（+2 → 42 个 `air_layout_*`）：
//!
//! - [`air_layout_set_tree_from_segments`]：Header 与 9 列节点输入仍从共享 `audit-arena`
//!   Layout 槽借用；扁平 typed StyleTable 改为解析 `audit_arena::handoff::resolve` 的
//!   `STYLE_ROWS`（kind 1，`len == header.style_count * 512`，align 4）segment 并直接借用
//!   `&[u32]`（无中间 `Vec`），会话提交时一次性拷入 `style_raw_words`。
//! - [`air_layout_set_side_tables_ust1_from_segment`]：解析 `STYLE_UST1`（kind 2）segment，
//!   只接受非规范（non-canonical）UST1 流并喂给 M229 UST1 侧表解析器
//!   （[`V2AbiSession::set_side_tables_words`]）；合法 UST1/AIRS 判定在消费边界收紧
//!   （AIRS 与 canonical UST1 → [`V2_ABI_ERR_INVALID_RECORD`] = 36）。
//!
//! Handoff segment 错误统一映射 `status = 44 + SegmentError::code()`
//! （[`V2_ABI_ERR_HANDOFF_BASE`] = 44，codes `0..=10` → `44..=54`，
//! [`V2AbiError::Handoff`]）。任何失败会话逐位不变（原子 keep-old）。
//!
//! # M247 `abi-v3` handoff producer（同属 feature `abi-v3`，S5-2b）
//!
//! S5-2b adds the 2 handoff producer exports (+2 → 44 个 `air_layout_*`，完整 core ABI v3
//! layout 面；default 34 / abi-v2 40 不变)：
//!
//! - [`air_layout_publish_segments`]：把最近一次成功 `relayout` 的会话自有输出经
//!   `audit_arena::handoff::publish_batch` **原子**发布为 9 个 layout segment
//!   （`owner = (ArenaSlot::Layout, OWNER_NS_LAYOUT, handle, output_generation)`，
//!   `output_generation` u32 每次成功 relayout 输出 `+1`，饱和于 `u32::MAX`）：
//!   `LAYOUT_ROWS`(3, `RichOutputRow` 136 B/行, align 8)、`LAYOUT_LINES`(4, 40 B/行, align 4)、
//!   `LAYOUT_GLYPHS`(5, `LayoutGlyphRow` 64 B/行, align 8, abi-v2)、`LAYOUT_TEXT_OUT`(6, UTF-8 字节,
//!   align 1)、`LAYOUT_STICKY`(8, 64 B/行 LE words, align 4)、`LAYOUT_PSEUDO`(9, 12 B/行 LE words,
//!   align 4)、`LAYOUT_CLIP_WORDS`(10, u32 流, align 4)、`LAYOUT_TREE_LINKS`(11, 48 B = 12 u32
//!   render 节点行, align 4)、`LAYOUT_CHILDREN`(12, u32 children CSR, align 4)。空缓冲发布
//!   `ptr = 0, len = 0`。状态：`0` 成功；`32` 无效句柄；`33` 尚无输出
//!   （[`V2_ABI_ERR_SESSION_NOT_READY`]）；`44 + SegmentError::code()`（`45..=54`）为 handoff
//!   失败（含 `publish_batch` 表满 / 原子回滚）。伪盒展开导致输出行数 != 节点列数时
//!   `LAYOUT_TREE_LINKS` 构建 fail-closed（`44 + LenMismatch` = 47），整批不发布。
//! - [`air_layout_segment_id`]：`kind`（3..=6, 8..=12）当前仍 live 且归属本 handle 的 segment id，
//!   否则 `0`（未发布 / 已失效 / 已释放 / 无效句柄 / 未知 kind）。
//! - **失效钩子**：所有变更会话状态的导出（`register_font_asset`、`stage_text_run`、`set_tree`、
//!   `set_tree_flat_styles`、`set_tree_from_segments`、`apply_delta`、`relayout`、
//!   `relayout_viewport`、`set_text_options`、`set_pseudo_specs`、`set_clip_shapes`、
//!   `set_side_tables`、`set_side_tables_ust1_from_segment`、`session_free`）在入口先调用
//!   `handoff::invalidate_owner(ArenaSlot::Layout, handle)` 并清空缓存的 segment ids
//!   （失败的变更同样使旧 segment 失效，fail-closed）。
//! - **对齐缓冲**：sticky / pseudo 表改为 `Vec<u32>` LE word 存储（4 字节对齐），
//!   `air_layout_sticky_ptr` / `air_layout_pseudo_ptr` 暴露的字节序列与旧 `Vec<u8>` 完全一致。
//!
//! C 导出面的其余 Rust 侧能力（供内部接线与测试消费）：
//!
//! - [`V2AbiHeader`]：ABI v2 Header 校验（`abi_version == 2`、`flags` 已知位、`viewport_w/h`
//!   有限且 `> 0`（上限 [`crate::input::MAX_VIEWPORT_DIMENSION`]）、`root_font_size` 有限
//!   `> 0`、`dpr` 有限 `> 0`、`scroll_x/y` 有限、`node_count/style_count/text_run_count` 容量上限）。
//! - [`V2AbiSession`]：会话生命周期（新建 → `set_tree` → 文本运行暂存 → `relayout` →
//!   读输出）。内部组合 [`crate::v2_session::V2Session`]（持久树列 / typed StyleTable /
//!   原子增量 / touched 计划与 `row_output_gen`）与 [`crate::v2_layout_driver::V2LayoutDriver`]
//!   （真实 flex/grid/block/inline 引擎 + 持久子树缓存），一次 `relayout` 驱动两者并保持
//!   dirty/touched 范围、`row_output_gen` 与输出行一致。
//! - **原子性**：`set_tree` / `apply_delta` / `relayout` 任一步失败都返回结构化
//!   [`V2AbiError`]，会话状态（[`V2AbiSession::state_hash`]）与输出（[`V2AbiSession::output_digest`]）
//!   保持调用前状态；成功提交后旧输出被清空（fail-closed），必须重新 `relayout` 才可读。
//!   唯一例外是 `relayout` 内部 driver 的子树缓存可能在后期（输出组装）失败时前进，
//!   该缓存只影响性能不影响输出确定性。
//! - **文本运行**：UTF-8 严格解码（非法字节序列 → 结构化错误，绝不替换）；UTF-16LE/BE
//!   偶数长度解码，孤立代理码元按规范（JS `TextDecoder` / M110）替换为 U+FFFD。逐字
//!   advance 只来自显式覆盖列（oracle）或已注册 FontAsset 字链
//!   （[`crate::layout::font_advance::FontChain`]），**绝不按 0.5em 猜宽**：`HAS_TEXT`
//!   节点缺 advance 返回 [`V2AbiError::TextAdvanceMissing`]。FontAsset 路径经
//!   [`crate::layout::font_run_bridge::build_text_input`] 整形：节点 typed style 的
//!   `font-size`/`line-height`/`letter-spacing`/`white-space` 驱动 advance、行盒与空白
//!   归一化（显式 advance/度量仍优先；`MissingGlyph` 映射回 `FontAdvance`）。
//! - **裸指针适配器**（公开安全 API / 测试辅助；FFI 导出面已改用上文的 Layout 槽零拷贝
//!   借用路径）：[`v2_abi_read_bytes`] 等 `pub unsafe fn` 用只读
//!   `std::slice::from_raw_parts` + `ptr::copy_nonoverlapping` 拷入自有 `Vec`，**绝不**
//!   `Vec::from_raw_parts` 接管调用方指针；零长度不看指针，非零长度先校验空指针 / 对齐 /
//!   长度上限（[`V2_ABI_MAX_BYTES`]），伪造的 `u32::MAX` 长度在分配前被拒绝。
//! - **不透明会话句柄**：[`v2_abi_session_create`] / [`v2_abi_session_ref`] /
//!   [`v2_abi_session_destroy`]（`Box::into_raw` / `Box::from_raw`），可原生测试。
//!
//! # 输出列来源与可用性（§3.3.2）
//!
//! 输出行布局复用 `layout/rich_output.rs` 的 `RichOutputRow`（[`V2_ABI_OUTPUT_STRIDE_BYTES`]
//! = 136 B）与 `RichLineRow`（[`V2_ABI_LINE_STRIDE_BYTES`] = 40 B），所有 `*_OFF_*` 字节偏移
//! 常量在下方重新导出并单测锁定。逐列来源：
//!
//! | 输出列 | 来源 | 可用性 |
//! |---|---|---|
//! | `rect_border` / `rect_content` | `V2LayoutDriver` 真实引擎 `BoxRecord`（直通） | 始终可用（`has_box=false` 行全零） |
//! | `baseline_y` / `line_start` / `line_count` | `V2LayoutDriver` 首基线与行盒表（直通；行起止按行分组计算） | 始终可用 |
//! | 行表 `x/w/baseline_y/start/end/line_index` | `V2LayoutDriver` 真实 `LineBox`（直通） | 始终可用 |
//! | 行表 `y/h` | 由本会话暂存文本度量的 `line_ascent/line_box_height`（缺省 `ascent/normal_line_height`）确定性计算 | 始终可用（`y = baseline_y - line_ascent`） |
//! | `external_node_id` | 来自 `columns.external_node_id`（driver 回带） | 始终可用 |
//! | `flags_out` | 节点 flags（display_none/fixed/pseudo/sticky/transform_cb）+ 行基线位 + 本模块确定性 clip 求解（clipped/fixed_clip_escaped）+ 伪盒 kind 位（[`V2_ABI_FLAG_PSEUDO_BEFORE/AFTER`]）+ ellipsis 位（[`V2_ABI_FLAG_ELLIPSIS`]）+ transform pct 位（[`V2_ABI_FLAG_PCT_TRANSFORM`]） | 逐行可用（ellipsis / transform pct 标志已由本模块输出） |
//! | `paint_order_key` | 由 typed StyleTable 的 z-index word + 已校验前序位置确定性计算 | 始终可用 |
//! | `rect_margin` | 由 driver border box + typed StyleTable 四边 margin word 确定性计算（仅当四边均为 px/未设置） | 逐行可用；auto / % / em 等返回 `None` |
//! | `clip_rect` + `FLAG_CLIPPED` / `FLAG_FIXED_CLIP_ESCAPED` | 由节点 overflow word + 可解 padding box（border width 全为 px/未设置）+ 视口 + fixed 逃逸语义确定性求解 | 逐行可用；祖先链任一 clip 盒不可解返回 `None` |
//! | `transform_resolved` | typed StyleTable `TRANSFORM_REF == 0` 时为单位矩阵；非 0（含 transform 表达式）pending Phase C 侧表解析 | 逐行可用；非 0 返回 `None` |
//! | `scroll_w/h` | padding box（border 全为 px/未设置）+ 后代 border box 溢出（fixed 后代逃逸不计），沿用旧 JS 公式（溢出侧加 padding） | 逐行可用；无盒行或 border 非确定性宽度返回 `None`（[`V2AbiSession::scroll_size`]） |
//! | `sticky_index` / sticky 表 | 真实 `layout::positioning::solve_sticky_tree`（节点 flags/style `position:sticky` + inset 槽 + Header `scroll_x/y` 视口 + 最近祖先 content box 钳制），前序求解后按输出行映射 | 逐行可用；sticky 行经 `apply_sticky_rows` 回填 `rect_margin` 为位移后 margin box |
//! | `sticky-v1` 位移表（M423，默认关闭 feature） | 复用 `solve_sticky_tree`，以 `air_layout_sticky_set_scroll` 传入的逐行 scroll/viewport 覆盖重算，按前序 `total[i] = own[i] + total[parent[i]]` 合成祖先或自身总位移，打包 4 word/行 `[node_row u32, dx f32, dy f32, flags u32]`；不重排、不改布局输出、不推进 `relayout_count`/`output_generation` | 仅 `--features sticky-v1` 导出 4 个加法函数（`air_layout_sticky_set_scroll` / `air_layout_sticky_disp_count` / `air_layout_sticky_disp_ptr` / `air_layout_sticky_disp_stride_u32`）；每个成功 relayout 的输出行一行 |
//! | `clip_resolved` / resolved clip 几何表 | 真实 `layout::clip_resolve::resolve_clip_shape_for_box`（typed style word 111 `clipShapeRef` → `clipShapes` 侧表，1-based；`air_layout_set_clip_shapes` 注册 word 流） | 逐行可用；成功求解且非 `None` 形状写入可变长 word 表 |
//! | 伪盒合成行 / 伪盒元数据表 | `layout::pseudo_box::synthesize_pseudo_rows`（`air_layout_set_pseudo_specs` 注册 `OriginPseudoSpecs`；展开为前序行交给真实引擎布局，输出 `FLAG_PSEUDO` + before/after 位，`air_layout_pseudo_ptr/count` 暴露 `(node_row, origin_row, pseudo_kind)`） | 存在伪规格时输出行数 = 展开行数；无规格时保持原始行序。M39：`V2AbiSession` 持久化展开视图，连续 `relayout` 复用缓存、基础会话变化时原位更新（样式表未变则保留已解码样式），不每次重建临时 `V2Session` |
//! | `FLAG_ELLIPSIS` / `LINE_FLAG_ELLIPSIS` | 单行 nowrap/pre 文本行在 clipping 父盒溢出 + 样式链声明 ellipsis（StyleRecord rev 1 word 121 非 0 优先，否则 side 表 `text-overflow` 兜底）+ 省略号 advance 可测（side 表提示或 FontAsset `…` advance）时按扩展字素簇（UAX #29，同 `src/air-font/grapheme-break.mjs`）截断到父内容宽 | 逐行可用；无法实测省略号宽时 fail-safe 不截断不置位。**契约（M253 S2c：布局 flag + provider 省略号字形）**：内核是 flag 权威（`FLAG_ELLIPSIS` + `LINE_FLAG_ELLIPSIS`），provider FontChain 是度量/字形权威（U+2026 advance + face）；`LINE_FLAG_ELLIPSIS` 置位行的 `[start_char, end_char)` 末字符槽（`end_char - 1`）是保留给 `…`（U+2026）的虚拟占位槽，源前缀为 `[start_char, end_char - 1)`（可为空），末槽不消费源文本字符、`end_char` 之后仍可能有未显示源文本；消费方渲染 `源前缀 + "…"`。EMIT_GLYPHS 时该虚拟槽输出 glyph 行：`code_point = U+2026`、`flags` bit1 `ELLIPSIS`、`advance = provider U+2026 advance`、`face_slot` 按 provider 字链对 U+2026 选面、空字节区间落在保留前缀末端 |
//! | `LINE_FLAG_JUSTIFY`（M271） | CSS Text 3 §7.3 `text-align: justify`：仅软折行收尾的非段落末行；展开点只有 U+0020 空格单元（NBSP/定宽空格不作展开点，行尾连续空格不计）；每空格等额分摊 `(对齐宽 - 内容宽) / 空格数` | 逐行可用；行宽 `w` 为对齐盒宽，末行/硬换行前/无空格行不拉伸。EMIT_GLYPHS 时空格簇 `reserved0`（offset 56，别名 `V2_ABI_GLYPH_OFF_JUSTIFY_EXTRA`）存 `justify_extra` f32 bits，`x` 已按 `x[i+1] = x[i] + advance[i] + justify_extra[i]` 展开、`advance` 保持基础步进（JS `glyph.justifyExtra` 同口径） |
//! | `LINE_FLAG_SOFT_HYPHEN`（M271） | U+00AD 软连字符：UAX #14 BA 后产生断行机会；行内保持隐藏零宽；恰在软折行行尾且 provider 实测 U+002D advance（FontChain U+002D 度量，`V2TextInput::soft_hyphen_advance`）时替换为可见 U+002D，行宽 `w` 含连字符 advance | 逐行可用；无 provider 连字符度量（显式 advance 路径）→ `None` fail-safe 不显形；`内容 + 连字符 > 行宽`（JS M748）→ 禁用该断点继续排、不显形；段尾/硬换行前/行内不显形。EMIT_GLYPHS 时该簇输出 `code_point = U+002D`、`flags` bit7 `SOFT_HYPHEN`、`advance = 连字符 advance`、`char_start/end` 与字节区间指向源 U+00AD 槽位 |
//! | `FLAG_PCT_TRANSFORM` / `transform_pct_flags` | StyleRecord rev 1 word 125（`TRANSFORM_PCT_MASK` 子集，非 0 优先；否则 side 表 `transform pct flags` 兜底） | 逐行可用；两者均无记录为 0 |
//! | touched 行/区间、`row_output_gen`、`line_gen` | `V2Session::relayout_begin/mark_relayout_complete` 与按行行盒 diff | 始终可用（`relayout` 成功后） |
//!
//! 输出行中不可用列写中性哨兵（`rect_margin`/`clip_rect` = 全零、`transform_resolved` =
//! 单位矩阵、`scroll_w/h` = 0、`sticky_index` = [`V2_ABI_STICKY_INDEX_NONE`]、`clip_resolved`
//! = [`V2_ABI_CLIP_RESOLVED_NONE`]），**不能**把哨兵当几何使用；宿主必须经
//! [`V2AbiSession::output_availability`] 与逐列 `Option` getter 判断可用性
//! （`scroll_w/h` 逐行可解性由 [`V2AbiSession::scroll_size`] 表达）。
//!
//! # 增量语义与已知限制
//!
//! - `style_deletes`：`V2SessionDelta`（精确 API）只支持 style upsert/append，没有删除
//!   样式行的操作；本层对非空 `style_deletes` 返回
//!   [`V2AbiError::StyleDeleteUnsupported`]，绝不静默忽略或伪造全零记录。
//! - `text_run_updates` / `text_run_removals` 与节点/style 增量同事务：任意解码或
//!   `V2Session::apply_delta` 失败都保持暂存表与会话逐位不变。
//! - `text_run_count` 校验：被 `HAS_TEXT` 节点引用的 `text_run_id` 必须已暂存；暂存表
//!   中未被引用的 id 不强制 `< text_run_count`（`stage_text_run` 在 `set_tree` 之后会
//!   直接拒绝越界 id）。
//! - **持久伪盒展开视图 / gen-keyed 文本行缓存（M39 Stage 1，内部优化；输出与全新
//!   全量布局逐字节一致）**：伪规格激活时 [`V2AbiSession`] 持有持久展开视图，以
//!   （基础会话 `session_generation`，`pseudo_specs_epoch`）为 key：连续 `relayout` 直接
//!   复用；基础会话变化时若样式表未变（`style_count` 与 `style_gen` 序列相同）则保留
//!   展开会话已解码样式表并原位替换展开列（[`V2Session::replace_columns_keep_styles`]），
//!   样式表变化或首次构建才重新同步样式。`HAS_TEXT` 行的 [`V2TextInput`] 物化与省略号
//!   advance 按 `(run_id, run_gen, style_id, style_gen, font_asset_gen, header
//!   font_asset_id, root_font_size, side_tables_gen)` key 缓存，命中时不重新调用
//!   `materialize_text_run`。累计计数经 [`V2AbiSession::cache_stats`] 暴露，每次
//!   `relayout` 的计数经 [`V2AbiRelayoutReport`] 的 `pseudo_view_reused` /
//!   `text_rows_materialized` / `text_rows_reused` 暴露（Rust API；wasm 导出契约保持
//!   34 个 `air_layout_*` 不变，stats 不进入 wasm ABI）。
//!
//! wasm 导出面之外的内部辅助（如摘要/可用性查询）仍为 crate/测试消费，模块级
//! `allow(dead_code)` 避免未接线辅助刷屏告警（与 `v2_session` / `v2_layout_driver` /
//! `rich_output` 同惯例）。
#![allow(dead_code)]

use crate::fx_hash::{FxHashMap, FxHashSet};
use crate::input::is_valid_viewport_dimension;
use crate::layout::clip_resolve::{
    resolve_clip_shape_for_box, BorderRadii, FillRule, PositionComponent, PositionKeyword,
    Rect as ClipRect, ResolvedClipShape, ShapeLength, ShapePoint, ShapePosition, ShapeRadii4,
    ShapeRadius, SymbolicClipShape,
};
use crate::layout::font_advance::{FontAdvanceError, FontChain, FontChainEntry};
use crate::layout::font_run_bridge::{
    build_text_input as build_font_run_text_input, FontRunBridgeError, TextRunFontSpec,
    TextTransformMode, WhiteSpaceMode,
};
#[cfg(feature = "abi-v2")]
use crate::layout::font_run_bridge::{is_zero_width_format_glyph, spacing_tail_mask};
use crate::layout::grapheme::cluster_boundaries;
use crate::layout::pseudo_box::{
    synthesize_pseudo_rows, OriginPseudoSpecs, PseudoBoxError, PseudoBoxSpec, PseudoInputRow,
    PSEUDO_KIND_AFTER, PSEUDO_KIND_BEFORE, PSEUDO_KIND_NONE,
};
use crate::layout::side_tables::{parse_side_tables_words, V2SideTables};
#[cfg(feature = "hooks-v1")]
use crate::layout::extras::LayoutExtrasTable;
use crate::layout::rich_output::{
    apply_sticky_rows, compute_clip_rect, intersect_rects, paint_order_key, solve_sticky_tree,
    sticky_inset_to_f32, RichLineRow, RichOutputRow, RichOutputTables, StickyEdges, StickyError,
    StickyInsets, StickyOffset, StickyOutputRow, StickyRect, StickyTreeInput, StickyTreeSolution,
    FLAG_CLIPPED, FLAG_DISPLAY_NONE, FLAG_ELLIPSIS, FLAG_FIXED, FLAG_FIXED_CLIP_ESCAPED,
    FLAG_HAS_BASELINE, FLAG_PCT_TRANSFORM, FLAG_PSEUDO, FLAG_STICKY, FLAG_TRANSFORM_CB,
    LINE_FLAG_ELLIPSIS, LINE_FLAG_FIRST, LINE_FLAG_JUSTIFY, LINE_FLAG_LAST,
    LINE_FLAG_SOFT_HYPHEN, RICH_CLIP_RESOLVED_NONE,
    RICH_HEADER_BYTES, RICH_LINE_COLUMN_COUNT, RICH_LINE_OFF_BASELINE_Y, RICH_LINE_OFF_END_CHAR,
    RICH_LINE_OFF_FLAGS, RICH_LINE_OFF_H, RICH_LINE_OFF_LINE_INDEX, RICH_LINE_OFF_NODE_ROW,
    RICH_LINE_OFF_START_CHAR, RICH_LINE_OFF_W, RICH_LINE_OFF_X, RICH_LINE_OFF_Y,
    RICH_LINE_STRIDE_BYTES, RICH_LINES_MAGIC, RICH_OUT_OFF_BASELINE_Y, RICH_OUT_OFF_CLIP_RECT,
    RICH_OUT_OFF_CLIP_RESOLVED, RICH_OUT_OFF_EXTERNAL_NODE_ID, RICH_OUT_OFF_FLAGS_OUT,
    RICH_OUT_OFF_LINE_COUNT, RICH_OUT_OFF_LINE_START, RICH_OUT_OFF_PAINT_ORDER_KEY,
    RICH_OUT_OFF_RECT_BORDER, RICH_OUT_OFF_RECT_CONTENT, RICH_OUT_OFF_RECT_MARGIN,
    RICH_OUT_OFF_SCROLL_H, RICH_OUT_OFF_SCROLL_W, RICH_OUT_OFF_STICKY_INDEX,
    RICH_OUT_OFF_TRANSFORM_PCT_FLAGS, RICH_OUT_OFF_TRANSFORM_RESOLVED, RICH_OUTPUT_COLUMN_COUNT,
    RICH_OUTPUT_MAGIC, RICH_OUTPUT_STRIDE_BYTES, RICH_OUTPUT_STRIDE_WORDS, RICH_STICKY_INDEX_NONE,
    TRANSFORM_PCT_MASK,
};
use crate::style::font_asset::{decode_font_asset, FontAsset, FontAssetError};
#[cfg(feature = "sticky-v1")]
use crate::sticky_v1::StickyDisplacementState;
#[cfg(feature = "abi-v2")]
use crate::style::TYPED_STYLE_WORD_TEXT_TRANSFORM;
use crate::style::{
    effective_text_overflow_with_fallback, effective_transform_pct_flags_with_fallback,
    TypedStyleError,
    TYPED_STYLE_LINE_HEIGHT_KIND_PX, TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS,
    TYPED_STYLE_POSITION_KEYWORDS, TYPED_STYLE_STRIDE_WORDS, TYPED_STYLE_UNIT_PX,
    TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT,
    TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT,
    TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT,
    TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT,
    TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, TYPED_STYLE_WORD_BOTTOM_UNIT,
    TYPED_STYLE_WORD_BOTTOM_VALUE, TYPED_STYLE_WORD_CLIP_SHAPE_REF, TYPED_STYLE_WORD_FONT_SIZE_KIND,
    TYPED_STYLE_WORD_FONT_SIZE_VALUE, TYPED_STYLE_WORD_LETTER_SPACING,
    TYPED_STYLE_WORD_LINE_HEIGHT_KIND, TYPED_STYLE_WORD_LINE_HEIGHT_VALUE,
    TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_WORD_LEFT_VALUE,
    TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE,
    TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
    TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE,
    TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_WORD_MARGIN_TOP_VALUE, TYPED_STYLE_WORD_OVERFLOW,
    TYPED_STYLE_WORD_OVERFLOW_X, TYPED_STYLE_WORD_OVERFLOW_Y,
    TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE,
    TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_WORD_PADDING_RIGHT_VALUE,
    TYPED_STYLE_WORD_POSITION,
    TYPED_STYLE_WORD_RIGHT_UNIT, TYPED_STYLE_WORD_RIGHT_VALUE, TYPED_STYLE_WORD_TOP_UNIT,
    TYPED_STYLE_WORD_TOP_VALUE, TYPED_STYLE_WORD_TRANSFORM_REF, TYPED_STYLE_WORD_WHITE_SPACE,
    TYPED_STYLE_WHITE_SPACE_KEYWORDS,
    TYPED_STYLE_WORD_Z_INDEX_KIND, TYPED_STYLE_Z_INDEX_KIND_INTEGER,
    TYPED_STYLE_WORD_Z_INDEX_VALUE,
};
use crate::v2_layout_driver::{
    V2DriverBoxRow, V2DriverLineRow, V2LayoutDriver, V2LayoutDriverError, V2LayoutRequest,
    V2LayoutStats, V2TextInput, V2_DRIVER_BOX_FLAG_CONTENT, V2_DRIVER_BOX_FLAG_RECT,
};
use crate::v2_session::{
    V2NewRow, V2NodePatch, V2RowSelector, V2Session, V2SessionDelta, V2SessionDeltaView,
    V2SessionError, V2SessionInput,
};
use crate::v2_tree::{
    V2NodeFlags, V2OwnedTreeColumns, V2TreeColumns, V2TreeError, V2ValidatedTree, NONE_TEXT_RUN,
};
use std::collections::BTreeMap;
use std::fmt;
use std::ptr;

// ABI v2 StyleTable 固定步长：128×u32 / 512 B（§3.3.1）。
const _: () = assert!(TYPED_STYLE_STRIDE_WORDS == 128);

// ---------------------------------------------------------------------------
// 公共常量：ABI 版本、Header flags、容量上限、输出步长与列偏移
// ---------------------------------------------------------------------------

/// ABI v2 版本号（§3.3 Header `abi_version` 的唯一合法值）。
pub const V2_ABI_VERSION: u32 = 2;

/// Header `flags`：全量树提交（`set_tree` 必须置位）。
pub const V2_ABI_HEADER_FLAG_FULL: u32 = 1 << 0;
/// Header `flags`：增量提交（`apply_delta` 语义）。
pub const V2_ABI_HEADER_FLAG_INCREMENTAL: u32 = 1 << 1;
/// Header `flags` 已知位掩码；其余位 → [`V2AbiError::UnknownHeaderFlags`]。
pub const V2_ABI_HEADER_KNOWN_FLAGS: u32 = V2_ABI_HEADER_FLAG_FULL | V2_ABI_HEADER_FLAG_INCREMENTAL;

/// Header `font_asset_id` 哨兵：本帧不使用 FontAsset（文本必须提供显式 advance 与度量）。
pub const V2_ABI_FONT_ASSET_NONE: u32 = u32::MAX;

/// 单个裸指针切片读取的字节上限（64 MiB）。伪造的 `u32::MAX` 长度在分配前被拒绝。
pub const V2_ABI_MAX_BYTES: usize = 64 * 1024 * 1024;
/// 节点列行数上限（1M）。
pub const V2_ABI_MAX_NODES: usize = 1 << 20;
/// StyleTable 行数上限（= [`V2_ABI_MAX_BYTES`] / 512 B 记录 = 131,072）。
pub const V2_ABI_MAX_STYLES: usize = V2_ABI_MAX_BYTES / (TYPED_STYLE_STRIDE_WORDS * 4);
/// 文本运行表 id 上限（1M）。
pub const V2_ABI_MAX_TEXT_RUNS: usize = 1 << 20;

/// 输出节点行字节跨度（= `RichOutputRow` 136 B = 34×u32）。
pub const V2_ABI_OUTPUT_STRIDE_BYTES: usize = RICH_OUTPUT_STRIDE_BYTES;
/// 输出节点行 4 字节字数（34）。
pub const V2_ABI_OUTPUT_STRIDE_WORDS: usize = RICH_OUTPUT_STRIDE_WORDS;
/// 输出行表字节跨度（= `RichLineRow` 40 B）。
pub const V2_ABI_LINE_STRIDE_BYTES: usize = RICH_LINE_STRIDE_BYTES;
/// touched 行号表元素字节数（u32）。
pub const V2_ABI_TOUCHED_ROW_STRIDE_BYTES: usize = 4;
/// touched 区间表元素字节数（`[start u32, end u32]`）。
pub const V2_ABI_TOUCHED_RANGE_STRIDE_BYTES: usize = 8;
/// 每行输出代次元素字节数（u64）。
pub const V2_ABI_ROW_GEN_STRIDE_BYTES: usize = 8;
/// 每行行盒代次元素字节数（u64）。
pub const V2_ABI_LINE_GEN_STRIDE_BYTES: usize = 8;

/// 字节序列化头长度（32 B，与 `rich_output` 一致）。
pub const V2_ABI_HEADER_BYTES: usize = RICH_HEADER_BYTES;
/// 节点行表 magic `R2RO`。
pub const V2_ABI_OUTPUT_MAGIC: u32 = RICH_OUTPUT_MAGIC;
/// 行表 magic `R2RL`。
pub const V2_ABI_LINES_MAGIC: u32 = RICH_LINES_MAGIC;
/// 节点行表列数（16）。
pub const V2_ABI_OUTPUT_COLUMN_COUNT: usize = RICH_OUTPUT_COLUMN_COUNT;
/// 行表列数（10）。
pub const V2_ABI_LINE_COLUMN_COUNT: usize = RICH_LINE_COLUMN_COUNT;

/// `RichOutputRow::paint_order_key` 字节偏移（0）。
pub const V2_ABI_OUT_OFF_PAINT_ORDER_KEY: usize = RICH_OUT_OFF_PAINT_ORDER_KEY;
/// `RichOutputRow::rect_border` 字节偏移（8）。
pub const V2_ABI_OUT_OFF_RECT_BORDER: usize = RICH_OUT_OFF_RECT_BORDER;
/// `RichOutputRow::rect_content` 字节偏移（24）。
pub const V2_ABI_OUT_OFF_RECT_CONTENT: usize = RICH_OUT_OFF_RECT_CONTENT;
/// `RichOutputRow::rect_margin` 字节偏移（40）。
pub const V2_ABI_OUT_OFF_RECT_MARGIN: usize = RICH_OUT_OFF_RECT_MARGIN;
/// `RichOutputRow::clip_rect` 字节偏移（56）。
pub const V2_ABI_OUT_OFF_CLIP_RECT: usize = RICH_OUT_OFF_CLIP_RECT;
/// `RichOutputRow::transform_resolved` 字节偏移（72）。
pub const V2_ABI_OUT_OFF_TRANSFORM_RESOLVED: usize = RICH_OUT_OFF_TRANSFORM_RESOLVED;
/// `RichOutputRow::baseline_y` 字节偏移（96）。
pub const V2_ABI_OUT_OFF_BASELINE_Y: usize = RICH_OUT_OFF_BASELINE_Y;
/// `RichOutputRow::line_start` 字节偏移（100）。
pub const V2_ABI_OUT_OFF_LINE_START: usize = RICH_OUT_OFF_LINE_START;
/// `RichOutputRow::line_count` 字节偏移（104）。
pub const V2_ABI_OUT_OFF_LINE_COUNT: usize = RICH_OUT_OFF_LINE_COUNT;
/// `RichOutputRow::scroll_w` 字节偏移（108）。
pub const V2_ABI_OUT_OFF_SCROLL_W: usize = RICH_OUT_OFF_SCROLL_W;
/// `RichOutputRow::scroll_h` 字节偏移（112）。
pub const V2_ABI_OUT_OFF_SCROLL_H: usize = RICH_OUT_OFF_SCROLL_H;
/// `RichOutputRow::flags_out` 字节偏移（116）。
pub const V2_ABI_OUT_OFF_FLAGS_OUT: usize = RICH_OUT_OFF_FLAGS_OUT;
/// `RichOutputRow::sticky_index` 字节偏移（120）。
pub const V2_ABI_OUT_OFF_STICKY_INDEX: usize = RICH_OUT_OFF_STICKY_INDEX;
/// `RichOutputRow::transform_pct_flags` 字节偏移（124）。
pub const V2_ABI_OUT_OFF_TRANSFORM_PCT_FLAGS: usize = RICH_OUT_OFF_TRANSFORM_PCT_FLAGS;
/// `RichOutputRow::clip_resolved` 字节偏移（128）。
pub const V2_ABI_OUT_OFF_CLIP_RESOLVED: usize = RICH_OUT_OFF_CLIP_RESOLVED;
/// `RichOutputRow::external_node_id` 字节偏移（132）。
pub const V2_ABI_OUT_OFF_EXTERNAL_NODE_ID: usize = RICH_OUT_OFF_EXTERNAL_NODE_ID;

/// `RichLineRow::node_row` 字节偏移（0）。
pub const V2_ABI_LINE_OFF_NODE_ROW: usize = RICH_LINE_OFF_NODE_ROW;
/// `RichLineRow::line_index` 字节偏移（4）。
pub const V2_ABI_LINE_OFF_LINE_INDEX: usize = RICH_LINE_OFF_LINE_INDEX;
/// `RichLineRow::start_char` 字节偏移（8）。
pub const V2_ABI_LINE_OFF_START_CHAR: usize = RICH_LINE_OFF_START_CHAR;
/// `RichLineRow::end_char` 字节偏移（12）。
pub const V2_ABI_LINE_OFF_END_CHAR: usize = RICH_LINE_OFF_END_CHAR;
/// `RichLineRow::x` 字节偏移（16）。
pub const V2_ABI_LINE_OFF_X: usize = RICH_LINE_OFF_X;
/// `RichLineRow::y` 字节偏移（20）。
pub const V2_ABI_LINE_OFF_Y: usize = RICH_LINE_OFF_Y;
/// `RichLineRow::w` 字节偏移（24）。
pub const V2_ABI_LINE_OFF_W: usize = RICH_LINE_OFF_W;
/// `RichLineRow::h` 字节偏移（28）。
pub const V2_ABI_LINE_OFF_H: usize = RICH_LINE_OFF_H;
/// `RichLineRow::baseline_y` 字节偏移（32）。
pub const V2_ABI_LINE_OFF_BASELINE_Y: usize = RICH_LINE_OFF_BASELINE_Y;
/// `RichLineRow::flags` 字节偏移（36）。
pub const V2_ABI_LINE_OFF_FLAGS: usize = RICH_LINE_OFF_FLAGS;

/// `flags_out` bit0：被祖先 overflow / 视口裁剪（`clip_rect` 严格小于 border box）。
pub const V2_ABI_FLAG_CLIPPED: u32 = FLAG_CLIPPED;
/// `flags_out` bit1：`position: fixed`。
pub const V2_ABI_FLAG_FIXED: u32 = FLAG_FIXED;
/// `flags_out` bit2：sticky 节点（`sticky_index >= 0` 时由 `apply_sticky_rows` 置位）。
pub const V2_ABI_FLAG_STICKY: u32 = FLAG_STICKY;
/// `flags_out` bit3：合成伪盒。
pub const V2_ABI_FLAG_PSEUDO: u32 = FLAG_PSEUDO;
/// `flags_out` bit4：文本省略号截断已应用（见 `text-overflow: ellipsis` 输出规则）。
pub const V2_ABI_FLAG_ELLIPSIS: u32 = FLAG_ELLIPSIS;
/// `flags_out` bit5：`display: none`。
pub const V2_ABI_FLAG_DISPLAY_NONE: u32 = FLAG_DISPLAY_NONE;
/// `flags_out` bit6：transform 建立包含块。
pub const V2_ABI_FLAG_TRANSFORM_CB: u32 = FLAG_TRANSFORM_CB;
/// `flags_out` bit7：transform 含百分比分量（等价于 `transform_pct_flags != 0`）。
pub const V2_ABI_FLAG_PCT_TRANSFORM: u32 = FLAG_PCT_TRANSFORM;
/// `flags_out` bit8：`baseline_y` 为真实行盒首基线。
pub const V2_ABI_FLAG_HAS_BASELINE: u32 = FLAG_HAS_BASELINE;
/// `flags_out` bit9：fixed 元素逃逸祖先 overflow clip（仅受视口约束）。
pub const V2_ABI_FLAG_FIXED_CLIP_ESCAPED: u32 = FLAG_FIXED_CLIP_ESCAPED;
/// 行表 `flags` bit0：节点首行。
pub const V2_ABI_LINE_FLAG_FIRST: u32 = LINE_FLAG_FIRST;
/// 行表 `flags` bit1：节点末行。
pub const V2_ABI_LINE_FLAG_LAST: u32 = LINE_FLAG_LAST;
/// 行表 `flags` bit2：该行以省略号截断（落在节点末行）。置位行的 `[start_char, end_char)`
/// 末字符槽（`end_char - 1`）为 U+2026 `…` 的虚拟占位槽，源前缀是 `[start_char, end_char - 1)`。
pub const V2_ABI_LINE_FLAG_ELLIPSIS: u32 = LINE_FLAG_ELLIPSIS;
/// 行表 `flags` bit3（M271）：该行参与 CSS Text 3 §7.3 `text-align: justify` 的等额空格
/// 拉伸（软折行收尾的非段落末行）；行宽 `w` 为对齐盒宽，空格字形带 `justify_extra`。
pub const V2_ABI_LINE_FLAG_JUSTIFY: u32 = LINE_FLAG_JUSTIFY;
/// 行表 `flags` bit4（M271）：该行在软折行行尾把 U+00AD 软连字符显形为 U+002D
/// （行宽 `w` 已含 provider 实测连字符 advance；行区间末字符槽是源 U+00AD 槽位）。
pub const V2_ABI_LINE_FLAG_SOFT_HYPHEN: u32 = LINE_FLAG_SOFT_HYPHEN;
/// `sticky_index` 哨兵：非 sticky 行。
pub const V2_ABI_STICKY_INDEX_NONE: i32 = RICH_STICKY_INDEX_NONE;
/// `clip_resolved` 哨兵：无 resolved clip 几何（未引用/未注册/求解失败/None 形状）。
pub const V2_ABI_CLIP_RESOLVED_NONE: u32 = RICH_CLIP_RESOLVED_NONE;
/// `transform_pct_flags` 已知位掩码。
pub const V2_ABI_TRANSFORM_PCT_MASK: u32 = TRANSFORM_PCT_MASK;

// 编译期锁定输出步长与列偏移（与 `rich_output` 常量逐位一致）。
const _: () = {
    assert!(V2_ABI_OUTPUT_STRIDE_BYTES == 136);
    assert!(V2_ABI_OUTPUT_STRIDE_BYTES == V2_ABI_OUTPUT_STRIDE_WORDS * 4);
    assert!(V2_ABI_OUTPUT_STRIDE_BYTES % 8 == 0);
    assert!(V2_ABI_LINE_STRIDE_BYTES == 40);
    assert!(V2_ABI_OUT_OFF_PAINT_ORDER_KEY == 0);
    assert!(V2_ABI_OUT_OFF_RECT_BORDER == 8);
    assert!(V2_ABI_OUT_OFF_RECT_CONTENT == 24);
    assert!(V2_ABI_OUT_OFF_RECT_MARGIN == 40);
    assert!(V2_ABI_OUT_OFF_CLIP_RECT == 56);
    assert!(V2_ABI_OUT_OFF_TRANSFORM_RESOLVED == 72);
    assert!(V2_ABI_OUT_OFF_BASELINE_Y == 96);
    assert!(V2_ABI_OUT_OFF_LINE_START == 100);
    assert!(V2_ABI_OUT_OFF_LINE_COUNT == 104);
    assert!(V2_ABI_OUT_OFF_SCROLL_W == 108);
    assert!(V2_ABI_OUT_OFF_SCROLL_H == 112);
    assert!(V2_ABI_OUT_OFF_FLAGS_OUT == 116);
    assert!(V2_ABI_OUT_OFF_STICKY_INDEX == 120);
    assert!(V2_ABI_OUT_OFF_TRANSFORM_PCT_FLAGS == 124);
    assert!(V2_ABI_OUT_OFF_CLIP_RESOLVED == 128);
    assert!(V2_ABI_OUT_OFF_EXTERNAL_NODE_ID == 132);
    assert!(V2_ABI_OUT_OFF_EXTERNAL_NODE_ID + 4 == V2_ABI_OUTPUT_STRIDE_BYTES);
    assert!(V2_ABI_LINE_OFF_NODE_ROW == 0);
    assert!(V2_ABI_LINE_OFF_LINE_INDEX == 4);
    assert!(V2_ABI_LINE_OFF_START_CHAR == 8);
    assert!(V2_ABI_LINE_OFF_END_CHAR == 12);
    assert!(V2_ABI_LINE_OFF_X == 16);
    assert!(V2_ABI_LINE_OFF_Y == 20);
    assert!(V2_ABI_LINE_OFF_W == 24);
    assert!(V2_ABI_LINE_OFF_H == 28);
    assert!(V2_ABI_LINE_OFF_BASELINE_Y == 32);
    assert!(V2_ABI_LINE_OFF_FLAGS == 36);
    assert!(V2_ABI_LINE_OFF_FLAGS + 4 == V2_ABI_LINE_STRIDE_BYTES);
    assert!(V2_ABI_TOUCHED_ROW_STRIDE_BYTES == 4);
    assert!(V2_ABI_TOUCHED_RANGE_STRIDE_BYTES == 8);
    assert!(V2_ABI_ROW_GEN_STRIDE_BYTES == 8);
    assert!(V2_ABI_LINE_GEN_STRIDE_BYTES == 8);
    assert!(V2_ABI_MAX_STYLES == 131_072);
};

// ---------------------------------------------------------------------------
// 稳定 u32 错误码
// ---------------------------------------------------------------------------

pub const V2_ABI_ERR_OK: u32 = 0;
pub const V2_ABI_ERR_INVALID_ABI_VERSION: u32 = 1;
pub const V2_ABI_ERR_UNKNOWN_HEADER_FLAGS: u32 = 2;
pub const V2_ABI_ERR_HEADER_FLAG_MODE: u32 = 3;
pub const V2_ABI_ERR_INVALID_VIEWPORT: u32 = 4;
pub const V2_ABI_ERR_INVALID_ROOT_FONT_SIZE: u32 = 5;
pub const V2_ABI_ERR_INVALID_DPR: u32 = 6;
pub const V2_ABI_ERR_INVALID_SCROLL: u32 = 7;
pub const V2_ABI_ERR_HEADER_COUNT_MISMATCH: u32 = 8;
pub const V2_ABI_ERR_STYLE_RECORD_LENGTH: u32 = 9;
pub const V2_ABI_ERR_TREE: u32 = 10;
pub const V2_ABI_ERR_STYLE_DECODE: u32 = 11;
pub const V2_ABI_ERR_SESSION: u32 = 12;
pub const V2_ABI_ERR_STYLE_DELETE_UNSUPPORTED: u32 = 13;
pub const V2_ABI_ERR_TEXT_DECODE: u32 = 14;
pub const V2_ABI_ERR_INVALID_TEXT_ENCODING: u32 = 15;
pub const V2_ABI_ERR_TEXT_RUN_MISSING: u32 = 16;
pub const V2_ABI_ERR_TEXT_RUN_OUT_OF_RANGE: u32 = 17;
pub const V2_ABI_ERR_TEXT_ADVANCE_MISSING: u32 = 18;
pub const V2_ABI_ERR_TEXT_ADVANCE_COUNT: u32 = 19;
pub const V2_ABI_ERR_TEXT_INPUT_INVALID: u32 = 20;
pub const V2_ABI_ERR_TEXT_METRICS_MISSING: u32 = 21;
pub const V2_ABI_ERR_INVALID_FONT_ASSET_ID: u32 = 22;
pub const V2_ABI_ERR_FONT_ASSET_MISSING: u32 = 23;
pub const V2_ABI_ERR_FONT_ASSET_DECODE: u32 = 24;
pub const V2_ABI_ERR_FONT_ADVANCE: u32 = 25;
pub const V2_ABI_ERR_EMPTY_FONT_CHAIN: u32 = 26;
pub const V2_ABI_ERR_DRIVER: u32 = 27;
pub const V2_ABI_ERR_RICH_OUTPUT: u32 = 28;
pub const V2_ABI_ERR_NULL_POINTER: u32 = 29;
pub const V2_ABI_ERR_MISALIGNED_POINTER: u32 = 30;
pub const V2_ABI_ERR_CAPACITY_EXCEEDED: u32 = 31;
pub const V2_ABI_ERR_INVALID_HANDLE: u32 = 32;
pub const V2_ABI_ERR_SESSION_NOT_READY: u32 = 33;
pub const V2_ABI_ERR_STYLE_TABLE_LENGTH: u32 = 34;
pub const V2_ABI_ERR_OUTPUT_SHAPE: u32 = 35;
/// wasm 描述符字段值非法（未知 selector kind / 未知 patch mask 位 / 非法 flag 等）。
pub const V2_ABI_ERR_INVALID_RECORD: u32 = 36;
/// FFI 边界捕获到 panic（纵深防御；正常校验路径不会触发）。
pub const V2_ABI_ERR_PANIC: u32 = 37;
/// 伪盒合成失败（`pseudo_box` 校验错误）。
pub const V2_ABI_ERR_PSEUDO: u32 = 38;
/// `font_run_bridge` 字体运行整形失败（white-space / spacing / line-height 等）。
pub const V2_ABI_ERR_FONT_RUN: u32 = 39;
/// sticky 求解失败（`positioning::solve_sticky_tree` 结构化错误）。
pub const V2_ABI_ERR_STICKY: u32 = 40;
/// M205 `abi-v2`: unknown `air_layout_set_text_options` flag bits (2..31).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_ERR_INVALID_TEXT_OPTIONS: u32 = 41;
/// M205 `abi-v2`: malformed FCH1 font chain container (header/version/face count/
/// alignment/bounds/overlap/duplicate). Bad FAF1 faces keep code 24.
#[cfg(feature = "abi-v2")]
pub const V2_ABI_ERR_FONT_CHAIN_DECODE: u32 = 42;
/// M209 零拷贝输入：指针/跨度未落在共享 `audit-arena` Layout 槽窗口内（越界、
/// 截断或扩容重定位后的陈旧指针）；`V2AbiError::ArenaPointer` 携带底层
/// [`audit_arena::ArenaError`]。
pub const V2_ABI_ERR_ARENA_POINTER: u32 = 43;
/// M242 `abi-v3`：handoff segment 错误基址（after M209 `ARENA_POINTER` = 43）。
/// `status = V2_ABI_ERR_HANDOFF_BASE + audit_arena::handoff::SegmentError::code()`，
/// 覆盖 codes `0..=10` → `44..=54`（[`V2AbiError::Handoff`]；`45..=54` 为实践中
/// 可返回的 `InvalidId..=Unsupported`，`44` 对应 `Ok` 保留不返回）。
#[cfg(feature = "abi-v3")]
pub const V2_ABI_ERR_HANDOFF_BASE: u32 = 44;
/// M242 `abi-v3`：handoff segment 错误码上界（`44 + Unsupported(10)` = 54）。
#[cfg(feature = "abi-v3")]
pub const V2_ABI_ERR_HANDOFF_MAX: u32 = V2_ABI_ERR_HANDOFF_BASE + 10;

/// `math-expr-v1` MXM1 stream decode/validation failure status base
/// (`55 + detail_code`, `detail_code` in `1..=16` → statuses `56..=71`, disjoint
/// from handoff `44..=54`). Pointer/null/alignment/capacity/arena failures use
/// the standard `29`/`30`/`31`/`43` codes; success is `0`.
#[cfg(feature = "math-expr-v1")]
pub const V2_ABI_ERR_MATH_EXPR_BASE: u32 = 55;

/// `flags_out` 附加位：`::before` 合成伪盒（与 `FLAG_PSEUDO` 同时置位）。
pub const V2_ABI_FLAG_PSEUDO_BEFORE: u32 = 1 << 10;
/// `flags_out` 附加位：`::after` 合成伪盒（与 `FLAG_PSEUDO` 同时置位）。
pub const V2_ABI_FLAG_PSEUDO_AFTER: u32 = 1 << 11;

/// sticky 表单行字节跨度（16 word = 64 B；little-endian）。
///
/// 布局：`0 node_index` u32、`4..20 margin_box` 4×f32、`20..36 constraint_cb_rect` 4×f32、
/// `36..52 inset_top/right/bottom/left` 4×f32（auto = [`crate::layout::rich_output::STICKY_AUTO_INSET_SENTINEL`]）、
/// `52 flags` u32（`STICKY_FLAG_*`）、`56 subtree_end` u32、`60 _reserved` u32（0）。
pub const V2_ABI_STICKY_STRIDE_BYTES: usize = 64;
/// sticky 表单行 word 数（16）。
pub const V2_ABI_STICKY_STRIDE_WORDS: usize = 16;
/// sticky 表行字段字节偏移。
pub const V2_ABI_STICKY_OFF_NODE_INDEX: usize = 0;
pub const V2_ABI_STICKY_OFF_MARGIN_BOX: usize = 4;
pub const V2_ABI_STICKY_OFF_CONSTRAINT_CB_RECT: usize = 20;
pub const V2_ABI_STICKY_OFF_INSET_TOP: usize = 36;
pub const V2_ABI_STICKY_OFF_INSET_RIGHT: usize = 40;
pub const V2_ABI_STICKY_OFF_INSET_BOTTOM: usize = 44;
pub const V2_ABI_STICKY_OFF_INSET_LEFT: usize = 48;
pub const V2_ABI_STICKY_OFF_FLAGS: usize = 52;
pub const V2_ABI_STICKY_OFF_SUBTREE_END: usize = 56;
pub const V2_ABI_STICKY_OFF_RESERVED: usize = 60;

/// 伪盒元数据表单行字节跨度（3 word = 12 B；每输出行一行，行号 = 输出行号）。
///
/// 布局：`0 node_row` u32、`4 origin_row` u32（原始输入行号；真实行 = 自身）、
/// `8 pseudo_kind` u32（0 = 真实节点、1 = `::before`、2 = `::after`）。
pub const V2_ABI_PSEUDO_STRIDE_BYTES: usize = 12;
/// 伪盒元数据表单行 word 数（3）。
pub const V2_ABI_PSEUDO_STRIDE_WORDS: usize = 3;
pub const V2_ABI_PSEUDO_OFF_NODE_ROW: usize = 0;
pub const V2_ABI_PSEUDO_OFF_ORIGIN_ROW: usize = 4;
pub const V2_ABI_PSEUDO_OFF_PSEUDO_KIND: usize = 8;

// ---------------------------------------------------------------------------
// M247 `abi-v3` handoff producer constants
// ---------------------------------------------------------------------------

/// M247: `LAYOUT_TREE_LINKS` (kind 11) node row word count (12 u32 = render node row).
#[cfg(feature = "abi-v3")]
pub const V2_ABI_TREE_LINK_STRIDE_WORDS: usize = 12;
/// M247: `LAYOUT_TREE_LINKS` node row byte stride (48 B; align 4).
#[cfg(feature = "abi-v3")]
pub const V2_ABI_TREE_LINK_STRIDE_BYTES: usize = V2_ABI_TREE_LINK_STRIDE_WORDS * 4;

/// M247: per-kind segment element alignments declared in `SegmentDesc::align`.
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_ROWS: u32 = 8;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_LINES: u32 = 4;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_GLYPHS: u32 = 8;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_TEXT_OUT: u32 = 1;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_STICKY: u32 = 4;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_PSEUDO: u32 = 4;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_CLIP_WORDS: u32 = 4;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_TREE_LINKS: u32 = 4;
#[cfg(feature = "abi-v3")]
pub const V2_ABI_SEGMENT_ALIGN_CHILDREN: u32 = 4;

/// M247: layout segment kinds published by [`air_layout_publish_segments`], in
/// publish (spec) order: `LAYOUT_ROWS`(3), `LAYOUT_LINES`(4), `LAYOUT_GLYPHS`(5),
/// `LAYOUT_TEXT_OUT`(6), `LAYOUT_STICKY`(8), `LAYOUT_PSEUDO`(9),
/// `LAYOUT_CLIP_WORDS`(10), `LAYOUT_TREE_LINKS`(11), `LAYOUT_CHILDREN`(12).
#[cfg(feature = "abi-v3")]
pub const LAYOUT_SEGMENT_KINDS: [u32; 9] = [
    audit_arena::handoff::KIND_LAYOUT_ROWS,
    audit_arena::handoff::KIND_LAYOUT_LINES,
    audit_arena::handoff::KIND_LAYOUT_GLYPHS,
    audit_arena::handoff::KIND_LAYOUT_TEXT_OUT,
    audit_arena::handoff::KIND_LAYOUT_STICKY,
    audit_arena::handoff::KIND_LAYOUT_PSEUDO,
    audit_arena::handoff::KIND_LAYOUT_CLIP_WORDS,
    audit_arena::handoff::KIND_LAYOUT_TREE_LINKS,
    audit_arena::handoff::KIND_LAYOUT_CHILDREN,
];

/// M247: `segment_ids` slot for a layout segment kind (`3..=6`, `8..=12`), or
/// `None` for kinds not owned by the layout producer (`FONT_ADVANCES` = 7 and
/// out-of-range values).
#[cfg(feature = "abi-v3")]
const fn layout_segment_slot(kind: u32) -> Option<usize> {
    match kind {
        audit_arena::handoff::KIND_LAYOUT_ROWS => Some(0),
        audit_arena::handoff::KIND_LAYOUT_LINES => Some(1),
        audit_arena::handoff::KIND_LAYOUT_GLYPHS => Some(2),
        audit_arena::handoff::KIND_LAYOUT_TEXT_OUT => Some(3),
        audit_arena::handoff::KIND_LAYOUT_STICKY => Some(4),
        audit_arena::handoff::KIND_LAYOUT_PSEUDO => Some(5),
        audit_arena::handoff::KIND_LAYOUT_CLIP_WORDS => Some(6),
        audit_arena::handoff::KIND_LAYOUT_TREE_LINKS => Some(7),
        audit_arena::handoff::KIND_LAYOUT_CHILDREN => Some(8),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// M205 `abi-v2` (CAP_TEXT): text options, LayoutGlyphRow, FCH1 font chain
// ---------------------------------------------------------------------------

/// M205 text option bit0: kernel applies the text pipeline (text-transform,
/// white-space, letter/word spacing, font-variant-numeric) from the typed
/// style + side tables + registered FontChain over the raw input text.
#[cfg(feature = "abi-v2")]
pub const V2_TEXT_OPT_RUST_PIPELINE: u32 = 1 << 0;
/// M205 text option bit1: emit `LayoutGlyphRow` rows and the UTF-8 visual
/// text_out buffer (`air_layout_glyphs_*` / `air_layout_text_out_*`).
#[cfg(feature = "abi-v2")]
pub const V2_TEXT_OPT_EMIT_GLYPHS: u32 = 1 << 1;
/// Known bits of `air_layout_set_text_options`; bits 2..31 are rejected with
/// [`V2_ABI_ERR_INVALID_TEXT_OPTIONS`].
#[cfg(feature = "abi-v2")]
pub const V2_TEXT_OPT_KNOWN_MASK: u32 = V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS;

/// `LayoutGlyphRow` byte stride (64 B = 16 little-endian u32 words, 8-byte aligned).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_STRIDE_BYTES: usize = 64;
/// `LayoutGlyphRow` 4-byte word count (16).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_STRIDE_WORDS: usize = 16;
/// `LayoutGlyphRow::node_row` byte offset (output row index).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_NODE_ROW: usize = 0;
/// `LayoutGlyphRow::line_index` byte offset.
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_LINE_INDEX: usize = 4;
/// `LayoutGlyphRow::char_start` byte offset (scalar start in the run visual text).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_CHAR_START: usize = 8;
/// `LayoutGlyphRow::char_end` byte offset (exclusive).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_CHAR_END: usize = 12;
/// `LayoutGlyphRow::text_byte_start` byte offset (into `air_layout_text_out`).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_TEXT_BYTE_START: usize = 16;
/// `LayoutGlyphRow::text_byte_end` byte offset (exclusive).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_TEXT_BYTE_END: usize = 20;
/// `LayoutGlyphRow::x` byte offset (cluster pen x, same space as line row x).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_X: usize = 24;
/// `LayoutGlyphRow::baseline_y` byte offset (same space as line row baseline_y).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_BASELINE_Y: usize = 28;
/// `LayoutGlyphRow::advance` byte offset (cluster advance px).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_ADVANCE: usize = 32;
/// `LayoutGlyphRow::font_asset_id` byte offset (`u32::MAX` = none).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_FONT_ASSET_ID: usize = 36;
/// `LayoutGlyphRow::face_slot` byte offset (0-based face index in the chain).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_FACE_SLOT: usize = 40;
/// `LayoutGlyphRow::code_point` byte offset (first scalar of the cluster).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_CODE_POINT: usize = 44;
/// `LayoutGlyphRow::flags` byte offset (`V2_ABI_GLYPH_FLAG_*`).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_FLAGS: usize = 48;
/// `LayoutGlyphRow::cluster_index` byte offset (ordinal within the line).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_CLUSTER_INDEX: usize = 52;
/// `LayoutGlyphRow::reserved0` byte offset (was reserved; M271 defines it as the
/// f32 bits of `justify_extra` for justified U+0020 space clusters, 0 otherwise).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_RESERVED0: usize = 56;
/// M271 alias: `LayoutGlyphRow::justify_extra` (f32 bits at offset 56; per-space
/// CSS Text 3 §7.3 justify expansion; 0 = not a justified space).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_JUSTIFY_EXTRA: usize = V2_ABI_GLYPH_OFF_RESERVED0;
/// `LayoutGlyphRow::reserved1` byte offset (must be 0).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_OFF_RESERVED1: usize = 60;

/// Glyph flag bit0: hidden zero-width format glyph / soft hyphen placeholder.
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_HIDDEN: u32 = 1 << 0;
/// Glyph flag bit1: virtual U+2026 ellipsis placeholder slot (`line.end_char - 1`).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_ELLIPSIS: u32 = 1 << 1;
/// Glyph flag bit2: tabular-numeric digit (RUST_PIPELINE + tabular-nums).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_TABULAR: u32 = 1 << 2;
/// Glyph flag bit3: ASCII space cluster (justify expansion point).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_JUSTIFY_SPACE: u32 = 1 << 3;
/// Glyph flag bit4: cluster carries the letter-spacing tail (spacingAfter).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_SPACING_TAIL: u32 = 1 << 4;
/// Glyph flag bit5: fallback face (`face_slot > 0`).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_FALLBACK_FACE: u32 = 1 << 5;
/// Glyph flag bit6: missing glyph (reserved; the kernel fails closed on missing
/// glyphs and has no policy that permits emitting them, so it is always 0).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_MISSING: u32 = 1 << 6;
/// Glyph flag bit7 (M271): soft-hyphen line-end replacement glyph. The source
/// slot is a U+00AD soft hyphen at the end of a soft-wrapped line; this glyph
/// row carries `code_point = U+002D`, the provider-measured hyphen `advance`,
/// the source U+00AD byte range and the hyphen face slot. `HIDDEN` is clear.
#[cfg(feature = "abi-v2")]
pub const V2_ABI_GLYPH_FLAG_SOFT_HYPHEN: u32 = 1 << 7;

/// FCH1 font chain container magic (bytes 0..4).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_FCH1_MAGIC: [u8; 4] = *b"FCH1";
/// FCH1 container version (word 1 must equal 1).
#[cfg(feature = "abi-v2")]
pub const V2_ABI_FCH1_VERSION: u32 = 1;
/// Maximum number of faces accepted in one FCH1 chain container.
#[cfg(feature = "abi-v2")]
pub const V2_ABI_FCH1_MAX_FACES: usize = 64;

/// M205 `LayoutGlyphRow` (64 B, `#[repr(C)]`, 16 little-endian words).
///
/// Layout (byte offset → field):
/// `0 node_row`, `4 line_index`, `8 char_start`, `12 char_end`,
/// `16 text_byte_start`, `20 text_byte_end`, `24 x` (f32), `28 baseline_y` (f32),
/// `32 advance` (f32), `36 font_asset_id`, `40 face_slot`, `44 code_point`,
/// `48 flags`, `52 cluster_index`, `56 justify_extra` (f32 bits; M271, was
/// reserved0), `60 reserved1` (0).
///
/// `char_start`/`char_end` are scalar (Rust `char`) indices into the row's
/// visual text; `text_byte_start`/`text_byte_end` index the UTF-8 `text_out`
/// buffer (concatenated visual text of `HAS_TEXT` rows in node_row order).
/// The virtual ellipsis slot (`flags` bit1) has `code_point = U+2026` and an
/// empty byte range at the end of the kept prefix.
///
/// M271 justify contract: on a `LINE_FLAG_JUSTIFY` line the U+0020 space
/// clusters carry `justify_extra` (f32 bits at offset 56), `x` already includes
/// the distributed expansion (`x[i+1] = x[i] + advance[i] + justify_extra[i]`),
/// and `advance` stays the unexpanded base advance (JS `glyph.justifyExtra`
/// parity). M271 soft-hyphen contract: the last cluster of a
/// `LINE_FLAG_SOFT_HYPHEN` line carries `V2_ABI_GLYPH_FLAG_SOFT_HYPHEN` with
/// `code_point = U+002D`, the provider hyphen advance and the source U+00AD
/// `char_start`/`char_end` + byte range.
#[cfg(feature = "abi-v2")]
#[repr(C, align(8))]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LayoutGlyphRow {
    pub node_row: u32,
    pub line_index: u32,
    pub char_start: u32,
    pub char_end: u32,
    pub text_byte_start: u32,
    pub text_byte_end: u32,
    pub x: f32,
    pub baseline_y: f32,
    pub advance: f32,
    pub font_asset_id: u32,
    pub face_slot: u32,
    pub code_point: u32,
    pub flags: u32,
    pub cluster_index: u32,
    pub reserved0: u32,
    pub reserved1: u32,
}

#[cfg(feature = "abi-v2")]
impl LayoutGlyphRow {
    /// Little-endian packed bytes (64 B) matching the ABI offsets above.
    pub fn to_le_bytes(&self) -> [u8; V2_ABI_GLYPH_STRIDE_BYTES] {
        let mut out = [0u8; V2_ABI_GLYPH_STRIDE_BYTES];
        let put_u32 = |out: &mut [u8; V2_ABI_GLYPH_STRIDE_BYTES], offset: usize, value: u32| {
            out[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        };
        let put_f32 = |out: &mut [u8; V2_ABI_GLYPH_STRIDE_BYTES], offset: usize, value: f32| {
            let sanitized = if value.is_finite() { value } else { 0.0 };
            out[offset..offset + 4].copy_from_slice(&sanitized.to_le_bytes());
        };
        put_u32(&mut out, V2_ABI_GLYPH_OFF_NODE_ROW, self.node_row);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_LINE_INDEX, self.line_index);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_CHAR_START, self.char_start);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_CHAR_END, self.char_end);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_TEXT_BYTE_START, self.text_byte_start);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_TEXT_BYTE_END, self.text_byte_end);
        put_f32(&mut out, V2_ABI_GLYPH_OFF_X, self.x);
        put_f32(&mut out, V2_ABI_GLYPH_OFF_BASELINE_Y, self.baseline_y);
        put_f32(&mut out, V2_ABI_GLYPH_OFF_ADVANCE, self.advance);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_FONT_ASSET_ID, self.font_asset_id);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_FACE_SLOT, self.face_slot);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_CODE_POINT, self.code_point);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_FLAGS, self.flags);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_CLUSTER_INDEX, self.cluster_index);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_RESERVED0, self.reserved0);
        put_u32(&mut out, V2_ABI_GLYPH_OFF_RESERVED1, self.reserved1);
        out
    }
}

#[cfg(feature = "abi-v2")]
const _: () = {
    assert!(std::mem::size_of::<LayoutGlyphRow>() == V2_ABI_GLYPH_STRIDE_BYTES);
    assert!(V2_ABI_GLYPH_STRIDE_BYTES == 64);
    assert!(V2_ABI_GLYPH_STRIDE_BYTES == V2_ABI_GLYPH_STRIDE_WORDS * 4);
    assert!(std::mem::offset_of!(LayoutGlyphRow, node_row) == V2_ABI_GLYPH_OFF_NODE_ROW);
    assert!(std::mem::offset_of!(LayoutGlyphRow, line_index) == V2_ABI_GLYPH_OFF_LINE_INDEX);
    assert!(std::mem::offset_of!(LayoutGlyphRow, char_start) == V2_ABI_GLYPH_OFF_CHAR_START);
    assert!(std::mem::offset_of!(LayoutGlyphRow, char_end) == V2_ABI_GLYPH_OFF_CHAR_END);
    assert!(std::mem::offset_of!(LayoutGlyphRow, text_byte_start) == V2_ABI_GLYPH_OFF_TEXT_BYTE_START);
    assert!(std::mem::offset_of!(LayoutGlyphRow, text_byte_end) == V2_ABI_GLYPH_OFF_TEXT_BYTE_END);
    assert!(std::mem::offset_of!(LayoutGlyphRow, x) == V2_ABI_GLYPH_OFF_X);
    assert!(std::mem::offset_of!(LayoutGlyphRow, baseline_y) == V2_ABI_GLYPH_OFF_BASELINE_Y);
    assert!(std::mem::offset_of!(LayoutGlyphRow, advance) == V2_ABI_GLYPH_OFF_ADVANCE);
    assert!(std::mem::offset_of!(LayoutGlyphRow, font_asset_id) == V2_ABI_GLYPH_OFF_FONT_ASSET_ID);
    assert!(std::mem::offset_of!(LayoutGlyphRow, face_slot) == V2_ABI_GLYPH_OFF_FACE_SLOT);
    assert!(std::mem::offset_of!(LayoutGlyphRow, code_point) == V2_ABI_GLYPH_OFF_CODE_POINT);
    assert!(std::mem::offset_of!(LayoutGlyphRow, flags) == V2_ABI_GLYPH_OFF_FLAGS);
    assert!(std::mem::offset_of!(LayoutGlyphRow, cluster_index) == V2_ABI_GLYPH_OFF_CLUSTER_INDEX);
    assert!(std::mem::offset_of!(LayoutGlyphRow, reserved0) == V2_ABI_GLYPH_OFF_RESERVED0);
    assert!(std::mem::offset_of!(LayoutGlyphRow, reserved1) == V2_ABI_GLYPH_OFF_RESERVED1);
    assert!(V2_ABI_GLYPH_OFF_RESERVED1 + 4 == V2_ABI_GLYPH_STRIDE_BYTES);
};

/// resolved clip 几何表记录 kind（每条记录头 4 word：`node_row`、`shape_kind`、
/// `fill_rule`、`point_count`，随后载荷为 little-endian f32/u32 word）。
pub const V2_ABI_CLIP_SHAPE_KIND_INSET: u32 = 1;
pub const V2_ABI_CLIP_SHAPE_KIND_CIRCLE: u32 = 2;
pub const V2_ABI_CLIP_SHAPE_KIND_ELLIPSE: u32 = 3;
pub const V2_ABI_CLIP_SHAPE_KIND_POLYGON: u32 = 4;
/// Inset 载荷 word 数（rect 4 + round_present 1 + horizontal 4 + vertical 4 = 13）。
pub const V2_ABI_CLIP_INSET_PAYLOAD_WORDS: usize = 13;
/// Circle 载荷 word 数（center_x, center_y, radius = 3）。
pub const V2_ABI_CLIP_CIRCLE_PAYLOAD_WORDS: usize = 3;
/// Ellipse 载荷 word 数（center_x, center_y, rx, ry = 4）。
pub const V2_ABI_CLIP_ELLIPSE_PAYLOAD_WORDS: usize = 4;
/// resolved clip 几何记录头 word 数（node_row, shape_kind, fill_rule, point_count = 4）。
pub const V2_ABI_CLIP_HEADER_WORDS: usize = 4;
/// resolved clip 几何表每条记录起始 word 的字节偏移单位（word = 4 B）。
pub const V2_ABI_CLIP_HEADER_BYTES: usize = V2_ABI_CLIP_HEADER_WORDS * 4;

/// ABI v2 输入 Header 字节数（12 个 4 字节 word，little-endian）。
pub const V2_ABI_INPUT_HEADER_BYTES: usize = 48;
/// ABI v2 输入 Header word 数（12）。
pub const V2_ABI_INPUT_HEADER_WORDS: usize = 12;
/// StyleTable 单条记录 word 数（= 128，固定步长）。
pub const V2_ABI_STYLE_STRIDE_WORDS: usize = TYPED_STYLE_STRIDE_WORDS;
/// StyleTable 单条记录字节数（512）。
pub const V2_ABI_STYLE_STRIDE_BYTES: usize = TYPED_STYLE_STRIDE_WORDS * 4;

/// `V2AbiNodePatchDesc::field_mask` 位：`parent_index`。
pub const V2_ABI_PATCH_PARENT_INDEX: u32 = 1 << 0;
/// `V2AbiNodePatchDesc::field_mask` 位：`style_id`。
pub const V2_ABI_PATCH_STYLE_ID: u32 = 1 << 1;
/// `V2AbiNodePatchDesc::field_mask` 位：`flags`。
pub const V2_ABI_PATCH_FLAGS: u32 = 1 << 2;
/// `V2AbiNodePatchDesc::field_mask` 位：`text_run_id`。
pub const V2_ABI_PATCH_TEXT_RUN_ID: u32 = 1 << 3;
/// `V2AbiNodePatchDesc::field_mask` 位：`intrinsic_w`。
pub const V2_ABI_PATCH_INTRINSIC_W: u32 = 1 << 4;
/// `V2AbiNodePatchDesc::field_mask` 位：`intrinsic_h`。
pub const V2_ABI_PATCH_INTRINSIC_H: u32 = 1 << 5;
/// `V2AbiNodePatchDesc::field_mask` 位：`col_span`。
pub const V2_ABI_PATCH_COL_SPAN: u32 = 1 << 6;
/// `V2AbiNodePatchDesc::field_mask` 位：`row_span`。
pub const V2_ABI_PATCH_ROW_SPAN: u32 = 1 << 7;
/// `V2AbiNodePatchDesc::field_mask` 位：`external_node_id`。
pub const V2_ABI_PATCH_EXTERNAL_NODE_ID: u32 = 1 << 8;
/// `V2AbiNodePatchDesc::field_mask` 已知位掩码；其余位 → [`V2_ABI_ERR_INVALID_RECORD`]。
pub const V2_ABI_PATCH_KNOWN_MASK: u32 = V2_ABI_PATCH_PARENT_INDEX
    | V2_ABI_PATCH_STYLE_ID
    | V2_ABI_PATCH_FLAGS
    | V2_ABI_PATCH_TEXT_RUN_ID
    | V2_ABI_PATCH_INTRINSIC_W
    | V2_ABI_PATCH_INTRINSIC_H
    | V2_ABI_PATCH_COL_SPAN
    | V2_ABI_PATCH_ROW_SPAN
    | V2_ABI_PATCH_EXTERNAL_NODE_ID;

/// 行选择器 kind：按当前行号（[`V2RowSelector::Row`]）。
pub const V2_ABI_SELECTOR_ROW: u32 = 0;
/// 行选择器 kind：按外部节点 id（[`V2RowSelector::External`]）。
pub const V2_ABI_SELECTOR_EXTERNAL: u32 = 1;

// ---------------------------------------------------------------------------
// 文本编码 / 文本运行输入类型
// ---------------------------------------------------------------------------

/// 文本运行字节编码（§3.3.1 文本运行表 UTF-8/UTF-16 字节缓冲）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum V2AbiTextEncoding {
    /// 严格 UTF-8；非法字节序列 → [`V2AbiError::TextDecode`]（不替换）。
    Utf8 = 0,
    /// UTF-16 小端；孤立代理码元按规范替换为 U+FFFD，奇数字节长度报错。
    Utf16Le = 1,
    /// UTF-16 大端；语义同 [`Self::Utf16Le`]。
    Utf16Be = 2,
}

impl V2AbiTextEncoding {
    /// 从 ABI u32 编码标签还原；未知值返回 `None`。
    pub const fn from_u32(raw: u32) -> Option<Self> {
        match raw {
            0 => Some(Self::Utf8),
            1 => Some(Self::Utf16Le),
            2 => Some(Self::Utf16Be),
            _ => None,
        }
    }

    /// 编码标签数值。
    pub const fn as_u32(self) -> u32 {
        self as u32
    }
}

/// 文本解码失败原因（结构化，无字符串）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum V2AbiTextDecodeReason {
    /// UTF-8 非法字节序列；`valid_up_to` 为第一个非法字节偏移。
    InvalidUtf8 { valid_up_to: usize },
    /// UTF-16 字节缓冲区长度为奇数。
    OddUtf16ByteLength { len: usize },
}

impl fmt::Display for V2AbiTextDecodeReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            V2AbiTextDecodeReason::InvalidUtf8 { valid_up_to } => {
                write!(f, "invalid UTF-8 byte sequence at offset {valid_up_to}")
            }
            V2AbiTextDecodeReason::OddUtf16ByteLength { len } => {
                write!(f, "UTF-16 buffer length {len} is not a multiple of 2")
            }
        }
    }
}

/// 文本运行字体度量（与 [`V2TextInput`] 字段一一对应；显式提供时原样进入 driver）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2AbiTextMetrics {
    pub ascent: f32,
    pub descent: f32,
    /// `line-height: normal` 的自然行高，必须有限且 `> 0`。
    pub normal_line_height: f32,
    pub line_ascent: Option<f32>,
    pub line_box_height: Option<f32>,
    pub trim_width: Option<f32>,
    pub x_height: Option<f32>,
}

/// 单条文本运行输入的暂存载荷（UTF-8/UTF-16 字节缓冲 + 可选 oracle advance 覆盖 + 度量）。
///
/// - `advances`：仅测试 oracle 用（§3.3.1「生产禁填」）；`None` 时使用已注册 FontAsset 字链
///   逐字计量；两者都不可用 → 结构化 [`V2AbiError::TextAdvanceMissing`]（绝不 0.5em）。
/// - `metrics`：`None` 时由字链主 face 的 FAF1 metrics 按请求字号线性缩放派生。
/// - `font_asset_id` / `font_size_px`：`None` 时分别取 Header 的 `font_asset_id` /
///   `root_font_size`。
#[derive(Clone, Debug, PartialEq)]
pub struct V2AbiTextRunInput {
    pub encoding: V2AbiTextEncoding,
    pub bytes: Vec<u8>,
    pub font_asset_id: Option<u32>,
    pub font_size_px: Option<f32>,
    /// FontChain 测量时是否应用字偶距（kern）；默认 `true`。
    pub apply_kerning: bool,
    /// 显式逐字符 advance 覆盖（长度必须等于解码后 `char` 数，有限且 `>= 0`）。
    pub advances: Option<Vec<f32>>,
    /// 显式字体度量；`None` 由 FontAsset 主 face 派生。
    pub metrics: Option<V2AbiTextMetrics>,
}

impl V2AbiTextRunInput {
    /// 以严格 UTF-8 文本构造最小输入（无 advance / 无度量，需注册 FontAsset 或后续补齐）。
    pub fn utf8(text: &str) -> Self {
        Self {
            encoding: V2AbiTextEncoding::Utf8,
            bytes: text.as_bytes().to_vec(),
            font_asset_id: None,
            font_size_px: None,
            apply_kerning: true,
            advances: None,
            metrics: None,
        }
    }

    pub fn with_advances(mut self, advances: Vec<f32>) -> Self {
        self.advances = Some(advances);
        self
    }

    pub fn with_metrics(mut self, metrics: V2AbiTextMetrics) -> Self {
        self.metrics = Some(metrics);
        self
    }

    pub fn with_font_asset_id(mut self, font_asset_id: u32) -> Self {
        self.font_asset_id = Some(font_asset_id);
        self
    }

    pub fn with_font_size_px(mut self, font_size_px: f32) -> Self {
        self.font_size_px = Some(font_size_px);
        self
    }

    pub fn with_apply_kerning(mut self, apply_kerning: bool) -> Self {
        self.apply_kerning = apply_kerning;
        self
    }
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

/// ABI v2 桥接层错误。每个变体映射到稳定 u32 错误码（[`Self::code`]），`Display` +
/// `std::error::Error`；任何输入（含敌意输入）都返回 `Err`，绝不 panic。
#[derive(Clone, Debug, PartialEq)]
pub enum V2AbiError {
    InvalidAbiVersion { found: u32, expected: u32 },
    UnknownHeaderFlags { bits: u32 },
    HeaderFlagMode { flags: u32, required_bit: u32 },
    InvalidViewport { width: f32, height: f32 },
    InvalidRootFontSize { value: f32 },
    InvalidDpr { value: f32 },
    InvalidScroll { x: f32, y: f32 },
    HeaderCountMismatch { field: &'static str, header: u32, actual: usize },
    StyleRecordLength { style_id: u32, words: usize, required: usize },
    StyleTableLengthMismatch { style_count: usize, words: usize },
    Tree(V2TreeError),
    StyleDecode { style_id: u32, source: TypedStyleError },
    Session(V2SessionError),
    StyleDeleteUnsupported { style_id: u32 },
    TextDecode { run_id: u32, reason: V2AbiTextDecodeReason },
    InvalidTextEncoding { encoding: u32 },
    TextRunMissing { run_id: u32 },
    TextRunOutOfRange { run_id: u32, text_run_count: u32 },
    TextAdvanceMissing { row: u32, run_id: u32 },
    TextAdvanceCount { run_id: u32, text_chars: usize, advances: usize },
    TextInputInvalid { run_id: u32, field: &'static str, value: f32 },
    TextMetricsMissing { run_id: u32 },
    InvalidFontAssetId { font_asset_id: u32 },
    FontAssetMissing { font_asset_id: u32, run_id: u32 },
    FontAssetDecode { font_asset_id: u32, source: FontAssetError },
    FontAdvance { run_id: u32, source: FontAdvanceError },
    EmptyFontChain { font_asset_id: u32 },
    Driver(V2LayoutDriverError),
    RichOutput(crate::layout::rich_output::RichOutputError),
    NullPointer { what: &'static str, len: usize },
    MisalignedPointer { what: &'static str, address: usize, align: usize },
    CapacityExceeded { what: &'static str, requested: usize, limit: usize },
    /// M209: 零拷贝输入指针/跨度被 `audit-arena` Layout 槽窗口校验拒绝
    ///（越界、截断、跨槽或扩容重定位后的陈旧指针）。
    ArenaPointer { what: &'static str, error: audit_arena::ArenaError },
    InvalidHandle,
    SessionNotReady,
    OutputShapeMismatch { expected: usize, actual: usize },
    InvalidRecord { what: &'static str, value: u32 },
    PanicCaught,
    Pseudo(PseudoBoxError),
    FontRun { run_id: u32, source: FontRunBridgeError },
    Sticky(StickyError),
    /// M205 `abi-v2`: unknown bits in `air_layout_set_text_options`.
    #[cfg(feature = "abi-v2")]
    InvalidTextOptions { flags: u32 },
    /// M205 `abi-v2`: malformed FCH1 font chain container.
    #[cfg(feature = "abi-v2")]
    FontChainDecode { font_asset_id: u32, detail: &'static str },
    /// M242 `abi-v3`: handoff segment resolution/validation failure
    /// (`44 + SegmentError::code()`, `44..=54`).
    #[cfg(feature = "abi-v3")]
    Handoff(audit_arena::handoff::SegmentError),
    #[cfg(feature = "math-expr-v1")]
    InvalidMathExpressions { detail_code: u32 },
}

impl V2AbiError {
    /// 稳定 u32 错误码（[`V2_ABI_ERR_*`] 常量；成功为 [`V2_ABI_ERR_OK`]）。
    pub fn code(&self) -> u32 {
        match self {
            V2AbiError::InvalidAbiVersion { .. } => V2_ABI_ERR_INVALID_ABI_VERSION,
            V2AbiError::UnknownHeaderFlags { .. } => V2_ABI_ERR_UNKNOWN_HEADER_FLAGS,
            V2AbiError::HeaderFlagMode { .. } => V2_ABI_ERR_HEADER_FLAG_MODE,
            V2AbiError::InvalidViewport { .. } => V2_ABI_ERR_INVALID_VIEWPORT,
            V2AbiError::InvalidRootFontSize { .. } => V2_ABI_ERR_INVALID_ROOT_FONT_SIZE,
            V2AbiError::InvalidDpr { .. } => V2_ABI_ERR_INVALID_DPR,
            V2AbiError::InvalidScroll { .. } => V2_ABI_ERR_INVALID_SCROLL,
            V2AbiError::HeaderCountMismatch { .. } => V2_ABI_ERR_HEADER_COUNT_MISMATCH,
            V2AbiError::StyleRecordLength { .. } => V2_ABI_ERR_STYLE_RECORD_LENGTH,
            V2AbiError::StyleTableLengthMismatch { .. } => V2_ABI_ERR_STYLE_TABLE_LENGTH,
            V2AbiError::Tree(_) => V2_ABI_ERR_TREE,
            V2AbiError::StyleDecode { .. } => V2_ABI_ERR_STYLE_DECODE,
            V2AbiError::Session(_) => V2_ABI_ERR_SESSION,
            V2AbiError::StyleDeleteUnsupported { .. } => V2_ABI_ERR_STYLE_DELETE_UNSUPPORTED,
            V2AbiError::TextDecode { .. } => V2_ABI_ERR_TEXT_DECODE,
            V2AbiError::InvalidTextEncoding { .. } => V2_ABI_ERR_INVALID_TEXT_ENCODING,
            V2AbiError::TextRunMissing { .. } => V2_ABI_ERR_TEXT_RUN_MISSING,
            V2AbiError::TextRunOutOfRange { .. } => V2_ABI_ERR_TEXT_RUN_OUT_OF_RANGE,
            V2AbiError::TextAdvanceMissing { .. } => V2_ABI_ERR_TEXT_ADVANCE_MISSING,
            V2AbiError::TextAdvanceCount { .. } => V2_ABI_ERR_TEXT_ADVANCE_COUNT,
            V2AbiError::TextInputInvalid { .. } => V2_ABI_ERR_TEXT_INPUT_INVALID,
            V2AbiError::TextMetricsMissing { .. } => V2_ABI_ERR_TEXT_METRICS_MISSING,
            V2AbiError::InvalidFontAssetId { .. } => V2_ABI_ERR_INVALID_FONT_ASSET_ID,
            V2AbiError::FontAssetMissing { .. } => V2_ABI_ERR_FONT_ASSET_MISSING,
            V2AbiError::FontAssetDecode { .. } => V2_ABI_ERR_FONT_ASSET_DECODE,
            V2AbiError::FontAdvance { .. } => V2_ABI_ERR_FONT_ADVANCE,
            V2AbiError::EmptyFontChain { .. } => V2_ABI_ERR_EMPTY_FONT_CHAIN,
            V2AbiError::Driver(_) => V2_ABI_ERR_DRIVER,
            V2AbiError::RichOutput(_) => V2_ABI_ERR_RICH_OUTPUT,
            V2AbiError::NullPointer { .. } => V2_ABI_ERR_NULL_POINTER,
            V2AbiError::MisalignedPointer { .. } => V2_ABI_ERR_MISALIGNED_POINTER,
            V2AbiError::CapacityExceeded { .. } => V2_ABI_ERR_CAPACITY_EXCEEDED,
            V2AbiError::ArenaPointer { .. } => V2_ABI_ERR_ARENA_POINTER,
            V2AbiError::InvalidHandle => V2_ABI_ERR_INVALID_HANDLE,
            V2AbiError::SessionNotReady => V2_ABI_ERR_SESSION_NOT_READY,
            V2AbiError::OutputShapeMismatch { .. } => V2_ABI_ERR_OUTPUT_SHAPE,
            V2AbiError::InvalidRecord { .. } => V2_ABI_ERR_INVALID_RECORD,
            V2AbiError::PanicCaught => V2_ABI_ERR_PANIC,
            V2AbiError::Pseudo(_) => V2_ABI_ERR_PSEUDO,
            V2AbiError::FontRun { .. } => V2_ABI_ERR_FONT_RUN,
            V2AbiError::Sticky(_) => V2_ABI_ERR_STICKY,
            #[cfg(feature = "abi-v2")]
            V2AbiError::InvalidTextOptions { .. } => V2_ABI_ERR_INVALID_TEXT_OPTIONS,
            #[cfg(feature = "abi-v2")]
            V2AbiError::FontChainDecode { .. } => V2_ABI_ERR_FONT_CHAIN_DECODE,
            #[cfg(feature = "abi-v3")]
            V2AbiError::Handoff(error) => V2_ABI_ERR_HANDOFF_BASE + error.code(),
            #[cfg(feature = "math-expr-v1")]
            V2AbiError::InvalidMathExpressions { detail_code } => {
                V2_ABI_ERR_MATH_EXPR_BASE + detail_code
            }
        }
    }
}

impl fmt::Display for V2AbiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            V2AbiError::InvalidAbiVersion { found, expected } => {
                write!(f, "unsupported ABI v2 version {found}, expected {expected}")
            }
            V2AbiError::UnknownHeaderFlags { bits } => {
                write!(f, "header flags contain unknown bits {bits:#x}")
            }
            V2AbiError::HeaderFlagMode { flags, required_bit } => write!(
                f,
                "header flags {flags:#x} missing required bit {required_bit:#x}"
            ),
            V2AbiError::InvalidViewport { width, height } => write!(
                f,
                "invalid viewport {width}x{height} (must be finite, > 0 and <= max dimension)"
            ),
            V2AbiError::InvalidRootFontSize { value } => {
                write!(f, "root_font_size must be finite and > 0, got {value}")
            }
            V2AbiError::InvalidDpr { value } => {
                write!(f, "dpr must be finite and > 0, got {value}")
            }
            V2AbiError::InvalidScroll { x, y } => {
                write!(f, "scroll offsets ({x}, {y}) must be finite")
            }
            V2AbiError::HeaderCountMismatch { field, header, actual } => write!(
                f,
                "header {field} {header} does not match actual {actual}"
            ),
            V2AbiError::StyleRecordLength { style_id, words, required } => write!(
                f,
                "style {style_id} record has {words} words, expected fixed stride {required}"
            ),
            V2AbiError::StyleTableLengthMismatch { style_count, words } => write!(
                f,
                "flat style table has {words} words, expected {style_count} * {TYPED_STYLE_STRIDE_WORDS}"
            ),
            V2AbiError::Tree(error) => write!(f, "tree validation error: {error}"),
            V2AbiError::StyleDecode { style_id, source } => {
                write!(f, "style {style_id} decode failed: {source}")
            }
            V2AbiError::Session(error) => write!(f, "session error: {error}"),
            V2AbiError::StyleDeleteUnsupported { style_id } => write!(
                f,
                "style delete for style_id {style_id} is unsupported: V2SessionDelta only upserts/appends styles"
            ),
            V2AbiError::TextDecode { run_id, reason } => {
                write!(f, "text run {run_id} decode failed: {reason}")
            }
            V2AbiError::InvalidTextEncoding { encoding } => {
                write!(f, "unknown text encoding tag {encoding}")
            }
            V2AbiError::TextRunMissing { run_id } => {
                write!(f, "text run {run_id} is not staged")
            }
            V2AbiError::TextRunOutOfRange { run_id, text_run_count } => write!(
                f,
                "text run id {run_id} out of range for text_run_count {text_run_count}"
            ),
            V2AbiError::TextAdvanceMissing { row, run_id } => write!(
                f,
                "node row {row} (text run {run_id}) has HAS_TEXT but no advances: provide per-char advances or a registered FontAsset (0.5em fallback is forbidden)"
            ),
            V2AbiError::TextAdvanceCount { run_id, text_chars, advances } => write!(
                f,
                "text run {run_id} has {text_chars} chars but {advances} advances"
            ),
            V2AbiError::TextInputInvalid { run_id, field, value } => {
                write!(f, "text run {run_id} field `{field}` has invalid value {value}")
            }
            V2AbiError::TextMetricsMissing { run_id } => write!(
                f,
                "text run {run_id} has no metrics and no FontAsset to derive them from"
            ),
            V2AbiError::InvalidFontAssetId { font_asset_id } => {
                write!(f, "invalid font_asset_id {font_asset_id}")
            }
            V2AbiError::FontAssetMissing { font_asset_id, run_id } => write!(
                f,
                "font asset {font_asset_id} required by text run {run_id} is not registered"
            ),
            V2AbiError::FontAssetDecode { font_asset_id, source } => {
                write!(f, "font asset {font_asset_id} FAF1 decode failed: {source}")
            }
            V2AbiError::FontAdvance { run_id, source } => {
                write!(f, "text run {run_id} advance measurement failed: {source}")
            }
            V2AbiError::EmptyFontChain { font_asset_id } => {
                write!(f, "font asset {font_asset_id} chain must contain at least one face")
            }
            V2AbiError::Driver(error) => write!(f, "layout driver error: {error}"),
            V2AbiError::RichOutput(error) => write!(f, "rich output error: {error}"),
            V2AbiError::NullPointer { what, len } => {
                write!(f, "null pointer for `{what}` with non-zero length {len}")
            }
            V2AbiError::MisalignedPointer { what, address, align } => write!(
                f,
                "pointer {address:#x} for `{what}` is not aligned to {align} bytes"
            ),
            V2AbiError::CapacityExceeded { what, requested, limit } => write!(
                f,
                "`{what}` requested {requested} exceeds limit {limit}"
            ),
            V2AbiError::ArenaPointer { what, error } => write!(
                f,
                "pointer for `{what}` is outside the shared layout arena window: {error}"
            ),
            V2AbiError::InvalidHandle => write!(f, "null ABI v2 session handle"),
            V2AbiError::SessionNotReady => {
                write!(f, "session has no committed tree; call set_tree first")
            }
            V2AbiError::OutputShapeMismatch { expected, actual } => write!(
                f,
                "layout output shape mismatch: expected {expected}, got {actual}"
            ),
            V2AbiError::InvalidRecord { what, value } => {
                write!(f, "invalid ABI v2 record field `{what}` has value {value}")
            }
            V2AbiError::PanicCaught => write!(f, "internal panic caught at FFI boundary"),
            V2AbiError::Pseudo(error) => write!(f, "pseudo box synthesis error: {error}"),
            V2AbiError::FontRun { run_id, source } => {
                write!(f, "text run {run_id} font run bridge failed: {source}")
            }
            V2AbiError::Sticky(error) => write!(f, "sticky solver error: {error}"),
            #[cfg(feature = "abi-v2")]
            V2AbiError::InvalidTextOptions { flags } => write!(
                f,
                "text options flags {flags:#x} contain unknown bits (known mask {:#x})",
                V2_TEXT_OPT_KNOWN_MASK
            ),
            #[cfg(feature = "abi-v2")]
            V2AbiError::FontChainDecode {
                font_asset_id,
                detail,
            } => write!(
                f,
                "font asset {font_asset_id} FCH1 chain container decode failed: {detail}"
            ),
            #[cfg(feature = "abi-v3")]
            V2AbiError::Handoff(error) => {
                write!(f, "handoff segment error: {error}")
            }
            #[cfg(feature = "math-expr-v1")]
            V2AbiError::InvalidMathExpressions { detail_code } => {
                write!(f, "invalid MXM1 math-expression stream (detail {detail_code})")
            }
        }
    }
}

impl std::error::Error for V2AbiError {}

impl From<V2TreeError> for V2AbiError {
    fn from(error: V2TreeError) -> Self {
        V2AbiError::Tree(error)
    }
}

impl From<V2SessionError> for V2AbiError {
    fn from(error: V2SessionError) -> Self {
        match error {
            V2SessionError::StyleDecode { style_id, source } => {
                V2AbiError::StyleDecode { style_id, source }
            }
            V2SessionError::StyleTableLengthMismatch { style_count, words } => {
                V2AbiError::StyleTableLengthMismatch { style_count, words }
            }
            V2SessionError::Tree(tree) => V2AbiError::Tree(tree),
            V2SessionError::InvalidViewport { width, height } => {
                V2AbiError::InvalidViewport { width, height }
            }
            V2SessionError::InvalidScroll { x, y } => V2AbiError::InvalidScroll { x, y },
            other => V2AbiError::Session(other),
        }
    }
}

impl From<V2LayoutDriverError> for V2AbiError {
    fn from(error: V2LayoutDriverError) -> Self {
        V2AbiError::Driver(error)
    }
}

impl From<crate::layout::rich_output::RichOutputError> for V2AbiError {
    fn from(error: crate::layout::rich_output::RichOutputError) -> Self {
        V2AbiError::RichOutput(error)
    }
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

/// ABI v2 输入 Header（§3.3.1）。所有字段 little-endian / 4 字节对齐语义由宿主序列化，
/// 本结构是其在 Rust 侧的安全镜像：`#[repr(C)]` 锁定 12 word = 48 B 顺序布局
/// （word 0 `abi_version`、1 `flags`、2 `viewport_w`、3 `viewport_h`、4 `root_font_size`、
/// 5 `node_count`、6 `style_count`、7 `text_run_count`、8 `font_asset_id`、9 `scroll_x`、
/// 10 `scroll_y`、11 `dpr`），无隐式填充。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2AbiHeader {
    pub abi_version: u32,
    pub flags: u32,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub root_font_size: f32,
    pub node_count: u32,
    pub style_count: u32,
    pub text_run_count: u32,
    pub font_asset_id: u32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    pub dpr: f32,
}

const _: () = {
    assert!(std::mem::size_of::<V2AbiHeader>() == V2_ABI_INPUT_HEADER_BYTES);
    assert!(std::mem::align_of::<V2AbiHeader>() == 4);
    assert!(V2_ABI_INPUT_HEADER_BYTES == V2_ABI_INPUT_HEADER_WORDS * 4);
};

impl V2AbiHeader {
    /// 纯 Header 校验（不含与列/表长度的交叉校验）：
    /// `abi_version == 2`、`flags` 仅含已知位、viewport 有限 `> 0` 且不超上限、
    /// `root_font_size` 有限 `> 0`、`dpr` 有限 `> 0`、`scroll_x/y` 有限、计数不超容量上限。
    pub fn validate(&self) -> Result<(), V2AbiError> {
        if self.abi_version != V2_ABI_VERSION {
            return Err(V2AbiError::InvalidAbiVersion {
                found: self.abi_version,
                expected: V2_ABI_VERSION,
            });
        }
        let unknown = self.flags & !V2_ABI_HEADER_KNOWN_FLAGS;
        if unknown != 0 {
            return Err(V2AbiError::UnknownHeaderFlags { bits: unknown });
        }
        if !is_valid_viewport_dimension(self.viewport_w)
            || !is_valid_viewport_dimension(self.viewport_h)
        {
            return Err(V2AbiError::InvalidViewport {
                width: self.viewport_w,
                height: self.viewport_h,
            });
        }
        if !self.root_font_size.is_finite() || self.root_font_size <= 0.0 {
            return Err(V2AbiError::InvalidRootFontSize {
                value: self.root_font_size,
            });
        }
        if !self.dpr.is_finite() || self.dpr <= 0.0 {
            return Err(V2AbiError::InvalidDpr { value: self.dpr });
        }
        if !self.scroll_x.is_finite() || !self.scroll_y.is_finite() {
            return Err(V2AbiError::InvalidScroll {
                x: self.scroll_x,
                y: self.scroll_y,
            });
        }
        if self.node_count as usize > V2_ABI_MAX_NODES {
            return Err(V2AbiError::CapacityExceeded {
                what: "header.node_count",
                requested: self.node_count as usize,
                limit: V2_ABI_MAX_NODES,
            });
        }
        if self.style_count as usize > V2_ABI_MAX_STYLES {
            return Err(V2AbiError::CapacityExceeded {
                what: "header.style_count",
                requested: self.style_count as usize,
                limit: V2_ABI_MAX_STYLES,
            });
        }
        if self.text_run_count as usize > V2_ABI_MAX_TEXT_RUNS {
            return Err(V2AbiError::CapacityExceeded {
                what: "header.text_run_count",
                requested: self.text_run_count as usize,
                limit: V2_ABI_MAX_TEXT_RUNS,
            });
        }
        Ok(())
    }

    /// 全量提交校验：`validate()` + `flags` 必须置 [`V2_ABI_HEADER_FLAG_FULL`]。
    pub fn validate_full(&self) -> Result<(), V2AbiError> {
        self.validate()?;
        if self.flags & V2_ABI_HEADER_FLAG_FULL == 0 {
            return Err(V2AbiError::HeaderFlagMode {
                flags: self.flags,
                required_bit: V2_ABI_HEADER_FLAG_FULL,
            });
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Delta / report / availability types
// ---------------------------------------------------------------------------

/// ABI v2 增量输入（`apply_delta`）：节点补丁/插入/删除、style upsert、文本运行更新。
///
/// 节点/样式部分逐字段映射到精确的 [`V2SessionDelta`] API；文本运行更新与删除先在候选
/// 暂存表上解码校验，再与 `V2Session::apply_delta` 同事务提交（任一失败整笔回滚）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct V2AbiDelta {
    pub replace_tree: Option<V2OwnedTreeColumns>,
    pub node_patches: Vec<V2NodePatch>,
    pub append_rows: Vec<V2NewRow>,
    pub remove_rows: Vec<V2RowSelector>,
    /// style upsert/append：`(style_id, 128 word 记录)`（记录长度必须恰为 128）。
    pub style_upserts: Vec<(u32, Vec<u32>)>,
    /// 样式删除请求；`V2SessionDelta` 无删除操作，非空即返回
    /// [`V2AbiError::StyleDeleteUnsupported`]（原子失败）。
    pub style_deletes: Vec<u32>,
    /// 新文本运行表行数；`None` 沿用当前值。
    pub text_run_count: Option<u32>,
    /// 文本运行暂存 upsert：`(run_id, input)`。
    pub text_run_updates: Vec<(u32, V2AbiTextRunInput)>,
    /// 移除暂存文本运行 id。
    pub text_run_removals: Vec<u32>,
}

/// `set_tree` 成功报告。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2AbiSetTreeReport {
    pub session_generation: u64,
    pub node_count: usize,
    pub style_count: usize,
    pub text_run_count: u32,
}

/// `apply_delta` 成功报告。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2AbiDeltaReport {
    pub session_generation: u64,
    pub node_count: usize,
    pub style_count: usize,
    pub text_run_count: u32,
}

/// 缓存与增量物化累计统计（M39 Stage 1；纯 Rust 诊断面，wasm 34 导出契约不变）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct V2AbiCacheStats {
    /// 伪盒展开视图因基础会话/规格变化而重算展开的次数（key miss）。
    pub pseudo_view_rebuilds: u64,
    /// 伪盒展开视图在连续 relayout 间按 key 整体复用的次数（未重算展开）。
    pub pseudo_view_reuses: u64,
    /// 重算中仅替换展开列、复用已解码样式表的次数（持久视图原位更新）。
    pub pseudo_view_column_updates: u64,
    /// 重算中需要拷贝/解码样式表的次数（首次构建或样式表变化）。
    pub pseudo_view_style_syncs: u64,
    /// 文本行经 `materialize_text_run` 新物化的累计行数（测量备忘未命中）。
    pub text_rows_materialized: u64,
    /// 文本行从 gen-keyed 行缓存复用的累计行数（行 key 未变）。
    pub text_rows_reused: u64,
    /// 文本行经测量备忘命中、未调用 `materialize_text_run` 的累计行数。
    pub text_rows_memo_hits: u64,
    /// 文本行测量备忘未命中并新物化的累计行数。
    pub text_rows_memo_misses: u64,
    /// 整次 relayout 完整复用上次输出（key 命中：未调用 driver、未重算输出表）的次数。
    pub output_reuses: u64,
    /// 跳过 driver 布局求值并复用缓存 driver 输出行（纯输出侧变化，如 scroll）的次数。
    pub driver_output_reuses: u64,
    /// 历次 relayout 实际输出变化行（`changed_output_rows()`）累计数。
    pub output_rows_changed: u64,
}

/// 测量备忘（M69 Stage 3）当前用量与累计统计。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct V2AbiMeasureMemoStats {
    pub entries: u32,
    pub bytes: u32,
    pub max_entries: u32,
    pub max_bytes: u32,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub inserts: u64,
}

/// 内核能力位（M69 Stage 3；additive Rust API，wasm 导出面保持 34 个 `air_layout_*`）。
pub const V2_ABI_CAP_OUTPUT_REUSE: u32 = 1 << 0;
pub const V2_ABI_CAP_OUTPUT_CHANGED_ROWS: u32 = 1 << 1;
pub const V2_ABI_CAP_DRIVER_OUTPUT_REUSE: u32 = 1 << 2;
pub const V2_ABI_CAP_MEASURE_MEMO: u32 = 1 << 3;
pub const V2_ABI_CAP_MEMO_BUDGETS: u32 = 1 << 4;

/// 内核能力与当前预算快照（[`V2AbiSession::capabilities`]）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2AbiCapabilities {
    pub abi_version: u32,
    pub feature_bits: u32,
    pub output_stride_bytes: u32,
    pub line_stride_bytes: u32,
    pub measure_memo_max_entries: u32,
    pub measure_memo_max_bytes: u32,
}

/// 测量备忘默认预算：4096 条 / 2 MiB（可按会话收紧或放大）。
pub const V2_ABI_MEASURE_MEMO_DEFAULT_MAX_ENTRIES: usize = 4096;
pub const V2_ABI_MEASURE_MEMO_DEFAULT_MAX_BYTES: usize = 2 * 1024 * 1024;

/// `relayout` 成功报告（含 viewport/scroll/dpr 回显与 driver 统计）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2AbiRelayoutReport {
    pub session_generation: u64,
    /// 成功 relayout 的累计次数（本会话内单调递增）。
    pub output_generation: u64,
    pub node_count: u32,
    pub line_count: u32,
    /// 本次 plan 的 touched 行数（= `touched_rows().len()`）。
    pub touched_row_count: u32,
    /// 本次 `mark_relayout_complete` 推进 `row_output_gen` 的行数。
    pub bumped_row_count: u32,
    pub full: bool,
    pub stats: V2LayoutStats,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    pub dpr: f32,
    /// 本次 relayout 是否整体复用持久伪盒展开视图（无伪规格时为 false）。
    pub pseudo_view_reused: bool,
    /// 本次 relayout 新物化（经 `materialize_text_run`）的文本行数。
    pub text_rows_materialized: u32,
    /// 本次 relayout 从 gen-keyed 行缓存复用的文本行数。
    pub text_rows_reused: u32,
    /// 本次 relayout 测量备忘命中的文本行数（未调用 `materialize_text_run`）。
    pub text_rows_memo_hits: u32,
    /// 本次 relayout 测量备忘未命中的文本行数。
    pub text_rows_memo_misses: u32,
    /// 整次 relayout 是否完整复用上次输出（未调用 driver、未重算输出表）。
    pub output_reused: bool,
    /// 本次 relayout 是否跳过 driver 布局求值并复用缓存 driver 输出行。
    pub driver_output_reused: bool,
    /// 实际输出变化行数（`changed_output_rows().len()`；与布局脏行 `touched_rows` 独立）。
    pub output_changed_row_count: u32,
    /// 输出逐字节未变、可跳过的行数（输出总行数（含合成伪盒行）减 `output_changed_row_count`）。
    pub output_reused_row_count: u32,
}

/// 输出列可用性摘要（配合逐行 `Option` getter 使用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2AbiOutputAvailability {
    pub has_output: bool,
    pub rect_border_from_driver: bool,
    pub rect_content_from_driver: bool,
    pub baseline_y_from_driver: bool,
    pub lines_from_driver: bool,
    pub external_node_id_from_driver: bool,
    pub paint_order_key_computed: bool,
    pub margin_rect_available_rows: u32,
    pub margin_rect_unavailable_rows: u32,
    pub clip_rect_available_rows: u32,
    pub clip_rect_unavailable_rows: u32,
    pub transform_available_rows: u32,
    pub transform_unavailable_rows: u32,
    /// sticky 表是否仍 pending（Phase C 收尾后为 `false`；sticky 已接线）。
    pub sticky_table_pending: bool,
    /// `scroll_w/h` pending 标记（Phase C 收尾后为 `false`；已由输出组装按盒/溢出计算）。
    pub scroll_w_h_pending: bool,
    /// `scroll_w/h` 可解行数（有盒且 border 全为 px/未设置，padding box 可确定）。
    pub scroll_size_available_rows: u32,
    /// `scroll_w/h` 不可解行数（无盒或 border 含 %/em 等非确定性宽度）。
    pub scroll_size_unavailable_rows: u32,
    /// `clip_resolved` 是否仍 pending（Phase C 收尾后为 `false`；clip_resolve 已接线）。
    pub clip_resolved_pending: bool,
    /// 文本省略号标志 pending（Phase C 收尾后为 `false`；ellipsis 截断与标志已由内核输出）。
    pub ellipsis_flag_pending: bool,
}

/// 文本解码：UTF-8 严格；UTF-16 偶数长度，孤立代理码元替换为 U+FFFD（规范允许的替换）。
fn decode_text_bytes(
    run_id: u32,
    encoding: V2AbiTextEncoding,
    bytes: &[u8],
) -> Result<String, V2AbiError> {
    match encoding {
        V2AbiTextEncoding::Utf8 => match std::str::from_utf8(bytes) {
            Ok(text) => Ok(text.to_string()),
            Err(error) => Err(V2AbiError::TextDecode {
                run_id,
                reason: V2AbiTextDecodeReason::InvalidUtf8 {
                    valid_up_to: error.valid_up_to(),
                },
            }),
        },
        V2AbiTextEncoding::Utf16Le | V2AbiTextEncoding::Utf16Be => {
            if bytes.len() % 2 != 0 {
                return Err(V2AbiError::TextDecode {
                    run_id,
                    reason: V2AbiTextDecodeReason::OddUtf16ByteLength { len: bytes.len() },
                });
            }
            let little_endian = matches!(encoding, V2AbiTextEncoding::Utf16Le);
            let mut out = String::with_capacity(bytes.len() / 2);
            let mut pending_high: Option<u16> = None;
            for pair in bytes.chunks_exact(2) {
                let unit = if little_endian {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                };
                if let Some(high) = pending_high.take() {
                    if (0xDC00..=0xDFFF).contains(&unit) {
                        let high_bits = u32::from(high - 0xD800) << 10;
                        let low_bits = u32::from(unit - 0xDC00);
                        let code_point = 0x10000 + (high_bits | low_bits);
                        out.push(char::from_u32(code_point).unwrap_or('\u{FFFD}'));
                        continue;
                    }
                    out.push('\u{FFFD}');
                }
                if (0xD800..=0xDBFF).contains(&unit) {
                    pending_high = Some(unit);
                } else if (0xDC00..=0xDFFF).contains(&unit) {
                    out.push('\u{FFFD}');
                } else {
                    out.push(char::from_u32(u32::from(unit)).unwrap_or('\u{FFFD}'));
                }
            }
            if pending_high.is_some() {
                out.push('\u{FFFD}');
            }
            Ok(out)
        }
    }
}

fn validate_text_metrics(run_id: u32, metrics: &V2AbiTextMetrics) -> Result<(), V2AbiError> {
    fn check_non_negative(run_id: u32, field: &'static str, value: f32) -> Result<(), V2AbiError> {
        if !value.is_finite() || value < 0.0 {
            Err(V2AbiError::TextInputInvalid {
                run_id,
                field,
                value,
            })
        } else {
            Ok(())
        }
    }
    check_non_negative(run_id, "ascent", metrics.ascent)?;
    check_non_negative(run_id, "descent", metrics.descent)?;
    if !metrics.normal_line_height.is_finite() || metrics.normal_line_height <= 0.0 {
        return Err(V2AbiError::TextInputInvalid {
            run_id,
            field: "normal_line_height",
            value: metrics.normal_line_height,
        });
    }
    if let Some(value) = metrics.line_ascent {
        check_non_negative(run_id, "line_ascent", value)?;
    }
    if let Some(value) = metrics.line_box_height {
        check_non_negative(run_id, "line_box_height", value)?;
    }
    if let Some(value) = metrics.trim_width {
        check_non_negative(run_id, "trim_width", value)?;
    }
    if let Some(value) = metrics.x_height {
        check_non_negative(run_id, "x_height", value)?;
    }
    Ok(())
}

/// 已暂存文本运行（内部规范形式：解码后文本 + 校验过的显式输入）。
#[derive(Clone, Debug, PartialEq)]
struct StagedTextRun {
    text: String,
    advances: Option<Vec<f32>>,
    font_asset_id: Option<u32>,
    font_size_px: Option<f32>,
    apply_kerning: bool,
    metrics: Option<V2AbiTextMetrics>,
}

/// 借用版文本运行输入（M209 零拷贝路径）：字节与 advance 直接借用 arena 切片。
struct V2AbiTextRunInputRef<'a> {
    encoding: V2AbiTextEncoding,
    bytes: &'a [u8],
    font_asset_id: Option<u32>,
    font_size_px: Option<f32>,
    apply_kerning: bool,
    advances: Option<&'a [f32]>,
    metrics: Option<V2AbiTextMetrics>,
}

/// 暂存校验：解码字节 + 校验显式 advance/度量/字号/font_asset_id（不依赖会话状态）。
fn stage_text_input(run_id: u32, input: &V2AbiTextRunInput) -> Result<StagedTextRun, V2AbiError> {
    stage_text_input_parts(
        run_id,
        input.encoding,
        &input.bytes,
        input.advances.as_deref(),
        input.font_asset_id,
        input.font_size_px,
        input.apply_kerning,
        input.metrics,
    )
}

fn stage_text_input_ref(
    run_id: u32,
    input: &V2AbiTextRunInputRef<'_>,
) -> Result<StagedTextRun, V2AbiError> {
    stage_text_input_parts(
        run_id,
        input.encoding,
        input.bytes,
        input.advances,
        input.font_asset_id,
        input.font_size_px,
        input.apply_kerning,
        input.metrics,
    )
}

#[allow(clippy::too_many_arguments)]
fn stage_text_input_parts(
    run_id: u32,
    encoding: V2AbiTextEncoding,
    bytes: &[u8],
    advances: Option<&[f32]>,
    font_asset_id: Option<u32>,
    font_size_px: Option<f32>,
    apply_kerning: bool,
    metrics: Option<V2AbiTextMetrics>,
) -> Result<StagedTextRun, V2AbiError> {
    let text = decode_text_bytes(run_id, encoding, bytes)?;
    let char_count = text.chars().count();
    if let Some(advances) = advances {
        if advances.len() != char_count {
            return Err(V2AbiError::TextAdvanceCount {
                run_id,
                text_chars: char_count,
                advances: advances.len(),
            });
        }
        let mut sum = 0.0f32;
        for &advance in advances {
            if !advance.is_finite() || advance < 0.0 {
                return Err(V2AbiError::TextInputInvalid {
                    run_id,
                    field: "advances",
                    value: advance,
                });
            }
            sum += advance;
            if !sum.is_finite() {
                return Err(V2AbiError::TextInputInvalid {
                    run_id,
                    field: "advance_sum",
                    value: sum,
                });
            }
        }
    }
    if let Some(font_size_px) = font_size_px {
        if !font_size_px.is_finite() || font_size_px < 0.0 {
            return Err(V2AbiError::TextInputInvalid {
                run_id,
                field: "font_size_px",
                value: font_size_px,
            });
        }
    }
    if let Some(font_asset_id) = font_asset_id {
        if font_asset_id == V2_ABI_FONT_ASSET_NONE {
            return Err(V2AbiError::InvalidFontAssetId { font_asset_id });
        }
    }
    if let Some(metrics) = &metrics {
        validate_text_metrics(run_id, metrics)?;
    }
    Ok(StagedTextRun {
        text,
        advances: advances.map(|slice| slice.to_vec()),
        font_asset_id,
        font_size_px,
        apply_kerning,
        metrics,
    })
}

/// 节点 style `white-space` 枚举 code → `font_run_bridge::WhiteSpaceMode`。
/// code 6 (`break-spaces`) 保留空格/软折行，桥内没有独立模式，映射到保留空格的最接近
/// 模式 `PreWrap`（与 `pre-wrap` 同归一化；差异仅软折行策略属样式层）。
fn white_space_mode_from_code(code: u32) -> WhiteSpaceMode {
    match code {
        2 => WhiteSpaceMode::Nowrap,
        3 => WhiteSpaceMode::Pre,
        4 => WhiteSpaceMode::PreWrap,
        5 => WhiteSpaceMode::PreLine,
        6 => WhiteSpaceMode::PreWrap,
        _ => WhiteSpaceMode::Normal,
    }
}

/// 从 typed style word 派生文本运行的 `TextRunFontSpec`（字号、letter-spacing、
/// line-height、white-space；`apply_kerning` 取暂存描述符）。word-spacing 与
/// text-transform 在 typed StyleRecord v2 中无布局槽，保持默认 0 / None。
fn text_run_font_spec_for_row(
    staged: &StagedTextRun,
    font_size: f32,
    style_words: &[u32],
) -> TextRunFontSpec {
    let mut spec = TextRunFontSpec::new(font_size);
    spec.letter_spacing_px = f32::from_bits(style_words[TYPED_STYLE_WORD_LETTER_SPACING]);
    spec.white_space = white_space_mode_from_code(style_words[TYPED_STYLE_WORD_WHITE_SPACE]);
    spec.apply_kerning = staged.apply_kerning;
    spec.text_transform = TextTransformMode::None;
    spec.line_height_px = match style_words[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] {
        TYPED_STYLE_LINE_HEIGHT_KIND_PX => {
            Some(f32::from_bits(style_words[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE]))
        }
        TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS => {
            let factor = f32::from_bits(style_words[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE]);
            Some(factor * font_size)
        }
        _ => None,
    };
    spec
}

pub(crate) fn map_font_run_error(run_id: u32, error: FontRunBridgeError) -> V2AbiError {
    match error {
        FontRunBridgeError::MissingGlyph { code_point, .. } => V2AbiError::FontAdvance {
            run_id,
            source: FontAdvanceError::MissingGlyph { code_point },
        },
        FontRunBridgeError::EmptyFontChain => V2AbiError::EmptyFontChain { font_asset_id: 0 },
        other => V2AbiError::FontRun {
            run_id,
            source: other,
        },
    }
}

/// M205 `abi-v2` RUST_PIPELINE per-row parameters (constructed only when the
/// session text options bit0 is set; `None` keeps legacy materialization).
#[derive(Clone, Copy, Debug, PartialEq)]
struct TextPipelineConfig {
    word_spacing_px: f32,
    tabular_numeric: bool,
}

/// M205 `abi-v2`: apply the typed-style `text-transform` enum (word 107) to
/// the raw run text before white-space normalization. Mirrors the JS
/// `applyTextTransform` semantics: uppercase/lowercase via Unicode scalar
/// mapping; capitalize uppercases the first letter of each word while keeping
/// grapheme-extend scalars attached and treating non-letter/non-digit scalars
/// as word breaks.
#[cfg(feature = "abi-v2")]
fn apply_text_transform_code(raw: &str, mode_code: u32) -> String {
    match mode_code {
        1 => raw.chars().flat_map(|ch| ch.to_uppercase()).collect(),
        2 => raw.chars().flat_map(|ch| ch.to_lowercase()).collect(),
        3 => capitalize_text(raw),
        _ => raw.to_string(),
    }
}

#[cfg(feature = "abi-v2")]
fn capitalize_text(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    let boundaries = cluster_boundaries(&chars);
    let mut is_extend = vec![false; chars.len()];
    for pair in boundaries.windows(2) {
        for index in (pair[0] + 1)..pair[1] {
            is_extend[index] = true;
        }
    }
    let mut out = String::with_capacity(raw.len());
    let mut at_word_start = true;
    for (index, &ch) in chars.iter().enumerate() {
        if is_extend[index] {
            out.push(ch);
            continue;
        }
        let upper: String = ch.to_uppercase().collect();
        let lower: String = ch.to_lowercase().collect();
        let is_letter = upper != lower;
        let is_digit = ch.is_ascii_digit();
        if at_word_start && is_letter {
            out.push_str(&upper);
            at_word_start = false;
        } else {
            out.push(ch);
        }
        if !is_letter && !is_digit {
            at_word_start = true;
        }
    }
    out
}

/// M205 `abi-v2`: decode an FCH1 font chain container into chain entries
/// (face slot = index, face 0 primary). Atomic: all faces decode before the
/// caller inserts the chain. Container structural errors map to
/// [`V2_ABI_ERR_FONT_CHAIN_DECODE`]; face-count 0 maps to the existing
/// [`V2_ABI_ERR_EMPTY_FONT_CHAIN`] and each bad FAF1 face keeps the existing
/// [`V2_ABI_ERR_FONT_ASSET_DECODE`].
#[cfg(feature = "abi-v2")]
fn decode_fch1_faces(
    font_asset_id: u32,
    bytes: &[u8],
) -> Result<Vec<FontChainEntry>, V2AbiError> {
    let fail = |detail: &'static str| V2AbiError::FontChainDecode {
        font_asset_id,
        detail,
    };
    if bytes.len() < 12 {
        return Err(fail("header_too_short"));
    }
    if bytes[..4] != V2_ABI_FCH1_MAGIC {
        return Err(fail("bad_magic"));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != V2_ABI_FCH1_VERSION {
        return Err(fail("unsupported_version"));
    }
    let face_count = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    if face_count == 0 {
        return Err(V2AbiError::EmptyFontChain { font_asset_id });
    }
    if face_count > V2_ABI_FCH1_MAX_FACES {
        return Err(V2AbiError::CapacityExceeded {
            what: "font_chain.faces",
            requested: face_count,
            limit: V2_ABI_FCH1_MAX_FACES,
        });
    }
    let table_bytes = face_count
        .checked_mul(8)
        .and_then(|value| value.checked_add(12))
        .ok_or_else(|| fail("table_overflow"))?;
    if bytes.len() < table_bytes {
        return Err(fail("table_truncated"));
    }
    let mut ranges: Vec<(usize, usize)> = Vec::with_capacity(face_count);
    for index in 0..face_count {
        let base = 12 + index * 8;
        let offset = u32::from_le_bytes([
            bytes[base],
            bytes[base + 1],
            bytes[base + 2],
            bytes[base + 3],
        ]) as usize;
        let length = u32::from_le_bytes([
            bytes[base + 4],
            bytes[base + 5],
            bytes[base + 6],
            bytes[base + 7],
        ]) as usize;
        if offset % 4 != 0 {
            return Err(fail("face_offset_unaligned"));
        }
        if length == 0 {
            return Err(fail("face_empty"));
        }
        if offset < table_bytes {
            return Err(fail("face_overlaps_header"));
        }
        let end = offset.checked_add(length).ok_or_else(|| fail("face_out_of_bounds"))?;
        if end > bytes.len() {
            return Err(fail("face_out_of_bounds"));
        }
        ranges.push((offset, end));
    }
    let mut sorted = ranges.clone();
    sorted.sort_unstable();
    for pair in sorted.windows(2) {
        if pair[1].0 < pair[0].1 {
            return Err(fail("face_overlap"));
        }
    }
    let mut entries = Vec::with_capacity(face_count);
    for (offset, end) in ranges {
        let asset = decode_font_asset(&bytes[offset..end]).map_err(|source| {
            V2AbiError::FontAssetDecode {
                font_asset_id,
                source,
            }
        })?;
        entries.push(FontChainEntry::new(asset, font_asset_id));
    }
    Ok(entries)
}

/// M205 `abi-v2` materialized per-row text data used by the glyph emitter.
#[cfg(feature = "abi-v2")]
struct RowGlyphInfo {
    chars: Vec<char>,
    advances: Vec<f32>,
    byte_offsets: Vec<u32>,
    boundaries: Vec<usize>,
    tail: Vec<bool>,
    asset_id: u32,
    font_size: f32,
    tabular: bool,
}

/// M205 `abi-v2`: build one `LayoutGlyphRow` for the scalar cluster `[cs, ce)`
/// (or the virtual ellipsis slot when `ellipsis_slot` is set).
#[cfg(feature = "abi-v2")]
#[allow(clippy::too_many_arguments)]
fn glyph_row_for_cluster(
    session: &V2AbiSession,
    info: &RowGlyphInfo,
    line: &RichLineRow,
    cs: usize,
    ce: usize,
    pen: f32,
    cluster_index: u32,
    ellipsis_slot: bool,
    ellipsis_advance: f32,
    justify_extra: f32,
) -> LayoutGlyphRow {
    let (code_point, advance, mut flags, byte_start, byte_end) = if ellipsis_slot {
        let advance = if ellipsis_advance.is_finite() && ellipsis_advance >= 0.0 {
            ellipsis_advance
        } else {
            0.0
        };
        let byte = info.byte_offsets.get(cs).copied().unwrap_or(0);
        (0x2026u32, advance, V2_ABI_GLYPH_FLAG_ELLIPSIS, byte, byte)
    } else {
        let code_point = info.chars.get(cs).copied().unwrap_or('\u{FFFD}') as u32;
        let mut advance = 0.0f32;
        if ce <= info.advances.len() {
            for &value in &info.advances[cs..ce] {
                advance += value;
            }
        }
        if !advance.is_finite() {
            advance = 0.0;
        }
        let mut flags = 0u32;
        if ce == cs + 1 && is_zero_width_format_glyph(code_point) && advance == 0.0 {
            flags |= V2_ABI_GLYPH_FLAG_HIDDEN;
        }
        if info.tabular && (0x30..=0x39).contains(&code_point) {
            flags |= V2_ABI_GLYPH_FLAG_TABULAR;
        }
        if code_point == 0x20 {
            flags |= V2_ABI_GLYPH_FLAG_JUSTIFY_SPACE;
        }
        if info
            .tail
            .get(cs..ce)
            .is_some_and(|slice| slice.iter().any(|&tail| tail))
        {
            flags |= V2_ABI_GLYPH_FLAG_SPACING_TAIL;
        }
        let byte_start = info.byte_offsets.get(cs).copied().unwrap_or(0);
        let byte_end = info.byte_offsets.get(ce).copied().unwrap_or(byte_start);
        (code_point, advance, flags, byte_start, byte_end)
    };
    let mut face_slot = 0u32;
    if info.asset_id != V2_ABI_FONT_ASSET_NONE {
        if let Some(chain) = session.font_assets.get(&info.asset_id) {
            if let Ok(face) = chain.resolve_face_index(code_point, info.font_size) {
                face_slot = usize_to_u32_saturating(face);
                if face > 0 {
                    flags |= V2_ABI_GLYPH_FLAG_FALLBACK_FACE;
                }
            }
        }
    }
    LayoutGlyphRow {
        node_row: line.node_row,
        line_index: line.line_index,
        char_start: usize_to_u32_saturating(cs),
        char_end: usize_to_u32_saturating(ce),
        text_byte_start: byte_start,
        text_byte_end: byte_end,
        x: finite_bounded(pen, 0.0),
        baseline_y: finite_bounded(line.baseline_y, 0.0),
        advance,
        font_asset_id: info.asset_id,
        face_slot,
        code_point,
        flags,
        cluster_index,
        reserved0: if justify_extra.is_finite() && justify_extra > 0.0 {
            justify_extra.to_bits()
        } else {
            0
        },
        reserved1: 0,
    }
}

/// 将暂存文本运行解析为 driver 的 [`V2TextInput`]（缺失 advance/度量一律结构化失败）。
///
/// FontAsset 字链路径经 `layout::font_run_bridge::build_text_input`（真实字体度量 +
/// 同面 kern + 空白归一化 + letter-spacing + line-height 行盒），并由节点 typed style
/// 提供 `font-size` / `line-height` / `white-space` / `letter-spacing`；显式 advance/度量
/// 覆盖仍优先于桥结果，不调用 0.5em 猜宽。
fn resolve_run_font_size(
    staged: &StagedTextRun,
    header: &V2AbiHeader,
    style_words: &[u32],
) -> f32 {
    match staged.font_size_px {
        Some(value) => value,
        None => {
            if style_words[TYPED_STYLE_WORD_FONT_SIZE_KIND] == 1 {
                let value = f32::from_bits(style_words[TYPED_STYLE_WORD_FONT_SIZE_VALUE]);
                if value.is_finite() && value >= 0.0 {
                    value
                } else {
                    header.root_font_size
                }
            } else {
                header.root_font_size
            }
        }
    }
}

fn materialize_text_run(
    row: u32,
    run_id: u32,
    staged: &StagedTextRun,
    header: &V2AbiHeader,
    font_assets: &BTreeMap<u32, FontChain>,
    style_words: &[u32],
    pipeline: Option<&TextPipelineConfig>,
) -> Result<V2TextInput, V2AbiError> {
    let asset_id = staged.font_asset_id.unwrap_or(header.font_asset_id);
    let font_size = resolve_run_font_size(staged, header, style_words);
    if !font_size.is_finite() || font_size < 0.0 {
        return Err(V2AbiError::TextInputInvalid {
            run_id,
            field: "font_size_px",
            value: font_size,
        });
    }
    let needs_chain = staged.advances.is_none() || staged.metrics.is_none();
    let chain: Option<&FontChain> = if needs_chain {
        if asset_id == V2_ABI_FONT_ASSET_NONE {
            None
        } else {
            match font_assets.get(&asset_id) {
                Some(chain) if !chain.is_empty() => Some(chain),
                _ => {
                    return Err(V2AbiError::FontAssetMissing {
                        font_asset_id: asset_id,
                        run_id,
                    });
                }
            }
        }
    } else {
        None
    };

    let apply_explicit_metrics = |input: &mut V2TextInput, metrics: &V2AbiTextMetrics| -> Result<(), V2AbiError> {
        validate_text_metrics(run_id, metrics)?;
        input.ascent = metrics.ascent;
        input.descent = metrics.descent;
        input.normal_line_height = metrics.normal_line_height;
        input.line_ascent = metrics.line_ascent;
        input.line_box_height = metrics.line_box_height;
        input.trim_width = metrics.trim_width;
        input.x_height = metrics.x_height;
        Ok(())
    };

    // 0) M205 RUST_PIPELINE: kernel applies text-transform/white-space/letter+
    //    word spacing/font-variant-numeric from the typed style + side tables
    //    over the raw text using the registered FontChain (explicit advances
    //    are ignored in this mode; explicit metrics still override).
    #[cfg(feature = "abi-v2")]
    if let Some(pipeline) = pipeline {
        let chain = if asset_id == V2_ABI_FONT_ASSET_NONE {
            None
        } else {
            font_assets.get(&asset_id).filter(|chain| !chain.is_empty())
        };
        let chain = match chain {
            Some(chain) => chain,
            None => {
                return Err(V2AbiError::FontAssetMissing {
                    font_asset_id: asset_id,
                    run_id,
                })
            }
        };
        let transform_code = style_words[TYPED_STYLE_WORD_TEXT_TRANSFORM];
        let visual_text = apply_text_transform_code(&staged.text, transform_code);
        let mut spec = text_run_font_spec_for_row(staged, font_size, style_words);
        spec.word_spacing_px = pipeline.word_spacing_px;
        spec.cluster_letter_spacing = true;
        spec.tabular_numeric = pipeline.tabular_numeric;
        let mut input = build_font_run_text_input(chain, &visual_text, &spec)
            .map_err(|source| map_font_run_error(run_id, source))?;
        if let Some(metrics) = &staged.metrics {
            apply_explicit_metrics(&mut input, metrics)?;
        }
        return Ok(input);
    }
    #[cfg(not(feature = "abi-v2"))]
    let _ = pipeline;

    // 1) FontAsset 计算 advance（无显式 advance 列）：走 font_run_bridge 全路径。
    if staged.advances.is_none() {
        let chain = match chain {
            Some(chain) => chain,
            None => return Err(V2AbiError::TextAdvanceMissing { row, run_id }),
        };
        let spec = text_run_font_spec_for_row(staged, font_size, style_words);
        let mut input = build_font_run_text_input(chain, &staged.text, &spec)
            .map_err(|source| map_font_run_error(run_id, source))?;
        if let Some(metrics) = &staged.metrics {
            apply_explicit_metrics(&mut input, metrics)?;
        }
        return Ok(input);
    }

    let explicit_advances = staged.advances.as_ref().expect("checked above");
    let char_count = staged.text.chars().count();
    if explicit_advances.len() != char_count {
        return Err(V2AbiError::TextAdvanceCount {
            run_id,
            text_chars: char_count,
            advances: explicit_advances.len(),
        });
    }

    // 2) 显式 advance + FontAsset 度量（显式度量缺省时）：桥只用于度量（空文本，无字形/kern 依赖），
    //    保留调用方文本与逐字 advance（含 apply_kerning 语义）。
    if staged.metrics.is_none() {
        let chain = match chain {
            Some(chain) => chain,
            None => return Err(V2AbiError::TextMetricsMissing { run_id }),
        };
        let spec = text_run_font_spec_for_row(staged, font_size, style_words);
        let metrics_input = build_font_run_text_input(chain, "", &spec)
            .map_err(|source| map_font_run_error(run_id, source))?;
        validate_text_metrics(
            run_id,
            &V2AbiTextMetrics {
                ascent: metrics_input.ascent,
                descent: metrics_input.descent,
                normal_line_height: metrics_input.normal_line_height,
                line_ascent: metrics_input.line_ascent,
                line_box_height: metrics_input.line_box_height,
                trim_width: metrics_input.trim_width,
                x_height: metrics_input.x_height,
            },
        )?;
        return Ok(V2TextInput {
            text: staged.text.clone(),
            advances: explicit_advances.clone(),
            ascent: metrics_input.ascent,
            descent: metrics_input.descent,
            normal_line_height: metrics_input.normal_line_height,
            line_ascent: metrics_input.line_ascent,
            line_box_height: metrics_input.line_box_height,
            trim_width: metrics_input.trim_width,
            x_height: metrics_input.x_height,
            soft_hyphen_advance: soft_hyphen_advance_for_chain(chain, font_size),
        });
    }

    // 3) 显式 advance + 显式度量：直通（原语义，不依赖 FontAsset）。
    let metrics = *staged.metrics.as_ref().expect("checked above");
    validate_text_metrics(run_id, &metrics)?;
    Ok(V2TextInput {
        text: staged.text.clone(),
        advances: explicit_advances.clone(),
        ascent: metrics.ascent,
        descent: metrics.descent,
        normal_line_height: metrics.normal_line_height,
        line_ascent: metrics.line_ascent,
        line_box_height: metrics.line_box_height,
        trim_width: metrics.trim_width,
        x_height: metrics.x_height,
        soft_hyphen_advance: None,
    })
}

/// M271: provider-measured U+002D hyphen advance used by the soft-hyphen U+00AD
/// line-end replacement (FontChain authority, never a guessed em fraction).
/// `None` = the chain has no U+002D glyph → fail-safe: U+00AD stays hidden.
fn soft_hyphen_advance_for_chain(chain: &FontChain, font_size: f32) -> Option<f32> {
    if !font_size.is_finite() || font_size < 0.0 {
        return None;
    }
    chain
        .resolve_advance(0x002d, font_size)
        .ok()
        .map(|resolved| resolved.advance_px)
        .filter(|advance| advance.is_finite() && *advance >= 0.0)
}

/// Ellipsis glyph (`…`, U+2026) advance for a staged run: only when the run has a
/// registered FontAsset chain (never a guessed em fraction). The explicit-advance
/// oracle path gets its ellipsis advance from the side-table hint instead.
fn ellipsis_advance_for_run(
    staged: &StagedTextRun,
    header: &V2AbiHeader,
    font_assets: &BTreeMap<u32, FontChain>,
    style_words: &[u32],
) -> Option<f32> {
    let asset_id = staged.font_asset_id.unwrap_or(header.font_asset_id);
    if asset_id == V2_ABI_FONT_ASSET_NONE {
        return None;
    }
    let font_size = match staged.font_size_px {
        Some(value) => value,
        None => {
            if style_words[TYPED_STYLE_WORD_FONT_SIZE_KIND] == 1 {
                let value = f32::from_bits(style_words[TYPED_STYLE_WORD_FONT_SIZE_VALUE]);
                if value.is_finite() && value >= 0.0 {
                    value
                } else {
                    header.root_font_size
                }
            } else {
                header.root_font_size
            }
        }
    };
    if !font_size.is_finite() || font_size < 0.0 {
        return None;
    }
    let chain = font_assets.get(&asset_id)?;
    if chain.is_empty() {
        return None;
    }
    chain
        .resolve_advance(0x2026, font_size)
        .ok()
        .map(|resolved| resolved.advance_px)
}

// ---------------------------------------------------------------------------
// 确定性输出列辅助（style word / 有限值净化）
// ---------------------------------------------------------------------------

const IDENTITY_TRANSFORM: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const COORD_LIMIT: f32 = 1.0e30;

fn finite_bounded(value: f32, fallback: f32) -> f32 {
    if value.is_finite() {
        value.clamp(-COORD_LIMIT, COORD_LIMIT)
    } else {
        fallback
    }
}

fn sanitize_rect(rect: [f32; 4]) -> [f32; 4] {
    [
        finite_bounded(rect[0], 0.0),
        finite_bounded(rect[1], 0.0),
        finite_bounded(rect[2], 0.0).max(0.0),
        finite_bounded(rect[3], 0.0).max(0.0),
    ]
}

fn finite_non_negative(value: f32) -> f32 {
    if value.is_finite() && value >= 0.0 {
        value.clamp(0.0, COORD_LIMIT)
    } else {
        0.0
    }
}

fn usize_to_u32_saturating(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn enum_code_of(table: &[&str], keyword: &str) -> Option<u32> {
    table
        .iter()
        .position(|item| *item == keyword)
        .map(|index| index as u32)
}

/// 四边 margin/border 长度槽：unit 0（未设置）→ `Some(0.0)`，unit 1（px）→ 数值，
/// 其余（auto/%/em/rem/vw/vh）→ `None`（不可确定性解析）。
fn definite_px(words: &[u32], unit_word: usize, value_word: usize) -> Option<f32> {
    match words[unit_word] {
        0 => Some(0.0),
        TYPED_STYLE_UNIT_PX => {
            let value = f32::from_bits(words[value_word]);
            if value.is_finite() {
                Some(value)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// 节点是否 `position: fixed`：节点 flags 覆盖优先（`FIXED > ABSOLUTE > STICKY`），
/// 无覆盖时读 typed style position word（"fixed" 枚举 code）。
fn node_is_fixed(node_flags: u32, words: &[u32]) -> bool {
    if node_flags & V2NodeFlags::FIXED != 0 {
        return true;
    }
    if node_flags & (V2NodeFlags::ABSOLUTE | V2NodeFlags::STICKY) != 0 {
        return false;
    }
    match enum_code_of(&TYPED_STYLE_POSITION_KEYWORDS, "fixed") {
        Some(code) => words[TYPED_STYLE_WORD_POSITION] == code,
        None => false,
    }
}

/// 节点是否 `position: sticky`：节点 flags 覆盖优先（`FIXED > ABSOLUTE > STICKY`），
/// 无覆盖时读 typed style position word（"sticky" 枚举 code）。
fn node_is_sticky(node_flags: u32, words: &[u32]) -> bool {
    if node_flags & V2NodeFlags::FIXED != 0 || node_flags & V2NodeFlags::ABSOLUTE != 0 {
        return false;
    }
    if node_flags & V2NodeFlags::STICKY != 0 {
        return true;
    }
    match enum_code_of(&TYPED_STYLE_POSITION_KEYWORDS, "sticky") {
        Some(code) => words[TYPED_STYLE_WORD_POSITION] == code,
        None => false,
    }
}

/// sticky inset 槽：仅显式 px 值进入求解，未设置（unit 0）/ auto / 百分比等一律视为
/// CSS `auto`（`None`），与 `positioning::StickyInsets` 契约一致。
fn sticky_inset_px(words: &[u32], unit_word: usize, value_word: usize) -> Option<f32> {
    if words[unit_word] != TYPED_STYLE_UNIT_PX {
        return None;
    }
    let value = f32::from_bits(words[value_word]);
    value.is_finite().then_some(value)
}

fn z_index_from_words(words: &[u32]) -> i32 {
    if words[TYPED_STYLE_WORD_Z_INDEX_KIND] == TYPED_STYLE_Z_INDEX_KIND_INTEGER {
        words[TYPED_STYLE_WORD_Z_INDEX_VALUE] as i32
    } else {
        0
    }
}

/// 上一次成功 relayout 的行盒基线：跨 `apply_delta` 保留，用于下一次 relayout 计算
/// `line_gen`（每行行盒切片逐字段变化才 +1）。`set_tree` 整树替换时清空。
struct LineBaseline {
    ranges: Vec<(u32, u32)>,
    lines: Vec<RichLineRow>,
    gens: Vec<u64>,
    /// 上一次成功输出的完整 `RichOutputRow`（含 sticky 位移后的最终行；跨 `apply_delta`
    /// 保留，用于判定实际输出变化行与 `output_row_gen`）。
    rows: Vec<RichOutputRow>,
    /// 上一次成功输出的逐行输出代次（实际输出变化行 +1，首次输出为 1）。
    output_gens: Vec<u64>,
    /// 上一次成功输出的 sticky 紧凑表（用于判定 sticky 行元数据字节是否变化）。
    sticky_rows: Vec<StickyOutputRow>,
    /// 上一次成功输出的逐行伪盒元数据（`air_layout_pseudo_ptr` 表源）。
    pseudo_rows: Vec<PseudoRowMeta>,
    /// 上一次成功输出的 clip 记录词表与逐行区间（`clip_ranges[row] = (start, len)`）。
    clip_words: Vec<u32>,
    clip_ranges: Vec<(u32, u32)>,
}

/// 单次 relayout 组装好的输出状态（全部成功后才整体提交到 [`V2AbiSession`]）。
struct BuiltOutputTables {
    tables: RichOutputTables,
    margin_rows: Vec<Option<[f32; 4]>>,
    clip_rows: Vec<Option<[f32; 4]>>,
    transform_rows: Vec<Option<[f32; 6]>>,
    scroll_rows: Vec<Option<[f32; 2]>>,
    line_ranges: Vec<(u32, u32)>,
    line_gen: Vec<u64>,
    output_row_gen: Vec<u64>,
    changed_output_rows: Vec<u32>,
    pseudo_rows: Vec<PseudoRowMeta>,
    sticky_words: Vec<u32>,
    pseudo_words: Vec<u32>,
    clip_words: Vec<u32>,
    clip_ranges: Vec<(u32, u32)>,
    clip_entry_count: usize,
    /// M423 `sticky-v1`: retained sticky solver inputs in preorder order (empty
    /// when the output has no sticky nodes).
    #[cfg(feature = "sticky-v1")]
    sticky_v1_inputs: Vec<StickyTreeInput>,
    /// M423 `sticky-v1`: preorder index -> output row mapping.
    #[cfg(feature = "sticky-v1")]
    sticky_v1_preorder_rows: Vec<u32>,
    /// M423 `sticky-v1`: output row count (one displacement row per output row).
    #[cfg(feature = "sticky-v1")]
    sticky_v1_output_rows: usize,
    #[cfg(feature = "abi-v2")]
    glyph_rows: Vec<LayoutGlyphRow>,
    #[cfg(feature = "abi-v2")]
    text_out: Vec<u8>,
}

/// 整次 relayout 输出复用的完整输入 key（命中即可跳过 driver 与输出组装，输出逐字节不变）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct OutputReuseKey {
    session_generation: u64,
    pseudo_active: bool,
    pseudo_specs_epoch: u64,
    side_tables_gen: u64,
    #[cfg(feature = "hooks-v1")]
    layout_extras_gen: u64,
    #[cfg(feature = "math-expr-v1")]
    math_expr_gen: u64,
    clip_shapes_epoch: u64,
    font_asset_gen: u64,
    text_cache_revision: u64,
    viewport_bits: (u32, u32),
    scroll_bits: (u32, u32),
    dpr_bits: u32,
    root_font_size_bits: u32,
    font_asset_id: u32,
}

/// 跳过 `V2LayoutDriver::run`、复用缓存 driver 输出行的输入 key（布局依赖：view key、
/// 会话代次、伪视图 epoch、侧表/字体代次、文本缓存修订；不含 scroll/dpr/clip shapes）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DriverReuseKey {
    session_generation: u64,
    pseudo_active: bool,
    pseudo_specs_epoch: u64,
    viewport_bits: (u32, u32),
    side_tables_gen: u64,
    #[cfg(feature = "hooks-v1")]
    layout_extras_gen: u64,
    #[cfg(feature = "math-expr-v1")]
    math_expr_gen: u64,
    font_asset_gen: u64,
    text_cache_revision: u64,
    root_font_size_bits: u32,
    font_asset_id: u32,
}

/// 上次成功 relayout 的 driver 输出（全量盒行 + 行盒行），供纯输出侧变化
/// （如仅 scroll 改变）复用而跳过布局引擎重排。
struct CachedDriverOutput {
    key: DriverReuseKey,
    boxes: Vec<V2DriverBoxRow>,
    lines: Vec<V2DriverLineRow>,
}

fn layout_session_ref<'a>(
    pseudo_view: &'a Option<PseudoViewState>,
    session: &'a V2Session,
) -> &'a V2Session {
    match pseudo_view {
        Some(state) => &state.view.session,
        None => session,
    }
}

fn pseudo_row_slices(pseudo_view: &Option<PseudoViewState>) -> (&[PseudoRowMeta], &[u32]) {
    match pseudo_view {
        Some(state) => (&state.view.pseudo_meta, &state.view.output_external),
        None => (&[], &[]),
    }
}

/// 每输出行的伪盒元数据（`air_layout_pseudo_ptr` 表的 Rust 源）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PseudoRowMeta {
    node_row: u32,
    origin_row: u32,
    pseudo_kind: u32,
}

/// 伪盒展开后的一次布局视图：持久 `V2Session` 承载展开行，原会话仍为输入真源。
struct ExpandedPseudoView {
    session: V2Session,
    pseudo_meta: Vec<PseudoRowMeta>,
    output_external: Vec<u32>,
    expanded_to_base_row: Vec<Option<u32>>,
    base_to_expanded_row: Vec<u32>,
}

/// `V2AbiSession` 内持有的持久伪盒展开视图缓存。
///
/// `base_session_generation` + `pseudo_specs_epoch` 为复用 key：连续 relayout 只要基础
/// 会话未提交新版本且伪规格未变，直接复用 `view`（不重建临时 `V2Session`、不重算展开）。
/// 基础会话变化时按 `base_style_gens` 决定是否复用 `view.session` 的已解码样式表
/// （仅替换展开列），样式表变化时才重新拷贝/解码样式并 `set_full_tree`。
struct PseudoViewState {
    base_session_generation: u64,
    pseudo_specs_epoch: u64,
    base_style_count: usize,
    base_style_gens: Vec<u64>,
    view: ExpandedPseudoView,
}

/// 一次伪盒展开视图 miss 的更新方式（用于累计统计）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PseudoViewOutcome {
    /// key 命中：整体复用缓存视图，未重算展开。
    Reused,
    /// 重算展开后展开列与缓存会话一致，未触碰缓存会话（仅 `text_run_count`/列无变化）。
    ExpansionOnly,
    /// 原位替换展开列并保留已解码样式表（`replace_columns_keep_styles`）。
    UpdatedColumns,
    /// 重新拷贝/解码样式表并 `set_full_tree`（首次构建或样式表变化）。
    SyncedStyles,
}

/// 伪盒展开的纯列结果（尚未绑定 [`V2Session`]）。
struct PseudoExpansionRows {
    columns: V2OwnedTreeColumns,
    pseudo_meta: Vec<PseudoRowMeta>,
    output_external: Vec<u32>,
    expanded_to_base_row: Vec<Option<u32>>,
    base_to_expanded_row: Vec<u32>,
}

/// 用 `pseudo_box::synthesize_pseudo_rows` 把原始节点列展开为前序行（真实行 + 合成伪行）。
///
/// 伪行 `external_node_id` 在展开会话内分配唯一合成值（满足 `v2_tree` 唯一性校验），
/// 输出层再映射回 `NONE_EXTERNAL_NODE_ID`；`original_row_to_expanded` 供宿主状态/脏行
/// 映射（保留原始行序）。
fn expand_pseudo_rows(
    base: &V2Session,
    specs: &[OriginPseudoSpecs],
) -> Result<PseudoExpansionRows, V2AbiError> {
    let columns = base.columns();
    let n = columns.parent_index.len();
    let style_count = base.style_count();
    let mut input_rows = Vec::with_capacity(n);
    for row in 0..n {
        input_rows.push(PseudoInputRow {
            parent_index: columns.parent_index[row],
            style_id: columns.style_id[row],
            flags: columns.flags[row],
            text_run_id: columns.text_run_id[row],
            intrinsic_w: columns.intrinsic_w[row],
            intrinsic_h: columns.intrinsic_h[row],
            external_node_id: columns.external_node_id[row],
        });
    }
    let spec_slice = if specs.len() > n { &specs[..n] } else { specs };
    let expansion = synthesize_pseudo_rows(&input_rows, spec_slice, style_count as u32)
        .map_err(V2AbiError::Pseudo)?;
    let m = expansion.rows.len();
    let mut used_external: FxHashSet<u32> = FxHashSet::default();
    for row in 0..n {
        used_external.insert(columns.external_node_id[row]);
    }
    let mut next_synth: u32 = u32::MAX - 1;
    let mut expanded = V2OwnedTreeColumns::initialized(m);
    let mut pseudo_meta = Vec::with_capacity(m);
    let mut output_external = Vec::with_capacity(m);
    let mut expanded_to_base_row = Vec::with_capacity(m);
    for (expanded_row, exp_row) in expansion.rows.iter().enumerate() {
        expanded.parent_index[expanded_row] = exp_row.parent_index;
        expanded.style_id[expanded_row] = exp_row.style_id;
        expanded.flags[expanded_row] = exp_row.flags;
        expanded.text_run_id[expanded_row] = exp_row.text_run_id;
        expanded.intrinsic_w[expanded_row] = exp_row.intrinsic_w;
        expanded.intrinsic_h[expanded_row] = exp_row.intrinsic_h;
        expanded.col_span[expanded_row] = 1;
        expanded.row_span[expanded_row] = 1;
        let is_pseudo = exp_row.pseudo_kind != PSEUDO_KIND_NONE;
        if is_pseudo {
            let synth = loop {
                if next_synth == 0 {
                    return Err(V2AbiError::CapacityExceeded {
                        what: "pseudo_external_node_id",
                        requested: m,
                        limit: n,
                    });
                }
                let candidate = next_synth;
                next_synth -= 1;
                if candidate != u32::MAX && !used_external.contains(&candidate) {
                    used_external.insert(candidate);
                    break candidate;
                }
            };
            expanded.external_node_id[expanded_row] = synth;
            output_external.push(u32::MAX);
            expanded_to_base_row.push(None);
        } else {
            let original = exp_row.origin_index as usize;
            expanded.col_span[expanded_row] = columns.col_span[original];
            expanded.row_span[expanded_row] = columns.row_span[original];
            expanded.external_node_id[expanded_row] = columns.external_node_id[original];
            output_external.push(columns.external_node_id[original]);
            expanded_to_base_row.push(Some(original as u32));
        }
        pseudo_meta.push(PseudoRowMeta {
            node_row: expanded_row as u32,
            origin_row: exp_row.origin_index,
            pseudo_kind: exp_row.pseudo_kind,
        });
    }
    let text_run_count = base.text_run_count();
    for row in 0..m {
        if expanded.flags[row] & V2NodeFlags::HAS_TEXT != 0 {
            let run_id = expanded.text_run_id[row];
            if run_id != NONE_TEXT_RUN && run_id >= text_run_count {
                return Err(V2AbiError::TextRunOutOfRange {
                    run_id,
                    text_run_count,
                });
            }
        }
    }
    Ok(PseudoExpansionRows {
        columns: expanded,
        pseudo_meta,
        output_external,
        expanded_to_base_row,
        base_to_expanded_row: expansion.original_row_to_expanded,
    })
}

/// 位精确比较两份节点列（f32 按 `to_bits`；`-0.0` 与 `+0.0` 视为不同）。
fn line_slice(lines: &[RichLineRow], range: (u32, u32)) -> &[RichLineRow] {
    lines
        .get(range.0 as usize..(range.0 as usize).saturating_add(range.1 as usize))
        .unwrap_or(&[])
}

fn line_slices_bit_equal(left: &[RichLineRow], right: &[RichLineRow]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right.iter())
            .all(|(a, b)| a.to_le_bytes() == b.to_le_bytes())
}

fn word_slice(words: &[u32], range: (u32, u32)) -> &[u32] {
    words
        .get(range.0 as usize..(range.0 as usize).saturating_add(range.1 as usize))
        .unwrap_or(&[])
}

fn columns_bit_equal(left: &V2OwnedTreeColumns, right: &V2OwnedTreeColumns) -> bool {
    let n = left.parent_index.len();
    if right.parent_index.len() != n {
        return false;
    }
    for row in 0..n {
        if left.parent_index[row] != right.parent_index[row]
            || left.style_id[row] != right.style_id[row]
            || left.flags[row] != right.flags[row]
            || left.text_run_id[row] != right.text_run_id[row]
            || left.intrinsic_w[row].to_bits() != right.intrinsic_w[row].to_bits()
            || left.intrinsic_h[row].to_bits() != right.intrinsic_h[row].to_bits()
            || left.col_span[row] != right.col_span[row]
            || left.row_span[row] != right.row_span[row]
            || left.external_node_id[row] != right.external_node_id[row]
        {
            return false;
        }
    }
    true
}

/// gen-keyed 单行文本物化缓存键：覆盖 `materialize_text_run` 与省略号 advance 的全部
/// 输入依赖（run 内容代次、style 内容代次、FontAsset 注册代次、Header font_asset_id /
/// root_font_size、布局侧表代次）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct RowTextCacheKey {
    run_id: u32,
    run_gen: u64,
    style_id: u32,
    style_gen: u64,
    font_asset_gen: u64,
    header_font_asset_id: u32,
    root_font_size_bits: u32,
    side_tables_gen: u64,
}

/// 测量备忘单条固定开销估算（key + 元数据）。
const MEASURE_MEMO_ENTRY_OVERHEAD_BYTES: usize = 96;

fn measure_memo_weight(input: &V2TextInput) -> usize {
    MEASURE_MEMO_ENTRY_OVERHEAD_BYTES
        .saturating_add(input.text.len())
        .saturating_add(input.advances.len().saturating_mul(4))
}

#[derive(Clone, Debug)]
struct MeasureMemoEntry {
    input: V2TextInput,
    line_metrics: (f32, f32),
    ellipsis_advance: Option<f32>,
    weight_bytes: usize,
    tick: u64,
}

/// 有界 LRU 文本测量备忘（M69 Stage 3）：按 [`RowTextCacheKey`] 缓存
/// `materialize_text_run` 结果（`V2TextInput` + 行盒度量 + 省略号 advance）。
///
/// 行 key 变化后被换出的旧测量值进入备忘，多行共享同一 `(run, style, …)` key 时
/// 只测量一次；容量受 `max_entries` 与 `max_bytes` 双重预算约束，超限时按最近最少
/// 使用（`last_used` 最小的 tick，确定性顺序）逐条淘汰。备忘只影响性能，内容变化
/// 键（gen / 字号 / 侧表代次）任意变化都会自然 miss，绝不改变输出字节。
#[derive(Clone, Debug)]
struct MeasureMemo {
    entries: FxHashMap<RowTextCacheKey, MeasureMemoEntry>,
    /// `tick → key` 的最近使用顺序（BTreeMap 首元素即最久未用，淘汰确定性）。
    order: BTreeMap<u64, RowTextCacheKey>,
    tick: u64,
    bytes: usize,
    max_entries: usize,
    max_bytes: usize,
    hits: u64,
    misses: u64,
    evictions: u64,
    inserts: u64,
}

impl Default for MeasureMemo {
    fn default() -> Self {
        Self::with_budget(
            V2_ABI_MEASURE_MEMO_DEFAULT_MAX_ENTRIES,
            V2_ABI_MEASURE_MEMO_DEFAULT_MAX_BYTES,
        )
    }
}

impl MeasureMemo {
    fn with_budget(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: FxHashMap::default(),
            order: BTreeMap::new(),
            tick: 0,
            bytes: 0,
            max_entries,
            max_bytes,
            hits: 0,
            misses: 0,
            evictions: 0,
            inserts: 0,
        }
    }

    fn set_budget(&mut self, max_entries: usize, max_bytes: usize) {
        self.max_entries = max_entries;
        self.max_bytes = max_bytes;
        self.evict_to_budget(0);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.tick = 0;
        self.bytes = 0;
    }

    fn contains(&self, key: &RowTextCacheKey) -> bool {
        self.entries.contains_key(key)
    }

    /// 淘汰最久未用条目直到满足预算（`reserve_weight` 为即将插入条目的字节权重；
    /// `reserve_weight == 0` 时只做预算收缩）。
    fn evict_to_budget(&mut self, reserve_weight: usize) {
        loop {
            if self.order.is_empty() {
                break;
            }
            let projected_entries = self.entries.len().saturating_add(usize::from(reserve_weight > 0));
            let over_entries = projected_entries > self.max_entries;
            let over_bytes = self.bytes.saturating_add(reserve_weight) > self.max_bytes;
            if !over_entries && !over_bytes {
                break;
            }
            let Some(&first_tick) = self.order.keys().next() else {
                break;
            };
            let Some(evicted_key) = self.order.remove(&first_tick) else {
                break;
            };
            if let Some(entry) = self.entries.remove(&evicted_key) {
                self.bytes = self.bytes.saturating_sub(entry.weight_bytes);
                self.evictions = self.evictions.saturating_add(1);
            }
        }
    }

    fn get(&mut self, key: &RowTextCacheKey) -> Option<(V2TextInput, (f32, f32), Option<f32>)> {
        let old_tick = self.entries.get(key)?.tick;
        self.tick = self.tick.saturating_add(1);
        let tick = self.tick;
        self.order.remove(&old_tick);
        let entry = self.entries.get_mut(key)?;
        entry.tick = tick;
        let value = (
            entry.input.clone(),
            entry.line_metrics,
            entry.ellipsis_advance,
        );
        self.order.insert(tick, *key);
        Some(value)
    }

    fn insert(
        &mut self,
        key: RowTextCacheKey,
        input: V2TextInput,
        line_metrics: (f32, f32),
        ellipsis_advance: Option<f32>,
    ) {
        let weight = measure_memo_weight(&input);
        if self.max_entries == 0 || self.max_bytes == 0 || weight > self.max_bytes {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.order.remove(&old.tick);
            self.bytes = self.bytes.saturating_sub(old.weight_bytes);
        }
        self.evict_to_budget(weight);
        if self.entries.len() >= self.max_entries
            || self.bytes.saturating_add(weight) > self.max_bytes
        {
            return;
        }
        self.tick = self.tick.saturating_add(1);
        let tick = self.tick;
        self.bytes = self.bytes.saturating_add(weight);
        self.entries.insert(
            key,
            MeasureMemoEntry {
                input,
                line_metrics,
                ellipsis_advance,
                weight_bytes: weight,
                tick,
            },
        );
        self.order.insert(tick, key);
        self.inserts = self.inserts.saturating_add(1);
    }

    fn stats(&self) -> V2AbiMeasureMemoStats {
        V2AbiMeasureMemoStats {
            entries: usize_to_u32_saturating(self.entries.len()),
            bytes: usize_to_u32_saturating(self.bytes),
            max_entries: usize_to_u32_saturating(self.max_entries),
            max_bytes: usize_to_u32_saturating(self.max_bytes),
            hits: self.hits,
            misses: self.misses,
            evictions: self.evictions,
            inserts: self.inserts,
        }
    }
}

/// gen-keyed 逐输出行文本缓存：`V2TextInput` + 行盒度量 + 省略号 advance，
/// 加一层有界 LRU [`MeasureMemo`]（M69 Stage 3）。
///
/// `inputs` 直接作为 `V2LayoutRequest::text_inputs` 传入 driver（命中时不克隆）；
/// 拓扑变化导致行号移位时按 key 判定（key 覆盖全部输入依赖，同 key 即同输入）。
/// 行 key 变化时先把旧测量值退役进备忘，新 key 先查备忘（命中不调用
/// `materialize_text_run`），未命中才新物化并把结果写入行缓存与备忘。
#[derive(Clone, Debug)]
struct RowTextCache {
    keys: Vec<Option<RowTextCacheKey>>,
    inputs: Vec<Option<V2TextInput>>,
    line_metrics: Vec<Option<(f32, f32)>>,
    ellipsis_advances: Vec<Option<f32>>,
    memo: MeasureMemo,
}

impl Default for RowTextCache {
    fn default() -> Self {
        Self {
            keys: Vec::new(),
            inputs: Vec::new(),
            line_metrics: Vec::new(),
            ellipsis_advances: Vec::new(),
            memo: MeasureMemo::default(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct RowTextSyncStats {
    materialized: u32,
    reused: u32,
    memo_hits: u32,
    memo_misses: u32,
    /// 本次 sync 是否改动了逐行 `text_inputs` 数组（键变化 / 清除 / 行数变化）。
    rows_changed: bool,
}

impl RowTextCache {
    fn resize_rows(&mut self, len: usize) {
        self.keys.resize(len, None);
        self.inputs.resize_with(len, || None);
        self.line_metrics.resize(len, None);
        self.ellipsis_advances.resize(len, None);
    }

    /// 清空行缓存与测量备忘（保留预算设置）；`set_tree` 全量替换时调用。
    fn clear_entries(&mut self) {
        self.keys.clear();
        self.inputs.clear();
        self.line_metrics.clear();
        self.ellipsis_advances.clear();
        self.memo.clear();
    }

    fn set_memo_budget(&mut self, max_entries: usize, max_bytes: usize) {
        self.memo.set_budget(max_entries, max_bytes);
    }

    fn memo_stats(&self) -> V2AbiMeasureMemoStats {
        self.memo.stats()
    }

    #[allow(clippy::too_many_arguments)]
    fn sync(
        &mut self,
        view_columns: &V2OwnedTreeColumns,
        base_session: &V2Session,
        text_runs: &BTreeMap<u32, StagedTextRun>,
        text_run_gens: &BTreeMap<u32, u64>,
        font_assets: &BTreeMap<u32, FontChain>,
        side_tables: &V2SideTables,
        header: &V2AbiHeader,
        font_asset_gen: u64,
        side_tables_gen: u64,
        text_options: u32,
    ) -> Result<RowTextSyncStats, V2AbiError> {
        let n = view_columns.parent_index.len();
        let mut stats = RowTextSyncStats {
            rows_changed: self.keys.len() != n,
            ..RowTextSyncStats::default()
        };
        self.resize_rows(n);
        let zero_words = [0u32; TYPED_STYLE_STRIDE_WORDS];
        for row in 0..n {
            if view_columns.flags[row] & V2NodeFlags::HAS_TEXT == 0 {
                if self.keys[row].is_some() {
                    self.retire_row_into_memo(row);
                    stats.rows_changed = true;
                }
                continue;
            }
            let run_id = view_columns.text_run_id[row];
            if run_id == NONE_TEXT_RUN {
                return Err(V2AbiError::TextRunMissing { run_id });
            }
            let staged = match text_runs.get(&run_id) {
                Some(staged) => staged,
                None => return Err(V2AbiError::TextRunMissing { run_id }),
            };
            let style_id = view_columns.style_id[row];
            let style_gen = base_session
                .style_gen()
                .get(style_id as usize)
                .copied()
                .unwrap_or(0);
            let key = RowTextCacheKey {
                run_id,
                run_gen: text_run_gens.get(&run_id).copied().unwrap_or(0),
                style_id,
                style_gen,
                font_asset_gen,
                header_font_asset_id: header.font_asset_id,
                root_font_size_bits: header.root_font_size.to_bits(),
                side_tables_gen,
            };
            if self.keys[row] == Some(key) && self.inputs[row].is_some() {
                stats.reused += 1;
                continue;
            }
            stats.rows_changed = true;
            if self.keys[row].is_some() {
                self.retire_row_into_memo(row);
            }
            if let Some((input, line_metrics, ellipsis)) = self.memo.get(&key) {
                self.memo.hits = self.memo.hits.saturating_add(1);
                stats.memo_hits += 1;
                self.keys[row] = Some(key);
                self.inputs[row] = Some(input);
                self.line_metrics[row] = Some(line_metrics);
                self.ellipsis_advances[row] = ellipsis;
                continue;
            }
            self.memo.misses = self.memo.misses.saturating_add(1);
            stats.memo_misses += 1;
            let style_words = base_session.style_raw_words(style_id).unwrap_or(&zero_words);
            let pipeline: Option<TextPipelineConfig> = {
                #[cfg(feature = "abi-v2")]
                {
                    if text_options & V2_TEXT_OPT_RUST_PIPELINE != 0 {
                        Some(TextPipelineConfig {
                            word_spacing_px: side_tables
                                .word_spacing_px_for_words(style_id, style_words)
                                .unwrap_or(0.0),
                            tabular_numeric: side_tables
                                .tabular_numeric_for_words(style_id, style_words),
                        })
                    } else {
                        None
                    }
                }
                #[cfg(not(feature = "abi-v2"))]
                {
                    let _ = (text_options, style_id, side_tables, style_words);
                    None
                }
            };
            let input = materialize_text_run(
                row as u32,
                run_id,
                staged,
                header,
                font_assets,
                style_words,
                pipeline.as_ref(),
            )?;
            let line_ascent = input.line_ascent.unwrap_or(input.ascent);
            let line_box_height = input.line_box_height.unwrap_or(input.normal_line_height);
            let hint = side_tables.ellipsis_advance_for_words(style_id, style_words);
            let ellipsis = hint
                .or_else(|| ellipsis_advance_for_run(staged, header, font_assets, style_words));
            self.memo.insert(
                key,
                input.clone(),
                (line_ascent, line_box_height),
                ellipsis,
            );
            self.keys[row] = Some(key);
            self.inputs[row] = Some(input);
            self.line_metrics[row] = Some((line_ascent, line_box_height));
            self.ellipsis_advances[row] = ellipsis;
            stats.materialized += 1;
        }
        Ok(stats)
    }

    /// 把某行旧的测量值退役进 LRU 备忘（同 key 已存在则丢弃旧值，不重复计费）。
    fn retire_row_into_memo(&mut self, row: usize) {
        let Some(old_key) = self.keys[row].take() else {
            return;
        };
        let Some(old_input) = self.inputs[row].take() else {
            return;
        };
        let old_metrics = self.line_metrics[row]
            .take()
            .unwrap_or((old_input.ascent, old_input.normal_line_height));
        let old_ellipsis = self.ellipsis_advances[row].take();
        if !self.memo.contains(&old_key) {
            self.memo
                .insert(old_key, old_input, old_metrics, old_ellipsis);
        }
    }
}

fn push_u32_le(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn words_to_le_bytes(words: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 4);
    for word in words {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out
}

fn pack_sticky_row_words(rows: &[StickyOutputRow]) -> Vec<u32> {
    let mut out = Vec::with_capacity(rows.len() * V2_ABI_STICKY_STRIDE_WORDS);
    for row in rows {
        out.push(row.node_index);
        out.push(f32_word(row.margin_box.x));
        out.push(f32_word(row.margin_box.y));
        out.push(f32_word(row.margin_box.w));
        out.push(f32_word(row.margin_box.h));
        out.push(f32_word(row.constraint_cb_rect.x));
        out.push(f32_word(row.constraint_cb_rect.y));
        out.push(f32_word(row.constraint_cb_rect.w));
        out.push(f32_word(row.constraint_cb_rect.h));
        out.push(sticky_inset_to_f32(row.inset_top).to_bits());
        out.push(sticky_inset_to_f32(row.inset_right).to_bits());
        out.push(sticky_inset_to_f32(row.inset_bottom).to_bits());
        out.push(sticky_inset_to_f32(row.inset_left).to_bits());
        out.push(row.flags);
        out.push(row.subtree_end);
        out.push(0);
    }
    out
}

fn pack_pseudo_row_words(rows: &[PseudoRowMeta]) -> Vec<u32> {
    let mut out = Vec::with_capacity(rows.len() * V2_ABI_PSEUDO_STRIDE_WORDS);
    for row in rows {
        out.push(row.node_row);
        out.push(row.origin_row);
        out.push(row.pseudo_kind);
    }
    out
}

fn f32_word(value: f32) -> u32 {
    if value.is_finite() {
        value.to_bits()
    } else {
        0.0f32.to_bits()
    }
}

/// 把一条 `ResolvedClipShape` 以可变长 word 流追加进 resolved clip 几何表。
/// 格式见 [`V2_ABI_CLIP_SHAPE_KIND_*`] 常量与 `V2_ABI_CLIP_HEADER_WORDS`。
fn append_clip_record(words: &mut Vec<u32>, node_row: u32, shape: &ResolvedClipShape) {
    match shape {
        ResolvedClipShape::None => {}
        ResolvedClipShape::Inset { rect, round } => {
            words.extend_from_slice(&[
                node_row,
                V2_ABI_CLIP_SHAPE_KIND_INSET,
                0,
                0,
                f32_word(rect.x),
                f32_word(rect.y),
                f32_word(rect.w),
                f32_word(rect.h),
            ]);
            match round {
                Some(radii) => {
                    words.push(1);
                    for value in radii.horizontal {
                        words.push(f32_word(value));
                    }
                    for value in radii.vertical {
                        words.push(f32_word(value));
                    }
                }
                None => {
                    words.push(0);
                    words.extend_from_slice(&[0u32; 8]);
                }
            }
        }
        ResolvedClipShape::Circle {
            center_x,
            center_y,
            radius,
        } => {
            words.extend_from_slice(&[
                node_row,
                V2_ABI_CLIP_SHAPE_KIND_CIRCLE,
                0,
                0,
                f32_word(*center_x),
                f32_word(*center_y),
                f32_word(*radius),
            ]);
        }
        ResolvedClipShape::Ellipse {
            center_x,
            center_y,
            rx,
            ry,
        } => {
            words.extend_from_slice(&[
                node_row,
                V2_ABI_CLIP_SHAPE_KIND_ELLIPSE,
                0,
                0,
                f32_word(*center_x),
                f32_word(*center_y),
                f32_word(*rx),
                f32_word(*ry),
            ]);
        }
        ResolvedClipShape::Polygon { fill_rule, points } => {
            let fill = match fill_rule {
                FillRule::NonZero => 0u32,
                FillRule::EvenOdd => 1u32,
            };
            words.extend_from_slice(&[
                node_row,
                V2_ABI_CLIP_SHAPE_KIND_POLYGON,
                fill,
                usize_to_u32_saturating(points.len()),
            ]);
            for point in points {
                words.push(f32_word(point.x));
                words.push(f32_word(point.y));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/// ABI v2 会话：持久节点列 / typed StyleTable（[`V2Session`]）+ 引擎驱动
/// （[`V2LayoutDriver`]）+ 文本运行暂存 + FontAsset 字链 + 最近一次 relayout 输出。
pub struct V2AbiSession {
    session: V2Session,
    driver: V2LayoutDriver,
    header: Option<V2AbiHeader>,
    text_runs: BTreeMap<u32, StagedTextRun>,
    font_assets: BTreeMap<u32, FontChain>,
    pseudo_specs: Vec<OriginPseudoSpecs>,
    clip_shapes: BTreeMap<u32, SymbolicClipShape>,
    side_tables: V2SideTables,
    /// M462 `hooks-v1`: decoded typed layout extras table (per style row; empty = no overrides).
    #[cfg(feature = "hooks-v1")]
    layout_extras: LayoutExtrasTable,
    /// Layout extras content generation (bumped only when the decoded table changes).
    #[cfg(feature = "hooks-v1")]
    layout_extras_gen: u64,
    tables: RichOutputTables,
    margin_rows: Vec<Option<[f32; 4]>>,
    clip_rows: Vec<Option<[f32; 4]>>,
    transform_rows: Vec<Option<[f32; 6]>>,
    scroll_rows: Vec<Option<[f32; 2]>>,
    /// Sticky table rows packed as little-endian u32 words (16 words = 64 B per
    /// row; 4-byte aligned backing for the `LAYOUT_STICKY` handoff segment).
    sticky_words: Vec<u32>,
    /// M423 `sticky-v1`: per-frame sticky displacement table state (retained
    /// per-relayout sticky solver inputs, per-row scroll/viewport overrides and
    /// the packed 4-word displacement rows).
    #[cfg(feature = "sticky-v1")]
    sticky_v1: StickyDisplacementState,
    /// Pseudo metadata table rows packed as little-endian u32 words (3 words =
    /// 12 B per output row; 4-byte aligned backing for `LAYOUT_PSEUDO`).
    pseudo_words: Vec<u32>,
    clip_words: Vec<u32>,
    clip_entry_count: usize,
    touched_ranges: Vec<(u32, u32)>,
    touched_rows: Vec<u32>,
    line_gen: Vec<u64>,
    /// 逐行输出代次（实际输出行/行盒切片变化时 +1；与布局脏行 touched 独立）。
    output_row_gen: Vec<u64>,
    /// 最近一次 relayout 相对上一次成功输出**实际变化**的行号（前序顺序；首次输出为全部行）。
    output_changed_rows: Vec<u32>,
    line_baseline: Option<LineBaseline>,
    relayout_count: u64,
    output_session_generation: u64,
    has_output: bool,
    last_viewport: Option<(f32, f32)>,
    last_scroll: Option<(f32, f32)>,
    last_dpr: f32,
    /// 已暂存文本运行的内容代次（与 `text_runs` 键集合一一对应；单调递增）。
    text_run_gens: BTreeMap<u32, u64>,
    next_text_run_gen: u64,
    /// FontAsset 注册表内容代次（注册/清空时递增，供行文本缓存 key 失效）。
    font_asset_gen: u64,
    /// 布局侧表代次（侧表内容变化时递增，供行文本缓存 key 失效）。
    side_tables_gen: u64,
    /// clipShapes 侧表代次（内容变化时递增；输出表 clip 求解依赖）。
    clip_shapes_epoch: u64,
    /// 文本行缓存内容修订（任一成功 relayout 新物化文本行时 +1；输出复用 key 用）。
    text_cache_revision: u64,
    /// 上一次成功 relayout 的完整输出复用 key（`None` = 无输出或已失效）。
    last_output_key: Option<OutputReuseKey>,
    /// 上一次成功 relayout 的 driver 输出缓存（供纯输出侧变化跳过重排）。
    driver_output_cache: Option<CachedDriverOutput>,
    /// 伪规格内容代次（`set_pseudo_specs`/`clear_pseudo_specs`/截断时递增）。
    pseudo_specs_epoch: u64,
    /// 持久伪盒展开视图缓存（按基础会话 generation + 伪规格 epoch 复用）。
    pseudo_view: Option<PseudoViewState>,
    /// gen-keyed 逐输出行文本物化缓存。
    text_cache: RowTextCache,
    /// 累计缓存/增量物化统计（仅成功 relayout 后提交）。
    cache_stats: V2AbiCacheStats,
    /// M205 `abi-v2` session text options (`V2_TEXT_OPT_*`); persists across
    /// relayout/apply_delta, cleared only by session new/free.
    #[cfg(feature = "abi-v2")]
    text_options: u32,
    /// M205 `abi-v2` LayoutGlyphRow rows from the last successful relayout.
    #[cfg(feature = "abi-v2")]
    glyph_rows: Vec<LayoutGlyphRow>,
    /// M205 `abi-v2` UTF-8 visual text buffer backing glyph byte offsets.
    #[cfg(feature = "abi-v2")]
    text_out: Vec<u8>,
    /// M247 `abi-v3`: monotonic output generation, bumped (saturating) on every
    /// successful relayout output; published handoff segments carry this value
    /// as `SegmentDesc::owner_generation`.
    #[cfg(feature = "abi-v3")]
    output_generation: u32,
    /// M247 `abi-v3`: published handoff segment ids indexed by
    /// [`layout_segment_slot`] (`0` when none).
    #[cfg(feature = "abi-v3")]
    segment_ids: [u32; 9],
    /// M247 `abi-v3`: `LAYOUT_TREE_LINKS` node rows (12 u32 = 48 B each)
    /// rebuilt at relayout commit from the base session columns + CSR and the
    /// output `rect_border` (cleared when output rows != node count).
    #[cfg(feature = "abi-v3")]
    tree_links_words: Vec<u32>,
    /// M247 `abi-v3`: `LAYOUT_CHILDREN` children CSR words (base tree
    /// `child_index`, cleared when output rows != node count).
    #[cfg(feature = "abi-v3")]
    children_csr_words: Vec<u32>,
}

impl Default for V2AbiSession {
    fn default() -> Self {
        Self::new()
    }
}

impl V2AbiSession {
    /// ABI 版本常量（= 2）。
    pub const ABI_VERSION: u32 = V2_ABI_VERSION;

    /// 新建空会话：未提交树、无输出。
    pub fn new() -> Self {
        Self {
            session: V2Session::new(),
            driver: V2LayoutDriver::new(),
            header: None,
            text_runs: BTreeMap::new(),
            font_assets: BTreeMap::new(),
            pseudo_specs: Vec::new(),
            clip_shapes: BTreeMap::new(),
            side_tables: V2SideTables::default(),
            #[cfg(feature = "hooks-v1")]
            layout_extras: LayoutExtrasTable::default(),
            #[cfg(feature = "hooks-v1")]
            layout_extras_gen: 0,
            tables: RichOutputTables {
                rows: Vec::new(),
                lines: Vec::new(),
                sticky_rows: Vec::new(),
            },
            margin_rows: Vec::new(),
            clip_rows: Vec::new(),
            transform_rows: Vec::new(),
            scroll_rows: Vec::new(),
            sticky_words: Vec::new(),
            pseudo_words: Vec::new(),
            clip_words: Vec::new(),
            clip_entry_count: 0,
            touched_ranges: Vec::new(),
            touched_rows: Vec::new(),
            line_gen: Vec::new(),
            output_row_gen: Vec::new(),
            output_changed_rows: Vec::new(),
            line_baseline: None,
            relayout_count: 0,
            output_session_generation: 0,
            has_output: false,
            last_viewport: None,
            last_scroll: None,
            last_dpr: 0.0,
            text_run_gens: BTreeMap::new(),
            next_text_run_gen: 0,
            font_asset_gen: 0,
            side_tables_gen: 0,
            clip_shapes_epoch: 0,
            text_cache_revision: 0,
            last_output_key: None,
            driver_output_cache: None,
            pseudo_specs_epoch: 0,
            pseudo_view: None,
            text_cache: RowTextCache::default(),
            cache_stats: V2AbiCacheStats::default(),
            #[cfg(feature = "sticky-v1")]
            sticky_v1: StickyDisplacementState::default(),
            #[cfg(feature = "abi-v2")]
            text_options: 0,
            #[cfg(feature = "abi-v2")]
            glyph_rows: Vec::new(),
            #[cfg(feature = "abi-v2")]
            text_out: Vec::new(),
            #[cfg(feature = "abi-v3")]
            output_generation: 0,
            #[cfg(feature = "abi-v3")]
            segment_ids: [0; 9],
            #[cfg(feature = "abi-v3")]
            tree_links_words: Vec::new(),
            #[cfg(feature = "abi-v3")]
            children_csr_words: Vec::new(),
        }
    }

    /// 本对象的 ABI 版本（恒 [`V2_ABI_VERSION`]）。
    pub fn abi_version(&self) -> u32 {
        V2_ABI_VERSION
    }

    #[cfg(feature = "abi-v2")]
    fn effective_text_options(&self) -> u32 {
        self.text_options
    }

    #[cfg(not(feature = "abi-v2"))]
    fn effective_text_options(&self) -> u32 {
        0
    }

    /// 累计缓存/增量物化统计（Rust 诊断面；不改 wasm 导出契约）。
    pub fn cache_stats(&self) -> V2AbiCacheStats {
        self.cache_stats
    }

    /// 内核能力位与当前测量备忘预算快照（M69 Stage 3 additive Rust API）。
    pub fn capabilities(&self) -> V2AbiCapabilities {
        V2AbiCapabilities {
            abi_version: V2_ABI_VERSION,
            feature_bits: V2_ABI_CAP_OUTPUT_REUSE
                | V2_ABI_CAP_OUTPUT_CHANGED_ROWS
                | V2_ABI_CAP_DRIVER_OUTPUT_REUSE
                | V2_ABI_CAP_MEASURE_MEMO
                | V2_ABI_CAP_MEMO_BUDGETS,
            output_stride_bytes: usize_to_u32_saturating(V2_ABI_OUTPUT_STRIDE_BYTES),
            line_stride_bytes: usize_to_u32_saturating(V2_ABI_LINE_STRIDE_BYTES),
            measure_memo_max_entries: usize_to_u32_saturating(self.text_cache.memo.max_entries),
            measure_memo_max_bytes: usize_to_u32_saturating(self.text_cache.memo.max_bytes),
        }
    }

    /// 测量备忘当前用量与累计命中/未命中/淘汰/插入统计。
    pub fn measure_memo_stats(&self) -> V2AbiMeasureMemoStats {
        self.text_cache.memo_stats()
    }

    /// 调整测量备忘预算（条数、字节）；收紧时按 LRU 立即确定性淘汰超限条目。
    pub fn set_measure_memo_budget(&mut self, max_entries: usize, max_bytes: usize) {
        self.text_cache.set_memo_budget(max_entries, max_bytes);
    }

    /// 下一次暂存文本运行分配的内容代次（单调递增；测试/诊断用）。
    fn bump_text_run_gen(&mut self) -> u64 {
        self.next_text_run_gen = self.next_text_run_gen.saturating_add(1).max(1);
        self.next_text_run_gen
    }

    // ---- Read-only accessors ----

    pub fn session_generation(&self) -> u64 {
        self.session.session_generation()
    }

    pub fn session(&self) -> &V2Session {
        &self.session
    }

    /// 最近一次成功提交的 Header（`set_tree` / `relayout` / `apply_delta` 都保持计数同步）。
    pub fn header(&self) -> Option<&V2AbiHeader> {
        self.header.as_ref()
    }

    pub fn node_count(&self) -> usize {
        self.session.node_count()
    }

    pub fn style_count(&self) -> usize {
        self.session.style_count()
    }

    pub fn text_run_count(&self) -> u32 {
        self.session.text_run_count()
    }

    pub fn relayout_count(&self) -> u64 {
        self.relayout_count
    }

    /// 最近成功输出对应的会话版本（`0` 表示尚无输出）。
    pub fn output_session_generation(&self) -> u64 {
        self.output_session_generation
    }

    pub fn has_output(&self) -> bool {
        self.has_output
    }

    /// M247 `abi-v3`: monotonic output generation (bumped per successful
    /// relayout output; published handoff segments carry it as
    /// `SegmentDesc::owner_generation`).
    #[cfg(feature = "abi-v3")]
    pub fn output_generation(&self) -> u32 {
        self.output_generation
    }

    /// M247 `abi-v3`: session-owned `LAYOUT_TREE_LINKS` node rows (12 u32 each;
    /// empty when output rows != base node count).
    #[cfg(feature = "abi-v3")]
    pub fn tree_links_words(&self) -> &[u32] {
        &self.tree_links_words
    }

    /// M247 `abi-v3`: session-owned `LAYOUT_CHILDREN` children CSR words.
    #[cfg(feature = "abi-v3")]
    pub fn children_csr_words(&self) -> &[u32] {
        &self.children_csr_words
    }

    pub fn last_viewport(&self) -> Option<(f32, f32)> {
        self.last_viewport
    }

    pub fn last_scroll(&self) -> Option<(f32, f32)> {
        self.last_scroll
    }

    pub fn last_dpr(&self) -> f32 {
        self.last_dpr
    }

    // ---- M205 abi-v2 text options / glyph outputs ----

    /// Current text option flags (default 0).
    #[cfg(feature = "abi-v2")]
    pub fn text_options(&self) -> u32 {
        self.text_options
    }

    /// Set the session text options. Bits 2..31 are rejected with
    /// [`V2_ABI_ERR_INVALID_TEXT_OPTIONS`] and leave state unchanged. Changing
    /// the flags invalidates cached text/rows and clears prior output (the
    /// next `relayout` rebuilds it under the new options). The option persists
    /// across `relayout` / `apply_delta` and is cleared only by a new session.
    #[cfg(feature = "abi-v2")]
    pub fn set_text_options(&mut self, flags: u32) -> Result<(), V2AbiError> {
        if flags & !V2_TEXT_OPT_KNOWN_MASK != 0 {
            return Err(V2AbiError::InvalidTextOptions { flags });
        }
        if flags != self.text_options {
            self.text_options = flags;
            self.glyph_rows.clear();
            self.text_out.clear();
            self.text_cache.clear_entries();
            self.text_cache_revision = self.text_cache_revision.saturating_add(1);
            self.clear_output_state();
        }
        Ok(())
    }

    /// Emitted glyph rows from the last successful relayout (empty unless the
    /// `EMIT_GLYPHS` text option is active).
    #[cfg(feature = "abi-v2")]
    pub fn glyph_rows(&self) -> &[LayoutGlyphRow] {
        &self.glyph_rows
    }

    /// Glyph row count (0 when the option is off or no text was laid out).
    #[cfg(feature = "abi-v2")]
    pub fn glyph_row_count(&self) -> u32 {
        usize_to_u32_saturating(self.glyph_rows.len())
    }

    /// UTF-8 visual text buffer backing glyph byte offsets.
    #[cfg(feature = "abi-v2")]
    pub fn text_out(&self) -> &[u8] {
        &self.text_out
    }

    // ---- State hashes / digests ----

    /// 底层 [`V2Session::serialize_state_hash`]（节点列 / style / 代次 / touched）。
    pub fn session_state_hash(&self) -> u64 {
        self.session.serialize_state_hash()
    }

    /// 全状态摘要：V2Session 状态 + Header + 文本暂存表 + FontAsset 注册表。
    /// 任何失败事务后该值必须与调用前逐位一致。
    pub fn state_hash(&self) -> u64 {
        let mut hash = FNV1A64_INIT;
        fnv_update(&mut hash, b"v2-abi-session-state-v1");
        hash_u64(&mut hash, self.session.serialize_state_hash());
        match &self.header {
            None => hash_u32(&mut hash, 0),
            Some(header) => {
                hash_u32(&mut hash, 1);
                hash_u32(&mut hash, header.abi_version);
                hash_u32(&mut hash, header.flags);
                hash_u32(&mut hash, header.viewport_w.to_bits());
                hash_u32(&mut hash, header.viewport_h.to_bits());
                hash_u32(&mut hash, header.root_font_size.to_bits());
                hash_u32(&mut hash, header.node_count);
                hash_u32(&mut hash, header.style_count);
                hash_u32(&mut hash, header.text_run_count);
                hash_u32(&mut hash, header.font_asset_id);
                hash_u32(&mut hash, header.scroll_x.to_bits());
                hash_u32(&mut hash, header.scroll_y.to_bits());
                hash_u32(&mut hash, header.dpr.to_bits());
            }
        }
        hash_u64(&mut hash, self.text_runs.len() as u64);
        for (&run_id, run) in &self.text_runs {
            hash_u32(&mut hash, run_id);
            hash_u32(&mut hash, run.text.len() as u32);
            fnv_update(&mut hash, run.text.as_bytes());
            match &run.advances {
                None => hash_u32(&mut hash, 0),
                Some(advances) => {
                    hash_u32(&mut hash, 1);
                    hash_u32(&mut hash, advances.len() as u32);
                    for &value in advances {
                        hash_u32(&mut hash, value.to_bits());
                    }
                }
            }
            match run.font_asset_id {
                None => hash_u32(&mut hash, 0),
                Some(id) => {
                    hash_u32(&mut hash, 1);
                    hash_u32(&mut hash, id);
                }
            }
            match run.font_size_px {
                None => hash_u32(&mut hash, 0),
                Some(value) => {
                    hash_u32(&mut hash, 1);
                    hash_u32(&mut hash, value.to_bits());
                }
            }
            hash_u32(&mut hash, run.apply_kerning as u32);
            match &run.metrics {
                None => hash_u32(&mut hash, 0),
                Some(metrics) => {
                    hash_u32(&mut hash, 1);
                    hash_u32(&mut hash, metrics.ascent.to_bits());
                    hash_u32(&mut hash, metrics.descent.to_bits());
                    hash_u32(&mut hash, metrics.normal_line_height.to_bits());
                    hash_opt_f32(&mut hash, metrics.line_ascent);
                    hash_opt_f32(&mut hash, metrics.line_box_height);
                    hash_opt_f32(&mut hash, metrics.trim_width);
                    hash_opt_f32(&mut hash, metrics.x_height);
                }
            }
        }
        hash_u64(&mut hash, self.font_assets.len() as u64);
        for (&font_asset_id, chain) in &self.font_assets {
            hash_u32(&mut hash, font_asset_id);
            hash_u32(&mut hash, chain.faces.len() as u32);
            for face in &chain.faces {
                hash_u32(&mut hash, face.family_id);
                hash_u32(&mut hash, face.asset.font_hash);
                hash_u32(&mut hash, face.asset.face_index);
                hash_u32(&mut hash, face.asset.version);
                hash_u32(&mut hash, face.asset.metrics.units_per_em);
                hash_u32(&mut hash, face.asset.metrics.font_size_px.to_bits());
                hash_u32(&mut hash, face.asset.metrics.ascent.to_bits());
                hash_u32(&mut hash, face.asset.metrics.descent.to_bits());
                hash_u32(&mut hash, face.asset.metrics.line_gap.to_bits());
                match &face.asset.v2 {
                    None => hash_u32(&mut hash, 0),
                    Some(v2) => {
                        hash_u32(&mut hash, 1);
                        hash_u32(&mut hash, v2.ascender_units.to_bits());
                        hash_u32(&mut hash, v2.descender_units.to_bits());
                        hash_u32(&mut hash, v2.line_gap_units.to_bits());
                        match v2.x_height_units {
                            None => hash_u32(&mut hash, 0),
                            Some(units) => {
                                hash_u32(&mut hash, 1);
                                hash_u32(&mut hash, units.to_bits());
                            }
                        }
                        hash_u32(&mut hash, v2.metric_algo_version);
                        hash_u32(&mut hash, v2.shaping_flags);
                        hash_u32(&mut hash, v2.coverage_source);
                        hash_u32(&mut hash, v2.advances_units.len() as u32);
                        for &units in &v2.advances_units {
                            hash_u32(&mut hash, units.to_bits());
                        }
                        hash_u32(&mut hash, v2.kern_pairs_units.len() as u32);
                        for pair in &v2.kern_pairs_units {
                            hash_u32(&mut hash, pair.left);
                            hash_u32(&mut hash, pair.right);
                            hash_u32(&mut hash, pair.value.to_bits());
                        }
                    }
                }
            }
        }
        hash_u64(&mut hash, self.pseudo_specs.len() as u64);
        for specs in &self.pseudo_specs {
            for slot in [specs.before, specs.after] {
                match slot {
                    None => hash_u32(&mut hash, 0),
                    Some(spec) => {
                        hash_u32(&mut hash, 1);
                        hash_u32(&mut hash, spec.style_id);
                        match spec.text_run_id {
                            None => hash_u32(&mut hash, 0),
                            Some(id) => {
                                hash_u32(&mut hash, 1);
                                hash_u32(&mut hash, id);
                            }
                        }
                        hash_u32(&mut hash, spec.display_none as u32);
                        hash_u32(&mut hash, spec.flags_extra);
                        hash_u32(&mut hash, spec.intrinsic_w.to_bits());
                        hash_u32(&mut hash, spec.intrinsic_h.to_bits());
                    }
                }
            }
        }
        hash_u64(&mut hash, self.clip_shapes.len() as u64);
        for (&ref_id, shape) in &self.clip_shapes {
            hash_u32(&mut hash, ref_id);
            hash_clip_shape(&mut hash, shape);
        }
        hash_u64(&mut hash, self.side_tables.state_hash());
        #[cfg(feature = "hooks-v1")]
        {
            hash_u64(&mut hash, self.layout_extras.state_hash());
            hash_u64(&mut hash, self.layout_extras_gen);
        }
        #[cfg(feature = "abi-v2")]
        if self.text_options != 0 {
            fnv_update(&mut hash, b"v2-abi-text-options-v1");
            hash_u32(&mut hash, self.text_options);
        }
        hash
    }

    /// 输出状态摘要（RichOutputTables 字节 + touched 行/区间 + line_gen + row_output_gen +
    /// 输出代次）。失败事务后必须与调用前一致。
    pub fn output_digest(&self) -> u64 {
        let mut hash = FNV1A64_INIT;
        fnv_update(&mut hash, b"v2-abi-output-v1");
        hash_u32(&mut hash, self.has_output as u32);
        hash_u64(&mut hash, self.relayout_count);
        hash_u64(&mut hash, self.output_session_generation);
        let row_bytes = self.tables.to_le_bytes();
        fnv_update(&mut hash, &row_bytes);
        let line_bytes = self.tables.lines_to_le_bytes();
        fnv_update(&mut hash, &line_bytes);
        hash_u64(&mut hash, self.touched_rows.len() as u64);
        for &row in &self.touched_rows {
            hash_u32(&mut hash, row);
        }
        hash_u64(&mut hash, self.touched_ranges.len() as u64);
        for &(start, end) in &self.touched_ranges {
            hash_u32(&mut hash, start);
            hash_u32(&mut hash, end);
        }
        hash_u64(&mut hash, (self.sticky_words.len() * 4) as u64);
        for word in &self.sticky_words {
            fnv_update(&mut hash, &word.to_le_bytes());
        }
        hash_u64(&mut hash, (self.pseudo_words.len() * 4) as u64);
        for word in &self.pseudo_words {
            fnv_update(&mut hash, &word.to_le_bytes());
        }
        hash_u64(&mut hash, self.clip_entry_count as u64);
        hash_u64(&mut hash, self.clip_words.len() as u64);
        for &word in &self.clip_words {
            hash_u32(&mut hash, word);
        }
        hash_u64(&mut hash, self.line_gen.len() as u64);
        for &gen in &self.line_gen {
            hash_u64(&mut hash, gen);
        }
        let row_gens = self.session.row_output_gen();
        hash_u64(&mut hash, row_gens.len() as u64);
        for &gen in row_gens {
            hash_u64(&mut hash, gen);
        }
        #[cfg(feature = "abi-v2")]
        if self.text_options != 0 || !self.glyph_rows.is_empty() || !self.text_out.is_empty() {
            fnv_update(&mut hash, b"v2-abi-glyphs-v1");
            hash_u32(&mut hash, self.text_options);
            hash_u64(&mut hash, self.glyph_rows.len() as u64);
            for row in &self.glyph_rows {
                fnv_update(&mut hash, &row.to_le_bytes());
            }
            hash_u64(&mut hash, self.text_out.len() as u64);
            fnv_update(&mut hash, &self.text_out);
        }
        hash
    }

    fn clear_output_state(&mut self) {
        self.tables = RichOutputTables {
            rows: Vec::new(),
            lines: Vec::new(),
            sticky_rows: Vec::new(),
        };
        self.margin_rows.clear();
        self.clip_rows.clear();
        self.transform_rows.clear();
        self.scroll_rows.clear();
        self.sticky_words.clear();
        self.pseudo_words.clear();
        self.clip_words.clear();
        self.clip_entry_count = 0;
        self.touched_ranges.clear();
        self.touched_rows.clear();
        self.line_gen.clear();
        self.output_row_gen.clear();
        self.output_changed_rows.clear();
        self.has_output = false;
        self.output_session_generation = 0;
        self.last_viewport = None;
        self.last_scroll = None;
        self.last_dpr = 0.0;
        self.last_output_key = None;
        self.driver_output_cache = None;
        #[cfg(feature = "sticky-v1")]
        self.sticky_v1.clear();
        #[cfg(feature = "abi-v2")]
        {
            self.glyph_rows.clear();
            self.text_out.clear();
        }
        #[cfg(feature = "abi-v3")]
        {
            self.tree_links_words.clear();
            self.children_csr_words.clear();
        }
    }

    // ---- FontAsset registration ----

    /// 注册 FAF1 FontAsset 字节（单 face）或 — under `abi-v2` — an FCH1 font
    /// chain container. Decode is atomic: failure leaves the registry and
    /// `font_asset_gen` untouched.
    pub fn register_font_asset(
        &mut self,
        font_asset_id: u32,
        faf1_bytes: &[u8],
    ) -> Result<(), V2AbiError> {
        if font_asset_id == V2_ABI_FONT_ASSET_NONE {
            return Err(V2AbiError::InvalidFontAssetId { font_asset_id });
        }
        #[cfg(feature = "abi-v2")]
        if faf1_bytes.len() >= 4 && faf1_bytes[..4] == V2_ABI_FCH1_MAGIC {
            let entries = decode_fch1_faces(font_asset_id, faf1_bytes)?;
            self.font_assets.insert(font_asset_id, FontChain::new(entries));
            self.font_asset_gen = self.font_asset_gen.saturating_add(1);
            return Ok(());
        }
        let asset = decode_font_asset(faf1_bytes)
            .map_err(|source| V2AbiError::FontAssetDecode { font_asset_id, source })?;
        self.font_assets.insert(
            font_asset_id,
            FontChain::new(vec![FontChainEntry::new(asset, font_asset_id)]),
        );
        self.font_asset_gen = self.font_asset_gen.saturating_add(1);
        Ok(())
    }

    /// 注册多 face 字链（`faces[0]` 为主 face；直接消费 [`FontAsset`] 值，原生/测试可用）。
    pub fn register_font_chain(
        &mut self,
        font_asset_id: u32,
        faces: Vec<FontAsset>,
    ) -> Result<(), V2AbiError> {
        if font_asset_id == V2_ABI_FONT_ASSET_NONE {
            return Err(V2AbiError::InvalidFontAssetId { font_asset_id });
        }
        if faces.is_empty() {
            return Err(V2AbiError::EmptyFontChain { font_asset_id });
        }
        let chain = FontChain::new(
            faces
                .into_iter()
                .map(|asset| FontChainEntry::new(asset, font_asset_id))
                .collect(),
        );
        self.font_assets.insert(font_asset_id, chain);
        self.font_asset_gen = self.font_asset_gen.saturating_add(1);
        Ok(())
    }

    /// 已注册的 font_asset_id 列表（升序）。
    pub fn font_asset_ids(&self) -> Vec<u32> {
        self.font_assets.keys().copied().collect()
    }

    pub fn font_asset_count(&self) -> usize {
        self.font_assets.len()
    }

    /// `text-layout-v1`: 已注册 `font_asset_id` 的 FontChain 只读视图（未注册返回 `None`）。
    pub(crate) fn font_chain(&self, font_asset_id: u32) -> Option<&FontChain> {
        self.font_assets.get(&font_asset_id)
    }

    pub fn clear_font_assets(&mut self) {
        if !self.font_assets.is_empty() {
            self.font_assets.clear();
            self.font_asset_gen = self.font_asset_gen.saturating_add(1);
        }
    }

    // ---- Pseudo box specs (`::before` / `::after`, `pseudo_box` synthesis) ----

    /// 设置按原始节点行号索引的伪元素规格（缺失尾部按默认 = 无伪盒补齐）。
    /// 立即用当前树 + `synthesize_pseudo_rows` 做完整校验（非法样式引用/标志/固有尺寸/
    /// 文本运行 id 返回结构化 [`V2AbiError::Pseudo`] 且不改状态）。`set_tree` 成功后清空；
    /// `apply_delta` 后按新节点数截断。
    pub fn set_pseudo_specs(&mut self, specs: &[OriginPseudoSpecs]) -> Result<(), V2AbiError> {
        if self.header.is_none() {
            return Err(V2AbiError::SessionNotReady);
        }
        let n = self.session.node_count();
        if specs.len() > n {
            return Err(V2AbiError::InvalidRecord {
                what: "pseudo_spec_count",
                value: usize_to_u32_saturating(specs.len()),
            });
        }
        let mut candidate = specs.to_vec();
        candidate.resize(n, OriginPseudoSpecs::default());
        let columns = self.session.columns();
        let mut rows = Vec::with_capacity(n);
        for row in 0..n {
            rows.push(PseudoInputRow {
                parent_index: columns.parent_index[row],
                style_id: columns.style_id[row],
                flags: columns.flags[row],
                text_run_id: columns.text_run_id[row],
                intrinsic_w: columns.intrinsic_w[row],
                intrinsic_h: columns.intrinsic_h[row],
                external_node_id: columns.external_node_id[row],
            });
        }
        synthesize_pseudo_rows(&rows, &candidate, self.session.style_count() as u32)
            .map_err(V2AbiError::Pseudo)?;
        let next = if candidate
            .iter()
            .all(|spec| spec.before.is_none() && spec.after.is_none())
        {
            Vec::new()
        } else {
            candidate
        };
        if next != self.pseudo_specs {
            self.pseudo_specs = next;
            self.pseudo_specs_epoch = self.pseudo_specs_epoch.saturating_add(1);
        }
        Ok(())
    }

    /// 清除伪元素规格（下次 relayout 输出行数回到原始节点数）。
    pub fn clear_pseudo_specs(&mut self) {
        if !self.pseudo_specs.is_empty() {
            self.pseudo_specs.clear();
            self.pseudo_specs_epoch = self.pseudo_specs_epoch.saturating_add(1);
        }
    }

    pub fn pseudo_specs(&self) -> &[OriginPseudoSpecs] {
        &self.pseudo_specs
    }

    /// 是否存在会生成伪行的伪元素规格。
    fn pseudo_active(&self) -> bool {
        self.pseudo_specs
            .iter()
            .any(|specs| specs.before.is_some() || specs.after.is_some())
    }

    // ---- clipShapes side table (typed style word 111 refs, 1-based) ----

    /// 设置 clipShapes 侧表（下标 0 → ref id 1，依此类推；ref id 0 表示无侧表行）。
    pub fn set_clip_shapes(&mut self, shapes: &[SymbolicClipShape]) -> Result<(), V2AbiError> {
        if shapes.len() >= V2_ABI_MAX_NODES {
            return Err(V2AbiError::CapacityExceeded {
                what: "clip_shapes",
                requested: shapes.len(),
                limit: V2_ABI_MAX_NODES,
            });
        }
        let mut map = BTreeMap::new();
        for (index, shape) in shapes.iter().enumerate() {
            map.insert((index + 1) as u32, shape.clone());
        }
        if map != self.clip_shapes {
            self.clip_shapes = map;
            self.clip_shapes_epoch = self.clip_shapes_epoch.saturating_add(1);
        }
        Ok(())
    }

    /// 以 1-based ref id 设置/覆盖单条 clipShape 侧表行。
    pub fn set_clip_shape(&mut self, ref_id: u32, shape: SymbolicClipShape) -> Result<(), V2AbiError> {
        if ref_id == 0 || ref_id == u32::MAX {
            return Err(V2AbiError::InvalidRecord {
                what: "clip_shape_ref",
                value: ref_id,
            });
        }
        if self.clip_shapes.get(&ref_id) != Some(&shape) {
            self.clip_shapes.insert(ref_id, shape);
            self.clip_shapes_epoch = self.clip_shapes_epoch.saturating_add(1);
        }
        Ok(())
    }

    pub fn clear_clip_shapes(&mut self) {
        if !self.clip_shapes.is_empty() {
            self.clip_shapes.clear();
            self.clip_shapes_epoch = self.clip_shapes_epoch.saturating_add(1);
        }
    }

    pub fn clip_shape_count(&self) -> usize {
        self.clip_shapes.len()
    }

    // ---- Layout side tables (grid/table/display overrides) ----

    /// 设置布局侧表（解析并校验 `air_layout_set_side_tables` word 流；空 slice 清空）。    /// 接受 UST1（magic `"UST1"`，按 StyleRecord v2 ref words 解析行）与 legacy AIRS
    /// （magic `"AIRS"`，按 style_id 键控）。UST1 流同时校验当前 StyleTable 的 128-word
    /// 步长与全部侧表 ref words 范围（越界即拒绝）。失败时保留原侧表不变（原子提交）。
    pub fn set_side_tables_words(&mut self, words: &[u32]) -> Result<(), V2AbiError> {
        let tables = parse_side_tables_words(words).map_err(|error| V2AbiError::InvalidRecord {
            what: "side_tables",
            value: error.code(),
        })?;
        tables
            .validate_ust1_refs(self.session.style_raw_words_flat())
            .map_err(|error| V2AbiError::InvalidRecord {
                what: "side_tables",
                value: error.code(),
            })?;
        if tables != self.side_tables {
            self.side_tables = tables;
            self.side_tables_gen = self.side_tables_gen.saturating_add(1);
        }
        Ok(())
    }

    /// 直接设置已解析的侧表（Rust 测试/内部复用）。
    pub(crate) fn set_side_tables(&mut self, tables: V2SideTables) {
        if tables != self.side_tables {
            self.side_tables = tables;
            self.side_tables_gen = self.side_tables_gen.saturating_add(1);
        }
    }

    pub fn clear_side_tables(&mut self) {
        if !self.side_tables.is_empty() {
            self.side_tables = V2SideTables::default();
            self.side_tables_gen = self.side_tables_gen.saturating_add(1);
        }
    }

    /// 当前侧表条目计数（legacy AIRS：style 记录数；UST1：12 张规范表行数之和）。
    pub fn side_table_count(&self) -> usize {
        self.side_tables.len()
    }

    pub(crate) fn side_tables(&self) -> &V2SideTables {
        &self.side_tables
    }

    // ---- M462 `hooks-v1` typed layout extras table ----

    /// M462 `hooks-v1`: install a decoded layout extras table (atomic; bumps
    /// `layout_extras_gen` only when the decoded content changes).
    #[cfg(feature = "hooks-v1")]
    pub fn set_layout_extras(&mut self, layout_extras: LayoutExtrasTable) {
        if layout_extras != self.layout_extras {
            self.layout_extras = layout_extras;
            self.layout_extras_gen = self.layout_extras_gen.saturating_add(1);
        }
    }

    /// M462 `hooks-v1`: clear the layout extras table (no-op when already empty).
    #[cfg(feature = "hooks-v1")]
    pub fn clear_layout_extras(&mut self) {
        if !self.layout_extras.is_empty() {
            self.layout_extras = LayoutExtrasTable::default();
            self.layout_extras_gen = self.layout_extras_gen.saturating_add(1);
        }
    }

    /// M462 `hooks-v1`: current layout extras table.
    #[cfg(feature = "hooks-v1")]
    pub fn layout_extras(&self) -> &LayoutExtrasTable {
        &self.layout_extras
    }

    // ---- Text run staging ----

    /// 暂存（upsert）一条文本运行：解码 UTF-8/UTF-16 字节并校验显式 advance/度量。
    pub fn stage_text_run(&mut self, run_id: u32, input: V2AbiTextRunInput) -> Result<(), V2AbiError> {
        self.check_text_run_range(run_id)?;
        let staged = stage_text_input(run_id, &input)?;
        self.commit_staged_text_run(run_id, staged)
    }

    /// 借用版暂存文本运行（M209 零拷贝路径）：字节与 advance 直接借用 arena 切片解码。
    fn stage_text_run_borrowed(
        &mut self,
        run_id: u32,
        input: &V2AbiTextRunInputRef<'_>,
    ) -> Result<(), V2AbiError> {
        self.check_text_run_range(run_id)?;
        let staged = stage_text_input_ref(run_id, input)?;
        self.commit_staged_text_run(run_id, staged)
    }

    fn check_text_run_range(&self, run_id: u32) -> Result<(), V2AbiError> {
        if run_id as usize >= V2_ABI_MAX_TEXT_RUNS {
            return Err(V2AbiError::CapacityExceeded {
                what: "text_run_id",
                requested: run_id as usize,
                limit: V2_ABI_MAX_TEXT_RUNS,
            });
        }
        if self.header.is_some() {
            let text_run_count = self.session.text_run_count();
            if run_id >= text_run_count {
                return Err(V2AbiError::TextRunOutOfRange {
                    run_id,
                    text_run_count,
                });
            }
        }
        Ok(())
    }

    fn commit_staged_text_run(
        &mut self,
        run_id: u32,
        staged: StagedTextRun,
    ) -> Result<(), V2AbiError> {
        let changed = self
            .text_runs
            .get(&run_id)
            .map_or(true, |previous| previous != &staged);
        self.text_runs.insert(run_id, staged);
        if changed {
            let gen = self.bump_text_run_gen();
            self.text_run_gens.insert(run_id, gen);
        }
        Ok(())
    }

    /// 移除暂存文本运行；返回是否确实移除。
    pub fn remove_text_run(&mut self, run_id: u32) -> bool {
        let removed = self.text_runs.remove(&run_id).is_some();
        if removed {
            self.text_run_gens.remove(&run_id);
        }
        removed
    }

    pub fn clear_text_runs(&mut self) {
        self.text_runs.clear();
        self.text_run_gens.clear();
    }

    /// 已暂存文本运行 id 列表（升序）。
    pub fn staged_text_run_ids(&self) -> Vec<u32> {
        self.text_runs.keys().copied().collect()
    }

    pub fn staged_text(&self, run_id: u32) -> Option<&str> {
        self.text_runs.get(&run_id).map(|run| run.text.as_str())
    }

    // ---- set_tree ----

    /// 全量建树：校验 Header（含 FULL flag 与计数匹配）→ 提交节点 9 列 + typed StyleTable
    /// （每条记录必须恰为 [`TYPED_STYLE_STRIDE_WORDS`] word）→ 清空旧输出。失败逐位不变。
    pub fn set_tree(
        &mut self,
        header: &V2AbiHeader,
        columns: V2OwnedTreeColumns,
        styles: Vec<Vec<u32>>,
    ) -> Result<V2AbiSetTreeReport, V2AbiError> {
        header.validate_full()?;
        if header.node_count as usize != columns.parent_index.len() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "node_count",
                header: header.node_count,
                actual: columns.parent_index.len(),
            });
        }
        if header.style_count as usize != styles.len() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "style_count",
                header: header.style_count,
                actual: styles.len(),
            });
        }
        for (style_id, words) in styles.iter().enumerate() {
            if words.len() != TYPED_STYLE_STRIDE_WORDS {
                return Err(V2AbiError::StyleRecordLength {
                    style_id: style_id as u32,
                    words: words.len(),
                    required: TYPED_STYLE_STRIDE_WORDS,
                });
            }
        }
        let generation = self.session.set_full_tree(V2SessionInput {
            columns,
            styles,
            text_run_count: header.text_run_count,
        })?;
        Ok(self.after_set_tree_commit(header, generation))
    }

    /// 全量建树（M209 零拷贝路径）：节点 9 列与扁平 StyleTable 直接从 arena 借用切片解析，
    /// 不构造 `V2OwnedTreeColumns` / `Vec<Vec<u32>>` 中间副本（会话自有状态在提交核心内一次
    /// 拷贝落盘）。语义与校验顺序同 [`Self::set_tree_flat_styles`]。
    fn set_tree_flat_styles_borrowed(
        &mut self,
        header: &V2AbiHeader,
        columns: V2TreeColumns<'_>,
        flat_style_words: &[u32],
    ) -> Result<V2AbiSetTreeReport, V2AbiError> {
        header.validate_full()?;
        if header.node_count as usize != columns.parent_index.len() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "node_count",
                header: header.node_count,
                actual: columns.parent_index.len(),
            });
        }
        let style_count = header.style_count as usize;
        let expected = style_count
            .checked_mul(TYPED_STYLE_STRIDE_WORDS)
            .ok_or(V2AbiError::CapacityExceeded {
                what: "header.style_count",
                requested: style_count,
                limit: V2_ABI_MAX_STYLES,
            })?;
        if flat_style_words.len() != expected {
            return Err(V2AbiError::StyleTableLengthMismatch {
                style_count,
                words: flat_style_words.len(),
            });
        }
        let generation =
            self.session
                .set_full_tree_flat(&columns, flat_style_words, header.text_run_count)?;
        Ok(self.after_set_tree_commit(header, generation))
    }

    fn after_set_tree_commit(
        &mut self,
        header: &V2AbiHeader,
        generation: u64,
    ) -> V2AbiSetTreeReport {
        self.header = Some(*header);
        self.clear_output_state();
        self.line_baseline = None;
        self.text_cache.clear_entries();
        self.text_cache_revision = self.text_cache_revision.saturating_add(1);
        if !self.pseudo_specs.is_empty() {
            self.pseudo_specs.clear();
            self.pseudo_specs_epoch = self.pseudo_specs_epoch.saturating_add(1);
        }
        self.pseudo_view = None;
        V2AbiSetTreeReport {
            session_generation: generation,
            node_count: self.session.node_count(),
            style_count: self.session.style_count(),
            text_run_count: self.session.text_run_count(),
        }
    }

    /// 全量建树（扁平 typed StyleTable 输入）：`flat_style_words.len()` 必须等于
    /// `header.style_count * TYPED_STYLE_STRIDE_WORDS`。
    pub fn set_tree_flat_styles(
        &mut self,
        header: &V2AbiHeader,
        columns: V2OwnedTreeColumns,
        flat_style_words: &[u32],
    ) -> Result<V2AbiSetTreeReport, V2AbiError> {
        let style_count = header.style_count as usize;
        let expected = style_count
            .checked_mul(TYPED_STYLE_STRIDE_WORDS)
            .ok_or(V2AbiError::CapacityExceeded {
                what: "header.style_count",
                requested: style_count,
                limit: V2_ABI_MAX_STYLES,
            })?;
        if flat_style_words.len() != expected {
            return Err(V2AbiError::StyleTableLengthMismatch {
                style_count,
                words: flat_style_words.len(),
            });
        }
        let styles: Vec<Vec<u32>> = flat_style_words
            .chunks_exact(TYPED_STYLE_STRIDE_WORDS)
            .map(|chunk| chunk.to_vec())
            .collect();
        self.set_tree(header, columns, styles)
    }

    // ---- apply_delta ----

    /// 应用节点/样式/文本增量（原子）：节点列与 style upsert 精确送入
    /// [`V2Session::apply_delta`]；文本运行 update/removal 先在候选上解码校验，全部通过后
    /// 与 session 同事务提交。成功后旧输出被清空（需重新 `relayout`）；失败逐位不变。
    pub fn apply_delta(&mut self, delta: V2AbiDelta) -> Result<V2AbiDeltaReport, V2AbiError> {
        if let Some(&style_id) = delta.style_deletes.first() {
            return Err(V2AbiError::StyleDeleteUnsupported { style_id });
        }
        for (style_id, words) in &delta.style_upserts {
            if words.len() != TYPED_STYLE_STRIDE_WORDS {
                return Err(V2AbiError::StyleRecordLength {
                    style_id: *style_id,
                    words: words.len(),
                    required: TYPED_STYLE_STRIDE_WORDS,
                });
            }
        }
        let next_text_run_count = delta.text_run_count.unwrap_or(self.session.text_run_count());
        let mut staged_updates: Vec<(u32, StagedTextRun)> =
            Vec::with_capacity(delta.text_run_updates.len());
        for (run_id, input) in &delta.text_run_updates {
            if *run_id >= next_text_run_count {
                return Err(V2AbiError::TextRunOutOfRange {
                    run_id: *run_id,
                    text_run_count: next_text_run_count,
                });
            }
            staged_updates.push((*run_id, stage_text_input(*run_id, input)?));
        }
        let generation = self.session.apply_delta(V2SessionDelta {
            replace_tree: delta.replace_tree,
            node_patches: delta.node_patches,
            append_rows: delta.append_rows,
            remove_rows: delta.remove_rows,
            style_updates: delta.style_upserts,
            text_run_count: delta.text_run_count,
        })?;
        Ok(self.after_delta_commit(generation, staged_updates, &delta.text_run_removals))
    }

    /// 借用版增量提交（M209 零拷贝路径）：节点列替换视图、style word 表与文本运行载荷
    /// 均直接借用 arena 切片，不构造中间 `Vec` 副本；校验顺序与原子性同 [`Self::apply_delta`]。
    fn apply_delta_borrowed(
        &mut self,
        delta: V2AbiDeltaBorrowed<'_>,
    ) -> Result<V2AbiDeltaReport, V2AbiError> {
        if let Some(&style_id) = delta.style_deletes.first() {
            return Err(V2AbiError::StyleDeleteUnsupported { style_id });
        }
        let expected_style_words = delta
            .style_update_ids
            .len()
            .checked_mul(TYPED_STYLE_STRIDE_WORDS);
        if expected_style_words != Some(delta.style_update_words.len()) {
            return Err(V2AbiError::StyleTableLengthMismatch {
                style_count: delta.style_update_ids.len(),
                words: delta.style_update_words.len(),
            });
        }
        let next_text_run_count = delta
            .text_run_count
            .unwrap_or(self.session.text_run_count());
        let mut staged_updates: Vec<(u32, StagedTextRun)> =
            Vec::with_capacity(delta.text_run_updates.len());
        for (run_id, input) in &delta.text_run_updates {
            if *run_id >= next_text_run_count {
                return Err(V2AbiError::TextRunOutOfRange {
                    run_id: *run_id,
                    text_run_count: next_text_run_count,
                });
            }
            staged_updates.push((*run_id, stage_text_input_ref(*run_id, input)?));
        }
        let generation = self.session.apply_delta_view(V2SessionDeltaView {
            replace_tree: delta.replace_tree,
            node_patches: &delta.node_patches,
            append_rows: &delta.append_rows,
            remove_rows: &delta.remove_rows,
            style_update_ids: delta.style_update_ids,
            style_update_words: delta.style_update_words,
            text_run_count: delta.text_run_count,
        })?;
        Ok(self.after_delta_commit(generation, staged_updates, delta.text_run_removals))
    }

    fn after_delta_commit(
        &mut self,
        generation: u64,
        staged_updates: Vec<(u32, StagedTextRun)>,
        text_run_removals: &[u32],
    ) -> V2AbiDeltaReport {
        for (run_id, staged) in staged_updates {
            let changed = self
                .text_runs
                .get(&run_id)
                .map_or(true, |previous| previous != &staged);
            self.text_runs.insert(run_id, staged);
            if changed {
                let gen = self.bump_text_run_gen();
                self.text_run_gens.insert(run_id, gen);
            }
        }
        for &run_id in text_run_removals {
            self.text_runs.remove(&run_id);
            self.text_run_gens.remove(&run_id);
        }
        if let Some(header) = self.header.as_mut() {
            header.node_count = usize_to_u32_saturating(self.session.node_count());
            header.style_count = usize_to_u32_saturating(self.session.style_count());
            header.text_run_count = self.session.text_run_count();
        }
        if self.pseudo_specs.len() > self.session.node_count() {
            self.pseudo_specs.truncate(self.session.node_count());
            self.pseudo_specs_epoch = self.pseudo_specs_epoch.saturating_add(1);
        }
        self.clear_output_state();
        V2AbiDeltaReport {
            session_generation: generation,
            node_count: self.session.node_count(),
            style_count: self.session.style_count(),
            text_run_count: self.session.text_run_count(),
        }
    }

    // ---- relayout ----

    /// 按 Header（viewport / root_font_size / font_asset_id / scroll / dpr + 当前计数）与
    /// 额外 dirty 行重排：
    /// 1. 校验 Header 与当前会话计数匹配；
    /// 2. 伪规格激活时复用/更新持久伪盒展开视图（不重建临时 `V2Session`）；
    /// 3. 逐 `HAS_TEXT` 行按 gen-keyed 缓存复用或物化 [`V2TextInput`]（缺 run / 缺 advance /
    ///    缺度量 → 结构化错误），并随缓存提供行盒度量与省略号 advance；
    /// 4. `V2Session::relayout_begin` 生成 touched 计划（绑定当前 session generation）；
    /// 5. 输出复用判定（M69 Stage 3）：完整输出 key 命中则跳过 driver 与输出组装（未变化行
    ///    逐字节保持）；仅输出侧输入（scroll / dpr / clipShapes 等）变化时复用缓存 driver
    ///    输出行跳过重排（如滚动只更新 sticky/clip）；否则 `V2LayoutDriver::run` 驱动引擎；
    /// 6. 组装富输出 SoA 行/行表 + 可用性数组，并与上次输出逐行比较实际变化行；
    /// 7. `V2Session::mark_relayout_complete` 推进 touched 行 `row_output_gen` 并清空 pending；
    /// 8. 整体提交输出状态与缓存统计（失败不提交统计）。
    pub fn relayout(
        &mut self,
        header: &V2AbiHeader,
        dirty_rows: &[u32],
    ) -> Result<V2AbiRelayoutReport, V2AbiError> {
        header.validate()?;
        if header.node_count as usize != self.session.node_count() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "node_count",
                header: header.node_count,
                actual: self.session.node_count(),
            });
        }
        if header.style_count as usize != self.session.style_count() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "style_count",
                header: header.style_count,
                actual: self.session.style_count(),
            });
        }
        if header.text_run_count != self.session.text_run_count() {
            return Err(V2AbiError::HeaderCountMismatch {
                field: "text_run_count",
                header: header.text_run_count,
                actual: self.session.text_run_count() as usize,
            });
        }
        // UST1 side tables address rows through StyleRecord ref words: a later
        // set_tree/apply_delta may have installed style records whose refs point past
        // the decoded UST1 tables. Fail closed before any output/cache mutation.
        self.side_tables
            .validate_ust1_refs(self.session.style_raw_words_flat())
            .map_err(|error| V2AbiError::InvalidRecord {
                what: "side_tables",
                value: error.code(),
            })?;

        let node_count = self.session.node_count();
        let pseudo_outcome = if self.pseudo_active() {
            Some(self.ensure_pseudo_view()?)
        } else {
            self.pseudo_view = None;
            None
        };
        let pseudo_active = self.pseudo_view.is_some();
        let effective_text_options = self.effective_text_options();

        let text_stats = {
            let layout_session = layout_session_ref(&self.pseudo_view, &self.session);
            let view_columns = layout_session.columns();
            match RowTextCache::sync(
                &mut self.text_cache,
                view_columns,
                &self.session,
                &self.text_runs,
                &self.text_run_gens,
                &self.font_assets,
                &self.side_tables,
                header,
                self.font_asset_gen,
                self.side_tables_gen,
                effective_text_options,
            ) {
                Ok(stats) => stats,
                Err(error) => {
                    self.text_cache_revision = self.text_cache_revision.saturating_add(1);
                    self.last_output_key = None;
                    self.driver_output_cache = None;
                    return Err(error);
                }
            }
        };
        if text_stats.rows_changed {
            self.text_cache_revision = self.text_cache_revision.saturating_add(1);
        }

        let plan = self.session.relayout_begin(
            dirty_rows,
            header.viewport_w,
            header.viewport_h,
            header.scroll_x,
            header.scroll_y,
        )?;
        let session_generation = self.session.session_generation();
        let touched_row_count = plan.touched_row_count;

        let viewport_bits = (header.viewport_w.to_bits(), header.viewport_h.to_bits());
        let scroll_bits = (header.scroll_x.to_bits(), header.scroll_y.to_bits());
        let driver_key = DriverReuseKey {
            session_generation,
            pseudo_active,
            pseudo_specs_epoch: self.pseudo_specs_epoch,
            viewport_bits,
            side_tables_gen: self.side_tables_gen,
            #[cfg(feature = "hooks-v1")]
            layout_extras_gen: self.layout_extras_gen,
            #[cfg(feature = "math-expr-v1")]
            math_expr_gen: crate::v2_layout_driver::math_expr_table_snapshot().generation(),
            font_asset_gen: self.font_asset_gen,
            text_cache_revision: self.text_cache_revision,
            root_font_size_bits: header.root_font_size.to_bits(),
            font_asset_id: header.font_asset_id,
        };
        let output_key = OutputReuseKey {
            session_generation,
            pseudo_active,
            pseudo_specs_epoch: self.pseudo_specs_epoch,
            side_tables_gen: self.side_tables_gen,
            #[cfg(feature = "hooks-v1")]
            layout_extras_gen: self.layout_extras_gen,
            #[cfg(feature = "math-expr-v1")]
            math_expr_gen: crate::v2_layout_driver::math_expr_table_snapshot().generation(),
            clip_shapes_epoch: self.clip_shapes_epoch,
            font_asset_gen: self.font_asset_gen,
            text_cache_revision: self.text_cache_revision,
            viewport_bits,
            scroll_bits,
            dpr_bits: header.dpr.to_bits(),
            root_font_size_bits: header.root_font_size.to_bits(),
            font_asset_id: header.font_asset_id,
        };

        let full_output_reuse = self.has_output
            && self.line_baseline.is_some()
            && self.last_output_key == Some(output_key);

        let mut built_output: Option<BuiltOutputTables> = None;
        let mut driver_output_reused = false;
        let mut report_stats = V2LayoutStats::default();
        let mut report_full = false;
        let mut new_driver_cache: Option<CachedDriverOutput> = None;

        if !full_output_reuse {
            let driver_reuse = self.has_output
                && self
                    .driver_output_cache
                    .as_ref()
                    .is_some_and(|cache| cache.key == driver_key);
            if driver_reuse {
                driver_output_reused = true;
                let cache = self
                    .driver_output_cache
                    .as_ref()
                    .expect("driver reuse requires cached driver output");
                let layout_session = layout_session_ref(&self.pseudo_view, &self.session);
                let view_columns = layout_session.columns();
                let (pseudo_meta, output_external) = pseudo_row_slices(&self.pseudo_view);
                built_output = Some(self.build_output_tables(
                    &cache.boxes,
                    &cache.lines,
                    &self.text_cache.line_metrics,
                    header,
                    view_columns,
                    layout_session.validated_tree(),
                    pseudo_meta,
                    output_external,
                    &self.text_cache.inputs,
                    &self.text_cache.ellipsis_advances,
                )?);
            } else {
                self.driver.set_side_tables(&self.side_tables);
                #[cfg(feature = "hooks-v1")]
                self.driver.set_layout_extras(&self.layout_extras);
                let layout_session = layout_session_ref(&self.pseudo_view, &self.session);
                let view_columns = layout_session.columns();
                let expanded_dirty: Vec<u32> = match &self.pseudo_view {
                    Some(state) => dirty_rows
                        .iter()
                        .map(|&row| {
                            state
                                .view
                                .base_to_expanded_row
                                .get(row as usize)
                                .copied()
                                .unwrap_or(0)
                        })
                        .collect(),
                    None => dirty_rows.to_vec(),
                };
                let request = V2LayoutRequest::new(header.viewport_w, header.viewport_h)
                    .with_dirty_rows(&expanded_dirty)
                    .with_text_inputs(&self.text_cache.inputs);
                let driver_out = self.driver.run(layout_session, &request)?;
                report_stats = driver_out.stats;
                report_full = driver_out.stats.full;
                let (pseudo_meta, output_external) = pseudo_row_slices(&self.pseudo_view);
                let built = self.build_output_tables(
                    &driver_out.boxes,
                    &driver_out.lines,
                    &self.text_cache.line_metrics,
                    header,
                    view_columns,
                    layout_session.validated_tree(),
                    pseudo_meta,
                    output_external,
                    &self.text_cache.inputs,
                    &self.text_cache.ellipsis_advances,
                )?;
                new_driver_cache = Some(CachedDriverOutput {
                    key: driver_key,
                    boxes: driver_out.boxes,
                    lines: driver_out.lines,
                });
                built_output = Some(built);
            }
        }

        #[cfg(feature = "sticky-v1")]
        let sticky_v1_disp = match &built_output {
            Some(built) => Some(
                crate::sticky_v1::solve_displacement_words(
                    &built.sticky_v1_inputs,
                    &built.sticky_v1_preorder_rows,
                    built.sticky_v1_output_rows,
                    None,
                )
                .map_err(V2AbiError::Sticky)?,
            ),
            None => None,
        };
        #[cfg(feature = "sticky-v1")]
        let sticky_v1_full_reuse_disp = if built_output.is_none() {
            Some(
                crate::sticky_v1::solve_displacement_words(
                    &self.sticky_v1.inputs,
                    &self.sticky_v1.preorder_rows,
                    self.sticky_v1.output_rows,
                    None,
                )
                .map_err(V2AbiError::Sticky)?,
            )
        } else {
            None
        };

        let bumped = self.session.mark_relayout_complete(&plan)?;

        let output_row_count;
        let changed_row_count;
        if let Some(built) = built_output {
            output_row_count = usize_to_u32_saturating(built.tables.rows.len());
            changed_row_count = usize_to_u32_saturating(built.changed_output_rows.len());
            self.tables = built.tables;
            self.margin_rows = built.margin_rows;
            self.clip_rows = built.clip_rows;
            self.transform_rows = built.transform_rows;
            self.scroll_rows = built.scroll_rows;
            self.sticky_words = built.sticky_words;
            #[cfg(feature = "sticky-v1")]
            {
                self.sticky_v1.inputs = built.sticky_v1_inputs;
                self.sticky_v1.preorder_rows = built.sticky_v1_preorder_rows;
                self.sticky_v1.output_rows = built.sticky_v1_output_rows;
                self.sticky_v1.overrides.clear();
                self.sticky_v1.disp_words = sticky_v1_disp.unwrap_or_default();
            }
            self.pseudo_words = built.pseudo_words;
            self.clip_words = built.clip_words;
            self.clip_entry_count = built.clip_entry_count;
            self.line_gen = built.line_gen;
            self.output_row_gen = built.output_row_gen;
            self.output_changed_rows = built.changed_output_rows;
            #[cfg(feature = "abi-v2")]
            {
                self.glyph_rows = built.glyph_rows;
                self.text_out = built.text_out;
            }
            self.line_baseline = Some(LineBaseline {
                ranges: built.line_ranges,
                lines: self.tables.lines.clone(),
                gens: self.line_gen.clone(),
                rows: self.tables.rows.clone(),
                output_gens: self.output_row_gen.clone(),
                sticky_rows: self.tables.sticky_rows.clone(),
                pseudo_rows: built.pseudo_rows,
                clip_words: self.clip_words.clone(),
                clip_ranges: built.clip_ranges,
            });
            if let Some(cache) = new_driver_cache {
                self.driver_output_cache = Some(cache);
            }
            self.last_output_key = Some(output_key);
            if driver_output_reused {
                self.cache_stats.driver_output_reuses =
                    self.cache_stats.driver_output_reuses.saturating_add(1);
            }
            self.cache_stats.output_rows_changed = self
                .cache_stats
                .output_rows_changed
                .saturating_add(u64::from(changed_row_count));
        } else {
            output_row_count = usize_to_u32_saturating(self.tables.rows.len());
            changed_row_count = 0;
            self.output_changed_rows.clear();
            self.last_output_key = Some(output_key);
            self.cache_stats.output_reuses = self.cache_stats.output_reuses.saturating_add(1);
            #[cfg(feature = "sticky-v1")]
            {
                self.sticky_v1.overrides.clear();
                self.sticky_v1.disp_words = sticky_v1_full_reuse_disp.unwrap_or_default();
            }
        }

        let line_count = usize_to_u32_saturating(self.tables.lines.len());
        self.touched_rows = plan.touched_rows_slice().to_vec();
        self.touched_ranges = plan.touched_subtree_ranges.clone();
        self.relayout_count = self.relayout_count.saturating_add(1);
        self.output_session_generation = session_generation;
        self.has_output = true;
        self.last_viewport = Some((header.viewport_w, header.viewport_h));
        self.last_scroll = Some((header.scroll_x, header.scroll_y));
        self.last_dpr = header.dpr;
        self.header = Some(*header);
        #[cfg(feature = "abi-v3")]
        {
            self.output_generation = self.output_generation.saturating_add(1);
            self.rebuild_tree_link_outputs();
        }

        if let Some(outcome) = pseudo_outcome {
            match outcome {
                PseudoViewOutcome::Reused => {
                    self.cache_stats.pseudo_view_reuses =
                        self.cache_stats.pseudo_view_reuses.saturating_add(1);
                }
                PseudoViewOutcome::ExpansionOnly => {
                    self.cache_stats.pseudo_view_rebuilds =
                        self.cache_stats.pseudo_view_rebuilds.saturating_add(1);
                }
                PseudoViewOutcome::UpdatedColumns => {
                    self.cache_stats.pseudo_view_rebuilds =
                        self.cache_stats.pseudo_view_rebuilds.saturating_add(1);
                    self.cache_stats.pseudo_view_column_updates =
                        self.cache_stats.pseudo_view_column_updates.saturating_add(1);
                }
                PseudoViewOutcome::SyncedStyles => {
                    self.cache_stats.pseudo_view_rebuilds =
                        self.cache_stats.pseudo_view_rebuilds.saturating_add(1);
                    self.cache_stats.pseudo_view_style_syncs =
                        self.cache_stats.pseudo_view_style_syncs.saturating_add(1);
                }
            }
        }
        self.cache_stats.text_rows_materialized = self
            .cache_stats
            .text_rows_materialized
            .saturating_add(u64::from(text_stats.materialized));
        self.cache_stats.text_rows_reused = self
            .cache_stats
            .text_rows_reused
            .saturating_add(u64::from(text_stats.reused));
        self.cache_stats.text_rows_memo_hits = self
            .cache_stats
            .text_rows_memo_hits
            .saturating_add(u64::from(text_stats.memo_hits));
        self.cache_stats.text_rows_memo_misses = self
            .cache_stats
            .text_rows_memo_misses
            .saturating_add(u64::from(text_stats.memo_misses));

        Ok(V2AbiRelayoutReport {
            session_generation,
            output_generation: self.relayout_count,
            node_count: usize_to_u32_saturating(node_count),
            line_count,
            touched_row_count,
            bumped_row_count: bumped,
            full: report_full,
            stats: report_stats,
            viewport_w: header.viewport_w,
            viewport_h: header.viewport_h,
            scroll_x: header.scroll_x,
            scroll_y: header.scroll_y,
            dpr: header.dpr,
            pseudo_view_reused: matches!(pseudo_outcome, Some(PseudoViewOutcome::Reused)),
            text_rows_materialized: text_stats.materialized,
            text_rows_reused: text_stats.reused,
            text_rows_memo_hits: text_stats.memo_hits,
            text_rows_memo_misses: text_stats.memo_misses,
            output_reused: full_output_reuse,
            driver_output_reused,
            output_changed_row_count: changed_row_count,
            output_reused_row_count: output_row_count.saturating_sub(changed_row_count),
        })
    }

    /// 确保持久伪盒展开视图与当前基础会话状态同步，并返回本次缓存结果。
    ///
    /// 复用 key =（基础会话 `session_generation`，`pseudo_specs_epoch`）：命中时整体复用
    /// 缓存 `V2Session`（不重算展开、不重建临时会话）；未命中时重算展开并优先原位更新：
    /// 基础样式表未变（`style_count` 与 `style_gen` 序列相同）时保留缓存会话已解码样式表，
    /// 仅以 [`V2Session::replace_columns_keep_styles`] 替换展开列；展开列与 `text_run_count`
    /// 也一致时只刷新元数据。样式表变化或首次构建才拷贝/解码样式并 `set_full_tree`。
    fn ensure_pseudo_view(&mut self) -> Result<PseudoViewOutcome, V2AbiError> {
        let base_generation = self.session.session_generation();
        let specs_epoch = self.pseudo_specs_epoch;
        if let Some(state) = &self.pseudo_view {
            if state.base_session_generation == base_generation
                && state.pseudo_specs_epoch == specs_epoch
            {
                return Ok(PseudoViewOutcome::Reused);
            }
        }

        let expansion = expand_pseudo_rows(&self.session, &self.pseudo_specs)?;
        let base_style_count = self.session.style_count();
        let base_style_gens: Vec<u64> = self.session.style_gen().to_vec();
        let base_text_run_count = self.session.text_run_count();
        let reusable_styles = match &self.pseudo_view {
            Some(state) => {
                state.base_style_count == base_style_count
                    && state.base_style_gens == base_style_gens
            }
            None => false,
        };

        if reusable_styles {
            let mut state = self
                .pseudo_view
                .take()
                .expect("reusable_styles requires cached view state");
            let columns_unchanged =
                columns_bit_equal(state.view.session.columns(), &expansion.columns)
                    && state.view.session.text_run_count() == base_text_run_count;
            let outcome = if columns_unchanged {
                PseudoViewOutcome::ExpansionOnly
            } else {
                state
                    .view
                    .session
                    .replace_columns_keep_styles(expansion.columns, base_text_run_count)?;
                PseudoViewOutcome::UpdatedColumns
            };
            state.view.pseudo_meta = expansion.pseudo_meta;
            state.view.output_external = expansion.output_external;
            state.view.expanded_to_base_row = expansion.expanded_to_base_row;
            state.view.base_to_expanded_row = expansion.base_to_expanded_row;
            state.base_session_generation = base_generation;
            state.pseudo_specs_epoch = specs_epoch;
            state.base_style_count = base_style_count;
            state.base_style_gens = base_style_gens;
            self.pseudo_view = Some(state);
            Ok(outcome)
        } else {
            let styles: Vec<Vec<u32>> = (0..base_style_count)
                .map(|style_id| {
                    self.session
                        .style_raw_words(style_id as u32)
                        .map(|words| words.to_vec())
                        .unwrap_or_default()
                })
                .collect();
            let mut session = V2Session::new();
            session.set_full_tree(V2SessionInput {
                columns: expansion.columns,
                styles,
                text_run_count: base_text_run_count,
            })?;
            self.pseudo_view = Some(PseudoViewState {
                base_session_generation: base_generation,
                pseudo_specs_epoch: specs_epoch,
                base_style_count,
                base_style_gens,
                view: ExpandedPseudoView {
                    session,
                    pseudo_meta: expansion.pseudo_meta,
                    output_external: expansion.output_external,
                    expanded_to_base_row: expansion.expanded_to_base_row,
                    base_to_expanded_row: expansion.base_to_expanded_row,
                },
            });
            Ok(PseudoViewOutcome::SyncedStyles)
        }
    }

    /// 便捷 relayout：以最近一次 Header 为基础替换 viewport / scroll / dpr（计数取当前会话值）。
    pub fn relayout_viewport(
        &mut self,
        dirty_rows: &[u32],
        viewport_w: f32,
        viewport_h: f32,
        scroll_x: f32,
        scroll_y: f32,
        dpr: f32,
    ) -> Result<V2AbiRelayoutReport, V2AbiError> {
        let mut header = match self.header {
            Some(header) => header,
            None => return Err(V2AbiError::SessionNotReady),
        };
        header.viewport_w = viewport_w;
        header.viewport_h = viewport_h;
        header.scroll_x = scroll_x;
        header.scroll_y = scroll_y;
        header.dpr = dpr;
        header.node_count = usize_to_u32_saturating(self.session.node_count());
        header.style_count = usize_to_u32_saturating(self.session.style_count());
        header.text_run_count = self.session.text_run_count();
        self.relayout(&header, dirty_rows)
    }

    /// M205 `abi-v2`: build `LayoutGlyphRow` rows + the `text_out` UTF-8 buffer
    /// from the final line rows and materialized per-row text inputs. `text_out`
    /// is the concatenation of each `HAS_TEXT` row's visual text in node_row
    /// order; glyph rows are emitted in line order (node_row asc, line_index
    /// asc) and cluster order within each line. The virtual ellipsis slot has
    /// `code_point = U+2026`, `flags` bit1, and an empty byte range at the kept
    /// prefix end.
    ///
    /// M271: `line_justify_extra` / `line_soft_hyphen` are aligned with `lines`
    /// (filled from `V2DriverLineRow`). On a justified line every U+0020 cluster
    /// gets `justify_extra` (f32 bits in `reserved0`, `x` expanded, `advance`
    /// unexpanded); on a soft-hyphen line the trailing U+00AD slot emits the
    /// U+002D hyphen replacement glyph with `V2_ABI_GLYPH_FLAG_SOFT_HYPHEN`.
    #[cfg(feature = "abi-v2")]
    fn build_glyph_output(
        &self,
        lines: &[RichLineRow],
        line_justify_extra: &[f32],
        line_soft_hyphen: &[Option<f32>],
        text_inputs: &[Option<V2TextInput>],
        columns: &V2OwnedTreeColumns,
        ellipsis_advances: &[Option<f32>],
        header: &V2AbiHeader,
    ) -> (Vec<LayoutGlyphRow>, Vec<u8>) {
        let n = columns.parent_index.len();
        let zero_words = [0u32; TYPED_STYLE_STRIDE_WORDS];
        let pipeline_on = self.text_options & V2_TEXT_OPT_RUST_PIPELINE != 0;
        let mut text_out: Vec<u8> = Vec::new();
        let mut row_infos: Vec<Option<RowGlyphInfo>> = Vec::with_capacity(n);
        for row in 0..n {
            let mut info: Option<RowGlyphInfo> = None;
            if columns.flags[row] & V2NodeFlags::HAS_TEXT != 0 {
                if let Some(Some(input)) = text_inputs.get(row) {
                    let chars: Vec<char> = input.text.chars().collect();
                    if !chars.is_empty() && input.advances.len() == chars.len() {
                        let base = text_out.len();
                        text_out.extend_from_slice(input.text.as_bytes());
                        let mut byte_offsets = Vec::with_capacity(chars.len() + 1);
                        let mut offset = usize_to_u32_saturating(base);
                        byte_offsets.push(offset);
                        for &ch in &chars {
                            offset = offset.saturating_add(ch.len_utf8() as u32);
                            byte_offsets.push(offset);
                        }
                        let style_id = columns.style_id[row];
                        let words = self.session.style_raw_words(style_id).unwrap_or(&zero_words);
                        let preserve_spaces = white_space_mode_from_code(
                            words[TYPED_STYLE_WORD_WHITE_SPACE],
                        )
                        .preserves_spaces();
                        let boundaries = cluster_boundaries(&chars);
                        let tail = spacing_tail_mask(&chars, preserve_spaces);
                        let run_id = columns.text_run_id[row];
                        let staged = self.text_runs.get(&run_id);
                        let asset_id = staged
                            .and_then(|staged| staged.font_asset_id)
                            .unwrap_or(header.font_asset_id);
                        let font_size = match staged {
                            Some(staged) => resolve_run_font_size(staged, header, words),
                            None => header.root_font_size,
                        };
                        let tabular = pipeline_on
                            && self
                                .side_tables
                                .tabular_numeric_for_words(style_id, words);
                        info = Some(RowGlyphInfo {
                            chars,
                            advances: input.advances.clone(),
                            byte_offsets,
                            boundaries,
                            tail,
                            asset_id,
                            font_size,
                            tabular,
                        });
                    }
                }
            }
            row_infos.push(info);
        }

        let mut glyphs: Vec<LayoutGlyphRow> = Vec::new();
        for (line_slot, line) in lines.iter().enumerate() {
            let node_row = line.node_row as usize;
            if node_row >= n {
                continue;
            }
            let Some(info) = row_infos[node_row].as_ref() else {
                continue;
            };
            let char_count = info.chars.len();
            let start = line.start_char as usize;
            let mut end = line.end_char as usize;
            if start >= char_count {
                continue;
            }
            if end > char_count {
                end = char_count;
            }
            if end <= start {
                continue;
            }
            let ellipsis = line.flags & V2_ABI_LINE_FLAG_ELLIPSIS != 0;
            let source_end = if ellipsis {
                end.saturating_sub(1).max(start)
            } else {
                end
            };
            let justify_extra = line_justify_extra
                .get(line_slot)
                .copied()
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or(0.0);
            let soft_hyphen_advance = if ellipsis {
                None
            } else {
                line_soft_hyphen
                    .get(line_slot)
                    .copied()
                    .flatten()
                    .filter(|advance| advance.is_finite() && *advance >= 0.0)
            };
            let mut pen = line.x;
            let mut cluster_index = 0u32;
            if start < source_end && info.boundaries.len() >= 2 {
                for pair in info.boundaries.windows(2) {
                    let b0 = pair[0];
                    let b1 = pair[1];
                    if b1 <= start || b0 >= source_end {
                        continue;
                    }
                    let cs = b0.max(start);
                    let ce = b1.min(source_end);
                    if cs >= ce {
                        continue;
                    }
                    // U+00AD is Unicode GCB Control → always a single-scalar cluster.
                    let soft_hyphen_slot = soft_hyphen_advance.is_some()
                        && ce == source_end
                        && cs + 1 == ce
                        && info.chars.get(cs).copied() == Some('\u{ad}');
                    let mut space_extra = 0.0f32;
                    let glyph = if soft_hyphen_slot {
                        let mut glyph = glyph_row_for_cluster(
                            self, info, line, cs, ce, pen, cluster_index, false, 0.0, 0.0,
                        );
                        glyph.code_point = 0x2d;
                        glyph.advance = soft_hyphen_advance.unwrap_or(0.0);
                        glyph.flags = V2_ABI_GLYPH_FLAG_SOFT_HYPHEN;
                        glyph.face_slot = 0;
                        if info.asset_id != V2_ABI_FONT_ASSET_NONE {
                            if let Some(chain) = self.font_assets.get(&info.asset_id) {
                                if let Ok(face) = chain.resolve_face_index(0x2d, info.font_size) {
                                    glyph.face_slot = usize_to_u32_saturating(face);
                                    if face > 0 {
                                        glyph.flags |= V2_ABI_GLYPH_FLAG_FALLBACK_FACE;
                                    }
                                }
                            }
                        }
                        glyph
                    } else {
                        if justify_extra > 0.0
                            && ce == cs + 1
                            && info.chars.get(cs).copied() == Some(' ')
                        {
                            space_extra = justify_extra;
                        }
                        glyph_row_for_cluster(
                            self, info, line, cs, ce, pen, cluster_index, false, 0.0, space_extra,
                        )
                    };
                    let advance = if glyph.advance.is_finite() {
                        glyph.advance
                    } else {
                        0.0
                    };
                    pen += advance + space_extra;
                    glyphs.push(glyph);
                    cluster_index = cluster_index.saturating_add(1);
                }
            }
            if ellipsis {
                let advance = ellipsis_advances
                    .get(node_row)
                    .copied()
                    .flatten()
                    .unwrap_or(0.0);
                let glyph = glyph_row_for_cluster(
                    self,
                    info,
                    line,
                    source_end,
                    source_end.saturating_add(1).min(char_count),
                    pen,
                    cluster_index,
                    true,
                    advance,
                    0.0,
                );
                glyphs.push(glyph);
            }
        }
        (glyphs, text_out)
    }

    #[allow(clippy::too_many_arguments)]
    fn build_output_tables(
        &self,
        driver_boxes: &[V2DriverBoxRow],
        driver_lines: &[V2DriverLineRow],
        row_line_metrics: &[Option<(f32, f32)>],
        header: &V2AbiHeader,
        columns: &V2OwnedTreeColumns,
        tree: &V2ValidatedTree,
        pseudo_meta: &[PseudoRowMeta],
        output_external: &[u32],
        text_inputs: &[Option<V2TextInput>],
        ellipsis_advances: &[Option<f32>],
    ) -> Result<BuiltOutputTables, V2AbiError> {
        let n = columns.parent_index.len();
        let pseudo_active = !pseudo_meta.is_empty();
        if pseudo_active && (pseudo_meta.len() != n || output_external.len() != n) {
            return Err(V2AbiError::OutputShapeMismatch {
                expected: n,
                actual: pseudo_meta.len().max(output_external.len()),
            });
        }
        if driver_boxes.len() != n {
            return Err(V2AbiError::OutputShapeMismatch {
                expected: n,
                actual: driver_boxes.len(),
            });
        }
        let zero_words = [0u32; TYPED_STYLE_STRIDE_WORDS];

        // 前序位置映射（父先于子；行号 → 树序），用于 paint_order_key 低 32 位。
        let mut preorder_position = vec![0u32; n];
        for (position, &row) in tree.preorder().iter().enumerate() {
            let row_index = row as usize;
            if row_index >= n {
                return Err(V2AbiError::OutputShapeMismatch {
                    expected: n,
                    actual: row_index,
                });
            }
            preorder_position[row_index] = usize_to_u32_saturating(position);
        }

        let mut box_rows: Vec<&V2DriverBoxRow> = Vec::with_capacity(n);
        for (row, box_row) in driver_boxes.iter().enumerate() {
            if box_row.row as usize != row {
                return Err(V2AbiError::OutputShapeMismatch {
                    expected: row,
                    actual: box_row.row as usize,
                });
            }
            box_rows.push(box_row);
        }

        let mut has_box = vec![false; n];
        let mut border_rects = vec![[0.0f32; 4]; n];
        let mut content_rects = vec![[0.0f32; 4]; n];
        let mut is_fixed = vec![false; n];
        let mut clips_overflow = vec![false; n];
        let mut padding_boxes: Vec<Option<[f32; 4]>> = vec![None; n];
        let mut margin_rows: Vec<Option<[f32; 4]>> = vec![None; n];
        let mut transform_rows: Vec<Option<[f32; 6]>> = vec![None; n];
        let mut transform_pct_flags_by_row = vec![0u32; n];
        let mut z_indices = vec![0i32; n];
        let mut node_flags_by_row = vec![0u32; n];

        for row in 0..n {
            let style_id = columns.style_id[row];
            let words = self.session.style_raw_words(style_id).unwrap_or(&zero_words);
            let box_row = box_rows[row];
            let node_flags = columns.flags[row];
            node_flags_by_row[row] = node_flags;
            let rect_ok = box_row.box_flags & V2_DRIVER_BOX_FLAG_RECT != 0;
            has_box[row] = rect_ok;
            if rect_ok {
                border_rects[row] =
                    sanitize_rect([box_row.x, box_row.y, box_row.w, box_row.h]);
            }
            if box_row.box_flags & V2_DRIVER_BOX_FLAG_CONTENT != 0 {
                content_rects[row] = sanitize_rect([
                    box_row.content_x,
                    box_row.content_y,
                    box_row.content_w,
                    box_row.content_h,
                ]);
            }
            is_fixed[row] = node_is_fixed(node_flags, words);
            z_indices[row] = z_index_from_words(words);
            transform_rows[row] = if words[TYPED_STYLE_WORD_TRANSFORM_REF] == 0 {
                Some(IDENTITY_TRANSFORM)
            } else {
                None
            };
            let side_transform_flags = self
                .side_tables
                .transform_pct_flags_for_words(style_id, words);
            transform_pct_flags_by_row[row] =
                effective_transform_pct_flags_with_fallback(words, side_transform_flags)
                    & V2_ABI_TRANSFORM_PCT_MASK;
            if rect_ok {
                let margin_top = definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_TOP_UNIT,
                    TYPED_STYLE_WORD_MARGIN_TOP_VALUE,
                );
                let margin_right = definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT,
                    TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE,
                );
                let margin_bottom = definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT,
                    TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE,
                );
                let margin_left = definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
                    TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
                );
                if let (Some(top), Some(right), Some(bottom), Some(left)) =
                    (margin_top, margin_right, margin_bottom, margin_left)
                {
                    let border = border_rects[row];
                    margin_rows[row] = Some(sanitize_rect([
                        border[0] - left,
                        border[1] - top,
                        border[2] + left + right,
                        border[3] + top + bottom,
                    ]));
                }
                let overflow_word = words[TYPED_STYLE_WORD_OVERFLOW];
                let overflow_x = words[TYPED_STYLE_WORD_OVERFLOW_X];
                let overflow_y = words[TYPED_STYLE_WORD_OVERFLOW_Y];
                let effective_x = if overflow_x != 0 { overflow_x } else { overflow_word };
                let effective_y = if overflow_y != 0 { overflow_y } else { overflow_word };
                // overflow 枚举：0 未设置 / 1 visible 视为不裁剪；2 hidden / 3 scroll / 4 auto / 5 clip 裁剪。
                let non_visible = |code: u32| code != 0 && code != 1;
                clips_overflow[row] = non_visible(effective_x) || non_visible(effective_y);
                let border_top = definite_px(
                    words,
                    TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT,
                    TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE,
                );
                let border_right = definite_px(
                    words,
                    TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT,
                    TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE,
                );
                let border_bottom = definite_px(
                    words,
                    TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT,
                    TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE,
                );
                let border_left = definite_px(
                    words,
                    TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT,
                    TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE,
                );
                if let (Some(top), Some(right), Some(bottom), Some(left)) =
                    (border_top, border_right, border_bottom, border_left)
                {
                    let border = border_rects[row];
                    padding_boxes[row] = Some(sanitize_rect([
                        border[0] + left,
                        border[1] + top,
                        border[2] - left - right,
                        border[3] - top - bottom,
                    ]));
                }
            }
        }

        // clip_rect 求解：视口 + 祖先 overflow padding-box 交集；fixed 逃逸祖先裁剪
        // （仅受视口约束），与前序顺序迭代（父先于子，无递归）。
        let viewport_rect = sanitize_rect([0.0, 0.0, header.viewport_w, header.viewport_h]);
        let mut incoming: Vec<Option<[f32; 4]>> = vec![None; n];
        let mut clip_rows: Vec<Option<[f32; 4]>> = vec![None; n];
        let mut clip_flags = vec![0u32; n];
        for &preorder_row in tree.preorder() {
            let row = preorder_row as usize;
            if row >= n {
                continue;
            }
            if !has_box[row] {
                incoming[row] = None;
                clip_rows[row] = None;
                continue;
            }
            let parent = columns.parent_index[row];
            let incoming_rect: Option<[f32; 4]> = if parent < 0 || is_fixed[row] {
                Some(viewport_rect)
            } else {
                let parent_row = parent as usize;
                match incoming[parent_row] {
                    None => None,
                    Some(parent_incoming) => {
                        if clips_overflow[parent_row] {
                            match padding_boxes[parent_row] {
                                Some(padding) => {
                                    Some(intersect_rects(parent_incoming, padding))
                                }
                                None => None,
                            }
                        } else {
                            Some(parent_incoming)
                        }
                    }
                }
            };
            incoming[row] = incoming_rect;
            match incoming_rect {
                Some(incoming_value) => {
                    let clip = compute_clip_rect(
                        border_rects[row],
                        Some(incoming_value),
                        is_fixed[row],
                        viewport_rect,
                    );
                    let sanitized_border = intersect_rects(border_rects[row], border_rects[row]);
                    let mut flags = 0u32;
                    if is_fixed[row] {
                        flags |= V2_ABI_FLAG_FIXED_CLIP_ESCAPED;
                    }
                    if clip != sanitized_border {
                        flags |= V2_ABI_FLAG_CLIPPED;
                    }
                    clip_flags[row] = flags;
                    clip_rows[row] = Some(clip);
                }
                None => {
                    clip_rows[row] = None;
                }
            }
        }

        // scroll_w/h：padding box 为基准、叠加后代 border box 溢出（fixed 后代逃逸祖先
        // 滚动区不计入；沿用旧 JS 引擎公式：溢出侧加 padding，否则取 padding-box 宽/高）。
        let preorder_rows: Vec<u32> = tree.preorder().to_vec();
        let mut child_max_right = vec![f32::NEG_INFINITY; n];
        let mut child_max_bottom = vec![f32::NEG_INFINITY; n];
        for &row_u32 in preorder_rows.iter().rev() {
            let row = row_u32 as usize;
            if row >= n || !has_box[row] {
                continue;
            }
            let border = border_rects[row];
            let mut right = border[0] + border[2];
            let mut bottom = border[1] + border[3];
            if child_max_right[row] > right {
                right = child_max_right[row];
            }
            if child_max_bottom[row] > bottom {
                bottom = child_max_bottom[row];
            }
            if is_fixed[row] {
                continue;
            }
            let parent = columns.parent_index[row];
            if parent >= 0 {
                let parent_row = parent as usize;
                if parent_row < n && has_box[parent_row] {
                    if right > child_max_right[parent_row] {
                        child_max_right[parent_row] = right;
                    }
                    if bottom > child_max_bottom[parent_row] {
                        child_max_bottom[parent_row] = bottom;
                    }
                }
            }
        }
        let mut scroll_rows: Vec<Option<[f32; 2]>> = vec![None; n];
        for row in 0..n {
            if !has_box[row] {
                continue;
            }
            let Some(pb) = padding_boxes[row] else {
                continue;
            };
            let style_id = columns.style_id[row];
            let words = self.session.style_raw_words(style_id).unwrap_or(&zero_words);
            let pad_right = definite_px(
                words,
                TYPED_STYLE_WORD_PADDING_RIGHT_UNIT,
                TYPED_STYLE_WORD_PADDING_RIGHT_VALUE,
            )
            .unwrap_or(0.0);
            let pad_bottom = definite_px(
                words,
                TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT,
                TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE,
            )
            .unwrap_or(0.0);
            let pb_w = finite_non_negative(pb[2]);
            let pb_h = finite_non_negative(pb[3]);
            let pb_right = pb[0] + pb_w;
            let pb_bottom = pb[1] + pb_h;
            let child_r = child_max_right[row];
            let scroll_w = if child_r.is_finite() && child_r > pb_right {
                (child_r - pb[0] + finite_non_negative(pad_right)).max(pb_w)
            } else {
                pb_w
            };
            let child_b = child_max_bottom[row];
            let scroll_h = if child_b.is_finite() && child_b > pb_bottom {
                (child_b - pb[1] + finite_non_negative(pad_bottom)).max(pb_h)
            } else {
                pb_h
            };
            scroll_rows[row] = Some([
                finite_non_negative(scroll_w),
                finite_non_negative(scroll_h),
            ]);
        }

        // resolved clip 几何表（clipShapes side table + 真实 border box；§3.3.2）：
        // `clip_resolved` 列 = 紧凑表下标；未引用/未注册/求解失败/None 形状保持哨兵。
        let mut clip_resolved_rows = vec![V2_ABI_CLIP_RESOLVED_NONE; n];
        let mut clip_words: Vec<u32> = Vec::new();
        let mut clip_ranges: Vec<(u32, u32)> = vec![(0, 0); n];
        let mut clip_entry_count = 0usize;
        for row in 0..n {
            if !has_box[row] {
                continue;
            }
            let words = self
                .session
                .style_raw_words(columns.style_id[row])
                .unwrap_or(&zero_words);
            let clip_ref = words[TYPED_STYLE_WORD_CLIP_SHAPE_REF];
            if clip_ref == 0 {
                continue;
            }
            if let Some(shape) = self.clip_shapes.get(&clip_ref) {
                let border = border_rects[row];
                let rect = ClipRect::new(border[0], border[1], border[2], border[3]);
                if let Some(resolved) = resolve_clip_shape_for_box(shape, rect) {
                    if !matches!(resolved, ResolvedClipShape::None) {
                        clip_resolved_rows[row] = clip_entry_count as u32;
                        let start = clip_words.len();
                        append_clip_record(&mut clip_words, row as u32, &resolved);
                        let end = clip_words.len();
                        clip_ranges[row] = (
                            usize_to_u32_saturating(start),
                            usize_to_u32_saturating(end - start),
                        );
                        clip_entry_count += 1;
                    }
                }
            }
        }

        // sticky 求解（`layout::positioning::solve_sticky_tree`）：输入按 `v2_tree` 前序
        // 构造（父先于子且子树连续），解按输出行号回映射；无 sticky 节点时跳过。
        let preorder_len = preorder_rows.len();
        let mut preorder_index = vec![0u32; n];
        for (pre_idx, &row) in preorder_rows.iter().enumerate() {
            let row_index = row as usize;
            if row_index < n {
                preorder_index[row_index] = pre_idx as u32;
            }
        }
        let sticky_viewport = StickyRect::new(
            0.0,
            0.0,
            finite_non_negative(header.viewport_w),
            finite_non_negative(header.viewport_h),
        );
        let scroll_offset = StickyOffset::new(header.scroll_x, header.scroll_y);
        let mut sticky_inputs: Vec<StickyTreeInput> = Vec::with_capacity(preorder_len);
        let mut any_sticky = false;
        for &row_u32 in &preorder_rows {
            let row = row_u32 as usize;
            let node_flags = columns.flags[row];
            let words = self
                .session
                .style_raw_words(columns.style_id[row])
                .unwrap_or(&zero_words);
            let is_sticky = node_is_sticky(node_flags, words);
            if is_sticky {
                any_sticky = true;
            }
            let parent_row = columns.parent_index[row];
            let parent_pre = if parent_row >= 0 && (parent_row as usize) < n {
                Some(preorder_index[parent_row as usize] as usize)
            } else {
                None
            };
            let border = if has_box[row] {
                StickyRect::new(
                    border_rects[row][0],
                    border_rects[row][1],
                    border_rects[row][2],
                    border_rects[row][3],
                )
            } else {
                StickyRect::new(0.0, 0.0, 0.0, 0.0)
            };
            let margins = StickyEdges {
                top: definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_TOP_UNIT,
                    TYPED_STYLE_WORD_MARGIN_TOP_VALUE,
                )
                .unwrap_or(0.0),
                right: definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT,
                    TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE,
                )
                .unwrap_or(0.0),
                bottom: definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT,
                    TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE,
                )
                .unwrap_or(0.0),
                left: definite_px(
                    words,
                    TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
                    TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
                )
                .unwrap_or(0.0),
            };
            let mut cb_rect = sticky_viewport;
            let mut cursor = parent_row;
            while cursor >= 0 {
                let parent_index = cursor as usize;
                if parent_index >= n {
                    break;
                }
                if has_box[parent_index] {
                    cb_rect = StickyRect::new(
                        content_rects[parent_index][0],
                        content_rects[parent_index][1],
                        content_rects[parent_index][2],
                        content_rects[parent_index][3],
                    );
                    break;
                }
                cursor = columns.parent_index[parent_index];
            }
            let insets = StickyInsets {
                top: sticky_inset_px(words, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_WORD_TOP_VALUE),
                right: sticky_inset_px(
                    words,
                    TYPED_STYLE_WORD_RIGHT_UNIT,
                    TYPED_STYLE_WORD_RIGHT_VALUE,
                ),
                bottom: sticky_inset_px(
                    words,
                    TYPED_STYLE_WORD_BOTTOM_UNIT,
                    TYPED_STYLE_WORD_BOTTOM_VALUE,
                ),
                left: sticky_inset_px(
                    words,
                    TYPED_STYLE_WORD_LEFT_UNIT,
                    TYPED_STYLE_WORD_LEFT_VALUE,
                ),
            };
            sticky_inputs.push(StickyTreeInput {
                parent_index: parent_pre,
                border_box: border,
                margins,
                containing_block: cb_rect,
                scrollport: sticky_viewport,
                scroll_offset,
                is_sticky,
                insets,
            });
        }
        let mut row_sticky_solution: Option<StickyTreeSolution> = None;
        if any_sticky {
            let pre_solution = solve_sticky_tree(&sticky_inputs).map_err(V2AbiError::Sticky)?;
            let mut sticky_rows: Vec<StickyOutputRow> = Vec::with_capacity(pre_solution.sticky_rows.len());
            let mut sticky_index_rows = vec![V2_ABI_STICKY_INDEX_NONE; n];
            let mut node_margin_boxes = vec![StickyRect::new(0.0, 0.0, 0.0, 0.0); n];
            for (pre_idx, &row_u32) in preorder_rows.iter().enumerate() {
                let row = row_u32 as usize;
                node_margin_boxes[row] = pre_solution.node_margin_boxes[pre_idx];
                let slot_pre = pre_solution.sticky_index[pre_idx];
                if slot_pre >= 0 {
                    let mut sticky_row = pre_solution.sticky_rows[slot_pre as usize];
                    sticky_row.node_index = row as u32;
                    let end_pre = sticky_row.subtree_end as usize;
                    sticky_row.subtree_end = if end_pre > pre_idx && end_pre <= preorder_rows.len() {
                        preorder_rows[end_pre - 1].saturating_add(1)
                    } else {
                        (row as u32).saturating_add(1)
                    };
                    let slot_row = sticky_rows.len() as i32;
                    sticky_rows.push(sticky_row);
                    sticky_index_rows[row] = slot_row;
                }
            }
            row_sticky_solution = Some(StickyTreeSolution {
                sticky_rows,
                sticky_index: sticky_index_rows,
                node_margin_boxes,
            });
        }

        // 行表：先按行计数与前缀和，再按 driver 行序（行号升序、行内 line_index 升序）填充。
        let mut line_counts = vec![0u32; n];
        for line in driver_lines {
            let row = line.row as usize;
            if row >= n {
                return Err(V2AbiError::OutputShapeMismatch {
                    expected: n,
                    actual: row,
                });
            }
            line_counts[row] = line_counts[row].saturating_add(1);
        }
        let mut line_starts = vec![0u32; n];
        let mut total_lines: u32 = 0;
        for row in 0..n {
            line_starts[row] = total_lines;
            total_lines = total_lines.saturating_add(line_counts[row]);
        }
        let empty_line = RichLineRow {
            node_row: 0,
            line_index: 0,
            start_char: 0,
            end_char: 0,
            x: 0.0,
            y: 0.0,
            w: 0.0,
            h: 0.0,
            baseline_y: 0.0,
            flags: 0,
        };
        let mut lines: Vec<RichLineRow> = vec![empty_line; total_lines as usize];
        let mut line_justify_extra: Vec<f32> = vec![0.0; total_lines as usize];
        let mut line_soft_hyphen: Vec<Option<f32>> = vec![None; total_lines as usize];
        let mut fill_cursors = line_starts.clone();
        for line in driver_lines {
            let row = line.row as usize;
            let slot = fill_cursors[row] as usize;
            if slot >= lines.len() {
                return Err(V2AbiError::OutputShapeMismatch {
                    expected: lines.len(),
                    actual: slot,
                });
            }
            fill_cursors[row] = fill_cursors[row].saturating_add(1);
            let baseline = finite_bounded(line.baseline_y, 0.0);
            let (line_ascent, line_height) = match row_line_metrics.get(row).and_then(|m| *m) {
                Some((ascent, height)) => (finite_non_negative(ascent), finite_non_negative(height)),
                None => (0.0, 0.0),
            };
            let mut flags = 0u32;
            if line.line_index == 0 {
                flags |= V2_ABI_LINE_FLAG_FIRST;
            }
            if line.line_index.saturating_add(1) >= line_counts[row] {
                flags |= V2_ABI_LINE_FLAG_LAST;
            }
            let justify_extra = if line.justify_extra.is_finite() && line.justify_extra > 0.0 {
                line.justify_extra
            } else {
                0.0
            };
            if justify_extra > 0.0 {
                flags |= V2_ABI_LINE_FLAG_JUSTIFY;
                line_justify_extra[slot] = justify_extra;
            }
            let soft_hyphen = line
                .soft_hyphen
                .filter(|advance| advance.is_finite() && *advance >= 0.0);
            if let Some(advance) = soft_hyphen {
                flags |= V2_ABI_LINE_FLAG_SOFT_HYPHEN;
                line_soft_hyphen[slot] = Some(advance);
            }
            lines[slot] = RichLineRow {
                node_row: line.row,
                line_index: line.line_index,
                start_char: usize_to_u32_saturating(line.start),
                end_char: usize_to_u32_saturating(line.end),
                x: finite_bounded(line.x, 0.0),
                y: finite_bounded(baseline - line_ascent, 0.0),
                w: finite_bounded(line.width, 0.0).max(0.0),
                h: line_height,
                baseline_y: baseline,
                flags,
            };
        }

        // text-overflow: ellipsis（CSS Text 3 §5.2 / 旧 JS 引擎同口径）：单行 nowrap/pre
        // 文本行在 clipping 父盒里溢出、样式链声明 ellipsis、且省略号 advance 可实测时，
        // 按扩展字素簇（UAX #29）取最长可容纳源前缀 + `…`，把盒宽与末行宽截到父内容宽，
        // 并置节点/行省略号标志。字素簇边界保证组合记号 / VS / ZWJ 序列 / RI 对不被切半。
        let mut ellipsis_applied = vec![false; n];
        for row in 0..n {
            if !has_box[row] || line_counts[row] != 1 {
                continue;
            }
            if node_flags_by_row[row] & V2NodeFlags::HAS_TEXT == 0 {
                continue;
            }
            let Some(input) = text_inputs.get(row).and_then(|slot| slot.as_ref()) else {
                continue;
            };
            let Some(ellipsis_advance) = ellipsis_advances.get(row).copied().flatten() else {
                continue;
            };
            if !ellipsis_advance.is_finite() || ellipsis_advance < 0.0 {
                continue;
            }
            let white_space_code = {
                let words = self
                    .session
                    .style_raw_words(columns.style_id[row])
                    .unwrap_or(&zero_words);
                words[TYPED_STYLE_WORD_WHITE_SPACE]
            };
            let white_space = TYPED_STYLE_WHITE_SPACE_KEYWORDS
                .get(white_space_code as usize)
                .copied()
                .unwrap_or("");
            if white_space != "nowrap" && white_space != "pre" {
                continue;
            }
            // `text-overflow` from the nearest style in the ancestry chain (same walk as
            // the previous JS engine snapshot chain).
            let mut overflow_ellipsis = false;
            let mut found_overflow = false;
            let mut cursor = Some(row);
            while let Some(node_row) = cursor {
                let style_id = columns.style_id[node_row];
                let words = self
                    .session
                    .style_raw_words(style_id)
                    .unwrap_or(&zero_words);
                let side_overflow = self
                    .side_tables
                    .text_overflow_for_words(style_id, words);
                if let Some(mode) =
                    effective_text_overflow_with_fallback(words, side_overflow)
                {
                    overflow_ellipsis = mode == "ellipsis";
                    found_overflow = true;
                    break;
                }
                let parent = columns.parent_index[node_row];
                cursor = if parent >= 0 { Some(parent as usize) } else { None };
            }
            if !found_overflow || !overflow_ellipsis {
                continue;
            }
            let parent = columns.parent_index[row];
            if parent < 0 {
                continue;
            }
            let parent_row = parent as usize;
            if parent_row >= n || !has_box[parent_row] || !clips_overflow[parent_row] {
                continue;
            }
            let budget = content_rects[parent_row][2];
            if !budget.is_finite() || budget < 0.0 {
                continue;
            }
            if border_rects[row][2] <= budget + 1e-3 {
                continue;
            }
            let chars: Vec<char> = input.text.chars().collect();
            if chars.is_empty() || input.advances.len() != chars.len() {
                continue;
            }
            // Truncate only at extended grapheme cluster boundaries (UAX #29, same
            // segmentation as the shared JS `grapheme-break.mjs` helper): combining
            // marks, variation selectors, ZWJ emoji sequences, regional indicator
            // pairs and Hangul/Indic clusters are never cut in half. `best` is the
            // scalar count of the kept source prefix (always a cluster boundary, and
            // the final cluster is always dropped so the ellipsis replaces content).
            let boundaries = cluster_boundaries(&chars);
            let cluster_count = boundaries.len().saturating_sub(1);
            let mut best: Option<usize> = if ellipsis_advance <= budget + 1e-3 {
                Some(0)
            } else {
                None
            };
            let mut prefix = 0.0f32;
            for cluster_index in 0..cluster_count.saturating_sub(1) {
                let start = boundaries[cluster_index];
                let end = boundaries[cluster_index + 1];
                let mut cluster_width = 0.0f32;
                for advance in &input.advances[start..end] {
                    cluster_width += finite_non_negative(*advance);
                }
                if prefix + cluster_width + ellipsis_advance <= budget + 1e-3 {
                    prefix += cluster_width;
                    best = Some(end);
                } else {
                    break;
                }
            }
            let Some(kept) = best else { continue; };
            ellipsis_applied[row] = true;
            let slot = line_starts[row] as usize;
            if let Some(line) = lines.get_mut(slot) {
                line.w = finite_non_negative(budget);
                // Line box contract: `[start_char, end_char)` is the kept source prefix
                // plus one reserved trailing slot (`end_char - 1`) for the rendered
                // U+2026 ellipsis. The reserved slot does not consume a source scalar;
                // consumers render `source[start_char..end_char - 1] + "…"` (the kept
                // prefix may be empty, in which case `end_char - start_char == 1`).
                line.end_char = line
                    .start_char
                    .saturating_add(kept as u32)
                    .saturating_add(1);
                line.flags |= V2_ABI_LINE_FLAG_ELLIPSIS;
            }
            border_rects[row][2] = finite_non_negative(budget);
            content_rects[row][2] = finite_non_negative(budget);
        }

        let mut rows: Vec<RichOutputRow> = Vec::with_capacity(n);
        for row in 0..n {
            let box_row = box_rows[row];
            let node_flags = node_flags_by_row[row];
            let mut flags_out = clip_flags[row];
            if node_flags & V2NodeFlags::DISPLAY_NONE != 0 {
                flags_out |= V2_ABI_FLAG_DISPLAY_NONE;
            }
            if is_fixed[row] {
                flags_out |= V2_ABI_FLAG_FIXED;
            }
            let kind_bits = V2NodeFlags::pseudo_kind(node_flags);
            if kind_bits != 0 {
                flags_out |= V2_ABI_FLAG_PSEUDO;
                if kind_bits & V2NodeFlags::PSEUDO_BEFORE != 0 {
                    flags_out |= V2_ABI_FLAG_PSEUDO_BEFORE;
                }
                if kind_bits & V2NodeFlags::PSEUDO_AFTER != 0 {
                    flags_out |= V2_ABI_FLAG_PSEUDO_AFTER;
                }
            }
            if node_flags & V2NodeFlags::TRANSFORM_CB != 0 {
                flags_out |= V2_ABI_FLAG_TRANSFORM_CB;
            }
            if line_counts[row] > 0 {
                flags_out |= V2_ABI_FLAG_HAS_BASELINE;
            }
            if ellipsis_applied[row] {
                flags_out |= V2_ABI_FLAG_ELLIPSIS;
            }
            let transform_pct_flags = transform_pct_flags_by_row[row];
            if transform_pct_flags != 0 {
                flags_out |= V2_ABI_FLAG_PCT_TRANSFORM;
            }
            let external_node_id = if pseudo_active {
                output_external[row]
            } else {
                box_row.external_node_id
            };
            let scroll_size = scroll_rows[row].unwrap_or([0.0, 0.0]);
            rows.push(RichOutputRow {
                paint_order_key: paint_order_key(z_indices[row], preorder_position[row]),
                rect_border: border_rects[row],
                rect_content: content_rects[row],
                rect_margin: margin_rows[row].unwrap_or([0.0; 4]),
                clip_rect: clip_rows[row].unwrap_or([0.0; 4]),
                transform_resolved: transform_rows[row].unwrap_or(IDENTITY_TRANSFORM),
                baseline_y: finite_bounded(box_row.baseline_y, 0.0),
                line_start: line_starts[row],
                line_count: line_counts[row],
                scroll_w: scroll_size[0],
                scroll_h: scroll_size[1],
                flags_out,
                sticky_index: V2_ABI_STICKY_INDEX_NONE,
                transform_pct_flags,
                clip_resolved: clip_resolved_rows[row],
                external_node_id,
            });
        }

        // 行盒代次：首次输出有行的节点记 1；后续 relayout（含跨 delta）仅当该行行盒切片
        // 逐字段变化时 +1（对比上一次成功 relayout 的基线）。
        let line_ranges: Vec<(u32, u32)> = (0..n)
            .map(|row| (line_starts[row], line_counts[row]))
            .collect();
        let mut line_gen = vec![0u64; n];
        match &self.line_baseline {
            Some(baseline) => {
                for row in 0..n {
                    let new_slice = line_slice(&lines, line_ranges[row]);
                    let previous_gen = baseline.gens.get(row).copied().unwrap_or(0);
                    let old_slice = baseline
                        .ranges
                        .get(row)
                        .map(|&range| line_slice(&baseline.lines, range))
                        .unwrap_or(&[]);
                    line_gen[row] = if !line_slices_bit_equal(old_slice, new_slice) {
                        previous_gen.saturating_add(1).max(1)
                    } else {
                        previous_gen
                    };
                }
            }
            None => {
                for row in 0..n {
                    line_gen[row] = if line_counts[row] > 0 { 1 } else { 0 };
                }
            }
        }

        #[cfg(feature = "abi-v2")]
        let (glyph_rows, text_out) = if self.text_options & V2_TEXT_OPT_EMIT_GLYPHS != 0 {
            self.build_glyph_output(
                &lines,
                &line_justify_extra,
                &line_soft_hyphen,
                text_inputs,
                columns,
                ellipsis_advances,
                header,
            )
        } else {
            (Vec::new(), Vec::new())
        };

        let mut tables = RichOutputTables {
            rows,
            lines,
            sticky_rows: Vec::new(),
        };
        if let Some(solution) = &row_sticky_solution {
            apply_sticky_rows(&mut tables, solution)?;
            for row in 0..n {
                if solution.sticky_index[row] >= 0 {
                    let margin_box = solution.node_margin_boxes[row];
                    margin_rows[row] = Some(sanitize_rect([
                        margin_box.x,
                        margin_box.y,
                        margin_box.w,
                        margin_box.h,
                    ]));
                    tables.rows[row].rect_margin = margin_rows[row].unwrap_or([0.0; 4]);
                } else {
                    tables.rows[row].rect_margin = margin_rows[row].unwrap_or([0.0; 4]);
                }
            }
        }
        let sticky_words = pack_sticky_row_words(&tables.sticky_rows);
        #[cfg(feature = "sticky-v1")]
        let (sticky_v1_inputs, sticky_v1_preorder_rows) = if any_sticky {
            (sticky_inputs, preorder_rows.clone())
        } else {
            (Vec::new(), Vec::new())
        };
        let pseudo_rows_meta: Vec<PseudoRowMeta> = (0..n)
            .map(|row| {
                if pseudo_active {
                    pseudo_meta[row]
                } else {
                    PseudoRowMeta {
                        node_row: row as u32,
                        origin_row: row as u32,
                        pseudo_kind: PSEUDO_KIND_NONE,
                    }
                }
            })
            .collect();
        let pseudo_words = pack_pseudo_row_words(&pseudo_rows_meta);

        // 实际输出变化行（M69 Stage 3）：对比上一次成功输出的 `RichOutputRow` 字节、行盒切片
        // 字节、sticky 紧凑行、伪盒元数据与 clip 记录；首次输出全部行变化。untouched 行保持
        // 原代次且不计入 `changed_output_rows`（与输入/布局脏行 `touched_rows` 独立）。
        let mut output_row_gen = vec![0u64; n];
        let mut changed_output_rows: Vec<u32> = Vec::new();
        match &self.line_baseline {
            Some(baseline) => {
                for row in 0..n {
                    let previous_gen = baseline.output_gens.get(row).copied().unwrap_or(0);
                    let new_row = &tables.rows[row];
                    let row_changed = match baseline.rows.get(row) {
                        Some(old_row) => old_row.to_le_bytes() != new_row.to_le_bytes(),
                        None => true,
                    };
                    let lines_changed = !line_slices_bit_equal(
                        baseline
                            .ranges
                            .get(row)
                            .map(|&range| line_slice(&baseline.lines, range))
                            .unwrap_or(&[]),
                        line_slice(&tables.lines, line_ranges[row]),
                    );
                    let sticky_changed = if new_row.sticky_index >= 0 {
                        let slot = new_row.sticky_index as usize;
                        baseline.sticky_rows.get(slot) != tables.sticky_rows.get(slot)
                    } else {
                        false
                    };
                    let pseudo_changed =
                        baseline.pseudo_rows.get(row) != Some(&pseudo_rows_meta[row]);
                    let clip_changed = word_slice(
                        &baseline.clip_words,
                        baseline.clip_ranges.get(row).copied().unwrap_or((0, 0)),
                    ) != word_slice(&clip_words, clip_ranges[row]);
                    let changed = row_changed
                        || lines_changed
                        || sticky_changed
                        || pseudo_changed
                        || clip_changed;
                    if changed {
                        output_row_gen[row] = previous_gen.saturating_add(1).max(1);
                        changed_output_rows.push(row as u32);
                    } else {
                        output_row_gen[row] = previous_gen;
                    }
                }
            }
            None => {
                for row in 0..n {
                    output_row_gen[row] = 1;
                    changed_output_rows.push(row as u32);
                }
            }
        }

        Ok(BuiltOutputTables {
            tables,
            margin_rows,
            clip_rows,
            transform_rows,
            scroll_rows,
            line_ranges,
            line_gen,
            output_row_gen,
            changed_output_rows,
            pseudo_rows: pseudo_rows_meta,
            sticky_words,
            pseudo_words,
            clip_words,
            clip_ranges,
            clip_entry_count,
            #[cfg(feature = "sticky-v1")]
            sticky_v1_inputs,
            #[cfg(feature = "sticky-v1")]
            sticky_v1_preorder_rows,
            #[cfg(feature = "sticky-v1")]
            sticky_v1_output_rows: n,
            #[cfg(feature = "abi-v2")]
            glyph_rows,
            #[cfg(feature = "abi-v2")]
            text_out,
        })
    }

    // ---- Output accessors ----

    pub fn output_rows(&self) -> &[RichOutputRow] {
        &self.tables.rows
    }

    pub fn output_row(&self, row: u32) -> Option<&RichOutputRow> {
        self.tables.rows.get(row as usize)
    }

    pub fn output_lines(&self) -> &[RichLineRow] {
        &self.tables.lines
    }

    /// sticky 表行数（仅 sticky 节点；无 sticky 时为 0）。
    pub fn sticky_row_count(&self) -> u32 {
        usize_to_u32_saturating(self.tables.sticky_rows.len())
    }

    /// M423 `sticky-v1`: packed displacement table words (4 words = 16 B per
    /// output row; `[node_row u32, dx f32, dy f32, flags u32]`; one row per
    /// output row of the last successful relayout). Empty when no output yet.
    #[cfg(feature = "sticky-v1")]
    pub fn sticky_disp_words(&self) -> &[u32] {
        &self.sticky_v1.disp_words
    }

    /// M423 `sticky-v1`: displacement table row count (equals the output row
    /// count of the last successful relayout; 0 when no output yet).
    #[cfg(feature = "sticky-v1")]
    pub fn sticky_disp_row_count(&self) -> u32 {
        usize_to_u32_saturating(self.sticky_v1.disp_words.len() / crate::sticky_v1::STICKY_DISP_STRIDE_WORDS)
    }

    /// M423 `sticky-v1`: output row count the displacement table was solved for.
    #[cfg(feature = "sticky-v1")]
    pub fn sticky_disp_output_rows(&self) -> usize {
        self.sticky_v1.output_rows
    }

    /// M423 `sticky-v1`: invalidate the displacement table and per-row
    /// overrides (called at the entry of every mutating handle export; the
    /// retained per-relayout sticky input snapshot is kept so a same-output
    /// `relayout` reuse can re-solve it, while `set_tree` / `apply_delta` /
    /// `set_text_options` clear the whole state through
    /// [`V2AbiSession::clear_output_state`]).
    #[cfg(feature = "sticky-v1")]
    pub fn clear_sticky_v1_displacements(&mut self) {
        self.sticky_v1.invalidate_displacements();
    }

    /// M423 `sticky-v1`: stage per-output-row scroll/viewport rows and re-solve
    /// the displacement table without reflowing, mutating layout outputs or
    /// bumping `relayout_count` / `output_generation`.
    ///
    /// `words` is the raw little-endian u32 word stream (`row_count * 8`
    /// words, stride 8: `[node_row, scroll_x f32, scroll_y f32, view_x f32,
    /// view_y f32, view_w f32, view_h f32, flags u32]`). An empty slice clears
    /// the overrides and re-solves with the header scroll/viewport. Validation
    /// failures return [`V2AbiError::InvalidRecord`] and leave the previous
    /// overrides and displacement table untouched (atomic keep-old).
    #[cfg(feature = "sticky-v1")]
    pub fn set_sticky_scroll(&mut self, words: &[u32]) -> Result<(), V2AbiError> {
        if words.is_empty() {
            return self
                .sticky_v1
                .clear_overrides_and_solve()
                .map_err(V2AbiError::Sticky);
        }
        let rows = crate::sticky_v1::decode_sticky_scroll_rows(words, self.sticky_v1.output_rows)
            .map_err(|error| V2AbiError::InvalidRecord {
                what: error.what,
                value: error.value,
            })?;
        self.sticky_v1
            .set_overrides_and_solve(rows)
            .map_err(V2AbiError::Sticky)
    }

    /// 节点行表小端字节（32 B 头 + `rows * 136 B`，magic `R2RO`）。
    pub fn output_bytes(&self) -> Vec<u8> {
        self.tables.to_le_bytes()
    }

    /// 行表小端字节（32 B 头 + `lines * 40 B`，magic `R2RL`）。
    pub fn lines_bytes(&self) -> Vec<u8> {
        self.tables.lines_to_le_bytes()
    }

    /// 最近一次成功 relayout 的 touched 行号（前序顺序，无重复）。
    pub fn touched_rows(&self) -> &[u32] {
        &self.touched_rows
    }

    /// 最近一次成功 relayout 的 touched 前序半开区间（升序、不重叠、相邻合并）。
    pub fn touched_ranges(&self) -> &[(u32, u32)] {
        &self.touched_ranges
    }

    /// touched 行号小端 u32 字节（步长 [`V2_ABI_TOUCHED_ROW_STRIDE_BYTES`]）。
    pub fn touched_rows_le_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.touched_rows.len() * V2_ABI_TOUCHED_ROW_STRIDE_BYTES);
        for &row in &self.touched_rows {
            out.extend_from_slice(&row.to_le_bytes());
        }
        out
    }

    /// touched 区间小端 u32 对字节（`[start, end]`，步长 [`V2_ABI_TOUCHED_RANGE_STRIDE_BYTES`]）。
    pub fn touched_ranges_le_bytes(&self) -> Vec<u8> {
        let mut out =
            Vec::with_capacity(self.touched_ranges.len() * V2_ABI_TOUCHED_RANGE_STRIDE_BYTES);
        for &(start, end) in &self.touched_ranges {
            out.extend_from_slice(&start.to_le_bytes());
            out.extend_from_slice(&end.to_le_bytes());
        }
        out
    }

    /// 每行输出代次（来自 [`V2Session::row_output_gen`]，touched 行每个成功 relayout +1）。
    pub fn row_output_gen(&self) -> &[u64] {
        self.session.row_output_gen()
    }

    /// 每行**实际输出**代次（M69 Stage 3）：仅当该行输出字节（`RichOutputRow` / 行盒切片）相对
    /// 上一次成功输出实际变化时 +1，首次输出为 1；与布局/输入脏行 `row_output_gen()` 独立。
    pub fn output_row_gen(&self) -> &[u64] {
        &self.output_row_gen
    }

    /// 最近一次成功 relayout 相对上一次输出实际变化的行号（前序行号升序；首次输出为全部行；
    /// 整次输出复用时为空）。与 `touched_rows()`（布局/输入脏行）独立。
    pub fn changed_output_rows(&self) -> &[u32] {
        &self.output_changed_rows
    }

    /// 每行行盒代次（行盒表切片变化时 +1；首次输出有行的节点为 1）。
    pub fn line_gen(&self) -> &[u64] {
        &self.line_gen
    }

    /// 逐行 margin box；仅当该行有盒且四边 margin 均为 px/未设置（非 auto）时 `Some`。
    pub fn margin_rect(&self, row: u32) -> Option<[f32; 4]> {
        self.margin_rows.get(row as usize).copied().flatten()
    }

    /// 逐行 clip rect；祖先链任一 overflow clip 盒无法确定性求解时 `None`；
    /// 无盒行（`display:none`）为 `None`。
    pub fn clip_rect(&self, row: u32) -> Option<[f32; 4]> {
        self.clip_rows.get(row as usize).copied().flatten()
    }

    /// 逐行本地 transform 矩阵；`TRANSFORM_REF == 0` 为单位矩阵，非 0 pending Phase C 为 `None`。
    pub fn transform_resolved(&self, row: u32) -> Option<[f32; 6]> {
        self.transform_rows.get(row as usize).copied().flatten()
    }

    /// 逐行 `(z_index, 前序树序)` 排序键；relayout 成功后始终可用。
    pub fn paint_order_key_of(&self, row: u32) -> Option<u64> {
        self.output_row(row).map(|row| row.paint_order_key)
    }

    /// scroll 宽高：`Some([scroll_w, scroll_h])` 当该行有盒且 padding box 可确定
    /// （border 宽度全为 px/未设置）；无盒行或 border 含非确定性宽度时 `None`。
    pub fn scroll_size(&self, row: u32) -> Option<[f32; 2]> {
        self.scroll_rows.get(row as usize).copied().flatten()
    }

    /// sticky 表行号：该行是 sticky 节点时返回紧凑 sticky 表下标，否则 `None`。
    pub fn sticky_index(&self, row: u32) -> Option<i32> {
        let slot = self.output_row(row)?.sticky_index;
        (slot >= 0).then_some(slot)
    }

    /// M247 `abi-v3`: rebuild the session-owned `LAYOUT_TREE_LINKS` node rows
    /// (12 u32 = 48 B each, render node row layout) and `LAYOUT_CHILDREN` CSR
    /// from the base session columns + validated tree CSR and the output
    /// `rect_border`. Cleared (unbuildable; publish fails closed) whenever the
    /// output row count differs from the base node count (pseudo-expanded rows).
    #[cfg(feature = "abi-v3")]
    fn rebuild_tree_link_outputs(&mut self) {
        let n = self.session.node_count();
        if self.tables.rows.len() != n
            || self.session.validated_tree().child_offset().len() != n + 1
        {
            self.tree_links_words.clear();
            self.children_csr_words.clear();
            return;
        }
        let columns = self.session.columns();
        let tree = self.session.validated_tree();
        let child_offset = tree.child_offset();
        let mut links = Vec::with_capacity(n * V2_ABI_TREE_LINK_STRIDE_WORDS);
        for row in 0..n {
            let out = &self.tables.rows[row];
            let child_start = child_offset[row];
            let child_count = child_offset[row + 1].saturating_sub(child_start);
            let has_rect = out.flags_out & V2_ABI_FLAG_DISPLAY_NONE == 0;
            links.push(columns.parent_index[row] as u32);
            links.push(child_start);
            links.push(child_count);
            links.push(columns.external_node_id[row]);
            links.push(columns.style_id[row]);
            links.push(columns.text_run_id[row]);
            links.push(u32::from(columns.flags[row] & V2NodeFlags::HAS_TEXT != 0));
            links.push(u32::from(has_rect));
            if has_rect {
                links.push(f32_word(out.rect_border[0]));
                links.push(f32_word(out.rect_border[1]));
                links.push(f32_word(out.rect_border[2]));
                links.push(f32_word(out.rect_border[3]));
            } else {
                links.extend_from_slice(&[0, 0, 0, 0]);
            }
        }
        self.tree_links_words = links;
        self.children_csr_words = tree.child_index().to_vec();
    }

    /// resolved clip 几何表下标：该行有已求解 `clip-path` 形状时返回表下标，否则 `None`。
    pub fn clip_resolved(&self, row: u32) -> Option<u32> {
        let slot = self.output_row(row)?.clip_resolved;
        (slot != V2_ABI_CLIP_RESOLVED_NONE).then_some(slot)
    }

    /// sticky 表 LE word 流（16 word = 64 B/行；`len == sticky_row_count * 16`）。
    pub fn sticky_row_words(&self) -> &[u32] {
        &self.sticky_words
    }

    /// sticky 表小端字节副本（每行 [`V2_ABI_STICKY_STRIDE_BYTES`] 字节，行数 =
    /// `sticky_row_count`；字节序列与 `air_layout_sticky_ptr` 暴露的线性内存一致）。
    pub fn sticky_row_bytes(&self) -> Vec<u8> {
        words_to_le_bytes(&self.sticky_words)
    }

    /// resolved clip 几何表 word 流（little-endian 字节数 = `words.len() * 4`）。
    pub fn clip_table_words(&self) -> &[u32] {
        &self.clip_words
    }

    /// resolved clip 几何表行数（可变长记录个数）。
    pub fn clip_entry_count(&self) -> usize {
        self.clip_entry_count
    }

    /// 伪盒元数据表 LE word 流（3 word = 12 B/行；每输出行一行）。
    pub fn pseudo_row_words(&self) -> &[u32] {
        &self.pseudo_words
    }

    /// 伪盒元数据表小端字节副本（每输出行一行，[`V2_ABI_PSEUDO_STRIDE_BYTES`] 字节；
    /// 字节序列与 `air_layout_pseudo_ptr` 暴露的线性内存一致）。
    pub fn pseudo_row_bytes(&self) -> Vec<u8> {
        words_to_le_bytes(&self.pseudo_words)
    }

    /// 输出行伪盒种类（0 = 真实节点、1 = `::before`、2 = `::after`）。
    pub fn pseudo_kind_of(&self, row: u32) -> Option<u32> {
        let index =
            row as usize * V2_ABI_PSEUDO_STRIDE_WORDS + V2_ABI_PSEUDO_OFF_PSEUDO_KIND / 4;
        self.pseudo_words.get(index).copied()
    }

    /// 输出行来源原始节点行号（真实行为自身；伪行为来源节点原始行号）。
    pub fn origin_row_of(&self, row: u32) -> Option<u32> {
        let index =
            row as usize * V2_ABI_PSEUDO_STRIDE_WORDS + V2_ABI_PSEUDO_OFF_ORIGIN_ROW / 4;
        self.pseudo_words.get(index).copied()
    }

    /// 输出列可用性摘要。
    pub fn output_availability(&self) -> V2AbiOutputAvailability {
        let row_count = self.tables.rows.len();
        let margin_available = self.margin_rows.iter().filter(|slot| slot.is_some()).count();
        let clip_available = self.clip_rows.iter().filter(|slot| slot.is_some()).count();
        let transform_available = self.transform_rows.iter().filter(|slot| slot.is_some()).count();
        let scroll_available = self.scroll_rows.iter().filter(|slot| slot.is_some()).count();
        V2AbiOutputAvailability {
            has_output: self.has_output,
            rect_border_from_driver: self.has_output,
            rect_content_from_driver: self.has_output,
            baseline_y_from_driver: self.has_output,
            lines_from_driver: self.has_output,
            external_node_id_from_driver: self.has_output,
            paint_order_key_computed: self.has_output,
            margin_rect_available_rows: usize_to_u32_saturating(margin_available),
            margin_rect_unavailable_rows: usize_to_u32_saturating(
                row_count.saturating_sub(margin_available),
            ),
            clip_rect_available_rows: usize_to_u32_saturating(clip_available),
            clip_rect_unavailable_rows: usize_to_u32_saturating(
                row_count.saturating_sub(clip_available),
            ),
            transform_available_rows: usize_to_u32_saturating(transform_available),
            transform_unavailable_rows: usize_to_u32_saturating(
                row_count.saturating_sub(transform_available),
            ),
            sticky_table_pending: false,
            scroll_w_h_pending: false,
            scroll_size_available_rows: usize_to_u32_saturating(scroll_available),
            scroll_size_unavailable_rows: usize_to_u32_saturating(
                row_count.saturating_sub(scroll_available),
            ),
            clip_resolved_pending: false,
            ellipsis_flag_pending: false,
        }
    }
}

// ---------------------------------------------------------------------------
// FNV-1a 64 摘要辅助
// ---------------------------------------------------------------------------

const FNV1A64_INIT: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A64_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv_update(hash: &mut u64, bytes: &[u8]) {
    for &byte in bytes {
        *hash ^= u64::from(byte);
        *hash = hash.wrapping_mul(FNV1A64_PRIME);
    }
}

fn hash_u32(hash: &mut u64, value: u32) {
    fnv_update(hash, &value.to_le_bytes());
}

fn hash_u64(hash: &mut u64, value: u64) {
    fnv_update(hash, &value.to_le_bytes());
}

fn hash_opt_f32(hash: &mut u64, value: Option<f32>) {
    match value {
        None => hash_u32(hash, 0),
        Some(value) => {
            hash_u32(hash, 1);
            hash_u32(hash, value.to_bits());
        }
    }
}

fn hash_shape_length(hash: &mut u64, length: ShapeLength) {
    match length {
        ShapeLength::Px(value) => {
            hash_u32(hash, 0);
            hash_u32(hash, value.to_bits());
        }
        ShapeLength::Percent(value) => {
            hash_u32(hash, 1);
            hash_u32(hash, value.to_bits());
        }
    }
}

fn hash_shape_radius(hash: &mut u64, radius: ShapeRadius) {
    match radius {
        ShapeRadius::Length(length) => {
            hash_u32(hash, 0);
            hash_shape_length(hash, length);
        }
        ShapeRadius::ClosestSide => hash_u32(hash, 1),
        ShapeRadius::FarthestSide => hash_u32(hash, 2),
        ShapeRadius::ClosestCorner => hash_u32(hash, 3),
        ShapeRadius::FarthestCorner => hash_u32(hash, 4),
    }
}

fn hash_position_keyword(hash: &mut u64, keyword: PositionKeyword) {
    let code = match keyword {
        PositionKeyword::Left => 0,
        PositionKeyword::Center => 1,
        PositionKeyword::Right => 2,
        PositionKeyword::Top => 3,
        PositionKeyword::Bottom => 4,
    };
    hash_u32(hash, code);
}

fn hash_position_component(hash: &mut u64, component: PositionComponent) {
    match component {
        PositionComponent::Keyword(keyword) => {
            hash_u32(hash, 0);
            hash_position_keyword(hash, keyword);
        }
        PositionComponent::LengthPct(length) => {
            hash_u32(hash, 1);
            hash_shape_length(hash, length);
        }
        PositionComponent::EdgeOffset { keyword, offset } => {
            hash_u32(hash, 2);
            hash_position_keyword(hash, keyword);
            hash_shape_length(hash, offset);
        }
    }
}

fn hash_shape_radii4(hash: &mut u64, radii: &ShapeRadii4) {
    hash_shape_length(hash, radii.top_left);
    hash_shape_length(hash, radii.top_right);
    hash_shape_length(hash, radii.bottom_right);
    hash_shape_length(hash, radii.bottom_left);
}

fn hash_border_radii(hash: &mut u64, radii: &crate::layout::clip_resolve::BorderRadii) {
    hash_shape_radii4(hash, &radii.horizontal);
    match &radii.vertical {
        None => hash_u32(hash, 0),
        Some(vertical) => {
            hash_u32(hash, 1);
            hash_shape_radii4(hash, vertical);
        }
    }
}

fn hash_clip_shape(hash: &mut u64, shape: &SymbolicClipShape) {
    match shape {
        SymbolicClipShape::None => hash_u32(hash, 0),
        SymbolicClipShape::Inset {
            top,
            right,
            bottom,
            left,
            round,
        } => {
            hash_u32(hash, 1);
            for length in [*top, *right, *bottom, *left] {
                hash_shape_length(hash, length);
            }
            match round {
                None => hash_u32(hash, 0),
                Some(radii) => {
                    hash_u32(hash, 1);
                    hash_border_radii(hash, radii);
                }
            }
        }
        SymbolicClipShape::Circle { radius, position } => {
            hash_u32(hash, 2);
            hash_shape_radius(hash, *radius);
            hash_position_component(hash, position.x);
            hash_position_component(hash, position.y);
        }
        SymbolicClipShape::Ellipse { rx, ry, position } => {
            hash_u32(hash, 3);
            hash_shape_radius(hash, *rx);
            hash_shape_radius(hash, *ry);
            hash_position_component(hash, position.x);
            hash_position_component(hash, position.y);
        }
        SymbolicClipShape::Polygon { fill_rule, points } => {
            hash_u32(hash, 4);
            hash_u32(
                hash,
                match fill_rule {
                    FillRule::NonZero => 0,
                    FillRule::EvenOdd => 1,
                },
            );
            hash_u32(hash, usize_to_u32_saturating(points.len()));
            for point in points {
                hash_shape_length(hash, point.x);
                hash_shape_length(hash, point.y);
            }
        }
        SymbolicClipShape::Rect {
            top,
            right,
            bottom,
            left,
            round,
        } => {
            hash_u32(hash, 5);
            for length in [*top, *right, *bottom, *left] {
                hash_shape_length(hash, length);
            }
            match round {
                None => hash_u32(hash, 0),
                Some(radii) => {
                    hash_u32(hash, 1);
                    hash_border_radii(hash, radii);
                }
            }
        }
        SymbolicClipShape::Xywh {
            x,
            y,
            w,
            h,
            round,
        } => {
            hash_u32(hash, 6);
            for length in [*x, *y, *w, *h] {
                hash_shape_length(hash, length);
            }
            match round {
                None => hash_u32(hash, 0),
                Some(radii) => {
                    hash_u32(hash, 1);
                    hash_border_radii(hash, radii);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 裸指针切片适配器（只读 from_raw_parts + copy_nonoverlapping → 自有 Vec）
// ---------------------------------------------------------------------------

/// 把 `(ptr, len)` 读成自有 `Vec<T>`（`T: Copy`）。**绝不**接管调用方指针所有权：
/// - `len == 0`：不触碰指针（含空指针）直接返回空 `Vec`；
/// - `len > 0`：先校验非空 → 对齐 `>= align_of::<T>()` → 字节长度 `<= V2_ABI_MAX_BYTES`
///   （checked_mul 防溢出），全部通过后才 `slice::from_raw_parts` + `try_reserve_exact` +
///   `ptr::copy_nonoverlapping`；任何失败返回结构化错误且不分配。
unsafe fn copy_typed_slice<T: Copy>(
    ptr: *const T,
    len: u32,
    what: &'static str,
) -> Result<Vec<T>, V2AbiError> {
    let count = len as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr.is_null() {
        return Err(V2AbiError::NullPointer { what, len: count });
    }
    let align = std::mem::align_of::<T>();
    let address = ptr as usize;
    if address % align != 0 {
        return Err(V2AbiError::MisalignedPointer {
            what,
            address,
            align,
        });
    }
    let elem_bytes = std::mem::size_of::<T>();
    let bytes = count
        .checked_mul(elem_bytes)
        .ok_or(V2AbiError::CapacityExceeded {
            what,
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    if bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what,
            requested: bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    // SAFETY: ptr 非空、对齐且 len * size_of::<T>() <= V2_ABI_MAX_BYTES；调用方契约要求
    // [ptr, ptr + count) 为可读的有效内存。
    let source = unsafe { std::slice::from_raw_parts(ptr, count) };
    let mut out: Vec<T> = Vec::new();
    if out.try_reserve_exact(count).is_err() {
        return Err(V2AbiError::CapacityExceeded {
            what,
            requested: bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    // SAFETY: capacity >= count；先 copy 再 set_len，T: Copy 无 drop 副作用。
    unsafe {
        ptr::copy_nonoverlapping(source.as_ptr(), out.as_mut_ptr(), count);
        out.set_len(count);
    }
    Ok(out)
}

/// 读取字节切片 `(ptr, len)` 到自有 `Vec<u8>`（步长 1，零长度不触碰指针）。
///
/// # Safety
/// `len > 0` 时 `ptr` 必须指向至少 `len` 字节的可读内存。
pub unsafe fn v2_abi_read_bytes(ptr: *const u8, len: u32) -> Result<Vec<u8>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部先校验空指针/容量上限。
    unsafe { copy_typed_slice(ptr, len, "bytes") }
}

/// 读取 u32 列切片到自有 `Vec<u32>`（要求 4 字节对齐；`len == 0` 不触碰指针）。
///
/// # Safety
/// `len > 0` 时 `ptr` 必须对齐且指向至少 `len` 个 u32 的可读内存。
pub unsafe fn v2_abi_read_u32_column(
    ptr: *const u32,
    len: u32,
    what: &'static str,
) -> Result<Vec<u32>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部校验对齐/空指针/容量。
    unsafe { copy_typed_slice(ptr, len, what) }
}

/// 读取 i32 列切片到自有 `Vec<i32>`。
///
/// # Safety
/// 同 [`v2_abi_read_u32_column`]。
pub unsafe fn v2_abi_read_i32_column(
    ptr: *const i32,
    len: u32,
    what: &'static str,
) -> Result<Vec<i32>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部校验对齐/空指针/容量。
    unsafe { copy_typed_slice(ptr, len, what) }
}

/// 读取 f32 列切片到自有 `Vec<f32>`。
///
/// # Safety
/// 同 [`v2_abi_read_u32_column`]。
pub unsafe fn v2_abi_read_f32_column(
    ptr: *const f32,
    len: u32,
    what: &'static str,
) -> Result<Vec<f32>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部校验对齐/空指针/容量。
    unsafe { copy_typed_slice(ptr, len, what) }
}

/// 读取 u16 列切片到自有 `Vec<u16>`（要求 2 字节对齐）。
///
/// # Safety
/// 同 [`v2_abi_read_u32_column`]。
pub unsafe fn v2_abi_read_u16_column(
    ptr: *const u16,
    len: u32,
    what: &'static str,
) -> Result<Vec<u16>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部校验对齐/空指针/容量。
    unsafe { copy_typed_slice(ptr, len, what) }
}

/// 读取 dirty 行号切片（u32）；`count` 超 [`V2_ABI_MAX_NODES`] 直接拒绝。
///
/// # Safety
/// `count > 0` 时 `ptr` 必须对齐且指向至少 `count` 个 u32 的可读内存。
pub unsafe fn v2_abi_read_dirty_rows(ptr: *const u32, count: u32) -> Result<Vec<u32>, V2AbiError> {
    if count as usize > V2_ABI_MAX_NODES {
        return Err(V2AbiError::CapacityExceeded {
            what: "dirty_rows",
            requested: count as usize,
            limit: V2_ABI_MAX_NODES,
        });
    }
    // SAFETY: 由调用方保证指针可读性；内部校验对齐/空指针/容量。
    unsafe { copy_typed_slice(ptr, count, "dirty_rows") }
}

/// 读取 FAF1 FontAsset 字节缓冲（同 [`v2_abi_read_bytes`]，错误里标注 `font_asset`）。
///
/// # Safety
/// 同 [`v2_abi_read_bytes`]。
pub unsafe fn v2_abi_read_font_asset_bytes(ptr: *const u8, len: u32) -> Result<Vec<u8>, V2AbiError> {
    // SAFETY: 由调用方保证指针可读性；内部校验空指针/容量上限。
    unsafe { copy_typed_slice(ptr, len, "font_asset") }
}

/// 读取 ABI v2 节点 9 列（9 个 SoA 指针 + `node_count`）到 [`V2OwnedTreeColumns`]。
/// `node_count` 超 [`V2_ABI_MAX_NODES`] 或任一列空指针 / 未对齐均返回结构化错误；
/// `node_count == 0` 时不触碰任何指针。
///
/// # Safety
/// `node_count > 0` 时 9 个指针都必须对齐且各指向至少 `node_count` 个对应类型元素。
#[allow(clippy::too_many_arguments)]
pub unsafe fn v2_abi_read_node_columns(
    node_count: u32,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
) -> Result<V2OwnedTreeColumns, V2AbiError> {
    if node_count as usize > V2_ABI_MAX_NODES {
        return Err(V2AbiError::CapacityExceeded {
            what: "node_count",
            requested: node_count as usize,
            limit: V2_ABI_MAX_NODES,
        });
    }
    // SAFETY: 由调用方保证各指针可读性；copy_typed_slice 校验空指针/对齐/容量。
    unsafe {
        Ok(V2OwnedTreeColumns {
            parent_index: copy_typed_slice(parent_index, node_count, "columns.parent_index")?,
            style_id: copy_typed_slice(style_id, node_count, "columns.style_id")?,
            flags: copy_typed_slice(flags, node_count, "columns.flags")?,
            text_run_id: copy_typed_slice(text_run_id, node_count, "columns.text_run_id")?,
            intrinsic_w: copy_typed_slice(intrinsic_w, node_count, "columns.intrinsic_w")?,
            intrinsic_h: copy_typed_slice(intrinsic_h, node_count, "columns.intrinsic_h")?,
            col_span: copy_typed_slice(col_span, node_count, "columns.col_span")?,
            row_span: copy_typed_slice(row_span, node_count, "columns.row_span")?,
            external_node_id: copy_typed_slice(
                external_node_id,
                node_count,
                "columns.external_node_id",
            )?,
        })
    }
}

/// 读取扁平 typed StyleTable（`style_count * 128` word）并切分为逐条 128 word 记录。
/// `style_count` 超 [`V2_ABI_MAX_STYLES`] 或总字节数超 [`V2_ABI_MAX_BYTES`] 在分配前拒绝；
/// `style_count == 0` 时不触碰指针。
///
/// # Safety
/// `style_count > 0` 时 `ptr` 必须对齐且指向至少 `style_count * 128` 个 u32。
pub unsafe fn v2_abi_read_style_table(
    ptr: *const u32,
    style_count: u32,
) -> Result<Vec<Vec<u32>>, V2AbiError> {
    let count = style_count as usize;
    if count > V2_ABI_MAX_STYLES {
        return Err(V2AbiError::CapacityExceeded {
            what: "style_count",
            requested: count,
            limit: V2_ABI_MAX_STYLES,
        });
    }
    let total_words = count
        .checked_mul(TYPED_STYLE_STRIDE_WORDS)
        .ok_or(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    let total_bytes = total_words
        .checked_mul(4)
        .ok_or(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    if total_bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: total_bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    let total_words_u32 = u32::try_from(total_words).map_err(|_| V2AbiError::CapacityExceeded {
        what: "style_table",
        requested: total_bytes,
        limit: V2_ABI_MAX_BYTES,
    })?;
    // SAFETY: 由调用方保证指针可读性；copy_typed_slice 校验空指针/对齐/容量。
    let flat = unsafe { copy_typed_slice(ptr, total_words_u32, "style_table")? };
    Ok(flat
        .chunks_exact(TYPED_STYLE_STRIDE_WORDS)
        .map(|chunk| chunk.to_vec())
        .collect())
}

// ---------------------------------------------------------------------------
// M209 零拷贝输入：共享 audit-arena Layout 槽窗口校验 + 借用切片（无中间 Vec）
// ---------------------------------------------------------------------------

/// 共享 `audit-arena` 单例 Layout 槽窗口 `(base, capacity)`。
///
/// 槽基址由 [`audit_arena::ptr`] 提供（64 字节对齐）；容量由
/// [`audit_arena::capacity`] 提供（64 字节对齐）。`stage_ensure` 扩容会重定位槽并改变
/// 基址，因此扩容前的旧指针不再落在 `[base, base + capacity)` 窗口内。
pub(crate) fn layout_arena_slot_window() -> (usize, usize) {
    (
        audit_arena::ptr(audit_arena::LAYOUT_SLOT) as usize,
        audit_arena::capacity(audit_arena::LAYOUT_SLOT),
    )
}

/// 校验 `[ptr, ptr + bytes)` 落在共享 Layout 槽窗口内且满足 `align` 对齐。
///
/// 语义等价于 `CoreArena::validate_pointer`（Layout 槽）：空指针 →
/// [`V2AbiError::NullPointer`]；未对齐 → [`V2AbiError::MisalignedPointer`]；越出槽窗口、
/// 截断或扩容重定位后的陈旧指针 → [`V2AbiError::ArenaPointer`] 携带
/// [`audit_arena::ArenaError::Bounds`]（fail-closed）。
pub(crate) fn validate_layout_arena_span(
    ptr: *const u8,
    bytes: usize,
    align: usize,
    what: &'static str,
) -> Result<(), V2AbiError> {
    if ptr.is_null() {
        return Err(V2AbiError::NullPointer { what, len: bytes });
    }
    let address = ptr as usize;
    if align > 1 && address % align != 0 {
        return Err(V2AbiError::MisalignedPointer {
            what,
            address,
            align,
        });
    }
    let (base, capacity) = layout_arena_slot_window();
    let out_of_window = || V2AbiError::ArenaPointer {
        what,
        error: audit_arena::ArenaError::Bounds,
    };
    let offset = address.checked_sub(base).ok_or_else(out_of_window)?;
    let end = offset.checked_add(bytes).ok_or_else(out_of_window)?;
    if end > capacity {
        return Err(out_of_window());
    }
    Ok(())
}

/// 直接借用共享 Layout 槽内的 `(ptr, len)` 类型切片（零拷贝，不分配）。
///
/// - `len == 0`：不触碰指针（含空指针）直接返回空切片；
/// - `len > 0`：先校验非空 → 对齐 `>= align_of::<T>()` → 字节长度 `<= V2_ABI_MAX_BYTES`
///   → 槽窗口成员/截断校验；任何失败返回结构化错误。
///
/// # Safety
/// 返回的切片借用线程局部 arena 的槽内存；调用方不得在切片存活期间调用会变更
/// `audit-arena` 单例的 API（`stage_ensure`/`allocate`），否则切片可能因扩容重定位而悬垂。
pub(crate) unsafe fn borrow_arena_slice<'a, T: Copy>(
    ptr: *const T,
    len: u32,
    what: &'static str,
) -> Result<&'a [T], V2AbiError> {
    let count = len as usize;
    if count == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() {
        return Err(V2AbiError::NullPointer { what, len: count });
    }
    let elem_bytes = std::mem::size_of::<T>();
    let bytes = count.checked_mul(elem_bytes).ok_or(V2AbiError::CapacityExceeded {
        what,
        requested: usize::MAX,
        limit: V2_ABI_MAX_BYTES,
    })?;
    if bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what,
            requested: bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    validate_layout_arena_span(ptr as *const u8, bytes, std::mem::align_of::<T>(), what)?;
    // SAFETY: 已校验非空、对齐、字节上限且落在 Layout 槽窗口内；调用方契约保证切片存活期间
    // 不扩容 arena。
    Ok(unsafe { std::slice::from_raw_parts(ptr, count) })
}

/// 直接借用共享 Layout 槽内的 `(ptr, len)` 类型可变切片（零拷贝，不分配）。
///
/// 校验语义与 [`borrow_arena_slice`] 相同（非空、对齐 `>= align_of::<T>()`、字节上限、
/// 槽窗口）；`len == 0` 不触碰指针。
///
/// # Safety
/// 返回的切片借用线程局部 arena 的槽内存；调用方不得在切片存活期间扩容 arena，
/// 且同一区间不得与同时借用的输入切片重叠。
pub(crate) unsafe fn borrow_arena_slice_mut<'a, T: Copy>(
    ptr: *mut T,
    len: u32,
    what: &'static str,
) -> Result<&'a mut [T], V2AbiError> {
    let count = len as usize;
    if count == 0 {
        return Ok(&mut []);
    }
    if ptr.is_null() {
        return Err(V2AbiError::NullPointer { what, len: count });
    }
    let elem_bytes = std::mem::size_of::<T>();
    let bytes = count.checked_mul(elem_bytes).ok_or(V2AbiError::CapacityExceeded {
        what,
        requested: usize::MAX,
        limit: V2_ABI_MAX_BYTES,
    })?;
    if bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what,
            requested: bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    validate_layout_arena_span(ptr as *const u8, bytes, std::mem::align_of::<T>(), what)?;
    // SAFETY: 已校验非空、对齐、字节上限且落在 Layout 槽窗口内；调用方保证切片存活期间
    // 不扩容 arena 且不与同时借用的输入区间重叠。
    Ok(unsafe { std::slice::from_raw_parts_mut(ptr, count) })
}

/// 借用共享 Layout 槽内的字节切片（`len == 0` 不触碰指针）。
///
/// # Safety
/// 同 [`borrow_arena_slice`]。
pub(crate) unsafe fn borrow_arena_bytes<'a>(
    ptr: *const u8,
    len: u32,
    what: &'static str,
) -> Result<&'a [u8], V2AbiError> {
    // SAFETY: 由调用方保证切片存活期间不扩容 arena；内部校验空/对齐/上限/槽窗口。
    unsafe { borrow_arena_slice(ptr, len, what) }
}

/// 直接借用共享 Layout 槽内的一条 `T` 记录（零拷贝，不复制结构体）。
///
/// # Safety
/// 返回引用借用线程局部 arena 的槽内存；调用方不得在引用存活期间扩容 arena。
pub(crate) fn borrow_arena_struct<'a, T: Copy>(
    ptr: *const T,
    what: &'static str,
) -> Result<&'a T, V2AbiError> {
    let size = std::mem::size_of::<T>();
    if ptr.is_null() {
        return Err(V2AbiError::NullPointer { what, len: size });
    }
    validate_layout_arena_span(ptr as *const u8, size, std::mem::align_of::<T>(), what)?;
    // SAFETY: 已校验非空、对齐且完整落在 Layout 槽窗口内；调用方保证引用存活期间不扩容 arena。
    Ok(unsafe { &*ptr })
}

/// 借用 ABI v2 节点 9 列（零拷贝 `V2TreeColumns` 视图）；`node_count == 0` 时不触碰指针。
///
/// # Safety
/// 同 [`borrow_arena_slice`]；各指针在 `node_count > 0` 时须指向槽内可读切片。
#[allow(clippy::too_many_arguments)]
unsafe fn borrow_node_columns<'a>(
    node_count: u32,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
) -> Result<V2TreeColumns<'a>, V2AbiError> {
    if node_count as usize > V2_ABI_MAX_NODES {
        return Err(V2AbiError::CapacityExceeded {
            what: "node_count",
            requested: node_count as usize,
            limit: V2_ABI_MAX_NODES,
        });
    }
    // SAFETY: 调用方保证各切片存活期间不扩容 arena；borrow_arena_slice 校验空/对齐/上限/槽窗口。
    unsafe {
        Ok(V2TreeColumns::from_columns(
            borrow_arena_slice(parent_index, node_count, "columns.parent_index")?,
            borrow_arena_slice(style_id, node_count, "columns.style_id")?,
            borrow_arena_slice(flags, node_count, "columns.flags")?,
            borrow_arena_slice(text_run_id, node_count, "columns.text_run_id")?,
            borrow_arena_slice(intrinsic_w, node_count, "columns.intrinsic_w")?,
            borrow_arena_slice(intrinsic_h, node_count, "columns.intrinsic_h")?,
            borrow_arena_slice(col_span, node_count, "columns.col_span")?,
            borrow_arena_slice(row_span, node_count, "columns.row_span")?,
            borrow_arena_slice(external_node_id, node_count, "columns.external_node_id")?,
        ))
    }
}

/// 借用扁平 typed StyleTable（`style_count * 128` word）；`style_count == 0` 不触碰指针。
///
/// # Safety
/// 同 [`borrow_arena_slice`]。
unsafe fn borrow_flat_style_table<'a>(
    ptr: *const u32,
    style_count: u32,
) -> Result<&'a [u32], V2AbiError> {
    let count = style_count as usize;
    if count > V2_ABI_MAX_STYLES {
        return Err(V2AbiError::CapacityExceeded {
            what: "header.style_count",
            requested: count,
            limit: V2_ABI_MAX_STYLES,
        });
    }
    let total_words = count
        .checked_mul(TYPED_STYLE_STRIDE_WORDS)
        .ok_or(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    let total_bytes = total_words
        .checked_mul(4)
        .ok_or(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    if total_bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: total_bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    let total_words_u32 = u32::try_from(total_words).map_err(|_| V2AbiError::CapacityExceeded {
        what: "style_table",
        requested: total_bytes,
        limit: V2_ABI_MAX_BYTES,
    })?;
    // SAFETY: 调用方保证切片存活期间不扩容 arena；内部校验空/对齐/上限/槽窗口。
    unsafe { borrow_arena_slice(ptr, total_words_u32, "style_table") }
}

/// 借用 dirty 行号切片（u32）；`count` 超 [`V2_ABI_MAX_NODES`] 直接拒绝。
///
/// # Safety
/// 同 [`borrow_arena_slice`]。
unsafe fn borrow_dirty_rows<'a>(
    ptr: *const u32,
    count: u32,
) -> Result<&'a [u32], V2AbiError> {
    if count as usize > V2_ABI_MAX_NODES {
        return Err(V2AbiError::CapacityExceeded {
            what: "dirty_rows",
            requested: count as usize,
            limit: V2_ABI_MAX_NODES,
        });
    }
    // SAFETY: 调用方保证切片存活期间不扩容 arena；内部校验空/对齐/上限/槽窗口。
    unsafe { borrow_arena_slice(ptr, count, "dirty_rows") }
}

/// 借用 `count` 个元素并先校验 `count <= limit`（等价旧 `read_counted` 的顺序/错误码）。
///
/// # Safety
/// 同 [`borrow_arena_slice`]。
unsafe fn borrow_counted<'a, T: Copy>(
    ptr: *const T,
    count: u32,
    limit: usize,
    what: &'static str,
) -> Result<&'a [T], V2AbiError> {
    if count as usize > limit {
        return Err(V2AbiError::CapacityExceeded {
            what,
            requested: count as usize,
            limit,
        });
    }
    // SAFETY: 调用方保证切片存活期间不扩容 arena；内部校验空/对齐/上限/槽窗口。
    unsafe { borrow_arena_slice(ptr, count, what) }
}

// ---------------------------------------------------------------------------
// 不透明会话句柄（Box::into_raw / Box::from_raw；原生可测）
// ---------------------------------------------------------------------------
//

/// 创建不透明会话句柄（`Box::into_raw`）。返回值非空，调用方必须经
/// [`v2_abi_session_destroy`] 释放。
pub fn v2_abi_session_create() -> *mut std::ffi::c_void {
    Box::into_raw(Box::new(V2AbiSession::new())) as *mut std::ffi::c_void
}

/// 取句柄的可变引用；空指针返回 [`V2AbiError::InvalidHandle`]。
///
/// # Safety
/// `handle` 必须来自 [`v2_abi_session_create`] 且尚未销毁，独占使用。
pub unsafe fn v2_abi_session_ref<'a>(
    handle: *mut std::ffi::c_void,
) -> Result<&'a mut V2AbiSession, V2AbiError> {
    if handle.is_null() {
        return Err(V2AbiError::InvalidHandle);
    }
    // SAFETY: 调用方契约保证 handle 来自 Box::into_raw(V2AbiSession) 且有效。
    Ok(unsafe { &mut *(handle as *mut V2AbiSession) })
}

/// 销毁不透明会话句柄（`Box::from_raw`）；空指针为 no-op。
///
/// # Safety
/// `handle` 必须来自 [`v2_abi_session_create`] 且只销毁一次；销毁后不得再使用。
pub unsafe fn v2_abi_session_destroy(handle: *mut std::ffi::c_void) {
    if handle.is_null() {
        return;
    }
    // SAFETY: 调用方契约保证 handle 来自 Box::into_raw(V2AbiSession)。
    let _ = unsafe { Box::from_raw(handle as *mut V2AbiSession) };
}

// ---------------------------------------------------------------------------
// wasm `air_layout_*` C 导出面（§3.3.2 入口导出清单）
// ---------------------------------------------------------------------------
//
// 导出函数是 `V2AbiSession` 安全 API 的薄封装：句柄表在线程局部 `RefCell` 中，
// 所有族指针参数在拷贝前校验空指针/对齐/容量上限，错误一律返回稳定 u32 码
// （`V2_ABI_ERR_*`），绝不跨 FFI panic。wasm32 下所有描述符字段均为 4 字节对齐
// （指针 4 字节），偏移按字段声明顺序逐一递增；64 位原生测试用同一 Rust 类型构造
// 指针，由编译期布局保证一致。

/// 文本运行描述符（`air_layout_stage_text_run` 与 delta `text_run_updates` 共用；
/// `#[repr(C)]`，wasm32 下 18 个 4 字节字段，共 72 字节，无隐式填充）。
///
/// wasm32 字节偏移：
/// `0 run_id`、`4 encoding`（0=UTF-8 / 1=UTF-16LE / 2=UTF-16BE）、
/// `8 bytes_ptr`、`12 bytes_len`、`16 font_asset_id`（`u32::MAX` = 无）、
/// `20 font_size_px`（NaN = 无）、`24 apply_kerning`（0/1）、
/// `28 advances_ptr`（0 = 无）、`32 advances_len`、`36 metrics_present`（0/1）、
/// `40 ascent`、`44 descent`、`48 normal_line_height`、
/// `52 line_ascent`（NaN = 无）、`56 line_box_height`（NaN = 无）、
/// `60 trim_width`（NaN = 无）、`64 x_height`（NaN = 无）、`68 _reserved`（必须 0）。
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct V2AbiTextRunDesc {
    pub run_id: u32,
    pub encoding: u32,
    pub bytes_ptr: *const u8,
    pub bytes_len: u32,
    pub font_asset_id: u32,
    pub font_size_px: f32,
    pub apply_kerning: u32,
    pub advances_ptr: *const f32,
    pub advances_len: u32,
    pub metrics_present: u32,
    pub ascent: f32,
    pub descent: f32,
    pub normal_line_height: f32,
    pub line_ascent: f32,
    pub line_box_height: f32,
    pub trim_width: f32,
    pub x_height: f32,
    pub _reserved: u32,
}

/// 局部节点补丁描述符（`V2AbiNodePatch` 的 C ABI 镜像；`#[repr(C)]`，wasm32 52 字节）。
///
/// wasm32 字节偏移：
/// `0 selector_kind`（0=Row / 1=External）、`4 selector_value`、`8 field_mask`
/// （[`V2_ABI_PATCH_*`] 位掩码）、`12 parent_index`、`16 style_id`、`20 flags`、
/// `24 text_run_id`、`28 intrinsic_w`、`32 intrinsic_h`、`36 col_span`（必须 <= u16::MAX）、
/// `40 row_span`（同上）、`44 external_node_id`、`48 _reserved`（必须 0）。
/// 仅 `field_mask` 置位的字段被应用。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct V2AbiNodePatchDesc {
    pub selector_kind: u32,
    pub selector_value: u32,
    pub field_mask: u32,
    pub parent_index: i32,
    pub style_id: u32,
    pub flags: u32,
    pub text_run_id: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
    pub col_span: u32,
    pub row_span: u32,
    pub external_node_id: u32,
    pub _reserved: u32,
}

/// 追加行描述符（`V2NewRow` 的 C ABI 镜像；`#[repr(C)]`，wasm32 36 字节）。
///
/// wasm32 字节偏移：`0 parent_index`、`4 style_id`、`8 flags`、`12 text_run_id`、
/// `16 intrinsic_w`、`20 intrinsic_h`、`24 col_span`（<= u16::MAX）、
/// `28 row_span`（<= u16::MAX）、`32 external_node_id`。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct V2AbiNewRowDesc {
    pub parent_index: i32,
    pub style_id: u32,
    pub flags: u32,
    pub text_run_id: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
    pub col_span: u32,
    pub row_span: u32,
    pub external_node_id: u32,
}

/// 行选择器描述符（`V2RowSelector` 的 C ABI 镜像；wasm32 8 字节）。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct V2AbiRowSelectorDesc {
    pub kind: u32,
    pub value: u32,
}

/// 单条 `::before` / `::after` 伪元素规格描述符（`air_layout_set_pseudo_specs`；
/// `#[repr(C)]`，wasm32 32 字节）。
///
/// 字段（字节偏移）：`0 origin_row`（来源节点原始行号）、`4 kind`（1 = `::before`、
/// 2 = `::after`）、`8 style_id`（伪元素 typed style 下标）、`12 text_run_id`
///（`u32::MAX` = 无文本内容）、`16 display_none`（0/1）、`20 flags_extra`
///（`FIXED`/`ABSOLUTE`/`STICKY`/`FIRST_LINE`/`TRANSFORM_CB`/`REPLACED_INTRINSIC`/
/// `HAS_ORDER`）、`24 intrinsic_w`、`28 intrinsic_h`。
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct V2AbiPseudoSpecDesc {
    pub origin_row: u32,
    pub kind: u32,
    pub style_id: u32,
    pub text_run_id: u32,
    pub display_none: u32,
    pub flags_extra: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
}

const _: () = {
    assert!(core::mem::size_of::<V2AbiPseudoSpecDesc>() == 32);
    assert!(core::mem::align_of::<V2AbiPseudoSpecDesc>() == 4);
};

/// `air_layout_apply_delta` 增量描述符（`#[repr(C)]`；wasm32 29 个 4 字节字段 = 116 字节）。
///
/// 字段顺序（指针在前、标量在后 + `_reserved`，wasm32 无隐式填充）；wasm32 字节偏移：
/// `0 replace_parent_index`、`4 replace_style_id`、`8 replace_flags`、
/// `12 replace_text_run_id`、`16 replace_intrinsic_w`、`20 replace_intrinsic_h`、
/// `24 replace_col_span`、`28 replace_row_span`、`32 replace_external_node_id`、
/// `36 patches`（[`V2AbiNodePatchDesc`] 数组）、`40 appends`（[`V2AbiNewRowDesc`] 数组）、
/// `44 removes`（[`V2AbiRowSelectorDesc`] 数组）、`48 style_upsert_ids`（u32 数组）、
/// `52 style_upsert_words`（`style_upsert_count * 128` u32 扁平记录）、
/// `56 style_deletes`（u32 数组）、`60 text_run_updates`（[`V2AbiTextRunDesc`] 数组）、
/// `64 text_run_removals`（u32 数组）、`68 has_replace_tree`（0/1）、
/// `72 replace_node_count`、`76 patch_count`、`80 append_count`、`84 remove_count`、
/// `88 style_upsert_count`、`92 style_delete_count`、`96 has_text_run_count`（0/1）、
/// `100 text_run_count`、`104 text_run_update_count`、`108 text_run_removal_count`、
/// `112 _reserved`（必须 0）。
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct V2AbiDeltaDesc {
    pub replace_parent_index: *const i32,
    pub replace_style_id: *const u32,
    pub replace_flags: *const u32,
    pub replace_text_run_id: *const u32,
    pub replace_intrinsic_w: *const f32,
    pub replace_intrinsic_h: *const f32,
    pub replace_col_span: *const u16,
    pub replace_row_span: *const u16,
    pub replace_external_node_id: *const u32,
    pub patches: *const V2AbiNodePatchDesc,
    pub appends: *const V2AbiNewRowDesc,
    pub removes: *const V2AbiRowSelectorDesc,
    pub style_upsert_ids: *const u32,
    pub style_upsert_words: *const u32,
    pub style_deletes: *const u32,
    pub text_run_updates: *const V2AbiTextRunDesc,
    pub text_run_removals: *const u32,
    pub has_replace_tree: u32,
    pub replace_node_count: u32,
    pub patch_count: u32,
    pub append_count: u32,
    pub remove_count: u32,
    pub style_upsert_count: u32,
    pub style_delete_count: u32,
    pub has_text_run_count: u32,
    pub text_run_count: u32,
    pub text_run_update_count: u32,
    pub text_run_removal_count: u32,
    pub _reserved: u32,
}

pub(crate) struct V2WasmSessionSlot {
    pub(crate) session: V2AbiSession,
    touched_ranges_pairs: Vec<u32>,
}

struct V2WasmRegistry {
    next_handle: u32,
    slots: BTreeMap<u32, V2WasmSessionSlot>,
}

thread_local! {
    // wasm 单线程；RefCell 做运行期借用保护，绝不使用 static mut / 无保护全局。
    static V2_WASM_REGISTRY: std::cell::RefCell<V2WasmRegistry> =
        std::cell::RefCell::new(V2WasmRegistry { next_handle: 1, slots: BTreeMap::new() });
}

pub(crate) fn ffi_status(f: impl FnOnce() -> Result<(), V2AbiError>) -> u32 {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(Ok(())) => V2_ABI_ERR_OK,
        Ok(Err(error)) => error.code(),
        Err(_) => V2_ABI_ERR_PANIC,
    }
}

fn with_wasm_session<R>(
    handle: u32,
    f: impl FnOnce(&mut V2WasmSessionSlot) -> Result<R, V2AbiError>,
) -> Result<R, V2AbiError> {
    if handle == 0 {
        return Err(V2AbiError::InvalidHandle);
    }
    V2_WASM_REGISTRY.with(|cell| {
        let mut registry = cell.try_borrow_mut().map_err(|_| V2AbiError::InvalidHandle)?;
        let slot = registry.slots.get_mut(&handle).ok_or(V2AbiError::InvalidHandle)?;
        f(slot)
    })
}

pub(crate) fn with_wasm_session_ref<R>(handle: u32, f: impl FnOnce(&V2WasmSessionSlot) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    V2_WASM_REGISTRY.with(|cell| {
        let registry = cell.try_borrow().ok()?;
        let slot = registry.slots.get(&handle)?;
        Some(f(slot))
    })
}

fn opt_metric_field(value: f32) -> Option<f32> {
    if value.is_nan() {
        None
    } else {
        Some(value)
    }
}

/// M209: 借用版描述符解析——字节与 advance 直接借用 arena 切片（零拷贝，不分配）。
fn text_run_input_from_desc_borrowed<'a>(
    desc: &V2AbiTextRunDesc,
) -> Result<V2AbiTextRunInputRef<'a>, V2AbiError> {
    if desc._reserved != 0 {
        return Err(V2AbiError::InvalidRecord {
            what: "text_run._reserved",
            value: desc._reserved,
        });
    }
    let encoding = V2AbiTextEncoding::from_u32(desc.encoding)
        .ok_or(V2AbiError::InvalidTextEncoding { encoding: desc.encoding })?;
    if desc.apply_kerning > 1 {
        return Err(V2AbiError::InvalidRecord {
            what: "text_run.apply_kerning",
            value: desc.apply_kerning,
        });
    }
    if desc.metrics_present > 1 {
        return Err(V2AbiError::InvalidRecord {
            what: "text_run.metrics_present",
            value: desc.metrics_present,
        });
    }
    // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
    let bytes = unsafe { borrow_arena_bytes(desc.bytes_ptr, desc.bytes_len, "bytes")? };
    let advances = if desc.advances_ptr.is_null() {
        if desc.advances_len != 0 {
            return Err(V2AbiError::NullPointer {
                what: "text_run.advances",
                len: desc.advances_len as usize,
            });
        }
        None
    } else {
        // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
        Some(unsafe {
            borrow_arena_slice(desc.advances_ptr, desc.advances_len, "text_run.advances")?
        })
    };
    let metrics = if desc.metrics_present == 0 {
        None
    } else {
        Some(V2AbiTextMetrics {
            ascent: desc.ascent,
            descent: desc.descent,
            normal_line_height: desc.normal_line_height,
            line_ascent: opt_metric_field(desc.line_ascent),
            line_box_height: opt_metric_field(desc.line_box_height),
            trim_width: opt_metric_field(desc.trim_width),
            x_height: opt_metric_field(desc.x_height),
        })
    };
    Ok(V2AbiTextRunInputRef {
        encoding,
        bytes,
        font_asset_id: if desc.font_asset_id == V2_ABI_FONT_ASSET_NONE {
            None
        } else {
            Some(desc.font_asset_id)
        },
        font_size_px: if desc.font_size_px.is_nan() {
            None
        } else {
            Some(desc.font_size_px)
        },
        apply_kerning: desc.apply_kerning != 0,
        advances,
        metrics,
    })
}

fn row_selector_from_desc(
    kind: u32,
    value: u32,
    what: &'static str,
) -> Result<V2RowSelector, V2AbiError> {
    match kind {
        V2_ABI_SELECTOR_ROW => Ok(V2RowSelector::Row(value)),
        V2_ABI_SELECTOR_EXTERNAL => Ok(V2RowSelector::External(value)),
        _ => Err(V2AbiError::InvalidRecord { what, value: kind }),
    }
}

fn span_u16_from_u32(value: u32, what: &'static str) -> Result<u16, V2AbiError> {
    u16::try_from(value).map_err(|_| V2AbiError::InvalidRecord { what, value })
}

/// clipShapes word 流解析器（格式见 [`air_layout_set_clip_shapes`] 文档）。
struct ClipWordCursor<'a> {
    words: &'a [u32],
    pos: usize,
}

impl<'a> ClipWordCursor<'a> {
    fn word(&mut self, what: &'static str) -> Result<u32, V2AbiError> {
        let value = *self.words.get(self.pos).ok_or(V2AbiError::InvalidRecord {
            what,
            value: usize_to_u32_saturating(self.pos),
        })?;
        self.pos += 1;
        Ok(value)
    }

    fn finite_f32(&mut self, what: &'static str) -> Result<f32, V2AbiError> {
        let bits = self.word(what)?;
        let value = f32::from_bits(bits);
        if !value.is_finite() {
            return Err(V2AbiError::InvalidRecord {
                what,
                value: bits,
            });
        }
        Ok(value)
    }

    fn length(&mut self, what: &'static str) -> Result<ShapeLength, V2AbiError> {
        let unit = self.word(what)?;
        let value = self.finite_f32(what)?;
        match unit {
            0 => Ok(ShapeLength::Px(value)),
            1 => Ok(ShapeLength::Percent(value)),
            other => Err(V2AbiError::InvalidRecord {
                what,
                value: other,
            }),
        }
    }

    fn radii4(&mut self, what: &'static str) -> Result<ShapeRadii4, V2AbiError> {
        Ok(ShapeRadii4::new(
            self.length(what)?,
            self.length(what)?,
            self.length(what)?,
            self.length(what)?,
        ))
    }

    fn round(&mut self, what: &'static str) -> Result<Option<BorderRadii>, V2AbiError> {
        match self.word(what)? {
            0 => Ok(None),
            1 => Ok(Some(BorderRadii {
                horizontal: self.radii4(what)?,
                vertical: None,
            })),
            2 => {
                let horizontal = self.radii4(what)?;
                let vertical = self.radii4(what)?;
                Ok(Some(BorderRadii {
                    horizontal,
                    vertical: Some(vertical),
                }))
            }
            other => Err(V2AbiError::InvalidRecord {
                what,
                value: other,
            }),
        }
    }

    fn radius(&mut self, what: &'static str) -> Result<ShapeRadius, V2AbiError> {
        match self.word(what)? {
            0 => Ok(ShapeRadius::Length(self.length(what)?)),
            1 => Ok(ShapeRadius::ClosestSide),
            2 => Ok(ShapeRadius::FarthestSide),
            3 => Ok(ShapeRadius::ClosestCorner),
            4 => Ok(ShapeRadius::FarthestCorner),
            other => Err(V2AbiError::InvalidRecord {
                what,
                value: other,
            }),
        }
    }

    fn keyword(&mut self, what: &'static str) -> Result<PositionKeyword, V2AbiError> {
        match self.word(what)? {
            0 => Ok(PositionKeyword::Left),
            1 => Ok(PositionKeyword::Center),
            2 => Ok(PositionKeyword::Right),
            3 => Ok(PositionKeyword::Top),
            4 => Ok(PositionKeyword::Bottom),
            other => Err(V2AbiError::InvalidRecord {
                what,
                value: other,
            }),
        }
    }

    fn position_component(&mut self, what: &'static str) -> Result<PositionComponent, V2AbiError> {
        match self.word(what)? {
            0 => Ok(PositionComponent::Keyword(self.keyword(what)?)),
            1 => Ok(PositionComponent::LengthPct(self.length(what)?)),
            2 => {
                let keyword = self.keyword(what)?;
                let offset = self.length(what)?;
                Ok(PositionComponent::EdgeOffset { keyword, offset })
            }
            other => Err(V2AbiError::InvalidRecord {
                what,
                value: other,
            }),
        }
    }

    fn position(&mut self, what: &'static str) -> Result<ShapePosition, V2AbiError> {
        let x = self.position_component(what)?;
        let y = self.position_component(what)?;
        Ok(ShapePosition { x, y })
    }

    fn shape(&mut self) -> Result<SymbolicClipShape, V2AbiError> {
        let kind = self.word("clip_shape.kind")?;
        match kind {
            0 => Ok(SymbolicClipShape::None),
            1 | 2 | 3 => {
                let top = self.length("clip_shape.top")?;
                let right = self.length("clip_shape.right")?;
                let bottom = self.length("clip_shape.bottom")?;
                let left = self.length("clip_shape.left")?;
                let round = self.round("clip_shape.round")?;
                Ok(match kind {
                    1 => SymbolicClipShape::Inset {
                        top,
                        right,
                        bottom,
                        left,
                        round,
                    },
                    2 => SymbolicClipShape::Rect {
                        top,
                        right,
                        bottom,
                        left,
                        round,
                    },
                    _ => SymbolicClipShape::Xywh {
                        x: top,
                        y: right,
                        w: bottom,
                        h: left,
                        round,
                    },
                })
            }
            4 => Ok(SymbolicClipShape::Circle {
                radius: self.radius("clip_shape.radius")?,
                position: self.position("clip_shape.position")?,
            }),
            5 => Ok(SymbolicClipShape::Ellipse {
                rx: self.radius("clip_shape.radius_x")?,
                ry: self.radius("clip_shape.radius_y")?,
                position: self.position("clip_shape.position")?,
            }),
            6 => {
                let fill_rule = match self.word("clip_shape.fill_rule")? {
                    0 => FillRule::NonZero,
                    1 => FillRule::EvenOdd,
                    other => {
                        return Err(V2AbiError::InvalidRecord {
                            what: "clip_shape.fill_rule",
                            value: other,
                        });
                    }
                };
                let count = self.word("clip_shape.point_count")? as usize;
                if count > 65536 {
                    return Err(V2AbiError::CapacityExceeded {
                        what: "clip_shape.points",
                        requested: count,
                        limit: 65536,
                    });
                }
                let mut points = Vec::with_capacity(count);
                for _ in 0..count {
                    points.push(ShapePoint::new(
                        self.length("clip_shape.point_x")?,
                        self.length("clip_shape.point_y")?,
                    ));
                }
                Ok(SymbolicClipShape::Polygon { fill_rule, points })
            }
            other => Err(V2AbiError::InvalidRecord {
                what: "clip_shape.kind",
                value: other,
            }),
        }
    }
}

fn parse_clip_shape_words(words: &[u32]) -> Result<Vec<SymbolicClipShape>, V2AbiError> {
    if words.is_empty() {
        return Ok(Vec::new());
    }
    let declared = words[0] as usize;
    if declared > V2_ABI_MAX_NODES {
        return Err(V2AbiError::CapacityExceeded {
            what: "clip_shapes",
            requested: declared,
            limit: V2_ABI_MAX_NODES,
        });
    }
    let mut cursor = ClipWordCursor { words, pos: 1 };
    let mut shapes = Vec::with_capacity(declared);
    for _ in 0..declared {
        shapes.push(cursor.shape()?);
    }
    if cursor.pos != words.len() {
        return Err(V2AbiError::InvalidRecord {
            what: "clip_shape_trailing_words",
            value: usize_to_u32_saturating(words.len() - cursor.pos),
        });
    }
    Ok(shapes)
}

fn node_patch_from_desc(desc: &V2AbiNodePatchDesc) -> Result<V2NodePatch, V2AbiError> {
    if desc._reserved != 0 {
        return Err(V2AbiError::InvalidRecord {
            what: "node_patch._reserved",
            value: desc._reserved,
        });
    }
    if desc.field_mask & !V2_ABI_PATCH_KNOWN_MASK != 0 {
        return Err(V2AbiError::InvalidRecord {
            what: "node_patch.field_mask",
            value: desc.field_mask,
        });
    }
    let selector = row_selector_from_desc(
        desc.selector_kind,
        desc.selector_value,
        "node_patch.selector_kind",
    )?;
    let mask = desc.field_mask;
    Ok(V2NodePatch {
        selector,
        parent_index: if mask & V2_ABI_PATCH_PARENT_INDEX != 0 {
            Some(desc.parent_index)
        } else {
            None
        },
        style_id: if mask & V2_ABI_PATCH_STYLE_ID != 0 {
            Some(desc.style_id)
        } else {
            None
        },
        flags: if mask & V2_ABI_PATCH_FLAGS != 0 {
            Some(desc.flags)
        } else {
            None
        },
        text_run_id: if mask & V2_ABI_PATCH_TEXT_RUN_ID != 0 {
            Some(desc.text_run_id)
        } else {
            None
        },
        intrinsic_w: if mask & V2_ABI_PATCH_INTRINSIC_W != 0 {
            Some(desc.intrinsic_w)
        } else {
            None
        },
        intrinsic_h: if mask & V2_ABI_PATCH_INTRINSIC_H != 0 {
            Some(desc.intrinsic_h)
        } else {
            None
        },
        col_span: if mask & V2_ABI_PATCH_COL_SPAN != 0 {
            Some(span_u16_from_u32(desc.col_span, "node_patch.col_span")?)
        } else {
            None
        },
        row_span: if mask & V2_ABI_PATCH_ROW_SPAN != 0 {
            Some(span_u16_from_u32(desc.row_span, "node_patch.row_span")?)
        } else {
            None
        },
        external_node_id: if mask & V2_ABI_PATCH_EXTERNAL_NODE_ID != 0 {
            Some(desc.external_node_id)
        } else {
            None
        },
    })
}

fn new_row_from_desc(desc: &V2AbiNewRowDesc) -> Result<V2NewRow, V2AbiError> {
    Ok(V2NewRow {
        parent_index: desc.parent_index,
        style_id: desc.style_id,
        flags: desc.flags,
        text_run_id: desc.text_run_id,
        intrinsic_w: desc.intrinsic_w,
        intrinsic_h: desc.intrinsic_h,
        col_span: span_u16_from_u32(desc.col_span, "append_row.col_span")?,
        row_span: span_u16_from_u32(desc.row_span, "append_row.row_span")?,
        external_node_id: desc.external_node_id,
    })
}

/// M209: 解析后的借用版增量输入（所有 payload 借用 arena 切片，零拷贝）。
struct V2AbiDeltaBorrowed<'a> {
    replace_tree: Option<V2TreeColumns<'a>>,
    node_patches: Vec<V2NodePatch>,
    append_rows: Vec<V2NewRow>,
    remove_rows: Vec<V2RowSelector>,
    style_update_ids: &'a [u32],
    style_update_words: &'a [u32],
    style_deletes: &'a [u32],
    text_run_count: Option<u32>,
    text_run_updates: Vec<(u32, V2AbiTextRunInputRef<'a>)>,
    text_run_removals: &'a [u32],
}

/// M209: 从 arena 借用切片解析 `apply_delta` 描述符（不构造逐数组中间副本）。
///
/// 校验顺序与错误码与旧复制版 `delta_from_desc` 一致；`replace_tree` 保留借用视图，
/// 由会话提交核心在需要时一次性落盘为自有列（patch-only 快路径不复制）。
fn delta_from_desc_borrowed<'a>(
    desc: &V2AbiDeltaDesc,
) -> Result<V2AbiDeltaBorrowed<'a>, V2AbiError> {
    if desc._reserved != 0 {
        return Err(V2AbiError::InvalidRecord {
            what: "delta._reserved",
            value: desc._reserved,
        });
    }
    if desc.has_replace_tree > 1 {
        return Err(V2AbiError::InvalidRecord {
            what: "delta.has_replace_tree",
            value: desc.has_replace_tree,
        });
    }
    if desc.has_text_run_count > 1 {
        return Err(V2AbiError::InvalidRecord {
            what: "delta.has_text_run_count",
            value: desc.has_text_run_count,
        });
    }
    let replace_tree = if desc.has_replace_tree == 1 {
        // SAFETY: 调用方保证切片存活期间不扩容 arena；borrow_node_columns 校验空/对齐/上限/槽窗口。
        Some(unsafe {
            borrow_node_columns(
                desc.replace_node_count,
                desc.replace_parent_index,
                desc.replace_style_id,
                desc.replace_flags,
                desc.replace_text_run_id,
                desc.replace_intrinsic_w,
                desc.replace_intrinsic_h,
                desc.replace_col_span,
                desc.replace_row_span,
                desc.replace_external_node_id,
            )?
        })
    } else {
        if desc.replace_node_count != 0 {
            return Err(V2AbiError::InvalidRecord {
                what: "delta.replace_node_count",
                value: desc.replace_node_count,
            });
        }
        None
    };

    // SAFETY: 调用方保证切片存活期间不扩容 arena；borrow_counted 校验上限/空/对齐/槽窗口。
    let patch_descs = unsafe {
        borrow_counted(
            desc.patches,
            desc.patch_count,
            V2_ABI_MAX_NODES,
            "delta.node_patches",
        )?
    };
    let mut node_patches = Vec::with_capacity(patch_descs.len());
    for patch in patch_descs {
        node_patches.push(node_patch_from_desc(patch)?);
    }

    // SAFETY: 同上。
    let append_descs = unsafe {
        borrow_counted(
            desc.appends,
            desc.append_count,
            V2_ABI_MAX_NODES,
            "delta.append_rows",
        )?
    };
    let mut append_rows = Vec::with_capacity(append_descs.len());
    for row in append_descs {
        append_rows.push(new_row_from_desc(row)?);
    }

    // SAFETY: 同上。
    let remove_descs = unsafe {
        borrow_counted(
            desc.removes,
            desc.remove_count,
            V2_ABI_MAX_NODES,
            "delta.remove_rows",
        )?
    };
    let mut remove_rows = Vec::with_capacity(remove_descs.len());
    for selector in remove_descs {
        remove_rows.push(row_selector_from_desc(
            selector.kind,
            selector.value,
            "delta.remove_rows.kind",
        )?);
    }

    let mut style_update_ids: &[u32] = &[];
    let mut style_update_words: &[u32] = &[];
    if desc.style_upsert_count > 0 {
        // SAFETY: 同上。
        style_update_ids = unsafe {
            borrow_counted(
                desc.style_upsert_ids,
                desc.style_upsert_count,
                V2_ABI_MAX_STYLES,
                "delta.style_upsert_ids",
            )?
        };
        let total_words = (desc.style_upsert_count as usize)
            .checked_mul(TYPED_STYLE_STRIDE_WORDS)
            .ok_or(V2AbiError::CapacityExceeded {
                what: "delta.style_upsert_words",
                requested: usize::MAX,
                limit: V2_ABI_MAX_BYTES,
            })?;
        if total_words > V2_ABI_MAX_BYTES / 4 {
            return Err(V2AbiError::CapacityExceeded {
                what: "delta.style_upsert_words",
                requested: total_words.saturating_mul(4),
                limit: V2_ABI_MAX_BYTES,
            });
        }
        let total_words_u32 = u32::try_from(total_words).map_err(|_| V2AbiError::CapacityExceeded {
            what: "delta.style_upsert_words",
            requested: total_words,
            limit: V2_ABI_MAX_BYTES / 4,
        })?;
        // SAFETY: 同上。
        style_update_words = unsafe {
            borrow_counted(
                desc.style_upsert_words,
                total_words_u32,
                V2_ABI_MAX_BYTES / 4,
                "delta.style_upsert_words",
            )?
        };
    }

    // SAFETY: 同上。
    let style_deletes = unsafe {
        borrow_counted(
            desc.style_deletes,
            desc.style_delete_count,
            V2_ABI_MAX_STYLES,
            "delta.style_delete_ids",
        )?
    };

    let text_run_count = if desc.has_text_run_count == 1 {
        Some(desc.text_run_count)
    } else {
        if desc.text_run_count != 0 {
            return Err(V2AbiError::InvalidRecord {
                what: "delta.text_run_count",
                value: desc.text_run_count,
            });
        }
        None
    };

    // SAFETY: 同上。
    let update_descs = unsafe {
        borrow_counted(
            desc.text_run_updates,
            desc.text_run_update_count,
            V2_ABI_MAX_TEXT_RUNS,
            "delta.text_run_updates",
        )?
    };
    let mut text_run_updates = Vec::with_capacity(update_descs.len());
    for item in update_descs {
        let input = text_run_input_from_desc_borrowed(item)?;
        text_run_updates.push((item.run_id, input));
    }

    // SAFETY: 同上。
    let text_run_removals = unsafe {
        borrow_counted(
            desc.text_run_removals,
            desc.text_run_removal_count,
            V2_ABI_MAX_TEXT_RUNS,
            "delta.text_run_removals",
        )?
    };

    Ok(V2AbiDeltaBorrowed {
        replace_tree,
        node_patches,
        append_rows,
        remove_rows,
        style_update_ids,
        style_update_words,
        style_deletes,
        text_run_count,
        text_run_updates,
        text_run_removals,
    })
}

fn refresh_touched_ranges_cache(slot: &mut V2WasmSessionSlot) {
    slot.touched_ranges_pairs.clear();
    let ranges = slot.session.touched_ranges();
    slot.touched_ranges_pairs.reserve(ranges.len() * 2);
    for &(start, end) in ranges {
        slot.touched_ranges_pairs.push(start);
        slot.touched_ranges_pairs.push(end);
    }
}

/// ABI v2 版本号（恒 [`V2_ABI_VERSION`] = 2）。
#[no_mangle]
pub extern "C" fn air_layout_abi_version() -> u32 {
    V2_ABI_VERSION
}

/// 节点输出行字节跨度（= [`V2_ABI_OUTPUT_STRIDE_BYTES`] = 136）。
#[no_mangle]
pub extern "C" fn air_layout_output_stride() -> u32 {
    V2_ABI_OUTPUT_STRIDE_BYTES as u32
}

/// 行表行字节跨度（= [`V2_ABI_LINE_STRIDE_BYTES`] = 40）。
#[no_mangle]
pub extern "C" fn air_layout_lines_stride() -> u32 {
    V2_ABI_LINE_STRIDE_BYTES as u32
}

/// touched 行号表元素字节数（u32 = 4）。
#[no_mangle]
pub extern "C" fn air_layout_touched_stride() -> u32 {
    V2_ABI_TOUCHED_ROW_STRIDE_BYTES as u32
}

/// touched 区间表元素字节数（`[start, end]` u32 对 = 8）。
#[no_mangle]
pub extern "C" fn air_layout_touched_range_stride() -> u32 {
    V2_ABI_TOUCHED_RANGE_STRIDE_BYTES as u32
}

/// 新建会话并返回非零 u32 句柄（失败返回 0）。句柄须经 [`air_layout_session_free`] 释放。
#[no_mangle]
pub extern "C" fn air_layout_session_new() -> u32 {
    match std::panic::catch_unwind(|| {
        V2_WASM_REGISTRY.with(|cell| {
            let mut registry = match cell.try_borrow_mut() {
                Ok(registry) => registry,
                Err(_) => return 0,
            };
            let mut handle = if registry.next_handle == 0 {
                1
            } else {
                registry.next_handle
            };
            while registry.slots.contains_key(&handle) {
                handle = handle.wrapping_add(1);
                if handle == 0 {
                    handle = 1;
                }
            }
            let next = handle.wrapping_add(1);
            registry.next_handle = if next == 0 { 1 } else { next };
            registry.slots.insert(
                handle,
                V2WasmSessionSlot {
                    session: V2AbiSession::new(),
                    touched_ranges_pairs: Vec::new(),
                },
            );
            handle
        })
    }) {
        Ok(handle) => handle,
        Err(_) => 0,
    }
}

/// 释放会话句柄（无效/0 句柄为 no-op）。
#[no_mangle]
pub extern "C" fn air_layout_session_free(handle: u32) {
    if handle == 0 {
        return;
    }
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = V2_WASM_REGISTRY.try_with(|cell| {
            if let Ok(mut registry) = cell.try_borrow_mut() {
                #[cfg(feature = "abi-v3")]
                if let Some(slot) = registry.slots.get_mut(&handle) {
                    invalidate_session_segments(handle, &mut slot.session);
                }
                registry.slots.remove(&handle);
            }
        });
    }));
}

/// 输入暂存缓冲指针（共享 `audit-arena` 单例 Layout 槽基址，64 字节对齐；
/// 容量见 [`air_layout_input_capacity`]）。
#[no_mangle]
pub extern "C" fn air_layout_input_ptr() -> *mut u8 {
    audit_arena::ptr(audit_arena::LAYOUT_SLOT)
}

/// 输入暂存缓冲当前字节容量（Layout 槽容量，按 64 字节对齐）。
#[no_mangle]
pub extern "C" fn air_layout_input_capacity() -> u32 {
    usize_to_u32_saturating(audit_arena::capacity(audit_arena::LAYOUT_SLOT))
}

/// 在共享 `audit-arena` 单例的 Layout 槽暂存至少 `bytes` 字节，返回 64 字节对齐槽基址。
/// 只重置 Layout 槽游标；容量按 64 字节向上取整。请求超过 64 MiB 或竞技场总上限时
/// fail-closed 返回空指针（绝不静默截断），布局、容量与游标保持不变。
/// 扩容后线性内存可能增长，宿主必须按最新 `memory.buffer` 重建视图。
#[no_mangle]
pub extern "C" fn air_layout_input_ensure_capacity(bytes: u32) -> *mut u8 {
    match audit_arena::stage_ensure(audit_arena::LAYOUT_SLOT, bytes as usize) {
        Ok(staged) => staged,
        Err(_) => ptr::null_mut(),
    }
}

/// 注册单 face FAF1 FontAsset 字节（薄封装 [`V2AbiSession::register_font_asset`]）。
#[no_mangle]
pub extern "C" fn air_layout_register_font_asset(
    handle: u32,
    font_asset_id: u32,
    faf1_ptr: *const u8,
    faf1_len: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            if font_asset_id == V2_ABI_FONT_ASSET_NONE {
                return Err(V2AbiError::InvalidFontAssetId { font_asset_id });
            }
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
            let bytes = unsafe { borrow_arena_bytes(faf1_ptr, faf1_len, "font_asset")? };
            slot.session.register_font_asset(font_asset_id, bytes)
        })
    })
}

/// 暂存（upsert）一条文本运行（薄封装 [`V2AbiSession::stage_text_run`]）。
#[no_mangle]
pub extern "C" fn air_layout_stage_text_run(handle: u32, desc_ptr: *const V2AbiTextRunDesc) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            let desc = borrow_arena_struct(desc_ptr, "text_run_desc")?;
            let input = text_run_input_from_desc_borrowed(desc)?;
            slot.session.stage_text_run_borrowed(desc.run_id, &input)
        })
    })
}

/// M242 `abi-v3`: style-row source for the shared full-tree commit path.
enum SetTreeStyleRows {
    /// Staged flat typed StyleTable inside the shared Layout slot window.
    Arena(*const u32),
    /// Handoff `STYLE_ROWS` segment borrowed from the producer buffer.
    #[cfg(feature = "abi-v3")]
    Segment(u32),
}

/// M242 `abi-v3`: resolve a handoff segment to borrowed `u32` words.
///
/// Validation order matches `audit_arena::handoff::resolve` (id/staleness →
/// kind → expected length → alignment); `Err` maps to
/// [`V2AbiError::Handoff`] (`44 + SegmentError::code()`). Zero-length
/// segments resolve to `&[]` without touching `ptr`.
#[cfg(feature = "abi-v3")]
fn borrow_handoff_words<'a>(
    segment_id: u32,
    kind: u32,
    expected_len: u32,
    align: u32,
) -> Result<&'a [u32], V2AbiError> {
    let bytes = audit_arena::handoff::resolve(segment_id, kind, expected_len, align)
        .map_err(V2AbiError::Handoff)?;
    if bytes.is_empty() {
        return Ok(&[]);
    }
    if bytes.len() % 4 != 0 {
        return Err(V2AbiError::Handoff(
            audit_arena::handoff::SegmentError::LenMismatch,
        ));
    }
    if bytes.as_ptr() as usize % 4 != 0 {
        return Err(V2AbiError::Handoff(
            audit_arena::handoff::SegmentError::Misaligned,
        ));
    }
    // SAFETY: `resolve` validated a live segment with a non-null pointer
    // aligned to at least 4 bytes and exactly `expected_len` bytes; the length
    // is a multiple of 4 and the returned slice is borrowed only for the
    // duration of the consuming call (the session copies once into its own
    // storage before returning).
    Ok(unsafe { std::slice::from_raw_parts(bytes.as_ptr() as *const u32, bytes.len() / 4) })
}

/// M242 `abi-v3`: borrow the flat typed StyleTable from a `STYLE_ROWS`
/// segment (`len == header.style_count * 512`, align 4).
#[cfg(feature = "abi-v3")]
fn borrow_style_rows_segment<'a>(
    style_count: u32,
    segment_id: u32,
) -> Result<&'a [u32], V2AbiError> {
    let count = style_count as usize;
    if count > V2_ABI_MAX_STYLES {
        return Err(V2AbiError::CapacityExceeded {
            what: "header.style_count",
            requested: count,
            limit: V2_ABI_MAX_STYLES,
        });
    }
    let expected_bytes = count
        .checked_mul(TYPED_STYLE_STRIDE_WORDS)
        .and_then(|words| words.checked_mul(4))
        .ok_or(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    if expected_bytes > V2_ABI_MAX_BYTES {
        return Err(V2AbiError::CapacityExceeded {
            what: "style_table",
            requested: expected_bytes,
            limit: V2_ABI_MAX_BYTES,
        });
    }
    let expected_len = u32::try_from(expected_bytes).map_err(|_| V2AbiError::CapacityExceeded {
        what: "style_table",
        requested: expected_bytes,
        limit: V2_ABI_MAX_BYTES,
    })?;
    borrow_handoff_words(
        segment_id,
        audit_arena::handoff::KIND_STYLE_ROWS,
        expected_len,
        4,
    )
}

/// M242 `abi-v3`: borrow and pre-validate an `STYLE_UST1` segment.
///
/// Returns `&[]` for an empty segment (clears side tables). Non-empty streams
/// must be non-canonical UST1 (`"UST1"` magic, header flag bit0 clear); legacy
/// AIRS streams, canonical UST1 streams and truncated headers are rejected
/// with [`V2_ABI_ERR_INVALID_RECORD`] (36) before the M229 parser runs.
#[cfg(feature = "abi-v3")]
fn borrow_ust1_side_tables_segment<'a>(segment_id: u32) -> Result<&'a [u32], V2AbiError> {
    let desc = audit_arena::handoff::desc(segment_id).map_err(V2AbiError::Handoff)?;
    if desc.kind != audit_arena::handoff::KIND_STYLE_UST1 {
        return Err(V2AbiError::Handoff(
            audit_arena::handoff::SegmentError::KindMismatch,
        ));
    }
    if desc.len % 4 != 0 {
        return Err(V2AbiError::Handoff(
            audit_arena::handoff::SegmentError::LenMismatch,
        ));
    }
    let words = borrow_handoff_words(
        segment_id,
        audit_arena::handoff::KIND_STYLE_UST1,
        desc.len,
        4,
    )?;
    if words.is_empty() {
        return Ok(words);
    }
    if words[0] != audit_ust1::UST1_MAGIC {
        // 2 = SideTableError::BadMagic (rejects legacy AIRS magic here).
        return Err(V2AbiError::InvalidRecord {
            what: "side_tables",
            value: 2,
        });
    }
    if words.len() < audit_ust1::UST1_HEADER_WORDS {
        // 17 = SideTableError::Ust1Truncated.
        return Err(V2AbiError::InvalidRecord {
            what: "side_tables",
            value: 17,
        });
    }
    if words[4] & audit_ust1::FLAG_CANONICAL_SORTED_ROWS != 0 {
        // 18 = SideTableError::Ust1Invalid (canonical UST1 rejected, I3).
        return Err(V2AbiError::InvalidRecord {
            what: "side_tables",
            value: 18,
        });
    }
    Ok(words)
}

#[allow(clippy::too_many_arguments)]
fn set_tree_export_impl(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
    style_rows: SetTreeStyleRows,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            let header = borrow_arena_struct(header_ptr, "header")?;
            header.validate_full()?;
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；borrow_node_columns 校验
            // 空/对齐/容量上限/槽窗口。
            let columns = unsafe {
                borrow_node_columns(
                    header.node_count,
                    parent_index,
                    style_id,
                    flags,
                    text_run_id,
                    intrinsic_w,
                    intrinsic_h,
                    col_span,
                    row_span,
                    external_node_id,
                )?
            };
            let flat_styles: &[u32] = match style_rows {
                // SAFETY: 同上；借用扁平 StyleTable 直接解析，不复制成中间 Vec。
                SetTreeStyleRows::Arena(style_table) => unsafe {
                    borrow_flat_style_table(style_table, header.style_count)?
                },
                // M242 `abi-v3`: handoff 借用的 `&[u32]` 行直接传给会话，
                // 提交时一次性拷入 `style_raw_words`（无中间 Vec）。
                #[cfg(feature = "abi-v3")]
                SetTreeStyleRows::Segment(segment_id) => {
                    borrow_style_rows_segment(header.style_count, segment_id)?
                }
            };
            slot.session
                .set_tree_flat_styles_borrowed(header, columns, flat_styles)?;
            slot.touched_ranges_pairs.clear();
            Ok(())
        })
    })
}

/// 全量建树（Header + 节点 9 列 SoA + 扁平 typed StyleTable）。
///
/// 参数布局：`header_ptr` 指向 12 word [`V2AbiHeader`]（48 B）；`parent_index`(i32)、
/// `style_id`/`flags`/`text_run_id`/`external_node_id`(u32)、`intrinsic_w`/`intrinsic_h`(f32)、
/// `col_span`/`row_span`(u16) 为 `header.node_count` 长度的 SoA 列；
/// `style_table` 指向 `header.style_count * 128` 个 u32 的扁平 StyleRecord v2 表。
/// 成功返回 [`V2_ABI_ERR_OK`]（0），失败返回稳定错误码且会话逐位不变。
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_layout_set_tree(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
    style_table: *const u32,
) -> u32 {
    set_tree_export_impl(
        handle,
        header_ptr,
        parent_index,
        style_id,
        flags,
        text_run_id,
        intrinsic_w,
        intrinsic_h,
        col_span,
        row_span,
        external_node_id,
        SetTreeStyleRows::Arena(style_table),
    )
}

/// [`air_layout_set_tree`] 的显式扁平 StyleTable 别名（参数与语义完全相同）。
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_layout_set_tree_flat_styles(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
    style_table: *const u32,
) -> u32 {
    set_tree_export_impl(
        handle,
        header_ptr,
        parent_index,
        style_id,
        flags,
        text_run_id,
        intrinsic_w,
        intrinsic_h,
        col_span,
        row_span,
        external_node_id,
        SetTreeStyleRows::Arena(style_table),
    )
}

/// M242 `abi-v3`: full tree commit with the flat typed StyleTable borrowed from
/// an `audit_arena::handoff` `STYLE_ROWS` segment instead of the Layout slot.
///
/// `header_ptr` and the 9 node column pointers are validated/borrowed from the
/// shared Layout slot window exactly like [`air_layout_set_tree`]. The style
/// rows are resolved with `handoff::resolve(style_segment_id, KIND_STYLE_ROWS,
/// header.style_count * 512, 4)` and passed to the session as a borrowed
/// `&[u32]` slice (no intermediate `Vec`; the session copies once into its own
/// `style_raw_words`). Segment errors return
/// `44 + SegmentError::code()` (`45..=54`, [`V2_ABI_ERR_HANDOFF_BASE`] = 44).
/// Any failure leaves the session bit-identical.
#[cfg(feature = "abi-v3")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_layout_set_tree_from_segments(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    parent_index: *const i32,
    style_id: *const u32,
    flags: *const u32,
    text_run_id: *const u32,
    intrinsic_w: *const f32,
    intrinsic_h: *const f32,
    col_span: *const u16,
    row_span: *const u16,
    external_node_id: *const u32,
    style_segment_id: u32,
) -> u32 {
    set_tree_export_impl(
        handle,
        header_ptr,
        parent_index,
        style_id,
        flags,
        text_run_id,
        intrinsic_w,
        intrinsic_h,
        col_span,
        row_span,
        external_node_id,
        SetTreeStyleRows::Segment(style_segment_id),
    )
}

/// 应用节点/样式/文本增量（薄封装 [`V2AbiSession::apply_delta`]；描述符布局见
/// [`V2AbiDeltaDesc`]）。成功清空旧输出（需重新 relayout）；失败逐位不变。
#[no_mangle]
pub extern "C" fn air_layout_apply_delta(
    handle: u32,
    delta_ptr: *const V2AbiDeltaDesc,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            let desc = borrow_arena_struct(delta_ptr, "delta_desc")?;
            let delta = delta_from_desc_borrowed(desc)?;
            slot.session.apply_delta_borrowed(delta)?;
            slot.touched_ranges_pairs.clear();
            Ok(())
        })
    })
}

/// 按完整 Header（viewport/scroll/dpr + 计数）与额外 dirty 行重排。
/// `header_ptr` 指向 12 word [`V2AbiHeader`]；`dirty_ptr/count` 为 u32 dirty 行号表
/// （`count == 0` 时忽略指针）。
#[no_mangle]
pub extern "C" fn air_layout_relayout(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    dirty_ptr: *const u32,
    dirty_count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            let header = borrow_arena_struct(header_ptr, "header")?;
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
            let dirty = unsafe { borrow_dirty_rows(dirty_ptr, dirty_count)? };
            slot.session.relayout(header, dirty)?;
            refresh_touched_ranges_cache(slot);
            Ok(())
        })
    })
}

/// 便捷重排：保留最近一次 Header 的计数/font_asset_id，以标量替换 viewport/scroll/dpr
/// （薄封装 [`V2AbiSession::relayout_viewport`]）。
#[no_mangle]
pub extern "C" fn air_layout_relayout_viewport(
    handle: u32,
    dirty_ptr: *const u32,
    dirty_count: u32,
    viewport_w: f32,
    viewport_h: f32,
    scroll_x: f32,
    scroll_y: f32,
    dpr: f32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/上限/槽窗口。
            let dirty = unsafe { borrow_dirty_rows(dirty_ptr, dirty_count)? };
            slot.session
                .relayout_viewport(dirty, viewport_w, viewport_h, scroll_x, scroll_y, dpr)?;
            refresh_touched_ranges_cache(slot);
            Ok(())
        })
    })
}

/// 节点输出行只读指针（`count * 136` 字节；无效句柄或空表返回 null）。
/// 仅在下一次修改该会话的导出调用之前有效。
#[no_mangle]
pub extern "C" fn air_layout_output_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let rows = slot.session.output_rows();
        if rows.is_empty() {
            ptr::null()
        } else {
            rows.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// 节点输出行数（无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_output_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.output_rows().len())
    })
    .unwrap_or(0)
}

/// 行表只读指针（`count * 40` 字节；无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_lines_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let lines = slot.session.output_lines();
        if lines.is_empty() {
            ptr::null()
        } else {
            lines.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// 行表行数（无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_lines_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.output_lines().len())
    })
    .unwrap_or(0)
}

/// M205 `abi-v2` (CAP_TEXT): set session text options. `flags` bit0
/// `V2_TEXT_OPT_RUST_PIPELINE`, bit1 `V2_TEXT_OPT_EMIT_GLYPHS`; bits 2..31 are
/// rejected with `V2_ABI_ERR_INVALID_TEXT_OPTIONS` (41). Returns 0 on success,
/// 32 for an invalid handle.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_set_text_options(handle: u32, flags: u32) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            slot.session.set_text_options(flags)
        })
    })
}

/// M205 `abi-v2`: `LayoutGlyphRow` byte stride (64).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_glyphs_stride() -> u32 {
    V2_ABI_GLYPH_STRIDE_BYTES as u32
}

/// M205 `abi-v2`: glyph row count (0 invalid handle / option off / no text).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_glyphs_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| slot.session.glyph_row_count()).unwrap_or(0)
}

/// M205 `abi-v2`: glyph rows pointer (`count * 64` bytes; null for invalid
/// handle or empty table). Valid until the next mutating call on the session
/// or memory.grow.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_glyphs_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let rows = slot.session.glyph_rows();
        if rows.is_empty() {
            ptr::null()
        } else {
            rows.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// M205 `abi-v2`: normalized visual text buffer pointer (UTF-8; null for
/// invalid handle or empty buffer).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_text_out_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let bytes = slot.session.text_out();
        if bytes.is_empty() {
            ptr::null()
        } else {
            bytes.as_ptr()
        }
    })
    .unwrap_or(ptr::null())
}

/// M205 `abi-v2`: normalized visual text buffer byte length (0 none/invalid).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_layout_text_out_len(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.text_out().len())
    })
    .unwrap_or(0)
}

/// sticky 表只读指针（`count * 64` 字节；行布局见 [`V2_ABI_STICKY_STRIDE_BYTES`]；
/// 无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_sticky_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let words = slot.session.sticky_row_words();
        if words.is_empty() {
            ptr::null()
        } else {
            words.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// sticky 表行数（无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_sticky_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| slot.session.sticky_row_count()).unwrap_or(0)
}

/// M423 `sticky-v1`: displacement table row stride in u32 words (= 4; each row
/// is `[node_row u32, dx f32 bits, dy f32 bits, flags u32]`, 16 B).
#[cfg(feature = "sticky-v1")]
#[no_mangle]
pub extern "C" fn air_layout_sticky_disp_stride_u32() -> u32 {
    crate::sticky_v1::STICKY_DISP_STRIDE_U32
}

/// M423 `sticky-v1`: displacement table row count (one row per output row of
/// the last successful relayout; 0 for invalid handle or no output yet).
#[cfg(feature = "sticky-v1")]
#[no_mangle]
pub extern "C" fn air_layout_sticky_disp_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| slot.session.sticky_disp_row_count()).unwrap_or(0)
}

/// M423 `sticky-v1`: displacement table read-only pointer (`count * 16` B;
/// null for invalid handle or empty table). Valid until the next mutating call
/// on the session or memory.grow.
#[cfg(feature = "sticky-v1")]
#[no_mangle]
pub extern "C" fn air_layout_sticky_disp_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let words = slot.session.sticky_disp_words();
        if words.is_empty() {
            ptr::null()
        } else {
            words.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// M423 `sticky-v1`: stage per-output-row scroll/viewport rows and re-solve
/// the sticky displacement table without reflowing or bumping the layout
/// output generation.
///
/// `rows_ptr` points to `row_count * 8` u32 words in the shared Layout slot
/// arena (`[node_row u32, scroll_x f32, scroll_y f32, view_x f32, view_y f32,
/// view_w f32, view_h f32, flags u32]` per row). `row_count == 0` clears the
/// per-row overrides and falls back to the header scroll/viewport. Otherwise
/// `row_count` must equal the output row count of the last successful relayout
/// and every row's `node_row` must equal its index; all f32 fields must be
/// finite, `view_w`/`view_h` >= 0 and `flags` == 0.
///
/// Status: `0` ok; `32` invalid handle; `29`/`30`/`43` null/misaligned/out-of-
/// arena pointer; `31` capacity exceeded; `36` invalid row/count (`INVALID_RECORD`,
/// atomic keep-old); `40` sticky solver error (atomic keep-old).
#[cfg(feature = "sticky-v1")]
#[no_mangle]
pub extern "C" fn air_layout_sticky_set_scroll(
    handle: u32,
    rows_ptr: *const u32,
    row_count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            if row_count == 0 {
                return slot.session.set_sticky_scroll(&[]);
            }
            if row_count as usize > V2_ABI_MAX_NODES {
                return Err(V2AbiError::CapacityExceeded {
                    what: "sticky_scroll.rows",
                    requested: row_count as usize,
                    limit: V2_ABI_MAX_NODES,
                });
            }
            let word_count = row_count
                .checked_mul(crate::sticky_v1::STICKY_SCROLL_STRIDE_WORDS)
                .ok_or(V2AbiError::CapacityExceeded {
                    what: "sticky_scroll.rows",
                    requested: row_count as usize,
                    limit: V2_ABI_MAX_NODES,
                })?;
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；borrow_arena_slice
            // 校验空/对齐/上限/槽窗口。
            let words: &[u32] =
                unsafe { borrow_arena_slice(rows_ptr, word_count, "sticky_scroll.rows")? };
            slot.session.set_sticky_scroll(words)
        })
    })
}

/// resolved clip 几何表只读指针（可变长 little-endian word 记录流；记录头/载荷布局见
/// [`V2_ABI_CLIP_HEADER_WORDS`] 与 [`V2_ABI_CLIP_SHAPE_KIND_*`]；无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_clip_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let words = slot.session.clip_table_words();
        if words.is_empty() {
            ptr::null()
        } else {
            words.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// resolved clip 几何表行数（可变长记录个数；无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_clip_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.clip_entry_count())
    })
    .unwrap_or(0)
}

/// 伪盒元数据表只读指针（每输出行 12 字节 [`V2_ABI_PSEUDO_STRIDE_BYTES`]；行数 =
/// `air_layout_output_count`；无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_pseudo_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let words = slot.session.pseudo_row_words();
        if words.is_empty() {
            ptr::null()
        } else {
            words.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// 伪盒元数据表行数（= 输出行数；无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_pseudo_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(
            slot.session.pseudo_row_words().len() / V2_ABI_PSEUDO_STRIDE_WORDS,
        )
    })
    .unwrap_or(0)
}

/// 设置按原始节点行号索引的 `::before` / `::after` 伪元素规格表
/// （`count * 32` 字节 [`V2AbiPseudoSpecDesc`]；`count == 0` 清空，忽略指针）。
/// 成功后下次 `relayout` 经 `layout::pseudo_box::synthesize_pseudo_rows` 展开伪盒行。
#[no_mangle]
pub extern "C" fn air_layout_set_pseudo_specs(
    handle: u32,
    descs_ptr: *const V2AbiPseudoSpecDesc,
    count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            let limit = V2_ABI_MAX_NODES.saturating_mul(2);
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；borrow_counted 校验上限/空/对齐/槽窗口。
            let descs: &[V2AbiPseudoSpecDesc] =
                unsafe { borrow_counted(descs_ptr, count, limit, "pseudo_specs")? };
            let node_count = slot.session.node_count();
            let mut specs = vec![OriginPseudoSpecs::default(); node_count];
            let mut seen: FxHashSet<(u32, u32)> = FxHashSet::default();
            for desc in descs {
                let origin = desc.origin_row as usize;
                if origin >= node_count {
                    return Err(V2AbiError::InvalidRecord {
                        what: "pseudo_origin_row",
                        value: desc.origin_row,
                    });
                }
                if desc.display_none > 1 {
                    return Err(V2AbiError::InvalidRecord {
                        what: "pseudo_display_none",
                        value: desc.display_none,
                    });
                }
                let slot_ref = match desc.kind {
                    PSEUDO_KIND_BEFORE => &mut specs[origin].before,
                    PSEUDO_KIND_AFTER => &mut specs[origin].after,
                    other => {
                        return Err(V2AbiError::InvalidRecord {
                            what: "pseudo_kind",
                            value: other,
                        });
                    }
                };
                if !seen.insert((desc.origin_row, desc.kind)) {
                    return Err(V2AbiError::InvalidRecord {
                        what: "pseudo_duplicate_kind",
                        value: desc.origin_row,
                    });
                }
                *slot_ref = Some(PseudoBoxSpec {
                    style_id: desc.style_id,
                    text_run_id: if desc.text_run_id == NONE_TEXT_RUN {
                        None
                    } else {
                        Some(desc.text_run_id)
                    },
                    display_none: desc.display_none == 1,
                    flags_extra: desc.flags_extra,
                    intrinsic_w: desc.intrinsic_w,
                    intrinsic_h: desc.intrinsic_h,
                });
            }
            slot.session.set_pseudo_specs(&specs)
        })
    })
}

/// 设置 clipShapes 侧表（typed style word 111 ref 为 1-based 下标；word 0 = 无侧表行）。
///
/// `words` 为 little-endian u32 word 流：空流表示清空；否则 `word[0] = shape_count`，
/// 随后逐 shape 编码：
/// - `kind`：0 None / 1 Inset / 2 Rect / 3 Xywh / 4 Circle / 5 Ellipse / 6 Polygon；
/// - Inset/Rect/Xywh：4×length，`round_mode`（0 无 / 1 仅 horizontal / 2 horizontal+vertical），
///   非 0 时 4×length horizontal，mode==2 时再 4×length vertical；
/// - Circle：radius + position；Ellipse：radius×2 + position；Polygon：fill_rule(0/1) +
///   point_count + point_count×2×length；
/// - length = `[unit(0=px,1=%), f32 bits]`；radius = `[0..=4, 若 0 再 length]`；
///   position 轴分量 = `[0=keyword + code, 1=length, 2=keyword + code + length]`，
///   keyword code：0 left / 1 center / 2 right / 3 top / 4 bottom。
/// 格式错误返回 [`V2_ABI_ERR_INVALID_RECORD`]，不改变已注册形状。
#[no_mangle]
pub extern "C" fn air_layout_set_clip_shapes(
    handle: u32,
    words_ptr: *const u32,
    word_count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/字节上限/槽窗口
            // （word_count 个 u32），解析直接借用切片。
            let words: &[u32] =
                unsafe { borrow_arena_slice(words_ptr, word_count, "clip_shapes")? };
            let shapes = parse_clip_shape_words(words)?;
            slot.session.set_clip_shapes(&shapes)
        })
    })
}

/// 注册 ABI v2 布局侧表（grid 模板/放置、table 属性与 raw display 覆盖）。
///
/// `words_ptr` 指向 `word_count` 个 u32 word（格式见 `layout::side_tables` 模块文档与
/// `docs/ARCHITECTURE-NO-COMPROMISE.md` 侧表契约），按 word 0 分发两种线格式：
/// - **UST1（规范格式）**：word 0 = magic `0x3154_5355`（"UST1"），12 表 + 单字符串池 + FNV-1a
///   校验和；行由 StyleRecord v2 侧表 ref words（transforms 110 / gridTracks 115 /
///   textExtras 117 / tableStyles 118 等 108..119）寻址。严格 fail-closed：未知/更新版本、
///   截断、校验和/目录/行/字符串/规范规则错误、越界 ref words 与 StyleTable 非 128-word
///   步长一律返回 `V2_ABI_ERR_INVALID_RECORD` 且保留旧侧表；relayout 前同样校验 ref 范围。
/// - **AIRS（legacy 测试专用）**：word 0 = magic `0x4149_5253`（"AIRS"），word 1 = version 1，
///   word 2 = record_count；按 `style_id` 键控的字段流。
///
/// `word_count == 0`（或 UST1/AIRS header `record_count == 0`）清空侧表。格式非法、未知字段、
/// 重复 style/field、非有限 f32、尾部多余 word 一律返回 `V2_ABI_ERR_INVALID_RECORD`
/// 且不修改已注册侧表；成功返回 `V2_ABI_ERR_OK`。
#[no_mangle]
pub extern "C" fn air_layout_set_side_tables(
    handle: u32,
    words_ptr: *const u32,
    word_count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            // SAFETY: 调用方保证 arena 切片存活期间不扩容；内部校验空/对齐/字节上限/槽窗口
            // （word_count 个 u32），侧表解析直接借用切片。
            let words: &[u32] =
                unsafe { borrow_arena_slice(words_ptr, word_count, "side_tables")? };
            slot.session.set_side_tables_words(words)
        })
    })
}

/// M242 `abi-v3`: resolve a live handoff `STYLE_UST1` segment (kind 2) and feed
/// its borrowed u32 words to the M229 UST1 side-table parser
/// ([`V2AbiSession::set_side_tables_words`]).
///
/// Validation order: id/staleness → kind (`KIND_STYLE_UST1`) → byte length
/// multiple of 4 (`LenMismatch`) → alignment 4 (`Misaligned`); errors map to
/// `44 + SegmentError::code()` (`45..=54`). An empty segment clears the side
/// tables (mirrors `air_layout_set_side_tables(handle, NULL, 0)`). A non-empty
/// stream must be non-canonical UST1 (`"UST1"` magic, header flag bit0 clear);
/// legacy AIRS streams, canonical UST1 streams and malformed/truncated UST1
/// streams return [`V2_ABI_ERR_INVALID_RECORD`] (36) and leave the session
/// bit-identical (atomic keep-old).
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_layout_set_side_tables_ust1_from_segment(
    handle: u32,
    segment_id: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            invalidate_session_segments(handle, &mut slot.session);
            let words = borrow_ust1_side_tables_segment(segment_id)?;
            slot.session.set_side_tables_words(words)
        })
    })
}

/// M462 `hooks-v1`: row stride (u32 words) of the typed layout extras table
/// (`air_layout_set_layout_extras` rows; 16 words = 64 B per style row).
#[cfg(feature = "hooks-v1")]
#[no_mangle]
pub extern "C" fn air_layout_layout_extras_stride_u32() -> u32 {
    crate::layout::extras::LAYOUT_EXTRAS_STRIDE_U32
}

/// M462 `hooks-v1`: install the typed layout extras table (one row per style
/// row) carrying the per-node hook outputs the JS layout adapter previously
/// folded itself: margin-auto bits, table span col/row, text style codes
/// (fontStyle / wordBreak / overflowWrap) + lineHeightPx, math-length
/// decomposition rows (flat table + per-row range) and pseudo content string
/// refs.
///
/// `words_ptr` points to a little-endian u32 word stream in the shared Layout
/// slot arena: 6-word header (magic "EXTR" = `0x5254_5845`, version 1,
/// row_count == argument, math_row_count, string_count, reserved 0) +
/// `row_count * 16` row words + `math_row_count * 12` math words +
/// `string_count` length-prefixed UTF-8 strings (format in
/// [`crate::layout::extras`]). `row_count == 0` clears the table.
///
/// Status: `0` ok; `32` invalid handle; `29`/`30`/`43` null/misaligned/out-of-
/// arena pointer; `31` capacity exceeded; `36` invalid record (`INVALID_RECORD`,
/// atomic keep-old).
#[cfg(feature = "hooks-v1")]
#[no_mangle]
pub extern "C" fn air_layout_set_layout_extras(
    handle: u32,
    words_ptr: *const u32,
    row_count: u32,
) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            invalidate_sticky_v1_session(handle, &mut slot.session);
            #[cfg(feature = "abi-v3")]
            invalidate_session_segments(handle, &mut slot.session);
            if row_count == 0 {
                slot.session.clear_layout_extras();
                return Ok(());
            }
            let table = decode_layout_extras_from_arena(words_ptr, row_count)?;
            slot.session.set_layout_extras(table);
            Ok(())
        })
    })
}

/// M462 `hooks-v1`: decode the arena-backed layout extras stream (header +
/// rows + math + string pool) with fail-closed length/bounds validation.
#[cfg(feature = "hooks-v1")]
fn decode_layout_extras_from_arena(
    words_ptr: *const u32,
    row_count: u32,
) -> Result<LayoutExtrasTable, V2AbiError> {
    use crate::layout::extras::{
        decode_layout_extras_words, LayoutExtrasError, LAYOUT_EXTRAS_HEADER_WORDS,
        LAYOUT_EXTRAS_MAGIC, LAYOUT_EXTRAS_MATH_STRIDE_WORDS, LAYOUT_EXTRAS_MAX_MATH_ROWS,
        LAYOUT_EXTRAS_MAX_ROWS, LAYOUT_EXTRAS_MAX_STRINGS, LAYOUT_EXTRAS_MAX_STRING_BYTES,
        LAYOUT_EXTRAS_STRIDE_WORDS, LAYOUT_EXTRAS_VERSION,
    };
    let invalid = |what: &'static str, value: u32| V2AbiError::InvalidRecord { what, value };
    // SAFETY: 调用方保证 arena 切片存活期间不扩容；borrow_arena_slice 校验空/对齐/字节上限/槽窗口。
    let header: &[u32] = unsafe {
        borrow_arena_slice(
            words_ptr,
            LAYOUT_EXTRAS_HEADER_WORDS as u32,
            "layout_extras.header",
        )?
    };
    if header[0] != LAYOUT_EXTRAS_MAGIC {
        return Err(invalid("layout_extras", 2));
    }
    if header[1] != LAYOUT_EXTRAS_VERSION {
        return Err(invalid("layout_extras", 3));
    }
    if header[2] != row_count {
        return Err(invalid("layout_extras", 4));
    }
    let math_row_count = header[3] as usize;
    let string_count = header[4] as usize;
    if row_count as usize > LAYOUT_EXTRAS_MAX_ROWS
        || math_row_count > LAYOUT_EXTRAS_MAX_MATH_ROWS
        || string_count > LAYOUT_EXTRAS_MAX_STRINGS
    {
        return Err(V2AbiError::CapacityExceeded {
            what: "layout_extras",
            requested: (row_count as usize).max(math_row_count).max(string_count),
            limit: LAYOUT_EXTRAS_MAX_ROWS,
        });
    }
    let mut total = LAYOUT_EXTRAS_HEADER_WORDS
        .checked_add(row_count as usize * LAYOUT_EXTRAS_STRIDE_WORDS)
        .and_then(|value| {
            value.checked_add(math_row_count * LAYOUT_EXTRAS_MATH_STRIDE_WORDS)
        })
        .ok_or(V2AbiError::CapacityExceeded {
            what: "layout_extras",
            requested: usize::MAX,
            limit: V2_ABI_MAX_BYTES,
        })?;
    let mut cursor = total;
    for _ in 0..string_count {
        let length_word: &[u32] =
            unsafe { borrow_arena_slice(words_ptr.add(cursor), 1, "layout_extras.strings")? };
        let byte_len = length_word[0] as usize;
        if byte_len > LAYOUT_EXTRAS_MAX_STRING_BYTES {
            return Err(invalid("layout_extras", 6));
        }
        cursor = cursor
            .checked_add(1)
            .and_then(|value| value.checked_add(byte_len))
            .ok_or(V2AbiError::CapacityExceeded {
                what: "layout_extras",
                requested: usize::MAX,
                limit: V2_ABI_MAX_BYTES,
            })?;
    }
    total = cursor;
    if total.checked_mul(4).map_or(true, |bytes| bytes > V2_ABI_MAX_BYTES) {
        return Err(V2AbiError::CapacityExceeded {
            what: "layout_extras",
            requested: total.saturating_mul(4),
            limit: V2_ABI_MAX_BYTES,
        });
    }
    let words: &[u32] =
        unsafe { borrow_arena_slice(words_ptr, total as u32, "layout_extras")? };
    decode_layout_extras_words(words, row_count).map_err(|error: LayoutExtrasError| {
        invalid("layout_extras", error.code())
    })
}

// ---------------------------------------------------------------------------
// M247 `abi-v3` handoff producer
// ---------------------------------------------------------------------------

/// M247 `abi-v3`: invalidate every live layout handoff segment of `handle` and
/// drop the cached segment ids (fail-closed at entry of every mutating handle
/// export, including when the mutation later fails).
#[cfg(feature = "abi-v3")]
fn invalidate_session_segments(handle: u32, session: &mut V2AbiSession) {
    let _ = audit_arena::handoff::invalidate_owner(audit_arena::ArenaSlot::Layout, handle);
    session.segment_ids = [0; 9];
}

/// M423 `sticky-v1`: invalidate the per-row sticky displacement table at the
/// entry of every mutating handle export (mirrors `invalidate_session_segments`;
/// fail-closed even when the mutation later fails). No-op when `sticky-v1` is
/// off.
#[inline]
fn invalidate_sticky_v1_session(_handle: u32, _session: &mut V2AbiSession) {
    #[cfg(feature = "sticky-v1")]
    _session.clear_sticky_v1_displacements();
}

/// M247 `abi-v3`: fail-closed byte length conversion (`count * stride` must fit
/// `u32`; otherwise `InvalidArgument`).
#[cfg(feature = "abi-v3")]
fn segment_byte_len(
    count: usize,
    stride: usize,
) -> Result<u32, audit_arena::handoff::SegmentError> {
    count
        .checked_mul(stride)
        .and_then(|bytes| u32::try_from(bytes).ok())
        .ok_or(audit_arena::handoff::SegmentError::InvalidArgument)
}

/// M247 `abi-v3`: segment pointer (`null` for empty slices; never dereferenced
/// for zero length).
#[cfg(feature = "abi-v3")]
fn segment_ptr<T>(slice: &[T]) -> *const u8 {
    if slice.is_empty() {
        std::ptr::null()
    } else {
        slice.as_ptr() as *const u8
    }
}

/// M247 `abi-v3`: build the 9 layout handoff [`audit_arena::handoff::SegmentSpec`]
/// descriptors (publish order: rows, lines, glyphs, text_out, sticky, pseudo,
/// clip_words, tree_links, children) from the session-owned output buffers.
#[cfg(feature = "abi-v3")]
fn layout_segment_specs(
    handle: u32,
    session: &V2AbiSession,
) -> Result<[audit_arena::handoff::SegmentSpec; 9], audit_arena::handoff::SegmentError> {
    use audit_arena::handoff::SegmentSpec;
    let generation = session.output_generation;
    let spec = |kind: u32, ptr: *const u8, len: u32, align: u32| {
        SegmentSpec::new(
            audit_arena::ArenaSlot::Layout,
            audit_arena::handoff::OWNER_NS_LAYOUT,
            handle,
            generation,
            kind,
            ptr,
            len,
            align,
        )
    };

    let rows = session.output_rows();
    let rows_len = segment_byte_len(rows.len(), V2_ABI_OUTPUT_STRIDE_BYTES)?;
    let lines = session.output_lines();
    let lines_len = segment_byte_len(lines.len(), V2_ABI_LINE_STRIDE_BYTES)?;
    let glyphs = session.glyph_rows();
    let glyphs_len = segment_byte_len(glyphs.len(), V2_ABI_GLYPH_STRIDE_BYTES)?;
    let text_out = session.text_out();
    let text_out_len = segment_byte_len(text_out.len(), 1)?;
    let sticky = session.sticky_row_words();
    let sticky_len = segment_byte_len(sticky.len(), 4)?;
    let pseudo = session.pseudo_row_words();
    let pseudo_len = segment_byte_len(pseudo.len(), 4)?;
    let clip = session.clip_table_words();
    let clip_len = segment_byte_len(clip.len(), 4)?;
    let tree_links = session.tree_links_words();
    let tree_links_len = segment_byte_len(tree_links.len(), 4)?;
    let children = session.children_csr_words();
    let children_len = segment_byte_len(children.len(), 4)?;

    Ok([
        spec(
            audit_arena::handoff::KIND_LAYOUT_ROWS,
            segment_ptr(rows),
            rows_len,
            V2_ABI_SEGMENT_ALIGN_ROWS,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_LINES,
            segment_ptr(lines),
            lines_len,
            V2_ABI_SEGMENT_ALIGN_LINES,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_GLYPHS,
            segment_ptr(glyphs),
            glyphs_len,
            V2_ABI_SEGMENT_ALIGN_GLYPHS,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_TEXT_OUT,
            segment_ptr(text_out),
            text_out_len,
            V2_ABI_SEGMENT_ALIGN_TEXT_OUT,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_STICKY,
            segment_ptr(sticky),
            sticky_len,
            V2_ABI_SEGMENT_ALIGN_STICKY,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_PSEUDO,
            segment_ptr(pseudo),
            pseudo_len,
            V2_ABI_SEGMENT_ALIGN_PSEUDO,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_CLIP_WORDS,
            segment_ptr(clip),
            clip_len,
            V2_ABI_SEGMENT_ALIGN_CLIP_WORDS,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_TREE_LINKS,
            segment_ptr(tree_links),
            tree_links_len,
            V2_ABI_SEGMENT_ALIGN_TREE_LINKS,
        ),
        spec(
            audit_arena::handoff::KIND_LAYOUT_CHILDREN,
            segment_ptr(children),
            children_len,
            V2_ABI_SEGMENT_ALIGN_CHILDREN,
        ),
    ])
}

/// M247 `abi-v3`: publish all 9 layout segments atomically via
/// `audit_arena::handoff::publish_batch`, storing the new ids on success.
///
/// Fail-closed: `SessionNotReady` (33) when no successful relayout output
/// exists; `Handoff(LenMismatch)` (47) when the output row count differs from
/// the base node count (pseudo-expanded rows), so `LAYOUT_TREE_LINKS` cannot be
/// built; `Handoff(err)` (`44 + code`) when `publish_batch` rejects the batch
/// (prior live segments of this owner stay untouched).
#[cfg(feature = "abi-v3")]
fn publish_session_segments(handle: u32, session: &mut V2AbiSession) -> Result<(), V2AbiError> {
    if !session.has_output() {
        return Err(V2AbiError::SessionNotReady);
    }
    if session.output_rows().len() != session.node_count() {
        return Err(V2AbiError::Handoff(
            audit_arena::handoff::SegmentError::LenMismatch,
        ));
    }
    let specs = layout_segment_specs(handle, session).map_err(V2AbiError::Handoff)?;
    let ids = audit_arena::handoff::publish_batch(&specs).map_err(V2AbiError::Handoff)?;
    let mut next = [0u32; 9];
    for (slot, id) in next.iter_mut().zip(ids.iter()) {
        *slot = *id;
    }
    session.segment_ids = next;
    Ok(())
}

/// M247 `abi-v3`: atomically publish the last successful relayout outputs as
/// the 9 layout handoff segments: `LAYOUT_ROWS` (3, 136 B rows, align 8),
/// `LAYOUT_LINES` (4, 40 B rows, align 4), `LAYOUT_GLYPHS` (5, 64 B rows,
/// align 8), `LAYOUT_TEXT_OUT` (6, UTF-8 bytes, align 1), `LAYOUT_STICKY` (8,
/// 64 B rows, align 4), `LAYOUT_PSEUDO` (9, 12 B rows, align 4),
/// `LAYOUT_CLIP_WORDS` (10, u32 words, align 4), `LAYOUT_TREE_LINKS` (11,
/// 48 B = 12 u32 render node rows, align 4) and `LAYOUT_CHILDREN` (12, u32
/// children CSR, align 4).
///
/// Owner: `(ArenaSlot::Layout, OWNER_NS_LAYOUT, handle, output_generation)`.
/// Empty buffers are published with `ptr = 0, len = 0`. Publishing again at the
/// same generation atomically replaces the owner's whole segment set (prior ids
/// become stale); a new `relayout` bumps `output_generation` and invalidates
/// prior segments.
///
/// Status: `0` ok; `32` invalid handle; `33` no output yet
/// ([`V2_ABI_ERR_SESSION_NOT_READY`]); `44 + SegmentError::code()` (`45..=54`)
/// on handoff failure (`publish_batch` is atomic: prior segments/ids stay).
/// Output rows != base node count (pseudo-expanded rows) fails closed with
/// `44 + LenMismatch` (47).
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_layout_publish_segments(handle: u32) -> u32 {
    ffi_status(|| {
        with_wasm_session(handle, |slot| {
            publish_session_segments(handle, &mut slot.session)
        })
    })
}

/// M247 `abi-v3`: current live handoff segment id for `handle` and `kind`
/// (`3..=6`, `8..=12`); `0` when none was published, the stored segment is
/// stale/released/not owned by this handle, or the handle/kind is invalid.
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_layout_segment_id(handle: u32, kind: u32) -> u32 {
    let slot_index = match layout_segment_slot(kind) {
        Some(index) => index,
        None => return 0,
    };
    with_wasm_session_ref(handle, |slot| {
        let id = slot.session.segment_ids[slot_index];
        if id == 0 {
            return 0;
        }
        match audit_arena::handoff::desc(id) {
            Ok(desc)
                if desc.kind == kind
                    && desc.owner_handle == handle
                    && desc.slot == audit_arena::ArenaSlot::Layout.index() as u32 =>
            {
                id
            }
            _ => 0,
        }
    })
    .unwrap_or(0)
}

/// touched 行号表只读指针（u32 行号，stride 4；无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_touched_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        let rows = slot.session.touched_rows();
        if rows.is_empty() {
            ptr::null()
        } else {
            rows.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// touched 行号数（无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_touched_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.touched_rows().len())
    })
    .unwrap_or(0)
}

/// touched 子树区间表只读指针（u32 `[start, end]` 对，stride 8；无效句柄或空表返回 null）。
#[no_mangle]
pub extern "C" fn air_layout_touched_ranges_ptr(handle: u32) -> *const u8 {
    with_wasm_session_ref(handle, |slot| {
        if slot.touched_ranges_pairs.is_empty() {
            ptr::null()
        } else {
            slot.touched_ranges_pairs.as_ptr() as *const u8
        }
    })
    .unwrap_or(ptr::null())
}

/// touched 子树区间数（无效句柄返回 0）。
#[no_mangle]
pub extern "C" fn air_layout_touched_range_count(handle: u32) -> u32 {
    with_wasm_session_ref(handle, |slot| {
        usize_to_u32_saturating(slot.session.touched_ranges().len())
    })
    .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// M591 math-expr-v1: native CSS math-expression overrides
// ---------------------------------------------------------------------------

/// Install (or clear) the process/instance-wide native math-expression
/// override table (`math-expr-v1`; MXM1 v1 byte stream, format in
/// [`crate::v2_layout_driver::decode_mxm1_stream`]).
///
/// `ptr` points to `len` bytes readable in wasm linear memory. The bytes are
/// copied immediately with a read-only `slice::from_raw_parts` into an owned
/// `Vec<u8>` (never `Vec::from_raw_parts` over caller memory); `ptr` is never
/// retained. `len == 0` clears all math overrides cleanly (any `ptr`, including
/// null, is accepted) so stale math never leaks between frames.
///
/// Status: `0` ok; `29` (`V2_ABI_ERR_NULL_POINTER`) null pointer with `len > 0`;
/// `31` (`V2_ABI_ERR_CAPACITY_EXCEEDED`) `len > V2_ABI_MAX_BYTES`; `55 + code`
/// (`56..=71`, [`V2_ABI_ERR_MATH_EXPR_BASE`]) malformed MXM1 stream (bad magic,
/// version, flags, counts, truncated/trailing bytes, invalid f32/UTF-8/prop
/// code, duplicate keys, or invalid math expression). Atomic: on any failure
/// the previous table stays unchanged.
///
/// The table maps `styleKey` (the style row index / `style_id` of the layout
/// StyleTable) to up to 10 raw CSS math strings for width/height/min-width/
/// max-width/min-height/max-height/left/right/top/bottom plus the original
/// pre-fold margins and margin-auto mask. Layout applies the strings via
/// `CompiledStyle` field overrides so the native `style::resolved` /
/// `eval_math` evaluates them against the actual containing-block basis.
#[cfg(feature = "math-expr-v1")]
#[no_mangle]
pub extern "C" fn air_layout_set_math_expressions(ptr: *const u8, len: u32) -> u32 {
    ffi_status(|| {
        if len == 0 {
            crate::v2_layout_driver::replace_math_expr_table(Default::default());
            return Ok(());
        }
        if ptr.is_null() {
            return Err(V2AbiError::NullPointer {
                what: "math_expressions",
                len: len as usize,
            });
        }
        let bytes_len = len as usize;
        if bytes_len > V2_ABI_MAX_BYTES {
            return Err(V2AbiError::CapacityExceeded {
                what: "math_expressions",
                requested: bytes_len,
                limit: V2_ABI_MAX_BYTES,
            });
        }
        #[cfg(target_arch = "wasm32")]
        {
            let memory_bytes = (core::arch::wasm32::memory_size(0) as usize)
                .saturating_mul(65536);
            let end = (ptr as usize).checked_add(bytes_len);
            if end.map_or(true, |e| e > memory_bytes) {
                return Err(V2AbiError::NullPointer {
                    what: "math_expressions",
                    len: bytes_len,
                });
            }
        }
        // SAFETY: null and capacity checked above (and wasm linear-memory
        // bounds on wasm32). The slice is read-only and copied into an owned
        // `Vec<u8>` before any further call; caller memory is never retained
        // or freed by the kernel.
        let bytes = unsafe { std::slice::from_raw_parts(ptr, bytes_len) };
        let rows = crate::v2_layout_driver::decode_mxm1_stream(bytes).map_err(|detail_code| {
            V2AbiError::InvalidMathExpressions { detail_code }
        })?;
        crate::v2_layout_driver::replace_math_expr_table(rows);
        Ok(())
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::rich_output::RichOutputTables;
    use crate::v2_layout_driver::V2LayoutOutput;
    use crate::style::font_asset::{FontAsset, FontMetrics as AssetFontMetrics, KernEntry};
    use crate::style::{
        TYPED_STYLE_DISPLAY_KEYWORDS, TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
        TYPED_STYLE_OVERFLOW_KEYWORDS, TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE,
        TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW, TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS,
        TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT, TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE,
        TYPED_STYLE_SCALAR_KIND_VALUE, TYPED_STYLE_SCHEMA_REV_V1,
        TYPED_STYLE_TEXT_OVERFLOW_CLIP, TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS,
        TYPED_STYLE_UNIT_AUTO_KEYWORD, TYPED_STYLE_UNIT_PERCENT,
        TYPED_STYLE_WORD_DISPLAY, TYPED_STYLE_WORD_RESERVED_0, TYPED_STYLE_WORD_RESERVED_1,
        TYPED_STYLE_WORD_SCHEMA_REV,
        TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE,
        TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE,
        TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE,
        TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE,
        TYPED_STYLE_WORD_FLEX_DIRECTION, TYPED_STYLE_WORD_FLEX_GROW_KIND,
        TYPED_STYLE_WORD_FLEX_GROW_VALUE, TYPED_STYLE_WORD_HEIGHT_UNIT,
        TYPED_STYLE_WORD_HEIGHT_VALUE,
        TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_WORD_LEFT_VALUE, TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT,
        TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
        TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT,
        TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, TYPED_STYLE_WORD_MARGIN_TOP_UNIT,
        TYPED_STYLE_WORD_MARGIN_TOP_VALUE, TYPED_STYLE_WORD_OVERFLOW,
        TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE,
        TYPED_STYLE_WORD_PADDING_LEFT_UNIT, TYPED_STYLE_WORD_PADDING_LEFT_VALUE,
        TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_WORD_PADDING_RIGHT_VALUE,
        TYPED_STYLE_WORD_PADDING_TOP_UNIT, TYPED_STYLE_WORD_PADDING_TOP_VALUE,
        TYPED_STYLE_WORD_POSITION, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_WORD_TOP_VALUE,
        TYPED_STYLE_WORD_TRANSFORM_REF, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_WORD_WIDTH_VALUE,
        TYPED_STYLE_WORD_Z_INDEX_KIND, TYPED_STYLE_Z_INDEX_KIND_INTEGER,
        TYPED_STYLE_WORD_Z_INDEX_VALUE,
    };
    use crate::v2_layout_driver::{V2DriverBoxRow, V2LayoutDriverError, V2LayoutRequest, V2TextInput};
    use crate::v2_session::{V2RowSelector, V2SessionError};
    use crate::v2_tree::{V2TreeError, NONE_TEXT_RUN};

    // -----------------------------------------------------------------
    // Test helpers: typed 128-word StyleRecord v2 encoders
    // -----------------------------------------------------------------

    fn words() -> Vec<u32> {
        vec![0u32; TYPED_STYLE_STRIDE_WORDS]
    }

    fn code_of(table: &[&str], keyword: &str) -> u32 {
        table
            .iter()
            .position(|item| *item == keyword)
            .unwrap_or_else(|| panic!("keyword {keyword} present in table")) as u32
    }

    fn set_display(target: &mut [u32], keyword: &str) {
        target[TYPED_STYLE_WORD_DISPLAY] = code_of(&TYPED_STYLE_DISPLAY_KEYWORDS, keyword);
    }

    fn set_position(target: &mut [u32], keyword: &str) {
        target[TYPED_STYLE_WORD_POSITION] = code_of(&TYPED_STYLE_POSITION_KEYWORDS, keyword);
    }

    fn set_enum_word(target: &mut [u32], word: usize, table: &[&str], keyword: &str) {
        target[word] = code_of(table, keyword);
    }

    fn set_px(target: &mut [u32], unit_word: usize, value_word: usize, value: f32) {
        target[unit_word] = TYPED_STYLE_UNIT_PX;
        target[value_word] = value.to_bits();
    }

    fn set_scalar(target: &mut [u32], kind_word: usize, value_word: usize, value: f32) {
        target[kind_word] = TYPED_STYLE_SCALAR_KIND_VALUE;
        target[value_word] = value.to_bits();
    }

    fn set_width(target: &mut [u32], value: f32) {
        set_px(target, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_WORD_WIDTH_VALUE, value);
    }

    fn set_height(target: &mut [u32], value: f32) {
        set_px(target, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_WORD_HEIGHT_VALUE, value);
    }

    fn set_margin(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_WORD_MARGIN_TOP_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, left);
    }

    fn set_padding(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_PADDING_TOP_UNIT, TYPED_STYLE_WORD_PADDING_TOP_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_WORD_PADDING_RIGHT_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_PADDING_LEFT_UNIT, TYPED_STYLE_WORD_PADDING_LEFT_VALUE, left);
    }

    fn set_border(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, left);
    }

    fn block(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "block");
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn auto_block() -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "block");
        target
    }

    fn bfc_block(width: f32, height: f32) -> Vec<u32> {
        let mut target = block(width, height);
        set_enum_word(&mut target, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        target
    }

    fn flex_row(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "flex");
        set_enum_word(&mut target, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "row");
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn flex_column(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "flex");
        set_enum_word(&mut target, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "column");
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn flex_grow_item(grow: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_height(&mut target, height);
        set_scalar(&mut target, TYPED_STYLE_WORD_FLEX_GROW_KIND, TYPED_STYLE_WORD_FLEX_GROW_VALUE, grow);
        target
    }

    // -----------------------------------------------------------------
    // Test helpers: ABI inputs / sessions / assertions
    // -----------------------------------------------------------------

    fn metrics_20() -> V2AbiTextMetrics {
        V2AbiTextMetrics {
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 20.0,
            line_ascent: Some(12.0),
            line_box_height: Some(20.0),
            trim_width: None,
            x_height: Some(6.0),
        }
    }

    fn run_advances(text: &str, advances: &[f32]) -> V2AbiTextRunInput {
        V2AbiTextRunInput::utf8(text)
            .with_advances(advances.to_vec())
            .with_metrics(metrics_20())
    }

    fn direct_text_input(text: &str, advances: &[f32]) -> V2TextInput {
        V2TextInput {
            text: text.to_string(),
            advances: advances.to_vec(),
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 20.0,
            line_ascent: Some(12.0),
            line_box_height: Some(20.0),
            trim_width: None,
            x_height: Some(6.0),
            soft_hyphen_advance: None,
        }
    }

    #[derive(Clone, Copy)]
    struct ColSpec {
        parent: i32,
        style_id: u32,
        external: u32,
        flags: u32,
    }

    fn spec(parent: i32, style_id: u32, external: u32) -> ColSpec {
        ColSpec { parent, style_id, external, flags: 0 }
    }

    fn text_spec(parent: i32, style_id: u32, external: u32) -> ColSpec {
        ColSpec {
            parent,
            style_id,
            external,
            flags: V2NodeFlags::HAS_TEXT,
        }
    }

    fn columns_from(specs: &[ColSpec]) -> V2OwnedTreeColumns {
        let n = specs.len();
        let mut cols = V2OwnedTreeColumns::initialized(n);
        for (row, item) in specs.iter().enumerate() {
            cols.parent_index[row] = item.parent;
            cols.style_id[row] = item.style_id;
            cols.external_node_id[row] = item.external;
            cols.flags[row] = item.flags;
            if item.flags & V2NodeFlags::HAS_TEXT != 0 {
                cols.text_run_id[row] = 0;
            }
        }
        cols
    }

    fn header(node_count: u32, style_count: u32, text_run_count: u32) -> V2AbiHeader {
        V2AbiHeader {
            abi_version: V2_ABI_VERSION,
            flags: V2_ABI_HEADER_FLAG_FULL,
            viewport_w: 300.0,
            viewport_h: 200.0,
            root_font_size: 16.0,
            node_count,
            style_count,
            text_run_count,
            font_asset_id: V2_ABI_FONT_ASSET_NONE,
            scroll_x: 0.0,
            scroll_y: 0.0,
            dpr: 1.0,
        }
    }

    fn current_header(session: &V2AbiSession) -> V2AbiHeader {
        let mut value = session.header().copied().expect("session has committed header");
        value.node_count = session.node_count() as u32;
        value.style_count = session.style_count() as u32;
        value.text_run_count = session.text_run_count();
        value
    }

    fn relayout_now(session: &mut V2AbiSession) -> V2AbiRelayoutReport {
        let value = current_header(session);
        session.relayout(&value, &[]).expect("relayout succeeds")
    }

    fn build_session_with(
        styles: Vec<Vec<u32>>,
        specs: &[ColSpec],
        text_runs: &[(u32, V2AbiTextRunInput)],
        text_run_count: u32,
        viewport: (f32, f32),
    ) -> V2AbiSession {
        let mut session = V2AbiSession::new();
        let mut h = header(specs.len() as u32, styles.len() as u32, text_run_count);
        h.viewport_w = viewport.0;
        h.viewport_h = viewport.1;
        session
            .set_tree(&h, columns_from(specs), styles)
            .expect("set_tree succeeds");
        for (run_id, input) in text_runs {
            session
                .stage_text_run(*run_id, input.clone())
                .expect("stage text run succeeds");
        }
        session
    }

    fn build_session(styles: Vec<Vec<u32>>, specs: &[ColSpec]) -> V2AbiSession {
        build_session_with(styles, specs, &[], 0, (300.0, 200.0))
    }

    fn assert_close(actual: f32, expected: f32, what: &str) {
        assert!(
            (actual - expected).abs() <= 1.0e-4,
            "{what}: expected {expected}, got {actual}"
        );
    }

    fn assert_box_matches_driver(row: &RichOutputRow, driver_box: &V2DriverBoxRow, what: &str) {
        assert_eq!(row.external_node_id, driver_box.external_node_id, "{what}: external id");
        if driver_box.box_flags & V2_DRIVER_BOX_FLAG_RECT != 0 {
            assert_close(row.rect_border[0], driver_box.x, &format!("{what}: x"));
            assert_close(row.rect_border[1], driver_box.y, &format!("{what}: y"));
            assert_close(row.rect_border[2], driver_box.w, &format!("{what}: w"));
            assert_close(row.rect_border[3], driver_box.h, &format!("{what}: h"));
        } else {
            assert_eq!(row.rect_border, [0.0; 4], "{what}: no-box border rect");
        }
        if driver_box.box_flags & V2_DRIVER_BOX_FLAG_CONTENT != 0 {
            assert_close(row.rect_content[0], driver_box.content_x, &format!("{what}: cx"));
            assert_close(row.rect_content[1], driver_box.content_y, &format!("{what}: cy"));
            assert_close(row.rect_content[2], driver_box.content_w, &format!("{what}: cw"));
            assert_close(row.rect_content[3], driver_box.content_h, &format!("{what}: ch"));
        }
        assert_close(row.baseline_y, driver_box.baseline_y, &format!("{what}: baseline"));
        assert_eq!(row.line_count, driver_box.line_count, "{what}: line_count");
    }

    fn assert_outputs_close(actual: &V2AbiSession, expected: &V2AbiSession, what: &str) {
        assert!(actual.has_output(), "{what}: actual has output");
        assert!(expected.has_output(), "{what}: expected has output");
        let a_rows = actual.output_rows();
        let e_rows = expected.output_rows();
        assert_eq!(a_rows.len(), e_rows.len(), "{what}: row count");
        for (row, (a, e)) in a_rows.iter().zip(e_rows.iter()).enumerate() {
            assert_eq!(a.paint_order_key, e.paint_order_key, "{what}: row {row} paint_order_key");
            assert_eq!(a.external_node_id, e.external_node_id, "{what}: row {row} external id");
            let pairs = [
                ("rect_border", a.rect_border, e.rect_border),
                ("rect_content", a.rect_content, e.rect_content),
                ("rect_margin", a.rect_margin, e.rect_margin),
                ("clip_rect", a.clip_rect, e.clip_rect),
            ];
            for (name, left, right) in pairs {
                for lane in 0..4 {
                    assert_close(
                        left[lane],
                        right[lane],
                        &format!("{what}: row {row} {name}[{lane}]"),
                    );
                }
            }
            for lane in 0..6 {
                assert_close(
                    a.transform_resolved[lane],
                    e.transform_resolved[lane],
                    &format!("{what}: row {row} transform[{lane}]"),
                );
            }
            assert_close(a.baseline_y, e.baseline_y, &format!("{what}: row {row} baseline"));
            assert_eq!(a.line_start, e.line_start, "{what}: row {row} line_start");
            assert_eq!(a.line_count, e.line_count, "{what}: row {row} line_count");
            assert_close(a.scroll_w, e.scroll_w, &format!("{what}: row {row} scroll_w"));
            assert_close(a.scroll_h, e.scroll_h, &format!("{what}: row {row} scroll_h"));
            assert_eq!(a.flags_out, e.flags_out, "{what}: row {row} flags_out");
            assert_eq!(a.sticky_index, e.sticky_index, "{what}: row {row} sticky_index");
            assert_eq!(
                a.transform_pct_flags, e.transform_pct_flags,
                "{what}: row {row} transform_pct_flags"
            );
            assert_eq!(a.clip_resolved, e.clip_resolved, "{what}: row {row} clip_resolved");
        }
        let a_lines = actual.output_lines();
        let e_lines = expected.output_lines();
        assert_eq!(a_lines.len(), e_lines.len(), "{what}: line count");
        for (row, (a, e)) in a_lines.iter().zip(e_lines.iter()).enumerate() {
            assert_eq!(a.node_row, e.node_row, "{what}: line {row} node_row");
            assert_eq!(a.line_index, e.line_index, "{what}: line {row} line_index");
            assert_eq!(a.start_char, e.start_char, "{what}: line {row} start_char");
            assert_eq!(a.end_char, e.end_char, "{what}: line {row} end_char");
            assert_close(a.x, e.x, &format!("{what}: line {row} x"));
            assert_close(a.y, e.y, &format!("{what}: line {row} y"));
            assert_close(a.w, e.w, &format!("{what}: line {row} w"));
            assert_close(a.h, e.h, &format!("{what}: line {row} h"));
            assert_close(a.baseline_y, e.baseline_y, &format!("{what}: line {row} baseline"));
            assert_eq!(a.flags, e.flags, "{what}: line {row} flags");
        }
    }

    fn direct_driver_layout(
        session: &V2AbiSession,
        text_inputs: &[Option<V2TextInput>],
    ) -> V2LayoutOutput {
        let mut driver = V2LayoutDriver::new();
        let h = session.header().expect("header present");
        let request = V2LayoutRequest::new(h.viewport_w, h.viewport_h)
            .with_text_inputs(text_inputs);
        driver
            .run(session.session(), &request)
            .expect("direct driver run succeeds")
    }

    fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
        u32::from_le_bytes([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]])
    }

    fn read_f32_le(bytes: &[u8], offset: usize) -> f32 {
        f32::from_bits(read_u32_le(bytes, offset))
    }

    // -----------------------------------------------------------------
    // 1. Constants / ABI version / packed layout offsets
    // -----------------------------------------------------------------

    #[test]
    fn m1507_abi_version_and_output_layout_constants() {
        assert_eq!(V2_ABI_VERSION, 2);
        assert_eq!(V2AbiSession::ABI_VERSION, 2);
        assert_eq!(V2AbiSession::new().abi_version(), 2);
        assert_eq!(V2AbiSession::new().state_hash(), V2AbiSession::default().state_hash());

        assert_eq!(V2_ABI_OUTPUT_STRIDE_BYTES, 136);
        assert_eq!(V2_ABI_OUTPUT_STRIDE_WORDS, 34);
        assert_eq!(V2_ABI_LINE_STRIDE_BYTES, 40);
        assert_eq!(V2_ABI_TOUCHED_ROW_STRIDE_BYTES, 4);
        assert_eq!(V2_ABI_TOUCHED_RANGE_STRIDE_BYTES, 8);
        assert_eq!(V2_ABI_ROW_GEN_STRIDE_BYTES, 8);
        assert_eq!(V2_ABI_LINE_GEN_STRIDE_BYTES, 8);
        assert_eq!(V2_ABI_OUTPUT_MAGIC, u32::from_le_bytes(*b"R2RO"));
        assert_eq!(V2_ABI_LINES_MAGIC, u32::from_le_bytes(*b"R2RL"));
        assert_eq!(V2_ABI_OUTPUT_STRIDE_BYTES, core::mem::size_of::<RichOutputRow>());
        assert_eq!(V2_ABI_LINE_STRIDE_BYTES, core::mem::size_of::<RichLineRow>());

        assert_eq!(core::mem::offset_of!(RichOutputRow, paint_order_key), V2_ABI_OUT_OFF_PAINT_ORDER_KEY);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_border), V2_ABI_OUT_OFF_RECT_BORDER);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_content), V2_ABI_OUT_OFF_RECT_CONTENT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_margin), V2_ABI_OUT_OFF_RECT_MARGIN);
        assert_eq!(core::mem::offset_of!(RichOutputRow, clip_rect), V2_ABI_OUT_OFF_CLIP_RECT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, transform_resolved), V2_ABI_OUT_OFF_TRANSFORM_RESOLVED);
        assert_eq!(core::mem::offset_of!(RichOutputRow, baseline_y), V2_ABI_OUT_OFF_BASELINE_Y);
        assert_eq!(core::mem::offset_of!(RichOutputRow, line_start), V2_ABI_OUT_OFF_LINE_START);
        assert_eq!(core::mem::offset_of!(RichOutputRow, line_count), V2_ABI_OUT_OFF_LINE_COUNT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, scroll_w), V2_ABI_OUT_OFF_SCROLL_W);
        assert_eq!(core::mem::offset_of!(RichOutputRow, scroll_h), V2_ABI_OUT_OFF_SCROLL_H);
        assert_eq!(core::mem::offset_of!(RichOutputRow, flags_out), V2_ABI_OUT_OFF_FLAGS_OUT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, sticky_index), V2_ABI_OUT_OFF_STICKY_INDEX);
        assert_eq!(core::mem::offset_of!(RichOutputRow, transform_pct_flags), V2_ABI_OUT_OFF_TRANSFORM_PCT_FLAGS);
        assert_eq!(core::mem::offset_of!(RichOutputRow, clip_resolved), V2_ABI_OUT_OFF_CLIP_RESOLVED);
        assert_eq!(core::mem::offset_of!(RichOutputRow, external_node_id), V2_ABI_OUT_OFF_EXTERNAL_NODE_ID);

        assert_eq!(core::mem::offset_of!(RichLineRow, node_row), V2_ABI_LINE_OFF_NODE_ROW);
        assert_eq!(core::mem::offset_of!(RichLineRow, line_index), V2_ABI_LINE_OFF_LINE_INDEX);
        assert_eq!(core::mem::offset_of!(RichLineRow, start_char), V2_ABI_LINE_OFF_START_CHAR);
        assert_eq!(core::mem::offset_of!(RichLineRow, end_char), V2_ABI_LINE_OFF_END_CHAR);
        assert_eq!(core::mem::offset_of!(RichLineRow, x), V2_ABI_LINE_OFF_X);
        assert_eq!(core::mem::offset_of!(RichLineRow, y), V2_ABI_LINE_OFF_Y);
        assert_eq!(core::mem::offset_of!(RichLineRow, w), V2_ABI_LINE_OFF_W);
        assert_eq!(core::mem::offset_of!(RichLineRow, h), V2_ABI_LINE_OFF_H);
        assert_eq!(core::mem::offset_of!(RichLineRow, baseline_y), V2_ABI_LINE_OFF_BASELINE_Y);
        assert_eq!(core::mem::offset_of!(RichLineRow, flags), V2_ABI_LINE_OFF_FLAGS);
        assert_eq!(TYPED_STYLE_STRIDE_WORDS, 128);
    }

    // -----------------------------------------------------------------
    // 2. Header validation matrix
    // -----------------------------------------------------------------

    #[test]
    fn m1507_header_validation_matrix() {
        let base = header(2, 1, 0);
        assert_eq!(base.validate(), Ok(()));
        assert_eq!(base.validate_full(), Ok(()));
        let mut both_flags = base;
        both_flags.flags = V2_ABI_HEADER_FLAG_FULL | V2_ABI_HEADER_FLAG_INCREMENTAL;
        assert_eq!(both_flags.validate(), Ok(()));

        let mut bad = base;
        bad.abi_version = 1;
        let err = bad.validate().unwrap_err();
        assert_eq!(err, V2AbiError::InvalidAbiVersion { found: 1, expected: 2 });
        assert_eq!(err.code(), V2_ABI_ERR_INVALID_ABI_VERSION);
        bad.abi_version = 3;
        assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_INVALID_ABI_VERSION);

        let mut bad = base;
        bad.flags = 1 << 31;
        let err = bad.validate().unwrap_err();
        assert_eq!(err, V2AbiError::UnknownHeaderFlags { bits: 1 << 31 });
        assert_eq!(err.code(), V2_ABI_ERR_UNKNOWN_HEADER_FLAGS);

        let mut no_full = base;
        no_full.flags = V2_ABI_HEADER_FLAG_INCREMENTAL;
        assert_eq!(no_full.validate(), Ok(()));
        assert_eq!(
            no_full.validate_full().unwrap_err(),
            V2AbiError::HeaderFlagMode {
                flags: V2_ABI_HEADER_FLAG_INCREMENTAL,
                required_bit: V2_ABI_HEADER_FLAG_FULL
            }
        );
        assert_eq!(no_full.validate_full().unwrap_err().code(), V2_ABI_ERR_HEADER_FLAG_MODE);

        let viewport_cases = [
            (0.0f32, 200.0f32),
            (300.0, 0.0),
            (-1.0, 200.0),
            (300.0, -5.0),
            (f32::NAN, 200.0),
            (300.0, f32::INFINITY),
            (100_001.0, 200.0),
            (1.0e30, 200.0),
        ];
        for (w, h) in viewport_cases {
            let mut bad = base;
            bad.viewport_w = w;
            bad.viewport_h = h;
            let err = bad.validate().unwrap_err();
            assert!(matches!(err, V2AbiError::InvalidViewport { .. }));
            assert_eq!(err.code(), V2_ABI_ERR_INVALID_VIEWPORT);
        }

        for value in [0.0f32, -1.0, f32::NAN, f32::INFINITY] {
            let mut bad = base;
            bad.root_font_size = value;
            assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_INVALID_ROOT_FONT_SIZE);
            let mut bad = base;
            bad.dpr = value;
            assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_INVALID_DPR);
        }
        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut bad = base;
            bad.scroll_x = value;
            assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_INVALID_SCROLL);
            let mut bad = base;
            bad.scroll_y = value;
            assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_INVALID_SCROLL);
        }

        let mut bad = base;
        bad.node_count = (V2_ABI_MAX_NODES + 1) as u32;
        assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let mut bad = base;
        bad.style_count = (V2_ABI_MAX_STYLES + 1) as u32;
        assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let mut bad = base;
        bad.text_run_count = (V2_ABI_MAX_TEXT_RUNS + 1) as u32;
        assert_eq!(bad.validate().unwrap_err().code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
    }

    // -----------------------------------------------------------------
    // 3. set_tree validation & atomic failure
    // -----------------------------------------------------------------

    #[test]
    fn m1507_set_tree_validation_and_atomic_failure() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0)];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101)];
        let cols = columns_from(&specs);
        let mut session = V2AbiSession::new();

        // Valid full commit.
        let ok_header = header(2, 2, 0);
        let report = session.set_tree(&ok_header, cols.clone(), styles.clone()).expect("set_tree ok");
        assert_eq!(report.session_generation, 1);
        assert_eq!(report.node_count, 2);
        assert_eq!(report.style_count, 2);
        assert_eq!(report.text_run_count, 0);
        let committed_hash = session.state_hash();
        assert_eq!(session.session_generation(), 1);

        // node_count mismatch → header count error (atomic: nothing changed).
        let mut bad_header = ok_header;
        bad_header.node_count = 3;
        let err = session.set_tree(&bad_header, cols.clone(), styles.clone()).unwrap_err();
        assert!(matches!(err, V2AbiError::HeaderCountMismatch { field: "node_count", .. }));
        assert_eq!(err.code(), V2_ABI_ERR_HEADER_COUNT_MISMATCH);
        assert_eq!(session.state_hash(), committed_hash);

        // style_count mismatch.
        let mut bad_header = ok_header;
        bad_header.style_count = 1;
        let err = session.set_tree(&bad_header, cols.clone(), styles.clone()).unwrap_err();
        assert!(matches!(err, V2AbiError::HeaderCountMismatch { field: "style_count", .. }));
        assert_eq!(session.state_hash(), committed_hash);

        // Style record length 127 / 129 rejected (fixed stride 128).
        for length in [127usize, 129] {
            let mut records = styles.clone();
            records[1] = vec![0u32; length];
            let err = session.set_tree(&ok_header, cols.clone(), records).unwrap_err();
            assert_eq!(
                err,
                V2AbiError::StyleRecordLength {
                    style_id: 1,
                    words: length,
                    required: TYPED_STYLE_STRIDE_WORDS
                }
            );
            assert_eq!(err.code(), V2_ABI_ERR_STYLE_RECORD_LENGTH);
            assert_eq!(session.state_hash(), committed_hash);
        }

        // Invalid typed record (reserved word non-zero) → StyleDecode (atomic).
        let mut bad_style = block(10.0, 10.0);
        bad_style[TYPED_STYLE_WORD_RESERVED_0] = 7;
        let mut records = styles.clone();
        records[1] = bad_style;
        let err = session.set_tree(&ok_header, cols.clone(), records).unwrap_err();
        assert!(matches!(err, V2AbiError::StyleDecode { style_id: 1, .. }));
        assert_eq!(err.code(), V2_ABI_ERR_STYLE_DECODE);
        assert_eq!(session.state_hash(), committed_hash);

        // Node style_id out of range → tree error.
        let mut bad_cols = cols.clone();
        bad_cols.style_id[1] = 9;
        let err = session.set_tree(&ok_header, bad_cols, styles.clone()).unwrap_err();
        assert!(matches!(
            err,
            V2AbiError::Tree(V2TreeError::StyleIdOutOfRange { node: 1, style_id: 9, .. })
        ));
        assert_eq!(err.code(), V2_ABI_ERR_TREE);
        assert_eq!(session.state_hash(), committed_hash);

        // Duplicate external ids → tree error.
        let mut bad_cols = cols.clone();
        bad_cols.external_node_id[1] = 100;
        let err = session.set_tree(&ok_header, bad_cols, styles.clone()).unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_TREE);

        // Flat style table length mismatch / valid path.
        let flat: Vec<u32> = styles.iter().flat_map(|record| record.iter().copied()).collect();
        let mut flat_bad = flat.clone();
        flat_bad.pop();
        let err = session
            .set_tree_flat_styles(&ok_header, cols.clone(), &flat_bad)
            .unwrap_err();
        assert!(matches!(err, V2AbiError::StyleTableLengthMismatch { style_count: 2, words: 255 }));
        assert_eq!(err.code(), V2_ABI_ERR_STYLE_TABLE_LENGTH);
        assert_eq!(session.state_hash(), committed_hash);

        let report = session
            .set_tree_flat_styles(&ok_header, cols, &flat)
            .expect("flat style table set_tree");
        assert_eq!(report.session_generation, 2);
        assert_eq!(report.style_count, 2);
    }

    // -----------------------------------------------------------------
    // 4. End-to-end block/flex/inline layout vs direct V2LayoutDriver
    // -----------------------------------------------------------------

    #[test]
    fn m1507_block_flex_inline_layout_matches_direct_driver() {
        let mut item_with_margin = block(30.0, 20.0);
        set_px(
            &mut item_with_margin,
            TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
            TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
            5.0,
        );
        let mut nested_row = flex_row(200.0, 40.0);
        set_enum_word(
            &mut nested_row,
            TYPED_STYLE_WORD_FLEX_DIRECTION,
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
            "row",
        );
        let styles = vec![
            flex_column(200.0, 150.0),
            auto_block(),
            nested_row,
            item_with_margin,
            flex_grow_item(1.0, 10.0),
        ];
        let specs = [
            spec(-1, 0, 100),
            text_spec(0, 1, 101),
            spec(0, 2, 102),
            spec(2, 3, 103),
            spec(2, 4, 104),
        ];
        let session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 150.0),
        );
        let mut session = session;
        let report = relayout_now(&mut session);
        assert!(report.full);
        assert_eq!(report.node_count, 5);
        assert_eq!(report.bumped_row_count, 5);
        assert_eq!(report.touched_row_count, 5);
        assert_eq!(report.line_count, 1);

        let rows = session.output_rows();
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0].rect_border, [0.0, 0.0, 200.0, 150.0]);
        assert_close(rows[1].rect_border[0], 0.0, "text x");
        assert_close(rows[1].rect_border[1], 0.0, "text y");
        assert_close(rows[1].rect_border[2], 200.0, "text w");
        assert_close(rows[1].rect_border[3], 20.0, "text h");
        assert_close(rows[1].baseline_y, 12.0, "text baseline");
        assert_eq!(rows[1].line_count, 1);
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_HAS_BASELINE, V2_ABI_FLAG_HAS_BASELINE);
        assert_close(rows[2].rect_border[1], 20.0, "nested row y");
        assert_close(rows[2].rect_border[3], 40.0, "nested row h");
        assert_close(rows[3].rect_border[0], 5.0, "margin item x");
        assert_close(rows[3].rect_border[2], 30.0, "margin item w");
        assert_close(rows[4].rect_border[0], 35.0, "grow item x");
        assert_close(rows[4].rect_border[2], 165.0, "grow item w");

        // Direct V2LayoutDriver oracle (same V2Session, same V2TextInput).
        let text_inputs = vec![
            None,
            Some(direct_text_input("ab", &[10.0, 20.0])),
            None,
            None,
            None,
        ];
        let driver_out = direct_driver_layout(&session, &text_inputs);
        assert_eq!(driver_out.boxes.len(), 5);
        for (row_index, (row, driver_box)) in
            rows.iter().zip(driver_out.boxes.iter()).enumerate()
        {
            assert_box_matches_driver(row, driver_box, &format!("row {row_index} vs driver"));
        }
        let lines = session.output_lines();
        assert_eq!(lines.len(), driver_out.lines.len());
        let driver_line = &driver_out.lines[0];
        assert_eq!(lines[0].node_row, 1);
        assert_eq!(lines[0].line_index, 0);
        assert_eq!(lines[0].start_char, driver_line.start as u32);
        assert_eq!(lines[0].end_char, driver_line.end as u32);
        assert_close(lines[0].x, driver_line.x, "line x");
        assert_close(lines[0].w, driver_line.width, "line w");
        assert_close(lines[0].baseline_y, driver_line.baseline_y, "line baseline");
        assert_close(lines[0].y, 0.0, "line y = baseline - ascent");
        assert_close(lines[0].h, 20.0, "line h = line_box_height");
        assert_eq!(lines[0].flags, V2_ABI_LINE_FLAG_FIRST | V2_ABI_LINE_FLAG_LAST);
    }

    // -----------------------------------------------------------------
    // 5. SoA output bytes / touched bookkeeping
    // -----------------------------------------------------------------

    #[test]
    fn m1507_output_soa_views_bytes_and_touched_bookkeeping() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 30.0), block(100.0, 40.0)];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session(styles, &specs);
        let report = relayout_now(&mut session);
        assert_eq!(report.touched_row_count, 3);
        assert_eq!(report.bumped_row_count, 3);
        assert_eq!(session.touched_ranges(), &[(0, 3)]);
        assert_eq!(session.touched_rows(), &[0, 1, 2]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1]);
        assert_eq!(session.line_gen(), &[0, 0, 0]);
        assert_eq!(session.output_session_generation(), session.session_generation());

        let rows = session.output_rows();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1].rect_border, [0.0, 0.0, 100.0, 30.0]);
        assert_eq!(rows[2].rect_border, [0.0, 30.0, 100.0, 40.0]);
        assert_eq!(rows[1].external_node_id, 101);

        // Node output LE bytes: 32 B header + 3 * 136 B.
        let bytes = session.output_bytes();
        assert_eq!(bytes.len(), V2_ABI_HEADER_BYTES + 3 * V2_ABI_OUTPUT_STRIDE_BYTES);
        assert_eq!(
            RichOutputTables::parse_le_header(&bytes),
            Some((V2_ABI_OUTPUT_MAGIC, 1, 136, 3, 0, 16))
        );
        for (row_index, row) in rows.iter().enumerate() {
            let base = V2_ABI_HEADER_BYTES + row_index * V2_ABI_OUTPUT_STRIDE_BYTES;
            assert_eq!(&bytes[base..base + V2_ABI_OUTPUT_STRIDE_BYTES], &row.to_le_bytes());
        }
        let base = V2_ABI_HEADER_BYTES + V2_ABI_OUTPUT_STRIDE_BYTES;
        assert_eq!(read_u32_le(&bytes, base + V2_ABI_OUT_OFF_EXTERNAL_NODE_ID), 101);
        assert_close(read_f32_le(&bytes, base + V2_ABI_OUT_OFF_RECT_BORDER), 0.0, "x");
        assert_close(
            read_f32_le(&bytes, base + V2_ABI_OUT_OFF_RECT_BORDER + 8),
            100.0,
            "w",
        );

        let line_bytes = session.lines_bytes();
        assert_eq!(line_bytes.len(), V2_ABI_HEADER_BYTES);
        assert_eq!(
            RichOutputTables::parse_le_header(&line_bytes),
            Some((V2_ABI_LINES_MAGIC, 1, 40, 0, 1, 10))
        );

        // touched bytes strides.
        let touched_rows_bytes = session.touched_rows_le_bytes();
        assert_eq!(touched_rows_bytes.len(), 3 * V2_ABI_TOUCHED_ROW_STRIDE_BYTES);
        assert_eq!(read_u32_le(&touched_rows_bytes, 4), 1);
        let touched_ranges_bytes = session.touched_ranges_le_bytes();
        assert_eq!(touched_ranges_bytes.len(), V2_ABI_TOUCHED_RANGE_STRIDE_BYTES);
        assert_eq!(read_u32_le(&touched_ranges_bytes, 0), 0);
        assert_eq!(read_u32_le(&touched_ranges_bytes, 4), 3);

        let availability = session.output_availability();
        assert!(availability.has_output);
        assert!(availability.rect_border_from_driver);
        assert!(availability.rect_content_from_driver);
        assert!(availability.baseline_y_from_driver);
        assert!(availability.lines_from_driver);
        assert!(availability.external_node_id_from_driver);
        assert!(availability.paint_order_key_computed);
        assert_eq!(availability.margin_rect_available_rows, 3);
        assert_eq!(availability.margin_rect_unavailable_rows, 0);
        assert_eq!(availability.clip_rect_available_rows, 3);
        assert_eq!(availability.clip_rect_available_rows, 3);
        assert_eq!(availability.transform_available_rows, 3);
        assert!(!availability.sticky_table_pending);
        assert!(!availability.scroll_w_h_pending);
        assert_eq!(availability.scroll_size_available_rows, 3);
        assert_eq!(availability.scroll_size_unavailable_rows, 0);
        assert!(!availability.clip_resolved_pending);
        assert!(!availability.ellipsis_flag_pending);

        // Second relayout with no dirty rows: no touched rows, no gen bump, identical bytes.
        let first_digest = session.output_digest();
        let report = relayout_now(&mut session);
        assert_eq!(report.touched_row_count, 0);
        assert_eq!(report.bumped_row_count, 0);
        assert!(session.touched_ranges().is_empty());
        assert!(session.touched_rows().is_empty());
        assert_eq!(session.row_output_gen(), &[1, 1, 1]);
        assert_eq!(session.line_gen(), &[0, 0, 0]);
        assert_eq!(session.output_bytes(), bytes);
        assert_ne!(session.output_digest(), first_digest, "relayout_count advances digest");
    }

    // -----------------------------------------------------------------
    // 6. Incremental delta: style-only change matches fresh full layout
    // -----------------------------------------------------------------

    #[test]
    fn m1507_delta_style_change_matches_full() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0), block(100.0, 30.0)];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session(styles.clone(), &specs);
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[2].rect_border[1], 40.0);

        let report = session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(1, block(100.0, 60.0))],
                ..Default::default()
            })
            .expect("style delta");
        assert_eq!(report.session_generation, 2);
        assert!(!session.has_output(), "successful delta clears stale outputs");
        assert!(session.output_rows().is_empty());

        let relayout_report = relayout_now(&mut session);
        assert!(!relayout_report.full, "incremental style change must reuse engine cache");
        assert_eq!(relayout_report.session_generation, 2);
        let rows = session.output_rows();
        assert_eq!(rows[1].rect_border, [0.0, 0.0, 100.0, 60.0]);
        assert_eq!(rows[2].rect_border, [0.0, 60.0, 100.0, 30.0]);
        assert_eq!(session.touched_ranges(), &[(1, 2)]);
        assert_eq!(session.touched_rows(), &[1]);
        assert_eq!(session.row_output_gen(), &[1, 2, 1]);

        let mut fresh_styles = styles;
        fresh_styles[1] = block(100.0, 60.0);
        let mut fresh = build_session(fresh_styles, &specs);
        relayout_now(&mut fresh);
        assert_outputs_close(&session, &fresh, "style-only delta vs fresh full");
    }

    // -----------------------------------------------------------------
    // 7. Incremental delta: node insert/remove matches fresh full layout
    // -----------------------------------------------------------------

    #[test]
    fn m1507_delta_node_insert_remove_matches_full() {
        let styles = vec![
            bfc_block(300.0, 200.0),
            block(100.0, 30.0),
            block(100.0, 40.0),
            block(100.0, 20.0),
        ];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(0, 2, 102),
            spec(0, 3, 103),
        ];
        let mut session = build_session(styles.clone(), &specs);
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[2].rect_border[3], 40.0);
        assert_eq!(session.output_rows()[3].rect_border[1], 70.0);

        let report = session
            .apply_delta(V2AbiDelta {
                remove_rows: vec![V2RowSelector::External(102)],
                append_rows: vec![V2NewRow::child(0, 104).with_style_id(1)],
                ..Default::default()
            })
            .expect("remove + append delta");
        assert_eq!(report.node_count, 4);
        assert_eq!(report.session_generation, 2);

        relayout_now(&mut session);
        let rows = session.output_rows();
        assert_eq!(
            rows.iter().map(|row| row.external_node_id).collect::<Vec<_>>(),
            vec![100, 101, 103, 104]
        );
        assert_eq!(rows[1].rect_border, [0.0, 0.0, 100.0, 30.0]);
        assert_eq!(rows[2].rect_border, [0.0, 30.0, 100.0, 20.0]);
        assert_eq!(rows[3].rect_border, [0.0, 50.0, 100.0, 30.0]);

        let fresh_specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(0, 3, 103),
            spec(0, 1, 104),
        ];
        let mut fresh = build_session(styles, &fresh_specs);
        relayout_now(&mut fresh);
        assert_outputs_close(&session, &fresh, "insert/remove delta vs fresh full");
    }

    // -----------------------------------------------------------------
    // 8. Incremental delta: node flag patch (display:none) matches full
    // -----------------------------------------------------------------

    #[test]
    fn m1507_delta_node_patch_flags_matches_full() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 30.0), block(100.0, 40.0)];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session(styles.clone(), &specs);
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[2].rect_border[1], 30.0);

        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(101)
                    .with_flags(V2NodeFlags::DISPLAY_NONE)],
                ..Default::default()
            })
            .expect("display none patch");
        relayout_now(&mut session);
        let rows = session.output_rows();
        assert_eq!(rows[1].rect_border, [0.0; 4], "hidden node has zero box");
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_DISPLAY_NONE, V2_ABI_FLAG_DISPLAY_NONE);
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_HAS_BASELINE, 0);
        assert!(session.margin_rect(1).is_none(), "hidden node has no margin box");
        assert!(session.clip_rect(1).is_none(), "hidden node has no clip rect");
        assert_eq!(rows[2].rect_border, [0.0, 0.0, 100.0, 40.0], "sibling pulled up");

        let mut fresh_specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        fresh_specs[1].flags = V2NodeFlags::DISPLAY_NONE;
        let mut fresh = build_session(styles.clone(), &fresh_specs);
        relayout_now(&mut fresh);
        assert_outputs_close(&session, &fresh, "display none patch vs fresh full");

        // Restore flags via second patch and compare against fresh again.
        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_flags(0)],
                ..Default::default()
            })
            .expect("restore flags");
        relayout_now(&mut session);
        let mut fresh2 = build_session(styles, &specs);
        relayout_now(&mut fresh2);
        assert_outputs_close(&session, &fresh2, "restored flags vs fresh full");
    }

    // -----------------------------------------------------------------
    // 9. Incremental delta: text run update matches fresh full layout
    // -----------------------------------------------------------------

    #[test]
    fn m1507_delta_text_change_matches_full() {
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let initial_run = run_advances("ab", &[10.0, 20.0]);
        let mut session = build_session_with(
            styles.clone(),
            &specs,
            &[(0, initial_run.clone())],
            1,
            (200.0, 100.0),
        );
        relayout_now(&mut session);
        assert_eq!(session.output_lines().len(), 1);
        assert_eq!(session.output_lines()[0].end_char, 2);
        assert_close(session.output_lines()[0].w, 30.0, "initial line width");
        assert_eq!(session.line_gen(), &[0, 1]);

        let updated_run = run_advances("abcd", &[10.0, 10.0, 10.0, 10.0]);
        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(0, updated_run.clone())],
                ..Default::default()
            })
            .expect("text delta");
        relayout_now(&mut session);
        assert_eq!(session.output_lines().len(), 1);
        assert_eq!(session.output_lines()[0].end_char, 4);
        assert_close(session.output_lines()[0].w, 40.0, "updated line width");
        assert_eq!(session.line_gen(), &[0, 2], "line generation bumped only for changed lines");

        let mut fresh = build_session_with(
            styles,
            &specs,
            &[(0, updated_run)],
            1,
            (200.0, 100.0),
        );
        relayout_now(&mut fresh);
        assert_outputs_close(&session, &fresh, "text delta vs fresh full");
    }

    // -----------------------------------------------------------------
    // 10. Atomic rollback on bad delta
    // -----------------------------------------------------------------

    #[test]
    fn m1507_delta_atomic_rollback_on_bad_delta() {
        let styles = vec![bfc_block(200.0, 100.0), block(100.0, 30.0), auto_block()];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), text_spec(0, 2, 102)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 100.0),
        );
        relayout_now(&mut session);
        let before_state = session.state_hash();
        let before_digest = session.output_digest();
        let before_rows = session.output_rows().to_vec();
        let before_lines = session.output_lines().to_vec();
        let before_generation = session.session_generation();

        let assert_rejected = |session: &mut V2AbiSession, delta: V2AbiDelta, check: &dyn Fn(&V2AbiError) -> bool, label: &str| {
            let error = session.apply_delta(delta).expect_err(label);
            assert!(check(&error), "{label}: unexpected error {error:?}");
            assert_eq!(session.state_hash(), before_state, "{label}: state hash changed");
            assert_eq!(session.output_digest(), before_digest, "{label}: output digest changed");
            assert_eq!(session.output_rows(), before_rows.as_slice(), "{label}: rows changed");
            assert_eq!(session.output_lines(), before_lines.as_slice(), "{label}: lines changed");
            assert_eq!(session.session_generation(), before_generation, "{label}: generation changed");
            assert!(session.has_output(), "{label}: outputs must stay readable");
        };

        // style_deletes unsupported.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                style_deletes: vec![1],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::StyleDeleteUnsupported { style_id: 1 })
                && error.code() == V2_ABI_ERR_STYLE_DELETE_UNSUPPORTED,
            "style delete",
        );
        // Style record wrong length.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                style_upserts: vec![(1, vec![0u32; 127])],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::StyleRecordLength { style_id: 1, words: 127, .. })
                && error.code() == V2_ABI_ERR_STYLE_RECORD_LENGTH,
            "short style record",
        );
        // Invalid typed style record.
        let mut bad_style = block(10.0, 10.0);
        bad_style[TYPED_STYLE_WORD_RESERVED_1] = 3;
        assert_rejected(
            &mut session,
            V2AbiDelta {
                style_upserts: vec![(1, bad_style)],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::StyleDecode { style_id: 1, .. })
                && error.code() == V2_ABI_ERR_STYLE_DECODE,
            "bad style decode",
        );
        // Remove row that still has children.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                remove_rows: vec![V2RowSelector::External(100)],
                ..Default::default()
            },
            &|error| matches!(
                error,
                V2AbiError::Session(V2SessionError::RemoveRowHasChildren { .. })
            ) && error.code() == V2_ABI_ERR_SESSION,
            "remove parent with children",
        );
        // Node patch with out-of-range style id.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_style_id(99)],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::Tree(V2TreeError::StyleIdOutOfRange { .. }))
                && error.code() == V2_ABI_ERR_TREE,
            "style id out of range",
        );
        // Invalid UTF-8 text run update.
        let mut bad_text = V2AbiTextRunInput::utf8("ab");
        bad_text.bytes = vec![0xFF, 0xFE];
        assert_rejected(
            &mut session,
            V2AbiDelta {
                text_run_updates: vec![(0, bad_text)],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::TextDecode { run_id: 0, .. })
                && error.code() == V2_ABI_ERR_TEXT_DECODE,
            "invalid utf8 text update",
        );
        // Text run id out of range.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                text_run_updates: vec![(5, run_advances("a", &[5.0]))],
                ..Default::default()
            },
            &|error| matches!(error, V2AbiError::TextRunOutOfRange { run_id: 5, text_run_count: 1 })
                && error.code() == V2_ABI_ERR_TEXT_RUN_OUT_OF_RANGE,
            "text run id out of range",
        );
        // Mixed good text update + bad node patch: staging must stay untouched too.
        assert_rejected(
            &mut session,
            V2AbiDelta {
                text_run_updates: vec![(0, run_advances("zz", &[1.0, 1.0]))],
                node_patches: vec![V2NodePatch::at_external(101).with_style_id(99)],
                ..Default::default()
            },
            &|error| error.code() == V2_ABI_ERR_TREE,
            "mixed good text + bad patch",
        );
        assert_eq!(session.staged_text(0), Some("ab"), "staging must roll back with session");
    }

    // -----------------------------------------------------------------
    // 11. Text decode: UTF-8 strict / UTF-16 surrogate rules
    // -----------------------------------------------------------------

    #[test]
    fn m1507_text_decode_utf8_utf16_rules() {
        let mut session = build_session(vec![bfc_block(200.0, 100.0)], &[spec(-1, 0, 100)]);
        let mut h = header(1, 1, 4);
        h.viewport_w = 200.0;
        h.viewport_h = 100.0;
        h.text_run_count = 4;
        session.set_tree(&h, columns_from(&[spec(-1, 0, 100)]), vec![bfc_block(200.0, 100.0)]).unwrap();

        // Invalid UTF-8 → structured error, no replacement.
        let mut bad = V2AbiTextRunInput::utf8("ab");
        bad.bytes = vec![0xFF, 0xFE, 0x41];
        let error = session.stage_text_run(0, bad).unwrap_err();
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_DECODE);
        assert_eq!(
            error,
            V2AbiError::TextDecode {
                run_id: 0,
                reason: V2AbiTextDecodeReason::InvalidUtf8 { valid_up_to: 0 }
            }
        );

        // Valid UTF-8 multibyte.
        session
            .stage_text_run(0, run_advances("中文a", &[16.0, 16.0, 8.0]))
            .expect("multibyte utf8");
        assert_eq!(session.staged_text(0), Some("中文a"));

        // UTF-16LE "ab".
        let mut le = V2AbiTextRunInput::utf8("");
        le.encoding = V2AbiTextEncoding::Utf16Le;
        le.bytes = vec![0x61, 0x00, 0x62, 0x00];
        le.advances = Some(vec![10.0, 10.0]);
        le.metrics = Some(metrics_20());
        session.stage_text_run(1, le).expect("utf16le");
        assert_eq!(session.staged_text(1), Some("ab"));

        // UTF-16BE "ab".
        let mut be = V2AbiTextRunInput::utf8("");
        be.encoding = V2AbiTextEncoding::Utf16Be;
        be.bytes = vec![0x00, 0x61, 0x00, 0x62];
        be.advances = Some(vec![10.0, 10.0]);
        be.metrics = Some(metrics_20());
        session.stage_text_run(2, be).expect("utf16be");
        assert_eq!(session.staged_text(2), Some("ab"));

        // Odd UTF-16 byte length → error.
        let mut odd = V2AbiTextRunInput::utf8("");
        odd.encoding = V2AbiTextEncoding::Utf16Le;
        odd.bytes = vec![0x61, 0x00, 0x62];
        let error = session.stage_text_run(3, odd).unwrap_err();
        assert_eq!(
            error,
            V2AbiError::TextDecode {
                run_id: 3,
                reason: V2AbiTextDecodeReason::OddUtf16ByteLength { len: 3 }
            }
        );
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_DECODE);

        // Lone surrogates replaced with U+FFFD (spec-allowed), paired surrogate decoded.
        let mut surrogate = V2AbiTextRunInput::utf8("");
        surrogate.encoding = V2AbiTextEncoding::Utf16Le;
        surrogate.bytes = vec![
            0x00, 0xD8, // lone high surrogate
            0x41, 0x00, // 'A'
            0x00, 0xDC, // lone low surrogate
            0x3D, 0xD8, 0x00, 0xDE, // U+1F600
        ];
        surrogate.advances = Some(vec![1.0, 1.0, 1.0, 1.0]);
        surrogate.metrics = Some(metrics_20());
        session.stage_text_run(3, surrogate).expect("surrogate replacement");
        assert_eq!(session.staged_text(3), Some("\u{FFFD}A\u{FFFD}\u{1F600}"));

        assert_eq!(V2AbiTextEncoding::from_u32(0), Some(V2AbiTextEncoding::Utf8));
        assert_eq!(V2AbiTextEncoding::from_u32(1), Some(V2AbiTextEncoding::Utf16Le));
        assert_eq!(V2AbiTextEncoding::from_u32(2), Some(V2AbiTextEncoding::Utf16Be));
        assert_eq!(V2AbiTextEncoding::from_u32(3), None);
        assert_eq!(V2AbiTextEncoding::Utf16Be.as_u32(), 2);

        // Decoded char semantics drive line start/end and width.
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut text_session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("中文", &[16.0, 16.0]))],
            1,
            (200.0, 100.0),
        );
        relayout_now(&mut text_session);
        let lines = text_session.output_lines();
        assert_eq!(lines.len(), 1);
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 2));
        assert_close(lines[0].w, 32.0, "decoded char width");
    }

    // -----------------------------------------------------------------
    // 12. Missing / invalid text advances fail closed (never 0.5em)
    // -----------------------------------------------------------------

    #[test]
    fn m1507_text_advance_missing_and_invalid_never_half_em() {
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = build_session_with(
            styles.clone(),
            &specs,
            &[(0, V2AbiTextRunInput::utf8("ab").with_metrics(metrics_20()))],
            1,
            (200.0, 100.0),
        );
        let before_digest = session.output_digest();
        let h = current_header(&session);
        let error = session.relayout(&h, &[]).unwrap_err();
        assert_eq!(error, V2AbiError::TextAdvanceMissing { row: 1, run_id: 0 });
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_ADVANCE_MISSING);
        assert!(!session.has_output());
        assert_eq!(session.output_digest(), before_digest);
        assert_eq!(session.session_generation(), 1);

        // Invalid explicit advances / metrics rejected at staging with stable codes.
        let mut mismatch = V2AbiTextRunInput::utf8("ab");
        mismatch.advances = Some(vec![10.0]);
        mismatch.metrics = Some(metrics_20());
        let error = session.stage_text_run(0, mismatch).unwrap_err();
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_ADVANCE_COUNT);
        let mut nan = V2AbiTextRunInput::utf8("ab");
        nan.advances = Some(vec![10.0, f32::NAN]);
        nan.metrics = Some(metrics_20());
        let error = session.stage_text_run(0, nan).unwrap_err();
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_INPUT_INVALID);
        let mut negative = V2AbiTextRunInput::utf8("ab");
        negative.advances = Some(vec![10.0, -1.0]);
        negative.metrics = Some(metrics_20());
        assert_eq!(
            session.stage_text_run(0, negative).unwrap_err().code(),
            V2_ABI_ERR_TEXT_INPUT_INVALID
        );
        let mut overflow = V2AbiTextRunInput::utf8("ab");
        overflow.advances = Some(vec![f32::MAX, f32::MAX]);
        overflow.metrics = Some(metrics_20());
        let error = session.stage_text_run(0, overflow).unwrap_err();
        assert_eq!(
            error,
            V2AbiError::TextInputInvalid {
                run_id: 0,
                field: "advance_sum",
                value: f32::INFINITY
            }
        );
        let mut bad_metrics = metrics_20();
        bad_metrics.normal_line_height = 0.0;
        let mut zero_lh = V2AbiTextRunInput::utf8("ab");
        zero_lh.advances = Some(vec![10.0, 10.0]);
        zero_lh.metrics = Some(bad_metrics);
        assert_eq!(
            session.stage_text_run(0, zero_lh).unwrap_err().code(),
            V2_ABI_ERR_TEXT_INPUT_INVALID
        );
        let mut nan_ascent = metrics_20();
        nan_ascent.ascent = f32::NAN;
        let mut bad_ascent = V2AbiTextRunInput::utf8("ab");
        bad_ascent.advances = Some(vec![10.0, 10.0]);
        bad_ascent.metrics = Some(nan_ascent);
        assert_eq!(
            session.stage_text_run(0, bad_ascent).unwrap_err().code(),
            V2_ABI_ERR_TEXT_INPUT_INVALID
        );
        // font_asset_id sentinel inside staging input is invalid.
        let mut sentinel = V2AbiTextRunInput::utf8("ab");
        sentinel.font_asset_id = Some(V2_ABI_FONT_ASSET_NONE);
        assert_eq!(
            session.stage_text_run(0, sentinel).unwrap_err().code(),
            V2_ABI_ERR_INVALID_FONT_ASSET_ID
        );
        // Out-of-range run id when header is committed.
        let error = session.stage_text_run(1, run_advances("a", &[5.0])).unwrap_err();
        assert_eq!(error, V2AbiError::TextRunOutOfRange { run_id: 1, text_run_count: 1 });

        // Staging table still holds the original invalid-advance run.
        assert_eq!(session.staged_text(0), Some("ab"));

        // Missing staged run → TextRunMissing.
        session.remove_text_run(0);
        let error = session.relayout(&h, &[]).unwrap_err();
        assert_eq!(error, V2AbiError::TextRunMissing { run_id: 0 });
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_RUN_MISSING);

        // HAS_TEXT node with text_run_id = NONE_TEXT_RUN → TextRunMissing.
        let mut cols = columns_from(&specs);
        cols.text_run_id[1] = NONE_TEXT_RUN;
        let mut none_session = V2AbiSession::new();
        let mut none_header = header(2, 2, 0);
        none_header.viewport_w = 200.0;
        none_header.viewport_h = 100.0;
        none_session.set_tree(&none_header, cols, styles.clone()).unwrap();
        let error = none_session.relayout(&none_header, &[]).unwrap_err();
        assert_eq!(error, V2AbiError::TextRunMissing { run_id: NONE_TEXT_RUN });
        assert_eq!(error.code(), V2_ABI_ERR_TEXT_RUN_MISSING);

        // Valid explicit advances are used verbatim (width 30, not 0.5em = 16).
        let mut ok_session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 100.0),
        );
        relayout_now(&mut ok_session);
        let lines = ok_session.output_lines();
        assert_eq!(lines.len(), 1);
        assert_close(lines[0].w, 30.0, "explicit advances width");
        assert_close(ok_session.output_rows()[1].rect_border[3], 20.0, "text block height");
    }

    // -----------------------------------------------------------------
    // 13. FontAsset chain advances / derived metrics
    // -----------------------------------------------------------------

    fn synthetic_asset(
        code_points: Vec<u32>,
        advances: Vec<f32>,
        kern: Vec<KernEntry>,
        ascent: f32,
        descent: f32,
        line_gap: f32,
    ) -> FontAsset {
        FontAsset {
            version: 1,
            flags: if kern.is_empty() { 0 } else { 2 },
            face_index: 0,
            font_hash: 0x4654_0001,
            metrics: AssetFontMetrics {
                units_per_em: 1000,
                font_size_px: 16.0,
                ascent,
                descent,
                line_gap,
                x_height: Some(6.0),
            },
            glyph_count: code_points.len() as u32,
            advance_mode: 1,
            code_points,
            advances,
            kern_pairs: kern,
            coverage_intervals: Vec::new(),
            prohibit_start_intervals: Vec::new(),
            prohibit_end_intervals: Vec::new(),
            v2: None,
        }
    }

    #[test]
    fn m1507_font_asset_chain_scales_advances_and_derives_metrics() {
        let asset = synthetic_asset(
            vec![u32::from('a'), u32::from('b')],
            vec![40.0, 20.0],
            vec![KernEntry {
                left: u32::from('a'),
                right: u32::from('b'),
                value: -4.0,
            }],
            12.0,
            4.0,
            0.0,
        );
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = V2AbiSession::new();
        session.register_font_chain(7, vec![asset.clone()]).expect("register chain");
        assert_eq!(session.font_asset_ids(), vec![7]);
        assert_eq!(session.font_asset_count(), 1);
        let mut h = header(2, 2, 1);
        h.viewport_w = 200.0;
        h.viewport_h = 100.0;
        h.font_asset_id = 7;
        h.root_font_size = 16.0;
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, V2AbiTextRunInput::utf8("ab")).unwrap();
        relayout_now(&mut session);
        let lines = session.output_lines();
        assert_eq!(lines.len(), 1);
        // scale = 16/16 = 1; advances = [40, 20 + kern(-4)] = [40, 16] → total 56.
        assert_close(lines[0].w, 56.0, "kerned advance width");
        assert_close(lines[0].baseline_y, 12.0, "derived baseline");
        assert_close(lines[0].h, 16.0, "derived line height (12 + 4 + 0)");
        assert_close(session.output_rows()[1].rect_border[3], 16.0, "derived text box height");

        let driver_out = direct_driver_layout(
            &session,
            &[
                None,
                Some(V2TextInput {
                    text: "ab".to_string(),
                    advances: vec![40.0, 16.0],
                    ascent: 12.0,
                    descent: 4.0,
                    normal_line_height: 16.0,
                    line_ascent: Some(12.0),
                    line_box_height: Some(16.0),
                    trim_width: None,
                    x_height: Some(6.0),
                    soft_hyphen_advance: None,
                }),
            ],
        );
        assert_box_matches_driver(&session.output_rows()[1], &driver_out.boxes[1], "font chain box");
        assert_close(lines[0].w, driver_out.lines[0].width, "font chain line width");

        // Requested size 32 (scale 2) + kerning disabled: advances = [80, 40]; metrics doubled.
        session.remove_text_run(0);
        session
            .stage_text_run(
                0,
                V2AbiTextRunInput::utf8("ab")
                    .with_font_size_px(32.0)
                    .with_apply_kerning(false),
            )
            .unwrap();
        relayout_now(&mut session);
        let lines = session.output_lines();
        assert_close(lines[0].w, 120.0, "scaled no-kern width");
        assert_close(lines[0].baseline_y, 24.0, "scaled baseline");
        assert_close(lines[0].h, 32.0, "scaled line height");
        let driver_out = direct_driver_layout(
            &session,
            &[
                None,
                Some(V2TextInput {
                    text: "ab".to_string(),
                    advances: vec![80.0, 40.0],
                    ascent: 24.0,
                    descent: 8.0,
                    normal_line_height: 32.0,
                    line_ascent: Some(24.0),
                    line_box_height: Some(32.0),
                    trim_width: None,
                    x_height: Some(12.0),
                    soft_hyphen_advance: None,
                }),
            ],
        );
        assert_box_matches_driver(&session.output_rows()[1], &driver_out.boxes[1], "scaled box");

        // Missing glyph on all faces → FontAdvance::MissingGlyph (never a guess).
        session.remove_text_run(0);
        session.stage_text_run(0, V2AbiTextRunInput::utf8("az")).unwrap();
        let error = session.relayout(&current_header(&session), &[]).unwrap_err();
        assert!(matches!(
            error,
            V2AbiError::FontAdvance {
                run_id: 0,
                source: FontAdvanceError::MissingGlyph { code_point: 0x7A }
            }
        ));
        assert_eq!(error.code(), V2_ABI_ERR_FONT_ADVANCE);

        // Two-face fallback chain: face 1 lacks 'b', face 2 covers it.
        let face_a = synthetic_asset(vec![u32::from('a')], vec![40.0], Vec::new(), 12.0, 4.0, 0.0);
        let face_b = synthetic_asset(vec![u32::from('b')], vec![30.0], Vec::new(), 12.0, 4.0, 0.0);
        let mut multi = V2AbiSession::new();
        multi.register_font_chain(9, vec![face_a, face_b]).expect("multi face chain");
        let mut multi_header = h;
        multi_header.font_asset_id = 9;
        multi.set_tree(&multi_header, columns_from(&specs), styles.clone()).unwrap();
        multi.stage_text_run(0, V2AbiTextRunInput::utf8("ab")).unwrap();
        relayout_now(&mut multi);
        assert_close(multi.output_lines()[0].w, 70.0, "two-face fallback width");

        // Unregistered asset id → FontAssetMissing.
        let mut missing = V2AbiSession::new();
        let mut missing_header = header(2, 2, 1);
        missing_header.viewport_w = 200.0;
        missing_header.viewport_h = 100.0;
        missing_header.font_asset_id = 11;
        missing.set_tree(&missing_header, columns_from(&specs), styles).unwrap();
        missing.stage_text_run(0, V2AbiTextRunInput::utf8("ab")).unwrap();
        let error = missing.relayout(&missing_header, &[]).unwrap_err();
        assert_eq!(error, V2AbiError::FontAssetMissing { font_asset_id: 11, run_id: 0 });
        assert_eq!(error.code(), V2_ABI_ERR_FONT_ASSET_MISSING);

        // FAF1 byte registration from committed fixture + decode guards.
        const FAF1_FIXTURE: &[u8] = include_bytes!("../tests/fixtures/font_asset_v1.faf1");
        let mut registry = V2AbiSession::new();
        registry.register_font_asset(5, FAF1_FIXTURE).expect("fixture decodes");
        assert_eq!(registry.font_asset_ids(), vec![5]);
        assert_eq!(registry.register_font_asset(6, &[0u8; 16]).unwrap_err().code(), V2_ABI_ERR_FONT_ASSET_DECODE);
        assert_eq!(registry.font_asset_ids(), vec![5], "failed decode leaves registry unchanged");
        assert_eq!(
            registry.register_font_asset(V2_ABI_FONT_ASSET_NONE, FAF1_FIXTURE).unwrap_err().code(),
            V2_ABI_ERR_INVALID_FONT_ASSET_ID
        );
        assert_eq!(registry.register_font_chain(8, Vec::new()).unwrap_err().code(), V2_ABI_ERR_EMPTY_FONT_CHAIN);
        registry.clear_font_assets();
        assert_eq!(registry.font_asset_count(), 0);
    }

    // -----------------------------------------------------------------
    // 13b. FontAsset FAF1 v2 decode wiring (M158)
    // -----------------------------------------------------------------

    fn decode_hex_v2(text: &str) -> Vec<u8> {
        let clean: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = clean.as_bytes();
        assert!(bytes.len() % 2 == 0);
        let mut out = Vec::with_capacity(bytes.len() / 2);
        for index in (0..bytes.len()).step_by(2) {
            let pair = std::str::from_utf8(&bytes[index..index + 2]).expect("hex pair");
            out.push(u8::from_str_radix(pair, 16).expect("valid hex"));
        }
        out
    }

    #[test]
    fn m158_v2_font_asset_bytes_register_and_drive_layout_from_font_units() {
        use crate::style::font_asset::units_to_px;
        const V2_RICH_HEX: &str =
            include_str!("../../audit-font-metrics/tests/golden/faf1_v2_m140_rich.hex");
        const V2_BASIC_HEX: &str =
            include_str!("../../audit-font-metrics/tests/golden/faf1_v2_basic.hex");
        const V1_FIXTURE: &[u8] = include_bytes!("../tests/fixtures/font_asset_v1.faf1");

        let rich_bytes = decode_hex_v2(V2_RICH_HEX);
        assert_eq!(rich_bytes.len(), 312);
        let styles = vec![bfc_block(300.0, 160.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];

        let mut session = V2AbiSession::new();
        session.register_font_asset(7, &rich_bytes).expect("v2 rich golden registers");
        assert_eq!(session.font_asset_ids(), vec![7]);
        let mut h = header(2, 2, 1);
        h.viewport_w = 300.0;
        h.viewport_h = 160.0;
        h.font_asset_id = 7;
        h.root_font_size = 32.0;
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, V2AbiTextRunInput::utf8("AV")).unwrap();
        relayout_now(&mut session);
        let lines = session.output_lines();
        assert_eq!(lines.len(), 1);
        // A: 1344*32/2048 = 21.0; V: 1408*32/2048 = 22.0; kern -160*32/2048 = -2.5.
        assert_close(lines[0].w, 40.5, "v2 canonical kerned width");
        assert_close(lines[0].baseline_y, 25.59375, "v2 ascender-units baseline");
        assert_close(lines[0].h, 33.046875, "v2 natural line height from units");
        assert_close(session.output_rows()[1].rect_border[3], 33.046875, "v2 text box height");

        // v1 fixture still registers alongside v2 bytes.
        session.register_font_asset(5, V1_FIXTURE).expect("v1 fixture still registers");
        assert_eq!(session.font_asset_ids(), vec![5, 7]);

        // Tampered v2 bytes fail closed and leave the registry untouched.
        let mut tampered = rich_bytes.clone();
        tampered[104] ^= 0x01;
        assert!(matches!(
            session.register_font_asset(9, &tampered),
            Err(V2AbiError::FontAssetDecode { font_asset_id: 9, .. })
        ));
        assert_eq!(session.font_asset_ids(), vec![5, 7]);

        // Non-power-of-two upem: 24px basic golden exercises canonical units_to_px
        // rounding (600*24/1000 bits 0x41666666 vs legacy baked-px scaling 0x41666667).
        let basic_bytes = decode_hex_v2(V2_BASIC_HEX);
        let mut basic_session = V2AbiSession::new();
        basic_session.register_font_asset(8, &basic_bytes).expect("v2 basic golden registers");
        let mut bh = header(2, 2, 1);
        bh.viewport_w = 300.0;
        bh.viewport_h = 160.0;
        bh.font_asset_id = 8;
        bh.root_font_size = 24.0;
        basic_session.set_tree(&bh, columns_from(&specs), styles).unwrap();
        basic_session.stage_text_run(0, V2AbiTextRunInput::utf8("A")).unwrap();
        relayout_now(&mut basic_session);
        let basic_lines = basic_session.output_lines();
        assert_eq!(basic_lines.len(), 1);
        let expected_advance = units_to_px(600.0, 24.0, 1000);
        let legacy_advance = units_to_px(600.0, 16.0, 1000) * (24.0_f32 / 16.0_f32);
        assert_eq!(expected_advance.to_bits(), 0x4166_6666);
        assert_eq!(legacy_advance.to_bits(), 0x4166_6667);
        assert_eq!(basic_lines[0].w.to_bits(), expected_advance.to_bits());
        assert_eq!(
            basic_lines[0].baseline_y.to_bits(),
            units_to_px(800.0, 24.0, 1000).to_bits(),
            "v2 baseline derives from ascenderUnits, not baked px"
        );
    }

    // -----------------------------------------------------------------
    // 14. Scroll / sticky input plumbing
    // -----------------------------------------------------------------

    #[test]
    fn m1507_scroll_and_sticky_input_plumbing() {
        let mut sticky_style = block(100.0, 30.0);
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_TOP_UNIT,
            TYPED_STYLE_WORD_TOP_VALUE,
            10.0,
        );
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_LEFT_UNIT,
            TYPED_STYLE_WORD_LEFT_VALUE,
            4.0,
        );
        let styles = vec![bfc_block(200.0, 100.0), sticky_style];
        let specs = [
            spec(-1, 0, 100),
            ColSpec {
                parent: 0,
                style_id: 1,
                external: 101,
                flags: V2NodeFlags::STICKY,
            },
        ];
        let mut session = build_session(styles, &specs);
        let report = session
            .relayout_viewport(&[], 400.0, 300.0, 12.5, -7.0, 2.0)
            .expect("relayout with scroll");
        assert_eq!(report.viewport_w, 400.0);
        assert_eq!(report.viewport_h, 300.0);
        assert_eq!(report.scroll_x, 12.5);
        assert_eq!(report.scroll_y, -7.0);
        assert_eq!(report.dpr, 2.0);
        assert_eq!(session.last_viewport(), Some((400.0, 300.0)));
        assert_eq!(session.last_scroll(), Some((12.5, -7.0)));
        assert_eq!(session.last_dpr(), 2.0);
        assert_eq!(session.header().unwrap().scroll_x, 12.5);
        assert_eq!(session.header().unwrap().dpr, 2.0);

        // Sticky node: layout static border box unchanged; sticky table + displaced margin
        // box solved from Header scroll (top:10 / left:4), containing block = root content box.
        // viewport_start = (12.5, -7); sticky_start = (16.5, 3) > static (0, 0) ⇒ shift (16.5, 3).
        let rows = session.output_rows();
        assert_eq!(rows[1].rect_border, [0.0, 0.0, 100.0, 30.0]);
        assert_eq!(rows[1].rect_margin, [16.5, 3.0, 100.0, 30.0]);
        assert_eq!(session.margin_rect(1), Some([16.5, 3.0, 100.0, 30.0]));
        assert_ne!(rows[1].flags_out & V2_ABI_FLAG_STICKY, 0);
        assert_eq!(rows[1].sticky_index, 0);
        assert_eq!(rows[0].sticky_index, V2_ABI_STICKY_INDEX_NONE);
        assert_eq!(session.sticky_row_count(), 1);
        assert_eq!(session.sticky_index(1), Some(0));
        assert!(session.sticky_index(0).is_none());
        assert!(!session.output_availability().sticky_table_pending);

        let sticky_bytes = session.sticky_row_bytes();
        let sticky_bytes = sticky_bytes.as_slice();
        assert_eq!(sticky_bytes.len(), V2_ABI_STICKY_STRIDE_BYTES);
        assert_eq!(read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_NODE_INDEX), 1);
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_MARGIN_BOX + 0),
            16.5,
            "sticky margin x",
        );
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_MARGIN_BOX + 4),
            3.0,
            "sticky margin y",
        );
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_CONSTRAINT_CB_RECT + 8),
            200.0,
            "sticky cb w",
        );
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_INSET_TOP),
            10.0,
            "sticky inset top",
        );
        assert_eq!(
            read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_INSET_RIGHT),
            crate::layout::rich_output::STICKY_AUTO_INSET_SENTINEL.to_bits()
        );
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_INSET_LEFT),
            4.0,
            "sticky inset left",
        );
        assert_eq!(
            read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_FLAGS),
            crate::layout::rich_output::STICKY_FLAG_IS_STICKY
                | crate::layout::rich_output::STICKY_FLAG_SHIFTED_X
                | crate::layout::rich_output::STICKY_FLAG_SHIFTED_Y
        );
        assert_eq!(read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_SUBTREE_END), 2);

        // Non-finite scroll rejected atomically (no state / output change).
        let state_before = session.state_hash();
        let digest_before = session.output_digest();
        let error = session
            .relayout_viewport(&[], 400.0, 300.0, f32::NAN, 0.0, 1.0)
            .unwrap_err();
        assert!(matches!(error, V2AbiError::InvalidScroll { x, y } if x.is_nan() && y == 0.0));
        assert_eq!(error.code(), V2_ABI_ERR_INVALID_SCROLL);
        assert_eq!(session.state_hash(), state_before);
        assert_eq!(session.output_digest(), digest_before);
        assert_eq!(session.last_scroll(), Some((12.5, -7.0)));

        // Invalid viewport rejected atomically.
        let error = session
            .relayout_viewport(&[], 0.0, 300.0, 0.0, 0.0, 1.0)
            .unwrap_err();
        assert_eq!(error.code(), V2_ABI_ERR_INVALID_VIEWPORT);
        assert_eq!(session.output_digest(), digest_before);

        // Out-of-range dirty row → tree error, outputs untouched.
        let error = session.relayout_viewport(&[99], 400.0, 300.0, 0.0, 0.0, 1.0).unwrap_err();
        assert!(matches!(error, V2AbiError::Tree(V2TreeError::DirtyRowOutOfRange { row: 99, .. })));
        assert_eq!(session.output_digest(), digest_before);

        // Scroll change alone relayouts cleanly, records new offsets and re-solves sticky:
        // viewport_start = (-3, 22); sticky_start = (1, 32) > static (0, 0) ⇒ shift (1, 32).
        let report = session.relayout_viewport(&[], 400.0, 300.0, -3.0, 22.0, 1.5).unwrap();
        assert_eq!((report.scroll_x, report.scroll_y), (-3.0, 22.0));
        assert_eq!(session.last_scroll(), Some((-3.0, 22.0)));
        assert_eq!(session.last_dpr(), 1.5);
        assert_eq!(session.margin_rect(1), Some([1.0, 32.0, 100.0, 30.0]));
        assert_eq!(session.sticky_row_count(), 1);
    }

    // -----------------------------------------------------------------
    // 15. Multi-session isolation
    // -----------------------------------------------------------------

    #[test]
    fn m1507_multi_session_isolation() {
        let mut session_a = build_session(
            vec![block(100.0, 40.0)],
            &[spec(-1, 0, 100)],
        );
        let mut session_b = build_session(
            vec![flex_row(300.0, 100.0), flex_grow_item(1.0, 40.0), flex_grow_item(2.0, 40.0)],
            &[spec(-1, 0, 200), spec(0, 1, 201), spec(0, 2, 202)],
        );
        let report_a = relayout_now(&mut session_a);
        let report_b = relayout_now(&mut session_b);
        assert!(report_a.full && report_b.full);
        assert_eq!(session_a.output_rows()[0].rect_border, [0.0, 0.0, 100.0, 40.0]);
        assert_eq!(session_b.output_rows()[1].rect_border, [0.0, 0.0, 100.0, 40.0]);
        assert_eq!(session_b.output_rows()[2].rect_border, [100.0, 0.0, 200.0, 40.0]);
        assert_ne!(session_a.state_hash(), session_b.state_hash());
        let b_bytes = session_b.output_bytes();
        let b_digest = session_b.output_digest();

        // Delta on A must not bleed into B's session/output/driver cache.
        session_a
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(0, block(150.0, 60.0))],
                ..Default::default()
            })
            .expect("A delta");
        let report_a2 = relayout_now(&mut session_a);
        assert!(!report_a2.full, "A's second relayout stays incremental");
        assert_eq!(session_a.output_rows()[0].rect_border, [0.0, 0.0, 150.0, 60.0]);
        assert_eq!(session_b.output_bytes(), b_bytes, "B output untouched by A delta");
        assert_eq!(session_b.output_digest(), b_digest);

        let report_b2 = relayout_now(&mut session_b);
        assert!(!report_b2.full);
        assert_eq!(session_b.output_bytes(), b_bytes);
        assert_eq!(session_b.output_rows()[2].rect_border, [100.0, 0.0, 200.0, 40.0]);

        // Separate opaque handles stay independent across destroy.
        let handle_a = v2_abi_session_create();
        let handle_b = v2_abi_session_create();
        assert!(!handle_a.is_null() && !handle_b.is_null());
        assert_ne!(handle_a, handle_b);
        unsafe {
            let a = v2_abi_session_ref(handle_a).expect("handle a");
            let b = v2_abi_session_ref(handle_b).expect("handle b");
            let h = header(1, 1, 0);
            a.set_tree(&h, columns_from(&[spec(-1, 0, 1)]), vec![block(10.0, 10.0)]).unwrap();
            b.set_tree(&h, columns_from(&[spec(-1, 0, 2)]), vec![block(20.0, 20.0)]).unwrap();
            v2_abi_session_destroy(handle_b);
            let h_a = current_header(a);
            a.relayout(&h_a, &[]).unwrap();
            assert_eq!(a.output_rows()[0].rect_border, [0.0, 0.0, 10.0, 10.0]);
            assert_eq!(a.node_count(), 1);
            v2_abi_session_destroy(handle_a);
        }
    }

    // -----------------------------------------------------------------
    // 16. Raw pointer adapters: null / alignment / u32::MAX capacity guards
    // -----------------------------------------------------------------

    #[test]
    fn m1507_raw_pointer_adapters_null_alignment_and_capacity_guards() {
        // Zero length never touches the pointer (null included).
        assert!(unsafe { v2_abi_read_bytes(ptr::null(), 0) }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_u32_column(ptr::null(), 0, "x") }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_i32_column(ptr::null(), 0, "x") }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_f32_column(ptr::null(), 0, "x") }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_u16_column(ptr::null(), 0, "x") }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_dirty_rows(ptr::null(), 0) }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_style_table(ptr::null(), 0) }.unwrap().is_empty());
        assert!(unsafe { v2_abi_read_font_asset_bytes(ptr::null(), 0) }.unwrap().is_empty());

        // Non-zero length with null pointer → NullPointer.
        let err = unsafe { v2_abi_read_bytes(ptr::null(), 4) }.unwrap_err();
        assert_eq!(err, V2AbiError::NullPointer { what: "bytes", len: 4 });
        assert_eq!(err.code(), V2_ABI_ERR_NULL_POINTER);
        assert_eq!(
            unsafe { v2_abi_read_u32_column(ptr::null(), 1, "col") }.unwrap_err(),
            V2AbiError::NullPointer { what: "col", len: 1 }
        );

        let data = [1u32, 2, 3, 4];

        // u32::MAX forged lengths rejected before any allocation/dereference (m1217 pattern).
        let err = unsafe { v2_abi_read_bytes(data.as_ptr() as *const u8, u32::MAX) }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let err = unsafe { v2_abi_read_u32_column(data.as_ptr(), u32::MAX, "col") }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let err = unsafe { v2_abi_read_f32_column(data.as_ptr() as *const f32, u32::MAX, "col") }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let err = unsafe { v2_abi_read_dirty_rows(data.as_ptr(), u32::MAX) }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let err = unsafe { v2_abi_read_style_table(data.as_ptr(), u32::MAX) }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        let err = unsafe {
            v2_abi_read_node_columns(
                u32::MAX,
                data.as_ptr() as *const i32,
                data.as_ptr(),
                data.as_ptr(),
                data.as_ptr(),
                data.as_ptr() as *const f32,
                data.as_ptr() as *const f32,
                data.as_ptr() as *const u16,
                data.as_ptr() as *const u16,
                data.as_ptr(),
            )
        }
        .unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);
        // Byte length just over V2_ABI_MAX_BYTES rejected without deref (aligned dangling ptr).
        let over_cap_ptr = 0x1000usize as *const u8;
        let err = unsafe { v2_abi_read_bytes(over_cap_ptr, (V2_ABI_MAX_BYTES + 1) as u32) }.unwrap_err();
        assert!(matches!(err, V2AbiError::CapacityExceeded { .. }));
        // style_count over V2_ABI_MAX_STYLES rejected.
        let err = unsafe { v2_abi_read_style_table(data.as_ptr(), (V2_ABI_MAX_STYLES + 1) as u32) }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_CAPACITY_EXCEEDED);

        // Misaligned pointers rejected with alignment details.
        let raw = [0u8; 32];
        let misaligned_u32 = unsafe { raw.as_ptr().add(1) } as *const u32;
        let err = unsafe { v2_abi_read_u32_column(misaligned_u32, 1, "mis_u32") }.unwrap_err();
        assert_eq!(
            err,
            V2AbiError::MisalignedPointer {
                what: "mis_u32",
                address: misaligned_u32 as usize,
                align: 4
            }
        );
        assert_eq!(err.code(), V2_ABI_ERR_MISALIGNED_POINTER);
        let misaligned_f32 = unsafe { raw.as_ptr().add(1) } as *const f32;
        assert_eq!(
            unsafe { v2_abi_read_f32_column(misaligned_f32, 1, "mis_f32") }.unwrap_err().code(),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        let misaligned_i32 = unsafe { raw.as_ptr().add(2) } as *const i32;
        assert_eq!(
            unsafe { v2_abi_read_i32_column(misaligned_i32, 1, "mis_i32") }.unwrap_err().code(),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        let misaligned_u16 = unsafe { raw.as_ptr().add(1) } as *const u16;
        let err = unsafe { v2_abi_read_u16_column(misaligned_u16, 1, "mis_u16") }.unwrap_err();
        assert_eq!(err.code(), V2_ABI_ERR_MISALIGNED_POINTER);

        // Null pointer in one node column → NullPointer naming that column.
        let err = unsafe {
            v2_abi_read_node_columns(
                2,
                data.as_ptr() as *const i32,
                ptr::null(),
                data.as_ptr(),
                data.as_ptr(),
                data.as_ptr() as *const f32,
                data.as_ptr() as *const f32,
                data.as_ptr() as *const u16,
                data.as_ptr() as *const u16,
                data.as_ptr(),
            )
        }
        .unwrap_err();
        assert_eq!(err, V2AbiError::NullPointer { what: "columns.style_id", len: 2 });
    }

    // -----------------------------------------------------------------
    // 17. Raw pointer adapters round-trip into a working session
    // -----------------------------------------------------------------

    #[test]
    fn m1507_raw_pointer_adapters_roundtrip_and_layout() {
        let parents = [-1i32, 0, 0];
        let style_ids = [0u32, 1, 2];
        let flags = [0u32, 0, 0];
        let text_run_ids = [NONE_TEXT_RUN, NONE_TEXT_RUN, NONE_TEXT_RUN];
        let intrinsic_w = [0.0f32, 0.0, 0.0];
        let intrinsic_h = [0.0f32, 0.0, 0.0];
        let col_span = [1u16, 1, 1];
        let row_span = [1u16, 1, 1];
        let external = [100u32, 101, 102];
        let columns = unsafe {
            v2_abi_read_node_columns(
                3,
                parents.as_ptr(),
                style_ids.as_ptr(),
                flags.as_ptr(),
                text_run_ids.as_ptr(),
                intrinsic_w.as_ptr(),
                intrinsic_h.as_ptr(),
                col_span.as_ptr(),
                row_span.as_ptr(),
                external.as_ptr(),
            )
        }
        .expect("read node columns");
        assert_eq!(columns.parent_index, parents.to_vec());
        assert_eq!(columns.style_id, style_ids.to_vec());
        assert_eq!(columns.flags, flags.to_vec());
        assert_eq!(columns.text_run_id, text_run_ids.to_vec());
        assert_eq!(columns.external_node_id, external.to_vec());

        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0), block(100.0, 30.0)];
        let flat: Vec<u32> = styles.iter().flat_map(|record| record.iter().copied()).collect();
        let style_table = unsafe { v2_abi_read_style_table(flat.as_ptr(), 3) }.expect("read styles");
        assert_eq!(style_table.len(), 3);
        for (row, expected) in styles.iter().enumerate() {
            assert_eq!(&style_table[row], expected);
        }

        let dirty = unsafe { v2_abi_read_dirty_rows([1u32, 2].as_ptr(), 2) }.expect("dirty rows");
        assert_eq!(dirty, vec![1, 2]);
        assert_eq!(
            unsafe { v2_abi_read_u16_column(col_span.as_ptr(), 3, "col_span") }.unwrap(),
            vec![1u16, 1, 1]
        );
        assert_eq!(
            unsafe { v2_abi_read_i32_column(parents.as_ptr(), 3, "parents") }.unwrap(),
            parents.to_vec()
        );
        assert_eq!(
            unsafe { v2_abi_read_f32_column(intrinsic_w.as_ptr(), 3, "intrinsic_w") }.unwrap(),
            intrinsic_w.to_vec()
        );

        let mut session = V2AbiSession::new();
        let h = header(3, 3, 0);
        session.set_tree_flat_styles(&h, columns, &flat).expect("set_tree from adapters");
        let report = session.relayout(&h, &dirty).expect("relayout with adapter dirty rows");
        // First run is always full and touches the whole tree.
        assert!(report.full);
        assert_eq!(report.touched_row_count, 3);

        let rows = session.output_rows();
        assert_eq!(rows[0].rect_border, [0.0, 0.0, 300.0, 200.0]);
        assert_eq!(rows[1].rect_border, [0.0, 0.0, 100.0, 40.0]);
        assert_eq!(rows[2].rect_border, [0.0, 40.0, 100.0, 30.0]);
    }

    // -----------------------------------------------------------------
    // 18. Opaque handle helpers
    // -----------------------------------------------------------------

    #[test]
    fn m1507_opaque_handle_create_use_destroy() {
        match unsafe { v2_abi_session_ref(ptr::null_mut()) } {
            Err(error) => {
                assert_eq!(error, V2AbiError::InvalidHandle);
                assert_eq!(error.code(), V2_ABI_ERR_INVALID_HANDLE);
            }
            Ok(_) => panic!("null handle must be rejected"),
        }
        // Destroying null is a no-op.
        unsafe { v2_abi_session_destroy(ptr::null_mut()) };

        let handle = v2_abi_session_create();
        assert!(!handle.is_null());
        unsafe {
            let session = v2_abi_session_ref(handle).expect("valid handle");
            let h = header(1, 1, 0);
            session
                .set_tree(&h, columns_from(&[spec(-1, 0, 55)]), vec![block(80.0, 25.0)])
                .expect("set_tree through handle");
            let h2 = current_header(session);
            session.relayout(&h2, &[]).expect("relayout through handle");
            let rows = session.output_rows();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].external_node_id, 55);
            assert_eq!(rows[0].rect_border, [0.0, 0.0, 80.0, 25.0]);
            v2_abi_session_destroy(handle);
        }
    }

    // -----------------------------------------------------------------
    // 19. Rich columns: margin / clip / transform / paint_order_key availability
    // -----------------------------------------------------------------

    #[test]
    fn m1507_rich_columns_margin_clip_transform_availability() {
        // style 0: root block 300x200, overflow hidden, border 4px all sides.
        let mut root = block(300.0, 200.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        set_border(&mut root, 4.0, 4.0, 4.0, 4.0);
        // style 1: child block 400x50, margin top 10 / left 20 (overflows root padding box).
        let mut child = block(400.0, 50.0);
        set_margin(&mut child, 10.0, 0.0, 0.0, 20.0);
        // style 2: fixed child 100x50 at left 500 / top 10, z-index 5.
        let mut fixed = block(100.0, 50.0);
        set_position(&mut fixed, "fixed");
        set_px(&mut fixed, TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_WORD_LEFT_VALUE, 500.0);
        set_px(&mut fixed, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_WORD_TOP_VALUE, 10.0);
        fixed[TYPED_STYLE_WORD_Z_INDEX_KIND] = TYPED_STYLE_Z_INDEX_KIND_INTEGER;
        fixed[TYPED_STYLE_WORD_Z_INDEX_VALUE] = 5u32;
        // style 3: auto left margin → margin box undeterminable.
        let mut auto_margin = block(50.0, 20.0);
        auto_margin[TYPED_STYLE_WORD_MARGIN_LEFT_UNIT] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
        // style 4: transform ref non-zero (pending) + 20x20 block.
        let mut transformed = block(20.0, 20.0);
        transformed[TYPED_STYLE_WORD_TRANSFORM_REF] = 9;
        // style 5: clipping node with indeterminate (percent) border width.
        let mut percent_border = block(50.0, 20.0);
        set_enum_word(&mut percent_border, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        percent_border[TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT] = TYPED_STYLE_UNIT_PERCENT;
        percent_border[TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE] = 10.0f32.to_bits();
        // style 6: plain 10x10 block for grandchild.
        let grandchild = block(10.0, 10.0);

        let styles = vec![root, child, fixed, auto_margin, transformed, percent_border, grandchild];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            ColSpec { parent: 0, style_id: 2, external: 102, flags: V2NodeFlags::FIXED },
            spec(0, 3, 103),
            spec(0, 4, 104),
            spec(0, 5, 105),
            spec(5, 6, 106),
        ];
        let mut session = build_session_with(styles, &specs, &[], 0, (600.0, 400.0));
        relayout_now(&mut session);
        let rows = session.output_rows();
        assert_eq!(rows.len(), 7);

        // Root: content-box 300x200 + border 4 → border 308x208 at origin.
        assert_eq!(rows[0].rect_border, [0.0, 0.0, 308.0, 208.0]);
        assert_eq!(rows[0].rect_content, [4.0, 4.0, 300.0, 200.0]);
        assert_eq!(rows[0].rect_margin, [0.0, 0.0, 308.0, 208.0]);
        assert_eq!(session.margin_rect(0), Some([0.0, 0.0, 308.0, 208.0]));

        // Child border box at root content origin + margin (20, 10).
        assert_eq!(rows[1].rect_border, [24.0, 14.0, 400.0, 50.0]);
        assert_eq!(
            session.margin_rect(1),
            Some([4.0, 4.0, 420.0, 60.0]),
            "margin box = border box expanded by px margins"
        );
        // Clip: child border ∩ root padding box (= content box [4,4,300,200]) ∩ viewport.
        assert_eq!(session.clip_rect(1), Some([24.0, 14.0, 280.0, 50.0]));
        assert_eq!(rows[1].clip_rect, [24.0, 14.0, 280.0, 50.0]);
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_CLIPPED, V2_ABI_FLAG_CLIPPED);
        assert_eq!(rows[0].flags_out & V2_ABI_FLAG_CLIPPED, 0, "root fits viewport");
        assert_eq!(session.clip_rect(0), Some([0.0, 0.0, 308.0, 208.0]));

        // Fixed child escapes root overflow clip (only viewport constrains it).
        assert_eq!(rows[2].rect_border, [500.0, 10.0, 100.0, 50.0]);
        assert_eq!(session.clip_rect(2), Some([500.0, 10.0, 100.0, 50.0]));
        assert_eq!(rows[2].flags_out & V2_ABI_FLAG_FIXED, V2_ABI_FLAG_FIXED);
        assert_eq!(
            rows[2].flags_out & V2_ABI_FLAG_FIXED_CLIP_ESCAPED,
            V2_ABI_FLAG_FIXED_CLIP_ESCAPED
        );
        assert_eq!(rows[2].flags_out & V2_ABI_FLAG_CLIPPED, 0);

        // Auto margin → margin box unknown; row field keeps neutral zero (not fabricated).
        assert!(session.margin_rect(3).is_none());
        assert_eq!(rows[3].rect_margin, [0.0; 4]);

        // transform ref 0 → identity available; non-zero ref → None (pending Phase C).
        assert_eq!(session.transform_resolved(0), Some([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]));
        assert_eq!(session.transform_resolved(4), None);
        assert_eq!(rows[4].transform_resolved, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

        // paint_order_key = (z_index biased, preorder tree order); row 2 preorder pos = 2.
        assert_eq!(session.paint_order_key_of(2), Some(paint_order_key(5, 2)));
        assert_eq!(rows[2].paint_order_key, paint_order_key(5, 2));
        assert_eq!(session.paint_order_key_of(0), Some(paint_order_key(0, 0)));

        // Partial clip availability: row 5 (clips with indeterminate border) is resolvable,
        // its child row 6 inherits an indeterminate clip chain → None.
        assert!(session.clip_rect(5).is_some());
        assert!(session.clip_rect(6).is_none());
        assert_eq!(rows[6].clip_rect, [0.0; 4]);

        // scroll_w/h now computed: root padding box [4,4,300,200]; child row 1 right edge
        // 424 overflows → max(300, 424 - 4 + padRight 0) = 420; height stays 200.
        assert_eq!(session.scroll_size(0), Some([420.0, 200.0]));
        assert_eq!(rows[0].scroll_w, 420.0);
        assert_eq!(rows[0].scroll_h, 200.0);
        assert_eq!(session.scroll_size(1), Some([400.0, 50.0]));
        // Row 5 has an indeterminate (percent) border width → padding box unknown.
        assert!(session.scroll_size(5).is_none());
        assert_eq!(rows[5].scroll_w, 0.0);

        // Pending columns.
        assert!(session.sticky_index(0).is_none());
        assert!(session.clip_resolved(0).is_none());
        assert_eq!(rows[0].sticky_index, V2_ABI_STICKY_INDEX_NONE);
        assert_eq!(rows[0].clip_resolved, V2_ABI_CLIP_RESOLVED_NONE);
        assert_eq!(rows[0].transform_pct_flags, 0);

        let availability = session.output_availability();
        assert_eq!(availability.margin_rect_available_rows, 6);
        assert_eq!(availability.margin_rect_unavailable_rows, 1);
        assert_eq!(availability.transform_available_rows, 6);
        assert_eq!(availability.transform_unavailable_rows, 1);
        assert_eq!(availability.clip_rect_available_rows, 6);
        assert_eq!(availability.clip_rect_unavailable_rows, 1);
        assert_eq!(availability.scroll_size_available_rows, 6);
        assert_eq!(availability.scroll_size_unavailable_rows, 1);
        assert!(!availability.scroll_w_h_pending);
        assert!(!availability.ellipsis_flag_pending);
    }

    // -----------------------------------------------------------------
    // 20. Text run count growth / removal through apply_delta
    // -----------------------------------------------------------------

    #[test]
    fn m1507_text_run_count_growth_update_and_removal() {
        let styles = vec![flex_column(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101), text_spec(0, 1, 102)];
        let mut session = build_session_with(
            styles.clone(),
            &specs,
            &[(0, run_advances("a", &[10.0]))],
            1,
            (200.0, 100.0),
        );
        // Both text nodes reference run 0 initially.
        relayout_now(&mut session);
        assert_eq!(session.output_lines().len(), 2);
        assert_eq!(session.output_lines()[1].end_char, 1);

        // Grow text_run_count to 2, stage run 1, point row 2 at run 1 — same transaction.
        session
            .apply_delta(V2AbiDelta {
                text_run_count: Some(2),
                text_run_updates: vec![(1, run_advances("bb", &[5.0, 5.0]))],
                node_patches: vec![V2NodePatch::at_row(2).with_text_run_id(1)],
                ..Default::default()
            })
            .expect("text run growth delta");
        assert_eq!(session.text_run_count(), 2);
        assert_eq!(session.staged_text_run_ids(), vec![0, 1]);
        assert_eq!(session.staged_text(1), Some("bb"));
        relayout_now(&mut session);
        let lines = session.output_lines();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].end_char, 1);
        assert_close(lines[0].w, 10.0, "node 1 width");
        assert_eq!(lines[1].node_row, 2);
        assert_eq!(lines[1].end_char, 2);
        assert_close(lines[1].w, 10.0, "node 2 width");

        let mut fresh_specs = specs;
        fresh_specs[2].style_id = 1;
        let mut fresh = V2AbiSession::new();
        let mut fresh_header = header(3, 2, 2);
        fresh_header.viewport_w = 200.0;
        fresh_header.viewport_h = 100.0;
        fresh.set_tree(&fresh_header, columns_from(&fresh_specs), styles.clone()).unwrap();
        fresh.stage_text_run(0, run_advances("a", &[10.0])).unwrap();
        fresh.stage_text_run(1, run_advances("bb", &[5.0, 5.0])).unwrap();
        // Patch row 2's text_run_id explicitly to match the delta session.
        fresh
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_row(2).with_text_run_id(1)],
                ..Default::default()
            })
            .unwrap();
        relayout_now(&mut fresh);
        assert_outputs_close(&session, &fresh, "text run growth vs fresh");

        // Remove run 1 and point row 2 back at run 0 in one delta → relayout works.
        session
            .apply_delta(V2AbiDelta {
                text_run_removals: vec![1],
                node_patches: vec![V2NodePatch::at_row(2).with_text_run_id(0)],
                ..Default::default()
            })
            .expect("text run removal delta");
        assert_eq!(session.staged_text_run_ids(), vec![0]);
        relayout_now(&mut session);
        assert_eq!(session.output_lines()[1].end_char, 1);
    }

    // -----------------------------------------------------------------
    // 21. Output determinism / idempotent full tree
    // -----------------------------------------------------------------

    #[test]
    fn m1507_output_determinism_and_idempotent_full_tree() {
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let runs = [(0, run_advances("ab", &[10.0, 20.0]))];

        let mut a = build_session_with(styles.clone(), &specs, &runs, 1, (200.0, 100.0));
        let mut b = build_session_with(styles.clone(), &specs, &runs, 1, (200.0, 100.0));
        relayout_now(&mut a);
        relayout_now(&mut b);
        assert_outputs_close(&a, &b, "identical sessions deterministic outputs");
        assert_eq!(a.output_digest(), b.output_digest(), "digest deterministic");
        assert_eq!(a.state_hash(), b.state_hash(), "state hash deterministic");
        let first_rows = a.output_rows().to_vec();
        let first_lines = a.output_lines().to_vec();
        let first_bytes = a.output_bytes();
        let first_lines_bytes = a.lines_bytes();
        let first_row_gen = a.row_output_gen().to_vec();
        let first_line_gen = a.line_gen().to_vec();

        // Re-commit identical full tree: session bumps generation but generations/touched stay
        // clean (idempotent full commit), outputs cleared then rebuilt identically.
        let h = current_header(&a);
        let report = a.set_tree(&h, columns_from(&specs), styles).expect("idempotent set_tree");
        assert_eq!(report.session_generation, 2);
        assert!(!a.has_output());
        let relayout_report = relayout_now(&mut a);
        assert_eq!(relayout_report.touched_row_count, 0);
        assert_eq!(relayout_report.bumped_row_count, 0);
        assert_eq!(a.output_rows(), first_rows.as_slice());
        assert_eq!(a.output_lines(), first_lines.as_slice());
        assert_eq!(a.output_bytes(), first_bytes);
        assert_eq!(a.lines_bytes(), first_lines_bytes);
        assert_eq!(a.row_output_gen(), first_row_gen.as_slice());
        assert_eq!(a.line_gen(), first_line_gen.as_slice());
        assert!(a.touched_rows().is_empty());
    }

    // -----------------------------------------------------------------
    // 22. Output availability before set_tree / relayout
    // -----------------------------------------------------------------

    #[test]
    fn m1507_output_availability_before_any_relayout() {
        let mut session = V2AbiSession::new();
        assert!(!session.has_output());
        assert!(session.output_rows().is_empty());
        assert!(session.output_lines().is_empty());
        assert_eq!(session.sticky_row_count(), 0);
        assert!(session.row_output_gen().is_empty());
        assert!(session.line_gen().is_empty());
        assert!(session.touched_rows().is_empty());
        assert!(session.touched_ranges().is_empty());
        assert_eq!(session.output_session_generation(), 0);
        assert_eq!(session.relayout_count(), 0);
        assert!(session.last_viewport().is_none());
        assert!(session.last_scroll().is_none());
        assert_eq!(session.last_dpr(), 0.0);
        assert!(session.header().is_none());
        assert!(session.margin_rect(0).is_none());
        assert!(session.clip_rect(0).is_none());
        assert!(session.transform_resolved(0).is_none());
        assert!(session.paint_order_key_of(0).is_none());

        let availability = session.output_availability();
        assert!(!availability.has_output);
        assert!(!availability.rect_border_from_driver);
        assert!(!availability.lines_from_driver);
        assert_eq!(availability.margin_rect_available_rows, 0);
        assert_eq!(availability.clip_rect_unavailable_rows, 0);
        assert!(!availability.sticky_table_pending);
        assert!(!availability.clip_resolved_pending);

        let bytes = session.output_bytes();
        assert_eq!(bytes.len(), V2_ABI_HEADER_BYTES);
        assert_eq!(
            RichOutputTables::parse_le_header(&bytes),
            Some((V2_ABI_OUTPUT_MAGIC, 1, 136, 0, 0, 16))
        );
        let error = session.relayout_viewport(&[], 200.0, 100.0, 0.0, 0.0, 1.0).unwrap_err();
        assert_eq!(error, V2AbiError::SessionNotReady);
        assert_eq!(error.code(), V2_ABI_ERR_SESSION_NOT_READY);

        // After set_tree but before relayout: still no output.
        let h = header(1, 1, 0);
        session.set_tree(&h, columns_from(&[spec(-1, 0, 7)]), vec![block(10.0, 10.0)]).unwrap();
        assert!(!session.has_output());
        assert!(session.output_rows().is_empty());
        assert_eq!(session.node_count(), 1);
        assert_eq!(session.row_output_gen(), &[0]);
        assert_eq!(session.output_availability().margin_rect_available_rows, 0);
    }

    // -----------------------------------------------------------------
    // 23. line_gen tracks line table changes only
    // -----------------------------------------------------------------

    #[test]
    fn m1507_line_generation_tracks_line_changes_only() {
        let styles = vec![
            flex_column(200.0, 150.0),
            auto_block(),
            block(50.0, 20.0),
        ];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 150.0),
        );
        relayout_now(&mut session);
        assert_eq!(session.line_gen(), &[0, 1, 0]);

        // Style change of the non-text sibling: touched row 2, lines unchanged.
        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(2, block(50.0, 30.0))],
                ..Default::default()
            })
            .expect("sibling style delta");
        relayout_now(&mut session);
        assert_eq!(session.touched_rows(), &[2]);
        assert_eq!(session.row_output_gen(), &[1, 1, 2]);
        assert_eq!(session.line_gen(), &[0, 1, 0], "line gen ignores box-only changes");

        // Text change: line slice of row 1 changes → line_gen bumps only for row 1.
        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(0, run_advances("abc", &[10.0, 10.0, 10.0]))],
                ..Default::default()
            })
            .expect("text delta");
        relayout_now(&mut session);
        assert_eq!(session.line_gen(), &[0, 2, 0]);
    }

    // -----------------------------------------------------------------
    // 24. Error code stability & Display
    // -----------------------------------------------------------------

    #[test]
    fn m1507_error_codes_stable_and_display_non_empty() {
        let samples: Vec<(V2AbiError, u32)> = vec![
            (
                V2AbiError::InvalidAbiVersion { found: 1, expected: 2 },
                V2_ABI_ERR_INVALID_ABI_VERSION,
            ),
            (V2AbiError::UnknownHeaderFlags { bits: 8 }, V2_ABI_ERR_UNKNOWN_HEADER_FLAGS),
            (
                V2AbiError::HeaderFlagMode { flags: 0, required_bit: 1 },
                V2_ABI_ERR_HEADER_FLAG_MODE,
            ),
            (
                V2AbiError::InvalidViewport { width: 0.0, height: 1.0 },
                V2_ABI_ERR_INVALID_VIEWPORT,
            ),
            (
                V2AbiError::InvalidRootFontSize { value: 0.0 },
                V2_ABI_ERR_INVALID_ROOT_FONT_SIZE,
            ),
            (V2AbiError::InvalidDpr { value: 0.0 }, V2_ABI_ERR_INVALID_DPR),
            (V2AbiError::InvalidScroll { x: f32::NAN, y: 0.0 }, V2_ABI_ERR_INVALID_SCROLL),
            (
                V2AbiError::HeaderCountMismatch { field: "node_count", header: 1, actual: 2 },
                V2_ABI_ERR_HEADER_COUNT_MISMATCH,
            ),
            (
                V2AbiError::StyleRecordLength { style_id: 0, words: 1, required: 128 },
                V2_ABI_ERR_STYLE_RECORD_LENGTH,
            ),
            (
                V2AbiError::StyleTableLengthMismatch { style_count: 1, words: 0 },
                V2_ABI_ERR_STYLE_TABLE_LENGTH,
            ),
            (V2AbiError::Tree(V2TreeError::EmptyTree), V2_ABI_ERR_TREE),
            (
                V2AbiError::StyleDecode {
                    style_id: 0,
                    source: TypedStyleError::TooShort { len: 1, required: 128 },
                },
                V2_ABI_ERR_STYLE_DECODE,
            ),
            (
                V2AbiError::Session(V2SessionError::TooManyStyles { count: 1 }),
                V2_ABI_ERR_SESSION,
            ),
            (
                V2AbiError::StyleDeleteUnsupported { style_id: 0 },
                V2_ABI_ERR_STYLE_DELETE_UNSUPPORTED,
            ),
            (
                V2AbiError::TextDecode {
                    run_id: 0,
                    reason: V2AbiTextDecodeReason::InvalidUtf8 { valid_up_to: 0 },
                },
                V2_ABI_ERR_TEXT_DECODE,
            ),
            (V2AbiError::InvalidTextEncoding { encoding: 9 }, V2_ABI_ERR_INVALID_TEXT_ENCODING),
            (V2AbiError::TextRunMissing { run_id: 0 }, V2_ABI_ERR_TEXT_RUN_MISSING),
            (
                V2AbiError::TextRunOutOfRange { run_id: 1, text_run_count: 1 },
                V2_ABI_ERR_TEXT_RUN_OUT_OF_RANGE,
            ),
            (
                V2AbiError::TextAdvanceMissing { row: 0, run_id: 0 },
                V2_ABI_ERR_TEXT_ADVANCE_MISSING,
            ),
            (
                V2AbiError::TextAdvanceCount { run_id: 0, text_chars: 2, advances: 1 },
                V2_ABI_ERR_TEXT_ADVANCE_COUNT,
            ),
            (
                V2AbiError::TextInputInvalid { run_id: 0, field: "advances", value: -1.0 },
                V2_ABI_ERR_TEXT_INPUT_INVALID,
            ),
            (V2AbiError::TextMetricsMissing { run_id: 0 }, V2_ABI_ERR_TEXT_METRICS_MISSING),
            (
                V2AbiError::InvalidFontAssetId { font_asset_id: u32::MAX },
                V2_ABI_ERR_INVALID_FONT_ASSET_ID,
            ),
            (
                V2AbiError::FontAssetMissing { font_asset_id: 1, run_id: 0 },
                V2_ABI_ERR_FONT_ASSET_MISSING,
            ),
            (
                V2AbiError::FontAssetDecode {
                    font_asset_id: 1,
                    source: FontAssetError::BadMagic,
                },
                V2_ABI_ERR_FONT_ASSET_DECODE,
            ),
            (
                V2AbiError::FontAdvance {
                    run_id: 0,
                    source: FontAdvanceError::NonFiniteFontSize,
                },
                V2_ABI_ERR_FONT_ADVANCE,
            ),
            (V2AbiError::EmptyFontChain { font_asset_id: 1 }, V2_ABI_ERR_EMPTY_FONT_CHAIN),
            (
                V2AbiError::Driver(V2LayoutDriverError::InvalidViewport { width: 0.0, height: 1.0 }),
                V2_ABI_ERR_DRIVER,
            ),
            (V2AbiError::NullPointer { what: "x", len: 1 }, V2_ABI_ERR_NULL_POINTER),
            (
                V2AbiError::MisalignedPointer { what: "x", address: 1, align: 4 },
                V2_ABI_ERR_MISALIGNED_POINTER,
            ),
            (
                V2AbiError::CapacityExceeded { what: "x", requested: 1, limit: 0 },
                V2_ABI_ERR_CAPACITY_EXCEEDED,
            ),
            (
                V2AbiError::ArenaPointer {
                    what: "x",
                    error: audit_arena::ArenaError::Bounds,
                },
                V2_ABI_ERR_ARENA_POINTER,
            ),
            (V2AbiError::InvalidHandle, V2_ABI_ERR_INVALID_HANDLE),
            (V2AbiError::SessionNotReady, V2_ABI_ERR_SESSION_NOT_READY),
            (
                V2AbiError::OutputShapeMismatch { expected: 1, actual: 2 },
                V2_ABI_ERR_OUTPUT_SHAPE,
            ),
        ];
        let mut seen = std::collections::BTreeSet::new();
        assert!(seen.insert(V2_ABI_ERR_OK));
        for (error, expected_code) in &samples {
            assert_eq!(error.code(), *expected_code, "code mismatch for {error:?}");
            assert!(!format!("{error}").is_empty(), "Display must be non-empty");
            let as_std: &dyn std::error::Error = error;
            assert!(!as_std.to_string().is_empty());
            assert!(seen.insert(*expected_code), "duplicate code {expected_code}");
        }
        assert_eq!(samples.len() + 1, seen.len(), "error codes are unique");

        // From conversions map nested error types to the documented codes.
        assert_eq!(
            V2AbiError::from(V2SessionError::StyleDecode {
                style_id: 2,
                source: TypedStyleError::UnknownUnitTag { word: 7, slot: "width", unit: 9 }
            })
            .code(),
            V2_ABI_ERR_STYLE_DECODE
        );
        assert_eq!(
            V2AbiError::from(V2SessionError::InvalidViewport { width: 0.0, height: 1.0 }).code(),
            V2_ABI_ERR_INVALID_VIEWPORT
        );
        assert_eq!(
            V2AbiError::from(V2SessionError::InvalidScroll { x: f32::NAN, y: 0.0 }).code(),
            V2_ABI_ERR_INVALID_SCROLL
        );
        assert_eq!(
            V2AbiError::from(V2SessionError::Tree(V2TreeError::EmptyTree)).code(),
            V2_ABI_ERR_TREE
        );
        assert_eq!(
            V2AbiError::from(V2SessionError::TooManyStyles { count: 0 }).code(),
            V2_ABI_ERR_SESSION
        );
        assert_eq!(
            V2AbiError::from(V2LayoutDriverError::InvalidViewport { width: 0.0, height: 1.0 }).code(),
            V2_ABI_ERR_DRIVER
        );
    }

    // -----------------------------------------------------------------
    // 24. wasm `air_layout_*` C export surface
    // -----------------------------------------------------------------

    fn empty_delta_desc() -> V2AbiDeltaDesc {
        V2AbiDeltaDesc {
            replace_parent_index: ptr::null(),
            replace_style_id: ptr::null(),
            replace_flags: ptr::null(),
            replace_text_run_id: ptr::null(),
            replace_intrinsic_w: ptr::null(),
            replace_intrinsic_h: ptr::null(),
            replace_col_span: ptr::null(),
            replace_row_span: ptr::null(),
            replace_external_node_id: ptr::null(),
            patches: ptr::null(),
            appends: ptr::null(),
            removes: ptr::null(),
            style_upsert_ids: ptr::null(),
            style_upsert_words: ptr::null(),
            style_deletes: ptr::null(),
            text_run_updates: ptr::null(),
            text_run_removals: ptr::null(),
            has_replace_tree: 0,
            replace_node_count: 0,
            patch_count: 0,
            append_count: 0,
            remove_count: 0,
            style_upsert_count: 0,
            style_delete_count: 0,
            has_text_run_count: 0,
            text_run_count: 0,
            text_run_update_count: 0,
            text_run_removal_count: 0,
            _reserved: 0,
        }
    }

    // -----------------------------------------------------------------
    // M209: test staging helpers — put FFI inputs into the shared
    // audit-arena Layout slot so the zero-copy arena-validated FFI accepts
    // them exactly like the JS host does.
    // -----------------------------------------------------------------

    const TEST_ARENA_BYTES: usize = 1 << 20;

    struct TestArena {
        base: *mut u8,
        cursor: usize,
    }

    impl TestArena {
        fn new() -> Self {
            let base = audit_arena::stage_ensure(audit_arena::LAYOUT_SLOT, TEST_ARENA_BYTES)
                .expect("stage test arena");
            Self { base, cursor: 0 }
        }

        fn alloc_bytes(&mut self, bytes: usize, align: usize) -> *mut u8 {
            let a = align.max(1);
            self.cursor = (self.cursor + a - 1) & !(a - 1);
            assert!(
                self.cursor + bytes <= TEST_ARENA_BYTES,
                "test arena exhausted ({} + {} > {})",
                self.cursor,
                bytes,
                TEST_ARENA_BYTES
            );
            let p = unsafe { self.base.add(self.cursor) };
            self.cursor += bytes.max(1);
            p
        }

        fn put<T: Copy>(&mut self, value: T) -> *mut T {
            let p = self.alloc_bytes(std::mem::size_of::<T>(), std::mem::align_of::<T>());
            let p = p as *mut T;
            unsafe { p.write(value) };
            p
        }

        fn put_slice<T: Copy>(&mut self, values: &[T]) -> *mut T {
            if values.is_empty() {
                return ptr::null_mut();
            }
            let bytes = values.len() * std::mem::size_of::<T>();
            let p = self.alloc_bytes(bytes, std::mem::align_of::<T>()) as *mut T;
            unsafe { std::ptr::copy_nonoverlapping(values.as_ptr(), p, values.len()) };
            p
        }
    }

    fn ffi_set_tree_arena(
        handle: u32,
        hdr: &V2AbiHeader,
        cols: &V2OwnedTreeColumns,
        flat: &[u32],
    ) -> u32 {
        let mut arena = TestArena::new();
        let header = arena.put(*hdr) as *const V2AbiHeader;
        let parent_index = arena.put_slice(&cols.parent_index);
        let style_id = arena.put_slice(&cols.style_id);
        let flags = arena.put_slice(&cols.flags);
        let text_run_id = arena.put_slice(&cols.text_run_id);
        let intrinsic_w = arena.put_slice(&cols.intrinsic_w);
        let intrinsic_h = arena.put_slice(&cols.intrinsic_h);
        let col_span = arena.put_slice(&cols.col_span);
        let row_span = arena.put_slice(&cols.row_span);
        let external_node_id = arena.put_slice(&cols.external_node_id);
        let style_table = arena.put_slice(flat);
        air_layout_set_tree(
            handle,
            header,
            parent_index,
            style_id,
            flags,
            text_run_id,
            intrinsic_w,
            intrinsic_h,
            col_span,
            row_span,
            external_node_id,
            style_table,
        )
    }

    fn ffi_set_tree_flat_arena(
        handle: u32,
        hdr: &V2AbiHeader,
        cols: &V2OwnedTreeColumns,
        flat: &[u32],
    ) -> u32 {
        let mut arena = TestArena::new();
        let header = arena.put(*hdr) as *const V2AbiHeader;
        let parent_index = arena.put_slice(&cols.parent_index);
        let style_id = arena.put_slice(&cols.style_id);
        let flags = arena.put_slice(&cols.flags);
        let text_run_id = arena.put_slice(&cols.text_run_id);
        let intrinsic_w = arena.put_slice(&cols.intrinsic_w);
        let intrinsic_h = arena.put_slice(&cols.intrinsic_h);
        let col_span = arena.put_slice(&cols.col_span);
        let row_span = arena.put_slice(&cols.row_span);
        let external_node_id = arena.put_slice(&cols.external_node_id);
        let style_table = arena.put_slice(flat);
        air_layout_set_tree_flat_styles(
            handle,
            header,
            parent_index,
            style_id,
            flags,
            text_run_id,
            intrinsic_w,
            intrinsic_h,
            col_span,
            row_span,
            external_node_id,
            style_table,
        )
    }

    fn ffi_relayout_arena(handle: u32, hdr: &V2AbiHeader, dirty: &[u32]) -> u32 {
        let mut arena = TestArena::new();
        let header = arena.put(*hdr) as *const V2AbiHeader;
        let dirty_ptr = arena.put_slice(dirty);
        air_layout_relayout(handle, header, dirty_ptr, dirty.len() as u32)
    }

    fn ffi_register_font_arena(handle: u32, font_asset_id: u32, bytes: &[u8]) -> u32 {
        let mut arena = TestArena::new();
        let p = arena.put_slice(bytes);
        air_layout_register_font_asset(handle, font_asset_id, p as *const u8, bytes.len() as u32)
    }

    fn ffi_stage_text_run_arena(handle: u32, desc: &V2AbiTextRunDesc) -> u32 {
        let mut arena = TestArena::new();
        let mut staged = *desc;
        if !desc.bytes_ptr.is_null() && desc.bytes_len > 0 {
            let bytes =
                unsafe { std::slice::from_raw_parts(desc.bytes_ptr, desc.bytes_len as usize) };
            staged.bytes_ptr = arena.put_slice(bytes) as *const u8;
        }
        if !desc.advances_ptr.is_null() && desc.advances_len > 0 {
            let advances = unsafe {
                std::slice::from_raw_parts(desc.advances_ptr, desc.advances_len as usize)
            };
            staged.advances_ptr = arena.put_slice(advances) as *const f32;
        }
        let p = arena.put(staged) as *const V2AbiTextRunDesc;
        air_layout_stage_text_run(handle, p)
    }

    fn ffi_apply_delta_arena(handle: u32, desc: &V2AbiDeltaDesc) -> u32 {
        let mut arena = TestArena::new();
        let mut staged = *desc;
        if desc.has_replace_tree == 1 && desc.replace_node_count > 0 {
            let n = desc.replace_node_count as usize;
            unsafe {
                staged.replace_parent_index =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_parent_index, n));
                staged.replace_style_id =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_style_id, n));
                staged.replace_flags =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_flags, n));
                staged.replace_text_run_id =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_text_run_id, n));
                staged.replace_intrinsic_w =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_intrinsic_w, n));
                staged.replace_intrinsic_h =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_intrinsic_h, n));
                staged.replace_col_span =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_col_span, n));
                staged.replace_row_span =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_row_span, n));
                staged.replace_external_node_id =
                    arena.put_slice(std::slice::from_raw_parts(desc.replace_external_node_id, n));
            }
        }
        if desc.patch_count > 0 && !desc.patches.is_null() {
            let items = unsafe {
                std::slice::from_raw_parts(desc.patches, desc.patch_count as usize)
            };
            staged.patches = arena.put_slice(items);
        }
        if desc.append_count > 0 && !desc.appends.is_null() {
            let items = unsafe {
                std::slice::from_raw_parts(desc.appends, desc.append_count as usize)
            };
            staged.appends = arena.put_slice(items);
        }
        if desc.remove_count > 0 && !desc.removes.is_null() {
            let items = unsafe {
                std::slice::from_raw_parts(desc.removes, desc.remove_count as usize)
            };
            staged.removes = arena.put_slice(items);
        }
        if desc.style_upsert_count > 0 {
            if !desc.style_upsert_ids.is_null() {
                let ids = unsafe {
                    std::slice::from_raw_parts(
                        desc.style_upsert_ids,
                        desc.style_upsert_count as usize,
                    )
                };
                staged.style_upsert_ids = arena.put_slice(ids);
            }
            if !desc.style_upsert_words.is_null() {
                let words = unsafe {
                    std::slice::from_raw_parts(
                        desc.style_upsert_words,
                        desc.style_upsert_count as usize * TYPED_STYLE_STRIDE_WORDS,
                    )
                };
                staged.style_upsert_words = arena.put_slice(words);
            }
        }
        if desc.style_delete_count > 0 && !desc.style_deletes.is_null() {
            let items = unsafe {
                std::slice::from_raw_parts(desc.style_deletes, desc.style_delete_count as usize)
            };
            staged.style_deletes = arena.put_slice(items);
        }
        if desc.text_run_update_count > 0 && !desc.text_run_updates.is_null() {
            let descs = unsafe {
                std::slice::from_raw_parts(
                    desc.text_run_updates,
                    desc.text_run_update_count as usize,
                )
            };
            let mut copied = Vec::with_capacity(descs.len());
            for d in descs {
                let mut item = *d;
                if !d.bytes_ptr.is_null() && d.bytes_len > 0 {
                    let bytes =
                        unsafe { std::slice::from_raw_parts(d.bytes_ptr, d.bytes_len as usize) };
                    item.bytes_ptr = arena.put_slice(bytes) as *const u8;
                }
                if !d.advances_ptr.is_null() && d.advances_len > 0 {
                    let advances = unsafe {
                        std::slice::from_raw_parts(d.advances_ptr, d.advances_len as usize)
                    };
                    item.advances_ptr = arena.put_slice(advances) as *const f32;
                }
                copied.push(item);
            }
            staged.text_run_updates = arena.put_slice(&copied);
        }
        if desc.text_run_removal_count > 0 && !desc.text_run_removals.is_null() {
            let items = unsafe {
                std::slice::from_raw_parts(
                    desc.text_run_removals,
                    desc.text_run_removal_count as usize,
                )
            };
            staged.text_run_removals = arena.put_slice(items);
        }
        let p = arena.put(staged) as *const V2AbiDeltaDesc;
        air_layout_apply_delta(handle, p)
    }

    fn ffi_set_pseudo_arena(handle: u32, descs: &[V2AbiPseudoSpecDesc]) -> u32 {
        if descs.is_empty() {
            return air_layout_set_pseudo_specs(handle, ptr::null(), 0);
        }
        let mut arena = TestArena::new();
        let p = arena.put_slice(descs);
        air_layout_set_pseudo_specs(handle, p, descs.len() as u32)
    }

    fn ffi_set_clip_arena(handle: u32, words: &[u32]) -> u32 {
        if words.is_empty() {
            return air_layout_set_clip_shapes(handle, ptr::null(), 0);
        }
        let mut arena = TestArena::new();
        let p = arena.put_slice(words);
        air_layout_set_clip_shapes(handle, p, words.len() as u32)
    }

    fn ffi_set_side_tables_arena(handle: u32, words: &[u32]) -> u32 {
        if words.is_empty() {
            return air_layout_set_side_tables(handle, ptr::null(), 0);
        }
        let mut arena = TestArena::new();
        let p = arena.put_slice(words);
        air_layout_set_side_tables(handle, p, words.len() as u32)
    }

    #[test]
    fn m1507_air_layout_exports_session_roundtrip_and_pointer_guards() {
        assert_eq!(air_layout_abi_version(), 2);
        assert_eq!(air_layout_output_stride() as usize, V2_ABI_OUTPUT_STRIDE_BYTES);
        assert_eq!(air_layout_lines_stride() as usize, V2_ABI_LINE_STRIDE_BYTES);
        assert_eq!(air_layout_touched_stride() as usize, V2_ABI_TOUCHED_ROW_STRIDE_BYTES);
        assert_eq!(
            air_layout_touched_range_stride() as usize,
            V2_ABI_TOUCHED_RANGE_STRIDE_BYTES
        );
        assert_eq!(core::mem::size_of::<V2AbiHeader>(), V2_ABI_INPUT_HEADER_BYTES);

        let h1 = air_layout_session_new();
        let h2 = air_layout_session_new();
        assert_ne!(h1, 0);
        assert_ne!(h2, 0);
        assert_ne!(h1, h2);

        let cols = columns_from(&[spec(-1, 0, 7)]);
        let styles = vec![block(120.0, 40.0)];
        let flat: Vec<u32> = styles.iter().flat_map(|r| r.iter().copied()).collect();
        let hdr = header(1, 1, 0);
        assert_eq!(
            air_layout_set_tree(
                h1,
                ptr::null(),
                cols.parent_index.as_ptr(),
                cols.style_id.as_ptr(),
                cols.flags.as_ptr(),
                cols.text_run_id.as_ptr(),
                cols.intrinsic_w.as_ptr(),
                cols.intrinsic_h.as_ptr(),
                cols.col_span.as_ptr(),
                cols.row_span.as_ptr(),
                cols.external_node_id.as_ptr(),
                flat.as_ptr(),
            ),
            V2_ABI_ERR_NULL_POINTER
        );
        let misaligned = [0u8; 64];
        assert_eq!(
            air_layout_set_tree(
                h1,
                unsafe { misaligned.as_ptr().add(1) } as *const V2AbiHeader,
                cols.parent_index.as_ptr(),
                cols.style_id.as_ptr(),
                cols.flags.as_ptr(),
                cols.text_run_id.as_ptr(),
                cols.intrinsic_w.as_ptr(),
                cols.intrinsic_h.as_ptr(),
                cols.col_span.as_ptr(),
                cols.row_span.as_ptr(),
                cols.external_node_id.as_ptr(),
                flat.as_ptr(),
            ),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        assert_eq!(air_layout_apply_delta(0, ptr::null()), V2_ABI_ERR_INVALID_HANDLE);
        assert_eq!(air_layout_apply_delta(h1, ptr::null()), V2_ABI_ERR_NULL_POINTER);
        assert_eq!(air_layout_relayout(h1, ptr::null(), ptr::null(), 0), V2_ABI_ERR_NULL_POINTER);
        assert_eq!(air_layout_stage_text_run(h1, ptr::null()), V2_ABI_ERR_NULL_POINTER);
        assert_eq!(
            air_layout_register_font_asset(h1, 1, ptr::null(), 1),
            V2_ABI_ERR_NULL_POINTER
        );
        assert_eq!(
            air_layout_register_font_asset(h1, V2_ABI_FONT_ASSET_NONE, ptr::null(), 0),
            V2_ABI_ERR_INVALID_FONT_ASSET_ID
        );

        let mut bad = hdr;
        bad.abi_version = 1;
        assert_eq!(
            ffi_set_tree_arena(h1, &bad, &cols, &flat),
            V2_ABI_ERR_INVALID_ABI_VERSION
        );
        bad = hdr;
        bad.flags = V2_ABI_HEADER_FLAG_INCREMENTAL;
        assert_eq!(
            ffi_set_tree_arena(h1, &bad, &cols, &flat),
            V2_ABI_ERR_HEADER_FLAG_MODE
        );

        assert_eq!(ffi_set_tree_arena(h1, &hdr, &cols, &flat), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(h1), 0);
        assert_eq!(air_layout_output_ptr(h1), ptr::null());
        assert_eq!(ffi_relayout_arena(h1, &hdr, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(h1), 1);
        let out_ptr = air_layout_output_ptr(h1);
        assert!(!out_ptr.is_null());
        let row: RichOutputRow = unsafe { ptr::read(out_ptr as *const RichOutputRow) };
        assert_eq!(row.rect_border, [0.0, 0.0, 120.0, 40.0]);
        assert_eq!(row.external_node_id, 7);

        assert_eq!(air_layout_lines_count(h1), 0);
        assert_eq!(air_layout_lines_ptr(h1), ptr::null());
        assert_eq!(air_layout_sticky_count(h1), 0);
        assert_eq!(air_layout_sticky_ptr(h1), ptr::null());
        assert_eq!(air_layout_clip_count(h1), 0);
        assert_eq!(air_layout_clip_ptr(h1), ptr::null());

        assert_eq!(air_layout_touched_count(h1), 1);
        let touched_ptr = air_layout_touched_ptr(h1);
        assert!(!touched_ptr.is_null());
        assert_eq!(unsafe { ptr::read(touched_ptr as *const u32) }, 0);
        assert_eq!(air_layout_touched_range_count(h1), 1);
        let ranges_ptr = air_layout_touched_ranges_ptr(h1);
        assert!(!ranges_ptr.is_null());
        let start = unsafe { ptr::read(ranges_ptr as *const u32) };
        let end = unsafe { ptr::read(ranges_ptr.add(4) as *const u32) };
        assert_eq!((start, end), (0, 1));

        // Flat-styles alias re-commits and clears old output until relayout.
        assert_eq!(
            ffi_set_tree_flat_arena(h1, &hdr, &cols, &flat),
            V2_ABI_ERR_OK
        );
        assert_eq!(air_layout_output_count(h1), 0);
        assert_eq!(ffi_relayout_arena(h1, &hdr, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(h1), 1);

        // Input staging lives in the shared audit-arena Layout slot (64 B aligned).
        let input_ptr = air_layout_input_ensure_capacity(37);
        assert!(!input_ptr.is_null());
        assert_eq!(input_ptr as usize % 64, 0);
        assert!(air_layout_input_capacity() >= 37);
        assert_eq!(air_layout_input_capacity() % 64, 0);
        assert_eq!(air_layout_input_ptr(), input_ptr);

        air_layout_session_free(h1);
        air_layout_session_free(h1);
        assert_eq!(air_layout_output_count(h1), 0);
        assert_eq!(ffi_relayout_arena(h1, &hdr, &[]), V2_ABI_ERR_INVALID_HANDLE);
        air_layout_session_free(h2);
    }

    #[test]
    fn m1507_air_layout_exports_text_font_and_delta_roundtrip() {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);

        // Register a real FAF1 fixture and reject bad bytes / sentinel id.
        const FAF1_FIXTURE: &[u8] = include_bytes!("../tests/fixtures/font_asset_v1.faf1");
        assert_eq!(
            ffi_register_font_arena(handle, 5, FAF1_FIXTURE),
            V2_ABI_ERR_OK
        );
        let bad_font = [0u8; 16];
        assert_eq!(
            ffi_register_font_arena(handle, 6, &bad_font),
            V2_ABI_ERR_FONT_ASSET_DECODE
        );

        // Stage a text run with explicit oracle advances + metrics through the FFI descriptor.
        let text = "ab";
        let advances = [10.0f32, 20.0];
        let mut desc = V2AbiTextRunDesc {
            run_id: 0,
            encoding: V2AbiTextEncoding::Utf8.as_u32(),
            bytes_ptr: text.as_ptr(),
            bytes_len: text.len() as u32,
            font_asset_id: V2_ABI_FONT_ASSET_NONE,
            font_size_px: f32::NAN,
            apply_kerning: 1,
            advances_ptr: advances.as_ptr(),
            advances_len: advances.len() as u32,
            metrics_present: 1,
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 20.0,
            line_ascent: 12.0,
            line_box_height: 20.0,
            trim_width: f32::NAN,
            x_height: 6.0,
            _reserved: 0,
        };
        assert_eq!(ffi_stage_text_run_arena(handle, &desc), V2_ABI_ERR_OK);
        let mut bad_desc = desc;
        bad_desc.encoding = 9;
        assert_eq!(
            ffi_stage_text_run_arena(handle, &bad_desc),
            V2_ABI_ERR_INVALID_TEXT_ENCODING
        );
        bad_desc = desc;
        bad_desc._reserved = 1;
        assert_eq!(
            ffi_stage_text_run_arena(handle, &bad_desc),
            V2_ABI_ERR_INVALID_RECORD
        );
        bad_desc = desc;
        bad_desc.advances_ptr = ptr::null();
        bad_desc.advances_len = 2;
        assert_eq!(
            ffi_stage_text_run_arena(handle, &bad_desc),
            V2_ABI_ERR_NULL_POINTER
        );

        let cols = columns_from(&[text_spec(-1, 0, 8)]);
        let mut hdr = header(1, 1, 1);
        hdr.viewport_w = 200.0;
        hdr.viewport_h = 100.0;
        let styles = vec![block(200.0, 100.0)];
        let flat: Vec<u32> = styles.iter().flat_map(|r| r.iter().copied()).collect();
        assert_eq!(ffi_set_tree_arena(handle, &hdr, &cols, &flat), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout_arena(handle, &hdr, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_lines_count(handle), 1);
        let lines_ptr = air_layout_lines_ptr(handle);
        assert!(!lines_ptr.is_null());
        let line: RichLineRow = unsafe { ptr::read(lines_ptr as *const RichLineRow) };
        assert_eq!(line.node_row, 0);
        assert_eq!((line.start_char, line.end_char), (0, 2));
        assert_eq!(line.w, 30.0);
        assert_eq!(line.h, 20.0);
        assert_eq!(line.baseline_y, 12.0);
        assert_eq!(line.flags, LINE_FLAG_FIRST | LINE_FLAG_LAST);

        // Delta: text run update ("ab" -> "abc", advances 5/5/5) via update descriptor.
        let text2 = "abc";
        let advances2 = [5.0f32, 5.0, 5.0];
        desc.bytes_ptr = text2.as_ptr();
        desc.bytes_len = text2.len() as u32;
        desc.advances_ptr = advances2.as_ptr();
        desc.advances_len = advances2.len() as u32;
        let mut delta = empty_delta_desc();
        delta.has_text_run_count = 1;
        delta.text_run_count = 1;
        delta.text_run_updates = &desc;
        delta.text_run_update_count = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &delta), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(handle), 0);
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 200.0, 100.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        let line: RichLineRow =
            unsafe { ptr::read(air_layout_lines_ptr(handle) as *const RichLineRow) };
        assert_eq!(line.end_char, 3);
        assert_eq!(line.w, 15.0);

        // Delta: append one row, patch it, and reject malformed descriptors.
        let new_row = V2AbiNewRowDesc {
            parent_index: 0,
            style_id: 0,
            flags: 0,
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            col_span: 1,
            row_span: 1,
            external_node_id: 99,
        };
        let mut append_delta = empty_delta_desc();
        append_delta.appends = &new_row;
        append_delta.append_count = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &append_delta), V2_ABI_ERR_OK);
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 200.0, 100.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        assert_eq!(air_layout_output_count(handle), 2);
        let row1: RichOutputRow =
            unsafe { ptr::read((air_layout_output_ptr(handle) as *const RichOutputRow).add(1)) };
        assert_eq!(row1.external_node_id, 99);

        let patch = V2AbiNodePatchDesc {
            selector_kind: V2_ABI_SELECTOR_ROW,
            selector_value: 1,
            field_mask: V2_ABI_PATCH_EXTERNAL_NODE_ID,
            external_node_id: 42,
            ..V2AbiNodePatchDesc::default()
        };
        let mut patch_delta = empty_delta_desc();
        patch_delta.patches = &patch;
        patch_delta.patch_count = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &patch_delta), V2_ABI_ERR_OK);
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 200.0, 100.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        let row1: RichOutputRow =
            unsafe { ptr::read((air_layout_output_ptr(handle) as *const RichOutputRow).add(1)) };
        assert_eq!(row1.external_node_id, 42);

        let bad_patch = V2AbiNodePatchDesc {
            selector_kind: 9,
            selector_value: 1,
            ..V2AbiNodePatchDesc::default()
        };
        let mut bad_delta = empty_delta_desc();
        bad_delta.patches = &bad_patch;
        bad_delta.patch_count = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &bad_delta), V2_ABI_ERR_INVALID_RECORD);
        let bad_patch_span = V2AbiNodePatchDesc {
            selector_kind: V2_ABI_SELECTOR_ROW,
            selector_value: 1,
            field_mask: V2_ABI_PATCH_COL_SPAN,
            col_span: 70_000,
            ..V2AbiNodePatchDesc::default()
        };
        bad_delta.patches = &bad_patch_span;
        assert_eq!(ffi_apply_delta_arena(handle, &bad_delta), V2_ABI_ERR_INVALID_RECORD);
        bad_delta.patches = ptr::null();
        bad_delta.patch_count = 0;
        bad_delta._reserved = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &bad_delta), V2_ABI_ERR_INVALID_RECORD);
        bad_delta = empty_delta_desc();
        bad_delta.has_replace_tree = 0;
        bad_delta.replace_node_count = 1;
        assert_eq!(ffi_apply_delta_arena(handle, &bad_delta), V2_ABI_ERR_INVALID_RECORD);
        let style_delete = 0u32;
        bad_delta = empty_delta_desc();
        bad_delta.style_deletes = &style_delete;
        bad_delta.style_delete_count = 1;
        assert_eq!(
            ffi_apply_delta_arena(handle, &bad_delta),
            V2_ABI_ERR_STYLE_DELETE_UNSUPPORTED
        );

        air_layout_session_free(handle);
        assert_eq!(
            ffi_apply_delta_arena(handle, &delta),
            V2_ABI_ERR_INVALID_HANDLE
        );
    }

    // -----------------------------------------------------------------
    // 25. Pseudo box synthesis wired into layout rows (pseudo_box.rs)
    // -----------------------------------------------------------------

    #[test]
    fn v2_abi_pseudo_box_expands_before_after_rows_and_text() {
        let styles = vec![
            flex_column(200.0, 100.0),
            flex_column(200.0, 60.0),
            block(100.0, 20.0),
            block(100.0, 10.0),
        ];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101)];
        let mut session = V2AbiSession::new();
        let h = header(2, 4, 1);
        session.set_tree(&h, columns_from(&specs), styles).unwrap();
        session
            .stage_text_run(0, run_advances("ab", &[5.0, 5.0]))
            .unwrap();
        let mut pseudo = vec![OriginPseudoSpecs::default(); 2];
        pseudo[1] = OriginPseudoSpecs {
            before: Some(PseudoBoxSpec {
                style_id: 2,
                text_run_id: Some(0),
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            }),
            after: Some(PseudoBoxSpec {
                style_id: 3,
                text_run_id: None,
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            }),
        };
        session.set_pseudo_specs(&pseudo).unwrap();
        assert_eq!(session.pseudo_specs().len(), 2);
        let report = relayout_now(&mut session);
        assert_eq!(report.node_count, 2, "report node count stays base count");
        assert_eq!(session.output_rows().len(), 4);
        let rows = session.output_rows();
        assert_eq!(rows[0].external_node_id, 100);
        assert_eq!(rows[1].external_node_id, 101);
        assert_eq!(rows[2].external_node_id, u32::MAX);
        assert_eq!(rows[3].external_node_id, u32::MAX);
        assert_ne!(rows[2].flags_out & V2_ABI_FLAG_PSEUDO, 0);
        assert_ne!(rows[2].flags_out & V2_ABI_FLAG_PSEUDO_BEFORE, 0);
        assert_eq!(rows[2].flags_out & V2_ABI_FLAG_PSEUDO_AFTER, 0);
        assert_ne!(rows[3].flags_out & V2_ABI_FLAG_PSEUDO_AFTER, 0);
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_PSEUDO, 0);
        assert_eq!(session.pseudo_kind_of(0), Some(0));
        assert_eq!(session.pseudo_kind_of(2), Some(1));
        assert_eq!(session.pseudo_kind_of(3), Some(2));
        assert_eq!(session.origin_row_of(2), Some(1));
        assert_eq!(session.origin_row_of(3), Some(1));
        assert_eq!(session.origin_row_of(0), Some(0));
        let pseudo_bytes = session.pseudo_row_bytes();
        assert_eq!(pseudo_bytes.len(), 4 * V2_ABI_PSEUDO_STRIDE_BYTES);
        let pseudo_bytes = pseudo_bytes.as_slice();
        assert_eq!(read_u32_le(pseudo_bytes, 2 * 12), 2);
        assert_eq!(read_u32_le(pseudo_bytes, 2 * 12 + 4), 1);
        assert_eq!(read_u32_le(pseudo_bytes, 2 * 12 + 8), 1);
        // Geometry: ::before 100x20 at origin content top, ::after 100x10 below it.
        assert_close(rows[2].rect_border[2], 100.0, "pseudo before w");
        assert_close(rows[2].rect_border[3], 20.0, "pseudo before h");
        assert_close(rows[3].rect_border[1], 20.0, "pseudo after y");
        assert_close(rows[3].rect_border[3], 10.0, "pseudo after h");
        // ::before carries text run 0 ("ab", advances 5+5) → one line width 10.
        assert_eq!(rows[2].line_count, 1);
        assert_eq!(session.output_lines().len(), 1);
        assert_eq!(session.output_lines()[0].node_row, 2);
        assert_close(session.output_lines()[0].w, 10.0, "pseudo text line width");
        assert_eq!(session.output_lines()[0].end_char, 2);
        // invalid spec rejected atomically
        let state_before = session.state_hash();
        let mut bad = pseudo.clone();
        bad[0].before = Some(PseudoBoxSpec {
            style_id: 99,
            text_run_id: None,
            display_none: false,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        });
        let err = session.set_pseudo_specs(&bad).unwrap_err();
        assert!(matches!(err, V2AbiError::Pseudo(_)));
        assert_eq!(err.code(), V2_ABI_ERR_PSEUDO);
        assert_eq!(session.state_hash(), state_before);
        // display:none pseudo specs are suppressed
        pseudo[1].before.as_mut().unwrap().display_none = true;
        pseudo[1].after.as_mut().unwrap().display_none = true;
        session.set_pseudo_specs(&pseudo).unwrap();
        relayout_now(&mut session);
        assert_eq!(session.output_rows().len(), 2);
        // clearing specs returns to base count and identity pseudo table
        session.clear_pseudo_specs();
        relayout_now(&mut session);
        assert_eq!(session.output_rows().len(), 2);
        assert_eq!(session.pseudo_kind_of(1), Some(0));
        assert_eq!(session.origin_row_of(1), Some(1));
    }

    #[test]
    fn v2_abi_pseudo_specs_require_tree_and_reject_kind_conflicts() {
        let mut session = V2AbiSession::new();
        let err = session.set_pseudo_specs(&[]).unwrap_err();
        assert_eq!(err, V2AbiError::SessionNotReady);
        let styles = vec![block(100.0, 50.0)];
        let mut pseudo_spec = OriginPseudoSpecs::default();
        // base node already carries a host pseudo kind bit → pseudo_box rejects input flags
        let mut cols = columns_from(&[spec(-1, 0, 100)]);
        cols.flags[0] = V2NodeFlags::PSEUDO_BEFORE;
        let h = header(1, 1, 0);
        session.set_tree(&h, cols, styles.clone()).unwrap();
        pseudo_spec.before = Some(PseudoBoxSpec {
            style_id: 0,
            text_run_id: None,
            display_none: false,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        });
        let err = session.set_pseudo_specs(&[pseudo_spec]).unwrap_err();
        assert!(matches!(err, V2AbiError::Pseudo(_)));
        // set_tree clears previous pseudo specs
        let cols2 = columns_from(&[spec(-1, 0, 100)]);
        session.set_tree(&h, cols2, styles).unwrap();
        assert!(session.pseudo_specs().is_empty());
    }

    // -----------------------------------------------------------------
    // 26. clip_resolve output table + clip resolved column
    // -----------------------------------------------------------------

    #[test]
    fn v2_abi_clip_resolve_populates_table_and_rows() {
        let mut child_circle = block(100.0, 50.0);
        child_circle[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 1;
        let mut child_inset = block(20.0, 20.0);
        child_inset[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 2;
        let mut child_poly = block(40.0, 40.0);
        child_poly[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 3;
        let mut child_missing = block(10.0, 10.0);
        child_missing[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 4;
        let styles = vec![
            block(200.0, 100.0),
            child_circle,
            child_inset,
            child_poly,
            child_missing,
        ];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(0, 2, 102),
            spec(0, 3, 103),
            spec(0, 4, 104),
        ];
        let mut session = build_session(styles, &specs);
        let shapes = vec![
            SymbolicClipShape::Circle {
                radius: ShapeRadius::Length(ShapeLength::Px(25.0)),
                position: ShapePosition::center(),
            },
            SymbolicClipShape::Inset {
                top: ShapeLength::Px(5.0),
                right: ShapeLength::Px(5.0),
                bottom: ShapeLength::Px(5.0),
                left: ShapeLength::Px(5.0),
                round: None,
            },
            SymbolicClipShape::Polygon {
                fill_rule: FillRule::EvenOdd,
                points: vec![
                    ShapePoint::new(ShapeLength::Px(0.0), ShapeLength::Px(0.0)),
                    ShapePoint::new(ShapeLength::Percent(100.0), ShapeLength::Px(0.0)),
                    ShapePoint::new(ShapeLength::Percent(100.0), ShapeLength::Percent(100.0)),
                ],
            },
        ];
        session.set_clip_shapes(&shapes).unwrap();
        assert_eq!(session.clip_shape_count(), 3);
        relayout_now(&mut session);
        let rows = session.output_rows();
        // block flow child positions: circle y=0 h50, inset y=50 h20, poly y=70 h40, missing y=110
        assert_eq!(rows[1].clip_resolved, 0);
        assert_eq!(rows[2].clip_resolved, 1);
        assert_eq!(rows[3].clip_resolved, 2);
        assert_eq!(rows[4].clip_resolved, V2_ABI_CLIP_RESOLVED_NONE);
        assert_eq!(session.clip_resolved(1), Some(0));
        assert_eq!(session.clip_resolved(2), Some(1));
        assert_eq!(session.clip_resolved(3), Some(2));
        assert!(session.clip_resolved(4).is_none());
        assert_eq!(session.clip_entry_count(), 3);
        assert!(!session.output_availability().clip_resolved_pending);

        let words = session.clip_table_words();
        // circle record (0..7)
        assert_eq!(&words[0..4], &[1, V2_ABI_CLIP_SHAPE_KIND_CIRCLE, 0, 0]);
        assert_close(f32::from_bits(words[4]), 50.0, "circle cx");
        assert_close(f32::from_bits(words[5]), 25.0, "circle cy");
        assert_close(f32::from_bits(words[6]), 25.0, "circle r");
        // inset record starts at 7, 4 header + 13 payload = 17 words
        let inset = 7;
        assert_eq!(&words[inset..inset + 4], &[2, V2_ABI_CLIP_SHAPE_KIND_INSET, 0, 0]);
        assert_close(f32::from_bits(words[inset + 4]), 5.0, "inset x");
        assert_close(f32::from_bits(words[inset + 5]), 55.0, "inset y");
        assert_close(f32::from_bits(words[inset + 6]), 10.0, "inset w");
        assert_close(f32::from_bits(words[inset + 7]), 10.0, "inset h");
        assert_eq!(words[inset + 8], 0, "round_present");
        assert_eq!(
            words.len(),
            inset + 4 + V2_ABI_CLIP_INSET_PAYLOAD_WORDS + 4 + 6
        );
        // polygon record: header at 24, fill rule evenodd=1, 3 points
        let poly = inset + 4 + V2_ABI_CLIP_INSET_PAYLOAD_WORDS;
        assert_eq!(
            &words[poly..poly + 4],
            &[3, V2_ABI_CLIP_SHAPE_KIND_POLYGON, 1, 3]
        );
        let pts: Vec<f32> = words[poly + 4..poly + 10]
            .iter()
            .map(|&w| f32::from_bits(w))
            .collect();
        assert_eq!(pts, vec![0.0, 70.0, 40.0, 70.0, 40.0, 110.0]);
    }

    fn encode_clip_shapes_for_test(shapes: &[SymbolicClipShape]) -> Vec<u32> {
        fn push_len(out: &mut Vec<u32>, length: ShapeLength) {
            match length {
                ShapeLength::Px(v) => {
                    out.push(0);
                    out.push(v.to_bits());
                }
                ShapeLength::Percent(v) => {
                    out.push(1);
                    out.push(v.to_bits());
                }
            }
        }
        fn push_comp(out: &mut Vec<u32>, comp: PositionComponent) {
            let keyword_code = |k: PositionKeyword| match k {
                PositionKeyword::Left => 0,
                PositionKeyword::Center => 1,
                PositionKeyword::Right => 2,
                PositionKeyword::Top => 3,
                PositionKeyword::Bottom => 4,
            };
            match comp {
                PositionComponent::Keyword(k) => {
                    out.push(0);
                    out.push(keyword_code(k));
                }
                PositionComponent::LengthPct(l) => {
                    out.push(1);
                    push_len(out, l);
                }
                PositionComponent::EdgeOffset { keyword, offset } => {
                    out.push(2);
                    out.push(keyword_code(keyword));
                    push_len(out, offset);
                }
            }
        }
        let mut out = vec![shapes.len() as u32];
        for shape in shapes {
            match shape {
                SymbolicClipShape::None => out.push(0),
                SymbolicClipShape::Inset {
                    top,
                    right,
                    bottom,
                    left,
                    round,
                } => {
                    out.push(1);
                    push_len(&mut out, *top);
                    push_len(&mut out, *right);
                    push_len(&mut out, *bottom);
                    push_len(&mut out, *left);
                    match round {
                        None => out.push(0),
                        Some(r) => {
                            out.push(if r.vertical.is_some() { 2 } else { 1 });
                            for v in [
                                r.horizontal.top_left,
                                r.horizontal.top_right,
                                r.horizontal.bottom_right,
                                r.horizontal.bottom_left,
                            ] {
                                push_len(&mut out, v);
                            }
                            if let Some(vert) = r.vertical {
                                for v in [
                                    vert.top_left,
                                    vert.top_right,
                                    vert.bottom_right,
                                    vert.bottom_left,
                                ] {
                                    push_len(&mut out, v);
                                }
                            }
                        }
                    }
                }
                SymbolicClipShape::Circle { radius, position } => {
                    out.push(4);
                    match radius {
                        ShapeRadius::Length(l) => {
                            out.push(0);
                            push_len(&mut out, *l);
                        }
                        ShapeRadius::ClosestSide => out.push(1),
                        ShapeRadius::FarthestSide => out.push(2),
                        ShapeRadius::ClosestCorner => out.push(3),
                        ShapeRadius::FarthestCorner => out.push(4),
                    }
                    push_comp(&mut out, position.x);
                    push_comp(&mut out, position.y);
                }
                SymbolicClipShape::Polygon { fill_rule, points } => {
                    out.push(6);
                    out.push(match fill_rule {
                        FillRule::NonZero => 0,
                        FillRule::EvenOdd => 1,
                    });
                    out.push(points.len() as u32);
                    for p in points {
                        push_len(&mut out, p.x);
                        push_len(&mut out, p.y);
                    }
                }
                _ => unimplemented!("test encoder subset"),
            }
        }
        out
    }

    #[test]
    fn v2_abi_clip_shapes_wasm_word_codec_and_errors() {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        let shapes = vec![SymbolicClipShape::Circle {
            radius: ShapeRadius::Length(ShapeLength::Px(25.0)),
            position: ShapePosition::center(),
        }];
        let words = encode_clip_shapes_for_test(&shapes);
        assert_eq!(ffi_set_clip_arena(handle, &words), V2_ABI_ERR_OK);
        // trailing words rejected atomically (previous shapes stay)
        let mut trailing = words.clone();
        trailing.push(7);
        assert_eq!(ffi_set_clip_arena(handle, &trailing), V2_ABI_ERR_INVALID_RECORD);
        assert_eq!(
            air_layout_set_clip_shapes(handle, ptr::null(), 4),
            V2_ABI_ERR_NULL_POINTER
        );
        let unaligned = unsafe { (words.as_ptr() as *const u8).add(1) as *const u32 };
        assert_eq!(
            air_layout_set_clip_shapes(handle, unaligned, words.len() as u32),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        // bad kind word
        let mut bad = words.clone();
        bad[1] = 9;
        assert_eq!(ffi_set_clip_arena(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        // empty stream clears
        assert_eq!(air_layout_set_clip_shapes(handle, ptr::null(), 0), V2_ABI_ERR_OK);

        // re-install circle and run one node with clip ref 1
        assert_eq!(ffi_set_clip_arena(handle, &words), V2_ABI_ERR_OK);
        let mut style = block(100.0, 50.0);
        style[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 1;
        let flat: Vec<u32> = style.iter().copied().collect();
        let cols = columns_from(&[spec(-1, 0, 9)]);
        let mut hdr = header(1, 1, 0);
        hdr.viewport_w = 200.0;
        hdr.viewport_h = 100.0;
        assert_eq!(ffi_set_tree_arena(handle, &hdr, &cols, &flat), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout_arena(handle, &hdr, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_clip_count(handle), 1);
        let clip_ptr = air_layout_clip_ptr(handle);
        assert!(!clip_ptr.is_null());
        let clip_words = unsafe { std::slice::from_raw_parts(clip_ptr as *const u32, 7) };
        assert_eq!(clip_words[0], 0);
        assert_eq!(clip_words[1], V2_ABI_CLIP_SHAPE_KIND_CIRCLE);
        assert_close(f32::from_bits(clip_words[4]), 50.0, "wasm circle cx");
        assert_close(f32::from_bits(clip_words[5]), 25.0, "wasm circle cy");
        assert_close(f32::from_bits(clip_words[6]), 25.0, "wasm circle r");
        let out_row = unsafe { ptr::read(air_layout_output_ptr(handle) as *const RichOutputRow) };
        assert_eq!(out_row.clip_resolved, 0);
        air_layout_session_free(handle);
    }

    // -----------------------------------------------------------------
    // 27. FontAsset + font_run_bridge style-driven text metrics
    // -----------------------------------------------------------------

    #[test]
    fn v2_abi_font_run_bridge_style_spacing_line_height_whitespace() {
        let asset = synthetic_asset(
            vec![u32::from(' '), u32::from('a'), u32::from('b')],
            vec![5.0, 10.0, 10.0],
            Vec::new(),
            10.0,
            4.0,
            2.0,
        );
        let normal_style = {
            let mut s = block(200.0, 120.0);
            set_scalar(
                &mut s,
                TYPED_STYLE_WORD_FONT_SIZE_KIND,
                TYPED_STYLE_WORD_FONT_SIZE_VALUE,
                16.0,
            );
            s[TYPED_STYLE_WORD_LETTER_SPACING] = 2.0f32.to_bits();
            s[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
            s[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 24.0f32.to_bits();
            s
        };
        let styles = vec![block(200.0, 120.0), normal_style];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = V2AbiSession::new();
        session.register_font_chain(1, vec![asset.clone()]).unwrap();
        let mut h = header(2, 2, 1);
        h.viewport_w = 200.0;
        h.viewport_h = 120.0;
        h.font_asset_id = 1;
        h.root_font_size = 16.0;
        session.set_tree(&h, columns_from(&specs), styles).unwrap();
        session
            .stage_text_run(0, V2AbiTextRunInput::utf8("a  b"))
            .unwrap();
        relayout_now(&mut session);
        // white-space normal collapses "a  b" → "a b"; advances 10+2, 5+2, 10+2 = 31;
        // line-height 24px → line box height 24, ascent (24-(10+4))/2+10 = 15.
        let lines = session.output_lines().to_vec();
        assert_eq!(lines.len(), 1);
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 3));
        assert_close(lines[0].w, 31.0, "font_run_bridge letter-spaced width");
        assert_close(lines[0].h, 24.0, "line-height box height");
        assert_close(lines[0].baseline_y, 15.0, "baseline with half-leading");
        assert_eq!(lines[0].flags, LINE_FLAG_FIRST | LINE_FLAG_LAST);
        let row = &session.output_rows()[1];
        assert_ne!(row.flags_out & V2_ABI_FLAG_HAS_BASELINE, 0);
        assert_eq!(row.line_start, 0);
        assert_eq!(row.line_count, 1);
        // Rich output byte views cover rows/lines with locked strides.
        let row_bytes = session.output_bytes();
        let line_bytes = session.lines_bytes();
        assert_eq!(
            RichOutputTables::parse_le_header(&row_bytes),
            Some((V2_ABI_OUTPUT_MAGIC, 1, 136, 2, 0, 16))
        );
        assert_eq!(
            RichOutputTables::parse_le_header(&line_bytes),
            Some((V2_ABI_LINES_MAGIC, 1, 40, 1, 1, 10))
        );
        for (idx, r) in session.output_rows().iter().enumerate() {
            let base = V2_ABI_HEADER_BYTES + idx * V2_ABI_OUTPUT_STRIDE_BYTES;
            assert_eq!(
                &row_bytes[base..base + V2_ABI_OUTPUT_STRIDE_BYTES],
                &r.to_le_bytes()[..]
            );
        }
        assert_eq!(
            &line_bytes[V2_ABI_HEADER_BYTES..V2_ABI_HEADER_BYTES + V2_ABI_LINE_STRIDE_BYTES],
            &lines[0].to_le_bytes()[..]
        );

        // Style font-size 32 (scale 2) + line-height 48px + white-space pre keeps two spaces.
        let pre_style = {
            let mut s = block(300.0, 160.0);
            set_scalar(
                &mut s,
                TYPED_STYLE_WORD_FONT_SIZE_KIND,
                TYPED_STYLE_WORD_FONT_SIZE_VALUE,
                32.0,
            );
            s[TYPED_STYLE_WORD_WHITE_SPACE] = crate::style::TYPED_STYLE_WHITE_SPACE_KEYWORDS.iter().position(|k| *k == "pre").unwrap() as u32;
            s[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
            s[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 48.0f32.to_bits();
            s
        };
        let styles2 = vec![block(300.0, 160.0), pre_style];
        let mut session2 = V2AbiSession::new();
        session2.register_font_chain(2, vec![asset]).unwrap();
        let mut h2 = header(2, 2, 1);
        h2.viewport_w = 300.0;
        h2.viewport_h = 160.0;
        h2.font_asset_id = 2;
        h2.root_font_size = 16.0;
        session2
            .set_tree(&h2, columns_from(&specs), styles2)
            .unwrap();
        session2
            .stage_text_run(0, V2AbiTextRunInput::utf8("a  b"))
            .unwrap();
        relayout_now(&mut session2);
        let lines2 = session2.output_lines();
        assert_eq!(lines2.len(), 1);
        assert_eq!(lines2[0].end_char, 4, "pre preserves both spaces");
        assert_close(lines2[0].w, 60.0, "scaled pre advances 20+10+10+20");
        assert_close(lines2[0].h, 48.0, "scaled line-height box height");
        assert_close(lines2[0].baseline_y, 30.0, "scaled half-leading baseline");
    }

    // -----------------------------------------------------------------
    // 28. wasm exports: sticky + pseudo tables and setters
    // -----------------------------------------------------------------

    #[test]
    fn v2_abi_wasm_sticky_pseudo_tables_and_setters() {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        let mut sticky_style = block(100.0, 30.0);
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_TOP_UNIT,
            TYPED_STYLE_WORD_TOP_VALUE,
            10.0,
        );
        let pseudo_style = block(50.0, 10.0);
        let styles = vec![block(200.0, 100.0), sticky_style, pseudo_style];
        let flat: Vec<u32> = styles.iter().flat_map(|r| r.iter().copied()).collect();
        let mut cols = columns_from(&[spec(-1, 0, 100), spec(0, 1, 101)]);
        cols.flags[1] = V2NodeFlags::STICKY;
        let hdr = header(2, 3, 0);
        assert_eq!(ffi_set_tree_arena(handle, &hdr, &cols, &flat), V2_ABI_ERR_OK);
        let desc = V2AbiPseudoSpecDesc {
            origin_row: 0,
            kind: PSEUDO_KIND_BEFORE,
            style_id: 2,
            text_run_id: NONE_TEXT_RUN,
            display_none: 0,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        };
        assert_eq!(ffi_set_pseudo_arena(handle, &[desc]), V2_ABI_ERR_OK);
        let bad_origin = V2AbiPseudoSpecDesc { origin_row: 9, ..desc };
        assert_eq!(
            ffi_set_pseudo_arena(handle, &[bad_origin]),
            V2_ABI_ERR_INVALID_RECORD
        );
        let bad_kind = V2AbiPseudoSpecDesc { kind: 7, ..desc };
        assert_eq!(
            ffi_set_pseudo_arena(handle, &[bad_kind]),
            V2_ABI_ERR_INVALID_RECORD
        );
        let dup = [desc, desc];
        assert_eq!(
            ffi_set_pseudo_arena(handle, &dup),
            V2_ABI_ERR_INVALID_RECORD
        );
        assert_eq!(air_layout_pseudo_count(handle), 0);
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 300.0, 200.0, 0.0, 20.0, 1.0),
            V2_ABI_ERR_OK
        );
        // expanded rows: root(0), ::before(1), sticky child(2)
        assert_eq!(air_layout_output_count(handle), 3);
        assert_eq!(air_layout_pseudo_count(handle), 3);
        assert_eq!(air_layout_sticky_count(handle), 1);
        let pseudo_ptr = air_layout_pseudo_ptr(handle);
        assert!(!pseudo_ptr.is_null());
        let pseudo_bytes =
            unsafe { std::slice::from_raw_parts(pseudo_ptr, 3 * V2_ABI_PSEUDO_STRIDE_BYTES) };
        assert_eq!(read_u32_le(pseudo_bytes, 0), 0);
        assert_eq!(read_u32_le(pseudo_bytes, 8), 0);
        assert_eq!(read_u32_le(pseudo_bytes, 12), 1);
        assert_eq!(read_u32_le(pseudo_bytes, 16), 0);
        assert_eq!(read_u32_le(pseudo_bytes, 20), 1);
        assert_eq!(read_u32_le(pseudo_bytes, 24), 2);
        assert_eq!(read_u32_le(pseudo_bytes, 28), 1);
        assert_eq!(read_u32_le(pseudo_bytes, 32), 0);
        let sticky_ptr = air_layout_sticky_ptr(handle);
        assert!(!sticky_ptr.is_null());
        let sticky_bytes =
            unsafe { std::slice::from_raw_parts(sticky_ptr, V2_ABI_STICKY_STRIDE_BYTES) };
        assert_eq!(read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_NODE_INDEX), 2);
        // root block children: ::before 10px then sticky child y=10; scroll_y=20 pushes
        // sticky_start to 30 ⇒ margin box y = 30.
        assert_close(
            read_f32_le(sticky_bytes, V2_ABI_STICKY_OFF_MARGIN_BOX + 4),
            30.0,
            "wasm sticky margin y",
        );
        assert_eq!(
            read_u32_le(sticky_bytes, V2_ABI_STICKY_OFF_FLAGS),
            crate::layout::rich_output::STICKY_FLAG_IS_STICKY
                | crate::layout::rich_output::STICKY_FLAG_SHIFTED_Y
        );
        // clear pseudo specs restores base rows
        assert_eq!(
            air_layout_set_pseudo_specs(handle, ptr::null(), 0),
            V2_ABI_ERR_OK
        );
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 300.0, 200.0, 0.0, 20.0, 1.0),
            V2_ABI_ERR_OK
        );
        assert_eq!(air_layout_output_count(handle), 2);
        assert_eq!(air_layout_pseudo_count(handle), 2);
        air_layout_session_free(handle);
        assert_eq!(air_layout_pseudo_ptr(handle), ptr::null());
        assert_eq!(air_layout_sticky_count(handle), 0);
    }

    // -----------------------------------------------------------------
    // M423 sticky-v1: scroll-only displacement solve keeps layout outputs
    // and relayout/output generation untouched
    // -----------------------------------------------------------------

    #[cfg(feature = "sticky-v1")]
    #[test]
    fn m423_sticky_v1_set_scroll_keeps_output_and_generation() {
        let mut sticky_style = block(100.0, 30.0);
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_TOP_UNIT,
            TYPED_STYLE_WORD_TOP_VALUE,
            10.0,
        );
        let styles = vec![block(200.0, 100.0), sticky_style];
        let root = spec(-1, 0, 100);
        let mut sticky = spec(0, 1, 101);
        sticky.flags = V2NodeFlags::STICKY;
        let mut session = build_session(styles, &[root, sticky]);
        relayout_now(&mut session);

        let before_output = session.output_bytes();
        let before_sticky = session.sticky_row_words().to_vec();
        let before_relayouts = session.relayout_count();
        #[cfg(feature = "abi-v3")]
        let before_generation = session.output_generation();

        assert_eq!(session.sticky_disp_row_count(), 2);
        assert_eq!(session.sticky_disp_output_rows(), 2);
        let initial = session.sticky_disp_words().to_vec();
        // Header scroll 0, top:10 -> sticky_start 10 -> dy 10 on row 1.
        assert_eq!(f32::from_bits(initial[4 + 2]), 10.0);

        // Override row 1: scroll_y=100, view 300x200 -> sticky_start 110, CB max 70 -> dy 70.
        let mut words = vec![0u32; 2 * 8];
        words[0] = 0;
        words[5] = 300.0f32.to_bits();
        words[6] = 200.0f32.to_bits();
        words[8] = 1;
        words[9] = 0.0f32.to_bits();
        words[10] = 100.0f32.to_bits();
        words[13] = 300.0f32.to_bits();
        words[14] = 200.0f32.to_bits();
        session.set_sticky_scroll(&words).expect("set_sticky_scroll");
        let updated = session.sticky_disp_words().to_vec();
        assert_eq!(updated.len(), 2 * 4);
        assert_eq!(updated[4], 1);
        assert_eq!(f32::from_bits(updated[4 + 2]), 70.0, "dy clamped to CB max 70");
        assert_eq!(
            updated[4 + 3],
            crate::layout::rich_output::STICKY_FLAG_IS_STICKY
                | crate::layout::rich_output::STICKY_FLAG_SHIFTED_Y
                | crate::layout::rich_output::STICKY_FLAG_CLAMPED_BOTTOM
        );

        // Scroll-only solve: no reflow, no output/generation bump.
        assert_eq!(session.relayout_count(), before_relayouts);
        assert_eq!(session.output_bytes(), before_output);
        assert_eq!(session.sticky_row_words(), before_sticky.as_slice());
        assert!(session.has_output());
        #[cfg(feature = "abi-v3")]
        assert_eq!(session.output_generation(), before_generation);

        // row_count == 0 clears overrides and restores the header scroll/viewport.
        session.set_sticky_scroll(&[]).expect("clear sticky scroll");
        let restored = session.sticky_disp_words().to_vec();
        assert_eq!(f32::from_bits(restored[4 + 2]), 10.0);
        assert_eq!(session.relayout_count(), before_relayouts);
    }

    // -----------------------------------------------------------------
    // M2 residuals: empty-cells geometry / inline wrapper chrome / scroll_w/h /
    // FLAG_ELLIPSIS / FLAG_PCT_TRANSFORM / numeric vertical-align side slot
    // -----------------------------------------------------------------

    fn side_stream_abi(records: &[(u32, Vec<(u32, Vec<u32>)>)]) -> Vec<u32> {
        let mut out = vec![
            crate::layout::side_tables::SIDE_TABLE_MAGIC,
            crate::layout::side_tables::SIDE_TABLE_VERSION,
            records.len() as u32,
        ];
        for (style_id, fields) in records {
            out.push(*style_id);
            out.push(fields.len() as u32);
            for (id, payload) in fields {
                out.push(*id);
                out.push(payload.len() as u32);
                out.extend_from_slice(payload);
            }
        }
        out
    }

    fn ellipsis_session(text: &str, advances: &[f32], root_width: f32) -> V2AbiSession {
        use crate::layout::side_tables::{
            SIDE_FIELD_TEXT_OVERFLOW, SIDE_TEXT_OVERFLOW_ELLIPSIS,
        };
        let mut root = auto_block();
        set_width(&mut root, root_width);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
        let styles = vec![root, text_style];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances(text, advances))],
            1,
            (300.0, 200.0),
        );
        let stream = side_stream_abi(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, 10.0f32.to_bits()])],
        )]);
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        session
    }

    fn set_line_height_px_test(target: &mut [u32], value: f32) {
        target[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] =
            crate::style::TYPED_STYLE_LINE_HEIGHT_KIND_PX;
        target[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = value.to_bits();
    }

    #[test]
    fn m2_empty_cells_hide_row_removed_from_table_geometry() {
        use crate::layout::side_tables::{
            SIDE_DISPLAY_TABLE_CELL, SIDE_DISPLAY_TABLE_ROW, SIDE_FIELD_BORDER_COLLAPSE,
            SIDE_FIELD_DISPLAY_OVERRIDE, SIDE_FIELD_EMPTY_CELLS,
        };
        let mut root = auto_block();
        set_width(&mut root, 200.0);
        let mut table = words();
        set_display(&mut table, "table");
        set_width(&mut table, 200.0);
        let row = {
            let mut w = words();
            set_display(&mut w, "block");
            w
        };
        let mut empty_cell = words();
        set_display(&mut empty_cell, "block");
        set_padding(&mut empty_cell, 3.0, 3.0, 3.0, 3.0);
        set_border(&mut empty_cell, 2.0, 2.0, 2.0, 2.0);
        let text_cell = {
            let mut w = words();
            set_display(&mut w, "block");
            w
        };
        let text_style = {
            let mut w = words();
            set_display(&mut w, "inline-block");
            set_line_height_px_test(&mut w, 20.0);
            w
        };
        let styles = vec![root, table, row, empty_cell, text_cell, text_style];
        let specs = [
            spec(-1, 0, 100),       // 0 root block
            spec(0, 1, 101),        // 1 table
            spec(1, 2, 102),        // 2 row A (all cells empty + hide → hidden)
            spec(2, 3, 103),        // 3 empty cell A1
            spec(2, 3, 104),        // 4 empty cell A2
            spec(1, 2, 105),        // 5 row B (empty cell + text cell → kept)
            spec(5, 3, 106),        // 6 empty cell B1
            spec(5, 4, 107),        // 7 text cell B2
            text_spec(7, 5, 108),   // 8 text row "x"
        ];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("x", &[10.0]))],
            1,
            (300.0, 200.0),
        );

        let mut rows_for = |empty_code: u32, collapse_code: u32| {
            let stream = side_stream_abi(&[
                (
                    1,
                    vec![
                        (SIDE_FIELD_EMPTY_CELLS, vec![empty_code]),
                        (SIDE_FIELD_BORDER_COLLAPSE, vec![collapse_code]),
                    ],
                ),
                (2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])]),
                (3, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_CELL])]),
                (4, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_CELL])]),
            ]);
            session.set_side_tables_words(&stream).expect("side tables accepted");
            relayout_now(&mut session);
            session.output_rows().to_vec()
        };

        // hide + separate: row A behaves as display:none, so it contributes no row
        // height and no cell boxes; row B keeps its empty cell box (painting-only).
        let rows = rows_for(2, 1);
        let table_h = rows[1].rect_border[3];
        assert!(table_h > 0.0, "table has a box");
        assert_eq!(rows[2].rect_border, [0.0; 4], "hidden row A has no box");
        assert_eq!(rows[3].rect_border, [0.0; 4], "hidden empty cell A1 has no box");
        assert_eq!(rows[4].rect_border, [0.0; 4], "hidden empty cell A2 has no box");
        assert_close(rows[5].rect_border[1], 0.0, "row B starts at table top");
        assert_close(rows[5].rect_border[3], table_h, "table height = visible row B only");
        assert!(rows[6].rect_border[3] > 0.0, "mixed-row empty cell keeps geometry");
        assert_close(rows[8].rect_border[1], 0.0, "text row y");

        // show + separate: all rows laid out; row A adds its empty cell height (10).
        let rows = rows_for(1, 1);
        let table_h_shown = rows[1].rect_border[3];
        assert_close(table_h_shown, table_h + 10.0, "table height grows by empty row");
        assert_close(rows[3].rect_border[3], 10.0, "empty cell A1 height");
        assert_close(rows[5].rect_border[1], 10.0, "row B shifted below shown row A");
        assert_close(rows[8].rect_border[1], 10.0, "text row shifted");

        // collapse borders: empty-cells has no effect, row A stays in the grid.
        let rows = rows_for(2, 2);
        assert!(rows[3].rect_border[3] > 0.0, "collapse keeps empty cell box");
        assert!(rows[1].rect_border[3] > table_h, "collapse table keeps empty row height");
    }

    #[test]
    fn m2_inline_wrapper_padding_border_accumulates() {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 100.0);
        set_line_height_px_test(&mut root, 20.0);
        let mut wrapper = words();
        set_display(&mut wrapper, "inline");
        set_padding(&mut wrapper, 2.0, 6.0, 2.0, 4.0);
        set_border(&mut wrapper, 1.0, 1.0, 1.0, 1.0);
        set_line_height_px_test(&mut wrapper, 20.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px_test(&mut text_style, 20.0);
        let styles = vec![root, wrapper, text_style];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            text_spec(1, 2, 102),
        ];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 10.0]))],
            1,
            (300.0, 200.0),
        );
        relayout_now(&mut session);
        let rows = session.output_rows();
        // Left chrome = padding 4 + border 1 = 5: text starts at x=5.
        let child = rows[2].rect_border;
        assert_close(child[0], 5.0, "text starts after wrapper left chrome");
        assert_close(child[2], 20.0, "text row width");
        // Wrapper content = child union; border box expands horizontally by own
        // padding+border (left 4+1=5, right 6+1=7). Vertical inline padding/border
        // stays visual overflow (CSS 2.1 §9.4.2) and does not expand the box.
        assert_eq!(rows[1].rect_content, child);
        assert_eq!(
            rows[1].rect_border,
            [child[0] - 5.0, child[1], child[2] + 12.0, child[3]]
        );
    }

    #[test]
    fn m2_inline_wrapper_left_chrome_follows_first_content_across_wrap() {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 24.0);
        set_line_height_px_test(&mut root, 20.0);
        let mut wrapper = words();
        set_display(&mut wrapper, "inline");
        set_padding(&mut wrapper, 0.0, 0.0, 0.0, 5.0);
        set_line_height_px_test(&mut wrapper, 20.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px_test(&mut text_style, 20.0);
        let styles = vec![root, wrapper, text_style];
        let specs = [
            spec(-1, 0, 100),
            text_spec(0, 2, 101),
            spec(0, 1, 102),
            text_spec(2, 2, 103),
        ];
        let mut session = build_session_with(
            styles,
            &specs,
            &[
                (0, run_advances("\u{7532}", &[10.0])),
                (1, run_advances("\u{4e59}\u{4e19}", &[10.0, 3.0])),
            ],
            2,
            (300.0, 200.0),
        );
        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_text_run_id(1)],
                ..Default::default()
            })
            .expect("row 3 text run id patch");
        relayout_now(&mut session);
        let rows = session.output_rows();
        let lines = session.output_lines();
        let leading: Vec<_> = lines.iter().filter(|line| line.node_row == 1).collect();
        let wrapped: Vec<_> = lines.iter().filter(|line| line.node_row == 3).collect();
        assert_eq!(leading.len(), 1);
        assert_eq!(wrapped.len(), 1);
        assert_close(leading[0].x, 0.0, "leading run starts at line origin");
        assert_close(leading[0].w, 10.0, "leading run width");
        // Root width 24: leading 10 + left chrome 5 + first wrapper glyph 10 does not
        // fit, so the wrapper content wraps as a unit carrying the left chrome with it.
        assert_close(wrapped[0].x, 5.0, "wrapped wrapper content keeps left chrome");
        assert_close(wrapped[0].w, 13.0, "wrapped content width");
        assert_eq!((wrapped[0].start_char, wrapped[0].end_char), (0, 2));
        assert_close(rows[3].rect_border[0], 5.0, "wrapped text x");
        assert_eq!(rows[2].rect_content, rows[3].rect_border);
        assert_close(rows[2].rect_border[0], 0.0, "wrapper border includes left chrome");
        assert_close(rows[2].rect_border[2], 18.0, "wrapper width = 13 + left chrome 5");
        assert_close(
            rows[0].rect_border[3],
            rows[2].rect_border[1] + rows[2].rect_border[3],
            "two lines: leading line plus wrapper line",
        );
    }

    #[test]
    fn m2_inline_wrapper_right_chrome_does_not_create_orphan_line() {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 15.0);
        set_line_height_px_test(&mut root, 20.0);
        let mut wrapper = words();
        set_display(&mut wrapper, "inline");
        set_padding(&mut wrapper, 0.0, 6.0, 0.0, 4.0);
        set_border(&mut wrapper, 0.0, 1.0, 0.0, 1.0);
        set_line_height_px_test(&mut wrapper, 20.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px_test(&mut text_style, 20.0);
        let styles = vec![root, wrapper, text_style];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), text_spec(1, 2, 102)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("\u{4e00}\u{4e8c}\u{4e09}", &[10.0, 10.0, 10.0]))],
            1,
            (300.0, 200.0),
        );
        relayout_now(&mut session);
        let rows = session.output_rows();
        let lines = session.output_lines();
        assert_eq!(lines.len(), 3, "three wrapped text lines, no chrome-only line");
        assert_close(lines[0].x, 5.0, "first line starts after left chrome");
        assert_close(lines[0].w, 10.0, "first line content width");
        assert_close(lines[1].x, 0.0, "middle line starts at content edge");
        assert_close(lines[2].x, 0.0, "last line starts at content edge");
        assert_close(lines[2].w, 10.0, "last line content width");
        // An orphan right-chrome item would wrap onto a fourth line and make the root
        // block taller than the 3-line text box; the right chrome must ride the last
        // content item instead.
        assert_close(
            rows[0].rect_border[3],
            rows[2].rect_border[3],
            "root height equals 3-line text box (no orphan chrome line)",
        );
        assert_eq!(rows[1].rect_content, rows[2].rect_border);
        assert_close(rows[1].rect_border[0], -5.0, "wrapper border includes left chrome");
        assert_close(rows[1].rect_border[2], 27.0, "wrapper width = content 15 + chrome 12");
        assert_close(rows[1].rect_border[3], rows[2].rect_border[3], "wrapper height = content");
    }

    #[test]
    fn m2_scroll_size_and_pct_transform_flags_outputs() {
        use crate::layout::side_tables::SIDE_FIELD_TRANSFORM_PCT_FLAGS;
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 200.0);
        set_height(&mut root, 100.0);
        set_padding(&mut root, 0.0, 5.0, 4.0, 0.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let child = block(300.0, 150.0);
        let mut transformed = block(10.0, 10.0);
        transformed[TYPED_STYLE_WORD_TRANSFORM_REF] = 7;
        let hidden = {
            let mut w = block(10.0, 10.0);
            set_enum_word(&mut w, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "visible");
            w
        };
        let styles = vec![root, child, transformed, hidden];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(0, 2, 102),
            ColSpec { parent: 0, style_id: 3, external: 103, flags: V2NodeFlags::DISPLAY_NONE },
        ];
        let mut session = build_session_with(styles, &specs, &[], 0, (300.0, 200.0));
        // style 2: transform translateX has percentage + scaleY percentage (1 | 8 = 9).
        let stream = side_stream_abi(&[(
            2,
            vec![(SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![
                crate::layout::rich_output::TRANSFORM_PCT_TRANSLATE_X
                    | crate::layout::rich_output::TRANSFORM_PCT_SCALE_Y,
            ])],
        )]);
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        let rows = session.output_rows();

        // Root: content 200x100 + padding right 5 / bottom 4 → padding box 205x104.
        // Child 300x150 at y=0, followed by the 10x10 transform block at y=150: overflow
        // right=300, bottom=160 → scroll = 300+5=305, 160+4=164.
        assert_eq!(session.scroll_size(0), Some([305.0, 164.0]));
        assert_eq!(rows[0].scroll_w, 305.0);
        assert_eq!(rows[0].scroll_h, 164.0);
        // Child has no descendants: scroll = own padding box 300x150.
        assert_eq!(session.scroll_size(1), Some([300.0, 150.0]));
        assert_eq!(rows[1].scroll_w, 300.0);
        assert_eq!(rows[1].scroll_h, 150.0);
        // display:none row has no box → unavailable.
        assert!(session.scroll_size(3).is_none());
        assert_eq!(rows[3].scroll_w, 0.0);

        // Transform percentage flags: row 2 gets mask 9 + FLAG_PCT_TRANSFORM; rows 0/1/3 do not.
        assert_eq!(rows[2].transform_pct_flags, 9);
        assert_ne!(rows[2].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);
        assert_eq!(rows[0].transform_pct_flags, 0);
        assert_eq!(rows[0].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);
        assert_eq!(rows[1].transform_pct_flags, 0);
        assert_eq!(rows[1].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);

        let availability = session.output_availability();
        assert_eq!(availability.scroll_size_available_rows, 3);
        assert_eq!(availability.scroll_size_unavailable_rows, 1);
    }

    #[test]
    fn m2_ellipsis_truncation_sets_node_and_line_flags() {
        use crate::layout::side_tables::{
            SIDE_FIELD_TEXT_OVERFLOW, SIDE_TEXT_OVERFLOW_CLIP, SIDE_TEXT_OVERFLOW_ELLIPSIS,
        };
        let mut root = auto_block();
        set_width(&mut root, 32.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
        let styles = vec![root, text_style];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("abcdef", &[10.0; 6]))],
            1,
            (300.0, 200.0),
        );

        // ellipsis + measured advance hint (10px): budget 32 → keep 2 chars + … = 30 ≤ 32.
        let stream = side_stream_abi(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, 10.0f32.to_bits()])],
        )]);
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        let rows = session.output_rows();
        let lines = session.output_lines();
        assert_eq!(rows[1].line_count, 1);
        assert_eq!(lines.len(), 1);
        assert_close(rows[1].rect_border[2], 32.0, "ellipsized box width");
        assert_close(rows[1].rect_content[2], 32.0, "ellipsized content width");
        assert_ne!(rows[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
        assert_close(lines[0].w, 32.0, "ellipsized line width");
        assert_eq!(lines[0].start_char, 0);
        assert_eq!(lines[0].end_char, 3, "2 kept chars + ellipsis");
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_FIRST, 0);
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_LAST, 0);

        // clip mode: no truncation, no flag.
        let clip_stream = side_stream_abi(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_CLIP])],
        )]);
        session.set_side_tables_words(&clip_stream).expect("clip accepted");
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
        assert_close(session.output_rows()[1].rect_border[2], 60.0, "clip keeps full width");
        assert_eq!(session.output_lines()[0].end_char, 6);

        // ellipsis without an ellipsis advance (explicit-advance path): fail-safe,
        // no truncation and no flag (kernel never guesses glyph widths).
        let no_advance = side_stream_abi(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS])],
        )]);
        session.set_side_tables_words(&no_advance).expect("no-advance accepted");
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
        assert_close(session.output_rows()[1].rect_border[2], 60.0, "unmeasurable ellipsis keeps width");
    }

    #[test]
    fn m2_ellipsis_requires_clipping_parent_and_nowrap() {
        use crate::layout::side_tables::{SIDE_FIELD_TEXT_OVERFLOW, SIDE_TEXT_OVERFLOW_ELLIPSIS};
        // Root without overflow clipping → no ellipsis even with ellipsis declaration.
        let mut root = auto_block();
        set_width(&mut root, 32.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = build_session_with(
            vec![root, text_style],
            &specs,
            &[(0, run_advances("abcdef", &[10.0; 6]))],
            1,
            (300.0, 200.0),
        );
        let stream = side_stream_abi(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, 10.0f32.to_bits()])],
        )]);
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);

        // Nowrap removed → white-space normal keeps the rule inactive.
        let mut root = auto_block();
        set_width(&mut root, 32.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "normal");
        let mut session = build_session_with(
            vec![root, text_style],
            &specs,
            &[(0, run_advances("abcdef", &[10.0; 6]))],
            1,
            (300.0, 200.0),
        );
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
    }

    #[test]
    fn m2_ellipsis_truncates_at_grapheme_cluster_boundaries() {
        // Combining mark: "a\u{0301}b" = clusters [a+acute (12px)], [b (10px)].
        // Budget 20 with a 10px ellipsis cannot fit the first cluster (12 + 10 > 20),
        // so only "…" fits (end_char 1). Scalar truncation would have kept the bare
        // "a" (end_char 2) and split the combining mark onto the dropped suffix.
        let text = "a\u{0301}b";
        let session = ellipsis_session(text, &[10.0, 2.0, 10.0], 20.0);
        let lines = session.output_lines();
        assert_eq!(lines.len(), 1);
        let chars: Vec<char> = text.chars().collect();
        let prefix: String = chars
            [lines[0].start_char as usize..(lines[0].end_char - 1) as usize]
            .iter()
            .collect();
        assert_eq!(prefix, "", "only ellipsis fits; kept prefix is empty");
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 1));
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
        assert_ne!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
        assert_close(lines[0].w, 20.0, "clamped to parent content width");

        // "a\u{0301}bc" keeps the complete first cluster: source prefix is
        // [start_char, end_char - 1) = "a\u{0301}" (2 scalars + 1 virtual slot).
        let text = "a\u{0301}bc";
        let session = ellipsis_session(text, &[10.0, 2.0, 10.0, 10.0], 30.0);
        let lines = session.output_lines();
        assert_eq!(lines.len(), 1);
        let chars: Vec<char> = text.chars().collect();
        let prefix: String = chars
            [lines[0].start_char as usize..(lines[0].end_char - 1) as usize]
            .iter()
            .collect();
        assert_eq!(prefix, "a\u{0301}", "kept prefix ends at a cluster boundary");
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 3));
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);

        // ZWJ emoji: family sequence is one 5-scalar cluster; budget 14 cannot fit
        // cluster + ellipsis (12 + 10 > 14), and scalar truncation must not split it.
        let family = "\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}x";
        let session = ellipsis_session(family, &[4.0, 0.0, 4.0, 0.0, 4.0, 5.0], 14.0);
        let lines = session.output_lines();
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 1));
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);

        // Regional indicator pair: one 2-scalar cluster (20px); budget 16 cannot fit it
        // with the ellipsis and must not keep a lone half-flag scalar.
        let session = ellipsis_session("\u{1f1e8}\u{1f1f3}x", &[10.0, 10.0, 10.0], 16.0);
        let lines = session.output_lines();
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 1));
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
    }

    #[test]
    fn m2_vertical_align_numeric_side_slot_changes_inline_offset() {
        use crate::layout::side_tables::{
            SIDE_FIELD_VERTICAL_ALIGN, SIDE_UNIT_PERCENT,
        };
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 200.0);
        set_line_height_px_test(&mut root, 20.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px_test(&mut text_style, 20.0);
        let mut ib_style = words();
        set_display(&mut ib_style, "inline-block");
        set_width(&mut ib_style, 10.0);
        set_height(&mut ib_style, 20.0);
        set_line_height_px_test(&mut ib_style, 20.0);
        let styles = vec![root, text_style, ib_style];
        let specs = [
            spec(-1, 0, 100),
            text_spec(0, 1, 101),
            spec(0, 2, 102),
        ];
        // Tall text ascent (30) dominates the shared baseline in both arms so the
        // inline-block's own baseline doesn't change the line reference.
        let tall_text = V2AbiTextRunInput::utf8("X")
            .with_advances(vec![10.0])
            .with_metrics(V2AbiTextMetrics {
                ascent: 30.0,
                descent: 5.0,
                normal_line_height: 35.0,
                line_ascent: Some(30.0),
                line_box_height: Some(35.0),
                trim_width: None,
                x_height: Some(10.0),
            });
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, tall_text)],
            1,
            (300.0, 200.0),
        );

        // Baseline (no side record).
        relayout_now(&mut session);
        let baseline_y = session.output_rows()[2].rect_border[1];

        // vertical-align: 5px through the numeric side slot.
        let px_stream = side_stream_abi(&[(
            2,
            vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![
                crate::layout::side_tables::SIDE_UNIT_PX,
                5.0f32.to_bits(),
            ])],
        )]);
        session.set_side_tables_words(&px_stream).expect("px valign accepted");
        relayout_now(&mut session);
        let raised_y = session.output_rows()[2].rect_border[1];
        assert_close(baseline_y - raised_y, 5.0, "5px vertical-align raise");

        // vertical-align: 50% resolves against the element line-height (20px → 10px).
        let pct_stream = side_stream_abi(&[(
            2,
            vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![SIDE_UNIT_PERCENT, 50.0f32.to_bits()])],
        )]);
        session.set_side_tables_words(&pct_stream).expect("pct valign accepted");
        relayout_now(&mut session);
        let pct_y = session.output_rows()[2].rect_border[1];
        assert_close(baseline_y - pct_y, 10.0, "50% vertical-align raise");
    }

    // -----------------------------------------------------------------
    // M142: StyleRecord rev 1 word 120..125 consumption (AIRS fallback precedence)
    // -----------------------------------------------------------------

    fn rev1_words(style: &mut [u32]) {
        style[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
    }

    #[test]
    fn rev1_transform_pct_flags_precedence_and_rev0_parity() {
        use crate::layout::side_tables::SIDE_FIELD_TRANSFORM_PCT_FLAGS;
        let mut rev1_child = block(10.0, 10.0);
        rev1_words(&mut rev1_child);
        rev1_child[TYPED_STYLE_WORD_TRANSFORM_REF] = 7;
        rev1_child[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 9;
        let mut rev1_zero = block(10.0, 10.0);
        rev1_words(&mut rev1_zero);
        rev1_zero[TYPED_STYLE_WORD_TRANSFORM_REF] = 8;
        let mut rev0_child = block(10.0, 10.0);
        rev0_child[TYPED_STYLE_WORD_TRANSFORM_REF] = 7;
        let styles = vec![block(200.0, 100.0), rev1_child, rev1_zero, rev0_child];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102), spec(0, 3, 103)];
        let mut session = build_session(styles, &specs);
        let stream = side_stream_abi(&[
            (1, vec![(SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![1])]),
            (2, vec![(SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![9])]),
            (3, vec![(SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![9])]),
        ]);
        session.set_side_tables_words(&stream).expect("side tables accepted");
        relayout_now(&mut session);
        let rows = session.output_rows();
        assert_eq!(rows[1].transform_pct_flags, 9, "rev1 nonzero wins over conflicting AIRS field 19");
        assert_ne!(rows[1].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);
        assert_eq!(rows[2].transform_pct_flags, 9, "rev1 zero falls back to AIRS field 19");
        assert_ne!(rows[2].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);
        assert_eq!(rows[3].transform_pct_flags, 9, "rev0 uses AIRS field 19 unchanged");

        // rev1-only row without AIRS field 19 still emits its flags.
        let mut rev1_only = block(10.0, 10.0);
        rev1_words(&mut rev1_only);
        rev1_only[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 5;
        let mut session = build_session(vec![block(200.0, 100.0), rev1_only], &[spec(-1, 0, 100), spec(0, 1, 101)]);
        relayout_now(&mut session);
        let rows = session.output_rows();
        assert_eq!(rows[1].transform_pct_flags, 5);
        assert_ne!(rows[1].flags_out & V2_ABI_FLAG_PCT_TRANSFORM, 0);
    }

    fn rev1_ellipsis_fixture(rev1_overflow: Option<u32>) -> (V2AbiSession, Vec<(u32, Vec<(u32, Vec<u32>)>)>) {
        use crate::layout::side_tables::SIDE_FIELD_TEXT_OVERFLOW;
        let mut root = auto_block();
        set_width(&mut root, 32.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
        if let Some(mode) = rev1_overflow {
            rev1_words(&mut text_style);
            text_style[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = mode;
        }
        let session = build_session_with(
            vec![root, text_style],
            &[spec(-1, 0, 100), text_spec(0, 1, 101)],
            &[(0, run_advances("abcdef", &[10.0; 6]))],
            1,
            (300.0, 200.0),
        );
        let records = vec![(1u32, vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![2, 10.0f32.to_bits()])])];
        (session, records)
    }

    #[test]
    fn rev1_text_overflow_ellipsis_matches_airs_and_overrides_clip() {
        let (mut rev0_session, rev0_records) = rev1_ellipsis_fixture(None);
        let rev0_stream = side_stream_abi(&rev0_records);
        rev0_session.set_side_tables_words(&rev0_stream).expect("rev0 side accepted");
        relayout_now(&mut rev0_session);

        let (mut rev1_session, rev1_records) = rev1_ellipsis_fixture(Some(TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS));
        let rev1_stream = side_stream_abi(&rev1_records);
        rev1_session.set_side_tables_words(&rev1_stream).expect("rev1 side accepted");
        relayout_now(&mut rev1_session);
        let rows = rev1_session.output_rows();
        let lines = rev1_session.output_lines();
        assert_ne!(rows[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0, "rev1 ellipsis truncates");
        assert_ne!(lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
        assert_eq!(lines[0].end_char, 3, "2 kept chars + ellipsis virtual slot");
        assert_eq!(rev1_session.output_bytes(), rev0_session.output_bytes(), "rev1 parity with AIRS field 18");
        assert_eq!(rev1_session.lines_bytes(), rev0_session.lines_bytes(), "rev1 line parity with AIRS field 18");

        // Conflicting AIRS ellipsis + rev1 clip: rev1 word 121 wins -> no truncation.
        let mut root = auto_block();
        set_width(&mut root, 32.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
        rev1_words(&mut text_style);
        text_style[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = TYPED_STYLE_TEXT_OVERFLOW_CLIP;
        let mut session = build_session_with(
            vec![root, text_style],
            &[spec(-1, 0, 100), text_spec(0, 1, 101)],
            &[(0, run_advances("abcdef", &[10.0; 6]))],
            1,
            (300.0, 200.0),
        );
        let stream = side_stream_abi(&rev1_records);
        session.set_side_tables_words(&stream).expect("side accepted");
        relayout_now(&mut session);
        assert_eq!(session.output_rows()[1].flags_out & V2_ABI_FLAG_ELLIPSIS, 0);
        assert_close(session.output_rows()[1].rect_border[2], 60.0, "clip keeps full width");
    }

    #[test]
    fn rev1_vertical_align_numeric_matches_airs_and_overrides() {
        use crate::layout::side_tables::SIDE_FIELD_VERTICAL_ALIGN;
        let make = |rev1: Option<(u32, Option<f32>)>| {
            let mut root = words();
            set_display(&mut root, "block");
            set_width(&mut root, 200.0);
            set_line_height_px_test(&mut root, 20.0);
            let mut text_style = words();
            set_display(&mut text_style, "inline-block");
            set_line_height_px_test(&mut text_style, 20.0);
            let mut ib_style = words();
            set_display(&mut ib_style, "inline-block");
            set_width(&mut ib_style, 10.0);
            set_height(&mut ib_style, 20.0);
            set_line_height_px_test(&mut ib_style, 20.0);
            if let Some((unit, value)) = rev1 {
                rev1_words(&mut ib_style);
                ib_style[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = unit;
                if let Some(value) = value {
                    ib_style[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = value.to_bits();
                }
            }
            let tall_text = V2AbiTextRunInput::utf8("X")
                .with_advances(vec![10.0])
                .with_metrics(V2AbiTextMetrics {
                    ascent: 30.0,
                    descent: 5.0,
                    normal_line_height: 35.0,
                    line_ascent: Some(30.0),
                    line_box_height: Some(35.0),
                    trim_width: None,
                    x_height: Some(10.0),
                });
            build_session_with(
                vec![root, text_style, ib_style],
                &[spec(-1, 0, 100), text_spec(0, 1, 101), spec(0, 2, 102)],
                &[(0, tall_text)],
                1,
                (300.0, 200.0),
            )
        };
        let mut baseline = make(None);
        relayout_now(&mut baseline);
        let baseline_y = baseline.output_rows()[2].rect_border[1];

        let mut rev0 = make(None);
        let rev0_stream =
            side_stream_abi(&[(2, vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![1, 5.0f32.to_bits()])])]);
        rev0.set_side_tables_words(&rev0_stream).expect("side accepted");
        relayout_now(&mut rev0);
        assert_close(baseline_y - rev0.output_rows()[2].rect_border[1], 5.0, "AIRS 5px raise");

        let mut rev1 = make(Some((1, Some(5.0))));
        rev1.set_side_tables_words(&rev0_stream).expect("side accepted");
        relayout_now(&mut rev1);
        assert_close(baseline_y - rev1.output_rows()[2].rect_border[1], 5.0, "rev1 5px raise");
        assert_eq!(rev1.output_bytes(), rev0.output_bytes(), "rev1 vertical-align parity with AIRS field 20");

        // Conflicting AIRS 9px: rev1 5px wins.
        let mut conflict = make(Some((1, Some(5.0))));
        let conflict_stream =
            side_stream_abi(&[(2, vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![1, 9.0f32.to_bits()])])]);
        conflict.set_side_tables_words(&conflict_stream).expect("side accepted");
        relayout_now(&mut conflict);
        assert_close(baseline_y - conflict.output_rows()[2].rect_border[1], 5.0, "rev1 wins over AIRS 9px");

        // rev1 unit 0: AIRS 9px fallback applies.
        let mut fallback = make(Some((0, None)));
        fallback.set_side_tables_words(&conflict_stream).expect("side accepted");
        relayout_now(&mut fallback);
        assert_close(baseline_y - fallback.output_rows()[2].rect_border[1], 9.0, "rev1 unit 0 falls back to AIRS");
    }

    #[test]
    fn rev1_display_override_table_matches_airs_and_invalid_rev1_is_atomic() {
        use crate::layout::side_tables::{SIDE_DISPLAY_TABLE_ROW, SIDE_FIELD_DISPLAY_OVERRIDE};
        let make_styles = |rev1: bool| {
            let root = block(300.0, 20.0);
            let mut table = words();
            set_display(&mut table, "table");
            set_width(&mut table, 200.0);
            let mut row = words();
            set_display(&mut row, "block");
            if rev1 {
                rev1_words(&mut row);
                row[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = SIDE_DISPLAY_TABLE_ROW;
            }
            let mut cell1 = words();
            set_display(&mut cell1, "table-cell");
            set_width(&mut cell1, 100.0);
            set_height(&mut cell1, 10.0);
            let mut cell2 = words();
            set_display(&mut cell2, "table-cell");
            set_width(&mut cell2, 80.0);
            set_height(&mut cell2, 15.0);
            vec![root, table, row, cell1, cell2]
        };
        let specs = [spec(-1, 0, 20), spec(0, 1, 21), spec(1, 2, 22), spec(2, 3, 23), spec(2, 4, 24)];
        let mut rev0 = build_session(make_styles(false), &specs);
        let stream = side_stream_abi(&[(2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])])]);
        rev0.set_side_tables_words(&stream).expect("side accepted");
        relayout_now(&mut rev0);
        let mut rev1 = build_session(make_styles(true), &specs);
        relayout_now(&mut rev1);
        assert_eq!(rev1.output_bytes(), rev0.output_bytes(), "rev1 displayOverride parity with AIRS field 1");
        assert_close(rev1.output_rows()[3].rect_border[2], (100.0 * 200.0) / 180.0, "cell1 auto width");
        assert_close(rev1.output_rows()[4].rect_border[2], (80.0 * 200.0) / 180.0, "cell2 auto width");

        // Invalid rev1 style upsert rejected atomically (state hash + output preserved).
        let before_hash = rev1.state_hash();
        let before_output = rev1.output_bytes();
        let mut bad = {
            let mut styles = make_styles(true);
            styles.remove(2)
        };
        bad[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = 0;
        bad[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 1;
        let err = rev1
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(2, bad)],
                ..Default::default()
            })
            .expect_err("invalid rev1 update must fail closed");
        assert!(matches!(
            err,
            V2AbiError::StyleDecode {
                style_id: 2,
                source: TypedStyleError::InconsistentRev1 { .. }
            }
        ));
        assert_eq!(err.code(), V2_ABI_ERR_STYLE_DECODE);
        assert_eq!(rev1.state_hash(), before_hash, "rejected rev1 delta keeps state hash");
        assert_eq!(rev1.output_bytes(), before_output, "rejected rev1 delta keeps prior output");
    }

    // -----------------------------------------------------------------
    // M39 Stage 1: persistent pseudo expanded view + gen-keyed row text cache
    // -----------------------------------------------------------------

    fn assert_outputs_bit_exact(actual: &V2AbiSession, expected: &V2AbiSession, what: &str) {
        assert_eq!(actual.output_rows().len(), expected.output_rows().len(), "{what}: row count");
        assert_eq!(actual.output_lines().len(), expected.output_lines().len(), "{what}: line count");
        assert_eq!(actual.output_bytes(), expected.output_bytes(), "{what}: output bytes");
        assert_eq!(actual.lines_bytes(), expected.lines_bytes(), "{what}: line bytes");
        assert_eq!(actual.pseudo_row_bytes(), expected.pseudo_row_bytes(), "{what}: pseudo bytes");
        assert_eq!(actual.sticky_row_bytes(), expected.sticky_row_bytes(), "{what}: sticky bytes");
        assert_eq!(actual.clip_table_words(), expected.clip_table_words(), "{what}: clip words");
    }

    fn m39_pseudo_styles() -> Vec<Vec<u32>> {
        vec![
            flex_column(200.0, 100.0),
            flex_column(200.0, 60.0),
            block(100.0, 20.0),
            block(100.0, 10.0),
        ]
    }

    fn m39_pseudo_specs() -> (Vec<ColSpec>, Vec<OriginPseudoSpecs>) {
        let specs = vec![spec(-1, 0, 100), spec(0, 1, 101)];
        let mut pseudo = vec![OriginPseudoSpecs::default(); 2];
        pseudo[1] = OriginPseudoSpecs {
            before: Some(PseudoBoxSpec {
                style_id: 2,
                text_run_id: Some(0),
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            }),
            after: Some(PseudoBoxSpec {
                style_id: 3,
                text_run_id: None,
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            }),
        };
        (specs, pseudo)
    }

    #[test]
    fn m39_persistent_pseudo_view_reuses_across_relayout_and_matches_fresh_full() {
        let styles = m39_pseudo_styles();
        let (specs, pseudo) = m39_pseudo_specs();
        let h = header(2, 4, 1);

        let mut session = V2AbiSession::new();
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, run_advances("ab", &[5.0, 5.0])).unwrap();
        session.set_pseudo_specs(&pseudo).unwrap();

        let first = relayout_now(&mut session);
        assert!(!first.pseudo_view_reused);
        assert_eq!(first.text_rows_materialized, 1);
        assert_eq!(first.text_rows_reused, 0);
        assert_eq!(session.output_rows().len(), 4);
        let first_output = session.output_bytes();
        let first_lines = session.lines_bytes();
        assert_eq!(
            session.cache_stats(),
            V2AbiCacheStats {
                pseudo_view_rebuilds: 1,
                pseudo_view_reuses: 0,
                pseudo_view_column_updates: 0,
                pseudo_view_style_syncs: 1,
                text_rows_materialized: 1,
                text_rows_reused: 0,
                text_rows_memo_hits: 0,
                text_rows_memo_misses: 1,
                output_reuses: 0,
                driver_output_reuses: 0,
                output_rows_changed: 4,
            }
        );

        let second = relayout_now(&mut session);
        assert!(
            second.pseudo_view_reused,
            "consecutive relayout must reuse the persistent expanded view"
        );
        assert_eq!(second.text_rows_materialized, 0);
        assert_eq!(second.text_rows_reused, 1);
        assert_eq!(session.output_bytes(), first_output);
        assert_eq!(session.lines_bytes(), first_lines);
        let stats = session.cache_stats();
        assert_eq!(stats.pseudo_view_reuses, 1);
        assert_eq!(stats.pseudo_view_rebuilds, 1);
        assert_eq!(stats.text_rows_materialized, 1);
        assert_eq!(stats.text_rows_reused, 1);

        let mut fresh = V2AbiSession::new();
        fresh.set_tree(&h, columns_from(&specs), styles).unwrap();
        fresh.stage_text_run(0, run_advances("ab", &[5.0, 5.0])).unwrap();
        fresh.set_pseudo_specs(&pseudo).unwrap();
        let fresh_report = relayout_now(&mut fresh);
        assert_eq!(fresh_report.text_rows_materialized, 1);
        assert_eq!(fresh.cache_stats().pseudo_view_rebuilds, 1);
        assert_eq!(fresh.cache_stats().pseudo_view_reuses, 0);
        assert_outputs_bit_exact(&session, &fresh, "reused persistent pseudo view vs fresh full");
    }

    #[test]
    fn m39_persistent_pseudo_view_updates_in_place_and_matches_fresh_full() {
        let styles = m39_pseudo_styles();
        let (specs, pseudo) = m39_pseudo_specs();
        let h = header(2, 4, 1);
        let mut session = V2AbiSession::new();
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, run_advances("ab", &[5.0, 5.0])).unwrap();
        session.set_pseudo_specs(&pseudo).unwrap();
        relayout_now(&mut session);

        // 1) Text-run-only delta: expansion columns unchanged → ExpansionOnly.
        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(0, run_advances("abc", &[5.0, 5.0, 5.0]))],
                ..Default::default()
            })
            .unwrap();
        let r1 = relayout_now(&mut session);
        assert!(!r1.pseudo_view_reused);
        assert_eq!(r1.text_rows_materialized, 1);
        assert_eq!(r1.text_rows_reused, 0);
        let s1 = session.cache_stats();
        assert_eq!(s1.pseudo_view_rebuilds, 2);
        assert_eq!(s1.pseudo_view_column_updates, 0);
        assert_eq!(s1.pseudo_view_style_syncs, 1);
        let mut fresh1 = V2AbiSession::new();
        fresh1.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        fresh1
            .stage_text_run(0, run_advances("abc", &[5.0, 5.0, 5.0]))
            .unwrap();
        fresh1.set_pseudo_specs(&pseudo).unwrap();
        relayout_now(&mut fresh1);
        assert_outputs_bit_exact(&session, &fresh1, "pseudo expansion-only update vs fresh full");

        // 2) Node column patch: expansion columns change → UpdatedColumns (styles reused).
        let specs2 = [spec(-1, 0, 100), spec(0, 1, 201)];
        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_external_node_id(201)],
                ..Default::default()
            })
            .unwrap();
        let r2 = relayout_now(&mut session);
        assert!(!r2.pseudo_view_reused);
        assert_eq!(r2.text_rows_materialized, 0);
        assert_eq!(r2.text_rows_reused, 1);
        let s2 = session.cache_stats();
        assert_eq!(s2.pseudo_view_rebuilds, 3);
        assert_eq!(s2.pseudo_view_column_updates, 1);
        assert_eq!(s2.pseudo_view_style_syncs, 1);
        let mut fresh2 = V2AbiSession::new();
        fresh2.set_tree(&h, columns_from(&specs2), styles.clone()).unwrap();
        fresh2
            .stage_text_run(0, run_advances("abc", &[5.0, 5.0, 5.0]))
            .unwrap();
        fresh2.set_pseudo_specs(&pseudo).unwrap();
        relayout_now(&mut fresh2);
        assert_outputs_bit_exact(&session, &fresh2, "pseudo column update vs fresh full");

        // 3) Style upsert: styles change → SyncedStyles; pseudo text row style unchanged → reused.
        let mut styles3 = styles.clone();
        styles3[1] = flex_column(200.0, 80.0);
        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(1, flex_column(200.0, 80.0))],
                ..Default::default()
            })
            .unwrap();
        let r3 = relayout_now(&mut session);
        assert!(!r3.pseudo_view_reused);
        assert_eq!(r3.text_rows_materialized, 0);
        assert_eq!(r3.text_rows_reused, 1);
        let s3 = session.cache_stats();
        assert_eq!(s3.pseudo_view_rebuilds, 4);
        assert_eq!(s3.pseudo_view_column_updates, 1);
        assert_eq!(s3.pseudo_view_style_syncs, 2);
        let mut fresh3 = V2AbiSession::new();
        fresh3.set_tree(&h, columns_from(&specs2), styles3.clone()).unwrap();
        fresh3
            .stage_text_run(0, run_advances("abc", &[5.0, 5.0, 5.0]))
            .unwrap();
        fresh3.set_pseudo_specs(&pseudo).unwrap();
        relayout_now(&mut fresh3);
        assert_outputs_bit_exact(&session, &fresh3, "pseudo style sync vs fresh full");

        // 4) Pseudo spec change: epoch miss; styles unchanged → UpdatedColumns; style_id change rematerializes text.
        let mut pseudo2 = pseudo.clone();
        pseudo2[1].before.as_mut().unwrap().style_id = 3;
        session.set_pseudo_specs(&pseudo2).unwrap();
        let r4 = relayout_now(&mut session);
        assert!(!r4.pseudo_view_reused);
        assert_eq!(r4.text_rows_materialized, 1);
        assert_eq!(r4.text_rows_reused, 0);
        let s4 = session.cache_stats();
        assert_eq!(s4.pseudo_view_rebuilds, 5);
        assert_eq!(s4.pseudo_view_column_updates, 2);
        assert_eq!(s4.pseudo_view_style_syncs, 2);
        let mut fresh4 = V2AbiSession::new();
        fresh4.set_tree(&h, columns_from(&specs2), styles3.clone()).unwrap();
        fresh4
            .stage_text_run(0, run_advances("abc", &[5.0, 5.0, 5.0]))
            .unwrap();
        fresh4.set_pseudo_specs(&pseudo2).unwrap();
        relayout_now(&mut fresh4);
        assert_outputs_bit_exact(&session, &fresh4, "pseudo spec epoch update vs fresh full");

        // 5) Clearing pseudo specs returns to base rows and drops the cached view.
        session.clear_pseudo_specs();
        let r5 = relayout_now(&mut session);
        assert!(!r5.pseudo_view_reused);
        assert_eq!(r5.text_rows_materialized, 0);
        assert_eq!(r5.text_rows_reused, 0);
        assert_eq!(session.output_rows().len(), 2);
        let s5 = session.cache_stats();
        assert_eq!(s5.pseudo_view_rebuilds, 5, "clearing pseudo specs does not rebuild a view");
        assert_eq!(s5.pseudo_view_reuses, 0);
        let mut fresh5 = V2AbiSession::new();
        fresh5.set_tree(&h, columns_from(&specs2), styles3).unwrap();
        relayout_now(&mut fresh5);
        assert_outputs_bit_exact(&session, &fresh5, "cleared pseudo vs fresh full");
    }

    #[test]
    fn m39_gen_keyed_text_cache_reuses_skips_and_matches_fresh_full() {
        let styles = vec![
            flex_column(200.0, 100.0), // 0 root
            auto_block(),               // 1 text style A
            auto_block(),               // 2 text style B
            block(100.0, 20.0),         // 3 block
        ];
        let specs = [
            spec(-1, 0, 100),
            text_spec(0, 1, 101),
            text_spec(0, 2, 102),
            spec(0, 3, 103),
        ];
        let runs = [
            (0u32, run_advances("ab", &[10.0, 20.0])),
            (1u32, run_advances("cd", &[5.0, 5.0])),
        ];
        let make_session = |styles: &[Vec<u32>], runs: &[(u32, V2AbiTextRunInput)]| {
            let mut built = V2AbiSession::new();
            let mut h = header(4, 4, 2);
            h.viewport_w = 200.0;
            h.viewport_h = 100.0;
            let mut cols = columns_from(&specs);
            cols.text_run_id[2] = 1;
            built.set_tree(&h, cols, styles.to_vec()).unwrap();
            for (run_id, input) in runs {
                built.stage_text_run(*run_id, input.clone()).unwrap();
            }
            built
        };
        let mut session = make_session(&styles, &runs);

        let first = relayout_now(&mut session);
        assert_eq!(first.text_rows_materialized, 2);
        assert_eq!(first.text_rows_reused, 0);
        let first_output = session.output_bytes();
        let first_lines = session.lines_bytes();
        assert_eq!(session.cache_stats().text_rows_materialized, 2);
        assert_eq!(session.cache_stats().text_rows_reused, 0);

        let second = relayout_now(&mut session);
        assert_eq!(second.text_rows_materialized, 0);
        assert_eq!(second.text_rows_reused, 2);
        assert_eq!(session.output_bytes(), first_output);
        assert_eq!(session.lines_bytes(), first_lines);
        assert_eq!(session.cache_stats().text_rows_materialized, 2);
        assert_eq!(session.cache_stats().text_rows_reused, 2);

        let mut fresh = make_session(&styles, &runs);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "cached text reuse vs fresh full");

        // Text run 1 changes → only row 2 rematerializes; row 1 stays cached.
        let updated_run = run_advances("cde", &[5.0, 5.0, 5.0]);
        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(1, updated_run.clone())],
                ..Default::default()
            })
            .unwrap();
        let third = relayout_now(&mut session);
        assert_eq!(third.text_rows_materialized, 1);
        assert_eq!(third.text_rows_reused, 1);
        assert_eq!(session.cache_stats().text_rows_materialized, 3);
        assert_eq!(session.cache_stats().text_rows_reused, 3);
        let mut runs_after = runs.clone();
        runs_after[1].1 = updated_run;
        let mut fresh2 = make_session(&styles, &runs_after);
        relayout_now(&mut fresh2);
        assert_outputs_bit_exact(&session, &fresh2, "text run update vs fresh full");

        // Style 2 changes → only row 2 rematerializes; row 1 reused.
        let style2 = block(150.0, 35.0);
        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(2, style2.clone())],
                ..Default::default()
            })
            .unwrap();
        let fourth = relayout_now(&mut session);
        assert_eq!(fourth.text_rows_materialized, 1);
        assert_eq!(fourth.text_rows_reused, 1);
        let mut styles_after = styles.clone();
        styles_after[2] = style2;
        let mut fresh3 = make_session(&styles_after, &runs_after);
        relayout_now(&mut fresh3);
        assert_outputs_bit_exact(&session, &fresh3, "style upsert text cache vs fresh full");

        // root_font_size change invalidates all text cache keys.
        let mut h2 = current_header(&session);
        h2.root_font_size = 20.0;
        let fifth = session.relayout(&h2, &[]).unwrap();
        assert_eq!(fifth.text_rows_materialized, 2);
        assert_eq!(fifth.text_rows_reused, 0);
        let mut fresh4 = make_session(&styles_after, &runs_after);
        let mut h_fresh = current_header(&fresh4);
        h_fresh.root_font_size = 20.0;
        fresh4.relayout(&h_fresh, &[]).unwrap();
        assert_eq!(session.output_bytes(), fresh4.output_bytes());
        assert_outputs_bit_exact(&session, &fresh4, "root_font_size invalidation vs fresh full");
        let mut h_back = current_header(&session);
        h_back.root_font_size = 16.0;
        let back = session.relayout(&h_back, &[]).unwrap();
        assert_eq!(back.text_rows_materialized, 0, "root_font_size 16 rows served from measure memo");
        assert_eq!(back.text_rows_reused, 0, "row keys changed from root_font_size 20");
        assert_eq!(back.text_rows_memo_hits, 2);
        assert_eq!(back.text_rows_memo_misses, 0);

        // Side-table change invalidates all text cache keys.
        let side = side_stream_abi(&[(
            2,
            vec![(
                crate::layout::side_tables::SIDE_FIELD_VERTICAL_ALIGN,
                vec![crate::layout::side_tables::SIDE_UNIT_PX, 5.0f32.to_bits()],
            )],
        )]);
        session.set_side_tables_words(&side).unwrap();
        let sixth = relayout_now(&mut session);
        assert_eq!(sixth.text_rows_materialized, 2);
        assert_eq!(sixth.text_rows_reused, 0);
        let mut fresh5 = make_session(&styles_after, &runs_after);
        fresh5.set_side_tables_words(&side).unwrap();
        relayout_now(&mut fresh5);
        assert_outputs_bit_exact(&session, &fresh5, "side table invalidation vs fresh full");

        // FontAsset registration bumps font_asset_gen: cache invalidated, explicit-advance output unchanged.
        let asset = synthetic_asset(
            vec![u32::from('a')],
            vec![10.0],
            Vec::new(),
            12.0,
            4.0,
            0.0,
        );
        session.register_font_chain(7, vec![asset]).unwrap();
        let seventh = relayout_now(&mut session);
        assert_eq!(seventh.text_rows_materialized, 2);
        assert_eq!(seventh.text_rows_reused, 0);
        assert_eq!(
            session.output_bytes(),
            fresh5.output_bytes(),
            "font asset registration only invalidates cache, not explicit-advance output"
        );

        // HAS_TEXT flag toggle clears the row cache entry and rematerializes on restore.
        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(102).with_flags(0)],
                ..Default::default()
            })
            .unwrap();
        let eighth = relayout_now(&mut session);
        assert_eq!(eighth.text_rows_materialized, 0);
        assert_eq!(eighth.text_rows_reused, 1, "row 1 reused; row 2 cleared as non-text");
        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(102)
                    .with_flags(V2NodeFlags::HAS_TEXT)],
                ..Default::default()
            })
            .unwrap();
        let ninth = relayout_now(&mut session);
        assert_eq!(ninth.text_rows_materialized, 0);
        assert_eq!(ninth.text_rows_memo_hits, 1, "row 2 served from measure memo");
        assert_eq!(ninth.text_rows_memo_misses, 0);
        assert_eq!(ninth.text_rows_reused, 1, "row 1 reused; row 2 restored via memo");
        let mut fresh6 = make_session(&styles_after, &runs_after);
        fresh6.set_side_tables_words(&side).unwrap();
        relayout_now(&mut fresh6);
        assert_outputs_bit_exact(&session, &fresh6, "HAS_TEXT toggle roundtrip vs fresh full");

        // Failed relayout leaves state hash, cache stats and previous output untouched.
        session.remove_text_run(1);
        let state_before = session.state_hash();
        let stats_before = session.cache_stats();
        let output_before = session.output_bytes();
        let header_now = current_header(&session);
        let err = session.relayout(&header_now, &[]).unwrap_err();
        assert_eq!(err, V2AbiError::TextRunMissing { run_id: 1 });
        assert_eq!(session.state_hash(), state_before);
        assert_eq!(session.cache_stats(), stats_before);
        assert_eq!(session.output_bytes(), output_before);
    }

    #[test]
    fn m39_font_asset_text_cache_reuses_and_matches_fresh_full() {
        let asset = synthetic_asset(
            vec![u32::from('a'), u32::from('b')],
            vec![40.0, 20.0],
            vec![KernEntry {
                left: u32::from('a'),
                right: u32::from('b'),
                value: -4.0,
            }],
            12.0,
            4.0,
            0.0,
        );
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut h = header(2, 2, 1);
        h.viewport_w = 200.0;
        h.viewport_h = 100.0;
        h.font_asset_id = 7;
        h.root_font_size = 16.0;

        let mut session = V2AbiSession::new();
        session.register_font_chain(7, vec![asset.clone()]).unwrap();
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, V2AbiTextRunInput::utf8("ab")).unwrap();

        let first = relayout_now(&mut session);
        assert_eq!(first.text_rows_materialized, 1);
        assert_eq!(first.text_rows_reused, 0);
        assert_close(session.output_lines()[0].w, 56.0, "kerned advance width");
        let first_output = session.output_bytes();

        let second = relayout_now(&mut session);
        assert_eq!(second.text_rows_materialized, 0);
        assert_eq!(second.text_rows_reused, 1);
        assert_eq!(session.output_bytes(), first_output);

        let mut fresh = V2AbiSession::new();
        fresh.register_font_chain(7, vec![asset.clone()]).unwrap();
        fresh.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        fresh.stage_text_run(0, V2AbiTextRunInput::utf8("ab")).unwrap();
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "font asset cached text vs fresh full");

        // Text update: derived shaping changes; row rematerializes and matches fresh full.
        let updated = V2AbiTextRunInput::utf8("ba")
            .with_font_size_px(32.0)
            .with_apply_kerning(false);
        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(0, updated.clone())],
                ..Default::default()
            })
            .unwrap();
        let third = relayout_now(&mut session);
        assert_eq!(third.text_rows_materialized, 1);
        assert_eq!(third.text_rows_reused, 0);
        let mut fresh2 = V2AbiSession::new();
        fresh2.register_font_chain(7, vec![asset.clone()]).unwrap();
        fresh2.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        fresh2.stage_text_run(0, updated.clone()).unwrap();
        relayout_now(&mut fresh2);
        assert_outputs_bit_exact(&session, &fresh2, "font asset text update vs fresh full");

        // Header font_asset_id switch invalidates the row cache and matches fresh full.
        session.register_font_chain(8, vec![asset.clone()]).unwrap();
        let mut h8 = current_header(&session);
        h8.font_asset_id = 8;
        let fourth = session.relayout(&h8, &[]).unwrap();
        assert_eq!(fourth.text_rows_materialized, 1);
        assert_eq!(fourth.text_rows_reused, 0);
        let mut fresh3 = V2AbiSession::new();
        fresh3.register_font_chain(8, vec![asset]).unwrap();
        fresh3.set_tree(&h8, columns_from(&specs), styles).unwrap();
        fresh3.stage_text_run(0, updated).unwrap();
        relayout_now(&mut fresh3);
        assert_outputs_bit_exact(&session, &fresh3, "font asset id switch vs fresh full");
    }

    fn fresh_oracle_from_state(session: &V2AbiSession) -> V2AbiSession {
        let mut fresh = V2AbiSession::new();
        fresh.font_assets = session.font_assets.clone();
        fresh.text_runs = session.text_runs.clone();
        fresh.text_run_gens = session.text_run_gens.clone();
        fresh.font_asset_gen = session.font_asset_gen;
        fresh.side_tables = session.side_tables.clone();
        fresh.side_tables_gen = session.side_tables_gen;
        fresh.clip_shapes = session.clip_shapes.clone();
        let styles: Vec<Vec<u32>> = (0..session.style_count())
            .map(|style_id| {
                session
                    .session
                    .style_raw_words(style_id as u32)
                    .map(|words| words.to_vec())
                    .unwrap_or_default()
            })
            .collect();
        let h = current_header(session);
        fresh
            .set_tree(&h, session.session.columns().clone(), styles)
            .expect("oracle set_tree");
        if !session.pseudo_specs.is_empty() {
            fresh
                .set_pseudo_specs(&session.pseudo_specs)
                .expect("oracle pseudo specs");
        }
        fresh
    }

    #[test]
    fn m39_pseudo_and_text_cache_sequence_matches_fresh_oracle_every_step() {
        let styles = m39_pseudo_styles();
        let (specs, pseudo) = m39_pseudo_specs();
        let h = header(2, 4, 1);
        let mut session = V2AbiSession::new();
        session.set_tree(&h, columns_from(&specs), styles).unwrap();
        session.stage_text_run(0, run_advances("ab", &[5.0, 5.0])).unwrap();
        session.set_pseudo_specs(&pseudo).unwrap();

        let check = |session: &mut V2AbiSession, what: &str| {
            relayout_now(session);
            let mut fresh = fresh_oracle_from_state(session);
            relayout_now(&mut fresh);
            assert_outputs_bit_exact(session, &fresh, what);
        };

        check(&mut session, "step 0 initial");

        session
            .apply_delta(V2AbiDelta {
                text_run_updates: vec![(0, run_advances("abcd", &[5.0, 5.0, 5.0, 5.0]))],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 1 text run update");

        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_external_node_id(201)],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 2 external id patch");

        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(1, flex_column(200.0, 70.0))],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 3 style upsert");

        let mut pseudo2 = pseudo.clone();
        pseudo2[1].before.as_mut().unwrap().style_id = 3;
        pseudo2[0].before = Some(PseudoBoxSpec {
            style_id: 2,
            text_run_id: None,
            display_none: false,
            flags_extra: 0,
            intrinsic_w: 30.0,
            intrinsic_h: 10.0,
        });
        session.set_pseudo_specs(&pseudo2).unwrap();
        check(&mut session, "step 4 pseudo specs change");

        session
            .apply_delta(V2AbiDelta {
                append_rows: vec![V2NewRow::child(1, 301)
                    .with_style_id(1)
                    .with_flags(V2NodeFlags::HAS_TEXT)
                    .with_text_run_id(1)],
                text_run_count: Some(2),
                text_run_updates: vec![(1, run_advances("xy", &[4.0, 4.0]))],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 5 append text row");

        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_external(301)
                    .with_flags(V2NodeFlags::DISPLAY_NONE | V2NodeFlags::HAS_TEXT)],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 6 display none patch");

        session
            .apply_delta(V2AbiDelta {
                remove_rows: vec![V2RowSelector::External(301)],
                ..Default::default()
            })
            .unwrap();
        check(&mut session, "step 7 remove appended row");

        session.clear_pseudo_specs();
        check(&mut session, "step 8 clear pseudo specs");

        session.set_pseudo_specs(&pseudo).unwrap();
        check(&mut session, "step 9 re-enable pseudo specs");

        // A no-mutation relayout must reuse both the persistent pseudo view and text cache.
        let extra = relayout_now(&mut session);
        assert!(extra.pseudo_view_reused, "no-mutation relayout reuses persistent pseudo view");
        assert_eq!(extra.text_rows_materialized, 0);
        assert!(extra.text_rows_reused > 0);
        let mut fresh_extra = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh_extra);
        assert_outputs_bit_exact(&session, &fresh_extra, "step 10 no-mutation reuse");

        assert!(
            session.cache_stats().text_rows_reused > 0,
            "sequence must exercise text cache reuse: {:?}",
            session.cache_stats()
        );
        assert!(
            session.cache_stats().pseudo_view_reuses > 0,
            "sequence must exercise persistent pseudo view reuse: {:?}",
            session.cache_stats()
        );
    }

    // -----------------------------------------------------------------
    // M69 Stage 3: output reuse across relayout + measure memo budgets/LRU
    // -----------------------------------------------------------------

    #[test]
    fn m69_output_reuse_full_noop_skips_driver_and_is_bit_exact() {
        let styles = vec![
            flex_column(200.0, 120.0),
            auto_block(),
            block(50.0, 20.0),
        ];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session_with(
            styles.clone(),
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 120.0),
        );

        let caps = session.capabilities();
        assert_eq!(caps.abi_version, 2);
        assert_eq!(
            caps.feature_bits,
            V2_ABI_CAP_OUTPUT_REUSE
                | V2_ABI_CAP_OUTPUT_CHANGED_ROWS
                | V2_ABI_CAP_DRIVER_OUTPUT_REUSE
                | V2_ABI_CAP_MEASURE_MEMO
                | V2_ABI_CAP_MEMO_BUDGETS
        );
        assert_eq!(caps.output_stride_bytes, 136);
        assert_eq!(caps.line_stride_bytes, 40);
        assert_eq!(caps.measure_memo_max_entries, 4096);
        assert_eq!(caps.measure_memo_max_bytes, 2 * 1024 * 1024);
        assert_eq!(session.measure_memo_stats().entries, 0);
        assert_eq!(session.measure_memo_stats().bytes, 0);

        let first = relayout_now(&mut session);
        assert!(first.full);
        assert!(!first.output_reused);
        assert!(!first.driver_output_reused);
        assert_eq!(first.output_changed_row_count, 3);
        assert_eq!(first.output_reused_row_count, 0);
        assert_eq!(first.text_rows_materialized, 1);
        assert_eq!(first.text_rows_memo_misses, 1);
        assert_eq!(first.text_rows_memo_hits, 0);
        assert_eq!(session.changed_output_rows(), &[0, 1, 2]);
        assert_eq!(session.output_row_gen(), &[1, 1, 1]);
        assert_eq!(session.driver.layout_run_count(), 1);
        let bytes = session.output_bytes();
        let line_bytes = session.lines_bytes();
        let sticky_bytes = session.sticky_row_bytes().to_vec();
        let pseudo_bytes = session.pseudo_row_bytes().to_vec();
        let clip_words = session.clip_table_words().to_vec();

        // Second identical relayout: whole-output reuse, driver untouched, rows byte-identical.
        let second = relayout_now(&mut session);
        assert!(!second.full);
        assert!(second.output_reused);
        assert!(!second.driver_output_reused);
        assert_eq!(second.output_changed_row_count, 0);
        assert_eq!(second.output_reused_row_count, 3);
        assert_eq!(second.touched_row_count, 0);
        assert_eq!(second.bumped_row_count, 0);
        assert_eq!(second.text_rows_materialized, 0);
        assert_eq!(second.text_rows_reused, 1);
        assert_eq!(second.text_rows_memo_hits, 0);
        assert_eq!(session.driver.layout_run_count(), 1, "full reuse must not run driver");
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.output_row_gen(), &[1, 1, 1]);
        assert_eq!(session.output_bytes(), bytes);
        assert_eq!(session.lines_bytes(), line_bytes);
        assert_eq!(session.sticky_row_bytes(), sticky_bytes.as_slice());
        assert_eq!(session.pseudo_row_bytes(), pseudo_bytes.as_slice());
        assert_eq!(session.clip_table_words(), clip_words.as_slice());
        let stats = session.cache_stats();
        assert_eq!(stats.output_reuses, 1);
        assert_eq!(stats.driver_output_reuses, 0);
        assert_eq!(stats.output_rows_changed, 3);

        // Fresh full oracle is bit-exact with the reused output.
        let mut fresh = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "full output reuse vs fresh full");
    }

    #[test]
    fn m69_output_changed_rows_are_separate_from_layout_dirty() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0), block(100.0, 30.0)];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        let mut session = build_session(styles.clone(), &specs);

        let first = relayout_now(&mut session);
        assert_eq!(first.touched_row_count, 3);
        assert_eq!(first.output_changed_row_count, 3);
        assert_eq!(session.touched_rows(), &[0, 1, 2]);
        assert_eq!(session.changed_output_rows(), &[0, 1, 2]);
        assert_eq!(session.output_row_gen(), &[1, 1, 1]);
        assert_eq!(session.driver.layout_run_count(), 1);

        // Style delta changes row 1 height (40 -> 60): touched input rows = [1], but row 2's
        // output position also shifts, so actual output-changed rows are [1, 2].
        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(1, block(100.0, 60.0))],
                ..Default::default()
            })
            .expect("style delta");
        assert!(!session.has_output());
        let second = relayout_now(&mut session);
        assert!(!second.full, "incremental style delta must reuse engine cache");
        assert!(!second.output_reused);
        assert!(!second.driver_output_reused, "apply_delta clears reuse caches");
        assert_eq!(second.touched_row_count, 1);
        assert_eq!(second.bumped_row_count, 1);
        assert_eq!(session.touched_rows(), &[1]);
        assert_eq!(session.changed_output_rows(), &[1, 2]);
        assert_eq!(session.output_row_gen(), &[1, 2, 2]);
        assert_eq!(session.row_output_gen(), &[1, 2, 1], "input/gen bookkeeping stays touched-based");
        assert_eq!(second.output_changed_row_count, 2);
        assert_eq!(second.output_reused_row_count, 1);
        assert_eq!(session.driver.layout_run_count(), 2);
        let stats = session.cache_stats();
        assert_eq!(stats.output_rows_changed, 5);
        assert_eq!(stats.output_reuses, 0);

        let mut fresh_styles = styles.clone();
        fresh_styles[1] = block(100.0, 60.0);
        let mut fresh = build_session(fresh_styles, &specs);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "style delta output rows vs fresh full");

        // No-op relayout after the delta: full reuse again; changed rows empty, gens retained.
        let third = relayout_now(&mut session);
        assert!(third.output_reused);
        assert_eq!(third.output_changed_row_count, 0);
        assert_eq!(third.output_reused_row_count, 3);
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.output_row_gen(), &[1, 2, 2]);
        assert_eq!(session.driver.layout_run_count(), 2);
        assert_eq!(session.cache_stats().output_reuses, 1);

        // Explicit dirty rows are layout-dirty input bookkeeping only: output bytes unchanged.
        let before_bytes = session.output_bytes();
        let before_output_gen = session.output_row_gen().to_vec();
        let mut h = current_header(&session);
        h.node_count = session.node_count() as u32;
        let dirty = session.relayout(&h, &[1]).expect("explicit dirty relayout");
        assert!(dirty.output_reused);
        assert_eq!(dirty.touched_row_count, 1);
        assert_eq!(dirty.bumped_row_count, 1);
        assert_eq!(dirty.output_changed_row_count, 0);
        assert_eq!(session.touched_rows(), &[1]);
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.row_output_gen(), &[1, 3, 1]);
        assert_eq!(session.output_row_gen(), before_output_gen.as_slice());
        assert_eq!(session.output_bytes(), before_bytes);
        assert_eq!(session.driver.layout_run_count(), 2);
    }

    #[test]
    fn m69_scroll_only_reuses_driver_output_and_updates_sticky_without_reflow() {
        let mut sticky_style = block(100.0, 30.0);
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_TOP_UNIT,
            TYPED_STYLE_WORD_TOP_VALUE,
            10.0,
        );
        set_px(
            &mut sticky_style,
            TYPED_STYLE_WORD_LEFT_UNIT,
            TYPED_STYLE_WORD_LEFT_VALUE,
            4.0,
        );
        let styles = vec![bfc_block(200.0, 100.0), sticky_style];
        let specs = [
            spec(-1, 0, 100),
            ColSpec {
                parent: 0,
                style_id: 1,
                external: 101,
                flags: V2NodeFlags::STICKY,
            },
        ];
        let mut session = build_session(styles, &specs);

        let first = session
            .relayout_viewport(&[], 400.0, 300.0, 12.5, -7.0, 2.0)
            .expect("initial sticky relayout");
        assert!(first.full);
        assert!(!first.driver_output_reused);
        assert_eq!(first.output_changed_row_count, 2);
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.output_rows()[1].rect_margin, [16.5, 3.0, 100.0, 30.0]);
        let first_root_bytes = session.output_rows()[0].to_le_bytes();
        let first_sticky_bytes = session.sticky_row_bytes().to_vec();
        let before_reuse = session.cache_stats();

        // Scroll-only change: driver layout evaluation is reused; sticky margin/table updates.
        let scroll_only = session
            .relayout_viewport(&[], 400.0, 300.0, -3.0, 22.0, 2.0)
            .expect("scroll-only relayout");
        assert!(!scroll_only.full);
        assert!(!scroll_only.output_reused);
        assert!(scroll_only.driver_output_reused);
        assert_eq!(scroll_only.touched_row_count, 0);
        assert_eq!(scroll_only.output_changed_row_count, 1);
        assert_eq!(scroll_only.output_reused_row_count, 1);
        assert_eq!(session.driver.layout_run_count(), 1, "scroll-only must not reflow");
        assert_eq!(
            session.output_rows()[0].to_le_bytes(),
            first_root_bytes,
            "untouched non-sticky row stays byte-identical"
        );
        assert_eq!(session.output_rows()[1].rect_border, [0.0, 0.0, 100.0, 30.0]);
        assert_eq!(session.output_rows()[1].rect_margin, [1.0, 32.0, 100.0, 30.0]);
        assert_ne!(session.sticky_row_bytes(), first_sticky_bytes.as_slice());
        assert_eq!(session.changed_output_rows(), &[1]);
        assert_eq!(session.output_row_gen(), &[1, 2]);
        assert_eq!(session.last_scroll(), Some((-3.0, 22.0)));
        assert_eq!(
            session.cache_stats().driver_output_reuses,
            before_reuse.driver_output_reuses + 1
        );
        assert_eq!(session.cache_stats().output_rows_changed, 3);
        let mut fresh = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "scroll-only sticky update vs fresh full");
        let scroll_bytes = session.output_bytes();
        let scroll_lines = session.lines_bytes();
        let scroll_sticky_bytes = session.sticky_row_bytes().to_vec();

        // Same scroll again: full output reuse; driver still not run.
        let again = session
            .relayout_viewport(&[], 400.0, 300.0, -3.0, 22.0, 2.0)
            .expect("repeat scroll relayout");
        assert!(again.output_reused);
        assert!(!again.driver_output_reused);
        assert_eq!(again.output_changed_row_count, 0);
        assert_eq!(again.output_reused_row_count, 2);
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.output_bytes(), scroll_bytes);
        assert_eq!(session.lines_bytes(), scroll_lines);
        assert_eq!(session.sticky_row_bytes(), scroll_sticky_bytes.as_slice());
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.output_row_gen(), &[1, 2]);
        assert_eq!(session.cache_stats().output_reuses, 1);

        // DPR-only change is also output-side: driver reused, output rows unchanged bytes.
        let dpr_only = session
            .relayout_viewport(&[], 400.0, 300.0, -3.0, 22.0, 1.5)
            .expect("dpr-only relayout");
        assert!(!dpr_only.output_reused);
        assert!(dpr_only.driver_output_reused);
        assert_eq!(dpr_only.output_changed_row_count, 0);
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.last_dpr(), 1.5);
        assert_eq!(session.output_bytes(), scroll_bytes);
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.output_row_gen(), &[1, 2]);
        assert_eq!(session.cache_stats().driver_output_reuses, 2);

        // Viewport change invalidates driver reuse and actually runs the layout driver.
        let viewport = session
            .relayout_viewport(&[], 420.0, 300.0, -3.0, 22.0, 1.5)
            .expect("viewport relayout");
        assert!(!viewport.driver_output_reused, "viewport change must rerun driver");
        assert!(!viewport.output_reused);
        assert_eq!(session.driver.layout_run_count(), 2);
        let mut fresh2 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh2);
        assert_outputs_bit_exact(&session, &fresh2, "viewport relayout vs fresh full");
    }

    #[test]
    fn m69_clip_shape_change_reuses_driver_output_without_reflow() {
        let mut child_circle = block(40.0, 40.0);
        child_circle[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 1;
        let mut child_inset = block(40.0, 40.0);
        child_inset[TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 2;
        let styles = vec![block(200.0, 200.0), child_circle, child_inset];
        let specs = [spec(-1, 0, 100), spec(0, 1, 101), spec(0, 2, 102)];
        let circle25 = SymbolicClipShape::Circle {
            radius: ShapeRadius::Length(ShapeLength::Px(25.0)),
            position: ShapePosition::center(),
        };
        let inset = SymbolicClipShape::Inset {
            top: ShapeLength::Px(5.0),
            right: ShapeLength::Px(5.0),
            bottom: ShapeLength::Px(5.0),
            left: ShapeLength::Px(5.0),
            round: None,
        };
        let shapes = vec![circle25, inset];
        let mut session = build_session(styles.clone(), &specs);
        session.set_clip_shapes(&shapes).unwrap();

        let first = relayout_now(&mut session);
        assert!(first.full);
        assert_eq!(first.output_changed_row_count, 3);
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.output_rows()[1].clip_resolved, 0);
        assert_eq!(session.output_rows()[2].clip_resolved, 1);
        let clip_words_v1 = session.clip_table_words().to_vec();
        let row0_v1 = session.output_rows()[0].to_le_bytes();

        // Circle geometry change only: clip table changes for row 1; driver layout is reused.
        let circle30 = SymbolicClipShape::Circle {
            radius: ShapeRadius::Length(ShapeLength::Px(30.0)),
            position: ShapePosition::center(),
        };
        session.set_clip_shape(1, circle30.clone()).unwrap();
        let second = relayout_now(&mut session);
        assert!(!second.output_reused);
        assert!(second.driver_output_reused);
        assert_eq!(second.output_changed_row_count, 1);
        assert_eq!(second.output_reused_row_count, 2);
        assert_eq!(session.driver.layout_run_count(), 1, "clip change must not reflow");
        assert_eq!(session.output_rows()[1].clip_resolved, 0);
        assert_eq!(session.output_rows()[2].clip_resolved, 1);
        assert_eq!(session.changed_output_rows(), &[1]);
        assert_eq!(session.output_row_gen(), &[1, 2, 1]);
        assert_eq!(session.output_rows()[0].to_le_bytes(), row0_v1);
        let clip_words_v2 = session.clip_table_words().to_vec();
        assert_ne!(clip_words_v2, clip_words_v1);
        let mut fresh = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "clip shape change vs fresh full");

        // Setting the identical clip shape table again does not bump the epoch: full reuse.
        let shapes_v2 = vec![circle30, shapes[1].clone()];
        session.set_clip_shapes(&shapes_v2).unwrap();
        let third = relayout_now(&mut session);
        assert!(third.output_reused);
        assert!(!third.driver_output_reused);
        assert_eq!(third.output_changed_row_count, 0);
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.clip_table_words(), clip_words_v2.as_slice());
        assert_eq!(session.output_row_gen(), &[1, 2, 1]);
    }

    #[test]
    fn m69_measure_memo_hits_for_shared_keys_and_budget_lru_eviction() {
        // --- Part 1: two rows sharing one measurement key -> one materialize, one memo hit ---
        let styles = vec![flex_column(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101), text_spec(0, 1, 102)];
        let mut shared = build_session_with(
            styles.clone(),
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 100.0),
        );
        let first = relayout_now(&mut shared);
        assert_eq!(first.text_rows_materialized, 1);
        assert_eq!(first.text_rows_memo_hits, 1);
        assert_eq!(first.text_rows_memo_misses, 1);
        assert_eq!(first.text_rows_reused, 0);
        let memo = shared.measure_memo_stats();
        assert_eq!(memo.entries, 1);
        assert_eq!(memo.hits, 1);
        assert_eq!(memo.misses, 1);
        assert_eq!(memo.inserts, 1);
        assert_eq!(memo.evictions, 0);
        // 96 B fixed overhead + "ab" (2 B) + 2 advances * 4 B.
        assert_eq!(memo.bytes, 96 + 2 + 8);
        assert_eq!(memo.max_entries, 4096);
        assert_eq!(memo.max_bytes, 2 * 1024 * 1024);
        assert_eq!(shared.changed_output_rows(), &[0, 1, 2]);
        let second = relayout_now(&mut shared);
        assert!(second.output_reused);
        assert_eq!(second.text_rows_materialized, 0);
        assert_eq!(second.text_rows_memo_hits, 0);
        assert_eq!(second.text_rows_reused, 2);
        assert_eq!(shared.measure_memo_stats().entries, 1);
        let mut fresh = fresh_oracle_from_state(&shared);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&shared, &fresh, "shared-key memo hit vs fresh full");

        // --- Part 2: bounded LRU over root_font_size keys (entries budget) ---
        let styles = vec![bfc_block(200.0, 100.0), auto_block()];
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("ab", &[10.0, 20.0]))],
            1,
            (200.0, 100.0),
        );
        session.set_measure_memo_budget(2, 1024 * 1024);
        let caps = session.capabilities();
        assert_eq!(caps.measure_memo_max_entries, 2);
        assert_eq!(caps.measure_memo_max_bytes, 1024 * 1024);
        assert_eq!(session.measure_memo_stats().max_entries, 2);

        let mut h16 = current_header(&session);
        h16.root_font_size = 16.0;
        let a1 = session.relayout(&h16, &[]).unwrap();
        assert_eq!(a1.text_rows_materialized, 1);
        assert_eq!(a1.text_rows_memo_misses, 1);
        assert_eq!(a1.text_rows_memo_hits, 0);
        let mut h20 = h16;
        h20.root_font_size = 20.0;
        let b1 = session.relayout(&h20, &[]).unwrap();
        assert_eq!(b1.text_rows_materialized, 1);
        assert_eq!(b1.text_rows_memo_misses, 1);
        assert_eq!(b1.text_rows_memo_hits, 0);
        assert_eq!(session.measure_memo_stats().entries, 2);
        assert_eq!(session.measure_memo_stats().evictions, 0);

        // Back to 16: key A is still in the 2-entry memo -> hit, nothing materialized.
        let a2 = session.relayout(&h16, &[]).unwrap();
        assert_eq!(a2.text_rows_materialized, 0);
        assert_eq!(a2.text_rows_reused, 0);
        assert_eq!(a2.text_rows_memo_hits, 1);
        assert_eq!(a2.text_rows_memo_misses, 0);
        let memo = session.measure_memo_stats();
        assert_eq!(memo.entries, 2);
        assert_eq!(memo.hits, 1);
        assert_eq!(memo.misses, 2);
        assert_eq!(memo.evictions, 0);
        assert_eq!(memo.inserts, 2);
        assert!(memo.bytes <= memo.max_bytes);
        let mut fresh16 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh16);
        assert_outputs_bit_exact(&session, &fresh16, "memo LRU hit vs fresh full");

        // Shrink entries budget to 1: deterministic LRU eviction of the least-recently-used key
        // (B, inserted before A's hit), keeping the freshly-hit A.
        session.set_measure_memo_budget(1, 1024 * 1024);
        let memo = session.measure_memo_stats();
        assert_eq!(memo.entries, 1);
        assert_eq!(memo.evictions, 1);
        assert_eq!(memo.bytes, 96 + 2 + 8);
        let capped = session.capabilities();
        assert_eq!(capped.measure_memo_max_entries, 1);

        // 20 -> 16 -> 20 all miss now (1-entry budget evicts the other key each time).
        let b2 = session.relayout(&h20, &[]).unwrap();
        assert_eq!(b2.text_rows_materialized, 1);
        assert_eq!(b2.text_rows_memo_misses, 1);
        assert_eq!(b2.text_rows_memo_hits, 0);
        let a3 = session.relayout(&h16, &[]).unwrap();
        assert_eq!(a3.text_rows_materialized, 1);
        assert_eq!(a3.text_rows_memo_hits, 0);
        let memo = session.measure_memo_stats();
        assert_eq!(memo.hits, 1, "evicted key must not hit memo");
        assert_eq!(memo.misses, 4);
        assert_eq!(memo.evictions, 3);
        assert_eq!(memo.inserts, 4);
        assert_eq!(memo.entries, 1);
        assert!(memo.bytes <= memo.max_bytes);

        // Byte budget tighter than one entry: inserts are refused, existing entries evicted.
        session.set_measure_memo_budget(10, 50);
        let memo = session.measure_memo_stats();
        assert_eq!(memo.entries, 0);
        assert_eq!(memo.bytes, 0);
        let evictions_before = memo.evictions;
        let b3 = session.relayout(&h20, &[]).unwrap();
        assert_eq!(b3.text_rows_materialized, 1, "oversized memo entry still materializes output");
        let memo = session.measure_memo_stats();
        assert_eq!(memo.entries, 0);
        assert_eq!(memo.bytes, 0);
        assert_eq!(memo.inserts, 4, "rejected oversized insert must not count as insert");
        assert_eq!(memo.evictions, evictions_before);
        assert_eq!(session.capabilities().measure_memo_max_bytes, 50);
        let mut fresh20 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh20);
        assert_outputs_bit_exact(&session, &fresh20, "zero-budget memo vs fresh full");
    }

    #[test]
    fn m69_output_reuse_with_pseudo_rows_reports_output_row_counts() {
        let styles = m39_pseudo_styles();
        let (specs, pseudo) = m39_pseudo_specs();
        let h = header(2, 4, 1);
        let mut session = V2AbiSession::new();
        session.set_tree(&h, columns_from(&specs), styles.clone()).unwrap();
        session.stage_text_run(0, run_advances("ab", &[5.0, 5.0])).unwrap();
        session.set_pseudo_specs(&pseudo).unwrap();

        let first = relayout_now(&mut session);
        assert!(first.full);
        assert_eq!(session.output_rows().len(), 4);
        assert_eq!(first.output_changed_row_count, 4);
        assert_eq!(first.output_reused_row_count, 0);
        assert_eq!(session.changed_output_rows(), &[0, 1, 2, 3]);
        assert_eq!(session.output_row_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.driver.layout_run_count(), 1);
        let output_bytes = session.output_bytes();
        let pseudo_bytes = session.pseudo_row_bytes().to_vec();

        let second = relayout_now(&mut session);
        assert!(second.output_reused);
        assert!(second.pseudo_view_reused);
        assert_eq!(second.output_changed_row_count, 0);
        assert_eq!(second.output_reused_row_count, 4, "counts output rows including pseudo rows");
        assert_eq!(session.driver.layout_run_count(), 1);
        assert_eq!(session.changed_output_rows(), &[] as &[u32]);
        assert_eq!(session.output_row_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.output_bytes(), output_bytes);
        assert_eq!(session.pseudo_row_bytes(), pseudo_bytes.as_slice());

        let mut fresh = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh);
        assert_outputs_bit_exact(&session, &fresh, "pseudo output reuse vs fresh full");
    }

    // -----------------------------------------------------------------
    // M126: deterministic fuzz / property parity for delta + reuse paths
    // -----------------------------------------------------------------

    struct M126Rng {
        state: u64,
    }

    impl M126Rng {
        fn new(seed: u64) -> Self {
            Self {
                state: (seed ^ 0x9E37_79B9_7F4A_7C15).max(1),
            }
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.state;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.state = x;
            x
        }

        fn below(&mut self, bound: u32) -> u32 {
            if bound <= 1 {
                0
            } else {
                (self.next_u64() % u64::from(bound)) as u32
            }
        }

        fn chance(&mut self, numerator: u32, denominator: u32) -> bool {
            self.below(denominator) < numerator
        }
    }

    /// M126：非二进制精确的小数 px 取值域，覆盖相对缓存往返 `fl(fl(abs-o)+o) != abs` 的舍入边界。
    const M126_FRACTIONAL_PX: [f32; 8] = [0.1, 0.3, 0.7, 1.1, 4.7, 13.7, 6.6, 1.2];

    fn m126_fractional_px(rng: &mut M126Rng) -> f32 {
        M126_FRACTIONAL_PX[rng.below(M126_FRACTIONAL_PX.len() as u32) as usize]
    }

    fn m126_side_px(rng: &mut M126Rng) -> f32 {
        if rng.chance(1, 2) {
            (rng.below(4) as f32) * 1.5
        } else {
            m126_fractional_px(rng)
        }
    }

    fn m126_border_px(rng: &mut M126Rng) -> f32 {
        if rng.chance(1, 2) {
            rng.below(3) as f32
        } else {
            [0.1f32, 0.3, 0.7, 1.1][rng.below(4) as usize]
        }
    }

    fn m126_intrinsic_px(rng: &mut M126Rng) -> f32 {
        if rng.chance(1, 2) {
            (rng.below(5) as f32) * 4.0
        } else {
            m126_fractional_px(rng)
        }
    }

    fn m126_random_scroll(rng: &mut M126Rng) -> f32 {
        if rng.chance(1, 2) {
            ((rng.below(41) as f32) - 20.0) * 0.75
        } else {
            ((rng.below(41) as f32) - 20.0) * 0.1
        }
    }

    fn m126_text_input(text: &str, advances: &[f32], variant: u32) -> V2AbiTextRunInput {
        let (ascent, descent, line_height) = match variant % 4 {
            0 => (12.0f32, 4.0f32, 20.0f32),
            1 => (18.0, 6.0, 26.0),
            2 => (9.0, 3.0, 14.0),
            _ => (11.7, 3.9, 19.3),
        };
        V2AbiTextRunInput::utf8(text)
            .with_advances(advances.to_vec())
            .with_metrics(V2AbiTextMetrics {
                ascent,
                descent,
                normal_line_height: line_height,
                line_ascent: Some(ascent),
                line_box_height: Some(line_height),
                trim_width: None,
                x_height: Some(ascent * 0.5),
            })
    }

    fn m126_text_style(nowrap: bool) -> Vec<u32> {
        let mut style = words();
        set_display(&mut style, "inline-block");
        set_line_height_px_test(&mut style, 20.0);
        if nowrap {
            set_enum_word(
                &mut style,
                crate::style::TYPED_STYLE_WORD_WHITE_SPACE,
                &crate::style::TYPED_STYLE_WHITE_SPACE_KEYWORDS,
                "nowrap",
            );
        }
        style
    }

    fn m126_initial_styles() -> Vec<Vec<u32>> {
        let mut box_style = block(60.0, 20.0);
        box_style[crate::style::TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 1;
        let mut row_style = flex_row(180.0, 30.0);
        row_style[crate::style::TYPED_STYLE_WORD_CLIP_SHAPE_REF] = 2;
        let mut sticky = block(80.0, 24.0);
        set_position(&mut sticky, "sticky");
        set_px(
            &mut sticky,
            crate::style::TYPED_STYLE_WORD_TOP_UNIT,
            crate::style::TYPED_STYLE_WORD_TOP_VALUE,
            8.0,
        );
        set_px(
            &mut sticky,
            crate::style::TYPED_STYLE_WORD_LEFT_UNIT,
            crate::style::TYPED_STYLE_WORD_LEFT_VALUE,
            5.0,
        );
        let mut grid = words();
        set_display(&mut grid, "grid");
        set_width(&mut grid, 180.0);
        let mut grid_item = words();
        set_display(&mut grid_item, "block");
        set_height(&mut grid_item, 15.0);
        let mut bfc = bfc_block(24.0, 24.0);
        set_padding(&mut bfc, 1.1, 0.3, 0.7, 0.3);
        vec![
            flex_column(240.0, 180.0),
            auto_block(),
            box_style,
            row_style,
            m126_text_style(false),
            sticky,
            grid,
            grid_item,
            bfc,
            m126_text_style(true),
        ]
    }

    fn m126_random_style(rng: &mut M126Rng) -> Vec<u32> {
        let w = if rng.chance(1, 2) {
            24.0 + (rng.below(12) as f32) * 11.0
        } else {
            m126_fractional_px(rng) + (rng.below(4) as f32) * 17.0
        };
        let h = if rng.chance(1, 2) {
            8.0 + (rng.below(10) as f32) * 4.25
        } else {
            m126_fractional_px(rng) + (rng.below(4) as f32) * 9.0
        };
        let mut style = match rng.below(8) {
            0 => block(w, h),
            1 => auto_block(),
            2 => flex_row(w, h),
            3 => flex_column(w, h),
            4 => bfc_block(w, h),
            5 => {
                let mut value = words();
                set_display(&mut value, "inline-block");
                set_width(&mut value, w);
                set_height(&mut value, h);
                let line_height = [18.0f32, 13.7, 20.0, 17.3][rng.below(4) as usize];
                set_line_height_px_test(&mut value, line_height);
                value
            }
            6 => m126_text_style(rng.chance(1, 2)),
            _ => block(w, h),
        };
        if rng.chance(1, 3) {
            let (top, right, bottom, left) = (
                m126_side_px(rng),
                m126_side_px(rng),
                m126_side_px(rng),
                m126_side_px(rng),
            );
            set_padding(&mut style, top, right, bottom, left);
        }
        if rng.chance(1, 4) {
            let (top, right, bottom, left) = (
                m126_side_px(rng),
                m126_side_px(rng),
                m126_side_px(rng),
                m126_side_px(rng),
            );
            set_margin(&mut style, top, right, bottom, left);
        }
        if rng.chance(1, 3) {
            let (top, right, bottom, left) = (
                m126_border_px(rng),
                m126_border_px(rng),
                m126_border_px(rng),
                m126_border_px(rng),
            );
            set_border(&mut style, top, right, bottom, left);
        }
        if rng.chance(1, 3) {
            style[crate::style::TYPED_STYLE_WORD_CLIP_SHAPE_REF] = rng.below(4);
        }
        if rng.chance(1, 4) {
            set_enum_word(
                &mut style,
                TYPED_STYLE_WORD_OVERFLOW,
                &TYPED_STYLE_OVERFLOW_KEYWORDS,
                "hidden",
            );
        }
        style
    }

    fn m126_clip_shapes(rng: &mut M126Rng) -> Vec<SymbolicClipShape> {
        let radius = [8.0f32, 13.7, 14.5, 22.0, 35.0][rng.below(5) as usize];
        let inset = [1.1f32, 1.5, 4.0, 4.7, 8.25, 12.0][rng.below(6) as usize];
        vec![
            SymbolicClipShape::Circle {
                radius: ShapeRadius::Length(ShapeLength::Px(radius)),
                position: ShapePosition::center(),
            },
            SymbolicClipShape::Inset {
                top: ShapeLength::Px(inset),
                right: ShapeLength::Px(inset),
                bottom: ShapeLength::Px(inset),
                left: ShapeLength::Px(inset),
                round: None,
            },
            SymbolicClipShape::Inset {
                top: ShapeLength::Px(inset * 0.5),
                right: ShapeLength::Px(inset * 1.5),
                bottom: ShapeLength::Px(inset * 0.25),
                left: ShapeLength::Px(inset),
                round: None,
            },
        ]
    }

    fn m126_side_table_words(rng: &mut M126Rng, include_overflow: bool) -> Vec<u32> {
        use crate::layout::side_tables::{
            SIDE_FIELD_GRID_TEMPLATE_COLUMNS, SIDE_FIELD_TEXT_OVERFLOW,
            SIDE_TEXT_OVERFLOW_ELLIPSIS, SIDE_TRACK_KIND_FR, SIDE_TRACK_KIND_LENGTH,
            SIDE_UNIT_PX,
        };
        let first = [35.0f32, 44.7, 60.0, 90.0, 120.0, 13.7][rng.below(6) as usize];
        let mut tracks = vec![2u32];
        tracks.extend_from_slice(&[SIDE_TRACK_KIND_LENGTH, SIDE_UNIT_PX, first.to_bits()]);
        tracks.extend_from_slice(&[SIDE_TRACK_KIND_FR, 1.0f32.to_bits()]);
        let mut records: Vec<(u32, Vec<(u32, Vec<u32>)>)> = vec![(
            6,
            vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, tracks)],
        )];
        if include_overflow {
            let advance = [6.0f32, 10.0, 14.0, 0.1, 4.7][rng.below(5) as usize];
            records.push((
                9,
                vec![(
                    SIDE_FIELD_TEXT_OVERFLOW,
                    vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, advance.to_bits()],
                )],
            ));
        }
        side_stream_abi(&records)
    }

    fn m126_initial_specs() -> Vec<ColSpec> {
        vec![
            spec(-1, 0, 100),
            spec(0, 3, 101),
            spec(1, 2, 102),
            spec(1, 2, 103),
            spec(0, 1, 104),
            text_spec(4, 4, 105),
            text_spec(4, 4, 106),
            spec(0, 6, 107),
            spec(7, 7, 108),
            spec(7, 7, 109),
            ColSpec {
                parent: 0,
                style_id: 5,
                external: 110,
                flags: V2NodeFlags::STICKY,
            },
            spec(0, 8, 111),
            text_spec(11, 9, 112),
        ]
    }

    fn m126_initial_session(rng: &mut M126Rng) -> V2AbiSession {
        let styles = m126_initial_styles();
        let specs = m126_initial_specs();
        let mut columns = columns_from(&specs);
        columns.text_run_id[5] = 0;
        columns.text_run_id[6] = 1;
        columns.text_run_id[12] = 1;
        let mut h = header(specs.len() as u32, styles.len() as u32, 2);
        h.viewport_w = 300.0;
        h.viewport_h = 200.0;
        let mut session = V2AbiSession::new();
        session.set_tree(&h, columns, styles).unwrap();
        session
            .stage_text_run(0, m126_text_input("ab", &[10.0, 20.0], 0))
            .unwrap();
        session
            .stage_text_run(1, m126_text_input("xyz", &[8.0, 9.0, 10.0], 0))
            .unwrap();
        session.set_clip_shapes(&m126_clip_shapes(rng)).unwrap();
        session
            .set_side_tables_words(&m126_side_table_words(rng, true))
            .unwrap();
        session
    }

    fn m126_random_text(rng: &mut M126Rng) -> (String, Vec<f32>) {
        const ALPHABET: [char; 8] = ['a', 'b', 'c', 'X', 'Y', 'Z', '0', ' '];
        let len = 1 + rng.below(6) as usize;
        let mut text = String::new();
        let mut advances = Vec::with_capacity(len);
        for _ in 0..len {
            text.push(ALPHABET[rng.below(8) as usize]);
            let advance = if rng.chance(1, 2) {
                4.0 + (rng.below(13) as f32) * 0.75
            } else {
                m126_fractional_px(rng) + (rng.below(4) as f32) * 7.0
            };
            advances.push(advance);
        }
        (text, advances)
    }

    fn m126_random_flags(rng: &mut M126Rng, text_run_count: u32) -> (u32, Option<u32>) {
        const CHOICES: [u32; 12] = [
            0,
            V2NodeFlags::DISPLAY_NONE,
            V2NodeFlags::FIXED,
            V2NodeFlags::ABSOLUTE,
            V2NodeFlags::STICKY,
            V2NodeFlags::TRANSFORM_CB,
            V2NodeFlags::HAS_TEXT,
            V2NodeFlags::HAS_TEXT | V2NodeFlags::TRANSFORM_CB,
            V2NodeFlags::HAS_TEXT | V2NodeFlags::FIRST_LINE,
            V2NodeFlags::REPLACED_INTRINSIC,
            V2NodeFlags::HAS_ORDER,
            V2NodeFlags::STICKY | V2NodeFlags::FIXED,
        ];
        let flags = CHOICES[rng.below(CHOICES.len() as u32) as usize];
        let run = if flags & V2NodeFlags::HAS_TEXT != 0 {
            Some(rng.below(text_run_count.max(1)))
        } else {
            None
        };
        (flags, run)
    }

    fn m126_pseudo_spec(
        rng: &mut M126Rng,
        style_count: u32,
        text_run_count: u32,
    ) -> PseudoBoxSpec {
        PseudoBoxSpec {
            style_id: rng.below(style_count),
            text_run_id: if rng.chance(1, 2) {
                Some(rng.below(text_run_count.max(1)))
            } else {
                None
            },
            display_none: rng.chance(1, 6),
            flags_extra: 0,
            intrinsic_w: (rng.below(4) as f32) * 5.0,
            intrinsic_h: (rng.below(4) as f32) * 4.0,
        }
    }

    fn m126_line_slices(
        session: &V2AbiSession,
    ) -> Vec<Vec<[u8; V2_ABI_LINE_STRIDE_BYTES]>> {
        let lines = session.output_lines();
        session
            .output_rows()
            .iter()
            .map(|row| {
                let start = row.line_start as usize;
                let end = start.saturating_add(row.line_count as usize);
                lines
                    .get(start..end)
                    .map(|slice| slice.iter().map(|line| line.to_le_bytes()).collect())
                    .unwrap_or_default()
            })
            .collect()
    }

    #[derive(Clone, Debug)]
    struct M126OutputSnapshot {
        row_bytes: Vec<[u8; V2_ABI_OUTPUT_STRIDE_BYTES]>,
        line_slices: Vec<Vec<[u8; V2_ABI_LINE_STRIDE_BYTES]>>,
        output_gens: Vec<u64>,
        line_gens: Vec<u64>,
        output_bytes: Vec<u8>,
        lines_bytes: Vec<u8>,
        sticky_bytes: Vec<u8>,
        pseudo_bytes: Vec<u8>,
        clip_words: Vec<u32>,
    }

    impl M126OutputSnapshot {
        fn capture(session: &V2AbiSession) -> Self {
            Self {
                row_bytes: session
                    .output_rows()
                    .iter()
                    .map(|row| row.to_le_bytes())
                    .collect(),
                line_slices: m126_line_slices(session),
                output_gens: session.output_row_gen().to_vec(),
                line_gens: session.line_gen().to_vec(),
                output_bytes: session.output_bytes(),
                lines_bytes: session.lines_bytes(),
                sticky_bytes: session.sticky_row_bytes().to_vec(),
                pseudo_bytes: session.pseudo_row_bytes().to_vec(),
                clip_words: session.clip_table_words().to_vec(),
            }
        }
    }

    fn m126_check_report_and_snapshot(
        session: &V2AbiSession,
        report: &V2AbiRelayoutReport,
        prev: Option<&M126OutputSnapshot>,
        what: &str,
    ) {
        assert!(session.has_output(), "{what}: session has output");
        let row_count = session.output_rows().len();
        let changed = session.changed_output_rows();
        assert_eq!(session.output_row_gen().len(), row_count, "{what}: output_row_gen len");
        assert_eq!(session.line_gen().len(), row_count, "{what}: line_gen len");
        assert_eq!(
            session.output_bytes().len(),
            32 + row_count * V2_ABI_OUTPUT_STRIDE_BYTES,
            "{what}: output byte length"
        );
        assert_eq!(
            session.lines_bytes().len(),
            32 + session.output_lines().len() * V2_ABI_LINE_STRIDE_BYTES,
            "{what}: line byte length"
        );
        assert_eq!(
            report.output_changed_row_count as usize,
            changed.len(),
            "{what}: report changed count"
        );
        assert_eq!(
            report.output_reused_row_count as usize,
            row_count - changed.len(),
            "{what}: report reused count"
        );
        assert_eq!(report.line_count as usize, session.output_lines().len(), "{what}");
        assert_eq!(report.node_count as usize, session.node_count(), "{what}");
        assert_eq!(report.output_generation, session.relayout_count(), "{what}");
        assert_eq!(report.session_generation, session.session_generation(), "{what}");
        assert_eq!(
            report.touched_row_count as usize,
            session.touched_rows().len(),
            "{what}: touched count"
        );
        assert_eq!(report.bumped_row_count, report.touched_row_count, "{what}: bumped count");
        for pair in changed.windows(2) {
            assert!(pair[0] < pair[1], "{what}: changed rows strictly ascending");
        }
        assert!(
            changed.iter().all(|&row| (row as usize) < row_count),
            "{what}: changed rows in range"
        );
        let mut unique_touched = session.touched_rows().to_vec();
        unique_touched.sort_unstable();
        unique_touched.dedup();
        assert_eq!(
            unique_touched.len(),
            session.touched_rows().len(),
            "{what}: touched rows unique"
        );
        assert!(
            session.touched_rows().iter().all(|&row| (row as usize) < session.node_count()),
            "{what}: touched rows in range"
        );

        let current_row_bytes: Vec<[u8; V2_ABI_OUTPUT_STRIDE_BYTES]> = session
            .output_rows()
            .iter()
            .map(|row| row.to_le_bytes())
            .collect();
        let current_slices = m126_line_slices(session);
        match prev {
            None => {
                assert!(!report.output_reused, "{what}: first output cannot be reused");
                assert_eq!(changed.len(), row_count, "{what}: first output all rows changed");
                for row in 0..row_count {
                    assert_eq!(session.output_row_gen()[row], 1, "{what}: first row gen");
                    let expected_line_gen =
                        if session.output_rows()[row].line_count > 0 { 1 } else { 0 };
                    assert_eq!(
                        session.line_gen()[row],
                        expected_line_gen,
                        "{what}: first line gen"
                    );
                }
            }
            Some(prev) => {
                if report.output_reused {
                    assert!(!report.driver_output_reused, "{what}: reused cannot also be driver");
                    assert!(changed.is_empty(), "{what}: full reuse reports no changed rows");
                    assert_eq!(session.output_bytes(), prev.output_bytes, "{what}: reused bytes");
                    assert_eq!(session.lines_bytes(), prev.lines_bytes, "{what}: reused lines");
                    assert_eq!(
                        session.sticky_row_bytes(),
                        prev.sticky_bytes.as_slice(),
                        "{what}: reused sticky"
                    );
                    assert_eq!(
                        session.pseudo_row_bytes(),
                        prev.pseudo_bytes.as_slice(),
                        "{what}: reused pseudo"
                    );
                    assert_eq!(
                        session.clip_table_words(),
                        prev.clip_words.as_slice(),
                        "{what}: reused clip words"
                    );
                    assert_eq!(
                        session.output_row_gen(),
                        prev.output_gens.as_slice(),
                        "{what}: reused output gens"
                    );
                    assert_eq!(
                        session.line_gen(),
                        prev.line_gens.as_slice(),
                        "{what}: reused line gens"
                    );
                }
                for row in 0..row_count {
                    let in_changed = changed.binary_search(&(row as u32)).is_ok();
                    let new_gen = session.output_row_gen()[row];
                    let old_gen = prev.output_gens.get(row).copied();
                    let old_row = prev.row_bytes.get(row);
                    let row_changed = old_row != Some(&current_row_bytes[row]);
                    let old_slice = prev.line_slices.get(row);
                    let line_changed = old_slice.map(|s| s.as_slice()) != Some(current_slices[row].as_slice());
                    match old_gen {
                        Some(old_gen) => {
                            if in_changed {
                                assert_eq!(
                                    new_gen,
                                    old_gen + 1,
                                    "{what}: changed row {row} output gen must bump by 1"
                                );
                            } else {
                                assert_eq!(
                                    new_gen, old_gen,
                                    "{what}: unchanged row {row} output gen must stay"
                                );
                            }
                            let old_line_gen = prev.line_gens.get(row).copied().unwrap_or(0);
                            if line_changed {
                                assert_eq!(
                                    session.line_gen()[row],
                                    old_line_gen + 1,
                                    "{what}: line-changed row {row} line gen bump"
                                );
                            } else {
                                assert_eq!(
                                    session.line_gen()[row],
                                    old_line_gen,
                                    "{what}: unchanged row {row} line gen stay"
                                );
                            }
                        }
                        None => {
                            assert!(in_changed, "{what}: new row {row} must be reported changed");
                            assert_eq!(new_gen, 1, "{what}: new row {row} output gen");
                        }
                    }
                    if row_changed || line_changed {
                        assert!(
                            in_changed,
                            "{what}: row {row} bytes/lines changed must be in changed_output_rows"
                        );
                    }
                    if !in_changed {
                        assert_eq!(
                            new_gen,
                            old_gen.unwrap_or(0),
                            "{what}: unreported row {row} output gen"
                        );
                        if let Some(old_row) = old_row {
                            assert_eq!(
                                *old_row, current_row_bytes[row],
                                "{what}: unreported row {row} bytes must be identical"
                            );
                        }
                        if let Some(old_slice) = old_slice {
                            assert_eq!(
                                old_slice.as_slice(),
                                current_slices[row].as_slice(),
                                "{what}: unreported row {row} lines must be identical"
                            );
                        }
                    }
                }
            }
        }
    }

    fn m126_assert_oracle(session: &mut V2AbiSession, what: &str) {
        let mut fresh = fresh_oracle_from_state(session);
        relayout_now(&mut fresh);
        assert_eq!(
            session.output_rows().len(),
            fresh.output_rows().len(),
            "{what}: oracle row count"
        );
        for row in 0..session.output_rows().len() {
            let left = &session.output_rows()[row];
            let right = &fresh.output_rows()[row];
            assert_eq!(
                left.to_le_bytes(),
                right.to_le_bytes(),
                "{what}: row {row} external {}/{} border {:?}/{:?} content {:?}/{:?} baseline {}/{} lines {}/{}",
                left.external_node_id,
                right.external_node_id,
                left.rect_border,
                right.rect_border,
                left.rect_content,
                right.rect_content,
                left.baseline_y,
                right.baseline_y,
                left.line_count,
                right.line_count
            );
        }
        assert_outputs_bit_exact(session, &fresh, what);
    }

    #[test]
    fn m126_fuzz_incremental_delta_sequence_matches_fresh_full_oracle() {
        const SEEDS: [u64; 4] = [0x1260_0001, 0x1260_0002, 0x1260_00A5, 0x1260_0BEEF];
        for &seed in &SEEDS {
            let mut rng = M126Rng::new(seed);
            let mut session = m126_initial_session(&mut rng);
            let mut next_external: u32 = 5000;
            let mut prev: Option<M126OutputSnapshot> = None;

            let mut h = current_header(&session);
            h.viewport_w = 300.0;
            h.viewport_h = 200.0;
            h.scroll_x = 0.0;
            h.scroll_y = 0.0;
            h.dpr = 1.0;
            let first = session.relayout(&h, &[]).expect("initial fuzz relayout");
            let what = format!("seed {seed:#x} initial");
            m126_check_report_and_snapshot(&session, &first, prev.as_ref(), &what);
            m126_assert_oracle(&mut session, &what);
            prev = Some(M126OutputSnapshot::capture(&session));

            for step in 1..=48u32 {
                let roll = rng.below(100);
                let mutation: &'static str;
                if roll < 18 {
                    mutation = "relayout-only";
                } else if roll < 40 {
                    let n = session.node_count();
                    let text_run_count = session.text_run_count();
                    let style_count = session.style_count() as u32;
                    let patch_count = 1 + rng.below(3) as usize;
                    let mut patches = Vec::with_capacity(patch_count);
                    for _ in 0..patch_count {
                        let row = rng.below(n as u32);
                        let mut patch = V2NodePatch::at_row(row);
                        match rng.below(8) {
                            0 => {
                                patch = patch.with_style_id(rng.below(style_count));
                            }
                            1 => {
                                let (flags, run) = m126_random_flags(&mut rng, text_run_count);
                                patch = patch.with_flags(flags);
                                if let Some(run) = run {
                                    patch = patch.with_text_run_id(run);
                                }
                            }
                            2 => {
                                patch = patch.with_text_run_id(rng.below(text_run_count.max(1)));
                            }
                            3 => {
                                let choices = [
                                    0.0f32, 5.0, 12.5, 20.0, 33.5, -0.0, 48.0, 0.1, 0.7, 1.1,
                                    4.7, 13.7,
                                ];
                                let w = choices[rng.below(choices.len() as u32) as usize];
                                let h = choices[rng.below(choices.len() as u32) as usize];
                                patch = patch.with_intrinsic(w, h);
                            }
                            4 => {
                                let cs = 1 + rng.below(3) as u16;
                                let rs = 1 + rng.below(3) as u16;
                                patch = patch.with_col_span(cs).with_row_span(rs);
                            }
                            5 => {
                                patch = patch.with_external_node_id(next_external);
                                next_external = next_external.wrapping_add(1).max(5000);
                            }
                            6 => {
                                if row > 0 {
                                    patch = patch.with_parent_index(rng.below(row) as i32);
                                } else {
                                    patch = patch.with_style_id(rng.below(style_count));
                                }
                            }
                            _ => {
                                let (flags, run) = m126_random_flags(&mut rng, text_run_count);
                                let w = m126_intrinsic_px(&mut rng);
                                let h = m126_intrinsic_px(&mut rng);
                                patch = patch
                                    .with_style_id(rng.below(style_count))
                                    .with_flags(flags)
                                    .with_intrinsic(w, h);
                                if let Some(run) = run {
                                    patch = patch.with_text_run_id(run);
                                }
                            }
                        }
                        patches.push(patch);
                    }
                    let delta = V2AbiDelta {
                        node_patches: patches,
                        ..Default::default()
                    };
                    session.apply_delta(delta).expect("fuzz node patch delta valid");
                    mutation = "node-patch";
                } else if roll < 53 {
                    let style_count = session.style_count() as u32;
                    let upsert_count = 1 + rng.below(2) as usize;
                    let mut style_upserts = Vec::with_capacity(upsert_count);
                    let mut next_new_style = style_count;
                    for _ in 0..upsert_count {
                        let id = if rng.chance(1, 4) {
                            let id = next_new_style;
                            next_new_style += 1;
                            id
                        } else {
                            rng.below(style_count)
                        };
                        style_upserts.push((id, m126_random_style(&mut rng)));
                    }
                    let delta = V2AbiDelta {
                        style_upserts,
                        ..Default::default()
                    };
                    session.apply_delta(delta).expect("fuzz style delta valid");
                    mutation = "style-upsert";
                } else if roll < 64 {
                    let text_run_count = session.text_run_count();
                    let update_count = 1 + rng.below(2) as usize;
                    let mut text_run_updates = Vec::with_capacity(update_count);
                    for _ in 0..update_count {
                        let run_id = rng.below(text_run_count.max(1));
                        let (text, advances) = m126_random_text(&mut rng);
                        let variant = rng.below(4);
                        text_run_updates
                            .push((run_id, m126_text_input(&text, &advances, variant)));
                    }
                    let grow = rng.chance(1, 4);
                    let mut text_run_count_update = None;
                    if grow {
                        let next_id = text_run_count;
                        let (text, advances) = m126_random_text(&mut rng);
                        let variant = rng.below(4);
                        text_run_updates
                            .push((next_id, m126_text_input(&text, &advances, variant)));
                        text_run_count_update = Some(next_id + 1);
                    }
                    let delta = V2AbiDelta {
                        text_run_updates,
                        text_run_count: text_run_count_update,
                        ..Default::default()
                    };
                    session.apply_delta(delta).expect("fuzz text delta valid");
                    mutation = "text-update";
                } else if roll < 72 {
                    let old_n = session.node_count();
                    let text_run_count = session.text_run_count();
                    let style_count = session.style_count() as u32;
                    let append_count = 1 + rng.below(2) as usize;
                    let mut append_rows = Vec::with_capacity(append_count);
                    for i in 0..append_count {
                        let parent = if i > 0 && rng.chance(1, 3) {
                            (old_n + i - 1) as i32
                        } else {
                            rng.below(old_n as u32) as i32
                        };
                        let mut row = V2NewRow::child(parent, next_external)
                            .with_style_id(rng.below(style_count));
                        next_external = next_external.wrapping_add(1).max(5000);
                        let (flags, run) = m126_random_flags(&mut rng, text_run_count);
                        row = row.with_flags(flags);
                        if let Some(run) = run {
                            row = row.with_text_run_id(run);
                        }
                        let w = [0.0f32, 8.0, 16.0, 24.0, 0.1, 0.7, 4.7, 13.7]
                            [rng.below(8) as usize];
                        let h = [0.0f32, 6.0, 12.0, 18.0, 0.3, 1.1, 4.7, 13.7]
                            [rng.below(8) as usize];
                        row = row.with_intrinsic(w, h);
                        row = row.with_spans(1 + rng.below(3) as u16, 1 + rng.below(2) as u16);
                        append_rows.push(row);
                    }
                    let delta = V2AbiDelta {
                        append_rows,
                        ..Default::default()
                    };
                    session.apply_delta(delta).expect("fuzz append delta valid");
                    mutation = "append-rows";
                } else if roll < 80 {
                    let columns = session.session().columns().clone();
                    let n = columns.parent_index.len();
                    let mut has_child = vec![false; n];
                    for &parent in columns.parent_index.iter() {
                        if parent >= 0 && (parent as usize) < n {
                            has_child[parent as usize] = true;
                        }
                    }
                    let leaves: Vec<u32> = (1..n as u32)
                        .filter(|&row| !has_child[row as usize])
                        .collect();
                    if leaves.is_empty() {
                        let id = rng.below(session.style_count() as u32);
                        let delta = V2AbiDelta {
                            style_upserts: vec![(id, m126_random_style(&mut rng))],
                            ..Default::default()
                        };
                        session.apply_delta(delta).expect("fuzz fallback style valid");
                        mutation = "style-upsert";
                    } else {
                        let first_leaf = leaves[rng.below(leaves.len() as u32) as usize];
                        let mut picked = vec![first_leaf];
                        if leaves.len() > 1 && rng.chance(1, 2) {
                            let second = leaves[rng.below(leaves.len() as u32) as usize];
                            if second != first_leaf {
                                picked.push(second);
                            }
                        }
                        let mut remove_rows = Vec::with_capacity(picked.len());
                        for &row in &picked {
                            if rng.chance(1, 2) {
                                remove_rows.push(V2RowSelector::Row(row));
                            } else {
                                remove_rows.push(V2RowSelector::External(
                                    columns.external_node_id[row as usize],
                                ));
                            }
                        }
                        let delta = V2AbiDelta {
                            remove_rows,
                            ..Default::default()
                        };
                        session.apply_delta(delta).expect("fuzz remove delta valid");
                        mutation = "remove-rows";
                    }
                } else if roll < 88 {
                    let n = session.node_count();
                    let style_count = session.style_count() as u32;
                    let text_run_count = session.text_run_count();
                    if rng.chance(1, 5) {
                        session.clear_pseudo_specs();
                        mutation = "pseudo-clear";
                    } else {
                        let mut specs = vec![OriginPseudoSpecs::default(); n];
                        let touch_count = 1 + rng.below(3.min(n as u32).max(1));
                        for _ in 0..touch_count {
                            let row = rng.below(n as u32) as usize;
                            if rng.chance(1, 2) {
                                specs[row].before =
                                    Some(m126_pseudo_spec(&mut rng, style_count, text_run_count));
                            }
                            if rng.chance(1, 2) {
                                specs[row].after =
                                    Some(m126_pseudo_spec(&mut rng, style_count, text_run_count));
                            }
                        }
                        session
                            .set_pseudo_specs(&specs)
                            .expect("fuzz pseudo specs valid");
                        mutation = "pseudo-specs";
                    }
                } else if roll < 93 {
                    if rng.chance(1, 2) {
                        let shapes = m126_clip_shapes(&mut rng);
                        session.set_clip_shapes(&shapes).unwrap();
                        mutation = "clip-shapes";
                    } else {
                        let ref_id = 1 + rng.below(3);
                        let shapes = m126_clip_shapes(&mut rng);
                        session
                            .set_clip_shape(ref_id, shapes[(ref_id - 1) as usize].clone())
                            .unwrap();
                        mutation = "clip-shape";
                    }
                } else if roll < 97 {
                    let words = if rng.chance(1, 6) {
                        Vec::new()
                    } else {
                        let include_overflow = rng.chance(2, 3);
                        m126_side_table_words(&mut rng, include_overflow)
                    };
                    session.set_side_tables_words(&words).unwrap();
                    mutation = "side-tables";
                } else {
                    let entries = [0usize, 1, 2, 3, 8, 4096][rng.below(6) as usize];
                    let bytes = [0usize, 64, 200, 400, 1024, 2 * 1024 * 1024]
                        [rng.below(6) as usize];
                    session.set_measure_memo_budget(entries, bytes);
                    mutation = "memo-budget";
                }

                let prev_header = current_header(&session);
                let mut h = prev_header;
                h.node_count = session.node_count() as u32;
                h.style_count = session.style_count() as u32;
                h.text_run_count = session.text_run_count();
                let mode_roll = rng.below(100);
                let mut dirty_rows: Vec<u32> = Vec::new();
                let view_mode = if mode_roll < 48 {
                    "same"
                } else if mode_roll < 58 {
                    let n = session.node_count();
                    if n > 0 {
                        dirty_rows.push(rng.below(n as u32));
                        if rng.chance(1, 3) {
                            dirty_rows.push(rng.below(n as u32));
                        }
                    }
                    "dirty"
                } else if mode_roll < 74 {
                    h.scroll_x = m126_random_scroll(&mut rng);
                    h.scroll_y = m126_random_scroll(&mut rng);
                    "scroll"
                } else if mode_roll < 81 {
                    h.dpr = [0.5f32, 1.0, 1.1, 1.25, 1.5, 2.0][rng.below(6) as usize];
                    "dpr"
                } else if mode_roll < 91 {
                    h.viewport_w = [
                        180.0f32, 200.0, 240.0, 280.0, 300.0, 320.0, 179.3, 200.7, 241.1,
                        299.7,
                    ][rng.below(10) as usize];
                    h.viewport_h = [
                        140.0f32, 160.0, 180.0, 200.0, 220.0, 139.7, 160.1, 181.3, 199.7,
                    ][rng.below(9) as usize];
                    "viewport"
                } else {
                    h.viewport_w =
                        [180.0f32, 240.0, 300.0, 320.0, 200.7, 299.7][rng.below(6) as usize];
                    h.viewport_h =
                        [140.0f32, 180.0, 200.0, 220.0, 160.1, 199.7][rng.below(6) as usize];
                    h.scroll_x = m126_random_scroll(&mut rng);
                    h.scroll_y = m126_random_scroll(&mut rng);
                    h.dpr = [0.5f32, 1.0, 1.1, 1.5, 2.0][rng.below(5) as usize];
                    "all"
                };

                let what = format!(
                    "seed {seed:#x} step {step} mutation={mutation} view={view_mode}"
                );
                let report = session
                    .relayout(&h, &dirty_rows)
                    .expect("fuzz relayout valid");
                if mutation == "relayout-only" {
                    let viewport_same = h.viewport_w.to_bits()
                        == prev_header.viewport_w.to_bits()
                        && h.viewport_h.to_bits() == prev_header.viewport_h.to_bits();
                    let scroll_same = h.scroll_x.to_bits() == prev_header.scroll_x.to_bits()
                        && h.scroll_y.to_bits() == prev_header.scroll_y.to_bits();
                    let dpr_same = h.dpr.to_bits() == prev_header.dpr.to_bits();
                    if viewport_same && scroll_same && dpr_same {
                        assert!(report.output_reused, "{what}: identical relayout must full-reuse");
                        assert!(
                            !report.driver_output_reused,
                            "{what}: full reuse must not count driver reuse"
                        );
                    } else if viewport_same {
                        assert!(
                            !report.output_reused,
                            "{what}: output-side-only change cannot full-reuse"
                        );
                        assert!(
                            report.driver_output_reused,
                            "{what}: output-side-only change must reuse driver output"
                        );
                    } else {
                        assert!(!report.output_reused, "{what}: viewport change not reused");
                        assert!(
                            !report.driver_output_reused,
                            "{what}: viewport change must rerun driver"
                        );
                    }
                }
                m126_check_report_and_snapshot(&session, &report, prev.as_ref(), &what);
                m126_assert_oracle(&mut session, &what);
                prev = Some(M126OutputSnapshot::capture(&session));
            }
        }
    }

    #[test]
    fn m126_inline_height_and_cache_reuse_are_translation_invariant() {
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px_test(&mut text_style, 20.0);
        let styles = vec![
            flex_column(200.0, 120.0),
            block(200.0, 13.7),
            auto_block(),
            text_style,
        ];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(0, 2, 102),
            text_spec(2, 3, 103),
        ];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, m126_text_input("ab", &[10.0, 20.0], 0))],
            1,
            (300.0, 200.0),
        );
        relayout_now(&mut session);
        let y1 = session.output_rows()[2].rect_border[1];
        assert!(y1.fract() != 0.0, "container y must be fractional: {y1}");
        let mut fresh1 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh1);
        assert_outputs_bit_exact(&session, &fresh1, "fractional inline rows initial");
        let height_before = session.output_rows()[3].rect_border[3];

        session
            .apply_delta(V2AbiDelta {
                style_upserts: vec![(1, block(200.0, 27.3))],
                ..Default::default()
            })
            .expect("fractional style delta");
        let report = relayout_now(&mut session);
        assert!(!report.output_reused);
        let y2 = session.output_rows()[2].rect_border[1];
        assert_ne!(y2, y1, "container must move to a new fractional y");
        assert_eq!(
            session.output_rows()[3].rect_border[3],
            height_before,
            "inline-block height must be translation-invariant"
        );
        let mut fresh2 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh2);
        assert_outputs_bit_exact(&session, &fresh2, "fractional inline rows after origin shift");
        assert_eq!(
            session.output_rows()[3].to_le_bytes(),
            fresh2.output_rows()[3].to_le_bytes(),
            "baseline/height of inline-block text row must match fresh full bit-exact"
        );
    }

    #[test]
    fn m126_same_origin_relative_cache_restore_decimal_matches_fresh_full() {
        // 回归：BFC 子树原点 origin_y = fl(0.1 + 1.1) = f32 1.2，后代 leaf 绝对 y = f32 6.6；
        // fl(fl(6.6 - 1.2) + 1.2) = 6.5999994 != 6.6（差 1 ulp）。同原点相对缓存恢复
        // 必须按 miss 重排（或逐 bit 精确恢复），输出与 fresh full oracle 逐 bit 一致。
        let mut bfc = bfc_block(100.0, 100.0);
        set_padding(&mut bfc, 1.1, 0.0, 0.0, 0.0);
        let mut inner1 = auto_block();
        set_padding(&mut inner1, 0.7, 0.0, 0.0, 0.0);
        let mut inner2 = auto_block();
        set_padding(&mut inner2, 4.7, 0.0, 0.0, 0.0);
        let styles = vec![
            flex_column(300.0, 200.0),
            block(100.0, 0.1),
            block(10.0, 5.0),
            bfc,
            inner1,
            inner2,
            block(50.0, 10.0),
        ];
        let specs = [
            spec(-1, 0, 100),
            spec(0, 1, 101),
            spec(1, 2, 102),
            spec(0, 3, 103),
            spec(3, 4, 104),
            spec(4, 5, 105),
            spec(5, 6, 106),
        ];
        let mut session = build_session(styles, &specs);
        relayout_now(&mut session);
        let leaf_before = session.output_rows()[6].rect_border[1];
        assert_eq!(
            leaf_before.to_bits(),
            0x40d3_3333,
            "fixture leaf y must be f32 6.6, got {leaf_before} ({:#x})",
            leaf_before.to_bits()
        );
        let mut fresh0 = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh0);
        assert_outputs_bit_exact(&session, &fresh0, "decimal cache reproducer frame 1");

        session
            .apply_delta(V2AbiDelta {
                node_patches: vec![V2NodePatch::at_row(2).with_intrinsic(20.0, 20.0)],
                ..Default::default()
            })
            .expect("decimal cache reproducer delta");
        let report = relayout_now(&mut session);
        assert!(!report.output_reused, "delta must trigger incremental relayout");
        let leaf_after = session.output_rows()[6].rect_border[1];
        assert_eq!(
            leaf_after.to_bits(),
            0x40d3_3333,
            "leaf y must stay f32 6.6 after same-origin cache frame, got {leaf_after} ({:#x})",
            leaf_after.to_bits()
        );
        let mut fresh = fresh_oracle_from_state(&session);
        relayout_now(&mut fresh);
        assert_eq!(
            session.output_rows()[6].to_le_bytes(),
            fresh.output_rows()[6].to_le_bytes(),
            "leaf row must match fresh full oracle bit-exact"
        );
        assert_outputs_bit_exact(&session, &fresh, "decimal cache reproducer after delta");
    }

    // ---- M126: measure memo budgets / LRU ----

    fn m126_assert_memo_invariants(memo: &MeasureMemo, what: &str) {
        assert_eq!(memo.entries.len(), memo.order.len(), "{what}: entries/order len");
        let mut total = 0usize;
        for (key, entry) in &memo.entries {
            assert_eq!(
                entry.weight_bytes,
                measure_memo_weight(&entry.input),
                "{what}: weight accounting"
            );
            assert!(entry.weight_bytes >= MEASURE_MEMO_ENTRY_OVERHEAD_BYTES);
            total += entry.weight_bytes;
            assert_eq!(
                memo.order.get(&entry.tick),
                Some(key),
                "{what}: order maps entry tick back to key"
            );
        }
        let ticks: Vec<u64> = memo.order.keys().copied().collect();
        for pair in ticks.windows(2) {
            assert!(pair[0] < pair[1], "{what}: order ticks strictly increasing");
        }
        assert_eq!(memo.bytes, total, "{what}: byte accounting");
        assert!(memo.entries.len() <= memo.max_entries, "{what}: entry budget");
        assert!(memo.bytes <= memo.max_bytes, "{what}: byte budget");
        if memo.max_entries == 0 || memo.max_bytes == 0 {
            assert!(memo.entries.is_empty(), "{what}: zero budget empties memo");
        }
        if memo.entries.is_empty() {
            assert_eq!(memo.bytes, 0, "{what}: empty memo has zero bytes");
        }
        for (tick, key) in &memo.order {
            assert_eq!(
                memo.entries.get(key).map(|entry| entry.tick),
                Some(*tick),
                "{what}: order entry tick matches map"
            );
        }
    }

    #[test]
    fn m126_measure_memo_lru_matches_reference_model() {
        let key_of = |tag: u32| RowTextCacheKey {
            run_id: tag,
            run_gen: 0,
            style_id: 0,
            style_gen: 0,
            font_asset_gen: 0,
            header_font_asset_id: 0,
            root_font_size_bits: 0,
            side_tables_gen: 0,
        };
        let input_of = |text_len: usize, advance_len: usize| V2TextInput {
            text: "x".repeat(text_len),
            advances: vec![1.0f32; advance_len],
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 20.0,
            line_ascent: None,
            line_box_height: None,
            trim_width: None,
            x_height: None,
            soft_hyphen_advance: None,
        };
        for &seed in &[0x1261_0001u64, 0x1261_0002, 0x1261_0101, 0x1261_BEEF] {
            let mut rng = M126Rng::new(seed);
            let mut max_entries = 4usize;
            let mut max_bytes = 512usize;
            let mut memo = MeasureMemo::with_budget(max_entries, max_bytes);
            let mut model: Vec<(u32, usize)> = Vec::new();
            let mut model_bytes = 0usize;
            let mut model_inserts = 0u64;
            let mut model_evictions = 0u64;
            for step in 0..400u32 {
                let op = rng.below(10);
                if op < 5 {
                    let tag = rng.below(9);
                    let input = input_of(rng.below(12) as usize, rng.below(8) as usize);
                    let weight = measure_memo_weight(&input);
                    memo.insert(key_of(tag), input, (12.0, 20.0), None);
                    if !(max_entries == 0 || max_bytes == 0 || weight > max_bytes) {
                        if let Some(pos) =
                            model.iter().position(|(existing, _)| *existing == tag)
                        {
                            let (_, old_weight) = model.remove(pos);
                            model_bytes -= old_weight;
                        }
                        while !model.is_empty()
                            && (model.len() + 1 > max_entries
                                || model_bytes + weight > max_bytes)
                        {
                            let (_, old_weight) = model.remove(0);
                            model_bytes -= old_weight;
                            model_evictions += 1;
                        }
                        if model.len() < max_entries && model_bytes + weight <= max_bytes {
                            model.push((tag, weight));
                            model_bytes += weight;
                            model_inserts += 1;
                        }
                    }
                } else if op < 9 {
                    let tag = rng.below(9);
                    let got = memo.get(&key_of(tag));
                    let expected =
                        if let Some(pos) = model.iter().position(|(existing, _)| *existing == tag) {
                            let item = model.remove(pos);
                            model.push(item);
                            true
                        } else {
                            false
                        };
                    assert_eq!(got.is_some(), expected, "seed {seed:#x} step {step}: get {tag}");
                } else if rng.chance(4, 5) {
                    let entries = [0usize, 1, 2, 3, 4, 6][rng.below(6) as usize];
                    let bytes = [0usize, 64, 120, 256, 512, 1024][rng.below(6) as usize];
                    max_entries = entries;
                    max_bytes = bytes;
                    memo.set_budget(entries, bytes);
                    while !model.is_empty() && (model.len() > max_entries || model_bytes > max_bytes)
                    {
                        let (_, old_weight) = model.remove(0);
                        model_bytes -= old_weight;
                        model_evictions += 1;
                    }
                } else {
                    memo.clear();
                    model.clear();
                    model_bytes = 0;
                }
                let what = format!("seed {seed:#x} step {step}");
                m126_assert_memo_invariants(&memo, &what);
                assert_eq!(memo.bytes, model_bytes, "{what}: bytes vs model");
                assert_eq!(memo.inserts, model_inserts, "{what}: inserts vs model");
                assert_eq!(memo.evictions, model_evictions, "{what}: evictions vs model");
                let memo_tags: Vec<u32> =
                    memo.order.values().map(|key| key.run_id).collect();
                let model_tags: Vec<u32> = model.iter().map(|(tag, _)| *tag).collect();
                assert_eq!(memo_tags, model_tags, "{what}: LRU order vs model");
            }
        }
    }

    fn m126_memo_session_run(
        seed: u64,
    ) -> Vec<(u64, u64, V2AbiMeasureMemoStats, u32, u32, u32, u32)> {
        let mut rng = M126Rng::new(seed);
        let mut session = m126_initial_session(&mut rng);
        let mut h = current_header(&session);
        h.viewport_w = 300.0;
        h.viewport_h = 200.0;
        h.scroll_x = 0.0;
        h.scroll_y = 0.0;
        h.dpr = 1.0;
        session.relayout(&h, &[]).expect("memo initial relayout");
        let mut transcript = vec![(
            session.state_hash(),
            session.output_digest(),
            session.measure_memo_stats(),
            0u32,
            0u32,
            0u32,
            0u32,
        )];
        for step in 0..64u32 {
            let what = format!("memo seed {seed:#x} step {step}");
            let roll = rng.below(100);
            if roll < 18 {
                let text_run_count = session.text_run_count();
                let run_id = rng.below(text_run_count);
                let (text, advances) = m126_random_text(&mut rng);
                let variant = rng.below(4);
                session
                    .apply_delta(V2AbiDelta {
                        text_run_updates: vec![(
                            run_id,
                            m126_text_input(&text, &advances, variant),
                        )],
                        ..Default::default()
                    })
                    .expect("memo text delta");
            } else if roll < 30 {
                let style_count = session.style_count() as u32;
                let id = rng.below(style_count);
                session
                    .apply_delta(V2AbiDelta {
                        style_upserts: vec![(id, m126_random_style(&mut rng))],
                        ..Default::default()
                    })
                    .expect("memo style delta");
            } else if roll < 45 {
                let next_id = session.text_run_count();
                let (text, advances) = m126_random_text(&mut rng);
                let variant = rng.below(4);
                session
                    .apply_delta(V2AbiDelta {
                        text_run_count: Some(next_id + 1),
                        text_run_updates: vec![(
                            next_id,
                            m126_text_input(&text, &advances, variant),
                        )],
                        ..Default::default()
                    })
                    .expect("memo text grow delta");
            } else if roll < 70 {
                let entries = [0usize, 1, 2, 3, 5, 8, 4096][rng.below(7) as usize];
                let bytes = [0usize, 50, 110, 140, 260, 520, 2 * 1024 * 1024]
                    [rng.below(7) as usize];
                let before = session.measure_memo_stats();
                session.set_measure_memo_budget(entries, bytes);
                let after = session.measure_memo_stats();
                assert_eq!(after.max_entries, entries as u32, "{what}: budget entries");
                assert_eq!(after.max_bytes, bytes as u32, "{what}: budget bytes");
                assert!(after.entries <= before.entries, "{what}: shrink entries");
                assert!(after.bytes <= before.bytes, "{what}: shrink bytes");
                assert_eq!(
                    after.evictions - before.evictions,
                    u64::from(before.entries - after.entries),
                    "{what}: shrink evictions"
                );
                assert_eq!(after.hits, before.hits, "{what}: shrink keeps hits");
                assert_eq!(after.misses, before.misses, "{what}: shrink keeps misses");
                assert_eq!(after.inserts, before.inserts, "{what}: shrink keeps inserts");
                let caps = session.capabilities();
                assert_eq!(caps.measure_memo_max_entries, entries as u32);
                assert_eq!(caps.measure_memo_max_bytes, bytes as u32);
            }
            let mut h = current_header(&session);
            h.node_count = session.node_count() as u32;
            h.style_count = session.style_count() as u32;
            h.text_run_count = session.text_run_count();
            h.root_font_size =
                [8.0f32, 12.0, 13.7, 16.0, 17.3, 20.0, 24.0, 32.0][rng.below(8) as usize];
            if rng.chance(1, 2) {
                let scale = if rng.chance(1, 2) { 0.5 } else { 0.1 };
                h.scroll_x = ((rng.below(21) as f32) - 10.0) * scale;
                h.scroll_y = ((rng.below(21) as f32) - 10.0) * scale;
            }
            if rng.chance(1, 4) {
                h.dpr = [0.5f32, 1.0, 1.1, 1.5, 2.0][rng.below(5) as usize];
            }
            let report = session.relayout(&h, &[]).expect("memo relayout valid");
            let text_rows = session
                .session()
                .columns()
                .flags
                .iter()
                .filter(|&&flags| flags & V2NodeFlags::HAS_TEXT != 0)
                .count() as u32;
            assert_eq!(
                report.text_rows_reused
                    + report.text_rows_memo_hits
                    + report.text_rows_memo_misses,
                text_rows,
                "{what}: row accounting"
            );
            assert_eq!(
                report.text_rows_materialized, report.text_rows_memo_misses,
                "{what}: misses materialize"
            );
            let memo = session.measure_memo_stats();
            m126_assert_memo_invariants(&session.text_cache.memo, &what);
            assert_eq!(
                memo.entries as usize,
                session.text_cache.memo.entries.len(),
                "{what}: stats entries"
            );
            let cache_stats = session.cache_stats();
            assert_eq!(cache_stats.text_rows_memo_hits, memo.hits, "{what}: hits");
            assert_eq!(cache_stats.text_rows_memo_misses, memo.misses, "{what}: misses");
            assert_eq!(
                cache_stats.text_rows_materialized, memo.misses,
                "{what}: materialized"
            );
            m126_assert_oracle(&mut session, &what);
            transcript.push((
                session.state_hash(),
                session.output_digest(),
                memo,
                report.text_rows_reused,
                report.text_rows_memo_hits,
                report.text_rows_memo_misses,
                report.text_rows_materialized,
            ));
        }
        transcript
    }

    #[test]
    fn m126_fuzz_memo_budget_lru_and_output_parity_is_deterministic() {
        for &seed in &[0x1262_0001u64, 0x1262_0002, 0x1262_BEEF] {
            let first = m126_memo_session_run(seed);
            let second = m126_memo_session_run(seed);
            assert_eq!(first, second, "seed {seed:#x}: deterministic memo transcript");
        }
    }

    // ---- M126: atomic failure matrix ----

    #[derive(Clone, Debug, PartialEq)]
    struct M126AtomicSnapshot {
        state_hash: u64,
        output_digest: u64,
        output_bytes: Vec<u8>,
        lines_bytes: Vec<u8>,
        sticky_bytes: Vec<u8>,
        pseudo_bytes: Vec<u8>,
        clip_words: Vec<u32>,
        output_row_gen: Vec<u64>,
        line_gen: Vec<u64>,
        changed_output_rows: Vec<u32>,
        touched_rows: Vec<u32>,
        has_output: bool,
        relayout_count: u64,
        session_generation: u64,
        font_asset_gen: u64,
        side_tables_gen: u64,
        clip_shapes_epoch: u64,
        pseudo_specs_epoch: u64,
        cache_stats: V2AbiCacheStats,
        memo_stats: V2AbiMeasureMemoStats,
        capabilities: V2AbiCapabilities,
    }

    fn m126_atomic_snapshot(session: &V2AbiSession) -> M126AtomicSnapshot {
        M126AtomicSnapshot {
            state_hash: session.state_hash(),
            output_digest: session.output_digest(),
            output_bytes: session.output_bytes(),
            lines_bytes: session.lines_bytes(),
            sticky_bytes: session.sticky_row_bytes().to_vec(),
            pseudo_bytes: session.pseudo_row_bytes().to_vec(),
            clip_words: session.clip_table_words().to_vec(),
            output_row_gen: session.output_row_gen().to_vec(),
            line_gen: session.line_gen().to_vec(),
            changed_output_rows: session.changed_output_rows().to_vec(),
            touched_rows: session.touched_rows().to_vec(),
            has_output: session.has_output(),
            relayout_count: session.relayout_count(),
            session_generation: session.session_generation(),
            font_asset_gen: session.font_asset_gen,
            side_tables_gen: session.side_tables_gen,
            clip_shapes_epoch: session.clip_shapes_epoch,
            pseudo_specs_epoch: session.pseudo_specs_epoch,
            cache_stats: session.cache_stats(),
            memo_stats: session.measure_memo_stats(),
            capabilities: session.capabilities(),
        }
    }

    fn m126_assert_rejected_keeps_state<F>(
        session: &mut V2AbiSession,
        what: &str,
        op: F,
    ) where
        F: FnOnce(&mut V2AbiSession) -> bool,
    {
        let before = m126_atomic_snapshot(session);
        assert!(op(session), "{what}: expected rejection");
        let after = m126_atomic_snapshot(session);
        assert_eq!(
            after, before,
            "{what}: rejected operation must leave observable state bit-identical"
        );
        relayout_now(session);
        m126_assert_oracle(session, what);
    }

    #[test]
    fn m126_atomic_failure_preserves_observable_state_and_recovers() {
        let mut rng = M126Rng::new(0x1263_0001);
        let mut session = m126_initial_session(&mut rng);
        let mut h = current_header(&session);
        h.viewport_w = 300.0;
        h.viewport_h = 200.0;
        h.scroll_x = 0.0;
        h.scroll_y = 0.0;
        h.dpr = 1.0;
        session.relayout(&h, &[]).expect("atomic baseline relayout");
        m126_assert_oracle(&mut session, "atomic baseline");

        let n = session.node_count() as u32;
        let style_count = session.style_count() as u32;
        let text_run_count = session.text_run_count();
        let base_h = current_header(&session);
        let base_columns = session.session().columns().clone();
        let base_styles: Vec<Vec<u32>> = (0..session.style_count())
            .map(|id| {
                session
                    .session()
                    .style_raw_words(id as u32)
                    .expect("style present")
                    .to_vec()
            })
            .collect();
        let valid_run = m126_text_input("ab", &[7.0, 8.0], 0);
        let short_advances = m126_text_input("ab", &[7.0], 0);
        let negative_advances = m126_text_input("ab", &[-1.0, 8.0], 0);
        let invalid_utf8 = V2AbiTextRunInput {
            encoding: V2AbiTextEncoding::Utf8,
            bytes: vec![0xFF, 0xFE],
            font_asset_id: None,
            font_size_px: None,
            apply_kerning: true,
            advances: None,
            metrics: None,
        };
        let invalid_metrics = V2AbiTextRunInput::utf8("ab")
            .with_advances(vec![5.0, 5.0])
            .with_metrics(V2AbiTextMetrics {
                ascent: f32::NAN,
                descent: 4.0,
                normal_line_height: 20.0,
                line_ascent: None,
                line_box_height: None,
                trim_width: None,
                x_height: None,
            });
        let mut bad_style_words = words();
        bad_style_words[TYPED_STYLE_WORD_DISPLAY] = 9999;
        let bad_style_words_2 = bad_style_words.clone();
        let bad_style_words_3 = bad_style_words.clone();
        let circle_shape = m126_clip_shapes(&mut rng)[0].clone();
        let circle_shape_2 = circle_shape.clone();

        m126_assert_rejected_keeps_state(&mut session, "style delete", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    style_deletes: vec![0],
                    ..Default::default()
                }),
                Err(V2AbiError::StyleDeleteUnsupported { style_id: 0 })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "style upsert length", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    style_upserts: vec![(1, vec![0u32; 127])],
                    ..Default::default()
                }),
                Err(V2AbiError::StyleRecordLength { style_id: 1, words: 127, .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "style upsert decode", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    style_upserts: vec![(3, bad_style_words_2.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::StyleDecode { style_id: 3, .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "style upsert out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    style_upserts: vec![(style_count + 3, block(10.0, 10.0))],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::StyleUpdateOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch row out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(n)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::RowOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch external unknown", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_external(99_999)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::UnknownExternalNodeId { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch style out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_style_id(style_count)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::StyleIdOutOfRange { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch unknown flags", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_flags(1 << 20)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::UnknownFlags { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch negative intrinsic", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_intrinsic(-1.0, 0.0)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::NegativeIntrinsic { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch NaN intrinsic", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_intrinsic(f32::NAN, 0.0)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::NonFiniteIntrinsic { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch zero span", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_col_span(0)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::InvalidSpan { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch text run out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_text_run_id(text_run_count)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::TextRunIdOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch parent out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_parent_index(9999)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::ParentOutOfRange { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "patch self cycle", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2)
                        .with_parent_index(2)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::CycleDetected { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append duplicate external", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(0, base_columns.external_node_id[0])],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::DuplicateExternalId(_)
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append style out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(0, 90_000).with_style_id(style_count)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::StyleIdOutOfRange { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append unknown flags", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(0, 90_001).with_flags(1 << 20)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::UnknownFlags { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append parent out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(9999, 90_002)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::ParentOutOfRange { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append zero span", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(0, 90_003).with_spans(0, 1)],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::InvalidSpan { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "append text run out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    append_rows: vec![V2NewRow::child(0, 90_004)
                        .with_text_run_id(text_run_count)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::TextRunIdOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "remove row out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    remove_rows: vec![V2RowSelector::Row(n)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::RowOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "remove external unknown", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    remove_rows: vec![V2RowSelector::External(99_999)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::UnknownExternalNodeId { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "remove row with children", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    remove_rows: vec![V2RowSelector::Row(0)],
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::RemoveRowHasChildren { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text advance count", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_updates: vec![(0, short_advances.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::TextAdvanceCount { .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text invalid utf8", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_updates: vec![(0, invalid_utf8.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::TextDecode { .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text negative advance", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_updates: vec![(0, negative_advances.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::TextInputInvalid { field: "advances", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text NaN metric", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_updates: vec![(0, invalid_metrics.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::TextInputInvalid { field: "ascent", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text run out of range", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_updates: vec![(text_run_count, valid_run.clone())],
                    ..Default::default()
                }),
                Err(V2AbiError::TextRunOutOfRange { .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "text run count shrink", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    text_run_count: Some(1),
                    ..Default::default()
                }),
                Err(V2AbiError::Session(V2SessionError::TextRunIdOutOfRange { .. }))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "multi-op rollback", |s| {
            matches!(
                s.apply_delta(V2AbiDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_style_id(1)],
                    append_rows: vec![V2NewRow::child(0, base_columns.external_node_id[0])],
                    ..Default::default()
                }),
                Err(V2AbiError::Tree(
                    V2TreeError::DuplicateExternalId(_)
                ))
            )
        });
        {
            let mut dup_cols = base_columns.clone();
            dup_cols.external_node_id[1] = dup_cols.external_node_id[0];
            m126_assert_rejected_keeps_state(&mut session, "replace tree duplicate external", |s| {
                matches!(
                    s.apply_delta(V2AbiDelta {
                        replace_tree: Some(dup_cols.clone()),
                        ..Default::default()
                    }),
                    Err(V2AbiError::Tree(
                        V2TreeError::DuplicateExternalId(_)
                    ))
                )
            });
        }
        {
            let mut short_cols = base_columns.clone();
            short_cols.parent_index.pop();
            m126_assert_rejected_keeps_state(&mut session, "replace tree length mismatch", |s| {
                matches!(
                    s.apply_delta(V2AbiDelta {
                        replace_tree: Some(short_cols.clone()),
                        ..Default::default()
                    }),
                    Err(V2AbiError::Tree(
                        V2TreeError::LengthMismatch { .. }
                    ))
                )
            });
        }
        m126_assert_rejected_keeps_state(&mut session, "set_tree node count mismatch", |s| {
            let mut bad = base_h;
            bad.node_count = n + 1;
            matches!(
                s.set_tree(&bad, base_columns.clone(), base_styles.clone()),
                Err(V2AbiError::HeaderCountMismatch { field: "node_count", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_tree style record length", |s| {
            let mut bad_styles = base_styles.clone();
            bad_styles[0] = vec![0u32; 127];
            matches!(
                s.set_tree(&base_h, base_columns.clone(), bad_styles),
                Err(V2AbiError::StyleRecordLength { style_id: 0, words: 127, .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_tree duplicate external", |s| {
            let mut bad_cols = base_columns.clone();
            bad_cols.external_node_id[1] = bad_cols.external_node_id[0];
            matches!(
                s.set_tree(&base_h, bad_cols, base_styles.clone()),
                Err(V2AbiError::Tree(V2TreeError::DuplicateExternalId(_)))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_pseudo_specs too many", |s| {
            let specs = vec![OriginPseudoSpecs::default(); n as usize + 1];
            matches!(
                s.set_pseudo_specs(&specs),
                Err(V2AbiError::InvalidRecord { what: "pseudo_spec_count", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_pseudo_specs style range", |s| {
            let mut specs = vec![OriginPseudoSpecs::default(); n as usize];
            specs[0].before = Some(PseudoBoxSpec {
                style_id: style_count + 2,
                text_run_id: None,
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            });
            matches!(
                s.set_pseudo_specs(&specs),
                Err(V2AbiError::Pseudo(
                    crate::layout::pseudo_box::PseudoBoxError::StyleIdOutOfRange { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_pseudo_specs sentinel run", |s| {
            let mut specs = vec![OriginPseudoSpecs::default(); n as usize];
            specs[0].after = Some(PseudoBoxSpec {
                style_id: 0,
                text_run_id: Some(NONE_TEXT_RUN),
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            });
            matches!(
                s.set_pseudo_specs(&specs),
                Err(V2AbiError::Pseudo(
                    crate::layout::pseudo_box::PseudoBoxError::InvalidTextRunId { .. }
                ))
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_side_tables bad stream", |s| {
            matches!(
                s.set_side_tables_words(&[1, 2, 3, 4]),
                Err(V2AbiError::InvalidRecord { what: "side_tables", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_clip_shape zero ref", |s| {
            matches!(
                s.set_clip_shape(0, circle_shape.clone()),
                Err(V2AbiError::InvalidRecord { what: "clip_shape_ref", value: 0 })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "set_clip_shape max ref", |s| {
            matches!(
                s.set_clip_shape(u32::MAX, circle_shape_2.clone()),
                Err(V2AbiError::InvalidRecord { what: "clip_shape_ref", value: u32::MAX })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "register font asset bad id", |s| {
            matches!(
                s.register_font_asset(u32::MAX, b"junk"),
                Err(V2AbiError::InvalidFontAssetId { font_asset_id: u32::MAX })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "register font chain empty", |s| {
            matches!(
                s.register_font_chain(7, Vec::<FontAsset>::new()),
                Err(V2AbiError::EmptyFontChain { font_asset_id: 7 })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "register font asset decode", |s| {
            matches!(
                s.register_font_asset(7, b"not a font asset"),
                Err(V2AbiError::FontAssetDecode { font_asset_id: 7, .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout abi version", |s| {
            let mut bad = base_h;
            bad.abi_version = 1;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidAbiVersion { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout unknown flags", |s| {
            let mut bad = base_h;
            bad.flags |= 1 << 31;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::UnknownHeaderFlags { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout viewport zero", |s| {
            let mut bad = base_h;
            bad.viewport_w = 0.0;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidViewport { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout viewport negative", |s| {
            let mut bad = base_h;
            bad.viewport_h = -5.0;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidViewport { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout viewport NaN", |s| {
            let mut bad = base_h;
            bad.viewport_w = f32::NAN;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidViewport { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout viewport infinite", |s| {
            let mut bad = base_h;
            bad.viewport_h = f32::INFINITY;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidViewport { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout scroll NaN", |s| {
            let mut bad = base_h;
            bad.scroll_x = f32::NAN;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidScroll { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout dpr zero", |s| {
            let mut bad = base_h;
            bad.dpr = 0.0;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidDpr { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout dpr NaN", |s| {
            let mut bad = base_h;
            bad.dpr = f32::NAN;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidDpr { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout root font zero", |s| {
            let mut bad = base_h;
            bad.root_font_size = 0.0;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidRootFontSize { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout root font NaN", |s| {
            let mut bad = base_h;
            bad.root_font_size = f32::NAN;
            matches!(s.relayout(&bad, &[]), Err(V2AbiError::InvalidRootFontSize { .. }))
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout node count mismatch", |s| {
            let mut bad = base_h;
            bad.node_count = n + 1;
            matches!(
                s.relayout(&bad, &[]),
                Err(V2AbiError::HeaderCountMismatch { field: "node_count", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout style count mismatch", |s| {
            let mut bad = base_h;
            bad.style_count = style_count + 1;
            matches!(
                s.relayout(&bad, &[]),
                Err(V2AbiError::HeaderCountMismatch { field: "style_count", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout text run count mismatch", |s| {
            let mut bad = base_h;
            bad.text_run_count = text_run_count + 1;
            matches!(
                s.relayout(&bad, &[]),
                Err(V2AbiError::HeaderCountMismatch { field: "text_run_count", .. })
            )
        });
        m126_assert_rejected_keeps_state(&mut session, "relayout dirty row out of range", |s| {
            matches!(
                s.relayout(&base_h, &[n]),
                Err(V2AbiError::Tree(V2TreeError::DirtyRowOutOfRange { row, .. })) if row == n
            )
        });

        // Relayout error from a missing staged run: capture state *after* the explicit
        // remove_text_run mutation, then require the failed relayout to leave it unchanged.
        session.remove_text_run(0);
        let missing_snapshot = m126_atomic_snapshot(&session);
        let err = session
            .relayout(&base_h, &[])
            .expect_err("missing staged text run must fail relayout");
        assert!(matches!(err, V2AbiError::TextRunMissing { run_id: 0 }));
        assert_eq!(
            m126_atomic_snapshot(&session),
            missing_snapshot,
            "failed relayout on missing run must keep state/output unchanged"
        );
        session
            .stage_text_run(0, m126_text_input("ab", &[10.0, 20.0], 0))
            .unwrap();
        relayout_now(&mut session);
        m126_assert_oracle(&mut session, "recovered after missing text run");
    }

    // -----------------------------------------------------------------
    // M271: soft-hyphen line-end replacement / text-align justify
    // -----------------------------------------------------------------
    fn m271_explicit_text_style(width: f32, align: Option<&str>, white_space: &str) -> Vec<u32> {
        let mut style = words();
        set_display(&mut style, "block");
        set_width(&mut style, width);
        set_scalar(&mut style, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 16.0);
        style[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
        style[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 20.0f32.to_bits();
        style[TYPED_STYLE_WORD_WHITE_SPACE] =
            code_of(&TYPED_STYLE_WHITE_SPACE_KEYWORDS, white_space);
        if let Some(align) = align {
            style[crate::style::TYPED_STYLE_WORD_TEXT_ALIGN] =
                code_of(&crate::style::TYPED_STYLE_TEXT_ALIGN_KEYWORDS, align);
        }
        style
    }

    #[test]
    fn m271_justify_line_flags_and_soft_hyphen_fail_safe_without_provider_metric() {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 1000.0);
        set_height(&mut root, 200.0);
        let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];

        // text-align: justify, width 40, "aa bb cc dd": "aa bb"=34, "cc dd"=30.
        let styles = vec![
            root.clone(),
            m271_explicit_text_style(40.0, Some("justify"), "normal"),
        ];
        let advances = [7.0, 7.0, 4.0, 8.0, 8.0, 4.0, 6.0, 6.0, 4.0, 7.0, 7.0];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("aa bb cc dd", &advances))],
            1,
            (300.0, 200.0),
        );
        relayout_now(&mut session);
        let lines: Vec<&RichLineRow> = session
            .output_lines()
            .iter()
            .filter(|line| line.node_row == 1)
            .collect();
        assert_eq!(lines.len(), 2, "two soft-wrapped lines");
        assert_ne!(
            lines[0].flags & V2_ABI_LINE_FLAG_JUSTIFY,
            0,
            "soft-wrapped non-last line is justified"
        );
        assert_eq!(lines[0].flags & V2_ABI_LINE_FLAG_FIRST, V2_ABI_LINE_FLAG_FIRST);
        assert_eq!(lines[0].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN, 0);
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 5));
        assert_close(lines[0].w, 40.0, "justified line fills the content width");
        assert_eq!(
            lines[1].flags & V2_ABI_LINE_FLAG_JUSTIFY,
            0,
            "last (paragraph-end) line is not justified"
        );
        assert_eq!(lines[1].flags & V2_ABI_LINE_FLAG_LAST, V2_ABI_LINE_FLAG_LAST);
        assert_close(lines[1].w, 30.0, "last line natural width");
        assert_eq!((lines[1].start_char, lines[1].end_char), (6, 11));

        // Soft hyphen on the explicit-advance path (no provider hyphen metric):
        // the UAX #14 BA break still applies, but no hyphen advance may be guessed.
        let styles = vec![root.clone(), m271_explicit_text_style(40.0, None, "normal")];
        let soft_advances = [8.0, 8.0, 8.0, 8.0, 0.0, 8.0, 8.0];
        let mut session = build_session_with(
            styles,
            &specs,
            &[(0, run_advances("aaaa\u{ad}bb", &soft_advances))],
            1,
            (300.0, 200.0),
        );
        relayout_now(&mut session);
        let lines: Vec<&RichLineRow> = session
            .output_lines()
            .iter()
            .filter(|line| line.node_row == 1)
            .collect();
        assert_eq!(lines.len(), 2, "break after U+00AD still applies");
        assert_eq!(
            lines[0].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN,
            0,
            "no hyphen flag without a provider hyphen metric"
        );
        assert_close(lines[0].w, 32.0, "line 0 width without hyphen advance");
        assert_eq!((lines[0].start_char, lines[0].end_char), (0, 5));
        assert_close(lines[1].w, 16.0, "line 1 width");
        assert_eq!((lines[1].start_char, lines[1].end_char), (5, 7));
    }

    // -----------------------------------------------------------------
    // M205 abi-v2: text options, LayoutGlyphRow, text_out, FCH1 chain
    // -----------------------------------------------------------------
    #[cfg(feature = "abi-v2")]
    mod abi_v2_text {
        use super::*;
        use crate::layout::side_tables::{
            FONT_VARIANT_NUMERIC_TABULAR, SIDE_FIELD_FONT_VARIANT_NUMERIC,
            SIDE_FIELD_WORD_SPACING,
        };

        const PIPELINE_FONT: &[u8] =
            include_bytes!("../tests/fixtures/font_asset_text_pipeline.faf1");
        const FCH1_CHAIN: &[u8] = include_bytes!("../tests/fixtures/font_chain_fch1.bin");
        const FALLBACK_FONT: &[u8] =
            include_bytes!("../tests/fixtures/font_asset_text_pipeline_fallback.faf1");
        const PARITY_CORPUS: &str =
            include_str!("../tests/fixtures/text_layout_parity_corpus.json");

        #[derive(serde::Deserialize)]
        #[allow(dead_code)]
        struct Corpus {
            cases: Vec<ParityCase>,
        }

        #[derive(serde::Deserialize)]
        #[allow(dead_code)]
        struct ParityCase {
            name: String,
            input: CaseInput,
            expected: CaseExpected,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        #[allow(dead_code)]
        struct CaseInput {
            text: String,
            white_space: String,
            letter_spacing: f32,
            word_spacing: f32,
            text_transform: String,
            tabular_numeric: bool,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        #[allow(dead_code)]
        struct CaseExpected {
            visual_text: String,
            text_out: String,
            glyph_count: u32,
            lines: Vec<ExpectedLine>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        #[allow(dead_code)]
        struct ExpectedLine {
            line_index: u32,
            text: String,
            width: f32,
            baseline_y: f32,
            x: f32,
            y: f32,
            clusters: Vec<ExpectedCluster>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        #[allow(dead_code)]
        struct ExpectedCluster {
            char_start: u32,
            char_end: u32,
            text: String,
            code_point: u32,
            advance_px: f32,
            x: f32,
            hidden: bool,
            justify_space: bool,
            spacing_after: bool,
            tabular: bool,
        }

        fn close(actual: f32, expected: f32, tol: f32, what: &str) {
            assert!(
                (actual - expected).abs() <= tol,
                "{what}: expected {expected}, got {actual} (tol {tol})"
            );
        }

        fn transform_code(keyword: &str) -> u32 {
            match keyword {
                "uppercase" => 1,
                "lowercase" => 2,
                "capitalize" => 3,
                _ => 0,
            }
        }

        fn pipeline_text_style(
            white_space: &str,
            letter_spacing: f32,
            transform_code: u32,
        ) -> Vec<u32> {
            let mut style = words();
            set_display(&mut style, "block");
            set_width(&mut style, 1000.0);
            set_scalar(
                &mut style,
                TYPED_STYLE_WORD_FONT_SIZE_KIND,
                TYPED_STYLE_WORD_FONT_SIZE_VALUE,
                16.0,
            );
            style[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
            style[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 17.0f32.to_bits();
            style[TYPED_STYLE_WORD_WHITE_SPACE] =
                code_of(&TYPED_STYLE_WHITE_SPACE_KEYWORDS, white_space);
            style[TYPED_STYLE_WORD_LETTER_SPACING] = letter_spacing.to_bits();
            style[TYPED_STYLE_WORD_TEXT_TRANSFORM] = transform_code;
            style
        }

        fn pipeline_root_style() -> Vec<u32> {
            let mut root = words();
            set_display(&mut root, "block");
            set_width(&mut root, 1000.0);
            set_height(&mut root, 200.0);
            root
        }

        fn build_pipeline_session(
            text: &str,
            white_space: &str,
            letter_spacing: f32,
            transform_code: u32,
            text_options: u32,
            font_bytes: &[u8],
            side_fields: Vec<(u32, Vec<u32>)>,
        ) -> V2AbiSession {
            let mut session = V2AbiSession::new();
            session
                .register_font_asset(1, font_bytes)
                .expect("register font asset");
            session
                .set_text_options(text_options)
                .expect("valid text options");
            if !side_fields.is_empty() {
                let stream = side_stream_abi(&[(1, side_fields)]);
                session
                    .set_side_tables_words(&stream)
                    .expect("valid side tables");
            }
            let styles = vec![
                pipeline_root_style(),
                pipeline_text_style(white_space, letter_spacing, transform_code),
            ];
            let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
            let mut h = header(2, 2, 1);
            h.viewport_w = 1000.0;
            h.viewport_h = 300.0;
            h.font_asset_id = 1;
            session
                .set_tree(&h, columns_from(&specs), styles)
                .expect("set_tree succeeds");
            session
                .stage_text_run(0, V2AbiTextRunInput::utf8(text))
                .expect("stage text run");
            session
        }

        fn pipeline_session_with_text(
            text: &str,
            options: u32,
            font_bytes: &[u8],
        ) -> V2AbiSession {
            let session = build_pipeline_session(
                text,
                "normal",
                0.0,
                0,
                options,
                font_bytes,
                Vec::new(),
            );
            session
        }

        fn fch1_with_bytes(version: u32, face_count: u32, body: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(12 + body.len());
            out.extend_from_slice(b"FCH1");
            out.extend_from_slice(&version.to_le_bytes());
            out.extend_from_slice(&face_count.to_le_bytes());
            out.extend_from_slice(body);
            out
        }

        #[test]
        fn abi_v2_layout_glyph_constants_and_little_endian_packing() {
            assert_eq!(V2_ABI_GLYPH_STRIDE_BYTES, 64);
            assert_eq!(V2_ABI_GLYPH_STRIDE_WORDS, 16);
            assert_eq!(std::mem::size_of::<LayoutGlyphRow>(), 64);
            assert_eq!(std::mem::align_of::<LayoutGlyphRow>(), 8);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, node_row), 0);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, line_index), 4);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, char_start), 8);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, char_end), 12);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, text_byte_start), 16);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, text_byte_end), 20);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, x), 24);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, baseline_y), 28);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, advance), 32);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, font_asset_id), 36);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, face_slot), 40);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, code_point), 44);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, flags), 48);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, cluster_index), 52);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, reserved0), 56);
            assert_eq!(std::mem::offset_of!(LayoutGlyphRow, reserved1), 60);
            assert_eq!(V2_TEXT_OPT_RUST_PIPELINE, 1);
            assert_eq!(V2_TEXT_OPT_EMIT_GLYPHS, 2);
            assert_eq!(V2_TEXT_OPT_KNOWN_MASK, 3);
            assert_eq!(V2_ABI_GLYPH_FLAG_HIDDEN, 1 << 0);
            assert_eq!(V2_ABI_GLYPH_FLAG_ELLIPSIS, 1 << 1);
            assert_eq!(V2_ABI_GLYPH_FLAG_TABULAR, 1 << 2);
            assert_eq!(V2_ABI_GLYPH_FLAG_JUSTIFY_SPACE, 1 << 3);
            assert_eq!(V2_ABI_GLYPH_FLAG_SPACING_TAIL, 1 << 4);
            assert_eq!(V2_ABI_GLYPH_FLAG_FALLBACK_FACE, 1 << 5);
            assert_eq!(V2_ABI_GLYPH_FLAG_MISSING, 1 << 6);
            assert_eq!(V2_ABI_ERR_INVALID_TEXT_OPTIONS, 41);
            assert_eq!(V2_ABI_ERR_FONT_CHAIN_DECODE, 42);

            let row = LayoutGlyphRow {
                node_row: 1,
                line_index: 2,
                char_start: 3,
                char_end: 4,
                text_byte_start: 5,
                text_byte_end: 9,
                x: 10.5,
                baseline_y: 11.5,
                advance: 12.5,
                font_asset_id: 7,
                face_slot: 1,
                code_point: 0x4e2d,
                flags: 0x55,
                cluster_index: 6,
                reserved0: 0,
                reserved1: 0,
            };
            let bytes = row.to_le_bytes();
            assert_eq!(bytes.len(), 64);
            assert_eq!(read_u32_le(&bytes, 0), 1);
            assert_eq!(read_u32_le(&bytes, 4), 2);
            assert_eq!(read_u32_le(&bytes, 8), 3);
            assert_eq!(read_u32_le(&bytes, 12), 4);
            assert_eq!(read_u32_le(&bytes, 16), 5);
            assert_eq!(read_u32_le(&bytes, 20), 9);
            assert_eq!(read_f32_le(&bytes, 24), 10.5);
            assert_eq!(read_f32_le(&bytes, 28), 11.5);
            assert_eq!(read_f32_le(&bytes, 32), 12.5);
            assert_eq!(read_u32_le(&bytes, 36), 7);
            assert_eq!(read_u32_le(&bytes, 40), 1);
            assert_eq!(read_u32_le(&bytes, 44), 0x4e2d);
            assert_eq!(read_u32_le(&bytes, 48), 0x55);
            assert_eq!(read_u32_le(&bytes, 52), 6);
            assert_eq!(read_u32_le(&bytes, 56), 0);
            assert_eq!(read_u32_le(&bytes, 60), 0);
        }

        #[test]
        fn abi_v2_parity_corpus_matches_js_layout_text() {
            let corpus: Corpus =
                serde_json::from_str(PARITY_CORPUS).expect("parity corpus must parse");
            assert_eq!(corpus.cases.len(), 12);
            for case in &corpus.cases {
                let side_fields = vec![
                    (
                        SIDE_FIELD_WORD_SPACING,
                        vec![case.input.word_spacing.to_bits()],
                    ),
                    (
                        SIDE_FIELD_FONT_VARIANT_NUMERIC,
                        vec![if case.input.tabular_numeric {
                            FONT_VARIANT_NUMERIC_TABULAR
                        } else {
                            0
                        }],
                    ),
                ];
                let mut session = build_pipeline_session(
                    &case.input.text,
                    &case.input.white_space,
                    case.input.letter_spacing,
                    transform_code(&case.input.text_transform),
                    V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                    PIPELINE_FONT,
                    side_fields,
                );
                let report = session
                    .relayout(&current_header(&session), &[])
                    .unwrap_or_else(|error| panic!("{}: relayout failed: {error}", case.name));
                let _ = report;
                let name = &case.name;
                assert_eq!(
                    std::str::from_utf8(session.text_out()).unwrap(),
                    case.expected.text_out,
                    "{name}: text_out"
                );
                let lines: Vec<&RichLineRow> = session
                    .output_lines()
                    .iter()
                    .filter(|line| line.node_row == 1)
                    .collect();
                assert_eq!(
                    lines.len(),
                    case.expected.lines.len(),
                    "{name}: line count"
                );
                let glyphs = session.glyph_rows();
                let expected_glyph_count: usize = case
                    .expected
                    .lines
                    .iter()
                    .map(|line| line.clusters.len())
                    .sum();
                assert_eq!(glyphs.len(), expected_glyph_count, "{name}: glyph count");
                let text_bytes = session.text_out();
                for expected_line in &case.expected.lines {
                    let line = lines
                        .iter()
                        .find(|line| line.line_index == expected_line.line_index)
                        .unwrap_or_else(|| panic!("{name}: missing line {}", expected_line.line_index));
                    close(line.w, expected_line.width, 1.0e-3, &format!("{name}: line width"));
                    close(
                        line.baseline_y,
                        expected_line.baseline_y,
                        1.0e-3,
                        &format!("{name}: line baseline"),
                    );
                    close(line.x, expected_line.x, 1.0e-3, &format!("{name}: line x"));
                    if let Some(first) = expected_line.clusters.first() {
                        assert_eq!(line.start_char, first.char_start, "{name}: line start_char");
                    }
                    if let Some(last) = expected_line.clusters.last() {
                        assert_eq!(line.end_char, last.char_end, "{name}: line end_char");
                    }
                    let line_glyphs: Vec<&LayoutGlyphRow> = glyphs
                        .iter()
                        .filter(|glyph| glyph.line_index == expected_line.line_index)
                        .collect();
                    assert_eq!(
                        line_glyphs.len(),
                        expected_line.clusters.len(),
                        "{name}: line {} glyph count",
                        expected_line.line_index
                    );
                    for (index, (glyph, cluster)) in line_glyphs
                        .iter()
                        .zip(expected_line.clusters.iter())
                        .enumerate()
                    {
                        let ctx = format!("{name}: line {} cluster {index}", expected_line.line_index);
                        assert_eq!(glyph.node_row, 1, "{ctx}: node_row");
                        assert_eq!(glyph.line_index, expected_line.line_index, "{ctx}: line_index");
                        assert_eq!(glyph.char_start, cluster.char_start, "{ctx}: char_start");
                        assert_eq!(glyph.char_end, cluster.char_end, "{ctx}: char_end");
                        assert_eq!(glyph.code_point, cluster.code_point, "{ctx}: code_point");
                        assert_eq!(glyph.cluster_index, index as u32, "{ctx}: cluster_index");
                        assert_eq!(glyph.font_asset_id, 1, "{ctx}: font_asset_id");
                        assert_eq!(glyph.face_slot, 0, "{ctx}: face_slot");
                        assert_eq!(glyph.reserved0, 0, "{ctx}: reserved0");
                        assert_eq!(glyph.reserved1, 0, "{ctx}: reserved1");
                        close(glyph.advance, cluster.advance_px, 1.0e-3, &format!("{ctx}: advance"));
                        close(glyph.x - line.x, cluster.x, 1.0e-3, &format!("{ctx}: x"));
                        close(
                            glyph.baseline_y,
                            line.baseline_y,
                            1.0e-6,
                            &format!("{ctx}: baseline_y"),
                        );
                        assert_eq!(
                            glyph.flags & V2_ABI_GLYPH_FLAG_HIDDEN != 0,
                            cluster.hidden,
                            "{ctx}: hidden flag"
                        );
                        assert_eq!(
                            glyph.flags & V2_ABI_GLYPH_FLAG_JUSTIFY_SPACE != 0,
                            cluster.justify_space,
                            "{ctx}: justify-space flag"
                        );
                        assert_eq!(
                            glyph.flags & V2_ABI_GLYPH_FLAG_SPACING_TAIL != 0,
                            cluster.spacing_after,
                            "{ctx}: spacing-tail flag"
                        );
                        assert_eq!(
                            glyph.flags & V2_ABI_GLYPH_FLAG_TABULAR != 0,
                            cluster.tabular,
                            "{ctx}: tabular flag"
                        );
                        assert_eq!(glyph.flags & V2_ABI_GLYPH_FLAG_ELLIPSIS, 0, "{ctx}: ellipsis");
                        assert_eq!(glyph.flags & V2_ABI_GLYPH_FLAG_FALLBACK_FACE, 0, "{ctx}: fallback");
                        assert_eq!(glyph.flags & V2_ABI_GLYPH_FLAG_MISSING, 0, "{ctx}: missing");
                        assert_eq!(
                            &text_bytes[glyph.text_byte_start as usize..glyph.text_byte_end as usize],
                            cluster.text.as_bytes(),
                            "{ctx}: text_out byte slice"
                        );
                    }
                }
            }
        }

        #[test]
        fn abi_v2_fch1_chain_overload_and_fallback_face() {
            let mut session = pipeline_session_with_text(
                "A中\u{1f600}",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                FCH1_CHAIN,
            );
            relayout_now(&mut session);
            let glyphs = session.glyph_rows();
            assert_eq!(glyphs.len(), 3);
            assert_eq!(glyphs[0].code_point, 0x41);
            assert_eq!(glyphs[0].face_slot, 0);
            assert_eq!(glyphs[0].flags & V2_ABI_GLYPH_FLAG_FALLBACK_FACE, 0);
            close(glyphs[0].advance, 11.0, 1.0e-4, "primary face advance");
            assert_eq!(glyphs[1].code_point, 0x4e2d);
            assert_eq!(glyphs[1].face_slot, 1);
            assert_ne!(glyphs[1].flags & V2_ABI_GLYPH_FLAG_FALLBACK_FACE, 0);
            close(glyphs[1].advance, 15.5, 1.0e-4, "fallback CJK advance");
            assert_eq!(glyphs[2].code_point, 0x1f600);
            assert_eq!(glyphs[2].face_slot, 1);
            assert_ne!(glyphs[2].flags & V2_ABI_GLYPH_FLAG_FALLBACK_FACE, 0);
            close(glyphs[2].advance, 18.0, 1.0e-4, "fallback emoji advance");
            assert_eq!(
                std::str::from_utf8(session.text_out()).unwrap(),
                "A中\u{1f600}"
            );
            assert_eq!(session.text_out().len(), 1 + 3 + 4);
            assert_eq!((glyphs[0].text_byte_start, glyphs[0].text_byte_end), (0, 1));
            assert_eq!((glyphs[1].text_byte_start, glyphs[1].text_byte_end), (1, 4));
            assert_eq!((glyphs[2].text_byte_start, glyphs[2].text_byte_end), (4, 8));
            assert_eq!(glyphs[1].char_start, 1);
            assert_eq!(glyphs[1].char_end, 2);
            assert_eq!(glyphs[2].char_start, 2);
            assert_eq!(glyphs[2].char_end, 3);
            assert_eq!(session.font_asset_count(), 1);

            // Registering the FCH1 chain directly via the Rust API also works.
            let mut direct = V2AbiSession::new();
            direct.register_font_asset(9, FCH1_CHAIN).expect("FCH1 registers");
            assert_eq!(direct.font_asset_ids(), vec![9]);

            // The FFI overload accepts the same FCH1 container and rejects malformed ones with code 42.
            let handle = air_layout_session_new();
            assert_ne!(handle, 0);
            assert_eq!(
                ffi_register_font_arena(handle, 3, FCH1_CHAIN),
                V2_ABI_ERR_OK
            );
            let bad = b"FCH1\x02\x00\x00\x00\x01\x00\x00\x00";
            assert_eq!(
                ffi_register_font_arena(handle, 3, bad),
                V2_ABI_ERR_FONT_CHAIN_DECODE
            );
            air_layout_session_free(handle);
        }

        #[test]
        fn abi_v2_fch1_negative_matrix_is_atomic() {
            let mut session = V2AbiSession::new();
            session.register_font_asset(9, FCH1_CHAIN).expect("valid chain");
            let state_before = session.state_hash();
            let ids_before = session.font_asset_ids();

            // 1) header too short
            let mut cases: Vec<(&str, Vec<u8>, u32)> = Vec::new();
            cases.push(("short", b"FCH1".to_vec(), V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut bad_version = FCH1_CHAIN.to_vec();
            bad_version[4] = 2;
            cases.push(("bad_version", bad_version, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let zero_faces = fch1_with_bytes(1, 0, &[]);
            cases.push(("empty_faces", zero_faces, V2_ABI_ERR_EMPTY_FONT_CHAIN));
            let too_many = fch1_with_bytes(1, (V2_ABI_FCH1_MAX_FACES + 1) as u32, &[]);
            cases.push(("too_many_faces", too_many, V2_ABI_ERR_CAPACITY_EXCEEDED));
            let truncated_table = fch1_with_bytes(1, 2, &[0u8; 8]);
            cases.push(("table_truncated", truncated_table, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let off0 = read_u32_le(FCH1_CHAIN, 12);
            let len0 = read_u32_le(FCH1_CHAIN, 16);
            let mut unaligned = FCH1_CHAIN.to_vec();
            unaligned[12..16].copy_from_slice(&(off0 + 1).to_le_bytes());
            cases.push(("unaligned_offset", unaligned, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut overlaps_header = FCH1_CHAIN.to_vec();
            overlaps_header[12..16].copy_from_slice(&4u32.to_le_bytes());
            cases.push(("overlaps_header", overlaps_header, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut out_of_bounds = FCH1_CHAIN.to_vec();
            let len = FCH1_CHAIN.len() as u32;
            out_of_bounds[12..16].copy_from_slice(&(len - 4).to_le_bytes());
            out_of_bounds[16..20].copy_from_slice(&8u32.to_le_bytes());
            cases.push(("out_of_bounds", out_of_bounds, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut empty_face = FCH1_CHAIN.to_vec();
            empty_face[16..20].copy_from_slice(&0u32.to_le_bytes());
            cases.push(("empty_face", empty_face, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut duplicate_face = FCH1_CHAIN.to_vec();
            duplicate_face[20..24].copy_from_slice(&off0.to_le_bytes());
            duplicate_face[24..28].copy_from_slice(&len0.to_le_bytes());
            cases.push(("overlap_faces", duplicate_face, V2_ABI_ERR_FONT_CHAIN_DECODE));
            let mut bad_faf1 = FCH1_CHAIN.to_vec();
            bad_faf1[off0 as usize] = b'X';
            cases.push(("bad_faf1_face", bad_faf1, V2_ABI_ERR_FONT_ASSET_DECODE));
            cases.push((
                "bad_magic_not_fch1",
                b"XCH1\x01\x00\x00\x00\x01\x00\x00\x00".to_vec(),
                V2_ABI_ERR_FONT_ASSET_DECODE,
            ));

            for (label, bytes, expected_code) in cases {
                let error = session
                    .register_font_asset(9, &bytes)
                    .expect_err(&format!("{label} must be rejected"));
                assert_eq!(error.code(), expected_code, "{label}: error code");
                assert_eq!(session.state_hash(), state_before, "{label}: state must stay unchanged");
                assert_eq!(session.font_asset_ids(), ids_before, "{label}: registry unchanged");
            }

            // The valid chain is still usable after all rejected attempts.
            let mut text_session = pipeline_session_with_text(
                "中",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                FCH1_CHAIN,
            );
            relayout_now(&mut text_session);
            assert_eq!(text_session.glyph_rows()[0].face_slot, 1);
        }

        #[test]
        fn abi_v2_text_options_validation_persistence_and_isolation() {
            let mut session = V2AbiSession::new();
            assert_eq!(session.text_options(), 0);
            for bad in [1u32 << 2, 1 << 31, u32::MAX] {
                let error = session.set_text_options(bad).unwrap_err();
                assert_eq!(error.code(), V2_ABI_ERR_INVALID_TEXT_OPTIONS);
                assert_eq!(session.text_options(), 0);
            }
            let initial_state = session.state_hash();

            let mut session = build_pipeline_session(
                "ab",
                "normal",
                0.0,
                1, // uppercase
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut session);
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "AB");
            assert_eq!(session.glyph_row_count(), 2);
            let digest_before = session.output_digest();

            // Invalid flags keep the option and prior glyph output untouched.
            assert_eq!(
                session.set_text_options(1 << 4).unwrap_err().code(),
                V2_ABI_ERR_INVALID_TEXT_OPTIONS
            );
            assert_eq!(
                session.text_options(),
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS
            );
            assert_eq!(session.glyph_row_count(), 2);
            assert_eq!(session.output_digest(), digest_before);

            // Option persists across apply_delta and relayout; the delta text update re-runs the pipeline.
            let mut delta = V2AbiDelta::default();
            delta.text_run_updates.push((0, V2AbiTextRunInput::utf8("cd")));
            session.apply_delta(delta).expect("delta accepted");
            assert_eq!(
                session.text_options(),
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS
            );
            assert_eq!(session.glyph_row_count(), 0, "apply_delta clears output");
            relayout_now(&mut session);
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "CD");
            assert_eq!(session.glyph_row_count(), 2);

            // Setting flags to 0 clears glyph/text output and leaves v1 outputs identical.
            session.set_text_options(0).expect("clear options");
            assert_eq!(session.text_options(), 0);
            assert_eq!(session.glyph_row_count(), 0);
            assert!(session.text_out().is_empty());
            assert!(!session.has_output(), "option change invalidates output until relayout");
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 0);
            assert!(session.text_out().is_empty());

            // Session isolation: a second session keeps its own options and output.
            let mut other = pipeline_session_with_text(
                "ab",
                V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
            );
            relayout_now(&mut other);
            assert_eq!(std::str::from_utf8(other.text_out()).unwrap(), "ab");
            assert_eq!(other.glyph_row_count(), 2);
            session.set_text_options(0).expect("no-op");
            assert_eq!(other.text_options(), V2_TEXT_OPT_EMIT_GLYPHS);
            assert_eq!(other.glyph_row_count(), 2);
            let _ = initial_state;
        }

        #[test]
        fn abi_v2_ffi_exports_handles_and_pointer_lifetime() {
            assert_eq!(air_layout_glyphs_stride(), 64);
            assert_eq!(
                air_layout_set_text_options(0, 0),
                V2_ABI_ERR_INVALID_HANDLE
            );
            assert_eq!(air_layout_glyphs_count(0), 0);
            assert!(air_layout_glyphs_ptr(0).is_null());
            assert_eq!(air_layout_text_out_len(0), 0);
            assert!(air_layout_text_out_ptr(0).is_null());

            let handle = air_layout_session_new();
            assert_ne!(handle, 0);
            assert_eq!(
                air_layout_set_text_options(handle, 1 << 3),
                V2_ABI_ERR_INVALID_TEXT_OPTIONS
            );
            assert_eq!(
                air_layout_set_text_options(handle, V2_TEXT_OPT_EMIT_GLYPHS),
                V2_ABI_ERR_OK
            );
            assert_eq!(air_layout_glyphs_count(handle), 0);
            assert!(air_layout_glyphs_ptr(handle).is_null());
            assert_eq!(air_layout_text_out_len(handle), 0);
            assert!(air_layout_text_out_ptr(handle).is_null());

            with_wasm_session(handle, |slot| {
                let mut h = header(2, 2, 1);
                h.viewport_w = 1000.0;
                h.viewport_h = 300.0;
                h.font_asset_id = 1;
                slot.session
                    .register_font_asset(1, PIPELINE_FONT)
                    .map_err(|error| error)?;
                let styles = vec![pipeline_root_style(), pipeline_text_style("normal", 0.0, 0)];
                let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
                slot.session
                    .set_tree(&h, columns_from(&specs), styles)
                    .map_err(|error| error)?;
                slot.session
                    .stage_text_run(0, V2AbiTextRunInput::utf8("ab"))
                    .map_err(|error| error)?;
                slot.session.relayout(&h, &[]).map_err(|error| error)?;
                Ok(())
            })
            .expect("FFI session populated");

            let count = air_layout_glyphs_count(handle);
            assert_eq!(count, 2);
            let ptr = air_layout_glyphs_ptr(handle);
            assert!(!ptr.is_null());
            let first = unsafe { std::ptr::read_unaligned(ptr as *const LayoutGlyphRow) };
            assert_eq!(first.node_row, 1);
            assert_eq!(first.code_point, 0x61);
            assert_eq!(first.font_asset_id, 1);
            let text_len = air_layout_text_out_len(handle);
            assert_eq!(text_len, 2);
            let text_ptr = air_layout_text_out_ptr(handle);
            assert!(!text_ptr.is_null());
            let bytes = unsafe { std::slice::from_raw_parts(text_ptr, text_len as usize) };
            assert_eq!(std::str::from_utf8(bytes).unwrap(), "ab");

            // Pointer content stays stable until a mutating call; a relayout with new text updates it.
            with_wasm_session(handle, |slot| {
                slot.session
                    .stage_text_run(0, V2AbiTextRunInput::utf8("xyz"))
                    .map_err(|error| error)?;
                let h = current_header(&slot.session);
                slot.session.relayout(&h, &[]).map_err(|error| error)?;
                Ok(())
            })
            .expect("relayout after text update");
            assert_eq!(air_layout_glyphs_count(handle), 3);
            let text_len2 = air_layout_text_out_len(handle);
            let text_ptr2 = air_layout_text_out_ptr(handle);
            let bytes2 = unsafe { std::slice::from_raw_parts(text_ptr2, text_len2 as usize) };
            assert_eq!(std::str::from_utf8(bytes2).unwrap(), "xyz");

            // Session isolation across two live FFI handles: each keeps its own
            // glyph/text buffers and freeing one leaves the other intact.
            let handle2 = air_layout_session_new();
            assert_ne!(handle2, 0);
            assert_ne!(handle2, handle);
            assert_eq!(
                air_layout_set_text_options(handle2, V2_TEXT_OPT_EMIT_GLYPHS),
                V2_ABI_ERR_OK
            );
            with_wasm_session(handle2, |slot| {
                let mut h = header(2, 2, 1);
                h.viewport_w = 1000.0;
                h.viewport_h = 300.0;
                h.font_asset_id = 1;
                slot.session
                    .register_font_asset(1, PIPELINE_FONT)
                    .map_err(|error| error)?;
                let styles = vec![pipeline_root_style(), pipeline_text_style("normal", 0.0, 0)];
                let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
                slot.session
                    .set_tree(&h, columns_from(&specs), styles)
                    .map_err(|error| error)?;
                slot.session
                    .stage_text_run(0, V2AbiTextRunInput::utf8("z"))
                    .map_err(|error| error)?;
                slot.session.relayout(&h, &[]).map_err(|error| error)?;
                Ok(())
            })
            .expect("second FFI session populated");
            assert_eq!(air_layout_glyphs_count(handle2), 1);
            assert_eq!(air_layout_glyphs_count(handle), 3);
            let text_ptr_h2 = air_layout_text_out_ptr(handle2);
            let bytes_h2 =
                unsafe { std::slice::from_raw_parts(text_ptr_h2, air_layout_text_out_len(handle2) as usize) };
            assert_eq!(std::str::from_utf8(bytes_h2).unwrap(), "z");
            air_layout_session_free(handle2);
            assert_eq!(air_layout_glyphs_count(handle2), 0);
            assert_eq!(air_layout_glyphs_count(handle), 3);

            // Invalid flags leave the output untouched.
            assert_eq!(
                air_layout_set_text_options(handle, 1 << 5),
                V2_ABI_ERR_INVALID_TEXT_OPTIONS
            );
            assert_eq!(air_layout_glyphs_count(handle), 3);

            // Setting options to 0 clears glyphs/text until the next relayout.
            assert_eq!(air_layout_set_text_options(handle, 0), V2_ABI_ERR_OK);
            assert_eq!(air_layout_glyphs_count(handle), 0);
            assert!(air_layout_glyphs_ptr(handle).is_null());
            assert_eq!(air_layout_text_out_len(handle), 0);
            assert!(air_layout_text_out_ptr(handle).is_null());

            air_layout_session_free(handle);
            assert_eq!(air_layout_glyphs_count(handle), 0);
            assert!(air_layout_glyphs_ptr(handle).is_null());
            assert_eq!(air_layout_text_out_len(handle), 0);
            assert!(air_layout_text_out_ptr(handle).is_null());
            assert_eq!(
                air_layout_set_text_options(handle, 0),
                V2_ABI_ERR_INVALID_HANDLE
            );
        }

        #[test]
        fn abi_v2_flags_zero_and_emit_only_keep_v1_output_bytes() {
            let build_v1 = |options: Option<u32>| {
                let mut session = V2AbiSession::new();
                session.register_font_asset(1, PIPELINE_FONT).expect("font");
                if let Some(flags) = options {
                    session.set_text_options(flags).expect("options");
                }
                let styles = vec![pipeline_root_style(), pipeline_text_style("normal", 0.0, 0)];
                let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
                let mut h = header(2, 2, 1);
                h.viewport_w = 1000.0;
                h.viewport_h = 300.0;
                h.font_asset_id = 1;
                session
                    .set_tree(&h, columns_from(&specs), styles)
                    .expect("tree");
                session
                    .stage_text_run(0, V2AbiTextRunInput::utf8("AV"))
                    .expect("run");
                relayout_now(&mut session);
                session
            };
            let baseline = build_v1(None);
            let zero = build_v1(Some(0));
            let emit_only = build_v1(Some(V2_TEXT_OPT_EMIT_GLYPHS));
            assert_eq!(baseline.output_bytes(), zero.output_bytes());
            assert_eq!(baseline.lines_bytes(), zero.lines_bytes());
            assert_eq!(baseline.output_digest(), zero.output_digest());
            assert_eq!(baseline.state_hash(), zero.state_hash());
            assert_eq!(zero.glyph_row_count(), 0);
            assert!(zero.text_out().is_empty());

            // EMIT_GLYPHS alone leaves the rich/lines outputs byte-identical.
            assert_eq!(baseline.output_bytes(), emit_only.output_bytes());
            assert_eq!(baseline.lines_bytes(), emit_only.lines_bytes());
            assert_eq!(emit_only.glyph_row_count(), 2);
            assert_eq!(std::str::from_utf8(emit_only.text_out()).unwrap(), "AV");
            let glyphs = emit_only.glyph_rows();
            close(glyphs[0].advance, 11.0, 1.0e-4, "A advance");
            close(glyphs[1].advance, 11.0, 1.0e-4, "V kerned advance");
            close(glyphs[0].x, 0.0, 1.0e-4, "initial pen x");
            close(glyphs[1].x - glyphs[0].x, 11.0, 1.0e-4, "pen advance");
            assert_ne!(glyphs[0].flags & V2_ABI_GLYPH_FLAG_SPACING_TAIL, 0);
        }

        #[test]
        fn abi_v2_pipeline_requires_font_asset_and_missing_glyph_fails_closed() {
            // RUST_PIPELINE without a registered FontAsset fails with code 23.
            let mut root = pipeline_root_style();
            set_width(&mut root, 1000.0);
            let mut text_style = pipeline_text_style("normal", 0.0, 0);
            set_width(&mut text_style, 1000.0);
            let styles = vec![root, text_style];
            let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
            let mut session = V2AbiSession::new();
            let mut h = header(2, 2, 1);
            h.viewport_w = 1000.0;
            h.viewport_h = 300.0;
            session
                .set_tree(&h, columns_from(&specs), styles.clone())
                .expect("tree");
            session
                .stage_text_run(
                    0,
                    V2AbiTextRunInput::utf8("ab")
                        .with_advances(vec![10.0, 10.0])
                        .with_metrics(metrics_20()),
                )
                .expect("stage explicit");
            session
                .set_text_options(V2_TEXT_OPT_RUST_PIPELINE)
                .expect("options");
            let error = session.relayout(&h, &[]).expect_err("pipeline needs FontAsset");
            assert_eq!(error.code(), V2_ABI_ERR_FONT_ASSET_MISSING);
            assert_eq!(session.glyph_row_count(), 0);

            // EMIT_GLYPHS alone uses explicit advances and emits glyph rows.
            session.set_text_options(V2_TEXT_OPT_EMIT_GLYPHS).expect("emit only");
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 2);
            let glyphs = session.glyph_rows();
            close(glyphs[0].advance, 10.0, 1.0e-4, "explicit advance 0");
            close(glyphs[1].advance, 10.0, 1.0e-4, "explicit advance 1");
            assert_eq!(glyphs[0].font_asset_id, V2_ABI_FONT_ASSET_NONE);
            assert_eq!(glyphs[0].face_slot, 0);

            // Missing glyph under RUST_PIPELINE fails closed with code 25 (never emits MISSING flag).
            let mut missing = pipeline_session_with_text(
                "A中",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
            );
            let error = missing
                .relayout(&current_header(&missing), &[])
                .expect_err("single face lacks U+4E2D");
            assert_eq!(error.code(), V2_ABI_ERR_FONT_ADVANCE);
            assert_eq!(missing.glyph_row_count(), 0);
        }

        #[test]
        fn abi_v2_ellipsis_virtual_glyph_slot() {
            use crate::layout::side_tables::{
                SIDE_FIELD_TEXT_OVERFLOW, SIDE_TEXT_OVERFLOW_ELLIPSIS,
            };
            let mut root = auto_block();
            set_width(&mut root, 32.0);
            set_enum_word(
                &mut root,
                TYPED_STYLE_WORD_OVERFLOW,
                &TYPED_STYLE_OVERFLOW_KEYWORDS,
                "hidden",
            );
            let mut text_style = words();
            set_display(&mut text_style, "inline-block");
            set_enum_word(
                &mut text_style,
                TYPED_STYLE_WORD_WHITE_SPACE,
                &TYPED_STYLE_WHITE_SPACE_KEYWORDS,
                "nowrap",
            );
            let styles = vec![root, text_style];
            let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
            let mut session = build_session_with(
                styles,
                &specs,
                &[(0, run_advances("abcdef", &[10.0; 6]))],
                1,
                (300.0, 200.0),
            );
            session
                .set_text_options(V2_TEXT_OPT_EMIT_GLYPHS)
                .expect("options");
            let stream = side_stream_abi(&[(
                1,
                vec![(
                    SIDE_FIELD_TEXT_OVERFLOW,
                    vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, 10.0f32.to_bits()],
                )],
            )]);
            session.set_side_tables_words(&stream).expect("side tables");
            relayout_now(&mut session);
            let lines = session.output_lines();
            assert_eq!(lines.len(), 1);
            let line = &lines[0];
            assert_ne!(line.flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
            assert_eq!(line.start_char, 0);
            assert_eq!(line.end_char, 3, "2 kept chars + ellipsis slot");
            let glyphs = session.glyph_rows();
            assert_eq!(glyphs.len(), 3);
            for (index, glyph) in glyphs.iter().enumerate() {
                assert_eq!(glyph.cluster_index, index as u32);
                assert_eq!(glyph.code_point, if index < 2 { 0x61 + index as u32 } else { 0x2026 });
                assert_eq!(glyph.flags & V2_ABI_GLYPH_FLAG_ELLIPSIS != 0, index == 2);
            }
            let ellipsis = &glyphs[2];
            assert_eq!(ellipsis.char_start, 2);
            assert_eq!(ellipsis.char_end, 3);
            close(ellipsis.advance, 10.0, 1.0e-4, "ellipsis advance");
            close(ellipsis.x - glyphs[0].x, 20.0, 1.0e-4, "ellipsis pen x");
            assert_eq!(ellipsis.text_byte_start, ellipsis.text_byte_end);
            assert_eq!(ellipsis.text_byte_start, 2, "empty byte range at kept prefix end");
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "abcdef");
            assert_eq!(session.text_out().len(), 6);

            // Option off: no glyph rows / text_out while line contract stays the same.
            session.set_text_options(0).expect("off");
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 0);
            assert!(session.text_out().is_empty());
            assert_eq!(session.output_lines()[0].end_char, 3);
            assert_ne!(
                session.output_lines()[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS,
                0
            );
        }

        #[test]
        fn abi_v2_empty_text_and_delta_text_update_glyphs() {
            let mut empty = pipeline_session_with_text(
                "",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
            );
            relayout_now(&mut empty);
            assert_eq!(empty.glyph_row_count(), 0);
            assert!(empty.text_out().is_empty());

            let mut session = pipeline_session_with_text(
                "a b",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
            );
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 3);
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "a b");
            let mut delta = V2AbiDelta::default();
            delta
                .text_run_updates
                .push((0, V2AbiTextRunInput::utf8("xyz")));
            session.apply_delta(delta).expect("delta");
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 3);
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "xyz");
            let glyphs = session.glyph_rows();
            assert_eq!(glyphs[0].code_point, 0x78);
            assert_eq!(glyphs[2].code_point, 0x7a);
            assert_eq!(glyphs[2].text_byte_end, 3);
        }

        #[test]
        fn abi_v2_side_table_word_spacing_and_tabular_validation() {
            let mut session = V2AbiSession::new();
            let bad_word_spacing = side_stream_abi(&[(
                1,
                vec![(SIDE_FIELD_WORD_SPACING, vec![f32::NAN.to_bits()])],
            )]);
            assert_eq!(
                session.set_side_tables_words(&bad_word_spacing).unwrap_err().code(),
                V2_ABI_ERR_INVALID_RECORD
            );
            for mask in [0x200u32, 0x1 | FONT_VARIANT_NUMERIC_TABULAR, (1 << 3) | FONT_VARIANT_NUMERIC_TABULAR, (1 << 5) | (1 << 6)] {
                let bad = side_stream_abi(&[(
                    1,
                    vec![(SIDE_FIELD_FONT_VARIANT_NUMERIC, vec![mask])],
                )]);
                assert_eq!(
                    session.set_side_tables_words(&bad).unwrap_err().code(),
                    V2_ABI_ERR_INVALID_RECORD,
                    "mask {mask:#x} must be rejected"
                );
            }
            // Valid fields parse.
            let good = side_stream_abi(&[(
                1,
                vec![
                    (SIDE_FIELD_WORD_SPACING, vec![(-1.5f32).to_bits()]),
                    (SIDE_FIELD_FONT_VARIANT_NUMERIC, vec![FONT_VARIANT_NUMERIC_TABULAR]),
                ],
            )]);
            session.set_side_tables_words(&good).expect("valid side table fields");
        }

        #[test]
        fn abi_v2_output_digest_tracks_glyphs_and_atomic_failure() {
            let mut session = pipeline_session_with_text(
                "ab",
                V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS,
                PIPELINE_FONT,
            );
            relayout_now(&mut session);
            let digest_with_glyphs = session.output_digest();
            let state_with_options = session.state_hash();

            // Failed relayout keeps state + output digest unchanged (glyphs included).
            let bad_header = V2AbiHeader {
                node_count: 3,
                ..current_header(&session)
            };
            assert!(session.relayout(&bad_header, &[]).is_err());
            assert_eq!(session.output_digest(), digest_with_glyphs);
            assert_eq!(session.state_hash(), state_with_options);
            assert_eq!(session.glyph_row_count(), 2);

            // Turning EMIT_GLYPHS off changes the digest (glyph buffer differs).
            session.set_text_options(V2_TEXT_OPT_RUST_PIPELINE).expect("pipeline only");
            relayout_now(&mut session);
            assert_eq!(session.glyph_row_count(), 0);
            assert_ne!(session.output_digest(), digest_with_glyphs);
        }

        // -----------------------------------------------------------------
        // M271: soft-hyphen line-end replacement / justify / ellipsis
        // -----------------------------------------------------------------
        fn m271_text_style(width: f32, white_space: &str, align: Option<&str>) -> Vec<u32> {
            let mut style = words();
            set_display(&mut style, "block");
            set_width(&mut style, width);
            set_scalar(
                &mut style,
                TYPED_STYLE_WORD_FONT_SIZE_KIND,
                TYPED_STYLE_WORD_FONT_SIZE_VALUE,
                16.0,
            );
            style[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
            style[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 17.0f32.to_bits();
            style[TYPED_STYLE_WORD_WHITE_SPACE] = code_of(&TYPED_STYLE_WHITE_SPACE_KEYWORDS, white_space);
            if let Some(align) = align {
                style[crate::style::TYPED_STYLE_WORD_TEXT_ALIGN] =
                    code_of(&crate::style::TYPED_STYLE_TEXT_ALIGN_KEYWORDS, align);
            }
            style
        }

        fn m271_pipeline_text_session(
            text: &str,
            width: f32,
            white_space: &str,
            align: Option<&str>,
            font_bytes: &[u8],
            side_fields: Vec<(u32, Vec<u32>)>,
        ) -> V2AbiSession {
            let mut session = V2AbiSession::new();
            session
                .register_font_asset(1, font_bytes)
                .expect("register font asset");
            session
                .set_text_options(V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS)
                .expect("text options");
            let styles = vec![pipeline_root_style(), m271_text_style(width, white_space, align)];
            let specs = [spec(-1, 0, 1), text_spec(0, 1, 2)];
            let mut h = header(2, 2, 1);
            h.viewport_w = 1000.0;
            h.viewport_h = 300.0;
            h.font_asset_id = 1;
            session
                .set_tree(&h, columns_from(&specs), styles)
                .expect("set_tree succeeds");
            session
                .stage_text_run(0, V2AbiTextRunInput::utf8(text))
                .expect("stage text run");
            if !side_fields.is_empty() {
                let stream = side_stream_abi(&[(1, side_fields)]);
                session.set_side_tables_words(&stream).expect("side tables");
            }
            session
        }

        #[test]
        fn m271_soft_hyphen_line_end_replacement_glyphs() {
            // Pipeline font at 16px: a=7, b=8, hyphen U+002D=5, U+00AD is a hidden
            // zero-width format glyph; kern(a,b) = -0.5.
            let mut session = m271_pipeline_text_session(
                "aaaa\u{ad}bb",
                40.0,
                "normal",
                None,
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut session);
            let lines = session.output_lines();
            assert_eq!(lines.len(), 2, "soft wrap after the soft hyphen");
            assert_ne!(
                lines[0].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN,
                0,
                "line 0 renders the hyphen"
            );
            assert_eq!(lines[0].flags & V2_ABI_LINE_FLAG_JUSTIFY, 0);
            assert_eq!((lines[0].start_char, lines[0].end_char), (0, 5));
            close(lines[0].w, 33.0, 1.0e-3, "line 0 width = 28 content + 5 hyphen");
            assert_eq!(lines[1].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN, 0);
            close(lines[1].w, 15.5, 1.0e-3, "line 1 width = b(7.5) + b(8)");
            assert_eq!((lines[1].start_char, lines[1].end_char), (5, 7));

            let glyphs = session.glyph_rows();
            assert_eq!(glyphs.len(), 7, "4 a + hyphen + 2 b");
            for index in 0..4 {
                let glyph = &glyphs[index];
                assert_eq!(glyph.code_point, 0x61);
                assert_eq!(glyph.cluster_index, index as u32);
                close(glyph.advance, 7.0, 1.0e-4, "a advance");
                close(glyph.x, index as f32 * 7.0, 1.0e-4, "a pen x");
                assert_eq!(glyph.reserved0, 0);
            }
            let hyphen = &glyphs[4];
            assert_eq!(hyphen.code_point, 0x2d, "U+002D replacement glyph");
            assert_ne!(hyphen.flags & V2_ABI_GLYPH_FLAG_SOFT_HYPHEN, 0);
            assert_eq!(hyphen.flags & V2_ABI_GLYPH_FLAG_HIDDEN, 0, "hyphen is visible");
            close(hyphen.advance, 5.0, 1.0e-4, "provider hyphen advance");
            close(hyphen.x, 28.0, 1.0e-4, "hyphen pen after the kept prefix");
            assert_eq!((hyphen.char_start, hyphen.char_end), (4, 5), "source U+00AD slot");
            assert_eq!(
                (hyphen.text_byte_start, hyphen.text_byte_end),
                (4, 6),
                "source U+00AD UTF-8 bytes"
            );
            assert_eq!(hyphen.cluster_index, 4);
            assert_eq!(hyphen.face_slot, 0);
            assert_eq!(hyphen.font_asset_id, 1);
            assert_eq!(hyphen.reserved0, 0);
            assert_eq!(glyphs[5].code_point, 0x62);
            close(glyphs[5].x, 0.0, 1.0e-4, "line 1 starts at line.x");
            close(glyphs[5].advance, 7.5, 1.0e-4, "kern(a,b) applies across the hidden soft hyphen");
            close(glyphs[6].advance, 8.0, 1.0e-4, "second b advance");
            assert_eq!(std::str::from_utf8(session.text_out()).unwrap(), "aaaa\u{ad}bb");

            // Incremental relayout (warm cache) keeps identical flags and glyph rows.
            let glyphs_before: Vec<LayoutGlyphRow> = glyphs.iter().copied().collect();
            let lines_before: Vec<RichLineRow> = lines.iter().copied().collect();
            relayout_now(&mut session);
            assert_eq!(session.output_lines(), &lines_before[..], "warm relayout keeps line flags/widths");
            assert_eq!(session.glyph_rows(), &glyphs_before[..], "warm relayout keeps glyph rows");

            // M748 negative: content(28) + hyphen(5) = 33 > 32 rejects the soft-hyphen
            // breakpoint; the whole segment stays on one line with the hyphen hidden.
            let mut narrow = m271_pipeline_text_session(
                "aaaa\u{ad}bb",
                32.0,
                "normal",
                None,
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut narrow);
            let narrow_lines = narrow.output_lines();
            assert_eq!(narrow_lines.len(), 1);
            assert_eq!(narrow_lines[0].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN, 0);
            close(narrow_lines[0].w, 43.5, 1.0e-3, "whole segment width (28 + 15.5)");
            let narrow_glyphs = narrow.glyph_rows();
            assert_eq!(narrow_glyphs.len(), 7);
            assert_eq!(narrow_glyphs[4].code_point, 0xad);
            assert_ne!(narrow_glyphs[4].flags & V2_ABI_GLYPH_FLAG_HIDDEN, 0);
            assert_eq!(narrow_glyphs[4].flags & V2_ABI_GLYPH_FLAG_SOFT_HYPHEN, 0);
            close(narrow_glyphs[4].advance, 0.0, 1.0e-4, "hidden zero-width soft hyphen");

            // Paragraph-end soft hyphen: never rendered as a hyphen.
            let mut tail = m271_pipeline_text_session(
                "aaaa\u{ad}",
                100.0,
                "normal",
                None,
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut tail);
            let tail_lines = tail.output_lines();
            assert_eq!(tail_lines.len(), 1);
            assert_eq!(tail_lines[0].flags & V2_ABI_LINE_FLAG_SOFT_HYPHEN, 0);
            close(tail_lines[0].w, 28.0, 1.0e-3, "paragraph-end soft hyphen hidden");
            let tail_glyphs = tail.glyph_rows();
            assert_eq!(tail_glyphs[4].code_point, 0xad);
            assert_ne!(tail_glyphs[4].flags & V2_ABI_GLYPH_FLAG_HIDDEN, 0);
        }

        #[test]
        fn m271_justify_expansion_glyphs_and_line_flags() {
            // Pipeline font at 16px: a=7, space=4, b=8, c=6, d=7 (no adjacent kern pairs).
            let mut session = m271_pipeline_text_session(
                "aa bb cc dd",
                40.0,
                "normal",
                Some("justify"),
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut session);
            let lines = session.output_lines();
            assert_eq!(lines.len(), 2);
            assert_ne!(
                lines[0].flags & V2_ABI_LINE_FLAG_JUSTIFY,
                0,
                "line 0 is justified"
            );
            assert_eq!(lines[0].flags & V2_ABI_LINE_FLAG_FIRST, V2_ABI_LINE_FLAG_FIRST);
            assert_eq!(lines[0].flags & V2_ABI_LINE_FLAG_LAST, 0);
            close(lines[0].w, 40.0, 1.0e-3, "justified line fills the content width");
            assert_eq!(
                lines[1].flags & V2_ABI_LINE_FLAG_JUSTIFY,
                0,
                "last line is not justified"
            );
            assert_eq!(lines[1].flags & V2_ABI_LINE_FLAG_LAST, V2_ABI_LINE_FLAG_LAST);
            close(lines[1].w, 30.0, 1.0e-3, "last line natural width");

            let glyphs = session.glyph_rows();
            assert_eq!(glyphs.len(), 10, "line0: a a sp b b; line1: c c sp d d");
            let expected_x = [0.0f32, 7.0, 14.0, 24.0, 32.0];
            for (index, expected) in expected_x.iter().enumerate() {
                close(glyphs[index].x, *expected, 1.0e-3, &format!("line0 glyph {index} x"));
            }
            let space = &glyphs[2];
            assert_eq!(space.code_point, 0x20);
            assert_ne!(space.flags & V2_ABI_GLYPH_FLAG_JUSTIFY_SPACE, 0);
            close(space.advance, 4.0, 1.0e-4, "base advance stays unexpanded");
            close(
                f32::from_bits(space.reserved0),
                6.0,
                1.0e-4,
                "justify_extra in reserved0 (40-34)/1",
            );
            assert_eq!(glyphs[0].reserved0, 0);
            assert_eq!(glyphs[1].reserved0, 0);
            assert_eq!(glyphs[3].reserved0, 0);
            assert_eq!(glyphs[4].reserved0, 0);
            for pair in glyphs[0..5].windows(2) {
                let extra = f32::from_bits(pair[0].reserved0);
                close(
                    pair[1].x,
                    pair[0].x + pair[0].advance + extra,
                    1.0e-3,
                    "x[i+1] = x[i] + advance[i] + justify_extra[i]",
                );
            }
            close(
                glyphs[4].x + glyphs[4].advance,
                40.0,
                1.0e-3,
                "line 0 glyphs span the justified width",
            );
            // Line 1 is the paragraph-end line: natural spacing, no extra.
            let expected_x1 = [0.0f32, 6.0, 12.0, 16.0, 23.0];
            for (offset, expected) in expected_x1.iter().enumerate() {
                close(
                    glyphs[5 + offset].x,
                    *expected,
                    1.0e-3,
                    &format!("line1 glyph {offset} x"),
                );
            }
            for glyph in &glyphs[5..10] {
                assert_eq!(glyph.reserved0, 0, "non-justified line carries no extra");
            }
            assert_eq!(glyphs[0].line_index, 0);
            assert_eq!(glyphs[5].line_index, 1);

            // Hard break (pre-wrap newline): the line before it is a paragraph end,
            // so it must not be justified.
            let mut hard = m271_pipeline_text_session(
                "aa bb\ncc dd",
                40.0,
                "pre-wrap",
                Some("justify"),
                PIPELINE_FONT,
                Vec::new(),
            );
            relayout_now(&mut hard);
            let hard_lines = hard.output_lines();
            assert_eq!(hard_lines.len(), 2);
            assert_eq!(hard_lines[0].flags & V2_ABI_LINE_FLAG_JUSTIFY, 0);
            close(hard_lines[0].w, 34.0, 1.0e-3, "hard-break line stays natural");
            assert_eq!(hard_lines[1].flags & V2_ABI_LINE_FLAG_JUSTIFY, 0);
            close(hard_lines[1].w, 30.0, 1.0e-3, "tail line natural");
        }

        #[test]
        fn m271_ellipsis_provider_glyph_authority_contract() {
            use crate::layout::side_tables::{
                SIDE_FIELD_TEXT_OVERFLOW, SIDE_TEXT_OVERFLOW_ELLIPSIS,
            };
            // Provider FontChain covers U+2026 (12px advance): the layout kernel is the
            // flag authority and emits the virtual provider ellipsis glyph slot.
            let mut root = words();
            set_display(&mut root, "block");
            set_enum_word(&mut root, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
            set_enum_word(&mut root, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
            let mut text_style = words();
            set_display(&mut text_style, "inline-block");
            set_scalar(&mut text_style, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 16.0);
            text_style[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
            text_style[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 17.0f32.to_bits();
            set_enum_word(&mut text_style, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "nowrap");
            let specs = [spec(-1, 0, 100), text_spec(0, 1, 101)];
            let build = |font_bytes: &[u8], text: &str, root_width: f32| -> V2AbiSession {
                let mut root_style = root.clone();
                set_width(&mut root_style, root_width);
                let mut session = V2AbiSession::new();
                session.register_font_asset(1, font_bytes).expect("font");
                session
                    .set_text_options(V2_TEXT_OPT_RUST_PIPELINE | V2_TEXT_OPT_EMIT_GLYPHS)
                    .expect("options");
                let mut h = header(2, 2, 1);
                h.viewport_w = 300.0;
                h.viewport_h = 200.0;
                h.font_asset_id = 1;
                session
                    .set_tree(&h, columns_from(&specs), vec![root_style, text_style.clone()])
                    .expect("tree");
                session
                    .stage_text_run(0, V2AbiTextRunInput::utf8(text))
                    .expect("stage");
                let stream = side_stream_abi(&[(
                    1,
                    vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS])],
                )]);
                session.set_side_tables_words(&stream).expect("side tables");
                session
            };

            let mut session = build(PIPELINE_FONT, "ABCDEF", 40.0);
            relayout_now(&mut session);
            let rows = session.output_rows();
            assert_ne!(
                rows[1].flags_out & V2_ABI_FLAG_ELLIPSIS,
                0,
                "node FLAG_ELLIPSIS set from the provider ellipsis metric"
            );
            let lines = session.output_lines();
            assert_eq!(lines.len(), 1);
            assert_ne!(
                lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS,
                0,
                "line ellipsis flag"
            );
            assert_eq!(
                (lines[0].start_char, lines[0].end_char),
                (0, 3),
                "2 kept chars + reserved virtual slot"
            );
            close(lines[0].w, 40.0, 1.0e-3, "line box truncated to parent content width");
            let glyphs = session.glyph_rows();
            assert_eq!(glyphs.len(), 3, "A, B + virtual provider ellipsis glyph");
            assert_eq!(glyphs[0].code_point, 0x41);
            close(glyphs[0].advance, 11.0, 1.0e-4, "A advance");
            assert_eq!(glyphs[1].code_point, 0x42);
            close(glyphs[1].x, 11.0, 1.0e-4, "B pen");
            close(glyphs[1].advance, 10.0, 1.0e-4, "B advance");
            let ellipsis = &glyphs[2];
            assert_eq!(ellipsis.code_point, 0x2026, "provider ellipsis glyph U+2026");
            assert_ne!(ellipsis.flags & V2_ABI_GLYPH_FLAG_ELLIPSIS, 0);
            assert_eq!(ellipsis.flags & V2_ABI_GLYPH_FLAG_HIDDEN, 0);
            close(ellipsis.advance, 12.0, 1.0e-4, "provider U+2026 advance");
            close(ellipsis.x, 21.0, 1.0e-4, "ellipsis pen after kept prefix");
            assert_eq!((ellipsis.char_start, ellipsis.char_end), (2, 3), "reserved slot");
            assert_eq!(
                (ellipsis.text_byte_start, ellipsis.text_byte_end),
                (2, 2),
                "empty byte range at kept prefix end"
            );
            assert_eq!(ellipsis.font_asset_id, 1);
            assert_eq!(ellipsis.face_slot, 0);
            assert_eq!(ellipsis.reserved0, 0);

            // Negative: provider chain without U+2026 (fallback fixture covers only
            // U+4E2D / U+1F600) and no AIRS advance hint -> fail-safe, no flags, no glyph.
            let mut no_ellipsis = build(FALLBACK_FONT, "中中中", 30.0);
            relayout_now(&mut no_ellipsis);
            let no_rows = no_ellipsis.output_rows();
            assert_eq!(
                no_rows[1].flags_out & V2_ABI_FLAG_ELLIPSIS,
                0,
                "no ellipsis flag without a measurable provider ellipsis glyph"
            );
            let no_lines = no_ellipsis.output_lines();
            assert_eq!(no_lines[0].flags & V2_ABI_LINE_FLAG_ELLIPSIS, 0);
            close(no_lines[0].w, 46.5, 1.0e-3, "fail-safe keeps the full natural width");
            let codes: Vec<u32> = no_ellipsis.glyph_rows().iter().map(|g| g.code_point).collect();
            assert_eq!(codes, vec![0x4e2d, 0x4e2d, 0x4e2d]);
        }
    }

    #[cfg(feature = "abi-v3")]
    mod abi_v3_handoff_tests {
        use super::*;

        fn ust1_words(column_px: f32, canonical: bool) -> Vec<u32> {
            let mut track = audit_ust1::TrackNode::simple(2);
            track.unit = 1;
            track.value = column_px;
            let grid_row = audit_ust1::GridTracksRow {
                axis: 1,
                tracks: vec![track],
                auto_flow: 2,
                grid_flags: 1,
                ..audit_ust1::GridTracksRow::default()
            };
            let table_row = audit_ust1::TableStylesRow {
                table_layout: 2,
                border_collapse: 2,
                border_spacing_x: audit_ust1::Length::new(1, 5.0, 0.0),
                border_spacing_y: audit_ust1::Length::new(1, 3.0, 0.0),
                border_spacing_count: 2,
                caption_side: 2,
                empty_cells: 2,
            };
            let transform_row = audit_ust1::TransformRow {
                matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                translate_percent_x: 10.0,
                ..audit_ust1::TransformRow::default()
            };
            let doc = audit_ust1::Ust1Document {
                style_count: 0,
                strings: Vec::new(),
                tables: audit_ust1::SideTables {
                    grid_tracks: vec![grid_row],
                    table_styles: vec![table_row],
                    transforms: vec![transform_row],
                    ..audit_ust1::SideTables::default()
                },
            };
            let bytes = if canonical {
                audit_ust1::encode_canonical(&doc).expect("canonical encode")
            } else {
                audit_ust1::encode(&doc).expect("encode")
            };
            assert_eq!(bytes.len() % 4, 0);
            bytes
                .chunks_exact(4)
                .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
                .collect()
        }

        fn session_hashes(handle: u32) -> (u64, u64) {
            with_wasm_session_ref(handle, |slot| {
                (slot.session.state_hash(), slot.session.output_digest())
            })
            .expect("session handle alive")
        }

        fn ffi_set_tree_from_segments_arena(
            handle: u32,
            hdr: &V2AbiHeader,
            cols: &V2OwnedTreeColumns,
            segment_id: u32,
        ) -> u32 {
            let mut arena = TestArena::new();
            let header = arena.put(*hdr) as *const V2AbiHeader;
            let parent_index = arena.put_slice(&cols.parent_index);
            let style_id = arena.put_slice(&cols.style_id);
            let flags = arena.put_slice(&cols.flags);
            let text_run_id = arena.put_slice(&cols.text_run_id);
            let intrinsic_w = arena.put_slice(&cols.intrinsic_w);
            let intrinsic_h = arena.put_slice(&cols.intrinsic_h);
            let col_span = arena.put_slice(&cols.col_span);
            let row_span = arena.put_slice(&cols.row_span);
            let external_node_id = arena.put_slice(&cols.external_node_id);
            air_layout_set_tree_from_segments(
                handle,
                header,
                parent_index,
                style_id,
                flags,
                text_run_id,
                intrinsic_w,
                intrinsic_h,
                col_span,
                row_span,
                external_node_id,
                segment_id,
            )
        }

        fn publish_rows(words: &[u32], owner: u32, generation: u32, align: u32) -> u32 {
            audit_arena::handoff::publish(
                audit_arena::ArenaSlot::Style,
                audit_arena::handoff::OWNER_NS_STYLE,
                owner,
                generation,
                audit_arena::handoff::KIND_STYLE_ROWS,
                words.as_ptr() as *const u8,
                (words.len() * 4) as u32,
                align,
            )
            .expect("publish STYLE_ROWS")
        }

        fn publish_ust1(words: &[u32], owner: u32, generation: u32) -> u32 {
            audit_arena::handoff::publish(
                audit_arena::ArenaSlot::Style,
                audit_arena::handoff::OWNER_NS_STYLE,
                owner,
                generation,
                audit_arena::handoff::KIND_STYLE_UST1,
                words.as_ptr() as *const u8,
                (words.len() * 4) as u32,
                4,
            )
            .expect("publish STYLE_UST1")
        }

        #[test]
        fn m242_handoff_failures_leave_session_state_and_output_digest_bit_identical() {
            audit_arena::handoff::reset_thread_for_test();
            let handle = air_layout_session_new();
            assert_ne!(handle, 0);
            let hdr = header(1, 1, 0);
            let cols = columns_from(&[spec(-1, 0, 7)]);
            let styles = vec![block(120.0, 40.0)];
            let flat: Vec<u32> = styles.iter().flat_map(|row| row.iter().copied()).collect();
            assert_eq!(ffi_set_tree_arena(handle, &hdr, &cols, &flat), V2_ABI_ERR_OK);
            assert_eq!(ffi_relayout_arena(handle, &hdr, &[]), V2_ABI_ERR_OK);
            let baseline = session_hashes(handle);

            let ust1 = ust1_words(100.0, false);
            let canonical = ust1_words(100.0, true);
            let airs = vec![0x4149_5253u32, 1, 0];
            let ust1_seg = publish_ust1(&ust1, 71, 1);
            let canonical_seg = publish_ust1(&canonical, 72, 1);
            let airs_seg = publish_ust1(&airs, 73, 1);
            let short_seg = audit_arena::handoff::publish(
                audit_arena::ArenaSlot::Style,
                audit_arena::handoff::OWNER_NS_STYLE,
                74,
                1,
                audit_arena::handoff::KIND_STYLE_ROWS,
                flat.as_ptr() as *const u8,
                (flat.len() * 4 - 4) as u32,
                4,
            )
            .expect("publish short STYLE_ROWS");
            let misaligned_seg = publish_rows(&flat, 75, 1, 2);
            let stale_seg = publish_rows(&flat, 76, 1, 4);
            let _fresh_seg = publish_rows(&flat, 76, 2, 4);

            let failures: [(&str, u32, u32); 8] = [
                (
                    "set_tree invalid id",
                    ffi_set_tree_from_segments_arena(handle, &hdr, &cols, 0),
                    45,
                ),
                (
                    "set_tree wrong kind",
                    ffi_set_tree_from_segments_arena(handle, &hdr, &cols, ust1_seg),
                    46,
                ),
                (
                    "set_tree len mismatch",
                    ffi_set_tree_from_segments_arena(handle, &hdr, &cols, short_seg),
                    47,
                ),
                (
                    "set_tree misaligned",
                    ffi_set_tree_from_segments_arena(handle, &hdr, &cols, misaligned_seg),
                    48,
                ),
                (
                    "set_tree stale generation",
                    ffi_set_tree_from_segments_arena(handle, &hdr, &cols, stale_seg),
                    49,
                ),
                (
                    "side tables canonical",
                    air_layout_set_side_tables_ust1_from_segment(handle, canonical_seg),
                    V2_ABI_ERR_INVALID_RECORD,
                ),
                (
                    "side tables AIRS",
                    air_layout_set_side_tables_ust1_from_segment(handle, airs_seg),
                    V2_ABI_ERR_INVALID_RECORD,
                ),
                (
                    "set_tree bad header",
                    {
                        let mut bad = hdr;
                        bad.abi_version = 1;
                        ffi_set_tree_from_segments_arena(handle, &bad, &cols, ust1_seg)
                    },
                    V2_ABI_ERR_INVALID_ABI_VERSION,
                ),
            ];
            for (label, status, expected) in failures {
                assert_eq!(status, expected, "{label}");
                assert_eq!(session_hashes(handle), baseline, "{label}: state unchanged");
            }

            // Wrong-kind STYLE_ROWS segment for the UST1 consumer (live owner 77):
            // maps KindMismatch (46) atomically.
            let rows_for_ust1 = publish_rows(&flat, 77, 1, 4);
            assert_eq!(
                air_layout_set_side_tables_ust1_from_segment(handle, rows_for_ust1),
                46
            );
            assert_eq!(session_hashes(handle), baseline, "side tables wrong kind");

            // Valid non-canonical UST1 segment commits and changes the state hash.
            assert_eq!(
                air_layout_set_side_tables_ust1_from_segment(handle, ust1_seg),
                V2_ABI_ERR_OK
            );
            let after_side_tables = session_hashes(handle);
            assert_ne!(
                after_side_tables.0, baseline.0,
                "side tables change state hash"
            );
            assert_eq!(
                after_side_tables.1, baseline.1,
                "side tables keep output digest"
            );

            // A subsequent failure keeps the new state bit-identical.
            assert_eq!(
                air_layout_set_side_tables_ust1_from_segment(handle, canonical_seg),
                V2_ABI_ERR_INVALID_RECORD
            );
            assert_eq!(
                session_hashes(handle),
                after_side_tables,
                "canonical keeps state"
            );

            // Valid STYLE_ROWS segment commits a new tree and clears outputs.
            let new_cols = columns_from(&[spec(-1, 0, 8)]);
            let new_styles = vec![block(80.0, 30.0)];
            let new_flat: Vec<u32> = new_styles
                .iter()
                .flat_map(|row| row.iter().copied())
                .collect();
            let rows_seg = publish_rows(&new_flat, 78, 1, 4);
            assert_eq!(
                ffi_set_tree_from_segments_arena(handle, &hdr, &new_cols, rows_seg),
                V2_ABI_ERR_OK
            );
            let after_commit = session_hashes(handle);
            assert_ne!(
                after_commit.0, after_side_tables.0,
                "tree commit changes state hash"
            );
            assert_ne!(
                after_commit.1, after_side_tables.1,
                "tree commit clears output"
            );

            // Failed commit after the successful one leaves state + output digest intact.
            assert_eq!(
                ffi_set_tree_from_segments_arena(handle, &hdr, &new_cols, misaligned_seg),
                48
            );
            assert_eq!(
                session_hashes(handle),
                after_commit,
                "failed commit keeps state"
            );

            air_layout_session_free(handle);
        }
    }

    #[cfg(feature = "abi-v3")]
    mod abi_v3_handoff_producer_tests {
        use super::*;

        #[test]
        fn m247_output_generation_bumps_per_successful_relayout_and_survives_failures() {
            let mut session = V2AbiSession::new();
            assert_eq!(session.output_generation(), 0);
            let hdr = header(3, 2, 0);
            let specs = [spec(-1, 0, 10), spec(0, 1, 11), spec(0, 1, 12)];
            let styles = vec![block(300.0, 200.0), block(120.0, 30.0)];
            session
                .set_tree(&hdr, columns_from(&specs), styles)
                .expect("set_tree");
            assert_eq!(session.output_generation(), 0, "no output yet");
            assert!(session.tree_links_words().is_empty());
            assert!(session.children_csr_words().is_empty());
            relayout_now(&mut session);
            assert_eq!(session.output_generation(), 1);
            assert_eq!(
                session.tree_links_words().len(),
                3 * V2_ABI_TREE_LINK_STRIDE_WORDS
            );
            assert_eq!(session.children_csr_words(), &[1, 2]);
            // Failed relayout leaves output_generation and tree links untouched.
            let mut bad = current_header(&session);
            bad.viewport_w = f32::NAN;
            assert!(session.relayout(&bad, &[]).is_err());
            assert_eq!(session.output_generation(), 1);
            assert_eq!(
                session.tree_links_words().len(),
                3 * V2_ABI_TREE_LINK_STRIDE_WORDS
            );
            relayout_now(&mut session);
            assert_eq!(session.output_generation(), 2);
            // set_tree clears output and tree links; next relayout bumps again.
            let hdr2 = header(1, 1, 0);
            session
                .set_tree(&hdr2, columns_from(&[spec(-1, 0, 20)]), vec![block(50.0, 20.0)])
                .expect("set_tree2");
            assert_eq!(session.output_generation(), 2);
            assert!(session.tree_links_words().is_empty());
            assert!(session.children_csr_words().is_empty());
            relayout_now(&mut session);
            assert_eq!(session.output_generation(), 3);
            assert_eq!(
                session.tree_links_words().len(),
                V2_ABI_TREE_LINK_STRIDE_WORDS
            );
        }

        #[test]
        fn m247_tree_link_words_match_columns_csr_and_output_rects() {
            let mut session = V2AbiSession::new();
            let hdr = header(4, 2, 1);
            let specs = [
                spec(-1, 0, 100),
                spec(0, 1, 101),
                text_spec(0, 1, 102),
                spec(1, 1, 103),
            ];
            let styles = vec![block(300.0, 200.0), block(120.0, 30.0)];
            session
                .set_tree(&hdr, columns_from(&specs), styles)
                .expect("set_tree");
            session
                .stage_text_run(
                    0,
                    V2AbiTextRunInput {
                        encoding: V2AbiTextEncoding::Utf8,
                        bytes: b"ab".to_vec(),
                        font_asset_id: None,
                        font_size_px: None,
                        apply_kerning: true,
                        advances: Some(vec![5.0, 5.0]),
                        metrics: Some(V2AbiTextMetrics {
                            ascent: 12.0,
                            descent: 4.0,
                            normal_line_height: 20.0,
                            line_ascent: Some(12.0),
                            line_box_height: Some(20.0),
                            trim_width: None,
                            x_height: Some(6.0),
                        }),
                    },
                )
                .expect("stage text run");
            relayout_now(&mut session);
            let links = session.tree_links_words().to_vec();
            assert_eq!(links.len(), 4 * V2_ABI_TREE_LINK_STRIDE_WORDS);
            assert_eq!(session.children_csr_words(), &[1, 2, 3]);
            let rows = session.output_rows().to_vec();
            let expected: [[u32; 7]; 4] = [
                [u32::MAX, 0, 2, 100, 0, NONE_TEXT_RUN, 0],
                [0, 2, 1, 101, 1, NONE_TEXT_RUN, 0],
                [0, 3, 0, 102, 1, 0, 1],
                [1, 3, 0, 103, 1, NONE_TEXT_RUN, 0],
            ];
            for (row, node) in expected.iter().enumerate() {
                let base = row * V2_ABI_TREE_LINK_STRIDE_WORDS;
                assert_eq!(&links[base..base + 7], node, "row {row} link words");
                assert_eq!(links[base + 7], 1, "row {row} has_rect");
                for k in 0..4 {
                    assert_eq!(
                        links[base + 8 + k],
                        rows[row].rect_border[k].to_bits(),
                        "row {row} rect border word {k}"
                    );
                }
            }

            // Pseudo expansion (rows != base node count) clears the tree link
            // buffers so publish fails closed; clearing pseudo specs rebuilds them.
            let mut pseudo = vec![OriginPseudoSpecs::default(); 4];
            pseudo[0].before = Some(PseudoBoxSpec {
                style_id: 1,
                text_run_id: None,
                display_none: false,
                flags_extra: 0,
                intrinsic_w: 0.0,
                intrinsic_h: 0.0,
            });
            session.set_pseudo_specs(&pseudo).expect("pseudo specs");
            relayout_now(&mut session);
            assert_eq!(session.output_rows().len(), 5);
            assert!(session.tree_links_words().is_empty());
            assert!(session.children_csr_words().is_empty());
            session.clear_pseudo_specs();
            relayout_now(&mut session);
            assert_eq!(session.output_rows().len(), 4);
            assert_eq!(
                session.tree_links_words().len(),
                4 * V2_ABI_TREE_LINK_STRIDE_WORDS
            );
            assert_eq!(session.children_csr_words(), &[1, 2, 3]);
        }

        #[test]
        fn m247_sticky_and_pseudo_words_are_4_byte_aligned_le_bytes() {
            let mut session = V2AbiSession::new();
            let hdr = header(2, 2, 0);
            // Pseudo words are always emitted per output row; sticky words stay
            // empty here. Both are Vec<u32>-backed (4-byte aligned).
            let specs = [spec(-1, 0, 1), spec(0, 1, 2)];
            let styles = vec![block(300.0, 200.0), block(120.0, 30.0)];
            session
                .set_tree(&hdr, columns_from(&specs), styles)
                .expect("set_tree");
            relayout_now(&mut session);
            assert_eq!(
                session.pseudo_row_words().len(),
                2 * V2_ABI_PSEUDO_STRIDE_WORDS
            );
            assert_eq!(session.pseudo_row_words().as_ptr() as usize % 4, 0);
            assert_eq!(
                session.pseudo_row_bytes(),
                words_to_le_bytes(session.pseudo_row_words())
            );
            assert_eq!(session.sticky_row_words().len(), 0);
            assert_eq!(
                session.sticky_row_bytes(),
                words_to_le_bytes(session.sticky_row_words())
            );
            assert_eq!(session.pseudo_kind_of(1), Some(0));
            assert_eq!(session.origin_row_of(1), Some(1));
        }
    }

    // -----------------------------------------------------------------
    // M591 math-expr-v1: native CSS math-expression overrides
    // -----------------------------------------------------------------

    #[cfg(feature = "math-expr-v1")]
    mod math_expr_v1_tests {
        use super::*;

        fn topic_header(node_count: u32, style_count: u32) -> V2AbiHeader {
            let mut h = header(node_count, style_count, 0);
            h.viewport_w = 300.0;
            h.viewport_h = 200.0;
            h
        }

        fn columns_from(parents: &[i32], style_ids: &[u32], externals: &[u32]) -> V2OwnedTreeColumns {
            let n = parents.len();
            let mut cols = V2OwnedTreeColumns::initialized(n);
            for row in 0..n {
                cols.parent_index[row] = parents[row];
                cols.style_id[row] = style_ids[row];
                cols.external_node_id[row] = externals[row];
            }
            cols
        }

        fn px_style(width: Option<f32>) -> Vec<u32> {
            let mut w = words();
            set_display(&mut w, "block");
            if let Some(v) = width {
                set_width(&mut w, v);
            }
            w
        }

        fn mxm1_math(records: &[(u32, u32, &str)], margins: &[(u32, [f32; 4], u32)]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&0x314d_584du32.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&(records.len() as u32).to_le_bytes());
            out.extend_from_slice(&(margins.len() as u32).to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            for (style_key, [t, r, b, l], mask) in margins {
                out.extend_from_slice(&style_key.to_le_bytes());
                for v in [t, r, b, l] {
                    out.extend_from_slice(&v.to_bits().to_le_bytes());
                }
                out.extend_from_slice(&mask.to_le_bytes());
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            for (style_key, prop, expr) in records {
                out.extend_from_slice(&style_key.to_le_bytes());
                out.extend_from_slice(&prop.to_le_bytes());
                out.extend_from_slice(&(expr.len() as u32).to_le_bytes());
                out.extend_from_slice(expr.as_bytes());
            }
            out
        }

        #[test]
        fn min_width_math_evaluates_against_container_not_viewport() {
            let mut session = V2AbiSession::new();
            let mut root = words();
            set_display(&mut root, "block");
            set_width(&mut root, 30.0);
            let child = px_style(Some(20.0));
            let cols = columns_from(&[-1, 0], &[0, 1], &[10, 11]);
            let h = topic_header(2, 2);
            session.set_tree(&h, cols, vec![root, child]).expect("set_tree");
            let mut header_now = *session.header().expect("header");
            header_now.node_count = 2;
            header_now.style_count = 2;

            session.relayout(&header_now, &[]).expect("relayout");
            assert_eq!(session.output_rows()[1].rect_border[2], 20.0, "v2 px width baseline");

            let stream = mxm1_math(&[(1, 1, "min(20px, 50%)")], &[]);
            assert_eq!(air_layout_set_math_expressions(stream.as_ptr(), stream.len() as u32), 0);
            session.relayout(&header_now, &[]).expect("relayout with math");
            assert_eq!(session.output_rows()[1].rect_border[2], 15.0, "min(20px, 50%) against 30px container");

            assert_eq!(air_layout_set_math_expressions(std::ptr::null(), 0), 0);
            session.relayout(&header_now, &[]).expect("relayout after clear");
            assert_eq!(session.output_rows()[1].rect_border[2], 20.0, "cleared override");
        }

        #[test]
        fn decode_and_reject_malformed_streams() {
            let good = mxm1_math(&[(1, 1, "min(20px, 50%)")], &[(1, [1.0, 2.0, 3.0, 4.0], 0)]);
            let rows = crate::v2_layout_driver::decode_mxm1_stream(&good).expect("valid stream");
            let row = rows.get(&1).expect("styleKey 1");
            assert_eq!(row.math[0].as_deref(), Some("min(20px, 50%)"));
            assert_eq!(row.math_mask, 1);
            assert_eq!(row.orig_margin_px, [1.0, 2.0, 3.0, 4.0]);

            let mut bad = good.clone();
            bad[0] = 88;
            assert_eq!(air_layout_set_math_expressions(bad.as_ptr(), bad.len() as u32), 57);
            let mut bad = good.clone();
            bad[4] = 9;
            assert_eq!(air_layout_set_math_expressions(bad.as_ptr(), bad.len() as u32), 58);
            let mut bad = good.clone();
            bad.push(0);
            assert_eq!(air_layout_set_math_expressions(bad.as_ptr(), bad.len() as u32), 71);
            let s = mxm1_math(&[(1, 11, "min(20px, 50%)")], &[]);
            assert_eq!(air_layout_set_math_expressions(s.as_ptr(), s.len() as u32), 66);
            let s = mxm1_math(&[(1, 1, "not-math")], &[]);
            assert_eq!(air_layout_set_math_expressions(s.as_ptr(), s.len() as u32), 70);
            assert_eq!(air_layout_set_math_expressions(std::ptr::null(), 8), 29);
            let s = mxm1_math(&[(1, 1, "min(1px, 2px)"), (1, 1, "min(3px, 4px)")], &[]);
            assert_eq!(air_layout_set_math_expressions(s.as_ptr(), s.len() as u32), 68);
        }

        #[test]
        fn margin_restore_prevents_px_double_count() {
            let mut root = words();
            set_display(&mut root, "block");
            set_position(&mut root, "relative");
            set_width(&mut root, 400.0);
            set_height(&mut root, 400.0);
            let mut child = words();
            set_display(&mut child, "block");
            set_position(&mut child, "absolute");
            // v2 inset word folded by cascade: calc(50% + 52px) at vw=306 -> 205px px unit,
            // and cascade folded px=52 into margin-left (3 + 52 = 55px).
            child[TYPED_STYLE_WORD_LEFT_UNIT] = TYPED_STYLE_UNIT_PX;
            child[TYPED_STYLE_WORD_LEFT_VALUE] = 205.0f32.to_bits();
            set_px(
                &mut child,
                TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
                TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
                55.0,
            );

            let mut session = V2AbiSession::new();
            let cols = columns_from(&[-1, 0], &[0, 1], &[10, 11]);
            let h = topic_header(2, 2);
            session.set_tree(&h, cols, vec![root, child]).expect("set_tree");
            let mut header_now = *session.header().expect("header");
            header_now.node_count = 2;
            header_now.style_count = 2;

            let stream = mxm1_math(&[(1, 7, "calc(50% + 52px)")], &[(1, [0.0, 0.0, 0.0, 3.0], 0)]);
            assert_eq!(air_layout_set_math_expressions(stream.as_ptr(), stream.len() as u32), 0);
            session.relayout(&header_now, &[]).expect("relayout");
            let row = &session.output_rows()[1];
            assert_eq!(row.rect_border[0], 255.0, "left = 200 + 52 + 3 (no 52 double count)");
            let _ = air_layout_set_math_expressions(std::ptr::null(), 0);
        }
    }
}
