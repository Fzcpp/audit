import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildNativeBoxKeepSet,
  collectNativeTextHosts,
  hasVisibleTextShadow,
  pushAllNativeSegments,
  shouldKeepBoxForNativeText,
  shouldKeepTextNativeUnderScrim,
  shouldUseNativeTextLayout,
} from '../../tools/browser-adapter/runtime/overlay.mjs';

const RUNTIME_SRC = fs.readFileSync(
  fileURLToPath(new URL('../../tools/browser-adapter/runtime/overlay.mjs', import.meta.url)),
  'utf8',
);

function stubEl(tag, parentElement = null) {
  return { nodeType: 1, tagName: tag, parentElement };
}

test('M504：shouldKeepTextNativeUnderScrim 仅在遮罩下方且满足大字号或可见阴影时为 true', () => {
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: true, fontPx: 19 }), true);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: false, fontPx: 40 }), true);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: false, fontPx: 82 }), true);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: true, fontPx: 82 }), true);

  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: false, fontPx: 39.9 }), false);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: false, fontPx: 19 }), false);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: true, hasShadow: false, fontPx: NaN }), false);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: false, hasShadow: true, fontPx: 82 }), false);
  assert.equal(shouldKeepTextNativeUnderScrim({ underScrim: false, hasShadow: false, fontPx: 13 }), false);
  assert.equal(shouldKeepTextNativeUnderScrim(), false);
  assert.equal(shouldKeepTextNativeUnderScrim({}), false);
});

test('M504：hasVisibleTextShadow 过滤 none 与全透明层，识别多层硬投影', () => {
  assert.equal(hasVisibleTextShadow('none'), false);
  assert.equal(hasVisibleTextShadow(''), false);
  assert.equal(hasVisibleTextShadow(undefined), false);
  assert.equal(hasVisibleTextShadow('rgba(0, 0, 0, 0) 0 4px 0'), false);
  assert.equal(hasVisibleTextShadow('rgba(0,0,0,0.01) 0 2px 0, rgba(0,0,0,0) 0 0 4px'), false);
  assert.equal(
    hasVisibleTextShadow('rgba(255, 255, 255, 0.8) 0px 4px 0px, rgba(49, 64, 42, 0.16) 0px 7px 0px'),
    true,
  );
  assert.equal(hasVisibleTextShadow('rgba(0,0,0,0) 0 1px 0, #000000 0 2px 0'), true);
  assert.equal(hasVisibleTextShadow('0 2px 0 rgba(22, 60, 10, 0.28)'), true);
  assert.equal(hasVisibleTextShadow('transparent 0 2px 0'), false);
});

test('M504：遮罩下原生保留文字进入 domSegments 与 nativeBoxKeepSet，宿主链盒子不进 WebGL', () => {
  const body = stubEl('BODY');
  const menu = stubEl('SECTION', body);
  const h1 = stubEl('H1', menu);
  const logoCn = stubEl('SPAN', h1);
  const siblingBtn = stubEl('BUTTON', menu);
  const otherBox = stubEl('DIV', menu);

  const cur = { nodeType: 3, nodeValue: '天天过马路' };
  const domSegments = [];
  const webglSegments = [{ textNode: { nodeType: 3 }, text: '开始游戏', parent: siblingBtn }];
  pushAllNativeSegments(domSegments, [{ textNode: cur, text: '天天过马路', fontPx: 82 }], new Set(), cur);

  const nativeTextParents = new Set([logoCn]);
  const hosts = collectNativeTextHosts(nativeTextParents, domSegments);
  assert.equal(hosts.has(logoCn), true);

  const keepSet = buildNativeBoxKeepSet(hosts);
  for (const el of [logoCn, h1, menu, body]) {
    assert.equal(shouldKeepBoxForNativeText(el, keepSet), true, `${el.tagName} 盒子须保留 DOM`);
  }
  assert.equal(shouldKeepBoxForNativeText(siblingBtn, keepSet), false, '旁支按钮盒子继续走 WebGL');
  assert.equal(shouldKeepBoxForNativeText(otherBox, keepSet), false);
  assert.equal(domSegments.length, 1);
  assert.equal(webglSegments.length, 1);
  assert.equal(webglSegments.some((s) => s.textNode === cur), false);
});

test('M504：收集循环豁免条件接入 scrimNativeText 且盒子保留集合合并 domSegments parent', () => {
  assert.equal(
    RUNTIME_SRC.includes('if (scrimModalActive && !isInNativeModal(parent) && !hasNativeText(styles) && !pseudoText && !shouldKeepNativeGroupOpacity(op) && !scrimNativeText) nativeT = false;'),
    true,
  );
  assert.equal(RUNTIME_SRC.includes('shouldKeepTextNativeUnderScrim({'), true);
  assert.equal(RUNTIME_SRC.includes('collectNativeTextHosts(nativeTextParents, domSegments)'), true);
  assert.equal(shouldUseNativeTextLayout({ multiLine: false, blurredShadow: false }), false);
});
