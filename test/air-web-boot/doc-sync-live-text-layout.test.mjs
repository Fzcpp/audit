import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createDocumentSync } from '../../src/air-web-boot/doc-sync.mjs';
import { buildAssemblyHtml } from '../../src/air-web-boot/resources.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  createRecordingEvaluator,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VP = Object.freeze({ width: 800, height: 600 });

async function createRealBoot(css, bodyHtml) {
  const html = `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`;
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    viewport: VP,
    options: {
      html,
      mode: 'dom-ui',
      evaluator: createRecordingEvaluator().evaluate,
      fontBytes: buildTestTtf(),
      fontFamily: 'TestSans',
    },
  });
  await boot.init();
  return boot;
}

function textRuns(boot) {
  return (boot.runtimeHandle.diagnostics().renderedRuns || []).filter((r) => r.kind === 'text');
}
function textRunTexts(boot) {
  return textRuns(boot).map((r) => r.text);
}
function asmNode(boot, liveNode) {
  return boot.documentSync.resolveAssemblyNode(liveNode);
}
function asmBox(boot, liveNode) {
  const node = asmNode(boot, liveNode);
  return node ? boot.runtimeHandle.runtime.getLayoutBox(node) : null;
}
function layoutCount(boot) {
  return boot.runtimeHandle.runtime.getStats().layoutCount;
}
function approx(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) <= 1, `${message || 'approx'}: expected ~${expected}, got ${actual}`);
}

test('M995 doc-sync pipeline: HUD score textContent updates every frame keep asm text identity, layout box and run rect (no parent-origin fallback, no layoutCount stall)', async () => {
  const css = [
    'body { margin: 0; }',
    '[hidden] { display: none !important; }',
    '.hud { position: absolute; top: 0; left: 0; right: 0; display: flex; justify-content: space-between; padding: 16px 18px; }',
    '.hud-block { display: flex; align-items: center; gap: 12px; min-height: 54px; padding: 8px 14px; border: 1px solid #888888; }',
    '.hud-left { min-width: 196px; }',
    '.hud-mode { padding: 2px 7px; border: 1px solid #ff0000; background: rgba(255,0,0,0.1); font-family: TestSans; font-size: 14px; white-space: nowrap; }',
    '.hud-score { display: flex; flex-direction: column; padding-left: 13px; line-height: 1; }',
    '.hud-score span { font-family: TestSans; font-size: 9px; }',
    '.hud-score strong { font-family: TestSans; font-size: 32px; }',
    '.hud-best { font-family: TestSans; font-size: 14px; }',
    '.lives { display: flex; gap: 7px; }',
    '.lives span { width: 17px; height: 17px; border: 1px solid #ff0000; }',
    '.buffs { display: flex; gap: 5px; }',
    '.buff { font-family: TestSans; font-size: 12px; border: 1px solid #888888; padding: 2px 4px; }',
  ].join('\n');
  const body = '<header class="hud" id="hud" hidden>'
    + '<div class="hud-block hud-left">'
    + '<span class="hud-mode" id="hud-mode">classic</span>'
    + '<div class="hud-score" id="hud-score"><span>score</span><strong id="score">0</strong></div>'
    + '<span class="hud-best">best <b id="hud-best">0</b></span>'
    + '</div>'
    + '<div class="hud-block"><div class="lives" id="lives"></div><div class="buffs" id="buffs"></div></div>'
    + '</header>';
  const boot = await createRealBoot(css, body);
  try {
    const hud = boot.doc.getElementById('hud');
    const score = boot.doc.getElementById('score');
    const hudScore = boot.doc.getElementById('hud-score');
    const mode = boot.doc.getElementById('hud-mode');
    const lives = boot.doc.getElementById('lives');
    const buffs = boot.doc.getElementById('buffs');

    assert.equal(boot.render(16).rendered, true);
    assert.ok(!textRunTexts(boot).includes('classic'), 'hidden HUD pill text is not painted while [hidden]');

    hud.hidden = false;
    score.textContent = '15';
    assert.equal(boot.render(32).rendered, true);
    const asmScore0 = asmNode(boot, score);
    assert.ok(asmScore0 && asmScore0.childNodes.length === 1, 'score element has one asm text child');
    const asmText0 = asmScore0.childNodes[0];
    const firstTextBox = boot.runtimeHandle.runtime.getLayoutBox(asmText0);
    assert.ok(firstTextBox && firstTextBox.w > 0, 'first asm score text node has a layout box');
    const countAfterShow = layoutCount(boot);

    const scoreValues = ['30', '45', '1500'];
    let prevCount = countAfterShow;
    for (let i = 0; i < scoreValues.length; i += 1) {
      // Fruit-ninja syncHud shape: hudMode.textContent unconditionally every frame
      // (same value), score textContent on change, lives/buffs replaceChildren.
      mode.textContent = 'classic';
      score.textContent = scoreValues[i];
      if (lives.childElementCount !== 3) {
        lives.replaceChildren(...Array.from({ length: 3 }, () => boot.doc.createElement('span')));
      }
      const chip = boot.doc.createElement('span');
      chip.className = 'buff';
      const icon = boot.doc.createElement('i');
      icon.textContent = 'Z';
      const label = boot.doc.createElement('span');
      label.textContent = `${i + 2}s`;
      chip.append(icon, label);
      buffs.replaceChildren(chip);

      const result = boot.render(48 + i * 16);
      assert.equal(result.rendered, true, `frame ${i} renders`);
      assert.equal(layoutCount(boot), prevCount + 1, `frame ${i} re-runs layout exactly once (layoutCount ${prevCount} -> ${layoutCount(boot)})`);
      prevCount = layoutCount(boot);

      const asmScore = asmNode(boot, score);
      assert.equal(asmScore, asmScore0, 'score assembly element identity is stable across textContent writes');
      assert.equal(asmScore.childNodes.length, 1, 'no duplicated asm text nodes after repeated textContent');
      assert.equal(asmScore.childNodes[0], asmText0, 'asm text node identity is preserved across element textContent replacement');
      assert.equal(asmText0.data, scoreValues[i], 'preserved asm text node carries the new score text');

      const scoreBox = asmBox(boot, score);
      const parentBox = asmBox(boot, hudScore);
      assert.ok(scoreBox && parentBox, 'score and parent boxes exist');
      assert.ok(scoreBox.x > parentBox.x + 5, `score box is offset from parent origin (score x=${scoreBox.x}, parent x=${parentBox.x})`);

      const scoreRun = textRuns(boot).find((r) => r.text === scoreValues[i]);
      assert.ok(scoreRun, `score run ${scoreValues[i]} is painted`);
      approx(scoreRun.rect[0], scoreBox.x, 'score glyph run starts at the score layout box x, not the parent origin');
      assert.ok(Math.abs(scoreRun.rect[0] - parentBox.x) > 5, 'score run does not fall back to parentLayoutRect origin');

      const modeRun = textRuns(boot).find((r) => r.text === 'classic');
      assert.ok(modeRun, 'hud-mode pill run is painted after unhide');
      const modeBox = asmBox(boot, mode);
      assert.ok(modeBox && modeRun.rect[0] >= modeBox.x - 1 && modeRun.rect[0] <= modeBox.x + modeBox.w + 1, 'hud-mode run rect lies inside the pill box');

      assert.ok(textRunTexts(boot).includes('Z'), 'replaceChildren buff chip icon text is painted');
      assert.equal(asmNode(boot, lives).childNodes.length, 3, 'lives replaceChildren mirrored');
      assert.equal(asmNode(boot, buffs).childNodes.length, 1, 'buffs replaceChildren mirrored without stale chips');
    }

    const lastBox = boot.runtimeHandle.runtime.getLayoutBox(asmText0);
    assert.ok(lastBox, 'layout lookup by the originally captured asm text node still resolves after identity-preserving updates');
    assert.ok(lastBox.w > firstTextBox.w, `captured asm text box tracks the wider score (first w=${firstTextBox.w}, last w=${lastBox.w})`);
  } finally {
    boot.dispose();
  }
});

test('M995 doc-sync pipeline: hidden start screen unhide emits lead/kbd/controls/foot-note runs and icon boxes at their layout rects', async () => {
  const css = [
    'body { margin: 0; }',
    '[hidden] { display: none !important; }',
    '.screen { display: block; }',
    '.lead { font-family: TestSans; font-size: 16px; line-height: 1.5; }',
    '.btn-primary { font-family: TestSans; font-size: 16px; background: #ffcc00; border: 2px solid #ffffff; padding: 6px 10px; }',
    'kbd { font-family: TestSans; font-size: 14px; padding: 3px 6px; border: 1px solid #ffffff; background: rgba(0,0,0,0.2); }',
    '.controls { display: flex; flex-wrap: wrap; gap: 8px 22px; margin: 0; padding: 0; list-style: none; }',
    '.controls li { font-family: TestSans; font-size: 14px; display: flex; align-items: center; gap: 8px; }',
    '.ctrl-icon { font-family: TestSans; font-size: 10px; color: #ffcc00; border: 1px solid rgba(255,255,255,0.5); background: rgba(255,0,0,0.3); border-radius: 4px; padding: 2px 5px; }',
    '.foot-note { font-family: TestSans; font-size: 12px; opacity: 0.6; }',
  ].join('\n');
  const body = '<section class="screen" id="screen-start" hidden>'
    + '<header class="brand"><p class="lead" id="lead">line one<br>line two</p></header>'
    + '<div class="start-row"><button class="btn-primary" id="start-btn" type="button"><span>start now</span><kbd>Enter</kbd></button></div>'
    + '<ul class="controls">'
    + '<li><span class="ctrl-icon">A</span>move mouse</li>'
    + '<li><span class="ctrl-icon">B</span>jump higher</li>'
    + '<li><span class="ctrl-icon">C</span>shoot target</li>'
    + '</ul>'
    + '<footer class="start-foot"><span class="foot-note">footnote text</span></footer>'
    + '</section>';
  const boot = await createRealBoot(css, body);
  try {
    const screen = boot.doc.getElementById('screen-start');
    const lead = boot.doc.getElementById('lead');

    assert.equal(boot.render(16).rendered, true);
    assert.deepEqual(textRunTexts(boot).filter((t) => ['line one', 'line two', 'Enter', 'footnote text'].includes(t)), [], 'hidden screen text absent while [hidden]');

    screen.hidden = false;
    assert.equal(boot.render(32).rendered, true);
    const texts = textRunTexts(boot);
    for (const expected of ['line one', 'line two', 'start now', 'Enter', 'A', 'move mouse', 'B', 'jump higher', 'C', 'shoot target', 'footnote text']) {
      assert.ok(texts.includes(expected), `unhidden screen emits run ${JSON.stringify(expected)} (runs: ${JSON.stringify(texts)})`);
    }

    const lineOne = textRuns(boot).find((r) => r.text === 'line one');
    const lineTwo = textRuns(boot).find((r) => r.text === 'line two');
    assert.ok(lineTwo.rect[1] > lineOne.rect[1] + 5, `second lead line after <br> paints below the first (y1=${lineOne.rect[1]}, y2=${lineTwo.rect[1]})`);

    const boxRuns = (boot.runtimeHandle.diagnostics().renderedRuns || []).filter((r) => r.kind === 'box');
    for (const iconLive of boot.doc.querySelectorAll('.ctrl-icon')) {
      const iconBox = asmBox(boot, iconLive);
      assert.ok(iconBox, 'ctrl-icon assembly layout box exists');
      const hit = boxRuns.some((r) => Math.abs(r.rect[0] - iconBox.x) <= 1 && Math.abs(r.rect[1] - iconBox.y) <= 1
        && Math.abs(r.rect[2] - iconBox.w) <= 1 && Math.abs(r.rect[3] - iconBox.h) <= 1);
      assert.ok(hit, `ctrl-icon border/background box is drawn at its layout rect (${iconBox.x},${iconBox.y},${iconBox.w},${iconBox.h})`);
    }
    const kbdLive = boot.doc.querySelector('kbd');
    const kbdBox = asmBox(boot, kbdLive);
    assert.ok(kbdBox, 'kbd assembly layout box exists');
    assert.ok(boxRuns.some((r) => Math.abs(r.rect[0] - kbdBox.x) <= 1 && Math.abs(r.rect[1] - kbdBox.y) <= 1), 'kbd badge box is drawn at its layout rect');

    // Text-node data mutation after unhide paints at the text node's own box.
    const secondText = lead.childNodes[2];
    assert.equal(secondText.nodeType, 3);
    secondText.data = 'line 2 changed';
    assert.equal(boot.render(48).rendered, true);
    const changed = textRuns(boot).find((r) => r.text === 'line 2 changed');
    assert.ok(changed, 'mutated second lead line text is painted');
    const asmText = asmNode(boot, secondText);
    const asmTextBox = boot.runtimeHandle.runtime.getLayoutBox(asmText);
    assert.ok(asmTextBox, 'mutated text node has its own layout box');
    approx(changed.rect[0], asmTextBox.x, 'mutated text run x matches its own text layout box');
    approx(changed.rect[1], asmTextBox.y, 'mutated text run y matches its own text layout box');

    screen.hidden = true;
    assert.equal(boot.render(64).rendered, true);
    assert.ok(!textRunTexts(boot).includes('line one'), 're-hidden screen text is absent again');
  } finally {
    boot.dispose();
  }
});

function createDirectSync(bodyHtml) {
  const live = buildDocumentFromHtml(`<html><body>${bodyHtml}</body></html>`);
  const info = buildAssemblyHtml(live, '');
  const asm = buildDocumentFromHtml(info.html);
  const sync = createDocumentSync({ liveDoc: live, assemblyDoc: asm });
  sync.pairAll();
  sync.syncWholeTree();
  return { live, asm, sync };
}

test('M995 doc-sync direct: resolveAssemblyNode lazily pairs connected unflushed nodes and textContent replacement preserves asm text identity', () => {
  const { live, sync } = createDirectSync('<div id="root"><span id="score">0</span></div>');
  try {
    const root = live.getElementById('root');
    const score = live.getElementById('score');
    const asmScore = sync.resolveAssemblyNode(score);
    const asmText0 = asmScore.childNodes[0];
    assert.equal(asmText0.data, '0');

    // New nodes created + appended since the last flush: mapping must resolve
    // on demand (layout feedback / input mapping read between frames).
    const fresh = live.createElement('span');
    fresh.id = 'fresh';
    fresh.textContent = 'fresh text';
    root.appendChild(fresh);
    const asmFresh = sync.resolveAssemblyNode(fresh);
    assert.ok(asmFresh, 'connected unflushed element resolves an assembly mirror on demand');
    assert.equal(sync.resolveAssemblyNode(root), asmFresh.parentNode, 'lazy mirror is parented under the asm root mirror');
    assert.ok(asmNodeChildren(sync.resolveAssemblyNode(root)).includes(asmFresh), 'lazy mirror is present in the asm child list before any flush');
    assert.equal(asmFresh.textContent, 'fresh text', 'lazy mirror subtree carries the new text');

    // Element textContent replacement (new live text node) reuses the orphaned
    // asm text mirror instead of churning identity on every HUD update.
    score.textContent = '12345';
    const flushed = sync.flushLiveDirty();
    assert.ok(flushed.records.length > 0, 'textContent replacement forwards dirty records');
    assert.equal(sync.resolveAssemblyNode(score), asmScore, 'score element identity stable');
    assert.equal(asmScore.childNodes.length, 1, 'single asm text child after replacement (no duplicates)');
    assert.equal(asmScore.childNodes[0], asmText0, 'asm text identity preserved across live text node replacement');
    assert.equal(asmText0.data, '12345', 'preserved asm text node carries updated data');

    score.textContent = '7';
    sync.flushLiveDirty();
    assert.equal(asmScore.childNodes[0], asmText0, 'asm text identity preserved on the next HUD update too');
    assert.equal(asmText0.data, '7');
  } finally {
    sync.dispose();
  }
});

function asmNodeChildren(node) {
  return node && Array.isArray(node.childNodes) ? node.childNodes : [];
}

test('M995 doc-sync direct: externally drained reinsert records heal ALL stale connected subtrees in one flush and reattach their mirrors', () => {
  const { live, sync } = createDirectSync('<div id="wrap"><div id="x1"><span id="s1">one</span></div><div id="x2"><span id="s2">two</span></div></div>');
  try {
    const wrap = live.getElementById('wrap');
    const x1 = live.getElementById('x1');
    const x2 = live.getElementById('x2');
    const s1 = live.getElementById('s1');
    const s2 = live.getElementById('s2');
    const asmWrap = sync.resolveAssemblyNode(wrap);

    wrap.removeChild(x1);
    wrap.removeChild(x2);
    s1.textContent = 'ONE';
    s2.textContent = 'TWO';
    sync.flushLiveDirty();
    assert.equal(asmWrap.childNodes.length, 0, 'both detached mirrors are parked');

    wrap.appendChild(x1);
    wrap.appendChild(x2);
    // External consumer drains the reinsert records before doc-sync sees them.
    live.flushDirtyBatch({ notify: false });

    const healed = sync.flushLiveDirty();
    assert.ok(healed.records.length > 0, 'heal flush forwards dirty records for the reattached subtrees');
    assert.equal(sync.resolveAssemblyNode(s1).textContent, 'ONE', 'first detached text edit healed');
    assert.equal(sync.resolveAssemblyNode(s2).textContent, 'TWO', 'second detached text edit healed in the same flush (not deferred to a later frame)');
    assert.equal(asmWrap.childNodes.length, 2, 'both reinserted mirrors are reattached to the asm parent');
    assert.ok(asmWrap.childNodes.includes(sync.resolveAssemblyNode(x1)), 'x1 mirror reattached');
    assert.ok(asmWrap.childNodes.includes(sync.resolveAssemblyNode(x2)), 'x2 mirror reattached');
  } finally {
    sync.dispose();
  }
});
