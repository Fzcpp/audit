# M597 Air compiler selector gap study and localized fixes

Scope: `tools/air-compiler/selector-compile.mjs`, `tools/air-compiler/css-extract.mjs`,
tests in `test/air-compiler/`. No direct callers outside the module's own tests were
found at baseline (`grep selector-compile|css-extract` hits only the module + tests);
the runtime consumer is `src/air-style/resolver.mjs` (separate AST, out of scope).

## Confirmed gaps at baseline (all reproduced by probe before fixing)

Severity key: H = rule dropped entirely at compile (visible styling loss);
M = value degraded to `other`/raw; L = cosmetic/edge.

| # | Gap | Baseline evidence | Severity | Fixable in scope |
|---|-----|-------------------|----------|------------------|
| 1 | `:is()` / `:where()` rejected (`selector-compile.mjs:30` FUNCTIONAL set lacks them; `:278` throws) | probe: `:is(.a,#b)`, `div:where(.a)` FAIL | H | Yes — complex-selector-list arg, `:where` specificity 0, `:is` max-of-args |
| 2 | `:has()` rejected | probe: `div:has(> .x)`, `div:has(.a,.b)` FAIL; also pinned as parse error in `css-compile.test.mjs` fake doc | H | Yes — relative-selector-list with leading-anchor (`> + ~`, implicit descendant ` `); nested `:has` rejected |
| 3 | `:nth-of-type` / `:nth-last-of-type` rejected | probe: `p:nth-of-type(2n)` FAIL | H | Yes — same An+B, class-level specificity |
| 4 | `of S` grammar in `:nth-*()` rejected | probe: `li:nth-child(2n of .x)` FAIL invalid An+B | H | Yes — top-level `of` keyword split; stored as `an-plus-b.of` (complex list) |
| 5 | `:lang()` / `:dir()` rejected | probe: `:lang(en)`, `:dir(rtl)` FAIL | H | Yes — `lang-list` (ident or string, comma list), `dir` restricted to ltr/rtl |
| 6 | Identifier escapes unsupported | probe: `.a\:b`, `#a\31 23`, `.\31 23`, `\--x` all FAIL at `\` | H | Yes — decode hex/single-char escapes into names; minimal re-escape on serialize so keys round-trip (`.a\:b`, `.\31 23` verified). `\~x` still fails: escape decoding to a non-identifier-start symbol is rejected at ident start — documented limit |
| 7 | Namespaces unsupported | probe: `*\|div`, `svg\|a`, `\|div`, `[svg\|href]` FAIL | H | Yes — `namespace` field (`''`/`'*'`/prefix) on type/universal/attr only; `[lang\|=...]` operator-vs-namespace disambiguated |
| 8 | MQ4 range media unsupported | probe: `(width >= 600px)`, `(600px <= width <= 900px)` -> unsupported | H (rule dropped fail-closed by extractor) | Yes — folded into min/max bounds (strict `<>` folded inclusive); non-px stays unsupported |
| 9 | `@supports` condition dropped | `css-extract.mjs:222` type-12 branch recursed with unchanged context; emitted rule had no condition | H (fail-open: rule applied unconditionally) | Yes (modelling) — emits `supports` text, nested `and`-combined; runtime evaluation is a follow-up |
| 10 | `@container` condition dropped | same, type-14/named container rules fell through transparently | H | Yes (modelling) — emits `container` text incl. container name; runtime evaluation follow-up |
| 11 | `oklch`/`oklab` (named in mission) + `lab`/`lch`/`color(srgb\|srgb-linear)` -> `other` | probe DECL all `other null` | M | Yes — CSS Color 4 conversions with gamut clamp; Oklab matrix matches in-tree `tools/state-baker/field-plan.mjs:410`; Lab D50 matrix verified against gray anchors (lab(50% 0 0) -> 119,119,119) |
| 12 | Modern length units (`svw`, `ch`, `vmin`, `in`, ...) -> `other` | probe: `10svw`, `2ch` -> other | M | Yes — `LENGTH_RE` extended to the resolver's `MARGIN_LENGTH_UNITS` set; values kept with original unit (see note) |
| 13 | `calc()`/`var()`/`min()`/`clamp()` -> `other` | probe: all `other null` | M (by design) | No code change: compile-time folding would need custom-property resolution + a length context the compiler lacks. `raw` is preserved and the runtime `air-style` evaluator owns calc/var — documented in JSDoc |

## Fixes implemented (all additive, backward compatible)

- Selector parser: escapes, namespaces, `:is`/`:where`/`:has`/`:lang`/`:dir`,
  `:nth-of-type`/`:nth-last-of-type`, `of S`; specificity per CSS rules;
  depth guard (32) against pathological nesting; serializer re-escapes names.
- Media: MQ4 range features (single + chained) folded to min/max bounds.
- Declarations: oklch/oklab/lab/lch/color(srgb) -> clamped sRGB bytes;
  modern units preserved as `{value, unit}`.
- Extractor: `supports`/`container` text threaded through media/supports/
  container nesting onto emitted rules (null when absent).

Backward-compatible notes: rules without `@supports`/`@container` now also
carry `supports: null, container: null` (additive fields). AST nodes gain
`namespace`/`of`/new arg types only when the new syntax is used; previously
supported selectors serialize byte-identically (pinned pre-existing tests).

## Honest limits / follow-ups (out of scope, not silently fixed)

1. Runtime matching: `src/air-style/selector.mjs` + `resolver.mjs` do not yet
   match the new AST forms (`:is`/`:has`/namespaces/escapes beyond decoded
   names) nor evaluate `supports`/`container`. Compiler now emits them;
   a consumer mission must wire matching/evaluation or fail closed (drop
   rules it cannot evaluate rather than applying unconditionally).
2. Modern units beyond px/em/rem/%/vw/vh have no UNIT_SLOTS mapping in the
   resolver: inherited values with those units currently resolve via the
   raw-string path or are dropped, depending on property. Mapping them to
   px equivalents (e.g. `1svw = 1vw`) belongs to the resolver mission.
3. `:not()` still forbids combinators and nested functional pseudos
   (pre-existing restriction, kept). `:has()` inside `:has()` rejected.
4. Color: out-of-gamut values clamp (CSS Color 4 default); `color(display-p3 ...)`
   and other spaces stay `other`.

## Verification

- `node --test test/air-compiler/css-compile.test.mjs test/air-compiler/gap-fixes.test.mjs test/air-compiler/m597-selector-gaps.test.mjs`
  -> 74 pass / 0 fail, exit 0 (16 new m597 tests + updated pins).
- Mutation teeth: stashing `selector-compile.mjs` turns the m597 suite red
  (exit 1); restoring returns 74/74 exit 0.
- Bulk guard: 1500 iterations of new-form selector+media+color+unit compiles
  complete well under the 3s bound (anti-quadratic).
- Hygiene: both sources keep 0 `node:` imports, LF endings (existing hygiene
  test green).
