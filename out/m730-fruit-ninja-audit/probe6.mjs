// M730 probe6: targeted checks — slash box, start-btn box, svg paths, shadow instances, hover.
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
const gl = helpers.createMockGL2({});
const platform = helpers.createFakePlatform({ gl, viewport: { width: 1280, height: 800, dpr: 1 } });
let wb; try { wb = helpers.readFontShaperWasm(); } catch {}
const asm = createAir1RuntimeAssembly({ html, cssTexts: [css], platform, shaperWasmBytes: wb, viewport: { width: 1280, height: 800 } });
const doc = asm.doc; const r = asm.styleResolver;
asm.renderFrame(16);
const eb = (el) => { try { return doc.getBoundingClientRect(el); } catch { return null; } };
for (const sel of ['.title-slash','.title-outline','.mode-card','#start-btn','.eyebrow i','.mode-mark','.game-title','.controls li']) {
  const el = doc.querySelector(sel);
  console.log(sel, 'getBoundingClientRect:', eb(el) ? JSON.stringify(eb(el)).slice(0,200) : String(eb(el)));
}
// layout nodes map details for slash
const lt = asm.layoutEngine.layoutTree(asm.root, { viewport: { width: 1280, height: 800 } });
const slash = doc.querySelector('.title-slash');
console.log('slash layout:', JSON.stringify(lt.nodes.get(slash)));
const h1 = doc.querySelector('.game-title');
console.log('h1 layout:', JSON.stringify(lt.nodes.get(h1)));
const oi = doc.querySelector('.title-outline'), so = doc.querySelector('.title-solid');
console.log('outline layout:', JSON.stringify(lt.nodes.get(oi)));
console.log('solid layout:', JSON.stringify(lt.nodes.get(so)));
// rendered runs near title row y~150-260
const runs = asm.diagnostics().renderedRuns;
console.log('runs y in [140,280]:', runs.filter((x) => x.rect[1] >= 130 && x.rect[1] <= 290).map((x) => `${x.kind} ${JSON.stringify(x.rect)} ${x.text ?? ''}`).join('\n'));
// shadow instances: decode with posSize
const inst = helpers.decodeDrawInstances(gl);
console.log('sample inst[0]:', JSON.stringify(inst[0]).slice(0, 500));
console.log('sample inst[2]:', JSON.stringify(inst[2]).slice(0, 500));
// how many instances carry shadow-ish params? params/extra nonzero beyond defaults
const shadowy = inst.map((i, n) => [n, i]).filter(([, i]) => (i.extra && i.extra.some((v) => v !== 0)) || (i.params && i.params.some((v) => v !== 0)));
console.log('instances with nonzero extra/params:', shadowy.length, 'of', inst.length);
// SVG: hud visible, count path-ish instances? diagnostics runs kinds
const byId = (id) => doc.getElementById(id);
byId('screen-start').hidden = true; byId('hud').hidden = false;
asm.renderFrame(32);
const d2 = asm.diagnostics();
console.log('HUD runs:', (d2.renderedRuns).map((x) => `${x.kind} ${JSON.stringify(x.rect)} ${x.text ?? ''}`).join('\n'));
console.log('HUD frame:', JSON.stringify({ boxes: d2.drawnBoxes, runs: d2.drawnTextRuns, glyphs: d2.drawnGlyphs }));
// hover: air-input hover state? try resolver pseudo hover
const card = doc.querySelectorAll('.mode-card')[1];
console.log('card2 tag/class:', card.tagName, card.getAttribute('class'));
try { console.log('card pseudo hover content:', r.getPseudoContent?.(card, ':hover')); } catch (e) { console.log('hover err', String(e).slice(0,200)); }
console.log('doc pseudo states api:', Object.keys(doc).filter((k) => /pseudo|hover|pointer/i.test(k)).join(','));
