// Fixed-width TextSlot L1 packer binding a preallocated TexInstance span inside the instance pool.
// Each TexInstance occupies TEX_STRIDE = 128 bytes starting at slotByteOffsetInPool + i*128.
// Dirty ranges are pool byte offsets [startByte, endByte), merged (adjacent/overlapping coalesced).
// Same-value updates return { changed:false, kernelSteps:0, measureTextCalls:0, dirtyRanges:[] }
// while preserving the previous overflow/needsLayout/tier so L2 routing is never lost.
// visibleDirtyRanges reports visible-view byte offsets [start, end) (bpe bytes per entry, matching
// applySlotOps SET_VISIBLE pushDirty); visiblePoolDirtyRanges reports the same in pool visible-buffer offsets.
// Pure JS ESM: no node:* imports, zero canvas measureText and zero kernel_step on L1 digit paths.

import { applySlotOps, mergeDirtyRanges, APPLY_STATE_PATCH, SET_VISIBLE, PATCH_VALUE_TYPES } from '../ir/slots.mjs';
import {
  packTextRun,
  lookupGlyphEntry,
  resolveCharAdvance,
  resolveKernDelta,
  resolveSizeBucketPx,
  normalizeGlyphUvRecord,
} from './pack-text-slots.mjs';
import { TEX_STRIDE, TEX_FLOATS, T_OFFSETS, T_INDEX } from './glyph-atlas-index.mjs';

const ASCII_DIGIT_START = 0x30;
const ASCII_DIGIT_END = 0x39;

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeRead(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeVisibleByteOffset(value, bpe) {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  const step = bpe && Number.isFinite(bpe) && bpe > 0 ? bpe : 2;
  return Math.floor(n / step) * step;
}

function sanitizeVisibleBaseInstance(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function normalizePoolTarget(targetInput, slotByteOffsetInPool, maxBytes, explicitPoolByteOffset, constructorOptions = {}) {
  if (targetInput == null) throw new TypeError('L1TextSlotPacker: target pool is required');
  let f32 = null;
  let poolByteOffset = explicitPoolByteOffset !== undefined ? Number(explicitPoolByteOffset) : undefined;
  let visibleU16 = constructorOptions.visibleU16 || constructorOptions.visible || null;
  let visiblePoolByteOffset = constructorOptions.visiblePoolByteOffset;
  let visibleStartInstanceIndex = constructorOptions.visibleStartInstanceIndex;
  let visibleViewByteBase = constructorOptions.visibleViewByteBase;

  if (targetInput instanceof ArrayBuffer) {
    f32 = new Float32Array(targetInput);
  } else if (ArrayBuffer.isView(targetInput) && !(targetInput instanceof DataView)) {
    f32 = targetInput instanceof Float32Array
      ? targetInput
      : new Float32Array(targetInput.buffer, targetInput.byteOffset, Math.floor(targetInput.byteLength / 4));
  } else if (typeof targetInput === 'object') {
    const inner = safeRead(targetInput, 'f32') || safeRead(targetInput, 'targetF32')
      || (safeRead(targetInput, 'views') && safeRead(safeRead(targetInput, 'views'), 'f32'))
      || (safeRead(targetInput, 'target') && safeRead(safeRead(targetInput, 'target'), 'f32'));
    if (inner instanceof ArrayBuffer) {
      f32 = new Float32Array(inner);
    } else if (inner && ArrayBuffer.isView(inner)) {
      f32 = inner instanceof Float32Array
        ? inner
        : new Float32Array(inner.buffer, inner.byteOffset, Math.floor(inner.byteLength / 4));
    } else if (targetInput.buffer instanceof ArrayBuffer) {
      f32 = new Float32Array(targetInput.buffer, targetInput.byteOffset || 0, targetInput.byteLength !== undefined ? Math.floor(targetInput.byteLength / 4) : undefined);
    } else if (targetInput.buffer && targetInput.byteLength !== undefined) {
      f32 = new Float32Array(targetInput.buffer, targetInput.byteOffset || 0, Math.floor(targetInput.byteLength / 4));
    }
    const targetPool = safeRead(targetInput, 'poolByteOffset');
    if (poolByteOffset === undefined && targetPool !== undefined) poolByteOffset = Number(targetPool);
    const targetView = safeRead(targetInput, 'viewByteOffset');
    if (poolByteOffset === undefined && targetView !== undefined) poolByteOffset = Number(targetView);
    const viewsObj = safeRead(targetInput, 'views');
    const nestedTarget = safeRead(targetInput, 'target');
    const fromTarget = safeRead(targetInput, 'visibleU16') || (viewsObj && safeRead(viewsObj, 'u16')) || safeRead(targetInput, 'visible')
      || (nestedTarget && (safeRead(nestedTarget, 'visible') || (safeRead(nestedTarget, 'views') && safeRead(safeRead(nestedTarget, 'views'), 'u16'))))
      || null;
    if (fromTarget) visibleU16 = fromTarget;
    const targetVisPool = safeRead(targetInput, 'visiblePoolByteOffset');
    if (visiblePoolByteOffset === undefined && targetVisPool !== undefined) visiblePoolByteOffset = targetVisPool;
    const targetVisStart = safeRead(targetInput, 'visibleStartInstanceIndex');
    if (visibleStartInstanceIndex === undefined && targetVisStart !== undefined) visibleStartInstanceIndex = targetVisStart;
    const targetVisBase = safeRead(targetInput, 'visibleViewByteBase');
    if (visibleViewByteBase === undefined && targetVisBase !== undefined) visibleViewByteBase = targetVisBase;
  }

  if (!f32) throw new TypeError('L1TextSlotPacker: expected Float32Array, ArrayBuffer or { f32, poolByteOffset } target');
  if (slotByteOffsetInPool % 4 !== 0) {
    throw new RangeError(`L1TextSlotPacker: slotByteOffsetInPool ${slotByteOffsetInPool} must be 4-byte aligned`);
  }

  const viewPoolBase = poolByteOffset !== undefined && Number.isFinite(poolByteOffset) ? poolByteOffset : 0;
  let localByteOffset = slotByteOffsetInPool - viewPoolBase;
  let effectivePoolBase = viewPoolBase;

  if (localByteOffset < 0 || localByteOffset + maxBytes > f32.byteLength) {
    if (slotByteOffsetInPool >= 0 && slotByteOffsetInPool + maxBytes <= f32.byteLength) {
      localByteOffset = slotByteOffsetInPool;
      effectivePoolBase = 0;
    } else {
      throw new RangeError(`L1TextSlotPacker: slot range [${slotByteOffsetInPool}, ${slotByteOffsetInPool + maxBytes}) exceeds f32 view byteLength ${f32.byteLength} (view pool base ${viewPoolBase})`);
    }
  }

  const bpe = visibleU16 ? (visibleU16.BYTES_PER_ELEMENT || 2) : 2;
  const visPoolByteOffset = sanitizeVisibleByteOffset(visiblePoolByteOffset, bpe);
  const baseInstance = sanitizeVisibleBaseInstance(
    visibleStartInstanceIndex,
    Math.round(visPoolByteOffset / bpe),
  );

  return {
    target: { f32, poolByteOffset: effectivePoolBase, visible: visibleU16 || undefined, visiblePoolByteOffset: visPoolByteOffset },
    f32,
    localByteOffset,
    localFloatOffset: localByteOffset / 4,
    poolByteOffset: effectivePoolBase,
    visibleU16,
    visiblePoolByteOffset: visPoolByteOffset,
    visibleBaseInstance: baseInstance,
    visibleViewByteBase: sanitizeVisibleByteOffset(visibleViewByteBase, bpe),
  };
}

export class L1TextSlotPacker {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') throw new TypeError('createTextSlotPacker: options object is required');
    let slotByteOffsetInPool;
    try {
      slotByteOffsetInPool = options.slotByteOffsetInPool !== undefined
        ? options.slotByteOffsetInPool
        : (options.slotByteOffset !== undefined ? options.slotByteOffset : 0);
    } catch {
      throw new TypeError('createTextSlotPacker: options object is required');
    }
    if (!Number.isInteger(slotByteOffsetInPool) || slotByteOffsetInPool < 0) {
      throw new RangeError(`createTextSlotPacker: slotByteOffsetInPool must be a non-negative integer, got ${slotByteOffsetInPool}`);
    }

    this.slotByteOffsetInPool = slotByteOffsetInPool;
    this.fixedWidthPx = finiteOr(Number(options.fixedWidthPx), 0);
    this.fixedHeightPx = finiteOr(Number(options.fixedHeightPx), 0);
    this.glyphProvider = options.glyphProvider || options.provider || null;
    const inferredFontSize = finiteOr(Number(options.fontSizePx), 16);
    const requestedMaxGlyphs = options.maxGlyphs !== undefined ? Number(options.maxGlyphs) : undefined;
    this.maxGlyphs = requestedMaxGlyphs !== undefined && Number.isFinite(requestedMaxGlyphs)
      ? Math.max(0, Math.floor(requestedMaxGlyphs))
      : (this.fixedWidthPx > 0 ? Math.max(4, Math.ceil(this.fixedWidthPx / Math.max(8, inferredFontSize * 0.5))) : 16);
    this.maxBytes = this.maxGlyphs * TEX_STRIDE;
    this.options = options;

    this.fontKeyId = options.fontKeyId !== undefined ? options.fontKeyId : (this.glyphProvider && this.glyphProvider.defaultFontKeyId !== undefined ? this.glyphProvider.defaultFontKeyId : 0);
    this.fontSizePx = finiteOr(Number(options.fontSizePx), 16);
    this.lineHeightPx = finiteOr(Number(options.lineHeightPx !== undefined ? options.lineHeightPx : options.lineHeight), Math.fround(this.fontSizePx * 1.2));
    this.letterSpacingPx = finiteOr(Number(options.letterSpacingPx), 0);
    this.align = options.align || options.textAlign || 'left';
    this.color = options.color !== undefined ? options.color : [1, 1, 1, 1];
    this.x = options.x !== undefined ? Number(options.x) : 0;
    this.y = options.y !== undefined ? Number(options.y) : 0;
    this.yIsBaseline = options.yIsBaseline !== undefined ? Boolean(options.yIsBaseline) : true;
    this.baselineY = options.baselineY;
    this.ascent = options.ascent;
    this.atlasPage = options.atlasPage !== undefined ? Number(options.atlasPage) : 0;
    this.sizeBucketPx = options.sizeBucketPx;
    this.opacity = options.opacity !== undefined ? Number(options.opacity) : 1;
    this.texMode = options.texMode;
    this.texSubFlags = options.texSubFlags;
    this._prebakeBucketPx = resolveSizeBucketPx(this.glyphProvider, this.fontSizePx, this.sizeBucketPx, options);
    this.strictHeight = options.strictHeight === true;
    this.strictWidth = options.strictWidth === true;
    this.clearOnOverflow = options.clearOnOverflow === true;

    this.dirtyRanges = [];
    this.dirtyByteRanges = [];
    this.dirtyByteTuples = [];
    this.dirtyRangesObjects = this.dirtyByteRanges;
    this._tuplePool = [];
    this._objectPool = [];
    this.lastDiff = null;
    this._hasValue = false;
    this._lastText = null;
    this._lastSignature = '';
    this._lastCount = 0;
    this._lastStatus = { overflow: false, needsLayout: false, tier: 1, reason: 'same-value' };
    this._activeBucketPx = this._prebakeBucketPx;
    this._activeTexMode = this.texMode;
    this._activeTexSubFlags = this.texSubFlags;
    this._activeFontSizePx = this.fontSizePx;
    this._activeAtlasPage = this.atlasPage;

    this._advanceCache = new Map();
    this._glyphCache = new Map();
    this._kernCache = new Map();
    this._digitAdvances = new Float64Array(10).fill(NaN);
    this._digitGlyphs = new Array(10).fill(null);

    this._prebakeCharacters();

    this._fastProvider = {
      fontKeyId: this.fontKeyId,
      defaultFontKeyId: this.fontKeyId,
      advancesIncludeLetterSpacing: Boolean(this.glyphProvider && this.glyphProvider.advancesIncludeLetterSpacing === true),
      getCharAdvance: (fk, cp) => {
        const fkUse = fk !== undefined ? fk : this._activePackFontKeyId;
        const bucket = this._activeBucketPx || 0;
        const key = `${String(fkUse)}|${bucket}|${cp}`;
        const cached = this._advanceCache.get(key);
        if (cached !== undefined) return cached;
        const adv = resolveCharAdvance(this.glyphProvider, fkUse, cp, bucket);
        if (adv !== undefined) this._advanceCache.set(key, adv);
        return adv;
      },
      resolveBaseAdvance: (fk, cp) => this._fastProvider.getCharAdvance(fk, cp),
      getGlyph: (fk, cp, sizeBucketPx) => {
        const fkUse = fk !== undefined ? fk : this._activePackFontKeyId;
        const bucket = sizeBucketPx !== undefined ? Number(sizeBucketPx) : (this._activeBucketPx || 0);
        const key = `${String(fkUse)}|${bucket}|${cp}`;
        const cached = this._glyphCache.get(key);
        if (cached !== undefined) return cached;
        const raw = lookupGlyphEntry(this.glyphProvider, fkUse, cp, bucket, true);
        if (raw == null) {
          this._glyphCache.set(key, null);
          return null;
        }
        const norm = normalizeGlyphUvRecord(raw, {
          fontSizePx: this._activeFontSizePx || this.fontSizePx,
          atlasPage: this._activeAtlasPage !== undefined ? this._activeAtlasPage : this.atlasPage,
          texMode: this._activeTexMode,
          texSubFlags: this._activeTexSubFlags,
        });
        if (norm) {
          if (!norm.advance) {
            const adv = this._fastProvider.getCharAdvance(fkUse, cp);
            if (adv !== undefined) norm.advance = adv;
          }
          this._glyphCache.set(key, norm);
          return norm;
        }
        this._glyphCache.set(key, null);
        return null;
      },
      getKerning: (fk, left, right) => {
        if (right === undefined) {
          const key = fk * 0x110000 + left;
          if (this._kernCache.has(key)) return this._kernCache.get(key);
          const v = resolveKernDelta(this.glyphProvider, this.fontKeyId, fk, left);
          this._kernCache.set(key, v);
          return v;
        }
        const key = left * 0x110000 + right;
        if (this._kernCache.has(key)) return this._kernCache.get(key);
        const v = resolveKernDelta(this.glyphProvider, fk, left, right);
        this._kernCache.set(key, v);
        return v;
      },
    };

    this.target = null;
    this.f32 = null;
    this.visibleU16 = null;
    this._localFloatOffset = 0;
    this._explicitPoolByteOffset = options.poolByteOffset;

    this._result = {
      changed: false,
      kernelSteps: 0,
      kernel_step: 0,
      measureTextCalls: 0,
      measureText: 0,
      dirtyRanges: this.dirtyRanges,
      dirtyByteRanges: this.dirtyByteRanges,
      count: 0,
      glyphCount: 0,
      instanceCount: 0,
      overflow: false,
      needsLayout: false,
      tier: 1,
      reason: 'same-value',
      byteOffset: this.slotByteOffsetInPool,
      byteLength: 0,
      startByte: this.slotByteOffsetInPool,
      endByte: this.slotByteOffsetInPool,
      visibleU16: null,
    };

    const initialTarget = options.target || options.pool || options.instancePool || options.targetF32 || options.targetF32View || options.buffer;
    if (initialTarget) this.bindTarget(initialTarget, options.poolByteOffset);
  }

  _prebakeCharacters() {
    const bucket = this._prebakeBucketPx || 0;
    for (let d = 0; d < 10; d += 1) {
      const cp = ASCII_DIGIT_START + d;
      const adv = resolveCharAdvance(this.glyphProvider, this.fontKeyId, cp, bucket);
      if (adv !== undefined) {
        this._digitAdvances[d] = adv;
        this._advanceCache.set(`${String(this.fontKeyId)}|${bucket}|${cp}`, adv);
        if (bucket !== 0) this._advanceCache.set(`${String(this.fontKeyId)}|0|${cp}`, adv);
      }
      const raw = lookupGlyphEntry(this.glyphProvider, this.fontKeyId, cp, bucket, true);
      if (raw != null) {
        const norm = normalizeGlyphUvRecord(raw, { fontSizePx: this.fontSizePx, atlasPage: this.atlasPage, texMode: this.texMode, texSubFlags: this.texSubFlags });
        if (norm) {
          if (adv !== undefined && norm.advance === 0) norm.advance = adv;
          this._digitGlyphs[d] = norm;
          this._glyphCache.set(`${String(this.fontKeyId)}|${bucket}|${cp}`, norm);
        }
      }
    }
    for (let cp = 0x20; cp < 0x7f; cp += 1) {
      if (cp >= ASCII_DIGIT_START && cp <= ASCII_DIGIT_END) continue;
      const adv = resolveCharAdvance(this.glyphProvider, this.fontKeyId, cp, bucket);
      if (adv !== undefined) {
        this._advanceCache.set(`${String(this.fontKeyId)}|${bucket}|${cp}`, adv);
        if (bucket !== 0) this._advanceCache.set(`${String(this.fontKeyId)}|0|${cp}`, adv);
      }
      const raw = lookupGlyphEntry(this.glyphProvider, this.fontKeyId, cp, bucket, true);
      if (raw != null) {
        const norm = normalizeGlyphUvRecord(raw, { fontSizePx: this.fontSizePx, atlasPage: this.atlasPage, texMode: this.texMode, texSubFlags: this.texSubFlags });
        if (norm) this._glyphCache.set(`${String(this.fontKeyId)}|${bucket}|${cp}`, norm);
      }
    }
  }

  bindTarget(targetInput, poolByteOffset) {
    const explicitPool = poolByteOffset !== undefined ? poolByteOffset : this._explicitPoolByteOffset;
    const resolved = normalizePoolTarget(targetInput, this.slotByteOffsetInPool, this.maxBytes, explicitPool, this.options);
    this.target = resolved.target;
    this.f32 = resolved.f32;
    this._localByteOffset = resolved.localByteOffset;
    this._localFloatOffset = resolved.localFloatOffset;
    this._targetViewPoolByteOffset = resolved.poolByteOffset;
    this.visibleU16 = resolved.visibleU16;
    this._visiblePoolByteOffset = resolved.visiblePoolByteOffset;
    this._visibleBaseInstance = resolved.visibleBaseInstance;
    this._visibleViewByteBase = resolved.visibleViewByteBase;
    const inputPool = safeRead(targetInput, 'poolByteOffset');
    if (targetInput && typeof targetInput === 'object' && inputPool !== undefined) {
      this._explicitPoolByteOffset = Number(inputPool);
    } else if (poolByteOffset !== undefined) {
      this._explicitPoolByteOffset = Number(poolByteOffset);
    }
    this._hasValue = false;
    this._lastText = null;
    this._lastSignature = '';
    this._lastCount = 0;
    this._lastBoundInput = targetInput;
    this._result.visibleU16 = this.visibleU16;
    this._result.count = 0;
    this._result.glyphCount = 0;
    this._result.instanceCount = 0;
    return this;
  }

  bindPool(targetInput, poolByteOffset) {
    return this.bindTarget(targetInput, poolByteOffset);
  }

  _resolveUpdateTarget(optionsOrTarget) {
    let opts = optionsOrTarget || {};
    if (ArrayBuffer.isView(opts) || opts instanceof ArrayBuffer || (opts && opts.f32 && opts.color === undefined && opts.align === undefined)) {
      opts = { target: opts };
    }
    const boundTarget = opts.target || opts.pool || opts.targetF32 || opts.targetF32View;
    if (boundTarget) {
      if (boundTarget !== this._lastBoundInput || (opts.poolByteOffset !== undefined && opts.poolByteOffset !== this._explicitPoolByteOffset)) {
        this.bindTarget(boundTarget, opts.poolByteOffset);
        this._lastBoundInput = boundTarget;
      }
    } else if (!this.f32) {
      const lateTarget = (this.target && (this.target.f32 || this.target.buffer) && this.target !== this._lastBoundInput ? this.target : null)
        || this.targetF32 || this.pool || this.buffer || null;
      if (lateTarget) {
        this.bindTarget(lateTarget, this._explicitPoolByteOffset);
      } else {
        throw new Error('L1TextSlotPacker.update: target not bound; pass target/targetF32 to createTextSlotPacker or update');
      }
    }
    return opts;
  }

  _shortCircuitResult() {
    this.dirtyRanges.length = 0;
    this.dirtyByteRanges.length = 0;
    this.dirtyByteTuples.length = 0;
    return {
      changed: false,
      kernelSteps: 0,
      kernel_step: 0,
      measureTextCalls: 0,
      measureText: 0,
      dirtyRanges: [],
      dirtyByteRanges: [],
      visibleDirtyRanges: [],
      visibleDirtyByteRanges: [],
      visiblePoolDirtyRanges: [],
      visibleViewByteBase: this._visibleViewByteBase || 0,
      visiblePoolByteOffset: this._visiblePoolByteOffset || 0,
      count: this._lastCount,
      glyphCount: this._lastCount,
      instanceCount: this._lastCount,
      overflow: this._lastStatus.overflow,
      needsLayout: this._lastStatus.needsLayout,
      tier: this._lastStatus.tier,
      reason: this._lastStatus.overflow || this._lastStatus.needsLayout ? this._lastStatus.reason : 'same-value',
      byteOffset: this.slotByteOffsetInPool,
      byteLength: 0,
      startByte: this.slotByteOffsetInPool,
      endByte: this.slotByteOffsetInPool,
      visibleU16: this.visibleU16,
      valuesSnapshot: this._lastValuesSnapshot ? this._lastValuesSnapshot.slice() : new Float32Array(0),
      pack: this._lastPack || null,
    };
  }

  _adoptDirtyRanges(rawRanges) {
    this.dirtyRanges.length = 0;
    this.dirtyByteRanges.length = 0;
    this.dirtyByteTuples.length = 0;
    if (!rawRanges || rawRanges.length === 0) return 0;

    const merged = mergeDirtyRanges(rawRanges);
    let byteSum = 0;
    for (let i = 0; i < merged.length; i += 1) {
      const item = merged[i];
      const start = Array.isArray(item) ? item[0] : item.start;
      const end = Array.isArray(item) ? item[1] : item.end;
      if (end <= start) continue;
      let tuple = this._tuplePool[i];
      if (!tuple) {
        tuple = [start, end];
        this._tuplePool[i] = tuple;
      } else {
        tuple[0] = start;
        tuple[1] = end;
      }
      this.dirtyRanges.push(tuple);
      this.dirtyByteTuples.push(tuple);

      let obj = this._objectPool[i];
      if (!obj) {
        obj = { start, end };
        this._objectPool[i] = obj;
      } else {
        obj.start = start;
        obj.end = end;
      }
      this.dirtyByteRanges.push(obj);
      byteSum += end - start;
    }
    this._tuplePool.length = merged.length;
    this._objectPool.length = merged.length;
    return byteSum;
  }

  update(text, optionsOrTarget) {
    const opts = this._resolveUpdateTarget(optionsOrTarget);
    const value = text == null ? '' : String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const colorKey = opts.color !== undefined ? opts.color : this.color;
    let colorSig;
    if (colorKey == null || typeof colorKey === 'string') colorSig = String(colorKey);
    else if (typeof colorKey.length === 'number') colorSig = `${colorKey[0]},${colorKey[1]},${colorKey[2]},${colorKey[3]}`;
    else colorSig = `${colorKey.r},${colorKey.g},${colorKey.b},${colorKey.a}`;
    const align = opts.align || opts.textAlign || this.align;
    const letterSpacingPx = opts.letterSpacingPx !== undefined ? Number(opts.letterSpacingPx) : this.letterSpacingPx;
    const fontSizePx = opts.fontSizePx !== undefined ? Number(opts.fontSizePx) : this.fontSizePx;
    const opacity = opts.opacity !== undefined ? Number(opts.opacity) : this.opacity;
    const lineHeightPx = opts.lineHeightPx !== undefined ? Number(opts.lineHeightPx) : (opts.lineHeight !== undefined ? Number(opts.lineHeight) : this.lineHeightPx);
    const xVal = opts.x !== undefined ? Number(opts.x) : this.x;
    const yVal = opts.y !== undefined ? Number(opts.y) : this.y;
    const yIsBaseline = opts.yIsBaseline !== undefined ? Boolean(opts.yIsBaseline) : this.yIsBaseline;
    const baselineY = opts.baselineY !== undefined ? opts.baselineY : this.baselineY;
    const ascent = opts.ascent !== undefined ? opts.ascent : this.ascent;
    const fontKeyId = opts.fontKeyId !== undefined ? opts.fontKeyId : this.fontKeyId;
    const atlasPage = opts.atlasPage !== undefined ? Number(opts.atlasPage) : this.atlasPage;
    const explicitBucket = opts.sizeBucketPx !== undefined ? opts.sizeBucketPx : this.sizeBucketPx;
    const sizeBucketPx = resolveSizeBucketPx(this.glyphProvider, fontSizePx, explicitBucket, opts);
    const maxWidthPx = opts.maxWidthPx !== undefined
      ? opts.maxWidthPx
      : (this.options.maxWidthPx !== undefined
        ? this.options.maxWidthPx
        : ((this.strictWidth || align !== 'left') && this.fixedWidthPx > 0 ? this.fixedWidthPx : undefined));
    const alignWidthPx = opts.alignWidthPx;
    const texMode = opts.texMode !== undefined ? opts.texMode : (this.texMode !== undefined ? this.texMode : this.options.texMode);
    const texSubFlags = opts.texSubFlags !== undefined ? opts.texSubFlags : (this.texSubFlags !== undefined ? this.texSubFlags : this.options.texSubFlags);

    const signature = [
      colorSig, align, letterSpacingPx, fontSizePx, opacity,
      xVal, yVal, yIsBaseline ? 1 : 0, baselineY, ascent,
      lineHeightPx, fontKeyId, sizeBucketPx, atlasPage,
      maxWidthPx, alignWidthPx, texMode, texSubFlags,
    ].join('|');

    if (this._hasValue && value === this._lastText && signature === this._lastSignature) {
      return this._shortCircuitResult();
    }

    const prevCount = this._hasValue ? this._lastCount : 0;

    // Normalized glyph records bake atlasPage/texMode/texSubFlags/fontSizePx
    // as defaults at normalize time, so a change must drop cached entries or
    // the new defaults never reach glyphs that omit them. All four are
    // already in the signature above, so identical values never repaint.
    const glyphDefaultsChanged = texMode !== this._activeTexMode
      || texSubFlags !== this._activeTexSubFlags
      || atlasPage !== this._activeAtlasPage
      || fontSizePx !== this._activeFontSizePx;
    this._activeTexMode = texMode;
    this._activeTexSubFlags = texSubFlags;
    this._activeBucketPx = sizeBucketPx;
    this._activePackFontKeyId = fontKeyId;
    this._activeFontSizePx = fontSizePx;
    this._activeAtlasPage = atlasPage;
    if (glyphDefaultsChanged) {
      this._glyphCache.clear();
      this._digitGlyphs.fill(null);
      // _prebakeCharacters uses the constructor defaults (this.texMode etc.),
      // so temporarily point them at the active per-update values.
      const ctorTexMode = this.texMode;
      const ctorTexSubFlags = this.texSubFlags;
      const ctorFontSizePx = this.fontSizePx;
      const ctorAtlasPage = this.atlasPage;
      this.texMode = texMode;
      this.texSubFlags = texSubFlags;
      this.fontSizePx = fontSizePx;
      this.atlasPage = atlasPage;
      this._prebakeCharacters();
      this.texMode = ctorTexMode;
      this.texSubFlags = ctorTexSubFlags;
      this.fontSizePx = ctorFontSizePx;
      this.atlasPage = ctorAtlasPage;
    }

    const pack = packTextRun({
      text: value,
      x: xVal,
      y: yVal,
      yIsBaseline,
      baselineY,
      ascent,
      color: colorKey,
      fontKeyId,
      fontSizePx,
      lineHeightPx,
      letterSpacingPx,
      align,
      maxWidthPx,
      atlasPage,
      sizeBucketPx,
      opacity,
    }, this._fastProvider, {
      targetF32: this.f32,
      localByteOffset: this._localByteOffset,
      maxGlyphs: this.maxGlyphs,
      prevInstanceCount: prevCount,
      byteOffset: this.slotByteOffsetInPool,
      visibleU16: this.visibleU16,
      visiblePoolByteOffset: this._visiblePoolByteOffset,
      visibleStartInstanceIndex: this._visibleBaseInstance,
      visibleViewByteBase: this._visibleViewByteBase,
      clearTail: true,
      texMode,
      texSubFlags,
    });

    let overflow = pack.overflow;
    let needsLayout = pack.needsLayout;
    let reason = pack.reason;
    let extraVisibleDirty = null;
    if (this.strictHeight && this.fixedHeightPx > 0 && pack.totalHeight > this.fixedHeightPx + 1e-4) {
      overflow = true;
      needsLayout = true;
      reason = 'height-overflow';
    }

    let effectiveCount = pack.count;
    let rawDirty = pack.dirtyRanges;
    if (overflow && this.clearOnOverflow) {
      extraVisibleDirty = this._zeroWholeSlot();
      effectiveCount = 0;
      rawDirty = [[this.slotByteOffsetInPool, this.slotByteOffsetInPool + this.maxBytes]];
      reason = reason || 'l1-overflow';
    }

    const byteLength = this._adoptDirtyRanges(rawDirty);
    const dirtySnapshot = this.dirtyRanges.map(([s, e]) => [s, e]);
    const firstStart = dirtySnapshot.length > 0 ? dirtySnapshot[0][0] : this.slotByteOffsetInPool;
    const lastEnd = dirtySnapshot.length > 0 ? dirtySnapshot[dirtySnapshot.length - 1][1] : this.slotByteOffsetInPool;

    const visibleDirtyMerged = mergeDirtyRanges(pack.visibleDirtyRanges || []);
    if (extraVisibleDirty) {
      for (const r of extraVisibleDirty) visibleDirtyMerged.push(r);
    }
    const finalVisibleDirty = visibleDirtyMerged.length > 0
      ? mergeDirtyRanges(visibleDirtyMerged).map(([s, e]) => [s, e])
      : [];
    let visibleDirtyPoolMerged = mergeDirtyRanges(pack.visiblePoolDirtyRanges || []);
    if (extraVisibleDirty && extraVisibleDirty.length > 0) {
      const viewShift = (this._visiblePoolByteOffset || 0) - (this._visibleViewByteBase || 0);
      const extraPool = extraVisibleDirty.map(([s, e]) => [s + viewShift, e + viewShift]);
      visibleDirtyPoolMerged = mergeDirtyRanges([...visibleDirtyPoolMerged, ...extraPool]);
    }

    this._hasValue = true;
    this._lastText = value;
    this._lastSignature = signature;
    this._lastValuesSnapshot = pack.valuesSnapshot ? pack.valuesSnapshot.slice() : null;
    this._lastPack = pack;
    this._lastCount = effectiveCount;
    this._lastStatus = {
      overflow,
      needsLayout,
      tier: needsLayout ? 2 : 1,
      reason: needsLayout ? reason : 'ok',
    };

    const changed = dirtySnapshot.length > 0 || (finalVisibleDirty.length > 0);
    this._result = {
      changed,
      kernelSteps: 0,
      kernel_step: 0,
      measureTextCalls: 0,
      measureText: 0,
      dirtyRanges: dirtySnapshot,
      dirtyByteRanges: dirtySnapshot.map(([s, e]) => ({ start: s, end: e })),
      visibleDirtyRanges: finalVisibleDirty,
      visibleDirtyByteRanges: finalVisibleDirty.map(([start, end]) => ({ start, end })),
      visiblePoolDirtyRanges: visibleDirtyPoolMerged.map(([s, e]) => [s, e]),
      visibleViewByteBase: this._visibleViewByteBase || 0,
      visiblePoolByteOffset: this._visiblePoolByteOffset || 0,
      count: effectiveCount,
      glyphCount: effectiveCount,
      instanceCount: effectiveCount,
      overflow,
      needsLayout,
      tier: needsLayout ? 2 : 1,
      reason: needsLayout ? reason : 'ok',
      byteOffset: firstStart,
      byteLength,
      startByte: firstStart,
      endByte: lastEnd,
      visibleU16: this.visibleU16,
      valuesSnapshot: pack.valuesSnapshot,
      pack,
    };
    return this._result;
  }

  _zeroWholeSlot() {
    const startFloat = this._localFloatOffset;
    this.f32.fill(0, startFloat, startFloat + this.maxBytes / 4);
    if (this.visibleU16) {
      const bpe = this.visibleU16.BYTES_PER_ELEMENT || 2;
      const baseInstance = Math.round(this.slotByteOffsetInPool / TEX_STRIDE) - (this._visibleBaseInstance || 0);
      const out = [];
      for (let i = 0; i < this.maxGlyphs; i += 1) {
        const idx = baseInstance + i;
        if (idx < 0 || idx >= this.visibleU16.length) continue;
        if (this.visibleU16[idx] !== 0) {
          this.visibleU16[idx] = 0;
          out.push([idx * bpe, idx * bpe + bpe]);
        }
      }
      return out;
    }
    return null;
  }

  updateViaSlotOps(text, optionsOrTarget) {
    const res = this.update(text, optionsOrTarget);
    if (!res.changed) {
      this.lastSlotOpsDirtyRanges = [];
      return res;
    }

    const poolBase = this.target ? (this.target.poolByteOffset || 0) : (this._targetViewPoolByteOffset || 0);
    const viewByteStart = this.slotByteOffsetInPool - poolBase;
    const collected = [];
    if (res.dirtyRanges.length) {
      const table = [];
      for (let r = 0; r < res.dirtyRanges.length; r += 1) {
        const [s, e] = res.dirtyRanges[r];
        for (let poolByte = s; poolByte < e; poolByte += 4) {
          const viewByte = viewByteStart + (poolByte - this.slotByteOffsetInPool);
          table.push([poolByte, PATCH_VALUE_TYPES.F32, this.f32[viewByte / 4]]);
        }
      }
      applySlotOps({ f32: this.f32, poolByteOffset: poolBase }, [[APPLY_STATE_PATCH, table]], collected);
    }

    if (this.visibleU16 && res.visibleDirtyRanges && res.visibleDirtyRanges.length) {
      const bpe = this.visibleU16.BYTES_PER_ELEMENT || 2;
      const visBasePool = this._visiblePoolByteOffset || 0;
      const ops = [];
      for (const [s, e] of res.visibleDirtyRanges) {
        for (let b = s; b < e; b += bpe) ops.push([SET_VISIBLE, b, this.visibleU16[b / bpe]]);
      }
      applySlotOps({ visible: this.visibleU16, visiblePoolByteOffset: visBasePool, poolByteOffset: visBasePool }, ops, collected);
    }
    this.lastSlotOpsDirtyRanges = mergeDirtyRanges(collected.map((d) => [d.start !== undefined ? d.start : d[0], d.end !== undefined ? d.end : d[1]]));
    return res;
  }
}

export function createTextSlotPacker(options) {
  return new L1TextSlotPacker(options);
}

export { T_OFFSETS, T_INDEX };
export default createTextSlotPacker;
