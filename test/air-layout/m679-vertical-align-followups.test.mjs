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
} from '../../src/air-contracts/style-contract.mjs';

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

test('M679: whitespace verticalAlign on style record does not shadow node.style field', () => {
  const rec = el({ display: 'inline-block', width: 30, height: 10 }).record;
  rec.verticalAlign = '   ';
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10 }, [], { record: rec, style: { verticalAlign: 'middle' } });
  const res = layout(el({ width: 800 }, [t, ib]), { measureTextRun: charMeasurer(10, 20) });
  assert.equal(res.nodes.get(ib).y, 5);
});

test('M679: empty camelCase verticalAlign falls through to kebab-case field on the same object', () => {
  const { ib, res } = lineWithTextAndIb(undefined, { style: { verticalAlign: '', 'vertical-align': 'bottom' } });
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M679: empty cssText vertical-align falls through to getPropertyValue', () => {
  const style = {
    cssText: 'vertical-align: ; color: red',
    getPropertyValue: (p) => (p === 'vertical-align' ? 'middle' : ''),
  };
  const { ib, res } = lineWithTextAndIb(undefined, { style });
  assert.equal(res.nodes.get(ib).y, 5);
});

test('M679: empty cssText vertical-align with no getPropertyValue falls through to node field and hook', () => {
  const styleA = { cssText: 'vertical-align: !important' };
  const viaNode = lineWithTextAndIb(undefined, { style: styleA, verticalAlign: 'bottom' });
  assert.equal(viaNode.res.nodes.get(viaNode.ib).y, 10);
  const viaHook = lineWithTextAndIb('baseline', { style: { cssText: 'vertical-align:' } });
  assert.equal(viaHook.res.nodes.get(viaHook.ib).y, 10);
});

test('M679: last non-empty cssText vertical-align declaration wins over earlier ones', () => {
  const { ib, res } = lineWithTextAndIb(undefined, {
    style: { cssText: 'vertical-align: bottom; color: red; vertical-align: middle' },
  });
  assert.equal(res.nodes.get(ib).y, 5);
  const withInvalidTail = lineWithTextAndIb(undefined, {
    style: { cssText: 'vertical-align: middle; vertical-align:   ' },
  });
  assert.equal(withInvalidTail.res.nodes.get(withInvalidTail.ib).y, 5);
});

test('M679: string node.style declarations and pseudoVerticalAlign precedence', () => {
  const s1 = lineWithTextAndIb(undefined, { style: 'vertical-align: middle' });
  assert.equal(s1.res.nodes.get(s1.ib).y, 5);
  const s2 = lineWithTextAndIb(undefined, { style: 'color: blue; vertical-align: bottom !important;' });
  assert.equal(s2.res.nodes.get(s2.ib).y, 10);
  const s3 = lineWithTextAndIb('top', { pseudoVerticalAlign: '', verticalAlign: 'middle' });
  assert.equal(s3.res.nodes.get(s3.ib).y, 5);
});

test('M679: hook values with !important suffix are stripped and normalized', () => {
  const m = lineWithTextAndIb('middle !important');
  assert.equal(m.res.nodes.get(m.ib).y, 5);
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const res = layout(el({ width: 800 }, [text('hi'), ib]), {
    measureTextRun: charMeasurer(10, 20),
    getVerticalAlign: (n) => (n === ib ? '  BOTTOM !important ' : undefined),
  });
  assert.equal(res.nodes.get(ib).y, 10);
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

test('M679: element vertical-align top after multi-line text aligns to current row, not line 1', () => {
  const t = text('abcdefghij');
  const probe = el({ display: 'inline-block', width: 20, height: 10 });
  const root = el({ width: 45 }, [t, probe]);
  for (const va of ['top', 'text-top']) {
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === probe ? va : undefined),
    });
    assert.deepEqual(
      [res.nodes.get(probe).x, res.nodes.get(probe).y, res.nodes.get(probe).w, res.nodes.get(probe).h],
      [20, 40, 20, 10],
      va,
    );
    assert.deepEqual(res.nodes.get(t).lines, [
      { x: 0, y: 0, w: 40, h: 20 },
      { x: 0, y: 20, w: 40, h: 20 },
      { x: 0, y: 40, w: 20, h: 20 },
    ]);
    assert.equal(res.nodes.get(probe).y, res.nodes.get(t).lines[2].y);
    assert.equal(res.nodes.get(root).h, 60);
  }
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

test('M679: multi-line text va=bottom does not shift the whole text box onto or below siblings', () => {
  const build = () => {
    const t = text('abcdefghij');
    const tail = el({ display: 'inline-block', width: 40, height: 80 });
    return { t, tail, root: el({ width: 90 }, [t, tail]) };
  };
  const plain = build();
  const r0 = layout(plain.root, { measureTextRun: charMeasurer(10, 20) });
  const baseLines = r0.nodes.get(plain.t).lines;
  assert.ok(baseLines.length >= 2);

  const shifted = build();
  const r1 = layout(shifted.root, {
    measureTextRun: charMeasurer(10, 20),
    getVerticalAlign: (n) => (n === shifted.t ? 'bottom' : undefined),
  });
  assert.deepEqual(r1.nodes.get(shifted.t).lines, baseLines);
  assert.equal(r1.nodes.get(shifted.t).y, r0.nodes.get(plain.t).y);
  assert.equal(r1.nodes.get(shifted.t).h, r0.nodes.get(plain.t).h);
  assert.equal(r1.nodes.get(shifted.root).h, r0.nodes.get(plain.root).h);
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

test('M679: middle alignment with bottom-only margin keeps M658 margin-box formula', () => {
  const { ib, res } = lineWithTextAndIb('middle', {}, {}, { marginBottom: 4, height: 10 });
  assert.equal(res.nodes.get(ib).y, 3);
  const box = res.nodes.get(ib);
  assert.equal((box.y + (box.y + box.h + 4)) / 2, 10);
});

test('M679: pseudo-element verticalAlign descriptor and hook channels remain functional', () => {
  const origin = el({ display: 'block', width: 200 });
  const t = text('hi');
  origin.children.push(t);
  const resDesc = layout(origin, {
    measureTextRun: charMeasurer(10, 20),
    getPseudoBox: (n, p) => (p === '::before'
      ? { style: el({ display: 'inline-block', width: 20, height: 10 }).record, text: '', verticalAlign: 'middle' }
      : null),
  });
  const pseudoBox = resDesc.pseudos.get(origin).get('::before');
  assert.equal(pseudoBox.h, 10);
  assert.equal(pseudoBox.y, 5);

  const origin2 = el({ display: 'block', width: 200 }, [text('hi')]);
  const resHook = layout(origin2, {
    measureTextRun: charMeasurer(10, 20),
    getVerticalAlign: (n) => (n && n.pseudo === '::before' ? 'middle' : undefined),
    getPseudoStyle: () => el({ display: 'inline-block', width: 20, height: 10 }).record,
    getPseudoContent: () => '"x"',
  });
  const pb2 = resHook.pseudos.get(origin2).get('::before');
  assert.equal(pb2.y, 5);
});

test('M679: unknown display normalization stays BLOCK for non-typed u32 slots and typed slots coerce via Uint32Array', () => {
  const template = createStyleRecord();
  writeStyleU32(template, STYLE_U32.DISPLAY, 99);
  writeStyleU32(template, STYLE_U32.WIDTH_U, 0);
  template.f32[STYLE_U32.WIDTH_U + 1] = 50;
  writeStyleU32(template, STYLE_U32.HEIGHT_U, 0);
  template.f32[STYLE_U32.HEIGHT_U + 1] = 10;

  const plainU32 = Array.from(template.u32);
  for (const raw of [99, -1, 1.5, NaN, Infinity, 'table']) {
    plainU32[STYLE_U32.DISPLAY] = raw;
    const rec = { f32: Array.from(template.f32), u32: plainU32, i32: Array.from(template.i32) };
    const boxNode = { tag: 'DIV', record: rec, children: [] };
    const after = el({ width: 30, height: 5 });
    const root = el({ width: 200 }, [boxNode, after]);
    const res = layout(root);
    assert.equal(res.nodes.get(after).y, 10, String(raw));
    assert.equal(res.nodes.get(boxNode).w, 50, String(raw));
  }

  writeStyleU32(template, STYLE_U32.DISPLAY, NaN);
  assert.equal(template.u32[STYLE_U32.DISPLAY], 0);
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
