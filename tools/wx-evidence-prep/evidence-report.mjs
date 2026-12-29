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

export const EVIDENCE_SCHEMA_VERSION = 'wx-evidence-prep/2';

/** 四层证据缺口清单（依据 docs/07 §8.2、§8.3 编写；每项标明当前可达层级与待验层级）。
 *  layer 取值：'L1-mock-verifiable' | 'L3-simulator-needed' | 'L4-real-device-only'。
 *  status 取值：'covered-by-existing-tool'（仅表示该项在 L1/离线层已有工具覆盖，绝不表示 L3/L4 已通过）
 *  | 'pending-simulator-verify' | 'pending-real-device-verify'。
 *  每项 pendingLayers 显式列出仍需实测闭环的证据层（'L3-simulator' / 'L4-real-device'）。 */
export function buildEvidenceGapChecklist() {
  const pendingLayersFor = (layer, status) => {
    if (status === 'covered-by-existing-tool' && layer === 'L1-mock-verifiable') return ['L3-simulator', 'L4-real-device'];
    if (status === 'pending-simulator-verify') return ['L3-simulator', 'L4-real-device'];
    if (status === 'pending-real-device-verify') return ['L4-real-device'];
    return [];
  };
  const raw = [
    {
      id: 'EV-PKG-01',
      topic: '包体 fail 门（主包/总包/分包上限）',
      layer: 'L1-mock-verifiable',
      status: 'covered-by-existing-tool',
      detail: 'L1 静态字节层已由 audit/tools/wx-package-gate（M85/M116/M117，M215 加固）提供 fail 级硬门：主包 ≤4 MiB、总 ≤30 MiB、独立分包 ≤4 MiB（官方硬限）；普通分包官方不限单包大小（audit 自设 3.85 MiB 舒适目标已由 PR #291 移除、4 MiB 普通分包工程预算已由 ADR-029/PR #293 移除，仅受官方 30 MiB 总包硬限约束）；解析 game.json subpackages、按真实路径归属未压缩字节、硬 fail 退出码 1（禁止放宽官方阈值）。Web site 试算结果通过本报告 packageGateTrial 字段如实引用（非微信开发者工具分包产物）；真合集 minigame-1 的静态包门结果通过本报告 realCollectionStaticGate 字段记录（标注来源与层级 L1-static-bytes，不冒充 L3/L4）：L3 模拟器分包加载与 L4 真机/上传后台编译后包体仍待验。',
      refs: ['audit/tools/wx-package-gate/package-gate.mjs', 'audit/tools/wx-package-gate/run-matrix.mjs', 'docs/07:42-73', 'docs/07:460'],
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
      status: 'pending-real-device-verify',
      detail: 'L1/Node 静态层已由 audit/tools/wx-ir-audit（禁用 eval/Function/TextEncoder/TextDecoder 的 JSVM 检查器）提供静态守卫（docs/07:29,90-95,474-478）。但真机 JSVM 缺失全局的最终确认（JSVM 无 TextEncoder/Path2D/Request）与 iOS 15 及以下 Promise 宏任务化时序只能在 L4 真机游戏内日志亲验（docs/07:122-125,461），此前不得标为已覆盖闭环，故如实标 pending-real-device-verify。',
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
  return raw.map((g) => ({ ...g, pendingLayers: pendingLayersFor(g.layer, g.status) }));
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

function normalizePackageGateTrial(input) {
  if (!input) {
    return {
      status: 'not-computed',
      evidenceLayer: 'L1-static-web-site-trial',
      realDeviceVerified: false,
      simulatorVerified: false,
      note: '调用方未提供包体门试算结果（本函数不伪造包体读数）；请通过 check-wx-evidence.mjs 运行获取实测试算字段。',
      games: [],
      extraToolPages: [],
    };
  }
  return {
    status: input.status || 'measured-trial',
    evidenceLayer: input.evidenceLayer || 'L1-static-web-site-trial',
    artifactKind: input.artifactKind || 'Web site directory trial (not a WX DevTools package)',
    realDeviceVerified: false,
    simulatorVerified: false,
    limits: input.limits || null,
    summary: input.summary || null,
    games: Array.isArray(input.games) ? input.games : [],
    extraToolPages: Array.isArray(input.extraToolPages) ? input.extraToolPages : [],
  };
}

/** 真合集静态包门记录（M276）：只记录调用方提供的真微信合集
 *  （minigame-1）静态字节门读数，恒标 evidenceLayer='L1-static-bytes'、
 *  realDeviceVerified/simulatorVerified=false。绝不冒称 L3 模拟器或 L4 真机
 *  通过；未提供输入时返回 status='not-provided'，不伪造任何字节数。 */
export function normalizeRealCollectionStaticGate(input) {
  if (!input) {
    return {
      status: 'not-provided',
      evidenceLayer: 'L1-static-bytes',
      realDeviceVerified: false,
      simulatorVerified: false,
      note: '调用方未提供真合集静态包门结果（如 minigame-1 的 --dir 复测读数）；本函数不伪造字节数。真合集静态门只证 L1-static-bytes 层字节合规，不能冒充 L3 模拟器加载或 L4 真机结论（docs/07 §8.2）。',
      source: null,
      measuredAt: null,
      mainBytes: null,
      totalBytes: null,
      subpackages: [],
      subpackagePassCount: null,
      subpackageFailCount: null,
      pass: null,
    };
  }
  const subs = Array.isArray(input.subpackages) ? input.subpackages : [];
  const sourceText = input.source ? String(input.source) : '';
  const sourceLabel = sourceText ? sourceText.split('（')[0].trim() : '';
  const defaultNote = sourceLabel
    ? `真合集静态包门（${sourceLabel}）按 game.json subpackages 归属的静态未压缩字节门读数；只证 L1-static-bytes 静态合规，不冒充 L3 模拟器分包加载或 L4 真机结论（docs/07 §8.2）。`
    : '真合集静态包门（未记录来源）的静态未压缩字节门读数；只证 L1-static-bytes 静态合规，不冒充 L3 模拟器分包加载或 L4 真机结论（docs/07 §8.2）。';
  return {
    status: input.status || 'measured',
    evidenceLayer: 'L1-static-bytes',
    realDeviceVerified: false,
    simulatorVerified: false,
    note: input.note || defaultNote,
    source: input.source || null,
    measuredAt: input.measuredAt || null,
    mainBytes: typeof input.mainBytes === 'number' ? input.mainBytes : null,
    totalBytes: typeof input.totalBytes === 'number' ? input.totalBytes : null,
    subpackages: subs,
    subpackagePassCount: subs.filter((s) => s && s.pass === true).length,
    subpackageFailCount: subs.filter((s) => s && s.pass === false).length,
    pass: typeof input.pass === 'boolean' ? input.pass : null,
  };
}

/** 组装完整证据检查清单对象（JSON 落盘形态）。全部字段确定性排序（API 名、游戏 id、规则 id）。 */
export function buildEvidenceChecklist({
  enumeration,
  completeness,
  capsuleAudits,
  gamesRootLabel,
  gamesRootSource = null,
  packageGateTrial = null,
  realCollectionStaticGate = null,
  sourceRevision = null,
  generatedAt,
}) {
  const gaps = buildEvidenceGapChecklist();
  const gapSummary = summarizeEvidenceGaps(gaps);
  const sortedCapsuleAudits = [...(capsuleAudits || [])].sort((a, b) => (a.gameId < b.gameId ? -1 : a.gameId > b.gameId ? 1 : 0));
  const pendingGames = sortedCapsuleAudits.filter((a) => a.status !== 'ok').map((a) => a.gameId);
  const candidateGames = sortedCapsuleAudits.filter((a) => a.hasCandidate).map((a) => a.gameId);
  const candidateItems = [];
  for (const a of sortedCapsuleAudits) {
    for (const f of (a.findings || [])) {
      if (f.verdict !== 'candidate-overlap') continue;
      candidateItems.push({
        gameId: a.gameId,
        selector: f.selector,
        sourceFile: f.sourceFile,
        verdict: f.verdict,
        evidenceLayer: 'pending-real-device-verify',
      });
    }
  }

  const normalizedTrial = normalizePackageGateTrial(packageGateTrial);
  const normalizedRealGate = normalizeRealCollectionStaticGate(realCollectionStaticGate);
  const evidenceLayers = {
    'L1-mock': {
      reportTag: '[证据层级: L1-mock]',
      label: 'L1 浏览器 mock（wx-smoke 在桌面 Chrome 跑 mock wx）',
      executed: false,
      verdict: 'not-executed',
      evidenceLayer: 'L1-mock',
      canProve: '小游戏入口在 JS mock 下基本流程可跑（本次未运行，无结论）',
      cannotProve: '不能证明任何微信运行时特性（canvas/Image/FS/GL/WebAssembly 均与真机不同）',
      note: '本工具仅做纯 Node 离线静态扫描与静态字节试算（offlineStaticLayer=offered），未启动浏览器执行 wx-smoke，故 L1-mock 运行时标未执行，绝不冒称通过。',
    },
    'L2-H5-plugin': {
      reportTag: '[证据层级: L2-H5插件]',
      label: 'L2 插件 H5 近似预览（wechat-preview 插件）',
      executed: false,
      verdict: 'not-executed',
      evidenceLayer: 'L2-H5-plugin',
      canProve: '页面结构与初步报错粗筛（本次未运行）',
      cannotProve: '非微信官方 JSVM/WebGL，不能测 JSVM 禁 eval、真机 GL 与行高',
      note: '未运行 L2 插件预览。',
    },
    'L3-simulator': {
      reportTag: '[证据层级: L3-模拟器]',
      label: 'L3 微信开发者工具模拟器（NW.js + JSVM 子上下文）',
      executed: false,
      verdict: 'pending-simulator-verify',
      evidenceLayer: 'L3-simulator',
      canProve: '模拟器下分包加载、JSVM 模块兼容、loadFont 是否执行、初筛截图',
      cannotProve: '模拟器 NW 自带 TextEncoder/Path2D/原生 Promise，GL 驱动 ≠ 真机 GLES，不能替代 L4',
      note: '按任务约束未启动微信开发者工具；L3 全部待验项保持 pending-simulator-verify。',
    },
    'L4-real-device': {
      reportTag: '[证据层级: L4-真机]',
      label: 'L4 真机用户亲验（用户手机微信扫码运行）',
      executed: false,
      verdict: 'pending-real-device-verify',
      evidenceLayer: 'L4-real-device',
      canProve: '该台已验设备+微信版本+基础库组合下用户确认的画面、日志与帧率',
      cannotProve: '单台 Android 真机通过不等于 iOS 通过，真机预览通过不等于提审版通过',
      note: '未开真机；本报告不含任何真机帧率/像素/胶囊 rect 数字，全部 L4 项标 pending-real-device-verify。',
    },
  };

  const unverifiedItems = [];
  for (const g of gaps) {
    if (g.status === 'covered-by-existing-tool') continue;
    unverifiedItems.push({
      kind: 'evidence-gap',
      id: g.id,
      topic: g.topic,
      status: g.status,
      layer: g.layer,
      pendingLayers: [...g.pendingLayers],
    });
  }
  for (const item of candidateItems) {
    unverifiedItems.push({
      kind: 'capsule-candidate',
      id: `${item.gameId}:${item.selector}`,
      gameId: item.gameId,
      selector: item.selector,
      sourceFile: item.sourceFile,
      status: 'pending-real-device-verify',
      pendingLayers: ['L4-real-device'],
      detail: '静态假定避让区候选命中，须真机 wx.getMenuButtonBoundingClientRect() 实测核对',
    });
  }
  if (pendingGames.length > 0) {
    unverifiedItems.push({
      kind: 'capsule-site-pending',
      id: 'CAPSULE-SITE-PENDING',
      status: 'pending-artifact',
      games: [...pendingGames],
      detail: '以下游戏 site/ 目录或 HTML 入口缺失，胶囊静态审计未覆盖：' + pendingGames.join(', '),
    });
  }
  if (normalizedTrial.status !== 'not-computed') {
    const failing = [
      ...((normalizedTrial.summary && normalizedTrial.summary.failingGameIds) || []),
      ...normalizedTrial.extraToolPages.filter((e) => e.status === 'measured' && e.pass === false).map((e) => `${e.gameId}(tool-page)`),
    ];
    const pendingPkg = (normalizedTrial.summary && normalizedTrial.summary.pendingGameIds) || [];
    if (failing.length > 0 || pendingPkg.length > 0) {
      unverifiedItems.push({
        kind: 'package-gate-trial-gaps',
        id: 'PKG-TRIAL-NONPASS',
        status: failing.length > 0 ? 'fail-in-web-trial' : 'pending-artifact',
        failingIds: failing,
        pendingGameIds: pendingPkg,
        detail: `Web site 试算 FAIL=${failing.join(', ') || '无'}；缺产物 pending=${pendingPkg.join(', ') || '无'}（即使 Web 试算 PASS 也不构成 L3/L4 分包通过）`,
      });
    }
  }
  unverifiedItems.push(
    { kind: 'runtime-layer', id: 'UNVERIFIED-L1-MOCK-RUNTIME', status: 'not-executed', pendingLayers: ['L1-mock'], detail: '未运行浏览器 wx-smoke 冒烟（本报告为纯 Node 静态审计）' },
    { kind: 'runtime-layer', id: 'UNVERIFIED-L3-SIMULATOR', status: 'pending-simulator-verify', pendingLayers: ['L3-simulator'], detail: '未启动微信开发者工具模拟器验证分包加载、WXWebAssembly 包路径、wx.loadFont、GL2/强制 GL1' },
    { kind: 'runtime-layer', id: 'UNVERIFIED-L4-REAL-DEVICE', status: 'pending-real-device-verify', pendingLayers: ['L4-real-device'], detail: '未开真机亲验；设备型号/OS/微信版本/基础库矩阵、胶囊 rect、真机 JSVM 全局与像素行高全部待用户亲验' },
  );

  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    mission: 'M128',
    updatedBy: 'M276',
    sourceRevision: sourceRevision || null,
    title: 'WX 胶囊与渲染层证据准备清单（离线准备，不含任何真机数字）',
    evidencePolicy: 'docs/07 §8.2 四层铁律：浏览器 mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；本报告全部结论停留在 L1 静态文件层（非 L1-mock 运行时），L1-mock/L3/L4 运行层均未执行并显式标 pending/not-executed，未验层不得冒称通过。真合集静态包门只证 L1-static-bytes 字节合规，与 9 款 Web site 试算分开记录，禁止冒充 L3/L4 分包通过。',
    generatedAt: generatedAt || null,
    gamesRootLabel: gamesRootLabel || null,
    gamesRootSource: gamesRootSource || null,
    realDeviceVerified: false,
    simulatorVerified: false,
    evidenceLayers,
    packageGateTrial: normalizedTrial,
    realCollectionStaticGate: normalizedRealGate,
    scope: {
      writePaths: ['audit/tools/wx-evidence-prep/**', 'audit/tools/wx-package-gate/**', 'audit/test/wx-evidence-prep/**', 'audit/test/wx-package-gate/**', 'audit/reports/wx-evidence-prep/**', 'audit/reports/wx-package-gate/**'],
      readOnlySources: ['audit/src', 'audit/crates', 'games/<id>/site（只读扫描，不写游戏文件）', 'typora-wt-audit/tools/wx-smoke.mjs（只读核对 mock API 名单）', '真微信合集目录 minigame-1（只读静态字节门复测，不写工程文件）'],
      neverModified: ['games/** 源码', 'audit/src/**', 'package.json', 'docs/**', '已落盘 reports JSON（除非通过正式 CLI 生成，绝不手改数字）'],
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
      evidenceLayer: 'pending-real-device-verify',
      realDeviceVerified: false,
      gameCount: sortedCapsuleAudits.length,
      pendingGameCount: pendingGames.length,
      pendingGames,
      candidateGameCount: candidateGames.length,
      candidateGames,
      candidateItemCount: candidateItems.length,
      candidates: candidateItems,
      realDevicePendingCount: candidateItems.length,
    },
    unverifiedItems,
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
      capsuleCandidateCount: candidateItems.length,
      capsuleCandidateGames: candidateGames.length,
      capsulePendingGames: pendingGames.length,
      evidenceGapItems: gaps.length,
      realDevicePendingItems: gapSummary.realDevicePendingCount,
      simulatorPendingItems: gapSummary.simulatorPendingCount,
      coveredItems: gapSummary.coveredCount,
      unverifiedItems: unverifiedItems.length,
      packageGateTrialFailGames: (normalizedTrial.summary && Array.isArray(normalizedTrial.summary.failingGameIds)) ? normalizedTrial.summary.failingGameIds.length : 0,
    },
  };
}

function mdEscapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** 把清单对象渲染为 Markdown 报告（确定性输出：同样输入同样文本）。 */
export function formatEvidenceChecklistMarkdown(report) {
  const lines = [];
  lines.push('# WX 胶囊与渲染层证据准备清单（M128 离线准备，M276 真合集静态门分开记录）');
  lines.push('');
  lines.push(`> schema: \`${report.schemaVersion}\`；生成时间: \`${report.generatedAt || '（未记录）'}\`；游戏根标记: \`${report.gamesRootLabel || '（未记录）'}\`（来源：${report.gamesRootSource || '未指定'}）`);
  lines.push('>');
  lines.push(`> ${report.evidencePolicy}`);
  lines.push('>');
  lines.push('> 本报告为纯 Node L1 静态文件层离线准备产物：不跑浏览器 wx-smoke、不跑真机、不启微信工具、不含任何真机数字。realDeviceVerified=false、simulatorVerified=false；L1-mock/L2/L3/L4 运行层均未执行，未验层不得冒称通过（docs/07 §8.2）。');
  lines.push('');
  if (report.evidenceLayers) {
    lines.push('## 四层证据矩阵（docs/07 §8.2 汇报标签）');
    lines.push('');
    lines.push('| 层级 | 汇报前缀标签 | 本次是否执行 | 状态 | 证据边界 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const key of ['L1-mock', 'L2-H5-plugin', 'L3-simulator', 'L4-real-device']) {
      const l = report.evidenceLayers[key];
      if (!l) continue;
      lines.push(`| ${key} | ${mdEscapeCell(l.reportTag)} | ${l.executed ? '是' : '否'} | \`${l.verdict}\` | ${mdEscapeCell(l.cannotProve)} |`);
    }
    lines.push('');
  }
  lines.push('## 汇总计数');
  lines.push('');
  lines.push(`- wx API 条目: **${report.counts.apiEntries}**；调用点: **${report.counts.callSites}**；桩完整性缺失: **${report.counts.stubMissingCount}**`);
  lines.push(`- 胶囊候选重叠选择器项: **${report.counts.capsuleCandidateCount}**（${report.capsuleSummary.candidateGames.length} 款游戏）；site 缺失 pending 游戏: **${report.counts.capsulePendingGames}**`);
  lines.push(`- 证据缺口条目: **${report.counts.evidenceGapItems}**；其中 L4 真机待验 **${report.counts.realDevicePendingItems}**、L3 模拟器待验 **${report.counts.simulatorPendingItems}**、L1 静态层已有工具覆盖 **${report.counts.coveredItems ?? report.gapSummary.coveredCount}**（仅离线层覆盖，L3/L4 仍待验）`);
  lines.push('');
  if (report.packageGateTrial) {
    const t = report.packageGateTrial;
    lines.push('## 包体 fail 级包体门试算（引用 wx-package-gate 静态字节判定，非 L3/L4 通过结论）');
    lines.push('');
    lines.push(`- 证据层级: \`${t.evidenceLayer}\`（realDeviceVerified=false，simulatorVerified=false）；状态: \`${t.status}\``);
    lines.push('- 硬门阈值（不可放宽）：主包 ≤ 4 MiB（4,194,304 B）、总包 ≤ 30 MiB（31,457,280 B）、独立分包 ≤ 4 MiB；普通分包官方不限单包大小（ADR-029 已移除 audit 4 MiB 工程预算；仅受总包 30 MiB 硬限约束）。');
    lines.push(`- 口径说明：${t.artifactKind || 'Web site 试算'}。Web 产物无 game.json 时全部文件计入主包——试算 PASS 不代表微信分包真包通过。`);
    if (t.summary) {
      lines.push(`- 9 款游戏试算：measured=${t.summary.measured}，PASS=${t.summary.pass}，FAIL=${t.summary.fail}${t.summary.failingGameIds && t.summary.failingGameIds.length ? `（${t.summary.failingGameIds.join(', ')}）` : ''}；缺产物 pending=${(t.summary.pendingGameIds || []).length}。`);
    }
    const measuredRows = [...(t.extraToolPages || []), ...(t.games || [])].filter((r) => r.status === 'measured');
    if (measuredRows.length > 0) {
      lines.push('');
      lines.push('| 对象 | 范围 | 状态 | 主包字节 | 判定 | 失败原因代码 |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const r of measuredRows) {
        lines.push(`| ${r.gameId} | ${r.scope || 'game'} | ${r.status} | ${r.mainBytes} | **${r.verdict || (r.pass ? 'PASS' : 'FAIL')}** | ${(r.failures && r.failures.map((f) => f.code || f).join(', ')) || '—'} |`);
      }
      for (const r of [...(t.extraToolPages || []), ...(t.games || [])].filter((x) => x.status !== 'measured')) {
        lines.push(`| ${r.gameId} | ${r.scope || 'game'} | ${r.status} | — | — | — |`);
      }
    }
    lines.push('');
  }
  if (report.realCollectionStaticGate) {
    const g = report.realCollectionStaticGate;
    lines.push('## 真合集静态包门（与 9 款 Web 试算分开记录，非 L3/L4 结论）');
    lines.push('');
    lines.push(`- 证据层级: \`${g.evidenceLayer}\`（realDeviceVerified=false，simulatorVerified=false）；状态: \`${g.status}\``);
    lines.push(`- 说明：${g.note}`);
    if (g.status === 'measured') {
      lines.push(`- 来源: ${g.source || '（未记录）'}；实测时间: ${g.measuredAt || '（未记录）'}`);
      lines.push(`- 主包: ${g.mainBytes} B；总包: ${g.totalBytes} B；分包 PASS ${g.subpackagePassCount} / FAIL ${g.subpackageFailCount}（共 ${g.subpackages.length} 个）；整体静态门: **${g.pass ? 'PASS' : 'FAIL'}**（仅 L1-static-bytes）。`);
      if (g.subpackages.length > 0) {
        lines.push('');
        lines.push('| 分包 | 字节 | 判定 |');
        lines.push('| --- | ---: | --- |');
        for (const s of g.subpackages) {
          lines.push(`| ${mdEscapeCell(s.name || s.root || '')} | ${s.bytes} | **${s.pass ? 'PASS' : 'FAIL'}** |`);
        }
      }
    }
    lines.push('');
  }
  lines.push('## 四层证据缺口清单');
  lines.push('');
  lines.push('| 编号 | 主题 | 可达层级 | 状态 | 仍需实测层 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const g of report.evidenceGaps) {
    lines.push(`| ${g.id} | ${mdEscapeCell(g.topic)} | ${g.layer} | ${g.status} | ${(g.pendingLayers || []).join(', ') || '—'} |`);
  }
  lines.push('');
  for (const g of report.evidenceGaps) {
    lines.push(`### ${g.id} · ${g.topic}`);
    lines.push('');
    lines.push(`- 可达层级: \`${g.layer}\`；状态: \`${g.status}\`；仍需实测层: \`${(g.pendingLayers || []).join(', ') || '—'}\``);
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
    const apiName = api.api === 'WXWebAssembly' || api.api === '(dynamic)' ? api.api : `wx.${api.api}`;
    lines.push(`| ${apiName} | ${api.classification} | ${api.inWxSmokeMock ? '是' : '否'} | ${api.mockDivergent ? '是' : '否'} | ${api.guardedCallSites} | ${api.unguardedCallSites} | ${api.evidenceLayer} |`);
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
      const label = m.api === 'WXWebAssembly' || m.api === '(dynamic)' ? m.api : `wx.${m.api}`;
      lines.push(`| ${label} | ${mdEscapeCell(m.reason)} | ${m.evidenceLayer} |`);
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
  if (Array.isArray(report.unverifiedItems) && report.unverifiedItems.length > 0) {
    lines.push('## 未验证项清单（全部如实保留，未在任何层标记通过）');
    lines.push('');
    lines.push('| 编号 | 类别 | 状态 | 待验层级 | 说明 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const u of report.unverifiedItems) {
      const layers = (u.pendingLayers || []).join(', ') || '—';
      const detail = u.detail || u.topic || `${u.gameId || ''} ${u.selector || ''}`.trim();
      lines.push(`| ${mdEscapeCell(u.id)} | ${u.kind} | \`${u.status}\` | ${mdEscapeCell(layers)} | ${mdEscapeCell(detail)} |`);
    }
    lines.push('');
  }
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
