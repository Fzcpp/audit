import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { configureSvgCore } from '../../src/air-svg/svg-core-adapter.mjs';

// Production `serializeSvgNode` / raster cache / registry route through the
// unified core `air_svg_*` namespace. Tests load the committed ABI v5 core
// (`crates/audit-core/dist/audit_core.wasm`) through the existing
// `src/air-kernel-core` loader and install it once.
const CORE_V5_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreBytes = readFileSync(CORE_V5_WASM_URL);
export const svgCore = loadCoreWasm({
  wasmBytes: new Uint8Array(coreBytes.buffer, coreBytes.byteOffset, coreBytes.byteLength).slice(),
  abi: 5,
});
configureSvgCore(svgCore);

export function makeDoc() {
  return createVirtualDocument();
}

export function parseSvg(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  const svg = host.firstChild;
  if (!svg) throw new Error(`parseSvg: no element parsed from ${html}`);
  return svg;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function fakeDecoder(behavior) {
  const calls = [];
  const requests = [];
  const decodeImage = async (src, request) => {
    calls.push(src);
    requests.push(request);
    if (typeof behavior === 'function') return behavior(src, calls.length, request);
    return {
      image: `img:${src.length}`,
      width: request && request.width ? request.width : 24,
      height: request && request.height ? request.height : 24,
    };
  };
  return { decodeImage, calls, requests };
}
