/**
 * Production SVG serialization entry point.
 *
 * `serializeSvgNode(svgNode, options)` routes every production caller
 * through the unified persistent core SVG namespace (`air_svg_*`):
 *   1. resolve the injected / configured core adapter (fail-closed when no
 *      core is bound or when the core lacks `CAP_SVG 0x200`);
 *   2. pack the vnode subtree + options into an SVG1 snapshot word stream
 *      (`svg1-packer.mjs`; JS computes nothing beyond input packing);
 *   3. run the core serializer and decode its UTF-8 output
 *      (`svg-core-adapter.mjs`).
 *
 * The legacy JS serializer in `serialize.mjs` is the test-only byte-parity
 * oracle and is never called from this module.
 */

import { packSvg1 } from './svg1-packer.mjs';
import {
  resolveSvgCoreAdapter,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
} from './svg-core-adapter.mjs';

/**
 * Serialize an `<svg>` vnode subtree to standalone SVG markup through the
 * unified core. Option validation mirrors the JS oracle pre-flight (root,
 * width/height, resolveStyle, customProps structural checks) and the core's
 * rejected option statuses map back to the oracle's TypeError texts.
 *
 * Core binding keys (`svgCore` / `core` / `unifiedCore` / `svgExports` /
 * `svgMemory` / ...) may be passed in `options`, otherwise the binding
 * installed with `configureSvgCore(...)` is used; with neither this throws
 * `SvgCoreAdapterError(SVG_CORE_ADAPTER_CORE_REQUIRED)`.
 */
export function serializeSvgNode(svgNode, options = {}) {
  const adapter = resolveSvgCoreAdapter(options);
  const words = packSvg1(svgNode, options);
  try {
    return adapter.serializeSvg1(words);
  } catch (err) {
    if (err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.OPTION_REJECTED) {
      if (err.status === 202) {
        throw new TypeError('serializeSvgNode: color must be a safe CSS color value');
      }
      if (err.status === 203) {
        throw new TypeError('serializeSvgNode: overrideColor must be a safe CSS color value');
      }
    }
    throw err;
  }
}
