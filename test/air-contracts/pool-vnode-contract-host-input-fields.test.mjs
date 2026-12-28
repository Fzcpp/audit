import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HOST_INPUT_EVENT_OPTIONAL_FIELDS,
  HOST_INPUT_EVENT_REQUIRED_FIELDS,
} from '../../src/air-contracts/vnode-contract.mjs';

const SRC = new URL('../../src/air-contracts/vnode-contract.mjs', import.meta.url);

test('host-input field lists are frozen, disjoint, duplicate-free and mutation-proof', () => {
  assert.equal(Object.isFrozen(HOST_INPUT_EVENT_REQUIRED_FIELDS), true);
  assert.equal(Object.isFrozen(HOST_INPUT_EVENT_OPTIONAL_FIELDS), true);
  assert.equal(new Set(HOST_INPUT_EVENT_REQUIRED_FIELDS).size, HOST_INPUT_EVENT_REQUIRED_FIELDS.length);
  assert.equal(new Set(HOST_INPUT_EVENT_OPTIONAL_FIELDS).size, HOST_INPUT_EVENT_OPTIONAL_FIELDS.length);
  assert.deepEqual(
    HOST_INPUT_EVENT_REQUIRED_FIELDS.filter((f) => HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes(f)),
    [],
  );
  // Frozen arrays reject writes instead of silently growing a shared registry.
  assert.throws(() => { HOST_INPUT_EVENT_REQUIRED_FIELDS.push('bogus'); }, TypeError);
  assert.throws(() => { HOST_INPUT_EVENT_OPTIONAL_FIELDS[0] = 'bogus'; }, TypeError);
  assert.equal(HOST_INPUT_EVENT_REQUIRED_FIELDS.includes('bogus'), false);
  assert.equal(HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes('bogus'), false);
  for (const field of [...HOST_INPUT_EVENT_REQUIRED_FIELDS, ...HOST_INPUT_EVENT_OPTIONAL_FIELDS]) {
    assert.equal(typeof field, 'string');
    assert.notEqual(field, '');
  }
});

test('HOST_INPUT_EVENT_OPTIONAL_FIELDS declares deltaX for wheel events, matching input-transform output', () => {
  // src/air-platform/input-transform.mjs emits `out.deltaX` alongside
  // `deltaY` for wheel events; the contract list must declare it so the
  // JSDoc typedef <-> field-list invariant covers every emitted field.
  assert.ok(HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes('deltaX'));
  assert.ok(HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes('deltaY'));
  assert.equal(HOST_INPUT_EVENT_REQUIRED_FIELDS.includes('deltaX'), false);
  assert.equal(HOST_INPUT_EVENT_REQUIRED_FIELDS.includes('deltaY'), false);
});

test('HostInputEvent JSDoc lists exactly the exported required and optional fields', () => {
  const src = readFileSync(SRC, 'utf8').replace(/\r\n?/g, '\n');
  const block = src.match(/@typedef \{Object\} HostInputEvent([\s\S]*?)\*\//)[1];
  const props = [...block.matchAll(/@property \{[^}]+\} (\[?\w+\]?)/g)].map((m) => m[1].replace(/[[\]]/g, ''));
  assert.deepEqual(
    [...props].sort(),
    [...HOST_INPUT_EVENT_REQUIRED_FIELDS, ...HOST_INPUT_EVENT_OPTIONAL_FIELDS].sort(),
  );
  for (const f of HOST_INPUT_EVENT_REQUIRED_FIELDS) {
    assert.match(block, new RegExp(`@property \\{[^}]+\\} ${f}\\b`), `${f} must be non-optional`);
  }
  for (const f of HOST_INPUT_EVENT_OPTIONAL_FIELDS) {
    assert.match(block, new RegExp(`@property \\{[^}]+\\} \\[${f}\\]`), `${f} must be optional ([field])`);
  }
});

test('required host-input fields keep their frozen order and membership', () => {
  assert.deepEqual(
    [...HOST_INPUT_EVENT_REQUIRED_FIELDS],
    ['type', 'x', 'y', 'button', 'buttons', 'timeStamp'],
  );
});
