# M1 批 A WebGL2 原型实测报告（batch prototype）

- 生成时间：`2026-12-26T06:15:56.684Z`
- 证据性质：本文件是**原型实测**记录（单夹具 390×844，Chrome headless，DPR=1/2），不是完整 M1 门验收，不宣称游戏接入等价。
- 环境：Node `v24.15.0` / win32 x64；Chrome `159.0.8154.113`（executable=`C:/Program Files/Google/Chrome/Application/chrome.exe`）；GPU 报告 `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`（vendor `Google Inc. (AMD)`）。
- 依赖解析（只读 typora-wt-audit/node_modules，未 npm install）：playwright 1.65.2 / pngjs 7.0.0 / pixelmatch 5.3.0（root=`D:\Projects2027\lowpoly-game\typora-wt-audit`）。
- 浏览器槽位纪律：主仓 `.team/chrome.lock` 等待后不存在；自建槽锁 `slot-audit-batchproto-28400.lock` 已在 finally 以 rename 释放（lockExistsAfterRelease=false）；chrome.exe 进程数 before=0 / afterClose=0。
- 网络：仅 `node:http` 本地 127.0.0.1 静态服务；页面外部请求拦截计数 externalRequests=0，pageErrors=0，failedRequests=0。

## 1. 原型实现摘要（【原型实测】）

- 场景：390×844 深色面板（圆角渐变+描边）、3 张 card（common/rare/epic 渐变底+描边+选中态 halo/indicator）、pill/badge、进度条（f32 progress→宽度）、嵌套圆角 overflow 裁剪容器（外层 clipSetId=1，内层链=2，2 个 clip shape intern 成 2 个 clipSetId）。共 **32** 个固定实例槽 + **2** 个 stencil 模板实例。
- 实例布局：VecInstance stride **208 B**，声明 **13 个 vec4 实例 attribute + a_pos**（合计 14 个 attribute，layout 0..13；运行时 active attributes=11，MAX_VERTEX_ATTRIBS=16，MAX_VARYING_VECTORS=30）。未在原型中实际使用的 a_aux0/1/2 三个预留 vec4 被驱动优化掉属于预期。
- 参数数据纹理：**32×8 RGBA32F**（每行 128 f32），装载期 `texImage2D` 一次（init texImage2D=1），运行期 texSubImage2D=0 次；8 个渐变行（含 4-stop epic 卡与 3-stop 面板/卡，方向 90°/180°），片元用 `texelFetch` 读 stops 与几何，实例只带 paramRow。
- 固定槽 + 顺序 IB：槽位数组在装载期一次性写入平面实例缓冲（bufferData 全量 7072 B）；之后每帧仅对脏 vec4 字段区间做 `bufferSubData`。order 按 clipSetId 邻接分组得 3 段 run（clip=0:26 / clip=1:3 / clip=2:3）。

| 指标（每帧） | DPR=1 | DPR=2 | 说明 |
|---|---:|---:|---|
| GL draw calls 合计（不含 present） | **6** | **6** | 数据 draw 3（3 runs）+ clip stencil 模板 draw 3；目标 ≤10 |
| `drawArraysInstanced` / 其他三类 draw | 6 / 0 | 6 / 0 | drawArrays/drawElements/drawElementsInstanced 均为 0 |
| `useProgram` | 1 | 1 | 帧边界重置状态缓存后首 run 绑定 1 次（非每 draw） |
| `bindFramebuffer` / uniform 调用 | 0 / 0 | 0 / 0 | 默认帧缓冲；uniform 仅 init 3 次（u_canvas/u_paramTex/u_scale=dpr），每帧 0 |
| 帧边界 `bufferSubData`（稳态，无脏） | 0 次 / 0 B | 0 次 / 0 B | 无字段变化时不上传 |
| 单帧更新（选中卡 1→2 + progress 0.62→0.78） | **7 次 / 112 B** | **7 次 / 112 B** | 7 个 16B vec4 脏字段合并后 7 个区间；整个实例缓冲 34×208B=7072 B |
| clip 模板 draw / clipSet 切换 / 复用命中 | 3 / 2 / 0 | 3 / 2 / 0 | 外层 1 shape + 内层 2 shapes；同 clipSetId 相邻实例只画 1 次模板 |
| 同槽更新 K=200 均摊 JS 耗时 | **0.1185 ms**（write 0.0565 ms + submit 0.0620 ms） | 0.1315 ms（write 0.0615 ms + submit 0.0700 ms） | 含 instrumentation 计数包装与每次 2 次 performance.now；均摊 bufferSubData 7 次 / 112 B / draw 6；状态往返恢复=true |

单帧更新的 7 个 `bufferSubData` 区间（DPR=1，packed 缓冲字节偏移/长度）：

```text
byteOffset=1712 byteLength=16
byteOffset=2128 byteLength=16
byteOffset=2336 byteLength=16
byteOffset=2544 byteLength=16
byteOffset=2960 byteLength=16
byteOffset=3168 byteLength=16
byteOffset=4992 byteLength=16
```

字段级变化（`applyUpdate` 返回）：card1.halo(1 block), card1.border(1 block), card1.indicator(1 block), card2.halo(1 block), card2.border(1 block), card2.indicator(1 block), progress.fill(1 block)。

DPR 与画布：DPR=1 canvas `390×844`，DPR=2 canvas `780×1688`（backing store 物理像素 = CSS×DPR；viewport 每帧设为 `canvas.width × canvas.height`）；context 属性 `antialias=true`、`samples=4`、`stencilBits=8`、`depthBits=0`、`preserveDrawingBuffer=true`；DPR 校验 DPR1=true / DPR2=true。

## 2. 与 DOM/CSS 参照页的像素差（【原型实测】，参照=同页 Chrome 渲染 fixture.html）

差异定义：逐像素取 RGB 三通道最大绝对差（0–255）；`paintDiffRatio` = maxDelta>4 的像素占比；`diffAny` = maxDelta>0；blobs = maxDelta>4 掩码的 4 连通块。diff PNG 由 pixelmatch（threshold=0.1，includeAA=true）生成。

| 状态 | DPR | 尺寸 | diffAny (占比) | >4 像素占比 | maxDelta | mean maxΔ | blobs 数 / 最大块 | pixelmatch 计数 |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| base | 1 | 390×844 | 59772 (18.1590%) | **0.0185%**（61 px） | **186** | 0.1914 | 21 / 17 px | 26 |
| updated | 1 | 390×844 | 59772 (18.1590%) | **0.0185%**（61 px） | **186** | 0.1914 | 21 / 17 px | 26 |
| base | 2 | 780×1688 | 235665 (17.8990%) | **0.0066%**（87 px） | **166** | 0.1835 | 5 / 35 px | 53 |
| updated | 2 | 780×1688 | 235512 (17.8873%) | **0.0066%**（87 px） | **166** | 0.1834 | 5 / 35 px | 53 |

最大连通块位置（DPR=1，base；坐标为物理像素）：

```text
size=17px bbox=[201,418..205,430]
size=9px bbox=[132,523..138,525]
size=8px bbox=[30,578..36,579]
size=5px bbox=[198,415..200,417]
size=2px bbox=[175,282..175,283]
```

最大连通块位置（DPR=2，base）：

```text
size=35px bbox=[393,828..408,847]
size=17px bbox=[409,848..411,862]
size=17px bbox=[60,1157..74,1159]
size=11px bbox=[264,1047..271,1050]
size=7px bbox=[272,1051..278,1051]
```

分区归因（CSS 像素矩形，按 DPR 缩放为物理像素；取 base 状态）：

| 区域 | CSS rect | DPR=1 diffAny / >4 / maxΔ / meanΔ | DPR=2 diffAny / >4 / maxΔ / meanΔ |
|---|---|---|---|
| panelInterior | [24,24,342,96] | 15680 / 0 / 3 / 0.4786 | 61860 / 0 / 2 / 0.4710 |
| card0Interior | [22,156,96,136] | 7248 / 0 / 1 / 0.5551 | 27792 / 0 / 1 / 0.5322 |
| card1Interior | [147,156,96,136] | 7013 / 8 / 6 / 0.5402 | 27524 / 0 / 4 / 0.5277 |
| card2Interior | [272,156,96,136] | 7008 / 0 / 1 / 0.5368 | 28272 / 0 / 1 / 0.5414 |
| pillBInterior | [176,324,84,22] | 788 / 12 / 5 / 0.4524 | 3217 / 0 / 3 / 0.4389 |
| clipContainers | [16,410,190,170] | 13770 / 41 / 186 / 0.5187 | 55616 / 87 / 166 / 0.4755 |
| backgroundBelow600 | [0,600,390,244] | 0 / 0 / 0 / 0.0000 | 0 / 0 / 0 / 0.0000 |

差异归因（按实测掩码、分区统计与 bbox 核对）：

- **背景区完全一致**：`backgroundBelow600` 两 DPR 均 diffAny=0/0、maxΔ=0/0（clearColor 8-bit 值与 CSS 背景逐像素相等）。
- **渐变内部仅 8-bit 取整差**：`card0Interior`/`card2Interior` 的 >4 像素为 0/0（DPR1）、0/0（DPR2），maxΔ=1/1（DPR1）与 1/1（DPR2）；渐变内部大量像素只差 1 灰阶（f32 线性插值 vs Chrome 8-bit 舍入），这解释了 `diffAny` 约 18–19% 的占比。`panelInterior` maxΔ=3/2 来自落入该矩形的面板圆角弧像素，渐变底色本身同为 ≤1 级差；`card1Interior`(`maxΔ=6/4`, >4=8/0) 与 `pillBInterior`(`maxΔ=5/3`, >4=12/0) 的少量 >4 像素来自选中卡/胶囊的描边弧线与 indicator，非渐变采样。
- **圆角/描边弧 AA 小残差**：裁剪区外 >4 像素在 DPR1 仅 20 个（maxΔ≤6），在 DPR2 为 0 个（maxΔ≤4）；来源是原型 `clamp(0.5-d)` 解析 SDF 覆盖与 Skia 解析 AA 在弧边/环边界的覆盖差（同一台机器同一 Chrome 渲染参照页）。
- **大差值集中在裁剪边界（硬件 stencil 机制差）**：`clipContainers` 区域 >4 像素为 41（DPR1，maxΔ=186）与 87（DPR2，maxΔ=166），与全图 >4 像素 61（DPR1）/87（DPR2）及上方 blob bbox（outer 右上圆角、outer 底部左下圆角、inner 底部圆角、inner 右缘与 outer 右缘交界）一致。模板写入 stencil 的判定是片元 `a>0`（像素中心在形状内 0.5px 内即整像素写 1，不随 MSAA 样本覆盖变化），裁剪边界因此是 1-bit 硬切；Chrome 对 rounded overflow clip 使用解析覆盖 AA，边界处半覆盖像素产生 1 个物理像素的色差。这是硬件 stencil 裁剪的固有残差，M1 需如实披露（并应以同引擎旧管线为靶 A 验证模板语义等价，以 Chrome 为靶 B 报告该残差）。
- **DPR 缩放核对**：DPR2 若沿用逻辑 px 带宽会在每个整数直边出现 0.25/0.75 覆盖带（开发中初版实测 >4 占比 1.85%）；最终实现以 `u_scale=devicePixelRatio` 将 SDF 换到设备像素，DPR2 >4 占比 0.0066%，且裁剪区外无 >4 像素。
- **DOM 参照页与原型均由同一台机器 Chrome 渲染**，夹具无文本元素，不存在字形/字体差异项；该对比不是原版游戏 golden，仅作原型画质自检。

## 3. 原型自检与规格对齐要点

- `primMode` 0/1/2（填充/单色环/线性渐变）均已实现并使用；基线 `fill` 直边 `step` 与 `ring` 直边 `clamp(0.5-d)` 分别照抄自 `FRAGMENT` 与 `INSET_FRAGMENT`，未合并成同一圆角 AA 规则；真圆（pillA.dot 12×12 r=6、clip.inner.circle 26×26 r=13）使用 `round+ceil+直径回拉` 吸附。
- DPR 缩放：实例字段保持逻辑 CSS px（02 §5.1）；顶点阶段用 `u_scale=devicePixelRatio` 把 SDF/圆角/内缩/hole 偏移换算成**设备像素**再进片元 `clamp(0.5-d)`，使覆盖带宽为 1 物理像素（DPR=1 与 DPR=2 均与 Chrome 设备像素 AA 对齐；若沿用逻辑 px 带宽，DPR2 所有直边会出现 0.25/0.75 覆盖带——本次实现已规避）；渐变投影前再除回逻辑 px 与参数行 stop 像素对齐。
- 渐变参数：参数纹理行为 32 texels×RGBA32F（128 f32/行），`rowKind=0x01`，槽位布局按 03 §3.4（box/dir/len/originOffset/repeat/stopCount + 8 stop×[r,g,b,a,pos]）；epic 卡 4 stops 已实际采样；装载后 0 次参数重传。
- `batchKey`：三元组 `(w0,w1,w2)` 整数位打包（03 §2.3），原型仅 `clipSetId` 非 0；相邻同 `batchKey` 合并，屏障不跨界（单测覆盖 A A B A → 3 runs 与 barrier 分隔）。
- `clipSetId` 数值 intern：按 clip 链几何值 `(flags,rect,world,radii)` 规范化为 f32 键，经 `(parentClipSetId, shapeKey)` 两级 memo 生成 ID；同值不同数组引用同 ID（单测），当前场景 intern 结果 `none=0 / outer=1 / inner=2`，2 个 shape 模板复用。
- 状态缓存：帧内 6 次 draw 只调用 1 次 `useProgram`；`uniformCalls` 每帧 0（仅 init 上传 3 个 uniform：u_canvas/u_paramTex/u_scale）；无 FBO 切换；`readPixels`/`finish` 均为 0。

## 4. 与里程碑门的关系与未验证项（证据分层）

- 【原型实测】本夹具稳态 **GL draw calls = 6/帧**（3 个数据 run + 3 个 clip 模板 draw），满足本次原型自定目标“不含 present ≤10”；单帧 selectedCard+progress 更新触发 **7 次 `bufferSubData` / 112 B**（整缓冲 7072 B），同槽 K=200 更新均摊 JS 耗时见上表；DPR1/DPR2 画布 backing 尺寸与 `devicePixelRatio` 校验通过。
- 【原型实测】与同页 Chrome DOM/CSS 参照的像素差见 §2；残差集中在圆角 AA 与 stencil 裁剪边界，数值未做修饰。
- 【未验证】完整 M1 硬门（对战无实时 backdrop ≤40 / 2 实时 backdrop ≤120 / 卡组滚动预烘 ≤45 / 实时 ≤100 draw、滚动 `drawMs` 均值 ≤2.2ms/≤1.0ms、冷挂载峰值 `frameMs` ≤20ms、L1 `kernel_step=0`/`measureText=0` 等）需要在真实游戏模板与正式干净锁窗中验证；本原型不接入 `mountIR`/游戏源码，不构成 M1 达标证据。
- 【未验证】真实 GPU 硬件 vs SwiftShader 差异：本机 GPU 信息见文首；未在多种 GPU/驱动与微信真机（WebGL1/B1cpu 展开、无 MSAA、RGBA8 f32 位重建）上重复；`devicePixelRatio` 仅通过 Playwright `deviceScaleFactor` 模拟。
- 【未验证】批 A 的其余形态：primMode 3（虚线环/路径弧长）、四边异色拆子实例、transform 非轴对齐矩阵（字段布局已留位并写入恒等矩阵，未在夹具启用）、纹理/字形批 B、clip-path 形状、离屏 pass 岛/backdrop/filter。本报告只覆盖最小可行集。
- 【估算/推断】单次更新 JS 耗时（均摊）包含 instrumentation 包装与计时调用开销，且是 headless 桌面 Chrome 的提交侧 CPU 耗时，不含 GPU 光栅/合成时间，不代表真机端到端时延。
- 基线对照说明：本原型着色器公式对照只读基线 `typora-wt-audit`（commit c8b2f04，`src/gl/renderer.js` 着色器常量与 `fill`/`insetFill` 吸附规则）；未改动基线任何文件，也未运行基线浏览器测试。

## 5. 复现命令

```bash
cd audit
node tools/m1/run-batch-prototype.mjs
npm test
```

产物：`audit/reports/m1/batch-prototype/dpr1/{fixture,prototype,diff,fixture-updated,prototype-updated,diff-updated}.png`、`dpr2/` 同名 6 张、`audit/reports/m1/batch-prototype.json` 与本文件。

