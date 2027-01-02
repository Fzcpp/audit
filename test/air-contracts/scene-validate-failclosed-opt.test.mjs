import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import * as sceneValidate from '../../src/air-contracts/scene-validate.mjs';

const {
  RenderContractError,
  collectSceneContractErrors,
  validateSceneStrict,
} = sceneValidate;

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_PATH = path.join(ROOT, 'src/air-contracts/scene-validate.mjs');

function validItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BOX,
    nodeId: 1,
    rect: [0, 0, 10, 10],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 0, 0, 1],
    opacity: 1,
    ...overrides,
  };
}

function withGetter(obj, key, fn) {
  const out = { ...obj };
  Object.defineProperty(out, key, { enumerable: true, configurable: true, get: fn });
  return out;
}

function assertTypedFailClosed(fn, expectedCauseCheck) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown !== null, 'expected internal crash to throw (never return a fallback validation result)');
  assert.equal(thrown.name, 'SceneValidationInternalError');
  assert.equal(thrown.code, 'SCENE_VALIDATION_INTERNAL_ERROR');
  assert.ok(!(thrown instanceof RenderContractError));
  assert.ok(thrown.cause !== undefined && thrown.cause !== null, 'cause must be preserved');
  if (expectedCauseCheck) expectedCauseCheck(thrown.cause);
}

function assertNoSwallowSource(source) {
  assert.equal(source.includes('\r'), false, 'pure LF line endings required');
  assert.equal(/from\s+['"]node:/.test(source), false, 'no node: imports in src');
  assert.equal(/\bsafe(Get|IsArray|IsSet|IsTypedView)\b/.test(source), false, 'no safe* swallow helpers');
  assert.equal(source.includes('target could not be validated (hostile input)'), false, 'no fake generic swallow error');
  assert.equal(source.includes('falling back to the default RENDER_KIND whitelist'), false, 'no fallback whitelist on iterator crash');
  assert.equal(/\bcatch\s*\{/.test(source), false, 'no bare catch swallow');
  const catches = source.match(/\bcatch\s*\(err\)\s*\{\s*throw\s+/g) || [];
  const catchKeywords = source.match(/\bcatch\s*\(/g) || [];
  const tries = source.match(/\btry\s*\{/g) || [];
  assert.equal(catches.length, catchKeywords.length, 'every catch must immediately rethrow a typed error');
  assert.equal(catchKeywords.length, tries.length, 'no try without typed rethrow catch');
}

test('BASE_SHA pin, public API length stability, and ADR-037 source guards', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(sceneValidate).sort(), [
    'RenderContractError',
    'collectSceneContractErrors',
    'validateSceneStrict',
  ]);
  assert.equal(RenderContractError.length, 2);
  assert.equal(collectSceneContractErrors.length, 1);
  assert.equal(validateSceneStrict.length, 1);

  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assertNoSwallowSource(src);
  const anchor = 'export function validateSceneStrict(target, options = {}) {';
  const mutated = src.replace(anchor, `${anchor}\n  try { return { ok: true }; } catch { return { ok: true }; }`);
  assert.notEqual(mutated, src);
  assert.throws(() => assertNoSwallowSource(mutated));
  const mutatedSafeGet = `${src}\nfunction safeGet(o, k) { try { return o[k]; } catch { return undefined; } }\n`;
  assert.throws(() => assertNoSwallowSource(mutatedSafeGet));
});

test('structured contract result contract stays unchanged for normal pass/fail and throwOnError:false', () => {
  assert.deepEqual(validateSceneStrict([validItem()]), {
    ok: true,
    itemCount: 1,
    checkedKinds: [RENDER_KIND.BOX],
  });
  assert.deepEqual(collectSceneContractErrors([validItem()]), { ok: true, errors: [], itemCount: 1 });
  const soft = validateSceneStrict([validItem({ opacity: 99 })], { throwOnError: false });
  assert.equal(soft.ok, false);
  assert.equal(soft.errors[0].field, 'opacity');
  const nonEx = collectSceneContractErrors([validItem()], { allowedKinds: 'bad-shape' });
  assert.equal(nonEx.ok, false);
  assert.ok(nonEx.errors.some((e) => e.field === 'options.allowedKinds'));
});

test('mutation negative: throwing item/rect/options getters propagate typed error with cause and never invoke fallback path', () => {
  for (const key of ['kind', 'rect', 'matrix', 'color', 'opacity', 'resolvedClipPath']) {
    let causeReads = 0;
    const bombCause = new Error(`getter-boom-${key}`);
    const item = withGetter(validItem(), key, () => {
      causeReads += 1;
      throw bombCause;
    });
    for (const run of [
      () => collectSceneContractErrors([item]),
      () => validateSceneStrict([item]),
      () => validateSceneStrict([item], { throwOnError: false }),
    ]) {
      causeReads = 0;
      assertTypedFailClosed(run, (cause) => {
        assert.equal(cause, bombCause);
        assert.equal(cause.message, `getter-boom-${key}`);
      });
      assert.equal(causeReads, 1, `getter ${key} read exactly once; zero retry/fallback reads`);
    }
  }

  for (const optKey of ['allowedKinds', 'maxErrors', 'maxPolygonPoints', 'minDeterminant', 'throwOnError']) {
    const optCause = new Error(`opt-boom-${optKey}`);
    const opts = withGetter({ throwOnError: false }, optKey, () => { throw optCause; });
    assertTypedFailClosed(() => validateSceneStrict([validItem()], opts), (cause) => assert.equal(cause, optCause));
  }
});

test('mutation negative: revoked proxies, hostile proxy traps and nested clip/point getters fail closed', () => {
  const { proxy: revokedTarget, revoke: revokeTarget } = Proxy.revocable({}, {});
  revokeTarget();
  assertTypedFailClosed(() => collectSceneContractErrors([revokedTarget]));

  const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable({}, {});
  revokeOptions();
  assertTypedFailClosed(() => validateSceneStrict([validItem()], revokedOptions));
  assertTypedFailClosed(() => validateSceneStrict([validItem()], { allowedKinds: revokedOptions }));

  const trapCause = new Error('trap-get-boom');
  const trapProxy = new Proxy(validItem(), {
    get(target, prop, receiver) {
      if (prop === 'rect') throw trapCause;
      return Reflect.get(target, prop, receiver);
    },
  });
  assertTypedFailClosed(() => validateSceneStrict([trapProxy]), (cause) => assert.equal(cause, trapCause));

  const pointCause = new Error('clip-point-boom');
  const badPoint = withGetter({ x: 1 }, 'y', () => { throw pointCause; });
  const clipItem = validItem({ resolvedClipPath: { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, badPoint] } });
  assertTypedFailClosed(() => collectSceneContractErrors([clipItem]), (cause) => assert.equal(cause, pointCause));
});
