# M621 — Air compiler rule table to StyleResolver adapter: research report

Scope audited: `audit/tools/air-compiler/` (producer) vs
`audit/src/air-style/resolver.mjs` `setRules` + `selector.mjs` (consumer).
No production caller currently wires `extractRulesFromPage` into
`StyleResolver`; `audit/src/air-assembly/assembly.mjs:463-475` feeds
`compileCssTextsToRules` output (already `{selector, declarations, media,
order}` shaped) directly. The adapter below is the missing bridge for the
offline-compiled path (AIR1 `STYLE_RULES` segment).

## Confirmed gaps (empirically reproduced, Node 20)

Direct pass `resolver.setRules(extractRulesFromPage(...).rules)` silently
drops every rule: `.card{color:#112233}` resolved to `(0,0,0,1)` instead of
`(17/255, 34/255, 51/255, 1)`. Causes, in order:

| # | Gap | Producer (file:line) | Consumer expectation | Severity | Fixable in scope |
|---|-----|----------------------|----------------------|----------|------------------|
| G1 | Rule has `selectorKey`/`selectorAst`, no `selector`. `setRules` reads `rule.selector` (resolver.mjs:2468); undefined AST yields zero complexes (resolver.mjs:2473, 2381-2389), rule silently dropped. | css-extract.mjs:495-504 | string `selector` or runtime AST | critical | yes — emit `selector: selectorKey` (canonical serialization, css-extract.mjs:497) |
| G2 | Compiler AST uses `type` discriminators (`selectorList/complexSelector/compoundSelector`, parts with `name`/`arg`); runtime AST uses `kind` (`list/complex/compound`, `parts[].simples[]`, per-simple `specificity`, uppercase type names, `pseudoElement` lifted to complex). `astComplexList` returns `[]` for compiler ASTs. | selector-compile.mjs:263,369,759 | selector.mjs:425,472,512 shapes | critical | yes — prefer string path (G1); structural conversion only if object AST is ever passed, guarded by runtime support matrix below |
| G3 | Declarations carry `{prop, raw, important, kind, normalized}`; `normalizeDeclarations` reads `item.value` (resolver.mjs:713) → `undefined` → every declaration dropped even if selector fixed. | css-extract.mjs:482-488 | `{prop, value, important}` | critical | yes — `value: raw` (plus `!important` suffix rebuild, see below) |
| G4 | `kind:'color'` normalized channels are 0-255 ints (`{r:17,...}`, css-compile.test.mjs:661); runtime `parseColor` returns 0-1 floats (values.mjs:109,201) and the StyleRecord stores floats. Feeding `normalized` through verbatim would corrupt colors 255x. | selector-compile.mjs:1320-1496 | 0-1 floats | high | yes — adapter converts 0-255 → 0-1 when emitting color objects; default path emits `raw` text so runtime re-parses (lossless) |
| G5 | Compiler kinds `enum/length/unit/shorthand/string/other` have no resolver counterpart; `normalized` is display-only. Resolver consumes CSS text only. | selector-compile.mjs:1741-1824 | CSS text value | high | yes — `raw` is the faithful carrier for every kind; `normalized` never substituted except G4 |
| G6 | `media` is an object `{minWidth,...}` or null (css-extract.mjs:500). Runtime `matchesMedia` accepts both string and object (resolver.mjs:502-514) — compatible as-is. | css-extract.mjs:500 | string \| object | none | n/a (pass through; assert in tests) |
| G7 | `supports`/`container` strings (css-extract.mjs:500-501) have no slot in `setRules`; runtime ignores unknown rule fields. Conditions are silently lost. | css-extract.mjs:500-501 | — | medium | partial — adapter preserves them as documented metadata fields; evaluation belongs to a runtime (`air-style`) mission, out of scope here |
| G8 | Compiler rejects pseudo-elements (`a::before` parse error, css-compile.test.mjs:691) while runtime supports them (selector.mjs:346-360, resolver pseudo side table). Compiler-emitted rules never carry pseudo-elements, so no loss today; string path keeps parity. | selector-compile.mjs:457 | runtime pseudo rules | low | documented; no code needed |
| G9 | Compiler accepts constructs the runtime matcher rejects or never matches: `:is/:where/:has/:lang/:dir/:nth-*:of`, namespaces, `|=`/attr ops beyond runtime set, most simple pseudos (runtime `matchSimple` default → false, selector.mjs:776). Passing `selectorKey` strings to `setRules` makes `setRules` throw `SelectorError` for the whole batch (no per-rule recovery in resolver.mjs:2468). | selector-compile.mjs:21-32,457-518 | selector.mjs grammar | high | yes — adapter validates each selectorKey against runtime `parseSelectorList` (import from `src/air-style/selector.mjs`) and skips+records unsupported rules instead of throwing; fail-open alternative (catch in caller) rejected |
| G10 | Runtime `parseColor` has no `hsl()/hsla()`, `lab()/lch()/oklch()/color()` support (values.mjs:185-203) although the compiler normalizes all of them to sRGB bytes. `hsl(120,100%,25%)` compiled `normalized={0,128,0,1}` but runtime resolves color to opaque black. | selector-compile.mjs:1440-1496,1718-1732 vs values.mjs:185-203 | — | high | yes for bridge: when `kind:'color'` and raw uses a runtime-unsupported function, emit `rgb(r,g,b)`/`rgba(...)` text built from ÷255 channels (documented lossy-to-8bit, gamut already clamped). Root fix (hsl in runtime `parseColor`) is an `air-style` mission — follow-up |

Also: `order` already matches (css-extract.mjs:502 → resolver.mjs:2470);
`specificity` on the rule is ignored by `setRules` (recomputed from AST),
harmless. `important` boolean exists on both sides; runtime also accepts
`!important` in the value text (resolver.mjs:620-629), so the adapter
re-appends ` !important` to `raw` for exact fidelity when `important` is
true and raw lacks it (compiler strips it, selector-compile.mjs:1759).

## Decision

Implement `audit/tools/air-compiler/rule-adapter.mjs` (additive, zero
`node:` imports, no existing signature changed):

- `adaptCompilerRulesToResolver(rules)` → `{ rules, skipped, stats }`:
  per rule emits `{ selector, declarations:[{prop,value,important}],
  media, order, supports, container }`; validates selectors with runtime
  `parseSelectorList`, skipping unsupported ones into `skipped` records
  (`{selectorKey, reason, order}`) instead of throwing. Color declarations
  whose raw function is runtime-unsupported are rewritten to `rgb()/rgba()`
  from ÷255 `normalized` channels; all other declarations use `raw`.
- `adaptExtractorResult(result)` convenience wrapper (throws TypeError on
  malformed input, mirroring extractor style).

Runtime-unsupported detection is by function name (`hsl|hsla|lab|lch|
oklch|oklab|color(|color-mix(`), not by importing runtime `parseColor`,
keeping the tools layer decoupled; the set is documented in the header.

## Follow-ups (out of scope)

- Runtime `parseColor` hsl/oklch/lab support (`air-style` mission).
- `supports`/`container` evaluation in resolver (G7).
- Structural AST conversion compiler→runtime (only if a caller passes
  `selectorAst` objects; string path is sufficient and canonical).
- Assembly wiring `extractRulesFromPage → adapter → setRules` (caller mission).
