// M736 static probe (pure Node, no Chrome): flippy-knife main-menu coverage.
// Usage: node out/m736-flippy-knife-audit/probe.mjs [flippyRoot]
// flippyRoot defaults to $FLIPPY_ROOT, else <audit>/../../games/flippy-knife
// (Tower worktree submodule may be uninitialized), else the main checkout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BASE_HIDE_RULES, compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';
import { StyleResolver, readStyleU32, readStyleF32 } from '../../src/air-style/resolver.mjs';
import { parseGradient } from '../../src/air-style/values.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { DISPLAY, STYLE_U32 } from '../../src/air-contracts/style-contract.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(here, '..', '..');
function pickRoot() {
  const arg = process.argv[2];
  const cands = [
    arg,
    process.env.FLIPPY_ROOT,
    path.resolve(auditRoot, '..', '..', 'games', 'flippy-knife'),
    'D:/Projects2027/lowpoly-game/games/flippy-knife',
  ].filter(Boolean);
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'game.html'))) return c;
    } catch { /* try next */ }
  }
  return cands[0];
}
const root = pickRoot();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/g, '\n');
const exists = (rel) => fs.existsSync(path.join(root, rel));
const out = { flippyRoot: root };

// ---- 1. inventory ----------------------------------------------------------
out.files = {
  html: read('game.html').split('\n').length,
  css: read('styles.css').split('\n').length,
  distExists: exists('dist/game.js'),
  siteEntry: exists('site/game.html'),
  glbs: fs.existsSync(path.join(root, 'assets/models/generated'))
    ? fs.readdirSync(path.join(root, 'assets/models/generated')).filter((f) => f.endsWith('.glb')).sort()
    : [],
};
const bundle = out.files.distExists ? read('dist/game.js') : '';
out.bundle = {
  bytes: bundle.length,
  importMeta: (bundle.match(/import\.meta/g) || []).length,
  topLevelExport: (bundle.match(/^export[\s{]/gm) || []).length,
  topLevelImport: (bundle.match(/^import[\s{]/gm) || []).length,
  createObjectURL: (bundle.match(/createObjectURL/g) || []).length,
  audioContext: (bundle.match(/AudioContext/g) || []).length,
  webgl2: (bundle.match(/webgl2/g) || []).length,
};
out.glbHasImages = out.files.glbs.map((f) => {
  const d = fs.readFileSync(path.join(root, 'assets/models/generated', f));
  const len = d.readUInt32LE(12);
  const j = JSON.parse(d.subarray(20, 20 + len).toString('utf8'));
  return { file: f, bytes: d.length, meshes: (j.meshes || []).length, images: (j.images || []).length, textures: (j.textures || []).length };
});

// ---- 2. CSS compile + style resolution --------------------------------------
const css = read('styles.css');
const compiled = compileCssTextsToRules([css]);
out.css = { rules: compiled.stats.ruleCount, keyframes: compiled.stats.keyframesCount,
  skippedRules: compiled.stats.skippedRules, skippedSelectors: compiled.stats.skippedSelectors, parseErrors: compiled.stats.parseErrors.length };
const doc = buildDocumentFromHtml(read('game.html'));
const vp = { width: 1280, height: 800 };
const resolver = new StyleResolver();
resolver.setRules([...BASE_HIDE_RULES, ...compiled.rules]);
const dispName = (v) => Object.keys(DISPLAY).find((k) => DISPLAY[k] === v) || `?${v}`;
const dispOf = (node) => dispName(readStyleU32(resolver.resolveNode(node, { viewport: vp }), STYLE_U32.DISPLAY));
out.screens = {};
for (const id of ['screen-loading', 'screen-start', 'screen-shop', 'screen-pause', 'screen-over', 'hud', 'mode-bar', 'toast']) {
  const n = doc.getElementById(id);
  if (n) out.screens[id] = { hiddenAttr: n.hidden, resolvedDisplay: dispOf(n) };
}
out.titleFontSize1280 = readStyleF32(resolver.resolveNode(doc.getElementById('game-title'), { viewport: vp }), STYLE_U32.FONT_SIZE);
const extrasOf = (sel) => {
  const n = doc.querySelector(sel);
  if (!n) return 'no-node';
  resolver.resolveNode(n, { viewport: vp });
  return resolver.getBoxExtras(n);
};
out.extras = {
  screenStart: extrasOf('.screen-start'),
  titleOutline: extrasOf('.title-outline'),
  grain: extrasOf('.grain'),
};
out.grainGradient = parseGradient('repeating-linear-gradient(45deg, #fff 0 1px, transparent 1px 4px)');
out.btnGradient = parseGradient('linear-gradient(135deg, #ffd884, #e69a36)');

// hidden WITHOUT the game's own [hidden] rule (synthetic CSS, no flippy sheet)
{
  const bare = new StyleResolver();
  bare.setRules([...BASE_HIDE_RULES]);
  const d2 = buildDocumentFromHtml('<div id="a" hidden>x</div><div id="b">y</div>');
  out.hiddenWithoutGameCss = {
    a: dispName(readStyleU32(bare.resolveNode(d2.getElementById('a'), { viewport: vp }), STYLE_U32.DISPLAY)),
    b: dispName(readStyleU32(bare.resolveNode(d2.getElementById('b'), { viewport: vp }), STYLE_U32.DISPLAY)),
  };
}

// ---- 3. audit-side wiring greps (source text, fail-closed reads) ------------
const srcText = (rel) => fs.readFileSync(path.join(auditRoot, rel), 'utf8');
const boot = srcText('src/air-web-boot/boot.mjs');
const browserBoot = srcText('tools/air-sample-runner/browser-boot.mjs');
const runnerPage = srcText('tools/air-sample-runner/runner-page.mjs');
const serve = srcText('tools/air-sample-runner/serve-sample.mjs');
const assembly = srcText('src/air-assembly/assembly.mjs');
out.wiring = {
  bootCompositeHookReturnsUndefined: /if \(userComposite\) \{[^}]*\}\s*return undefined;/.test(boot),
  bootPassesCompositeHookAlways: boot.includes('composite: compositeHook'),
  assemblyDefaultPipelineOnlyWhenNoComposite: assembly.includes('if (composite) {') && assembly.includes('createCompositePipeline'),
  sampleBootSetsAudio: /audio\s*:/.test(browserBoot.split('bootOptions')[1] || ''),
  sampleBootForwardsBootOptions: browserBoot.includes("options.bootOptions && typeof options.bootOptions === 'object'"),
  runnerPreserveDefaultTrue: runnerPage.includes("rawPreserve === '0'"),
  serveGlbMime: serve.includes("'.glb': 'model/gltf-binary'"),
  serveFlippyEntryFallback: serve.includes('flippy-knife'),
  bootWebgl2Attrs: (boot.match(/preserveDrawingBuffer: true/g) || []).length,
};

console.log(JSON.stringify(out, null, 1));
