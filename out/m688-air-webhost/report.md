# M688 — Air webhost remaining ESM gaps from M672 report

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m688-air-webhost/**`.
Baseline: `node --test test/air-webhost/*.test.mjs` → 223 pass / 0 fail, exit 0 (Node v24.15.0). Method: read `modules.mjs` (2517) + `scripts.mjs` (2007) + M672/M663/M642 reports + all tests; two throwaway probe rounds (deleted) ran the host via a real `vm` evaluator vs native Node ESM oracle files. Labels: 【代码实证】= executed probe (no browser); 【估算/推断】= analytical. Severity: high/medium/low = common-fail / edge-fail-or-wrong-phase / narrow-or-diagnostics.

## 1. Overview

| Area | Verdict | Severity | Fixable in scope |
| ---- | ------- | -------- | ---------------- |
| Module error propagation | Mostly verified; cached **source** failures kept first importer attribution — FIXED (E9). Classic-script `import()` escapes host (E10, open) | medium / medium | E9 yes (fixed); E10 no (evaluator contract) |
| Source phase edges | M672 core verified (template form, binding named `source`, `.json` target). Empty `with {}` on source import accepted, native rejects (S1) | low | yes, deferred (see §3) |
| Import attributes | Verified: newline `with`, string keys, `assert`, dup keys (rejected), escapes, query `.json`, namespace re-export, invalid JSON. Duplicate `with` clause accepted — FIXED (A4). Dynamic extra keys ignored (A8); same-URL type conflict silent (A12) | low / medium | A4 yes (fixed); A8/A12 no (documented) |
| Top-level await interplay | Detection correct incl. template/computed keys; source+TLA compose; dynamic self-import during suspension and cyclic-TLA snapshot reads are documented limitations | low | no (graph settling already tracked) |

## 2. Module error propagation

Verified correct 【代码实证】: transitive static throw → `MODULE_EVALUATE_ERROR`/`module-evaluate`
naming leaf + entry importer (E1r); dependency TLA rejection → same phase (E2); entry TLA rejection
→ classic `evaluate`/`SCRIPT_EVALUATION_ERROR` (E3); dynamic transitive throw rejects with leaf
message + `cause` (E4r); non-Error throws keep raw `cause` (`42`, E5); cached dependency failure
re-attributed per entry, one fetch (E6); transitive 404 → `module-load` (E7); transitive link
error → `module-syntax` naming intermediate importer (E8); dependency-internal dynamic-import 404
catches structured error with correct `importerUrl` = dependency (E11).

- **E9 — cached source failures kept the first importer's attribution — FIXED (low).** `loadSourceModuleObject` (`scripts.mjs:704-740`) returned the single cached promise for every caller, so the second entry's `import.source("./missing.wasm")` rejected with the first entry's message/`importerUrl`/`specifier` (S6). Fix: cache the rejection on the entry (`entry.error`); repeat callers with different specifier/importer get a fresh structured error rebuilt from the cached `cause` (same code/name, one fetch). Static source edges keep the graph-prep path/phases unchanged.
- **E10 — classic-script `import()` escapes the host runner (medium, OPEN).**
A classic (non-module) script calling `import("./x")` is passed raw to the evaluator
(`scripts.mjs:1889` `evaluateRawCode`); with a `vm.Script` evaluator lacking
`importModuleDynamically` the host process dies with uncaught
`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` — no `reportError` record, no summary, later scripts and
lifecycle never run. Root cause is the injected-evaluator contract ("No eval / new Function /
dynamic import here: the evaluator is always injected", `scripts.mjs:128`): the host cannot
supply the dynamic-import callback. Follow-up scope: evaluator contract extension (optional
`importModuleDynamically` bridge in `host.mjs` default evaluator + structured rejection), not
localized in `modules.mjs`/`scripts.mjs`.

## 3. Source phase edges

Verified 【代码实证】: `import.source` in a template interpolation returns a Promise (S7, stringifies `[object Promise]` as native); binding named `source` (S3) parses as source import; static source import of `.json` fails `module-syntax` pre-evaluation (S5, one source fetch); source+TLA compose (T4r).
- **S1 — empty `with {}` accepted on static source imports (low, deferred).** `import source w from "./lib.wasm" with {}` transforms OK; native rejects (`Unexpected token 'with'`). M672 guard (`modules.mjs:1804-1809`) only fires when `attributeType !== null`. No wrong-value risk and M672 locked the leniency; one-line tightening deferred.

## 4. Import attributes

Verified 【代码实证】: newline before `with` attaches (A1, matches native); string key `"type"`
(A2); legacy `assert` (A3); duplicate keys rejected (A5, matches native dup-key SyntaxError);
escaped value `"js\u006fn"` decoded then rejected as unsupported (A10); `.json` inference with
query string (A11); `export * as ns from "./d.json" with {type:"json"}` works (A6); invalid JSON
side-effect import → `module-syntax` before entry evaluation (A7); dynamic `{with/assert}` json
on `.js` already rejects `TypeError`/`MODULE_SYNTAX_ERROR` (M642, re-verified natively).
- **A4 — duplicate `with` clause silently accepted — FIXED (low).**
`import d from "./d.json" with {} with {};` transformed fine (second clause left as dead tokens
that happen to parse as a `with` statement head). Native: `SyntaxError: Unexpected token 'with'`.
Fix (`modules.mjs`, all three declaration parsers): after `parseImportAttributes`, if a clause was
consumed and the next token is again `with`/`assert` + `{` (same template), throw
`MODULE_SYNTAX_ERROR` at transform time.
- **A8 — dynamic-import unknown attribute keys ignored (low, documented).**
`import("./d.json", {with:{type:"json", other:"x"}})` resolves; native Node rejects
(`Import attribute "other" ... is not supported`). Browsers ignore unknown keys (forward-compat
attributes such as `initiator` rely on this), so the host's leniency is defensible; no change.
- **A12 — same-URL attribute-type conflict silently resolved (medium, documented).**
Module cache is keyed by URL only: JS-then-dynamic-json (`import("./m.js",{with:{type:"json"}})`
after static JS import) returns the JS namespace ignoring the json request; json-then-JS reuses
the JSON record (`v2 = 9` without the JS module's `v` export semantics). Native rejects the
conflicting request with `ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE`. Fix needs cache keying (or a
recorded `attributeType` conflict check in `prepareModuleRecord`/`loadDynamicModuleNow`,
`scripts.mjs:1251`/`1343`) — graph-level, deferred follow-up `fix/air-webhost-attr-conflict`.

## 5. Top-level await interplay

Verified 【代码实证】: detection over template interpolations (T1a), computed object keys (T1f),
async-arrow bodies (T1e, harmless over-detection: wrapper async either way), member access
`o.await` (T1c, not flagged), class field `await = 1` (T1d, not flagged), sync-function `await`
(T1g, not flagged → evaluator syntax error as native), string contents (T1h). Object-literal key
`{ await: 1 }` flags TLA (T1b, harmless over-detection, wrapper async). Source+TLA compose (§3).
- **T2 — dynamic self-import during TLA suspension (low, documented).**
`import("./a.js")` from inside `a.js` while `a` is suspended at TLA: host serializes the call and
resolves after `a` settles with final values (probe T2: `vAtP` undefined during, `42` after).
Native equivalent deadlocks (`Detected unsettled top-level await` in oracle). Host behavior is
strictly safer; divergence is benign and documented here.
- **T3 — cyclic TLA snapshot reads (medium, already tracked).**
Reading an unfinished cyclic exporter's binding at top level observes `undefined`
(`modules.mjs:115-118` documented snapshot limitation; M642 §3 / M663 §4 follow-up
`feat/air-webhost-cyclic-tla`). Needs graph settling; unchanged.

## 6. Self-review

1. Mission mapping: report at `audit/out/m688-air-webhost/report.md` (this file, ≤120 lines);
localized fixes A4 + E9 with focused tests in `test/air-webhost/esm-gaps.test.mjs`; remaining
items documented with follow-up scopes; directed tests green with real exit codes; Conventional
Commit with `(Refs: M688)`.
2. Edge matrix: A4 — dup `with` on static import + named re-export + star re-export, single-clause guards, dup keys still rejected. E9 — two entries dynamic `import.source` missing Wasm (per-caller attribution, one fetch), static phase unchanged.
3. Anti-quadratic: A4 check is O(1) token peeks in existing parsers; E9 re-attribution is O(1)
per repeat caller (message rebuild only on cache hit with differing attribution). No new scans.
4. Backward compat: no signature/code/message changes for valid inputs; only previously-accepted
invalid syntax (A4) now throws at transform time, and repeat source-failure rejections gain
correct per-caller attribution (same code/name/`cause`, same fetch count). 223 pre-existing tests
must stay green unmodified.
5. Mutation teeth: A4 guard removed → new tests red; E9 re-attribution bypassed (return cached
promise) → new tests red. Verified by apply/run/restore cycle before commit.
6. Headers: `modules.mjs`/`scripts.mjs` headers updated for dup-clause rejection and cached
source-failure attribution wording where they claim attribute/error semantics.
7. Hygiene: scope-only files, LF, zero `node:` imports in src (hygiene test), probe files and
oracle fixtures deleted before commit, no build outputs staged.
