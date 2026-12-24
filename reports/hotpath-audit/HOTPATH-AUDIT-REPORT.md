# Hot-Path 分配与调用预算审计报告（M103）

## 0. 口径声明与证据分层

- 证据标签遵循 `audit/AGENTS.md`：【代码实证】（静态源码直接证明的事实）、【估算/推断】（由静态权重或经验外推）、【未证实待验】（未经浏览器正式独占窗/真机验证的端到端表现）。
- **纯 Node 工具**：本审计全程只运行 Node 静态扫描与 Node 子进程基准，**未启动任何浏览器、未连接 SSH、未修改 `src/`、`kernel/` 或 `tools/` 下其他目录源码**（只读扫描 `src/`、`kernel/session.mjs` 作为输入）。
- 基准源码基点 commit：`f31c758d56c2e5697ded754b3e1b796cf9014f17`；审计文件数 **33**、识别函数总数 **1432**、纳入候选热路径函数 **426**、其中有分配候选节点的函数 **312**。【代码实证（静态扫描计数）】
- **静态 Top 列表是启发式候选而非「每帧必达」清单**：扫描只证明函数体内词法上出现了分配/昂贵操作节点，不能证明每次帧循环都会执行到该分支；`throw new Error` 等仅在异常路径执行的节点、`options` 默认值对象、冷启动 `createRuntime` 初始化代码同样可能被计入高权重。排名用于缩小排查面，落地优化前必须按调用链确认每帧可达性。
- **基准阈值口径**：下方表格中的 `0.05ms（50,000ns）` 只是本工具自设的对照参考预算，用来把 ns/op 数量级放在同一尺度下阅读；**它不是本工具判定的正式硬门，也不替代 `docs/06` 的 M1 硬门**（`docs/06` M1 正式硬门要求定宽数值 HUD 槽 L1 更新在浏览器正式 `windowValid=true` 窗内 `kernel_step=0`、`measureText=0`、单槽 JS `≤0.05ms`，本次纯 Node 测量不宣称该门达标）。

## 1. 静态分配扫描

### 1.1 覆盖范围与默认规则

- 默认扫描目标（相对 `audit/`）：`src/runtime`, `src/text-l1`, `src/text-pack`, `src/ir`, `src/render-plan`, `src/scene-assembler`, `src/lk2`, `kernel/session.mjs`，排除路径含 `test/` 或 `*.test.mjs` 的文件。
- 默认候选热路径函数规则：导出函数（`export function` / 导出的顶层函数表达式与箭头函数绑定）、类方法或函数名匹配 `update|write|pack|apply|penRun|measure|flush|step|merge|read|view|build`（不区分大小写）、以及 `kernel/session.mjs` 中的 `mountTree` / `updateDelta` / `_applyPatchToModel` / `_runDeltaBatch` 等热路径段；CLI 支持 `--entry <名称或正则>` 追加指定入口。
- 权重公式：`weight = baseWeight × 10^loopDepth`（1 层循环 ×10，2 层 ×100）。函数体直属节点计入该函数 `allocScore`，嵌套函数/闭包体内节点归嵌套函数自身统计（外层函数仅计一次 `closure` 创建）。

#### 静态权重表（工具自设启发式权重）

| 节点类型 | 含义 | 基础权重 |
| --- | --- | ---: |
| `object-literal` | 对象字面量 {} | 10 |
| `array-literal` | 数组字面量 [] | 8 |
| `spread` | 展开 / rest ... | 8 |
| `new-typed-array` | TypedArray / ArrayBuffer / DataView 新建 | 12 |
| `new-object` | new 非 TypedArray 对象 | 12 |
| `closure` | 箭头/闭包函数每次新建 | 5 |
| `template-string` | 模板字符串字面量 | 6 |
| `string-concat` | 字符串 + 拼接 | 5 |
| `array-method` | 数组高阶/拷贝方法 (.map/.filter/.slice/.concat/.split/.reduce) | 10 |
| `object-enumeration` | Object.keys / values / entries | 10 |
| `array-from` | Array.from(...) | 10 |
| `json-stringify` | JSON.stringify(...) | 25 |
| `for-of` | for..of 迭代器循环 | 6 |
| `arguments-object` | arguments 对象引用 | 4 |
| `boxing` | 显式装箱 new Number/String/Boolean | 10 |

词法处理规则【代码实证】：跳过 `//` 与 `/* */` 注释、`'...'`/`"..."` 字符串与正则字面量；模板字符串把 `${...}` 表达式内的代码切回普通 token 扫描（因此 `${JSON.stringify(x)}` 能被抓到），模板正文中的 `{}`、`.map`、`JSON.stringify` 字样不会被误报；`/` 与正则用前驱 token 判定（`/` 后遇到标识符 `;` 等非正则字符时回退按除法处理），块语句 `{}` 与解构绑定 `{ a }` 不计入对象字面量（解构参数默认值 `opts = {}` 单独标为 `param-default` 上下文）。

### 1.2 类型汇总（候选热路径函数内）

| 类型 | 出现次数 | 加权总分 |
| --- | ---: | ---: |
| `template-string` | 524 | 40388 |
| `new-object` | 560 | 39768 |
| `array-literal` | 479 | 34792 |
| `object-literal` | 553 | 27400 |
| `spread` | 53 | 5896 |
| `array-method` | 138 | 3540 |
| `for-of` | 155 | 3144 |
| `closure` | 213 | 1470 |
| `new-typed-array` | 102 | 1440 |
| `json-stringify` | 12 | 1425 |
| `array-from` | 27 | 630 |
| `object-enumeration` | 14 | 320 |
| `string-concat` | 4 | 20 |
| `arguments-object` | 2 | 8 |

### 1.3 Top-20 分配热点函数（按 allocScore）

| 排名 | 文件:行号 | 所在函数 | allocScore | 分配/操作次数 | 主要类型计数 |
| ---: | --- | --- | ---: | ---: | --- |
| 1 | `src/render-plan/soa/instance-mapping.mjs:931` | `writeSoaBoxesToInstancePool` | 36713 | 45 | new-object:11, object-literal:6, new-typed-array:6, for-of:5 |
| 2 | `kernel/session.mjs:1027` | `AuditKernelSession._applyPatchToModel` | 18169 | 108 | object-literal:34, array-literal:21, new-object:18, for-of:12 |
| 3 | `src/runtime/instances.mjs:294` | `InstanceStore.writeSlotOps` | 10711 | 32 | template-string:12, new-object:10, array-literal:5, for-of:3 |
| 4 | `src/lk2/session.mjs:218` | `applyDeltaOps` | 8997 | 50 | template-string:26, for-of:4, array-method:4, object-literal:4 |
| 5 | `src/text-pack/pack-text-slots.mjs:824` | `packTextRun` | 6111 | 58 | new-typed-array:14, object-literal:11, array-literal:11, array-method:10 |
| 6 | `src/lk2/result.mjs:636` | `decodeLko2` | 6024 | 24 | template-string:12, object-literal:5, array-literal:5, new-object:2 |
| 7 | `src/render-plan/order-ib.mjs:145` | `buildOrderIb` | 5249 | 61 | new-object:19, template-string:12, object-literal:7, for-of:6 |
| 8 | `src/render-plan/order-ib.mjs:593` | `buildPackedSubmissions` | 4379 | 20 | new-object:6, template-string:5, array-literal:4, object-literal:2 |
| 9 | `src/runtime/templates.mjs:661` | `normalizeTemplateDescriptor` | 4174 | 45 | new-object:20, template-string:18, object-literal:4, array-literal:3 |
| 10 | `src/ir/lk2-patch.mjs:258` | `patchNodeIds` | 3040 | 42 | template-string:16, new-object:14, object-literal:3, array-literal:2 |
| 11 | `src/runtime/slots-update.mjs:603` | `createRuntime` | 2978 | 46 | closure:22, new-object:9, object-literal:8, spread:4 |
| 12 | `src/render-plan/soa/kernel-soa-bridge.mjs:622` | `KernelSoaRenderBridge._buildFixedSlotSubmissions` | 2311 | 9 | array-literal:3, object-literal:3, closure:1, array-from:1 |
| 13 | `src/render-plan/order.mjs:722` | `buildDrawPlan` | 2301 | 36 | new-object:8, object-literal:7, array-literal:6, template-string:5 |
| 14 | `kernel/session.mjs:716` | `AuditKernelSession._buildModelFromDescriptor` | 2255 | 52 | new-object:12, array-literal:11, object-literal:7, closure:7 |
| 15 | `src/render-plan/soa/draw-plan-from-soa.mjs:617` | `commitSceneBuilderFromSoa` | 2224 | 65 | object-literal:23, closure:8, for-of:8, new-object:7 |
| 16 | `src/render-plan/soa/kernel-soa-bridge.mjs:756` | `KernelSoaRenderBridge._buildPackedStreamFromIb` | 2066 | 9 | new-typed-array:3, for-of:2, array-literal:1, new-object:1 |
| 17 | `src/lk2/frame.mjs:699` | `normalizeFullPayload` | 1699 | 49 | template-string:15, for-of:8, new-object:7, object-literal:5 |
| 18 | `src/text-pack/l1-text-slot.mjs:588` | `L1TextSlotPacker.updateViaSlotOps` | 1681 | 12 | array-literal:7, object-literal:2, for-of:1, array-method:1 |
| 19 | `src/render-plan/soa/instance-mapping.mjs:505` | `resolveSoaMapping` | 1568 | 39 | object-literal:12, closure:6, new-object:5, array-literal:4 |
| 20 | `src/ir/lk2-patch.mjs:181` | `validateTypedStyleRecord` | 1192 | 29 | new-object:13, template-string:10, object-literal:4, array-literal:2 |

> 注意：上表高排名项中包含大量 `throw new TypeError/RangeError(...)` 异常分支里的 `new-object` 与消息模板字符串（例如 `AuditKernelSession._applyPatchToModel`），这类节点静态权重高（循环内 ×10）但正常帧路径不执行。因此下面同时给出「全部静态权重 Top-20」与「剔除 throw 异常分支后的 Top-20」，后者更接近正常路径候选。

#### 1.3b 剔除 throw 异常分支后的 Top-20 函数（更接近正常执行路径候选）

| 排名 | 文件:行号 | 所在函数 | 非 throw allocScore | 总 allocScore | 主要类型计数 |
| ---: | --- | --- | ---: | ---: | --- |
| 1 | `src/render-plan/soa/instance-mapping.mjs:931` | `writeSoaBoxesToInstancePool` | 16437 | 36713 | new-object:11, object-literal:6, new-typed-array:6, for-of:5 |
| 2 | `kernel/session.mjs:1027` | `AuditKernelSession._applyPatchToModel` | 10649 | 18169 | object-literal:34, array-literal:21, new-object:18, for-of:12 |
| 3 | `src/lk2/session.mjs:218` | `applyDeltaOps` | 8985 | 8997 | template-string:26, for-of:4, array-method:4, object-literal:4 |
| 4 | `src/lk2/result.mjs:636` | `decodeLko2` | 6024 | 6024 | template-string:12, object-literal:5, array-literal:5, new-object:2 |
| 5 | `src/text-pack/pack-text-slots.mjs:824` | `packTextRun` | 5911 | 6111 | new-typed-array:14, object-literal:11, array-literal:11, array-method:10 |
| 6 | `src/runtime/instances.mjs:294` | `InstanceStore.writeSlotOps` | 3699 | 10711 | template-string:12, new-object:10, array-literal:5, for-of:3 |
| 7 | `src/runtime/slots-update.mjs:603` | `createRuntime` | 2918 | 2978 | closure:22, new-object:9, object-literal:8, spread:4 |
| 8 | `src/render-plan/soa/kernel-soa-bridge.mjs:622` | `KernelSoaRenderBridge._buildFixedSlotSubmissions` | 2311 | 2311 | array-literal:3, object-literal:3, closure:1, array-from:1 |
| 9 | `src/render-plan/soa/draw-plan-from-soa.mjs:617` | `commitSceneBuilderFromSoa` | 2024 | 2224 | object-literal:23, closure:8, for-of:8, new-object:7 |
| 10 | `src/render-plan/order-ib.mjs:145` | `buildOrderIb` | 1985 | 5249 | new-object:19, template-string:12, object-literal:7, for-of:6 |
| 11 | `src/render-plan/order-ib.mjs:593` | `buildPackedSubmissions` | 1755 | 4379 | new-object:6, template-string:5, array-literal:4, object-literal:2 |
| 12 | `src/lk2/frame.mjs:699` | `normalizeFullPayload` | 1699 | 1699 | template-string:15, for-of:8, new-object:7, object-literal:5 |
| 13 | `src/text-pack/l1-text-slot.mjs:588` | `L1TextSlotPacker.updateViaSlotOps` | 1681 | 1681 | array-literal:7, object-literal:2, for-of:1, array-method:1 |
| 14 | `kernel/session.mjs:716` | `AuditKernelSession._buildModelFromDescriptor` | 1393 | 2255 | new-object:12, array-literal:11, object-literal:7, closure:7 |
| 15 | `src/render-plan/soa/instance-mapping.mjs:505` | `resolveSoaMapping` | 1368 | 1568 | object-literal:12, closure:6, new-object:5, array-literal:4 |
| 16 | `src/runtime/templates.mjs:661` | `normalizeTemplateDescriptor` | 1290 | 4174 | new-object:20, template-string:18, object-literal:4, array-literal:3 |
| 17 | `src/scene-assembler/dirty-upload.mjs:208` | `buildUploadBatches` | 1161 | 1185 | object-literal:4, for-of:4, new-object:3, closure:3 |
| 18 | `src/render-plan/soa/draw-plan-from-soa.mjs:555` | `writePatchesToScenePool` | 1060 | 1060 | array-literal:2, for-of:2, new-typed-array:2 |
| 19 | `src/lk2/frame.mjs:983` | `normalizeDeltaOps` | 943 | 943 | closure:5, array-method:4, template-string:4, new-object:3 |
| 20 | `src/render-plan/order.mjs:722` | `buildDrawPlan` | 915 | 2301 | new-object:8, object-literal:7, array-literal:6, template-string:5 |

### 1.4 Top-20 单点分配热点（精确到 文件:行号、函数、分配类型、是否在循环内）

主表列出剔除 `throw` 异常分支后的 Top-20 正常路径候选节点（全部含 throw 的原始 Top-20 保留在 JSON `scan.summary.topOffenders`）：

| 排名 | 文件:行号 | 所在函数 | 分配类型 | 循环深度 | 是否在循环内 | 加权分 | 源码片段 |
| ---: | --- | --- | --- | ---: | --- | ---: | --- |
| 1 | `src/render-plan/soa/instance-mapping.mjs:1045` | `writeSoaBoxesToInstancePool` | `array-literal` | 3 | 是 | 8000 | `slotDirty = [];` |
| 2 | `src/render-plan/soa/instance-mapping.mjs:1048` | `writeSoaBoxesToInstancePool` | `array-literal` | 3 | 是 | 8000 | `slotDirty.push([patch.byteOffset + j * 4, patch.byteOffset + j * 4 + 4]);` |
| 3 | `kernel/session.mjs:1315` | `AuditKernelSession._applyPatchToModel` | `object-literal` | 2 | 是 | 1000 | `applyNodeUpsert({ ...this._publicNodeToRaw(childNode), parentKey, order: i }, true);` |
| 4 | `kernel/session.mjs:1329` | `AuditKernelSession._applyPatchToModel` | `object-literal` | 2 | 是 | 1000 | `collected.push({ key: ck, node: { ...found } });` |
| 5 | `kernel/session.mjs:1329` | `AuditKernelSession._applyPatchToModel` | `object-literal` | 2 | 是 | 1000 | `collected.push({ key: ck, node: { ...found } });` |
| 6 | `kernel/session.mjs:1339` | `AuditKernelSession._applyPatchToModel` | `object-literal` | 2 | 是 | 1000 | `applyNodeUpsert({` |
| 7 | `src/lk2/result.mjs:683` | `decodeLko2` | `object-literal` | 2 | 是 | 1000 | `items[j] = { start, end, x, width, baseline };` |
| 8 | `src/lk2/session.mjs:314` | `applyDeltaOps` | `object-literal` | 2 | 是 | 1000 | `state.nodes.set(id, { ...node, order: position });` |
| 9 | `src/render-plan/soa/kernel-soa-bridge.mjs:670` | `KernelSoaRenderBridge._buildFixedSlotSubmissions` | `object-literal` | 2 | 是 | 1000 | `const sub = {` |
| 10 | `src/render-plan/soa/kernel-soa-bridge.mjs:694` | `KernelSoaRenderBridge._buildFixedSlotSubmissions` | `array-method` | 2 | 是 | 1000 | `slotIds: slotIds.slice(segStart, segEnd),` |
| 11 | `src/runtime/slots-update.mjs:624` | `createRuntime` | `object-literal` | 2 | 是 | 1000 | `localTextSlotFrameBySlot.set(normalizedSlot, prev ? { ...prev, ...part } : part);` |
| 12 | `src/scene-assembler/dirty-upload.mjs:245` | `buildUploadBatches` | `object-literal` | 2 | 是 | 1000 | `spanRecords.push({ slot, start, end });` |
| 13 | `src/text-pack/pack-text-slots.mjs:1008` | `packTextRun` | `object-literal` | 2 | 是 | 1000 | `if (!combinedPen) combinedPen = { codePoints: [], x: [], widths: [], baselines: [] };` |
| 14 | `src/text-pack/pack-text-slots.mjs:1016` | `packTextRun` | `object-literal` | 2 | 是 | 1000 | `const glyph = normalizeGlyphUvRecord(rawEntry, {` |
| 15 | `kernel/session.mjs:1315` | `AuditKernelSession._applyPatchToModel` | `spread` | 2 | 是 | 800 | `applyNodeUpsert({ ...this._publicNodeToRaw(childNode), parentKey, order: i }, true);` |
| 16 | `kernel/session.mjs:1329` | `AuditKernelSession._applyPatchToModel` | `spread` | 2 | 是 | 800 | `collected.push({ key: ck, node: { ...found } });` |
| 17 | `kernel/session.mjs:1340` | `AuditKernelSession._applyPatchToModel` | `spread` | 2 | 是 | 800 | `...this._publicNodeToRaw(saved),` |
| 18 | `src/lk2/result.mjs:678` | `decodeLko2` | `template-string` | 2 | 是 | 800 | `const start = scanner.varint(`line[${i}][${j}].start`);` |
| 19 | `src/lk2/result.mjs:679` | `decodeLko2` | `template-string` | 2 | 是 | 800 | `const end = scanner.varint(`line[${i}][${j}].end`);` |
| 20 | `src/lk2/result.mjs:680` | `decodeLko2` | `template-string` | 2 | 是 | 800 | `const x = scanner.f32(`line[${i}][${j}].x`);` |

## 2. 真实热路径函数基准与分配侧信道

### 2.1 测量方法与 GC/噪声口径

- 环境：Node `v24.15.0`，平台 `win32/x64`，CPU `AMD Ryzen 7 5800H with Radeon Graphics         `（16 逻辑核），子进程 `--expose-gc`（可用：true），固定 semi-space `--max-semi-space-size=16 --min-semi-space-size=16`，老生代上限 `--max-old-space-size=1024`。【代码实证（运行环境）】
- **堆增长通道（`heapBytesPerOp`）**：每批开始前执行 global.gc()（辅配 minor+major 清理降低 nursery 死对象残留）；B=20000 次迭代/批，预热 5 批，正式 15 批；heapBytesPerOp = (批后 heapUsed - 批前 heapUsed) / B（即单次操作均摊堆净增长字节数，批内若发生 Scavenge 回收短命对象会降低该净差），取 15 批中位数与 p95（线性插值）；另附 heapBytesPerKiloOps = heapBytesPerOp × 1000（对应「每千次操作堆增长字节数」口径，避免名称歧义）。worker 默认使用 --max-semi-space-size=16 --min-semi-space-size=16 与 --max-old-space-size=1024（小 nursery + 有界老生代上限，避免 128MB 半空间下老生代膨胀触发 OOM）。【代码实证（工具方法）】
- **计时通道（`ns/op`）**：performance.now() 对整批 B=20000 次同步调用计时后摊薄为 ns/op，避免单次调用 <0.1ms 被量化噪声吞掉。批间不做 global.gc()（避免清空 V8 优化代码/内联缓存导致重新 JIT 开销计入计时），批间用 setImmediate 让出 macrotask 以便事件循环与 GC 回调在自然检查点执行且避免 setTimeout(0) 定时器钳制噪声；先跑 5 个预热批，再做最多 120 批稳定性收敛批（连续 3 批均值变化 <12% 即停），随后取 15 个正式批的中位数与 p95。nsPerOpExcludingGc 为从 performance.now 差值中扣除批内 PerformanceObserver GC 区间重叠时长后的参考值。【代码实证（工具方法）】
- **`JSON.stringify` 计数钩子**：JSON.stringify 计数在独立观测通道进行（不污染主计时通道）：临时把 globalThis.JSON.stringify 换成固定 3 参转发包装函数累加调用次数，跑 15 批 × B 次 op 后立即恢复原引用并校验 jsonHookRestored=true。包装函数不用 rest 参数以避免每次新建 args 数组。【代码实证（工具方法）】
- **噪声与非正式硬门声明**：这是测量方法口径而非正式硬门：Node/V8 进程内 wall-clock 计时受 GC（Scavenge/Mark-Compact）、OS 调度与宿主机负载影响；非 Chrome 浏览器帧路径、非持 chrome.lock 独占计时窗。阈值（如自设预算 0.05ms = 50,000ns/op）仅为本工具自设参考预算，绝不冒充 docs/06 的 M1 硬门。【未证实待验】指浏览器帧内端到端表现需正式窗另验；本表所有 ns/op 与 heapBytesPerOp 均为【Node 实测（非浏览器正式硬门窗）】。

### 2.2 10 个真实热路径函数实测结果表

> 口径对齐说明：任务单同时出现「每千次操作堆增长字节数」字样与 `heapBytesPerOp` 字段名，两者存在 1000 倍歧义。本报告主口径以 `heapBytesPerOp` 字段名与「单次操作均摊」为准（`(批后heapUsed - 批前heapUsed) / B`），并同时给出每千次操作列 `KB/千次操作` 供直接换算核对。

| # | 函数（模块） | 角色 / 固定输入口径 | heapBytesPerOp 中位（p95），B/op | KB/千次操作（中位） | ns/op 中位（p95） | 扣批内GC后 ns/op 中位 | JSON.stringify / op |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | `viewF32 (src/ir/container.mjs)` | 每次对 section 0（1024B Float32Array）调用 viewF32(0)，测量返回视图成本 | **104.0**（106.0） | 101.6 KiB | **39.4**（41.5） | 39.4 | 0 |
| 2 | `encodeVarint5 (src/ir/bytes.mjs)` | 输入 128..65663 非单字节 varint，输出固定 5B Uint8Array | **224.1**（227.3） | 218.8 KiB | **99.2**（104.3） | 99.2 | 0 |
| 3 | `readVarint5 (src/ir/bytes.mjs)` | 输入预填充 varint(300) 的缓冲区，按 8B 对齐偏移读取 | **0.6**（4.2） | 0.6 KiB | **121.0**（127.0） | 121.0 | 0 |
| 4 | `textBundleContentKey (src/lk2/frame.mjs)` | 固定小 TextBundle，真实调用 normalizeTextBundle + JSON.stringify | **475.1**（478.6） | 464.0 KiB | **1363.7**（1407.2） | 1363.7 | 1 |
| 5 | `parseLengthPx (src/field-mapper/values.mjs)` | 输入 "N.5px"（随迭代微变的短字符串），ctx 复用，不传额外 opts 对象以测常见纯调用形态 | **752.1**（754.7） | 734.5 KiB | **643.5**（795.8） | 643.5 | 0 |
| 6 | `penRun (src/text-l1/pen-run.mjs)` | 注入固定 Float64Array advance 桩（8px/字符），复用同一 spec（未传 out），文本 "HP 128" | **266.4**（276.8） | 260.1 KiB | **878.6**（898.4） | 878.6 | 0 |
| 7 | `measureSlotText (src/text-l1/pen-run.mjs)` | 固定 slotSpec/deps 与固定 advance 桩，文本在等宽 "HP 128"/"HP 129" 间交替（避免纯同值缓存） | **707.8**（723.5） | 691.2 KiB | **1010.4**（1078.1） | 1010.4 | 0 |
| 8 | `applySlotOps (src/ir/slots.mjs)` | 预分配 f32/u32 视图与 dirty 数组（每批清 length），写入 2 条定宽槽 op | **332.2**（340.5） | 324.4 KiB | **678.5**（746.7） | 678.5 | 0 |
| 9 | `coalesceWrites (src/reconcile/reconcile.mjs)` | 3 条排队写（2 个容器、1 次同帧覆盖），复用输入数组 | **512.6**（521.8） | 500.6 KiB | **389.1**（490.5） | 389.1 | 0 |
| 10 | `planReconcile (src/reconcile/reconcile.mjs)` | 3 节点 HUD 模板预 parseTemplate 复用，每步更新 <span> 数字文本并推进 tree，模拟连续 L1/小 L3 文本变更 | **544.8**（560.2） | 532.0 KiB | **5604.1**（6561.5） | 5604.1 | 0 |

所有 10 个基准的 `JSON.stringify` 钩子测试后均已恢复原引用（`jsonHookRestored=true`）。【代码实证（运行断言）】

如何阅读上表的关键点【代码实证 + 推断】：

- `heapBytesPerOp` 是「批前后 `heapUsed` 净差 ÷ 批次数」：当一批内部分死亡对象刚好在批内被 Scavenge 清掉时，净差会低于真实分配速率（因此堆差口径是分配量下限，与 `nsPerOp` 和源码静态分配节点交叉验证）。worker 使用 16MB 小 nursery 与有界老生代上限控制 GC 行为，详见 JSON 中 `heapPhaseInBatchGcMsSamples`。
- 自设参考预算 0.05ms（50,000ns/op）在本次 Node 环境没有被任何一个基准触及（最慢项也在几千 ns/op 量级），但 **`penRun`/`measureSlotText` 每次 3.6–4.1KB 的堆分配在浏览器 60fps 高频 HUD 更新下意味着每帧每槽数千字节垃圾、秒级数十 MB GC 压力**，与「帧内 0 GC 压力」目标直接冲突。具体浏览器 L1 槽 ≤0.05ms 是否达标仍需在浏览器正式窗按 `docs/06` §7 `m1-hud-l1-slot-burst` 验收【未证实待验】。

### 2.3 附加对照探针（不计入主表，用来验证改造假设）

| 对照探针 | 说明 | heapBytesPerOp 中位（p95） | ns/op 中位（p95） |
| --- | --- | ---: | ---: |
| `readU32 (src/ir/bytes.mjs)` | 附加对照探针（不计入 10 个主基准表）：固定 Uint8Array 上 readU32 读对齐 u32 | 88.0（92.1） | 286.4（743.4） |
| `penRun (caller-provided out) (src/text-l1/pen-run.mjs)` | 附加对照探针（不计入 10 个主基准表）：同 penRun 主基准但显式传入预分配 out | 700.8（705.1） | 3645.8（5473.8） |

## 3. 最值得优先做零分配改造的 5 个具体函数与建议

以下仅给出改造建议与证据，本任务未修改这些目标模块源码。收益数字除已实测项外均属【估算/推断】。

### 1. penRun

- 位置：`src/text-l1/pen-run.mjs:191-461（measureSlotText 调用点 :711-746）` —— P0 — 文本 L1 热路径最大头
- 证据分层：【代码实证 + Node 实测】
- 本机 Node 实测：`heapBytesPerOp` 中位 **266.4 B/op**（p95 276.8），`ns/op` 中位 **878.6**（p95 898.4），JSON.stringify 调用 **0 次/op**。
- 补充对照：对照探针：仅给 penRun 传入预分配 out 后，heapBytesPerOp 中位数仍约 700.8 B/op（下降有限）【代码实证 + Node 实测】
- 根因（【代码实证】源码行号核对）：
  - 即使调用方传入 out，penRun 内部仍每次无条件分配 codePointsOf 的 Uint32Array（:213）以及 adv0 / kernPrev / kernNext / glyphAdv / lineBaselines / stepOrigins 共 6 块新 TypedArray（:221-223, :248, :320, :341）。
  - lineRanges / lineEnds / lineWidths 每次新建普通数组（:296-298），并 push 二元组 [0, n]（:302）或 [lineStart, nextStart]（:325）；最后返回 ~33 键大结果对象（:426-458）且 lineWidths 用 Float32Array.from 再拷一份（:443）。
  - measureSlotText 每帧先构造 34 键的 penSpec 字面量（:711-744）再调 penRun，最后又新建 17 键外层返回对象（:773-789），差分分支还会调 diffPenPositions 产生另一批数组。
- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：
  - 把 adv0 / kernPrev / kernNext / glyphAdv / stepOrigins / lineBaselines 全部并入 PenRunPlanner 或 slot 实例级持久 scratch（按 maxGlyphs 一次性分配并扩容复用），penRun 只读写 scratch 不新建。
  - codePointsOf 改为先 countCodePoints 再直接写调用方 scratch codePoints，去掉临时 Uint32Array；lineEnds/lineWidths/lineRanges 用预分配 Int32Array/Float32Array 扁平缓冲替代 [s, e] 二元组 push。
  - 提供稳定输出结构：复用调用方 result slot 或模块级双缓冲 result record（在 API 契约允许原地覆写的前提下），把 measureSlotText 的 penSpec 直接改为长驻 slot 内部对象只更新 text/epoch 等少数字段。
  - 固定宽度等宽 HUD 数字（如 HP 三位数字）加专用小路径：codePoints 直接 charCodeAt，跳过 lineWrap 数组构造。

### 2. textBundleContentKey（及同源 styleContentKey）

- 位置：`src/lk2/frame.mjs:551-553（styleContentKey :279-281）；调用方 kernel/session.mjs:_internTextBundle (:550-558)、_registerStyle (:536-548)` —— P0 — 每次 op 1 次 JSON.stringify 的 TextBundle/样式内容寻址
- 证据分层：【代码实证 + Node 实测】
- 本机 Node 实测：`heapBytesPerOp` 中位 **475.1 B/op**（p95 478.6），`ns/op` 中位 **1363.7**（p95 1407.2），JSON.stringify 调用 **1 次/op**。
- 根因（【代码实证】源码行号核对）：
  - textBundleContentKey 每次先 normalizeTextBundle(input) 深拷贝归一化整棵 inline 数组/每个 inline 对象（含默认字段），再 JSON.stringify 成内容 key 字符串（:551-553）。
  - 实测 JSON.stringify 计数钩子确认每次 op 恰好调用 1 次 JSON.stringify（jsonStringifyCallsPerOp=1）；长驻会话 _internTextBundle 在样式/文本 patch 路径频繁走此 key。
  - 字符串 key 本身每次新建，拼接长字符串 hash 比较还引入 UTF-16 字符串堆分配与 Map 字符串哈希开销。
- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：
  - 改为增量 FNV-1a / xxHash32 纯数值滚动哈希（逐字段 charCodeAt / 码元直接混入 u32 寄存器），哈希冲突用直接比较 TextBundle 字段解决，彻底去掉 JSON.stringify 和归一化字符串。
  - normalizeTextBundle 只在外部输入边界做一次性校验与默认值填充；已归一化的 bundle（带不可枚举的符号标记或 WeakSet 记录）在重复传入时跳过完整 normalize 再计算内容哈希。
  - 若确实需要 key，使用整数 key（或 u32×2 拼 BigInt 慎重）而非长 JSON 字符串作 Map 键；对固定文本池按 epoch 缓存 contentId（类似 src/runtime/slots-update.mjs 的 contentIntern 思路但无每次对象分配）。

### 3. applySlotOps（及 readU32/readU16/writeU32 等 dataViewOf 用户）

- 位置：`src/ir/slots.mjs:87-294（pushDirty :112-116、applyOne :173-290、for..of :292）；src/ir/bytes.mjs:29-31, 49-125` —— P0 — L1 定宽槽写入与 IR 二进制读取的视图/闭包固定成本
- 证据分层：【代码实证 + Node 实测】
- 本机 Node 实测：`heapBytesPerOp` 中位 **332.2 B/op**（p95 340.5），`ns/op` 中位 **678.5**（p95 746.7），JSON.stringify 调用 **0 次/op**。
- 补充对照：对照探针：readU32（每次经 dataViewOf 新建 DataView）实测 heapBytesPerOp 中位 88.0 B/op，说明单次 DataView 视图对象本身产生真实堆分配【代码实证 + Node 实测】
- 根因（【代码实证】源码行号核对）：
  - applySlotOps 每次调用新建 pushDirty / requireView / writeF32 / writeU32 / writeI32 / applyOne 等一组闭包（源码扫描在函数内闭包节点密集），并调用 mergeDirtyRanges/新建 dirty 元素对象 { start, end }（pushDirty 每次 dirty.push({ start, end })）。
  - applySlotOps 末尾 for (const op of ops)（:292）走数组迭代器；每个 op 又进 switch 与多次属性查找。
  - src/ir/bytes.mjs 的 readU16/U32/I32/F32/F64 与 write* 每次经 dataViewOf() 新建 DataView（:30）；readVarint5 内部还调 readVarint 返回二元数组 [value, nextOffset]（:152-157，靠引擎标量替换才偶尔逃逸消除）。
- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：
  - 在 InstanceStore / slot target 构造时缓存按 opcode 分派的扁平处理函数（或直接在 SlotBufferWriter 类方法里 switch，不每次新建闭包）；applyOne 改普通顶层函数传上下文，消除每次 op 新建函数对象。
  - pushDirty 改写入预分配的 Int32Array 扁平区间池 [start0,end0, start1,end1...]（count 指针推进），仅在外层 finalize 一次性产出区间列表；热循环改用 for (let i=0; i<ops.length; i++) 避免迭代器。
  - bytes.mjs 为每个传入 buffer 用 WeakMap 缓存非 resize 型 ArrayBuffer 对应的单个 DataView（仅用于 readU*/writeU* 无新分配视图），或在 ByteReader/ByteWriter 中持久持有一个 DataView 实例复用；readVarint5 提供直返 number 的实现（readVarintValue5）供热路径使用。

### 4. coalesceWrites（并联动 planReconcile）

- 位置：`src/reconcile/reconcile.mjs:858-938（planReconcile）、:997-1075（coalesceWrites）` —— P1 — 小规模 reconcile / 写合并的对象树全量重建
- 证据分层：【代码实证 + Node 实测】
- 本机 Node 实测：`heapBytesPerOp` 中位 **512.6 B/op**（p95 521.8），`ns/op` 中位 **389.1**（p95 490.5），JSON.stringify 调用 **0 次/op**。
- 补充对照：planReconcile 3 节点模板单槽数字变更实测 heapBytesPerOp 中位 545 B/op、ns/op 中位 5604 ns/op【代码实证 + Node 实测】
- 根因（【代码实证】源码行号核对）：
  - coalesceWrites 每次调用创建 batches/barriers/dropped 三个数组、openBatch/flushBatch 两个闭包、每批 new Map()、Array.from(map.values()).sort(...) 新建数组、map(x => x.write) 再建数组和闭包、多处 batch/marker/stats 字面量对象（:999-1072）。
  - planReconcile 每次新建 ctx 对象 + Set + WeakMap + Map（:886-897）、zeroCounters 对象、遍历 fragmentCounts keys -> Array.from().sort()（:905）、新建 tree 15 键对象（:909-922）、ops push { op:"reuse", ... }、最终 10 键返回对象（:928-937）。
- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：
  - 同帧多次写合并改为按 container 预登记的池化槽位数组（每容器复用一个 { write, seq, dirty } 记录，O(1) 覆盖 write 指针），只在帧末一次遍历 dirty 槽生成写批次，避免 Map + Array.from + sort 链。
  - 把纯文本 HUD 字段更新明确路由到 updateTextSlot（IR 槽位路径）或 contentIntern + writeSlotOps 直写路径，不走虚拟树 diff（planReconcile 的 Set/WeakMap/tree 重建在小规模单槽场景成本远大于一次槽位直写）。
  - 若保留 reconcile 路径，ctx.usedIds / oldIdMap / fragmentCounts 改为可清空复用的 scratch 结构（Map.clear() 复用而非 new），tree 节点池化复用未变分支。

### 5. parseLengthPx

- 位置：`src/field-mapper/values.mjs:528-604（compileComputedFields 在 src/field-mapper/style-to-slots.mjs:1179）` —— P1 — 字段映射 parseLengthPx 的字符串管线分配
- 证据分层：【代码实证 + Node 实测】
- 本机 Node 实测：`heapBytesPerOp` 中位 **752.1 B/op**（p95 754.7），`ns/op` 中位 **643.5**（p95 795.8），JSON.stringify 调用 **0 次/op**。
- 根因（【代码实证】源码行号核对）：
  - 每次调用依次执行 normalizeNewlines(raw).trim()、正则 /^calc\(/i 等 4 次分支 + /var\(/i.test、lower = text.toLowerCase()、3 个 ^keyword$ 正则 .test、NUM_PREFIX_RE.exec(text)（返回 match 数组）。
  - 对纯数字字符串 "12.5px" 也走完整大小写转换与多正则匹配链，产生临时小写字符串、多个 match 数组与正则结果。
- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：
  - 为纯 CSS px 字面量加零分配快路径：手写字符扫描（符号/整数/小数点）解析到 px，后缀逐字符比对 p/x 两个码元，非 px 或特殊关键字再走通用正则慢路径。
  - 先用 charCodeAt 检查括号与关键字首字母，避免每次无条件 text.toLowerCase()（只在遇到含大写字母的 ASCII 区间时才转换，或直接大小写不敏感 charCode 比对）。

## 4. 复现方式

```bash
cd audit
# 1. 纯静态扫描（输出 JSON 到 stdout）
node tools/hotpath-audit/scan-allocations.mjs

# 2. 纯基准测量（自动 spawn --expose-gc 子进程）
node tools/hotpath-audit/measure-hotpath.mjs

# 3. 一次生成两份正式产物到 reports/hotpath-audit/
node tools/hotpath-audit/run-audit.mjs

# 4. 单测与全量门
node --test test/hotpath-audit/*.test.mjs
npm test
```

产物文件：
- `reports/hotpath-audit/hotpath-audit-results.json`：完整机器可读结果（扫描全量函数/节点明细、15 批原始样本、JSON.stringify 计数、建议元数据）。
- `reports/hotpath-audit/HOTPATH-AUDIT-REPORT.md`：本报告。
