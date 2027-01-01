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

function pageState(page) {
  if (!page || typeof page !== 'object') return null;
  const shelf = page.shelf && typeof page.shelf === 'object' ? page.shelf : null;
  const data = page.data;
  const byteLength = data && Number.isFinite(data.byteLength) ? data.byteLength : -1;
  return {
    page,
    width: page.width,
    height: page.height,
    format: page.format,
    data,
    byteLength,
    glyphCount: page.glyphCount,
    shelf,
    cursorX: shelf ? shelf.cursorX : undefined,
    cursorY: shelf ? shelf.cursorY : undefined,
    shelfHeight: shelf ? shelf.shelfHeight : undefined,
  };
}

function samePageState(a, b) {
  if (!a || !b) return false;
  return a.page === b.page
    && a.width === b.width
    && a.height === b.height
    && a.format === b.format
    && a.data === b.data
    && a.byteLength === b.byteLength
    && a.glyphCount === b.glyphCount
    && a.shelf === b.shelf
    && a.cursorX === b.cursorX
    && a.cursorY === b.cursorY
    && a.shelfHeight === b.shelfHeight;
}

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

function snapshotPages(atlas) {
  const pages = rawPages(atlas);
  if (!pages) return null;
  const states = [];
  for (let index = 0; index < pages.length; index += 1) {
    const state = pageState(pages[index]);
    if (state) states.push(state);
  }
  return states;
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
  let touchSeq = 0;
  let generation = 0;
  let invalidation = 0;
  const tracksPages = snapshotPages(atlas) !== null;

  let frameIndex = 0;
  let building = null;
  let pinned = new Set();
  const representatives = new Map();
  let lastKnownLive = null;
  let useSeq = 0;
  const lastUsed = new Map();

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
    const live = livePageList();
    if (live === null || lastKnownLive === null) return;
    for (const key of pinned) {
      const livePage = lastKnownLive.get(key);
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
      const epoch = page && typeof page === 'object' ? (pageTokens.get(page) || 0) : 0;
      return `${invalidation}:${epoch}`;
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
      if (building !== null) {
        const removed = building.delete(key);
        pruneRepresentatives();
        return removed;
      }
      const removed = pinned.delete(key);
      pruneRepresentatives();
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
      const residentKeys = buildingActive ? new Set(pinned) : pinned;
      if (buildingActive) {
        for (const key of building) residentKeys.add(key);
      }
      const live = livePageList();
      if (live !== null) {
        return live.filter((page) => {
          const key = residencyKey(page);
          return key !== null && residentKeys.has(key);
        });
      }
      const ordered = [];
      for (const [key, page] of representatives) {
        if (residentKeys.has(key)) ordered.push(page);
      }
      return ordered;
    },
    evictablePages() {
      const live = livePageList();
      if (live === null) return [];
      return live.filter((page) => {
        const key = residencyKey(page);
        if (key !== null && (pinned.has(key) || (building !== null && building.has(key)))) return false;
        return true;
      });
    },
    touchPage(page) {
      const key = residencyKey(page);
      if (key === null) return false;
      const live = livePageList();
      if (live !== null && !lastKnownLive.has(key)) return false;
      touchKey(key);
      return true;
    },
    evictionCandidates() {
      const live = livePageList();
      if (live === null) return [];
      const candidates = [];
      for (let index = 0; index < live.length; index += 1) {
        const page = live[index];
        const key = residencyKey(page);
        if (key !== null && (pinned.has(key) || (building !== null && building.has(key)))) continue;
        const used = key !== null ? (lastUsed.get(key) || 0) : 0;
        candidates.push({ page, used, index });
      }
      candidates.sort((a, b) => (a.used - b.used) || (a.index - b.index));
      return candidates.map((entry) => entry.page);
    },
    pickEvictionVictim() {
      const candidates = tracker.evictionCandidates();
      return candidates.length > 0 ? candidates[0] : null;
    },
  };

  function trackCall(name) {
    const original = atlas[name];
    if (typeof original !== 'function') return;
    atlas[name] = function trackedAtlasMutation(...args) {
      const before = tracksPages ? snapshotPages(atlas) : null;
      try {
        return original.apply(this, args);
      } finally {
        if (!before) {
          // No page snapshot support: conservatively invalidate every page on any mutation.
          invalidation += 1;
          generation += 1;
        } else {
          const after = snapshotPages(atlas);
          if (!after) {
            invalidation += 1;
            generation += 1;
          } else {
            let aligned = after.length === before.length;
            if (aligned) {
              for (let index = 0; index < after.length; index += 1) {
                if (before[index].page !== after[index].page) {
                  aligned = false;
                  break;
                }
              }
            }
            let changed = false;
            if (aligned) {
              for (let index = 0; index < after.length; index += 1) {
                const state = after[index];
                if (!samePageState(before[index], state)) {
                  markPage(state.page);
                  changed = true;
                }
              }
            } else {
              const beforeByPage = new Map();
              for (const state of before) beforeByPage.set(state.page, state);
              changed = after.length !== before.length;
              for (const state of after) {
                const previous = beforeByPage.get(state.page);
                if (!previous || !samePageState(previous, state)) {
                  markPage(state.page);
                  changed = true;
                }
              }
            }
            if (changed) generation += 1;
          }
        }
      }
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
