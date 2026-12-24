# AGENTS.md — audit 执行 agent 硬约束

> 本文件约束所有在 `audit` 项目（无论位于 Tower worktree `.tower/worktrees/wt-N/audit`、本地集成分支上的 `audit/` 还是独立仓 `Fzcpp/audit` 检出）中工作的 agent。上层根仓 `AGENTS.md` 的游戏/总站规则在涉及根仓时同样适用；若上层描述与本仓锁定基线事实冲突（例如根 `AGENTS.md` 写 `136/136` 判定集），**判定集与代码行号一律以锁定基线 `c8b2f04` 实际代码为准**，根仓文件本身只读不改。

## 1. 文档阅读顺序与单一事实源

### 必读顺序

接手任何任务前按以下顺序阅读（按需精读，但前四份不可跳读）：

1. 本文件 `audit/AGENTS.md`（纪律与协作规则）。
2. `audit/README.md`（项目阶段、基线路径四级解析、可用命令）。
3. [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md)（愿景、与 typora 关系、H1–H8 不可让渡硬边界、统一硬门数字、性能账本与防回潮红线）。
4. [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md)（数据流、模块目录单向依赖、adapter 接口、INV-01～20 不变量）。
5. [`docs/DECISIONS.md`](docs/DECISIONS.md)（ADR-001～ADR-012 拍板理由、被否方案与可推翻条件）。
6. 与你任务相关的专题文档：`02`～`08`（精确文件名见下方白名单）。

### 单一事实源与冲突裁决

- **硬边界与统一数字**：以 `00` §3（H1–H8）与 §4/§5 的硬门和账本为准；里程碑执行细节与报告 schema 在 `06` 展开，但 `06` 不得把 `00` 已定的容差/阈值放宽。
- **跨文档统一文件名（交叉链接与新建文档只能用这 10 个精确文件名，均在 `docs/` 下）**：
  `00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`DECISIONS.md`；外加 `README.md` 与 `AGENTS.md`。**禁止**自造 `09-*.md`、`IR-SPEC.md`、`overview.md` 等未登记文件名，也不要创建本表之外的文档（除非用户/Chief 明确批准新 ADR 文档）。
- **代码引用行号基准**：所有 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 一律相对 typora 仓根、锁定基线 **`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`）**，并在引用前于只读目录 `D:/Projects2027/lowpoly-game/typora-wt-audit` 打开核对；游戏代码写 `games/<id>/...:行号`。禁止抄旧报告里已过期的行号（例如基线里字形 `metaOf` 在 `text-batch.js:74` 而非旧报告的 `:89`，`bitmapForCanvas` 在 `scene.js:281`，`url` 背景新数组 `setClip` 在 `src/gl/renderer.js:4618` 而非 `scene.js`）。
- **判定集与 npm 数字**：基线 `c8b2f04` 的 `conformance/cases.json` 实测 **208 例 / `next=221`**【代码实证】；线上 `switch-lab`/Pages 停在 199 例（历史发布版 `03776d2`）。禁止把根 `AGENTS.md` 的 136、子仓旧 `docs/` 文首的 136/192/198 或过渡期的 199/202/206 当成当前 `c8b2f04` 判定集计数；引用历史测试通过数时必须写明当时 commit。
- **证据分层标签**：所有关键论断必须标【代码实证】、【估算/推断】或【未证实待验】之一。静态代码能证明的事实标【代码实证】，未跑浏览器验证的动态行为附注「未做浏览器动态复现」；推算收益标【估算/推断】；未在干净窗/模拟器/真机跑出的性能与像素结果标【未证实待验】并指明里程碑。禁止空话套话、禁止承诺未验证的微信真机流畅（`00` H5）。

## 2. 文件 scope 与工作树纪律

1. **先确认工作目录**：每个会话开始先运行 `pwd` 和 `git rev-parse --show-toplevel`，确认自己在分配的 Tower worktree（形如 `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N`）。所有新建/修改文件路径必须在**本 worktree 内的相对路径** `audit/...` 下。**绝对禁止**写主工作树的 `D:/Projects2027/lowpoly-game/audit`（主检出的 `audit/` 在本地还维护指向 `Fzcpp/audit` 的独立 `.git`，写它会绕过 Tower 评审直接污染工作树）。
2. **严格文件白名单**：只创建/修改你当前 mission 或任务单 `Scope` 列出的文件，其他文件（包括同目录下其他 agent 负责的文档）**一个字都不动**。不要顺手「修复」scope 外的拼写、格式化或过期数字——发现 scope 外问题用 `tower.finding` 记录或通过 `tower.send` 报给 tower，由负责该文件的 owner 修改。
3. **`package.json` 保护**：`scripts.test` 固定为 `'node --test'`。后续 agent 新增测试只需在 `test/` 下新建 `<feature>.test.mjs`，**不要为了挂新测试去改 `package.json` 的 `scripts.test` 列表**（`node --test` 会自动发现测试文件），避免多 agent 抢改 `package.json` 冲突。修改 `package.json` 任何字段都必须确认它在你的 scope 内。
4. **并行期 `npm test` 兼容性**：在测试里校验文档存在性时，只强制断言**本任务负责创建的文件**存在；对其他并行 agent 负责、但文件名已在白名单中的文档，校验链接拼写属于白名单即可，不要在合并前因别的分支文件尚未出现而让 `npm test` 失败。

## 3. 外部目录与根仓纪律（零触碰清单）

以下目录/文件对所有 audit agent **一律只读，严禁修改、checkout、reset、格式化或写入产物**：

- `games/**`（9 款游戏与 `switch-lab` 的源码、`site/`、`package.json`、`lowpoly.json`、git submodule HEAD）：**不改一行游戏源码**，包括不能以「优化皇战背景 Three 循环」为由直接改游戏仓（根 A 边界：需用户单独明确授权走游戏子仓独立 PR，见 `00` H1）。不得把 `games/boxhead/Boxhead_2Play.swf`、`games/*/decompiled/` 等反编译/原作研究资料复制进 `audit/` 或推上 GitHub。
- 所有 typora 工作树：锁定的 `D:/Projects2027/lowpoly-game/typora-wt-audit`、根仓 `typora/`，以及 `typora-wt-layout`、`typora-wt-render`、`typora-wt-verify`、`typora-perf` 等其他 agent 的 typora 工作树。连在 `typora-wt-audit` 里运行 `npm test` 以外的生成命令（如 `runtime-layout` 默认写 `out/runtime`、`conformance-typora` 写 `verify-output/`）都不允许——audit 需要的临时 bundle、emit 表、报告一律输出到 `audit/out/` 或 `audit/verify-output/`。
- 根仓非 `audit/` 范围的一切内容：`AGENTS.md`、`docs/**`、`.gitignore`、`.gitmodules`、`.github/**`、`scripts/**`、`hub/**`、`package.json`、任何 gitlink（不 bump `typora` 或 `games/*` gitlink，不用 `git add -u`）。Tower 模式下 `audit/**` 在本地 `tower-base-20261224` 上只是**普通目录文件**（git mode `100644`，严禁 `160000` gitlink），不进根仓 `main`/`origin/main`，不触发 Pages CI（`00` H8）。
- `.team/**` 下的看板/任务/报告文件（`board.md`、`sprint.md`、`work/**`）默认只读（除非任务明确指派你写其中某报告路径）；**绝不触碰 `.team/chrome.lock` 和 `.team/slots/` 中属于他人的文件**（具体锁规则见 §5）。
- `.tower/**`（含 `.tower/comms/` 下 `state.json`、`missions/`、`inbox/` 等）：**绝不手工创建、编辑、删除或改名**任何协议文件，所有协议操作只能通过 `TowerExec` 工具调用 `tower.*` API。也不要读取其他 agent worktree 里的未提交改动并直接复制进自己的提交。
- `minigame-1`（`C:\Users\ScottMeyers\WeChatProjects\minigame-1`）等微信正式工程默认只读，未经用户明确指令不得同步或清理；微信开发者工具 `project_import` 会污染项目列表的规则见根仓 `docs/ARCHITECTURE-AND-VISION.md:254`。

## 4. 安全与凭证纪律

- 禁止读取、打印、回显、复制或以任何形式把任何 token / PAT / 密钥明文写入代码、文档、`.env`、配置、日志、截图或对话输出。
- 若任务确需调用 GitHub API（通常只有 Chief 在发布节点做；普通 audit worker 不推远端），仅从环境变量 `process.env.GITHUB_TOKEN || process.env.GH_TOKEN` 读取使用，验证身份只调 `GET /user` 且只输出 `login`，不在命令行参数或 URL 中拼明文 token（用临时 `http.extraheader` 环境变量注入方式见根 `AGENTS.md`）。
- 遵守 **PolyForm Noncommercial 1.0.0** 与私有边界：`package.json` `private: true`、目标仓 `Fzcpp/audit` 保持 private；不公开发布、不开 Pages、不发公共 npm 包；不默认捆绑来源/许可证不明的字体文件（ADR-004）。

## 5. Chrome 锁、并发槽与资源纪律

### 5.1 分阶段执行权限

- **当前文档与纯静态准备阶段**：禁止启动 Chrome、Playwright、任何浏览器或微信模拟器；禁止 `npm install`；禁止运行任何浏览器测试或正式计时门。只允许纯 Node 脚本、纯 Node `npm test` 和只读 `git`/`rg` 查询。
- **后续里程碑经任务单明确授权浏览器门之后**：也必须严格按下列锁/槽规则执行，不得因「只是冒烟一下」「只开 5 秒」绕过。

### 5.2 锁与槽的位置（Tower worktree 特别注意）

锁与槽文件位于**主工作树根目录**的 `.team/` 下（即 `<主工作树根>/.team/chrome.lock` 与 `<主工作树根>/.team/slots/`），**不在你自己的 Tower worktree 的 `.team/` 下**（worktree 内通常根本没有 `.team` 目录）。用 ADR-002 的 `git rev-parse --path-format=absolute --git-common-dir` 取父目录得到主工作树根再定位，不要把锁建在 worktree 本地导致互斥失效。

### 5.3 三类任务规则（依据 `.team/README.md:66-87` 与 HANDOVER `03`/`06`）

| 任务类别 | 是否占锁/槽 | 规则 |
|---|---|---|
| 轻量 `npm test`（纯 Node） | 不占锁不占槽 | 任何 agent 随时可单次运行；不要循环或并发跑多个 `npm test`；持 `chrome.lock` 的其他计时任务在跑时也能跑单次轻量 `npm test`，但你自己不要在持锁计时窗内额外跑重任务 |
| 确定性浏览器门（像素、盒、DOM 对拍、conformance 等） | 占 **1 个** slot，不占 `chrome.lock` | 启动前先确认主根 `.team/chrome.lock` 不存在；在 `.team/slots/` 下建自己唯一的槽文件（内容写 `owner/task/start`），确认目录内活跃槽文件总数 **≤2** 且同一执行者只占 **1** 个；已满或存在 `chrome.lock` 则等待。运行中若出现 `chrome.lock`，不新启动子任务，已在跑的允许自然结束后立即释放槽。浏览器路径通过环境变量 `CHROME` 指定本机 Chrome |
| 正式计时 / 性能 A/B 门 | 独占持 **`chrome.lock`** | 建锁前严格排空循环等待：主根 `.team/slots/` 活跃非计时槽 = 0、OS 中 `chrome.exe` 进程数 = 0、`.team/chrome.lock` 不存在（参考 `HANDOVER-2026-12-24/03:15-16,51-58`）。原子创建 `chrome.lock` 并写 `owner=...; task=...; start=...; quiet=1`。持锁期间不启动任何 slot/微信模拟器刷新/重 Node 任务、不并发跑 `npm test`、写文档/分析报告不得持锁（或先在锁外写好、锁内只跑测试脚本） |

### 5.4 Windows 释放与防残留红线（`HANDOVER-2026-12-24/06:7-16`）

- **严禁 `Remove-Item`** 删除锁文件或槽文件（宿主策略拦截报 `PTC_PERMISSION_DENIED`）：释放 `chrome.lock` 或 slot 一律用 `Rename-Item`（或 Node `fs.renameSync`）改名为 `chrome.lock.released-<时间戳>` / `released-<原名>-<时间戳>.lock`，并在 `finally` 中执行（核对锁内容确属本任务后再改名，绝不把别人的锁改名释放）。
- 超时或异常中断后，先检查自己启动的 Chrome/Node 进程是否退出；陈旧锁（>45 分钟且无对应进程）只能由 Chief 清理，普通 agent 不删别人的锁。
- 正式计时 `windowValid=true` 必须同时满足并写入报告原始元数据：建锁前 `preSlotsBeforeLock=0`、`preChromeCount=0`、跑完 `postChromeCount=0`、`lockCreatedByWrapper=true`、`lockHeldThroughout=true`（或 `lockHeldThroughoutOuterRun=true`）、`lockReleased=true`（锁已释放且释放后文件不存在 `lockExistsAfterRelease=false`）、`scriptExitCode=0`、运行期 `foreignChromeMax=0`、context 无泄漏、`pageErrors` 符合门要求，以及锁内 pre/post 宿主探针漂移在协议门内（如 ±25% 探针门、loadAvg <60%，具体见 `06`）。**任何一项不满足则本次 A/B 作废重跑，禁止拿脏窗数字下切默认结论**（26.1fps 教训：`preChromeCount=16`）。
- 临时 worktree 清理先摘 `node_modules` junction（`fs.unlinkSync(junctionPath)` 只摘链接不删目标），再 `git worktree remove --force`，最后 `git worktree prune`；永不删除任何备份目录（`06:12-14`）。

## 5A. 腾讯云 Linux 执行机（audit-tencent）使用规范

### 5A.1 连接方式与环境事实

- **免密 SSH 别名**：本机 `~/.ssh/config` 已配置别名 `audit-tencent`（`HostName 192.144.189.93`、`User ubuntu`、`IdentityFile ~/.ssh/audit_tencent_ed25519`、`IdentitiesOnly yes`），直接执行 `ssh audit-tencent` 即可免密登录，不需要也不允许在命令中传递登录密码。
- **系统与资源**：Ubuntu 24.04 LTS（24.04.4 LTS），4 vCPU、7.5GiB 内存（按 4 核 8G 预算控制负载）。
- **Node 与 Playwright 位置**：Node 22.14.0 安装在 `/usr/local`（可执行文件 `/usr/local/bin/node`）；服务器上同时可能存在系统包自带的 Node，执行前先用 `/usr/local/bin/node -v` 或确认 PATH 核对版本。Playwright/Chromium 工具安装在 `/opt/audit-runner-tools`（运行浏览器脚本时按任务说明引用该目录下的依赖与浏览器，不要默认全局已装）。
- **Playwright 与 Chromium 已验证路径**：远端 Playwright 安装目录为 `/opt/audit-runner-tools/node_modules/playwright`，Chromium 二进制路径通过环境变量 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright` 解析（Chromium 140 已实测可启动并渲染中文）；运行浏览器脚本时带上该环境变量并引用上述 `node_modules/playwright`。

### 5A.2 凭据红线

- **密码凭据禁止写入本文件或任何仓库文件**：服务器明文密码从未入库，今后也绝不入库；代码、文档、`.env`、测试夹具、提交信息、日志、截图与对话输出中都不得出现该密码。
- **只可使用本机私钥 / SSH 别名**：登录与远程执行一律走 `ssh audit-tencent` 及对应专用私钥 `~/.ssh/audit_tencent_ed25519`；禁止用密码自动填充方式登录，禁止读取或复制私钥正文到仓库、远端目录或输出中。私钥缺失或免密失效时报 Chief 处理，不自行改回密码认证。

### 5A.3 适用用途与授权边界

- **Linux 全量 `npm test` 跨平台 / LF 校验**：验证测试与脚本在 Linux 路径分隔符、大小写敏感文件系统及 LF 换行下的表现。
- **固定 Linux Chrome 像素与盒对拍**：使用 `/opt/audit-runner-tools` 中固定版本的 Playwright Chromium 做像素与盒对拍，减少 Windows 本机 Chrome 版本/字体环境波动；报告必须写明 OS、Chrome/Chromium 版本与运行环境，容差仍严格执行 §6（不得借换平台放宽 `inkMassMax`、盒容差等硬门）。
- **Rust `layout-kernel` wasm 编译 / 重编一致性验证**：在 Linux 环境用 `wasm32-unknown-unknown` target 编译内核，对照重编产物与仓库提交 wasm 的一致性（哈希或导出行为）。
- **与 Windows 对照的环境无关性判定**：同一 commit / 快照在 Linux 与 Windows 双端跑同一组门，区分代码逻辑缺陷与平台、换行、字体差异。
- **授权边界**：§5.1 的分阶段浏览器权限同样适用于远端——任务单未明确授权浏览器门时，在 `audit-tencent` 上只跑纯 Node 测试与编译校验，不擅自启动 Playwright/Chromium。
- **远端浏览器门与本机锁/槽隔离**：远端 `audit-tencent` 上的浏览器门在服务器本地独立执行，**不占本机主根 `.team/slots/` 槽位、不占用本机 Chrome 计时资源**；禁止在本机 `.team/` 下创建、改名或释放任何冒充远端运行的 `chrome.lock` 或槽文件（也不得在远端目录造无效的本机锁文件）；若同一任务需在本机同时跑 Chrome 对拍，本机部分仍严格按 §5.2–5.4 申请 slot / `chrome.lock`。

### 5A.4 共享资源与操作纪律

- **共享执行资源定位**：服务器属于全项目共享执行资源，不属任何单一 agent 独占，也不是生产部署机。
- **工作目录隔离与清理**：所有代码检出、构建输出与临时文件一律放在 `~/audit-work/` 下按任务命名的专用子目录（如 `~/audit-work/<任务名>/`），不得散落在家目录根、`/tmp` 根或 `/opt/audit-runner-tools` 内；不在服务器上无限堆积旧检出与产物，任务结束后删除本任务不再需要的快照、构建产物与临时凭据，并确认无本任务遗留进程。`/opt/audit-runner-tools` 由 Chief 统一维护，普通任务只读使用，不随意升级、重装或清空。
- **浏览器并发与进程收尾**：使用 Playwright / 浏览器时一次只开 **1 个 Chromium 实例**（4 核 8G 资源预算，不开多实例并行压测）；跑完在 `finally` 或退出清理逻辑中关闭 browser/context/page 以及临时静态服务器、HTTP 服务等子进程，结束后自查无残留 Chromium / 测试服务器进程。
- **不改系统与其他服务**：日常以 `ubuntu` 普通用户身份操作，不用 root 身份持久改系统（不擅自 `sudo` 改全局配置、系统服务、apt 源或环境变量）；不停止、重启或改动服务器上其他服务与他人的进程/目录。确需系统级变更时先报 Chief 审批。
- **Token 与私有仓代码获取**：不在服务器上保存 token 明文（含 `.env`、脚本、shell 历史与 git 配置），不在 git remote URL 里嵌 token。需要私有仓代码时，优先在本地用 `git archive` 导出指定 commit 的工作快照（保留仓库内 LF 换行，且不含 `.git` 凭据与远端配置），再用 `scp` 传到 `~/audit-work/<任务名>/` 解压；确需在线拉取时使用 deploy key 或临时认证（如临时 `http.extraheader` 环境变量注入，不落 `.git/config`），用完立即清理凭据文件与临时认证配置。服务器默认只跑验证、不执行 `git push`。

### 5A.5 网络特性与软件安装（已实测）

- `github.com` 主站网页 HTTPS **偶发超时**（网页访问与走主站的 HTTPS 克隆都可能卡住或超时），因此不要把服务器直接从 GitHub `git clone` 当作默认路径——优先按 §5A.4 从本地 `git archive` + `scp` 传快照。
- **已实测可达**：`api.github.com`、`registry.npmjs.org` / `registry.npmmirror.com`，以及 `nodejs.org` / npmmirror 二进制源。
- **npm 加速**：在服务器上安装 npm 依赖可使用 `npm ci --registry=https://registry.npmmirror.com`（或 `npm install --registry=https://registry.npmmirror.com`）加速；该镜像参数仅作为命令行临时参数使用，不为此在仓库内提交改写 registry 的配置文件。

## 6. 测试、性能与像素门纪律

1. **每次交付必跑纯 Node 门**：在 `audit/` 下执行 `npm test`（等价 `node --test`）并确认 0 fail、0 非预期 skip。报告里写实际运行命令与 `pass`/`fail` 数，不要写「应该能过」。
2. **测试不依赖浏览器与外部绝对路径**：`test/*.test.mjs` 必须能在只有 `audit/` 源码的干净 clone（没有同级 `typora-wt-audit` 或 `games/`、没有 `node_modules`）下通过。需要真实 wasm/基线源码的测试可用 `process.env.AUDIT_TYPORA_ROOT` 或四级解析在显式集成测试脚本里执行，或在缺基线时明确 `t.skip(...)` 并在总结中说明；但 smoke 与核心纯逻辑测试不得 skip 充数。
3. **golden 与像素门（不可让渡，`00` H2–H4）**：
   - golden/reference 只能来自原版 Chrome（官方 `tools/golden.mjs` / `tools/reference.mjs` 或等价的纯 Chrome 采集器）在**同一游戏源码**上生成；禁止手改像素、禁止拿 typora 或 audit 渲染图重生成 golden。
   - 对 Chrome 原版：`inkMassMax=0.15`（`tools/conformance-typora.mjs:44`）、`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`（`:40-42`）一律不放宽；盒容差 **≤0.5px**（比基线 conformance 的 `tolerance=3` 严，`conformance-typora.mjs:39,77`）。AA 残差如实报告，不拿 AA 当超容差借口。
   - **内部增强门** `delta>4=0` / `maxDelta≤2`（停稳）**只**用于 IR 新路径与旧管线同引擎两臂对拍；不得拿它去卡跨引擎字体 AA，也不得拿对 Chrome 的容差去放宽内部两臂回归门。
   - **DPR 策略**：默认 `maxRenderScale=2` / `maxPixels=2200000` 不妥协（`src/page/boot.js:140-156`），禁在门里注入 `dprCap` 或 `__typoraRenderScaleMax` 降分辨率；M1 必须 DPR=1 与 DPR=2 双测，报告回读实际 renderScale 与 backing store 像素（headless CDP 改 `deviceScaleFactor` 后须显式触发 resize，见 `docs/ARCHITECTURE-AND-VISION.md:150`）。
4. **双口径与防假绿**：
   - 同时报告峰值 `frameMs` 与点击→完整上屏总墙钟（附 `row.t` 与 `syncMs`），严禁把峰值帧耗时当点击总时延、严禁用分片后单帧指标冒称界面已完整呈现（`00` H6）。
   - 必须附 `tierCounts` 或等效分层证据，证明 M1/M2 达标时目标场景确实跑在 L1/L2 而不是偷偷回退 L3。
   - 真实 GL 计数用包装 context 统计 `drawArrays*`（`drawArrays`/`drawArraysInstanced`）/`useProgram`/`bindFramebuffer` 并**剔除 Three** 自身调用，报告归属判定方式。
   - 改 `compat` 级联/选择器复用代码时防陈旧 bundle 假绿：必须现打 fresh bundle 并核 sha256 与标记字符串（`00` §2.2）；不要用 `runtime-layout.mjs` 的原生 `getComputedStyle` 路径证明 audit 级联等价；注意 `__typoraLayoutTrace` 开启会改变 `rust-backend` 计时分支与 `kernelDetail` 分配（`src/layout/rust-backend.js:1910,2448`），arms 条件必须对称。
5. **对 `perf-cases` 的准确态度（基线 `c8b2f04` 现行代码已核）**：
   - **已修复，如实承认已修复**（#282/#283/#284 已合入基线【代码实证】）：`metrics-adapter.mjs:143-159` 已优先使用官方 `globalThis.__typoraMetrics` 并与 `lastFrame`/rAF 兜底对齐；`run.mjs:25` 支持 `--exclusive`，`:101` 建锁前排空等待；`perf-cases/lib/gate.mjs:187-197` 定义 `windowValid`，`:199-269` 的 `evaluateGate` 已包含负例假开关拒绝（`expectInvalid`）、非预期 invalid/`functionalOk===false` 拦截与 render-tooth / 非预期 render suspect 检查。不要再批评「v2 假开关无人管、render 负例不入门、没有 `__typoraMetrics` 对齐」这些已被 #282–#284 修掉的旧问题。
   - **仍存在、如实列为限制**：① `perf-cases/budgets.json` 中仅 1 条 `composed` 结构项 `confirmed: true`（`budgets.json:3` 注释明确说明），`engine.avg.runBuilds` 与 `raf.p95` 均 `confirmed: false`，而 `gate.mjs:203` 只评估 `confirmed === true` 预算——所以现成 `--gate` **尚不构成引擎性能硬门**；② `computeWindowValid`（`gate.mjs:187-196`）检查独占锁/进程数/context 计数等，但**不包含 `scriptExitCode=0`、宿主 pre/post 探针漂移与 loadAvg 条件**（调用点在锁释放后 `run.mjs:616-644`）；③ 其指标是 typora 口径（`runBuilds`/`collectMs`/`drawMs` 等），没有 audit 的实例 draw、槽补丁数、`tierCounts`。因此 audit 只复用其场景轨迹、`minTravelPx`、`assertState`、renderChecks 差分之差与 `--profile` 聚合思路（`run.mjs:294,313-327,627-629`），**metrics-adapter 与硬门预算由 audit 自己的 harness 重写**（详见 `06`）。

## 7. Git 本地提交规范（严禁 push）

1. **只提交自己 scope 的文件**：使用明确 pathspec，例如：
   ```bash
   git add audit/package.json audit/typora-baseline.json audit/.gitignore audit/test/smoke.test.mjs audit/README.md audit/AGENTS.md audit/docs/00-VISION-AND-BOUNDARIES.md audit/docs/01-ARCHITECTURE-OVERVIEW.md audit/docs/DECISIONS.md
   git commit -m "docs(audit): add charter, architecture overview, decisions and baseline smoke"
   ```
   **严禁** `git add -A`、`git add .`、`git commit -a`、`git commit -am`（会把别的 agent 未完成的改动、根仓已有脏状态或其他游戏 gitlink 卷进来）。
2. **提交前后核查**：
   - 提交前 `git status --short` 确认只列出你的 scope 文件（其他 worktree 文件不应出现在你 worktree 里，若出现非自己产生的改动，不要 stage、不要还原，报告 tower）。
   - 不提交 `out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log`、截图或测试生成的大 JSON；`.gitignore` 只忽略本地产物不忽略源码/docs。
   - 在 worktree 内确认 `git ls-files --stage audit`（对已跟踪项）mode 为 `100644` 普通文件，不是 `160000` gitlink；若发现 `audit/.git` 意外出现在你的 worktree（正常不应出现），不要 stage `audit` 目录，改为逐个文件显式 `git add audit/<file>` 并排查原因。
   - 提交后记录 `git rev-parse HEAD` 写入汇报。
3. **不 push、不开 PR**：不要 push 到 `origin`（`Fzcpp/lowpoly-game`）、不要建 GitHub PR、不要直接 push 到 `https://github.com/Fzcpp/audit.git`。本地提交完成后调用 `tower.complete({ report })`；Tower 独立评审后合并进本地 `tower-base-20261224`，由 Chief 统一镜像发布到 `Fzcpp/audit`（ADR-001）。发布顺序与 gitlink 规则不适用于 audit（audit 无根仓 gitlink）。

## 8. Tower 协作与汇报协议

所有协作协议流量只通过 `TowerExec` 工具执行 `tower.*` API，绝不手改 `.tower/comms/`：

- **任务进度维护**：开工与推进中用 `tower.mission({ id: "M<编号>", ... })` 维护状态/备注；**完工前必须把每一条 task 用 `task_done` 标记 done**（`task_done` 传单条任务文本的子串字符串，不是数组）。只有确实不适用时才用 `task_drop` 并给 `task_drop_reason` 明确理由——merge gate 会拦截 open tasks。worker 只能更新自己的 mission。
- **收件箱响应**：运行中收到新消息提醒或在步骤边界主动调用 `tower.inbox.list()` 查看；立即按消息要求调整工作，处理完用 `tower.inbox.ack({ message_ids: [...] })` 确认（ack 数组是 messageId 列表）。`tower.complete` 会在有未读消息时拒绝执行。
- **歧义升级不猜 scope**：若 mission、Context 与代码事实出现实质性冲突（例如统一数字与实测代码行为矛盾且无法按证据分层消解），或需要改动 scope 外文件才能完成任务，先 `tower.mission` 记录 blocker，并用 `tower.send({ to: "tower", subject: "clarify-request", body: "需要拍板的具体问题、已核代码证据与可选方案" })` 请求 tower 裁决；**不要直接向人类用户提问**，也不要擅自绕过 scope。
- **超 scope 发现用 `tower.finding`**：发现属于其他 owner 文件的 bug、文档过期数字或改进点，用 `tower.finding({ type, title, severity, summary, location, details, suggested_fix })` 登记（`suggested_fix` 必填），不要自己越界改。
- **完工标准动作顺序**：
  1. 跑完应跑的验证（当前阶段至少 `cd audit && npm test` 或 `node --test`）与 `git status --short` 白名单检查；
  2. 明确 pathspec 本地 commit；
  3. 调用 `tower.inbox.list()` 处理并 ack 所有未读消息，并用 `tower.mission({ id: "M<编号>" })`（不带 patch 字段）重读 mission 确认任务未被中途修改、所有 task 已 done；
  4. 调用 `tower.complete({ report })` 提交报告（在 `tower.complete` 之前不要再调用 `tower.mission` 把 status 改成别的终态，也不要手动发 `tower.send` 冒充完工）。`report` 必须包含：所建/所改文件清单、核实过的关键代码事实（附基线 `c8b2f04` `路径:行号`）、自检命令与实际输出摘要、提交 SHA，以及所有标记为待 M0/M1 实证的不确定点。
