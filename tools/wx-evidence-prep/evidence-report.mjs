// 证据报告生成：四层证据缺口清单 + wx API 面审计 + 胶囊避让静态审计 →
// wx-evidence-checklist.json / .md（落 audit/reports/wx-evidence-prep/）。
//
// 证据分层口径（docs/07 §8.2 铁律）：
// - L1 浏览器 mock：wx-smoke 恒 WebGL2、createCanvas 是浏览器 canvas、
//   createImage 是浏览器 Image、FS 是同步 XHR、无 WXWebAssembly ——
//   只能证入口代码形态，不能证任何微信运行时特性。
// - L2 插件 H5：非官方 JSVM/WebGL，不能测真机 GL/行高。
// - L3 开发者工具模拟器：NW.js ≠ 真机 JSVM（TextEncoder/Path2D/Promise 微任务
//   皆不同）、WebGL2 ≠ 真机 GLES 驱动（UNPACK_SKIP_*、ELEMENT_ARRAY_BUFFER 皆异）。
// - L4 真机用户亲验：wx.getSystemInfoSync 返回形态、胶囊 rect、canvas 2d/WebGL2
//   在 wx JSVM 的差异、字体加载时序等，全部只能 L4 验（pending-real-device-verify）。
// 本离线工具不跑真机、不启动微信工具、不伪造任何真机数字。

import path from 'node:path';

export const EVIDENCE_SCHEMA_VERSION = 'wx-evidence-prep/1';

/** 四层证据缺口清单（依据 docs/07 §8.2、§8.3 编写；每项标明当前可达层级与待验层级）。
 *  layer 可达性取值：'L1-mock-verifiable' | 'L3-simulator-needed' | 'L4-real-device-only'。 */
export function buildEvidenceGapChecklist() {
  return [
    {
      id: 'EV-PKG-01',
      topic: '包体 fail 门（主包/总包/分包上限）',
      layer: 'L1-mock-verifiable',
      status: 'covered-by-existing-tool',
      detail: '已由 audit/tools/wx-package-gate（M85）+ M116 微信 Web site 试算矩阵覆盖：解析 game.json subpackages、按真实路径归属计字节、硬 fail 退出码。本清单只引用其判定，不重复实现。',
      refs: ['audit/tools/wx-package-gate/package-gate.mjs', 'docs/07:42-73'],
    },
    {
      id: 'EV-SYS-01',
      topic: 'wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: 'wx-smoke mock 写死 pixelRatio:1、platform:\'devtools\'，无 safeArea 等字段（docs/07:449）；真机返回形态须 L4 游戏内日志核对：字段存在性、safeArea 四边距、benchmarkLevel、窗口尺寸与渲染倍率口径。不得用 mock 返回值冒充真机系统信息。',
      refs: ['docs/07:449,465'],
    },
    {
      id: 'EV-CAP-01',
      topic: '右上角胶囊占位（wx.getMenuButtonBoundingClientRect）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: '胶囊实际 rect（left/top/width/height）只有真机 wx.getMenuButtonBoundingClientRect() 能给；本工具只做静态候选审计（假定避让区 top≤64/right≤110px，见 capsule-audit），命中的右上角元素全部标 pending-real-device-verify，不下真机重叠结论。避让方案须在 L4 取得胶囊 rect 后回归。',
      refs: ['audit/tools/wx-evidence-prep/capsule-audit.mjs', 'docs/07:452'],
    },
    {
      id: 'EV-CANVAS2D-01',
      topic: 'canvas 2d 在 wx JSVM 的差异（measureText 字体盒字段缺失、getImageData 同步回读、fontVariantNumeric 假 style 无效）',
      layer: 'L3-simulator-needed',
      status: 'pending-simulator-verify',
      detail: 'wx 真机 TextMetrics 可能无 fontBoundingBoxAscent/Descent，ascent 回退 actualBoundingBox 会随文案跳动（docs/07:327-334）；小 canvas getImageData 同步回读 6ms（96×96，docs/07:387-393）；假 style 对象使 fontVariantNumeric 名义有键实际无效（docs/07:341-348）。L3 模拟器 NW 的 canvas 行为与真机 JSVM 原生 2D 有差异（L4 终验）：L3 只能初筛 API 存在性与签名，真机渲染/度量差异须 L4 用户亲验。',
      refs: ['docs/07:312-393,451'],
    },
    {
      id: 'EV-WEBGL2-01',
      topic: 'canvas WebGL2 在 wx JSVM 的可用性矩阵（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能 ≥15/高性能+ ≥14）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: 'wx-smoke mock createCanvas 恒返回真实浏览器 canvas、恒走 WebGL2 且硬门要求 version===2（docs/07:170），完全测不到 WebGL1 退化路径与 iOS 实例化缺陷。真机矩阵（设备×系统×微信版本×基础库×高性能模式）须 L4 逐组合确认 getContext(\'webgl2\') 返回与 gl.getParameter(gl.VERSION)；WebGL1 强制臂须模拟器 __typoraForceWebGL1 + 真机双验。',
      refs: ['docs/07:156-170,188-195'],
    },
    {
      id: 'EV-WASM-01',
      topic: 'WXWebAssembly.instantiate 包路径形态（.wasm/.wasm.br、基础库 ≥2.13/2.14、禁 ?v= 查询串）',
      layer: 'L3-simulator-needed',
      status: 'pending-simulator-verify',
      detail: 'mock 无 WXWebAssembly 全局（走字节 fallback），模拟器探针 realm 与游戏 realm 不一致（docs/07:452），须在 L3 游戏 realm 确认包路径 instantiate 成功，再由 L4 真机确认 .wasm.br 解压与 Global/SIMD 边界。带 ?v= 查询串传给 WXWebAssembly 会因后缀校验抛 only support file type（docs/07:138-145）。',
      refs: ['docs/07:30,138-150,452'],
    },
    {
      id: 'EV-FONT-01',
      topic: '字体加载时序（wx.loadFont 同步返回 family/null、document.fonts 假壳、fontEpoch 失效）',
      layer: 'L3-simulator-needed',
      status: 'pending-simulator-verify',
      detail: 'wx.loadFont 官方只支持本地/代码包路径、失败返回 null（docs/07:31）；typora 全仓 0 调用且 document.fonts 是写死假壳（check 恒 true、ready 恒已 resolved，晚加载收不到通知）（docs/07:287-295）。L3 可验 loadFont 是否执行与 family 返回形态；晚到字体失效传播与渲染字体一致性须 L4 像素特征验。远程字体须先 downloadFile 判 statusCode===200 再 loadFont（docs/07:36）。',
      refs: ['docs/07:31,287-310'],
    },
    {
      id: 'EV-TEXT-01',
      topic: '文本度量（wx.getTextLineHeight 同步签名、逐前缀 measureText O(L²)、行高差 6px）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: 'wx.getTextLineHeight 不支持 Promise、fontWeight 仅 normal/bold、无 letterSpacing 等参数（docs/07:316-323），只宜低频校准；真机单次耗时官方未给指标，须 L4 实测（docs/07:465）。离线字体表 advance/行高表须与 Chrome DOM 对拍（盒 ≤0.5px 为 IR 目标），CJK 回退 40px 下 6px 行高差（46 vs 52）为历史基线（docs/07:398-408）。',
      refs: ['docs/07:316-408'],
    },
    {
      id: 'EV-JSVM-01',
      topic: 'JSVM 运行时限制（禁 eval/new Function、缺 TextEncoder/Path2D、Promise iOS15≤ 宏任务化）',
      layer: 'L4-real-device-only',
      status: 'covered-by-existing-tool',
      detail: '静态守卫已由 audit/tools/wx-ir-audit（禁用 eval/Function/TextEncoder/TextDecoder 的 JSVM 检查器）+ test/ir-loader 无 TextEncoder 模拟覆盖（docs/07:29,90-95,474-478）。真机 JSVM 缺失全局的最终确认（JSVM 无 TextEncoder/Path2D/Request）须 L4 游戏日志逐个验（docs/07:122-125）；Promise 时序依赖在 iOS 15 及以下真机仍待验。',
      refs: ['audit/tools/wx-ir-audit/check-wx-sources.mjs', 'docs/07:29,122-125,461'],
    },
    {
      id: 'EV-IMG-01',
      topic: '图片链路（wx.createImage 分包路径 RET_NOT_EXISTS、SVG 须 base64、WebP 禁用、解码晚到）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: 'mock 的 new Image() 支持任意相对路径（docs/07:255），测不出真机 RET_NOT_EXISTS 与 URL 编码 SVG 被当路径；所有进入 createImage 的 src 必须统一过 resolveLocalImageSrc（修 platform/wx.js:242 旁路，docs/07:258-260）。模拟器测不出 UNPACK_SKIP_* 真机忽略（docs/07:451）。图片晚到局部槽更新须 L4 验（docs/07:266-281）。',
      refs: ['docs/07:252-281'],
    },
    {
      id: 'EV-GLSTATE-01',
      topic: '共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER 不可信 null、WebGL1 顶点属性快照）',
      layer: 'L4-real-device-only',
      status: 'pending-real-device-verify',
      detail: '真机 getParameter 对 GL 对象返回 null 不可信、把 null 写回会毁 three 图标 VAO（docs/07:211-213）；WebGL1 无 VAO 时 saveGlState/restoreGlState 未快照顶点属性状态（docs/07:214-222）。模拟器读回非空测不出，须 L4 GL1 强制臂像素对拍（three 区域与单独 three 一致、图标采样点非背景）。',
      refs: ['docs/07:204-222,463'],
    },
    {
      id: 'EV-H5-01',
      topic: '插件 H5 近似预览的定位（L2 上界）',
      layer: 'L1-mock-verifiable',
      status: 'covered-by-existing-tool',
      detail: 'L2（wechat-preview 插件 H5）只能粗看页面结构与初步报错，不是微信官方 JSVM/WebGL 运行时（docs/07:450）。本离线清单不把任何 L2 静态结论升级为 L3/L4 结论；L2 证据仅作结构初筛标签。',
      refs: ['docs/07:450'],
    },
  ];
}

/** 汇总四层缺口的阻塞项视图：L3 待验项、L4 待验项、已被现有工具覆盖项。 */
export function summarizeEvidenceGaps(gaps) {
  const realDevicePending = gaps.filter((g) => g.status === 'pending-real-device-verify');
  const simulatorPending = gaps.filter((g) => g.status === 'pending-simulator-verify');
  const covered = gaps.filter((g) => g.status === 'covered-by-existing-tool');
  return {
    total: gaps.length,
    realDevicePendingCount: realDevicePending.length,
    simulatorPendingCount: simulatorPending.length,
    coveredCount: covered.length,
    realDevicePending: realDevicePending.map((g) => g.id),
    simulatorPending: simulatorPending.map((g) => g.id),
    covered: covered.map((g) => g.id),
  };
}

/** 组装完整证据检查清单对象（JSON 落盘形态）。全部字段确定性排序（API 名、游戏 id、规则 id）。 */
export function buildEvidenceChecklist({ enumeration, completeness, capsuleAudits, gamesRootLabel, generatedAt }) {
  const gaps = buildEvidenceGapChecklist();
  const gapSummary = summarizeEvidenceGaps(gaps);
  const sortedCapsuleAudits = [...(capsuleAudits || [])].sort((a, b) => (a.gameId < b.gameId ? -1 : a.gameId > b.gameId ? 1 : 0));
  const pendingGames = sortedCapsuleAudits.filter((a) => a.status !== 'ok').map((a) => a.gameId);
  const candidateGames = sortedCapsuleAudits.filter((a) => a.hasCandidate).map((a) => a.gameId);

  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    mission: 'M128',
    title: 'WX 胶囊与渲染层证据准备清单（离线准备，不含任何真机数字）',
    evidencePolicy: 'docs/07 §8.2 四层铁律：浏览器 mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；本报告全部结论停留在 L1 静态层，L3/L4 项一律标 pending，未验层不得冒称通过。',
    generatedAt: generatedAt || null,
    gamesRootLabel: gamesRootLabel || null,
    scope: {
      writePaths: ['audit/tools/wx-evidence-prep/**', 'audit/test/wx-evidence-prep/**', 'audit/reports/wx-evidence-prep/**'],
      readOnlySources: ['audit/src', 'audit/crates', 'games/<id>/site（经 AUDIT_GAMES_ROOT 只读）', 'typora-wt-audit/tools/wx-smoke.mjs（只读抄录 mock API 名单）'],
      neverModified: ['games/** 源码', 'audit/tools/wx-package-gate/**（只读 import 其判定口径）', 'src/**', 'package.json', 'docs/**'],
    },
    evidenceGaps: gaps,
    gapSummary,
    wxApiAudit: {
      scannedFileCount: enumeration.scannedFileCount,
      scannedFiles: enumeration.scannedFiles,
      missingRoots: enumeration.missingRoots,
      apiCount: enumeration.apiCount,
      callSiteCount: enumeration.callSiteCount,
      dynamicAccessSiteCount: enumeration.dynamicAccessSiteCount,
      dynamicAccessSites: enumeration.dynamicAccessSites,
      apis: enumeration.apis,
      stubDefinitions: enumeration.stubDefinitions,
      stubAssignmentCount: enumeration.stubAssignmentCount,
      stubbedApiNames: enumeration.stubbedApiNames,
    },
    stubCompleteness: completeness,
    capsuleAudits: sortedCapsuleAudits,
    capsuleSummary: {
      gameCount: sortedCapsuleAudits.length,
      pendingGameCount: pendingGames.length,
      pendingGames,
      candidateGameCount: candidateGames.length,
      candidateGames,
      realDevicePendingCount: sortedCapsuleAudits.reduce((sum, a) => sum + (a.candidateCount || 0), 0),
    },
    blockers: [
      {
        id: 'BLK-WXSTUB-01',
        topic: 'audit 自有 wx global shim 为空（桩完整性审计缺口）',
        detail: completeness.hasAnyStubAssignment
          ? 'audit 内存在赋值式 wx stub 定义，明细见 stubDefinitions；但 stub 的真机行为等价性仍须 L3/L4 验证。'
          : 'audit/src 与 audit/crates 内不存在 globalThis.wx/window.wx 赋值式 stub（仅 harness 域探针有 WXWebAssembly 的 typeof 守卫引用）；wx.* 调用面若将来接入运行时，须先按 docs/07 §9.4 补 audit 自有 wx-env shim（含 getSystemInfoSync 字段形态、createCanvas 上屏语义、getMenuButtonBoundingClientRect），再进 L3/L4。',
        evidenceLayer: 'L1-mock-covers-call-shape-only',
      },
      {
        id: 'BLK-RENDER-01',
        topic: '渲染层真机差异不可离线判定',
        detail: 'canvas 2d 字体盒、WebGL1 退化、UNPACK_SKIP_*、ELEMENT_ARRAY_BUFFER null 回写、胶囊实际 rect、字体加载时序——全部是 L3/L4 事项（见 evidenceGaps 中 pending 项）。本报告不含任何真机帧率/耗时/像素数字。',
        evidenceLayer: 'pending-real-device-verify',
      },
    ],
    counts: {
      apiEntries: enumeration.apiCount,
      callSites: enumeration.callSiteCount,
      stubMissingCount: completeness.missingCount,
      capsuleCandidateCount: sortedCapsuleAudits.reduce((sum, a) => sum + (a.candidateCount || 0), 0),
      capsulePendingGames: pendingGames.length,
      evidenceGapItems: gaps.length,
      realDevicePendingItems: gapSummary.realDevicePendingCount,
      simulatorPendingItems: gapSummary.simulatorPendingCount,
    },
  };
}

function mdEscapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** 把清单对象渲染为 Markdown 报告（确定性输出：同样输入同样文本）。 */
export function formatEvidenceChecklistMarkdown(report) {
  const lines = [];
  lines.push('# WX 胶囊与渲染层证据准备清单（M128 离线准备）');
  lines.push('');
  lines.push(`> schema: \`${report.schemaVersion}\`；生成时间: \`${report.generatedAt || '（未记录）'}\`；游戏根标记: \`${report.gamesRootLabel || '（未记录）'}\``);
  lines.push('>');
  lines.push(`> ${report.evidencePolicy}`);
  lines.push('>');
  lines.push('> 本报告为 L1 静态层离线准备产物：不跑真机、不启微信工具、不含任何真机数字。L3/L4 待验项全部显式标注，未验层不得冒称通过（docs/07 §8.2）。');
  lines.push('');
  lines.push('## 汇总计数');
  lines.push('');
  lines.push(`- wx API 条目: **${report.counts.apiEntries}**；调用点: **${report.counts.callSites}**；桩完整性缺失: **${report.counts.stubMissingCount}**`);
  lines.push(`- 胶囊候选重叠: **${report.counts.capsuleCandidateCount}**（${report.capsuleSummary.candidateGames.length} 款游戏）；site 缺失 pending 游戏: **${report.counts.capsulePendingGames}**`);
  lines.push(`- 证据缺口条目: **${report.counts.evidenceGapItems}**；其中 L4 真机待验 **${report.counts.realDevicePendingItems}**、L3 模拟器待验 **${report.counts.simulatorPendingItems}**`);
  lines.push('');
  lines.push('## 四层证据缺口清单');
  lines.push('');
  lines.push('| 编号 | 主题 | 可达层级 | 状态 |');
  lines.push('| --- | --- | --- | --- |');
  for (const g of report.evidenceGaps) {
    lines.push(`| ${g.id} | ${mdEscapeCell(g.topic)} | ${g.layer} | ${g.status} |`);
  }
  lines.push('');
  for (const g of report.evidenceGaps) {
    lines.push(`### ${g.id} · ${g.topic}`);
    lines.push('');
    lines.push(`- 可达层级: \`${g.layer}\`；状态: \`${g.status}\``);
    lines.push(`- 说明: ${g.detail}`);
    lines.push(`- 依据: ${g.refs.map((r) => `\`${r}\``).join('、')}`);
    lines.push('');
  }
  lines.push('## wx API 面枚举（audit/src + audit/crates 静态扫描）');
  lines.push('');
  lines.push(`- 扫描文件: ${report.wxApiAudit.scannedFileCount}；API 条目: ${report.wxApiAudit.apiCount}；调用点: ${report.wxApiAudit.callSiteCount}`);
  lines.push(`- 动态访问留痕: ${report.wxApiAudit.dynamicAccessSiteCount ?? report.stubCompleteness.dynamicAccessSiteCount ?? 0} 处（wx['拼接/变量']、globalThis['wx']、别名括号等静态不可精确枚举形态只显式留痕，不冒称已审计全貌）`);
  lines.push(`- stub 赋值定义数: ${report.wxApiAudit.stubAssignmentCount}；已真 stub 的 API: ${report.wxApiAudit.stubbedApiNames.join(', ') || '（无）'}`);
  lines.push('');
  lines.push('| API | 分类 | mock 有 | mock 发散 | 守卫调用 | 裸调用 | 证据层级 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const api of report.wxApiAudit.apis) {
    lines.push(`| wx.${api.api} | ${api.classification} | ${api.inWxSmokeMock ? '是' : '否'} | ${api.mockDivergent ? '是' : '否'} | ${api.guardedCallSites} | ${api.unguardedCallSites} | ${api.evidenceLayer} |`);
  }
  lines.push('');
  if (report.wxApiAudit.apis.length === 0) {
    lines.push('（未枚举到 wx.* 调用点：audit 自有代码当前零 wx.* 调用，缺口见上方桩完整性审计与阻塞项 BLK-WXSTUB-01。）');
    lines.push('');
  }
  lines.push('## wx 桩完整性审计');
  lines.push('');
  lines.push(`- 已真 stub: ${report.stubCompleteness.stubbedApis.join(', ') || '（无）'}`);
  lines.push(`- 仅守卫引用（环境探测桩形态）: ${report.stubCompleteness.guardedRefApis.join(', ') || '（无）'}`);
  lines.push(`- 仅 wx-smoke mock 有: ${report.stubCompleteness.mockOnlyApis.join(', ') || '（无）'}`);
  lines.push(`- 完全未 stub: ${report.stubCompleteness.unstubbedApis.join(', ') || '（无）'}`);
  lines.push(`- audit 内 stub 赋值存在: ${report.stubCompleteness.hasAnyStubAssignment ? '是' : '否'}`);
  lines.push(`- 说明: ${report.stubCompleteness.note}`);
  lines.push('');
  if (report.stubCompleteness.missing.length > 0) {
    lines.push('| API | 缺失原因 | 证据层级 |');
    lines.push('| --- | --- | --- |');
    for (const m of report.stubCompleteness.missing) {
      lines.push(`| wx.${m.api} | ${mdEscapeCell(m.reason)} | ${m.evidenceLayer} |`);
    }
    lines.push('');
  }
  lines.push('## 胶囊避让静态审计（9 款游戏 site 入口，全部 pending-real-device-verify）');
  lines.push('');
  lines.push(`- 假定避让区: top≤${report.capsuleAudits[0]?.assumedAvoidance?.topMaxPx ?? 64}px、right≤${report.capsuleAudits[0]?.assumedAvoidance?.rightMaxPx ?? 110}px（经验假定，真机以 wx.getMenuButtonBoundingClientRect() 实测为准）`);
  lines.push('');
  lines.push('| 游戏 | 状态 | HTML | CSS | 候选数 | 候选选择器 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const audit of report.capsuleAudits) {
    const candidates = audit.findings.filter((f) => f.verdict === 'candidate-overlap');
    const selectors = candidates.map((f) => f.selector).join(', ') || '—';
    const detail = audit.status !== 'ok' ? mdEscapeCell(audit.reason || '') : selectors;
    lines.push(`| ${audit.gameId} | ${audit.status} | ${audit.htmlFiles.join(', ') || '—'} | ${audit.cssFiles.join(', ') || '—'} | ${audit.candidateCount} | ${mdEscapeCell(detail)} |`);
  }
  lines.push('');
  for (const audit of report.capsuleAudits) {
    if (audit.findings.length === 0) continue;
    lines.push(`### ${audit.gameId} 命中明细`);
    lines.push('');
    for (const f of audit.findings) {
      lines.push(`- \`${f.selector}\`（${f.sourceFile}）判定 \`${f.verdict}\`，证据层级 \`${f.evidenceLayer}\`：${f.basis}`);
    }
    lines.push('');
  }
  lines.push('## 阻塞项');
  lines.push('');
  for (const b of report.blockers) {
    lines.push(`- **${b.id}**（${b.topic}，层级 \`${b.evidenceLayer}\`）：${b.detail}`);
  }
  lines.push('');
  lines.push('## 范围与纪律');
  lines.push('');
  lines.push(`- 只写: ${report.scope.writePaths.map((p) => `\`${p}\``).join('、')}`);
  lines.push(`- 只读源: ${report.scope.readOnlySources.map((p) => `\`${p}\``).join('、')}`);
  lines.push(`- 永不修改: ${report.scope.neverModified.map((p) => `\`${p}\``).join('、')}`);
  lines.push('- 本报告由工具生成，禁止手改 JSON/MD 中的数字；重跑命令见 CLI 用法。');
  lines.push('');
  return lines.join('\n');
}

/** 把游戏 site 目录解析为报告里的可读路径标签（相对 audit/worktree 根或绝对游戏根）。
 *  避免在报告里写入机器绝对路径导致跨机不可比：优先用相对 workspace 的 posix 路径，
 *  找不到相对关系时用目录基名。 */
export function describeGamesRootLabel(gamesRootAbs, auditRootAbs) {
  if (!gamesRootAbs) return null;
  const relToAuditParent = path.relative(path.dirname(auditRootAbs), gamesRootAbs).replace(/\\/g, '/');
  if (relToAuditParent && !relToAuditParent.startsWith('..')) return relToAuditParent;
  return path.basename(gamesRootAbs);
}
