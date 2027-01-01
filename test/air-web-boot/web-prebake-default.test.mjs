// Phase F W3.2 (M228): Web boot defaults to fail-closed prebaked rules
// (rules.apr1 + keyframes.json) with no prebake/precompiledRules/keyframes
// options; runtime CSS text prefetch/collection/compilation and the legacy
// allowCssTextCompile/shaper/font option forwarding are removed. Pure Node /
// stub + one real AIR1 assembly integration (unified core bytes); no browser.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

function f32Of(word) {
  const b = new ArrayBuffer(4);
  new Uint32Array(b)[0] = word >>> 0;
  return new Float32Array(b)[0];
}
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
  readCoreWasm,
} from './helpers.mjs';

const CORE_WASM = readCoreWasm();
const BASE = 'https://games.test/prebake/index.html';
const RULES_URL = 'https://games.test/prebake/rules.apr1';
const KEYFRAMES_URL = 'https://games.test/prebake/keyframes.json';
const CSS_URL = 'https://games.test/prebake/ui/app.css';

const INLINE_CSS = '.x { color: #ff0000; width: 99px; }';
const HTML = [
  '<html><head><style>', INLINE_CSS, '</style>',
  '<link rel="stylesheet" href="./ui/app.css">',
  '</head><body><div class="x">x</div></body></html>',
].join('');

const KEYFRAME_BLOCKS = [
  { name: 'pulse', frames: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ] },
];

function keyframesSidecarText(blocks = KEYFRAME_BLOCKS) {
  return JSON.stringify({
    format: 'audit-web-keyframes/1',
    version: 1,
    sourceCssSha256: '0'.repeat(64),
    keyframes: blocks,
  });
}

function makeBoot(options, extra = {}) {
  const envBundle = createFakeEnv(extra.envOptions || {});
  const stub = extra.stub || createStubAssemblyFactory({});
  const fetchTable = extra.fetchTable;
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: {
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: stub },
      ...options,
    },
  });
  return { boot, stub, fetchTable, envBundle };
}

async function expectInitReject(boot, code, pattern) {
  await assert.rejects(
    boot.init(),
    (err) => {
      assert.equal(err.name, 'AirWebBootError');
      assert.equal(err.code, code);
      if (pattern) assert.match(err.message, pattern);
      return true;
    },
  );
}

test('W3.2 factory validation: prebake descriptor shapes/conflicts and removed legacy options fail closed', () => {
  const env = createFakeEnv().env;
  const rulesBytes = new Uint8Array(20);
  const make = (options) => createAirGameBoot({ env, baseUrl: BASE, options });
  const expectInvalid = (options, label) => {
    assert.throws(
      () => make(options),
      (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS,
      label,
    );
  };
  // Retired CSS text fallback options / inputs.
  expectInvalid({ allowCssTextCompile: true }, 'allowCssTextCompile true');
  expectInvalid({ allowCssTextCompile: false }, 'allowCssTextCompile false');
  expectInvalid({ allowCssTextCompile: 'yes' }, 'non-boolean allowCssTextCompile');
  expectInvalid({ prebake: false }, 'prebake false (opt-out removed)');
  expectInvalid({ cssTexts: '.a{}' }, 'non-array cssTexts');
  expectInvalid({ cssTexts: ['ok', 5] }, 'non-string cssTexts');
  expectInvalid({ cssTexts: [INLINE_CSS] }, 'non-empty cssTexts');
  // Terminal contract: removed standalone wasm option keys are ignored extra
  // properties — construction succeeds and the unified core remains the only
  // wasm source.
  expectInvalid({ shaper: {} }, 'legacy shaper');
  expectInvalid({ fontBytes: new Uint8Array(4) }, 'legacy fontBytes');
  expectInvalid({ fontFaces: [] }, 'legacy fontFaces');
  expectInvalid({ fontFamilies: ['A'] }, 'legacy fontFamilies');
  expectInvalid({ metricsProvider: {} }, 'legacy metricsProvider');
  expectInvalid({ rasterizeGlyph: () => null }, 'legacy rasterizeGlyph');
  expectInvalid({ rasterizeMissingGlyphs: false }, 'legacy rasterizeMissingGlyphs');
  for (const [label, legacy] of [
    ['legacy shaperWasmBytes', { shaperWasmBytes: new Uint8Array(4) }],
    ['legacy legacyWasm true', { legacyWasm: true }],
    ['legacy legacyWasm false', { legacyWasm: false }],
    ['legacy layoutWasmUrl', { layoutWasmUrl: 'https://games.test/layout.wasm' }],
  ]) {
    assert.doesNotThrow(() => {
      const boot = make(legacy);
      assert.equal(boot.state, 'created', label);
      boot.dispose();
    }, `${label}: ignored extra property`);
  }
  // Negative fail-closed teeth: an invalid unifiedCore shape is still rejected.
  assert.throws(
    () => createAirGameBoot({ env, baseUrl: BASE, options: { unifiedCore: 'not-a-core' } }),
    (err) => err.name === 'AirWebBootError' && err.code === CODES.INVALID_OPTIONS && /unifiedCore/.test(err.message),
  );
  // Ignored legacy wasm keys on the input surface (no html/baseUrl): the
  // factory still constructs; the missing document fails closed at init.
  for (const legacyInput of [
    { env, baseUrl: BASE, shaperWasmBytes: new Uint8Array(4) },
    { env, baseUrl: BASE, legacyWasm: true },
    { env, baseUrl: BASE, layoutWasmUrl: 'https://games.test/layout.wasm' },
  ]) {
    const boot = createAirGameBoot(legacyInput);
    assert.equal(boot.state, 'created', 'legacy wasm input key is an ignored extra property');
    boot.dispose();
  }
  // Prebake descriptor shapes/conflicts.
  expectInvalid({ prebake: 42 }, 'numeric prebake');
  expectInvalid({ prebake: [] }, 'array prebake');
  expectInvalid({ prebake: { rules: 42 } }, 'invalid prebake.rules');
  expectInvalid({ prebake: { rulesUrl: '   ' } }, 'empty prebake.rulesUrl');
  expectInvalid({ prebake: { rules: rulesBytes, rulesUrl: 'rules.apr1' } }, 'rules + rulesUrl conflict');
  expectInvalid({ prebake: { keyframes: 42 } }, 'invalid prebake.keyframes');
  expectInvalid({ prebake: { keyframesUrl: 42 } }, 'invalid prebake.keyframesUrl');
  expectInvalid({ prebake: { keyframes: [], keyframesUrl: 'k.json' } }, 'keyframes + keyframesUrl conflict');
  expectInvalid({ prebake: { rules: rulesBytes }, precompiledRules: rulesBytes }, 'prebake rules vs precompiledRules');
  expectInvalid({ prebake: { rulesUrl: 'r.apr1' }, precompiledRulesUrl: RULES_URL }, 'prebake rulesUrl vs precompiledRulesUrl');
  expectInvalid({ keyframes: 42 }, 'invalid keyframes alias');
  expectInvalid({ keyframesUrl: '' }, 'empty keyframesUrl');
  expectInvalid({ keyframes: [], keyframesUrl: KEYFRAMES_URL }, 'keyframes vs keyframesUrl');
  expectInvalid({ prebake: { keyframes: [] }, keyframes: [] }, 'prebake keyframes vs keyframes');
  expectInvalid({ prebake: { keyframesUrl: 'a.json' }, keyframesUrl: 'b.json' }, 'prebake keyframesUrl vs keyframesUrl');
  // Empty cssTexts array and prebake true/null/undefined stay valid.
  assert.ok(make({}).dispose());
  assert.ok(make({ prebake: true }).dispose());
  assert.ok(make({ prebake: null }).dispose());
  assert.ok(make({ cssTexts: [] }).dispose());
});

test('W3.2 default (no prebake/precompiledRules/keyframes options): loads rules.apr1 + keyframes.json fail-closed, never fetches CSS', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const fetchTable = createFetchTable({
    [BASE]: HTML,
    [RULES_URL]: baked,
    [KEYFRAMES_URL]: keyframesSidecarText(),
    // CSS text must never be fetched: an Error entry would fail the boot if touched.
    [CSS_URL]: new Error('external CSS must not be fetched'),
  });
  const { boot, stub } = makeBoot({}, { fetchTable });
  try {
    await boot.init();
    assert.equal(stub.instances.length, 1);
    const opts = stub.instances[0].record.options;
    assert.ok(opts.precompiledRules instanceof Uint8Array, 'precompiled rules bytes reach the assembly');
    assert.deepEqual(opts.precompiledRules, baked);
    assert.deepEqual(opts.keyframesOf, KEYFRAME_BLOCKS, 'sidecar blocks forward as the keyframesOf provider');
    assert.deepEqual(opts.cssTexts, [], 'no CSS text is collected/compiled');
    assert.equal(boot.cssTexts.length, 0);
    assert.deepEqual(boot.cssSources, []);
    assert.equal(fetchTable.requests.some((r) => r.kind === 'bytes' && r.url === RULES_URL), true);
    assert.equal(fetchTable.requests.some((r) => r.kind === 'text' && r.url === KEYFRAMES_URL), true);
    assert.equal(fetchTable.requests.some((r) => r.url === CSS_URL), false, 'external stylesheet never fetched');
    const diag = boot.getDiagnostics();
    assert.equal(diag.css.prebaked, true);
    assert.equal(diag.css.precompiled, true);
    assert.equal(diag.css.textCount, 0);
    assert.deepEqual(diag.prebake, {
      enabled: true,
      rulesSource: 'prebake-default',
      keyframesSource: 'prebake-default',
      rulesUrl: RULES_URL,
      keyframesUrl: KEYFRAMES_URL,
      keyframesCount: 1,
      cssTextSkipped: true,
    });
    assert.equal(diag.animation.provider, 'keyframesOf');
    assert.equal(diag.animation.compiledKeyframes, 0, 'no runtime @keyframes compile');
  } finally {
    boot.dispose();
  }
});

test('W3.2 default fails closed: missing/invalid rules.apr1 and missing/invalid keyframes.json never reach the assembly', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; }']);
  const invalidApr1Body = Uint8Array.from([0x41, 0x50, 0x52, 0x31, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const cases = [
    {
      label: 'missing rules',
      files: { [BASE]: HTML },
      code: CODES.PRECOMPILED_RULES_REQUIRED,
      pattern: /rules\.apr1/,
      requestUrl: RULES_URL,
    },
    {
      label: 'corrupt rules header',
      files: { [BASE]: HTML, [RULES_URL]: new Uint8Array(24), [KEYFRAMES_URL]: keyframesSidecarText() },
      code: CODES.PRECOMPILED_RULES_INVALID,
      pattern: /APR1/,
    },
    {
      label: 'short rules bytes',
      files: { [BASE]: HTML, [RULES_URL]: Uint8Array.from([0x41, 0x50, 0x52, 0x31]), [KEYFRAMES_URL]: keyframesSidecarText() },
      code: CODES.PRECOMPILED_RULES_INVALID,
    },
    {
      label: 'valid APR1 magic with corrupt body',
      files: { [BASE]: HTML, [RULES_URL]: invalidApr1Body, [KEYFRAMES_URL]: keyframesSidecarText() },
      code: CODES.PRECOMPILED_RULES_INVALID,
    },
    {
      label: 'missing keyframes sidecar',
      files: { [BASE]: HTML, [RULES_URL]: baked },
      code: CODES.KEYFRAMES_REQUIRED,
      pattern: /keyframes\.json.*animations/s,
      requestUrl: KEYFRAMES_URL,
    },
    {
      label: 'invalid keyframes json',
      files: { [BASE]: HTML, [RULES_URL]: baked, [KEYFRAMES_URL]: '{not json' },
      code: CODES.KEYFRAMES_INVALID,
      pattern: /not valid JSON/,
    },
    {
      label: 'wrong keyframes version',
      files: {
        [BASE]: HTML,
        [RULES_URL]: baked,
        [KEYFRAMES_URL]: JSON.stringify({ version: 2, keyframes: [] }),
      },
      code: CODES.KEYFRAMES_INVALID,
    },
    {
      label: 'malformed keyframes block',
      files: {
        [BASE]: HTML,
        [RULES_URL]: baked,
        [KEYFRAMES_URL]: JSON.stringify({ version: 1, keyframes: [{ name: 'x', frames: [{ offset: 2, declarations: { opacity: '1' } }] }] }),
      },
      code: CODES.KEYFRAMES_INVALID,
      pattern: /malformed/,
    },
    {
      label: 'empty keyframes sidecar',
      files: { [BASE]: HTML, [RULES_URL]: baked, [KEYFRAMES_URL]: '   ' },
      code: CODES.KEYFRAMES_INVALID,
      pattern: /empty/,
    },
    {
      label: 'missing rules and missing keyframes: rules error wins',
      files: { [BASE]: HTML },
      code: CODES.PRECOMPILED_RULES_REQUIRED,
    },
  ];
  for (const item of cases) {
    const fetchTable = createFetchTable(item.files);
    const { boot, stub } = makeBoot({}, { fetchTable });
    try {
      await expectInitReject(boot, item.code, item.pattern);
      assert.equal(stub.instances.length, 0, `${item.label}: assembly must never be created`);
      if (item.requestUrl) {
        assert.equal(fetchTable.requests.some((r) => r.url === item.requestUrl), true, item.label);
      }
    } finally {
      boot.dispose();
    }
  }
});

test('W3.2 explicit precompiledRules / precompiledRulesUrl still require the keyframes sidecar and fail closed on invalid APR1', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);

  // Explicit bytes: no rules fetch, CSS never fetched, keyframes.json still required.
  {
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [KEYFRAMES_URL]: keyframesSidecarText(),
      [CSS_URL]: new Error('external CSS must not be fetched'),
    });
    const { boot, stub } = makeBoot({ precompiledRules: baked }, { fetchTable });
    try {
      await boot.init();
      assert.equal(stub.instances.length, 1);
      const opts = stub.instances[0].record.options;
      assert.strictEqual(opts.precompiledRules, baked);
      assert.deepEqual(opts.keyframesOf, KEYFRAME_BLOCKS);
      assert.deepEqual(opts.cssTexts, []);
      assert.equal(fetchTable.requests.some((r) => r.url === RULES_URL), false);
      assert.equal(fetchTable.requests.some((r) => r.url === KEYFRAMES_URL), true);
      assert.equal(fetchTable.requests.some((r) => r.url === CSS_URL), false);
      assert.equal(boot.getDiagnostics().prebake.rulesSource, 'explicit');
    } finally {
      boot.dispose();
    }
  }

  // Explicit bytes without a keyframes source: default sidecar fetch required.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML });
    const { boot, stub } = makeBoot({ precompiledRules: baked }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.KEYFRAMES_REQUIRED, /keyframes\.json/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }

  // Explicit invalid APR1 bytes fail closed with the boot-level rules code.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML, [KEYFRAMES_URL]: keyframesSidecarText() });
    const { boot, stub } = makeBoot({ precompiledRules: new Uint8Array(24) }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.PRECOMPILED_RULES_INVALID, /APR1/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }

  // Explicit URL missing fails with CSS_LOAD_FAILED.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML, [KEYFRAMES_URL]: keyframesSidecarText() });
    const { boot, stub } = makeBoot({ precompiledRulesUrl: RULES_URL }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.CSS_LOAD_FAILED, /precompiled rules/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }

  // Explicit URL invalid bytes fail with PRECOMPILED_RULES_INVALID.
  {
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [RULES_URL]: new Uint8Array(24),
      [KEYFRAMES_URL]: keyframesSidecarText(),
    });
    const { boot, stub } = makeBoot({ precompiledRulesUrl: RULES_URL }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.PRECOMPILED_RULES_INVALID, /APR1/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('W3.2 prebake descriptor: explicit bytes/URLs, keyframes alias/sidecar doc and conflicts work', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const blocks = KEYFRAME_BLOCKS;

  // prebake { rules bytes, keyframes blocks } — no network fetch of rules/keyframes, CSS skipped.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML, [CSS_URL]: new Error('external CSS must not be fetched') });
    const { boot, stub } = makeBoot({ prebake: { rules: baked, keyframes: blocks } }, { fetchTable });
    try {
      await boot.init();
      const opts = stub.instances[0].record.options;
      assert.strictEqual(opts.precompiledRules, baked);
      assert.deepEqual(opts.keyframesOf, blocks);
      assert.deepEqual(opts.cssTexts, []);
      assert.equal(fetchTable.requests.some((r) => r.url === RULES_URL || r.url === KEYFRAMES_URL), false);
      assert.equal(fetchTable.requests.some((r) => r.url === CSS_URL), false);
      const diag = boot.getDiagnostics();
      assert.equal(diag.prebake.rulesSource, 'prebake-bytes');
      assert.equal(diag.prebake.keyframesSource, 'inline');
      assert.equal(diag.prebake.cssTextSkipped, true);
    } finally {
      boot.dispose();
    }
  }

  // prebake { rulesUrl, keyframesUrl } relative paths resolve against baseUrl.
  {
    const subRules = 'https://games.test/prebake/sub/rules.apr1';
    const subKeyframes = 'https://games.test/prebake/sub/k.json';
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [subRules]: baked,
      [subKeyframes]: keyframesSidecarText(),
    });
    const { boot, stub } = makeBoot({ prebake: { rulesUrl: './sub/rules.apr1', keyframesUrl: './sub/k.json' } }, { fetchTable });
    try {
      await boot.init();
      const opts = stub.instances[0].record.options;
      assert.deepEqual(opts.precompiledRules, baked);
      assert.deepEqual(opts.keyframesOf, blocks);
      assert.equal(fetchTable.requests.some((r) => r.url === subRules), true);
      assert.equal(fetchTable.requests.some((r) => r.url === subKeyframes), true);
      const diag = boot.getDiagnostics();
      assert.equal(diag.prebake.rulesUrl, subRules);
      assert.equal(diag.prebake.keyframesUrl, subKeyframes);
      assert.equal(diag.prebake.keyframesSource, 'url');
    } finally {
      boot.dispose();
    }
  }

  // prebake { keyframes: sidecarDoc } unwraps { version:1, keyframes } to blocks.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML });
    const { boot, stub } = makeBoot({
      prebake: {
        rules: baked,
        keyframes: { format: 'audit-web-keyframes/1', version: 1, keyframes: blocks },
      },
    }, { fetchTable });
    try {
      await boot.init();
      assert.deepEqual(stub.instances[0].record.options.keyframesOf, blocks);
    } finally {
      boot.dispose();
    }
  }

  // Explicit prebake.rules bytes that are not APR1 fail closed before the assembly.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML });
    const { boot, stub } = makeBoot({ prebake: { rules: new Uint8Array(20), keyframes: blocks } }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.PRECOMPILED_RULES_INVALID, /APR1/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('W3.2 explicit keyframes/keyframesUrl with default rules.apr1 forward and fail closed', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; }']);

  // Explicit keyframes alias with default rules.apr1 (no CSS text compiled).
  {
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [RULES_URL]: baked,
      [CSS_URL]: new Error('external CSS must not be fetched'),
    });
    const { boot, stub } = makeBoot({ keyframes: KEYFRAME_BLOCKS }, { fetchTable });
    try {
      await boot.init();
      const opts = stub.instances[0].record.options;
      assert.deepEqual(opts.keyframesOf, KEYFRAME_BLOCKS);
      assert.deepEqual(opts.precompiledRules, baked);
      assert.deepEqual(opts.cssTexts, []);
      assert.equal(fetchTable.requests.some((r) => r.url === CSS_URL), false);
      assert.equal(boot.getDiagnostics().prebake.keyframesSource, 'inline');
      assert.equal(boot.getDiagnostics().prebake.rulesSource, 'prebake-default');
    } finally {
      boot.dispose();
    }
  }

  // Explicit keyframesUrl with precompiledRulesUrl fetches sidecar fail-closed.
  {
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [RULES_URL]: baked,
      [KEYFRAMES_URL]: keyframesSidecarText(),
    });
    const { boot, stub } = makeBoot({ precompiledRulesUrl: RULES_URL, keyframesUrl: KEYFRAMES_URL }, { fetchTable });
    try {
      await boot.init();
      const opts = stub.instances[0].record.options;
      assert.deepEqual(opts.precompiledRules, baked);
      assert.deepEqual(opts.keyframesOf, KEYFRAME_BLOCKS);
      assert.equal(fetchTable.requests.some((r) => r.url === KEYFRAMES_URL), true);
      assert.equal(boot.getDiagnostics().prebake.keyframesSource, 'url');
    } finally {
      boot.dispose();
    }
  }

  // Missing explicit keyframesUrl fails closed with KEYFRAMES_REQUIRED.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML, [RULES_URL]: baked });
    const { boot, stub } = makeBoot({ precompiledRulesUrl: RULES_URL, keyframesUrl: KEYFRAMES_URL }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.KEYFRAMES_REQUIRED, /keyframes\.json/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }

  // Explicit rules URL with no keyframes source still requires keyframes.json.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML, [RULES_URL]: baked });
    const { boot, stub } = makeBoot({ precompiledRulesUrl: RULES_URL }, { fetchTable });
    try {
      await expectInitReject(boot, CODES.KEYFRAMES_REQUIRED, /keyframes\.json/);
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('W3.2 real AIR1 assembly consumes default prebake rules on boot (precompiled styles, no CSS text compile)', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const html = '<html><head><style>.x { color: #ff0000; width: 999px; }</style></head><body><div class="x">x</div></body></html>';
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({
    [BASE]: html,
    [RULES_URL]: baked,
    [KEYFRAMES_URL]: keyframesSidecarText([]),
    [CSS_URL]: new Error('external CSS must not be fetched'),
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: { coreWasm: CORE_WASM },
  });
  try {
    await boot.init();
    const node = boot.doc.querySelector('.x');
    const rec = boot.runtimeHandle.styleResolver.resolveNode(node, { viewport: { width: 640, height: 480 } });
    assert.ok(rec instanceof Uint32Array && rec.length === 128, 'resolver returns a 128-word StyleRecord v2 row');
    const color = [0, 1, 2, 3].map((offset) => f32Of(rec[STYLE_V2_PAINT_WORD.COLOR_R + offset]));
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs(color[i] - [0, 1, 0, 1][i]) <= 1e-4, `precompiled color channel ${i}: ${color[i]}`);
    }
    assert.ok(Math.abs(f32Of(rec[STYLE_V2_WORD.WIDTH_VALUE]) - 42) <= 1e-4, 'precompiled width applies');
    const cssStats = boot.runtimeHandle.getStats().css;
    assert.equal(cssStats.precompiled, true);
    assert.equal(cssStats.sourceCount, 0, 'inline <style> text was not compiled');
    assert.equal(cssStats.ruleCount, 1);
    assert.equal(boot.getDiagnostics().css.prebaked, true);
    assert.equal(boot.getDiagnostics().prebake.rulesSource, 'prebake-default');
    assert.equal(fetchTable.requests.some((r) => r.url === CSS_URL), false);
  } finally {
    boot.dispose();
  }
});
