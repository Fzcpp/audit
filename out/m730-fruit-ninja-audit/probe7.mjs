// M730 probe7: minimal repros — (a) display:flex + justify/align center on h1-like
// container with text spans; (b) empty textarea-like button shrink; (c) svg in button.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const auditRoot = join(here, '..', '..');
const imp = (p) => import(pathToFileURL(join(auditRoot, p)).href);
const { createAir1RuntimeAssembly } = await imp('src/air-assembly/assembly.mjs');
const helpers = await imp('test/air-assembly/helpers.mjs');
function build(html, css, vp = { width: 800, height: 600 }) {
  const gl = helpers.createMockGL2({});
  const platform = helpers.createFakePlatform({ gl, viewport: { width: vp.width, height: vp.height, dpr: 1 } });
  let wb; try { wb = helpers.readFontShaperWasm(); } catch {}
  const asm = createAir1RuntimeAssembly({ html, cssTexts: [css], platform, shaperWasmBytes: wb, viewport: { width: vp.width, height: vp.height } });
  asm.renderFrame(16);
  return { asm, gl };
}
function show(label, html, css, sels) {
  const { asm } = build(html, css);
  const lt = asm.layoutEngine.layoutTree(asm.root, { viewport: { width: 800, height: 600 } });
  console.log(`\n## ${label}`);
  for (const sel of sels) {
    const el = asm.doc.querySelector(sel);
    const b = el ? lt.nodes.get(el) : null;
    console.log(` ${sel}: ${b ? JSON.stringify([b.x, b.y, b.w, b.h]) : 'NO BOX'} runs=${(asm.diagnostics().renderedRuns ?? []).filter((r) => JSON.stringify(r.rect) === JSON.stringify([b?.x, b?.y, b?.w, b?.h])).length}`);
  }
  console.log(' runs:', (asm.diagnostics().renderedRuns ?? []).map((r) => `${r.kind}${JSON.stringify(r.rect)}${r.text ? ' ' + JSON.stringify(r.text) : ''}`).join(' | '));
}
// (a) h1 flex center, spans with text + empty slash span with width/height
show('flex-center h1 + slash',
  '<div id="app"><h1 class="t"><span class="a">AA</span><span class="s"></span><span class="b">BB</span></h1></div>',
  `.t{display:flex;align-items:center;justify-content:center;gap:10px;font-size:40px} .s{width:50px;height:10px} #app{width:800px}`,
  ['.t', '.a', '.s', '.b']);
// (b) same but h1 display:block (UA) — control
show('block h1 control',
  '<div id="app"><h1 class="t"><span class="a">AA</span><span class="s"></span><span class="b">BB</span></h1></div>',
  `.t{font-size:40px;text-align:center} .s{width:50px;height:10px} #app{width:800px}`,
  ['.t', '.a', '.s', '.b']);
// (c) button with svg only, grid place-items center
show('icon button svg',
  '<div id="app"><button class="ic" type="button"><svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3"/></svg></button></div>',
  `.ic{display:grid;place-items:center;width:38px;height:38px} .ic svg{width:19px;height:19px} #app{width:800px}`,
  ['.ic', '.ic svg']);
// (d) button text+span (start btn shape)
show('primary button text+kbd',
  '<div id="app"><button class="btn" type="button"><span>GO</span><kbd>Enter</kbd></button></div>',
  `.btn{display:inline-flex;align-items:center;gap:10px;min-width:228px;min-height:54px} #app{width:800px}`,
  ['.btn', '.btn span', 'kbd']);
