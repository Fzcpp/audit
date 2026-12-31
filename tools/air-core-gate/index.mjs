// Programmatic entry point for the unified-core wasm export gate.
// Prefer importing this module (or ./core-gate.mjs) from other tools/tests
// over shelling out to check-core.mjs.
//
// M483 S5-7a: ABI 5 (dist-v5) is the only gate profile; the ABI 1-4 export
// tables and per-ABI gate profiles are retired.

export {
  ABI_PROFILES,
  CAP_ANIM,
  CAP_ARENA_HANDOFF,
  CAP_FONT_ATLAS_PLAN,
  CAP_HIT_TEST,
  CAP_LAYOUT_STICKY_V1,
  CAP_LAYOUT_TEXT,
  CAP_RENDER_BG_CONIC,
  CAP_RENDER_BG_GEOMETRY,
  CAP_RENDER_EXT,
  CAP_RENDER_FILTERS_GROUPS,
  CAP_RENDER_FILTER_MATRIX,
  CAP_RENDER_FILTER_STEP_MATRIX,
  CAP_RENDER_GEOM_CLIP,
  CAP_RENDER_GROUP_BOUNDS,
  CAP_RENDER_RESOURCES,
  CAP_RENDER_S2F_CONTEXT,
  CAP_RENDER_S2I_INSTANCE_RANGE,
  CAP_STYLE_INLINE_PARSE,
  CAP_STYLE_SELECTOR_PARSE,
  CAP_STYLE_SELECTOR_QUERY,
  CAP_STYLE_VALUES_PARSE,
  CAP_SVG,
  CAP_SVG_QUERY,
  CAP_TEXT,
  EVIDENCE_LEVEL,
  EXIT_GATE_FAIL,
  EXIT_PASS,
  EXIT_STRUCTURAL_ERROR,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORTS_V5,
  EXPECTED_EXPORT_COUNT,
  EXPECTED_EXPORT_COUNT_V5,
  GATE_SCHEMA,
  KNOWN_CAPABILITIES_V5,
  WASM_MAGIC,
  WASM_VERSION,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  normalizeExpectedList,
  parseExpectFileDocument,
  parseWasm,
  resolveAbiProfile,
  sha256Hex,
  summarizeBytes,
} from './core-gate.mjs';

export {
  parseArgs,
  runCli,
  runGateFile,
  usageText,
} from './check-core.mjs';
