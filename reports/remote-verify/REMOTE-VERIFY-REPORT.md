# M84 远端 Linux Chromium 自有内核与字体度量验证报告

- 生成时间（UTC）：`2026-12-24T18:39:42.553Z`
- 本地基础提交：`901e7fafb6041b21a0a0567bf6b5fabc43cd2639`
- 目标主机别名：`audit-tencent`（腾讯云 Ubuntu，4 核 8G；报告中不记录任何凭据）
- 总体结论：**PASS（浏览器核心验证与跨环境确定性全通过）**【代码实证】
- 补充说明：本任务核心验证对象（自有 Rust 内核与字体 shaper 在 Linux Node 与 Linux Chromium 中的运行）全部通过；远端公开仓独立 `npm test`（无外部基线路径）存在外部基线依赖用例失败，见 §2 完整报错与诊断。

## 1. 远端环境信息

| 项目 | 实测值 |
| --- | --- |
| 操作系统 | Ubuntu 24.04.4 LTS（kernel 6.8.0-138-generic，arch x64） |
| CPU / 内存 | 4 核 / 7.51 GiB |
| 远端 Node | v22.14.0 |
| Rust 工具链 | 未安装 cargo（按要求不重装，直接测已提交 dist/*.wasm） |
| Chromium 版本 | 140.0.7339.16 |
| 浏览器 UA | Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36 |
| Playwright 解析路径标签 | /opt/audit-runner-tools/node_modules/playwright（PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright） |
| Chromium 启动参数 | executable 指向 `chromium-1187/chrome-linux/chrome`，args `['--no-sandbox']` |

## 2. Linux 原生 Node 自包含验证（不设 AUDIT_TYPORA_ROOT / AUDIT_GAMES_ROOT）

- `npm test`（`node --test`）退出码：**1**，耗时：19.82s
- 精确统计：tests=**1227**，pass=**1147**，fail=**1**，skipped=**79**，cancelled=**0**，todo=**0**
- Linux 下失败用例与报错摘录【代码实证】：

```text
not ok 468 - P1-2(3): Delta tag (span->br) and firstLine updates match Full and baseline LK2 (0.000000px)
  ---
  duration_ms: 1.246102
  location: '<remote-work>/audit-work/m84-remote/audit/test/kernel/r2-regression.test.mjs:434:1'
  failureType: 'testCodeFailure'
  error: 'baseline root required'
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: true
  actual: ~
  operator: '=='
  stack: |-
    TestContext.<anonymous> (file://<remote-work>/audit-work/m84-remote/audit/test/kernel/r2-regression.test.mjs:436:10)
    Test.runInAsyncScope (node:async_hooks:211:14)
    Test.run (node:internal/test_runner/test:979:25)
    Test.processPendingSubtests (node:internal/test_runner/test:677:18)
    Test.postRun (node:internal/test_runner/test:1090:19)
    Test.run (node:internal/test_runner/test:1018:12)
    async Test.processPendingSubtests (node:internal/test_runner/test:677:7)
  ...
# Subtest: P1-2(4): ReplaceChildren replaces direct child set (root [a,b] -> [b]) and matches Full
```

**跨平台公开仓独立性诊断【代码实证】**：
- `test/kernel/r2-regression.test.mjs:436` 用 `assert.ok(root, 'baseline root required')` 强制要求外部 typora `layout_kernel.wasm`，而同文件第 78 行同类用例在 `findBaselineRoot()` 为空时调用 `t.skip(...)`。在不设 `AUDIT_TYPORA_ROOT` 的 Linux / 公开仓独立检出环境下，该用例直接 FAIL，违背「跳过外部基线对拍」的约定（属 scope 外测试文件缺陷，本任务不改源码、如实上报）。

- 远端 `cargo` 状态：服务器未装 Rust，仅测已提交的 dist/*.wasm。
- Node WebAssembly 直测 `audit_layout_kernel.wasm`（677514 B）：
  - flex / grid / 中文多行文本 3 组场景 mountTree：盒几何非零合理 = **true**
  - 100 次文本+样式 updateDelta：非 OK 次数 = **0**，与 Clean Full 对比最大绝对误差 = **0 px**（逐位一致 = true）
  - input 共享缓冲容量稳定：true（首 384 B → 末 384 B）
  - 大文本扩容测试：内存 2097152 B → 5373952 B（发生扩容=true），扩容后与 Clean Full 最大误差 = 0 px
  - dispose 干净释放：hasTree 清空 = true，dispose 后再 mount 正确抛错 = true
- Node WebAssembly 直测 `audit_font_shaper.wasm`（105858 B）：模块加载成功，并用真实系统字体 `openFont` 解析成功 3/3 个。

## 3. Linux Chromium 页面环境自有内核验证与跨环境确定性

页面通过本地随机端口 HTTP 服务（仅绑定 `127.0.0.1`，正确伺服 `.mjs → text/javascript`、`.wasm → application/wasm`）动态 `import()` `kernel/session.mjs` 与 `src/font-shaper-rs/index.mjs`，并在页面内 `fetch` wasm 字节后实例化。

- 页面内 `WebAssembly.instantiateStreaming`（依赖 `application/wasm` MIME）：**true**；浏览器原生 `TextEncoder` 可用：**true**
- 页面内 mountTree flex/grid/中文多行文本非零合理：**true**
- 100 次文本与样式 updateDelta：非 OK 次数 **0**，RESYNC 次数 **0**，更新后与 Clean Full 最大绝对误差 **0 px**（逐位一致 = true），detached 视图异常 = **null**
- input 缓冲容量：384 B → 384 B（稳定=true）；内存总线 1310720 B → 100 delta 后 2097152 B → 大文本扩容后 9043968 B
- memory 扩容后与 Clean Full 最大误差：**0 px**；扩容后继续增量与 Clean 对照误差：**0 px**
- dispose 释放：树表已清空 = true，释放后调用按预期抛错 = true
- **Linux Node vs Linux Chromium 跨环境 wasm 确定性**（同一 wasm、同一输入，Float32 逐位比较）：

| 场景 | 比较浮点数 | 最大绝对误差 | 逐位一致 |
| --- | ---: | ---: | --- |
| `flex-row-chinese-mixed` | 60 | 0 px | true |
| `grid-template-three-columns` | 60 | 0 px | true |
| `multi-line-chinese-wrap` | 20 | 0 px | true |
| `delta100After100Deltas` | 70 | 0 px | true |

- 页面事件计数：`pageerror` = **0**（要求 0），`console.error` = **0**。
- 本地静态 HTTP 服务统计：总请求 20，正常伺服文件 13 次、字体 6 次，拒绝 0 次，404 0 次。

## 4. Linux 真实字体：FontShaper（ttf-parser）vs Chromium Canvas measureText 与 DOM 行数对拍

字体文件仅从远端 `/usr/share/fonts/` 经临时映射路由（`/ __fontbin__/` 去掉空格即路由前缀）直接流式传给测试页面内存使用，**不拷入仓库、不在远端落临时副本**；`FontFace` 用该 URL 加载验证浏览器字体解码，`measureText` 使用同文件族名或已加载的别名族测量。
对 `.ttc` 字体集，FontFace 默认加载集合首 face，而 `FontShaper` 按指定 `faceIndex` 打开（本测试将中文 CJK 指定为 `faceIndex=2` 的 `Noto Sans CJK SC`，并通过 CSS 使用系统 `Noto Sans CJK SC` 族名测量，确保比对的是同一 SC 字重）。
注意：`FontShaper` 用 ttf-parser 按字符 cmap 直读 advance + `kern` 表（不含 GPOS 定位，如非标记组合标点微调；CJK 字体单位 advance 与 Canvas 亚像素浮点精度不同），而 Chromium `measureText` 走完整 shaping + hinting/subpixel 管线，因此下表如实报告平均/最大绝对误差，不强行判 0。

| 字体文件 | 来源包 (版本) | 许可证 | faceIndex | `FontFace` 加载 | 单字符平均/最大误差 (px) | 整串(含 kern)平均/最大误差 (px) | 行数一致 |
| --- | --- | --- | ---: | --- | --- | --- | --- |
| `DejaVuSans.ttf` | fonts-dejavu-core (2.37-8) | bitstream-vera | 0 | 成功 | 0 / 0 | 0 / 0 | 2/2 |
| `NotoSansCJK-Regular.ttc` | fonts-noto-cjk (1:20230817+repack1-3) | SIL-1.1 (SIL Open Font License 1.1) | 2 | 成功 | 0 / 0 | 0.0006 / 0.0009 | 2/2 |
| `LiberationSans-Regular.ttf` | fonts-liberation (1:2.1.5-3) | SIL-OFL-1.1 | 0 | 成功 | 0 / 0 | 0 / 0 | 1/1 |

- **DejaVuSans.ttf**（faceMeta: unitsPerEm=2048, ascender=14.852px, descender=-3.773px, lineHeight=18.625px）：
  - 样本 `latin-plain`（17 码点）：FontShaper=147.477px（纯 base 不含 kern=148.414px），Canvas measureText=147.477px，绝对误差=0px（0.0000%）
  - 样本 `latin-kern`（13 码点）：FontShaper=116.844px（纯 base 不含 kern=125.117px），Canvas measureText=116.844px，绝对误差=0px（0.0000%）
  - 样本 `mixed-ascii`（21 码点）：FontShaper=184.078px（纯 base 不含 kern=184.43px），Canvas measureText=184.078px，绝对误差=0px（0.0000%）
  - 样本 `wrap-180`（72 码点）：FontShaper=590.906px（纯 base 不含 kern=592.453px），Canvas measureText=590.906px，绝对误差=0px（0.0000%）
  - 样本 `wrap-140`（70 码点）：FontShaper=570.797px（纯 base 不含 kern=571.078px），Canvas measureText=570.797px，绝对误差=0px（0.0000%）
  - 行数对拍 `wrap-180`（容器宽 180px、字号 16px、line-height 22px）：M71+FontShaper 内核 lineCount=4（高 88px），DOM `offsetHeight`=88px（≈4 行） → **一致**
  - 行数对拍 `wrap-140`（容器宽 140px、字号 16px、line-height 22px）：M71+FontShaper 内核 lineCount=5（高 110px），DOM `offsetHeight`=110px（≈5 行） → **一致**
- **NotoSansCJK-Regular.ttc**（faceMeta: unitsPerEm=1000, ascender=18.56px, descender=-4.608px, lineHeight=23.168px）：
  - 样本 `zh-battle`（12 码点）：FontShaper=136.08px（纯 base 不含 kern=136.08px），Canvas measureText=136.08px，绝对误差=0px（0.0002%）
  - 样本 `zh-longer`（15 码点）：FontShaper=240px（纯 base 不含 kern=240px），Canvas measureText=240px，绝对误差=0px（0.0002%）
  - 样本 `zh-mixed`（22 码点）：FontShaper=221.408px（纯 base 不含 kern=221.6px），Canvas measureText=221.408px，绝对误差=0px（0.0002%）
  - 样本 `wrap-160`（29 码点）：FontShaper=464px（纯 base 不含 kern=464px），Canvas measureText=464.001px，绝对误差=0.001px（0.0002%）
  - 样本 `wrap-210`（29 码点）：FontShaper=464px（纯 base 不含 kern=464px），Canvas measureText=464.001px，绝对误差=0.001px（0.0002%）
  - 行数对拍 `wrap-160`（容器宽 160px、字号 16px、line-height 22px）：M71+FontShaper 内核 lineCount=3（高 66px），DOM `offsetHeight`=66px（≈3 行） → **一致**
  - 行数对拍 `wrap-210`（容器宽 210px、字号 16px、line-height 22px）：M71+FontShaper 内核 lineCount=3（高 66px），DOM `offsetHeight`=66px（≈3 行） → **一致**
- **LiberationSans-Regular.ttf**（faceMeta: unitsPerEm=2048, ascender=14.484px, descender=-3.391px, lineHeight=18.398px）：
  - 样本 `latin-plain`（39 码点）：FontShaper=279.242px（纯 base 不含 kern=279.242px），Canvas measureText=279.242px，绝对误差=0px（0.0000%）
  - 样本 `latin-kern`（18 码点）：FontShaper=141.688px（纯 base 不含 kern=146.703px），Canvas measureText=141.688px，绝对误差=0px（0.0000%）
  - 样本 `wrap-170`（59 码点）：FontShaper=439.289px（纯 base 不含 kern=439.289px），Canvas measureText=439.289px，绝对误差=0px（0.0000%）
  - 行数对拍 `wrap-170`（容器宽 170px、字号 16px、line-height 22px）：M71+FontShaper 内核 lineCount=3（高 66px），DOM `offsetHeight`=66px（≈3 行） → **一致**

## 5. 发现的 M71 / M72 浏览器环境问题与精确复现

- **未发现 M71 / M72 代码在 Linux Chromium 浏览器环境中的崩溃级或数值级 bug**【代码实证】：大文本触发 `memory.grow`（内存总线 1310720 B → 9043968 B，增长 590.0%）后，`session.mjs` 每次写入前从 `api.memory.buffer` 重新构造视图，未出现 detached ArrayBuffer 访问崩溃；浏览器原生 `TextEncoder` 正常，`instantiateStreaming`（`application/wasm`）正常；`loadFontShaper` 接受 `Uint8Array`（`fetch` 获取）在页面内实例化与真实 TTF/TTC 解析均正常。
- 字体度量精度实测（【代码实证】，属于模型差异而非内存/实例化 bug）：DejaVuSans 与 LiberationSans 全部样本整串（含 `kern` 表）advance 与 Chromium Canvas `measureText` **0 px 误差**（含 `AVATAR`/`To Wa` 等 kerning 组合）；NotoSansCJK（SC faceIndex=2）最大整串误差仅 **0.001 px**（16px 字号下 29 字 464px vs 464.001px，纯 Float32 舍入量级，0.0002%）；3 款字体 5 组换行样本内核 `lineCount` 与 DOM `offsetHeight` 折算行数 **5/5 完全一致**。

## 6. 远端安全与清理

- 全程仅用免密 SSH 别名（`ssh -o BatchMode=yes`）与 `scp -o BatchMode=yes` 传输 tar 包，仅走免密密钥认证（不用密码工具）、无私钥读取、远端无 token 落盘、无 `git push`、无远端 `git config` 写入。
- 远端临时目录保留策略：`已清理`；清理路径校验通过=true，清理命令退出码=0。
- 系统字体文件仅经远端临时 HTTP 在内存/网络中供给测试页，未复制进仓库或提交。
