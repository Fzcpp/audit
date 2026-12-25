// M252: engine-level boot prewarm boundary + disclosure manifest for the M1 mountIR cold mount.
// Pure JS (no node:* imports, no IO) so the browser prototype, Node runner, bundle builder and tests
// share one manifest.
//
// User decision (verbatim context): M1 cold mount allows engine-level boot prewarm (wasm
// compile/instantiate, shader compile, FontShaper/font open, module load) and discloses it
// separately; prewarming anything for the measured template is forbidden. The cold-mount clock
// starts at the mountIR invocation and the cold-mount gate stays conservative max(frameMs, syncMs).

export const MOUNTIR_BOOT_PREWARM_SCHEMA = 'mountir-boot-prewarm/1';
export const MOUNTIR_BOOT_PREWARM_STAGE = 'engine-level-boot-prewarm';
export const MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA = 'mountir-boot-prewarm-disclosure/1';

// Boot may only issue the static 8-f32 quad VBO (32 B) via bufferData. Any larger bufferData at
// boot is instance-pool / buffer preallocation, forbidden by docs/06 §2.4.1.
export const BOOT_PREWARM_MAX_GL_BUFFER_DATA_BYTES = 32;
export const STYLE_TEXT_ENCODE_PROBE_OWN_KERNEL = 'own-kernel-session._cacheStats';
export const STYLE_TEXT_ENCODE_PROBE_PROTOTYPE_NA = 'not-applicable:prototype-no-kernel-session';
export const MODULE_LOAD_START_SOURCE_INLINE = 'index-inline-pre-module-script';
export const MODULE_LOAD_START_SOURCE_FALLBACK = 'module-body-fallback';
export const MODULE_LOAD_START_SOURCE_NOT_MEASURED = 'not-measured';

// Fail-closed evidence contract for a boot prewarm record (M252-R2 P2-1): every key below must be
// present with the exact type; missing keys or wrong types are boundary violations (never defaulted
// to 0/false).
export const BOOT_PREWARM_REQUIRED_EVIDENCE = Object.freeze({
  zeroCounters: Object.freeze([
    'mountIRCallCountAtBoot',
    'targetMountTreeCallsAtBoot',
    'targetUpdateDeltaCallsAtBoot',
    'targetAuditStepCallsAtBoot',
    'targetAuditStepFullCallsAtBoot',
    'targetStyleTextEncodeCallsAtBoot',
    'glTargetDataUploadsAtBoot',
    'glBufferSubDataCallsAtBoot',
    'glTexImage2DFromCanvasCallsAtBoot',
    'glTexImage2DLargeCallsAtBoot',
    'glInstanceBufferBytesAtBoot',
  ]),
  zeroFlags: Object.freeze([
    'targetTemplatesCompiledAtBoot',
    'targetDrawPlanConstructedAtBoot',
    'targetInstancePoolAllocatedAtBoot',
    'glyphAtlasBuiltAtBoot',
    'glInstanceBufferAllocatedAtBoot',
    'glParamTextureAllocatedAtBoot',
  ]),
  nonNegativeIntegers: Object.freeze([
    'glBufferDataCallsAtBoot',
    'glBufferDataBytesAtBoot',
    'glTexImage2DCallsAtBoot',
    'glTexImage2DBytesAtBoot',
    'wasmInstantiateCallsAtBoot',
    'wasmInstantiateCallsTotalSeenByProbe',
  ]),
  booleans: Object.freeze([
    'documentAvailable',
    'webglPipelineCreated',
    'wasmKernelCompiledInPageBoot',
    'enginePlaceholderDrawPlanOnly',
    'glyphAtlasDeferredToFirstMountIR',
    'kernelBundleAtBootIsEnginePlaceholder',
    'moduleLoadStageMeasured',
  ]),
  strings: Object.freeze([
    'kernelMode',
    'styleTextEncodeProbe',
    'moduleLoadStartSource',
  ]),
});

function freezeItems(items) {
  return Object.freeze(items.map((item) => Object.freeze({ ...item })));
}

export const ENGINE_BOOT_PREWARM_ALLOWED = freezeItems([
  {
    id: 'module-load',
    category: 'module',
    label: 'ES module graph load/parse/evaluate (measured from the pre-module inline script start) + same-origin wasm/font byte fetch (bytes only; no target template/component assets)',
  },
  {
    id: 'wasm-compile',
    category: 'wasm',
    label: 'WebAssembly.compile/instantiate compilation of the engine wasm modules (audit layout kernel, FontShaper)',
  },
  {
    id: 'wasm-instantiate',
    category: 'wasm',
    label: 'WebAssembly instantiate + exports/session binding (audit_session_new) for engine wasm',
  },
  {
    id: 'font-shaper-open',
    category: 'font',
    label: 'FontShaper engine init + OS font bytes open/parse (no target template string shaping)',
  },
  {
    id: 'webgl-context-shader-compile-link',
    category: 'webgl',
    label: 'WebGL2 context creation + vertex/fragment shader compile + program link',
  },
  {
    id: 'gl-pipeline-static-resources',
    category: 'webgl',
    label: 'VAO shell + static 8-f32 quad VBO (32 B) + 1x1 blank param/glyph placeholder textures (no GPU buffer/texture sized for target capacity at boot; no target data uploaded)',
  },
  {
    id: 'engine-init',
    category: 'engine',
    label: 'core engine object initialization (empty runtime skeleton, counters probe, inert placeholder drawPlan slot)',
  },
]);

export const ENGINE_BOOT_PREWARM_ALLOWED_IDS = Object.freeze(ENGINE_BOOT_PREWARM_ALLOWED.map((item) => item.id));

export const ENGINE_BOOT_PREWARM_FORBIDDEN = freezeItems([
  {
    id: 'template-compile-target-bundle',
    category: 'template',
    label: 'normalizeBundle/template compile of the measured target template bundle before mountIR',
  },
  {
    id: 'mount-tree-target-template',
    category: 'kernel',
    label: 'layout kernel mountTree for measured target template components',
  },
  {
    id: 'audit-step-target-template',
    category: 'kernel',
    label: 'layout kernel audit_step (FULL/delta) for measured target template components',
  },
  {
    id: 'style-text-encode-target-template',
    category: 'kernel',
    label: 'kernel style/text encoding or style/text registration for measured target templates',
  },
  {
    id: 'text-shaping-target-strings',
    category: 'font',
    label: 'FontShaper shaping of measured target template text strings',
  },
  {
    id: 'draw-plan-target-template',
    category: 'drawplan',
    label: 'MountDrawPlan construction / component bindings / nodeParts for measured target templates',
  },
  {
    id: 'instance-pool-target-instances',
    category: 'drawplan',
    label: 'instance pool / buffer preallocation for measured target instances: JS 16384x52 Float32Array slot pool, GPU instance buffer createBuffer/bufferData(capacity) + per-instance VAO attribute setup, or target slot writes — all deferred into the timed first mountIR',
  },
  {
    id: 'glyph-atlas-rasterize',
    category: 'font',
    label: 'glyph atlas rasterization/advance bake (Canvas2D measureText/fillText); deferred into the timed first mountIR',
  },
  {
    id: 'gl-buffer-upload-target-data',
    category: 'webgl',
    label: 'allocating/uploading target-sized GL storage during boot: instance buffer capacity, 32-row param table texture, glyph atlas canvas upload, or target instance/param/glyph data into GL buffers/textures',
  },
]);

export const ENGINE_BOOT_PREWARM_FORBIDDEN_IDS = Object.freeze(ENGINE_BOOT_PREWARM_FORBIDDEN.map((item) => item.id));

export const BOOT_PREWARM_GATE_POLICY = Object.freeze({
  includedIn20msGate: false,
  countedInColdMountSyncMs: false,
  countedInColdMountFrameMs: false,
  coldMountGateTimingStart: 'mountIR-invocation',
  coldMountFrameMsRule: 'conservative max(raw rAF frameMs samples, reported per-DPR peak, cold syncMs max over DPR1/DPR2)',
  note: 'Engine-level boot prewarm completes before any mountIR call and is disclosed separately as bootPrewarmMs; it is NOT counted toward the M1 cold-mount <=20ms gate (syncMs / coldMount.frameMs), whose clock starts at the mountIR invocation with cold template state.',
});

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isNonNegativeInteger = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Lists required evidence keys that are missing or carry the wrong type (fail-closed). Never
 * defaults a missing value to 0/false.
 * @param {object} evidence
 * @returns {string[]}
 */
export function findMissingBootPrewarmEvidenceKeys(evidence) {
  const missing = new Set();
  if (!isPlainObject(evidence)) {
    for (const group of Object.values(BOOT_PREWARM_REQUIRED_EVIDENCE)) {
      for (const key of group) missing.add(key);
    }
    missing.add('wasmCompileInstantiateStageMs');
    return Array.from(missing);
  }
  for (const key of BOOT_PREWARM_REQUIRED_EVIDENCE.zeroCounters) {
    if (!isNonNegativeInteger(evidence[key])) missing.add(key);
  }
  for (const key of BOOT_PREWARM_REQUIRED_EVIDENCE.zeroFlags) {
    if (typeof evidence[key] !== 'boolean') missing.add(key);
  }
  for (const key of BOOT_PREWARM_REQUIRED_EVIDENCE.nonNegativeIntegers) {
    if (!isNonNegativeInteger(evidence[key])) missing.add(key);
  }
  for (const key of BOOT_PREWARM_REQUIRED_EVIDENCE.booleans) {
    if (typeof evidence[key] !== 'boolean') missing.add(key);
  }
  for (const key of BOOT_PREWARM_REQUIRED_EVIDENCE.strings) {
    if (typeof evidence[key] !== 'string' || evidence[key].length === 0) missing.add(key);
  }
  if (!Object.prototype.hasOwnProperty.call(evidence, 'wasmCompileInstantiateStageMs')
    || !(evidence.wasmCompileInstantiateStageMs === null
      || (typeof evidence.wasmCompileInstantiateStageMs === 'number'
        && Number.isFinite(evidence.wasmCompileInstantiateStageMs)
        && evidence.wasmCompileInstantiateStageMs >= 0))) {
    missing.add('wasmCompileInstantiateStageMs');
  }
  if (evidence.kernelMode === 'own-rust') {
    if (!isPlainObject(evidence.kernelCountersBeforeFirstMount)) {
      missing.add('kernelCountersBeforeFirstMount');
    } else {
      for (const key of ['mountTreeCalls', 'updateDeltaCalls', 'auditStepCalls', 'auditStepFullCalls']) {
        if (!isNonNegativeInteger(evidence.kernelCountersBeforeFirstMount[key])) {
          missing.add(`kernelCountersBeforeFirstMount.${key}`);
        }
      }
    }
    if (evidence.styleTextEncodeProbe !== STYLE_TEXT_ENCODE_PROBE_OWN_KERNEL) missing.add('styleTextEncodeProbe');
    if (!isPlainObject(evidence.styleTextEncodeCountersAtBoot)) {
      missing.add('styleTextEncodeCountersAtBoot');
    } else {
      for (const key of ['styleRecordEncodes', 'textBundleEncodes', 'tagEncodes']) {
        if (!isNonNegativeInteger(evidence.styleTextEncodeCountersAtBoot[key])) {
          missing.add(`styleTextEncodeCountersAtBoot.${key}`);
        }
      }
    }
  } else if (evidence.kernelMode === 'prototype') {
    if (evidence.styleTextEncodeProbe !== STYLE_TEXT_ENCODE_PROBE_PROTOTYPE_NA) missing.add('styleTextEncodeProbe');
  } else {
    missing.add('kernelMode');
  }
  return Array.from(missing);
}

/**
 * Boundary assertions over a boot prewarm record. Returns a list of human-readable violations;
 * an empty list proves the record carries complete evidence and never touched measured
 * templates/components (or preallocated target-sized GPU storage) during boot.
 * @param {object} record
 * @returns {string[]}
 */
export function findBootPrewarmBoundaryViolations(record) {
  const violations = [];
  if (!isPlainObject(record)) return ['boot prewarm record must be an object'];
  if (record.schema !== MOUNTIR_BOOT_PREWARM_SCHEMA) {
    violations.push(`boot prewarm schema must be '${MOUNTIR_BOOT_PREWARM_SCHEMA}' (got ${JSON.stringify(record.schema)})`);
  }
  if (record.stage !== MOUNTIR_BOOT_PREWARM_STAGE) {
    violations.push(`boot prewarm stage must be '${MOUNTIR_BOOT_PREWARM_STAGE}' (got ${JSON.stringify(record.stage)})`);
  }
  if (record.includedIn20msGate !== false) {
    violations.push('boot prewarm must not be counted in the 20ms cold-mount gate (includedIn20msGate must be false)');
  }
  if (record.countedInColdMountSyncMs !== false) {
    violations.push('boot prewarm must not be counted in cold mount syncMs (countedInColdMountSyncMs must be false)');
  }
  if (record.completedBeforeFirstMountIR !== true) {
    violations.push('boot prewarm must complete before the first mountIR (completedBeforeFirstMountIR must be true)');
  }
  if (typeof record.bootPrewarmMs !== 'number' || !Number.isFinite(record.bootPrewarmMs) || record.bootPrewarmMs < 0) {
    violations.push(`bootPrewarmMs must be a finite number >= 0 (got ${JSON.stringify(record.bootPrewarmMs)})`);
  }
  if (!isPlainObject(record.gate)) {
    violations.push('boot prewarm gate policy missing');
  } else {
    const gate = record.gate;
    if (gate.includedIn20msGate !== false) violations.push('boot prewarm gate policy must set includedIn20msGate=false');
    if (gate.countedInColdMountSyncMs !== false) violations.push('boot prewarm gate policy must set countedInColdMountSyncMs=false');
    if (gate.countedInColdMountFrameMs !== false) violations.push('boot prewarm gate policy must set countedInColdMountFrameMs=false');
    if (gate.coldMountGateTimingStart !== 'mountIR-invocation') violations.push("boot prewarm gate policy must set coldMountGateTimingStart='mountIR-invocation'");
    if (typeof gate.coldMountFrameMsRule !== 'string' || !/max\(/.test(gate.coldMountFrameMsRule)) {
      violations.push('boot prewarm gate policy must describe the conservative max(...) frameMs rule');
    }
    if (typeof gate.note !== 'string' || gate.note.length === 0) violations.push('boot prewarm gate policy note missing');
  }
  if (!Array.isArray(record.allowed)) {
    violations.push('allowed manifest missing');
  } else {
    const missingAllowed = ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => !record.allowed.includes(id));
    if (missingAllowed.length > 0) violations.push(`allowed manifest incomplete (missing: ${missingAllowed.join(', ')})`);
  }
  if (!Array.isArray(record.forbidden)) {
    violations.push('forbidden manifest missing');
  } else {
    const missingForbidden = ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.filter((id) => !record.forbidden.includes(id));
    if (missingForbidden.length > 0) violations.push(`forbidden manifest incomplete (missing: ${missingForbidden.join(', ')})`);
  }
  if (!Array.isArray(record.performed)) violations.push('performed list missing');
  const performed = Array.isArray(record.performed) ? record.performed : [];
  for (const id of performed) {
    if (!ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes(id)) {
      violations.push(`performed contains non-engine-level prewarm item '${id}'`);
    }
  }
  if (Array.isArray(record.forbiddenPerformed) && record.forbiddenPerformed.length > 0) {
    violations.push(`forbiddenPerformed must be empty (got: ${record.forbiddenPerformed.join(', ')})`);
  }
  const ev = record.evidence;
  if (!isPlainObject(ev)) {
    violations.push('boot prewarm evidence missing');
    return violations;
  }
  const missingEvidence = findMissingBootPrewarmEvidenceKeys(ev);
  if (missingEvidence.length > 0) {
    violations.push(`boot prewarm evidence incomplete or bad type (missing/invalid: ${missingEvidence.join(', ')})`);
  }
  const zeroChecks = [
    ['mountIRCallCountAtBoot', 'mountIR was called during boot prewarm'],
    ['targetMountTreeCallsAtBoot', 'layout kernel mountTree ran for measured templates during boot'],
    ['targetUpdateDeltaCallsAtBoot', 'layout kernel updateDelta ran for measured templates during boot'],
    ['targetAuditStepCallsAtBoot', 'layout kernel audit_step ran for measured templates during boot'],
    ['targetAuditStepFullCallsAtBoot', 'layout kernel audit_step(FULL) ran for measured templates during boot'],
    ['targetStyleTextEncodeCallsAtBoot', 'style/text encoding ran for measured templates during boot'],
    ['glTargetDataUploadsAtBoot', 'target data upload to GL buffers/textures ran during boot'],
    ['glBufferSubDataCallsAtBoot', 'bufferSubData ran during boot'],
    ['glTexImage2DFromCanvasCallsAtBoot', 'canvas glyph upload ran during boot'],
    ['glTexImage2DLargeCallsAtBoot', 'target-sized texImage2D upload ran during boot'],
    ['glInstanceBufferBytesAtBoot', 'GPU instance buffer was preallocated during boot'],
  ];
  for (const [key, message] of zeroChecks) {
    if (ev[key] !== undefined && ev[key] !== 0) violations.push(`${message} (${key}=${ev[key]})`);
  }
  const trueChecks = [
    ['targetTemplatesCompiledAtBoot', 'target template bundle was compiled during boot'],
    ['targetDrawPlanConstructedAtBoot', 'target MountDrawPlan was constructed during boot'],
    ['targetInstancePoolAllocatedAtBoot', 'target instance pool was allocated during boot'],
    ['glyphAtlasBuiltAtBoot', 'glyph atlas was rasterized during boot'],
    ['glInstanceBufferAllocatedAtBoot', 'GPU instance buffer was created/allocated during boot'],
    ['glParamTextureAllocatedAtBoot', '32-row param table texture was allocated during boot'],
  ];
  for (const [key, message] of trueChecks) {
    if (ev[key] === true) violations.push(`${message} (${key}=true)`);
  }
  if (ev.kernelBundleAtBootIsEnginePlaceholder === false) {
    violations.push('layout kernel bound a non-placeholder bundle at boot (kernelBundleAtBootIsEnginePlaceholder=false)');
  }
  if (typeof ev.glBufferDataBytesAtBoot === 'number' && ev.glBufferDataBytesAtBoot > BOOT_PREWARM_MAX_GL_BUFFER_DATA_BYTES) {
    violations.push(`GL bufferData at boot allocated ${ev.glBufferDataBytesAtBoot} bytes (> ${BOOT_PREWARM_MAX_GL_BUFFER_DATA_BYTES} B static quad VBO) — instance pool/buffer preallocation is forbidden at boot`);
  }
  if (isNonNegativeInteger(ev.glBufferSubDataCallsAtBoot)
    && isNonNegativeInteger(ev.glTexImage2DLargeCallsAtBoot)
    && isNonNegativeInteger(ev.glTargetDataUploadsAtBoot)
    && ev.glTargetDataUploadsAtBoot !== ev.glBufferSubDataCallsAtBoot + ev.glTexImage2DLargeCallsAtBoot) {
    violations.push(`glTargetDataUploadsAtBoot=${ev.glTargetDataUploadsAtBoot} must equal glBufferSubDataCallsAtBoot + glTexImage2DLargeCallsAtBoot (${ev.glBufferSubDataCallsAtBoot} + ${ev.glTexImage2DLargeCallsAtBoot})`);
  }
  if (isPlainObject(ev.kernelCountersBeforeFirstMount)) {
    const kc = ev.kernelCountersBeforeFirstMount;
    for (const key of ['mountTreeCalls', 'updateDeltaCalls', 'auditStepCalls', 'auditStepFullCalls']) {
      if (kc[key] !== undefined && kc[key] !== 0) {
        violations.push(`kernel counter ${key}=${kc[key]} was non-zero before the first mountIR`);
      }
    }
  }
  // style/text encode probe consistency: counters must sum to the reported count and be 0 at boot.
  if (isPlainObject(ev.styleTextEncodeCountersAtBoot)) {
    const sc = ev.styleTextEncodeCountersAtBoot;
    const sum = (sc.styleRecordEncodes || 0) + (sc.textBundleEncodes || 0) + (sc.tagEncodes || 0);
    if (sum > 0) violations.push(`style/text encode counters were non-zero during boot (sum=${sum})`);
    if (isNonNegativeInteger(ev.targetStyleTextEncodeCallsAtBoot) && ev.targetStyleTextEncodeCallsAtBoot !== sum) {
      violations.push(`targetStyleTextEncodeCallsAtBoot=${ev.targetStyleTextEncodeCallsAtBoot} must equal styleTextEncodeCountersAtBoot sum (${sum})`);
    }
  }
  // module-load stage must be backed by a measured stage before performed claims it.
  if (ev.moduleLoadStageMeasured === true) {
    if (!isPlainObject(record.stageTimingsMs) || typeof record.stageTimingsMs['module-load'] !== 'number') {
      violations.push("moduleLoadStageMeasured=true requires stageTimingsMs['module-load'] to be a number");
    }
  } else if (performed.includes('module-load')) {
    violations.push('performed claims module-load but moduleLoadStageMeasured is not true');
  }
  const allowedStartSources = [
    MODULE_LOAD_START_SOURCE_INLINE,
    MODULE_LOAD_START_SOURCE_FALLBACK,
    MODULE_LOAD_START_SOURCE_NOT_MEASURED,
  ];
  if (typeof ev.moduleLoadStartSource === 'string' && !allowedStartSources.includes(ev.moduleLoadStartSource)) {
    violations.push(`moduleLoadStartSource '${ev.moduleLoadStartSource}' is not a recognized value`);
  }
  if (ev.moduleLoadStageMeasured === true && ev.moduleLoadStartSource === MODULE_LOAD_START_SOURCE_NOT_MEASURED) {
    violations.push('moduleLoadStageMeasured=true conflicts with moduleLoadStartSource=not-measured');
  }
  if (ev.moduleLoadStageMeasured === false && typeof ev.moduleLoadStartSource === 'string' && ev.moduleLoadStartSource !== MODULE_LOAD_START_SOURCE_NOT_MEASURED) {
    violations.push('moduleLoadStageMeasured=false requires moduleLoadStartSource=not-measured');
  }
  return violations;
}

export function assertBootPrewarmBoundary(record, label = 'bootPrewarm') {
  const violations = findBootPrewarmBoundaryViolations(record);
  if (violations.length > 0) {
    throw new Error(`${label}: boot prewarm boundary violated: ${violations.join('; ')}`);
  }
  return record;
}

/**
 * Normalize a page-side boot prewarm measurement into the shared record shape.
 * @param {object} input
 * @returns {object}
 */
export function createBootPrewarmRecord(input = {}) {
  const evidence = isPlainObject(input.evidence) ? { ...input.evidence } : {};
  const missingEvidenceKeys = findMissingBootPrewarmEvidenceKeys(evidence);
  const stageTimingsMs = {};
  if (isPlainObject(input.stageTimingsMs)) {
    for (const [key, value] of Object.entries(input.stageTimingsMs)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) stageTimingsMs[key] = round6(value);
    }
  }
  const performed = Array.isArray(input.performed)
    ? Array.from(new Set(input.performed.filter((id) => typeof id === 'string')))
    : [];
  const skipped = ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => !performed.includes(id));
  const bootPrewarmMs = typeof input.bootPrewarmMs === 'number' && Number.isFinite(input.bootPrewarmMs) && input.bootPrewarmMs >= 0
    ? round6(input.bootPrewarmMs)
    : null;
  const record = {
    schema: MOUNTIR_BOOT_PREWARM_SCHEMA,
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    kernelMode: typeof input.kernelMode === 'string' && input.kernelMode ? input.kernelMode : 'prototype',
    completedBeforeFirstMountIR: input.completedBeforeFirstMountIR !== false,
    bootPrewarmMs,
    startedAtPerfNow: typeof input.startedAtPerfNow === 'number' && Number.isFinite(input.startedAtPerfNow) ? round6(input.startedAtPerfNow) : null,
    endedAtPerfNow: typeof input.endedAtPerfNow === 'number' && Number.isFinite(input.endedAtPerfNow) ? round6(input.endedAtPerfNow) : null,
    stageTimingsMs,
    allowed: [...ENGINE_BOOT_PREWARM_ALLOWED_IDS],
    forbidden: [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS],
    performed,
    skipped,
    forbiddenPerformed: performed.filter((id) => ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)),
    gate: { ...BOOT_PREWARM_GATE_POLICY },
    includedIn20msGate: BOOT_PREWARM_GATE_POLICY.includedIn20msGate,
    countedInColdMountSyncMs: BOOT_PREWARM_GATE_POLICY.countedInColdMountSyncMs,
    evidenceComplete: missingEvidenceKeys.length === 0,
    evidenceMissingKeys: missingEvidenceKeys,
    evidence,
    boundaryViolations: [],
  };
  record.boundaryViolations = findBootPrewarmBoundaryViolations(record);
  return record;
}

/**
 * Read a boot prewarm record out of a results object for one DPR. Supports new runner results
 * (dprEvidence[*].bootPrewarm / coldMount.bootPrewarm / ownRustBoot.bootPrewarm / results.bootPrewarm)
 * and returns null for legacy M35/M243 results that never recorded boot prewarm.
 */
export function readBootPrewarmRecordFromResults(results, dpr) {
  if (!isPlainObject(results)) return null;
  const ev = isPlainObject(results.dprEvidence) ? results.dprEvidence[dpr] : null;
  const candidates = [
    ev && ev.bootPrewarm,
    ev && isPlainObject(ev.coldMount) && ev.coldMount.bootPrewarm,
    ev && isPlainObject(ev.ownRustBoot) && ev.ownRustBoot.bootPrewarm,
    ev && isPlainObject(ev.pageBoot) && ev.pageBoot.bootPrewarm,
    isPlainObject(results.bootPrewarm) && isPlainObject(results.bootPrewarm.perDpr) && results.bootPrewarm.perDpr[dpr],
    isPlainObject(results.bootPrewarm) && results.bootPrewarm[`dpr${dpr}`],
  ];
  for (const candidate of candidates) {
    // Fail-closed: any object found at a bootPrewarm slot is returned as-is so malformed records
    // are reported by assertBootPrewarmBoundary instead of being silently ignored as "legacy".
    if (isPlainObject(candidate)) return candidate;
  }
  return null;
}

/**
 * True when the results come from the post-M252 runner path (new cold-mount timing starts at
 * mountIR) and therefore MUST carry a boot prewarm record. Legacy M35/M243 results had no
 * bootPrewarm; for them this returns false and boot prewarm policy disclosure stays measured=false.
 */
export function resultsRequireBootPrewarm(results) {
  if (!isPlainObject(results) || !isPlainObject(results.dprEvidence)) return false;
  for (const dpr of ['1', '2']) {
    const ev = results.dprEvidence[dpr];
    if (!isPlainObject(ev)) continue;
    if (isPlainObject(ev.bootPrewarm)) return true;
    const cold = isPlainObject(ev.coldMount) ? ev.coldMount : null;
    const mt = cold && isPlainObject(cold.mountTiming) ? cold.mountTiming : null;
    if (mt && mt.timingStart === 'mountIR-invocation') return true;
  }
  return false;
}

/**
 * Fail-closed coverage assertion for results: new-runner results must carry a bootPrewarm record
 * for every DPR. Legacy results return false (boot prewarm not measured; policy-only disclosure).
 * @param {object} results
 * @returns {boolean} true when boot prewarm is required and present
 */
export function assertBootPrewarmResultsCoverage(results) {
  const required = resultsRequireBootPrewarm(results);
  if (!required) return false;
  for (const dpr of ['1', '2']) {
    const record = readBootPrewarmRecordFromResults(results, dpr);
    if (!record) {
      throw new Error(`resultsRequireBootPrewarm: new-runner results (timingStart=mountIR-invocation) missing bootPrewarm record for DPR${dpr}`);
    }
    assertBootPrewarmBoundary(record, `results.dprEvidence[${dpr}].bootPrewarm`);
  }
  return true;
}

/**
 * Build the disclosure block carried by the measurement bundle and reports.
 * Legacy results without any boot prewarm record still get the static policy fields with
 * measured=false and bootPrewarmMs=null (never fabricated numbers).
 * @param {{ perDpr?: Record<string, object|null> }} [input]
 * @returns {object}
 */
export function buildBootPrewarmDisclosure(input = {}) {
  const perDprInput = isPlainObject(input.perDpr) ? input.perDpr : {};
  const perDpr = {};
  const msByDpr = {};
  let measured = false;
  for (const dpr of ['1', '2']) {
    const record = perDprInput[dpr];
    if (!record) {
      perDpr[dpr] = null;
      msByDpr[dpr] = null;
      continue;
    }
    if (!isPlainObject(record)) throw new Error(`buildBootPrewarmDisclosure: perDpr[${dpr}] must be an object or null`);
    assertBootPrewarmBoundary(record, `bootPrewarm[DPR${dpr}]`);
    const ms = typeof record.bootPrewarmMs === 'number' && Number.isFinite(record.bootPrewarmMs) && record.bootPrewarmMs >= 0
      ? round6(record.bootPrewarmMs)
      : null;
    if (ms === null) {
      throw new Error(`buildBootPrewarmDisclosure: perDpr[${dpr}].bootPrewarmMs must be a finite non-negative number when a boot prewarm record is present`);
    }
    measured = true;
    msByDpr[dpr] = ms;
    perDpr[dpr] = {
      bootPrewarmMs: ms,
      stageTimingsMs: isPlainObject(record.stageTimingsMs) ? { ...record.stageTimingsMs } : {},
      performed: Array.isArray(record.performed) ? record.performed.filter((id) => ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes(id)) : [],
      skipped: Array.isArray(record.skipped) ? record.skipped.slice() : [],
      kernelMode: typeof record.kernelMode === 'string' ? record.kernelMode : null,
      evidenceComplete: findMissingBootPrewarmEvidenceKeys(record.evidence).length === 0,
      evidence: isPlainObject(record.evidence) ? { ...record.evidence } : null,
      boundaryViolations: [],
    };
  }
  const measuredMs = Object.values(msByDpr).filter((v) => typeof v === 'number');
  const bootPrewarmMs = measuredMs.length > 0 ? round6(Math.max(...measuredMs)) : null;
  const performedSet = new Set();
  for (const dpr of ['1', '2']) {
    if (perDpr[dpr]) for (const id of perDpr[dpr].performed) performedSet.add(id);
  }
  const performed = ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => performedSet.has(id));
  const forbiddenPerformed = [];
  for (const dpr of ['1', '2']) {
    if (!perDpr[dpr]) continue;
    for (const id of perDpr[dpr].performed) {
      if (ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id) && !forbiddenPerformed.includes(id)) forbiddenPerformed.push(id);
    }
  }
  const evidenceCompleteAll = ['1', '2'].every((dpr) => !perDpr[dpr] || perDpr[dpr].evidenceComplete === true);
  return {
    schema: MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA,
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    measured,
    evidenceCompleteAll,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    countedInColdMountFrameMs: false,
    coldMountGateTimingStart: BOOT_PREWARM_GATE_POLICY.coldMountGateTimingStart,
    coldMountFrameMsRule: BOOT_PREWARM_GATE_POLICY.coldMountFrameMsRule,
    coldMountFrameMsStillConservativeMax: true,
    boundary: 'Engine-level boot prewarm is allowed and disclosed separately (bootPrewarmMs); it is NOT counted toward the M1 cold-mount <=20ms gate. The cold-mount gate clock starts at the real mountIR invocation with cold template state and coldMount.frameMs remains the conservative max(raw frameMs samples, syncMs). Any prewarm of the measured template/components at boot is forbidden and fail-closed (target template compile, mountTree/audit_step, style/text encode, drawPlan/instance pool, glyph-atlas rasterization, target GL buffer/texture uploads); boot keeps only engine-static GL resources (VAO shell, static quad VBO, 1x1 blank placeholder textures) and the GPU instance buffer + instance VAO attributes + 32-row param table texture are allocated inside the timed first mountIR, where the glyph atlas is also built. Evidence completeness is fail-closed: missing or mistyped evidence keys, forbidden manifest or gate policy are boundary violations.',
    allowed: [...ENGINE_BOOT_PREWARM_ALLOWED_IDS],
    forbidden: [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS],
    allowedDetails: ENGINE_BOOT_PREWARM_ALLOWED.map((item) => ({ ...item })),
    forbiddenDetails: ENGINE_BOOT_PREWARM_FORBIDDEN.map((item) => ({ ...item })),
    performed,
    forbiddenPerformed,
    bootPrewarmMs,
    bootPrewarmMsPerDpr: { 1: msByDpr['1'], 2: msByDpr['2'] },
    perDpr,
    gate: { ...BOOT_PREWARM_GATE_POLICY },
  };
}

/**
 * Summarize per-DPR page boot prewarm records into the runner results section.
 * Returns null when the results carry no boot prewarm record (legacy prototype runs).
 */
export function buildResultsBootPrewarmSummary(results) {
  const perDpr = {
    1: readBootPrewarmRecordFromResults(results, '1'),
    2: readBootPrewarmRecordFromResults(results, '2'),
  };
  if (!perDpr['1'] && !perDpr['2']) return null;
  const disclosure = buildBootPrewarmDisclosure({ perDpr });
  return {
    schema: 'mountir-boot-prewarm-results/1',
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    measured: disclosure.measured,
    evidenceCompleteAll: disclosure.evidenceCompleteAll,
    includedIn20msGate: false,
    bootPrewarmMsMax: disclosure.bootPrewarmMs,
    bootPrewarmMsPerDpr: disclosure.bootPrewarmMsPerDpr,
    perDpr,
    disclosure,
  };
}
