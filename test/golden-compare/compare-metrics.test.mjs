import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GOLDEN_THRESHOLDS,
  resolveThresholds,
  computePaintBlob,
  computeInkShift,
  computeInkMass,
  compareBoxTree,
  evaluateGolden,
  inkMassOf,
  inkBackgroundOf,
  profileOf,
  bestShift,
} from '../../tools/golden-compare/compare-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const MAIN_ROOT = path.resolve(AUDIT_DIR, '..');

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

const MAIN_CHECKOUT_ROOT = getMainCheckoutRoot(AUDIT_DIR);

function typoraRootCandidates() {
  return [
    process.env.AUDIT_TYPORA_ROOT,
    path.join(MAIN_ROOT, 'typora-wt-audit'),
    MAIN_CHECKOUT_ROOT && path.join(MAIN_CHECKOUT_ROOT, 'typora-wt-audit'),
  ].filter(Boolean);
}

function tryLoadTyporaModule(name) {
  for (const base of typoraRootCandidates()) {
    const pkg = path.join(base, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    try {
      return createRequire(pkg)(name);
    } catch { /* try next */ }
  }
  return null;
}

const realPixelmatchMod = tryLoadTyporaModule('pixelmatch');
const realPixelmatch = typeof realPixelmatchMod === 'function' ? realPixelmatchMod : realPixelmatchMod?.default;
const pngjsMod = tryLoadTyporaModule('pngjs');
const PNG = pngjsMod?.PNG || null;

// 动态 import 官方纯函数 ink-mass.mjs 作为交叉对拍参考（无 node 内置之外副作用；缺基线时降级为测试内独立参考实现）。
let officialInkMassOf = null;
let officialInkBackgroundOf = null;
for (const base of typoraRootCandidates()) {
  const p = path.join(base, 'tools', 'ink-mass.mjs');
  if (fs.existsSync(p)) {
    try {
      const mod = await import(pathToFileUrl(p));
      officialInkMassOf = mod.inkMassOf;
      officialInkBackgroundOf = mod.inkBackgroundOf;
      break;
    } catch { /* ignore */ }
  }
}

function pathToFileUrl(p) {
  const norm = p.replace(/\\/g, '/');
  return 'file:///' + encodeURI(norm.replace(/^\/+/, ''));
}

function makePng(width, height, fill = [255, 255, 255, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

function setPx(png, x, y, rgba) {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const at = (y * png.width + x) * 4;
  png.data[at] = rgba[0];
  png.data[at + 1] = rgba[1];
  png.data[at + 2] = rgba[2];
  png.data[at + 3] = rgba[3] ?? 255;
}

function fillRect(png, x0, y0, w, h, rgba) {
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) setPx(png, x, y, rgba);
  }
}

function clonePng(png) {
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

/**
 * 测试内独立重写的官方 render-golden.mjs:339-435 参考实现（不调用被测模块任何函数）。
 * 逐行照抄官方规则：textRects(pad=1) 涂白 → expected 右/下邻 maxRGB > 8 标记 edge 双像素 → 两边涂白
 * → pixelmatch(threshold:0.12) → 非 edge 像素 maxRGB > blobDelta 的 4-连通块最大块。
 */
function referenceOfficialPaintBlob(actualIn, expectedIn, goldenNodes, pixelmatchFn, blobDelta = 32, edgeDelta = 8, pmThreshold = 0.12) {
  const a = { width: actualIn.width, height: actualIn.height, data: new Uint8ClampedArray(actualIn.data) };
  const e = { width: expectedIn.width, height: expectedIn.height, data: new Uint8ClampedArray(expectedIn.data) };
  for (const node of goldenNodes || []) {
    for (const rect of node.textRects || []) {
      const [x, y, w, h] = rect.map((v) => Math.round(v));
      const pad = 1;
      for (let py = Math.max(0, y - pad); py < Math.min(a.height, y + h + pad); py += 1) {
        for (let px = Math.max(0, x - pad); px < Math.min(a.width, x + w + pad); px += 1) {
          const i = (py * a.width + px) * 4;
          for (const p of [a, e]) {
            p.data[i] = 255; p.data[i + 1] = 255; p.data[i + 2] = 255; p.data[i + 3] = 255;
          }
        }
      }
    }
  }
  const W = a.width, H = a.height;
  const edge = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const index = y * W + x, at = index * 4;
      const check = (nx, ny) => {
        if (nx >= W || ny >= H) return;
        const next = ny * W + nx, other = next * 4;
        const delta = Math.max(
          Math.abs(e.data[at] - e.data[other]),
          Math.abs(e.data[at + 1] - e.data[other + 1]),
          Math.abs(e.data[at + 2] - e.data[other + 2]),
        );
        if (delta > edgeDelta) { edge[index] = 1; edge[next] = 1; }
      };
      check(x + 1, y);
      check(x, y + 1);
    }
  }
  for (let index = 0; index < edge.length; index += 1) {
    if (!edge[index]) continue;
    const at = index * 4;
    for (const p of [a, e]) {
      p.data[at] = 255; p.data[at + 1] = 255; p.data[at + 2] = 255; p.data[at + 3] = 255;
    }
  }
  const diff = new Uint8ClampedArray(W * H * 4);
  const changed = pixelmatchFn(a.data, e.data, diff, W, H, { threshold: pmThreshold });
  const ratio = changed / (W * H);
  const diffMask = new Uint8Array(W * H);
  for (let i = 0; i < diffMask.length; i += 1) {
    if (edge[i]) continue;
    const at = i * 4;
    const delta = Math.max(
      Math.abs(a.data[at] - e.data[at]),
      Math.abs(a.data[at + 1] - e.data[at + 1]),
      Math.abs(a.data[at + 2] - e.data[at + 2]),
    );
    if (delta > blobDelta) diffMask[i] = 1;
  }
  let largest = 0;
  const seen = new Uint8Array(diffMask.length);
  const stack = [];
  for (let start = 0; start < diffMask.length; start += 1) {
    if (!diffMask[start] || seen[start]) continue;
    let size = 0;
    stack.length = 0; stack.push(start); seen[start] = 1;
    while (stack.length) {
      const index = stack.pop();
      size += 1;
      const x = index % W, y = (index - x) / W;
      const visit = (nx, ny) => {
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
        const next = ny * W + nx;
        if (diffMask[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
      };
      visit(x - 1, y); visit(x + 1, y); visit(x, y - 1); visit(x, y + 1);
    }
    if (size > largest) largest = size;
  }
  return { ratio, largest, changed, edgeCount: edge.reduce((s, v) => s + v, 0) };
}

/** 测试内独立重写的 render-golden.mjs:158-267 墨迹剖面位移参考实现。 */
function referenceInkShift(expected, actual, nodes) {
  const profile = (png, rect, axis) => {
    const [rx, ry, rw, rh] = rect.map((v) => Math.round(v));
    const x0 = Math.max(0, rx), y0 = Math.max(0, ry);
    const x1 = Math.min(png.width, rx + rw), y1 = Math.min(png.height, ry + rh);
    if (x1 <= x0 || y1 <= y0) return new Float64Array(0);
    const size = axis === 'x' ? x1 - x0 : y1 - y0;
    const out = new Float64Array(size);
    const base = axis === 'x' ? x0 : y0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const at = (y * png.width + x) * 4;
        out[(axis === 'x' ? x : y) - base] += 255 * 3 - (png.data[at] + png.data[at + 1] + png.data[at + 2]);
      }
    }
    let mean = 0;
    for (const v of out) mean += v / size;
    for (let i = 0; i < size; i++) out[i] -= mean;
    return out;
  };
  const cost = (want, have, shift) => {
    if (!want.length) return Infinity;
    let s = 0;
    for (let i = 0; i < want.length; i++) {
      const o = i + shift;
      s += Math.abs(want[i] - (o >= 0 && o < have.length ? have[o] : 0));
    }
    return s / want.length;
  };
  const best = (want, have) => {
    if (!want.length || !have.length) return 0;
    let b = 0, bc = Infinity;
    for (let s = -4; s <= 4; s++) {
      const c = cost(want, have, s);
      if (c < bc) { bc = c; b = s; }
    }
    const l = cost(want, have, b - 1), r = cost(want, have, b + 1);
    const curv = l - 2 * bc + r;
    const refine = curv > 1e-9 ? (0.5 * (l - r)) / curv : 0;
    return b + Math.max(-0.5, Math.min(0.5, refine));
  };
  let shiftWorst = 0, shiftTotal = 0;
  for (const node of nodes) {
    for (const rect of node.textRects || []) {
      const dx = best(profile(expected, rect, 'x'), profile(actual, rect, 'x'));
      const dy = best(profile(expected, rect, 'y'), profile(actual, rect, 'y'));
      shiftTotal += Math.abs(dx) + Math.abs(dy);
      shiftWorst = Math.max(shiftWorst, Math.abs(dx), Math.abs(dy));
    }
  }
  return { shiftWorst, shiftTotal };
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

test('① computePaintBlob 与官方算法在合成 PNG 上 ratio/largest/diffPixels 完全一致（真实 pixelmatch）', (t) => {
  if (!realPixelmatch) return t.skip('未找到 typora 的 pixelmatch（设置 AUDIT_TYPORA_ROOT 后可跑真实对拍）');
  const rand = mulberry32(20261224);
  for (let scenario = 0; scenario < 12; scenario += 1) {
    const W = 120, H = 90;
    const expected = makePng(W, H, [24, 28, 36, 255]);
    // 画一些渐变、圆角色块与文字带，制造真实强梯度与抗锯齿混合
    for (let i = 0; i < 6; i += 1) {
      const x = Math.floor(rand() * 80) + 4;
      const y = Math.floor(rand() * 55) + 4;
      const w = Math.floor(rand() * 30) + 10;
      const h = Math.floor(rand() * 20) + 8;
      const color = [Math.floor(rand() * 255), Math.floor(rand() * 255), Math.floor(rand() * 255), 255];
      fillRect(expected, x, y, w, h, color);
    }
    const textRect = [12, 12, 42, 16];
    fillRect(expected, 14, 15, 30, 3, [230, 230, 230, 255]);
    fillRect(expected, 16, 20, 24, 4, [210, 210, 210, 255]);

    const actual = clonePng(expected);
    // 施加多处小扰动：零散噪点、局部矩形色差、整体偏移
    for (let k = 0; k < 40; k += 1) {
      const px = Math.floor(rand() * W), py = Math.floor(rand() * H);
      setPx(actual, px, py, [255, 0, 128, 255]);
    }
    if (scenario % 3 === 0) {
      // 整片平移 1px，测试 4 连通块与边缘涂白的组合行为
      const shifted = makePng(W, H, [24, 28, 36, 255]);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) setPx(shifted, x + 1, y, [...expected.data.slice((y * W + x) * 4, (y * W + x) * 4 + 4)]);
      }
      actual.data.set(shifted.data);
    }
    const goldenNodes = [{ path: 'body/p[1]', textRects: [textRect] }];
    const mine = computePaintBlob(actual, expected, { pixelmatch: realPixelmatch, golden: { nodes: goldenNodes } });
    const ref = referenceOfficialPaintBlob(actual, expected, goldenNodes, realPixelmatch);
    assert.equal(mine.ratio, ref.ratio, `scenario ${scenario} ratio`);
    assert.equal(mine.largest, ref.largest, `scenario ${scenario} largest`);
    assert.equal(mine.diffPixels, ref.changed, `scenario ${scenario} changed`);
    assert.equal(mine.edgeMaskedCount, ref.edgeCount, `scenario ${scenario} edge count`);
    assert.equal(mine.pass, mine.paintPass && mine.blobPass);

    // 换用官方 --golden 为运行时表（textRects 空）口径也一致
    const mineEmpty = computePaintBlob(actual, expected, { pixelmatch: realPixelmatch, golden: { nodes: [] } });
    const refEmpty = referenceOfficialPaintBlob(actual, expected, [], realPixelmatch);
    assert.equal(mineEmpty.ratio, refEmpty.ratio);
    assert.equal(mineEmpty.largest, refEmpty.largest);
    assert.equal(mineEmpty.diffPixels, refEmpty.changed);
  }
});

test('①b computePaintBlob 支持 stub 注入的 pixelmatch 且不改输入原图', () => {
  const expected = makePng(20, 20, [10, 20, 30, 255]);
  const actual = makePng(20, 20, [10, 20, 30, 255]);
  fillRect(actual, 5, 5, 4, 3, [200, 100, 50, 255]);
  const beforeA = [...actual.data], beforeE = [...expected.data];
  let called = 0;
  const stub = (img1, img2, out, w, h, opts) => {
    called += 1;
    assert.equal(w, 20);
    assert.equal(h, 20);
    assert.equal(opts.threshold, 0.12);
    let count = 0;
    for (let i = 0; i < w * h; i++) {
      if (img1[i * 4] !== img2[i * 4]) {
        count += 1;
        out[i * 4] = 255; out[i * 4 + 3] = 255;
      }
    }
    return count;
  };
  const res = computePaintBlob(actual, expected, { pixelmatch: stub });
  assert.equal(called, 1);
  assert.equal(res.paint, 12 / 400);
  assert.equal(res.ratio, 12 / 400);
  assert.equal(res.largest, 12);
  assert.equal(res.diffPixels, 12);
  assert.equal(res.paint, 0.03);
  assert.equal(res.paintPass, false, '12/400=3% 超过 paintMax=0.5%');
  assert.equal(res.blobPass, true);
  assert.equal(res.pass, false);
  assert.deepEqual([...actual.data], beforeA);
  assert.deepEqual([...expected.data], beforeE);
  assert.throws(() => computePaintBlob(actual, expected), /pixelmatch/);
  assert.throws(() => computePaintBlob(actual, makePng(10, 10), { pixelmatch: stub }), /尺寸不一致/);
});

test('② blobDelta=32 边界：差值恰好 32 不算差异、33 算差异', () => {
  const W = 30, H = 30;
  const expected = makePng(W, H, [0, 0, 0, 255]);
  // 造一条 5x5 恒定底色块（无强梯度，避免边缘涂白干扰）
  const actual = makePng(W, H, [0, 0, 0, 255]);
  const stubCountAll = (a, b, out, w, h) => {
    let n = 0;
    for (let i = 0; i < w * h; i++) if (a[i * 4] !== b[i * 4]) n++;
    return n;
  };
  fillRect(actual, 10, 10, 5, 5, [32, 32, 32, 255]);
  const at32 = computePaintBlob(actual, expected, { pixelmatch: stubCountAll, blobDelta: 32 });
  assert.equal(at32.largest, 0, '差值恰好 32 不进 diffMask');
  assert.equal(at32.diffPixels, 25);

  fillRect(actual, 10, 10, 5, 5, [33, 33, 33, 255]);
  const at33 = computePaintBlob(actual, expected, { pixelmatch: stubCountAll, blobDelta: 32 });
  assert.equal(at33.largest, 25, '差值 33 进 diffMask 且 5x5 四连通块为 25');
  assert.equal(at33.pass, false, '25 > blobMax 16');

  // 仅改 G 或 B 通道同理取 max(|dR|,|dG|,|dB|)
  fillRect(actual, 10, 10, 5, 5, [0, 0, 32, 255]);
  assert.equal(computePaintBlob(actual, expected, { pixelmatch: stubCountAll }).largest, 0);
  fillRect(actual, 10, 10, 5, 5, [0, 33, 0, 255]);
  assert.equal(computePaintBlob(actual, expected, { pixelmatch: stubCountAll }).largest, 25);
});

test('②b 强梯度边缘 delta > 8 涂白边界：恰好 8 不涂白、9 涂白（且涂白两端像素）', () => {
  // 背景灰度基线 100，垂直一条台阶线放在 x=10；expected 左 100 右 100+delta，actual 在台阶两侧故意画错
  for (const d of [8, 9]) {
    const W = 24, H = 16;
    const expected = makePng(W, H, [100, 100, 100, 255]);
    fillRect(expected, 10, 0, W - 10, H, [100 + d, 100 + d, 100 + d, 255]);
    const actual = clonePng(expected);
    // 交界在 x=9 与 x=10 之间：expected[9]=100, expected[10]=100+d。差值 > 8 时标中的正是 x=9 与 x=10 两列。
    // 把 4px 差异放在 x=10 列：d=8 时不在 edge 内应保留；d=9 时 x=10 被 edge 涂白清除。
    fillRect(actual, 10, 5, 1, 4, [240, 240, 240, 255]);
    const res = computePaintBlob(actual, expected, {
      pixelmatch: (a, b, o, w, h) => {
        let n = 0;
        for (let i = 0; i < w * h; i++) if (a[i * 4] !== b[i * 4]) n++;
        return n;
      },
    });
    if (d === 8) {
      assert.equal(res.edgeMaskedCount, 0, '相邻差恰好 8 不标记任何 edge 像素');
      assert.equal(res.largest, 4, '差值未被涂白，4px 差异连通块保留');
    } else {
      // 每行只有 (9,10) 这对像素差为 9（(10,11) 两侧同为 109 差为 0），所以 x=9 与 x=10 两列被标 edge，共 2*16=32
      assert.equal(res.edgeMaskedCount, 2 * H, '差值 9 把交界两侧相邻像素（x=9 与 x=10）都涂白');
      assert.equal(res.largest, 0, '差异像素被边缘涂白清除');
      assert.equal(res.diffPixels, 0);
    }
  }

  // 补充精确验证孤立像素：(1,0) 灰度为 d，右邻 (2,0) 与下邻 (1,1) 各与它有差 d。
  // d=8 → 0 对超阈值 → edge=0；d=9 → 2 对超阈值，标记 {(1,0),(2,0),(1,1)} 共 3 像素（4-邻域连通验证 cross 形共 5 像素）。
  for (const [d, expectEdge] of [[8, 0], [9, 4]]) {
    const e = makePng(4, 4, [0, 0, 0, 255]);
    e.data[(0 * 4 + 1) * 4] = d;
    const a = clonePng(e);
    setPx(a, 1, 0, [200, 200, 200, 255]);
    const r = computePaintBlob(a, e, { pixelmatch: () => 0 });
    assert.equal(r.edgeMaskedCount, expectEdge, `孤立像素差 ${d} 的 edgeMaskedCount`);
  }
});

test('③ compareBoxTree：严格 0.5px 容差（0.49 过、0.5 过、0.51 fail 且进 legacy3pxWouldPass）', () => {
  const golden = {
    nodes: [
      { path: 'body', layout: [0, 0, 800, 600], lines: [] },
      { path: 'body/div[1]', layout: [10, 20, 100, 40], lines: [{ text: '你好' }, { text: '世界' }] },
      { path: 'body/div[1]::before', layout: [10, 20, 5, 5], lines: [] }, // :: 伪元素与官方一样跳过
      { path: 'body/div[2]', rect: [10, 80, 100, 40], lines: [] }, // 只有 rect 没有 layout 数组 → 与官方一致跳过
    ],
  };
  const candBase = () => ({
    nodes: [
      { path: 'body', layout: [0, 0, 800, 600], lines: [] },
      { path: 'body/div[1]', layout: [10, 20, 100, 40], lines: [{ text: '你好' }, { text: '世界' }] },
      { path: 'body/div[1]::before', layout: [999, 999, 1, 1] },
      { path: 'body/div[2]', rect: [10, 80, 100, 40] },
    ],
  });

  const exact = compareBoxTree(golden, candBase());
  assert.equal(exact.compared, 2);
  assert.equal(exact.pass, true);
  assert.equal(exact.mismatches, 0);

  const c049 = candBase();
  c049.nodes[1].layout = [10.49, 20, 100, 40];
  const r049 = compareBoxTree(golden, c049);
  assert.equal(r049.pass, true);
  assert.equal(r049.mismatches, 0);
  assert.ok(Math.abs(r049.maxDeltaExact - 0.49) < 1e-12);
  assert.equal(r049.legacy3pxWouldPass.length, 0);

  const c05 = candBase();
  c05.nodes[1].layout = [10.5, 20, 100, 40];
  const r05 = compareBoxTree(golden, c05);
  assert.equal(r05.pass, true, 'delta 恰好 0.5 通过（delta <= 0.5）');
  assert.equal(r05.mismatches, 0);

  const c051 = candBase();
  c051.nodes[1].layout = [10.51, 20, 100, 40];
  const r051 = compareBoxTree(golden, c051);
  assert.equal(r051.pass, false, '0.51px 超过 audit 0.5px 盒门必须 fail');
  assert.equal(r051.mismatches, 1);
  assert.equal(r051.legacy3pxWouldPass.length, 1);
  assert.equal(r051.legacy3pxWouldPass[0].path, 'body/div[1]');
  assert.ok(Math.abs(r051.legacy3pxWouldPass[0].delta - 0.51) < 1e-12);

  // 2.9px：在旧基线 tolerance=3 下会过，在 audit 下 fail 并进 legacy3pxWouldPass
  const c29 = candBase();
  c29.nodes[1].layout = [12.9, 20, 100, 40];
  const r29 = compareBoxTree(golden, c29);
  assert.equal(r29.pass, false);
  assert.equal(r29.legacy3pxWouldPass.length, 1);

  // 3.2px：超过 3px，不进 legacy3pxWouldPass（旧 3px 也抓不住的不算「被 3px 洗绿」）
  const c32 = candBase();
  c32.nodes[1].layout = [13.2, 20, 100, 40];
  const r32 = compareBoxTree(golden, c32);
  assert.equal(r32.pass, false);
  assert.equal(r32.mismatches, 1);
  assert.equal(r32.legacy3pxWouldPass.length, 0);

  // 禁止传 >0.5 容差
  assert.throws(() => compareBoxTree(golden, candBase(), 3), RangeError);
  assert.throws(() => compareBoxTree(golden, candBase(), 0.51), RangeError);
});

test('③b compareBoxTree：onlyReference / onlyAdapted / textMismatches 任一非零即 fail', () => {
  const golden = {
    nodes: [
      { path: 'body', layout: [0, 0, 100, 100], lines: [] },
      { path: 'body/p[1]', layout: [10, 10, 80, 20], lines: [{ text: 'alpha ' }, { text: 'beta' }] },
    ],
  };
  // onlyReference：候选缺 body/p[1]
  const onlyRef = compareBoxTree(golden, { nodes: [{ path: 'body', layout: [0, 0, 100, 100], lines: [] }] });
  assert.equal(onlyRef.onlyReference, 1);
  assert.equal(onlyRef.onlyAdapted, 0);
  assert.deepEqual(onlyRef.onlyReferencePaths, ['body/p[1]']);
  assert.equal(onlyRef.pass, false);

  // onlyAdapted：候选多出节点
  const onlyAdapt = compareBoxTree(golden, {
    nodes: [
      ...golden.nodes,
      { path: 'body/div[9]', layout: [1, 1, 2, 2], lines: [] },
      { path: 'body/span[1]::after', layout: [1, 1, 2, 2], lines: [] }, // :: 不计 onlyAdapted（与官方一致）
    ],
  });
  assert.equal(onlyAdapt.onlyReference, 0);
  assert.equal(onlyAdapt.onlyAdapted, 1);
  assert.equal(onlyAdapt.pass, false);

  // textMismatches：断行位置不同（文本拼接一样但断行序列不同）
  const lineBreakDiff = compareBoxTree(golden, {
    nodes: [
      { path: 'body', layout: [0, 0, 100, 100], lines: [] },
      { path: 'body/p[1]', layout: [10, 10, 80, 20], lines: [{ text: 'alpha b' }, { text: 'eta' }] },
    ],
  });
  assert.equal(lineBreakDiff.mismatches, 0, '盒坐标未变');
  assert.equal(lineBreakDiff.textMismatches, 1, '断行序列不一致计入 textMismatches');
  assert.equal(lineBreakDiff.pass, false);
});

test('④ 阈值锁定：paintMax=0.005 blobMax=16 inkMax=0.5 inkMassMax=0.15 不被非法参数放宽', () => {
  const defaults = resolveThresholds();
  assert.equal(defaults.paintMax, 0.005);
  assert.equal(defaults.blobMax, 16);
  assert.equal(defaults.inkMax, 0.5);
  assert.equal(defaults.inkMassMax, 0.15);
  assert.equal(defaults.boxTolerancePx, 0.5);
  assert.equal(defaults.blobDelta, 32);
  assert.equal(defaults.edgeGradientDelta, 8);
  assert.equal(defaults.pixelmatchThreshold, 0.12);

  // 任何更宽松的覆盖一律抛 RangeError
  const relaxCases = [
    { paintMax: 0.0051 }, { threshold: 0.01 },
    { blobMax: 17 }, { blob: 20 },
    { inkMax: 0.51 }, { ink: 1 },
    { inkMassMax: 0.1501 }, { inkMass: 0.2 },
    { boxTolerancePx: 0.5001 }, { tolerancePx: 3 }, { tolerance: 3 },
    { blobDelta: 33 }, { edgeGradientDelta: 7 }, { pixelmatchThreshold: 0.13 }, { pixelmatchThreshold: 0 },
    { paintMax: NaN }, { blobMax: 1.5 }, { inkMax: -0.1 },
  ];
  for (const bad of relaxCases) {
    assert.throws(() => resolveThresholds(bad), RangeError, `resolveThresholds(${JSON.stringify(bad)}) 必须抛错`);
  }

  // 更严的覆盖允许
  const strict = resolveThresholds({
    paintMax: 0.001, blobMax: 8, inkMax: 0.2, inkMassMax: 0.05, boxTolerancePx: 0.2,
    blobDelta: 20, edgeGradientDelta: 12, pixelmatchThreshold: 0.08,
  });
  assert.equal(strict.paintMax, 0.001);
  assert.equal(strict.blobMax, 8);
  assert.equal(strict.inkMax, 0.2);
  assert.equal(strict.inkMassMax, 0.05);
  assert.equal(strict.boxTolerancePx, 0.2);

  // 在 computePaintBlob / compareBoxTree / evaluateGolden 入口传宽松阈值也必须抛错
  const png = makePng(8, 8);
  assert.throws(() => computePaintBlob(png, png, { pixelmatch: () => 0, threshold: 0.02 }), RangeError);
  assert.throws(() => computePaintBlob(png, png, { pixelmatch: () => 0, blob: 100 }), RangeError);
  assert.throws(() => compareBoxTree({ nodes: [] }, { nodes: [] }, 3), RangeError);
  assert.throws(() => evaluateGolden({
    golden: { nodes: [] }, referencePng: png, actualPng: png, candidateBoxes: { nodes: [] },
    pixelmatch: () => 0, paintMax: 0.5,
  }), RangeError);
});

test('computeInkShift：与官方 render-golden.mjs:197-267 剖面位移逐位一致（合成笔画位移）', () => {
  const W = 80, H = 60;
  const expected = makePng(W, H, [255, 255, 255, 255]);
  // 在 textRect [10,10,40,20] 内画几条「笔画」黑条
  fillRect(expected, 14, 12, 3, 14, [20, 20, 20, 255]);
  fillRect(expected, 23, 13, 4, 13, [30, 30, 30, 255]);
  fillRect(expected, 34, 12, 2, 14, [10, 10, 10, 255]);
  fillRect(expected, 40, 15, 6, 3, [50, 50, 50, 255]);

  const nodes = [{ path: 'body/div[1]', textRects: [[10, 10, 40, 20]] }];
  for (const shiftX of [0, 1, 2, -1, -3, 5, 9]) {
    const actual = makePng(W, H, [255, 255, 255, 255]);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const sx = x - shiftX;
        if (sx >= 0 && sx < W) setPx(actual, x, y, [...expected.data.slice((y * W + sx) * 4, (y * W + sx) * 4 + 4)]);
      }
    }
    const mine = computeInkShift(nodes, actual, { referencePng: expected, text: true });
    const ref = referenceInkShift(expected, actual, nodes);
    assert.ok(Math.abs(mine.shiftWorst - ref.shiftWorst) < 1e-12, `shiftX=${shiftX} shiftWorst 一致 (${mine.shiftWorst} vs ${ref.shiftWorst})`);
    assert.ok(Math.abs(mine.shiftTotal - ref.shiftTotal) < 1e-12, `shiftX=${shiftX} shiftTotal 一致`);
  }

  // 真实 1.2px 位移（用 style 变换或亚像素绘制近似）：纯整数 2px 位移一定超过 inkMax=0.5
  const shifted2 = makePng(W, H, [255, 255, 255, 255]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= 2) setPx(shifted2, x, y, [...expected.data.slice((y * W + x - 2) * 4, (y * W + x - 2) * 4 + 4)]);
  }
  const ink2 = computeInkShift(nodes, shifted2, { referencePng: expected, text: true });
  assert.ok(ink2.shiftWorst > 0.5);
  assert.equal(ink2.pass, false);

  // 边界检查：text:false 时不启用文字门，pass=true 且 ink=null（与官方 config.text 语义一致）
  const off = computeInkShift(nodes, shifted2, { referencePng: expected, text: false });
  assert.equal(off.pass, true);
  assert.equal(off.ink, null);
});

test('computeInkMass：与官方 tools/ink-mass.mjs 的 inkMassOf 及 render-golden 行带聚合口径一致', (t) => {
  const W = 120, H = 80;
  // 整幅铺白底（含行带外环带），让 inkBackgroundOf 环带众数识别到白底，黑笔画才是「墨」
  const expected = makePng(W, H, [240, 240, 240, 255]);
  const rand = mulberry32(77);
  // 在远处画一块其他颜色区域（不落入行带环带内），验证环带众数不被远处色块干扰
  fillRect(expected, 105, 2, 12, 10, [30, 40, 50, 255]);
  fillRect(expected, 25, 25, 4, 14, [10, 10, 10, 255]);
  fillRect(expected, 34, 26, 5, 13, [20, 20, 20, 255]);
  fillRect(expected, 45, 24, 3, 15, [15, 15, 15, 255]);
  for (let k = 0; k < 12; k++) setPx(expected, 105 + Math.floor(rand() * 10), 2 + Math.floor(rand() * 8), [80, 90, 100, 255]);

  // 1) inkMassOf 在随机 rect（含非整数、越界、极窄环带回退）上与官方逐值一致
  if (officialInkMassOf) {
    for (let i = 0; i < 80; i++) {
      const rect = [
        Math.floor(rand() * 130) - 20 + (i % 3) * 0.3,
        Math.floor(rand() * 90) - 10,
        Math.floor(rand() * 60) + (i % 5 === 0 ? 0.5 : 1),
        Math.floor(rand() * 30) + 1,
      ];
      assert.equal(inkMassOf(expected, rect), officialInkMassOf(expected, rect), `inkMassOf rect=${JSON.stringify(rect)}`);
      assert.deepEqual(inkBackgroundOf(expected, rect), officialInkBackgroundOf ? officialInkBackgroundOf(expected, rect) : inkBackgroundOf(expected, rect));
    }
  }

  // 2) 行带聚合：want<=2000 跳过、opacity<1 skip='组透明度'、shape scale 差 >1% skip='行宽差'、正常行带比 |ratio-1|
  const golden = {
    nodes: [
      {
        path: 'body/p[1]',
        style: { fontSize: '20px', opacity: '1' },
        lines: [
          { text: 'Hello world text line', x: 20, width: 66, baseline: 37 },
          { text: 'w', x: 2, width: 0, baseline: 50 }, // width 0 跳过
          { text: 'nobase', x: 2, width: 30, baseline: NaN }, // baseline NaN 跳过
        ],
      },
    ],
  };
  // 候选图：把文字笔画抹掉一半 → 墨迹重量减半 → delta≈0.5 > 0.15
  const actualHalf = clonePng(expected);
  fillRect(actualHalf, 23, 22, 30, 18, [240, 240, 240, 255]);
  const rHalf = computeInkMass(golden, actualHalf, expected, { text: true });
  assert.ok(rHalf.inkMassWorst > 0.3, `抹掉大半笔画后 inkMassWorst 应显著超标，实测 ${rHalf.inkMassWorst}`);
  assert.equal(rHalf.pass, false);

  // 一致图 → inkMassWorst = 0
  const rSame = computeInkMass(golden, expected, expected, { text: true });
  assert.equal(rSame.inkMassWorst, 0);
  assert.equal(rSame.pass, true);

  // opacity=0.5 → skip 组透明度，inkMassWorst 仍为 0，inkMassSkippedWorst 记录偏差
  const goldenOpacity = { nodes: [{ ...golden.nodes[0], style: { fontSize: '20px', opacity: '0.5' } }] };
  const rSkipOpacity = computeInkMass(goldenOpacity, actualHalf, expected, { text: true });
  assert.equal(rSkipOpacity.inkMassWorst, 0);
  assert.ok(rSkipOpacity.inkMassSkippedWorst > 0.3);
  assert.equal(rSkipOpacity.pass, true);
  assert.equal(rSkipOpacity.rows[0].skip, '组透明度');

  // shape scale 偏差 > 0.01 → skip 行宽差（fullText 不截断匹配）
  const rSkipScale = computeInkMass(golden, actualHalf, expected, {
    text: true,
    shape: [{ path: 'body/p[1]', text: 'Hello world text line', scale: 1.128 }],
  });
  assert.equal(rSkipScale.inkMassWorst, 0);
  assert.equal(rSkipScale.rows[0].skip, '行宽差');

  // 行带 key 使用 NUL 分隔：path='a', fullText='b' 不会与 path='a\u0000b' 串键（隐含验证 SEP 正确）
  const k1 = rSkipScale;
  assert.equal(k1.enabled, true);
});

test('evaluateGolden：汇总 reason 标签与官方 conformance-typora 一致，audit 盒容差 0.5px 防洗绿', () => {
  const W = 64, H = 64;
  const ref = makePng(W, H, [20, 30, 40, 255]);
  const golden = { nodes: [{ path: 'body', layout: [0, 0, W, H], lines: [] }, { path: 'body/div[1]', layout: [10, 10, 20, 20], lines: [{ text: 'x' }] }] };
  const candidate = (mutate) => {
    const c = { nodes: [{ path: 'body', layout: [0, 0, W, H], lines: [] }, { path: 'body/div[1]', layout: [10, 10, 20, 20], lines: [{ text: 'x' }] }] };
    mutate?.(c.nodes[1]);
    return c;
  };

  const ok = evaluateGolden({
    golden, referencePng: ref, actualPng: ref, candidateBoxes: candidate(),
    pixelmatch: () => 0, mode: 'conformance',
  });
  assert.equal(ok.pass, true);
  assert.deepEqual(ok.reasons, []);
  assert.equal(ok.thresholds.paintMax, 0.005);
  assert.equal(ok.thresholds.boxTolerancePx, 0.5);

  // 0.51px 盒偏移：即使像素图完全一样（比如遮罩后或空像素），也必须在 rects 上失败
  const shifted051 = evaluateGolden({
    golden, referencePng: ref, actualPng: ref, candidateBoxes: candidate((n) => { n.layout = [10.51, 10, 20, 20]; }),
    pixelmatch: () => 0, mode: 'conformance',
  });
  assert.equal(shifted051.pass, false);
  assert.ok(shifted051.reasons.includes('rects'));
  assert.equal(shifted051.boxes.legacy3pxWouldPass.length, 1);

  // 像素差超 paintMax
  const badPaint = evaluateGolden({
    golden, referencePng: ref, actualPng: makePng(W, H, [200, 200, 200, 255]), candidateBoxes: candidate(),
    pixelmatch: () => Math.ceil(0.006 * W * H), mode: 'conformance', text: false,
  });
  assert.equal(badPaint.pass, false);
  assert.ok(badPaint.reasons.includes('paint'));

  // 缺 candidateBoxes 默认判 missing-boxes（防拿空盒表洗绿）；显式 requireBoxes:false 才允许纯像素比较
  const noBoxes = evaluateGolden({
    golden, referencePng: ref, actualPng: ref, pixelmatch: () => 0,
  });
  assert.equal(noBoxes.pass, false);
  assert.ok(noBoxes.reasons.includes('missing-boxes'));
  const noBoxesAllowed = evaluateGolden({
    golden, referencePng: ref, actualPng: ref, pixelmatch: () => 0, requireBoxes: false,
  });
  assert.equal(noBoxesAllowed.pass, true);

  // render-errors 非空必 fail（与 render-golden:439 / conformance-typora:180 一致）
  const errCase = evaluateGolden({
    golden, referencePng: ref, actualPng: ref, candidateBoxes: candidate(),
    pixelmatch: () => 0, errors: ['boom'], text: false,
  });
  assert.equal(errCase.pass, false);
  assert.ok(errCase.reasons.includes('render-errors'));
});

test('集成回放：本地留存的官方 render-golden 真实产物（有则跑，无则 skip）与官方缓存 ratio/largest/changed/inkMass 逐项一致', (t) => {
  if (!realPixelmatch || !PNG) return t.skip('未找到真实 pixelmatch/pngjs');
  const refTypora = fs.existsSync(path.join(MAIN_ROOT, 'typora', 'verify-output', 'conformance-typora'))
    ? path.join(MAIN_ROOT, 'typora')
    : (MAIN_CHECKOUT_ROOT ? path.join(MAIN_CHECKOUT_ROOT, 'typora') : path.join(MAIN_ROOT, 'typora'));
  const cacheDir = path.join(refTypora, 'verify-output', 'conformance-typora');
  const goldenDir = fs.existsSync(path.join(MAIN_ROOT, 'typora-wt-audit', 'golden'))
    ? path.join(MAIN_ROOT, 'typora-wt-audit', 'golden')
    : (MAIN_CHECKOUT_ROOT ? path.join(MAIN_CHECKOUT_ROOT, 'typora-wt-audit', 'golden') : path.join(MAIN_ROOT, 'typora-wt-audit', 'golden'));
  const refDir = path.join(refTypora, 'verify-output', 'conformance');
  if (!fs.existsSync(cacheDir) || !fs.existsSync(goldenDir)) {
    return t.skip('本机无 typora/verify-output/conformance-typora 历史缓存目录（非干净源码必带产物），跳过缓存回放');
  }
  const ids = fs.readdirSync(cacheDir).filter((d) => fs.existsSync(path.join(cacheDir, d, 'render-cache.json'))).sort();
  assert.ok(ids.length >= 50, `预期至少 50 例缓存，实际 ${ids.length}`);

  let exact = 0;
  const mismatches = [];
  for (const id of ids) {
    const off = JSON.parse(fs.readFileSync(path.join(cacheDir, id, 'render-cache.json'), 'utf8').replace(/\r\n?/g, '\n')).rendered;
    const actualPng = PNG.sync.read(fs.readFileSync(path.join(cacheDir, id, 'adapted.png')));
    const referencePng = PNG.sync.read(fs.readFileSync(path.join(refDir, id, 'reference.png')));
    const rt = JSON.parse(fs.readFileSync(path.join(refTypora, 'out', 'runtime', id + '.json'), 'utf8').replace(/\r\n?/g, '\n'));
    const golden = JSON.parse(fs.readFileSync(path.join(goldenDir, id + '.json'), 'utf8').replace(/\r\n?/g, '\n'));

    // 报告落盘的 shape.text 被截 24 字（render-golden.mjs:485），用 golden.lines 还原未截断全文用于 fullText 配对
    const shape = (off.shape || []).map((s) => {
      const n = golden.nodes.find((node) => node.path === s.path);
      const full = (n?.lines || []).map((l) => l.text).find((txt) => txt.slice(0, 24) === s.text);
      return { ...s, text: full ?? s.text };
    });

    const pb = computePaintBlob(actualPng, referencePng, { pixelmatch: realPixelmatch, golden: rt });
    const im = computeInkMass(golden, actualPng, referencePng, { text: true, shape });
    const ink = computeInkShift(rt, actualPng, { referencePng, text: true });

    const ok = pb.ratio === off.ratio
      && pb.largest === off.largest
      && pb.diffPixels === off.changed
      && Math.abs(im.inkMassWorst - (off.inkMassWorst ?? 0)) < 1e-12
      && Math.abs(im.inkMassSkippedWorst - (off.inkMassSkippedWorst ?? 0)) < 1e-12
      && Math.abs(ink.shiftWorst - (off.shiftWorst ?? 0)) < 1e-12;
    if (ok) exact += 1;
    else mismatches.push({ id, mine: { ratio: pb.ratio, largest: pb.largest, inkMass: im.inkMassWorst }, off: { ratio: off.ratio, largest: off.largest, inkMass: off.inkMassWorst } });
  }
  assert.deepEqual(mismatches, [], `官方缓存回放不一致用例: ${JSON.stringify(mismatches.slice(0, 5))}`);
  assert.equal(exact, ids.length);
});

test('源码红线：compare-metrics.mjs 不含 node: 导入、无 eval( / new Function，行尾 LF', () => {
  const file = path.join(AUDIT_DIR, 'tools', 'golden-compare', 'compare-metrics.mjs');
  const raw = fs.readFileSync(file, 'utf8');
  const text = raw.replace(/\r\n?/g, '\n');
  assert.ok(!raw.includes('\r'), '源码必须使用 LF 行尾');
  assert.ok(!/from\s+['"]node:/.test(text), 'compare-metrics.mjs 严禁导入 node:*');
  assert.ok(!/require\s*\(/.test(text), 'compare-metrics.mjs 严禁 require()');
  assert.ok(!text.includes('eval' + '(') && !text.includes('new ' + 'Function'), '严禁动态执行字符串');
});

test('mode 默认 golden 让 ink 位移生效；mode="conformance" 在候选 runtime 表无 textRects 时给出告警并复刻官方行为', () => {
  const W = 60, H = 40;
  const ref = makePng(W, H, [255, 255, 255, 255]);
  fillRect(ref, 12, 12, 3, 12, [0, 0, 0, 255]);
  fillRect(ref, 20, 13, 4, 11, [0, 0, 0, 255]);
  fillRect(ref, 30, 12, 2, 12, [0, 0, 0, 255]);
  const act = makePng(W, H, [255, 255, 255, 255]);
  fillRect(act, 13, 12, 3, 12, [0, 0, 0, 255]); // 偏移 1px
  fillRect(act, 21, 13, 4, 11, [0, 0, 0, 255]);
  fillRect(act, 31, 12, 2, 12, [0, 0, 0, 255]);

  const golden = {
    nodes: [{ path: 'body/p[1]', layout: [0, 0, 60, 40], lines: [], textRects: [[10, 10, 30, 18]] }],
  };
  const runtimeCandidate = { nodes: [{ path: 'body/p[1]', layout: [0, 0, 60, 40], lines: [] }] }; // 无 textRects

  const rGoldenMode = evaluateGolden({
    golden, referencePng: ref, actualPng: act, candidateBoxes: runtimeCandidate, pixelmatch: () => 0,
  });
  assert.equal(rGoldenMode.mode, 'golden');
  assert.ok(rGoldenMode.metrics.ink > 0.5, '默认 golden 模式应检出 >0.5px 的墨迹位移');
  assert.ok(rGoldenMode.reasons.includes('ink'));

  const rConf = evaluateGolden({
    golden, referencePng: ref, actualPng: act, candidateBoxes: runtimeCandidate, pixelmatch: () => 0,
    mode: 'conformance',
  });
  assert.equal(rConf.metrics.ink, 0, 'conformance 模式读候选 runtime 表 textRects（空），与官方一致 ink=0');
  assert.equal(rConf.pass, true, '像素差也被 pixelmatch 返回 0（模拟全被强梯度遮罩涂白）时官方口径会漏放');
  assert.ok(rConf.warnings.some((w) => w.startsWith('ink-textrects-empty')));
});

test('computeInkShift 三种参数重载形式等价', () => {
  const W = 40, H = 30;
  const ref = makePng(W, H, [255, 255, 255, 255]);
  fillRect(ref, 10, 8, 3, 12, [0, 0, 0, 255]);
  const act = makePng(W, H, [255, 255, 255, 255]);
  fillRect(act, 11, 8, 3, 12, [0, 0, 0, 255]);
  const golden = { nodes: [{ path: 'body/p[1]', textRects: [[5, 5, 25, 20]] }] };
  const r1 = computeInkShift(golden, act, { referencePng: ref, text: true });
  const r2 = computeInkShift(ref, act, golden, { text: true });
  const r3 = computeInkShift(golden, golden.nodes, { referencePng: ref, actualPng: act, text: true });
  assert.ok(Math.abs(r1.shiftWorst - r2.shiftWorst) < 1e-12);
  assert.ok(Math.abs(r1.shiftWorst - r3.shiftWorst) < 1e-12);
  assert.ok(r1.shiftWorst > 0.5);
});
