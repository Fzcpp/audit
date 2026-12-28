# M734 — random-dice 主菜单静态渲染覆盖审计（静态只读，无 Chrome）

方法：静态读码 + 纯 Node 探针（`audit/src/air-style/values.mjs` 直调），未启动 Chrome、未跑游戏冒烟。
游戏基线：`games/random-dice` 子仓 HEAD `127d783706fe0ea79861bd67ca40155f5702620a`（总站 gitlink 同值；
worktree 内子模块未初始化，源码读自主检出，行号以该 HEAD 为准）。结论分层：【代码实证】
为源码/探针直读；【估算/推断】为渲染后果推断；【未证实待验】为需 Chrome 动态复现的像素/时序。

范围裁决：本 mission 的 `Scope` 只有 `audit/out/m734-random-dice-audit/**`，所有源码修复都在
scope 外。按 tower 纪律「scope 外问题用 `tower.finding` 登记、不代写」，本轮交付为报告 +
scope 内聚焦测试（探针测试钉住缺口行为），P0 修复以 finding 发出，不越界改 `src/`。

## 1. 主菜单静态结构（【代码实证】）

- 入口 `game.html` 只有 `#app > canvas#stage + #ui`；菜单 DOM 由 TS 全量运行时构建
  （`src/main.ts:4-22` → `App.start()` `src/app.ts:79-94`：loading 弹层 → `Assets.load` 20 个 GLB →
  `enterMenu()`）。`enterMenu` 同时启 AI 演示对局 `startDemo()`（`app.ts:107-129`，`Math.random` 种子）
  与 `screens.show('menu')`；主循环菜单分支每帧 `step` 演示并 `view.update` + `stage.render`
  （`app.ts:507-518,528-530`），rAF 自我重注册（`:484`）。
- 菜单树（`src/ui/screens.ts:154-191`）：`.screen.menu > .menu-card > .logo(.die-logo>5×i + h1 + p) +
  .menu-stats(4×.mstat，含 .chest-dots>3×i) + nav.menu-nav(5–6 button.btn，首个 .primary.big) +
  p.copyright`。按钮图标与骰子徽记全部是 Canvas2D 自绘 → `toDataURL('image/png')` 的 `<img>`
  （`src/ui/glyphs.ts:611-628`、`src/ui/icons.ts:277-296`），菜单首帧即含多枚 data-URL img。
  嵌入总站时另加「退出」ghost 按钮（`screens.ts:181`）。
- `layoutMenu()` 在 show/resize 时读 `.menu-card.getBoundingClientRect()` 决定相机安全区
  （`screens.ts:113-123`，宽屏条件 `innerWidth>=1100 && card.width<0.6*innerWidth`）；
  `Screens` 构造挂 `window resize` 监听（`:73-75`）。鸡舍级依赖：布局读数喂给 WebGL 相机，
  DOM 盒错 → 背景演示对局在画面中的位置整体偏移（见 R3）。

## 2. WebGL2 共享上下文呈现路径（与 boxhead 同构）

- `Stage` 用 `THREE.WebGLRenderer({canvas:#stage})`（`src/render/stage.ts:99`），无
  `preserveDrawingBuffer` 显式设置（默认 false）；Three 默认 `autoClear=true`，每帧清默认帧缓冲；
  固定步长 30Hz 逻辑 + 渲染插值（`app.ts:483-531`）。`Assets.load` 用 `GLTFLoader.loadAsync`
  并行拉 20 个 GLB（`src/render/assets.ts:268-287`），失败回退基础几何体并记 `failed`。
- AIR 侧 boot 已有对症机制且本游戏可直接受益【代码实证】：`webgl2-3d` 模式注入 `clear:false`
  （`audit/src/air-web-boot/boot.mjs:2404-2406` `noClearMode`）；默认
  `preserveDrawingBuffer:true`（`boot.mjs:357`，M609）；媒体门在 drain 游戏 rAF **之前**检查，
  gated tick 不 drain、不清缓冲（`boot.mjs:3050-3105`，M669/M683），超时 fail-open（M701 R4）；
  每帧 `syncLiveDocument()` 两次（drain 前后，`:3050,3105`）。data-URL img 走
  `images.mjs` 内联解码（`src/air-web-boot/images.mjs:1-18`），不经网络 fetch，gate 只在解码
  未完成窗口成立。Canvas 2D `toDataURL` 有同步路径（`src/air-canvas-host/canvas-backend.mjs:765+`），
  徽记 data-URL 在宿主栅格化后以位图呈现。
- 剩余风险【估算/推断】：菜单截图时机若落在「GLB 仍在加载（loading 弹层）」或「data-URL img
  解码未完成且 gate 已 fail-open」窗口，画面要么是 loading 对话框、要么是无徽记按钮。
  M654 boxhead 式「裸 3D 无菜单」在当前 boot 上已由 M669 关闭（gate 先行），但 random-dice
  无 AIR 样本实测（本轮静态，不启动 Chrome），列为待验。

## 3. 排名后的渲染阻断项

### R1（P0）`color-mix()` 只覆盖 gradient stop，29 处声明全部丢色【代码实证】

- 游戏 CSS 共 29 处 `color-mix(in srgb, var(--X) N%, …)`（含菜单 `.btn` 边框/hover、`.die-logo`
  box-shadow、`.side-panel`/`bottombar`/`panel` 边框等）。`var()` 在 cascade 先解析
  （`resolver.mjs:888` `resolveVars`），随后颜色入口统一走 `parseColor`
  （`resolver.mjs:2166-2182` 覆盖 `color`/`background-color`/`border-*-color`）。
- `parseColor`（`src/air-style/values.mjs:432-460`）无 `color-mix` 分支 → 返回 null →
  声明静默不写记录（继承/初始值兜底）。`color-mix` 仅在 `parseGradientColorStopToken`
  （`values.mjs:1769-1773`）被消费，即只有渐变停靠点能解析。
- 同根问题在阴影：`parseShadowList`（`values.mjs:1651-1712`）用 `parseColor` 认颜色 token，
  `box-shadow: 0 0 18px color-mix(...)` 整层返回 null → resolver 的 boxShadow 回退空
  （`resolver.mjs:2271-2278`），`.die-logo` 双层阴影整体丢失。
- Node 探针实测（本轮）：`parseColor('color-mix(in srgb,#2ee6ff 42%,#232a55)')===null`；
  含 color-mix 的 box-shadow `parseShadowList===null`；纯色 box-shadow 与 floater 式
  text-shadow 均正常解析。
- 后果推断【估算/推断】：菜单按钮边框回退初始边框色、hover 背景失效、die-logo 无阴影；
  不阻断布局（盒模型不依赖颜色），但菜单视觉签名（青紫描边体系）大面积褪色，
  像素门必红。M685 已登记同缺口（`out/m685-air-style/report.md` 未修复 #6）并明示
  「promoting into parseColor is additive and safe」——本轮 finding 重提并附游戏侧证据。

### R2（P1）`.logo h1` 渐变文字：`background-clip:text` 无消费者【代码实证】

- `game.css:1121-1130`：h1 用 `linear-gradient(white→cyan 62%→opp)` +
  `background-clip:text` + `color:transparent`。全仓 grep `background-clip|backgroundClip`
  在 `audit/src/**` 零命中：resolver 不解析该属性，render-plan 无文字剪裁通道。
- 后果【估算/推断】：h1 文字颜色/透明度取 `color:transparent` 回退路径，渐变背景画在文字
  之后被 glyph 遮挡（或透明文字透出渐变，取决于实现回退），截图中标题要么全透明消失、
  要么变成「渐变矩形块套字」。这是菜单最大的单元素视觉风险。需 air-style 记录
  background-clip + render-plan 文字剪裁/渐变填充通道（新 mission），本轮 finding 登记。

### R3（P1）菜单几何对相机安全区的反向依赖（`getBoundingClientRect`）【代码实证】

- `layoutMenu()`（`screens.ts:113-123`）以菜单卡片实测宽决定 `insets.left`，`Stage.fit`
  再以 `setViewOffset` 把双棋盘框进安全区（`stage.ts:182-206`）。AIR 虚拟窗口下
  `getBoundingClientRect` 由布局提供者回答（`src/air-vnode/nodes.mjs:2851`），其精度取决于
  已登记的桌面对齐状态；菜单网格（`.menu-stats`/`.menu-nav` 均 `1fr 1fr` grid）若被
  量错，卡片宽变化会跨过 `0.6*innerWidth` 阈值、安全区在「有/无左偏移」间翻转，
  背景对局位置大幅跳变。【估算/推断】静态首帧（resize 未触发、rAF 未跑满）最易命中。
  390×844 竖屏有专门锁宽媒体查询（`game.css:2120-2135`，注释自述双倍宽溢出史），
  该尺寸列为复测必跑项。

### R4（P1）表格式 degradation：仅图鉴页 `.stat-table` 命中，菜单不受影响【代码实证】

- 菜单无 `<table>`、无 `float:`/`clear:` 声明（全文件 float 属性计数 0）。M709 已落
  table-* 枚举 + UA 默认 + block degradation（`out/m709-air-table-contract/report.md`），
  但 `layoutTable` 算法仍未实现（step C）：图鉴页 `.stat-table`（`game.css:1489-1505`，
  `border-collapse:collapse`）在 AIR 下按嵌套 block 堆叠——内容可读、列对齐全失。
  评级：菜单路径 P3；图鉴页 P2。后续归 air-layout step C scope。

### R5（P2）动画/过渡/滚动/字体：菜单静态首帧基本不命中，列表备查【代码实证】

- 菜单可见动画仅 `.panel{panel-in .18s}`（`game.css:1254`，opacity 0→1）与 toast 系列；
  菜单卡本身无入场动画。M699 剩余缺口（`currentColor` 静态溯源、transition 反转调整、
  `allow-discrete` 未解析）不影响菜单首帧，但按钮 `:hover` 背景依赖 R1 的 color-mix。
- `.screen{overflow:auto}` + `.panel{overflow:auto;max-height:94vh}`（`game.css:1089,1248-1250`）：
  矮窗口菜单靠 `@media(max-height:680px)` 压缩（`:1921-1953`），滚动条为自定义样式。
  静态截图门以默认视口为准，滚动容器本身低风险；`scrollbar-width` 等伪元素绘制
  【未证实待验】。
- 字体：系统栈 `Microsoft YaHei/PingFang SC/Noto Sans SC`（`game.css:72`），
  `font-variant-numeric:tabular-nums`，`letter-spacing` 多处（h1 0.06em、按钮 0.1em）。
  字距接线已在（`air-runtime/runtime.mjs:1102` → `air-font/text-layout.mjs:616`）；
  `word-spacing` 游戏不用。CJK 断行严格模式（M691 定案）影响小，列备查。

### R6（P2）确定性：`#floaters` 披露排除已知在案，菜单截图须声明【代码实证】

- 演示对局随机 floater（`src/render/fx/floater.ts`）落入 `#floaters` 池；M2 口径已
  显式披露排除该子树（`tools/m2/trajectories.mjs:202-216`，ADR-024）。任何 random-dice
  AIR 截图比对必须沿用该披露，否则演示层文字必然逐帧不同。此为已知在案项，非新发现。

### 覆盖良好的部分（正向登记）

- flex/grid（菜单主干）：`.menu-card`/`.logo` flex column、`.menu-stats`/`.menu-nav`
  grid 1fr 1fr、`.menu-nav .big{grid-column:1/span 2}`——根布局原语，M658/M686 已覆盖。
- 媒体查询 6 处（含竖屏锁宽）走 resolver 视口求值；`var(--*)` 208 处在 cascade 解析。
- 硬阴影/纯色边框/径向+线性渐变背景（`.screen` 径向暗角罩、`.screen.menu` 横向线性渐变
  透出演示背景）均有消费者；conic 渐变游戏未用（计数 0），M709 metadata-only 守卫不触发。
- `pointer-events`（`#ui` none、`.screen`/`btn` auto）与 canvas `touch-action:none`
  属事件几何，静态渲染不涉及。

## 4. 修复建议（scope 外，finding 已发）

1. **P0**：`parseColor` 增加 `color-mix(in srgb …)` 分支（复用既有 `parseColorMix`
   实现，含百分比归一与 alpha 乘子），并让 `parseShadowList` 经同一入口吃到；
   同步 `air-render/batch.mjs` 与 `field-mapper` 两处对等解析器（M700 已对齐
   hsl/lab/oklch，三处须同改）。验收：本报告 R1 探针转绿 + air-style 定向套件。
2. **P1**：`background-clip:text` 通道（air-style 记录位 + render-plan glyph 渐变填充），
   或短期降级约定：游戏侧标题改纯色（属游戏仓 scope，另行确认）。
3. **P1 复测门**：Chrome 动态复跑 random-dice 菜单截图（登录→菜单稳态、390×844 与宽屏
   两尺寸），核对 R1/R2 修复后像素、R3 安全区翻转、GLB 加载窗口与 data-URL 解码窗口。
4. **P2**：`layoutTable`（M686 step C / M709 follow-up）覆盖图鉴 `.stat-table`。

## 5. 验证（本轮实跑）

- `node --test out/m734-random-dice-audit/m734-random-dice-colormix.test.mjs`
  （新增，scope 内；在 `audit/` 下执行）：5/5 pass, exit 0。钉住当前缺口行为
  （parseColor/color-mix=null、含色混合 box-shadow=null、纯色对照正常、
  M2 轨迹披露存在）。实现 P0 后该测试应翻红并改写为正向断言
  （mutation teeth：探针断言的是现行行为，修复即转红，正是预期信号）。
  游戏 CSS 经 `AUDIT_GAMES_ROOT`/`TYPORA_GAMES_ROOT` 环境根或仓相对路径定位
  （无硬编码绝对路径；外部根缺失时 `t.skip` 明示）。
- 定向套件（三组分开跑、各自独立计数，不是一次合并 glob 运行）：
  `node --test test/air-style/*.test.mjs` 350/350 exit 0；
  `node --test test/smoke.test.mjs` 6/6 exit 0；pin 测试 5/5 exit 0。
- 诚实边界：无 Chrome、无像素结论；`(windowValid=false, perfClaim=false)`；
  性能数字零主张。GLB 字节面（20 模型）不属本轮静态范围，归 wx 包门既有报告。
