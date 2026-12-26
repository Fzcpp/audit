import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

export function makeDoc() {
  return createVirtualDocument();
}

export function parseSvg(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  const svg = host.firstChild;
  if (!svg) throw new Error(`parseSvg: no element parsed from ${html}`);
  return svg;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function fakeDecoder(behavior) {
  const calls = [];
  const requests = [];
  const decodeImage = async (src, request) => {
    calls.push(src);
    requests.push(request);
    if (typeof behavior === 'function') return behavior(src, calls.length, request);
    return {
      image: `img:${src.length}`,
      width: request && request.width ? request.width : 24,
      height: request && request.height ? request.height : 24,
    };
  };
  return { decodeImage, calls, requests };
}
