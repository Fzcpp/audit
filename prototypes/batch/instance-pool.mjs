// Fixed-slot storage -> order-packed GPU instance buffer (audit/docs/03 §2.1/§2.5).
// Slots keep their identity; the packed buffer is written in current order-IB order.
// Field updates only diff 16-byte vec4 blocks and map them through slotToPack into merged
// dirty byte ranges, so a frame with one field change never re-uploads the whole buffer.

import { V_STRIDE, V_FLOATS, mergeDirtyRanges } from './instance-layout.mjs';

const BLOCK_BYTES = 16; // one vec4 attribute field
const BLOCK_FLOATS = 4;

export class InstancePool {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError(`InstancePool capacity must be positive integer, got ${capacity}`);
    this.capacity = capacity;
    this.slotCount = 0;
    this.slotF32 = new Float32Array(capacity * V_FLOATS);
    this.packedF32 = new Float32Array(capacity * V_FLOATS);
    this.slotToPack = new Int32Array(capacity).fill(-1);
    this.packToSlot = new Int32Array(capacity).fill(-1);
    this.order = [];
    this.pending = [];
    this.fullRepack = true;
    this.stats = {
      slotAdds: 0,
      writeCalls: 0,
      changedBlocks: 0,
      unchangedBlocks: 0,
      flushCalls: 0,
      uploadRanges: 0,
      uploadBytes: 0,
      fullRepacks: 0,
      orderChanges: 0,
    };
  }

  addSlot(initialF32) {
    if (this.slotCount >= this.capacity) throw new RangeError('InstancePool: capacity exceeded');
    if (initialF32 && initialF32.length !== V_FLOATS) {
      throw new RangeError(`InstancePool.addSlot: expected ${V_FLOATS} floats`);
    }
    if (initialF32) {
      for (let i = 0; i < V_FLOATS; i += 1) {
        if (typeof initialF32[i] !== 'number' || !Number.isFinite(initialF32[i])) {
          throw new RangeError(`InstancePool.addSlot: initial[${i}] expected finite number, got ${initialF32[i]}`);
        }
      }
    }
    const index = this.slotCount;
    this.slotCount += 1;
    if (initialF32) {
      this.slotF32.set(initialF32, index * V_FLOATS);
    }
    this.slotToPack[index] = -1;
    this.stats.slotAdds += 1;
    return index;
  }

  // Order is the ordered slot-id sequence (barriers are handled by buildRuns; the pool only
  // packs the non-barrier instance sequence). Returns true when the order changed.
  setOrder(order) {
    if (!Array.isArray(order)) throw new TypeError('InstancePool.setOrder: order must be an array');
    const previous = this.order;
    let changed = order.length !== previous.length;
    if (!changed) {
      for (let i = 0; i < order.length; i += 1) {
        if (order[i] !== previous[i]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return false;
    for (let pack = 0; pack < order.length; pack += 1) {
      const slot = order[pack];
      if (!Number.isInteger(slot) || slot < 0 || slot >= this.slotCount) {
        throw new RangeError(`InstancePool.setOrder: invalid slot ${slot}`);
      }
    }
    {
      const seen = new Set();
      for (let pack = 0; pack < order.length; pack += 1) {
        const slot = order[pack];
        if (seen.has(slot)) throw new RangeError(`InstancePool.setOrder: duplicate slot ${slot}`);
        seen.add(slot);
      }
    }
    this.slotToPack.fill(-1, 0, this.slotCount);
    this.packToSlot.fill(-1);
    for (let pack = 0; pack < order.length; pack += 1) {
      const slot = order[pack];
      this.slotToPack[slot] = pack;
      this.packToSlot[pack] = slot;
      this.packedF32.set(this.slotF32.subarray(slot * V_FLOATS, (slot + 1) * V_FLOATS), pack * V_FLOATS);
    }
    this.order = order.slice();
    this.pending.length = 0;
    this.fullRepack = true;
    this.stats.orderChanges += 1;
    return true;
  }

  // Compare the 13 vec4 blocks of source against the slot; copy only changed blocks and
  // queue slot-local dirty byte ranges. Returns the number of changed blocks.
  writeInstance(slot, sourceF32) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.slotCount) {
      throw new RangeError(`InstancePool.writeInstance: invalid slot ${slot}`);
    }
    if (!sourceF32 || typeof sourceF32.length !== 'number' || sourceF32.length !== V_FLOATS) {
      throw new RangeError(`InstancePool.writeInstance: expected ${V_FLOATS} floats`);
    }
    for (let i = 0; i < V_FLOATS; i += 1) {
      if (typeof sourceF32[i] !== 'number' || !Number.isFinite(sourceF32[i])) {
        throw new RangeError(`InstancePool.writeInstance: source[${i}] expected finite number, got ${sourceF32[i]}`);
      }
    }
    this.stats.writeCalls += 1;
    const slotBase = slot * V_FLOATS;
    let changed = 0;
    for (let block = 0; block < V_FLOATS; block += BLOCK_FLOATS) {
      let differs = false;
      for (let i = 0; i < BLOCK_FLOATS; i += 1) {
        if (!Object.is(this.slotF32[slotBase + block + i], sourceF32[block + i])) {
          differs = true;
          break;
        }
      }
      if (!differs) {
        this.stats.unchangedBlocks += 1;
        continue;
      }
      this.slotF32.set(sourceF32.subarray(block, block + BLOCK_FLOATS), slotBase + block);
      this.pending.push({
        slot,
        byteOffset: block * 4,
        byteLength: BLOCK_BYTES,
      });
      changed += 1;
    }
    this.stats.changedBlocks += changed;
    return changed;
  }

  _copyPackedRange(startByte, endByte) {
    const slotBytes = new Uint8Array(this.slotF32.buffer, this.slotF32.byteOffset, this.slotF32.byteLength);
    const packedBytes = new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
    let cursor = startByte;
    while (cursor < endByte) {
      const pack = Math.floor(cursor / V_STRIDE);
      const slot = this.packToSlot[pack];
      if (slot < 0) throw new Error(`InstancePool: packed index ${pack} has no slot`);
      const offsetInSlot = cursor - pack * V_STRIDE;
      const chunk = Math.min(endByte - cursor, V_STRIDE - offsetInSlot);
      const sourceByte = slot * V_STRIDE + offsetInSlot;
      packedBytes.set(slotBytes.subarray(sourceByte, sourceByte + chunk), cursor);
      cursor += chunk;
    }
  }

  // Translate pending slot-local dirty blocks to packed byte ranges, merge, sync packed CPU
  // bytes, clear pending. Returns [{byteOffset, byteLength}] to upload via bufferSubData.
  flush() {
    this.stats.flushCalls += 1;
    let ranges;
    if (this.fullRepack) {
      this.fullRepack = false;
      this.pending.length = 0;
      const usedBytes = this.order.length * V_STRIDE;
      if (usedBytes > 0) {
        ranges = [{ byteOffset: 0, byteLength: usedBytes }];
        this._copyPackedRange(0, usedBytes);
      } else {
        ranges = [];
      }
      this.stats.fullRepacks += 1;
    } else if (this.pending.length === 0) {
      ranges = [];
    } else {
      const mapped = this.pending.map((entry) => {
        const pack = this.slotToPack[entry.slot];
        if (pack < 0) throw new Error(`InstancePool.flush: slot ${entry.slot} not present in current order`);
        const start = pack * V_STRIDE + entry.byteOffset;
        return { start, end: start + entry.byteLength };
      });
      const merged = mergeDirtyRanges(mapped);
      for (const range of merged) this._copyPackedRange(range.start, range.end);
      ranges = merged.map((range) => ({ byteOffset: range.start, byteLength: range.end - range.start }));
      this.pending.length = 0;
    }
    for (const range of ranges) {
      this.stats.uploadRanges += 1;
      this.stats.uploadBytes += range.byteLength;
    }
    return ranges;
  }

  packedBytesView() {
    return new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
  }

  pendingDirtyBlocks() {
    return this.pending.map((entry) => ({ ...entry }));
  }
}
