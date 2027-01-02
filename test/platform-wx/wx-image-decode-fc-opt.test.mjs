import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_IMAGE_DECODE_ERROR_CODES,
  WxImageDecodeError,
  decodeWxImage,
  decodeWxImage as decodeWxImageAlias,
  bytesToBase64,
  fnv1aHex,
} from '../../src/platform/wx/wx-image-decode.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>';
const SVG_BYTES = Uint8Array.from([...SVG_TEXT].map((ch) => ch.charCodeAt(0)));

function createWxMock(onSrc, overrides = {}) {
  const srcs = [];
  const wx = {
    createImage() {
      const img = {
        width: 0,
        height: 0,
        naturalWidth: 0,
        naturalHeight: 0,
        complete: false,
        onload: null,
        onerror: null,
        _src: '',
      };
      Object.defineProperty(img, 'src', {
        enumerable: true,
        get() { return img._src; },
        set(value) {
          img._src = value;
          srcs.push(value);
          onSrc(img, value);
        },
      });
      return img;
    },
    ...overrides,
  };
  return { wx, srcs };
}

test('BASE_SHA is pinned to the mission base commit', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
});

test('public API export signatures and arity stay unchanged', () => {
  assert.equal(typeof decodeWxImage, 'function');
  assert.equal(decodeWxImage, decodeWxImageAlias);
  assert.equal(decodeWxImage.length, 2);
});

test('mutation negative: sync writeFileSync failure fails closed with typed error + cause and never loads a fallback data URI', async () => {
  const diskError = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 4;
      img.naturalHeight = 4;
      img.onload({ type: 'load' });
    });
  }, {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync() { throw diskError; },
      };
    },
  });

  await assert.rejects(
    () => decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => {
      assert.ok(err instanceof WxImageDecodeError);
      assert.equal(err.name, 'WxImageDecodeError');
      assert.match(err.code, /^[A-Z0-9_]+$/);
      assert.equal(err.code, WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED);
      assert.equal(err.cause, diskError);
      return true;
    },
  );
  assert.deepEqual(mock.srcs, [], 'fallback data URI load leg must never be invoked');
});

test('mutation negative: async writeFile fail callback rejects with typed error + cause and never loads a fallback data URI', async () => {
  const failPayload = { errMsg: 'writeFile:fail permission denied', errno: 13 };
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 4;
      img.naturalHeight = 4;
      img.onload({ type: 'load' });
    });
  }, {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFile(opts) {
          opts.fail(failPayload);
        },
      };
    },
  });

  await assert.rejects(
    () => decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => {
      assert.ok(err instanceof WxImageDecodeError);
      assert.equal(err.code, WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED);
      assert.equal(err.cause, failPayload);
      return true;
    },
  );
  assert.deepEqual(mock.srcs, [], 'async write failure must not load a data URI fallback');
});

test('mutation negative: base64 SVG onerror with svgToPng supplied never invokes svgToPng retry and preserves host cause', async () => {
  const hostError = { errMsg: 'RET_NOT_EXISTS' };
  let svgToPngCalls = 0;
  const dataUri = `data:image/svg+xml;base64,${bytesToBase64(SVG_BYTES)}`;
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.onerror(hostError);
    });
  });

  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(
      () => decodeWxImage(mock.wx, dataUri, {
        timeoutMs: 0,
        svgToPng() {
          svgToPngCalls += 1;
          return PNG_BYTES;
        },
      }),
      (err) => err instanceof WxImageDecodeError
        && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED
        && err.cause === hostError,
    );
  }
  assert.equal(svgToPngCalls, 0, 'svgToPng fallback leg must never be invoked after load failure');
  assert.deepEqual(mock.srcs, [dataUri, dataUri]);
});

test('mutation negative: 0x0 onload never fabricates dimensions from options and rejects with cause', async () => {
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 0;
      img.naturalHeight = 0;
      img.width = 0;
      img.height = 0;
      img.onload({ type: 'load' });
    });
  });

  for (const extra of [{ width: 100, height: 50 }, { expectedWidth: 10, expectedHeight: 20 }, { fallbackWidth: 4, fallbackHeight: 4 }]) {
    await assert.rejects(
      () => decodeWxImage(mock.wx, 'zero.png', { timeoutMs: 0, ...extra }),
      (err) => err instanceof WxImageDecodeError
        && err.code === WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS
        && err.cause instanceof Error,
    );
  }
});

test('cleanupTempFile finally cleanup failure is not swallowed and surfaces typed error with cause', async () => {
  const unlinkError = new Error('unlink locked');
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 8;
      img.naturalHeight = 6;
      img.onload({ type: 'load' });
    });
  }, {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync() {},
        unlinkSync() { throw unlinkError; },
      };
    },
  });

  await assert.rejects(
    () => decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0, cleanupTempFile: true }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED
      && err.cause === unlinkError,
  );
});

test('normal temp-file leg and explicit writeTempFile:false data URI leg both resolve', async () => {
  const written = [];
  const mock = createWxMock((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 12;
      img.naturalHeight = 6;
      img.onload({ type: 'load' });
    });
  }, {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync(filePath, data) { written.push([filePath, data]); },
        unlinkSync() {},
      };
    },
  });

  const viaTemp = await decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 });
  assert.equal(viaTemp.width, 12);
  assert.equal(viaTemp.height, 6);
  assert.equal(written.length, 1);
  assert.equal(mock.srcs[0], `wxfile://usr/__audit_img/${fnv1aHex(PNG_BYTES)}.png`);

  const viaDataUri = await decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0, writeTempFile: false });
  assert.equal(viaDataUri.width, 12);
  assert.equal(mock.srcs[1], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);
});
