// M465 S6-2: v2 128-word StyleRecord reader parity for air-web-boot/layout.
// recordPositionKeyword (position word 2) and nodeSelfDisplayNone (display
// word 1 + rev1 word 120 override) must classify 128-word v2 rows exactly
// like the equivalent 80-word v1 record.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  DISPLAY, POSITION, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_REV1_WORD, STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';

function setup(applyStyle, extra = {}) {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const node = doc.createElement('div');
  doc.body.appendChild(node);
  applyStyle(node);
  doc.flushDirtyBatch({ notify: false });
  const feedback = createLayoutFeedback({
    doc,
    getViewport: () => ({ width: 200, height: 100, dpr: 1 }),
    ...extra,
  });
  feedback.attach();
  return { doc, node, feedback };
}

test('M465 air-web-boot layout: v1 vs v2 position fixed/static viewport rect parity under scroll', () => {
  const viewport = { width: 200, height: 100, scrollX: 0, scrollY: 40 };
  const rect = { x: 0, y: 0, width: 50, height: 20 };
  function run(applyStyle) {
    const { node, feedback } = setup(applyStyle);
    try {
      feedback.captureLayoutResult(new Map([[node, { ...rect }]]), viewport);
      return feedback.getRect(node);
    } finally {
      feedback.detach();
    }
  }

  const fixedV1 = run((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.POSITION, POSITION.FIXED);
  });
  const fixedV2 = run((n) => {
    n.styleRecordV2 = encodeStyleRecordV2({ position: 'fixed' });
  });
  assert.deepEqual(fixedV2, fixedV1, 'fixed subtree stays unshifted');
  assert.equal(fixedV2.y, 0, 'fixed rect not shifted by scroll');

  const staticV1 = run((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.POSITION, POSITION.STATIC);
  });
  const staticV2 = run((n) => {
    n.styleRecordV2 = encodeStyleRecordV2({ position: 'static' });
  });
  assert.deepEqual(staticV2, staticV1, 'static rect shifts with scroll');
  assert.equal(staticV2.y, -40, 'static rect shifted by -scrollY');

  const relativeV1 = run((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.POSITION, POSITION.RELATIVE);
  });
  const relativeV2 = run((n) => {
    n.styleRecordV2 = encodeStyleRecordV2({ position: 'relative' });
  });
  assert.deepEqual(relativeV2, relativeV1, 'relative rect shifts with scroll');
  assert.equal(relativeV2.y, -40);
});

test('M465 air-web-boot layout: v2 unset position word (0) classifies as static like v1 default', () => {
  const viewport = { width: 200, height: 100, scrollX: 0, scrollY: 25 };
  const { node, feedback } = setup((n) => {
    n.styleRecordV2 = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  });
  try {
    feedback.captureLayoutResult(new Map([[node, { x: 0, y: 0, width: 10, height: 10 }]]), viewport);
    const out = feedback.getRect(node);
    assert.equal(out.y, -25, 'unset v2 position behaves as static');
  } finally {
    feedback.detach();
  }
});

test('M465 air-web-boot layout: v1 vs v2 display:none subtree blocks geometry flush identically', () => {
  function run(applyStyle) {
    let flushCalls = 0;
    const { node, feedback } = setup(applyStyle, {
      flushGeometry: () => { flushCalls += 1; return true; },
    });
    try {
      const out = feedback.getRect(node);
      return { flushCalls, out };
    } finally {
      feedback.detach();
    }
  }
  // Capture a non-root child so the rootFallback path never masks the miss.
  function runChild(applyStyle) {
    let flushCalls = 0;
    const doc = buildDocumentFromHtml('<html><body></body></html>');
    const node = doc.createElement('div');
    doc.body.appendChild(node);
    applyStyle(node);
    doc.flushDirtyBatch({ notify: false });
    const feedback = createLayoutFeedback({
      doc,
      getViewport: () => ({ width: 200, height: 100, dpr: 1 }),
      flushGeometry: () => { flushCalls += 1; return true; },
    });
    feedback.attach();
    try {
      const out = feedback.getRect(node);
      return { flushCalls, out };
    } finally {
      feedback.detach();
    }
  }
  const noneV1 = runChild((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.DISPLAY, DISPLAY.NONE);
  });
  const noneV2 = runChild((n) => {
    n.styleRecordV2 = encodeStyleRecordV2({ display: 'none' });
  });
  assert.deepEqual(noneV2, noneV1, 'display:none parity');
  assert.equal(noneV2.flushCalls, 0, 'display:none subtree skips the geometry flush');

  const blockV1 = runChild((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
  });
  const blockV2 = runChild((n) => {
    n.styleRecordV2 = encodeStyleRecordV2({ display: 'block' });
  });
  assert.deepEqual(blockV2, blockV1, 'display:block parity');
  assert.equal(blockV2.flushCalls, 1, 'visible node runs the geometry flush');
});

test('M465 air-web-boot layout: v2 rev1 displayOverride none (word 120) hides like v1 DISPLAY.NONE', () => {
  let flushCalls = 0;
  const { node, feedback } = setup((n) => {
    const row = encodeStyleRecordV2({ display: 'block' });
    row[STYLE_V2_WORD.SCHEMA_REV] = 1;
    row[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 1; // none
    n.styleRecordV2 = row;
  }, { flushGeometry: () => { flushCalls += 1; return true; } });
  try {
    const out = feedback.getRect(node);
    assert.equal(out, null);
    assert.equal(flushCalls, 0, 'rev1 none override hides the node');
  } finally {
    feedback.detach();
  }
});

test('M465 air-web-boot layout: styleRecordV2 fixed wins over a static v1 styleRecord (v2-primary)', () => {
  const viewport = { width: 200, height: 100, scrollX: 0, scrollY: 30 };
  const { node, feedback } = setup((n) => {
    n.styleRecord = createStyleRecord();
    writeStyleU32(n.styleRecord, STYLE_U32.POSITION, POSITION.STATIC);
    n.styleRecordV2 = encodeStyleRecordV2({ position: 'fixed' });
  });
  try {
    feedback.captureLayoutResult(new Map([[node, { x: 0, y: 0, width: 10, height: 10 }]]), viewport);
    assert.equal(feedback.getRect(node).y, 0, 'v2 fixed classification wins');
  } finally {
    feedback.detach();
  }
});
