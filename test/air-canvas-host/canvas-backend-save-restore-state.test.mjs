import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';

// M1276: enhanced 2D context save()/restore() state fidelity.
// Sheep-icon gradients/shadows and the boxhead/crossy HUD keep using
// save/translate/scale/restore; every state property the HTML Canvas spec
// puts on the drawing-state stack must round-trip across a save/restore
// pair. The recording host below is self-contained: `withStack: true`
// mirrors a spec host's own save stack, `withStack: false` is a stackless
// host where only the backend's write-backs can restore pre-save state
// (the M980/M1016/M1048 shared-wrapper / deficient-host pattern).
// The host tracks a real affine matrix from transform call arguments and
// exposes it via getTransform() so a raw host that never got the saved
// matrix written back is observable. All assertions read state through
// the enhanced wrapper (`ctx`) and the raw host (`raw`) alike.

const STATE_DEFAULTS = {
  fillStyle: '#000000',
  strokeStyle: '#000000',
  globalAlpha: 1,
  globalCompositeOperation: 'source-over',
  lineWidth: 1,
  lineCap: 'butt',
  lineJoin: 'miter',
  miterLimit: 10,
  shadowColor: 'rgba(0, 0, 0, 0)',
  shadowBlur: 0,
  shadowOffsetX: 0,
  shadowOffsetY: 0,
  font: '10px sans-serif',
  textAlign: 'start',
  textBaseline: 'alphabetic',
  direction: 'ltr',
  filter: 'none',
  imageSmoothingEnabled: true,
  lineDashOffset: 0,
};

const STATE_KEYS = Object.keys(STATE_DEFAULTS);

function multiplyMatrix(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function allFinite(values) {
  return values.every((n) => Number.isFinite(n));
}

function createRecordingHost({ withStack = true } = {}) {
  const calls = [];
  const stack = [];
  let matrix = [1, 0, 0, 1, 0, 0];
  let dash = [];

  const snapshotProps = () => Object.fromEntries(STATE_KEYS.map((key) => [key, ctx[key]]));

  const ctx = {
    canvas: null,
    calls,
    ...STATE_DEFAULTS,
    save() {
      calls.push(['save']);
      if (!withStack) return;
      stack.push({ state: snapshotProps(), matrix: matrix.slice(), dash: dash.slice() });
    },
    restore() {
      calls.push(['restore']);
      if (!withStack) return;
      const snap = stack.pop();
      if (!snap) return;
      Object.assign(ctx, snap.state);
      matrix = snap.matrix.slice();
      dash = snap.dash.slice();
    },
    translate(...args) {
      calls.push(['translate', ...args]);
      const t = [Number(args[0]), Number(args[1])];
      if (allFinite(t)) matrix = multiplyMatrix(matrix, [1, 0, 0, 1, t[0], t[1]]);
    },
    rotate(...args) {
      calls.push(['rotate', ...args]);
      const angle = Number(args[0]);
      if (Number.isFinite(angle)) {
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        matrix = multiplyMatrix(matrix, [c, s, -s, c, 0, 0]);
      }
    },
    scale(...args) {
      calls.push(['scale', ...args]);
      const s = [Number(args[0]), Number(args[1])];
      if (allFinite(s)) matrix = multiplyMatrix(matrix, [s[0], 0, 0, s[1], 0, 0]);
    },
    transform(...args) {
      calls.push(['transform', ...args]);
      if (args.length >= 6) {
        const m = args.slice(0, 6).map(Number);
        if (allFinite(m)) matrix = multiplyMatrix(matrix, m);
      }
    },
    setTransform(...args) {
      calls.push(['setTransform', ...args]);
      if (args.length >= 6) {
        const m = args.slice(0, 6).map(Number);
        if (allFinite(m)) matrix = m;
      } else if (args.length === 1 && args[0] && typeof args[0] === 'object') {
        const m = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => Number(args[0][k]));
        if (allFinite(m)) matrix = m;
      } else if (args.length === 0) {
        matrix = [1, 0, 0, 1, 0, 0];
      }
    },
    resetTransform() {
      calls.push(['resetTransform']);
      matrix = [1, 0, 0, 1, 0, 0];
    },
    getTransform() {
      return { a: matrix[0], b: matrix[1], c: matrix[2], d: matrix[3], e: matrix[4], f: matrix[5] };
    },
    setLineDash(list) {
      calls.push(['setLineDash', Array.from(list)]);
      dash = Array.from(list);
    },
    getLineDash() {
      return dash.slice();
    },
    createLinearGradient(...args) {
      calls.push(['createLinearGradient', ...args]);
      const stops = [];
      return {
        kind: 'linear-gradient',
        args,
        stops,
        addColorStop(offset, color) { stops.push([offset, color]); },
      };
    },
    createRadialGradient(...args) {
      calls.push(['createRadialGradient', ...args]);
      const stops = [];
      return {
        kind: 'radial-gradient',
        args,
        stops,
        addColorStop(offset, color) { stops.push([offset, color]); },
      };
    },
    createPattern(source, repetition) {
      calls.push(['createPattern', source, repetition]);
      return { kind: 'pattern', source, repetition };
    },
    measureText(text) {
      return { width: String(text).length * 6 };
    },
    fillRect(...args) {
      calls.push(['fillRect', ...args]);
    },
    fill(...args) {
      calls.push(['fill', ...args]);
    },
    stroke(...args) {
      calls.push(['stroke', ...args]);
    },
    fillText(...args) {
      calls.push(['fillText', ...args]);
    },
  };

  const canvas = {
    width: 200,
    height: 200,
    getContext(kind) {
      return kind === '2d' ? ctx : null;
    },
    toDataURL() {
      return 'data:';
    },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, calls, stack };
}

function createLocalCanvasElement(width = 200, height = 200) {
  const attrs = new Map([['width', String(width)], ['height', String(height)]]);
  return {
    tagName: 'CANVAS',
    nodeName: 'CANVAS',
    nodeType: 1,
    _attrs: attrs,
    getAttribute(name) {
      const key = String(name).toLowerCase();
      return attrs.has(key) ? attrs.get(key) : null;
    },
    setAttribute(name, value) {
      attrs.set(String(name).toLowerCase(), value == null ? '' : String(value));
    },
  };
}

function setup(hostOptions = {}) {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => {
      const made = createRecordingHost(hostOptions);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createLocalCanvasElement();
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, host: hosts[0], raw: hosts[0].ctx, calls: hosts[0].calls };
}

function readMatrixLike(source) {
  const t = source.getTransform();
  return { a: t.a, b: t.b, c: t.c, d: t.d, e: t.e, f: t.f };
}

function readWrappedState(ctx) {
  return {
    fillStyle: ctx.fillStyle,
    strokeStyle: ctx.strokeStyle,
    globalAlpha: ctx.globalAlpha,
    globalCompositeOperation: ctx.globalCompositeOperation,
    lineWidth: ctx.lineWidth,
    lineCap: ctx.lineCap,
    lineJoin: ctx.lineJoin,
    miterLimit: ctx.miterLimit,
    shadowColor: ctx.shadowColor,
    shadowBlur: ctx.shadowBlur,
    shadowOffsetX: ctx.shadowOffsetX,
    shadowOffsetY: ctx.shadowOffsetY,
    font: ctx.font,
    textAlign: ctx.textAlign,
    textBaseline: ctx.textBaseline,
    direction: ctx.direction,
    filter: ctx.filter,
    lineDash: ctx.getLineDash(),
    lineDashOffset: ctx.lineDashOffset,
    matrix: readMatrixLike(ctx),
  };
}

function readRawState(raw) {
  return {
    fillStyle: raw.fillStyle,
    strokeStyle: raw.strokeStyle,
    globalAlpha: raw.globalAlpha,
    globalCompositeOperation: raw.globalCompositeOperation,
    lineWidth: raw.lineWidth,
    lineCap: raw.lineCap,
    lineJoin: raw.lineJoin,
    miterLimit: raw.miterLimit,
    shadowColor: raw.shadowColor,
    shadowBlur: raw.shadowBlur,
    shadowOffsetX: raw.shadowOffsetX,
    shadowOffsetY: raw.shadowOffsetY,
    font: raw.font,
    textAlign: raw.textAlign,
    textBaseline: raw.textBaseline,
    direction: raw.direction,
    filter: raw.filter,
    lineDash: raw.getLineDash(),
    lineDashOffset: raw.lineDashOffset,
    matrix: { ...raw.getTransform() },
  };
}

function assertStateEqual(actual, expected, label) {
  for (const key of Object.keys(expected)) {
    if (key === 'matrix' || key === 'lineDash') {
      assert.deepEqual(actual[key], expected[key], `${label}: ${key}`);
    } else {
      assert.deepEqual(actual[key], expected[key], `${label}: ${key}`);
    }
  }
}

// Distinct non-default pre-save values for every listed state property.
// fillStyle/strokeStyle are object styles (gradient + pattern) so reference
// identity and structural deepEqual are both observable.
function applyPreSaveState(ctx) {
  const gradient = ctx.createLinearGradient(0, 0, 20, 0);
  gradient.addColorStop(0, '#ff0000');
  gradient.addColorStop(1, '#0000ff');
  const pattern = ctx.createPattern({ width: 8, height: 8 }, 'repeat');
  ctx.fillStyle = gradient;
  ctx.strokeStyle = pattern;
  ctx.globalAlpha = 0.75;
  ctx.globalCompositeOperation = 'multiply';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'bevel';
  ctx.miterLimit = 7;
  ctx.shadowColor = 'rgba(10, 20, 30, 0.5)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = -2;
  ctx.font = 'bold 18px serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = 'rtl';
  ctx.filter = 'brightness(1.2)';
  ctx.setLineDash([4, 6]);
  ctx.lineDashOffset = 2.5;
  ctx.translate(12, 34);
  ctx.scale(2, 3);
  return { gradient, pattern };
}

function mutateAllState(ctx) {
  const gradient2 = ctx.createLinearGradient(0, 0, 50, 50);
  gradient2.addColorStop(0, 'rgba(1, 2, 3, 0.4)');
  const pattern2 = ctx.createPattern({ width: 2, height: 2 }, 'no-repeat');
  ctx.fillStyle = gradient2;
  ctx.strokeStyle = pattern2;
  ctx.globalAlpha = 0.2;
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineWidth = 9;
  ctx.lineCap = 'square';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.shadowColor = 'rgba(200, 10, 10, 0.9)';
  ctx.shadowBlur = 15;
  ctx.shadowOffsetX = -8;
  ctx.shadowOffsetY = 9;
  ctx.font = '12px monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.direction = 'ltr';
  ctx.filter = 'none';
  ctx.setLineDash([1, 2, 3]);
  ctx.lineDashOffset = -1.5;
  ctx.translate(-5, 6);
  ctx.rotate(0.5);
  ctx.scale(0.5, 0.25);
  return { gradient2, pattern2 };
}

test('M1276 enhanced spec-stack host: save/mutate/restore round-trips every listed state property', () => {
  const { ctx, raw } = setup({ withStack: true });
  const { gradient, pattern } = applyPreSaveState(ctx);
  const before = readWrappedState(ctx);
  const beforeRaw = readRawState(raw);
  assert.equal(before.fillStyle, gradient, 'pre-save fillStyle is the gradient object');
  assert.equal(before.strokeStyle, pattern, 'pre-save strokeStyle is the pattern object');
  assert.deepEqual(before.matrix, { a: 2, b: 0, c: 0, d: 3, e: 12, f: 34 });
  assert.equal(before.globalAlpha, 0.75);
  assert.equal(before.globalCompositeOperation, 'multiply');
  assert.equal(before.lineWidth, 4);
  assert.equal(before.font, 'bold 18px serif');
  assert.equal(before.textAlign, 'center');
  assert.equal(before.shadowColor, 'rgba(10, 20, 30, 0.5)');
  assert.equal(before.shadowBlur, 6);
  assert.equal(before.shadowOffsetX, 3);
  assert.equal(before.shadowOffsetY, -2);
  assert.deepEqual(before.lineDash, [4, 6]);
  assert.equal(before.lineDashOffset, 2.5);

  ctx.save();
  const { gradient2, pattern2 } = mutateAllState(ctx);
  const during = readWrappedState(ctx);
  assert.equal(during.fillStyle, gradient2);
  assert.equal(during.strokeStyle, pattern2);
  assert.equal(during.globalAlpha, 0.2);
  assert.equal(during.globalCompositeOperation, 'lighter');
  assert.equal(during.lineWidth, 9);
  assert.equal(during.font, '12px monospace');
  assert.equal(during.textAlign, 'right');
  assert.notDeepEqual(during.matrix, before.matrix);
  ctx.restore();

  const after = readWrappedState(ctx);
  const afterRaw = readRawState(raw);
  assertStateEqual(after, before, 'wrapped state after spec restore');
  assertStateEqual(afterRaw, beforeRaw, 'host state after spec restore');
  assert.equal(after.fillStyle, gradient, 'gradient object identity restored');
  assert.equal(after.strokeStyle, pattern, 'pattern object identity restored');
  assert.deepEqual(after.fillStyle, before.fillStyle, 'gradient deepEqual pre-save');
  assert.deepEqual(after.strokeStyle, before.strokeStyle, 'pattern deepEqual pre-save');
});

test('M1276 enhanced stackless host: restore writes every listed property back to the host', () => {
  const { ctx, raw } = setup({ withStack: false });
  const { gradient, pattern } = applyPreSaveState(ctx);
  const before = readWrappedState(ctx);
  const beforeRaw = readRawState(raw);

  ctx.save();
  const { gradient2 } = mutateAllState(ctx);
  // Mutate the object styles in the opposite directions too: one object ->
  // string and one object -> object, so restore proves both saved objects
  // come back by identity (deepEqual + reference).
  const pattern2 = ctx.createPattern({ width: 3, height: 3 }, 'repeat-x');
  ctx.fillStyle = 'rgba(9, 8, 7, 0.5)';
  ctx.strokeStyle = pattern2;
  assert.equal(raw.fillStyle, 'rgba(9, 8, 7, 0.5)', 'stackless host holds the mutated color string');
  assert.equal(raw.strokeStyle, pattern2);
  assert.equal(raw.globalCompositeOperation, 'lighter');
  assert.equal(raw.lineWidth, 9);
  assert.equal(raw.font, '12px monospace');
  assert.equal(raw.textAlign, 'right');
  assert.notEqual(gradient2, gradient);
  ctx.restore();

  const after = readWrappedState(ctx);
  const afterRaw = readRawState(raw);
  assertStateEqual(after, before, 'wrapped state after stackless restore');
  assertStateEqual(afterRaw, beforeRaw, 'raw host state after stackless restore');
  assert.equal(after.fillStyle, gradient, 'saved gradient restored when the frame mutated it to a string');
  assert.equal(after.strokeStyle, pattern, 'saved pattern restored when the frame mutated it to another pattern');
  assert.equal(raw.fillStyle, gradient);
  assert.equal(raw.strokeStyle, pattern);
  assert.deepEqual(after.fillStyle, before.fillStyle);
  assert.deepEqual(after.matrix, before.matrix);
  assert.deepEqual(raw.getTransform(), before.matrix, 'host matrix written back on restore');
});

test('M1276 enhanced stackless host: saved CSS color strings return when the frame used a gradient/pattern', () => {
  const { ctx, raw } = setup({ withStack: false });
  ctx.fillStyle = '#112233';
  ctx.strokeStyle = 'rgba(4, 5, 6, 0.5)';
  const before = readWrappedState(ctx);

  ctx.save();
  const gradient = ctx.createRadialGradient(0, 0, 1, 0, 0, 10);
  const pattern = ctx.createPattern({ width: 4, height: 4 }, 'repeat');
  ctx.fillStyle = gradient;
  ctx.strokeStyle = pattern;
  ctx.restore();

  const after = readWrappedState(ctx);
  assertStateEqual(after, before, 'string styles restored after object-style mutation');
  assert.equal(ctx.fillStyle, '#112233');
  assert.equal(ctx.strokeStyle, 'rgba(4, 5, 6, 0.5)');
  assert.equal(raw.fillStyle, '#112233');
  assert.equal(raw.strokeStyle, 'rgba(4, 5, 6, 0.5)');
});

test('M1276 enhanced spec-stack host: CSS color strings roll back through the host stack', () => {
  const { ctx, raw } = setup({ withStack: true });
  ctx.fillStyle = '#112233';
  ctx.strokeStyle = 'rgba(4, 5, 6, 0.5)';
  ctx.globalAlpha = 0.6;
  const before = readWrappedState(ctx);

  ctx.save();
  ctx.fillStyle = 'rgba(255, 90, 110, 0.35)';
  ctx.strokeStyle = '#778899';
  ctx.globalAlpha = 0.2;
  ctx.restore();

  const after = readWrappedState(ctx);
  assertStateEqual(after, before, 'string styles restored by the spec host stack');
  assert.equal(raw.fillStyle, '#112233');
  assert.equal(raw.strokeStyle, 'rgba(4, 5, 6, 0.5)');
  assert.equal(raw.globalAlpha, 0.6);
});

test('M1276 enhanced stackless host: string->string colors stay host-owned (documented gap, M1048 pin) while other state rolls back', () => {
  // GAP (documented follow-up, review P2-1): on stackless hosts a
  // CSS-string -> CSS-string fill/stroke change is NOT written back —
  // pre-existing M1048 pin in global-alpha-restore.test.mjs asserts the
  // mutated string stays verbatim after restore(). This is the sole
  // non-round-tripping cell; header + dedicated follow-up track closing
  // it. Every other property, and object (gradient/pattern) styles,
  // still roll back here; spec hosts pop strings via their own stack.
  const { ctx, raw } = setup({ withStack: false });
  ctx.fillStyle = '#112233';
  ctx.strokeStyle = '#445566';
  ctx.globalAlpha = 0.8;
  ctx.lineWidth = 3;
  ctx.globalCompositeOperation = 'multiply';
  ctx.font = 'bold 18px serif';
  ctx.textAlign = 'center';

  ctx.save();
  ctx.fillStyle = 'rgba(255, 90, 110, 0.35)';
  ctx.strokeStyle = '#778899';
  ctx.globalAlpha = 0.2;
  ctx.lineWidth = 9;
  ctx.globalCompositeOperation = 'lighter';
  ctx.font = '12px monospace';
  ctx.textAlign = 'right';
  ctx.restore();

  assert.equal(raw.fillStyle, 'rgba(255, 90, 110, 0.35)', 'M1048 stackless pin: string color stays verbatim');
  assert.equal(raw.strokeStyle, '#778899', 'M1048 stackless pin: string color stays verbatim');
  assert.equal(ctx.fillStyle, 'rgba(255, 90, 110, 0.35)');
  assert.equal(ctx.strokeStyle, '#778899');
  assert.equal(ctx.globalAlpha, 0.8);
  assert.equal(raw.globalAlpha, 0.8);
  assert.equal(ctx.lineWidth, 3);
  assert.equal(raw.lineWidth, 3);
  assert.equal(ctx.globalCompositeOperation, 'multiply');
  assert.equal(raw.globalCompositeOperation, 'multiply');
  assert.equal(ctx.font, 'bold 18px serif');
  assert.equal(raw.font, 'bold 18px serif');
  assert.equal(ctx.textAlign, 'center');
  assert.equal(raw.textAlign, 'center');
});

test('M1276 enhanced stackless host: nested save/save/restore/restore unwinds each level', () => {
  const { ctx, raw } = setup({ withStack: false });
  const g0 = ctx.createLinearGradient(0, 0, 10, 0);
  const p0 = ctx.createPattern({ width: 5, height: 5 }, 'repeat');
  const g1 = ctx.createLinearGradient(10, 0, 20, 0);
  const p1 = ctx.createPattern({ width: 6, height: 6 }, 'repeat');
  const g2 = ctx.createLinearGradient(20, 0, 30, 0);
  const p2 = ctx.createPattern({ width: 7, height: 7 }, 'repeat');

  ctx.fillStyle = g0;
  ctx.strokeStyle = p0;
  ctx.globalAlpha = 0.9;
  ctx.globalCompositeOperation = 'screen';
  ctx.lineWidth = 2;
  ctx.shadowColor = 'rgba(5, 6, 7, 0.25)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetX = 1;
  ctx.shadowOffsetY = 2;
  ctx.font = '16px serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  ctx.setLineDash([2, 2]);
  ctx.lineDashOffset = 0.5;
  ctx.translate(1, 2);
  const base = readWrappedState(ctx);
  const baseRaw = readRawState(raw);

  ctx.save();
  ctx.fillStyle = g1;
  ctx.strokeStyle = p1;
  ctx.globalAlpha = 0.6;
  ctx.globalCompositeOperation = 'multiply';
  ctx.lineWidth = 5;
  ctx.shadowColor = 'rgba(6, 7, 8, 0.5)';
  ctx.shadowBlur = 8;
  ctx.shadowOffsetX = -3;
  ctx.shadowOffsetY = 4;
  ctx.font = '20px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'bevel';
  ctx.setLineDash([4, 1]);
  ctx.lineDashOffset = 1.5;
  ctx.translate(10, 20);
  ctx.scale(2, 2);
  const level1 = readWrappedState(ctx);
  const level1Raw = readRawState(raw);

  ctx.save();
  ctx.fillStyle = g2;
  ctx.strokeStyle = p2;
  ctx.globalAlpha = 0.3;
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineWidth = 8;
  ctx.shadowColor = 'rgba(7, 8, 9, 0.75)';
  ctx.shadowBlur = 12;
  ctx.shadowOffsetX = 5;
  ctx.shadowOffsetY = -6;
  ctx.font = '24px serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.lineCap = 'square';
  ctx.lineJoin = 'round';
  ctx.setLineDash([9]);
  ctx.lineDashOffset = -2;
  ctx.translate(-2, -3);
  ctx.rotate(Math.PI / 2);
  const level2 = readWrappedState(ctx);
  assert.notDeepEqual(level2.matrix, level1.matrix);

  ctx.restore();
  const backTo1 = readWrappedState(ctx);
  assertStateEqual(backTo1, level1, 'inner restore -> level 1 wrapped');
  assertStateEqual(readRawState(raw), level1Raw, 'inner restore -> level 1 host');
  assert.equal(backTo1.fillStyle, g1, 'level-1 gradient restored by identity');
  assert.equal(backTo1.strokeStyle, p1, 'level-1 pattern restored by identity');

  ctx.restore();
  const backTo0 = readWrappedState(ctx);
  assertStateEqual(backTo0, base, 'outer restore -> base wrapped');
  assertStateEqual(readRawState(raw), baseRaw, 'outer restore -> base host');
  assert.equal(backTo0.fillStyle, g0, 'base gradient restored by identity');
  assert.equal(backTo0.strokeStyle, p0, 'base pattern restored by identity');
  assert.deepEqual(backTo0.matrix, { a: 1, b: 0, c: 0, d: 1, e: 1, f: 2 });
});

for (const withStack of [true, false]) {
  const label = withStack ? 'spec-stack host' : 'stackless host';

  test(`M1276 enhanced ${label}: restore() on an empty stack is a no-op and never throws`, () => {
    const { ctx, raw, backend, el } = setup({ withStack });
    const { gradient, pattern } = applyPreSaveState(ctx);
    const before = readWrappedState(ctx);
    const beforeRaw = readRawState(raw);
    const dirtyBefore = backend.getDirtyVersion(el);

    assert.doesNotThrow(() => {
      ctx.restore();
      ctx.restore();
      ctx.restore();
    });

    const after = readWrappedState(ctx);
    assertStateEqual(after, before, 'state never pops below the current state');
    assertStateEqual(readRawState(raw), beforeRaw, 'host state untouched by an empty-stack restore');
    assert.equal(after.fillStyle, gradient);
    assert.equal(after.strokeStyle, pattern);
    assert.deepEqual(after.matrix, before.matrix);
    assert.equal(backend.getDirtyVersion(el), dirtyBefore, 'restore is non-painting');
  });

  test(`M1276 enhanced ${label}: restore() on default state never throws and keeps defaults`, () => {
    const { ctx, raw } = setup({ withStack });
    assert.doesNotThrow(() => ctx.restore());
    const state = readWrappedState(ctx);
    assert.equal(state.globalAlpha, 1);
    assert.equal(state.globalCompositeOperation, 'source-over');
    assert.equal(state.lineWidth, 1);
    assert.equal(state.font, '10px sans-serif');
    assert.equal(state.textAlign, 'start');
    assert.deepEqual(state.matrix, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    assert.deepEqual(readRawState(raw).matrix, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  });
}

test('M1276 enhanced stackless host: transform matrix stack is written back to the host on restore', () => {
  const { ctx, raw } = setup({ withStack: false });
  ctx.translate(10, 20);
  ctx.scale(2, 3);
  const saved = { a: 2, b: 0, c: 0, d: 3, e: 10, f: 20 };
  assert.deepEqual(raw.getTransform(), saved);

  ctx.save();
  ctx.translate(100, 50);
  ctx.rotate(Math.PI / 4);
  ctx.setTransform(1, 1, 0, 1, 9, 9);
  assert.deepEqual(raw.getTransform(), { a: 1, b: 1, c: 0, d: 1, e: 9, f: 9 });
  ctx.restore();

  assert.deepEqual(raw.getTransform(), saved, 'host matrix restored by setTransform write-back');
  assert.deepEqual(readMatrixLike(ctx), saved, 'tracked getTransform matches the restored host matrix');
  ctx.translate(1, 2);
  assert.deepEqual(raw.getTransform(), { a: 2, b: 0, c: 0, d: 3, e: 12, f: 26 },
    'composing after restore starts from the restored matrix on the host too');

  // Nested matrix levels restore level by level.
  ctx.save();
  ctx.save();
  ctx.setTransform(5, 0, 0, 5, 5, 5);
  ctx.restore();
  assert.deepEqual(raw.getTransform(), { a: 2, b: 0, c: 0, d: 3, e: 12, f: 26 });
  ctx.restore();
  assert.deepEqual(raw.getTransform(), { a: 2, b: 0, c: 0, d: 3, e: 12, f: 26 });
  assert.deepEqual(readMatrixLike(ctx), { a: 2, b: 0, c: 0, d: 3, e: 12, f: 26 });
});
