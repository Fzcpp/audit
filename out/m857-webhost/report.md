# M857 — Air webhost media query and globals follow-ups

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, this report.
Predecessors: M787 (virtual-safe ResizeObserver shim) and M825
(`audit/out/m825-air-webhost/report.md`: legacy-host module skip,
DPR-scaled device-pixel box, overflow promotion, callback-error
contract). Labels: 【代码实证】= executed Node probe/test on this tree;
【未证实待验】= browser-only behaviour not exercised here.

## 1. Verdict

Five concrete in-scope gaps were probed, fixed, and locked with focused
tests; the remaining probed shapes are documented boundaries (no
behaviour change).【代码实证】

| Gap | Fix | Test evidence |
|---|---|---|
| `matchMedia` failed closed on every feature except width/height — `(pointer: fine)` and `(hover: hover)` were both `false` in a default host | Tracker now evaluates via `evaluateMediaQuery` (viewport-env): pointer/any-pointer, hover/any-hover, aspect-ratio (incl. min/max), orientation, prefers-reduced-motion, prefers-color-scheme, resolution, media types, `not`/`only`, non-px lengths | `m857` feature tests (crossy-road/fruit-ninja boot shapes) + types/modifiers test |
| Host dropped pointer/hover/motion/scheme fields, so no query could ever flip without a size change | `normalizeViewport` carries the capability fields verbatim (incl. nested `viewport` form); `resize()` differ now covers them, so `resize({prefersReducedMotion:true})` fires `change` + `onchange` | `m857` resize-flip tests (motion listener shape + pointer/hover/aspect) |
| `window.screen` / `window.visualViewport` undefined | Added live-getter `screen` (width/height/avail*/devicePixelRatio/colorDepth/orientation) and `visualViewport` (width/height/scale=1/DPR, offsets 0, event target that fires `resize` after window resize) | `m857` screen + visualViewport tests |
| `ResizeObserver#takeRecords` missing on virtual observers (M825 probed boundary) | Added `takeRecords()`: drains an attached native observer when present, otherwise `[]` (virtual delivery never queues) | `m857` takeRecords test |
| MQL `dispatchEvent` returned `undefined` and accepted malformed events silently | Now throws `TypeError` on missing/empty type and returns `!event.defaultPrevented`, like a DOM target | `m857` tracker-surface test |

Directed suite: `node --test --test-concurrency=2 audit/test/air-webhost/*.test.mjs`
→ **298/298 pass, exit 0**【代码实证】 (284 pre-existing + 14 new).
Two earlier full runs also exited 0 but printed one `ERR_ASSERTION` stack
fragment (actual false / expected true) through the `tail` pipe with no
matching failing test in the summary — the TAP rerun and a second full
rerun both show 298/298 with zero assertion fragments; treated as a
pipe/buffering artifact, noted here rather than silently dropped.

## 2. Media evaluation

`media.mjs` previously delegated to the air-style `matchesMedia`
(width/height + `prefers-reduced-motion` only; every other feature
failed closed). It now delegates to `evaluateMediaQuery`
(`viewport-env/env-state.mjs`), the same evaluator the style resolver
already uses for safe-area lengths, which covers the full feature
vocabulary above including bare-feature forms (`(pointer)`,
`(hover)`, `(aspect-ratio)`) and unknown features failing closed
(`(color: 8)` → false). Defaults match the evaluator's: pointer `fine`,
hover `hover`, reduced-motion `no-preference`, color-scheme `light`,
orientation derived from width/height (square = landscape), root font
16px for `em` lengths.

`host.mjs` forwards the extra viewport fields (`pointer`,
`pointerCoarse`, `anyPointer`, `anyHover`, `hover`, `orientation`,
`prefersReducedMotion` + kebab/`reducedMotion` spellings,
`prefersColorScheme`/`colorScheme`, `colorGamut`, `rootPx`, safe-area
insets, nested `viewport`) through `normalizeViewport`, and
`getViewportCopy()` now returns the full carried shape (the previous
`{width,height,dpr}` projection is still present as the leading keys).
`resize()` change detection covers the carried fields (JSON-compared
for object values), so capability-only flips re-evaluate lists and fire
change events without a size change; size/DPR-only resizes behave
exactly as before.【代码实证】

## 3. Globals

- `window.screen` mirrors the live viewport: `width`/`height`/
  `availWidth`/`availHeight` track `innerWidth`/`innerHeight`,
  `devicePixelRatio` tracks DPR, `availLeft`/`availTop` are 0,
  `colorDepth`/`pixelDepth` are 24, `orientation` derives
  `landscape-primary`/`portrait-primary` from the live size. No
  `screenX`/`screenY` (window placement is meaningless for a virtual
  host).
- `window.visualViewport` mirrors `innerWidth`/`innerHeight`, reports
  `scale = 1 / devicePixelRatio` (so a DPR-2 host reports 0.5, matching
  Chrome's relationship between layout size and visual scale at zoom 1),
  zero offsets, and is a real event target: `host.resize()` dispatches
  `resize` to it (then `onresize`) after the window resize event.
  `scroll` is accepted as a listener type but never dispatched (the
  virtual viewport never scrolls).

Both are exposed on the host handle as `screen` / `visualViewport`.
【代码实证】

## 4. ResizeObserver edge

`takeRecords()` was the one M825-probed boundary with an API-shaped
hole: games probing `'takeRecords' in ro` or draining pending records
got `undefined`. Virtual entries are delivered immediately (initial
microtask + host-resize check), so there is never a queue: the method
now returns the attached native observer's records when a native
observer backs the subscription set (native-typed targets only) and
`[]` otherwise. No delivery semantics change.【代码实证】

## 5. Files changed

- `audit/src/air-webhost/media.mjs` — evaluator-backed evaluation,
  documented vocabulary/defaults, `dispatchEvent` validation + return
  value.
- `audit/src/air-webhost/host.mjs` — capability fields through
  `normalizeViewport`, full-shape `getViewportCopy()`,
  `viewportFieldsDiffer`, `window.screen` / `window.visualViewport`,
  handle exposure, header wording.
- `audit/src/air-webhost/resize-observer.mjs` — `takeRecords()`,
  header boundary wording.
- `audit/test/air-webhost/m857-media-query.test.mjs` — 14 focused tests.
- `audit/test/air-webhost/hygiene.test.mjs` — allow `../viewport-env/`
  relative imports (the media evaluator lives there; same browser-safe
  rules apply).

No `node:` imports added to `src/`; LF endings preserved
(hygiene-enforced). No `package.json` change (`node --test`
auto-discovers).【代码实证】

## 6. Boundaries probed, no change

- `MediaQueryList` instances are per-call objects (each `matchMedia`
  call returns a distinct list); repeated identical queries are NOT
  interned — matches the DOM contract, probed unchanged.
- `screen.orientation` is derived from size only; a forced orientation
  via the viewport `orientation` field affects `(orientation: …)`
  queries but not the `screen.orientation.type` string. Documented
  simplification; no game in the corpus reads `screen.orientation`.
- `visualViewport` never scrolls (`onscroll` accepted, never fired) and
  `scale` is DPR-derived rather than pinch-zoom state — there is no
  zoom model in this host.【代码实证】
- The air-style resolver's own `matchesMedia` (used for CSS `@media`
  gating in the style cascade) still only understands
  width/height + reduced-motion; CSS-side pointer/hover media gating
  remains out of scope here (style-resolver owner). Filed as a finding.
