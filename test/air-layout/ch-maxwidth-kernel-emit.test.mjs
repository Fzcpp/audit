// M513: the Rust style kernel emits `ch` lengths as px (LenUnit::Ch -> U1_PX
// using the kernel's canonical len * parent_font_size * 0.5 advance) instead
// of dropping the declaration, and the layout kernel caps the resulting block
// and its anonymous text row at that px max-width. The cascade Ch -> px
// mapping is also covered by the Rust style-kernel tests; this suite exercises
// the real dist wasm end to end from stylesheet/inline text to layout boxes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el as domEl } from '../air-style/helpers.mjs';
import { layout, el, text } from './helpers.mjs';
import { STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const WASM_BYTES = new Uint8Array(readFileSync(WASM_PATH));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
// 34ch at the kernel's canonical ch advance for a 16px font:
// 34 * (16 * 0.5) = 272px. Used by nodes with no own font-size (default 16px).
const EXPECTED_PX = 34 * 16 * 0.5;
// .hint sets font-size: 11px, and CSS resolves ch against the element's own
// font-size: 34 * (11 * 0.5) = 187px.
const EXPECTED_HINT_PX = 34 * 11 * 0.5;
const f32 = (bits) => new Float32Array(new Uint32Array([bits >>> 0]).buffer)[0];

function makeResolver(rules) {
  const core = loadCoreWasm({ wasmModule: new WebAssembly.Module(WASM_BYTES) });
  const bytes = encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop, value: String(value), important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
  return createStyleKernelResolver({ core, precompiledRules: bytes });
}

function resolveRow(rules, node) {
  const resolver = makeResolver(rules);
  const result = resolver.resolveTree(doc([node]), { viewport: VIEWPORT });
  assert.equal(result.nodeErrors.length, 0, 'style kernel reports no row errors');
  const row = result.stylesV2.get(node);
  assert.ok(row && row.length === 128, 'resolved row is a 128-word StyleRecord v2');
  return row;
}

test('M513: stylesheet max-width:34ch emits a px max-width slot instead of dropping it', () => {
  const hint = domEl('div', { className: 'hint' });
  const row = resolveRow(
    [{ selector: '.hint', declarations: { 'max-width': '34ch', 'font-size': '11px' } }],
    hint,
  );
  assert.equal(row[STYLE_V2_WORD.MAX_WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.px, 'max-width unit is px');
  assert.equal(f32(row[STYLE_V2_WORD.MAX_WIDTH_VALUE]), EXPECTED_HINT_PX, '34ch folds to 187px at the .hint own 11px font-size');
});

test('M513: inline max-width:34ch emits the same px max-width slot', () => {
  const node = domEl('div', { className: 'plain', style: 'max-width: 34ch' });
  const row = resolveRow([], node);
  assert.equal(row[STYLE_V2_WORD.MAX_WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.px, 'inline max-width unit is px');
  assert.equal(f32(row[STYLE_V2_WORD.MAX_WIDTH_VALUE]), EXPECTED_PX, 'inline 34ch folds to 272px');
});

test('M513: layout caps the ch-emitted block and its anonymous text row at 187px', () => {
  const hint = domEl('div', { className: 'hint' });
  const row = resolveRow(
    [{ selector: '.hint', declarations: { 'max-width': '34ch', 'font-size': '11px' } }],
    hint,
  );
  const longText = 'hello world hello world hello world hello world';
  const measureTextRun = (input) => ({ width: input.text.length * 10, height: 16 });
  const anon = text(longText, { fontSize: 11, lineHeight: '16px' });
  const capped = el({ __record: row }, [anon]);
  const res = layout(el({ width: 780 }, [capped]), { measureTextRun });

  const cappedBox = res.nodes.get(capped);
  assert.equal(cappedBox.w, EXPECTED_HINT_PX, 'block box width is capped at the ch-derived px max-width');
  const anonBox = res.nodes.get(anon);
  assert.ok(anonBox.w <= EXPECTED_HINT_PX, `anonymous text row ${anonBox.w} exceeds parent cap`);
  assert.ok(anonBox.lines.length >= 2, 'long text wraps inside the cap');
  for (const line of anonBox.lines) {
    assert.ok(line.w <= EXPECTED_HINT_PX, `wrapped line ${line.w} exceeds parent cap`);
  }

  const plainAnon = text(longText, { fontSize: 11, lineHeight: '16px' });
  const plain = el({ width: 780 }, [plainAnon]);
  const plainRes = layout(el({ width: 800 }, [plain]), { measureTextRun });
  assert.equal(plainRes.nodes.get(plain).w, 780, 'uncapped block fills its parent');
  assert.ok(plainRes.nodes.get(plainAnon).w > EXPECTED_HINT_PX, 'uncapped text row uses the full parent width');
});

test('M513: dist core wasm keeps the 325-export surface and style resolve entry', () => {
  const names = WebAssembly.Module.exports(new WebAssembly.Module(WASM_BYTES)).map((e) => e.name);
  assert.equal(names.length, 325, 'export count stays 325');
  assert.ok(names.includes('air_style_resolve'), 'style kernel resolve entry is exported');
});
