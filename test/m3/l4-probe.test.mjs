import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import {
  L4_PROBE_LOG_PREFIX,
  L4_PROBE_SECTIONS,
  runL4Probe,
  summarizeForLog,
} from '../../tools/m3/l4-probe.mjs';

function makeWx(extra = {}) {
  return createWxEnv({
    systemInfo: { windowWidth: 390, windowHeight: 844 },
    files: { 'fonts/ui.ttf': Uint8Array.from([0, 1, 2]) },
    ...extra,
  }).wx;
}

test('探针在 wx-env shim 下输出结构合法：7 节齐全且 system/capsule/gl/text 落地', () => {
  const wx = makeWx();
  const res = runL4Probe(wx, { log: null });
  assert.equal(res.schemaVersion, 'audit-wx-l4-probe/1');
  assert.deepEqual(Object.keys(res.sections).sort(), [...L4_PROBE_SECTIONS].sort());
  assert.equal(res.lines.length, L4_PROBE_SECTIONS.length);
  for (const line of res.lines) {
    assert.ok(line.startsWith(`${L4_PROBE_LOG_PREFIX} probe=`), line);
    assert.match(line, / status=(ok|unavailable|error) /);
  }
  assert.equal(res.sections.system.status, 'ok');
  assert.equal(res.sections.system.data.windowWidth, 390);
  assert.equal(res.sections.system.data.pixelRatio, 2);
  assert.equal(res.sections.capsule.status, 'ok');
  assert.equal(res.sections.capsule.data.right, res.sections.capsule.data.left + res.sections.capsule.data.width);
  assert.equal(res.sections.text.status, 'ok');
  assert.equal(res.sections.text.data.samples.length, 3);
  assert.equal(res.sections.text.data.font, '40px sans-serif');
  assert.equal(res.sections.text.data.samples[0].width, 2 * 40 * 0.6);
  assert.equal(res.sections.text.data.lineHeight, 48);
  assert.equal(res.sections.gl.status, 'ok');
  assert.equal(res.sections.gl.data.webgl2.ok, true);
  assert.equal(res.sections.gl.data.webgl1.ok, true);
  // shim 的 getContext('webgl') 与 'webgl2' 共用同一 shim 上下文工厂：
  // webgl1 行的 version 字符串应与 webgl2 同族（shim 占位），只断言非空。
  assert.ok(res.sections.gl.data.webgl1.version);
  assert.equal(res.sections.jsvm.status, 'ok');
  assert.equal(res.sections.image.status, 'ok');
  // texture 节在 shim 下：shim GL 占位上下文无 createTexture →
  // 探针如实记 unavailable 而非冒称 ok（fail-closed 的证据行）。
  assert.equal(res.sections.texture.status, 'unavailable');
  assert.equal(res.sections.texture.data.readback, undefined);
});

function makeFboGlStub() {
  // 符合 WebGL 语义的 stub：texImage2D/texSubImage2D 写「纹理」像素数组；
  // readPixels 只读当前绑定 framebuffer——绑有该纹理的 FBO 时读纹理像素，
  // 未绑 FBO 时读默认 backbuffer（全零）。删除纹理清 FBO 附件。
  const pixels = new Uint8Array(64 * 64 * 4);
  const backbuffer = new Uint8Array(64 * 64 * 4);
  const texObj = {};
  const fbObj = {};
  let boundTex = null;
  let boundFb = null;
  // FBO 附件记录：校验探针挂的是当前绑定纹理且目标为 COLOR_ATTACHMENT0。
  let attachedTex = null;
  const gl = {
    TEXTURE_2D: 0x0de1, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, VERSION: 0x1f02,
    FRAMEBUFFER: 0x8d40, COLOR_ATTACHMENT0: 0x8ce0, FRAMEBUFFER_COMPLETE: 0x8cd5,
    createTexture: () => texObj,
    bindTexture: (target, t) => { boundTex = t; },
    deleteTexture: () => { boundTex = null; },
    texImage2D: (target, level, internal, w, h, border, format, type, data) => { pixels.set(data); },
    texSubImage2D: (target, level, x, y, w, h, format, type, data) => {
      for (let row = 0; row < h; row += 1) {
        const srcOff = row * w * 4;
        const dstOff = ((y + row) * 64 + x) * 4;
        pixels.set(data.subarray(srcOff, srcOff + w * 4), dstOff);
      }
    },
    createFramebuffer: () => fbObj,
    bindFramebuffer: (target, fb) => { boundFb = fb; },
    framebufferTexture2D: (target, attachment, texTarget, tex, level) => {
      if (boundFb === fbObj && attachment === 0x8ce0 && tex === boundTex && tex === texObj) attachedTex = tex;
    },
    checkFramebufferStatus: () => 0x8cd5,
    deleteFramebuffer: () => { boundFb = null; },
    readPixels: (x, y, w, h, format, type, out) => {
      const src = boundFb && attachedTex === texObj ? pixels : backbuffer;
      const off = (y * 64 + x) * 4;
      out.set(src.subarray(off, off + 4));
    },
    getParameter: () => 'WebGL 2.0 (stub)',
    getError: () => 0,
  };
  return { gl, texObj };
}

test('探针纹理条带在完整 FBO GL stub 下：绑 FBO 回读正确记 ok，未绑 FBO 回读全零记 error（负控）', () => {
  const makeWxWithGl = (gl) => ({
    createOffscreenCanvas: () => ({ getContext: (type) => (type === 'webgl2' || type === 'webgl' ? gl : null) }),
  });

  // 正路径：探针绑 FBO 回读纹理像素，两标志像素同时正确 → ok（readbackMode='fbo'）。
  const { gl } = makeFboGlStub();
  const res = runL4Probe(makeWxWithGl(gl), { log: null, sections: ['texture'] });
  assert.equal(res.sections.texture.status, 'ok');
  assert.equal(res.sections.texture.data.readbackMode, 'fbo');
  assert.equal(res.sections.texture.data.fboComplete, true);
  assert.equal(res.sections.texture.data.readback.topLeftIsRed, true);
  assert.equal(res.sections.texture.data.readback.offsetIsBlue, true);

  // 负控 1：宿主缺 FBO API → 降级路径记 readbackMode='no-fbo-degraded'：
  // getError 非 0 时无法取证 → error（且给 reason 披露）。
  const { gl: glNoFbo } = makeFboGlStub();
  delete glNoFbo.createFramebuffer;
  delete glNoFbo.bindFramebuffer;
  glNoFbo.getError = () => 0x0501;
  const resNoFbo = runL4Probe(makeWxWithGl(glNoFbo), { log: null, sections: ['texture'] });
  assert.equal(resNoFbo.sections.texture.status, 'error');
  assert.equal(resNoFbo.sections.texture.data.readbackMode, 'no-fbo-degraded');
  assert.equal(resNoFbo.sections.texture.data.reason, 'fbo readback unavailable and gl.getError() !== 0');

  // 负控 2：FBO 存在但 texSubImage2D 是 no-op → 偏移处仍保留绿色标志，
  // offsetIsBlue=false → error（局部更新未生效的取证）。
  const { gl: glBroken } = makeFboGlStub();
  glBroken.texSubImage2D = () => { /* 故意不写：偏移处保持绿色标志 */ };
  const resBroken = runL4Probe(makeWxWithGl(glBroken), { log: null, sections: ['texture'] });
  assert.equal(resBroken.sections.texture.status, 'error');
  assert.equal(resBroken.sections.texture.data.readback.offsetIsBlue, false);
});

test('探针纹理节 R3：仅宿主缺 FBO API 且无抛错时走降级 ok（readbackMode/reason 披露）', () => {
  const makeWxWithGl = (gl) => ({
    createOffscreenCanvas: () => ({ getContext: (type) => (type === 'webgl2' || type === 'webgl' ? gl : null) }),
  });
  // 无 FBO API + getError=0 + 调用全成功 → ok，readbackMode/reason 显式披露降级。
  const { gl: glNoFboOk } = makeFboGlStub();
  delete glNoFboOk.createFramebuffer;
  delete glNoFboOk.bindFramebuffer;
  const resOk = runL4Probe(makeWxWithGl(glNoFboOk), { log: null, sections: ['texture'] });
  assert.equal(resOk.sections.texture.status, 'ok');
  assert.equal(resOk.sections.texture.data.readbackMode, 'no-fbo-degraded');
  assert.equal(resOk.sections.texture.data.reason, 'fbo apis unavailable on host');
  assert.equal(resOk.sections.texture.data.readbackError, null);
  assert.equal(resOk.sections.texture.data.readback, null);
  assert.equal(resOk.sections.texture.data.glError, 0);

  // FBO API 齐全但 readPixels 抛错、getError=0 → 记 error（不得冒称降级 ok），
  // readbackMode='fbo-failed' 且保留 readbackError。
  const { gl: glThrow } = makeFboGlStub();
  glThrow.readPixels = () => { throw new Error('readPixels boom'); };
  const resThrow = runL4Probe(makeWxWithGl(glThrow), { log: null, sections: ['texture'] });
  assert.equal(resThrow.sections.texture.status, 'error');
  assert.equal(resThrow.sections.texture.data.readbackMode, 'fbo-failed');
  assert.match(resThrow.sections.texture.data.readbackError, /readPixels boom/);

  // FBO API 齐全但 createFramebuffer 抛错、getError=0 → error。
  const { gl: glFboThrow } = makeFboGlStub();
  glFboThrow.createFramebuffer = () => { throw new Error('fbo boom'); };
  const resFboThrow = runL4Probe(makeWxWithGl(glFboThrow), { log: null, sections: ['texture'] });
  assert.equal(resFboThrow.sections.texture.status, 'error');
  assert.equal(resFboThrow.sections.texture.data.readbackMode, 'fbo-failed');
  assert.match(resFboThrow.sections.texture.data.readbackError, /fbo boom/);

  // FBO 不完整（checkFramebufferStatus !== FRAMEBUFFER_COMPLETE）→ error。
  const { gl: glIncomplete } = makeFboGlStub();
  glIncomplete.checkFramebufferStatus = () => 0x8cd6;
  const resInc = runL4Probe(makeWxWithGl(glIncomplete), { log: null, sections: ['texture'] });
  assert.equal(resInc.sections.texture.status, 'error');
  assert.equal(resInc.sections.texture.data.readbackMode, 'fbo');
  assert.equal(resInc.sections.texture.data.fboComplete, false);
});

test('探针纹理节：缺 texSubImage2D 或 readPixels 记 unavailable（不冒称 error）', () => {
  const baseGl = {
    TEXTURE_2D: 0x0de1, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8d40, COLOR_ATTACHMENT0: 0x8ce0, FRAMEBUFFER_COMPLETE: 0x8cd5,
    createTexture: () => ({}),
    bindTexture: () => undefined,
    texImage2D: () => undefined,
    texSubImage2D: () => undefined,
    readPixels: () => undefined,
    getError: () => 0,
  };
  const mkWx = (gl) => ({
    createOffscreenCanvas: () => ({ getContext: () => gl }),
  });
  assert.equal(runL4Probe(mkWx({ ...baseGl, texSubImage2D: undefined }), { log: null, sections: ['texture'] }).sections.texture.status, 'unavailable');
  const noRead = { ...baseGl };
  delete noRead.readPixels;
  assert.equal(runL4Probe(mkWx(noRead), { log: null, sections: ['texture'] }).sections.texture.status, 'unavailable');
});

test('探针 gl 节：双路 getContext 抛错记 error，仅返回 null 记 unavailable', () => {
  const throwingWx = {
    createOffscreenCanvas: () => ({ getContext: () => { throw new Error('gl boom'); } }),
  };
  const threw = runL4Probe(throwingWx, { log: null, sections: ['gl'] });
  assert.equal(threw.sections.gl.status, 'error');
  assert.equal(threw.sections.gl.data.webgl2.threw, true);
  assert.equal(threw.sections.gl.data.webgl1.threw, true);

  const nullWx = {
    createOffscreenCanvas: () => ({ getContext: () => null }),
  };
  const nulled = runL4Probe(nullWx, { log: null, sections: ['gl'] });
  assert.equal(nulled.sections.gl.status, 'unavailable');
  assert.equal(nulled.sections.gl.data.webgl2.threw, false);
});

test('缺能力 fail-closed：空 wx / 无 canvas / 无 getSystemInfoSync 只记 unavailable 不抛错', () => {
  const empty = runL4Probe({}, { log: null });
  for (const name of L4_PROBE_SECTIONS) {
    if (name === 'jsvm') continue; // jsvm 探针读宿主全局，不依赖 wx 对象
    assert.equal(empty.sections[name].status, 'unavailable', name);
  }
  assert.equal(empty.sections.jsvm.status, 'ok');

  const noWx = runL4Probe(null, { log: null });
  assert.equal(noWx.sections.system.status, 'unavailable');
  assert.equal(noWx.lines.length, L4_PROBE_SECTIONS.length);

  const partial = runL4Probe({
    getSystemInfoSync: () => { throw new Error('boom'); },
    createImage: () => { throw new Error('no image'); },
  }, { log: null });
  assert.equal(partial.sections.system.status, 'error');
  assert.equal(partial.sections.image.status, 'error');
  assert.match(partial.lines.find((l) => l.includes('probe=system')), /boom/);
});

test('探针 sections 子集与未知节：只跑请求节，未知节记 unavailable', () => {
  const wx = makeWx();
  const res = runL4Probe(wx, { log: null, sections: ['system', 'bogus'] });
  assert.deepEqual(Object.keys(res.sections).sort(), ['bogus', 'system']);
  assert.equal(res.sections.system.status, 'ok');
  assert.equal(res.sections.bogus.status, 'unavailable');
  assert.equal(res.lines.length, 2);
});

test('探针日志回调收到与 lines 一致的结构化行；回调抛错不中断探针', () => {
  const seen = [];
  const wx = makeWx();
  const res = runL4Probe(wx, { log: (line) => { seen.push(line); } });
  assert.deepEqual(seen, res.lines);
  const res2 = runL4Probe(wx, { log: () => { throw new Error('logger down'); } });
  assert.equal(res2.lines.length, L4_PROBE_SECTIONS.length);
});

test('summarizeForLog 收敛不可序列化值：函数/undefined/循环深度', () => {
  assert.equal(summarizeForLog(undefined), null);
  assert.equal(summarizeForLog(() => 1), '() => 1');
  assert.equal(summarizeForLog('x'.repeat(200)).length, 123);
  const nested = { a: { b: { c: { d: 1 } } } };
  const out = summarizeForLog(nested);
  assert.equal(out.a.b.c, '[depth-limit-object]');
  assert.deepEqual(summarizeForLog([1, 'a', null]), [1, 'a', null]);
});
