function fmtNum(v, digits = 6) {
  if (v === null || v === undefined) return 'null';
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '.0');
}

function fmtPass(b) {
  if (b === true) return 'PASS';
  if (b === false) return '**未达标 FAIL**';
  return 'n/a';
}

function fmtTmCell(count, passFlag) {
  const val = typeof count === 'number' && Number.isFinite(count) ? String(count) : 'n/a';
  const ok = passFlag !== undefined ? passFlag : (typeof count === 'number' ? count === 0 : undefined);
  if (ok === true) return `${val}（PASS）`;
  if (ok === false) return `${val}（**未达标 FAIL**）`;
  return `${val}（n/a）`;
}

function sortedDprKeys(perDpr, summary, extraMap) {
  const keys = new Set();
  if (perDpr && typeof perDpr === 'object') for (const k of Object.keys(perDpr)) keys.add(k);
  if (summary && Array.isArray(summary.configuredDprs)) for (const d of summary.configuredDprs) keys.add(`dpr${d}`);
  if (extraMap && typeof extraMap === 'object') for (const k of Object.keys(extraMap)) keys.add(k);
  return Array.from(keys).sort((a, b) => {
    const na = Number(String(a).replace(/^dpr/, ''));
    const nb = Number(String(b).replace(/^dpr/, ''));
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a).localeCompare(String(b));
  });
}

function dprNumOfKey(k) {
  const n = Number(String(k).replace(/^dpr/, ''));
  return Number.isFinite(n) ? String(n) : String(k);
}

function tableHeaders(th) {
  const inkMax = th.inkMax !== undefined ? th.inkMax : 0.5;
  const massMax = th.inkMassMax !== undefined ? th.inkMassMax : 0.15;
  const paintMax = th.paintMax !== undefined ? th.paintMax : 0.005;
  const blobMax = th.blobMax !== undefined ? th.blobMax : 16;
  const boxMax = th.boxTolerancePx !== undefined ? th.boxTolerancePx : 0.5;
  return `| 场景 | DPR | 对拍口径 | textRects 数 | ink (≤${inkMax}) | inkMass (≤${massMax}) | paint (≤${paintMax}) | blob (≤${blobMax}) | textMismatches (=0) | maxBoxDeltaPx (≤${boxMax}) | 综合判定 |`;
}

function comparisonLabel(key) {
  const map = {
    initialL1VsChromeInitial: '冷挂载 L1 initial vs Chrome initial',
    l1UpdatedVsChromeUpdated: 'L1 槽更新后 vs Chrome 更新后',
    coldTargetVsChromeUpdated: '冷挂载 L1 target vs Chrome 更新后',
  };
  return map[key] || key;
}

function cellPass(p) {
  return p === true ? 'PASS' : p === false ? 'FAIL' : 'n/a';
}

const COMPARISON_KEYS = ['l1UpdatedVsChromeUpdated', 'initialL1VsChromeInitial', 'coldTargetVsChromeUpdated'];

export function renderMarkdownReport(result) {
  if (!result || !result.summary || !result.perDpr) {
    throw new TypeError('renderMarkdownReport: result must contain summary and perDpr');
  }
  const th = result.thresholds || (result.officialThresholdSource && result.officialThresholdSource.values) || {};
  const dprKeys = sortedDprKeys(result.perDpr, result.summary, result.negativeControls);
  const dualDpr12 = result.summary.dualDpr12Covered !== undefined
    ? Boolean(result.summary.dualDpr12Covered)
    : Boolean(result.perDpr.dpr1 && result.perDpr.dpr2);
  const cov = result.sceneCoverage || {};
  const scenarioCountLabel = cov.sceneCount || result.summary.scenarioCount || (result.summary.rows ? result.summary.rows.length : 0);
  const lines = [];

  lines.push('# M90/M214 含文字 L1 TextSlot 像素硬门（ink / inkMass / textMismatches 并列）实测报告');
  lines.push('');
  lines.push(`> **环境定性**：${result.environmentLabel}`);
  lines.push(`> 运行时间：${result.startedAt} ～ ${result.finishedAt}；Chromium **${(result.runtime && result.runtime.chromiumVersion) || 'unknown'}**（Playwright ${result.runtime?.versions?.playwright}，pixelmatch ${result.runtime?.versions?.pixelmatch}，pngjs ${result.runtime?.versions?.pngjs}，Node ${result.runtime?.nodeVersion}）。`);
  if (result.remoteExecution && result.remoteExecution.hostAlias) {
    lines.push(`> 远端执行主机别名 \`${result.remoteExecution.hostAlias}\`；来源链：${result.remoteExecution.sourceProvenance || 'tar overlay'}；场景数 **${scenarioCountLabel}**；本次配置 DPR 列表：\`${dprKeys.map(dprNumOfKey).join(', ')}\`（官方要求 DPR1+DPR2 双测：${dualDpr12 ? '本次已包含' : '本次未同时包含 DPR1 与 DPR2'}）。`);
  } else {
    lines.push(`> 场景数 **${scenarioCountLabel}**；本次配置 DPR 列表：\`${dprKeys.map(dprNumOfKey).join(', ')}\`（官方要求 DPR1+DPR2 双测：${dualDpr12 ? '本次已包含' : '本次未同时包含 DPR1 与 DPR2'}）。`);
  }
  lines.push('');

  lines.push('## 1. 官方口径与阈值（不放宽）');
  lines.push('');
  lines.push('- 判定函数：直接复用已合入 `audit/tools/golden-compare/compare-metrics.mjs` 的 **`evaluateGolden` / `compareBoxTree` / `computeInkShift` / `computeInkMass` / `computePaintBlob`**（内部调用 `GOLDEN_THRESHOLDS`）。');
  lines.push(`- 常量名与锁定值：\`GOLDEN_THRESHOLDS = { paintMax: ${th.paintMax}, blobMax: ${th.blobMax}, inkMax: ${th.inkMax}, inkMassMax: ${th.inkMassMax}, boxTolerancePx: ${th.boxTolerancePx} }\`；\`GOLDEN_PIXEL_OPTIONS = { blobDelta: 32, edgeGradientDelta: 8, pixelmatchThreshold: 0.12 }\`（对应 typora \`c8b2f04\` \`tools/conformance-typora.mjs:40-44\` 与 \`tools/render-golden.mjs\`）。`);
  lines.push('- **textMismatches 字符串内容校验（=0，并列硬门）**：docs/00 H4 明确要求「文本断行序列与节点结构仍零差异」。`compareBoxTree` 按 `path` 配对后比对 `lines.map(l => l.text).join("\\u0000")`；`textMismatches` 上限锁定为 **0**（不可放宽），与 `ink`/`inkMass`/`paint`/`blob`/`maxBoxDeltaPx` 一并列入主表并共同决定 `summary.pass`。`pixelPassFour` 字段仅表示四项像素/墨迹指标（ink/inkMass/paint/blob）自身是否通过，绝不代表整门 PASS。');
  lines.push('- **textMismatches 证据缺失防假绿**：`evaluateTextPixelGateResult` 强制要求盒/文本/结构计数证据完整且为非负整数；若只给四项像素指标而不给 `textMismatches`（或传 `text: null`、删除 `metrics.text`、只传 `maxBoxDelta=0`），一律 fail-closed 判 FAIL（`missing-boxes`/`text`/`box-tolerance`）。`summarizeGateMetrics` 直接从 `evaled` 重算门结论与更严阈值（`thresholds` 经 `resolveThresholds` 防放宽校验），不信任外部传入的 `evaled.pass`、`gateCheck.pass` 或 `extra.pass`。');
  lines.push('- **候选文本取自实际绘制实例回读（而非意图字符串）**：L1 候选盒的 `lines[].text` 通过 `decodeL1SlotDrawnText` 从写入实例池（上传 WebGL VBO 的同一份 `Float32Array`）中按每个 TexInstance 的 UV/atlasPage 反查字形 codePoint 拼出，再交给 `compareBoxTree`。因此即使调用方意图写 `2:58` 而实例池里实际写入的是 `8:58`（或 UV 被写坏），`textMismatches` 也能抓到；报告同时披露 `packer._lastText` 与池回读是否一致。');
  lines.push('- **text 开关**：全部调用显式传 `text: true`（等价于 `TYPORA_TEXT=1` 开启墨迹位移与墨重检查）。');
  lines.push('- **规避 M57 ink 恒 0 陷阱**：显式传 `mode: \'golden\'`，`golden.nodes[].textRects` 与 `lines` 由 Chrome 页内真实 DOM Range 按官方 `tools/golden.mjs` 同构采集，全部非空（每场景 textRects 计数见表），`inkMass` 行带真实参与计算（`evaluatedBands > 0` 硬校验，为 0 直接判 FAIL）。');
  lines.push('- **多 DPR 坐标换算说明**：官方 `tools/golden.mjs:942` 固定 `deviceScaleFactor: 1` 生成黄金表，因此官方 `computeInkShift`/`computeInkMass` 把 CSS 坐标直接当 PNG 像素用。本工具在 DPR=1 下 CSS 坐标即设备像素；在任意其他配置 DPR（DPR=2，或自定义 DPR=1.5 / 3 等）下，把 `textRects`、`line.x/width/baseline`、`style.fontSize` 统一乘以实际 `dpr` 换算成设备像素后再传给官方判定函数；盒几何 `layout` 按 docs/06 口径始终用 CSS px 且容差 ≤0.5px 不乘 DPR。');
  lines.push('- **内部自洽对照**：除「L1 vs Chrome」外，另做同引擎内部 `irVsOld`（`tools/pixel-gates/metrics.mjs` 的 `computeIrVsOld`）：**L1 更新到目标文本的停稳图 vs 直接冷挂载同一目标文本的 L1 图**，判据 `delta>4 = 0` 且 `maxDelta ≤ 2`。');
  lines.push('');

  lines.push('## 2. 字体来源与同一字节保证');
  lines.push('');
  lines.push('- 所有场景（含中文）统一使用系统字体文件 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`（weight 400）与 `NotoSansCJK-Bold.ttc`（weight 700）中 **faceIndex = 2 的 `Noto Sans CJK SC`**（用纯 JS sfnt 抽取器按表偏移重打包为独立 OTF 字节，重新计算表 checksum 与 head.checkSumAdjustment）。');
  lines.push('- **同一字体文件字节**：抽出的 OTF 字节只在内存中通过本地 HTTP 提供，同时交给 ① 页面 `FontFace`（DOM 排版与 Canvas `fillText` 字形光栅）与 ② M72 `FontShaper` wasm（`openFont(bytes, {faceIndex:0})` 读 advance 与 GPOS/kern 表）。字体二进制**不写入仓库磁盘、不提交入库**（报告中 `bytesInMemoryOnly` 记录字节数，`writtenToRepoDisk=false`）。');
  for (const f of result.fonts || []) {
    lines.push(`  - \`${f.fontKey}\`：来源 \`${f.sourceSystemFile}\`（TTC face ${f.sourceTtcFaceIndex}，${f.sourceTtcFaceFamily}，weight ${f.fontWeight}），抽取后内存字节 **${f.bytesInMemoryOnly} B**，许可证：**${f.license}**，全场景字符 cmap 覆盖 \`cmapCoverageOk=${f.cmapCoverageOk}\`。`);
  }
  lines.push('- 字体许可证核对：Ubuntu `fonts-noto-cjk` 包 `/usr/share/doc/fonts-noto-cjk/copyright` 声明为 **SIL Open Font License 1.1**（上游 https://github.com/notofonts/noto-cjk）。');
  lines.push('');

  lines.push('## 3. 两臂真实渲染路径');
  lines.push('');
  lines.push(`- **臂 A（Chrome 原生参考）**：页面内真实 DOM \`<div>\`（槽数按场景 \`slots.length\` 动态创建），显式设置 \`font-family: GateNotoSC\`（\`FontFace\` 加载上述 OTF）、\`font-size\` / \`font-weight\` / \`line-height\` / \`letter-spacing: 0px\` / \`font-kerning: normal\` / \`white-space: pre\`，纯白背景 \`#ffffff\`（与官方 \`mask()\` 涂白 RGBA=255 一致，不产生涂白框边缘假梯度）。截图用 Playwright \`#stage\` PNG（每个配置 DPR 下 backing 均为 \`round(960×dpr) × round(480×dpr)\`，已逐张核对截图宽高）。`);
  lines.push('- **臂 B（IR/L1 TextSlot 批渲染）**：');
  lines.push('  1. 字形位图：同一 `FontFace` 字体在离屏 canvas 用**设备像素字号 `fontPx × dpr`** 在恒等变换（identity transform）下做 `fillText` 白色 alpha 光栅（每字符 cell 128×128 设备像素，先光栅再扫描非零 alpha 像素取整像素裁剪框外扩 1 设备像素边距；quad 的 `widthPx/heightPx/bearingX/bearingY` 全部按 `/dpr` 换算回 CSS 逻辑像素，`texWidth/texHeight` 精确）。');
  lines.push('  2. 度量：advance 与 pair kern 全部来自 M72 `FontShaper` wasm 对同一 OTF 字节的解析结果，预烘进 `GlyphAtlasTable`（`sizeBucketPx=0` 精确表）；L1 更新阶段零 `measureText`、零 `fillText`、零图集重光栅。');
  lines.push('  3. 基线：每个槽的 alphabetic 基线由 Chrome DOM 行内 0 高 baseline 探针实测（对齐 layout 传给渲染侧的基线），L1 侧按 `baselineY` 落位。');
  lines.push('  4. L1 TextSlot 更新与绘制：调用已合入的 `L1TextSlotPacker`（`src/text-pack/l1-text-slot.mjs`）把文本直接打包为 128B `TexInstance`（`texMode=1` 白模乘 tint）。实例池用干净的 `Float32Array` 承载，冷挂载清零重置，L1 更新只对脏字节区间调 `gl.bufferSubData` 上传；绘制复用 M58 TextBatchRenderer 的 shader 与 `instrumentWebGl` 计数器。按 `(fontKey, fontPx, fontWeight)` 分组预烘（支持同组跨多图集页：每实例纹理由实例 `texLayer`/atlasPage 字段索引），每组只预烘该组槽所需文本加固定数字字母表，避免无关场景字形挤占同一组 16×16 网格。L1 切换仅更新槽实例缓冲，不重新 layout、不重光栅。');
  lines.push('  5. **L1 准入严格纪律**：只有 `packer.update` 返回 `tier === 1 && needsLayout === false` 的槽才计入「纯 L1 槽更新 PASS」。非白名单字符（如 `·` U+00B7）、首尾/连续空格折叠、非 BMP 码点会让 `penRun` 返回 `fastPath=false`，`packTextRun` 将 `missingAdvance` 置为 `true`，从而返回 `needsLayout = true, tier = 2`（L2 回退）。纯 L1 场景要求全槽 tier=1；非纯 L1 边界场景（`pureL1Expected=false`）单独标注，不混入纯 L1 分子，但其中的文字串仍同样受 `textMismatches=0` 与像素门约束。');
  lines.push('');

  lines.push('### 3.1 场景矩阵与 DPR 覆盖说明（支持配置扩展，不伪造浏览器数据）');
  lines.push('');
  lines.push(`- 本次场景数：**${scenarioCountLabel}**（默认纯 L1 场景矩阵 **${cov.defaultSceneCount || scenarioCountLabel}** 个；自定义/扩展场景可经 \`--scene-file\`、\`--scenes\`、\`--append-scenes\` 或纯 Node \`resolveSceneDefinitions({ extraScenes })\` 注入）。`);
  lines.push(`- DPR 覆盖：默认 DPR1 与 DPR2（H2 要求双测）。本次配置 DPR = \`${dprKeys.map(dprNumOfKey).join(', ')}\`，\`dualDpr12Covered = ${dualDpr12}\`，\`allVsChromeTextGatesPassBothDpr = ${result.summary.allVsChromeTextGatesPassBothDpr}\`。当配置仅跑部分 DPR（如只跑 DPR1 或只跑自定义 DPR3）时，\`allVsChromeTextGatesPassBothDpr\` 保持 \`false\` 如实披露，另由 \`allVsChromeTextGatesPassConfiguredDprs\` 反映本次配置 DPR 的门结论。`);
  if (cov.fontPxValues) {
    lines.push(`- 字号覆盖（CSS px）：${cov.fontPxValues.join(' / ')}；字重：${(cov.fontWeights || []).join(' / ')}；对齐方式：${(cov.textAligns || []).join(' / ')}；每场景槽数范围：${cov.minSlotsPerScene}–${cov.maxSlotsPerScene}；混合中英文/数字字宽场景：${cov.hasMixedWidthScripts ? '含' : '未含'}。`);
  }
  lines.push('- 配置校验（`validateSceneDefinition`）在启动浏览器前拦截非法场景：槽 id 重复、`initial/target/slots` 长度不一致、控制字符/换行、槽盒越出 stage 或槽盒互相重叠（防 textRects 互相污染）、字号/行高/槽宽高非正数、非 `#RRGGBB` 颜色、`font` 与 `fontWeight` 在 Noto 双面配置下不一致。场景配置扩展本身在纯 Node 即可完成，但**任何场景的新增像素 PASS 结论必须在对应配置的真实 Chromium 环境重跑后才会产生**，纯 Node 分析不会代填像素读数。');
  lines.push('');

  lines.push(`## 4. 场景实测结果（${scenarioCountLabel} 场景 × ${dprKeys.length} 个配置 DPR，L1 vs Chrome \`vsChrome\`）`);
  lines.push('');
  lines.push(tableHeaders(th));
  lines.push('| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of result.summary.rows || []) {
    for (const dprKey of dprKeys) {
      const rd = row.byDpr ? row.byDpr[dprKey] : null;
      if (!rd) continue;
      const dprLabel = dprNumOfKey(dprKey);
      for (const cKey of COMPARISON_KEYS) {
        const c = rd[cKey];
        if (!c) continue;
        lines.push(`| ${row.id} | ${dprLabel} | ${comparisonLabel(cKey)} | ${c.textRectsCount ?? 'n/a'}（行带 ${c.evaluatedInkMassBands ?? 'n/a'}） | ${fmtNum(c.ink, 4)}（${cellPass(c.inkPass)}） | ${fmtNum(c.inkMass, 5)}（${cellPass(c.inkMassPass)}） | ${fmtNum(c.paint, 6)}（${cellPass(c.paintPass)}） | ${c.blob ?? 'n/a'}（${cellPass(c.blobPass)}） | ${fmtTmCell(c.textMismatches, c.textMismatchesPass)} | ${fmtNum(c.maxBoxDeltaPx, 3)} | ${fmtPass(c.pass)} |`);
      }
    }
  }
  lines.push('');

  lines.push('### 4.1 内部自洽 `irVsOld`（L1 更新到 target vs 冷挂载 L1 target）');
  lines.push('');
  lines.push('| 场景 | DPR | delta>4 像素数（=0） | maxDelta（≤2） | diffAnyPixels | 判定 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
  for (const row of result.summary.rows || []) {
    for (const dprKey of dprKeys) {
      const rd = row.byDpr ? row.byDpr[dprKey] : null;
      const ir = rd ? rd.irVsOldUpdateVsColdTarget : null;
      if (!ir) continue;
      lines.push(`| ${row.id} | ${dprNumOfKey(dprKey)} | ${ir.deltaGt4Pixels} | ${ir.maxDelta} | ${ir.diffAnyPixels} | ${fmtPass(ir.pass)} |`);
    }
  }
  lines.push('');
  const overallBothDprPass = result.summary.allVsChromeTextGatesPassBothDpr;
  const overallConfiguredPass = result.summary.allVsChromeTextGatesPassConfiguredDprs;
  lines.push(`- **DPR1+DPR2 双测硬门总判定（\`allVsChromeTextGatesPassBothDpr\`）**：${fmtPass(overallBothDprPass)}${dualDpr12 ? '' : '（本次配置未同时覆盖 DPR1 与 DPR2，按定义保持 false，不冒充双 DPR 全过）'}。`);
  lines.push(`- **本次配置 DPR 全部门判定（\`allVsChromeTextGatesPassConfiguredDprs\`，含 textMismatches=0、纯 L1 准入与像素/盒门）**：${fmtPass(overallConfiguredPass !== undefined ? overallConfiguredPass : overallBothDprPass)}。`);
  lines.push(`- **负对照有牙总判定**：${fmtPass(result.summary.negativeControlsAllTeethVerified)}；\`measureText = 0\` 本次配置 DPR 判定：${fmtPass(result.summary.measureTextZeroInL1ConfiguredDprs !== undefined ? result.summary.measureTextZeroInL1ConfiguredDprs : result.summary.measureTextZeroInL1BothDpr)}。`);

  const failedEntries = [];
  for (const row of result.summary.rows || []) {
    for (const dprKey of dprKeys) {
      const rd = row.byDpr ? row.byDpr[dprKey] : null;
      if (!rd) continue;
      for (const cKey of COMPARISON_KEYS) {
        const c = rd[cKey];
        if (c && !c.pass) {
          const tmDetail = Array.isArray(c.textMismatchDetails) && c.textMismatchDetails.length ? `，textMismatchDetails=\`${JSON.stringify(c.textMismatchDetails).slice(0, 300)}\`` : '';
          failedEntries.push(`- \`${row.id}\` @ DPR${dprNumOfKey(dprKey)} · ${comparisonLabel(cKey)}：reasons=\`[${(c.reasons || []).join(', ')}]\`，ink=\`${fmtNum(c.ink, 6)}\`，inkMass=\`${fmtNum(c.inkMass, 6)}\`，paint=\`${fmtNum(c.paint, 8)}\`，blob=\`${c.blob}\`，textMismatches=\`${c.textMismatches !== undefined ? c.textMismatches : 'n/a'}\`（pass=${c.textMismatchesPass}），maxBoxDeltaPx=\`${fmtNum(c.maxBoxDeltaPx, 3)}\`${tmDetail}。`);
        }
      }
    }
  }
  if (failedEntries.length) {
    lines.push('');
    lines.push('未达标项与未四舍五入原值逐条列出（绝不改阈值洗绿）：');
    lines.push(...failedEntries);
  }
  lines.push('');

  lines.push('### 4.2 真实残差归因（AA / hinting / 笔画粗细 / 位移）');
  lines.push('');
  for (const dprKey of dprKeys) {
    const dp = result.perDpr[dprKey];
    if (!dp || !dp.scenarios) continue;
    for (const sc of Object.values(dp.scenarios)) {
      const comp = sc && sc.comparisons ? sc.comparisons.l1UpdatedVsChromeUpdated : null;
      if (!comp || !comp.summary) continue;
      const raw = comp.raw || {};
      const worstByDx = (raw.inkSamples || []).slice().sort((a, b) => Math.abs(b.dx) - Math.abs(a.dx))[0];
      const worstByDy = (raw.inkSamples || []).slice().sort((a, b) => Math.abs(b.dy) - Math.abs(a.dy))[0];
      const s = comp.summary;
      lines.push(`- **${sc.id}（DPR${dprNumOfKey(dprKey)}，L1 更新后 vs Chrome 更新后）**：ink=\`${s.ink}\`（未舍入原值；最大 |dx|=\`${worstByDx ? fmtNum(Math.abs(worstByDx.dx), 4) : 'n/a'}\`@${worstByDx ? worstByDx.path : ''}，最大 |dy|=\`${worstByDy ? fmtNum(Math.abs(worstByDy.dy), 4) : 'n/a'}\`@${worstByDy ? worstByDy.path : ''}），centroidWorst=\`${fmtNum(s.centroidWorst, 4)}\` px，inkMass=\`${s.inkMass}\`（${s.inkMassWorstAt || 'n/a'}），paint=\`${s.paint}\`，blob=\`${s.blob}\`，textMismatches=\`${s.textMismatches !== undefined ? s.textMismatches : 'n/a'}\`。`);
    }
  }
  lines.push('');

  lines.push('### 4.3 FontShaper advance/kern 与 Chrome DOM 实测行宽一致性');
  lines.push('');
  lines.push('在验证页内把 M72 `FontShaper`（同一 OTF 字节，`getAdvance` + GPOS `getKerning`）累加出的行宽与 Chrome DOM `Range.getBoundingClientRect().width` 实测宽度对比（36px / weight 700，样本取自本次实际配置场景的前若干条文本）：');
  lines.push('');
  lines.push('| DPR | 文本 | FontShaper Σ(advance+kern) CSS px | Chrome DOM Range 宽度 CSS px | 差值 CSS px |');
  lines.push('| ---: | --- | ---: | ---: | ---: |');
  for (const dprKey of dprKeys) {
    const dp = result.perDpr[dprKey];
    if (!dp) continue;
    for (const row of dp.shaperVsDomWidthChecks || []) {
      lines.push(`| ${dprNumOfKey(dprKey)} | ${row.text} | ${fmtNum(row.shaperAdvanceKernSumCssPx, 4)} | ${fmtNum(row.domRangeWidthCssPx, 4)} | ${fmtNum(row.diffCssPx, 5)} |`);
    }
  }
  lines.push('');
  lines.push('说明：advance/kern 总宽与 DOM 实测行宽差值见上表原值（历史 4 场景在 0.002–0.012 CSS px 量级，来自 f32 量化与 Chrome 布局步进取整）。位图字形与 DOM 文字都来自同一浏览器同一 `FontFace` OTF：L1 路径把每个字形按整设备像素从离屏 canvas 光栅裁剪进图集、再按 1:1 纹素比以浮点 `a_rect` 贴回 `baseline + (bearingX, bearingY) + penAdvance` 位置。残差主要来自字形整像素裁剪与 Chrome/Skia DOM 逐字符亚像素定位的局部相位差，以及 Canvas 单字符 `fillText` 与 DOM 排版在像素 hinting/抗锯齿边缘覆盖上的细微差。上方 §4.2 与下方 JSON 均直接给出 `compare-metrics.mjs` 的**未四舍五入原值**，不凑 0。');
  lines.push('');
  lines.push('同时解释为什么正常对比的 `paint=0` / `blob=0`：这是官方 `render-golden.mjs` / `computePaintBlob` 的**设计行为**（先对 `golden.nodes[].textRects` 外扩 1px 涂白再算 pixelmatch 与非边缘 blob，文字位移交给 `ink`、墨重交给 `inkMass`）。因此文字区域内的同笔画换字在涂白后 `paint`/`blob` 仍为 0，`ink` 与 `inkMass` 也可能同时低于阈值——这类替换最终由 **`textMismatches`（逐字比对实际绘制文本）** 兜底拒绝。');
  lines.push('');

  lines.push('### 4.4 L1 分层准入证据（tierCounts / needsLayoutCount / pureL1Pass）');
  lines.push('');
  lines.push('| 场景 | DPR | 期望纯 L1 | tierCounts (L1 / L2 / L3) | needsLayoutCount | 逐槽 `(tier, needsLayout, reason)` | 池回读文本 vs 意图一致 | pureL1Pass（像素+文本门 + 纯 L1 准入） |');
  lines.push('| --- | ---: | --- | --- | ---: | --- | --- | --- |');
  for (const dprKey of dprKeys) {
    const dp = result.perDpr[dprKey];
    if (!dp || !dp.scenarios) continue;
    for (const sc of Object.values(dp.scenarios)) {
      const u = sc.updateInfo || {};
      const tc = u.tierCounts || { tier1: 0, tier2: 0, tier3: 0 };
      const perSlot = (u.slots || []).map((s) => `(${s.tier}, ${s.needsLayout}, ${s.reason})`).join(', ');
      const rb = sc.drawnTextsReadback ? (sc.drawnTextsReadback.matchesIntentOnUpdate ? '是' : '否') : 'n/a';
      lines.push(`| ${sc.id} | ${dprNumOfKey(dprKey)} | ${sc.pureL1Expected === false ? '否（边界披露）' : '是'} | ${tc.tier1} / ${tc.tier2} / ${tc.tier3} | ${u.needsLayoutCount} | ${perSlot} | ${rb} | ${fmtPass(sc.pureL1Pass)} |`);
    }
  }
  lines.push('');
  lines.push('**关于 `·`（U+00B7）等白名单外字符的诚实附注**：`L1TextSlotPacker.update` 对含 `·`（U+00B7）、首尾/连续空格、非 BMP 码点等不在 `pen-run.mjs` 快路径白名单内的字符串，`penRun` 返回 `fastPath: false`，`pack-text-slots.mjs` 把 `missingAdvance` 置为 `true`（尽管 advance 可能已从 `GlyphAtlasTable` 命中），进而使 `needsLayout = overflow || missingAdvance || missingGlyph` 为 `true`，`L1TextSlotPacker` 返回 `tier: 2, needsLayout: true, reason: advance-missing`。外层真实运行时看到 `needsLayout=true / tier=2` 必须把该槽路由到 L2 布局路径，绝不能当作纯 L1 槽直写。因此纯 L1 统计分子只含 `tier=1, needsLayout=false` 的槽；非白名单边界夹具（`NON_PURE_L1_SCENE_FIXTURES`）单独用于证明该回退边界，不混入纯 L1 分子。若外部调用方把含非白名单字符的自定义场景标记为 `pureL1Expected=true`（默认），packer 若回退到 tier=2，该场景的 `pureL1Pass` 会如实判 false。');
  lines.push('');

  lines.push('## 5. 负对照与 M57 `ink` 恒 0 陷阱实证');
  lines.push('');
  for (const dprKey of dprKeys) {
    const nc = result.negativeControls ? result.negativeControls[dprKey] : null;
    if (!nc || !nc.shift2px || !nc.wrongChar) continue;
    const dprLabel = dprNumOfKey(dprKey);
    const dprNum = Number(dprLabel);
    lines.push(`### ${String(dprKey).toUpperCase()}`);
    lines.push(`- **+2px 平移负对照**：把 L1 更新后的文本向右平移 2 CSS px（等价于 DPR${dprLabel} 下 ${Number.isFinite(dprNum) ? 2 * dprNum : '2×dpr'} 设备像素）后，\`ink = ${fmtNum(nc.shift2px.summary.ink, 5)}\`（阈值 ≤0.5，\`ink>0.5\` 为 ${nc.shift2px.inkExceeds05}），\`inkMass = ${fmtNum(nc.shift2px.summary.inkMass, 5)}\`，\`paint = ${fmtNum(nc.shift2px.summary.paint, 6)}\`，\`blob = ${nc.shift2px.summary.blob}\`，注入后门判定 \`pass = ${nc.shift2px.passGateAfterInjection}\`（预期 FAIL，被正确拒绝：${nc.shift2px.rejected}）。`);
    const wcTm = nc.wrongChar.textMismatches !== undefined && nc.wrongChar.textMismatches !== null ? nc.wrongChar.textMismatches : nc.wrongChar.summary.textMismatches;
    lines.push(`- **漏字/截断错字负对照**：把「2:58」末位漏写为「2:5」（${nc.wrongChar.textUsed || ''}）后，\`ink = ${fmtNum(nc.wrongChar.summary.ink, 5)}\`，\`inkMass = ${fmtNum(nc.wrongChar.summary.inkMass, 5)}\`，\`paint = ${fmtNum(nc.wrongChar.summary.paint, 6)}\`，\`blob = ${nc.wrongChar.summary.blob}\`，\`textMismatches = ${wcTm !== undefined && wcTm !== null ? wcTm : 'n/a'}\`（候选盒 lines 来自实例池回读的实际绘制文本），注入后门判定 \`pass = ${nc.wrongChar.passGateAfterInjection}\`（被正确拒绝：${nc.wrongChar.rejected}）。`);
    const trap = nc.m57EmptyTextRectsBlindnessProof;
    if (trap) {
      lines.push(`- **M57 \`ink\` 恒 0 陷阱直接实证（同一张 +2px 偏移图）**：传**无 \`textRects\` 的运行时式空表**给 \`computeInkShift\` 时，返回 \`samples.length = ${trap.samplesWithEmptyTable}\`、\`ink = ${trap.inkWithEmptyRuntimeStyleTable}\`（位移被漏放，恒 0！）；传本工具**真实非空 \`textRects\` 黄金表**时，返回 \`samples.length = ${trap.samplesWithRealTable}\`、\`ink = ${fmtNum(trap.inkWithRealGoldenTextRects, 5)}\`。`);
    }
    const ndc = nc.nodeDirectCrossCheck;
    if (ndc) {
      lines.push(`- **Node 侧直接调用官方函数交叉核对**：\`computeInkShift\` 在 +2px 图上 ink=\`${fmtNum(ndc.shift2pxInk, 5)}\`（\`shift2pxInkPass=${ndc.shift2pxInkPass}\`，\`samples=${ndc.shift2pxSamplesCount}\`），\`computeInkMass\` 在错字图上 \`inkMassWorst=${fmtNum(ndc.wrongCharInkMassWorst, 5)}\`（\`pass=${ndc.wrongCharInkMassPass}\`）。`);
    }
    const pixelFourOf = (s) => {
      if (s.inkPass === undefined && s.paintPass === undefined && s.inkMassPass === undefined && s.blobPass === undefined) return s.pixelPassFour;
      return Boolean(s.inkPass) && Boolean(s.inkMassPass) && Boolean(s.paintPass) && Boolean(s.blobPass);
    };
    const swap = nc.sameDensityDigitSwapDisclosure;
    if (swap) {
      const s = swap.summary;
      const tmVal = s.textMismatches !== undefined ? s.textMismatches : 'n/a';
      const pf = pixelFourOf(s);
      lines.push(`- **同笔画换字只靠 \`textMismatches\` 拒绝实证（官方 \`textRects\` 涂白机制）**：官方 \`computePaintBlob\` 在 pixelmatch 之前会**无条件把 \`textRects\` 外扩 1px 涂成纯白**，因此文字区域内的差异不体现在 \`paint\`/\`blob\`，只能靠 \`ink\`、\`inkMass\` 和 \`textMismatches\` 抓。实测同笔画密度单字替换（${swap.textUsed || "'2:58' → '8:58'"}）：\`paint=${fmtNum(s.paint, 6)}\`（pass=${cellPass(s.paintPass)}）、\`blob=${s.blob}\`（pass=${cellPass(s.blobPass)}）、\`ink=${fmtNum(s.ink, 5)}\`（pass=${cellPass(s.inkPass)}）、\`inkMass=${fmtNum(s.inkMass, 5)}\`（pass=${cellPass(s.inkMassPass)}），**四项像素/墨迹指标合计 \`pixelFour = ${pf}\`**；而 \`textMismatches = ${tmVal}\`（pass=${cellPass(s.textMismatchesPass !== undefined ? s.textMismatchesPass : tmVal === 0)}），最终整门判定 \`pass=${swap.passGateAfterInjection}\`（被 \`textMismatches\` 单独拒绝：${pf === true && swap.passGateAfterInjection === false}）。这证明字符串内容校验不可省略。（注：旧版 M90 JSON 中 \`pixelPassFour\` 字段曾被误赋为整门 \`gatePass\`，此处按四项像素 \`*Pass\` 标志现场核算，不受旧字段命名误导。）`);
    }
    if (nc.sameDensityCjkCharSwapDisclosure) {
      const sc2 = nc.sameDensityCjkCharSwapDisclosure;
      lines.push(`- **中文标签单字替换补充披露**：\`${sc2.textUsed || ''}\` → \`textMismatches=${sc2.textMismatches}\`、\`pixelFour=${pixelFourOf(sc2.summary)}\`、整门 \`pass=${sc2.passGateAfterInjection}\`。`);
    }
    lines.push(`- **有牙结论**：${nc.teethVerified ? '**PASS（平移、漏字与同笔画换字负对照全部被门拒绝：平移由 ink 拒绝、漏字由 inkMass/textMismatches 拒绝、同笔画换字由 textMismatches 拒绝）**' : '**FAIL（负对照未被全部拒绝，门存在盲区！）**'}`);
    lines.push('');
  }

  lines.push('## 6. 定宽数值槽连续 600 次 L1 切换：`measureText = 0` 与 WebGL draw 实证');
  lines.push('');
  lines.push('计数方式：在页面加载后立即包装 **`CanvasRenderingContext2D.prototype.measureText`** 与 **`prototype.fillText`** 计数。600 次定宽槽（`MM:SS` 计时器与 `N.N` 数值，字符全在预烘表中）在测量窗口外预热，测量窗口内执行 `L1TextSlotPacker.update` + 脏区间 `bufferSubData` + 内联实例批绘制 `renderL1Webgl()`。本项为参考窗数据，不冒充 M1 正式持锁计时门。');
  lines.push('');
  const burstDprKeys = dprKeys.filter((k) => result.perDpr[k] && result.perDpr[k].l1MeasureTextBurst);
  lines.push(`| 指标 | ${burstDprKeys.map((k) => k.toUpperCase()).join(' | ')} |`);
  lines.push(`| --- | ${burstDprKeys.map(() => '---:').join(' | ')} |`);
  for (const [label, getter] of [
    ['L1 600 次 `prototype.measureText` 增量（门 = 0）', (b) => b.l1ProtoMeasureDelta],
    ['L1 600 次 `prototype.fillText` 增量（门 = 0）', (b) => b.l1ProtoFillDelta],
    ['600 次 L1 切换累计 WebGL draw calls', (b) => b.glDrawCallsTotal],
    ['每步 WebGL draw calls（min / max / mean）', (b) => `${b.glDrawCallsPerStep.min} / ${b.glDrawCallsPerStep.max} / ${fmtNum(b.glDrawCallsPerStep.mean, 2)}`],
    ['600 次期间 `texSubImage2D` 次数（图集未重传）', (b) => b.glTexSubImage2DDuringBurst],
    ['600 次 VBO 上传 `bufferSubData` 调用次数（含 pack+upload）', (b) => b.vboUploadBufferSubDataCalls],
    ['每步 VBO 上传平均字节数', (b) => fmtNum(b.vboBytesUploadedPerStepMean, 1)],
    ['每步含渲染提交的 JS ms（p50 / p95，参考窗）', (b) => `${fmtNum(b.jsMsPerStepWithRenderSubmit.p50, 4)} / ${fmtNum(b.jsMsPerStepWithRenderSubmit.p95, 4)}`],
    ['负对照 A：直接调 1 次原生 `measureText` 的计数增量（预期 1）', (b) => b.negativeControls.nativeMeasureTextOnce.delta],
    ['负对照 B：非定宽逐字测量字符的计数增量', (b) => b.negativeControls.nonFixedWidthMeasureLoop.calls],
    ['`measureText = 0` 判定', (b) => fmtPass(b.l1MeasureTextZeroPass)],
  ]) {
    lines.push(`| ${label} | ${burstDprKeys.map((k) => getter(result.perDpr[k].l1MeasureTextBurst)).join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 7. 运行纪律、证据文件与边界声明');
  lines.push('');
  if (result.remoteExecution) {
    const ac = result.remoteExecution.anonymousClone || {};
    lines.push(`- 远端来源链与执行方式：\`${result.remoteExecution.sourceProvenance || 'tar-overlay'}\`（匿名 clone attempted=${ac.attempted}、succeeded=${ac.succeeded}、archive fallback=${ac.usedGitArchiveFallback}）。自包含 tar 包按 ESM 相对 import 闭包自动收集 \`src/\`、\`prototypes/\`、\`tools/\` 模块与 \`audit_font_shaper.wasm\`，\`--skip-clone\` 时跳过远端 clone 与 archive 回退、直接以自包含 tar 作为唯一代码来源；远端进程退出码如实记入 \`remoteRunnerExitCode\`（exit≠0 时仍拉回报告保留失败证据，并将本进程退出码置为非 0）。`);
  } else {
    lines.push('- 远端/本地运行说明：默认走 `ssh -o BatchMode=yes` 到 `audit-tencent` 在 `/usr/local/bin/audit-with-browser-lock` 串行锁内跑 `browser-runner.mjs`；支持 `--skip-clone` 跳过远端 git clone 仅以自包含 tar 包为代码来源（来源链记录于 `remoteExecution.sourceProvenance`）；也支持 `--local` 在显式指定本机/指定 Chromium 路径的环境下本地执行。跑完删除远端临时目录并核查无残留 chrome 进程。');
  }
  lines.push('- 提交的证据：本文件、`text-pixel-gate-results.json` 与报告目录下的代表性对比 PNG（平铺存放，每张 <200KB，优先保留 `l1Updated` 与 `diff`，无字体二进制）。');
  lines.push('- 本结果覆盖的是**含文字 L1 TextSlot 渲染侧像素与字符串内容门**（字体度量来自真实 `FontShaper` + `L1TextSlotPacker`，光栅来自同一字体 Canvas `fillText` 预烘位图，字符串内容来自实例池 UV 回读并与黄金表 `lines` 比对），**不代表**已验证「MS1 组装 IR + 自有 Rust 布局内核 + 布局内核行带/断行完整链路」的全部 M1 硬门；M1 冷挂载 `frameMs ≤20ms`、单槽 JS ≤0.05ms 无插桩干净窗、GL 四档计数、卡组滚动 `drawMs` 等不在本工具范围内。');
  lines.push('- **本工具输出 JSON/MD 的既有落盘快照不会因修改工具代码而自动改变**：`reports/text-pixel-gate/` 下已落盘报告只反映生成当时所跑的代码与场景/DPR 配置；要获得扩展场景矩阵与实例池回读 `textMismatches` 的浏览器实测新报告，必须在授权的 Chromium 像素环境显式重跑（本任务 M214 未重跑浏览器、未手改已落盘报告 JSON/MD）。');

  return lines.join('\n') + '\n';
}
