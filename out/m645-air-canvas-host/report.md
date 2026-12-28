# M645: Air canvas host rendering followups (M635 follow-ups)

Scope read: `audit/src/air-canvas-host/{canvas-backend,texture-presenter,errors,index}.mjs`,
tests in `audit/test/air-canvas-host/`, prior report
`audit/out/m635-air-canvas-host/report.md` (G1/G2 fixed there; F1 source-resolution
sharing deferred). Baseline before changes: 189 pass / 0 fail / exit 0 (pure Node).
No Chrome, no cargo, no npm install. Evidence: recording-fake probes over the real
module, then locked into `test/air-canvas-host/nested-shared-context.test.mjs`.

## Architecture (confirmed, no gap)

`wrap2dContext` is a forwarding Proxy: every get/set/method reaches the host
verbatim; the wrapper only (a) bumps the dirty version for methods not in
`NON_PAINTING_CONTEXT_METHODS` and (b) resolves `args[0]` for drawImage /
createPattern / putImageData. The presenter uploads the backing canvas element
via texStorage2D + 7-arg source texSubImage2D; it never uploads raw ImageData.

## Findings per mission area

| Area | Verdict | Evidence |
|------|---------|----------|
| Dirty tracking, nested read/write | Clean (M636-style probes locked) | Nested read as a paint argument (`fillRect(measureText().width, ...)`) bumps once; get-only and Symbol reads never bump; detached method refs bump once; re-entrant paint from inside a host call bumps once per invocation (2 total); a method installed via the set trap paints once and reaches the host; gradient `addColorStop` after `fillStyle` assignment does not dirty, the following paint does. One genuine trap remains by design: painting through the raw context (`__raw`, `getRawContext2D`, or a `wrapContexts:false` backend sharing the raw) advances no wrapped version (probe: 0). That is the documented M582 opt-out; mixing raw and wrapped handles to one canvas still yields stale presenter textures (probe C5: `unchanged`), but fixing it needs host-side interception outside this module. |
| Presenter uploads: gradient/pattern/ImageData | Clean | Gradient fill, pattern fill, and `putImageData` through the wrapper each move the backend version, so the presenter re-uploads (`created`/`uploaded`, never wrongly `unchanged`); a no-paint upload still skips. An ImageData-shaped source uploads directly without a backend (`7-arg`, `always` mode, never frozen); a bare TypedArray rejects with structured `BACKING_UNAVAILABLE`. No presenter code change needed. |
| Shared raw ctx interactions | G1 below | M635 G2 already fans dirty callbacks to every wrapping backend. What M635 left behind is F1 (resolver fixed to the first wrapper) plus lifecycle: neither `release()` nor `dispose()` unregistered the shared owner (probe E/F, pre-fix). |

## Confirmed gap and fix

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | Shared-wrapper source resolution pinned to the first wrapper's backend (`canvas-backend.mjs` wrap2dContext: second-owner registration kept only the first `resolveDrawSource`), and owners were never unregistered: after the first backend was disposed or its element released, `drawImage`/`createPattern` through the survivor's wrapper still resolved sources through the dead backend, which minted a fresh host canvas via its factory (probe E3/E4 pre-fix: `aMints` 1→2 after dispose, source = wrong host; F2: released element passed through unresolved). A disposed backend continuing to allocate canvases and sync sizes is a correctness + leak defect. | probes E/F/G pre-fix; old code `wrap2dContext` + `release`/`dispose` | medium (only bites when two backends share one raw ctx — singleton contexts, adopted shared canvases, wx-style hosts) | yes — fixed |

Fix (all in `canvas-backend.mjs`, additive, signatures unchanged):

- Owners are now per-record `{ onMutate, resolveDrawSource }` objects held in
  the shared set (`registerWrappedOwner`/`unregisterWrappedOwner`).
- Source resolution chains owners in registration order: the first resolver
  that changes the value wins (each resolver fully unwraps or returns the
  source unchanged). A throwing resolver propagates exactly as the
  single-backend path did before; downstream owners are then not consulted
  for that call.
- `resolveDrawSourceForBackend` no longer mints for a record that holds no
  2d context yet; it defers to the next owner (prevents a context-less
  sibling from minting and shadowing the real owner).
- `release(el)` unregisters that record's owner; `dispose()` unregisters all
  of the backend's owners before clearing records. Single-backend behavior
  is unchanged (one owner).

Not changed: `texture-presenter.mjs`, `errors.mjs`, `index.mjs`. No export,
signature, or single-backend semantics changes.

## Verification

- New tests: `test/air-canvas-host/nested-shared-context.test.mjs` (17 tests):
  nested reads, detached/re-entrant paints, raw-bypass opt-out, set-trap
  methods, gradient timing; presenter gradient/pattern/putImageData uploads
  and ImageData-shaped sources; shared-wrapper dirty fan-out + resolution
  order, dispose/release unregistration, context-less-owner fall-through,
  one-backend/two-elements sharing, `getUnwrappedContext2D`, linear perf guard.
- Mutation teeth: removing the dispose unregistration loop fails exactly the
  dispose test (16 pass / 1 fail); removing the release unregistration fails
  exactly the release test (16 pass / 1 fail); restored tree back to 17/17.
- Directed module suite: `node --test test/air-canvas-host/**/*.test.mjs`
  from `audit/` — 206 pass / 0 fail / exit 0 (baseline 189 + 17 new).
- Hygiene: `src/air-canvas-host/*.mjs` has zero `node:` imports; new/changed
  files LF; diff confined to scope (2 files) plus this report.

## Follow-ups (out of scope, propose new missions)

- F1 (platform shim): raw-escape stale texture — painting through `__raw` /
  `wrapContexts:false` handles cannot be intercepted here; document for
  embedders or add a host-side wrapper in the wx shim layer.
- F2 (M635 F3, still open): real-WebGL2 verification of RED-format
  `texSubImage2D` with DOM canvas sources for `format:'r8'`.
