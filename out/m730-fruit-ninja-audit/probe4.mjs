// M730 probe4: full renderedRuns inventory, menu vs HUD, pseudo boxes, shadows.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const auditRoot = join(here, '..', '..');
const mainGame = 'D:/Projects2027/lowpoly-game/games/fruit-ninja';
let css, html;
try { css = readFileSync(join(auditRoot, '..', 'games', 'fruit-ninja', 'styles.css'), 'utf8'); html = readFileSync(join(auditRoot, '..', 'games', 'fruit-ninja', 'index.html'), 'utf8'); }
catch { css = readFileSync(join(mainGame, 'styles.css'), 'utf8'); html = readFileSync(join(mainGame, 'index.html'), 'utf8'); }
const imp = (p) => import(pathToFileURL(join(auditRoot, p)).href);
const { createAir1RuntimeAssembly } = await imp('src/air-assembly/assembly.mjs');
const helpers = await imp('test/air-assembly/helpers.mjs');
function build() {
  const gl = helpers.createMockGL2({});
  const platform = helpers.createFakePlatform({ gl, viewport: { width: 1280, height: 800, dpr: 1 } });
  let wasmBytes; try { wasmBytes = helpers.readFontShaperWasm(); } catch {}
  return createAir1RuntimeAssembly({ html, cssTexts: [css], platform, shaperWasmBytes: wasmBytes, viewport: { width: 1280, height: 800 } });
}
function dump(label, asm) {
  const f = asm.renderFrame(16);
  const d = asm.diagnostics();
  console.log(`\n=== ${label} rendered=${f.rendered} instances=${f.instanceCount} drawCalls=${f.drawCalls} boxes=${f.drawnBoxes} textRuns=${f.drawnTextRuns} glyphs=${f.drawnGlyphs}`);
  for (const run of d.renderedRuns ?? []) console.log(' ', run.kind, JSON.stringify(run.rect), run.text ? JSON.stringify(run.text) : '');
  const lt = asm.layoutEngine.layoutTree(asm.root, { viewport: { width: 1280, height: 800 } });
  console.log(' layout nodes:', lt.nodes?.length, 'pseudos:', lt.pseudos?.length ?? lt.pseudos);
  const ps = lt.pseudos;
  if (Array.isArray(ps)) for (const p of ps.slice(0,40)) console.log('  pseudo:', JSON.stringify(p).slice(0,260));
  else console.log('  pseudos type:', typeof ps, JSON.stringify(ps)?.slice(0,400));
  return { f, d, lt };
}
const a1 = build(); const m = dump('MAIN MENU (initial)', a1);
// check shadow side-table exposure via resolver
const r = a1.styleResolver;
const extrasOf = (sel) => { const el = a1.doc.querySelector(sel); return el ? r.getBoxExtras(el) : null; };
console.log('\nshadow-ish extras keys for .btn-primary:', JSON.stringify(Object.keys(extrasOf('.btn-primary') ?? {})));
console.log('.title-outline extras:', JSON.stringify(extrasOf('.title-outline')));
console.log('.mode-card[pressed] extras:', JSON.stringify(extrasOf('.mode-card[aria-pressed="true"]')));
// HUD state
const byId = (id) => a1.doc.getElementById(id);
byId('screen-start').hidden = true; byId('hud').hidden = false; byId('timer-wrap').hidden = false; byId('combo-banner').hidden = false;
byId('combo-text').textContent = '3 连斩'; byId('combo-bonus').textContent = '+30';
byId('score').textContent = '42';
const lives = byId('lives'); lives.replaceChildren(...[0,1,2].map(() => a1.doc.createElement('span')));
lives.children[2].classList.add('lost');
const buffs = byId('buffs'); const chip = a1.doc.createElement('span'); chip.className = 'buff buff-freeze';
const ic = a1.doc.createElement('i'); ic.textContent = '❄'; const lb = a1.doc.createElement('span'); lb.textContent = '3s'; chip.append(ic, lb); buffs.replaceChildren(chip);
const h = dump('GAMEPLAY HUD (mutated)', a1);
console.log('\nhud score anim:', JSON.stringify(r.getAnimationStyle?.(byId('score'))));
console.log('lives[0] extras:', JSON.stringify(r.getBoxExtras?.(lives.children[0])));
console.log('lives[2].lost extras:', JSON.stringify(r.getBoxExtras?.(lives.children[2])));
console.log('chip extras:', JSON.stringify(r.getBoxExtras?.(chip)));
console.log('combo anim:', JSON.stringify(r.getAnimationStyle?.(byId('combo-banner'))));
console.log('toast (still hidden) extras:', JSON.stringify(r.getBoxExtras?.(byId('toast'))));
byId('toast').hidden = false; byId('toast').textContent = '炸弹！'; byId('toast').classList.add('is-bad');
dump('HUD+TOAST', a1);
console.log('toast is-bad extras:', JSON.stringify(r.getBoxExtras?.(byId('toast'))));
// mobile viewport media queries
const gl2 = helpers.createMockGL2({});
const p2 = helpers.createFakePlatform({ gl: gl2, viewport: { width: 390, height: 700, dpr: 2 } });
let wb; try { wb = helpers.readFontShaperWasm(); } catch {}
const a2 = createAir1RuntimeAssembly({ html, cssTexts: [css], platform: p2, shaperWasmBytes: wb, viewport: { width: 390, height: 700 } });
const f2 = a2.renderFrame(16); const d2 = a2.diagnostics();
console.log(`\n=== MOBILE 390x700 rendered=${f2.rendered} boxes=${f2.drawnBoxes} textRuns=${f2.drawnTextRuns} glyphs=${f2.drawnGlyphs}`);
for (const run of (d2.renderedRuns ?? []).slice(0, 30)) console.log(' ', run.kind, JSON.stringify(run.rect), run.text ? JSON.stringify(run.text) : '');
