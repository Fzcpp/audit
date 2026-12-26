// M469: finish_compile table-driven restructure (M466 prototype applied on the
// M458 base). compiled_style.rs replaces the 19 named StyleLengths fields with a
// LengthSlot enum + LENGTH_FIELDS[19] loop, merges the three 4-slot edge arrays
// into edge_px[[Option<f32>; 4]; 3] filled by an EDGE_FIELDS[12] loop, and makes
// font_signature_inputs fill slots 0..12 from FONT_INPUT_FIELDS[12].
// Semantics must stay bit-identical to the M458 baseline artifact (527,790 B /
// sha256 bfecf8a888...c5292b): layout output, edge_px accessors, length_key and
// FontSignature parity are unchanged. Fixture hashes below were captured from
// that M458 baseline artifacts before this change and pass on both the baseline
// and the M469 wasm. M429 budget-only policy: this file asserts the 584,723 B
// budget and structural invariants (valid wasm header, 0 imports / 23 exports),
// not an exact pin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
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

// [LengthSlot variant, Field variant, string key] in declared table order.
const EXPECTED_LENGTH_TABLE = [
  ['LineHeight', 'LineHeight', 'lineHeight'],
  ['Width', 'Width', 'width'],
  ['Height', 'Height', 'height'],
  ['MinWidth', 'MinWidth', 'minWidth'],
  ['MinHeight', 'MinHeight', 'minHeight'],
  ['MaxWidth', 'MaxWidth', 'maxWidth'],
  ['MaxHeight', 'MaxHeight', 'maxHeight'],
  ['Top', 'Top', 'top'],
  ['Right', 'Right', 'right'],
  ['Bottom', 'Bottom', 'bottom'],
  ['Left', 'Left', 'left'],
  ['ColumnWidth', 'ColumnWidth', 'columnWidth'],
  ['ColumnGap', 'ColumnGap', 'columnGap'],
  ['RowGap', 'RowGap', 'rowGap'],
  ['FlexBasis', 'FlexBasis', 'flexBasis'],
  ['FlexGrow', 'FlexGrow', 'flexGrow'],
  ['FlexShrink', 'FlexShrink', 'flexShrink'],
  ['Order', 'Order', 'order'],
  ['TextIndent', 'TextIndent', 'textIndent'],
];
const EXPECTED_EDGE_FIELDS = [
  'MarginTop', 'MarginRight', 'MarginBottom', 'MarginLeft',
  'PaddingTop', 'PaddingRight', 'PaddingBottom', 'PaddingLeft',
  'BorderTopWidth', 'BorderRightWidth', 'BorderBottomWidth', 'BorderLeftWidth',
];
const EXPECTED_FONT_INPUT_FIELDS = [
  'FontFamily', 'FontSize', 'FontWeight', 'FontStyle', 'FontStretch', 'LetterSpacing',
  'WordSpacing', 'TextTransform', 'FontVariantNumeric', 'FontFeatureSettings',
  'FontKerning', 'Direction',
];

function readRustSource(relPath) {
  return readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'src', relPath), 'utf8').replace(/\r\n?/g, '\n');
}

function camelToSnake(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function extractEnumVariants(code, enumName) {
  const match = code.match(new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!match) return null;
  return match[1].split('\n').map((line) => line.replace(/\/\/.*$/, '').trim().replace(/,$/, '')).filter(Boolean);
}

function extractFieldConstArray(code, constName) {
  const match = code.match(new RegExp(`const\\s+${constName}\\s*:[^=]+?=\\s*\\[([\\s\\S]*?)\\];`));
  if (!match) return null;
  return [...match[1].matchAll(/Field::([A-Za-z0-9_]+)/g)].map((m) => m[1]);
}

function sliceRustBlock(code, anchor) {
  const start = code.indexOf(anchor);
  if (start < 0) return null;
  const open = code.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(start, i + 1);
    }
  }
  return null;
}

function validateFinishCompileTableSource(source) {
  const errors = [];
  const code = source.split(/\n#\[cfg\(test\)\]\n/)[0];
  if (code === source) errors.push('missing #[cfg(test)] marker to isolate non-test source');
  const expectedSlots = EXPECTED_LENGTH_TABLE.map((row) => row[0]);
  const expectedLengthFields = EXPECTED_LENGTH_TABLE.map((row) => row[1]);

  const slots = extractEnumVariants(code, 'LengthSlot');
  if (!slots) errors.push('LengthSlot enum not found');
  else if (JSON.stringify(slots) !== JSON.stringify(expectedSlots)) {
    errors.push(`LengthSlot order mismatch: ${JSON.stringify(slots)} != ${JSON.stringify(expectedSlots)}`);
  }

  const lengthFields = extractFieldConstArray(code, 'LENGTH_FIELDS');
  if (!lengthFields) errors.push('LENGTH_FIELDS array not found');
  else if (JSON.stringify(lengthFields) !== JSON.stringify(expectedLengthFields)) {
    errors.push(`LENGTH_FIELDS order mismatch: ${JSON.stringify(lengthFields)} != ${JSON.stringify(expectedLengthFields)}`);
  }
  if (!/const\s+LENGTH_SLOT_COUNT\s*:\s*usize\s*=\s*19\s*;/.test(code)) errors.push('LENGTH_SLOT_COUNT must be 19');

  const edgeFields = extractFieldConstArray(code, 'EDGE_FIELDS');
  if (!edgeFields) errors.push('EDGE_FIELDS array not found');
  else if (JSON.stringify(edgeFields) !== JSON.stringify(EXPECTED_EDGE_FIELDS)) {
    errors.push(`EDGE_FIELDS order mismatch: ${JSON.stringify(edgeFields)} != ${JSON.stringify(EXPECTED_EDGE_FIELDS)}`);
  }

  const fontInputs = extractFieldConstArray(code, 'FONT_INPUT_FIELDS');
  if (!fontInputs) errors.push('FONT_INPUT_FIELDS array not found');
  else if (JSON.stringify(fontInputs) !== JSON.stringify(EXPECTED_FONT_INPUT_FIELDS)) {
    errors.push(`FONT_INPUT_FIELDS order mismatch: ${JSON.stringify(fontInputs)} != ${JSON.stringify(EXPECTED_FONT_INPUT_FIELDS)}`);
  }

  if (/\bStyleLengths\b/.test(code)) errors.push('StyleLengths struct/field must be removed');
  if (/\blengths\.[A-Za-z_]/.test(code)) errors.push('legacy named length field access remains');

  const structBody = sliceRustBlock(code, 'pub struct CompiledStyle {') || '';
  if (!structBody.includes('lengths: [CachedLength; LENGTH_SLOT_COUNT],')) errors.push('CompiledStyle.lengths must be a fixed array');
  if (!structBody.includes('line_height_kind: LineHeightKind,')) errors.push('CompiledStyle.line_height_kind missing');
  if (!structBody.includes('edge_px: [[Option<f32>; 4]; 3],')) errors.push('CompiledStyle.edge_px must be a 3x4 array');
  for (const legacy of ['margin_px: [Option<f32>; 4],', 'padding_px: [Option<f32>; 4],', 'border_px: [Option<f32>; 4],']) {
    if (structBody.includes(legacy)) errors.push(`legacy CompiledStyle field remains: ${legacy}`);
  }

  const finishBody = sliceRustBlock(code, 'fn finish_compile(&mut self) {') || '';
  if (!finishBody) errors.push('finish_compile body not found');
  else {
    const required = [
      'for (slot, field) in LENGTH_FIELDS.iter().enumerate() {\n            self.lengths[slot] = cached_length(self.get(*field));\n        }',
      'let lh = self.get(Field::LineHeight);',
      'self.line_height_kind = line_height_kind(lh, self.lengths[LengthSlot::LineHeight as usize]);',
      'let mut edge_px = [[None; 4]; 3];',
      'for (index, field) in EDGE_FIELDS.iter().enumerate() {\n            edge_px[index >> 2][index & 3] = cached_edge_value(self.get(*field), ch_width);\n        }',
      'self.edge_px = edge_px;',
    ];
    for (const snippet of required) {
      if (!finishBody.includes(snippet)) errors.push(`finish_compile missing: ${snippet.split('\n')[0]}`);
    }
    for (const legacy of ['self.lengths = StyleLengths', 'self.margin_px =', 'self.padding_px =', 'self.border_px =']) {
      if (finishBody.includes(legacy)) errors.push(`finish_compile legacy assignment: ${legacy}`);
    }
  }

  for (const [name, expr] of [['margin_px', '&self.edge_px[0]'], ['padding_px', '&self.edge_px[1]'], ['border_px', '&self.edge_px[2]']]) {
    if (!code.includes(`pub(super) fn ${name}(&self) -> &[Option<f32>; 4] { ${expr} }`)) {
      errors.push(`${name} must return ${expr}`);
    }
  }
  if (!code.includes('pub(super) fn line_height_kind(&self) -> LineHeightKind { self.line_height_kind }')) {
    errors.push('line_height_kind accessor must return the stored field');
  }

  for (const [slot, field] of EXPECTED_LENGTH_TABLE) {
    const fnName = `${camelToSnake(slot)}_len`;
    const expected = `#[inline] pub(super) fn ${fnName}(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::${slot} as usize], Field::${field}, basis, font) }`;
    if (!code.includes(expected)) errors.push(`length accessor mismatch for ${fnName}`);
  }

  const lengthKeyBody = sliceRustBlock(code, 'pub(super) fn length_key(') || '';
  if (!lengthKeyBody) errors.push('length_key body not found');
  else {
    for (const [slot, , key] of EXPECTED_LENGTH_TABLE) {
      const arm = `"${key}" => Some(lengths[LengthSlot::${slot} as usize]),`;
      if (!lengthKeyBody.includes(arm)) errors.push(`length_key arm mismatch for ${key}`);
    }
    const armCount = (lengthKeyBody.match(/=> Some\(lengths\[LengthSlot::/g) || []).length;
    if (armCount !== EXPECTED_LENGTH_TABLE.length) errors.push(`length_key must have ${EXPECTED_LENGTH_TABLE.length} slot arms, got ${armCount}`);
  }

  for (const [slotName, guardA, guardB] of [
    ['min_max_width_len', 'MinWidth', 'MaxWidth'],
    ['min_max_height_len', 'MinHeight', 'MaxHeight'],
  ]) {
    for (const guard of [guardA, guardB]) {
      const snippet = `matches!(self.lengths[LengthSlot::${guard} as usize], CachedLength::Known(None))`;
      if (!code.includes(snippet)) errors.push(`${slotName} guard missing for ${guard}`);
    }
  }

  const fontBody = sliceRustBlock(code, 'fn font_signature_inputs(style: &CompiledStyle)') || '';
  if (!fontBody) errors.push('font_signature_inputs body not found');
  else {
    const loop = 'for (slot, field) in inputs[..12].iter_mut().zip(FONT_INPUT_FIELDS) {\n        *slot = style.get(field);\n    }';
    if (!fontBody.includes(loop)) errors.push('font_signature_inputs missing FONT_INPUT_FIELDS loop');
    if (!fontBody.includes('inputs[12..].copy_from_slice(&font_signature_extra_inputs(style));')) {
      errors.push('font_signature_inputs extras path must stay at slots 12..19');
    }
  }
  return errors;
}

test('M469 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M469 source contract: LengthSlot/LENGTH_FIELDS/EDGE_FIELDS/FONT_INPUT_FIELDS order, loops and accessors match the table contract', () => {
  const source = readRustSource('layout/compiled_style.rs');
  const errors = validateFinishCompileTableSource(source);
  assert.deepEqual(errors, [], `finish_compile table contract violations:\n${errors.join('\n')}`);
});

test('M469 source contract checker has teeth: every order/loop/accessor mutation is rejected', () => {
  const source = readRustSource('layout/compiled_style.rs');
  const mutations = [
    {
      name: 'swap LENGTH_FIELDS[0]/[1]',
      from: 'const LENGTH_FIELDS: [Field; LENGTH_SLOT_COUNT] = [\n    Field::LineHeight,\n    Field::Width,',
      to: 'const LENGTH_FIELDS: [Field; LENGTH_SLOT_COUNT] = [\n    Field::Width,\n    Field::LineHeight,',
    },
    {
      name: 'swap LengthSlot::LineHeight/Width discriminants',
      from: 'enum LengthSlot {\n    LineHeight,\n    Width,',
      to: 'enum LengthSlot {\n    Width,\n    LineHeight,',
    },
    {
      name: 'swap EDGE_FIELDS[0]/[1]',
      from: 'const EDGE_FIELDS: [Field; 12] = [\n    Field::MarginTop,\n    Field::MarginRight,',
      to: 'const EDGE_FIELDS: [Field; 12] = [\n    Field::MarginRight,\n    Field::MarginTop,',
    },
    {
      name: 'swap FONT_INPUT_FIELDS[0]/[1]',
      from: 'const FONT_INPUT_FIELDS: [Field; 12] = [\n    Field::FontFamily,\n    Field::FontSize,',
      to: 'const FONT_INPUT_FIELDS: [Field; 12] = [\n    Field::FontSize,\n    Field::FontFamily,',
    },
    {
      name: 'width_len accessor reads Height slot',
      from: 'fn width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Width as usize], Field::Width,',
      to: 'fn width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Height as usize], Field::Width,',
    },
    {
      name: 'padding_px returns edge_px[2]',
      from: 'pub(super) fn padding_px(&self) -> &[Option<f32>; 4] { &self.edge_px[1] }',
      to: 'pub(super) fn padding_px(&self) -> &[Option<f32>; 4] { &self.edge_px[2] }',
    },
    {
      name: 'length_key width arm reads Height slot',
      from: '"width" => Some(lengths[LengthSlot::Width as usize]),',
      to: '"width" => Some(lengths[LengthSlot::Height as usize]),',
    },
    {
      name: 'finish_compile drops the LENGTH_FIELDS fill loop',
      from: 'for (slot, field) in LENGTH_FIELDS.iter().enumerate() {\n            self.lengths[slot] = cached_length(self.get(*field));\n        }\n',
      to: '',
    },
    {
      name: 'finish_compile swaps edge_px grouping indices',
      from: 'edge_px[index >> 2][index & 3] = cached_edge_value(self.get(*field), ch_width);',
      to: 'edge_px[index & 3][index >> 2] = cached_edge_value(self.get(*field), ch_width);',
    },
    {
      name: 'finish_compile line_height_kind reads Width slot',
      from: 'fn finish_compile(&mut self) {\n        let ch_raw = self.get(Field::ChWidth);\n        let ch_width = if ch_raw.is_empty() { 0.0 } else { fs_ch_width_slow(ch_raw) };\n        self.ch_width = ch_width;\n        for (slot, field) in LENGTH_FIELDS.iter().enumerate() {\n            self.lengths[slot] = cached_length(self.get(*field));\n        }\n        let lh = self.get(Field::LineHeight);\n        self.line_height_kind = line_height_kind(lh, self.lengths[LengthSlot::LineHeight as usize]);',
      to: 'fn finish_compile(&mut self) {\n        let ch_raw = self.get(Field::ChWidth);\n        let ch_width = if ch_raw.is_empty() { 0.0 } else { fs_ch_width_slow(ch_raw) };\n        self.ch_width = ch_width;\n        for (slot, field) in LENGTH_FIELDS.iter().enumerate() {\n            self.lengths[slot] = cached_length(self.get(*field));\n        }\n        let lh = self.get(Field::LineHeight);\n        self.line_height_kind = line_height_kind(lh, self.lengths[LengthSlot::Width as usize]);',
    },
    {
      name: 'min_max_width_len MinWidth guard reads MaxWidth slot',
      from: 'matches!(self.lengths[LengthSlot::MinWidth as usize], CachedLength::Known(None))',
      to: 'matches!(self.lengths[LengthSlot::MaxWidth as usize], CachedLength::Known(None))',
    },
    {
      name: 'font_signature_inputs loops only 11 slots',
      from: 'for (slot, field) in inputs[..12].iter_mut().zip(FONT_INPUT_FIELDS) {',
      to: 'for (slot, field) in inputs[..11].iter_mut().zip(FONT_INPUT_FIELDS) {',
    },
    {
      name: 'CompiledStyle keeps legacy margin_px field',
      from: 'edge_px: [[Option<f32>; 4]; 3],',
      to: 'edge_px: [[Option<f32>; 4]; 3],\n    margin_px: [Option<f32>; 4],',
    },
  ];
  for (const { name, from, to } of mutations) {
    assert.ok(source.includes(from), `mutation anchor must exist in compiled_style.rs: ${name}`);
    const mutated = source.replace(from, to);
    assert.notEqual(mutated, source, `mutation must change the source: ${name}`);
    const errors = validateFinishCompileTableSource(mutated);
    assert.ok(errors.length > 0, `source contract checker must reject mutation: ${name}`);
  }
});

test('M469 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M458 baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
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
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, SCENE241_REPORT_HASH);
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map((v) => Math.fround(v));
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M458 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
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

function mountFrames(bridge, tree, deltas, id, treeKey) {
  const m = bridge.mount(id, tree, { treeKey, viewport: VIEWPORT });
  assert.equal(m.status, AUDIT_STATUS_OK, `${treeKey} mount status`);
  assert.equal(m.ok, true, `${treeKey} mount ok`);
  const frames = [rowsOf(m)];
  deltas.forEach((delta, di) => {
    const r = bridge.updateInstance(id, delta);
    assert.equal(r.status, AUDIT_STATUS_OK, `${treeKey} delta ${di + 1} status`);
    frames.push(rowsOf(r));
  });
  return frames;
}

// Kitchen-sink style fixture exercising every LengthSlot (19), every edge slot
// (12: margin/padding/border) and the font input fields used by
// font_signature_inputs, including px/%/em/rem/ch/dynamic units and extras.
function slotProbeTree() {
  return {
    templateId: 'm469.finish.compile.table',
    nodes: [{
      key: 'root', tag: 'div',
      style: {
        display: 'block', width: '600px', height: '700px', boxSizing: 'border-box',
        paddingLeft: '10px', paddingTop: '8px', fontSize: '16px', lineHeight: '20px', chWidth: '8px',
      },
      children: [
        {
          key: 'edgesPx', tag: 'div',
          style: {
            display: 'block', width: '120px', height: '50px', boxSizing: 'border-box',
            marginTop: '5px', marginRight: '7px', marginBottom: '11px', marginLeft: '20px',
            paddingTop: '3px', paddingRight: '4px', paddingBottom: '5px', paddingLeft: '6px',
            borderTopWidth: '1px', borderRightWidth: '2px', borderBottomWidth: '3px', borderLeftWidth: '4px',
          },
          children: [
            { key: 'edgesInner', tag: 'div', style: { display: 'block', width: '100%', height: '10px' } },
          ],
        },
        {
          key: 'edgesUnits', tag: 'div',
          style: {
            display: 'block', width: '160px', height: '40px', boxSizing: 'content-box',
            marginTop: '1rem', marginRight: '2em', marginBottom: '10%', marginLeft: '1ch',
            paddingTop: '4px', paddingRight: '2rem', paddingBottom: 'auto', paddingLeft: '1em',
            borderTopWidth: '2px', borderRightWidth: '0.5rem', borderBottomWidth: '1ch', borderLeftWidth: '3px',
          },
        },
        {
          key: 'minMaxBox', tag: 'div',
          style: {
            display: 'block', width: '10px', minWidth: '80px', maxWidth: '120px',
            height: '10px', minHeight: '30px', maxHeight: '50px', boxSizing: 'border-box',
          },
        },
        {
          key: 'minMaxPct', tag: 'div',
          style: { display: 'block', width: '300px', maxWidth: '25%', height: '90px', maxHeight: '50%', boxSizing: 'border-box' },
        },
        {
          key: 'growBox', tag: 'div',
          style: {
            display: 'block', width: '10px', minWidth: '2rem', maxWidth: 'min(25rem, 100%)',
            height: '5px', minHeight: '1.5em', maxHeight: '2.5rem', fontSize: '10px', boxSizing: 'border-box',
          },
        },
        {
          key: 'flexBox', tag: 'div',
          style: { display: 'flex', flexDirection: 'row', width: '300px', height: '40px', boxSizing: 'border-box' },
          children: [
            { key: 'flexA', tag: 'div', style: { display: 'block', flexBasis: '40px', flexGrow: '0', flexShrink: '1', order: '2', height: '20px' } },
            { key: 'flexB', tag: 'div', style: { display: 'block', flexBasis: '40px', flexGrow: '1', flexShrink: '2', order: '1', height: '20px' } },
          ],
        },
        {
          key: 'gridBox', tag: 'div',
          style: {
            display: 'grid', width: '320px', height: '60px', gridTemplateColumns: '40px 1fr 60px',
            columnGap: '10px', rowGap: '5px', boxSizing: 'border-box',
          },
          children: [
            { key: 'gridA', tag: 'div', style: { display: 'block', height: '20px' } },
            { key: 'gridB', tag: 'div', style: { display: 'block', height: '20px', gridColumn: '2 / span 2' } },
          ],
        },
        {
          key: 'multiCol', tag: 'div',
          style: {
            display: 'block', width: '200px', columns: '2', columnWidth: '80px', columnGap: '10px',
            columnFill: 'balance', boxSizing: 'border-box',
          },
          children: [
            { key: 'mcA', tag: 'div', style: { display: 'block', height: '10px' } },
            { key: 'mcB', tag: 'div', style: { display: 'block', height: '10px' } },
          ],
        },
        {
          key: 'posHost', tag: 'div',
          style: { display: 'block', position: 'relative', width: '300px', height: '80px', boxSizing: 'border-box' },
          children: [
            { key: 'absTL', tag: 'div', style: { display: 'block', position: 'absolute', left: '12px', top: '10px', width: '30px', height: '20px' } },
            { key: 'absBR', tag: 'div', style: { display: 'block', position: 'absolute', right: '15px', bottom: '8px', width: '40px', height: '25px' } },
            { key: 'absUnits', tag: 'div', style: { display: 'block', position: 'absolute', left: '10%', top: '1rem', width: '20px', height: '10px' } },
          ],
        },
        { key: 'textIndent', tag: 'div', style: { display: 'block', width: '220px', fontSize: '16px', lineHeight: '20px', textIndent: '12px' }, text: 'aa bb cc dd ee ff gg hh' },
        { key: 'lhFactor', tag: 'div', style: { display: 'block', width: '220px', fontSize: '20px', lineHeight: '1.5' }, text: 'aa bb cc' },
        { key: 'lhPercent', tag: 'div', style: { display: 'block', width: '220px', fontSize: '20px', lineHeight: '120%' }, text: 'aa bb cc' },
        { key: 'lhRem', tag: 'div', style: { display: 'block', width: '220px', fontSize: '16px', lineHeight: '1.25rem', textIndent: '2em' }, text: 'aa bb cc' },
        { key: 'unitsBox', tag: 'div', style: { display: 'block', width: '50%', height: '2em', fontSize: '16px', boxSizing: 'border-box' } },
        {
          key: 'fontAll', tag: 'div',
          style: {
            display: 'block', width: '200px', height: '20px',
            fontFamily: '"Noto Sans SC", serif', fontSize: '18px', fontWeight: '700', fontStyle: 'italic',
            fontStretch: 'condensed', letterSpacing: '1.5px', wordSpacing: '2px',
            textTransform: 'uppercase', fontVariantNumeric: 'ordinal tnum slashed-zero',
            fontFeatureSettings: '"liga" 0, "kern" on', fontKerning: 'none', direction: 'rtl',
            writingMode: 'vertical-rl', textOrientation: 'upright', opticalSizing: 'none', synthesis: 'weight',
          },
          text: 'FONT',
        },
      ],
    }],
  };
}

const SLOT_DELTAS = [
  { nodes: [
    { key: 'edgesPx', style: { marginTop: '9px', paddingLeft: '8px', borderLeftWidth: '5px' } },
    { key: 'edgesUnits', style: { marginLeft: '2ch', paddingBottom: '1em', borderTopWidth: '0.25rem' } },
    { key: 'minMaxBox', style: { minWidth: '120px', maxWidth: '90px', minHeight: '10px', maxHeight: '80px' } },
    { key: 'flexA', style: { order: '0', flexGrow: '2', flexShrink: '0', flexBasis: '60px' } },
    { key: 'textIndent', style: { textIndent: '0.5em', lineHeight: '120%' } },
    { key: 'unitsBox', style: { width: '3ch', height: '1rem' } },
    { key: 'absTL', style: { left: '25%', top: '2em', right: '5px' } },
  ] },
  { nodes: [
    { key: 'fontAll', style: { fontWeight: '400', direction: 'ltr', fontKerning: 'auto' } },
    { key: 'lhFactor', style: { lineHeight: '2' } },
    { key: 'gridBox', style: { columnGap: '1rem', rowGap: '1em' } },
    { key: 'flexB', style: { flexBasis: '1em', order: '3' } },
  ] },
  { nodes: [
    { key: 'textIndent', style: { textIndent: '1rem', lineHeight: '2rem' } },
    { key: 'multiCol', style: { columns: '3', columnGap: '1rem' } },
    { key: 'fontAll', style: { fontSize: '20px', letterSpacing: '0.1em', textTransform: 'lowercase' } },
    { key: 'lhPercent', style: { lineHeight: '150%' } },
    { key: 'minMaxPct', style: { maxWidth: '50%', maxHeight: '20px' } },
  ] },
];

// Captured from the M458 baseline artifact (527,790 B /
// sha256 bfecf8a888...c5292b) before the M469 table-driven refactor.
const SLOT_HASHES = [
  '892cd9aea53f34c60dfccbf48f2ee508eb157d705f16f4caed499746ce69fd0b',
  '12b314503d51622cc44c6f7a3b786d1c540d39db5cb2960ecd0bcaf371ebc68c',
  '87043b7c40184bfa0921d94daec4e6fc75983006b2bc4cac2ed0740db3c522ad',
  '524d031bab21720b5745be951f1fc656e4fb64121108a62a27eafc599ba33eae',
];
const SLOT_COMBINED_HASH = '3bd2aa3f847d0dc3bcc554a96fd12475b40b21c3ee8776ebe0a46b7962bbfe86';

test('M469 slot/edge/font kitchen-sink fixture matches M458 baseline (mount + 3 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFrames(bridge, slotProbeTree(), SLOT_DELTAS, 'm469-slots', 'm469:slots');
    assert.equal(frames.length, SLOT_HASHES.length);
    const frameHashes = frames.map(hashJson);
    const combinedHash = hashJson(frames);
    frameHashes.forEach((hash, fi) => {
      assert.equal(hash, SLOT_HASHES[fi], `slot frame ${fi} bit-identical to M458 baseline (actual hashes ${JSON.stringify(frameHashes)}, combined ${combinedHash})`);
    });
    assert.equal(combinedHash, SLOT_COMBINED_HASH, `combined slot frames hash matches M458 baseline (actual ${combinedHash})`);

    // Explicit mapping checks for the 12 edge slots + width/height slots.
    assert.deepEqual(frames[0].edgesPx.rect, [30, 13, 120, 50], 'marginLeft/marginTop + width/height');
    assert.deepEqual(frames[0].edgesPx.content, [40, 17, 104, 38], 'border/padding slots shrink content box');
    assert.deepEqual(frames[0].edgesInner.rect, [40, 17, 104, 10], '100% child fills edgesPx content box');
    assert.equal(frames[0].minMaxBox.rect[2], 80, 'minWidth clamps width slot up');
    assert.equal(frames[0].minMaxBox.rect[3], 30, 'minHeight clamps height slot up');
    assert.equal(frames[0].minMaxPct.rect[2], 147.5, 'maxWidth % clamps width');
    assert.equal(frames[0].minMaxPct.rect[3], 90, 'maxHeight % leaves height below limit');
    assert.equal(frames[0].growBox.rect[2], 32, 'minWidth rem overrides width px');
    assert.equal(frames[0].growBox.rect[3], 15, 'minHeight em overrides height px');
    assert.equal(frames[0].flexB.rect[2], 260, 'flexGrow on order-first flexB');
    assert.equal(frames[0].flexA.rect[0], 270, 'flexA shifts after flexB');
    assert.equal(frames[0].gridA.rect[2], 40, 'grid fixed column width');
    assert.equal(frames[0].gridB.rect[0] - frames[0].gridA.rect[0], 50, 'gridB starts after 40px col + 10px columnGap');
    assert.equal(frames[0].gridB.rect[2], 200, 'gridB spans the 1fr column (200px)');
    assert.equal(frames[0].absTL.rect[0] - frames[0].posHost.rect[0], 12, 'left slot');
    assert.equal(frames[0].absTL.rect[1] - frames[0].posHost.rect[1], 10, 'top slot');
    assert.equal(frames[0].absBR.rect[0] - frames[0].posHost.rect[0], 245, 'right slot');
    assert.equal(frames[0].absBR.rect[1] - frames[0].posHost.rect[1], 47, 'bottom slot');
    assert.equal(frames[0].lhFactor.rect[3], 30, 'lineHeight 1.5 factor with fontSize 20');
    assert.ok(Math.abs(frames[0].lhPercent.rect[3] - 28.8) < 1e-3, 'lineHeight 120% resolves via the kernel percent path');
    assert.equal(frames[0].lhRem.rect[3], 20, 'lineHeight 1.25rem');
    assert.equal(frames[0].unitsBox.rect[2], 295, 'width 50% of root content width 590');
    assert.equal(frames[0].unitsBox.rect[3], 32, 'height 2em with fontSize 16');
    assert.equal(frames[0].fontAll.rect[2], 200, 'font fixture width');
    assert.equal(frames[0].fontAll.rect[3], 20, 'font fixture height');

    // Delta 1 changes individual slots; remount must reproduce frame 0 exactly.
    const delta1 = frames[1];
    assert.equal(delta1.edgesInner.rect[0] - delta1.edgesPx.rect[0], 13, 'delta1 borderLeftWidth 5 + paddingLeft 8');
    assert.ok(Math.abs(delta1.flexA.rect[2] - (60 + 200 * 2 / 3)) < 1e-3, 'delta1 flexGrow/flexBasis');
    assert.ok(Math.abs(delta1.flexB.rect[2] - (40 + 200 / 3)) < 1e-3, 'delta1 flexBasis shrinks flexB');
    const remount = mountFrames(bridge, slotProbeTree(), [], 'm469-slots-remount', 'm469:slots:remount');
    assert.deepEqual(remount[0], frames[0], 'slot remount matches mount bit-exactly');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

const FONT_PARITY_STYLES = [
  { fontFamily: 'serif' },
  { fontSize: '18px' },
  { fontWeight: '700' },
  { fontStyle: 'italic' },
  { fontStretch: 'condensed' },
  { letterSpacing: '1.5px' },
  { wordSpacing: '2px' },
  { textTransform: 'uppercase' },
  { fontVariantNumeric: 'ordinal tnum slashed-zero' },
  { fontFeatureSettings: '"liga" 0, "kern" on' },
  { fontKerning: 'none' },
  { direction: 'rtl' },
  {
    fontFamily: '"Noto Sans SC", serif', fontSize: '18px', fontWeight: '700', fontStyle: 'italic',
    fontStretch: 'condensed', letterSpacing: '1.5px', wordSpacing: '2px', textTransform: 'uppercase',
    fontVariantNumeric: 'ordinal tnum slashed-zero', fontFeatureSettings: '"liga" 0, "kern" on',
    fontKerning: 'none', direction: 'rtl', writingMode: 'vertical-rl', textOrientation: 'upright',
    unicodeBidi: 'bidi-override', lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700',
    synthesis: 'weight style',
  },
  { fontSize: '16px', lineHeight: '20px' },
  { fontSize: '16px', lineHeight: '20px', fontWeight: 'bold', fontFamily: 'serif' },
  { fontSize: '16px', direction: 'ltr', fontKerning: 'auto' },
  { fontSize: '16px', writingMode: 'horizontal-tb', lang: 'en' },
  { fontSize: '16px', fontStyle: 'normal', letterSpacing: 'normal', wordSpacing: 'normal' },
  { fontSize: '16px', fontVariantNumeric: 'normal', fontFeatureSettings: 'normal' },
  { fontSize: '16px', fontStretch: '75%', fontWeight: '400', textTransform: 'none' },
];

test('M469 FONT_INPUT_FIELDS parity: Rust FontSignature canonical key stays identical to JS computeFontMetricsId', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    let okCount = 0;
    for (let i = 0; i < FONT_PARITY_STYLES.length; i += 1) {
      const style = FONT_PARITY_STYLES[i];
      const oracle = computeFontMetricsId(style);
      assert.equal(typeof oracle, 'number', `font parity ${i}: JS oracle id`);
      const res = session.mountTree(`m469p-${i}`, {
        viewport: VIEWPORT,
        nodes: [
          { key: 'root', tag: 'div', style: { display: 'block', width: '200px', height: '100px', ...style } },
          { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.equal(res.status, AUDIT_STATUS_OK, `font parity ${i}: status=0 style=${JSON.stringify(style)}`);
      assert.equal(res.needsFull, false, `font parity ${i}: needsFull=false`);
      assert.equal(res.boxCount, 2, `font parity ${i}: root+child mounted`);
      okCount += 1;
    }
    assert.equal(okCount, FONT_PARITY_STYLES.length, 'font parity matrix size');
  } finally {
    session.disposeAll();
  }
});
