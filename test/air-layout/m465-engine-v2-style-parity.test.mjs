// M465 S6-2: layout engine v2 128-word StyleRecord handling parity.
// engine.mjs reads node.styleRecordV2 (or a getStyleRecordV2 hook) for 128-word
// rows; v1 80-word snapshot/fingerprint/equality loops must not misread them
// (word 76 is v2 FONT_SIZE_VALUE, not v1 TRANSFORM_REF).
import test from 'node:test';
import assert from 'node:assert/strict';

import { el } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  DISPLAY, STYLE_U32, UNIT, createStyleRecord, writeStyleF32, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

function makeV1Record(width, height) {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
  writeStyleU32(rec, STYLE_U32.WIDTH_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.WIDTH_V, width);
  writeStyleU32(rec, STYLE_U32.HEIGHT_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.HEIGHT_V, height);
  return rec;
}

function layoutChild(kind, width, height) {
  const engine = createLayoutEngine();
  const child = el({});
  if (kind === 'v1') {
    child.record = makeV1Record(width, height);
  } else {
    child.styleRecordV2 = encodeStyleRecordV2({ width, height, display: 'block' });
  }
  const root = el({ width: 100 }, [child]);
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
  });
  return { engine, box: res.nodes.get(child), result: res };
}

test('M465 engine: 128-word v2 row lays out identically to the equivalent v1 record', () => {
  const v1 = layoutChild('v1', 50, 20);
  const v2 = layoutChild('v2', 50, 20);
  assert.equal(v2.box.w, 50);
  assert.equal(v2.box.h, 20);
  assert.equal(v2.box.w, v1.box.w);
  assert.equal(v2.box.h, v1.box.h);
});

test('M465 engine: v2 row with a non-zero font-size word does not trigger the v1 TRANSFORM_REF side-table scan', () => {
  const engine = createLayoutEngine();
  const child = el({});
  child.styleRecordV2 = encodeStyleRecordV2({ width: 30, height: 10, display: 'block', fontSize: 16 });
  const root = el({ width: 100 }, [child]);
  // No transform side tables: a misread v1 TRANSFORM_REF would try to resolve
  // word 76 (FONT_SIZE_VALUE f32 bits) as a side-table handle.
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
  });
  assert.equal(res.nodes.get(child).w, 30);
  assert.equal(res.nodes.get(child).h, 10);
});

test('M465 engine: identical v2 rows hit the layout result cache', () => {
  const engine = createLayoutEngine();
  const child = el({});
  child.styleRecordV2 = encodeStyleRecordV2({ width: 40, height: 12, display: 'block' });
  const root = el({ width: 100 }, [child]);
  const opts = {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
  };
  const first = engine.layoutTree(root, opts);
  const second = engine.layoutTree(root, opts);
  assert.equal(second.nodes.get(child).w, 40);
  assert.equal(second.nodes.get(child).h, 12);
  assert.ok(engine.getStats().cacheHits >= 1, 'second identical layout hits the cache');
  assert.equal(first.nodes.get(child).w, second.nodes.get(child).w);
});
