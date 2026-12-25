// M268: cold AIR1 bundle normalization must stay fast and output-identical.
// Equivalence pins the canonical sha of normalizeBundle / normalizeAir1Bundle /
// decodeAir1WithM27 outputs (computed with the pre-M268 implementation) across
// presets, state/gradient specs, and the real clash-royale AIR1 package.
// Timing asserts have teeth: the AIR1 tpl0 path must run well under the
// pre-optimization multi-pass cost, and full-scene normalize must stay bounded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { normalizeAir1Bundle, decodeAir1WithM27 } from '../../prototypes/mountir/air1-loader-adapter.mjs';
import { air1ToLayoutNodes } from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createFullSceneBundle, createHudBundle, createDeckBundle } from '../../prototypes/mountir/presets.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (Array.isArray(value)) return value.map((x) => canon(x, seen));
  if (seen.has(value)) return '__cycle__';
  seen.add(value);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canon(value[k], seen);
  seen.delete(value);
  return out;
}

function sha(value) {
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

function loadClashAir1() {
  const p = resolve(TEST_DIR, '..', '..', 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const buf = readFileSync(p);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

// Pre-M268 canonical shas (captured 2026-12-25, Node v24.15.0, wt-268 base 96aa6c0).
// If any of these change, the M268 optimization changed output — investigate, do not just re-pin.
const GOLDEN = {
  fullScene: '2728b273b614e159d59ecec053f6d4be002e57677cc5c0c9bc710c3e23daf9c6',
  hud: 'd687a2d367c2f54c99a7dbb49c1b1a75c2d2b85f690aa6f802ef4b481f619fb5',
  deck: '040122e6b3c9b6730f93671d7793c8c3b13386e761d44f9171026aa61a02efb3',
  air1Tpl0: '223c01da1317c2373c3db4021fcc75a1f1671659f818ed1cd620bfa812cf37b3',
  air1Subset10: '7a1111b004d296e42157817d05520e7f2fe4ab843e3549e61813dc9a04b7e292',
  decodeFull: '9af5c8fede23648de1d82bb0eabb899c3177674da9d592b713a05c600909de60',
  singleNode: 'b6e463c1e7a292d758b68cb05bb715eee315cc4c5e7857441542398b2bebcc8d',
  stateColor: 'aaceb28e4369256c3c4331084e7f1af8352815e6c3cce60a60a75b721a3631e9',
  gradientNode: '952bf33862b44309d4bf6ee7b7ff7eba741581eadf5e4f826f43fe101abceb72',
  // Option-bearing normalizeAir1Bundle calls (M268 R1 P1-1 regression pins,
  // also captured from base 96aa6c0 on the real clash-royale AIR1).
  air1Tpl0FontOpts: 'dff8f48659691a3d62cc9285808048f1307358ab393b01598376d0fff5fad6b0',
  air1Tpl0FontOptsRender: 'f9a1a807533454d91e8577b17cb8c559cf0ab30164b491843e89edff325b05a3',
  air1Tpl0InitialVisFalse: 'c57070bee25b76a987b735c10e85ba6f9ee94e79adc0bdf7985c52e21531d3e3',
  air1Tpl0InitialText: 'b92a11de90bf9c7b357c0bfdc3c7fca795c41771cce9f80ebaadd21fd28ff581',
  air1Tpl0PerTemplateFont: 'd6fe65f8e652f94abde6bc94dc19948f1186595a4406cf2c5f4c7ba6b281ee55',
  air1Tpl0NamesFont: '5078bc61c9cb8d46eb6b8f4e9b81c031cf943ac6e596b6a439ee88aac2de1be9',
};

test('M268: normalizeBundle outputs stay canonical-identical (full-scene + hud + deck)', () => {
  assert.equal(sha(normalizeBundle(createFullSceneBundle())), GOLDEN.fullScene);
  assert.equal(sha(normalizeBundle(createHudBundle())), GOLDEN.hud);
  assert.equal(sha(normalizeBundle(createDeckBundle())), GOLDEN.deck);
});

test('M268: small-spec outputs stay canonical-identical (single node, state color, gradient)', () => {
  const single = normalizeBundle({
    bundleId: 'x',
    templates: [{ name: 'one', templateId: 't.one', nodes: [{ id: 'n0', kind: 'rect', box: [0, 0, 10, 10] }] }],
  });
  assert.equal(sha(single), GOLDEN.singleNode);

  const stateColor = normalizeBundle({
    bundleId: 's',
    templates: [{
      name: 'st',
      nodes: [{
        id: 'bg',
        kind: 'rect',
        box: [0, 0, 100, 20],
        slots: [{
          name: 'mode',
          type: 'state',
          initial: 1,
          targets: [
            { kind: 'color', node: 'bg', states: [[1, 0, 0, 1], [0, 1, 0, 1]] },
            { kind: 'opacity', states: [0.5, 1] },
          ],
        }],
      }],
    }],
  });
  assert.equal(sha(stateColor), GOLDEN.stateColor);

  const gradientNode = normalizeBundle({
    bundleId: 'g',
    templates: [{
      name: 'gr',
      nodes: [{
        id: 'g0',
        kind: 'gradient',
        box: [0, 0, 80, 40],
        gradient: { angleDeg: 90, stops: [{ color: [1, 0, 0, 1], pos: 0 }, { color: [0, 0, 1, 0.5], pos: 1 }] },
      }],
    }],
  });
  assert.equal(sha(gradientNode), GOLDEN.gradientNode);
});

test('M268: normalizeBundle on an already-normalized bundle is idempotent and identical', () => {
  const once = normalizeBundle(createHudBundle());
  const twice = normalizeBundle(once);
  assert.equal(twice, once, 'already-normalized bundle returned as-is');
  assert.equal(sha(twice), GOLDEN.hud);
});

test('M268: real clash-royale AIR1 outputs stay canonical-identical (tpl0, subset-10, decode)', () => {
  const b = loadClashAir1();
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0] })), GOLDEN.air1Tpl0);
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10] })), GOLDEN.air1Subset10);
  assert.equal(sha(decodeAir1WithM27(b)), GOLDEN.decodeFull);
});

test('M268 (R1 P1-1): normalizeAir1Bundle passes materialize options through (fontSize/maxChars/charAdvance/renderTextNodes/initialVisibility/initialTextBySlot)', () => {
  const b = loadClashAir1();
  // fontSize/maxChars/charAdvance + renderTextNodes:false — the exact call shape
  // the R1 fast path used to drop (returned default-options output instead).
  const fontOpts = normalizeAir1Bundle(b, { templateIndices: [0], fontSize: 24, maxChars: 8, charAdvance: 10, renderTextNodes: false });
  assert.equal(sha(fontOpts), GOLDEN.air1Tpl0FontOpts);
  const fontTpl = fontOpts.templates[fontOpts.order[0]];
  const firstText = fontTpl.nodes.find((n) => n.kind === 'text');
  assert.ok(firstText, 'expected a text node');
  assert.equal(firstText.fontSize, 24);
  assert.equal(firstText.maxChars, 8);
  assert.equal(firstText.charAdvance, 10);
  assert.equal(fontTpl.nodes.filter((n) => n.kind === 'text').length, 1, 'renderTextNodes:false keeps only text-tag text nodes');
  // Same options with renderTextNodes:true (all text slots render).
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0], fontSize: 24, maxChars: 8, charAdvance: 10, renderTextNodes: true })), GOLDEN.air1Tpl0FontOptsRender);
  // initialVisibility.
  const visFalse = normalizeAir1Bundle(b, { templateIndices: [0], initialVisibility: false });
  assert.equal(sha(visFalse), GOLDEN.air1Tpl0InitialVisFalse);
  const visTpl = visFalse.templates[visFalse.order[0]];
  assert.ok(visTpl.slots.filter((s) => s.type === 'visibility').every((s) => s.initial === false));
  // initialTextBySlot (tpl0 text slots are TextSlot_0..TextSlot_5).
  const initialText = { TextSlot_0: 'T0', TextSlot_1: 'T1', TextSlot_2: 'T2', TextSlot_3: 'T3', TextSlot_4: 'T4', TextSlot_5: 'T5' };
  const textBundle = normalizeAir1Bundle(b, { templateIndices: [0], initialTextBySlot: initialText });
  assert.equal(sha(textBundle), GOLDEN.air1Tpl0InitialText);
  const textTpl = textBundle.templates[textBundle.order[0]];
  assert.deepEqual(textTpl.slots.filter((s) => s.type === 'text').map((s) => s.initial), ['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);
  // perTemplate / names option shapes stay identical too.
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0], perTemplate: { 0: { fontSize: 30, maxChars: 9 } } })), GOLDEN.air1Tpl0PerTemplateFont);
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0], names: ['custom0'], fontSize: 22 })), GOLDEN.air1Tpl0NamesFont);
});

test('M268 (R1 P1-2): decodeAir1WithM27 ignores templateIndices and always returns all 11 templates', () => {
  const b = loadClashAir1();
  for (const idx of [[0], [1], [0, 2], [99], '0', 5]) {
    const decoded = decodeAir1WithM27(b, { templateIndices: idx });
    assert.equal(decoded.templates.length, 11, `decode with templateIndices=${JSON.stringify(idx)} must return all templates`);
    assert.equal(sha(decoded), GOLDEN.decodeFull);
  }
  // Error contract for normalizeAir1Bundle: non-array truthy templateIndices
  // throws ".map is not a function"; out-of-range throws TypeError reading 'desc'.
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: '0' }), /templateIndices\.map is not a function/);
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: 5 }), /templateIndices\.map is not a function/);
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: [99] }), TypeError);
});

test('M268 (R1 P1-2): air1ToLayoutNodes honors non-zero templateIndices (no silent template loss)', () => {
  const b = loadClashAir1();
  const one = air1ToLayoutNodes(b, { templateIndices: [1] });
  assert.equal(one.nodes.length, 3, 'root + t1_n0 + t1_n1');
  assert.deepEqual(one.nodes.map((n) => n.key), ['__air1_root__', 't1_n0', 't1_n1']);
  assert.equal(one.air1Meta.templateCount, 11);
  const two = air1ToLayoutNodes(b, { templateIndices: [0, 2] });
  assert.equal(two.nodes.length, 15, 'root + 11 tpl0 nodes + 3 tpl2 nodes');
  assert.equal(two.air1Meta.templateCount, 11);
  const zero = air1ToLayoutNodes(b, { templateIndices: [0] });
  assert.equal(zero.nodes.length, 12);
  assert.equal(zero.air1Meta.templateCount, 11);
});

test('M268 (R1 P2): normalizeAir1Bundle opens/materializes only selected templates (call-count teeth)', () => {
  const b = loadClashAir1();
  const counter1 = { decodeCounts: {}, normalizeCounts: {} };
  normalizeAir1Bundle(b, { templateIndices: [0], _diagnosticCounter: counter1 });
  assert.deepEqual(counter1.decodeCounts, { 0: 1 }, 'tpl0 decode must not open unselected templates');
  assert.deepEqual(counter1.normalizeCounts, { 0: 1 }, 'tpl0 normalize must not materialize unselected templates');
  const counter10 = { decodeCounts: {}, normalizeCounts: {} };
  normalizeAir1Bundle(b, { templateIndices: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10], _diagnosticCounter: counter10 });
  const expected10 = { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 7: 1, 8: 1, 9: 1, 10: 1 };
  assert.deepEqual(counter10.decodeCounts, expected10, 'subset-10 decode must skip unselected template 6');
  assert.deepEqual(counter10.normalizeCounts, expected10, 'subset-10 normalize must skip unselected template 6');
  const counterFull = { decodeCounts: {}, normalizeCounts: {} };
  decodeAir1WithM27(b, { _diagnosticCounter: counterFull });
  assert.deepEqual(counterFull.decodeCounts, { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 });
});

test('M268: real clash AIR1 templateCountTotal counts all package templates, not just selected', () => {
  const b = loadClashAir1();
  const bundle = normalizeAir1Bundle(b, { templateIndices: [0] });
  assert.equal(bundle.air1Meta.templateCountTotal, 11);
  assert.equal(bundle.order.length, 1);
  assert.equal(bundle.air1Meta.mountedTemplateNames.length, 1);
});

test('M268: full clash package still throws on visibility byteOffset != 0 (unchanged error contract)', () => {
  const b = loadClashAir1();
  assert.throws(
    () => normalizeAir1Bundle(b),
    /visibility slot 'FragmentSlot_1' byteOffset 2 != 0/,
  );
});

// Fresh-process warm-median structural ratio test (M268 R1 P2 recalibration).
// The old test asserted warm best-of-30 < 0.75ms, which the pre-M268 code also
// satisfies on an idle host (measured pre best 0.51-0.58ms vs post 0.25-0.58ms,
// overlapping) — no teeth. Cold first-call is dominated by out-of-scope
// ir-loader validation + first-touch JIT (base 8-11ms vs head 5-9ms, noisy and
// overlapping), so an absolute cold bound cannot reject the old path either.
// What does separate: the pre-M268 path decodes ALL templates for every call,
// so normalize(tpl0) costs about the same as normalize(subset-10); the
// optimized path decodes only selected templates, so tpl0 < subset-10.
// Measured 2026-12-25 (Node v24.15.0, this host, fresh child, interleaved
// sampling after equal warm-up of both shapes, warm median of 40):
// pre-M268 tpl0/subset10 ~= 0.84-0.97; optimized ~= 0.53-0.76 (tpl1 ratio
// ~= 0.53-0.66). The distributions overlap, so no single threshold separates
// them deterministically; the child reports the minimum ratio over the two
// single-template shapes and we retry up to 5 children taking the best ratio
// (all three retries ran < 0.6 for the optimized path in calibration, while
// the pre-M268 path sits at 0.84+ on every trial). Load spikes move both
// shapes together, keeping the interleaved ratio comparatively stable.
test('M268: AIR1 normalize warm-median ratio rejects full-decode path (fresh-process, structural)', () => {
  const air1Path = resolve(TEST_DIR, '..', '..', 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const adapterUrl = pathToFileURL(resolve(TEST_DIR, '..', '..', 'prototypes', 'mountir', 'air1-loader-adapter.mjs')).href;
  const script = `
    import { readFileSync } from 'node:fs';
    import { performance } from 'node:perf_hooks';
    const { normalizeAir1Bundle } = await import(${JSON.stringify(adapterUrl)});
    const buf = readFileSync(${JSON.stringify(air1Path)});
    const b = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    function medianOf(samples) { const s = [...samples].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }
    const SUB = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10];
    for (let i = 0; i < 15; i += 1) {
      normalizeAir1Bundle(b, { templateIndices: [0] });
      normalizeAir1Bundle(b, { templateIndices: SUB });
      normalizeAir1Bundle(b, { templateIndices: [1] });
    }
    const t0s = []; const t1s = []; const subs = [];
    for (let i = 0; i < 40; i += 1) {
      let s = performance.now(); normalizeAir1Bundle(b, { templateIndices: [0] }); t0s.push(performance.now() - s);
      s = performance.now(); normalizeAir1Bundle(b, { templateIndices: [1] }); t1s.push(performance.now() - s);
      s = performance.now(); normalizeAir1Bundle(b, { templateIndices: SUB }); subs.push(performance.now() - s);
    }
    const tpl0 = medianOf(t0s); const tpl1 = medianOf(t1s); const subset10 = medianOf(subs);
    console.log(JSON.stringify({ tpl0, tpl1, subset10, ratio: Math.min(tpl0, tpl1) / subset10 }));
  `;
  let ratio = Infinity;
  let tpl0Ms = Infinity;
  let subsetMs = Infinity;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
    const parsed = JSON.parse(out.trim().split('\n').pop());
    if (parsed.ratio < ratio) { ratio = parsed.ratio; tpl0Ms = Math.min(parsed.tpl0, parsed.tpl1); subsetMs = parsed.subset10; }
    if (ratio < 0.75) break;
  }
  assert.ok(ratio < 0.75, `AIR1 single/subset10 warm-median ratio=${ratio.toFixed(3)} (single=${tpl0Ms.toFixed(3)}ms subset10=${subsetMs.toFixed(3)}ms) must stay < 0.75; pre-M268 full-decode measures ~0.84-0.97`);
  assert.ok(tpl0Ms < 2.0, `AIR1 single-template warm median=${tpl0Ms.toFixed(3)}ms must stay < 2.0ms (generous warm guard)`);
});

test('M268: AIR1 subset-10 normalize stays bounded', () => {
  const b = loadClashAir1();
  const indices = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10];
  for (let i = 0; i < 3; i += 1) normalizeAir1Bundle(b, { templateIndices: indices });
  let best = Infinity;
  for (let i = 0; i < 15; i += 1) {
    const t0 = performance.now();
    normalizeAir1Bundle(b, { templateIndices: indices });
    best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < 2.0, `AIR1 subset-10 normalize best=${best.toFixed(3)}ms must stay < 2.0ms`);
});

test('M268: full-scene normalizeBundle stays bounded (cold-segment guard)', () => {
  for (let i = 0; i < 3; i += 1) normalizeBundle(createFullSceneBundle());
  let best = Infinity;
  for (let i = 0; i < 15; i += 1) {
    const t0 = performance.now();
    normalizeBundle(createFullSceneBundle());
    best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < 1.0, `full-scene normalizeBundle best=${best.toFixed(3)}ms must stay < 1.0ms`);
});
