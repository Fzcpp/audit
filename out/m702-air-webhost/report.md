# M702 — Air webhost remaining gaps from M688 report

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m702-air-webhost/**`.
Baseline: M688 report (`audit/out/m688-air-webhost/report.md`), `modules.mjs`, `scripts.mjs`,
existing air-webhost tests; native oracle Node v24.15.0 (`node --check`, native `import()`).
Labels: 【代码实证】 = executed probe/test (no browser); 【估算/推断】 = analytical.

## 1. Overview

| M688 item | M688 status | M702 verdict | Severity | In scope |
| --- | --- | --- | --- | --- |
| S1 empty `with {}` on static source import | deferred low | FIXED: every attribute clause rejected | low | yes |
| A12 same-URL attribute-type conflict | open medium | FIXED incl. root cause (dep dedup by URL only) | medium | yes |
| E10 classic-script `import()` escapes host | open medium (contract) | contract bridge `meta.importModuleDynamically` added; evaluator-side residual documented | medium | partial (yes) |
| A8 dynamic unknown attribute keys ignored | documented | unchanged (browsers ignore unknown keys) | low | no change |
| T2 dynamic self-import during TLA | documented benign | unchanged | low | no change |
| T3 cyclic TLA snapshot reads | tracked `feat/air-webhost-cyclic-tla` | unchanged (needs graph settling) | medium | tracked elsewhere |
| completion-order `async` scripts (M642/M663) | tracked `feat/air-webhost-async-scripts` | unchanged | low | tracked elsewhere |

Cross-scope follow-ups: none found; every remaining item lives in `air-webhost` and keeps its
existing tracked follow-up branch.

## 2. S1 — static source import attribute clauses (FIXED)

`parseImportDeclaration` (`modules.mjs:1817`) rejected only a non-empty attribute type plus a
non-newline `assert {`, so `import source w from "./lib.wasm" with {}` transformed cleanly.
Native Node v24.15.0【代码实证】: bare `import source w from "./lib.wasm"` passes `node --check`
(exit 0), while `with {}`, `assert {}`, `\nwith {}`, `\nassert {}` and `with { type: "json" }` all
exit 1 (`SyntaxError: Unexpected token 'with'`). Fix: reject whenever `parseImportAttributes`
consumed a clause (`attrs.hasClause`), covering `with`/`assert` ± line break and empty/typed
clauses; the old partial guards were folded into this one check. Ordinary imports keep accepting
`with {}` (`runtime-gaps.test.mjs` unchanged). Tests: two new entries in the existing invalid and
ASI-newline lists in `source-phase.test.mjs`.

## 3. A12 — same-URL attribute-type conflict (FIXED)

Root cause was two-part【代码实证】: (1) `addDependency` (`modules.mjs:1632`) deduplicated
dependencies by URL only, so `import { v } from "./m.js"; import d from "./m.js" with {type:"json"}`
kept only the first (JS) edge and the JSON request vanished before the host saw it; (2)
`markJsonDependency` (`scripts.mjs`) set `attributeType` only when a JSON request arrived and never
compared against an existing record, so dynamic/async-order conflicts silently reused whichever
record was loaded first. Fix:

- `modules.mjs` dedups by URL + resolved attribute type (`source` / `javascript` / `json`); same
  URL with conflicting types now yields two dependency edges, same-type duplicates still dedup to
  one, and `dependencyOrderOf`/evaluation keep one fetch per URL.
- `scripts.mjs` `claimDependencyAttributeType` replaces `markJsonDependency`: a fresh record
  (`state === 'new'`) records `json` or stays JavaScript; any later request of the other type is
  rejected instead of reusing/overwriting the record:
  - static import/re-export edge: `MODULE_SYNTAX_ERROR` (`moduleUrl`/`importerUrl` = importer record,
    `dependencyUrl`, `specifier`) thrown during graph preparation → phase `module-syntax` before any
    module body evaluates; message `Module "<url>" is not of type "json"` (matches native
    `ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE`) or `... was already loaded as a JSON module ...`;
    cross-entry and transitive attribution follow existing failure re-attribution (E6/E8 behavior).
  - dynamic import: `TypeError` with `code: MODULE_SYNTAX_ERROR`, `importerUrl`/`moduleUrl` =
    importer, `specifier`, plus additive `dependencyUrl`; existing JS/JSON namespace stays usable.
  - direct `<script type="module" src>` entry whose URL was already loaded as JSON: `module-syntax`
    conflict before refetching.
  - `.json` inference + explicit `type: "json"` + dynamic import remain the same type and share one
    record/fetch.
Effort O(1) per edge (no new scans). Tests: `test/air-webhost/attribute-type-conflicts.test.mjs`
(10 tests: static both directions, cross-entry, transitive intermediate importer, dynamic both
directions, same-type sharing, module-src entry conflict, plus two claim-ordering tests —
a conflicting dynamic request against a failed JS record and against a failed JSON-parse
record reports the typed conflict, while a same-type request reuses the cached failure).

## 4. E10 — classic-script dynamic import bridge (contract extension)

`scripts.mjs` classic entry meta (inline and external, deferred or not) now carries
`importModuleDynamically(specifier[, options])`: resolves against the document base URL (inline)
or the script URL (external), loads through `loadDynamicModule` (same per-run module cache,
serialized queue, link validation and evaluation as module dynamic imports, one fetch), accepts
optional `{ with | assert: { type } }` options, and passes a synthetic `{ url: importBase }`
importer record so cached-failure re-attribution names the script base URL instead of `undefined`.
Rejections are the existing structured `MODULE_*` errors; a type conflict surfaces the A12
`TypeError`. Module evaluator meta is unchanged (no bridge key). Once the host is disposed, the
bridge and module dynamic imports reject with `MODULE_EVALUATE_ERROR`
("`AirWebHost host has been disposed`") without fetching or evaluating, including imports
of already-evaluated cached namespaces (the entry and queue-start guards fire before the
evaluated-namespace fast path, so a cached namespace is not returned post-dispose): the
runner gains a create-time `isDisposed` predicate (wired by the host's own `dispose()`
flag), checked at the classic bridge / `loadDynamicModule` entry, again when a queued
dynamic import starts, before fetch/graph preparation, and again after graph preparation
immediately before evaluation. Queued-but-not-started and in-flight (fetch/graph
preparation) imports therefore reject before evaluation; only an import whose evaluation
has already begun runs to completion.
Tests: `test/air-webhost/classic-dynamic-import.test.mjs` (8 tests: inline cache sharing, module
meta isolation, external URL resolution, structured rejections + JSON options, cached failure
re-attribution, post-dispose structured rejection with no fetch, post-dispose rejection of an
already-evaluated namespace with no refetch/re-evaluation, evaluator-thrown dynamic-import
error still reported at phase `evaluate` with later scripts and `DOMContentLoaded`/`load`
running).

Residuals (documented in the `scripts.mjs` header)【代码实证】: the evaluator must call the bridge.
Node 24.15.0 `vm.Script` ignores/forbids the callback without `--experimental-vm-modules`
(`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG`), and its callback requires a real `vm.Module`
(returning the host's null-prototype namespace yields `ERR_VM_MODULE_NOT_MODULE`), so a Node-vm
evaluator needs a `vm.SyntheticModule` adapter. Without any bridge use, a synchronous
`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` thrown by `vm.Script` is caught by `evaluateRawCode` and
reported as a phase-`evaluate` error while later scripts and lifecycle continue; M688's
"process dies, no summary" symptom did not reproduce on Node v24.15.0 with `new vm.Script` or
`vm.runInContext`【代码实证】.

## 5. Remaining items (no change)

- A8 dynamic-import unknown keys: host ignores them while Node rejects; browser forward-compat
  behavior is defensible and unchanged.
- T2 dynamic self-import during TLA suspension: host serializes and resolves after settle, native
  deadlocks; benign divergence unchanged.
- T3 cyclic TLA top-level snapshot reads / completion-order `async` scripts: tracked follow-ups
  `feat/air-webhost-cyclic-tla` / `feat/air-webhost-async-scripts`; unchanged.

## 6. Verification (Node v24.15.0, no browser)

- New focused tests: `node --test test/air-webhost/classic-dynamic-import.test.mjs
  test/air-webhost/attribute-type-conflicts.test.mjs` → 18/18 pass, exit 0 (round 2: the 14
  round-1 tests plus the post-dispose bridge test and the two failed-record claim-ordering
  tests; round 3 adds the already-evaluated post-dispose rejection test)【代码实证】.
- Full air-webhost suite: `node --test --test-concurrency=2 test/air-webhost/*.test.mjs` →
  244 tests / 244 pass / 0 fail, exit 0 (226 pre-existing + 14 round-1 tests + 4 round-2/3
  tests)【代码实证】. At default
  concurrency the same suite is 239/240 under host CPU contention because of the pre-existing
  wall-clock assertion in `runtime-gaps.test.mjs` ("brace-free TLA-heavy transform took
  1671–1958ms", threshold 1500ms; the input has no import edges and is untouched by this diff;
  isolated rerun of that file is 18/18 pass, and CPU time for the same transform is unchanged vs
  HEAD: branch 266–469ms user, HEAD 218–516ms user). A pre-change full run at 10:15 on the
  239-test tree passed 239/239 at default concurrency.
- Mutation teeth【代码实证】: reverting `modules.mjs` + `scripts.mjs` to HEAD made 12 targeted
  tests red (all new conflict tests except same-type sharing/meta isolation, all bridge tests,
  both source-phase attrs tests; transitive assertion tightened to require the conflict message
  because pre-fix it failed on a missing-`default` link error with matching phase/importer).
  Round 2: the post-dispose bridge test fails against the pre-guard behavior (the probe's
  fetch/evaluate resurrection), and both failed-record claim-ordering tests pass on the
  round-1 claim code, locking its ordering in.
- Hygiene: `hygiene.test.mjs` green (12 src files, zero `node:` imports, LF endings, exports
  unchanged).
- Line-number note: M688 §2/§3 text cites legacy spots (`scripts.mjs:1889`, `scripts.mjs:1251`/
  `1343`); after M688+M702 the classic raw-eval call is at `scripts.mjs:1993` and
  `prepareModuleRecord`/`loadDynamicModuleNow` at `scripts.mjs:1360`/`1456`.

## 7. Self-review

1. Mission mapping: fixed remaining localized M688 gaps S1 + A12 with focused tests, extended the
   evaluator contract for E10, documented A8/T2/T3/async residuals; no cross-scope file touched.
2. Backward compatibility: valid inputs keep identical transforms/metadata/fetch counts; only
   previously-accepted invalid inputs now fail (`import source ... with {}`/`assert {}`) and
   previously-silent conflicting attribute requests now throw structured errors; no signature,
   error-code or phase changes for non-conflicting graphs.
3. Anti-quadratic: dedup key and type claim are O(1) per edge; bridge reuses the existing
   serialized dynamic-import queue; no new scans.
4. Docs: `modules.mjs` and `scripts.mjs` headers updated for source-attribute rejection,
   dedup-by-type/conflict rejection and the classic bridge contract.
5. Cleanliness: probe scripts/fixtures deleted; only source, tests and this report committed.
