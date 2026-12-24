# LK2 离线模板预烘焙报告（Mission M51）

- 总体结论：**PASS**（全部 45 个模板，4 款游戏；盒差容差硬门 ≤0.01px）
- 烘焙器版本：`lk2-prebake-1`；生成脚本：`audit/tools/lk2-baker/cli.mjs (pure Node + WebAssembly, no Chrome/Chromium launched)`
- 浏览器纪律：Windows 本机启动 Chrome/Chromium = **false**；全程启动任何浏览器 = **false**（验证全部在纯 Node WebAssembly 中完成）。
- 外部只读基线：wasm `layout-kernel/dist/layout_kernel.wasm`（bytes=733959，sha256=`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`）；M0a 报告 `audit/reports/m0a/m0a-results.json`（LF sha256=`4c6826c74be1dad802fbb103591b97f563da55b96b9730d529f4e88326c040ab`）。

## 1. 契约核对（02 §8 / §8.4 / §8.5 与现有代码）

| 区段 | sectionType | elementStride | 视图 | 记录布局 |
|---|---|---:|---|---|
| `SEC_LK2_TEMPLATES` | `0x0011` | 1 | `viewU8` | 预编码 LK2 帧字节连续拼接区（UTF-8 字符串） |
| `SEC_LK2_FRAME_DIR` | `0x0012` | 16 | `viewU32` | `[lk2ByteOffsetInSection, lk2ByteLength, firstSlotIndex, slotCount]` |
| `SEC_LK2_VARINT5_SLOTS` | `0x0013` | 16 | `viewI32` | `[nodeIdOffset, localIndex, localParentIndex(-1根), parentIdOffset(-1不写)]` |

关键核对结论：
1. `tools/compiler/compile-templates.mjs` 的 `compileAir1Package` 只输出固定列表（`SEC_ENV_BIND`..`SEC_STATE_META_EXT`），不支持直接注入 `0x0011`–`0x0013`；其 `EMIT_SECTION_ORDER` 与 `verifyCompiledPackage` 也不认识 `0x0011`–`0x0013`（遇到会报 `unexpected sectionType`），且 `CONTAINER_ALLOWED_FLAGS` 不含 bit1 `HAS_LK2_BLOB (0x02)`。因此本任务先用 `compileAir1Package` 编译基础模板包（已通过 `verifyCompiledPackage` 自检），再在 `lk2-sections.mjs` 中通过 `buildContainer`/`openContainer` 合并 `0x0011`/`0x0012`/`0x0013` 三段、保留原 `schemaHash` 并置 `HAS_LK2_BLOB (0x02)` 位；三段本身的 stride/字段完全满足编译器 `SEC_*` 常量与 §8.4 schema。
2. `src/ir-loader/` 在 `format.mjs` 中定义了 `0x0011`/`0x0012`/`0x0013` 常量，但 `load-template.mjs` 的 `SECTION_LAYOUTS` 不包含它们（按未知区段宽容忽略、不校验 stride、不提供解码器），也不解析 `HAS_LK2_BLOB` 标志。实测合并后的 `.air1` 包能通过 M27 `validatePackage`（未知扩展宽容忽略且不查重）。本任务在 `tools/lk2-baker/lk2-sections.mjs` 自研了 `decodeLk2Sections`（严格校验 stride、`byteLength === elementCount * stride`、帧与槽区间越界、槽区间互不重叠、槽行被且仅被一个帧引用、`localParentIndex` 合法性）与 `instantiatePrebakedLk2Frame`。
3. 5 字节 LEB128 槽严格对齐 `src/ir/bytes.mjs` 的 `writeVarint5At`/`readVarint5` 与 `layout-kernel/src/v2.rs` 的 `Reader::varint`（第 5 字节 `<= 0x0F`，允许非最短冗余编码）。负偏移不是合法 `varint`（Rust 端按无符号 u32 解析，负数补码会溢出或解码为巨大无符号值），因此 `encodeVarint5Slot` 只接受 `[0, 0xFFFFFFFF]`；`parentIdOffset = -1` 与 `localParentIndex = -1` 仅作为 `SEC_LK2_VARINT5_SLOTS` 表内 i32 元数据哨兵，不写进 LK2 帧字节流。
4. 帧形态（预烘焙层 = 模板局部自包含 Delta 描述）：`kind=1`，`flags=0x04` typed style，warm 位恒 0；帧内按序携带本模板的 `UpsertStyle (0x09)` + `UpsertText (0x0A)` + `InsertNode (0x02)`。它在 blob 层是自包含的**模板局部描述**（不依赖外部预先手工塞样式表），但 Delta 协议本身要求 `tree_key` 对应会话已有 Full 基线，因此运行期必须经下述「运行期实例化接口」重映射后提交，不能把未实例化的 blob 原样发给一个空池会话。
5. 等长定长 `tree_key` 占位与原位替换设计（P2-1 核心）：LK2 头部 `tree_key` 编码为 `varint(UTF8字节长) + UTF8字节`（`v2.rs` `string()`）。离线模板统一把 `tree_key` 预留为 **7 字节固定占位 `'ir:l2:_'`**（长度前缀恒为 1 字节 `0x07`），与默认 `Lk2Session` 池键 `'ir:l2:0'`..`'ir:l2:7'`（同样 7 字节 ASCII）严格等长。运行期实例化时只原位覆盖这 7 个字符串字节，不改长度前缀、不改变帧字节总长、零 memmove；对自定义池 key 严格要求 `encodeUtf8(poolTreeKey).byteLength === 7`（不等长显式抛 RangeError，防止错位）。
6. 预烘焙层 vs 运行期实例化层职责分离：
   - 预烘焙层：`SEC_LK2_TEMPLATES`/`SEC_LK2_FRAME_DIR`/`SEC_LK2_VARINT5_SLOTS` 存模板局部帧，`0x0013`（16B 4×i32）按规范存 node_id/parent_id 槽（根 `parentIdOffset=-1`）。所有 `style_id` 与 `text_id`（包括 `UpsertStyle`/`UpsertText` 定义处与 `InsertNode` 引用处）均写成 **5 字节定长 varint5 槽**，偏移表既可由 `parseSelfContainedDeltaTemplateLayout` 从 LK2 字节精确扫描得到，也记录在 plan 的 `layoutMeta`（`styleDefinitions`/`textDefinitions`/`nodeStyleRefSlots`/`nodeTextRefSlots`/`rootParentSlotOffsets`/`treeKeyMeta`）中。
   - 运行期字节级实例化接口：`instantiateLk2TemplateForSession(source, templateIndex, { poolTreeKey, nodeIdBase, styleIdBase, textIdBase, targetParentNodeId, frameId, viewport })`：优先使用 `0x0013` 的 `slots` 描述并交叉校验 `node_id`/`parent_id`（`patchNodeIds` 写入），再把根 `parent_id` 写为 `ROOT_SENTINEL`（不传 `targetParentNodeId` 或传 -1）或外部宿主容器 NodeId（传入正整数 `targetParentNodeId`），同时把所有 `UpsertStyle`/`UpsertText` 定义槽与 `InsertNode` 引用槽同步重基址为 `styleIdBase + styleOrdinal`/`textIdBase + textOrdinal`（无悬挂引用），并原位替换等长 `poolTreeKey`。它返回纯字节，供裸 `kernel_step` 场景使用（但裸 `rawStep` 不会更新 `Lk2Session` 影子 `highWater`，故不推荐在有状态 `Lk2Session` 上直接用 `rawStep`）。
   - 运行期 `Lk2Session` 集成接口（推荐主路径）：`mountPrebakedTemplateOnLk2Session(lk2Session, source, templateIndex, { poolTreeKey, targetParentNodeId, ... })`（内部调用 `buildLk2SessionDeltaPayload`）生成 `Lk2Session.sendDelta(payload)` 标准入参 `{ treeKey, frameId, viewport, ops }`（规范化 `UpsertStyle`/`UpsertText`/`InsertNode` ops，新分配非冲突 `nodeIdBase`/`styleIdBase`/`textIdBase` 来自 session 当前 committed `tree` 的最大 ID + 1，`rootOrderStart` 取当前 roots 长度），交给 `lk2Session.sendDelta` 正常 API 提交。首次使用空池槽时会先自动 `sendFull` 建空基线。**`Lk2Session` 自己维护 `highWater`、`slot.tree` 与 `slot.highWater`，绝不绕过 session 造成簿记脱节。**

## 2. 模板骨架与初始 LK2 样式来源

- 骨架来源：`reports/m0a/m0a-results.json` 的 4 款游戏 `topTemplates`（共 45 个 `templateSourceId`），经 `tools/m0` 的 `readGameSourceManifest` + `scanProject` 从 `AUDIT_GAMES_ROOT` 真实源码重新提取模板字面量并用 `analyzeSkeleton` 解析；45/45 的 `componentShapeKey` 与 M0a 报告逐一精确相等。每个模板提取 BFS 节点骨架（`tag`、父子关系、静态 class、槽位占位节点信息）与 `slotDetails`/`hostContexts`。
- 初始 LK2 输入样式来源：只读加载 `typora-wt-audit` 的真实 `compileCSS` 编译 4 款游戏生产 CSS（含 HTML 内联 `<style>`），在纯 Node 中构建 `UINode` 树（真实 HTML 的 `<html>`/`<body>` class/attr 作为祖先上下文，`fragment.hostContexts` 作为 `createElement`/html-helper 宿主节点；动态 `style` 属性与动态文本插值使用静态占位样本并记录），经 typora 自己的 `layoutStyleOf` 级联（UA + 继承 + 规则优先级 + `var()` + `@media` + `!important`）与 `src/layout/rust-backend.js` 的 `compactStyle`（与运行时送入内核的 87 个样式键、px/rem/vw/vh 折算、行高与边框宽度规则完全一致）得到每个节点的初始 LK2 样式记录，再用 `encodeStyleRecord` 编码为 typed `StyleRecord`（`marker=0xFF, schema_rev=2, font_metrics_id` 规范哈希）。
- 文本 `TextBundle`：对静态/占位文本用确定性的离线估算度量（在 `fontMetrics`/`textMetrics` 中显式编码），`inline=null`；不含任何 `InlineEntry::Element` 固定 NodeId 引用，保证 `patchNodeIds` 改 NodeId 后内核不会因 inline 引用旧 ID 而失败。含 `display:none` 的隐藏子树后代按 `rust-backend.js` 骨架规则统一发 `{display:"none"}`。
- SVG 特殊处理：对带 `viewBox` 且 CSS 宽高均 auto 的 `<svg>` 根按 `rust-backend.js` 规则补 `width:100%` 与固有尺寸；`<path>` 等 SVG 子节点不作为 CSS 排版子盒展开问题见「边界」小节。

## 3. 打包与读回验证

基础包 `SEC_NODES`/`SEC_SLOTS` 修复（P2-2）：所有 `SEC_NODES.nodeFlags` 固定写 `0`（不占编译器 `NODE_FLAG_PLACEHOLDER = 0x01`；自定义 LK2 烘焙标志只存 `bakedFlags` 元数据字段/报告）；`SEC_SLOTS` 不再为空，而是把提取出的 M0a `slotDetails` 按真实 `path` 归属映射到 BFS 后的 `ownerNodeLocalIndex`（`TextSlot`→`text/f32`、`AttrSlot`→`state/u32`（`src` 为 `image/u32`）、`ClassSlot`→`state/u32`、`StyleSlot`→`progress/f32`、`FragmentSlot`→`visibility/u16`），`firstSlotLocalIdx`/`slotLocalCount` 按每个节点真实拥有的槽数填写。注意这些槽位偏移是按 TypedArray 视图顺序分配的占位布局偏移（非 `tools/field-mapper` 实测绘制字段偏移）。
| 包文件 | 字节数 | LK2 帧数 | varint5 槽行数 | `SEC_SLOTS` 组件槽数 | `nodeFlags&1` 节点数 | schemaHash | M27 validatePackage |
|---|---:|---:|---:|---:|---:|---|---|
| `bin/clash-royale.air1` | 20292 | 11 | 33 | 28 | 0 | `0xc4e39d7f` | PASS |
| `bin/boxhead.air1` | 27632 | 24 | 67 | 24 | 0 | `0xc4e39d7f` | PASS |
| `bin/brick-breaker.air1` | 9044 | 8 | 14 | 11 | 0 | `0xc4e39d7f` | PASS |
| `bin/sheep-sheep.air1` | 2664 | 2 | 5 | 5 | 0 | `0xc4e39d7f` | PASS |
| `bin/all-games-lk2.air1` | 57592 | 45 | 119 | 68 | 0 | `0xc4e39d7f` | PASS |

合计：4 款游戏、45 个模板、119 个骨架节点、119 个 LK2 varint5 槽、68 个基础包组件槽（SEC_SLOTS）、LK2 帧字节拼接总长 39715 B。

## 4. 真实 `layout_kernel.wasm` 验证（预烘焙 vs `src/lk2/session.mjs` 运行时构建）

验证方法：对每份骨架，预烘焙路径从 `.air1` 中读出 `SEC_LK2_TEMPLATES` 帧切片，拷入新分配的 wasm 内存视图并按 `SEC_LK2_VARINT5_SLOTS` 执行 `patchNodeIds(nodeBaseA)` 与 `patchFrameAndViewport` 后调 `kernel_step`；对照路径使用 `src/lk2/session.mjs` 的 `Lk2Session.sendFull` 直接构建同一骨架的 Full 初始树（不同 `treeKey`、`nodeBaseB` 隔离会话），再额外对 `compileFullFrame` 直发内核做交叉核对。逐盒（按 `localIndex` 对齐，吸收节点 ID 映射差异）比较 `rect[4]` 与 `content[4]`。

- 本机 Node（win32-x64，Node v24.15.0，纯 WebAssembly 无浏览器）：
  - 内存模板直接验证：**45/45 PASS**，最大盒差 0px；
  - 合并大包 all-games-lk2.air1 读回执行：**45/45 PASS**，最大盒差 0px；
  - 4 个单游戏 .air1 读回执行：**clash-royale 11/11，boxhead 24/24，brick-breaker 8/8，sheep-sheep 2/2**，全部 PASS = true。
- 腾讯云 Linux audit-tencent 远端 Node wasm 环境：执行环境 linux/x64，Node v22.14.0；远端临时目录 ~/audit-work/m51-lk2-baker/ 已清理=true。各包结果：all-games-lk2: direct 45/45 PASS (maxΔ=0px), .air1读回 45/45 PASS (maxΔ=0px)；boxhead: direct 24/24 PASS (maxΔ=0px), .air1读回 24/24 PASS (maxΔ=0px)；brick-breaker: direct 8/8 PASS (maxΔ=0px), .air1读回 8/8 PASS (maxΔ=0px)；clash-royale: direct 11/11 PASS (maxΔ=0px), .air1读回 11/11 PASS (maxΔ=0px)；sheep-sheep: direct 2/2 PASS (maxΔ=0px), .air1读回 2/2 PASS (maxΔ=0px)

### 4.1 同一个有状态 `Lk2Session` 固定池 `tree_key` 实例化验证（P2-1 回归实测）

- 默认池槽 `ir:l2:0`（先经 `Lk2Session.sendFull` 建立含 `style_id=1`、`text_id=1` 的基线树，maxNodeId=2）：通过 `mountPrebakedTemplateOnLk2Session`（内部调用 `Lk2Session.sendDelta` 正常 API）连续挂载模板 0、模板 1（`status=0/0`），再指定 `targetParentNodeId=2` 挂载模板 2（`status=0`，`parentLinksCorrect=true`），随后再发一次常规 `session.sendDelta`（`status=0`）。**基线节点盒保持不变=true**，最终 `highWater=19`（自动随插入递增，无 `protocol_error`、无 `awaiting_full`）。总体 PASS = **true**。
- 另一池槽 `ir:l2:3`（连续挂载不同模板组合）：**PASS**，基线盒保持不变=true，父指针正确=true。
- 汇总实例化接口验证：**PASS**。

## 5. 逐游戏与逐模板摘要

| 游戏 | 模板数 (烘焙/M0a) | 骨架节点数 | LK2 帧总字节 | 本机 .air1 wasm 盒对拍 | 单游戏 .air1 结构校验 |
|---|---:|---:|---:|---|---|
| `clash-royale` | 11/11 | 33 | 13972 | 11/11 PASS (maxΔ=0px) | PASS |
| `boxhead` | 24/24 | 67 | 18780 | 24/24 PASS (maxΔ=0px) | PASS |
| `brick-breaker` | 8/8 | 14 | 5777 | 8/8 PASS (maxΔ=0px) | PASS |
| `sheep-sheep` | 2/2 | 5 | 1186 | 2/2 PASS (maxΔ=0px) | PASS |

## 6. 后续 `src/ir-loader` 补齐建议（本任务不改 `src/ir-loader`）

1. 在 `load-template.mjs` 的 `SECTION_LAYOUTS` 中登记 `SEC_LK2_TEMPLATES`（stride 1）、`SEC_LK2_FRAME_DIR`（stride 16）、`SEC_LK2_VARINT5_SLOTS`（stride 16），注意 `SEC_LK2_VARINT5_SLOTS` 必须用 `viewI32` 读取（因为 `localParentIndex`/`parentIdOffset` 用 `-1` 作哨兵），或在 `build-sections.mjs` 新增对应的 `lk2Templates`/`lk2FrameDir`/`lk2Varint5Slots` 输入键。
2. `load-template.mjs` 若已识别 `0x0011`–`0x0013` 就必须做**三者同时存在或同时缺失**的配对校验、非空 section 去重、`byteLength === elementCount * stride` 检查，并校验 `SEC_LK2_FRAME_DIR` 字节区间落在 `SEC_LK2_TEMPLATES` 内且互不重叠、槽行区间在全局 `SEC_LK2_VARINT5_SLOTS` 内且不重叠引用、`nodeIdOffset`/`parentIdOffset` 在所属帧内不越界且 5 字节槽互不重叠。
3. 当容器头 `flags & HAS_LK2_BLOB (0x02)` 置位时，loader 可断言三段齐全；当前 loader 对 `flags` 不做未知位拒绝，行为兼容。建议把 `decodeLk2Sections`（本任务 `tools/lk2-baker/lk2-sections.mjs` 已实现，零 `node:*` 依赖）下沉到 `src/ir-loader/` 或 `src/lk2/` 供运行期复用。
4. 建议后续任务在 `tools/compiler/compile-templates.mjs` 增加显式可选入参（如 `lk2Frames` 或 `extraSections`），将 `0x0011`–`0x0013` 纳入 `EMIT_SECTION_ORDER` 与 `verifyCompiledPackage` 白名单，并把 `HAS_LK2_BLOB (0x02)` 加入 `CONTAINER_ALLOWED_FLAGS`（注意这属于格式扩展，须同步评估 `DEFAULT_SCHEMA_HASH` 是否需要升版本，当前本任务保持 `DEFAULT_SCHEMA_HASH` 不变以兼容现有 loader）。

## 7. 边界与已知限制

- **离线工具 `node:*` 口径（P2-3）**：`style-resolver.mjs`（使用 `node:fs` 读取本地 CSS/HTML）和 `bake-lk2-node.mjs`/`cli.mjs` 属于离线 Node 工具，文件头已显式注明「不进入浏览器运行时」。核心运行入口 `bake-lk2.mjs` 的**传递依赖闭包**经测试递归扫描全部 0 个 `node:*` import、0 个动态代码执行标记。
- **基础包槽偏移说明**：`SEC_SLOTS` 现在包含与 M0a `slotDetails` 一一对应的真实槽位类型、名称与节点归属（`ownerNodeLocalIndex` 与 `firstSlotLocalIdx`/`slotLocalCount` 完全自洽），但其 `fieldByteOffsetInInstanceBlock` 是按类型视图（f32/u32/u16）顺序分配的模板槽位偏移，尚未接入 `tools/field-mapper` 的实例字段映射（本分支无该模块时不强依赖）。
- **等长 `tree_key` 约束**：离线占位 key 为 7 字节 `ir:l2:_`，匹配默认 `Lk2Session` 池键 `ir:l2:0`..`ir:l2:7`（默认池大小 8）。若调用方自定义了不同字节长度的池 key（如 `t:0`），需离线通过 `planTemplateBake`/`buildSelfContainedDeltaTemplate` 的 `treeKey`/`treeKeyByteLength` 指定对应长度重新烘焙该批次模板；`instantiateLk2TemplateForSession` 遇到不等长 key 会显式拒绝而不做危险的 memmove。

- **静态初始变体**：烘焙的是每个 templateSourceId 的 default 初始拓扑变体（含真实 HTML html/body class 与 fragment.hostContexts[0] 宿主静态类上下文），动态 variantKey（如皇战 cardElement 的 hand:true/false 分支）、运行时动态 class（is-selected 等）切换产生的拓扑差异与状态样式属于 statePatch/显式变体表范畴，不在本次初始树预烘内展开。
- **离线文本度量非 Chrome canvas 实测**：TextBundle 中的 textMetrics/fontMetrics 使用确定性的离线近似度量（仅依赖样式中的 fontSize/lineHeight），用于模板骨架自包含装载与盒布局对比；因两臂对拍传入完全相同的 TextBundle，预烘焙 vs 运行时盒差严格为 0（<=0.01px 门）。生产环境接入像素级文本排版时，需把 TextBundle 度量换成 04 文档规范的预烘字宽/advance 表（绑定 fontProfileHash/metricsRev）。
- **<svg> 子节点**：组件骨架包含 <svg> 内的 <path> 等子元素，而 typora 布局请求中 <svg> 作为整体替换元素不展开内部图形 CSS 盒；内核目前仍会按 NodeRecord 为它们建内部槽位。两臂使用同一骨架与样式，内部盒结果完全一致；在绘制侧接入时 <svg> 子树仍应按 03/04 的矢量贴图或内联 SVG 原语处理，不走普通 DOM 盒绘制。
- **verifyCompiledPackage 与 compileAir1Package 的 LK2 缺口**：本任务严格遵守 scope 不修改 tools/compiler/ 与 src/ir-loader/，因此通过「compileAir1Package 编基础段 + 本模块合并 LK2 三段」产出真实 .air1。compileAir1Package 原始输出已单独通过 verifyCompiledPackage 验证。


## 8. 测试执行结果（本次返工提交前实测）

- `node --test test/lk2-baker/*.test.mjs`：**17 tests / 17 pass / 0 fail / 0 skipped**（真实 wasm 用例全部实际执行，0 skip）。
- 在 `audit/` 下 `npm test`：**764 tests / 764 pass / 0 fail / 0 skipped**。
- 测试覆盖 P2-1：等长定长 `tree_key` 原位替换（总长与长度前缀不变、`validateLk2Header` 读回池 key 精确一致、不等长拒绝）；同一有状态 `Lk2Session`（`ir:l2:0` 与 `ir:l2:3`）先 `sendFull` 建含 `style_id=1` 的基线再连续挂载 2 个模板并挂到 `targetParentNodeId` 下，随后继续 `session.sendDelta` 增量均 `status=0` 且基线盒不变；非冲突 `styleIdBase`/`textIdBase`/`nodeIdBase` 重映射定义与引用槽均无悬挂。
- 测试覆盖 P2-2：`openTemplateDescriptors`/`openTemplatePackage` 打开 5 个 `.air1`，每个模板 `slotCount` 与 M0a `slotDetails` 数量完全一致（合计 68），全部节点 `SEC_NODES.nodeFlags & NODE_FLAG_PLACEHOLDER(0x01) === 0`。
