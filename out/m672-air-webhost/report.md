# M672 — Air webhost followups from M663 report

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m672-air-webhost/**`.
Baseline: `node --test test/air-webhost/*.test.mjs` → 208 pass / 0 fail, exit 0 (Node v24.15.0).
Method: read `modules.mjs` (2297 lines pre-fix) and `scripts.mjs` (1799 lines pre-fix) plus all air-webhost tests and M663 (`out/m663-air-webhost/report.md`) / M642 reports; ran V8-native ESM oracle differential probes (`data:text/javascript` dynamic `import()` vs `transformModuleSource` + host `runScripts` through real `vm`), plus TC39 `proposal-source-phase-imports` Stage 3 `spec.emu` and README. Probe scripts under `out/m672-air-webhost/` were temporary and deleted before commit; pure Node 20+ only, no browser / cargo / npm install.
Labels: 【代码实证】 = verified by code or executed probe on Node v24.15.0 (no browser dynamic reproduction); 【估算/推断】 = analytical.
Severity: high = valid code silently escapes host loader/runtime or common syntax fails; medium = valid edge syntax fails or wrong error phase; low = narrow edge/diagnostics.

## 1. Named areas overview

| Area | Verdict | Severity | Fixable in scope |
| ---- | ------- | -------- | ---------------- |
| Private fields/methods/accessors, `#x in obj` | No gap found (138 fixed + 600 randomized + targeted shapes match native ESM) | — | — |
| Static blocks (`static {}`, `var` scoping, nested braces/regex, ASI after `static`) | No gap found (same oracle matrix) | — | — |
| Optional catch binding (`catch {}`, var hoisting, regex/division after `catch {}`) | No gap found (same oracle matrix) | — | — |
| Regex flags (`dgimsuy`, `v` sets, char classes with `/`, division vs regex) | No gap found for valid patterns (M663 noted invalid `u`+`v` and unescaped `/` probes fail natively too) | — | — |
| Source phase handling: TC39 Source Phase Imports (`import source`, `import.source()`) | **Confirmed gaps G1–G4 — FIXED**; error phase taxonomy verified (G5, no change needed) | high / medium | yes (fixed in scope) |

## 2. Verified-correct areas (no code change)

All 【代码实证】 (pure Node `vm` oracle, no browser run):
- Private fields/methods/static accessors and `#x in obj` brand checks, including names colliding with keywords (`#import`, `#export`, `#static`, `#await`, `#yield`, `#constructor`), `import.meta` / dynamic `import()` inside field initializers, and static blocks that reference them.
- Static blocks: newline between `static` and `{`, `var` scoped to the static block (nested blocks/loops/switch/try/catch `var` inside a static block correctly not exported as module bindings), nested classes with static blocks, regexes/strings containing `{`/`}`/`export`, method named `static` after a static block, computed class keys with TLA before a static block.
- Optional catch binding: `catch {}` with comments/newlines, `var` hoisting out of `catch {}` and `try {}`, regex literal on the line after `catch {}` (`stmtEndRegex` handling), division after a `try/catch {}` function, `finally` following `catch {}`.
- Regex flags `dgimsuvy`: named groups + `d` indices, `v` set intersection / `\q{...}` strings (with valid character escapes), char classes containing `/`, division vs regex across line breaks and after control/function/class braces.

## 3. Source-phase import gaps and fixes (all 【代码实证】)

TC39 `proposal-source-phase-imports` Stage 3 semantics used as oracle:
- Static form is only `import source ImportedBinding FromClause` (no `{ a }`, `* as ns`, or `with`/`assert` attributes). `import source from "x"` is an ordinary default import whose local name is `source`; `import source from from "x"` is a source import binding `from` (verified against Node 24 V8).
- Dynamic form is `import.source(AssignmentExpression)` with exactly one non-spread argument: no spread, trailing comma, second options argument, `?.(`, bare `import.source`, or `new import.source` (all SyntaxError in V8 24; `import.source` spec grammar in `spec.emu`). Newlines around `.`, `source`, `(` are allowed. `import.source(...).then(...)` is valid.
- Runtime: `~single~` load type — target is fetched/compiled only; dependencies are NOT loaded, target is NOT linked or evaluated. Source object is cached per module (`[[ModuleSource]]`, a `WebAssembly.Module` for Wasm). For module kinds without a source object (ordinary JS and JSON module records in this spec and V8), source import fails with `SyntaxError` (static: link-time throw before evaluation; dynamic: Promise rejection).

Pre-fix gaps in `src/air-webhost/`:

- **G1 — `import.source(...)` escaped the host loader and module runtime (HIGH, FIXED).**
  `scanModuleSyntax` (`modules.mjs` pre-fix `:1173-1181`) only matched `.meta`, so pure `import.source("./x.wasm")` returned passthrough (`:1337-1339`) with raw `import.source(...)` intact; with an `export` it wrapped raw `import.source(...)` unchanged. `detectModuleImportsExports` (`:1255-1272`) returned `null` for pure `import.source(...)`.
  Probe through `createAirWebHost().runScripts` + `vm` evaluator before fix: `import.source("./dep.js")` gave `summary.failed: 0`, `loaded: []` (zero `loadBytes` calls), and rejected asynchronously with raw `TypeError: A dynamic import callback was not specified` (V8 native loader bypassing host URL resolution, `loadBytes`, module cache and `MODULE_*` error contract). `allowDynamicImport: false` also failed to guard it. Malformed shapes (`import.source;`, `import.source(a, b)`, `import.source(...x)`) leaked raw SyntaxErrors at classic `evaluate` phase (`SCRIPT_EVALUATION_ERROR`).

- **G2 — Static `import source x from "./m.wasm"` rejected (MEDIUM, FIXED).**
  Pre-fix `parseImportDeclaration` (`modules.mjs:1587-1624`) treated `source` as a default-binding local name and required `from` at `:1606`, throwing `MODULE_SYNTAX_ERROR: expected "from" in import declaration` before any fetch. Tokenizer statement tracking (`importDefault`, pre-fix `:532-535`) also lacked source-import phases, which would have mislexed a newline `/re/` after the specifier as division.

- **G3 — No source-phase loader/runtime path (MEDIUM, FIXED).**
  Pre-fix `scripts.mjs` only had evaluation-phase loading (`visitModuleGraph`, `evaluateModuleGraph`) and `slot` only exposed `imports`, `dynamicImport`, `resolveMeta` (`scripts.mjs:1280-1286`). Naively binding via `default` export would have evaluated target JS bodies and failed link checks for `default`-less Wasm modules.

- **G4 — Non-Wasm source imports lacked native SyntaxError semantics and cached module failures polluted phase (MEDIUM, FIXED).**
  Source requests now resolve separately from evaluation records so a failed source load never poisons or gets confused with evaluation-phase evaluation.

### Implemented fix (in `audit/src/air-webhost/modules.mjs` and `scripts.mjs`)

1. `modules.mjs` tokenizer & statement tracking (`:554`, `:663`):
   - Added `importSourceKeyword` / `importSourceAfterFrom` / `importSourceBinding` ASI tracking states and punct handling so `import source m from "..."` and `import source from "..."` both complete statement tracking at the specifier string; a newline `/re/` after either lexes as a regex literal (covered by test).
2. `modules.mjs` detection, validation & rewriting:
   - `scanModuleSyntax` (`:1205`) collects `sourceImportRefs` for `import . source` (skipping `memberName`, `isAfterDot`, `#import`), sets `hasSourceImport` so `transformModuleSource` never passes it through.
   - `scanSourceImportCalls` (`:1261`) validates every `import.source` reference in O(n) total work using per-`templateId` token streams, precomputed bracket matching and index lookup (nested `import.source(import.source(...))` is linear, ~36 ms for 3000 nested calls locally). Enforces single non-spread argument (rejects empty, `,` at top level, `...`, trailing `,`, `?.(`, non-`(` after `import.source`, `new import.source`). Malformed calls throw `MODULE_SYNTAX_ERROR` at transform time (`module-syntax` in host) before any module executes.
   - Valid `import.source` occurrences (including inside functions, templates `${}`, `export default`) rewrite only the `import.source` token span to `uniqueName('__airSourceImport')`; the `(expr)` argument expression is left verbatim so native JS evaluation order and `ToString` timing apply.
   - `parseImportDeclaration` (`:1747`) parses `import source <binding> from "<spec>"` (excluding `import source from "<spec>"` default imports and `,` default+named imports), rejects reserved-word bindings (`await`, `let`, `yield`, `get`, `static`, `async`, `of`, etc.), multi-bindings, `{ }`/`* as` clauses and `with`/`assert` attributes. Source imports record `phase: 'source'` on `imports` and `dependencies` items (`imported: 'source'` in `bindings`) and emit `const local = __airSourceImports[url];` pre-binds without `refreshImports` (immutable source object). Duplicate local bindings still conflict via `boundLocals` / `registerDeclaration`.
   - R1 correction (review `p2-5items`): `RESERVED_IMPORT_SOURCE_LOCALS` aligned to Node v24.15.0 V8 oracle — `as` accepted as a binding name; `async`, `arguments`, `eval` (strict mode), `accessor`, `using` rejected. The source-import trailing-comma guard no longer requires same-line: a comma after the specifier on the next line now throws `MODULE_SYNTAX_ERROR` at transform time instead of emitting invalid generated code (native V8 rejects with `Unexpected token ','`). Newline `with`/`assert` after a source-import specifier remains rejected (ASI does not attach attributes across line breaks), locked by test.
   - `allowDynamicImport: false` now also rejects `import.source(...)` with `MODULE_DYNAMIC_IMPORT_UNSUPPORTED` (message `Unsupported dynamic import.source() in module ...`); ordinary `import()` message text kept byte-identical for existing assertions.
   - Additive result field `usesSourceImport` (present and `false` on `passthroughResult` too); `dynamicImportCount` / `usesDynamicImport` remain dedicated to `import()`. `detectModuleImportsExports` (`:1399`) reports `import.source` as `{ construct: 'import', detail: 'dynamic import' }`.
3. `scripts.mjs` source loader & cache:
   - `sourceModuleCache` (`Map` keyed by resolved URL, per `runScripts` call) stores `{ state, value, promise }` so concurrent source imports share one fetch and one `WebAssembly.Module`, successes and failures are cached refetch-free within a run, and a new `runScripts` call starts fresh.
   - `fetchSourceModuleBytes` calls existing `loadBytes` with `meta.phase = 'source'` (plus existing meta fields), supports Response-like objects via `arrayBuffer()` (falling back to `text()`), and converts Uint8Array/ArrayBuffer/views/arrays/strings into `Uint8Array` bytes without lossy UTF-8 decoding of Wasm binary. Transport errors map to `MODULE_LOAD_ERROR` with `cause`.
   - `loadSourceModuleObject` (`:704`) recognizes Wasm targets by `.wasm` pathname (ignoring query/hash, case-insensitive) or `content-type` containing `application/wasm`, compiles via `new WebAssembly.Module(bytes)` guarded for missing `WebAssembly`, and caches the single `WebAssembly.Module`. It never calls `visitModuleGraph`, `evaluateRecord` or `WebAssembly.Instance`. Non-Wasm targets throw a `SyntaxError` (`name = 'SyntaxError'`, `code = MODULE_SYNTAX_ERROR`, `__airModuleError = true`). Invalid Wasm bytes throw `MODULE_SYNTAX_ERROR` preserving the `CompileError` as `cause`.
   - `visitModuleGraph` handles `edge.phase === 'source'` by awaiting `loadSourceModuleObject` and `continue` (skipping dependency graph loading); source failures abort graph preparation before any module evaluates, mapped through existing `moduleFailurePhase` (`scripts.mjs:352`) to `module-load` / `module-syntax` / `module-resolve` with `entryUrl` attribution via `failureAttributedToEntry`.
   - `evaluateRecord` skips `phase === 'source'` edges in dependency evaluation and `importsMap`, builds `sourceImportsMap` from the fulfilled `sourceModuleCache` entries and exposes `slot.sourceImport` (calling `loadDynamicSourceModule`, `:742`, which guards `ToString` and `resolveModuleSpecifier` into structured `MODULE_IMPORT_UNRESOLVED` rejects) and `slot.sourceImports`.
   - `dependencyOrderOf` skips source edges so `entry.dependencies` continues to list only evaluation dependencies; `importMetadataOf` preserves `phase: 'source'` on source import metadata while leaving ordinary import objects' key sets unchanged.

## 4. Error `phase` handling cross-check (G5 — verified correct, no code change)

`moduleFailurePhase` (`scripts.mjs:352`) and `reportModuleFailure` (`:1747`) map all error classes to their documented phases (`scripts.mjs:107-121` header): load failure → `module-load` / `MODULE_LOAD_ERROR` (direct external `<script type="module" src>` own load failure → `load` / `SCRIPT_LOAD_ERROR`), resolve failure → `module-resolve` / `MODULE_IMPORT_UNRESOLVED`, transform/attribute/link syntax → `module-syntax` / `MODULE_SYNTAX_ERROR`, dependency evaluation throw → `module-evaluate` / `MODULE_EVALUATE_ERROR`, entry's own evaluation throw → `evaluate` / `SCRIPT_EVALUATION_ERROR`. Probes of static/dynamic/JSON/cached failure combinations all matched these contracts and existing tests.

## 5. Still-open items outside this fix's scope

- Cyclic top-level-await settling (M663 §4, medium) and completion-order `async` scripts (M663 §4, medium) — scheduler/graph-level changes, not localized; unchanged from M642/M663 follow-ups.
- Transitive dynamic-import attribution names entry context rather than intermediate importer (M663 §4, low diagnostics).
- TC39 `ModuleSource` for JS source text (compartments follow-up proposal, not in Stage 3 spec) and Wasm source instantiation/linking of Wasm imports (belongs to user-land `WebAssembly.instantiate` after source import).
- `import defer` / `import.defer` (deferred evaluation phase proposal, not supported by V8 24 and out of scope).

## 6. Self-review

1. Mission mapping: report written at `audit/out/m672-air-webhost/report.md` (this file, ≤120 lines); localized source-phase fix implemented with 15 focused unit tests in `test/air-webhost/source-phase.test.mjs`; verified areas documented; directed tests green with real exit codes; scoped Conventional Commit with `Refs: M672`.
2. Edge matrix: `import.source` pure/function/template/`export default`/newline/comment forms; false friends (`o.import.source`, `class { import() }`, `#import`, strings/regexes/comments/templates); valid single-arg expressions incl. nested comma/sequence in parens/objects/arrays/nested `import.source`; invalid args (`()`, 2 args, trailing comma, spread, `.call`, bare `import.source`, `?.(`, `new`); `import source x from` vs `import source from` vs `import source from from` vs `import source, { x } from`; reserved binding names; attributes on source import; duplicate bindings; ASI regex after `import source ... from`; Wasm static/dynamic/export-reexport, dedup concurrent & sequential, failure cache & re-run freshness, single-load (no deps fetched/evaluated, no JS side effects), non-Wasm SyntaxError (dynamic reject & static link fail before dep evaluation), resolve/load/syntax failure phases, throwing `toString`, Response-like `arrayBuffer` + MIME, Compose with TLA + private fields + static block + optional catch + `v` regex flag.
3. Anti-quadratic: `scanSourceImportCalls` groups tokens by `templateId` and precomputes bracket close indices once (`Map` lookups, O(1) per token), jumps nested bracket groups without re-scanning, and looks up positions in a `Map` — linear in token count (3000 nested `import.source` calls transform in ~36 ms). Runtime source lookup is `Map.get` per URL.
4. Backward compatibility: no exported function signatures changed; `MODULE_ERROR_CODES` unchanged; ordinary `import()` result fields, `dynamicImportCount`, `usesDynamicImport`, `entry.imports` and `entry.dependencies` object shapes and error message text unchanged (verified: 208 pre-existing tests green unmodified); `allowDynamicImport: false` now also covers `import.source` (closing a bypass). All changes additive.
5. Mutation teeth (5 mutations applied individually, suite run, restored): disabling `import.source` scan in `scanModuleSyntax` → 9 new tests red (exit 1); disabling static source branch in `parseImportDeclaration` → 7 red; treating Wasm as non-Wasm in source loader → 7 red; ignoring source edges in `visitModuleGraph` → 5 red; disabling `sourceModuleCache` lookup → 1 red (dedup test). Restored source re-verified green.
6. Headers: updated both `modules.mjs` and `scripts.mjs` file headers with source-phase grammar, attributes rule, single-load/Wasm-only source semantics, cache and error phase mapping.
7. Hygiene: only scope files touched (`src/air-webhost/{modules,scripts}.mjs`, `test/air-webhost/source-phase.test.mjs`, `out/m672-air-webhost/report.md`), LF line endings, zero `node:` imports in `src/` (hygiene test green), no `eval`/`new Function` in src, temporary probe files deleted.
8. R1 re-review fixes: reserved-binding set and newline-comma guard corrected against the V8 oracle (see §3 item 2); directed suite re-run green — `node --test test/air-webhost/*.test.mjs` → 223 pass / 0 fail, exit 0 (Node v24.15.0, worktree `wt-672`).
