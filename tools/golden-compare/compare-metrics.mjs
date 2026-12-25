/**
 * golden-compare/compare-metrics.mjs
 *
 * 纯 JS ESM、零 `node:*` 依赖的 golden 对拍纯函数集合（可在浏览器 / wx / Node 运行）。
 * 输入 PNG-like：`{ width, height, data: Uint8Array | Uint8ClampedArray }`（RGBA 4 通道）。
 * 所有函数不修改调用方传入的 PNG 或节点表（内部克隆像素缓冲）。
 *
 * 口径对齐基准（只读引用 `typora-wt-audit`，commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`）：
 *  - `tools/render-golden.mjs:138-154`   `mask()`：把 `--golden` 表各节点 `textRects` 外扩 1px
 *    （`Math.round` 后 `[x-1, y-1, w+2, h+2]` 裁剪到画布）在两张图上涂白（RGBA=255）。
 *    【关键】`:339-340` 的 `mask(actual); mask(expected)` **无条件执行**，不受 `config.text` 控制；
 *    且读的是 `--golden` 传入文件的 `textRects`（`conformance-typora.mjs:117` 传的是 `out/runtime/<id>.json`，
 *    运行时表通常没有 `textRects`，所以该路径下 `textRects` 遮罩与 `shiftWorst` 都是空/0）。
 *  - `tools/render-golden.mjs:158-192`   `centroidOf`：每个 textRect 内出现次数最多的 RGB 为底色，
 *    像素 RGB 与底色最大通道差 `delta > 12` 才计入权重 `delta`，坐标 `(px+0.5, py+0.5)`。
 *  - `tools/render-golden.mjs:197-244`   `profileOf` / `profileCost` / `bestShift`：
 *    矩形按 `Math.round` 取整并裁剪到 `[0,W)x[0,H)`；权重 `255*3 - (R+G+B)` 压成 x 或 y 一维剖面，
 *    减去剖面均值；位移搜索 `shift ∈ [-4, 4]` 整数，越界样本按 0 补（不缩短窗口），
 *    代价 `mean(|want[i] - have[i+shift]|)`，严格 `<` 取最小（同代价取更小 shift）；
 *    再用 `best-1` / `best+1` 代价做抛物线拟合 `refine = 0.5*(left-right)/curvature`（`curvature > 1e-9`），
 *    钳到 `[-0.5, 0.5]` 后加回 `best`。
 *  - `tools/render-golden.mjs:245-267`   `shiftWorst`：仅当 `config.text` 为真时对
 *    `--golden` 表每个节点 `textRects` 的每个 rect 算 `dx = bestShift(x剖面)`、`dy = bestShift(y剖面)`，
 *    `shiftWorst = max(|dx|, |dy|)`；`centroidWorst` 只作参考报告、不入门。
 *  - `tools/ink-mass.mjs:12-87`          `inkBackgroundOf` / `inkMassOf`：
 *    环带宽 `ring = max(2, min(8, round(min(rw, rh)/4)))`（注意 rw/rh 用未取整的入参算，
 *    而裁剪盒 `x0..y1` 用 `Math.round(rect)`）；环带像素 `< 8` 回退带内 RGB 众数；
 *    否则取环带内 4-连通域中「域像素数最大（并列取域内众数计数最大）」的域的众数 RGB 作背景。
 *    带内像素三通道平均偏差 `(|R-bgR|+|G-bgG|+|B-bgB|)/3 > 8`（严格大于）时累加该均值。
 *  - `tools/render-golden.mjs:279-338`   墨重行带与判定：
 *    【关键】行带来自**黄金 `golden/<case>.json`**（`goldenInk`）的 `node.lines`，不是 `--golden` 表；
 *    `size = parseFloat(style.fontSize || "16px") || 16`，跳过 `!(width > 0) || !Number.isFinite(baseline)`；
 *    `rect = [line.x - 1, baseline - size*1.1, width + 2, size*1.5]`。
 *    `inkMassOf` 在 `mask()` 与边缘涂白**之前**的原始图上计算（`:316-317` 早于 `:339`）。
 *    `want <= 2000` 的行带直接跳过且不进 `inkMassRows`（`:319`）。
 *    `skip` 规则（`:322-324`）：`node.style.opacity` parseFloat `< 1` → `"组透明度"`（只读节点自身
 *    `opacity`，不读祖先累计透明度，也不做 `NaN` 防护——`NaN < 1` 为 false）；
 *    否则查 `shapeScale[path + "\u0000" + fullText]`，`Number.isFinite(scale) && |scale - 1| > 0.01`
 *    → `"行宽差"`。`shape` 由渲染页 `src/render-golden.js:252` 产生，`scale = target/line.width / measured`
 *    （`src/text/glyphs.js:671-673` 的 `line.width/measured`）；内存里 `entry.text` 是完整 `line.text`，
 *    但 `--report` 落盘时 `render-golden.mjs:485` 把 `text` 截成 24 字（`:292` 行带 `fullText` 不截断），
 *    所以复算落盘报告时必须用未截断的 `fullText` 配对（我们支持传入 `shape` 或 `shapeScale`）。
 *    非 skip 行带 `delta = |have/want - 1|`，`inkMassWorst = max(delta)`；skip 的单独记 `inkMassSkippedWorst`。
 *  - `tools/render-golden.mjs:343-360`   `--mask <path>` 节点盒涂白：无 pad，按 `Math.round` 取整涂白。
 *  - `tools/render-golden.mjs:362-393`   边缘涂白 `edge`：在已完成 `mask()` 的 `expected` 上，
 *    对每个像素比较右邻 `(x+1,y)` 和下邻 `(x,y+1)` 的最大 RGB 通道差，`delta > 8`（严格大于，
 *    恰好 8 不涂白、9 涂白）则把**这两个相邻像素都**标进 `edge`；随后把 `edge` 中所有像素在
 *    `actual` 与 `expected` 两边都涂白（RGBA=255）。
 *  - `tools/render-golden.mjs:396-398`   `pixelmatch(actual.data, expected.data, diff.data, W, H, { threshold: 0.12 })`
 *    （未传 `includeAA`，即 pixelmatch 默认 `includeAA: false`，见 `pixelmatch@5.3.0/index.js:6`）；
 *    `ratio = changed / (W*H)`。`computePaintBlob` 返回的 `paint` 就是这个未四舍五入的 `ratio`。
 *  - `tools/render-golden.mjs:401-435`   `largest`：`edge[i]` 非零的像素直接跳过；其余像素比较涂白后
 *    `actual` 与 `expected` 的最大 RGB 通道差 `> blobDelta`（默认 32，严格大于：32 不算、33 算）进入
 *    `diffMask`，做 4-邻域连通块统计，取最大块像素数 `largest`（不是 pixelmatch 的 `changed`）。
 *  - `tools/render-golden.mjs:437-439`   `pass`：`ratio <= threshold && largest <= blob &&
 *    (!text || shiftWorst <= ink) && (!text || inkMassWorst <= inkMass) && errors.length === 0`。
 *  - `tools/conformance-typora.mjs:39-44,61-89,173-184`  判定集门：
 *    `paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`；`compareBoxes` 跳过
 *    `path.includes("::")` 或 `!Array.isArray(node.layout)` 的节点，按 `path` 配对，
 *    `delta = max_{i<4}|layout[i]-got.layout[i]|`，`delta > tolerance` 计 `mismatches`，
 *    `lines.map(l => l.text).join("\" + "u0000")` 不等计 `textMismatches`，`onlyReference = want.size - compared`，
 *    `onlyAdapted` 为候选表中有而黄金没有的合规节点数。
 *    官方 `conformance-typora` 用 `tolerance = 3`（`:39`），且 `:173-174` 先把 `shiftWorst` 四舍五入到
 *    2 位小数、`inkMassWorst` 四舍五入到 4 位小数再比阈值（`:178-179`）。
 *    【audit 加严，不放宽 H4】本模块盒容差固定 `<= 0.5px`（默认 0.5），`ink`/`inkMass` 用**未四舍五入**原值判门；
 *    同时把 `0.5 < delta <= 3` 的盒单独放进 `legacy3pxWouldPass` 数组、把旧四舍五入口径能否过门放进
 *    `legacyRounded` 披露，防止拿基线 3px 或舍入洗绿。所有门阈值只接受更严（更小）的覆盖，
 *    传比默认更宽松的阈值一律抛 `RangeError`。
 */

export const GOLDEN_THRESHOLDS = Object.freeze({
  paintMax: 0.005,
  blobMax: 16,
  inkMax: 0.5,
  inkMassMax: 0.15,
  boxTolerancePx: 0.5,
});

export const GOLDEN_PIXEL_OPTIONS = Object.freeze({
  blobDelta: 32,
  edgeGradientDelta: 8,
  pixelmatchThreshold: 0.12,
});

const LEGACY_BOX_TOLERANCE_PX = 3;
const INK_MASS_MIN_WANT = 2000;

function pickOption(opts, keys, fallback) {
  for (const key of keys) {
    if (opts && opts[key] !== undefined && opts[key] !== null) return opts[key];
  }
  return fallback;
}

function assertNoLooseAlias(opts, keys, label, max) {
  if (!opts || typeof opts !== 'object') return;
  for (const key of keys) {
    const value = opts[key];
    if (value === undefined || value === null) continue;
    const ok = typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
      && (label !== 'blobMax' || Number.isInteger(value));
    if (!ok) {
      throw new RangeError(`${label} 别名 ${key}=${String(value)} 超过硬门上限 ${max} 或非有限数值（禁止放宽）`);
    }
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} 必须是有限数值，收到 ${String(value)}`);
  }
  return value;
}

/**
 * 校验并锁定门阈值：允许更严（更小）的阈值，拒绝任何比 audit 硬门更宽松的值。
 * 支持同时识别 `paintMax` 与 `computePaintBlob` 的 `threshold` 别名（其余同理）。
 */
export function resolveThresholds(opts = {}) {
  assertNoLooseAlias(opts, ['paintMax', 'threshold'], 'paintMax', GOLDEN_THRESHOLDS.paintMax);
  assertNoLooseAlias(opts, ['blobMax', 'blob'], 'blobMax', GOLDEN_THRESHOLDS.blobMax);
  assertNoLooseAlias(opts, ['inkMax', 'ink'], 'inkMax', GOLDEN_THRESHOLDS.inkMax);
  assertNoLooseAlias(opts, ['inkMassMax', 'inkMass'], 'inkMassMax', GOLDEN_THRESHOLDS.inkMassMax);
  assertNoLooseAlias(opts, ['boxTolerancePx', 'tolerancePx', 'tolerance'], 'boxTolerancePx', GOLDEN_THRESHOLDS.boxTolerancePx);
  const paintMax = assertFiniteNumber(pickOption(opts, ['paintMax', 'threshold'], GOLDEN_THRESHOLDS.paintMax), 'paintMax');
  const blobMaxRaw = pickOption(opts, ['blobMax', 'blob'], GOLDEN_THRESHOLDS.blobMax);
  const blobMax = assertFiniteNumber(blobMaxRaw, 'blobMax');
  const inkMax = assertFiniteNumber(pickOption(opts, ['inkMax', 'ink'], GOLDEN_THRESHOLDS.inkMax), 'inkMax');
  const inkMassMax = assertFiniteNumber(pickOption(opts, ['inkMassMax', 'inkMass'], GOLDEN_THRESHOLDS.inkMassMax), 'inkMassMax');
  const boxTolerancePx = assertFiniteNumber(
    pickOption(opts, ['boxTolerancePx', 'tolerancePx', 'tolerance'], GOLDEN_THRESHOLDS.boxTolerancePx),
    'boxTolerancePx',
  );

  if (paintMax < 0 || paintMax > GOLDEN_THRESHOLDS.paintMax) {
    throw new RangeError(`paintMax 必须在 [0, ${GOLDEN_THRESHOLDS.paintMax}] 内（禁止放宽），收到 ${paintMax}`);
  }
  if (!Number.isInteger(blobMax) || blobMax < 0 || blobMax > GOLDEN_THRESHOLDS.blobMax) {
    throw new RangeError(`blobMax 必须是 [0, ${GOLDEN_THRESHOLDS.blobMax}] 内整数（禁止放宽），收到 ${blobMax}`);
  }
  if (inkMax < 0 || inkMax > GOLDEN_THRESHOLDS.inkMax) {
    throw new RangeError(`inkMax 必须在 [0, ${GOLDEN_THRESHOLDS.inkMax}] 内（禁止放宽），收到 ${inkMax}`);
  }
  if (inkMassMax < 0 || inkMassMax > GOLDEN_THRESHOLDS.inkMassMax) {
    throw new RangeError(`inkMassMax 必须在 [0, ${GOLDEN_THRESHOLDS.inkMassMax}] 内（禁止放宽），收到 ${inkMassMax}`);
  }
  if (boxTolerancePx < 0 || boxTolerancePx > GOLDEN_THRESHOLDS.boxTolerancePx) {
    throw new RangeError(`boxTolerancePx 必须在 [0, ${GOLDEN_THRESHOLDS.boxTolerancePx}] 内（禁止用 3px 基线容差放宽），收到 ${boxTolerancePx}`);
  }

  const blobDelta = assertFiniteNumber(pickOption(opts, ['blobDelta'], GOLDEN_PIXEL_OPTIONS.blobDelta), 'blobDelta');
  const edgeGradientDelta = assertFiniteNumber(
    pickOption(opts, ['edgeGradientDelta'], GOLDEN_PIXEL_OPTIONS.edgeGradientDelta),
    'edgeGradientDelta',
  );
  const pixelmatchThreshold = assertFiniteNumber(
    pickOption(opts, ['pixelmatchThreshold'], GOLDEN_PIXEL_OPTIONS.pixelmatchThreshold),
    'pixelmatchThreshold',
  );
  if (blobDelta < 0 || blobDelta > GOLDEN_PIXEL_OPTIONS.blobDelta) {
    throw new RangeError(`blobDelta 必须在 [0, 32] 内（调大会漏掉可见色差连通块），收到 ${blobDelta}`);
  }
  if (edgeGradientDelta < GOLDEN_PIXEL_OPTIONS.edgeGradientDelta || edgeGradientDelta > 255) {
    throw new RangeError(`edgeGradientDelta 必须在 [8, 255] 内（调小会涂白更多非边缘像素而放宽门），收到 ${edgeGradientDelta}`);
  }
  if (!(pixelmatchThreshold > 0) || pixelmatchThreshold > GOLDEN_PIXEL_OPTIONS.pixelmatchThreshold) {
    throw new RangeError(`pixelmatchThreshold 必须在 (0, 0.12] 内（调大会降低 pixelmatch 灵敏度），收到 ${pixelmatchThreshold}`);
  }

  return Object.freeze({
    paintMax,
    blobMax,
    inkMax,
    inkMassMax,
    boxTolerancePx,
    tolerance: boxTolerancePx,
    blobDelta,
    edgeGradientDelta,
    pixelmatchThreshold,
  });
}

function assertPngLike(png, label) {
  const isTyped = png && png.data && (png.data instanceof Uint8Array || png.data instanceof Uint8ClampedArray);
  if (!isTyped || !Number.isInteger(png.width) || !Number.isInteger(png.height)
    || png.width <= 0 || png.height <= 0 || png.data.length < png.width * png.height * 4) {
    throw new TypeError(`${label} 必须是 { width, height, data: Uint8Array|Uint8ClampedArray } 且 data 长度 >= width*height*4 的 PNG-like 对象`);
  }
}

function clonePng(png) {
  const data = new Uint8ClampedArray(png.width * png.height * 4);
  data.set(png.data.subarray ? png.data.subarray(0, data.length) : Array.from(png.data).slice(0, data.length));
  return { width: png.width, height: png.height, data };
}

function toNodeArray(input, label) {
  if (Array.isArray(input)) return input;
  if (input && Array.isArray(input.nodes)) return input.nodes;
  throw new TypeError(`${label} 必须是节点数组或含 nodes 数组的对象`);
}

function fillWhiteRect(png, rect, pad = 0) {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const yStart = Math.max(0, ry - pad);
  const yEnd = Math.min(png.height, ry + rh + pad);
  const xStart = Math.max(0, rx - pad);
  const xEnd = Math.min(png.width, rx + rw + pad);
  let count = 0;
  for (let py = yStart; py < yEnd; py += 1) {
    for (let px = xStart; px < xEnd; px += 1) {
      const at = (py * png.width + px) * 4;
      png.data[at] = 255;
      png.data[at + 1] = 255;
      png.data[at + 2] = 255;
      png.data[at + 3] = 255;
      count += 1;
    }
  }
  return count;
}

function maxRgbDelta(data, atA, dataB, atB) {
  return Math.max(
    Math.abs(data[atA] - dataB[atB]),
    Math.abs(data[atA + 1] - dataB[atB + 1]),
    Math.abs(data[atA + 2] - dataB[atB + 2]),
  );
}

/**
 * 与 render-golden.mjs 完全同口径的 paint / 最大连通块计算。
 * 顺序严格对齐官方：① textRects 涂白（pad=1，来自 opts.golden / opts.maskNodes / opts.textRects 或空）
 * → ② `--mask` 路径节点 rect 涂白（无 pad）→ ③ expected 右/下邻梯度 > edgeGradientDelta 的双侧像素
 * 在两边涂白 → ④ pixelmatch(threshold=pixelmatchThreshold) 得 diffPixels 与 paint=diffPixels/(W*H)
 * → ⑤ 非 edge 像素上 maxRGBDelta > blobDelta 的 4-连通块最大值 largest。
 *
 * @param {object} actualPng 候选图 PNG-like
 * @param {object} expectedPng 参考图 PNG-like
 * @param {object} [opts] { pixelmatch, golden | nodes | maskNodes, textRects, masks, threshold/paintMax, blob/blobMax, blobDelta, edgeGradientDelta, pixelmatchThreshold }
 */
export function computePaintBlob(actualPng, expectedPng, opts = {}) {
  assertPngLike(actualPng, 'actualPng');
  assertPngLike(expectedPng, 'expectedPng');
  if (actualPng.width !== expectedPng.width || actualPng.height !== expectedPng.height) {
    throw new RangeError(`尺寸不一致: ${actualPng.width}x${actualPng.height} vs ${expectedPng.width}x${expectedPng.height}`);
  }
  if (typeof opts.pixelmatch !== 'function') {
    throw new TypeError('computePaintBlob 需要通过 opts.pixelmatch 传入 pixelmatch 函数（本模块保持零外部依赖）');
  }

  const thresholds = resolveThresholds(opts);
  const W = actualPng.width;
  const H = actualPng.height;
  const actual = clonePng(actualPng);
  const expected = clonePng(expectedPng);

  // ① 文本片段遮罩（官方无条件执行，读取 --golden 表的 textRects）
  let textMaskedPixels = 0;
  const explicitRects = Array.isArray(opts.textRects) ? opts.textRects : null;
  const maskSource = opts.maskNodes || opts.golden || opts.nodes || null;
  const textRectList = [];
  if (explicitRects) {
    for (const rect of explicitRects) if (Array.isArray(rect)) textRectList.push(rect);
  } else if (maskSource) {
    const list = Array.isArray(maskSource) ? maskSource : maskSource.nodes;
    if (Array.isArray(list)) {
      for (const node of list) {
        for (const rect of (node && node.textRects) || []) {
          if (Array.isArray(rect)) textRectList.push(rect);
        }
      }
    }
  }
  for (const rect of textRectList) textMaskedPixels += fillWhiteRect(actual, rect, 1);
  if (textRectList.length) {
    for (const rect of textRectList) fillWhiteRect(expected, rect, 1);
  }

  // ② `--mask <path>` 整节点盒遮罩（render-golden.mjs:343-360，无 pad）
  const masks = Array.isArray(opts.masks) ? opts.masks : [];
  if (masks.length && maskSource) {
    const list = Array.isArray(maskSource) ? maskSource : (maskSource.nodes || []);
    for (const nodePath of masks) {
      const node = list.find((entry) => entry && entry.path === nodePath);
      if (!node || !Array.isArray(node.rect)) continue;
      fillWhiteRect(actual, node.rect, 0);
      fillWhiteRect(expected, node.rect, 0);
    }
  }

  // ③ 强梯度边缘涂白：只根据（文本遮罩后的）expected 计算，标中像素与其右/下邻居
  const edge = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const index = y * W + x;
      const at = index * 4;
      if (x + 1 < W) {
        const next = index + 1;
        const other = next * 4;
        if (maxRgbDelta(expected.data, at, expected.data, other) > thresholds.edgeGradientDelta) {
          edge[index] = 1;
          edge[next] = 1;
        }
      }
      if (y + 1 < H) {
        const next = index + W;
        const other = next * 4;
        if (maxRgbDelta(expected.data, at, expected.data, other) > thresholds.edgeGradientDelta) {
          edge[index] = 1;
          edge[next] = 1;
        }
      }
    }
  }
  let edgeMaskedCount = 0;
  for (let index = 0; index < edge.length; index += 1) {
    if (!edge[index]) continue;
    edgeMaskedCount += 1;
    const at = index * 4;
    for (const png of [actual, expected]) {
      png.data[at] = 255;
      png.data[at + 1] = 255;
      png.data[at + 2] = 255;
      png.data[at + 3] = 255;
    }
  }

  // ④ pixelmatch：官方只传 { threshold: 0.12 }，includeAA 保持默认 false
  const diffData = new Uint8ClampedArray(W * H * 4);
  const diffPixels = opts.pixelmatch(actual.data, expected.data, diffData, W, H, {
    threshold: thresholds.pixelmatchThreshold,
  });
  if (!Number.isInteger(diffPixels) || diffPixels < 0 || diffPixels > W * H) {
    throw new RangeError(`pixelmatch 返回值非法（须为 [0, ${W * H}] 整数，收到 ${String(diffPixels)}），拒绝据此判门`);
  }
  const paint = diffPixels / (W * H);

  // ⑤ 4 连通块：跳过 edge[i]，比较涂白后两张图的最大 RGB 通道差 > blobDelta
  const diffMask = new Uint8Array(W * H);
  for (let i = 0; i < diffMask.length; i += 1) {
    if (edge[i]) continue;
    if (maxRgbDelta(actual.data, i * 4, expected.data, i * 4) > thresholds.blobDelta) diffMask[i] = 1;
  }
  let largest = 0;
  const seen = new Uint8Array(diffMask.length);
  const stack = [];
  for (let start = 0; start < diffMask.length; start += 1) {
    if (!diffMask[start] || seen[start]) continue;
    let size = 0;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const index = stack.pop();
      size += 1;
      const x = index % W;
      const y = (index - x) / W;
      if (x > 0 && diffMask[index - 1] && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
      if (x + 1 < W && diffMask[index + 1] && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
      if (y > 0 && diffMask[index - W] && !seen[index - W]) { seen[index - W] = 1; stack.push(index - W); }
      if (y + 1 < H && diffMask[index + W] && !seen[index + W]) { seen[index + W] = 1; stack.push(index + W); }
    }
    if (size > largest) largest = size;
  }

  const paintPass = paint <= thresholds.paintMax;
  const blobPass = largest <= thresholds.blobMax;
  return {
    paint,
    ratio: paint,
    largest,
    paintPass,
    blobPass,
    diffPixels,
    changed: diffPixels,
    edgeMaskedCount,
    textMaskedCount: textRectList.length,
    textMaskedPixels,
    thresholds: {
      paintMax: thresholds.paintMax,
      blobMax: thresholds.blobMax,
      blobDelta: thresholds.blobDelta,
      edgeGradientDelta: thresholds.edgeGradientDelta,
      pixelmatchThreshold: thresholds.pixelmatchThreshold,
    },
    pass: paintPass && blobPass,
  };
}

export function centroidOf(png, rects) {
  assertPngLike(png, 'png');
  let weight = 0;
  let sumX = 0;
  let sumY = 0;
  for (const rect of rects || []) {
    const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
    const tally = new Map();
    for (let py = Math.max(0, ry); py < Math.min(png.height, ry + rh); py += 1) {
      for (let px = Math.max(0, rx); px < Math.min(png.width, rx + rw); px += 1) {
        const at = (py * png.width + px) * 4;
        const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
        tally.set(key, (tally.get(key) || 0) + 1);
      }
    }
    let bgKey = 0;
    let bgCount = -1;
    for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
    const bg = [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
    for (let py = Math.max(0, ry); py < Math.min(png.height, ry + rh); py += 1) {
      for (let px = Math.max(0, rx); px < Math.min(png.width, rx + rw); px += 1) {
        const at = (py * png.width + px) * 4;
        const delta = maxRgbDelta(png.data, at, bgToData(bg), 0);
        if (delta <= 12) continue;
        weight += delta;
        sumX += delta * (px + 0.5);
        sumY += delta * (py + 0.5);
      }
    }
  }
  return weight > 0 ? [sumX / weight, sumY / weight, weight] : [0, 0, 0];
}

function bgToData(bg) {
  return [bg[0], bg[1], bg[2], 255];
}

export function profileOf(png, rect, axis) {
  assertPngLike(png, 'png');
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return new Float64Array(0);
  const size = axis === 'x' ? x1 - x0 : y1 - y0;
  const out = new Float64Array(size);
  const base = axis === 'x' ? x0 : y0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const weight = 255 * 3 - (png.data[at] + png.data[at + 1] + png.data[at + 2]);
      out[(axis === 'x' ? x : y) - base] += weight;
    }
  }
  let mean = 0;
  for (const value of out) mean += value / size;
  for (let index = 0; index < size; index += 1) out[index] -= mean;
  return out;
}

function rawProfileOf(png, rect, axis) {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return new Float64Array(0);
  const size = axis === 'x' ? x1 - x0 : y1 - y0;
  const out = new Float64Array(size);
  const base = axis === 'x' ? x0 : y0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const weight = 255 * 3 - (png.data[at] + png.data[at + 1] + png.data[at + 2]);
      out[(axis === 'x' ? x : y) - base] += weight;
    }
  }
  return out;
}

export function profileCost(want, have, shift) {
  if (!want.length) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let index = 0; index < want.length; index += 1) {
    const other = index + shift;
    const value = other >= 0 && other < have.length ? have[other] : 0;
    sum += Math.abs(want[index] - value);
  }
  return sum / want.length;
}

export function bestShift(want, have) {
  if (!want.length || !have.length) return 0;
  let best = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let shift = -4; shift <= 4; shift += 1) {
    const cost = profileCost(want, have, shift);
    if (cost < bestCost) { bestCost = cost; best = shift; }
  }
  const left = profileCost(want, have, best - 1);
  const right = profileCost(want, have, best + 1);
  const curvature = left - 2 * bestCost + right;
  const refine = curvature > 1e-9 ? (0.5 * (left - right)) / curvature : 0;
  return best + Math.max(-0.5, Math.min(0.5, refine));
}

/**
 * 墨迹剖面位移（render-golden.mjs:245-267）。
 * 签名兼容三种调用：
 *   computeInkShift(goldenOrRenderTable, actualPng, { referencePng, ...opts }) —— 标准形式
 *   computeInkShift(referencePng, actualPng, goldenOrRenderTable, opts) —— 显式给参考图位置参数
 *   computeInkShift(golden, boxesOrNodes, { referencePng, actualPng, ...opts }) —— 用第 2 个参数 boxesOrNodes 作 textRects 表
 * `boxesOrNodes` 是提供 `textRects` 的表：对齐官方 `render-golden.mjs` 应传 `--golden` 传入的同一张表；
 * 若希望真实检查 DOM/候选文字落点（而不是像 `conformance-typora` 传 runtime 表那样恒为 0），
 * 调用方应传带 `textRects` 的黄金盒表或候选节点表，并通过 `opts.textRectsSource` 记录来源。
 */
export function computeInkShift(arg1, arg2, arg3, arg4) {
  let goldenLike;
  let expectedPng;
  let actualPng;
  let opts;
  if (arg1 && arg1.data && arg2 && arg2.data) {
    // (referencePng, actualPng, goldenOrBoxes, opts)
    expectedPng = arg1;
    actualPng = arg2;
    goldenLike = arg3;
    opts = arg4 || {};
  } else if (arg2 && arg2.data) {
    // (goldenOrBoxes, actualPng, { referencePng, ...opts })
    goldenLike = arg1;
    actualPng = arg2;
    opts = arg3 || {};
    expectedPng = opts.referencePng || opts.expectedPng || null;
  } else {
    // (golden, boxesOrNodes, { referencePng, actualPng, ...opts })
    goldenLike = arg2 || arg1;
    opts = (arg3 && typeof arg3 === 'object') ? arg3 : (arg4 || {});
    expectedPng = opts.referencePng || opts.expectedPng || null;
    actualPng = opts.actualPng || opts.candidatePng || null;
  }
  if (!expectedPng || !actualPng) {
    throw new TypeError('computeInkShift 缺少参考图/候选图：请传 opts.referencePng 与 opts.actualPng，或直接传 PNG 位置参数');
  }
  assertPngLike(actualPng, 'actualPng');
  assertPngLike(expectedPng, 'referencePng');
  if (actualPng.width !== expectedPng.width || actualPng.height !== expectedPng.height) {
    throw new RangeError('actualPng 与 referencePng 尺寸不一致');
  }
  const thresholds = resolveThresholds(opts);
  const enabled = opts.text !== undefined ? Boolean(opts.text) : true;
  const nodes = goldenLike
    ? (Array.isArray(goldenLike) ? goldenLike : (Array.isArray(goldenLike.nodes) ? goldenLike.nodes : []))
    : [];

  let shiftWorst = 0;
  let shiftTotal = 0;
  let shiftWorstAt = '';
  let centroidWorst = 0;
  const samples = [];
  if (enabled) {
    for (const node of nodes) {
      for (const rect of (node && node.textRects) || []) {
        const wantProfX = profileOf(expectedPng, rect, 'x');
        const haveProfX = profileOf(actualPng, rect, 'x');
        const wantProfY = profileOf(expectedPng, rect, 'y');
        const haveProfY = profileOf(actualPng, rect, 'y');
        const wantC = centroidOf(expectedPng, [rect]);
        const haveC = centroidOf(actualPng, [rect]);
        const sameProfile = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
        const identicalProfiles = sameProfile(rawProfileOf(expectedPng, rect, 'x'), rawProfileOf(actualPng, rect, 'x'))
          && sameProfile(rawProfileOf(expectedPng, rect, 'y'), rawProfileOf(actualPng, rect, 'y'));
        const profileAllZero = (p) => p.length === 0 || p.every((v) => v === 0);
        const bothFlat = profileAllZero(wantProfX) && profileAllZero(haveProfX)
          && profileAllZero(wantProfY) && profileAllZero(haveProfY);
        let dx;
        let dy;
        if (identicalProfiles) {
          dx = 0;
          dy = 0;
        } else if (bothFlat) {
          dx = -4;
          dy = -4;
        } else {
          dx = bestShift(wantProfX, haveProfX);
          dy = bestShift(wantProfY, haveProfY);
        }
        if (wantC[2] > 0 && haveC[2] > 0) {
          centroidWorst = Math.max(centroidWorst, Math.abs(haveC[0] - wantC[0]), Math.abs(haveC[1] - wantC[1]));
        }
        shiftTotal += Math.abs(dx) + Math.abs(dy);
        const worst = Math.max(Math.abs(dx), Math.abs(dy));
        if (worst > shiftWorst) {
          shiftWorst = worst;
          shiftWorstAt = ' @' + (node.path || '') + ' Δ(' + dx.toFixed(2) + ',' + dy.toFixed(2) + ')';
        }
        samples.push({ path: node.path || '', dx, dy, worst });
      }
    }
  }
  const value = enabled ? shiftWorst : null;
  return {
    enabled,
    shiftWorst,
    shiftTotal,
    shiftWorstAt,
    centroidWorst,
    ink: value,
    samples,
    pass: !enabled || shiftWorst <= thresholds.inkMax,
  };
}

function optsFrom(value) {
  return value && typeof value === 'object' && !value.data ? value : null;
}

/**
 * 与 tools/ink-mass.mjs:12-68 逐行等价的背景色估计。
 * 注意 `ring` 用入参未取整的 `rw/rh` 计算，而带盒 `x0..y1` 用 `Math.round(rect)`。
 */
export function inkBackgroundOf(png, rect) {
  assertPngLike(png, 'png');
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return [0, 0, 0];
  const ring = Math.max(2, Math.min(8, Math.round(Math.min(rw, rh) / 4)));
  const ox0 = Math.max(0, x0 - ring);
  const oy0 = Math.max(0, y0 - ring);
  const ox1 = Math.min(png.width, x1 + ring);
  const oy1 = Math.min(png.height, y1 + ring);
  const W = png.width;
  const inRing = (x, y) => x >= ox0 && x < ox1 && y >= oy0 && y < oy1
    && !(x >= x0 && x < x1 && y >= y0 && y < y1);
  let ringPixels = 0;
  for (let y = oy0; y < oy1; y += 1) {
    for (let x = ox0; x < ox1; x += 1) if (inRing(x, y)) ringPixels += 1;
  }
  if (ringPixels < 8) {
    const tally = new Map();
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const at = (y * W + x) * 4;
        const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
        tally.set(key, (tally.get(key) || 0) + 1);
      }
    }
    let bgKey = 0;
    let bgCount = -1;
    for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
    return [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
  }

  const seen = new Uint8Array(W * png.height);
  const stack = [];
  let bestKey = 0;
  let bestDom = -1;
  let bestSize = -1;
  for (let sy = oy0; sy < oy1; sy += 1) {
    for (let sx = ox0; sx < ox1; sx += 1) {
      const sIdx = sy * W + sx;
      if (!inRing(sx, sy) || seen[sIdx]) continue;
      const tally = new Map();
      let size = 0;
      stack.length = 0;
      stack.push(sIdx);
      seen[sIdx] = 1;
      while (stack.length) {
        const cur = stack.pop();
        const cx = cur % W;
        const cy = Math.floor(cur / W);
        size += 1;
        const at = cur * 4;
        const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
        tally.set(key, (tally.get(key) || 0) + 1);
        if (cx - 1 >= ox0 && inRing(cx - 1, cy)) {
          const ni = cur - 1;
          if (!seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
        if (cx + 1 < ox1 && inRing(cx + 1, cy)) {
          const ni = cur + 1;
          if (!seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
        if (cy - 1 >= oy0 && inRing(cx, cy - 1)) {
          const ni = cur - W;
          if (!seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
        if (cy + 1 < oy1 && inRing(cx, cy + 1)) {
          const ni = cur + W;
          if (!seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
      }
      let domKey = 0;
      let domCount = -1;
      for (const [key, count] of tally) if (count > domCount) { domCount = count; domKey = key; }
      if (size > bestSize || (size === bestSize && domCount > bestDom)) {
        bestSize = size;
        bestDom = domCount;
        bestKey = domKey;
      }
    }
  }
  return [(bestKey >> 16) & 255, (bestKey >> 8) & 255, bestKey & 255];
}

/** 与 tools/ink-mass.mjs:70-87 逐行等价：带内 RGB 三通道平均偏差 > 8（严格）的像素累加该均值。 */
export function inkMassOf(png, rect) {
  assertPngLike(png, 'png');
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return 0;
  const bg = inkBackgroundOf(png, rect);
  let mass = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const delta = (
        Math.abs(png.data[at] - bg[0])
        + Math.abs(png.data[at + 1] - bg[1])
        + Math.abs(png.data[at + 2] - bg[2])
      ) / 3;
      if (delta > 8) mass += delta;
    }
  }
  return mass;
}

const SEP = String.fromCharCode(0);

function buildShapeScaleMap(shape, shapeScale) {
  const map = new Map();
  if (shapeScale instanceof Map) {
    for (const [key, value] of shapeScale) {
      const num = Number(value);
      if (Number.isFinite(num)) map.set(String(key), num);
    }
  } else if (shapeScale && typeof shapeScale === 'object') {
    for (const [key, value] of Object.entries(shapeScale)) {
      const num = Number(value);
      if (Number.isFinite(num)) map.set(key, num);
    }
  }
  for (const entry of shape || []) {
    if (!entry) continue;
    const scale = Number(entry.scale);
    if (Number.isFinite(scale)) {
      map.set(String(entry.path) + SEP + String(entry.text || ''), scale);
    }
  }
  return map;
}

/**
 * 墨迹重量比统计（render-golden.mjs:282-338 + ink-mass.mjs）。
 * 行带**只**来自黄金 `golden`（对应官方 `goldenInk` 读 `golden/<case>.json`）的 `node.lines`；
 * 输入的 `referencePng` / `actualPng` 必须是**未做 textRects 遮罩、未做边缘涂白的原始图**（官方 :316-317 在 :339 之前）。
 * 支持两种调用：
 *   computeInkMass(golden, actualPng, referencePng, opts)
 *   computeInkMass({ golden, actualPng, referencePng, shape, shapeScale, text, inkMassOf, inkMassMax, ... })
 */
export function computeInkMass(arg1, arg2, arg3, arg4) {
  let golden;
  let actualPng;
  let referencePng;
  let opts;
  if (arg1 && arg1.data) {
    throw new TypeError('computeInkMass 参数顺序为 (golden, actualPng, referencePng, opts) 或单对象 { golden, actualPng, referencePng, ... }');
  }
  if (arg1 && !Array.isArray(arg1) && arg1.golden && arg1.actualPng) {
    opts = arg1;
    golden = opts.golden;
    actualPng = opts.actualPng;
    referencePng = opts.referencePng;
  } else {
    golden = arg1;
    actualPng = arg2;
    referencePng = arg3;
    opts = arg4 || {};
  }
  assertPngLike(actualPng, 'actualPng');
  assertPngLike(referencePng, 'referencePng');
  if (actualPng.width !== referencePng.width || actualPng.height !== referencePng.height) {
    throw new RangeError('actualPng 与 referencePng 尺寸不一致');
  }

  const thresholds = resolveThresholds(opts);
  const enabled = opts.text !== undefined ? Boolean(opts.text) : true;
  const massOf = typeof opts.inkMassOf === 'function' ? opts.inkMassOf : inkMassOf;
  const nodes = golden
    ? (Array.isArray(golden) ? golden : (Array.isArray(golden.nodes) ? golden.nodes : []))
    : [];
  const shapeScale = buildShapeScaleMap(opts.shape, opts.shapeScale);

  let inkMassWorst = 0;
  let inkMassWorstAt = '';
  let inkMassSkippedWorst = 0;
  let inkMassSkippedAt = '';
  const inkMassRows = [];
  let evaluatedBands = 0;
  let skippedLowMassBands = 0;

  if (enabled) {
    for (const node of nodes) {
      const style = (node && node.style) || {};
      const size = Number.parseFloat(String(style.fontSize || '16px')) || 16;
      for (const line of (node && node.lines) || []) {
        const width = Number(line && line.width);
        const baseline = Number(line && line.baseline);
        if (!(width > 0) || !Number.isFinite(baseline)) continue;
        const band = {
          path: node.path,
          text: String(line.text || '').slice(0, 24),
          fullText: String(line.text || ''),
          opacity: Number.parseFloat(String(style.opacity ?? 1)),
          rect: [Number(line.x) - 1, baseline - size * 1.1, width + 2, size * 1.5],
        };
        const want = massOf(referencePng, band.rect);
        const have = massOf(actualPng, band.rect);
        if (!(want > INK_MASS_MIN_WANT)) { skippedLowMassBands += 1; continue; }
        evaluatedBands += 1;
        const ratio = have / want;
        const scale = shapeScale.get(band.path + SEP + band.fullText);
        const skip = band.opacity < 1
          ? '组透明度'
          : (Number.isFinite(scale) && Math.abs(scale - 1) > 0.01 ? '行宽差' : null);
        inkMassRows.push({
          path: band.path,
          text: band.text,
          want: Math.round(want),
          have: Math.round(have),
          ratio: Math.round(ratio * 1000) / 1000,
          skip,
        });
        const delta = Math.abs(ratio - 1);
        if (skip) {
          if (delta > inkMassSkippedWorst) {
            inkMassSkippedWorst = delta;
            inkMassSkippedAt = ' @' + band.path + ' ×' + ratio.toFixed(3) + '（' + skip + '）';
          }
          continue;
        }
        if (delta > inkMassWorst) {
          inkMassWorst = delta;
          inkMassWorstAt = ' @' + band.path + ' ×' + ratio.toFixed(3) + '「' + band.text + '」';
        }
      }
    }
  }

  return {
    enabled,
    inkMassWorst,
    inkMassWorstAt,
    inkMassSkippedWorst,
    inkMassSkippedAt,
    evaluatedBands,
    skippedLowMassBands,
    rows: inkMassRows,
    inkMass: enabled ? inkMassRows : [],
    pass: !enabled || inkMassWorst <= thresholds.inkMassMax,
  };
}

function isComparableBox(node) {
  return Boolean(node) && typeof node.path === 'string' && !node.path.includes('::') && Array.isArray(node.layout);
}

function lineTextsOf(node) {
  return ((node && node.lines) || []).map((line) => (line && line.text));
}

function joinLines(lines) {
  return lines.join(String.fromCharCode(0));
}

function round2(value) {
  return Number(Number(value).toFixed(2));
}

/**
 * 盒树与断行文本比较：对齐 conformance-typora.mjs:61-89 的 `compareBoxes`，
 * 但盒容差固定使用 audit 更严的 `<= boxTolerancePx`（默认 0.5px，`delta <= tolerancePx` 为 pass）。
 * - `0 < delta <= tolerancePx` 与 `tolerancePx < delta <= 3` 分桶统计；
 * - `tolerancePx < delta <= 3` 的条目**全部**列入 `legacy3pxWouldPass` 数组（在基线 3px 容差下会被洗绿）；
 * - `onlyReference` / `onlyAdapted` 同时提供计数（兼容官方 `onlyReference + onlyAdapted > 0`）与路径明细数组；
 * - `textMismatches` 按 `lines.map(l => l.text).join("\u0000")` 比较断行序列，明细放 `textMismatchDetails`。
 *
 * 返回字段：`compared, mismatches, maxDelta, maxDeltaExact, onlyReference, onlyAdapted, textMismatches,
 * legacy3pxWouldPass, mismatchDetails, textMismatchDetails, onlyReferencePaths, onlyAdaptedPaths, pass`。
 * 其中 `onlyReference` 与 `onlyAdapted` 为**数值计数**（与官方一致），对应数组放在 `*Paths`。
 */
export function compareBoxTree(goldenBoxes, candidateBoxes, tolerancePx = GOLDEN_THRESHOLDS.boxTolerancePx) {
  let tol = tolerancePx;
  if (tol && typeof tol === 'object') tol = tol.tolerancePx ?? tol.boxTolerancePx ?? GOLDEN_THRESHOLDS.boxTolerancePx;
  tol = assertFiniteNumber(tol, 'tolerancePx');
  if (tol < 0 || tol > GOLDEN_THRESHOLDS.boxTolerancePx) {
    throw new RangeError(`盒容差必须在 [0, ${GOLDEN_THRESHOLDS.boxTolerancePx}] 内（禁止放宽到基线 3px），收到 ${tol}`);
  }

  const goldenNodes = toNodeArray(goldenBoxes, 'goldenBoxes');
  const candidateNodes = toNodeArray(candidateBoxes, 'candidateBoxes');
  const byPath = new Map();
  const duplicateCandidatePaths = [];
  for (const node of candidateNodes) {
    if (!node || typeof node.path !== 'string') continue;
    byPath.set(node.path, node);
  }
  {
    const seenCandidate = new Set();
    for (const node of candidateNodes) {
      if (!isComparableBox(node)) continue;
      if (seenCandidate.has(node.path)) duplicateCandidatePaths.push(node.path);
      seenCandidate.add(node.path);
    }
  }
  const duplicateGoldenPaths = [];
  {
    const seenGolden = new Set();
    for (const node of goldenNodes) {
      if (!isComparableBox(node)) continue;
      if (seenGolden.has(node.path)) duplicateGoldenPaths.push(node.path);
      seenGolden.add(node.path);
    }
  }

  let compared = 0;
  let mismatches = 0;
  let maxDelta = 0;
  let maxDeltaExact = 0;
  let textMismatches = 0;
  const want = new Set();
  const legacy3pxWouldPass = [];
  const mismatchDetails = [];
  const textMismatchDetails = [];
  const onlyReferencePaths = [];
  let withinTolerancePositive = 0;

  const seenGoldenForCompare = new Set();
  for (const node of goldenNodes) {
    if (!isComparableBox(node)) continue;
    if (seenGoldenForCompare.has(node.path)) continue;
    seenGoldenForCompare.add(node.path);
    want.add(node.path);
    const got = byPath.get(node.path);
    if (!got || !Array.isArray(got.layout)) {
      onlyReferencePaths.push(node.path);
      continue;
    }
    compared += 1;
    let delta = 0;
    const axisDeltas = [];
    let layoutInvalid = false;
    for (let i = 0; i < 4; i += 1) {
      const wantV = node.layout[i];
      const gotV = got.layout[i];
      const invalid = typeof wantV !== 'number' || !Number.isFinite(wantV)
        || typeof gotV !== 'number' || !Number.isFinite(gotV);
      if (invalid) layoutInvalid = true;
      const d = invalid ? 0 : Math.abs(wantV - gotV);
      axisDeltas.push(d);
      delta = Math.max(delta, d);
    }
    if (layoutInvalid) {
      mismatches += 1;
      mismatchDetails.push({
        path: node.path,
        delta: Number.POSITIVE_INFINITY,
        deltaRounded: Number.POSITIVE_INFINITY,
        axisDeltas,
        want: node.layout.slice(0, 4),
        got: got.layout.slice(0, 4),
        invalidLayout: true,
      });
      maxDeltaExact = Number.POSITIVE_INFINITY;
      maxDelta = Number.POSITIVE_INFINITY;
      const wantLines = joinLines(lineTextsOf(node));
      const gotLines = joinLines(lineTextsOf(got));
      if (wantLines !== gotLines) {
        textMismatches += 1;
        textMismatchDetails.push({
          path: node.path,
          want: lineTextsOf(node),
          got: lineTextsOf(got),
        });
      }
      continue;
    }
    if (delta > maxDeltaExact) maxDeltaExact = delta;
    const roundedDelta = round2(delta);
    if (roundedDelta > maxDelta) maxDelta = roundedDelta;

    if (delta > tol) {
      mismatches += 1;
      mismatchDetails.push({
        path: node.path,
        delta,
        deltaRounded: roundedDelta,
        axisDeltas,
        want: node.layout.slice(0, 4),
        got: got.layout.slice(0, 4),
      });
      if (delta <= LEGACY_BOX_TOLERANCE_PX) {
        legacy3pxWouldPass.push({
          path: node.path,
          delta,
          deltaRounded: roundedDelta,
          axisDeltas,
        });
      }
    } else if (delta > 0) {
      withinTolerancePositive += 1;
    }

    const wantLines = joinLines(lineTextsOf(node));
    const gotLines = joinLines(lineTextsOf(got));
    if (wantLines !== gotLines) {
      textMismatches += 1;
      textMismatchDetails.push({
        path: node.path,
        want: lineTextsOf(node),
        got: lineTextsOf(got),
      });
    }
  }

  const onlyAdaptedPaths = [];
  for (const node of candidateNodes) {
    if (!isComparableBox(node)) continue;
    if (!want.has(node.path)) onlyAdaptedPaths.push(node.path);
  }

  const onlyReferenceCount = want.size - compared;
  const onlyAdaptedCount = onlyAdaptedPaths.length;
  const structureMismatches = onlyReferenceCount + onlyAdaptedCount;
  const pass = mismatches === 0 && textMismatches === 0 && structureMismatches === 0
    && duplicateGoldenPaths.length === 0 && duplicateCandidatePaths.length === 0;

  return {
    tolerance: tol,
    tolerancePx: tol,
    compared,
    mismatches,
    rects: mismatches,
    maxDelta,
    maxDeltaExact,
    maxBoxDeltaPx: maxDelta,
    withinTolerancePositive,
    textMismatches,
    text: textMismatches,
    onlyReference: onlyReferenceCount,
    onlyAdapted: onlyAdaptedCount,
    onlyReferencePaths,
    onlyAdaptedPaths,
    structureMismatches,
    mismatchDetails,
    textMismatchDetails,
    legacy3pxWouldPass,
    legacy3pxWouldPassCount: legacy3pxWouldPass.length,
    duplicateCandidatePaths,
    duplicateGoldenPaths,
    pass,
  };
}

/**
 * 官方 render-golden 在 `--golden` 传运行时表（conformance 口径）与传黄金/候选盒表（带 textRects）时的
 * `textRects` 来源选择。`mode` 支持：
 *  - `'conformance'`（默认，对齐 `conformance-typora.mjs`）：ink 的 textRects 与 paint 的 textRects 遮罩
 *    来自 `renderTable`（即 candidateBoxes 对应的运行时表；官方此处常为空），inkMass 行带仍来自 `golden.nodes`。
 *  - `'golden'`：textRects 遮罩与 ink 位移剖面都来自黄金 `golden`（`golden.nodes`），适合直接拿候选 DOM
 *    盒/截图对拍黄金，且能真实测出文字位移（不会像传 runtime 表那样 ink 恒为 0）。
 *  - `'candidate'`：textRects 来自 `candidateBoxes.nodes`（若候选表带 `textRects`）。
 * 也可传 `opts.textRectsNodes` / `opts.textRectsSource` 显式指定。
 */
export function assertMode(mode) {
  if (mode === undefined || mode === null) return 'golden';
  if (typeof mode !== 'string' || mode === '') {
    throw new RangeError(`mode 非法: ${String(mode)}（须为 'conformance' | 'golden' | 'candidate'，空串/非字符串拒绝降级）`);
  }
  return mode;
}

export function resolveModeTextSource(mode, golden, candidateBoxes, opts = {}) {
  const m = assertMode(mode);
  if (Array.isArray(opts.textRectsNodes)) return { label: 'explicit', nodes: opts.textRectsNodes };
  if (m === 'golden' || m === 'chrome-golden') {
    return { label: 'golden', nodes: (golden && golden.nodes) || [] };
  }
  if (m === 'candidate' || m === 'candidate-table') {
    const list = candidateBoxes ? (Array.isArray(candidateBoxes) ? candidateBoxes : candidateBoxes.nodes || []) : [];
    return { label: 'candidate', nodes: list };
  }
  if (m === 'conformance' || m === 'typora-conformance') {
    const list = candidateBoxes ? (Array.isArray(candidateBoxes) ? candidateBoxes : candidateBoxes.nodes || []) : [];
    return { label: 'candidate-table(conformance --golden)', nodes: list };
  }
  throw new RangeError(`未知 mode: ${String(mode)}（支持 'conformance' | 'golden' | 'candidate'）`);
}

/**
 * 汇总评估：对齐 `render-golden.mjs` 的像素/墨迹/墨重口径 + `conformance-typora.mjs` 的判定项 + audit H4 盒门。
 *
 * @param {object} input
 *  - golden: 黄金 JSON `{ viewport, nodes, ... }`（墨重行带与结构参考的来源；`mode:'golden'` 时也是 textRects 来源）
 *  - referencePng / expectedPng: 原版 Chrome 参考图 PNG-like
 *  - actualPng: 候选图 PNG-like
 *  - candidateBoxes: 候选盒表 `{ nodes }` 或节点数组（可选；不传则跳过盒/结构/断行检查并记 reasons 提示 missing-boxes，除非 `requireBoxes:false`）
 *  - pixelmatch: pixelmatch 函数（必传，保持本模块零外部依赖）
 *  - shape / shapeScale: 渲染页产出的行宽 shaping 记录（用于 `inkMass` 的「行宽差」skip）
 *  - mode: `'golden'`（默认，audit 安全口径：textRects 取黄金 `golden.nodes`，ink 位移真实生效）|
 *    `'conformance'`（官方 `conformance-typora` 口径：textRects 取 `candidateBoxes`；官方 runtime 表无
 *    `textRects` 时 `ink` 与文字 `mask` 失效——远端实测 1.2px 纯文字 transform 位移会被该模式漏放！）
 *    | `'candidate'`（textRects 取候选表）
 *  - text: 是否启用文字检查（默认 true；官方 `render-golden` 默认 `--no-text`，`conformance-typora` 传 `--text`）
 *  - errors / pageErrors: 页面运行错误数组（非空判 fail，reason `'render-errors'`）
 *  - 阈值覆盖：paintMax/blobMax/inkMax/inkMassMax/boxTolerancePx（只接受更严值，放宽抛 RangeError）
 */
export function evaluateGolden(input) {
  if (!input || typeof input !== 'object') throw new TypeError('evaluateGolden 需要输入对象');
  const mode = assertMode(input.mode);
  const {
    golden,
    pixelmatch,
  } = input;
  const referencePng = input.referencePng || input.expectedPng;
  const actualPng = input.actualPng || input.candidatePng;
  const candidateBoxes = input.candidateBoxes || input.candidateTable || null;
  assertPngLike(referencePng, 'referencePng');
  assertPngLike(actualPng, 'actualPng');
  if (!golden || !Array.isArray(golden.nodes)) throw new TypeError('golden 必须含 nodes 数组');

  const thresholds = resolveThresholds(input);
  const textEnabled = input.text !== undefined ? Boolean(input.text) : true;
  const reasons = [];

  if (referencePng.width !== actualPng.width || referencePng.height !== actualPng.height) {
    const msg = `reference 与 candidate 尺寸不一致 (${referencePng.width}x${referencePng.height} vs ${actualPng.width}x${actualPng.height})`;
    reasons.push('dimensions');
    return {
      pass: false,
      reasons,
      warnings: [],
      metrics: {
        paint: null,
        blob: null,
        diffPixels: null,
        edgeMaskedCount: 0,
        ink: textEnabled ? null : null,
        inkMass: textEnabled ? null : null,
        maxBoxDeltaPx: null,
        rects: null,
        text: null,
        onlyReference: null,
        onlyAdapted: null,
        dimensionMismatch: msg,
      },
      thresholds,
      mode,
      textEnabled,
    };
  }

  // 1. ink 与 inkMass 必须在 textRects 遮罩/边缘涂白之前的原始图上计算（render-golden.mjs:249-338 早于 :339-393）
  const textSource = resolveModeTextSource(mode, golden, candidateBoxes, input);
  const inkResult = computeInkShift(textSource.nodes, actualPng, {
    referencePng,
    text: textEnabled,
    inkMax: thresholds.inkMax,
  });

  const shape = input.shape || [];
  const inkMassResult = computeInkMass(golden, actualPng, referencePng, {
    text: textEnabled,
    inkMassMax: thresholds.inkMassMax,
    shape,
    shapeScale: input.shapeScale,
    inkMassOf: input.inkMassOf,
  });

  // 2. paint / blob 内部按官方顺序做 textRects 遮罩 + 边缘涂白（不改动原图）
  const paintBlob = computePaintBlob(actualPng, referencePng, {
    pixelmatch,
    golden: { nodes: textSource.nodes },
    textRects: input.textRects,
    masks: input.masks,
    paintMax: thresholds.paintMax,
    blobMax: thresholds.blobMax,
    blobDelta: thresholds.blobDelta,
    edgeGradientDelta: thresholds.edgeGradientDelta,
    pixelmatchThreshold: thresholds.pixelmatchThreshold,
  });

  // 3. 盒 / 断行 / 结构
  let boxResult = null;
  if (candidateBoxes) {
    boxResult = compareBoxTree(golden, candidateBoxes, thresholds.boxTolerancePx);
  }

  // 与 conformance-typora.mjs:176-183 对齐的 reason 标签，audit 盒门 reason 仍为 'rects'（不新增歧义名）。
  if (!(paintBlob.paint <= thresholds.paintMax)) reasons.push('paint');
  if (paintBlob.largest > thresholds.blobMax) reasons.push('blob');

  // ink / inkMass 采用未四舍五入原值判门（比 conformance-typora:173-174 的先 toFixed 更严）；
  // 同时披露「若按官方 toFixed(2)/toFixed(4) 舍入是否能过」。
  const inkRounded = inkResult.enabled ? round2(inkResult.shiftWorst) : null;
  const inkMassRounded = inkMassResult.enabled ? Number(inkMassResult.inkMassWorst.toFixed(4)) : null;
  if (inkResult.enabled && inkResult.shiftWorst > thresholds.inkMax) reasons.push('ink');
  if (inkMassResult.enabled && inkMassResult.inkMassWorst > thresholds.inkMassMax) reasons.push('ink-mass');

  const errors = Array.isArray(input.errors) ? input.errors : (Array.isArray(input.pageErrors) ? input.pageErrors : []);
  if (errors.length) reasons.push('render-errors');
  if (boxResult) {
    if (boxResult.mismatches > 0) reasons.push('rects');
    if (boxResult.textMismatches > 0) reasons.push('text');
    if (boxResult.onlyReference + boxResult.onlyAdapted > 0
      || boxResult.duplicateGoldenPaths.length > 0 || boxResult.duplicateCandidatePaths.length > 0) {
      reasons.push('structure');
    }
  } else if (input.requireBoxes !== false) {
    reasons.push('missing-boxes');
  }

  const pass = reasons.length === 0;
  const metrics = {
    paint: paintBlob.paint,
    ratio: paintBlob.ratio,
    blob: paintBlob.largest,
    largest: paintBlob.largest,
    diffPixels: paintBlob.diffPixels,
    changed: paintBlob.changed,
    edgeMaskedCount: paintBlob.edgeMaskedCount,
    textMaskedCount: paintBlob.textMaskedCount,
    ink: inkResult.enabled ? inkResult.shiftWorst : null,
    shiftWorst: inkResult.enabled ? inkResult.shiftWorst : null,
    shiftTotal: inkResult.enabled ? inkResult.shiftTotal : null,
    centroidWorst: inkResult.enabled ? inkResult.centroidWorst : null,
    inkMass: inkMassResult.enabled ? inkMassResult.inkMassWorst : null,
    inkMassWorst: inkMassResult.enabled ? inkMassResult.inkMassWorst : null,
    inkMassWorstAt: inkMassResult.inkMassWorstAt,
    inkMassSkippedWorst: inkMassResult.enabled ? inkMassResult.inkMassSkippedWorst : null,
    inkMassSkippedAt: inkMassResult.inkMassSkippedAt,
    maxBoxDeltaPx: boxResult ? boxResult.maxDelta : null,
    maxDeltaExact: boxResult ? boxResult.maxDeltaExact : null,
    rects: boxResult ? boxResult.mismatches : null,
    compared: boxResult ? boxResult.compared : null,
    text: boxResult ? boxResult.textMismatches : null,
    onlyReference: boxResult ? boxResult.onlyReference : null,
    onlyAdapted: boxResult ? boxResult.onlyAdapted : null,
  };

  const warnings = [];
  if (textEnabled && textSource.nodes.every((n) => !Array.isArray(n.textRects) || n.textRects.length === 0)) {
    warnings.push('ink-textrects-empty: textRects 来源表不含任何 textRects，shiftWorst 恒为 0（官方 conformance-typora 传 runtime 表给 render-golden 时即如此）；如需墨迹位移门生效请用 mode="golden"');
  }

  return {
    pass,
    reasons,
    warnings,
    metrics,
    thresholds,
    mode,
    textEnabled,
    textRectsSource: textSource.label,
    paint: paintBlob,
    inkDetail: inkResult,
    inkMassDetail: inkMassResult,
    boxes: boxResult,
    legacyExposure: {
      legacy3pxWouldPassCount: boxResult ? boxResult.legacy3pxWouldPass.length : 0,
      inkWouldPassIfRoundedLikeOfficial: inkResult.enabled ? inkRounded <= thresholds.inkMax : null,
      inkMassWouldPassIfRoundedLikeOfficial: inkMassResult.enabled ? inkMassRounded <= thresholds.inkMassMax : null,
      inkRounded,
      inkMassRounded,
    },
    errors: [...errors],
  };
}
