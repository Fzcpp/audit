import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_IMAGE_DECODE_DEFAULT_TIMEOUT_MS,
  WX_IMAGE_DECODE_ERROR_CODES,
  WxImageDecodeError,
  base64ToBytes,
  bytesToBase64,
  decodeWxImage,
  detectWxImageKind,
  fnv1aHex,
  utf8DecodeBytes,
} from '../../src/platform/wx/wx-image-decode.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2]);
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>';

function asciiBytes(text) {
  return Uint8Array.from([...text].map((ch) => ch.charCodeAt(0) & 0xff));
}

const SVG_BYTES = asciiBytes(SVG_TEXT);

function createMockWxImage(onSrc) {
  const created = [];
  const srcs = [];
  let createCalls = 0;
  const wx = {
    createImage() {
      createCalls += 1;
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
          if (onSrc) onSrc(img, value);
        },
      });
      created.push(img);
      return img;
    },
  };
  return {
    wx,
    created,
    srcs,
    get createCalls() { return createCalls; },
  };
}

function loadOnNextTick(width = 48, height = 24) {
  return (img) => {
    queueMicrotask(() => {
      img.width = width;
      img.height = height;
      img.naturalWidth = width;
      img.naturalHeight = height;
      img.complete = true;
      if (typeof img.onload === 'function') img.onload({ type: 'load', target: img });
    });
  };
}

function createMockFs() {
  const files = new Map();
  const calls = { mkdir: [], write: [], unlink: [] };
  const fs = {
    mkdirSync(dir, recursive) {
      calls.mkdir.push([dir, recursive]);
    },
    writeFileSync(filePath, data) {
      calls.write.push([filePath, data]);
      files.set(filePath, data);
    },
    unlinkSync(filePath) {
      calls.unlink.push(filePath);
      files.delete(filePath);
    },
  };
  return { fs, files, calls };
}

function bytesOf(data) {
  if (data instanceof ArrayBuffer) return [...new Uint8Array(data)];
  if (ArrayBuffer.isView(data)) return [...new Uint8Array(data.buffer, data.byteOffset, data.byteLength)];
  return data;
}

// --- pure helpers ----------------------------------------------------------

test('detectWxImageKind sniffs PNG/JPEG/GIF/WebP/SVG magic bytes', () => {
  assert.equal(detectWxImageKind(PNG_BYTES), 'png');
  assert.equal(detectWxImageKind(JPEG_BYTES), 'jpeg');
  assert.equal(detectWxImageKind(GIF_BYTES), 'gif');
  assert.equal(detectWxImageKind(WEBP_BYTES), 'webp');
  assert.equal(detectWxImageKind(SVG_BYTES), 'svg');
  assert.equal(detectWxImageKind(Uint8Array.from([0xef, 0xbb, 0xbf, ...asciiBytes('  <?xml version="1.0"?><svg></svg>')])), 'svg');
  assert.equal(detectWxImageKind(Uint8Array.from([1, 2, 3, 4])), 'unknown');
  assert.equal(detectWxImageKind(new Uint8Array(0)), 'unknown');
  // ArrayBuffer / subview inputs respect the view window (magic outside the
  // view is ignored, magic inside is detected).
  const outer = new Uint8Array([0, 0, ...PNG_BYTES, 0, 0]);
  assert.equal(detectWxImageKind(outer.subarray(2, 2 + PNG_BYTES.length)), 'png');
  assert.equal(detectWxImageKind(PNG_BYTES.buffer), 'png');
});

test('bytesToBase64 / base64ToBytes / utf8DecodeBytes / fnv1aHex are pure-JS deterministic', () => {
  assert.equal(bytesToBase64(Uint8Array.from([77, 97, 110])), 'TWFu');
  assert.equal(bytesToBase64(Uint8Array.from([77])), 'TQ==');
  assert.equal(bytesToBase64(Uint8Array.from([77, 97])), 'TWE=');
  assert.equal(bytesToBase64(new Uint8Array(0)), '');
  const big = new Uint8Array(100000);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) & 0xff;
  const encoded = bytesToBase64(big);
  assert.equal(typeof encoded, 'string');
  assert.ok(encoded.length > 133000);
  assert.deepEqual(base64ToBytes(encoded), big);
  assert.deepEqual([...base64ToBytes('TWFu')], [77, 97, 110]);
  assert.equal(utf8DecodeBytes(asciiBytes('hello svg')), 'hello svg');
  assert.equal(utf8DecodeBytes(Uint8Array.from([0xe4, 0xbd, 0xa0, 0xe5, 0xa5, 0xbd])), '你好');
  assert.equal(utf8DecodeBytes(Uint8Array.from([0xf0, 0x9f, 0x98, 0x80])), String.fromCodePoint(0x1f600));
  assert.equal(utf8DecodeBytes(Uint8Array.from([0xff])), '\uFFFD');
  assert.equal(fnv1aHex(new Uint8Array(0)), '811c9dc5');
  assert.equal(fnv1aHex(Uint8Array.from([1, 2, 3])), fnv1aHex(Uint8Array.from([1, 2, 3])));
  assert.notEqual(fnv1aHex(PNG_BYTES), fnv1aHex(JPEG_BYTES));
  assert.match(fnv1aHex(PNG_BYTES), /^[0-9a-f]{8}$/);
});

// --- string sources --------------------------------------------------------

test('string src is passed to wx.createImage().src and resolves on onload dimensions', async () => {
  const mock = createMockWxImage(loadOnNextTick(48, 24));
  const result = await decodeWxImage(mock.wx, 'hero.png', { timeoutMs: 0 });
  assert.equal(result.image, mock.created[0]);
  assert.equal(result.width, 48);
  assert.equal(result.height, 24);
  assert.deepEqual(mock.srcs, ['hero.png']);
  assert.equal(mock.createCalls, 1);
});

test('string src resolves dimensions from width/height when naturalWidth is absent', async () => {
  const mock = createMockWxImage((img) => {
    queueMicrotask(() => {
      img.width = 30;
      img.height = 15;
      img.onload({ type: 'load' });
    });
  });
  const result = await decodeWxImage(mock.wx, 'data:image/png;base64,AAAA', { timeoutMs: 0 });
  assert.equal(result.width, 30);
  assert.equal(result.height, 15);
  assert.deepEqual(mock.srcs, ['data:image/png;base64,AAAA']);
});

// --- raster bytes: data URI and temp-file legs -----------------------------

test('PNG bytes with writeTempFile:false use a base64 data URI leg', async () => {
  const mock = createMockWxImage(loadOnNextTick(16, 16));
  const result = await decodeWxImage(mock.wx, PNG_BYTES, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(result.width, 16);
  assert.equal(result.height, 16);
  assert.equal(mock.srcs.length, 1);
  assert.equal(mock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);
});

test('JPEG and GIF bytes use the matching data URI mime type', async () => {
  const jpegMock = createMockWxImage(loadOnNextTick(8, 8));
  await decodeWxImage(jpegMock.wx, JPEG_BYTES, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(jpegMock.srcs[0], `data:image/jpeg;base64,${bytesToBase64(JPEG_BYTES)}`);

  const gifMock = createMockWxImage(loadOnNextTick(8, 8));
  await decodeWxImage(gifMock.wx, GIF_BYTES, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(gifMock.srcs[0], `data:image/gif;base64,${bytesToBase64(GIF_BYTES)}`);
});

test('PNG bytes are written under USER_DATA_PATH/__audit_img and loaded from the temp path', async () => {
  const { fs, calls } = createMockFs();
  const mock = createMockWxImage(loadOnNextTick(32, 16));
  mock.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  mock.wx.getFileSystemManager = () => fs;
  const result = await decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 });
  assert.equal(result.width, 32);
  assert.equal(result.height, 16);
  const expectedDir = 'wxfile://usr/__audit_img';
  const expectedPath = `${expectedDir}/${fnv1aHex(PNG_BYTES)}.png`;
  assert.deepEqual(calls.mkdir, [[expectedDir, true]]);
  assert.equal(calls.write.length, 1);
  assert.equal(calls.write[0][0], expectedPath);
  assert.deepEqual(bytesOf(calls.write[0][1]), [...PNG_BYTES]);
  assert.deepEqual(mock.srcs, [expectedPath]);
  assert.deepEqual(calls.unlink, []);
});

test('cleanupTempFile:true unlinks only the temp file this call wrote', async () => {
  const { fs, calls } = createMockFs();
  const mock = createMockWxImage(loadOnNextTick(10, 10));
  mock.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  mock.wx.getFileSystemManager = () => fs;
  await decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0, cleanupTempFile: true });
  assert.deepEqual(calls.unlink, [`wxfile://usr/__audit_img/${fnv1aHex(PNG_BYTES)}.png`]);
});

test('temp file write failure fails closed without falling back to a data URI', async () => {
  const mock = createMockWxImage(loadOnNextTick(12, 24));
  mock.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  const diskFull = new Error('disk full');
  mock.wx.getFileSystemManager = () => ({
    mkdirSync() {},
    writeFileSync() { throw diskFull; },
  });
  await assert.rejects(
    () => decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED
      && err.cause === diskFull,
  );
  assert.deepEqual(mock.srcs, []);
});

test('missing FileSystemManager or USER_DATA_PATH fails closed instead of falling back to a data URI', async () => {
  const noFs = createMockWxImage(loadOnNextTick(5, 6));
  noFs.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  await assert.rejects(
    () => decodeWxImage(noFs.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
  );
  assert.deepEqual(noFs.srcs, []);

  const { fs } = createMockFs();
  const noUserPath = createMockWxImage(loadOnNextTick(5, 6));
  noUserPath.wx.getFileSystemManager = () => fs;
  await assert.rejects(
    () => decodeWxImage(noUserPath.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
  );
  assert.deepEqual(noUserPath.srcs, []);
});

test('async writeFile is used when writeFileSync is missing and fail callback rejects typed error', async () => {
  const writes = [];
  const mock = createMockWxImage(loadOnNextTick(7, 7));
  mock.wx.env = { USER_DATA_PATH: 'usr' };
  mock.wx.getFileSystemManager = () => ({
    mkdirSync() {},
    writeFile(opts) {
      writes.push(opts);
      opts.success({ errMsg: 'writeFile:ok' });
    },
  });
  await decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].filePath, `usr/__audit_img/${fnv1aHex(PNG_BYTES)}.png`);
  assert.deepEqual(bytesOf(writes[0].data), [...PNG_BYTES]);
  assert.equal(mock.srcs[0], writes[0].filePath);

  const failWrite = createMockWxImage(loadOnNextTick(7, 7));
  failWrite.wx.env = { USER_DATA_PATH: 'usr' };
  failWrite.wx.getFileSystemManager = () => ({
    mkdirSync() {},
    writeFile(opts) { opts.fail({ errMsg: 'writeFile:fail no space' }); },
  });
  await assert.rejects(
    () => decodeWxImage(failWrite.wx, JPEG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED
      && err.cause && err.cause.errMsg === 'writeFile:fail no space',
  );
  assert.deepEqual(failWrite.srcs, []);
});

test('mkdir failures fail closed without attempting a data URI fallback', async () => {
  const { fs, calls } = createMockFs();
  const existsErr = Object.assign(new Error('mkdirSync:fail directory already exists'), { errCode: 'WX_SHIM_DIR_EXISTS' });
  fs.mkdirSync = () => { throw existsErr; };
  const mock = createMockWxImage(loadOnNextTick(9, 9));
  mock.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  mock.wx.getFileSystemManager = () => fs;
  await assert.rejects(
    () => decodeWxImage(mock.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED && err.cause === existsErr,
  );
  assert.equal(calls.write.length, 0);
  assert.deepEqual(mock.srcs, []);

  const broken = createMockWxImage(loadOnNextTick(9, 9));
  broken.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  const eacces = new Error('EACCES');
  broken.wx.getFileSystemManager = () => ({
    mkdirSync() { throw eacces; },
    writeFileSync() { throw new Error('no such directory'); },
  });
  await assert.rejects(
    () => decodeWxImage(broken.wx, PNG_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED && err.cause === eacces,
  );
  assert.deepEqual(broken.srcs, []);
});

// --- SVG bytes / data URIs -------------------------------------------------

test('SVG bytes are encoded as a base64 SVG data URI for wx.createImage', async () => {
  const mock = createMockWxImage(loadOnNextTick(4, 4));
  const result = await decodeWxImage(mock.wx, SVG_BYTES, { timeoutMs: 0 });
  assert.equal(result.width, 4);
  assert.equal(result.height, 4);
  assert.equal(mock.srcs[0], `data:image/svg+xml;base64,${bytesToBase64(SVG_BYTES)}`);
});

test('SVG bytes with options.svgToPng convert to PNG bytes before decoding', async () => {
  const seen = [];
  const pngOut = Uint8Array.from([...PNG_BYTES, 42]);
  const mock = createMockWxImage(loadOnNextTick(64, 32));
  mock.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  const { fs, calls } = createMockFs();
  mock.wx.getFileSystemManager = () => fs;
  const result = await decodeWxImage(mock.wx, SVG_BYTES, {
    timeoutMs: 0,
    svgToPng(svgText, ctx) {
      seen.push({ svgText, source: ctx.source });
      return pngOut;
    },
  });
  assert.equal(result.width, 64);
  assert.equal(result.height, 32);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].svgText, SVG_TEXT);
  assert.equal(seen[0].source, 'bytes');
  assert.equal(calls.write.length, 1);
  assert.equal(calls.write[0][0], `wxfile://usr/__audit_img/${fnv1aHex(pngOut)}.png`);
  assert.deepEqual(bytesOf(calls.write[0][1]), [...pngOut]);
});

test('svgToPng returning a PNG data URI string or failing is handled cleanly', async () => {
  const mock = createMockWxImage(loadOnNextTick(11, 22));
  const result = await decodeWxImage(mock.wx, SVG_BYTES, {
    timeoutMs: 0,
    writeTempFile: false,
    svgToPng: () => `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`,
  });
  assert.equal(result.width, 11);
  assert.equal(mock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);

  const badMock = createMockWxImage(loadOnNextTick(1, 1));
  await assert.rejects(
    () => decodeWxImage(badMock.wx, SVG_BYTES, { timeoutMs: 0, svgToPng: () => { throw new Error('converter boom'); } }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED && /converter boom/.test(err.message),
  );
  await assert.rejects(
    () => decodeWxImage(badMock.wx, SVG_BYTES, { timeoutMs: 0, svgToPng: () => SVG_BYTES }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
  );
  await assert.rejects(
    () => decodeWxImage(badMock.wx, SVG_BYTES, { timeoutMs: 0, svgToPng: () => 123 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
  );
});

test('URL-encoded SVG data URI string is rejected unless options.svgToPng is supplied', async () => {
  const urlEncoded = `data:image/svg+xml,${encodeURIComponent(SVG_TEXT)}`;
  const noConv = createMockWxImage(loadOnNextTick(4, 4));
  await assert.rejects(
    () => decodeWxImage(noConv.wx, urlEncoded, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED
      && /base64/.test(err.message)
      && /svgToPng/.test(err.message),
  );
  assert.equal(noConv.createCalls, 0);

  const seen = [];
  const withConv = createMockWxImage(loadOnNextTick(9, 8));
  const result = await decodeWxImage(withConv.wx, urlEncoded, {
    timeoutMs: 0,
    writeTempFile: false,
    svgToPng(svgText, ctx) {
      seen.push({ svgText, source: ctx.source });
      return PNG_BYTES;
    },
  });
  assert.equal(result.width, 9);
  assert.equal(seen[0].svgText, SVG_TEXT);
  assert.equal(seen[0].source, 'data-uri');
  assert.equal(withConv.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);
});

test('base64 SVG data URI load failure rejects with cause and never retries through svgToPng', async () => {
  const dataUri = `data:image/svg+xml;base64,${bytesToBase64(SVG_BYTES)}`;
  const hostError = { errMsg: 'RET_NOT_EXISTS' };
  const failing = (img) => {
    queueMicrotask(() => { if (typeof img.onerror === 'function') img.onerror(hostError); });
  };
  const noConv = createMockWxImage(failing);
  await assert.rejects(
    () => decodeWxImage(noConv.wx, dataUri, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED
      && err.cause === hostError,
  );

  let converterCalls = 0;
  const withConv = createMockWxImage(failing);
  await assert.rejects(
    () => decodeWxImage(withConv.wx, dataUri, {
      timeoutMs: 0,
      writeTempFile: false,
      svgToPng() {
        converterCalls += 1;
        return PNG_BYTES;
      },
    }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED
      && err.cause === hostError,
  );
  assert.equal(converterCalls, 0);
  assert.equal(withConv.srcs.length, 1);
  assert.equal(withConv.srcs[0], dataUri);
});

// --- WebP & unknown formats ------------------------------------------------

test('WebP bytes fail loudly without webpDecoder (never a silent 0x0 image)', async () => {
  const mock = createMockWxImage(loadOnNextTick(1, 1));
  await assert.rejects(
    () => decodeWxImage(mock.wx, WEBP_BYTES, { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.WEBP_UNSUPPORTED
      && /WebP/i.test(err.message)
      && /webpDecoder/.test(err.message),
  );
  assert.equal(mock.createCalls, 0);
});

test('WebP bytes with options.webpDecoder decode via returned bytes, src string, or object', async () => {
  const seen = [];
  const bytesMock = createMockWxImage(loadOnNextTick(14, 14));
  const viaBytes = await decodeWxImage(bytesMock.wx, WEBP_BYTES, {
    timeoutMs: 0,
    writeTempFile: false,
    webpDecoder(bytes, ctx) {
      seen.push({ len: bytes.length, kind: ctx.kind });
      return PNG_BYTES;
    },
  });
  assert.equal(viaBytes.width, 14);
  assert.deepEqual(seen, [{ len: WEBP_BYTES.length, kind: 'webp' }]);
  assert.equal(bytesMock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);

  const strMock = createMockWxImage(loadOnNextTick(21, 12));
  const viaString = await decodeWxImage(strMock.wx, WEBP_BYTES, {
    timeoutMs: 0,
    webpDecoder: () => 'decoded.webp.png',
  });
  assert.equal(viaString.width, 21);
  assert.deepEqual(strMock.srcs, ['decoded.webp.png']);

  const objectImage = { width: 77, height: 33, tag: 'decoded-webp-handle' };
  const objMock = createMockWxImage(loadOnNextTick(1, 1));
  const viaObject = await decodeWxImage(objMock.wx, WEBP_BYTES, {
    timeoutMs: 0,
    webpDecoder: () => ({ image: objectImage, width: 77, height: 33 }),
  });
  assert.equal(viaObject.image, objectImage);
  assert.equal(viaObject.width, 77);
  assert.equal(viaObject.height, 33);
  assert.equal(objMock.createCalls, 0);
});

test('WebP decoder errors, recursion, and invalid return values are explicit failures', async () => {
  const mock = createMockWxImage(loadOnNextTick(1, 1));
  await assert.rejects(
    () => decodeWxImage(mock.wx, WEBP_BYTES, { timeoutMs: 0, webpDecoder: () => { throw new Error('no codec'); } }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED && /no codec/.test(err.message),
  );
  await assert.rejects(
    () => decodeWxImage(mock.wx, WEBP_BYTES, { timeoutMs: 0, webpDecoder: () => WEBP_BYTES }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
  );
  await assert.rejects(
    () => decodeWxImage(mock.wx, WEBP_BYTES, { timeoutMs: 0, webpDecoder: () => ({ image: {}, width: 0, height: 0 }) }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
  );
  await assert.rejects(
    () => decodeWxImage(mock.wx, WEBP_BYTES, { timeoutMs: 0, webpDecoder: () => 42 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
  );
});

test('unknown bytes throw a descriptive unsupported-format error', async () => {
  const mock = createMockWxImage(loadOnNextTick(1, 1));
  await assert.rejects(
    () => decodeWxImage(mock.wx, Uint8Array.from([0x01, 0x02, 0x03, 0x04]), { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.UNSUPPORTED_FORMAT
      && /01 02 03 04/.test(err.message),
  );
  assert.equal(mock.createCalls, 0);
});

// --- load failures and zero dimensions -------------------------------------

test('onerror rejects with WX_IMAGE_LOAD_FAILED including host errMsg and cause', async () => {
  const hostError = { errMsg: 'decode failed: bad crc' };
  const mock = createMockWxImage((img) => {
    queueMicrotask(() => { img.onerror(hostError); });
  });
  await assert.rejects(
    () => decodeWxImage(mock.wx, 'broken.png', { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED
      && err.cause === hostError
      && /broken\.png/.test(err.message)
      && /bad crc/.test(err.message),
  );
});

test('onload with 0x0 dimensions always rejects even when dimension options are provided', async () => {
  const zero = createMockWxImage((img) => {
    queueMicrotask(() => { img.onload({ type: 'load' }); });
  });
  await assert.rejects(
    () => decodeWxImage(zero.wx, 'zero.png', { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS
      && err.cause instanceof Error,
  );

  const withWidthOption = createMockWxImage((img) => {
    queueMicrotask(() => { img.onload({ type: 'load' }); });
  });
  await assert.rejects(
    () => decodeWxImage(withWidthOption.wx, 'zero.png', { timeoutMs: 0, width: 50, height: 25 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS,
  );

  const withExpectedOption = createMockWxImage((img) => {
    queueMicrotask(() => { img.onload({ type: 'load' }); });
  });
  await assert.rejects(
    () => decodeWxImage(withExpectedOption.wx, 'zero.png', { timeoutMs: 0, expectedWidth: 60, expectedHeight: 30 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS,
  );

  const partial = createMockWxImage((img) => {
    queueMicrotask(() => {
      img.naturalWidth = 48;
      img.naturalHeight = 0;
      img.onload({ type: 'load' });
    });
  });
  await assert.rejects(
    () => decodeWxImage(partial.wx, 'partial.png', { timeoutMs: 0, height: 24 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS,
  );
});

// --- timeout & sync-complete guard -----------------------------------------

test('timeout defaults to 15000ms, rejects with WX_IMAGE_DECODE_TIMEOUT, and clears the timer on settle', async () => {
  const delays = [];
  const cleared = [];
  const pending = new Map();
  let nextId = 0;
  const setTimeoutImpl = (fn, ms) => {
    nextId += 1;
    delays.push(ms);
    pending.set(nextId, fn);
    return nextId;
  };
  const clearTimeoutImpl = (id) => {
    cleared.push(id);
    pending.delete(id);
  };

  const hanging = createMockWxImage(() => {});
  const promise = decodeWxImage(hanging.wx, 'slow.png', { setTimeout: setTimeoutImpl, clearTimeout: clearTimeoutImpl });
  await Promise.resolve();
  assert.deepEqual(delays, [WX_IMAGE_DECODE_DEFAULT_TIMEOUT_MS]);
  assert.equal(WX_IMAGE_DECODE_DEFAULT_TIMEOUT_MS, 15000);
  const fire = pending.get(1);
  pending.delete(1);
  fire();
  await assert.rejects(
    () => promise,
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.TIMEOUT
      && /15000ms/.test(err.message)
      && /slow\.png/.test(err.message),
  );
  assert.deepEqual(cleared, []);

  // Successful load clears the pending timer.
  delays.length = 0;
  cleared.length = 0;
  const fast = createMockWxImage(loadOnNextTick(10, 10));
  const ok = await decodeWxImage(fast.wx, 'fast.png', { setTimeout: setTimeoutImpl, clearTimeout: clearTimeoutImpl });
  assert.equal(ok.width, 10);
  assert.deepEqual(delays, [15000]);
  assert.equal(cleared.length, 1);
  assert.equal(pending.size, 0);
});

test('custom timeoutMs is honored and timeoutMs:0 disables timer scheduling', async () => {
  const delays = [];
  let timerFn = null;
  const setTimeoutImpl = (fn, ms) => { delays.push(ms); timerFn = fn; return 9; };
  const clearTimeoutImpl = () => {};
  const hanging = createMockWxImage(() => {});
  const p = decodeWxImage(hanging.wx, 'slow.png', { timeoutMs: 25, setTimeout: setTimeoutImpl, clearTimeout: clearTimeoutImpl });
  await Promise.resolve();
  assert.deepEqual(delays, [25]);
  timerFn();
  await assert.rejects(() => p, (err) => err.code === WX_IMAGE_DECODE_ERROR_CODES.TIMEOUT && /25ms/.test(err.message));

  const disabled = createMockWxImage(loadOnNextTick(3, 4));
  const res = await decodeWxImage(disabled.wx, 'fast.png', { timeoutMs: 0, setTimeout: setTimeoutImpl });
  assert.equal(res.width, 3);
  assert.deepEqual(delays, [25]);
});

test('timer scheduling and image.src assignment failures reject with wrapped cause and clear timer state', async () => {
  const scheduleErr = new Error('setTimeout unavailable');
  const cleared = [];
  const scheduleFail = createMockWxImage(() => {});
  await assert.rejects(
    () => decodeWxImage(scheduleFail.wx, 'sched.png', {
      timeoutMs: 50,
      setTimeout() { throw scheduleErr; },
      clearTimeout(id) { cleared.push(id); },
    }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.TIMEOUT
      && err.cause === scheduleErr,
  );
  assert.deepEqual(scheduleFail.srcs, []);
  assert.deepEqual(cleared, []);

  const clearedAfterSrc = [];
  const srcErr = new Error('src setter boom');
  const srcFailWx = {
    createImage() {
      return {
        set src(value) { throw srcErr; },
      };
    },
  };
  await assert.rejects(
    () => decodeWxImage(srcFailWx, 'bad-src.png', {
      timeoutMs: 50,
      setTimeout() { return 77; },
      clearTimeout(id) { clearedAfterSrc.push(id); },
    }),
    (err) => err instanceof WxImageDecodeError
      && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED
      && err.cause === srcErr,
  );
  assert.deepEqual(clearedAfterSrc, [77]);
});

test('dimension getter and clearTimeout failures reject without unhandled exceptions', async () => {
  const getterErr = new Error('naturalWidth getter boom');
  const getterFail = createMockWxImage((img) => {
    img.complete = true;
    Object.defineProperty(img, 'naturalWidth', {
      get() { throw getterErr; },
    });
  });
  await assert.rejects(
    () => decodeWxImage(getterFail.wx, 'getter.png', { timeoutMs: 0 }),
    (err) => err === getterErr,
  );

  const clearErr = new Error('clearTimeout boom');
  const clearFail = createMockWxImage(loadOnNextTick(8, 8));
  await assert.rejects(
    () => decodeWxImage(clearFail.wx, 'clear.png', {
      timeoutMs: 100,
      setTimeout() { return 5; },
      clearTimeout() { throw clearErr; },
    }),
    (err) => err === clearErr,
  );
});

test('synchronous complete flag or dimensions resolve on the next microtask (double-resolve guarded)', async () => {
  const syncComplete = createMockWxImage((img) => {
    img.complete = true;
    img.naturalWidth = 12;
    img.naturalHeight = 12;
  });
  const r1 = await decodeWxImage(syncComplete.wx, 'sync-complete.png', { timeoutMs: 0 });
  assert.equal(r1.width, 12);
  assert.equal(r1.height, 12);

  const syncDims = createMockWxImage((img) => {
    img.width = 20;
    img.height = 10;
  });
  const r2 = await decodeWxImage(syncDims.wx, 'sync-dims.png', { timeoutMs: 0 });
  assert.equal(r2.width, 20);
  assert.equal(r2.height, 10);

  // onload fired twice plus a late onerror: resolution happens exactly once.
  let onloadCalls = 0;
  const doubleFire = createMockWxImage((img) => {
    queueMicrotask(() => {
      onloadCalls += 1;
      img.width = 33;
      img.height = 44;
      img.onload({ type: 'load' });
      img.onload({ type: 'load' });
      img.onerror({ errMsg: 'late error' });
    });
  });
  const r3 = await decodeWxImage(doubleFire.wx, 'double.png', { timeoutMs: 0 });
  assert.equal(r3.width, 33);
  assert.equal(r3.height, 44);
  assert.equal(onloadCalls, 1);
});

// --- input validation ------------------------------------------------------

test('decodeWxImage validates wx host, options, src type, empty bytes, and honors subview byteOffset', async () => {
  const mock = createMockWxImage(loadOnNextTick(16, 8));
  await assert.rejects(() => decodeWxImage(null, 'a.png'), TypeError);
  await assert.rejects(() => decodeWxImage(mock.wx, 'a.png', null), TypeError);
  await assert.rejects(() => decodeWxImage(mock.wx, 'a.png', []), TypeError);
  await assert.rejects(() => decodeWxImage(mock.wx, 123), TypeError);
  await assert.rejects(() => decodeWxImage(mock.wx, new Uint8Array(0), { timeoutMs: 0 }),
    (err) => err.code === WX_IMAGE_DECODE_ERROR_CODES.INVALID_INPUT);
  await assert.rejects(() => decodeWxImage(mock.wx, '', { timeoutMs: 0 }),
    (err) => err.code === WX_IMAGE_DECODE_ERROR_CODES.INVALID_INPUT);

  const noCreateImage = { };
  await assert.rejects(
    () => decodeWxImage(noCreateImage, 'a.png', { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.CREATE_IMAGE_UNAVAILABLE,
  );

  // Subview with non-zero byteOffset: only the view window is sniffed/encoded.
  const outer = new Uint8Array([0xaa, 0xbb, ...PNG_BYTES, 0xcc]);
  const view = outer.subarray(2, 2 + PNG_BYTES.length);
  const subviewMock = createMockWxImage(loadOnNextTick(7, 7));
  await decodeWxImage(subviewMock.wx, view, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(subviewMock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);

  // ArrayBuffer input and DataView input are accepted.
  const abMock = createMockWxImage(loadOnNextTick(7, 7));
  await decodeWxImage(abMock.wx, PNG_BYTES.slice().buffer, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(abMock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);
  const dv = new DataView(outer.buffer, 2, PNG_BYTES.length);
  const dvMock = createMockWxImage(loadOnNextTick(7, 7));
  await decodeWxImage(dvMock.wx, dv, { writeTempFile: false, timeoutMs: 0 });
  assert.equal(dvMock.srcs[0], `data:image/png;base64,${bytesToBase64(PNG_BYTES)}`);
});

// --- wx-env shim integration (headless, no browser/DevTools) ----------------

test('createWxEnv shim integration: temp file leg, data URI leg, and onerror rejection', async () => {
  const hash = fnv1aHex(PNG_BYTES);
  const tempPath = `wxfile://usr/__audit_img/${hash}.png`;
  const { wx, env } = createWxEnv({
    files: {},
    images: {
      [tempPath]: { width: 40, height: 20 },
      'data:image/png;base64,AAAA': { width: 1, height: 1 },
    },
  });
  const decoded = await decodeWxImage(wx, PNG_BYTES, { timeoutMs: 0 });
  assert.equal(decoded.width, 40);
  assert.equal(decoded.height, 20);
  const state = wx.__audit_getState();
  assert.ok(state.files.includes(`usr/__audit_img/${hash}.png`), `expected temp file in shim fs: ${JSON.stringify(state.files)}`);
  assert.equal(env._fs.hasFile(tempPath), true);

  const fromString = await decodeWxImage(wx, 'data:image/png;base64,AAAA', { timeoutMs: 0 });
  assert.equal(fromString.width, 1);
  assert.equal(fromString.height, 1);

  await assert.rejects(
    () => decodeWxImage(wx, 'missing.png', { timeoutMs: 0 }),
    (err) => err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
  );
});
