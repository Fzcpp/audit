/**
 * Glyph-atlas mutation tracker for the AIR1 runtime assembly.
 *
 * `createAssemblyTexturePipeline` re-uploads an atlas page to the GPU when its content changes.
 * Atlas mutations (repacking on `clear()`, evict-lru page refills, new glyph rasterization onto an
 * existing page) often reuse the same page object and pixel buffer, and the atlas does not append
 * to `page.placements` for platform-rasterized glyphs, so a cheap structural signature alone is
 * not enough to decide when to hash and re-upload.
 *
 * This module wraps an atlas's mutating methods once (idempotently, via a WeakMap keyed by the
 * atlas). Each call that actually changes a page advances that page's content token and the
 * global mutation generation; calls that change nothing (for example adding an already-present
 * glyph) leave both untouched. The texture pipeline then:
 *   - compares a cheap per-page structural signature (page/buffer identity, dimensions, format,
 *     byteLength, glyphCount, shelf identity and cursor) on every sync;
 *   - compares the page content token on every sync;
 *   - only hashes the page pixel buffer when either changed since the last sync, so dirty frames
 *     that never mutate the atlas (animation/hover/scroll/style-only dirt) perform zero full-page
 *     pixel hashing and zero uploads.
 *
 * Raw out-of-band edits to `page.data` (for example `page.data.fill(200)` outside the atlas API)
 * bypass the wrapped methods. Call `invalidateAtlasContent(atlas, page)` (or the pipeline's
 * `invalidate(page)`): the next sync re-hashes that page (or every page when `page` is omitted)
 * and uploads only pages whose pixel hash actually changed.
 *
 * Per-frame residency (M1056): dynamic text screens swap glyph subsets between frames
 * (menu -> battle -> deck), so the tracker also records which atlas pages the glyph runs of
 * the frame currently being built reference. The contract is a double buffer: while frame N
 * is building (`beginFrame()` .. `endFrame()`), `isResident` / `residentPages` report the union
 * of the completed frame N-1 pinned set and the building set, and `evictablePages()` excludes
 * both sets — so neither pages from frame N-1 nor pages in frame N's active draw list can be
 * evicted mid-frame. `endFrame()` swaps the building set in as the pinned set (unpinning
 * everything frame N did not reference) and advances `frameIndex`.
 *
 * Page references may be an atlas page object from `getPages()`, a non-negative integer
 * `pageIndex`, or any glyph record / quad carrying `pageIndex` (`getGlyph()`, `emitGlyphQuads()`).
 * They are keyed by `pageIndex` when present (object identity otherwise), so repeated references
 * through any of these shapes deduplicate under Set semantics. `recordPageReference` only records
 * between `beginFrame()` and `endFrame()` (calls outside a frame are ignored), so an unbalanced
 * `endFrame()` is always a safe no-op. `releasePageReference` during a frame removes only from the
 * building set (never unpinning frame N-1 pages mid-frame); outside a frame it releases a pinned
 * reference. Releasing a page that was never recorded is a safe no-op. Pages no longer returned by
 * `getPages()` are pruned from the pinned set at frame boundaries — but only when `getPages()`
 * succeeds; a transient `getPages()` failure or non-array return is treated as unknown (never as
 * "zero pages"), and `evictablePages()` returns `[]` while the page list is unknown. Consult
 * `isResident(page)` / `residentPages()` / `evictablePages()` before evicting atlas pages; note the
 * atlas itself still owns placement and eviction, this tracker only reports residency.
 *
 * Eviction ordering and touch (M1360): the tracker also keeps a page-level LRU recency order.
 * `recordPageReference` during a frame is a touch, wrapped mutating atlas calls that change a
 * page's content touch it, and `touchPage(page)` marks any live page recently used without making
 * it resident. `evictionCandidates()` returns live non-resident pages ordered least-recently-used
 * first (never-touched pages first, ties in atlas page order) and `pickEvictionVictim()` returns
 * the first candidate or null; pinned/in-use pages from the double buffer are never candidates
 * even when they are older than every unpinned page. `evictablePages()` keeps the residency filter
 * in atlas page order for existing callers. References carrying `pageIndex` resolve to the
 * canonical live page object for residency reporting even when they arrive as glyph info or quad
 * records, and when `clear()` plus repacking replaces a page at a recycled `pageIndex` the stale
 * pin, representative and recency entry are dropped at the frame boundary so a new page never
 * inherits the old page's residency.
 */

const MUTATING_METHODS = Object.freeze([
  'addGlyph',
  'addGlyphFromPlatform',
  'ensureGlyph',
  'loadPresetPage',
  'clear',
]);

const trackers = new WeakMap();
const SNAPSHOT_STRIDE = 11;

function rawPages(atlas) {
  if (!atlas || typeof atlas.getPages !== 'function') return null;
  let pages;
  try {
    pages = atlas.getPages();
  } catch (_pagesError) {
    return null;
  }
  return Array.isArray(pages) ? pages : null;
}

function rawPageCount(raw) {
  let count = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const page = raw[index];
    if (page && typeof page === 'object') count += 1;
  }
  return count;
}

function pageIndexOf(ref) {
  if (typeof ref === 'number') {
    return Number.isInteger(ref) && ref >= 0 ? ref : null;
  }
  if (!ref || typeof ref !== 'object') return null;
  const index = ref.pageIndex;
  return Number.isInteger(index) && index >= 0 ? index : null;
}

function residencyKey(ref) {
  const index = pageIndexOf(ref);
  if (index !== null) return index;
  if (ref && typeof ref === 'object') return ref;
  return null;
}

/**
 * Install (or fetch) the idempotent mutation tracker for a glyph atlas.
 * @param {object} atlas
 * @returns {{ tracksPages: boolean, generation: number, invalidation: number,
 *   pageToken: function(object): string, invalidate: function(object=): void,
 *   beginFrame: function(): void, recordPageReference: function(object|number): void,
 *   releasePageReference: function(object|number): boolean,
 *   endFrame: function(): number, isResident: function(object|number): boolean,
 *   residentPages: function(): object[], evictablePages: function(): object[],
 *   touchPage: function(object|number): boolean,
 *   evictionCandidates: function(): object[], pickEvictionVictim: function(): object|null,
 *   frameIndex: number, buildingFrame: boolean } | null}
 */
export function trackAtlasMutations(atlas) {
  if (!atlas || (typeof atlas !== 'object' && typeof atlas !== 'function')) return null;
  const existing = trackers.get(atlas);
  if (existing) return existing;

  const pageTokens = new WeakMap();
  const pageTokenStrings = new WeakMap();
  let zeroTokenInvalidation = -1;
  let zeroToken = '';
  let touchSeq = 0;
  let generation = 0;
  let invalidation = 0;
  const tracksPages = rawPages(atlas) !== null;

  let frameIndex = 0;
  let building = null;
  let pinned = new Set();
  const representatives = new Map();
  let lastKnownLive = null;
  let useSeq = 0;
  const lastUsed = new Map();
  const snapshotPool = [];
  let snapshotDepth = 0;

  function captureSnapshot() {
    const depth = snapshotDepth;
    snapshotDepth = depth + 1;
    let captured = false;
    try {
      const raw = rawPages(atlas);
      if (raw === null) return null;
      let buffer = snapshotPool[depth];
      if (buffer === undefined) {
        buffer = [];
        snapshotPool[depth] = buffer;
      }
      let offset = 0;
      for (let index = 0; index < raw.length; index += 1) {
        const page = raw[index];
        if (!page || typeof page !== 'object') continue;
        const shelf = page.shelf && typeof page.shelf === 'object' ? page.shelf : null;
        const data = page.data;
        const byteLength = data && Number.isFinite(data.byteLength) ? data.byteLength : -1;
        buffer[offset] = page;
        buffer[offset + 1] = page.width;
        buffer[offset + 2] = page.height;
        buffer[offset + 3] = page.format;
        buffer[offset + 4] = data;
        buffer[offset + 5] = byteLength;
        buffer[offset + 6] = page.glyphCount;
        buffer[offset + 7] = shelf;
        buffer[offset + 8] = shelf ? shelf.cursorX : undefined;
        buffer[offset + 9] = shelf ? shelf.cursorY : undefined;
        buffer[offset + 10] = shelf ? shelf.shelfHeight : undefined;
        offset += SNAPSHOT_STRIDE;
      }
      if (buffer.length !== offset) buffer.length = offset;
      captured = true;
      return buffer;
    } finally {
      if (!captured) snapshotDepth = depth;
    }
  }

  function pageMatchesSnapshot(page, buffer, offset) {
    const shelf = page.shelf && typeof page.shelf === 'object' ? page.shelf : null;
    const data = page.data;
    const byteLength = data && Number.isFinite(data.byteLength) ? data.byteLength : -1;
    const width = page.width;
    const height = page.height;
    const format = page.format;
    const glyphCount = page.glyphCount;
    const cursorX = shelf ? shelf.cursorX : undefined;
    const cursorY = shelf ? shelf.cursorY : undefined;
    const shelfHeight = shelf ? shelf.shelfHeight : undefined;
    return buffer[offset] === page
      && buffer[offset + 1] === width
      && buffer[offset + 2] === height
      && buffer[offset + 3] === format
      && buffer[offset + 4] === data
      && buffer[offset + 5] === byteLength
      && buffer[offset + 6] === glyphCount
      && buffer[offset + 7] === shelf
      && buffer[offset + 8] === cursorX
      && buffer[offset + 9] === cursorY
      && buffer[offset + 10] === shelfHeight;
  }

  function applySnapshotDiff(before) {
    if (before === null) {
      invalidation += 1;
      generation += 1;
      return;
    }
    const raw = rawPages(atlas);
    if (raw === null) {
      invalidation += 1;
      generation += 1;
      return;
    }
    const beforeCount = before.length / SNAPSHOT_STRIDE;
    const afterCount = rawPageCount(raw);
    let aligned = afterCount === beforeCount;
    if (aligned) {
      let stateIndex = 0;
      for (let index = 0; index < raw.length; index += 1) {
        const page = raw[index];
        if (!page || typeof page !== 'object') continue;
        if (before[stateIndex * SNAPSHOT_STRIDE] !== page) {
          aligned = false;
          break;
        }
        stateIndex += 1;
      }
    }
    let changed = false;
    if (aligned) {
      let stateIndex = 0;
      for (let index = 0; index < raw.length; index += 1) {
        const page = raw[index];
        if (!page || typeof page !== 'object') continue;
        if (!pageMatchesSnapshot(page, before, stateIndex * SNAPSHOT_STRIDE)) {
          markPage(page);
          changed = true;
        }
        stateIndex += 1;
      }
    } else {
      const beforeOffsets = new Map();
      for (let offset = 0; offset < before.length; offset += SNAPSHOT_STRIDE) {
        beforeOffsets.set(before[offset], offset);
      }
      changed = afterCount !== beforeCount;
      for (let index = 0; index < raw.length; index += 1) {
        const page = raw[index];
        if (!page || typeof page !== 'object') continue;
        const previousOffset = beforeOffsets.get(page);
        if (previousOffset === undefined || !pageMatchesSnapshot(page, before, previousOffset)) {
          markPage(page);
          changed = true;
        }
      }
    }
    if (changed) generation += 1;
  }

  function livePageList() {
    const raw = rawPages(atlas);
    if (!raw) return null;
    const pages = [];
    const byKey = new Map();
    for (let index = 0; index < raw.length; index += 1) {
      const page = raw[index];
      if (!page || typeof page !== 'object') continue;
      pages.push(page);
      const key = residencyKey(page);
      if (key !== null) byKey.set(key, page);
    }
    lastKnownLive = byKey;
    return pages;
  }

  function refreshLiveIndex() {
    const raw = rawPages(atlas);
    if (!raw) return null;
    const byKey = new Map();
    for (let index = 0; index < raw.length; index += 1) {
      const page = raw[index];
      if (!page || typeof page !== 'object') continue;
      const key = residencyKey(page);
      if (key !== null) byKey.set(key, page);
    }
    lastKnownLive = byKey;
    return byKey;
  }

  function pruneRepresentatives() {
    for (const key of representatives.keys()) {
      if (!pinned.has(key) && !(building !== null && building.has(key))) {
        representatives.delete(key);
      }
    }
  }

  function looksLikePage(ref) {
    return Boolean(ref && typeof ref === 'object'
      && ('data' in ref || 'shelf' in ref || 'placements' in ref || 'glyphCount' in ref));
  }

  function touchKey(key) {
    if (key === null) return;
    useSeq += 1;
    lastUsed.set(key, useSeq);
  }

  function rememberRepresentative(key, ref) {
    const livePage = lastKnownLive !== null ? lastKnownLive.get(key) : undefined;
    if (livePage !== undefined) {
      representatives.set(key, livePage);
      return;
    }
    if (ref && typeof ref === 'object') representatives.set(key, ref);
  }

  function unpinVanishedPages() {
    const liveIndex = refreshLiveIndex();
    if (liveIndex === null || lastKnownLive === null) return;
    for (const key of pinned) {
      const livePage = liveIndex.get(key);
      if (livePage === undefined) {
        pinned.delete(key);
        representatives.delete(key);
        lastUsed.delete(key);
        continue;
      }
      const rep = representatives.get(key);
      if (rep === undefined || rep === livePage) continue;
      if (looksLikePage(rep)) {
        // The pinned page object vanished and a different page now occupies the same index.
        pinned.delete(key);
        representatives.delete(key);
        lastUsed.delete(key);
      } else {
        representatives.set(key, livePage);
      }
    }
    for (const key of lastUsed.keys()) {
      if (!lastKnownLive.has(key)) lastUsed.delete(key);
    }
  }

  function markPage(page) {
    touchSeq += 1;
    pageTokens.set(page, touchSeq);
    const key = residencyKey(page);
    if (key !== null) touchKey(key);
  }

  const tracker = {
    tracksPages,
    get generation() {
      return generation;
    },
    get invalidation() {
      return invalidation;
    },
    pageToken(page) {
      let epoch = 0;
      if (page && typeof page === 'object') {
        const stored = pageTokens.get(page);
        if (stored !== undefined) epoch = stored;
      }
      if (epoch === 0) {
        if (zeroTokenInvalidation !== invalidation) {
          zeroToken = `${invalidation}:0`;
          zeroTokenInvalidation = invalidation;
        }
        return zeroToken;
      }
      const cached = pageTokenStrings.get(page);
      if (cached !== undefined && cached.invalidation === invalidation && cached.epoch === epoch) {
        return cached.token;
      }
      const token = `${invalidation}:${epoch}`;
      if (cached !== undefined) {
        cached.invalidation = invalidation;
        cached.epoch = epoch;
        cached.token = token;
      } else {
        pageTokenStrings.set(page, { invalidation, epoch, token });
      }
      return token;
    },
    invalidate(page) {
      generation += 1;
      if (page && typeof page === 'object') {
        markPage(page);
      } else {
        invalidation += 1;
      }
    },
    get frameIndex() {
      return frameIndex;
    },
    get buildingFrame() {
      return building !== null;
    },
    beginFrame() {
      if (building !== null) return;
      unpinVanishedPages();
      pruneRepresentatives();
      building = new Set();
    },
    recordPageReference(page) {
      if (building === null) return;
      const key = residencyKey(page);
      if (key === null) return;
      building.add(key);
      rememberRepresentative(key, page);
      touchKey(key);
    },
    releasePageReference(page) {
      const key = residencyKey(page);
      if (key === null) return false;
      const removed = building !== null ? building.delete(key) : pinned.delete(key);
      if (removed && !pinned.has(key) && (building === null || !building.has(key))) {
        representatives.delete(key);
      }
      return removed;
    },
    endFrame() {
      if (building === null) return frameIndex;
      pinned = building;
      building = null;
      frameIndex += 1;
      unpinVanishedPages();
      pruneRepresentatives();
      return frameIndex;
    },
    isResident(page) {
      const key = residencyKey(page);
      if (key === null) return false;
      if (pinned.has(key)) return true;
      return building !== null && building.has(key);
    },
    residentPages() {
      const buildingActive = building !== null;
      const live = livePageList();
      const ordered = [];
      if (live !== null) {
        for (let index = 0; index < live.length; index += 1) {
          const page = live[index];
          const key = residencyKey(page);
          if (key === null) continue;
          if (pinned.has(key) || (buildingActive && building.has(key))) ordered.push(page);
        }
        return ordered;
      }
      for (const [key, page] of representatives) {
        if (pinned.has(key) || (buildingActive && building.has(key))) ordered.push(page);
      }
      return ordered;
    },
    evictablePages() {
      const live = livePageList();
      if (live === null) return [];
      const buildingActive = building !== null;
      const evictable = [];
      for (let index = 0; index < live.length; index += 1) {
        const page = live[index];
        const key = residencyKey(page);
        if (key !== null && (pinned.has(key) || (buildingActive && building.has(key)))) continue;
        evictable.push(page);
      }
      return evictable;
    },
    touchPage(page) {
      const key = residencyKey(page);
      if (key === null) return false;
      const liveIndex = refreshLiveIndex();
      if (liveIndex !== null && !liveIndex.has(key)) return false;
      touchKey(key);
      return true;
    },
    evictionCandidates() {
      const live = livePageList();
      if (live === null) return [];
      const buildingActive = building !== null;
      const candidates = [];
      let touched = null;
      for (let index = 0; index < live.length; index += 1) {
        const page = live[index];
        const key = residencyKey(page);
        if (key !== null) {
          if (pinned.has(key) || (buildingActive && building.has(key))) continue;
          const used = lastUsed.get(key);
          if (used !== undefined) {
            if (touched === null) touched = [];
            touched.push(page);
            continue;
          }
        }
        candidates.push(page);
      }
      if (touched !== null) {
        if (touched.length > 1) {
          touched.sort((pageA, pageB) => lastUsed.get(residencyKey(pageA)) - lastUsed.get(residencyKey(pageB)));
        }
        for (let index = 0; index < touched.length; index += 1) candidates.push(touched[index]);
      }
      return candidates;
    },
    pickEvictionVictim() {
      const live = livePageList();
      if (live === null) return null;
      const buildingActive = building !== null;
      let victim = null;
      let victimUsed = Infinity;
      for (let index = 0; index < live.length; index += 1) {
        const page = live[index];
        const key = residencyKey(page);
        let used = 0;
        if (key !== null) {
          if (pinned.has(key) || (buildingActive && building.has(key))) continue;
          const recorded = lastUsed.get(key);
          if (recorded !== undefined) used = recorded;
        }
        if (used < victimUsed) {
          victim = page;
          victimUsed = used;
        }
      }
      return victim;
    },
  };

  function trackCall(name) {
    const original = atlas[name];
    if (typeof original !== 'function') return;
    atlas[name] = function trackedAtlasMutation() {
      const before = tracksPages ? captureSnapshot() : null;
      let result;
      let failed = false;
      let failure;
      try {
        const argc = arguments.length;
        if (argc === 0) result = original.call(this);
        else if (argc === 1) result = original.call(this, arguments[0]);
        else if (argc === 2) result = original.call(this, arguments[0], arguments[1]);
        else result = original.apply(this, arguments);
      } catch (error) {
        failed = true;
        failure = error;
      }
      try {
        applySnapshotDiff(before);
      } finally {
        if (before !== null) {
          before.length = 0;
          snapshotDepth -= 1;
        }
      }
      if (failed) throw failure;
      return result;
    };
  }

  for (const name of MUTATING_METHODS) trackCall(name);
  trackers.set(atlas, tracker);
  return tracker;
}

/**
 * Explicitly mark atlas pixel content as dirty for raw out-of-band edits not performed through
 * the wrapped atlas methods. Pass a specific page to re-hash one page, or omit it to re-hash all
 * pages on the next texture sync.
 * @param {object} atlas
 * @param {object} [page]
 * @returns {boolean}
 */
export function invalidateAtlasContent(atlas, page) {
  const tracker = trackAtlasMutations(atlas);
  if (!tracker) return false;
  tracker.invalidate(page);
  return true;
}

export default trackAtlasMutations;
