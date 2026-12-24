// Browser-side collector function (serialized to run inside Chromium via page.evaluate).
// Must stay self-contained: only reference parameters and standard browser globals.

export function collectFixtureComputedInPage(payload) {
  const { spec, cssText, sampledProperties, extraObservedProperties, settledCss } = payload;

  const mountStyle = document.createElement('style');
  mountStyle.textContent = cssText;
  document.head.appendChild(mountStyle);

  const settled = document.createElement('style');
  settled.textContent = settledCss;
  document.head.appendChild(settled);

  const stage = document.createElement('div');
  stage.style.cssText = 'position:absolute; left:0; top:0; width:1280px; visibility:visible;';
  document.body.appendChild(stage);

  const containerClasses = Array.from(new Set([...(spec.contextClasses || []), ...(spec.hostClasses || [])]));
  document.body.classList.remove(...(spec.bodyClassesToClear || []));

  const readStyles = (el) => {
    const cs = getComputedStyle(el);
    const out = {};
    for (const p of sampledProperties) out[p] = cs.getPropertyValue(p);
    const extra = {};
    for (const p of extraObservedProperties) extra[p] = cs.getPropertyValue(p);
    return { sampled: out, extra, rect: { x: cs.width, y: cs.height } };
  };

  const buildElementFor = (combo) => {
    const host = document.createElement(spec.hostTag);
    host.setAttribute('style', spec.hostStyle || '');
    for (const c of containerClasses) host.classList.add(c);

    const el = document.createElement(spec.targetTag);
    if (spec.targetTypeAttr) {
      const [attr, val] = spec.targetTypeAttr.split('=');
      el.setAttribute(attr, val.replace(/^"|"$/g, ''));
    }
    const classes = new Set(spec.targetBaseClasses || []);
    const attrs = new Map();
    const labels = {};
    for (const ax of spec.axes) {
      const v = combo[ax.name];
      labels[ax.name] = v;
      if (ax.classes && ax.classes[v]) classes.add(ax.classes[v]);
      if (ax.attributes && ax.attributes[v]) {
        for (const [k, raw] of Object.entries(ax.attributes[v])) {
          if (raw === null || raw === undefined) attrs.set(k, null);
          else attrs.set(k, String(raw));
        }
      }
    }
    el.className = Array.from(classes).join(' ');
    for (const [k, v] of attrs.entries()) {
      if (v === null) el.removeAttribute(k);
      else el.setAttribute(k, v);
    }
    el.innerHTML = spec.targetInnerHTML || '';
    host.appendChild(el);
    stage.innerHTML = '';
    stage.appendChild(host);
    return { host, el, key: stateKeyOf(labels) };
  };

  const stateKeyOf = (labels) => spec.axes.map((ax) => `${ax.name}=${labels[ax.name]}`).join('|');

  const combinations = [];
  const walk = (axisIndex, current, labels) => {
    if (axisIndex >= spec.axes.length) {
      combinations.push({ combo: { ...current }, labels: { ...labels }, stateKey: stateKeyOf(labels) });
      return;
    }
    const ax = spec.axes[axisIndex];
    for (const v of ax.values) {
      current[ax.name] = v;
      labels[ax.name] = v;
      walk(axisIndex + 1, current, labels);
    }
  };
  walk(0, {}, {});

  let baseRecord = null;
  const states = [];
  const extraObservedDiffs = {};

  for (const c of combinations) {
    const { el } = buildElementFor(c.combo);
    void el.getBoundingClientRect();
    const s = readStyles(el);
    const childExtras = {};
    if (spec.alsoSampleChild) {
      const child = el.querySelector(spec.alsoSampleChild.selector);
      if (child) childExtras[spec.alsoSampleChild.label] = readStyles(child);
    }
    const entry = {
      stateKey: c.stateKey,
      labels: c.labels,
      classes: el.className,
      computed: s.sampled,
      observedExtra: s.extra,
      childExtras,
    };
    if (c.stateKey === spec.baseStateKey) baseRecord = entry;
    states.push(entry);
  }

  stage.remove();
  settled.remove();
  mountStyle.remove();

  if (!baseRecord) {
    const byKey = new Map(states.map((s) => [s.stateKey, s]));
    baseRecord = states[0];
    for (const k of byKey.keys()) void k;
  }

  const computedDiffs = {};
  for (const s of states) {
    const diff = {};
    for (const p of sampledProperties) {
      if (s.computed[p] !== baseRecord.computed[p]) diff[p] = s.computed[p];
    }
    computedDiffs[s.stateKey] = diff;
  }

  for (const s of states) {
    for (const p of extraObservedProperties) {
      if (s.observedExtra[p] !== baseRecord.observedExtra[p]) {
        if (!extraObservedDiffs[p]) extraObservedDiffs[p] = [];
        extraObservedDiffs[p].push({ stateKey: s.stateKey, value: s.observedExtra[p] });
      }
    }
  }

  return {
    id: spec.id,
    game: spec.game,
    templateSourceId: spec.templateSourceId,
    description: spec.description,
    baseStateKey: baseRecord.stateKey,
    baseComputed: baseRecord.computed,
    baseObservedExtra: baseRecord.observedExtra,
    states: states.map((s) => ({
      stateKey: s.stateKey,
      labels: s.labels,
      classes: s.classes,
      computed: s.computed,
      diffFromBase: computedDiffs[s.stateKey],
      observedExtra: s.observedExtra,
      childExtras: s.childExtras,
    })),
    combinationCount: states.length,
    extraObservedDiffs,
  };
}
