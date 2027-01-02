# DECISIONS · 架构决策记录（ADR-001 ～ ADR-034）

> 本文逐条记录 audit 已拍板的 25 项架构与工程决策、证据与理由、被否决的替代方案以及**可推翻条件**。其中 ADR-001～012 为立项阶段冻结决策（**保留原文不改写**，后续 ADR 对其局部条款的正式取代以「后续修订」交叉注记与新 ADR 为准；个别立项期标注【未证实待验】的状态——如 `Fzcpp/audit` 远端仓是否已建、M0a 扫描器是否已创建、M0b 运行时采样与批原型是否已实测——现已落地，最新事实以 ADR-013～ADR-025 及 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) 为准），ADR-013～020 记录 M0a/M0b/批原型实测与多仓协作阶段的新增拍板，ADR-021 记录 MS1 阶段用户拍板的 Rust 核心收归 audit 自有 crate 决策，ADR-022 记录 MS1 收口阶段用户拍板的 audit 开源发布（GitHub 公开仓）、许可证对齐主仓与 `audit-lab` 接入总站决策，ADR-023 记录用户在 MS1 停点完成后明确授予的**持续自治高并行推进授权**（取代方案 A 的「MS1 后全部 Agent 停机等待审核」暂停条款），ADR-024 记录 M2 正式门四个开放问题的主管裁决，**ADR-025** 记录用户 2026-12-26 对最终目标改用微信小游戏合集、boot 阶段引擎级零模板内核编译预热与冷挂载 ≤20ms 门统计量的修订拍板（含对 M259 inert/placeholder 预热禁令与 `06` §2.4.2 正式门环境定位的定向修订）。状态除特别说明外均为「已批准」。决策在 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) 的硬边界内生效；关联机制规范在 [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) 与 `02`～`08` 专题文档，当前进展、工程手册与证据台账见 `09`～`11`（精确文件名见 [`../README.md`](../README.md) 导航表）。

**通用规则**：

- **引用基线**：所有 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 均相对 typora 仓根、锁定基线 commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha **`c8b2f04`**，已在 `typora-wt-audit` 逐行核对）；游戏代码写作 `games/<id>/...:行号`。证据标签沿用【代码实证】【估算/推断】【未证实待验】（定义见 `00` §0）。
- **可推翻条件的效力**：任何 ADR 只有满足其「可推翻条件」中列出的**可观测证据门槛**，并经新 ADR（或修订 ADR 的状态栏 + 完整 A/B/像素证据链接）正式记录后才能推翻；**禁止**在无新证据时以「换个参数再试试」「感觉这次会快」为由重开已止损路线。涉及不可让渡硬边界（H1 游戏只读、H2 画质/DPR、H3 原版 Chrome golden、H4 `inkMassMax=0.15` 与像素/盒门、H5 证据分层、H7 PolyForm Noncommercial 许可与公开发布纪律、H8 根仓 CI/gitlink 与发布边界——其中 H7 私有表述与 H8 `audit-lab` 条款已由 ADR-022 按用户拍板修订）的推翻权只属于用户本人或用户明确授权的发布决策，agent 之间不得投票放宽。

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
> 后续修订：ADR-022 已由用户拍板将 Fzcpp/audit（及 Fzcpp/audit-lab）转为 GitHub 公开开源仓并接入总站 audit-lab 看板；本 ADR 的独立仓边界、PolyForm Noncommercial 1.0.0 许可与 Tower 合并镜像发布纪律继续有效。
> 后续修订：ADR-027（2026-12-29，用户拍板）正式取代本条第 2、4 项及「镜像发布流」中「`tower-base-20261224` 普通目录跟踪 + `lowpoly-game/audit` 内嵌 `.git` + Chief 子树导出脚本镜像」拓扑：日常开发与 PR 合入直接发生在 `Fzcpp/audit` 独立仓，`lowpoly-game/audit` 恢复标准 submodule gitlink（外层 `main` 早已登记），仅发布节点由 Chief bump gitlink。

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
> 后续修订：ADR-021 已由用户拍板将布局 Rust 核心移植进 audit 自有 crate，外部基线改为只读对拍参照；本 ADR 其余关于不修改外部基线仓库的约束继续有效。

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
> 后续修订：ADR-027（2026-12-29，用户拍板）取代本条第 1、2 项中「`tower-base` 普通目录跟踪 `audit/`、严禁 `audit` gitlink、`lowpoly-game/audit` 内嵌独立 `.git`」的约定：`Fzcpp/audit` 独立仓直作开发主干，`lowpoly-game` `main` 中的 `audit` 作为标准 submodule gitlink 保留并由 Chief 在明确发布节点 bump（日常开发仍不触发 Pages CI）。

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
  - **包体与许可证**：CJK 字体动辄数 MB 到十几 MB；微信主包硬限与总量限制（`07`）不允许默认塞大字体进主包，很多商业/系统中文字体（如 Microsoft YaHei、Bahnschrift）根本**没有权利**作为文件重新分发捆绑进仓库（无论私有或公开仓，H7 版权边界与字体不入库纪律均适用）。系统字体由操作系统合法提供，零包体成本。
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
> 后续修订（ADR-021）：ADR-021 已将运行期布局内核收归 audit 自有 crate（`audit/crates/audit-layout-kernel` + `kernel/session.mjs`），以持久共享缓冲 + `style_id` 样式池 + SoA `Float32Array` 直写取代本 ADR 第 1/4 条所述「外部 `layout_kernel.wasm` 的 LK2/LKO2 字节协议 + 每次 `alloc` 拷贝」主路径；本 ADR 的 L2 局部增量路由、样式先注册后引用、纯绘制字段（`opacity`/`visibility`/`zIndex`）不进内核样式 Upsert 等思想在自有 ABI 中继续保留（会话改由 `u32 session_id` 标识并可 `audit_session_free` 显式释放）。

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
- **后续修订注记（ADR-025，2026-12-26）**：用户拍板允许 boot 阶段**引擎级、零模板数据的内核编译预热**——只触发 kernel 函数的 Liftoff 编译、不接触任何模板/IR/被测数据，耗时单列 `bootPrewarmMs` 分项且不计入每款分包游戏首次挂载的冷挂载 ≤20ms 门（细则见 `06` §2.4.3）。本条禁止的 manifest prewarm / Live Self-Warm / 模板与组件级预热 / `TemplateCache` warm 路线全部维持不变；ADR-025 仅新增这一引擎初始化例外，不涉及任何模板或被测数据，也不放宽任何数值门。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §5.4/§6；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §3.5/§3.6；[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；[`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)。

---

## ADR-013：M0b 真机原版 Chrome DOM 运行时采样验证模板覆盖与 L1/L2 优先级

- **状态**：已批准（M19 探针与报告已合入；作为 M0a 静态扫描的运行时交叉验证与后续 L1/L2 路由优先级输入）。
- **决策**：
  1. **保留并在里程碑中正式化「原版 Chrome 运行时 DOM 写入采样」这一独立证据层**：用注入式探针（`tools/m0b/lib/probe-inject.mjs`）在**不修改游戏源码**的原版游戏页面上包装 `innerHTML`、`createElement`、`textContent`、`classList`、`style.setProperty`、`setAttribute` 等写入入口，按真实用户交互脚本驱动页面，产出 `reports/m0b/` 报告。它回答「运行时实际写了什么、模板形态命中多少、哪些写入是同值重复写」，**不回答帧耗时多少**。
  2. **模板命中统计强制双分母报告**：`innerHTML` 中的空串清空与纯文本写入不能解析为元素树，必须单列「不可解析写入」计数与占比；模板匹配率同时报告「占全部 `innerHTML` 写入」与「占可解析写入 / 可解析元素节点权重」两种口径，禁止只挑分母最大的或分母最小的数字宣传。
  3. **`componentExtension` 作为组件 IR 的一等覆盖形态处理**：条件插值产生的同级元素 insertions 与列表展开（如 `detail-stat`）属于组件变体/列表槽（repeater/`variantId`）表达能力范围，不应误判为「模板未命中」；真正未命中（`unmatched`）单独计数。
  4. **L1/L2 优化优先级同时看「写入次数占比」与「实际变化次数占比」**：同值短路（写前比较，值未变则跳过标脏与提交）作为 L1/L2 公共前置能力优先落地；探针的 `innerHTML` changed 只是「与上次写入字符串比较」的近似，后续正式收益核算必须用 DOM 子树实际变化与干净窗计时校准。
- **理由与证据**（均来自已落盘 `reports/m0b/runtime-clash-royale.json`、`runtime-boxhead.json`、`M0B-RUNTIME-REPORT.md`【代码实证（报告实测）】）：
  - **交互可行性已实证**：环境为 Chrome **159.0.8154.113**、390×844、DPR=1、硬件 GPU ANGLE AMD Radeon D3D11。`clash-royale` **18/18 步骤全 PASS**（真进卡组、滚动 0→420→1549→0、hover 骷髅兵 8 项详情、移出 8→7/加回 7→8、筛选法术 3/全部 22、预设、进战斗、稳态 10.035s timer 3:00→2:50 圣水 5→8、暂停恢复返回标题），`pageErrors=0`、`consoleErrors=0`；`boxhead` **15/15 步骤全 PASS**（帮助/设置/排行榜、大厅 18 地图、3D HUD、10.043s 内 `pointerTicks=64`、00:00→00:10、zombies 0→10 但 score 0→0 未击杀、暂停退出返回标题），`pageerror=0`，2 条 console error 均为本地静态服务 `favicon.ico` 404。证明注入探针不改变游戏主流程可玩性，且澄清了 boxhead 采样段「有 pointer 推进但 score 未变」的真实状态，避免后续把该段误当「击杀计分场景」。
  - **组件模板覆盖在运行时同样成立**：clash 364 次 `innerHTML` 写入中 35 次为空串清空（9.62%），可解析 329 次（元素节点权重 1901）：`exactComponent` 114 次（31.32%）/228 节点（11.99%）、`componentExtension` 213 次（58.52%）/1649 节点（86.74%，其中 200 次条件插值 insertions、13 次 detail-stat 展开）、`tagExtension` 2 次（0.55%，`setCrowns` SVG）；**`componentMatched` 合计 327 次（89.84%）/1877 节点（98.74%）**，`anyTemplateMatched` 覆盖 **100% 节点权重**，`unmatched=0`。boxhead 134 次写入中 80 次为空串/纯文本（59.70% 不可解析为子元素树），可解析 54 次（节点权重 160）中 `componentMatched` **54/54（可解析口径 100%）**、占总写入 **40.30%**。这补足了 ADR-005「源码创建点主键」在运行时真实 DOM 形态上的证据，同时暴露了「条件插值多出同级元素」必须靠变体/列表槽精确建模（与 ADR-005 的 `variantId` 设计一致）。
  - **同值短路红利实测巨大**：clash 全程 `innerHTML` 364/328（35 次空串清空）、`textContent` **3140/67**（unchanged 3073）、`classList` **6699/126**、`style.setProperty` **7309/650**（其中 `--p` **7230/571**）；稳态 10s 约 502 帧内 `--p` 写 5020 次仅 505 次变化、`textContent` 写 2008 次仅 13 次变化、`classList.toggle` 写 **4518 次 0 变化**。boxhead 全程 `innerHTML` 134/130（textOnly 70、emptyClear 10）、`textContent` 58/38、`setAttribute` 60/58。
  - **L1/L2 路由分布因游戏而异**【估算/推断】：clash 总包装写入 18416 / 变化 2053 中 L1 10449（56.74%）/717（34.92%）、L2 7965（43.25%）/1334（64.98%）、L3 2（0.01%）；boxhead 738/646 中 L1 69（9.35%）/43（6.66%）、L2 655（88.75%）/589（91.18%）、L3 14（1.90%）。clash 更受益于 `--p`/样式变量同值短路 + L1 直写，boxhead 的 DOM 包装写入更集中在 L2——支持 `01`/`05` 按脏级分流而非一刀切。
  - **与 M0a 静态结果互补而非矛盾**：M0a 静态扫描（`reports/m0a/`）47 个 `innerHTML` 赋值点 = 21 空串 + 25 静态还原 + 1 非字面量，45 个源码模板片段含 14 个循环子模板，最保守权重 Top-10 58.82% / Top-20 76.47% / Top-50 100%，静态判定 4 款均支持继续组件 IR；M0b 从运行时实际写入侧解释了「空串/纯文本不可解析」与「条件插值扩展」两块结构，二者口径不同但方向一致。
- **被否替代方案**：
  - **只做静态 AST 扫描、不做运行时采样**：静态无法区分循环插值在运行期多出多少同级节点、无法发现 `--p`/`classList.toggle` 的海量同值空转写，也无法验证探针与真实交互脚本在 Chrome 下的功能等价。
  - **用 typora shim 代替原版 Chrome 跑 M0b 采样**：违反 ADR-011（shim 的 `classList`/`LAYOUT_CLASSES` 与 `innerHTML` 行为本身偏离 Chrome），测出的写入与脏级会被 shim 怪癖污染。
  - **把 M0b 采样窗直接当 M0b 性能基线**：M19 探针本身有包装开销、也未满足 `chrome.lock` 严格排空计时协议；`c8b2f04` 干净窗四块切屏基线必须由专门的 M34 任务重测。
- **可推翻条件**：
  - 若后续 M23/M34 正式 harness 在 `windowValid=true` 干净窗重测时发现探针包装本身显著改变了写入时序或合并行为（例如同值短路在去掉探针后实际触发率偏差 >10 个百分点，或 `innerHTML` 计数因批处理合并大幅偏离），则修订同值短路收益估算，但不改变「以 Chrome 原版行为为 Oracle」（ADR-011）与「双分母报告」规则。
  - 若 M1/M2 实测发现 `componentExtension` 中某类条件插入在 IR 变体展开后导致 `variantId` 组合爆炸、离线 IR 体积超包体预算或冷挂载超过 20ms，允许把该类高频条件插入降级为局部 keyed reconcile（M24 方向）而保留外层 `componentMatched`，但须在 `02`/`05` 明确记录降级模板范围。
- **关联**：[`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md)；[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)；ADR-005、ADR-011；`reports/m0b/`、`reports/m0a/`。

---

## ADR-014：矢量实例批直绘 + 参数纹理取代 FBO 段缓存主路径（M21 验证 draw 低但像素尖刺留门）

- **状态**：已批准方向（与 ADR-006/007/009 配套；本条记录 M21 原型实证结论与未过门项的硬性留门处理）。
- **决策**：
  1. 继续以 **ADR-006/007 的「参数化矢量实例批直绘 + 参数数据纹理 `texelFetch` + 固定槽实例缓冲按脏 `bufferSubData` + 数值 `clipSetId` 硬件 stencil」作为取代通用 FBO 段缓存的主路径**，不因 M21 的局部像素尖刺而退回 `runCache` FBO 段缓存或全屏预烘位图精灵。
  2. M21 原型确立的工程结构作为 M1 渲染集成的基线骨架：固定实例槽 `VecInstance` stride **208B**（13 个声明 vec4 attribute + `a_pos`，location 0..13，预留未用 vec4 允许被驱动优化掉）+ **顺序索引/顺序发射顺序 IB** + **RGBA32F 参数纹理**（初始化一次 `texImage2D`，运行期默认不改纹理、靠实例 `paramRow` 索引）+ 按内容 intern 的数值 `clipSetId` 邻接分段。
  3. **像素尖刺作为阻断 M1 渲染验收的未关闭门保留**：M1 渲染主路径只有同时满足 ① 对 Chrome golden 像素门（`paintMax=0.005`/`blobMax=16`/`inkMax=0.5`/`inkMassMax=0.15`、盒 ≤0.5px，DPR 1/2 双测）和 ② IR vs Old 同引擎两臂停稳 `delta>4=0` / `maxDelta≤2` 后才算过门。当前 M21 夹具的 `maxDelta=186`（DPR1）/ `166`（DPR2）与 `delta>4` 非零像素**明确判定为未达标**，禁止用「比例只有 0.0185%」「主体接近」放行。
  4. 同槽更新 JS 计时必须区分「含 instrumentation 的原型均摊耗时」与「无插桩纯 L1 批处理计时」；正式 M1 ≤0.05ms 门按 `06` 冻结的标定批处理协议在无插桩路径上测量。
- **理由与证据**（来自 `reports/m1/BATCH-PROTOTYPE-REPORT.md`、`reports/m1/batch-prototype.json`【代码实证（报告实测）】）：
  - **draw 与上传侧结构性收益已被原型实证**：在 390×844、Chrome 159 headless、AMD Radeon D3D11、32 个内容实例槽（加 2 个 stencil 模板实例共 34×208B=7072B 缓冲）+ 32×8 RGBA32F 参数纹理 + 3 个 `clipSetId` 段（26/3/3）的夹具下：每帧 **GL draw calls = 6**（数据 `drawArraysInstanced` 3 次 + stencil 模板 draw 3 次，原型目标 ≤10 达成）；`useProgram` **1** 次，每帧 `bindFramebuffer` / uniform 调用 **0 / 0**；运行期参数纹理 `texSubImage2D` **0** 次；稳态无脏 `bufferSubData` **0 次 / 0B**；单帧「选中卡 1→2 + progress 0.62→0.78」更新只发 **7 次 `bufferSubData` / 112B**（7 个 16B 脏 vec4 合并区间），对比整缓冲 7072B 减少约 98.4% 上传字节。这直接验证了 ADR-006「不走 `buildRun` 整段重光栅」与 ADR-007「参数放实例/纹理而非 uniform」的方向。
  - **像素尖刺是真实存在的小面积高对比偏差**：对拍结果 `maxDelta>4` 像素比例 DPR1 **0.0185%（61px）** / DPR2 **0.0066%（87px）**，但 **maxDelta 达 186（DPR1）/166（DPR2）**、blobs 21/5、最大连通块 **17px（DPR1）/35px（DPR2）**、`diffAny` 18.16%/17.90%。小面积 + 极高 `maxDelta` 是典型的局部边缘/参数细节错位特征（候选排查方向：渐变 stop 插值与圆角 AA 覆盖公式、选中态 halo/indicator 细节、stencil 模板光栅化边缘覆盖），不是全局色偏，适合定点修复，但**未修复前绝不能宣称像素等价**。
  - **L1 耗时口径必须诚实**：同槽更新 K=200 均摊 JS 为 **0.1060ms（DPR1，write 0.0515 + submit 0.0545）** / **0.1150ms（DPR2，write 0.0530 + submit 0.0620）**，测试代码中包含 GL 包装计数与每次更新多次 `performance.now()` 采样；它证明「每次只提交 7 次 112B 小上传」的成本在亚毫秒量级，但**既非无插桩纯 L1 耗时，也高于 M1 单槽 ≤0.05ms 硬门**。
- **被否替代方案**：
  - **因为像素尖刺未消就回退 FBO `runCache` 段缓存**：ADR-006 已用 R-IMG-1/B5a/#279 正式 A/B 证明 FBO 段缓存命中率 95–97.9% 仍解决不了冷切 `Lp`/`buildRun` 重画峰值，退回属于逆证据方向。正确做法是定点修矢量/stencil 像素偏差。
  - **把 M21 draw=6 直接写成「M1 draw 门已达标」**：M21 是 32 实例合成夹具，未包含真游戏 3D Three canvas、文字批 B、实时 backdrop 岛与图片纹理；M1 draw 门（对战 ≤40/≤120 等，见 `00`/`06`）必须在 `mountIR` 真组件与游戏场景上测真实 GL 计数。
  - **把 0.1060ms 四舍五入或去插桩估算后写成「0.05ms 内达标」**：属于篡改口径。去插桩后的真实耗时必须实测，达标前统一写「未达标/待测」。
- **可推翻条件**：
  - 若后续专项排查证明 M21 尖刺根因是**硬件 MSAA stencil 圆角模板与解析矢量 AA 在几何上不可调和**（例如在 ADR-009 允许的调度优化穷尽后，DPR1/2 均无法达到 `delta>4=0` 或 Chrome 像素门，而切换片元 SDF 裁剪或局部形状绘制能过像素门且 draw 不超上限），可按 ADR-009 可推翻条件对新裁剪/边缘方案做单变量像素验证并记新 ADR；不因此恢复通用段缓存。
  - 若 `texelFetch` 参数纹理在低端目标驱动实测导致片元瓶颈，按 ADR-007 可推翻条件调整 attribute/纹理分工。
- **关联**：[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)；[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)；ADR-006、ADR-007、ADR-009；`reports/m1/`。
> 后续实测更新（M47，详见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) 像素门章节）：M47（`reports/pixel-gates/pixel-gates-results.json`）在腾讯云 Chromium 140 上用真实基线 `renderer.js` 作 `oldPipeline` 臂实测证明：M21 历史 `maxDelta=186/166` 属「未涂白跨引擎原始像素差」，在基线 `oldPipeline` 对 Chrome 自身对拍中也达 `215/215`（4×MSAA stencil 二值硬切 vs Skia 连续圆角 AA），并非官方 `vsChrome` 判据；按官方 `render-golden.mjs` 口径，对齐基线 stencil/SDF CSS px 公式与 alpha 量化后的 `irAlignedTemplate` 在 DPR1/DPR2（base 与 updated）下官方 `vsChrome`（`paint=0/blob=0/maxBoxDelta=0`）与内部 `irVsOld`（`delta>4=0/maxDelta=0/diffPixels=0`）全部 PASS 且 draw=6 不变。注意 M47 是无文本合成夹具（`ink`/`inkMass` 为 `notApplicable`）、非正式 `mountIR` 全管线 `windowValid=true` 验收，因此 **M1 整体硬门仍未判 Go**（冷挂载、GL 四档、滚动 backdrop `drawMs`、文本 `ink`/`inkMass` 与正式窗仍待验）。

---

## ADR-015：全链路 LF 规范字节与 `.gitattributes`

- **状态**：已批准（`audit-lab/.gitattributes` 已落地；`audit` 仓 `.gitattributes` 与测试规范化补强由 M39 评审推进，规则本身即刻生效）。
- **决策**：
  1. **仓库级强制 LF 检出**：`audit` 与 `audit-lab` 两个独立仓均通过 `.gitattributes` 声明 `* text=auto eol=lf`（二进制文件如 `*.png` 显式标 `binary`），保证 Windows（`core.autocrlf=true` 环境）、macOS 与 Linux 检出的文本文件 blob 与工作区换行一致。
  2. **代码与测试侧双重规范化（不单独依赖 `.gitattributes`）**：所有读取报告 JSON/Markdown、采集 raw 快照、计算 sha256 或做跨平台字符串比较的工具与测试，在解析或哈希前统一执行 LF 规范化 `text.replace(/\r\n?/g, '\n')`。测试夹具字符串比较不得写死 `\r\n` 或依赖 `os.EOL`。
  3. **跨机器/跨仓字节同步同样先规范化 LF 再比哈希**：从 Tower 基线 `tower-base-20261224` 镜像到内层 `Fzcpp/audit` / `Fzcpp/audit-lab` 工作树、或打包传输到 Linux 执行机时，以 LF 规范字节为准做逐文件一致性核对，避免「内容一字不差但 sha256 不同」的假漂移。
- **理由与证据**：
  - **Windows `core.autocrlf=true` 是已复现的真实干扰源**：在本机 Windows 检出环境下，未固定 `eol=lf` 的文本文件会被 Git 在 checkout 时写成 CRLF，导致同一份源码在 Windows 工作区读出 `\r\n`、在 Linux（腾讯云 Ubuntu）工作区读出 `\n`；任何直接比较原始字符串、按行号/行尾切片或对工作区文件算 sha256 的测试/工具都会跨平台翻车【代码实证（跨平台测试差异实证）】。
  - **测试断言已出现平台相关差异并推进修复**：M0 扫描器路径/文本测试曾需要专门的跨平台断言修正（`audit` 提交 `60cd000 test(audit): make m0 parseArgs out path assertion cross-platform`【代码实证（git log）】）；`audit-lab/.gitattributes` 已配置 `* text=auto eol=lf` 与 `*.png binary`【代码实证（`audit-lab/.gitattributes` 实读）】；`audit` 侧 `.gitattributes` 与 LF 测试修复由并行 M39 负责（评审中，合并前本仓 `audit/.gitattributes` 可能尚未落盘，故代码内规范化不可省）。
  - **看板 `data/report.json` 要求跨平台逐字节可复现**：`audit-lab/tools/refresh.mjs` 收集 `../audit/reports/**` 生成 `data/report.json`，若换行不统一，同一批 `audit` 报告在 Windows 刷出的 `report.json` 与在 Linux 刷出的字节不同，会造成看板仓无意义 diff 与 sha256 `?v=` 缓存键抖动。LF 规范化从源头消除该噪声。
- **被否替代方案**：
  - **要求所有开发者手动把本机 `git config core.autocrlf` 改成 `false`**：依赖每人机器配置不可审计，新 worktree / 远端执行机 / 贡献者随时会复发；必须靠仓库内 `.gitattributes` 固化。
  - **只加 `.gitattributes` 不改测试/工具的字符串规范化**：已检出的存量工作树在 `.gitattributes` 变更后不会自动重写工作区换行（需重新 checkout/规范化），且外部传入的 JSON 字符串或 Playwright `innerHTML`/`textContent` 读回本身可能含 `\r\n`；读取端规范化仍然必要。
  - **统一转成 CRLF 而不是 LF**：与 Linux 服务器、npm/Git 生态默认及现有 `audit-lab` 不一致，徒增跨平台冲突，否决。
- **可推翻条件**：本规则属于跨平台可复现工程基础设施，agent 无权推翻。若未来引入特定必须保留 CRLF 的测试夹具（例如专门测试 CRLF 解析的用例），必须在 `.gitattributes` 中对**该具体夹具路径**显式声明 `eol=crlf` 或 `-text`（二进制原样保存），不得放宽全局 `* text=auto eol=lf`。
- **关联**：[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；ADR-016、ADR-018；[`../AGENTS.md`](../AGENTS.md) §2A、§5A。

---

## ADR-016：独立私有双仓（audit 与 audit-lab）双 `.git` 轨且不挂根仓 gitlink

- **状态**：已批准（细化 ADR-001/ADR-003，把看板仓 `audit-lab` 纳入同一拓扑）。
- **决策**：
  1. **两个独立私有仓、各自独立 git 历史**：
     - 引擎仓 **`Fzcpp/audit`**（private，`main`，PolyForm Noncommercial 1.0.0）：仓根即 `package.json`/`README.md`/`AGENTS.md`/`docs/`/`src/`/`tools/`/`reports/`。
     - 看板仓 **`Fzcpp/audit-lab`**（private，`main`）：类比 `switch-lab` 的独立实验看板仓，仓根即 `index.html`/`app.css`/`app.js`/`tools/`/`data/`/`test/`。两者均**保持 private**，不开 Pages 公开展示（本地 HTTP 预览），不发布公共 npm。
  2. **双 `.git` 轨并存**：
     - **轨道 A（外层 Tower 本地集成）**：根仓本地分支 `tower-base-20261224` 同时把 `audit/**` 与 `audit-lab/**` 跟踪为**普通目录文件**（git tree `040000`，内部 blob mode `100644`/`100755`）。Tower worker 只在各自 worktree `.tower/worktrees/wt-N` 的对应子目录下按 scope 提交并走 Tower 评审合并。
     - **轨道 B（内层私有仓工作树）**：主检出 `D:\Projects2027\lowpoly-game\audit` 与 `D:\Projects2027\lowpoly-game\audit-lab` 各自维护**内层独立 `.git`**，`origin` 分别指向 `Fzcpp/audit` 与 `Fzcpp/audit-lab`。worker 禁止在主检出的内层 `.git` 里 commit/push；只有 Chief 在 Tower 合并后执行镜像同步与推送。
  3. **绝不挂根仓 gitlink、不改 `.gitmodules`、不碰根仓 `origin/main`**：严禁在外层根仓执行 `git add audit` / `git add audit-lab`（不带内部文件路径）或 `git add -A` 把含内层 `.git` 的目录加成 `160000` gitlink；合并前核查 `git ls-tree <branch> audit audit-lab` 必须为 `040000 tree`，且 `git ls-files --stage audit audit-lab` 无 `160000`。
  4. **远端查询与推送安全纪律**：查私有仓最新 commit、PR 或分支状态一律用带 `Authorization: Bearer $GITHUB_TOKEN` 与 `User-Agent` 的 GitHub REST API；**绝不裸跑无认证的 `git ls-remote` / `git fetch` / `git clone`** 查私有仓（Windows 下会弹 Git Credential Manager 登录窗阻塞会话）。推送由 Chief 用临时 `http.extraheader` 注入凭据并设 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`，token 不进 remote URL、不进 `.git/config` 持久项。
- **理由与证据**：
  - **两仓职责与变更节奏不同**：`audit` 是引擎 + 实验工具 + 报告源（PolyForm Noncommercial 许可，运行与离线编译代码重）；`audit-lab` 是面向人阅读的静态报告看板（零依赖 vanilla HTML/CSS/JS），它的构建输入是 `audit/reports/**`（`tools/refresh.mjs` 读 `../audit/reports/**` 产出 `data/report.json`）。分开成两个私有仓可以让看板独立检出、独立跑 `npm test`（当前 28/28 绿）与刷新数据，也避免看板静态代码混进引擎包体或 IR 包扫描。
  - **双轨可核验已落地**：外层 Tower 分支 `tower-base-20261224` 的提交历史含 `Merge branch 'feat/audit-lab-dashboard-ui-and-smoke'`（`16c443c`），`git ls-tree HEAD` 实测 `audit` 与 `audit-lab` 均为 `040000 tree`【代码实证（本任务实跑核对）】；根仓 `.gitmodules` 实读只含 `games/*` 与 `typora`，**不含** `audit` 或 `audit-lab`【代码实证】；主检出 `D:\Projects2027\lowpoly-game\audit\.git` 与 `audit-lab` 内层 `.git` 均真实存在【代码实证】。
  - **远端私有仓已真实建仓并接收推送**：`Fzcpp/audit`（private，`main`，PolyForm Noncommercial 1.0.0）远端最新提交已推进至 `5d0d67d`；`Fzcpp/audit-lab`（private，`main`）远端最新提交为 `81ea63d`（M30 看板 UI 已合并并推送）。这正式关闭了 ADR-001 中「`Fzcpp/audit` 是否已由 Chief 创建」的立项期【未证实待验】项。根仓 `origin/main` 未因这些工作发生任何变动。
  - **裸 `git ls-remote` 触发登录弹窗是已知 Windows 陷阱**：未带认证的 git 子进程访问私有 GitHub 仓会返回 401 并唤起 Git Credential Manager GUI，非交互 agent 会话会被无限挂起；带 Bearer token 的 `api.github.com` REST 请求是纯 HTTP、无 GUI 副作用，且响应明确。
- **被否替代方案**：
  - **把 `audit` 和 `audit-lab` 合进同一个私有仓（如 `audit/board/`）**：引擎许可与看板工具链耦合，且 `audit` 仓根 `npm test` 的目录发现与纯 Node 约束会变复杂；分仓后各自 `npm test` 边界干净（`audit` 靠 `node --test` 自动发现，`audit-lab` 同理）。
  - **像 `games/*` 或 `switch-lab` 一样作为第 11/12 个 submodule 挂到根仓 `main`**：直接违反 H8/ADR-003（改 `.gitmodules`、产生 `160000` gitlink、触发根仓 Pages CI），用户已明确否决。
  - **worker 直接在主检出内层 `.git` 上提交并 push**：绕过 Tower worktree scope 隔离与独立评审，且内层仓根是 `audit/` 子树而 Tower 路径带 `audit/` 前缀，多人并发直推必然冲突。
- **可推翻条件**：与 ADR-001/003 一致——托管位置与是否挂根仓 gitlink 只能由用户在明确发布节点拍板推翻。双仓镜像若出现 ≥2 次「`tower-base-20261224` 子树与私有仓 `main` 文件 sha256 不一致」的同步漂移，允许 Chief 引入强制的逐文件 sha256 导出校验脚本作为唯一同步入口（不改双仓独立历史拓扑）。
- **关联**：[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；[`../README.md`](../README.md) §6；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) H7/H8；ADR-001、ADR-003、ADR-017、ADR-018。
> 后续修订：ADR-022 已由用户拍板将 `Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓（public），并明确点名把 `audit-lab` 以 `games/audit-lab` 子模块接入 lowpoly-game 总站 `main`；本条中「保持 private」「不开 Pages 公开展示（指看板，改由总站 Pages 承载）」「`audit-lab` 不挂根仓 gitlink」的约定以 ADR-022 为准，`audit` 引擎本体不挂根仓 gitlink、独立 git 历史与 Chief 镜像发布纪律继续有效。
> 后续修订：ADR-027（2026-12-29，用户拍板）正式取代本条中「`audit` 不挂根仓 gitlink、在主检出维护嵌套 `.git`、外层 `tower-base` 普通文件跟踪并由 Chief 镜像导出」的约定：`audit` 在 `lowpoly-game/main` 保持标准 submodule gitlink（外层 PR #41 已登记），日常开发直接走 `Fzcpp/audit` 仓内分支 PR 合 `main`，本机唯一工作区即外层标准 submodule `D:\Projects2027\lowpoly-game\audit`（原 `audit-inner` 与 `D:\Projects2027\audit` 均已退役清理）。

---

## ADR-017：audit-lab 采用 switch-lab 式「收集器 + 零依赖静态 SPA 看板」形态

- **状态**：已批准（数据收集/构建链路与 M30 UI 已合并推送；多报告类型接入 M38 进行中）。
- **决策**：
  1. **形态对标 `games/switch-lab`（机制判定实验室）**：`audit-lab` 采用「**离线收集器 `tools/refresh.mjs` → 受版本管理的 `data/report.json` → 零依赖构建 `tools/build.mjs` 产出 `site/` → 纯前端 hash 路由 SPA 读取 JSON 渲染**」架构，不引入 React/Vue/Vite 等前端框架、不引入外部字体、不建后端服务。
  2. **技术栈与构建规则固定**：纯 HTML/CSS/原生 ESM JS（`index.html` / `app.css` / `app.js`）+ Node `tools/`；`refresh.mjs` 只读收集 `../audit/reports/**` 中的报告与原始 JSON（必要时附用例/报告源码摘要）写入 `data/report.json`，写入前统一 LF 规范化；`build.mjs` 把静态资源与 `data/` 拷入 `site/` 并把 HTML 中本地资源的 `?v=` 重写为该文件内容 **sha256 前 10 位**（防浏览器缓存旧 JS/CSS/JSON）。
  3. **已刷新的 `data/` 随仓提交**：与 switch-lab 一样，刷新后的 `data/report.json`（及收集的 `data/raw/`）要提交进 `Fzcpp/audit-lab`，保证任何人 clone 后直接 `npm run build` 就能出完整 `site/`，不必先有本机 `../audit` 全量产物。
  4. **UI 与嵌入契约**：全中文深色街机风；hash 深链（当前已实现 `#/overview`、`#/m0a/<game>`、`#/template/<game>/<encodedId>`、`#/raw`）；375px 窄屏无横向溢出；iframe 嵌入时退出按钮 `#exit-btn` 发送 `postMessage({ type: 'lowpoly:exit' })`（不直接改 `window.top.location`）；`fetch` 失败显示明确错误态与重试按钮。
  5. **数据展示诚实分层**：看板首屏与卡片必须标明数据所属阶段与证据类型（静态扫描估算 / 运行时 DOM 采样 / 原型实测 / 干净窗正式基线），**不得把 M0a 静态覆盖率或 M0b DOM 采样展示成「M1/M2 性能已达标」**。M0b/M1 等多报告接入 UI 在 M38 合入前，不得宣称看板已上线完整多报告视图。
- **理由与证据**：
  - **switch-lab 模式已在生产流程验证**：`switch-lab`（机制判定实验室）在总站以「`npm run refresh` 收集结论/截图/用例 → 提交 `data/` → `npm run build` 出 `site/`」稳定运行，证明「静态生成 + 预收集数据进 git」非常适合证据展示类看板，免去托管后端与在线跑测试的风险。
  - **M30 UI 已通过独立评审与远端浏览器实测**：M30 的 `index.html`/`app.css`/`app.js` 已合并并推送至 `Fzcpp/audit-lab`（`81ea63d`）。reviewer 在腾讯云 Linux Chromium 上实测 **22/22 项检查全过**（含 hash 深链、Top 表筛选与详情抽屉、`#exit-btn` postMessage、375px 无横向溢出、加载失败错误态与重试），6 张桌面/移动截图人工看图确认排版无重叠；`npm test` 当前 **28/28 绿**【代码实证（评审报告与 `audit-lab` 测试）】。
  - **零依赖构建保证可复现与私有性**：`audit-lab/package.json` 无 `dependencies`/`devDependencies`，scripts 仅 `refresh`/`build`/`test`【代码实证（`audit-lab/package.json` 实读）】。`?v=` 用内容 sha256 前 10 位而非手填版本号，避免改了 `app.js` 忘 bump `?v=` 导致线上/预览读到旧缓存（总站 `hub` 需要手动 bump `?v=` 的教训）。
- **被否替代方案**：
  - **引入 Vite/React 单页应用框架**：增加 `npm install` 供应链与构建复杂度，与 `audit`/`audit-lab` 零依赖、纯 Node 快速验证的风格冲突，静态 JSON 渲染用原生 DOM 已足够。
  - **搭在线后端实时跑 `audit` 扫描/测试返回结果**：会把只读看板变成能触发浏览器与写文件的有状态服务，既有安全与锁冲突风险，也破坏报告「以落盘留档证据为准」的可追溯性。
  - **不提交 `data/`、让构建时实时读 `../audit/reports`**：独立 clone `Fzcpp/audit-lab` 时旁边未必有 `../audit/reports`，会导致构建缺数据失败；预收集进 `data/` 与 switch-lab 一致最稳。
  - **用 `file://` 直接双击打开作为正式预览方式**：浏览器 `fetch` 本地文件受 CORS 限制必然失败；正式预览必须走本地静态 HTTP 服务器伺服 `site/`。
- **可推翻条件**：若未来报告体量增长到 `data/report.json` 超过数 MB 导致首屏 fetch 与渲染卡顿（以实测 375px 移动端首屏可交互时间或文件大小超 5MB 为信号），允许把 `data/` 拆成「概览 summary JSON + 按需 fetch 的单游戏/单报告 detail JSON」（仍保持零依赖 SPA 与预收集提交 `data/` 原则），无需推翻收集器 + 静态 SPA 形态。接入总站线上 Pages 仍需用户明确点名发布节点（H8）。
- **关联**：[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)；[`../README.md`](../README.md) §5；ADR-016。

---

## ADR-018：引入腾讯云 `audit-tencent` 执行跨平台与独立浏览器验证（密钥别名、密码不入库）

- **状态**：已批准（机器已就绪并已在纯 Node 测试、M30 UI 浏览器验收与评审交叉测试中实测可用）。
- **决策**：
  1. **固定一台腾讯云 Ubuntu 执行机作为跨平台与独立浏览器验证环境**：SSH 别名 **`audit-tencent`**（IP `192.144.189.93`，用户 `ubuntu`，私钥 `~/.ssh/audit_tencent_ed25519`，配置于本机 `~/.ssh/config`）。用途包括：Linux 下全量 `npm test`（验证 LF/路径/大小写敏感）、固定版本 Chromium 下的像素/盒/DOM 对拍、评审独立交叉验证、以及授权范围内的内核/基线一致性检查。
  2. **凭据铁律：只认密钥与别名，密码永不入库、永不进命令行**：服务器登录与远程执行一律 `ssh audit-tencent`（`IdentitiesOnly yes` 使用专用私钥）；**严禁**把服务器密码写进任何仓库文件、`.env`、文档、测试夹具、脚本、shell 历史、提交信息、日志或截图；禁止 `sshpass` 等密码自动填充。私钥正文不读取、不复制到仓库或远端目录。`sudo -n` 虽免密可用，系统级变更仍须先报 Chief 审批（紧急修复并发 dpkg 损坏等已授权运维场景除外，且操作须串行留痕）。
  3. **使用固定工具链路径**：Node 用 `/usr/local/bin/node`（v22.14.0，npm 10.9.2）；浏览器脚本引用 `/opt/audit-runner-tools/node_modules`（Playwright 1.55.0）并显式设置 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`（Chromium 140，中文渲染已实测正常）。不擅自升级或重装 `/opt/audit-runner-tools`。
  4. **远端与本地资源/锁纪律隔离**：
     - 远端工作目录一律放 `~/audit-work/<任务名>/`，跑完清理快照、产物与临时凭据并确认无残留进程。
     - 远端浏览器门**不占本机 `.team/slots/`、不需要也不允许伪造本机 `chrome.lock` 或 slot 文件**；但远端机器自身**一次只开 1 个 Chromium 实例**（4 vCPU / 7.5GiB 内存预算），跑完在 `finally` 关闭 browser/context/page 与临时 HTTP 服务。
     - 远端浏览器任务同样要求任务单明确授权浏览器门；纯文档或未授权任务连远端 Chromium 也不启动。
  5. **代码传输、私有仓认证与运维红线**：
     - 优先在本地 `git archive` 导出指定 commit 快照 + `scp` 传到 `~/audit-work/<任务>/` 解压（避开远端访问 `github.com` 主站 HTML 偶发超时的问题，且不携带 `.git` 凭据）；确需远端拉取私有仓时用临时 `http.extraheader` 或 deploy key，用完即清理，不在远端存 token 明文，远端默认只验证不 `git push`。
     - npm 包安装使用 `--registry=https://registry.npmmirror.com`（已实测可达），不改仓库 registry 配置。
     - **apt/dpkg 严格串行**：任何时刻只允许一个 apt/dpkg 进程运行，前一个未退出绝不启动下一个；若发生中断损坏，先执行 `sudo dpkg --configure -a` 串行修复。
- **理由与证据**：
  - **硬件、系统与工具链已就绪并实测**：远端为 Ubuntu **24.04.4 LTS**、**4 vCPU / 7.5GiB 内存 / 165GB 磁盘**、Node **v22.14.0**（`/usr/local/bin/node`）+ npm **10.9.2**、Playwright **1.55.0**（`/opt/audit-runner-tools/node_modules`）、Chromium **140**（`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`，中文渲染实测正常）【代码实证（远端环境实测记录）】。
  - **跨平台价值已兑现**：
    - Linux 纯 Node `npm test` 已多次实测全绿：在无外部 `games`/`typora` 兄弟目录的独立 clone 下，依赖外部目录的集成测试按设计 skip **5 项**，实测结果分别为 **60 pass / 0 fail / 5 skip** 及合并 M20 后 **98 pass / 0 fail / 5 skip**（pass 数对应当时测试集规模，随新测试合入增长，引用时须带时点）【代码实证（远端实测记录）】。
    - M30 `audit-lab` 看板 UI 在远端固定 Chromium 上由 reviewer 跑出 **22/22 检查全过** 并完成 6 张截图人工确认，且已被多个评审任务用作交叉测试环境【代码实证（评审记录）】。
  - **本机 Windows 环境存在字体/Chrome 版本/锁资源竞争三重噪声**：本机同时可能有其他 agent 持 slot 或 `chrome.lock`，而确定性像素/盒对拍与 Linux 干净环境对照在远端固定 Chromium 140 上更稳定、不占用本机浏览器槽位；同时它提供了真实 Linux 路径分隔符与 LF 环境，能提前暴露 CRLF 与大小写 bug（ADR-015）。
  - **apt/dpkg 并发事故与网络实测均为真实教训**：远端曾因并发 dpkg 导致状态写入中断、需 `sudo dpkg --configure -a` 修复；`github.com` 主站网页 HTTPS 偶发超时，而 `api.github.com`、`registry.npmjs.org`/`registry.npmmirror.com` 可达——因此把「git archive + scp」和 npmmirror 写进操作规范，而不是让各 worker 在远端反复踩坑。
- **被否替代方案**：
  - **所有验证都在本机 Windows 上跑**：本机 Chrome 版本与系统字体更新不可控、`.team/slots` 并发竞争影响验证吞吐，且完全测不到 Linux 大小写敏感与 LF 差异。
  - **在远端保存密码或 token 方便 `git pull` 与登录**：违反凭证最小暴露原则，一旦快照目录或日志外泄即泄露长期凭据；私钥别名 + `git archive` 临时快照更安全且已够用。
  - **在远端多开 Chromium 并行压测省时间**：4 核 8G 下多 Chromium 实例互相抢 CPU/内存会造成渲染超时与像素/帧抖动假失败，明确禁止。
- **可推翻条件**：
  - 若执行机退役、IP 变更或团队整体迁移执行环境，可由 Chief 更新本机 `~/.ssh/config` 的 `audit-tencent` Host 解析并在 `10-ENGINEERING-HANDBOOK.md` 与本文档同步记录新连接事实；**「密钥别名认证、密码不入库、不占/不伪造本机 `.team` 锁、工作目录隔离与清理」四条安全纪律不可推翻**。
  - 若后续需要把远端也用于正式 `windowValid` 性能计时基线（而不仅是功能/像素/跨平台对照），须另立 ADR 规定远端「干净窗」协议（CPU 频率策略、后台进程排空、宿主机负载上限与同窗 A/B 配对），在确立前远端性能数字只作辅助参考，不替代本机 `chrome.lock` 正式基线门。
- **关联**：[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)；[`../AGENTS.md`](../AGENTS.md) `## 5A. 腾讯云 Linux 执行机`；ADR-015。

---

## ADR-019：AIR1 区段严格冻结 `02` §8.4 + 扩展区段 `0x0014`/`0x0015`/`0x0020`–`0x0022` 统一 loader 与编译器

- **状态**：已批准（契约统一冻结；loader 由 M27 新 worker 接续开发中、离线编译器由 M37 开发中，两侧尚未合并，本条是两边实现必须共同遵守的接口契约）。
- **决策**：
  1. **冻结区段严格遵循 [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md) §8.4**，编号、stride 与视图语义不得擅自更改：
     - `SEC_ENV_BIND = 0x0001`（stride **32**，8×u32，详见 `02` §8.5）
     - `SEC_STRINGS = 0x0002`（stride **0**，UTF-16 字符串池：12B 池头 + `(N+1)×u32` offsets + `unitCount×u16` units；统一用 `src/ir/container.mjs` 的 `buildStringsSection` 构建、`decodeStringPool` 解码，读取用 `viewU8`，不要拿 `viewU16` 解释偏移头）
     - `SEC_TEMPLATES = 0x0003`（stride **32**，8×u32）
     - `SEC_NODES = 0x0004`（stride **32**，8×u32）
     - `SEC_SLOTS = 0x0005`（stride **32**，8×u32）
     - `SEC_DRAW_PLAN = 0x0006`（stride **16**，4×u32）
     - `SEC_STATE_PATCH_DIR = 0x0007`（stride **16**，4×u32）
     - `SEC_STATE_PATCH_OPS = 0x0008`（stride **16**：16B entry 布局为 `@0 u32 slotByteOffsetInPool`、`@4 u32 valueType`（`PATCH_VALUE_TYPES` **1..6**）、`@8 8B 内联值`，`@12` 保留填 0）
     - `SEC_STYLE_POOL_F32 = 0x000F`（stride **4**，`viewF32`）
     - `SEC_STYLE_POOL_U32 = 0x0010`（stride **4**，`viewU32`）
  2. **补齐两种窄整型默认样式池**（作为 §8.4 `0x000F`/`0x0010` 之外的默认池扩展编号，避免占用 `0x0011`–`0x0013` 已分配给的 LK2 区段）：
     - `SEC_STYLE_POOL_U16 = 0x0014`（stride **2**，用 `viewU16` 读取）
     - `SEC_STYLE_POOL_U8 = 0x0015`（stride **1**，用 `viewU8` 读取）
  3. **定义三个 loader 扩展元数据区段**，让 loader 与离线编译器共用同一套显式索引映射，不靠隐式顺序猜测：
     - **`SEC_TEMPLATE_EXT = 0x0020`**（stride **48** = 12×u32，与 `SEC_TEMPLATES` **1:1 同序**）：
       字段序 `[templateKeyU32, templateId, statePatchStart, statePatchCount, f32ByteOffset, f32ByteLength, u32ByteOffset, u32ByteLength, u16ByteOffset, u16ByteLength, u8ByteOffset, u8ByteLength]`。
       其中 4 组 `ByteOffset`/`ByteLength`（f32/u32/u16/u8 共 **8 个字段**）都是**相对于各自 `SEC_STYLE_POOL_*` 区段数据起点（section `byteOffset` 起算）的字节偏移与字节长度**，不是元素下标、也不是相对文件头或相对池头的偏移。`templateId` 字段的具体语义以 loader `load-template.mjs`（M27 交付）中的源码注释与校验逻辑为准；M27 合入前文档不另行发明第二种解释。
     - **`SEC_SLOT_META_EXT = 0x0021`**（stride **20** = 5×u32，与 `SEC_SLOTS` **1:1 同序**）：
       字段序 `[nameStrIdx, targetTypeEnum, extFlags, minBits, maxBits]`，其中 `targetTypeEnum` 枚举为 **1=f32、2=u32、4=u16、5=u8**（3 不用，刻意与池字节宽度/类型编码对齐约定）；`extFlags` **bit0 = `HAS_MIN`、bit1 = `HAS_MAX`**；`minBits`/`maxBits` 按目标类型的 32 位原始位模式存（f32 存 IEEE754 bits，未置对应 `HAS_*` 标志时填 0 忽略）。
     - **`SEC_STATE_META_EXT = 0x0022`**（stride **8** = 2×u32，与 `SEC_STATE_PATCH_DIR` **1:1 同序**）：
       字段序 `[stateId, reserved]`，`reserved` 固定写 **0**。
  4. **loader 解析规则：对未知宽容、对已识别严格**：
     - loader 遇到**不认识的扩展 `sectionType`**（包括未来新增的高编号扩展区段）**宽容忽略**（跳过该目录项即可，不报错、不拒载整包），保证前向兼容。
     - 对**本 loader 识别的区段**（上述冻结区段 + 本 ADR 声明支持的扩展区段），必须**严格执行边界与 stride 校验**：`elementStride` 必须等于上表规定值；`byteOffset`/`byteLength` 不得超出容器总字节数、不得与 header/目录重叠（按 `container.mjs` 容器校验规则）；各记录区间、字符串池索引（`nameStrIdx`）、`statePatchStart + statePatchCount` 不得越界；`0x0020` 中相对四个 `SEC_STYLE_POOL_*` 的 `ByteOffset + ByteLength` 必须落在对应池 `byteLength` 内，且偏移/长度满足该池元素宽度的自然对齐；1:1 同序区段存在时记录数必须与被扩展区段的 `elementCount` 一致。任何一项不满足立即抛错拒绝加载，不静默 clamp。
  5. **版本与哈希绑定**：新增/变更区段布局属于 AIR1 schema 变更，必须同步更新 schema 常量导出与 `schemaHash`（见 `02` §8.4），编译器（M37）产出的每个文件头/绑定元数据携带对应 `schemaHash`，loader（M27）校验不匹配即拒载，防止「旧编译器 + 新 loader」错位解释 `SEC_SLOTS` 或 `SEC_TEMPLATE_EXT`。
- **理由与证据**：
  - **冻结编号空间已经拥挤，必须显式避开冲突**：`02` §8.4 已把 `0x0001`–`0x0013` 分配完毕，其中 **`0x0011`–`0x0013` 已经分配给 `SEC_LK2_TEMPLATES`（stride 1）、`SEC_LK2_FRAME_DIR`（stride 16）、`SEC_LK2_VARINT5_SLOTS`（stride 16）**，`0x0009`–`0x000E` 也各有归属（`0x0009` 预留 `SEC_STATE_PATCH_VALUES`，`0x000A`/`0x000B` 变量反向索引，`0x000C` prop map，`0x000D`/`0x000E` 媒体变体）【代码实证（`02` §8.4 表实读核对）】。因此新增 u16/u8 样式默认池**不能**占用 `0x0011`/`0x0012`，放在 `0x0014`/`0x0015` 与扩展元数据 `0x0020`–`0x0022` 才能与 `02` 冻结表无冲突共存。
  - **纯 JS 容器与字符串池已实现并有测试支撑**：M14 `src/ir/container.mjs` 已实现 28B 容器头 + 20B 目录项 + 4 字节对齐 + `buildStringsSection`/`decodeStringPool`（池头 12B，`elementStride = 0`），字符串池末尾 `byteLength` 允许是 2 的倍数而非 4 的倍数（下一个 section 由 `buildContainer` 向上 `align4` 对齐）【代码实证（`src/ir/container.mjs` 与 `02` §8.4 字符串池说明）】——这要求 loader 对 `SEC_STRINGS` 用 `viewU8` 校验和读取，不能一刀切要求所有区段 `byteLength % 4 === 0`。
  - **M27 与 M37 由不同 worker 并行开发，没有统一 ADR 必生接口错位**：编译器与 loader 若各自约定偏移基准（例如一个写池内字节偏移、另一个当元素索引读）或 `targetTypeEnum` 编号，纯 Node 单测各自 mock 都能过、一联调全错。把编号、stride、字段序、相对基准、枚举值与「未知忽略/已知严校」规则写死在 ADR 里，两边可直接各自写对拍 fixture，M27/M37 合并后即可无缝互测。
- **被否替代方案**：
  - **不给扩展元数据分配区段，全塞进 `SEC_TEMPLATES`/`SEC_SLOTS` 的保留 `param0..2`**：`param0..2` 在 `02` §8.4 已按 `slotKind` 分别占用（fontKeyId、statePatchId 等），挤占保留字段会覆盖已有语义且无法表达 8 个样式池偏移/长度，否决。
  - **用 `0x0011`/`0x0012` 当 U16/U8 池编号**：与 §8.4 已冻结的 LK2 模板区冲突，一票否决。
  - **loader 对所有区段（包括不认识的）做严格 stride/语义校验**：会让旧 loader 无法读取带新可选扩展的新包，失去二进制容器「未知 section 可跳过」的演进能力；但对已识别区段放松校验又会把越界坏数据带进 typed array 视图引发更难查的内存错读，因此采用「未知宽容、已知严格」。
  - **把字符串池改成 UTF-8 依赖 `TextDecoder`**：违背微信小游戏 `TextEncoder`/`TextDecoder` 可用性约束与 M14 已合入的 UTF-16 码元池零转码设计（`container.mjs` 保留 surrogate pair 原样码元），维持 UTF-16 池。
- **可推翻条件**：
  - **字段语义微调窗口（仅限 M27 首次合入前）**：`SEC_TEMPLATE_EXT` 中 `templateId` 的具体编码（如是否等于 `templateKeyU32` 哈希或独立自增序号）若在 M27 loader 实现中需要精确化，以 `load-template.mjs` 源码注释写明的定义为准并回填本 ADR 对应一句话说明；区段编号（`0x0014`/`0x0015`/`0x0020`/`0x0021`/`0x0022`）、stride（2/1/48/20/8）、12 字段顺序、相对各自池字节起点的偏移基准在编译器 M37 开工后视为冻结，任何一方变更都必须同时改另一侧并升 `schemaHash`。
  - **未知区段处理策略不可放宽为「未知报错」**：除非遇到涉及安全/内存布局破坏的恶意版本标识，loader 必须保持对未知扩展 `sectionType` 的跳过能力。
- **关联**：[`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md) §8.4–§8.5；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md)；[`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)；ADR-010；`src/ir/container.mjs`、`src/ir/bytes.mjs`。

---

## ADR-020：Tower subagent 模型继承与 503 恢复纪律（不传死 model 名、断流保留 worktree 半成品由新 worker 接续）

- **状态**：已批准（Tower 多代理编排协作纪律，适用于 Chief 调度 audit 各 worker 与 reviewer）。
- **决策**：
  1. **spawn subagent 默认继承当前会话/主代理的模型，不显式传死 `model` 参数**：Chief 通过 Tower/Agent 机制拉起 worker 或 reviewer 时，不硬编码一个具体的模型名字符串（例如某个旧的带专属配额/通道绑定的模型 ID）。硬编码旧模型名会把新 subagent 绑定到该模型名下的旧配额池或不可用通道，导致该模型配额耗尽或限流时新 agent 一启动就失败；省略 `model` 让其继承当前可用模型，可跟随当前会话的可用配额与路由。
  2. **503 / 上游流式断流 / 配额类错误的恢复流程固定为「保留现场 → 新建 worker 接续」，绝不丢弃 worktree 重来**：
     - worker 因 503、连接重置、上下文流式中断或模型服务异常退出时，**其 Tower worktree（`.tower/worktrees/wt-N`）与分支上的已修改文件、已 commit 的提交都保留原样**，不执行 `git reset --hard`、不 `git clean -fd`、不删 worktree。
     - Tower/Chief 先只读检查该 worktree 现场：`git status --short`、`git diff`、`git log --oneline -5` 与未跟踪的 scope 内新文件，区分「已 commit 成果」「未 commit 但完整/半成品的修改」「临时产物」。
     - 必要时先由原分支收尾 commit（或在 worktree 内把可保留的 scope 内修改做一个明确的 WIP/接续提交）保住成果，再派**新 worker**（同样继承可用模型、不传死 model 名）在**同一分支或基于该分支现场的新 worktree**上接续，任务单里明确写清：前序已完成哪些 task、半成品文件当前处于什么状态、剩余 task 是什么、禁止覆盖重做已完成且验证通过的部分。
  3. **接续任务单与 mission task 对齐**：接续 prompt 必须给出原 mission 的 scope 白名单、统一数据口径（防止接续 agent 拿到不同版本的数字）、以及原 worktree 的实际文件清单；原 mission 若需换 owner，由 Tower 更新 mission owner/status，worker 不自行篡改 `.tower/comms/`。若原 worktree 分支名与新 worktree 冲突，由 Tower/Chief 用 `git worktree` 规则处理（例如让新 worker 直接在原 worktree 目录工作，或新建分支指向原分支 HEAD 并先拷贝/提交未落盘修改），不得出现两个 worktree 同时 checkout 同一分支互相踩踏。
  4. **防止「重试风暴」与重复副作用**：遇到 503 恢复时不在同一秒并发拉起多个新 worker 抢同一 scope；接续 worker 开工第一件事是 `pwd` + `git rev-parse --show-toplevel` + `git status --short` 确认现场，然后先读半成品代码再动手，不把前人写了一半的文件当垃圾删了重写。
- **理由与证据**：
  - **硬编码 model 名会绑定旧配额桶**：多模型/多通道环境下，特定 `model` 名称对应特定的计费与限流桶；主会话模型已切换或扩容后，旧 model 名可能仍处于 503/配额耗尽状态。实测编排中出现「传死旧 model 名的 subagent 连续 503/启动失败，而不传 model 继承当前模型的 subagent 正常跑通」的现象，因此把「默认不传死 model 名」定为编排纪律【代码实证（Tower 编排运行记录）】。
  - **断流丢弃 worktree 会丢失昂贵的已验证成果**：本批 audit 开发中多个任务（如 M27 AIR1 loader 的新 worker 接续、M29 离线夹具接续）正是「前序 worker 因流式中断/503 停下，但 worktree 里已有部分实现或提交」的场景。audit 单个模块常涉及数千行规范对照与几十项测试，删掉半成品重跑既浪费 token 又容易写出与已有测试/接口不一致的新版本；保留 worktree 让接续者站在已有 diff 上收尾，成功完成了 M27 等任务的接续推进【代码实证（Tower 分支与接续任务记录）】。
  - **直接 `git reset --hard` 清现场会破坏 Tower scope 证据链**：Tower worktree 可能同时存有前序 agent 已 commit 未合并的分支提交与未 commit 的半成品，硬重置会静默丢掉未提交工作且无法从 reflog 以外恢复。
- **被否替代方案**：
  - **在 spawn 参数里写死一个「看起来最强」的 model 字符串**：短期看似指定了能力，长期把 subagent 绑死在特定配额/路由上，503 时全军覆没，否决。
  - **503 后删掉 worktree 重新 `git worktree add` 从 base 重来**：丢失未提交半成品与前序上下文，重跑者重复犯前人已经修掉的编译/测试错误，否决。
  - **让已断流死亡的旧进程无限原地重试或人工直接改 `.tower/comms/state.json`**：原地进程已断流无法恢复；手改 `.tower/comms/` 违反协议红线（所有状态修改必须走 `tower.*` API），均禁止。
- **可推翻条件**：本 ADR 是模型路由与容错运维纪律。若未来 Tower/宿主 spawn API 原生实现了「模型不可用自动故障转移 + 断流自动原地 resume 同一会话且保证不重复执行已完成工具调用」，可将「不传死 model 名」升级为「仅在显式需要异构模型评审（如指定不同模型做交叉 reviewer）时才传 `model`」；但**「断流保留 worktree 半成品、经 `git status`/`git diff` 盘点后接续、绝不 `reset --hard` 清现场」的工作树保护纪律始终有效**。
- **关联**：[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；[`../AGENTS.md`](../AGENTS.md) §8 Tower 协作与汇报协议。

---

## ADR-021：布局内核与字体度量 Rust 核心收归 audit 自有 crate（移植已验证算法 + 自有 ABI 演进）

- **状态**：已批准（用户于 MS1 阶段明确拍板）。
- **决策**：
  1. **自有 Rust crate 归属**：`audit` 作为独立工程拥有自有 Rust crate `audit/crates/audit-layout-kernel`（布局内核）与 `audit/crates/audit-font-shaper`（字体度量整形，已在主干合入 M72），不再把运行期布局内核绑定在外部 typora 目录的 `layout_kernel.wasm` 上。各 crate 自带空 `[workspace]` 独立编译、自带 `.gitignore`（`/target`），不修改根仓 `Cargo.toml`。
  2. **移植已验证算法，不改语义凑像素**：布局求解核心（`layout/` 下 `block` / `flex` / `grid` / `inline` / `table` / `multicol` / `positioning` / `intrinsic` / `text` / `box_model` / `cache` / `compiled_style` 等模块，以及 `style.rs` / `input.rs` / 编译必需的 `v2_template.rs` 内部依赖）从 typora 锁定基线 `c8b2f04`（`c8b2f0486828f30492b4a9345bcd1f486a4a868e`）移植；**每个移植文件顶部必须保留来源与许可证注释** `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)`，遵守 **PolyForm Noncommercial 1.0.0** 许可；**不手改布局算法语义去凑像素**。仅允许为切断被移除模块依赖做最小机械改线（例如 M71 将 `compiled_style.rs` 两处 `crate::v2::WASM_BODY9_FAST` 常量引用改指同值 `crate::layout::WASM_BODY9_FAST`）。
  3. **外壳与 ABI 按 audit 理念重写**（新代码集中在 `src/audit_abi.rs` 与 browser-safe 绑定层 `kernel/session.mjs`）：
     - **去除 LK2/LKO2 字节协议外壳**：不编译 `v2.rs`（不挂进 `lib.rs`），运行期不走 `kernel_step(ptr, len)` 的 LK2 字节流反序列化与 LKO2 字节帧编码；
     - **去除每次 `Vec::from_raw_parts` 释放输入导致的每帧 `alloc` 拷贝**：改为 Rust 静态持有的持久共享输入缓冲（`Vec<u8>`，不接管/不释放 JS 指针），通过 `audit_input_ensure_capacity(bytes)` 扩容并返回最新指针；JS 每次基于最新的 `memory.buffer` 新建 TypedArray 视图（防 `memory.grow` 后旧视图 detached），直接写共享内存、零 `alloc` 调用；样式池与文本/辅助区缓冲（`audit_style_*` / `audit_aux_*`）同理；
     - **样式按 `style_id` 整数直查预编译数值样式池**：样式首次上传解析为 `CompiledStyle` 存入会话表并以 `u32 style_id` 索引，后续增量帧节点记录（定长 **64B stride**）只携带 `u32 style_id`，已上传样式**增量不重传**（同 `style_id` 不同内容返回协议错误防串样式）；JS 侧样式规范化签名与 `style_id` 一一映射；
     - **盒结果直写共享 `Float32Array` SoA**：`audit_step(session_id, kind, node_count, viewport_w, viewport_h)`（`kind=0` Full / `kind=1` Delta）把结果直写持久共享 `f32` 缓冲（固定 stride **12 个 f32**：`node_id, x, y, w, h, contentX, contentY, contentW, contentH, baselineY, boxFlags, lineCount`），JS 用一次 `new Float32Array(memory.buffer, audit_output_ptr(), count*12)` + `TypedArray.set` 批量拷入预分配 SoA，**消除 LKO2 DataView/varint 字节解码与 per-box 对象分配**；外部原始节点 key 由 JS 侧数组映射回引用，不依赖 f32 精度；
     - **显式会话生命周期**：会话用整数 `u32 session_id` 标识（替代字符串 `tree_key` 哈希），提供 `audit_session_free(session_id)` 显式销毁并释放会话内存，消除基线全局 `SESSIONS` HashMap 无淘汰永久驻留问题（`dispose(treeKey)` / `disposeAll()` 在 JS 绑定层对接）；
     - **绘制字段不进布局 Upsert**：纯绘制字段 `opacity` / `visibility` / `zIndex` 只在实例绘制层更新，不送进布局样式 Upsert（延续 ADR-010 / INV-10 原则）；文本折行通过 `TextBundle.advances` 接收预计算/字体整形器产出的逐字步进数组，不在内核内调 `measureText`。
  4. **字体度量由自有 `audit-font-shaper` 提供**：基于 `ttf-parser`（`0.25`）直接解析字体二进制（`.ttf` / `.ttc` 带 `faceIndex`），用持久共享输入/输出缓冲 C ABI（`fs_input_*` / `fs_parse_face` / `fs_advance_of` / `fs_kern_of` / `fs_fill_advances`，无 `from_raw_parts`）产出精确单字 advance、kerning（GPOS `kern` feature 优先、`kern` 表回退）与 `buildTextBundleAdvances`（按 Unicode codePoint 迭代的逐字步进数组，直接填入 `TextBundle` 的 `advances`），并通过 `src/font-shaper-rs/index.mjs` 对接 `AdvanceCache` 与 `runtime.advanceProvider`。
  5. **编译产物入库保证 clone 即可测，源码与构建同时可复现**：两个 crate 编译出的 `crates/*/dist/*.wasm`（`dist/audit_layout_kernel.wasm`、`dist/audit_font_shaper.wasm`）**提交入库**——普通使用者和 CI clone 下来无需安装 Rust 工具链即可直接运行 `npm test` 与 `WebAssembly.instantiate`；同时 Rust 源码、`Cargo.toml`、`Cargo.lock` 一并入库，修改 Rust 源码时必须用 `cargo build --release --target wasm32-unknown-unknown --manifest-path crates/<crate>/Cargo.toml` 重编并把产物拷回对应 `dist/` 一起提交，保证二进制可复现、不陈旧。**`target/` 目录永不入库，字体二进制文件（`.ttf`/`.ttc`/`.otf`）永不入库**（测试只读系统字体路径或用代码纯字节构造 fixture）。
  6. **外部基线降级为只读对拍参照物**：锁定基线仓库 `typora-wt-audit`（commit `c8b2f04`）仍然**只读不改**；它从「运行期必须加载的内核二进制来源」降级为「**算法与像素对拍的只读参照物（oracle）**」——在测试中用 `src/lk2/session.mjs` 加载基线 `layout_kernel.wasm` 与自有内核做逐盒/增量序列对拍，或在像素/行为门做参照对照。audit 自身运行与基础自包含测试**不再强依赖外部 typora 仓库路径**（仅外部 oracle 对照测试在找不到基线时按设计 `t.skip`）。用户原话拍板依据：「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」。
- **被推翻/修订关系**：
  - **本条正式取代 ADR-002 中关于「不把 Rust 源码移植进 audit（不复制 typora 源码进 audit）」以及「运行与编译仅通过外部 adapter 引用外部 `layout_kernel.wasm`」的约定**。
  - **ADR-002 中继续保留有效的部分仅为**：① 外部基线仓库本身只读、绝不修改或写入任何产物；② 对拍参照基线用 commit `c8b2f04`（`c8b2f0486828f30492b4a9345bcd1f486a4a868e`）与外部参照 wasm sha256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`（733,959 B，`typora-baseline.json` 继续锁定）作为**交叉对拍 oracle** 的固定锚点；③ `games/` 与 typora 外部路径的四级解析与标记文件校验契约（现主要服务于游戏源码扫描、Playwright 只读解析与外部 oracle 对拍测试）。
  - **对 ADR-010 的局部修订**：ADR-010 中「L2 必须调外部基线 `kernel_step`、每次新 `alloc` 拷贝输入、用 LKO2 `readResultToSoA` 解码、靠有界 `tree_key` 池规避 `SESSIONS` 无淘汰」的实现外壳由本条自有共享内存 ABI 取代；ADR-010 中「L2 局部增量路由、样式 ID 先注册后引用、绘制字段 `opacity`/`visibility`/`zIndex` 不进布局样式 Upsert、协议错误/RESYNC 走隔离 Full 自愈（自有绑定层限 1 次自动 Full 重试防死循环）」的原则继续有效。
  - **不变边界**：H1（`games/*` 源码只读）、H2/H3/H4（DPR/画质、Chrome golden、像素与盒容差）、H7（PolyForm Noncommercial 1.0.0 许可义务；私有仓定位已由 ADR-022 修订为公开开源仓）、H8（根仓 CI/gitlink 边界；`audit-lab` 子模块接入由 ADR-022 按用户点名另行授权）按 ADR-022 修订后执行。
- **理由与证据**：
  - **用户明确决策变更（最高优先级依据）**：用户在 MS1 阶段明确拍板「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」，直接废止立项早期 ADR-002 的「只读 adapter 不 fork、不复制 Rust 源码」约束。早期不写死 fork 是担心把 5000+ 行 `tree.js` 或 4600+ 行 `scene.js` 连死代码一起复制后失去维护边界；本条**只移植约 1.4 万行已验证的纯布局求解核心 `layout/`** 与必需的样式/输入类型，外壳 ABI 全部按 audit 自有架构重写，不继承 DOM shim、`scene.js`、`v2.rs` 协议壳或 warm/template 运行路径（`TemplateMode::Off`）。
  - **真实性能账本证明：瓶颈在外层 JS 准备与收集，不在 Rust 布局求解本身，因此移植 Rust 求解核心 + 重写外层 ABI 是正确分工**【代码实证 / 报告实测，见 `00` §5.1 与 `11-EVIDENCE-LEDGER.md` §1.1】：锁定基线历史干净窗账本（`eb90fb9`）中，冷卡组峰值 `frameMs=97.5ms` 里 `Lp=47.9ms`（其中 `prepMs` 中位 **42.6ms**），纯 `wasmMs` 仅 **5.2ms**（四块分别为 5.2 / 2.7 / 4.45 / 1.35ms），`C=collectMs` 16.4ms 与 `runCache`/`D`（`paintMs-collectMs` 22.8ms）才是其余大头。这意味着：① 外层成本（级联 `prepMs`、`collect`、`runCache`、`metaOf` 拼键）应由 audit 离线 IR、L1 槽位缓存与保留态实例批消除，**Rust 布局求解核心本身已是高效算法，应当移植复用而非重写求解器**；② 在 L2 局部布局路径上，外部 ABI 的 `alloc`+`memcpy` 拷贝、LKO2 字节帧编码与 DataView 解码、字符串 `tree_key` 与无淘汰 `SESSIONS` 是额外摩擦，收归自有 crate 后可以用持久共享缓冲和 SoA 直写彻底消掉。
  - **体积不增反降**【代码实证，主干合入后实测】：去掉 `v2.rs` 字节协议壳后，M71 自有 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` 在主干（merge `142a554`）为 **677,514 B**（SHA-256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，0 个 wasm import，23 个导出），**小于**锁定基线 `layout_kernel.wasm` 的 **733,959 B**（sha256 `28cc01e7…c526`），小 **56,445 B（约 -7.69%）**。早期 M71 分支 R1 交付时点 `bedb1c7` 曾为 672,211 B / sha256 `06989bdb…24d`（`cargo test` 39 项），经评审 R1–R4 原子性/协议/缓存修复后字节数与测试数推进至当前主干实测值。
  - **算法等价性已有实测对拍支撑**【代码实证 / 报告实测（纯 Node wasm，无浏览器）】：M71 分支最终提交 **`25fd1810a130f9a548fd27fa8f40b7ba6347e21a`（短 `25fd181`）**已通过 merge **`142a554`** 合入 `tower-base-20261224`。在主干 worktree 实跑：临时 `CARGO_TARGET_DIR` 下 `cargo test --offline` **45 passed / 0 failed**（移植自带 35 项 + 新 `audit_abi` 10 项，跑完临时目录已删、`git ls-files` 无 `target/`）；不设 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 时 `node --test test/kernel/*.test.mjs` **24 pass / 0 fail / 0 skip**（含 R2–R4 回归新增用例；早期 `bedb1c7` 时点报告记为 8 项）。早期分支交付的 12 组布局场景（block 嵌套 padding/margin、flex row/column/wrap/grow-shrink、grid fr 三列与 column-span、relative/absolute、带 advances 文本折行、百分比 border-box、inline-block 兄弟、multicol）对照锁定基线 wasm 逐盒最大误差 **0.000000px**（硬门 ≤0.05px），4 步连续增量 `updateDelta` 对基线 `sendDelta` 最大误差 **0.000000px**，故意把子项宽 +30px 的负对照检出 ≥29.9px，连续 1000 次 `updateDelta` 输入缓冲 `capacity` 恒定不变；同场景 1001 盒微基准下旧 LKO2 `readResultToSoA` 解码均摊 **0.2663 ms/帧**、自有共享 `Float32Array` `dst.set(src)` 直读均摊 **0.0236 ms/帧**（p50 0.0226ms），**读取侧提速约 11.3x（区间约 10–12x）**（微基准倍数为早期分支交付报告时点读数，仅测输出读取段，不外推为整帧加速比）。
  - **M71 最终 ABI 与增量语义要点（主干代码实证，`crates/audit-layout-kernel/src/audit_abi.rs` 与 `kernel/session.mjs`）**：① ABI 增量（`audit_step` `kind=1`）在会话树上**原地执行**（不再整树克隆会话）；任何失败（含协议错误 2 或 RESYNC）把原会话置 `awaiting_full = true` 并清空输出缓冲，后续 Delta 一律返回 RESYNC(1) 隔离，直到 Full 重建；② Full（`kind=0`）在临时新 `SessionTree` 上整树构建并布局后一次性 `SESSIONS.insert` 整树替换旧会话、写出完整快照（失败则写入 `awaiting_full=true` 隔离会话且 `output` 清空/`box_count=0`，JS 只在 `status===OK` 才 `_commitModel`，**不暴露半树或部分盒结果，保证对外原子性**）；跨帧 `subtree_cache` 与 `cache_scratch` 通过 `layout_and_write` 的 `std::mem::take` 每帧移交/写回持续保留，**增量 Delta 在视口不变时不清空 `subtree_cache`**（仅视口变化才清缓存重标全脏），纯样式 Delta 跨帧保持 `subtree_cache` 复用；③ JS 绑定 `updateDelta` 对 **status 1（RESYNC）与 status 2（PROTOCOL_ERROR）** 默认各触发**一次** `autoResync` Full 自愈重试（`_runCanonicalFull`，成功返回 `status=0`、`resyncRecovered=true`，不无限重试；`options.autoResync=false` 可关闭）；④ 非 `IS_NEW` 的未知 `node_id`（**含 `REMOVE` 记录**，因 `!exists && !(flags & IS_NEW)` 校验在 `REMOVE` 分支之前执行）返回协议错误 **2**（与基线 `RemoveSubtree` 未知节点返回 status 2 对齐），整批拒绝不残留幽灵节点；⑤ 同批多 op 与 `invalidate` 标志合并进节点 `_meta`（`includeText`/`includeParent`/`includeFirstLine`/`extraFlags` 按位合并），并以**批次前已提交快照 `committed`** 与批次后模型比较 `changed` 推导脏/变更标志，避免同批多次改写互相覆盖丢标志。
  - **自有字体度量解决跨平台 `measureText` 不一致与微信小游戏字体 API 缺口**【代码实证 / 实测（M72 已合入主干 merge `d359d8e`）】：`audit-font-shaper` wasm 仅 **105,858 B**（0 import），直接读字体二进制产出精确 advance/kern，解决 ① Windows Chrome 与 Linux/微信 Skia 因字体回退、hinting 与 `measureText` 实现差异导致的跨平台宽度不一致（M57 实测同一用例 Windows Chrome 159 与 Linux Chromium 140 原始盒宽差最高达 7.97–18px），② 微信小游戏 JSVM 无完整 DOM canvas `measureText` / 字体 API 受限的问题；产出的 `TextBundle.advances` 可直接喂给自有布局内核折行（`TextBundle` 必须带真实 `advances` 才走逐字排版），并与 `AdvanceCache`/`penRun` 共享同一度量源。本任务实测复跑 `cargo test` **7 passed / 0 failed**、`node --test test/font-shaper-rs/font-shaper.test.mjs` **7 pass / 0 fail / 0 skip**（只读系统字体 `arial.ttf`、`segoeui.ttf`、`msyh.ttc` 实测非 skip）。**边界如实说明**：M72 当前只实现直接双字形 GPOS `kern`/`kern` 表定位，不做复杂连字/contextual shaping、mark/ligature 跳过或 OpenType Device/variation delta；完整 shaping 仍按字体能力路由或回退，不能宣称覆盖全部 OpenType 整形。
- **被否替代方案**：
  - **继续只在外部 `layout_kernel.wasm` 上做 LK2/LKO2 adapter，向 typora 上游提 borrowed ABI PR**：需要上游评审与发布节奏配合、外部目录路径在独立部署与微信小游戏包内难以保证，且 LK2/LKO2 字节编解码与字符串 `tree_key` 外壳仍在；用户已明确否决「运行时强依赖外部 typora 路径」作为主路径。基线 wasm 保留作测试 oracle 而非运行时依赖。
  - **整仓 fork typora（含 `tree.js`、`scene.js`、`v2.rs`、warm/template 路径）进 audit**：把已证伪或已判死代码/协议的包袱一起搬进来，违背「算法复用、外壳按 audit 理念重写」原则，包体与维护面双输，否决。
  - **用 JS/TS 从零重写 block/flex/grid 布局求解器**：布局求解边界条件（多列平衡、grid auto placement、intrinsic 尺寸、inline 折行、bfc/float 避让）极其复杂，基线 Rust 求解器已经过 208 例判定集与大量像素对拍验证，放弃已验证算法去重写高风险且无收益（基线 `wasmMs` 本身只占小头），否决。
  - **手改移植来的 Rust 布局算法公式去对齐 Chrome 像素差**：破坏「算法与基线对拍等价」的可验证基线，让后续无法区分「ABI/桥接 bug」与「算法语义改动」；像素差异必须在样式映射、`TextBundle` 度量输入或绘制层按双门证据定位，严禁改内核算法语义凑像素。
  - **把 `target/` 构建目录或字体二进制提交进 Git / 只提交源码不提交 `dist/*.wasm`**：前者污染仓库并混入平台相关中间产物，后者导致没有 Rust 工具链的干净 clone、CI 纯 Node job 或微信打包环境无法直接实例化内核；本条明确「源码 + 锁文件 + `dist/*.wasm` 入库，`target/` 与字体二进制永不入库」，每次改 Rust 源码同步重编 `dist/`。
- **可推翻条件**：
  - **改回外部运行时内核或改换 Rust 归属形态**：只有用户本人明确拍板（如新 ADR 记录）才可推翻「布局内核与字体度量核心归 audit 自有 crate、运行期不强依赖外部 typora 仓库路径」。单纯的性能波动或单次对拍失败不构成推翻理由——自有内核与基线出现盒差时，首先检查输入样式映射（90 键 typed record / `CompiledStyle`）、`TextBundle.advances`、视口/DPR 参数与增量 op 构造，不得为了让对拍变绿去改移植算法源码语义。
  - **算法上游同步与许可证纪律不可推翻**：后续若需吸收 typora 上游 `c8b2f04` 之后的布局 bugfix，必须显式对照新 commit diff 移植对应算法改动、保留 PolyForm Noncommercial 1.0.0 与来源注释、重跑与锁定 oracle 的等价性对拍（或说明新基线差异并升 `typora-baseline.json` + 记新 ADR），不得静默手改。外部基线仓库只读不改的约束**永久有效**。
  - **二进制一致性纪律**：若重编 `dist/*.wasm` 与源码行为不一致或漏提交 `dist/`，视为构建交付未完成（CI/合并前检查拦截）；`target/` 与字体二进制文件入库禁令不可推翻。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §2（Rust 内核自有化与只读 oracle 关系）与 §3 H7；[`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §4/§5；[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)（M71/M72 与 MS1 状态）；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)（M71/M72 实测证据）；[`../README.md`](../README.md)「Rust 自有 crate 构建与直接使用」；[`../AGENTS.md`](../AGENTS.md) Rust crate 纪律；ADR-002、ADR-004、ADR-010、ADR-012；`audit/typora-baseline.json`。
> 后续注记：M71 已合入主干（merge `142a554`，分支最终提交 `25fd181`，wasm **677,514 B** / sha256 `f43bf2e2…7c6`，`cargo test` **45/45**），M73 已合入（merge `7cc4dcb`）并生成正式六道闸报告于 `reports/ms1/`；上文 H7「私有仓」表述与公开可见性相关约定由 **ADR-022** 修订（PolyForm Noncommercial 1.0.0 许可证义务、外部基线只读与不改算法语义凑像素等约束继续有效）。

---

## ADR-022：audit 开源发布（GitHub 公开仓）与许可证对齐主仓

- **状态**：已批准（用户于 MS1 收口阶段明确拍板）。
- **决策**：
  1. **`Fzcpp/audit` 与 `Fzcpp/audit-lab` 由私有改为 GitHub 公开仓（public）**：引擎仓 `Fzcpp/audit`（`https://github.com/Fzcpp/audit`）与看板仓 `Fzcpp/audit-lab`（`https://github.com/Fzcpp/audit-lab`）托管可见性均由 private 改为 **GitHub 公开开源仓（public）**，默认分支均为 `main`。任何人可公开查看、clone 与在非商业许可范围内使用。
  2. **许可证保持 PolyForm Noncommercial 1.0.0，与 lowpoly-game 主仓 `LICENSE` 正文完全一致**：许可证不变，仍为 **PolyForm Noncommercial 1.0.0**（`package.json` `license` 字段 `PolyForm-Noncommercial-1.0.0`），`audit/LICENSE` 正文与 `lowpoly-game` 主仓 `LICENSE` 正文完全一致。`package.json` 的 `private: true` **仅用于防 `npm publish` 误发**，不代表仓库私有：**不发公共 npm 包、不为 `audit` 仓单独开启 GitHub Pages**（看板展示经 `audit-lab` 接入总站 `main` 后由总站统一 Pages 承载）。
  3. **`audit-lab` 经用户明确点名以 `games/audit-lab` 子模块登记进 lowpoly-game 总站 `main` 分支**：用户明确点名授权将 `audit-lab` 以 **`games/audit-lab` 子模块（gitlink mode `160000`）**形式接入 `Fzcpp/lowpoly-game` 的 `main` 分支并上线总站看板（类比 `games/switch-lab`）。**M74 当时基于「私有仓未接入总站」写下的「不在根仓 `.gitmodules` 登记、不建 `games/audit-lab` gitlink、不挂根仓 `main`」约定就此更新**（本条相应修订 ADR-016 中 `audit-lab` 不挂根仓 gitlink 的条款与 ADR-003/H8 对 `audit-lab` 的适用范围）。注意边界：**`audit` 引擎本体仍不进根仓 `main`、不挂 `audit` gitlink**（ADR-001/003 对 `audit` 引擎的双历史镜像与根仓 `audit/**` 普通文件边界继续有效）；`tower-base-20261224` 本地 Tower 跟踪线上 `audit-lab/**` 仍保持普通目录文件（mode `100644`），worker 严禁在 Tower 分支自行 `git add` 出 `160000` gitlink 或自行 push 根仓。根仓 `games/audit-lab` 子模块的 gitlink bump、合并进 `main` 与推送上线由 Chief 按根仓发布纪律（先确认 `Fzcpp/audit-lab` 目标提交已推送远端，再 bump 根仓 gitlink 合入/push `main`，等 `Deploy game hub` CI 通过）执行。
  4. **本条修订范围与继续有效条款**：ADR-001 的「私有仓」定位、`00` H7 中的「私有」表述、`AGENTS.md`/`README.md` 中「保持 private、不公开发布」条款由本条修订。但以下约束**全部继续有效、不因公开开源而放宽**：① **密码/私钥/token 永不入库**（含 `.env`、文档、测试夹具、日志、提交信息、截图与对话输出）；② **远端查询与推送凭据纪律**（统一走带 token 的 GitHub API 与临时 `http.extraheader` 推送，防凭据混乱与 Windows 凭据弹窗，worker 不直接 push）；③ **PolyForm Noncommercial 1.0.0 许可证义务**（严禁商业用途/商业交付，移植文件继续保留 PolyForm 与来源注释）；④ **不改外部基线仓库与游戏源码约束**（`typora-wt-audit` 永久只读、`games/*` 游戏源码不改、外部 typora 工作树不写产物）与字体二进制不入库纪律。
- **理由与证据**：
  - **用户明确拍板（最高优先级依据）**：用户在 MS1 收口阶段明确拍板「`Fzcpp/audit` 与 `Fzcpp/audit-lab` 均已在 GitHub 改为公开开源（public），许可证 PolyForm Noncommercial 1.0.0 与主仓 `lowpoly-game` 的 `LICENSE` 正文一致；`audit-lab` 已按用户明确点名接入 `lowpoly-game` 总站 `main` 分支（`games/audit-lab` 子模块，属用户授权的根仓变更）」。ADR-001 自身的可推翻条件即写明「只有在用户明确点名改变发布拓扑（例如公开仓或并入某仓）时才可推翻 ADR-001/003 中的托管位置」，本条正是该条件的触发。
  - **远端公开状态与许可证一致性已实证核对【代码实证 / API 实测】**：收口回填时用带 `Authorization: Bearer $GITHUB_TOKEN` 的 `GET /repos/Fzcpp/audit` 与 `GET /repos/Fzcpp/audit-lab` 实测返回均为 **`private: false`、`visibility: "public"`、`default_branch: "main"`**（GitHub `license.spdx_id` 对 PolyForm 返回 `NOASSERTION` 属 GitHub 自动识别器不收录该许可证的正常现象，以仓库 `LICENSE` 文件为准）。`audit/LICENSE` 与根仓 `LICENSE`（git blob `1a71cb64397535482ff19542d1093c0d4a6442d0`）去除 CRLF 后 **4,563 字节逐字节完全相等**，SHA-256 均为 **`ffcca38841adb694b6f380647e15f17c446a4d1656fed51a1e2041d064c94cc8`**。API 查询时点远端 `Fzcpp/audit` `main` HEAD 为 `024eb34`、`Fzcpp/audit-lab` `main` HEAD 为 `7caae66`（后续随 Chief 镜像推送推进）。
  - **`games/audit-lab` 子模块接入根仓的执行事实与边界【代码实证】**：根仓本地分支 `feat/register-audit-lab-hub` 提交 **`60dca786a7771026e39e5f3ee184c83a6e337af1`**（`feat(hub): register audit-lab dashboard and link open-source audit engine`）已新增 `.gitmodules` `[submodule "games/audit-lab"]`（`url = https://github.com/Fzcpp/audit-lab.git`）与 `games/audit-lab` gitlink（`160000`，指向 `7caae66b50aa85fdf8a185f1a45871d9fd7b86d1`，与 `Fzcpp/audit-lab` `main` HEAD 一致），并在根 `AGENTS.md`/`README.md` 登记入口。该分支随后已通过 PR #35（squash merge 提交 **`a2badccf68b13d407f9589c40ebe47617ca773d2`**，分支提交 `60dca78`）合入远端 `Fzcpp/lowpoly-game` `main`，GitHub Actions `Deploy game hub` 已部署成功：远端 `main` 的 `games/audit-lab` 为 gitlink `7caae66b50aa85fdf8a185f1a45871d9fd7b86d1`，线上地址 `https://fzcpp.github.io/lowpoly-game/#/game/audit-lab` 已通过真实浏览器冒烟验证（评审后由 Chief 更新本时点说明）。
  - **公开仓不改变非商业许可与保密红线**：PolyForm Noncommercial 1.0.0 本身就是允许公开源码查看/非商业使用、限制商业用途的许可证（typora PR #278 亦采用同许可证且 `Fzcpp/typora` 公开），公开仓与非商业许可完全兼容；而公开仓意味着任何人可读，**密码/私钥/token、字体二进制、原作 SWF/反编译产物**一旦推上公开仓泄露面更大，因此凭据纪律与不入库红线不仅不能放松，反而比私有仓时期更须严格执行。
  - **公开仓统一带 token 查询/推送的工程理由**：公开仓不带 token 虽可匿名读取，但 Windows 下裸 `git ls-remote`/`git fetch` 命中凭据管理器旧凭据或网络/仓库路径配置时仍可能弹出 Git Credential Manager 登录框卡住非交互 agent，且匿名 API 速率低、易与本机其他 GitHub 账号凭据混淆；统一走带 token 的 REST API 与临时 `http.extraheader` 是为了**避免凭据混乱与交互弹窗**，而不是因为公开仓必须带 token 才能读。
- **被否替代方案**：
  - **继续保持 `Fzcpp/audit` 与 `Fzcpp/audit-lab` private 闭源**：违反用户收口阶段明确拍板的开源决定；用户已亲自在 GitHub 将两仓改为 public，继续按私有仓写规则会造成文档与线上事实脱节。
  - **借转公开仓把许可证改成 MIT / Apache-2.0 或放宽商业使用限制**：未经版权清查与用户许可变更批准；本仓大量移植/改编自 typora `c8b2f04`（PolyForm Noncommercial 1.0.0），必须维持 PolyForm Noncommercial 1.0.0 并与主仓 `LICENSE` 正文一致。
  - **把 `audit` 引擎本体也一并挂成根仓 `main` 的 gitlink 子模块、或把 `audit/**` 普通目录合入根仓 `main`**：混淆了 `audit-lab`（用户点名接入总站看板）与 `audit`（独立引擎仓、Tower 分支普通目录 + Chief 镜像独立 git 历史）的不同托管定位，会触发非授权的根仓构建与历史混乱；本条只放开 `audit-lab` 子模块接入。
  - **为 `audit` 仓单独开启 GitHub Pages 或发布公共 npm 包，或去掉 `package.json` `private: true`**：违反「不单独开 Pages、不发公共 npm 包」约束；去掉 `private: true` 还会失去 `npm publish` 防误发护栏。`audit-lab` 看板页面经根仓 `games/audit-lab` 由总站统一构建部署，不需要也不允许 `audit` 仓单开 Pages。
  - **仓库公开后放开 token 查询/推送或允许 worker 直接 push `main`**：公开仓同样严禁明文 token 入库与裸跑无认证 `git` 网络查询触发弹窗，worker 直推会绕过 Tower 评审与 Chief 统一镜像发布纪律。
- **可推翻条件**：
  - **托管可见性与 `audit-lab` 根仓接入拓扑**：只有**用户本人**明确拍板（并以新 ADR 记录）才可再次改变 `Fzcpp/audit`/`Fzcpp/audit-lab` 的公开/私有状态或调整 `games/audit-lab` 与总站 `main` 的接入方式；agent 之间不得投票改回私有或擅自扩大 gitlink 范围到 `audit/` 本体。若用户未来要求将 `audit` 引擎也接入根仓 `main`/`origin/main`，须另行明确拍板并按 ADR-003 的根仓 CI/Pages 评估执行。
  - **许可证变更**：变更 PolyForm Noncommercial 1.0.0 必须经用户本人明确批准，并重新做代码来源版权清查（尤其确认移植自 typora `c8b2f04` 的代码许可兼容性）；在此之前许可证与主仓 `LICENSE` 正文一致性不可由 agent 修改。
  - **不可推翻的安全与外部边界**：密码/私钥/token 永不入库、远端认证查询与临时 `http.extraheader` 推送纪律（`GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`）、worker 不直接 push 远端、`package.json` `private: true` 防 npm 误发护栏（除非用户明确要发 npm）、字体二进制与 SWF/反编译资料不入库、`typora-wt-audit` 与 `games/*` 只读不改——以上条款对 agent 不可推翻，不因仓库公开而失效。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) H7/H8；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)；[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md) §1；[`../README.md`](../README.md) §6；[`../AGENTS.md`](../AGENTS.md) §3/§4/§5A；ADR-001、ADR-003、ADR-016、ADR-018、ADR-021。
> 后续补充（gitlink 与 PR 时点更新）：数据/gitlink bump **PR #36**（merge commit **`3812df335ebcfffab81eef23b3d337df66a31f9b`**，squash 分支提交 `216ffe7`）亦已合入 `Fzcpp/lowpoly-game` `main`；本 ADR 核对时点根仓 `origin/main` HEAD 为 `3812df335ebcfffab81eef23b3d337df66a31f9b`，其 `games/audit-lab` gitlink 指向 **`da25afc0bd7e23b0074b3fa3fbc6705d1cbd8241`**（上方 `7caae66` 为 PR #35 接入时点快照）。持续自治推进安排另见 ADR-023。

---

## ADR-023：用户 MS1 审核前明确转为持续自治高并行推进授权（取代方案 A 停机等待条款）

- **状态**：已批准（用户在 MS1 停点收口完成后、出差前明确下达的新指令；记录于本 ADR 时由主管（Chief）如实转录，不伪造逐字引号外的措辞）。
- **背景与指令演进**：
  1. **历史方案 A（阶段性停点安排，已被本条局部取代）**：MS1 收口阶段用户曾拍板方案 A——在途任务合并 + M73 MS1 六道验收闸报告落盘 + M74 文档 ADR 同步后，**全部开发 Agent 停下等待用户审核**，未经用户拍板不开启下一阶段新方向（当时记录于 `09` §1.2/§4/§5 与 `AGENTS.md` §2B.7 等文档）。该安排随 M71（merge `142a554`）、M73（merge `7cc4dcb`）、M74（merge `69c267d`）、M75（merge `61554b2`）与 M76（merge `16e6763`）收口合入而完成其阶段性使命。
  2. **用户新指令（出差前明确授予持续自治权）**：用户在 MS1 停点完成后、出差前向主管明确指示（本 ADR 转录的 verbatim 原话片段）：「**全权负责推进，并且要高并行，充分利用 kimi tower 技术，来推进咱们audit的开发。不要在里程碑停止什么的，在我回来之前，一直推进，不要停。你作为这个项目的主管，统筹一切**」。核心授权短句为「**全权负责推进……不要在里程碑停止什么的，在我回来之前，一直推进，不要停**」，并明确由主管「**作为这个项目的主管，统筹一切**」。
- **决策**：
  1. **取消「MS1 后全部 Agent 停机等待用户审核、未经拍板不开新方向」的暂停条款**：自本指令生效起，audit 进入**用户授权的持续自治高并行推进阶段**，在用户回来之前持续推进、不在里程碑停点停机等待；由主管（Chief）统筹路线优先级、并行任务拆分、scope 分配、Tower worker/reviewer 编排与发布同步。`09` §5 所列原「待用户拍板候选方向」（自有内核接入 `mountIR`、干净窗方法改进、M2 opt-in 真游戏接入、文字光栅与字体度量统一等）及后续延伸方向，均纳入主管统筹下可持续立项推进的范围，不再以「未经用户拍板不开工」阻塞。
  2. **仅取代暂停条款，不放宽方案 A 与宪章中的任何质量/证据规则**：MS1 六道验收闸（`tools/ms1/run-ms1-audit.mjs` 与 `reports/ms1/`）作为纯 Node 工程自检与证据汇总工具继续有效并保留；M0b/M1/M2/M3 既定硬门数值与方向（`windowValid=true` 干净窗、冷挂载 `frameMs ≤20ms`、L1 `kernel_step=0`/`measureText=0`/单槽 `≤0.05ms`、盒 `≤0.5px`、`paintMax=0.005`/`blobMax=16`/`inkMax=0.5`/`inkMassMax=0.15`、内部 `delta>4=0`/`maxDelta≤2`、Chrome 同源码 P0 100%、wx 四层证据等）、**硬门不放宽**原则、**诚实证据口径**（区分局部白名单夹具/纯 Node 对拍/远端非正式参考窗与整体正式硬门，不篡改历史 `windowValid=false` 账本）继续全面有效。
  3. **后续模块合入沿用既有工程纪律（不因自治授权而绕过评审或边界）**：
     - **Scope 与工作树隔离**：worker 只在分配的 Tower worktree（`.tower/worktrees/wt-N`）工作，只改 mission `Scope` 白名单内文件；`games/**`、外部只读基线 `typora-wt-audit`（`c8b2f04`）、其它 typora 工作树与根仓非授权文件保持只读（H1/H8；`audit` 引擎本体仍不进根仓 `main`、不挂 `audit` gitlink、不单独开 Pages，见 ADR-003/022）。
     - **独立评审与 Tower 合并**：worker 明确 pathspec 本地 commit（禁 `git add -A`/`git commit -a`/`git add -f`），不 push，调用 `tower.complete` 交独立 reviewer 评审，通过后合入本地集成分支 `tower-base-20261224`；503/断流保留 worktree 半成品接续（ADR-020）、subagent 默认继承模型不显式传死 model 名继续执行。
     - **公开仓统一同步与凭据安全**：worker **不直接 push** `Fzcpp/audit`、`Fzcpp/audit-lab` 或 `Fzcpp/lowpoly-game`，不自行开 PR 或 bump 根仓 gitlink；由主管（Chief）按统一镜像/发布流程把已合入 `tower-base-20261224` 的 `audit/`、`audit-lab/` 子树同步推送到公开仓 `Fzcpp/audit` / `Fzcpp/audit-lab`，`games/audit-lab` 子模块 gitlink 与根仓 `main` 更新亦由 Chief 按根仓发布纪律执行（先确认子仓提交已推远端、等 `Deploy game hub` CI 通过）。远端查询/推送继续统一使用带 token 的 GitHub REST API 与临时 `http.extraheader`（`GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`），token/密码/私钥与字体二进制永不入库（H7/ADR-022）。
     - **浏览器与资源纪律**：浏览器/像素/计时门只在任务单明确授权时运行，严格遵守本机 `.team/slots`（≤2 活跃槽）与 `.team/chrome.lock`（独占计时排空、rename 释放）或腾讯云 `audit-tencent`（单 Chromium、`/usr/local/bin/audit-with-browser-lock` 串行锁、跑完清理）规范；纯 Node 全量 `npm test`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT` 时要求 0 fail）是每次代码交付必跑门。
     - **Rust 自有 crate 纪律**：按 ADR-021 保留 PolyForm Noncommercial 1.0.0 与 `c8b2f04` 出处注释、不改移植算法语义凑像素、每次改 Rust 源码同步重编并提交 `crates/*/dist/*.wasm`、`target/` 与字体二进制永不入库。
- **被推翻/修订关系**：
  - **正式取代**：用户 MS1 方案 A 中的「④ 全部开发 Agent 暂停等审核」以及 `09`/`11`/`README`/`AGENTS` 中「MS1 后全部开发 Agent 停下等用户审核、下一阶段方向未经用户拍板不得开工」的暂停性表述（历史原文作为决策演进记录保留并加 ADR-023 交叉注记）。
  - **明确保留**：方案 A 的「① 现有任务合并 → ② MS1 六道验收闸自检报告 → ③ 文档与 ADR 同步」已完成成果与六道闸工具本身；`00` H1–H8 硬边界（含 ADR-021/022/023 已修订子项）、ADR-005 内建 `<50%` 自动收缩门等**质量止损规则中不依赖「等用户拍板才继续推进」的部分**（灰区裁决、涉及改 H1–H8 边界的推翻权仍归用户或按各 ADR 明确归属执行；日常路线优先级与工程迭代由主管依 ADR-023 统筹拍板）。
  - **边界说明**：本条是用户本人在出差前授予的持续自治推进授权，有效期至用户回来收回或变更授权为止；用户保留随时调整方向、叫停某路线或收回授权的最高权力。
- **理由与证据**：
  - **用户原话直接变更阶段安排**：用户原话明确包含「不要在里程碑停止什么的，在我回来之前，一直推进，不要停」，直接针对并废止了里程碑后停机等待机制；同时点名「高并行」「充分利用 kimi tower 技术」「你作为这个项目的主管，统筹一切」，明确了推进方式（Tower 高并行）与责任人（主管统筹）。
  - **自 142a554 以来的实际执行已印证该模式**：在主管统筹与 Tower 高并行下，`142a554..tower-base-20261224` 已持续合入 M76（merge `16e6763`，ADR-022 与收口报告回填）、M84（`fc12520` 远端 Linux 验证）、M87（`e76df34` 跨平台路径自包含修复）、M85（`0ddb4f5` wx 包体门）、M81（`9b90782` AIR1→M20 桥）、M92（`75c7a20` CSS 编译器测试 flaky 治理）、M77（`82dafdf` DOM 桥 textOnly/emptyClear 快路径）、M86（`2d30d3b` 9 款安全巡检工具）、M91（`7a49e7e` 固定外框 L1）、M94（`0009cae` DirtyTracker 增量缓存）、M90（`fe09096` 白名单文字 L1 像素门）、M78（`5ef7425` `mountIR` 接自有内核）、M93（`b31112b` 并发计时测试稳定）、M79（`48c0ab2` FontShaper L1 桥）、M96（`ee75ff2` `.rfa1` 离线预烘）、M83（`91a1ce7` `segmented-median-v2` 探针方法）、M88（`294d0bc` opt-in 组件管理与 P0 轨迹对拍器），以及 `0e09f84`/`e6790a5` 两次 `audit-lab` 数据同步，全部经过 worktree 隔离、独立评审后 merge 合入，未因 MS1 停机而中断，也未放宽任何硬门（M34 历史两次 `windowValid=false` 账本原样保留）。
- **被否替代方案**：
  - **继续坚持 MS1 后全部停机等待用户回来**：直接违背用户「在我回来之前，一直推进，不要停」的最新明确指令，浪费出差窗口期并行研发时间，否决。
  - **把「持续自治推进」误读为「硬门可放宽 / 原型可当正式达标 / worker 可直推公开仓」**：违背用户一贯的诚实证据与质量优先原则（`00` H3–H5、ADR-011/014/021/022），且会污染已公开开源仓库，明确否决。
- **可推翻条件**：只有**用户本人**明确指示（回来审核后调整授权、恢复里程碑停点或改变主管授权范围）方可推翻或修改本条的持续自治安排；agent 之间不得投票提前终止或扩大该授权到用户未许可的根仓/游戏仓改动。硬门阈值、诚实证据口径、凭据与许可证红线不因本条失效，其变更仍须满足各自 ADR 的可推翻条件。
- **关联**：[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §4/§6；[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) §4.3/§8；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §1.1–§1.2/§5；[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)；[`../README.md`](../README.md) §1/§9；[`../AGENTS.md`](../AGENTS.md) §2B.7/§7/§8；ADR-001、ADR-003、ADR-011、ADR-012、ADR-015、ADR-018、ADR-020、ADR-021、ADR-022。

---

## ADR-024：M2 正式门四个开放问题的主管裁决（显式排除披露、opt-in 培训臂选款、正式运行内录制轨迹、单一干净窗完成）

- **状态**：已批准（主管对 M338（M2 正式门 readiness survey）留下的四个开放问题作出的裁决；本条由 M341 docs 同步批按裁决原文转录登记，数字以 `11` §14.62 与 M338 dry-run 产物（wt-338 `out/m338/dry-run-results.json`，16/16 校验全过）实查为准）。
- **背景**：M338 盘点 M310 远程 sweep（9/9 原生确定与桥臂一致、`pageErrors` 0）到 M2 正式门的结构差 G1–G10（参考窗 schema、计时缺失、远程非干净窗、快照比较不含事件、桥臂非 IR 渲染、无冷卡组计时臂、无正式门 schema/evaluator 等），正式门工作量估算 8–13 人日【估算/推断】；四个问题需主管拍板后才能冻结正式门执行口径。
- **决策（四裁决）**：
  1. **显式披露排除**：`random-dice` 的 `#floaters` 子树与 `timerText`/`timeText` 活字段作为正式范围的排除项**显式披露在案**（沿 M310 声明的 per-game 忽略区与 live 字段披露口径：几何口径不变、全局 `ignoreRects=false` 不变）；排除必须随正式报告一并披露，不得静默过滤后宣称全量一致。
  2. **opt-in 培训臂选款**：正式运行的 opt-in（IR 渲染）培训臂首选 **`clash-royale` + `boxhead`** 两款；9 款游戏 `pageerror` 全扫（正式报告须含 9 款全扫结论，任一款非零即如实登记）。
  3. **正式运行内录制事件轨迹**：事件轨迹在正式运行内录制（同源码双跑内采集回调/事件序列），不以离线回放或轨迹比较器模拟替代正式证据（`src/opt-in` 的纯 Node 轨迹比较器仍属组件证据，不冒充正式运行轨迹）。
  4. **单一干净窗完成**：计时（冷卡组 `frameMs`/`wallToSettled`）+ P0 双跑 + 9 款扫在**单一 `windowValid=true` 干净窗**内完成（持独占锁、outerMeta 原始证据完整、自报不采信，见 M334 dry-run 三态 fail-closed 实证）。
- **理由与证据**：
  - **裁决 1** 以 M310/M338 已披露口径为据（D6/D7：`ignored=["random-dice #floaters"]`、`liveFieldNames=["battleState.timerText","hudState.timeText"]`，几何比较口径未放宽）：把隐性过滤改为显式披露，排除范围可审计。
  - **裁决 2** 以培训臂需真实 IR 渲染覆盖选款：`clash-royale`（卡牌 HUD/事件最密）+ `boxhead`（3D 场景与菜单流）覆盖两类主流轨迹形态；9 款全扫沿 M86/M310 口径防选款偏差。
  - **裁决 3** 以 M338 D4/D15 为据：现有比较为 DOM 快照口径、事件语义不在比对内，opt-in manager 从未接入双跑臂；正式轨迹必须内录。
  - **裁决 4** 以 M334 dry-run 为据：evaluator 对自报窗、历史 outerMeta 冒用均 fail-closed，只有单一干净窗原始证据可采信；分窗拼凑会被正式门 schema 拒收（`window-not-outer-meta-verified`/`self-reported-window-conflict`）。
- **被否替代方案**：
  - 把 `#floaters`/活字段过滤写成全量一致的静默口径：掩盖排除范围，否决（改为显式披露）。
  - 用远程 sweep 报告口径（Linux Chromium 140、非干净窗、快照比较）冒充 M2 正式门：违反 `00` H3 证据分层与 M1 正式门先例（M334），否决。
  - 以纯 Node drill（M340）或轨迹比较器代替正式运行内录制与干净窗负例：钻具为负例工具证据，不等于正式窗证据，否决。
- **可推翻条件**：四裁决中任一项的变更须由主管（用户在 ADR-023 授权框架内）明确改判并留痕；agent 不得自行扩大排除范围、改选培训臂款目或拆分干净窗。硬门数值（`06` M2 口径）不因本条放宽。
- **关联**：[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) M2 硬门；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.20；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.62；ADR-011（Chrome 同源码 Oracle）、ADR-018（腾讯云隔离）、ADR-023（持续自治授权）。

---

## ADR-025：用户 2026-12-26 修订——最终目标改用微信小游戏合集、boot 引擎级零模板内核编译预热与正式验收平台（定向覆盖 M259 裁决与 `06` §2.4.1/§2.4.2）

- **状态**：已批准（用户本人 2026-12-26 拍板；由 M422 文档修订任务按用户原话与裁决转录，`06` §2.4.3 为执行细则单一事实源）。
- **背景**：用户 2026-12-26 明确**最终产品面向微信小游戏平台**，并确认 **Liftoff 惰性编译等内核首次编译属引擎级 boot 成本**、不同界面/分包游戏共用这一次耗时，应扣除后看冷挂载是否 <20ms。据此对 2026-12-25 §2.4 拍板与 M259「inert 预热禁止」裁决作口径修订：定向放宽 M259 对内核编译预热的禁令，把最终目标定为微信小游戏合集，并把正式验收环境由本机 Windows Chrome 159 + AMD D3D11 改为微信小游戏平台。
- **决策（五点）**：
  1. **最终目标 = 微信小游戏合集**：主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏**共享同一 JSVM 与同一内核实例**，**不得每分包重复打包/实例化 wasm**。
  2. **允许 boot 阶段做引擎级、零模板数据的「内核编译预热」**：只触发 kernel 函数的 **Liftoff 编译**，不接触任何模板、IR 或被测数据；耗时单列 **`bootPrewarmMs`** 分项（至少拆分 wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载），**不计入**每款游戏的冷挂载 ≤20ms 门。**M259 关于 inert/placeholder 预热禁止仅对「模板/被测数据相关」调用维持**；引擎级零模板内核编译预热按本裁决允许。
  3. **模板/组件级预热仍一律禁止**：`mountTree`、真实模板的 `audit_step` 工作、style/text 编码、`drawPlan` 构建、组件池/实例池/缓冲预分配、glyph atlas、模板布局/绘制/字形/纹理预热**都在门内**，不得前置到 boot 或计时外。
  4. **冷挂载门计时与统计量**：boot 预热完成后**每款分包游戏首次挂载**的保守 **`max(frameMs, syncMs)` ≤20ms**；**若某游戏首次触发尚未编译的 kernel 函数，其增量编译计入该次挂载并披露**。
  5. **正式验收环境改为微信小游戏平台**：**L4 真机性能为准**，**L3 微信开发者工具模拟器**作功能/行为佐证且**模拟器数字不作性能门**；保留 **L1 静态 / L3 / L4** 分层证据与 **`[L3-模拟器]`/`[L4-真机]`** 标签。本机 **Windows Chrome 159 + AMD D3D11** 改为**开发期参考/先行预检环境**，不再作最终正式门环境；历史报告口径**不回改，只追加修订注记**。
- **与既有裁决的覆盖 / 维持关系**：
  - **定向覆盖 M259 裁决（2026-12-25，记录于 `06` §2.4.1 的 M259 注记与 `09` §7.11/`11` §14.45）**：M259 当时把「boot 用 inert placeholder 模板预调 `audit_step` 预热内核/JS 路径」与「JS inert-path rehearsal」均判为禁止项；本条将 **inert/placeholder 预热禁止仅对「模板/被测数据相关」调用维持**（placeholder 模板预调 `audit_step`、真实模板的 `audit_step` 工作、接触模板/IR/被测数据的预热仍禁止；以空/惰性路径预演计时内 JS 被测路径的 rehearsal 亦非本条允许的引擎级内核编译预热），**明确允许引擎级零模板内核编译预热**（只触发 kernel 函数 Liftoff 编译）。M259 的其余内容（不放宽 ≤20ms、A/B/C 立项优化方向）维持不变。
  - **修订 `06` §2.4.1「允许的预热范围 / M259 裁决注记」**：允许范围在原有 wasm compile/instantiate、FontShaper/字体、WebGL/shader、模块加载之外增列引擎级零模板内核编译预热；`bootPrewarmMs` 分项清单相应包含「内核编译预热」。**禁止项（`mountTree`、`audit_step`、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas、模板布局/绘制/字形/纹理预热）与「模板级预热点为 0 / 被测模板工作前置判 invalid」原样维持**。
  - **修订 `06` §2.4.2 正式门环境定位**：原「M1 正式门与 official golden 固定为本机 Windows Chrome 159 + AMD D3D11」的**正式门环境**定位由本条改为微信小游戏平台（L4 真机性能为准，L3 模拟器作功能/行为佐证且模拟器数字不作性能门）；本机 Windows Chrome 159 + AMD D3D11 降为开发期参考/先行预检环境。golden 仍只来自原版官方 Chrome（`06` §2.1 Oracle 总原则不变），历史报告口径不回改、只追加修订注记。
  - **维持**：`max(frameMs, syncMs)` ≤20ms 门值与 `06` §2.3/§8 其余全部数值硬门（L1 `kernel_step=0`/`measureText=0`/单槽 ≤0.05ms、盒 ≤0.5px、`inkMassMax=0.15`、内部 `delta>4=0`/`maxDelta≤2`、GL 四档 ≤40/≤120/≤45/≤100、`drawMs` ≤2.2/≤1.0ms 等）原样不放宽；ADR-012 对 manifest prewarm / Live Self-Warm / 模板与组件预热 / `TemplateCache` warm 的禁止继续有效（本条只新增引擎级零模板内核编译预热这一例外）；ADR-023「硬门不放宽、诚实证据口径」继续有效；ADR-024 的 M2 四裁决与 M2 数值口径不被本条改动；**M1 整体未通过现状与历史 `windowValid=false` 账本不回改**。
- **理由与证据**：
  - 用户原话确认最终产品面向微信小游戏平台，并确认 Liftoff 惰性编译等内核首次编译属引擎级 boot 成本、不同界面/分包游戏共用这一次耗时，应扣除后看冷挂载是否 <20ms【用户裁决】。
  - 内核 wasm 在微信小游戏合集形态下由主包一份引擎与内核实例服务所有分包游戏（`07` §3.2 主包 `require` 模块缓存语义、§3.3 分包 JS 常驻与 `bootToken` 代次守卫、§9.4 后续接 wx 工程要求）：若每分包重复打包/实例化 wasm 或把首次 Liftoff 编译计入单款游戏冷挂载，同一份引擎级一次性成本会被重复计入每款游戏，口径失真【估算/推断，机制与平台约束见 `07`】。
  - 本裁决只改口径与平台定位，不改代码、不改任何硬门数值；`06` §2.4.3 落地执行细则，历史节只追加引用不回改。
- **被否替代方案**：
  - 每分包重复打包/实例化 wasm：与「主包一份引擎与内核、各分包共享同一 JSVM 与同一内核实例」的最终目标冲突，否决。
  - 继续把内核首次 Liftoff 编译计入每款游戏冷挂载 ≤20ms 门：内核编译是被多款分包/界面共用的引擎级 boot 成本，应扣除后单独披露，否决。
  - 借「引擎级预热」之名把模板/组件级预热（`mountTree`、真实模板的 `audit_step` 工作、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas、模板布局/绘制/字形/纹理预热）移出计时：明确仍在门内并判 invalid，否决。
  - 继续以本机 Windows Chrome 159 + AMD D3D11 作最终正式门环境：最终产品面向微信小游戏平台，正式验收环境应改为微信小游戏平台，否决（保留其开发期参考/先行预检定位）。
- **可推翻条件**：仅用户本人可改判本条；agent 不得借本条把任何模板/组件级预热移出计时、不得把 `bootPrewarmMs` 混入冷挂载读数或省略分项披露、不得放宽 `max(frameMs, syncMs)` ≤20ms 与其余数值硬门；不得据此把「每分包重复打包/实例化 wasm」重新引入。正式验收环境的未来变更须由用户本人或用户明确授权的发布决策留痕。
- **关联**：[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) §2.4.3（2026-12-26 修订节，单一事实源）、§2.3/§4.1/§4.3/§8 对齐引用；[`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §8.2/§8.3.1/§9.4/§10；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.11（M259 历史记录，不回改）；[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.45（M259 历史记录，不回改）；ADR-012（prewarm 禁止）、ADR-023（持续自治与硬门不放宽）、ADR-024（M2 四裁决）。

---

## 附：ADR-001 ～ ADR-025 速查表

| ADR | 决策一句话 | 核心依据锚点 | 最关键可推翻信号 |
|---|---|---|---|
| ADR-001 | 私有 `Fzcpp/audit`（私有定位已由 ADR-022 修订为公开开源仓）+ PolyForm Noncommercial 1.0.0 + Tower 本地普通目录跟踪 + Chief 镜像独立历史 | `typora-wt-audit/LICENSE:1`、`c8d1260`；PolyForm 非商业许可 | 用户指定改托管拓扑（公开/私有与许可证变更权属用户，私有定位已由 ADR-022 修订） |
| ADR-002 | `typora-baseline.json` 锁 `c8b2f04` + `wasm` sha256；四级路径解析；基线只读参照（「不移植 Rust / 仅外部引用 wasm」已被 ADR-021 修订） | 基线 commit/wasm 实测；`--git-common-dir` 在 worktree 实跑验证 | M1 证明纯外部 ABI 受限于 alloc 拷贝/LKO2 输出且上游最小接口 PR 落地后升锁定指针 |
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
| ADR-013 | M0b 原版 Chrome DOM 采样验证运行时模板覆盖与 L1/L2 优先级；双分母报告 + 同值短路优先 | clash 18/18、boxhead 15/15 PASS；componentMatched 98.74% 节点；`--p` 7230/571；M34 干净窗计时另测 | 正式 harness 证探针显著改变写入行为时校准收益；variantId 组合爆炸时局部降级 keyed reconcile |
| ADR-014 | 矢量实例批直绘 + 参数纹理取代 FBO 段缓存主路径；M21 draw=6 已证低 draw，像素尖刺与 L1 计时留门 | M21 draw 6、单帧 7 次 bufferSubData/112B；但 maxDelta 186/166 未过像素门、0.106ms 含插桩非 ≤0.05ms 达标 | 证明 MSAA stencil 与解析 AA 不可调和且 SDF/局部方案双 DPR 像素门全过时按 ADR-009 评审；绝不回退段缓存 |
| ADR-015 | 全链路 LF 规范字节：`.gitattributes`（`* text=auto eol=lf`）+ 读取/哈希前 `replace(/\r\n?/g,'\n')` 双保险 | Windows `core.autocrlf=true` 检出 CRLF 致跨平台字符串/sha256 漂移；`audit-lab/.gitattributes` 已落地 | agent 不可推翻；特殊 CRLF 夹具仅限具体路径显式声明 |
| ADR-016 | `Fzcpp/audit` 与 `Fzcpp/audit-lab` 双仓 + 外层普通文件/内层 `.git` 双轨（私有定位与 `audit-lab` 不挂 gitlink 约定已由 ADR-022 修订：`audit` 本体仍不挂 gitlink，`audit-lab` 经用户点名挂 `games/audit-lab`） | `git ls-tree` Tower 分支两目录均 `040000 tree`；裸 `git ls-remote` 触发登录弹窗（改走带 token API） | 托管拓扑仅用户可改（已由 ADR-022 修订公开与 `audit-lab` 接入）；同步漂移 ≥2 次改强制 sha256 校验导出脚本 |
| ADR-017 | `audit-lab` 采用 switch-lab 式收集器（`refresh`）+ 零依赖 hash SPA 看板 + sha256 `?v=` 静态构建（`build`） | `data/report.json` 随仓提交；M30 远端 Chromium 22/22 过、`npm test` 28/28 绿；本地 HTTP 预览禁 `file://` | 报告 JSON 过大（如 >5MB）可拆概览/详情按需 fetch，形态不变 |
| ADR-018 | 腾讯云 `audit-tencent` 承载跨平台与固定 Chromium 验证：密钥别名、密码永不入库、工作目录隔离清理 | Ubuntu 24.04.4 / Node 22.14.0 / Playwright 1.55.0 / Chromium 140 实测；npm test 0 fail；apt/dpkg 串行红线 | 换机可更新别名解析记录；密码不入库/不伪造本机锁/工作区清理纪律不可推翻 |
| ADR-019 | AIR1 区段严格冻结 `02` §8.4 + 扩展 `0x0014`/`0x0015`/`0x0020`–`0x0022`；loader 未知忽略、已知严校 stride 与越界 | `0x0011`–`0x0013` 已属 LK2 区段；扩展 stride 48/20/8、池相对字节偏移、`schemaHash` 绑定统一 M27/M37 | `templateId` 语义以 M27 `load-template.mjs` 源码注释为准回填；编号与 stride 冻结后变更须双侧同步升 schemaHash |
| ADR-020 | Tower subagent 默认继承模型不传死 model 名；503/断流保留 worktree 半成品盘点后新 worker 接续 | 传死 model 绑旧配额桶致 503；M27/M29 接续实证保留半成品可复用 | 宿主原生自动故障转移后可放宽 model 选择；禁 `reset --hard` 清现场纪律永有效 |
| ADR-021 | 布局内核与字体度量 Rust 核心收归 `audit/crates/audit-layout-kernel` 与 `audit-font-shaper` 自有 crate：移植 `c8b2f04` 算法保留 PolyForm 出处不改语义，自有零拷贝共享内存 ABI，提交 `dist/*.wasm`；基线降级为只读对拍 oracle | 基线 `wasmMs` 5.2ms 仅为 `Lp` 47.9ms 小头（`prepMs` 42.6ms 为大头）；自有布局 wasm **677,514 B**（merge `142a554`）< 基线 733,959 B，字体 wasm 105,858 B，`cargo test` 45/45 与 7/7；12 组盒对拍误差 0.000000px、SoA 读取提速约 11.3x | 用户本人拍板方可改变；基线仓只读、PolyForm 出处注释、`target/` 与字体二进制不入库纪律不可推翻 |
| ADR-022 | `Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓（public）；许可证保持 PolyForm Noncommercial 1.0.0 且与主仓 `LICENSE` 正文一致（`private: true` 仅防误发 npm、不发公共 npm、不单独开 Pages）；`audit-lab` 以 `games/audit-lab` 子模块接入总站 `main` | API 实测两仓 `private=false`/`public`；`LICENSE` LF 后 sha256 `ffcca388…cc8` 与主仓一致；PR #35（`a2badcc`）与 PR #36（`3812df3`）已合入根仓 `main`，`games/audit-lab` gitlink 在库 | 公开/私有与接入拓扑仅用户可改；密码/私钥/token 永不入库、远端凭据纪律、PolyForm 义务与外部基线只读不可推翻 |
| ADR-023 | 用户 MS1 审核前（出差前）明确授权主管持续自治高并行推进：取代方案 A「MS1 后全部 Agent 停下等审核、未经拍板不开新方向」暂停条款；六闸自检工具、硬门不放宽、诚实证据口径与 scope 隔离/独立评审/Chief 统一同步纪律全部继续有效 | 用户原话「全权负责推进……不要在里程碑停止什么的，在我回来之前，一直推进，不要停」「你作为这个项目的主管，统筹一切」；`142a554` 后 M76–M96 批次经独立评审持续合入主干 | 持续自治安排仅用户本人可收回或变更；硬门阈值、诚实证据口径、凭据/PolyForm 许可与外部基线只读红线不因此放宽 |
| ADR-024 | M2 正式门四裁决：① `random-dice #floaters` 子树与 `timerText`/`timeText` 活字段显式披露排除（几何口径不变）；② opt-in 培训臂首选 `clash-royale`+`boxhead`、9 款 `pageerror` 全扫；③ 事件轨迹正式运行内录制；④ 计时+P0+9 款扫单一干净窗完成 | M338 dry-run 16/16（D6/D7 披露口径、D4 快照不含事件、D15 opt-in 未接入臂）；M334 dry-run 三态 fail-closed（自报/历史 outerMeta 均拒收）；M310 远程 sweep 9/9 报告口径 | 主管明确改判留痕方可变更任一项；排除范围不得自行扩大、干净窗不得拆分拼凑；M2 硬门数值不放宽 |
| ADR-025 | 用户 2026-12-26 修订：最终目标改用微信小游戏合集（主包一份引擎与 `audit_layout_kernel.wasm`/`audit_font_shaper.wasm`，各分包共享同一 JSVM 与同一内核实例，不得每分包重复打包/实例化 wasm）；允许 boot 引擎级零模板数据的**内核编译预热**（仅 Liftoff 编译，`bootPrewarmMs` 分项披露、不计入每款分包游戏首次挂载 `max(frameMs, syncMs)` ≤20ms 门）；模板/组件级预热仍一律禁止；正式验收环境改为微信小游戏平台（L4 真机性能为准、L3 模拟器仅作功能/行为佐证且模拟器数字不作性能门），本机 Windows Chrome 159 + AMD D3D11 降为开发期参考/先行预检环境 | 用户 2026-12-26 原话裁决（最终产品面向微信小游戏平台；Liftoff 内核首次编译属引擎级 boot 成本、不同界面/分包共用，应扣除后看冷挂载 <20ms）；细则见 `06` §2.4.3 与 `07` §8.3.1/§9.4 | 仅用户本人可改判；M259 inert/placeholder 禁令仅对模板/被测数据相关调用维持，模板/组件级预热与 ≤20ms 等数值门不得放宽；不得恢复每分包重复打包/实例化 wasm；历史报告不回改只追加注记 |

---

## ADR-026：AIR1 直驱与纯 WebGL2 零 DOM 运行时、本机性能窗与非微信日常测试口径（2026-12-26）

- **状态**：已批准（用户本人 2026-12-26 明确拍板；本 ADR 由契约冻结任务按用户裁决要点转录并落盘共享契约，契约代码单一事实源位于 `audit/src/air-contracts/`）。
- **背景与 Context（用户 2026-12-26 原话要点与裁决背景）**：
  - 既有 `tools/browser-adapter/runtime/overlay.mjs` 的 DOM 快照路线以及围绕真实 DOM 桥/回退叠加出来的运行路径，实测维护包袱重、运行时仍被 DOM 布局与样式计算牵制，且不利于 3D 与 UI 在同一 GPU 渲染管线内统一调度。用户明确要求：**砍掉 `tools/browser-adapter/runtime/overlay.mjs` 的 DOM 快照路线**，**宁可推翻重来，不留兼容包袱**。
  - 用户拍板全推新运行时架构：**AIR1 二进制中间表示 + 纯 JS Virtual DOM**（原游戏 JS 不改一行源码，直接跑在内存虚拟节点树上）+ **自有 Rust 布局内核 wasm**（ADR-021 自有 crate）+ **自有 FontShaper 度量** + **只对准 WebGL2 的实例化渲染器**（**一张屏幕 canvas，3D 与 UI 同一 WebGL2 context 先后绘制**）。
  - 用户明确运行时硬边界：**运行时引擎核心零 DOM**（严禁 `getComputedStyle`、`document`、`HTMLElement`、`elementFromPoint`）；**不写 WebGL1 / Canvas2D / DOM 渲染回退**，**无 WebGL2 明确 fail-fast**；**AIR1 格式直接定 v2**（**无旧格式兼容解码分支**）。
  - 性能与测试平台口径：性能回到**本机硬件 GPU 干净窗**测量（`windowValid=true`；**`bootPrewarmMs` 单列**、不计入单款分包游戏首次挂载；**分包首次挂载 ≤20ms 北极星**不变）；远端 4核8G 腾讯云机器**只做非性能纯计算任务**（纯计算农场，不出具性能门数字）；**不做任何微信模拟器/真机校准**（等浏览器全达标后由用户主导微信侧推进）。
  - 推进节奏与资源纪律：后台模型分工为**常规编码用 Muse Ember 1.1，改复杂 Bug 用 DeepSeek V4.1 Flash，视觉任务与独立评审用 Unsee K3.2 Flash**；**里程碑汇报不停机**，持续推进到**浏览器全达标**；**已恢复 40 分钟定时巡检**。
  - 以上为本条决策依据；未做浏览器动态复现的新架构性能收益不作预支结论，统一标【未证实待验】并在落地后按本机干净性能窗实测【代码实证/用户裁决】。

- **决策（Decision，逐条）**：
  1. **砍 DOM 快照 overlay，运行时主路线只保留 AIR1 直驱**：废弃 `tools/browser-adapter/runtime/overlay.mjs` 的 DOM 快照路线作为运行时路径（历史代码与报告仅作考古留痕，不再作为迭代方向）。渲染输入由离线/构建期产出的 AIR1 二进制与运行时纯 JS Virtual DOM（VNode）增量变更共同驱动。
  2. **原游戏源码零修改 + 纯 JS Virtual DOM**：原游戏 JS 不改源码，其 `document` / 元素创建与操作指向由 `host-browser` 入口通过 `AirHostPlatform.createDocumentShim()` 挂接的虚拟文档 shim；**只有 host 入口调用 `createDocumentShim()`，引擎核心绝不调用**。
  3. **运行时引擎核心零 DOM 红线**：引擎核心模块（AIR1 解码、VNode、样式计算/匹配、布局桥接、RenderPlan、实例化批构建、渲染循环）禁止访问 `document`、`window`、`HTMLElement`、`getComputedStyle`、`elementFromPoint` 等 DOM 全局；禁止 `import node:*` 内置模块与 `eval`（纯 JS、可移植到浏览器与后续宿主）。DOM 行为等价 Oracle（ADR-011）仍由独立测试 harness 在原版 Chrome 中跑同一份游戏源码取得，不进入运行时引擎核心。
  4. **布局与字体度量唯一来源**：布局统一走自有 Rust 布局内核 wasm（`audit-layout-kernel` 自有 ABI），文本度量统一走自有 FontShaper；字形光栅化与纹理上传经 `AirHostPlatform.rasterizeGlyph` / `loadFont` 与 WebGL2 纹理管线完成，引擎核心不调用 DOM canvas 2D API。
  5. **只对准 WebGL2、禁止任何渲染回退**：只使用一个屏幕 canvas 与一个 WebGL2RenderingContext，**3D 场景与 UI 在同一 WebGL2 context 内按层叠顺序先后绘制**；`getWebGL2Context()` 返回 `null` 或非 WebGL2 上下文时**立即 fail-fast**（抛错终止启动）；严禁 WebGL1、Canvas2D、DOM overlay 等任何渲染回退分支。
  6. **AIR1 直接定版 v2，无旧格式兼容分支**（契约见 `src/air-contracts/abi.mjs`）：
     - 魔数 ASCII `"AIR2"`（`[0x41,0x49,0x52,0x32]`），`AIR_FORMAT_VERSION = 2`，`AIR_HEADER_BYTES = 16`，`AIR_DIR_ENTRY_BYTES = 24`，`AIR_SECTION_ALIGN = 8`；`flags` 默认 `0`（bit0=含必需扩展标记，大端标记禁用），`headerBytes` 恒为 `16`。
     - 目录项固定 24B：`kind u32, offset u32（8B 对齐绝对偏移）, byteLength u32, itemCount u32, aux u32, reserved u32（必须为 0）`；`decodeAirDirectory` 对 magic、version、headerBytes、截断、`reserved != 0`、越界、重叠一律抛 `AirFormatError`，**不提供 v1（`28B 头 / 20B 目录项`）兼容解码分支**。
     - 区段 `SECTION_KIND` 冻结为 `STRINGS:1, NODES:2, ATTRS:3, STYLE_RULES:4, STYLE_DECLS:5, MEDIA_QUERIES:6, LAYOUT_INIT:7, TEXT_SLOTS:8, RESOURCES:9, BLOB:10, GLYPH_PRESET:11, META:12`；字符串池布局 `u32 count + (count+1) 个 u32 偏移 + UTF-8 字节`（`STRINGS_HEADER_U32 = 1`，末偏移 = 区段总字节数）；`NODES` 定长 40B（10 个 u32，`NODE_U32` 冻结，`AIR_NIL_INDEX = 0xFFFFFFFF` 表示无），`ATTRS` 定长 8B，`TEXT_SLOTS` 定长 16B（`TEXT_SLOT_KIND` 1..5）。
  7. **VNode 与脏批次契约冻结**（`src/air-contracts/vnode-contract.mjs`）：`DIRTY` 位掩码 `TEXT:1, ATTR:2, CLASS:4, STYLE:8, CHILD_LIST:16, REMOVE:32, SUBTREE:64, PSEUDO_CLASS:128`；Runtime 通过 `onDirtyBatch(cb)` 订阅，`cb` 收 `Array<{ node, mask }>`；**脏批次在一次 rAF 帧开始前合并交付一次、重入安全**（回调执行期间的再变更合并入下一批次，不在当前调用栈同步重入）；输入事件统一为逻辑 CSS px 的 `HostInputEvent`。
  8. **紧凑扁平 StyleRecord 冻结**（`src/air-contracts/style-contract.mjs`）：每行 `STYLE_STRIDE_U32 = 80` 个 uint32 word（320B，`ArrayBuffer` 共享给 `Float32Array` / `Uint32Array` / `Int32Array` 视图），`STYLE_U32` 80 个索引 `0..79` 一一对应不重叠；`_U` 槽位存 `UNIT` 枚举整数、`_V` 槽位与 `23..34`（margin/padding/borderWidth）存 float px/数值，`Z_INDEX(49)` 按 int32 读写，颜色/字号/行高/圆角/透明度等按 float 位读写；默认值由 `writeStyleDefaults` 给出（`DISPLAY=BLOCK`、`OPACITY=1`、`COLOR_A/BORDER_COLOR_A=1`、背景 `BG_COLOR_A=0`（transparent，默认 RGBA `[0,0,0,0]`）、`WIDTH_U/HEIGHT_U/MIN_W_U/MIN_H_U/LEFT_U/TOP_U/RIGHT_U/BOTTOM_U` 默认 `UNIT.AUTO`，`MAX_W_U/MAX_H_U` 默认 `UNIT.NONE`、`FONT_SIZE=16`、`LINE_HEIGHT=19.2`、`FONT_WEIGHT=400`、`OVERFLOW=VISIBLE`、`POINTER_EVENTS=AUTO` 等）；变长阴影/渐变/transform 存侧表句柄（`AUX_NONE = 0xFFFFFFFF` 表示无），transform 2D 矩阵约定 `[a,b,c,d,tx,ty]` 对应 CSS `matrix(a,b,c,d,e,f)`。
  9. **WebGL2 实例化顶点布局冻结**（`src/air-contracts/instance-layout.mjs`）：静态单位 quad 属性 location 0（`aQuadPos` vec2，divisor 0）；实例属性 `INSTANCE_ATTRIBS` location 1..10（各 vec4，divisor 1），`INSTANCE_STRIDE_FLOATS = 40`（`INSTANCE_STRIDE_BYTES = 160`）；`aColor` 为非预乘 RGBA 0..1、shader 输出前做预乘混合，`aClipRect` 的 `w < 0` 表示不裁剪；`RENDER_KIND` 1..9 冻结。RenderPlan 按 CSS 层叠顺序输出实例流 + 纹理页绑定表 + 裁剪/scissor 标记，Renderer 在不打乱层叠顺序前提下合并连续同 shader/纹理批以最小化 drawCalls。
  10. **平台抽象与诊断诚实契约**（`platform-contract.mjs` / `diagnostics-contract.mjs`）：`AirHostPlatform` 13 个必需方法（`PLATFORM_METHODS`）由宿主实现，`validatePlatform` 做缺失方法检查；`window.__audit`（`AUDIT_GLOBAL_NAME="__audit"`，`engine === "air-native"`）只读快照供独立视觉门与性能门读取——**`renderedRuns` 严禁携带 `occluded` 字段**（出现即校验失败，逼门独立计算遮挡，杜绝引擎自报豁免作弊）；**未采样的 `lastFrame` / `timing` 耗时字段一律用 `null`，严禁伪造 `0` 或省略字段**。
  11. **本机性能窗与分包首次挂载北极星**：当前阶段性能测量与达标推进在**本机硬件 GPU 干净窗**执行，要求 `windowValid=true`（干净独占窗）；`bootPrewarmMs` 单列分项披露，不混入冷挂载；每款分包游戏**首次挂载 ≤20ms 北极星**（`max(frameMs, syncMs)` ≤20ms）及各数值硬门不放宽；模板/组件级预热仍一律禁止（沿用 ADR-012 / ADR-025 边界，仅保留 ADR-025 允许的引擎级零模板内核编译预热）。远端 4核8G 腾讯云仅用于非性能纯计算任务（如离线编译、批量静态校验、纯 CPU 计算对拍），**远端数字不得作为本机性能门结论**。
  12. **非微信日常测试口径与推进纪律**：日常迭代与性能达标阶段**不做任何微信模拟器或微信真机校准**（微信侧适配与验收待**浏览器全达标后由用户主导**）；后台模型分工为**常规编码用 Muse Ember 1.1，改复杂 Bug 用 DeepSeek V4.1 Flash，视觉任务与独立评审用 Unsee K3.2 Flash**；**里程碑汇报不停机**，持续推进直到浏览器全达标；维持已恢复的 **40 分钟定时巡检**。微信小游戏合集作为**最终终态可移植性目标保留不变**（见下节与 ADR-025 的关系）。

- **Consequences（正面与代价）**：
  - **正面收益**：引擎核心摆脱 DOM 布局/样式重算与快照 overlay 的结构性开销与同步陷阱；3D 与 UI 共用一个 WebGL2 context、一张 canvas、一套实例化批协议（160B/实例，固定 10 个 vec4 属性），drawCall 合并与裁剪状态调度可控；AIR1 v2 定长记录 + 8B 对齐目录便于零拷贝 typed array 直读与后续 wasm 直传；`__audit` 去 `occluded` 自报 + 缺失采样强制 `null` 从契约层堵住自欺口径；本机硬件 GPU 干净窗让日常性能回归可高频、可复现地验证 ≤20ms 北极星。
  - **代价与成本**：纯 JS Virtual DOM + DOM shim 需要重新实现原游戏实际调用的 DOM/BOM API 子集（classList/style/属性/事件/geometry 查询语义等），原游戏兼容性需逐款在浏览器门验证；放弃 WebGL1/Canvas2D/DOM 回退意味着无 WebGL2 环境直接 fail-fast，可用面收窄但行为确定；AIR1 v2 不兼容旧 v1 二进制，旧编译器/loader（`src/ir`、`tools/compiler` 等）产出的旧容器不能直接喂给新运行时，需要按 v2 schema 产出新编译链或适配导出；侧表句柄（阴影/渐变/transform）与 `rasterizeGlyph` 纹理生命周期需要显式管理以防泄漏；放弃微信模拟器/真机日常校准意味着微信特有的 API/渲染差异会推迟到浏览器全达标后集中暴露（用户已明确接受该顺序）。
  - **证据分层声明**：本节所述性能收益与 3D/UI 同 context 吞吐均为【估算/推断】，尚未做浏览器动态复现；达标结论以本机 `windowValid=true` 干净窗实测为准【未证实待验】。

- **与旧 ADR / 旧架构约定的关系（覆盖、修订与维持）**：
  - **对 ADR-025（2026-12-26 微信正式验收平台裁决）的定向修订**：**微信小游戏合集作为最终产品终态目标保留不变**——主包一份引擎与共享 wasm 实例（不得每分包重复打包/实例化 wasm）、模板/组件级预热禁止、`bootPrewarmMs` 单列不计入单款游戏首次挂载 ≤20ms 门、未来微信正式验收由用户主导（L4 真机性能为准、L3 模拟器不作性能门）全部维持。**修订的是当前日常迭代阶段的测试与性能测量口径**：在「浏览器全达标」之前，日常性能窗回到**本机硬件 GPU 干净窗（`windowValid=true`）**，暂停 ADR-025 所指向的日常微信 L3 模拟器校准与 L4 真机校准（非永久取消微信终态，而是按用户新指令调整先后顺序；本机性能数字不外推为微信真机性能结论）。若未来恢复微信正式验收环境定位，仍须由用户本人拍板留痕。
  - **对 DOM 桥 / DOM 快照 overlay / 渲染回退相关旧约定的取代**：在日常新运行时主路线中，取代 `tools/browser-adapter/runtime/overlay.mjs` DOM 快照路线、以 `src/dom-bridge/` 真实 DOM 镜像桥作为运行时主路径的约定，以及 `fallback-policy` / `05` 中把渲染回退到 DOM / 真实 DOM 容器展示的条款；`src/dom-bridge` 等既有模块在过渡期内可作旧链路参考与差分 oracle 工具保留，**不得**被新运行时引擎核心 import 或在运行时引入 DOM 依赖。ADR-011「DOM 行为等价 Oracle = 原版 Chrome（同游戏源码双跑）」**继续有效**（它属于测试 oracle 纪律，不属于运行时引擎核心）。ADR-023 持续自治、ADR-024 干净窗完整性与 M2 裁决中不与本条冲突的部分继续有效，其中 M2 的「单窗完成」口径在新运行时日常验收按本机干净窗执行。
  - **对 ADR-019 与旧 AIR1 容器格式（`src/ir/container.mjs` 28B 头 / 20B 目录项 / 4B 对齐）的关系**：AIR1 **v2**（16B 头、`"AIR2"` 魔数、24B 目录项、8B 对齐、`SECTION_KIND` 1..12）是新运行时**唯一**解码格式，**无 v1 兼容解码分支**；ADR-019 针对旧容器区段号与 stride 的冻结**仅约束旧 v1 历史链路**，不约束新 v2 布局；v2 的 schema 变更须显式修改 `src/air-contracts/abi.mjs` 并通过 `validateAllContracts()` 与契约单测，不得静默偏移字段。旧 `src/ir` 等模块不在本次契约冻结任务中删改。
  - **对 ADR-006 / ADR-007 / ADR-014 / ADR-009 渲染路线的关系**：延续「矢量实例批直绘、保留实例批、少 drawCall、不做通用 FBO 段缓存主路径」的方向，并把实例顶点格式具体冻结为 `INSTANCE_STRIDE_FLOATS=40` + location 0 单位 quad + location 1..10 实例 vec4；段缓存 FBO 主路径不得借本条复活（侧表/纹理页仅作渐变、字形、纹理与有界阴影等明确用途）。
  - **对 ADR-021 / ADR-012 / ADR-020 / ADR-023 的关系**：ADR-021（自有 Rust 布局内核与自有 FontShaper crate、共享内存 ABI）被本条确认为唯一布局与度量引擎；ADR-012 对模板/组件级 prewarm、`TemplateCache` warm、Live Self-Warm 的禁止维持不变；ADR-023 硬门不放宽、诚实证据标签、scope 隔离与独立评审纪律维持不变，本条「里程碑不停机推进到浏览器全达标」与 ADR-023 一致并进一步明确终点；ADR-020 的「不擅自传死 model 名触发 503、断流保留 worktree 现场」经验在故障恢复时仍作操作纪律参考，而当前批次后台模型分工按用户最新拍板为**常规编码用 Muse Ember 1.1、改复杂 Bug 用 DeepSeek V4.1 Flash、视觉任务与独立评审用 Unsee K3.2 Flash**。
  - **硬门与可推翻条件**：本 ADR 不放宽任何既有数值硬门（分包首次挂载 ≤20ms 北极星、`drawMs` / `kernel_step` / 像素容差等均维持）。架构方向（砍 overlay、零 DOM 核心、只准 WebGL2 无回退、AIR1 v2 单一格式、非微信日常校准、本机性能窗）仅用户本人可改判；AIR1 v2 字段偏移与 stride 如需演进，须经显式契约变更提交、双侧同步（编译器与 loader）并补偏移/重叠负例测试。

- **关联**：`src/air-contracts/`（`abi.mjs`、`vnode-contract.mjs`、`style-contract.mjs`、`instance-layout.mjs`、`platform-contract.mjs`、`diagnostics-contract.mjs`、`validate.mjs`、`index.mjs`）【代码实证】；`test/air-contracts/contracts.test.mjs`【代码实证】；ADR-006、ADR-007、ADR-009、ADR-011、ADR-012、ADR-014、ADR-019、ADR-020、ADR-021、ADR-023、ADR-024、ADR-025；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)、[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)、[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)、[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)、[`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)（其中与本 ADR 冲突的旧运行时 overlay/回退与日常微信平台口径以本 ADR 为准，历史原文与历史报告不回改）。
> 后续修订：① 本条第 9 项与 Consequences 中「`INSTANCE_STRIDE_FLOATS = 40` / 160B / 10 个 vec4 属性」已被 **M1492** 四角椭圆半径 SDF ABI 演进为 **`INSTANCE_STRIDE_FLOATS = 44`（176 B）**：新增 `aRadiusY` location 11（`offsetFloats: 40`，实例属性 location 扩至 11），`instance-layout.mjs`、`validate.mjs` 与 shader 已同步，`test/air-contracts` 等按 44 钉住；本条 40 浮点为 2026-12-26 时点冻结值。② 本条第 12 项中「维持已恢复的 40 分钟定时巡检」属 2026-12-26 会话时点安排：2026-12-29 用户为仓库统一与路线对齐指示暂停后台 Agent，巡检 cron（`01MAXQ63BXC1S26CVDGC874353`）已删除，恢复需用户点名；长期自主推进方向本身不变。③ 日常与终态宿主双端关系由 **ADR-028** 进一步澄清固化。


---

## ADR-027：取消「外层 `tower-base` 普通文件子树 + 内嵌 `.git` + 脚本镜像导出」双历史拓扑，`Fzcpp/audit` 独立仓直作开发主干、外层恢复标准 submodule gitlink（2026-12-29）

- **状态**：已批准（用户 2026-12-29 明确拍板：「好，按你的思路来，先把仓库的问题搞定」——确认 `D:\Projects2027\lowpoly-game\audit` 应是标准子仓库 gitlink 到 `lowpoly-game`、`audit-inner` 镜像中转目录取消、`Fzcpp/audit` 独立仓承载开发与 Tower）。
- **背景与实证**【代码实证】：
  - 外层 `lowpoly-game` `origin/main` 自 PR #41（`91bce461`）起已在 `.gitmodules` 登记 `[submodule "audit"]`（`path = audit`，`url = https://github.com/Fzcpp/audit.git`）并以 `160000` gitlink 跟踪 `audit`（2026-12-28 核查指向 `42c82efc`）；而本地并行集成分支 `tower-base-20261224` 自创建以来未合入 PR #41/#42，仍把 `audit` 记为普通目录 tree（`040000`），同一物理目录 `D:\Projects2027\lowpoly-game\audit` 上还曾额外放一份嵌套 `.git`。
  - 双历史拓扑下，日常代码提交在外层 `tower-base`，到独立仓 `Fzcpp/audit` `main` 必须靠 `make-inner-sync-pr.mjs` 导出子树、临时 worktree 重提交并开 PR；一旦 CI 红（PR #253、#254 均因 `directed-tests` 失败关闭删分支）或优先级插队，`Fzcpp/audit` `main` 与外层 gitlink 双双滞后（2026-12-28 实测 `Fzcpp/audit` `main` 停在 `6f117143`（PR #252），`tower-base` 相对其记录基点积压 138 个提交 / 61 个 merge，外层 `main` gitlink 更停在更早的 `42c82efc`）。同时去掉嵌套 `.git` 后，用户在 `D:\Projects2027\lowpoly-game\audit` 执行 `git pull` 会向上找到外层 `lowpoly-game` 仓，产生串仓风险。
- **决策**：
  1. **`Fzcpp/audit` 独立仓是唯一源码真源与日常开发/PR 主干**：日常分支直接从 `Fzcpp/audit` `main` 切出、PR 直接目标为 `Fzcpp/audit` `main`，CI 必需检查 `scope-guard` + `directed-tests` + `kernel-gate` 全绿后合入。**本机唯一 `audit` 工作区为外层标准 submodule `D:\Projects2027\lowpoly-game\audit`**（2026-12-29 用户二次拍板修订：日常直接在该目录内切分支开发并 `git push origin <分支>` 到 `Fzcpp/audit`，不另设顶层独立克隆；旧 `D:\Projects2027\audit-inner` 与 `D:\Projects2027\audit` 均已退役清理，`D:\Projects2027` 顶层禁止存在任何 `audit*` 目录）。
  2. **退役外层 `tower-base` 子树开发缓冲与导出镜像脚本**：外层 `tower-base-20261224` 本地分支引用保留作历史留档，不再承接日常开发；`make-inner-sync-pr.mjs` 子树导出重开 PR 流程停用。未合入但已完成编码的外层任务分支成果已提取 `audit/` 子树提交到 GitHub `Fzcpp/audit` 远端 `archive/*` 分支（详见 `09` §0.2 与 §0.4，本地 bundle/park 备份目录已在核对远端后删除），后续按新仓分支 rebase/cherry-pick 接续。
  3. **后续并行编排（如 Tower）直接开在 `Fzcpp/audit` 仓上**：worktree、scope 文件路径、提交、合并都在 `Fzcpp/audit` 自己的分支历史上进行，合并结果直接就是独立仓提交（PR 合入 `main`），不存在跨仓 `audit/` 前缀剥离与双历史 sha 对账。
  4. **外层 `lowpoly-game` 恢复标准 submodule 语义**：外层工作区检出 `main`（含 `audit` gitlink 与 `.gitmodules` 条目），`D:\Projects2027\lowpoly-game\audit` 通过 `git submodule update --init audit` 成为标准 submodule 工作区（含指向外层 `.git/modules/audit` 的 `.git` 文件）。日常引擎改动不 bump 外层 gitlink、不触发全站 Pages 部署；只在用户点名或明确发布节点，由 Chief 确认子仓提交已推送到 `Fzcpp/audit` 远端后 bump gitlink 并走外层发布验证（含 `Deploy game hub` CI）。
  5. **文档同步**：`AGENTS.md` §1A/§2/§3 与 `docs/12-WORKFLOW-PR-FLOW.md` 按本拓扑更新；ADR-001/003/016 原文保留不改写，仅以「后续修订」注记标明本 ADR 对其局部条款的正式取代。
- **被否替代方案**：
  - **继续外层 `tower-base` 普通文件开发 + 定时脚本镜像到 `Fzcpp/audit`**：保留双历史 sha 对账、子树导出和三层版本滞后问题，已实证产生 PR #253/#254 反复失败与百级提交积压，否决。
  - **在 `lowpoly-game` 外层仓直接把 `audit/` 从普通目录切回 gitlink 并继续用外层 Tower 管 `audit/src` 文件**：外层 worktree 对 `160000` gitlink 只记录一个 commit sha，无法对子模块内源码做文件级 scope-gate、分支合并和评审；「外层 Tower 直接改子文件」与「同分支 gitlink」在 git 模型上互斥，否决。要让外层 Tower 不迁移而保留 `audit` 源码直接合并，只能继续普通文件跟踪（即保留病灶），因此选择把 Tower 直接移到 `Fzcpp/audit` 仓上运行。
- **可推翻条件**：是否挂外层 gitlink、在哪一仓做日常开发属托管拓扑决策，只有用户本人拍板可改；改回子树镜像双轨需明确证明直接仓 PR 流存在不可解的硬阻塞（如新仓分支保护机制故障且无法修复）并经用户确认。
- **关联**：ADR-001、ADR-003、ADR-012、ADR-016、ADR-022、ADR-026；[`../AGENTS.md`](../AGENTS.md) §1A/§2/§3；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md)；`tools/pr-gate/{scope-check,directed-tests}.mjs`、`.github/workflows/pr-gate.yml`。


---

## ADR-028：终态双端同核心定位——微信小游戏合集为最终交付/正式验收平台，浏览器为同核心一等宿主与日常主工作流；当前处于过渡期中段（2026-12-29 用户确认）

- **状态**：已批准（用户 2026-12-29 在连续路线对齐对话中明确确认三点：① 当前是过渡形态；② 终态计划在最终目标平台正常运行（按 ADR-025 为**微信小游戏合集**），尽管尚未验证但计划如此；③ 终态在浏览器同样可以正常运行）。
- **背景与问题**：过渡期间仓库内同时存在早期「组件 IR + DOM 桥 + mountIR 预览」文档叙述、无妥协重建蓝图与线上旧适配构建说明，容易让人误以为「终态只面向微信、浏览器只是临时试验田」或「线上 Audit 开关的组件模板预览就是终态」。本条把宿主定位与阶段坐标一次性固化，与 ADR-025/ADR-026 对齐而不改写其原文。
- **决策**：
  1. **终态唯一引擎、双端同核心**：终态只有一套引擎核心（唯一 `VirtualDocument`、唯一 `StyleRecord v2` + typed side 表、唯一 Rust `audit-layout-kernel` ABI v2 wasm 布局、唯一 WebGL2 pass 图、离线预烘焙规则/模板/FontAsset），浏览器与微信小游戏共享全部核心代码与同一个布局 wasm ABI。
  2. **浏览器端也是终态正式宿主，且不用浏览器 DOM 排版显示**：浏览器端终态把原游戏 HTML 解析进自有 `VirtualDocument`，运行原游戏脚本操作虚拟树，布局由 Rust wasm 求值，像素由引擎 WebGL2 画进 `<canvas>` WebGL2 context；浏览器只提供宿主 API（标准 `WebAssembly`、Canvas 2D 图集光栅、WebGL2 context、`requestAnimationFrame`、鼠标键盘事件），**不回落到 DOM 显示、不存在「微信一套引擎、网页另一套预览」的双实现**。线上总站 Audit 开关的目标形态就是这套同核心引擎。
  3. **微信小游戏为最终交付与正式验收目标**：产品终态交付形态为微信小游戏分包合集（普通分包共享引擎与单实例 wasm；主包薄启动器；各游戏预烘焙数据/FontAsset 进各自分包），正式终态性能验收以微信 L4 真机为准（L3 模拟器仅作功能佐证），由用户主导模拟器与真机测试（与 ADR-025/ADR-026 一致）。
  4. **日常主工作流是浏览器**：日常 CSS/布局/渲染正确性与性能迭代在浏览器进行（像素 Oracle 为同环境原版 Chrome 截图；日常性能主口径按 ADR-026 回本机硬件 GPU `windowValid=true` 干净窗），浏览器全达标后再进入用户主导的微信 L3/L4 校准，不日常做微信真机对齐。
  5. **阶段定性为「过渡期中段」**：判定是否已达终态以 [`ARCHITECTURE-NO-COMPROMISE.md`](ARCHITECTURE-NO-COMPROMISE.md) 五个唯一事实源与退役清单为准，不以「已合入多少模块/单测多少绿」代替。2026-12-29 核对 `main` 坐标：单树与微信入口单栈已到终态骨架；JS `js-layout.mjs`、80 字 v1 槽+`BoxExtras` 混读、三模式机/`present-split`/离屏隔离 context 桥、默认运行期 CSS 文本编译、wx L3/L4 未验证均属未完成的过渡状态，须如实披露，禁止包装成「终态已达成」。
- **被否替代方案**：
  - **微信专用引擎 + 浏览器简化预览双实现**：两套渲染/布局行为必然漂移，线上开关失去对终态的代表性，违背用户「不留兼容性包袱/双轨」要求，否决。
  - **终态在浏览器回退用原生 DOM 显示、只微信用 WebGL2**：两套排版与合成语义导致浏览器工作流无法预测微信表现，否决。
- **可推翻条件**：终态宿主定位、双端是否同核心由用户本人拍板决定；硬门数值不因本条放宽。
- **关联**：ADR-025（最终目标微信小游戏合集与 boot 预热口径）、ADR-026（AIR1 直驱零 DOM 与日常本机性能窗口径，注意其步长已被 44 浮点后续修订）、ADR-027（单仓开发与外层标准 submodule 拓扑）；[`ARCHITECTURE-NO-COMPROMISE.md`](ARCHITECTURE-NO-COMPROMISE.md)；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0。


---

## ADR-029：移除普通分包 4 MiB 自加严工程预算，仅保留官方包体硬限（2026-12-29 用户决策）

- **状态**：已批准（用户 2026-12-29 明确决策：压缩后余量宽裕，「不应该以 4MB 为界限」；自设普通分包 4 MiB 工程预算与 3.85 MiB 舒适目标一并移除）。
- **背景与实证**【代码实证】：官方小游戏包体硬限为主包 ≤4MB、总包 ≤30MB、独立分包 ≤4MB，**单个普通分包官方不限制大小**（docs/07 §2.1 官方原文抓取）。旧 `package-gate` 的 `DEFAULT_LIMITS.subpackageBytes = 4 MiB` 与 M1491 测试 `ENGINE_SUBPACKAGE_TARGET_BYTES = 3.85 MiB` 均为 audit 自加严、非官方拒包线；`audit-engine` 是普通分包，官方 4MB 主包限制不适用于它。实测当前引擎 bundle minified **4,017,320 B**，gzip **910,568 B**、Brotli **681,443 B**（<800 KB，压缩后余量宽裕）。PR #291 已移除 3.85 MiB 舒适目标；本 ADR 进一步移除普通分包 4 MiB 工程预算。
- **决策**：
  1. 删除 `DEFAULT_LIMITS.subpackageBytes` 与 `SUBPACKAGE_BUDGET_OVER_LIMIT` 判定；普通分包不再设置自设单包上限（只受官方总包 ≤30 MiB 约束，结果对象中普通分包 `limitBytes: null`、`ruleKind: 'normal-subpackage-uncapped'`）。
  2. 保留全部官方硬限：主包 ≤4 MiB（fail）、主包+分包总 ≤30 MiB（fail）、独立分包 ≤4 MiB（fail）；3.8 MiB 主包余量 warning 仅提示不 fail。
  3. `normalizeLimits` 不再接受 `subpackageBytes` 覆盖键（按未知阈值键 `INVALID_LIMITS` 拒绝）；其余阈值仍只允许收紧、不允许放宽。
  4. 测试/工具/文档口径同步：`wx-engine-bundle` 不再断言 <4 MiB 或 3.85 MiB，只保证真实 bundle >2,000,000 B 且 official package-gate pass；新增「>4 MiB 普通分包通过、总包 >30 MiB fail」回归。
- **被否替代方案**：
  - 保留 4 MiB 自设普通分包预算并以豁免 ADR 放行 `audit-engine`：用户明确压缩后余量宽裕、不应以 4MB 为界，且该 4 MiB 非官方限制；否决。
  - 同时取消 30 MiB 总包上限：30 MiB 是官方硬限（平台拒绝线），保留。
- **可推翻条件**：仅当微信官方规则变更（如总量上限变化）或用户明确要求恢复自设单包预算时修订；官方硬限不得放宽。
- **关联**：ADR-025（微信最终目标与 L4 验收）、docs/07 §2.1/§2.2、`tools/wx-package-gate/package-gate.mjs`、`test/wx-package-gate/`、`test/platform-wx/wx-engine-bundle.test.mjs`、PR #291（移除 3.85 MiB 目标）、PR #293（本 ADR 实现）。


---

## ADR-030：终态架构愿景——重 Rust 轻 JS（Rust 计算内核 + 极薄 JS 宿主壳）（2026-12-29 用户决策）

- **状态**：已批准（用户 2026-12-29 明确要求：「写进咱们文档的愿景，最终要重 Rust 轻 JS」）。
- **背景与实证**【代码实证】：当前引擎 bundle 4,017,320 B / 93 modules（minified；gzip 910,568 B / Brotli 681,443 B），计算密集模块如 `render-plan.mjs` 529KB、`air-style/resolver+values+v2-emit` ~658KB、`batch.mjs` 293KB、`runtime.mjs` 233KB（源字节口径）；已有 Rust 布局 wasm 790,805 B（Brotli 231,843 B / 37 exports）与 FontShaper wasm 176,642 B（Brotli 62,587 B / 18 exports）接管布局/字形。`WXWebAssembly` 支持 `.wasm.br` 原生解压（基础库 ≥2.14.0）；JSVM 禁 `eval`/`new Function`，JS 代码不可运行时自解压执行。
- **决策（终态愿景，非一次性重写）**：
  1. 引擎终态采用**重 Rust 轻 JS**：计算与状态内核（CSS/样式解析与级联、选择器匹配、StyleRecord v2 发射、布局、字形 shaping/度量、render-plan/打包/diff、几何/裁剪/SVG 序列化、实例批数据准备、图集/资源规划等）归入 Rust→WebAssembly，向「持久 Rust 核心（vnode/style/layout/render-plan 常驻 wasm 线性内存）+ 零拷贝 typed-array ABI」收敛。
  2. JS 仅保留不可回避的宿主薄壳：WebGL2 调用与 GLSL 编译、canvas 文字栅格化、`wx.*`/DOM/事件/网络/FS 桥与游戏可见的最小 VirtualDocument 对象层；**新增计算逻辑不得在 JS 层重复实现**，新模块默认 Rust crate + wasm。
  3. 推进方式按测量驱动分阶段：先做现有双 wasm `.wasm.br` 化与真实 Chrome 分段 CPU profiling，再按热点逐个 PoC 迁移（优先 style/cascade、render-plan/实例准备等）；每步保持 parity/像素/性能门与冷启动/内存实测，不做一次性全量重写。
  4. 诚实体量口径：Rust→wasm 不保证比 minified JS 更小（std/泛型/字符串/压缩比差异、JS 胶水叠加），每模块须以 `wasm.br + JS 胶水` vs `minified JS + br` 及冷启动/运行实测对比决定；官方包体硬限口径沿用 ADR-029。
- **被否替代方案**：
  - 继续保持 JS 为主计算层、只做 JS 微优化：与「双端同核心、无妥协终态」和性能可预测性目标相悖，否决为终态方向。
  - 把所有 JS 盲目塞进 wasm 或一次性全量重写：GL/宿主桥不可进 wasm，且泛型/字符串逻辑可能更大，风险不可控；否决。
  - 运行时 JS 自解压执行（eval/new Function）：微信 JSVM 禁止，否决。
- **可推翻条件**：仅用户本人可改终态架构方向；官方硬门与数值不放宽。
- **关联**：ADR-021（Rust 自有化）、ADR-025/028（微信终局与双端同核心）、ADR-029（包体硬限）、`docs/00` §1.0、`docs/ARCHITECTURE-NO-COMPROMISE.md`、`docs/09` §0.6、`AGENTS.md` 硬约束。 另见开放议题 **OI-001**（MoonBit 作为内核语言候选，未决，仅记录权衡）。

---

## 开放议题 OI-001：MoonBit 候选替代 Rust 作为内核语言（未决，仅记录权衡，2026-12-29）

- **状态**：未决；本条不是 ADR，不改变 ADR-030「重 Rust 轻 JS」现行决策，不产生代码/构建改动。用户 2026-12-29 指示：MoonBit 的权衡取舍之后再定，先把评估记录到文档，方便以后记起。
- **触发与用户立场**：评估「最终形态是否可用 MoonBit 替代 Rust」时，用户明确表示**不考虑 MoonBit 成熟度不足**，愿意走激进技术路线追求最完美的方案；同时确认「MoonBit 的权衡取舍之后再做」。
- **已核实外部事实（2026-12-29 检索）**【外部资料】：
  - MoonBit 1.0 RC 发布于 2026-11-26，编译器稳定、后续只修 bug，目标正式 1.0 为 2027-02-18；core 除 `async`/`archive` 外稳定。Tier-1 后端为 Native 与 Wasm（线性内存），另有 wasm-gc / JS / LLVM 实验后端；支持 `#export_name`、独立 wasm、`import-memory`/`export-memory-name`/`memory-limits` 等配置（[MoonBit 1.0 RC](https://www.moonbitlang.com/blog/moonbit-1-0-rc)、[moon.pkg 配置](https://docs.moonbitlang.com/en/latest/toolchain/moon/package.html)）。
  - 内存管理：线性 wasm 后端使用引用计数，wasm-gc 后端复用宿主 GC（[FFI 文档](https://docs.moonbitlang.com/en/latest/language/ffi.html)）。
  - 微信 [WXWebAssembly 官方文档](https://developers.weixin.qq.com/minigame/dev/guide/performance/perf-webassembly.html)（2026-04-09 更新）：`WXWebAssembly.instantiate(path, imports)` 第一参数仅包内路径（支持 `.wasm`/`.wasm.br`）；支持 `Memory`/`Table`/`Global`；导出支持函数/Memory/Table，iOS 暂不支持导出 Global；**未声明支持 wasm-gc，也未声明禁止**，且不提供 `WebAssembly.Module`/`compile`。第三方 2026 指南称微信 wasm-gc「视 V8 内核版本而定，取决于微信内置 V8 版本」，实践中仍以线性内存为主（[WASM 深度指南](https://www.iamos.zone/game/guide/advanced/wasm-deep)）。
  - 浏览器引擎已支持 wasm-gc：Chrome 119+、Firefox 120+、Safari 18.2+（[WebKit Features in Safari 18.2](https://webkit.org/blog/16301/webkit-features-in-safari-18-2/)）。微信 Android 用 V8、iOS 用 JavaScriptCore，能否吃 wasm-gc 需按客户端版本真机验证（iOS 侧 JSC 18.2 起；旧 iOS 客户端可能不支持）。
  - 性能证据存在分歧：MoonBit 官方称部分数值计算快于 Rust（[value type 博文](https://www.moonbitlang.com/blog/moonbit-value-type)），第三方横向评测认为 Rust 在高性能/低层控制更成熟、MoonBit 更适合边界清楚的计算组件（[2026 WASM languages 评测](https://asopi.tech/en/blog/20260724_4/)）。
  - 许可：MoonBit Core 为 Apache-2.0；编译器源码公开但 GitHub 许可标记为 `Other/NOASSERTION`，采用非 OSI 的 MoonBit Public Source License v1（[许可](https://www.moonbitlang.com/licenses/moonbit-public-source-license-v1)）。audit 与主仓同用 PolyForm Noncommercial 1.0.0。
- **audit 侧对照基线**【代码实证】（同 ADR-030）：layout wasm 790,805 B / 37 exports / 0 imports（Brotli 231,843 B）；font shaper wasm 176,642 B / 18 exports / 0 imports（Brotli 62,587 B）；引擎 bundle 4,017,320 B / 93 modules（gzip 910,568 B / Brotli 681,443 B）；全量 `node --test` 13,791 tests / 13,776 pass / 0 fail / 15 skipped（F-7 等价基线）。
- **支持 MoonBit 的论点（激进路线视角）**：
  - wasm-first 语言与工具链，编译快、无 Rust 历史包袱，适合高频迭代与 agent 批量产出。
  - 代数数据类型/模式匹配切合布局 IR、样式级联、文本 shaping、场景预编译等结构化变换；内置 value types/SIMD；`moon prove` 可把关键不变量写成契约。
  - 单一工具链覆盖 Native/Wasm/JS，离线构建工具与运行内核可共享语言和类型。
  - 若微信真机支持 wasm-gc：可省去 MoonBit 自带的引用计数/分配器开销，二进制更小、分配更快，并可用 GC 类型做内部数据结构（ABI 边界仍保持 i32/f64 + memory 缓冲区）。
  - 可将 ADR-030 的「重 Rust 轻 JS」升级为语言无关的「重 Wasm 轻 JS」，内核语言由实测决定。
- **反对/风险论点（与成熟度无关的硬约束与代价）**：
  - **WX wasm-gc 未证实**：若 iOS/Android 客户端或 WXWebAssembly 封装不接受 GC 模块，只能用 MoonBit 线性 wasm 后端（引用计数），wasm-gc 红利落空；需要真机实测并确定最低客户端版本。
  - **性能不确定**：现有性能数据互相矛盾；layout/shaper 是分支密集、内存访问复杂、对整数/浮点边界敏感的工作负载，必须用真实 kernel 对照，不能靠微基准推断。
  - **迁移成本**：需重写 layout kernel 与 font shaper（现有 Rust 已 0 imports、ABI v2、大量像素/性能门与测试）；替换需一次性切换，避免 Rust/MoonBit 双内核并存。
  - **工具链与生态**：失去 Rust 的 wasm-opt/twiggy/DWARF profiling 等成熟工具链与 crate 生态；MoonBit 工具链许可为非 OSI；Windows/Linux CI 可复现性需验证。
  - **wasm-gc 与 WX API 边界**：WXWebAssembly 不提供 `Module`/`compile`，且导出能力有限（iOS 不支持导出 Global），若 MoonBit 产物 imports/exports 超出支持面会加载失败。
- **后续若推进的验证路径（P0→P2，尚未实施）**：
  - P0：同一最小内核分别用 MoonBit `wasm` 与 `wasm-gc` 后端导出 flat ABI；检查 imports/exports、GC opcode；在 Chrome、微信开发者工具、Android 真机、iOS 真机（重点 iOS 18.2 以下）用 `WXWebAssembly.instantiate` 加载；同题对比 Rust 的体积（raw/gzip/brotli）、冷启动、稳态 p50/p99、内存；在 layout 子算法（如测量缓存/断行）上做 Rust vs MoonBit 对照。
  - P1：若达标，将 layout kernel 一次性迁移并复用现有对拍/像素门；删除 Rust wasm 产物与胶水，不保留双轨。
  - P2：迁移 font shaper 及后续计算内核与离线工具，JS 仅保留宿主/WebGL2/事件薄壳。
  - 分叉判定：wasm-gc 真机可用 → 优先 wasm-gc；仅线性 wasm 可用 → 与 Rust 实测对比后决定是否切换；不达标 → 维持 ADR-030 的 Rust 主线，不引入 MoonBit。
- **参考链接**：见上；另见 ADR-030、ADR-028、ADR-029、`docs/ARCHITECTURE-NO-COMPROMISE.md` §9 R-11。
- **2026-12-30 补充（wave5 文档同步记录）**：按微信 WXWebAssembly 官方文档（未声明 wasm-gc 支持、不提供 `WebAssembly.Module`/`compile`）与当前小游戏运行环境，**WASM-GC 当前不可用**；MoonBit 只能使用线性 wasm 后端（引用计数），相对现有 Rust 主线（0 imports、ABI v1/v2/v3、112/159/178 exports、完整 parity/像素/性能门）没有已证实优势，迁移成本、工具链/生态与非 OSI 许可风险不变。**结论：现阶段维持 ADR-030 的 Rust 主线，不启动 MoonBit 迁移**；保留上述权衡记录与 P0–P2 复评路径，仅当微信真机确认支持 wasm-gc 且真实 kernel 对照实测显著优于 Rust 时再评估。

---

## ADR-031：P6 统一核心真链接落地与默认切换纪律（2026-12-29，用户授权 M115–M147 波次合入后登记）

- **状态**：已批准（本条登记已合入事实与仍有效的切换纪律，不新增架构方向；终态方向仍为 ADR-030「重 Rust 轻 JS」）。as-of Tower 合入尖 `a4e9bac0`（含 M136/M140/M146/M139/M141/M138 合入；mission as-of `73b42ed1`，M148 r2/r4 时点尖为 `659e887d`、r5 rebase 至 `a4e9bac0`），合入序列见 `docs/09` §0.1d 与 `docs/11` §0.1f。
- **背景与实证**【代码实证】：`crates/audit-core/dist/audit_core.wasm` 已由 M94 骨架（158 B / 5 exports、caps 0）真链接为 **1,498,628 B / 112 exports / 0 imports / 单 `memory`**（sha256 `087db090…cfd03`；M115 `965def3e` 链接四 kernel、M116-r1 `230fb88e` SST1 v2 重编），`air_core_capabilities()=0x7e`（bits 1–6：四命名空间 + 共享内存 + 零拷贝 arena 能力位已声明，arena 接线见下）。四独立产物同步在树（布局 886,395 B / 37、样式 544,935 B / 18（M141 rev1 emit 后）、渲染计划 122,163 B / 46、字体 188,478 B / 18，均 0 imports；另 `crates/audit-font-metrics` Rust crate（M139）已合入在树，无独立 dist wasm）。JS 侧已落盘：核心库七模块、`.wasm.br` 加载器、能力路由器/会话/arena 协议、M111/M147 门、M110/M124 报告校验、M118 bootstrap、四注入适配（M113/M114/M130/M131）与 assembly/web-boot 转发（M132/M129）。
- **决策（落地纪律）**：
  1. **注入先行、默认后切**：统一核心当前只经注入/opt-in 路径消费（`unifiedCore`/`coreWasm*` 显式来源，冲突/能力/版本不符 fail-closed 回退）；运行时默认仍走独立产物与纯 JS 渲染计划。切默认须先过 parity/像素非回退 + 硬件 GPU `windowValid=true` 正式窗，再单独立项评审，在此之前不得把统一核心写成默认运行链。
  2. **边表单流在途、双流保留**：SST1 v2（M116）与 AIRS（含 M117 fields 18–20）仍为双流双 oracle；UST1 为目标单流，当前仅 M144 Stage-0 golden 已合入，M134（Rust codec）/M135（JS codec + ASV2 translator）截至 base `a4e9bac0` 尚未合入、其合入并与 golden 逐字节对拍前，双流不得删除或静默合并（后续状态以 Tower 台账为准）。
  3. **Arena 能力位不等于已接线**：`0x7e` 中 bit6（zero-copy arena）为 ABI 声明；JS slot 协议（M146）已合入（`659e887d`），Rust `CoreArena`（M138）已合入 `a4e9bac0`（模块在树），但统一核心接线并以多会话交错负例验收前，不得宣称跨命名空间零拷贝已在运行链生效，四 staging buffer 视图纪律（`ABI.md` §1.5）继续适用。
  4. **字体单一权威分步切**：M120 适配器已落盘、FAF1 v2 JS codec（M140）已合入（`51076f55`）、FAF1 v2 Rust crate（M139）已合入（`7c0167e1`），text-layout 接线（M143）截至 base `a4e9bac0` 尚未合入、其合入前（后续状态以 Tower 台账为准），度量双源继续以 `fontHash`/`faceIndex`/`metricAlgoVersion` 绑定与 parity 对拍防漂移，不得以适配器存在冒称权威已切默认。
  5. **体积仅 provenance**：五份 dist 字节/sha 只登记溯源，不设自设字节预算门（沿 ADR-029）；冷收益只认实测 touched/时延，`windowValid=true` 正式窗与 L3/L4 未跑前不宣称性能/像素结论。
- **被否替代方案**：
  - 真链接落地即切默认并删四独立产物：M115 已证明可链接，但默认切换/退役需 parity 与正式窗证据，且 M112 已 survey-merge 结案（台账 `merged`、零 diff）、其设计文档仍未落盘（M137 截至 base `a4e9bac0` 尚未合入，后续状态以 Tower 台账为准）；否决即时切换，保留双轨至切默认评审。
  - 因统一核心更大（1,498,628 B > 任一独立产物）而回退骨架：112 契约已由 M111/M147/M133 门钉住且四命名空间 parity 在册；体积不换算时延（ADR-030），否决回退。
- **可推翻条件**：第 1 条仅在切默认评审通过（parity + 像素非回退 + `windowValid=true` 正式窗）后由新 ADR 取代；第 2–4 条在对应 mission 合入后以增补注记更新，不改本条历史登记。硬门数值（`00` §3/§4）不在本条权限内变更。
- **关联**：ADR-021（Rust 自有化）、ADR-028（双端同核心）、ADR-029（包体硬限）、ADR-030（重 Rust 轻 JS）、`docs/13-P6-PERSISTENT-CORE.md`、`crates/audit-core/ABI.md` §1.3/§1.5、`docs/09` §0.1d、`docs/11` §0.1f。

---

## ADR-032：激进终态策略——架构优先、迁移期允许回归、测试延后到稳定化、波次 32 并行（2026-12-30 用户指令）

> **历史记录，已被 ADR-034 取代（并行上限与模型条款）**：本 ADR 第 6 条的固定「每波最多 32 个并行 worker」已由 **ADR-034**（2027-01-01）取代为弹性并发目标约 60（真活优先、不强凑）；第 7 条模型策略已被 ADR-033 取代、其模型条款又被 ADR-034 取代为后台 worker 与 reviewer 统一显式 `UnseeFast/deepseek-v4.1-flash-1214`。本 ADR 其余条款继续有效。

- **状态**：已批准（用户 2026-12-30 明确指令；流程与执行政策，不改变 ADR-030/ADR-028 终态架构方向，不放宽 `00` §3/§4 的任何数值硬门；执行细则见 `docs/12` §10、`AGENTS.md` §1B、`docs/10` §0.0、`ARCHITECTURE-NO-COMPROMISE.md` 2026-12-30 状态块）。
- **背景**：P6 统一核心与边表/度量/arena 收敛已到深水区（as-of `820de50b`：UST1 Rust/JS codec + 跨语言 parity、StyleRecord rev1 全链、FAF1 v2 默认、audit-arena 单例与 layout/style/render 输入 staging、统一核心 1,523,719 B / 112 exports / `.br` 418,773 B 均已合入；M180–M184 在途）。继续按「每单全量测试必绿 + 完整评审牙口 + 6–8 并行」推进会把主要时间耗在迁移期临时红测与非阻塞细节上，拖慢终态收敛。
- **决策**：
  1. **架构优先**：任务排期、默认切换与删旧以终态架构收敛速度为第一判据；继续按 ADR-030 收敛 Rust 持久核心、UST1 单流、rev1 全链、FAF1 v2 单一权威与 CoreArena 零拷贝，禁止新增 JS 重复计算或保留终态判死刑的双轨/兼容开关。
  2. **迁移期允许回归**：默认切换、删旧双轨/旧格式/旧适配器、输入 staging 改造引起的测试转红与行为差异**允许存在**，由 worker 在交付与 `docs/09` §0.1i backlog 如实登记，稳定化阶段统一修复；禁止隐瞒或把红测写成通过。
  3. **逐任务测试延后到稳定化阶段**：迁移期只强制 build 成功与架构/数据完整性/内存安全/ABI 契约正确；逐任务定向测试与全量 `npm test` 延后（文档类任务仍跑 smoke 6/6 与 `git diff --check`）。
  4. **性能/计时测试明确延后**：wall-clock/性能/计时阈值类测试失败（timer ceilings、microbenchmark 阈值齿等）迁移期**不修、不重跑、不阻塞**；性能优化与计时门禁（含 M1/M2 正式 `windowValid=true` 干净窗）全部延后到稳定化阶段。
  5. **评审阻塞面收窄为四类**：架构偏离、数据完整性、内存安全、ABI 契约；代码风格、覆盖面不足、测试缺失、性能/计时红测与文档措辞不作为阻塞项（P2 附注）。
  6. **波次制**：每波最多 **32 个并行 worker**（取代 6–8 维持目标）；每波收尾由 Tower/Chief 统一 **commit+push**，worker 仍只在自己的 worktree 按 scope 提交、不直接 push。（历史记录，已被 ADR-034 取代：现行并行度为弹性目标约 60 并发、真活优先不强凑）
  7. **模型策略**：默认 worker 模型 **UnseeFast DeepSeek V4.1 Flash 1214**；视觉/像素类任务用 **Unsee K3.2 Flash**。
  8. **稳定化阶段恢复全部质量门**：终态收敛完成后统一恢复逐任务定向测试 + 全量 `npm test` 0 fail、全部计时/性能门、M1/M2 正式硬门验收与完整评审牙口；`docs/09` §0.1i 的 backlog 逐项清零。
- **与既有 ADR 的关系**：本条对 **ADR-031 第 1 条「切默认须先过 parity/像素非回退 + `windowValid=true` 正式窗」**在**终态迁移期**改为「允许先切默认并登记回归，正式门延后到稳定化阶段」；ADR-031 的注入先后、边表单流方向、体积仅 provenance 等其余条款继续有效。对 ADR-023 的持续自治授权与 ADR-024 的 M2 裁决：不改变其内容，正式门执行时点后移。
- **被否替代方案**：① 维持「每单全量测试必绿 + 完整评审」：迁移期临时红测会反复阻塞默认切换与删旧，收敛过慢；② 维持 6–8 并行：吞吐不足以在用户要求的窗口内完成波次；③ 直接宣布跳过全部测试与评审到终态完成：无 build/ABI/内存安全约束会让核心产物失稳，否决，保留四类阻塞面。
- **可推翻条件**：终态收敛完成、稳定化阶段宣布后，本条迁移期条款即由稳定化政策取代（第 8 条自动生效）；任何时候用户可明确要求提前恢复任一测试/评审门。硬门数值变更不在本条权限内。
- **关联**：ADR-023（持续自治）、ADR-028（双端同核心）、ADR-030（重 Rust 轻 JS）、ADR-031（统一核心落地纪律）、`docs/12` §10、`AGENTS.md` §1B、`docs/10` §0.0、`docs/09` §0.1g/§0.1h/§0.1i、`docs/11` §0.1g。
- **状态更新（2026-12-30，as-of `6ac5cc67909a46a1fcbf5b76b94f5fcea29971d7`，M263 文档同步）**：`e415afee4..6ac5cc6` 已合入 17 merge + 20 非 merge 提交（37 提交；M240 BoxExtras Wave C、M242/M247 layout abi-v3、M243 render abi-v3、M244 core 重编、M245 style abi-v3、M246 文档、M248 style AST1 media/state、M249 bridge gridTracks/5-pool + safe-area、M250 kernel-resolver facade stage1、M251 core ABI v3 + `dist-v3`、M252 style content/counters + SCT1、M253 render-plan cutover survey、M254 JS 桥 handoff 段、M255 word119 合同、M256 Web/wx/tools 切 `dist-v3`、M257 三 profile core 重编、M258 render pseudo slice）；统一核心 v1 **1,722,438 B / 112 exports / ABI 1 / caps `0x7e`**（`.br` 466,548 B），v2 `dist-v2` **2,293,158 B / 159 exports / ABI 2 / caps `0xffe`**（`.br` 575,349 B），**v3 `dist-v3` 2,315,944 B / 175 exports（172 函数 + 3 linker）/ ABI 3 / caps `0x1ffe`（`CAP_ARENA_HANDOFF 0x1000`）**（`.br` 581,686 B，feature 默认 off，Web/wx/tools 运行默认已切 `dist-v3`）；布局 dist 1,015,696 B / 37（M247）。**ABI v3 handoff S5-0/S5-0b/S5-1/S5-2a/S5-2b/S5-3/S5-5/S5-6 已合入，S5-7 稳定化待做**；在途 M259/M260/M261（completed 待评审）、M262（active）；ADR-032 第 1–8 条继续有效，迁移期政策与模型策略（UnseeFast DeepSeek V4.1 Flash 1214 默认 / Unsee K3.2 Flash 视觉）不变；终态路线图（W2.x/W3.x/W4/BoxExtras/Stage 4b/5）与 backlog 见 `docs/09` §0.1l/§0.1i，证据见 `docs/11` §0.1j，P6 进度见 `docs/13` §0.1c。
- **状态更新（上一轮，2026-12-30，as-of `e415afee4049f9d4d10bab48379861694885ce62`，M246 文档同步，原文保留）**：`e6e223f7..e415afee4` 已合入 21 merge + 29 非 merge 提交（M212–M241，含 M212/M213 style·font 零拷贝、M214/M225/M226 svg·anim·hit 生产适配、M215/M223 退役 tools/wx standalone 加载器、M224 UST1 gridTracks canonical extension、M228 Web 预烘焙默认 fail-closed 并删运行期 CSS 文本编译、M229 layout UST1 side-table consumer、M230/M241 arena handoff registry 与 `publish_batch`、M231 render abi-v2 filters/backdrop/text-shadow、M232/M233 wx/Web 切 ABI v2 `dist-v2`、M236 style gridTracks + `env()` safe-area、M227/M234/M239 三轮 core 重编；survey M235/M237 台账已 merged）；统一核心 v1 现为 **1,655,589 B / 112 exports / ABI 1 / caps `0x7e`**（`.br` 449,732 B），v2 `dist-v2` **2,197,205 B / 159 exports / ABI 2 / caps `0xffe`**（`.br` 558,910 B，`abi-v2` feature 默认 off、Web/wx 运行默认已切 `dist-v2`）。ADR-032 第 1–8 条继续有效，迁移期政策与模型策略（UnseeFast DeepSeek V4.1 Flash 1214 默认 / Unsee K3.2 Flash 视觉）不变；在途 M240/M242/M243/M244/M245、终态路线图（W2.x/W3.x/W4/BoxExtras/Stage 4b/5）与 backlog 见 `docs/09` §0.1k/§0.1i，证据见 `docs/11` §0.1i。
- **状态更新（更早一轮，2026-12-30，as-of `e6e223f7`，M216 文档同步，原文保留）**：`820de50b..e6e223f7` 已合入 31 merge（M180–M211 + M209/M210 + M217，含 M183 Web boot 默认统一核心、M186 wx 单 core、M190/M191/M193 删 JS arena/过渡件、M195 核心重编、M201–M203 hit/svg/anim 新 crate、M207/M208、M209 layout 零拷贝、M211 ABI v2 链接并产出 `dist-v2` 157 exports / ABI 2 / `0xffe` 而 `abi-v2` feature 默认 off、v1 保持 112 / ABI 1 / `0x7e`）；统一核心 v1 现为 1,585,210 B / 112 exports（`.br` 433,649 B），v2 `dist-v2` 2,147,427 B / 157 exports（`.br` 544,724 B）。ADR-032 第 1–8 条继续有效，迁移期政策与模型策略（UnseeFast DeepSeek V4.1 Flash 1214 默认 / Unsee K3.2 Flash 视觉）不变；在途 M212–M215、M220、M223–M229、终态路线图（W3.x/W4/BoxExtras/Stage 4b/5）与 backlog 见 `docs/09` §0.1j/§0.1i，证据见 `docs/11` §0.1h。
> 后续修订：**ADR-033**（2026-12-31 用户指令）定向细化本条：第 7 条模型策略由全员统一 **Unsee/kimi-k3.2-flash**（历史记录，已被 ADR-034 取代）取代；第 2/3/8 条中「过渡代码与测试债统一留到稳定化阶段修复/清理」的时点对已被终态判死刑的过渡产物不再适用，改为立即在专项清理波次物理删除或重写为终态（第 2/3/4/8 条关于迁移期允许回归、全量 `npm test` 与计时/性能硬门在架构收敛后执行的口径继续有效）；第 6 条波次收尾 push 拓扑明确为 Tower 合入本地 `audit-tower-base` 后由 Chief 直推 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`。原文保留不改写。

---

## ADR-033：100% 终态零历史包袱政策——过渡债立即物理清理、验收硬门与浏览器冒烟后置、模型全员统一 Unsee/kimi-k3.2-flash 与 Tower 直推拓扑（2026-12-31 用户指令）

> **历史记录，已被 ADR-034 取代（模型条款）**：本 ADR 第 4 项（c）的模型策略（全员 `Unsee/kimi-k3.2-flash`）已由 **ADR-034**（2027-01-01 用户指令）取代为后台 worker 与 reviewer 统一显式 `UnseeFast/deepseek-v4.1-flash-1214`；本 ADR 其余条款（100% 终态零历史包袱、过渡债立即物理清理、浏览器冒烟与 M1/M2/M3/L3/L4 硬门后置、Tower 日常 `audit-tower-base` + Chief 直推拓扑）继续 100% 有效。

- **状态**：已批准（用户本人 2026-12-31 明确指令拍板【用户裁决】；本 ADR 细化 ADR-032 的过渡债清理时点、模型策略与波次推送拓扑，不改变 ADR-030「重 Rust 轻 JS」与 ADR-028 双端同核心的终态架构方向，不放宽任何数值硬门，许可证继续为 PolyForm Noncommercial 1.0.0，锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`）只读纪律不变）。
- **背景与用户原话**：ADR-032（2026-12-30）确立架构优先、迁移期允许回归与测试/性能门延后，但在执行中把大量过渡代码、兼容别名、旧 ABI profile 产物目录与过时测试/oracle 留作「稳定化阶段再清理」的挂账债务，导致仓库同时背负多代 ABI、多份核心 dist、假兼容常量与已被取代的文档历史快照。用户于 2026-12-31 明确要求把最终形态完成度推进到 **100% 而不是 99%**，原话为：「无论测试还是构建链，还是任何代码，咱们都不要留历史包袱，全面拥抱最终形态，我希望架构的最终形态完成度是百分之百，而不是百分之99...等到架构完全成为最终形态后，咱们再在浏览器冒烟测试，慢慢调优。」【用户裁决】同日用户在模型通道对比后明确指示「用unsee的kimi没问题，加油」【用户裁决】。
- **决策**：
  1. **目标 = 100% 最终形态、零历史包袱（ZERO historical baggage），不是 99%**：范围覆盖**生产代码**（`src/`、`crates/` 等）、**测试**（`test/`）、**构建链**（`tools/` 构建/打包/重编脚本、Cargo/wasm 构建与产物发布链）、**产物目录命名**与**文档**（`AGENTS.md`、`docs/` 等全部在效说明）。终态只允许一套权威实现、一套权威契约与一套权威产物路径；任何仅因历史版本存在过的兼容壳、开关或目录都不构成保留理由【用户裁决】。
  2. **（a）细化 ADR-032 延期删债条款——过渡包袱立即在专项清理波次物理删除或重写为终态**：ADR-032 中将过渡代码与测试债删除/清理统一推迟到稳定化阶段的条款在此**细化（refine）**如下：下列对象不再作为「永久债务」或长期 backlog 挂账保留，而是**现在（NOW）在专门的清理波次（dedicated cleanup waves）中物理删除（physically deleted）或重写为最终形态（rewritten to final form）**【用户裁决】：
     - **过渡代码（transition code）**与已被终态判死刑的双轨/回退实现；
     - **假兼容别名（fake compat aliases）**：形如 `*_V2 = *_V5` 的旧名转口常量（本树现存实例包括 `src/air-kernel-core/capability-router.mjs:212` `export const CORE_CAP_V2 = CORE_CAP_V5;`、`src/air-kernel-core/core-bootstrap.mjs:206` `export const CORE_BOOTSTRAP_NAMESPACES_V2 = CORE_BOOTSTRAP_NAMESPACES_V5;` 等，共 9 个 `src/` 文件含此类 `_V2 = *_V5` 别名【代码实证】）；调用点直接改用唯一权威名；
     - **`*_MODE_JS` 常量**与对应 JS 回退模式开关（如 `src/air-assembly/assembly.mjs:412` `STYLE_KERNEL_MODE_JS = 'js'` 与 `:429` `RENDER_PLAN_MODE_JS = 'js'`【代码实证】），连同接受这些 mode 的 JS 回退分支一并删除，调用方只保留终态内核路径；
     - **ABI 1–4 profiles**：旧 ABI 1/2/3/4 的 profile 常量表、分支、loader 兼容判断与对应测试 profile 参数（当前权威 profile 以实时契约文件为准【代码实证：本任务基点 `src/air-layout/rust-layout.mjs:193` 为 `CORE_ABI_VERSIONS = Object.freeze([5])`】）；
     - **已退役的多 rev / 多版本解码兼容分支（retired multi-rev decode compatibility branches）**：格式或 schema 一旦升版，旧 rev 解码分支同步物理删除，读写双方只保留当前唯一 rev；
     - **已退役的 standalone dist wasm 二进制（retired standalone dist wasm binaries）**：已被统一核心取代且不再被终态加载链引用的独立 wasm 及其 `.br`/manifest 副本物理删除；仍在役的 crate `dist/*.wasm` 按其自身终态职责保留或随其退役波次删除；
     - **历史 profile 目录命名（historical profile directory names）**：`crates/audit-core/` 下现存 `dist`（ABI 1 旧档，亦称 `dist-v1`）、`dist-v2`、`dist-v3`、`dist-v4`、`dist-v5` 并存【代码实证：本任务 `fs.readdirSync('crates/audit-core')` 实测五个目录均含 `audit_core.wasm`、`audit_core.wasm.br`、`wasm-core-pack.manifest.json`】。在删除旧 `dist-v1..v4`（即旧 ABI 1 `dist` 档、`dist-v2`、`dist-v3`、`dist-v4`）目录后，将 `dist-v5` **归一化为唯一权威目录 `crates/audit-core/dist`**，并在**同一波次/同一提交原子更新全部引用**（`src/` loader/adapter、`tools/` 构建与重编脚本、`test/`、打包配置与 manifest），严禁留下指向已删目录的悬空引用或长期 `dist-vN` 命名；
     - **已删契约的过时测试（obsolete tests of deleted contracts）与测试专用死 oracle（test-only dead oracles）**：包括 `v1-style-contract-oracle.mjs`（本树路径 `test/air-contracts/oracle/v1-style-contract-oracle.mjs`）与 legacy `render-plan-oracle.mjs`（本树路径 `test/air-runtime/oracle/render-plan-oracle.mjs`）【代码实证：两文件在本任务基点均实测存在】（后续状态：两文件及 `oracle/` 目录已于 M596 `fd31f2ca` 物理删除（该提交删除 2 个 oracle 文件并修改 7 个引用文件））；当其所服务的旧契约被终态取代时，随对应清理波次连同只测旧契约的用例一起物理删除，不再用「跳过/容忍失败」把它们留在测试树里；
     - **被取代的文档快照块（superseded doc snapshot blocks）**：如 `AGENTS.md` §2A/§2C 中被上方新注记明确标注已取代的历史坐标块与历史 crate 速查块，物理删除，只保留当前最新非取代注记与有效规则（历史追溯走 git 历史，不在执行指令文件里堆砌快照）【本 ADR 同批已执行 `AGENTS.md` 33 段被取代快照块清理，代码实证】。
  3. **（b）浏览器冒烟、像素/性能硬门与 M1/M2/M3/L3/L4 验收后置到架构 100% 终态之后；诚实红线与未通过状态不变**：
     - **验收执行时点**：**浏览器冒烟测试（browser smoke testing）、像素/盒对齐（pixel/box alignment）、性能优化（performance optimization）以及 M1/M2/M3/L3/L4 硬门验收（hard-gate acceptance）全部在架构达到 100% 最终形态之后运行**。pixel/wall-clock/performance 硬门与全量浏览器冒烟**仍会在架构收敛后完整执行**，只是**当前不用于阻塞架构迁移**【用户裁决】。
     - **迁移期仍保留的底线**：ADR-032 的 build 成功 + 架构/数据完整性/内存安全/ABI 契约正确强制要求与四类评审阻塞面（架构偏离、数据完整性、内存安全、ABI 契约）继续有效；文档/白名单类任务仍跑 `node --test test/smoke.test.mjs` 与 `git diff --check`。迁移期未被删除的终态测试若因默认切换/删旧出现回归，仍按 ADR-032 如实登记，但**已删契约的测试直接删除**，不得借「迁移期允许回归」把已判死刑的旧契约测试永久留在树里或留在 `docs/09` §0.1i backlog 里不清。
     - **诚实汇报红线与里程碑状态绝不放宽**：诚实口径红线（`00` H5 与 `AGENTS.md` §2B）**保持不变**——**绝不伪造通过（never fake passes）**，未测量字段保持 `null`、严禁填 `0`，`windowValid=false` 的 smoke 参考窗绝不升格为正式门结论；在正式门真实跑通前，**M1 / M2 / M3 / L3 / L4 一律维持「未通过 / 未验（NOT-passed）」现状表述**，历史报告不回改、不补写成通过。模板/组件级预热禁令（ADR-012/ADR-025）与 golden 只来自原版 Chrome 等硬边界亦不变。
  4. **（c）模型策略全员统一为 Unsee/`kimi-k3.2-flash`（历史记录，已被 ADR-034 取代）**：
     - **历史记录，已被 ADR-034 取代**：以下 2026-12-31 模型条款仅作历史留档，现行有效模型为后台 worker 与 reviewer 统一显式 `UnseeFast/deepseek-v4.1-flash-1214`（见 ADR-034）。
     - 依据用户 2026-12-31 明确指令「用unsee的kimi没问题，加油」【用户裁决】，所有 worker 与 reviewer（编码、清理、文档、视觉及独立评审）统一使用 **Unsee/kimi-k3.2-flash**（模型标识 `kimi-k3.2-flash`，渠道 `Unsee`）。本条**取代 ADR-032 第 7 条**的 UnseeFast DeepSeek V4.1 Flash 1214 默认模型以及「Unsee K3.2 Flash 仅视觉」分工，也优先于 ADR-026 第 12 条与 ADR-020 中关于早期模型分工的过时表述（ADR-020 关于 503/断流保留 worktree 半成品由新 worker 接续的恢复纪律仍然有效）。
     - **理由与证据分层**：① 用户拍板换用 Unsee Kimi 本身为【用户裁决】；② 通道切换的直接动因来自 2026-12-30～2026-12-31 Tower 多批次会话内的运行观测：UnseeFast DeepSeek 通道反复出现 **tool-result mapping failures（工具结果映射失败）**、**hallucinated empty `/workspace` environment（幻觉出空的 `/workspace` 环境）** 与 **pure-text turn endings（以纯文本结束回合而不发工具调用）**；而 **Unsee Kimi K3.2 Flash 能稳定发出原生工具调用（reliably emits native tool calls）**。上述外部模型通道表现为会话运行观测记录（非本仓代码单元测试可证事实，也不对外部服务商内部机制做因果断言），模型选型结论以用户拍板为准。
  5. **（d）Git / 集成拓扑如实固化（当前 Tower 阶段日常链路）**：
     - **日常开发基分支与目录形态**：日常开发在本地承载 `Fzcpp/audit` 内容的 Tower 基分支 **`audit-tower-base`** 上进行；该分支树**仓根即 audit 内容**（`src/`、`crates/`、`tools/`、`test/`、`docs/`、`AGENTS.md`、`package.json` 直接在根下，**无 `audit/` 前缀**）【代码实证：本 worktree `git rev-parse --show-toplevel` 为 `.tower/worktrees/wt-566` 且上述路径直接在根下；`git worktree list` 显示本地分支 `audit-tower-base` 检出在主工作区，其 `origin` 指向 `https://github.com/Fzcpp/lowpoly-game.git`，因此推送到 `Fzcpp/audit` 必须显式写目标 URL 与 refspec，绝不依赖默认 `origin`】。
     - **日常合并与推送链路**：worker 在各自 worktree 按 scope 提交（不 push）→ 独立 Tower reviewer 评审（`tower.review`）→ Tower 合并（`tower.merge`）进本地 `audit-tower-base` → **由 Chief 将 `audit-tower-base:main` 推送到 `https://github.com/Fzcpp/audit.git`**，推送使用临时 token `http.extraheader`（HTTP 认证头）并设置 `GIT_TERMINAL_PROMPT=0`形态示例：`GIT_TERMINAL_PROMPT=0 git -c http.extraheader="<authorization-header>" push https://github.com/Fzcpp/audit.git audit-tower-base:main`；token 绝不写入仓库文件、脚本入库内容或持久 remote URL，也绝不打印进报告）【用户裁决 + 拓扑事实代码实证】。**绝不推送外层 `lowpoly-game` 的本地 `main`**（本地 `main` 属于外层仓分支命名空间，推到 `Fzcpp/audit` 会串仓），也绝不 force-push 覆盖远端历史。
     - **与 GitHub PR 流及 `tools/pr-gate` 的关系（严禁虚报 PR 检查）**：`tools/pr-gate`（`scope-check.mjs`、`directed-tests.mjs`、`pr-bridge.mjs`【代码实证：三文件在本树 `tools/pr-gate/` 实测存在】）与 GitHub PR 流程是**独立的可选发布/评审路径**（例如里程碑发布、外部协作评审或用户点名走 PR 时启用），**不是当前 Tower 日常合并的必经环节**。Tower 直推 `audit-tower-base:main` 到 `main` **不会运行 GitHub PR 必需检查**（`scope-guard`、`directed-tests`、`kernel-gate` 的 PR 触发检查）；`AGENTS.md` 与 `docs/` 文档**严禁假装/声称这些 PR 必需检查在 Tower 直推上运行或通过**——当前每次合并的实际质量闸是独立 Tower 评审 + Tower merge gate + 本条第 3 项所列 build/四类阻塞面底线。里程碑发布继续遵循 [`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) 与 release-branch（`release/vX.Y`、`git cherry-pick -x` backport、annotated tag `vX.Y.Z`）约定。
     - **与 ADR-027 的关系**：本条保留 ADR-027「`Fzcpp/audit` 为远端唯一源码真源、外层 `lowpoly-game` 标准 submodule gitlink 仅在发布节点 bump、退役 `audit/` 子树导出脚本」的核心拓扑；仅对当前 Tower 高并行阶段的日常集成分支载体（本地 `audit-tower-base` 替代直接在子模块工作区切短命分支开 PR）与推送方式（Chief 直推 `audit-tower-base:main` 替代每合并必开 GitHub PR）作阶段细化。worker 在 worktree 内仍使用仓根相对路径（无 `audit/` 前缀）并按 scope 提交。
- **与既有 ADR / 文档约定的覆盖、细化与维持关系**：
  - **细化 ADR-032**：第 7 条模型策略被本条第 4 项完全取代；第 2/3/8 条中把过渡债清理留到稳定化阶段的部分被本条第 2 项细化为「专项清理波次立即物理删除/重写」；第 3/4/8 条关于全量 `npm test`、pixel/wall-clock/performance 硬门、M1/M2 正式窗与完整质量门在架构收敛/稳定化后恢复的时点安排与本条第 3 项一致并扩展到 M3/L3/L4 与浏览器冒烟统一后置。本条同批执行的 `AGENTS.md` 历史快照块清理即第 2 项在文档域的直接落地。
  - **定向细化 ADR-027 第 1/3/5 条与 `docs/12` §1/§10 的日常路径表述**：仅就当前 Tower 阶段日常集成走本地 `audit-tower-base` + Chief 直推 `audit-tower-base:main`、不逐合并走 GitHub PR 必需检查作出明确；`docs/12` 的 release-branch 发布约定与 `tools/pr-gate` 作为可选路径的地位保留。其他文档（如 `docs/12`、`docs/10`、`docs/09`）与本条冲突的日常模型/清理时点/集成拓扑表述由各自 owner 按后续同步任务对齐到 ADR-033。
  - **维持不变**：ADR-023 持续自治授权与硬门不放宽、ADR-024 M2 裁决（正式执行时点后移至架构 100% 终态后，裁决本身与排除披露纪律不改）、ADR-025 微信小游戏最终验收目标与 boot 预热边界、ADR-026 零 DOM 核心/纯 WebGL2/AIR1 v2 单格式无旧解码兼容（本条第 2 项是其「无旧格式兼容」原则向全部过渡残留的彻底化）、ADR-028 双端同核心与微信终局、ADR-029 包体官方硬限、ADR-030 重 Rust 轻 JS 终态愿景、ADR-031 中未被后续 P6 合入波次超越的 ABI/内存安全纪律。
- **被否替代方案**：
  - **接受 99% 终态，把过渡代码、兼容别名、ABI 1–4 profile、旧 `dist-vN` 目录与死 oracle 留作永久技术债**：直接违背用户「不要留历史包袱、完成度百分之百而不是百分之99」指令，且永久增加每次改动的认知与分支成本，否决。
  - **架构尚未收敛到 100% 终态就全面跑浏览器冒烟与像素/性能硬门并据此阻塞迁移**：在被测架构仍频繁变动时反复做像素对齐与调优必然返工，且容易把 `windowValid=false` 冒烟结果误写为正式门达标；改为架构 100% 终态后统一跑冒烟、对齐、优化与正式硬门，否决前置阻塞。
  - **以「延后测试」为借口在架构 100% 终态后也不恢复硬门或把 M1/M2/M3/L3/L4 写成已过**：违反 H5 诚实红线与 ADR-032 第 8 条，明确否决；后置是时间顺序调整，不是取消硬门。
  - **继续以 UnseeFast DeepSeek 作默认模型、靠人工兜底工具调用失败（历史记录，已被 ADR-034 取代）**：通道反复出现工具结果映射失败、幻觉空 `/workspace` 与纯文本结束回合，严重拖慢高并行清理波次吞吐，且用户已明确拍板改用 Unsee Kimi，否决。该否决仅属 2026-12-31 历史语境，2027-01-01 用户最新指令已改回后台 worker 与 reviewer 统一显式 `UnseeFast/deepseek-v4.1-flash-1214`（见 ADR-034）。
  - **文档声称 Tower 直推会触发并通过 GitHub PR 必需检查，或让 worker 直推 `main`**：与真实执行链不符、违反诚实红线并破坏评审闸；worker 直推还会绕过独立评审，一并否决。
- **可推翻条件**：100% 终态零历史包袱目标、验收硬门后置顺序、全员 `Unsee/kimi-k3.2-flash` 模型策略（历史记录，已被 ADR-034 取代为 `UnseeFast/deepseek-v4.1-flash-1214`）与当前 Tower 日常集成拓扑的变更**仅用户本人拍板可改**。任何数值硬门放宽、伪造测试/像素/性能通过、把未通过里程碑写成通过、提交 token/私钥或向 `Fzcpp/audit` 强推均不可由本条授权推翻，永远属于红线。清理波次全部完成并经实测核实后，可由 Chief 以「后续修订/状态更新」注记登记 100% 终态达成与硬门恢复执行结果（未实测前标【未证实待验】）。
- **关联**：ADR-012、ADR-020、ADR-021、ADR-023、ADR-024、ADR-025、ADR-026、ADR-027、ADR-028、ADR-029、ADR-030、ADR-031、ADR-032；[`../AGENTS.md`](../AGENTS.md) §1/§1A/§1B/§2A/§2B/§2C/§6/§7；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md)（release-branch 约定与 §10，其中与 ADR-032 原模型/删债时点/PR 逐单检查冲突处以本 ADR-033 为准）；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1i（backlog 清理去向）；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4 与 H5；`src/air-kernel-core/capability-router.mjs`、`src/air-assembly/assembly.mjs`、`crates/audit-core/dist*`、`test/air-contracts/oracle/v1-style-contract-oracle.mjs`、`test/air-runtime/oracle/render-plan-oracle.mjs`（两 oracle 已于 M596 `fd31f2ca` 物理删除）、`tools/pr-gate/`【代码实证】。
- **证据标签汇总**：用户 2026-12-31 各项拍板原话与模型/拓扑决定标【用户裁决】；本 ADR 引用的路径、常量、目录、分支与远端配置事实均已在本 worktree（基点 `6bb7e303`）只读核实，标【代码实证】；**100% 终态零历史包袱的最终达成度、清理后全量测试、浏览器冒烟、像素/盒对齐、性能优化与 M1/M2/M3/L3/L4 硬门结果当前均未验证**，标【未证实待验】，在正式实测前一律不得宣称通过。

---

## ADR-034：deepseek 全员模型、弹性并发与核心展平/二进制收口路线（2027-01-01）

- **状态**：已批准（用户 2027-01-01 明确指令拍板【用户裁决】；本 ADR 取代 ADR-033 中的 kimi 模型条款，并取代 ADR-032 第 6 条的固定 32 并行上限；ADR-033 其余 100% 终态零包袱与硬门后置条款继续 100% 有效；不改变 ADR-030「重 Rust 轻 JS」与 ADR-028 双端同核心终态方向，不放宽任何数值硬门，许可证继续为 PolyForm Noncommercial 1.0.0，锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`）只读纪律不变）。
- **背景与用户原话**：用户 2027-01-01 多次明确指令：① 后台 worker 与 reviewer **一律使用 deepseek**，现行有效模型标识为 `UnseeFast/deepseek-v4.1-flash-1214`（max 思考），并明确纠正不得有后台 agent 继续使用 kimi 模型（`tower.spawn` 的 reviewer 省略 `model` 会默认落到 `kimi-code/k3.2-flash`）；② 并发策略「并行度弹性保持 ~60，不要强求，要做有用的工作而不是凑数」（取代固定波次上限 32 与此前短暂提过的 100 硬拉）；③ 继续推进核心展平后的二进制收口路线【用户裁决】。
- **决策**：
  1. **（a）模型策略：后台 worker 与 reviewer 统一显式 `UnseeFast/deepseek-v4.1-flash-1214`**：Chief 调用 `tower.spawn` 时 worker 与 reviewer 都必须**显式传 `model: 'UnseeFast/deepseek-v4.1-flash-1214'`**（max 思考），确保不再有后台 agent 落到 kimi 模型。本条**取代 ADR-033 第 4 项（c）的 kimi 模型条款**（ADR-033 的模型条款仅作历史记录保留）；**ADR-033 其余 100% 终态零历史包袱与硬门后置条款继续 100% 有效**（详见 [`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10.4 与 [`../AGENTS.md`](../AGENTS.md) §1B 第 7 条）。
  2. **（b）弹性并发约 60、真活优先不强凑**：并行度**弹性保持约 60 并发**（可按真活供给与锁状况上下浮动，不设死线、不强凑）；**严禁制造无价值任务凑并发**——要做有用的工作而不是凑数。本条取代 ADR-032 第 6 条的「每波最多 32 个并行 worker」固定上限（`docs/12` §10.2 同步；每波收尾由 Tower/Chief 统一 commit+push 与 worker 不 push 纪律不变）。
  3. **（c）已合入事实——COREFLAT 核心展平【代码实证】**：`crates/audit-core` 已删除 `abi-v2`/`abi-v3`/`abi-v4`/`abi-v5` 四个数值 meta-feature，`Cargo.toml` 现为 `[features] default = []`（唯一构建 profile 即统一核心 ABI 5，直接经 `[dependencies]` 各 kernel feature 列表选择）；`crates/audit-core/src/` 零 `cfg(feature = "abi-*")` 分支（实测 0 处），裸 `cargo test` 即统一核心契约测试；提交 `a65055f9`（M111 flatten audit-core numeric abi meta-features，经 merge `2ed7e66a` 合入本 worktree 祖先）。产物 `crates/audit-core/dist/audit_core.wasm` 实测：**ABI 5**、caps **`0x7ffffffe`**、**297 函数导出**、`0 imports`、单 `memory`、当前 300 exports = 297 函数 + 1 memory + 2 linker global（`__data_end`/`__heap_base`）。
  4. **（d）紧接的核心收口顺序（独占核心重编波次依次推进，避免并行重编抢同一核心）**：
     - **a) STRIP+skewY**：剥掉 `__data_end`/`__heap_base` 两个 linker global 导出，解决 iOS `WXWebAssembly` 的 Global 导出限制；目标导出面 **298 exports = 297 函数 + 1 memory + 0 global**；同时修 `crates/audit-style-kernel/src/values.rs` 的 `skewy` 单参数角度 bug（当前 `skewy` 分支把 `ax` 固定 `0.0`、`ay` 读 `args[1]` 缺省 `"0deg"`，导致唯一参数被忽略，应把 `args[0]` 作为 Y 轴角度）。
     - **b) VALABI**：按 SVA survey 给 `src/air-style/values.mjs` 剩余 `resolveLength`/`evaluateCalc` 等 Rust 已有 `pub fn`（`crates/audit-style-kernel/src/values.rs` 的 `resolve_length`、`evaluate_calc` 等）补 C ABI 导出与 `value-core-adapter` 方法，**一次重编统一定导出数**（与 STRIP 后导出面原子同步 live pin）。
     - **c) 非核心 20 个独立 crate dist 目录分批物理删除**：按 ADR-033 零历史包袱政策分批物理删除（SD 波次已覆盖其中 16 个；余 `audit-font-shaper`/`audit-layout-kernel`/`audit-style-kernel` 主 dist 待占用测试释放后清理）。截至本 ADR 落盘，本 worktree 实测非核心 crate 仍存在 20 个 `dist*` 目录【代码实证】，清理波次尚未全部合入【未证实待验】。
     - **d) 目录正名**：全部依赖切换完成后，将 `crates/audit-core/dist-v5` **原子 `git mv` 正名为唯一权威 `crates/audit-core/dist`**，并同步全部代码、测试、构建与 manifest 引用（数值 **ABI 5 不变**）。
  5. **（e）重申 ADR-033 硬门后置与诚实红线**：**M1 / M2 / M3 / L3 / L4 仍未通过/未验（NOT-passed）状态不变**，绝不伪造通过、未采样字段保持 `null` 不填 `0`、`windowValid=false` 的 smoke 参考窗不升格为正式门；不推本地 `main`（属外层 `lowpoly-game` 历史）、不推默认 `origin`、绝不 force-push、token 不写入仓库文件或持久 remote URL；Tower 日常直推不虚报 GitHub PR 必需检查已跑。
- **与既有 ADR / 文档约定的覆盖、细化与维持关系**：
  - **取代 ADR-033 模型条款**：ADR-033 第 4 项（c）的 `Unsee/kimi-k3.2-flash` 全员模型被本条第 1 项取代；ADR-033 的 100% 终态零历史包袱、过渡债立即物理清理、浏览器冒烟与 pixel/box/性能及 M1/M2/M3/L3/L4 硬门后置、Tower 日常 `audit-tower-base` + Chief 直推拓扑全部继续有效。
  - **取代 ADR-032 第 6 条并行上限**：原「每波最多 32 个并行 worker」由本条第 2 项弹性并发约 60 取代；ADR-032 的架构优先（第 1 条）、迁移期允许回归（第 2 条）、逐任务测试延后（第 3 条）、性能/计时测试不修不重跑（第 4 条）、四类评审阻塞面（第 5 条）、每波收尾 commit+push（第 6 条收尾部分）与稳定化阶段恢复全部质量门（第 8 条）继续有效。
  - **维持不变**：ADR-023 持续自治授权、ADR-024 M2 裁决、ADR-025 微信小游戏最终验收目标与 boot 预热边界、ADR-026 零 DOM 核心/纯 WebGL2/AIR1 v2 单格式、ADR-027 源码真源与 submodule 发布纪律、ADR-028 双端同核心、ADR-029 包体官方硬限、ADR-030 重 Rust 轻 JS、ADR-031 ABI/内存安全纪律。
- **被否替代方案**：
  - **继续让后台 worker/reviewer 落到 kimi（含 reviewer 省略 `model` 走默认）**：违背用户「后台一律 deepseek」最新指令，否决；必须显式传 `UnseeFast/deepseek-v4.1-flash-1214`。
  - **维持固定 32 并行上限或硬拉 100 并发**：前者吞吐不足，后者靠凑任务制造无价值工作，均违背「弹性 ~60、不要强求、做有用的工作而不是凑数」，否决。
  - **STRIP/VALABI 分波并行重编同一核心**：会互相覆盖 `dist-v5` 产物与 live pin，改为独占核心重编波次依次推进，否决并行抢编。
- **可推翻条件**：模型策略（`UnseeFast/deepseek-v4.1-flash-1214`）、弹性并发目标（约 60）、核心收口顺序与目录正名计划的变更**仅用户本人拍板可改**。任何数值硬门放宽、伪造测试/像素/性能通过、把未通过里程碑写成通过、提交 token/私钥或向 `Fzcpp/audit` 强推均不可由本条授权推翻，永远属于红线。
- **关联**：ADR-023、ADR-024、ADR-025、ADR-026、ADR-027、ADR-028、ADR-029、ADR-030、ADR-031、ADR-032、ADR-033；[`../AGENTS.md`](../AGENTS.md) §1/§1A/§1B/§2A/§2B/§6/§7；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10（§10.2 弹性并发、§10.4 模型策略）；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4 与 H5；`crates/audit-core/Cargo.toml`、`crates/audit-core/src/`、`crates/audit-core/dist/audit_core.wasm`、`crates/audit-style-kernel/src/values.rs`、`src/air-style/values.mjs`、`src/air-style/value-core-adapter.mjs`、`src/air-kernel-core/core-loader.mjs`【代码实证】。
- **证据标签汇总**：用户 2027-01-01 模型/并发/核心收口指令标【用户裁决】；COREFLAT 已合入事实（`a65055f9`、`default = []`、`src/` 零 `cfg(feature = "abi-*")`、`dist-v5` 297 函数 / ABI 5 / caps `0x7ffffffe` / 300 exports 含 2 linker global、`values.rs` `skewy` 单参数 bug 位置、非核心 20 个 `dist*` 目录）为本 worktree 实测【代码实证】；STRIP/VALABI/SD 清理/目录正名的完成度与最终导出数、以及 M1/M2/M3/L3/L4 验收当前均未验证，标【未证实待验】，在正式实测前不得宣称通过。


**ADR-035（2027-01-01 用户指令）：并发硬上限 32、全员 UnseeFast DeepSeek V4.1 Flash 与零包袱收口**

- **状态**：已批准（用户 2027-01-01 最新明确指令拍板【用户裁决】）。本 ADR 取代 **ADR-034 第 2 项（b）的弹性并发目标约 60**，并**再次确认** ADR-034 第 1 项（a）的全员模型条款；ADR-032/ADR-033/ADR-034 其余条款（架构优先、100% 终态零历史包袱、硬门后置、Tower 日常集成与推送拓扑、核心收口顺序）继续有效；不放宽任何数值硬门，许可证继续为 PolyForm Noncommercial 1.0.0，锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`）只读纪律不变。
- **背景与用户原话**：用户 2027-01-01 最新指令：「并行度上限 32，如果能提升并行度尽量提升到 32，全力以赴！」。该指令将并发策略从 ADR-034 的「弹性目标约 60、不设死线」收敛为明确的硬上限 32，并要求在硬上限内尽量把真实有用的并行度提升到 32【用户裁决】。
- **决策**：
  1. **（a）并发硬上限 32，取代 ADR-034 弹性目标约 60**：在途后台 agent **硬上限 32**，**worker 与 reviewer 合并计数**；计数以 harness `TaskList` 的实时在跑任务为准，**不以可能陈旧的 roster 条目计数**（roster 历史/已结束条目不得当作在途并发）。**持续目标约 26–30 个真实有用的并行任务**（尽量接近硬上限 32），由 Tower/主管按真实缺口派发；**严禁制造无价值任务凑并发（fake busywork）**——要做有用的工作而不是凑数。ADR-034 第 2 项（b）「弹性保持约 60、不设死线」与「取代固定 32 上限」的表述由本条取代；`docs/12` §10.2 与 `AGENTS.md` §1B 第 6 条同步更新。
  2. **（b）全员模型再次确认：所有 `tower.spawn` 的 worker 与 reviewer 必须显式传 `model: 'UnseeFast/deepseek-v4.1-flash-1214'`**：ADR-034 第 1 项（a）的模型条款继续 100% 有效并由本条再次确认；worker 与 reviewer 一律显式传该模型标识（子代理模型提示同样约束该模型），不得省略 `model` 落到 kimi 默认模型。
  3. **（c）日常集成拓扑不变（ADR-033）**：worker 按 scope 在各自 worktree 提交且不 push → 独立 Tower reviewer `tower.review` → Tower `tower.merge` 串行合入本地 `audit-tower-base` → Chief 以临时 token `http.extraheader` 并设 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 显式推送 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`（不推本地 `main`、不推默认 `origin`、不 force-push、不虚报 GitHub PR 必需检查已跑）。不改变 ADR-033 的 Tower 日常合并通道与 Chief 推送职责。
  4. **（d）零包袱收口不变（ADR-033 / ADR-034）**：100% 终态零历史包袱政策与 ADR-034 的核心收口顺序（STRIP+skewY → VALABI → 非核心 dist 分批物理删除 → 目录正名）继续有效；本 ADR 不新增任何清理完成度声明，未实测的清理/验收事实一律维持【未证实待验】。
- **与既有 ADR / 文档约定的覆盖、细化与维持关系**：
  - **取代 ADR-034 第 2 项（b）**：弹性并发目标约 60 / 不设死线由本条硬上限 32（持续目标约 26–30）取代；ADR-034 第 1 项（a）模型条款、第 3/4/5 项（COREFLAT 事实、核心收口顺序、硬门后置与诚实红线）继续有效。
  - **维持 ADR-032 / ADR-033**：架构优先、迁移期允许回归、逐任务测试延后、性能/计时测试不修不重跑、四类评审阻塞面、每波收尾 commit+push 与 100% 终态零包袱/硬门后置/诚实红线全部维持不变；原 ADR-032 第 6 条「每波最多 32 个并行 worker」的数值巧合不构成旧条款复活，现行口径以本条「worker + reviewer 合并硬上限 32」为准。
  - **同步文档**：`docs/12-WORKFLOW-PR-FLOW.md` §10（§10.2 并发、§10.4 模型）与 `AGENTS.md` §1B 第 6/7 条同步本条；不修改任何既有 Markdown `#` 标题行。
- **被否替代方案**：
  - **维持 ADR-034 弹性目标约 60 / 不设死线**：违背用户「并行度上限 32」最新指令，否决。
  - **为凑满 32 制造无价值任务（fake busywork）**：违背「做有用的工作而不是凑数」与诚实红线，否决。
  - **spawn worker/reviewer 时省略 `model` 走默认**：会落到 kimi 默认模型，违背全员 `UnseeFast/deepseek-v4.1-flash-1214` 指令，否决。
- **可推翻条件**：并发硬上限 32 与持续目标约 26–30、全员显式 `UnseeFast/deepseek-v4.1-flash-1214` 模型策略的变更**仅用户本人拍板可改**。任何数值硬门放宽、伪造测试/像素/性能通过、把未通过里程碑写成通过、提交 token/私钥或向 `Fzcpp/audit` 强推均不可由本条授权推翻，永远属于红线。
- **关联**：ADR-023、ADR-027、ADR-028、ADR-030、ADR-032、ADR-033、ADR-034；[`../AGENTS.md`](../AGENTS.md) §1/§1A/§1B/§2A/§2B/§6/§7；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10（§10.2 并发、§10.4 模型）；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4 与 H5；Tower harness `TaskList` 在途任务计数【运行观测】。
- **证据标签汇总**：用户 2027-01-01「并行度上限 32」与全员模型指令标【用户裁决】；以 harness `TaskList` 实时在跑任务计数（而非陈旧 roster）为运行口径标【运行观测】；ADR-034 既有条款、ADR-033 拓扑与 100% 零包袱政策为既有记录【代码实证】；清理完成度与 M1/M2/M3/L3/L4 验收状态仍为【未证实待验】，在正式实测前不得宣称通过。

---

## ADR-036：后台全员模型修订为 Unsee/kimi-k3.2-flash 并保留并发硬上限 32（2027-01-01）

- **状态**：已批准（用户 2027-01-01 最新明确指令拍板【用户裁决】）。本 ADR 取代 **ADR-034 第 1 项（a）与 ADR-035 第 2 项（b）中的模型条款**（即「全员统一使用 `UnseeFast/deepseek-v4.1-flash-1214`」条款，同时取代 ADR-035 前序摘要中把该模型条款表述为现行结论的部分），并**保留 ADR-035 其余全部条款不变**（并发硬上限 32、每波收尾推送纪律、日常集成拓扑与 100% 终态零历史包袱条款均继续有效）。ADR-034/035 历史原文保留不改，仅在本文说明修订关系；不放宽任何数值硬门，许可证继续为 PolyForm Noncommercial 1.0.0，锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`）只读纪律不变。
- **背景与用户原话**：用户 2027-01-01 最新明确指令：「后台Agent统一用 Unsee 的 kimi-k3.2-flash，继续优化。」并明确 spawn reviewer 也必须显式传 `model` 为 `Unsee/kimi-k3.2-flash`【用户裁决】。当前 `AGENTS.md` 与 `docs/DECISIONS.md` ADR-034/035 中仍写 `UnseeFast/deepseek-v4.1-flash-1214`，需要同步避免文档与现行执行不一致。
- **决策**：
  1. **（a）现行有效模型标识：全员后台统一显式 `Unsee/kimi-k3.2-flash`**：所有新派后台 worker 与 reviewer（编码、清理、文档、视觉及独立评审）统一使用 **`Unsee/kimi-k3.2-flash`**（**max 思考强度**；当前 harness 子代理候选模型列表已确认 `Unsee/kimi-k3.2-flash` 该精确别名存在【运行观测】）。本条**取代 ADR-034 第 1 项（a）与 ADR-035 第 2 项（b）中「统一使用 `UnseeFast/deepseek-v4.1-flash-1214`」的模型条款**；ADR-034/035 历史原文保留不改，其中旧模型标识仅作历史记录，不再作为现行执行依据。
  2. **（b）执行硬要求：`tower.spawn` 必须显式传 `model: 'Unsee/kimi-k3.2-flash'`**：Chief/主管在调用 `tower.spawn` 派发**所有**后台 worker 与 reviewer 时均必须显式传入 `model: 'Unsee/kimi-k3.2-flash'`（含 `kind: 'reviewer'`），**不得省略 `model` 让 Tower 落入内置默认**（内置默认可能落到非指定渠道或 `kimi-code/k3.2-flash` 等非目标标识）。worker 与 reviewer 共同硬约束不变：在 `tower.complete` / `tower.review` 返回 `ok:true` 之前每条消息必须携带原生工具调用，禁止纯文本结束回合。
  3. **（c）ADR-035 其余条款与日常集成拓扑不变**：并发硬上限 **32** 不变（worker + reviewer 合并计数，以 harness `TaskList` 实时在跑任务为准，不以陈旧 roster 条目计数；持续目标约 **26–30** 个真实有用的并行任务，真活优先、**严禁凑数**）；**每波收尾 Chief 统一 commit/push**（worker 只在自己的 worktree 内按 scope commit、绝不 push）；**日常集成 Tower 独立评审（`tower.review`）→ `tower.merge` 到 `audit-tower-base` → Chief 用临时 token `http.extraheader` 并设 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 直推 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`**（不推本地 `main`、不推默认 `origin`、不 force-push、不虚报 GitHub PR 必需检查已跑）全部不变。
  4. **（d）ADR-033 零历史包袱与诚实红线不变**：100% 终态零历史包袱政策、浏览器冒烟与 pixel/box/性能硬门及 M1/M2/M3/L3/L4 硬门在架构达 100% 终态后统一运行的后置安排不变；诚实口径红线不变——所有非干净窗参考测量一律标注 `windowValid=false`，**M1/M2/M3/L3/L4 当前仍未通过/未验**（NOT-passed）状态不变，绝不伪造通过、未采样字段保持 `null` 不填 `0`、不把 `windowValid=false` 参考窗升格为正式门。
- **与既有 ADR / 文档约定的覆盖、细化与维持关系**：
  - **修订 ADR-034 与 ADR-035 的模型条款**：ADR-034 第 1 项（a）与 ADR-035 第 2 项（b）的 `UnseeFast/deepseek-v4.1-flash-1214` 模型条款由本条第 1/2 项取代为全员显式 `Unsee/kimi-k3.2-flash`；ADR-034 其余条款（核心收口顺序 STRIP+skewY → VALABI → 非核心 dist 分批物理删除 → 目录正名、硬门后置与诚实红线）与 ADR-035 其余条款（并发硬上限 32、日常集成拓扑、零包袱收口）全部继续有效。历史模型沿革：ADR-033（2026-12-31）曾为 `Unsee/kimi-k3.2-flash`（当时用户原话「用unsee的kimi没问题，加油」，未指定 Unsee 渠道前缀与现行精确标识的记录差异见 ADR-033）→ ADR-034/035（2027-01-01）曾为 `UnseeFast/deepseek-v4.1-flash-1214` → 本条 ADR-036（2027-01-01）统一为 `Unsee/kimi-k3.2-flash`。
  - **同步文档与超 scope 对齐**：`AGENTS.md` 顶部摘要、必读顺序第 5 条、§1B 第 7/9 条与 §7 第 3 条由本条同步更新；`docs/12-WORKFLOW-PR-FLOW.md` §10.4（及 §10 表格模型行、文首摘要）与 ADR-034/035 冲突的现行模型表述亦以本条为准，该文件不在本任务 scope 内，已另以 `tower.finding` 登记交由 Chief/对应 owner 同步。`test/smoke.test.mjs` 仅校验 ADR-001～ADR-022 存在性与 16 篇文档文件名白名单，不要求在 `README.md` 登记 ADR-036，故本任务不修改 `README.md`。
- **被否替代方案**：
  - **继续沿用 `UnseeFast/deepseek-v4.1-flash-1214` 或混用 kimi 渠道默认模型**：违背用户「后台Agent统一用 Unsee 的 kimi-k3.2-flash，继续优化」最新指令，否决。
  - **spawn reviewer 省略 `model` 走 Tower 内置默认**：内置默认不保证等于 `Unsee/kimi-k3.2-flash`，会造成文档与现行执行再次不一致，否决。
  - **借模型调整改动并发上限 32、每波收尾推送或日常集成拓扑**：用户未要求改动，且 ADR-035 其余条款明确保留，否决。
- **可推翻条件**：全员模型标识 `Unsee/kimi-k3.2-flash`（及显式传参要求）的变更**仅用户本人拍板可改**。并发硬上限 32 与持续目标约 26–30 同样仅用户本人拍板可改。任何数值硬门放宽、伪造测试/像素/性能通过、把未通过里程碑写成通过、把 `windowValid=false` 写成正式门达标、提交 token/私钥或向 `Fzcpp/audit` 强推均不可由本条授权推翻，永远属于红线。
- **关联**：ADR-023、ADR-027、ADR-028、ADR-030、ADR-032、ADR-033、ADR-034、ADR-035；[`../AGENTS.md`](../AGENTS.md) §1/§1A/§1B/§7；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10（§10.2 并发、§10.4 模型）；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4 与 H5。
- **证据标签汇总**：用户 2027-01-01「后台Agent统一用 Unsee 的 kimi-k3.2-flash，继续优化」指令与 spawn reviewer 显式传 model 要求标【用户裁决】；当前 harness 子代理候选模型列表含精确别名 `Unsee/kimi-k3.2-flash` 为任务下发方确认的候选列表事实，标【运行观测】（本任务为纯文档任务，未自行调用 `tower.spawn` 实测）；本 ADR 的修订关系、并发硬上限 32 与日常集成拓扑为本文与 `AGENTS.md` 文本规则记录【代码实证】；M1/M2/M3/L3/L4 正式验收状态仍为【未证实待验】（未通过/未验），在正式实测前不得宣称通过。

---

## ADR-037：零容错零回退与 100% 终态收口政策（2027-01-02 用户指令）

- **状态**：已批准（用户 2027-01-02 最新明确指令拍板【用户裁决】，自 2027-01-02 起生效）。**编号核对说明**：落笔前只读核对本文件尾部，最高 ADR 编号为 **ADR-036**（`## ADR-036` 标题；ADR-035 位于 ADR-034 与 ADR-036 之间、以加粗段落标题 `**ADR-035…**` 形式登记），故本条按顺序取下一编号 **ADR-037**。本 ADR 显式取代任何「因既有测试 pin 锁定而保留 fallback / fail-open 代码」的惯例，并将 **ADR-033** 的 100% 终态零历史包袱政策扩展到**运行时零容错零防御性回退**与**非运行时历史资产清理**；不改变 **ADR-030** 重 Rust 轻 JS、**ADR-028** 双端同核心的终态方向，不放宽 `00` §3/§4 任何数值硬门，许可证继续为 PolyForm Noncommercial 1.0.0，锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`）只读纪律不变。
- **背景与用户原话**：
  - **用户原话（2027-01-02，逐字引用）**【用户裁决】：「咱们不要任何容错性，不要任何防御性回退。你提到的这些问题，都要解决，咱们要百分百最终形态！」
  - **代码现状盘点（只读核实，作为后续清理波次靶点，非宣称已删除）**【代码实证】：ADR-033 已推动模式开关收口，`src/air-web-boot/boot.mjs` 的 `LEGACY_BOOT_OPTION_KEYS`（含 `styleKernelMode`、`styleKernelFallback`、`renderPlanMode`、`renderPlanFallback` 等）在入口显式抛错 fail-closed；但引擎/运行时与随包适配器代码中仍残留多类静默容错与双路回退：
    1. **shader prelink 失败/超时回退同步 `compileShaderProgram`**：`src/air-render/renderer.mjs` 的 `materializeDeferredBuiltinProgram` 在 handle 取不到 program 或抛错时 `catch { prog = null; }`，随后 `prog = compileShaderProgram(self.gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER)`；`src/air-web-boot/boot.mjs` 预链段亦存在 `catch { /* fail-open: keep default synchronous compile */ }` 及 `raceState === 'failed'` 后交回渲染器默认同步编译路径。
    2. **composite prewarm 未 ready 取消并回退 `compileAndLinkCompositePrograms`**：`src/air-composite/blur.mjs` 的 `takePrewarmedCompositeEntries` 在 `state.status !== 'ready'` 时取消预热（`cancelCompositePrewarm`）并返回 `null`，`createCompositePrograms` 随即执行 `const entries = prewarmed || compileAndLinkCompositePrograms(gl);` 走第二路径同步编译链接。
    3. **air-adapter legacy delete-on-finish parallel-link warmup bridge 回退与吞错**：`tools/browser-adapter/runtime/air-adapter.mjs` 早期 GL 预热处优先调 `Symbol.for('air.adapter.retained-composite-prewarm')`，若不存在则回退 `Symbol.for('air.adapter.parallel-warmup')` 的 `startAdapterParallelProgramWarmup`（`src/air-render/parallel-link.mjs` 注册的 legacy 并行 warmup 桥，内部带 delete-on-finish / `catch { // fail-open per pair }` 逻辑），外层再包 `catch { // Early GL/shader warmup is best-effort... }` 吞掉 GL/预热异常。
    4. **吞错 `catch` 与兼容分支**：`src/air-composite/blur.mjs` 与 `src/air-render/parallel-link.mjs` 多处 `catch { /* best-effort */ }` / `catch { /* best-effort cleanup */ }`；旧格式 / 旧 ABI / 旧 decoder 兼容回退分支；以及契约已规定具体类型处仍做 `typeof x.get === 'function'` 的 custom-object `.get` 兼容回退（如 `src/air-vnode/document.mjs` `typeof at.get === 'function' ? at.get(...) : e.getAttribute(...)`、`src/air-assembly/` 多处 `typeof table.get === 'function'` 双分支）。
  - 上述行内位置随并行清理波次推进会移动，执行时一律以实时源码与 mission `Scope` 核对为准；本任务（M1134）为纯政策文档任务，不直接修改 `src/`、`tools/`、`crates/`、`test/`。
- **决策**：
  1. **（1）零容错、零防御性回退（ZERO fault-tolerance & ZERO defensive fallback，fail-closed 单路径）**：
     - **清除对象**：移除引擎/运行时及随运行包发布的适配器代码中**全部**静默容错与回退路径——包括吞错后继续或返回兜底值的 `catch {}`、`catch { return fallback; }`、`catch { /* best-effort */ }`，以及一切双路径回退（double-path fallback），明确点名：① shader prelink 失败/超时回退同步 `compileShaderProgram`；② composite prewarm 未 ready 取消后回退 `compileAndLinkCompositePrograms`；③ air-adapter 的 legacy delete-on-finish parallel-link warmup bridge 回退；④ 旧格式 / 旧 ABI / 旧 decoder 兼容回退；⑤ 契约规定具体类型处的 custom-object `.get` 兼容回退。运行时只保留契约规定的**唯一终态执行路径**；预热/预链若作为该单路径的一部分存在，其失败或超时同样只能 fail-closed 报错，绝不切到另一套编译路径继续跑。
     - **唯一允许的两种 `try` 模式**：(a) `try { ... } finally { ... }`——仅用于确定性资源清理（释放 GL program/shader/buffer、清 timer、释放临时句柄等），`finally` 不得吞错或把失败改成成功；(b) `catch (err) { ...最小确定性清理...; throw err; }`——或包装为带 `cause` 的类型化错误（typed error）后重新抛出。**绝不 swallow（吞错），绝不返回 fallback 值**（也不得把异常静默转成 `null`/`false`/空数组交给上层继续跑）。
     - **必须 fail-closed 显式上报的错误**：shader 编译/链接失败、wasm ABI / export 不匹配（ABI 版本、caps 或必需导出集不符）、必需字体/纹理/sidecar 资源损坏或缺失、非预期 GL 异常，**必须 fail-closed 并以显式类型化错误（带稳定 `code` 与 `cause`）surfaced 到该模块文档化的错误通道**（如 boot 的 `AirWebBootError` 抛出/reject、核心 loader 的 `CoreLoaderError`、适配器契约规定的错误上报通道等），**绝不静默降级像素（silently degrade pixels），绝不伪造成功（fake success）**。
     - **显式 fail-closed 校验 ≠ 回退，必须保留且加强**：已退役 legacy mode knobs（`boot.mjs` `LEGACY_BOOT_OPTION_KEYS` 中的 `styleKernelMode` 等）继续保持入口拒绝、绝不复活；凡对非法/退役选项、未知 capability 位、旧 ABI 版本做**显式抛错拒绝（fail-closed validation）**的逻辑均属终态契约防线，**严禁误删**——本条删的是「出错后偷偷换一条路继续跑」的回退，保留并强化的是「不符契约立即明确报错」的校验。
  2. **（2）与测试 pin 及 ADR-032/ADR-033 的关系**：
     - **显式取代测试锁回退惯例**：ADR-037 **显式取代（explicitly supersedes）**任何更早的「因测试 pin 锁定而保留 fallback / fail-open 代码」的做法与默契。
     - **同提交更新或删除锁定回退的测试**：对**明确以 ADR-037 任务单立项的清理 mission**，若既有测试 pin——包括函数体 sha256、源码片段匹配（source slice match）、调用次数计数（call count）或 fail-open / fallback 行为断言——锁定了本次正在移除的回退或容错行为，该 mission **必须在同一个提交（SAME commit）中更新或删除该遗留测试**：物理删除过时的回退契约测试（obsolete fallback contract tests），或将其改写为断言类型化 fail-closed 错误（typed fail-closed errors，断言错误类型/`code` 及失败时不产出降级结果）；**绝不为了迁就过时测试而保留回退代码**。若被 pin 的测试文件不在当前 `Scope` 内，必须先通过 `tower.send` 请求 Chief 扩充 `Scope` 或由 Chief 协调同批原子提交，不得拆成「先留回退代码」或「先留孤儿 pin」的非原子交付。
     - **scope 外 pin 与 ADR-032/033 保留部分**：在 ADR-037 清理 scope **之外**，既有 ABI / contract / memory pins 仍按原规则生效，不作普遍豁免。ADR-032 的迁移期允许（未锁定被删回退的其余终态契约）测试回归并如实登记、逐任务定向测试与全量 `npm test` 及性能/计时硬门延后到稳定化/架构 100% 后恢复继续有效；ADR-033 的本地 `audit-tower-base` 日常集成 + Chief 直推 `audit-tower-base:main` 拓扑（worker 只在自己 worktree 按 scope commit、绝不 push）继续有效。
  3. **（3）重 Rust 轻 JS（ADR-030）持续收敛，零兼容单路径语义**：render-plan decode/match（渲染计划解码/匹配）、runtime text scan/segmentation（运行时文本扫描/分段）、instance batching（实例批处理）等继续按 ADR-030 增量迁入 Rust 持久统一核心，遵循 **zero-compat 单路径语义**——每完成一块迁移并切换，JS 侧只保留薄绑定/线格式封装与宿主桥，**严禁保留与已迁移 Rust 路径并存的 JS fallback 副本实现（JS fallback duplicate implementation）**。ADR-037 明确禁止「Rust 主实现 + JS 备用实现兜底」的双实现结构。
  4. **（4）非运行时历史资产清理（扩展 ADR-033 100% 零历史包袱）**：
     - **清理对象与时点**：在**依赖核验（dependency verification）完成后**，于专门的清理波次（dedicated waves）中物理删除或重写：`prototypes/`、历史 `reports/`（非现行 CI/看板输入的历史报告与快照）、早期阶段 `tools/`（`m0`/`m0b`/`m1`/`m2`/`m3`/`mountir`/`lk2` 等早期阶段工具目录）、死测试 oracle（dead test oracles）与过时迁移 pin 测试（obsolete migration-pin tests）。
     - **CI / 自动化 / 看板在用输入硬保护**：**绝不删除 CI 必需的脚本与工作流输入**——包括外层 `lowpoly-game` 的 deploy / `build-site` 自动化、audit 自动同步（audit auto-sync / gitlink sync）、`kernel-gate` / `check-core`（`tools/air-core-gate/check-core.mjs` 等）——**也绝不删除被 `audit-lab` 看板消费的输入**（如看板 `tools/refresh.mjs` 收集的 `reports/` 数据与工具输出）；若某资产属于上述在用输入而确需退役/迁移，**必须在同一个协调步骤中同步原子更新其全部引用**（workflow、`package.json` scripts、`tools/pr-gate`、外层仓构建/同步配置、看板收集器及相关测试）后方可删除，严禁留下悬空引用。
     - **文档同步与 16 篇文件名白名单**：相关文档（`09`/`11` 等）由**获指派的后续文档波次（assigned follow-up doc waves）**依据实测结果如实更新；严格保持 **16 个已登记 `docs/*.md` 文件名白名单**（`00`～`14` 与 `DECISIONS.md`），**禁止新增任何未登记的 `docs/*.md` 文件**（新 ADR 一律追加到 `docs/DECISIONS.md`）。
  5. **（5）不变红线重申**：
     - **诚实红线**：`windowValid=false` 的 smoke/参考测量绝不升格为正式 `windowValid=true` 窗；未测量字段保持 `null`、绝不填 `0`；**M1 / M2 / M3 / L3 / L4 仍全部未通过/未验（NOT-passed / unverified）**，**L4 未测量（L4 not measured）**，绝不伪造通过或像素/性能达标。
     - **模型红线（ADR-036 不变）**：所有后台 worker 与 reviewer（含 `kind: 'reviewer'`）调用 `tower.spawn` 时都必须**显式传 `model: 'Unsee/kimi-k3.2-flash'`**（max 思考），不得省略 `model` 走内置默认；ADR-034/035 的 deepseek 模型标识仅作历史记录。
     - **并发、测试闸与 cargo 红线（本机 21.4 GB 物理内存口径）**：本机活跃 agent 并发按 [`../AGENTS.md`](../AGENTS.md) **§5B 第 5 条**执行——**持续 10–14 个真实任务、硬上限 16**（以 harness `TaskList` 实时在跑 worker+reviewer 合计为准；**ADR-035 的 32 在本机被 §5B 取代数值执行口径，仅作理论参考**），配全局 **4 槽测试闸**（`safe-node-test.mjs` 原子锁槽、可用物理内存 <4 GB 拒测排队、运行中 <1.8 GB 强杀测试树）；**单条 Rust cargo 线**（同一时刻全仓最多 1 个改 `crates/` 并重建 `audit_core.wasm` 的 mission，其余 mission 严禁改 `crates/`、严禁跑 cargo）；**测试只走 `safe-node-test.mjs` 带闸入口**（`SAFE_TEST_MAX_SEC=90 node D:/Projects2027/lowpoly-game/out/safe-node-test.mjs <1–6 个明确 .test.mjs>`），严禁裸跑 `node --test` / `npm test` 绕过看门狗与全局槽位。
     - **其它既有边界不变**：ADR-012 / ADR-025 关于禁止模板/组件级 `prewarm`/`TemplateCache` warm 的禁令、boot 引擎级零模板内核编译预热与 `bootPrewarmMs` 口径、微信小游戏最终验收目标（L4 真机性能为准/L3 模拟器佐证）、golden 只来自原版 Chrome 等硬边界全部不变；本条不授权复活任何已禁预热或兼容开关。
- **与既有 ADR 的关系**：
  - **扩展并深化 ADR-033**：本条是 ADR-033「100% 终态零历史包袱（100% 而非 99%）」向运行时控制流语义与非运行时资产面的延伸——ADR-033 清理了 ABI profile、`*_MODE_JS`、假兼容别名、旧 rev 解码、旧 dist 目录等结构与版本包袱；ADR-037 进一步清除控制流维度的 fail-open / 防御性回退与容错吞错，并把 `prototypes/`、非在用历史 `reports/`、早期 `tools/`（`m0`/`m0b`/`m1`/`m2`/`m3`/`mountir`/`lk2` 等）、死 oracle 与过时迁移 pin 测试纳入依赖核验后的专项物理清理。ADR-033 的硬门与浏览器冒烟后置、诚实红线、`audit-tower-base` + Chief 直推拓扑 **100% 继续有效**。
  - **定向细化 ADR-032**：本条第 2 项取代「测试 pin 锁定回退即保留回退代码」的旧实践；在 ADR-037 清理 mission 内，锁定被删回退/fail-open 的 pin 测试必须同提交删除或改写，**不适用** ADR-032「留红登记到稳定化再修」的延期条款。ADR-032 的架构优先、其余终态契约测试的迁移期回归登记、全量 `npm test` 与性能/计时硬门延后到稳定化后恢复继续有效。评审阻塞面上，ADR-032 的四类阻塞面（架构偏离、数据完整性、内存安全、ABI 契约）继续有效，且对 ADR-037 清理任务而言，**新增/保留应删回退或吞错（属架构偏离与数据完整性 fail-open）及违反 ADR-037 scope 纪律明确属于阻塞项**（见 [`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10.6）。
  - **强化 ADR-030 与 ADR-021**：明确 ADR-030「重 Rust 轻 JS、禁止 JS 层保留与 Rust 核心重复的引擎计算实现」在迁移切换期的硬约束——已迁入 Rust 持久核心的计算路径不得保留 JS fallback 副本；继续遵循 ADR-021 自有 Rust crate 纪律与 ADR-031 未被后续 ADR 超越的 ABI/内存安全纪律（ADR-031 早期切默认前置 parity/正式窗的时点安排仍按 ADR-032/033 执行）。
  - **与 ADR-035 / ADR-036 及 `AGENTS.md` §5B 的关系**：ADR-036 的模型条款完全不变；并发数值在本机 21.4 GB 主机上以 `AGENTS.md` §5B 第 5 条（持续 10–14、硬上限 16）与全局 4 槽测试闸为准，取代 ADR-035「上限 32、持续 26–30」在本机的数值执行口径（§5B 已明确 ADR-035 的 32 在本机仅作理论参考），不改变 ADR-033 的推送拓扑与 worker 不 push 纪律。
  - **与 ADR-012 / ADR-025 及协作恢复纪律的边界**：模板/组件级 prewarm 禁令与 `bootPrewarmMs` 口径不变。本条约束的是**引擎/运行时/随包产物代码**的容错与回退，不禁止 Tower 协议层既有的任务断流恢复与重派协作纪律（ADR-020 关于 503/断流保留 worktree 半成品接续的规定仍有效），也不禁止测试代码用 `assert.throws` 或捕获后断言错误类型的方式编写 fail-closed 负例测试——测试中的断言性捕获是在验证错误被抛出，不属于吞错容错，但测试内同样不得用空 `catch` 掩盖被测代码未抛错。
- **执行细则**：
  1. **波次立项与 `Scope` 原子边界**：清理按互不重叠的文件域拆分专门 mission 波次（如 shader prelink/renderer 回退波、composite prewarm 回退波、air-adapter 与 parallel-link warmup bridge 波、decoder/ABI/`.get` 兼容回退波、非运行时历史资产清理波、文档同步波）。每个 ADR-037 清理 mission 的任务单必须显式注明「本任务在 ADR-037 下立项」并列出精确 `Scope`；worker 只改 `Scope` 内文件，遇跨 scope pin 文件、共享 helper 或外部引用，先 `tower.send` 上报 Chief 协调扩 scope 或同批原子合入，绝不越界代改或留半成品双轨。
  2. **代码与测试 pin 同提交原子更新**：删除回退分支与更新/删除对应测试 pin 必须落在**同一 commit**。交付报告须逐项列出：删除的回退路径（文件与函数）、保留的 fail-closed 校验、被删除或改写的测试文件与用例名、原 pin 类型（sha256 / source slice / call count / 行为断言）及改写后的 typed fail-closed 断言点。禁止将 obsolete fallback-pin 测试改为 `skip`/`todo` 或留在 backlog 挂账。
  3. **typed error 与错误通道规范**：优先复用模块既有类型化错误类与错误码（如 `src/air-web-boot/errors.mjs` `AirWebBootError`、`src/air-kernel-core/core-loader.mjs` `CoreLoaderError`、`capability-router.mjs` `CapabilityRouterError`、`src/air-font/` 的 `FontShaperError`/`TextLayoutError`/`FontCoreAdapterError`、`src/air-layout/rust-layout.mjs` `RustLayoutError` 等），或按模块惯例新增带 `code` 与 `cause` 的 Error 子类；禁止裸 `throw 'string'`，禁止用 `return null`/`return false`/`return []` 吞掉异常。**区分契约内正常查询返回与异常回退**：契约本身定义的「查无此 key/项返回 `undefined`/`null`」等非异常查询语义不属于错误回退；但 shader 编译/链接失败、ABI/export 不符、必需资源缺失/损坏、非预期 GL 异常属于异常，必须抛 typed error 走文档化错误通道。
  4. **`try`/`catch` 改写规范**：删除 best-effort 吞错清理时，把 GL 句柄/timer/临时资源释放收敛进 `finally`（或 `catch (err) { ...清理...; throw err; }`）中执行；清理动作本身若发生非预期异常，不得在内部再套一层 `catch {}` 吞掉后假装清理成功，应按模块契约让清理异常显式暴露（同时不掩盖原始主错误的 `cause` 链）。删除 `.get` 兼容回退时直接按契约声明的具体类型调用（契约要求 `Map` 就直接 `.get(...)`），不再用 `typeof x.get === 'function'` 分流到第二实现。
  5. **非运行时资产清理前置核验清单**：物理删除 `prototypes/`、任何 `reports/` 子树或早期 `tools/` 目录前，该 mission 必须完成只读依赖核验并在报告中给出命令与结果：① `git grep` 全仓（`src/`、`test/`、`tools/`、`package.json`、`crates/`、`.github/`）路径与导出名引用；② `.github/workflows/` 与 `tools/pr-gate/`（`workflow-paths` 等）的路径/脚本映射；③ 外层 `lowpoly-game`（只读核对，不在本 worktree 越权修改）deploy / `build-site` / audit auto-sync 脚本与工作流输入；④ `audit-lab` 看板收集器（`tools/refresh.mjs` 等）消费的输入。凡命中 CI/外层自动化/看板在用的路径，必须先由 Chief 协调对应 owner 在**同一协调步骤**完成引用原子更新并验证后再删；普通清理 worker 不越 scope 改 `docs/09`、`docs/11`，台账由后续文档波次如实同步。
  6. **测试与门禁执行**：所有 `.test.mjs` 一律经 `SAFE_TEST_MAX_SEC=90 node D:/Projects2027/lowpoly-game/out/safe-node-test.mjs <1–6 个明确路径>` 执行（Bash timeout 设 180–240s，遇 `queued` 正常等槽、绝不并发发起多个测试 Bash）；涉及 `crates/` 的改动仅限获独占 Rust cargo 线授权的任务并遵守 `AGENTS.md` §5B 第 3 条临时 `CARGO_TARGET_DIR` 纪律。文档/白名单任务跑 gated `test/smoke.test.mjs` 与 `git diff --check`。本机并发持续 10–14、硬上限 16，worker/reviewer 全部显式 `model: 'Unsee/kimi-k3.2-flash'`。
- **诚实边界**：
  - **政策生效 ≠ 清理已完成**：ADR-037 自 2027-01-02 用户指令起生效，但截至本条落盘（M1134 纯文档任务），**运行时回退清理与非运行时历史资产清理波次处于启动阶段，远未全部完成**；上文点名的大部分回退分支、`catch` 吞错、`prototypes/`、早期 `tools/` 与历史 `reports/` **当前仍在树中**（点名位置为本 worktree 只读盘点事实【代码实证】，清理完成度为【未证实待验】）。在对应清理波次实际合入并经代码审计复核前，任何文档、汇报或看板**不得宣称「引擎已达成 100% 零容错零回退」或「历史资产已清零」**。
  - **预期行为变化的诚实说明**：移除容错与防御性回退意味着**非契约环境、资源损坏/缺失环境或宿主能力不足的环境会显式抛出类型化错误并失败关闭，而不再静默降级像素、跳过效果或假装运行成功**——这是用户要求的 100% 终态的**预期行为**，不得把这类显式报错当作「可用性回归」再加回 `catch` fallback 掩盖。正确做法是修复环境、资源、sidecar/wasm 打包或代码本身的契约符合性。在完全符合契约的环境中，终态单路径必须正常工作；清理若引发契约内路径报错，按真实 bug 修根因，绝不以回退代码消红。
  - **里程碑、窗口与测量红线不放宽**：浏览器冒烟、pixel/box 对齐、性能优化与 M1/M2/M3/L3/L4 硬门仍按 ADR-033 在架构达 100% 终态后统一执行。当前既有浏览器测量一律为 **`windowValid=false`** 参考窗（绝不升格为正式窗）；**M1 / M2 / M3 / L3 / L4 当前仍全部未通过/未验，L4 未测量、无任何 L4 结论**；未测量指标保持 `null` 不填 `0`；golden 只来自原版 Chrome。
  - **证据标签汇总**：用户 2027-01-02 原话与政策拍板标【用户裁决】；现存回退/`catch`/`.get` 分支位置、`LEGACY_BOOT_OPTION_KEYS`、`AGENTS.md` §5B 硬闸参数、16 篇文档白名单为本 worktree 只读核实【代码实证】；各清理波次完成度、清理后全量测试、浏览器冒烟与 M1/M2/M3/L3/L4 正式验收结果均为【未证实待验】，在正式实测前不得宣称通过。
- **被否替代方案**：
  - **保留「预链/预热失败自动退回同步编译」「JS fallback 副本兜底 Rust」作为工程保险**：形成隐蔽双路径，使主路径 bug、ABI 漂移或资源缺失被静默掩盖，像素与性能行为不可预期且无法归因，违背用户「不要任何容错性，不要任何防御性回退」指令，否决。
  - **为保住锁定回退的 sha256 / source slice / call count / fail-open 测试 pin 而暂缓删回退**：把过时测试置于用户终态决策之上，导致回退代码永久留存，否决；改为同一 commit 内删除或改写为 typed fail-closed 断言。
  - **删除 `catch` 后返回 `null`/`false`/空结果或用空 `catch` 包住清理调用充当「无异常」**：本质仍是吞错与 fail-open，比显式 fallback 更隐蔽，否决；必须 `throw err` 或带 `cause` 重抛 typed error。
  - **借历史资产清理之名直接删掉 CI/外层 `build-site`/`kernel-gate`/`check-core` 或 `audit-lab` 看板在用输入**：会破坏部署、核心门禁与看板证据链，违背诚实与可验证纪律，否决；必须先依赖核验并在同一协调步骤原子更新引用。
  - **借「零容错」之名删改显式 fail-closed 参数校验或放宽 `windowValid=false` / M1–L4 未通过口径**：混淆「拒绝非法输入的契约校验」与「出错后回退」，且触碰 H5 诚实红线，明确否决。
- **可推翻条件**：零容错零防御性回退原则、测试 pin 同提交原子更新规则、Rust 迁移不留 JS fallback 副本、非运行时资产先核验依赖后清理与 16 篇 `docs/*.md` 白名单的变更**仅用户本人拍板可改**。任何数值硬门放宽、伪造测试/像素/性能通过、把 `windowValid=false` 写成正式窗达标、把未通过/未测量的 M1/M2/M3/L3/L4 写成通过、提交 token/私钥或向 `Fzcpp/audit` 强推均不可由本条授权推翻，永远属于红线。
- **关联**：ADR-012、ADR-020、ADR-021、ADR-023、ADR-025、ADR-026、ADR-027、ADR-028、ADR-030、ADR-031、ADR-032、ADR-033、ADR-034、ADR-035、ADR-036；[`../AGENTS.md`](../AGENTS.md) §1 第 5 条、§1B、§1C、§2B、§5B、§7；[`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10（§10.1/§10.2/§10.4/§10.5/§10.6）；[`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0 顶部政策横幅；[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4 与 H5；`src/air-render/renderer.mjs`、`src/air-render/parallel-link.mjs`、`src/air-composite/blur.mjs`、`src/air-web-boot/boot.mjs`、`src/air-web-boot/errors.mjs`、`src/air-kernel-core/core-loader.mjs`、`src/air-vnode/document.mjs`、`tools/browser-adapter/runtime/air-adapter.mjs`【代码实证】。

## ADR-038：终态定义 2.0——F1～F6 可证伪工程终态契约（2027-01-02 用户拍板）

- **状态**：已批准（用户 2027-01-02 审阅主管提出的「终态 2.0（F1～F6）」方案后拍板「我刚看完你对于最终形态的想法，不错，都按你说的来」【用户裁决】，自 2027-01-02 起生效）。本条细化而不推翻 ADR-021、ADR-028、ADR-030、ADR-033、ADR-036、ADR-037 的核心红线：16 篇 `docs/*.md` 文件名白名单不变、模型统一显式 `Unsee/kimi-k3.2-flash`（ADR-036）不变、本机并发持续 10–14 / 硬上限 16 与全局 4 槽测试闸（`AGENTS.md` §5B）不变、`windowValid=false` 绝不升格与未测字段保持 `null` 不填 `0` 的诚实红线不变、**M1 / M2 / M3 / L3 / L4 当前仍全部未通过/未验、L4 未测量**不变。
- **背景与动机**：ADR-033 / ADR-037 分别确立了「100% 零历史包袱」与「零容错零防御性回退」，但在执行中暴露三个定义层软肋：① 旧定义偏「静态代码长相」（删了 ABI 1–4、删了 catch 不等于每帧计算模型正确）；② 「零容错」与「Web 规范语义」边界若靠人工心证容易误伤（如 CSS Syntax 非法声明丢弃、EOF 自动闭引号、`getElementById` 未命中返回 `null` 是规范契约而非回退——2027-01-02 清理中已实证 `font-stack` 拒绝 EOF 未闭引号与 `url.mjs` 相对 base 解析被误改的真实案例）；③ 「架构是否 100%」与「性能/像素是否达标」混在一个百分比里，导致进度口径争议。终态 2.0 将最终形态升级为 **六条正交、各自有机器可检查判据、不可互相平均的可证伪契约（F1～F6）**。

### 决策条文：F1～F6 硬契约与双账本口径

**双账本口径（不可混算、不可平均）**：
- **「架构终态 100%」账本**：由 **F1 + F2 + F3 + F5 + F6** 的静态扫描、AST 审计、ABI/边界计数与仓库不变量判据决定——这五项全过才能明确宣布「架构终态 100%」。
- **「引擎终态全面达标」账本**：在架构终态 100% 之上还要求 **F4** 干净窗与微信平台验收硬门全过——只有两本账同时 100% 才能宣布「引擎已达完整最终形态」。任何汇报必须写明说的是哪一本账，禁止用其中一本的 100% 暗示另一本也已达成。

#### F1. 单一计算事实源（状态驻留 Rust 持久核心，稳态帧趋近零跨边界与零 JS 分配）
- **条文**：节点树、样式表与级联缓存、布局盒树、文本 run/度量缓存、render-plan 实例缓冲、几何/裁剪/SVG 状态、动画采样状态与实例合批计划的**唯一事实源驻留在 `audit_core.wasm` 持久线性内存（Arena）中跨帧存活**。JS 不持有影子布局树，不另算一份 render-plan、样式或合批结果；JS 只持有 ID/句柄与宿主资源句柄（WebGL2 对象、canvas 2D 上下文、`wx.*` 句柄）。
- **判据（机器可测）**：
  1. **稳态脏帧**（无子树增删、少量属性/样式脏位变更）的 JS→wasm 调用次数为 **1～3 次**（提交脏 patch → `tick` → 取实例/批次/脏区句柄），且**与场景总节点数无关**；稳态帧 wasm→JS 回调次数为 **0**（字体度量经 FontAsset/FAF1 在 Rust 侧完成，只有冷挂载未加载字体才出界）。不得以把整条管线拆成几十次细粒度 wasm 导出微调用的方式「伪 Rust 化」。
  2. 稳态帧 **JS 堆分配趋近 0**（正常路径不新建临时数组、Map/Set、闭包、逐节点结果对象；用 allocation 采样或计数器门验证）。
  3. 任何已迁入 Rust 持久核心的计算能力，JS 侧**实现副本 = 0**（禁止 `*_MODE_JS`、`renderPlanMode: 'js'`、JS fallback parser/packer/shaper/batcher 双实现；迁移切换即删 JS 副本，细化 ADR-037 第 3 条）。

#### F2. 三层错误契约 + AST 静态审计硬门（L1 违规 `catch` 数机器可证为 0）
把错误与控制流严格分为三层，彻底消除「哪些 catch 合法」的争议：
- **L0 规范语法层（必须保留、受判定集/规范对拍保护）**：CSS Syntax 非法声明/规则丢弃并继续解析（stylesheet error recovery）、CSS 字符串在 EOF 自动闭引号（换行产生 `<bad-string>` 按语法拒绝）、`:is()`/`:where()` forgiving selector list、WebIDL `ToNumber`/`ToInt32` 强转（`NaN`→0 等）、DOM 规范查询未命中返回 `null`（如 `getElementById`）、CSS `font-family` 列表按规范匹配缺字字体、DOM `content: none`/`normal` 计算值语义。**L0 不是容错回退，严禁以「零容错」为名改成抛错或删掉**。L0 行为正确性由 CSS/DOM 规范与判定集对拍背书。
- **L1 引擎与资源契约层（绝对 fail-closed，零容忍）**：wasm ABI / caps / 必需导出不符、kernel/wasm 调用异常或返回畸形数据、shader 编译/链接失败、必需字体/图片/sidecar 拉取失败或损坏、FBO 不完整、非预期 GL 调用异常、FBO/句柄双重释放或生命周期越界。**仅允许两种 `try` 形态**（沿用并机器化 ADR-037 第 1 条）：(a) `try { ... } finally { ... }` 确定性资源清理（`finally` 不吞错、不把失败变成功）；(b) `catch (err) { <最小确定性清理>; throw ... }`——最后一条顶层语句必须为 `throw`（重抛 `err` 或抛带 `{ cause: err }` 与稳定 `code` 的 typed error），**严禁裸 `catch {`（无绑定）、严禁空 `catch`、严禁 catch 顶层语句含 `return` / `break` / `continue` 静默收口、严禁最后落到 `return` fallback 值**。
- **L2 显式预算/上报层（调用方显式声明才存在）**：仅当调用方显式传入预算或错误回调（如显式 `mediaGateTimeoutMs` 触发结构化 `mediaGateTimedOut: true` 报告，或模块明确文档化的 `errors`/`onError` typed 记录通道且不伪造成功结果）时允许在边界报告状态；**默认选项里禁止藏隐性 fail-open**。非异常校验契约（如 `validate.mjs` 的 `{ ok: false, errors }`、gate evaluator 的 `pass: false` verdict、`windowValid: false` 结果）属于返回值契约而非异常吞错，予以保留；但内部崩溃不得以 `catch` 吞掉后返回 `pass: true` / `windowValid: true` / `ok: true` 伪造通过。
- **机器硬门（AST/词法审计器 + 动态故障注入）**：
  1. 建设自包含、零外部依赖的纯 Node 源码审计工具（跳过注释、字符串、模板文本与正则字面量内容后做精确括号配对定位 `try/catch/finally` 块），对 `src/`（以及生产随包适配器运行时代码，如 `tools/browser-adapter/runtime/`）扫描所有 `try/catch`：凡不符合上述两种允许形态的 `catch` 一律计为 **L1 AST 违规**，输出精确文件、行列号、违规原因码与代码片段的 JSON 清单。同步附带统计核心源码中裸 `globalThis` 标识符引用位置（F3 输入）。审计工具支持 `--inventory`（输出完整清单、退出码 0 供盘点）与门禁模式（L1 违规 >0 时退出码非零）。
  2. **「L1 零容错零回退 100%（机器审计通过）」的唯一判据**是门禁模式 L1 AST 违规数 = **0**，并辅以人工/评审对 `catch` 包装后 cause 链与外部 helper 内藏吞错边界的核查（吸取 `filter-exec` 外部 helper 内藏 `catch→false` 的教训：跨模块包装若吞错同样违规）。清零前只报「盘点中/清理中」，严禁提前宣称 100%。
  3. 动态故障注入抽查：对关键模块注入抛错 getter、损坏 wasm 导出与异常 GL mock，验证 L1 错误均带 typed `code`/`cause` 抛出、**静默产出 fallback 像素/空纹理/伪造成功次数 = 0**，且 L0 规范恢复不被误改。

#### F3. 双端同核心，宿主薄壳显式收敛
- **条文**：浏览器与微信小游戏运行**同一份引擎核心与同一 ABI 5 核心 wasm**，宿主差异只存在于白名单化的薄 `platform` 接口：GL 上下文与 `gl.*`、canvas 2D 文字栅格与度量源、输入事件源、资源字节读取与图像解码桥、时钟/rAF。
- **判据**：`src/` 核心计算目录 `node:` 导入 = 0；`src/` 代码中裸 `globalThis` 标识符引用（不含注释/字符串文本）= **0**（统一用 ES2018 `typeof` 守卫宿主全局解析——吸取 `blur.mjs` `prewarmTimers` 在 WeChat 无 `globalThis` 的真实教训）；核心计算目录对原生 DOM 排版查询依赖 = 0（浏览器 DOM 只作宿主画布/输入容器与 `windowValid=false` 对照基线）；wx 非标准 API 的返回形状适配（如非标准 Response 的 `arrayBuffer` 读取、wx FS 回调形状）只允许出现在 `platform/wx` 桥接层，属桥接契约非容错回退。

#### F4. 干净窗性能/像素/包体硬门（只在 `windowValid=true` 下下结论）
- 全部现行数值硬门**原值不放宽**（[`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) §3/§4、H1–H8）：冷挂载 ≤20ms（`bootPrewarmMs` 单列）、对 Chrome 盒 ≤0.5px、`inkMassMax`/`inkMax`/`paintMax`/`blobMax` 原值、M1 GL 四档、M2 15 门；golden 只来自原版 Chrome。
- 对标关系：在干净窗（`windowValid=true`、满足 `outerMeta` 双复核）同机对 Chrome 原生 DOM 双跑，以「点击到完整上屏总墙钟 + 峰值 `frameMs`」双口径报告（严禁拿单帧均值冒称点击完整上屏），并附 `tierCounts`/脏槽统计证明目标场景跑在 L1/L2 快路径。浏览器以 Chrome 原生 DOM 为 A/B 对照；微信平台最终以 **L4 真机性能**为准（L3 模拟器仅作功能行为佐证）。迁移期（ADR-032/033）这些硬门继续后置到架构账本 100% 后集中执行，**当前仍全部未通过/未验**。
- 包体以自压自解压（Brotli 等）后的**微信官方包限制**核算为准，不恢复自设 4 MiB 预算；MoonBit 等替代语言路线按用户此前指示仅记录在案，待专项拍板，不在本 ADR 擅自切换。

#### F5. 仓库与构建链单轨零遗产
- 唯一核心产物 `crates/audit-core/dist/audit_core.wasm`（ABI 5）及其 `.br`/manifest；零 ABI 1–4 profile、零历史 `dist-*` 目录、零死 oracle、零专测已删回退的遗留测试。
- 稳定化阶段干净 clone（无外部 `games/` / `typora`）下全量 `node --test`（`package.json` `scripts.test` 保持 `'node --test'`）**0 fail、0 非预期 skip**：测试基线加载禁止依赖移动 ref 或运行时 `child_process` `git show` 造成的环境/并发脆性（改固定 sha 或自包含基线），当前已知的 `test/air-texture/hygiene.test.mjs` 子测试预存在红在稳定化时一并清零。
- 外层 `lowpoly-game` 自动同步链继续运行（`Fzcpp/audit:main` push → `Notify hub` → 外层 `Sync audit gitlink` PR → `Build check` → auto-merge → `Deploy game hub`），Chief 不手动改外层 `main` 或越权改游戏源码；`audit-lab` 看板输入退役必须先跨仓原子更新其 `refresh.mjs`/`extra-reports.mjs` 引用再删。

#### F6. Fail-closed 必须自带「现场指纹」
- 每个 L1 typed error 除稳定的 `code` 与完整 `cause` 链外，必须尽可能携带结构化现场信息（`details`：节点 ID/标签或选择器、相关 CSS 属性/规则标识、资源 URL 或路径、wasm 导出/能力位或 GL 操作名等模块已有字段），并汇入文档化错误通道（如 `webhost.errors`、boot 错误面板、音频 `getAudioErrors()`、`wx.onError`/页面 `error` 事件）。
- 原则：**宁可明确报错且现场清晰可查，绝不画错像素或静默跳过**——报错的目的可诊断性，消除静默 bug，而不是制造不可定位的崩溃。

### 落地执行顺序（排期优先级）
1. **先完成当前 ADR-037 批次收口与推送**：合入在跑清理/集成任务、定点复验通过后直推 `Fzcpp/audit:main` 并确认外层自动链闭环。
2. **F2 AST 审计器优先落地并驱动 L1 清零**：先交付审计工具 + 全量 `--inventory` JSON 清单，再按清单波次清零 `src/` 的 L1 违规 `catch` 并处理外部吞错 helper 边界，直到门禁模式 0 违规后把审计门接入核心 CI 硬门（不破坏 `check-core` 既有检查，增量添加检查项并同提交更新引用测试）。
3. **F1 重 Rust 轻 JS 集中攻坚**：按稳态帧热路径价值排序迁移（实例合批 `computeBatchesInto` → render-plan pack/style 编码解码 → 运行时文本扫描/分段 → 样式归一化），每块迁移以「单路径无 JS 副本 + 稳态帧边界跨越 1～3 次 + JS 稳态分配趋近 0」验收。
4. **F1/F2/F3/F5/F6 架构账本 100% 达成后，集中开 F4 打磨期**：全量 `npm test` 0 fail、干净窗 M1/M2、9 款游戏浏览器像素/盒/交互全量回归，随后进入微信 L3 功能佐证与 L4 真机性能验收。

- **与既有 ADR 的关系**：
  - **细化 ADR-030**：把「重 Rust 轻 JS」从定性方向升级为「状态驻留持久 Arena + 稳态帧边界次数 + JS 分配 + JS 副本清零」的可测判据（F1）。
  - **细化并补全 ADR-037**：把 ADR-037 允许的两种 `try` 模式转成可静态机器审计的判据，并**显式划出 L0 Web 规范语法恢复层为受保护契约**（防止去容错误伤 CSS/DOM 规范行为——本条优先级高于任何「把所有 catch/容错一律删除」的过度解读）；ADR-037 的测试 pin 同提交改写、CI/看板在用输入保护、单文件解保清理纪律继续有效。
  - **协调 ADR-032 / ADR-033**：架构账本（F1/F2/F3/F5/F6）100% 与全面账本（含 F4）分开记账；硬门数值、M1–L4 未通过现状、`windowValid` 纪律与后置时点均按 ADR-032/033/037 原样保留。
  - **模型、并发与协作拓扑不变**：全员 worker/reviewer 显式 `Unsee/kimi-k3.2-flash`（ADR-036）不变；本机持续 10–14、硬上限 16 与全局 4 槽测试闸不变；日常 `audit-tower-base` 合入 + Chief 直推 `audit-tower-base:main`（worker 不 push）不变；16 篇 `docs/*.md` 白名单不变。
- **被否替代方案**：
  - **只用「删旧 ABI/版本文件数、catch 删除数」或主观百分比衡量最终形态**：无法区分真单路径与漏网回退，也无法区分规范恢复与错误吞错，否决；改用双账本 + 六条可证伪硬契约。
  - **见 catch 就删、见 null 就抛（不区分 L0 与 L1）**：会把 CSS 容错语法恢复、DOM 规范查询返回、字体列表匹配破坏成不可用引擎，违背「渲染与规范等价」愿景，明确否决。
  - **把微函数逐个导出 wasm 从 JS 高频调用当作「Rust 化」**：跨边界封送与内存视图重建开销抵消 Rust 收益，违背 F1 稳态边界次数目标，否决。
  - **为过 AST 审计把抛错藏进嵌套 helper（`catch { fail(); }` 且 `fail` 内部吞错，或外层包装 helper 内藏 `catch→default`）**：属隐蔽双轨，审计规则与评审共同打击，否决。
- **可推翻条件**：F1～F6 六条契约定义、双账本口径、L0 规范层受保护原则与 L1 AST 审计硬门阈值的变更**仅用户本人拍板可改**。诚实红线（`windowValid`、未测字段不填 `0`、M1–L4 未通过不冒报）、模型红线（`Unsee/kimi-k3.2-flash`）、本机内存/测试闸纪律、不伪造硬门结果永不因本条放宽。

## ADR-039：三轨并行闭环——渲染正确性、渲染效率与终态架构同步推进（2027-01-02 用户指令）

- **状态**：已批准（用户 2027-01-02 明确指令【用户裁决】，自 2027-01-02 起生效）。本条与 **ADR-038**（终态 2.0 的 F1～F6 目标契约）配套：**ADR-038 定义「最终形态长什么样」，本条 ADR-039 规定「用什么行军方式到达最终形态」**。全员模型 `Unsee/kimi-k3.2-flash`（ADR-036）、本机并发持续 10–14 / 硬上限 16 与全局 4 槽测试闸（§5B）、16 篇 `docs/*.md` 白名单、worker 不 push / Chief 直推 `audit-tower-base:main` 拓扑、16 文件白名单与诚实红线全部不变。
- **背景与用户原话**：
  - **用户原话（2027-01-02，逐字引用）**【用户裁决】：「我一方面想不断修复咱们渲染正确性bug，一方面想不断提升渲染效率，一方面又想让架构变得越来越完美」
  - **历史教训（2027-01-02 实测复盘）**【代码实证】：此前按 ADR-032/033「架构优先、迁移期允许回归、浏览器/像素/性能硬门全部后置到架构 100% 后再统一执行」串行推进，虽然清理了 ABI 1–4 与大量旧工具资产，但因**长期缺少真实像素/盒对拍与干净窗性能回路**，旧回退与 JS 双实现下积压了多处隐藏源码 bug——仅 ADR-037 去吞错过程中就暴露出 `keywordCodes` 未定义、`refBoxUsed` 写冻结对象、FBO 句柄双重释放、`resolveUrl` 相对 base 回归、`font-stack` EOF 未闭引号违反 CSS Syntax、`deepFreezeInner` 对 TypedArray 裸 `Object.freeze` 等问题，另有 `m898` `inset:0` 2px 布局偏差等预存在几何红。另一方面，大量 `familyArrayMemoTag body untouched` 这类**锁死源码字面/sha 的实现 pin** 又使 worker 在删合规回退时陷入改 pin 返工。证明「先憋架构、最后才修 bug 和测性能」既积累正确性债又拉低最终收敛效率，必须改为三轨同步、小步闭环。

### 决策条文：一核三环并行 + 滚动验证节奏 + 测试分层治理

1. **一核准入门（不变红线）**：ADR-038 的 F1～F6 仍是终态目标契约与代码准入门——新增/迁移代码严禁引入 JS fallback 副本（F1）、严禁 L1 吞错回退（F2）、严禁裸 `globalThis` / 核心 `node:` 依赖（F3）、硬门数值零放宽（F4）、单产物单轨（F5）、typed error 带 `cause` 与现场信息（F6）。门禁用机器判据（AST 审计器）而非源码 sha 字面锁。
2. **三环并行排期（每一波同时有三类任务，不再串行憋到最后）**：
   - **轨 A 架构与终态收敛（基准配比约 5/12 的编码槽）**：按 ADR-038 F2 AST 审计器输出的精确违规清单清零 L1 违规 `catch`；按画像推进 F1 热路径迁移入 Rust 持久核心（实例合批、render-plan pack/style、文本扫描分段、样式归一化），**每迁一块即删对应 JS 计算副本**，不留双实现。
   - **轨 B 渲染正确性攻坚（基准配比约 4/12 的编码槽）**：持续对真实游戏主界面与核心交互屏（盒对齐 ≤0.5px、`vsChrome` 像素四件套 `inkMass`/`ink`/`paint`/`blob` 原容差、DOM 事件/P0 交互行为）对原版 Chrome 做滚动对拍，产出**按游戏/场景列出的可复现渲染 bug 清单**，持续派专项 worker 修根因（优先修明确几何/文字/层级/变换/合成偏差，如 `m898` `inset:0` 偏移根因）。已知正确性 bug 一旦确认立即立项修，**不等架构账本 100%**。
   - **轨 C 渲染效率画像与优化闭环（基准配比约 3/12 的编码槽）**：持续做 Chrome profile 与干净窗 A/B 测量（冷启动 `readyMs`/`bootPrewarmMs`、点击→完整上屏总墙钟与 `row.t`/`syncMs`、稳态 `frameMs` p50/p95/p99、每帧 JS 分配与 JS↔wasm 边界次数、`layoutMs`/`paintMs`/`drawMs` 拆分），每次只针对画像排第一的瓶颈做优化，优化前后在同一干净窗口径 A/B 复测对比 DOM，**禁止拿脏窗/软件光栅数字下「超越 DOM」结论**。
   - 实际每波派发由 Chief 按真实缺口在 10–14 在途 agent（硬上限 16）内动态调节三轨比例，**真活优先、不凑数**，但三轨**任何一轨连续空转不得超过一波**。
3. **修订 ADR-032 / ADR-033 的验证节奏（显式取代「全部硬门推迟到架构 100% 后再开始运行」的排期含义）**：
   - **硬门数值与 `windowValid` 定义零放宽**：M1 ≤20ms、盒 ≤0.5px、`inkMassMax=0.15` 等阈值一个不改；`windowValid=true` 判定条件与正式 M1/M2 15 门验收标准一分不松。
   - **节奏改为滚动验证**：日常开发每一波都运行对应切面的快速像素/盒/行为回归（在授权浏览器槽位与远端固定参考环境中执行，遵守 §5 锁槽纪律）；正式 `windowValid=true` 性能硬门验收在**低并发排空干净窗**中周期运行（至少每个重大 F1 迁移节点跑一次同口径 A/B）。迁移期 `windowValid=false` 数字仍只标参考，不升格；但**严禁再以「迁移期延后」为由不修已复现的真实像素/盒/逻辑回归**。
   - **计时/墙钟单测阈值齿在并发开发期仍按 ADR-032 不以红阻塞**（防止并发负载把计时测试抖红造成误返工），但**性能本身不在轨 C 除外**——轨 C 专门在排空的干净窗做真实测量与优化。
4. **测试分层治理（根治改 pin 返工内耗）**：
   - **行为/规范/像素契约测试（永久保护并加强）**：断言可观察输出、规范语法恢复（ADR-038 L0）、盒几何、像素指标、typed error 的 `code` 与 `cause` 链、GL draw 次数与调用参数、内存安全与 ABI 5 契约——这类测试永不因实现重构而删改弱化，只能因真实规范修正而显式更新并写明理由。
   - **实现细节 pin（只保留必要 ABI/内存安全项，其余逐步改写淘汰）**：函数体 sha256、整段函数源码字符串相等（`body untouched` 字面 pin）、非契约内部 helper 调用次数等锁死代码字面的 pin，**在合规重构触及它们时必须在同提交改写为「行为不变量 + AST 合规」断言**（架构 `catch` 形态合规由 F2 审计器统一把关），让 pin **锁行为不锁字面**。worker 与 reviewer 不得以「行为未变但 sha 变了」为由保留旧回退或阻碍正确清理，也不得借更新 sha 掩盖真实行为回归。
5. **执行硬件分工与测量诚实口径**：
   - **本机 Windows Chrome（真 GPU / 高 CPU）**：承担干净窗性能 A/B 与真 GPU 交互验证。正式计时必须在排空 `chrome.exe`、持有主根 `.team/chrome.lock`、满足 `windowValid` 全部元数据条件下独占运行（由 Chief 统一协调低并发测量窗口，严禁 worker 自行在拥挤后台并发开浏览器测 FPS）。测量脚本先自校准口径（防止 `Profiler.stop` 等控制开销计入 `raf.max` 帧耗时造成伪峰值）。
   - **腾讯云 `audit-tencent`（4核8G、固定 Playwright Chromium 140）**：承担**固定版本参考像素/盒对拍与 Linux 全量测试跨平台验证**（遵守 `AGENTS.md` §5A：`ssh audit-tencent` 免密、`~/audit-work/<任务>/` 目录隔离、`audit-with-browser-lock` 单实例串行锁、跑完释放进程与临时目录、绝不存 token）。因其为软件光栅（SwiftShader），**腾讯云跑出的帧率/FPS 只作相对比较线索，绝不作为「超越 Chrome DOM」硬门结论**。
   - **微信侧**：按 ADR-025/028 保持双端同核心定位，微信开发者工具 L3/L4 与真机校准在用户主导节点进行，日常迭代通过浏览器工作流加速，不在本条要求 worker 擅自做真机测试。
6. **三账并报的进度纪律**：每次向用户做阶段性汇报，尽量同时给出三本账的真实读数（缺失项如实写「未测/`null`」，绝不填 `0`）：
   - **架构账**：F2 审计器实测 L1 违规 `catch` 当前数（目标 0）、F1 已完成单路径 Rust 迁移模块数与稳态边界实测；
   - **正确性账**：已对拍的游戏/场景数、盒最大偏差（px）与像素 `inkMass` 等指标、当前未修渲染 bug 数与本周清零数；
   - **效率账**：干净窗 `windowValid` 标记、`readyMs` 对比 DOM、点击→完整上屏总墙钟 p99 对比 DOM、稳态 `frameMs` p95 对比 DOM。
- **与既有 ADR 的关系**：本条仅修订 **ADR-032 第 3/8 条与 ADR-033 中「浏览器/像素/计时硬门全部推迟到架构 100% 后才开始运行」的执行节奏**（提前启动滚动像素/盒回归与干净窗周期复测）；**不放宽任何阈值、不放宽 `windowValid` 协议、不改变 ADR-033 的稳定化 `npm test` 0 fail 恢复目标与发布后置节点**，也不推翻 ADR-038 的 F1～F6 终态定义。ADR-037/038 的去回退与 AST 审计继续全速推进，并且因为有了滚动像素/盒门而变得更快更稳。
- **被否替代方案**：
  - **继续串行「架构 100% 后再修渲染 bug 和测性能」**：实践已证明在缺乏持续像素/性能反馈时会积压隐藏 bug、把返工推迟到更大代码面上，且违背用户三者同时推进的明确意愿，否决。
  - **无锁并发开发环境下强行把所有墙钟性能测试设为每次提交硬阻塞**：多 agent 并发测试与模型请求抖动会让计时齿频繁假红、制造大量无效返工（如 `m566` 并发 648ms 超 500ms 案例），否决；计时硬门只在排空的干净窗判。
  - **用源码 sha/字符串相等 pin 代替 AST 与行为契约**：逼着 worker 为过哈希保留旧代码或反复机械改 pin，否决。
- **可推翻条件**：三轨并行配比基准、滚动像素/盒与干净窗周期复测节奏、测试分层治理（锁行为不锁字面）的调整由用户拍板决定；硬门数值、`windowValid` 定义、诚实汇报红线、模型 `Unsee/kimi-k3.2-flash` 条款与本机内存安全闸永不因本条放宽。
