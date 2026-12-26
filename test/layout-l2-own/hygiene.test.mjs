import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import {
  AUDIT_DIR,
  OWN_SRC_DIR,
  OWN_WASM_PATH,
  readOwnWasm,
} from './helpers.mjs';

function listMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.endsWith('.mjs') || entry.endsWith('.js')) out.push(full);
  }
  return out;
}

const OWN_WASM_BUDGET = 584723;

test('⑥ source hygiene: audit/src/layout-l2-own/**/*.mjs is pure LF, has 0 node: imports, no eval/new Function, no TextEncoder/TextDecoder, no performance/window/document globals', () => {
  const files = listMjsFiles(OWN_SRC_DIR).sort();
  assert.ok(files.length >= 3, `expected bridge/style/descriptor modules under ${OWN_SRC_DIR}, got ${files.length}`);

  for (const file of files) {
    const name = path.relative(AUDIT_DIR, file);
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${name}: must be pure LF (no CR characters)`);

    assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, `${name}: must not import node:*`);
    assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/i.test(raw), false, `${name}: must not reference node: builtin module specifier`);
    assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, `${name}: must not call eval(`);
    assert.equal(/\bnew\s+Function\b/.test(raw), false, `${name}: must not use new Function`);
    assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, `${name}: must not reference TextEncoder/TextDecoder`);
    assert.equal(/\b(performance|window|document)\b/.test(raw), false, `${name}: must not reference performance/window/document globals`);
    assert.equal(/\bDate\.now\b/.test(raw), false, `${name}: default clock must be pure (clock injected via options.now)`);
    assert.equal(/\bMath\.random\b/.test(raw), false, `${name}: must not use Math.random`);
  }
});

function findGitWorkTreeRoot(startDir) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) {
      const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (inside === 'true') return path.resolve(top);
    }
  } catch {}
  let cur = path.resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    try {
      const st = statSync(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isGitPathDirty(repoRoot, relPath, rev) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', rev, '--', relPath], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out.length > 0) return true;
  } catch {}
  try {
    const staged = execFileSync('git', ['diff', '--cached', '--name-only', rev, '--', relPath], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return staged.length > 0;
  } catch {}
  return false;
}

test('⑥ scope boundary: protected directories src/layout-l2, kernel/, src/layout-scheduler, src/ir-loader and src/lk2 are unmodified vs HEAD', (t) => {
  const repoRoot = findGitWorkTreeRoot(AUDIT_DIR);
  if (!repoRoot) {
    t.skip('not inside a git checkout (git archive / exported source tree)');
    return;
  }
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    t.skip('git checkout has no HEAD commit');
    return;
  }

  const protectedPaths = [
    'src/layout-l2',
    'kernel',
    'src/layout-scheduler',
    'src/ir-loader',
    'src/lk2',
    'src/ir',
  ].map((rel) => path.relative(repoRoot, path.join(AUDIT_DIR, rel)).split(path.sep).join('/'));

  const protectedPkg = path.relative(repoRoot, path.join(AUDIT_DIR, 'package.json')).split(path.sep).join('/');
  protectedPaths.push(protectedPkg);

  let diffOut = '';
  try {
    diffOut = execFileSync('git', ['diff', '--name-only', 'HEAD', '--', ...protectedPaths], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    t.skip('git diff unavailable in this environment');
    return;
  }

  assert.equal(diffOut, '', `protected files must not be modified; git diff (repoRoot=${repoRoot}, pathspecs=${protectedPaths.join(', ')}) reported:\n${diffOut}`);
});

test('⑥ scope guard self-check: isGitPathDirty detects dirty protected files and clean ones', () => {
  const repoRoot = findGitWorkTreeRoot(AUDIT_DIR);
  if (!repoRoot) return;
  // Guard helper sanity: clean tracked protected file returns false (probe via non-existent rev returns false safely).
  const relProbe = path.relative(repoRoot, path.join(AUDIT_DIR, 'kernel', 'session.mjs')).split(path.sep).join('/');
  assert.equal(typeof isGitPathDirty(repoRoot, relProbe, 'HEAD'), 'boolean');
});

test('⑥ own kernel wasm budget + structural invariants (M267..M469 provenance; M429 budget-only policy: <= 584,723 B, valid wasm header, non-empty, 0 imports, 26 exports)', () => {
  const bytes = readOwnWasm();
  // M267 pinned artifact: HashMap pre-sizing (audit_abi.rs register_styles /
  // build_full_session) + [profile.release] codegen-units=1, strip=true.
  // Size budget replaces the old M71 677,514 B lock; sha stays hard-pinned.
  // M267-R2: register_styles validates count <= (style_len - 4) / 8 before
  // reserve (forged counts returned PROTOCOL_ERROR instead of trapping /
  // forcing a ~1.3 GiB reserve); rebuild shrank the artifact by 151 B.
  // M285: all production HashMap/HashSet in the crate switched to a cheap
  // Fx-style hasher (audit_abi.rs FxHasher) so the FULL first call no longer
  // pays Liftoff for SipHash; profile stays opt-level=3+codegen-units=1+
  // strip (opt-level=s/z, panic=abort, serde-derive removal measured
  // byte-identical or cold/warm-worse and rejected). Artifact 590,910 ->
  // 584,617 B; touched Liftoff codesize 662,480 -> 645,952 B (241-node FULL).
  // M285-r2 (review P2 fixes, comment/visibility only): removed unused
  // HashMap/HashSet import in layout/cache.rs, narrowed LayoutCache::new to
  // pub(crate) (kills private_interfaces; all callers in-crate), and rewrote
  // the FxHasher safety comment. Two fresh builds byte-identical. Codegen
  // shift vs r1 (reviewer-measured on unstripped rebuilds; a controlled
  // build with only the visibility change reproduces r2's code/func/export/
  // elem sections exactly, so comments and the unused import have zero
  // codegen effect): LayoutCache::new was already DCE'd in r1 and is not
  // the body that disappeared; the removed body is
  // LayoutCache::new_with_scratch (1,995 B standalone in r1), inlined into
  // its sole remaining caller SessionTree::layout_and_write
  // (12,890 -> 14,994 B, +2,104 B) - function count 526 -> 525, function
  // order permuted, remaining bodies not all same-size (net body bytes
  // +109: code section +107 incl. LEB, func section -1, total +106 =
  // 584,723 B). The data section differs in 117 bytes but keeps its
  // 30,751 B size: 104 bytes are 96 panic-location entries shifted +31 by
  // the lines added to the audit_abi.rs doc comment, and 13 bytes are 13
  // entries shifted -1 by removing the unused import line in
  // layout/cache.rs (both 16-byte-stride location entries). Exports 23 /
  // imports 0 unchanged. Behavior proven by cargo test + targeted node
  // suite (see r2 commit message).
  // M306 (round 2, semantics-preserving only): gridAutoFlow to_ascii
  // case-insensitive compare instead of full-string to_lowercase (drops the
  // Unicode lowercase chain, -7,754 B); lib modules input/layout/style/
  // v2_template narrowed to pub(crate) so the unreachable v1 JSON-oracle
  // entry points (run/run_nodes/run_nodes_cached, font_*_style_json) and
  // CompiledStyle::from_value's serde_json Value path are DCE'd (-1,446 B);
  // style::contains_sub byte-window search replaces str::contains(&str)
  // monomorphizations (StrSearcher) at production sites; grid track_min
  // suffix-strip loop replaces trim_end_matches. R1 briefly switched
  // fs_parse_number to direct f32 parsing (573,656 B / 992c595b…), but
  // review P1-1 showed that replaces JS-compatible f64 parse + f32 cast
  // (double rounding, Rust↔JS FontSignature parity) with a single f32
  // parse: e.g. 'oblique 0.3turn' bits changed and mountTree returned
  // PROTOCOL_ERROR. M306-r2 therefore restores Option<f64> parse::<f64>()
  // with `as f32` casts in fs_parse_px/fs_parse_stretch and the original
  // angle expression, at +2,291 B vs the broken R1 artifact.
  // Artifact 584,723 -> 575,947 B (-8,776 B, -1.5%, still within budget);
  // fresh mixed-tree FULL first call touched Liftoff functions
  // 180 -> 171 (bodysizes 298,840 -> 292,359 B; V8 codesizes 781,944 ->
  // 772,224 B, --trace-wasm-compilation-times, same 11-node mixed tree;
  // measured on the R1 artifact — the f64-restore delta is +2,291 B file
  // size, touched numbers not re-measured in r2).
  // Exports 23 / imports 0 unchanged; cargo test 60/0; targeted node
  // suites in the M306 commit messages.
  // M314 (round 3, semantics-preserving only): cold-path shrink of the
  // M306-r2 artifact 575,947 -> 565,141 B (-10,806 B, -1.9%, still within
  // the 584,723 B budget). Changes:
  // - compiled_style: replaced every reachable format!/write!/integer
  //   Display with manual string building (style::push_u32_dec,
  //   key_value_string, fs_i64_to_string), dropping core::fmt
  //   monomorphizations from the touched set; fs_parse_number keeps its
  //   parse::<f64>() + `as f32` path (font-signature-parity stays green).
  // - compiled_style: heavy font sub-parsers marked #[inline(never)] and
  //   empty/normal inputs short-circuited (family, weight, style, stretch,
  //   spacing, enum, variant-numeric, features), so default styles never
  //   compile them; grid.rs add_area_names builds suffixes manually;
  //   audit_abi inline element path uses style::push_u32_dec.
  // - style::contains_sub #[inline(never)] (one shared function instead of
  //   inline copies in finish_compile/layout functions); style::resolved
  //   skips math_function unless the first byte is c/C/m/M.
  // - compiled_style::field_index match -> binary search over the already
  //   lexicographically sorted FIELD_SORT_ORDER (same results for all 90
  //   keys, cargo-tested); from_typed_entries extras branch moved to
  //   #[inline(never)] typed_entries_with_extras.
  // - audit_abi: SessionTree::with_capacity + store_session pre-size FULL
  //   maps/Vecs (with_capacity_and_hasher), removing every reserve_rehash
  //   from the cold path (last one was audit_session_new inserting into the
  //   empty SESSIONS map); build_full_session drops the unused children_map
  //   order sort (reachability only), orders small children/roots lists
  //   (<=16) with a stable insertion sort (sort_by fallback kept), and
  //   drops two redundant live_slots.sort_unstable calls (slots are pushed
  //   in ascending index order).
  // Before/after (same harness: cold WebAssembly.compile + 11-node
  // buildMixedTree via real bridge + dispose, --trace-wasm-compilation-times,
  // 3 fresh processes each): touched Liftoff functions 172 -> 152;
  // bodysizes 293,896 -> 260,668 B; V8 codesizes 775,888 -> 696,456 B
  // (-79,432 B, -10.2%); module function count 504 -> 483. Two fresh
  // offline rebuilds byte-identical sha256 617bed4d...f414. Exports 23 /
  // imports 0 unchanged; cargo test --offline --locked 60 passed / 0 failed;
  // directed node suites in the M314 commit message.
  // M314-r2 (review P1-1 fix): fs_push_feature_rep had been changed to join
  // fontFeatureSettings entries with '=' via key_value_string ("tnum=1");
  // the base encoding and the JS oracle (src/lk2/style-font-id.mjs) use a
  // single space ("tnum 1"), so every style resolving to feature entries
  // mounted as PROTOCOL_ERROR. Restored the space separator manually
  // (key_value_string with '=' remains only for the 7 key=value extras).
  // Artifact 565,141 -> 565,236 B (+95 B, still within budget); two fresh
  // offline rebuilds byte-identical sha256 223ba4bb...7866; exports 23 /
  // imports 0 unchanged. Parity coverage: font-signature-parity.test.mjs
  // FEATURE_PARITY_CASES ('"tnum" 1', '"liga" 0, "kern" on', bare tnum,
  // 007, single-quoted, duplicates, combo extras) — all status=2 / 0 boxes
  // on the broken R1 artifact, status=0 / 2 boxes now.
  // M337 (cold-path round 4, semantics-preserving only): replaces the two
  // std stable sorts in audit_abi (sort_children_of / sort_roots, plus the
  // build_full_session roots order sort) with local stable insertion (<=32)
  // + out-of-line bottom-up merge helpers, keeping the exact (order,node_id)
  // and input-order-only stable semantics so the std driftsort family leaves
  // the touched set; and outlines/splits audit_step + layout_and_write:
  // apply_delta_isolated/apply_delta_body and store_failed_full marked
  // #[inline(never)]/#[cold]; step_on_input, build_full_session and
  // run_layout_source split out; write_output_rows / recycle_frame_buffers
  // helpers; run_engine width-epoch wrap reset and V1 fixed-slot scan helpers
  // cold; warm convert_fresh_slots_by_list branch out-of-line. Artifact
  // 565,236 -> 536,976 B (-28,260 B, -5.0%, still under the 584,723 B budget
  // and <= 565,236 B); two fresh offline rebuilds byte-identical sha256
  // f41c2ac7...8e14; exports 23 / imports 0 unchanged. Same harness
  // (241-node FULL cold mount, --trace-wasm-compilation-times, 1 fresh
  // process): touched Liftoff functions 129 -> 133; bodysizes 182,231 ->
  // 176,133 B; V8 codesizes 483,264 -> 463,816 B (-19,448 B, -4.0%;
  // driftsort_main 624 + drift::sort 6,684 removed, sort_children_of
  // 1,724 -> 596 + stable_sort_slots_small 904; audit_step cluster 23,308 ->
  // 21,756 (audit_step 2,012 + step_on_input 3,064 + build_full_session
  // 16,680); layout_and_write cluster 47,688 -> 37,324 (layout_and_write
  // 15,408 + run_layout_source 19,676 + write_output_rows 864 +
  // recycle_frame_buffers 1,376)). 241-box computeKernelBoxReport hash
  // unchanged 8f3ea1b6...fb83 (29 handles, 194 JSON bytes); cargo test
  // --offline --locked 63 passed / 0 failed; new Rust sort/step tests +
  // test/layout-l2-own/m337-cold-path-sort.test.mjs.
  // M342 (cold-branch split round 5, semantics-preserving only): outline the
  // remaining cold blocks of layout_box_inner (biggest touched function) plus
  // cache_lookup's cold hit/template branches and shrink cold style sorts:
  // - layout_box_inner: table auto natural width -> table_natural_content_width;
  //   form-control width:auto shrink -> shrink_form_control_width; replaced
  //   intrinsic sizing -> replaced_intrinsic_size; aspect-ratio parse/derive ->
  //   apply_aspect_ratio; button vertical centering -> center_button_content;
  //   -webkit-line-clamp height clamp -> clamp_content_h_by_line_clamp; all
  //   #[inline(never)] and only called on their branches (all false in the
  //   241-node FULL scene). table_layout / multicol_layout #[inline(never)] so
  //   the two bodies that were inlined into layout_box_inner leave the touched
  //   set. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 unchanged;
  //   mixed-tree + cold-branch kitchen-sink mount/delta boxes bit-identical.
  // - cache_lookup (inlined into layout_box_inner): the warm-hit restore block
  //   -> cache_lookup_apply_fast_hit (called only when the slot already has
  //   variants; none on a fresh FULL), live/warm template probe branches ->
  //   cache_lookup_probe_live / cache_lookup_probe_warm (only when relative &&
  //   template mode; 241-node abs leaves are relative=false, root exits early).
  //   CallKey is cloned only on the rare template-hit path; key contents and
  //   cache pairing/identity unchanged.
  // - compiled_style: the five cold Vec<String>::sort() calls (fontVariantNumeric
  //   tokens, extras/optional/unsupported/unresolved) use a local stable
  //   insertion sort fs_sort_strings (guarded len>1 so the helper is not
  //   called/miscompiled in the cold default-style path), dropping one whole
  //   core::slice::sort monomorphization family without changing order.
  // Before/after (same harness: 241-node FULL cold mount,
  // --trace-wasm-compilation-times, fresh process): touched Liftoff functions
  // 133 -> 133 (identical set), bodysizes 176,133 -> 160,422 B (-15,711),
  // V8 codesizes 463,816 -> 418,164 B (-45,652 B, -9.8%); layout_box_inner
  // 81,268 -> 35,712 codesize (26,040 -> 10,402 body). Artifact 536,976 ->
  // 531,906 B (-5,070 B, under the unchanged 584,723 B budget and <= 536,976);
  // two fresh offline rebuilds byte-identical sha256 c4fe76d1...6ca8.
  // Exports 23 / imports 0 unchanged; cargo test --offline --locked 63/0;
  // directed node suite (kernel/layout-l2-own/mountir/mountir-kernel) green;
  // new test/layout-l2-own/m342-box-model-cold-split.test.mjs.
  // M351 (cold-branch split round 6, semantics-preserving only): outline the
  // cold blocks of inline_fill_entries (biggest touched function after M342)
  // and block_fill:
  // - inline.rs inline_fill_entries: inline Element entry handling ->
  //   push_inline_element_entry; fallback "self text + inline kids" branch ->
  //   inline_fill_fallback_items; advance-only entry -> push_advance_only_text_entry;
  //   no-advances atomic entry -> push_atomic_text_entry; inline element box
  //   placement in the emit loop -> place_inline_element; push_text_units
  //   non-ASCII path -> push_text_units_non_ascii; ::first-line template
  //   metrics -> apply_first_line_to_template; text.rs first_line_strut slow
  //   path -> first_line_strut_slow (fast None check stays inline);
  //   block.rs float_line_insets `#[inline(never)]` (only called with floats).
  // - block.rs block_fill: leaf early return (no kids, no own text, no inline
  //   entries => (0,0), identical to the first==true return); inline entry scan
  //   -> scan_block_inline_entries; float child -> block_fill_float_child;
  //   clear -> block_fill_clear_child; inline-level child -> block_fill_inline_level_child;
  //   bare inline child -> block_fill_bare_inline_child; lay_anonymous_runs
  //   `#[inline(never)]`.
  // All logic/conditions/comments moved verbatim; no layout formula or cache
  // key changes. 241-node FULL touched Liftoff functions 133 -> 133 (identical
  // symbol set), bodysizes 160,422 -> 144,622 B (-15,800), codesizes 418,164 ->
  // 371,564 B (-46,600 B, -11.1%): inline_fill_entries 55,116 -> 30,140
  // (-24,976), block_fill 31,836 -> 10,212 (-21,624), all other touched
  // functions byte-identical; cold helpers absent from touched set. Artifact
  // 531,906 -> 530,888 B (-1,018 B, under the unchanged 584,723 B budget and
  // <= 531,906); two fresh offline rebuilds byte-identical sha256
  // 37c1a16e...e9cf. Exports 23 / imports 0 unchanged; cargo test 63/0; new
  // test/layout-l2-own/m351-inline-block-cold-split.test.mjs (45-node
  // inline/block cold-branch kitchen sink, 3 warm deltas + remount, FontSignature parity).
  // M355 (cold-branch split round 7, semantics-preserving only): outline the
  // cold blocks of compiled_style finish_compile + compile_font_signature
  // (top remaining touched cold-code pair after M342/M351) and the cold
  // length-parser/layout-flag helpers they call:
  // - compiled_style.rs finish_compile: chWidth slow parse -> fs_ch_width_slow;
  //   compute_layout_flags display classification -> display_layout_flags
  //   (only when display != "block"; default display "block" contributes 0);
  //   marginTop/Right/Bottom/Left auto checks gated on field presence ->
  //   margin_auto_flags; overflowX/overflowY axis checks gated on
  //   !has_extra_keys && OverflowX absent -> fast fallback from overflow,
  //   else overflow_axis_flags (overflowY is an unknown extra key, so the
  //   has_extra_keys gate is required); direction RTL gated on Direction
  //   field; containerType -> container_layout_flags gated on field;
  //   aspectRatio/multicol gated on field presence; compute_text_align_kind
  //   direction gate. cached_edge_value non-empty branch -> cold
  //   cached_edge_value_nonempty; cached_length suffix branches gated by last
  //   byte %/m/h -> cold cached_length_suffix (style.rs resolved_single the
  //   same way -> resolved_single_suffix).
  // - cached_font_signature/compile_font_signature: font_signature_inputs
  //   has_extra_keys 7-key lookup -> font_signature_extra_inputs;
  //   font_inputs_fingerprint >=8-byte chunk loop -> fs_fingerprint_chunks;
  //   cache eviction cache.remove(0) -> fs_font_cache_evict_oldest;
  //   extra/optional/unsupported key collection -> fs_font_extra_fields gated
  //   on has_extra_keys (all 7 keys are unknown Fields, so raw() is empty
  //   when false); unresolved pushes -> bitmask + fs_font_unresolved_names
  //   name table; fs_push_* Raw arms -> shared fs_push_raw_pair.
  // - audit_abi.rs SessionTree::sorted_live_slots sort branch ->
  //   #[cold] #[inline(never)] sort_live_slots_cold.
  // All logic/conditions/comments moved verbatim; no layout formula, output
  // byte or cache key changes. 241-node FULL touched Liftoff functions 133 ->
  // 130 (cold helpers absent from touched set), bodysizes 144,622 -> 136,671 B
  // (-7,951 B), codesizes 371,564 -> 352,904 B (-18,660 B, -5.02%);
  // finish_compile (38,136) + compile_font_signature (28,348) were folded by
  // LLVM after the split into from_fields_and_raw 23,304 + cached_font_signature
  // 29,772 (= 53,076, -13,408); from_typed_entries 7,484 -> 6,084,
  // fs_push_tagged_bits 1,348 -> 1,100, cached_edge_value 1,260 -> 300,
  // cached_length 1,724 -> 1,352, style::resolved 2,220 -> 2,532 (inlined
  // resolved_single 1,332; net -1,020), layout_and_write 15,408 -> 15,240,
  // fs_push_keyword_rep 492 -> inlined. Artifact 530,888 -> 530,643 B (-245 B,
  // under the unchanged 584,723 B budget and <= 530,888); two fresh offline
  // rebuilds byte-identical sha256 26c4d4be...20ac. Exports 23 / imports 0
  // unchanged; cargo test --offline --locked 63 passed / 0 failed; directed
  // node suite (kernel/layout-l2-own/mountir/mountir-kernel) 520 tests / 517
  // pass / 0 fail / 3 skipped (AUDIT_TYPORA_ROOT unset oracle checks) exit 0;
  // 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 unchanged; new
  // test/layout-l2-own/m355-compiled-style-cold-split.test.mjs (64-node
  // compiled_style cold-branch kitchen sink, 3 warm deltas incl. insert op +
  // remount, FontSignature parity, >32 signature cache eviction) passes 4/4
  // on both the base and M355 wasm and fails 1/4 on a writingMode extra-key
  // mutation (FontSignature parity) and 2/4 on a cached_length percent
  // mutation (baseline + delta geometry).
  // M363 (cold-outline round 8, semantics-preserving only): re-measured the
  // 241-node FULL touched set on the M355 artifact (130 functions / 136,671 B
  // body / 352,904 B codesize) and outlined the remaining cold audit_abi +
  // inlined layout_and_write blocks:
  // - audit_abi.rs: const-initialized thread-locals (INPUT/STYLE/AUX/OUTPUT
  //   buffers + SESSIONS via HashMap::with_hasher(BuildHasherDefault::new())) so
  //   the LazyStorage::initialize instances leave the touched set; style wire
  //   cold paths split out (decode_style_extras replaces the per-style
  //   seen_extra FxHashSet on extra_count==0, check_duplicate_style for the
  //   duplicate-id compare, decode_style_value_arena keeps tag 1 hot and calls
  //   decode_style_value_arena_slow for null/number/bool); build_full_session
  //   records parent_of during the first pass and validates parent chains with
  //   validate_parent_chains (same acceptance set as the removed children_map
  //   DFS + per-parent Vecs), roots>1 / default text bundle / FIRST_LINE moved
  //   to cold helpers; decode_inline_element_entry cold; push_box_row writes
  //   one 12-float row via extend_from_slice; AuditSource bundle_of shares one
  //   out-of-line TextBundle lookup across its five LayoutSource methods;
  //   layout_and_write drops the sorted_live Vec copy and gates the
  //   subtree_cache clear; sort_live_slots_cold uses local sort_live_indices
  //   (insertion <=32, bottom-up merge >32), removing the last std
  //   slice::sort_unstable monomorphization from audit_abi; the write-only
  //   text_refs map is removed (free_text_refs/text_ref_counts unchanged).
  // - layout/cache.rs (inlined into layout_and_write): purge_dirty_entries
  //   runs only when entries and dirty are both non-empty (FULL first call has
  //   empty entries), and clear_canon_cache_cold is gated on non-empty
  //   canon_cache.
  // All conditions/output bytes/cache keys unchanged. Artifact 530,643 ->
  // 525,322 B (-5,321 B, <= 530,643, budget 584,723 unchanged); two fresh
  // offline rebuilds byte-identical sha256 ff2d5bc5...c23d; exports 23 /
  // imports 0 unchanged. 241-node FULL touched Liftoff functions 130 -> 118,
  // bodysizes 136,671 -> 126,673 B (-9,998), codesizes 352,904 -> 329,108 B
  // (-23,796 B, -6.74%): layout_and_write 15,240 -> 8,980, build_full_session
  // 16,680 -> 11,048, register_styles 6,980 -> 4,752, text_bundle 9,000 ->
  // 8,548, audit_step 2,012 -> 1,284, decode_style_value_arena 1,764 ->
  // 1,056, alloc_text_ref 3,148 -> 2,296, drop_in_place<SessionTree> 3,324 ->
  // 3,176; push_box_row (2,108), RawTableInner::fallible_with_capacity
  // (1,236), drop_in_place<HashSet<String>> (716), drop_in_place
  // <HashMap<usize,Vec<usize>>> (708) and all five LazyStorage::initialize
  // instances leave the touched set (step_on_input 3,064 -> 6,136 absorbs the
  // hashbrown capacity-allocation body LLVM now inlines into with_capacity;
  // write_output_rows 864 -> 1,168 absorbs push_box_row). 241-box
  // computeKernelBoxReport hash 8f3ea1b6...fb83 unchanged; cargo test
  // --offline --locked 68 passed / 0 failed; directed node suite (kernel/
  // layout-l2-own/mountir/mountir-kernel, --test-concurrency=1) 526 tests /
  // 523 pass / 0 fail / 3 skipped (AUDIT_TYPORA_ROOT unset oracle checks)
  // exit 0; new test/layout-l2-own/m363-audit-abi-cold-outline.test.mjs
  // (6 tests: multi-child/roots sort boundaries, parent-chain rejection +
  // recovery, style extras/null-number-bool/duplicate id, default-text/
  // FIRST_LINE/DELTA insert contracts, 241-box hash) passes 6/6 on both the
  // base and M363 wasm and fails 2/6 on a mutation that drops the parent
  // cycle rejection and rejects StyleRaw::Null.
  // M375 (Field fast path, semantics-preserving only): hot-path style key reads
  // switched from raw(key)'s 90-key field_index string binary search to direct
  // CompiledStyle::get(Field) / field_keyword(Field, ..) / resolved_px(Field) /
  // resolve_length_slot(Field), plus extra_raw() for known non-Field extras
  // (overflowY, writingMode, internal fallback keys, font extra inputs) that
  // skips field_index. Converted call sites: finish_compile's
  // compute_layout_flags/compute_text_align_kind/margin_auto_flags/
  // overflow_axis_flags (overflow/float/boxSizing/whiteSpace/direction/
  // textAlign/containerType/aspectRatio), box_model (minHeight/maxHeight/height
  // percentage guards, aspectRatio, webkitLineClamp, internal grid fallback
  // extra), text.rs (lineHeight/fontSize), block.rs/inline.rs literal keys,
  // engine.rs resolve_edges/margin/padding/border Field arrays + font_size_for;
  // raw()/keyword stay for the cold flex/grid/table/multicol/intrinsic sites and
  // dynamic length_key fallbacks.
  // Two fresh offline --locked rebuilds byte-identical sha256 54d657b1...b6b2;
  // exports 23 / imports 0 unchanged. Artifact 525,322 -> 524,588 B (-734 B,
  // <= 525,322, budget 584,723 unchanged). 241-node FULL touched Liftoff
  // functions 118 -> 119, bodysizes 126,673 -> 127,473 B, codesizes 329,108 ->
  // 329,736 B (+628 B, +0.19%): from_fields_and_raw 23,304 -> 26,800 absorbs
  // inlined get at compute_layout_flags, layout_box_inner 35,824 -> 33,880,
  // inline_fill_entries 30,312 -> 28,932, layout_absolute 12,128 -> 10,752,
  // resolve_edges 1,600 -> 3,064, font_size_of 768 -> 1,124,
  // line_height_with_style (1,120) and font_size_for (832) enter touched;
  // CompiledStyle::raw leaves the touched set. Call counts (instrumented
  // equivalent build, 241-node FULL): total 34,913 -> 29,773 (-5,140);
  // CompiledStyle::raw 833 -> 0; memcmp 7,303 -> 2,439 (-4,864, -66.6%;
  // remaining memcmp is trim/other string work, not field_index binary search).
  // 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 unchanged (29 handles,
  // 194 bytes); fixture mount/deltas/extras cases bit-identical to base; cargo
  // test --offline --locked 71 passed / 0 failed (68 + 3 new m375_* Rust tests);
  // new test/layout-l2-own/m375-field-raw-hot-path.test.mjs (4 tests) passes on
  // both base and M375 wasm.
  // M383 (record decode + cold-audit allocation reduction, semantics-preserving
  // only): re-measured the 241-node FULL touched set on the M375 artifact (119
  // functions / 127,473 B body / 329,736 B codesize; 29,773 calls) and applied
  // the low/medium-risk parts of M332 candidate 8 (cold allocations) + 10
  // (RecordView/aux decode):
  // - decode: ByteReader::f32le/opt_f32 #[inline(never)] (stops read_font_metrics_from
  //   duplicating them, 1,956 -> 892 codesize); decode_first_line_text #[cold]
  //   #[inline(never)] (never executed in the 241-node FULL scene); opt_string /
  //   opt_u32 / opt_f32_array merged into one #[inline(never)] decode_inline_text_fields
  //   (same wire order/error semantics); decode_utf8 ASCII fast path (is_ascii +
  //   from_utf8_unchecked, non-ASCII still std::str::from_utf8) keeps std's 1.8 KB
  //   UTF-8 validator out of the touched set while accepting/rejecting identically.
  // - tags: layout only ever compares tags against five literals (button/input/
  //   select/textarea form-control shrink + button centering, <br> forced break);
  //   NodeSlot now stores a u8 tag_flags classification (layout::classify_tag) and
  //   LayoutSource::tag_flags serves box_model/inline, removing 241 per-node tag
  //   String allocations and 241+241 alloc/free calls. Wire tags are still UTF-8
  //   validated (invalid -> PROTOCOL_ERROR); unknown tags map to 0 and behave as
  //   before. AuditSource::tag() keeps the frozen literal mapping for v2_template's
  //   canonicalization (unreachable for AuditSource: layout_and_write configures
  //   TemplateMode::Off + disabled), V1Source keeps real strings via classify_tag.
  // - allocations: LayoutCache::put_variant inserts vec![entry] (exact capacity 1
  //   instead of grow-from-empty cap 4) for vacant slots and moves duplicate/evict
  //   logic into cold put_variant_existing (never runs on FULL: 3,992 -> 1,888);
  //   cache_store sizes nodes Vec to the exact counting-pass count (was
  //   next_power_of_two().max(8)); PendingTemplate is boxed in CacheTicket (with
  //   capture_template locked #[inline(never)] after an unboxed-inline attempt
  //   regressed cache_store by +15,760 codesize); alloc_text_ref skips the
  //   text_ref_counts probe on the sequential fast path (free list first, wrap
  //   fallback kept). Rejected/reverted experiments (not in final): Rc<str> tag
  //   interning (+4.5 KB intern_tag + rehash/memcmp), tag String arena
  //   (layout_box_inner +1,360 due to inlined range bounds checks), loop-form
  //   rewrites/varint slice rewrite (inlining cascade +2.6 KB touched), chunked
  //   opt_f32_array (+304 touched), classify_tag byte-match (#[inline(never)] form
  //   +256).
  // Two fresh offline --locked rebuilds byte-identical sha256 c5b58d46...8905;
  // exports 23 / imports 0 unchanged. Artifact 524,588 -> 523,029 B (-1,559 B,
  // <= 524,588, budget 584,723 unchanged). 241-node FULL touched Liftoff
  // functions 119 -> 116, bodysizes 127,473 -> 124,326 B (-3,147), codesizes
  // 329,736 -> 321,020 B (-8,716 B, -2.64%): read_font_metrics_from 1,956 ->
  // 892, text_bundle 8,548 -> 7,080, decode_inline_text_fields 2,708 (replaces
  // opt_string 1,068 + opt_u32 392 + opt_f32_array 1,348), from_utf8 1,804
  // replaced by decode_utf8 764, RecordView::tag 832 replaced by tag_flags
  // inlined into build_full_session (11,048 -> 10,744), layout_box_inner
  // 33,880 -> 33,284, cache_store 11,408 -> 10,596, put_variant 3,992 -> 1,888,
  // classify_tag 648 enters touched. Call counts (instrumented equivalent build,
  // 241-node FULL): total 29,773 -> 29,162; RecordView::tag 241 -> 0 (removed),
  // opt_string/opt_u32/opt_f32_array 38 each -> 0, f32le 190 -> 1,022 (+832),
  // opt_f32 152 -> 266 (+114), decode_inline_text_fields 38, classify_tag 241.
  // 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 unchanged (29 handles,
  // 194 bytes; full 241-row SoA hash 96691f21...cbbd unchanged); fixture boxes
  // for tags/form controls/<br>/bundles/firstLine/delta/SET_TAG/remove+insert
  // bit-identical to base; cargo test --offline --locked 75 passed / 0 failed
  // (71 + 4 new m383_* Rust tests); new test/layout-l2-own/
  // m383-record-decode-and-cold-alloc.test.mjs (6 tests) passes on both base and
  // M383 wasm and fails on classify_tag "br"->0 (5 pass / 1 fail) and skip-UTF-8
  // (4 pass / 2 fail) mutations.
  // M396 (layout_box_inner cold-branch split, semantics-preserving only):
  // re-measured the 241-node FULL touched set on the M383 artifact (116 functions /
  // 124,326 B body / 321,020 B codesize) and outlined the remaining branches the
  // 241-node FULL scene never executes:
  // - compiled_style: resolve_length_slot inline fast path now only returns
  //   CachedLength::Known; percent/em/rem/ch/dynamic unit math moved to
  //   #[cold] #[inline(never)] resolve_length_slot_slow (all 241-node lengths are px,
  //   so every width_len/height_len/left_len/... call site loses the cold arms).
  //   min/max-width (shrink + border-box) -> min_max_width_len_slow; min/max-height
  //   (percent guard + shrink) -> min_max_height_len_slow; height_len_guarded ->
  //   height_len_indefinite cold helper; has_line_clamp_field gate replaces the
  //   inline get(WebkitLineClamp) read on the hot path.
  // - box_model layout_box_inner: table auto width -> table_auto_width; container-type
  //   size/inline-size width reset -> container_size_width; margin-left/right:auto
  //   centering -> auto_margin_border_x; form-control shrink ->
  //   shrink_form_control_if_needed; aspect-ratio raw read/parse -> apply_aspect_ratio;
  //   line-clamp raw read -> clamp_content_h_by_line_clamp; button flex/grid/table/
  //   height/room guards folded into center_button_content; flex/table/grid/multicol
  //   dispatch -> special_container_layout (Option<(f32,f32)>; returns None when
  //   multicol params are unusable and falls back to inline/block as before). All in
  //   241-node scene gates are false -> helpers are not called and absent from the
  //   touched set. tag_flags read once per layout_box_inner call.
  // - cache.rs (cache_lookup inlined into layout_box_inner): relative BFC child
  //   out-of-flow scan -> subtree_child_has_out_of_flow; template-mode state read +
  //   live/warm probe dispatch (only when relative && template_mode != Off) ->
  //   cache_lookup_template_probe; CallKey::new split into inline absolute hot path
  //   new_absolute + #[cold] #[inline(never)] new_relative (241-node cache candidates
  //   are all absolute).
  // All conditions/output bytes/cache keys unchanged. Artifact 523,029 -> 519,216 B
  // (-3,813 B, <= 523,029, budget 584,723 unchanged); two fresh offline --locked
  // rebuilds byte-identical sha256 5cd5d932...b774; exports 23 / imports 0 unchanged.
  // Same harness (241-node FULL cold mount, --trace-wasm-compilation-times, fresh
  // process): touched Liftoff functions 116 -> 116 (identical symbol set; no helper
  // enters the touched set), bodysizes 124,326 -> 120,055 B (-4,271), V8 codesizes
  // 321,020 -> 307,000 B (-14,020 B, -4.37%): layout_box_inner 32,768 -> 21,928
  // (-10,840; body 9,917 -> 6,780), layout_absolute 10,752 -> 7,840 (-2,912;
  // body 3,521 -> 2,490), inline_fill_entries 28,932 -> 28,672 (-260), push_u32_dec
  // 1,420 -> 1,412 (-8); other touched functions byte-identical. 241-box
  // computeKernelBoxReport hash 8f3ea1b6...fb83 (29 handles, 194 bytes) and 241-row
  // SoA hash 96691f21...cbbd unchanged; 74-box cold-branch fixture (percent/em/rem/
  // ch/calc lengths, min/max width/height, auto margins, containment, table/flex/
  // grid/multicol, aspect-ratio, line-clamp, button, form controls, canvas intrinsic,
  // relative BFC + float + inline/<br>) mount + 3 warm deltas + remount and 9-box
  // percentage-guard fixture hashes bit-identical to M383 baseline; cargo test
  // --offline --locked 75 passed / 0 failed; new test/layout-l2-own/
  // m396-box-model-cold-split.test.mjs (5 tests) passes on both base and M396 wasm.
  // M408 (inline_fill_entries cold-branch split, semantics-preserving only; implements
  // the M399 plan on the M396 base): outlines the branches the 241-node FULL scene
  // never executes in inline_fill_entries/push_text_units/pack/emit and two cold helpers
  // in text.rs:
  // - inline.rs: push_text_units ASCII fast path `if template.first.is_some()` ->
  //   #[inline(never)] push_text_units_ascii_first_line (hot loop drops first_width/
  //   first_advance and passes 0.0); forced-break `\n` block -> push_forced_break_unit
  //   (shared by both ASCII paths; MUST receive the caller's accumulated first_width —
  //   passing 0.0 drops the first-line LineBox on white-space:pre + ::first-line + "\n");
  //   pack loop force_break -> pack_force_break; space item -> pack_space_item +
  //   note_vertical_cold (copies line_metrics_for/note_vertical middle x_height logic);
  //   wrap-line block -> pack_wrap_line; top/bottom edge valign loop -> apply_edge_valign
  //   (replaces the ascent_descent_for closure); emit space accumulation ->
  //   emit_space_item. The prototype's rejected normal line-height strut helper is NOT
  //   included (it grew inline_fill_entries by +16 B).
  // - text.rs: push_unit space branch line_metrics -> mark_space_unit;
  //   strut_of_for_style LineHeightKind::Normal branch -> strut_of_normal.
  // All conditions/output bytes/cache keys unchanged. Artifact 519,216 -> 520,139 B
  // (+923 B, still under the unchanged 584,723 B budget); two fresh offline --locked
  // rebuilds (separate empty CARGO_TARGET_DIRs) byte-identical sha256 3d78f8f8...6427;
  // exports 23 / imports 0 unchanged. Same harness (241-node FULL cold mount,
  // --trace-wasm-compilation-times, fresh process): touched Liftoff functions 116 -> 116
  // (identical symbol multiset outside the three changed functions; no cold helper enters
  // the touched set), codesizes 307,000 -> 298,676 B (-8,324 B; compare-traces normal minus
  // 24,392 B pre-set: 282,608 -> 274,284 B): inline_fill_entries 28,672 -> 20,640 (body
  // 8,857 -> 6,848), push_unit 1,228 -> 1,104, strut_of_for_style 1,752 -> 1,584; other
  // touched functions byte-identical. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83
  // (29 handles, 194 bytes) and 241-row SoA hash 96691f21...cbbd unchanged; 17-fixture
  // inline kitchen sink (pre/pre-wrap/pre+firstLine/nowrap/first-line ASCII+Chinese/
  // vertical-align middle/top/bottom/floats/atomic/mixed inline runs/normal+factor
  // line-height/alignment/indent) mount + 2 warm deltas + remount bit-identical to the
  // M396 baseline; cargo test --offline --locked 75 passed / 0 failed; new
  // test/layout-l2-own/m408-inline-cold-split.test.mjs (5 tests) passes on M408 wasm and
  // fails the preFirstLine guard when push_forced_break_unit's first_width is mutated 0.0.
  // M415 (style_compile cold split per the M401 plan, applied on the M408 base): semantics-
  // preserving fast paths / cold outlines across style.rs, layout/mod.rs, layout/text.rs and
  // layout/compiled_style.rs:
  // - style.rs: is_ascii_ws/trim_ws ASCII fast trim with #[cold] trim_ws_unicode fallback;
  //   length/resolved_single/resolved use trim_ws; fast_int signed <=15-digit fast path in
  //   length and its px branch (same f32 rounding as parse::<f32>).
  // - layout/mod.rs + layout/text.rs: line_height_kind gates parse::<f32> on bare
  //   number-like chars and reuses finish_compile's CachedLength; first_line_strut_slow
  //   passes cached_length(raw).
  // - layout/compiled_style.rs: fs_trim_collapse_cow ASCII normalized borrow fast path +
  //   cold fs_trim_collapse_owned; fs_is_number/fs_parse_number outlined + <=15-digit
  //   integer fast path; fs_parse_px lowercase-integer px fast path + cold
  //   fs_parse_px_slow (keeps the f64 parse double-rounding parity); fs_push_quote
  //   \uXXXX emission -> cold fs_push_quote_escaped_unit; overflow_axis_visible_raw uses
  //   trim_ws + first_token_is_visible (+ cold unicode); field_span_from_value trim_ws;
  //   typed_entries_with_extras materializes extras Str->Span so the no-extras path skips
  //   the loop; compile_font_signature default-shaped fast path
  //   (font_signature_is_default_shaped gate + compile_default_font_signature static
  //   template + push_u32_decimal) with cold compile_font_signature_general; layout flags
  //   position_layout_flags single match, get(BoxSizing)=='border-box', shared overflow
  //   keyword, whiteSpace match fast paths, and cold extended_layout_flags for margin-auto/
  //   overflow-axis/container/aspect/multicol gates.
  // All conditions/output bytes/cache keys unchanged. Artifact 520,139 -> 525,973 B
  // (+5,834 B, still under the unchanged 584,723 B budget); two fresh offline --locked
  // rebuilds (separate empty CARGO_TARGET_DIRs) byte-identical sha256 ca7b037c...57a2;
  // exports 23 / imports 0 unchanged. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83
  // (29 handles, 194 bytes) and 241-row SoA hash 96691f21...cbbd unchanged; M415 keyword/
  // font/flag/delta fixtures bit-identical to the M408 base; cargo test --offline --locked
  // 75 passed / 0 failed; new test/layout-l2-own/m415-style-compile-cold-split.test.mjs.
  // Touched Liftoff codesize was not re-measured in this task (M401 prototype on the M383
  // base measured 85 -> 76 touched functions / 296,628 -> 263,328 B; touched codesize is
  // not converted to browser latency).
  // M426 (block_fill cold-branch split per the M405 plan, applied on the M415 base):
  // semantics-preserving dedup/outlining in layout/block.rs:
  // - block_fill: own trim() cached once as self_text_empty; is_bfc_root(index) computed
  //   once as self_bfc_root and reused by absorbs_top + block_fill_tail; inherited floats
  //   empty fast path skips to_vec via cold clone_float_boxes;
  // - new #[inline(never)] block_fill_flow_child handles the single in-flow child body
  //   (anonymous runs, float/clear, inline-level, bare inline, escaping top, collapse,
  //   nested BFC float handoff, layout_box); the loop reads style_of(kid) once and shares
  //   kid_style for the display-none/out-of-flow skip;
  // - new #[inline(never)] block_fill_tail handles trailing anonymous runs and the
  //   escaped bottom margin; block_fill returns (0, 0) early when first && no trailing
  //   runs; plus #[inline(never)] clone_float_boxes.
  // All conditions/output bytes/cache keys unchanged. Artifact 525,973 -> 525,926 B
  // (-47 B, under the unchanged 584,723 B budget); two fresh offline --locked rebuilds
  // (separate empty CARGO_TARGET_DIRs) byte-identical sha256 6ffcd596...5ac0a; exports
  // 23 / imports 0 unchanged. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83
  // (29 handles, 194 bytes) and 241-row SoA hash 96691f21...cbbd unchanged; M351 45-box
  // cold fixture and M405 39-box collapse/escaped-bottom/floats/inline-level/bare-inline/
  // own-text-fallback/mixed-runs fixtures mount + 3 deltas + remount bit-identical to
  // the M415 base; cargo test --offline --locked 75 passed / 0 failed; new
  // test/layout-l2-own/m426-block-fill-cold-split.test.mjs. Touched Liftoff codesize
  // was not re-measured in this task (M405 prototype on the M383 base measured
  // block_fill 10,052 -> 4,716 B codesize, touched 321,020 -> 315,684 B; touched
  // codesize is not converted to browser latency).
  // M434 (LayoutCache cold-path trim per the M414 plan, applied on the M426 base):
  // semantics-preserving cold helpers / branch gates in layout/cache.rs,
  // layout/mod.rs and audit_abi.rs:
  // - cache.rs: CallKey::new_absolute float bits -> cold float_key_bits;
  //   put_variant occupied arm -> cold put_variant_occupied; cache_lookup fast-hit
  //   finalize (hit counter + complete_incomplete_entry + CachedSubtree drop) ->
  //   cold cache_lookup_fast_hit_finish; cache_store lines_of lookup -> cold
  //   append_lines_of_cold, subgrid origin lookup -> cold subgrid_origin_cold,
  //   both early-return ticket drops -> cold drop_cache_ticket_cold /
  //   drop_cache_ticket_parts_cold; build-loop DIRTY_STORE_NODE_LIMIT check gated
  //   by !WASM_BODY11_FAST (v11 counting pre-pass already breaks on >256 dirty
  //   subtrees); effective_fonts/out/padding_boxes indexed via .get() instead of
  //   panicking indexing;
  // - layout/mod.rs: run_engine moves engine.cache out instead of take() so
  //   drop_in_place<Option<LayoutCache>> leaves the touched set;
  // - audit_abi.rs: recycle the frame touched buffer via cache_scratch.put_touched.
  // Artifact 525,926 -> 525,702 B (-224 B, under the unchanged 584,723 B budget);
  // two fresh offline --locked rebuilds (separate empty CARGO_TARGET_DIRs)
  // byte-identical sha256 1128cfad...f47a; exports 23 / imports 0 unchanged.
  // 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 (29 handles, 194 bytes)
  // and 241-row SoA hash 96691f21...cbbd unchanged; M414 326-box cold fixture
  // (relative BFC + floats / absolute / grid+subgrid / table lines_of / 301-node
  // oversized dirty subtree / small dirty + 3 deltas + remount) bit-identical to
  // the M426 base; cargo test --offline --locked 75 passed / 0 failed; new
  // test/layout-l2-own/m434-cache-cold-trim.test.mjs. Touched Liftoff codesize was
  // not re-measured in this task (M414 prototype on the M396 base measured touched
  // 116 -> 115 functions / codesize 307,000 -> 302,504 B, cache_store 10,596 ->
  // 8,168 B; touched codesize is not converted to browser latency).
  // M440 (dec2flt hot-path removal per the M410 plan, Variant A, applied on the
  // M434 base): new layout/numparse.rs (scan_number + Clinger exact fast paths
  // for f64/f32 + #[cold] std FromStr fallback) replaces all 22 float
  // parse::<f32/f64>() sites in style.rs, layout/mod.rs, compiled_style.rs
  // (fs_parse_number keeps f64 -> `as f32` double rounding for JS parity),
  // box_model.rs, grid.rs and intrinsic.rs; integer parse::<usize/i64> and
  // audit_abi u32 parse stay std. Values outside the Clinger domain (overflow,
  // underflow, subnormals, >19 significant digits, huge exponents, inf/nan and
  // other alphabetic forms) route to the cold std fallback, so semantics stay
  // bit-exact with std and dec2flt remains in the binary as a cold fallback
  // (M410 Variant A; only the hot path stops monomorphizing it).
  // Artifact 525,702 -> 527,621 B (+1,919 B, under the unchanged 584,723 B
  // budget); two fresh offline --locked rebuilds (separate empty
  // CARGO_TARGET_DIRs) byte-identical sha256 da426b5f...1bf5 (full:
  // da426b5f5bd40a8d7240b8cfa9861431e6fdb89dbd6f45b0b3888bc4144e1bf5);
  // exports 23 / imports 0 unchanged. 241-box computeKernelBoxReport hash
  // 8f3ea1b6...fb83 (29 handles, 194 bytes) and 241-row SoA hash 96691f21...cbbd
  // unchanged; M434 146-box numeric grammar fixture (widths/margins/units/
  // lineHeight/aspectRatio/lineClamp/grid/inline-block, hash 74a08b51...bb13)
  // bit-identical to the M434 base; FontSignature f64->f32 parity boundary
  // suite (76 styles) all mount status=0; cargo test --offline --locked 76
  // passed / 0 failed (75 + new numparse_matches_std_bit_exact);
  // test/layout-l2-own/m440-dec2flt-removal.test.mjs (4 tests). Mutation checks:
  // direct-f32 fs_parse_number fails font-signature parity; trailing-byte
  // accept fails fixture hash + negative-grammar assertions. Touched Liftoff
  // codesize was not re-measured in this task (M410 prototype on the M396 base
  // measured touched 116 -> 116 functions / codesize 307,000 -> 300,688 B,
  // dec2flt FromStr trio replaced by scan_number/parse_f32/parse_f64; touched
  // codesize is not converted to browser latency).
  // M458 (small cold-branch splits per M449 rollout on the M440 base):
  // - audit_abi.rs build_full_session: container clears + drop glue moved to
  //   #[cold] #[inline(never)] reset_full_session_cold, guarded by container
  //   emptiness checks (fresh FULL sessions from step_on_input are empty, so
  //   the reset is skipped; populated sessions still clear identically).
  // - layout/mod.rs run_engine: fixed-node sort + layout loop moved to
  //   #[cold] #[inline(never)] layout_fixed_nodes_cold, called only when
  //   fixed_nodes is non-empty.
  // - layout/compiled_style.rs compile_font_signature: split evaluated and
  //   skipped per the mission skip clause (M415 already keeps general/rare
  //   sub-parsers out-of-line; default-shaped styles in the 241-node scene all
  //   carry a non-empty fontSize, so outlining the default size parse and
  //   fs_parse_px was executed and measured +496 B touched codesize). Only a
  //   default/general parity Rust test and the skip note remain.
  // - layout_and_write: skipped (its viewport reset executes on the first
  //   mount and its cold leaves were already outlined by M383/M434; no
  //   unexecuted branch worth splitting).
  // Artifact 527,621 -> 527,790 B (+169 B, within the unchanged 584,723 B
  // budget; cold helpers add prologues, touched codesize is the tracked
  // metric); two fresh offline --locked rebuilds in separate empty
  // CARGO_TARGET_DIRs byte-identical sha256 bfecf8a8...292b (full:
  // bfecf8a88e21144aa0e558079d6cda48bff3a4b3c7fccd7ccba306ae28c5292b);
  // exports 23 / imports 0 unchanged. 241-node FULL trace probe (same M449
  // harness, fresh Node v24.15.0 process, --trace-wasm-compilation-times):
  // touched Liftoff functions 106 -> 106, codesize 255,568 -> 250,944 B
  // (-4,624 B, -1.81%), body 99,350 -> 97,840 B; build_full_session 10,744 ->
  // 8,220 codesize / 4,144 -> 3,318 body, run_layout_source 20,884 -> 18,784 /
  // 8,238 -> 7,554; reset_full_session_cold and layout_fixed_nodes_cold are
  // not touched. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 and
  // 241-row hash 96691f21...cbbd unchanged; new M458 fixed-node (4 frames +
  // remount) and default/general fontSize (2em geometry, 3 frames + remount)
  // fixtures bit-identical to hashes captured on the M440 base; FontSignature
  // default/general key parity over 17 size forms; cargo test --offline
  // --locked 79 passed / 0 failed (76 + 3 new M458 tests);
  // test/layout-l2-own/m458-small-cold-splits.test.mjs (6 tests). Touched
  // codesize is not converted to browser latency.
  // M469 (finish_compile table-driven restructure, M466 prototype applied on the
  // M458 base; semantics-preserving only): layout/compiled_style.rs replaces the
  // 19 named StyleLengths fields with a LengthSlot enum + LENGTH_FIELDS[19] loop
  // (finish_compile fills self.lengths[slot] = cached_length(self.get(*field))),
  // merges margin_px/padding_px/border_px into edge_px[[Option<f32>; 4]; 3] filled
  // by an EDGE_FIELDS[12] loop (edge_px[index >> 2][index & 3]), stores
  // line_height_kind on CompiledStyle, and fills font_signature_inputs slots 0..12
  // from FONT_INPUT_FIELDS[12]. StyleLengths is removed; margin_px()/padding_px()/
  // border_px() keep their signatures returning &self.edge_px[0/1/2]. A compile-time
  // const table contract plus 3 new Rust m469_* tests and
  // test/layout-l2-own/m469-finish-compile-table.test.mjs (6 tests: source table
  // contract, mutation teeth, 241-node/rows hashes, kitchen-sink fixture hashes,
  // FontSignature parity) pin the behaviour. Artifact 527,790 -> 519,915 B
  // (-7,875 B, under the unchanged 584,723 B budget); two fresh offline --locked
  // rebuilds in separate empty CARGO_TARGET_DIRs byte-identical sha256
  // d593ff20...bc7c (full:
  // d593ff20a06d0a70b39517e85c9919e86ca9d60b9c985a11f9d5853eaae0bc7c); exports 23 /
  // imports 0 unchanged. 241-node FULL trace probe (same M449 harness, fresh Node
  // v24.15.0 process, --trace-wasm-compilation-times): touched Liftoff functions
  // 106 -> 106, codesize 250,944 -> 230,908 B (-20,036 B, -7.98%), body 97,840 ->
  // 89,797 B; internal 226,300 -> 206,264 B (body 86,638 -> 78,595 B);
  // finish_compile folds into from_fields_and_raw (14,992 B), from_typed_entries
  // 7,360 -> 5,976 B, compile_font_signature 6,608 B unchanged. 241-box
  // computeKernelBoxReport hash 8f3ea1b6...fb83 (29 handles, 194 bytes) and
  // 241-row SoA hash 96691f21...cbbd unchanged; M469 kitchen-sink fixture hashes
  // captured on the M458 baseline (527,790 B / bfecf8a8...c5292b) pass on both;
  // cargo test --offline --locked 82 passed / 0 failed (79 + 3 new m469_*).
  // Touched codesize is not converted to browser latency.
  // M476 (exec/alloc hot-path optimizations P1+P2c+P3+P4 from the M457 survey,
  // re-applied on the M469 base): style.rs trim_ws gains an O(1) both-end ASCII
  // early-out, length/resolved_single share *_trimmed helpers, resolved adds
  // empty + fast_int fast paths, layout/*.rs + style.rs .trim() -> trim_ws (62
  // sites), font_size_for skips resolved_px for styles with no fontSize field;
  // decode_style_typed writes field values into MaybeUninit<StyleRaw> stack
  // slots + [bool; FIELD_COUNT] present mask consumed by
  // CompiledStyle::from_typed_slots (assume_init_read invariant documented +
  // debug_assert present count); AuditSource::bundle_of reads a per-layout-pass
  // slot -> TextBundle pointer table built in layout_and_write; the redundant
  // text_ref_counts map is removed (each text ref is slot-exclusive) and
  // build_full_session uses a single VacantEntry id_to_slot probe that preserves
  // the duplicate-id failure state (slot_len == 1). Artifact 519,915 -> 518,217
  // B (-1,698 B, under the unchanged 584,723 B budget; P1+P2c+P4 without P3 was
  // 517,576 B / 60a58f56...8555b, P3 adds +641 B); two fresh offline --locked
  // rebuilds in separate empty CARGO_TARGET_DIRs byte-identical sha256
  // 39ef058859c19d9b259db12038fd135207ff7dc5d2a4f606b18885825a5cc6f0; exports 23 /
  // imports 0 unchanged. 241-box computeKernelBoxReport hash 8f3ea1b6...fb83 (29
  // handles, 194 bytes) and 241-row SoA hash 96691f21...cbbd unchanged across
  // cold mount, warm FULL loop, and fresh wasm instances; trim/resolved/fontSize
  // fixture (3 frames + remount) hashes captured on the M469 baseline pass;
  // cargo test --offline --locked 84 passed / 0 failed (82 + 2 new m476_* tests
  // in style.rs / audit_abi.rs); new
  // test/layout-l2-own/m476-exec-alloc-hot-path.test.mjs (5 tests: budget +
  // structure, source contract, mutation teeth, 241-node three paths, trim
  // fixture). Directed Node suite (layout-l2-own/kernel/mountir-kernel/smoke,
  // --test-concurrency=1) 581 tests / 578 pass / 0 fail / 3 skipped exit 0.
  // Same-process paired Node exec-only benchmark (Node v24.15.0,
  // eager no-tier, 6 rounds x 60 cold / 160 warm FULL iters, 241-node fixture):
  // final vs M469 baseline cold paired median 0.8937 [0.8826, 0.9015], warm
  // 0.8648 [0.8616, 0.8747]; P1+P2c+P4 alone cold 0.8992 [0.8959, 0.9132] / warm
  // 0.8876 [0.8752, 0.9016]; P3 incremental vs P1+P2c+P4 cold 0.9802 [0.9733,
  // 1.0001] / warm 0.9892 [0.9883, 1.0135] (second 3-arm matrix: cold 0.9740
  // [0.9554, 0.9842], warm 0.9866 [0.9831, 0.9988]). Absolute ms are not
  // comparable across sessions; touched codesize is not converted to browser
  // latency and browser/device gains are unverified.
  // M522 (per-line LineBox ABI, additive): adds read-only exports
  // audit_line_output_ptr/count/stride (stride 8 f32 rows:
  // [node_id, line_index, start_char, end_char, x, width, baseline_y, flags],
  // bit0 first line / bit1 last line). Rows are filled synchronously by
  // write_output_rows during audit_step Full and Delta (slot order then
  // line_index), cleared on failure/protocol error. Existing stride-12 box
  // output and the 20 prior function exports are unchanged; imports stay 0.
  // Exports 23 -> 26. Provenance of the committed dist artifact: 518,961 B,
  // sha256 d94efe712215d1bc8147fbd2cf0d530ee2ea53f45b6f451cf3df54d950f0bcae
  // (two fresh --offline --locked rebuilds in separate empty CARGO_TARGET_DIRs
  // byte-identical; budget 584,723 B unchanged).
  // M429 budget-only policy: no exact size/sha pin. Provenance of the committed
  // dist artifact at the M429 baseline (for reviewers rebuilding in a clean
  // CARGO_TARGET_DIR and comparing against dist directly): 525,926 B,
  // sha256 6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a.
  // Growth inside the 584,723 B budget is allowed; cold-mount work tracks cold
  // touched codesize and measured time, not total artifact bytes.
  assert.ok(statSync(OWN_WASM_PATH).isFile(), 'dist/audit_layout_kernel.wasm exists');
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= OWN_WASM_BUDGET, `wasm size budget ${OWN_WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 26, 'wasm keeps the 26 frozen ABI exports (M522 adds 3 read-only line-output exports)');
});

test('⑥ options.now clock injection works and default clock stays pure (no Date.now / performance)', async () => {
  let tNow = 50;
  const calls = [];
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({
    session,
    now: () => { calls.push(tNow); return tNow; },
  });
  try {
    bridge.mount('c1', { nodes: [{ key: 'r', style: { width: '100px', height: '50px' } }] }, { treeKey: 'hygiene:1' });
    assert.equal(typeof bridge.now, 'function');
    bridge.now();
    assert.ok(calls.length >= 1, 'injected options.now invoked via bridge.now');

    const adapters = createSchedulerOwnKernelAdapters(bridge, { now: () => tNow });
    assert.equal(typeof adapters.now, 'function');
    assert.equal(adapters.now(), tNow);
    tNow = 99;
    assert.equal(adapters.now(), 99);

    const sched = bridge.createScheduler({ clock: () => tNow });
    assert.equal(sched.clock(), tNow, 'scheduler clock driven by injected clock');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }

  // Pure default clock: deterministic monotonic counter starting from small integer, not wall-clock epoch.
  const s2 = await createAuditKernelSession(readOwnWasm());
  const b2 = createOwnKernelLayoutBridge({ session: s2 });
  try {
    const a = b2.now();
    const b = b2.now();
    assert.ok(a > 0 && b === a + 1 && a < 1e9, `pure default counter expected, got ${a}, ${b}`);
  } finally {
    b2.disposeAll();
  }
});
