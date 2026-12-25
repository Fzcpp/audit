import { penRun, measureSlotText } from '../../src/text-l1/pen-run.mjs';
import { TOLERANCE_PX, buildFixtureCases, REQUIRED_COVERAGE, COVERAGE_TAGS } from './cases.mjs';

export { TOLERANCE_PX };

export const FAULT_KINDS = Object.freeze([
  'pen-x-drift',
  'measure-width-drift',
  'text-bundle-width-drift',
  'silent-non-l1-pen',
  'missing-non-l1-reason',
]);

export class FontAuthorityHostAdapter {
  constructor(authority, meta = {}) {
    if (!authority || typeof authority.penRun !== 'function' || typeof authority.routeFor !== 'function') {
      throw new TypeError('FontAuthorityHostAdapter requires a FontMetricsAuthority-like object');
    }
    this._authority = authority;
    this.id = meta.id || 'authority';
    this.kind = meta.kind || 'authority';
    this.label = meta.label || this.id;
  }

  get authorityId() {
    return this._authority.authorityId || null;
  }

  get fontHash() {
    const id = this.authorityId;
    return id ? id.fontHash : undefined;
  }

  get fontKeyId() {
    const b = this._authority.activeBinding;
    return b ? b.fontKeyId : undefined;
  }

  get letterSpacingPx() {
    const b = this._authority.activeBinding;
    return b && Number.isFinite(b.letterSpacingPx) ? b.letterSpacingPx : 0;
  }

  routeFor(text, spec = {}) {
    return this._authority.routeFor(text, spec);
  }

  penRun(text, spec = {}) {
    return this._authority.penRun(text, spec);
  }

  measureSlotText(text, spec = {}) {
    return this._authority.measureSlotText({}, text, spec);
  }

  buildTextBundle(text, spec = {}) {
    return this._authority.buildTextBundle(text, spec);
  }

  buildPenInstancePlan(text, spec = {}, options = {}) {
    return this._authority.buildPenInstancePlan(text, spec, options);
  }

  toPenRunSpec(text) {
    return this._authority.toPenRunSpec(text);
  }

  rawPenRun(text) {
    return penRun(this._authority.toPenRunSpec(text));
  }

  rawMeasureSlotText(text) {
    const spec = this._authority.toPenRunSpec(text);
    return measureSlotText({ ...spec, text }, text);
  }

  getAdvance(cp, spec = {}) {
    return this._authority.getAdvance(cp, spec);
  }

  getKerning(left, right) {
    return this._authority.getKerning(left, right);
  }
}

export class FaultAdapter {
  constructor(base, fault, options = {}) {
    if (!base) throw new TypeError('FaultAdapter requires a base adapter');
    if (!FAULT_KINDS.includes(fault)) throw new RangeError(`unknown fault kind: ${fault}`);
    this.base = base;
    this.fault = fault;
    this.deltaPx = Number.isFinite(options.deltaPx) ? options.deltaPx : 0.05;
    this.id = `${base.id}+${fault}`;
    this.kind = 'fault-injected';
    this.label = `${base.label || base.id} (${fault})`;
  }

  get authorityId() { return this.base.authorityId; }
  get fontHash() { return this.base.fontHash; }
  get fontKeyId() { return this.base.fontKeyId; }
  get letterSpacingPx() { return this.base.letterSpacingPx; }

  routeFor(text, spec) {
    const r = this.base.routeFor(text, spec);
    if (this.fault === 'missing-non-l1-reason' && r && r.route !== 'l1-direct') {
      return { ...r, reasonCode: '', reason: '' };
    }
    return r;
  }

  penRun(text, spec) {
    const pen = this.base.penRun(text, spec);
    if (!pen) return pen;
    if (this.fault === 'pen-x-drift' && pen.count > 0) {
      const xs = new Float32Array(pen.x);
      const idx = xs.length > 1 ? 1 : 0;
      xs[idx] = xs[idx] + this.deltaPx;
      return { ...pen, x: xs };
    }
    if (this.fault === 'silent-non-l1-pen') {
      return { ...pen, fastPath: true, tier: 1, needsLayout: false, reason: 'ok', layoutReason: null };
    }
    if (this.fault === 'missing-non-l1-reason') {
      return { ...pen, reason: '', layoutReason: '' };
    }
    return pen;
  }

  measureSlotText(text, spec) {
    const res = this.base.measureSlotText(text, spec);
    if (!res) return res;
    if (this.fault === 'measure-width-drift') {
      return { ...res, width: res.width + this.deltaPx };
    }
    if (this.fault === 'silent-non-l1-pen') {
      return {
        ...res,
        tier: 1,
        reason: 'ok',
        needsLayout: false,
        fastPath: true,
        pen: res.pen ? { ...res.pen, fastPath: true, tier: 1, needsLayout: false, reason: 'ok', layoutReason: null } : res.pen,
      };
    }
    if (this.fault === 'missing-non-l1-reason') {
      return {
        ...res,
        reason: '',
        pen: res.pen ? { ...res.pen, reason: '', layoutReason: '' } : res.pen,
      };
    }
    return res;
  }

  buildTextBundle(text, spec) {
    const b = this.base.buildTextBundle(text, spec);
    if (!b) return b;
    if (this.fault === 'text-bundle-width-drift') {
      return {
        ...b,
        width: b.width + this.deltaPx,
        naturalWidth: b.naturalWidth + this.deltaPx,
        textMetrics: b.textMetrics ? { ...b.textMetrics, width: b.textMetrics.width + this.deltaPx } : b.textMetrics,
        inline: Array.isArray(b.inline)
          ? b.inline.map((entry, i) => (i === 0 ? { ...entry, width: entry.width + this.deltaPx } : entry))
          : b.inline,
      };
    }
    if (this.fault === 'silent-non-l1-pen') {
      return {
        ...b,
        needsLayout: false,
        fastPath: true,
        pen: b.pen ? { ...b.pen, fastPath: true, tier: 1, needsLayout: false, reason: 'ok', layoutReason: null } : b.pen,
      };
    }
    if (this.fault === 'missing-non-l1-reason') {
      return {
        ...b,
        needsLayout: false,
        pen: b.pen ? { ...b.pen, reason: '', layoutReason: '' } : b.pen,
      };
    }
    return b;
  }

  buildPenInstancePlan(text, spec, options) {
    const p = this.base.buildPenInstancePlan(text, spec, options);
    if (this.fault === 'missing-non-l1-reason' && p && p.route !== 'l1-direct') {
      return {
        ...p,
        reasonCode: '',
        coherenceReason: '',
        routeDecision: p.routeDecision ? { ...p.routeDecision, reasonCode: '', reason: '' } : p.routeDecision,
      };
    }
    return p;
  }

  rawPenRun(text) { return this.base.rawPenRun(text); }
  rawMeasureSlotText(text) { return this.base.rawMeasureSlotText(text); }
  toPenRunSpec(text) { return this.base.toPenRunSpec(text); }
  getAdvance(cp, spec) { return this.base.getAdvance(cp, spec); }
  getKerning(left, right) { return this.base.getKerning(left, right); }
}

export function createFaultAdapter(base, fault, options = {}) {
  return new FaultAdapter(base, fault, options);
}

function toSeries(raw) {
  if (raw == null) return null;
  if (Array.isArray(raw)) return raw.slice();
  if (ArrayBuffer.isView(raw)) return Array.from(raw);
  return null;
}

function allFiniteNumbers(arr) {
  for (let i = 0; i < arr.length; i += 1) {
    if (typeof arr[i] !== 'number' || !Number.isFinite(arr[i])) return false;
  }
  return true;
}

function pairwiseSeriesDelta(namedSeries, expectedLength) {
  const infos = namedSeries.map(([name, raw]) => {
    const arr = toSeries(raw);
    if (!arr) return { name, arr: null, error: `missing series ${name}` };
    if (!allFiniteNumbers(arr)) return { name, arr, error: `non-finite values in ${name}` };
    return { name, arr, error: null };
  });
  const errors = [];
  for (const info of infos) {
    if (info.error) errors.push(info.error);
    if (info.arr && expectedLength !== undefined && info.arr.length !== expectedLength) {
      errors.push(`${info.name} length ${info.arr.length} != expected ${expectedLength}`);
    }
  }
  let maxDelta = 0;
  let pair = null;
  if (errors.length === 0) {
    for (let a = 0; a < infos.length; a += 1) {
      for (let b = a + 1; b < infos.length; b += 1) {
        const arrA = infos[a].arr;
        const arrB = infos[b].arr;
        for (let i = 0; i < arrA.length; i += 1) {
          const d = Math.abs(arrA[i] - arrB[i]);
          if (d > maxDelta) {
            maxDelta = d;
            pair = { a: infos[a].name, b: infos[b].name, index: i };
          }
        }
      }
    }
  }
  return {
    maxDelta: errors.length ? null : maxDelta,
    errors,
    pair,
    lengths: infos.map((info) => [info.name, info.arr ? info.arr.length : null]),
  };
}

function pairwiseValueDelta(namedValues) {
  const infos = namedValues.map(([name, value]) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { name, value: null, error: `missing/non-finite ${name}: ${String(value)}` };
    }
    return { name, value, error: null };
  });
  const errors = infos.filter((i) => i.error).map((i) => i.error);
  let maxDelta = 0;
  let pair = null;
  if (errors.length === 0) {
    for (let a = 0; a < infos.length; a += 1) {
      for (let b = a + 1; b < infos.length; b += 1) {
        const d = Math.abs(infos[a].value - infos[b].value);
        if (d > maxDelta) {
          maxDelta = d;
          pair = { a: infos[a].name, b: infos[b].name, aValue: infos[a].value, bValue: infos[b].value };
        }
      }
    }
  }
  return { maxDelta: errors.length ? null : maxDelta, errors, pair };
}

function makeCollector() {
  const checks = [];
  const failures = [];
  function check(id, pass, message, detail) {
    const ok = Boolean(pass);
    const entry = { id, pass: ok, message: message || '' };
    if (detail !== undefined) entry.detail = detail;
    checks.push(entry);
    if (!ok) {
      const fail = { check: id, message: message || `${id} failed` };
      if (detail !== undefined) fail.detail = detail;
      failures.push(fail);
    }
    return ok;
  }
  return { checks, failures, check };
}

function collectCumulative(advances) {
  const out = [];
  let acc = 0;
  for (let i = 0; i < advances.length; i += 1) {
    out.push(acc);
    acc = Math.fround(acc + advances[i]);
  }
  return out;
}

function checkConsistency(collector, adapter, spec, ctx) {
  const { pen, rawPen, measure, rawMeasure, bundle, plan, cps } = ctx;
  const n = cps.length;
  const inlineEntry = bundle && Array.isArray(bundle.inline) && bundle.inline.length > 0 ? bundle.inline[0] : null;
  const advances = toSeries(bundle && bundle.advances) || [];
  const cumulative = collectCumulative(advances);

  const posSeries = [
    ['pen.x', pen && pen.x],
    ['rawPen.x', rawPen && rawPen.x],
    ['measure.pen.x', measure && measure.pen && measure.pen.x],
    ['rawMeasure.pen.x', rawMeasure && rawMeasure.pen && rawMeasure.pen.x],
    ['bundle.penX', bundle && bundle.penX],
    ['plan.penRunX', plan && plan.penRunX],
    ['plan.layoutPenX', plan && plan.layoutPenX],
    ['plan.texPenOriginX', plan && plan.texPenOriginX],
    ['cumulative(bundle.advances)', cumulative],
  ];
  const posResult = pairwiseSeriesDelta(posSeries, n);
  collector.check(
    'positions-same-source',
    posResult.errors.length === 0 && posResult.maxDelta < TOLERANCE_PX,
    posResult.errors.length > 0
      ? posResult.errors.join('; ')
      : `maxPenDeltaPx=${posResult.maxDelta} (<${TOLERANCE_PX})`,
    { maxDeltaPx: posResult.maxDelta, pair: posResult.pair },
  );

  const letterSpacing = Number.isFinite(adapter.letterSpacingPx) ? adapter.letterSpacingPx : 0;
  const expectedSteps = [];
  let expectedError = null;
  for (let i = 0; i < n; i += 1) {
    const base = adapter.getAdvance(cps[i], spec);
    const kern = i + 1 < n ? adapter.getKerning(cps[i], cps[i + 1]) : 0;
    if (typeof base !== 'number' || !Number.isFinite(base) || typeof kern !== 'number' || !Number.isFinite(kern)) {
      expectedError = `getAdvance/getKerning non-finite at index ${i} (base=${String(base)}, kern=${String(kern)})`;
      break;
    }
    expectedSteps.push(Math.fround(Math.fround(Math.fround(base) + letterSpacing) + kern));
  }
  const advSeries = [
    ['pen.stepOrigins', pen && pen.stepOrigins],
    ['rawPen.stepOrigins', rawPen && rawPen.stepOrigins],
    ['measure.pen.stepOrigins', measure && measure.pen && measure.pen.stepOrigins],
    ['rawMeasure.pen.stepOrigins', rawMeasure && rawMeasure.pen && rawMeasure.pen.stepOrigins],
    ['bundle.advances', bundle && bundle.advances],
    ['bundle.inline[0].advances', inlineEntry && inlineEntry.advances],
    ['plan.advances', plan && plan.advances],
    ['plan.penRunAdvances', plan && plan.penRunAdvances],
    ['expected(getAdvance+letterSpacing+kern)', expectedSteps],
  ];
  const advResult = pairwiseSeriesDelta(advSeries, n);
  const advErrors = expectedError ? [expectedError, ...advResult.errors] : advResult.errors;
  collector.check(
    'advances-same-source',
    advErrors.length === 0 && advResult.maxDelta < TOLERANCE_PX,
    advErrors.length > 0
      ? advErrors.join('; ')
      : `maxAdvanceDeltaPx=${advResult.maxDelta} (<${TOLERANCE_PX})`,
    { maxDeltaPx: advResult.maxDelta, pair: advResult.pair },
  );

  let sumAdvances = 0;
  for (let i = 0; i < advances.length; i += 1) sumAdvances = Math.fround(sumAdvances + advances[i]);
  const widthResult = pairwiseValueDelta([
    ['pen.width', pen && pen.width],
    ['rawPen.width', rawPen && rawPen.width],
    ['measure.width', measure && measure.width],
    ['rawMeasure.width', rawMeasure && rawMeasure.width],
    ['plan.width', plan && plan.width],
    ['bundle.width', bundle && bundle.width],
    ['bundle.textMetrics.width', bundle && bundle.textMetrics && bundle.textMetrics.width],
    ['bundle.inline[0].width', inlineEntry && inlineEntry.width],
    ['sum(bundle.advances)', sumAdvances],
  ]);
  collector.check(
    'meter-width-consistency',
    widthResult.errors.length === 0 && widthResult.maxDelta < TOLERANCE_PX,
    widthResult.errors.length > 0
      ? widthResult.errors.join('; ')
      : `maxWidthDeltaPx=${widthResult.maxDelta} (<${TOLERANCE_PX})`,
    { maxDeltaPx: widthResult.maxDelta, pair: widthResult.pair },
  );

  const numericValues = [
    ['pen.width', pen && pen.width],
    ['pen.naturalWidth', pen && pen.naturalWidth],
    ['measure.width', measure && measure.width],
    ['measure.firstLineWidth', measure && measure.firstLineWidth],
    ['measure.totalHeight', measure && measure.totalHeight],
    ['measure.baseline', measure && measure.baseline],
    ['plan.width', plan && plan.width],
    ['plan.naturalWidth', plan && plan.naturalWidth],
    ['plan.maxAdvanceDeltaPx', plan && plan.maxAdvanceDeltaPx],
    ['plan.maxPenRunDeltaPx', plan && plan.maxPenRunDeltaPx],
    ['plan.maxAdvanceStepDeltaPx', plan && plan.maxAdvanceStepDeltaPx],
    ['bundle.width', bundle && bundle.width],
    ['bundle.naturalWidth', bundle && bundle.naturalWidth],
    ['bundle.textMetrics.width', bundle && bundle.textMetrics && bundle.textMetrics.width],
    ['bundle.textMetrics.ascent', bundle && bundle.textMetrics && bundle.textMetrics.ascent],
    ['bundle.textMetrics.descent', bundle && bundle.textMetrics && bundle.textMetrics.descent],
    ['bundle.textMetrics.normalLineHeight', bundle && bundle.textMetrics && bundle.textMetrics.normalLineHeight],
  ];
  const nonFinite = numericValues.filter(([, v]) => typeof v !== 'number' || !Number.isFinite(v)).map(([name, v]) => `${name}=${String(v)}`);
  collector.check(
    'finite-values',
    nonFinite.length === 0,
    nonFinite.length === 0 ? 'all numeric outputs finite' : `non-finite numeric values: ${nonFinite.join(', ')}`,
  );

  return {
    posResult,
    advResult,
    widthResult,
    advances,
    maxPenDeltaPx: posResult.maxDelta,
    maxAdvanceDeltaPx: advResult.maxDelta,
    maxWidthDeltaPx: widthResult.maxDelta,
  };
}

function checkIdentity(collector, adapter, ctx) {
  const { pen, measure, bundle, plan } = ctx;
  const aid = adapter.authorityId;
  const issues = [];
  const keys = ['fontHash', 'faceIndex', 'metricAlgoVersion', 'fontSizePx', 'letterSpacingPx', 'fontKerning', 'sourceKind'];
  if (!aid) {
    issues.push('adapter.authorityId missing');
  } else {
    for (const [name, cand] of [['bundle', bundle && bundle.authorityId], ['plan', plan && plan.authorityId]]) {
      if (!cand) {
        issues.push(`${name}.authorityId missing`);
        continue;
      }
      for (const k of keys) {
        if (cand[k] !== aid[k]) issues.push(`${name}.authorityId.${k}: ${String(cand[k])} != ${String(aid[k])}`);
      }
    }
  }
  const hashes = [adapter.fontHash, bundle && bundle.fontHash, plan && plan.fontHash];
  if (hashes.some((v) => v === undefined)) issues.push(`fontHash missing: ${JSON.stringify(hashes)}`);
  else if (!hashes.every((v) => v === hashes[0])) issues.push(`fontHash mismatch: ${JSON.stringify(hashes)}`);
  const keyIds = [adapter.fontKeyId, pen && pen.fontKeyId, measure && measure.fontKeyId, bundle && bundle.fontKeyId, plan && plan.fontKeyId];
  if (keyIds.some((v) => v === undefined)) issues.push(`fontKeyId missing: ${JSON.stringify(keyIds)}`);
  else if (!keyIds.every((v) => v === keyIds[0])) issues.push(`fontKeyId mismatch: ${JSON.stringify(keyIds)}`);
  collector.check('authority-identity', issues.length === 0, issues.length === 0 ? `fontHash=${adapter.fontHash} fontKeyId=${adapter.fontKeyId}` : issues.join('; '));
}

function checkPlanDeltas(collector, plan) {
  const maxA = plan && plan.maxAdvanceDeltaPx;
  const maxP = plan && plan.maxPenRunDeltaPx;
  const maxS = plan && plan.maxAdvanceStepDeltaPx;
  const ok = Boolean(
    plan
    && Number.isFinite(maxA) && Number.isFinite(maxP) && Number.isFinite(maxS)
    && maxA < TOLERANCE_PX && maxP < TOLERANCE_PX && maxS < TOLERANCE_PX
    && plan.bearingOffsetsExact === true,
  );
  collector.check(
    'plan-deltas',
    ok,
    `maxAdvanceDeltaPx=${String(maxA)} maxPenRunDeltaPx=${String(maxP)} maxAdvanceStepDeltaPx=${String(maxS)} bearingOffsetsExact=${String(plan && plan.bearingOffsetsExact)}`,
  );
}

function routeReasonOf(route) {
  return route ? (route.reasonCode || route.reason || '') : '';
}

function checkL1State(collector, ctx) {
  const { route, pen, measure, bundle, plan, cps } = ctx;
  const rr = routeReasonOf(route);
  collector.check('route-l1', Boolean(route && route.route === 'l1-direct' && rr === 'l1-simple-codepoint-run'), `route=${String(route && route.route)} reasonCode=${JSON.stringify(rr)}`);
  collector.check(
    'pen-l1-state',
    Boolean(pen && pen.fastPath === true && pen.tier === 1 && pen.needsLayout === false && pen.reason === 'ok' && pen.count === cps.length),
    `pen fastPath=${String(pen && pen.fastPath)} tier=${String(pen && pen.tier)} needsLayout=${String(pen && pen.needsLayout)} reason=${JSON.stringify(pen && pen.reason)} count=${String(pen && pen.count)}/${cps.length}`,
  );
  collector.check(
    'measure-l1-state',
    Boolean(measure && measure.tier === 1 && measure.fastPath === true && measure.needsLayout === false && measure.reason === 'ok' && measure.usedMeasureText === false && measure.pen && measure.pen.count === cps.length),
    `measure tier=${String(measure && measure.tier)} fastPath=${String(measure && measure.fastPath)} needsLayout=${String(measure && measure.needsLayout)} reason=${JSON.stringify(measure && measure.reason)} usedMeasureText=${String(measure && measure.usedMeasureText)}`,
  );
  collector.check(
    'bundle-l1-ok',
    Boolean(bundle && bundle.ok === true && bundle.needsLayout === false && bundle.fastPath === true && bundle.pen && bundle.pen.fastPath === true && bundle.pen.reason === 'ok'),
    `bundle ok=${String(bundle && bundle.ok)} needsLayout=${String(bundle && bundle.needsLayout)} fastPath=${String(bundle && bundle.fastPath)} penFastPath=${String(bundle && bundle.pen && bundle.pen.fastPath)} penReason=${JSON.stringify(bundle && bundle.pen && bundle.pen.reason)}`,
  );
  const planReason = plan && (plan.reasonCode || (plan.routeDecision && plan.routeDecision.reasonCode));
  collector.check(
    'plan-l1-coherent',
    Boolean(plan && plan.ok === true && plan.coherent === true && plan.route === 'l1-direct' && planReason === 'l1-simple-codepoint-run'),
    `plan ok=${String(plan && plan.ok)} coherent=${String(plan && plan.coherent)} route=${String(plan && plan.route)} reasonCode=${JSON.stringify(planReason)}`,
  );
}

function checkNonL1(collector, ctx, caseSpec) {
  const { route, pen, measure, bundle, plan, strictPlan } = ctx;
  const expected = caseSpec.expectedReasonCodes || [];
  const routeReason = routeReasonOf(route);
  collector.check(
    'route-non-l1-reason',
    Boolean(route && route.route !== 'l1-direct' && typeof routeReason === 'string' && routeReason.length > 0 && expected.includes(routeReason) && route.needsAdvancedShaping === true && route.tier === 2),
    `route=${String(route && route.route)} reasonCode=${JSON.stringify(routeReason)} expected=${JSON.stringify(expected)} needsAdvancedShaping=${String(route && route.needsAdvancedShaping)} tier=${String(route && route.tier)}`,
  );
  const penReason = pen && pen.reason;
  collector.check(
    'pen-non-l1-explicit',
    Boolean(pen && pen.fastPath === false && pen.tier === 2 && typeof penReason === 'string' && penReason.length > 0 && penReason !== 'ok' && expected.includes(penReason)),
    `pen fastPath=${String(pen && pen.fastPath)} tier=${String(pen && pen.tier)} reason=${JSON.stringify(penReason)} needsLayout=${String(pen && pen.needsLayout)}`,
  );
  const mPen = measure && measure.pen;
  const mReason = measure && measure.reason;
  collector.check(
    'measure-non-l1-explicit',
    Boolean(measure && measure.tier === 2 && measure.fastPath === false && measure.needsLayout === true && typeof mReason === 'string' && mReason.length > 0 && mReason !== 'ok' && expected.includes(mReason) && mPen && mPen.fastPath === false && typeof mPen.reason === 'string' && mPen.reason.length > 0 && mPen.reason !== 'ok'),
    `measure tier=${String(measure && measure.tier)} fastPath=${String(measure && measure.fastPath)} needsLayout=${String(measure && measure.needsLayout)} reason=${JSON.stringify(mReason)} penReason=${JSON.stringify(mPen && mPen.reason)}`,
  );
  let bundleOk;
  let bundleMsg;
  if (bundle && bundle.ok === false) {
    const brc = bundle.reasonCode || bundle.reason || '';
    bundleOk = Boolean(typeof brc === 'string' && brc.length > 0 && (expected.includes(brc) || brc === 'ADVANCE_MISSING'));
    bundleMsg = `bundle rejected ok=false reasonCode=${JSON.stringify(brc)}`;
  } else {
    const bp = bundle && bundle.pen;
    const brc = bp && bp.reason;
    bundleOk = Boolean(bundle && bundle.ok === true && bundle.needsLayout === true && bundle.fastPath === false && bp && bp.fastPath === false && typeof brc === 'string' && brc.length > 0 && brc !== 'ok' && expected.includes(brc));
    bundleMsg = `bundle ok=${String(bundle && bundle.ok)} needsLayout=${String(bundle && bundle.needsLayout)} fastPath=${String(bundle && bundle.fastPath)} penFastPath=${String(bp && bp.fastPath)} penReason=${JSON.stringify(brc)}`;
  }
  collector.check('bundle-non-l1-explicit', bundleOk, bundleMsg);

  const planReason = plan && (plan.reasonCode || (plan.routeDecision && plan.routeDecision.reasonCode));
  const rdr = plan && plan.routeDecision ? (plan.routeDecision.reasonCode || plan.routeDecision.reason || '') : '';
  collector.check(
    'plan-non-l1-explicit',
    Boolean(plan && plan.route !== 'l1-direct' && plan.coherent === false && typeof planReason === 'string' && planReason.length > 0 && expected.includes(planReason) && typeof plan.coherenceReason === 'string' && plan.coherenceReason.startsWith('route-not-l1:') && typeof rdr === 'string' && rdr.length > 0),
    `plan route=${String(plan && plan.route)} coherent=${String(plan && plan.coherent)} reasonCode=${JSON.stringify(planReason)} coherenceReason=${JSON.stringify(plan && plan.coherenceReason)}`,
  );
  const sReason = strictPlan && (strictPlan.reasonCode || strictPlan.code || (strictPlan.routeDecision && strictPlan.routeDecision.reasonCode));
  collector.check(
    'non-l1-strict-plan-reject',
    Boolean(strictPlan && strictPlan.ok === false && strictPlan.coherent === false && typeof sReason === 'string' && sReason.length > 0 && expected.includes(sReason) && (!Array.isArray(strictPlan.advances) || strictPlan.advances.length === 0)),
    `strictPlan ok=${String(strictPlan && strictPlan.ok)} coherent=${String(strictPlan && strictPlan.coherent)} reasonCode=${JSON.stringify(sReason)} advances=${strictPlan && Array.isArray(strictPlan.advances) ? strictPlan.advances.length : 'n/a'}`,
  );
}

function checkLigaSemantics(collector, ctx, caseSpec) {
  const { pen, measure, bundle, cps } = ctx;
  const expected = caseSpec.expectedReasonCodes || ['gsub-ligature-sequence'];
  const route = ctx.route;
  const routeReason = routeReasonOf(route);
  collector.check(
    'route-non-l1-reason',
    Boolean(route && route.route !== 'l1-direct' && typeof routeReason === 'string' && routeReason.length > 0 && expected.includes(routeReason) && route.needsAdvancedShaping === true && route.tier === 2),
    `route=${String(route && route.route)} reasonCode=${JSON.stringify(routeReason)} expected=${JSON.stringify(expected)}`,
  );

  const plan = ctx.plan;
  const planReason = plan && (plan.reasonCode || (plan.routeDecision && plan.routeDecision.reasonCode));
  collector.check(
    'plan-non-l1-explicit',
    Boolean(plan && plan.route !== 'l1-direct' && plan.coherent === false && typeof planReason === 'string' && planReason.length > 0 && expected.includes(planReason) && typeof plan.coherenceReason === 'string' && plan.coherenceReason.startsWith('route-not-l1:')),
    `plan route=${String(plan && plan.route)} coherent=${String(plan && plan.coherent)} reasonCode=${JSON.stringify(planReason)} coherenceReason=${JSON.stringify(plan && plan.coherenceReason)}`,
  );
  const strictPlan = ctx.strictPlan;
  const sReason = strictPlan && (strictPlan.reasonCode || strictPlan.code || (strictPlan.routeDecision && strictPlan.routeDecision.reasonCode));
  collector.check(
    'non-l1-strict-plan-reject',
    Boolean(strictPlan && strictPlan.ok === false && strictPlan.coherent === false && typeof sReason === 'string' && sReason.length > 0 && expected.includes(sReason) && (!Array.isArray(strictPlan.advances) || strictPlan.advances.length === 0)),
    `strictPlan ok=${String(strictPlan && strictPlan.ok)} coherent=${String(strictPlan && strictPlan.coherent)} reasonCode=${JSON.stringify(sReason)} advances=${strictPlan && Array.isArray(strictPlan.advances) ? strictPlan.advances.length : 'n/a'}`,
  );

  const advances = toSeries(bundle && bundle.advances) || [];
  const noSub = Boolean(
    cps.length > 1
    && pen && pen.count === cps.length
    && measure && measure.pen && measure.pen.count === cps.length
    && advances.length === cps.length
    && routeReason === 'gsub-ligature-sequence',
  );
  collector.check(
    'liga-established-semantics',
    noSub,
    noSub
      ? `GSUB liga not applied by L1: cps=${cps.length} pen.count=${pen.count} advances.length=${advances.length}; route gate reasonCode=${routeReason}`
      : `unexpected ligature substitution or count: cps=${cps.length} pen.count=${String(pen && pen.count)} measure.count=${String(measure && measure.pen && measure.pen.count)} advances.length=${advances.length} routeReason=${JSON.stringify(routeReason)}`,
  );
}

function checkNoCrossFaceFallback(collector, adapter, spec, ctx) {
  const { bundle, plan, cps } = ctx;
  const issues = [];
  let detail = '';
  if (bundle && bundle.ok === false) {
    const rc = bundle.reasonCode || bundle.reason || '';
    if (!rc) issues.push('bundle rejected without reasonCode');
    detail = `bundle rejected with explicit reasonCode=${JSON.stringify(rc)}`;
  } else if (bundle && bundle.ok === true) {
    const advances = toSeries(bundle.advances) || [];
    const base = advances.length > 0 ? advances[0] : NaN;
    const direct = cps.length > 0 ? adapter.getAdvance(cps[0], spec) : NaN;
    if (!Number.isFinite(base) || !Number.isFinite(direct)) {
      issues.push(`advance/base non-finite (advance=${String(base)}, getAdvance=${String(direct)})`);
    } else if (Math.abs(base - direct) >= TOLERANCE_PX) {
      issues.push(`bundle advance ${base} != single-face getAdvance ${direct}`);
    }
    const fallbacks = Array.isArray(bundle.missingGlyphFallbacks) ? bundle.missingGlyphFallbacks : [];
    if (bundle.usedFontShaperFallback !== (fallbacks.length > 0)) {
      issues.push(`usedFontShaperFallback=${String(bundle.usedFontShaperFallback)} inconsistent with missingGlyphFallbacks=${fallbacks.length}`);
    }
    if (fallbacks.length > 0 && !fallbacks.every((f) => f && f.source === 'font-shaper-authority-fallback')) {
      issues.push(`unexpected missingGlyphFallbacks sources: ${JSON.stringify(fallbacks.map((f) => f && f.source))}`);
    }
    const aid = adapter.authorityId;
    if (!aid || !bundle.authorityId || bundle.authorityId.fontHash !== aid.fontHash) {
      issues.push('bundle authorityId.fontHash differs from single bound face');
    }
    if (plan && plan.fontHash !== undefined && plan.fontHash !== adapter.fontHash) {
      issues.push('plan fontHash differs from single bound face');
    }
    detail = `single-face glyph0/fallback advance=${base} getAdvance=${direct} fallbackCount=${fallbacks.length}`;
  } else {
    issues.push('bundle missing');
  }
  collector.check('no-cross-face-fallback', issues.length === 0, issues.length === 0 ? detail : issues.join('; '));
}

export function verifyCase(adapter, caseSpec) {
  if (!adapter) throw new TypeError('verifyCase requires an adapter');
  if (!caseSpec || typeof caseSpec.id !== 'string' || caseSpec.id.length === 0) {
    throw new TypeError('verifyCase requires a caseSpec with a non-empty id');
  }
  const collector = makeCollector();
  const spec = caseSpec.fontSpec || {};
  const text = caseSpec.text == null ? '' : String(caseSpec.text);
  const cps = Array.from(text).map((ch) => ch.codePointAt(0));
  const kind = caseSpec.kind || 'l1';
  const expectedReasonCodes = caseSpec.expectedReasonCodes ? [...caseSpec.expectedReasonCodes] : [];

  const result = {
    id: caseSpec.id,
    font: caseSpec.font || adapter.id,
    kind,
    coverage: [...(caseSpec.coverage || [])],
    text,
    route: null,
    reasonCode: null,
    status: 'failed',
    checks: collector.checks,
    failures: collector.failures,
    metrics: {
      count: cps.length,
      width: null,
      maxPenDeltaPx: null,
      maxAdvanceDeltaPx: null,
      maxWidthDeltaPx: null,
    },
    advances: [],
  };

  let route;
  let pen;
  let rawPen;
  let measure;
  let rawMeasure;
  let bundle;
  let plan;
  let strictPlan;
  try {
    route = adapter.routeFor(text, spec);
    pen = adapter.penRun(text, spec);
    rawPen = adapter.rawPenRun(text, spec);
    measure = adapter.measureSlotText(text, spec);
    rawMeasure = adapter.rawMeasureSlotText(text, spec);
    bundle = adapter.buildTextBundle(text, spec);
    plan = adapter.buildPenInstancePlan(text, spec, {});
    strictPlan = adapter.buildPenInstancePlan(text, spec, { strictRoute: true });
  } catch (error) {
    collector.check('no-exceptions', false, `adapter threw: ${error && error.message ? error.message : String(error)}`);
    return result;
  }

  const routeReason = routeReasonOf(route);
  result.route = {
    route: route ? route.route : null,
    reasonCode: routeReason,
    tier: route ? route.tier : null,
    needsAdvancedShaping: route ? route.needsAdvancedShaping : null,
  };
  result.reasonCode = routeReason || expectedReasonCodes[0] || null;
  result.advances = toSeries(bundle && bundle.advances) || [];
  result.metrics.width = pen && typeof pen.width === 'number' && Number.isFinite(pen.width) ? pen.width : null;

  const ctx = { adapter, spec, route, pen, rawPen, measure, rawMeasure, bundle, plan, strictPlan, cps };

  if (kind === 'non-l1') {
    checkNonL1(collector, ctx, caseSpec);
  } else if (kind === 'liga-semantics') {
    checkLigaSemantics(collector, ctx, caseSpec);
    const consistency = checkConsistency(collector, adapter, spec, ctx);
    checkIdentity(collector, adapter, ctx);
    result.advances = consistency.advances;
    result.metrics.maxPenDeltaPx = consistency.maxPenDeltaPx;
    result.metrics.maxAdvanceDeltaPx = consistency.maxAdvanceDeltaPx;
    result.metrics.maxWidthDeltaPx = consistency.maxWidthDeltaPx;
  } else {
    checkL1State(collector, ctx);
    checkPlanDeltas(collector, plan);
    const consistency = checkConsistency(collector, adapter, spec, ctx);
    checkIdentity(collector, adapter, ctx);
    result.advances = consistency.advances;
    result.metrics.maxPenDeltaPx = consistency.maxPenDeltaPx;
    result.metrics.maxAdvanceDeltaPx = consistency.maxAdvanceDeltaPx;
    result.metrics.maxWidthDeltaPx = consistency.maxWidthDeltaPx;
    if (kind === 'no-cross-face-fallback') {
      checkNoCrossFaceFallback(collector, adapter, spec, ctx);
    }
    if (cps.length === 0) {
      const inline0 = bundle && Array.isArray(bundle.inline) ? bundle.inline[0] : null;
      const shapeOk = Boolean(
        pen && pen.count === 0
        && measure && measure.width === 0 && measure.lineCount === 0
        && bundle && bundle.ok === true && Array.isArray(bundle.advances) && bundle.advances.length === 0
        && bundle.width === 0 && bundle.textMetrics && bundle.textMetrics.width === 0
        && inline0 && inline0.width === 0
        && plan && plan.count === 0 && plan.width === 0,
      );
      collector.check('empty-string-shape', shapeOk, `pen.count=${String(pen && pen.count)} measure.width=${String(measure && measure.width)} measure.lineCount=${String(measure && measure.lineCount)} bundle.width=${String(bundle && bundle.width)} plan.count=${String(plan && plan.count)}`);
    }
  }

  result.status = collector.failures.length === 0 ? 'passed' : 'failed';
  return result;
}

export function runSelfCheck(baseAdapter, options = {}) {
  const verifyImpl = typeof options.verifyCaseImpl === 'function' ? options.verifyCaseImpl : verifyCase;
  const casesById = new Map(buildFixtureCases().map((c) => [c.id, c]));
  const definitions = [
    { id: 'neg-pen-x-drift', caseId: 'latin-sentence', fault: 'pen-x-drift', expectedCheck: 'positions-same-source' },
    { id: 'neg-measure-width-drift', caseId: 'latin-sentence', fault: 'measure-width-drift', expectedCheck: 'meter-width-consistency' },
    { id: 'neg-text-bundle-width-drift', caseId: 'latin-sentence', fault: 'text-bundle-width-drift', expectedCheck: 'meter-width-consistency' },
    { id: 'neg-silent-non-l1-pen', caseId: 'combining-acute', fault: 'silent-non-l1-pen', expectedCheck: 'pen-non-l1-explicit' },
    { id: 'neg-missing-non-l1-reason', caseId: 'combining-acute', fault: 'missing-non-l1-reason', expectedCheck: 'route-non-l1-reason' },
  ];
  const negatives = definitions.map((def) => {
    const caseSpec = casesById.get(def.caseId);
    if (!caseSpec) throw new Error(`self-check case missing: ${def.caseId}`);
    const faulty = createFaultAdapter(baseAdapter, def.fault);
    let outcome;
    try {
      outcome = verifyImpl(faulty, caseSpec);
    } catch (error) {
      outcome = { status: 'failed', failures: [{ check: 'exception', message: String(error && error.message ? error.message : error) }] };
    }
    const actualFailures = (outcome && Array.isArray(outcome.failures) ? outcome.failures : []).map((f) => f.check);
    const detected = Boolean(outcome && outcome.status === 'failed' && actualFailures.includes(def.expectedCheck));
    return {
      id: def.id,
      caseId: def.caseId,
      fault: def.fault,
      expectedCheck: def.expectedCheck,
      status: outcome ? outcome.status : 'missing',
      actualFailures,
      detected,
      pass: detected,
    };
  });
  const detectedCount = negatives.filter((n) => n.detected).length;
  return {
    enabled: true,
    total: negatives.length,
    detected: detectedCount,
    passed: negatives.every((n) => n.pass),
    negatives,
  };
}

export function summarizeResults(results, selfCheck = null) {
  const coverage = {};
  for (const tag of COVERAGE_TAGS) coverage[tag] = { total: 0, passed: 0, failed: 0, skipped: 0 };
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results || []) {
    if (r.status === 'passed') passed += 1;
    else if (r.status === 'skipped') skipped += 1;
    else failed += 1;
    for (const tag of r.coverage || []) {
      if (!coverage[tag]) coverage[tag] = { total: 0, passed: 0, failed: 0, skipped: 0 };
      coverage[tag].total += 1;
      if (r.status === 'passed') coverage[tag].passed += 1;
      else if (r.status === 'skipped') coverage[tag].skipped += 1;
      else coverage[tag].failed += 1;
    }
  }
  const requiredCoverageComplete = REQUIRED_COVERAGE.every((tag) => coverage[tag] && coverage[tag].total > 0 && coverage[tag].failed === 0);
  const maxOf = (key) => {
    let m = 0;
    for (const r of results || []) {
      const v = r.metrics ? r.metrics[key] : null;
      if (typeof v === 'number' && Number.isFinite(v) && v > m) m = v;
    }
    return m;
  };
  const selfCheckPassed = !selfCheck || selfCheck.enabled === false || selfCheck.passed !== false;
  const pass = failed === 0 && skipped === 0 && requiredCoverageComplete && selfCheckPassed;
  return {
    total: passed + failed + skipped,
    passed,
    failed,
    skipped,
    coverage,
    requiredCoverageComplete,
    maxPenDeltaPx: maxOf('maxPenDeltaPx'),
    maxAdvanceDeltaPx: maxOf('maxAdvanceDeltaPx'),
    maxWidthDeltaPx: maxOf('maxWidthDeltaPx'),
    selfCheckPassed,
    pass,
  };
}
