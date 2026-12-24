import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as skeleton from '../../src/reconcile/skeleton.mjs';
import * as reconcile from '../../src/reconcile/reconcile.mjs';
import * as snapshot from '../../src/reconcile/snapshot.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const SRC_DIR = path.join(AUDIT_DIR, 'src', 'reconcile');

test('src/reconcile contains exactly the three pure JS modules with no host/runtime imports', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['reconcile.mjs', 'skeleton.mjs', 'snapshot.mjs']);
  for (const file of files) {
    const source = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(/\bfrom\s+['"](?:node:|fs|path|crypto|util|url|buffer)/.test(source), false, `${file} imports a builtin module`);
    assert.equal(/\bimport\s*\(\s*['"](?:node:|fs|path|crypto|util|url|buffer)/.test(source), false, `${file} dynamically imports a builtin`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${file} must not use require()`);
    assert.equal(source.includes('eval('), false, `${file} must not contain eval(`);
    assert.equal(source.includes('new Function'), false, `${file} must not contain new Function`);
    assert.equal(source.includes('TextEncoder'), false, `${file} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} must not reference TextDecoder`);
    assert.equal(source.includes('Buffer'), false, `${file} must not reference Buffer`);
    assert.equal(/\bprocess\./.test(source), false, `${file} must not reference process`);
    assert.equal(/tools\/|typora|\.\.\/ir/.test(source), false, `${file} must not depend on tools/typora/ir`);

    const importRe = /\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(source)) !== null) {
      assert.ok(m[1].startsWith('./'), `${file} has non-relative import ${m[1]}`);
      assert.ok(m[1] === './skeleton.mjs', `${file} imports unexpected local module ${m[1]}`);
    }
  }
});

test('src/reconcile public API is present and pure functions are callable without browser globals', () => {
  for (const name of [
    'VOID_TAGS', 'RAW_TEXT_TAGS', 'sha256Hex', 'decodeHtmlEntities', 'splitCssDeclarations',
    'parseInlineStyle', 'tokenizeHtml', 'parseHtml', 'parseTemplate', 'shapeKeysOfPlan',
    'renderPartsToString', 'renderClassList', 'renderStyle', 'renderAttrMap', 'renderTextPlan',
    'resolveSlotData', 'styleObjectFromDeclarations',
  ]) {
    assert.notEqual(skeleton[name], undefined, `skeleton.${name} missing`);
  }
  for (const name of ['planReconcile', 'coalesceWrites', 'zeroCounters']) {
    assert.equal(typeof reconcile[name], 'function', `reconcile.${name} missing`);
  }
  for (const name of [
    'collectNodeRefs', 'collectElementRefs', 'indexNodesById', 'findNodeById',
    'treeStats', 'countNodes', 'treeDepth', 'treeFingerprint',
  ]) {
    assert.equal(typeof snapshot[name], 'function', `snapshot.${name} missing`);
  }
  assert.equal(typeof skeleton.parseTemplate, 'function');
});

test('template parsing never evaluates scripts and reconcile defaults to fullReplace for ineligible templates', () => {
  const tpl = skeleton.parseTemplate('<div><script>globalThis.__reconcileEvalHit = 1;</script></div>');
  assert.equal(tpl.fastEligible, false);
  const res = reconcile.planReconcile(null, tpl, {});
  assert.equal(res.fullReplace, true);
  assert.equal(res.reason, 'ineligible-template:script-tag');
  assert.equal(globalThis.__reconcileEvalHit, undefined);
});
