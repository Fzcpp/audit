# `statePatch` 离线字段差分与幂等覆盖烘焙报告（M50）

> 本报告与 `state-patches-results.json` 由 `audit/tools/state-baker/run-bake.mjs` 实测生成；浏览器采集在腾讯云 `audit-tencent`（Linux）远端 Chromium 执行，全程使用全局排他锁 `/usr/local/bin/audit-with-browser-lock`（`flock -w 600 /tmp/audit-remote-browser.lock`）、单次仅开启 1 个 Chromium 实例并在 `finally` 关闭，远端临时目录 `~/audit-work/<task>/` 跑完删除。Windows 本机未启动任何 Chrome/Playwright 浏览器，未修改任何 `games/**` 或 `typora-wt-audit` 文件，未在本机 `.team/` 创建任何锁或槽文件。

## 1. 执行环境与工具链契约【代码实证】

- 远端 Node：`/usr/local/bin/node`（Linux x86_64）；远端 Chromium 版本：**140.0.7339.16**
- User-Agent：`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.7339.16 Safari/537.36`
- Playwright 1.55.0（`/opt/audit-runner-tools/node_modules`） + `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`
- 复用的已合入模块（未重写）：`audit/tools/compiler/compile-templates.mjs`（M37 `compileAir1Package` / `verifyCompiledPackage`）、`audit/src/ir-loader`（M27 `openContainer`/`openTemplatePackage`/`materializeStateOps`）、`audit/src/ir/slots.mjs`（M14 `applySlotOps`/`mergeDirtyRanges`）。
- `field-mapper` 依赖说明：M48 的 `field-mapper` **未合入当前分支基线**（`tower-base` 快照 `cacdeb5` 下 `find audit` 与相邻 worktree `wt-48` 均无 `field-mapper` 文件），故按任务单要求在 `tools/state-baker/field-plan.mjs` 内置纯 JS RGBA/长度/矩阵转换器与碰撞无关字段布局表，不跨 scope import 不存在的模块。
- `compileAir1Package` 编译输入字段名（逐字核对 `tools/compiler/compile-templates.mjs`）：模板项 `{ templateSourceId, variantKey?, defaultBytes: { f32, u32, u16, u8 }, slots, statePatches: [{ stateId, dirtyClassMask, flagsAndTransitionSpec, patches: [[slotByteOffsetInPool, valueType, value], ...] }] }`；每个 entry 编码为 16B：`word0=slotByteOffsetInPool`、`word1=valueType`（`1=F32,2=U32,3=I32,4=U16,5=U8,6=I16`）、`word2` 起 8B 值区（`F32` 用 DataView `setFloat32(..., true)` 写 `@+8` 单个 f32）、高位保留字节全 0。`dirtyClassMask` 位编码 **bit0=`LAYOUT`(1)、bit1=`GEOM`(2)、bit2=`FIELD`(4)**。
- 过渡与动画处理：状态采集中为获取停稳终值注入 `transition:none!important; animation:none!important`（否则切换后立刻 `getComputedStyle` 会采到 `border-color` Oklab 过渡中间值，实测 `bTop` 曾返回 `oklab(...)` 而非 `rgb(...)`，导致颜色偏差）。CSS transition 语义本身属于槽位过渡状态机（§3.4/§7.3 `transitionSpecId`），不在本 baker 的瞬时目标字段覆盖范围。

## 2. 核心幂等不变量与字段全集覆盖

遵循 `docs/02-IR-SPEC-AND-SLOTS.md` §7.3/§7.4：**`statePatch[targetStateKey]` 覆盖全部可变字段全集在该目标状态下的确定终值（含缺失字段回填基准默认值）**，绝不用「相对前一状态的差值」做链式差分，消除 `A→B→C` 残留 B 字段与状态切换顺序依赖。

### `dirtyClassMask` 推导规则【代码实证 + 映射表】

- 颜色/圆角/`opacity`/`transform`/`visibility`/`border-*-style`：仅 `FIELD`（bit2 = `0x4`），依据 `02` §5.3 与 `tree.js` `LAYOUT_PROPS`（不含 `opacity`/`visibility`）；`transform` 写 `V_MAT_LINEAR`（16..28）与 `C_x/C_y`（32/36，按 `aboutOrigin` 同源公式 `m4 + ox - m0*ox - m2*oy` 预合成）。
- `zIndex`：`GEOM`（bit1 = `0x2`），仅影响局部绘制 `order` 序键，内核 `style_key_mask=0`，不进 `LAYOUT`（`02` §5.3 / §5.4）。
- `width`/`height`/`padding-*`/`margin-*`/`gap`/`top/left/right/bottom`/`display`：`LAYOUT`（bit0 = `0x1`）；`width`/`height` 在状态补丁中写扩展布局元数据 px 槽，由后续 L2 局部布局回写 `V_RECT` 盒边界（不直接改写 VecInstance 的 `V_RECT`）。
- `border-*-width`：`LAYOUT|GEOM`（bit0|bit1 = `0x3`）+ 若有其他 `FIELD` 字段同时写入则合并为组合掩码（如 `L|G|F = 0x7`）——**含 `LAYOUT` 的补丁绝不标成纯 `FIELD`**，四边内缩 `V_INSETS`（96..112）与内孔圆角 `V_HR*` 同步按 `insetFill` 同源公式更新。
- 碰撞防护：多种颜色属性（如 `color` 文本色、`borderTopColor`、`backgroundColor`）**不会**都写进同一个 `V_COLOR`！@`48..64` 的 `V_COLOR` 只映射 `backgroundColor`；`color` 与四边 `border*Color` 分别映射到各自独立的 `f32` RGBA 槽位（偏移 ≥208、16B 对齐），保证反向自检与实例字段一对一还原。

## 3. 真实游戏 CSS 夹具与组合覆盖汇总

| 夹具 ID | 游戏 | 来源模板/DOM 说明 | 组合数 | 可变字段数 | 可变子槽字段 | dirtyClassMask 分布 | 幂等随机序列 | Chrome 反向自检通过率 | 1000 块×全 patch M14 vs 16B 对拍 |
|---|---|---|---:|---:|---|---|---|---|---|
| `clash-royale-slot-card` | clash-royale | clash-royale cardElement(card, { slot: true }) — slot-card DOM (span.rarity display:none via .ca | 12 | 6 | — | 0x4:12 | 5000 条 / 27296 次应用，失配 0 | 12/12（100.00%，逐字段容差 f32 <1e-4） | 12000 对全部逐字节相等且合并脏区间覆盖一致 |
| `clash-royale-hand-card` | clash-royale | clash-royale cardElement(card, { hand: true }) inside .hand container — opts.hand renders .key i | 12 | 7 | — | 0x6:12 | 5000 条 / 27296 次应用，失配 0 | 12/12（100.00%，逐字段容差 f32 <1e-4） | 12000 对全部逐字节相等且合并脏区间覆盖一致 |
| `clash-royale-slot-card-toggle-children` | clash-royale | clash-royale slot-card variant with .rarity badge kept visible (removes .slot-card display:none  | 12 | 6 | .rarity:color | 0x4:12 | 5000 条 / 27296 次应用，失配 0 | 12/12（100.00%，逐字段容差 f32 <1e-4） | 12000 对全部逐字节相等且合并脏区间覆盖一致 |
| `boxhead-seg-button` | boxhead | boxhead .seg > button (segmented mode/settings toggle: class sel vs unselected, disabled attr on | 8 | 8 | — | 0x7:8 | 5000 条 / 27296 次应用，失配 0 | 8/8（100.00%，逐字段容差 f32 <1e-4） | 8000 对全部逐字节相等且合并脏区间覆盖一致 |
| `boxhead-btn-variant` | boxhead | boxhead .btn button (variant class: default / primary / ghost / danger, sel toggle, disabled att | 16 | 7 | — | 0x4:16 | 5000 条 / 27296 次应用，失配 0 | 16/16（100.00%，逐字段容差 f32 <1e-4） | 16000 对全部逐字节相等且合并脏区间覆盖一致 |

### 各夹具可变字段与 AIR1 区段核对

#### `clash-royale-slot-card`

- 可变字段（6）：`borderBottomColor`, `borderLeftColor`, `borderRightColor`, `borderTopColor`, `opacity`, `transform`
- AIR1 包大小：**6476 B**（sha256 `e1da0c03db4fbc30...`），`verifyCompiledPackage` 通过，`SEC_STATE_PATCH_DIR` stride=16（16B），`SEC_STATE_PATCH_OPS` stride=16（16B），共 12 个目录项、276 条 16B entry（`SEC_STATE_PATCH_OPS` 共 4416 B）。
- 首项目录记录 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]` = `[0, 23, 4, 0]`（offset 16B 对齐=true）；M27 `openTemplatePackage` 解码回 stateId=0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11。
- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：
  - `rarity=common|selected=unselected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=common|selected=unselected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=common|selected=selected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=common|selected=selected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=rare|selected=unselected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=rare|selected=unselected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=rare|selected=selected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=rare|selected=selected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=epic|selected=unselected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=epic|selected=unselected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=epic|selected=selected|disabled=enabled`：pass=true（比较 6 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=epic|selected=selected|disabled=disabled`：pass=true（比较 6 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]

#### `clash-royale-hand-card`

- 可变字段（7）：`borderBottomColor`, `borderLeftColor`, `borderRightColor`, `borderTopColor`, `opacity`, `transform`, `zIndex`
- AIR1 包大小：**6680 B**（sha256 `3e1b8e14d71c6830...`），`verifyCompiledPackage` 通过，`SEC_STATE_PATCH_DIR` stride=16（16B），`SEC_STATE_PATCH_OPS` stride=16（16B），共 12 个目录项、288 条 16B entry（`SEC_STATE_PATCH_OPS` 共 4608 B）。
- 首项目录记录 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]` = `[0, 24, 6, 0]`（offset 16B 对齐=true）；M27 `openTemplatePackage` 解码回 stateId=0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11。
- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：
  - `rarity=common|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=common|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=common|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]
  - `rarity=common|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]
  - `rarity=rare|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=rare|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=rare|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]
  - `rarity=rare|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]
  - `rarity=epic|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=epic|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[0.999, -0.04, 0.04, 0.999, -5.453, 5.358]
  - `rarity=epic|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]
  - `rarity=epic|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.7200，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1.045, 0, 0, 1.045, -2.52, -19.3]

#### `clash-royale-slot-card-toggle-children`

- 可变字段（6）：`borderBottomColor`, `borderLeftColor`, `borderRightColor`, `borderTopColor`, `opacity`, `transform`
- AIR1 包大小：**7288 B**（sha256 `a6e93c6b9b76b40c...`），`verifyCompiledPackage` 通过，`SEC_STATE_PATCH_DIR` stride=16（16B），`SEC_STATE_PATCH_OPS` stride=16（16B），共 12 个目录项、324 条 16B entry（`SEC_STATE_PATCH_OPS` 共 5184 B）。
- 首项目录记录 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]` = `[0, 27, 4, 0]`（offset 16B 对齐=true）；M27 `openTemplatePackage` 解码回 stateId=0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11。
- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：
  - `rarity=common|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=common|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[0.4074, 0.5269, 0.6271, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=common|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=common|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=rare|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=rare|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[0.6954, 0.4789, 0.1980, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=rare|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=rare|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=epic|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=epic|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[0.5090, 0.2784, 0.7485, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `rarity=epic|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]
  - `rarity=epic|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=0.4800，`borderTopColor`=[1.0000, 0.9137, 0.6392, 1.0000]，`transform`=[1, 0, 0, 1, 0, -3]

#### `boxhead-seg-button`

- 可变字段（8）：`backgroundColor`, `borderBottomColor`, `borderLeftColor`, `borderRightColor`, `borderTopColor`, `color`, `fontWeight`, `outlineColor`
- AIR1 包大小：**5664 B**（sha256 `b41cef8cf3aca6c0...`），`verifyCompiledPackage` 通过，`SEC_STATE_PATCH_DIR` stride=16（16B），`SEC_STATE_PATCH_OPS` stride=16（16B），共 8 个目录项、232 条 16B entry（`SEC_STATE_PATCH_OPS` 共 3712 B）。
- 首项目录记录 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]` = `[0, 29, 7, 0]`（offset 16B 对齐=true）；M27 `openTemplatePackage` 解码回 stateId=0, 1, 2, 3, 4, 5, 6, 7。
- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：
  - `sel=unselected|pressed=unpressed|disabled=enabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.4902, 0.5294, 0.5882, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=unselected|pressed=unpressed|disabled=disabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.4902, 0.5294, 0.5882, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=unselected|pressed=pressed|disabled=enabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.4902, 0.5294, 0.5882, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=unselected|pressed=pressed|disabled=disabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.4902, 0.5294, 0.5882, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=sel|pressed=unpressed|disabled=enabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=sel|pressed=unpressed|disabled=disabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=sel|pressed=pressed|disabled=enabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `sel=sel|pressed=pressed|disabled=disabled`：pass=true（比较 8 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]

#### `boxhead-btn-variant`

- 可变字段（7）：`backgroundColor`, `borderBottomColor`, `borderLeftColor`, `borderRightColor`, `borderTopColor`, `color`, `outlineColor`
- AIR1 包大小：**9312 B**（sha256 `ce0247e14419fd8b...`），`verifyCompiledPackage` 通过，`SEC_STATE_PATCH_DIR` stride=16（16B），`SEC_STATE_PATCH_OPS` stride=16（16B），共 16 个目录项、448 条 16B entry（`SEC_STATE_PATCH_OPS` 共 7168 B）。
- 首项目录记录 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]` = `[0, 28, 4, 0]`（offset 16B 对齐=true）；M27 `openTemplatePackage` 解码回 stateId=0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15。
- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：
  - `variant=normal|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=normal|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=normal|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=normal|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=primary|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=primary|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=primary|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=primary|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.0784, 0.0667, 0.0392, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=ghost|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=ghost|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=ghost|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=ghost|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[0.9529, 0.9608, 0.9725, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=danger|selected=unselected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.5412, 0.5020, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=danger|selected=unselected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.5412, 0.5020, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=danger|selected=selected|disabled=enabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.5412, 0.5020, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]
  - `variant=danger|selected=selected|disabled=disabled`：pass=true（比较 7 字段），`opacity`=1.0000，`borderTopColor`=[1.0000, 0.5412, 0.5020, 1.0000]，`transform`=[1, 0, 0, 1, 0, 0]

## 4. 未支持 / 跳过的 CSS 属性清单与原因（不宣称 100% 覆盖全部 CSS）

下表列出未纳入本次字段直写覆盖自检的属性，逐条给出原因。「变化夹具数」指在真实 Chrome `getComputedStyle` 中至少有一个状态与基准态不同的夹具数；「0」表示该属性在该夹具全部状态下值恒定（属于静态关键字属性，按规则不进入可变字段全集）：

| CSS 属性 | 涉及夹具数 | 其中随状态变化的夹具数 | 跳过原因 |
|---|---:|---:|---|
| `background-image` | 3 | 3 | 多层 radial/linear-gradient 与 color-mix stop 需离线预烘进参数数据纹理行（02 §5.3/§6.2 paramRow），本 baker 不做渐变 stop 光栅参数烘焙，参数行号未建表前跳过 |
| `bottom` | 1 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `box-shadow` | 3 | 3 | 多层 box-shadow 与 0 0 0 Npx 外扩环需独立阴影子实例或阴影纹理句柄（02 §5.3），单实例 V_COLOR 不足以无歧义表达，跳过 |
| `column-gap` | 4 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'normal'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `filter` | 3 | 3 | filter: grayscale()/brightness() 颜色矩阵需预烘进 T_PARAM.filterParamRow 参数纹理行（02 §5.3，docs/08 filter 已知边界），本 baker 未建 filter 行表，跳过 |
| `gap` | 4 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'normal'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `left` | 1 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `letter-spacing` | 4 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'normal'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `max-height` | 5 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'none'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `max-width` | 5 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'none'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `min-height` | 2 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `min-width` | 2 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `right` | 1 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `row-gap` | 4 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'normal'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |
| `top` | 1 | 0 | 该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；Chrome getComputedStyle 在该夹具下返回非 px 关键字 'auto'，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判） |

注：本报告中的「100% 自检通过」严格限定于上节列出的**已映射且列入 `mutableFieldNames` 的实例字段集合**（以及显式列出的子 `TextSlot` 颜色槽），不外推为对全部 CSS 属性或全部渲染管线像素等价的 100% 覆盖。过渡动画中点像素、`box-shadow`/多层渐变背景参数纹理、`filter` 颜色矩阵参数行与 `.hand .card.is-selected` 等跨容器上下文选择器的完整离线级联仍属于后续 M1/M2 门验证项。

## 5. 测试与复现命令

```bash
# 纯 Node 测试（本机 worktree audit/ 下执行，不启动 Chrome）
cd audit && node --test test/state-baker/*.test.mjs
cd audit && npm test

# 远端 Chrome 采集 + 打包 + 自检 + 写报告（远端通过 audit-with-browser-lock 串行开 1 个 Chromium）
cd audit && AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games \
  node tools/state-baker/run-bake.mjs --mode remote --out reports/state-patches
```

