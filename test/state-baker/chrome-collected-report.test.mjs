import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applySlotOps } from '../../src/ir/slots.mjs';
import { openTemplatePackage, materializeStateOps } from '../../src/ir-loader/index.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import {
  decodeOpsPoolView,
  readDirRows,
  createM14StatePatchRunner,
  applyStatePatch16B,
  decodeBlockToFieldValues,
  readChildColorFromBlock,
  parseCssColor,
  parseCssMatrix,
  computeAboutOrigin2D,
  parseLengthPx,
  normalizeFieldValueForCompare,
  valuesClose,
  FIELD_DESCRIPTORS,
  normalizeInstanceBlock,
  blocksByteIdentical,
} from '../../tools/state-baker/state-patch-core.mjs';
import { bakeOneFixture, compareDecodedAgainstChrome } from '../../tools/state-baker/run-bake.mjs';
import { buildFixtureSpecs } from '../../tools/state-baker/fixtures.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'state-patches');

test('Chrome-collected report artifacts verify 100% field mapping against real getComputedStyle values offline', (t) => {
  const jsonPath = path.join(REPORT_DIR, 'state-patches-results.json');
  const computedPath = path.join(REPORT_DIR, 'state-patches-chrome-computed.json');
  if (!fs.existsSync(jsonPath) || !fs.existsSync(computedPath)) {
    t.skip('state-patches reports not generated yet');
    return;
  }
  const results = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/\r\n?/g, '\n'));
  const computedDoc = JSON.parse(fs.readFileSync(computedPath, 'utf8').replace(/\r\n?/g, '\n'));

  assert.equal(results.schema, 'audit.state-patches-results/v1');
  assert.equal(results.totals.overallChromeReversePassRate, 1);
  assert.ok(results.totals.fixtureCount >= 2, 'covers clash-royale and boxhead');
  assert.ok(results.totals.totalCombinations >= 12);
  assert.ok(results.totals.totalRandomSequences >= results.totals.fixtureCount * 5000);
  assert.ok(results.environment.chromiumVersion, 'records real Chromium version');
  assert.equal(results.environment.windowsLocalBrowserLaunched, false);

  const specs = buildFixtureSpecs();
  const descMap = new Map(FIELD_DESCRIPTORS.map((d) => [d.key, d]));

  for (const fx of results.fixtures) {
    assert.equal(fx.chromeComputedReverseCheck.passRate, 1);
    assert.equal(fx.idempotency.mismatches, 0);
    assert.equal(fx.hotPathVsM14Oracle.blocksByteIdentical, true);
    assert.equal(fx.hotPathVsM14Oracle.dirtyCoverageIdentical, true);
    assert.ok(fx.hotPathVsM14Oracle.comparedPairs >= 1000 * fx.combinationCount);

    const collected = computedDoc.fixtures.find((f) => f.id === fx.id);
    assert.ok(collected, `chrome computed captured for ${fx.id}`);

    const raw = fs.readFileSync(path.join(REPORT_DIR, 'air1', `${fx.id}.air1.bin`));
    const bytes = new Uint8Array(raw.length);
    bytes.set(raw);
    assert.equal(bytes.byteLength, fx.air1.byteLength);

    const tpl = openTemplatePackage(bytes);
    const container = openContainer(bytes);
    const { bytes: opsBytes, u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
    const { dirU32 } = readDirRows(container);
    const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);
    const baseBlock = normalizeInstanceBlock(tpl.defaultBytes);

    for (let i = 0; i < tpl.states.length; i += 1) {
      const ts = tpl.states[i];
      assert.equal(ts.dirtyClassMask, fx.air1.m27DecodedDirtyMasks[i]);
      const bLoader = normalizeInstanceBlock(baseBlock);
      applySlotOps({ f32: bLoader.f32, u32: bLoader.u32, u16: bLoader.u16, u8: bLoader.u8 }, materializeStateOps(ts), []);
      const bHot = normalizeInstanceBlock(baseBlock);
      applyStatePatch16B({ f32: bHot.f32, u32: bHot.u32, i32: new Int32Array(bHot.u32.buffer), u16: bHot.u16, u8: bHot.u8 }, entryU32, entryF32, dirU32, i, []);
      assert.ok(blocksByteIdentical(bLoader, bHot));

      const dec = decodeBlockToFieldValues(bHot);
      const chromeState = collected.states[i];
      const originParts = String(chromeState.computed['transform-origin']).split(/\s+/).map(parseLengthPx);

      for (const k of fx.mutableFieldNames) {
        const desc = descMap.get(k);
        const prop = desc.css[0];
        const rawVal = chromeState.computed[prop] !== undefined ? chromeState.computed[prop] : collected.baseComputed[prop];
        if (k === 'transform') {
          const exp = computeAboutOrigin2D(parseCssMatrix(rawVal), originParts[0], originParts[1]).map(Math.fround);
          assert.ok(valuesClose(dec.transform.map(Math.fround), exp, 1e-4), `${fx.id}/${chromeState.stateKey}/transform`);
        } else {
          const exp = normalizeFieldValueForCompare(desc, rawVal);
          assert.ok(valuesClose(dec[k], exp, 1e-4), `${fx.id}/${chromeState.stateKey}/${k}: ${JSON.stringify(dec[k])} vs ${JSON.stringify(exp)}`);
        }
      }

      for (const ct of fx.mutableChildTargets) {
        const selector = ct.selector;
        const chromeChild = chromeState.childExtras && Object.values(chromeState.childExtras)[0];
        if (chromeChild) {
          const exp = parseCssColor(chromeChild.sampled.color);
          assert.ok(valuesClose(readChildColorFromBlock(bHot, ct.childIndex), exp, 1e-4), `${fx.id} child ${selector} color`);
        }
      }
    }

    // Re-run full baker offline against committed Chrome capture to assert identical pass/fail and determinism.
    const spec = specs.find((s) => s.id === fx.id);
    const rebaked = bakeOneFixture(spec, collected, { randomSequences: 100, oracleBlocks: 5 });
    assert.equal(rebaked.summary.chromeComputedReverseCheck.passRate, 1);
    assert.deepEqual(rebaked.summary.mutableFieldNames, fx.mutableFieldNames);
    assert.deepEqual(rebaked.summary.dirtyClassSummary, fx.dirtyClassSummary);

    assert.ok(fx.skippedProperties.length > 0, 'explicitly records unsupported/keyword properties with reasons');
    for (const s of fx.skippedProperties) {
      assert.ok(s.property && typeof s.reason === 'string' && s.reason.length > 10);
      assert.ok(!fx.mutableFieldNames.includes(s.property));
    }
  }

  assert.ok(results.skippedPropertiesSummary.some((s) => s.property === 'box-shadow'));
  assert.ok(results.skippedPropertiesSummary.some((s) => s.property === 'background-image'));
  assert.ok(results.skippedPropertiesSummary.some((s) => s.property === 'filter'));
  assert.ok(compareDecodedAgainstChrome && normalizeInstanceBlock);
});
