# audit-svg-kernel — SVG1 snapshot codec + standalone SVG serializer (`air_svg_*`, core ABI v2 Phase 6)

Pure-Rust, dependency-free implementation of the SVG namespace designed in
the M199 survey §5: prefix `air_svg_`, 9 exports, namespace ABI version 1,
capability bit `CAP_SVG 0x200`, SVG1 snapshot blob (node / attr / style /
custom rows + string pool) and a standalone SVG serializer that is a
byte-parity port of `src/air-svg/serialize.mjs` `serializeSvgNode`.

Standalone crate: it is not linked into `crates/audit-core` yet. Raster,
registry, image decode and atlas stay host-side; `svgToDataUrl` stays host
shell. The crate builds as an `rlib` (ready for `audit-core` linkage via
`core_embed`) and as a standalone `cdylib`
(`dist/audit_svg_kernel.wasm`, 0 imports, 12 exports = 9 `air_svg_*` +
`memory` / `__data_end` / `__heap_base`).

## Cargo features

| feature | default | effect |
| --- | --- | --- |
| `wasm-abi` | on | compiles `wasm_abi` with the 9 `#[no_mangle] air_svg_*` exports |
| `core-embed` | on | compiles `core_embed` (`EXPORT_FUNCTION_NAMES` / `EXPORTS`, `init`, `force_link`, `CAPABILITY_BIT = CAP_SVG`); implies `wasm-abi` |
| `svg-query` | off | M393 SVG-1 additive `air_svg_query_*` query exports over the SVGQ request blob (`query` module: `resolveVarTokens` / `resolveVarTokenValue` / custom-scope merge, `parseViewBox` / `parseSvgLengthAttr` / `parseCssLengthPx`, `svgIntrinsicSizeOf` / `svgAspectRatioOf`, `svgCssWidthPxOf`, `resolvedStyleSignature`); implies `wasm-abi`; the frozen 9-export surface is unchanged |

`default-features = false` builds a pure library with no `#[no_mangle]`
exports for linking into `audit-core` as an `rlib`.

## Namespace ABI (`air_svg_*`, ABI version 1, `CAP_SVG 0x200`)

| export | signature | semantics |
| --- | --- | --- |
| `air_svg_abi_version` | `() -> u32` | returns `1` |
| `air_svg_session_new` | `() -> u32` | 1-based handle, `0` on allocation failure |
| `air_svg_session_free` | `(handle: u32) -> u32` | `0` ok, `1` bad handle (0 / already freed) |
| `air_svg_input_ensure` | `(bytes: u32) -> *mut u8` | per-namespace thread-local staging `Vec<u8>`; grows to `bytes` (zero-filled); null above the 64 MiB cap (`SVG1_MAX_INPUT_BYTES`) or on allocation failure |
| `air_svg_set_input` | `(handle: u32, ptr: *const u32, word_count: u32) -> u32` | atomic SVG1 snapshot decode/validate; `0` ok, `1` bad handle, `2` null ptr with words, `3` ptr+len outside linear memory, `123` `INPUT_TOO_LARGE` for word counts over 16,777,216 words (64 MiB, checked before any pointer read or allocation), `100..=122` SVG1 decode errors, `200..=203` option errors; a failed call keeps the previous snapshot and records the code in `last_status` |
| `air_svg_serialize` | `(handle: u32) -> u32` | run the serializer over the stored snapshot; `0` ok, `1` bad handle, `4` no input; output UTF-8 markup replaces the session output buffer (cleared on error) |
| `air_svg_output_ptr` | `(handle: u32) -> *const u8` | pointer to the last output (null when empty / bad handle); valid until the next mutating call (`set_input`, `serialize`, `session_free`) or `memory.grow` |
| `air_svg_output_len` | `(handle: u32) -> u32` | output byte length; gate `output_ptr` on this (`0` when empty / bad handle) |
| `air_svg_last_status` | `(handle: u32) -> u32` | typed status of the last `set_input`/`serialize` (`0` OK; `1` bad handle) |

Sessions live in a thread-local `RefCell<Vec<Option<SvgSession>>>` table; input
staging is a separate thread-local `RefCell<Vec<u8>>` (per-namespace staging,
no `CoreArena` slot change). `with_session` takes the session out of its slot
while the call runs and restores it on normal return, so no `RefCell` borrow
is held across decode/serialize (a trap cannot leave the table borrowed and
poison every later call). `wasm32-unknown-unknown` is single-threaded, so
the holders behave as process-wide state there; native threads get isolated
state. No `static mut`, no imports, `#![deny(unsafe_code)]` with the lint
allowed only on `wasm_abi` (raw-pointer read of the caller-staged input).

### Status codes

Decode/validation (`air_svg_set_input`, `100..=123`):

| code | name | code | name |
| --- | --- | --- | --- |
| 100 | `BAD_MAGIC` | 112 | `INVALID_UTF8` |
| 101 | `UNSUPPORTED_VERSION` | 113 | `DUPLICATE_STRING` |
| 102 | `UNKNOWN_FLAGS` | 114 | `STRING_POOL_TOO_LARGE` |
| 103 | `TRUNCATED_HEADER` | 115 | `NODE_COUNT_INVALID` |
| 104 | `TOTAL_WORDS_MISMATCH` | 116 | `NODE_ROW_INVALID` |
| 105 | `RESERVED_WORD_NON_ZERO` | 117 | `ROOT_INVALID` |
| 106 | `OPTION_FIELD_INCONSISTENT` | 118 | `CHILD_LINK_INVALID` |
| 107 | `SECTION_OUT_OF_BOUNDS` | 119 | `ATTR_ROW_INVALID` |
| 108 | `SECTION_OVERLAP` | 120 | `STYLE_ROW_INVALID` |
| 109 | `GAP_WORD_NON_ZERO` | 121 | `CUSTOM_ROW_INVALID` |
| 110 | `STRING_POOL_SIZE_MISMATCH` | 122 | `TREE_TOO_DEEP` (depth > 512) |
| 111 | `STRING_POOL_PADDING_NON_ZERO` | 123 | `INPUT_TOO_LARGE` (> 64 MiB) |

Option validation (`air_svg_set_input`, `200..=203`): `200`
`INVALID_WIDTH_OPTION`, `201` `INVALID_HEIGHT_OPTION`, `202`
`INVALID_COLOR_OPTION`, `203` `INVALID_OVERRIDE_COLOR_OPTION`.

`air_svg_set_input` bounds `word_count` against the 64 MiB input cap before
allocating the word vector or dereferencing `ptr` (`123` `INPUT_TOO_LARGE`,
the same code `decode_svg1` returns for an oversized slice), so a hostile
count can neither force an allocation sized by the raw argument nor reach a
native out-of-bounds read.

## M393 SVG-1 query ABI (feature `svg-query`, default off)

Additive, stateless query surface for the pure-compute helpers in
`src/air-svg/svg-query.mjs` (`resolveVarTokens`,
`resolveVarTokenValue`, `customScopeFor` / `mergeCustomPropsIntoScope`,
`parseViewBox`, `parseSvgLengthAttr`, `parseCssLengthPx`,
`svgIntrinsicSizeOf`, `svgAspectRatioOf`, `svgCssWidthPxOf`,
`resolvedStyleSignature`). The JS module keeps its oracle implementations and
stays the default; `configureSvgQueryKernel(adapter)` opts in
(`createSvgQueryKernelAdapter(wasmExports)` builds the adapter over these
exports). Compiled only with `--features svg-query`, so the default `dist/`
artifact keeps the frozen 9-function / 12-export surface; the committed
`dist-query/audit_svg_kernel.wasm` carries 15 function exports / 18 exports.

| export | signature | semantics |
| --- | --- | --- |
| `air_svg_query_abi_version` | `() -> u32` | returns `1` |
| `air_svg_query_input_ensure` | `(bytes: u32) -> *mut u8` | per-namespace thread-local request staging `Vec<u8>`; null above the 64 MiB cap (`QUERY_MAX_INPUT_BYTES`) or on allocation failure |
| `air_svg_query_run` | `(ptr: *const u32, word_count: u32) -> u32` | run one SVGQ request (below); replaces the output buffer (empty on any non-OK status) and returns `0` or a typed status |
| `air_svg_query_output_ptr` | `() -> *const u8` | pointer to the last op output (null when empty); valid until the next `air_svg_query_run` or `memory.grow` |
| `air_svg_query_output_len` | `() -> u32` | output byte length (gate the pointer on this) |
| `air_svg_query_last_status` | `() -> u32` | typed status of the last `air_svg_query_run` (`0` OK) |

### SVGQ request blob (all words little-endian `u32`)

```text
w0 magic 0x51475653 ("SVGQ")   w1 version 1        w2 totalWords
w3 op                          w4 flags            w5 argCount
w6 stringCount                 w7 stringPoolOffset
[w8 .. w8+argCount)            args
[stringPoolOffset .. totalWords)  stringCount entries:
                                  [u32 byteLen, UTF-8 bytes zero-padded to 4]
```

Validation is fail-closed with typed statuses `300..=310` (distinct from the
SVG1 decode codes `100..=123` and option codes `200..=203`): `300`
`BAD_MAGIC`, `301` `UNSUPPORTED_VERSION`, `302` `TRUNCATED`, `303`
`TOTAL_WORDS_MISMATCH`, `304` `UNKNOWN_OP`, `305` `INVALID_ARGS`, `306`
`STRING_ID_OUT_OF_RANGE`, `307` `INVALID_UTF8`, `308` `STRING_POOL_INVALID`
(pool bounds / non-zero padding / trailing words), `309` `INPUT_TOO_LARGE`
(> 64 MiB), `310` `UNRESOLVED` (`resolveVarTokenValue` only). `2`
`INVALID_ARGUMENT` (null `ptr` with words) and `3` `BAD_POINTER` (range
outside linear memory) are reused from the serializer ABI. String id
`0xFFFFFFFF` (`QUERY_NO_STRING`) means "absent optional string". Count
arithmetic (`1 + pair_count * 2`, `(entry_count + custom_count) * 2`,
`prop_count * 2 + direct_count + reset_count * 2`, `4 + channel_count * 3`)
uses checked `usize` math, so crafted counts that would wrap on wasm32 fail
closed with `305` before any allocation or indexing. `311` `IN_PROGRESS` is
stored in `air_svg_query_last_status` (and the output buffer cleared) before
dispatch so a trap can never leave stale OK data behind.

| op | args | strings | output |
| --- | --- | --- | --- |
| `1` `RESOLVE_VAR_TOKENS` | `[pairCount]`; flag bit0 = `useFallback` | `[value, name0, val0, ...]` | resolved UTF-8 bytes (`resolveVarTokens(value, scope, 0, new Set(), useFallback)`) |
| `2` `RESOLVE_VAR_TOKEN_VALUE` | `[pairCount]` | `[value, name0, val0, ...]` | resolved UTF-8 bytes; status `310` when a `var()` token survives (`resolveVarTokenValue` -> null) |
| `3` `CUSTOM_SCOPE` | `[entryPairCount, customPairCount]`; flag bit0 = merge filter on custom props | entry pairs then custom pairs | `[pairCount, (u32 nameLen, name bytes padded, u32 valLen, val bytes padded)...]`; last-wins, first-insertion order (`Map.set`) |
| `4` `INTRINSIC_SIZE` | `[widthSid, heightSid, viewboxSid]` | present attribute strings | `[present u32, width f64, height f64]` (20 B) |
| `5` `ASPECT_RATIO` | same as 4 | same as 4 | same as 4 |
| `6` `PARSE_VIEW_BOX` | `[rawSid]` | raw string | `[present u32, minX f64, minY f64, width f64, height f64]` (36 B) |
| `7` `PARSE_SVG_LENGTH_ATTR` | `[rawSid]` | raw string | `[present u32, value f64]` (12 B) |
| `8` `PARSE_CSS_LENGTH_PX` | `[textSid, hasRfs, rfsLo, rfsHi]` | text string | `[present u32, value f64]` (12 B) |
| `9` `CSS_WIDTH_PX` | `[channelCount, hasRfs, rfsLo, rfsHi, (kind, a, b) x channelCount]` | string channels only | `[kind u32 (0 none, 1 px, 2 unconvertible), value f64]` (12 B) |
| `10` `RESOLVED_STYLE_SIGNATURE` | `[propPairCount, directCount, resetPairCount]`; flag bit0 `#record`, bit1 `#opacity-cascade` | prop pairs, direct names, reset pairs | UTF-8 signature (`parts.join('\u0001')`) |

`CSS_WIDTH_PX` channel kinds: `0` StyleRecord width (`a` = `UNIT` u32, `b` =
f32 value bits; `AUTO`/`NONE` skip the channel), `1` raw string width (`a` =
sid), `2` raw number width (`a`/`b` = f64 lo/hi), `3` inline declaration
string (`a` = sid). Channels are tried in order; the first non-skipping
channel wins (`px` or `unconvertible`).

The native `query` module functions are always compiled (covered by default
`cargo test`); only the `#[no_mangle]` exports are behind `svg-query`.
`core_embed` keeps the frozen 9-export `EXPORT_FUNCTION_NAMES` /
`EXPORT_FUNCTION_COUNT = 9` contract unchanged and adds
`QUERY_EXPORT_FUNCTION_NAMES` / `force_link_query()` under the feature.

## SVG1 snapshot blob (all words little-endian `u32`)

### Header (20 words, offset 0)

| word | field | value |
| --- | --- | --- |
| 0 | magic | `0x31475653` (LE bytes `53 56 47 31` = `"SVG1"`) |
| 1 | version | `1` |
| 2 | flags | bit0 width override, bit1 height override, bit2 color, bit3 overrideColor; bits 4..31 must be 0 |
| 3 | totalWords | exact stream length in u32 words |
| 4 | nodeCount | >= 1 (row 0 is the root) |
| 5 | nodeOffsetWords | start of the node section |
| 6 | attrCount | 7 attrOffsetWords |
| 8 | styleCount | 9 styleOffsetWords |
| 10 | customCount | 11 customOffsetWords |
| 12 | stringCount | 13 stringPoolOffsetWords |
| 14 | stringPoolWordCount | 15 reserved0 (must be 0) |
| 16 | widthStringId | 17 heightStringId |
| 18 | colorStringId | 19 overrideColorStringId |

- StringId `0` = none; `1..=stringCount` indexes the string pool.
- `flags` bit N is set iff the matching string id (16..19) is non-zero
  (`OPTION_FIELD_INCONSISTENT` otherwise).
- Section lengths: nodes `nodeCount * 16`, attrs `attrCount * 3`, styles
  `styleCount * 3`, customs `customCount * 2`, pool `stringPoolWordCount`.
  Every section lies within `[20, totalWords)`, sections do not overlap, and
  every unclaimed word between the header and `totalWords` must be zero
  (`GAP_WORD_NON_ZERO`).

### String pool

`stringCount` entries, each `[u32 byteLength, UTF-8 bytes zero-padded to a
4-byte boundary]`. Entries are valid UTF-8 only, must not duplicate an earlier
entry, padding bytes must be zero, total packed bytes <= 64 MiB. The pool must
consume exactly `stringPoolWordCount` words. Empty strings are allowed.
`stringCount` must not exceed `stringPoolWordCount` (every entry consumes at
least its `byteLength` word); larger counts are rejected with
`STRING_POOL_SIZE_MISMATCH` before any pool reservation. The `strings` /
duplicate-set containers grow with validated entries via fallible
`try_reserve` (allocation failure maps to `STRING_POOL_TOO_LARGE`, as do the
option-string clones), so a hostile header cannot amplify memory or abort the
wasm instance.

### Node rows (stride 16 words, 64 B)

`0 parent i32 (-1 root), 1 child_start, 2 child_count, 3 node_id i32,
4 node_type (1 element, 3 text, 8 comment), 5 tag_string_id (lowercased),
6 attr_start, 7 attr_count, 8 text_string_id, 9 style_start, 10 style_count,
11 custom_start, 12 custom_count, 13 flags (must be 0), 14..15 reserved 0`.

- Row 0 must be `parent = -1`, `node_type = 1`, tag `"svg"`.
- Every other row has `0 <= parent < row` (topological order, no cycles) and
  is referenced by exactly one parent child range; child ranges are CSR
  indices `child_start .. child_start + child_count` into node rows.
- All node child / attr / style / custom ranges are validated with checked
  addition (`start + count` overflow or `end > sectionCount` rejects with
  `CHILD_LINK_INVALID` / `NODE_ROW_INVALID`); the doc accessors and serializer
  child loops use the same checked ranges, so 32-bit `usize` targets (wasm32)
  cannot wrap.
- Element: `tag_string_id` in `1..=stringCount`, tag non-empty and already
  lowercased (`tag == toLowerCase(tag)`), `text_string_id == 0`.
- Text: `tag_string_id == 0`, `text_string_id` in `1..=stringCount`, no
  children / attrs / styles / customs.
- Comment: `tag_string_id == 0`, `text_string_id <= stringCount`, no
  children / attrs / styles / customs; comment data is never serialized.
- Subtree depth > 512 (`MAX_DEPTH`) is rejected (`TREE_TOO_DEEP`).

### Attr rows (stride 3 words)

`[name_string_id, value_string_id, flags]` — both ids in `1..=stringCount`;
`flags` bit0 marks a namespaced name (must equal whether the name contains
`:`), bits 1..31 must be 0. The kernel applies the full `buildAttrMap`
sanitizer to every row (name regex, canonical SVG casing, `style`/`xmlns`/
`xml:base`/`on*` drop, namespace prefix allowlist, URL/paint checks), so the
flag never bypasses filtering.

### Style rows (stride 3 words)

`[property_string_id (kebab-case), value_string_id, flags]` — ids in
`1..=stringCount`, flags must be 0. Presentation properties use the
`PRESENTATION_PLUS_EXTRA_PROPS` set from `serialize.mjs` (exact kebab key or
its camelCase alias); values are trimmed and empty values dropped, matching
`normalizeResolved`. `--*` rows join the node's custom-property scope.

### Custom rows (stride 2 words)

`[name_string_id, value_string_id]` — name must match
`^--[A-Za-z0-9_-]+$` (the host must only pack valid custom names: resolved
custom keys that fail the regex are dropped host-side, matching JS where
`var()` can never reference them). Rows are scope additions applied at the
node after the inherited scope and before the node's own inline custom
declarations. The root node's list is the boot scope (the host folds
`options.customProps` into it before any root resolved custom properties, so
a root resolved custom property of the same name overrides
`options.customProps` — matching `serializeSvgNode`'s bootScope →
ensureVarScope merge order). The boot scope is also used to resolve `var(...)`
in `options.color` / `options.overrideColor`.

## Serializer parity contract

`serialize_doc` is a line-by-line port of `serializeSvgNode` over the SVG1
input model:

- Tag allowlist / drop-with-subtree list, canonical SVG tag and attribute
  casing, `SVG_TAG_CANONICAL_EXTRA` (mesh/solidColor/hatchPath), XML-safe text
  filtering (invalid controls and noncharacters dropped; unpaired surrogates
  cannot occur in valid UTF-8), `&`/`<`/`>` and `&`/`"`/`<` escaping.
- Attribute map (`buildAttrMap`), inline `style` parsing (`parseStyleDecls`,
  `normalizeStyleProp`, `sanitizeStyleDecls`; the inline-style channel is the
  exact lowercase `style` attribute key, matching JS duck-typed
  `_attrs.get('style')` and real `VElement` keys canonicalized on store), CSS
  comment stripping, CSS escape decoding, URL token scan/mask,
  resource-function validation (`image-set`/`image`/`src`), paint/declaration
  sanitizers, paint-server fallback recovery, strict fold value domain checks.
- `resolveStyle` parity for plain-object / `Map` / function sources:
  presentation properties are baked as presentation attributes/overrides
  (opacity family numeric clamp, strict `var()` substitution for
  `STRICT_VAR_PROPS`, `font-family` declaration sanitizer), `currentColor`
  baking (including var fallbacks, `url()` fragments and quoted strings),
  paint-alpha splitting (`rgba`/`hsla`/4- and 8-digit hex → opaque rgb/hex
  carrier + `*-opacity`; the function-body regex excludes JS `.` line
  terminators `\n`, `\r`, U+2028, U+2029), paint-state alpha folding across
  the tree,
  inline→attribute fold (`INLINE_ATTR_FOLD_PROPS`), `display:none` /
  `opacity: 0` omission (inline only; a plain-object resolved
  `display: none` keeps the baked attribute, mirroring the JS
  `isResolverObject` gate), `<use>` shadow color emission.
- `<style>` elements: var substitution against the inherited + own inline
  custom scope, paint fallback rewrite, `@import`/`expression`/script-scheme/
  `behavior` gates, URL target allowlist (fragment / `data:image/*` /
  `data:font/*`), resource-function check.
- Nested `<svg>` viewport transform bake (px / % / inline-style sizes,
  `viewBox`, `preserveAspectRatio`, `x`/`y`, matrix formatting with JS
  `Math.round`/`Number#toString` semantics), root width/height override and
  viewBox-derived sizes, root `color` attribute, `xmlns` / `xmlns:xlink`.
- Number formatting mirrors JS `Math.round` + `Number#toString` for the
  rounded grids used by `fmtNum` (4 decimals), `fmtDim` and `fmtMatrixNum`
  (6 decimals). `js_round` uses `floor` plus a fractional test so values at
  or above 2^52 keep the JS integer result (`Math.round(8904419165528015)`
  is not rounded up by an `x + 0.5` double add), and `js_number_to_string`
  implements the ECMAScript `Number::toString` shortest round-trip digit
  selection with round-half-even ties (V8 prints the double
  `1344264530367879.25` as `1344264530367879.2`, Rust `Display` prints
  `…879.3`), decimal for `1e-6 <= |n| < 1e21` and scientific outside.
- Canonical SVG attribute casing includes `requiredExtensions` (from
  `requiredextensions` / any case variant); `requiredFeatures`,
  `preserveAspectRatio`, `viewBox` and the remaining SVG case table entries
  match `src/air-vnode/helpers.mjs` (`SVG_ATTR_CASE_MAP`) exactly.

Out of parity scope (documented limitations, not representable in SVG1):
`StyleRecord`-valued `resolveStyle` and `StyleResolver` objects (their
`RECORD_NORMALIZED` / `RESOLVED_RESETS` / `RESOLVED_DIRECT_CASCADES` flags
are not carried), fragment nodes (nodeType 9/11), unpaired UTF-16
surrogates (rejected by the UTF-8 pool), and node `_tagCanonical` overrides
(SVG1 tags are lowercased and canonicalized from the frozen tag table).
`options.width`/`height` numbers are normalized to `fmtDim` strings
host-side.

### SVG1 boundary limitations (host packer contract)

Two host-boundary ambiguities cannot be distinguished inside the SVG1 blob;
the kernel resolves them in the fail-closed / documented direction:

- **Root CustomRows are both the boot scope and the root element scope.**
  `options.color` / `options.overrideColor` `var(...)` resolution reads the
  root node's CustomRows, which the production packer fills with ancestor
  inline customs, `options.customProps`, then the root's materialized
  resolved custom props. A root resolved custom property therefore resolves
  an option-color token (and overrides a same-name `options.customProps`
  entry) where the JS oracle's `resolveOptionColor` boot scope (ancestor
  inline customs + `options.customProps` only) would throw or use the
  customProps value. SVG1 custom rows carry no provenance flag; hosts that
  need the oracle's exact throw contract must keep option colors
  independent of root resolved custom props.
- **`options.width` / `options.height` arrive as normalized strings.**
  `normalizeDimOption` number inputs are formatted host-side with `fmtDim`;
  a number whose `fmtDim` spelling leaves the SVG1 dimension grammar
  (for example `>= 1e21` → `"1e+21"`, or a string authored as `"1e+21"`)
  is rejected typed `200`/`201`. The JS oracle accepts the number form, so
  the kernel stays fail-closed on the ambiguous string spelling.
- `encode_svg1` is a raw stream builder used to construct negative fixtures;
  it does not validate rows/options, so callers needing a guaranteed
  decodable snapshot must round-trip through `decode_svg1`.

## Build

```bash
cd crates/audit-svg-kernel
cargo test --offline --locked
cargo test --offline --locked --features svg-query
cargo build --release --target wasm32-unknown-unknown --offline --locked
cp target/wasm32-unknown-unknown/release/audit_svg_kernel.wasm dist/audit_svg_kernel.wasm
cargo build --release --target wasm32-unknown-unknown --offline --locked --features svg-query
cp target/wasm32-unknown-unknown/release/audit_svg_kernel.wasm dist-query/audit_svg_kernel.wasm
node --test ../../test/air-svg-kernel ../../test/air-svg
```

The committed `dist/audit_svg_kernel.wasm` is the deterministic output of the
release build (0 imports, 12 exports = 9 `air_svg_*` + memory trio, 274,299 B,
sha256 `7014c7f59d560b32b7c03495532a362073223bd2bb429608b780bd4632a90544`,
M393 r1 rebuild); a clean `CARGO_TARGET_DIR` rebuild reproduces it
byte-for-byte (two fresh target dirs agree). The committed
`dist-query/audit_svg_kernel.wasm` is the deterministic `--features svg-query`
release build (0 imports, 18 exports = 9 serializer + 6 `air_svg_query_*` +
memory trio, 302,735 B, sha256
`3316cbfc267dd6184a17ebf3f3df3de61a6a74c671eae19f61efb94e18f10797`, M393 r1
rebuild; two fresh target dirs agree). `Cargo.lock` has no external
dependencies. The query slice adds `src/query.rs` and the `svg-query` feature;
the default `dist/` artifact's export surface and behavior are unchanged
(rebuild from the same source is byte-identical; the M393 r1 source change
moves the layout hash from the r0 `5aa69973…1a72` to `7014c7f5…0544`).
`audit-core` linkage is unaffected: `crates/audit-core/src/svg.rs` still links
only the 9-export surface (`svg-query` stays default off), so no core rebuild
is required for this slice; adopting the query exports in the unified core
would need a core rebuild with `audit-svg-kernel/svg-query` enabled plus
updated core export-surface gates.

Verification suites: `cargo test --offline --locked` (24 existing + 10 new
`tests/svg_query.rs` tests, 1 `query::tests` unit test; `--features svg-query`
adds 2 more native raw-pointer ABI / core_embed tests) and `node --test
test/air-svg-kernel` (67 tests, 1 pre-existing unrelated failure at base
`923f22e0` in `adapter.test.mjs` "adapter fails closed when the unified core
lacks CAP_SVG" — expects `CAPABILITY_MISSING` but gets
`CORE_ABI_VERSION_MISMATCH` for the ABI-4 fake core; the other 59 tests in
`negative`/`parity`/`sanitizer-fuzz` pass) and `node --test test/air-svg` (481
tests incl. the new `svg-query-kernel-parity.test.mjs`: 11 tests covering
wasm shape, adapter validation, `resolveVarTokens` / `resolveVarTokenValue` /
custom-scope / `svgIntrinsicSizeOf` / `svgAspectRatioOf` / `svgCssWidthPxOf` /
`resolvedStyleSignature` / parse-helper parity vs the JS oracles, the SVGQ
negative status matrix (incl. wrapped pair counts ops 1/2/3 → typed 305,
never a trap) and the opt-in configure/clear lifecycle).
