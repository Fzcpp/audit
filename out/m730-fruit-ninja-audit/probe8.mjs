// M730 probe8: why are pseudo boxes viewport-sized? direct layoutTree with hooks vs wrapper.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const auditRoot = join(here, '..', '..');
const imp = (p) => import(pathToFileURL(join(auditRoot, p)).href);
const { createAir1RuntimeAssembly } = await imp('src/air-assembly/assembly.mjs');
const helpers = await imp('test/air-assembly/helpers.mjs');
const HTML = '<div id="app"><button class="card" type="button"><span class="inner">X</span></button><span class="slash"></span></div>';
const CSS = `#app{width:800px} .card{position:relative;width:200px;height:80px} .card::before{content:"";position:absolute;inset:0;opacity:0} .slash{position:relative;width:50px;height:10px} .slash::after{content:"";position:absolute;inset:2px 3px;opacity:.65}`;
const gl = helpers.createMockGL2({});
const platform = helpers.createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
let wb; try { wb = helpers.readFontShaperWasm(); } catch {}
const asm = createAir1RuntimeAssembly({ html: HTML, cssTexts: [CSS], platform, shaperWasmBytes: wb, viewport: { width: 800, height: 600 } });
const doc = asm.doc; const r = asm.styleResolver;
const card = doc.querySelector('.card'); const slash = doc.querySelector('.slash');
console.log('pseudoRules:', r.getPseudoRules?.().length);
console.log('card ::before content:', JSON.stringify(r.getPseudoContent?.(card, '::before', { viewport: { width: 800, height: 600 } }))?.slice(0,300));
console.log('slash ::after content:', JSON.stringify(r.getPseudoContent?.(slash, '::after', { viewport: { width: 800, height: 600 } }))?.slice(0,300));
const rec = r.resolvePseudo?.(card, '::before', { viewport: { width: 800, height: 600 } });
console.log('card ::before record keys:', rec ? Object.keys(rec).join(',') : rec);
asm.renderFrame(16);
const lt = asm.layoutEngine.layoutTree(asm.root, { viewport: { width: 800, height: 600 } });
console.log('card box:', JSON.stringify(lt.nodes.get(card)));
console.log('slash box:', JSON.stringify(lt.nodes.get(slash)));
for (const [el, m] of lt.pseudos) for (const [pn, box] of m) console.log(' pseudo', el.getAttribute('class'), pn, JSON.stringify([box.x, box.y, box.w, box.h]));
console.log('runs:', (asm.diagnostics().renderedRuns ?? []).map((x) => `${x.kind}${JSON.stringify(x.rect)}${x.text ? ' ' + x.text : ''}`).join(' | '));
// direct js layout with explicit hooks (bypass wrapper) for comparison
const { createJsLayout } = await imp('src/air-layout/index.mjs');
const { createResolverLayoutHooks } = await imp('src/air-assembly/layout-options.mjs');
const hooks = createResolverLayoutHooks(r, { viewport: { width: 800, height: 600 } });
console.log('hooks keys:', Object.keys(hooks).join(','));
const jl = createJsLayout();
const lt2 = jl.layoutTree(asm.root, { viewport: { width: 800, height: 600 }, getPseudoStyle: hooks.getPseudoStyle, getPseudoContent: hooks.getPseudoContent, getPseudoBox: hooks.getPseudoBox });
console.log('direct card box:', JSON.stringify(lt2.nodes.get(card)));
for (const [el, m] of lt2.pseudos) for (const [pn, box] of m) console.log(' direct pseudo', el.getAttribute('class'), pn, JSON.stringify([box.x, box.y, box.w, box.h]));
