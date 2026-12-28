# M767 — Air webhost TLA async and bridge residuals

Round 2 (r1 follow-up): closes rev-m767-r1 P2-1 (R5 bridge unreachable
from module evaluators) and P2-2 (R4 gates DOMContentLoaded on async
completion). See §7.

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, this report.
Source survey: `audit/out/m759-webhost-survey/report.md` §3 (R3/R4/R5/R7).
Labels: 【代码实证】= executed Node probe/test on this tree; 【估算/推断】= analytical.

## 1. Verdict

All four M759 residuals were implementable in-scope and are fixed with
focused tests; no residual is left as a documented-only limitation among
R3/R4/R5/R7.【代码实证】

| Item | Fix | Test evidence |
|---|---|---|
| R3 cyclic TLA snapshot after `await` | Importer snapshots refresh when a module dynamic import settles (including the already-evaluated early-return path, r2) | `m767-residuals` R3 test passes (was `'initial'`, now `'changed'`) |
| R4 async completion order | External `async` classics race the serial queue in fetch-completion order; DOMContentLoaded fires at serial-queue completion, `load`/summary wait for async settle (r2) | `m767-residuals` R4 ×3 + r1 P2-2 ×2 pass; one legacy expectation updated |
| R5 SyntheticModule bridge | `createSyntheticModuleForNamespace` + `createSyntheticModule` on classic meta, passthrough-module meta, transformed entry/dependency meta, and runtime slots (r2) | `m767-residuals` R5 ×2 + r1 P2-1 ×2 pass; real `vm.SyntheticModule` probe passes |
| R7 `nomodule` | Classic `nomodule` skipped in module-capable host; `supportsModules:false` opts out | `m767-residuals` R7 ×3 pass |

Full suite: `node --test --test-concurrency=2 test/air-webhost/*.test.mjs`
→ **267/267 pass, exit 0**【代码实证】 (254 pre-existing + 13 new).

## 2. R3 — cyclic TLA snapshot refresh (partial live-binding fidelity)

The snapshot limitation (`modules.mjs` header) is unchanged for top-level
synchronous reads during a cycle — a partner that has not finished
evaluating still yields `undefined`, and native ESM would throw a TDZ
`ReferenceError` for `let`/`const` in that position【代码实证】(Node oracle
probe). What changed is the post-`await` read: when a module's dynamic
import settles, the host now refreshes the importer's imported-binding
snapshots before resolving, so a binding read after `await import(...)`
observes settled values.

Mechanics【代码实证】:

- `modules.mjs` assigns `refreshImports` in the wrapper **prologue** (not
  only the epilogue), closing over the import pre-bindings, so the
  function exists while the module is suspended at a top-level `await`.
- `scripts.mjs` captures `record.slot` before evaluation and, in
  `loadDynamicModuleNow`, calls `refreshRecordImports(importerRecord)`
  (falling back to `record.slot.refreshImports`) after the target
  settles and before returning its namespace. The already-evaluated
  early-return path (`dep.state === 'evaluated'`) refreshes the same way
  (r2 fix for the r1 nit).

Remaining divergence (documented, unchanged): synchronous top-level
reads of an unfinished cyclic exporter still observe `undefined` (native
TDZ-throws for lexical bindings); mutations performed by other code
while a module is suspended, without an intervening dynamic import by
that module, are only picked up at graph-settle refresh or the next
dynamic-import settle.【代码实证】

## 3. R4 — async script completion ordering

External classic scripts with `async` (which takes precedence over
`defer`) now execute in fetch-completion order: every async plan starts
loading immediately and races the serial document-order queue, settling
and reporting independently. DOMContentLoaded fires once the serial
(parser-order + deferred) queue finishes, without waiting for in-flight
async plans (native HTML semantics: deferred scripts delay
DOMContentLoaded, async scripts do not; r1 P2-2 fix). The `load` event
and the `runScripts` summary still wait for the serial queue plus every
started async plan. Module scripts and inline scripts are unaffected
(`async` is ignored for modules, as in HTML).

Semantics locked by tests【代码实证】: a slow async script does not block a
fast async script or later inline scripts; DOMContentLoaded fires while
a slow async script is still in flight and `load` waits for it; an async
load failure reports `SCRIPT_LOAD_ERROR` without blocking later scripts
or lifecycle events; with `stopOnError`, a serial failure halts
evaluating still-in-flight async scripts (their entries end `stopped`)
while the summary still resolves after lifecycle dispatch, with
DOMContentLoaded dispatched exactly once.

One pre-existing expectation (`runtime-gaps.test.mjs`, async+defer
precedence) was updated: with an immediately-resolving loader the exact
interleaving of the async script against inline scripts is no longer
document-order deterministic, so the test now locks the stable parts
(deferred queue last; async + inlines as a set).

## 4. R5 — SyntheticModule bridge wiring

New export `createSyntheticModuleForNamespace(namespace, SyntheticModuleClass)`
in `scripts.mjs` (re-exported from `index.mjs`): builds a real
`vm.SyntheticModule`-shaped adapter whose evaluate function calls
`setExport` per namespace key, or returns the namespace unchanged when
no constructor is supplied. `createSyntheticModule(namespace,
SyntheticModuleClass)` now rides on every evaluator-facing meta —
classic meta, passthrough-module plan meta, transformed entry and
dependency record meta (`buildModuleEvalMeta`), and the transformed-code
runtime slot — so a `node:vm` evaluator on either the classic or the
module path can return a genuine `vm.Module` from its
`importModuleDynamically` callback instead of the host's null-prototype
namespace (which vm rejects with `ERR_VM_MODULE_NOT_MODULE`). The slot
remains reachable from transformed module code via the vm-context
global; module *evaluators* use the meta helper (r1 P2-1 fix).

Verified against a real `vm.SyntheticModule` under
`--experimental-vm-modules`: the adapter must be linked and evaluated by
the caller before vm exposes its export values (same as any
SyntheticModule); eager value capture is the documented tradeoff —
mutations of a `let` export after the bridge call are visible through
the host namespace but not through the synthetic copy.【代码实证】

## 5. R7 — `nomodule` handling

`classifyScript` now returns `unsupported` (summary entry `skipped` with
reason `skipped due to nomodule attribute in module-capable host`) for
classic scripts carrying `nomodule`, inline and external, matching a
module-capable browser. `type="module"` ignores `nomodule` natively
(verified). Passing `supportsModules: false` to `runScripts` emulates a
legacy host that executes `nomodule` classics.【代码实证】

Known narrowness (documented, intentional): `supportsModules: false`
still executes `type="module"` scripts — the option is an opt-out for
the `nomodule` skip only, not a full legacy-host emulation.【代码实证】(r1 nit)

## 6. Files changed

- `audit/src/air-webhost/scripts.mjs` — nomodule classification + async
  completion-order run loop + stopOnError halt + dynamic-settle snapshot
  refresh (including the already-evaluated early-return path) +
  `createSyntheticModuleForNamespace` + `createSyntheticModule` on
  classic/passthrough/transformed module metas + DOMContentLoaded split
  from `load`/summary (r2) + JSDoc placement fix.
- `audit/src/air-webhost/modules.mjs` — prologue `refreshImports`
  assignment.
- `audit/src/air-webhost/index.mjs` — export the new helper.
- `audit/test/air-webhost/m767-residuals.test.mjs` — 13 focused tests.
- `audit/test/air-webhost/hygiene.test.mjs` — expected export added.
- `audit/test/air-webhost/runtime-gaps.test.mjs` — async precedence
  expectation updated to the completion-order contract.

No `node:` imports added to `src/`; LF line endings preserved
(hygiene-enforced).【代码实证】

## 7. Round-2 addendum (rev-m767-r1 fixes)

Round 1 verdict was fix-then-merge with two P2 contract gaps. Both are
fixed in this round, plus the two noted nits where the fix was small and
in-scope:

### P2-1 — R5 bridge reachable from module evaluators

`buildModuleEvalMeta` now stamps `createSyntheticModule` onto both the
entry-record meta (spread of `entryMeta` plus an explicit helper —
explicit wins) and the fresh dependency-record meta. `executePlan` also
stamps the helper on the plan meta unconditionally, which covers
passthrough modules (raw evaluation with the plan meta) as well as
classics; for transformed modules the plan meta feeds
`evalContext.entryMeta`, so the entry path is covered even before
`buildModuleEvalMeta`'s explicit stamp. The transformed-code runtime
slot helper is unchanged and remains the path for code running inside
the vm context. The §4 claim "module runtime slots now carry
`createSyntheticModule`" is now also true of the evaluator-facing meta
surface. Tests: entry + dependency meta typeof/functionality, and
passthrough-module meta helper.【代码实证】

### P2-2 — DOMContentLoaded no longer gated on async completion

`finishRun`'s DOMContentLoaded dispatch was extracted into
`dispatchDomContentLoaded()` (guarded by `domContentLoadedDispatched` so
it fires exactly once). When the run loop exhausts the serial queue with
async plans still in flight, it now dispatches DOMContentLoaded
immediately (readyState `interactive`) and defers only `finishRun`
(`load`, `window.onload`, summary) until the last async plan settles.
The `stopped` (stopOnError) branch still runs `finishRun` immediately,
which dispatches DOMContentLoaded (once) before `load`. Fully
synchronous runs are unchanged: DOMContentLoaded and `load` still
complete before `runScripts` returns. Tests: slow async in flight at
serial-queue completion → `['dcl:interactive']` observed before the gate
opens, then `load:complete` after; stopOnError halt → exactly one
DOMContentLoaded before the stopped entries settle.【代码实证】

### Nits addressed

- R7 `supportsModules:false` narrowness is now documented in §5 (still
  executes `type="module"`; opt-out of the nomodule skip only).
- R3 already-evaluated early-return path in `loadDynamicModuleNow` now
  calls `refreshRecordImports(importerRecord)` before returning the
  cached namespace, so post-await reads after dynamically importing an
  already-evaluated module observe current export values.

Not addressed (pre-existing, verified identical on base `25aabe9b` by
r1): an entry module awaiting a plain promise (not a dynamic import)
never resolves `runScripts`. Unchanged by this round.【代码实证】

Suite after r2 changes: **267/267 pass, exit 0**【代码实证】
(263 r1 baseline + 4 new: P2-1 ×2, P2-2 ×2).
