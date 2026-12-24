export async function runIndependentDomProbes(groupNum, opts = {}) {
  const app = globalThis.__typora || null;
  const shimWin = app && app.dom ? app.dom.window : null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const winObj = shimWin || window;
  const isTypora = !!app;

  const probes = [];
  const push = (id, claim, expected, actual, detail = '') => {
    let pass = false;
    try { pass = JSON.stringify(actual) === JSON.stringify(expected); } catch { pass = actual === expected; }
    probes.push({ id, claim, expected, actual, pass: !!pass, detail: detail ? String(detail) : '' });
  };
  const tryVal = (fn, fallback = null) => {
    try { return fn(); } catch (e) { return { __error: String(e && e.message || e) }; }
  };
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrames = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((r) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r());
        else setTimeout(r, 16);
      });
    }
  };
  const mount = () => {
    const host = doc.createElement('div');
    try { host.id = '__m33_probe_host_' + groupNum; } catch {}
    const parent = doc.body || doc.documentElement;
    parent.appendChild(host);
    return host;
  };
  const cleanup = (node) => {
    try { if (node && node.parentNode && node.parentNode.removeChild) node.parentNode.removeChild(node); else if (node && node.remove) node.remove(); } catch {}
  };
  const EventCtor = (winObj && winObj.Event) || globalThis.Event;

  try {
    if (groupNum === 1) {
      const host = mount();
      try {
        const el = doc.createElement('div');
        host.appendChild(el);
        el.dataset.foo = 'bar';
        const delRet = delete el.dataset.foo;
        push('a1-delete-removes-attr', 'delete el.dataset.foo 移除 data-foo', { attr: null, inOp: false, ret: true },
          { attr: tryVal(() => el.getAttribute('data-foo')), inOp: tryVal(() => 'foo' in el.dataset), ret: delRet });

        el.dataset.myLongKey = 'v1';
        delete el.dataset.myLongKey;
        push('a1-camelcase-delete', 'delete dataset.myLongKey 移除 data-my-long-key', null, tryVal(() => el.getAttribute('data-my-long-key')));

        el.dataset.keepMe = 'yes';
        delete el.dataset.missingKey;
        const keys = tryVal(() => Object.keys(el.dataset).sort());
        push('a1-ownkeys-reflects-attrs', 'Object.keys(dataset) 只包含现存 data-* 键', ['keepMe'], keys);

        push('a1-absent-descriptor', '不存在键的 descriptor 为 undefined', true,
          tryVal(() => Object.getOwnPropertyDescriptor(el.dataset, 'definitelyAbsent') === undefined));

        const delayed = doc.createElement('div');
        host.appendChild(delayed);
        delayed.dataset.dragged = '1';
        setTimeout(() => { try { delete delayed.dataset.dragged; } catch {} }, 30);
        await delay(100);
        push('a1-deferred-delete', 'setTimeout 里 delete el.dataset.dragged 最终移除属性', null, tryVal(() => delayed.getAttribute('data-dragged')));
      } finally { cleanup(host); }
    } else if (groupNum === 3) {
      const host = mount();
      try {
        const d = doc.createElement('div');
        host.appendChild(d);
        d.setAttribute('data-count', 123);
        push('a3-setattr-string-coerce', 'setAttribute(name, 123) 存字符串 "123"', 'string', tryVal(() => typeof d.getAttribute('data-count')));
        d.setAttribute('DATA-UPPER', 'x');
        push('a3-setattr-lowercase-name', 'HTML setAttribute 属性名转小写', 'x', tryVal(() => d.getAttribute('data-upper')));
        d.style.color = 'rgb(1, 2, 3)';
        d.setAttribute('style', 'color: rgb(7, 8, 9)');
        push('a3-style-attr-reflect', 'setAttribute("style",...) 同步内联 style 对象', 'rgb(7, 8, 9)', tryVal(() => d.style.color));

        const dataSvg = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="24" height="24"%3E%3Crect width="24" height="24" fill="%23ff0000"/%3E%3C/svg%3E';
        const im = doc.createElement('img');
        host.appendChild(im);
        im.setAttribute('src', dataSvg);
        for (let i = 0; i < 40 && !(im.complete && im.naturalWidth > 0); i += 1) await delay(30);
        const before = { complete: tryVal(() => im.complete), nw: tryVal(() => im.naturalWidth) };
        let loads = 0;
        try { im.addEventListener('load', () => { loads += 1; }); } catch {}
        im.src = tryVal(() => im.src) || dataSvg;
        const syncAfterAssign = { complete: tryVal(() => im.complete), nw: tryVal(() => im.naturalWidth) };
        await delay(80);
        const c = tryVal(() => im.cloneNode(false));
        push('a3-imgsrc-same-assign-complete', 'img.src 同值重赋同步保持 complete 与 naturalWidth', before, syncAfterAssign, JSON.stringify({ extraLoads80ms: loads }));
        if (before.complete === true && before.nw > 0) {
          push('a3-img-clone-complete', '已加载 img 的 cloneNode(false) 立即 complete=true', true, tryVal(() => c && c.complete));
        }

        const relImg = doc.createElement('img');
        try { relImg.setAttribute('src', './rel-icon-probe.png'); } catch {}
        const pageHref = tryVal(() => (shimWin && shimWin.location && shimWin.location.href) || (globalThis.location && globalThis.location.href) || '');
        const gotRel = tryVal(() => relImg.src);
        let expectedAbs = '';
        try { expectedAbs = new URL('./rel-icon-probe.png', (typeof location !== 'undefined' && location.href) || pageHref || 'http://127.0.0.1/').href; } catch {}
        push('a3-imgsrc-absolute-reflection', 'img.src getter 返回基于文档 URL 解析的绝对地址', expectedAbs, gotRel, `shimOrWinHref=${pageHref} hostHref=${typeof location !== 'undefined' ? location.href : ''}`);
      } finally { cleanup(host); }
    } else if (groupNum === 4) {
      const host = mount();
      try {
        const outer = doc.createElement('div');
        const inner = doc.createElement('div');
        outer.appendChild(inner);
        host.appendChild(outer);

        const log = [];
        winObj.addEventListener('__m33Cap', () => log.push('wc'), true);
        try { doc.addEventListener('__m33Cap', () => log.push('dc'), true); } catch {}
        outer.addEventListener('__m33Cap', () => log.push('oc'), true);
        inner.addEventListener('__m33Cap', () => log.push('ic'), true);
        inner.addEventListener('__m33Cap', (e) => { log.push('ib'); try { e.stopPropagation(); } catch {} }, false);
        outer.addEventListener('__m33Cap', () => log.push('ob'), false);
        winObj.addEventListener('__m33Cap', () => log.push('wb'), false);
        try { inner.dispatchEvent(new EventCtor('__m33Cap', { bubbles: true, cancelable: true })); } catch (e) { log.push('ERR:' + (e && e.message)); }
        push('a4-capture-phase-order', 'window/document/祖先 capture 先于 target，stopPropagation 阻断冒泡', ['wc', 'dc', 'oc', 'ic', 'ib'], log);

        const log2 = [];
        const t2 = doc.createElement('div');
        host.appendChild(t2);
        t2.addEventListener('__m33Stop', (e) => { log2.push('first'); try { e.stopPropagation(); } catch {} });
        t2.addEventListener('__m33Stop', () => log2.push('second'));
        try { t2.dispatchEvent(new EventCtor('__m33Stop', { bubbles: true })); } catch (e) { log2.push('ERR:' + (e && e.message)); }
        push('a4-stop-propagation-not-immediate', 'stopPropagation 不阻断同节点后续监听器', ['first', 'second'], log2);

        const MOVal = tryVal(() => winObj.MutationObserver);
        let moResult;
        if (typeof MOVal === 'function') {
          try {
            const target = doc.createElement('div');
            host.appendChild(target);
            const recs = [];
            const mo = new MOVal((list) => { for (const r of list) recs.push(r.type + ':' + (r.attributeName || '')); });
            mo.observe(target, { attributes: true });
            target.setAttribute('data-mo', '1');
            await delay(30);
            mo.disconnect();
            moResult = recs;
          } catch (e) { moResult = 'ERR:' + String(e && e.message || e); }
        } else {
          moResult = MOVal;
        }
        push('a4-window-mutationobserver-works', 'window.MutationObserver 可读且能观察属性变更', ['attributes:data-mo'], moResult);

        push('a4-document-baseuri', 'document.baseURI 返回可解析的 http(s) 文档 URL', true,
          tryVal(() => typeof doc.baseURI === 'string' && doc.baseURI.length > 0 && (doc.baseURI.startsWith('http://') || doc.baseURI.startsWith('https://'))));

        const rmEl2 = doc.createElement('div');
        host.appendChild(rmEl2);
        let rmCnt = 0;
        const rmFn2 = () => { rmCnt += 1; };
        rmEl2.addEventListener('__m33Rm', rmFn2, true);
        rmEl2.addEventListener('__m33Rm', rmFn2, false);
        rmEl2.removeEventListener('__m33Rm', rmFn2, true);
        rmEl2.dispatchEvent(new EventCtor('__m33Rm'));
        const afterRmCap = rmCnt;
        rmEl2.removeEventListener('__m33Rm', rmFn2, false);
        rmEl2.dispatchEvent(new EventCtor('__m33Rm'));
        push('a4-remove-listener-capture-corrected', '移除 capture=true 后累计调用 1 次；再移除 capture=false 后累计仍为 1 次（修正 M29 用累计值对比 0 的笔误）',
          { afterRemoveCaptureTotal: 1, afterRemoveBothTotal: 1 },
          { afterRemoveCaptureTotal: afterRmCap, afterRemoveBothTotal: rmCnt });

        let moSelfOk = false;
        const MOVal2 = tryVal(() => winObj.MutationObserver);
        if (typeof MOVal2 === 'function') {
          try {
            const list2 = doc.createElement('ul');
            host.appendChild(list2);
            const attrNames = [];
            const mo2 = new MOVal2((rs) => { for (const r of rs) attrNames.push(r.attributeName); });
            mo2.observe(list2, { childList: true, attributes: true });
            const child2 = doc.createElement('li');
            list2.appendChild(child2);
            list2.setAttribute('data-k', 'v1');
            await delay(30);
            mo2.disconnect();
            moSelfOk = attrNames.includes('data-k');
          } catch (e) { moSelfOk = 'ERR:' + (e && e.message || e); }
        } else {
          moSelfOk = MOVal2;
        }
        push('a4-mo-attribute-on-observed-target-corrected', '对被 observe 元素自身 setAttribute("data-k") 产生 attribute MutationRecord（修正 M29 对子节点设属性未开 subtree 的笔误）',
          true, moSelfOk === true);

        const bg = doc.createElement('button');
        bg.textContent = 'bg';
        try { bg.style.cssText = 'display:block;width:100px;height:40px;position:fixed;left:5px;top:5px;z-index:99999;'; } catch {}
        host.appendChild(bg);
        globalThis.__m33InertBgClicks = 0;
        bg.addEventListener('click', () => { globalThis.__m33InertBgClicks += 1; });
        bg.setAttribute('inert', '');
        try { bg.focus(); } catch {}
        const activeAfterFocus = tryVal(() => (doc.activeElement && doc.activeElement.tagName || '').toLowerCase());
        const inertClicksAfterFocusAttempt = globalThis.__m33InertBgClicks;
        const bgRect = tryVal(() => { const r = bg.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
        const activeIsButton = activeAfterFocus === 'button';
        globalThis.__m33InertState = { bg, state: { focusBlocked: !activeIsButton, bgClicksBeforeCdp: inertClicksAfterFocusAttempt, rect: bgRect } };
        await delay(20);
        probes.push({
          id: '__defer_a4_inert__', claim: '', expected: null, actual: null, pass: false,
        });
      } finally {
        // keep host for CDP coordinate inert click; store cleanup handle
        globalThis.__m33A4Cleanup = () => cleanup(host);
      }

      const box = doc.createElement('div');
      try { box.style.cssText = 'width:120px;height:60px;padding:10px;box-sizing:content-box;'; } catch {}
      host.appendChild(box);
      const ROVal = tryVal(() => (winObj.ResizeObserver || globalThis.ResizeObserver));
      const roCalls = [];
      if (typeof ROVal === 'function') {
        let ro;
        try {
          ro = new ROVal((entries) => {
            for (const e of entries || []) {
              const w = e && e.contentRect ? e.contentRect.width : null;
              roCalls.push(Math.round(Number(w) * 100) / 100);
            }
          });
          ro.observe(box);
          await delay(80);
          box.style.width = '240px';
          await delay(200);
          ro.disconnect();
        } catch (e) { roCalls.push('ERR:' + (e && e.message || e)); }
      } else {
        roCalls.push('no-RO');
      }
      push('a4-resizeobserver-refires-and-contentbox', 'ResizeObserver 在宽度变化后再报且 contentRect 扣 padding（120→240）', true,
        roCalls.length >= 2 && roCalls[0] === 120 && roCalls[roCalls.length - 1] === 240, JSON.stringify(roCalls));
    } else if (groupNum === 5) {
      const host = mount();
      try {
        const d = doc.createElement('div');
        host.appendChild(d);
        d.innerHTML = '<div class="a"><b>B</b><span>S</span><br></div>';
        push('a5-innerhtml-getter-html', 'innerHTML getter 返回 HTML 序列化而非纯文本', true,
          tryVal(() => { const s = d.innerHTML; return typeof s === 'string' && s.includes('<b') && s.includes('<span') && s.includes('<br'); }), tryVal(() => String(d.innerHTML).slice(0, 120)));

        d.innerHTML = '<p>A &amp; B &lt;3&nbsp;end</p><a title="Tom &amp; Jerry" href="/x?a=1&amp;b=2">go</a>';
        const pText = tryVal(() => d.querySelector('p') && d.querySelector('p').textContent);
        const aTitle = tryVal(() => d.querySelector('a') && d.querySelector('a').getAttribute('title'));
        const aHref = tryVal(() => d.querySelector('a') && d.querySelector('a').getAttribute('href'));
        push('a5-entities-decoded', 'innerHTML 解析 HTML 实体（文本与属性值）', { pText: 'A & B <3\u00a0end', aTitle: 'Tom & Jerry', aHref: '/x?a=1&b=2' },
          { pText, aTitle, aHref });

        d.innerHTML = '<div id="st" style="background-image:url(data:image/png;base64,AAAA);width:32px;height:32px"></div>';
        const bgImg = tryVal(() => {
          const el = d.querySelector('#st');
          if (!el) return null;
          const st = el.style && (el.style.backgroundImage || el.style.getPropertyValue && el.style.getPropertyValue('background-image'));
          return st || (typeof getComputedStyle === 'function' ? getComputedStyle(el).backgroundImage : null);
        });
        push('a5-style-semicolon-preserved', '内联 style 里 data URI 的 ; 不被切断', true,
          typeof bgImg === 'string' && bgImg.includes('base64,AAAA'), String(bgImg));

        d.innerHTML = '<canvas id="cv" width="48" height="32"></canvas>';
        const cv = tryVal(() => d.querySelector('canvas'));
        const hasGetCtx = tryVal(() => !!(cv && typeof cv.getContext === 'function'));
        let ctxOk = false;
        if (hasGetCtx) {
          ctxOk = tryVal(() => !!cv.getContext('2d'), false);
        }
        push('a5-innerhtml-canvas-has-2d-context', 'innerHTML 创建的 <canvas> 与 createElement 一样具备 getContext("2d")', true, hasGetCtx && ctxOk);

        const detached = doc.createElement('div');
        push('a5-detached-parentnode-null', '未挂载节点 parentNode === null（非 undefined）', true, tryVal(() => detached.parentNode === null));

        const ul = doc.createElement('ul');
        const li = doc.createElement('li');
        const sp = doc.createElement('span');
        sp.textContent = 'hi';
        ul.appendChild(li); li.appendChild(sp); host.appendChild(ul);
        const textChild = tryVal(() => sp.firstChild);
        const chain = {
          spanToLi: tryVal(() => sp.parentNode === li),
          liToUl: tryVal(() => li.parentNode === ul),
          textToSpan: tryVal(() => textChild && textChild.parentNode === sp),
          docParentNull: tryVal(() => doc.parentNode === null),
        };
        push('a5-parentnode-chain', '元素/文本节点 parentNode 链正确且 document.parentNode === null',
          { spanToLi: true, liToUl: true, textToSpan: true, docParentNull: true }, chain);
        try { li.remove(); } catch { try { ul.removeChild(li); } catch {} }
        push('a5-removed-parentnode-null', '移除后 li.parentNode === null', true, tryVal(() => li.parentNode === null));
      } finally { cleanup(host); }
    } else if (groupNum === 6) {
      const host = mount();
      try {
        const mk = (ws) => {
          const p = doc.createElement('div');
          try { p.style.cssText = `width:180px;font-size:20px;font-family:sans-serif;line-height:24px;word-spacing:${ws};`; } catch {}
          p.textContent = 'alpha beta gamma delta epsilon';
          host.appendChild(p);
          return p;
        };
        const a = mk('0px');
        const b = mk('16px');
        await nextFrames(4);
        const ha = tryVal(() => a.getBoundingClientRect().height);
        const hb = tryVal(() => b.getBoundingClientRect().height);
        push('a6-word-spacing-changes-wrap-height', 'word-spacing 从 0 增至 16px 使多词文本行数/高度增加', true,
          typeof ha === 'number' && typeof hb === 'number' && hb > ha + 5, JSON.stringify({ h0: ha, h16: hb }));

        const fontsObj = tryVal(() => doc.fonts);
        const hasLoad = fontsObj && typeof fontsObj.load === 'function';
        const loadedList = hasLoad ? tryVal(() => fontsObj.load('32px M33DefinitelyUnknownFontXYZ'), null) : null;
        let resolvedLen = null;
        if (loadedList && typeof loadedList.then === 'function') {
          resolvedLen = await Promise.race([
            loadedList.then((arr) => (Array.isArray(arr) ? arr.length : -1)).catch(() => -2),
            delay(800).then(() => -3),
          ]);
        }
        const checkFnExists = fontsObj && typeof fontsObj.check === 'function';
        const statusNow = tryVal(() => fontsObj && fontsObj.status);
        push('a6-document-fonts-api-shape', 'document.fonts 提供 load/check/status（基础形状）', { hasLoad: true, hasCheck: true, hasStatus: true },
          { hasLoad: !!hasLoad, hasCheck: !!checkFnExists, hasStatus: typeof statusNow === 'string' }, `unknown font load len=${resolvedLen} status=${statusNow}`);
      } finally { cleanup(host); }
    } else if (groupNum === 8) {
      const host = mount();
      try {
        const t = doc.createElement('div');
        t.textContent = 'counter-0';
        host.appendChild(t);
        await nextFrames(4);
        if (Array.isArray(globalThis.__typoraLayoutTrace)) globalThis.__typoraLayoutTrace.length = 0;
        for (let i = 1; i <= 8; i += 1) {
          t.textContent = 'counter-' + i;
          await nextFrames(2);
          await delay(20);
        }
        const trace = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
        const deltaTrace = trace.filter((r) => r && r.delta === true);
        push('a8-text-update-correct-output', '连续单文本更新后 DOM 文本与盒宽正确', 'counter-8', tryVal(() => t.textContent));
        globalThis.__m33A8TraceSummary = {
          isTypora,
          traceLen: trace.length,
          deltaFrames: deltaTrace.length,
          maxTemplateEntries: trace.reduce((m, r) => Math.max(m, Number(r && r.templateEntries) || 0), 0),
          sumTemplateHits: trace.reduce((a, r) => a + (Number(r && r.templateHits) || 0), 0),
          layoutsTotal: isTypora && app.stats ? app.stats.layouts : null,
          sampleDelta: deltaTrace.slice(0, 4).map((r) => ({ upserts: r.upserts, templateEntries: r.templateEntries, templateHits: r.templateHits, kernelMs: r.kernelMs })),
        };
      } finally { cleanup(host); }
    }
  } catch (e) {
    push('harness-independent-probe-fatal', 'independent probe completes', null, String(e && e.stack || e));
  }
  return probes.filter((p) => p.id !== '__defer_a4_inert__');
}

export function readDeferredA4State() {
  const s = globalThis.__m33InertState;
  const cleanup = globalThis.__m33A4Cleanup;
  const out = s ? { ...s.state } : { missing: true };
  out.bgClicksAfterCdp = globalThis.__m33InertBgClicks ?? null;
  if (s && s.bg) {
    try {
      out.activeElementIsBgAfterCdp = !!(typeof document !== 'undefined' && document.activeElement === s.bg);
    } catch {}
  }
  return out;
}

export function finalizeA4CleanupInBrowser() {
  const cleanup = globalThis.__m33A4Cleanup;
  if (typeof cleanup === 'function') { try { cleanup(); } catch {} }
  return true;
}

export function recordA4StateField(probes, state) {
  probes.push({
    id: 'a4-inert-focus-blocked',
    claim: '带 inert 的子树内按钮调用 focus() 后不应成为 activeElement',
    expected: true,
    actual: !!(state && state.focusBlocked),
    pass: !!(state && state.focusBlocked),
    detail: JSON.stringify(state),
  });
}

export function buildFilterSceneInBrowser() {
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const old = doc.getElementById('__m33_filter_stage');
  if (old && old.parentElement && old.parentElement.removeChild) { try { old.parentElement.removeChild(old); } catch {} }
  const stage = doc.createElement('div');
  try { stage.id = '__m33_filter_stage'; } catch {}
  try {
    stage.style.cssText = 'position:fixed;left:0;top:0;width:360px;height:150px;background:#ffffff;z-index:2147483000;overflow:visible;';
  } catch {}
  const mk = (id, left, bg, extra) => {
    const d = doc.createElement('div');
    try { d.id = id; } catch {}
    try { d.style.cssText = `position:absolute;left:${left}px;top:20px;width:60px;height:40px;background:${bg};border-radius:12px;${extra}`; } catch {}
    stage.appendChild(d);
    return d;
  };
  mk('__m33_sh_chip', 20, '#ff0000', 'filter: drop-shadow(0 12px 4px rgba(0, 0, 0, 0.95));');
  mk('__m33_bl_chip', 150, '#0000ff', 'filter: blur(8px);');
  mk('__m33_ctrl_chip', 280, '#00cc00', '');
  const parent = doc.body || doc.documentElement;
  parent.appendChild(stage);
  const rectOf = (id) => {
    const el = doc.getElementById ? doc.getElementById(id) : null;
    if (!el || !el.getBoundingClientRect) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  return {
    shadow: rectOf('__m33_sh_chip') || { x: 20, y: 20, width: 60, height: 40 },
    blur: rectOf('__m33_bl_chip') || { x: 150, y: 20, width: 60, height: 40 },
    control: rectOf('__m33_ctrl_chip') || { x: 280, y: 20, width: 60, height: 40 },
    isTypora: !!app,
  };
}

export function buildAlphaOpacitySceneInBrowser() {
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const host = doc.createElement('div');
  try { host.id = '__m33_alpha_stage'; } catch {}
  // Few items (<4) and an animated text sibling keep subtree in live/drawItem path, outside static beginLayer runs.
  try {
    host.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:220px;background:rgb(32,64,96);z-index:2147483001;';
  } catch {}
  const wrap = doc.createElement('div');
  try {
    wrap.style.cssText = 'position:absolute;left:40px;top:30px;width:120px;height:120px;opacity:0.5;';
  } catch {}
  const child = doc.createElement('div');
  try {
    child.style.cssText = 'position:absolute;left:0;top:0;width:120px;height:120px;background:rgba(255, 0, 0, 0.8);';
  } catch {}
  wrap.appendChild(child);
  host.appendChild(wrap);
  const tickLabel = doc.createElement('div');
  try { tickLabel.style.cssText = 'position:absolute;left:180px;top:150px;color:#ffffff;font-size:12px;'; } catch {}
  tickLabel.textContent = 'live';
  host.appendChild(tickLabel);
  (doc.body || doc.documentElement).appendChild(host);
  let tick = 0;
  globalThis.__m33AlphaTimer = setInterval(() => {
    tick += 1;
    try { tickLabel.textContent = 'live ' + tick; } catch {}
  }, 50);
  return { childRect: { x: 40, y: 30, width: 120, height: 120 }, center: { x: 100, y: 90 }, isTypora: !!app };
}

export function stopAlphaSceneInBrowser() {
  if (globalThis.__m33AlphaTimer) { clearInterval(globalThis.__m33AlphaTimer); globalThis.__m33AlphaTimer = null; }
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const el = doc.getElementById && doc.getElementById('__m33_alpha_stage');
  if (el) {
    try { if (el.parentNode && el.parentNode.removeChild) el.parentNode.removeChild(el); else if (el.remove) el.remove(); } catch {}
  }
  return true;
}

export function installRendererRunSpyInBrowser() {
  const app = globalThis.__typora || null;
  globalThis.__m33RunSpy = { installed: false, isTypora: !!app, captures: [], beginLayers: 0, drawLayers: [] };
  if (!app || !app.renderer) return globalThis.__m33RunSpy;
  const r = app.renderer;
  if (typeof r.captureLayer === 'function' && !r.__m33OrigCapture) {
    const origCap = r.captureLayer;
    r.captureLayer = function (region, reuse) {
      try { globalThis.__m33RunSpy.captures.push({ region: Array.isArray(region) ? region.slice() : region, reuseArgProvided: reuse !== undefined && reuse !== null }); } catch {}
      return origCap.apply(this, arguments);
    };
    r.__m33OrigCapture = origCap;
    globalThis.__m33RunSpy.installed = true;
  }
  if (typeof r.beginLayer === 'function' && !r.__m33OrigBegin) {
    const origBegin = r.beginLayer;
    r.beginLayer = function () {
      globalThis.__m33RunSpy.beginLayers += 1;
      return origBegin.apply(this, arguments);
    };
    r.__m33OrigBegin = origBegin;
  }
  if (typeof r.drawLayer === 'function' && !r.__m33OrigDraw) {
    const origDraw = r.drawLayer;
    r.drawLayer = function (tex, region) {
      try { globalThis.__m33RunSpy.drawLayers.push(Array.isArray(region) ? region.slice() : region); } catch {}
      return origDraw.apply(this, arguments);
    };
    r.__m33OrigDraw = origDraw;
  }
  return globalThis.__m33RunSpy;
}

export function buildRunMarginSceneInBrowser() {
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const host = doc.createElement('div');
  try { host.id = '__m33_margin_host'; } catch {}
  try {
    host.style.cssText = 'position:fixed;left:20px;top:20px;width:160px;height:48px;box-shadow:0 4px 12px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.08);background:#334155;z-index:5;';
  } catch {}
  for (let i = 0; i < 6; i += 1) {
    const chip = doc.createElement('div');
    try { chip.style.cssText = `display:inline-block;width:22px;height:20px;margin:4px;padding:2px;background:#e2e8f0;color:#0f172a;box-shadow:0 4px 12px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.08);font-size:10px;`; } catch {}
    chip.textContent = 'C' + i;
    host.appendChild(chip);
  }
  const lower = doc.createElement('div');
  try { lower.style.cssText = 'position:fixed;left:0;top:220px;width:400px;height:260px;background:rgb(40,120,80);z-index:1;'; } catch {}
  (doc.body || doc.documentElement).appendChild(lower);
  (doc.body || doc.documentElement).appendChild(host);
  return { isTypora: !!app };
}

export function triggerRunRebuildInBrowser(toggleIdx = 1) {
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const host = doc.getElementById('__m33_margin_host');
  if (!host) return { found: false };
  try { host.style.boxShadow = toggleIdx % 2 === 0
    ? '0 4px 12px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.08)'
    : '0 4px 12px rgba(0,0,0,0.31), inset 0 1px 0 rgba(255,255,255,0.08)'; } catch {}
  if (app && typeof app.refresh === 'function') app.refresh();
  return { found: true, refreshCalled: !!(app && app.refresh) };
}

export function readRunSpyAndGlInBrowser() {
  const spy = globalThis.__m33RunSpy || null;
  return {
    isTypora: !!(globalThis.__typora),
    captures: spy ? spy.captures.slice(0, 40) : [],
    beginLayers: spy ? spy.beginLayers : null,
    drawLayersSample: spy ? spy.drawLayers.slice(0, 12) : [],
    glCounts: globalThis.__m33GlCounts ? JSON.parse(JSON.stringify(globalThis.__m33GlCounts)) : null,
  };
}


export async function collectLayoutDiagnosticsInBrowser(groupNum) {
  const app = globalThis.__typora || null;
  const doc = app && app.dom && app.dom.document ? app.dom.document : document;
  const nextFrames = async (n) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((r) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r());
        else setTimeout(r, 16);
      });
    }
  };
  const readStats = () => (app && app.stats && typeof app.stats.layouts === 'number' ? app.stats.layouts : null);
  const host = doc.createElement('div');
  (doc.body || doc.documentElement).appendChild(host);
  const startTotal = readStats();
  let warm = null, sync = null, after = null, scenario = '';
  if (groupNum === 3) {
    scenario = 'same-value aria-pressed x10';
    const d = doc.createElement('div');
    host.appendChild(d);
    d.setAttribute('aria-pressed', 'false');
    await nextFrames(3);
    warm = readStats();
    for (let i = 0; i < 10; i += 1) d.setAttribute('aria-pressed', 'false');
    sync = readStats();
    await nextFrames(3);
    after = readStats();
  } else if (groupNum === 7) {
    scenario = 'zIndex style change x12';
    const t = doc.createElement('div');
    try { t.style.cssText = 'position:relative;width:200px;height:40px;font-size:16px;z-index:1;'; } catch {}
    t.textContent = 'z-index probe';
    host.appendChild(t);
    await nextFrames(3);
    warm = readStats();
    for (let i = 0; i < 12; i += 1) t.style.zIndex = String(1 + (i % 5));
    await nextFrames(4);
    after = readStats();
    sync = after;
  }
  try { if (host.parentNode && host.parentNode.removeChild) host.parentNode.removeChild(host); else if (host.remove) host.remove(); } catch {}
  return {
    diagnosticOnly: true,
    scenario,
    metric: 'typora 内部 app.stats.layouts（仅 typora 有该引擎内部计数；Chrome 无 __typora 故为 null，不代表 0 次 Blink 布局）',
    isTypora: !!app,
    appStatsLayouts: { start: startTotal, warm, sync, after, delta: warm != null && after != null ? after - warm : null },
  };
}
