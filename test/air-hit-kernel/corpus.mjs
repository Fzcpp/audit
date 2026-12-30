/**
 * Shared audit-hit-kernel parity corpus: declarative scene specs plus probe
 * points reused by both the M201 wasm-vs-oracle harness (`parity.test.mjs`)
 * and the production adapter/packer parity suite
 * (`production-adapter-parity.test.mjs`).
 */

export function box(x, y, w, h, clip) {
  return clip ? { x, y, w, h, clip } : { x, y, w, h };
}

export const NAMED_SCENES = Object.freeze([
  {
    name: 'overlap',
    title: 'overlapping siblings, child above parent, text to element, document root',
    nodes: [
      { id: 'doc', parent: null, kind: 'document' },
      { id: 'html', parent: 'doc', style: {}, boxes: [box(0, 0, 300, 300)] },
      { id: 'body', parent: 'html', style: {}, boxes: [box(0, 0, 300, 300)] },
      { id: 'back', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'front', parent: 'body', style: {}, boxes: [box(50, 50, 100, 100)] },
      { id: 'label', parent: 'body', style: {}, boxes: [box(200, 0, 80, 30)] },
      { id: 'txt', parent: 'label', kind: 'text', boxes: [box(200, 0, 80, 30)] },
    ],
    probes: [[10, 10], [60, 60], [120, 120], [55, 55], [150, 150], [250, 10], [299, 29], [300, 0], [0, 300]],
  },
  {
    name: 'stacking',
    title: 'z-index, stacking contexts (opacity/isolation/transform), static/flex',
    nodes: [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 300)] },
      { id: 'ctx', parent: 'body', style: { position: 'relative', zIndex: 5, opacity: 0.5 }, boxes: [box(0, 0, 200, 200)] },
      { id: 'kid', parent: 'ctx', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'sib', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 0, 200, 200)] },
      { id: 'neg', parent: 'body', style: { position: 'relative', zIndex: -1 }, boxes: [box(0, 0, 200, 200)] },
      { id: 'staticZ', parent: 'body', style: { zIndex: 5 }, boxes: [box(0, 0, 120, 120)] },
      { id: 'plain', parent: 'body', style: {}, boxes: [box(0, 0, 120, 120)] },
      { id: 'iso', parent: 'body', style: { position: 'relative', isolation: true }, boxes: [box(150, 0, 100, 100)] },
      { id: 'isoKid', parent: 'iso', style: { position: 'relative', zIndex: 10 }, boxes: [box(150, 0, 100, 100)] },
      { id: 'isoSib', parent: 'body', style: { position: 'relative', zIndex: 3 }, boxes: [box(150, 0, 100, 100)] },
      { id: 'flexParent', parent: 'body', style: { display: 'grid' }, boxes: [box(0, 150, 200, 100)] },
      { id: 'flexKid', parent: 'flexParent', style: { zIndex: 5 }, boxes: [box(0, 150, 100, 100)] },
      { id: 'flexSib', parent: 'body', style: {}, boxes: [box(0, 150, 200, 100)] },
      { id: 'tr', parent: 'body', style: { transform: { matrix: [1, 0, 0, 1, 0, 0] }, position: 'relative' }, boxes: [box(200, 150, 80, 80)] },
      { id: 'trKid', parent: 'tr', style: { position: 'relative', zIndex: 10 }, boxes: [box(200, 150, 80, 80)] },
      { id: 'trSib', parent: 'body', style: { position: 'relative', zIndex: 3 }, boxes: [box(200, 150, 80, 80)] },
    ],
    probes: [
      [10, 10], [50, 50], [110, 10], [10, 110], [160, 10], [190, 90],
      [10, 160], [160, 160], [210, 160], [240, 190], [120, 120], [280, 280],
    ],
  },
  {
    name: 'display',
    title: 'display none/contents, hidden attr, hidden input, template, rev1 override',
    nodes: [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 300)] },
      { id: 'under', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'gone', parent: 'body', style: { display: 'none' }, boxes: [box(0, 0, 100, 100)] },
      { id: 'goneKid', parent: 'gone', style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'contents', parent: 'body', style: { display: 'contents' }, boxes: [box(0, 0, 300, 300)] },
      { id: 'inner', parent: 'contents', style: {}, boxes: [box(10, 10, 30, 30)] },
      { id: 'contentsTxt', parent: 'contents', kind: 'text', boxes: [box(60, 10, 30, 30)] },
      { id: 'hidAttr', parent: 'body', hiddenAttr: true, boxes: [box(100, 0, 50, 50)] },
      { id: 'hidAttrSpec', parent: 'body', hiddenAttr: true, style: {}, boxes: [box(100, 0, 50, 50)] },
      { id: 'hidInput', parent: 'body', hiddenInput: true, boxes: [box(150, 0, 50, 50)] },
      { id: 'tpl', parent: 'body', template: true, boxes: [box(200, 0, 50, 50)] },
      { id: 'tplKid', parent: 'tpl', style: {}, boxes: [box(200, 0, 50, 50)] },
      { id: 'revNone', parent: 'body', style: { display: 'block', rev1: { displayOverride: 'none' } }, boxes: [box(0, 100, 60, 60)] },
      { id: 'revContents', parent: 'body', style: { display: 'block', rev1: { displayOverride: 'contents' } }, boxes: [box(0, 100, 60, 60)] },
      { id: 'revContentKid', parent: 'revContents', style: {}, boxes: [box(10, 110, 20, 20)] },
      { id: 'revFlex', parent: 'body', style: { display: 'block', zIndex: 4, rev1: { displayOverride: 'flex' } }, boxes: [box(100, 100, 60, 60)] },
      { id: 'revFlexSib', parent: 'body', style: {}, boxes: [box(100, 100, 60, 60)] },
      { id: 'dno', parent: 'body', displayNoneOverride: true, boxes: [box(200, 100, 60, 60)] },
      { id: 'dnoKid', parent: 'dno', style: {}, boxes: [box(200, 100, 60, 60)] },
    ],
    probes: [
      [10, 10], [20, 20], [70, 20], [110, 10], [190, 10], [210, 10],
      [20, 120], [140, 120], [230, 120], [5, 5], [50, 50], [250, 250],
    ],
  },
  {
    name: 'pointer-visibility',
    title: 'pointer-events / visibility computed inheritance',
    nodes: [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 300, 200)] },
      { id: 'bottom', parent: 'body', style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'overlay', parent: 'body', style: { pointerEvents: 'none' }, boxes: [box(0, 0, 100, 100)] },
      { id: 'peInherit', parent: 'overlay', boxes: [box(0, 0, 100, 100)] },
      { id: 'peAuto', parent: 'overlay', style: { pointerEvents: 'auto' }, boxes: [box(0, 0, 30, 30)] },
      { id: 'hiddenBox', parent: 'body', style: { visibility: 'hidden' }, boxes: [box(120, 0, 100, 100)] },
      { id: 'visKidInherit', parent: 'hiddenBox', boxes: [box(120, 0, 50, 50)] },
      { id: 'visKidVisible', parent: 'hiddenBox', style: { visibility: 'visible' }, boxes: [box(170, 0, 50, 50)] },
      { id: 'collapseBox', parent: 'body', style: { visibility: 'collapse' }, boxes: [box(220, 0, 50, 50)] },
      { id: 'textPE', parent: 'overlay', kind: 'text', boxes: [box(50, 50, 30, 30)] },
      { id: 'textVisOwn', parent: 'hiddenBox', kind: 'text', style: { visibility: 'visible' }, boxes: [box(120, 50, 30, 30)] },
      { id: 'textVisInherit', parent: 'hiddenBox', kind: 'text', boxes: [box(120, 80, 30, 30)] },
      { id: 'textDisplayNone', parent: 'bottom', kind: 'text', style: { display: 'none' }, boxes: [box(0, 0, 50, 50)] },
    ],
    probes: [
      [10, 10], [40, 40], [60, 60], [125, 10], [180, 10], [230, 10],
      [130, 60], [130, 90], [10, 90], [50, 90], [70, 70], [90, 10],
    ],
  },
  {
    name: 'clip-overflow',
    title: 'clipRect, multi-rect and overflow containing-block escapes',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 600, 600)] },
      { id: 'outer', parent: 'under', style: {}, boxes: [box(0, 0, 300, 300, [0, 0, 100, 100])] },
      { id: 'mid', parent: 'outer', style: {}, boxes: [box(0, 0, 300, 300, [50, 50, 100, 100])] },
      { id: 'leaf', parent: 'mid', style: {}, boxes: [box(0, 0, 300, 300)] },
      { id: 'multi', parent: 'under', style: {}, boxes: [box(400, 0, 50, 50), box(460, 0, 50, 50, [460, 0, 50, 50])] },
      { id: 'clipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(200, 200, 100, 100)] },
      { id: 'clipperKid', parent: 'clipper', style: { transform: { matrix: [1, 0, 0, 1, 150, 0] } }, boxes: [box(200, 200, 100, 100)] },
      { id: 'ovx', parent: 'under', style: { overflow: 'visible', overflowX: 'hidden', overflowY: 'visible' }, boxes: [box(0, 300, 100, 100)] },
      { id: 'ovxKid', parent: 'ovx', style: {}, boxes: [box(50, 350, 200, 200)] },
      { id: 'absClipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(200, 350, 100, 100)] },
      { id: 'absKid', parent: 'absClipper', style: { position: 'absolute' }, boxes: [box(350, 350, 100, 100)] },
      { id: 'absClipperRel', parent: 'under', style: { overflow: 'hidden', position: 'relative' }, boxes: [box(0, 400, 100, 100)] },
      { id: 'absKidRel', parent: 'absClipperRel', style: { position: 'absolute' }, boxes: [box(150, 400, 100, 100)] },
      { id: 'fixedClipper', parent: 'under', style: { overflow: 'hidden' }, boxes: [box(300, 350, 100, 100)] },
      { id: 'fixedKid', parent: 'fixedClipper', style: { position: 'fixed' }, boxes: [box(450, 350, 100, 100)] },
      { id: 'fixedClipT', parent: 'under', style: { overflow: 'hidden', transform: { matrix: [1, 0, 0, 1, 1, 0] } }, boxes: [box(300, 450, 100, 100)] },
      { id: 'fixedKidT', parent: 'fixedClipT', style: { position: 'fixed' }, boxes: [box(450, 450, 100, 100)] },
      { id: 'nestedOuter', parent: 'under', style: { overflow: 'hidden', position: 'relative' }, boxes: [box(0, 520, 200, 80)] },
      { id: 'nestedInner', parent: 'nestedOuter', style: { overflow: 'hidden' }, boxes: [box(20, 520, 80, 60)] },
      { id: 'nestedAbsKid', parent: 'nestedInner', style: { position: 'absolute' }, boxes: [box(120, 520, 60, 40)] },
    ],
    probes: [
      [25, 25], [120, 120], [50, 50], [99.5, 99.5], [100, 100], [10, 10],
      [410, 10], [445, 10], [470, 10], [360, 250], [250, 250], [150, 60],
      [80, 450], [10, 60], [380, 380], [220, 420], [480, 380], [350, 480],
      [250, 480], [330, 500], [130, 540], [50, 540], [30, 540],
    ],
  },
  {
    name: 'transforms',
    title: 'transforms (origin, inverse, singular, percent, localMatrix chain, baked shift)',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 600, 600)] },
      { id: 'btn', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 50, 30] } }, boxes: [box(100, 100, 80, 40)] },
      { id: 'pop', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(250, 100, 40, 20)] },
      { id: 'tl', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '0 0' } }, boxes: [box(350, 100, 40, 20)] },
      { id: 'br', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'right bottom' } }, boxes: [box(450, 100, 40, 20)] },
      { id: 'pct', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 0], origin: [0, 0] } }, boxes: [box(100, 200, 80, 40)] },
      { id: 'rot', parent: 'under', style: { transform: { matrix: [0, 1, -1, 0, 0, 0] } }, boxes: [box(250, 200, 100, 40)] },
      { id: 'flat', parent: 'under', style: { transform: { matrix: [0, 0, 0, 0, 0, 0] } }, boxes: [box(400, 200, 60, 60)] },
      { id: 'ident', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0] } }, boxes: [box(500, 200, 60, 60)] },
      { id: 'lmRoot', parent: 'under', style: {}, localMatrix: { matrix: [2, 0, 0, 2, 0, 0] }, boxes: [box(0, 300, 100, 100)] },
      { id: 'lmMid', parent: 'lmRoot', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 50, 30] }, boxes: [box(0, 300, 60, 60)] },
      { id: 'lmLeaf', parent: 'lmMid', style: {}, boxes: [box(10, 310, 20, 10)] },
      { id: 'lmParent2', parent: 'under', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 100, 0] }, boxes: [box(0, 450, 200, 100)] },
      { id: 'lmChildT', parent: 'lmParent2', style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(20, 470, 20, 20)] },
      { id: 'baked', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 50, 30], bakedShift: [50, 30] } }, boxes: [box(350, 420, 80, 40)] },
      { id: 'visParent', parent: 'under', style: { visibility: 'hidden', transform: { matrix: [1, 0, 0, 1, 50, 30] } }, boxes: [box(450, 420, 80, 40)] },
      { id: 'visText', parent: 'visParent', kind: 'text', style: { visibility: 'visible' }, boxes: [box(450, 420, 80, 40)] },
      { id: 'pctOrigin', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '25% 75%' } }, boxes: [box(520, 100, 40, 20)] },
      { id: 'lmPct', parent: 'under', style: {}, localMatrix: { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 0] }, boxes: [box(520, 200, 80, 40)] },
    ],
    probes: [
      [170, 145], [120, 115], [149.9, 145], [229.999, 169.999], [230, 145],
      [285, 105], [269, 95], [305, 125], [355, 105], [375, 135], [390, 125],
      [150, 220], [180, 235], [270, 205], [300, 250], [340, 260], [400, 230],
      [540, 230], [130, 390], [90, 360], [70, 350], [119, 390], [161, 390],
      [115, 465], [145, 495], [109, 480], [30, 480], [380, 450], [490, 480],
      [520, 450], [530, 470], [500, 440],
      [512, 97], [509, 110], [570, 110], [540, 120], [580, 210], [530, 210], [560, 240],
    ],
  },
  {
    name: 'rounded',
    title: 'rounded rects (radii, overlap scaling, transform, multi-rect)',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 700, 300)] },
      { id: 'plain', parent: 'under', style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'round', parent: 'under', style: { radius: 30 }, boxes: [box(120, 0, 100, 100)] },
      { id: 'big', parent: 'under', style: { radius: 80 }, boxes: [box(240, 0, 100, 100)] },
      { id: 'corners', parent: 'under', style: { radius: [10, 20, 30, 40] }, boxes: [box(360, 0, 100, 100)] },
      { id: 'moved', parent: 'under', style: { radius: 30, transform: { matrix: [1, 0, 0, 1, 200, 0] } }, boxes: [box(0, 120, 100, 100)] },
      { id: 'multiR', parent: 'under', style: { radius: 30 }, boxes: [box(240, 120, 100, 100), box(360, 120, 100, 100)] },
      { id: 'negR', parent: 'under', style: { radius: [-30, 0, 0, 0] }, boxes: [box(480, 120, 100, 100)] },
      { id: 'pctR', parent: 'under', style: { radius: 50 }, boxes: [box(0, 240, 100, 50)] },
    ],
    probes: [
      [5, 5], [12, 12], [50, 50], [125, 5], [132, 12], [170, 50], [50, 1],
      [245, 5], [260, 20], [290, 50], [365, 5], [370, 10], [365, 95], [455, 95],
      [205, 125], [212, 132], [405, 125], [412, 132], [455, 175], [485, 245],
      [505, 125], [512, 132], [5, 245], [50, 245], [50, 290],
    ],
  },
  {
    name: 'overrides-roots',
    title: 'position overrides, multiple roots, flex item z, depth-safe trees',
    nodes: [
      { id: 'r1', parent: null, style: {}, boxes: [box(0, 0, 100, 100)] },
      { id: 'r2', parent: null, style: {}, boxes: [box(50, 50, 100, 100)] },
      { id: 'absFixKid', parent: 'r1', style: {}, positionOverride: 'fixed', boxes: [box(200, 0, 50, 50)] },
      { id: 'absOverride', parent: 'r1', style: {}, positionOverride: 'absolute', boxes: [box(260, 0, 50, 50)] },
      { id: 'clipper', parent: 'r1', style: { overflow: 'hidden' }, boxes: [box(200, 100, 100, 100)] },
      { id: 'fixedEsc', parent: 'clipper', positionOverride: 'fixed', boxes: [box(350, 100, 50, 50)] },
      { id: 'absEsc', parent: 'clipper', positionOverride: 'absolute', boxes: [box(410, 100, 50, 50)] },
      { id: 'flexOwn', parent: 'r1', style: { display: 'flex', zIndex: 5 }, boxes: [box(0, 200, 80, 80)] },
      { id: 'flexOwnLater', parent: 'r1', style: {}, boxes: [box(0, 200, 80, 80)] },
    ],
    probes: [
      [10, 10], [70, 70], [210, 10], [270, 10], [240, 150], [370, 120],
      [430, 120], [40, 240], [160, 240], [150, 150], [350, 120], [410, 120],
    ],
  },
]);

export function boxEdgeProbes(specNodes) {
  const probes = [];
  for (const n of specNodes) {
    for (const b of (n.boxes ?? [])) {
      const x = Math.fround(b.x);
      const y = Math.fround(b.y);
      const w = Math.fround(b.w);
      const h = Math.fround(b.h);
      probes.push(
        [x + w / 2, y + h / 2],
        [x + w * 0.25, y + h * 0.25],
        [x + w * 0.75, y + h * 0.75],
        [x - 5, y + h / 2],
        [x - w * 0.75, y + h / 2],
        [x + w + 5, y + h / 2],
        [x + w * 1.75, y + h / 2],
        [x + w / 2, y - 5],
        [x + w / 2, y - h * 0.25],
        [x + w / 2, y + h + 5],
        [x + w / 2, y + h * 1.75],
        [x + w - 0.5, y + h / 2],
        [x + w - 0.5, y + h - 0.5],
        [x + 0.5, y + 0.5],
      );
    }
  }
  return probes;
}

/**
 * M277 parity gap scenes: kernel-vs-oracle edge semantics closed in the
 * audit-hit-kernel (unresolved transform-origin fallback, sub-1e-12 transform
 * values, StyleRecord word-110 TRANSFORM_REF context, layout localMatrix
 * precedence, f32-rounded wire values, negative/mixed radius longhands).
 * Kept separate from NAMED_SCENES so the production adapter parity suite
 * (which runs against the committed core artifact until the next core rebuild)
 * keeps its frozen corpus.
 */
export const GAP_SCENES = Object.freeze([
  {
    name: 'gap-origins',
    title: 'unresolved/invalid transform-origin tokens fall back to center; exponent/percent precision',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 900, 400)] },
      { id: 'calc', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'calc(10px)' } }, boxes: [box(0, 0, 40, 20)] },
      { id: 'em', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '10em 50%' } }, boxes: [box(100, 0, 40, 20)] },
      { id: 'bogus', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'bogus bogus' } }, boxes: [box(200, 0, 40, 20)] },
      { id: 'wrongAxis', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: ['top', 'left'] } }, boxes: [box(300, 0, 40, 20)] },
      { id: 'empty', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: ['', ''] } }, boxes: [box(400, 0, 40, 20)] },
      { id: 'nullAxis', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: [null, 'center'] } }, boxes: [box(500, 0, 40, 20)] },
      { id: 'nanAxis', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: [NaN, 5] } }, boxes: [box(600, 0, 40, 20)] },
      { id: 'infAxis', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: [Infinity, 0] } }, boxes: [box(700, 0, 40, 20)] },
      { id: 'expPx', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: ['1e2px', '50%'] } }, boxes: [box(0, 100, 40, 20)] },
      { id: 'expPct', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: ['1e2%', '50%'] } }, boxes: [box(100, 100, 40, 20)] },
      { id: 'pctPrec', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '33.3% 66.6%' } }, boxes: [box(200, 100, 40, 20)] },
      { id: 'fracPx', parent: 'under', style: { transform: { matrix: [1, 0.5, 0.25, 1, 0, 0], origin: [0.1, 19.9] } }, boxes: [box(300, 100, 40, 20)] },
      { id: 'topSingle', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'top' } }, boxes: [box(400, 100, 40, 20)] },
      { id: 'negPx', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: [-5, '100%'] } }, boxes: [box(500, 100, 40, 20)] },
      { id: 'topLeft', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: '0 0' } }, boxes: [box(600, 100, 40, 20)] },
      { id: 'bottomRight', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0], origin: 'right bottom' } }, boxes: [box(700, 100, 40, 20)] },
    ],
  },
  {
    name: 'gap-tiny-values',
    title: 'sub-1e-12 transform values are preserved (no epsilon zeroing)',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 500, 300)] },
      { id: 'tinyTx', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 1e-13, 0] } }, boxes: [box(0, 0, 100, 100)] },
      { id: 'tinyPct', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0], pctW: [1e-13, 0] } }, boxes: [box(120, 0, 100, 100)] },
      { id: 'identity', parent: 'under', style: { transform: { matrix: [1, 0, 0, 1, 0, 0] } }, boxes: [box(240, 0, 100, 100)] },
    ],
    probes: [
      [100, 50], [0, 50], [99.5, 50], [220, 50], [120, 50], [219.5, 50],
      [340, 50], [240, 50], [339.5, 50], [350, 50], [130, 50], [250, 50],
    ],
  },
  {
    name: 'gap-radius-negative-mixed',
    title: 'per-corner radius longhands clamp negative corners; f32 radii; overlap scaling',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 500, 300)] },
      { id: 'mixed', parent: 'under', style: { radius: [-30, 20, 0, 0] }, boxes: [box(0, 0, 100, 100)] },
      { id: 'negAll', parent: 'under', style: { radius: -30 }, boxes: [box(120, 0, 100, 100)] },
      { id: 'frac', parent: 'under', style: { radius: 33.333333333333336 }, boxes: [box(240, 0, 100, 100)] },
      { id: 'overlap', parent: 'under', style: { radius: [80, 80, 80, 80] }, boxes: [box(0, 120, 100, 50)] },
      { id: 'corners', parent: 'under', style: { radius: [10, 20, 30, 40] }, boxes: [box(120, 120, 100, 100)] },
    ],
    probes: [
      [98, 3], [95, 2], [98, 10], [50, 50], [2, 98], [98, 98], [2, 2], [1, 1],
      [217, 3], [215, 2], [218, 98], [120, 0], [219, 0], [120, 100],
      [339, 3], [341, 10], [340, 50], [290, 50],
      [50, 121], [50, 124], [52, 126], [0, 120], [100, 170], [50, 169],
      [123, 122], [128, 128], [129, 125], [123, 216], [128, 214], [216, 216], [214, 214], [218, 121], [120, 219],
    ],
  },
  {
    name: 'gap-transform-ref-context',
    title: 'StyleRecord word 110 TRANSFORM_REF present forms a stacking context; 0/AUX_NONE does not',
    nodes: [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 200, 200)] },
      { id: 'ctxA', parent: 'body', style: { position: 'relative', transformRef: 1 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'kidA', parent: 'ctxA', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'sibA', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'ctxB', parent: 'body', style: { position: 'relative', transformRef: 0 }, boxes: [box(0, 100, 100, 100)] },
      { id: 'kidB', parent: 'ctxB', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 100, 100, 100)] },
      { id: 'sibB', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 100, 100, 100)] },
      { id: 'ctxC', parent: 'body', style: { position: 'relative', transformRef: 0xffffffff }, boxes: [box(100, 100, 100, 100)] },
      { id: 'kidC', parent: 'ctxC', style: { position: 'relative', zIndex: 10 }, boxes: [box(100, 100, 100, 100)] },
      { id: 'sibC', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(100, 100, 100, 100)] },
    ],
    probes: [[10, 10], [10, 110], [110, 110], [50, 50], [50, 150], [150, 150]],
  },
  {
    name: 'gap-local-matrix-precedence',
    title: 'layout localMatrix wins over style transform (oracle nodeOwnTransform precedence)',
    nodes: [
      { id: 'under', parent: null, style: {}, boxes: [box(0, 0, 500, 200)] },
      { id: 'both', parent: 'under', style: { transform: { matrix: [3, 0, 0, 3, 0, 0] } }, localMatrix: { matrix: [1, 0, 0, 1, 20, 10] }, boxes: [box(0, 0, 100, 100)] },
      { id: 'styleOnly', parent: 'under', style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(150, 0, 50, 50)] },
      { id: 'localOnly', parent: 'under', style: {}, localMatrix: { matrix: [1, 0, 0, 1, -20, 10] }, boxes: [box(280, 0, 50, 50)] },
    ],
    probes: [
      [30, 20], [5, 5], [150, 50], [115, 5], [110, 5], [20, 10], [120, 110], [10, 10],
      [130, 10], [180, 10], [120, 10], [225, 50], [230, 10], [240, 30], [250, 60], [269, 10],
    ],
  },
  {
    name: 'gap-opacity-f32',
    title: 'opacity wire f32 rounding decides stacking-context formation (oracle mirror)',
    nodes: [
      { id: 'body', parent: null, style: {}, boxes: [box(0, 0, 200, 200)] },
      { id: 'ctxA', parent: 'body', style: { opacity: 0.9999999999 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'kidA', parent: 'ctxA', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'sibA', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 0, 100, 100)] },
      { id: 'ctxB', parent: 'body', style: { opacity: 0.999 }, boxes: [box(0, 100, 100, 100)] },
      { id: 'kidB', parent: 'ctxB', style: { position: 'relative', zIndex: 10 }, boxes: [box(0, 100, 100, 100)] },
      { id: 'sibB', parent: 'body', style: { position: 'relative', zIndex: 5 }, boxes: [box(0, 100, 100, 100)] },
    ],
    probes: [[10, 10], [10, 110], [50, 50], [50, 150]],
  },
  {
    name: 'gap-misc',
    title: 'transformed root, contents root, zero-size clips, multi-box clip adoption, text root',
    nodes: [
      { id: 'troot', parent: null, style: { transform: { matrix: [2, 0, 0, 2, 0, 0] } }, boxes: [box(0, 0, 50, 50)] },
      { id: 'clipper', parent: null, style: {}, boxes: [box(100, 0, 100, 100, [150, 25, 50, 50])] },
      { id: 'zeroW', parent: 'clipper', style: {}, boxes: [box(100, 0, 100, 100, [120, 20, 0, 80])] },
      { id: 'zeroH', parent: 'clipper', style: {}, boxes: [box(100, 0, 100, 100, [120, 20, 80, 0])] },
      { id: 'multiBox', parent: null, style: {}, boxes: [box(250, 0, 50, 50), box(320, 0, 50, 50, [320, 0, 50, 50])] },
      { id: 'emptyBox', parent: null, style: {}, boxes: [box(250, 100, 0, 0)] },
      { id: 'contentsRoot', parent: null, style: { display: 'contents' }, boxes: [box(0, 100, 100, 100)] },
      { id: 'contentsKid', parent: 'contentsRoot', style: {}, boxes: [box(10, 110, 40, 40)] },
      { id: 'textRoot', parent: null, kind: 'text', boxes: [box(10, 200, 40, 40)] },
      { id: 'commentRoot', parent: null, kind: 'comment' },
    ],
    probes: [
      [25, 25], [5, 5], [49.5, 49.5], [60, 25], [99, 99], [0, 0],
      [160, 25], [175, 50], [199, 74], [149, 25], [150, 25], [200, 75],
      [275, 25], [345, 25], [319, 25], [320, 25], [369, 49], [270, 25],
      [250, 100], [30, 130], [5, 105], [80, 160], [30, 220], [60, 220],
    ],
  },
].map((scene) => ({
  ...scene,
  probes: scene.probes && scene.probes.length > 0 ? scene.probes : boxEdgeProbes(scene.nodes),
})));

export function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export function randomScene(seed) {
  const rnd = makeRng(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const nodes = [];
  const elementIds = [];
  const count = 5 + Math.floor(rnd() * 8);
  nodes.push({ id: 'n0', parent: null, style: pick([{}, {}, { overflow: 'hidden' }]), boxes: [box(0, 0, 220, 220)] });
  elementIds.push('n0');

  const randomMatrix = () => pick([
    [1, 0, 0, 1, 30, -20],
    [2, 0, 0, 2, 0, 0],
    [0, 1, -1, 0, 0, 0],
    [1.5, 0.2, -0.3, 0.8, 10, 5],
    [1, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 0],
    [1, 0, 0, 1, -15, 25],
  ]);
  const randomOrigin = () => pick([
    undefined, undefined, '0 0', '100% 100%', [10, 15], 'center', 'left top', 'right bottom', '25% 75%',
  ]);

  for (let i = 1; i < count; i += 1) {
    const id = `n${i}`;
    const parent = pick(elementIds);
    const kindRoll = rnd();
    const kind = kindRoll < 0.08 ? 'text' : (kindRoll < 0.1 ? 'comment' : 'element');
    const spec = { id, parent, kind };
    if (kind === 'comment') {
      nodes.push(spec);
      continue;
    }
    const boxes = [];
    const boxCount = kind === 'text' ? 1 : pick([0, 1, 1, 1, 2]);
    for (let b = 0; b < boxCount; b += 1) {
      const x = pick([-20, 0, 20, 40, 60, 100, 150, 190]);
      const y = pick([-20, 0, 20, 40, 60, 100, 150, 190]);
      const w = pick([20, 40, 60, 100, 140]);
      const h = pick([20, 40, 60, 100, 140]);
      let clip;
      if (rnd() < 0.15) {
        clip = [pick([0, 20, 50]), pick([0, 20, 50]), pick([30, 60, 100]), pick([30, 60, 100])];
      }
      boxes.push(box(x, y, w, h, clip));
    }
    spec.boxes = boxes;

    const hasStyle = kind === 'text' ? rnd() < 0.4 : rnd() < 0.85;
    if (hasStyle) {
      const style = {};
      if (rnd() < 0.85) {
        style.display = pick(['block', 'block', 'block', 'flex', 'grid', 'inline-block', 'none', 'contents']);
      }
      if (rnd() < 0.85) {
        style.position = pick(['static', 'static', 'relative', 'absolute', 'fixed', 'sticky']);
      }
      if (rnd() < 0.85) {
        style.overflow = pick(['visible', 'visible', 'hidden', 'clip', 'auto', 'scroll']);
      }
      if (rnd() < 0.2) style.overflowX = pick(['visible', 'hidden', 'auto', 'clip']);
      if (rnd() < 0.2) style.overflowY = pick(['visible', 'hidden', 'auto', 'clip']);
      if (rnd() < 0.8) style.zIndex = pick([0, 0, 0, 1, 2, -1, 5]);
      if (rnd() < 0.75) style.opacity = pick([1, 1, 1, 0.5]);
      if (rnd() < 0.7) style.visibility = pick(['visible', 'visible', 'hidden']);
      if (rnd() < 0.7) style.pointerEvents = pick(['auto', 'auto', 'none']);
      if (rnd() < 0.4) style.radius = pick([0, 10, 30, 80, [10, 20, 30, 40]]);
      if (rnd() < 0.08) style.isolation = true;
      if (rnd() < 0.15) {
        style.rev1 = {
          displayOverride: pick(['none', 'contents', 'flex', 'block', 'table-cell']),
          transformPctFlags: pick([0, 5]),
        };
      }
      if (rnd() < 0.28) {
        const transform = { matrix: randomMatrix() };
        if (rnd() < 0.35) {
          transform.pctW = pick([[50, 0], [0, 20], [10, 10]]).map(Math.fround);
        }
        const origin = randomOrigin();
        if (origin !== undefined) transform.origin = origin;
        style.transform = transform;
      }
      spec.style = style;
    } else {
      if (rnd() < 0.3) spec.hiddenAttr = true;
      if (rnd() < 0.2) spec.hiddenInput = true;
      if (rnd() < 0.08) spec.template = true;
    }
    if (kind === 'element' && !spec.style && rnd() < 0.12) {
      spec.positionOverride = pick(['fixed', 'absolute']);
    } else if (kind === 'element' && spec.style && rnd() < 0.1) {
      spec.positionOverride = pick(['fixed', 'absolute']);
    }
    if (kind === 'element' && !spec.style?.transform && rnd() < 0.18) {
      spec.localMatrix = {
        matrix: pick([
          [1, 0, 0, 1, 20, 10],
          [2, 0, 0, 2, 0, 0],
          [1, 0, 0, 1, -10, 15],
        ]),
      };
    }
    if (kind === 'text') {
      if (spec.style && spec.style.transform) {
        // keep
      } else if (spec.style && rnd() < 0.15) {
        spec.style.transform = { matrix: randomMatrix() };
      }
    }
    nodes.push(spec);
    if (kind === 'element') elementIds.push(id);
  }
  return nodes;
}
