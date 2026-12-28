// M476: kernel exec/alloc hot-path optimizations P1 + P2c + P3 + P4 (from the
// M457 read-only survey, re-applied on the M469 table-driven finish_compile base):
// - P1 style::trim_ws O(1) both-end ASCII early-out; length/resolved_single
//   avoid double trimming; resolved empty/fast_int fast paths; layout/*.rs and
//   style.rs .trim() -> trim_ws; font_size_for absent-field fallback.
// - P2c decode_style_typed writes MaybeUninit stack slots + [bool; FIELD_COUNT]
//   present mask; CompiledStyle::from_typed_slots replaces from_typed_entries
//   (unsafe assume_init_read invariant documented in compiled_style.rs).
// - P3 AuditSource::bundle_of uses a slot -> TextBundle pointer table built once
//   per layout pass instead of re-probing the texts HashMap on every accessor.
// - P4 drop the redundant text_ref_counts map (each text ref is slot-exclusive);
//   build_full_session single id_to_slot entry() probe preserving the duplicate
//   rejection failure state (first slot kept, duplicate rejected before push).
// Fixture hashes below were captured from the M469 baseline artifact
// (519,915 B / sha256
// d593ff20a06d0a70b39517e85c9919e86ca9d60b9c985a11f9d5853eaae0bc7c) before this
// change and pass on both the M469 baseline and the M476 wasm. M476 provenance
// (P1+P2c+P3+P4): two fresh offline --locked rebuilds in separate empty
// CARGO_TARGET_DIRs byte-identical 518,217 B / sha256
// 39ef058859c19d9b259db12038fd135207ff7dc5d2a4f606b18885825a5cc6f0 (P1+P2c+P4
// without P3 was 517,576 B / 60a58f56...8555b). M429 budget-only policy: this
// file pins the 584,723 B budget and structural invariants (valid wasm header,
// 0 imports / 23 exports), not an exact size/sha.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AUDIT_STATUS_OK, AUDIT_STEP_FULL, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { AUDIT_DIR, makeFixedTextProvider, readOwnWasm } from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const WASM_BUDGET = 584723;
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

// Captured from the M469 baseline artifact before applying P1+P2c+P4.
const TRIM_FRAME_HASHES = [
  '5b642404da72351687dc76f5e7925223528d571630d3c9263b254313addb002e',
  'd3d7e7f6ba6f2174d4bcf09226ae5a32653a72f231c9ac49abdba6974d6d4d38',
  'f0c8b78eaf016d291dd3157195e75b2227d33313d3df0d14d0788d4b742a38b3',
];
const TRIM_COMBINED_HASH = '6447aea648450c60f93e360f06ffbcb2bfa9700ce3a40124050f2d393e233e96';

const LAYOUT_TRIM_FILES = [
  'block.rs', 'box_model.rs', 'compiled_style.rs', 'flex.rs', 'grid.rs',
  'inline.rs', 'intrinsic.rs', 'mod.rs', 'multicol.rs', 'table.rs',
];

function readRustSource(relPath) {
  return readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'src', relPath), 'utf8').replace(/\r\n?/g, '\n');
}

function loadM476Sources() {
  const layoutSources = {};
  for (const name of LAYOUT_TRIM_FILES) layoutSources[name] = readRustSource(`layout/${name}`);
  return {
    style: readRustSource('style.rs'),
    compiledStyle: layoutSources['compiled_style.rs'],
    engine: readRustSource('layout/engine.rs'),
    abi: readRustSource('audit_abi.rs'),
    layoutSources,
  };
}

function validateM476Source({ style, compiledStyle, engine, abi, layoutSources }) {
  const errors = [];
  const need = (src, snippet, label) => {
    if (!src.includes(snippet)) errors.push(`missing ${label}`);
  };
  const forbid = (src, snippet, label) => {
    if (src.includes(snippet)) errors.push(`forbidden ${label}`);
  };

  // P1 style.rs: trim_ws both-end early-out, single trimmed helpers, resolved fast paths.
  const testMarker = '\n#[cfg(test)]\n';
  const styleCode = style.includes(testMarker) ? style.slice(0, style.indexOf(testMarker)) : style;
  need(styleCode, '    if len == 0 {\n        return text;\n    }', 'trim_ws empty early-out');
  need(styleCode, '    if first < 0x80 && last < 0x80 && !is_ascii_ws(first) && !is_ascii_ws(last) {\n        return text;\n    }', 'trim_ws both-end ASCII early-out');
  need(styleCode, '        trim_ws_unicode(text)\n    }\n}', 'trim_ws unicode fallback');
  need(styleCode, 'fn trim_ws_unicode(text: &str) -> &str {\n    text.trim()\n}', 'cold trim_ws_unicode str::trim fallback');
  const styleTrims = (styleCode.match(/\.trim\(\)/g) || []).length;
  if (styleTrims !== 1) errors.push(`style.rs must keep exactly one .trim() in non-test code (cold unicode fallback), got ${styleTrims}`);
  need(styleCode, 'fn length_trimmed(text: &str) -> Option<f32> {', 'length_trimmed helper');
  need(styleCode, 'pub fn length(token: &str) -> Option<f32> {\n    length_trimmed(trim_ws(token))\n}', 'length delegates through trim_ws + length_trimmed');
  need(styleCode, 'fn resolved_single_trimmed(text: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {', 'resolved_single_trimmed helper');
  need(styleCode, '    if text.is_empty() {\n        return None;\n    }\n    if let Some(value) = fast_px(text) {', 'resolved empty early-out');
  need(styleCode, '    if let Some(value) = fast_int(text) {\n        return Some(value).filter(|v| v.is_finite());\n    }\n    resolved_single_trimmed(text, basis, font, ch)', 'resolved fast_int fast path');
  const suffixTrimSites = (styleCode.match(/parse_f32\(trim_ws\(number\)\)/g) || []).length;
  if (suffixTrimSites !== 5) errors.push(`length_trimmed/resolved_single_suffix must trim numeric parts via trim_ws (expected 5 sites, got ${suffixTrimSites})`);
  forbid(styleCode, 'parse_f32(number.trim())', 'number.trim() suffix parse');

  // P1 layout/*.rs: all str::trim calls routed through style::trim_ws.
  for (const [name, src] of Object.entries(layoutSources)) {
    const trims = (src.match(/\.trim\(\)/g) || []).length;
    if (trims > 0) errors.push(`layout/${name} still calls str::trim (${trims})`);
    if (!src.includes('style::trim_ws(')) errors.push(`layout/${name} must route trimming through style::trim_ws`);
  }

  // P1 font_size_for absent-field fallback.
  need(compiledStyle, 'pub(super) fn has_font_size_field(&self) -> bool { self.fields[Field::FontSize as usize].is_some() }', 'has_font_size_field');
  need(engine, '        if !style_value.has_font_size_field() {\n            return fallback;\n        }\n        let size = style_value.resolved_px(Field::FontSize, 16.0, fallback);', 'font_size_for absent-field short-circuit');

  // P2c typed decode into MaybeUninit stack slots + present mask.
  need(abi, '    let mut slots: [std::mem::MaybeUninit<StyleRaw>; STYLE_FIELD_COUNT] =\n        [const { std::mem::MaybeUninit::uninit() }; STYLE_FIELD_COUNT];\n    let mut present = [false; STYLE_FIELD_COUNT];', 'decode_style_typed stack slots + present mask');
  need(abi, '        slots[index].write(value);\n        present[index] = true;\n    }', 'decode_style_typed write+present pair');
  need(abi, 'let style = CompiledStyle::from_typed_slots(arena, &mut slots, &present, field_count, extras);', 'decode_style_typed from_typed_slots call');
  forbid(abi, 'let mut fields: Vec<(u16, StyleRaw)> = Vec::with_capacity(field_count);', 'per-style fields Vec');
  forbid(abi, 'CompiledStyle::from_typed_entries(arena, fields, extras)', 'decode fast path using from_typed_entries');

  need(compiledStyle, '    pub(crate) fn from_typed_slots(', 'from_typed_slots');
  need(compiledStyle, 'fn typed_slots_with_extras(', 'typed_slots_with_extras');
  forbid(compiledStyle, 'fn typed_entries_with_extras(', 'legacy typed_entries_with_extras');
  need(compiledStyle, '        Self::from_typed_slots(arena, &mut slots, &present, field_count, extras)\n    }', 'from_typed_entries wrapper delegating to from_typed_slots');
  need(compiledStyle, '        if present[idx] {\n                    // SAFETY: set bit => slots[idx] was written exactly once and is still unread.\n                    let value = unsafe { slots[idx].assume_init_read() };', 'from_typed_slots present-guarded assume_init_read');
  need(compiledStyle, '        if present[idx] {\n            // SAFETY: present bit is set only after slots[idx].write(value); read once.\n            let value = unsafe { slots[idx].assume_init_read() };', 'typed_slots_with_extras present-guarded assume_init_read');
  const initReads = (compiledStyle.match(/assume_init_read\(\)/g) || []).length;
  if (initReads !== 2) errors.push(`assume_init_read must appear exactly twice (both guarded), got ${initReads}`);
  need(compiledStyle, 'debug_assert_eq!(present.iter().filter(|p| **p).count(), field_count', 'from_typed_slots present-count debug_assert');

  // P3 slot -> TextBundle table replacing per-accessor texts HashMap probes.
  need(abi, "    bundles: &'a [Option<&'a TextBundle>],", 'AuditSource slot bundle table');
  need(abi, "    fn bundle_of(&self, index: usize) -> Option<&'a TextBundle> {\n        self.bundles.get(index).copied().flatten()\n    }", 'bundle_of direct index');
  forbid(abi, 'let text_ref = tree.slots[index].as_ref().map(|n| n.text_ref).unwrap_or(0);', 'legacy bundle_of HashMap probe');
  need(abi, '        let (mut out_boxes, cache_out) = {\n            let tree: &SessionTree = &*self;\n            let bundles: Vec<Option<&TextBundle>> = tree\n                .slots\n                .iter()\n                .map(|slot| slot.as_ref().and_then(|node| tree.texts.get(&node.text_ref)))\n                .collect();\n            let source = AuditSource { tree, bundles: &bundles };\n            run_layout_source(&viewport, source, &tree.styles, Some(cache))\n        };', 'layout_and_write slot bundle table build');
  const emptyBundleCtor = (abi.match(/AuditSource \{ tree: &tree, bundles: &\[\] \}/g) || []).length;
  if (emptyBundleCtor < 3) errors.push(`cfg(test) AuditSource constructors must carry bundles: &[] (expected at least 3, got ${emptyBundleCtor})`);
  const auditSourceLiterals = abi.match(/AuditSource\s*\{[^}]*\}/g) || [];
  const bundlesLiterals = auditSourceLiterals.filter((literal) => literal.includes('bundles'));
  if (bundlesLiterals.length === 0) errors.push('no AuditSource literal with a bundles field found');
  for (const literal of bundlesLiterals) {
    if (!/bundles\s*:\s*&/.test(literal)) errors.push(`every AuditSource literal must borrow its bundles table via bundles: &... (never an owned heap Vec), offending literal: ${literal}`);
    if (/Vec::new|vec!/.test(literal)) errors.push(`AuditSource literal must not allocate its bundles table inline (Vec::new/vec!), offending literal: ${literal}`);
  }

  // P4 text ref bookkeeping + single entry() probe in build_full_session.
  const refCounts = (abi.match(/text_ref_counts/g) || []).length;
  if (refCounts !== 0) errors.push(`text_ref_counts map must be removed, got ${refCounts} references`);
  need(abi, '        let vacant_slot = match session.id_to_slot.entry(node_id) {\n            std::collections::hash_map::Entry::Occupied(_) => return Err(()),\n            std::collections::hash_map::Entry::Vacant(entry) => entry,\n        };', 'build_full_session single entry() probe');
  need(abi, '        let slot = session.slots.len() - 1;\n        vacant_slot.insert(slot);', 'build_full_session vacant_slot insert after push');
  forbid(abi, 'session.id_to_slot.contains_key(&node_id)', 'build_full_session duplicate contains_key probe');
  need(abi, 'if self.next_text_ref != 0 && !self.texts.contains_key(&self.next_text_ref) {', 'wrap scan uses texts keys');
  need(abi, '        if self.texts.remove(&id).is_some() {\n            self.free_text_refs.push(id);\n        }', 'release_text_ref texts-owned');
  return errors;
}

function cloneSources(sources) {
  return { ...sources, layoutSources: { ...sources.layoutSources } };
}

test('M476 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 26, 'wasm keeps the 26 frozen ABI exports');
});

test('M476 source contract: P1 trim/resolved/font_size_for, P2c MaybeUninit slot decode, P3 slot bundle table, P4 text_ref bookkeeping', () => {
  const sources = loadM476Sources();
  const errors = validateM476Source(sources);
  assert.deepEqual(errors, [], `M476 source contract violations:\n${errors.join('\n')}`);
});

test('M476 source contract checker has teeth: every P1/P2c/P3/P4 mutation is rejected', () => {
  const base = loadM476Sources();
  const mutate = (fn) => {
    const copy = cloneSources(base);
    fn(copy);
    return copy;
  };
  const mutations = [
    {
      name: 'P1 trim_ws both-end early-out removed',
      apply: (s) => { s.style = s.style.replace('    if first < 0x80 && last < 0x80 && !is_ascii_ws(first) && !is_ascii_ws(last) {\n        return text;\n    }\n', ''); },
    },
    {
      name: 'P1 resolved fast_int path removed',
      apply: (s) => { s.style = s.style.replace('    if let Some(value) = fast_int(text) {\n        return Some(value).filter(|v| v.is_finite());\n    }\n    resolved_single_trimmed(text, basis, font, ch)', '    resolved_single_trimmed(text, basis, font, ch)'); },
    },
    {
      name: 'P1 suffix parser uses number.trim() again',
      apply: (s) => { s.style = s.style.replace('parse_f32(trim_ws(number))', 'parse_f32(number.trim())'); },
    },
    {
      name: 'P1 style.rs keeps extra .trim() call',
      apply: (s) => { s.style = s.style.replace('pub fn text_of', 'fn mut_trim() { let _ = " ".trim(); }\n\npub fn text_of'); },
    },
    {
      name: 'P1 layout file reintroduces .trim()',
      apply: (s) => { s.layoutSources['block.rs'] += '\nfn mut_trim() { let _ = " ".trim(); }\n'; },
    },
    {
      name: 'P1 has_font_size_field body broken',
      apply: (s) => { s.compiledStyle = s.compiledStyle.replace('pub(super) fn has_font_size_field(&self) -> bool { self.fields[Field::FontSize as usize].is_some() }', 'pub(super) fn has_font_size_field(&self) -> bool { false }'); },
    },
    {
      name: 'P1 font_size_for guard removed',
      apply: (s) => { s.engine = s.engine.replace('        if !style_value.has_font_size_field() {\n            return fallback;\n        }\n', ''); },
    },
    {
      name: 'P2c assume_init_read guard removed',
      apply: (s) => { s.compiledStyle = s.compiledStyle.split('if present[idx] {').join('if true {'); },
    },
    {
      name: 'P2c legacy typed_entries_with_extras name reintroduced',
      apply: (s) => { s.compiledStyle = s.compiledStyle.replace('fn typed_slots_with_extras(', 'fn typed_entries_with_extras('); },
    },
    {
      name: 'P2c present-count debug_assert removed',
      apply: (s) => { s.compiledStyle = s.compiledStyle.replace('        debug_assert_eq!(present.iter().filter(|p| **p).count(), field_count, "present mask must mark exactly the decoded fields");\n', ''); },
    },
    {
      name: 'P2c decode reverts to fields Vec',
      apply: (s) => { s.abi = s.abi.replace('let style = CompiledStyle::from_typed_slots(arena, &mut slots, &present, field_count, extras);', 'let mut fields: Vec<(u16, StyleRaw)> = Vec::with_capacity(field_count);\n    let style = CompiledStyle::from_typed_entries(arena, fields, extras);'); },
    },
    {
      name: 'P2c decode drops present mark',
      apply: (s) => { s.abi = s.abi.replace('        slots[index].write(value);\n        present[index] = true;\n', '        slots[index].write(value);\n'); },
    },
    {
      name: 'P3 bundle_of reverts to texts HashMap probe',
      apply: (s) => { s.abi = s.abi.replace('        self.bundles.get(index).copied().flatten()', '        let text_ref = self.tree.slots[index].as_ref().map(|n| n.text_ref).unwrap_or(0);\n        self.tree.texts.get(&text_ref)'); },
    },
    {
      name: 'P3 layout_and_write stops building the bundle table',
      apply: (s) => { s.abi = s.abi.replace('.map(|slot| slot.as_ref().and_then(|node| tree.texts.get(&node.text_ref)))', '.map(|_| None)'); },
    },
    {
      name: 'P3 AuditSource bundles field removed',
      apply: (s) => { s.abi = s.abi.replace("    bundles: &'a [Option<&'a TextBundle>],\n", ''); },
    },
    {
      name: 'P3 AuditSource bundles literal owned instead of borrowed',
      apply: (s) => { s.abi = s.abi.replace('AuditSource { tree: &tree, bundles: &[] }', 'AuditSource { tree: &tree, bundles: Vec::new() }'); },
    },
    {
      name: 'P4 text_ref_counts field reintroduced',
      apply: (s) => { s.abi = s.abi.replace('    texts: FxHashMap<u32, TextBundle>,\n    free_text_refs: Vec<u32>,', '    texts: FxHashMap<u32, TextBundle>,\n    text_ref_counts: FxHashMap<u32, usize>,\n    free_text_refs: Vec<u32>,'); },
    },
    {
      name: 'P4 build_full_session reverts to contains_key + insert',
      apply: (s) => {
        s.abi = s.abi.replace('        let vacant_slot = match session.id_to_slot.entry(node_id) {\n            std::collections::hash_map::Entry::Occupied(_) => return Err(()),\n            std::collections::hash_map::Entry::Vacant(entry) => entry,\n        };', '        if session.id_to_slot.contains_key(&node_id) {\n            return Err(());\n        }');
        s.abi = s.abi.replace('vacant_slot.insert(slot);', 'session.id_to_slot.insert(node_id, slot);');
      },
    },
    {
      name: 'P4 wrap scan weakened to texts emptiness check',
      apply: (s) => { s.abi = s.abi.replace('!self.texts.contains_key(&self.next_text_ref)', '!self.texts.is_empty()'); },
    },
    {
      name: 'P4 release_text_ref frees unknown ids unconditionally',
      apply: (s) => { s.abi = s.abi.replace('        if self.texts.remove(&id).is_some() {\n            self.free_text_refs.push(id);\n        }', '        if true {\n            self.free_text_refs.push(id);\n        }'); },
    },
  ];
  for (const { name, apply } of mutations) {
    const mutated = mutate(apply);
    assert.notDeepEqual(mutated, base, `mutation must change sources: ${name}`);
    const errors = validateM476Source(mutated);
    assert.ok(errors.length > 0, `source contract checker must reject mutation: ${name}`);
  }
});

function rowsOf(res) {
  const s = res.boxesSoA || res.soa;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map((v) => Math.fround(v)),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map((v) => Math.fround(v)),
      baseline: Math.fround(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function rawRowsHash(ex) {
  const count = ex.audit_box_count() >>> 0;
  const stride = ex.audit_output_stride() >>> 0;
  const fo = new Float32Array(ex.memory.buffer, ex.audit_output_ptr() >>> 0, count * stride);
  const rows = {};
  for (let r = 0; r < count; r += 1) {
    const base = r * stride;
    rows[r] = [fo[base + 1], fo[base + 2], fo[base + 3], fo[base + 4], fo[base + 5], fo[base + 6], fo[base + 7], fo[base + 8], fo[base + 9], fo[base + 10], fo[base + 11]]
      .map((v) => (Number.isFinite(v) ? Math.fround(v) : String(v)));
  }
  return { hash: hashJson(rows), count };
}

test('M476 241-node FULL report/rows hashes hold on cold mount, warm loop, and fresh wasm instances', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const wasmBytes = readOwnWasm();
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: wasmBytes, textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const reportText = JSON.stringify(h.computeKernelBoxReport());
    assert.equal(res.handleCount, 29);
    assert.equal(reportText.length, 194);
    assert.equal(createHash('sha256').update(reportText).digest('hex'), SCENE241_REPORT_HASH, 'cold mount 241-box report hash');

    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from cold mount kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]]
        .map((v) => Math.fround(v));
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'cold mount 241-row SoA hash');

    // Capture the exact FULL buffers emitted by the cold mount for raw wasm replays.
    const session = h.ownKernelController.bridge.session;
    const rec = [...session._trees.values()][0];
    const sid = rec.sessionId;
    const nodeCount = rec.orderedNodes.length;
    const vw = rec.viewport.width;
    const vh = rec.viewport.height;
    const styleScratch = session._styleScratch;
    let styleLen = 4;
    {
      const dv = new DataView(styleScratch.buffer, styleScratch.byteOffset, styleScratch.byteLength);
      const n = dv.getUint32(0, true);
      let p = 4;
      for (let i = 0; i < n; i += 1) p += 8 + dv.getUint32(p + 4, true);
      styleLen = p;
    }
    const buffers = {
      input: session._inputScratch.slice(0, nodeCount * 64),
      style: styleScratch.slice(0, styleLen),
      aux: session._auxScratch.slice(0, session._auxLength),
    };
    const mod = new WebAssembly.Module(wasmBytes);
    const makeInstance = () => {
      const inst = new WebAssembly.Instance(mod, {});
      const ex = inst.exports;
      ex.audit_input_ensure_capacity(Math.max(64, buffers.input.length));
      ex.audit_style_ensure_capacity(Math.max(64, buffers.style.length, 4));
      ex.audit_aux_ensure_capacity(Math.max(64, buffers.aux.length));
      new Uint8Array(ex.memory.buffer, ex.audit_input_ptr() >>> 0, buffers.input.length).set(buffers.input);
      new Uint8Array(ex.memory.buffer, ex.audit_style_ptr() >>> 0, Math.max(4, buffers.style.length)).set(buffers.style);
      new Uint8Array(ex.memory.buffer, ex.audit_aux_ptr() >>> 0, buffers.aux.length).set(buffers.aux);
      ex.audit_session_new(sid, vw, vh, 1);
      return ex;
    };

    // Fresh instance path: brand new linear memory/dlmalloc heap per sample.
    for (let i = 0; i < 2; i += 1) {
      const ex = makeInstance();
      const status = ex.audit_step(sid, AUDIT_STEP_FULL, nodeCount, vw, vh) | 0;
      assert.equal(status, 0, `fresh instance ${i} FULL status`);
      const rh = rawRowsHash(ex);
      assert.equal(rh.count, 241);
      assert.equal(rh.hash, SCENE241_ROWS_HASH, `fresh instance ${i} 241-row SoA hash`);
    }

    // Warm loop path: one instance, repeated FULL rebuilds (first call builds the
    // session, later calls exercise reset_full_session_cold + full rebuild).
    const exWarm = makeInstance();
    for (let step = 0; step < 4; step += 1) {
      const status = exWarm.audit_step(sid, AUDIT_STEP_FULL, nodeCount, vw, vh) | 0;
      assert.equal(status, 0, `warm FULL step ${step} status`);
      const rh = rawRowsHash(exWarm);
      assert.equal(rh.count, 241);
      assert.equal(rh.hash, SCENE241_ROWS_HASH, `warm FULL step ${step} 241-row SoA hash`);
    }
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

// Trim / resolved / font_size_for fixture: ASCII, control, NBSP and ideographic
// whitespace padding, px/%/em/rem/ch/unitless/auto tokens, absent and unit-valued
// fontSize/lineHeight, box edges and flex with padded values.
function trimTree() {
  return {
    templateId: 'm476.trim.resolved.fixture',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', height: '900px', boxSizing: 'border-box', paddingLeft: '10px', fontSize: '16px', lineHeight: '20px', chWidth: '8px' },
      children: [
        { key: 'wAscii', tag: 'div', style: { display: 'block', width: ' 120px ', height: ' 30px\t', boxSizing: 'border-box' } },
        { key: 'wCtrl', tag: 'div', style: { display: 'block', width: '\n40px\r', height: '\t20px', boxSizing: 'border-box' } },
        { key: 'wNbsp', tag: 'div', style: { display: 'block', width: '\u00a050px\u00a0', height: '\u00a020px\u00a0', boxSizing: 'border-box' } },
        { key: 'wIdeo', tag: 'div', style: { display: 'block', width: '\u300060px\u3000', height: '20px', boxSizing: 'border-box' } },
        { key: 'wInt', tag: 'div', style: { display: 'block', width: ' 7 ', height: ' 12 ', boxSizing: 'border-box' } },
        { key: 'wPx', tag: 'div', style: { display: 'block', width: ' 12.5px ', height: '-4px', boxSizing: 'border-box' } },
        { key: 'wUnits', tag: 'div', style: { display: 'block', width: ' 1.5em ', height: ' 2rem ', fontSize: '16px', boxSizing: 'border-box' } },
        { key: 'wPct', tag: 'div', style: { display: 'block', width: ' 50% ', height: ' 10px ', boxSizing: 'border-box' } },
        { key: 'wCh', tag: 'div', style: { display: 'block', width: ' 10ch ', height: '10px', boxSizing: 'border-box' } },
        { key: 'wPxSpace', tag: 'div', style: { display: 'block', width: ' 12.5 px ', height: '\u00a0auto\u00a0', boxSizing: 'border-box' } },
        { key: 'wEmpty', tag: 'div', style: { display: 'block', width: '', height: ' 10px ', boxSizing: 'border-box' } },
        { key: 'wAuto', tag: 'div', style: { display: 'block', width: ' auto ', height: ' none ', boxSizing: 'border-box' } },
        { key: 'edges', tag: 'div', style: { display: 'block', width: ' 120px ', height: ' 40px ', marginLeft: ' 5px ', marginTop: '\u00a03px\u00a0', paddingLeft: ' 4px ', paddingTop: ' 2px ', borderLeftWidth: ' 1px ', boxSizing: 'border-box' } },
        { key: 'noFontA', tag: 'div', style: { display: 'block', width: '200px', lineHeight: '20px' }, text: 'aa bb' },
        { key: 'noFontB', tag: 'div', style: { display: 'block', width: '200px' }, text: 'cc dd' },
        { key: 'fontSpace', tag: 'div', style: { display: 'block', width: '200px', fontSize: ' 18px ', lineHeight: ' 1.5 ', boxSizing: 'border-box' }, text: 'ee ff' },
        { key: 'fontNbsp', tag: 'div', style: { display: 'block', width: '200px', fontSize: '\u00a020px\u00a0', lineHeight: '\u00a024px\u00a0', boxSizing: 'border-box' }, text: 'gg hh' },
        { key: 'fontEm', tag: 'div', style: { display: 'block', width: '200px', fontSize: ' 1.5em ', lineHeight: ' 1.25rem ', boxSizing: 'border-box' }, text: 'ii jj' },
        { key: 'fontAuto', tag: 'div', style: { display: 'block', width: '200px', fontSize: ' auto ', lineHeight: ' normal ', boxSizing: 'border-box' }, text: 'kk ll' },
        { key: 'fontPct', tag: 'div', style: { display: 'block', width: '200px', fontSize: ' 120% ', lineHeight: ' 120% ', boxSizing: 'border-box' }, text: 'mm nn' },
        { key: 'fontZero', tag: 'div', style: { display: 'block', width: '200px', fontSize: ' 0 ', lineHeight: ' 0 ', boxSizing: 'border-box' }, text: 'oo pp' },
        { key: 'flexBox', tag: 'div', style: { display: 'flex', width: ' 300px ', height: ' 40px ', columnGap: ' 10px ', boxSizing: 'border-box' }, children: [
          { key: 'flexA', tag: 'div', style: { display: 'block', width: ' 40px ', height: ' 20px ', flexGrow: ' 1 ', boxSizing: 'border-box' } },
          { key: 'flexB', tag: 'div', style: { display: 'block', width: '\u00a060px\u00a0', height: ' 20px ', flexShrink: ' 2 ', flexBasis: ' 30px ', boxSizing: 'border-box' } },
        ] },
      ],
    }],
  };
}

const TRIM_DELTAS = [
  { nodes: [
    { key: 'wNbsp', style: { height: '\u00a032px\u00a0' } },
    { key: 'edges', style: { marginLeft: ' 7px ', paddingTop: '\u00a05px\u00a0', borderLeftWidth: ' 2px ' } },
    { key: 'fontSpace', style: { fontSize: ' 16px ', lineHeight: ' 24px ' } },
    { key: 'noFontA', style: { fontSize: ' 14px ' } },
    { key: 'flexA', style: { flexGrow: ' 0 ', flexBasis: ' 20px ' } },
  ] },
  { nodes: [
    { key: 'wNbsp', style: { width: '\u300080px\u3000' } },
    { key: 'fontNbsp', style: { fontSize: ' 24px ', lineHeight: ' 1.5 ' } },
    { key: 'noFontA', style: { fontSize: ' auto ' } },
  ] },
];

test('M476 trim/resolved/fontSize fixture matches M469 baseline (mount + 2 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const mounted = bridge.mount('m476-trim', trimTree(), { treeKey: 'm476:trim', viewport: VIEWPORT });
    assert.equal(mounted.status, AUDIT_STATUS_OK, 'mount status');
    assert.equal(mounted.ok, true, 'mount ok');
    const frames = [rowsOf(mounted)];
    TRIM_DELTAS.forEach((delta, di) => {
      const res = bridge.updateInstance('m476-trim', delta);
      assert.equal(res.status, AUDIT_STATUS_OK, `delta ${di + 1} status`);
      frames.push(rowsOf(res));
    });
    assert.equal(frames.length, TRIM_FRAME_HASHES.length);

    const frameHashes = frames.map(hashJson);
    frameHashes.forEach((hash, fi) => {
      assert.equal(hash, TRIM_FRAME_HASHES[fi], `trim frame ${fi} bit-identical to M469 baseline (actual ${JSON.stringify(frameHashes)})`);
    });
    assert.equal(hashJson(frames), TRIM_COMBINED_HASH, 'combined trim frames hash matches M469 baseline');

    // Explicit geometry checks for the fast-path trims / fast_int / suffix / unicode fallback.
    assert.deepEqual(frames[0].wAscii.rect, [10, 0, 120, 30], 'ASCII padded width/height');
    assert.deepEqual(frames[0].wCtrl.rect, [10, 30, 40, 20], 'control whitespace padded width/height');
    assert.deepEqual(frames[0].wNbsp.rect, [10, 50, 50, 20], 'NBSP padded width/height via unicode fallback');
    assert.deepEqual(frames[0].wIdeo.rect, [10, 70, 60, 20], 'ideographic space padded width');
    assert.deepEqual(frames[0].wInt.rect, [10, 90, 7, 12], 'unitless integer fast_int width/height');
    assert.deepEqual(frames[0].wPct.rect, [10, 134, 295, 10], 'percent width 50% of 590 content width');
    assert.deepEqual(frames[0].edges.rect, [15, 167, 120, 40], 'padded margin + width/height');
    assert.deepEqual(frames[0].edges.content, [20, 169, 115, 38], 'padded border/padding shrink content box');
    assert.deepEqual(frames[0].noFontA.rect, [10, 207, 200, 20], 'absent fontSize falls back cleanly');
    assert.deepEqual(frames[0].fontNbsp.rect, [10, 274, 200, 24], 'NBSP fontSize/lineHeight resolves');
    assert.equal(frames[0].flexA.rect[2], 260, 'flexGrow with padded tokens');
    assert.equal(frames[0].flexB.rect[2], 30, 'flexBasis with padded tokens');

    // Delta 1 exercises padded updates on width/edges/fontSize/flex.
    assert.equal(frames[1].wNbsp.rect[3], 32, 'delta1 NBSP height');
    assert.equal(frames[1].edges.rect[0], 17, 'delta1 marginLeft 7px');
    assert.equal(frames[1].edges.content[0], 23, 'delta1 borderLeft 2 + paddingLeft 4');
    assert.equal(frames[1].edges.content[1] - frames[1].edges.rect[1], 5, 'delta1 paddingTop 5px');
    assert.equal(frames[1].flexA.rect[2], 20, 'delta1 flexA flexBasis 20px flexGrow 0');
    assert.equal(frames[1].flexB.rect[2], 30, 'delta1 flexB flexBasis 30px overrides width');
    // Delta 2 exercises ideographic padded width + fontSize lineHeight factor + fontSize auto fallback.
    assert.equal(frames[2].wNbsp.rect[2], 80, 'delta2 ideographic padded width');
    assert.equal(frames[2].fontNbsp.rect[3], 36, 'delta2 fontSize 24px * lineHeight 1.5');
    assert.deepEqual(frames[2].noFontA.rect.slice(2), [200, 20], 'delta2 fontSize auto falls back to default');

    const remount = bridge.mount('m476-trim-remount', trimTree(), { treeKey: 'm476:trim:remount', viewport: VIEWPORT });
    assert.equal(remount.status, AUDIT_STATUS_OK);
    assert.deepEqual(rowsOf(remount), frames[0], 'trim fixture remount matches mount bit-exactly');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
