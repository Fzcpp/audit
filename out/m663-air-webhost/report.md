# M663 — Air webhost modern syntax and module gap study

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m663-air-webhost/**`.
Prior state: M642 report (`out/m642-air-webhost/report.md`) closed TLA, JSON edges,
`defer`/`async` precedence; left open cyclic-TLA settling, completion-order `async`,
import maps. Baseline here: 199 pass / 0 fail, exit 0 (Node v24.15.0).
Method: read `modules.mjs` (2272 lines) + `scripts.mjs` (1790) + all air-webhost tests;
5 throwaway probes (deleted before commit) checked transform output and host runs
through a real `vm` evaluator against native semantics.
**FIXED** = localized fix in scope with tests. Severity: high = common valid code
fails; medium = valid edge code fails; low = narrow edge/diagnostics.

## 1. Members named `import` misread as dynamic `import()` — FIXED (medium)

`scanModuleSyntax` counted any `import` ident followed by `(` as a dynamic import
(`modules.mjs:1158` pre-fix), excluding only `.import`/`?.import` via `isAfterDot`.
Probes confirmed the definition site itself is rewritten:
`class C { import() { return 4; } }` and `{ import(x) { return x; } }` became
`__airDynamicImport(...)` methods, so `new C().import()` threw
`"(intermediate value).import is not a function"`; `get import()` accessors were
renamed too, silently returning `undefined` through the export getter
(`{v: undefined}` instead of 9). `detectModuleImportsExports` (`modules.mjs:1243`
pre-fix) had the same flaw, reporting `dynamic import` for these members.
`#import()` was renamed consistently (definition + call), so it ran, but was also
miscounted as a dynamic import.
Fix (`src/air-webhost/modules.mjs`): the tokenizer now tags idents sitting in
class/object member-name position with `memberName` (member frame at
start/afterMember, after a `get`/`set`/`async`/`static`/`*`/`#` modifier, first
member after a method/static-block close, or the ASI second-name case in class
bodies); `scanModuleSyntax` and `detectModuleImportsExports` skip `memberName`
tokens and `import` preceded by a `#` punct. Real `import(...)` calls still
rewrite and run, including beside an `import`-named method. Tokenizer cost stays
O(1) per ident (one frame lookup, only for `import`/`export` values).
Tests: `test/air-webhost/modern-syntax.test.mjs` (8 tests).

## 2. Throwing dynamic-import specifier conversion leaked a raw Error — FIXED (low)

`loadDynamicModuleNow` called `String(specifier)` outside any guard
(`scripts.mjs:1146` pre-fix). An object whose `toString` getter throws rejected
with a bare `Error` (`code: undefined`, no `__airModuleError`), breaking the
structured-error contract every sibling path honours.
Fix (`src/air-webhost/scripts.mjs`): wrap the conversion; failure rejects with
`createModuleError(MODULE_IMPORT_UNRESOLVED, ...)` carrying `importerUrl`,
`moduleUrl` and `cause`, before any fetch. Behaviour change is additive:
previously-raw throws now arrive structured; valid specifiers unchanged.
Test: throwing-specifier case in `modern-syntax.test.mjs`.

## 3. Verified correct — no code change

- Private fields/methods/accessors and `#x in obj` brand checks transform and
  evaluate correctly, including `static #make()` initializers.
- Static blocks: regex after `static {`, `var` scoped to the block (top-level
  `var inner = 1` survives `static { var inner = 4; }`, and `export { inner }`
  for a block-local still throws `Export 'inner' is not defined in module`),
  methods after a static block, static field named `static`.
- Optional catch binding (`catch {}`) with and without a following regex;
  `catch (e)` binding; division after a try/catch function.
- Regex flags: `dgimsuy` (named groups + indices), `v` (unicode sets), flags in
  `export default`, division-vs-regex after `)`. One probe initially combined
  `u`+`v` and failed natively in V8 too — test bug, not a loader gap.
- Module cache: static + dynamic imports of one URL fetch once, evaluate once,
  and return the identical namespace object; concurrent dynamic imports of a
  slow URL fetch once; load/syntax/evaluate failures are cached across
  static↔dynamic entries and across entries, refetch-free; a second
  `runScripts` call on the same host re-evaluates with a fresh cache (failure
  in run 1 does not poison run 2); duplicate external module tags evaluate once.
- Dynamic-import options with throwing `with`/`type` getters already reject as
  structured `TypeError`/`MODULE_SYNTAX_ERROR` with zero fetches (M642).

## 4. Open follow-ups (not localized in this scope)

- Cyclic top-level-await settling (M642 §3): importer evaluates against the
  placeholder namespace while a cycle member is suspended. Needs graph
  settling; severity medium. Follow-up `feat/air-webhost-cyclic-tla`.
- Completion-order `async` scripts (M642 §4): serial document-order execution
  only. Needs a parallel-fetch scheduler. Follow-up `feat/air-webhost-async-scripts`.
- Transitive dynamic-import attribution names the entry context, not the
  intermediate importer (leaf still named). Low, diagnostics only.

## 5. Self-review

1. Mission: report + localized fixes/tests for the named syntax areas and cache
   edges; verified areas documented; tests green; scoped commit (Refs: M663).
2. Edge matrix: `import`-named class/object methods, `static`/`async`/`*`/
   `get`/`#` variants, accessor-vs-call, member after field (ASI), real dynamic
   import beside a false friend, passthrough modules; private fields/accessors/
   brands; static-block var scoping + regex + trailing method; optional/bound
   catch + division; flags `d/gimsuy/v`; throwing specifier; cache identity,
   concurrency, failure reuse both directions, re-run freshness, duplicate tags.
3. Anti-quadratic: tagging is O(1) for `import`/`export` idents only (frame
   lookup); scan/detect remain single passes. No new scans.
4. Backward compat: member-named `import(` previously produced broken code or a
   spurious dynamic-import rewrite; now passes through/evaluates natively.
   Specifier throws: raw Error → structured `MODULE_IMPORT_UNRESOLVED` (additive).
   No signature, metadata or error-code changes for valid inputs.
5. Mutation teeth (each reverted, suite re-run, restored): removing the
   `memberName`/`#` exclusions → 3 new tests red (methods/accessors, detect
   probe, real-import-beside-method); removing the specifier guard → 1 new test
   red. Restored code: 208/208 pass.
6. Headers: `modules.mjs` header already documents member-position handling; no
   stale claims introduced. `scripts.mjs` header documents structured codes.
7. Hygiene: scope-only files, LF, zero `node:` imports in src (hygiene test
   green), probes deleted.

Directed tests after fixes: 208 pass / 0 fail, exit 0
(`node --test test/air-webhost/*.test.mjs` from the worktree audit dir,
Node v24.15.0; baseline 199).
