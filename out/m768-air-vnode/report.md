# M768 air-vnode document.currentScript + follow-ups (M759 R6 cross-scope half)

Mission: M759 R6 found `document.currentScript` is never set by
webhost/scripts execution. This mission implements the air-vnode side of
that gap — the tracking API and the `<script>` element surface a host
evaluator wrapper drives — with focused tests. The webhost-side wiring
(wrapping its evaluator call sites) is out of this mission's scope
(`audit/src/air-webhost/**` is not in scope) and is specified below for
the webhost owner.

Evidence tags: [code] static read of this worktree, [probe]/[test]
executed pure-Node results cited with commands, [spec] WHATWG HTML
(`Document.currentScript`, HTMLScriptElement reflections) / Selectors.

## What landed (in scope)

### 1. `document.currentScript` execution stack (`src/air-vnode/document.mjs`)

- Read-only getter `doc.currentScript` returns the HTML `<script>`
  element currently executing, or `null` when no script is executing
  [spec]. Assignment is ignored (no-op setter), matching the read-only
  IDL surface.
- Internal state: `_currentScriptStack` (array of frames, top = last)
  plus synced cache `_currentScript` (kept equal to the getter via
  `_syncCurrentScript` on every enter/exit, for consumers that read the
  plain field; the getter itself derives from the stack so the two can
  never diverge observably).
- `enterScript(el)` / `exitScript(el)`: matched-pair stack push/pop.
  `exitScript` with a non-top (or empty-stack) element throws
  `TypeError` and leaves the stack untouched — mismatched host pairing
  fails loudly instead of silently corrupting the outer frame.
- `withCurrentScript(el, fn)`: the host-facing wrapper. Pushes a frame,
  runs `fn()`, pops in all outcomes: sync return, sync throw (original
  error rethrown), thenable result (frame held across the awaited
  evaluator promise, popped on settle in both branches, value/error
  identity preserved). Non-function `fn` throws `TypeError` before any
  stack mutation.
- Normalization (`_acceptedCurrentScript`): only HTML-namespace
  elements with `_tagLower === 'script'` are exposed; anything else
  (div, null/undefined, garbage, SVG `<script>`) pushes a `null` frame
  so nested unwind stays aligned and an inner non-script/module
  evaluation shadows an outer classic frame to `null` [spec: only the
  currently executing HTML script element is exposed].
- Cross-document guard: a script element whose `ownerDocument` is a
  different document throws `TypeError` before mutation. Detached
  elements owned by this document are accepted (the host may evaluate
  scripts not yet inserted; connection is not required).
- Both helpers lazily initialize the stack if a document object was
  somehow constructed without the constructor fields.

### 2. HTMLScriptElement reflections (`src/air-vnode/nodes.mjs`)

New `installScriptSurface`, installed only for non-SVG `<script>`
elements (both constructor paths, incl. the form-proxy branch):

- `src` / `type`: string content-attribute reflections (missing `''`;
  setter writes the attribute, `null` → `''`). `type` validity is not
  enforced in vnode — classification stays the host's job (scripts.mjs
  `classifyScript`).
- `async` / `defer` / `noModule`: boolean reflections over the
  `async` / `defer` / `nomodule` content attributes.
- Setting `src` only writes the attribute; it triggers no load. Script
  loading/evaluation is the host runner's job, mirroring the existing
  split where vnode owns element state and injected host hooks own
  execution (cf. `_imageLoader`, `_canvasBackend`).
- Clones keep the surface for free (attributes are the state).

### 3. Explicit non-goals / unchanged behavior

- No execution happens in vnode: parsing a document with scripts, or
  `doc.scripts` reads, never sets `currentScript`. Only a host-driven
  enter/with does (tests drive it the way the runner will).
- Modules: per [spec]/browser behavior `document.currentScript` is
  `null` during module evaluation (modules are deferred; the exposed
  element is the classic script being evaluated). The stack supports
  this via `null` frames; see wiring § below.
- SVG `<script>` gets no reflection surface and normalizes to `null`
  on the stack, consistent with the existing SVG-script exclusions
  (option text, parser rawtext contexts).

## Webhost wiring needed (for the air-webhost owner, NOT done here)

All references are `audit/src/air-webhost/scripts.mjs` at this worktree
tip [code]. The runner already has the element in scope at every
evaluation site; three call sites need the wrapper:

1. Classic path — `evaluateRawCode(code, onSettled)` (~line 2041:
   `evaluate.call(win, code, win, meta)`), defined inside
   `executePlan(plan, done)` (~line 1880) so `plan.el` (the collected
   `<script>` element) is in closure scope. Wrap the call:

   ```js
   const run = () => evaluate.call(win, code, win, meta);
   result = typeof doc.withCurrentScript === 'function'
     ? doc.withCurrentScript(plan.el, run)
     : run(); // keep pre-M768 docs (duck-typed fakes) working
   ```

   `withCurrentScript` already restores on throw and holds across a
   thenable evaluator result, so the existing sync/async settlement and
   `failEvaluate` paths are unaffected. Deferred/`async` classic
   scripts flow through this same path (`afterCode` → `evaluateRawCode`),
   so they get the element too, per spec.

2. Entry passthrough modules go through `hooks.evaluateRaw` →
   `evaluateRawCode` (handleModuleEntry, ~line 1760), so site 1 covers
   them. Per the module rule above they should read `null`: either
   branch on `plan.kind === 'module'` and push a `null` frame there, or
   accept that a no-import/export passthrough module temporarily
   observes its element (documented divergence). Recommendation: push
   `null` for module entries (see site 4) so classic and module
   semantics both match browsers.

3. Transformed module graph — `evaluateRecord` calls the evaluator at
   ~line 1638 (passthrough records) and ~line 1662 (transformed
   records), with `evalMeta` from `buildModuleEvalMeta` (~line 1058).
   These records are URL-keyed dependencies, not `<script>` elements.
   Recommendation: evaluate under a `null` frame
   (`doc.withCurrentScript(null, run)`) so a dynamic `import()` issued
   from inside a classic script (whose frame is held across its awaited
   evaluator promise) does not leak the classic element into module
   code. The entry record's completion should likewise not expose the
   entry `<script>` (module rule). If the owner instead wants the entry
   element visible during its own module body, the entry element must
   be threaded through `evalContext` (created ~line 1804 in
   `handleModuleEntry`, and the dynamic-graph fallback ~line 1550) —
   bigger change, and spec-divergent; not recommended.

4. Optional meta enrichment: add the element to evaluator meta
   (`meta.scriptElement = plan.el` in `executePlan`, and/or
   `evalMeta.currentScript` in `buildModuleEvalMeta`) so recording
   evaluators/tests can assert identity without reaching back through
   `win.document`. Not required for `document.currentScript` to work —
   evaluated code reads `window.document.currentScript` directly.

5. Unsupported script types are skipped before evaluation
   (`classifyScript` → `skipped`), so they correctly never push a
   frame. Cached/already-evaluated module entries return without
   evaluating — also no frame. Host disposal during dynamic import
   rejects before evaluation — no frame leak (the `null`-frame wrapper
   at site 3 only wraps actual evaluator calls).

Suggested webhost-side tests for that follow-up mission: inline +
external + deferred classic scripts observe
`document.currentScript === <their element>` (identity via `id`/src)
inside the evaluator and `null` after `runScripts` settles and after a
throwing script; module entry and a dynamically imported dependency
observe `null`; a classic script that `await import()`s a module sees
its own element before the import and `null` inside the module.

## Tests (`test/air-vnode/m768-current-script.test.mjs`, 16 tests)

- Null outside execution; read-only assignment (idle and active).
- Sync exposure + return passthrough + `_currentScript` cache sync;
  non-function callback rejection without stack mutation.
- Throw unwinding to the outer frame (sync), original error identity.
- Async hold across an awaited gate and rejection restoration.
- LIFO nesting incl. same-element re-entry.
- Non-script/null/garbage/SVG-script normalization to `null` frames,
  incl. shadowing inside a real script.
- Cross-document rejection without mutation; detached owned script OK.
- `enterScript`/`exitScript` pairing, mismatch TypeError + stack
  preservation, null-frame pairing.
- Reflections: defaults, setters, attribute round-trip, non-script
  `undefined` surface.
- Parsed-document drive (host-style loop over `doc.scripts`).
- Clone keeps reflections and can sit on the stack.
- R2: out-of-order async settle by identity (value + rejection identity,
  no leak); unawaited-import pattern; `fn` already exiting its frame;
  strict-LIFO manual pairing; SVG-adoption reflection drop.

Mutation teeth: removing the stack push in `withCurrentScript` turns
the exposure tests red (`currentScript` stays `null`); removing the
finally-style pop turns the restore tests red; dropping the SVG/owner
checks turns the normalization/cross-document tests red; removing
`installScriptSurface` turns the reflection tests red.

## Verification (pure Node, this worktree; no Chrome/cargo)

- Baseline before fixes: `node --test test/air-vnode/*.test.mjs` =
  304 pass / 0 fail.
- New file: 11 pass / 0 fail.
- Directed: `node --test test/air-vnode/*.test.mjs` = 315 pass /
  0 fail, exit 0 at R1 (304 baseline + 11 new); **320 pass / 0 fail,
  exit 0 after the R2 fix** (+5 settle/adoption tests, same file).
- Neighbours (unchanged code paths, regression check):
  air-webhost 254/254 exit 0; air-input 242/242; air-style 373/373;
  air-layout 447/447; air-canvas-host 260/260; air-sample-runner
  146/146; air-render 182/182 — all exit 0.
- air-web-boot: 254/255 in the batch run — the single failure is the
  pre-existing wall-clock frame-budget assertion in
  `m566-r2-review-fixes.test.mjs` ("timer-dirty frame avg 29.97ms must
  stay below 25ms"). Isolated reruns of that file pass 9/9 three times
  with this mission's changes applied, and it also passes with the
  M768 source changes stashed — a load-sensitive timing flake under
  parallel batch load, not an M768 regression [probe].
- Hygiene: only scope files touched
  (`src/air-vnode/{document,nodes}.mjs`,
  `test/air-vnode/m768-current-script.test.mjs`,
  `out/m768-air-vnode/report.md`); LF kept; the air-vnode hygiene test
  (no `node:` imports / DOM globals / codegen in runtime sources)
  passes within the 315. Full `npm test` not run (directed module
  suites per mission scope).

## Round 2 fix (review p1-1)

The round-1 review showed `withCurrentScript`'s settle path delegated to
the strict-LIFO `exitScript`, so an out-of-order settle (overlapping
evaluations, or an unawaited dynamic `import()` settling the importer
while a nested `null` module frame is still on top) threw the mismatch
`TypeError`, leaked the wrapper's frame permanently, and replaced the
settled value/error. Fixed in `document.mjs`: the settle handlers (sync
return, catch, thenable both branches) now remove the wrapper's own
topmost frame by identity (`_removeOwnCurrentScriptFrame`:
`lastIndexOf` + `splice`) and resync `_currentScript`; value/error
identity is now preserved in every settle order, including when `fn`
already called `exitScript` itself. Manual `enterScript`/`exitScript`
keep strict-LIFO `TypeError` semantics (locked by test). The optional
SVG-adoption nit was also fixed in `nodes.mjs`: an HTML `<script>`
adopted into an SVG subtree (`_adoptNamespace(true)`) now drops its
reflection properties, matching parsed/`createElementNS` SVG scripts.

New/updated tests (5, in `m768-current-script.test.mjs`): overlapping
async evaluations settling out of order (value + rejection identity,
stack empty afterwards); unawaited-import pattern (importer settles
while a nested `null` module frame is on top); `fn` exiting its own
frame (sync throw/value and async value keep identity); strict-LIFO
manual pairing; SVG-adoption reflection drop.

Verification: `node --test test/air-vnode/*.test.mjs` =
**320 pass / 0 fail, exit 0** (315 R1 + 5 new).

## Follow-ups left open

- Webhost wiring per the section above (separate mission in
  `air-webhost` scope), incl. the classic-vs-module `currentScript`
  decision at sites 2–3.
- `HTMLScriptElement` extras not modelled: `text`/`charset` IDL
  reflections (dead in modern spec usage; host classification reads
  attributes directly), `integrity`/`referrerPolicy`/`fetchPriority`
  reflections — none are exercised by the runner today; add only with
  a consumer.
- Eval'd classic scripts via dynamic `importModuleDynamically` bridge
  inherit the §3 null-frame recommendation; verify against Chrome
  behavior when the webhost wiring lands.
