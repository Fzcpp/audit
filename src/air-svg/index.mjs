/**
 * Production entry point for inline SVG resources.
 *
 * Production SVG serialization routes through the unified persistent core
 * (`air_svg_*` namespace, `CAP_SVG 0x200`) via `svg-serialize.mjs` /
 * `svg-core-adapter.mjs`: JS only packs the SVG1 input blob and decodes the
 * core output. The legacy JS serializer in `serialize.mjs` is the test-only
 * byte-parity oracle. Shared style/query helpers live in `svg-query.mjs`.
 *
 * Hosts load the core with `src/air-kernel-core/core-loader.mjs`
 * (`loadCoreWasm({ wasmBytes })`, ABI 5 unified core) or `core-bootstrap.mjs`
 * (`bootstrapCore(core)`) and either pass `svgCore` / `core` /
 * `unifiedCore` to the entry points below or install it once with
 * `configureSvgCore(core)`. A missing / non-CAP_SVG core fails closed.
 */

export {
  svgToDataUrl,
  svgViewportTransform,
  svgNestedViewportSize,
  svgIntrinsicSizeOf,
  svgAspectRatioOf,
  svgCssWidthPxOf,
  mergeCustomPropsIntoScope,
  buildCustomScopeFor,
  resolveVarTokenValue,
  rootEffectiveColor,
  rootEffectiveFill,
  rootEffectiveColorAndFill,
  resolvedStyleSignature,
} from './svg-query.mjs';

export { serializeSvgNode } from './svg-serialize.mjs';

export {
  createSvgCoreAdapter,
  resolveSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  isSvgCoreAdapter,
  extractSvgCoreOptions,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_ADAPTER_NAME,
  SVG_CORE_NAMESPACE,
  SVG_CORE_BACKEND,
  SVG_CORE_ABI_VERSION,
  SVG_CORE_CORE_ABI_VERSION,
  SVG_CORE_CAP_SVG,
  SVG_CORE_CAPABILITY,
  SVG_CORE_KNOWN_CAPABILITIES,
  SVG_CORE_REQUIRED_FUNCTIONS,
  SVG_CORE_REQUIRED_EXPORTS,
  SVG_CORE_STATUS,
  SVG_CORE_DECODE_ERROR,
  SVG_CORE_OPTION_ERROR,
  SVG_CORE_MAX_INPUT_BYTES,
  SVG_CORE_MAX_INPUT_WORDS,
  SVG_CORE_OPTION_KEYS,
} from './svg-core-adapter.mjs';

export {
  packSvg1,
  normalizeDimOption,
  encodeUtf8,
  decodeUtf8Strict,
  SVG1_MAGIC,
  SVG1_VERSION,
  SVG1_HEADER_WORDS,
  SVG1_NODE_STRIDE,
  SVG1_ATTR_STRIDE,
  SVG1_STYLE_STRIDE,
  SVG1_CUSTOM_STRIDE,
  SVG1_MAX_INPUT_BYTES,
  SVG1_MAX_DEPTH,
  SVG1_DIM_RE,
} from './svg1-packer.mjs';

export { createSvgRasterCache, SvgRasterError } from './raster-cache.mjs';
export { createSvgResourceRegistry, SvgRegistryError } from './registry.mjs';
