// Deterministic, platform-neutral P0 differential test plans.
// Each plan is a pure JSON step array (no functions, no browser globals) so the exact
// same source runs unchanged in Tencent Cloud Chromium and in both bridge arms.

export const COVERAGE_GROUPS = Object.freeze([
  { key: 'dataset', label: 'dataset 创建/覆盖/delete 与属性同步、Proxy 身份与枚举' },
  { key: 'classlist', label: 'classList 多空格/重复 token/toggle force/replace/增删异常' },
  { key: 'attributes', label: 'setAttribute/removeAttribute 幂等、大小写归一、布尔属性与 src' },
  { key: 'innerhtml', label: 'innerHTML 实体/序列化 round-trip/脚本不执行/文本与嵌套标签/模板 reconcile' },
  { key: 'coalesce', label: '同帧多次 innerHTML 写入 coalesce 与几何/查询/事件屏障' },
  { key: 'events', label: 'W3C 事件捕获冒泡/AT_TARGET/once/stop 两态/preventDefault/passive/remove/on*/signal' },
  { key: 'activation', label: 'checkbox checked 翻转与回滚、input/change 顺序、label 关联与 button 行为' },
  { key: 'geometry', label: '受控样式下 getBoundingClientRect / offset* 数值与 display:none' },
]);

function buildCase(id, category, title, buildSteps, meta = {}) {
  const steps = [
    { op: 'createElement', tag: 'div', as: 'host', recordCheckpoint: false },
    { op: 'appendChild', targetRef: '$root', childRef: 'host', recordCheckpoint: false },
  ];
  const body = buildSteps({ host: 'host' }) || [];
  for (const s of body) steps.push({ checkpoint: false, ...s });
  steps.push({ op: 'snapshot', targetRef: 'host', recordCheckpoint: false });
  return {
    id,
    category,
    title,
    compareOptions: {
      compareMo: meta.compareMo !== undefined ? meta.compareMo : true,
    },
    tags: meta.tags || [],
    steps,
  };
}

// Small DSL helpers to keep cases concise & uniform.
const ce = (tag, as, extra = {}) => ({ op: 'createElement', tag, as, ...extra });
const ap = (p, c) => ({ op: 'appendChild', targetRef: p, childRef: c });
const rm = (p, c) => ({ op: 'removeChild', targetRef: p, childRef: c });
const sa = (ref, name, value) => ({ op: 'setAttribute', targetRef: ref, name, value });
const ra = (ref, name) => ({ op: 'removeAttribute', targetRef: ref, name });
const ga = (ref, name) => ({ op: 'getAttribute', targetRef: ref, name });
const ha = (ref, name) => ({ op: 'hasAttribute', targetRef: ref, name });
const dss = (ref, key, value) => ({ op: 'datasetSet', targetRef: ref, key, value });
const dsd = (ref, key) => ({ op: 'datasetDelete', targetRef: ref, key });
const dsg = (ref, key) => ({ op: 'datasetGet', targetRef: ref, key });
const dsh = (ref, key) => ({ op: 'datasetHas', targetRef: ref, key });
const dsk = (ref) => ({ op: 'datasetKeys', targetRef: ref });
const cl = (ref, method, args = [], extra = {}) => ({ op: 'classList', targetRef: ref, method, args, ...extra });
const html = (ref, h, options) => ({ op: 'setInnerHTML', targetRef: ref, html: h, ...(options ? { options } : {}) });
const tc = (ref, v) => ({ op: 'textContentSet', targetRef: ref, value: v });
const tcg = (ref) => ({ op: 'textContentGet', targetRef: ref });
const hg = (ref) => ({ op: 'getInnerHTML', targetRef: ref });
const ohg = (ref) => ({ op: 'outerHTMLGet', targetRef: ref });
const chk = (ref) => ({ op: 'checkedGet', targetRef: ref });
const setChk = (ref, v) => ({ op: 'setChecked', targetRef: ref, value: v });
const click = (ref, clickMode = 'method') => ({ op: 'click', targetRef: ref, clickMode });
const disp = (ref, type, extra = {}) => ({ op: 'dispatchEvent', targetRef: ref, type, ...extra });
const al = (ref, type, fnId, label, options, actions) => ({
  op: 'addEventListener', targetRef: ref, type, fnId, label,
  ...(options !== undefined ? { options } : {}),
  actions: actions || [{ kind: 'log' }],
});
const rl = (ref, type, handlerFnId, options) => ({
  op: 'removeEventListener', targetRef: ref, type, handlerFnId,
  ...(options !== undefined ? { options } : {}),
});
const moTick = () => ({ op: 'microtaskCheckpoint' });
const snap = (ref) => ({ op: 'snapshot', targetRef: ref });

export function generateP0Cases() {
  const cases = [];
  const add = (id, cat, title, fn, meta) => {
    const m = meta ? { ...meta } : {};
    if ((cat === 'innerhtml' || cat === 'coalesce' || cat === 'activation') && m.compareMo === undefined) m.compareMo = false;
    return cases.push(buildCase(id, cat, title, fn, m));
  };

  // =========================================================================
  // 1. dataset (16)
  // =========================================================================
  add('ds-001', 'dataset', 'dataset 基本赋值映射到 data-* 属性并字符串化', () => [
    dss('host', 'mode', 'active'),
    dsg('host', 'mode'), dsh('host', 'mode'), ga('host', 'data-mode'), ha('host', 'data-mode'),
  ]);
  add('ds-002', 'dataset', 'dataset camelCase 属性映射 kebab-case data-* 与覆盖写', () => [
    dss('host', 'cardId', 7),
    ga('host', 'data-card-id'), dsg('host', 'cardId'),
    dss('host', 'cardId', 'next'), ga('host', 'data-card-id'), dsg('host', 'cardId'),
  ]);
  add('ds-003', 'dataset', 'delete el.dataset.x 同步删除 getAttribute 与 hasAttribute (A1 防回潮)', () => [
    dss('host', 'dragged', '1'),
    dsh('host', 'dragged'),
    dsd('host', 'dragged'),
    ga('host', 'data-dragged'), ha('host', 'data-dragged'),
    dsg('host', 'dragged'), dsh('host', 'dragged'),
    snap('host'),
  ], { tags: ['A1', 'docs/08'] });
  add('ds-004', 'dataset', '删除不存在的 dataset 键幂等返回 true 且无 MO 属性回调', () => [
    dss('host', 'keep', '1'), moTick(),
    dsd('host', 'missing'), moTick(),
    dsd('host', 'keep'), moTick(),
    dsd('host', 'keep'), moTick(),
    ga('host', 'data-keep'), dsk('host'),
  ]);
  add('ds-005', 'dataset', 'delete dataset 后重新赋值可再次写入并同步属性', () => [
    dss('host', 'dragState', 'start'),
    dsd('host', 'dragState'),
    dss('host', 'dragState', 'end'),
    ga('host', 'data-drag-state'), dsh('host', 'dragState'), dsk('host'),
  ]);
  add('ds-006', 'dataset', '先 setAttribute 写 data-* 后通过 dataset 读取与删除', () => [
    sa('host', 'data-user-name', 'Alice'),
    dsg('host', 'userName'), dsh('host', 'userName'),
    dsd('host', 'userName'),
    ha('host', 'data-user-name'), dsg('host', 'userName'),
  ]);
  add('ds-007', 'dataset', 'dataset 对象身份稳定 el.dataset === el.dataset', () => [
    { op: 'datasetIdentityCheck', targetRef: 'host' },
    dss('host', 'a', '1'),
    { op: 'datasetIdentityCheck', targetRef: 'host' },
  ]);
  add('ds-008', 'dataset', 'Object.keys(dataset) 枚举多个键与删除后的键集合', () => [
    dss('host', 'alphaOne', 'a'), dss('host', 'betaTwo', 'b'), dss('host', 'gamma', 3),
    dsk('host'),
    dsd('host', 'betaTwo'), dsk('host'),
    dss('host', 'deltaFour', 'd'), dsk('host'),
  ]);
  add('ds-009', 'dataset', 'dataset 值支持中文与空串与数字 0 与 false 字符串', () => [
    dss('host', 'zhText', '手牌'),
    dss('host', 'emptyVal', ''),
    dss('host', 'zeroVal', 0),
    dss('host', 'boolVal', false),
    dsg('host', 'zhText'), dsg('host', 'emptyVal'), dsg('host', 'zeroVal'), dsg('host', 'boolVal'),
    ga('host', 'data-empty-val'), ha('host', 'data-empty-val'),
    dsk('host'), snap('host'),
  ]);
  add('ds-010', 'dataset', 'dataset 键含下划线或连字符的映射规则', () => [
    dss('host', 'snake_case', 'under'),
    ga('host', 'data-snake_case'), ga('host', 'data-snake-case'), dsk('host'),
  ]);
  add('ds-011', 'dataset', 'dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性', () => [
    dss('host', 'foo-bar', '1'),
    dss('host', 'data-foo', '2'),
    dsk('host'), snap('host'),
  ]);
  add('ds-012', 'dataset', 'setAttribute 属性名大小写归一 DATA-Test 后 dataset.test 可读', () => [
    sa('host', 'DATA-Test', 'upper'),
    ga('host', 'data-test'), dsg('host', 'test'), dsh('host', 'test'),
    dsd('host', 'test'), ha('host', 'data-test'),
  ]);
  add('ds-013', 'dataset', 'classList 与 dataset 同元素交替写入互不干扰', () => [
    cl('host', 'add', ['card', 'selected']),
    dss('host', 'cardIndex', 2),
    dss('host', 'state', 'idle'),
    cl('host', 'toggle', ['selected']),
    dsd('host', 'cardIndex'),
    snap('host'), dsk('host'),
  ]);
  add('ds-014', 'dataset', 'dataset 连写同值与改值对 data-* 属性与 MO 的影响', () => [
    dss('host', 'counter', 1), moTick(),
    dss('host', 'counter', 1), moTick(),
    dss('host', 'counter', 2), moTick(),
    ga('host', 'data-counter'),
  ]);
  add('ds-015', 'dataset', 'removeAttribute(data-*) 后 dataset 读为 undefined / in 为 false', () => [
    dss('host', 'flagX', 'yes'),
    ra('host', 'data-flag-x'),
    dsg('host', 'flagX'), dsh('host', 'flagX'), dsk('host'),
  ]);
  add('ds-016', 'dataset', '子元素 dataset 删除不影响父元素同名 data 属性', () => [
    ce('button', 'btn'), ap('host', 'btn'),
    dss('host', 'scope', 'outer'), dss('btn', 'scope', 'inner'),
    dsd('btn', 'scope'),
    dsg('host', 'scope'), dsg('btn', 'scope'),
    ha('host', 'data-scope'), ha('btn', 'data-scope'),
  ]);

  // =========================================================================
  // 2. classList (18)
  // =========================================================================
  add('cl-001', 'classlist', 'classList.add 单 token 与 contains/value', () => [
    cl('host', 'add', ['active']),
    cl('host', 'contains', ['active']), cl('host', 'contains', ['missing']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-002', 'classlist', 'classList 多 token 按插入顺序输出 classList.value 与 length', () => [
    cl('host', 'add', ['b', 'a', 'c']),
    { op: 'classNameGet', targetRef: 'host' },
    snap('host'),
  ]);
  add('cl-003', 'classlist', 'classList.remove 删除部分类后剩余 token 保持原插入顺序', () => [
    cl('host', 'add', ['b', 'a', 'c']),
    cl('host', 'remove', ['b', 'c']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-004', 'classlist', 'setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome', () => [
    sa('host', 'class', ' b  a b '),
    cl('host', 'contains', ['b']), cl('host', 'contains', ['a']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ], { tags: ['class-raw-attr'] });
  add('cl-005', 'classlist', 'classList.add 重复添加已有类不改变顺序也不新增重复项', () => [
    cl('host', 'add', ['x', 'y']),
    cl('host', 'add', ['x']),
    cl('host', 'add', ['x', 'y', 'z']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-006', 'classlist', 'classList.toggle 无 force 参数来回切换返回布尔值', () => [
    cl('host', 'toggle', ['sel']),
    { op: 'classNameGet', targetRef: 'host' },
    cl('host', 'toggle', ['sel']),
    { op: 'classNameGet', targetRef: 'host' },
  ]);
  add('cl-007', 'classlist', 'classList.toggle 显式 force true/false 幂等返回当前状态', () => [
    cl('host', 'toggle', ['sel', true]),
    cl('host', 'toggle', ['sel', true]),
    cl('host', 'toggle', ['sel', false]),
    cl('host', 'toggle', ['sel', false]),
    cl('host', 'toggle', ['sel', true]),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-008', 'classlist', 'classList.toggle(name, 0/""/null) 非布尔 force 值按布尔转换', () => [
    cl('host', 'toggle', ['k', 0]),
    cl('host', 'toggle', ['k', '']),
    cl('host', 'toggle', ['k', 1]),
    cl('host', 'toggle', ['k', null]),
    { op: 'classNameGet', targetRef: 'host' },
  ]);
  add('cl-009', 'classlist', 'classList.add 含空格 token 抛 InvalidCharacterError 且不添加任何 token', () => [
    cl('host', 'add', ['ok1', 'a b']),
    cl('host', 'contains', ['ok1']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-010', 'classlist', 'classList.add 空字符串 token 抛 SyntaxError 且不产生 class 属性', () => [
    cl('host', 'add', ['']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-011', 'classlist', 'classList.toggle 含空格或空串 token 抛异常且不改变现有类', () => [
    cl('host', 'add', ['base']),
    cl('host', 'toggle', ['a b']),
    cl('host', 'toggle', ['']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-012', 'classlist', 'classList.replace 正常替换与替换目标已存在时去重', () => [
    cl('host', 'add', ['a', 'b']),
    cl('host', 'replace', ['a', 'c']),
    cl('host', 'add', ['d']),
    cl('host', 'replace', ['b', 'd']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-013', 'classlist', 'classList.replace oldName 不存在或同名替换的返回值', () => [
    cl('host', 'add', ['present']),
    cl('host', 'replace', ['absent', 'newOne']),
    cl('host', 'replace', ['present', 'present']),
    { op: 'classNameGet', targetRef: 'host' },
  ]);
  add('cl-014', 'classlist', 'classList.value setter 多空格字符串解析为 token 集合', () => [
    { op: 'classNameSet', targetRef: 'host', value: '  first   second  first  ' },
    cl('host', 'contains', ['first']), cl('host', 'contains', ['second']),
    { op: 'classNameGet', targetRef: 'host' }, snap('host'),
  ]);
  add('cl-015', 'classlist', 'removeAttribute(class) 清空所有类且不残留 token', () => [
    cl('host', 'add', ['a', 'b', 'c']),
    ra('host', 'class'),
    { op: 'classNameGet', targetRef: 'host' },
    cl('host', 'contains', ['a']), snap('host'),
  ]);
  add('cl-016', 'classlist', 'classList.item 按顺序取 token 越界返回 null 与 length', () => [
    cl('host', 'add', ['t0', 't1']),
    cl('host', 'item', [0]), cl('host', 'item', [1]), cl('host', 'item', [5]),
    cl('host', 'toString', []),
  ]);
  add('cl-017', 'classlist', '同集合不同空白的 class 重复写入对最终 token 序列一致', () => [
    sa('host', 'class', 'alpha beta'),
    sa('host', 'class', 'beta alpha'),
    { op: 'classNameGet', targetRef: 'host' },
  ], { tags: ['class-order-rewrite'] });
  add('cl-018', 'classlist', '连续 classList add/remove 后 getAttribute(class) 与 token 同步', () => [
    cl('host', 'add', ['one', 'two']),
    ga('host', 'class'), ha('host', 'class'),
    cl('host', 'remove', ['one']),
    ga('host', 'class'), snap('host'),
  ]);

  // =========================================================================
  // 3. attributes (18)
  // =========================================================================
  add('attr-001', 'attributes', 'setAttribute 首次写 title 产生一次 MO attributes 批次', () => [
    sa('host', 'title', 'hello'), moTick(),
    ga('host', 'title'), ha('host', 'title'),
  ]);
  add('attr-002', 'attributes', 'setAttribute 同名同值连续写：bridge 同值短路对 MO 批次数 vs Chrome 行为', () => [
    sa('host', 'title', 'same'), moTick(),
    sa('host', 'title', 'same'), moTick(),
    sa('host', 'title', 'same'), moTick(),
    ga('host', 'title'), snap('host'),
  ], { tags: ['same-value-mo'] });
  add('attr-003', 'attributes', 'setAttribute 同名不同值依次写触发对应 MO 记录', () => [
    sa('host', 'aria-pressed', 'false'), moTick(),
    sa('host', 'aria-pressed', 'true'), moTick(),
    ga('host', 'aria-pressed'),
  ]);
  add('attr-004', 'attributes', '属性名大小写归一：DATA-Mode / ARIA-Label 存为小写属性名', () => [
    sa('host', 'DATA-Mode', 'play'),
    sa('host', 'ARIA-Label', 'Start'),
    ga('host', 'data-mode'), ga('host', 'DATA-MODE'),
    ha('host', 'Data-Mode'), ga('host', 'aria-label'),
    snap('host'),
  ]);
  add('attr-005', 'attributes', '属性名大小写不同读取同一属性：removeAttribute(DATA-FOO) 删除小写存储', () => [
    sa('host', 'data-foo', 'bar'),
    ha('host', 'DATA-FOO'), ra('host', 'DATA-FOO'),
    ha('host', 'data-foo'), ga('host', 'data-foo'),
  ]);
  add('attr-006', 'attributes', 'setAttribute 数字/布尔值统一转字符串存储', () => [
    sa('host', 'data-count', 42),
    sa('host', 'data-ratio', 0.5),
    sa('host', 'aria-hidden', true),
    ga('host', 'data-count'), ga('host', 'data-ratio'), ga('host', 'aria-hidden'),
    snap('host'),
  ]);
  add('attr-007', 'attributes', 'removeAttribute 删除不存在的属性不触发 MO 且保持幂等', () => [
    ra('host', 'nonexistent'), moTick(),
    ha('host', 'nonexistent'), ga('host', 'nonexistent'),
  ]);
  add('attr-008', 'attributes', 'removeAttribute 真实存在的属性触发一次 MO attributes 记录并清空值', () => [
    sa('host', 'data-x', '1'), moTick(),
    ra('host', 'data-x'), moTick(),
    ra('host', 'data-x'), moTick(),
    ga('host', 'data-x'), ha('host', 'data-x'),
  ]);
  add('attr-009', 'attributes', 'toggleAttribute 无 force 切换存在性，带 force 幂等', () => [
    { op: 'toggleAttribute', targetRef: 'host', name: 'data-on' },
    ha('host', 'data-on'),
    { op: 'toggleAttribute', targetRef: 'host', name: 'data-on' },
    ha('host', 'data-on'),
    { op: 'toggleAttribute', targetRef: 'host', name: 'data-on', force: true },
    { op: 'toggleAttribute', targetRef: 'host', name: 'data-on', force: true },
    ga('host', 'data-on'),
    { op: 'toggleAttribute', targetRef: 'host', name: 'data-on', force: false },
    ha('host', 'data-on'),
  ]);
  add('attr-010', 'attributes', '布尔属性 hidden 写入空串存在即隐藏，removeAttribute 恢复', () => [
    sa('host', 'hidden', ''),
    { op: 'guardAttributeClassify', targetRef: 'host', name: 'hidden' },
    snap('host'),
    ra('host', 'hidden'),
    { op: 'guardAttributeClassify', targetRef: 'host', name: 'hidden' },
    snap('host'),
  ]);
  add('attr-011', 'attributes', 'button 布尔属性 disabled IDL 与属性存在性同步（disabled setter / setAttribute）', () => [
    ce('button', 'btn'), ap('host', 'btn'),
    { op: 'setDisabled', targetRef: 'btn', value: true },
    { op: 'disabledGet', targetRef: 'btn' }, ha('btn', 'disabled'),
    { op: 'setDisabled', targetRef: 'btn', value: false },
    { op: 'disabledGet', targetRef: 'btn' }, ha('btn', 'disabled'),
    sa('btn', 'disabled', 'disabled'),
    { op: 'disabledGet', targetRef: 'btn' }, snap('btn'),
  ], { compareMo: false });
  add('attr-012', 'attributes', 'disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化）', () => [
    sa('host', 'disabled', 'false'),
    ga('host', 'disabled'), snap('host'),
    { op: 'disabledGet', targetRef: 'host' },
  ], { tags: ['boolean-literal-value'] });
  add('attr-013', 'attributes', 'id 属性 setAttribute 与 removeAttribute 后 IDL id 与 getAttribute 同步', () => [
    sa('host', 'id', 'panel-main'),
    { op: 'guardAttributeClassify', targetRef: 'host', name: 'id' },
    ga('host', 'id'), ha('host', 'id'), snap('host'),
    ra('host', 'id'), ga('host', 'id'), ha('host', 'id'), snap('host'),
  ]);
  add('attr-014', 'attributes', 'style 内联属性写入含 data URI 分号不被截断且序列化保留完整 url', () => [
    sa('host', 'style', 'background-image:url(data:image/png;base64,AAAA);width:32px;height:32px'),
    ga('host', 'style'), snap('host'),
    { op: 'geometryGet', targetRef: 'host' },
  ], { compareMo: true, tags: ['style-url-semicolon'] });
  add('attr-015', 'attributes', 'applyAttributeDiff 批量差异更新只写真正变化的属性', () => [
    sa('host', 'data-a', '1'), sa('host', 'data-b', '2'), moTick(),
    { op: 'applyAttributeDiff', targetRef: 'host', attrs: { 'data-a': '1', 'data-b': '3', 'data-c': '4' } },
    moTick(),
    ga('host', 'data-a'), ga('host', 'data-b'), ga('host', 'data-c'),
  ]);
  add('attr-016', 'attributes', 'setAttribute 写入 src 相对字符串保留原值（不解析成绝对 URL）', () => [
    ce('img', 'im'), ap('host', 'im'),
    sa('im', 'src', 'assets/icon.png'),
    ga('im', 'src'), { op: 'srcGet', targetRef: 'im' },
    sa('im', 'src', 'assets/icon.png'), ga('im', 'src'), snap('im'),
  ]);
  add('attr-017', 'attributes', '多属性批量写入在同一微任务内合并为一个 MutationObserver 批次', () => [
    sa('host', 'title', 't1'), sa('host', 'data-a', '1'), sa('host', 'data-b', '2'),
    moTick(),
    ga('host', 'title'), ga('host', 'data-a'), ga('host', 'data-b'),
  ]);
  add('attr-018', 'attributes', 'aria-* 与 data-* 多值覆盖后属性快照与 outerHTML 一致', () => [
    sa('host', 'aria-selected', 'false'), sa('host', 'role', 'option'), sa('host', 'data-key', 'k1'),
    sa('host', 'aria-selected', 'true'), sa('host', 'data-key', 'k2'),
    ga('host', 'aria-selected'), ga('host', 'role'), snap('host'),
  ]);

  // =========================================================================
  // 4. innerHTML (30)
  // =========================================================================
  add('html-001', 'innerhtml', 'innerHTML 解码常见实体 &amp; &lt; &gt; &quot; &#39; &nbsp;', () => [
    html('host', '<p id="e1">A &amp; B &lt;3&gt; &quot; &#39; &nbsp; end</p>'),
    tcg('host'), tcg('host'),
    { op: 'queryTextContent', targetRef: 'host', selector: '#e1' },
    hg('host'), ohg('host'), snap('host'),
  ]);
  add('html-002', 'innerhtml', 'innerHTML 属性值实体解码：title 与 href 中的 &amp; &quot;', () => [
    html('host', '<a id="lnk" title="Tom &amp; Jerry" href="/x?a=1&amp;b=2" data-tip="say &quot;hi&quot;">go</a>'),
    ga('host', 'title'), { op: 'queryFirst', targetRef: 'host', selector: '#lnk', as: 'lnk' },
    ga('lnk', 'title'), ga('lnk', 'href'), ga('lnk', 'data-tip'), snap('host'),
  ]);
  add('html-003', 'innerhtml', '实体只解码一次：&amp;lt; 解码为字面 &lt; 不二次变成标签', () => [
    html('host', '<p>A &amp;lt;b&amp;gt; B &amp;amp; C</p>'),
    tcg('host'), hg('host'), ohg('host'), snap('host'),
  ]);
  add('html-004', 'innerhtml', '数字字符引用十进制与十六进制（&#65; &#x41; &#0; 替换 U+FFFD）', () => [
    html('host', '<span>&#65;&#x42;&#x1F600;</span>'),
    tcg('host'), hg('host'),
  ], { compareMo: true });
  add('html-005', 'innerhtml', 'innerHTML getter 序列化保留标签结构（区别于 typora 返回 textContent）', () => [
    html('host', '<div class="a">A<span>B</span><br>C</div>'),
    hg('host'), tcg('host'), ohg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'span' },
  ]);
  add('html-006', 'innerhtml', 'innerHTML 序列化 round-trip：读回 innerHTML 再写回不丢结构', () => [
    html('host', '<div class="a"><span>S1</span> &amp; <b>B2</b><input type="text" value="v"></div>'),
    { op: 'innerHTMLRoundTrip', targetRef: 'host' },
    hg('host'), tcg('host'), ohg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'span' },
    { op: 'queryAllCount', targetRef: 'host', selector: 'b' },
  ]);
  add('html-007', 'innerhtml', 'innerHTML 含 script 标签：脚本不执行且文本保留', () => [
    html('host', '<script>if (window) window.__domP0Pwn = (window.__domP0Pwn || 0) + 1;</script><p>after</p>'),
    tcg('host'), hg('host'), ohg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'script' },
  ]);
  add('html-008', 'innerhtml', 'innerHTML 含 onerror 属性与 <img>：属性字符串保留但不执行业务脚本', () => [
    html('host', '<img src="x-invalid.png" onerror="window.__pwnErr=1" alt="A &amp; B"><div>ok</div>'),
    tcg('host'), { op: 'queryFirst', targetRef: 'host', selector: 'img', as: 'im' },
    ga('im', 'onerror'), ga('im', 'alt'), ohg('host'),
  ]);
  add('html-009', 'innerhtml', 'innerHTML 多层嵌套标签与文本混合查询 textContent 顺序', () => [
    html('host', '<section><h2>Title</h2><ul><li>One</li><li>Two <em>em</em></li></ul><p>Tail</p></section>'),
    tcg('host'), { op: 'queryTextContent', targetRef: 'host', selector: 'li' },
    hg('host'), ohg('host'),
  ]);
  add('html-010', 'innerhtml', 'innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点', () => [
    html('host', '<b>old</b>'),
    html('host', '纯文本 123'),
    tcg('host'), hg('host'), ohg('host'),
    { op: 'textContentIdentityCheck', targetRef: 'host' },
    html('host', '纯文本 123'),
    { op: 'textContentIdentityCheck', targetRef: 'host' },
  ]);
  add('html-011', 'innerhtml', 'innerHTML 赋纯空格 "   " 保留空白 Text 节点而不是清空', () => [
    html('host', '<i>x</i>'),
    html('host', '   '),
    tcg('host'), hg('host'), ohg('host'),
    snap('host'),
  ]);
  add('html-012', 'innerhtml', 'innerHTML 赋空串清空子节点，再次赋空串为 noop', () => [
    html('host', '<span>gone</span>'),
    html('host', ''), moTick(),
    tcg('host'), hg('host'), ohg('host'),
    html('host', ''), moTick(),
    snap('host'),
  ]);
  add('html-013', 'innerhtml', 'innerHTML 文本 \\r\\n 与 \\r 归一化为 \\n', () => [
    html('host', 'line1\r\nline2\rend'),
    tcg('host'), hg('host'),
    html('host', '<p>a\r\nb\rc</p>'),
    tcg('host'), hg('host'),
  ]);
  add('html-014', 'innerhtml', 'textContent 写入不解析 < 与 & 标签与实体', () => [
    tc('host', '<b>&amp;</b>'),
    tcg('host'), hg('host'), ohg('host'),
  ]);
  add('html-015', 'innerhtml', 'textContent 同值连续写入复用唯一 Text 节点且不破坏引用', () => [
    tc('host', 'stable'),
    { op: 'textContentIdentityCheck', targetRef: 'host' },
    tcg('host'), tc('host', ''), tcg('host'), ohg('host'),
  ]);
  add('html-016', 'innerhtml', 'void 元素 img/br/input 序列化不带闭合标签且保留属性', () => [
    html('host', '<img src="a.png" alt="pic"><br><input type="checkbox" checked><span>x</span>'),
    hg('host'), ohg('host'), tcg('host'),
  ]);
  add('html-017', 'innerhtml', 'HTML 属性名与标签名大写输入归一为小写序列化', () => [
    html('host', '<DIV CLASS="Foo Bar" ID="MainBox" DATA-Kind="card"><SPAN>hi</SPAN></DIV>'),
    hg('host'), ohg('host'),
  ]);
  add('html-018', 'innerhtml', '未闭合 li 自动闭合与嵌套结构序列化', () => [
    html('host', '<ul><li>one<li>two</ul>'),
    hg('host'), ohg('host'), tcg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'li' },
  ]);
  add('html-019', 'innerhtml', 'p 标签遇到块级 div 自动闭合', () => [
    html('host', '<p>para<div>block</div></p>'),
    hg('host'), ohg('host'), tcg('host'),
  ]);
  add('html-020', 'innerhtml', '注释节点在 innerHTML 序列化中保留但不进入 textContent', () => [
    html('host', '<p>a<!-- note -->b</p>'),
    tcg('host'), hg('host'), ohg('host'),
  ]);
  add('html-021', 'innerhtml', 'innerHTML 写 table>tr>td 自动补 tbody 的 Chrome HTML5 树构建规则', () => [
    html('host', '<table><tr><td>A</td><td>B</td></tr></table>'),
    tcg('host'), hg('host'), ohg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'tbody' },
    { op: 'queryAllCount', targetRef: 'host', selector: 'td' },
  ]);
  add('html-022', 'innerhtml', 'innerHTML 连续多次结构化模板写入相同骨架：保结构且文本更新正确', () => [
    html('host', '<div class="card"><span class="t">HP: 10</span><b class="n">3</b></div>'),
    html('host', '<div class="card"><span class="t">HP: 9</span><b class="n">3</b></div>'),
    html('host', '<div class="card"><span class="t">HP: 8</span><b class="n">4</b></div>'),
    tcg('host'), hg('host'), ohg('host'),
  ]);
  add('html-023', 'innerhtml', 'innerHTML 结构化模板切换标签形态后 DOM 终态与 Chrome 一致', () => [
    html('host', '<div><p>a</p><span>b</span></div>'),
    html('host', '<section><ul><li>x</li><li>y</li><li>z</li></ul></section>'),
    tcg('host'), ohg('host'),
    { op: 'queryAllCount', targetRef: 'host', selector: 'li' },
  ]);
  add('html-024', 'innerhtml', 'bridge 外部 textContent 修改后再走 innerHTML 结构化写入不残留旧文本', () => [
    html('host', '<div><span>a</span><span>b</span></div>'),
    tc('host', 'external text'),
    html('host', '<p>fresh &amp; clean</p>'),
    tcg('host'), hg('host'), ohg('host'),
  ]);
  add('html-025', 'innerhtml', 'innerHTML 同帧连续两次写不同骨架：后写覆盖先写终态一致', () => [
    html('host', '<div>first</div>'),
    html('host', '<p>second</p><p>third</p>'),
    tcg('host'), ohg('host'), snap('host'),
  ]);
  add('html-026', 'innerhtml', 'innerHTML 中 data URI 内联样式分号不截断且属性可读', () => [
    html('host', '<div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div>'),
    { op: 'queryFirst', targetRef: 'host', selector: '#bg', as: 'bg' },
    ga('bg', 'style'), ga('bg', 'id'), hg('host'),
  ]);
  add('html-027', 'innerhtml', 'innerHTML 嵌套 input checkbox 后通过查询设置 checked 并读取状态', () => [
    html('host', '<label><input type="checkbox" class="cb">Enable</label>'),
    { op: 'queryFirst', targetRef: 'host', selector: '.cb', as: 'cb' },
    setChk('cb', true), chk('cb'), click('cb'), chk('cb'),
    tcg('host'), ohg('host'),
  ]);
  add('html-028', 'innerhtml', 'innerHTML 删除旧子节点后对其旧引用监听器的派发不再影响新 DOM', () => [
    html('host', '<button id="oldBtn">old</button>'),
    { op: 'queryFirst', targetRef: 'host', selector: '#oldBtn', as: 'oldBtn' },
    al('oldBtn', 'click', 'oldFn', 'oldListener'),
    html('host', '<div id="newBtn">new</div>'),
    click('oldBtn'),
    click('host'),
    { op: 'queryFirst', targetRef: 'host', selector: '#newBtn', as: 'newBtn' },
    click('newBtn'), tcg('host'), ohg('host'),
  ]);
  add('html-029', 'innerhtml', 'innerHTML 文本含相邻文本节点合并：连续实体与普通文本连成单文本流', () => [
    html('host', 'Hello &amp; <!--c--> world &nbsp;&amp;&lt;'),
    tcg('host'), hg('host'), ohg('host'),
  ]);
  add('html-030', 'innerhtml', 'innerHTML 子树 data-* 与 class 在多次同模板重写后属性快照正确', () => [
    html('host', '<div class="row active" data-idx="0" data-name="a">A</div>'),
    html('host', '<div class="row" data-idx="1" data-name="b">B</div>'),
    { op: 'queryFirst', targetRef: 'host', selector: 'div', as: 'row' },
    cl('row', 'contains', ['active']), dsg('row', 'idx'), dsg('row', 'name'), snap('row'), snap('host'),
  ]);

  // =========================================================================
  // 5. coalesce (8)
  // =========================================================================
  add('coal-001', 'coalesce', '同帧两次 coalesce innerHTML 写入合并为最后一次写入的终态与顺序', () => [
    { op: 'createElement', tag: 'div', as: 'list' }, ap('host', 'list'),
    { op: 'setInnerHTML', targetRef: 'list', html: '<p>first</p>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'list', html: '<p>second</p><span>s</span>', options: { coalesce: true } },
    { op: 'flushCoalescer' },
    tcg('list'), hg('host'), ohg('host'), moTick(),
  ], { compareMo: false, tags: ['coalesce-merge'] });
  add('coal-002', 'coalesce', '同帧对两个不同目标各写两次 coalesce：各保留各自最后一次写', () => [
    { op: 'createElement', tag: 'div', as: 'a' }, ap('host', 'a'),
    { op: 'createElement', tag: 'div', as: 'b' }, ap('host', 'b'),
    { op: 'setInnerHTML', targetRef: 'a', html: '<i>a1</i>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'b', html: '<i>b1</i>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'a', html: '<i>a2</i>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'b', html: '<b>b2</b><b>b3</b>', options: { coalesce: true } },
    { op: 'flushCoalescer' },
    tcg('a'), tcg('b'), hg('host'),
  ], { compareMo: false, tags: ['coalesce-merge'] });
  add('coal-003', 'coalesce', 'coalesce 后读几何 getBoundingClientRect 必须先 flush 未落盘的 innerHTML', () => [
    sa('host', 'style', 'position:absolute;left:10px;top:20px;width:60px;height:30px'),
    { op: 'setInnerHTML', targetRef: 'host', html: '<div style="position:absolute;left:5px;top:6px;width:20px;height:10px">inner</div>', options: { coalesce: true } },
    { op: 'geometryGet', targetRef: 'host' },
    tcg('host'), ohg('host'),
  ], { compareMo: false, tags: ['coalesce-barrier'] });
  add('coal-004', 'coalesce', 'coalesce 后读 textContent 查询屏障先 flush 再返回文本', () => [
    { op: 'setInnerHTML', targetRef: 'host', html: '<span>stale</span>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'host', html: '<span>fresh text</span>', options: { coalesce: true } },
    tcg('host'), ohg('host'),
  ], { compareMo: false, tags: ['coalesce-barrier'] });
  add('coal-005', 'coalesce', 'coalesce 后同步 dispatchEvent 事件屏障先 flush 保证监听器读到新 DOM', () => [
    al('host', 'ping', 'evReadText', 'reader', { bubbles: true }, [
      { kind: 'log' },
      { kind: 'readDom' },
    ]),
    { op: 'setInnerHTML', targetRef: 'host', html: '<b>before-event</b>', options: { coalesce: true } },
    disp('host', 'ping', { bubbles: true }),
    ohg('host'),
  ], { compareMo: false, tags: ['coalesce-barrier'] });
  add('coal-006', 'coalesce', 'coalesce 跨 barrierFlush 显式屏障后多次写顺序执行终态一致', () => [
    { op: 'setInnerHTML', targetRef: 'host', html: '<p>stage1</p>', options: { coalesce: true } },
    { op: 'barrierFlush', reason: 'explicit-barrier' },
    { op: 'setInnerHTML', targetRef: 'host', html: '<p>stage2</p><i>end</i>', options: { coalesce: true } },
    { op: 'flushCoalescer' },
    tcg('host'), ohg('host'),
  ], { compareMo: false, tags: ['coalesce-barrier'] });
  add('coal-007', 'coalesce', '同帧 coalesce 连续三次同骨架文本更新收敛到最终文本', () => [
    { op: 'setInnerHTML', targetRef: 'host', html: '<div class="hud"><span class="v">0</span></div>', options: { coalesce: true } },
    { op: 'flushCoalescer' },
    { op: 'setInnerHTML', targetRef: 'host', html: '<div class="hud"><span class="v">1</span></div>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'host', html: '<div class="hud"><span class="v">2</span></div>', options: { coalesce: true } },
    { op: 'setInnerHTML', targetRef: 'host', html: '<div class="hud"><span class="v">3</span></div>', options: { coalesce: true } },
    { op: 'flushCoalescer' },
    tcg('host'), hg('host'), ohg('host'),
  ], { compareMo: false, tags: ['coalesce-merge'] });
  add('coal-008', 'coalesce', '非 coalesce 普通 innerHTML 顺序执行：中间态可被同步事件观察到时顺序一致', () => [
    html('host', '<p>one</p>'),
    disp('host', 'custom-evt', { bubbles: false }),
    html('host', '<p>two</p>'),
    html('host', '<p>three</p>'),
    tcg('host'), ohg('host'),
  ]);

  // =========================================================================
  // 6. events (32)
  // =========================================================================
  const chainNodes = () => [
    ce('section', 'outer'), ap('host', 'outer'),
    ce('div', 'mid'), ap('outer', 'mid'),
    ce('button', 'inner'), ap('mid', 'inner'),
  ];
  add('ev-001', 'events', '事件捕获 outer->mid -> 目标 AT_TARGET -> 冒泡 mid->outer 精确顺序与 eventPhase', () => [
    ...chainNodes(),
    al('outer', 'ping', 'oc', 'outer-cap', { capture: true }),
    al('mid', 'ping', 'mc', 'mid-cap', { capture: true }),
    al('inner', 'ping', 'ic', 'inner-cap', { capture: true }),
    al('inner', 'ping', 'ib', 'inner-bub', { capture: false }),
    al('mid', 'ping', 'mb', 'mid-bub', { capture: false }),
    al('outer', 'ping', 'ob', 'outer-bub', { capture: false }),
    disp('inner', 'ping', { bubbles: true, cancelable: true }),
  ]);
  add('ev-002', 'events', 'AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册）', () => [
    al('host', 't', 'b1', 'bub1', false),
    al('host', 't', 'c1', 'cap1', true),
    al('host', 't', 'b2', 'bub2', false),
    al('host', 't', 'c2', 'cap2', true),
    disp('host', 't', { bubbles: true, cancelable: true }),
  ], { tags: ['at-target-order'] });
  add('ev-003', 'events', 'bubbles:false 事件仍走祖先 capture 与 AT_TARGET，不走祖先 bubble', () => [
    ...chainNodes(),
    al('outer', 'nf', 'oc', 'outer-cap', true),
    al('mid', 'nf', 'mc', 'mid-cap', true),
    al('inner', 'nf', 'ic', 'inner-cap', true),
    al('inner', 'nf', 'ib', 'inner-bub', false),
    al('mid', 'nf', 'mb', 'mid-bub', false),
    al('outer', 'nf', 'ob', 'outer-bub', false),
    disp('inner', 'nf', { bubbles: false, cancelable: true }),
  ]);
  add('ev-004', 'events', 'AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为）', () => [
    ce('div', 'p'), ap('host', 'p'), ce('span', 'c'), ap('p', 'c'),
    al('p', 'u', 'pc', 'p-cap', true),
    al('c', 'u', 'cs', 'c-cap-stop', true, [{ kind: 'log' }, { kind: 'stopPropagation' }]),
    al('c', 'u', 'cb1', 'c-bub1', false),
    al('c', 'u', 'cb2', 'c-bub2', false),
    al('p', 'u', 'pb', 'p-bub', false),
    disp('c', 'u', { bubbles: true, cancelable: true }),
  ]);
  add('ev-005', 'events', 'once:true 监听器只触发一次，第二次 dispatch 不再调用', () => [
    al('host', 'once1', 'fOnce', 'onceFn', { once: true }),
    al('host', 'once1', 'fKeep', 'keepFn', { once: false }),
    disp('host', 'once1', { bubbles: true }),
    disp('host', 'once1', { bubbles: true }),
  ]);
  add('ev-006', 'events', '捕获路径祖先 once:true 触发一次后移除不影响目标监听', () => [
    ...chainNodes(),
    al('outer', 'evx', 'oCapOnce', 'outerCapOnce', { capture: true, once: true }),
    al('inner', 'evx', 'iBub', 'innerBub'),
    disp('inner', 'evx', { bubbles: true }),
    disp('inner', 'evx', { bubbles: true }),
  ]);
  add('ev-007', 'events', '同节点多次 once:true 监听器在同一次派发中各自触发一次', () => [
    al('host', 'm', 'm1', 'm1', { once: true }),
    al('host', 'm', 'm2', 'm2', { once: true }),
    disp('host', 'm', { bubbles: true }),
    disp('host', 'm', { bubbles: true }),
  ]);
  add('ev-008', 'events', 'stopPropagation 阻止后续祖先节点但不阻止同节点后续监听器', () => [
    ...chainNodes(),
    al('outer', 'sp', 'osp', 'outer-bub'),
    al('mid', 'sp', 'msp', 'mid-bub'),
    al('inner', 'sp', 'i1', 'inner-1', false, [{ kind: 'log' }, { kind: 'stopPropagation' }]),
    al('inner', 'sp', 'i2', 'inner-2', false, [{ kind: 'log' }]),
    al('inner', 'sp', 'i3', 'inner-3', false, [{ kind: 'log' }]),
    disp('inner', 'sp', { bubbles: true, cancelable: true }),
  ]);
  add('ev-009', 'events', 'stopImmediatePropagation 阻止同节点后续监听器与祖先传播', () => [
    ...chainNodes(),
    al('outer', 'si', 'osi', 'outer-bub'),
    al('inner', 'si', 'i1', 'inner-1', false, [{ kind: 'log' }, { kind: 'stopImmediatePropagation' }]),
    al('inner', 'si', 'i2', 'inner-2'),
    disp('inner', 'si', { bubbles: true, cancelable: true }),
  ]);
  add('ev-010', 'events', '捕获阶段祖先调用 stopPropagation 阻止到达 target', () => [
    ...chainNodes(),
    al('outer', 'sc', 'osc', 'outer-cap', true, [{ kind: 'log' }, { kind: 'stopPropagation' }]),
    al('mid', 'sc', 'msc', 'mid-cap', true),
    al('inner', 'sc', 'isc', 'inner-any'),
    disp('inner', 'sc', { bubbles: true, cancelable: true }),
  ]);
  add('ev-011', 'events', 'preventDefault 令 defaultPrevented=true 且 dispatchEvent 返回 false', () => [
    al('host', 'pd', 'pdFn', 'preventer', { cancelable: true }, [{ kind: 'log' }, { kind: 'preventDefault' }]),
    al('host', 'pd', 'pdFn2', 'laterSeesDefaultPrevented', false, [{ kind: 'log' }]),
    disp('host', 'pd', { bubbles: true, cancelable: true }),
  ]);
  add('ev-012', 'events', 'cancelable:false 事件调用 preventDefault 无效，dispatchEvent 返回 true', () => [
    al('host', 'nc', 'ncFn', 'preventer', false, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    disp('host', 'nc', { bubbles: true, cancelable: false }),
  ]);
  add('ev-013', 'events', 'passive:true 监听器内 preventDefault 无效且 defaultPrevented 保持 false', () => [
    al('host', 'pv', 'pvFn', 'passiveFn', { passive: true, cancelable: true }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    al('host', 'pv', 'pvNext', 'nonPassiveAfter', { passive: false, cancelable: true }, [{ kind: 'log' }]),
    disp('host', 'pv', { bubbles: true, cancelable: true }),
  ]);
  add('ev-014', 'events', 'passive:true 与后续非 passive 监听器隔离：passive 后非 passive 可以成功 preventDefault', () => [
    al('host', 'pv2', 'p1', 'passiveFirst', { passive: true }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    al('host', 'pv2', 'p2', 'activeSecond', { passive: false }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    disp('host', 'pv2', { bubbles: true, cancelable: true }),
  ]);
  add('ev-015', 'events', 'passive 祖先捕获监听中 preventDefault 无效而目标非 passive 有效', () => [
    ce('div', 'p'), ap('host', 'p'), ce('span', 'c'), ap('p', 'c'),
    al('p', 'px', 'pCapP', 'pCapPassive', { capture: true, passive: true }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    al('c', 'px', 'cBubA', 'cActive', { passive: false }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    disp('c', 'px', { bubbles: true, cancelable: true }),
  ]);
  add('ev-016', 'events', 'removeEventListener 必须 capture 匹配：只传默认 false 不移除 capture=true 监听', () => [
    al('host', 'rm1', 'fnBoth', 'shared', { capture: true }),
    al('host', 'rm1', 'fnBoth', 'shared', { capture: false }),
    rl('host', 'rm1', 'fnBoth', false),
    disp('host', 'rm1', { bubbles: true }),
    rl('host', 'rm1', 'fnBoth', true),
    disp('host', 'rm1', { bubbles: true }),
  ]);
  add('ev-017', 'events', 'removeEventListener 传 {capture:true} 对象只删捕获监听保留冒泡监听', () => [
    al('host', 'rm2', 'f2', 'cap', { capture: true }),
    al('host', 'rm2', 'f2', 'bub', { capture: false }),
    rl('host', 'rm2', 'f2', { capture: true }),
    disp('host', 'rm2', { bubbles: true }),
  ]);
  add('ev-018', 'events', 'removeEventListener 第三参布尔 true 等价于 {capture:true}', () => [
    al('host', 'rm3', 'f3', 'cap', true),
    al('host', 'rm3', 'f3', 'bub', false),
    rl('host', 'rm3', 'f3', true),
    disp('host', 'rm3', { bubbles: true }),
  ]);
  add('ev-019', 'events', '相同 (type, callback, capture) 重复 addEventListener 去重只触发一次', () => [
    al('host', 'dup', 'dupFn', 'first', { once: false }),
    al('host', 'dup', 'dupFn', 'second-ignored', { once: false }),
    disp('host', 'dup', { bubbles: true }),
  ]);
  add('ev-020', 'events', '重复注册只匹配 (type, handler, capture) 三元组：先注册非 once 后续 once:true 被忽略', () => [
    al('host', 'dup2', 'fDup2', 'firstNonOnce', { once: false }),
    al('host', 'dup2', 'fDup2', 'secondOnceIgnored', { once: true }),
    disp('host', 'dup2', { bubbles: true }),
    disp('host', 'dup2', { bubbles: true }),
  ]);
  add('ev-021', 'events', '同一 handler 以 capture true/false 注册共存且 target 处各触发一次', () => [
    ce('span', 'child'), ap('host', 'child'),
    al('host', 'both', 'fB', 'capListener', true),
    al('host', 'both', 'fB', 'bubListener', false),
    disp('child', 'both', { bubbles: true }),
  ]);
  add('ev-022', 'events', '派发期间移除后续监听器：被移除的监听器本次不再触发', () => [
    al('host', 'lv', 'remover', 'firstRemovesSecond', false, [
      { kind: 'log' },
      { kind: 'removeListener', targetRef: 'host', type: 'lv', handlerFnId: 'secondFn' },
    ]),
    al('host', 'lv', 'secondFn', 'secondShouldNotRun'),
    al('host', 'lv', 'thirdFn', 'thirdStillRuns'),
    disp('host', 'lv', { bubbles: true }),
  ]);
  add('ev-023', 'events', '同节点派发期间新 addEventListener 监听器本次派发不触发，下次才触发', () => [
    al('host', 'addN', 'adder', 'adder', false, [
      { kind: 'log' },
      { kind: 'addListener', targetRef: 'host', type: 'addN', handlerFnId: 'dynFn', label: 'addedDuring', actions: [{ kind: 'log' }] },
    ]),
    disp('host', 'addN', { bubbles: true }),
    disp('host', 'addN', { bubbles: true }),
  ]);
  add('ev-024', 'events', '目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测）', () => [
    ce('div', 'p'), ap('host', 'p'), ce('span', 'c'), ap('p', 'c'),
    al('p', 'zz', 'pOld', 'p-existing'),
    al('c', 'zz', 'cFirst', 'c-first', false, [
      { kind: 'log' },
      { kind: 'addListener', targetRef: 'p', type: 'zz', handlerFnId: 'pAdded', label: 'p-added-in-bubble', actions: [{ kind: 'log' }] },
    ]),
    disp('c', 'zz', { bubbles: true }),
  ], { tags: ['listener-added-ancestor-snapshot'] });
  add('ev-025', 'events', '祖先捕获阶段向目标添加 bubble 监听器：到达 target 时新监听器触发（Chrome 实测）', () => [
    ce('div', 'p'), ap('host', 'p'), ce('span', 'c'), ap('p', 'c'),
    al('p', 'aa', 'pCapAdd', 'p-cap', { capture: true }, [
      { kind: 'log' },
      { kind: 'addListener', targetRef: 'c', type: 'aa', handlerFnId: 'cAddedCap', label: 'c-added-in-capture', actions: [{ kind: 'log' }] },
    ]),
    al('c', 'aa', 'cExisting', 'c-existing'),
    disp('c', 'aa', { bubbles: true }),
  ], { tags: ['listener-added-ancestor-snapshot'] });
  add('ev-026', 'events', 'setOnEventHandler onclick 属性处理器与 addEventListener 按设置先后排序且不重复', () => [
    { op: 'setOnEventHandler', targetRef: 'host', type: 'click', handlerFnId: 'on1', label: 'onclick1' },
    al('host', 'click', 'l1', 'listenerAfterOn'),
    disp('host', 'click', { bubbles: true, cancelable: true, isMouseEvent: true }),
  ]);
  add('ev-027', 'events', '先 addEventListener 后赋 onclick：on* 处理器排在 addEventListener 之后', () => [
    al('host', 'click', 'lFirst', 'listenerBeforeOn'),
    { op: 'setOnEventHandler', targetRef: 'host', type: 'click', handlerFnId: 'onSecond', label: 'onclickSecond' },
    disp('host', 'click', { bubbles: true, cancelable: true, isMouseEvent: true }),
  ]);
  add('ev-028', 'events', 'onclick 重复赋值替换原处理器保持原位置且旧函数不再触发', () => [
    { op: 'setOnEventHandler', targetRef: 'host', type: 'click', handlerFnId: 'onOld', label: 'onOld' },
    al('host', 'click', 'lMid', 'lMid'),
    { op: 'setOnEventHandler', targetRef: 'host', type: 'click', handlerFnId: 'onNew', label: 'onNew' },
    disp('host', 'click', { bubbles: true, isMouseEvent: true }),
  ]);
  add('ev-029', 'events', 'onclick 赋 null 移除处理器且不影响其他监听器', () => [
    { op: 'setOnEventHandler', targetRef: 'host', type: 'ping', handlerFnId: 'onTmp', label: 'onTmp' },
    al('host', 'ping', 'keepL', 'keepListener'),
    { op: 'setOnEventHandler', targetRef: 'host', type: 'ping', handlerFnId: null },
    disp('host', 'ping', { bubbles: true }),
  ]);
  add('ev-030', 'events', '复用同一事件对象跨两次 dispatch 不残留 propagation/defaultPrevented 状态', () => [
    ce('div', 'p'), ap('host', 'p'),
    al('host', 'reuse', 'rStop', 'stopperOnce', { once: true }, [{ kind: 'log' }, { kind: 'stopPropagation' }]),
    al('p', 'reuse', 'pWatch', 'parentWatch'),
    disp('host', 'reuse', { bubbles: true, cancelable: true, reuseKey: 'sharedEvt' }),
    disp('host', 'reuse', { bubbles: true, cancelable: true, reuseKey: 'sharedEvt' }),
  ]);
  add('ev-031', 'events', '在 stopPropagation 的同节点后续监听器中读取 event.cancelBubble 为 true', () => [
    al('host', 'cb', 'cbFirst', 'first', false, [{ kind: 'stopPropagation' }, { kind: 'log' }]),
    al('host', 'cb', 'cbSecond', 'second'),
    disp('host', 'cb', { bubbles: true, cancelable: true, reuseKey: 'cbEvt' }),
  ]);
  add('ev-032', 'events', '非冒泡自定义事件在祖先 bubble 监听器不触发而 capture 触发', () => [
    ce('div', 'wrap'), ap('host', 'wrap'), ce('span', 't'), ap('wrap', 't'),
    al('wrap', 'nb', 'wCap', 'wrapCap', true),
    al('wrap', 'nb', 'wBub', 'wrapBub', false),
    al('t', 'nb', 'tBub', 'tBub', false),
    disp('t', 'nb', { bubbles: false, cancelable: false }),
  ]);

  // =========================================================================
  // 7. activation (16)
  // =========================================================================
  add('act-001', 'activation', 'connected checkbox 执行 click() 翻转 checked 并派发 click->input->change 顺序', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('cb', 'click', 'c1', 'cb-click'), al('cb', 'input', 'c2', 'cb-input'), al('cb', 'change', 'c3', 'cb-change'),
    click('cb', 'method'), chk('cb'), click('cb', 'method'), chk('cb'),
  ]);
  add('act-002', 'activation', 'checkbox click 被 preventDefault：checked 回滚、无 input/change、dispatchEvent 返回 false', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('cb', 'click', 'c1', 'cb-click-pd', false, [{ kind: 'log' }, { kind: 'preventDefault' }]),
    al('cb', 'input', 'c2', 'cb-input'), al('cb', 'change', 'c3', 'cb-change'),
    chk('cb'),
    { op: 'dispatchEvent', targetRef: 'cb', type: 'click', bubbles: true, cancelable: true, isMouseEvent: true },
    chk('cb'), click('cb', 'method'), chk('cb'),
  ]);
  add('act-003', 'activation', 'checkbox 监听器 stopPropagation 不阻止默认翻转与自身 input/change', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('host', 'click', 'hc', 'host-click'), al('host', 'input', 'hi', 'host-input'), al('host', 'change', 'hcg', 'host-change'),
    al('cb', 'click', 'c1', 'cb-stop-click', false, [{ kind: 'log' }, { kind: 'stopPropagation' }]),
    click('cb', 'method'), chk('cb'),
  ]);
  add('act-004', 'activation', 'checkbox passive:true 监听器 preventDefault 无效：checked 正常翻转', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('cb', 'click', 'p1', 'passive-attempt', { passive: true }, [{ kind: 'preventDefault' }, { kind: 'log' }]),
    click('cb', 'method'), chk('cb'),
  ]);
  add('act-005', 'activation', 'checkbox 通过 dispatchEvent(new Event("click")) 非鼠标事件不触发激活翻转', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('cb', 'click', 'c1', 'cb-click'), chk('cb'),
    disp('cb', 'click', { bubbles: true, cancelable: true, isMouseEvent: false }),
    chk('cb'), snap('host'),
  ]);
  add('act-006', 'activation', 'checkbox 通过 dispatchEvent(new MouseEvent("click")) 触发默认翻转与回滚', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('cb', 'click', 'c1', 'cb-click-mouse'), chk('cb'),
    disp('cb', 'click', { bubbles: true, cancelable: true, isMouseEvent: true }),
    chk('cb'), snap('host'),
  ]);
  add('act-007', 'activation', 'checkbox 初始 checked 为 true 时 click 翻转为 false', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), sa('cb', 'checked', ''), ap('host', 'cb'),
    setChk('cb', true), chk('cb'), click('cb'), chk('cb'),
  ]);
  add('act-008', 'activation', 'disabled checkbox 执行 click() 不派发 click 也不翻转 checked', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    setChk('cb', true),
    al('cb', 'click', 'dc', 'disabled-click'), al('cb', 'change', 'dch', 'disabled-change'),
    { op: 'setDisabled', targetRef: 'cb', value: true },
    click('cb'), chk('cb'), { op: 'disabledGet', targetRef: 'cb' },
  ]);
  add('act-009', 'activation', 'checkbox input 事件 bubbles=true cancelable=false、change 事件 bubbles=true cancelable=false', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('host', 'cb'),
    al('host', 'input', 'hi', 'host-input-bubble'), al('host', 'change', 'hc', 'host-change-bubble'),
    click('cb'), chk('cb'),
  ]);
  add('act-010', 'activation', '嵌套 label 内点击 span 文本触发 label 关联 checkbox 的完整事件链与翻转', () => [
    ce('label', 'lab'), ap('host', 'lab'),
    ce('span', 'txt'), ap('lab', 'txt'), tc('txt', 'Toggle me'),
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('lab', 'cb'),
    al('txt', 'click', 't1', 'txt-click'),
    al('lab', 'click', 'l1', 'label-click'),
    al('cb', 'click', 'b1', 'cb-click'),
    al('lab', 'input', 'li', 'label-input'), al('lab', 'change', 'lc', 'label-change'),
    click('txt', 'method'), chk('cb'),
    ohg('host'),
  ]);
  add('act-011', 'activation', 'label for="id" 关联外部 checkbox：点击 label 翻转目标 input 且两次点击翻转两次', () => [
    ce('label', 'lab'), sa('lab', 'for', 'target-cb'), tc('lab', 'Pick'), ap('host', 'lab'),
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), sa('cb', 'id', 'target-cb'), ap('host', 'cb'),
    al('lab', 'click', 'lc', 'label-click'), al('cb', 'click', 'cc', 'cb-click'), al('cb', 'change', 'ccg', 'cb-change'),
    click('lab'), chk('cb'),
    click('lab'), chk('cb'),
  ]);
  add('act-012', 'activation', 'label click 监听器 preventDefault 阻止激活内部 checkbox', () => [
    ce('label', 'lab'), ap('host', 'lab'),
    ce('span', 'txt'), ap('lab', 'txt'), tc('txt', 'No toggle'),
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('lab', 'cb'),
    al('lab', 'click', 'lp', 'label-preventer', false, [{ kind: 'log' }, { kind: 'preventDefault' }]),
    al('cb', 'click', 'cp', 'cb-click-should-not-run'),
    click('txt', 'method'), chk('cb'), click('lab', 'method'), chk('cb'),
  ]);
  add('act-013', 'activation', 'detached（未挂载）checkbox click() 翻转 checked 但不派发 input/change（Chrome 实测）', () => [
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'),
    al('cb', 'click', 'dc1', 'det-click'), al('cb', 'input', 'di1', 'det-input'), al('cb', 'change', 'dch1', 'det-change'),
    click('cb'), chk('cb'), click('cb'), chk('cb'),
  ]);
  add('act-014', 'activation', 'button 元素 click() 触发捕获/冒泡与默认派发返回值，无 checkbox 副作用', () => [
    ce('button', 'btn'), ap('host', 'btn'), tc('btn', 'OK'),
    al('host', 'click', 'bcap', 'host-capture', { capture: true }),
    al('btn', 'click', 'btn1', 'btn-click-1'),
    al('btn', 'click', 'btn2', 'btn-click-2'),
    al('host', 'click', 'bub', 'host-bubble'),
    click('btn'), tcg('btn'), ohg('host'),
  ]);
  add('act-015', 'activation', 'input 先 setValue 修改 value 属性再 setChecked 不混淆 value 与 checked', () => [
    ce('input', 'inp'), sa('inp', 'type', 'checkbox'), sa('inp', 'value', 'yes-val'), ap('host', 'inp'),
    { op: 'valueGet', targetRef: 'inp' },
    setChk('inp', true), chk('inp'), { op: 'valueGet', targetRef: 'inp' },
    { op: 'setValue', targetRef: 'inp', value: 'changed' }, { op: 'valueGet', targetRef: 'inp' }, chk('inp'),
  ]);
  add('act-016', 'activation', '非 label 普通 div 内的 checkbox 点击只触发自身 click 不二次激活', () => [
    ce('div', 'box'), ap('host', 'box'),
    ce('input', 'cb'), sa('cb', 'type', 'checkbox'), ap('box', 'cb'),
    al('box', 'click', 'bc', 'box-click'), al('cb', 'click', 'cc', 'cb-click'), al('cb', 'change', 'cgc', 'cb-change'),
    click('cb'), chk('cb'),
  ]);

  // =========================================================================
  // 8. geometry (8)
  // =========================================================================
  add('geo-001', 'geometry', '受控 absolute + content-box 盒模型 getBoundingClientRect 数值精确', () => [
    sa('host', 'style', 'position:absolute;left:20px;top:30px;width:100px;height:50px;padding:5px;border:2px solid black;box-sizing:content-box;margin:0'),
    { op: 'geometryGet', targetRef: 'host' },
  ]);
  add('geo-002', 'geometry', '受控 absolute + border-box 盒模型 width/height 含 padding 与 border', () => [
    sa('host', 'style', 'position:absolute;left:20px;top:30px;width:100px;height:50px;padding:5px;border:2px solid black;box-sizing:border-box;margin:0'),
    { op: 'geometryGet', targetRef: 'host' },
  ]);
  add('geo-003', 'geometry', 'relative 父容器 + absolute 子元素含 margin 的 rect 与 offsetLeft/offsetTop', () => [
    sa('host', 'style', 'position:relative;left:20px;top:30px;width:300px;height:200px;padding:0;margin:0'),
    ce('div', 'ch'), ap('host', 'ch'),
    sa('ch', 'style', 'position:absolute;left:10px;top:5px;margin-left:6px;margin-top:7px;width:100px;height:40px;padding:4px;border:3px solid #000;box-sizing:content-box'),
    { op: 'geometryGet', targetRef: 'ch' }, { op: 'geometryGet', targetRef: 'host' },
  ]);
  add('geo-004', 'geometry', '修改内联 width/height 后同步 getBoundingClientRect 立即反映新几何', () => [
    sa('host', 'style', 'position:absolute;left:0px;top:0px;width:50px;height:20px;box-sizing:border-box'),
    { op: 'geometryGet', targetRef: 'host' },
    sa('host', 'style', 'position:absolute;left:0px;top:0px;width:120px;height:45px;box-sizing:border-box'),
    { op: 'geometryGet', targetRef: 'host' },
  ]);
  add('geo-005', 'geometry', '祖先 display:none 时子元素 getBoundingClientRect 与 offsetWidth 全为 0', () => [
    ce('div', 'hid'), sa('hid', 'style', 'display:none;position:absolute;left:10px;top:10px'), ap('host', 'hid'),
    ce('div', 'inner'), sa('inner', 'style', 'width:80px;height:40px'), ap('hid', 'inner'),
    { op: 'geometryGet', targetRef: 'inner' },
    { op: 'setAttribute', targetRef: 'hid', name: 'style', value: 'display:block;position:absolute;left:10px;top:10px;width:100px;height:50px' },
    { op: 'geometryGet', targetRef: 'inner' },
  ]);
  add('geo-006', 'geometry', '受控 relative 流内块元素含 margin/left/top 偏移的几何数值', () => [
    sa('host', 'style', 'position:relative;left:10px;top:15px;margin:8px;width:80px;height:40px;padding:0;border:0'),
    { op: 'geometryGet', targetRef: 'host' },
  ]);
  add('geo-007', 'geometry', 'document.body margin=0 下 absolute left/top 相对视口原点数值稳定', () => [
    sa('host', 'style', 'position:absolute;left:0;top:0;width:37px;height:19px;box-sizing:border-box;border:1px solid #000'),
    { op: 'geometryGet', targetRef: 'host', options: { offsets: true } },
  ]);
  add('geo-008', 'geometry', '写入宽高相同的 setAttribute 后 rect 保持不变且偏移量稳定', () => [
    sa('host', 'style', 'position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box'),
    { op: 'geometryGet', targetRef: 'host' },
    sa('host', 'style', 'position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box'),
    { op: 'geometryGet', targetRef: 'host' },
  ]);

  return cases;
}

export function assertUniqueCaseIds(cases) {
  const seen = new Set();
  for (const c of cases) {
    if (!c || !c.id || typeof c.id !== 'string') throw new Error('Case missing id');
    if (seen.has(c.id)) throw new Error(`Duplicate case id: ${c.id}`);
    seen.add(c.id);
    if (!Array.isArray(c.steps) || c.steps.length < 2) throw new Error(`Case ${c.id} has no steps`);
  }
  return true;
}
