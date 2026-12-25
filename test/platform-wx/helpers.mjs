// 测试夹具助手：构造最小合法 AIR1 字节（与 tools/wx-build 的
// buildMinimalAir1 同源契约：SEC_ENV_BIND + SEC_STRINGS）。
import { buildContainer, buildStringsSection } from '../../src/ir/container.mjs';
import { SEC_ENV_BIND, SEC_STRINGS } from '../../src/ir-loader/format.mjs';

export function buildMinimalAir1BytesForTest(options = {}) {
  const strings = Array.isArray(options.strings) && options.strings.length > 0
    ? options.strings.map((s) => String(s))
    : ['audit-wx-build-template'];
  const envBind = new Uint32Array(8);
  envBind[0] = 1;
  envBind[1] = 390;
  envBind[2] = 844;
  const buf = buildContainer([
    { sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: new Uint8Array(envBind.buffer) },
    buildStringsSection(strings, SEC_STRINGS),
  ]);
  return new Uint8Array(buf);
}
