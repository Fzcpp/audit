// M101 GL counter wrapper init-script generator (docs/06 §5.1–§5.4, R1 fixes).
// Pure Node module exporting a string generator; the generated string is plain browser JS
// with zero node:* imports and zero Proxy usage. It runs either via context.addInitScript
// (patching WebGL2RenderingContext.prototype and HTMLCanvasElement.prototype.getContext)
// or manually via globalThis.__auditGlGate.wrapContext(gl) on an existing context or mock GL.
//
// Counter semantics (aligned with docs/06 §5.3 and M101 R1 review):
// - Per-context shadow state (last DRAW_FRAMEBUFFER id, last READ_FRAMEBUFFER id, last PROGRAM id,
//   last ARRAY_BUFFER, buffer instance-mark records) lives in contextStates = WeakMap(context -> state).
//   New contexts start with FBO/program bound to null, which maps to handle ID 0 (object handles get 1..N).
// - bindFramebuffer:
//     * target FRAMEBUFFER: one GL bind call; if DRAW or READ binding changes (id !== lastDraw || id !== lastRead)
//       it is ONE effective switch (fboSwitches +1, fboSwitchesFramebuffer +1), else ONE redundant bind
//       (redundantFboBinds +1); then both lastDraw and lastRead become id.
//     * target DRAW_FRAMEBUFFER: compares/updates lastDraw only; switch vs redundant counted once.
//     * target READ_FRAMEBUFFER: compares/updates lastRead only; switch vs redundant counted once.
//     * any other target: invalidTargetFboBinds +1 (NOT redundantFboBinds, no shadow state change).
//   Invariants:
//     fboBindCalls = fboSwitches + redundantFboBinds + invalidTargetFboBinds
//     validFboBindCalls (= fboBindCalls - invalidTargetFboBinds) = fboSwitches + redundantFboBinds
//     fboSwitches = fboSwitchesFramebuffer + fboSwitchesDrawFramebuffer + fboSwitchesReadFramebuffer
// - Instance draw semantics:
//     * instanceDrawCalls: UI-scope instanced draws with instanceCount > 0 (effective instanced draws).
//     * nonInstancedDrawCallsUi: UI-scope drawArrays/drawElements calls.
//     * zeroInstanceDrawCallsUi: UI-scope draw*Instanced calls with instanceCount === 0 (legal WebGL no-op).
//     * uiInstancesDrawnTotal: sum of instanceCount>0 in UI scopes (Three external instances are NOT included).
//     * instancesDrawnTotal: sum of instanceCount>0 across ALL scopes (disclosed alongside uiInstancesDrawnTotal).
//     * instancedDrawCallsTotal: all draw*Instanced calls across all scopes (including instanceCount===0).
//   Invariant: instanceDrawCalls + nonInstancedDrawCallsUi + zeroInstanceDrawCallsUi = glDrawCallsUi.
// - resetCounters() clears ONLY per-window counters. It NEVER clears uiPassDepth stack, passUnderflowCount
//   or shadow binding state. Use resetAllStateForTesting() or resetCounters({ includeScopeState: true })
//   explicitly to reset scope stack and underflow/overflow diagnostic counters.
// - unwrap() defaults to a full teardown (shared prototype + getContext + all tracked instance-wrapped
//   contexts); unwrapAllInstances:false is an explicit opt-out that verifyUnwrapped reports honestly.
// - wrapSelfCheck() is strictly read-only on snapshot() (including passEnters/passExits) and fails closed
//   when the wrapper install is incomplete (protoPatchFailedCount/errors => wrapperInstallOk=false).
// - Final-form invariant counters (M72, additive in AUDIT_GL_COUNTER_VERSION 2):
//     * fboStateQueryCalls / programStateQueryCalls / vaoStateQueryCalls count sync state queries
//       (getParameter for the matching binding pnames) of the wrapped context. A steady render path
//       must issue ZERO of them between two consecutive snapshotCounters() reads; queries issued by
//       host infrastructure outside the measured window are reset away by resetCounters().
//     * glErrorCalls counts wrapped user getError() calls; glErrorLastCode is the code of the most
//       recent drain. snapshotCounters() drains every known context through its ORIGINAL getError
//       (readback-exempt diagnostics, never counted as a state query and never counted in
//       glErrorCalls), so a pending host error surfaces in the next snapshot's glErrorLastCode.
//     * resourceCreates / resourceDeletes / resourceLive count create*/delete* handle methods across
//       buffers, textures, programs, shaders, framebuffers, renderbuffers, vertex arrays, samplers,
//       transformFeedback objects and queries. resourceLive must reach 0 after a clean teardown and
//       a steady frame must not create/delete any resource.

export const AUDIT_GL_COUNTER_VERSION = 2;
export const AUDIT_GL_GATE_GLOBAL = '__auditGlGate';

export const UI_PASS_KINDS = Object.freeze([
  'batch',
  'slot',
  'backdrop',
  'text',
  'direct',
  'buildRun',
]);

export const GL_COUNTER_FIELDS = Object.freeze([
  'glDrawCallsUi',
  'glDrawCallsDirect',
  'glDrawCallsBuildRun',
  'otherUiBucket',
  'glDrawCallsTypora',
  'irGlDrawCallsBatch',
  'irGlDrawCallsSlot',
  'irGlDrawCallsBackdrop',
  'irGlDrawCallsText',
  'otherIrPass',
  'irGlDrawCallsUi',
  'otherDrawCalls',
  'allGlDrawCalls',
  'fboBindCalls',
  'validFboBindCalls',
  'invalidTargetFboBinds',
  'fboSwitches',
  'redundantFboBinds',
  'fboBindCallsFramebuffer',
  'fboBindCallsDrawFramebuffer',
  'fboBindCallsReadFramebuffer',
  'fboSwitchesFramebuffer',
  'fboSwitchesDrawFramebuffer',
  'fboSwitchesReadFramebuffer',
  'redundantFboBindsFramebuffer',
  'redundantFboBindsDrawFramebuffer',
  'redundantFboBindsReadFramebuffer',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'uniformBlockCalls',
  'instancesDrawnTotal',
  'uiInstancesDrawnTotal',
  'instanceDrawCalls',
  'instancedDrawCallsTotal',
  'zeroInstanceDrawCallsUi',
  'zeroInstanceDrawCallsAll',
  'nonInstancedDrawCallsUi',
  'instanceBufferUploads',
  'instanceBufferInitialAllocations',
  'bufferDataCalls',
  'bufferSubDataCalls',
  'texUploadCalls',
  'texUploadPixels',
  'texImage2DCalls',
  'texSubImage2DCalls',
  'resolveBlitCalls',
  'readPixelsCalls',
  'fboStateQueryCalls',
  'programStateQueryCalls',
  'vaoStateQueryCalls',
  'glErrorCalls',
  'glErrorLastCode',
  'resourceCreates',
  'resourceDeletes',
  'resourceLive',
]);

export function normalizeUiPassKind(kind) {
  if (typeof kind !== 'string') return null;
  if (kind === 'build-run' || kind === 'buildrun') return 'buildRun';
  if (kind === 'otherIr' || kind === 'other-ir') return 'otherIr';
  return UI_PASS_KINDS.includes(kind) ? kind : null;
}

export function buildAuditGlCounterInitScript(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const patchPrototype = opts.patchPrototype !== false;
  const patchGetContext = opts.patchGetContext !== false;
  const autoWrapPrototype = opts.autoWrapPrototype !== false;
  const globalName = typeof opts.globalName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(opts.globalName)
    ? opts.globalName
    : AUDIT_GL_GATE_GLOBAL;

  return `(function () {
  'use strict';
  var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this);
  if (!g) return;
  var GLOBAL_NAME = ${JSON.stringify(globalName)};
  if (g[GLOBAL_NAME] && g[GLOBAL_NAME].__installed && g[GLOBAL_NAME].version === ${AUDIT_GL_COUNTER_VERSION}) {
    return;
  }

  var PATCH_PROTOTYPE = ${patchPrototype ? 'true' : 'false'};
  var PATCH_GET_CONTEXT = ${patchGetContext ? 'true' : 'false'};
  var AUTO_WRAP_PROTOTYPE = ${autoWrapPrototype ? 'true' : 'false'};
  var VERSION = ${AUDIT_GL_COUNTER_VERSION};
  var FIELD_NAMES = ${JSON.stringify(GL_COUNTER_FIELDS)};

  var MAX_PASS_DEPTH = 1024;
  // Ui sub-buckets: 1=Direct, 2=BuildRun, 3=OtherUiBucket
  var U_DIRECT = 1, U_BUILDRUN = 2, U_OTHER = 3;
  // IR buckets: 0=none, 1=batch, 2=slot, 3=backdrop, 4=text, 5=otherIrPass
  var IR_NONE = 0, IR_BATCH = 1, IR_SLOT = 2, IR_BACKDROP = 3, IR_TEXT = 4, IR_OTHER = 5;

  var TARGET_FRAMEBUFFER = 0x8D40;
  var TARGET_DRAW_FRAMEBUFFER = 0x8CA9;
  var TARGET_READ_FRAMEBUFFER = 0x8CA8;
  var TARGET_ARRAY_BUFFER = 0x8892;
  // Binding pnames whose getParameter read is a synchronous state query.
  var PN_FRAMEBUFFER_BINDING = 0x8CA6;
  var PN_DRAW_FRAMEBUFFER_BINDING = 0x8CA9;
  var PN_READ_FRAMEBUFFER_BINDING = 0x8CAA;
  var PN_CURRENT_PROGRAM = 0x8B8D;
  var PN_VERTEX_ARRAY_BINDING = 0x85B5;

  var UNIFORM_METHODS = [
    'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
    'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
    'uniform1ui', 'uniform2ui', 'uniform3ui', 'uniform4ui',
    'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv',
    'uniform1iv', 'uniform2iv', 'uniform3iv', 'uniform4iv',
    'uniform1uiv', 'uniform2uiv', 'uniform3uiv', 'uniform4uiv',
    'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
    'uniformMatrix2x3fv', 'uniformMatrix2x4fv',
    'uniformMatrix3x2fv', 'uniformMatrix3x4fv',
    'uniformMatrix4x2fv', 'uniformMatrix4x3fv',
    'uniformBlockBinding'
  ];

  var c = {};
  for (var f0 = 0; f0 < FIELD_NAMES.length; f0 += 1) c[FIELD_NAMES[f0]] = 0;

  // Page-level scope stack (uiPassDepth is a call-nesting stack for the current thread of execution).
  var uiPassDepth = 0;
  var buildRunDepth = 0;
  var scopeUiBucket = new Uint8Array(MAX_PASS_DEPTH);
  var scopeIrBucket = new Uint8Array(MAX_PASS_DEPTH);

  var passEnters = 0;
  var passExits = 0;
  var passUnderflowCount = 0;
  var invalidPassKindCount = 0;
  var passOverflowCount = 0;

  // Handle -> integer ID map (null/undefined/non-object -> 0, objects -> 1..N).
  var handleIds = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nextHandleId = 1;

  // Per-context shadow binding state: NEVER shared across WebGL2 contexts.
  // Created ONCE per context (lazy on first GL call via getContextState(this) or eagerly on instance wrap).
  // Hot path: WeakMap.get(this) -> plain object field reads/writes (zero allocation on hit).
  var contextStates = typeof WeakMap === 'function' ? new WeakMap() : null;
  var knownContexts = [];

  function makeContextState() {
    return {
      lastFboIdDraw: 0,
      lastFboIdRead: 0,
      lastProgramId: 0,
      lastArrayBuffer: null,
      bufferRecords: typeof WeakMap === 'function' ? new WeakMap() : null,
      divisorByLocation: typeof Uint8Array === 'function' ? new Uint8Array(256) : null,
    };
  }

  function getContextState(ctx) {
    var st = contextStates.get(ctx);
    if (st !== undefined) return st;
    st = makeContextState();
    contextStates.set(ctx, st);
    knownContexts.push(ctx);
    return st;
  }

  var wrappedContexts = typeof WeakSet === 'function' ? new WeakSet() : null;
  var instanceWrappedContexts = typeof WeakSet === 'function' ? new WeakSet() : null;
  var contextRecords = typeof WeakMap === 'function' ? new WeakMap() : null;
  var protoContextList = [];
  var contextsWrapped = 0;

  var protoOriginals = [];
  var protoOriginalsByName = {};
  var protoPatched = false;
  var protoPatchFailedCount = 0;

  var getContextOriginalDesc = null;
  var getContextPatched = false;
  var errors = [];

  function recordError(err) {
    if (errors.length < 8) {
      var msg = 'unknown-error';
      try { msg = String(err && err.message ? err.message : err).slice(0, 200); } catch (e) {}
      errors.push(msg);
    }
  }

  function handleId(obj) {
    if (obj === null || obj === undefined) return 0;
    if (typeof obj !== 'object' && typeof obj !== 'function') return 0;
    if (!handleIds) return 0;
    var id = handleIds.get(obj);
    if (id === undefined) {
      id = nextHandleId;
      nextHandleId += 1;
      handleIds.set(obj, id);
    }
    return id;
  }

  // ---- Hot-path counter functions: integers + TypedArray + WeakMap.get only ----
  function countDrawCall() {
    if (uiPassDepth > 0) {
      var d = uiPassDepth - 1;
      c.glDrawCallsUi += 1;
      var ub = scopeUiBucket[d];
      if (ub === U_DIRECT) {
        c.glDrawCallsDirect += 1;
      } else if (ub === U_BUILDRUN) {
        c.glDrawCallsBuildRun += 1;
      } else {
        c.otherUiBucket += 1;
      }
      var ib = scopeIrBucket[d];
      if (ib === 0) {
        c.glDrawCallsTypora += 1;
      } else {
        if (ib === IR_BATCH) c.irGlDrawCallsBatch += 1;
        else if (ib === IR_SLOT) c.irGlDrawCallsSlot += 1;
        else if (ib === IR_BACKDROP) c.irGlDrawCallsBackdrop += 1;
        else if (ib === IR_TEXT) c.irGlDrawCallsText += 1;
        else c.otherIrPass += 1;
        c.irGlDrawCallsUi += 1;
      }
    } else {
      c.otherDrawCalls += 1;
    }
    c.allGlDrawCalls += 1;
  }

  function countDrawNonInstanced() {
    if (uiPassDepth > 0) c.nonInstancedDrawCallsUi += 1;
    countDrawCall();
  }

  function countDrawInstanced(instanceCount) {
    countDrawCall();
    c.instancedDrawCallsTotal += 1;
    if (instanceCount > 0) {
      c.instancesDrawnTotal += instanceCount;
      if (uiPassDepth > 0) {
        c.instanceDrawCalls += 1;
        c.uiInstancesDrawnTotal += instanceCount;
      }
    } else {
      c.zeroInstanceDrawCallsAll += 1;
      if (uiPassDepth > 0) c.zeroInstanceDrawCallsUi += 1;
    }
  }

  function countBindFramebuffer(st, target, framebuffer) {
    c.fboBindCalls += 1;
    if (target === TARGET_FRAMEBUFFER) {
      c.fboBindCallsFramebuffer += 1;
      var id = handleId(framebuffer);
      if (id !== st.lastFboIdDraw || id !== st.lastFboIdRead) {
        c.fboSwitches += 1;
        c.fboSwitchesFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
        c.redundantFboBindsFramebuffer += 1;
      }
      st.lastFboIdDraw = id;
      st.lastFboIdRead = id;
    } else if (target === TARGET_DRAW_FRAMEBUFFER) {
      c.fboBindCallsDrawFramebuffer += 1;
      var idDraw = handleId(framebuffer);
      if (idDraw !== st.lastFboIdDraw) {
        c.fboSwitches += 1;
        c.fboSwitchesDrawFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
        c.redundantFboBindsDrawFramebuffer += 1;
      }
      st.lastFboIdDraw = idDraw;
    } else if (target === TARGET_READ_FRAMEBUFFER) {
      c.fboBindCallsReadFramebuffer += 1;
      var idRead = handleId(framebuffer);
      if (idRead !== st.lastFboIdRead) {
        c.fboSwitches += 1;
        c.fboSwitchesReadFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
        c.redundantFboBindsReadFramebuffer += 1;
      }
      st.lastFboIdRead = idRead;
    } else {
      // Invalid target raises INVALID_ENUM in GL and changes no binding; do NOT count as redundant.
      c.invalidTargetFboBinds += 1;
    }
  }

  function countUseProgram(st, program) {
    c.useProgramCalls += 1;
    var id = handleId(program);
    if (id !== st.lastProgramId) {
      st.lastProgramId = id;
      c.programSwitches += 1;
    }
  }

  function countStateQuery(pname) {
    if (pname === PN_FRAMEBUFFER_BINDING || pname === PN_DRAW_FRAMEBUFFER_BINDING || pname === PN_READ_FRAMEBUFFER_BINDING) {
      c.fboStateQueryCalls += 1;
    } else if (pname === PN_CURRENT_PROGRAM) {
      c.programStateQueryCalls += 1;
    } else if (pname === PN_VERTEX_ARRAY_BINDING) {
      c.vaoStateQueryCalls += 1;
    }
  }

  function getBufferRecord(st, buf) {
    if (!buf || !st.bufferRecords) return null;
    var rec = st.bufferRecords.get(buf);
    if (rec === undefined) {
      rec = { dataBeforeMark: 0, marked: false };
      st.bufferRecords.set(buf, rec);
    }
    return rec;
  }

  function markBufferAsInstanceBuffer(st, buf) {
    if (!buf || !st.bufferRecords) return;
    var rec = getBufferRecord(st, buf);
    if (rec && !rec.marked) {
      rec.marked = true;
      // Credit bufferData allocations that happened before divisor>0 was set (bind->bufferData->pointer->divisor).
      if (rec.dataBeforeMark > 0) {
        c.instanceBufferUploads += rec.dataBeforeMark;
        c.instanceBufferInitialAllocations += rec.dataBeforeMark;
        rec.dataBeforeMark = 0;
      }
    }
  }

  function parsePassKind(kind) {
    if (kind === 'batch') return U_OTHER | (IR_BATCH << 4);
    if (kind === 'slot') return U_OTHER | (IR_SLOT << 4);
    if (kind === 'backdrop') return U_OTHER | (IR_BACKDROP << 4);
    if (kind === 'text') return U_OTHER | (IR_TEXT << 4);
    if (kind === 'direct') return U_DIRECT;
    if (kind === 'buildRun' || kind === 'build-run' || kind === 'buildrun') return U_BUILDRUN;
    if (kind === 'otherIr' || kind === 'other-ir') return U_OTHER | (IR_OTHER << 4);
    return -1;
  }

  function beginUiPass(kind) {
    var packed = parsePassKind(kind);
    if (packed < 0) {
      invalidPassKindCount += 1;
      throw new TypeError('beginUiPass: unsupported kind ' + String(kind));
    }
    if (uiPassDepth >= MAX_PASS_DEPTH) {
      passOverflowCount += 1;
      throw new Error('beginUiPass: max depth ' + MAX_PASS_DEPTH + ' exceeded');
    }
    var d = uiPassDepth;
    var ub = packed & 15;
    var irb = packed >> 4;
    if (d > 0 && scopeUiBucket[d - 1] === U_BUILDRUN) ub = U_BUILDRUN;
    if (irb === 0 && d > 0) irb = scopeIrBucket[d - 1];
    scopeUiBucket[d] = ub;
    scopeIrBucket[d] = irb;
    uiPassDepth = d + 1;
    if (ub === U_BUILDRUN) buildRunDepth += 1;
    passEnters += 1;
    return uiPassDepth;
  }

  function endUiPass() {
    if (uiPassDepth <= 0) {
      passUnderflowCount += 1;
      return 0;
    }
    var d = uiPassDepth - 1;
    if (scopeUiBucket[d] === U_BUILDRUN) buildRunDepth -= 1;
    uiPassDepth = d;
    scopeUiBucket[d] = 0;
    scopeIrBucket[d] = 0;
    passExits += 1;
    return d;
  }

  function runInUiPass(kind, fn) {
    if (typeof fn !== 'function') throw new TypeError('runInUiPass: fn must be a function');
    beginUiPass(kind);
    try {
      return fn();
    } finally {
      endUiPass();
    }
  }

  // ---- Wrapper factories ----
  // In instance-wrap mode (4th param targetState given at factory creation), closure captures the context's
  // state object directly (zero WeakMap.get on hot path). In prototype mode (targetState === null) we read
  // getContextState(this) per call (WeakMap.get only; allocates once per context lifetime).
  function makeDrawArrays(orig, st) {
    if (st) {
      return function () {
        countDrawNonInstanced();
        return orig.apply(this, arguments);
      };
    }
    return function () {
      countDrawNonInstanced();
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElements(orig) {
    return function () {
      countDrawNonInstanced();
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawArraysInstanced(orig, st) {
    return function () {
      countDrawInstanced(arguments.length > 3 ? (arguments[3] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElementsInstanced(orig, st) {
    return function () {
      countDrawInstanced(arguments.length > 4 ? (arguments[4] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawArraysInstancedBaseInstance(orig, st) {
    return function () {
      countDrawInstanced(arguments.length > 3 ? (arguments[3] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElementsInstancedBaseInstance(orig, st) {
    return function () {
      // drawElementsInstancedBaseInstance(mode, count, type, offset, instanceCount, baseInstance)
      countDrawInstanced(arguments.length > 4 ? (arguments[4] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapUseProgram(orig, st) {
    if (st) {
      return function () {
        countUseProgram(st, arguments.length > 0 ? arguments[0] : null);
        return orig.apply(this, arguments);
      };
    }
    return function () {
      countUseProgram(getContextState(this), arguments.length > 0 ? arguments[0] : null);
      return orig.apply(this, arguments);
    };
  }
  function wrapBindFramebuffer(orig, st) {
    if (st) {
      return function () {
        countBindFramebuffer(st, arguments.length > 0 ? arguments[0] : 0, arguments.length > 1 ? arguments[1] : null);
        return orig.apply(this, arguments);
      };
    }
    return function () {
      countBindFramebuffer(getContextState(this), arguments.length > 0 ? arguments[0] : 0, arguments.length > 1 ? arguments[1] : null);
      return orig.apply(this, arguments);
    };
  }
  function wrapUniform(orig) {
    return function () {
      c.uniformCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapUniformBlockBinding(orig) {
    return function () {
      c.uniformCalls += 1;
      c.uniformBlockCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapTexImage2D(orig) {
    return function () {
      c.texUploadCalls += 1;
      c.texImage2DCalls += 1;
      var len = arguments.length;
      if (len >= 9 && typeof arguments[3] === 'number' && typeof arguments[4] === 'number') {
        var w = arguments[3] | 0, h = arguments[4] | 0;
        if (w > 0 && h > 0 && w <= 1048576 && h <= 1048576) c.texUploadPixels += w * h;
      } else if (len === 6) {
        // texImage2D(target, level, internalformat, format, type, source): DOM source carries width/height.
        // Texture upload is itself a heavyweight GL transfer; reading two numeric properties is negligible.
        var src = arguments[5];
        if (src && typeof src === 'object' && typeof src.width === 'number' && typeof src.height === 'number') {
          var sw = src.width | 0, sh = src.height | 0;
          if (sw > 0 && sh > 0 && sw <= 1048576 && sh <= 1048576) c.texUploadPixels += sw * sh;
        }
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapTexSubImage2D(orig) {
    return function () {
      c.texUploadCalls += 1;
      c.texSubImage2DCalls += 1;
      if (arguments.length >= 8 && typeof arguments[4] === 'number' && typeof arguments[5] === 'number') {
        var w = arguments[4] | 0, h = arguments[5] | 0;
        if (w > 0 && h > 0 && w <= 1048576 && h <= 1048576) c.texUploadPixels += w * h;
      } else if (arguments.length === 7) {
        var src7 = arguments[6];
        if (src7 && typeof src7 === 'object' && typeof src7.width === 'number' && typeof src7.height === 'number') {
          var sw7 = src7.width | 0, sh7 = src7.height | 0;
          if (sw7 > 0 && sh7 > 0 && sw7 <= 1048576 && sh7 <= 1048576) c.texUploadPixels += sw7 * sh7;
        }
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBlitFramebuffer(orig) {
    return function () {
      c.resolveBlitCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapReadPixels(orig) {
    return function () {
      c.readPixelsCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapGetParameter(orig) {
    return function () {
      countStateQuery(arguments.length > 0 ? arguments[0] : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapGetError(orig) {
    return function () {
      var code = orig.apply(this, arguments);
      c.glErrorCalls += 1;
      c.glErrorLastCode = (typeof code === 'number' && Number.isFinite(code)) ? (code | 0) : 0;
      return code;
    };
  }
  var liveResourceHandles = typeof WeakSet === 'function' ? new WeakSet() : null;
  var liveResourceCount = 0;
  function wrapCreateResource(orig) {
    return function () {
      var created = orig.apply(this, arguments);
      if (created !== null && created !== undefined) {
        if (liveResourceHandles) {
          if (!liveResourceHandles.has(created)) {
            liveResourceHandles.add(created);
            liveResourceCount += 1;
            c.resourceCreates += 1;
          }
        } else {
          c.resourceCreates += 1;
          liveResourceCount += 1;
        }
        c.resourceLive = liveResourceCount;
      }
      return created;
    };
  }
  function wrapDeleteResource(orig) {
    return function () {
      var handle = arguments.length > 0 ? arguments[0] : null;
      var result = orig.apply(this, arguments);
      // WebGL delete* with a null handle is a specified no-op: never drive resourceLive negative.
      // Deleting a handle that was never created through this wrapper (pre-existing context
      // resources created before wrapping) is not a tracked lifetime event at all.
      if (handle !== null && handle !== undefined) {
        var tracked = liveResourceHandles ? liveResourceHandles.has(handle) : false;
        if (tracked) {
          liveResourceHandles.delete(handle);
          liveResourceCount -= 1;
          c.resourceDeletes += 1;
          c.resourceLive = liveResourceCount;
        }
      }
      return result;
    };
  }
  function wrapBindBuffer(orig, st) {
    if (st) {
      return function () {
        if ((arguments.length > 0 ? arguments[0] : 0) === TARGET_ARRAY_BUFFER) {
          st.lastArrayBuffer = arguments.length > 1 ? arguments[1] : null;
        }
        return orig.apply(this, arguments);
      };
    }
    return function () {
      if ((arguments.length > 0 ? arguments[0] : 0) === TARGET_ARRAY_BUFFER) {
        getContextState(this).lastArrayBuffer = arguments.length > 1 ? arguments[1] : null;
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapVertexAttribDivisor(orig, st) {
    if (st) {
      return function () {
        var loc = arguments.length > 0 ? (arguments[0] | 0) : -1;
        var div = arguments.length > 1 ? (arguments[1] | 0) : 0;
        if (loc >= 0 && loc < 256 && st.divisorByLocation) st.divisorByLocation[loc] = div > 0 ? 1 : 0;
        if (div > 0 && st.lastArrayBuffer) markBufferAsInstanceBuffer(st, st.lastArrayBuffer);
        return orig.apply(this, arguments);
      };
    }
    return function () {
      var s = getContextState(this);
      var loc2 = arguments.length > 0 ? (arguments[0] | 0) : -1;
      var div2 = arguments.length > 1 ? (arguments[1] | 0) : 0;
      if (loc2 >= 0 && loc2 < 256 && s.divisorByLocation) s.divisorByLocation[loc2] = div2 > 0 ? 1 : 0;
      if (div2 > 0 && s.lastArrayBuffer) markBufferAsInstanceBuffer(s, s.lastArrayBuffer);
      return orig.apply(this, arguments);
    };
  }
  function wrapVertexAttribPointer(orig, st) {
    if (st) {
      return function () {
        var loc = arguments.length > 0 ? (arguments[0] | 0) : -1;
        if (loc >= 0 && loc < 256 && st.divisorByLocation && st.divisorByLocation[loc] === 1 && st.lastArrayBuffer) {
          markBufferAsInstanceBuffer(st, st.lastArrayBuffer);
        }
        return orig.apply(this, arguments);
      };
    }
    return function () {
      var loc = arguments.length > 0 ? (arguments[0] | 0) : -1;
      var s2 = getContextState(this);
      if (loc >= 0 && loc < 256 && s2.divisorByLocation && s2.divisorByLocation[loc] === 1 && s2.lastArrayBuffer) {
        markBufferAsInstanceBuffer(s2, s2.lastArrayBuffer);
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBufferData(orig, st) {
    if (st) {
      return function () {
        c.bufferDataCalls += 1;
        var buf = st.lastArrayBuffer;
        if (buf) {
          var rec = getBufferRecord(st, buf);
          if (rec) {
            if (rec.marked) c.instanceBufferUploads += 1;
            else rec.dataBeforeMark += 1;
          }
        }
        return orig.apply(this, arguments);
      };
    }
    return function () {
      c.bufferDataCalls += 1;
      var s = getContextState(this);
      var buf2 = s.lastArrayBuffer;
      if (buf2) {
        var rec2 = getBufferRecord(s, buf2);
        if (rec2) {
          if (rec2.marked) c.instanceBufferUploads += 1;
          else rec2.dataBeforeMark += 1;
        }
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBufferSubData(orig, st) {
    if (st) {
      return function () {
        c.bufferSubDataCalls += 1;
        var buf = st.lastArrayBuffer;
        if (buf && st.bufferRecords) {
          var rec = st.bufferRecords.get(buf);
          if (rec && rec.marked) c.instanceBufferUploads += 1;
        }
        return orig.apply(this, arguments);
      };
    }
    return function () {
      c.bufferSubDataCalls += 1;
      var s = getContextState(this);
      var buf2 = s.lastArrayBuffer;
      if (buf2 && s.bufferRecords) {
        var rec2 = s.bufferRecords.get(buf2);
        if (rec2 && rec2.marked) c.instanceBufferUploads += 1;
      }
      return orig.apply(this, arguments);
    };
  }

  var FACTORIES = {
    drawArrays: makeDrawArrays,
    drawElements: wrapDrawElements,
    drawArraysInstanced: wrapDrawArraysInstanced,
    drawElementsInstanced: wrapDrawElementsInstanced,
    drawArraysInstancedBaseInstance: wrapDrawArraysInstancedBaseInstance,
    drawElementsInstancedBaseInstance: wrapDrawElementsInstancedBaseInstance,
    useProgram: wrapUseProgram,
    bindFramebuffer: wrapBindFramebuffer,
    uniformBlockBinding: wrapUniformBlockBinding,
    texImage2D: wrapTexImage2D,
    texSubImage2D: wrapTexSubImage2D,
    blitFramebuffer: wrapBlitFramebuffer,
    readPixels: wrapReadPixels,
    bindBuffer: wrapBindBuffer,
    vertexAttribDivisor: wrapVertexAttribDivisor,
    vertexAttribPointer: wrapVertexAttribPointer,
    bufferData: wrapBufferData,
    bufferSubData: wrapBufferSubData,
    getParameter: wrapGetParameter,
    getError: wrapGetError,
    createBuffer: wrapCreateResource,
    createTexture: wrapCreateResource,
    createProgram: wrapCreateResource,
    createShader: wrapCreateResource,
    createFramebuffer: wrapCreateResource,
    createRenderbuffer: wrapCreateResource,
    createVertexArray: wrapCreateResource,
    createSampler: wrapCreateResource,
    createTransformFeedback: wrapCreateResource,
    createQuery: wrapCreateResource,
    deleteBuffer: wrapDeleteResource,
    deleteTexture: wrapDeleteResource,
    deleteProgram: wrapDeleteResource,
    deleteShader: wrapDeleteResource,
    deleteFramebuffer: wrapDeleteResource,
    deleteRenderbuffer: wrapDeleteResource,
    deleteVertexArray: wrapDeleteResource,
    deleteSampler: wrapDeleteResource,
    deleteTransformFeedback: wrapDeleteResource,
    deleteQuery: wrapDeleteResource,
  };

  function listMethodNames(target) {
    var names = [];
    var seen = {};
    var i;
    for (var k in FACTORIES) {
      if (Object.prototype.hasOwnProperty.call(FACTORIES, k)) {
        try {
          if (typeof target[k] === 'function') {
            names.push(k);
            seen[k] = true;
          }
        } catch (e) {}
      }
    }
    for (i = 0; i < UNIFORM_METHODS.length; i += 1) {
      var un = UNIFORM_METHODS[i];
      if (!seen[un]) {
        try {
          if (typeof target[un] === 'function') {
            names.push(un);
            seen[un] = true;
          }
        } catch (e) {}
      }
    }
    var p = target;
    for (var depth = 0; p && depth < 6; depth += 1) {
      var own;
      try { own = Object.getOwnPropertyNames(p); } catch (e) { own = []; }
      for (i = 0; i < own.length; i += 1) {
        var nm = own[i];
        if (!seen[nm] && nm.length > 7 && nm.slice(0, 7) === 'uniform') {
          try {
            if (typeof target[nm] === 'function') {
              names.push(nm);
              seen[nm] = true;
            }
          } catch (e) {}
        }
      }
      p = Object.getPrototypeOf(p);
    }
    return names;
  }

  function factoryFor(name) {
    if (name === 'uniformBlockBinding') return wrapUniformBlockBinding;
    if (FACTORIES[name]) return FACTORIES[name];
    if (name.slice(0, 7) === 'uniform') return wrapUniform;
    return null;
  }

  function defineMethod(target, name, value, enumerable) {
    try {
      Object.defineProperty(target, name, {
        value: value,
        writable: true,
        configurable: true,
        enumerable: enumerable === true,
      });
      if (target[name] === value) return true;
    } catch (e) {}
    try {
      target[name] = value;
      return target[name] === value;
    } catch (e2) {
      return false;
    }
  }

  function tagWrapper(fn, orig) {
    try {
      Object.defineProperty(fn, '__auditGlWrapped', { value: true, configurable: true });
      Object.defineProperty(fn, '__auditGlOriginal', { value: orig, configurable: true });
    } catch (e) {}
    return fn;
  }

  function patchPrototypeMethods() {
    if (protoPatched) return protoPatchFailedCount === 0;
    if (!PATCH_PROTOTYPE) return false;
    var Ctor = typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : g.WebGL2RenderingContext;
    if (!Ctor || !Ctor.prototype) {
      errors.push('WebGL2RenderingContext unavailable for prototype patch');
      protoPatchFailedCount += 1;
      return false;
    }
    var proto = Ctor.prototype;
    var names = listMethodNames(proto);
    var ok = true;
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc) {
        desc = { value: proto[name], writable: true, configurable: true, enumerable: true, inherited: true };
      }
      if (!desc || desc.configurable === false || typeof desc.value !== 'function') {
        protoPatchFailedCount += 1;
        ok = false;
        continue;
      }
      var orig = desc.value;
      var factory = factoryFor(name);
      if (!factory) continue;
      var wrapped = tagWrapper(factory(orig, null), orig);
      var ownDesc = Object.getOwnPropertyDescriptor(proto, name);
      var restoreDesc = ownDesc || { value: orig, writable: true, configurable: true, enumerable: desc.enumerable, wasInherited: true };
      if (defineMethod(proto, name, wrapped, desc.enumerable)) {
        protoOriginals.push({ name: name, restoreDesc: restoreDesc, orig: orig, wrapped: wrapped });
        protoOriginalsByName[name] = { orig: orig, wrapped: wrapped };
      } else {
        protoPatchFailedCount += 1;
        ok = false;
      }
    }
    protoPatched = protoOriginals.length > 0;
    if (!protoPatched) ok = false;
    return ok && protoPatchFailedCount === 0;
  }

  function restorePrototypeMethods() {
    var Ctor = typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : g.WebGL2RenderingContext;
    var proto = Ctor && Ctor.prototype ? Ctor.prototype : null;
    var ok = true;
    if (proto) {
      for (var i = protoOriginals.length - 1; i >= 0; i -= 1) {
        var entry = protoOriginals[i];
        try {
          if (entry.restoreDesc && entry.restoreDesc.wasInherited) {
            delete proto[entry.name];
            if (proto[entry.name] !== entry.orig) {
              Object.defineProperty(proto, entry.name, {
                value: entry.orig, writable: true, configurable: true, enumerable: entry.restoreDesc.enumerable !== false,
              });
            }
          } else {
            Object.defineProperty(proto, entry.name, entry.restoreDesc);
          }
          if (proto[entry.name] !== entry.orig) ok = false;
        } catch (e) {
          ok = false;
        }
      }
    } else if (protoOriginals.length > 0) {
      ok = false;
    }
    protoOriginals = [];
    protoOriginalsByName = {};
    protoPatched = false;
    protoPatchFailedCount = 0;
    return ok;
  }

  // Install instance wrappers on gl wrapping ORIGINAL native methods (never wrapping a wrapper),
  // so instance wrapping on a prototype-wrapped context never double-counts.
  function installInstanceWrappers(gl, forceOriginalsFromProto) {
    var st = getContextState(gl); // eagerly allocate per-context state once
    var names = listMethodNames(gl);
    var applied = [];
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var orig = gl[name];
      if (protoOriginalsByName[name] && (orig === protoOriginalsByName[name].wrapped || forceOriginalsFromProto)) {
        orig = protoOriginalsByName[name].orig;
      }
      if (typeof orig !== 'function' || orig.__auditGlWrapped) continue;
      var factory = factoryFor(name);
      if (!factory) continue;
      var wrapped = tagWrapper(factory(orig, st), orig);
      var ownDesc = Object.getOwnPropertyDescriptor(gl, name) || null;
      if (defineMethod(gl, name, wrapped, ownDesc ? ownDesc.enumerable : false) && gl[name] === wrapped) {
        applied.push({ name: name, orig: orig, wrapped: wrapped, ownDesc: ownDesc });
      } else {
        recordError(new Error('wrapContext: failed to define ' + name));
      }
    }
    return applied;
  }

  function wrapContext(gl, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return null;
    if (instanceWrappedContexts && instanceWrappedContexts.has(gl)) {
      if (opts.mode !== 'instance') return gl;
      return gl; // already instance-wrapped
    }

    var isRealWebGL2 = false;
    try {
      if (typeof WebGL2RenderingContext !== 'undefined' && WebGL2RenderingContext) {
        isRealWebGL2 = gl instanceof WebGL2RenderingContext;
      }
    } catch (e) {}

    var wantsInstance = opts.mode === 'instance' || opts.mode === undefined && !protoPatched;
    // If prototype wrappers are active and caller did not explicitly request instance mode, prototype wrapping
    // already counts this context; record its shadow state and return.
    if (!wantsInstance && protoPatched && (isRealWebGL2 || opts.mode === 'prototype')) {
      getContextState(gl);
      if (!contextRecords.get(gl)) {
        contextRecords.set(gl, { gl: gl, mode: 'prototype', applied: [], protoWrappedAtWrap: true });
        if (wrappedContexts) wrappedContexts.add(gl);
        protoContextList.push(gl);
        contextsWrapped += 1;
      }
      return gl;
    }

    // Explicit instance wrap (or non-prototype context): install instance wrappers around original methods.
    getContextState(gl);
    var applied = installInstanceWrappers(gl, protoPatched);
    if (applied.length === 0) {
      recordError(new Error('wrapContext: zero methods wrapped on target context'));
    }
    contextRecords.set(gl, {
      gl: gl,
      mode: 'instance',
      applied: applied,
      protoWrappedAtWrap: protoPatched,
    });
    if (instanceWrappedContexts) instanceWrappedContexts.add(gl);
    if (wrappedContexts) wrappedContexts.add(gl);
    contextsWrapped += 1;
    return gl;
  }

  function unwrapContext(gl, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (!gl) return false;
    var rec = contextRecords ? contextRecords.get(gl) : null;
    var ok = true;
    if (rec && rec.mode === 'instance') {
      for (var i = rec.applied.length - 1; i >= 0; i -= 1) {
        var a = rec.applied[i];
        try {
          if (a.ownDesc) {
            Object.defineProperty(gl, a.name, a.ownDesc);
          } else {
            delete gl[a.name];
          }
          // If the underlying prototype is still wrapped by us and caller asked instance-only unwrap on a
          // context that should stay prototype-wrapped, prototype method is naturally restored via delete.
          // If prototype is NOT wrapped (normal instance-only usage), delete restores exact original reference.
          if (!a.ownDesc && gl[a.name] !== a.orig) {
            // Prototype still has wrapper or mismatch: pin original on instance ONLY if proto not wrapped.
            if (!protoPatched && gl[a.name] !== a.orig) {
              Object.defineProperty(gl, a.name, {
                value: a.orig, writable: true, configurable: true, enumerable: false,
              });
            }
          }
          if (!protoPatched && gl[a.name] !== a.orig) ok = false;
        } catch (e) {
          ok = false;
        }
      }
      if (instanceWrappedContexts) instanceWrappedContexts.delete(gl);
      if (contextRecords) contextRecords.delete(gl);
      if (wrappedContexts) wrappedContexts.delete(gl);
      return ok;
    }

    if (rec && rec.mode === 'prototype') {
      if (protoPatched && opts.restoreSharedPrototype !== false) {
        // Restoring shared prototype affects all prototype-wrapped contexts; clear bookkeeping for them.
        restorePrototypeMethods();
      }
      if (contextRecords) contextRecords.delete(gl);
      if (wrappedContexts) wrappedContexts.delete(gl);
      for (var j = protoContextList.length - 1; j >= 0; j -= 1) {
        if (protoContextList[j] === gl) protoContextList.splice(j, 1);
      }
      return ok;
    }

    // Not in contextRecords, but prototype wrappers may still cover this context:
    if (protoPatched && !instanceWrappedContexts.has(gl)) {
      if (opts.restoreSharedPrototype !== false) {
        ok = restorePrototypeMethods() && ok;
        protoContextList.length = 0;
        return ok;
      }
    }
    return false;
  }

  function patchGetContextFn() {
    if (getContextPatched || !PATCH_GET_CONTEXT) return false;
    var CanvasProto = g.HTMLCanvasElement ? g.HTMLCanvasElement.prototype : null;
    if (!CanvasProto || typeof CanvasProto.getContext !== 'function') return false;
    getContextOriginalDesc = Object.getOwnPropertyDescriptor(CanvasProto, 'getContext');
    var origGetContext = getContextOriginalDesc.value;
    var patched = function (type) {
      var ctx = origGetContext.apply(this, arguments);
      if (ctx && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl')) {
        if (!protoPatched) wrapContext(ctx);
        else if (wrappedContexts && !wrappedContexts.has(ctx) && !(instanceWrappedContexts && instanceWrappedContexts.has(ctx))) {
          contextRecords.set(ctx, { gl: ctx, mode: 'prototype', applied: [], protoWrappedAtWrap: true });
          wrappedContexts.add(ctx);
          protoContextList.push(ctx);
          contextsWrapped += 1;
        }
      }
      return ctx;
    };
    if (defineMethod(CanvasProto, 'getContext', patched, getContextOriginalDesc.enumerable)) {
      getContextPatched = true;
      return true;
    }
    return false;
  }

  function restoreGetContext() {
    if (!getContextPatched) return true;
    var CanvasProto = g.HTMLCanvasElement ? g.HTMLCanvasElement.prototype : null;
    if (!CanvasProto || !getContextOriginalDesc) return false;
    try {
      Object.defineProperty(CanvasProto, 'getContext', getContextOriginalDesc);
      if (CanvasProto.getContext === getContextOriginalDesc.value) {
        getContextPatched = false;
        return true;
      }
    } catch (e) {}
    return false;
  }

  function isTargetWrapped(gl) {
    if (!gl || typeof gl !== 'object') return false;
    if (instanceWrappedContexts && instanceWrappedContexts.has(gl)) return true;
    // Prototype-wrapped context: drawArrays has our marker and we haven't unwrapped prototype.
    if (protoPatched && gl.drawArrays && gl.drawArrays.__auditGlWrapped === true) return true;
    return false;
  }

  function verifyUnwrapped(gl) {
    var target = gl || null;
    var remainingInstanceWrapped = 0;
    for (var ri = 0; ri < knownContexts.length; ri += 1) {
      if (instanceWrappedContexts && instanceWrappedContexts.has(knownContexts[ri])) remainingInstanceWrapped += 1;
    }
    var checks = {
      prototypeRestored: !protoPatched && protoOriginals.length === 0,
      getContextRestored: !getContextPatched,
      noWrappedContextsRemain: target
        ? !(instanceWrappedContexts && instanceWrappedContexts.has(target))
        : remainingInstanceWrapped === 0,
      instanceofWebGL2: true,
      constructorIntact: true,
      prototypeChainIntact: true,
      methodReferencesRestored: true,
      functionalOk: false,
    };
    if (target) {
      try {
        if (typeof WebGL2RenderingContext !== 'undefined' && WebGL2RenderingContext) {
          var Ctor = WebGL2RenderingContext;
          checks.instanceofWebGL2 = target instanceof Ctor;
          checks.constructorIntact = target.constructor === Ctor;
          var targetProto = Object.getPrototypeOf(target);
          checks.prototypeChainIntact = targetProto === Ctor.prototype || targetProto instanceof Ctor;
        }
        var core = ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced', 'bindFramebuffer', 'useProgram', 'texImage2D', 'readPixels'];
        var proto = Object.getPrototypeOf(target);
        for (var i = 0; i < core.length; i += 1) {
          var m = core[i];
          if (typeof target[m] !== 'function' || (proto[m] && target[m] !== proto[m]) || (target[m] && target[m].__auditGlWrapped)) {
            checks.methodReferencesRestored = false;
          }
        }
        var maxTex = typeof target.getParameter === 'function' ? target.getParameter(0x0D33) : 0;
        var errAfter = typeof target.getError === 'function' ? target.getError() : 0;
        checks.maxTextureSize = maxTex;
        checks.glGetError = errAfter;
        checks.functionalOk = maxTex > 0 && errAfter === 0;
      } catch (e) {
        checks.functionalOk = false;
      }
    } else {
      checks.functionalOk = !protoPatched && !getContextPatched;
    }
    var pass = checks.prototypeRestored && checks.getContextRestored && checks.noWrappedContextsRemain
      && checks.instanceofWebGL2 && checks.constructorIntact && checks.prototypeChainIntact
      && checks.methodReferencesRestored && checks.functionalOk;
    return { pass: pass, checks: checks };
  }

  function unwrap(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var targetGl = opts.gl || (options && typeof options.drawArrays === 'function' ? options : null);
    var ok = true;
    if (targetGl) {
      var rec = contextRecords ? contextRecords.get(targetGl) : null;
      if (rec && rec.mode === 'instance') {
        // Remove instance wrappers (restores native originals on prototype when prototype not wrapped).
        ok = unwrapContext(targetGl, { restoreSharedPrototype: false }) && ok;
      }
      if (protoPatched && typeof targetGl.drawArrays === 'function' && targetGl.drawArrays.__auditGlWrapped) {
        ok = restorePrototypeMethods() && ok;
      }
    }
    if (opts.allContexts !== false) {
      ok = restorePrototypeMethods() && ok;
      ok = restoreGetContext() && ok;
      // Full unwrap by default: remove instance wrappers on every tracked instance-wrapped context too
      // (unwrapAllInstances:false is an explicit opt-out; verification then reports noWrappedContextsRemain=false).
      if (opts.unwrapAllInstances !== false) {
        for (var i = 0; i < knownContexts.length; i += 1) {
          if (instanceWrappedContexts && instanceWrappedContexts.has(knownContexts[i])) {
            ok = unwrapContext(knownContexts[i], { restoreSharedPrototype: false }) && ok;
          }
        }
      }
      // Shared prototype is restored: drop stale prototype-mode bookkeeping for contexts that fall back to native methods.
      if (!protoPatched && contextRecords) {
        for (var pi = 0; pi < knownContexts.length; pi += 1) {
          var pctx = knownContexts[pi];
          var prec = contextRecords.get(pctx);
          if (prec && prec.mode === 'prototype') {
            contextRecords.delete(pctx);
            if (wrappedContexts) wrappedContexts.delete(pctx);
          }
        }
      }
      protoContextList.length = 0;
    }
    var verification = verifyUnwrapped(targetGl || (opts.sampleContext || null));
    return {
      ok: Boolean(ok && verification.pass),
      pass: Boolean(ok && verification.pass),
      verification: verification,
    };
  }

  function rawGetErrorFor(ctx) {
    try {
      var rec = contextRecords ? contextRecords.get(ctx) : null;
      if (rec && rec.mode === 'instance' && Array.isArray(rec.applied)) {
        for (var i = 0; i < rec.applied.length; i += 1) {
          if (rec.applied[i].name === 'getError') return rec.applied[i].orig;
        }
      }
      var protoEntry = protoOriginalsByName['getError'];
      if (protoEntry && typeof protoEntry.orig === 'function') return protoEntry.orig;
      if (ctx && typeof ctx.getError === 'function' && !ctx.getError.__auditGlWrapped) return ctx.getError;
    } catch (e) { /* fall through to null */ }
    return null;
  }

  function drainGlErrors() {
    // Diagnostic drain at snapshot boundaries: one ORIGINAL getError() per known context.
    // getError is a readback exemption (never a state query, never counted in glErrorCalls);
    // it clears the host error flag so the NEXT snapshot reports the next frame's errors only.
    for (var i = 0; i < knownContexts.length; i += 1) {
      var ctx = knownContexts[i];
      try {
        var raw = rawGetErrorFor(ctx);
        if (raw) {
          var code = raw.call(ctx);
          c.glErrorLastCode = (typeof code === 'number' && Number.isFinite(code)) ? (code | 0) : 0;
        }
      } catch (e) { /* hostile contexts must not break snapshotting */ }
    }
  }

  function snapshotCounters() {
    drainGlErrors();
    var out = {};
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      var name = FIELD_NAMES[i];
      out[name] = c[name];
    }
    out.validFboBindCalls = out.fboSwitches + out.redundantFboBinds;
    // Include uiPassDepth (required by evaluateGlGates on every frame) and depth diagnostics.
    out.uiPassDepth = uiPassDepth;
    out.buildRunDepth = buildRunDepth;
    out.uiPassDepthBalanced = isUiPassDepthBalanced();
    out.passUnderflowCount = passUnderflowCount;
    return out;
  }

  function resetCounters(options) {
    var opts = options && typeof options === 'object' ? options : {};
    // Only clear per-window counters. Never clear shadow bindings, uiPassDepth stack, or underflow records.
    // Final-form lifetime counters (resourceCreates/resourceDeletes/resourceLive) are absolute
    // since wrapper installation and intentionally survive resetCounters(), so the identity
    // resourceLive === resourceCreates - resourceDeletes holds in every snapshot.
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      if (FIELD_NAMES[i] === 'resourceCreates' || FIELD_NAMES[i] === 'resourceDeletes' || FIELD_NAMES[i] === 'resourceLive') continue;
      c[FIELD_NAMES[i]] = 0;
    }
    if (opts.includeScopeState === true) {
      uiPassDepth = 0;
      buildRunDepth = 0;
      for (var j = 0; j < MAX_PASS_DEPTH; j += 1) {
        scopeUiBucket[j] = 0;
        scopeIrBucket[j] = 0;
      }
      passEnters = 0;
      passExits = 0;
      passUnderflowCount = 0;
      invalidPassKindCount = 0;
      passOverflowCount = 0;
    }
    return snapshotCounters();
  }

  function resetAllStateForTesting() {
    return resetCounters({ includeScopeState: true });
  }

  function isUiPassDepthBalanced() {
    return uiPassDepth === 0
      && buildRunDepth === 0
      && passEnters === passExits
      && passUnderflowCount === 0
      && passOverflowCount === 0
      && invalidPassKindCount === 0;
  }

  function checkCounterIdentities(snap) {
    return {
      totalDraw: snap.allGlDrawCalls === snap.glDrawCallsUi + snap.otherDrawCalls,
      uiSubBuckets: snap.glDrawCallsUi === snap.glDrawCallsDirect + snap.glDrawCallsBuildRun + snap.otherUiBucket,
      irSubBuckets: snap.irGlDrawCallsUi === snap.irGlDrawCallsBatch + snap.irGlDrawCallsSlot
        + snap.irGlDrawCallsBackdrop + snap.irGlDrawCallsText + snap.otherIrPass,
      irWithinUi: snap.irGlDrawCallsUi <= snap.glDrawCallsUi,
      fboBindPartition: snap.fboBindCalls === snap.fboSwitches + snap.redundantFboBinds + snap.invalidTargetFboBinds,
      fboSwitchTargetSum: snap.fboSwitches === snap.fboSwitchesFramebuffer + snap.fboSwitchesDrawFramebuffer + snap.fboSwitchesReadFramebuffer,
      uiDrawKindPartition: snap.glDrawCallsUi === snap.instanceDrawCalls + snap.nonInstancedDrawCallsUi + snap.zeroInstanceDrawCallsUi,
      programSwitchSubset: snap.programSwitches <= snap.useProgramCalls,
      fboStateQueriesNonNegative: Number.isInteger(snap.fboStateQueryCalls) && snap.fboStateQueryCalls >= 0,
      programStateQueriesNonNegative: Number.isInteger(snap.programStateQueryCalls) && snap.programStateQueryCalls >= 0,
      vaoStateQueriesNonNegative: Number.isInteger(snap.vaoStateQueryCalls) && snap.vaoStateQueryCalls >= 0,
      glErrorClean: snap.glErrorLastCode === 0,
      resourceLifetimeBalanced: snap.resourceLive === snap.resourceCreates - snap.resourceDeletes,
      nonNegative: FIELD_NAMES.every(function (k) { return Number.isInteger(snap[k]) && snap[k] >= 0; }),
    };
  }

  function status() {
    return {
      installed: true,
      version: VERSION,
      globalName: GLOBAL_NAME,
      patchPrototype: PATCH_PROTOTYPE,
      patchGetContext: PATCH_GET_CONTEXT,
      autoWrapPrototype: AUTO_WRAP_PROTOTYPE,
      protoPatched: protoPatched,
      protoPatchedMethodCount: protoOriginals.length,
      protoPatchFailedCount: protoPatchFailedCount,
      getContextPatched: getContextPatched,
      contextsWrapped: contextsWrapped,
      instanceWrappedContextCount: knownContexts.filter(function (k) { return instanceWrappedContexts && instanceWrappedContexts.has(k); }).length,
      proxyUsed: false,
      wrapOk: protoPatchFailedCount === 0 && errors.length === 0,
      errors: errors.slice(),
    };
  }

  function wrapSelfCheck(targetGl) {
    // Read-only on counters/pixels: performs zero state-mutating GL calls. The only GL entry
    // points exercised are the snapshot-boundary getError() drains (readback-exempt diagnostics),
    // whose per-context call count is restored before returning so snapshot() stays identical.
    var gl = targetGl || null;
    var checks = {
      contextWrapperInstalled: false,
      wrapperInstallOk: false,
      noProxyUsed: true,
      instanceofWebGL2: true,
      constructorIntact: true,
      prototypeChainIntact: true,
      drawMethodIsWrapped: false,
      allCounterIdentitiesHold: false,
      scopeExceptionSafe: false,
      selfCheckLeftCountersUnchanged: false,
      uiPassDepthBalanced: false,
      uiPassDepthZero: false,
    };
    var info = {
      prototypeWrapperInstalled: protoPatched && protoPatchFailedCount === 0,
      instanceWrapped: Boolean(gl && instanceWrappedContexts && instanceWrappedContexts.has(gl)),
      passEnters: passEnters,
      passExits: passExits,
      passUnderflowCount: passUnderflowCount,
    };
    var errorsLocal = [];

    var targetWrapped = isTargetWrapped(gl);
    checks.contextWrapperInstalled = targetWrapped;
    // Partial prototype/instance installation (e.g. hostile read-only host method) leaves install errors or
    // protoPatchFailedCount > 0; wrapOk=false must fail closed here rather than claiming a complete wrapper.
    checks.wrapperInstallOk = protoPatchFailedCount === 0 && errors.length === 0;
    checks.drawMethodIsWrapped = Boolean(gl && gl.drawArrays && gl.drawArrays.__auditGlWrapped === true && targetWrapped);

    if (gl) {
      if (typeof WebGL2RenderingContext !== 'undefined' && WebGL2RenderingContext) {
        checks.instanceofWebGL2 = gl instanceof WebGL2RenderingContext;
        checks.constructorIntact = gl.constructor === WebGL2RenderingContext;
        var gp = Object.getPrototypeOf(gl);
        checks.prototypeChainIntact = gp === WebGL2RenderingContext.prototype || gp instanceof WebGL2RenderingContext;
      }
    } else {
      errorsLocal.push('target context missing');
    }

    var before = snapshotCounters();
    var idChecks = checkCounterIdentities(before);
    checks.allCounterIdentitiesHold = Object.keys(idChecks).every(function (k) { return idChecks[k]; });
    info.counterIdentities = idChecks;

    // Pure-JS nested scope exception check in try/finally (leaves passEnters/passExits balanced, zero GL calls).
    var depthBefore = uiPassDepth;
    var exitsBefore = passExits;
    var entersBefore = passEnters;
    var underflowBefore = passUnderflowCount;
    var throwCaught = false;
    try {
      runInUiPass('batch', function () {
        runInUiPass('buildRun', function () {
          throw { __auditSelfCheckSentinel: true };
        });
      });
    } catch (err) {
      throwCaught = Boolean(err && err.__auditSelfCheckSentinel === true);
    }
    checks.scopeExceptionSafe = throwCaught && uiPassDepth === depthBefore
      && passEnters - entersBefore === 2 && passExits - exitsBefore === 2
      && passUnderflowCount === underflowBefore;
    // Restore the diagnostic pass counters touched by the probe so snapshot() stays byte-identical (read-only contract).
    passEnters = entersBefore;
    passExits = exitsBefore;

    var after = snapshotCounters();
    var countersUnchanged = true;
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      if (before[FIELD_NAMES[i]] !== after[FIELD_NAMES[i]]) countersUnchanged = false;
    }
    checks.selfCheckLeftCountersUnchanged = countersUnchanged;

    // Match snapshot().uiPassDepthBalanced EXACTLY (no || uiPassDepth === depthBefore fallback).
    checks.uiPassDepthBalanced = isUiPassDepthBalanced();
    checks.uiPassDepthZero = uiPassDepth === 0;

    if (!targetWrapped) errorsLocal.push('target-not-wrapped');
    if (!checks.wrapperInstallOk) errorsLocal.push('wrapper-install-not-ok');
    if (!checks.drawMethodIsWrapped) errorsLocal.push('draw-method-not-wrapped');
    if (!checks.uiPassDepthBalanced) errorsLocal.push('ui-pass-depth-not-balanced');
    if (passUnderflowCount > 0) errorsLocal.push('pass-underflow-nonzero');

    var pass = errorsLocal.length === 0;
    for (var ck in checks) {
      if (Object.prototype.hasOwnProperty.call(checks, ck) && checks[ck] !== true) pass = false;
    }

    return {
      pass: pass,
      readOnly: true,
      glStateTouched: false,
      uiPassDepth: uiPassDepth,
      checks: checks,
      info: info,
      errors: errorsLocal,
    };
  }

  function markInstanceBuffer(buf, contextGl) {
    var st = contextGl ? getContextState(contextGl) : (knownContexts.length ? getContextState(knownContexts[0]) : null);
    if (st && buf) markBufferAsInstanceBuffer(st, buf);
    return Boolean(st && buf);
  }

  var api = {
    __installed: true,
    version: VERSION,
    fields: FIELD_NAMES.slice(),
    passKinds: ['batch', 'slot', 'backdrop', 'text', 'direct', 'buildRun'],
    beginUiPass: beginUiPass,
    endUiPass: endUiPass,
    runInUiPass: runInUiPass,
    snapshotCounters: snapshotCounters,
    snapshot: function () {
      var s = snapshotCounters();
      s.passEnters = passEnters;
      s.passExits = passExits;
      s.wrap = status();
      return s;
    },
    resetCounters: resetCounters,
    resetAllStateForTesting: resetAllStateForTesting,
    getUiPassDepth: function () { return uiPassDepth; },
    isUiPassDepthBalanced: isUiPassDepthBalanced,
    wrapContext: wrapContext,
    unwrapContext: unwrapContext,
    unwrap: unwrap,
    restoreGetContext: restoreGetContext,
    wrapSelfCheck: wrapSelfCheck,
    verifyUnwrapped: verifyUnwrapped,
    markInstanceBuffer: markInstanceBuffer,
    checkCounterIdentities: checkCounterIdentities,
    status: status,
  };

  try {
    Object.defineProperty(g, GLOBAL_NAME, {
      value: api, writable: true, configurable: true, enumerable: false,
    });
  } catch (e) {
    g[GLOBAL_NAME] = api;
  }

  if (AUTO_WRAP_PROTOTYPE) patchPrototypeMethods();
  if (PATCH_GET_CONTEXT) patchGetContextFn();
})();`;
}
