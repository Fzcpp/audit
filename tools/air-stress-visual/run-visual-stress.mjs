#!/usr/bin/env node
/**
 * M827 stress-visual dual-arm runner: deterministic freeze pixel + box gate for overlap-prone
 * complex layouts (HUD keycap/hint rows, badges/overlays, nested flex, text wrap, gradients/SVG,
 * sticky scroll lists), with detector-sensitivity mutation self-test.
 *
 * windowValid is ALWAYS false (development reference measurement window, never an M1 formal gate).
 * Outputs go ONLY to the caller's explicit --out directory; --out under reports/ (any case) is refused (exit 2).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../air-gate/png-diff.mjs';
import {
  evaluateStressGate,
  verifyDetectorSensitivity,
  measurePixelMetrics,
  GATE_THRESHOLDS,
  METRIC_FORMULAS,
} from './metrics.mjs';
import {
  sleep,
  buildStressMounts,
  startStressStaticServer,
  buildFixturesViaCli,
  createStillAdapterHostHtml,
  ChromeSession,
  acquireBrowserSlot,
} from './chrome-helper.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..');
const FIXTURES_ROOT = path.join(TOOL_DIR, 'fixtures');
export const ALL_FIXTURES = Object.freeze([
  'hud-bottom-hints',
  'badges-and-overlays',
  'flex-nested-align',
  'text-wrap-measure',
  'gradients-shadows-svg',
  'lists-scroll-sticky',
]);
export const DEFAULT_SIZES = Object.freeze([
  Object.freeze({ width: 1000, height: 800, label: '1000x800' }),
  Object.freeze({ width: 1280, height: 900, label: '1280x900' }),
]);
export const SCHEMA = 'air-stress-visual/summary/1';
export const WINDOW_VALID = false;
export const WINDOW_VALID_REASONS = Object.freeze(['development-slot-window-no-chrome-lock']);
export const SHARED_ARTIFACT_SELECTION = Object.freeze({
  fixtures: Object.freeze(['hud-bottom-hints', 'badges-and-overlays']),
  sizeLabel: '1000x800',
});

export function usageError(message) {
  const e = new Error(message);
  e.exitCode = 2;
  return e;
}

function normLower(p) {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

/** Refuse any --out path targeting reports/ (case-insensitive, any segment named reports) or missing. */
export function validateOutDir(rawOut, cwd = process.cwd()) {
  if (typeof rawOut !== 'string' || rawOut.trim() === '') {
    throw usageError('missing required --out <dir> (refusing to write without explicit output directory)');
  }
  const abs = path.resolve(cwd, rawOut);
  const lower = normLower(abs);
  const repoLower = normLower(REPO_ROOT);
  const segs = lower.split('/').filter(Boolean);
  if (segs.includes('reports')) {
    throw usageError(`refusing --out inside reports/ (any case): ${abs}`);
  }
  if (lower === repoLower || lower === path.parse(abs).root.replace(/\\/g, '/').toLowerCase()) {
    throw usageError(`refusing --out at repo root or filesystem root: ${abs}`);
  }
  return abs;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    out: null,
    selfTestDetector: false,
    dpr: 1,
    sizes: DEFAULT_SIZES.slice(),
    fixtures: ALL_FIXTURES.slice(),
    font: null,
    chrome: null,
    sharedOut: null,
    maxRunMs: 200000,
    noBuild: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw usageError(`argument ${raw} requires a value`);
      i += 1;
      return argv[i];
    };
    if (raw === '--out') opts.out = next();
    else if (raw === '--self-test-detector') opts.selfTestDetector = true;
    else if (raw === '--dpr') {
      const v = Number(next());
      if (!Number.isFinite(v) || v < 1 || v > 2) throw usageError('--dpr must be 1 or 2');
      opts.dpr = v;
    } else if (raw === '--sizes') {
      const list = next().split(',').map((s) => s.trim()).filter(Boolean);
      opts.sizes = list.map((s) => {
        const m = /^(\d+)x(\d+)$/.exec(s);
        if (!m) throw usageError(`invalid --sizes entry: ${s}`);
        return { width: Number(m[1]), height: Number(m[2]), label: `${m[1]}x${m[2]}` };
      });
    } else if (raw === '--fixtures') {
      const list = next().split(',').map((s) => s.trim()).filter(Boolean);
      for (const f of list) if (!ALL_FIXTURES.includes(f)) throw usageError(`unknown fixture: ${f}`);
      opts.fixtures = list;
    } else if (raw === '--font') opts.font = next();
    else if (raw === '--chrome') opts.chrome = next();
    else if (raw === '--shared-out') opts.sharedOut = next();
    else if (raw === '--max-run-ms') opts.maxRunMs = Number(next());
    else if (raw === '--no-build') opts.noBuild = true;
    else if (raw === '--help' || raw === '-h') opts.help = true;
    else throw usageError(`unknown argument: ${raw}`);
  }
  return opts;
}

function makeDirs(outDir) {
  const dirs = {
    root: outDir,
    shots: path.join(outDir, 'shots'),
    diffs: path.join(outDir, 'diffs'),
    adapter: path.join(outDir, 'adapter-build'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

/** Build a visual heatmap PNG: dim gray original + yellow (small/AA delta <= 8) + red (significant delta > 8). */
export function buildDiffHeatmap(orig, audit, tolerance = 8) {
  const W = orig.width;
  const H = orig.height;
  const out = new Uint8Array(W * H * 4);
  let aaCount = 0;
  let sigCount = 0;
  for (let i = 0; i < W * H; i += 1) {
    const o = i * 4;
    const dr = Math.abs(orig.data[o] - audit.data[o]);
    const dg = Math.abs(orig.data[o + 1] - audit.data[o + 1]);
    const db = Math.abs(orig.data[o + 2] - audit.data[o + 2]);
    const d = Math.max(dr, dg, db);
    const gray = Math.round((orig.data[o] * 0.3 + orig.data[o + 1] * 0.59 + orig.data[o + 2] * 0.11) * 0.45);
    if (d > tolerance) {
      out[o] = 255; out[o + 1] = 40; out[o + 2] = 40; out[o + 3] = 255; sigCount += 1;
    } else if (d > 0) {
      out[o] = Math.min(255, gray + 110); out[o + 1] = Math.min(255, gray + 100); out[o + 2] = gray; out[o + 3] = 255; aaCount += 1;
    } else {
      out[o] = gray; out[o + 1] = gray; out[o + 2] = gray; out[o + 3] = 255;
    }
  }
  return { png: encodePng({ width: W, height: H, data: out }), aaDiffPixels: aaCount, significantDiffPixels: sigCount };
}

/** Normalize a CDP Runtime.evaluate return value (JSON string, possibly nested) into an object. */
export function parseSnapshotValue(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return { available: false, error: 'non-string snapshot value' };
  let first = value;
  try { first = JSON.parse(value); } catch { return { available: false, error: 'invalid snapshot JSON' }; }
  if (typeof first === 'string') {
    try { return JSON.parse(first); } catch { return { available: false, error: 'double-encoded snapshot JSON' }; }
  }
  return first;
}

/**
 * Read the fixture snapshot bridge published by each fixture's inline script
 * (`window.__stressFixtureBridge = { readSnapshot() }`). In the original arm the bridge is
 * installed on the real page window and reads real DOM [data-box-id] rects. In the audit arm
 * the fixture script runs inside the adapter's VirtualDocument; its bridge closure reads the
 * VirtualDocument's [data-box-id] getBoundingClientRect boxes through the layout provider, and
 * publishes the same object on the outer page window. If the bridge is absent (boot error,
 * script failure) the snapshot reports available:false and the box channel is marked unmeasured.
 */
export function readBridgeSnapshot(session, ctx) {
  const expr = `(function(){try{
    var b=window.__stressFixtureBridge;
    if(!b||typeof b.readSnapshot!=='function')return JSON.stringify({available:false,reason:'no __stressFixtureBridge'});
    var out=b.readSnapshot(); out.available=true; out.fixture=b.fixture||null; out.bridgeStill=b.still===true;
    return JSON.stringify(out);
  }catch(e){return JSON.stringify({available:false,error:String(e&&e.message||e)});}})()`;
  return session.evaluate(ctx, expr).then(parseSnapshotValue);
}

/** Read the outer page's rendering facts: canvas backing store + devicePixelRatio + renderedText. */
export function collectAuditPageFacts(session, ctx) {
  const expr = `(function(){
    var a=window.__auditAdapter||null;
    var cv=document.getElementById('air-canvas');
    var out={};
    try{
      out.ready=!!(a&&a.ready===true);
      out.kind=a&&a.kind||null;
      out.schema=a&&a.schema||null;
      out.error=a&&a.error?(typeof a.error==='object'?(a.error.message||JSON.stringify(a.error)):String(a.error)):null;
      out.datasetState=(document.documentElement&&document.documentElement.dataset)?document.documentElement.dataset.auditAdapterState||null:null;
      out.canvasWidth=cv?cv.width:null; out.canvasHeight=cv?cv.height:null;
      out.cssWidth=cv?cv.clientWidth:null; out.cssHeight=cv?cv.clientHeight:null;
      out.innerWidth=window.innerWidth; out.innerHeight=window.innerHeight;
      out.dpr=window.devicePixelRatio;
      var rt=(a&&Array.isArray(a.renderedText))?a.renderedText:[];
      out.renderedTextTotal=rt.length;
      out.renderedText=rt.slice(0,200).map(function(it){return {text:it&&typeof it.text==='string'?it.text.slice(0,80):null,rect:Array.isArray(it&&it.rect)?it.rect.slice(0,4).map(Number):null,source:it&&it.source!==undefined?String(it.source):null};});
      return JSON.stringify(out);
    }catch(e){return JSON.stringify({error:String(e&&e.message||e)});}
  })()`;
  return session.evaluate(ctx, expr).then(parseSnapshotValue);
}

/**
 * In the audit arm, read [data-box-id] boxes through the VirtualDocument via the fixture's own
 * virtual-window readSnapshot bridge. Because the fixture script runs inside VirtualDocument, its
 * `document` is the VirtualDocument and its getBoundingClientRect is the layout provider box.
 * The fixture publishes `__stressSnapshot` on its virtual window only; the adapter's real window
 * cannot directly reach the virtual document, so we use the console-forwarder bridge:
 * every fixture writes `console.log('__STRESS_SNAPSHOT__' + JSON.stringify(snap))` when
 * window.__stressSnapshot is invoked with `{emit:true}`. Here we just invoke the emitted bridge
 * by evaluating inside... not possible directly. Fallback channel: audit textRects come from
 * __auditAdapter.renderedText rects (when the fixture publishes), otherwise box channel is unmeasured.
 */
export function auditTextRectsFromRenderedText(facts) {
  const rt = facts && Array.isArray(facts.renderedText) ? facts.renderedText : [];
  const rects = [];
  for (const it of rt) {
    if (!it || !Array.isArray(it.rect)) continue;
    const [x, y, w, h] = it.rect;
    if ([x, y, w, h].every((v) => Number.isFinite(v)) && w > 0 && h > 0) rects.push({ x, y, w, h });
  }
  return rects;
}

export async function waitForAuditReady(session, ctx, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const st = await session.evaluate(ctx, `(function(){var a=window.__auditAdapter;return JSON.stringify({ready:!!(a&&a.ready===true),error:a&&a.error?String(a.error.message||a.error):null,ds:document.documentElement&&document.documentElement.dataset?document.documentElement.dataset.auditAdapterState||null:null});})()`).then(parseSnapshotValue);
      last = st;
      if (st && st.ready === true) return { ready: true, state: st };
      if (st && (st.error || st.ds === 'error')) return { ready: false, state: st, bootError: st.error || 'adapter error state' };
    } catch (err) {
      last = { error: err && err.message ? err.message : String(err) };
    }
    await sleep(250);
  }
  return { ready: false, state: last, timedOut: true, bootError: `waiting for __auditAdapter.ready timed out after ${timeoutMs}ms` };
}

export async function waitForDocumentComplete(session, ctx, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const rs = await session.evaluate(ctx, `(function(){return String(document.readyState||'');})()`);
      if (rs === 'complete') return true;
    } catch { /* page still navigating */ }
    await sleep(100);
  }
  return false;
}

export async function settleFrames(session, ctx, frames = 3) {
  try {
    await session.evaluate(ctx, `(function(){return new Promise(function(resolve){var n=0;function tick(){n+=1;if(n>=${frames})resolve('ok');else requestAnimationFrame(tick);}requestAnimationFrame(tick);setTimeout(function(){resolve('timeout');},1500);});})()`);
  } catch { /* best effort */ }
}

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9_.-]+/g, '_');
}

function cellNames(fid, size, dpr) {
  const stem = `${safeName(fid)}-${size.width}x${size.height}-dpr${dpr}`;
  return { stem, orig: `${stem}-orig.png`, audit: `${stem}-audit.png`, diff: `${stem}-diff.png` };
}

/** Pick the audit-arm textRects: prefer VirtualDocument bridge textRects; else renderedText rects; else []. */
function pickAuditTextRects(auditSnap, auditFacts) {
  if (auditSnap && auditSnap.available && Array.isArray(auditSnap.textRects) && auditSnap.textRects.length > 0) {
    return { source: 'virtualDocument-bridge', rects: auditSnap.textRects };
  }
  const fromRt = auditTextRectsFromRenderedText(auditFacts);
  if (fromRt.length > 0) return { source: 'adapter.renderedText', rects: fromRt };
  return { source: 'none', rects: [] };
}

function summarizeRenderedText(facts) {
  const rt = facts && Array.isArray(facts.renderedText) ? facts.renderedText : [];
  const first = rt[0] || null;
  return {
    count: facts && Number.isFinite(facts.renderedTextTotal) ? facts.renderedTextTotal : rt.length,
    firstNameKeys: first ? Object.keys(first) : null,
    firstSample: first ? { text: first.text ? String(first.text).slice(0, 40) : null, rect: first.rect || null, source: first.source || null } : null,
  };
}

async function captureOrigArm(session, ctx, base, fid, size, dpr, dirs) {
  const url = `${base}/orig/${fid}/index.html?still=1`;
  const arm = { url, pageErrors: [], snapshot: null, facts: null, screenshotPath: null, error: null };
  const exceptionsBefore = session.exceptions.length;
  await session.navigate(ctx, url);
  await waitForDocumentComplete(session, ctx, 20000);
  try {
    await session.evaluate(ctx, `(document.fonts&&document.fonts.ready?document.fonts.ready.then(function(){return 'fonts-ready';}):Promise.resolve('no-fonts'))`);
  } catch { /* fonts.ready is best-effort */ }
  await sleep(200);
  await session.dispatchMouseMoved(ctx, 2, 2);
  const snap = await readBridgeSnapshot(session, ctx);
  const fallbackDom = await session.evaluate(ctx, `(function(){var w=window;return JSON.stringify({innerWidth:w.innerWidth,innerHeight:w.innerHeight,dpr:w.devicePixelRatio,stillMode:w.__stillMode===1,stillScrolled:w.__stillScrolled===true});})()`).then(parseSnapshotValue).catch(() => null);
  arm.snapshot = snap;
  arm.pageFacts = fallbackDom;
  arm.pageErrors = session.exceptions.slice(exceptionsBefore);
  const bytes = await session.screenshot(ctx);
  const names = cellNames(fid, size, dpr);
  arm.screenshotPath = path.join(dirs.shots, names.orig);
  fs.writeFileSync(arm.screenshotPath, bytes);
  return arm;
}

async function captureAuditArm(session, ctx, base, fid, size, dpr, dirs) {
  const url = `${base}/audit/${fid}/index.still.html?still=1`;
  const arm = { url, pageErrors: [], ready: null, facts: null, snapshot: null, screenshotPath: null, error: null };
  const exceptionsBefore = session.exceptions.length;
  await session.navigate(ctx, url);
  const readyRes = await waitForAuditReady(session, ctx, 45000);
  arm.ready = readyRes.ready === true;
  arm.bootState = readyRes.state || null;
  if (!arm.ready) arm.error = readyRes.bootError || 'audit boot not ready';
  await settleFrames(session, ctx, 3);
  await sleep(300);
  await session.dispatchMouseMoved(ctx, 2, 2);
  arm.facts = await collectAuditPageFacts(session, ctx).catch((err) => ({ error: String(err && err.message ? err.message : err) }));
  arm.snapshot = await readBridgeSnapshot(session, ctx).catch((err) => ({ available: false, error: String(err && err.message ? err.message : err) }));
  arm.pageErrors = session.exceptions.slice(exceptionsBefore);
  arm.renderedTextSummary = summarizeRenderedText(arm.facts);
  const bytes = await session.screenshot(ctx);
  const names = cellNames(fid, size, dpr);
  arm.screenshotPath = path.join(dirs.shots, names.audit);
  fs.writeFileSync(arm.screenshotPath, bytes);
  return arm;
}

/**
 * Evaluate one dual-arm cell: decode PNGs, build heatmap, run the shared stress gate.
 * Never invents numbers: missing channels stay null + unmeasured.
 */
export function evaluateCell({ fid, size, dpr, origArm, auditArm, shotsDir, diffsDir, cellError = null }) {
  const names = cellNames(fid, size, dpr);
  const cell = {
    fixture: fid,
    viewport: { width: size.width, height: size.height, label: size.label },
    dpr,
    origScreenshot: names.orig,
    auditScreenshot: names.audit,
    diffHeatmap: null,
    orig: {
      still: origArm && origArm.snapshot ? origArm.snapshot.still === true : null,
      boxCount: origArm && origArm.snapshot && Array.isArray(origArm.snapshot.boxes) ? origArm.snapshot.boxes.length : null,
      textRectCount: origArm && origArm.snapshot && Array.isArray(origArm.snapshot.textRects) ? origArm.snapshot.textRects.length : 0,
      zeroCount: origArm && origArm.snapshot ? origArm.snapshot.zeroCount : null,
      scrollTop: origArm && origArm.snapshot ? origArm.snapshot.scrollTop : null,
      scrollFlag: origArm && origArm.snapshot ? origArm.snapshot.scrollFlag : null,
      pageErrors: origArm ? origArm.pageErrors : [],
      innerWidth: origArm && origArm.pageFacts ? origArm.pageFacts.innerWidth : null,
      innerHeight: origArm && origArm.pageFacts ? origArm.pageFacts.innerHeight : null,
      devicePixelRatio: origArm && origArm.pageFacts ? origArm.pageFacts.dpr : null,
      error: origArm ? origArm.error : null,
    },
    audit: {
      ready: auditArm ? auditArm.ready : false,
      kind: auditArm && auditArm.facts ? auditArm.facts.kind : null,
      schema: auditArm && auditArm.facts ? auditArm.facts.schema : null,
      datasetState: auditArm && auditArm.facts ? auditArm.facts.datasetState : null,
      canvasWidth: auditArm && auditArm.facts ? auditArm.facts.canvasWidth : null,
      canvasHeight: auditArm && auditArm.facts ? auditArm.facts.canvasHeight : null,
      cssWidth: auditArm && auditArm.facts ? auditArm.facts.cssWidth : null,
      cssHeight: auditArm && auditArm.facts ? auditArm.facts.cssHeight : null,
      innerWidth: auditArm && auditArm.facts ? auditArm.facts.innerWidth : null,
      innerHeight: auditArm && auditArm.facts ? auditArm.facts.innerHeight : null,
      devicePixelRatio: auditArm && auditArm.facts ? (auditArm.facts.dpr !== undefined ? auditArm.facts.dpr : auditArm.facts.devicePixelRatio) : null,
      boxChannelAvailable: auditArm && auditArm.snapshot ? auditArm.snapshot.available === true : false,
      boxCount: auditArm && auditArm.snapshot && Array.isArray(auditArm.snapshot.boxes) ? auditArm.snapshot.boxes.length : null,
      zeroCount: auditArm && auditArm.snapshot ? auditArm.snapshot.zeroCount : null,
      textRectCount: auditArm && auditArm.snapshot && Array.isArray(auditArm.snapshot.textRects) ? auditArm.snapshot.textRects.length : 0,
      scrollTop: auditArm && auditArm.snapshot ? auditArm.snapshot.scrollTop : null,
      scrollFlag: auditArm && auditArm.snapshot ? auditArm.snapshot.scrollFlag : null,
      renderedText: auditArm ? auditArm.renderedTextSummary || null : null,
      pageErrors: auditArm ? auditArm.pageErrors : [],
      error: auditArm ? auditArm.error : null,
    },
    gate: null,
    error: cellError,
  };

  const pageErrors = [
    ...(origArm && Array.isArray(origArm.pageErrors) ? origArm.pageErrors : []),
    ...(auditArm && Array.isArray(auditArm.pageErrors) ? auditArm.pageErrors : []),
  ];

  let origImage = null;
  let auditImage = null;
  try {
    if (origArm && origArm.screenshotPath) origImage = decodePng(fs.readFileSync(origArm.screenshotPath));
    if (auditArm && auditArm.screenshotPath) auditImage = decodePng(fs.readFileSync(auditArm.screenshotPath));
  } catch (err) {
    cell.error = `png-decode-failed: ${err && err.message ? err.message : String(err)}`;
  }

  const origSnap = origArm ? origArm.snapshot : null;
  const auditSnap = auditArm ? auditArm.snapshot : null;
  const origBoxes = origSnap && origSnap.available && Array.isArray(origSnap.boxes) && origSnap.boxes.length > 0 ? origSnap.boxes : null;
  const auditBoxRaw = auditSnap && auditSnap.available && Array.isArray(auditSnap.boxes) ? auditSnap.boxes : null;
  // boxChannelOk: audit bridge exists, returned elements, and not more than half zero-sized/missing rects.
  let boxChannelOk = false;
  if (auditBoxRaw && auditBoxRaw.length > 0) {
    const total = auditBoxRaw.length;
    const zeroCount = Number.isFinite(auditSnap.zeroCount) ? auditSnap.zeroCount : auditBoxRaw.filter((b) => !(Number(b.w) > 0 && Number(b.h) > 0)).length;
    boxChannelOk = zeroCount * 2 <= total;
  }
  const origTextRects = origSnap && Array.isArray(origSnap.textRects) ? origSnap.textRects : [];
  const auditTextRectsPick = pickAuditTextRects(auditSnap, auditArm ? auditArm.facts : null);

  if (!origImage || !auditImage) {
    cell.gate = {
      gatePass: false,
      pixelGatePass: false,
      boxGatePass: null,
      boxMeasured: false,
      boxDeltaPxMax: null,
      ink: null,
      inkMass: null,
      paint: null,
      blob: null,
      textRectCount: origTextRects.length,
      textRectsNonEmpty: origTextRects.length > 0,
      pageErrors: pageErrors.length,
      reason: cell.error || 'missing screenshot(s)',
      reasons: [cell.error || 'missing screenshot(s)'],
      unmeasured: ['pixel-metrics'],
    };
    return cell;
  }

  const dimMismatch = origImage.width !== auditImage.width || origImage.height !== auditImage.height;
  if (!dimMismatch) {
    try {
      const hm = buildDiffHeatmap(origImage, auditImage, 8);
      const diffPath = path.join(diffsDir, names.diff);
      fs.writeFileSync(diffPath, hm.png);
      cell.diffHeatmap = names.diff;
      cell.heatmapStats = { aaDiffPixels: hm.aaDiffPixels, significantDiffPixels: hm.significantDiffPixels };
    } catch (err) {
      cell.error = `heatmap-failed: ${err && err.message ? err.message : String(err)}`;
    }
  }

  const gate = evaluateStressGate({
    referencePng: origImage,
    candidatePng: auditImage,
    textRects: origTextRects,
    pageErrors,
    origBoxes,
    auditBoxes: auditBoxRaw,
    boxChannelOk,
  });
  if (gate && Array.isArray(gate.mismatchDetails)) gate.boxMismatchDetails = gate.mismatchDetails;
  cell.gate = {
    gatePass: gate.gatePass,
    pixelGatePass: gate.pixelGatePass,
    boxGatePass: gate.boxGatePass,
    boxMeasured: gate.boxMeasured,
    boxDeltaPxMax: gate.boxDeltaPxMax,
    boxesOverTolerance: gate.boxesOverTolerance,
    boxCompared: gate.boxCompared,
    boxReason: gate.boxReason,
    ink: gate.ink,
    inkMass: gate.inkMass,
    officialInkMassWorst: gate.officialInkMassWorst,
    paint: gate.paint,
    blob: gate.blob,
    diffPixels: gate.diffPixels,
    diffRatio: gate.diffRatio,
    maxChannelDiff: gate.maxChannelDiff,
    globalInkMass: gate.globalInkMass,
    textRectCount: gate.textRectCount,
    textRectsNonEmpty: gate.textRectsNonEmpty,
    pageErrors: gate.pageErrors,
    dimensionMismatch: gate.dimensionMismatch,
    reason: gate.reason,
    reasons: gate.reasons,
    failures: gate.failures,
    unmeasured: gate.unmeasured,
    thresholds: gate.thresholds,
  };
  if (gate && Array.isArray(gate.boxMismatchDetails)) cell.gate.boxMismatchDetails = gate.boxMismatchDetails;
  cell.auditTextRectSource = auditTextRectsPick.source;
  cell.auditTextRectCount = auditTextRectsPick.rects.length;
  cell.origTextRects = origTextRects;
  cell.auditTextRects = auditTextRectsPick.rects;
  cell.imageDimensions = { orig: { width: origImage.width, height: origImage.height }, audit: { width: auditImage.width, height: auditImage.height } };
  return cell;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

function copySharedArtifacts({ summary, dirs, sharedOut, fixtures, sizeLabel }) {
  if (!sharedOut) return { copied: [], skipped: true };
  fs.mkdirSync(sharedOut, { recursive: true });
  const copied = [];
  const copyOne = (src, name) => {
    if (!fs.existsSync(src)) return;
    const dst = path.join(sharedOut, name);
    fs.copyFileSync(src, dst);
    copied.push(dst);
  };
  copyOne(path.join(dirs.root, 'summary.json'), 'summary.json');
  for (const c of summary.cells) {
    if (c.diffHeatmap) copyOne(path.join(dirs.diffs, c.diffHeatmap), c.diffHeatmap);
  }
  for (const fid of fixtures) {
    const c = summary.cells.find((x) => x.fixture === fid && x.viewport && x.viewport.label === sizeLabel);
    if (!c) continue;
    copyOne(path.join(dirs.shots, c.origScreenshot), c.origScreenshot);
    copyOne(path.join(dirs.shots, c.auditScreenshot), c.auditScreenshot);
  }
  return { copied, skipped: false };
}

export async function runStressVisual(opts) {
  const t0 = Date.now();
  const outDir = validateOutDir(opts.out, process.cwd());
  const dirs = makeDirs(outDir);
  const sharedOut = opts.sharedOut ? validateOutDir(opts.sharedOut, process.cwd()) : null;
  const fixtures = opts.fixtures && opts.fixtures.length ? opts.fixtures : ALL_FIXTURES.slice();
  const sizes = opts.sizes && opts.sizes.length ? opts.sizes : DEFAULT_SIZES.slice();
  const dpr = opts.dpr || 1;
  const fontPath = opts.font || 'C:/Windows/Fonts/Deng.ttf';
  const run = {
    schema: SCHEMA,
    mission: 'M827',
    windowValid: WINDOW_VALID,
    windowValidReasons: WINDOW_VALID_REASONS,
    perfClaim: false,
    formalGate: false,
    devMeasurementOnly: true,
    note: 'Development-time pixel/box regression measurement (windowValid=false, 1 slot, no chrome.lock); NOT an M1/M2 formal gate verdict.',
    startedAt: null,
    durationMs: null,
    outDir,
    fixtures,
    sizes,
    dpr,
    fontPath,
    thresholds: GATE_THRESHOLDS,
    metricFormulas: METRIC_FORMULAS,
    build: null,
    cells: [],
    detectorSelfTest: null,
    sharedOut: sharedOut || null,
    sharedCopy: null,
    fatalError: null,
  };

  const fullRunBudgetMs = opts.maxRunMs || 200000;
  // Overall wall-clock guard: any cell exceeding remaining budget is skipped; a single global
  // watchdog also enforces the ceiling even if a CDP call hangs.
  let slot = null;
  let server = null;
  let session = null;
  try {
    slot = await acquireBrowserSlot({ mainRoot: 'D:/Projects2027/lowpoly-game', cwd: 'D:/Projects2027/lowpoly-game', maxSlots: 2, slotWaitMs: 2000, owner: 'wk-m827-stressvisual' });
    if (!slot.ok) throw new Error(`browser slot refused: ${slot.reason || 'unknown'}`);

    // 1) Build fixtures into <out>/adapter-build via the repo CLI builder (fail-closed, font mandatory).
    if (!opts.noBuild) {
      const build = buildFixturesViaCli({ repoRoot: REPO_ROOT, fixturesRoot: FIXTURES_ROOT, fixtureIds: fixtures, adapterBuildRoot: dirs.adapter, fontPath });
      run.build = { ok: build.ok, status: build.status, built: build.built, stderrTail: build.stderr ? build.stderr.slice(-800) : '' };
      if (!build.ok) throw new Error(`adapter build failed (status=${build.status}): ${build.stderrTail || build.stdoutTail || 'unknown'}`);
    } else {
      run.build = { ok: true, skipped: true };
    }
    // 1b) Serve transformed audit host pages that forward ?still=1 into the VirtualDocument base URL.
    for (const fid of fixtures) {
      const hostPath = path.join(dirs.adapter, fid, 'index.html');
      const original = fs.readFileSync(hostPath, 'utf8');
      const still = createStillAdapterHostHtml(original, { still: true });
      fs.writeFileSync(path.join(dirs.adapter, fid, 'index.still.html'), still.html, 'utf8');
    }

    // 2) Static server: /orig/<fid>/ -> fixtures, /audit/<fid>/ -> adapter-build/<fid>, engine fallbacks.
    const mounts = buildStressMounts({ origRoot: FIXTURES_ROOT, adapterBuildRoot: dirs.adapter, fixtureIds: fixtures });
    server = await startStressStaticServer({ mounts });

    // 3) Single Chrome instance, serial arms per (size, dpr, fixture).
    session = new ChromeSession();
    await session.start({ chromePath: opts.chrome || undefined, width: sizes[0].width, height: sizes[0].height });

    for (const size of sizes) {
      for (const fid of fixtures) {
        if (Date.now() - t0 > (opts.maxRunMs || 200000)) {
          run.cells.push({ fixture: fid, viewport: { width: size.width, height: size.height, label: size.label }, dpr, error: 'skipped: maxRunMs budget exceeded', gate: { gatePass: false, reason: 'budget-exceeded' } });
          continue;
        }
        let origArm = null;
        let auditArm = null;
        let cellError = null;
        let ctx = null;
        try {
          ctx = await session.createContext(size.width, size.height, dpr);
          // Fresh clean context per arm: original first, then audit.
          origArm = await withTimeout(captureOrigArm(session, ctx, server.url, fid, size, dpr, dirs), 30000, `orig ${fid} ${size.label}`);
          const ctxOrig = ctx;
          await session.disposeContext(ctxOrig);
          ctx = await session.createContext(size.width, size.height, dpr);
          auditArm = await withTimeout(captureAuditArm(session, ctx, server.url, fid, size, dpr, dirs), 60000, `audit ${fid} ${size.label}`);
        } catch (err) {
          cellError = err && err.message ? err.message : String(err);
        } finally {
          if (ctx) await session.disposeContext(ctx).catch(() => {});
        }
        run.cells.push(evaluateCell({ fid, size, dpr, origArm, auditArm, shotsDir: dirs.shots, diffsDir: dirs.diffs, cellError }));
      }
    }

    // 4) Detector sensitivity self-test on the first real original capture.
    if (opts.selfTestDetector && run.cells.some((c) => Array.isArray(c.origTextRects) && c.origTextRects.length > 0)) {
      const first = run.cells.find((c) => c.fixture === fixtures[0] && c.viewport.label === sizes[0].label && fs.existsSync(path.join(dirs.shots, c.origScreenshot)));
      const firstOrigArm = first ? { path: path.join(dirs.shots, first.origScreenshot) } : null;
      if (!firstOrigArm) {
        run.detectorSelfTest = { ran: false, error: 'no orig screenshot available for sensitivity self-test' };
      } else {
        const img = decodePng(fs.readFileSync(firstOrigArm.path));
        const rects = Array.isArray(first.origTextRects) ? first.origTextRects : [];
        const measureFn = (cand, ref, r) => evaluateStressGate({ referencePng: ref, candidatePng: cand, textRects: r, pageErrors: 0, boxChannelOk: false });
        const res = verifyDetectorSensitivity(img.data, img.width, img.height, rects, measureFn);
        run.detectorSelfTest = { ran: true, fixture: first.fixture, viewport: first.viewport.label, image: first.origScreenshot, ...res };
      }
    }
  } catch (err) {
    run.fatalError = err && err.message ? err.message : String(err);
  } finally {
    if (session) await session.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (slot && typeof slot.release === 'function') { try { await slot.release(); } catch { /* ignore */ } }
  }

  const cells = run.cells;
  const gatedCells = cells.filter((c) => c.gate && typeof c.gate.gatePass === 'boolean');
  run.summary = {
    cellsTotal: cells.length,
    cellsWithGate: gatedCells.length,
    cellsPass: gatedCells.filter((c) => c.gate.gatePass === true).length,
    cellsFail: gatedCells.filter((c) => c.gate.gatePass === false).length,
    cellsWithBoxMeasured: gatedCells.filter((c) => c.gate.boxMeasured === true).length,
    cellsWithBoxPass: gatedCells.filter((c) => c.gate.boxGatePass === true).length,
    cellsWithDimensionMismatch: gatedCells.filter((c) => c.gate.dimensionMismatch === true).length,
    cellsWithEmptyTextRects: gatedCells.filter((c) => c.gate.textRectsNonEmpty === false).length,
    detectorSelfTestPass: run.detectorSelfTest ? run.detectorSelfTest.pass === true : false,
    serverRequestErrors: server ? server.requestErrors.length : null,
    fatalError: run.fatalError,
  };
  run.durationMs = Date.now() - t0;
  run.endedAt = new Date().toISOString();

  fs.writeFileSync(path.join(dirs.root, 'summary.json'), `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  run.sharedCopy = copySharedArtifacts({ summary: run, dirs, sharedOut, fixtures, sizeLabel: SHARED_ARTIFACT_SELECTION.sizeLabel });
  // Re-write summary so sharedCopy paths are recorded in summary.json and the shared copy.
  fs.writeFileSync(path.join(dirs.root, 'summary.json'), `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  if (sharedOut) fs.writeFileSync(path.join(sharedOut, 'summary.json'), `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  return run;
}

function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write([
        'stress-visual dual-arm runner (M827)',
        'Usage: node tools/air-stress-visual/run-visual-stress.mjs --out <dir> [--self-test-detector] [--sizes 1000x800,1280x900] [--dpr 1] [--fixtures a,b] [--font <ttf>] [--chrome <path>] [--shared-out <dir>] [--no-build]',
        '',
      ].join('\n'));
      return 0;
    }
    const resultPromise = runStressVisual(opts);
    return resultPromise.then((run) => {
      const lines = [JSON.stringify({
        schema: run.schema,
        windowValid: run.windowValid,
        windowValidReasons: run.windowValidReasons,
        outDir: run.outDir,
        durationMs: run.durationMs,
        summary: run.summary,
        cells: run.cells.map((c) => ({
          fixture: c.fixture, viewport: c.viewport && c.viewport.label, dpr: c.dpr,
          gatePass: c.gate ? c.gate.gatePass : null,
          ink: c.gate ? c.gate.ink : null, inkMass: c.gate ? c.gate.inkMass : null,
          paint: c.gate ? c.gate.paint : null, blob: c.gate ? c.gate.blob : null,
          boxMeasured: c.gate ? c.gate.boxMeasured : null, boxDeltaPxMax: c.gate ? c.gate.boxDeltaPxMax : null,
          reason: c.gate ? c.gate.reason : (c.error || null),
        })),
        detectorSelfTest: run.detectorSelfTest ? {
          allDetected: run.detectorSelfTest.allDetected,
          baselineSelfPass: run.detectorSelfTest.baselineSelfPass,
          detectedCount: run.detectorSelfTest.detectedCount,
          totalCases: run.detectorSelfTest.totalCases,
        } : null,
        sharedOut: run.sharedOut,
      }, null, 2)];
      process.stdout.write(`${lines.join('\n')}\n`);
      if (run.fatalError) return 1;
      if (opts.selfTestDetector && run.detectorSelfTest && run.detectorSelfTest.pass !== true) return 1;
      return 0;
    }).catch((err) => {
      process.stderr.write(`stress-visual runner error: ${err && err.message ? err.message : String(err)}\n`);
      return err && err.exitCode === 2 ? 2 : 1;
    });
  } catch (err) {
    process.stderr.write(`stress-visual usage error: ${err && err.message ? err.message : String(err)}\n`);
    return err && err.exitCode === 2 ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
