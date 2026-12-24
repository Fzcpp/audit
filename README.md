# audit

`audit` 是面向低多边形游戏厅 **9 款 Web 游戏**的下一代适配引擎，定位是「**离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥**」，在**不修改游戏源码**的前提下，突破现有 typora 在 CSS 级联 `prepMs`、逐帧 `collect` 与通用 FBO 段缓存整段重光栅上的结构性性能天花板，同时以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与 DOM 行为的等价基准（Oracle）。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`，与 typora PR #278 对齐，仅限非商业用途）。
- 托管仓库：GitHub 私有仓 [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`https://github.com/Fzcpp/audit.git`，**private**）。
- 锁定 typora 基线：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora `origin/main` PR #284 后状态），内核 wasm `layout_kernel.wasm` 733,959 字节，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)。`npm test` 会在纯 Node 下校验包配置与清单字段一致性。

## 1. 当前阶段：M0（尚未进入 M1 编码）

当前工程处于 **M0 阶段**：顶层愿景/边界、总体架构、ADR 决策与系列专题文档先行冻结；随后进入 M0a 覆盖率扫描与 M0b 锁定基线干净窗重测。

- **已就绪的工程骨架**：`package.json`、`.gitignore`、`typora-baseline.json`、纯 Node 测试 `test/smoke.test.mjs`、`README.md`、`AGENTS.md`。
- **文档集**：`docs/` 下按全系列统一文件名组织（共 10 篇文档，含 `DECISIONS.md`）。本仓文档一律中文撰写（技术术语与代码标识保留英文），关键论断附基线 `路径:行号` 并标注【代码实证】【估算/推断】【未证实待验】。
- **尚未开始的实现与工具**：
  - `compiler/`、`runtime/`、`bridge/`、`src/`、`tools/`、`benchmarks/` 当前为**规划目录**（职责已在 [`01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md) §4 冻结），尚未编写引擎代码。
  - `npm run m0:template-scan` 指向的 `tools/m0/analyze.mjs` 属于 **M0a 待交付工具**；在 M0a 工具实现合入之前运行该命令会因找不到模块而报错（这是当前阶段的预期现象，**不影响 `npm test` 通过**）。
  - **M0b 重测义务**：基线包含 `#254` backdrop-filter 边缘修复（按元素各自模糊链、绕过共享整屏 blur 缓存），此后主线未在干净窗重测四块切屏峰值账本；M0b 必须在 `c8b2f04` 干净持锁窗重测四块切屏与滚动基线（详见 `docs/00-VISION-AND-BOUNDARIES.md` §5.5）。

各阶段核心门槛速览（完整精确数字与判定口径以 `00` §4 与 `06` 为准，严禁混用）：

| 阶段 | 核心判定 |
|---|---|
| M0a | 4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`）Top-50 **源码模板 ID** 覆盖估算：≥60% 继续组件 IR；<50% 收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；50–60% 灰区交 Chief/用户裁决 |
| M0b | 在 `c8b2f04` 干净窗（`windowValid=true`）重测 `#254` 后四块切屏五元组账本、滚动基线、真实 GL 计数与系统字体指纹抽样耗时 |
| M1 | 显式 `mountIR` 原型：冷挂载峰值 `frameMs` ≤20ms；定宽数值 HUD L1 更新 `kernel_step`=0、`measureText`=0、单槽 JS ≤0.05ms；DPR 1/2 双测、盒 ≤0.5px、`inkMassMax=0.15` 不放宽、内部两臂停稳 `delta>4=0`/`maxDelta≤2`；真实 GL draw 计数（剔除 Three）与 CPU `drawMs` 门全过 |
| M2 | 真游戏 opt-in（首选 `clash-royale`+`boxhead`，备选 `brick-breaker`）：`windowValid=true` 下冷卡组峰值 `frameMs` ≤20–25ms 且点击→完整上屏总墙钟 ≤40–50ms（同报）；对 Chrome 同源码 P0 行为对拍 100%；9 款巡检 `pageerror=0`；L3 熔断（同组件 1 秒 >5 次钉至离屏）与 O(变更槽数) 探测生效 |

## 2. 文档导航（精确文件名）

`docs/` 下全部 10 篇固定文件名文档及本目录两份入口文件如下，交叉链接只允许使用这些精确文件名：

| 文件 | 内容概要 |
|---|---|
| [`AGENTS.md`](AGENTS.md) | 面向后续执行 agent 的硬约束（scope、只读边界、Chrome 锁/槽、测试像素门、Git/Tower 纪律） |
| [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) | 愿景、与 typora 关系（复用底座不 fork）、不可让渡硬边界 H1–H8、统一硬门数字与性能基准账本 |
| [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md) | 端到端架构图与冷挂载/稳态数据流、SoA 与三通道脏队列、G0/L2、渲染三岛、DOM 桥与三级回退、目录与 adapter、INV-01～20 |
| [`docs/02-IR-SPEC-AND-SLOTS.md`](docs/02-IR-SPEC-AND-SLOTS.md) | 组件模板主键、外部依赖闭包、五类槽位、伪元素子槽、属性字段偏移与脏级映射、变量反向索引与 `statePatch`、IR 纯数据二进制规范 |
| [`docs/03-RENDERING-AND-BATCHING.md`](docs/03-RENDERING-AND-BATCHING.md) | 现行渲染实证、batchKey 与固定槽 VB + 顺序 IB、矢量批 A 与纹理/字形批 B、`clipSetId` 裁剪、三个离屏 pass 岛、3D canvas 契约与 WebGL1 兜底 |
| [`docs/04-LAYOUT-AND-TEXT-PIPELINE.md`](docs/04-LAYOUT-AND-TEXT-PIPELINE.md) | 布局计时精确边界、G0 相对盒平移、L2 LK2 直写与 LKO2 直读规范、TemplateCache 弃用论证、字体指纹与文本管线 |
| [`docs/05-DOM-BRIDGE-AND-FALLBACK.md`](docs/05-DOM-BRIDGE-AND-FALLBACK.md) | Chrome 行为 Oracle、`innerHTML` 骨架指纹 keyed reconcile、懒实例化真 `UINode` 与钩子、事件/DOM P0 契约、L1/L2/L3 与熔断、`tierCounts` |
| [`docs/06-QUALITY-GATES-AND-MILESTONES.md`](docs/06-QUALITY-GATES-AND-MILESTONES.md) | 四维等价验收、防假绿工具链陷阱、干净窗正式 A/B 协议、真实 GL 计数包装器、audit 自有基准 harness、M0a→M3 完整里程碑门 |
| [`docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md`](docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md) | 微信包体、JSVM、wasm、WebGL 矩阵、纹理上传、字体与文本、显存性能约束与证据分层（附官方 URL） |
| [`docs/08-BASELINE-DIVERGENCES.md`](docs/08-BASELINE-DIVERGENCES.md) | typora `c8b2f04` 静态审计疑似缺陷 8 组（未跑 Chrome 动态复现）与历史防回潮清单全表 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | ADR-001～ADR-012 拍板决策、证据与理由、被否替代方案与可推翻条件 |

推荐阅读顺序：`AGENTS.md` → 本 `README.md` → `00` → `01` → `DECISIONS.md` → 按任务选读 `02`～`08`。

## 3. 目录结构

```text
audit/                          # 在根仓 tower-base-20261224 上的路径前缀（镜像到 Fzcpp/audit 时位于仓根）
├── package.json                # 已建：name=audit, private, type=module, version=0.1.0, license, engines>=20, scripts
├── typora-baseline.json        # 已建：锁定 typora commit、repo URL、wasm 哈希、路径解析契约与 games 根契约
├── .gitignore                  # 已建：忽略 node_modules/ out/ verify-output/ .cache/ *.log（不忽略 docs 与源码）
├── README.md                   # 已建：本文件
├── AGENTS.md                   # 已建：执行 agent 硬约束
├── docs/                       # 已建：00～08 与 DECISIONS.md（共 10 篇固定文件名）
├── test/                       # 已建 smoke.test.mjs；后续新增 *.test.mjs 由 node --test 自动发现
│   └── smoke.test.mjs
├── compiler/                   # 规划（M0a）：离线 Harvester、闭包/反向索引/伪元素/字体指纹计算与 IR 编码器（零进运行包）
├── runtime/                    # 规划（M1）：IR loader、SoA 实例存储、固定槽 VB+顺序 IB、三通道脏队列、G0/L2、实例批渲染
├── bridge/                     # 规划（M1）：懒实例化真 UINode 工厂、innerHTML reconcile、DOM 钩子与 L3 子树接管
├── src/                        # 规划（M0b/M1）：对外薄装配入口（mountIR）、src/adapters/ typora 适配层、web/wx 平台入口
├── tools/                      # 规划（M0a 起）：tools/m0/analyze.mjs 扫描器、基准/锁管理/GL 计数/包体扫描等验证脚本
└── benchmarks/                 # 规划（M0b 起）：可复现场景轨迹定义、预算配置与基线摘要留档（不存手改 golden）
```

产物目录 `out/`、`verify-output/`、`.cache/` 只在本地生成且已被 `.gitignore` 忽略，绝不提交。

## 4. 外部基线与游戏根定位方法

`audit` **不**把 `typora` 或游戏源码复制进本仓，也不在 `.gitmodules` 中声明子模块；它通过 `typora-baseline.json` 的清单契约在运行时/构建期定位**外部只读目录**。解析严格遵循以下四级优先级（前一级通过全部校验即采用，不再往下找）：

| 优先级 | 来源 | typora 根 | 游戏根（`AUDIT_GAMES_ROOT`） |
|---|---|---|---|
| 1 | 显式 CLI 参数（最高优先级） | `--typora-root <absPath>` | `--games-root <absPath>` |
| 2 | 环境变量 | `AUDIT_TYPORA_ROOT` | `AUDIT_GAMES_ROOT` |
| 3 | 相对 audit 包根的默认路径 | `typora-baseline.json` 的 `defaultLocalPath`：`../typora-wt-audit` | `games.defaultLocalPath`：`../games` |
| 4 | `git-common-dir` 推导主工作树根（Tower worktree 回退） | 见下方算法，推导出的 `<主工作树根>/typora-wt-audit` | `<主工作树根>/games` |

### 为什么必须有第 3 级标记文件检查与第 4 级回退

在标准主工作树布局（`D:\Projects2027\lowpoly-game\`）下，`audit/` 与 `typora-wt-audit/`、`games/` 是同级目录，`../typora-wt-audit` 与 `../games` 直接可用。但在 **Tower worktree**（`.tower/worktrees/wt-N/audit`）中，`audit` 的上级是 `.tower/worktrees/wt-N` 与 `.tower/worktrees`——`../typora-wt-audit` 与 `../games` **并不存在**（或不是有效检出）。此外，`audit` 也可能被单独 clone 到任意目录。

因此第 3、4 级候选路径**必须验证标记文件**（全部存在才算通过，防止把空目录或同名错误目录误当基线）：

- **typora 根标记校验**（读取 `typora-baseline.json` 的 `markerFiles` 与 `markerPackageName`）：
  1. `package.json` 存在，且解析其 JSON 满足 `name === "typora"`；
  2. `src/layout/wasm-kernel.js` 存在；
  3. `layout-kernel/dist/layout_kernel.wasm` 存在。
- **games 根标记校验**：按命令实际需要的游戏 ID 检查 `<gamesRoot>/<id>/lowpoly.json` 存在（`typora-baseline.json` 的 `games.markerFiles` 给出默认四项 M0a 游戏标记列表，可用 `m0aGames` 等列表推导）。

### 第 4 级 `git-common-dir` 推导算法

1. 在调用方工作树内执行：
   ```bash
   git rev-parse --path-format=absolute --git-common-dir
   ```
   返回主工作树共享的公共 `.git` 目录绝对路径（在 linked worktree 中返回的是**主仓 `.git` 目录**，不是本 worktree 的 `.git/worktrees/wt-N` 私有目录）。本任务已在 `wt-10` 实测该命令返回 `D:/Projects2027/lowpoly-game/.git`。
2. 取该路径的父目录 `dirname(gitCommonDir)` 作为**主工作树根目录**（例：`D:/Projects2027/lowpoly-game/.git` → `D:/Projects2027/lowpoly-game`）。
3. 拼接 `<主工作树根>/typora-wt-audit` 与 `<主工作树根>/games`，并执行上面的标记文件校验；校验通过才采纳。
4. 若 `--git-common-dir` 位于非标准外置 `GIT_DIR` 导致父目录下找不到标记文件，可按 ADR-002 的可推翻条件扩展（如在主工作树上下文解析 `--show-toplevel`），但**标记文件校验永远不可省略**。

四级全部失败时，工具必须报错退出，并打印每一级尝试的绝对路径与缺失的标记文件清单；**禁止**静默回退到 `../typora`（根仓 `typora/` submodule 的 gitlink 停在用户上次点名发布版本，不是锁定的 `c8b2f04`）或临时联网 clone 一份代码充当锁定基线。

### 正式门的基线一致性核验与只读纪律

正式计时、像素、行为验收门在解析出 `typoraRoot` 后还必须检查：

1. `git -C <typoraRoot> rev-parse HEAD` 严格等于 `typora-baseline.json` 的 `commit`（`c8b2f0486828f30492b4a9345bcd1f486a4a868e`）。
2. `git -C <typoraRoot> status --porcelain` 输出为空（基线工作树无未提交改动）。
3. `layout_kernel.wasm` 文件字节数等于 `wasm.bytes`（`733959`）且 SHA-256 等于 `wasm.sha256`（`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`）。
4. `gamesRoot` 下各被测游戏的 `git rev-parse HEAD` 记录进报告元数据，保证后续可追溯。

以上检查只读执行。任何工具、adapter 或测试**严禁写入 `typoraRoot` 与 `gamesRoot` 内部**（包括不在 `typoraRoot` 里写 `out/`、`verify-output/`、重打覆盖 `layout_kernel.wasm` 或打包覆盖它的 `node_modules/`）。需要现打 bundle 或落盘中间产物时，一律写到 `audit/out/` 或 `audit/verify-output/`。

设置环境变量示例（仅按需手动指定时使用）：

```bash
# Git Bash
export AUDIT_TYPORA_ROOT="D:/Projects2027/lowpoly-game/typora-wt-audit"
export AUDIT_GAMES_ROOT="D:/Projects2027/lowpoly-game/games"
```

```powershell
# PowerShell
$env:AUDIT_TYPORA_ROOT = 'D:\Projects2027\lowpoly-game\typora-wt-audit'
$env:AUDIT_GAMES_ROOT  = 'D:\Projects2027\lowpoly-game\games'
```

## 5. 常用命令

要求 **Node.js >= 20**（ESM，`package.json` `type: module`）。本仓当前**零外部依赖**（`dependencies`/`devDependencies` 均无），**无需也不应在文档期执行 `npm install`**。以下命令都在 `audit/` 目录内执行（在 Tower worktree 中请先 `cd D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/audit`）：

| 命令 | 等价底层命令 | 说明与当前预期 |
|---|---|---|
| `npm test` | `node --test` | **纯 Node 测试，随时可跑**：不启动 Chrome/Playwright/任何浏览器，不占 `.team/chrome.lock` 或 `.team/slots`，不访问网络，不要求外部 `typora-wt-audit`/`games` 存在。自动发现并运行 `test/` 下的 `*.test.mjs` 测试文件（新增测试直接放 `test/<name>.test.mjs`，不需要修改 `package.json` 的 `scripts.test`） |
| `node --test` | 同上 | 直接以 Node 运行测试（与 `npm test` 完全等价，在无 npm 包装器环境也可用） |
| `npm run m0:template-scan` | `node tools/m0/analyze.mjs` | **M0a 组件模板覆盖率扫描器入口**（规划接口：支持 `--typora-root` / `--games-root` 或走 §4 四级解析；扫描 M0a 四款游戏输出 Top-50 源码模板 ID 覆盖估算报告，JSON 写入 `out/` 或 `verify-output/`）。**当前 M0 文档阶段 `tools/m0/analyze.mjs` 尚未实现**，运行会报 `Cannot find module .../tools/m0/analyze.mjs`，待 M0a 实现合入后方可运行；严禁用启动浏览器的方式「临时顶替」离线扫描器 |

### 本阶段（文档与 M0 静态准备期）禁令速查

- 禁止启动 Chrome、Playwright、任何浏览器或微信开发者工具模拟器；禁止跑浏览器测试。
- 禁止 `npm install`（零依赖包不需要安装；也不要为跑测试去装依赖）。
- 禁止修改 `games/*`、`typora-wt-audit`、根仓 `typora/`、根仓 `docs/`、根仓 `AGENTS.md`、根仓 `.gitignore`、根仓 `.gitmodules`、`.team/`（尤其 `chrome.lock` 与 `slots/`）下任何内容。
- 禁止 push 到 `origin`（`Fzcpp/lowpoly-game`）、禁止向 `Fzcpp/lowpoly-game` 开 PR、禁止 worker 直接推 `Fzcpp/audit`；本地明确 pathspec 提交后用 `tower.complete` 汇报，由 Tower 评审合并进 `tower-base-20261224`，再由 Chief 镜像发布到私有仓 `Fzcpp/audit`（独立 git 历史）。
- 完整约束请阅读 [`AGENTS.md`](AGENTS.md) 与 [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md)。
