/**
 * Pure step-assertion generators for the air sample runner (M1253).
 *
 * Runner steps use `{ type: 'eval', expr }` returning strings capped at
 * `STEP_EVAL_RESULT_CAP = 2000` chars (run-sample.mjs). Real past bugs this
 * module exists to stop:
 *   - boxhead screenshot taken 3s after click before async GLB load finished
 *     (needed polling `html.in-game && !html.loading`, not a fixed wait);
 *   - clash `#start-battle` zero-size box clicked at a fabricated centre.
 *
 * These helpers RETURN runner step objects / compact eval expression
 * strings; they never modify run-sample.mjs and never touch Chrome. Every
 * generated expression is self-contained IIFE-safe (no reliance on outer
 * lexical vars), wrapped in try/catch returning a compact error code, and
 * sized to stay < 1700 chars (margin under the 2000 cap) even on
 * pathological DOMs. Legend/tag mapping for button rects is emitted
 * Node-side (`buttonRectLegend`), never inside the capped JSON.
 *
 * Eval binding (M978): expressions run with
 * `(boot, document, gameWindow, win, getComputedStyle)` where `document`
 * is the game's virtual document and `window` stays the host globalThis.
 * The expressions therefore resolve the game document defensively from
 * `document` first, then the `window.__airSampleBoot` ladder — same
 * fallback order as run-sample's selector probe.
 */

export const STEP_ASSERTION_RESULT_CAP = 1700;
export const BUTTON_RECT_MAX_SELECTORS = 20;
export const POLL_UNTIL_DEFAULT_TIMEOUT_MS = 15000;
export const POLL_UNTIL_DEFAULT_INTERVAL_MS = 200;
export const POLL_UNTIL_MAX_TIMEOUT_MS = 120000;
export const POLL_UNTIL_MAX_INTERVAL_MS = 5000;
export const POLL_UNTIL_MAX_EXPR_CHARS = 18000;
// Runner loader cap (STEPS_MAX_COUNT=500 in run-sample.mjs): a poll emits
// 2*polls-1 steps (eval/wait alternating), so polls are capped at 250 and
// the effective interval widens to keep the whole timeout inside that
// budget — long-budget polls must still load from a steps file/JSON (P2-1).
export const POLL_UNTIL_MAX_STEPS = 500;
export const POLL_UNTIL_MAX_POLLS = 250;
// Text-overflow rows: dx/dy clamp and id length bound serialized size even
// when scroll extents explode (P2-3: 24-char ids + 6-digit dx/dy x40 rows
// would serialize past the 1700 target).
const OVERFLOW_MAX_D = 999999;
// Serialized-length budget helper emitted page-side: truncates a string so
// `JSON.stringify(s).length - 2 <= max` even when every char escapes (P2-B:
// raw-char caps under-budget control/quote-heavy values by up to 6x).
const SB_FN = '  function sb(s, m) { try { let v = String(s == null ? "" : s); while (v.length > 0 && JSON.stringify(v).length - 2 > m) v = v.slice(0, -1); return v; } catch (e) { return ""; } }';

const LEGEND_SELECTOR_CAP = 120;
const BOOT_CLASS_CAP = 12;
const BOOT_CLASS_CHARS = 24;
const OVERFLOW_MAX_ROWS = 40;
const OVERFLOW_ID_CHARS = 15;
const OVERFLOW_TEXT_TAGS = new Set(['SPAN', 'P', 'DIV', 'BUTTON', 'LI', 'TD', 'LABEL', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function safeFiniteNumber(value, fallback) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return fallback;
  }
  return Number.isFinite(n) ? n : fallback;
}

function clampPollMs(value, fallback, min, max) {
  const n = safeFiniteNumber(value, NaN);
  if (!Number.isFinite(n)) return fallback;
  const t = Math.trunc(n);
  if (t < min) return fallback;
  return Math.min(t, max);
}

/**
 * Node-side legend for `buttonRectCheckExpr` rows: `[{tag:'b0', selector}, ...]`
 * in input order, capped at `BUTTON_RECT_MAX_SELECTORS` entries with each
 * selector truncated to `LEGEND_SELECTOR_CAP` chars. Non-string entries are
 * stringified best-effort; junk input yields `[]`. Never throws.
 */
export function buttonRectLegend(selectors) {
  const list = Array.isArray(selectors) ? selectors : [];
  const out = [];
  for (let i = 0; i < list.length && out.length < BUTTON_RECT_MAX_SELECTORS; i += 1) {
    let sel = '';
    try { sel = typeof list[i] === 'string' ? list[i] : String(list[i] ?? ''); } catch { sel = ''; }
    out.push({ tag: `b${out.length}`, selector: sel.slice(0, LEGEND_SELECTOR_CAP) });
  }
  return out;
}

/**
 * Poll until a JS expression is truthy, as ordered runner steps:
 * `[eval, wait, eval, wait, ..., eval]` in the real run-sample schema
 * (`{type:'eval', expr}` / `{type:'wait', ms}` — no `op` field).
 *
 * The first eval runs immediately (the boxhead GLB bug was a fixed 3s
 * sleep); subsequent evals are separated by `intervalMs` waits. Total
 * scheduled wait never exceeds `timeoutMs` (default 15000) and each wait
 * clamps to [1, 5000] and the runner's STEP_WAIT_MAX_MS doctrine. Options:
 * `{ timeoutMs = 15000, intervalMs = 200, label }`. `label` is embedded as
 * a bounded trailing comment so failures are attributable; comment
 * terminators (`*\/`) and CR/LF are stripped so a hostile label cannot
 * break out of the comment and inject code (P2-4: `x *\/ || true /*` must
 * not make the poll always-truthy). Empty/non-string expressions poll a
 * harmless `false` (still bounded, still sanitises).
 * Each poll eval wraps the user expression in try/catch (`"1"`/`"0"`), so a
 * not-yet-ready DOM (e.g. `documentElement` still null) reads falsy instead
 * of failing the step across the CDP boundary. Never throws on hostile
 * input. Note: runner steps are a fixed ordered sequence, so polling runs
 * the full bounded schedule; consumers read the final eval result.
 *
 * Step-count bound (P2-1): the runner loader rejects >500 steps
 * (STEPS_MAX_COUNT in run-sample.mjs), so polls are capped at 250 and the
 * effective interval widens (never the timeout) when
 * `ceil(timeoutMs/intervalMs)` would exceed that — output always loads.
 */
export function pollUntilStep(expression, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const timeoutMs = clampPollMs(opts.timeoutMs, POLL_UNTIL_DEFAULT_TIMEOUT_MS, 1, POLL_UNTIL_MAX_TIMEOUT_MS);
  const intervalMs = clampPollMs(opts.intervalMs, POLL_UNTIL_DEFAULT_INTERVAL_MS, 1, POLL_UNTIL_MAX_INTERVAL_MS);
  let expr = typeof expression === 'string' && expression.trim().length > 0
    ? expression.slice(0, POLL_UNTIL_MAX_EXPR_CHARS)
    : 'false';
  let label = '';
  // Strip comment terminators and newlines BEFORE slicing so a label like
  // 'x */ || true /*' cannot close the comment and inject `|| true` code.
  try { label = typeof opts.label === 'string' ? opts.label.replace(/[\r\n]+/g, ' ').replace(/\*+/g, '').slice(0, 60) : ''; } catch { label = ''; }
  // Removing every '*' guarantees no '*/' terminator can re-form from a
  // star run (P2-A: '***///' survived a single-pass terminator strip).
  label = label.replace(/\*+/g, '');
  if (label) expr = `${expr} /* pollUntil:${label} */`;
  const pollExpr = `JSON.stringify((() => { try { return ((${expr})) ? "1" : "0"; } catch (e) { return "0"; } })())`;
  let polls = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  let effectiveIntervalMs = intervalMs;
  if (polls > POLL_UNTIL_MAX_POLLS) {
    polls = POLL_UNTIL_MAX_POLLS;
    // Widen the interval so the capped poll count still spans the full
    // timeout budget without exceeding it: (polls-1)*interval ≤ timeoutMs.
    effectiveIntervalMs = Math.max(intervalMs, Math.floor(timeoutMs / (polls - 1)));
  }
  const steps = [];
  for (let i = 0; i < polls; i += 1) {
    steps.push({ type: 'eval', expr: pollExpr });
    if (i < polls - 1) steps.push({ type: 'wait', ms: effectiveIntervalMs });
  }
  return steps;
}

// Shared page-side document ladder (virtual doc first, host last). Kept as
// a fixed string so every generated expression stays self-contained.
const DOC_LADDER = [
  '  let doc = null;',
  '  try {',
  '    const b = (typeof boot !== "undefined" && boot) || (window && window.__airSampleBoot) || null;',
  '    const gw = b && b.window && typeof b.window === "object" ? b.window : (typeof gameWindow !== "undefined" && gameWindow && typeof gameWindow === "object" ? gameWindow : null);',
  '    if (typeof document !== "undefined" && document && typeof document.querySelector === "function") doc = document;',
  '    if (!doc && gw && gw.document) doc = gw.document;',
  '    if (!doc && b && b.webhost && b.webhost.document) doc = b.webhost.document;',
  '    if (!doc && b && b.webhost && b.webhost.window && b.webhost.window.document) doc = b.webhost.window.document;',
  '    if (!doc && window && window.document) doc = window.document;',
  '  } catch (e) { doc = null; }',
].join('\n');

/**
 * Single JS expression string for a compact button-rect check. Returns
 * `{"b":[[x,y,w,h,disp],...]}` (JSON string) with fixed short keys, coords
 * rounded to ints, one row per selector (max 20, input order — see
 * `buttonRectLegend` for the b0.. mapping). Missing/zero-size/throwing
 * elements degrade to compact rows (`[0,0,0,0,'']`, `'none'` when computed
 * display says so); the whole expression never throws and its JSON result
 * stays < 1700 chars for <= 20 selectors regardless of selector length or
 * rect magnitude (selectors are staged as a JSON array literal capped at
 * 20 short entries node-side... actually long selectors are truncated
 * node-side to 80 chars each before embedding; rows carry ints only).
 */
export function buttonRectCheckExpr(selectors) {
  const legend = buttonRectLegend(selectors);
  const staged = legend.map((e) => e.selector.slice(0, 80));
  const stagedJson = JSON.stringify(staged);
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    SB_FN,
    '  const sels = ' + stagedJson + ';',
    '  const out = [];',
    '  function dispOf(el) {',
    '    try {',
    '      if (typeof getComputedStyle === "function") { const cs = getComputedStyle(el); if (cs && typeof cs.display === "string") return sb(cs.display, 12); }',
    '    } catch (e) { /* fall through */ }',
    '    try { if (el && el.style && typeof el.style.display === "string" && el.style.display) return sb(el.style.display, 12); } catch (e) { /* fall through */ }',
    '    return "";',
    '  }',
    '  for (let i = 0; i < sels.length; i += 1) {',
    '    let el = null;',
    '    try { el = doc && typeof doc.querySelector === "function" ? doc.querySelector(sels[i]) : null; } catch (e) { el = null; }',
    '    if (!el) { out.push([0, 0, 0, 0, ""]); continue; }',
    '    let x = 0, y = 0, w = 0, h = 0;',
    '    function fi(v) { try { const n = Number(v); return Number.isFinite(n) ? Math.max(-999999, Math.min(999999, Math.round(n))) : 0; } catch (e) { return 0; } }',
    '    try {',
    '      if (typeof el.getBoundingClientRect === "function") {',
    '        const r = el.getBoundingClientRect();',
    '        if (r) { x = fi(r.left); y = fi(r.top); w = fi(r.width); h = fi(r.height); }',
    '      }',
    '    } catch (e) { x = 0; y = 0; w = 0; h = 0; }',
    '    if (!(w > 0)) { try { w = fi(el.clientWidth); } catch (e) { w = 0; } }',
    '    if (!(h > 0)) { try { h = fi(el.clientHeight); } catch (e) { h = 0; } }',
    '    out.push([x, y, w, h, dispOf(el)]);',
    '  }',
    '  return { b: out };',
    '})())',
  ];
  return lines.join('\n');
}

/**
 * Compact boot summary expression: JSON `{"m":mode,"e":errors,"f":frames,
 * "c":[classes]}` read from `window.__airSampleBoot` diagnostics (falling
 * back to `boot` binding / `window.__airSample`), mode from
 * `diagnostics.mode` or `boot.mode`, errors from `diagnostics.errors.length`,
 * frames preferring webgl2-3d evidence only when it is `> 0`
 * (`sharedGlFrames` then `sharedGlPresentedFrames`), then `renderedFrames`
 * (P2-2: boot always returns numeric `sharedGlFrames: 0` for canvas2d
 * games, so a zero webgl2 counter must not mask rendered frames), classes
 * from the game document's `documentElement.classList`. Missing/throwing
 * sources stay `null` (never fabricated); class list is truncated to a
 * bounded prefix so the result stays < 1700 chars. Never throws.
 */
export function bootSummaryExpr() {
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    '  function num(v) { return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null; }',
    SB_FN,
    '  let mode = null, errs = null, frames = null, diag = null, b2 = null;',
    '  try { b2 = (typeof boot !== "undefined" && boot) || (window && window.__airSampleBoot) || null; } catch (e) { b2 = null; }',
    '  try {',
    '    if (b2 && typeof b2.getDiagnostics === "function") diag = b2.getDiagnostics();',
    '  } catch (e) { diag = null; }',
    '  try {',
    '    if (!diag && window && window.__airSample && window.__airSample.diagnostics) diag = window.__airSample.diagnostics;',
    '  } catch (e) { /* keep null */ }',
    '  try {',
    '    if (diag && diag.frames && typeof diag.frames === "object") {',
    '      const f = diag.frames;',
    '      const sg = num(f.sharedGlFrames);',
    '      const sp = num(f.sharedGlPresentedFrames);',
    '      const rf = num(f.renderedFrames);',
    '      // Prefer a webgl2 counter only when > 0: boot always reports',
    '      // sharedGlFrames: 0 for canvas2d games (P2-2), so 0 must not',
    '      // mask renderedFrames. A genuine all-zero diag still yields 0',
    '      // via the rf fallback when rf is numeric.',
    '      if (sg !== null && sg > 0) frames = sg;',
    '      else if (sp !== null && sp > 0) frames = sp;',
    '      else if (rf !== null) frames = rf;',
    '      else if (sg !== null) frames = sg;',
    '      else if (sp !== null) frames = sp;',
    '    }',
    '  } catch (e) { frames = null; }',
    '  try { mode = diag && typeof diag.mode === "string" && diag.mode ? sb(diag.mode, 32) : null; } catch (e) { mode = null; }',
    '  try { if (mode === null && b2 && typeof b2.mode === "string" && b2.mode) mode = sb(b2.mode, 32); } catch (e) { /* keep */ }',
    '  try { errs = diag && Array.isArray(diag.errors) ? diag.errors.length : null; } catch (e) { errs = null; }',
    '  try {',
    '    if (errs === null && window && window.__airSample && typeof window.__airSample.runtimeErrorCount === "number") errs = num(window.__airSample.runtimeErrorCount);',
    '  } catch (e) { /* keep */ }',
    '  const classes = [];',
    '  try {',
    '    const de = doc && doc.documentElement ? doc.documentElement : null;',
    '    const cl = de ? de.classList : null;',
    '    if (cl && typeof cl.length === "number") {',
    '      const n = Math.min(cl.length, ' + BOOT_CLASS_CAP + ');',
    '      for (let i = 0; i < n; i += 1) { try { const v = cl[i]; if (typeof v === "string" && v) classes.push(sb(v, ' + BOOT_CLASS_CHARS + ')); } catch (e) { break; } }',
    '    } else if (cl && typeof cl.forEach === "function") {',
    '      cl.forEach((v) => { if (classes.length < ' + BOOT_CLASS_CAP + ' && typeof v === "string" && v) classes.push(sb(v, ' + BOOT_CLASS_CHARS + ')); });',
    '    }',
    '  } catch (e) { /* classes stay [] */ }',
    '  return { m: mode, e: errs, f: frames, c: classes };',
    '})())',
  ];
  return lines.join('\n');
}

/**
 * Compact text-overflow scan: JSON array of `[idOrTag, dx, dy]` rows for
 * text elements whose `scrollWidth/clientWidth` (or scrollHeight) exceeds
 * their client box, or whose bounding box exceeds their parent's box.
 * `selector` scopes the scan to that container's subtree (descendants);
 * without one the whole game document is scanned best-effort. A missing
 * container degrades to `[]` (never throws). Rows are capped (count, id
 * length 15, dx/dy clamped to 999999) so the result stays < 1700 chars
 * even with 2000 elements at extreme scroll extents (P2-3).
 */
export function airLayoutTextOverflowExpr(selector) {
  const hasSel = typeof selector === 'string' && selector.length > 0;
  const selJson = hasSel ? JSON.stringify(selector.slice(0, 200)) : 'null';
  const tagList = [...OVERFLOW_TEXT_TAGS].map((t) => JSON.stringify(t)).join(',');
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    '  const rootSel = ' + selJson + ';',
    '  const textTags = new Set([' + tagList + ']);',
    '  function tagOf(el) { try { return typeof el.tagName === "string" ? el.tagName.toUpperCase() : ""; } catch (e) { return ""; } }',
    SB_FN,
    '  function rectOf(el) {',
    '    try { if (el && typeof el.getBoundingClientRect === "function") { const r = el.getBoundingClientRect(); if (r) return r; } } catch (e) { return null; }',
    '    return null;',
    '  }',
    '  function collect(root) {',
    '    const out = [];',
    '    try {',
    '      const all = root && typeof root.querySelectorAll === "function" ? root.querySelectorAll("*") : null;',
    '      if (all && typeof all.length === "number" && all.length > 0) { for (let i = 0; i < all.length; i += 1) out.push(all[i]); return out; }',
    '      if (all && typeof all.forEach === "function") { all.forEach((el) => out.push(el)); if (out.length > 0) return out; }',
    '    } catch (e) { /* fall through to the child walk */ }',
    '    // Fallback for element scopes without querySelectorAll (virtual docs):',
    '    // bounded depth-first walk over children (incl. the scope element).',
    '    try {',
    '      const stack = root ? [root] : [];',
    '      let seen = 0;',
    '      while (stack.length > 0 && seen < 5000) {',
    '        const cur = stack.pop();',
    '        seen += 1;',
    '        if (cur && cur !== root) out.push(cur);',
    '        const kids = cur && cur.children && typeof cur.children.length === "number" ? cur.children : null;',
    '        if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);',
    '      }',
    '    } catch (e) { /* bounded best-effort */ }',
    '    return out;',
    '  }',
    '  let scope = doc;',
    '  if (rootSel !== null) {',
    '    try { scope = doc && typeof doc.querySelector === "function" ? doc.querySelector(rootSel) : null; } catch (e) { scope = null; }',
    '    if (!scope) return [];',
    '  }',
    '  const els = collect(scope);',
    '  const rows = [];',
    '  for (let i = 0; i < els.length && rows.length < ' + OVERFLOW_MAX_ROWS + '; i += 1) {',
    '    const el = els[i];',
    '    if (!el || el.nodeType !== 1) continue;',
    '    const tag = tagOf(el);',
    '    if (!textTags.has(tag)) continue;',
    '    let dx = 0, dy = 0;',
    '    try { dx = Math.max(0, Math.round((Number(el.scrollWidth) || 0) - (Number(el.clientWidth) || 0))); } catch (e) { dx = 0; }',
    '    try { dy = Math.max(0, Math.round((Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))); } catch (e) { dy = 0; }',
    '    let parentBoxOver = false;',
    '    try {',
    '      const par = el.parentElement || null;',
    '      const r = rectOf(el); const pr = par ? rectOf(par) : null;',
    '      if (r && pr) {',
    '        const overR = (Number(r.right) || 0) - (Number(pr.right) || 0);',
    '        const overB = (Number(r.bottom) || 0) - (Number(pr.bottom) || 0);',
    '        if (overR > 1) { dx = Math.max(dx, Math.round(overR)); parentBoxOver = true; }',
    '        if (overB > 1) { dy = Math.max(dy, Math.round(overB)); parentBoxOver = true; }',
    '      }',
    '    } catch (e) { /* keep scroll signal */ }',
    '    try { dx = Math.min(dx, ' + OVERFLOW_MAX_D + '); } catch (e) { /* keep */ }',
    '    try { dy = Math.min(dy, ' + OVERFLOW_MAX_D + '); } catch (e) { /* keep */ }',
    '    if (dx > 1 || dy > 1 || parentBoxOver) {',
    '      let key = "";',
    '      try { key = typeof el.id === "string" && el.id ? sb(el.id, ' + OVERFLOW_ID_CHARS + ') : sb(tag.toLowerCase(), ' + OVERFLOW_ID_CHARS + '); } catch (e) { key = sb(tag.toLowerCase(), ' + OVERFLOW_ID_CHARS + '); }',
    '      rows.push([key, dx, dy]);',
    '    }',
    '  }',
    '  return rows;',
    '})())',
  ];
  return lines.join('\n');
}
