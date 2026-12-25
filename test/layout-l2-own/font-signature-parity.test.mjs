import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  createAuditKernelSession,
} from '../../kernel/session.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import { readOwnWasm } from './helpers.mjs';

// M306-r2 (review P1-1): JS encodes the wire fontMetricsId from an f64 number
// via Math.fround (src/lk2/style-font-id.mjs), and Rust decode_style_typed
// rejects any mismatch with PROTOCOL_ERROR. fs_parse_number must therefore
// keep the f64 -> f32 double-rounding path (parse::<f64>() + `as f32`);
// a direct parse::<f32>() differs by 1-2 ULP on edge decimals/angles and
// drops f32-overflow lengths such as 1e39px, mounting 0 boxes. These cases
// all mounted status=2 / boxCount=0 on the broken R1 artifact (992c595b…)
// and must mount status=0 with boxes on the current artifact.
const PARITY_CASES = [
  { label: 'fontStyle oblique 0.3turn', fragment: { fontStyle: 'oblique 0.3turn' } },
  { label: 'fontStyle oblique 0.123456789turn', fragment: { fontStyle: 'oblique 0.123456789turn' } },
  { label: 'fontStyle oblique 1.0000000596046448deg', fragment: { fontStyle: 'oblique 1.0000000596046448deg' } },
  { label: 'fontSize 1.0000000596046448px', fragment: { fontSize: '1.0000000596046448px' } },
  { label: 'fontSize 1e39px (f32 overflow, finite f64)', fragment: { fontSize: '1e39px' } },
  { label: 'fontStretch 1.0000000596046448%', fragment: { fontStretch: '1.0000000596046448%' } },
  { label: 'letterSpacing 1.0000000596046448px', fragment: { letterSpacing: '1.0000000596046448px' } },
];

// M314-r2 (review P1-1): fontFeatureSettings entries are encoded in the
// FontSignature key as `tag + ' ' + value` (space-separated, e.g. "tnum 1")
// by both the JS oracle and Rust. The R1 artifact joined them with '='
// (`tnum=1`) via key_value_string, so decode_style_typed rejected the wire
// fontMetricsId and mountTree returned PROTOCOL_ERROR / 0 boxes for every
// style resolving to feature entries. These cases must mount status=0.
const FEATURE_PARITY_CASES = [
  { label: 'fontFeatureSettings "tnum" 1', fragment: { fontFeatureSettings: '"tnum" 1' } },
  { label: 'fontFeatureSettings "liga" 0, "kern" on', fragment: { fontFeatureSettings: '"liga" 0, "kern" on' } },
  { label: 'fontFeatureSettings bare tnum', fragment: { fontFeatureSettings: 'tnum' } },
  { label: 'fontFeatureSettings "tnum" 007', fragment: { fontFeatureSettings: '"tnum" 007' } },
  { label: 'fontFeatureSettings single-quoted tag', fragment: { fontFeatureSettings: "'tnum' 1" } },
  { label: 'fontFeatureSettings duplicate tags', fragment: { fontFeatureSettings: '"tnum" 0, "tnum" 1' } },
  { label: 'fontFeatureSettings + combo extras', fragment: { fontFeatureSettings: '"tnum" 1', writingMode: 'vertical-rl' } },
];

const BASE_STYLE = { display: 'block', width: '200px', height: '100px' };
const CHILD_STYLE = { display: 'block', width: '50px', height: '20px' };

test('⑥ fontMetricsId parity (M306-r2): edge-decimal/angle font styles mount status=0 with boxes via mountTree', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    for (let i = 0; i < PARITY_CASES.length; i += 1) {
      const { label, fragment } = PARITY_CASES[i];
      const style = { ...BASE_STYLE, ...fragment };
      const jsFontMetricsId = computeFontMetricsId(style);
      assert.equal(typeof jsFontMetricsId, 'number', `${label}: JS fontMetricsId computed`);
      const res = session.mountTree(`font-parity-${i}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style },
          { key: 'child', tag: 'div', parentKey: 'root', style: CHILD_STYLE },
        ],
      });
      assert.notEqual(res.status, AUDIT_STATUS_PROTOCOL_ERROR, `${label}: must not be PROTOCOL_ERROR (Rust↔JS fontMetricsId parity)`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${label}: status=0 (got ${res.status}, needsFull=${res.needsFull}, jsFontMetricsId=${jsFontMetricsId})`);
      assert.equal(res.needsFull, false, `${label}: needsFull=false on successful mount`);
      assert.equal(res.boxCount, 2, `${label}: root+child boxes mounted (got ${res.boxCount})`);
      assert.equal(res.boxesSoA.boxCount, 2, `${label}: boxesSoA.boxCount=2`);
      assert.deepEqual([...res.boxesSoA.nodeKeys].sort(), ['child', 'root'], `${label}: both node keys present`);
    }
  } finally {
    session.disposeAll();
  }
});

test('⑥ fontMetricsId parity (M314-r2): fontFeatureSettings entries mount status=0 with boxes via mountTree', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    for (let i = 0; i < FEATURE_PARITY_CASES.length; i += 1) {
      const { label, fragment } = FEATURE_PARITY_CASES[i];
      const style = { ...BASE_STYLE, ...fragment };
      const jsFontMetricsId = computeFontMetricsId(style);
      assert.equal(typeof jsFontMetricsId, 'number', `${label}: JS fontMetricsId computed`);
      const res = session.mountTree(`font-feature-parity-${i}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style },
          { key: 'child', tag: 'div', parentKey: 'root', style: CHILD_STYLE },
        ],
      });
      assert.notEqual(res.status, AUDIT_STATUS_PROTOCOL_ERROR, `${label}: must not be PROTOCOL_ERROR (Rust↔JS fontMetricsId parity)`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${label}: status=0 (got ${res.status}, needsFull=${res.needsFull}, jsFontMetricsId=${jsFontMetricsId})`);
      assert.equal(res.needsFull, false, `${label}: needsFull=false on successful mount`);
      assert.equal(res.boxCount, 2, `${label}: root+child boxes mounted (got ${res.boxCount})`);
      assert.equal(res.boxesSoA.boxCount, 2, `${label}: boxesSoA.boxCount=2`);
      assert.deepEqual([...res.boxesSoA.nodeKeys].sort(), ['child', 'root'], `${label}: both node keys present`);
    }
  } finally {
    session.disposeAll();
  }
});

test('⑥ fontMetricsId parity control: plain fontSize still mounts status=0', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const style = { ...BASE_STYLE, fontSize: '16px' };
    const res = session.mountTree('font-parity-control', {
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { key: 'root', tag: 'div', style },
        { key: 'child', tag: 'div', parentKey: 'root', style: CHILD_STYLE },
      ],
    });
    assert.equal(res.status, AUDIT_STATUS_OK, `control: status=0 (got ${res.status})`);
    assert.equal(res.boxCount, 2, 'control: root+child boxes mounted');
  } finally {
    session.disposeAll();
  }
});
