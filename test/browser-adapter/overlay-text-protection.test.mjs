import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildNativeBoxKeepSet,
  computeCumOpacity,
  computeTextAlpha,
  pushAllNativeSegments,
  shouldKeepBoxForNativeText,
  shouldKeepNativeGroupOpacity,
} from '../../tools/browser-adapter/runtime/overlay.mjs';

const RUNTIME_SRC = fs.readFileSync(
  fileURLToPath(new URL('../../tools/browser-adapter/runtime/overlay.mjs', import.meta.url)),
  'utf8',
);

function stubEl(tag, parentElement = null) {
  return { nodeType: 1, tagName: tag, parentElement };
}

test('M492 r5：computeCumOpacity 仅把祖先 opacity 各乘一次', () => {
  assert.equal(computeCumOpacity(1, [0.42, 1]), 0.42);
  assert.ok(Math.abs(computeCumOpacity(0.5, [0.4, 0.5]) - 0.1) < 1e-9);
  assert.equal(computeCumOpacity(undefined, undefined), 1);
});

test('M492 r5：computeTextAlpha 不重复乘 styles.opacity（防 0.42×0.42 二次衰减）', () => {
  const styles = { opacity: 0.42, cumOpacity: 0.42 };
  assert.ok(Math.abs(computeTextAlpha(1, styles) - 0.42) < 1e-9);
  assert.ok(computeTextAlpha(1, styles) > 0.4 && computeTextAlpha(1, styles) < 0.44);
  assert.ok(Math.abs(computeTextAlpha(0.5, { opacity: 0.5, cumOpacity: 0.25 }) - 0.125) < 1e-9);
  assert.equal(computeTextAlpha(1, {}), 1);
});

test('M492 r5：组透明度（祖先 opacity<1）元素保留原生 DOM 文字', () => {
  assert.equal(shouldKeepNativeGroupOpacity(0.42), true);
  assert.equal(shouldKeepNativeGroupOpacity(0.99), true);
  assert.equal(shouldKeepNativeGroupOpacity(1), false);
  assert.equal(shouldKeepNativeGroupOpacity(0.01), false);
  assert.equal(shouldKeepNativeGroupOpacity(NaN), false);
  assert.equal(RUNTIME_SRC.includes('shouldKeepNativeGroupOpacity(op)'), true);
});

test('M492 r5：原生文字宿主及其全部祖先盒子保留 DOM、不进 markB，旁支按钮不受影响', () => {
  const body = stubEl('BODY');
  const menu = stubEl('SECTION', body);
  menu.id = 'menu-screen';
  const h1 = stubEl('H1', menu);
  const tag = stubEl('SPAN', h1);
  const card = stubEl('BUTTON', menu);
  const badge = stubEl('SPAN', card);
  const plainBox = stubEl('DIV', menu);

  const keepSet = buildNativeBoxKeepSet(new Set([tag, badge]));
  for (const el of [tag, h1, menu, body, badge, card]) {
    assert.equal(shouldKeepBoxForNativeText(el, keepSet), true, `${el.tagName} 应保留原生背景`);
  }
  assert.equal(shouldKeepBoxForNativeText(plainBox, keepSet), false, '不含原生文字的面板盒子仍画 WebGL');
  assert.equal(shouldKeepBoxForNativeText(null, keepSet), false);

  const keepIdx = RUNTIME_SRC.indexOf('if (shouldKeepBoxForNativeText(el, nativeBoxKeepSet)) continue;');
  const pushBIdx = RUNTIME_SRC.indexOf('markB.push(el);');
  assert.ok(keepIdx > 0 && pushBIdx > keepIdx, 'markB.push 之前必须先跳过原生文字宿主链盒子');
});

test('M492 r5：文本两阶段收集保证 domSegments 与 webglSegments 的 textNode 互斥且跳过模态', () => {
  assert.equal(RUNTIME_SRC.includes('const seenTextNodes = new Set();'), true);
  assert.equal(RUNTIME_SRC.includes('seenTextNodes.add(s.textNode);'), true);
  const secondLoopIdx = RUNTIME_SRC.indexOf('const nativeHostStyle = new Map();');
  const afterSecondLoopIdx = RUNTIME_SRC.indexOf('const walker = doc.createTreeWalker', secondLoopIdx);
  assert.ok(secondLoopIdx > 0 && afterSecondLoopIdx > secondLoopIdx);
  const secondLoopSrc = RUNTIME_SRC.slice(secondLoopIdx, afterSecondLoopIdx);
  assert.equal(secondLoopSrc.includes('if (isInNativeModal(parent)) {'), true, '第二阶段必须跳过原生模态子树');
  assert.equal(secondLoopSrc.includes('if (seenTextNodes.has(cur)) continue;'), true);
  assert.equal(secondLoopSrc.includes('pushNativeText(nativeHost, parent, cur,'), true, '保留原生文字时 textParent 记真实父元素');
});

test('M492 r5：badge z-index 2147483003 高于 modal 2147483002，保证浮标始终可点', () => {
  const badgeZMatch = RUNTIME_SRC.match(/createBadge\(\)[\s\S]*?badge\.style\.cssText\s*=\s*\n?\s*'([^']+)'/);
  assert.ok(badgeZMatch, '应找到 createBadge 样式串');
  assert.ok(badgeZMatch[1].includes('z-index:2147483003'), 'badge 行内 z-index 须为 2147483003');
  assert.ok(2147483003 > 2147483002 && 2147483002 > 2147483001 && 2147483001 > 2147483000);
  assert.equal(RUNTIME_SRC.includes('[${MARK_MODAL}="1"]{z-index:2147483002!important}'), true);
});

test('M492 r5 P2-1：同一 Text 节点的多行分段全部进入 domSegments，且按 cur 跨调用去重', () => {
  const textNode = { nodeType: 3, nodeValue: '霓虹地铁线没有终点。变道、起跳、滑铲' };
  const otherNode = { nodeType: 3, nodeValue: '其它 WebGL 文字' };
  const parts = ['霓虹地铁线没有终', '点。变道、起跳、', '滑铲'];
  const segs = parts.map((t, i) => ({
    textNode,
    text: t,
    start: i * 8,
    end: i * 8 + t.length,
    lineIndex: i,
  }));
  const domSegments = [];
  const webglSegments = [{ textNode: otherNode, text: otherNode.nodeValue }];
  const seenTextNodes = new Set([otherNode]);

  const added = pushAllNativeSegments(domSegments, segs, seenTextNodes, textNode);
  assert.equal(added, 3);
  assert.equal(domSegments.length, 3);
  assert.deepEqual(domSegments.map((s) => s.text), parts);
  assert.deepEqual(domSegments.map((s) => s.lineIndex), [0, 1, 2]);
  assert.ok(domSegments.every((s) => s.nativeKept === true && s.textNode === textNode));
  assert.equal(seenTextNodes.has(textNode), true);

  const addedAgain = pushAllNativeSegments(domSegments, segs, seenTextNodes, textNode);
  assert.equal(addedAgain, 0);
  assert.equal(domSegments.length, 3, '同一 cur 再次调用不得重复添加');

  const domNodes = new Set(domSegments.map((s) => s.textNode));
  const webglNodes = new Set(webglSegments.map((s) => s.textNode));
  assert.equal([...domNodes].filter((n) => webglNodes.has(n)).length, 0);

  const emptyDom = [];
  const emptySeen = new Set();
  assert.equal(pushAllNativeSegments(emptyDom, [], emptySeen, textNode), 0);
  assert.equal(emptyDom.length, 0);
  assert.equal(emptySeen.has(textNode), true);
});

test('M492 r5 P2-1：pushNativeText 通过 pushAllNativeSegments 推入全部分段，无内层按 s.textNode 跳过丢行', () => {
  const fnStart = RUNTIME_SRC.indexOf('const pushNativeText = (');
  assert.ok(fnStart > 0, '应找到 pushNativeText 定义');
  const fnEnd = RUNTIME_SRC.indexOf('\n  };', fnStart);
  const fnSrc = RUNTIME_SRC.slice(fnStart, fnEnd);
  assert.equal(fnSrc.includes('pushAllNativeSegments(domSegments, segs, seenTextNodes, cur);'), true);
  assert.equal(fnSrc.includes('seenTextNodes.has(s.textNode)'), false, '内层不得按 s.textNode 跳过同节点后续行分段');
  assert.equal(fnSrc.includes('if (seenTextNodes.has(cur)) return;'), true, '入口保留按 cur 的跨调用去重');
});
