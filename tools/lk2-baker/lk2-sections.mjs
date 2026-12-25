import { asUint8Array, readVarint5, writeVarint5At } from '../../src/ir/bytes.mjs';
import { buildContainer, openContainer } from '../../src/ir/container.mjs';
import {
  ROOT_SENTINEL,
  VARINT_SLOT_BYTES,
  patchFrameAndViewport,
  patchNodeIds,
  validateLk2Header,
} from '../../src/ir/lk2-patch.mjs';
import { normalizeViewport } from '../../src/lk2/frame.mjs';
import { assertFrameSlotsMatchLayout, parseSelfContainedDeltaTemplateLayout } from './lk2-delta-layout.mjs';
import {
  DEFAULT_SCHEMA_HASH,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  compileAir1Package,
} from '../compiler/compile-templates.mjs';

export {
  SEC_LK2_TEMPLATES,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_VARINT5_SLOTS,
  ROOT_SENTINEL,
  VARINT_SLOT_BYTES,
};

export const CONTAINER_FLAG_HAS_LK2_BLOB = 0x02;
export const LK2_ROOT_LOCAL_PARENT_I32 = -1;
export const LK2_NO_PARENT_SLOT_I32 = -1;
export const MAX_VARINT5_VALUE = 0xffffffff;

export const LK2_SECTION_SCHEMAS = Object.freeze({
  SEC_LK2_TEMPLATES: Object.freeze({
    name: 'SEC_LK2_TEMPLATES',
    sectionType: SEC_LK2_TEMPLATES,
    elementStride: 1,
    view: 'viewU8',
    fields: Object.freeze([]),
  }),
  SEC_LK2_FRAME_DIR: Object.freeze({
    name: 'SEC_LK2_FRAME_DIR',
    sectionType: SEC_LK2_FRAME_DIR,
    elementStride: 16,
    view: 'viewU32',
    fields: Object.freeze(['lk2ByteOffsetInSection', 'lk2ByteLength', 'firstSlotIndex', 'slotCount']),
  }),
  SEC_LK2_VARINT5_SLOTS: Object.freeze({
    name: 'SEC_LK2_VARINT5_SLOTS',
    sectionType: SEC_LK2_VARINT5_SLOTS,
    elementStride: 16,
    view: 'viewI32',
    fields: Object.freeze(['nodeIdOffset', 'localIndex', 'localParentIndex', 'parentIdOffset']),
  }),
});

const LK2_SECTION_TYPE_SET = new Set([SEC_LK2_TEMPLATES, SEC_LK2_FRAME_DIR, SEC_LK2_VARINT5_SLOTS]);

export function isLk2SectionType(sectionType) {
  return LK2_SECTION_TYPE_SET.has(sectionType);
}

function assertNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new RangeError(`${label}: expected non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

export function assertVarint5Value(value, label = 'varint5') {
  if (!Number.isInteger(value) || value < 0 || value > MAX_VARINT5_VALUE) {
    throw new RangeError(`${label}: expected u32 integer in [0, 4294967295], got ${String(value)}`);
  }
  return value;
}

export function encodeVarint5Slot(value) {
  assertVarint5Value(value, 'encodeVarint5Slot');
  const out = new Uint8Array(VARINT_SLOT_BYTES);
  writeVarint5At(out, 0, value);
  return out;
}

export function decodeVarint5Slot(bytes, byteOffset = 0) {
  const view = asUint8Array(bytes);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset + VARINT_SLOT_BYTES > view.byteLength) {
    throw new RangeError(`decodeVarint5Slot: offset ${byteOffset} out of bounds for 5-byte slot (byteLength=${view.byteLength})`);
  }
  return readVarint5(view, byteOffset);
}

// Mirrors v2.rs Reader::varint (up to 5 bytes, 5th byte <= 0x0F, early termination allowed).
export function decodeKernelVarint(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset >= bytes.byteLength) {
    throw new RangeError(`decodeKernelVarint: offset ${byteOffset} out of bounds`);
  }
  let value = 0;
  for (let index = 0; index < 5; index += 1) {
    const pos = byteOffset + index;
    if (pos >= bytes.byteLength) throw new RangeError('decodeKernelVarint: truncated varint');
    const byte = bytes[pos];
    if (index === 4 && byte > 0x0f) throw new Error('decodeKernelVarint: u32 varint overflow');
    value += (byte & 0x7f) * (2 ** (index * 7));
    if ((byte & 0x80) === 0) return { value: value >>> 0, nextOffset: pos + 1, bytesRead: index + 1 };
  }
  throw new Error('decodeKernelVarint: unterminated u32 varint after 5 bytes');
}

function frameHeaderByteLength(frameBytes, headerByteLengthLabel) {
  if (frameBytes.byteLength === 0) return 0;
  const header = validateLk2Header(frameBytes);
  return header.bodyOffset;
}

function assertSlotIntervalClear(intervals, start, label) {
  const end = start + VARINT_SLOT_BYTES;
  for (const [otherStart, otherEnd] of intervals) {
    if (start < otherEnd && end > otherStart) {
      throw new Error(`${label}: overlapping 5-byte slots [${otherStart}, ${otherEnd}) and [${start}, ${end})`);
    }
  }
  intervals.push([start, end]);
}

function normalizeFrameSlots(frame, frameIndex, frameByteLength, frameHeaderBytes = 0) {
  const rawSlots = frame.slots || frame.varint5Slots || frame.descriptors;
  if (!Array.isArray(rawSlots)) {
    throw new TypeError(`frames[${frameIndex}].slots must be an array`);
  }
  const intervals = [];
  const ordered = rawSlots.map((s, k) => {
    if (s === null || typeof s !== 'object') throw new TypeError(`frames[${frameIndex}].slots[${k}] must be an object`);
    const nodeIdOffset = s.nodeIdOffset !== undefined ? s.nodeIdOffset : s.nodeIdByteOffset;
    const parentIdOffset = s.parentIdOffset !== undefined ? s.parentIdOffset : null;
    const localIndex = s.localIndex !== undefined ? s.localIndex : k;
    let localParentRaw = s.localParentIndex;
    if (localParentRaw === undefined) localParentRaw = s.parentLocalIndex;
    const isRoot = s.isRoot === true || localParentRaw === null || localParentRaw === undefined || localParentRaw === -1;
    const localParentIndex = isRoot ? LK2_ROOT_LOCAL_PARENT_I32 : localParentRaw;

    assertNonNegInt(nodeIdOffset, `frames[${frameIndex}].slots[${k}].nodeIdOffset`);
    assertNonNegInt(localIndex, `frames[${frameIndex}].slots[${k}].localIndex`);
    if (localParentIndex !== LK2_ROOT_LOCAL_PARENT_I32) {
      assertNonNegInt(localParentIndex, `frames[${frameIndex}].slots[${k}].localParentIndex`);
      if (localParentIndex >= localIndex) {
        throw new RangeError(`frames[${frameIndex}].slots[${k}]: localParentIndex ${localParentIndex} must be < localIndex ${localIndex}`);
      }
    }

    let encodedParentOffset = LK2_NO_PARENT_SLOT_I32;
    if (!isRoot && (parentIdOffset === undefined || parentIdOffset === null || parentIdOffset === -1)) {
      throw new RangeError(`frames[${frameIndex}].slots[${k}]: non-root slot (localIndex ${localIndex}, localParentIndex ${localParentIndex}) requires an explicit parentIdOffset >= 0, got ${String(parentIdOffset)}`);
    }
    if (!isRoot && parentIdOffset !== undefined && parentIdOffset !== null && parentIdOffset !== -1) {
      assertNonNegInt(parentIdOffset, `frames[${frameIndex}].slots[${k}].parentIdOffset`);
      encodedParentOffset = parentIdOffset;
    } else if (isRoot) {
      const rootParentIdOffset = s.parentIdOffset !== undefined ? s.parentIdOffset : (s.sourceParentIdOffset !== undefined ? s.sourceParentIdOffset : null);
      if (rootParentIdOffset !== undefined && rootParentIdOffset !== null && rootParentIdOffset !== -1) {
        throw new RangeError(`frames[${frameIndex}].slots[${k}]: root slot parentIdOffset ${rootParentIdOffset} must be -1 in SEC_LK2_VARINT5_SLOTS (encodeRootParentSlot is not a supported flag)`);
      }
    }

    if (nodeIdOffset < frameHeaderBytes) {
      throw new RangeError(`frames[${frameIndex}].slots[${k}]: nodeIdOffset ${nodeIdOffset} overlaps LK2 header [0, ${frameHeaderBytes})`);
    }
    if (nodeIdOffset + VARINT_SLOT_BYTES > frameByteLength) {
      throw new RangeError(`frames[${frameIndex}].slots[${k}].nodeIdOffset: offset ${nodeIdOffset} out of bounds for frame length ${frameByteLength}`);
    }
    if (encodedParentOffset !== LK2_NO_PARENT_SLOT_I32) {
      if (encodedParentOffset < frameHeaderBytes) {
        throw new RangeError(`frames[${frameIndex}].slots[${k}]: parentIdOffset ${encodedParentOffset} overlaps LK2 header [0, ${frameHeaderBytes})`);
      }
      if (encodedParentOffset + VARINT_SLOT_BYTES > frameByteLength) {
        throw new RangeError(`frames[${frameIndex}].slots[${k}]: parentIdOffset ${encodedParentOffset} + 5 exceeds frame byteLength ${frameByteLength}`);
      }
    }
    assertSlotIntervalClear(intervals, nodeIdOffset, `frames[${frameIndex}] slots[${k}]`);
    if (encodedParentOffset !== LK2_NO_PARENT_SLOT_I32) {
      assertSlotIntervalClear(intervals, encodedParentOffset, `frames[${frameIndex}] slots[${k}]`);
    }
    return {
      nodeIdOffset,
      localIndex,
      localParentIndex,
      parentIdOffset: encodedParentOffset,
      isRoot,
    };
  });

  ordered.sort((a, b) => a.localIndex - b.localIndex || a.nodeIdOffset - b.nodeIdOffset);
  for (let i = 0; i < ordered.length; i += 1) {
    if (ordered[i].localIndex !== i) {
      throw new RangeError(`frames[${frameIndex}].slots: localIndex values must be dense 0..${ordered.length - 1} after sorting (got ${ordered[i].localIndex} at position ${i})`);
    }
  }
  return ordered;
}

export function encodeLk2Sections(framesInput) {
  if (!Array.isArray(framesInput)) throw new TypeError('encodeLk2Sections: expected an array of { bytes, slots } frames');
  if (framesInput.length === 0) throw new RangeError('encodeLk2Sections: frames must be a non-empty array (got 0 frames)');

  const blobChunks = [];
  const frameDirRows = [];
  const slotRows = [];
  let blobLength = 0;
  let slotCursor = 0;

  for (let fi = 0; fi < framesInput.length; fi += 1) {
    const frame = framesInput[fi];
    if (!frame || typeof frame !== 'object') throw new TypeError(`frames[${fi}] must be an object`);
    const rawBytes = asUint8Array(frame.bytes !== undefined ? frame.bytes : frame.frameBytes);
    if (rawBytes.byteLength === 0) throw new RangeError(`encodeLk2Sections: frames[${fi}] has empty LK2 bytes (lk2ByteLength 0 is invalid)`);
    const headerBytes = frameHeaderByteLength(rawBytes);
    const normalizedSlots = normalizeFrameSlots(frame, fi, rawBytes.byteLength, headerBytes);
    const frameLayout = parseSelfContainedDeltaTemplateLayout(rawBytes);
    assertFrameSlotsMatchLayout(normalizedSlots, frameLayout);
    const frameBytes = new Uint8Array(rawBytes.byteLength);
    frameBytes.set(rawBytes);

    blobChunks.push(frameBytes);
    frameDirRows.push([blobLength, frameBytes.byteLength, slotCursor, normalizedSlots.length]);
    blobLength += frameBytes.byteLength;

    for (const slot of normalizedSlots) {
      slotRows.push([slot.nodeIdOffset, slot.localIndex, slot.localParentIndex, slot.parentIdOffset]);
    }
    slotCursor += normalizedSlots.length;
  }

  const templatesBytes = new Uint8Array(blobLength);
  let blobPos = 0;
  for (const chunk of blobChunks) {
    templatesBytes.set(chunk, blobPos);
    blobPos += chunk.byteLength;
  }

  const frameDirU32 = new Uint32Array(Math.max(1, frameDirRows.length * 4));
  frameDirRows.forEach((row, i) => frameDirU32.set(row, i * 4));
  const frameDirBytes = new Uint8Array(frameDirU32.buffer, 0, frameDirRows.length * 16).slice();

  const slotI32 = new Int32Array(Math.max(1, slotRows.length * 4));
  slotRows.forEach((row, i) => slotI32.set(row, i * 4));
  const slotBytes = new Uint8Array(slotI32.buffer, 0, slotRows.length * 16).slice();

  return {
    templatesBytes,
    frameDirBytes,
    slotBytes,
    frameDirRows,
    slotRows,
    frameCount: frameDirRows.length,
    totalSlotCount: slotRows.length,
    sections: [
      { sectionType: SEC_LK2_TEMPLATES, flags: 0, elementStride: 1, elementCount: templatesBytes.byteLength, bytes: templatesBytes },
      { sectionType: SEC_LK2_FRAME_DIR, flags: 0, elementStride: 16, elementCount: frameDirRows.length, bytes: frameDirBytes },
      { sectionType: SEC_LK2_VARINT5_SLOTS, flags: 0, elementStride: 16, elementCount: slotRows.length, bytes: slotBytes },
    ],
  };
}

function intervalsOverlap(a0, a1, b0, b1) {
  return a0 < b1 && a1 > b0;
}

export function decodeLk2Sections(source, options = {}) {
  const container = source && typeof source.sectionByType === 'function' && Array.isArray(source.sections)
    ? source
    : openContainer(source, options.openOptions || {});

  const tplSec = container.sectionByType(SEC_LK2_TEMPLATES);
  if (tplSec && container.sections.filter((s) => s.sectionType === SEC_LK2_TEMPLATES).length !== 1) {
    throw new Error('decodeLk2Sections: duplicate SEC_LK2_TEMPLATES section (expected exactly one)');
  }
  if (container.sectionByType(SEC_LK2_FRAME_DIR) && container.sections.filter((s) => s.sectionType === SEC_LK2_FRAME_DIR).length !== 1) {
    throw new Error('decodeLk2Sections: duplicate SEC_LK2_FRAME_DIR section (expected exactly one)');
  }
  if (container.sectionByType(SEC_LK2_VARINT5_SLOTS) && container.sections.filter((s) => s.sectionType === SEC_LK2_VARINT5_SLOTS).length !== 1) {
    throw new Error('decodeLk2Sections: duplicate SEC_LK2_VARINT5_SLOTS section (expected exactly one)');
  }
  const dirSec = container.sectionByType(SEC_LK2_FRAME_DIR);
  const slotSec = container.sectionByType(SEC_LK2_VARINT5_SLOTS);

  if (!tplSec || !dirSec || !slotSec) {
    const missing = [
      !tplSec ? 'SEC_LK2_TEMPLATES(0x0011)' : null,
      !dirSec ? 'SEC_LK2_FRAME_DIR(0x0012)' : null,
      !slotSec ? 'SEC_LK2_VARINT5_SLOTS(0x0013)' : null,
    ].filter(Boolean);
    if (options.allowMissing === true) return null;
    throw new Error(`decodeLk2Sections: missing LK2 section(s): ${missing.join(', ')}`);
  }

  if (tplSec.elementStride !== LK2_SECTION_SCHEMAS.SEC_LK2_TEMPLATES.elementStride) {
    throw new Error(`decodeLk2Sections: SEC_LK2_TEMPLATES stride ${tplSec.elementStride} != 1`);
  }
  if (dirSec.elementStride !== LK2_SECTION_SCHEMAS.SEC_LK2_FRAME_DIR.elementStride) {
    throw new Error(`decodeLk2Sections: SEC_LK2_FRAME_DIR stride ${dirSec.elementStride} != 16`);
  }
  if (slotSec.elementStride !== LK2_SECTION_SCHEMAS.SEC_LK2_VARINT5_SLOTS.elementStride) {
    throw new Error(`decodeLk2Sections: SEC_LK2_VARINT5_SLOTS stride ${slotSec.elementStride} != 16`);
  }
  if (tplSec.elementCount !== tplSec.byteLength) {
    throw new Error(`decodeLk2Sections: SEC_LK2_TEMPLATES elementCount ${tplSec.elementCount} != byteLength ${tplSec.byteLength}`);
  }
  if (dirSec.byteLength !== dirSec.elementCount * 16) {
    throw new Error(`decodeLk2Sections: SEC_LK2_FRAME_DIR byteLength ${dirSec.byteLength} != elementCount * 16`);
  }
  if (slotSec.byteLength !== slotSec.elementCount * 16) {
    throw new Error(`decodeLk2Sections: SEC_LK2_VARINT5_SLOTS byteLength ${slotSec.byteLength} != elementCount * 16`);
  }

  const templatesBytes = container.viewU8(tplSec.index);
  const dirU32 = container.viewU32(dirSec.index);
  const slotsI32 = container.viewI32(slotSec.index);
  const globalSlotCount = slotsI32.length / 4;

  const referencedSlots = new Uint8Array(globalSlotCount);
  const frames = new Array(dirSec.elementCount);
  const frameIntervals = [];

  for (let fi = 0; fi < dirSec.elementCount; fi += 1) {
    const base = fi * 4;
    const lk2ByteOffsetInSection = dirU32[base];
    const lk2ByteLength = dirU32[base + 1];
    const firstSlotIndex = dirU32[base + 2];
    const slotCount = dirU32[base + 3];

    if (lk2ByteOffsetInSection > templatesBytes.byteLength || lk2ByteLength > templatesBytes.byteLength - lk2ByteOffsetInSection) {
      throw new RangeError(`decodeLk2Sections: frame[${fi}] byte range [${lk2ByteOffsetInSection}, ${lk2ByteOffsetInSection + lk2ByteLength}) exceeds SEC_LK2_TEMPLATES length ${templatesBytes.byteLength}`);
    }
    if (firstSlotIndex > globalSlotCount || slotCount > globalSlotCount - firstSlotIndex) {
      throw new RangeError(`decodeLk2Sections: frame[${fi}] SEC_LK2_FRAME_DIR slot range [${firstSlotIndex}, ${firstSlotIndex + slotCount}) exceeds SEC_LK2_VARINT5_SLOTS count ${globalSlotCount}`);
    }
    if (lk2ByteLength === 0) {
      throw new RangeError(`decodeLk2Sections: frame[${fi}] SEC_LK2_FRAME_DIR lk2ByteLength 0 is invalid (truncated/empty LK2 frame at SEC_LK2_TEMPLATES offset ${lk2ByteOffsetInSection})`);
    }
    frameIntervals.push([lk2ByteOffsetInSection, lk2ByteOffsetInSection + lk2ByteLength, fi]);

    const frameBytes = templatesBytes.subarray(lk2ByteOffsetInSection, lk2ByteOffsetInSection + lk2ByteLength);
    let headerBytes = 0;
    let frameHeader = null;
    if (options.validateHeaders !== false) {
      frameHeader = validateLk2Header(frameBytes);
      headerBytes = frameHeader.bodyOffset;
    } else {
      // Header validation explicitly skipped by caller: recover the header extent
      // leniently so slot offsets can still be checked against it. A header that
      // cannot even be located is itself a truncation error.
      try {
        headerBytes = validateLk2Header(frameBytes).bodyOffset;
      } catch (err) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}] SEC_LK2_TEMPLATES byte range [${lk2ByteOffsetInSection}, ${lk2ByteOffsetInSection + lk2ByteLength}) truncated LK2 header: ${err.message}`);
      }
    }

    const slotIntervals = [];
    const slots = new Array(slotCount);
    for (let si = 0; si < slotCount; si += 1) {
      const gi = firstSlotIndex + si;
      referencedSlots[gi] += 1;
      const sb = gi * 4;
      const nodeIdOffset = slotsI32[sb];
      const localIndex = slotsI32[sb + 1];
      const localParentIndex = slotsI32[sb + 2];
      const parentIdOffset = slotsI32[sb + 3];

      if (nodeIdOffset < 0 || nodeIdOffset + VARINT_SLOT_BYTES > lk2ByteLength) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) nodeIdOffset ${nodeIdOffset} out of bounds for frame length ${lk2ByteLength}`);
      }
      if (nodeIdOffset < headerBytes) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) nodeIdOffset ${nodeIdOffset} overlaps LK2 header [0, ${headerBytes}) at SEC_LK2_TEMPLATES offset ${lk2ByteOffsetInSection}`);
      }
      if (localIndex < 0) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) localIndex ${localIndex} must be >= 0`);
      }
      if (localParentIndex === LK2_ROOT_LOCAL_PARENT_I32) {
        if (parentIdOffset !== LK2_NO_PARENT_SLOT_I32) {
          throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) root localParentIndex -1 requires parentIdOffset -1, got ${parentIdOffset}`);
        }
      } else if (localParentIndex < 0 || localParentIndex >= localIndex) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) localParentIndex ${localParentIndex} invalid (expected -1 or < localIndex ${localIndex})`);
      } else if (parentIdOffset === LK2_NO_PARENT_SLOT_I32) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) non-root localParentIndex ${localParentIndex} requires parentIdOffset >= 0, got -1 (parentIdOffset -1 invalid for non-root)`);
      }
      if (parentIdOffset !== LK2_NO_PARENT_SLOT_I32 && (parentIdOffset < 0 || parentIdOffset + VARINT_SLOT_BYTES > lk2ByteLength)) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) parentIdOffset ${parentIdOffset} out of bounds`);
      }
      if (parentIdOffset !== LK2_NO_PARENT_SLOT_I32 && parentIdOffset < headerBytes) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}].slot[${si}] (SEC_LK2_VARINT5_SLOTS row ${gi}) parentIdOffset ${parentIdOffset} overlaps LK2 header [0, ${headerBytes}) at SEC_LK2_TEMPLATES offset ${lk2ByteOffsetInSection}`);
      }
      slotIntervals.push([nodeIdOffset, nodeIdOffset + VARINT_SLOT_BYTES]);
      if (parentIdOffset !== LK2_NO_PARENT_SLOT_I32) slotIntervals.push([parentIdOffset, parentIdOffset + VARINT_SLOT_BYTES]);

      slots[si] = {
        nodeIdOffset,
        localIndex,
        localParentIndex,
        parentIdOffset,
        isRoot: localParentIndex === LK2_ROOT_LOCAL_PARENT_I32,
        globalSlotIndex: gi,
      };
    }

    slots.sort((a, b) => a.localIndex - b.localIndex);
    for (let k = 0; k < slots.length; k += 1) {
      if (slots[k].localIndex !== k) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}] SEC_LK2_VARINT5_SLOTS localIndex values must be dense 0..${slots.length - 1} (got ${slots[k].localIndex} at sorted position ${k}; slotCount ${slotCount} must equal node count)`);
      }
      const parent = slots[k].localParentIndex;
      if (parent !== LK2_ROOT_LOCAL_PARENT_I32 && parent >= slots.length) {
        throw new RangeError(`decodeLk2Sections: frame[${fi}] slot localIndex ${slots[k].localIndex} localParentIndex ${parent} points to nonexistent node (frame has ${slots.length} nodes)`);
      }
    }

    slotIntervals.sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < slotIntervals.length; k += 1) {
      if (intervalsOverlap(slotIntervals[k - 1][0], slotIntervals[k - 1][1], slotIntervals[k][0], slotIntervals[k][1])) {
        throw new Error(`decodeLk2Sections: frame[${fi}] SEC_LK2_TEMPLATES overlapping 5-byte slots [${slotIntervals[k - 1][0]}, ${slotIntervals[k - 1][1]}) and [${slotIntervals[k][0]}, ${slotIntervals[k][1]})`);
      }
    }

    frames[fi] = {
      frameIndex: fi,
      lk2ByteOffsetInSection,
      lk2ByteLength,
      byteLength: lk2ByteLength,
      firstSlotIndex,
      slotCount,
      bytes: frameBytes,
      slots,
    };
  }

  if (dirSec.elementCount === 0) {
    throw new Error(`decodeLk2Sections: SEC_LK2_FRAME_DIR elementCount 0 with SEC_LK2_TEMPLATES byteLength ${templatesBytes.byteLength} (empty frame directory)`);
  }

  frameIntervals.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  for (let i = 0; i < frameIntervals.length; i += 1) {
    const [start, end, fi] = frameIntervals[i];
    const expectedStart = i === 0 ? 0 : frameIntervals[i - 1][1];
    if (start !== expectedStart) {
      throw new Error(`decodeLk2Sections: SEC_LK2_FRAME_DIR frames must densely cover SEC_LK2_TEMPLATES (frame ${fi} starts at ${start}, expected ${expectedStart})`);
    }
    if (i > 0 && start < frameIntervals[i - 1][1]) {
      throw new Error(`decodeLk2Sections: overlapping frame byte ranges in SEC_LK2_TEMPLATES (frame ${frameIntervals[i - 1][2]} and ${fi})`);
    }
    void end;
  }
  if (frameIntervals.length > 0) {
    const lastEnd = frameIntervals[frameIntervals.length - 1][1];
    if (lastEnd !== templatesBytes.byteLength) {
      throw new Error(`decodeLk2Sections: SEC_LK2_FRAME_DIR frames end at ${lastEnd} but SEC_LK2_TEMPLATES byteLength is ${templatesBytes.byteLength} (uncovered trailing bytes)`);
    }
  }
  for (let gi = 0; gi < globalSlotCount; gi += 1) {
    if (referencedSlots[gi] !== 1) {
      throw new Error(`decodeLk2Sections: SEC_LK2_VARINT5_SLOTS row ${gi} is unreferenced or referenced multiple times`);
    }
  }
  for (let fi = 0; fi < frames.length; fi += 1) {
    const frame = frames[fi];
    const layout = parseSelfContainedDeltaTemplateLayout(frame.bytes);
    assertFrameSlotsMatchLayout(frame.slots, layout);
  }

  return {
    container,
    schemaHash: container.schemaHash,
    templatesByteLength: templatesBytes.byteLength,
    frameCount: frames.length,
    totalSlotCount: globalSlotCount,
    frames,
    templatesBytes,
  };
}

export function instantiatePrebakedLk2Frame(decodedOrContainer, frameIndex, options = {}) {
  const decoded = decodedOrContainer && Array.isArray(decodedOrContainer.frames)
    ? decodedOrContainer
    : decodeLk2Sections(decodedOrContainer);
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= decoded.frames.length) {
    throw new RangeError(`instantiatePrebakedLk2Frame: frameIndex ${frameIndex} out of range [0, ${decoded.frames.length})`);
  }
  const entry = decoded.frames[frameIndex];
  const { nodeBaseId, frameId = 1, viewport } = options;
  const entryBytes = asUint8Array(entry.bytes);
  const entryLayout = parseSelfContainedDeltaTemplateLayout(entryBytes);
  assertFrameSlotsMatchLayout(entry.slots, entryLayout);
  const out = new Uint8Array(entryBytes.byteLength);
  out.set(entryBytes);

  const patchDescriptors = entry.slots.map((s) => {
    const desc = {
      localIndex: s.localIndex,
      nodeIdOffset: s.nodeIdOffset,
      localParentIndex: s.localParentIndex === LK2_ROOT_LOCAL_PARENT_I32 ? null : s.localParentIndex,
    };
    if (s.parentIdOffset !== LK2_NO_PARENT_SLOT_I32) desc.parentIdOffset = s.parentIdOffset;
    return desc;
  });
  patchNodeIds(out, nodeBaseId, patchDescriptors);
  if (viewport) {
    const normalizedViewport = normalizeViewport(viewport);
    patchFrameAndViewport(out, frameId, normalizedViewport.width, normalizedViewport.height, normalizedViewport.dpr);
  } else if (frameId !== undefined) {
    if (!Number.isInteger(frameId) || frameId < 0 || frameId > 0xffffffff) {
      throw new RangeError(`instantiatePrebakedLk2Frame: frameId must be a u32 integer, got ${String(frameId)}`);
    }
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    dv.setUint32(8, frameId, true);
  }
  return out;
}

export function extractSectionsFromContainer(container) {
  return container.sections.map((sec) => ({
    sectionType: sec.sectionType,
    flags: sec.flags,
    elementStride: sec.elementStride,
    elementCount: sec.elementCount,
    bytes: container.viewU8(sec.index).slice(),
  }));
}

export function mergeLk2IntoAir1(baseAir1, lk2Encoded, options = {}) {
  const baseContainer = openContainer(baseAir1);
  if (!lk2Encoded || typeof lk2Encoded !== 'object') {
    throw new TypeError('mergeLk2IntoAir1: lk2Encoded must be encodeLk2Sections output');
  }
  const lk2Sections = Array.isArray(lk2Encoded) ? lk2Encoded : lk2Encoded.sections;
  if (!Array.isArray(lk2Sections) || lk2Sections.length !== 3) {
    throw new TypeError('mergeLk2IntoAir1: lk2Encoded must be encodeLk2Sections output');
  }
  const seenLk2Types = new Set();
  for (const sec of lk2Sections) {
    if (!sec || typeof sec !== 'object') throw new TypeError('mergeLk2IntoAir1: lk2Encoded must be encodeLk2Sections output');
    if (!isLk2SectionType(sec.sectionType)) throw new Error(`mergeLk2IntoAir1: unexpected sectionType 0x${Number(sec.sectionType).toString(16)}`);
    if (seenLk2Types.has(sec.sectionType)) throw new Error(`mergeLk2IntoAir1: duplicate LK2 section 0x${sec.sectionType.toString(16)}`);
    seenLk2Types.add(sec.sectionType);
  }
  for (const required of [SEC_LK2_TEMPLATES, SEC_LK2_FRAME_DIR, SEC_LK2_VARINT5_SLOTS]) {
    if (!seenLk2Types.has(required)) throw new Error(`mergeLk2IntoAir1: missing required LK2 section 0x${required.toString(16)}`);
  }
  const byType = new Map();
  for (const sec of extractSectionsFromContainer(baseContainer)) {
    if (isLk2SectionType(sec.sectionType)) throw new Error(`mergeLk2IntoAir1: base package already has LK2 section 0x${sec.sectionType.toString(16)}`);
    byType.set(sec.sectionType, sec);
  }
  for (const sec of lk2Sections) {
    byType.set(sec.sectionType, {
      sectionType: sec.sectionType,
      flags: sec.flags || 0,
      elementStride: sec.elementStride,
      elementCount: sec.elementCount,
      bytes: asUint8Array(sec.bytes).slice(),
    });
  }
  const sections = Array.from(byType.values()).sort((a, b) => a.sectionType - b.sectionType);

  const headerSchemaHash = baseContainer.schemaHash;
  const mergedSchemaHash = options.schemaHash !== undefined ? options.schemaHash : headerSchemaHash;
  if (options.requireDefaultSchemaHash !== false && mergedSchemaHash !== DEFAULT_SCHEMA_HASH && headerSchemaHash !== DEFAULT_SCHEMA_HASH) {
    throw new Error('mergeLk2IntoAir1: schemaHash mismatch with compileAir1Package default');
  }

  return buildContainer({
    sections,
    flags: (baseContainer.flags | CONTAINER_FLAG_HAS_LK2_BLOB) >>> 0,
    schemaHash: mergedSchemaHash,
    engineHash: baseContainer.engineHash,
    fontProfileHash: baseContainer.fontProfileHash,
  });
}
