import { openContainer } from '../ir/container.mjs';
import { SEC_STRINGS } from '../ir-loader/format.mjs';
import { createUtf16StringPoolReader } from './utf16-pool.mjs';

export { SEC_STRINGS };

function isContainerLike(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value.sections) && typeof value.viewU8 === 'function';
}

function assertViewOptions(options) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('openAir1StringPoolReader: options must be an object');
  }
  return options;
}

function toContainer(source, options) {
  if (isContainerLike(source)) return source;
  const openOptions = {};
  if (options && options.expectedVersion !== undefined) openOptions.expectedVersion = options.expectedVersion;
  return openContainer(source, openOptions);
}

function selectPoolSections(container, options = {}) {
  const all = container.sections;
  if (options.sectionIndex !== undefined) {
    if (!Number.isInteger(options.sectionIndex) || options.sectionIndex < 0 || options.sectionIndex >= all.length) {
      throw new RangeError(`openAir1StringPoolReader: sectionIndex ${options.sectionIndex} out of range [0, ${all.length})`);
    }
    const sec = all[options.sectionIndex];
    const expectedType = options.sectionType !== undefined ? options.sectionType : SEC_STRINGS;
    if (options.allowNonStringsSection !== true && sec.sectionType !== expectedType) {
      throw new Error(`openAir1StringPoolReader: section[${options.sectionIndex}] has sectionType ${sec.sectionType}, expected ${expectedType}`);
    }
    return [sec];
  }

  const sectionType = options.sectionType !== undefined ? options.sectionType : SEC_STRINGS;
  const matches = all.filter((s) => s.sectionType === sectionType);
  if (matches.length === 0) {
    throw new Error(`openAir1StringPoolReader: AIR1 container has no section with sectionType ${sectionType}`);
  }
  if (matches.length > 1) {
    throw new Error(`openAir1StringPoolReader: AIR1 container has ${matches.length} sections with sectionType ${sectionType}; pass options.sectionIndex to pick one`);
  }
  return matches;
}

export function listAir1StringPoolSections(source, options = {}) {
  const opts = assertViewOptions(options);
  const container = toContainer(source, opts);
  const sectionTypeFilter = opts.sectionType;
  const baseOffset = container.byteOffset !== undefined ? container.byteOffset : (container.bytes ? container.bytes.byteOffset : 0);
  return container.sections
    .filter((s) => sectionTypeFilter !== undefined ? s.sectionType === sectionTypeFilter : s.sectionType === SEC_STRINGS)
    .map((s) => ({
      index: s.index,
      sectionType: s.sectionType,
      flags: s.flags,
      elementStride: s.elementStride,
      elementCount: s.elementCount,
      byteOffset: s.byteOffset,
      byteLength: s.byteLength,
      absoluteByteOffset: baseOffset + s.byteOffset,
    }));
}

export function openAir1StringPoolReader(source, options = {}) {
  const opts = assertViewOptions(options);
  const container = toContainer(source, opts);
  const [sec] = selectPoolSections(container, opts);
  if (sec.elementStride !== 0) {
    throw new Error(`openAir1StringPoolReader: string pool section[${sec.index}] elementStride must be 0, got ${sec.elementStride}`);
  }

  const sectionView = container.viewU8(sec.index);
  const reader = createUtf16StringPoolReader(sectionView, {
    cacheSize: opts.cacheSize,
    allowSharedArrayBuffer: opts.allowSharedArrayBuffer,
    allowTrailingBytes: opts.allowTrailingBytes,
  });

  const poolCount = reader.size;
  if (poolCount !== sec.elementCount) {
    reader.dispose();
    const err = new Error(`openAir1StringPoolReader: section[${sec.index}] directory elementCount ${sec.elementCount} does not match pool header stringCount ${poolCount}`);
    err.code = 'AIR1_STRING_POOL_COUNT_MISMATCH';
    throw err;
  }

  Object.defineProperty(reader, 'sectionInfo', {
    enumerable: false,
    value: Object.freeze({
      index: sec.index,
      sectionType: sec.sectionType,
      flags: sec.flags,
      elementStride: sec.elementStride,
      elementCount: sec.elementCount,
      byteOffset: sec.byteOffset,
      byteLength: sec.byteLength,
      absoluteByteOffset: sectionView.byteOffset,
    }),
  });

  return reader;
}

export const createAir1StringPoolReader = openAir1StringPoolReader;
