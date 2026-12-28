// M1268: letter-spacing key isolation + pen advance accuracy.
//
// Convention (verified against audit/src/air-font/text-layout.mjs, the
// caller that M1222 fixed): letterSpacing is added after EVERY character
// including the trailing one (CSS Text 3 §1.3/§7.2). A 5-char run at
// letterSpacing L is therefore sum(base) + 5*L wide, and centering uses
// that full width. advance-cache step + letterSpacing and pen-run
// Math.fround(base) + ls per glyph already implement this; what must NOT
// happen is (a) a run/char cache keyed without the discriminators that
// change advances (font-size, weight, style, numeric features) returning
// a stale width, or (b) a penRun caller-supplied fontKey alias being
// silently dropped so bold headings measure with the default font.
import test from 'node:test';
import assert from 'node:assert/strict';

import { AdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { penRun, measureSlotText } from '../../src/text-l1/pen-run.mjs';

const EPS = 1e-4;
function near(a, b, msg) {
  assert.ok(Math.abs(a - b) < EPS, `${msg ?? 'near'}: ${a} vs ${b}`);
}

// ---------------------------------------------------------------- LS runs

test('M1268: KNIFE at letterSpacing 0 then 0.42em does not reuse the 0-width cache entry', () => {
  const cache = new AdvanceCache();
  const fontSizePx = 16;
  const ls42 = 0.42 * fontSizePx; // 6.72
  cache.setRun('KNIFE', 1, 0, undefined, 50);
  assert.equal(cache.getRun('KNIFE', 1, 0), 50);
  assert.equal(cache.getRun('KNIFE', 1, ls42), undefined, 'letterSpacing .42em must miss the letterSpacing=0 run entry');
  cache.setRun('KNIFE', 1, ls42, undefined, 50 + 5 * ls42);
  near(cache.getRun('KNIFE', 1, ls42), 83.6, 'trailing-inclusive width 50 + 5*6.72');
  assert.equal(cache.getRun('KNIFE', 1, 0), 50, 'first entry intact');
});

test('M1268: penRun KNIFE width delta is exactly 5*letterSpacing (trailing inclusive, consistent with text-layout)', () => {
  const table = new Map([...'KNIFE'].map((ch) => [ch.codePointAt(0), 10]));
  const base = { text: 'KNIFE', fontKeyId: 1, advancesRef: table, availWidth: 500, fixedWidth: true, whiteSpace: 'nowrap' };
  const w0 = penRun({ ...base, letterSpacing: 0 }).firstLineWidth;
  const w1 = penRun({ ...base, letterSpacing: 6.72 }).firstLineWidth;
  near(w0, 50);
  near(w1 - w0, 5 * 6.72, 'second width = first + 5*letterSpacing');
  assert.notEqual(w1, w0);
});

test('M1268: centered pen with letter-spacing uses trailing-inclusive width (no double-add)', () => {
  const table = new Map([...'KNIFE'].map((ch) => [ch.codePointAt(0), 10]));
  const r = penRun({
    text: 'KNIFE', fontKeyId: 1, advancesRef: table, letterSpacing: 6.72,
    availWidth: 500, fixedWidth: 500, textAlign: 'center', whiteSpace: 'nowrap',
  });
  near(r.firstLineWidth, 83.6);
  near(r.originX, (500 - 83.6) / 2, 'centered origin must use the same width that includes trailing spacing');
  // Last glyph origin + its advance-with-spacing lands exactly on the box right edge complement.
  near(r.x[4] + 16.72, r.originX + 83.6);
});

test('M1268: fillAdvances adds letterSpacing per char incl. trailing and keeps base cache clean', () => {
  const table = new Map([[75, 10], [78, 10], [73, 10], [70, 10], [69, 10]]);
  const cache = new AdvanceCache({ advanceTable: table });
  const out = new Float64Array(5);
  assert.equal(cache.fillAdvances(1, 'KNIFE', out, { letterSpacing: 6.72 }), 5);
  assert.deepEqual([...out], [16.72, 16.72, 16.72, 16.72, 16.72]);
  near([...out].reduce((a, b) => a + b, 0), 83.6);
  assert.equal(cache.resolveBaseAdvance(1, 75), 10, 'char cache must store base advance, never base+letterSpacing');
});

// ------------------------------------------------- discriminator key abuse

test('M1268 FAILING-FIRST: run keys discriminate font size, weight, style, family and numeric features', () => {
  const cache = new AdvanceCache();
  const base = { fontKeyId: 1, letterSpacing: 6.72, fontSizePx: 16, fontWeight: 400, fontStyle: 'normal' };
  cache.setRun('KNIFE', base, 100);
  assert.equal(cache.getRun('KNIFE', { ...base }), 100, 'identical discriminators hit');
  assert.equal(cache.getRun('KNIFE', { ...base, fontSizePx: 32 }), undefined, 'fontSizePx 32 must not reuse the 16px width');
  assert.equal(cache.getRun('KNIFE', { ...base, fontWeight: 700 }), undefined, 'bold must not reuse normal width');
  assert.equal(cache.getRun('KNIFE', { ...base, fontStyle: 'italic' }), undefined, 'italic must not reuse upright width');
  assert.equal(cache.getRun('KNIFE', { ...base, fontFamily: 'Other Sans' }), undefined, 'different family must miss');
  assert.equal(cache.getRun('KNIFE', { ...base, fontFeatureSettings: '"tnum" 1' }), undefined, 'tnum features must miss');
  assert.equal(cache.getRun('KNIFE', { ...base, fontVariantNumeric: 'tabular-nums' }), undefined, 'tabular-nums must miss');
  // And the misses must not clobber the base entry.
  assert.equal(cache.getRun('KNIFE', { ...base }), 100);
});

test('M1268 FAILING-FIRST: run keys discriminate fontKey aliases', () => {
  const cache = new AdvanceCache();
  cache.setRun('KNIFE', { fontKey: 'hud', letterSpacing: 6.72 }, 111);
  assert.equal(cache.getRun('KNIFE', { fontKey: 'hud', letterSpacing: 6.72 }), 111);
  assert.equal(cache.getRun('KNIFE', { fontKey: 'hud-bold', letterSpacing: 6.72 }), undefined, 'different fontKey alias must not collide');
  assert.equal(cache.getRun('KNIFE', { fontKey: 'hud', letterSpacing: 6.72, fontSizePx: 16 }), undefined, 'adding a size discriminator must miss the size-less entry');
});

test('M1268 FAILING-FIRST: penRun respects fontKey alias discriminator (bold heading must not measure as default font)', () => {
  const byFont = (fk, cp) => (fk === 'bold' ? 20 : 10);
  const r = penRun({
    text: 'KNIFE', fontKey: 'bold', advancesRef: byFont, advanceResolverArg: 'fontKeyId_cp',
    letterSpacing: 0, availWidth: 500, fixedWidth: true, whiteSpace: 'nowrap',
  });
  assert.equal(r.fontKeyId, 'bold', 'penRun must surface the resolved fontKey');
  near(r.firstLineWidth, 100, 'bold advance 20*5, not default-font 10*5');
  const m = measureSlotText(
    { fontKey: 'bold', advancesRef: byFont, advanceResolverArg: 'fontKeyId_cp', letterSpacing: 0, availWidth: 500, fixedWidth: true, intrinsicWidthIsolation: true, whiteSpace: 'nowrap', lineHeight: 20 },
    'KNIFE',
  );
  near(m.pen.firstLineWidth, 100, 'measureSlotText must honor the fontKey alias too');
  assert.equal(m.pen.fontKeyId, 'bold');
});

test('M1268: explicit fontKeyId still wins over fontKey; string fontKeyId discriminates in char cache', () => {
  const byFont = (fk, cp) => (fk === 7 ? 30 : fk === 'bold' ? 20 : 10);
  const r = penRun({
    text: 'KNIFE', fontKeyId: 7, fontKey: 'bold', advancesRef: byFont, advanceResolverArg: 'fontKeyId_cp',
    letterSpacing: 0, availWidth: 500, fixedWidth: true, whiteSpace: 'nowrap',
  });
  assert.equal(r.fontKeyId, 7);
  near(r.firstLineWidth, 150);
  const cache = new AdvanceCache({ advanceResolver: (fk, cp) => (cp === 75 ? (fk === 'bold' ? 20 : 10) : 10), advanceResolverArg: 'fontKeyId_cp' });
  assert.equal(cache.resolveBaseAdvance('bold', 75), 20);
  assert.equal(cache.resolveBaseAdvance('normal', 75), 10, 'char cache keyed by string fontKeyId must not collide weights');
});
