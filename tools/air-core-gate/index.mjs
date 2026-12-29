// Programmatic entry point for the unified-core wasm export gate.
// Prefer importing this module (or ./core-gate.mjs) from other tools/tests
// over shelling out to check-core.mjs.

export {
  EVIDENCE_LEVEL,
  EXIT_GATE_FAIL,
  EXIT_PASS,
  EXIT_STRUCTURAL_ERROR,
  EXPECTED_EXPORTS,
  EXPECTED_EXPORT_COUNT,
  GATE_SCHEMA,
  WASM_MAGIC,
  WASM_VERSION,
  evaluateCoreGate,
  formatReport,
  namespaceOf,
  normalizeExpectedList,
  parseExpectFileDocument,
  parseWasm,
  sha256Hex,
  summarizeBytes,
} from './core-gate.mjs';

export {
  parseArgs,
  runCli,
  runGateFile,
  usageText,
} from './check-core.mjs';
