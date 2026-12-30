// M438 r1 fix: the layout engine cache fingerprint must accept StyleRecord v2
// rev 2 and cover all 128 words (including rev1 layout payload 120..125 and
// refs 108..119), so rev2-only mutations invalidate the cache instead of
// serving stale boxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { text, charMeasurer } from '../air-layout/helpers.mjs';

setDefaultLayoutWasmSource(new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
));

const VP = { width: 800, height: 600 };
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }
function rev2Words(fields, mutate) {
  const words = encodeStyleRecordV2(fields);
  words[0] = 2;
  if (mutate) mutate(words);
  return words;
}
function node(styleRecordV2, kids = []) {
  return { tag: 'DIV', nodeType: 1, children: kids, childNodes: kids, styleRecordV2 };
}
const autoChild = (width) => ({ display: 'block', width, height: 40, marginLeft: 'auto', marginRight: 'auto' });

test('M438 cache: stamped rev2 width change misses (previously stale hit)', () => {
  const child = node(rev2Words(autoChild(100)));
  const root = node(rev2Words({ display: 'block', width: 400, height: 100 }), [child]);
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, { viewport: { ...VP } });
  assert.equal(r1.nodes.get(child).w, 100);
  assert.equal(r1.nodes.get(child).x, 150, '100px child auto-centered in 400px root');
  assert.equal(e.layoutTree(root, { viewport: { ...VP } }), r1, 'unchanged rev2 inputs hit');
  assert.equal(e.getStats().layoutPasses, 1);

  child.styleRecordV2 = rev2Words(autoChild(250));
  const r2 = e.layoutTree(root, { viewport: { ...VP } });
  assert.notEqual(r2, r1, 'rev2 width change must miss');
  assert.equal(r2.nodes.get(child).w, 250);
  assert.equal(r2.nodes.get(child).x, 75, '250px child auto-centered in 400px root');
  assert.equal(e.getStats().layoutPasses, 2);
});

test('M438 cache: rev2 word 123 vertical-align mutation misses and relayouts', () => {
  const t = text('hi', { fontSize: 10, lineHeight: 20 });
  const ibWords = rev2Words({
    display: 'inline-block', width: 30, height: 10, fontSize: 10, lineHeight: 20,
  }, (w) => {
    w[122] = 1; // px
    w[123] = f32Bits(10);
  });
  const ib = node(ibWords);
  const root = node(rev2Words({ display: 'block', width: 800 }), [t, ib]);
  const e = createLayoutEngine();
  const opts = { viewport: { ...VP }, measureTextRun: charMeasurer(10, 20) };
  const r1 = e.layoutTree(root, opts);
  const y1 = r1.nodes.get(ib).y;
  assert.ok(Number.isFinite(y1));
  assert.equal(e.layoutTree(root, opts), r1, 'unchanged rev2 vertical-align hits');
  assert.equal(e.getStats().layoutPasses, 1);

  ib.styleRecordV2[123] = f32Bits(20); // 10px -> 20px raise (word 123)
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'rev2 word 123 mutation must miss');
  const y2 = r2.nodes.get(ib).y;
  assert.notEqual(y2, y1, 'vertical-align raise must change (no stale y)');
  assert.equal(e.getStats().layoutPasses, 2);
});

test('M438 cache: rev2 word 120..125 pure-fingerprint mutations miss', () => {
  const child = node(rev2Words({ display: 'block', width: 100, height: 40 }));
  const root = node(rev2Words({ display: 'block', width: 400, height: 100 }), [child]);
  const e = createLayoutEngine();
  const opts = { viewport: { ...VP } };
  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 100);
  assert.equal(e.layoutTree(root, opts), r1);
  assert.equal(e.getStats().layoutPasses, 1);

  // word 124 fontChainId: pure bridge word (layout output equal) must miss.
  child.styleRecordV2[124] = 7;
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'rev2 word 124 mutation must miss');
  assert.equal(r2.nodes.get(child).w, 100, 'output unchanged, fingerprint moved');
  assert.equal(e.getStats().layoutPasses, 2);

  // word 119 image ref (refs 108..119) must miss as well.
  child.styleRecordV2[119] = 3;
  const r3 = e.layoutTree(root, opts);
  assert.notEqual(r3, r2, 'rev2 word 119 ref mutation must miss');
  assert.equal(e.getStats().layoutPasses, 3);

  // word 126/127 rev2 extras: valid extras change must miss even though the
  // layout output is identical.
  child.styleRecordV2[126] = 1 | (1 << 10); // multiply + textGradient
  child.styleRecordV2[127] = 2;
  const r4 = e.layoutTree(root, opts);
  assert.notEqual(r4, r3, 'rev2 extras mutation must miss');
  assert.equal(r4.nodes.get(child).w, 100);
  assert.equal(e.getStats().layoutPasses, 4);
});

test('M438 cache: rev2 validity flip (reserved extras bit) misses and falls back', () => {
  const child = node(rev2Words({ display: 'block', width: 100, height: 40 }));
  const root = node(rev2Words({ display: 'block', width: 400, height: 100 }), [child]);
  const e = createLayoutEngine();
  const opts = { viewport: { ...VP } };
  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 100);
  assert.equal(e.layoutTree(root, opts), r1);
  assert.equal(e.getStats().layoutPasses, 1);

  child.styleRecordV2[126] = 1 << 20; // reserved bit 20: rev2 extras invalid
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'rev2 validity flip must miss');
  assert.equal(e.getStats().layoutPasses, 2);
  assert.notEqual(r2.nodes.get(child).w, 100, 'invalid rev2 record is not consumed');
});
