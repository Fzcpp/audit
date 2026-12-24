export {
  OPT_IN_SCHEMA_VERSION,
  KNOWN_GAME_IDS,
  OPT_IN_MODES,
  COMPONENT_KEYS,
  deepFreeze,
  validateOptInConfig,
  isOptInEnabledForGame,
  resolveComponentOptIn,
} from './config.mjs';

export {
  OPT_IN_MANAGER_VERSION,
  FALLBACK_REASON_CODES,
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  createOptInManager,
} from './manager.mjs';

export {
  createP0Recorder,
  normalizeP0Events,
  compareP0Traces,
  runDualSimulation,
  snapshotP0Tree,
  collectVisibleTexts,
} from './trace.mjs';
