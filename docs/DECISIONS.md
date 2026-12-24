# DECISIONS · 架构决策记录（ADR-001 ～ ADR-012）

> 本文逐条记录 audit 立项阶段已拍板的 12 项架构决策、证据与理由、被否决的替代方案以及**可推翻条件**。状态除特别说明外均为「已批准（立项冻结）」。决策在 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) 的硬边界内生效；关联机制规范在 [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) 与 `02`～`08` 专题文档（精确文件名见 [`../README.md`](../README.md) 导航表）。

**通用规则**：

- **引用基线**：所有 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 均相对 typora 仓根、锁定基线 commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha **`c8b2f04`**，已在 `typora-wt-audit` 逐行核对）；游戏代码写作 `games/<id>/...:行号`。证据标签沿用【代码实证】【估算/推断】【未证实待验】（定义见 `00` §0）。
- **可推翻条件的效力**：任何 ADR 只有满足其「可推翻条件」中列出的**可观测证据门槛**，并经新 ADR（或修订 ADR 的状态栏 + 完整 A/B/像素证据链接）正式记录后才能推翻；**禁止**在无新证据时以「换个参数再试试」「感觉这次会快」为由重开已止损路线。涉及不可让渡硬边界（H1 游戏只读、H2 画质/DPR、H3 原版 Chrome golden、H4 `inkMassMax=0.15` 与像素/盒门、H5 证据分层、H7 私有与 PolyForm Noncommercial 许可、H8 根仓 CI/gitlink 零触碰）的推翻权只属于用户本人或用户明确授权的发布决策，agent 之间不得投票放宽。

---

## ADR-001：私有独立仓 `Fzcpp/audit` + Tower 本地分支镜像发布机制

- **状态**：已批准（与 ADR-003 配套；ADR-001 管仓库拓扑、许可证与双历史发布，ADR-003 管根仓集成边界）。
- **决策**：
  1. audit 拥有独立的 GitHub 私有目标仓 **`Fzcpp/audit`**（`https://github.com/Fzcpp/audit.git`，**private**），许可证统一为 **PolyForm Noncommercial 1.0.0**（`package.json` `license` 字段 `PolyForm-Noncommercial-1.0.0`，`private: true`），与 typora PR #278（`c8d1260`）对齐。
  2. **Tower 开发态**：在根仓本地集成分支 `tower-base-20261224` 上，`audit/**` 作为**普通目录文件树**（git blob mode `100644`/`100755`）跟踪；它不进根仓 `main`/`origin/main`，不是 submodule（无 `160000` gitlink），也不建 GitHub 仓到 `Fzcpp/lowpoly-game` 的 PR。
  3. **镜像发布流**：各 worker 只在自己 Tower worktree（`.tower/worktrees/wt-N`）内提交 `audit/...` 到各自 `feat/...` 分支（明确 pathspec，禁止 `git add -A`/`git commit -a`），本地完成后 `tower.complete` 汇报，由 Tower 独立评审合并进本地 `tower-base-20261224`。**每次 Tower 合并后由 Chief 统一同步发布到 `Fzcpp/audit`**：`Fzcpp/audit` 拥有**独立的 git 历史**（仓根即 `package.json`/`README.md`/`docs/`/`AGENTS.md` 所在层级，即从 `audit/` 子树剥离前缀导出），worker 本人**不 push、不直接对 `Fzcpp/audit` 提交、不开 PR**。
  4. **本地独立工作树**：本地 `D:\Projects2027\lowpoly-game\audit` 同时维护一个**指向 `Fzcpp/audit` 的独立 `.git`**（它本身就是 `Fzcpp/audit` 的工作树，里面 `package.json` 位于 `audit/package.json`、从它自己的 git 根看就是 `./package.json`）。为防主检出内嵌套 `.git` 干扰外层根仓索引，任何镜像/导出脚本一律用 `git archive` 或读 `tower-base-20261224` tree 对象导出文件，严禁在外层根仓执行 `git add audit` / `git add -A` 把嵌套 `.git` 加成 gitlink；合并门禁核查 `git ls-tree tower-base-20261224 audit` 必须是 `040000 tree` 且内部文件 mode 无 `160000`。
- **理由与证据**：
  - 与 typora 历史包袱解耦：audit 是从零设计的 IR 引擎，不应继承 `Fzcpp/lowpoly-game` 子模块 gitlink 发布链（根仓任何 gitlink 变动都会牵动全站 Pages 部署，见 ADR-003），也不应在 `typora/` 子仓里寄生（`typora/` 是锁定只读底座）。
  - 许可证与私有性已在基线落地：`typora-wt-audit/LICENSE:1` 为 `# PolyForm Noncommercial License 1.0.0`，远端 `https://github.com/Fzcpp/typora.git` 在 `c8b2f04` 提交历史含 `c8d1260 chore(license): adopt PolyForm Noncommercial 1.0.0 (#278)`【代码实证】。PolyForm Noncommercial 1.0.0 限定非商业用途，配 private 仓可避免公开再分发/商业误用与 Pages 公开展示。
  - 集中镜像避免多 agent 并发直推同一独立仓造成非快进冲突与半成品上远端；独立 git 历史让 `Fzcpp/audit` clone 下来就是干净的顶层项目（`npm test` 可直接在仓根运行），而 Tower worktree 里仍满足「只写 `audit/...`、不动根仓其他任何文件」的 scope 隔离。
  - 【未证实待验】`Fzcpp/audit` 远端仓当前是否已由 Chief 创建、仓库默认分支名（`main`）与分支保护规则，需在 Chief 首次发布时核实；worker 本地不依赖远端存在即可跑 `npm test` 与提交。
- **被否替代方案**：
  - **作为 `Fzcpp/lowpoly-game` 的子模块挂到 `main`**：需改根仓 `.gitmodules`、gitlink 并触发全站 Pages 构建，违反用户「不进根仓 main、不改 `.gitmodules`、不触发 Pages CI」硬指令。
  - **放进 `Fzcpp/typora` 子目录**：污染 typora 子仓历史与 `package.json`/测试门，且 `typora` 被本决策锁为只读基线。
  - **worker 各自直接向 `Fzcpp/audit` 推分支/开 PR**：绕过 Tower 独立评审门，多 worktree 并发推远端易冲突；`tower-base-20261224` 评审后再镜像更安全。
  - **公开仓 `Fzcpp/audit`**：违反私有与 PolyForm Noncommercial 边界（公开仓还容易被误当作生产引擎或商用组件）。
- **可推翻条件**：只有在用户明确点名改变发布拓扑（例如公开仓或并入某仓）时才可推翻 ADR-001/003 中的托管位置；PolyForm Noncommercial 许可证本身变更需用户明确批准并重新做代码来源版权清查（尤其本仓若链接/改编 typora 代码，须同时满足 typora 的 PolyForm Noncommercial 许可条款）。「`tower-base-20261224` 普通文件跟踪 + Chief 镜像 + `Fzcpp/audit` 独立历史」这一流程机制本身，若在多次 Tower 合并后出现可复现的同步漂移事故（如镜像提交与 `tower-base-20261224` `audit/` 子树 SHA 不一致 ≥2 次），可推翻「Chief 人工脚本导出」改为由 Chief 固定使用的**自动化确定性导出校验脚本**（比对两侧逐文件 sha256 完全一致后才允许推 `Fzcpp/audit`），但不改变双历史拓扑本身。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) H7/H8；[`../AGENTS.md`](../AGENTS.md) 提交与协作纪律。

---

## ADR-002：锁定 vendor 基线路径方案（`typora-baseline.json` + `AUDIT_TYPORA_ROOT` 路径契约，只读 adapter 不 fork）

- **状态**：已批准。
- **决策**：
  1. 用仓库内清单 **`audit/typora-baseline.json`** 锁定底座版本：`commit = "c8b2f0486828f30492b4a9345bcd1f486a4a868e"`（`shortCommit = "c8b2f04"`）、`repo`/`repoUrl = "https://github.com/Fzcpp/typora.git"`、`defaultLocalPath = "../typora-wt-audit"`、`envVar = "AUDIT_TYPORA_ROOT"`、`readonly = true`，并锁定内核二进制 `wasm.path = "layout-kernel/dist/layout_kernel.wasm"`、`bytes = 733959`、`sha256 = "28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526"`，以及基线判定集计数 `cases = 208 / next = 221`【代码实证（`typora-wt-audit` 实测与 `sha256` 计算）】。
  2. **不复制 typora 源码进 audit 仓**（不做源码 fork），也不以 npm git 依赖或 git submodule 形式引入。运行与编译都经 `src/adapters/` 在**外部解析出的只读基线目录**上引用其源码模块/打包产物与 `dist/layout_kernel.wasm`（「vendor 基线」指**按清单与哈希锁定外部 vendor 基线位置**，而非把 vendor 源码内嵌进仓）。
  3. **外部资源解析四级优先级**（对 `typora` 与 `games` 同构；由 tower 在开发期正式确认）：
     - 第 1 级：**显式 CLI 参数**（`--typora-root` / `--games-root`）；
     - 第 2 级：**环境变量**（`AUDIT_TYPORA_ROOT` / `AUDIT_GAMES_ROOT`）；
     - 第 3 级：**相对 audit 包根的默认路径**（`../typora-wt-audit` / `../games`）——**仅当标记文件全部存在**才接受：typora 侧 `package.json`（且解析 JSON `name === "typora"`）、`src/layout/wasm-kernel.js`、`layout-kernel/dist/layout_kernel.wasm`；games 侧 `clash-royale/lowpoly.json`、`boxhead/lowpoly.json`、`brick-breaker/lowpoly.json`、`sheep-sheep/lowpoly.json`（或按命令实际需要的游戏子集检查对应 `<id>/lowpoly.json`，写入报告）。避免在 Tower worktree 里盲目信任一个空目录或同名无关目录。
     - 第 4 级：**`git-common-dir` 主仓推导回退**——执行 `git rev-parse --path-format=absolute --git-common-dir` 得到主工作树公共 `.git` 目录绝对路径，取其父目录（`dirname`）为**主工作树根**（main checkout root），再定位其同级 `typora-wt-audit` 与 `games/`（同样过第 3 级标记文件校验）。
     - 四级全失败：清晰报错并列出每级尝试的绝对路径与缺失标记文件，**绝不**静默 fallback 到根仓 `typora/`（可能是别的版本或未锁 commit）或随意 `git clone` 拉代码。
  4. **正式门额外锁核验**：正式计时/像素/行为门在读取基线前必须核对 `git -C <resolvedTyporaRoot> rev-parse HEAD` 严格等于 `commit`、`git status --porcelain` 为空、`wasm` 字节数与 sha256 匹配；不满足即拒绝记为正式门成绩（开发调试可显式加 `--allow-unpinned-typora` 非正式运行，但报告强制打 `windowValid=false`/非锁定基线水印）。
- **理由与证据**：
  - **Tower worktree 相对路径陷阱实测**：在 `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-10` 内，`audit` 同级目录是 `.tower/worktrees/`，其下的 `../games` 与 `../typora-wt-audit` 都不存在；而 `git rev-parse --path-format=absolute --git-common-dir` 实测输出 `D:/Projects2027/lowpoly-game/.git`，取父目录得 `D:/Projects2027/lowpoly-game`，其下 `typora-wt-audit/package.json`、`layout-kernel/dist/layout_kernel.wasm` 与 `games/clash-royale/lowpoly.json` 均存在【代码实证（本任务实跑命令核对）】。只写死 `../typora-wt-audit` 会让所有 Tower worktree 内工具全灭。
  - **锁定可复现**：基线内核 `wasm` 是 LK2/LKO2 字节协议与 `changed_mask`/折行行为的最终执行体，`schema_rev=2` 与 `font_metrics_id`（`layout-kernel/src/v2.rs:17-18,655-658`【代码实证】）只约束 schema 与字体度量串，不能防止 JS 侧 `wasm-kernel.js` 编码逻辑与 wasm 版本漂移；把 commit + wasm sha256 一起锁进 `typora-baseline.json` 才能防「JS 新、wasm 旧」或反之。
  - **不 fork 死代码**：typora 已多次删除死代码（`c335c73` 删 prewarm 与 6 组实验代码、PR #252 `ec200e9` 删 B1/B1b，`docs/ARCHITECTURE-AND-VISION.md:267,271`）；若把 `tree.js`（5000+ 行）或 `scene.js`（4600+ 行）整文件复制进 audit 改，既继承大量不需要的死分支，又失去上游正确的底层修复（如选择器/布局语义），版权与维护成本也翻倍。
- **被否替代方案**：
  - **把 typora 加为 audit 的 git submodule 或根仓 submodule**：改 `.gitmodules` 与 gitlink，违反 ADR-003；且 submodule 只指向 `Fzcpp/typora` 提交，本地 `../typora-wt-audit` 本已是现成锁定检出，重复拉取浪费磁盘。
  - **npm `"typora": "github:Fzcpp/typora#..."` 依赖**：typora `package.json` `name` 为 `typora` 但 `version` 为 `0.0.0`、`private: true`，无预构建 `exports` 映射给 IR 引擎按需调用内部模块，且 `npm install` 会触发 devDependencies（含 playwright）安装，违反包体与零依赖纪律。
  - **把需要的 `tree.js`/`renderer.js` 复制进 `src/vendor/` 后手改**：形成不可追踪的私有分叉，上游 bugfix 无法获得，且违反「不 fork 死代码」硬要求；audit 只允许写自己的 IR/桥/实例渲染代码，通过 adapter 调基线。
  - **默认解析根仓 `typora/` 目录**：根仓 `typora/` gitlink 停在用户上次点名发布节点（如 `03776d2`），与锁定 `c8b2f04` 不一致，实测其 `cases.json` 停在 199 而非 208【代码实证（账本 `docs/ARCHITECTURE-AND-VISION.md:269` 记录线上 gitlink）】，绝不能当锁定基线。
- **可推翻条件**：
  - 若 M1 验证发现「不修改 typora 任何源码」的纯外部 adapter 路线在**协议层存在硬性不可能**（典型例：`kernel_step` 每次 `alloc` 拷贝 + LKO2 全量输出解码在 M1 原型实测中即使满 L1 覆盖也无法接近峰值预算，且有采样 trace 证明瓶颈确在 ABI 拷贝/输出物化而非 audit 自身逻辑），可提出一项**最小上游接口扩展提案**（如 borrowed `kernel_step_borrowed` 导出）走独立 typora PR；合并后按 §0 流程升级 `typora-baseline.json` 的 `commit` 与 `wasm.sha256` 并记新 ADR。这属于**受控演进基线指针**，不推翻「锁定 commit + wasm sha256 + adapter 隔离」机制本身。
  - 路径四级优先级中的第 4 级命令在 `--git-common-dir` 指向非 `<主根>/.git` 的特殊 git 布局（如自定义 `GIT_DIR` 外置）下，`dirname` 不等于主工作树根；遇到该情形（以第 4 级候选未通过标记文件校验为信号）允许扩展回退规则（例如读取 `git rev-parse --path-format=absolute --show-toplevel` 在主工作树中执行的结果或查找 `.git` 文件中的 `gitdir:` 链），但必须保持「标记文件存在才采纳」的校验不放松。
- **关联**：[`../README.md`](../README.md) 基线定位说明；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §5 adapter 原则；`audit/typora-baseline.json`；`audit/test/smoke.test.mjs`。

---

## ADR-003：不绑根仓 gitlink、不进根仓 `main`、不触发 Pages CI

- **状态**：已批准（与 ADR-001 配套，单独成 ADR 以强化根仓零触碰纪律）。
- **决策**：
  1. audit 在根仓只做本地集成分支 `tower-base-20261224` 上的普通目录 `audit/**`；**永不**进入根仓 `main` 或 `origin/main`（`Fzcpp/lowpoly-game`），不 push `tower-base-20261224` 到 `origin`。
  2. 严禁修改或新增根仓以下文件来「接上线」：`.gitmodules`、`.gitignore`、`.github/workflows/**`、`scripts/build-site.mjs`、`hub/**`、`docs/**`、根 `AGENTS.md`、`games/*/lowpoly.json`，以及任何 submodule gitlink（包括 `typora`、`games/<id>`）。
  3. 任何 agent 不得以「方便 `scripts/build-site.mjs` 顺带构建 audit」或「让线上 hub 出现 audit 入口」为由把 `audit/` 接进全站构建。audit 的构建/验证/演示页服务完全在 `audit/` 内部脚本或本地临时静态服务中完成（产出写 `audit/out/` 或 `audit/verify-output/`，已被 `audit/.gitignore` 忽略）。
- **理由与证据**：
  - 根仓 `.github/workflows/deploy.yml:3-6` 触发条件为 `push: branches: [main]` 与 `workflow_dispatch`【代码实证】；一旦合进 `main` 就会执行 `submodules: recursive` 检出并跑 `node scripts/build-site.mjs` 部署 GitHub Pages（`deploy.yml:22-52`），会把未过门或私有的引擎实验带进公开站点。
  - 根仓 `.gitignore` 当前只忽略 `node_modules/`、`site/`、`games/*/site/`、`verify-output/` 等常规项，**没有忽略 `audit/`**（已读根仓 `.gitignore` 原文【代码实证】）。这正好允许 `tower-base-20261224` 在不改根仓 `.gitignore` 的前提下把 `audit/**` 当普通文件跟踪；反之若在根仓 `.gitignore` 加 `audit/` 再强制 `git add -f`，反而增加误提交混乱。
  - 游戏源码与线上接入属用户点名发布节点权力（根仓 `AGENTS.md` 并行边界与发布顺序；`HANDOVER-2026-12-24/03:183` 线上同步铁律）。audit 连 typora 基线都只是本地锁定引用，更不具备自动上线的授权。
- **被否替代方案**：
  - **`audit` 作为第 11 个 git submodule 挂在根仓**：产生 `160000` gitlink 与 `.gitmodules` 改动，违背「普通目录跟踪、不改 gitlink」要求；且 Tower worker 在 worktree 内无法修改 scope 外的 `.gitmodules`。
  - **合并到根仓 `main` 但靠路径忽略不构建**：`deploy.yml` 并未配置 `paths-ignore`（`deploy.yml:3-6` 为全分支 `main` push 触发【代码实证】），任何对 `main` 的 push 都会启动 Pages workflow；「合进 `main` 但不部署」在现行 workflow 下不成立。
  - **修改 `scripts/build-site.mjs` 加 `audit` 构建分支**：越出 `audit/` scope 触碰根仓构建脚本，并让根仓 CI 因本地基线路径不存在而失败。
- **可推翻条件**：**不可由 agent 推翻**。只有用户在明确的发布节点口头/书面指示「把 audit 接入根仓 main / 线上 Pages / 根仓构建」才可推翻本 ADR 的相应条款，且届时必须由 Chief 走根仓独立分支 + PR + CI 验收流程；在此之前永久有效。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) H8；ADR-001；[`../AGENTS.md`](../AGENTS.md) 根仓纪律。

---

## ADR-004：系统字体指纹优先，而非默认捆绑字体

- **状态**：已批准。
- **决策**：
  1. audit 默认**不捆绑任何字体二进制文件**（不默认内嵌 `.ttf`/`.otf`/`.woff2`），渲染与度量默认使用与原版 Chrome 一致的**系统字体解析栈**。
  2. 建立**系统字体指纹优先**机制：离线按目标平台典型系统环境解析每个 CSS `font-family` 栈实际命中的字体面，生成包含 `fontFamily` 栈、解析后字体标识、字重/斜体/拉伸、`fontSize`/spacing/variant/feature/kerning 等度量参数的 `fontKey` 指纹，并预烘 `advance` 与 `kerning` 表（编进 IR 或按平台离线字体配置产物分发）。
  3. 运行期启动用约 2ms 预算抽样若干关键字符/字距对的实际 `measureText` advance 校验指纹【估算/推断：2ms 为预算目标，须实测验证】：抽样与指纹一致 → 运行期文本布局直接用预烘表，定宽 L1 文本更新 0 次 `measureText`；不一致（不同操作系统、Linux/Windows 字体差异、微信宿主字体回退不同）→ 不强行套用预烘表，降级到以字级 `(fontKeyId, codePoint)` 缓存为单位的按需测量（禁逐前缀 `slice`），并更新 `fontGeneration`/`metricsRev` 代次使 G0/advance 缓存同步失效。
  4. 只有游戏/夹具**显式声明 `@font-face` 或微信 `wx.loadFont` 自定义字体**且已核实字体文件许可证允许随包分发与体积预算（wx 主包/分包硬限见 `07`）时，才允许加载对应字体文件，并接入 `fontGeneration` 代次管理；默认绝不拿捆绑字体替换系统字体。
- **理由与证据**：
  - **游戏全部使用系统字体栈，无 `@font-face`**【代码实证】：在 4 款 M0a 游戏 CSS 中检索 `@font-face` 命中数为 **0**（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep` 源码 CSS，排除 `site`/`node_modules`/`dist`/`demo`）；其字体变量明确指向系统字体：
    - 皇战 `games/clash-royale/ui/game.css:30-32`：`--font-ui: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", "Segoe UI", sans-serif`、`--font-display`/`--font-num` 首选项 `"Bahnschrift"`（配 `"DIN Alternate"` 等回退）；
    - Boxhead `games/boxhead/ui/game.css:28`：`--font-ui: "Microsoft YaHei UI", ...`；Brick Breaker `games/brick-breaker/styles.css:18-20`：`"Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui` 与 `"Cascadia Code", "SFMono-Regular", Consolas, monospace`；Sheep `games/sheep-sheep/styles.css:20`：`"PingFang SC", "Microsoft YaHei", ..., system-ui`。
    - 若默认捆绑一款字体（例如某开源 Noto Sans SC 或 Bahnschrift 替代品）替换这些栈，字形外观与 advance 立刻偏离原版 Chrome 在本机命中的 `"Bahnschrift"`/`"Segoe UI"`/`"Microsoft YaHei"` → **直接破坏「golden 只来自原版 Chrome」的等价基准**，导致文本宽盒差与 `paint`/`inkMass` 全面回退。
  - **基线度量真值来源是 canvas `measureText`**：`src/text/measure.js:664` `ctx.measureText(prefix).width`（前缀差分）与 `:628,641,644-645` 均基于 canvas `ctx`【代码实证】——canvas 的度量同样取决于系统实际加载的字体面；指纹校验本质是确认「离线预烘时解析到的系统字体面 == 当前运行机器浏览器解析到的字体面」。
  - **包体与许可证**：CJK 字体动辄数 MB 到十几 MB；微信主包硬限与总量限制（`07`）不允许默认塞大字体进主包，很多商业/系统中文字体（如 Microsoft YaHei、Bahnschrift）根本**没有权利**作为文件重新分发捆绑进私有仓（H7 版权边界）。系统字体由操作系统合法提供，零包体成本。
  - **已知残差与动机**：基线 DOM 探针与逐前缀测量在慢宿主上开销大（`measure.js:152-155` `domProbes`、`:660` 每字 `drawn.slice(0, consumed)`【代码实证】）；M1 定宽 HUD 槽硬要求 `measureText` 次数 = 0，只有预烘度量表 + 指纹校验能满足「跨机器正确 + 稳态零测量」。
- **被否替代方案**：
  - **默认捆绑一款「标准 UI 字体」统一替换所有字体栈**：直接改变游戏视觉外观与 Chrome golden 一致性，且 CJK 字符缺字形或度量不符；被 H2/H4 硬边界否决。
  - **不建指纹，直接把离线预烘的 advance 表硬编码在所有机器上用**：换一台没装 `"Bahnschrift"`/`"Microsoft YaHei"` 的 Windows 精简版、Linux 或 macOS/wx 设备就会全部量错字宽、折行错位；被「证据分层」与几何/像素等价要求否决。
  - **完全不做预烘表，每次运行都逐前缀 `measureText` 现场测**：不满足 M1 定宽数值 HUD 槽 `measureText` 次数 = 0 的硬门，也无法把文本 L1 更新压进单槽 JS ≤0.05ms。
  - **只用 `localStorage`/内存缓存上次实测宽度跨会话复用**：跨浏览器版本/系统更新/用户缩放环境不可靠，且无离线指纹校验；可作运行期会话内缓存优化，但不替代指纹校验机制。
- **可推翻条件**：
  - 若 M0b/M1 实测证明：在目标运行宿主（Web Chrome 与微信开发者工具模拟器）上，「启动抽样校验 + 预烘表」的误命中率过高（例如不同 Windows 机器字体版本导致抽样通过但长文 advance 累计误差超 0.5px 盒容差或 `paint` 超 `0.005`），则推翻「抽样校验即可信任全表」，改为**按完整字符集/关键 Bigram 全量校验后才启用预烘表**或缩小预烘表适用范围（只覆盖指纹强匹配的精确字体文件版本）。
  - 若未来某款游戏新增显式 `@font-face` 自带可再分发字体且经用户确认，可在该游戏范围内走「捆绑显式声明字体」分支，不改变其余游戏默认系统字体原则。
  - 若后续 M1 实测表明字级 `(fontKeyId, codePoint)` 缓存 + 预烘常用字表在指纹不命中时 `measureText` 仍 >0 且违反 L1 定宽 HUD 0 `measureText` 门（仅在指纹不命中的非目标字体环境下），则规定**L1 零 `measureText` 硬门的适用前提为字体指纹命中**；指纹不命中环境走降级路径并单独报告，不得靠放宽字体指纹冒充全环境零测量。硬门判定环境默认在锁定参考机器字体指纹下进行（报告中显式记录字体指纹哈希）。
- **关联**：[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.6；[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；[`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)。

---

## ADR-005：模板主键用源码创建点 ID，而非 tag 骨架；并以 M0a 门决定 IR 路线去留

- **状态**：已批准（主键策略为硬决策；组件 IR 整体路线是否继续受 M0a 覆盖率门裁决约束）。
- **决策**：
  1. 组件模板主键（`templateId`）由**源码创建点身份**决定：对于模板字面量/字符串模板为「源文件路径 + 模板字面量 AST 节点位置（起止行列或确定性 AST 路径）」；对于程序化构建函数（如 `cardElement`、`BH.el`、`h(tag, cls)` 工厂）为「源文件路径 + 创建函数/调用点 ID」，并在离线 IR 中记录该主键对应的槽位结构版本。文件改名/移动时由离线扫描器保持路径映射确定性；哈希碰撞用完整字符串字段校验防串模板。
  2. **不用 `tag + 子 tag 序列`（或 tag 层级骨架）作为模板主键**：tag 骨架最多作为调试展示标签或 `innerHTML` 桥内做骨架指纹时的一个粗筛成分，不能作为组件 IR 的 `templateId`。
  3. **执行 M0a Go/No-Go 硬门**（统一数字，严禁改动阈值方向）：扫描 `clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep` 4 款游戏，统计靶子页 **Top-50 源码模板 ID** 对动态构建节点的覆盖估算：
     - `p ≥ 60%` → 组件 IR 路线继续；
     - `p < 50%` → 收缩为「**innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛**」轻量路线；
     - `50% ≤ p < 60%`（50–60% 灰区）→ 输出权衡报告（各档覆盖率对应可消除的 `Lp`/`syncMs` 估算池、实现成本、L2/L3 复杂度）由 **Chief/用户裁决**。
  4. 配套 `package.json` 脚本固定为 `"m0:template-scan": "node tools/m0/analyze.mjs"`。当前文档期该脚本文件**尚未创建**（M0a 任务交付），在此之前执行 `npm run m0:template-scan` 报 `MODULE_NOT_FOUND` 属预期状态，README 明确说明；`npm test` 不依赖该脚本存在。
- **理由与证据**：
  - **源码实证：同一 `tag` 下子节点语义与结构完全不同，tag 骨架会错误归并**【代码实证】：
    - 皇战 `cardElement`（`games/clash-royale/src/main.ts:428-450`）创建 `button.card` 后写 `btn.innerHTML`（`:441-448`），里面有 `<span class="cost">`（`:442`）、条件出现的 `<span class="rarity">`（`:443`）、`<span class="art"><img ...></span>`（`:444`）、`<span class="lvl">`（`:445`）、`<span class="name">`（`:446`）、条件出现的 `<span class="key">`（`:447`）。同为 `span`，其 `.cost`（动态数值文本）、`.rarity`（条件渲染的静态标签文本）、`.art`（容器包 img）、`.lvl`（常量 `'1'`）、`.name`（动态名称）对应的槽位类型与级联规则截然不同；仅按 `tag=span` 归桶会把它们混成一个模板或错误槽位偏移。
    - 条件分支改变兄弟个数：`opts.hand` 为真时 `.rarity` 消失、`.key` 出现（`:443,447`）——若 `cardElement` 的 hand 变体与 slot 变体来自同一函数体模板串但按分支裁剪，组件 IR 需以「源码创建点 ID + 静态变体分支 ID」联合标识变体（`variantId` 作为 `templateId` 附属维度，详见 `02`），保证每个变体的 DOM 树结构在离线是精确常量。
    - 动态长度子列表：`cardDetailMarkup`（`:343-377`）中 `<div class="detail-stat">` 由 `stats.map(...)`（`:374`）按 `stats.push` 条数（`:346-362` 根据 `card.kind` 和 `hp/dmg/hitSpeed/...` 可选字段增减）生成 0 到 N 个结构相同的条目；`stats` 项内部 `<span>${label}</span><b>${value}</b>` 又是另一个嵌套模板字面量创建点（`:374` 内层箭头函数模板）。外层创建点 ID 只负责外层骨架与「列表槽（repeater slot）绑定内层 `templateId`」，不把可变个数的 `.detail-stat` 错当成不同顶层骨架模板。
  - **前期静态审计统计支持不用 tag 骨架**【前期审计统计，待 M0a 扫描器正式复核】：tag+子 tag 粒度虽 Top20 名义覆盖达 75–87%，但其中 79–87% 是叶子节点（非可复用复合组件），92–95% 存在字段分化，加上前 3 个类名细化后 Top10 覆盖掉到 37.7–50.2%（且 tag 骨架不含类名上下文时跨组件串样式风险高）。这些数字与基线级联结构实证方向一致：纯结构骨架分不清「同名不同角色的节点」。M0a 扫描器必须同时输出「按源码模板 ID 的 Top-50 覆盖率」与「叶子/非叶子拆分、重复列表项去重口径」，避免用大量叶子节点虚抬覆盖率骗过 60% 门（覆盖率的精确「动态构建节点」分母定义在 `02`/`06` 冻结：分母只算靶子页动态构建产生的元素节点，静态 HTML 初始已有节点与纯文本节点是否计入必须在 `06` 明确并前后一致）。
  - **纯静态已知 `parseFragment` 很快，瓶颈不在字符串解析**：B4 预研实测真实调用形态下整屏 `innerHTML` 解析仅 ~1.3ms，骨架经 `UINode` setter 克隆加速比 0.82–1.0×（`docs/ARCHITECTURE-AND-VISION.md:91`【代码实证（报告实测）】）。说明源码模板 ID 的价值不是「把 innerHTML 字符串换更快解析」，而是**离线把模板静态部分的级联结果、伪元素、绘制参数与槽位偏移全部算好**，运行期只填动态插值槽——只有创建点级精度才能做到这种字段级绑定。
  - **设置 `<50%` 收缩门是防止逆沉没成本硬推**：若 4 款游戏的真实 DOM 构建过于碎片化、Top-50 源码创建点只能解释不到一半动态节点，则建完整组件模板闭包体系收益池不足，应及早收缩到「`innerHTML` reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线（这三样仍用得上本架构的保留实例合批与脏队列，不浪费 M0 工作）。
- **被否替代方案**：
  - **`tag + 前几个子 tag` 或纯 DOM 树结构 hash 主键**：混同不同类语义节点、漏掉内联样式/变量上下文与条件类分支，字段分化率 92–95% 导致槽位表被迫全槽位化（失去槽位压缩与离线闭包意义）。
  - **`tag + 全部 class 属性字符串` 当组件主键**：把动态状态类（`is-selected`、`rarity-*`、`in-deck` 等运行时切换类，`games/clash-royale/src/main.ts:431-435`）变成不同模板 ID，模板数量随状态组合爆炸；状态差异应建模进 `StateSlot`/`statePatch` 表而不是新模板 ID（`02` 详述 `StateSlot` 与静态类拆分边界）。
  - **运行期 Auto-Prefab 式原型内容键挂 `resolveComputedStyle`**：已被实测止损——Clash 卡组 266 可见节点中后代组合符规则命中 215 个，排除安全项后仅 42（15.8%）可缓存且多为便宜叶子，折算收益仅 1–2ms（上限 ~3.2ms），且父 computed 引用键在 DOM 重建命中率 0%（`docs/ARCHITECTURE-AND-VISION.md:199`）。源码创建点 ID 在**离线**提前知道模板身份，不需要运行期先跑候选规则/匹配去求缓存键。
- **可推翻条件**：
  - **路线级推翻（已内建进 M0a 门）**：M0a 扫描报告若给出 `p < 50%` 且分母口径经独立 QA 审查无缩水（即未通过排除难覆盖节点人为做小分母——防假检查：所有排除项必须列出源码行号与排除原因并计入未覆盖分母或单列灰区），则**自动触发 `<50%` 收缩**，无需另开 ADR 争论，组件模板 IR 主线停止扩张，转入轻量路线；50–60% 灰区由 Chief/用户拍板结果记为新 ADR。
  - **主键精度局部修订**：若 M0a 实证显示某些创建函数（如通用 `h(tag, cls)`）调用点内 `tag` 是动态参数而非字面量（如 `random-dice` 的 `h()` 工厂——前期可行性抽查称其为纯 createElement 拼 UI 路线【静态抽查，见 `.team/work/probe/prefab-static-feasibility-review.md`】），允许在 `templateId` 上追加「调用点静态实参 `tag` 值 + 静态 `cls` 字面量参数指纹」作为创建点 ID 的组成部分（仍是**源码字面量/创建点维度**，不退化成运行时 DOM 全树 tag 骨架），由 `02` 规范明确编码格式。
  - **覆盖估算精度纠正**：M0a 初版「覆盖估算」若依赖未验证假设（如假设某循环 100% 走某创建点），M0a 复核必须用游戏源码真实调用计数或静态 AST 循环上界交叉验证；估算被证实虚高 >10 个百分点且修正后跌破 50% 时，同样按 `<50%` 收缩规则执行。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §4 M0a；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.1；[`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md)；[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)。

---

## ADR-006：弃用通用 FBO 段缓存作为渲染主路径，改用保留态实例批 + 三个离屏 pass 岛

- **状态**：已批准。
- **决策**：
  1. audit 的渲染主路径**不使用** typora `runCache` 式的「按 item 引用切静态段、把每段光栅进 FBO 纹理再贴回、段失效整段重画」通用 FBO 段缓存机制。普通卡片、面板、文字、边框、进度条直接作为保留态 SoA 实例进入**矢量批 A / 纹理字形批 B** 实时实例化绘制。
  2. 离屏 FBO 只保留三个语义明确的 **pass 岛**（[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.7）：① 组 `opacity`/`mask`/多子树 `filter`（按视觉包围盒池化、修 `srcA²`、组内闭合合成）；② 实时 `backdrop-filter`（`bgEpoch` 背景快照 + 局部 UV 模糊 + 边框盒 kClamp、不跨 backdrop 前后合批）；③ `background-clip:text` 与高 blur `boxShadow` 等重参数光栅（按参数 key 缓存与纹理 reuse/图集化）。普通静态段不分配段纹理。
  3. 不实现也不默认开启 #279 式「滚动偏移 FBO 层纹理平移贴回缓存」（`__typoraEnableScrollLayerOffsetCache` 仅作为基线代码事实知悉，audit 不搬入）。
- **理由与证据**：
  - **段缓存命中率已经很高，但没解决冷切峰值**：R-IMG-1 正式 A/B（`windowValid=true`）实测基线 `runCache` 命中率本就高达 **95.0%–97.9%**，局部失效优化无显著净收益（冷卡组 −1.3ms、冷对战 +0.8ms 回退，`docs/ARCHITECTURE-AND-VISION.md:220`）——说明再提几个百分点缓存命中率也动不了 `Lp`（47.9ms）和逐帧收集。
  - **段身份依赖 item 引用导致全量重收必清缓存**：`src/page/scene.js:4514-4519` 以 `segment.items[0]` 查 `runCache` 并逐项要求 `it === segment.items[index]` 引用全等【代码实证】；每次 `fullCollect` 新建 item 对象即引用全换，外加 `clearRuns` 在 `fullCollect`（`:1067`）与多处守卫回退（`deltaScopeGuardNeedsFull` 分支 `:2582-2634`【代码实证】）直接清空。B5a 想用稳定认领 + 签名比对修它，结果 `windowValid=true` 正式 A/B 四块 `frameMs` **全负**（冷卡组 −3.08%、冷对战 −4.51%、稳卡组 −4.51%、稳对战 −4.6%，配对比 1.03–1.05），而 `buildRun` 根本没省（20.6→20.8ms 反升），`captureItemSig`/`matchItemSig` 签名成本吃掉收益（`.team/work/perf/b5a-ab-report-e164cb3.md` §2-3）【代码实证（报告实测）】。
  - **`buildRun` 的成本 99.5% 是重画元素而不是 FBO 管理本身**：`.team/work/perf/draw-buildrun-collect-profile-d360c19.md:12,52` 实测 `begin`（FBO 创建/准备）≈0–0.025ms、`end` ≈0–0.05ms、`captureLayer` 0.05–0.15ms（合计 <1%），`drawItems` 光栅占 `buildRun` **99.5%**（`deck-head` 27.85/27.98ms）【代码实证（报告原文）】。因此「省 FBO 创建/优化 FBO 管理」没有油水，真正的油水是**不要重画这些本来就能实例化合批的元素**。实例批直接画矩形/边框/字形，一次 draw 画几十上百个实例，从根本上绕开「为防重画而维护复杂段失效」的悖论。
  - **通用段纹理尺寸与正则 margin 失真**：`deck-head` 实际内容 `354×168`（59,472px），却因包围盒/margin 计算分配 `390×844`（329,160px = 1.31MB RGBA）离屏纹理，冷 build 平均 36.78ms、稳 27.98ms 且冷切画两遍（`draw-buildrun-collect-profile-d360c19.md:35`）；代码中 `boxShadow` margin 直接用 `/-?\d+(?:\.\d+)?/g` 正则抓全部数字加 8 当 margin（`src/page/scene.js:4134-4136`【代码实证】），把 `rgba` 分量/颜色值混进阴影半径。小内容配超大 FBO 浪费显存带宽与 fill-rate，且清纹理/删纹理（`renderer.deleteTexture`）抖动大。
  - **#279 正式 A/B 再次证明「给 FBO 层加缓存/平移」在干净窗得不到用户可见收益**：`ab-scroll-offset-cache.md`（`windowValid=true`）显示 #279 虽把 touch `buildRunMs` 从 4.55 降到 0.64ms，但 touch FPS 比仅 **1.01**（OFF 已顶本机 ~50Hz 天花板），js 粗跳轨迹因失效重建层构建总数约 **196 vs 102**、`drawMs` 比 **1.21（慢 21%）**、墙钟比 **1.09**，裁决保持默认 OFF。详见 `00` §5.3。
- **被否替代方案**：
  - **继续调 B5a/B5b 段身份稳定与局部失效**：B5a 单变量已证负收益；R-IMG-1/HFLUSH-1 也已正式 A/B 止损。除非出现全新数量级结构证据（见可推翻条件），不再回头。
  - **#279 偏移层缓存开默认**：正式 A/B 已裁决 OFF，理由见上。
  - **把所有 UI（含每个小卡片）都光栅化缓存成位图精灵复用**：那本质是把通用段缓存缩小成「位图精灵段缓存」，同样存在状态/圆角/颜色变化即重烘、DPR=2 下纹理内存翻倍、图集溢出（`atlasOverflow` 触发全量重收清缓存是基线已证实的 `clearRuns` 来源之一，`docs/ARCHITECTURE-AND-VISION.md:195`）等问题；矢量实例化直接画参数更省显存且分辨率无关（见 ADR-007）。
  - **连三个 pass 岛也不用、全部片元内做 backdrop/组 filter**：backdrop 需要采样「背景已绘制结果」、组 `opacity` 需要先把组内不透明部分按源覆盖合成再统一乘 alpha（直接逐子元素乘 `alpha` 会导致组内子元素互相透视叠加，违反 CSS 组透明度语义）——这两类是物理上无法纯单 pass 片元独立完成的组效果，必须保留离屏 pass 岛；`mask` 同理需先合成遮罩纹理。因此保留**仅限**这三个 pass 岛而非全禁 FBO。
- **可推翻条件**：
  - 若 M1 实例批原型在严格像素等价前提下（对 Chrome 门全过、内部两臂 `delta>4=0`），实测**实时 backdrop 场景**或**高复杂度阴影/背景文字场景**出现以下情况之一，可针对**特定单一场景**申请引入窄域缓存 pass（仍不得恢复通用段缓存）：包装 GL 计数超 M1 上限（>120 或滚动 >100）且 trace 证明超限全部来自 backdrop 模糊/岛 ③ 纹理重算（而非矢量/字形批本身 draw 多）；或 CPU `drawMs` 超 2.2ms/1.0ms 且 profiler 证明主热点在岛 FBO 重复绘制。此时允许给**该 pass 岛内部**加参数级/快照级缓存键（例如岛 ③ 参数纹理缓存已内含 reuse），须单变量 `windowValid=true` A/B 证明正收益且像素门不退。
  - 若 M1 证明普通矢量实例批本身存在不可压缩的大面积 overdraw（例如几十层全屏半透明面板叠加导致 `gpuMs` 瓶颈且 GPU timer query 证明 GPU 时间超限而 CPU `drawMs` 很低），才可作为独立提案评估「针对特定固定背景的局部背景快照复用」——但须先过与 backdrop 快照共享同级的像素一致性证明，不得直接复活通用 `runCache`。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §1.1/§5.3；[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)；ADR-007。

---

## ADR-007：参数化矢量实例化，而非预烘位图精灵

- **状态**：已批准。
- **决策**：
  1. 普通矩形背景、圆角、单色边框、边框环、进度条填充与颜色矩阵类单叶效果（`grayscale`/`brightness` 等）一律走**矢量批 A 参数化实例化**：实例 attribute 携带几何、圆角、颜色与参数索引，在片元着色器内解析计算形状覆盖与边框，不为每个按钮/面板/卡片预生成位图精灵贴图。
  2. 参数容量规划：rect + 单色边框环合一目标 **≤13 个 `vec4` attribute**（满足 WebGL2 `MAX_VERTEX_ATTRIBS >= 16` 规范底线并留出位置/索引 attribute 余量，精确字段表在 `03`）；四边异色边框拆子实例；渐变、多色 stop、复杂阴影参数等超宽数据走**参数数据纹理 `texelFetch`**，实例只传参数行/列整数索引。坐标保留像素 `round` 吸附与基线一致的 AA 覆盖规则（基线圆角解析 AA 现状见 `src/gl/renderer.js:17` 注释【代码实证】）。
  3. 纹理/字形批 B 只承载天然位图内容：图片、原生字形图集（**颜色问题按下方约束处理**）、经参数 key 缓存的岛 ③ 纹理（`background-clip:text`、高 blur `boxShadow`）与 backdrop 模糊快照。**不把普通矢量 UI 预烘成位图精灵来冒充实例化**。
  4. 字形位图的 tint 边界：`cellFor` 已把 `fill` 烘入 cell 缓存键（`src/text/glyphs.js:518,525-526`【代码实证】），M1 先实测图集像素格式再决定「白/alpha 掩码 + 片元 tint」与「预烘色位图直通」分流，**禁止对预烘色位图盲目乘非白 `tint`**（M1 验证计划见 `03`）。
- **理由与证据**：
  - **参数变化在 UI 里是常态而非例外**：皇战卡片类名直接由稀有度/状态拼接（`btn.className = 'card rarity-' + card.rarity` 及 `slot-card`/`hand-card`/`is-selected`/`in-deck` 动态增删，`games/clash-royale/src/main.ts:431-435`【代码实证】），内联 `--detail-rarity:${rarityColor}` 变量随卡变化（`:364`），进度条 `style.width` 逐帧变化（如打砖块 Boss 血条 `bossFill.style.width` 在 `games/brick-breaker/src/main.ts:314`、羊消除进度 `$('progress-fill').style.width` 在 `games/sheep-sheep/src/main.ts:494`——均已实读核对【代码实证】）。预烘位图精灵一旦边框色、进度或主题变量变，就要重新离屏光栅或重新合成精灵纹理，退回段缓存失效链。
  - **DPR 与分辨率独立、显存小**：预烘位图在 DPR=2（默认 renderScale 2x 上限，1.31MB 全屏 RGBA）下每个精灵纹理像素数 ×4，且为任意宽高比拉伸预烘小图又会产生圆角/边框变形（9-slice 也无法处理任意角度渐变与复杂 border-image）。参数化矢量在片元按目标像素坐标解析覆盖率，DPR=1/DPR=2 都直接按目标分辨率渲染，无位图拉伸模糊，实例本身只占几十到百余字节。
  - **合批维度匹配**：
    - 参数化矢量实例在 `batchKey` 相同（同 shader、同混合/裁剪 `clipSetId`、同参数纹理）时可**跨 DOM 树相邻元素**合并为一次 `drawArraysInstanced`，数量从几百次 draw 压到几次到几十次（对应 M1 对战 draw ≤40 / ≤120 的硬门）。
    - 对照基线现状【代码实证】：基线只有字形有实例化（`src/gl/renderer.js:2909`），且每个 `quad` 写 12 个 float（`:2865` `need = quads.length * 12`、`:2804` `STRIDE = 12 * 4`），颜色在 `u_tint` uniform（`:2904`）要求同批 `quad.color` 全等否则回退逐 quad `fillTexture`（`:2854-2861`）——多色文本块内或跨 item 无法合并。矢量批 A 把颜色、圆角、边框参数放进**每实例 attribute / 参数纹理**而非全局 uniform，从根上消除 uniform 同色限制。
- **被否替代方案**：
  - **预烘位图精灵图集（所有组件态离线或首帧光栅成精灵）**：状态/变量/进度组合爆炸（`--rarity`/`--accent`/hover/selected/pressed 笛卡尔积），缓存命中率不可控；换色或进度变化即重烘；显存占用随 DPR² 增长，且文字与圆角在非 1:1 缩放时模糊、AA 偏离原版 Chrome。允许作为**特定 pass 岛内部参数纹理缓存**存在（如岛 ③ `background-clip:text`/高 blur 阴影参数 key 复用），但不作为主渲染路径。
  - **沿用基线逐 item `renderer.draw` + 全屏 FBO `runCache`**：见 ADR-006 已否决（`runCache` 引用相等 miss、`buildRun` 99.5% 在重画 `drawItems`）。
  - **片元循环里为每个实例写任意大分支 shader（uniform 化全参数）**：uniform 个数上限与驱动编译慢风险高，每改一个参数又得更新 uniform；改用实例 attribute + 参数数据纹理 `texelFetch`（WebGL2 标准能力）更可扩展。`texelFetch` 需要 GLSL ES 3.00 / WebGL2；WebGL1 兜底走 CPU 展开实例参数（`01` §3.7），不在 WebGL1 强行 `texelFetch`（细节 `03`）。
- **可推翻条件**：
  - 若 M1 实测证明某类**极度复杂且完全静态**的视觉元素（如一次性复杂 SVG 插画背景、固定多 stop 复杂渐变艺术字牌面，非普通按钮/进度/卡片）用矢量 attribute + 参数纹理表达后，单实例片元循环 shader 导致 `gpuMs` 超预算或触发驱动着色器编译卡顿，且 `texelFetch` 参数化也无法压下片元成本，允许**把该类特定元素列入「预烘位图精灵白名单」**（按参数 key 缓存复用纹理），但必须满足：①像素对 Chrome 门全过（`paintMax=0.005`/`inkMassMax=0.15` 等不放宽）；②白名单逐元素类型登记在 `03` 而非任意模板默认走精灵；③有 `windowValid=true` 配对数据证明矢量路径确实更慢。
  - 若 M1 实测 `texelFetch` 在某些目标 GPU 驱动上出现性能异常（低端机 Mali/Adreno 特定驱动纹理读取慢），允许把高频热参数（颜色、圆角前 4 值）放回实例 attribute、只对超宽渐变/阴影参数保留 `texelFetch` 的混合 attribute 布局——这是对参数存放位置的优化，不推翻矢量实例化取代预烘位图精灵的原则。
- **关联**：[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.7；[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)；ADR-006。

---

## ADR-008：真 `UINode` 懒实例化直字段工厂，而非假普通对象外壳或 setter 克隆

- **状态**：已批准。
- **决策**：
  1. 游戏 DOM 查询、遍历、事件目标、焦点或 `getComputedStyle` 触及某 IR 实例槽时，桥按需**懒实例化**一个**真 `UINode` 实例**：使用 `Object.create(UINode.prototype)`（`UINode` 定义于 `compat/src/ui/tree.js:3983`）建立正确原型与 `instanceof` 关系，然后**按 `UINode` 构造器字段清单直写字段初始化**（不走 `setAttribute`/`className`/`innerHTML`/`appendChild` 副作用链），并用身份缓存保证同一实例槽始终对应同一个 `UINode` 对象。
  2. **直字段初始化完整字段清单（必须与基线构造器同形状，保证 V8 hidden class 稳定与原型 getter 可用）**：对照基线 `UINode` 构造器 `compat/src/ui/tree.js:3984-4017`【代码实证】，工厂必须写入以下全部自有字段：
     - `tagName`（大写串）、`nodeType`（元素 1 / 文本节点单独处理）、`id`、`role`；
     - `attrs`（普通对象副本或共享静态基线 attrs 的受控拷贝——可写语义要求实例独立 attrs 对象但只拷浅层，避免改实例污染模板）、`data`；
     - `_classes`（`Set`）、`style = new Style(this)`（`Style` 导出于 `tree.js:986`，构造器内 `new Style(this)` 在 `:3992`）、`classList = new ClassList(this)`（`ClassList` 在 `tree.js:867`，`:3993`）；
     - `_children = []`、`parentElement = null`、`_text`、`_hidden`；
     - `dirty = { layout: ..., paint: ... }`（**必须保留 `layout`/`paint` 固定键形状**，`:4001`；初值按桥同步策略设，不能缺键）、`layout = { x: 0, y: 0, w: 0, h: 0 }`（`:4002`）；
     - `_listeners = new Map()`（`:4003`）、`_clip`、`_focused`、`_focusVisible`；
     - `_computed`（初始指向模板级共享冻结 `_computed` 或 `null`）、`_computedStale = null`、`_computedTouched`（按基线缓存复用语义初始化，`:4007-4009`）；
     - `_bootRuleKeys = null`、`baseStyle = null`、`_frame = null`（`:4011-4016`）。
     **特别强调 `style = new Style(this)` 绝不可省**：`getComputedStyle` 第一行判据是 `element && element.style ? element : root`（`compat/src/dom/shim.js:501`【代码实证】），如果工厂漏建 `style` 对象，即使 `instanceof UINode` 成立，`getComputedStyle(node)` 也会**静默返回根节点 `root` 的样式**！
  3. **特殊标签专用分支**：`<canvas>` 走基线 `createCanvasNode` 路径（`compat/src/dom/shim.js:794-799` 的 `canvas` 分支在 `:796`，绘制依赖 `attrs.canvasRef` 见 `src/page/scene.js:284`【代码实证】）；`<img>` 若 `attrs.src` 非空按构造器同款 `:4017` 逻辑触发 `startImgLoad` 初始化读回状态（`IMG_READBACK_STATE`，`complete` getter 在 `tree.js:4033-4035` 读该表），同时保持同值不重复加载修正。
  4. **懒实例化与挂接规则**：未挂载到文档或未参与 DOM 结构查询的内部纯绘制槽，不必立即加入文档 `root` 的 `_children`；`attachCompiledSubtree` 在 `TREE_MUTATION_SUSPEND > 0`（`tree.js:55,92`）下直链 `_children`/`parentElement` 挂接，并遵守「首次实例批/渲染收集完成前不清 `_paintSource`/`PAINT_SOURCES`」时序铁律（`01` §3.8 与 `05` 细则）。`_computed` 共享快照必须冻结且形状与基线 `resolveComputedStyle` 产物一致：包含非枚举 `important`（`tree.js:3761` 以 `Object.defineProperty(..., { enumerable: false, configurable: true })` 定义，值为 `important || EMPTY_IMPORTANT_SET`）、`_inheritsColor`（`:3762` 非枚举）、条件非枚举 `_currentColorRaw`（仅 `currentColorRaw` 非空时定义，`:3763`）与 `_vars`（仅 `elementVars` 存在时定义，`:3765-3767`）【代码实证】；注意 `_currentColorRaw`/`_vars` 是**条件存在**属性，形状描述符表应按「是否存在该依赖」精确生成并在 `Object.freeze` 前定形，不能无条件多挂字段改变 `Object.keys`/for-in 之外的属性反射结果（细则 `05` 单测枚举 `getOwnPropertyNames` 与描述符逐一对拍）。
- **理由与证据**：
  - **假普通对象外壳必炸且会静默错读**：游戏或 shim 内部大量依赖 `instanceof`、原型 getter、`_listeners`（`tree.js:4003,4848-4859`）、`_classes`（`ClassList` 直接操作 `this.node._classes.has/add/delete`，`tree.js:870,873,882,885`【代码实证】）与内部字段。一个 `{ style: {...}, classList: ... }` 假对象缺 `_classes` 时，一旦调用真 `ClassList` 方法或传给 `resolveComputedStyle`（`node._classes`/`matches` 内部）就会抛 `TypeError` 或返回错值；若为了骗过 `getComputedStyle` 给假对象塞一个普通 `{}` 当 `style`，`shim.js:501` 虽然不把 target 换成 `root`，后续 `:521-530` 的 `computed` 解析与 `tree.js` 的样式字段访问仍会走非预期分支。假外壳表面省事，实际把类型契约变成地雷阵。
  - **setter 克隆已被实测证伪**：B4 预研在骨架等价 142,400 次对拍 0 失配的前提下，实测骨架走 `UINode` setter 的加速比为 **0.82–1.0×**（更慢到持平），因为 setter 触发 `markDirty`、`recordStyleMutation`、`invalidateComputed`、observer 记录与 `LAYOUT_CLASSES` 检查等副作用，而 `parseFragment` 本身解析字符串只花 ~1.3ms（`docs/ARCHITECTURE-AND-VISION.md:91`【代码实证（账本实测记录）】）。直字段工厂绕开全部 setter 副作用，一次性把已知静态字段写进对象。
  - **身份保持对闭包事件至关重要**：9 款游戏大量在 `createElement` 后 `el.addEventListener('click', () => ...)` 闭包捕获局部变量（例：皇战 `cardElement` 的按钮、`buildChars` 的卡片按钮 `games/boxhead/ui/menu.js:72-86`【代码实证】）。如果每次 `querySelector` 或 reconcile 都返回新 `UINode` 或假对象，闭包监听器与游戏侧缓存的 DOM 引用（`const btn = ...`）就会与显示节点脱节，点击失效或状态不同步。懒实例化 + 槽位身份 WeakMap 保证「一个实例槽 = 一个 DOM 身份」。
- **被否替代方案**：
  - **假普通对象外壳（`{ tagName, style, classList, ... }` 字面量）**：如上，`instanceof`/`_listeners`/`_classes`/`shim.js:501` 耦合全部踩雷。
  - **通过 `new UINode(tag)` 构造器 + 属性 setter 逐个赋值初始化**：`new UINode` 构造器本身会 `new Style`/`new ClassList` 并在 `tagName === 'IMG' && attrs.src` 时立刻 `startImgLoad`（`tree.js:4017`），再叠 setter 触发 `markDirty('layout')`/`recordStyleMutation`（`setAttribute` 在 `tree.js:4728-4746` 每次必 `markDirty('style')` + `markDirty('layout')`【代码实证】）。直字段工厂用 `Object.create(UINode.prototype)` 精确按清单写字段，避免 `new UINode` 默认 `dirty:{layout:true,paint:true}` 后又被 setter 反复重标脏与触发 observer。
  - **一次性把整棵 IR 树全量实例化为 `UINode` 并 `appendChild` 挂上 `document` 树**：抵消懒实例化收益，且 `appendChild` 会触发 observer/`PAINT_SOURCES` 记录；只做按需懒实例化与受控 `attachCompiledSubtree` 挂接。
- **可推翻条件**：
  - 若 M1 实测发现直字段工厂产生的 `UINode` 在基线 `tree.js`/`renderer` 读取时仍频繁触发 fallback 或额外的级联重算（例如某原型 getter 隐式依赖了工厂未初始化的非构造器字段），允许补齐该字段或局部改用基线专用工厂函数初始化后直写补丁，但**不得退回 setter 逐个写属性克隆**；若 setter 路径在特定小批量场景被证明比直字段工厂还快且副作用已隔离，也不改变「不用 setter 克隆作为主工厂」的结论，除非新 `windowValid=true` 冷挂载 A/B 显示 `mountIR` 峰值 `frameMs` 与总墙钟显著优于直字段工厂且对 Chrome DOM 行为零差异。
  - 若 M2 发现某些游戏代码对 DOM 节点做扩展属性挂接（`el._customState = ...`）或 `WeakMap` 缓存后，槽位回收/重建导致身份复用错误，推翻「槽位销毁后其 `UINode` 可被无条件池化复用」的激进优化——坚持 `generation` 隔离：槽位回收重建新实例时必须新建 `UINode` 身份（或仅在同一逻辑组件未销毁的同 `instanceId` 生命周期内复用），绝不让游戏旧闭包引用指向新组件。
- **关联**：[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.8；[`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md)；ADR-011。

---

## ADR-009：M1 采用硬件 MSAA stencil + 数值 `clipSetId`，裁剪算法升级后置且默认关

- **状态**：已批准。
- **决策**：
  1. **M1 阶段裁剪执行机制保留硬件 MSAA stencil**（沿用基线 stencil 裁剪的圆角/圆角形状覆盖率与层叠裁剪语义），不将片元 SDF 多裁剪列表作为 M1 默认裁剪方式。
  2. 裁剪**标识与批合键**改用**数值 intern `clipSetId`**：把规范化后的裁剪形状链（矩形/圆角四半径、变换矩阵、圆/内圆角等 clip 参数数值序列）通过内容寻址 intern 表映射为单调递增整数 ID（表项保存完整数值快照，查询命中做精确数值比对，禁止哈希近似混同）。`batchKey` 携带整数 `clipSetId`，裁剪状态是否变化用整数 `lastClipSetId !== nextClipSetId` 判断，并在需要切换 stencil 内容时按基线形状数值比较确定是否真要重画模板。
  3. **消灭 `setClip` 新数组与引用比较击穿**：IR 渲染器内部不传递 `clipChain` 临时数组作为裁剪身份；离屏目标一律配置带 `DEPTH_STENCIL` 的 renderbuffer/texture attachment，并在每次 FBO 切换、`beginLayer`/pass 岛合成后显式维护 stencil 有效性（`clipStencilReady` 状态机由 audit 自己管理）。
  4. **片元 SDF 多 clip 列列为后期可选增强**：未来可在 M1 达标后作为独立候选特性开发，默认 **off**；只有在 DPR=1 与 DPR=2 下对 Chrome 像素门（`paint`/`blob`/`inkMass` 不放宽、盒 ≤0.5px）与内部两臂停稳门同时证明等价且真实 GL 计数/`gpuMs` 更优时才可单独提案切默认。
- **理由与证据**：
  - **基线 `setClip` 快路径败在数组引用相等**：B5c 快路径代码（`src/gl/renderer.js:4465-4475`）明确要求 `lastClips === clips`（同数组引用，`:4468`）、`lastClipTarget === drawTarget`、epoch 一致后再比对数值形状快照 `matchStencilShapesSnapshot`（`:4471-4472`）【代码实证】。也就是说，即便 B5c 已经写了数值形状比对去重，**只要调用方传进一个新数组引用，前置条件 `lastClips === clips` 就直接把门关上**，退回 `clearStencil` + 重画圆角模板。
  - **上游生产新数组的位置密集且不可避免（在基线架构下）**：
    - `src/page/scene.js:1473`：`const clips = ownClip ? parentItem.clipChain.concat([ownClip]) : parentItem.clipChain`【代码实证】——每个有自身 overflow/圆角裁剪的父节点给后代生成新 `concat` 数组；
    - `src/gl/renderer.js:2634`：`setClip(savedClips ? savedClips.concat([ownClip]) : [ownClip])` 及 `:2640` 恢复【代码实证】；
    - `src/gl/renderer.js:4614-4618`：url/纹理平铺背景每次新建 `clipStyle = { borderRadius: ... }` 对象与 `setClip([{ rect, style: clipStyle, world: currentTransform.matrix }])` 新数组【代码实证】；
    - `src/page/scene.js:4083`：`drawItem` 内对每个 item 调 `renderer.setClip(item.clipChain)`【代码实证】。
    用**数值 intern `clipSetId`** 作为一等身份后，内容相同的裁剪链无论来自哪个父节点、哪次渲染、是否新分配数组，都得到同一个整数 ID，天然跨过引用屏障。
  - **M1 不换裁剪算法是为了隔离像素变量**：stencil 圆角模板走 MSAA 多重采样覆盖，片元 SDF 多圆角相交在交界凹角/圆角外侧的覆盖率公式与硬件 MSAA 略有差异；M1 已经同时更换「DOM→IR」「collect→保留实例」「FBO 段→矢量/纹理实例批」三个大变量，再把裁剪改成片元 SDF 会让任何 1–2 灰阶残差难以归因。先保硬件 stencil 能直接对齐基线 `paint`/`inkMass`/`blob` 像素口径（`00` H4），`clipSetId` 则同时拿到数值比较与合批收益。
  - **离屏 stencil 附件是硬前提**：基线历史账本明确记录过「离屏 FBO 若不带 `DEPTH_STENCIL` attachment，setClip 的 stencil 裁剪会静默失效」（`typora-wt-audit/page-baseline.json:11` 内历史修复记录【代码实证】）。pass 岛 FBO 池化复用时若前一个岛关闭/污染了 stencil，后一个使用者不重置就画错——所以岛切换必须重置/校验 stencil 状态，不能只依赖整数 `clipSetId` 跳过模板绘制。
- **被否替代方案**：
  - **M1 直接上片元 SDF 多 clip 列表**：裁剪参数需进实例 attribute 或额外 uniform/纹理循环；在嵌套圆角、旋转、非均匀 scale（`scaleX`/`scaleY` 不同导致圆角变椭圆）与负变换下解析覆盖易出错；且与实例批 M1 风险叠加。放后期默认 off 候选。
  - **只靠 `WeakMap` 给 `clipChain` 数组分配 ID 当缓存 key**：`concat` 每次产生新数组时 WeakMap 仍是 miss，等同于没修；`clipSetId` 必须是**按内容 intern** 的 ID，不是对象身份 ID。
  - **用 JSON.stringify(clipChain) 字符串当 intern key**：每帧每次 setClip 拼字符串键又回到 `metaOf`/`styleCompactKeyOf` 的字符串序列化税（ADR-012/防回潮清单同类问题）。正确做法是离线模板给静态裁剪链直接分配常量 `clipSetId`；运行期动态裁剪链用结构化数值比较 intern（按长度+首元素分桶后逐数值比较，不拼 JSON 字符串）。
  - **M1 完全弃用 stencil 改 scissor 矩形**：圆角裁剪（皇战卡片大量 `border-radius`）用 scissor 只能裁轴对齐外接框，四个圆角会溢出，直接破坏对 Chrome 像素门，一票否决。
- **可推翻条件**：
  - 若 M1 实测发现即便使用数值 `clipSetId`，硬件 stencil 模板绘制本身（模板几何三角 fan + clear stencil 开销）在「保留 2 个实时 backdrop」或「卡组滚动实时 backdrop」场景下导致真实 GL draw 数超 M1 上限（>120 或滚动 >100）——例如同一屏幕存在大量 `clipSetId` 交错交替导致每次切换都清 stencil 重画模板，且 trace 证明 draw 大头确实在 stencil 模板而非内容实例批——允许：
    1. 先在 M1 范围内做**不改变模板几何覆盖算法**的批调度优化（如在符合 CSS 绘制序与裁剪包含关系前提下合并同 `clipSetId` 不相邻段、缓存已写入 stencil 的模板状态减少重复绘制，但必须证明不破坏嵌套/相交裁剪等价）；
    2. 若硬件 stencil 仍无法同时满足绘制序正确与 draw 门，再提前评审片元裁剪方案作为特定嵌套层的替代，但必须 DPR 1/2 像素门全过并记新 ADR。此条件不推翻「数值 `clipSetId` 替代数组引用判等」本身（无论底层用 stencil 还是 SDF，`clipSetId` 都保留）。
- **关联**：[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.7；[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)。

---

## ADR-010：L2 直写 LK2 到 `kernel_step` 且 `tree_key` 严格隔离；不经过 `buildRequest`/`styleFor` JSON 投影主路

- **状态**：已批准。
- **决策**：
  1. L2 局部布局直接在 `runtime/` 内构造 **LK2 二进制帧**（Full `kind=0` 或 Delta `kind=1`），调用锁定基线 `layout_kernel.wasm` 的唯一高性能 ABI `kernel_step(ptr, len)`（`layout-kernel/src/lib.rs:42`），并用 `DataView`/typed array **直读 LKO2 输出写入预分配 SoA**；不走旧 v2 `buildRequest` 遍历 DOM 构造 `entries`、`styleFor` 84 键投影、`kernel.layoutDelta` 的对象包装/解码物化链。
  2. **协议与安全细则强制执行**（逐条行号依据见 [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.5 协议表与十条铁律）：
     - 固定 24 字节头前缀（magic/version/kind/flags/frame_id/viewport f32×3）+ varint 字节长前缀的 `tree_key`（UTF-8 字节）（`src/layout/wasm-kernel.js:3558-3568`、`layout-kernel/src/v2.rs:12-13,496-501`）；默认 `flags` 带 `FLAG_TYPED_STYLE = 0x04` 且**不带** `FLAG_WARM_TEMPLATE = 0x01`。
     - typed `StyleRecord` `marker=0xFF`、`schema_rev=2`、`font_metrics_id`（FNV-1a32 语义）正确匹配字体度量（`v2.rs:17-18,655-658`）。
     - 样式编码按 **90 键 `STYLE_FIELD_KEYS`**（`src/layout/wasm-kernel.js:48`）的 `field_index` 升序编码，**禁用 84 键 `styleFor`**（`src/layout/rust-backend.js:70-98` 漏 `wordSpacing`/`fontStretch`）；但 `opacity`/`visibility`/`zIndex` 等纯绘制字段映射 `changed_mask=0`（`layout-kernel/src/style.rs:305-306`），只在实例绘制层更新，不发给内核做 `UpsertStyle`（`v2.rs:1963-1965` 即便 `changed_mask==0` 仍写 `style_idx`+Undo 的空转实证）。
     - `TextBundle` 携带真实 `width`/`advances`/`fontMetrics`（`v2.rs:23-24`、`layout-kernel/src/layout/inline.rs:894,903-905` 无 advances 不进 `push_text_units` 逐字排版）；内联字符串 UTF-8 用自带纯 JS 编码或离线预编码字节，不依赖 wx 原生 `TextEncoder`。
     - NodeId 槽用**固定 5 字节非最短 LEB128** 原位回填（解码器 `v2.rs:480-489` 循环最多 5 字节、仅要求第 5 字节 `<= 0x0F`，接受非最短编码【代码实证】）；`InsertNode` 满足 `id > high_water`、升序、父先子后（`v2.rs:1770,1808`）。
     - 先注册后引用：`style_id`/`text_id` 须已存在于会话表（未注册引用 `Err(())`，`v2.rs:1368,1955`），且均非 0（`:2079,2092`）；`UpsertStyle`(`0x09`)/`UpsertText`(`0x0A`) **同 ID 不同内容直接报错**（`:2081-2082,2094-2102`）→ 内容变更分配**新 ID** Upsert 注册后用 `SetStyle`(`0x05`)/`SetText`(`0x06`) 引用；已提交注册项无 GC（`remove` 仅在 Undo 回滚 `:1648-1651` 与 `Reset` `:1701-1702`），故 L2 必须限制每会话 Delta 注册表容量并在阈值前用 Full 重建表压缩（Full 以整帧表重建会话 `:1347,1496,2266-2278`，故 Full 内 `style_id` 可用离线非零常量）。`OP_RESET`(`0x0B`) 会清零 `high_water`（`:1696`），用后必须按新会话重新 Full。
  3. **`tree_key` 隔离铁律**：所有 L2/L3 会话共用固定有界 `tree_key` 池（因 Rust `SESSIONS` HashMap 无任何淘汰，`v2.rs:194,2264-2307`【代码实证】）；IR L2 裸写会话（`audit-ir-*` 前缀）与旧管线 `createWasmKernel`（L3 回退，`audit-legacy-*` 前缀）**绝不共用同一 `tree_key`**。L3 回退子树切到独立的 L3 `tree_key`（同 L3 会话内按旧管线 Full 初始化），从 L3 回迁 IR 时也在 IR 自己的 key 上重新 Full。同一 `tree_key` 同一时刻只有一个写入者。
  4. **输入输出内存铁律**：`kernel_step` 用 `Vec::from_raw_parts(pointer, len, len)` 接管并释放输入 Vec（`layout-kernel/src/lib.rs:43`【代码实证】），因此每次调用必须 `api.alloc` 新缓冲并拷贝输入；输出 `result_ptr` 在下一次 `kernel_step` 前立即解码或拷入 SoA，不跨帧持有。
  5. 无对应 Delta op 表达的状态（如 `firstLine`、`transformCB` 或涉及固有尺寸语义改变——`NodeRecord` flags bit0/1/2 见 `v2.rs:21`）与协议错误（`STATUS_PROTOCOL_ERROR=2`）/`RESYNC`（`STATUS_RESYNC=1`，`v2.rs:69-71`）按契约路由到**该 key 的隔离 Full 自愈或升 L3**，不无限重发错误 Delta（`v2.rs:8` 协议错误置 `awaiting_full` 等 Full 自愈【代码实证】）。
- **理由与证据**：
  - **绕开 `prepMs` 真正大头**：五元组账本里 `K`（`kernelMs`）只有 9.9/4.2/9.2/2.4ms（纯 `wasmMs` 5.2/2.7/4.45/1.35ms），而 `Lp`（`layoutMs - kernelMs`）高达 47.9/25.9/39.65/22.25ms（其中 `prepMs` 中位 42.6/23.1/35.3/19.05ms，`00` §5.1 已从原始 JSON 复算【代码实证】）。只优化内核求解或继续调 `wasm` 参数对峰值帮助有限；L2 直写 LK2 砍掉的是 `buildRequest`/`buildDeep`/`styleFor` 逐节点对象组装与 `layoutDelta` 内 `opsPrep` 遍历 `entries` 对象拼 op 的开销。
  - **绕开 `metaOf` 先算后查与 `styleFor` 丢字段**：`metaOf` 在引用 WeakMap miss 后仍跑 `prepareStyle`/`computeSig`/`styleCompactKeyOf` 再拼 `contentKey`（`src/layout/text-batch.js:80-94`【代码实证】）；`styleFor` 只拷 84 键丢 `wordSpacing`/`fontStretch`（`src/layout/rust-backend.js:70-98`）。IR L2 直接从 SoA 字段与离线 schema 映射表写 typed `StyleRecord`（90 键索引）和离线/缓存 advance 的 `TextBundle`，零拼键、零 `cssStyleOf` 对象转换。
  - **`SESSIONS` 与 `from_raw_parts` 两条内核硬约束决定隔离与 alloc 规则**：`SESSIONS` 是全局 `thread_local HashMap`（`v2.rs:194`）只增不淘汰（除显式 Full 替换对应 key 或 Reset 外），`tree_key` 一旦混用，IR 自己分配的 NodeId 与旧管线分配的 NodeId 会撞 `high_water` 规则（`v2.rs:7,1770`）导致协议拒绝；而 `from_raw_parts`（`lib.rs:43`）让任何「复用一块输入缓冲连调两次 `kernel_step`」的做法直接变成 Rust double-free UB。这两条不是风格偏好，是内存安全与协议正确性底线。
- **被否替代方案**：
  - **L2 复用基线 `kernel.layoutDelta` / `createWasmKernel` 与 `buildRequest`**：虽然省去手写 LK2 编码器，但仍需先构造 DOM/entries 风格的对象树与 `styleFor` 84 键投影，保留 `opsPrep`、对象分配与旧管线共享 `tree_key` 的冲突风险，达不到 L2 压缩局部布局准备成本的预期。
  - **IR 与旧管线共用一个 `tree_key` 靠「切回来发 Full」同步**：看似 Full 会重建表（`v2.rs:2266-2278`），但 NodeRecord 的 NodeId 映射、`high_water` 继承（`build_session_from_full` 里 `id_to_slot`/`high_water` 逻辑，`v2.rs:1420-1425,1770`）与旧管线 `tree` 内部 `NodeId` 分配器相互独立，交替 Full 极易触发 `<= high_water` 墓碑/未分配拒绝（`v2.rs:7,1420`），而且 Full 比局部 Delta 贵得多。用前缀隔离的 `tree_key` 池物理隔离最干净。
  - **在 Rust 侧加一套新的「IR 专用 tree_key 命名空间 + 内置字符串编码器」重做内核**：违背「锁定基线不 fork、首版不改 Rust wasm」原则；现行 LK2 已经支持 `schema_rev=2` typed `StyleRecord`、90 字段、Delta op 与 `tree_key` 会话，足以承载 L2。
- **可推翻条件**：
  - **协议子集局部调整**：M1 单测与对拍若发现某 LK2 规则在上述理解下无法完成特定操作（例如 `UpsertText` 内容寻址 ID 数量在 30 分钟长跑下触发 Full 压缩频率过高），允许在 `04` 规范中调整 `style_id`/`text_id` 分配策略（如离线为高频动态文本值预分配固定常量 `text_id` 池——只要满足 `Upsert` 同 ID 内容不变与 Full 表覆盖规则），但**不得**违反「同 ID 不改内容、`id > high_water`、每次 `kernel_step` 独立 alloc」三条内核硬约束。
  - **上游接口最小扩展**：若 M1 实测 L2 在满 L2 覆盖下仍被每次 `alloc`+`memcpy` 拷贝（`wasm-kernel.js:4932-4933`）或 LKO2 全量盒快照输出解码主导耗时（用 `kernelMs` 分项 trace 与纯 Node wasm benchmark 双重证明），可按 ADR-002 可推翻条件向 typora 上游提案 borrowed 输入或增量盒输出 ABI，合并后更新 `typora-baseline.json` 锁定指针与 wasm sha256 并记新 ADR；在提案落地前 M1 仍按现行 ABI 评测。
  - **L3 触发边界细化**：若 M2 真游戏双跑发现某类频繁 `firstLine`/容器查询变化在「L2 局部 Full」下的实测耗时与正确率优于「升 L3」，可在 `04`/`05` 调整 L2 Full 与 L3 的路由阈值（带熔断兜底）；这属于参数级路由优化，不推翻 LK2 直写与 `tree_key` 隔离原则。
- **关联**：[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.4/§3.5；[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；ADR-006。

---

## ADR-011：DOM 行为等价 Oracle = 原版 Chrome（同游戏源码双跑），而非 typora shim

- **状态**：已批准。
- **决策**：
  1. audit 的 DOM API 行为、事件语义、几何读回、`getComputedStyle` 结果、焦点/指针/`innerHTML`/`dataset`/`MutationObserver`（如游戏使用）等**等价判定基准（Oracle）是原版 Chrome 运行同一份游戏源码、执行相同交互序列产生的真实输出**。
  2. typora 的 `compat` shim（`tree.js`/`shim.js`）只是可借用的部分基础设施（`UINode` 原型、选择器引擎等），**它的怪癖和 bug 不作为预期行为继承**。audit 在 `bridge/` 内对影响游戏行为的 shim 缺陷做正确性修正（修正目标对齐 Chrome 实测结果）；typora 仓本身的缺陷记录进 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md) 作为参考，本轮不在 typora 仓改代码。
  3. 门禁区分两套对拍，各自明确口径不得互相顶替：
     - **对 Chrome 双跑**（Oracle 判等）：M2 要求 P0 行为对拍 **100% 通过**；像素沿用 `paintMax=0.005`/`blobMax=16`/`inkMax=0.5`/`inkMassMax=0.15` 不放宽、盒容差 **≤0.5px**，AA 残差如实报告；golden 只来自原版 Chrome。
     - **同引擎内部两臂对拍**（IR 新路径 vs audit/typora 旧路径自身，用于隔离内部回归）：停稳 `delta>4=0` / `maxDelta≤2`；L3 回退子树切回旧 v2 路径时，内部对拍只证明「IR 包装没破坏旧路径」，最终仍须对 Chrome 过 P0 与像素门（防止「两个引擎一起错得一模一样」被当等价）。
- **理由与证据**：
  - **shim 存在多处静态可证的非标准行为**（均在基线 `c8b2f04` 打开核对【代码实证】；浏览器动态复现按纪律本阶段未跑，标注「静态审计/代码语义结论」）：

| 接口/位置（`c8b2f04`） | shim 现状【代码实证】 | Chrome 标准行为对照与对游戏的真实影响 |
|---|---|---|
| `innerHTML` getter（`compat/src/ui/tree.js:4460`） | `return this.textContent` | Chrome 返回序列化 HTML 标记。任何依赖 `el.innerHTML` 读回 HTML 的游戏/工具在 shim 下拿到纯文本。HANDOVER `05:15` 也已列为 P2-OBS 读回项 |
| `dataset` Proxy（`tree.js:4307-4328`） | 只有 `get/set/has/ownKeys/getOwnPropertyDescriptor` 陷阱，无 `deleteProperty` | JS 规范下 `delete el.dataset.k` 只删空 target 属性，不写 `attrs`。皇战 `games/clash-royale/src/main.ts:575-576` 用 `setTimeout(() => { delete el.dataset.dragged; }, 70)` 清除拖拽标记，而点击处理 `:518` 靠 `if (el.dataset.dragged === '1') return` 防止拖拽后误触点击；在 shim 下该标记永不消除，会永久屏蔽后续卡牌点击（JS Proxy 规范可直接判定【代码实证】，浏览器端双跑复现列 M0b/M2 验证） |
| `parseFragment` 内联样式与实体（`tree.js:1057,1183`；文本 `:1119-1122`） | `split(';')` 切分 `style` 值；文本节点直接 `source.slice` 不解析 HTML 实体 | Chrome CSSOM 按分号在括号/引号外分隔，`&amp;`/`&#39;` 解码为字符；含 `data:` URL 的样式串在 shim 下被截断 |
| 解析器节点构造（`tree.js:1179,1191,1196`） | `new UINode(tag)` 代替 `document.createElement`，`src` 属性在挂树前即触发 `startImgLoad` | Chrome 走 `HTMLCanvasElement`/`HTMLImageElement` 完整内部状态；`shim.js:794-799` 的 `createElement` 对 `canvas`/`image` 有专用工厂分支，而 `parseFragment` 绕过它，导致经 `innerHTML` 建的 canvas/img 与 `createElement` 建的节点内部初始化路径不一致 |
| `setAttribute` / `src` 同值写（`tree.js:4728-4746,4025-4032`） | 无同值短路，每次标 style+layout 脏并调 `startImgLoad` | Chrome 对 `setAttribute` 同值写通常不触发无意义布局重算；`img.src = 同值` 在 Chrome 会触发现有资源重选逻辑但不应无故重置已 `complete` 状态（`tree.js:4031` 直接重调 `startImgLoad`；基线 #234 的状态管理见 `ARCHITECTURE-AND-VISION.md:248`） |
| `LAYOUT_CLASSES`（`tree.js:2295-2314,872-890`） | 正则抽选择器内所有 `.class` 进全局 Set，`ClassList.add/remove` 命中即 `markDirty('layout')` | Chrome 只按该元素/相关元素实际应用的 computed style 是否改变布局属性决定重排。复合选择器中的非本元素类名也会污染 Set，引起多余 layout |
| 事件与属性访问（静态审计线索，细节见 `08` Part A） | `05`/`08` 记录：捕获阶段/两种 `stop` 语义混同、`pointerType` 恒 `'mouse'`、`pointerId` 恒 1、`inert`/`contextmenu` 未完整实现等 | Chrome 的事件传播（capture→target→bubble、`stopPropagation` 与 `stopImmediatePropagation` 区别、多指 `pointerId`）是游戏拖拽/多点触控的核心语义。若拿 shim 当真值，就会把游戏在 Chrome 下正常的多指操作判成「错」 |

  - **shim 怪癖若被当 Oracle 会产生「系统性假等价」**：例如把 `innerHTML` getter 返回 `textContent` 写进 audit 测试期望值，audit 的测试就会永远保护这个 bug，而在真 Chrome 或未来修好的 typora 面前反而判红。更严重的是，audit 的**回退探测**若把 shim 返回的错误 `_computed` 或 `textContent` 签名当输入，会在游戏正常跑 Chrome 时做出错误的脏级判断。
  - **M2 门本身已明确**：「与原版 Chrome 同游戏源码双跑 P0 行为对拍 100% 通过」（`00` §4）——该口径只有 Oracle = Chrome 才有意义；如果 Oracle 是 shim，同源码双跑比较的就是「shim 新路径 vs shim 旧路径」，查不出 shim 本身相对 Chrome 的偏离。
- **被否替代方案**：
  - **以 typora shim 为行为 Oracle、先保证「与 typora 完全一致」再谈 Chrome**：会把已存在且尚未修的 shim 缺陷锁进 audit 回归门；一旦后续修正 `dataset.deleteProperty` 或 `innerHTML` getter，内部「对 shim 一致」测试全部假红。内部两臂对拍只保留在像素层做内部回归增强门（且只限同引擎 IR vs 旧路径），不用于替代 Chrome 行为 Oracle。
  - **所有 DOM API 都在 `bridge/` 从零重写一套脱离 `UINode` 的 DOM 实现**：工作量与维护面远超 9 款游戏实际用到的窄 API 面，且丢失与 typora L3 回退、布局后端已有的 `UINode` 集成。正确路线是复用 `UINode` 原型/选择器底座 + 按 Chrome 实测修正桥入口语义（ADR-008 工厂 + 钩子 + P0 修正表，范围见 `05`）。
  - **P0 行为对拍靠 agent 目测或只比对最终截图文字**：P0 行为对拍必须是机器断言（DOM 属性/`dataset`/`checked`/`value`/`activeElement`/`getBoundingClientRect` 数值/事件序列记录数组逐元素 deepEqual），并在双跑中由同一套脚本分别驱动 Chrome 原生页与 audit 页，避免两页手工程序不同引入脚本自身误差。
- **可推翻条件**：
  - **基本不可推翻 Oracle 来源**：Oracle 是原版 Chrome 属于用户级硬边界（「以原版 Chrome 真游戏运行结果为等价基准」）。任何 agent 不得以「shim 暂时做不到」为由把 Oracle 改成 shim 或放宽 P0 100% 门。
  - **可修订的仅是「P0 API 清单的范围边界」**：若静态审计或早期测试把某项 9 款游戏源码里根本不调用、也不影响事件/渲染的冷门 API 误列入 P0，允许通过 `05` 的「P0/P1/P2 API 三级表」按**游戏源码静态调用点证据**重新归类（附 `games/<id>/...:行号` 证明该 API 确实无任何游戏调用路径，且不影响浏览器合成/布局副作用），降级到 P2 并记录理由；但凡游戏源码中存在调用点的行为，不得借降级逃避 P0 对拍。某个 shim 偏差若经 Chrome 双跑实测证明 Chrome 实际行为与静态推测不同（例如某属性反射细节），以**实测 Chrome 结果**修正文档描述与桥实现——这恰恰是 ADR-011 的胜利而非推翻。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) H3–H5；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.8；[`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md)；[`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)。

---

## ADR-012：禁止 `prewarm` / `TemplateCache` warm 路线复活；运行期只做按需缓存与离线 IR 预编译

- **状态**：已批准（防回潮红线）。
- **决策**：
  1. **禁止任何形式的启动期/加载期预热水层复活**，包括但不限于：静态 `warm-manifest.json` 拉取与解析、加载幕内 `prewarm` 分片执行、Live Self-Warm（加载幕内对真实 DOM 自采样预热度量/字形/GL program）、以及改名为「IR 预热」「首屏预热游标」但实质是「启动时跑一遍模拟 DOM 遍历/测量/光栅以暖缓存」的机制。audit 包与运行时**不得发出 `warm-manifest` 网络请求**（INV-18）。
  2. **禁止依赖 Rust warm `TemplateCache` 作为组件复用或性能支柱**：不使用 `FLAG_WARM_TEMPLATE`（`0x01`）warm 帧预填 Rust `TemplateCache`（L2 正常帧不带该 flag，见 ADR-010）；不把 `lastTemplateStats.entries > 0`、template hit 率或 `templateWarmed` 数量作为 audit 验收指标或性能承诺依据；不试图重接 `v2TemplateWarmController`。
  3. **明确区分「离线预编译数据装载」与「运行期预热」**（防止把本条误读成否定 audit 自己的 IR）：
     - **允许且鼓励**：离线 Compiler 在开发期算好 IR 二进制（含静态样式字段、选择器闭包、`advance`/`kerning` 字体指纹表、反向索引），运行期**只读 mmap/typed array 视图装载**（零 DOM 采样、零布局遍历、零 canvas `measureText` 批量预热）。这属于**数据文件装载**，与 typora 的 `B1` 拼串查表不同（IR 给的是直接字段偏移与常量表，O(1) 寻址，运行期不拼 `styleCompactKeyOf`），与 prewarm 有本质区别。
     - **允许**：运行期**按需（on-demand）**产生的缓存——首次真实渲染某个字形时光栅入图集并常驻复用、首次遇到非指纹内字符时按 `(fontKeyId, codePoint)` 字级测量并缓存、首次实例化某组件模板槽位时建立槽位数据。按需缓存不为「未来可能用到」的元素提前跑模拟工作。
  4. 微事件/小文本更新指标协议改用**暖态按需多样本**自测协议（见 ADR 关联 `06`），不继承依赖 `prewarm 763/763` 的 B18 门协议。
- **理由与证据**：
  - **整条 prewarm 链已被正式实验与代码删除双重终结**：
    - `prewarm` 层与 `warm-manifest` 已在 PR #249（`c335c73`）从主线**彻底删除**，web/wx 启动零 `warm-manifest` 请求（根 `docs/ARCHITECTURE-AND-VISION.md:267`【代码实证（账本记录）】）；早期 manifest 预热存在跨机字体/视口不匹配与真机 `invalid url` 报错。
    - 替代它的 Live Self-Warm（PR #248）虽 QA 正确性通过，但 `windowValid=true` 正式 n=16 ABBA A/B **负收益**：揭幕净推迟中位 **+54.65ms**（524.6 vs 460.35ms，16 对中 15 对更晚）；撤幕后滚动 400px burst 墙钟比 **1.021（慢 2.10%，胜率 12.5%）**、`stepIntervalDtP95Ms` 比 **1.03501（慢 3.50%）**、`>25ms` 长步合计 **14 vs 0**、`lastFrame` 补 layout 次数 `dLayouts` **16/16 对恒为 1（关臂恒 0）**；静置 4 tick 后两臂 **`pixelDiff` 16/16 对精确恒等于 26,160 像素**（约 390×844 的 7.95%，证明预灌缓存与按需路径产物不等价而非随机噪声）（`.team/work/perf/ab-live-self-warm-775fd09.md` 与 `HANDOVER-2026-12-24/02:23-41`【代码实证（报告原文）】）。
    - 根因是结构性的：预算分片只限制单帧卡死、**不减少总工作量**；DFS 前 56 条样本暖的不是滚动真正进入视野的项；预灌 `advances` 与图集改变了共享缓存状态与正式按需路径不等价。
  - **Rust `TemplateCache` warm 路线在基线 `c8b2f04` 已是死接线 + 逻辑死锁**（以下全部为基线逐行核实【代码实证】）：
    1. `createV2TemplateWarmController` 定义于 `src/page/boot.js:405`，但在 `src/`、`compat/`、`tools/` 全范围检索**只有定义处这 1 处，没有任何调用点**（本任务实跑 `rg` 核实）。
    2. 运行引用 `v2TemplateWarmController` 在 `src/page/boot.js:1456` 声明为 `let v2TemplateWarmController = null;` 后**从未被赋予非 null 值**（其余两处引用仅为 `:2173` 的 `?.cancelPendingTemplateWarm?.("resize")` 和 `:2390` 的 `?.dispose(...)` 可选链调用）。
    3. `warmTemplateFrame`（发送 `FRAME_WARM_TEMPLATE` 的函数，`src/layout/wasm-kernel.js:6523`、flags 在 `:6536`）只被 warm 游标内部的 `runWarmFrame` 调用（`boot.js:555-556`），随后 `:563` 立即 `resetWarmTree` 重置该 warm key。正常 `layout`/`layoutDelta` 不设 `FRAME_WARM_TEMPLATE`（grep 全 `wasm-kernel.js`，`FRAME_WARM_TEMPLATE` 仅 `:43` 常量、`:4910` 判断、`:6536` warmTemplateFrame 和 `:6565` resetWarmTree 出现）。
    4. 内核模板缓存写入规则写在文件头：`layout-kernel/src/v2_template.rs:6`「**warm 帧（FLAG_WARM_TEMPLATE）只写不查；live 帧只查不写**；disable（FLAG_DISABLE_TEMPLATE）不查不写」。没有 warm 帧 → 缓存永不写入新模板 → 只查的 live 帧自然无模板可命中。
    5. 即便有 warm 帧，模板准入也拒收脱流（`position:absolute/fixed` → `Err(TemplateUnusable)`，`v2_template.rs:631-636`、`:725-730`）和 grid 子树（`subtree_is_grid` `:596`、`:637`、`:731`）；模板 key 混入 `text` 文本内容字节（`:372` 参数、`:382` `quick_mix_bytes(hash, text.as_bytes())`）和 `viewport_gen`（`:279`、`:825,866`）——把文本内容绑进模板键意味着动态文本一变模板键就变，把视口代次绑进键意味着 resize 即失效。而皇战卡组卡片文本各不相同，HUD 文本每轮变化，天然命中困难。
    6. **连带 DeckOps8 纯文本快路径恒不触发**：`src/layout/wasm-kernel.js:5379` 注释定义 DeckOps8 为「`layoutDeltaV2` 内 1-upsert 纯文本事件 JS 内核路径快路径」；其准入函数 `eventFastPathTemplateReady()`（`:5381-5399`）除开关检查外最后返回 **`lastTemplateStats.entries > 0`**（`:5398`），而 `lastTemplateStats` 初始化为 `{ hits: 0, misses: 0, entries: 0, bytes: 0 }`（`:3829`），只在 `recordTemplateStats` 中按返回 stats 更新（`:3838-3841`）；快路径入口 `:5500` `if (!eventFastPathTemplateReady()) return null;` 在 `entries` 为 0 时直接返回 `null` 走慢速通用路径。【代码实证（静态调用链闭合）；实际运行 `entries` 恒 0 的动态计数属未跑浏览器的验证项，标【未证实待验】但代码链路只存在无 warm 写入这一事实已静态闭合】
  - **B1 预烘键表与旧键缓存同样已证伪删除**：PREBAKE-1 B1/B1b 在 `ec200e9`（PR #252）整体删除（`docs/ARCHITECTURE-AND-VISION.md:271`【代码实证（账本）】）；CCC 快照缓存冷命中低导致冷首切回退 11.22%（`f4795a1`，账本 `:82`）。这些都是「运行期再聪明地查缓存也不如一开始就不产生查键与预热工作」的证据。
- **被否替代方案**：
  - **重新实现轻量版 `warm-manifest`（只列首屏 20 个组件）**：只要它是在启动时执行模拟 DOM 遍历/测量/光栅来暖共享缓存，就要付额外工作且改变缓存状态——Live Self-Warm 已用逐像素恒差 26,160 像素证明「预灌状态 ≠ 按需状态」。离线 IR 直接把组件静态数据编译进只读文件，根本不需要运行时模拟。
  - **修复 `v2TemplateWarmController` 接线让它在空闲帧后台 warm Rust `TemplateCache`**：需要新增触发代码、修复 DeckOps8 前提，且模板 key 绑 `text`+`viewport_gen`、拒 grid/脱流的结构限制仍在；收益上限远低于直接用 IR `TextSlot` 字段直写跳过布局。属于把已沉没死代码当资产抢救。
  - **用 `requestIdleCallback` 在菜单空闲时预构建隐藏界面 DOM/实例备用**：空闲预建 DOM 也会提前触发样式失效/observer/图片请求与内存驻留，在切屏瞬间插入时照样 `appendChild` 标脏；而 audit 的离线 IR 模板实例化本身设计目标就是冷挂载 ≤20ms（M1 硬门），不需要靠提前在后台偷跑来达标。
- **可推翻条件**：
  - **默认永禁、极高举证门槛**：启动预热水层（manifest prewarm / Live Self-Warm 同类）只有在同时满足 `HANDOVER-2026-12-24/02:41` 立下的三条前置硬门槛、且经用户本人明确同意后，才可作为**独立实验分支**提案（默认仍不采用）：
    1. **逐像素一致先证**：先用非计时像素门证明预灌后的度量/字形/图集状态与纯按需路径在**同场景逐像素完全一致**（消除 Live Self-Warm 那种恒 26,160 像素确定性差），内部差必须为 0，不能靠 `inkMass=0.15` 容差蒙混；
    2. **只暖首帧确需极小集合**：证明所暖集合是首帧/揭幕立即可见且无法由离线 IR 数据直接提供的极小集合（不包含滚动后才进入视野的项、不含非首屏模板），并用 trace 证明进入游戏后真实命中这些预热项；
    3. **干净窗揭幕总墙钟净减少**：在 `windowValid=true`、严格排空持锁、ABBA 交错配对下，证明 loading 揭幕墙钟（`loadingRemovedAt`）**配对中位净减少**（不是持平或变慢），且揭幕后的 burst `dtP95`、`>25ms` 长步数、`dLayouts` 均不劣化。三项缺一不可，缺任一立即按止损关闭分支。
  - **离线 IR 数据格式扩展不在禁止之列**：随着 M1 实证，若离线 IR 里增加新的只读查找表（如更完整的离线 advance 表、状态组合表），属于「离线数据预计算」的自然演进，不受本条「禁运行期 prewarm」限制——前提是运行期读取仍是零 DOM 遍历/零模拟测量的纯数据装载（可用 INV-18 与冷启动 `measureText` 计数验证区分）。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §5.4/§6；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.5/§3.6；[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；[`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)。

---

## 附：ADR-001 ～ ADR-012 速查表

| ADR | 决策一句话 | 核心依据锚点 | 最关键可推翻信号 |
|---|---|---|---|
| ADR-001 | 私有 `Fzcpp/audit` + PolyForm Noncommercial 1.0.0 + Tower 本地普通目录跟踪 + Chief 镜像独立历史 | `typora-wt-audit/LICENSE:1`、`c8d1260`；私有非商业边界 | 用户指定改托管拓扑（许可证与私有性变更权属用户） |
| ADR-002 | `typora-baseline.json` 锁 `c8b2f04` + `wasm` sha256；四级路径解析；adapter 只读引用不 fork | 基线 commit/wasm 实测；`--git-common-dir` 在 worktree 实跑验证 | M1 证明纯外部 ABI 受限于 alloc 拷贝/LKO2 输出且上游最小接口 PR 落地后升锁定指针 |
| ADR-003 | 不绑根仓 gitlink、不进 `main`、不改 `.gitmodules`/`.gitignore`/workflow | `.github/workflows/deploy.yml:3-6` 仅 `main` push 与手动触发；根 `.gitignore` 未忽略 `audit/` | 仅用户点名发布节点才可推翻 |
| ADR-004 | 系统字体指纹优先 + 离线 advance/kerning 表 + 启动抽样校验，不默认捆绑字体 | 4 款 M0a 游戏 `@font-face` 为 0 且均为系统字体栈（`game.css:30-32` 等）；`measure.js:664` canvas 度量 | 抽样误命中导致 advance 超 0.5px / `paint` 超门 → 改全量校验或缩小预烘适用范围 |
| ADR-005 | 模板主键用源码创建点 ID（+静态变体 ID），不用 tag 骨架；M0a ≥60% / <50% / 50–60% 三门 | `games/clash-royale/src/main.ts:343-450`（同 span 异构与条件分支）；B4 setter 0.82–1.0×；Auto-Prefab 15.8% | M0a 复核 `p < 50%` 自动收缩轻量路线（已内建为门） |
| ADR-006 | 弃通用 FBO 段缓存主路径，用保留实例批 + 三个离屏 pass 岛 | `scene.js:4514-4519` 引用命中；`buildRun` 99.5% 在 `drawItems`；B5a/#279 A/B 负收益 | M1 特定岛瓶颈经 `windowValid=true` 证明，仅允许岛内部参数缓存增强 |
| ADR-007 | 参数化矢量实例化（≤13 vec4 + 参数纹理 `texelFetch`），不做预烘位图精灵主路径 | `cardElement` 动态类/变量变化实证；`glyphs.js:525` 颜色键与 `renderer.js:2854-2909` 同色 tint 限制 | 特定超复杂静态元素矢量片元成本实锤过高，经像素门过才进白名单精灵 |
| ADR-008 | 真 `UINode` 懒实例化 `Object.create(UINode.prototype)` 直字段工厂（完整字段+特殊标签初始化） | `shim.js:501` 无 `.style` 读 root；`tree.js:3984-4017,3992` 字段清单；B4 setter 0.82–1.0× | 池化复用引发跨组件旧引用污染时改按生命周期新建身份（不退回假外壳/setter 克隆） |
| ADR-009 | M1 硬件 MSAA stencil + 内容 intern 数值 `clipSetId`；片元 SDF 后期默认 off | `renderer.js:4468` 引用快路径 vs `scene.js:1473`/`renderer.js:4614-4618` 新数组 | M1 证明 stencil 模板切换使 draw 超门且调度优化无解，经双 DPR 像素门再评 SDF |
| ADR-010 | L2 直写 LK2 `kernel_step`（90 键 typed、真实 TextBundle、5B LEB128 槽）+ 有界隔离 `tree_key` 池 + 每次新 alloc | `v2.rs:480-489`（LEB128）、`:2081-2102`（同 ID 不同内容报错）、`lib.rs:43`（`from_raw_parts`）、`v2.rs:194`（无淘汰） | 现行 ABI 实测瓶颈在拷贝/全量输出解码且有上游 PR 落地时升基线 ABI |
| ADR-011 | DOM 行为 Oracle = 原版 Chrome 同源码双跑，不是 typora shim | `tree.js:4460`（getter 返 `textContent`）、`:4307-4328`（无 `deleteProperty` vs `main.ts:575-576`） | Oracle 不可由 agent 推翻；仅 P0/P1/P2 API 归类可按游戏无调用证据调整 |
| ADR-012 | 禁 prewarm / Live Self-Warm / manifest 复活；弃用死接线 Rust warm `TemplateCache` 支柱；离线 IR 数据装载不算 prewarm | LSW 揭幕 +54.65ms、恒 26,160px 差；`boot.js:405`（0 调用）与 `:1456`（恒 null）；`v2_template.rs:6`（live 只查不写）；`wasm-kernel.js:5398` | 须同时满足逐像素一致 + 只暖极小首帧集 + 干净窗揭幕总墙钟净减少三硬门并经用户批准才允许实验提案 |
