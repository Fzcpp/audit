// M909: differential fuzz + value-core call-sequence pin for the pure-JS inner
// fast paths of render-plan-style.mjs. The expected hashes / call totals below
// were captured from the pre-optimization module (same corpus generator); the
// optimized module must reproduce every JSON output byte-for-byte and keep the
// exact same value-core kernel call sequence per case.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  normalizeStyle,
  normalizeTextRuns,
  normalizeTextDecoration,
  normalizeSelectionStyle,
  mergeV2HostExtrasFields,
  normalizeTextShadowLayers,
  shadowHasPercentageLength,
  resolveBoxRadii,
  normalizeTextStrokeRecord,
  normalizeTextFillColor,
  normalizeTextOverflow,
  normalizeTransformOriginRecord,
  normalizeBoxExtras,
  normalizeBoxShadows,
  defaultNormalizedStyle,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const realExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

function makeSpyExports(sequence) {
  const out = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const impl = realExports[key];
    if (typeof impl === 'function' && key.startsWith('air_style_value_')) {
      out[key] = (...args) => {
        sequence.push(key);
        return impl.apply(realExports, args);
      };
    } else if (typeof impl === 'function') {
      out[key] = (...args) => impl.apply(realExports, args);
    } else {
      out[key] = impl;
    }
  }
  return out;
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COLORS = [
  '#ff8800', '#f80', '#aabbccdd', 'rgb(10, 20, 30)', 'rgba(255, 0, 0, 0.25)',
  'rgb(10 20 30 / 50%)', 'hsl(120 50% 50%)', 'hsla(200, 60%, 40%, 0.5)', 'red',
  'rebeccapurple', 'goldenrod', 'transparent', 'currentColor', 'color-mix(in srgb, red 30%, blue)',
  'notacolor', '', 'GOLDENROD', ' #12ab34cd ', 'hwb(120 20% 30%)', 'oklch(0.6 0.15 240)',
];
const LENGTHS = [
  '1px', '2px', '0.1em', '1.5em', '1rem', '2rem', '1ch', '50%', '3vw', '4vh', '0',
  'calc(1px + 2px)', 'calc(50% - 2px)', 'min(10px, 2em)', 'clamp(1px, 2vw, 10px)', 'auto', 'negative',
];
const SHADOWS = [
  '1px 2px 3px rgba(10, 20, 30, 0.4)', '0 0 28px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .4)',
  '1px 2px 3px currentColor', 'none', 'NONE', '  none  ', '', 'not a shadow', '1px 2px 3px 4px red',
  'inset 1px 2px 3px red', '10% 2px 3px red', '2px 3px rgba(10, 20, 30, 0.4), -1px -2px 4px hsl(120, 50%, 50%)',
  'calc(1px + 2px) 2px 3px red', 'transparent 1px 2px', '3px 4px #ff8800',
];
const FONT_STYLES = ['normal', 'italic', 'ITALIC', 'oblique', 'oblique 10deg', 'ObLiQuE -15deg', 'bold', '', '  ', 'oblique foo', 'normal 10deg'];
const FONTS = ['Arial', '"Times New Roman", Georgia, serif', 'sans-serif', 'monospace', "'Open Sans', Arial", '', '  Foo   Bar  '];
const KEYWORDS_BOX = ['normal', 'pre', 'pre-wrap', 'nowrap', 'break-all', 'keep-all', 'anywhere', 'break-word', 'left', 'center', 'right', 'start', 'end', 'uppercase', 'none'];

function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}

function buildCorpus() {
  const rng = makeRng(0x909c0de);
  const plainStyles = [];
  for (let i = 0; i < 48; i += 1) {
    const s = {};
    const kind = i % 6;
    if (kind === 0) {
      s.fontSize = 12 + (i % 7) * 2;
      s.color = pick(rng, COLORS);
      s.fontFamily = pick(rng, FONTS);
      s.lineHeight = pick(rng, ['1.5', 'normal', '20px', '0', '2', 1.25]);
      s.fontWeight = pick(rng, ['bold', 'normal', 'lighter', 600, '700', 'bad']);
      s.whiteSpace = pick(rng, KEYWORDS_BOX);
      s.wordBreak = pick(rng, KEYWORDS_BOX);
      s.overflowWrap = pick(rng, KEYWORDS_BOX);
      s.textAlign = pick(rng, KEYWORDS_BOX);
      s.textTransform = pick(rng, KEYWORDS_BOX);
    } else if (kind === 1) {
      s.borderWidths = [1, 0, 2, 3];
      s.paddingWidths = [4, 5];
      s.borderColor = pick(rng, COLORS);
      s.bgColor = pick(rng, COLORS);
      s.borderStyle = pick(rng, ['solid', 'dashed', 'dotted', 'none', 'bogus', 2]);
      s.radius = pick(rng, [4, [1, 2, 3, 4], '4px', [2, 3]]);
      s.borderRadius = pick(rng, ['50%', '1em 2em', '0']);
      s.opacity = pick(rng, [0.5, 0.1, 1, 0.25]);
      s.zIndex = pick(rng, [2, -1, 0]);
    } else if (kind === 2) {
      s.textDecoration = pick(rng, [
        'underline #ff8800 2px', 'underline solid 3px color-mix(in srgb, red 25%, blue 75%)',
        'line-through overline', 'none', 'underline 1.5em', 'underline currentColor',
        'text-decoration-line: underline; text-decoration-color: red; text-decoration-thickness: 2px',
        'underline !important', 'overline dashed #00ff00 0.5em', 'blink underline',
      ]);
      s.textDecorationThickness = pick(rng, ['2px', 'auto', 'from-font', '0.1em', 3]);
      s.textUnderlineOffset = pick(rng, ['0.5em', 'auto', '-2px', 4]);
      s.fontSize = 16;
      s.color = pick(rng, COLORS);
    } else if (kind === 3) {
      s.selectionStyle = pick(rng, [
        { backgroundColor: '#ff8800', color: 'red' }, 'background-color: rgb(10, 20, 30); color: goldenrod',
        'currentColor', { backgroundColor: 'invalid' }, null,
      ]);
      s.textShadow = pick(rng, SHADOWS);
      s.overflowX = pick(rng, ['hidden', 'visible', 'auto', 'scroll']);
      s.visibility = pick(rng, ['hidden', 'visible', 1]);
      s.display = pick(rng, ['block', 'flex', 'none', 'inline', 2]);
    } else if (kind === 4) {
      s.fontFamilyList = pick(rng, [['Arial', '  ', 'serif'], ['  Georgia  '], [], ['x', 5, 'y']]);
      s.fontFamilyCss = pick(rng, FONTS);
      s.fontVariantNumeric = pick(rng, [['tabular-nums'], ['ordinal', 7, ' slashed-zero '], ['normal'], []]);
      s.objectFit = pick(rng, ['cover', 'scale-down', 'bad', null]);
      s.objectPosition = pick(rng, ['center', 'left 10px top 20%', { x: 1, y: 2 }]);
      s.mixBlendMode = pick(rng, ['multiply', 'NORMAL', 'bogus']);
      s.isolation = pick(rng, ['isolate', 'AUTO', 'bogus']);
      s.backgroundClip = pick(rng, ['text', 'border-box', 'bad']);
      s.transform = pick(rng, [[1, 0, 0, 1, 2, 3], 'matrix(1,0,0,1,2,3)', { a: 1, d: 1 }]);
      s.animation = pick(rng, ['fade 1s linear', 5]);
    } else {
      s.animationPlayState = pick(rng, ['running', 'paused']);
      s.animations = [{ name: 'fade' }];
      s.transitions = [{ property: 'opacity' }];
      s.animationCreatedAtMs = pick(rng, [12, '7', null]);
      s.createdAtMs = pick(rng, [3, undefined]);
      s.animationStartAtMs = 0;
      s.transformOrigin = pick(rng, ['center', 'left top', '10px 20%', { x: 1, y: 2, z: 3 }, [1, 2]]);
      s.textOverflow = pick(rng, ['ellipsis', 'clip', 'ellipsis !important', 'text-overflow: ellipsis', 'bad']);
    }
    plainStyles.push(s);
  }

  const extrasList = [];
  for (let i = 0; i < 48; i += 1) {
    const e = {};
    const kind = i % 6;
    if (kind === 0) {
      e.fontStyle = pick(rng, FONT_STYLES);
      e.whiteSpace = pick(rng, KEYWORDS_BOX);
      e.wordBreak = pick(rng, KEYWORDS_BOX);
      e.overflowWrap = pick(rng, KEYWORDS_BOX);
    } else if (kind === 1) {
      e.textDecoration = pick(rng, ['underline #ff8800 2px', { lines: ['underline'], color: 'red', thickness: '2px' }, 'overline dashed 1em', undefined]);
      e.selectionStyle = pick(rng, [{ backgroundColor: '#ff8800' }, 'color: red', undefined]);
    } else if (kind === 2) {
      e.filter = pick(rng, [[{ fn: 'blur', px: 2 }], [{ type: 'blur', value: 3 }], [], 'bad']);
      e.backdropFilter = pick(rng, [[{ type: 'blur', value: 2 }], []]);
      e.objectFit = pick(rng, ['cover', 'fill', 'contain']);
      e.objectPosition = pick(rng, ['10px 20px', { x: 1 }]);
    } else if (kind === 3) {
      e.clipPath = pick(rng, [{ kind: 'inset' }, { type: 'circle' }, null]);
      e.resolvedClipPath = { k: 1 };
      e.clipBox = { x: 0 };
      e.transformOrigin = pick(rng, ['center', { x: 1, y: 2 }]);
      e.backgroundLayers = [{ type: 'gradient' }];
      e.textGradient = { angle: 90 };
    } else if (kind === 4) {
      e.textShadow = pick(rng, SHADOWS);
      e.textStroke = pick(rng, [{ width: 1, color: [1, 1, 1, 1] }, { width: 0, color: [1, 0, 0, 1] }, null]);
      e.textFillColor = pick(rng, [[1, 1, 1, 1], 'red', null]);
      e.fontVariantNumeric = pick(rng, [['ordinal'], ['normal'], [7]]);
      e.backgroundClip = pick(rng, ['text', 'bad']);
    } else {
      e.animation = pick(rng, ['spin 1s linear', 5]);
      e.transition = pick(rng, ['opacity 1s', null]);
      e.mixBlendMode = pick(rng, ['multiply', undefined]);
      e['isolation'] = pick(rng, ['isolate', undefined]);
      e.textOverflow = pick(rng, ['ellipsis', 'clip', undefined]);
    }
    extrasList.push(e);
  }

  const runsList = [];
  for (let i = 0; i < 48; i += 1) {
    const kind = i % 4;
    if (kind === 0) {
      const lines = [];
      const lineCount = 1 + (i % 3);
      for (let l = 0; l < lineCount; l += 1) {
        const glyphs = [];
        const gc = 1 + ((i + l) % 4);
        for (let g = 0; g < gc; g += 1) {
          const char = pick(rng, ['A', 'B', ' ', '\n', '中', undefined]);
          glyphs.push({
            x: g * 7,
            advancePx: pick(rng, [6, 7.5, 0, undefined]),
            w: 6,
            h: pick(rng, [12, 0, undefined]),
            char,
            codePoint: g === 0 ? pick(rng, [undefined, 65, '66', NaN]) : undefined,
            uvs: pick(rng, [[0, 0, 1, 1], undefined, [0, 0, 0.5, 0.5]]),
            pageIndex: pick(rng, [0, 1, undefined]),
            color: pick(rng, [[1, 0, 0, 1], undefined, [0.1, 0.2, 0.3, 0.4]]),
            hidden: pick(rng, [false, false, true]),
            collapsed: pick(rng, [false, false, false, true]),
            selected: pick(rng, [undefined, true, false, 'true']),
          });
        }
        lines.push({
          y: l * 14,
          height: pick(rng, [14, 0, undefined]),
          glyphs,
          selection: pick(rng, [undefined, [0, 1], { start: 0, end: 2 }, true]),
          page: pick(rng, [undefined, 0]),
        });
      }
      runsList.push({
        lines,
        rect: { x: 0, y: 0, w: 40, h: 30 },
        text: pick(rng, ['AB', undefined]),
        color: pick(rng, [undefined, 'red', [1, 0, 0, 1]]),
        selectionRange: pick(rng, [undefined, { start: 0, end: 1 }]),
        selected: pick(rng, [undefined, true]),
      });
    } else if (kind === 1) {
      runsList.push({
        runs: [
          {
            text: 'Hello',
            rect: { x: 1, y: 2, w: 30, h: 14 },
            color: [0.2, 0.3, 0.4, 1],
            glyphs: [
              { rect: [1, 2, 6, 12], uvs: [0, 0, 1, 1], textureRef: 0, char: 'H', selected: pick(rng, [undefined, true]) },
              { rect: [7, 2, 6, 12], uvs: [0, 0, 1, 1], textureRef: 1, char: 'i', selection: pick(rng, [undefined, [0, 1], 'false']) },
            ],
            textFillColor: pick(rng, [undefined, [1, 1, 1, 1]]),
            textStroke: pick(rng, [undefined, { width: 1, color: [0, 0, 0, 1] }]),
            textDecoration: pick(rng, [undefined, 'underline', { lines: ['line-through'], style: 'solid', color: [1, 0, 0, 1] }]),
            selectionRanges: pick(rng, [undefined, [[0, 1], { start: 1, end: 2 }]]),
            glyphCount: pick(rng, [undefined, 2, 5]),
          },
        ],
      });
    } else if (kind === 2) {
      runsList.push([
        { rect: [0, 0, 10, 12], uvs: [0, 0, 1, 1], textureRef: 0, char: 'X', codePoint: 88 },
        { rect: { x: 10, y: 0, w: 10, h: 12 }, glyphUvs: [0, 0, 1, 1], page: 0, char: 'Y' },
      ]);
    } else {
      runsList.push(pick(rng, [
        'plain text',
        { text: 'raw', rect: { x: 0, y: 0, w: 20, h: 10 }, glyphs: [{ rect: [0, 0, 5, 10], uvs: [0, 0, 1, 1], textureRef: 0, codePoint: 65 }] },
        { runs: [{ text: 'with lines', rect: { x: 0, y: 0, w: 20, h: 12 }, lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 5, char: 'Z', uvs: [0, 0, 1, 1], pageIndex: 0 }] }] }] },
        { runs: ['str-run', { text: 'second', rect: { x: 0, y: 0, w: 10, h: 10 } }] },
      ]));
    }
  }
  const runFallbacks = runsList.map((_, i) => (i % 3 === 0 ? { x: 5, y: 7, w: 100, h: 60 } : (i % 3 === 1 ? { x: 0, y: 0, w: 20, h: 14 } : null)));

  const decorations = [];
  for (let i = 0; i < 48; i += 1) {
    const kind = i % 5;
    let raw;
    if (kind === 0) raw = `${pick(rng, ['underline', 'overline', 'line-through', 'blink', 'none', 'underline overline'])} ${pick(rng, COLORS)} ${pick(rng, LENGTHS)}`;
    else if (kind === 1) raw = `text-decoration: ${pick(rng, ['underline', 'none', 'overline dashed', 'line-through wavy'])}; text-decoration-color: ${pick(rng, COLORS)}; text-underline-offset: ${pick(rng, LENGTHS)}`;
    else if (kind === 2) raw = { lines: pick(rng, [['underline'], ['overline', 'line-through'], ['blink']]), textDecorationColor: pick(rng, COLORS), textDecorationThickness: pick(rng, LENGTHS), textUnderlineOffset: pick(rng, LENGTHS) };
    else if (kind === 3) raw = { textDecorationLine: pick(rng, ['underline', 'none', 'underline overline']), textDecorationStyle: pick(rng, ['solid', 'wavy', 'bad']), textDecorationColor: pick(rng, COLORS), ...(i % 2 ? { color: pick(rng, COLORS) } : {}) };
    else raw = pick(rng, ['underline currentColor 2px', 'underline 1.5em #ff8800', 'underline solid 2px red !important', 'initial', 'inherit', '', null]);
    decorations.push({
      raw,
      options: {
        fontSize: pick(rng, [16, 20, 10, undefined]),
        rootFontSize: pick(rng, [16, 10, undefined]),
        currentColor: pick(rng, [[0.1, 0.2, 0.3, 1], undefined, [0.5, 0.5, 0.5, 0.5]]),
      },
    });
  }

  const selections = [];
  for (let i = 0; i < 24; i += 1) {
    const kind = i % 3;
    let raw;
    if (kind === 0) raw = `background-color: ${pick(rng, COLORS)}; color: ${pick(rng, COLORS)}`;
    else if (kind === 1) raw = { backgroundColor: pick(rng, COLORS), color: pick(rng, COLORS), selectionStyle: i % 2 ? { backgroundColor: pick(rng, COLORS) } : undefined };
    else raw = pick(rng, [{ backgroundColor: 'currentColor' }, { color: pick(rng, COLORS) }, 'color: currentColor', null]);
    selections.push({ raw, options: pick(rng, [{ currentColor: [0.1, 0.2, 0.3, 1] }, {}]) });
  }

  const v2Rows = [];
  for (let i = 0; i < 24; i += 1) {
    const row = encodeStyleRecordV2({});
    row[STYLE_V2_WORD.DISPLAY] = pick(rng, [0, 1, 2, 4]);
    v2Rows.push(row);
  }

  return { plainStyles, extrasList, runsList, runFallbacks, decorations, selections, v2Rows };
}

function hashShort(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function evaluateCorpus(corpus) {
  const sequence = [];
  const spyExports = makeSpyExports(sequence);
  const adapter = createValueCoreAdapter({ exports: spyExports, memory: realExports.memory });
  const groups = {};
  const totals = {};
  const q = (value) => JSON.stringify(value === undefined ? '<undefined>' : value);

  function runGroup(name, items, invoke) {
    const hashes = [];
    const counts = {};
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      sequence.length = 0;
      let out;
      let threw = null;
      try {
        out = invoke(item, i);
      } catch (error) {
        threw = `${error && error.name}:${error && error.code ? error.code : ''}:${error && error.message ? error.message : String(error)}`;
      }
      const seqText = sequence.join(',');
      for (const key of sequence) counts[key] = (counts[key] || 0) + 1;
      hashes.push(hashShort(`${q(out)}\n${threw === null ? '' : threw}\n${seqText}`));
    }
    groups[name] = hashes;
    totals[name] = counts;
  }

  setValueCoreAdapterProvider(adapter);
  try {
    runGroup('plainStyle', corpus.plainStyles, (s, i) => normalizeStyle(s));
    runGroup('plainStyleExtras', corpus.plainStyles, (s, i) => normalizeStyle(s, undefined, corpus.extrasList[i], undefined));
    runGroup('defaultExtras', corpus.extrasList, (e) => normalizeStyle(null, undefined, e));
    runGroup('emptyStyleExtras', corpus.extrasList, (e) => normalizeStyle({}, undefined, e));
    runGroup('v2Row', corpus.v2Rows, (row) => normalizeStyle(null, undefined, undefined, { words: row, tables: null }));
    runGroup('v2RowExtras', corpus.v2Rows, (row, i) => normalizeStyle(row, undefined, corpus.extrasList[i], { words: row, tables: null }));
    runGroup('v2HostExtras', corpus.extrasList, (e, i) => {
      const style = {
        fontSize: 16, color: [0.2, 0.2, 0.2, 1], filter: [], backdropFilter: [], clipPath: null,
        textStroke: null, textDecoration: null, selectionStyle: null, ...(i % 3 === 0 ? { filter: [{ fn: 'blur', px: 1 }] } : {}),
      };
      const words = new Uint32Array(128);
      if (i % 2 === 0) words[37] = 1;
      return mergeV2HostExtrasFields(style, e, words);
    });
    runGroup('textRuns', corpus.runsList, (raw, i) => normalizeTextRuns({ textContent: 'TXT' }, raw, corpus.runFallbacks[i]));
    runGroup('textDecoration', corpus.decorations, (d) => normalizeTextDecoration(d.raw, d.options));
    runGroup('selectionStyle', corpus.selections, (s) => normalizeSelectionStyle(s.raw, s.options));
    runGroup('shadowLayers', SHADOWS, (t) => normalizeTextShadowLayers(t));
    runGroup('shadowPct', SHADOWS, (t) => shadowHasPercentageLength(t));
    runGroup('boxRadii', ['10px', '1em 2rem', 'calc(10px + 5px)', '25% / 50%', '10% 20% 30% 40%', '0', 'bad'], (raw) => resolveBoxRadii({ radiusRaw: raw }, { w: 200, h: 100 }, { parentFontSize: 20, rootFontSize: 10 }));
    runGroup('misc', SHADOWS, (t, i) => ({
      stroke: normalizeTextStrokeRecord(i % 2 ? { width: 2, color: 'red' } : { width: 1, color: [1, 0, 0, 1] }),
      fill: normalizeTextFillColor(pick(makeRng(i + 1), COLORS)),
      overflow: normalizeTextOverflow(pick(makeRng(i + 7), ['ellipsis', 'clip !important', 'text-overflow: clip; color: red', 'bad'])),
      origin: normalizeTransformOriginRecord(pick(makeRng(i + 3), ['center', 'left top', '10px 20%', { x: 1, y: 2, z: 3 }, [1, 2], 'top'])),
      boxes: normalizeBoxExtras({ objectFit: 'cover', clipPath: { kind: 'inset' }, filter: [{ type: 'blur', value: 2 }] }),
      shadows: normalizeBoxShadows(i % 2 ? { boxShadow: [{ x: 1, y: 2, blur: 3, color: [0, 0, 0, 0.5] }], textShadow: [{ x: 1 }] } : [1, 2, 3, 4, [0, 0, 0, 1]]),
      defaults: defaultNormalizedStyle(),
    }));
  } finally {
    setValueCoreAdapterProvider(INITIAL_PROVIDER);
  }
  return { groups, totals };
}

const BASELINE = {"groups":{"plainStyle":["e6678f9ba74f","0c95b86e4956","b03e500c7221","762120657d83","02f29ba4bcb0","751d57a5e72b","6aca65b79061","f0ce39887cf5","2742abb55e8e","e86c2e958326","667afb9f53be","610e456a16b0","675c0194e39f","517b6ad1f687","b5c9cd9fc866","bf2f09413dc1","b5db7682081a","7f24ade0a64c","a2a524d47a64","7ee9dbb84209","e93edff3565d","4d0b04fc2f9b","8981b073511f","346266d7e23a","aa79c1259294","539db6da1ccb","b1482fab1564","79ea632a2391","4c30827be38a","550bcf05c4c5","ad9351508fe7","06f7b442ef71","99b4b5c43747","5502ddfbc8e4","75d8ebd42fc3","b7e0b2b9d5db","b431eddd9d04","ff41c9e3626f","f494f573ce3c","cbf7be2849be","595c866457e8","bdd81b2512a8","cf2b76e998c6","a73422b9f119","2a15b7fcba1e","4ca997613905","594c803754b4","c183b30cd843"],"plainStyleExtras":["9d4f406606d9","0c95b86e4956","6f5df6a79232","8367bc3f75fa","737378a1dee1","73b7257b46d2","4d2b330eb6f1","12cfffb188c6","2a50556e9714","24bc1403c250","667afb9f53be","c21ccebdf5f6","c994a9035ac4","f17a3260cad8","2fbb94611533","1b47c8aceb4c","5d9011969a52","2e82f9612fc5","1c6a055eec61","9ae0973d3856","9f4cbf225afc","1c116617cd3f","e887e9b48f54","7b8bddfa0dfa","1493b63f951e","88c16af8c6f0","b2a921186e87","96f991cb8b65","23eeba88d752","242ec30634d7","74c37cfcfc5b","4a3fa06b6e38","610eb05eac2f","ea3ab235d4a7","c28e83e6f7b6","b15ea2c6d713","7845a1328905","e52db6e9a676","ba596fd09162","5c6bef6cf616","c7f5a7fa0718","9f52ccba6fbf","5a1c26ee3646","dfc92a8ca09b","9f2a0e3417de","ddefa2dd8f0f","594c803754b4","efb09a67e5b3"],"defaultExtras":["3bea8d4d2c2b","385290a95534","6bc6f177c917","a2a577e24377","ac9a5e359e58","d7858a39e034","71cd096db27b","e3540ea89812","7941f9b5e818","3f023fea6fe1","f2971aca60ce","1aea4addfb94","18ec4774d811","2173c11c2356","3a7500896f58","3f023fea6fe1","b8cee1cd5210","d7858a39e034","4a1d185532ac","e3540ea89812","2008cfa9f897","60aa1ae3f08a","a4bdc298ea11","fcef6bb75003","4a1d185532ac","113e886b0229","481047f2b68b","3f023fea6fe1","ec395881dffe","8b312dce4879","4a1d185532ac","2173c11c2356","04ea516b9533","eaacf7be2d9c","25324e94fbeb","62c715160386","4a1d185532ac","4fbf65dc4bd4","cac3b06c86ed","60aa1ae3f08a","00b2ae16db62","21d6748f64d3","18ec4774d811","ccdbd6b26f2d","3aebc745195d","eaacf7be2d9c","322ee863a9bc","2c85f80b5ecb"],"emptyStyleExtras":["8d0e0bcfae81","d2636b2587a2","3b1e85c62be7","d3ec26bf7c83","706f4fc7cf35","650c1ee7ac07","4ffb5b69b382","58bef8ab985f","7dad1067c2aa","bdb8cba62661","889953973bc3","b154cfa9394f","639aa4d36392","2d5f94df0d02","bd4b175eb5e5","bdb8cba62661","06cb3ddedf0b","650c1ee7ac07","85423fd9ab9b","58bef8ab985f","1cffdfae6268","03efadb3c21c","43f9f09247d1","4f611b4b25fa","85423fd9ab9b","845387a5186f","e451670ab0a8","bdb8cba62661","6c8e2a543ca6","35f8a48fac2d","85423fd9ab9b","2d5f94df0d02","968a69888913","8a83c5369c75","406d304fdc9f","417414c134c8","85423fd9ab9b","fa7b394f54f7","18472b45d86b","03efadb3c21c","233ffe4e2fc7","c15b6e1e5509","639aa4d36392","33e1082beece","d2b26bcf9da1","8a83c5369c75","293106fe4acb","66ad08f88501"],"v2Row":["9a2da383b560","9a2da383b560","fcd18d1a0c18","9a2da383b560","fcd18d1a0c18","fcd18d1a0c18","b41f892f13b2","fcd18d1a0c18","b41f892f13b2","fcd18d1a0c18","9a2da383b560","9a2da383b560","9a2da383b560","9a2da383b560","fcd18d1a0c18","fcd18d1a0c18","9a2da383b560","fcd18d1a0c18","b41f892f13b2","9a2da383b560","b41f892f13b2","9a2da383b560","9a2da383b560","b41f892f13b2"],"v2RowExtras":["9a2da383b560","9a2da383b560","fcd18d1a0c18","9a2da383b560","fcd18d1a0c18","fcd18d1a0c18","b41f892f13b2","fcd18d1a0c18","b41f892f13b2","fcd18d1a0c18","9a2da383b560","9a2da383b560","9a2da383b560","9a2da383b560","fcd18d1a0c18","fcd18d1a0c18","9a2da383b560","fcd18d1a0c18","b41f892f13b2","9a2da383b560","b41f892f13b2","9a2da383b560","9a2da383b560","b41f892f13b2"],"v2HostExtras":["86d73ee11ca6","34a82691da81","197ca92b2d12","7ee9403562fc","34a82691da81","34a82691da81","86d73ee11ca6","b08f924ff76c","dcc487bc01b7","622b79c57326","34a82691da81","34a82691da81","86d73ee11ca6","ab02f861998e","e8a3b1b39dc1","622b79c57326","34a82691da81","34a82691da81","86d73ee11ca6","b08f924ff76c","197ca92b2d12","86d73ee11ca6","34a82691da81","34a82691da81","86d73ee11ca6","da08e827a830","e8a3b1b39dc1","622b79c57326","dc86f6f3fb2a","34a82691da81","86d73ee11ca6","ab02f861998e","affaf8c180f2","86d73ee11ca6","dc86f6f3fb2a","34a82691da81","86d73ee11ca6","297dd7b808f4","34a82691da81","86d73ee11ca6","34a82691da81","34a82691da81","86d73ee11ca6","a3444fc934d1","8e70be89cebd","86d73ee11ca6","34a82691da81","34a82691da81"],"textRuns":["5239a7754876","78394e7d05ec","4c36d5512f9b","7a291f5e05a6","5239a7754876","cdefb0e0c70a","4c36d5512f9b","4d00c74cb772","5239a7754876","4ea7fc26a64a","4c36d5512f9b","9b65fcc170fd","46211236bd59","9f17fdc16902","4c36d5512f9b","7a291f5e05a6","5239a7754876","217f8feee101","4c36d5512f9b","9b65fcc170fd","fb6d9eb93a49","81e8898551cf","4c36d5512f9b","5136f66f1a08","5239a7754876","10cea226f55a","4c36d5512f9b","250d245cbefa","eba705cbaad2","d968ef102a54","4c36d5512f9b","5f46c554af5b","fb6d9eb93a49","cb4f62d4f344","4c36d5512f9b","9b65fcc170fd","5239a7754876","a25397ae8ae4","4c36d5512f9b","7a291f5e05a6","5865c88dd83f","00dc4dcb7a24","4c36d5512f9b","5f46c554af5b","b79304eb6ae9","d6b16e428360","4c36d5512f9b","5239a7754876"],"textDecoration":["ba5e267152ad","bcb190b5d9b1","952e61bf2cdc","7e2be7903cbb","d08e54f6aa60","d08e54f6aa60","0dfff843cf03","c63cef124055","d08e54f6aa60","6dcb69b5244e","9e6a57802d35","e2558e004a92","6733a7adbba5","fe6c898d6d62","cb6ca16d9cda","adb8004ea261","281a548737fe","bce94a4ddad9","60ba01323503","d08e54f6aa60","d1753e5f0859","1b5ce12d3313","baa1607f0c2c","5fd98df3ccf8","77111e837bb0","d08e54f6aa60","dc6a550806fa","ad073b413965","fe6c898d6d62","d08e54f6aa60","d08e54f6aa60","281a548737fe","b5cbc8005fdd","dbb1f2ac1ae5","6dcb69b5244e","7ff0dd318053","bea4c862bfea","ec1996d3a7d7","e9f837426aff","d08e54f6aa60","b94dd6c05740","0785a0a2f7fa","97faee0bad25","5fd98df3ccf8","d08e54f6aa60","66a6b0c86ac7","fd49c1e7b992","3a73411b656d"],"selectionStyle":["d0a00908b909","5f4fbe246212","d08e54f6aa60","b0f735107957","f0c10ef177c7","d08e54f6aa60","6f2d713a6e5f","8c04e603c5df","d08e54f6aa60","7501643783b6","57671cc99070","5ef2fc0bef79","78027d55fafc","f5d51f9aff6f","d08e54f6aa60","72c5e7863b5b","b72c428920a7","d08e54f6aa60","fb3632d053ac","8c04e603c5df","d08e54f6aa60","6242adf74706","c87c78143499","d08e54f6aa60"],"shadowLayers":["2137007e3491","d6dfa3f8dbd7","e6dce465be8f","5239a7754876","5239a7754876","5239a7754876","5239a7754876","7dfdeab2e43c","248d739f98dc","7c1491ca305c","5239a7754876","3982f93ccfee","5239a7754876","6236fa290716","3036f2248b51"],"shadowPct":["9b6dfe82deb7","7f42f3f74714","9b6dfe82deb7","3ac5a8eae929","3ac5a8eae929","3ac5a8eae929","6a1b6c94b811","8153cf075f44","a89833efafe2","ed8d8b48dce3","762415738089","545c78dcd181","9b6dfe82deb7","6ff28f2cec59","1151eaf64433"],"boxRadii":["7b121f7e8465","56e4809fe25f","ef8d4ce2ac96","f44cef9228ae","6afbb0100a1c","8b144f02f52f","babab5407ee1"],"misc":["ba09df1be530","84e498da998e","ba09df1be530","2ff239d2ced1","ec6d3315edec","48466a7762e4","dd269765bb9b","2ff239d2ced1","29537edce515","8dd325e4dd71","37efb3a9da82","61c9078ea047","736443e71c9a","b5fd83f144e5","0ddc338e72ca"]},"totals":{"plainStyle":{"air_style_value_parse_color":21,"air_style_value_error_code":67,"air_style_value_result_count":54,"air_style_value_result_stride":54,"air_style_value_result_ptr":54,"air_style_value_text_ptr":54,"air_style_value_text_len":54,"air_style_value_parse_length":31,"air_style_value_resolve_length":11,"air_style_value_parse_shadow_list":4},"plainStyleExtras":{"air_style_value_parse_font_style":8,"air_style_value_error_code":92,"air_style_value_result_count":72,"air_style_value_result_stride":72,"air_style_value_result_ptr":72,"air_style_value_text_ptr":72,"air_style_value_text_len":72,"air_style_value_parse_color":32,"air_style_value_parse_length":34,"air_style_value_resolve_length":14,"air_style_value_parse_shadow_list":4},"defaultExtras":{"air_style_value_parse_font_style":8,"air_style_value_error_code":25,"air_style_value_result_count":18,"air_style_value_result_stride":18,"air_style_value_result_ptr":18,"air_style_value_text_ptr":18,"air_style_value_text_len":18,"air_style_value_parse_color":11,"air_style_value_parse_length":3,"air_style_value_resolve_length":3},"emptyStyleExtras":{"air_style_value_parse_font_style":8,"air_style_value_error_code":25,"air_style_value_result_count":18,"air_style_value_result_stride":18,"air_style_value_result_ptr":18,"air_style_value_text_ptr":18,"air_style_value_text_len":18,"air_style_value_parse_color":11,"air_style_value_parse_length":3,"air_style_value_resolve_length":3},"v2Row":{},"v2RowExtras":{},"v2HostExtras":{"air_style_value_parse_color":11,"air_style_value_error_code":17,"air_style_value_result_count":15,"air_style_value_result_stride":15,"air_style_value_result_ptr":15,"air_style_value_text_ptr":15,"air_style_value_text_len":15,"air_style_value_parse_length":3,"air_style_value_resolve_length":3},"textRuns":{},"textDecoration":{"air_style_value_parse_color":57,"air_style_value_error_code":131,"air_style_value_parse_length":39,"air_style_value_result_count":116,"air_style_value_result_stride":116,"air_style_value_result_ptr":116,"air_style_value_text_ptr":116,"air_style_value_text_len":116,"air_style_value_resolve_length":35},"selectionStyle":{"air_style_value_parse_color":26,"air_style_value_error_code":26,"air_style_value_result_count":26,"air_style_value_result_stride":26,"air_style_value_result_ptr":26,"air_style_value_text_ptr":26,"air_style_value_text_len":26},"shadowLayers":{"air_style_value_parse_shadow_list":9,"air_style_value_error_code":48,"air_style_value_result_count":36,"air_style_value_result_stride":36,"air_style_value_result_ptr":36,"air_style_value_text_ptr":36,"air_style_value_text_len":36,"air_style_value_parse_length":39},"shadowPct":{"air_style_value_parse_length":50,"air_style_value_error_code":50,"air_style_value_result_count":35,"air_style_value_result_stride":35,"air_style_value_result_ptr":35,"air_style_value_text_ptr":35,"air_style_value_text_len":35},"boxRadii":{"air_style_value_parse_length":42,"air_style_value_error_code":82,"air_style_value_result_count":80,"air_style_value_result_stride":80,"air_style_value_result_ptr":80,"air_style_value_text_ptr":80,"air_style_value_text_len":80,"air_style_value_resolve_length":40},"misc":{}}};
const result = evaluateCorpus(buildCorpus());

test('differential fuzz: optimized inner helpers reproduce baseline JSON output and value-core call sequence', () => {
  for (const name of Object.keys(BASELINE.groups)) {
    assert.ok(Array.isArray(result.groups[name]), 'group ' + name + ' present');
    assert.equal(result.groups[name].length, BASELINE.groups[name].length, 'group ' + name + ' length');
    for (let i = 0; i < BASELINE.groups[name].length; i += 1) {
      assert.equal(
        result.groups[name][i],
        BASELINE.groups[name][i],
        'group ' + name + ' case ' + i + ': output or kernel call sequence drifted from baseline',
      );
    }
  }
  assert.deepEqual(result.totals, BASELINE.totals, 'per-export value-core call totals unchanged');
});

test('pure helper caches never alias mutable return values and preserve exact key order', () => {
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: realExports, memory: realExports.memory }));
  try {
    const layer = { x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] };
    const a = normalizeStyle({ textShadow: [layer] });
    a.textShadowRef[0].x = 99;
    a.textShadowRef[0].color[0] = 0;
    const b = normalizeStyle({ textShadow: [layer] });
    assert.deepEqual(b.textShadowRef, [{ x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] }]);

    const s1 = normalizeStyle({ borderWidths: 2, fontWeight: ' 700 ', lineHeight: ' 24PX ' });
    s1.borderWidths[0] = 55;
    s1.color[0] = 0.5;
    const s2 = normalizeStyle({ borderWidths: 2, fontWeight: ' 700 ', lineHeight: ' 24PX ' });
    assert.deepEqual(s2.borderWidths, [2, 2, 2, 2]);
    assert.deepEqual(s2.color, [0, 0, 0, 1]);
    assert.equal(s2.fontWeight, 700);
    assert.equal(s2.lineHeight, 24);

    const r1 = normalizeTextRuns({ textContent: 'AB' }, { lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 6, char: 'A', uvs: [0, 0, 1, 1], pageIndex: 0 }] }] }, { x: 0, y: 0, w: 20, h: 12 });
    assert.equal(r1.length, 1);
    assert.equal(r1[0].glyphCount, 1);
    assert.deepEqual(r1[0].glyphs[0].rect, { x: 0, y: 0, w: 6, h: 12 });
  } finally {
    setValueCoreAdapterProvider(INITIAL_PROVIDER);
  }
});

test('module source stays pure LF with no node: imports and exports unchanged', async () => {
  const source = readFileSync(new URL('../../src/air-runtime/render-plan-style.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false);
  assert.equal(/\bfrom\s+['"]node:/.test(source), false);
  const mod = await import('../../src/air-runtime/render-plan-style.mjs');
  assert.ok(Object.keys(mod).length === 51, 'expected 51 exports, got ' + Object.keys(mod).length);
});

test('tuple shadow layer color cache never conflates alpha, A or alpha fallbacks with default alpha', () => {
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: realExports, memory: realExports.memory }));
  try {
    const seqA1 = normalizeTextShadowLayers([[1, 2, 3, 0, { r: 0.5, g: 0.2, b: 0.1, alpha: 0.25 }]]);
    const seqA2 = normalizeTextShadowLayers([[1, 2, 3, 0, { r: 0.5, g: 0.2, b: 0.1 }]]);
    assert.deepEqual(seqA1, [{ x: 1, y: 2, blur: 3, color: [0.5, 0.2, 0.1, 0.25] }]);
    assert.deepEqual(seqA2, [{ x: 1, y: 2, blur: 3, color: [0.5, 0.2, 0.1, 1] }]);

    const seqB1 = normalizeTextShadowLayers([[4, 5, 6, 0, { r: 1, g: 0, b: 0, A: 0 }]]);
    const seqB2 = normalizeTextShadowLayers([[4, 5, 6, 0, { r: 1, g: 0, b: 0 }]]);
    assert.deepEqual(seqB1, []);
    assert.deepEqual(seqB2, [{ x: 4, y: 5, blur: 6, color: [1, 0, 0, 1] }]);

    const seqC1 = normalizeTextShadowLayers([[7, 8, 9, 0, { r: 0.25, g: 0.5, b: 0.75, a: 0 }]]);
    const seqC2 = normalizeTextShadowLayers([[7, 8, 9, 0, { r: 0.25, g: 0.5, b: 0.75, alpha: 0.5 }]]);
    assert.deepEqual(seqC1, []);
    assert.deepEqual(seqC2, [{ x: 7, y: 8, blur: 9, color: [0.25, 0.5, 0.75, 0.5] }]);
  } finally {
    setValueCoreAdapterProvider(INITIAL_PROVIDER);
  }
});
