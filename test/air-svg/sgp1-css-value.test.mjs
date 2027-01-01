import test from 'node:test';
import assert from 'node:assert/strict';
import { SGP1_VK, SGP1_PAINT_KIND, SVG_PAINT_PROP_IDS as P, sgp1EntryToCss, sgp1ColorToCss } from '../../src/air-contracts/sgp1-codec.mjs';

test('sgp1EntryToCss formats colors, paint, keywords, lengths, dashes and url refs per SGP1 tables', () => {
  assert.equal(sgp1ColorToCss([0, 1, 0, 1]), '#00ff00');
  assert.equal(sgp1ColorToCss([1, 0, 0, 0.5]), 'rgba(255, 0, 0, 0.5)');
  assert.equal(sgp1EntryToCss({ propId: P.fill, valueKind: SGP1_VK.PAINT, paintKind: SGP1_PAINT_KIND.NONE, value: { color: [0, 0, 0, 1], urlId: 0, url: null } }), 'none');
  assert.equal(sgp1EntryToCss({ propId: P.fill, valueKind: SGP1_VK.PAINT, paintKind: SGP1_PAINT_KIND.URL, value: { color: [0, 0, 0, 1], urlId: 1, url: '#g' } }), 'url(#g)');
  assert.equal(sgp1EntryToCss({ propId: P.fill, valueKind: SGP1_VK.PAINT, paintKind: SGP1_PAINT_KIND.URL, value: { color: [0x12 / 255, 0x34 / 255, 0x56 / 255, 1], urlId: 1, url: 'https://ext/x.svg#g' } }), '#123456');
  assert.equal(sgp1EntryToCss({ propId: P['vector-effect'], valueKind: SGP1_VK.KEYWORD, value: 2 }), 'non-scaling-stroke');
  assert.equal(sgp1EntryToCss({ propId: P['stroke-width'], valueKind: SGP1_VK.LENGTH, value: { unit: 1, value: 2.5, pxTerm: 2.5 } }), '2.5');
  assert.equal(sgp1EntryToCss({ propId: P['stroke-dasharray'], valueKind: SGP1_VK.DASH_LIST, value: [[4, 1], [2, 1]] }), '4 2');
  assert.equal(sgp1EntryToCss({ propId: P['clip-path'], valueKind: SGP1_VK.URL_REF, value: '#clip' }), 'url(#clip)');
});
