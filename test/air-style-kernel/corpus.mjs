/**
 * Documented parity corpus for the audit-style-kernel PoC.
 *
 * The corpus exercises only the subset documented in
 * `crates/audit-style-kernel/README.md`: APR1 v1 rule tables (selector AST
 * features: type/class/id/attr operators with `i` flag/pseudo lists
 * `:not/:is/:where`/`:has`/`:nth-child`/structural/state pseudos, descendant/
 * child/adjacent/general-sibling combinators, media bounds + media strings),
 * cascade priority (specificity/order/inline/!important/UA defaults/custom
 * properties + var()/shorthand expansion/inheritance), StyleRecord v2
 * 128-word rows and the implemented side tables (gradients, shadows,
 * transforms, clipShapes, filters, backdropFilters, backgroundLayers,
 * textExtras, tableStyles, images).
 */

import { doc, el, textNode } from '../air-style/helpers.mjs';

export const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

/**
 * Elements whose matched declarations hit out-of-slice `env()`; the JS
 * resolver resolves these values, so the kernel must fail closed with
 * `NODE_ERR_UNSUPPORTED` (2) + zeroed rows. The parity test checks the Rust
 * error/zeroed record for these nodes and excludes them from JS
 * record/side-table comparison.
 */
export const CORPUS_FAIL_CLOSED = Object.freeze([
  'env-calc',
  'env-fallback',
  'env-filter',
  'env-var',
]);

export const CORPUS_RULES = [
  {
    selector: '.card',
    declarations: {
      display: 'flex',
      position: 'relative',
      'box-sizing': 'border-box',
      width: '250px',
      height: '50%',
      'min-width': '20px',
      'max-width': '400px',
      'min-height': '10px',
      'max-height': 'none',
      margin: '10px 20px 30px 40px',
      padding: '1em 2% 3px 4vw',
      'border-width': '1px 2px 3px 4px',
      'border-style': 'solid',
      'border-color': '#abcdef',
      'overflow-x': 'hidden',
      'overflow-y': 'auto',
      'text-align': 'center',
      'letter-spacing': '1.5px',
      opacity: '0.75',
      'z-index': '7',
      'background-color': 'rgba(1, 2, 3, 0.25)',
      color: '#112233',
      'font-size': '18px',
      'line-height': '1.5',
      'font-weight': '600',
      'text-transform': 'uppercase',
      visibility: 'hidden',
      'pointer-events': 'none',
      'border-top-left-radius': '50%',
      'border-top-right-radius': '12px',
      'border-bottom-left-radius': '10px',
    },
  },
  { selector: '.other', declarations: { color: '#445566' } },
  { selector: 'div#main', declarations: { width: '240px' } },
  { selector: 'div.card:hover', declarations: { 'background-color': '#445566' } },
  { selector: '.list > .item', declarations: { display: 'block', 'padding-top': '2px', height: '20px' } },
  { selector: '.item + .item', declarations: { 'margin-top': '3px' } },
  { selector: '.item.first ~ .item', declarations: { color: '#ff0000' } },
  { selector: '[data-kind="row"]', declarations: { 'box-sizing': 'border-box' } },
  { selector: '[data-kind^="r"]', declarations: { 'min-width': '10px' } },
  { selector: '[data-flag]', declarations: { 'max-width': '300px' } },
  { selector: '[data-tags~="hot"]', declarations: { 'z-index': '5' } },
  { selector: '[data-word="HELLO" i]', declarations: { 'padding-right': '9px' } },
  { selector: '[data-tags$="ot"]', declarations: { 'border-right-width': '3px' } },
  { selector: '[data-lang|="en"]', declarations: { 'border-bottom-width': '5px' } },
  { selector: '.item:not(.muted)', declarations: { 'letter-spacing': '2px' } },
  { selector: '.item:nth-child(2n+1)', declarations: { 'background-color': 'rgb(1, 2, 3)' } },
  { selector: '.item:first-child', declarations: { 'margin-left': '2px' } },
  { selector: '.item:last-child', declarations: { 'margin-right': '2px' } },
  { selector: '.row:has(> .badge)', declarations: { color: '#010203' } },
  { selector: '.row:is(.active, .open)', declarations: { opacity: '0.5' } },
  { selector: '.row:where(.active)', declarations: { 'border-top-width': '6px' } },
  { selector: '.anchor:has(.child:hover)', declarations: { color: '#ff0000' } },
  { selector: '.hover-host:hover .hover-guest', declarations: { color: '#0a0b0c' } },
  { selector: '.env-calc', declarations: { 'padding-left': 'calc(10px + env(safe-area-inset-left))' } },
  { selector: '.env-fallback', declarations: { 'padding-left': 'env(unknown-var, 12px)' } },
  { selector: '.env-filter', declarations: { filter: 'blur(env(safe-area-inset-left))' } },
  {
    selector: '.env-var',
    declarations: { '--env-pad': 'env(unknown-var, 12px)', 'padding-left': 'var(--env-pad)' },
  },
  { selector: '.bad-unit', declarations: { width: '2rch' } },
  { selector: '.table-bad', declarations: { 'caption-side': 'top-outside' } },
  { selector: '.objfit-bad', declarations: { 'object-fit': 'bogus' } },
  { selector: '.objpos-bad', declarations: { 'object-position': 'bogus' } },
  { selector: '.clip-bad', declarations: { 'clip-path': 'bogus' } },
  { selector: '.only-parent > .only-child:only-child', declarations: { opacity: '0.4' } },
  { selector: '.empty-test:empty', declarations: { opacity: '0.25' } },
  {
    selector: '.text',
    declarations: {
      'font-size': '1.5em',
      'line-height': '1.5',
      'text-align': 'center',
      'white-space': 'nowrap',
      'text-transform': 'uppercase',
      visibility: 'hidden',
      'pointer-events': 'none',
      '--accent': '#abcdef',
      'font-family': '"Test Font", monospace',
    },
  },
  {
    selector: '.text .inner',
    declarations: {
      color: 'var(--accent)',
      'font-size': '0.5em',
      'line-height': '20px',
    },
  },
  {
    selector: '.unit',
    declarations: {
      width: '50%',
      height: '2rem',
      'min-width': 'calc(10px + 5px)',
      'max-width': 'none',
      left: '1em',
      top: 'calc(50% - 10px)',
      'margin-left': 'calc(10% + 2px)',
    },
  },
  {
    selector: '.shadow',
    declarations: {
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      'text-shadow': '0 1px 2px #00ff00',
      color: '#102030',
    },
  },
  {
    selector: '.transform',
    declarations: {
      transform: 'translate(10px, 20px) scale(1.5)',
      'transform-origin': '25% 75%',
    },
  },
  {
    selector: '.gradient',
    declarations: {
      'background-image': 'linear-gradient(90deg, #ff0000 0%, #00ff00 100%)',
      'background-color': '#0000ff',
      'background-size': '100px 50px',
      'background-position': '10% 20%',
      'background-repeat': 'no-repeat',
    },
  },
  {
    selector: '.gradient-rep',
    declarations: {
      'background-image': 'repeating-linear-gradient(45deg, #112233 0px, #445566 10px)',
    },
  },
  {
    selector: '.clip',
    declarations: { 'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)' },
  },
  {
    selector: '.clip-inset',
    declarations: { 'clip-path': 'inset(10px 5% 20px 0 round 8px 12px / 4px)' },
  },
  {
    selector: '.filtered',
    declarations: {
      filter: 'blur(2px) brightness(120%)',
      'backdrop-filter': 'blur(4px)',
    },
  },
  {
    selector: '.extras',
    declarations: {
      '-webkit-text-stroke': '1px #ff0000',
      'font-variant-numeric': 'tabular-nums',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-family': '"Test Font", monospace',
      'flex-basis': '20%',
      'flex-grow': '1',
      'flex-shrink': '0',
    },
  },
  { selector: '.fb-content', declarations: { 'flex-basis': 'content' } },
  { selector: '.flex-px', declarations: { flex: '1 0 120px' } },
  {
    selector: '.table-a',
    declarations: {
      display: 'table',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '4px 8px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
      width: '100%',
    },
  },
  {
    selector: '.object-a',
    declarations: {
      'object-fit': 'cover',
      'object-position': '25% 75%',
    },
  },
  { selector: '.media', declarations: { height: '40px' } },
  {
    selector: '.media',
    media: { minWidth: 1200 },
    declarations: { width: '200px' },
  },
  {
    selector: '.media',
    media: { maxWidth: 1200 },
    declarations: { width: '150px' },
  },
  {
    selector: '.media-string',
    media: '(min-width: 1200px)',
    declarations: { width: '200px' },
  },
  {
    selector: '.media-string',
    media: '(max-width: 1200px)',
    declarations: { width: '120px' },
  },
  {
    selector: '.important',
    declarations: { color: '#111111 !important', width: '100px !important' },
  },
  {
    selector: '.important.override',
    declarations: { color: '#222222', width: '200px' },
  },
  {
    selector: '.auto-margin',
    declarations: {
      width: '200px',
      'margin-left': 'auto',
      'margin-right': 'auto',
      'margin-top': '4px',
      'margin-bottom': '0',
    },
  },
  {
    selector: '.vars',
    declarations: { '--accent': '#102030', '--pad': '7px' },
  },
  {
    selector: '.vars-child',
    declarations: {
      color: 'var(--accent)',
      'padding-left': 'var(--pad)',
      'border-left-width': '2px',
      'border-left-style': 'solid',
    },
  },
  {
    selector: '.inline-node',
    declarations: { color: '#999999', 'padding-left': '20px' },
  },
  {
    selector: '.clip-circle',
    declarations: { 'clip-path': 'circle(40% at 25% 75%)' },
  },
  {
    selector: '.clip-ellipse',
    declarations: { 'clip-path': 'ellipse(50% 25% at 75% center)' },
  },
];

export function buildCorpus() {
  const card = el('div', {
    id: 'main',
    className: 'card active',
    attributes: {
      'data-kind': 'row',
      'data-flag': '',
      'data-tags': 'cold hot',
      'data-word': 'hello',
      'data-lang': 'en-US',
    },
    children: [
      el('span', { className: 'item first', children: [textNode('first')] }),
      el('span', { className: 'item muted' }),
      el('span', { className: 'item' }),
      el('div', {
        className: 'row active',
        children: [
          el('span', { className: 'badge' }),
          el('span', { className: 'item' }),
        ],
      }),
    ],
  });
  card.__pseudoStates = ['hover'];

  const list = el('div', {
    className: 'list',
    children: [
      el('span', { className: 'item first' }),
      el('span', { className: 'item' }),
      el('span', { className: 'item' }),
    ],
  });

  const text = el('div', {
    className: 'text',
    children: [el('div', { className: 'inner', children: [textNode('hello')] })],
  });

  const anchorChild = el('div', { className: 'child' });
  anchorChild.__pseudoStates = ['hover'];
  const anchor = el('div', { className: 'anchor', children: [anchorChild] });
  const hoverGuest = el('div', { className: 'hover-guest' });
  const hoverHost = el('div', { className: 'hover-host', children: [hoverGuest] });
  hoverHost.__pseudoStates = ['hover'];

  const topLevel = [
    card,
    el('div', { className: 'other card' }),
    anchor,
    hoverHost,
    el('div', { className: 'env-calc' }),
    el('div', { className: 'env-fallback' }),
    el('div', { className: 'env-filter' }),
    el('div', { className: 'env-var' }),
    el('div', { className: 'bad-unit' }),
    el('div', { className: 'table-bad' }),
    el('div', { className: 'objfit-bad' }),
    el('div', { className: 'objpos-bad' }),
    el('div', { className: 'clip-bad' }),
    list,
    text,
    el('div', { className: 'unit' }),
    el('div', { className: 'shadow' }),
    el('div', { className: 'transform' }),
    el('div', { className: 'gradient' }),
    el('div', { className: 'gradient-rep' }),
    el('div', { className: 'clip' }),
    el('div', { className: 'clip-inset' }),
    el('div', { className: 'clip-circle' }),
    el('div', { className: 'clip-ellipse' }),
    el('div', { className: 'filtered' }),
    el('div', { className: 'extras' }),
    el('div', { className: 'fb-content' }),
    el('div', { className: 'flex-px' }),
    el('table', {
      className: 'table-a',
      children: [el('tr', { children: [el('td', { className: 'cell', children: [textNode('x')] })] })],
    }),
    el('div', { className: 'object-a' }),
    el('div', { className: 'media' }),
    el('div', { className: 'media-string' }),
    el('div', { className: 'important override' }),
    el('div', { className: 'auto-margin' }),
    el('div', {
      className: 'vars',
      children: [el('div', { className: 'vars-child' })],
    }),
    el('div', {
      className: 'inline-node',
      style: { color: '#123456', padding: '3px' },
    }),
    el('h1', { className: 'heading', children: [textNode('Title')] }),
    el('code', { className: 'code' }),
    el('button', { className: 'btn' }),
    el('span', { className: 'plain-span' }),
    el('div', { className: 'ua-hidden', attributes: { hidden: '' } }),
    el('div', { className: 'empty-test' }),
    el('div', {
      className: 'only-parent',
      children: [el('div', { className: 'only-child' })],
    }),
  ];
  const root = doc(topLevel);
  return { root, viewport: VIEWPORT };
}
