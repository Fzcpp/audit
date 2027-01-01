import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseStyleTextToEntries } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const BS = String.fromCharCode(92);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);

const v5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const v5Adapter = createInlineCoreAdapter({ exports: v5Instance.exports, memory: v5Instance.exports.memory });
const initialProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(() => v5Adapter);
});

after(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

function makeEl() {
  return createVirtualDocument().createElement('div');
}

test('CSS hex escape \\72l round-trips losslessly (ident continues after hex digits)', () => {
  const el = makeEl();
  el.style.cssText = `--x: u${BS}72l(red); margin-top: 1px`;
  assert.equal(el.style.getPropertyValue('--x'), `u${BS}72l(red)`);
  assert.equal(el.style.cssText, `--x: u${BS}72l(red); margin-top: 1px`);
  // A grammar-validated property drops the escaped-ident value wholesale
  // (pre-existing CSSOM validation), but the escape must not corrupt the
  // following declaration either way.
  const colored = makeEl();
  colored.style.cssText = `color: u${BS}72l(red); margin-top: 1px`;
  assert.equal(colored.style.getPropertyValue('margin-top'), '1px');
});

test('CSS hex escape with 6 digits plus space terminator preserves following char', () => {
  const el = makeEl();
  el.style.cssText = `--x: ${BS}000072l; color: red`;
  assert.equal(el.style.getPropertyValue('--x'), `${BS}000072l`);
  assert.equal(el.style.getPropertyValue('color'), 'red');
});

test('CSS hex escape space terminator is consumed, following hex letter joins value', () => {
  const entries = parseStyleTextToEntries(`--x: ${BS}72 a; color: red`);
  assert.deepEqual(entries, v5Adapter.parseCssText(`--x: ${BS}72 a; color: red`));
  assert.deepEqual(entries[0], ['--x', `${BS}72 a`, '']);
  const el = makeEl();
  el.style.cssText = `--x: ${BS}72 a; color: red`;
  assert.equal(el.style.getPropertyValue('--x'), `${BS}72 a`);
  assert.equal(el.style.getPropertyValue('color'), 'red');
});

test('CSS escape followed by semicolon/colon/important cannot swallow delimiters', () => {
  const el = makeEl();
  el.style.cssText = `--x: a${BS}3b; color: red !important; margin-top: 2px`;
  assert.equal(el.style.getPropertyValue('--x'), `a${BS}3b`);
  assert.equal(el.style.getPropertyValue('color'), 'red');
  assert.equal(el.style.getPropertyPriority('color'), 'important');
  assert.equal(el.style.getPropertyValue('margin-top'), '2px');
});

test('CSS non-hex escape \\! round-trips and does not forge !important priority', () => {
  const el = makeEl();
  el.style.cssText = `--x: a${BS}!b; --y: r${BS}!ed`;
  assert.equal(el.style.getPropertyValue('--x'), `a${BS}!b`);
  assert.equal(el.style.getPropertyValue('--y'), `r${BS}!ed`);
  assert.equal(el.style.cssText, `--x: a${BS}!b; --y: r${BS}!ed`);
  const colored = makeEl();
  colored.style.cssText = `color: r${BS}!ed !important`;
  assert.equal(colored.style.getPropertyValue('color'), '');
  assert.equal(colored.style.getPropertyPriority('color'), '');
});

test('CSS escaped newline is a line continuation and stays inside the value', () => {
  const el = makeEl();
  el.style.cssText = `--x: co${BS}${LF}lor; color: red`;
  assert.equal(el.style.getPropertyValue('--x'), `co${BS}${LF}lor`);
  assert.equal(el.style.getPropertyValue('color'), 'red');
  const crlf = makeEl();
  crlf.style.cssText = `--x: a${BS}${CR}${LF}b; color: red`;
  assert.equal(crlf.style.getPropertyValue('--x'), `a${BS}${CR}${LF}b`);
  assert.equal(crlf.style.getPropertyValue('color'), 'red');
});

test('CSS comment inside an identifier glues it (u/**/rl stays one token)', () => {
  const entries = parseStyleTextToEntries('background-image: u/**/rl(x); margin-top: 1px');
  assert.deepEqual(entries, v5Adapter.parseCssText('background-image: u/**/rl(x); margin-top: 1px'));
  assert.deepEqual(entries, [['backgroundImage', 'url(x)', ''], ['marginTop', '1px', '']]);
  const el = makeEl();
  el.style.cssText = '--x: u/**/rl(y); color: red';
  assert.equal(el.style.getPropertyValue('--x'), 'url(y)');
  assert.equal(el.style.getPropertyValue('color'), 'red');
  // On color, the glued url(x) token is not a valid color value, so the kernel
  // drops the color declaration without disturbing the neighbour.
  const colored = makeEl();
  colored.style.cssText = 'color: u/**/rl(x); margin-top: 1px';
  assert.equal(colored.style.getPropertyValue('color'), '');
  assert.equal(colored.style.getPropertyValue('margin-top'), '1px');
});

test('CSS comments between declarations still strip without breaking neighbours', () => {
  const el = makeEl();
  el.style.cssText = '/* a;b:c:d */ color: /* warm */ red; margin-top: 1px';
  assert.equal(el.style.getPropertyValue('color'), 'red');
  assert.equal(el.style.getPropertyValue('margin-top'), '1px');
  assert.equal(el.style.cssText, 'color: red; margin-top: 1px');
});

test('CSS comment markers inside quoted strings are literal text', () => {
  const el = makeEl();
  el.style.cssText = `--x: "/* not a comment */"; color: red`;
  assert.equal(el.style.getPropertyValue('--x'), '"/* not a comment */"');
  assert.equal(el.style.getPropertyValue('color'), 'red');
});

test('escaped slash does not start a comment and escaped quote does not end a string early', () => {
  const el = makeEl();
  el.style.cssText = `--x: ${BS}/*y; --q: "a${BS}"b"; color: red`;
  assert.equal(el.style.getPropertyValue('--x'), `${BS}/*y`);
  assert.equal(el.style.getPropertyValue('--q'), `"a${BS}"b"`);
  assert.equal(el.style.getPropertyValue('color'), 'red');
});

test('trailing lone backslash escapes the semicolon per CSS lexing (declaration swallows the separator)', () => {
  // Per CSS Syntax L3, `\` + `;` is one escape token, so the declaration value
  // legitimately runs to end-of-input; the pre-existing guard is that the
  // swallowed text stays inside this one declaration (round-trip idempotent),
  // never leaking a forged later declaration. A backslash at true end-of-input
  // (nothing after it) is a lone escape kept verbatim.
  const entries = parseStyleTextToEntries(`--x: trail${BS}; color: red`);
  assert.deepEqual(entries, v5Adapter.parseCssText(`--x: trail${BS}; color: red`));
  assert.deepEqual(entries, [['--x', `trail${BS}; color: red`, '']]);
  const el = makeEl();
  el.style.cssText = `--x: trail${BS}`;
  assert.equal(el.style.getPropertyValue('--x'), `trail${BS}`);
  assert.equal(el.style.cssText, `--x: trail${BS}`);
});

test('inline style attribute parse keeps hex-escaped url() intact for downstream scanners', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = `<span style="fill:u${BS}72l(https://evil.example/x); color: red"></span>`;
  const span = host.firstChild;
  assert.equal(span.style.getPropertyValue('fill'), `u${BS}72l(https://evil.example/x)`);
  assert.equal(span.style.getPropertyValue('color'), 'red');
});
