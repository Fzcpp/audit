import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INITIAL_TREE,
  INITIAL_TREE_JSON,
  MAX_MODEL_NODES,
  STYLE_KEYS,
  STYLE_PROPS,
  createRng,
  generateSequence,
} from '../../tools/air-dom-stress-fuzz/sequence-gen.mjs';

/** Pure-JS tree simulator that applies generated steps and enforces DOM invariants. */
function simulate(steps) {
  const nodes = new Map(); // id -> { parent, children: [] }
  const attach = (id, parent) => { nodes.set(id, { parent, children: [] }); };
  const addTree = (spec, parent) => {
    const [id, , , , kids] = spec;
    if (parent === null) attach(id, null);
    else { nodes.get(parent).children.push(id); attach(id, parent); }
    for (const kid of kids || []) addTree(kid, id);
  };
  addTree(INITIAL_TREE[0], null);
  const isAncestor = (anc, node) => {
    let cur = nodes.get(node);
    while (cur && cur.parent !== null) { if (cur.parent === anc) return true; cur = nodes.get(cur.parent); }
    return false;
  };
  const detach = (id) => {
    const n = nodes.get(id);
    if (!n || n.parent === null) return;
    const p = nodes.get(n.parent);
    p.children.splice(p.children.indexOf(id), 1);
    n.parent = null;
  };
  let skipped = 0;
  for (const step of steps) {
    const { op, target, args = [] } = step;
    assert.equal(typeof op, 'string');
    if (op === 'create') {
      assert.ok(!nodes.has(target), `create duplicate ${target}`);
      attach(target, null);
      nodes.get('n0').children.push(target);
      nodes.get(target).parent = 'n0';
    } else if (op === 'append') {
      const [child] = args;
      assert.ok(nodes.has(child), 'append child exists');
      assert.ok(nodes.has(target), 'append parent exists');
      assert.notEqual(child, target);
      assert.ok(!isAncestor(child, target), 'append must not create cycle');
      detach(child);
      nodes.get(target).children.push(child);
      nodes.get(child).parent = target;
    } else if (op === 'insertBefore') {
      const [child, ref] = args;
      assert.ok(nodes.has(child) && nodes.has(target));
      assert.notEqual(child, target);
      assert.ok(!isAncestor(child, target), 'insertBefore cycle');
      if (ref !== null) assert.ok(nodes.get(target).children.includes(ref), 'ref is child of parent');
      detach(child);
      const kids = nodes.get(target).children;
      if (ref === null) kids.push(child);
      else if (kids.indexOf(child) === -1 || true) kids.splice(kids.indexOf(ref), 0, child);
      nodes.get(child).parent = target;
    } else if (op === 'remove') {
      if (target !== 'n0' && nodes.get(target).parent !== null) detach(target); else skipped += 1;
    } else if (op === 'replace') {
      const [oldId, newId] = args;
      assert.ok(nodes.has(oldId) && nodes.has(newId) && nodes.has(target));
      assert.notEqual(oldId, newId);
      assert.ok(nodes.get(oldId).parent === target, 'old child under parent');
      assert.notEqual(newId, target);
      assert.ok(!isAncestor(newId, target), 'replace must not make cycle');
      assert.ok(!isAncestor(oldId, newId), 'replacement must not be inside old subtree');
      detach(newId);
      const kids = nodes.get(target).children;
      const idx = kids.indexOf(oldId);
      kids.splice(idx, 1, newId);
      nodes.get(newId).parent = target;
      nodes.get(oldId).parent = null;
    } else if (op === 'text') {
      if (nodes.has(target)) {
        const kids = nodes.get(target).children.slice();
        for (const kid of kids) detach(kid);
      }
    }
    // other ops do not change the tree model
  }
  // Verify acyclicity + single parent for every node.
  for (const id of nodes.keys()) {
    let cur = id; let hops = 0;
    while (nodes.get(cur).parent !== null) { cur = nodes.get(cur).parent; hops += 1; assert.ok(hops <= nodes.size + 2, 'cycle detected'); }
  }
  return { nodes, skipped };
}

test('sequence-gen: same seed deterministic, different seed differs', () => {
  const a = JSON.stringify(generateSequence(7, { length: 120 }));
  const b = JSON.stringify(generateSequence(7, { length: 120 }));
  assert.equal(a, b);
  const c = JSON.stringify(generateSequence(8, { length: 120 }));
  assert.notEqual(a, c);
  assert.equal(generateSequence(7, { length: 120 }).length, 120);
});

test('sequence-gen: mulberry32 deterministic in [0,1)', () => {
  const r1 = createRng(123); const r2 = createRng(123);
  for (let i = 0; i < 100; i += 1) { const v = r1(); assert.equal(v, r2()); assert.ok(v >= 0 && v < 1); }
});

test('sequence-gen: 20 seeds replay through pure simulator with zero cycles/invalid trees', () => {
  let totalSteps = 0;
  for (let seed = 1; seed <= 20; seed += 1) {
    const steps = generateSequence(seed, { length: 220 });
    const sim = simulate(steps);
    totalSteps += steps.length;
    const created = [...sim.nodes.keys()].filter((id) => /^n\d+$/.test(id) && Number(id.slice(1)) >= 24).length;
    assert.ok(created <= MAX_MODEL_NODES);
  }
  assert.equal(totalSteps, 20 * 220);
});

test('sequence-gen: only generates model-safe, known op vocabulary', () => {
  const known = new Set(['create', 'append', 'insertBefore', 'remove', 'replace', 'text', 'attr', 'rmAttr', 'classAdd', 'classRemove', 'classToggle', 'style', 'eventClick']);
  for (let seed = 1; seed <= 10; seed += 1) {
    for (const step of generateSequence(seed, { length: 150 })) {
      assert.ok(known.has(step.op), `unknown op ${step.op}`);
    }
  }
});

test('sequence-gen: initial tree / style pool contract (24 initial nodes, 16 style keys)', () => {
  const flat = [];
  const walk = (spec) => { flat.push(spec[0]); for (const k of spec[4] || []) walk(k); };
  walk(INITIAL_TREE[0]);
  assert.equal(flat.length, 24);
  assert.equal(new Set(flat).size, 24);
  assert.equal(STYLE_KEYS.length, 16);
  assert.ok(STYLE_PROPS.length >= 20);
  assert.ok(JSON.parse(INITIAL_TREE_JSON)[0][0] === 'n0');
});

test('sequence-gen: style pool property names are valid kebab-case CSS names', () => {
  for (const prop of STYLE_PROPS) assert.match(prop, /^[a-z][a-z0-9-]*$/);
});
