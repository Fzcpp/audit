// M679: vertical-align follow-ups after M658.
// Covers (1) verticalAlignOf channel precedence: empty/whitespace strings and empty
// cssText declarations must not shadow later channels (style field -> node field -> hook),
// string node.style declarations and !important suffixes are honored, last non-empty
// cssText declaration wins; (2) multi-line text items participate as text-top references
// at their last line box without being shifted as one monolithic box, and element `top`
// aligns to the current row cursor instead of line 1's top; (3) pins for unknown-display
// and float/clear documented behavior (unchanged in M679).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text, charMeasurer } from './helpers.mjs';
import {
  STYLE_U32,
  createStyleRecord,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function lineWithTextAndIb(va, ibExtra = {}, runOpts = {}, ibSpec = {}) {
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10, ...ibSpec }, [], ibExtra);
  const root = el({ width: 800 }, [t, ib]);
  const opts = { measureTextRun: charMeasurer(10, 20), ...runOpts };
  if (va !== undefined) {
    const prevHook = opts.getVerticalAlign;
    opts.getVerticalAlign = (n) => {
      if (n === ib) return va;
      return prevHook ? prevHook(n) : undefined;
    };
  }
  const res = layout(root, opts);
  return { t, ib, root, res };
}

test('M679: empty verticalAlign string on node.style does not shadow the hook', () => {
  for (const empty of ['', '   ', '\t\n']) {
    const { ib, res } = lineWithTextAndIb('baseline', { style: { verticalAlign: empty } });
    assert.equal(res.nodes.get(ib).y, 10, JSON.stringify(empty));
  }
});

test('M679: non-string hook result still counts as undeclared even with empty style field', () => {
  for (const bad of [42, null, undefined, false]) {
    const { ib, res } = lineWithTextAndIb(bad, { style: { verticalAlign: '' } });
    assert.equal(res.nodes.get(ib).y, 0, String(bad));
  }
});

test('M679: empty camelCase verticalAlign falls through to kebab-case field on the same object', () => {
  const { ib, res } = lineWithTextAndIb(undefined, { style: { verticalAlign: '', 'vertical-align': 'bottom' } });
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M679: empty cssText vertical-align with no getPropertyValue falls through to node field and hook', () => {
  const styleA = { cssText: 'vertical-align: !important' };
  const viaNode = lineWithTextAndIb(undefined, { style: styleA, verticalAlign: 'bottom' });
  assert.equal(viaNode.res.nodes.get(viaNode.ib).y, 10);
  const viaHook = lineWithTextAndIb('baseline', { style: { cssText: 'vertical-align:' } });
  assert.equal(viaHook.res.nodes.get(viaHook.ib).y, 10);
});

test('M679: undeclared vertical-align still keeps exact M605 top-aligned geometry', () => {
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20), getVerticalAlign: () => undefined });
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M679 R1: element va=top/text-top BEFORE wrapping text keeps its own row top, not the last wrapped line', () => {
  const mk = (va) => {
    const ib = el({ display: 'inline-block', width: 15, height: 50 });
    const t = text('aaaa bbbb cccc');
    const root = el({ width: 60 }, [ib, t]);
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === ib ? va : undefined),
    });
    return { ib, t, root, res };
  };
  const base = mk(undefined);
  for (const va of ['top', 'text-top']) {
    const cur = mk(va);
    assert.equal(cur.res.nodes.get(cur.ib).y, 0, va);
    assert.equal(cur.res.nodes.get(cur.ib).y, base.res.nodes.get(base.ib).y, va);
    assert.deepEqual(cur.res.nodes.get(cur.t).lines, base.res.nodes.get(base.t).lines, va);
    assert.equal(cur.res.nodes.get(cur.root).h, base.res.nodes.get(base.root).h, va);
  }
});

test('M679: pushed wrapped text lines keep non-overlapping order with vertical-align declared', () => {
  const mk = (vaT) => {
    const ib = el({ display: 'inline-block', width: 15, height: 50 });
    const t = text('aaaa bbbb cccc');
    const root = el({ width: 60 }, [ib, t]);
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === t ? vaT : undefined),
    });
    return { ib, t, root, res };
  };
  const base = mk(undefined);
  for (const vaT of ['top', 'bottom', 'middle', 'baseline', 'text-top']) {
    const cur = mk(vaT);
    assert.deepEqual(cur.res.nodes.get(cur.t).lines, base.res.nodes.get(base.t).lines, vaT);
    assert.equal(cur.res.nodes.get(cur.ib).y, 0, vaT);
    assert.equal(cur.res.nodes.get(cur.root).h, base.res.nodes.get(base.root).h, vaT);
  }
});

test('M679: float/clear remain documented normal-flow stubs (research-first, not partially floated)', () => {
  const floated = el({ width: 100, height: 10 }, [], { style: 'float: left; vertical-align: middle' });
  const cleared = el({ width: 50, height: 5 }, [], { style: 'clear: both' });
  const root = el({ width: 200 }, [floated, cleared]);
  const res = layout(root);
  assert.equal(res.nodes.get(floated).x, 0);
  assert.equal(res.nodes.get(floated).y, 0);
  assert.equal(res.nodes.get(cleared).y, 10);
});
