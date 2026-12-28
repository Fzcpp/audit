// Same-frame per-host commit coalescing queue for innerHTML / fragment slot writes.
// Pure JS, host-runtime agnostic: callers inject flushFn (and optionally clock).

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function slotKeyOf(update, index) {
  if (update && typeof update === 'object') {
    if (update.slotIndexOrName !== undefined && update.slotIndexOrName !== null) return update.slotIndexOrName;
    if (update.slotIndex !== undefined && update.slotIndex !== null) return update.slotIndex;
    if (update.slotName !== undefined && update.slotName !== null) return update.slotName;
    if (update.name !== undefined && update.name !== null) return update.name;
  }
  return `#${index}`;
}

function mergeSlotUpdates(prevUpdates, nextUpdates) {
  const merged = [];
  const indexByKey = new Map();
  const mapKeyOf = (key, entry) => {
    // Numeric slot indexes arrive as both numbers (slotIndex) and strings (slotName); canonicalize
    // plain integer strings onto their numeric key so the two spellings alias to one slot.
    if (typeof key === 'string' && /^-?\d+$/.test(key)) {
      const n = Number(key);
      if (Number.isSafeInteger(n) && String(n) === key) return n;
    }
    return typeof key === 'object' && key !== null ? entry : key;
  };
  const pushAll = (list) => {
    if (!Array.isArray(list)) return;
    list.forEach((entry, index) => {
      const key = slotKeyOf(entry, index);
      const mapKey = mapKeyOf(key, entry);
      if (indexByKey.has(mapKey)) {
        merged[indexByKey.get(mapKey)] = entry;
      } else {
        indexByKey.set(mapKey, merged.length);
        merged.push(entry);
      }
    });
  };
  pushAll(prevUpdates);
  pushAll(nextUpdates);
  return merged;
}

function baseHtmlOf(descriptor) {
  if (!isPlainObject(descriptor)) return undefined;
  if (typeof descriptor.baseHtml === 'string') return descriptor.baseHtml;
  if (typeof descriptor.oldHtml === 'string') return descriptor.oldHtml;
  return undefined;
}

function targetHtmlOf(descriptor) {
  if (!isPlainObject(descriptor)) return undefined;
  if (typeof descriptor.newHtml === 'string') return descriptor.newHtml;
  if (typeof descriptor.html === 'string') return descriptor.html;
  return undefined;
}

function isFullHtmlWrite(descriptor) {
  return isPlainObject(descriptor)
    && descriptor.action === undefined
    && typeof descriptor.html === 'string'
    && descriptor.baseHtml === undefined
    && descriptor.oldHtml === undefined;
}

function hasBaselineFields(descriptor) {
  if (!isPlainObject(descriptor)) return false;
  return typeof descriptor.baseHtml === 'string'
    || typeof descriptor.oldHtml === 'string'
    || typeof descriptor.newHtml === 'string';
}

function isWholeStateWrite(descriptor) {
  if (!isPlainObject(descriptor)) return false;
  // Only whole-state descriptors may supersede pending writes on the committed
  // baseline. Partial patches, composed chains, and routing signals (noop,
  // fallback-l3, ...) must compose in order instead of dropping pending ops.
  if (descriptor.action !== undefined && descriptor.action !== 'keyed-reconcile') return false;
  return typeof targetHtmlOf(descriptor) === 'string';
}

function stepsOf(descriptor) {
  if (isPlainObject(descriptor) && descriptor.action === 'composed' && Array.isArray(descriptor.steps)) {
    return descriptor.steps;
  }
  return [descriptor];
}

function canMergeSlotPatch(prev, next) {
  if (!isPlainObject(prev) || !isPlainObject(next)) return false;
  if (prev.action !== 'patch-slots' || next.action !== 'patch-slots') return false;
  if (!Array.isArray(prev.slotUpdates) || !Array.isArray(next.slotUpdates)) return false;
  if (prev.templateId !== next.templateId) return false;
  if (prev.skeletonKey !== undefined && next.skeletonKey !== undefined && prev.skeletonKey !== next.skeletonKey) {
    return false;
  }
  if (prev.fragmentSlotName !== undefined && next.fragmentSlotName !== undefined
    && prev.fragmentSlotName !== next.fragmentSlotName) {
    return false;
  }
  return true;
}

function mergeTwoSlotPatches(prev, next) {
  const merged = { ...prev, ...next };
  // An explicit undefined on next must not erase a defined prev field: the
  // canMergeSlotPatch guard treats undefined as "unspecified" on either side.
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined && prev[key] !== undefined) merged[key] = prev[key];
  }
  merged.slotUpdates = mergeSlotUpdates(prev.slotUpdates, next.slotUpdates);
  if (prev.slotData || next.slotData) {
    merged.slotData = { ...(prev.slotData || {}), ...(next.slotData || {}) };
  }
  return merged;
}

function buildComposed(prev, next) {
  const rawSteps = stepsOf(prev).concat(stepsOf(next));
  const steps = [];
  for (const step of rawSteps) {
    const last = steps[steps.length - 1];
    const lastBase = baseHtmlOf(last);
    const stepBase = baseHtmlOf(step);
    // Only collapse adjacent slot patches when they provably share the exact same baseline.
    if (last && canMergeSlotPatch(last, step)
      && ((lastBase !== undefined && lastBase === stepBase) || (lastBase === undefined && stepBase === undefined
        && !hasBaselineFields(last) && !hasBaselineFields(step)))) {
      steps[steps.length - 1] = mergeTwoSlotPatches(last, step);
    } else {
      steps.push(step);
    }
  }
  const out = { action: 'composed', steps };
  const firstBase = baseHtmlOf(steps[0]);
  if (firstBase !== undefined) out.baseHtml = firstBase;
  const finalHtml = targetHtmlOf(steps[steps.length - 1]);
  if (finalHtml !== undefined) out.finalHtml = finalHtml;
  const lastStep = steps[steps.length - 1];
  if (isPlainObject(lastStep)) {
    if (lastStep.templateId !== undefined) out.templateId = lastStep.templateId;
    if (lastStep.fragmentSlotName !== undefined) out.fragmentSlotName = lastStep.fragmentSlotName;
    if (lastStep.skeletonKey !== undefined) out.skeletonKey = lastStep.skeletonKey;
  }
  return out;
}

export function mergeCommitDescriptors(prev, next, context = {}) {
  if (next === null || next === undefined || typeof next !== 'object') {
    throw new TypeError('mergeCommitDescriptors: next descriptor must be an object');
  }
  if (prev === undefined) return next;
  const lastCommittedHtml = isPlainObject(context) ? context.lastCommittedHtml : undefined;

  // Self-contained relative to committed baseline: a whole-state write alone transforms
  // committed state into its target, superseding pending ops. Partial slot patches relative
  // to the same committed baseline must merge/compose with prev instead of dropping it.
  const nextBase = baseHtmlOf(next);
  if (nextBase !== undefined && lastCommittedHtml !== undefined && nextBase === lastCommittedHtml
    && isWholeStateWrite(next)) {
    return next;
  }

  // Plain full-innerHTML replacement descriptors: last write wins.
  if (isFullHtmlWrite(prev) && isFullHtmlWrite(next)) return next;

  // Patch-slot merging ONLY when both target the same proven baseline (or carry no baseline fields at all).
  if (canMergeSlotPatch(prev, next)) {
    const prevBase = baseHtmlOf(prev);
    if (prevBase === undefined && nextBase === undefined) return mergeTwoSlotPatches(prev, next);
    if (prevBase !== undefined && prevBase === nextBase
      && (lastCommittedHtml === undefined || prevBase === lastCommittedHtml)) {
      return mergeTwoSlotPatches(prev, next);
    }
    return buildComposed(prev, next);
  }

  if (isPlainObject(prev) && isPlainObject(next)
    && prev.action === next.action && next.action === 'patch-slots'
    && isPlainObject(prev.slots) && isPlainObject(next.slots)
    && prev.templateId === next.templateId
    && baseHtmlOf(prev) === undefined && baseHtmlOf(next) === undefined) {
    return { ...prev, ...next, slots: { ...prev.slots, ...next.slots } };
  }

  // Action-bearing bridge descriptors with distinct baselines must never be collapsed by blind overwrite.
  if (!hasBaselineFields(prev) && !hasBaselineFields(next)
    && !(isPlainObject(prev) && prev.action === 'composed')
    && (prev === null || prev.action === undefined)
    && (next === null || next.action === undefined)) {
    return next;
  }

  // Chained increments relative to uncommitted intermediate state: preserve ordered composition.
  return buildComposed(prev, next);
}

function assertHostId(hostId) {
  if (hostId === undefined || hostId === null) {
    throw new TypeError('commit queue: hostId must not be undefined or null');
  }
}

export function createCommitQueue(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('createCommitQueue: options must be an object');
  }
  const { flushFn = () => {}, clock = null } = options;
  if (typeof flushFn !== 'function') {
    throw new TypeError('createCommitQueue: flushFn must be a function');
  }
  if (clock !== null && clock !== undefined && typeof clock !== 'function') {
    throw new TypeError('createCommitQueue: clock must be a function when provided');
  }

  const pending = new Map();
  // Flush counts are keyed by the exact host id (Map key identity) so numeric
  // host 2 and string host '2' never alias; object/Symbol ids keep their own
  // counts too. Snapshots keep the historical plain key for string hosts and
  // use an 'id:number' key for numeric hosts so both stay readable.
  const flushCounts = new Map();
  let flushCountSeq = 0;
  const countKeyOf = (hostId) => {
    if (typeof hostId === 'string') return `s:${hostId}`;
    if (typeof hostId === 'number') return `n:${hostId}`;
    flushCountSeq += 1;
    return `o#${flushCountSeq}`;
  };
  const setOwn = (obj, key, value) => {
    Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
  };
  const flushCountSnapshot = () => {
    const out = {};
    for (const rec of flushCounts.values()) {
      if (rec.count <= 0) continue;
      if (typeof rec.hostId === 'string') setOwn(out, rec.hostId, rec.count);
      else if (typeof rec.hostId === 'number') setOwn(out, `${rec.hostId}:number`, rec.count);
      else setOwn(out, rec.countKey, rec.count);
    }
    return out;
  };
  const lastCommittedHtmlByHost = new Map();
  if (options.initialHtmlByHost instanceof Map) {
    for (const [key, value] of options.initialHtmlByHost.entries()) {
      if (key === undefined || key === null) continue;
      if (typeof value === 'string') lastCommittedHtmlByHost.set(key, value);
    }
  } else if (isPlainObject(options.initialHtmlByHost)) {
    for (const key of Object.keys(options.initialHtmlByHost)) {
      if (typeof options.initialHtmlByHost[key] === 'string') lastCommittedHtmlByHost.set(key, options.initialHtmlByHost[key]);
    }
  }

  let totalEnqueued = 0;
  let totalFlushed = 0;
  let totalCoalesced = 0;

  const now = () => (typeof clock === 'function' ? clock() : null);

  const bumpFlushCount = (hostId) => {
    let rec = flushCounts.get(hostId);
    if (!rec) {
      rec = { hostId, countKey: countKeyOf(hostId), count: 0 };
      flushCounts.set(hostId, rec);
    }
    rec.count += 1;
  };

  let flushing = false;
  const deferredResult = () => ({
    flushedCount: 0,
    coalescedCount: 0,
    descriptors: [],
    flushCountByHost: flushCountSnapshot(),
    deferred: true,
  });

  const flushHosts = (hostIds) => {
    if (flushing) return deferredResult();
    const targets = [];
    for (const key of hostIds) {
      if (pending.has(key)) targets.push(key);
    }

    let flushedCount = 0;
    let coalescedCount = 0;
    const descriptors = [];

    flushing = true;
    try {
      for (const key of targets) {
        const entry = pending.get(key);
        if (!entry) continue;
        pending.delete(key);
        let committedTarget;
        try {
          committedTarget = entry.descriptor && typeof entry.descriptor === 'object'
            ? (typeof entry.descriptor.finalHtml === 'string' ? entry.descriptor.finalHtml : targetHtmlOf(entry.descriptor))
            : undefined;
          flushFn(entry.hostId, entry.descriptor);
        } catch (err) {
          // Preserve a write re-enqueued for this host during flushFn: the
          // live entry supersedes the in-flight one. Only restore when the
          // slot is still empty (plain failed flush).
          if (!pending.has(key)) pending.set(key, entry);
          throw err;
        }
        coalescedCount += Math.max(0, entry.count - 1);
        totalCoalesced += Math.max(0, entry.count - 1);
        totalFlushed += 1;
        flushedCount += 1;
        bumpFlushCount(entry.hostId);
        if (committedTarget !== undefined) {
          lastCommittedHtmlByHost.set(entry.hostId, committedTarget);
        }
        descriptors.push(entry.descriptor);
      }
    } finally {
      flushing = false;
    }

    return { flushedCount, coalescedCount, descriptors, flushCountByHost: flushCountSnapshot() };
  };

  const api = {
    enqueue(hostId, descriptor) {
      assertHostId(hostId);
      if (descriptor === null || descriptor === undefined || typeof descriptor !== 'object') {
        throw new TypeError('enqueue: descriptor must be an object');
      }
      const t = now();
      const hadCommitted = lastCommittedHtmlByHost.has(hostId);
      const priorCommitted = hadCommitted ? lastCommittedHtmlByHost.get(hostId) : undefined;
      if (!hadCommitted) {
        const base = baseHtmlOf(descriptor);
        if (base !== undefined) lastCommittedHtmlByHost.set(hostId, base);
      }
      const existing = pending.get(hostId);
      let merged;
      if (existing) {
        try {
          merged = mergeCommitDescriptors(existing.descriptor, descriptor, {
            lastCommittedHtml: lastCommittedHtmlByHost.get(hostId),
          });
        } catch (err) {
          if (hadCommitted) lastCommittedHtmlByHost.set(hostId, priorCommitted);
          else lastCommittedHtmlByHost.delete(hostId);
          throw err;
        }
      }
      totalEnqueued += 1;
      if (existing) {
        existing.descriptor = merged;
        existing.count += 1;
        existing.lastAt = t;
      } else {
        pending.set(hostId, {
          hostId,
          descriptor,
          count: 1,
          firstAt: t,
          lastAt: t,
        });
      }
      return pending.get(hostId).descriptor;
    },

    flush(hostId) {
      if (hostId !== undefined) {
        assertHostId(hostId);
        return flushHosts([hostId]);
      }
      return flushHosts(Array.from(pending.keys()));
    },

    markGeometryRead(hostId) {
      assertHostId(hostId);
      return flushHosts([hostId]);
    },

    barrier(hostId) {
      return hostId === undefined ? api.flush() : api.flush(hostId);
    },

    hasPending(hostId) {
      if (hostId !== undefined) return pending.has(hostId);
      return pending.size > 0;
    },

    getPending(hostId) {
      const entry = pending.get(hostId);
      return entry ? entry.descriptor : undefined;
    },

    getPendingCount(hostId) {
      if (hostId !== undefined) {
        const entry = pending.get(hostId);
        return entry ? entry.count : 0;
      }
      return pending.size;
    },

    setCommittedHtml(hostId, html) {
      assertHostId(hostId);
      if (html === undefined || html === null) lastCommittedHtmlByHost.delete(hostId);
      else if (typeof html === 'string') lastCommittedHtmlByHost.set(hostId, html);
      else throw new TypeError('setCommittedHtml: html must be a string');
    },

    getCommittedHtml(hostId) {
      return lastCommittedHtmlByHost.get(hostId);
    },

    getFlushCount(hostId) {
      const rec = flushCounts.get(hostId);
      return rec && typeof rec.count === 'number' ? rec.count : 0;
    },

    clear(hostId) {
      if (hostId !== undefined) {
        assertHostId(hostId);
        return pending.delete(hostId);
      }
      pending.clear();
      return true;
    },

    snapshotStats() {
      return {
        pendingHosts: pending.size,
        totalEnqueued,
        totalFlushed,
        totalCoalesced,
        flushCountByHost: flushCountSnapshot(),
      };
    },
  };

  Object.defineProperty(api, 'flushCountByHost', {
    enumerable: true,
    get() {
      return flushCountSnapshot();
    },
  });

  Object.defineProperty(api, 'lastCommittedHtmlByHost', {
    enumerable: true,
    get() {
      const out = {};
      for (const [hostId, html] of lastCommittedHtmlByHost.entries()) setOwn(out, hostId, html);
      return out;
    },
  });

  return api;
}

export default createCommitQueue;
