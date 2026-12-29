import fs from 'node:fs';
import path from 'node:path';

export const FLIPPY_KNIFE_HUD_STRESS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>air-perf flippy-knife-style 10Hz HUD self-test fixture</title>
<style>
  html, body { margin: 0; background: #101826; color: #e6edf7; font-family: sans-serif; overflow: hidden; }
  canvas { display: block; width: 390px; height: 844px; }
  #hud { position: fixed; left: 8px; top: 8px; font-size: 16px; pointer-events: none; }
  #status { position: fixed; left: 8px; top: 40px; font-size: 14px; }
</style>
</head>
<body>
<canvas id="glcanvas" width="390" height="844"></canvas>
<div id="hud">score 0</div>
<div id="status">booting</div>
<script>
(function () {
  var bootStart = performance.now();
  var canvas = document.getElementById('glcanvas');
  var hud = document.getElementById('hud');
  var status = document.getElementById('status');
  var gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
  window.__audit = {
    ready: false,
    frameCount: 0,
    layoutCount: 0,
    drawCalls: 0,
    timing: { bootPrewarmMs: null, mountMs: null, firstFrameMs: null },
    lastFrame: {
      frameMs: null, layoutMs: null, layoutRan: null, planMs: null,
      buildMs: null, glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null,
    },
    renderedRuns: [],
    hudUpdates: 0,
    hudText: '',
    nonBlankSample: { alphaPixelRatio: 0 }
  };
  if (!gl) {
    window.__audit.error = 'webgl2-unavailable';
    status.textContent = 'WebGL2 unavailable';
    return;
  }

  var vsSrc = '#version 300 es\\n' +
    'in vec2 aPos;' +
    'uniform float uAngle;' +
    'uniform float uScale;' +
    'void main(){' +
    '  float c = cos(uAngle), s = sin(uAngle);' +
    '  vec2 p = vec2(aPos.x*c - aPos.y*s, aPos.x*s + aPos.y*c) * uScale;' +
    '  gl_Position = vec4(p, 0.0, 1.0);' +
    '}';
  var fsSrc = '#version 300 es\\n' +
    'precision mediump float;' +
    'uniform vec4 uColor;' +
    'out vec4 outColor;' +
    'void main(){ outColor = uColor; }';

  function compile(type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('shader compile failed: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  var mountStart = performance.now();
  var vs = compile(gl.VERTEX_SHADER, vsSrc);
  var fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  var prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('program link failed: ' + gl.getProgramInfoLog(prog));
  }
  gl.useProgram(prog);

  var verts = new Float32Array([
    -0.7, -0.7, 0.7, -0.7, -0.7, 0.7,
    -0.7, 0.7, 0.7, -0.7, 0.7, 0.7
  ]);
  var vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  var vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  var locPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);
  var locAngle = gl.getUniformLocation(prog, 'uAngle');
  var locScale = gl.getUniformLocation(prog, 'uScale');
  var locColor = gl.getUniformLocation(prog, 'uColor');

  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0.06, 0.09, 0.15, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.uniform1f(locAngle, 0);
  gl.uniform1f(locScale, 1.0);
  gl.uniform4f(locColor, 0.98, 0.42, 0.21, 1.0);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.finish();
  var afterBootPrewarm = performance.now();
  window.__audit.timing.bootPrewarmMs = afterBootPrewarm - bootStart;

  var firstFrameRecorded = false;
  var mountDoneAt = afterBootPrewarm;
  window.__audit.timing.mountMs = afterBootPrewarm - mountStart;

  // Deterministic 10Hz HUD stress: exactly one HUD text write per 100ms of
  // simulated time (bucket = floor(now/100)), independent of rAF rate. The
  // score value is a pure function of the bucket so a run is reproducible
  // offline with a fake clock. No random source anywhere.
  var lastBucket = -1;
  function hudTick(now) {
    var bucket = Math.floor(now / 100);
    if (bucket === lastBucket) return;
    lastBucket = bucket;
    var text = 'score ' + bucket;
    if (hud) hud.textContent = text;
    window.__audit.hudUpdates += 1;
    window.__audit.hudText = text;
  }

  function frame(now) {
    var t0 = performance.now();
    var hudBefore = performance.now();
    hudTick(now);
    var hudMs = performance.now() - hudBefore;
    var layoutStart = performance.now();
    window.__audit.layoutCount += 1;
    var layoutMs = performance.now() - layoutStart;
    var buildStart = performance.now();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.06, 0.09, 0.15, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(locAngle, now * 0.002);
    gl.uniform1f(locScale, 0.9 + 0.1 * Math.sin(now * 0.001));
    gl.uniform4f(locColor, 0.98, 0.42, 0.21, 1.0);
    var buildMs = performance.now() - buildStart;
    var drawStart = performance.now();
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    var drawMs = performance.now() - drawStart;
    var cpuMs = performance.now() - t0;
    window.__audit.lastFrame = {
      frameMs: cpuMs, layoutMs: layoutMs, layoutRan: true, planMs: null,
      buildMs: buildMs, glUploadMs: null, uploadMs: null, drawMs: drawMs, backdropMs: null,
    };
    window.__audit.drawCalls = window.__audit.frameCount + 1;
    window.__audit.renderedRuns.push({ frame: window.__audit.frameCount, ms: cpuMs, hudMs: hudMs });
    if (window.__audit.renderedRuns.length > 120) window.__audit.renderedRuns.shift();

    if (!firstFrameRecorded) {
      var px = new Uint8Array(4);
      gl.readPixels(195, 422, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      window.__audit.nonBlankSample.alphaPixelRatio = px[3] / 255;
      window.__audit.timing.firstFrameMs = performance.now() - mountDoneAt;
      window.__audit.ready = true;
      firstFrameRecorded = true;
      status.textContent = 'ready frameCount=' + window.__audit.frameCount;
    }
    window.__audit.frameCount += 1;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>
`;

export function writeHudStressFixture(dir) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const htmlPath = path.join(root, 'index.html');
  fs.writeFileSync(htmlPath, FLIPPY_KNIFE_HUD_STRESS_HTML, 'utf8');
  return { dir: root, htmlPath, urlPath: '/index.html' };
}

export const SELF_TEST_FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>air-perf hardware WebGL2 self-test fixture</title>
<style>
  html, body { margin: 0; background: #101826; color: #e6edf7; font-family: sans-serif; overflow: hidden; }
  canvas { display: block; width: 640px; height: 480px; }
  #change-color { position: fixed; left: 680px; top: 40px; padding: 12px 20px; font-size: 16px; cursor: pointer; }
  #status { position: fixed; left: 680px; top: 100px; font-size: 14px; }
</style>
</head>
<body>
<canvas id="glcanvas" width="640" height="480"></canvas>
<button id="change-color" type="button">换色</button>
<div id="status">booting</div>
<script>
(function () {
  var bootStart = performance.now();
  var canvas = document.getElementById('glcanvas');
  var btn = document.getElementById('change-color');
  var status = document.getElementById('status');
  var gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
  window.__audit = {
    ready: false,
    frameCount: 0,
    layoutCount: 0,
    drawCalls: 0,
    timing: { bootPrewarmMs: null, mountMs: null, firstFrameMs: null },
    lastFrame: { frameMs: null },
    renderedRuns: [],
    nonBlankSample: { alphaPixelRatio: 0 }
  };
  if (!gl) {
    window.__audit.error = 'webgl2-unavailable';
    status.textContent = 'WebGL2 unavailable';
    return;
  }

  var vsSrc = '#version 300 es\\n' +
    'in vec2 aPos;' +
    'uniform float uAngle;' +
    'uniform float uScale;' +
    'void main(){' +
    '  float c = cos(uAngle), s = sin(uAngle);' +
    '  vec2 p = vec2(aPos.x*c - aPos.y*s, aPos.x*s + aPos.y*c) * uScale;' +
    '  gl_Position = vec4(p, 0.0, 1.0);' +
    '}';
  var fsSrc = '#version 300 es\\n' +
    'precision mediump float;' +
    'uniform vec4 uColor;' +
    'out vec4 outColor;' +
    'void main(){ outColor = uColor; }';

  function compile(type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('shader compile failed: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  var mountStart = performance.now();
  var vs = compile(gl.VERTEX_SHADER, vsSrc);
  var fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  var prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('program link failed: ' + gl.getProgramInfoLog(prog));
  }
  gl.useProgram(prog);

  var verts = new Float32Array([
    -0.7, -0.7, 0.7, -0.7, -0.7, 0.7,
    -0.7, 0.7, 0.7, -0.7, 0.7, 0.7
  ]);
  var vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  var vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  var locPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);
  var locAngle = gl.getUniformLocation(prog, 'uAngle');
  var locScale = gl.getUniformLocation(prog, 'uScale');
  var locColor = gl.getUniformLocation(prog, 'uColor');

  var colors = [
    [0.98, 0.42, 0.21, 1.0],
    [0.22, 0.78, 0.92, 1.0],
    [0.45, 0.95, 0.38, 1.0],
    [0.88, 0.34, 0.86, 1.0]
  ];
  var colorIdx = 0;

  // Warm up programs/buffers/FBO path before measuring mount.
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0.06, 0.09, 0.15, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  var c = colors[colorIdx];
  gl.uniform1f(locAngle, 0);
  gl.uniform1f(locScale, 1.0);
  gl.uniform4f(locColor, c[0], c[1], c[2], c[3]);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.finish();
  var afterBootPrewarm = performance.now();
  window.__audit.timing.bootPrewarmMs = afterBootPrewarm - bootStart;

  btn.addEventListener('click', function () {
    colorIdx = (colorIdx + 1) % colors.length;
    window.__audit.drawCalls += 1;
  });

  var firstFrameRecorded = false;
  var mountDoneAt = afterBootPrewarm;
  window.__audit.timing.mountMs = afterBootPrewarm - mountStart;

  function frame(now) {
    var t0 = performance.now();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.06, 0.09, 0.15, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    var col = colors[colorIdx];
    gl.uniform1f(locAngle, now * 0.002);
    gl.uniform1f(locScale, 0.9 + 0.1 * Math.sin(now * 0.001));
    gl.uniform4f(locColor, col[0], col[1], col[2], col[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    var cpuMs = performance.now() - t0;
    window.__audit.lastFrame = { frameMs: cpuMs };
    window.__audit.drawCalls = window.__audit.frameCount + 1;
    window.__audit.renderedRuns.push({ frame: window.__audit.frameCount, ms: cpuMs });
    if (window.__audit.renderedRuns.length > 120) window.__audit.renderedRuns.shift();

    if (!firstFrameRecorded) {
      var px = new Uint8Array(4);
      gl.readPixels(320, 240, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      window.__audit.nonBlankSample.alphaPixelRatio = px[3] / 255;
      window.__audit.timing.firstFrameMs = performance.now() - mountDoneAt;
      window.__audit.ready = true;
      firstFrameRecorded = true;
      status.textContent = 'ready frameCount=' + window.__audit.frameCount;
    }
    window.__audit.frameCount += 1;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>
`;

export function writeSelfTestFixture(dir) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const htmlPath = path.join(root, 'index.html');
  fs.writeFileSync(htmlPath, SELF_TEST_FIXTURE_HTML, 'utf8');
  return { dir: root, htmlPath, urlPath: '/index.html' };
}
