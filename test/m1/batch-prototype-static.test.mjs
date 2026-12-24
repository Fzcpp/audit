import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROTOTYPE_DIR = path.join(AUDIT_DIR, 'prototypes', 'batch');
const TOOLS_M1_DIR = path.join(AUDIT_DIR, 'tools', 'm1');
const REPORTS_M1_DIR = path.join(AUDIT_DIR, 'reports', 'm1');
const REPORT_JSON = path.join(REPORTS_M1_DIR, 'batch-prototype.json');
const REPORT_MD = path.join(REPORTS_M1_DIR, 'BATCH-PROTOTYPE-REPORT.md');
const REPORT_PNG_DIR = path.join(REPORTS_M1_DIR, 'batch-prototype');

const PROTOTYPE_FILES = [
  'index.html',
  'app.mjs',
  'fixture.html',
  'fixture.css',
  'instance-layout.mjs',
  'clip-intern.mjs',
  'param-table.mjs',
  'shader-source.mjs',
  'scene-spec.mjs',
  'instance-pool.mjs',
];

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function pngDimensions(file) {
  const buffer = fs.readFileSync(file);
  assert.ok(buffer.length >= 24, `${file} too small to be a PNG`);
  assert.equal(buffer.toString('ascii', 1, 4), 'PNG', `${file} is not a PNG`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test('M21 prototype, fixture, runner and report files exist (source + report artifacts)', () => {
  for (const name of PROTOTYPE_FILES) {
    const file = path.join(PROTOTYPE_DIR, name);
    assert.ok(fs.existsSync(file), `missing prototypes/batch/${name}`);
    assert.ok(fs.statSync(file).size > 100, `prototypes/batch/${name} unexpectedly small`);
  }
  const runner = path.join(TOOLS_M1_DIR, 'run-batch-prototype.mjs');
  assert.ok(fs.existsSync(runner), 'missing tools/m1/run-batch-prototype.mjs');
  const runnerSource = readText(runner);
  assert.ok(runnerSource.includes('resolveTyporaRoot'), 'runner must resolve typora node_modules via m0 paths');
  assert.ok(runnerSource.includes('createRequire'), 'runner must resolve playwright/pngjs/pixelmatch with createRequire');
  assert.ok(runnerSource.includes("requireFromTypora('playwright')"));
  assert.ok(runnerSource.includes("requireFromTypora('pngjs')"));
  assert.ok(runnerSource.includes("requireFromTypora('pixelmatch')"));
  assert.ok(runnerSource.includes("'node:http'"), 'runner must use node:http static server');
  assert.ok(runnerSource.includes('127.0.0.1'), 'runner must bind static server to loopback');
  assert.ok(runnerSource.includes('chrome.lock'), 'runner must wait on .team/chrome.lock');
  assert.ok(runnerSource.includes('slot-audit-batchproto-'), 'runner must create its own slot lock');
  assert.ok(runnerSource.includes("fs.openSync(lockPath, 'wx')"), 'slot lock creation must be exclusive');
  assert.ok(runnerSource.includes('fs.renameSync'), 'slot lock release must use renameSync (never unlink)');
  assert.equal(runnerSource.includes('fs.unlinkSync'), false, 'runner must never unlink lock files');
  assert.ok(runnerSource.includes('browser.close()') || runnerSource.includes('await browser.close()'));
  assert.ok(runnerSource.includes('deviceScaleFactor: dpr'), 'runner must create DPR contexts via deviceScaleFactor');
  assert.ok(runnerSource.includes("waitForFunction(() => document.documentElement.dataset.state === 'base')"));
  assert.ok(runnerSource.includes("measureUpdateLoop(k)"));
});

test('prototype pages reference only local relative resources; no external URLs/fonts/CDN/eval/new Function', () => {
  for (const name of PROTOTYPE_FILES) {
    const file = path.join(PROTOTYPE_DIR, name);
    const source = readText(file);
    assert.equal(/https?:\/\//i.test(source), false, `${name} must not contain http(s) URLs`);
    assert.equal(source.includes('//cdn'), false, `${name} must not reference a CDN`);
    assert.equal(/@import\b/i.test(source), false, `${name} must not use @import`);
    assert.equal(/@font-face\b/i.test(source), false, `${name} must not declare external fonts`);
    assert.equal(/\burl\(/i.test(source), false, `${name} must not use url() resources`);
    assert.equal(/\beval\s*\(/.test(source), false, `${name} must not call eval(`);
    assert.equal(source.includes('new Function'), false, `${name} must not use new Function`);
    assert.equal(/\bfetch\s*\(/.test(source), false, `${name} must not call fetch(`);
    assert.equal(source.includes('XMLHttpRequest'), false, `${name} must not use XMLHttpRequest`);
    assert.equal(source.includes('WebSocket'), false, `${name} must not use WebSocket`);
    assert.equal(source.includes('importScripts'), false, `${name} must not use importScripts`);
    assert.equal(source.includes('innerHTML'), false, `${name} must not build DOM via innerHTML`);
  }

  // HTML: every script/src and link/href must be a relative local path that exists.
  for (const htmlName of ['index.html', 'fixture.html']) {
    const html = readText(path.join(PROTOTYPE_DIR, htmlName));
    const refs = [...html.matchAll(/\b(?:src|href)\s*=\s*"([^"]*)"/g)].map((match) => match[1]);
    assert.ok(refs.length >= 1, `${htmlName} should reference at least one local asset`);
    for (const ref of refs) {
      assert.ok(ref.startsWith('./'), `${htmlName} resource ${ref} must be relative (./...)`);
      const target = path.resolve(PROTOTYPE_DIR, ref);
      assert.ok(target.startsWith(`${PROTOTYPE_DIR}${path.sep}`), `${htmlName} resource ${ref} escapes prototype dir`);
      assert.ok(fs.existsSync(target), `${htmlName} resource ${ref} missing`);
    }
    assert.equal(/<script\b[^>]*\bsrc=["'](?!\.\/)/i.test(html), false, `${htmlName} has a non-relative script src`);
    assert.equal(/<link\b[^>]*\bhref=["'](?!\.\/)/i.test(html), false, `${htmlName} has a non-relative link href`);
  }
  assert.ok(readText(path.join(PROTOTYPE_DIR, 'index.html')).includes('src="./app.mjs"'));
  assert.ok(readText(path.join(PROTOTYPE_DIR, 'fixture.html')).includes('href="./fixture.css"'));
  // fixture inline script only (no external script src).
  const fixtureHtml = readText(path.join(PROTOTYPE_DIR, 'fixture.html'));
  assert.equal(/<script\b[^>]*\bsrc=/i.test(fixtureHtml), false, 'fixture.html must only use an inline state script');
});

test('app.mjs implements WebGL2 MSAA + stencil, DPR backing store, instancing, param texture and self-instrumented counters', () => {
  const app = readText(path.join(PROTOTYPE_DIR, 'app.mjs'));
  for (const needle of [
    "getContext('webgl2'",
    'antialias: true',
    'stencil: true',
    'depth: false',
    'devicePixelRatio',
    'Math.round(cssWidth * dpr)',
    'Math.round(cssHeight * dpr)',
    'gl.viewport(0, 0, canvas.width, canvas.height)',
    'gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)',
    'gl.enable(gl.STENCIL_TEST)',
    'gl.stencilFunc(gl.EQUAL',
    'gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR)',
    'gl.clear(gl.STENCIL_BUFFER_BIT)',
    'gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segment.count)',
    'gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1)',
    'gl.bufferSubData(gl.ARRAY_BUFFER',
    'gl.bufferData(gl.ARRAY_BUFFER, gpuInitial, gl.DYNAMIC_DRAW)',
    'gl.RGBA32F',
    'gl.texImage2D(',
    'gl.MAX_VERTEX_ATTRIBS',
    'gl.vertexAttribDivisor(attr.location, 1)',
    'Object.defineProperty(gl, name',
    'window.__auditBatchPrototype',
    'measureUpdateLoop',
  ]) {
    assert.ok(app.includes(needle), `app.mjs missing required behavior: ${needle}`);
  }
  assert.equal(app.includes('gl.texSubImage2D('), false, 'prototype must not re-upload the parameter table at runtime');
  assert.equal(app.includes('gl.readPixels('), false, 'prototype draw path must not call readPixels');
  assert.equal(app.includes('gl.finish('), false, 'prototype draw path must not call finish');
  // Four draw entry points all enumerated in the wrapper (06 §5).
  for (const name of ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']) {
    assert.ok(app.includes(`'${name}'`), `GL wrapper must enumerate ${name}`);
  }
  // Self-observed counters surfaced in snapshot.
  for (const field of ['drawCallsTotal', 'bufferSubData', 'clipTemplateDraws', 'clipSetSwitches', 'useProgram', 'bindFramebuffer']) {
    assert.ok(app.includes(field), `snapshot must expose counter ${field}`);
  }
  // Fixture geometry must match the prototype scene: key boxes/coordinates appear in scene-spec.mjs.
  const sceneSpec = readText(path.join(PROTOTYPE_DIR, 'scene-spec.mjs'));
  for (const needle of ['SCENE_WIDTH = 390', 'SCENE_HEIGHT = 844', '[16, 410, 190, 170]', '[124, 440, 118, 86]', 'selectedCard: 1, progress: 0.62', 'selectedCard: 2, progress: 0.78']) {
    assert.ok(sceneSpec.includes(needle), `scene-spec.mjs missing ${needle}`);
  }
});

test('fixture.html/fixture.css cover panel, 3 card states, pills, progress, nested clip containers and updated state', () => {
  const html = readText(path.join(PROTOTYPE_DIR, 'fixture.html'));
  const css = readText(path.join(PROTOTYPE_DIR, 'fixture.css'));
  const compactCss = css.replace(/\s+/g, '');
  for (const cls of [
    'class="panel"', 'class="card card-common" data-card="0"', 'class="card card-rare" data-card="1"',
    'class="card card-epic" data-card="2"', 'class="halo"', 'class="border"', 'class="indicator"',
    'class="pill-a"', 'class="pill-b"', 'class="progress"', 'id="progress-fill"',
    'class="clip-outer"', 'class="clip-inner"', 'class="swipe"', 'class="bottom"', 'class="circle"',
    'class="band"',
  ]) {
    assert.ok(html.includes(cls), `fixture.html missing ${cls}`);
  }
  for (const selector of ['.panel', '.card-common .bg', '.card-rare .bg', '.card-epic .bg', '.card.is-selected .halo', '.card.is-selected .border', '.card.is-selected .indicator', '.pill-a', '.pill-b', '.progress .fill', '.clip-outer', '.clip-inner']) {
    const compactSelector = selector.replace(/\s+/g, '');
    assert.ok(compactCss.includes(`${compactSelector}{`), `fixture.css missing selector ${selector}`);
  }
  assert.equal((compactCss.match(/overflow:hidden/g) || []).length >= 3, true, 'clip-outer/clip-inner must use overflow: hidden');
  assert.ok(css.includes('linear-gradient(180deg'), 'vertical gradients required');
  assert.ok(css.includes('linear-gradient(90deg'), 'horizontal gradients required');
  assert.ok(css.includes('rgba(127, 176, 255, 0.55)'), 'selected halo color required');
  assert.ok(css.includes('#0f1420'), 'background color must match prototype clear color');
  // Geometry parity with scene-spec.mjs / WebGL instance boxes (whitespace-insensitive).
  for (const block of [
    '.panel{left:16px;top:16px;width:358px;height:112px;}',
    '.card{top:150px;width:108px;height:148px;}',
    '.card[data-card="0"]{left:16px;}',
    '.card[data-card="1"]{left:141px;}',
    '.card[data-card="2"]{left:266px;}',
    '.pill-a{left:16px;top:318px;width:142px;height:34px;}',
    '.pill-b{left:170px;top:318px;width:96px;height:34px;}',
    '.progress{left:16px;top:372px;width:358px;height:18px;}',
    '.clip-outer{left:16px;top:410px;width:190px;height:170px;border-radius:22px;overflow:hidden;',
    '.clip-inner{left:108px;top:30px;width:118px;height:86px;border-radius:16px;overflow:hidden;',
  ]) {
    assert.ok(compactCss.includes(block), `fixture.css geometry drifted from scene: missing ${block}`);
  }
  // Fixture state script derives base/updated state identically to scene-spec.
  assert.ok(html.includes("params.get('state') === 'updated' ? 'updated' : 'base'"));
  assert.ok(html.includes('var selected = stateName === \'updated\' ? 2 : 1;'));
  assert.ok(html.includes('var progress = stateName === \'updated\' ? 0.78 : 0.62;'));
  assert.ok(html.includes('Math.round(354 * progress)'));
  assert.ok(html.includes("document.documentElement.dataset.state = stateName"));
  // No text/font elements in the fixture (batch A is geometry-only; no glyph difference variable).
  assert.equal(/<\/?(?:p|span|h1|h2|h3|text)\b/i.test(html), false, 'fixture must not contain text elements');
  assert.equal(/font-family|font-size|@font/i.test(css), false, 'fixture must not depend on fonts');
});

test('prototype modules have no external absolute imports and report PNG/metric self-consistency (when generated)', (t) => {
  for (const name of PROTOTYPE_FILES.filter((file) => file.endsWith('.mjs'))) {
    const source = readText(path.join(PROTOTYPE_DIR, name));
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    for (const specifier of imports) {
      assert.ok(specifier.startsWith('./'), `${name} imports non-local module ${specifier}`);
      assert.ok(fs.existsSync(path.resolve(PROTOTYPE_DIR, specifier)), `${name} imports missing module ${specifier}`);
    }
  }

  if (!fs.existsSync(REPORT_JSON)) {
    t.skip('reports/m1/batch-prototype.json not generated yet; run node tools/m1/run-batch-prototype.mjs');
    return;
  }
  assert.ok(fs.existsSync(REPORT_MD), 'BATCH-PROTOTYPE-REPORT.md must exist alongside the JSON report');
  const report = JSON.parse(readText(REPORT_JSON));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.kind, 'audit-batch-prototype-report');
  assert.ok(Number.isInteger(report.updateIterations) && report.updateIterations >= 10);
  assert.ok(typeof report.generatedAt === 'string' && report.generatedAt.length > 0);

  const md = readText(REPORT_MD);
  for (const label of ['【原型实测】', '【未验证】', '【估算/推断】']) {
    assert.ok(md.includes(label), `report MD must keep evidence label ${label}`);
  }
  assert.ok(md.includes('draw calls'), 'report MD must document draw calls');
  assert.ok(md.includes('bufferSubData'), 'report MD must document bufferSubData');
  assert.ok(md.includes('不构成 M1 达标证据'), 'report MD must not claim full M1 acceptance');

  for (const dprKey of ['1', '2']) {
    const dpr = Number(dprKey);
    const entry = report.dpr[dprKey];
    assert.ok(entry, `missing report.dpr[${dprKey}]`);
    assert.equal(entry.dpr, dpr);
    assert.deepEqual(entry.viewport, { width: 390, height: 844 });
    const expectedW = Math.round(390 * dpr);
    const expectedH = Math.round(844 * dpr);
    assert.deepEqual(entry.expectedScreenshotDimensions, { width: expectedW, height: expectedH });
    assert.equal(entry.dprVerified, true);

    const shots = entry.screenshots;
    assert.deepEqual(Object.keys(shots).sort(), ['diff', 'diffUpdated', 'fixture', 'fixtureUpdated', 'prototype', 'prototypeUpdated']);
    for (const shotKey of Object.keys(shots)) {
      const rel = shots[shotKey];
      assert.ok(rel.startsWith(`reports/m1/batch-prototype/dpr${dpr}/`), `${shotKey} path must be audit-relative under dpr${dpr}: ${rel}`);
      const abs = path.join(AUDIT_DIR, rel);
      assert.ok(fs.existsSync(abs), `missing screenshot ${rel}`);
      const dims = pngDimensions(abs);
      assert.deepEqual(dims, { width: expectedW, height: expectedH }, `${rel} dimensions`);
      assert.ok(fs.statSync(abs).size > 100, `${rel} unexpectedly small`);
    }

    for (const stateKey of ['base', 'updated']) {
      const diff = entry.diff[stateKey];
      assert.equal(diff.width, expectedW);
      assert.equal(diff.height, expectedH);
      assert.equal(diff.totalPixels, expectedW * expectedH);
      assert.ok(diff.diffAnyPixels >= diff.diffGt4Pixels);
      assert.ok(diff.diffGt4Pixels >= diff.diffGt8Pixels);
      assert.ok(diff.diffGt8Pixels >= diff.diffGt16Pixels);
      assert.ok(diff.diffGt16Pixels >= diff.diffGt32Pixels);
      assert.ok(diff.diffAnyPixels <= diff.totalPixels);
      assert.ok(Math.abs(diff.paintDiffRatio - diff.diffGt4Pixels / diff.totalPixels) < 1e-12, 'paintDiffRatio must equal diffGt4Pixels/totalPixels');
      assert.ok(Math.abs(diff.paintDiffRatioAny - diff.diffAnyPixels / diff.totalPixels) < 1e-12, 'paintDiffRatioAny must equal diffAnyPixels/totalPixels');
      assert.ok(diff.paintDiffRatio <= diff.paintDiffRatioAny);
      assert.ok(diff.maxDelta >= 0 && diff.maxDelta <= 255);
      assert.ok(diff.meanMaxChannelDelta >= 0 && diff.meanMaxChannelDelta <= diff.maxDelta);
      assert.equal(diff.blobs.areaPixels, diff.diffGt4Pixels);
      if (diff.diffGt4Pixels > 0) {
        assert.ok(diff.blobs.count >= 1);
        assert.ok(diff.blobs.maxBlobPixels >= 1 && diff.blobs.maxBlobPixels <= diff.diffGt4Pixels);
        assert.ok(diff.blobs.topBlobs.length >= 1);
        for (const blob of diff.blobs.topBlobs) {
          assert.ok(blob.size >= 1 && blob.size <= diff.diffGt4Pixels);
          assert.ok(blob.x0 <= blob.x1 && blob.y0 <= blob.y1);
          assert.ok(blob.x1 < expectedW && blob.y1 < expectedH);
        }
      } else {
        assert.equal(diff.blobs.count, 0);
      }
      assert.equal(diff.files.reference, stateKey === 'base' ? shots.fixture : shots.fixtureUpdated);
      assert.equal(diff.files.candidate, stateKey === 'base' ? shots.prototype : shots.prototypeUpdated);
      assert.equal(diff.files.diff, stateKey === 'base' ? shots.diff : shots.diffUpdated);
      assert.equal(diff.files.reference.startsWith('reports/'), true);
      assert.ok(diff.regions && Object.keys(diff.regions).length === 7, '7 attribution regions expected');
      for (const region of Object.values(diff.regions)) {
        assert.ok(region.pixels > 0);
        assert.ok(region.diffGt4Pixels <= region.diffAnyPixels);
        assert.ok(region.diffAnyPixels <= region.pixels);
        assert.ok(region.maxDelta <= diff.maxDelta);
      }
      assert.ok(diff.regions.clipContainers.diffGt4Pixels <= diff.diffGt4Pixels);
      assert.ok(diff.regions.backgroundBelow600.maxDelta <= diff.maxDelta);
    }

    const proto = entry.prototype;
    const canvas = proto.canvas;
    assert.equal(canvas.width, expectedW);
    assert.equal(canvas.height, expectedH);
    assert.equal(canvas.drawingBufferWidth, expectedW);
    assert.equal(canvas.drawingBufferHeight, expectedH);
    assert.equal(canvas.dpr, dpr);
    assert.equal(canvas.windowDevicePixelRatio, dpr);
    assert.equal(canvas.backingMatchesDpr, true);
    assert.equal(canvas.contextAttributes.antialias, true);
    assert.equal(canvas.contextAttributes.stencil, true);
    assert.equal(canvas.contextAttributes.depth, false);
    assert.equal(canvas.contextAttributes.alpha, false);
    assert.equal(canvas.contextAttributes.preserveDrawingBuffer, true);
    assert.ok(canvas.samples >= 1);
    assert.ok(canvas.stencilBits >= 8);
    assert.ok(canvas.maxVertexAttribs >= 14);
    assert.ok(canvas.maxVaryingVectors >= 9);

    const program = proto.program;
    assert.equal(program.declaredAttributes.vec4Instance, 13);
    assert.equal(program.declaredAttributes.vertexPosition, 1);
    assert.equal(program.declaredAttributes.total, 14);
    assert.equal(program.declaredAttributes.instanceStrideBytes, 208);
    assert.equal(program.declaredAttributes.layout.length, 14);
    assert.deepEqual(program.declaredAttributes.layout.map((a) => a.location), Array.from({ length: 14 }, (_, i) => i));
    assert.ok(program.activeAttributeCount >= 10 && program.activeAttributeCount <= 14);
    const activeNames = program.activeAttributes.map((a) => a.name);
    assert.equal(new Set(activeNames).size, activeNames.length);
    for (const attr of program.activeAttributes) {
      const declared = program.declaredAttributes.layout.find((entryAttr) => entryAttr.name === attr.name);
      assert.ok(declared, `active attribute ${attr.name} must be in declared layout`);
      assert.equal(attr.location, declared.location);
    }
    assert.deepEqual(program.activeUniforms.map((u) => u.name).sort(), ['u_canvas', 'u_paramTex', 'u_scale']);

    const paramTable = proto.paramTable;
    assert.equal(paramTable.width, 32);
    assert.equal(paramTable.height, 8);
    assert.equal(paramTable.rowCount, 8);
    assert.equal(paramTable.floatsPerRow, 128);
    assert.equal(paramTable.format, 'RGBA32F');
    assert.equal(paramTable.initTexImage2DCount, 1);
    assert.equal(paramTable.initTexSubImage2DCount, 0);
    assert.equal(paramTable.gradients.length, 8);
    assert.equal(paramTable.gradients.some((g) => g.stopCount === 4), true);
    for (let i = 0; i < paramTable.gradients.length; i += 1) {
      assert.equal(paramTable.gradients[i].row, i);
      assert.ok(paramTable.gradients[i].stopCount >= 2 && paramTable.gradients[i].stopCount <= 8);
      assert.equal(paramTable.gradients[i].stops.length, paramTable.gradients[i].stopCount);
    }

    const clip = proto.clip;
    assert.deepEqual(clip.clipIdsByKey, { none: 0, outer: 1, inner: 2 });
    assert.equal(clip.shapeCount, 2);
    assert.equal(clip.clipSetCount, 2);
    assert.equal(clip.interned.sets.length, 3);
    assert.deepEqual(clip.interned.sets.map((s) => s.chainTemplateIndices), [[], [0], [0, 1]]);
    assert.deepEqual(clip.interned.sets.map((s) => s.parentId), [-1, 0, 1]);
    assert.equal(clip.templateCount, 2);
    assert.equal(clip.templateInstanceBaseIndex, 32);

    assert.equal(proto.scene.slotCount, 32);
    assert.equal(proto.scene.templateCount, 2);
    assert.equal(proto.scene.instanceBufferCapacity, 34);
    assert.equal(proto.scene.order.length, 32);
    assert.equal(proto.scene.clipBySlot.filter((c) => c === 'none').length, 26);
    assert.equal(proto.scene.clipBySlot.filter((c) => c === 'outer').length, 3);
    assert.equal(proto.scene.clipBySlot.filter((c) => c === 'inner').length, 3);

    const frames = proto.frames;
    const first = frames.firstFrame;
    const steady = frames.steadyFrameBeforeUpdate;
    const update = frames.singleUpdateFrame;
    const loop = frames.updateLoop;
    for (const frame of [first, steady, update]) {
      const drawSum = frame.drawCalls.drawArrays + frame.drawCalls.drawArraysInstanced + frame.drawCalls.drawElements + frame.drawCalls.drawElementsInstanced;
      assert.equal(frame.drawCallsTotal, drawSum, 'drawCallsTotal must equal sum of all four draw entry counters');
      assert.equal(frame.drawCallsTotal, frame.dataDrawCalls + frame.clipTemplateDraws);
      assert.equal(frame.drawCalls.drawArrays, 0);
      assert.equal(frame.drawCalls.drawElements, 0);
      assert.equal(frame.drawCalls.drawElementsInstanced, 0);
      assert.equal(frame.drawCalls.drawArraysInstanced, frame.drawCallsTotal);
      assert.ok(frame.drawCallsTotal <= 10, 'prototype target: GL draw calls <= 10 excluding present');
      assert.equal(frame.dataDrawCalls, 3);
      assert.equal(frame.clipTemplateDraws, 3);
      assert.equal(frame.runs.length, 3);
      assert.deepEqual(frame.runs.map((r) => [r.clipSetId, r.count, r.firstInstance]), [[0, 26, 0], [1, 3, 26], [2, 3, 29]]);
      assert.equal(frame.useProgram, 1);
      assert.equal(frame.bindFramebuffer, 0);
      assert.equal(frame.uniformCalls, 0);
      assert.equal(frame.clearBits.color, 1);
      assert.equal(frame.clearBits.stencil, 3);
      assert.equal(frame.instancesDrawn, 32 + 3);
      assert.equal(frame.instanceDrawCalls, 6);
      assert.equal(frame.readPixels, 0);
      assert.equal(frame.finish, 0);
      assert.equal(frame.texImage2D, 0);
      assert.equal(frame.texSubImage2D, 0);
      assert.equal(frame.clipSetSwitches, 2);
      assert.equal(frame.clipSetCacheHits, 0);
      assert.equal(frame.bufferSubData.calls, frame.bufferSubData.ranges.length);
      assert.equal(frame.bufferSubData.bytes, frame.bufferSubData.ranges.reduce((sum, range) => sum + range.byteLength, 0));
      assert.equal(frame.uploads.length, frame.bufferSubData.calls);
    }
    assert.equal(first.bufferSubData.calls, 0, 'initial slot upload happens via init bufferData, not per-frame bufferSubData');
    assert.equal(steady.bufferSubData.calls, 0);
    assert.equal(steady.bufferSubData.bytes, 0);
    assert.equal(update.bufferSubData.calls, 7);
    assert.equal(update.bufferSubData.bytes, 112);
    for (const range of update.bufferSubData.ranges) {
      assert.equal(range.byteLength, 16);
      assert.ok(range.byteOffset >= 0 && range.byteOffset + range.byteLength <= 34 * 208);
    }
    for (let i = 1; i < update.bufferSubData.ranges.length; i += 1) {
      assert.ok(update.bufferSubData.ranges[i].byteOffset > update.bufferSubData.ranges[i - 1].byteOffset);
    }
    assert.equal(update.update.changedBlocks, 7);
    assert.equal(update.update.changedSlots, 7);
    assert.equal(update.update.state.selectedCard, 2);
    assert.equal(update.update.state.progress, 0.78);
    assert.deepEqual(update.update.dirtyBySlot.map((d) => d.name), [
      'card1.halo', 'card1.border', 'card1.indicator',
      'card2.halo', 'card2.border', 'card2.indicator',
      'progress.fill',
    ]);

    const init = frames.init;
    assert.equal(init.texImage2D, 1);
    assert.equal(init.texSubImage2D, 0);
    assert.equal(init.bufferData.calls, 2);
    assert.equal(init.bufferData.bytes, 7104);
    assert.equal(init.bufferSubData.calls, 0);
    assert.equal(init.useProgram, 1);
    assert.equal(init.uniformCalls, 3);
    assert.equal(init.drawCallsTotal, 0);
    assert.equal(init.readPixels, 0);
    assert.equal(init.finish, 0);
    assert.equal(init.glErrorAfterInit, 0);
    assert.equal(frames.cumulative.texSubImage2D, 0);
    assert.equal(frames.cumulative.readPixels, 0);
    assert.equal(frames.cumulative.finish, 0);
    assert.equal(proto.glError.base.ok, true);
    assert.equal(proto.glError.base.error, 0);
    assert.equal(proto.glError.afterLoop.error, 0);

    assert.equal(loop.iterations, report.updateIterations);
    assert.equal(loop.avgBufferSubDataCalls, 7);
    assert.equal(loop.minBufferSubDataCalls, 7);
    assert.equal(loop.maxBufferSubDataCalls, 7);
    assert.equal(loop.avgBufferSubDataBytes, 112);
    assert.equal(loop.avgChangedBlocks, 7);
    assert.equal(loop.minChangedBlocks, 7);
    assert.equal(loop.maxChangedBlocks, 7);
    assert.equal(loop.avgDrawCalls, 6);
    assert.equal(loop.avgClipTemplateDraws, 3);
    assert.equal(loop.avgUseProgram, 1);
    assert.ok(loop.avgUpdateMs > 0 && loop.avgUpdateMs < 50);
    assert.ok(loop.avgFieldWriteMs >= 0 && loop.avgSubmitMs >= 0);
    assert.ok(Math.abs(loop.avgUpdateMs - (loop.avgFieldWriteMs + loop.avgSubmitMs)) < 1e-3);
    assert.equal(loop.stateRestored, true);
    assert.equal(loop.endState.selectedCard, 2);
    assert.equal(loop.endState.progress, 0.78);

    assert.deepEqual(proto.errors.pageErrors, []);
    assert.deepEqual(proto.errors.consoleErrors, []);
    assert.deepEqual(proto.errors.externalRequests, []);
    assert.deepEqual(proto.errors.failedRequests, []);

    assert.deepEqual(entry.fixtureBoxes.screen, { x: 0, y: 0, width: 390, height: 844 });
    assert.deepEqual(entry.fixtureBoxes.panel, { x: 16, y: 16, width: 358, height: 112 });
    assert.deepEqual(entry.fixtureBoxes.card0, { x: 16, y: 150, width: 108, height: 148 });
    assert.deepEqual(entry.fixtureBoxes.card1, { x: 141, y: 150, width: 108, height: 148 });
    assert.deepEqual(entry.fixtureBoxes.card2, { x: 266, y: 150, width: 108, height: 148 });
    assert.deepEqual(entry.fixtureBoxes.progressFill, { x: 18, y: 374, width: 219, height: 14 });
    assert.deepEqual(entry.fixtureBoxes.clipOuter, { x: 16, y: 410, width: 190, height: 170 });
    assert.deepEqual(entry.fixtureBoxes.clipInner, { x: 124, y: 440, width: 118, height: 86 });
  }

  const summary = report.summary;
  assert.equal(summary.drawCallsPerFrame.dpr1, report.dpr['1'].prototype.frames.steadyFrameBeforeUpdate.drawCallsTotal);
  assert.equal(summary.drawCallsPerFrame.dpr2, report.dpr['2'].prototype.frames.steadyFrameBeforeUpdate.drawCallsTotal);
  assert.equal(summary.drawCallsPerFrame.prototypeTargetMax, 10);
  assert.equal(summary.drawCallsPerFrame.prototypeTargetMet, true);
  assert.ok(summary.drawCallsPerFrame.dpr1 <= 10 && summary.drawCallsPerFrame.dpr2 <= 10);
  assert.deepEqual(summary.clipSetIds, { none: 0, outer: 1, inner: 2 });
  assert.equal(summary.drawCallsBreakdownDpr1.dataDrawCalls, 3);
  assert.equal(summary.drawCallsBreakdownDpr1.clipTemplateDraws, 3);
  assert.equal(summary.useProgramPerFrame, 1);
  assert.equal(summary.singleUpdateBufferSubData.dpr1.calls, 7);
  assert.equal(summary.singleUpdateBufferSubData.dpr1.bytes, 112);
  assert.equal(summary.singleUpdateBufferSubData.dpr2.calls, 7);
  assert.equal(summary.singleUpdateBufferSubData.dpr2.bytes, 112);
  for (const [key, dprKey] of [['dpr1', '1'], ['dpr2', '2']]) {
    for (const stateKey of ['base', 'updated']) {
      assert.equal(summary.pixelDiff[key][stateKey].paintDiffRatio, report.dpr[dprKey].diff[stateKey].paintDiffRatio);
      assert.equal(summary.pixelDiff[key][stateKey].maxDelta, report.dpr[dprKey].diff[stateKey].maxDelta);
      assert.equal(summary.pixelDiff[key][stateKey].diffGt4Pixels, report.dpr[dprKey].diff[stateKey].diffGt4Pixels);
      assert.equal(summary.pixelDiff[key][stateKey].diffAnyPixels, report.dpr[dprKey].diff[stateKey].diffAnyPixels);
    }
    assert.equal(summary.updateLoop[key].avgUpdateMs, report.dpr[dprKey].prototype.frames.updateLoop.avgUpdateMs);
  }
  assert.deepEqual(summary.errors, {
    pageErrorsTotal: 0,
    consoleErrorsTotal: 0,
    failedRequestsTotal: 0,
    externalRequestsTotal: 0,
  });
  assert.ok(Array.isArray(summary.evidenceLabels.prototypeMeasured) && summary.evidenceLabels.prototypeMeasured.length >= 3);
  assert.ok(Array.isArray(summary.evidenceLabels.unverified) && summary.evidenceLabels.unverified.length >= 3);
  assert.ok(summary.evidenceLabels.unverified.some((item) => item.includes('M1')));

  const lock = report.lock;
  assert.match(lock.slotLockName, /^slot-audit-batchproto-\d+\.lock$/);
  assert.equal(lock.release.released, true);
  assert.equal(lock.release.lockExistsAfterRelease, false);
  assert.equal(lock.browserClosed, true);
  assert.ok(lock.chromeCountBefore === null || lock.chromeCountAfterClose === null || lock.chromeCountAfterClose <= lock.chromeCountBefore);
  assert.ok(typeof report.environment.chrome.version === 'string' && report.environment.chrome.version.length > 0);
  assert.ok(report.environment.gpu.unmaskedRenderer || report.environment.gpu.renderer);
  assert.ok(report.environment.modules.versions.playwright && report.environment.modules.versions.pngjs && report.environment.modules.versions.pixelmatch);
  assert.equal(fs.existsSync(REPORT_PNG_DIR), true);
});
