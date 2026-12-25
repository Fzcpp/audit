# WX 胶囊与渲染层证据准备清单（M128 离线准备）

> schema: `wx-evidence-prep/1`；生成时间: `2026-12-25T01:47:48.946Z`；游戏根标记: `games`
>
> docs/07 §8.2 四层铁律：浏览器 mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；本报告全部结论停留在 L1 静态层，L3/L4 项一律标 pending，未验层不得冒称通过。
>
> 本报告为 L1 静态层离线准备产物：不跑真机、不启微信工具、不含任何真机数字。L3/L4 待验项全部显式标注，未验层不得冒称通过（docs/07 §8.2）。

## 汇总计数

- wx API 条目: **0**；调用点: **0**；桩完整性缺失: **0**
- 胶囊候选重叠: **5**（5 款游戏）；site 缺失 pending 游戏: **0**
- 证据缺口条目: **12**；其中 L4 真机待验 **6**、L3 模拟器待验 **3**

## 四层证据缺口清单

| 编号 | 主题 | 可达层级 | 状态 |
| --- | --- | --- | --- |
| EV-PKG-01 | 包体 fail 门（主包/总包/分包上限） | L1-mock-verifiable | covered-by-existing-tool |
| EV-SYS-01 | wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel） | L4-real-device-only | pending-real-device-verify |
| EV-CAP-01 | 右上角胶囊占位（wx.getMenuButtonBoundingClientRect） | L4-real-device-only | pending-real-device-verify |
| EV-CANVAS2D-01 | canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效） | L3-simulator-needed | pending-simulator-verify |
| EV-WEBGL2-01 | canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14） | L4-real-device-only | pending-real-device-verify |
| EV-WASM-01 | WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串） | L3-simulator-needed | pending-simulator-verify |
| EV-FONT-01 | 字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效） | L3-simulator-needed | pending-simulator-verify |
| EV-TEXT-01 | 文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px） | L4-real-device-only | pending-real-device-verify |
| EV-JSVM-01 | JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化） | L4-real-device-only | covered-by-existing-tool |
| EV-IMG-01 | 图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到） | L4-real-device-only | pending-real-device-verify |
| EV-GLSTATE-01 | 共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照） | L4-real-device-only | pending-real-device-verify |
| EV-H5-01 | 插件 H5 近似预览的定位（L2 上界） | L1-mock-verifiable | covered-by-existing-tool |

### EV-PKG-01 · 包体 fail 门（主包/总包/分包上限）

- 可达层级: `L1-mock-verifiable`；状态: `covered-by-existing-tool`
- 说明: 已由 audit/tools/wx-package-gate（M85）+ M116 微信 Web site 试算矩阵覆盖：解析 game.json subpackages、按真实路径归属计字节、硬 fail 退出码。本清单只引用其判定，不重复实现。
- 依据: `audit/tools/wx-package-gate/package-gate.mjs`、`docs/07:42-73`

### EV-SYS-01 · wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: wx-smoke mock 写死 pixelRatio:1、platform:'devtools'，无 safeArea 等字段（docs/07:449）；真机返回形态须 L4 游戏内日志核对：字段存在性、safeArea 四边距、benchmarkLevel、窗口尺寸与渲染倍率口径。不得用 mock 返回值冒充真机系统信息。
- 依据: `docs/07:449,465`

### EV-CAP-01 · 右上角胶囊占位（wx.getMenuButtonBoundingClientRect）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: 胶囊实际 rect（left/top/width/height）只有真机 wx.getMenuButtonBoundingClientRect() 能给；本工具只做静态候选审计（假定避让区 top≤64/right≤110px，见 capsule-audit），命中的右上角元素全部标 pending-real-device-verify，不下真机重叠结论。避让方案须在 L4 取得胶囊 rect 后回归。
- 依据: `audit/tools/wx-evidence-prep/capsule-audit.mjs`、`docs/07:452`

### EV-CANVAS2D-01 · canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`
- 说明: wx 真机 TextMetrics 可能无 fontBoundingBoxAscent/Descent，ascent 回退 actualBoundingBox 会随文案跳动（docs/07:327-334）；小 canvas getImageData 同步回读 6ms（96×96，docs/07:387-393）；假 style 对象使 fontVariantNumeric 名义有键实际无效（docs/07:341-348）。L3 模拟器 NW 的 canvas 行为与真机 JSVM 原生 2D 有差异（L4 终验）：L3 只能初筛 API 存在性与签名，真机渲染/度量差异须 L4 用户亲验。
- 依据: `docs/07:312-393,451`

### EV-WEBGL2-01 · canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: wx-smoke mock createCanvas 恒返回真实浏览器 canvas、恒走 WebGL2 且硬门要求 version===2（docs/07:170），完全测不到 WebGL1 退化路径与 iOS 实例化缺陷。真机矩阵（设备×系统×微信版本×基础库×高性能模式）须 L4 逐组合确认 getContext('webgl2') 返回与 gl.getParameter(gl.VERSION)；WebGL1 强制臂须模拟器 __typoraForceWebGL1 + 真机双验。
- 依据: `docs/07:156-170,188-195`

### EV-WASM-01 · WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`
- 说明: mock 无 WXWebAssembly 全局（走字节 fallback），模拟器探针 realm 与游戏 realm 不一致（docs/07:452），须在 L3 游戏 realm 确认包路径 instantiate 成功，再由 L4 真机确认 .wasm.br 解压与 Global/SIMD 边界。带 ?v= 查询串传给 WXWebAssembly 会因后缀校验抛 only support file type（docs/07:138-145）。
- 依据: `docs/07:30,138-150,452`

### EV-FONT-01 · 字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`
- 说明: wx.loadFont 官方只支持本地/代码包路径、失败返回 null（docs/07:31）；typora 全仓 0 调用且 document.fonts 是写死假壳（check 恒 true、ready 恒已 resolved，晚加载收不到通知）（docs/07:287-295）。L3 可验 loadFont 是否执行与 family 返回形态；晚到字体失效传播与渲染字体一致性须 L4 像素特征验。远程字体须先 downloadFile 判 statusCode===200 再 loadFont（docs/07:36）。
- 依据: `docs/07:31,287-310`

### EV-TEXT-01 · 文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: wx.getTextLineHeight 不支持 Promise、fontWeight 仅 normal/bold、无 letterSpacing 等参数（docs/07:316-323），只宜低频校准；真机单次耗时官方未给指标，须 L4 实测（docs/07:465）。离线字体表 advance/行高表须与 Chrome DOM 对拍（盒 ≤0.5px 为 IR 目标），CJK 回退 40px 下 6px 行高差（46 vs 52）为历史基线（docs/07:398-408）。
- 依据: `docs/07:316-408`

### EV-JSVM-01 · JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化）

- 可达层级: `L4-real-device-only`；状态: `covered-by-existing-tool`
- 说明: 静态守卫已由 audit/tools/wx-ir-audit（禁用 eval/Function/TextEncoder/TextDecoder 的 JSVM 检查器）+ test/ir-loader 无 TextEncoder 模拟覆盖（docs/07:29,90-95,474-478）。真机 JSVM 缺失全局的最终确认（JSVM 无 TextEncoder/Path2D/Request）须 L4 游戏日志逐个验（docs/07:122-125）；Promise 时序依赖在 iOS 15 及以下真机仍待验。
- 依据: `audit/tools/wx-ir-audit/check-wx-sources.mjs`、`docs/07:29,122-125,461`

### EV-IMG-01 · 图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: mock 的 new Image() 支持任意相对路径（docs/07:255），测不出真机 RET_NOT_EXISTS 与 URL 编码 SVG 被当路径；所有进入 createImage 的 src 必须统一过 resolveLocalImageSrc（修 platform/wx.js:242 旁路，docs/07:258-260）。模拟器测不出 UNPACK_SKIP_* 真机忽略（docs/07:451）。图片晚到局部槽更新须 L4 验（docs/07:266-281）。
- 依据: `docs/07:252-281`

### EV-GLSTATE-01 · 共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`
- 说明: 真机 getParameter 对 GL 对象返回 null 不可信、把 null 写回会毁 three 图标 VAO（docs/07:211-213）；WebGL1 无 VAO 时 saveGlState/restoreGlState 未快照顶点属性状态（docs/07:214-222）。模拟器读回非空测不出，须 L4 GL1 强制臂像素对拍（three 区域与单独 three 一致、图标采样点非背景）。
- 依据: `docs/07:204-222,463`

### EV-H5-01 · 插件 H5 近似预览的定位（L2 上界）

- 可达层级: `L1-mock-verifiable`；状态: `covered-by-existing-tool`
- 说明: L2（wechat-preview 插件 H5）只能粗看页面结构与初步报错，不是微信官方 JSVM/WebGL 运行时（docs/07:450）。本离线清单不把任何 L2 静态结论升级为 L3/L4 结论；L2 证据仅作结构初筛标签。
- 依据: `docs/07:450`

## wx API 面枚举（audit/src + audit/crates 静态扫描）

- 扫描文件: 129；API 条目: 0；调用点: 0
- stub 赋值定义数: 0；已真 stub 的 API: （无）

| API | 分类 | mock 有 | mock 发散 | 守卫调用 | 裸调用 | 证据层级 |
| --- | --- | --- | --- | --- | --- | --- |

（未枚举到 wx.* 调用点：audit 自有代码当前零 wx.* 调用，缺口见上方桩完整性审计与阻塞项 BLK-WXSTUB-01。）

## wx 桩完整性审计

- 已真 stub: （无）
- 仅守卫引用（环境探测桩形态）: （无）
- 仅 wx-smoke mock 有: （无）
- 完全未 stub: （无）
- audit 内 stub 赋值存在: 否
- 说明: audit 内未发现 globalThis.wx/window.wx 赋值式 stub 定义（桩完整性缺口本身记入报告）；harness 域探针的 WXWebAssembly 守卫引用 ≠ 可运行 stub

## 胶囊避让静态审计（9 款游戏 site 入口，全部 pending-real-device-verify）

- 假定避让区: top≤64px、right≤110px（经验假定，真机以 wx.getMenuButtonBoundingClientRect() 实测为准）

| 游戏 | 状态 | HTML | CSS | 候选数 | 候选选择器 |
| --- | --- | --- | --- | --- | --- |
| boxhead | ok | game.html, index.html | ui/game.css | 1 | .hud-tr |
| brick-breaker | ok | index.html | styles.css | 1 | .hud-right |
| clash-royale | ok | game.html, index.html | ui/game.css | 0 | — |
| crossy-road | ok | game.html, sound-test.html | sound-test.css, styles.css | 0 | — |
| flippy-knife | ok | game.html | styles.css | 1 | .hud-right |
| fruit-ninja | ok | index.html | styles.css | 1 | .hud-right |
| metro-dash | ok | index.html | styles.css | 0 | — |
| random-dice | ok | game.html | styles/game.css | 0 | — |
| sheep-sheep | ok | game.html | styles.css | 1 | .hud-right |

### boxhead 命中明细

- `.hud-tr`（ui/game.css）判定 `candidate-overlap`，证据层级 `pending-real-device-verify`：选择器 .hud-tr 带右上语义 token [hud-tr] 且无显式定位；选择器 [hud-tr] 含 hud/topbar 祖先语义且声明 right:1.2rem，元素贴父容器右缘可能压入胶囊避让区
- `.hud-tr .meta`（ui/game.css）判定 `no-candidate`，证据层级 `pending-real-device-verify`：选择器 .hud-tr .meta 带右上语义 token 但无显式定位、未声明 right 且未发现贴右上角容器；静态证据不足以判重叠

### brick-breaker 命中明细

- `.hud-right`（styles.css）判定 `candidate-overlap`，证据层级 `pending-real-device-verify`：选择器 .hud-right 带右上语义 token [hud-right] 且无显式定位；页面存在贴右上角容器 [.hud]

### flippy-knife 命中明细

- `.hud-right`（styles.css）判定 `candidate-overlap`，证据层级 `pending-real-device-verify`：选择器 .hud-right 带右上语义 token [hud-right] 且无显式定位；页面存在贴右上角容器 [.hud]

### fruit-ninja 命中明细

- `.hud-right`（styles.css）判定 `candidate-overlap`，证据层级 `pending-real-device-verify`：选择器 .hud-right 带右上语义 token [hud-right] 且无显式定位；页面存在贴右上角容器 [.hud]

### sheep-sheep 命中明细

- `.hud-right`（styles.css）判定 `candidate-overlap`，证据层级 `pending-real-device-verify`：选择器 .hud-right 带右上语义 token [hud-right] 且无显式定位；页面存在贴右上角容器 [.hud]

## 阻塞项

- **BLK-WXSTUB-01**（audit 自有 wx global shim 为空（桩完整性审计缺口），层级 `L1-mock-covers-call-shape-only`）：audit/src 与 audit/crates 内不存在 globalThis.wx/window.wx 赋值式 stub（仅 harness 域探针有 WXWebAssembly 的 typeof 守卫引用）；wx.* 调用面若将来接入运行时，须先按 docs/07 §9.4 补 audit 自有 wx-env shim（含 getSystemInfoSync 字段形态、createCanvas 上屏语义、getMenuButtonBoundingClientRect），再进 L3/L4。
- **BLK-RENDER-01**（渲染层真机差异不可离线判定，层级 `pending-real-device-verify`）：canvas 2d 字体盒、WebGL1 退化、UNPACK_SKIP_*、ELEMENT_ARRAY_BUFFER null 回写、胶囊实际 rect、字体加载时序——全部是 L3/L4 事项（见 evidenceGaps 中 pending 项）。本报告不含任何真机帧率/耗时/像素数字。

## 范围与纪律

- 只写: `audit/tools/wx-evidence-prep/**`、`audit/test/wx-evidence-prep/**`、`audit/reports/wx-evidence-prep/**`
- 只读源: `audit/src`、`audit/crates`、`games/<id>/site（经 AUDIT_GAMES_ROOT 只读）`、`typora-wt-audit/tools/wx-smoke.mjs（只读抄录 mock API 名单）`
- 永不修改: `games/** 源码`、`audit/tools/wx-package-gate/**（只读 import 其判定口径）`、`src/**`、`package.json`、`docs/**`
- 本报告由工具生成，禁止手改 JSON/MD 中的数字；重跑命令见 CLI 用法。
