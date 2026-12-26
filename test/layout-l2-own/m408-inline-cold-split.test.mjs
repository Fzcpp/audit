// M408: inline_fill_entries cold-branch splits (M399 plan applied on the M396 base)
// must keep inline layout semantics, warm delta results and 241-node FULL output
// bit-identical to the M396 baseline artifact (519,216 B / sha256 5cd5d932...b774).
// Fixture hashes below were captured from that base artifact before this change;
// every test passes on both the M396 base and the M408 wasm. The artifact pin test
// tracks the current committed artifact (M426 supersedes the M415 525,973 B /
// ca7b037c...57a2 and M408 520,139 B / 3d78f8f8...6427 artifacts), because the test
// reads the single committed crates/audit-layout-kernel/dist wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import {
  VIEWPORT,
  makeFixedTextProvider,
  readOwnWasm,
} from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const M408_SHA = '3d78f8f857046ab132ea5ced208a98df832663e1ae545409a1507b9a67406427';
const M415_SHA = 'ca7b037ceca2ab8330c0b81d2c4d7e79bffc5e4c2f14bba6cc3f0fa304da57a2';
const M426_SIZE = 525926;
const M426_SHA = '6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a';
const WASM_BUDGET = 584723;
const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

const FIXTURE_HASHES = {
  engWrap: [
    '829069bfc42bb494ce3277eb03b23d84c225b616db3d3fb687ca974f7afaf1a7',
    '14d300a1dcd1a4e33913b36477afd009dc22d1e1d804a71a7909d5882490d54e',
    'e1d823a2cec92df06afcc11cd45386d0c6bacd49918a3db2406f10f278eeb191',
  ],
  zhWrap: [
    '89323f516aa4beddfb8c43cac7128fba0bbffef1de15a750d1a06f3cee049049',
    'f756b1518ae66501fc7e9842dae1d4080f478d6ac82f306e5867e481368a46d9',
    '624ae3e12e88ef1eddda6c157ab408ed1409c91cace821b918c6f3e69b0734f0',
  ],
  preText: [
    '54af062247341f97ca6bb4fda98218676738e49e63f61181499ff0771814dae8',
    'ecff44585109c5d4f02c67ea22e90cc6320602b4f4e2c6aabff68a1d7ed21263',
    '2c610f0aee2e4a3575ebcf93ef2302ff4a181123ea9c91c4f90bd4fc39977433',
  ],
  preWrap: [
    'bd56338479058ae0430e5e128012607a9cdf737af1beaea38dff6089b23a9bfb',
    '6ee4b0675a428dc6d987c0ce73f53de01de8d55fb1df9f60ecdcb30e95f1bd53',
    'f7fa13f276d62cf510bb2e3fef0dfbdd297fde9c5f53b3da050798a514151e12',
  ],
  center: [
    'eb504da118552612e4ef744488e52263e4dd883b3ad41910fbd551f55a51032b',
    'f721f7de66746b71923b6c1a4b28290657b4501bec73aa9475d08eab892cd87b',
    'f721f7de66746b71923b6c1a4b28290657b4501bec73aa9475d08eab892cd87b',
  ],
  rightIndent: [
    'a5a4cbff4afe3116047d3ddff2adefa397b9f76505dee848aeb903f349e28f50',
    '24080fad308eb123ee25e83d8e0f1825b3528c11446e11c9ac4343239a4e1a06',
    '24080fad308eb123ee25e83d8e0f1825b3528c11446e11c9ac4343239a4e1a06',
  ],
  nowrapCenter: [
    'b59d28f30b29cdaf0ad079a3654bc1605461d544a3dda14505e2f645787d7f66',
    'ffa59dec3595b2ab10cdf920b2627c58092228c376c1ccb6c1667d066fa3e7c0',
    'ffa59dec3595b2ab10cdf920b2627c58092228c376c1ccb6c1667d066fa3e7c0',
  ],
  normalLineHeight: [
    'e320af7f78180fe8fa1e85ef33b3563cc96be3ec70dfe61489e827afc6d137b4',
    '7ed9124b8ee14c48aedbb8f6606cf0175c8a2de9a0e955f3da5775b5ae7e6614',
    '10b9d9b096713df0ea1fb27962ba57b7094b5c9ae9aa1006a5595e70e79dcb61',
  ],
  factorLineHeight: [
    'da6950350146ead998f3fefe150db9264bf14decc5c5d300a321d9c11ee603bc',
    '5ede152df4a0a379e8281f0ca020b5bece986b31f5a2e62038b7bb1ccda4fd01',
    'b6edcf7ccfdf6335ec25f36b493a19da82be5f10433028d1eb9994545b1aec33',
  ],
  verticalAligns: [
    '40a9d7b7d1365afbe12cb8cba3fe2e7516a8b936db28dc608561b6107d30f986',
    '2681325e6f42d044e109ae5a1c9ae999b64df96d5804cd5b5ba826d2af521cd1',
    'ee2a927c59d58e042baf9358bfd9478c0dc038240517db631892dc493ba40a9c',
  ],
  floats: [
    '78418fde1a0110ec820f64f808e160f5f4acbe43c48a5cc1e69c8c37f41f82d5',
    'fbbc830976a57de7999eea6d811624868c97173b158f69e1419a4c1dd0a7056d',
    '2d7badc1f3e2067eee22b53535e8852ceef4949b47a1710a252598e7831b3bf3',
  ],
  firstLine: [
    '2fc3abcbffe0f6519590512348271b97a4271080169b4cfd56a51e1c72c37cc9',
    'f09e4044cb76438f8604dc9025412c7d8818c661e48a9fcb202041375334c3b6',
    'f721f7de66746b71923b6c1a4b28290657b4501bec73aa9475d08eab892cd87b',
  ],
  firstLineZh: [
    '32b96c7192e47f1f7933b6f13e7523c75f5f19e85631ab794a4d51ba13d8c606',
    'ed0d173112e90dd109ec04a04d64aaeff2cd7f63cb15c634ede7f320dd807a43',
    '09685206ed0ee33ba027a0720e844f7664fff8f6c3bdccef9a4305db3a2204ea',
  ],
  preFirstLine: [
    '32b96c7192e47f1f7933b6f13e7523c75f5f19e85631ab794a4d51ba13d8c606',
    'ed0d173112e90dd109ec04a04d64aaeff2cd7f63cb15c634ede7f320dd807a43',
    'e1d823a2cec92df06afcc11cd45386d0c6bacd49918a3db2406f10f278eeb191',
  ],
  atomic: [
    'a0e28c82619a7b0b7a3ecd234a26b087f487b794c1451750c39ed3964756a51f',
    'b944d44667a1309856adcb28c8bd500120fa591a5329749d6f5459d6e5729571',
  ],
  mixedRuns: [
    '30b804f87ac99c127db6d879c872ddf682ba28b941abfc83cde3c210a3e09f04',
    '819c4baed79b0e0e1abd3a9b6cc004d26fb91b67155355eae015ef3752914dbd',
    '36640c6fb049d4af6e91efc7b0266621891a0f5030655ec2a096447018fc3359',
  ],
  preSpaces: [
    '31fd7e8c7442905e3f649face2250d5704586cd5143c86e182bebc8831337e53',
    '09685206ed0ee33ba027a0720e844f7664fff8f6c3bdccef9a4305db3a2204ea',
    '09685206ed0ee33ba027a0720e844f7664fff8f6c3bdccef9a4305db3a2204ea',
  ],
};
const FIXTURE_COMBINED_HASH = '2deb15408fed7bf5963123450c6739539d8036b93c03d1f38aa8dd02a6b640aa';

const f32 = (v) => Math.fround(v);
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function mkTextEntry(text, opts = {}) {
  const advances = opts.advances === undefined
    ? (opts.noAdvances ? undefined : Array.from(String(text), (ch) => (ch === ' ' ? 8 : 10)))
    : opts.advances;
  const width = opts.width !== undefined ? opts.width : (advances ? advances.reduce((a, b) => a + b, 0) : String(text).length * 10);
  const ascent = opts.ascent !== undefined ? opts.ascent : 14;
  const descent = opts.descent !== undefined ? opts.descent : 4;
  const lh = opts.normalLineHeight !== undefined ? opts.normalLineHeight : 20;
  const entry = {
    kind: 'text', width, ascent, descent, normalLineHeight: lh,
    trimWidth: opts.trimWidth !== undefined ? opts.trimWidth : width,
    strutAscent: opts.strutAscent !== undefined ? opts.strutAscent : ascent,
    text, textOffset: opts.textOffset !== undefined ? opts.textOffset : 0,
    lineAscent: opts.lineAscent !== undefined ? opts.lineAscent : ascent,
    lineBoxHeight: opts.lineBoxHeight !== undefined ? opts.lineBoxHeight : lh,
    advanceOnly: opts.advanceOnly === true,
    naturalLineHeight: opts.naturalLineHeight !== undefined ? opts.naturalLineHeight : lh,
  };
  if (advances !== undefined) entry.advances = advances;
  if (opts.firstLine !== undefined) entry.firstLine = opts.firstLine;
  return entry;
}

function mkBundle(text, inline, opts = {}) {
  const entries = inline || (text ? [mkTextEntry(text)] : []);
  const totalWidth = entries.reduce((a, e) => a + (e.kind === 'element' ? 0 : (e.width || 0)), 0);
  const ascent = opts.ascent !== undefined ? opts.ascent : 14;
  const descent = opts.descent !== undefined ? opts.descent : 4;
  const lh = opts.normalLineHeight !== undefined ? opts.normalLineHeight : 20;
  const tm = opts.textMetrics || { width: totalWidth, ascent, descent, normalLineHeight: lh, xHeight: 7, strutAscent: ascent, lineAscent: ascent, lineBoxHeight: lh };
  const fm = opts.fontMetrics || { ascent, descent, strutAscent: ascent, normalLineHeight: lh, lineAscent: ascent, lineBoxHeight: lh, primaryNormalLineHeight: lh, primaryLineAscent: ascent };
  return { text, inline: entries, textMetrics: tm, fontMetrics: fm, metricsRev: 1 };
}

function firstLineOf(text) {
  const advances = Array.from(text, (ch) => (ch === ' ' ? 8 : 10));
  const width = advances.reduce((a, b) => a + b, 0);
  return { width, ascent: 17, descent: 5, normalLineHeight: 22, trimWidth: width, strutAscent: 17, lineAscent: 17, lineBoxHeight: 28, advances };
}

// Covers every M408 cold branch:
// - pack_force_break (<br>, verticalAligns/mixedRuns)
// - pack_space_item preserve (preText/preWrap/preSpaces) and collapse (center/engWrap)
// - pack_wrap_line (all wrapping fixtures)
// - apply_edge_valign top/bottom expansion (verticalAligns vaTop 34/40px, vaBot 26px)
// - emit_space_item spanned accumulation (preWrap "three   four")
// - push_text_units_ascii_first_line (firstLine) + push_forced_break_unit with
//   first-line width tracking (preFirstLine) + firstLineZh non-ASCII (M351 path)
// - mark_space_unit (every whitespace unit) and strut_of_normal (normalLineHeight)
// - atomic / advance-only entries, floats left/right, mixed inline element runs,
//   nowrap, text-align center/right + textIndent, factor line-height
function fixtures() {
  const list = [];
  const add = (name, style, extra = {}, deltas = []) => {
    const node = { key: 'root', tag: 'div', style: { display: 'block', ...style }, ...extra };
    list.push({ name, tree: { templateId: `m408.${name}`, nodes: [node] }, deltas });
  };
  add('engWrap', { width: '140px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' },
    { text: 'the quick-brown fox/jumps, over. lazy dogs!  double  spaces' },
    [{ nodes: [{ key: 'root', style: { width: '80px' } }] },
     { nodes: [{ key: 'root', text: 'short words wrap' }] }]);
  add('zhWrap', { width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' },
    { text: '中文测试文本自动换行，标点不落行首。「引号」还要避免行首。Mixed English 中文 words here。' },
    [{ nodes: [{ key: 'root', style: { width: '70px' } }] },
     { nodes: [{ key: 'root', text: '中文换行测试继续' }] }]);
  add('preText', { width: '200px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre' },
    { text: 'ab\ncd  ef\n\ngh ij' },
    [{ nodes: [{ key: 'root', text: 'x\ny z\n' }] },
     { nodes: [{ key: 'root', style: { whiteSpace: 'pre-wrap', width: '60px' } }] }]);
  add('preWrap', { width: '60px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre-wrap' },
    { text: 'one two\nthree   four' },
    [{ nodes: [{ key: 'root', style: { width: '40px' } }] },
     { nodes: [{ key: 'root', text: 'a  b\nc   d e' }] }]);
  add('center', { width: '160px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal', textAlign: 'center' },
    { text: '  centered line with spaces  ' },
    [{ nodes: [{ key: 'root', style: { width: '100px' } }] },
     { nodes: [{ key: 'root', text: '  center wrap words here  ' }] }]);
  add('rightIndent', { width: '150px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal', textAlign: 'right', textIndent: '12px' },
    { text: 'right aligned with indent and wrap words' },
    [{ nodes: [{ key: 'root', style: { width: '90px' } }] },
     { nodes: [{ key: 'root', style: { textIndent: '0px' } }] }]);
  add('nowrapCenter', { width: '200px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'nowrap', textAlign: 'center', overflow: 'hidden' },
    { text: 'nowrap centered text stays one line' },
    [{ nodes: [{ key: 'root', style: { width: '120px' } }] },
     { nodes: [{ key: 'root', text: 'nowrap  two spaces' }] }]);
  add('normalLineHeight', { width: '110px', fontSize: '16px', whiteSpace: 'normal' },
    { text: 'normal line-height text wraps here' },
    [{ nodes: [{ key: 'root', style: { width: '70px' } }] },
     { nodes: [{ key: 'root', text: 'normal  spacing  words' }] }]);
  add('factorLineHeight', { width: '100px', fontSize: '16px', lineHeight: '1.5', whiteSpace: 'normal' },
    { text: 'factor line height text wraps' },
    [{ nodes: [{ key: 'root', style: { width: '60px' } }] },
     { nodes: [{ key: 'root', style: { fontSize: '20px' } }] }]);
  list.push({
    name: 'verticalAligns',
    tree: { templateId: 'm408.verticalAligns', nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '240px', fontSize: '16px', lineHeight: '20px' }, children: [
      { key: 'vaMid', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'middle' }, text: 'Mm', textBundle: mkBundle('Mm') },
      { key: 'vaTop', tag: 'span', style: { display: 'inline-block', width: '30px', height: '34px', fontSize: '16px', verticalAlign: 'top' }, text: 'Tt', textBundle: mkBundle('Tt') },
      { key: 'vaBot', tag: 'span', style: { display: 'inline-block', width: '20px', height: '26px', fontSize: '16px', verticalAlign: 'bottom' }, text: 'Bb', textBundle: mkBundle('Bb') },
      { key: 'vaBlk', tag: 'span', style: { display: 'inline-block', width: '30px', height: '12px', fontSize: '16px' }, text: 'ib', textBundle: mkBundle('ib') },
      { key: 'vaBr', tag: 'br', style: { display: 'inline', fontSize: '16px' }, textBundle: mkBundle('') },
      { key: 'vaTail', tag: 'span', style: { display: 'inline', fontSize: '16px' }, text: 'tail words wrap', textBundle: mkBundle('tail words wrap') },
    ] }] },
    deltas: [
      { nodes: [{ key: 'vaBlk', style: { height: '26px' } }] },
      { nodes: [{ key: 'vaTop', style: { height: '40px' } }] },
    ],
  });
  list.push({
    name: 'floats',
    tree: { templateId: 'm408.floats', nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px' }, children: [
      { key: 'fL', tag: 'div', style: { display: 'block', float: 'left', width: '60px', height: '40px' } },
      { key: 'fR', tag: 'div', style: { display: 'block', float: 'right', width: '40px', height: '50px' } },
      { key: 'fT', tag: 'div', style: { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, text: 'float wrap text surrounds floats then continues more words to wrap' },
    ] }] },
    deltas: [
      { nodes: [{ key: 'fL', style: { width: '90px' } }] },
      { nodes: [{ key: 'fT', text: 'short float text' }, { key: 'fR', style: { height: '20px' } }] },
    ],
  });
  add('firstLine', { width: '150px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal', firstLine: { style: { fontSize: '20px', lineHeight: '28px' } } },
    { text: 'first line styled text wraps here and continues', textBundle: mkBundle('first line styled text wraps here and continues', [mkTextEntry('first line styled text wraps here and continues', { firstLine: firstLineOf('first line styled text wraps here and continues') })]) },
    [{ nodes: [{ key: 'root', style: { width: '100px' } }] }, { nodes: [{ key: 'root', text: 'first line styled text' }] }]);
  add('firstLineZh', { width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal', firstLine: { style: { fontSize: '20px', lineHeight: '28px' } } },
    { text: '首行样式中文换行测试继续写下去', textBundle: mkBundle('首行样式中文换行测试继续写下去', [mkTextEntry('首行样式中文换行测试继续写下去', { firstLine: firstLineOf('首行样式中文换行测试继续写下去') })]) },
    [{ nodes: [{ key: 'root', style: { width: '80px' } }] }, { nodes: [{ key: 'root', text: '首行样式中文' }] }]);
  add('preFirstLine', { width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre', firstLine: { style: { fontSize: '20px', lineHeight: '28px' } } },
    { text: 'ab\ncd ef', textBundle: mkBundle('ab\ncd ef', [mkTextEntry('ab\ncd ef', { firstLine: firstLineOf('ab\ncd ef') })]) },
    [{ nodes: [{ key: 'root', style: { width: '80px' } }] },
     { nodes: [{ key: 'root', text: 'abc\nde f\ngh' }] }]);
  add('atomic', { width: '140px', fontSize: '16px', lineHeight: '20px' },
    { textBundle: mkBundle('NoAdv   ', [
      mkTextEntry('NoAdv', { noAdvances: true, width: 50 }),
      mkTextEntry('gen', { advanceOnly: true, width: 25 }),
      mkTextEntry('   ', { noAdvances: true, width: 20, trimWidth: 0 }),
      mkTextEntry('', { noAdvances: true, width: 0 }),
      mkTextEntry('F', { noAdvances: true, width: 12, firstLine: { width: 14, ascent: 17, descent: 5, normalLineHeight: 22, trimWidth: 14, strutAscent: 17, lineAscent: 17, lineBoxHeight: 24 } }),
    ]) },
    [{ nodes: [{ key: 'root', style: { width: '100px' } }] }]);
  list.push({
    name: 'mixedRuns',
    tree: { templateId: 'm408.mixedRuns', nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '320px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' },
      textBundle: mkBundle('AA bb cc tail', [
        mkTextEntry('AA '), { kind: 'element', nodeKey: 'ieA' }, mkTextEntry(' '), { kind: 'element', nodeKey: 'ieMid' },
        { kind: 'element', nodeKey: 'ieBr' }, mkTextEntry('bb cc '), { kind: 'element', nodeKey: 'ieTop' },
        { kind: 'element', nodeKey: 'ieBot' }, { kind: 'element', nodeKey: 'ieBlk' }, mkTextEntry(' tail words'),
      ]),
      children: [
        { key: 'ieA', tag: 'span', style: { display: 'inline', fontSize: '16px' }, text: 'AB', textBundle: mkBundle('AB') },
        { key: 'ieMid', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'middle' }, text: 'Mm', textBundle: mkBundle('Mm') },
        { key: 'ieTop', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'top' }, text: 'Tt', textBundle: mkBundle('Tt') },
        { key: 'ieBot', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'bottom' }, text: 'Bb', textBundle: mkBundle('Bb') },
        { key: 'ieBlk', tag: 'span', style: { display: 'inline-block', width: '40px', height: '18px', fontSize: '16px' }, text: 'ib', textBundle: mkBundle('ib') },
        { key: 'ieBr', tag: 'br', style: { display: 'inline', fontSize: '16px' }, textBundle: mkBundle('') },
      ] }] },
    deltas: [
      { nodes: [{ key: 'ieA', text: 'ABCD' }] },
      { nodes: [{ key: 'ieBlk', style: { height: '30px' } }, { key: 'root', style: { width: '200px' } }] },
    ],
  });
  add('preSpaces', { width: '160px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre' },
    { text: '  a  b  c  ' },
    [{ nodes: [{ key: 'root', style: { width: '80px' } }] }, { nodes: [{ key: 'root', text: '    lead  trail   ' }] }]);
  return list;
}

function rowsOf(res) {
  const s = res.boxesSoA || res.soa;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map(f32),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map(f32),
      baseline: f32(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function expectRoot(frame, [w, h, baseline, lineCount], label) {
  assert.deepEqual([frame.root.rect[2], frame.root.rect[3]], [f32(w), f32(h)], `${label}: root size`);
  assert.equal(frame.root.baseline, f32(baseline), `${label}: root baseline`);
  assert.equal(frame.root.lineCount, lineCount, `${label}: root lineCount`);
}

function expectNode(frame, key, [x, y, w, h, baseline, lineCount], label) {
  const row = frame[key];
  assert.ok(row, `${label}: missing node ${key}`);
  assert.deepEqual(row.rect, [x, y, w, h].map(f32), `${label}: ${key} rect`);
  assert.equal(row.baseline, f32(baseline), `${label}: ${key} baseline`);
  assert.equal(row.lineCount, lineCount, `${label}: ${key} lineCount`);
}

function mountFixture(bridge, fx, id, treeKey = `m408:${fx.name}`) {
  const m = bridge.mount(id, fx.tree, { treeKey, viewport: VIEWPORT });
  assert.equal(m.status, AUDIT_STATUS_OK, `${fx.name} mount status`);
  assert.equal(m.ok, true, `${fx.name} mount ok`);
  const frames = [rowsOf(m)];
  fx.deltas.forEach((delta, di) => {
    const r = bridge.updateInstance(id, delta);
    assert.equal(r.status, AUDIT_STATUS_OK, `${fx.name} delta ${di + 1} status`);
    frames.push(rowsOf(r));
  });
  return frames;
}

test('M408/M426 artifact pin: current cold-branch split wasm matches M426, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.equal(bytes.byteLength, M426_SIZE, `audit_layout_kernel.wasm size expected ${M426_SIZE}, got ${bytes.byteLength}`);
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, M426_SHA, 'wasm sha256 matches M426 artifact');
  assert.notEqual(sha, M408_SHA);
  assert.notEqual(sha, M415_SHA);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M408 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M396 baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, SCENE241_REPORT_HASH);
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map(f32);
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M396 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

test('M408 17 inline cold-branch fixtures: mount + 2 deltas + remount stay bit-identical to M396 baseline', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const list = fixtures();
    assert.equal(list.length, 17);
    const all = {};
    list.forEach((fx, idx) => {
      const frames = mountFixture(bridge, fx, `m408-${idx}`);
      assert.equal(frames.length, FIXTURE_HASHES[fx.name].length, `${fx.name}: frame count`);
      frames.forEach((frame, fi) => {
        assert.equal(hashJson(frame), FIXTURE_HASHES[fx.name][fi], `${fx.name} frame ${fi} bit-identical to M396 baseline`);
      });
      const remount = mountFixture(bridge, fx, `m408-${idx}-remount`, `m408:${fx.name}:remount`);
      assert.deepEqual(remount[0], frames[0], `${fx.name}: remount matches mount bit-exactly`);
      all[fx.name] = frames;
    });
    assert.equal(hashJson(all), FIXTURE_COMBINED_HASH, 'combined 17-fixture frame hash matches M396 baseline');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M408 pre + ::first-line + \\n forced break carries first-line width (preFirstLine mutation guard)', async () => {
  const fx = fixtures().find((entry) => entry.name === 'preFirstLine');
  assert.ok(fx, 'preFirstLine fixture exists');
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFixture(bridge, fx, 'm408-prefl');
    // frame 0: "ab\ncd ef" -> 2 lines (28 + 20 = 48 tall); first-line line box must be
    // emitted with width 20, not dropped (mutation: first_width=0 makes lineCount 1).
    expectRoot(frames[0], [120, 48, 17, 2], 'preFirstLine f0');
    assert.deepEqual(frames[0].root.content, [0, 0, 120, 48]);
    // frame 1: width 80 still keeps the forced-break first line (lineCount 2, height 48).
    expectRoot(frames[1], [80, 48, 17, 2], 'preFirstLine f1');
    assert.deepEqual(frames[1].root.content, [0, 0, 80, 48]);
    // frame 2: "abc\nde f\ngh" -> 3 lines, baseline moves to the non-first-line strut.
    expectRoot(frames[2], [80, 60, 15, 3], 'preFirstLine f2');
    assert.deepEqual(frames[2].root.content, [0, 0, 80, 60]);
    frames.forEach((frame, fi) => {
      assert.equal(hashJson(frame), FIXTURE_HASHES.preFirstLine[fi], `preFirstLine frame ${fi} hash`);
    });
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M408 text.rs cold helpers (strut_of_normal / mark_space_unit) and inline branch geometry match M396 baseline', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const byName = new Map(fixtures().map((fx) => [fx.name, fx]));
    const run = (name, id) => mountFixture(bridge, byName.get(name), id);

    // line-height: normal -> strut_of_normal cold helper (natural 20px strut).
    const normalLh = run('normalLineHeight', 'm408-normal');
    expectRoot(normalLh[0], [110, 80, 15, 4], 'normalLineHeight f0');
    expectRoot(normalLh[1], [70, 120, 15, 6], 'normalLineHeight f1');
    expectRoot(normalLh[2], [70, 60, 15, 3], 'normalLineHeight f2');

    // factor line-height and explicit px line-height.
    const factorLh = run('factorLineHeight', 'm408-factor');
    expectRoot(factorLh[0], [100, 96, 15, 4], 'factorLineHeight f0');
    expectRoot(factorLh[1], [60, 120, 15, 5], 'factorLineHeight f1');
    expectRoot(factorLh[2], [60, 150, 15, 5], 'factorLineHeight f2');

    // white-space: pre / pre-wrap: preserve spaces (mark_space_unit, pack_space_item preserve),
    // forced breaks (push_forced_break_unit / pack_force_break).
    const preText = run('preText', 'm408-pretext');
    expectRoot(preText[0], [200, 60, 15, 3], 'preText f0');
    expectRoot(preText[1], [200, 40, 15, 2], 'preText f1');
    expectRoot(preText[2], [60, 40, 15, 2], 'preText f2');
    const preWrap = run('preWrap', 'm408-prewrap');
    expectRoot(preWrap[0], [60, 80, 15, 4], 'preWrap f0');
    expectRoot(preWrap[1], [40, 80, 15, 4], 'preWrap f1');
    expectRoot(preWrap[2], [40, 60, 15, 3], 'preWrap f2');
    const preSpaces = run('preSpaces', 'm408-prespaces');
    expectRoot(preSpaces[0], [160, 20, 15, 1], 'preSpaces f0');
    expectRoot(preSpaces[1], [80, 20, 15, 1], 'preSpaces f1');
    expectRoot(preSpaces[2], [80, 20, 15, 1], 'preSpaces f2');

    // ::first-line ASCII/Chinese and whitespace collapse/alignment.
    const firstLine = run('firstLine', 'm408-firstline');
    expectRoot(firstLine[0], [150, 88, 17, 4], 'firstLine f0');
    expectRoot(firstLine[1], [100, 108, 17, 5], 'firstLine f1');
    expectRoot(firstLine[2], [100, 60, 15, 3], 'firstLine f2');
    const firstLineZh = run('firstLineZh', 'm408-firstlinezh');
    expectRoot(firstLineZh[0], [120, 48, 17, 2], 'firstLineZh f0');
    expectRoot(firstLineZh[1], [80, 48, 17, 2], 'firstLineZh f1');
    expectRoot(firstLineZh[2], [80, 20, 15, 1], 'firstLineZh f2');
    const center = run('center', 'm408-center');
    expectRoot(center[0], [160, 40, 15, 2], 'center f0');
    expectRoot(center[1], [100, 60, 15, 3], 'center f1');
    expectRoot(center[2], [100, 60, 15, 3], 'center f2');
    const rightIndent = run('rightIndent', 'm408-rightindent');
    expectRoot(rightIndent[0], [150, 60, 15, 3], 'rightIndent f0');
    expectRoot(rightIndent[1], [90, 120, 15, 6], 'rightIndent f1');
    expectRoot(rightIndent[2], [90, 120, 15, 6], 'rightIndent f2');
    const nowrapCenter = run('nowrapCenter', 'm408-nowrap');
    expectRoot(nowrapCenter[0], [200, 20, 15, 1], 'nowrapCenter f0');
    expectRoot(nowrapCenter[1], [120, 20, 15, 1], 'nowrapCenter f1');
    expectRoot(nowrapCenter[2], [120, 20, 15, 1], 'nowrapCenter f2');
    const engWrap = run('engWrap', 'm408-engwrap');
    expectRoot(engWrap[0], [140, 100, 15, 5], 'engWrap f0');
    expectRoot(engWrap[1], [80, 200, 15, 10], 'engWrap f1');
    expectRoot(engWrap[2], [80, 60, 15, 3], 'engWrap f2');
    const zhWrap = run('zhWrap', 'm408-zhwrap');
    expectRoot(zhWrap[0], [120, 100, 15, 5], 'zhWrap f0');
    expectRoot(zhWrap[1], [70, 180, 15, 9], 'zhWrap f1');
    expectRoot(zhWrap[2], [70, 40, 15, 2], 'zhWrap f2');

    // atomic / advance-only entries.
    const atomic = run('atomic', 'm408-atomic');
    expectRoot(atomic[0], [140, 24, 0, 0], 'atomic f0');
    expectRoot(atomic[1], [100, 40, 0, 0], 'atomic f1');

    // vertical-align middle/top/bottom + edge expansion (apply_edge_valign).
    const valign = run('verticalAligns', 'm408-valign');
    expectRoot(valign[0], [240, 56, 0, 0], 'verticalAligns f0');
    expectNode(valign[0], 'vaMid', [0, 2, 20, 18, 16, 1], 'verticalAligns f0');
    expectNode(valign[0], 'vaTop', [20, 0, 30, 34, 14, 1], 'verticalAligns f0');
    expectNode(valign[0], 'vaBot', [50, 8, 20, 26, 22, 1], 'verticalAligns f0');
    expectNode(valign[0], 'vaBlk', [70, 2, 30, 12, 16, 1], 'verticalAligns f0');
    expectNode(valign[0], 'vaBr', [100, 2, 0, 18, 0, 0], 'verticalAligns f0');
    expectNode(valign[0], 'vaTail', [0, 36, 146, 18, 50, 1], 'verticalAligns f0');
    expectRoot(valign[2], [240, 62, 0, 0], 'verticalAligns f2');
    expectNode(valign[2], 'vaTop', [20, 0, 30, 40, 14, 1], 'verticalAligns f2');
    expectNode(valign[2], 'vaBot', [50, 14, 20, 26, 28, 1], 'verticalAligns f2');
    expectNode(valign[2], 'vaTail', [0, 42, 146, 18, 56, 1], 'verticalAligns f2');

    // floats left/right avoidance (float_line_insets).
    const floats = run('floats', 'm408-floats');
    expectRoot(floats[0], [200, 100, 0, 0], 'floats f0');
    expectNode(floats[0], 'fT', [0, 0, 200, 100, 15, 5], 'floats f0');
    expectNode(floats[0], 'fL', [0, 0, 60, 40, 0, 0], 'floats f0');
    expectNode(floats[0], 'fR', [160, 0, 40, 50, 0, 0], 'floats f0');
    expectRoot(floats[1], [200, 120, 0, 0], 'floats f1');
    expectNode(floats[1], 'fL', [0, 0, 90, 40, 0, 0], 'floats f1');
    expectNode(floats[1], 'fT', [0, 0, 200, 120, 15, 6], 'floats f1');
    expectRoot(floats[2], [200, 40, 0, 0], 'floats f2');
    expectNode(floats[2], 'fR', [160, 0, 40, 20, 0, 0], 'floats f2');
    expectNode(floats[2], 'fT', [0, 0, 200, 40, 15, 2], 'floats f2');

    // mixed inline element runs (<br>, inline spans/blocks, emit_space_item spanned merge).
    const mixed = run('mixedRuns', 'm408-mixed');
    expectRoot(mixed[0], [320, 40.5, 14, 3], 'mixedRuns f0');
    expectNode(mixed[0], 'ieA', [28, 0, 20, 18, 14, 1], 'mixedRuns f0');
    expectNode(mixed[0], 'ieMid', [56, 0.5, 20, 18, 14.5, 1], 'mixedRuns f0');
    expectNode(mixed[0], 'ieTop', [56, 20.5, 20, 18, 34.5, 1], 'mixedRuns f0');
    expectNode(mixed[0], 'ieBot', [76, 20.5, 20, 18, 34.5, 1], 'mixedRuns f0');
    expectNode(mixed[0], 'ieBlk', [96, 20.5, 40, 18, 34.5, 1], 'mixedRuns f0');
    expectNode(mixed[0], 'ieBr', [76, 0, 0, 18, 0, 0], 'mixedRuns f0');
    expectRoot(mixed[1], [320, 41.5, 15, 3], 'mixedRuns f1');
    expectNode(mixed[1], 'ieA', [28, 0, 40, 20, 15, 1], 'mixedRuns f1');
    expectNode(mixed[1], 'ieMid', [76, 1.5, 20, 18, 15.5, 1], 'mixedRuns f1');
    expectNode(mixed[1], 'ieBr', [96, 1, 0, 18, 0, 0], 'mixedRuns f1');
    expectRoot(mixed[2], [200, 71.5, 15, 4], 'mixedRuns f2');
    expectNode(mixed[2], 'ieBlk', [96, 21.5, 40, 30, 35.5, 1], 'mixedRuns f2');
    expectNode(mixed[2], 'ieBot', [76, 31.5, 20, 18, 45.5, 1], 'mixedRuns f2');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
