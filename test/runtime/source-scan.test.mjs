import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as templates from '../../src/runtime/templates.mjs';
import * as instances from '../../src/runtime/instances.mjs';
import * as dirty from '../../src/runtime/dirty.mjs';
import * as geometry from '../../src/runtime/geometry.mjs';
import * as slotsUpdate from '../../src/runtime/slots-update.mjs';
import * as fallback from '../../src/runtime/fallback.mjs';
import * as metrics from '../../src/runtime/metrics.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'runtime');

function listMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listMjsFiles(full));
    } else if (entry.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('src/runtime sources are portable pure JS: no builtin imports, no dynamic code, no text codec globals', () => {
  const files = listMjsFiles(RUNTIME_DIR);
  const expected = [
    'templates.mjs',
    'instances.mjs',
    'dirty.mjs',
    'geometry.mjs',
    'slots-update.mjs',
    'fallback.mjs',
    'metrics.mjs',
  ];
  const baseNames = files.map((file) => path.basename(file));
  for (const name of expected) {
    assert.ok(baseNames.includes(name), `${name} exists under src/runtime`);
  }

  const forbidden = [
    { label: 'node: builtin import', regex: /(?:from|import)\s*['"]node:/ },
    { label: 'CommonJS require', regex: /\brequire\s*\(/ },
    { label: 'direct eval call', regex: /(?:^|[^\w$])eval\s*\(/m },
    { label: 'Function constructor', regex: /new\s+Function\b/ },
    { label: 'TextEncoder reference', regex: /TextEncoder/ },
    { label: 'TextDecoder reference', regex: /TextDecoder/ },
  ];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const rel = path.relative(RUNTIME_DIR, file).replace(/\\/g, '/');
    for (const rule of forbidden) {
      assert.equal(rule.regex.test(source), false, `${rel} must not contain ${rule.label}`);
    }
    const specs = [...source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
    for (const spec of specs) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${rel} imports only relative modules, got '${spec}'`);
      assert.equal(spec.startsWith('node:'), false, `${rel} must not import node builtins`);
      if (spec.startsWith('../ir/')) {
        assert.equal(spec, '../ir/slots.mjs', `${rel} may only import the shared IR slots module`);
      }
    }
  }
});

test('runtime module public exports are present and usable without DOM or Node globals', () => {
  assert.equal(typeof templates.normalizeTemplateDescriptor, 'function');
  assert.equal(typeof templates.createTemplateRegistry, 'function');
  assert.equal(typeof templates.validateFieldValue, 'function');
  assert.equal(typeof instances.InstanceStore, 'function');
  assert.equal(typeof instances.mountInstance, 'function');
  assert.equal(typeof instances.unmountInstance, 'function');
  assert.equal(typeof instances.getInstanceView, 'function');
  assert.equal(typeof dirty.DirtyTracker, 'function');
  assert.equal(typeof dirty.createDirtyTracker, 'function');
  assert.equal(dirty.DIRTY_LAYOUT, 1);
  assert.equal(dirty.DIRTY_GEOM, 2);
  assert.equal(dirty.DIRTY_FIELD, 4);
  assert.equal(typeof geometry.canUseG0, 'function');
  assert.equal(typeof geometry.absoluteRect, 'function');
  assert.equal(typeof geometry.relativeRect, 'function');
  assert.equal(typeof geometry.setOffset, 'function');
  assert.equal(typeof geometry.hitTest, 'function');
  assert.equal(typeof geometry.resolveG0Route, 'function');
  assert.equal(typeof slotsUpdate.createRuntime, 'function');
  assert.equal(typeof slotsUpdate.updateTextSlot, 'function');
  assert.equal(typeof slotsUpdate.updateProgressSlot, 'function');
  assert.equal(typeof slotsUpdate.updateStateSlot, 'function');
  assert.equal(typeof slotsUpdate.updateVisibilitySlot, 'function');
  assert.equal(typeof slotsUpdate.updateGeometryOffset, 'function');
  assert.equal(typeof slotsUpdate.fallbackToL3, 'function');
  assert.equal(typeof fallback.TierController, 'function');
  assert.equal(typeof metrics.createMetrics, 'function');
  assert.equal(typeof metrics.FALLBACK_REASON_CODES.CIRCUIT_OPEN, 'number');
});
