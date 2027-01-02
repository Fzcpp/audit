// Host 2D canvas backend implementing the air-vnode canvasBackend hook contract:
//   { getContext(canvasEl, kind, attrs), toDataURL(canvasEl, type, quality) }
// plus presenter-facing helpers (getHostCanvas / getDirtyVersion / markDirty / release / getStats).
//
// Pure JS, zero Node imports, zero bare DOM globals: host canvases come from the injected
// createHostCanvas(width, height, element) factory (or injected env / options.offscreenCanvasCtor /
// options.documentRef). The 2D context is cached once per element; repeated getContext calls sync
// element width/height attributes onto the host canvas and mark it dirty when dimensions change.
//
// Synchronous toDataURL support (M559): an OffscreenCanvas backing has no synchronous
// toDataURL, so factory resolution prefers a real host canvas element when the injected
// env exposes a document-like createElement (env.realDocument / env.document /
// env.documentRef or options.documentRef) or an explicit createRealCanvas factory; the
// OffscreenCanvas ctor and host createCanvas remain fallbacks. When a drawing already
// landed on an OffscreenCanvas backing without toDataURL, toDataURL() copies pixels into
// a lazily created real backing (via getImageData / putImageData, or drawImage when
// getImageData is absent) and encodes there instead of failing. Only when neither the
// backing nor any real-canvas factory can encode does toDataURL throw the structured
// TO_DATA_URL_UNSUPPORTED error. options.preferOffscreen === true restores the legacy
// OffscreenCanvas-first ordering; options.createRealCanvas(width, height, element)
// supplies the real-canvas factory directly.
//
// Sizing contract (M582):
// - Backing size always follows the element width/height attributes (or reflected
//   properties), never CSS layout size. Explicit 0 clamps to a 1px backing; each such
//   clamp is counted in the zeroClampedSyncs stat so 1x1 degeneration is observable.
// - getDirtyVersion(element) syncs the tracked size before answering, so an
//   attribute-only resize bumps the version exactly once even without an intervening
//   getContext/toDataURL/syncElement call; repeated reads are idempotent. The sync
//   compares against the record's last-synced dimensions as well as the backing, so
//   a resize of an adopted host canvas (where the element mutation already resized
//   the backing) is observed too. WebGL2
//   passthrough records are exempt: a version read never resizes their (possibly
//   shared) GL canvas, whose drawing buffer WebGL owns.
// - options.adoptHostCanvasElement === true lets a real host canvas passed as the
//   element be adopted as its own backing (browser HTMLCanvasElement and
//   WeChat-style host canvases alike; no factory mint, no FACTORY_MISSING).
//   Air-vnode VElement canvases are detected specifically (an `_attrs` Map or a
//   VirtualDocument ownerDocument) and are never adopted; they keep the
//   factory-minted backing. Default off: adoption never happens.
// - options.wrapContexts === false returns the raw 2D context: mutations through it
//   do not advance getDirtyVersion, so version-based presenters must keep wrapping.
// - Attribute parsing (M601, resolving the M582 G4 deferral) mirrors the air-vnode
//   unsigned-long reflection: leading whitespace is skipped and the leading digit
//   run is taken, so "42px" reads 42 and "1e3" reads 1 (not 1000); an attribute
//   with no leading digit falls through to the reflected property, then the
//   300/150 default. Canonical integer attributes parse exactly as before.
//   Property reads keep numeric coercion (finite, >= 0, floored).
// - options.maxCanvasSize (M601, resolving the M582 G8 deferral) is an opt-in
//   per-axis cap: when set, minting/adopting/resizing beyond it throws the
//   structured SIZE_EXCEEDED error before any allocation, leaving the previous
//   size and dirty version untouched. Unset (default) means no cap.
// - getDirtyVersion never throws for a failed sync-on-read (M601): a throwing
//   backing setter returns the last known version; syncElement/getContext keep
//   the structured SIZE_SYNC_FAILED throw.
// - Record lookups (M795, extended M860): markDirty / release / syncElement /
//   getDirtyVersion / getHostCanvas / getContext resolve the same aliases the
//   upload/readback paths already accepted — the record's element, its minted
//   host canvas, a `{ __raw }` wrapper of either, or a wrapper naming one via
//   any backing field (`{ canvas }` / `{ element }` / `{ canvasEl }` /
//   `{ mainCanvas }` / `{ elementOrCanvas }` / `{ canvasElement }` /
//   `{ source }` / `{ hostCanvas }` / `{ backing }`). Direct element/host hits
//   win first; a wrapper around an unknown element is canonicalized to that
//   element so getContext never mints a second record/backing for the same
//   canvas. syncElement through a host-canvas alias syncs from the record's
//   element attributes exactly like syncElement(element).
// - Dirty sub-rect tracking (M943, additive, opt-in consumption): every
//   successful painting call also faults `rect` (or null / 'full') into the
//   record's cumulative device-pixel bounding box alongside the version bump:
//   fillRect/clearRect/strokeRect, drawImage (destination rect in 3/5/9-arg
//   forms), fillText/strokeText (conservative font-size/length estimate padded
//   for alignment/baseline/direction), and putImageData (destination box).
//   Any op that cannot be tightly bounded (shadow blur/offset or non-transparent
//   shadowColor or filter, a full-canvas/composite-read op such as
//   'destination-out'/'source-in', path fill/stroke, unknown transform state,
//   or an op whose own rect covers > 50% of the canvas) faults 'full'. The
//   cumulative box coarsens to 'full' once its area exceeds 50% of the canvas.
//   Transform matrices are tracked purely from transform call arguments (the
//   wrapper never calls host getTransform/measureText during dirty tracking,
//   so host op logs stay byte-identical to unwrapped painting). peekDirtyRect()
//   returns a detached { x, y, width, height } copy clipped to [0,W]x[0,H]
//   (null when clean, 'full' when the whole canvas is dirty); consumeDirtyRects()
//   returns that and resets the box (pass { reset: false } to peek), while
//   resetDirtyRects() resets unconditionally. peek/consume/reset never throw
//   when disposed (they return null / 'full' / false). A resize resets the box
//   to 'full' so the next upload is always a full one, and records start 'full'
//   until their first reset/consume. Painting with wrapContexts:false or before
//   a wrapped 2d context exists faults 'full' (never a stale sub-rect).
// - Shared raw-context wrappers (M645): when two backends wrap the same raw 2D
//   context, the wrapper fans dirty callbacks out to every live owner (M635)
//   and resolves drawImage/createPattern/putImageData sources through each
//   owner's resolver in registration order — the first resolver that recognizes
//   the source (returns a different value, advancing through VElement/__raw/
//   canvasRef unwrapping) wins. Owners unregister their dirty callback and
//   resolver when their record is released or their backend is disposed, so a
//   disposed/released first wrapper never mints, syncs, or resolves sources
//   through a dead backend. A resolver that throws propagates (as the
//   single-backend path already did); a still-live owner downstream of a
//   throwing resolver is not consulted for that call. Painting via the raw
//   context itself (__raw / getRawContext2D / wrapContexts:false) does not
//   advance any dirty version — that remains the documented opt-out above.
// - Wrapped-context fidelity (M911, opt-in via options.enhanceContext,
//   default off): a Proxy cannot fix host behaviors once the game already
//   holds a raw reference, nor synthesize capabilities the host lacks
//   (M657 pins undefined roundRect on a deficient host). With enhanceContext
//   the wrapper intercepts measureText as a host-authoritative pass-through
//   (the host's native TextMetrics is returned verbatim — no boxes or em
//   ratios are synthesized; a missing/throwing host method degrades to
//   undefined), fillText/strokeText
//   maxWidth forwarded verbatim (a capable host condenses natively; no
//   pre-scale shim is applied), getTransform/setTransform/resetTransform/
//   save/restore/translate/rotate/scale/transform through a tracked affine
//   matrix (getTransform returns a fresh DOMMatrix-shaped copy with real
//   inverse/multiply/translate/scale/rotate affine math, never the live
//   matrix), setLineDash/getLineDash/lineDashOffset through a tracked copy
//   (getLineDash returns a fresh array; host setLineDash is called before
//   the tracked copy commits, so a throwing/missing host never desyncs
//   tracked vs host state), drawImage normalized before forwarding
//   (M1016: negative sw/sh/dw/dh rects flipped positive, source rects
//   overhanging the image clipped with the destination rect clipped in
//   the same proportion, fully-outside/zero-area sources dropped without
//   a host call), and the numeric/string state
//   props globalAlpha, lineWidth, shadowBlur, shadowOffsetX/Y with spec
//   ignore rules plus globalCompositeOperation restricted to the spec 26
//   values (invalid writes ignored). Hostile getters/valueOf/toString on
//   the enhanced path degrade to NaN/'' and never throw. Host methods are
//   still called with the original args (transformed deltas only for the
//   drawImage swap) so a capable host renders identically; the intercepted
//   readbacks are owner-independent because transform/dash state lives on
//   the raw context, and when two backends share one raw context an
//   enhanceContext owner upgrades the shared tracking state (seeded from
//   the host) for every owner, surfaced truthfully via getStats().
// - globalAlpha / color alpha composition (M1048): effective alpha is
//   globalAlpha * colorAlpha applied exactly ONCE. fillStyle/strokeStyle
//   (rgba() strings included) forward VERBATIM and the validated
//   globalAlpha writes through unchanged, so the host composites the
//   product a single time (rgba(...,0.35) at globalAlpha=0.5 reaches the
//   host as 0.35 x 0.5 = 0.175; no backend pass rewrites the color string
//   or multiplies again). Enhanced writes ignore NaN/Infinity/<0/>1
//   (previous value retained, never clamped, NaN never reaches the
//   host); globalAlpha=0 forwards so the host draws fully transparent.
//   save/restore rolls host globalAlpha back to the pre-save value (M1048
//   write-back, same pattern as shadow/smoothing M980/M1016) so tracked
//   and host state agree even on hosts without a save stack — the count-
//   door countdown ring paints per-frame inside save/restore, so a stale
//   host alpha here is the M937 brighter-than-Chrome symptom. Readback of
//   globalAlpha answers the tracked value (never the host's).
// - Plain wrapper (enhanceContext off, the boot default): the Proxy is a
//   pure pass-through — globalAlpha/fillStyle/strokeStyle writes reach the
//   host verbatim and readbacks answer the host state, so alpha
//   composition is the host's single application. The spec-ignore rule
//   then belongs to the host; a host that stores raw writes (NaN, 2, -1)
//   is a host-fidelity divergence (pinned by M1048), not something the
//   plain wrapper may silently fix without changing its contract.
// - Texture-source unwrap injection (M1192): options.installGlSourceUnwrap /
//   options.unwrapTextureSourceInstaller, when a function, is invoked as
//   installer(gl, api) for the single shared WebGL2 context this backend
//   vends to game code before the context is returned/cached.
//   air-canvas-host deliberately does not import air-web-boot/gl-sources.mjs
//   (inverted layering); boot injects the real installer, which resolves
//   virtual canvas sources via api.getHostCanvas. Without the option the
//   backend behaves exactly as before (no wrapping, no crash). Installer
//   failures never block context acquisition (fail-soft; counted in
//   getStats().glSourceUnwrapInstallErrors). The `api` argument is the
//   backend's own public api object, so getHostCanvas /
//   getOrCreateHostCanvas are always available to the installer.
// - WebGL2 context identity (unified routing, Phase D): every
//   getContext('webgl2') — connected or detached, main or probe — binds the
//   single shared host screen GL. No second/isolated context is minted here
//   and a getIsolatedWebGL2 provider is never consulted. Repeated
//   getContext('webgl2') on the same element returns the same cached gl; a
//   cached context reporting isContextLost() is dropped and re-acquired
//   cleanly, and a getter handing back a lost context is never bound. Stats
//   expose webgl2Passthroughs and webgl2Recoveries.
// - Shadow rendering (M980): this backend never synthesizes shadow draws.
//   shadowBlur/shadowColor/shadowOffsetX/Y are forwarded verbatim to the
//   host 2D context, which draws the shadow behind the shape (source-over
//   with the shadowColor alpha) per the HTML Canvas spec — the host maps
//   shadowBlur to a Gaussian standard deviation of shadowBlur / 2, the
//   same convention the AIR composite blur path uses (sigma = blurPx / 2
//   feeding buildSeparableKernel in air-composite/blur.mjs, and
//   sigma = blurPx * 0.5 in the air-render shadow shaders). The exported
//   shadowBlurSigma / shadowHaloExtent helpers pin that conversion
//   (halo = 3 * sigma) so downstream consumers never apply a second /2.
//   Shadow offsets forward verbatim in user space: the backend never
//   scales them by the current transform (the host applies them per spec,
//   unaffected by CTM scale/rotation), and the M943 dirty accounting
//   faults 'full' for any active shadow so a sub-rect upload can never
//   clip the blurred halo. With enhanceContext, shadowColor is tracked
//   alongside shadowBlur/shadowOffsetX/Y (seeded from the host; any
//   non-empty string write forwards verbatim — the host parser owns CSS
//   color validity, so CSS color strings are never gated on the alpha
//   helper's parse verdict here — while non-string
//   and '' writes are ignored per CSSOM, leaving the previous color
//   untouched), saved/restored with the stack, and written back to the
//   host on restore so tracked and host state stay in sync even with
//   hosts lacking a save stack.
// - Save/restore state fidelity (M1276): with enhanceContext the listed
//   state-stack properties round-trip save()/restore() on spec-stack hosts;
//   on stackless hosts every listed property round-trips EXCEPT a
//   CSS-string -> CSS-string fillStyle/strokeStyle change (documented
//   follow-up gap below). save() snapshots the
//   tracked state (transform matrix, dash, dashOffset, globalAlpha, lineWidth,
//   shadowBlur/shadowColor/shadowOffsetX/Y, imageSmoothingEnabled,
//   globalCompositeOperation) plus the host-owned style/text properties
//   fillStyle, strokeStyle, font, textAlign, textBaseline, lineCap, lineJoin,
//   miterLimit, direction and filter (guarded reads at save time). restore()
//   pops the snapshot and writes every saved property back to the host
//   (guarded): setTransform(matrix), setLineDash(dash), lineDashOffset,
//   lineWidth, globalCompositeOperation, the shadow quad,
//   imageSmoothingEnabled, globalAlpha and the style/text props, so a
//   stackless or shared-wrapper host also ends up with the pre-save state —
//   no stale transform/shadow/alpha/composite/lineWidth leaks into later
//   draws. Gradient/pattern fillStyle/strokeStyle objects are restored by
//   identity; a string<->object change rolls back to the saved string.
//   GAP (documented follow-up): on a stackless host a CSS-string ->
//   CSS-string fillStyle/strokeStyle change is deliberately NOT written
//   back (pre-existing M1048 pin in global-alpha-restore.test.mjs asserts
//   the mutated string stays verbatim); a spec host's own restore stack
//   still pops strings, so round-trip holds there. restore() on an empty
//   stack is a spec no-op: never pops below the current state, never
//   throws, never paints.

import { CANVAS_HOST_ERROR_CODES as CODES, createCanvasHostError } from './errors.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';

export const CANVAS_DEFAULT_WIDTH = 300;
export const CANVAS_DEFAULT_HEIGHT = 150;

// ---- M980 shadowBlur sigma contract (pure helpers, never throw) ----
// The HTML Canvas spec defines shadow rendering with
// `let sigma be shadowBlur / 2` and a Gaussian blur of that standard
// deviation. Every downstream AIR consumer already speaks that language:
// air-composite/blur.mjs and filter-exec.mjs derive
// `sigma = blurPx / 2` for buildSeparableKernel(sigma, radius), and the
// air-render OUTER/INSET shadow shaders use `sigma = blurPx * 0.5` with a
// tail truncated at +-3 sigma. ShadowBlur therefore forwards to the host
// 2D context VERBATIM (the host applies the /2 itself); these helpers pin
// the conversion so no consumer applies a second /2 (which would make
// glow halos twice as tight) or none at all (twice as wide).
export function shadowBlurSigma(shadowBlur) {
  try {
    const n = Number(shadowBlur);
    return Number.isFinite(n) && n > 0 ? n / 2 : 0;
  } catch {
    return 0;
  }
}

// Blurred-shadow reach beyond the offset shadow shape: the Gaussian tail
// the composite/shader paths truncate at 3 sigma (radiusCap = ceil(3*sigma)).
export function shadowHaloExtent(shadowBlur) {
  return 3 * shadowBlurSigma(shadowBlur);
}

// Parse a CSS color's alpha channel for the shadowColor alpha tracker.
// Kernel-only (M560): every string color goes through the bound value-core
// adapter's `parseColor(text, { strict: false })` (`air_style_value_parse_color`
// in the Rust values-parse kernel, via lazy `resolveValueCoreAdapter()`).
// There is no JS oracle fallback and no local hex-nibble shortcut, so #rgb,
// #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() comma and space/slash, hsl()/hsla(),
// hwb(), lab()/lch()/oklab()/oklch(), color(), color-mix(), named colors and
// transparent all consume the kernel `{ r, g, b, a }` record's `a` channel
// (f32-rounded). Alpha is reported exactly as the kernel returns it — never
// forced to 1 — because the shadow composites source-over with this alpha.
// When `strict: false` parsing yields `null` (kernel status 1 empty or status 2
// invalid CSS, never thrown), the existing canvas verdict applies: the `''`
// transparent sentinel reports 0 (mirroring contextHasShadowOrFilter), a plain
// identifier token (currentColor / system keyword the host owns) reports 1,
// and anything else malformed (e.g. rgba(0,0), !!!not-a-color) reports NaN.
// Non-string inputs report NaN while bound. With no bound adapter the helper
// fails closed by throwing ValueCoreAdapterError. Every ValueCoreAdapterError
// (unbound, invalid provider binding, status 11/12, bad UTF-8, throwing export)
// is rethrown from the catch below instead of degrading to NaN.
const COLOR_PARSE_OPTIONS = Object.freeze({ strict: false });

function requireKernelColorAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS color parser fallback)`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseColor', reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter;
}

export function parseShadowColorAlpha(color) {
  try {
    const adapter = requireKernelColorAdapter('parseShadowColorAlpha');
    if (typeof color !== 'string') return NaN;
    const parsed = adapter.parseColor(color, COLOR_PARSE_OPTIONS);
    if (parsed) return parsed.a;
    const s = color.trim().toLowerCase();
    if (s === '') return 0;
    return /^[a-z][a-z0-9-]*$/.test(s) ? 1 : NaN;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return NaN;
  }
}

const CANVAS_TAGS = new Set(['canvas', '#canvas']);

const NON_PAINTING_CONTEXT_METHODS = new Set([
  'measureText', 'getImageData', 'createImageData', 'getLineDash', 'getTransform', 'isPointInPath', 'isPointInStroke',
  'getContextAttributes', 'isContextLost',
  'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'createPattern',
  'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform',
  'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
  'rect', 'roundRect', 'closePath', 'clip', 'setLineDash',
]);

// Methods whose first argument is a canvas/image source that may arrive wrapped
// (a VElement canvas, or a wx-style { __raw } wrapper) and must reach the real
// host context unwrapped: drawImage(source, ...), createPattern(source, ...).
// putImageData(imagedata, dx, dy, ...) leads with its ImageData, so a wx-style
// wrapped ImageData is unwrapped there too (M616); its trailing dirty-rect
// numbers are never touched.
const SOURCE_FIRST_METHODS = new Set(['drawImage', 'createPattern', 'putImageData']);

// ---- M943 dirty sub-rect tracking (pure helpers; rethrow ValueCoreAdapterError) ----
// Sentinel returned by faultRectForOp for ops whose affected region cannot be
// tightly bounded: the caller faults the whole canvas.
const FULL_DIRTY = Symbol('m943.fullDirty');

function rectFromNumbers(x, y, w, h, nonFiniteMode) {
  const rx = safeNum(x);
  const ry = safeNum(y);
  const rw = safeNum(w);
  const rh = safeNum(h);
  // Canvas rect painting silently ignores non-finite arguments (spec), so
  // the fillRect family passes 'null' (a true no-op fault); other ops keep
  // the conservative FULL_DIRTY default.
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) {
    return nonFiniteMode === 'null' ? null : FULL_DIRTY;
  }
  if (rw === 0 || rh === 0) return null;
  if (rw < 0 || rh < 0) {
    return { x: rw < 0 ? rx + rw : rx, y: rh < 0 ? ry + rh : ry, width: Math.abs(rw), height: Math.abs(rh) };
  }
  return { x: rx, y: ry, width: rw, height: rh };
}

function clipRectToCanvas(raw, cw, ch) {
  if (!raw || typeof raw !== 'object') return raw;
  const W = Number.isFinite(cw) && cw > 0 ? Math.floor(cw) : 0;
  const H = Number.isFinite(ch) && ch > 0 ? Math.floor(ch) : 0;
  if (W <= 0 || H <= 0) return null;
  const x0 = Math.max(0, Math.floor(raw.x));
  const y0 = Math.max(0, Math.floor(raw.y));
  const x1 = Math.min(W, Math.ceil(raw.x + raw.width));
  const y1 = Math.min(H, Math.ceil(raw.y + raw.height));
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// M80 round-3: scalar half of clipRectToCanvas for the dirty-accumulator
// path. Clip `raw` into [0,W]x[0,H] (W/H already floored canvas extents)
// and fold it into `acc` in place — zero allocations on the per-paint hot
// path. Returns 'empty' (nothing inside), 'full' (> 50% area faults), or
// `acc` (the folded box, whose identity the caller then owns as
// rec.dirtyRect). The arithmetic mirrors clipping into the canvas + the
// union fold exactly.
function foldClippedRect(acc, raw, W, H) {
  const x0 = Math.max(0, Math.floor(raw.x));
  const y0 = Math.max(0, Math.floor(raw.y));
  const x1 = Math.min(W, Math.ceil(raw.x + raw.width));
  const y1 = Math.min(H, Math.ceil(raw.y + raw.height));
  if (!(x1 > x0) || !(y1 > y0)) return 'empty';
  if (W > 0 && H > 0 && (x1 - x0) * (y1 - y0) > 0.5 * W * H) return 'full';
  if (acc === null || acc === undefined) {
    acc = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  } else {
    const ox = acc.x;
    const oy = acc.y;
    const bx = ox + acc.width;
    const by = oy + acc.height;
    acc.x = x0 < ox ? x0 : ox;
    acc.y = y0 < oy ? y0 : oy;
    acc.width = (x1 > bx ? x1 : bx) - acc.x;
    acc.height = (y1 > by ? y1 : by) - acc.y;
  }
  if (W > 0 && H > 0 && acc.width * acc.height > 0.5 * W * H) return 'full';
  return acc;
}

// Expand a local-space rect by the affine AABB of its four corners. A
// non-finite transform faulted 'full'. Runs on every transformed paint op,
// so the corner math is scalar: no temporary arrays/spreads per call.
function isIdentityMatrixValues(a, b, c, d, e, f) {
  return a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0;
}

function isIdentityMatrix(m) {
  return isIdentityMatrixValues(m[0], m[1], m[2], m[3], m[4], m[5]);
}

function transformRectAABB(rect, matrix) {
  if (!rect || typeof rect !== 'object') return rect;
  const a = matrix[0];
  const b = matrix[1];
  const c = matrix[2];
  const d = matrix[3];
  const e = matrix[4];
  const f = matrix[5];
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)
    || !Number.isFinite(d) || !Number.isFinite(e) || !Number.isFinite(f)) return FULL_DIRTY;
  // M80 round-3: identity is the overwhelmingly common no-transform paint
  // state; the rect already IS the device-space AABB, so hand it back
  // untouched (the accumulator path copies only what survives clipping).
  if (isIdentityMatrixValues(a, b, c, d, e, f)) return rect;
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;
  // M80 round-3: axis-aligned structures (|b|,|c| <= 1e-9) take the flat
  // mapping — no four-corner fan-out, no Math.min/max quartets. The
  // tolerance matches the cos(PI/2) fuzz the rotation pins already allow.
  if (Math.abs(b) <= 1e-9 && Math.abs(c) <= 1e-9) {
    const mx0 = a * x0 + e;
    const mx1 = a * x1 + e;
    const my0 = d * y0 + f;
    const my1 = d * y1 + f;
    const minX = mx0 < mx1 ? mx0 : mx1;
    const maxX = mx0 < mx1 ? mx1 : mx0;
    const minY = my0 < my1 ? my0 : my1;
    const maxY = my0 < my1 ? my1 : my0;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }
  const ax0 = a * x0 + c * y0 + e;
  const ay0 = b * x0 + d * y0 + f;
  const ax1 = a * x1 + c * y0 + e;
  const ay1 = b * x1 + d * y0 + f;
  const ax2 = a * x0 + c * y1 + e;
  const ay2 = b * x0 + d * y1 + f;
  const ax3 = a * x1 + c * y1 + e;
  const ay3 = b * x1 + d * y1 + f;
  const minX = Math.min(ax0, ax1, ax2, ax3);
  const maxX = Math.max(ax0, ax1, ax2, ax3);
  const minY = Math.min(ay0, ay1, ay2, ay3);
  const maxY = Math.max(ay0, ay1, ay2, ay3);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const FULL_CANVAS_COMPOSITE_OPS = new Set([
  'destination-out', 'destination-in', 'source-in', 'source-out', 'source-atop',
  'destination-atop', 'xor', 'copy',
]);

// Tracked enhanced state value: throws / NaN / Symbol fault 'full' (never a
// NaN dimension; ValueCoreAdapterError propagates from draw preflight).
function trackedStateNum(obj, key) {
  try {
    const v = obj && typeof obj === 'object' ? obj[key] : undefined;
    if (typeof v === 'symbol' || typeof v === 'bigint') return FULL_DIRTY;
    const n = Number(v);
    return Number.isFinite(n) ? n : FULL_DIRTY;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return FULL_DIRTY;
  }
}

function readNumericProp(ctx, key, fallback) {
  try {
    const v = ctx ? ctx[key] : undefined;
    if (typeof v === 'symbol' || typeof v === 'bigint') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return NaN;
  }
}

// M560: shadowColor transparency comes from the kernel's parsed alpha
// (`parseColor(text, { strict: false })`), never a local string/hex shortcut.
// A null outcome (empty/invalid CSS or host-owned keyword) faults full
// conservatively unless the string is empty — it never throws and never
// blocks the host draw. ValueCoreAdapterError always propagates.
function contextHasShadowOrFilter(ctx) {
  try {
    let shadowVisible = false;
    const color = ctx ? ctx.shadowColor : undefined;
    if (color !== undefined && color !== null) {
      if (typeof color !== 'string') {
        shadowVisible = true;
      } else {
        const adapter = requireKernelColorAdapter('contextHasShadowOrFilter');
        const parsed = adapter.parseColor(color, COLOR_PARSE_OPTIONS);
        shadowVisible = parsed ? parsed.a > 0 : color.trim() !== '';
      }
    }
    const blur = readNumericProp(ctx, 'shadowBlur', NaN);
    const ox = readNumericProp(ctx, 'shadowOffsetX', NaN);
    const oy = readNumericProp(ctx, 'shadowOffsetY', NaN);
    if (!Number.isFinite(blur) || !Number.isFinite(ox) || !Number.isFinite(oy)) return true;
    if (blur > 0 || ox !== 0 || oy !== 0) return true;
    const filter = ctx ? ctx.filter : undefined;
    if (typeof filter === 'string' && filter !== 'none' && filter !== '') {
      const lowerFilter = filter.trim().toLowerCase();
      if (lowerFilter !== '' && lowerFilter !== 'none') return true;
    }
    return shadowVisible;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return true;
  }
}

const DRAW_PREFLIGHT_COLOR_PROPS = ['fillStyle', 'strokeStyle', 'shadowColor'];

// M560 draw preflight (runs BEFORE any host paint call): string fillStyle,
// strokeStyle and shadowColor are parsed through the kernel so a kernel fault
// or unbound adapter fails closed with ValueCoreAdapterError and 0 new host
// draw calls. Non-string values (CanvasGradient / CanvasPattern objects) are
// skipped without parseColor. Invalid CSS (`strict: false` -> null) is not a
// kernel fault and never throws here — the host applies CSSOM ignore rules.
function preflightDrawColors(ctx) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return;
  const adapter = requireKernelColorAdapter('preflightDrawColors');
  for (let i = 0; i < DRAW_PREFLIGHT_COLOR_PROPS.length; i += 1) {
    const prop = DRAW_PREFLIGHT_COLOR_PROPS[i];
    let value;
    try {
      value = ctx[prop];
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      continue;
    }
    if (typeof value !== 'string') continue;
    adapter.parseColor(value, COLOR_PARSE_OPTIONS);
  }
}

function readFontPx(ctx) {
  try {
    const px = parseFontSizePx(ctx.font);
    return Number.isFinite(px) && px > 0 ? px : 10;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return 10;
  }
}

// M943 (round-3 P1): additional per-character advance a Canvas2D host adds on
// top of glyph advances from ctx.letterSpacing (and ctx.wordSpacing on space
// characters) — `fillText('HELLO', 600, 100)` at 16px with letterSpacing 50px
// inks out to x=898, far past the `str.length * fontPx` estimate, so the
// sub-rect upload silently missed ink. Accepts a finite number or a CSS
// length string ('30px', '30', '-2px'); reads guarded like every other state
// prop (hostile getter / Symbol / bigint -> 0, never throw). Only a positive
// spacing widens the bound: a negative spacing contracts the run, and the
// baseline estimate already over-covers non-spaced advances, so clamping at
// zero keeps the old bound safe instead of shrinking it.
function readTextSpacingPx(ctx, key) {
  try {
    const v = ctx ? ctx[key] : undefined;
    if (v === undefined || v === null || typeof v === 'symbol' || typeof v === 'bigint') return 0;
    let n;
    if (typeof v === 'number') {
      n = v;
    } else if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === '' || s === 'normal') return 0;
      n = parseFloat(s);
    } else {
      n = Number(v);
    }
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return 0;
  }
}

function textRectForOp(ctx, name, args) {
  const text = args[0];
  const x = safeNum(args[1]);
  const y = safeNum(args[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return FULL_DIRTY;
  let str = '';
  if (text !== undefined && text !== null) {
    if (typeof text === 'symbol') return FULL_DIRTY;
    try {
      str = String(text);
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      return FULL_DIRTY;
    }
  }
  const fontPx = readFontPx(ctx);
  // M943 P1-1: maxWidth must never shrink the dirty bound (host condensing,
  // letterSpacing and advances can exceed it safely only when the bound stays
  // wide). The box must span [lx - padX, x + w + padX] (equivalently
  // lx + w + padX on the right) for every textAlign/direction combination.
  // M943 round-3 P1: the per-char estimate must also cover the host's
  // letterSpacing/wordSpacing advances — a real host lays out each glyph at
  // glyphAdvance + letterSpacing (plus wordSpacing after spaces), which at
  // e.g. 50-100px spacing dwarfs fontPx, so the pad grows by the full spaced
  // run length on BOTH sides (covers start/center/right/end + rtl flips
  // without depending on the alignment branch below). The pad keeps its
  // fontPx*2 glyph-overhang margin so the no-spacing bounds are unchanged.
  const len = str.length;
  let spaceCount = 0;
  for (let i = 0; i < len; i += 1) {
    if (str.charCodeAt(i) === 32) spaceCount += 1;
  }
  const spacedExtra = len * readTextSpacingPx(ctx, 'letterSpacing')
    + spaceCount * readTextSpacingPx(ctx, 'wordSpacing');
  const wEst = len * fontPx;
  let align = 'start';
  try {
    const a = ctx.textAlign;
    if (typeof a === 'string') align = a;
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return FULL_DIRTY;
  }
  let x0 = x;
  let x1 = x + wEst;
  if (align === 'center') {
    x0 = x - wEst / 2;
    x1 = x + wEst / 2;
  } else if (align === 'right' || align === 'end') {
    x0 = x - wEst;
    x1 = x;
  } else if (align !== 'start' && align !== 'left') {
    // Unknown alignment string: widen to cover start and right placements.
    x0 = x - wEst;
    x1 = x + wEst;
  }
  // Conservative overestimate (never calls host measureText, never touches
  // host opLog): also covers direction:rtl (start/end flip, so union both
  // sides), italic overhang, wide glyphs, and every textBaseline alignment.
  // spacedExtra widens both sides so letter-spaced ink stays inside the box
  // for every alignment (start extends right, right/end extend left, center
  // extends both — the symmetric pad covers all three without branching).
  const padX = wEst + spacedExtra + fontPx * 2;
  x0 -= padX;
  x1 += padX;
  // M943 P1-1: strokeText ink extends by half the stroke width beyond the
  // glyph box on every side (lineWidth = 100 extends ~50px past the glyph).
  if (name === 'strokeText') {
    const lw = readNumericProp(ctx, 'lineWidth', 1);
    const half = Number.isFinite(lw) ? Math.abs(lw) / 2 + fontPx : fontPx + 1;
    x0 -= half;
    x1 += half;
    return { x: x0, y: y - fontPx * 2 - half, width: x1 - x0, height: fontPx * 4 + half * 2 };
  }
  return { x: x0, y: y - fontPx * 2, width: x1 - x0, height: fontPx * 4 };
}

function imageDataDestRect(args) {
  let imgW = NaN;
  let imgH = NaN;
  try {
    const src = args[0];
    imgW = safeNum(src && src.width);
    imgH = safeNum(src && src.height);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return FULL_DIRTY;
  }
  const dx = safeNum(args[1]);
  const dy = safeNum(args[2]);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(imgW) || !Number.isFinite(imgH)) {
    return FULL_DIRTY;
  }
  if (imgW <= 0 || imgH <= 0) return null;
  return { x: dx, y: dy, width: imgW, height: imgH };
}

// Returns null (no-op), FULL_DIRTY, or a local-space rect. Never throws.
function faultRectForOp(ctx, state, name, args) {
  if (name === 'fillRect' || name === 'clearRect' || name === 'strokeRect') {
    const r = rectFromNumbers(args[0], args[1], args[2], args[3], 'null');
    if (r === FULL_DIRTY || r === null) return r;
    if (name === 'strokeRect') {
      const lw = readNumericProp(ctx, 'lineWidth', 1);
      const half = (Number.isFinite(lw) ? Math.abs(lw) : 1) / 2 + 1;
      return { x: r.x - half, y: r.y - half, width: r.width + half * 2, height: r.height + half * 2 };
    }
    return r;
  }
  if (name === 'drawImage') {
    if (args.length === 3) {
      const sx = safeNum(args[1]);
      const sy = safeNum(args[2]);
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) return FULL_DIRTY;
      let sw = NaN;
      let sh = NaN;
      try {
        const src = args[0];
        sw = safeNum(src && src.width);
        sh = safeNum(src && src.height);
      } catch (error) {
        if (error instanceof ValueCoreAdapterError) throw error;
        return FULL_DIRTY;
      }
      if (!Number.isFinite(sw) || !Number.isFinite(sh)) return FULL_DIRTY;
      if (sw <= 0 || sh <= 0) return null;
      return { x: sx - 1, y: sy - 1, width: sw + 2, height: sh + 2 };
    }
    if (args.length === 5) return rectFromNumbers(args[1], args[2], args[3], args[4]);
    if (args.length === 9) return rectFromNumbers(args[5], args[6], args[7], args[8]);
    return FULL_DIRTY;
  }
  if (name === 'putImageData') {
    if (args.length === 3 || args.length === 7) return imageDataDestRect(args);
    return FULL_DIRTY;
  }
  if (name === 'fillText' || name === 'strokeText') {
    return textRectForOp(ctx, name, args);
  }
  return FULL_DIRTY;
}

const WRAPPED_CONTEXTS = new WeakMap();
const RAW_CONTEXTS = new WeakMap();
// Same intrinsic reference as the built-in function-to-string method, reached without a bare
// constructor global identifier so wx-ir-audit (no-new-function) does not flag this module.
const INTRINSIC_FUNCTION_TO_STRING = (function toStringIntrinsicRef() {}).toString;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

// Owners are { onMutate, resolveDrawSource } objects keyed by identity so a
// backend can unregister exactly its own registration on release/dispose
// (M645). Each backend creates one owner object per record and reuses it for
// every wrap of that record's context.
function registerWrappedOwner(context, owner) {
  const existing = WRAPPED_CONTEXTS.get(context);
  if (existing) {
    existing.owners.add(owner);
    // M911 P2-4: an enhanced owner registering on an already-wrapped
    // context upgrades the shared tracking state in place (seeded from the
    // host) so the one shared wrapper serves enhanced behavior for every
    // owner instead of silently staying a plain pass-through.
    if (owner && owner.enhance === true && existing.state.enhance !== true) {
      existing.state.enhance = true;
      seedEnhancedStateFromHost(existing.state, context);
    }
    return existing.wrapped;
  }
  const owners = new Set([owner]);
  const bound = new Map();
  // Enhanced intercepted methods are cached per wrapper too: `save`/`restore`/
  // `translate`/`drawImage`/... run every frame, and re-reading the host
  // property + minting a fresh closure per access was avoidable churn.
  const enhancedBound = new Map();
  // M911: transform/dash tracked state lives on the raw context (shared
  // across owners). Consulted whenever state.enhance is true, including
  // after a later enhanced owner upgrades a plain wrapper (P2-4).
  const state = {
    enhance: owner && owner.enhance === true,
    matrix: [1, 0, 0, 1, 0, 0],
    stack: [],
    dash: [],
    dashOffset: 0,
    alpha: 1,
    lineWidth: 1,
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    // M980: shadowColor tracked verbatim (never normalized, alpha never
    // forced to 1) so save/restore and write-back keep host and tracked
    // state in sync; the spec default is transparent black.
    shadowColor: 'rgba(0, 0, 0, 0)',
    // M1016: imageSmoothingEnabled tracked boolean (spec default true),
    // saved/restored with the stack like the other state props.
    smoothing: true,
    composite: 'source-over',
    // M943: transform matrix tracked purely from method arguments so dirty
    // tracking never calls host getTransform()/measureText() (which would
    // pollute host op logs and break wrapper transparency).
    dirtyMatrix: [1, 0, 0, 1, 0, 0],
    dirtyStack: [],
    dirtyTransformUnknown: false,
  };
  if (state.enhance) seedEnhancedStateFromHost(state, context);

  function updateDirtyMatrixForCall(name, args) {
    // M943 P1-2: keep dirtyStack balanced with the real host save stack at
    // all times (always push on save, even while unknown, and restore both
    // matrix and unknown flag). Skipping a push while unknown unbalances the
    // stack so a later restore pops an outer entry and installs the wrong
    // matrix once setTransform/resetTransform has cleared the unknown flag.
    if (name === 'save') {
      state.dirtyStack.push({ m: state.dirtyMatrix.slice(), unknown: state.dirtyTransformUnknown === true });
      return;
    }
    if (name === 'restore') {
      const prev = state.dirtyStack.pop();
      if (prev) {
        state.dirtyMatrix = Array.isArray(prev.m) ? prev.m.slice() : [1, 0, 0, 1, 0, 0];
        state.dirtyTransformUnknown = prev.unknown === true;
      } else {
        // Unbalanced restore (host ignores it): no tracked entry to restore.
        // Fault conservative from here on rather than trusting a stale matrix.
        state.dirtyTransformUnknown = true;
      }
      return;
    }
    if (name === 'resetTransform') {
      state.dirtyMatrix = [1, 0, 0, 1, 0, 0];
      state.dirtyTransformUnknown = false;
      return;
    }
    if (name === 'setTransform') {
      if (args.length === 0) {
        state.dirtyMatrix = [1, 0, 0, 1, 0, 0];
        state.dirtyTransformUnknown = false;
        return;
      }
      let nums = null;
      if (args.length >= 6) nums = matrix6FromArgs(args);
      else if (args.length === 1 && args[0] && typeof args[0] === 'object') nums = matrix6FromObject(args[0]);
      if (nums) {
        state.dirtyMatrix = nums;
        state.dirtyTransformUnknown = false;
      } else {
        state.dirtyTransformUnknown = true;
      }
      return;
    }
    if (name === 'translate') {
      const tx = safeNum(args[0]);
      const ty = safeNum(args[1]);
      if (Number.isFinite(tx) && Number.isFinite(ty)) state.dirtyMatrix = matrixMultiplyLocal(state.dirtyMatrix, 1, 0, 0, 1, tx, ty);
      else state.dirtyTransformUnknown = true;
      return;
    }
    if (name === 'scale') {
      const sx = safeNum(args[0]);
      const sy = safeNum(args[1]);
      if (Number.isFinite(sx) && Number.isFinite(sy)) state.dirtyMatrix = matrixMultiplyLocal(state.dirtyMatrix, sx, 0, 0, sy, 0, 0);
      else state.dirtyTransformUnknown = true;
      return;
    }
    if (name === 'rotate') {
      const a = safeNum(args[0]);
      if (Number.isFinite(a)) {
        const c = Math.cos(a);
        const sn = Math.sin(a);
        state.dirtyMatrix = matrixMultiplyLocal(state.dirtyMatrix, c, sn, -sn, c, 0, 0);
      } else {
        state.dirtyTransformUnknown = true;
      }
      return;
    }
    if (name === 'transform') {
      const local = args.length >= 6 ? matrix6FromArgs(args) : null;
      if (local) state.dirtyMatrix = matrixMultiply(state.dirtyMatrix, local);
      else state.dirtyTransformUnknown = true;
    }
  }

  // M943: compute the dirty fault for a painting call (or update tracked
  // transform state after a non-painting call). Never invokes methods on the
  // host context. ValueCoreAdapterError from kernel color parsing propagates.
  function noteCallForDirty(name, args) {
    try {
      const isTransform = name === 'save' || name === 'restore' || name === 'translate' || name === 'rotate'
        || name === 'scale' || name === 'transform' || name === 'setTransform' || name === 'resetTransform';
      if (isTransform) {
        updateDirtyMatrixForCall(name, args);
        return undefined;
      }
      if (NON_PAINTING_CONTEXT_METHODS.has(name)) {
        return undefined;
      }
      preflightDrawColors(context);
      // Painting op: decide the fault.
      if (name === 'putImageData') {
        // putImageData ignores transform, composite, shadow, and clip by spec.
        return faultRectForOp(context, state, name, args);
      }
      if (contextHasShadowOrFilter(context)) return FULL_DIRTY;
      let comp = null;
      try {
        comp = context.globalCompositeOperation;
      } catch (error) {
        if (error instanceof ValueCoreAdapterError) throw error;
        return FULL_DIRTY;
      }
      if (typeof comp !== 'string') return FULL_DIRTY;
      if (FULL_CANVAS_COMPOSITE_OPS.has(comp)) return FULL_DIRTY;
      const raw = faultRectForOp(context, state, name, args);
      if (raw === FULL_DIRTY || raw === null) return raw;
      if (state.dirtyTransformUnknown) return FULL_DIRTY;
      const moved = transformRectAABB(raw, state.dirtyMatrix);
      if (moved === FULL_DIRTY) return FULL_DIRTY;
      return moved;
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      return FULL_DIRTY;
    }
  }
  function callEnhanced(name, args) {
    const target = context;
    // Source resolution runs exactly like the generic bound path.
    let callArgs = args;
    if (SOURCE_FIRST_METHODS.has(name) && callArgs.length > 0) {
      let resolved = callArgs[0];
      for (const owner of owners) {
        if (typeof owner.resolveDrawSource !== 'function') continue;
        const next = owner.resolveDrawSource(resolved);
        if (next !== resolved) {
          resolved = next;
          break;
        }
      }
      if (resolved !== callArgs[0]) {
        callArgs = callArgs.slice();
        callArgs[0] = resolved;
      }
    }
    // M911 P2-1: a missing host method or a host call that throws degrades
    // to undefined with no dirty bump; tracked enhancements still apply.
    // M560: draw color preflight + dirty fault computation run BEFORE the
    // host call so ValueCoreAdapterError never reaches host draw; dirty
    // version still bumps only after the host call succeeds (M694).
    const paint = !NON_PAINTING_CONTEXT_METHODS.has(name);
    let fault;
    if (paint) fault = noteCallForDirty(name, callArgs);
    const fn = readStateProp(target, name);
    if (typeof fn !== 'function') return undefined;
    let result;
    try {
      result = Reflect.apply(fn, target, callArgs);
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      return undefined;
    }
    if (paint) {
      for (const owner of owners) {
        try {
          owner.onMutate(fault);
        } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
        }
      }
    } else {
      noteCallForDirty(name, callArgs);
    }
    return result;
  }

  function enhancedMethod(name) {
    if (name === 'measureText') {
      return (...args) => {
        // Canvas 2D is a host API: the host's native TextMetrics is the
        // only measurement truth here. Forward it verbatim (same as the
        // plain path) — never synthesize actual/font boxes from em ratios.
        // callEnhanced degrades a missing/throwing host method to undefined.
        const result = callEnhanced(name, args);
        for (const owner of owners) {
          if (typeof owner.onMeasureText === 'function') owner.onMeasureText();
        }
        return result;
      };
    }
    if (name === 'getTransform') {
      return () => matrixToDOMMatrixLike(state.matrix);
    }
    if (name === 'setTransform') {
      return (...args) => {
        let m = null;
        if (args.length >= 6) m = matrix6FromArgs(args);
        // P2-1: each property read is guarded; a throwing getter degrades
        // to NaN so the whole setTransform is ignored, never thrown.
        else if (args.length === 1 && args[0] && typeof args[0] === 'object') m = matrix6FromObject(args[0]);
        if (m) state.matrix = m;
        return callEnhanced(name, args);
      };
    }
    if (name === 'resetTransform') {
      return (...args) => {
        state.matrix = [1, 0, 0, 1, 0, 0];
        return callEnhanced(name, args);
      };
    }
    if (name === 'save') {
      return (...args) => {
        state.stack.push({
          matrix: state.matrix.slice(),
          dash: state.dash.slice(),
          dashOffset: state.dashOffset,
          alpha: state.alpha,
          lineWidth: state.lineWidth,
          shadowBlur: state.shadowBlur,
          shadowOffsetX: state.shadowOffsetX,
          shadowOffsetY: state.shadowOffsetY,
          shadowColor: state.shadowColor,
          smoothing: state.smoothing,
          composite: state.composite,
          // M1276: style/text properties live on the host context (not in
          // the tracked numeric state); snapshot them before the host save
          // so restore() can write them back on stackless/shared hosts.
          hostStyle: snapshotHostStyleState(context),
        });
        return callEnhanced(name, args);
      };
    }
    if (name === 'restore') {
      return (...args) => {
        const result = callEnhanced(name, args);
        const snap = state.stack.pop();
        // round-1 P2: seed guard — a snap pushed before seedEnhancedStateFromHost
        // ran (upgrade race) may predate the smoothing seed; never restore undefined.
        if (snap) {
          state.matrix = snap.matrix;
          state.dash = snap.dash;
          state.dashOffset = snap.dashOffset;
          state.alpha = snap.alpha;
          state.lineWidth = snap.lineWidth;
          state.shadowBlur = snap.shadowBlur;
          state.shadowOffsetX = snap.shadowOffsetX;
          state.shadowOffsetY = snap.shadowOffsetY;
          state.shadowColor = snap.shadowColor;
          state.smoothing = snap.smoothing === undefined ? state.smoothing : snap.smoothing;
          state.composite = snap.composite;
          // M1276: push the whole tracked state back to the host — shadow
          // quad (M980), imageSmoothingEnabled (M1016), globalAlpha (M1048),
          // plus lineWidth/globalCompositeOperation/lineDashOffset/dash and
          // the transform matrix (setTransform). Guarded so a throwing host
          // setter never breaks restore; on a spec host the pop already
          // produced the same values, making the write-back idempotent.
          writeTrackedStateToHost(context, state);
          // M1276: same write-back for the host-owned style/text snapshot
          // (fillStyle/strokeStyle/font/textAlign/...). Object styles are
          // identity-restored; stackless string->string color changes stay
          // host-owned per the M1048 pin (documented gap, see header).
          restoreHostStyleState(context, snap.hostStyle);
        }
        return result;
      };
    }
    if (name === 'translate') {
      return (...args) => {
        const tx = safeNum(args[0]);
        const ty = safeNum(args[1]);
        if (Number.isFinite(tx) && Number.isFinite(ty)) {
          state.matrix = matrixMultiplyLocal(state.matrix, 1, 0, 0, 1, tx, ty);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'scale') {
      return (...args) => {
        const sx = safeNum(args[0]);
        const sy = safeNum(args[1]);
        if (Number.isFinite(sx) && Number.isFinite(sy)) {
          state.matrix = matrixMultiplyLocal(state.matrix, sx, 0, 0, sy, 0, 0);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'rotate') {
      return (...args) => {
        const a = safeNum(args[0]);
        if (Number.isFinite(a)) {
          const c = Math.cos(a);
          const sn = Math.sin(a);
          state.matrix = matrixMultiplyLocal(state.matrix, c, sn, -sn, c, 0, 0);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'transform') {
      return (...args) => {
        if (args.length >= 6) {
          const nums = matrix6FromArgs(args);
          if (nums) state.matrix = matrixMultiply(state.matrix, nums);
        }
        return callEnhanced(name, args);
      };
    }
    if (name === 'setLineDash') {
      return (...args) => {
        const list = coerceDashList(args[0]);
        if (!dashListValid(list)) return undefined;
        // P2-1: call the host BEFORE committing the tracked copy, and only
        // when the host actually has setLineDash. A missing/throwing host
        // leaves tracked state untouched so the two never desync.
        const hostFn = readStateProp(context, 'setLineDash');
        if (typeof hostFn !== 'function') return undefined;
        try {
          Reflect.apply(hostFn, context, [list.slice()]);
        } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
          return undefined;
        }
        state.dash = list.slice();
        return undefined;
      };
    }
    if (name === 'getLineDash') {
      return () => state.dash.slice();
    }
    if (name === 'fillText' || name === 'strokeText') {
      return (...args) => {
        // Forward the original args verbatim; a capable host condenses
        // maxWidth natively (no pre-scale shim is applied — see header).
        // Zero/negative/NaN maxWidth is a spec no-op: the call still
        // paints with the full string (host decides).
        return callEnhanced(name, args);
      };
    }
    if (name === 'drawImage') {
      const resolveOwners = (src) => ownersResolveSource(owners, src);
      return (...args) => {
        const normalized = normalizeDrawImageArgs(args, resolveOwners);
        if (normalized === null) return undefined;
        return callEnhanced(name, normalized);
      };
    }
    return null;
  }
  const wrapped = new Proxy(context, {
    get(target, prop) {
      if (prop === '__raw') return target;
      if (prop === '__unwrappedContext') return target;
      if (prop === '__isAirCanvasContextWrapper') return true;
      // Hot memo: bound method wrappers delegate through the CURRENT
      // `target[prop]` function on every call (see the closure below),
      // so a host method reassignment after the memo primes is still
      // honored — the closure is stable, the delegate is live. State-prop
      // names are never cached here, so the tracked-prop logic below is
      // unaffected. (M80 r3: pin live-delegate semantics with tests.)
      if (state.enhance) {
        const cachedEnhanced = enhancedBound.get(prop);
        if (cachedEnhanced !== undefined) return cachedEnhanced;
        // M24 r2 P2-1: enhance mode must also shortcut generic (non-intercepted)
        // paint methods. Tracked state-prop names are never in bound, so this
        // lookup cannot shadow the tracked-prop logic below; but a name that
        // enhancedMethod() now intercepts (shared-context upgrade after a plain
        // closure was minted) must route through the enhanced path instead.
        if (!ENHANCED_INTERCEPTED_METHODS.has(name0(prop))) {
          const cachedPlain = bound.get(prop);
          if (cachedPlain !== undefined) return cachedPlain;
        }
      } else {
        const cachedBound = bound.get(prop);
        if (cachedBound !== undefined) return cachedBound;
      }
      // P2-4: consult state.enhance live so an upgraded share (enhanced
      // owner registering second) routes through enhanced behavior.
      if (state.enhance && NUMERIC_STATE_PROPS.has(prop)) {
        const cur = readStateProp(target, prop);
        if (prop === 'globalAlpha') return state.alpha;
        if (prop === 'lineDashOffset') return state.dashOffset;
        if (typeof cur === 'number' && Number.isFinite(cur)) return cur;
        if (cur === undefined) return prop === 'lineWidth' ? state.lineWidth : state[prop];
        return cur;
      }
      if (state.enhance && prop === 'globalCompositeOperation') {
        const cur = readStateProp(target, prop);
        return typeof cur === 'string' && VALID_COMPOSITE_OPS.has(cur) ? cur : state.composite;
      }
      // M980: tracked shadowColor answers verbatim (alpha untouched); the
      // host value wins whenever it reads back as a string, so a host
      // that normalized the write still reports its own form — including
      // CSS color forms (hsl()/lab()/color()) forwarded verbatim to the
      // host. Non-string host reads fall back to tracked.
      if (state.enhance && prop === 'shadowColor') {
        const cur = readStateProp(target, prop);
        return typeof cur === 'string' ? cur : state.shadowColor;
      }
      // M1016: imageSmoothingEnabled is a boolean state prop (spec default
      // true). The host value wins whenever it reads back as a boolean
      // (hosts that normalize the write keep their form); otherwise the
      // tracked value answers. Writes are tracked + forwarded below.
      if (state.enhance && prop === 'imageSmoothingEnabled') {
        const cur = readStateProp(target, prop);
        return typeof cur === 'boolean' ? cur : state.smoothing;
      }
      const value = readStateProp(target, prop);
      if (typeof value !== 'function') return value;
      if (state.enhance) {
        const intercepted = enhancedMethod(name0(prop));
        if (intercepted) {
          enhancedBound.set(prop, intercepted);
          return intercepted;
        }
      }
      if (!bound.has(prop)) {
        const name = String(prop);
        const paint = !NON_PAINTING_CONTEXT_METHODS.has(name);
        bound.set(prop, (...args) => {
          if (SOURCE_FIRST_METHODS.has(name) && args.length > 0) {
            // Each owner resolver fully unwraps (VElement/__raw/canvasRef
            // chains) or returns the source unchanged when it does not know
            // it. The first resolver that changes the value wins; a resolver
            // that throws propagates to the caller unchanged.
            let resolved = args[0];
            for (const owner of owners) {
              if (typeof owner.resolveDrawSource !== 'function') continue;
              const next = owner.resolveDrawSource(resolved);
              if (next !== resolved) {
                resolved = next;
                break;
              }
            }
            args[0] = resolved;
          }
          // M1016: the plain path shares the enhanced path's drawImage
          // normalization (sign flips + proportional source clipping) so
          // plain and enhanced wrappers agree arg-for-arg; a broken or
          // fully-outside source rect is dropped here without a host call.
          // round-1 P1-2: the source was resolved ONCE above (length>0
          // guard) and args[0] already holds that exact value — measure
          // and forward IT, never re-resolve. A second resolveDrawSourceForBackend
          // pass could mint a host canvas and measure a different object
          // than the one forwarded. 0-arg drawImage skips resolution
          // entirely (a real host throws; the fake host records it).
          let callArgs = args;
          if (name === 'drawImage' && args.length === 9) {
            const normalized = normalizeDrawImageArgs(args, null);
            if (normalized === null) return undefined;
            callArgs = normalized;
          }
          // M560: draw color preflight + dirty fault computation run BEFORE
          // the host paint so kernel faults/unbound adapters throw
          // ValueCoreAdapterError with zero new host draw calls.
          let fault;
          if (paint) {
            try {
              fault = noteCallForDirty(name, callArgs);
            } catch (error) {
              if (error instanceof ValueCoreAdapterError) throw error;
              fault = FULL_DIRTY;
            }
          }
          const result = Reflect.apply(target[prop], target, callArgs);
          // Bump dirty only after the host call succeeds: a throwing paint or a
          // throwing source resolver must not advance the version (M694).
          if (paint) {
            for (const owner of owners) owner.onMutate(fault === undefined ? FULL_DIRTY : fault);
          } else {
            try {
              noteCallForDirty(name, callArgs);
            } catch (error) {
              if (error instanceof ValueCoreAdapterError) throw error;
            }
          }
          return result;
        });
      }
      return bound.get(prop);
    },
    set(target, prop, value) {
      if (state.enhance && NUMERIC_STATE_PROPS.has(prop)) {
        const n = safeNum(value);
        if (!Number.isFinite(n)) return true;
        if (prop === 'globalAlpha') {
          if (n < 0 || n > 1) return true;
          state.alpha = n;
        } else if (prop === 'lineWidth') {
          if (n < 0) return true;
          state.lineWidth = n;
        } else if (prop === 'shadowBlur') {
          if (n < 0) return true;
          state.shadowBlur = n;
        } else if (prop === 'shadowOffsetX') {
          state.shadowOffsetX = n;
        } else if (prop === 'shadowOffsetY') {
          state.shadowOffsetY = n;
        } else if (prop === 'lineDashOffset') {
          state.dashOffset = n;
        }
        try { target[prop] = n; } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
        }
        return true;
      }
      if (state.enhance && prop === 'globalCompositeOperation') {
        if (typeof value !== 'string' || !VALID_COMPOSITE_OPS.has(value)) return true;
        state.composite = value;
        try { target[prop] = value; } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
        }
        return true;
      }
      // M980: shadowColor is a string state prop. Any non-empty string
      // forwards VERBATIM so the rgba alpha reaches the host exactly as
      // written (never forced to 1, never premultiplied twice — the host
      // composites source-over with it), and the host parser owns CSS
      // color validity: CSS color strings must never be gated on
      // parseShadowColorAlpha's parse verdict or dropped here, or their
      // glow silently vanishes. Only non-string writes
      // and '' are ignored per CSSOM, leaving the previous color
      // untouched; accepted writes are tracked verbatim for readback and
      // restore write-back (never thrown, hostile objects included).
      if (state.enhance && prop === 'shadowColor') {
        if (typeof value !== 'string' || value === '') return true;
        state.shadowColor = value;
        try { target[prop] = value; } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
        }
        return true;
      }
      // M1016: imageSmoothingEnabled writes are Boolean-coerced per
      // WebIDL boolean conversion (undefined → false), tracked, and
      // forwarded to the host verbatim so capable hosts keep the value.
      if (state.enhance && prop === 'imageSmoothingEnabled') {
        state.smoothing = Boolean(value);
        try { target[prop] = state.smoothing; } catch (error) {
          if (error instanceof ValueCoreAdapterError) throw error;
        }
        return true;
      }
      target[prop] = value;
      return true;
    },
  });
  WRAPPED_CONTEXTS.set(context, { wrapped, owners, state });
  RAW_CONTEXTS.set(wrapped, context);
  return wrapped;
}

function name0(prop) {
  return typeof prop === 'string' ? prop : String(prop);
}

function unregisterWrappedOwner(context, owner) {
  if (!isObjectLike(context) || !owner) return;
  const existing = WRAPPED_CONTEXTS.get(context);
  if (!existing) return;
  existing.owners.delete(owner);
}


// ---- M911 wrapped-context fidelity helpers (enhanceContext only) ----
// Pure number coercion mirroring WebIDL double conversion for the state
// props and method args below: Number(), with throwing valueOf/getters
// collapsing to NaN (callers then apply the spec ignore/zero rules).
function safeNum(value) {
  if (typeof value === 'number') return value;
  try {
    return Number(value);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return NaN;
  }
}

// Guarded property read + numeric coercion (P2-1): a throwing getter
// degrades to NaN so matrix-shaped inputs never throw through the wrapper.
function safePropNum(obj, key) {
  try {
    const v = obj[key];
    return typeof v === 'number' ? v : safeNum(v);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return NaN;
  }
}

// Guarded indexed read (P2-1): a throwing index getter degrades to NaN.
function safeIndexNum(input, index) {
  try {
    return safeNum(input[index]);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return NaN;
  }
}

// M80 round-3: scalar 6-component matrix reads shared by every
// setTransform/transform/dirty-matrix site. The previous
// `args.slice(0, 6).map(safeNum)` + `.every(Number.isFinite)` (and the
// `['a'..'f'].map(safePropNum)` object form) allocated two throwaway
// arrays per transform call; these read the six components directly and
// return one fresh array, or null when any component is non-finite
// (callers keep their exact ignore/fault-'full' handling).
function matrix6FromArgs(args) {
  const a = safeNum(args[0]);
  const b = safeNum(args[1]);
  const c = safeNum(args[2]);
  const d = safeNum(args[3]);
  const e = safeNum(args[4]);
  const f = safeNum(args[5]);
  return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)
    && Number.isFinite(d) && Number.isFinite(e) && Number.isFinite(f)
    ? [a, b, c, d, e, f]
    : null;
}

function matrix6FromObject(o) {
  const a = safePropNum(o, 'a');
  const b = safePropNum(o, 'b');
  const c = safePropNum(o, 'c');
  const d = safePropNum(o, 'd');
  const e = safePropNum(o, 'e');
  const f = safePropNum(o, 'f');
  return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)
    && Number.isFinite(d) && Number.isFinite(e) && Number.isFinite(f)
    ? [a, b, c, d, e, f]
    : null;
}

// Seed tracked enhanced state from the host context (P2-4 upgrade and
// first enhanced wrap). All reads guarded; invalid host values fall back
// to spec defaults. Matrix and dash cannot be read back from a plain host,
// so they start at identity/[] unless the host exposes a readable matrix.
function seedEnhancedStateFromHost(state, context) {
  const num = (prop, fallback) => {
    const v = safePropNum(context, prop);
    return Number.isFinite(v) ? v : fallback;
  };
  const alpha = num('globalAlpha', 1);
  state.alpha = alpha >= 0 && alpha <= 1 ? alpha : 1;
  const lw = num('lineWidth', 1);
  state.lineWidth = lw >= 0 ? lw : 1;
  const sb = num('shadowBlur', 0);
  state.shadowBlur = sb >= 0 ? sb : 0;
  state.shadowOffsetX = num('shadowOffsetX', 0);
  state.shadowOffsetY = num('shadowOffsetY', 0);
  // M980: seed the tracked shadowColor verbatim from the host (guarded
  // read; a non-string host value keeps the transparent default).
  const hostShadowColor = readStateProp(context, 'shadowColor');
  state.shadowColor = typeof hostShadowColor === 'string' ? hostShadowColor : 'rgba(0, 0, 0, 0)';
  // round-1 P2: seed the tracked smoothing like shadowColor, so an enhanced
  // wrap over a host preset to false snapshots false on save(); otherwise
  // restore() would write the default true back over the host's false.
  const hostSmoothing = readStateProp(context, 'imageSmoothingEnabled');
  if (typeof hostSmoothing === 'boolean') state.smoothing = hostSmoothing;
  state.dashOffset = num('lineDashOffset', 0);
  const comp = readStateProp(context, 'globalCompositeOperation');
  state.composite = typeof comp === 'string' && VALID_COMPOSITE_OPS.has(comp) ? comp : 'source-over';
  // Best-effort dash seed via host getLineDash (guarded; copy-isolated).
  try {
    const fn = readStateProp(context, 'getLineDash');
    if (typeof fn === 'function') {
      const list = fn.call(context);
      const coerced = coerceDashList(list);
      if (dashListValid(coerced)) state.dash = coerced.slice();
    }
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  // Best-effort matrix seed via host getTransform (guarded). Hosts without
  // getTransform (or returning non-matrix shapes) keep identity.
  try {
    const fn = readStateProp(context, 'getTransform');
    if (typeof fn === 'function') {
      const t = fn.call(context);
      if (t && typeof t === 'object') {
        const nums = matrix6FromObject(t);
        if (nums) state.matrix = nums;
      }
    }
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  state.stack.length = 0;
}

const VALID_COMPOSITE_OPS = new Set([
  'source-over', 'source-in', 'source-out', 'source-atop', 'destination-over',
  'destination-in', 'destination-out', 'destination-atop', 'lighter', 'copy',
  'xor', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge',
  'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue',
  'saturation', 'color', 'luminosity',
]);

// M24 r2: the exact handled set of enhancedMethod() below. The Proxy get hot
// memo consults it so a plain closure minted before a shared-context enhanced
// upgrade is never served for a name that must now route enhanced; every other
// method (all generic paint/path/gradient names) answers from the plain memo.
const ENHANCED_INTERCEPTED_METHODS = new Set([
  'measureText', 'getTransform', 'setTransform', 'resetTransform', 'save', 'restore',
  'translate', 'scale', 'rotate', 'transform', 'setLineDash', 'getLineDash',
  'fillText', 'strokeText', 'drawImage',
]);

const NUMERIC_STATE_PROPS = new Set([
  'globalAlpha', 'lineWidth', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'lineDashOffset',
]);

// M980: push the tracked shadow quad back to the host after restore
// (values forward verbatim; guarded so a throwing host setter is a no-op).
function writeShadowStateToHost(context, state) {
  try { context.shadowBlur = state.shadowBlur; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.shadowOffsetX = state.shadowOffsetX; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.shadowOffsetY = state.shadowOffsetY; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.shadowColor = state.shadowColor; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
}

// M1276: host-owned style/text state props snapshotted at save() and written
// back on restore() alongside the tracked state. Reads are guarded; absent
// (undefined/null) host values are skipped so a deficient host is never
// written garbage.
const RESTORED_HOST_STATE_PROPS = [
  'fillStyle',
  'strokeStyle',
  'font',
  'textAlign',
  'textBaseline',
  'lineCap',
  'lineJoin',
  'miterLimit',
  'direction',
  'filter',
];

function snapshotHostStyleState(context) {
  const snapshot = {};
  const props = RESTORED_HOST_STATE_PROPS;
  for (let i = 0; i < props.length; i += 1) {
    const prop = props[i];
    const value = readStateProp(context, prop);
    if (value !== undefined && value !== null) snapshot[prop] = value;
  }
  return snapshot;
}

const hasOwn = Object.prototype.hasOwnProperty;

function restoreHostStyleState(context, snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const props = RESTORED_HOST_STATE_PROPS;
  for (let i = 0; i < props.length; i += 1) {
    const prop = props[i];
    if (!hasOwn.call(snapshot, prop)) continue;
    const saved = snapshot[prop];
    if (saved === undefined || saved === null) continue;
    const current = readStateProp(context, prop);
    if (current === saved) continue;
    const isColorStyle = prop === 'fillStyle' || prop === 'strokeStyle';
    // GAP (documented follow-up): on a stackless host only, a CSS-string ->
    // CSS-string fill/stroke change is not written back (M1048 pin in
    // global-alpha-restore.test.mjs asserts the mutated string stays);
    // spec hosts already popped the string, so this branch never sees a
    // divergent pair there. Every other divergence below — gradient/pattern
    // objects, string<->object changes, and all non-color props — writes
    // back so no stale style outlives restore().
    if (isColorStyle && typeof saved === 'string' && typeof current === 'string') continue;
    try {
      context[prop] = saved;
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
    }
  }
}

// M1276: push the full tracked state back to the host after restore().
// A spec host's pop already produced the same values (idempotent writes);
// stackless / shared-wrapper hosts need every tracked property written back
// so later draws never see a stale alpha/lineWidth/composite/shadow/matrix/
// dash. Every write is guarded so a throwing host setter never breaks
// restore; tracked readbacks still answer.
function writeTrackedStateToHost(context, state) {
  writeShadowStateToHost(context, state);
  try { context.imageSmoothingEnabled = state.smoothing; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  // M1048: the host applies globalAlpha * colorAlpha once; the tracked value
  // was validated on write (finite, in [0, 1]) and the snapshot predates any
  // later invalid write, so exactly one validated value reaches the host.
  try { context.globalAlpha = state.alpha; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.lineWidth = state.lineWidth; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.globalCompositeOperation = state.composite; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  try { context.lineDashOffset = state.dashOffset; } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
  }
  const setLineDashFn = readStateProp(context, 'setLineDash');
  if (typeof setLineDashFn === 'function' && Array.isArray(state.dash)) {
    try { Reflect.apply(setLineDashFn, context, [state.dash.slice()]); } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
    }
  }
  const setTransformFn = readStateProp(context, 'setTransform');
  if (typeof setTransformFn === 'function' && Array.isArray(state.matrix) && state.matrix.length >= 6) {
    try {
      const mm = state.matrix;
      Reflect.apply(setTransformFn, context, [mm[0], mm[1], mm[2], mm[3], mm[4], mm[5]]);
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
    }
  }
}

function matrixMultiply(m1, m2) {
  const a1 = m1[0], b1 = m1[1], c1 = m1[2], d1 = m1[3], e1 = m1[4], f1 = m1[5];
  const a2 = m2[0], b2 = m2[1], c2 = m2[2], d2 = m2[3], e2 = m2[4], f2 = m2[5];
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function matrixMultiplyLocal(m1, a2, b2, c2, d2, e2, f2) {
  const a1 = m1[0], b1 = m1[1], c1 = m1[2], d1 = m1[3], e1 = m1[4], f1 = m1[5];
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function readStateProp(target, prop) {
  try {
    return target[prop];
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return undefined;
  }
}

// Parse a multiply() argument: DOMMatrix-like object ({a..f}) or 6 numbers.
// Returns a fresh [a,b,c,d,e,f] copy, or null when the shape is unusable.
function matrixArgToArray(arg) {
  if (arg && typeof arg === 'object') return matrix6FromObject(arg);
  return null;
}

function matrixArgsToArray(args) {
  if (args.length >= 6) return matrix6FromArgs(args);
  if (args.length === 1) return matrixArgToArray(args[0]);
  return null;
}

function invertMatrix2D(m) {
  const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5];
  const det = a * d - b * c;
  if (det === 0 || !Number.isFinite(det)) return [NaN, NaN, NaN, NaN, NaN, NaN];
  return [
    d / det,
    -b / det,
    -c / det,
    a / det,
    (c * f - d * e) / det,
    (b * e - a * f) / det,
  ];
}

// DOMMatrix-shaped plain-object readback with REAL 2D affine composition
// (P2-3). A fresh object per call: callers may mutate it freely without
// touching the tracked matrix (spec isolation). Methods follow DOMMatrix
// post-multiply semantics: this.multiply(other) === this * other (other
// applied first to points); translate/scale/rotate(X) === this * X.
// inverse() of a singular matrix yields NaN components (documented subset
// of the DOMMatrix convention; never throws).
function matrixToDOMMatrixLike(m) {
  const self = m.slice();
  return {
    a: self[0], b: self[1], c: self[2], d: self[3], e: self[4], f: self[5],
    m11: self[0], m12: self[1], m13: 0, m14: 0,
    m21: self[2], m22: self[3], m23: 0, m24: 0,
    m31: 0, m32: 0, m33: 1, m34: 0,
    m41: self[4], m42: self[5], m43: 0, m44: 1,
    is2D: true,
    isIdentity: isIdentityMatrix(self),
    inverse() { return matrixToDOMMatrixLike(invertMatrix2D(self)); },
    multiply(...args) {
      const other = matrixArgsToArray(args);
      if (!other) {
        // Invalid operand: DOMMatrix throws TypeError; the enhanced path
        // never throws, so return an unmodified copy.
        return matrixToDOMMatrixLike(self);
      }
      return matrixToDOMMatrixLike(matrixMultiply(self, other));
    },
    translate(...args) {
      const tx = args.length > 0 ? safeNum(args[0]) : NaN;
      const ty = args.length > 1 ? safeNum(args[1]) : 0;
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) return matrixToDOMMatrixLike(self);
      return matrixToDOMMatrixLike(matrixMultiplyLocal(self, 1, 0, 0, 1, tx, ty));
    },
    scale(...args) {
      const sx = args.length > 0 ? safeNum(args[0]) : NaN;
      const sy = args.length > 1 ? safeNum(args[1]) : sx;
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) return matrixToDOMMatrixLike(self);
      return matrixToDOMMatrixLike(matrixMultiplyLocal(self, sx, 0, 0, sy, 0, 0));
    },
    rotate(...args) {
      const deg = args.length > 0 ? safeNum(args[0]) : NaN;
      if (!Number.isFinite(deg)) return matrixToDOMMatrixLike(self);
      const rad = (deg * Math.PI) / 180;
      const c = Math.cos(rad);
      const sn = Math.sin(rad);
      return matrixToDOMMatrixLike(matrixMultiplyLocal(self, c, sn, -sn, c, 0, 0));
    },
    toString() {
      return `matrix(${self[0]}, ${self[1]}, ${self[2]}, ${self[3]}, ${self[4]}, ${self[5]})`;
    },
    toJSON() {
      return {
        a: self[0], b: self[1], c: self[2], d: self[3], e: self[4], f: self[5],
        m11: self[0], m12: self[1], m13: 0, m14: 0,
        m21: self[2], m22: self[3], m23: 0, m24: 0,
        m31: 0, m32: 0, m33: 1, m34: 0,
        m41: self[4], m42: self[5], m43: 0, m44: 1,
        is2D: true, isIdentity: isIdentityMatrix(self),
      };
    },
  };
}

let lastFontSizeString = null;
let lastFontSizePx = 10;

function parseFontSizePx(font) {
  if (typeof font !== 'string') return 10;
  if (font === lastFontSizeString) return lastFontSizePx;
  const m = /(\d+(?:\.\d+)?)px/.exec(font);
  let px = 10;
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) px = n;
  }
  lastFontSizeString = font;
  lastFontSizePx = px;
  return px;
}

// WebIDL sequence<unrestricted double> conversion for setLineDash:
// copy elements, negative or NaN throws IndexSizeError per spec; the
// wrapper collapses any throw to the documented form (no dash change).
function coerceDashList(input) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input)) {
    try {
      const len = input.length;
      if (typeof len !== 'number' || !Number.isFinite(len) || len < 0 || len > 100000) return null;
      const out = [];
      for (let i = 0; i < Math.floor(len); i += 1) out.push(safeIndexNum(input, i));
      return out;
    } catch {
      return null;
    }
  }
  const out = [];
  // P2-1: input.length / input[i] may be throwing getters (hostile array);
  // every read is guarded and degrades to NaN (then dashListValid rejects).
  let len = 0;
  try {
    len = input.length;
  } catch {
    return null;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return null;
  for (let i = 0; i < Math.floor(len); i += 1) out.push(safeIndexNum(input, i));
  return out;
}

function dashListValid(list) {
  if (list === null) return false;
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i];
    if (!Number.isFinite(v) || v < 0) return false;
  }
  return true;
}

// ---- M1016 drawImage normalization (shared by plain + enhanced) ----
// The HTML Canvas drawImage algorithm: the source rectangle is the
// quadrilateral through (sx,sy)/(sx+sw,sy+sh) (negative sw/sh flip it),
// the destination likewise (negative dw/dh flip it), the source rect is
// clipped to the image bounds with the destination clipped in the same
// proportion, image data is processed in the original direction, and a
// zero sw/sh draws nothing. Mock hosts (and wx-style hosts) only record
// arguments, so this backend forwards already-normalized POSITIVE rects:
// a 9-arg call becomes [src, cSx, cSy, cSw, cSh, cDx, cDy, cDw, cDh] with
// every size >= 0, and a source rect fully outside the image (or a broken
// source whose size cannot be read) returns null — the caller must NOT
// call the host, mirroring "nothing is drawn" for the host never seeing
// the bad rect. resolveSource maps the caller's source value to the exact
// value that will be forwarded (owner resolution, once); clipping is
// measured on that value's INTRINSIC size — naturalWidth/naturalHeight for
// images, videoWidth/videoHeight for videos, width/height for canvases /
// ImageBitmaps / OffscreenCanvases — so an <img width=300> sprite sheet
// with naturalWidth=100 clips against 100, not 300 (round-1 P1-1).
// (0 is the internal "drop" code in normalizeDrawImageArgs' contract.)
function ownersResolveSource(owners, src) {
  let resolved = src;
  for (const owner of owners) {
    if (typeof owner.resolveDrawSource !== 'function') continue;
    const next = owner.resolveDrawSource(resolved);
    if (next !== resolved) {
      resolved = next;
      break;
    }
  }
  return resolved;
}

// Per the HTML Standard the source bounds are the image's INTRINSIC size:
// natural*, then video*, then width/height per axis (round-1 P1-1). A finite
// read >= 0 wins outright (0 = unloaded/broken); only NaN falls through.
function readIntrinsicAxis(measured, naturalKey, videoKey, plainKey) {
  const nv = safePropNum(measured, naturalKey);
  if (Number.isFinite(nv) && nv >= 0) return nv;
  const vv = safePropNum(measured, videoKey);
  if (Number.isFinite(vv) && vv >= 0) return vv;
  return safePropNum(measured, plainKey);
}

function cleanNegativeZero(v) {
  return v === 0 ? 0 : v;
}

// Normalizes a drawImage call. Returns the arg array to forward (the
// original args when nothing applies — 3/5-arg forms, non-finite numbers,
// or a 9-arg rect already inside the image), a normalized 9-arg array with
// positive sizes, or null when the spec draws nothing: zero sw/sh,
// source fully outside the image, or a 9-arg source whose size is unreadable
// (broken image: draw nothing without throwing, never call the host).
// Scalar interval math avoids per-call axis/result objects and closures on
// the unchanged fast path.
function normalizeDrawImageArgs(args, resolveSource) {
  if (args.length !== 9) return args;
  const sx = safeNum(args[1]);
  const sy = safeNum(args[2]);
  const sw = safeNum(args[3]);
  const sh = safeNum(args[4]);
  const dx = safeNum(args[5]);
  const dy = safeNum(args[6]);
  const dw = safeNum(args[7]);
  const dh = safeNum(args[8]);
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sw) || !Number.isFinite(sh)
    || !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dw) || !Number.isFinite(dh)) return args;
  if (sw === 0 || sh === 0) return null;
  const measured = typeof resolveSource === 'function' ? resolveSource(args[0]) : args[0];
  const imgW = readIntrinsicAxis(measured, 'naturalWidth', 'videoWidth', 'width');
  const imgH = readIntrinsicAxis(measured, 'naturalHeight', 'videoHeight', 'height');
  if (!Number.isFinite(imgW) || !Number.isFinite(imgH) || imgW <= 0 || imgH <= 0) return null;

  const x0 = Math.min(sx, sx + sw);
  const x1 = Math.max(sx, sx + sw);
  const cx0 = Math.max(x0, 0);
  const cx1 = Math.min(x1, imgW);
  const cxSpanAbs = cx1 - cx0;

  const y0 = Math.min(sy, sy + sh);
  const y1 = Math.max(sy, sy + sh);
  const cy0 = Math.max(y0, 0);
  const cy1 = Math.min(y1, imgH);
  const cySpanAbs = cy1 - cy0;

  if (cxSpanAbs <= 0 || cySpanAbs <= 0) return null;
  const unchanged = cx0 === x0 && cx1 === x1 && cy0 === y0 && cy1 === y1
    && sw >= 0 && sh >= 0 && dw >= 0 && dh >= 0;
  if (unchanged) return args;

  const dxLeft = dw >= 0 ? dx : dx + dw;
  const dyTop = dh >= 0 ? dy : dy + dh;
  const dwAbs = Math.abs(dw);
  const dhAbs = Math.abs(dh);
  const swAbs = Math.abs(sw);
  const shAbs = Math.abs(sh);
  const fx0 = (cx0 - x0) / swAbs;
  const fxw = cxSpanAbs / swAbs;
  const fy0 = (cy0 - y0) / shAbs;
  const fyw = cySpanAbs / shAbs;
  const cdx = dxLeft + ((sw < 0) !== (dw < 0) ? 1 - fx0 - fxw : fx0) * dwAbs;
  const cdy = dyTop + ((sh < 0) !== (dh < 0) ? 1 - fy0 - fyw : fy0) * dhAbs;

  return [
    args[0],
    cleanNegativeZero(cx0), cleanNegativeZero(cy0), cleanNegativeZero(cxSpanAbs), cleanNegativeZero(cySpanAbs),
    cleanNegativeZero(cdx), cleanNegativeZero(cdy), cleanNegativeZero(fxw * dwAbs), cleanNegativeZero(fyw * dhAbs),
  ];
}

function readAttrRaw(element, name) {
  if (!element || typeof element !== 'object') return undefined;
  if (typeof element.getAttribute === 'function') {
    const v = element.getAttribute(name);
    if (v !== null && v !== undefined) return v;
  }
  if (element.attributes) {
    const attrs = element.attributes;
    if (typeof attrs.get === 'function') {
      const v = attrs.get(name);
      if (v !== undefined) return v;
    } else if (typeof attrs === 'object' && attrs[name] !== undefined) {
      return attrs[name];
    }
  }
  if (element.attrs && typeof element.attrs === 'object' && element.attrs[name] !== undefined) {
    return element.attrs[name];
  }
  return undefined;
}

const DIMENSION_CACHE = new WeakMap();

function parseDimensionRaw(attrRaw, propRaw, fallback) {
  // Attribute is the primary source of truth when it carries a leading digit
  // run (mirrors the air-vnode unsigned-long reflection in nodes.mjs:
  // leading whitespace skipped, digit run parsed, trailing junk ignored, so
  // "42px" reads 42 and "1e3" reads 1 rather than Number()'s 1000). Explicit
  // "0" still parses to 0 and clamps to a 1px backing downstream.
  if (attrRaw !== undefined && attrRaw !== null && attrRaw !== '') {
    // Safe non-negative integer attrs stringify to exact decimal digits, so
    // the regex parse is equivalent to reading the number directly.
    if (typeof attrRaw === 'number' && Number.isInteger(attrRaw) && attrRaw >= 0
      && attrRaw <= Number.MAX_SAFE_INTEGER) {
      return attrRaw;
    }
    const m = /^\s*(\d+)/.exec(String(attrRaw));
    if (m) {
      const attrNum = Number(m[1]);
      if (Number.isFinite(attrNum) && attrNum >= 0) return Math.floor(attrNum);
    }
  }
  if (propRaw !== undefined && propRaw !== null && propRaw !== '') {
    const propNum = Number(propRaw);
    if (Number.isFinite(propNum) && propNum >= 0) return Math.floor(propNum);
  }
  return fallback;
}

function readDimension(element, prop) {
  let attrRaw;
  let propRaw;
  try {
    attrRaw = readAttrRaw(element, prop);
  } catch {
    attrRaw = undefined;
  }
  try {
    propRaw = element ? element[prop] : undefined;
  } catch {
    propRaw = undefined;
  }

  const fallback = prop === 'width' ? CANVAS_DEFAULT_WIDTH : CANVAS_DEFAULT_HEIGHT;
  // The presenter polls getDirtyVersion every frame, which re-reads the raw
  // attribute/property pair for an unchanged canvas. Primitive raws are
  // immutable, so identical raws always parse to the same dimension: memoize
  // per element and skip the String()/regex parse on the poll hot path.
  const memoizable = isObjectLike(element)
    && (attrRaw === undefined || typeof attrRaw === 'string' || typeof attrRaw === 'number')
    && (propRaw === undefined || typeof propRaw === 'string' || typeof propRaw === 'number');
  let memo = memoizable ? DIMENSION_CACHE.get(element) : null;
  if (memo) {
    const slot = memo[prop];
    if (slot && slot.attrRaw === attrRaw && slot.propRaw === propRaw) return slot.value;
  }
  const value = parseDimensionRaw(attrRaw, propRaw, fallback);
  if (memoizable) {
    if (!memo) {
      memo = Object.create(null);
      DIMENSION_CACHE.set(element, memo);
    }
    const slot = memo[prop];
    if (slot) {
      slot.attrRaw = attrRaw;
      slot.propRaw = propRaw;
      slot.value = value;
    } else {
      memo[prop] = { attrRaw, propRaw, value };
    }
  }
  return value;
}

function readBackingDimension(canvas, prop) {
  const raw = canvas[prop];
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : -1;
}

function looksLikeCanvasElement(value) {
  if (!isObjectLike(value)) return false;
  if (typeof value.tagName === 'string' && CANVAS_TAGS.has(value.tagName.toLowerCase())) return true;
  if (typeof value.localName === 'string' && CANVAS_TAGS.has(value.localName.toLowerCase())) return true;
  if (typeof value.nodeName === 'string' && CANVAS_TAGS.has(value.nodeName.toLowerCase())) return true;
  return false;
}

function isHostCanvasLike(value) {
  return isObjectLike(value) && typeof value.getContext === 'function';
}

// Air-vnode VElement detection for the adoption branch only. Real host canvases
// must NOT match: a browser HTMLCanvasElement carries ownerDocument +
// getAttribute but its document has no `_canvasBackend` slot, and a WeChat-style
// host canvas has neither ownerDocument nor getAttribute. A VElement always has
// an `_attrs` Map (createVirtualCanvasElement mimics the same shape) and, once
// attached to a VirtualDocument, an ownerDocument holding `_canvasBackend`.
function isAirVnodeElementLike(value) {
  if (!isObjectLike(value)) return false;
  if (value.__airHostCanvas === true) return false;
  if (value._attrs && typeof value._attrs.get === 'function') return true;
  if (value.attributes && typeof value.attributes.get === 'function') return true;
  let doc = null;
  try {
    doc = value.ownerDocument;
  } catch {
    return false;
  }
  return !!doc && typeof doc === 'object' && '_canvasBackend' in doc;
}

function isVirtualElementLike(value) {
  if (!isObjectLike(value)) return false;
  if (value.__airHostCanvas === true || value.__isFakeHostCanvas === true) return false;
  if (value._attrs && typeof value._attrs.get === 'function') return true;
  if (value.attributes && typeof value.attributes.get === 'function') return true;
  if (value.ownerDocument && typeof value.getAttribute === 'function') return true;
  if (typeof value.getAttribute === 'function' && typeof value.setAttribute === 'function') {
    const fnSrc = typeof value.getContext === 'function' ? INTRINSIC_FUNCTION_TO_STRING.call(value.getContext) : '';
    if (fnSrc.includes('[native code]')) return false;
    return true;
  }
  return looksLikeCanvasElement(value) && typeof value.getAttribute !== 'function';
}

function readAttrsMapLike(element) {
  if (!element || typeof element !== 'object') return null;
  if (element._attrs && typeof element._attrs === 'object') return element._attrs;
  if (element.attributes && typeof element.attributes.get === 'function') return element.attributes;
  if (element.attributes && typeof element.attributes === 'object') return element.attributes;
  return null;
}

function makeDocumentCanvasFactory(doc) {
  return (w, h) => {
    const c = doc.createElement('canvas');
    if (c && typeof c === 'object') {
      c.width = w;
      c.height = h;
    }
    return c;
  };
}

function makeCtorFactory(Ctor) {
  return (w, h) => new Ctor(w, h);
}

function resolveFactoryFromEnv(env, opts = {}) {
  const e = env && typeof env === 'object' ? env : null;
  if (typeof opts.createHostCanvas === 'function') {
    return opts.createHostCanvas;
  }
  if (e && typeof e.createHostCanvas === 'function') {
    return (w, h, el) => e.createHostCanvas(w, h, el);
  }

  // Real-canvas factories (synchronous toDataURL): the options and env forms of
  // the same factory kind share one priority tier (options first), followed by
  // env.createCanvas and finally a document-like createElement (env first).
  const realFactory =
    (typeof opts.createRealCanvas === 'function' ? (w, h, el) => opts.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createRealCanvas === 'function' ? (w, h, el) => e.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createCanvas === 'function' ? (w, h, el) => e.createCanvas(w, h, el) : null);
  const doc = (e ? (e.realDocument || e.document || e.documentRef) : null) || opts.documentRef;
  const documentFactory = doc && typeof doc.createElement === 'function'
    ? makeDocumentCanvasFactory(doc)
    : null;

  // Offscreen factories: options and env forms share one tier (options first).
  const OffscreenCtor = (opts.offscreenCanvasCtor && typeof opts.offscreenCanvasCtor === 'function'
      ? opts.offscreenCanvasCtor
      : null)
    || (e ? e.OffscreenCanvas : null)
    || (e && e.globalThis && typeof e.globalThis.OffscreenCanvas === 'function' ? e.globalThis.OffscreenCanvas : null);
  const offscreenFactory =
    (typeof opts.offscreenCanvasCtor === 'function' ? makeCtorFactory(opts.offscreenCanvasCtor) : null)
    || (e && typeof e.offscreenCanvasFactory === 'function' ? (w, h) => e.offscreenCanvasFactory(w, h) : null)
    || (typeof OffscreenCtor === 'function' ? makeCtorFactory(OffscreenCtor) : null);

  const host = e ? (e.host || e.platform || e.wx) : null;
  const hostCanvasFactory = host && typeof host.createCanvas === 'function'
    ? (w, h, el) => host.createCanvas(w, h, el)
    : null;
  const hostOffscreenFactory = host && typeof host === 'object' && host !== null
    && typeof host.createOffscreenCanvas === 'function'
    ? (w, h) => host.createOffscreenCanvas({ type: '2d', width: w, height: h })
    : null;

  if (opts.preferOffscreen === true) {
    // Legacy ordering: Offscreen first when one exists, but preferring it must
    // never disable the other factories — with only a real-canvas factory
    // available, that factory is still used instead of FACTORY_MISSING.
    return offscreenFactory || realFactory || documentFactory || hostCanvasFactory || hostOffscreenFactory;
  }
  return realFactory || documentFactory || offscreenFactory || hostCanvasFactory || hostOffscreenFactory;
}

// Resolve a factory that can mint a real canvas element (synchronous toDataURL) from
// the injected options/env, or null when the host only offers OffscreenCanvas-shaped
// factories. Used as the toDataURL encode fallback when the drawing backing itself
// has no synchronous encoder.
function resolveRealCanvasFactory(opts, env) {
  if (typeof opts.createRealCanvas === 'function') {
    return (w, h, el) => opts.createRealCanvas(w, h, el);
  }
  if (env && typeof env.createRealCanvas === 'function') {
    return (w, h, el) => env.createRealCanvas(w, h, el);
  }
  const doc = (env && (env.realDocument || env.document || env.documentRef))
    || (opts.documentRef && typeof opts.documentRef.createElement === 'function' ? opts.documentRef : null);
  if (doc && typeof doc.createElement === 'function') {
    return makeDocumentCanvasFactory(doc);
  }
  if (env && typeof env.createCanvas === 'function') {
    return (w, h, el) => env.createCanvas(w, h, el);
  }
  return null;
}

function isContextLostGl(gl) {
  try {
    return !!gl && typeof gl.isContextLost === 'function' && gl.isContextLost() === true;
  } catch {
    return false;
  }
}

function resolveWebGL2Getter(options) {
  if (typeof options.getWebGL2 === 'function') return options.getWebGL2;
  if (typeof options.getWebGL2Context === 'function') return options.getWebGL2Context;
  const host = options.host || options.platform || options.env?.host || options.env?.platform;
  if (host && typeof host.getWebGL2Context === 'function') {
    return () => host.getWebGL2Context();
  }
  if (options.gl && isObjectLike(options.gl)) {
    return () => options.gl;
  }
  return null;
}

function elementLabel(element) {
  if (!element || typeof element !== 'object') return String(element);
  if (typeof element.id === 'string' && element.id) return `#${element.id}`;
  if (typeof element.tagName === 'string') return element.tagName;
  if (typeof element.nodeName === 'string') return element.nodeName;
  return 'object';
}

export function createCanvasBackend(options = {}) {
  const opts = options === undefined ? {} : options;
  if (!isObjectLike(opts)) {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasBackend: options must be an object', { received: typeof options });
  }

  const env = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const injectedFactory = resolveFactoryFromEnv(env, opts);
  const realCanvasFactory = resolveRealCanvasFactory(opts, env);

  const getWebGL2 = resolveWebGL2Getter(opts);
  const adoptHostCanvasElement = opts.adoptHostCanvasElement === true;
  const maxCanvasSize = opts.maxCanvasSize === undefined || opts.maxCanvasSize === null
    ? null
    : Number(opts.maxCanvasSize);
  if (maxCanvasSize !== null && (!Number.isFinite(maxCanvasSize) || maxCanvasSize <= 0)) {
    throw createCanvasHostError(
      RangeError,
      CODES.INVALID_OPTIONS,
      `createCanvasBackend: options.maxCanvasSize must be a positive finite number, got ${String(opts.maxCanvasSize)}`,
      { received: typeof opts.maxCanvasSize },
    );
  }
  const wrapContexts = opts.wrapContexts !== false;
  const enhanceContext = opts.enhanceContext === true;
  const defaultContextAttributes = isObjectLike(opts.contextAttributes) ? { ...opts.contextAttributes } : {};
  const strictErrors = opts.strictErrors === true;
  // M1192: texture-source unwrap installer injected by the boot layer (DI;
  // air-canvas-host must not import air-web-boot). Optional; absent = no-op.
  const glSourceUnwrapInstaller = typeof opts.installGlSourceUnwrap === 'function'
    ? opts.installGlSourceUnwrap
    : (typeof opts.unwrapTextureSourceInstaller === 'function'
      ? opts.unwrapTextureSourceInstaller
      : (env && typeof env.installGlSourceUnwrap === 'function'
        ? env.installGlSourceUnwrap
        : (opts.host && typeof opts.host.installGlSourceUnwrap === 'function'
          ? opts.host.installGlSourceUnwrap
          : (opts.platform && typeof opts.platform.installGlSourceUnwrap === 'function'
            ? opts.platform.installGlSourceUnwrap
            : null))));

  const records = new WeakMap();
  const allRecords = new Set();

  let getContextCalls = 0;
  let contextCacheHits = 0;
  let contextsCreated = 0;
  let hostCanvasesCreated = 0;
  let sizeSyncs = 0;
  let resizeClears = 0;
  let zeroClampedSyncs = 0;
  let webgl2Requests = 0;
  let webgl2Passthroughs = 0;
  let webgl2Recoveries = 0;
  let toDataURLCalls = 0;
  let toDataURLFallbackEncodes = 0;
  let unsupportedKindRequests = 0;
  let enhancedMeasureTextCalls = 0;
  let errors = 0;
  let disposed = false;
  let glSourceUnwrapInstallAttempts = 0;
  let glSourceUnwrapInstallErrors = 0;
  let glSourceUnwrapInstalledContexts = 0;

  function assertUsable(operation) {
    if (disposed) {
      throw createCanvasHostError(Error, CODES.DISPOSED, `createCanvasBackend.${operation}: backend has been disposed`);
    }
  }

  function getOrCreateRecord(element, operation) {
    if (!isObjectLike(element)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.${operation}: canvas element must be an object, got ${elementLabel(element)}`, { elementType: typeof element });
    }
    let rec = records.get(element);
    if (!rec) {
      rec = {
        element,
        hostCanvas: null,
        context2d: null,
        rawContext2d: null,
        context2dAttrs: null,
        webgl2Context: null,
        webgl2Attempted: false,
        dirtyVersion: 0,
        width: 0,
        height: 0,
        sizeInitialized: false,
        directHostCanvas: false,
        encodeCanvas: null,
        wrapperOwner: null,
        // M943 dirty sub-rect state: FULL_DIRTY until the first successful
        // consume proves a sub-rect upload; null = clean.
        dirtyRect: FULL_DIRTY,
        dirtyFull: true,
        lastExternalVersion: undefined,
      };
      // One registration object per record for the shared-wrapper owner set
      // (M645); release()/dispose() unregister exactly this object.
      rec.wrapperOwner = {
        onMutate: (fault) => markRecordDirty(rec, fault),
        resolveDrawSource: (src) => resolveDrawSourceForBackend(src),
        enhance: enhanceContext,
        onMeasureText: () => { enhancedMeasureTextCalls += 1; },
      };
      records.set(element, rec);
      allRecords.add(rec);
    }
    return rec;
  }

  function markRecordDirty(rec, fault) {
    rec.dirtyVersion += 1;
    faultRecordRect(rec, fault);
  }

  // M943: fold one painting call's fault into the record's cumulative box.
  // `undefined` (custom onMutate without a fault) faults 'full' — never stale.
  function faultRecordRect(rec, fault) {
    if (fault === undefined || fault === FULL_DIRTY) {
      rec.dirtyRect = FULL_DIRTY;
      rec.dirtyFull = true;
      return;
    }
    if (fault === null) return;
    // A 'full' accumulation is sticky until a reset/upload: a later small
    // rect must not shrink it back to a sub-rect.
    if (rec.dirtyRect === FULL_DIRTY || rec.dirtyFull === true) return;
    const cw = Number(rec.width);
    const ch = Number(rec.height);
    if (!(cw > 0) || !(ch > 0) || !Number.isFinite(cw) || !Number.isFinite(ch)) {
      rec.dirtyRect = FULL_DIRTY;
      rec.dirtyFull = true;
      return;
    }
    // M80 round-3: fold the fault into the accumulator scalarly (no
    // detached clipped rect per paint). Semantics: an out-of-canvas
    // fault is a no-op; a null accumulator adopts the clipped rect (or
    // stays null); a > 50% box faults 'full'.
    const folded = foldClippedRect(rec.dirtyRect, fault, cw, ch);
    if (folded === 'empty') return;
    if (folded === 'full') {
      rec.dirtyRect = FULL_DIRTY;
      rec.dirtyFull = true;
      return;
    }
    rec.dirtyRect = folded;
    rec.dirtyFull = false;
  }

  function peekRecordDirtyRect(rec) {
    try {
      // Unwrapped recording is impossible: never claim a sub-rect (M943).
      if (wrapContexts === false || !rec.context2d) return 'full';
      if (rec.dirtyRect === FULL_DIRTY || rec.dirtyFull === true) return 'full';
      if (rec.dirtyRect === null || rec.dirtyRect === undefined) return null;
      const clipped = clipRectToCanvas(rec.dirtyRect, rec.width, rec.height);
      if (clipped === null) return null;
      if (rec.width > 0 && rec.height > 0 && clipped.width * clipped.height > 0.5 * rec.width * rec.height) return 'full';
      return clipped;
    } catch {
      return 'full';
    }
  }

  function resetRecordDirtyRect(rec) {
    rec.dirtyRect = null;
    rec.dirtyFull = false;
  }

  function assertSizeWithinCap(width, height, operation) {
    if (maxCanvasSize === null) return;
    if (width > maxCanvasSize || height > maxCanvasSize) {
      errors += 1;
      throw createCanvasHostError(
        RangeError,
        CODES.SIZE_EXCEEDED,
        `createCanvasBackend.${operation}: requested canvas size ${Math.floor(width)}x${Math.floor(height)} exceeds maxCanvasSize ${Math.floor(maxCanvasSize)}`,
        { operation, width: Math.floor(width), height: Math.floor(height), maxSize: Math.floor(maxCanvasSize) },
      );
    }
  }

  function ensureHostCanvas(rec, width, height, operation) {
    if (rec.hostCanvas) {
      syncHostCanvasSize(rec, width, height, operation);
      return rec.hostCanvas;
    }
    assertSizeWithinCap(width, height, operation);
    if (adoptHostCanvasElement && isHostCanvasLike(rec.element) && !isAirVnodeElementLike(rec.element)) {
      rec.hostCanvas = rec.element;
      rec.directHostCanvas = true;
      hostCanvasesCreated += 1;
      try {
        Object.defineProperty(rec.hostCanvas, '__airHostCanvas', { value: true, configurable: true, enumerable: false });
      } catch {
        rec.hostCanvas.__airHostCanvas = true;
      }
      syncHostCanvasSize(rec, width, height, operation);
      return rec.hostCanvas;
    }
    if (typeof injectedFactory !== 'function') {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_MISSING,
        `createCanvasBackend.${operation}: no host canvas factory available; pass createHostCanvas(width, height, element) or an env with createCanvas / OffscreenCanvas / document.createElement`,
        { operation, kind: '2d', width, height },
      );
    }

    let hostCanvas = null;
    try {
      hostCanvas = injectedFactory(width, height, rec.element);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas(${width}, ${height}) threw: ${err && err.message ? err.message : String(err)}`,
        { operation, width, height },
        err,
      );
    }

    if (!isHostCanvasLike(hostCanvas)) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas returned an invalid host canvas (expected object with getContext)`,
        { operation, width, height, received: hostCanvas === null ? 'null' : typeof hostCanvas },
      );
    }

    rec.hostCanvas = hostCanvas;
    rec.directHostCanvas = hostCanvas === rec.element;
    if (hostCanvas !== rec.element) {
      records.set(hostCanvas, rec);
    }
    hostCanvasesCreated += 1;
    try {
      Object.defineProperty(hostCanvas, '__airHostCanvas', { value: true, configurable: true, enumerable: false });
    } catch {
      hostCanvas.__airHostCanvas = true;
    }
    syncHostCanvasSize(rec, width, height, operation);
    return hostCanvas;
  }

  function syncHostCanvasSize(rec, width, height, operation) {
    assertSizeWithinCap(width, height, operation);
    const hostCanvas = rec.hostCanvas;
    const targetW = Math.max(1, Math.round(width));
    const targetH = Math.max(1, Math.round(height));
    if ((targetW !== width || targetH !== height) && (width <= 0 || height <= 0)) {
      zeroClampedSyncs += 1;
    }
    const curW = readBackingDimension(hostCanvas, 'width');
    const curH = readBackingDimension(hostCanvas, 'height');
    const trackedChanged = rec.sizeInitialized && (rec.width !== targetW || rec.height !== targetH);
    const sizeChanged = curW !== targetW || curH !== targetH || !rec.sizeInitialized || trackedChanged;
    // An adopted host canvas (hostCanvas === element) already resized/cleared itself
    // when the element was mutated, so count the tracked change as a resize clear
    // even when no backing write is needed below.
    const hostResizedItself = trackedChanged && curW === targetW && curH === targetH;

    if (hostResizedItself) {
      sizeSyncs += 1;
      resizeClears += 1;
    }

    if (curW !== targetW || curH !== targetH) {
      try {
        if (curW !== targetW) hostCanvas.width = targetW;
        if (curH !== targetH) hostCanvas.height = targetH;
      } catch (err) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.SIZE_SYNC_FAILED,
          `createCanvasBackend.${operation}: failed to sync host canvas size to ${targetW}x${targetH}: ${err && err.message ? err.message : String(err)}`,
          { operation, width: targetW, height: targetH },
          err,
        );
      }
      sizeSyncs += 1;
      if (rec.sizeInitialized) resizeClears += 1;
    }

    if (sizeChanged) {
      markRecordDirty(rec, FULL_DIRTY);
      rec.width = targetW;
      rec.height = targetH;
      rec.sizeInitialized = true;
      // M943: a resize always forces the next upload full.
      rec.dirtyRect = FULL_DIRTY;
      rec.dirtyFull = true;
    }
  }

  function resolveDrawSourceForBackend(source) {
    if (!isObjectLike(source)) return source;
    if (source.__airHostCanvas === true) return source;
    const direct = unwrapSource(source);
    if (direct !== source) return resolveDrawSourceForBackend(direct);
    if (source._source && source._source !== source) return resolveDrawSourceForBackend(source._source);
    const attrsMap = readAttrsMapLike(source);
    if (attrsMap && typeof attrsMap.get === 'function' && attrsMap.get('canvasRef')) {
      return resolveDrawSourceForBackend(attrsMap.get('canvasRef'));
    }
    if (source.attrs && source.attrs.canvasRef) return resolveDrawSourceForBackend(source.attrs.canvasRef);

    const rec = records.get(source);
    if (rec) {
      if (rec.webgl2Context && !rec.context2d) {
        return rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas) ? rec.webgl2Context.canvas : source;
      }
      // A live record whose backing was never minted (e.g. this resolver is
      // consulted through a shared wrapper before the owning backend created
      // its context): return the existing host canvas without minting, so
      // the next owner in the chain can resolve instead. Only records this
      // backend actually holds a context for are resolved here.
      if (rec.context2d) {
        const host = ensureHostCanvas(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'drawSource');
        return host || source;
      }
      return source;
    }

    if (isHostCanvasLike(source) && !isVirtualElementLike(source)) return source;
    if (looksLikeCanvasElement(source) || isVirtualElementLike(source)) {
      const host = getOrCreateHostCanvas(source);
      if (host) return host;
    }
    return source;
  }

  function mergeContextAttrs(attrs) {
    if (!isObjectLike(attrs)) return { ...defaultContextAttributes };
    return { ...defaultContextAttributes, ...attrs };
  }

  function getContext2D(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    if (rec.webgl2Context) {
      return null;
    }
    const width = readDimension(element, 'width');
    const height = readDimension(element, 'height');
    const hostCanvas = ensureHostCanvas(rec, width, height, 'getContext');

    if (rec.context2d) {
      return rec.context2d;
    }

    const contextAttrs = mergeContextAttrs(attrs);
    let ctx = null;
    try {
      ctx = hostCanvas.getContext('2d', contextAttrs);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        `createCanvasBackend.getContext: host canvas getContext('2d') threw: ${err && err.message ? err.message : String(err)}`,
        { kind: '2d', element: elementLabel(element) },
        err,
      );
    }
    if (!ctx) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        'createCanvasBackend.getContext: host canvas returned null for 2d context',
        { kind: '2d', element: elementLabel(element) },
      );
    }

    rec.rawContext2d = ctx;
    rec.context2dAttrs = contextAttrs;
    rec.context2d = wrapContexts
      ? registerWrappedOwner(ctx, rec.wrapperOwner)
      : ctx;
    contextsCreated += 1;
    markRecordDirty(rec);
    return rec.context2d;
  }

  function installGlSourceUnwrapOnContext(gl) {
    if (!glSourceUnwrapInstaller || !gl || !isObjectLike(gl)) return;
    glSourceUnwrapInstallAttempts += 1;
    try {
      const result = glSourceUnwrapInstaller(gl, api);
      if (result && result.installed === true) glSourceUnwrapInstalledContexts += 1;
    } catch {
      glSourceUnwrapInstallErrors += 1;
    }
  }

  // Unified WebGL2 routing (blueprint §4.1): every getContext('webgl2') — detached or
  // connected, main or probe — binds the single shared main context. No second context is
  // minted here; isolated context creation and the offscreen texture copy bridge are retired.
  function getContextWebGL2(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    webgl2Requests += 1;
    if (rec.context2d) {
      return null;
    }
    // M988 recovery: a cached context that reports lost is dropped so this call re-acquires
    // cleanly instead of handing a dead context to the game.
    if (rec.webgl2Context && isContextLostGl(rec.webgl2Context)) {
      rec.webgl2Context = null;
      rec.webgl2Attempted = false;
      webgl2Recoveries += 1;
      if (rec.hostCanvas && rec.directHostCanvas && rec.hostCanvas !== rec.element) {
        rec.hostCanvas = null;
        rec.directHostCanvas = false;
      }
    }
    if (rec.webgl2Attempted) {
      if (rec.webgl2Context) return rec.webgl2Context;
      rec.webgl2Attempted = false;
    }
    rec.webgl2Attempted = true;
    if (typeof getWebGL2 !== 'function') {
      rec.webgl2Attempted = false;
      return null;
    }
    let gl = null;
    try {
      gl = getWebGL2(element, attrs) || null;
    } catch (err) {
      rec.webgl2Context = null;
      rec.webgl2Attempted = false;
      errors += 1;
      if (strictErrors) {
        throw createCanvasHostError(
          Error,
          CODES.WEBGL2_UNAVAILABLE,
          `createCanvasBackend.getContext: getWebGL2 threw: ${err && err.message ? err.message : String(err)}`,
          { kind: 'webgl2', element: elementLabel(element) },
          err,
        );
      }
      return null;
    }
    if (gl && isContextLostGl(gl)) {
      webgl2Recoveries += 1;
      gl = null;
    }
    if (gl) installGlSourceUnwrapOnContext(gl);
    rec.webgl2Context = gl;
    if (gl) {
      webgl2Passthroughs += 1;
      rec.hostCanvas = gl.canvas && isObjectLike(gl.canvas) ? gl.canvas : element;
      rec.directHostCanvas = true;
      if (!records.has(rec.hostCanvas)) records.set(rec.hostCanvas, rec);
      markRecordDirty(rec);
    } else {
      rec.webgl2Attempted = false;
    }
    return gl;
  }

  // Context kind bound to a canvas element: 'webgl2' (shared context), '2d', or null.
  function getCanvasContextKind(canvasEl) {
    assertUsable('getCanvasContextKind');
    if (!isObjectLike(canvasEl)) return null;
    const rec = lookupRecord(canvasEl);
    if (!rec) return null;
    if (rec.webgl2Context && !isContextLostGl(rec.webgl2Context)) return 'webgl2';
    if (rec.context2d) return '2d';
    return null;
  }

  // True when the canvas element bound the single shared WebGL2 context.
  function isWebGL2Element(canvasEl) {
    assertUsable('isWebGL2Element');
    if (!isObjectLike(canvasEl)) return false;
    const rec = lookupRecord(canvasEl);
    if (!rec || rec.context2d || !rec.webgl2Context) return false;
    return !isContextLostGl(rec.webgl2Context);
  }

  function getContext(canvasEl, kind, attrs) {
    assertUsable('getContext');
    getContextCalls += 1;
    const type = kind === undefined || kind === null || kind === '2d' ? '2d' : (kind === 'webgl2' ? 'webgl2' : String(kind).toLowerCase());
    // M860: canonicalize alias spellings ({ canvasEl } / { __raw } / host
    // canvas / any backing-field wrapper) to the record element so every
    // spelling of one canvas shares a single record, context, and backing.
    const element = canonicalizeContextElement(canvasEl);
    if (type === '2d') {
      const existing = isObjectLike(element) ? records.get(element) : null;
      if (existing && existing.context2d) contextCacheHits += 1;
      return getContext2D(element, attrs);
    }
    if (type === 'webgl2') {
      return getContextWebGL2(element, attrs);
    }
    unsupportedKindRequests += 1;
    return null;
  }

  function toDataURL(canvasEl, type, quality) {
    assertUsable('toDataURL');
    toDataURLCalls += 1;
    if (!isObjectLike(canvasEl)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.toDataURL: canvas element must be an object, got ${elementLabel(canvasEl)}`);
    }

    const mime = type === undefined || type === null || type === '' ? 'image/png' : (typeof type === 'string' ? type : String(type));
    const rec = lookupRecord(canvasEl);

    if (rec && rec.webgl2Context && !rec.context2d) {
      const glHostCanvas = (rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas))
        ? rec.webgl2Context.canvas
        : (rec.hostCanvas || canvasEl);
      if (typeof glHostCanvas.toDataURL === 'function') {
        try {
          return quality === undefined ? glHostCanvas.toDataURL(mime) : glHostCanvas.toDataURL(mime, quality);
        } catch (err) {
          errors += 1;
          throw createCanvasHostError(
            Error,
            CODES.TO_DATA_URL_FAILED,
            `createCanvasBackend.toDataURL: webgl2 canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
            { kind: 'webgl2', mime },
            err,
          );
        }
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: webgl2 canvas has no toDataURL backing (requires preserveDrawingBuffer or injected host canvas with toDataURL)',
        { kind: 'webgl2', mime },
      );
    }

    if (rec && rec.webgl2Context) {
      if (!rec.context2d) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: canvas is already bound to a webgl2 context',
          { kind: 'webgl2', mime },
        );
      }
    }

    // M795: when the input was an alias (host canvas / wrapper), size from
    // the record's element attributes exactly like the element spelling.
    const sizeSource = rec ? rec.element : canvasEl;
    const width = readDimension(sizeSource, 'width');
    const height = readDimension(sizeSource, 'height');
    const targetRec = rec || getOrCreateRecord(canvasEl, 'toDataURL');
    const hostCanvas = ensureHostCanvas(targetRec, width, height, 'toDataURL');

    if (typeof hostCanvas.toDataURL !== 'function') {
      const encoded = tryEncodeViaRealBacking(targetRec, hostCanvas, mime, quality);
      if (encoded !== null && encoded !== undefined) return encoded;
      if (typeof hostCanvas.convertToBlob === 'function' && opts.asyncToDataURL !== true) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: host canvas is an OffscreenCanvas without synchronous toDataURL; provide an HTMLCanvasElement factory for synchronous toDataURL',
          { mime, hint: 'OffscreenCanvas.convertToBlob' },
        );
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: host canvas does not support toDataURL()',
        { mime },
      );
    }

    try {
      if (quality === undefined) {
        return mime === undefined ? hostCanvas.toDataURL() : hostCanvas.toDataURL(mime);
      }
      return hostCanvas.toDataURL(mime, quality);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_FAILED,
        `createCanvasBackend.toDataURL: host canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
        { mime, quality: quality === undefined ? null : quality },
        err,
      );
    }
  }

  // Copy the (possibly OffscreenCanvas) drawing backing into a lazily created real
  // canvas and encode there. Returns null when no real-canvas factory is available,
  // the minted canvas still lacks toDataURL, or the pixel copy itself fails — the
  // caller then raises the structured TO_DATA_URL_UNSUPPORTED error as before.
  function tryEncodeViaRealBacking(rec, hostCanvas, mime, quality) {
    if (typeof realCanvasFactory !== 'function') return null;
    const width = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'width') > 0
      ? readBackingDimension(hostCanvas, 'width')
      : rec.width));
    const height = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'height') > 0
      ? readBackingDimension(hostCanvas, 'height')
      : rec.height));

    let encodeCanvas = rec.encodeCanvas;
    if (!encodeCanvas || typeof encodeCanvas.toDataURL !== 'function') {
      let minted = null;
      try {
        minted = realCanvasFactory(width, height, rec.element);
      } catch {
        return null;
      }
      if (!isHostCanvasLike(minted) || typeof minted.toDataURL !== 'function') return null;
      encodeCanvas = minted;
      rec.encodeCanvas = minted;
    }

    // M80 round-3: cache each backing read once (the width/height readbacks
    // are property getters on real hosts; re-reading the second dimension
    // after the first compare duplicated work per encode).
    const encW = readBackingDimension(encodeCanvas, 'width');
    const encH = readBackingDimension(encodeCanvas, 'height');
    if (encW !== width || encH !== height) {
      try {
        encodeCanvas.width = width;
        encodeCanvas.height = height;
      } catch {
        return null;
      }
    }

    try {
      const sourceCtx = rec.rawContext2d || null;
      let encodeCtx = null;
      if (typeof encodeCanvas.getContext === 'function') {
        encodeCtx = encodeCanvas.getContext('2d');
      }
      if (encodeCtx && sourceCtx && typeof sourceCtx.getImageData === 'function'
        && typeof encodeCtx.putImageData === 'function') {
        const pixels = sourceCtx.getImageData(0, 0, width, height);
        encodeCtx.putImageData(pixels, 0, 0);
      } else if (encodeCtx && typeof encodeCtx.drawImage === 'function') {
        encodeCtx.drawImage(hostCanvas, 0, 0);
      } else {
        return null;
      }
      const encoded = quality === undefined ? encodeCanvas.toDataURL(mime) : encodeCanvas.toDataURL(mime, quality);
      toDataURLFallbackEncodes += 1;
      return encoded;
    } catch {
      return null;
    }
  }

  // M795 + M860: resolve a record from any accepted alias — the element itself,
  // its minted host canvas, a `{ __raw }` wrapper of either, or a wrapper
  // naming one via any backing field. The field list mirrors the presenter
  // upload/readback vocabulary (`canvasEl` / `mainCanvas` / `elementOrCanvas` /
  // `canvasElement` / `source` / `hostCanvas` / `backing` join `canvas` /
  // `element`) so one canvas can never fork into a second backend record
  // through a differently-spelled alias. Direct element/host hits win;
  // `__raw` is tried first, then the backing fields in order, unwrapping one
  // nested `__raw` per field.
  const WRAPPER_FIELDS = ['canvas', 'element', 'canvasEl', 'mainCanvas', 'elementOrCanvas', 'canvasElement', 'source', 'hostCanvas', 'backing'];

  function lookupRecord(input) {
    if (!isObjectLike(input)) return null;
    const direct = records.get(input);
    if (direct) return direct;
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw;
    }
    for (let i = 0; i < WRAPPER_FIELDS.length; i += 1) {
      const inner = input[WRAPPER_FIELDS[i]];
      if (!isObjectLike(inner) || inner === input) continue;
      const byInner = records.get(inner);
      if (byInner) return byInner;
      const innerRaw = inner.__raw;
      if (isObjectLike(innerRaw) && innerRaw !== inner) {
        const byInnerRaw = records.get(innerRaw);
        if (byInnerRaw) return byInnerRaw;
      }
    }
    return null;
  }

  // M860 + M860-r2: canonicalize a getContext target to the record's element
  // (or the wrapped element itself) so alias spellings share one record/
  // context instead of minting a parallel record keyed by the wrapper object.
  // A wrapper observed before its element has any record resolves to the
  // inner element/host canvas; an unresolvable input stays as-is (the
  // existing INVALID_ELEMENT / FACTORY_MISSING paths then apply unchanged).
  // Mutually-wrapping wrappers ({ a.canvasEl = b; b.canvasEl = a }) carry a
  // visited set, mirroring the presenter `_seen` guard: a revisited node
  // aborts to the input itself so the caller raises the structured
  // INVALID_ELEMENT error instead of recursing to a RangeError. Multi-field
  // hybrids prefer a field whose canonicalization hits a tracked record
  // over the first positional field, mirroring lookupRecord, so a dead
  // first field never forks a record away from a tracked later field.
  function canonicalizeContextElement(input, _seen) {
    if (!isObjectLike(input)) return input;
    const seen = _seen || new Set();
    // Cycle abort: a revisited wrapper names no element; null flows into
    // getOrCreateRecord's structured INVALID_ELEMENT error in getContext.
    if (seen.has(input)) return null;
    seen.add(input);
    const directRec = records.get(input);
    if (directRec !== undefined) {
      // A minted host canvas keyed directly (records maps host -> rec too)
      // canonicalizes to its element, matching getContext(host) behavior.
      return directRec.element;
    }
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input && !seen.has(raw)) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw.element;
      // One level: { __raw: { canvasEl } } style chains resolve through the
      // same field list before falling back to the raw value itself (via the
      // `__raw` tail of canonicalizeContextObject below).
      const inner = canonicalizeContextObject(raw, seen);
      if (inner !== null) return inner;
    }
    const resolved = canonicalizeContextObject(input, seen);
    if (resolved !== null) return resolved;
    // Wrapper-shaped input whose fields all dead-end (mutual cycle) names no
    // element: null -> INVALID_ELEMENT. A bare object is the element itself.
    return isWrapperShaped(input) ? null : input;
  }

  function isWrapperShaped(input) {
    if (isObjectLike(input.__raw)) return true;
    for (let i = 0; i < WRAPPER_FIELDS.length; i += 1) {
      if (isObjectLike(input[WRAPPER_FIELDS[i]])) return true;
    }
    return false;
  }

  // Canonicalize a wrapper object (no direct record / `__raw` handled by the
  // caller): try every backing field in order, preferring one that lands on
  // a tracked record, then fall back to the first field whose canonical form
  // differs from the input. `__raw` chains are followed with the visited
  // guard. Returns null when nothing resolves (mutual-cycle abort included).
  function canonicalizeContextObject(input, seen) {
    let firstUnwrapped = null;
    for (let i = 0; i < WRAPPER_FIELDS.length; i += 1) {
      const inner = input[WRAPPER_FIELDS[i]];
      if (!isObjectLike(inner) || inner === input || seen.has(inner)) continue;
      const resolved = canonicalizeContextElement(inner, seen);
      if (!isObjectLike(resolved) || resolved === input) continue;
      if (records.get(resolved) !== undefined) return resolved;
      if (firstUnwrapped === null) firstUnwrapped = resolved;
    }
    if (firstUnwrapped !== null) return firstUnwrapped;
    const raw = input.__raw;
    if (isObjectLike(raw) && raw !== input && !seen.has(raw)) {
      const byRaw = records.get(raw);
      if (byRaw) return byRaw.element;
      const resolved = canonicalizeContextElement(raw, seen);
      if (isObjectLike(resolved) && resolved !== input) return resolved;
    }
    return null;
  }

  function getHostCanvas(canvasElOrInput) {
    assertUsable('getHostCanvas');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = lookupRecord(canvasElOrInput);
    if (rec) {
      // A record that was never minted (getDirtyVersion-only lookups create
      // one) has no host canvas yet; callers keep the legacy null here.
      return rec.hostCanvas || null;
    }
    if (isHostCanvasLike(canvasElOrInput) && (canvasElOrInput.__airHostCanvas || !isVirtualElementLike(canvasElOrInput))) {
      return unwrapSource(canvasElOrInput);
    }
    if (isHostCanvasLike(canvasElOrInput.hostCanvas)) {
      return unwrapSource(canvasElOrInput.hostCanvas);
    }
    return null;
  }

  function getOrCreateHostCanvas(canvasElOrInput) {
    assertUsable('getOrCreateHostCanvas');
    const existing = getHostCanvas(canvasElOrInput);
    if (existing) return existing;
    if (!isObjectLike(canvasElOrInput)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.getOrCreateHostCanvas: canvas element must be an object');
    }
    getContext(canvasElOrInput, '2d');
    return getHostCanvas(canvasElOrInput);
  }

  function getRawContext2D(canvasEl) {
    assertUsable('getRawContext2D');
    if (!isObjectLike(canvasEl)) return null;
    const rec = lookupRecord(canvasEl);
    if (rec && rec.rawContext2d) return rec.rawContext2d;
    return null;
  }

  function getDirtyVersion(canvasElOrInput) {
    assertUsable('getDirtyVersion');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = lookupRecord(canvasElOrInput);
    if (rec) {
      // WebGL2 passthrough records (same exclusion as the toDataURL webgl2 branch):
      // never resize their possibly-shared GL canvas from a read-only version query.
      if (rec.hostCanvas && !(rec.webgl2Context && !rec.context2d)) {
        // A version query is read-only callers' hot path: the presenter polls it
        // every frame. A failed sync (throwing backing setter, or an over-cap
        // resize) must not break the poll — return the last known version.
        // syncElement/getContext still surface the structured failure.
        try {
          syncHostCanvasSize(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'getDirtyVersion');
        } catch {
          // last known version below
        }
      }
      return rec.dirtyVersion;
    }
    if (typeof canvasElOrInput.__drawVersion === 'function') {
      try {
        return canvasElOrInput.__drawVersion();
      } catch {
        return null;
      }
    }
    if (typeof canvasElOrInput.drawVersion === 'number' && Number.isFinite(canvasElOrInput.drawVersion)) {
      return canvasElOrInput.drawVersion;
    }
    if (typeof canvasElOrInput.dirtyVersion === 'number' && Number.isFinite(canvasElOrInput.dirtyVersion)) {
      return canvasElOrInput.dirtyVersion;
    }
    if (typeof canvasElOrInput.getDirtyVersion === 'function' && canvasElOrInput !== api) {
      try {
        const v = canvasElOrInput.getDirtyVersion();
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function markDirty(canvasEl) {
    assertUsable('markDirty');
    if (!isObjectLike(canvasEl)) return false;
    const rec = lookupRecord(canvasEl);
    if (!rec) return false;
    markRecordDirty(rec, FULL_DIRTY);
    return true;
  }

  // M943 dirty-rect read/consume/reset. Never throw when disposed: peek
  // returns null and consume returns 'full' (a disposed backend uploads full).
  function peekDirtyRect(canvasElOrInput) {
    try {
      if (disposed) return null;
      if (!isObjectLike(canvasElOrInput)) return null;
      const rec = lookupRecord(canvasElOrInput);
      if (!rec) return null;
      return peekRecordDirtyRect(rec);
    } catch {
      return 'full';
    }
  }

  function consumeDirtyRects(canvasElOrInput, options) {
    try {
      if (disposed) return 'full';
      if (!isObjectLike(canvasElOrInput)) return null;
      const rec = lookupRecord(canvasElOrInput);
      if (!rec) return null;
      const rect = peekRecordDirtyRect(rec);
      const opts = options && typeof options === 'object' ? options : null;
      const doReset = (opts === null || opts.reset !== false) && rect !== null;
      if (doReset) resetRecordDirtyRect(rec);
      return rect;
    } catch {
      return 'full';
    }
  }

  function resetDirtyRects(canvasElOrInput) {
    try {
      if (disposed) return false;
      if (!isObjectLike(canvasElOrInput)) return false;
      const rec = lookupRecord(canvasElOrInput);
      if (!rec) return false;
      resetRecordDirtyRect(rec);
      return true;
    } catch {
      return false;
    }
  }

  function syncElement(canvasEl) {
    assertUsable('syncElement');
    if (!isObjectLike(canvasEl)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.syncElement: canvas element must be an object');
    }
    const rec = lookupRecord(canvasEl);
    if (!rec || !rec.hostCanvas) return false;
    // M795: sync from the record's element attributes, so a host-canvas (or
    // wrapper) alias syncs exactly like syncElement(element) instead of
    // reading width/height off the backing itself (a no-op).
    syncHostCanvasSize(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'syncElement');
    return true;
  }

  function release(canvasEl) {
    assertUsable('release');
    if (!isObjectLike(canvasEl)) return false;
    const rec = lookupRecord(canvasEl);
    if (!rec) return false;
    // Unregister from any shared wrapper so the released record stops
    // receiving dirty bumps and stops resolving sources for other backends
    // sharing the same raw context (M645).
    unregisterWrappedOwner(rec.rawContext2d, rec.wrapperOwner);
    allRecords.delete(rec);
    if (records.get(rec.element) === rec) records.delete(rec.element);
    if (rec.hostCanvas && records.get(rec.hostCanvas) === rec) records.delete(rec.hostCanvas);
    return true;
  }

  // True when any live record's shared wrapper state is enhanced (P2-4):
  // a plain backend whose context was upgraded by an enhanced co-owner
  // reports the effective behavior its games actually observe.
  function effectiveEnhanceForRecordSet() {
    for (const rec of allRecords) {
      const entry = rec.rawContext2d ? WRAPPED_CONTEXTS.get(rec.rawContext2d) : null;
      if (entry && entry.state && entry.state.enhance === true) return true;
    }
    return false;
  }

  function getStats() {
    return {
      getContextCalls,
      contextCacheHits,
      contextsCreated,
      hostCanvasesCreated,
      trackedElements: allRecords.size,
      sizeSyncs,
      resizeClears,
      zeroClampedSyncs,
      webgl2Requests,
      webgl2Passthroughs,
      webgl2Recoveries,
      glSourceUnwrapInstallAttempts,
      glSourceUnwrapInstallErrors,
      glSourceUnwrapInstalledContexts,
      unsupportedKindRequests,
      enhancedMeasureTextCalls,
      // P2-4: effective flag — true when this backend asked for enhancement
      // OR when its (shared) context was upgraded by an enhanced co-owner.
      enhanceContext: enhanceContext || effectiveEnhanceForRecordSet(),
      toDataURLCalls,
      toDataURLFallbackEncodes,
      errors,
      disposed,
    };
  }

  function getCanvasElements() {
    assertUsable('getCanvasElements');
    const out = [];
    for (const rec of allRecords) {
      if (rec.context2d) out.push(rec.element);
    }
    return out;
  }

  function getPrimaryElement() {
    assertUsable('getPrimaryElement');
    const list = getCanvasElements();
    return list.length > 0 ? list[0] : null;
  }

  function dispose() {
    // Unregister every record's wrapper owner first: a disposed backend must
    // not keep minting/syncing canvases or dirtying records through a wrapper
    // another live backend still uses (M645).
    for (const rec of allRecords) {
      unregisterWrappedOwner(rec.rawContext2d, rec.wrapperOwner);
    }
    allRecords.clear();
    disposed = true;
  }

  const api = {
    getContext,
    isWebGL2Element,
    getCanvasContextKind,
    toDataURL,
    getHostCanvas,
    getOrCreateHostCanvas,
    getRawContext2D,
    getDirtyVersion,
    peekDirtyRect,
    consumeDirtyRects,
    resetDirtyRects,
    markDirty,
    syncElement,
    getCanvasElements,
    getPrimaryElement,
    release,
    getStats,
    dispose,
    isCanvasElement: looksLikeCanvasElement,
  };

  return api;
}

export function getUnwrappedContext2D(context) {
  if (!isObjectLike(context)) return context;
  return RAW_CONTEXTS.get(context) || context.__raw || context;
}
