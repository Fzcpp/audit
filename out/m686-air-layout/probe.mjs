import { layout, el, text, charMeasurer } from '../../test/air-layout/helpers.mjs';
const show = (label, res, ...nodes) => console.log(label, nodes.map(n => { const b = res.nodes.get(n); return b ? `x=${b.x} y=${b.y} w=${b.w} h=${b.h}` : 'no-box'; }).join(' | '));
// P1 float:left 100x50 then block sibling: in-flow sibling should overlap float band (CSS: block box top margin edge below? block box overlaps float, border box not shifted; inline content shifted)
{ const f = el({ width: 100, height: 50 }, [], { style: { float: 'left' } });
  const b = el({ width: 200, height: 20 });
  const r = layout(el({ width: 800 }, [f, b]));
  show('P1 float+block', r, f, b); }
// P2 float + text: text lines should shorten beside float
{ const f = el({ width: 100, height: 50 }, [], { style: { float: 'left' } });
  const t = text('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'); // 52 chars * 10 = 520
  const r = layout(el({ width: 300 }, [f, t]), { measureTextRun: charMeasurer(10, 20) });
  const tb = r.nodes.get(t); console.log('P2 float+text lines:', tb && tb.lines.map(l => `x=${l.x} y=${l.y} w=${l.w}`).join(' '), 'box', tb && `x=${tb.x} y=${tb.y} w=${tb.w} h=${tb.h}`); }
// P3 clear:left block after float: clear block y should be >= float bottom (50)
{ const f = el({ width: 100, height: 50 }, [], { style: { float: 'left' } });
  const c = el({ width: 200, height: 20 }, [], { style: { clear: 'left' } });
  const r = layout(el({ width: 800 }, [f, c]));
  show('P3 float+clear', r, f, c); }
// P4 table-ish: container display:99 with two 100x10 "cells" numbered as rows
{ const cell1 = el({ display: 99, width: 100, height: 10 });
  const cell2 = el({ display: 99, width: 100, height: 10 });
  const tbl = el({ display: 99, width: 800 }, [cell1, cell2]);
  const r = layout(el({ width: 800 }, [tbl]));
  show('P4 table99', r, tbl, cell1, cell2); }
// P5 float on inline-level box (display:inline-block 100x50 + text): float blockifies, should leave flow
{ const f = el({ display: 'inline-block', width: 100, height: 50 }, [], { style: { float: 'left' } });
  const t = text('hello');
  const r = layout(el({ width: 300 }, [f, t]), { measureTextRun: charMeasurer(10, 20) });
  show('P5 float-ib', r, f); const tb = r.nodes.get(t); console.log('P5 text:', tb && `x=${tb.x} y=${tb.y}`); }
