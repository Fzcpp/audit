// Programmatic entry point for the unified-core wasm export gate.
// Prefer importing this module (or ./core-gate.mjs) from other tools/tests
// over shelling out to check-core.mjs.

export {
  ABI_PROFILES,
  CAP_ANIM,
  CAP_ARENA_HANDOFF,
  CAP_HIT_TEST,
  CAP_RENDER_EXT,
  CAP_SVG,
  CAP_TEXT,
  EVIDENCE_LEVEL,
  EXIT_GATE_FAIL,
  EXIT_PASS,
  EXIT_STRUCTURAL_ERROR,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORTS_V2,
  EXPECTED_EXPORTS_V3,
  EXPECTED_EXPORTS_V3_WITH_OPTIONAL,
  EXPECTED_EXPORT_COUNT,
  EXPECTED_EXPORT_COUNT_V2,
  EXPECTED_EXPORT_COUNT_V3,
  EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL,
  GATE_SCHEMA,
  KNOWN_CAPABILITIES_V2,
  KNOWN_CAPABILITIES_V3,
  V3_OPTIONAL_EXPORT_GROUP,
  V3_OPTIONAL_EXPORT_GROUP_NAMES,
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
