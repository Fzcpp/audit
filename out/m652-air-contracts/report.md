# M652: air-contracts followups — BoxExtras/side-record consistency + animation/textStroke validator coverage

Base: wt-652 on tower-base-20261224. Method: read `src/air-contracts/*`,
`src/air-style/{resolver,values}.mjs`, `src/air-runtime/render-plan.mjs`
read-only; M620 report+review and M625 report; probed real parser/resolver/
normalizer outputs in pure Node (no browser, no cargo). Labels:
【代码实证】=probed, 【读码】=code read.

## Baseline directed test (reproduced, red)

`node --test test/air-contracts/contracts.test.mjs test/air-contracts/side-records.test.mjs`
=> 61 pass / 1 fail / 62, exit 1 【代码实证】. Failure:
`test/air-contracts/side-records.test.mjs:588` asserts `normalizeBoxExtras`
drops `textStroke` ("documented gap"). M625 (`9955820d`) now preserves it via
`normalizeTextStrokeRecord` (`render-plan.mjs:1251`, wired at `:1272`ff), so
the assertion is stale and short-circuits the rest of that test. M620's own
fixes (fontStyle declaration, token-form transformOrigin) are in HEAD
(`d5544c9d`) and clean-reviewed; they are not reopened here.

## Confirmed gaps

### G1 — normalized BoxExtras fails strict contract (P1, fixable in scope)
`normalizeBoxExtras` output shape (`render-plan.mjs:1276-1300`): always
carries `backgroundLayers` (null or array) and `textStroke: { width,
color: [r,g,b,a] } | null` (array color, `normalizeColor4` `:528` clamps to
0..1, defaults alpha 1, accepts length>=3, ignores extras beyond 4).
`validateBoxExtrasRecord(..., {strict:true})` rejects it twice 【代码实证】:
`boxExtras.backgroundLayers is not a declared field` (not in
`BOX_EXTRAS_FIELDS` `side-records.mjs:78`) and `textStroke.color must be a
plain object ... got array` (`validateTextStrokeInner` `:284` object-only).
Non-strict mode also rejects the array color (type check is mode-independent).
Fix (additive, contracts only): declare `backgroundLayers` in
`BOX_EXTRAS_FIELDS` + required-list in `validate.mjs:152`; accept array color
`[r,g,b]`/`[r,g,b,a]` (finite numbers 0..1, exact length 3 or 4) in
`validateTextStrokeInner` alongside the object form. Resolver object form
unchanged; normalized null-stroke (width<=0 / transparent / unparseable)
already passes via absent semantics.

### G2 — stale test + stale contract prose (P1, fixable in scope)
`side-records.test.mjs:588` drop assertion (above); header prose
`side-records.mjs:58-59` ("text-stroke 在 air-runtime …被丢弃") and
`validateBoxExtrasRecord` JSDoc (`:1288`ff, "其余八个字段…不重复校验") predate
M625; JSDoc count is also off (9 BOX_EXTRAS fields minus textStroke/
animation/transition/fontStyle = 5 unvalidated now). Fix: rewrite the `:588`
test block to pin the M625 carry + strict validation; correct prose.

### G3 — contract animation/transition defaults diverge from producer (P2, fixable in scope)
`ANIMATION_DEFAULT`/`TRANSITION_DEFAULT` (`side-records.mjs:85-100`) are
all-null "undeclared" shapes. Producer defaults (`values.mjs:3185-3192`,
confirmed via `parseAnimationShorthand('none')` /
`parseTransitionShorthand('all')` 【代码实证】): animation `{name:null,
duration:0, delay:0, timingFunction:'ease', iterationCount:1,
direction:'normal', fillMode:'none', playState:'running'}`; transition
`{property:'all', duration:0, delay:0, timingFunction:'ease'}`. The
producers are the live surface: `getAnimationStyle` (`resolver.mjs:2809`)
exposes structured records, BoxExtras strings are their serializations
(`values.mjs:3537/3593`), and air-style tests already validate producer
records. All-null defaults fail serialization
(`serializeAnimationShorthand(ANIMATION_DEFAULT)` => null 【代码实证】).
Fix: align both defaults to the producer shapes (validators already accept
them strictly 【代码实证】); keep all-null records accepted as
"undeclared/partial" (backward compatible — existing tests at
`side-records.test.mjs:142-144,220` stay green). `TRANSITION_DEFAULT.
property` changes null->'all' (only consumer is the strict self-check).

### G4 — validator coverage holes vs producer grammar (P2/P3, fixable in scope)
Every real producer output probed validates (shorthand/longhand, comma
lists unwrapped per item, ms->s, negative delay, keyword names, `--x`
properties) 【代码实证】. Holes are acceptance-side only:
- `isValidTimingFunction` `linear()` branch (`side-records.mjs:357-369`)
  checks paren balance only: accepts `linear(0,,1)`, `linear(,)`,
  `linear(0 0%,)` 【代码实证】 — producer rejects all (parser => null).
  P2. Fix: require non-empty comma stops, no empty part, each part a
  `<number>%?` optionally followed by a `<number>%` hint (stop grammar);
  keep accepting plain `linear(0, 1)` / hint forms the producer emits.
- Animation `name` (`:403`) is string-checked only: `''` and `'123abc'`
  pass 【代码实证】; producer requires CSS ident / fill keywords / null
  (`values.mjs:3367` area, `CSS_IDENT_RE` `:3129`). P3. Fix: null or
  non-empty ident (incl. `--x`? producer: `CSS_IDENT_RE` or startsWith
  `--` for transition property; for name, `CSS_IDENT_RE` only per
  `:3385` area — verify against longhand parser before tightening).
- Direction/fillMode/playState/timing already enum-checked (case-folded,
  matching producer lowercase normalization) 【代码实证】.

### G5 — structured-record lists have no contract entry point (P3, NOT fixed here)
`parseAnimationLonghands`/`getAnimationStyle` return record-or-array;
`validateAnimationRecord([...])` => "must be a plain object" 【代码实证】.
Per-item validation is the caller pattern; list variant = follow-up F1.

## Non-gaps checked
- `fontStyle`: exact lowercase keywords; producer normalizes (`parseFontStyle`).
- `textStroke` object form incl. width-0 emission matches (M620 Gap 2).
- `transformOrigin` token/pixel dual-form: M620 fix holds; resolver token
  probe `{x:'0%',y:'0%',z:null}` strict-passes (in suite `:604`ff).
- BoxExtras `animation`/`transition`: resolver now composes via
  serializers (M628, `resolver.mjs:1812-1813`) — still string-or-null, so
  the verbatim-string contract holds; structured objects correctly reject.
- Hostile input: existing suite covers getters/proxies/cycles; new
  branches reuse the `safeGet` pattern.

## Fix plan (all inside audit/src/air-contracts/** + tests + this dir)
1. `side-records.mjs`: declare `backgroundLayers`; array-color acceptance
   in `validateTextStrokeInner`; align `ANIMATION_DEFAULT` /
   `TRANSITION_DEFAULT` to producer shapes; tighten `linear()` stops and
   animation `name`; fix stale header/JSDoc prose.
2. `validate.mjs`: require `backgroundLayers` in `BOX_EXTRAS_FIELDS`.
3. Tests: rewrite `:588` block (M625 carry + strict pass), array-color
   matrix (good/bad lengths, channels, hostile getter), defaults ==
   producer shapes + serializer round-trip teeth, `linear()` empty-stop
   rejections, name ident matrix, mutation teeth (drop `backgroundLayers`
   declaration => red).

## Follow-ups (out of scope)
- F1: list-form animation/transition validator (G5) — schedule with first
  real consumer (air-runtime animation playback).
- F2: `fontStyle`/`transformOrigin` still dropped by `normalizeBoxExtras`
  (air-runtime scope; contract already describes both shapes).
- F3: `backgroundLayers` element shape is not deep-validated (sibling
  fields filter/clipPath set the shallow-declaration precedent).
