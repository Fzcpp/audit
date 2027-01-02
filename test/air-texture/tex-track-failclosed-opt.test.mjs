import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  coalesceDirtyRects,
  createAtlasUploadBatcher,
  createGlyphPageSurface,
  normalizeDirtyRect,
  normalizeGlyphPageFormat,
} from '../../src/air-texture/atlas-dirty.mjs';
import {
  ATLAS_PLAN_ERROR,
  AtlasPlanKernelError,
  createAtlasPlanKernel,
} from '../../src/air-texture/atlas-plan-kernel.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';

const BASE_SHA = '673a08edf62109bd4c80351e757a05b530392518';
const atlasDirtySource = readFileSync(new URL('../../src/air-texture/atlas-dirty.mjs', import.meta.url), 'utf8');
const kernelSource = readFileSync(new URL('../../src/air-texture/atlas-plan-kernel.mjs', import.meta.url), 'utf8');
const glyphPageSource = readFileSync(new URL('../../src/air-texture/glyph-page.mjs', import.meta.url), 'utf8');

async function importSource(source, tag) {
  const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}#${tag}`;
  return import(url);
}

function makeKernelBinding(planImpl) {
  const buffer = new ArrayBuffer(4096);
  return {
    memory: { buffer },
    exports: {
      memory: { buffer },
      fs_input_ensure_capacity: () => 64,
      fs_atlas_plan: planImpl,
      fs_atlas_plan_output_ptr: () => 256,
      fs_atlas_plan_output_len: () => 10,
    },
  };
}

test('TEXTRACKFC sources keep zero node imports, LF endings and exact export arities on BASE_SHA', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  for (const src of [atlasDirtySource, kernelSource, glyphPageSource]) {
    assert.equal(/from\s+['"]node:/.test(src), false);
    assert.equal(src.includes('\r'), false);
    assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false);
  }
  assert.equal(coalesceDirtyRects.length, 1);
  assert.equal(normalizeDirtyRect.length, 3);
  assert.equal(normalizeGlyphPageFormat.length, 1);
  assert.equal(createGlyphPageSurface.length, 0);
  assert.equal(createAtlasUploadBatcher.length, 0);
  assert.equal(createAtlasPlanKernel.length, 1);
  assert.equal(createGlyphPageAllocator.length, 0);
});

test('TEXTRACKFC atlas-dirty coalesce typed throw preserves scratch pool cleanup and subsequent coalescing', () => {
  const cause = new Error('rect getter boom');
  const bad = { get x() { throw cause; }, y: 0, w: 4, h: 4 };
  assert.throws(() => coalesceDirtyRects([{ x: 0, y: 0, w: 8, h: 8 }, bad]), (err) => {
    assert.equal(err.name, 'AtlasDirtyError');
    assert.equal(err.code, 'ATLAS_DIRTY_RECT_INVALID');
    assert.equal(err.cause, cause);
    return true;
  });
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual(
      coalesceDirtyRects([{ x: 0, y: 0, w: 4, h: 4 }, { x: 4, y: 0, w: 4, h: 4 }], { width: 64, height: 64 }),
      [{ x: 0, y: 0, w: 8, h: 4, width: 8, height: 4 }],
      `pool slot ${i} reused cleanly after failure`,
    );
  }
  assert.throws(
    () => coalesceDirtyRects([], { maxRects: 0 }),
    (err) => err.code === 'ATLAS_DIRTY_INVALID_OPTION',
  );
  assert.throws(
    () => normalizeDirtyRect({ x: Symbol('s'), y: 0, w: 2, h: 2 }, 32, 32),
    (err) => err.code === 'ATLAS_DIRTY_RECT_INVALID' && err.cause instanceof TypeError,
  );
});

test('TEXTRACKFC glyph surface writeSubRect and format coercion fail closed without dirtying or partial writes', () => {
  const surface = createGlyphPageSurface({ width: 16, height: 16, format: 'r8' });
  assert.equal(surface.writeSubRect(1, 1, 4, 4, new Uint8Array(16).fill(9)), true);
  surface.consumeDirtyRects();
  const before = Uint8Array.from(surface.getPixels());
  const hostileSource = new Proxy(new Uint8Array(16).fill(3), {
    get(target, prop, receiver) {
      if (prop === 'subarray') throw new Error('subarray trap');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => surface.writeSubRect(2, 2, 4, 4, hostileSource),
    (err) => err.code === 'ATLAS_DIRTY_WRITE_SUBRECT_FAILED' && err.cause instanceof Error,
  );
  assert.deepEqual(surface.getPixels(), before, 'failed writeSubRect leaves pixels untouched');
  assert.deepEqual(surface.getDirtyRects(), [], 'failed writeSubRect leaves dirty set untouched');
  const shortLenErr = new Error('len trap');
  const badLenSource = new Uint8Array(16);
  Object.defineProperty(badLenSource, 'byteLength', { get() { throw shortLenErr; } });
  assert.throws(
    () => surface.writeSubRect(2, 2, 4, 4, badLenSource),
    (err) => err.code === 'ATLAS_DIRTY_WRITE_SUBRECT_FAILED' && err.cause === shortLenErr,
  );
  assert.throws(
    () => createGlyphPageSurface({ width: 16, height: 16, data: 'not-bytes' }),
    (err) => err.code === 'ATLAS_DIRTY_DATA_INVALID',
  );
  assert.throws(
    () => normalizeGlyphPageFormat(Symbol('fmt')),
    (err) => err.code === 'ATLAS_DIRTY_FORMAT_INVALID',
  );
  assert.equal(surface.writeSubRect(1, 1, 2, 2, new Uint8Array([1, 2, 3, 4])), true, 'surface recovers after typed failure');
});

test('TEXTRACKFC atlas-plan kernel traps and request getter throws surface typed errors with cause', () => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  const kernel = createAtlasPlanKernel(makeKernelBinding(() => { throw trap; }));
  assert.throws(
    () => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: [[4, 4]] }),
    (err) => err instanceof AtlasPlanKernelError
      && err.code === ATLAS_PLAN_ERROR.EXPORT_CALL_FAILED
      && err.cause === trap,
  );
  const getterCause = new Error('glyphs getter trap');
  assert.throws(
    () => kernel.plan({
      pageWidth: 16,
      pageHeight: 16,
      get glyphs() { throw getterCause; },
    }),
    (err) => err instanceof AtlasPlanKernelError
      && err.code === ATLAS_PLAN_ERROR.INVALID_ARGUMENT
      && err.cause === getterCause,
  );
});

test('TEXTRACKFC glyph-page allocator option getter/coercion throws typed errors with code and cause', () => {
  const cause = new Error('option boom');
  assert.throws(
    () => createGlyphPageAllocator({
      height: 16,
      get width() { throw cause; },
    }),
    (err) => err instanceof RangeError && err.code === 'GLYPH_PAGE_OPTION_UNREADABLE' && err.cause === cause,
  );
  assert.throws(
    () => createGlyphPageAllocator({
      width: 16,
      height: 16,
      format: { toString() { throw cause; } },
    }),
    (err) => err instanceof RangeError && err.code === 'GLYPH_PAGE_FORMAT_INVALID' && err.cause === cause,
  );
  const page = createGlyphPageAllocator({ width: 16, height: 16 });
  assert.ok(page.alloc({ width: 4, height: 4 }));
});

test('TEXTRACKFC mutation negative: reintroducing legacy swallow catch is detected and breaks fail-closed assertions', async () => {
  const originalCatch = `    } catch (cause) {
      if (cause && cause.code) throw cause;
      throw atlasDirtyError('dirty rect list could not be read', 'ATLAS_DIRTY_LIST_INVALID', cause);
    }`;
  const legacySwallow = `    } catch (_listError) {
      // mutated legacy swallow
    }`;
  assert.ok(atlasDirtySource.includes(originalCatch), 'source contains typed list catch');
  const mutatedSource = atlasDirtySource.replace(originalCatch, legacySwallow);
  assert.notEqual(mutatedSource, atlasDirtySource);
  const mutant = await importSource(mutatedSource, `mut-${Date.now()}`);
  const hostile = new Proxy([], { get() { throw new Error('hostile'); } });
  assert.deepEqual(mutant.coalesceDirtyRects(hostile), [], 'mutant swallows error (proves fixture actually mutates behavior)');
  assert.throws(() => {
    assert.throws(() => mutant.coalesceDirtyRects(hostile), (err) => err && err.code === 'ATLAS_DIRTY_LIST_INVALID');
  }, assert.AssertionError, 'fail-closed assertion goes red against the swallow mutant');

  const writeOrig = `    } catch (cause) {
      throw atlasDirtyError('writeSubRect source could not be read or copied', 'ATLAS_DIRTY_WRITE_SUBRECT_FAILED', cause);
    }`;
  assert.ok(atlasDirtySource.includes(writeOrig));
  const writeMutant = await importSource(
    atlasDirtySource.replace(writeOrig, '    } catch (_e) {\n      return false;\n    }'),
    `wmut-${Date.now()}`,
  );
  const ws = writeMutant.createGlyphPageSurface({ width: 8, height: 8 });
  assert.equal(ws.writeSubRect(0, 0, 2, 2, new Proxy({}, { get() { throw new Error('x'); } })), false);
  assert.throws(() => {
    assert.throws(() => ws.writeSubRect(0, 0, 2, 2, new Proxy({}, { get() { throw new Error('x'); } })));
  }, assert.AssertionError, 'writeSubRect assertion goes red against swallow mutant');
});
