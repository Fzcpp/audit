import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  runLocalMockSelfCheck,
  buildRemoteRunCommand,
  renderMarkdownReport,
  CHROMIUM_ARGS,
  HELP_TEXT,
  runEvaluatorNegativeTests,
  createMockGl,
} from '../../tools/gl-gate/run-gl-gate-verify.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'gl-gate');
const REPORT_JSON_PATH = path.join(REPORT_DIR, 'gl-gate-verify.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'GL-GATE-VERIFY-REPORT.md');

test('CLI argument parsing and remote lock command enforce safety constraints', () => {
  const d = parseArgs([]);
  assert.equal(d.localMock, false);
  assert.equal(d.host, 'audit-tencent');
  assert.equal(d.keepRemote, false);

  const m = parseArgs(['--local-mock', '--json']);
  assert.equal(m.localMock, true);
  assert.equal(m.json, true);

  assert.throws(() => parseArgs(['--host', 'bad host; rm -rf /']), /Invalid --host/);
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);

  assert.ok(HELP_TEXT.includes('--local-mock'));
  assert.deepEqual(Array.from(CHROMIUM_ARGS), ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader']);

  const cmd = buildRemoteRunCommand('/tmp/m101-gl-gate-Ab12Cd');
  assert.ok(cmd.includes('set -euo pipefail'));
  assert.ok(cmd.includes('export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900'));
  assert.ok(cmd.includes('export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright'));
  assert.ok(cmd.includes('audit-with-browser-lock timeout --kill-after=15s 360s /usr/local/bin/node'));
  assert.throws(() => buildRemoteRunCommand('/tmp/evil; rm -rf ~'), /Unsafe remoteDir/);
});

test('createMockGl uses correct WebGL2 constants (READ_FRAMEBUFFER=0x8CA8, not 0x8CAA) and faithful FBO state machine', () => {
  const mock = createMockGl();
  const gl = new mock.FakeWebGL2RenderingContext();
  assert.equal(gl.FRAMEBUFFER, 0x8D40);
  assert.equal(gl.DRAW_FRAMEBUFFER, 0x8CA9);
  assert.equal(gl.READ_FRAMEBUFFER, 0x8CA8);

  const fboA = { id: 'mockFboA' };
  const fboB = { id: 'mockFboB' };
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
  assert.equal(gl.getParameter(0x8CA6), fboA, 'FRAMEBUFFER updates draw binding');
  assert.equal(gl.getParameter(0x8CAA), fboA, 'FRAMEBUFFER also updates read binding');

  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fboB); // 0x8CA8 must update readFbo
  assert.equal(gl.getParameter(0x8CAA), fboB);
  assert.equal(gl.getParameter(0x8CA6), fboA, 'READ_FRAMEBUFFER leaves draw binding unchanged');

  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fboB);
  assert.equal(gl.getParameter(0x8CA6), fboB);
  assert.equal(gl.getParameter(0x8CAA), fboB);

  // Invalid target (0x8CAA is a binding query enum, NOT a bind target) must NOT change mock bindings.
  gl.bindFramebuffer(0x8CAA, null);
  assert.equal(gl.getParameter(0x8CA6), fboB);
  assert.equal(gl.getParameter(0x8CAA), fboB);

  // Second context independent:
  const gl2 = new mock.FakeWebGL2RenderingContext();
  gl2.bindFramebuffer(gl2.FRAMEBUFFER, fboA);
  assert.equal(gl.getParameter(0x8CA6), fboB, 'context 1 binding unaffected by context 2');
  assert.equal(gl2.getParameter(0x8CA6), fboA);
});

test('runLocalMockSelfCheck passes in pure Node without browser or ssh', () => {
  const res = runLocalMockSelfCheck();
  assert.equal(res.mode, 'local-mock');
  assert.equal(res.browserStarted, false);
  assert.equal(res.pass, true, JSON.stringify(Object.entries(res.sections).filter(([, s]) => !s.pass), null, 2));
  for (const [name, section] of Object.entries(res.sections)) {
    assert.equal(section.pass, true, `section ${name} must pass`);
  }

  const r = spawnSync(process.execPath, [path.join(AUDIT_DIR, 'tools/gl-gate/run-gl-gate-verify.mjs'), '--local-mock', '--json'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 0, `CLI exited ${r.status}: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.pass, true);
  assert.equal(parsed.browserStarted, false);
});

test('evaluator negative self-tests reject all required failure modes', () => {
  const res = runEvaluatorNegativeTests();
  assert.equal(res.pass, true, JSON.stringify(res.negativeCases.filter((c) => !c.pass)));
  for (const name of ['missing-windowValid', 'uiPassDepth-not-zero', 'over-threshold-41-vs-battleNoBackdrop-40']) {
    const c = res.negativeCases.find((x) => x.name === name);
    assert.ok(c);
    assert.equal(c.pass, true);
  }
});

test('renderMarkdownReport renders scenario C dynamically consistent with referenceTargetCheck (P1-4)', () => {
  const makeSyntheticReport = (meets, deltaMs, deltaPct, onList) => ({
    generatedAt: '2026-12-25T00:00:00.000Z',
    reportRevision: 'R1-fixed',
    pass: true,
    windowValid: false,
    chromeLockHeld: false,
    remoteBrowserFlockHeld: true,
    lockWrapper: 'audit-with-browser-lock',
    remoteWorkDir: '/tmp/m101-gl-gate-test',
    remoteCleanup: { removed: true, verifiedAbsent: true },
    environment: {
      nodeVersion: 'v22.14.0',
      platform: 'linux test',
      browserVersion: '140.0.7339.16',
      executablePath: '/opt/chromium',
      chromiumLaunchArgs: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
      glInfo: { renderer: 'ANGLE SwiftShader', version: 'WebGL 2.0' },
      playwrightVersion: '1.55.0',
      pixelmatchVersion: '5.3.0',
      pngjsVersion: '7.0.0',
    },
    scenarios: {
      A_counterCorrectnessAndUnwrap: { pass: true, measured: { fboProgramUniform: {}, drawAttribution: {} }, expected: { fboProgramUniform: {}, drawAttribution: {} }, assertions: { unwrapLivePass: true } },
      B_losslessPixelBoxVertexSelfCheck: { pass: true, pixelmatch: { deltaGt4Pixels: 0, maxDelta: 0, deltaGt4Pass: true, maxDeltaPass: true }, boxes: { maxBoxDelta: 0, pass: true }, vertices: { exactEqual: true, transformFeedbackFloatCount: 240 }, sceneRender: { hashEqual: true, offPixelHash: 'a', onPixelHash: 'a' }, pageErrors: { off: [], on: [] } },
      C_wrapperOverheadCoarseNonFormal: {
        note: 'synthetic',
        windowValid: false,
        config: { framesPerRound: 60, stateCallsPerFrame: 2000, roundsPerArm: 5, stateCallMixPer4Calls: ['x'] },
        offPerRoundMedianMs: [0.3, 0.3, 0.3, 0.3, 0.2],
        onPerRoundMedianMs: onList,
        pairedDeltaMedianOfFrameMediansMs: [0.1],
        offMedianOfFrameMediansMs: 0.3,
        onMedianOfFrameMediansMs: onList[0],
        medianDeltaMsPerFrame: deltaMs,
        medianDeltaPct: deltaPct,
        pairedMedianDeltaMsPerFrame: deltaMs,
        referenceTargetCheck: { meetsReferenceTargetInThisNonFormalWindow: meets },
      },
      D_evaluatorNegativeAndPositiveTests: { pass: true, browserSide: { allNegativesRejected: true, positiveControlPass: true, thresholdsInBrowser: {}, negativeCases: [] } },
    },
  });

  const mdTrue = renderMarkdownReport(makeSyntheticReport(true, 0.1, 33.33, [0.4, 0.4, 0.6, 0.6, 0.3]));
  assert.ok(mdTrue.includes('`在本非正式窗粗测中满足参考线（仅供参考，不作正式低开销达标声明）`'));
  assert.ok(mdTrue.includes('**0.4 ms/帧**'));
  assert.ok(mdTrue.includes('0.1 ms/帧（33.33%）'));
  assert.ok(mdTrue.includes('meetsReferenceTargetInThisNonFormalWindow=true'));
  assert.equal(mdTrue.includes('0.5–0.6'), false, 'hardcoded stale prose 0.5–0.6 removed');
  assert.equal(mdTrue.includes('故**不判为低开销参考线通过**'), false);

  const mdFalse = renderMarkdownReport(makeSyntheticReport(false, 0.3, 100, [0.5, 0.6, 0.6, 0.5, 0.6]));
  assert.ok(mdFalse.includes('`在本非正式窗粗测中未满足参考线（如实记录，不作正式达标声明）`'));
  assert.ok(mdFalse.includes('**0.5 ms/帧**'));
  assert.ok(mdFalse.includes('0.3 ms/帧（100%）'));
  assert.ok(mdFalse.includes('meetsReferenceTargetInThisNonFormalWindow=false'));
  assert.equal(mdFalse.includes('**0.4 ms/帧**'), false, 'must not leak synthetic values from other runs');
});

test('committed remote Chromium report JSON/MD/PNG match re-rendered MD verbatim and are internally consistent', (t) => {
  if (process.env.M101_GL_GATE_SKIP_COMMITTED_REPORT_ASSERT === '1') {
    t.skip('Runner pre-write summary run skips committed-report assertion (checked in normal npm test after write)');
    return;
  }
  assert.equal(fs.existsSync(REPORT_JSON_PATH), true);
  assert.equal(fs.existsSync(REPORT_MD_PATH), true);

  const rawText = fs.readFileSync(REPORT_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n');
  const mdText = fs.readFileSync(REPORT_MD_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(rawText.includes('-----BEGIN'), false);
  const j = JSON.parse(rawText);

  // Verbatim MD consistency (P1-4 hard requirement):
  assert.equal(renderMarkdownReport(j), mdText, 'renderMarkdownReport(JSON) must equal committed GL-GATE-VERIFY-REPORT.md verbatim');
  assert.equal(j.reportRevision, 'R1-fixed');

  assert.equal(j.pass, true);
  assert.equal(j.windowValid, false);
  assert.equal(j.chromeLockHeld, false);
  assert.equal(j.remoteBrowserFlockHeld, true);
  assert.equal(j.formalWindow, false);
  assert.equal(j.formalM1GlGateRunOnRealGames, false);

  assert.equal(j.remoteCleanup.attempted, true);
  assert.equal(j.remoteCleanup.removed, true);
  assert.equal(j.remoteCleanup.verifiedAbsent, true);
  assert.equal(j.remoteCleanup.leftoverProcessesForTempDir, 0);
  assert.match(j.remoteWorkDir, /^\/tmp\/m101-gl-gate-[A-Za-z0-9]+$/);

  assert.match(j.environment.browserVersion, /^140\./);
  assert.deepEqual(j.environment.chromiumLaunchArgs, ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader']);
  assert.ok(j.environment.glInfo.renderer.includes('SwiftShader'));

  const A = j.scenarios.A_counterCorrectnessAndUnwrap;
  assert.equal(A.pass, true);
  const sD = A.measured.drawAttribution;
  assert.equal(sD.otherDrawCalls, 7);
  assert.equal(sD.glDrawCallsUi, 6);
  assert.equal(sD.allGlDrawCalls, 13);
  assert.equal(sD.irGlDrawCallsBatch, 3);
  assert.equal(sD.irGlDrawCallsText, 2);
  assert.equal(sD.irGlDrawCallsBackdrop, 1);
  assert.equal(sD.irGlDrawCallsUi, 6);

  const sF = A.measured.fboProgramUniform;
  assert.equal(sF.fboBindCalls, 18);
  assert.equal(sF.fboSwitches, 6);
  assert.equal(sF.redundantFboBinds, 12);
  assert.equal(sF.useProgramCalls, 6);
  assert.equal(sF.programSwitches, 4);
  assert.equal(sF.uniformCalls, 10);

  assert.equal(A.r1EdgePass, true);
  assert.equal(A.r1EdgeChecks.freshNull.pass, true);
  assert.equal(A.r1EdgeChecks.mixedTargets.pass, true);
  assert.equal(A.r1EdgeChecks.mixedTargets.measured.fboSwitches, 3);
  assert.equal(A.r1EdgeChecks.mixedTargets.measured.redundantFboBinds, 1);
  assert.equal(A.r1EdgeChecks.multiContextIsolation.pass, true);
  assert.equal(A.r1EdgeChecks.resetCountersShadowPreserved.pass, true);
  assert.equal(A.r1EdgeChecks.resetCountersKeepsUnderflow.pass, true);
  assert.equal(A.r1EdgeChecks.zeroInstanceInstancedDraw.pass, true);

  const B = j.scenarios.B_losslessPixelBoxVertexSelfCheck;
  assert.equal(B.pass, true);
  assert.equal(B.pixelmatch.deltaGt4Pixels, 0);
  assert.ok(B.pixelmatch.maxDelta <= 2);
  assert.ok(B.boxes.maxBoxDelta <= 0.5);
  assert.equal(B.vertices.exactEqual, true);
  for (const pngRel of ['png/wrapper-off.png', 'png/wrapper-on.png', 'png/lossless-diff.png']) {
    const p = path.join(REPORT_DIR, pngRel);
    assert.equal(fs.existsSync(p), true, `missing ${pngRel}`);
    assert.ok(fs.statSync(p).size > 1000);
  }

  // C: coarse values float on timer quantization — assert structure and self-consistency, not exact 0.1/0.3.
  const C = j.scenarios.C_wrapperOverheadCoarseNonFormal;
  assert.equal(C.windowValid, false);
  assert.equal(C.formalWindow, false);
  assert.equal(C.config.framesPerRound, 60);
  assert.equal(C.config.stateCallsPerFrame, 2000);
  assert.ok(typeof C.medianDeltaMsPerFrame === 'number' && Number.isFinite(C.medianDeltaMsPerFrame));
  assert.ok(Math.abs(C.medianDeltaMsPerFrame - (C.onMedianOfFrameMediansMs - C.offMedianOfFrameMediansMs)) < 1e-3,
    `medianDeltaMsPerFrame (${C.medianDeltaMsPerFrame}) must match on-off (${C.onMedianOfFrameMediansMs - C.offMedianOfFrameMediansMs})`);
  assert.equal(C.offPerRoundMedianMs.length, C.config.roundsPerArm);
  assert.equal(C.onPerRoundMedianMs.length, C.config.roundsPerArm);
  assert.equal(typeof C.referenceTargetCheck.meetsReferenceTargetInThisNonFormalWindow, 'boolean');
  // Text must agree with JSON meetsReference boolean:
  if (C.referenceTargetCheck.meetsReferenceTargetInThisNonFormalWindow) {
    assert.ok(mdText.includes('`在本非正式窗粗测中满足参考线（仅供参考，不作正式低开销达标声明）`'));
  } else {
    assert.ok(mdText.includes('`在本非正式窗粗测中未满足参考线（如实记录，不作正式达标声明）`'));
  }

  const D = j.scenarios.D_evaluatorNegativeAndPositiveTests;
  assert.equal(D.pass, true);
  assert.equal(D.browserSide.allNegativesRejected, true);
  assert.deepEqual({ ...D.browserSide.thresholdsInBrowser }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });

  assert.ok(mdText.includes('windowValid=false'));
  assert.ok(mdText.includes('未在真游戏') && mdText.includes('正式 GL 门'));
  assert.ok(mdText.includes('SwiftShader'));
});

// Remote SSH integration test: skipped unless AUDIT_RUN_REMOTE_GL_TESTS=1 is explicitly set.
test('remote Chromium verification via ssh audit-tencent (opt-in with AUDIT_RUN_REMOTE_GL_TESTS=1)', async (t) => {
  if (process.env.AUDIT_RUN_REMOTE_GL_TESTS !== '1') {
    t.skip('Set AUDIT_RUN_REMOTE_GL_TESTS=1 to run remote ssh Chromium verification on audit-tencent');
    return;
  }
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'm101-gl-gate-remote-test-'));
  try {
    const runnerPath = path.join(AUDIT_DIR, 'tools/gl-gate/run-gl-gate-verify.mjs');
    const res = spawnSync(process.execPath, [runnerPath, '--out-dir', tmpOut], {
      encoding: 'utf8',
      timeout: 900000,
    });
    assert.equal(res.status, 0, `remote verify failed: ${res.stderr}\n${res.stdout}`);
    const j = JSON.parse(fs.readFileSync(path.join(tmpOut, 'gl-gate-verify.json'), 'utf8'));
    assert.equal(j.pass, true);
    assert.equal(j.remoteCleanup.verifiedAbsent, true);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
