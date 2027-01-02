import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-web-boot/scene-pass-graph.mjs';
import { VElement, VNode, VText } from '../../src/air-vnode/nodes.mjs';

const BASELINE_SHA = '75492271800b2739a7bc4cd027103ede5ecfb1ba';
const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));

async function loadBaselineModule() {
  const source = execFileSync(
    'git',
    ['show', `${BASELINE_SHA}:src/air-web-boot/scene-pass-graph.mjs`],
    { cwd: ROOT_DIR, encoding: 'utf8' },
  );
  const instanceUrl = new URL('../../src/air-contracts/instance-layout.mjs', import.meta.url).href;
  const nodesUrl = new URL('../../src/air-vnode/nodes.mjs', import.meta.url).href;
  const rewritten = source
    .replaceAll("'../air-contracts/instance-layout.mjs'", `'${instanceUrl}'`)
    .replaceAll("'../air-vnode/nodes.mjs'", `'${nodesUrl}'`);
  const dir = mkdtempSync(join(tmpdir(), 'scene-pass-graph-opt-'));
  const file = join(dir, 'scene-pass-graph-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const baselineMod = await loadBaselineModule();

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function intBetween(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function projectGraph(graph) {
  return {
    passKind: graph.passKind,
    insertionIndex: graph.insertionIndex,
    total: graph.total,
    rootIds: graph.rootIds,
    passes: graph.passes,
  };
}

function assertGraphEqualsBaseline(input, label) {
  const expected = baselineMod.buildScenePassGraph(input);
  const actual = currentMod.buildScenePassGraph(input);
  assert.deepStrictEqual(projectGraph(actual), projectGraph(expected), label);
  assert.deepStrictEqual([...actual.rootIds], [...expected.rootIds], `${label}: rootIds order`);
  assert.notEqual(actual.rootIds, expected.rootIds, `${label}: fresh rootIds Set`);
  assert.notEqual(actual.passes, expected.passes, `${label}: fresh passes array`);
  return actual;
}

function isAncestorNode(maybeAncestor, node) {
  const seen = new Set();
  let cur = node;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 4096) {
    if (cur === maybeAncestor) return true;
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

function detachFromCurrentParents(node, allNodes) {
  for (const parent of allNodes) {
    if (!Array.isArray(parent.childNodes)) continue;
    for (let i = parent.childNodes.length - 1; i >= 0; i -= 1) {
      if (parent.childNodes[i] === node) parent.childNodes.splice(i, 1);
    }
  }
  if (node && typeof node === 'object') node.parentNode = null;
}

function makeMockNode(nodeId, childNodes = []) {
  const node = { nodeId, childNodes, parentNode: null };
  node.appendChild = (child) => {
    detachFromCurrentParents(child, [node, ...(Array.isArray(node.childNodes) ? node.childNodes : [])]);
    if (!Array.isArray(node.childNodes)) node.childNodes = [];
    if (isAncestorNode(child, node)) return child;
    node.childNodes.push(child);
    child.parentNode = node;
    return child;
  };
  node.insertBefore = (child, ref) => {
    if (ref === null || ref === undefined) return node.appendChild(child);
    if (!Array.isArray(node.childNodes)) return child;
    const idx = node.childNodes.indexOf(ref);
    if (idx < 0 || isAncestorNode(child, node)) return child;
    for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
      if (node.childNodes[i] === child) node.childNodes.splice(i, 1);
    }
    const insertAt = node.childNodes.indexOf(ref);
    node.childNodes.splice(insertAt < 0 ? idx : insertAt, 0, child);
    child.parentNode = node;
    return child;
  };
  node.removeChild = (child) => {
    if (!Array.isArray(node.childNodes)) return child;
    const idx = node.childNodes.indexOf(child);
    if (idx >= 0) node.childNodes.splice(idx, 1);
    if (child && child.parentNode === node) child.parentNode = null;
    return child;
  };
  node.replaceChild = (newChild, oldChild) => {
    if (!Array.isArray(node.childNodes)) return oldChild;
    const idx = node.childNodes.indexOf(oldChild);
    if (idx < 0 || isAncestorNode(newChild, node)) return oldChild;
    node.childNodes[idx] = newChild;
    if (oldChild && oldChild.parentNode === node) oldChild.parentNode = null;
    newChild.parentNode = node;
    return oldChild;
  };
  return node;
}

function buildMockForest(rng) {
  const pool = [];
  let nextId = 1;
  for (let i = 0; i < 90; i += 1) {
    const id = i % 17 === 0 ? 5 : nextId;
    nextId += 1;
    const node = makeMockNode(id);
    if (i % 19 === 0) delete node.nodeId;
    if (i % 23 === 0) {
      delete node.nodeId;
      node.id = 100 + i;
    }
    pool.push(node);
  }
  const root = makeMockNode(10001);
  const body = makeMockNode(10002);
  const canvas = makeMockNode(10003);
  pool.push(root, body, canvas);
  root.childNodes = [body];
  body.parentNode = root;
  for (let i = 0; i < 40; i += 1) {
    const parent = pick(rng, pool.slice(0, 30).concat([root, body]));
    const child = pick(rng, pool);
    if (child !== parent && child !== root && !isAncestorNode(child, parent)) {
      if (!Array.isArray(parent.childNodes)) parent.childNodes = [];
      if (parent.childNodes.length < 6 && !parent.childNodes.includes(child)) {
        parent.childNodes.push(child);
      }
    }
  }
  body.childNodes.push(canvas);
  canvas.parentNode = body;
  return { pool, root, body, canvas };
}

function randomItems(rng, pool, root, body, canvas) {
  const candidates = [root, body, canvas, ...pool];
  const count = intBetween(rng, 0, 18);
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const r = rng();
    if (r < 0.08) {
      items.push(null);
      continue;
    }
    if (r < 0.14) {
      items.push('skip');
      continue;
    }
    const node = pick(rng, candidates);
    const item = { nodeId: Number.isInteger(node.nodeId) ? node.nodeId : node.id };
    if (!Number.isInteger(item.nodeId)) item.nodeId = intBetween(rng, -2, 120);
    if (rng() < 0.15) item.pseudo = '::before';
    else if (rng() < 0.1) item.pseudo = '::after';
    else if (rng() < 0.05) item.pseudo = null;
    items.push(item);
  }
  return items;
}

function runMockMutationSteps(stepCount, seed) {
  const rng = makeRng(seed);
  const { pool, root, body, canvas } = buildMockForest(rng);
  const doc = { documentElement: root, body };
  const allNodes = pool.concat([root, body, canvas]);

  for (let step = 0; step < stepCount; step += 1) {
    const opCount = intBetween(rng, 1, 3);
    for (let op = 0; op < opCount; op += 1) {
      const kind = intBetween(rng, 0, 11);
      const parent = pick(rng, allNodes);
      if (!Array.isArray(parent.childNodes) && kind > 7) {
        parent.childNodes = [];
      }
      const kids = Array.isArray(parent.childNodes) ? parent.childNodes : null;
      const child = pick(rng, allNodes);
      if (kind === 0) {
        parent.appendChild(child === parent ? makeMockNode(50000 + step) : child);
      } else if (kind === 1) {
        const ref = kids && kids.length > 0 ? pick(rng, kids) : null;
        parent.insertBefore(child, ref);
      } else if (kind === 2) {
        if (kids && kids.length > 0) parent.removeChild(pick(rng, kids));
      } else if (kind === 3) {
        if (kids && kids.length > 0) {
          const oldChild = pick(rng, kids);
          const fresh = rng() < 0.5 ? makeMockNode(60000 + step) : child;
          if (fresh !== parent && !isAncestorNode(fresh, parent)) {
            parent.replaceChild(fresh, oldChild);
          }
        }
      } else if (kind === 4 && kids) {
        if (kids.length > 0) kids.splice(Math.floor(rng() * kids.length), 1);
      } else if (kind === 5 && kids) {
        const target = child !== parent && !isAncestorNode(child, parent) ? child : makeMockNode(70000 + step);
        kids.push(target);
      } else if (kind === 6 && kids && kids.length > 0) {
        const idx = Math.floor(rng() * kids.length);
        const replacement = child !== parent && !isAncestorNode(child, parent) ? child : makeMockNode(71000 + step);
        kids[idx] = replacement;
      } else if (kind === 7) {
        if (Array.isArray(parent.childNodes)) {
          parent.childNodes = parent.childNodes.slice();
        } else {
          parent.childNodes = [];
        }
      } else if (kind === 8) {
        const values = [null, undefined, 'non-array', []];
        parent.childNodes = pick(rng, values);
      } else if (kind === 9 && kids && kids.length >= 2) {
        const a = Math.floor(rng() * kids.length);
        let b = Math.floor(rng() * kids.length);
        if (b === a) b = (a + 1) % kids.length;
        const tmp = kids[a];
        kids[a] = kids[b];
        kids[b] = tmp;
      } else if (kind === 10) {
        // Alternate between a detached subtree and the live tree root.
        doc.documentElement = rng() < 0.85 ? root : (pool[0].childNodes === undefined ? root : pool[1]);
        if (doc.documentElement === null) doc.documentElement = root;
      } else {
        if (!Array.isArray(root.childNodes)) root.childNodes = [];
        if (rng() < 0.5) root.childNodes.push(makeMockNode(80000 + step));
        else if (root.childNodes.length > 0) root.childNodes.pop();
      }
    }

    if (!allNodes.includes(root)) allNodes.push(root);
    const activeCanvas = rng() < 0.85 ? canvas : (rng() < 0.5 ? null : pick(rng, pool));
    const gameKind = pick(rng, ['3d', '2d', 'none']);
    const items = randomItems(rng, pool, root, body, canvas);
    const plan = rng() < 0.96 ? { items } : null;
    assertGraphEqualsBaseline(
      { doc, plan, mainCanvas: activeCanvas, gameKind },
      `mock seed=${seed} step=${step} gameKind=${gameKind}`,
    );
    if (step % 25 === 0) {
      const rootForWalk = doc.documentElement || root;
      const expectedOrder = baselineMod.scenePassWalkOrder(rootForWalk);
      const actualOrder = currentMod.scenePassWalkOrder(rootForWalk);
      assert.deepStrictEqual(actualOrder, expectedOrder, `mock walk order step=${step}`);
    }
  }
}

test('plain JS mock trees: 2400 steps of synchronous random mutations match fixed-sha baseline', () => {
  runMockMutationSteps(2400, 0x1024A11C);
});

function runVNodeMutationSteps(stepCount, seed) {
  const rng = makeRng(seed);
  const root = new VElement('html');
  const body = new VElement('body');
  const canvas = new VElement('canvas');
  root.appendChild(body);
  body.appendChild(canvas);

  const tags = ['div', 'section', 'span', 'canvas', 'p', 'ul', 'li'];
  const pool = [root, body, canvas];
  for (let i = 0; i < 110; i += 1) {
    const el = i % 13 === 0 ? new VNode(1, 'DIV') : new VElement(tags[i % tags.length]);
    if (i % 7 === 0) el.appendChild(new VText(`t${i}`));
    pool.push(el);
  }
  // Pre-populate a realistic tree shape (canvas nested below body branches).
  for (let i = 0; i < 60; i += 1) {
    const parent = pick(rng, pool);
    const child = pool[intBetween(rng, 3, pool.length - 1)];
    if (child !== canvas && parent !== child && !isAncestorNode(child, parent)) {
      try {
        parent.appendChild(child);
      } catch {
        // Ignore hierarchy edge rejections from real VNode guards.
      }
    }
  }
  if (canvas.parentNode !== body) body.appendChild(canvas);

  // Unrelated VNode tree used to bump global VNode._childListEpoch without touching `root`.
  const unrelatedRoot = new VElement('aside');
  const doc = { documentElement: root, body };

  for (let step = 0; step < stepCount; step += 1) {
    const opCount = intBetween(rng, 1, 3);
    for (let op = 0; op < opCount; op += 1) {
      const kind = intBetween(rng, 0, 13);
      const liveParents = pool.filter((n) => Array.isArray(n.childNodes) && n.childNodes.length > 0);
      const parent = pick(rng, pool);
      const child = pick(rng, pool);
      if (kind === 0) {
        if (parent !== child && !isAncestorNode(child, parent) && parent.nodeType !== 3) {
          try { parent.appendChild(child); } catch { /* VNode guard */ }
        }
      } else if (kind === 1) {
        const ref = parent.childNodes.length > 0 ? pick(rng, parent.childNodes) : null;
        if (parent !== child && !isAncestorNode(child, parent) && parent.nodeType !== 3) {
          try { parent.insertBefore(child, ref); } catch { /* VNode guard */ }
        }
      } else if (kind === 2 && liveParents.length > 0) {
        const p = pick(rng, liveParents);
        const victim = pick(rng, p.childNodes);
        if (victim.parentNode === p) {
          try { p.removeChild(victim); } catch { /* ignore */ }
        }
      } else if (kind === 3 && liveParents.length > 0) {
        const p = pick(rng, liveParents);
        const oldChild = pick(rng, p.childNodes);
        const fresh = new VElement('em');
        pool.push(fresh);
        try { p.replaceChild(fresh, oldChild); } catch { /* ignore */ }
      } else if (kind === 4) {
        // Direct in-place push on VNode childNodes (no _childListEpoch bump!).
        if (parent !== child && !isAncestorNode(child, parent) && child.nodeType !== 3) {
          parent.childNodes.push(child);
        }
      } else if (kind === 5) {
        // Direct in-place splice removal (no epoch bump, even below root).
        if (parent.childNodes.length > 0) {
          parent.childNodes.splice(Math.floor(rng() * parent.childNodes.length), 1);
        }
      } else if (kind === 6) {
        // Same-length direct index assignment (no length change, no epoch bump).
        if (parent.childNodes.length > 0 && child !== parent && !isAncestorNode(child, parent)) {
          const idx = Math.floor(rng() * parent.childNodes.length);
          parent.childNodes[idx] = child;
        }
      } else if (kind === 7) {
        // Same-length swap inside childNodes array (classic stale-snapshot trap).
        if (parent.childNodes.length >= 2) {
          const kids = parent.childNodes;
          const a = Math.floor(rng() * kids.length);
          let b = Math.floor(rng() * kids.length);
          if (a === b) b = (a + 1) % kids.length;
          const tmp = kids[a];
          kids[a] = kids[b];
          kids[b] = tmp;
        }
      } else if (kind === 8) {
        // Replace childNodes array reference with equal-content copy.
        parent.childNodes = parent.childNodes.slice();
      } else if (kind === 9) {
        // textContent single-text fast path keeps topology epoch unchanged.
        if (parent.nodeType === 1 && parent.childNodes.length <= 1) {
          parent.textContent = `score-${step}-${op}`;
        }
      } else if (kind === 10) {
        // Unrelated tree structural churn bumps global epoch, main tree topology unchanged.
        const probe = new VElement('i');
        unrelatedRoot.appendChild(probe);
        unrelatedRoot.removeChild(probe);
      } else if (kind === 11) {
        // innerHTML rebuild on a branch.
        if (parent.nodeType === 1 && parent !== root) {
          parent.innerHTML = `<span>${step}</span><b>x</b>`;
        }
      } else if (kind === 12) {
        // Direct root childNodes length-preserving reorder or replacement.
        if (root.childNodes.length >= 2) {
          const first = root.childNodes.shift();
          root.childNodes.push(first);
        }
      } else if (kind === 13) {
        // Replace childNodes with a fresh array of the same elements in reverse.
        parent.childNodes = parent.childNodes.slice().reverse();
      }
    }

    const gameKind = pick(rng, ['3d', '2d', 'none']);
    const activeCanvas = rng() < 0.88 ? canvas : (rng() < 0.5 ? null : pick(rng, pool));
    const candidates = pool.concat([root, body, canvas]);
    const itemCount = intBetween(rng, 0, 20);
    const items = [];
    for (let i = 0; i < itemCount; i += 1) {
      const n = pick(rng, candidates);
      const it = { nodeId: n.nodeId };
      if (rng() < 0.15) it.pseudo = '::before';
      else if (rng() < 0.08) it.pseudo = '::after';
      items.push(it);
    }
    assertGraphEqualsBaseline(
      { doc, plan: { items }, mainCanvas: activeCanvas, gameKind },
      `vnode seed=${seed} step=${step} gameKind=${gameKind}`,
    );
    if (step % 20 === 0) {
      assert.deepStrictEqual(
        currentMod.scenePassWalkOrder(root),
        baselineMod.scenePassWalkOrder(root),
        `vnode walk order step=${step}`,
      );
    }
  }
}

test('real VNode trees: 2400 steps of DOM + direct childNodes mutations match fixed-sha baseline', () => {
  runVNodeMutationSteps(2400, 0x1024B22D);
});

test('walkOrderCache hit path: 100 consecutive calls and cross-tree epoch bumps stay exact', () => {
  const baselineHitsBefore = baselineMod.scenePassWalkStats().hits;

  const m1 = { nodeId: 101, childNodes: [] };
  const m2 = { nodeId: 102, childNodes: [] };
  const mCanvas = { nodeId: 103, childNodes: [] };
  const mBody = { nodeId: 104, childNodes: [m1, mCanvas, m2] };
  const mRoot = { nodeId: 105, childNodes: [mBody] };
  const mockDoc = { documentElement: mRoot, body: mBody };
  const mockInput = {
    doc: mockDoc,
    plan: { items: [{ nodeId: 105 }, { nodeId: 104 }, { nodeId: 101 }, { nodeId: 103 }] },
    mainCanvas: mCanvas,
    gameKind: '3d',
  };
  assertGraphEqualsBaseline(mockInput, 'mock warm 0');
  currentMod.resetScenePassWalkStats();
  const mockExpected = currentMod.buildScenePassGraph(mockInput);
  assert.equal(mockExpected.insertionIndex, baselineMod.buildScenePassGraph(mockInput).insertionIndex);
  for (let i = 0; i < 100; i += 1) {
    const got = currentMod.buildScenePassGraph(mockInput);
    assert.deepStrictEqual(got, mockExpected, `mock hit ${i}`);
  }
  const mockStats = currentMod.scenePassWalkStats();
  assert.equal(mockStats.builds, 0, 'warm mock entry is not rebuilt across 101 consecutive calls');
  assert.equal(mockStats.hits, 101, '101 consecutive mock calls all hit walkOrderCache');

  const vDocRoot = new VElement('div');
  const vBody = new VElement('section');
  const vA = new VElement('div');
  const vCanvas = new VElement('canvas');
  const vB = new VElement('span');
  vDocRoot.appendChild(vBody);
  vBody.appendChild(vA);
  vBody.appendChild(vCanvas);
  vBody.appendChild(vB);
  const vDoc = { documentElement: vDocRoot, body: vBody };
  const vInput = {
    doc: vDoc,
    plan: { items: [{ nodeId: vA.nodeId }, { nodeId: vCanvas.nodeId }, { nodeId: vB.nodeId }] },
    mainCanvas: vCanvas,
    gameKind: '2d',
  };
  const vExpected = baselineMod.buildScenePassGraph(vInput);
  assert.deepStrictEqual(projectGraph(currentMod.buildScenePassGraph(vInput)), projectGraph(vExpected));

  currentMod.resetScenePassWalkStats();
  const other = new VElement('footer');
  for (let i = 0; i < 100; i += 1) {
    // Force epoch mismatch on every iteration while keeping this tree's topology identical:
    // exercises the walkEntryMatches -> cache-hit branch (entry.epoch refresh without rebuild).
    const tmp = new VElement('i');
    other.appendChild(tmp);
    other.removeChild(tmp);
    const got = currentMod.buildScenePassGraph(vInput);
    assert.deepStrictEqual(projectGraph(got), projectGraph(vExpected), `epoch-bump hit ${i}`);
    assert.deepStrictEqual(currentMod.scenePassWalkOrder(vDocRoot), baselineMod.scenePassWalkOrder(vDocRoot));
  }
  const vStats = currentMod.scenePassWalkStats();
  assert.equal(vStats.builds, 0, 'walkEntryMatches cache hits never rebuild walk entry');
  assert.equal(vStats.hits, 200, '100 graph builds + 100 walk orders all hit the cached entry');

  // Same synchronous turn, back-to-back structural mutations without any microtask boundary.
  vBody.insertBefore(vB, vA);
  const sync1 = assertGraphEqualsBaseline(vInput, 'sync mutation 1');
  vBody.removeChild(vA);
  const sync2 = assertGraphEqualsBaseline(vInput, 'sync mutation 2');
  assert.notEqual(sync1.insertionIndex, sync2.insertionIndex);

  assert.ok(baselineMod.scenePassWalkStats().hits >= baselineHitsBefore);
});

test('public export surface and non-tree edge cases match fixed-sha baseline', () => {
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());

  const edgeInputs = [
    undefined,
    {},
    { doc: null, plan: null, mainCanvas: null, gameKind: '3d' },
    { doc: 42, plan: 'bad', mainCanvas: 'bad', gameKind: 'weird' },
    { doc: { documentElement: { nodeId: -1 }, body: { id: 9 } }, plan: { items: [{}] }, mainCanvas: { id: 3 }, gameKind: '3d' },
    { doc: { documentElement: { childNodes: null } }, plan: { items: [null, 'x', { pseudo: '::after', nodeId: 1 }] }, mainCanvas: {}, gameKind: 'none' },
  ];
  for (let i = 0; i < edgeInputs.length; i += 1) {
    assertGraphEqualsBaseline(edgeInputs[i], `edge input ${i}`);
  }

  for (const arg of [null, undefined, 7, {}, { nodeId: 1, childNodes: null }, { nodeId: 1, childNodes: 'x' }]) {
    assert.deepStrictEqual(currentMod.scenePassWalkOrder(arg), baselineMod.scenePassWalkOrder(arg));
    assert.deepStrictEqual(currentMod.collectRootNodeIds(arg), baselineMod.collectRootNodeIds(arg));
  }
});
