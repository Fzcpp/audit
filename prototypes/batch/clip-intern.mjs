// Numeric value-intern for hardware-stencil clip sets (audit/docs/03 §5.2).
// - A clip shape is immutable canonical data (flags + rect[4] + world[6] + radii[8]).
// - Clip chains are interned incrementally with a (parentClipSetId, shapeKey) memo:
//   equal numeric content always maps to the same numeric id, differing content (even 0.01px)
//   maps to a different id. Array/object identity is irrelevant.

export const CLIP_FLAGS = Object.freeze({
  IS_RADIUS_SHAPE: 1,
  IS_CLIP_SHAPE: 2,
  HAS_WORLD: 4,
});

const IDENTITY_WORLD = Object.freeze([1, 0, 0, 1, 0, 0]);

function f32(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`clip ${label}: expected finite number, got ${value}`);
  }
  const rounded = Math.fround(value);
  return rounded === 0 ? 0 : rounded;
}

function normalizeRadiiFlat(radii) {
  if (typeof radii === 'number') {
    const r = Math.max(0, f32(radii, 'radii'));
    return [r, r, r, r, r, r, r, r];
  }
  if (Array.isArray(radii) && radii.length === 8 && radii.every((v) => typeof v === 'number')) {
    return radii.map((v, i) => Math.max(0, f32(v, `radii[${i}]`)));
  }
  if (Array.isArray(radii) && radii.length === 4) {
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      const entry = radii[i];
      if (typeof entry === 'number') {
        const r = Math.max(0, f32(entry, `radii[${i}]`));
        out.push(r, r);
      } else if (Array.isArray(entry) && entry.length === 2) {
        out.push(Math.max(0, f32(entry[0], `radii[${i}][0]`)), Math.max(0, f32(entry[1], `radii[${i}][1]`)));
      } else {
        throw new TypeError('clip radii: each corner must be a number or [rx, ry]');
      }
    }
    return out;
  }
  throw new TypeError('clip radii: expected number, 4 corner pairs or 8 flat numbers');
}

function normalizeWorld(world) {
  if (world === undefined || world === null) return { world: IDENTITY_WORLD, hasWorld: false };
  if (!Array.isArray(world) || world.length !== 6) throw new TypeError('clip world: expected [a, b, c, d, e, f]');
  const values = world.map((v, i) => f32(v, `world[${i}]`));
  const isIdentity = values.every((v, i) => v === IDENTITY_WORLD[i]);
  if (isIdentity) return { world: IDENTITY_WORLD, hasWorld: false };
  return { world: values, hasWorld: true };
}

export function normalizeClipShape(input) {
  if (!input || typeof input !== 'object') throw new TypeError('clip shape: expected object');
  if (!Array.isArray(input.rect) || input.rect.length !== 4) throw new TypeError('clip shape.rect: expected [x, y, w, h]');
  const rect = input.rect.map((v, i) => f32(v, `rect[${i}]`));
  const radii = normalizeRadiiFlat(input.radii === undefined ? 0 : input.radii);
  const { world, hasWorld } = normalizeWorld(input.world);
  let flags;
  if (input.flags !== undefined) {
    if (!Number.isInteger(input.flags) || input.flags < 0 || input.flags > 7) {
      throw new RangeError(`clip flags: expected integer in [0, 7], got ${input.flags}`);
    }
    flags = (input.flags & 3) | (hasWorld ? CLIP_FLAGS.HAS_WORLD : 0);
  } else {
    const isRadiusShape = input.isRadiusShape === undefined ? !input.isClipShape : Boolean(input.isRadiusShape);
    const isClipShape = Boolean(input.isClipShape);
    flags = (isRadiusShape ? CLIP_FLAGS.IS_RADIUS_SHAPE : 0)
      | (isClipShape ? CLIP_FLAGS.IS_CLIP_SHAPE : 0)
      | (hasWorld ? CLIP_FLAGS.HAS_WORLD : 0);
  }
  const key = `${flags}|${rect.join(',')}|${world.join(',')}|${radii.join(',')}`;
  return Object.freeze({
    flags,
    rect: Object.freeze(rect),
    world: Object.freeze(world),
    radii: Object.freeze(radii),
    key,
  });
}

export class ClipInterner {
  constructor() {
    this._sets = [Object.freeze({ id: 0, parentId: -1, shape: null, chain: Object.freeze([]), shapeCount: 0 })];
    this._memo = new Map();
    this._shapes = [];
    this._shapeIndex = new Map();
    this.stats = {
      shapeLookups: 0,
      shapeHits: 0,
      shapeMisses: 0,
      clipSetLookups: 0,
      clipSetHits: 0,
      clipSetMisses: 0,
    };
  }

  get size() {
    return this._sets.length;
  }

  get clipSetCount() {
    return this._sets.length - 1;
  }

  get shapeCount() {
    return this._shapes.length;
  }

  internShape(input) {
    const shape = normalizeClipShape(input);
    this.stats.shapeLookups += 1;
    const existing = this._shapeIndex.get(shape.key);
    if (existing !== undefined) {
      this.stats.shapeHits += 1;
      return existing;
    }
    this.stats.shapeMisses += 1;
    const index = this._shapes.length;
    const record = Object.freeze({ ...shape, templateIndex: index });
    this._shapes.push(record);
    this._shapeIndex.set(shape.key, index);
    return index;
  }

  intern(parentId, shapeInput) {
    if (!Number.isInteger(parentId) || parentId < 0 || parentId >= this._sets.length) {
      throw new RangeError(`clip intern: unknown parentClipSetId ${parentId}`);
    }
    const shapeIndex = this.internShape(shapeInput);
    this.stats.clipSetLookups += 1;
    const shape = this._shapes[shapeIndex];
    const memoKey = `${parentId}|${shape.key}`;
    const existing = this._memo.get(memoKey);
    if (existing !== undefined) {
      this.stats.clipSetHits += 1;
      return existing;
    }
    this.stats.clipSetMisses += 1;
    const id = this._sets.length;
    const parent = this._sets[parentId];
    const chain = Object.freeze(parent.chain.concat([shape]));
    this._sets.push(Object.freeze({ id, parentId, shape, chain, shapeCount: chain.length }));
    this._memo.set(memoKey, id);
    return id;
  }

  internChain(shapes) {
    if (!Array.isArray(shapes)) throw new TypeError('clip internChain: expected array');
    let id = 0;
    for (const shape of shapes) id = this.intern(id, shape);
    return id;
  }

  getClipSet(id) {
    if (!Number.isInteger(id) || id < 0 || id >= this._sets.length) return null;
    return this._sets[id];
  }

  getChain(id) {
    const set = this.getClipSet(id);
    return set ? set.chain : null;
  }

  getTemplateShapes() {
    return this._shapes.slice();
  }

  snapshot() {
    return {
      clipSetCount: this.clipSetCount,
      shapeCount: this.shapeCount,
      stats: { ...this.stats },
      sets: this._sets.map((set) => ({
        id: set.id,
        parentId: set.parentId,
        shapeKey: set.shape ? set.shape.key : null,
        shapeCount: set.shapeCount,
        chainTemplateIndices: set.chain.map((shape) => shape.templateIndex),
      })),
      shapes: this._shapes.map((shape) => ({
        templateIndex: shape.templateIndex,
        key: shape.key,
        flags: shape.flags,
        rect: Array.from(shape.rect),
        radii: Array.from(shape.radii),
        world: Array.from(shape.world),
      })),
    };
  }
}

export function clipShapeTemplateCount(interner) {
  return interner.getTemplateShapes().length;
}
