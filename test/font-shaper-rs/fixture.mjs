export function buildMinimalTtf({ unitsPerEm = 1000, includeKern = true, includeGpos = false } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 56); pushU16(b, 0);
    pushU16(b, 10); pushU16(b, 8); pushU16(b, 2); pushU16(b, 2);
    for (const end of [65, 86, 0x4e00, 0x4e2d, 0xffff]) pushU16(b, end);
    pushU16(b, 0);
    for (const start of [65, 86, 0x4e00, 0x4e2d, 0xffff]) pushU16(b, start);
    for (const delta of [-64, -84, -19965, -20010, 1]) pushI16(b, delta);
    for (let i = 0; i < 5; i += 1) pushU16(b, 0);
  });

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
  });

  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });

  const gpos = bytesOf((b) => {
    pushU16(b, 1); pushU16(b, 0); pushU16(b, 10); pushU16(b, 30); pushU16(b, 44);
    pushU16(b, 1); b.push(...ascii('dflt')); pushU16(b, 8);
    pushU16(b, 4); pushU16(b, 0); pushU16(b, 0); pushU16(b, 0xffff); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); b.push(...ascii('kern')); pushU16(b, 8);
    pushU16(b, 0); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 4);
    pushU16(b, 2); pushU16(b, 0); pushU16(b, 1); pushU16(b, 8);
    pushU16(b, 1); pushU16(b, 18); pushU16(b, 4); pushU16(b, 0); pushU16(b, 1); pushU16(b, 12);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -40);
    pushU16(b, 1); pushU16(b, 1); pushU16(b, 1);
  });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
  ];
  if (includeKern) tables.push(['kern', kern]);
  if (includeGpos) tables.push(['GPOS', gpos]);
  tables.sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0));

  const numTables = tables.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;

  const out = new Uint8Array(headerSize + tables.reduce((sum, [, data]) => sum + ((data.length + 3) & ~3), 0));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);

  let offset = headerSize;
  for (let i = 0; i < numTables; i += 1) {
    const [tag, data] = tables[i];
    const rec = 12 + i * 16;
    out.set(ascii(tag), rec);
    dv.setUint32(rec + 4, 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  }
  return out;
}
