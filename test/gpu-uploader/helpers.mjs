// Recording mock WebGL2 context with CPU-side buffer backing stores.

export const GL_CONSTANTS = Object.freeze({
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88E4,
  DYNAMIC_DRAW: 0x88E8,
  FRAMEBUFFER: 0x8D40,
  DRAW_FRAMEBUFFER: 0x8CA9,
  READ_FRAMEBUFFER: 0x8CA8,
  TEXTURE0: 0x84C0,
  TEXTURE_2D: 0x0DE1,
  TEXTURE_2D_ARRAY: 0x8C1A,
  BLEND: 0x0BE2,
  STENCIL_TEST: 0x0B90,
  DEPTH_TEST: 0x0B71,
  SCISSOR_TEST: 0x0C11,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  FUNC_ADD: 0x8006,
  EQUAL: 0x0202,
  ALWAYS: 0x0207,
  KEEP: 0x1E00,
  INCR: 0x1E02,
  REPLACE: 0x1E01,
  TRIANGLES: 0x0004,
  TRIANGLE_STRIP: 0x0005,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_INT: 0x1405,
  FLOAT: 0x1406,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  COLOR_BUFFER_BIT: 0x4000,
  STENCIL_BUFFER_BIT: 0x0400,
  DEPTH_BUFFER_BIT: 0x0100,
});

export function bytesOf(source, srcOffset = 0, length) {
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
  throw new TypeError('bytesOf: unsupported source');
}

export function createMockGL() {
  const calls = [];
  const boundBuffers = new Map();
  const boundFramebuffers = { draw: null, read: null };

  function record(method, args) {
    calls.push({ method, args: Array.from(args) });
  }

  function bindSlot(target) {
    if (target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER) return 'element';
    if (target === GL_CONSTANTS.ARRAY_BUFFER) return 'array';
    return `target:${target}`;
  }

  function currentBuffer(target) {
    return boundBuffers.get(bindSlot(target)) || null;
  }

  function makeFn(method, body) {
    return function (...args) {
      record(method, args);
      if (body) return body(...args);
      return undefined;
    };
  }

  let nextBufferId = 1;
  let boundVertexArray = null;
  const vertexArrays = new Map();

  function vaoRecord(vao) {
    const key = vao === null ? '__default__' : vao;
    let rec = vertexArrays.get(key);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      vertexArrays.set(key, rec);
    }
    return rec;
  }

  const gl = {
    ...GL_CONSTANTS,
    VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889F,
    calls,
    boundBuffers,
    boundFramebuffers,
    resetCalls() {
      calls.length = 0;
    },
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    get boundVertexArray() {
      return boundVertexArray;
    },
    getBufferSubData: makeFn('getBufferSubData', (target, srcByteOffset, dstBuffer, dstOffset = 0, length) => {
      const buf = currentBuffer(target);
      if (!buf || !dstBuffer) return;
      const dst = bytesOf(dstBuffer, dstOffset, length);
      dst.set(buf.gpuBytes.subarray(srcByteOffset, srcByteOffset + dst.byteLength));
    }),
    vertexAttribPointer: makeFn('vertexAttribPointer', (index, size, type, normalized, stride, offset) => {
      vaoRecord(boundVertexArray).attribs.set(index, {
        size, type, normalized, stride, offset, buffer: currentBuffer(GL_CONSTANTS.ARRAY_BUFFER),
      });
    }),
    enableVertexAttribArray: makeFn('enableVertexAttribArray', (index) => {
      vaoRecord(boundVertexArray).enabled ??= new Map();
      vaoRecord(boundVertexArray).enabled.set(index, true);
    }),
    disableVertexAttribArray: makeFn('disableVertexAttribArray', (index) => {
      vaoRecord(boundVertexArray).enabled ??= new Map();
      vaoRecord(boundVertexArray).enabled.set(index, false);
    }),
    getVertexAttrib: makeFn('getVertexAttrib', (index, pname) => {
      const attrib = vaoRecord(boundVertexArray).attribs.get(index);
      if (pname === 0x889F) return attrib ? attrib.buffer : null;
      return attrib || null;
    }),
    createBuffer: makeFn('createBuffer', () => ({ id: `buf-${nextBufferId++}`, gpuBytes: new Uint8Array(0) })),
    deleteBuffer: makeFn('deleteBuffer', (buf) => {
      if (buf) buf.deleted = true;
    }),
    createTexture: makeFn('createTexture', () => ({ id: `tex-${calls.length}` })),
    createFramebuffer: makeFn('createFramebuffer', () => ({ id: `fbo-${calls.length}` })),
    createProgram: makeFn('createProgram', () => ({ id: `prog-${calls.length}` })),

    bindBuffer: makeFn('bindBuffer', (target, buf) => {
      boundBuffers.set(bindSlot(target), buf);
      if (target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER) {
        vaoRecord(boundVertexArray).elementBuffer = buf;
      }
    }),
    bufferData: makeFn('bufferData', (target, dataOrSize) => {
      const buf = currentBuffer(target);
      const src = bytesOf(dataOrSize);
      if (buf) buf.gpuBytes = new Uint8Array(src);
    }),
    bufferSubData: makeFn('bufferSubData', (target, dstByteOffset, data, srcOffset, length) => {
      const buf = currentBuffer(target);
      const src = bytesOf(data, srcOffset, length);
      if (buf) {
        if (dstByteOffset + src.byteLength > buf.gpuBytes.byteLength) {
          throw new Error(`mock bufferSubData out of bounds: ${dstByteOffset}+${src.byteLength} > ${buf.gpuBytes.byteLength}`);
        }
        buf.gpuBytes.set(src, dstByteOffset);
      }
    }),

    useProgram: makeFn('useProgram'),
    bindFramebuffer: makeFn('bindFramebuffer', (target, fb) => {
      if (target === GL_CONSTANTS.FRAMEBUFFER) {
        boundFramebuffers.draw = fb;
        boundFramebuffers.read = fb;
      } else if (target === GL_CONSTANTS.DRAW_FRAMEBUFFER) {
        boundFramebuffers.draw = fb;
      } else if (target === GL_CONSTANTS.READ_FRAMEBUFFER) {
        boundFramebuffers.read = fb;
      }
    }),
    enable: makeFn('enable'),
    disable: makeFn('disable'),
    blendFunc: makeFn('blendFunc'),
    blendEquation: makeFn('blendEquation'),
    stencilFunc: makeFn('stencilFunc'),
    stencilOp: makeFn('stencilOp'),
    stencilMask: makeFn('stencilMask'),
    colorMask: makeFn('colorMask'),
    viewport: makeFn('viewport'),
    scissor: makeFn('scissor'),
    activeTexture: makeFn('activeTexture'),
    bindTexture: makeFn('bindTexture'),
    bindVertexArray: makeFn('bindVertexArray', (vao) => {
      boundVertexArray = vao;
      boundBuffers.set('element', vaoRecord(vao).elementBuffer);
    }),

    drawArrays: makeFn('drawArrays'),
    drawArraysInstanced: makeFn('drawArraysInstanced'),
    drawElements: makeFn('drawElements'),
    drawElementsInstanced: makeFn('drawElementsInstanced'),
    texSubImage2D: makeFn('texSubImage2D'),
    texImage2D: makeFn('texImage2D'),
    clear: makeFn('clear'),
    uniform1f: makeFn('uniform1f'),
    uniform4f: makeFn('uniform4f'),
  };

  return gl;
}
