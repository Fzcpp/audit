# WX 胶囊与渲染层证据准备清单（M128 离线准备，M276 真合集静态门分开记录）

> schema: `wx-evidence-prep/2`；生成时间: `2026-12-25T14:29:32.935Z`；游戏根标记: `games`（来源：git-common-dir main-checkout games (fallback: worktree sibling ../games has no site artifacts)）
>
> docs/07 §8.2 四层铁律：浏览器 mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；本报告全部结论停留在 L1 静态文件层（非 L1-mock 运行时），L1-mock/L3/L4 运行层均未执行并显式标 pending/not-executed，未验层不得冒称通过。真合集静态包门只证 L1-static-bytes 字节合规，与 9 款 Web site 试算分开记录，禁止冒充 L3/L4 分包通过。
>
> 本报告为纯 Node L1 静态文件层离线准备产物：不跑浏览器 wx-smoke、不跑真机、不启微信工具、不含任何真机数字。realDeviceVerified=false、simulatorVerified=false；L1-mock/L2/L3/L4 运行层均未执行，未验层不得冒称通过（docs/07 §8.2）。

## 四层证据矩阵（docs/07 §8.2 汇报标签）

| 层级 | 汇报前缀标签 | 本次是否执行 | 状态 | 证据边界 |
| --- | --- | --- | --- | --- |
| L1-mock | [证据层级: L1-mock] | 否 | `not-executed` | 不能证明任何微信运行时特性（canvas/Image/FS/GL/WebAssembly 均与真机不同） |
| L2-H5-plugin | [证据层级: L2-H5插件] | 否 | `not-executed` | 非微信官方 JSVM/WebGL，不能测 JSVM 禁 eval、真机 GL 与行高 |
| L3-simulator | [证据层级: L3-模拟器] | 否 | `pending-simulator-verify` | 模拟器 NW 自带 TextEncoder/Path2D/原生 Promise，GL 驱动 ≠ 真机 GLES，不能替代 L4 |
| L4-real-device | [证据层级: L4-真机] | 否 | `pending-real-device-verify` | 单台 Android 真机通过不等于 iOS 通过，真机预览通过不等于提审版通过 |

## 汇总计数

- wx API 条目: **0**；调用点: **0**；桩完整性缺失: **0**
- 胶囊候选重叠选择器项: **5**（5 款游戏）；site 缺失 pending 游戏: **0**
- 证据缺口条目: **12**；其中 L4 真机待验 **7**、L3 模拟器待验 **3**、L1 静态层已有工具覆盖 **2**（仅离线层覆盖，L3/L4 仍待验）

## 包体 fail 级包体门试算（引用 wx-package-gate 静态字节判定，非 L3/L4 通过结论）

- 证据层级: `L1-static-web-site-trial`（realDeviceVerified=false，simulatorVerified=false）；状态: `measured-trial`
- 硬门阈值（不可放宽）：主包 ≤ 4 MiB（4,194,304 B）、总包 ≤ 30 MiB（31,457,280 B）、独立分包 ≤ 4 MiB；普通分包 audit 工程预算 ≤ 4 MiB 默认 fail（docs/07:48-51,542）。
- 口径说明：Web site directory static trial (games/<id>/site) — not a WX DevTools package。Web 产物无 game.json 时全部文件计入主包——试算 PASS 不代表微信分包真包通过。
- 9 款游戏试算：measured=9，PASS=9，FAIL=0；缺产物 pending=0。

| 对象 | 范围 | 状态 | 主包字节 | 判定 | 失败原因代码 |
| --- | --- | --- | --- | --- | --- |
| switch-lab | extra-tool-page | measured | 5385453 | **FAIL** | MAIN_PACKAGE_OVER_LIMIT |
| boxhead | game | measured | 1682313 | **PASS** | — |
| brick-breaker | game | measured | 188656 | **PASS** | — |
| clash-royale | game | measured | 2599932 | **PASS** | — |
| crossy-road | game | measured | 1305859 | **PASS** | — |
| flippy-knife | game | measured | 1328617 | **PASS** | — |
| fruit-ninja | game | measured | 175079 | **PASS** | — |
| metro-dash | game | measured | 1187739 | **PASS** | — |
| random-dice | game | measured | 1446098 | **PASS** | — |
| sheep-sheep | game | measured | 1160750 | **PASS** | — |

## 真合集静态包门（与 9 款 Web 试算分开记录，非 L3/L4 结论）

- 证据层级: `L1-static-bytes`（realDeviceVerified=false，simulatorVerified=false）；状态: `measured`
- 说明：真合集静态包门（minigame-1）按 game.json subpackages 归属的静态未压缩字节门读数；只证 L1-static-bytes 静态合规，不冒充 L3 模拟器分包加载或 L4 真机结论（docs/07 §8.2）。
- 来源: minigame-1（wx-manifest-attributed，按 game.json subpackages 归属）；实测时间: 2026-12-25T14:29:32.903Z
- 主包: 1771423 B；总包: 3773660 B；分包 PASS 9 / FAIL 0（共 9 个）；整体静态门: **PASS**（仅 L1-static-bytes）。

| 分包 | 字节 | 判定 |
| --- | ---: | --- |
| boxhead | 369258 | **PASS** |
| brick-breaker | 103360 | **PASS** |
| clash-royale | 555234 | **PASS** |
| crossy-road | 111549 | **PASS** |
| flippy-knife | 157443 | **PASS** |
| fruit-ninja | 94232 | **PASS** |
| metro-dash | 77057 | **PASS** |
| random-dice | 475020 | **PASS** |
| sheep-sheep | 59084 | **PASS** |

## 四层证据缺口清单

| 编号 | 主题 | 可达层级 | 状态 | 仍需实测层 |
| --- | --- | --- | --- | --- |
| EV-PKG-01 | 包体 fail 门（主包/总包/分包上限） | L1-mock-verifiable | covered-by-existing-tool | L3-simulator, L4-real-device |
| EV-SYS-01 | wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-CAP-01 | 右上角胶囊占位（wx.getMenuButtonBoundingClientRect） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-CANVAS2D-01 | canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效） | L3-simulator-needed | pending-simulator-verify | L3-simulator, L4-real-device |
| EV-WEBGL2-01 | canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-WASM-01 | WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串） | L3-simulator-needed | pending-simulator-verify | L3-simulator, L4-real-device |
| EV-FONT-01 | 字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效） | L3-simulator-needed | pending-simulator-verify | L3-simulator, L4-real-device |
| EV-TEXT-01 | 文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-JSVM-01 | JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-IMG-01 | 图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-GLSTATE-01 | 共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照） | L4-real-device-only | pending-real-device-verify | L4-real-device |
| EV-H5-01 | 插件 H5 近似预览的定位（L2 上界） | L1-mock-verifiable | covered-by-existing-tool | L3-simulator, L4-real-device |

### EV-PKG-01 · 包体 fail 门（主包/总包/分包上限）

- 可达层级: `L1-mock-verifiable`；状态: `covered-by-existing-tool`；仍需实测层: `L3-simulator, L4-real-device`
- 说明: L1 静态字节层已由 audit/tools/wx-package-gate（M85/M116/M117，M215 加固）提供 fail 级硬门：主包 ≤4 MiB、总 ≤30 MiB、独立分包 ≤4 MiB（官方硬限），普通分包工程预算 ≤4 MiB 默认 fail；解析 game.json subpackages、按真实路径归属未压缩字节、硬 fail 退出码 1（禁止放宽阈值）。Web site 试算结果通过本报告 packageGateTrial 字段如实引用（非微信开发者工具分包产物）；真合集 minigame-1 的静态包门结果通过本报告 realCollectionStaticGate 字段记录（标注来源与层级 L1-static-bytes，不冒充 L3/L4）：L3 模拟器分包加载与 L4 真机/上传后台编译后包体仍待验。
- 依据: `audit/tools/wx-package-gate/package-gate.mjs`、`audit/tools/wx-package-gate/run-matrix.mjs`、`docs/07:42-73`、`docs/07:460`

### EV-SYS-01 · wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: wx-smoke mock 写死 pixelRatio:1、platform:'devtools'，无 safeArea 等字段（docs/07:449）；真机返回形态须 L4 游戏内日志核对：字段存在性、safeArea 四边距、benchmarkLevel、窗口尺寸与渲染倍率口径。不得用 mock 返回值冒充真机系统信息。
- 依据: `docs/07:449,465`

### EV-CAP-01 · 右上角胶囊占位（wx.getMenuButtonBoundingClientRect）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: 胶囊实际 rect（left/top/width/height）只有真机 wx.getMenuButtonBoundingClientRect() 能给；本工具只做静态候选审计（假定避让区 top≤64/right≤110px，见 capsule-audit），命中的右上角元素全部标 pending-real-device-verify，不下真机重叠结论。避让方案须在 L4 取得胶囊 rect 后回归。
- 依据: `audit/tools/wx-evidence-prep/capsule-audit.mjs`、`docs/07:452`

### EV-CANVAS2D-01 · canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`；仍需实测层: `L3-simulator, L4-real-device`
- 说明: wx 真机 TextMetrics 可能无 fontBoundingBoxAscent/Descent，ascent 回退 actualBoundingBox 会随文案跳动（docs/07:327-334）；小 canvas getImageData 同步回读 6ms（96×96，docs/07:387-393）；假 style 对象使 fontVariantNumeric 名义有键实际无效（docs/07:341-348）。L3 模拟器 NW 的 canvas 行为与真机 JSVM 原生 2D 有差异（L4 终验）：L3 只能初筛 API 存在性与签名，真机渲染/度量差异须 L4 用户亲验。
- 依据: `docs/07:312-393,451`

### EV-WEBGL2-01 · canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: wx-smoke mock createCanvas 恒返回真实浏览器 canvas、恒走 WebGL2 且硬门要求 version===2（docs/07:170），完全测不到 WebGL1 退化路径与 iOS 实例化缺陷。真机矩阵（设备×系统×微信版本×基础库×高性能模式）须 L4 逐组合确认 getContext('webgl2') 返回与 gl.getParameter(gl.VERSION)；WebGL1 强制臂须模拟器 __typoraForceWebGL1 + 真机双验。
- 依据: `docs/07:156-170,188-195`

### EV-WASM-01 · WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`；仍需实测层: `L3-simulator, L4-real-device`
- 说明: mock 无 WXWebAssembly 全局（走字节 fallback），模拟器探针 realm 与游戏 realm 不一致（docs/07:452），须在 L3 游戏 realm 确认包路径 instantiate 成功，再由 L4 真机确认 .wasm.br 解压与 Global/SIMD 边界。带 ?v= 查询串传给 WXWebAssembly 会因后缀校验抛 only support file type（docs/07:138-145）。
- 依据: `docs/07:30,138-150,452`

### EV-FONT-01 · 字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效）

- 可达层级: `L3-simulator-needed`；状态: `pending-simulator-verify`；仍需实测层: `L3-simulator, L4-real-device`
- 说明: wx.loadFont 官方只支持本地/代码包路径、失败返回 null（docs/07:31）；typora 全仓 0 调用且 document.fonts 是写死假壳（check 恒 true、ready 恒已 resolved，晚加载收不到通知）（docs/07:287-295）。L3 可验 loadFont 是否执行与 family 返回形态；晚到字体失效传播与渲染字体一致性须 L4 像素特征验。远程字体须先 downloadFile 判 statusCode===200 再 loadFont（docs/07:36）。
- 依据: `docs/07:31,287-310`

### EV-TEXT-01 · 文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: wx.getTextLineHeight 不支持 Promise、fontWeight 仅 normal/bold、无 letterSpacing 等参数（docs/07:316-323），只宜低频校准；真机单次耗时官方未给指标，须 L4 实测（docs/07:465）。离线字体表 advance/行高表须与 Chrome DOM 对拍（盒 ≤0.5px 为 IR 目标），CJK 回退 40px 下 6px 行高差（46 vs 52）为历史基线（docs/07:398-408）。
- 依据: `docs/07:316-408`

### EV-JSVM-01 · JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: L1/Node 静态层已由 audit/tools/wx-ir-audit（禁用 eval/Function/TextEncoder/TextDecoder 的 JSVM 检查器）+ test/ir-loader 无 TextEncoder 模拟提供静态守卫（docs/07:29,90-95,474-478）。但真机 JSVM 缺失全局的最终确认（JSVM 无 TextEncoder/Path2D/Request）与 iOS 15 及以下 Promise 宏任务化时序只能在 L4 真机游戏内日志亲验（docs/07:122-125,461），此前不得标为已覆盖闭环，故如实标 pending-real-device-verify。
- 依据: `audit/tools/wx-ir-audit/check-wx-sources.mjs`、`docs/07:29,122-125,461`

### EV-IMG-01 · 图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: mock 的 new Image() 支持任意相对路径（docs/07:255），测不出真机 RET_NOT_EXISTS 与 URL 编码 SVG 被当路径；所有进入 createImage 的 src 必须统一过 resolveLocalImageSrc（修 platform/wx.js:242 旁路，docs/07:258-260）。模拟器测不出 UNPACK_SKIP_* 真机忽略（docs/07:451）。图片晚到局部槽更新须 L4 验（docs/07:266-281）。
- 依据: `docs/07:252-281`

### EV-GLSTATE-01 · 共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照）

- 可达层级: `L4-real-device-only`；状态: `pending-real-device-verify`；仍需实测层: `L4-real-device`
- 说明: 真机 getParameter 对 GL 对象返回 null 不可信、把 null 写回会毁 three 图标 VAO（docs/07:211-213）；WebGL1 无 VAO 时 saveGlState/restoreGlState 未快照顶点属性状态（docs/07:214-222）。模拟器读回非空测不出，须 L4 GL1 强制臂像素对拍（three 区域与单独 three 一致、图标采样点非背景）。
- 依据: `docs/07:204-222,463`

### EV-H5-01 · 插件 H5 近似预览的定位（L2 上界）

- 可达层级: `L1-mock-verifiable`；状态: `covered-by-existing-tool`；仍需实测层: `L3-simulator, L4-real-device`
- 说明: L2（wechat-preview 插件 H5）只能粗看页面结构与初步报错，不是微信官方 JSVM/WebGL 运行时（docs/07:450）。本离线清单不把任何 L2 静态结论升级为 L3/L4 结论；L2 证据仅作结构初筛标签。
- 依据: `docs/07:450`

## wx API 面枚举（audit/src + audit/crates 静态扫描）

- 扫描文件: 133；API 条目: 0；调用点: 0
- 动态访问留痕: 0 处（wx['拼接/变量']、globalThis['wx']、别名括号等静态不可精确枚举形态只显式留痕，不冒称已审计全貌）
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

## 未验证项清单（全部如实保留，未在任何层标记通过）

| 编号 | 类别 | 状态 | 待验层级 | 说明 |
| --- | --- | --- | --- | --- |
| EV-SYS-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel） |
| EV-CAP-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | 右上角胶囊占位（wx.getMenuButtonBoundingClientRect） |
| EV-CANVAS2D-01 | evidence-gap | `pending-simulator-verify` | L3-simulator, L4-real-device | canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效） |
| EV-WEBGL2-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14） |
| EV-WASM-01 | evidence-gap | `pending-simulator-verify` | L3-simulator, L4-real-device | WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串） |
| EV-FONT-01 | evidence-gap | `pending-simulator-verify` | L3-simulator, L4-real-device | 字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效） |
| EV-TEXT-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | 文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px） |
| EV-JSVM-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化） |
| EV-IMG-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | 图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到） |
| EV-GLSTATE-01 | evidence-gap | `pending-real-device-verify` | L4-real-device | 共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照） |
| boxhead:.hud-tr | capsule-candidate | `pending-real-device-verify` | L4-real-device | 静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对 |
| brick-breaker:.hud-right | capsule-candidate | `pending-real-device-verify` | L4-real-device | 静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对 |
| flippy-knife:.hud-right | capsule-candidate | `pending-real-device-verify` | L4-real-device | 静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对 |
| fruit-ninja:.hud-right | capsule-candidate | `pending-real-device-verify` | L4-real-device | 静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对 |
| sheep-sheep:.hud-right | capsule-candidate | `pending-real-device-verify` | L4-real-device | 静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对 |
| PKG-TRIAL-NONPASS | package-gate-trial-gaps | `fail-in-web-trial` | — | Web site 试算 FAIL=switch-lab(tool-page)；缺产物 pending=无（即使 Web 试算 PASS 也不构成 L3/L4 分包通过） |
| UNVERIFIED-L1-MOCK-RUNTIME | runtime-layer | `not-executed` | L1-mock | 未运行浏览器 wx-smoke 冒烟（本报告为纯 Node 静态审计） |
| UNVERIFIED-L3-SIMULATOR | runtime-layer | `pending-simulator-verify` | L3-simulator | 未启动微信开发者工具模拟器验证分包加载、WXWebAssembly 包路径、wx.loadFont、GL2/强制 GL1 |
| UNVERIFIED-L4-REAL-DEVICE | runtime-layer | `pending-real-device-verify` | L4-real-device | 未开真机亲验；设备型号/OS/微信版本/基础库矩阵、胶囊 rect、真机 JSVM 全局与像素行高全部待用户亲验 |

## 范围与纪律

- 只写: `audit/tools/wx-evidence-prep/**`、`audit/tools/wx-package-gate/**`、`audit/test/wx-evidence-prep/**`、`audit/test/wx-package-gate/**`、`audit/reports/wx-evidence-prep/**`、`audit/reports/wx-package-gate/**`
- 只读源: `audit/src`、`audit/crates`、`games/<id>/site（只读扫描，不写游戏文件）`、`typora-wt-audit/tools/wx-smoke.mjs（只读核对 mock API 名单）`、`真微信合集目录 minigame-1（只读静态字节门复测，不写工程文件）`
- 永不修改: `games/** 源码`、`audit/src/**`、`package.json`、`docs/**`、`已落盘 reports JSON（除非通过正式 CLI 生成，绝不手改数字）`
- 本报告由工具生成，禁止手改 JSON/MD 中的数字；重跑命令见 CLI 用法。
