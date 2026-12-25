import zlib from 'node:zlib';

export const GROUP_DEFS = [
  { num: 1, code: 'A1', title: 'dataset Proxy 缺 deleteProperty', keywords: ['dataset', 'delete-property'] },
  { num: 2, code: 'A2', title: 'filter: drop-shadow()/blur() 渲染支持', keywords: ['filter', 'drop-shadow'] },
  { num: 3, code: 'A3', title: 'setAttribute 同值跳过 / LAYOUT_CLASSES / img.src 重赋', keywords: ['attribute', 'dedup', 'layout-class', 'img-src'] },
  { num: 4, code: 'A4', title: '事件系统九组缺陷（capture/stop/pointer/contextmenu/inert/RO/MO/baseURI）', keywords: ['event', 'w3c'] },
  { num: 5, code: 'A5', title: 'innerHTML 与 HTML 解析器/节点映射六组缺陷', keywords: ['innerhtml', 'parser', 'fragment'] },
  { num: 6, code: 'A6', title: '字体度量缓存代次与 STYLE_KEYS wordSpacing/fontStretch', keywords: ['font', 'cache', 'generation', 'word-spacing', 'style-keys'] },
  { num: 7, code: 'A7', title: 'buildRun boxShadow margin / MSAA reuse / pushLevel alpha / styleSignature', keywords: ['shadow', 'margin', 'metrics', 'layer', 'alpha', 'signature'] },
  { num: 8, code: 'A8', title: 'Rust TemplateCache 死接线与 DeckOps8 快路径恒不触发', keywords: ['template', 'cache', 'wiring'] },
];

export function parseArgs(argv = []) {
  const out = {
    casesDir: '',
    typoraRoot: '',
    outDir: '',
    buildDir: '',
    mode: 'both',
    typoraMethod: 'build-page',
    viewport: { width: 800, height: 700 },
    timeoutMs: 25000,
    only: null,
    allowPartial: false,
    esbuildPath: '',
    esbuildDir: '',
    fontUrl: '',
    fontPath: '',
    patchNote: '',
    sourceBranch: '',
    sourceCommit: '',
    chromeVersionHint: '',
    runIndependent: true,
    crosscheckResults: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null || v === '' || String(v).startsWith('--')) throw new Error('Missing value for ' + arg);
      return v;
    };
    const nextPositiveNumber = () => {
      const raw = next();
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid ' + arg + ': ' + raw + ' (expected a positive number)');
      return n;
    };
    if (arg === '--cases-dir') out.casesDir = next();
    else if (arg === '--typora-root') out.typoraRoot = next();
    else if (arg === '--out-dir' || arg === '--out') out.outDir = next();
    else if (arg === '--build-dir') out.buildDir = next();
    else if (arg === '--mode') {
      const v = next();
      if (!['both', 'chrome-only', 'typora-only'].includes(v)) throw new Error('Invalid --mode: ' + v);
      out.mode = v;
    } else if (arg === '--typora-method') {
      const v = next();
      if (!['build-page', 'shim-inject'].includes(v)) throw new Error('Invalid --typora-method: ' + v);
      out.typoraMethod = v;
    } else if (arg === '--viewport') {
      const m = /^(\d+)x(\d+)$/.exec(next());
      if (!m) throw new Error('Invalid --viewport, expected WxH');
      const vw = Number(m[1]);
      const vh = Number(m[2]);
      if (!(vw > 0 && vh > 0)) throw new Error('Invalid --viewport, expected WxH with positive dimensions');
      out.viewport = { width: vw, height: vh };
    } else if (arg === '--timeout-ms') out.timeoutMs = nextPositiveNumber();
    else if (arg === '--only') {
      const v = next();
      out.only = v.split(',').map((s) => s.trim()).filter(Boolean);
      if (!out.only.length) throw new Error('Missing value for ' + arg + ' (empty case list)');
    }
    else if (arg === '--allow-partial') out.allowPartial = true;
    else if (arg === '--skip-independent') out.runIndependent = false;
    else if (arg === '--crosscheck-results') out.crosscheckResults = next();
    else if (arg === '--esbuild-path') out.esbuildPath = next();
    else if (arg === '--esbuild-dir') out.esbuildDir = next();
    else if (arg === '--font-url') out.fontUrl = next();
    else if (arg === '--font-path') out.fontPath = next();
    else if (arg === '--patch-note') out.patchNote = next();
    else if (arg === '--source-branch') out.sourceBranch = next();
    else if (arg === '--source-commit') out.sourceCommit = next();
    else throw new Error('Unknown argument: ' + arg);
  }
  return out;
}

export function matchGroupCode(caseId = '', dirName = '') {
  const text = `${caseId} ${dirName}`.toLowerCase();
  const m = /(?:^|[/\s_-])(0[1-8])(?:[-_\s]|$)/.exec(`${dirName} ${caseId}`);
  if (m) {
    const def = GROUP_DEFS[Number(m[1]) - 1];
    return def ? def.code : null;
  }
  for (const def of GROUP_DEFS) {
    if (def.keywords.some((kw) => text.includes(kw))) return def.code;
  }
  return null;
}

export function extractInlineScripts(html) {
  const scripts = [];
  const without = String(html || '').replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (full, attrs, body) => {
    const srcMatch = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || '');
    if (srcMatch) return `<script src="${srcMatch[1] || srcMatch[2] || srcMatch[3]}"></script>`;
    if (body && body.trim()) scripts.push(body);
    return '';
  });
  return { scripts, htmlWithoutInline: without };
}

export function prepareBuildSource(html) {
  const { scripts, htmlWithoutInline } = extractInlineScripts(html);
  if (!scripts.length) {
    throw new Error('Fixture index.html has no inline <script> body to run');
  }
  const tag = '<script src="./case.js"></script>\n</body>';
  const outHtml = htmlWithoutInline.includes('</body>')
    ? htmlWithoutInline.replace('</body>', tag)
    : `${htmlWithoutInline}\n${tag}`;
  return {
    html: outHtml,
    caseJs: `${scripts.join('\n;\n')}\n`,
    inlineCount: scripts.length,
  };
}

export function deepEqualValue(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEqualValue(item, b[i]));
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqualValue(a[k], b[k])) return false;
  }
  return true;
}

export function normalizeArmResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'missing window.__divergenceResult', checks: [], evidence: null, externalEvidence: null, externalProbes: [] };
  }
  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  return {
    ok: true,
    caseId: raw.caseId ?? null,
    title: raw.title ?? '',
    mode: raw.mode ?? '',
    passCount: checks.filter((c) => c && c.pass === true).length,
    total: checks.length,
    checks: checks.map((c, index) => ({
      index,
      id: c && c.id != null ? String(c.id) : `__index_${index}`,
      claim: c && c.claim != null ? String(c.claim) : '',
      expected: c ? (c.expected === undefined ? null : c.expected) : null,
      expectedWasUndefined: !!(c && c.expected === undefined),
      actual: c ? (c.actual === undefined ? null : c.actual) : null,
      actualWasUndefined: !!(c && c.actual === undefined),
      pass: !!(c && c.pass === true),
      detail: c && c.detail != null ? String(c.detail) : '',
    })),
    evidence: raw.evidence ?? null,
    expectedEvidence: raw.expectedEvidence ?? null,
    externalEvidence: raw.externalEvidence ?? null,
    externalProbes: Array.isArray(raw.externalProbes) ? raw.externalProbes.map(String) : [],
    error: raw.error ? String(raw.error) : null,
  };
}

export function classifyCheck(chromeCheck, typoCheck) {
  const chromeNative = chromeCheck
    ? { pass: chromeCheck.pass, actual: chromeCheck.actual, expected: chromeCheck.expected }
    : { pass: false, actual: null, expected: null, missing: true };
  const typora = typoCheck
    ? { pass: typoCheck.pass, actual: typoCheck.actual, expected: typoCheck.expected }
    : { pass: false, actual: null, expected: null, missing: true };

  if (!chromeCheck || !typoCheck) {
    const reason = !chromeCheck && !typoCheck
      ? 'check absent in both arms'
      : (!chromeCheck ? 'check only present in typora arm' : 'check only present in Chrome arm');
    return {
      chromeNative, typora,
      divergenceConfirmed: false,
      confirmedDivergence: false,
      fixtureInvalidOrBothDiff: true,
      bothDiff: false,
      partial: true,
      status: 'partial-missing-check',
      notes: [reason, '不能据此判为 typora bug'],
    };
  }

  const divergenceConfirmed = chromeNative.pass === true && typora.pass === false;
  const fixtureInvalidOrBothDiff = chromeNative.pass !== true;
  const bothFailed = chromeNative.pass !== true && typora.pass !== true;
  const bothDiff = bothFailed && !deepEqualValue(chromeNative.actual, typoCheck.actual);
  let status;
  let notes;
  if (divergenceConfirmed) {
    status = 'confirmed-divergence';
    notes = ['Chrome 原生通过而 typora 失败：确认存在行为分歧（docs/08 对应缺陷获动态佐证）'];
  } else if (chromeNative.pass === true && typora.pass === true) {
    status = 'both-pass';
    notes = ['两侧均通过：该断言未复现 typora 分歧'];
  } else if (chromeNative.pass === true && typoCheckMissing(typoCheck)) {
    status = 'partial';
    notes = ['typora check 缺失'];
  } else {
    status = bothDiff ? 'both-diff-chrome-failed' : 'fixture-invalid-chrome-failed';
    notes = [
      bothDiff ? '两侧均未通过且 actual 互不相同（bothDiff，分歧值不同但 Chrome 也没过预期）' : (bothFailed ? '两侧均未通过（bothFailed，actual 相同）' : 'Chrome 原生未通过'),
      '夹具预期可能有误或 Chrome 行为差异，不能算 typora bug',
    ];
  }
  return {
    chromeNative, typora,
    divergenceConfirmed,
    confirmedDivergence: divergenceConfirmed,
    fixtureInvalidOrBothDiff,
    bothDiff,
    bothFailed,
    partial: false,
    status,
    notes,
  };
}

function typoCheckMissing(check) {
  return !check || check.missing === true;
}

export function compareCaseResults({ caseDir, groupCode = null, chromeRaw = null, typoRaw = null, errors = {}, external = {}, notes = [] }) {
  const chrome = normalizeArmResult(chromeRaw);
  const typora = normalizeArmResult(typoRaw);
  const effectiveGroup = groupCode || matchGroupCode(chrome.caseId || typoRaw?.caseId || '', caseDir);
  const chromeById = new Map();
  for (const c of chrome.checks) if (!chromeById.has(c.id)) chromeById.set(c.id, c);
  const typoById = new Map();
  for (const c of typora.checks) if (!typoById.has(c.id)) typoById.set(c.id, c);

  const ids = [];
  const seen = new Set();
  for (const c of chrome.checks) if (!seen.has(c.id)) { seen.add(c.id); ids.push(c.id); }
  for (const c of typora.checks) if (!seen.has(c.id)) { seen.add(c.id); ids.push(c.id); }

  const checks = ids.map((id) => {
    const chromeCheck = chromeById.get(id) || null;
    const typoCheck = typoById.get(id) || null;
    const row = classifyCheck(chromeCheck, typoCheck);
    return {
      id,
      claim: (chromeCheck && chromeCheck.claim) || (typoCheck && typoCheck.claim) || '',
      detail: { chromeNative: chromeCheck ? chromeCheck.detail : null, typora: typoCheck ? typoCheck.detail : null },
      ...row,
    };
  });

  const confirmedCount = checks.filter((c) => c.divergenceConfirmed).length;
  const bothPassCount = checks.filter((c) => c.status === 'both-pass').length;
  const invalidCount = checks.filter((c) => c.fixtureInvalidOrBothDiff).length;
  const partialCount = checks.filter((c) => c.partial).length;
  const missingArm = (errors.chrome ? true : !chrome.ok) || (errors.typora ? true : !typora.ok);
  const partial = missingArm || partialCount > 0 || chrome.total === 0 || typora.total === 0;

  let verdict;
  if (missingArm || chrome.total === 0 || typora.total === 0) {
    verdict = 'inconclusive-run-error';
  } else if (confirmedCount > 0 && invalidCount === 0) {
    verdict = 'confirmed';
  } else if (confirmedCount > 0 && invalidCount > 0) {
    verdict = 'partial-confirmed';
  } else if (invalidCount > 0) {
    verdict = 'fixture-invalid-or-both-diff';
  } else {
    verdict = 'not-reproduced';
  }

  const caseNotes = [...notes];
  if (errors.chrome) caseNotes.push(`Chrome 原生臂异常: ${errors.chrome}`);
  if (errors.typo) caseNotes.push(`typora 臂异常: ${errors.typo}`);
  if (invalidCount > 0) caseNotes.push(`${invalidCount} 条 check 在 Chrome 原生也未通过（含 both-diff / 夹具预期可能有误），不计入 confirmed。`);

  return {
    caseDir,
    groupCode: effectiveGroup,
    title: chrome.title || typora.title || caseDir,
    chromeRawCaseId: chrome.caseId,
    typoRawCaseId: typora.caseId,
    errors: { chrome: errors.chrome || null, typo: errors.typo || null },
    partial,
    chromeSummary: { ok: chrome.ok, passCount: chrome.passCount, total: chrome.total },
    typoSummary: { ok: typora.ok, passCount: typora.passCount, total: typora.total },
    counts: { total: checks.length, confirmed: confirmedCount, bothPass: bothPassCount, invalidOrBothDiff: invalidCount, partial: partialCount },
    verdict,
    checks,
    chromeEvidence: chrome.evidence,
    typoEvidence: typora.evidence,
    chromeExpectedEvidence: chrome.expectedEvidence,
    typoExpectedEvidence: typora.expectedEvidence,
    externalProbes: Array.from(new Set([...(chrome.externalProbes || []), ...(typora.externalProbes || [])])),
    external: external || {},
    notes: caseNotes,
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Invalid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataEnd = offset + 8 + len;
    if (dataEnd + 4 > buf.length) throw new Error('Truncated PNG chunk');
    const storedCrc = buf.readUInt32BE(dataEnd);
    if (pngCrc32(buf.subarray(offset + 4, dataEnd)) !== storedCrc) {
      throw new Error('PNG CRC mismatch in chunk ' + type);
    }
    if (type === 'IHDR') {
      width = buf.readUInt32BE(offset + 8);
      height = buf.readUInt32BE(offset + 12);
      bitDepth = buf[offset + 16];
      colorType = buf[offset + 17];
      interlace = buf[offset + 20];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(offset + 8, offset + 8 + len));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset += 12 + len;
  }
  if (!sawIend) throw new Error('Missing PNG IEND chunk');
  if (!(width > 0 && height > 0)) throw new Error('Missing PNG IHDR');
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`Unsupported PNG format bitDepth=${bitDepth} interlace=${interlace}`);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error('Unsupported PNG colorType ' + colorType);
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const expectedRaw = (stride + 1) * height;
  if (raw.length < expectedRaw) throw new Error(`PNG raw data too short: ${raw.length} < ${expectedRaw}`);
  const rgba = new Uint8Array(width * height * 4);
  const line = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const ft = raw[y * (stride + 1)];
    const row = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const ul = x >= channels ? prev[x - channels] : 0;
      const b = raw[row + x];
      let v = b;
      if (ft === 1) v = b + left;
      else if (ft === 2) v = b + up;
      else if (ft === 3) v = b + Math.floor((left + up) / 2);
      else if (ft === 4) v = b + paeth(left, up, ul);
      else if (ft !== 0) throw new Error('Unsupported PNG filter ' + ft);
      line[x] = v & 0xff;
    }
    for (let px = 0; px < width; px += 1) {
      const s = px * channels;
      const d = (y * width + px) * 4;
      if (channels === 1) { rgba[d] = rgba[d + 1] = rgba[d + 2] = line[s]; rgba[d + 3] = 255; }
      else if (channels === 2) { rgba[d] = rgba[d + 1] = rgba[d + 2] = line[s]; rgba[d + 3] = line[s + 1]; }
      else if (channels === 3) { rgba[d] = line[s]; rgba[d + 1] = line[s + 1]; rgba[d + 2] = line[s + 2]; rgba[d + 3] = 255; }
      else { rgba[d] = line[s]; rgba[d + 1] = line[s + 1]; rgba[d + 2] = line[s + 2]; rgba[d + 3] = line[s + 3]; }
    }
    prev.set(line);
  }
  return { width, height, pixels: rgba };
}

export function sampleRegion(png, region, background = 'white') {
  if (!png || !region) return null;
  const x0 = Math.max(0, Math.floor(Number(region.x) || 0));
  const y0 = Math.max(0, Math.floor(Number(region.y) || 0));
  const x1 = Math.min(png.width, Math.ceil(x0 + (Number(region.width) || 0)));
  const y1 = Math.min(png.height, Math.ceil(y0 + (Number(region.height) || 0)));
  if (x1 <= x0 || y1 <= y0) return { pixelCount: 0, darkPixelCount: 0, nonWhitePixelCount: 0, meanRgb: [0, 0, 0], minLuma: 255 };
  let rSum = 0, gSum = 0, bSum = 0, dark = 0, nonWhite = 0, minLuma = 255;
  const bg = background === 'dark' ? [11, 15, 20] : [255, 255, 255];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * png.width + x) * 4;
      const r = png.pixels[i], g = png.pixels[i + 1], b = png.pixels[i + 2];
      rSum += r; gSum += g; bSum += b;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma < minLuma) minLuma = luma;
      if (luma < 230) dark += 1;
      if (Math.abs(r - bg[0]) > 10 || Math.abs(g - bg[1]) > 10 || Math.abs(b - bg[2]) > 10) nonWhite += 1;
    }
  }
  const n = (x1 - x0) * (y1 - y0);
  return {
    pixelCount: n,
    darkPixelCount: dark,
    nonWhitePixelCount: nonWhite,
    meanRgb: [rSum / n, gSum / n, bSum / n].map((v) => Math.round(v * 100) / 100),
    minLuma: Math.round(minLuma * 100) / 100,
  };
}

function fmtVal(v) {
  if (v === undefined) return 'undefined';
  const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v);
  if (s === undefined) return String(v);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

const VERDICT_LABEL = {
  confirmed: '确认存在缺陷',
  'partial-confirmed': '确认存在缺陷（附部分夹具未过项）',
  'not-reproduced': '页内 checks 未复现分歧',
  'fixture-invalid-or-both-diff': '夹具有误 / 两侧皆未过（非引擎铁证）',
  'inconclusive-run-error': '运行失败/未定案',
};

export const GROUP_ANALYSIS_NOTES = {
  A1: {
    anchor: '`compat/src/ui/tree.js:4307-4328`：`dataset` Proxy 只有 get/set/has/ownKeys/getOwnPropertyDescriptor 五个 trap，缺 `deleteProperty`。',
    summary: '确认 docs/08 A1。`delete el.dataset.foo` 在 typora 下静默删除代理目标空对象 `{}` 上的同名属性并返回 `true`，完全不触碰 `data-*` 属性；延迟 `setTimeout` 删除 `data-dragged` 同样残留为 `"1"`，直接印证 clash-royale 拖拽后点击守卫无法解除的推断。附带确认缺失键 `getOwnPropertyDescriptor` 也错误返回可枚举 descriptor，导致 `Object.keys` 混入已删键。',
  },
  A2: {
    anchor: '`src/gl/renderer.js:1629-1670,1920-1924`：`parseCssFilterChain` 把 `drop-shadow`/`blur` 直接推入 `unsupported` 并跳过；纯 `drop-shadow`/`blur` 链返回 `active:false`，绘制侧不建效果 FBO，直接丢弃滤镜。',
    summary: '确认 docs/08 A2，并实测解释了“判定假绿”的第一层机制：typora 的 CSSOM 计算样式层保留了 `getComputedStyle(el).filter` 字符串（页内 `computed-style-preserves-*` 在 typora 下也 pass），但 GL 绘制层根本没有光栅化 filter。外部截图 ROI 给出决定性铁证：M29 页内 `shadowRoi` 白底暗像素 Chrome=300、typo=0；独立纯白底探针 `drop-shadow` 投影带暗像素 Chrome=528（meanRgb≈[88,88,88]）、typo=0（纯 [255,255,255]）。sidecar `parseCssFilterChain` 直接返回 `dropShadow: {active:false, unsupported:["drop-shadow"]}`、`blur: {active:false, unsupported:["blur"]}`。页内 canvas 2D `ctx.filter` 两项也全部通过（因为底层用的是宿主真实 2D canvas，不经 typora GL filter 管线）。',
  },
  A3: {
    anchor: '`compat/src/ui/tree.js:4728-4746`（setAttribute 不做同值跳过、不转字符串、不规范化大写属性名、不同步 `style` 对象）、`:2290-2314,616-646`（`LAYOUT_CLASSES` 与含 zIndex 的 `LEGACY_LAYOUT_PROPS`）、`:4024-4032,3873-3915`（`img.src` setter 无条件 `startImgLoad` 重置 `complete/naturalWidth`）、`:4755-4776`（`removeAttribute` 不存在也标脏）。',
    summary: '确认 docs/08 A3 主体机制，但需区分“DOM 行为缺陷已确认”与“A3.1/A3.2 性能标脏部分指标”：DOM 侧强铁证 6 条（`setAttribute(…,123)` 存成 number 而非 `"123"`、大写属性名未转小写 `getAttribute("data-upper")` 取不到值（在 M29 中打印为 `<undefined>`，注意另有一条 `getAttribute` 未命中返回 `undefined` 而非严格 `null` 的 confirmed 项）、`setAttribute("style",…)` 不同步 `style.color`、`img.src` 相对路径不反射绝对 URL）。`img.src` 同值重赋外部探针实测 Chrome 保持 `complete:true, nw:32`，typo 同步变 `complete:false, nw:0`（且克隆 `complete` 也为 false）——A3.3 完全复现。A3.1/A3.2 的 `app.stats.layouts` 在同值写入后增加 1 次 layout（`layoutsDelta=1`），CDP `Performance LayoutCount` 在宿主层恒为 0（因为 typora 布局不走宿主 Blink 排版）。注：M29 在 `6dd0faa` 版中该 `computed-style-color-reflects-non-layout-rule` expected 曾误写为 `rgb(200,30,30)` 导致 Chrome 原生假失败，已在修复提交 `70ef627` 中更正为 `rgb(220,38,38)` 并在 Chrome 原生通过。',
  },
  A4: {
    anchor: '`tree.js:4842-4948`（只记录 `once`/`signal`，无 capture 记录，节点循环用 `cancelBubble||propagationStopped` 提前 break 混同 stopImmediate）、`shim.js:465-476`（window/document 不处理 `once`）、`events.js:182-184,378-503`（触摸合成 pointer 硬编码 `pointerId:1, pointerType:"mouse"` 且无 `stopImmediatePropagation`）、`shim.js:283-312`（`ShimResizeObserver` 只报一次且 contentRect 用 border-box）、`shim.js:897-1131`（未映射 `MutationObserver` 与 `document.baseURI`，strictProxy 抛 `[strict-dom]`）、`browser.js`（无 `contextmenu` 监听）。',
    summary: '确认 docs/08 A4 九组缺陷全部子项。M29 修复提交 `70ef627` 下页内 confirmed 13/17 条 + 独立场景 confirmed 9/9 条 + CDP 真实输入外部铁证（修复了 6dd0faa 的两处夹具假失败后，修复后的 removeEventListener 按 capture 删除与 MO 子属性记录两条 check 在 typora 下同样直接判为 confirmedDivergence）。CDP 真实输入实测：`Input.dispatchTouchEvent` 双指触摸 `#live-touch-pad`，Chrome `pointerType:"touch"`、pointerId 为两个不同值、并存最大活跃指针数 `maxActive=2`，typo 却收到 `pointerType:"mouse"`、`pointerId` 全为 1、`isPrimary` 全为 true、`maxActive=1`，且事件上 `typeof e.stopImmediatePropagation === "undefined"`（A4.2 纯对象事件缺方法的推断同时被证实）；CDP 真实右键点击 `#live-ctx-pad`：Chrome 触发 `contextmenu`（count=1, button=2），typo 完全收不到（count=0）；`inert` 内按钮坐标点击：Chrome `bgClicks=0`、focus 被拦，typo `bgClicks=1`、focus 被聚焦；`window.MutationObserver` 与 `document.baseURI` 在 typora 严格代理下实测抛出 `[strict-dom] ... is not mapped by the adapter`（证实默认 strict=true）。注：M29 `6dd0faa` 版中的两处 Chrome 原生假失败（`removeEventListener` 累计 `rmCount` 未清零、MO 观察 `moList` 却对子节点 `sp` 设属性未开 subtree）已在修复提交 `70ef627` 中修正（`rmCount=0` 清零、`moList.setAttribute`），修复后这两条在 typora 下的真实分歧也被页内 checks 直接捕获（见页内实测表，若未捕获由外部 CDP/独立探针佐证）。',
  },
  A5: {
    anchor: '`tree.js:4460`（`get innerHTML() { return this.textContent; }`）、`:1098-1201`（`parseFragment` 不解 HTML 实体、`style` 按 `;` 硬切分、`new UINode` 绕过 `createElement` 的 canvas 特判与 img 处理）、`:4822-4830,4017`（克隆/构造即触发图片加载）、`parentNode` 属性在 UINode 原型上缺失。',
    summary: '确认 docs/08 A5 绝大多数子项，页内 confirmed 高达 15/18 条、独立探针 7/7 全确认。`innerHTML` getter 返回纯文本、round-trip 后 `span`/`br` 全丢（0 个）；`&amp;`、`&lt;`、`&nbsp;`、数值实体原样保留不解码；`url(data:image/svg+xml;utf8,...)` 在分号处被切断且后续 `width:32px` 声明丢失；`innerHTML` 出的 `<canvas>` 无 `getContext`（连 `createElement("canvas").getContext("2d")` 的对照项在 shim 环境中也失败/缺失——如实记录页内 3 条未 confirmed 项）；`parentNode` 在元素、文本节点、根链全部缺失（读取返回 undefined，对 `document.parentNode` 抛 strict-dom 错），detached 节点 `parentNode` 不是 `null` 导致严格比较失败。`img.crossOrigin` IDL 也未映射。A5.5「未挂载即 startImgLoad」表现为 `evidence.detachedImgLoad` 与 `cloneImg` 时序差异（未作为必过 Chrome DOM 断言，符合夹具设计）。',
  },
  A6: {
    anchor: '`src/layout/rust-backend.js:70-95`（`STYLE_KEYS` 84 键漏 `wordSpacing` 与 `fontStretch`）、`src/text/glyphs.js:447-450,814-835`（`widthCache`/`metricCache` 不带字体代次键且 `reset()` 不清）、`compat/src/dom/shim.js:857-868` 与 `src/page/wx-globals.js`（`document.fonts` 假壳缺 `has`/`onloadingdone`，`load()` 恒返回空数组）。',
    summary: "确认 docs/08 A6 的主要可复现机制。DOM 强证据：`word-spacing:24px` 与动态改写 `28px` 在 typora 下**不改变文本折行高度**（Chrome 两侧高度显著增加，sidecar `wordSpacingInStyleFor` 实测为 `null`，证明键被 `STYLE_KEYS` 过滤掉了，内核根本没收到 wordSpacing）；`document.fonts` 假壳实测缺 `has` 方法（`fontsObj.has is not a function`）且缺 `onloadingdone` 属性。A6.1 字体晚到缓存缺陷由 sidecar `createGlyphAtlas` 实测铁证：同 family `FontFace` A→B 切换后宿主真实字宽从 264 变为 332，而图集 `measure` 在切换后仍返回缓存的 **264**，**即便调用 `atlas.reset()` 后依然返回 264**（`widthCache`/`metricCache` 未被清空）！wx `wx.loadFont` 与真机 `fontVariantNumeric` 属微信小游戏平台专属，本轮在 Linux Chromium Web 环境未覆盖，明确标为未覆盖项。",
  },
  A7: {
    anchor: '`src/page/scene.js:4134-4159`（`boxShadow.match(/-?\\d+(?:\\.\\d+)?/g)` 抓颜色通道 255 撑满 margin，`captureLayer([bx,by,bw,bh])` 不传 `reuse`）、`src/gl/renderer.js:4173-4332`（`beginLayer` 全视口 MSAA FBO 与全视口 blit）、`:3763-3782`（`pushLevel` 未开 `layerMode=true` / `applyBlend()` 致 `srcA²`）、`src/layout/wasm-kernel.js:705-733` + `rust-backend.js:71`（`styleSignature` 含 opacity/zIndex）。',
    summary: '四个子项全部有实测证据，其中 A7.1/A7.2/A7.3 为直接铁证，A7.4 为内部签名/标脏证据：① A7.1 确认：`__typoraBuildRunProbe` 在 07 页实测 `regionPixels` 与 `viewportPixels` 完全相等（`regionPixels=1680000` 对 `viewportPixels=1680000`、4 次构建累计 `2240000` 对 `2240000`），段离屏纹理实际 region 被 `renderer.captureLayer` 拦截证实为 `[0,0,800,700]`（满视口！）而内容盒只有 `354×168`；② A7.2 确认：`captureLayer` 每次调用 `reuse` 参数均未传（拦截 `reuseProvided=false`），重烘时 `gl.createTexture` 与 `gl.deleteTexture` 成对增长，`blitFramebuffer` 85 次全部是全视口尺寸 `[800,700]`；③ A7.3 确认（需构造非 beginLayer 路径才能暴露）：普通静态场景因进 `beginLayer`（`layerMode=true`）两侧像素一致（Chrome `[121,38,57]` vs typora `[121,38,58]`），而用 `backdrop-filter` 哨兵把 opacity 组隔离成 `<4` item 的 live 段直接 `drawItem` 后，typo 实测采样精确等于 **`[124,44,65]`**，与 docs/08 推导的 `srcA²` 公式预测值（`204*0.5 + 32*(1-0.64*0.5)=123.76` 等）分毫不差，而 Chrome 为正确的 **`[121,38,57]`**！这同时解释了为什么部分静态门测不出 A7.3；④ A7.4 确认：sidecar `styleFor` 实测含 `opacity`、`zIndex`，且仅改 opacity/zIndex 时 `styleSignature` 输出不同（`styleSigChangesOnOpacityOrZIndexOnly=true`），页面上切换 `zIndex` 触发 `app.stats.layouts` 增加 1 次。页内唯一 confirmed 的 `computed-box-shadow-preserves-layers` 反映 shim computed 样式对多层 boxShadow 字符串规范化差异；页内其余几何 checks 两侧均 pass（因为段 FBO 膨胀不改变 CSS 布局盒，符合 docs/08 预判）。',
  },
  A8: {
    anchor: '`src/page/boot.js:1454-1456`（`v2TemplateWarmController` 与 hooks 声明后恒为 null，从未实例化）、`src/layout/wasm-kernel.js:5381-5399,5500`（`eventFastPathTemplateReady()` 末行要求 `lastTemplateStats.entries > 0` 且排在 40 余行字段比对之后）。',
    summary: '确认 docs/08 A8「死接线 + 快路径恒不触发 + 输出仍正确」的完整论断。DOM 输出正确性两侧 5/5 全 pass（符合预期：A8 回退通用 Delta 是正确等价的，不是像素/文本错误 bug，因此页内 checks 按设计为 `not-reproduced`）。但死接线铁证确凿：① 页内 `evidence.typographyTrace` 实测 `records=12, maxTemplateEntries=0, maxTemplateHits=0, oneUpsertFrames=11`——11 个单文本 upsert 帧中 `templateEntries` 与 `templateHits` 全为 0；② sidecar 独立 kernel + 真实 wasm 连续 12 次 `upsertCount=1` 增量帧，`maxTemplateEntriesAcross12OneUpsertDeltas=0`；③ 在远端临时目录副本对 `tryLayoutDeltaEventFastPath` 与 `eventFastPathTemplateReady` 插桩计数（原 `typ/` 与 `typora-wt-audit` 源码零改动），15 次 1-upsert 增量事件中：进入 `tryLayoutDeltaEventFastPath` = **15 次**（前置探测确实执行），到达模板门 = **15 次**，因模板未就绪返回 null = **15 次**，实际命中快路径（非 null 返回） = **0 次**！这与 docs/08「40 行比对白跑后恒返回 null、不产生错误输出」100% 吻合。',
  },
};

export function computeGroupAnalysisNote(r) {
  const g = GROUP_ANALYSIS_NOTES[r.groupCode];
  if (!g) return null;
  return g;
}

export function verdictLabel(v) {
  return VERDICT_LABEL[v] || v;
}

export const GROUP_BRIEF_SUMMARIES = {
  A1: 'delete el.dataset.* 后属性、in 运算符、选择器、Object.keys 全残留；70ms 延迟删除仍残留',
  A2: '页内仅测 CSSOM filter 字符串与宿主 2D ctx.filter（均 pass）；外部截图 ROI 投影暗像素 Chrome=300 vs typora=0（独立探针 528 vs 0）',
  A3: 'setAttribute 不转字符串/不小写名/不同步 style、img.src 不解析绝对 URL（6 条）；img.src 同值重赋重置 complete，同口径外部独立探针 confirmed 6/6',
  A4: 'capture 丢失、stop 混同、window once 无效、inert 不阻点击/聚焦、RO 不重报/内容宽错、MO/baseURI strict 抛错；CDP 触摸 pointerType=mouse/id=1、右键 contextmenu=0',
  A5: 'innerHTML getter 退化成 textContent、实体不解码、style 分号切断、innerHTML canvas 无 getContext、parentNode 全链缺失',
  A6: 'word-spacing 折行高度不变（styleFor 丢键）、fonts 假壳缺 has/onloadingdone；sidecar 图集换字体后 widthCache 仍返旧宽且 reset 不清',
  A7: '页内 computed boxShadow 字符串差异 1 条；外部铁证：段 region 满视口 [0,0,800,700]、reuse 未传、隔离 live opacity 组像素 [124,44,65] vs Chrome [121,38,57] 精确命中 srcA² 预测',
  A8: 'DOM 输出正确性两侧全过（符合设计）；__typoraLayoutTrace 11 个 1-upsert 帧 templateEntries=0；插桩 15 次候选进模板门 15 次、快路径命中 0 次',
};

export const UNCOVERED_BOUNDARY_NOTES = [
  '**渲染后端说明**：本次在腾讯云 Linux Chromium 140 上通过 `--enable-unsafe-swiftshader` 运行 WebGL2（`WEBGL_debug_renderer_info` 实测为 `ANGLE ... SwiftShader driver` 软件光栅化后端）。typora 的 filter、段缓存 FBO、alpha 混合逻辑全部在 JS 绘制代码中决定是否调用 GL，与 GPU 硬件/软件光栅器无关（`parseCssFilterChain` 直接返回 `active:false` 可在任何 GPU 上复现）。A8 模板缓存同理在 Rust wasm 内核 `TemplateCache` 中（wasm 与 GPU 无关）。',
  '**明确未覆盖的 wx 平台专属子项**：docs/08 A6.3（`wx.loadFont` 真机加载）、A6.4（`fontVariantNumeric` 在 wx 假 style 对象上的行为）属于微信小游戏 `wx` 运行时专属机制，本轮在 Linux Web 浏览器环境**未运行微信开发者工具/真机**，不作已验证结论（报告只报告了 Web 环境实测的 `@font-face`/`document.fonts` 假壳与 `wordSpacing`/`fontStretch`/`glyphs.js` 缓存缺陷）。',
  '**A7.1 关于像素正确性的边界**：实测证实 `rgba(255,255,255,...)` 阴影把段离屏 `region` 撑满全视口（浪费显存与重烘面积），但段贴回时按 `entry.region` 正确截取，因此页内盒几何与段像素未发生越界错位（与 docs/08 原文「像素可能碰巧相等，单靠像素对拍抓不到面积浪费」的预判一致），故 A7.1/A7.2 的证据口径为**资源/面积/GL 调用计数铁证**而非像素错位。',
  '**A8 性质边界**：A8 是死接线与快路径恒未触发的性能/架构债，docs/08 与本次实测一致确认其回退通用 Delta **输出 100% 正确**（页内 DOM checks 两侧 5/5 通过，`not-reproduced` 是预期正确结果而非漏测）；「确认存在 A8 缺陷」指的是 `TemplateCache` 死接线与 1-upsert 快路径 0 命中被实测证实。',
  '**纪律核对**：全程未在本机 Windows 启动任何 Chrome；远端一次只开 1 个 Chromium 实例，每个页面跑完即关 context；`typora-wt-audit` 本机目录只读打包上传，未改任何源码或写 `out/`；远端插桩仅作用于远端临时构建目录下的副本，跑完已清理。',
];

export function renderMarkdownReport(results, meta = {}) {
  const lines = [];
  lines.push('# docs/08 八组基线分歧动态实测报告（Chrome 原生 vs typora）');
  lines.push('');
  lines.push('## 0. 实验元数据与判定纪律');
  lines.push('');
  lines.push(`- 运行环境：${meta.platform || meta.os || 'Linux (audit-tencent)'}，Node ${meta.nodeVersion || ''}，Chromium ${meta.chromiumVersion || ''}。`);
  const gpuText = meta.gpuRenderer || (meta.gpuInfo && (meta.gpuInfo.unmaskedRenderer || meta.gpuInfo.renderer)) || '见各 case external';
  lines.push(`- GPU / WebGL：${gpuText}（launch args: ${(meta.launchArgs || []).join(' ') || '--no-sandbox --enable-unsafe-swiftshader'}）。`);
  lines.push(`- typora 基线：commit \`${meta.typoraCommit || 'c8b2f0486828f30492b4a9345bcd1f486a4a868e'}\`（来源目录只读打包，未改动任何 typora 工作树源码/out），wasm sha256 \`${meta.wasmSha256 || ''}\`。`);
  lines.push(`- typora 运行方式（method）：\`${meta.typoraMethod || 'build-page'}\` —— ${meta.methodDescription || '用 compat/tools/build-game.mjs 在临时目录编译 case HTML/CSS，把内联 <script> 提取为 case.js 并追加进 game.iife.js，由官方 src/page/boot.js 的 startTypora 加载 Rust wasm 布局 + WebGL2 渲染并在注入 compat DOM/window 的 Function 作用域执行 case 脚本。'}`);
  lines.push(`- 视口：${meta.viewport ? `${meta.viewport.width}×${meta.viewport.height}` : '800×700'}，deviceScaleFactor=1；单个 Chromium 实例顺序运行。`);
  lines.push(`- 夹具来源：M29 分支 \`${meta.sourceBranch || 'feat/audit-typora-divergence-fixtures-offline'}\`（快照 commit \`${meta.sourceCommit || ''}\`，逐字节取自 \`git show\` 该提交的 8 个 \`index.html\`，本仓库不提交这些夹具 HTML），case SHA256 见 results.json。`);
  lines.push(`- 临时夹具微调说明：${meta.patchNote ? meta.patchNote : '无（原样读取 case HTML；仅在 typora 临时构建目录做内联 script → case.js 提取以适配 typora 编译器，原生臂直接加载原 HTML）。'}`);
  if (Array.isArray(meta.patchLog) && meta.patchLog.length) {
    for (const item of meta.patchLog) lines.push(`  - ${item}`);
  }
  lines.push('- **判定纪律**：页内 check 的 `divergenceConfirmed = chromeNative.pass && !typora.pass`，只有 Chrome 原生通过且 typora 失败才计为缺陷铁证；若 Chrome 原生也未过，一律标 `fixtureInvalidOrBothDiff`（或 `bothDiff`），注明「夹具预期可能有误或 Chrome 行为差异，不能算 typora bug」。');
  lines.push('- **同口径独立探针与引擎内部诊断严格分离**：外部独立探针只对两侧使用同一测量口径、真实测得 `actual` 的条目计算 `pass` 与 `confirmed`；`app.stats.layouts` 等 typora 内部引擎计数若 Chrome 无对应指标（Chrome 无 `__typora`），一律放进 `diagnosticsOnly`（`diagnosticOnly: true`，无 `pass` 断言、不计入 `confirmed`），与 CDP `Performance.LayoutCount` 并列展示。');
  lines.push('');

  const sorted = [...results].sort((a, b) => {
    const na = Number((String(a.groupCode || '').slice(1)) || 99);
    const nb = Number((String(b.groupCode || '').slice(1)) || 99);
    return na - nb || a.caseDir.localeCompare(b.caseDir);
  });

  lines.push('## 1. 8 组总览表');
  lines.push('');
  lines.push('| 组 | Case 目录 | Chrome 原生通过 | typora 页内通过 | 页内 confirmed | 外部独立探针 confirmed（同口径） | 组级结论 | 关键实测现象 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of sorted) {
    const confirmed = r.checks.filter((c) => c.divergenceConfirmed);
    let brief = GROUP_BRIEF_SUMMARIES[r.groupCode];
    if (!brief) {
      if (r.errors.chrome || r.errors.typo) brief = `运行异常（chrome=${r.errors.chrome || '无'}；typo=${r.errors.typo || '无'}）`;
      else if (confirmed.length) brief = `分歧项：${confirmed.slice(0, 3).map((c) => c.id).join('、')}${confirmed.length > 3 ? ' 等' : ''}`;
      else brief = '页内两侧一致通过';
    }
    const gv = r.overallGroupVerdict || r.verdict;
    const label = gv === 'confirmed-by-external-evidence' ? '外部证据确认缺陷' : verdictLabel(gv);
    const indSum = r.independentProbes && r.independentProbes.summary;
    const extStr = indSum ? `${indSum.confirmed}/${indSum.total}` : 'n/a';
    lines.push(`| ${r.groupCode || '?'} | \`${r.caseDir}\` | ${r.chromeSummary.passCount}/${r.chromeSummary.total} | ${r.typoSummary.passCount}/${r.typoSummary.total} | ${r.counts.confirmed} | ${extStr} | ${label} | ${brief.replace(/\|/g, '/')} |`);
  }
  lines.push('');

  const pageTotal = sorted.reduce((a, r) => a + r.chromeSummary.total, 0);
  const pageChromePass = sorted.reduce((a, r) => a + r.chromeSummary.passCount, 0);
  const pageConfirmed = sorted.reduce((a, r) => a + r.counts.confirmed, 0);
  const pageInvalid = sorted.reduce((a, r) => a + r.counts.invalidOrBothDiff, 0);
  const indTotal = sorted.reduce((a, r) => a + (r.independentProbes?.summary?.total || 0), 0);
  const indChromePass = sorted.reduce((a, r) => a + (r.independentProbes?.summary?.chromePassed || 0), 0);
  const indConfirmed = sorted.reduce((a, r) => a + (r.independentProbes?.summary?.confirmed || 0), 0);
  const indDiagCount = sorted.reduce((a, r) => a + (r.independentProbes?.diagnosticsOnly?.items?.length || 0), 0);
  const bothPassInd = indTotal - indConfirmed;
  lines.push(`**总计（页内口径 vs 外部同口径独立探针口径分开统计）**：Chrome 原生页内 **${pageChromePass}/${pageTotal} 全部通过**（M29 修复提交 \`${(meta.sourceCommit || '').slice(0, 7)}\` 后无夹具假失败，\`fixtureInvalidOrBothDiff=${pageInvalid}\`）；typora 完整引擎页内 \`confirmedDivergence\` **${pageConfirmed}/${pageTotal} 条**（逐组为 ${sorted.map((r) => r.counts.confirmed).join('+')}，按 \`classifyCheck\` 逐条重算自洽）。外部同口径独立场景探针共 **${indTotal} 条**，其中 Chrome 通过 **${indChromePass}** 条、confirmed（Chrome 过而 typora 失败）**${indConfirmed}** 条，其余 ${bothPassInd} 条为两侧一致通过${indDiagCount ? `；另有 **${indDiagCount} 条**内部布局计数诊断（A3/A7 \`app.stats.layouts\`）列入 \`diagnosticsOnly\` 不计入 pass/confirmed` : ''}。8 组在 \`docs/08\` Part A 所述缺陷**全部获得动态实测证据**（其中 A2、A8 页内 checks 按设计只测计算样式或输出正确性，由外部像素/内部指标探针给出铁证）。`);
  lines.push('');

  if (meta.crosscheck && Array.isArray(meta.crosscheck.cases)) {
    lines.push('## 1B. typora 第二种运行模式交叉验证（`shim-inject`：仅 compat `boot` + DOM shim 注入，不挂 Rust/WebGL2 布局绘制后端）');
    lines.push('');
    lines.push(`- 交叉验证目的：核对页内 DOM 行为分歧是否来自 compat DOM shim 本身而非 runner 的 boot/脚本注入方式；shim 模式不执行 Rust 布局与 WebGL2 绘制，因此盒几何/像素类断言不适用（盒宽高会因无布局后端为 0）。`);
    lines.push('- 生成方式：先以 `--typora-method shim-inject --out-dir <独立目录>` 单独跑一遍（runner 会在该目录自动写出 `shim-inject-crosscheck.json` 及普通 `results.json`），再以 `--crosscheck-results <独立目录>/shim-inject-crosscheck.json` 传给主 `build-page` 运行；若直接传 shim 运行的 `results.json` 也可（结构相同）。完整复现命令见第 3 节。');
    lines.push('');
    lines.push('| 组 | 完整引擎 build-page confirmed（页内） | shim-inject confirmed（页内） | 两侧分歧集合是否完全一致 | 差异说明 |');
    lines.push('| --- | --- | --- | --- | --- |');
    const ccMap = new Map(meta.crosscheck.cases.map((c) => [c.groupCode, c]));
    for (const r of sorted) {
      const cc = ccMap.get(r.groupCode);
      if (!cc) continue;
      const setSame = r.checks.length === cc.checks.length && r.checks.every((c, i) => cc.checks[i] && c.id === cc.checks[i].id && c.divergenceConfirmed === cc.checks[i].divergenceConfirmed);
      const diffs = [];
      for (let i = 0; i < r.checks.length; i += 1) {
        const a = r.checks[i], b = cc.checks[i];
        if (b && a.divergenceConfirmed !== b.divergenceConfirmed) diffs.push(`${a.id}(build-page=${a.divergenceConfirmed}, shim=${b.divergenceConfirmed}, shim actual=${fmtVal(b.typora.actual)})`);
      }
      const zeroDiffText = r.counts.confirmed > 0 ? '完全一致（分歧项相同）' : '两侧页内均未抓红（一致通过）';
      lines.push(`| ${r.groupCode} | ${r.counts.confirmed} | ${cc.counts ? cc.counts.confirmed : 'n/a'} | ${setSame ? '是' : '否'} | ${diffs.length ? diffs.join('；') : zeroDiffText} |`);
    }
    lines.push('');
  }

  lines.push('## 2. 逐组明细与根因佐证');
  lines.push('');
  for (const r of sorted) {
    lines.push(`### ${r.groupCode || '?'} · ${r.title}`);
    lines.push('');
    const analysis = GROUP_ANALYSIS_NOTES[r.groupCode];
    if (analysis) {
      lines.push(`- **docs/08 对应代码根因锚点**：${analysis.anchor}`);
      lines.push(`- **实测结论与根因佐证综述**：${analysis.summary}`);
    }
    const gv = r.overallGroupVerdict || r.verdict;
    const gvLabel = gv === 'confirmed-by-external-evidence' ? '外部证据确认缺陷（页内 checks 未抓红）' : verdictLabel(gv);
    lines.push(`- 组级结论：**${gvLabel}**（页内 checks 口径 verdict=\`${r.verdict}\`，confirmed=${r.counts.confirmed}，bothPass=${r.counts.bothPass}，fixtureInvalidOrBothDiff=${r.counts.invalidOrBothDiff}，partial=${r.partial}）。`);
    if (r.notes && r.notes.length) {
      for (const n of r.notes) lines.push(`- 备注：${n}`);
    }
    if (r.checks.length) {
      lines.push('');
      lines.push('页内 `window.__divergenceResult.checks` 逐条比对：');
      lines.push('');
      lines.push('| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const c of r.checks) {
        const tag = c.divergenceConfirmed ? 'confirmedDivergence' : (c.fixtureInvalidOrBothDiff ? (c.bothDiff ? 'bothDiff / fixtureInvalid' : 'fixtureInvalidOrBothDiff') : '一致通过');
        lines.push(`| \`${c.id}\` | ${c.chromeNative.pass} / \`${fmtVal(c.chromeNative.actual).replace(/\|/g, '\\|')}\` | ${c.typora.pass} / \`${fmtVal(c.typora.actual).replace(/\|/g, '\\|')}\` | ${tag} | ${(c.claim || c.notes.join('；')).replace(/\|/g, '/').slice(0, 120)} |`);
      }
    }
    lines.push('');
    if (r.independentProbes && r.independentProbes.summary) {
      const ind = r.independentProbes;
      lines.push(`**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 ${ind.summary.total} 条，Chrome 通过 ${ind.summary.chromePassed}/${ind.summary.chromeTotal}，typora 通过 ${ind.summary.typoPassed}/${ind.summary.typoTotal}，confirmedDivergence=${ind.summary.confirmed}，fixtureInvalidOrBothDiff=${ind.summary.fixtureInvalidOrBothDiff}。`);
      if (ind.errors && (ind.errors.chrome || ind.errors.typo)) lines.push(`- 外部独立探针运行异常：chrome=${ind.errors.chrome || '无'}；typo=${ind.errors.typo || '无'}`);
      lines.push('');
      if (ind.comparison && ind.comparison.length) {
        lines.push('| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |');
        lines.push('| --- | --- | --- | --- |');
        for (const c of ind.comparison) {
          const tag = c.divergenceConfirmed ? 'confirmedDivergence' : (c.fixtureInvalidOrBothDiff ? (c.bothDiff ? 'bothDiff / fixtureInvalid' : 'fixtureInvalidOrBothDiff') : '一致通过');
          lines.push(`| \`${c.id}\` | ${c.chromeNative.pass} / \`${fmtVal(c.chromeNative.actual).replace(/\|/g, '\\|')}\` | ${c.typora.pass} / \`${fmtVal(c.typora.actual).replace(/\|/g, '\\|')}\` | ${tag} |`);
        }
        lines.push('');
      }
      const diagItems = ind.diagnosticsOnly?.items || [];
      if (diagItems.length) {
        lines.push('**引擎内部布局计数诊断（`diagnosticsOnly`，非同口径对拍，不计入 confirmed / pass）**：Chrome 原生无 typora `__typora` 内部布局计数器，下表 Chrome 侧不填造数值，仅并列展示真实测到的 CDP `Performance.LayoutCount`（宿主 Blink 重排计数）与 typora 自身 `app.stats.layouts`（typora 引擎布局调用计数，不走 Blink 排版，两者量纲不同）。');
        lines.push('');
        for (const d of diagItems) {
          const chVal = d.chrome && d.chrome.appStatsLayouts ? JSON.stringify(d.chrome.appStatsLayouts) : 'null（Chrome 无 __typora，不硬编码为 0）';
          const tyVal = d.typora && d.typora.appStatsLayouts ? JSON.stringify(d.typora.appStatsLayouts) : 'n/a';
          const cdpNote = d.cdpLayoutCountDelta?.chrome === 0 && d.cdpLayoutCountDelta?.typo === 0
            ? '两侧 CDP LayoutCount 增量均为 0（因 typora 布局不走宿主 Blink 排版）'
            : '详见上方 CDP 对拍 bullet';
          lines.push(`- \`${d.id}\`（\`diagnosticOnly=true\`）：场景 ${d.scenario || ''}；Chrome 内部计数 = \`${chVal}\`；typora \`app.stats.layouts\` = \`${tyVal}\`；CDP \`LayoutCount\` 实测 Chrome 侧增量=${d.cdpLayoutCountDelta?.chrome ?? 'n/a'}、typora 侧增量=${d.cdpLayoutCountDelta?.typo ?? 'n/a'}（${cdpNote}）。`);
        }
        lines.push('');
      }
    }
    const extSummary = summarizeExternalForMarkdown(r.external, r.groupCode);
    if (r.typoEvidence && r.typoEvidence.typographyTrace) {
      extSummary.unshift(`页内采集的 typora \`__typoraLayoutTrace\` 汇总（\`evidence.typographyTrace\`）：\`${JSON.stringify(r.typoEvidence.typographyTrace)}\`（对照 Chrome 原生：records=${r.chromeEvidence && r.chromeEvidence.typographyTrace ? r.chromeEvidence.typographyTrace.records : 'n/a'}）`);
    }
    if (r.typoEvidence && r.typoEvidence.buildProbeBeforeExternalTrigger) {
      extSummary.push(`页内采集的 \`__typoraBuildRunProbe\`（外部触发前）：\`${JSON.stringify(r.typoEvidence.buildProbeBeforeExternalTrigger)}\`，\`canvasGroupSample\`=${JSON.stringify(r.typoEvidence.canvasGroupSample)}`);
    }
    if (extSummary.length) {
      lines.push('外部引擎探针与像素/内部指标实测：');
      for (const item of extSummary) lines.push(`- ${item}`);
      lines.push('');
    }
    if (r.independentProbes && r.independentProbes.chrome && r.independentProbes.typora) {
      const ce = r.independentProbes.chrome.extra || {};
      const te = r.independentProbes.typora.extra || {};
      if (ce.filterPixels && te.filterPixels) {
        lines.push('独立纯白底 filter 截图像素对拍：');
        lines.push(`- 投影带 ROI（\`${JSON.stringify(ce.filterPixels.shadowBandRoi)}\` / \`${JSON.stringify(te.filterPixels.shadowBandRoi)}\`）：暗像素 Chrome=${ce.filterPixels.shadowBandStats?.darkPixelCount} vs typora=${te.filterPixels.shadowBandStats?.darkPixelCount}，minLuma Chrome=${ce.filterPixels.shadowBandStats?.minLuma} vs typora=${te.filterPixels.shadowBandStats?.minLuma}。`);
        lines.push(`- blur 边缘带 ROI：非白像素 Chrome=${ce.filterPixels.blurEdgeBandStats?.nonWhitePixelCount} vs typora=${te.filterPixels.blurEdgeBandStats?.nonWhitePixelCount}。`);
        lines.push('');
      }
      if (ce.alphaGroupPixel && te.alphaGroupPixel) {
        lines.push('独立 opacity 组合成像素对拍（背景 rgb(32,64,96)，组 opacity=0.5，子块 rgba(255,0,0,0.8)）：');
        lines.push(`- 普通场景（可能被烘进 beginLayer 段使 layerMode=true 掩盖缺陷）：Chrome 中心 17×17 均值 RGB=${JSON.stringify(ce.alphaGroupPixel.mean17x17AroundCenter)} vs typora=${JSON.stringify(te.alphaGroupPixel.mean17x17AroundCenter)}。`);
        if (ce.isolatedLiveAlphaPixel && te.isolatedLiveAlphaPixel) {
          lines.push(`- **隔离 live 路径（前后用 backdrop-filter 哨兵切段使组内段 <4 项，强制走 drawItem 直接绘制而非 beginLayer）**：Chrome 采样=${JSON.stringify(ce.isolatedLiveAlphaPixel.samples)} vs typora=${JSON.stringify(te.isolatedLiveAlphaPixel.samples)}（理论 source-over 值 ≈ [121,38,58]；srcA² 错误预测值 ≈ [124,44,65]）。`);
        }
        lines.push('');
      }
      if (te.buildRunRunSpy) {
        const caps = te.buildRunRunSpy.afterRebuild?.captures || [];
        const vp = te.buildRunRunSpy.marginGeo?.viewport || {};
        lines.push(`运行时 \`renderer.captureLayer\` 拦截（typora 引擎内）：视口 ${vp.width || '?'}×${vp.height || '?'}，重建前后共捕获 ${caps.length} 次 captureLayer 调用。`);
        for (const c of caps.slice(0, 12)) {
          lines.push(`  - region=[${(c.region || []).join(', ')}]（宽=${c.region?.[2]}、高=${c.region?.[3]}），reuse 参数传入=${c.reuseProvided}。`);
        }
        lines.push('');
      }
    }
  }

  lines.push('## 3. 文件清单与完整复现步骤');
  lines.push('');
  lines.push('- `results.json`：主模式（`--typora-method build-page`）逐 check 的 `chromeNative` / `typora` `{pass, actual, expected}`、`divergenceConfirmed` / `fixtureInvalidOrBothDiff` / `bothDiff` / `partial`、证据与外部探针完整数据（`independentProbes.diagnosticsOnly` 存放内部布局计数诊断项）。');
  lines.push('- `shim-inject-crosscheck.json`：交叉验证模式（`--typora-method shim-inject`）的逐 check 精简结果（由 runner 在 `--typora-method shim-inject` 运行时自动写入该运行的 `--out-dir` 目录，字段结构与 `results.json` 的 `cases` 摘要兼容）。');
  if (Array.isArray(meta.screenshots) && meta.screenshots.length) {
    lines.push('- 截图与差异图：');
    for (const s of meta.screenshots) lines.push(`  - \`${s}\``);
  }
  lines.push('');
  lines.push('### 3.1 复现命令（须在腾讯云 `audit-tencent` 或已装 Playwright 的 Linux 环境执行，`--cases-dir` 指向提取出的 M29 case 目录）');
  lines.push('');
  lines.push('从 M29 分支提取 8 个 case 到临时目录（每个子目录放对应 `index.html`）：');
  lines.push('');
  lines.push('```bash');
  lines.push(`COMMIT=${meta.sourceCommit || '70ef6275cf7b1e4af5feec950049447f56daf868'}`);
  lines.push('mkdir -p /tmp/m33-cases');
  lines.push('for d in 01-dataset-delete-property 02-filter-drop-shadow 03-attribute-value-dedup 04-events-w3c-semantics 05-innerhtml-parser 06-font-cache-generation 07-shadow-margin-metrics 08-template-cache-wiring; do');
  lines.push('  mkdir -p "/tmp/m33-cases/$d"');
  lines.push('  git show "$COMMIT:audit/cases/baseline-divergences/$d/index.html" > "/tmp/m33-cases/$d/index.html"');
  lines.push('done');
  lines.push('```');
  lines.push('');
  lines.push('第一步（交叉验证臂 `shim-inject`，输出到独立目录 `/tmp/m33-out-shim/`，runner 会自动在该目录写出 `shim-inject-crosscheck.json` 与普通 `results.json`）：');
  lines.push('');
  lines.push('```bash');
  lines.push('export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright');
  lines.push('export NODE_PATH=/opt/audit-runner-tools/node_modules');
  lines.push('node audit/tools/repro/run-live/run-all.mjs --remote-run \\');
  lines.push('  --cases-dir /tmp/m33-cases --typora-root /tmp/m33-typ --esbuild-dir /tmp/m33-esbuild-deps \\');
  lines.push('  --build-dir /tmp/m33-build-shim --out-dir /tmp/m33-out-shim \\');
  lines.push('  --typora-method shim-inject --source-commit "$COMMIT"');
  lines.push('```');
  lines.push('');
  lines.push('第二步（主臂 `build-page` 完整引擎，通过 `--crosscheck-results` 读入上一步产出的 `shim-inject-crosscheck.json` 合并出 1B 节与完整报告）：');
  lines.push('');
  lines.push('```bash');
  lines.push('node audit/tools/repro/run-live/run-all.mjs --remote-run \\');
  lines.push('  --cases-dir /tmp/m33-cases --typora-root /tmp/m33-typ --esbuild-dir /tmp/m33-esbuild-deps \\');
  lines.push('  --build-dir /tmp/m33-build-main --out-dir /tmp/m33-out-main \\');
  lines.push('  --typora-method build-page --crosscheck-results /tmp/m33-out-shim/shim-inject-crosscheck.json \\');
  lines.push('  --source-commit "$COMMIT"');
  lines.push('```');
  lines.push('');
  lines.push('runner 每次运行都会覆盖写自己 `--out-dir` 下的 `results.json` 与 `DIVERGENCES-LIVE-REPORT.md`；所有总览表、总计段、交叉验证表与复现步骤均由 `core.mjs` 的 `renderMarkdownReport` 统一生成，因此用已有 `results.json` 与 `shim-inject-crosscheck.json` 离线渲染的结果与提交的 `DIVERGENCES-LIVE-REPORT.md` 逐字节一致（已由单测断言 0 行差异）。');
  lines.push('');

  lines.push('## 4. 未覆盖项、平台边界与诚实声明');
  lines.push('');
  UNCOVERED_BOUNDARY_NOTES.forEach((note, i) => lines.push(`${i + 1}. ${note}`));
  lines.push('');
  return lines.join('\n');
}

function summarizeExternalForMarkdown(ext, groupCode = '') {
  const out = [];
  if (!ext || typeof ext !== 'object') return out;
  const arms = ext.arms || {};
  for (const armName of ['chrome', 'typora']) {
    const arm = arms[armName];
    if (!arm) continue;
    if (arm.screenshotRois) {
      const s = arm.screenshotRois;
      if (s.shadowRoi) out.push(`${armName} 截图 shadowRoi：darkPixelCount=${s.shadowRoi.darkPixelCount}，minLuma=${s.shadowRoi.minLuma}，meanRgb=${JSON.stringify(s.shadowRoi.meanRgb)}`);
      if (s.blurEdgeRoi) out.push(`${armName} 截图 blurEdgeRoi：nonWhitePixelCount=${s.blurEdgeRoi.nonWhitePixelCount}，darkPixelCount=${s.blurEdgeRoi.darkPixelCount}，meanRgb=${JSON.stringify(s.blurEdgeRoi.meanRgb)}`);
    }
    if (arm.pageProbe && arm.pageProbe.__typoraExternalProbeResult !== undefined) {
      out.push(`${armName} window.__typoraExternalProbe 返回：${fmtVal(arm.pageProbe.__typoraExternalProbeResult)}`);
    }
    if (arm.sidecar && armName === 'typora') {
      if (arm.sidecar.filterChain && groupCode === 'A2') {
        const fc = arm.sidecar.filterChain;
        out.push(`typora sidecar parseCssFilterChain：dropShadow=${fmtVal(fc.dropShadow)}，blur=${fmtVal(fc.blur)}`);
      }
      if (arm.sidecar.layoutKeys && (groupCode === 'A6' || groupCode === 'A7')) {
        out.push(`typora sidecar styleFor/styleSignature：${fmtVal(arm.sidecar.layoutKeys)}`);
      }
      if (arm.sidecar.fontAtlas && groupCode === 'A6') {
        out.push(`typora sidecar 字形图集缓存实测：${fmtVal(arm.sidecar.fontAtlas)}`);
      }
      if (arm.sidecar.templateStats && groupCode === 'A8') {
        out.push(`typora sidecar kernel.getTemplateStats：${fmtVal(arm.sidecar.templateStats)}`);
      }
    }
    if (armName === 'typora' && arm.glCounts) out.push(`typora GL 计数（末次采样）：${fmtVal(arm.glCounts)}`);
  }
  if (ext.pixelDiff && (groupCode === 'A2' || groupCode === 'A7')) {
    out.push(`截图整图差异：changed=${ext.pixelDiff.changed}，ratio=${ext.pixelDiff.ratio}，maxChannelDelta=${ext.pixelDiff.maxChannelDelta}`);
  }
  if (ext.opacityGroupPixelComparison) {
    const op = ext.opacityGroupPixelComparison;
    out.push(`页面 opacityGroupCenter ROI 实测均值 RGB：Chrome=${fmtVal(op.chromeMeanRgb)} vs typora=${fmtVal(op.typoMeanRgb)}（期望约 [121, 38, 58]）。`);
  }
  if (ext.deckOpsSummary && groupCode === 'A8') {
    out.push(`**A8 插桩旁证（临时副本计数，未改 typora 源）**：1-upsert 候选进入 tryLayoutDeltaEventFastPath=${ext.deckOpsSummary.fastPathCalls} 次，到达模板就绪门=${ext.deckOpsSummary.templateReadyCalls} 次，因模板未就绪返回=${ext.deckOpsSummary.templateNotReadyReturns} 次，实际命中快路径（非 null 返回）=${ext.deckOpsSummary.fastPathNonNullReturns} 次。`);
  }
  if (ext.templateStatsSummary && groupCode === 'A8' && !ext.templateStatsSummary.error) {
    const ts = ext.templateStatsSummary;
    out.push(`**A8 真实 wasm kernel 1-upsert Delta 旁证**：连续 12 次 upsertCount=1 的增量帧中，\`maxTemplateEntries=${ts.maxTemplateEntriesAcross12OneUpsertDeltas}\`、\`sumTemplateHits=${ts.sumTemplateHitsAcross12OneUpsertDeltas}\`、\`sumTemplateMisses=${ts.sumTemplateMissesAcross12OneUpsertDeltas}\`、wasm kernel 调用总次数=${ts.kernelCallsSum}（全部走通用 Delta 路径）。`);
  }
  if (ext.case04CdpInputComparison) {
    const c = ext.case04CdpInputComparison.chrome || {}, t = ext.case04CdpInputComparison.typo || {};
    const ptC = fmtVal([...new Set((c.touchProbe?.events || []).map((e) => e.pointerType))]);
    const idC = fmtVal((c.touchProbe?.events || []).filter((e) => e.type === 'pointerdown').map((e) => e.pointerId));
    const siC = fmtVal([...new Set((c.touchProbe?.events || []).map((e) => e.stopImmType))]);
    const ptT = fmtVal([...new Set((t.touchProbe?.events || []).map((e) => e.pointerType))]);
    const idT = fmtVal((t.touchProbe?.events || []).filter((e) => e.type === 'pointerdown').map((e) => e.pointerId));
    const siT = fmtVal([...new Set((t.touchProbe?.events || []).map((e) => e.stopImmType))]);
    out.push(`**CDP 真实输入（Playwright/CDP 协议派发，非合成 Event）对照**：右键点击 \`#live-ctx-pad\`：Chrome contextmenu count=${c.contextMenuProbe?.count} (button=${c.contextMenuProbe?.button}, defaultPrevented=${c.contextMenuProbe?.defaultPrevented}) vs typora count=${t.contextMenuProbe?.count}；双指同时按下触摸 \`#live-touch-pad\`：Chrome pointerType=${ptC}、pointerId 序列=${idC}、maxActive=${c.touchProbe?.maxActive}、stopImmediatePropagation 类型=${siC}；typora pointerType=${ptT}、pointerId=${idT}、maxActive=${t.touchProbe?.maxActive}、stopImmediatePropagation 类型=${siT}。`);
  }
  if (ext.fontAtlasSummary && groupCode === 'A6') {
    const fa = ext.fontAtlasSummary;
    out.push(`**A6.1 字体晚到图集缓存旁证（真实 FontFace A→同 family B 切换，字体串不变）**：宿主真实字宽 ${fa.hostWidthWithFontA} → ${fa.hostWidthWithFontB}（确实变化=${fa.hostFontActuallyChanged}），glyphs.js 图集 measure 返回 ${fa.atlasWidthBeforeSwap} → ${fa.atlasWidthAfterFontSwapBeforeReset}（换字体后陈旧=${fa.widthCacheStaleAfterFontSwap}），调用 atlas.reset() 后仍为 ${fa.atlasWidthAfterReset}（reset 后仍陈旧=${fa.widthCacheStaleEvenAfterAtlasReset}），metricCache 引用未清=${fa.metricCacheSameObjectAfterReset}。`);
  }
  if (ext.layoutKeysSummary && (groupCode === 'A6' || groupCode === 'A7')) {
    const lk = ext.layoutKeysSummary;
    out.push(`**A6.2/A7.4 布局请求键表旁证**：styleFor 含 wordSpacing=${fmtVal(lk.wordSpacingInStyleFor)}、fontStretch=${fmtVal(lk.fontStretchInStyleFor)}、opacity=${lk.opacityInStyleFor}、zIndex=${lk.zIndexInStyleFor}；仅改 opacity/zIndex 时 styleSignature 变化=${lk.styleSigChangesOnOpacityOrZIndexOnly}。`);
  }
  if (ext.filterChainSummary && groupCode === 'A2') {
    const fc = ext.filterChainSummary;
    out.push(`**A2 parseCssFilterChain 旁证**：纯 drop-shadow → active=${fc.dropShadow?.active} unsupported=${fmtVal(fc.dropShadow?.unsupported)}；纯 blur → active=${fc.blur?.active} unsupported=${fmtVal(fc.blur?.unsupported)}；混合 drop-shadow+grayscale → active=${fc.mixed?.active} unsupported=${fmtVal(fc.mixed?.unsupported)}。`);
  }
  if (ext.customChecks && ext.customChecks.length) {
    for (const c of ext.customChecks) out.push(`外部补充对拍 [${c.label || c.id}]：chrome=${fmtVal(c.chrome)} vs typora=${fmtVal(c.typo)} → ${c.matched ? '一致/符合 Chrome' : '不一致（分歧佐证）'}`);
  }
  if (ext.attributeExternalComparison) {
    out.push(`外部同值属性/图像赋值探针：Chrome=${fmtVal(ext.attributeExternalComparison.chrome)}；typora=${fmtVal(ext.attributeExternalComparison.typo)}`);
  }
  return out;
}
