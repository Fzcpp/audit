// air-kernel-core: transparent `.wasm.br` loading helper for the unified
// core (ADR-030: `.wasm.br` preferred, zero-copy ABI after instantiate).
//
// 证据层级声明：L1-static-host-shim——本模块只做字节层面的「解压/直通 →
// wasm 字节」归一化与可选 instantiate 委托；纯 Node 单测（注入 mock 解压器
// 与假 DecompressionStream）通过不等于浏览器/微信真机结论。流式路径依赖
// 宿主 `DecompressionStream('br')` 的真实可用性，本仓测试以注入假门面覆盖
// 调用契约，浏览器动态复现留待宿主集成门。
//
// 设计要点（全部 fail-closed，绝不伪造成功）：
// - 输入归一化：ArrayBuffer / ArrayBufferView（含带 byteOffset 的子视图，
//   按视图范围拷贝）/ Promise 前述字节 / `{ bytes }` / 路径字符串（需注入
//   `readBytes(path)` 或 `fetchBytes(path)` 钩子，无任何隐式文件或网络访问）。
// - 编码判定：`encoding: 'auto'`（默认）先看 wasm 魔数（`\0asm`）直通，
//   否则视为 brotli 压缩流；`.wasm.br` / `.wasm` 后缀提示优先于魔数嗅探；
//   显式 `encoding: 'plain' | 'brotli'` 覆盖全部嗅探。brotli 无魔数，
//   'auto' 的「非 wasm 魔数 ⇒ brotli」是约定而非检测证明，判定错误最终由
//   解压失败或 wasm 魔数复核（`expectWasm`，默认开）fail-closed 兜住。
// - 解压器注入（优先级）：`options.decompressor`（函数 / 含 `decompress()`
//   方法的对象 / `'stream'`）→ `options.decompressStream`（构造器注入）→
//   全局 `DecompressionStream`。wx 小游戏等无流式 API 的宿主经注入函数或
//   `fallbackDecompressor` 原生钩子接线；宿主自身能直接吃 `.wasm.br` 路径的
//   实例化（WXWebAssembly）仍归 `src/platform/wx/wx-wasm-loader.mjs`，本模块
//   不重复其路径守卫。
// - 回退语义：`fallbackDecompressor` 仅在主解压器不可用/抛错/返回非法结果时
//   尝试一次；尺寸上限类失败是加载器策略错误，不重试。主、备皆失败时抛
//   `DECOMPRESS_FAILED`，备的错误为 `cause`、主的错误为 `primaryError`。
// - 尺寸上限：`maxInputBytes`（默认 16 MiB）与 `maxOutputBytes`（默认
//   32 MiB）双向卡口；流式路径边读边累计，超限即 cancel 读取并抛
//   `SIZE_LIMIT_EXCEEDED`，不先把巨无霸缓冲全量攒齐。`expectedSize`
//   非空时输出字节数必须逐字节相等，否则 `EXPECTED_SIZE_MISMATCH`。
// - 拷贝语义：直通与解压结果都返回新建 `Uint8Array` 副本，与调用方原缓冲
//   （及解压器返回值）脱钩，互不别名；解压器收到的是子视图安全的副本。
// - 零 `node:` 导入、零宿主全局硬依赖：仅经 ES2018-safe 宿主全局探测读取可选的
//   `DecompressionStream` / `WebAssembly`（探测全程 try/catch，缺失即走注入路径），
//   不引用 DOM/wx 标识符。

export const BR_LOADER_SCHEMA_VERSION = 'audit-air-kernel-core-br-loader/1';
export const BR_LOADER_EVIDENCE_LAYER = 'L1-static-host-shim';

export const DEFAULT_MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export const WASM_MAGIC_BYTES = Object.freeze([0x00, 0x61, 0x73, 0x6d]);

export const BR_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'BR_LOADER_INVALID_INPUT',
  INVALID_OPTIONS: 'BR_LOADER_INVALID_OPTIONS',
  DECOMPRESSOR_UNAVAILABLE: 'BR_LOADER_DECOMPRESSOR_UNAVAILABLE',
  DECOMPRESS_FAILED: 'BR_LOADER_DECOMPRESS_FAILED',
  SIZE_LIMIT_EXCEEDED: 'BR_LOADER_SIZE_LIMIT_EXCEEDED',
  EXPECTED_SIZE_MISMATCH: 'BR_LOADER_EXPECTED_SIZE_MISMATCH',
  INVALID_RESULT: 'BR_LOADER_INVALID_RESULT',
});

export class BrLoaderError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'BrLoaderError';
    this.code = code || 'BR_LOADER_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of ['phase', 'inputBytes', 'outputBytes', 'limit', 'encoding', 'cause', 'primaryError']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

const ENCODINGS = Object.freeze(['auto', 'plain', 'brotli']);
const ENCODING_SET = new Set(ENCODINGS);
const STREAM_CHUNK_BYTES = 64 * 1024;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isByteSource(v) {
  return v instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(v);
}

// ES2018-safe host global lookup: WeChat exposes GameGlobal and lacks the
// ES2019+ global-object builtin; browser hosts expose window/self and Node
// exposes global. Never reference the ES2019+ builtin here.
function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return null;
}

function describeValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  if (typeof v !== 'object') return `${typeof v}(${String(v)})`;
  return Object.prototype.toString.call(v);
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

function optionError(message, cause) {
  const details = { phase: 'options' };
  if (cause !== undefined) details.cause = cause;
  return new BrLoaderError(message, BR_ERROR_CODES.INVALID_OPTIONS, details);
}

function inputError(message, details = {}) {
  return new BrLoaderError(message, BR_ERROR_CODES.INVALID_INPUT, { phase: 'input', ...details });
}

// 子视图安全的字节拷贝：ArrayBuffer 整取、任意 ArrayBufferView 按
// byteOffset/byteLength 取范围，结果为与源脱钩的新 Uint8Array。detached
// 缓冲在构造视图时抛原始 TypeError，此处统一收口为编码的 INVALID_INPUT。
function copyBytes(value) {
  try {
    if (value instanceof ArrayBuffer
      || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
      return new Uint8Array(value).slice();
    }
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  } catch (e) {
    throw inputError(`byte source is not readable (detached or invalid view): ${errorMessage(e)}`, { cause: e });
  }
}

export function isWasmBytes(value) {
  if (!isByteSource(value)) return false;
  let view;
  try {
    view = value instanceof ArrayBuffer
      || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } catch {
    return false;
  }
  if (view.byteLength < WASM_MAGIC_BYTES.length) return false;
  for (let i = 0; i < WASM_MAGIC_BYTES.length; i += 1) {
    if (view[i] !== WASM_MAGIC_BYTES[i]) return false;
  }
  return true;
}

// 'auto' 编码嗅探的纯函数面：wasm 魔数 ⇒ 'plain'，其余字节 ⇒ 'brotli'
// （调用方约定，本函数不声称证明输入确为 brotli 流）。
export function sniffEncoding(value) {
  return isWasmBytes(value) ? 'plain' : 'brotli';
}

function normalizeMaxBytesOption(value, fallback, label) {
  if (value === undefined) return fallback;
  if (value === Number.POSITIVE_INFINITY) return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw optionError(`options.${label} must be a positive safe integer (or Infinity), got ${describeValue(value)}`);
  }
  return value;
}

function validateDecompressorShape(value, label) {
  if (value === undefined) return;
  if (typeof value === 'function') return;
  if (typeof value === 'string') {
    if (value === 'stream') return;
    throw optionError(`options.${label} string form must be "stream", got ${describeValue(value)}`);
  }
  if (value !== null && typeof value === 'object' && typeof value.decompress === 'function') return;
  throw optionError(
    `options.${label} must be a decompress function, an object exposing decompress(), or "stream", got ${describeValue(value)}`,
  );
}

// 选项形状校验（fail-fast，与是否走解压路径无关）：畸形选项一律在触碰
// 输入字节前抛 INVALID_OPTIONS。注意「形状合法但宿主不可用」（如全局无
// DecompressionStream）不在此处判错，留到真正需要解压时抛
// DECOMPRESSOR_UNAVAILABLE——纯 wasm 直通路径不要求解压器存在。校验期任意
// 非编码错误（getter 抛错等）在外层 normalizeOptions 统一收口为带 cause 的
// INVALID_OPTIONS，保证调用方只靠 .code 即可完成错误分类。expectWasm 的
// 入口级缺省（resolve/instantiate 为 true、decompressBrotli 为 false）由
// expectWasmDefault 参数表达：显式性只在本函数内判定一次，入口不再回读
// 原 options 判断，以免晚到抛错的 getter 绕过外层收口。
function normalizeOptionsInner(options, expectWasmDefault) {
  if (!isPlainObject(options)) {
    throw optionError(`options must be a plain object, got ${describeValue(options)}`);
  }
  const out = {};
  const encoding = options.encoding === undefined ? 'auto' : options.encoding;
  if (typeof encoding !== 'string' || !ENCODING_SET.has(encoding)) {
    throw optionError(`options.encoding must be one of ${ENCODINGS.join(', ')}, got ${describeValue(options.encoding)}`);
  }
  out.encoding = encoding;
  out.maxInputBytes = normalizeMaxBytesOption(options.maxInputBytes, DEFAULT_MAX_INPUT_BYTES, 'maxInputBytes');
  out.maxOutputBytes = normalizeMaxBytesOption(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes');
  if (options.expectedSize !== undefined) {
    if (typeof options.expectedSize !== 'number' || !Number.isSafeInteger(options.expectedSize) || options.expectedSize < 0) {
      throw optionError(`options.expectedSize must be a non-negative safe integer, got ${describeValue(options.expectedSize)}`);
    }
    out.expectedSize = options.expectedSize;
  }
  out.expectWasm = options.expectWasm === undefined ? expectWasmDefault : options.expectWasm;
  if (typeof out.expectWasm !== 'boolean') {
    throw optionError(`options.expectWasm must be a boolean, got ${describeValue(options.expectWasm)}`);
  }
  validateDecompressorShape(options.decompressor, 'decompressor');
  validateDecompressorShape(options.fallbackDecompressor, 'fallbackDecompressor');
  if (options.decompressStream !== undefined && typeof options.decompressStream !== 'function') {
    throw optionError(`options.decompressStream must be a DecompressionStream constructor, got ${describeValue(options.decompressStream)}`);
  }
  for (const key of ['readBytes', 'fetchBytes']) {
    if (options[key] !== undefined && typeof options[key] !== 'function') {
      throw optionError(`options.${key} must be a function (path) => bytes`);
    }
  }
  if (options.instantiate !== undefined) {
    const inst = options.instantiate;
    const ok = typeof inst === 'function'
      || (inst !== null && typeof inst === 'object' && typeof inst.instantiate === 'function');
    if (!ok) throw optionError('options.instantiate must be a function (bytes, imports) or an object exposing instantiate()');
  }
  if (options.imports !== undefined && !isPlainObject(options.imports)) {
    throw optionError('options.imports must be a plain object');
  }
  // 透传注入钩子（不复制函数引用以外的状态，options 本身不被修改）。
  out.decompressor = options.decompressor;
  out.fallbackDecompressor = options.fallbackDecompressor;
  out.decompressStream = options.decompressStream;
  out.readBytes = options.readBytes;
  out.fetchBytes = options.fetchBytes;
  out.instantiate = options.instantiate;
  out.imports = options.imports;
  return out;
}

function normalizeOptions(options, expectWasmDefault = true) {
  try {
    return normalizeOptionsInner(options, expectWasmDefault);
  } catch (e) {
    if (e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS) throw e;
    throw optionError(`options validation failed: ${errorMessage(e)}`, e);
  }
}

// loader 单次覆盖合并：非 plain object 覆盖与读取期 getter 抛错一律收口为
// 带 cause 的 INVALID_OPTIONS（与 normalizeOptions 同口径），绝不裸抛
// TypeError/原始 getter 异常穿透到 loader 方法面。每个键值只读一次。
function mergeOptions(base, overrides) {
  if (overrides === undefined) return { ...base };
  if (!isPlainObject(overrides)) {
    throw optionError(`loader overrides must be a plain object, got ${describeValue(overrides)}`);
  }
  try {
    const merged = { ...base };
    for (const key of Object.keys(overrides)) {
      const value = overrides[key];
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  } catch (e) {
    if (e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS) throw e;
    throw optionError(`loader overrides could not be read: ${errorMessage(e)}`, e);
  }
}

const MAX_UNWRAP_STEPS = 100;

// 故意不写 `await current`：await 对同步自递归 thenable 会在 V8 内部展开
// 成无限微任务链（PromiseResolveThenableJob 反复入队），连 setTimeout 都
// 得不到机会（实测：单次 await 自解析 thenable 即可饿死定时器）。直接以
// (resolve, reject) 回调调用 then 同样有坑：把原始值交给 promise 的
// resolve() 会再次触发同化展开。所以这里把值捕获进一个无 then 的盒子
// 再 resolve——解包决策权始终在本函数手里：自引用 identity 立即命中，
// 互引/深嵌套由步数上限硬顶，同步回调的反复调用由 settled 单次语义吸收。
function settleThenable(current, thenFn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      thenFn.call(current, (v) => {
        if (settled) return;
        settled = true;
        resolve({ unwrapValue: v });
      }, (e) => {
        if (settled) return;
        settled = true;
        reject(e);
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        reject(e);
      }
    }
  });
}

async function unwrapInput(input) {
  let current = input;
  for (let step = 0; step < MAX_UNWRAP_STEPS; step += 1) {
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) return current;
    let thenFn;
    try {
      thenFn = current.then;
    } catch (e) {
      throw inputError(`input.then access threw: ${errorMessage(e)}`, { cause: e });
    }
    if (typeof thenFn !== 'function') return current;
    let next;
    try {
      next = (await settleThenable(current, thenFn)).unwrapValue;
    } catch (e) {
      throw inputError(`input promise rejected: ${errorMessage(e)}`, { cause: e });
    }
    if (next === current) {
      throw inputError('input thenable resolved to itself (cycle detected); refusing to unwrap indefinitely');
    }
    current = next;
  }
  throw inputError(`input thenable exceeded ${MAX_UNWRAP_STEPS} unwrap steps; refusing to unwrap indefinitely`);
}

// 输入归一化为 { bytes: Uint8Array 副本, pathHint: string|null }。
// 路径字符串必须经注入的 readBytes/fetchBytes 读取（readBytes 优先），
// 本模块从不自行访问文件系统或网络；字节源按子视图范围拷贝。
async function materializeInput(input, opts) {
  const value = await unwrapInput(input);
  if (typeof value === 'string') {
    if (value.length === 0) throw inputError('input path string must be non-empty', { inputBytes: 0 });
    const reader = opts.readBytes !== undefined ? opts.readBytes : opts.fetchBytes;
    const readerName = opts.readBytes !== undefined ? 'readBytes' : 'fetchBytes';
    if (reader === undefined) {
      throw inputError(
        'string path input requires an injected options.readBytes(path) or options.fetchBytes(path) hook',
        { encoding: 'auto' },
      );
    }
    let out;
    try {
      out = await reader(value);
    } catch (e) {
      throw inputError(`options.${readerName}(${JSON.stringify(value)}) failed: ${errorMessage(e)}`, { cause: e });
    }
    if (!isByteSource(out)) {
      throw inputError(
        `options.${readerName}(${JSON.stringify(value)}) must resolve to an ArrayBuffer or ArrayBufferView, got ${describeValue(out)}`,
        { cause: undefined },
      );
    }
    return { bytes: copyBytes(out), pathHint: value };
  }
  if (isByteSource(value)) return { bytes: copyBytes(value), pathHint: null };
  // {bytes}/{path} 包装器在 hasOwnProperty 与值读取期收口：getter 抛错一律
  // 编为带 cause 的 INVALID_INPUT（如同 then getter 口径），仅原样读取包装
  // 属性、不假装任何字节存在。path getter 抛错同样 fail-closed。
  if (isPlainObject(value)) {
    let hasBytes;
    try {
      hasBytes = Object.prototype.hasOwnProperty.call(value, 'bytes');
    } catch (e) {
      throw inputError(`input.bytes access threw: ${errorMessage(e)}`, { cause: e });
    }
    if (hasBytes) {
      let rawBytes;
      let pathHint;
      try {
        rawBytes = value.bytes;
        pathHint = typeof value.path === 'string' ? value.path : null;
      } catch (e) {
        throw inputError(`input wrapper access threw: ${errorMessage(e)}`, { cause: e });
      }
      const inner = await unwrapInput(rawBytes);
      if (!isByteSource(inner)) {
        throw inputError(`input.bytes must be an ArrayBuffer or ArrayBufferView, got ${describeValue(inner)}`);
      }
      return { bytes: copyBytes(inner), pathHint };
    }
    let pathValue;
    try {
      pathValue = value.path;
    } catch (e) {
      throw inputError(`input.path access threw: ${errorMessage(e)}`, { cause: e });
    }
    if (typeof pathValue === 'string') {
      return materializeInput(pathValue, opts);
    }
  }
  throw inputError(
    `input must be an ArrayBuffer, ArrayBufferView, a promise thereof, { bytes }, or a path string with an injected reader, got ${describeValue(value)}`,
  );
}

function resolveEncoding(bytes, opts, pathHint) {
  if (opts.encoding !== 'auto') return opts.encoding;
  if (pathHint !== null) {
    const lower = pathHint.toLowerCase();
    if (lower.endsWith('.wasm.br')) return 'brotli';
    if (lower.endsWith('.wasm')) return 'plain';
  }
  return isWasmBytes(bytes) ? 'plain' : 'brotli';
}

function checkOutput(output, opts, encoding) {
  if (output.byteLength > opts.maxOutputBytes) {
    throw new BrLoaderError(
      `br-loader: decompressed size ${output.byteLength} exceeds maxOutputBytes ${opts.maxOutputBytes}`,
      BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
      { phase: 'size-check', encoding, outputBytes: output.byteLength, limit: opts.maxOutputBytes },
    );
  }
  if (opts.expectedSize !== undefined && output.byteLength !== opts.expectedSize) {
    throw new BrLoaderError(
      `br-loader: expected output size ${opts.expectedSize}, got ${output.byteLength}`,
      BR_ERROR_CODES.EXPECTED_SIZE_MISMATCH,
      { phase: 'size-check', encoding, outputBytes: output.byteLength, limit: opts.expectedSize },
    );
  }
  if (opts.expectWasm && !isWasmBytes(output)) {
    throw new BrLoaderError(
      'br-loader: output bytes do not carry the wasm magic (\\0asm); refusing to pass corrupt or non-wasm payload downstream',
      BR_ERROR_CODES.INVALID_RESULT,
      { phase: 'magic-check', encoding, outputBytes: output.byteLength },
    );
  }
  return output;
}

function decompressorContext(opts, inputBytes) {
  return Object.freeze({
    inputBytes,
    maxOutputBytes: opts.maxOutputBytes,
    expectWasm: opts.expectWasm,
  });
}

async function callInjectedDecompressor(decompressor, bytes, opts) {
  const ctx = decompressorContext(opts, bytes.byteLength);
  let raw;
  if (typeof decompressor === 'function') {
    raw = await decompressor(bytes, ctx);
  } else {
    raw = await decompressor.decompress(bytes, ctx);
  }
  if (!isByteSource(raw)) {
    // 故意嵌套一层：让回退逻辑能区分「解压器返回非法形状」与其他失败，
    // 且原始非法值不被伪装成空字节。
    const err = new BrLoaderError(
      `injected decompressor must resolve to an ArrayBuffer or ArrayBufferView, got ${describeValue(raw)}`,
      BR_ERROR_CODES.INVALID_RESULT,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength },
    );
    err.cause = raw;
    throw err;
  }
  return copyBytes(raw);
}

function resolveStreamConstructor(opts) {
  if (opts.decompressStream !== undefined) return opts.decompressStream;
  let ctor;
  try {
    const hostGlobal = resolveHostGlobal();
    ctor = hostGlobal ? hostGlobal.DecompressionStream : undefined;
  } catch {
    ctor = undefined;
  }
  return typeof ctor === 'function' ? ctor : null;
}

async function decompressViaStream(bytes, opts, StreamCtor) {
  let stream;
  try {
    stream = new StreamCtor('br');
  } catch (e) {
    throw new BrLoaderError(
      `DecompressionStream("br") construction failed: ${errorMessage(e)}`,
      BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength, cause: e },
    );
  }
  if (!stream || !stream.readable || !stream.writable
    || typeof stream.readable.getReader !== 'function'
    || typeof stream.writable.getWriter !== 'function') {
    throw new BrLoaderError(
      'DecompressionStream instance must expose readable.getReader() and writable.getWriter()',
      BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength },
    );
  }

  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  // 写端错误统一收口：主读循环负责把第一个真实错误抛给调用方，写端
  // Promise 单独挂 catch 防 unhandled rejection（浏览器控制台噪声与
  // Node 进程级拒绝都会污染宿主）。
  let writeError = null;
  const writePromise = (async () => {
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += STREAM_CHUNK_BYTES) {
        await writer.write(bytes.subarray(offset, offset + STREAM_CHUNK_BYTES));
      }
      await writer.close();
    } catch (e) {
      writeError = e;
      try { await writer.abort(e); } catch { /* abort best-effort */ }
    }
  })();

  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!isByteSource(value)) {
        throw new BrLoaderError(
          `DecompressionStream chunk must be an ArrayBuffer or ArrayBufferView, got ${describeValue(value)}`,
          BR_ERROR_CODES.INVALID_RESULT,
          { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength, outputBytes: total },
        );
      }
      const chunk = copyBytes(value);
      total += chunk.byteLength;
      if (total > opts.maxOutputBytes) {
        try { await reader.cancel(); } catch { /* cancel best-effort */ }
        throw new BrLoaderError(
          `br-loader: decompressed size exceeds maxOutputBytes ${opts.maxOutputBytes} (already produced ${total} bytes)`,
          BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
          { phase: 'size-check', encoding: 'brotli', inputBytes: bytes.byteLength, outputBytes: total, limit: opts.maxOutputBytes },
        );
      }
      chunks.push(chunk);
    }
  } catch (e) {
    try { await reader.cancel(); } catch { /* cancel best-effort */ }
    throw e;
  } finally {
    await writePromise;
    try { reader.releaseLock(); } catch { /* real readers expose releaseLock; fakes may not */ }
  }
  if (writeError !== null) {
    const err = new BrLoaderError(
      `DecompressionStream write failed: ${errorMessage(writeError)}`,
      BR_ERROR_CODES.DECOMPRESS_FAILED,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength, outputBytes: total },
    );
    err.cause = writeError;
    throw err;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isSizePolicyError(e) {
  return e instanceof BrLoaderError
    && (e.code === BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED
      || e.code === BR_ERROR_CODES.EXPECTED_SIZE_MISMATCH);
}

// 单次解压尝试（不含回退）：返回 { bytes 副本(未做整体校验), source }。
// source: 'injected' | 'stream'。校验（上限/期望尺寸/魔数）由调用方统一做，
// 但流式路径在读取期已提前执行上限防护，超限错误直接穿透且不进回退。
async function attemptDecompress(bytes, opts) {
  const decompressor = opts.decompressor;
  const wantsStream = decompressor === 'stream' || decompressor === undefined;
  if (decompressor !== undefined && decompressor !== 'stream') {
    const out = await callInjectedDecompressor(decompressor, bytes, opts);
    return { bytes: out, source: 'injected' };
  }
  if (wantsStream) {
    const StreamCtor = resolveStreamConstructor(opts);
    if (StreamCtor === null) {
      throw new BrLoaderError(
        'no brotli decompressor available: provide options.decompressor (function or { decompress }), or a host with DecompressionStream("br")',
        BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
        { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength },
      );
    }
    const out = await decompressViaStream(bytes, opts, StreamCtor);
    return { bytes: out, source: 'stream' };
  }
  // 不可达（normalizeOptions 已收口形状），保留 fail-closed 兜底。
  throw new BrLoaderError(
    'no brotli decompressor configured',
    BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
    { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength },
  );
}

async function decompressWithFallback(bytes, opts) {
  let primaryError = null;
  try {
    const attempted = await attemptDecompress(bytes, opts);
    // 主路径结果先过校验再返回；校验失败分流：尺寸策略错误直抛（不重试
    // 回退），其余（魔数不符等非法结果）允许回退再试一次。
    try {
      return { bytes: checkOutput(attempted.bytes, opts, 'brotli'), source: attempted.source };
    } catch (e) {
      if (isSizePolicyError(e)) throw e;
      primaryError = e;
    }
  } catch (e) {
    if (isSizePolicyError(e)) throw e;
    // 流式上限错误在 attemptDecompress 内已分类为 SIZE_LIMIT_EXCEEDED，
    // 上行已拦截；其余主错误（不可用 / 解压失败 / 非法结果）进入回退。
    primaryError = e;
  }

  if (opts.fallbackDecompressor === undefined) {
    if (primaryError instanceof BrLoaderError
      && primaryError.code === BR_ERROR_CODES.INVALID_RESULT) {
      primaryError.encoding = 'brotli';
      throw primaryError;
    }
    if (primaryError instanceof BrLoaderError
      && primaryError.code === BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE) {
      throw primaryError;
    }
    const wrapped = new BrLoaderError(
      `brotli decompression failed: ${errorMessage(primaryError)}`,
      BR_ERROR_CODES.DECOMPRESS_FAILED,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength, outputBytes: primaryError && primaryError.outputBytes },
    );
    wrapped.cause = primaryError;
    throw wrapped;
  }

  try {
    let raw;
    if (opts.fallbackDecompressor === 'stream') {
      const StreamCtor = resolveStreamConstructor(opts);
      if (StreamCtor === null) {
        throw new BrLoaderError(
          'fallbackDecompressor "stream" requested but no DecompressionStream constructor is available',
          BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
          { phase: 'decompress-fallback', encoding: 'brotli', inputBytes: bytes.byteLength },
        );
      }
      raw = await decompressViaStream(bytes, opts, StreamCtor);
    } else {
      raw = await callInjectedDecompressor(opts.fallbackDecompressor, bytes, opts);
    }
    return { bytes: checkOutput(raw, opts, 'brotli'), source: 'fallback' };
  } catch (fallbackError) {
    const wrapped = new BrLoaderError(
      `brotli decompression failed (primary: ${errorMessage(primaryError)}; fallback: ${errorMessage(fallbackError)})`,
      BR_ERROR_CODES.DECOMPRESS_FAILED,
      { phase: 'decompress', encoding: 'brotli', inputBytes: bytes.byteLength },
    );
    wrapped.cause = fallbackError;
    wrapped.primaryError = primaryError;
    throw wrapped;
  }
}

// 归一化入口（loader 内部实现，options 已 normalize）：
// resolveWasmBytes(input, options) → Promise<结果对象>
// 结果：{ bytes（新 Uint8Array 副本）, encoding: 'plain'|'brotli',
//         source: 'plain'|'injected'|'stream'|'fallback',
//         inputBytes, outputBytes, path: string|null }
async function resolveNormalized(input, opts) {
  const { bytes, pathHint } = await materializeInput(input, opts);
  const inputBytes = bytes.byteLength;
  if (inputBytes === 0) {
    throw inputError('input bytes must be non-empty', { inputBytes: 0 });
  }
  if (inputBytes > opts.maxInputBytes) {
    throw new BrLoaderError(
      `br-loader: input size ${inputBytes} exceeds maxInputBytes ${opts.maxInputBytes}`,
      BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
      { phase: 'size-check', inputBytes, limit: opts.maxInputBytes },
    );
  }

  const encoding = resolveEncoding(bytes, opts, pathHint);
  if (encoding === 'plain') {
    const checked = checkOutput(bytes, opts, 'plain');
    return {
      bytes: checked,
      encoding: 'plain',
      source: 'plain',
      inputBytes,
      outputBytes: checked.byteLength,
      path: pathHint,
    };
  }

  const { bytes: out, source } = await decompressWithFallback(bytes, opts);
  return {
    bytes: out,
    encoding: 'brotli',
    source,
    inputBytes,
    outputBytes: out.byteLength,
    path: pathHint,
  };
}

/**
 * 把任意受支持的输入（明文 wasm 字节 / brotli 压缩字节 / 路径字符串 /
 * Promise / `{ bytes }`）归一化为可直接 instantiate 的 wasm 字节副本。
 * @param {*} input ArrayBuffer | ArrayBufferView | Promise thereof |
 *   `{ bytes }` | `{ path }` | path string（需 readBytes/fetchBytes 钩子）
 * @param {object} [options] 见模块头注释；常用：encoding、decompressor、
 *   fallbackDecompressor、decompressStream、maxInputBytes、maxOutputBytes、
 *   expectedSize、expectWasm、readBytes、fetchBytes。
 * @returns {Promise<{bytes: Uint8Array, encoding: string, source: string,
 *   inputBytes: number, outputBytes: number, path: string|null}>}
 */
export async function resolveWasmBytes(input, options = {}) {
  const opts = normalizeOptions(options);
  return resolveNormalized(input, opts);
}

/**
 * 纯解压API：把 brotli 字节解压为新 Uint8Array 副本（不做魔数嗅探；
 * `expectWasm` 默认 false，传 true 时与 resolveWasmBytes 同口径复核）。
 * 尺寸上限与回退语义与 resolveWasmBytes 一致。
 */
export async function decompressBrotli(input, options = {}) {
  // expectWasm 缺省 false 只在调用方未显式传该键时生效：显式性由
  // normalizeOptions 的 expectWasmDefault 在校验期内判定一次，入口不再
  // 回读原 options（晚到抛错的 getter 会绕过收口，见 normalizeOptionsInner）。
  const opts = normalizeOptions(options, false);
  const { bytes } = await materializeInput(input, opts);
  if (bytes.byteLength === 0) {
    throw inputError('input bytes must be non-empty', { inputBytes: 0 });
  }
  if (bytes.byteLength > opts.maxInputBytes) {
    throw new BrLoaderError(
      `br-loader: input size ${bytes.byteLength} exceeds maxInputBytes ${opts.maxInputBytes}`,
      BR_ERROR_CODES.SIZE_LIMIT_EXCEEDED,
      { phase: 'size-check', inputBytes: bytes.byteLength, limit: opts.maxInputBytes },
    );
  }
  const { bytes: out } = await decompressWithFallback(bytes, opts);
  return out;
}

function normalizeInstantiateHost(opts) {
  if (opts.instantiate !== undefined) {
    if (typeof opts.instantiate === 'function') return opts.instantiate;
    const hostObj = opts.instantiate;
    return (bytes, imports) => hostObj.instantiate(bytes, imports);
  }
  let ctor;
  try {
    const hostGlobal = resolveHostGlobal();
    ctor = hostGlobal ? hostGlobal.WebAssembly : undefined;
  } catch {
    ctor = undefined;
  }
  if (ctor && typeof ctor.instantiate === 'function') return (bytes, imports) => ctor.instantiate(bytes, imports);
  throw new BrLoaderError(
    'no wasm instantiate host available: provide options.instantiate or a global WebAssembly',
    BR_ERROR_CODES.DECOMPRESSOR_UNAVAILABLE,
    { phase: 'instantiate' },
  );
}

function normalizeInstantiateResult(raw) {
  const bad = (why) => new BrLoaderError(
    `instantiate result is invalid (${why})`,
    BR_ERROR_CODES.INVALID_RESULT,
    { phase: 'instantiate' },
  );
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) {
    throw bad(`expected { instance } or an instance object, got ${describeValue(raw)}`);
  }
  let candidate = raw;
  let moduleObj = null;
  if (raw.module !== undefined) moduleObj = raw.module;
  if (raw.instance !== undefined && raw.instance !== null) candidate = raw.instance;
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
    throw bad('instance is not an object');
  }
  let exportsObj;
  try {
    exportsObj = candidate.exports;
  } catch (e) {
    throw bad(`reading instance.exports threw: ${errorMessage(e)}`);
  }
  if (!exportsObj || typeof exportsObj !== 'object' || Array.isArray(exportsObj)) {
    throw bad('instance.exports is missing or not an object');
  }
  return { instance: candidate, module: moduleObj, exports: exportsObj };
}

/**
 * 归一化并实例化：先 resolveWasmBytes（expectWasm 强制校验魔数），再委托
 * `options.instantiate`（函数或含 instantiate() 的宿主对象；缺省全局
 * WebAssembly）编译。实例化失败不回退掩盖，错误原样 fail-closed 抛出并
 * 在 `cause` 中保留宿主错误。
 */
export async function instantiateWasmBytes(input, options = {}) {
  // 缺省强制 true（入口缺省在 normalizeOptions 内判定一次），显式 false
  // 原样保留以便走下方 fail-closed 门。
  const opts = normalizeOptions(options);
  if (!opts.expectWasm) {
    throw optionError('instantiateWasmBytes requires expectWasm (wasm magic verification) to be enabled');
  }
  const resolved = await resolveNormalized(input, opts);
  const instantiateFn = normalizeInstantiateHost(opts);
  const imports = opts.imports === undefined ? {} : opts.imports;
  let raw;
  try {
    raw = await instantiateFn(resolved.bytes, imports);
  } catch (e) {
    const wrapped = new BrLoaderError(
      `wasm instantiate failed: ${errorMessage(e)}`,
      BR_ERROR_CODES.INVALID_RESULT,
      { phase: 'instantiate', encoding: resolved.encoding, inputBytes: resolved.inputBytes, outputBytes: resolved.outputBytes },
    );
    wrapped.cause = e;
    throw wrapped;
  }
  const norm = normalizeInstantiateResult(raw);
  return {
    bytes: resolved.bytes,
    encoding: resolved.encoding,
    source: resolved.source,
    inputBytes: resolved.inputBytes,
    outputBytes: resolved.outputBytes,
    path: resolved.path,
    instance: norm.instance,
    module: norm.module,
    exports: norm.exports,
  };
}

/**
 * 工厂：用一组默认选项绑定出 frozen loader 对象
 * `{ resolve, decompress, instantiate, defaults }`，单次调用可传覆盖项
 * （显式 undefined 视为不覆盖）。默认选项在创建期即校验形状（fail-fast），
 * 且行为自创建时的归一化快照 `base` 合并——调用方事后修改原选项对象不会
 * 泄漏进 loader 行为，`defaults` 与实际行为始终一致。
 */
export function createBrLoader(defaultOptions = {}) {
  const base = normalizeOptions(defaultOptions);
  // 方法面守卫（round-2 P2-1 残差）：合并读取期错误统一收口为编码
  // INVALID_OPTIONS 并以 rejected promise 交付（三个方法均为 async），
  // 绝不同步裸抛——调用方只靠 .code 即可分类。
  const mergeForLoader = (overrides) => {
    try {
      return { merged: mergeOptions(base, overrides) };
    } catch (e) {
      if (e instanceof BrLoaderError && e.code === BR_ERROR_CODES.INVALID_OPTIONS) return { error: e };
      return { error: optionError(`loader overrides could not be read: ${errorMessage(e)}`, e) };
    }
  };
  const resolve = async (input, overrides) => {
    const { merged, error } = mergeForLoader(overrides);
    if (error) throw error;
    return resolveNormalized(input, normalizeOptions(merged));
  };
  const decompress = async (input, overrides) => {
    const { merged, error } = mergeForLoader(overrides);
    if (error) throw error;
    return decompressBrotli(input, merged);
  };
  const instantiate = async (input, overrides) => {
    const { merged, error } = mergeForLoader(overrides);
    if (error) throw error;
    return instantiateWasmBytes(input, merged);
  };
  return Object.freeze({
    resolve,
    decompress,
    instantiate,
    defaults: Object.freeze({ ...base }),
  });
}
