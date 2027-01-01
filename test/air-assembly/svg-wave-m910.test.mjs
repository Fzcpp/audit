import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { svgViewportTransform } from '../../src/air-svg/svg-query.mjs';
import { configureSvgCore, clearConfiguredSvgCore } from '../../src/air-svg/svg-core-adapter.mjs';
import {
  normalizeSvgOptions, createAssemblySvgResources, SVG_PAGE_BASE,
} from '../../src/air-assembly/svg-resources.mjs';

// M214/M318: serializeSvgNode routes through the unified core `air_svg_*`
// namespace; bind the committed dist core like boot.mjs.
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
configureSvgCore({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
});
after(() => {
  clearConfiguredSvgCore();
});

function parseFirst(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  return host.firstChild;
}

test('M910 assembly: svg-resources module surface stays intact', () => {
  assert.equal(typeof normalizeSvgOptions, 'function');
  assert.equal(typeof createAssemblySvgResources, 'function');
  assert.equal(SVG_PAGE_BASE, 0x20000);
});

test('M910 assembly: nested svg fidelity flows through serializeSvgNode', () => {
  const doc = createVirtualDocument();
  const svg = parseFirst(
    doc,
    '<svg viewBox="0 0 100 100"><svg x="10" y="5" width="50%" height="50" '
      + 'viewBox="0 0 10 10" preserveAspectRatio="xMinYMax slice">'
      + '<rect width="10" height="10"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  const m = /transform="matrix\(([^)]+)\)"/.exec(out);
  assert.ok(m, out);
  const nums = m[1].trim().split(/\s+/).map(Number);
  // viewport 100x50 at (10,5); viewBox 10x10 slice: s=max(10,5)=10,
  // scaled 100x100; xMin -> 0, YMax free=50-100=-50.
  // e = 0 - 0*10 + 10 = 10; f = -50 - 0*10 + 5 = -45.
  assert.deepEqual(nums, [10, 0, 0, 10, 10, -45]);
  // rev-m910-xe3n P1 (single application): the emitted nested svg
  // carries the resolved px viewport and no viewBox/x/y, so a
  // standalone viewer composes only the baked matrix above.
  assert.match(out, /<svg width="100" height="50">/);
  assert.doesNotMatch(out, /viewBox="0 0 10 10"/);
  assert.doesNotMatch(out, /preserveAspectRatio/);
});

test('M910 assembly: svgViewportTransform agrees with the serializer bake', () => {
  const node = {
    nodeType: 1,
    _attrs: new Map([
      ['viewBox', '0 0 10 5'],
      ['preserveAspectRatio', 'xMaxYMin slice'],
    ]),
    getAttribute(name) {
      for (const [k, v] of this._attrs) {
        if (k.toLowerCase() === String(name).toLowerCase()) return v;
      }
      return null;
    },
  };
  // sx=2, sy=4 -> slice s=4; scaled 40x20; xMax free=-20; YMin -> 0
  assert.deepEqual(svgViewportTransform(node, 20, 20), [4, 0, 0, 4, -20, 0]);
});

test('M910 assembly: normalizeSvgOptions rejects malformed shapes fail-closed', () => {
  assert.throws(() => normalizeSvgOptions('yes'), /must be true, false, or a plain object/);
  assert.throws(() => normalizeSvgOptions({ dpr: -1 }), /dpr must be a positive number/);
  assert.throws(() => normalizeSvgOptions({ maxEntries: 0 }), /maxEntries must be a positive integer/);
  assert.deepEqual(
    { ...normalizeSvgOptions(true) },
    { maxEntries: undefined, dpr: undefined, decodeTimeoutMs: undefined, decodeImage: null, timers: null },
  );
});

test('M910 assembly: loader stays inactive without doc/decoder/pipeline', () => {
  const loader = createAssemblySvgResources({ doc: null });
  assert.equal(loader.active, false);
  assert.equal(loader.registry, null);
});
