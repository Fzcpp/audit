const GL_CONSTANTS = {
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  FRAMEBUFFER: 0x8d40,
  TRIANGLES: 0x0004,
  TRIANGLE_STRIP: 0x0005,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_INT: 0x1405,
  FLOAT: 0x1406,
  COLOR_BUFFER_BIT: 0x4000,
};

function bytesOf(source, srcOffset = 0, length) {
  if (typeof source === 'number') return new Uint8Array(source);
  if (source instanceof ArrayBuffer) {
    const len = length === undefined ? source.byteLength - srcOffset : length;
    return new Uint8Array(source, srcOffset, len);
  }
  if (ArrayBuffer.isView(source)) {
    const bpe = source.BYTES_PER_ELEMENT || 1;
    const byteOffset = source.byteOffset + srcOffset * bpe;
    const byteLength = length === undefined ? source.byteLength : length * bpe;
    return new Uint8Array(source.buffer, byteOffset, byteLength);
  }
  throw new TypeError('mock-gl bytesOf: unsupported source');
}

export function createRecordingGL() {
  const calls = [];
  const boundBuffers = new Map();
  const slotOf = (target) => (target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER ? 'element' : 'array');
  const currentBuffer = (target) => boundBuffers.get(slotOf(target)) || null;

  const makeFn = (method, body) => (...args) => {
    calls.push({ method, args: Array.from(args) });
    if (body) return body(...args);
    return undefined;
  };

  const gl = {
    ...GL_CONSTANTS,
    calls,
    resetCalls() {
      calls.length = 0;
    },
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    createBuffer: makeFn('createBuffer', () => ({ gpuBytes: new Uint8Array(0) })),
    deleteBuffer: makeFn('deleteBuffer'),
    createVertexArray: makeFn('createVertexArray', () => ({})),
    createProgram: makeFn('createProgram', () => ({})),
    createShader: makeFn('createShader', () => ({})),
    createTexture: makeFn('createTexture', () => ({})),
    createFramebuffer: makeFn('createFramebuffer', () => ({})),
    bindBuffer: makeFn('bindBuffer', (target, buf) => {
      boundBuffers.set(slotOf(target), buf);
    }),
    bindVertexArray: makeFn('bindVertexArray'),
    bufferData: makeFn('bufferData', (target, dataOrSize) => {
      const buf = currentBuffer(target);
      if (buf) buf.gpuBytes = new Uint8Array(bytesOf(dataOrSize));
    }),
    bufferSubData: makeFn('bufferSubData', (target, dstByteOffset, data, srcOffset = 0, length) => {
      if (!Number.isInteger(dstByteOffset) || dstByteOffset < 0) {
        throw new Error(`mock bufferSubData invalid dstByteOffset: ${dstByteOffset}`);
      }
      if (!Number.isInteger(srcOffset) || srcOffset < 0) {
        throw new Error(`mock bufferSubData invalid srcOffset: ${srcOffset}`);
      }
      if (length !== undefined && (!Number.isInteger(length) || length < 0)) {
        throw new Error(`mock bufferSubData invalid length: ${length}`);
      }
      const buf = currentBuffer(target);
      const src = bytesOf(data, srcOffset, length);
      if (buf) {
        if (dstByteOffset + src.byteLength > buf.gpuBytes.byteLength) {
          throw new Error(`mock bufferSubData out of bounds: ${dstByteOffset}+${src.byteLength} > ${buf.gpuBytes.byteLength}`);
        }
        buf.gpuBytes.set(src, dstByteOffset);
      }
    }),
    enableVertexAttribArray: makeFn('enableVertexAttribArray'),
    vertexAttribPointer: makeFn('vertexAttribPointer'),
    vertexAttribDivisor: makeFn('vertexAttribDivisor'),
    useProgram: makeFn('useProgram'),
    bindFramebuffer: makeFn('bindFramebuffer'),
    enable: makeFn('enable'),
    disable: makeFn('disable'),
    blendFunc: makeFn('blendFunc'),
    viewport: makeFn('viewport'),
    scissor: makeFn('scissor'),
    uniform1f: makeFn('uniform1f'),
    uniform2f: makeFn('uniform2f'),
    uniform4f: makeFn('uniform4f'),
    activeTexture: makeFn('activeTexture'),
    bindTexture: makeFn('bindTexture'),
    drawArrays: makeFn('drawArrays'),
    drawArraysInstanced: makeFn('drawArraysInstanced'),
    drawElements: makeFn('drawElements'),
    drawElementsInstanced: makeFn('drawElementsInstanced'),
  };
  return gl;
}

export default createRecordingGL;
