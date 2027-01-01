import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createSvgCoreAdapter } from '../../src/air-svg/svg-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, '../..');

// The VNode style proxy is kernel-only, so the serializer fixture needs an
// inline core provider; the production serializer path additionally binds the
// unified core SVG adapter (air_svg_* ABI 5).
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreBinding = { exports: coreInstance.exports, memory: coreInstance.exports.memory };
const svgCoreAdapter = createSvgCoreAdapter(coreBinding);
const initialInlineProvider = getInlineCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider(createInlineCoreAdapter(coreBinding));
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

const vp800x600 = { width: 800, height: 600 };
const vp1280x720 = { width: 1280, height: 720 };
const vp375x812 = { width: 375, height: 812 };
const vpZero = { width: 0, height: 0 };

const PARITY_CASES = [
  // Empty / null / array forms: null, undefined, '' and array items that are
  // null/'' evaluate as unconditionally matching; an empty array has no
  // matching branch and fails.
  [null, vp800x600, true],
  [undefined, vp800x600, true],
  ['', vp800x600, true],
  [[], vp800x600, false],
  [[''], vp800x600, true],
  [[null], vp375x812, true],
  [['(min-width: 900px)'], vp800x600, false],
  [['(min-width: 900px)', '(max-width: 850px)'], vp800x600, true],
  [['(min-width: 900px)', '(min-width: 1000px)'], vp800x600, false],
  [['(min-width: 700px)', '(min-width: 900px)'], vp800x600, true],
  [123, vp800x600, false],
  [true, vp800x600, false],

  // Width / min-width / max-width / height features (px and unitless numbers;
  // em/rem/vw are outside the supported dimension syntax and fail closed).
  ['(width: 800px)', vp800x600, true],
  ['(width: 800)', vp800x600, true],
  ['(width: 801px)', vp800x600, false],
  ['(width: 799px)', vp800x600, false],
  ['(min-width: 800px)', vp800x600, true],
  ['(min-width: 801px)', vp800x600, false],
  ['(min-width: 799.5px)', vp800x600, true],
  ['(max-width: 800px)', vp800x600, true],
  ['(max-width: 799px)', vp800x600, false],
  ['(max-width: 800.5px)', vp800x600, true],
  ['(height: 600px)', vp800x600, true],
  ['(height: 601px)', vp800x600, false],
  ['(min-height: 600px)', vp800x600, true],
  ['(min-height: 601px)', vp800x600, false],
  ['(max-height: 600px)', vp800x600, true],
  ['(max-height: 599px)', vp800x600, false],
  ['(min-width: 50em)', vp800x600, false],
  ['(max-width: 100em)', vp800x600, false],
  ['(min-width: 30rem)', vp800x600, false],
  ['(max-width: 80rem)', vp800x600, false],
  ['(width: 50vw)', vp800x600, false],
  ['(min-width: -100px)', vp800x600, false],

  // Media types: screen, all, only screen are accepted; print and unknown
  // types fail closed.
  ['screen', vp800x600, true],
  ['all', vp800x600, true],
  ['only screen', vp800x600, true],
  ['ONLY SCREEN', vp800x600, true],
  ['Screen', vp800x600, true],
  ['print', vp800x600, false],
  ['tv', vp800x600, false],
  ['speech', vp800x600, false],
  ['screen and (min-width: 600px)', vp800x600, true],
  ['screen and (min-width: 900px)', vp800x600, false],
  ['all and (min-width: 700px)', vp800x600, true],
  ['only screen and (max-width: 600px)', vp800x600, false],
  ['print and (min-width: 100px)', vp800x600, false],

  // Unsupported features fail closed (orientation, prefers-color-scheme,
  // and `not` negation are not in the supported grammar).
  ['(orientation: landscape)', vp1280x720, false],
  ['(orientation: portrait)', vp375x812, false],
  ['(prefers-color-scheme: dark)', vp800x600, false],
  ['(prefers-color-scheme: light)', vp800x600, false],
  ['not screen', vp800x600, false],
  ['not all', vp800x600, false],
  ['not (min-width: 900px)', vp800x600, false],
  ['(unknown-feature: yes)', vp800x600, false],
  ['(min-width: 100px) and (unknown: 1)', vp800x600, false],
  ['', vpZero, true],
  ['   ', vp800x600, false],

  // Comma OR lists and `and` chains: any comma group matching is enough;
  // every `and` part must hold.
  ['(min-width: 1000px), (max-width: 900px)', vp800x600, true],
  ['(min-width: 1000px), (max-width: 700px)', vp800x600, false],
  ['(max-width: 500px), screen and (min-height: 500px)', vp800x600, true],
  ['(min-width: 500px) and (max-width: 900px) and (min-height: 500px)', vp800x600, true],
  ['(min-width: 500px) and (max-width: 700px) and (min-height: 500px)', vp800x600, false],
  ['(min-width: 500px) AND (max-width: 900px)', vp800x600, true],
  ['(min-width: 100px),', vp800x600, true],
  [' , (min-width: 900px) ', vp800x600, false],

  // prefers-reduced-motion: valued, bare (true when reduce), booleans, and
  // alternate viewport spellings; defaults to no-preference when absent.
  ['(prefers-reduced-motion: reduce)', { width: 800, height: 600, prefersReducedMotion: 'reduce' }, true],
  ['(prefers-reduced-motion: reduce)', vp800x600, false],
  ['(prefers-reduced-motion: no-preference)', vp800x600, true],
  ['(prefers-reduced-motion: no-preference)', { width: 800, height: 600, prefersReducedMotion: 'reduce' }, false],
  ['(prefers-reduced-motion)', { width: 800, height: 600, prefersReducedMotion: 'reduce' }, true],
  ['(prefers-reduced-motion)', vp800x600, false],
  ['(prefers-reduced-motion)', { width: 800, height: 600, prefersReducedMotion: true }, true],
  ['(prefers-reduced-motion: no-preference)', { width: 800, height: 600, prefersReducedMotion: true }, false],
  ['(prefers-reduced-motion: reduce)', { width: 800, height: 600, 'prefers-reduced-motion': 'reduce' }, true],
  ['(prefers-reduced-motion: reduce)', { width: 800, height: 600, reducedMotion: true }, true],
  ['(prefers-reduced-motion: reduce)', { width: 800, height: 600, prefersReducedMotion: 'Reduce' }, true],

  // pointer / hover / any-pointer / any-hover valued and bare features, with
  // defaults pointer:fine, hover:hover and any-* mirroring primary values.
  ['(pointer: fine)', vp800x600, true],
  ['(pointer: coarse)', vp800x600, false],
  ['(pointer: none)', vp800x600, false],
  ['(pointer)', vp800x600, true],
  ['(pointer)', { width: 800, height: 600, pointer: 'none' }, false],
  ['(pointer: coarse)', { width: 800, height: 600, pointerCoarse: true }, true],
  ['(pointer: fine)', { width: 800, height: 600, pointerCoarse: false }, true],
  ['(hover: hover)', vp800x600, true],
  ['(hover: none)', vp800x600, false],
  ['(hover)', vp800x600, true],
  ['(hover)', { width: 800, height: 600, hover: false }, false],
  ['(hover: hover)', { width: 800, height: 600, hover: true }, true],
  ['(any-pointer: fine)', vp800x600, true],
  ['(any-pointer: coarse)', { width: 800, height: 600, pointer: 'coarse' }, true],
  ['(any-pointer: coarse)', { width: 800, height: 600, pointer: 'none', anyPointer: 'coarse' }, true],
  ['(any-pointer: fine)', { width: 800, height: 600, pointer: 'none' }, false],
  ['(any-pointer)', { width: 800, height: 600, pointer: 'none', anyPointer: 'none' }, false],
  ['(any-pointer)', { width: 800, height: 600, pointer: 'none', anyPointer: 'coarse' }, true],
  ['(any-hover: hover)', { width: 800, height: 600, hover: 'none', anyHover: 'hover' }, true],
  ['(any-hover: none)', { width: 800, height: 600, hover: 'none' }, true],
  ['(any-hover)', { width: 800, height: 600, hover: 'none', anyHover: 'hover' }, true],
  ['(any-hover)', { width: 800, height: 600, anyHover: 'none' }, false],

  // Source precedence: viewport fields win over nested env, env over media.
  ['(pointer: fine)', { width: 800, height: 600, pointer: 'fine', env: { pointer: 'coarse' } }, true],
  ['(pointer: coarse)', { width: 800, height: 600, env: { pointer: 'coarse' } }, true],
  ['(hover: none)', { width: 800, height: 600, media: { hover: 'none' } }, true],
  ['(prefers-reduced-motion: reduce)', { width: 800, height: 600, env: { prefersReducedMotion: 'reduce' } }, true],

  // aspect-ratio (a/b or decimal, min/max variants); bare aspect-ratio is not
  // a bare feature and fails closed; zero-height derives null aspect ratio.
  ['(aspect-ratio: 4/3)', vp800x600, true],
  ['(aspect-ratio: 4/3)', { width: 1200, height: 900 }, true],
  ['(aspect-ratio: 4/3)', { width: 1024, height: 768 }, true],
  ['(aspect-ratio: 16/9)', vp800x600, false],
  ['(min-aspect-ratio: 4/3)', vp800x600, true],
  ['(min-aspect-ratio: 4/3)', { width: 800, height: 800 }, false],
  ['(min-aspect-ratio: 4/3)', vp1280x720, true],
  ['(max-aspect-ratio: 4/3)', vp800x600, true],
  ['(max-aspect-ratio: 4/3)', vp1280x720, false],
  ['(aspect-ratio: 1)', { width: 500, height: 500 }, true],
  ['(aspect-ratio: 1.3333333333)', vp800x600, true],
  ['(aspect-ratio: 16/9)', { width: 800, height: 600, aspectRatio: '16/9' }, true],
  ['(aspect-ratio)', vp1280x720, false],

  // Object-form media descriptors (camelCase or kebab keys).
  [{ minWidth: 800, maxWidth: 800 }, vp800x600, true],
  [{ minWidth: 801 }, vp800x600, false],
  [{ maxWidth: 799 }, vp800x600, false],
  [{ minHeight: 600, maxHeight: 600 }, vp800x600, true],
  [{ minHeight: 601 }, vp800x600, false],
  [{ maxHeight: 599 }, vp800x600, false],
  [{ width: 800, height: 600 }, vp800x600, true],
  [{ width: 801 }, vp800x600, false],
  [{ height: 599 }, vp800x600, false],
  [{ 'min-width': 700, 'max-width': 900 }, vp800x600, true],
  [{ 'min-width': '700' }, vp800x600, true],
  [{ 'min-width': 'abc' }, vp800x600, false],
  [{ minWidth: undefined }, vp800x600, true],
  [{}, vp800x600, true],
  [{ prefersReducedMotion: 'reduce' }, { width: 800, height: 600, prefersReducedMotion: 'reduce' }, true],
  [{ prefersReducedMotion: 'reduce' }, vp800x600, false],
  [{ reducedMotion: true }, { width: 800, height: 600, prefersReducedMotion: 'reduce' }, true],
  [{ pointer: 'coarse' }, { width: 800, height: 600, pointer: 'coarse' }, true],
  [{ pointer: 'coarse' }, vp800x600, false],
  [{ hover: 'none' }, { width: 800, height: 600, hover: 'none' }, true],
  [{ hover: 'none' }, vp800x600, false],
  [{ anyPointer: 'coarse' }, { width: 800, height: 600, anyPointer: 'coarse' }, true],
  [{ anyPointer: 'coarse' }, vp800x600, false],
  [{ anyHover: 'hover' }, vp800x600, true],
  [{ aspectRatio: '4/3' }, vp800x600, true],
  [{ aspectRatio: '16/9' }, vp800x600, false],
  [{ minAspectRatio: '4/3' }, vp800x600, true],
  [{ 'max-aspect-ratio': '1/1' }, vp800x600, false],

  // Non-object viewports normalize width/height to 0.
  ['(width: 0px)', null, true],
  ['(max-width: 0px) and (max-height: 0px)', undefined, true],
  ['(min-width: 1px)', null, false],
];

test('matchesMedia parity: concrete hand-derived expectations across >=120 cases', () => {
  assert.ok(PARITY_CASES.length >= 120, `expected >=120 cases, got ${PARITY_CASES.length}`);
  for (let i = 0; i < PARITY_CASES.length; i++) {
    const [media, viewport, expected] = PARITY_CASES[i];
    const label = `case #${i}: ${JSON.stringify(media)}`;
    assert.equal(matchesMedia(media, viewport), expected, `${label} (leaf)`);
    // Repeated calls hit the module-level memo tables and must stay stable.
    assert.equal(matchesMedia(media, viewport), expected, `${label} (memo hit)`);
  }
});

test('matchesMedia module-level memos stay coherent under in-place viewport and media mutation', () => {
  const vp = { width: 700, height: 500 };
  const objMedia = { minWidth: 600 };
  assert.equal(matchesMedia(objMedia, vp), true);
  assert.equal(matchesMedia(objMedia, vp), true);
  objMedia.minWidth = 750;
  assert.equal(matchesMedia(objMedia, vp), false, 'in-place media query mutation invalidates object memo');
  objMedia.minWidth = 600;
  assert.equal(matchesMedia(objMedia, vp), true);

  assert.equal(matchesMedia('(min-width: 600px)', vp), true);
  vp.width = 500;
  assert.equal(matchesMedia('(min-width: 600px)', vp), false, 'in-place viewport mutation invalidates viewport memo');
  vp.width = 700;
  assert.equal(matchesMedia('(min-width: 600px)', vp), true);
});

test('media-query.mjs is a resolver-free leaf', () => {
  const mqSource = readFileSync(join(rootDir, 'src/air-style/media-query.mjs'), 'utf8');
  assert.equal(mqSource.includes('\r'), false, 'media-query.mjs must use LF endings');
  assert.equal(mqSource.includes('node:'), false, 'media-query.mjs must not contain node: imports');
  assert.equal(mqSource.includes('resolver.mjs'), false, 'media-query.mjs must not reference resolver.mjs');
  assert.doesNotMatch(mqSource, /\bfrom\s+['"][^'"]*resolver[^'"]*['"]/, 'media-query.mjs must not import resolver');
  assert.match(mqSource, /import\s*\{\s*getSafeAreaInsets\s*\}\s*from\s*'\.\.\/viewport-env\/safe-area\.mjs'/, 'media-query.mjs imports safe-area leaf');

  for (const rel of [
    'src/air-style/media-query.mjs',
    'src/air-svg/svg-serialize.mjs',
    'src/air-svg/svg-core-adapter.mjs',
    'src/air-svg/svg1-packer.mjs',
    'src/air-svg/svg-query.mjs',
  ]) {
    const text = readFileSync(join(rootDir, rel), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF line endings`);
    assert.doesNotMatch(text, /from\s+['"]node:/, `${rel} must not import node: builtins`);
    assert.doesNotMatch(
      text,
      /(?:from\s+|import\s*\(\s*)['"][^'"]*serialize\.mjs['"]/,
      `${rel} must not import the retired JS serializer`,
    );
  }
});

function buildSvgFixture() {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="m" d="M0 0" fill="red" opacity="0.8"/></svg>';
  return host.firstChild;
}

// Minimal resolver-shaped style source for the production serializer's
// candidate walk: `_rules` carries a parsed selector AST + media query and
// `_cache` carries the node's effective declaration map. The media query is
// evaluated against the serializer's DEFAULT_RESOLVER_VIEWPORT ({ width: 0,
// height: 0 }).
function mediaStyleSource(media) {
  const ast = parseSelectorList('.m');
  const rules = [{
    ast,
    declarations: [{ prop: 'display', value: 'none', important: false }],
    media,
    specificity: ast.specificity,
    order: 0,
  }];
  const cache = new Map();
  return {
    _rules: rules,
    _cache: cache,
    resolveNode(node) {
      if (!cache.has(node)) {
        const effective = new Map();
        if (matchesMedia(media, { width: 0, height: 0 })) effective.set('display', 'none');
        cache.set(node, { effective });
      }
      return null;
    },
  };
}

function serializeFixture(resolveStyle) {
  return serializeSvgNode(buildSvgFixture(), { svgCore: svgCoreAdapter, resolveStyle });
}

test('svg-serialize.mjs has no resolver.mjs import and honors media matching via serializeSvgNode', () => {
  const serSource = readFileSync(join(rootDir, 'src/air-svg/svg-serialize.mjs'), 'utf8');
  const querySource = readFileSync(join(rootDir, 'src/air-svg/svg-query.mjs'), 'utf8');
  assert.doesNotMatch(serSource, /\bfrom\s+['"][^'"]*resolver\.mjs['"]/, 'svg-serialize.mjs must not import resolver.mjs');
  assert.doesNotMatch(querySource, /\bfrom\s+['"][^'"]*resolver\.mjs['"]/, 'svg-query.mjs must not import resolver.mjs');
  assert.match(
    querySource,
    /import\s*\{\s*matchesMedia\s*\}\s*from\s*'\.\.\/air-style\/media-query\.mjs'/,
    'svg-query.mjs imports matchesMedia from the leaf',
  );

  // The production serializer's resolveStyle candidate walk evaluates rule.media
  // against DEFAULT_RESOLVER_VIEWPORT ({ width: 0, height: 0 }). A rule gated on
  // a media query that matches {0, 0} applies `display: none` to the path; a
  // non-matching media query skips the rule and preserves the authored path
  // without any display attribute.
  const matchingRule = mediaStyleSource('(max-width: 100px)');
  const nonMatchingRule = mediaStyleSource('(min-width: 100px)');

  const matched = serializeFixture(matchingRule);
  assert.match(matched, /<path[^>]*display="none"/, 'media-matching rule applies display:none to the path');

  const kept = serializeFixture(nonMatchingRule);
  assert.match(kept, /<path[^>]*fill="red"/, 'non-matching media rule leaves the authored path intact');
  assert.match(kept, /opacity="0\.8"/, 'non-matching media rule leaves opacity intact');
  assert.doesNotMatch(kept, /display=/, 'non-matching media rule applies no display declaration');

  const pointerMatching = mediaStyleSource('(pointer: fine)');
  const pointerNonMatching = mediaStyleSource('(pointer: coarse)');
  assert.match(serializeFixture(pointerMatching), /<path[^>]*display="none"/);
  assert.doesNotMatch(serializeFixture(pointerNonMatching), /display=/);

  // Real @media stylesheet blocks parsed from CSS text into rule records.
  const cssMatch = parseCssTextToRules('@media (max-width: 100px) { .m { display: none; } }').rules;
  const cssMiss = parseCssTextToRules('@media (min-width: 100px) { .m { display: none; } }').rules;
  assert.equal(cssMatch.length, 1);
  assert.equal(cssMatch[0].media, '(max-width: 100px)');
  const cssMatchOut = serializeFixture(mediaStyleSource(cssMatch[0].media));
  const cssMissOut = serializeFixture(mediaStyleSource(cssMiss[0].media));
  assert.match(cssMatchOut, /<path[^>]*display="none"/, 'matching @media block applies display:none to the path');
  assert.match(cssMissOut, /<path[^>]*fill="red"/, 'non-matching @media block leaves the path visible');
  assert.doesNotMatch(cssMissOut, /display=/, 'non-matching @media block applies no display declaration');
});
