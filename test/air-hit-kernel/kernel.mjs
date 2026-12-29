/**
 * Loader + thin wrapper around the standalone M201 hit-test wasm artifact
 * (`crates/audit-hit-kernel/dist/audit_hit_kernel.wasm`, 0 imports, 11
 * `air_hit_*` function exports + memory/__data_end/__heap_base).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export const WASM_PATH = join(
  HERE,
  '..',
  '..',
  'crates',
  'audit-hit-kernel',
  'dist',
  'audit_hit_kernel.wasm',
);

export const EXPECTED_FUNCTION_EXPORTS = [
  'air_hit_abi_version',
  'air_hit_hit_count',
  'air_hit_hits_ptr',
  'air_hit_input_ensure',
  'air_hit_last_status',
  'air_hit_path_count',
  'air_hit_path_ptr',
  'air_hit_session_free',
  'air_hit_session_new',
  'air_hit_set_scene',
  'air_hit_test',
];

export const EXPECTED_NON_FUNCTION_EXPORTS = ['memory', '__data_end', '__heap_base'];

export async function loadKernel() {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, {});
  return { bytes, module, exports: instance.exports };
}

export function makeKernelHandle(instanceExports) {
  const ex = instanceExports;
  const memory = ex.memory;
  const readList = (countFn, ptrFn, handle) => {
    const count = ex[countFn](handle);
    const ptr = ex[ptrFn](handle);
    if (count === 0) return { count, ptr, values: [] };
    const values = Array.from(new Uint32Array(memory.buffer, ptr, count));
    return { count, ptr, values };
  };
  return {
    ex,
    memory,
    stageWords(words) {
      const ptr = ex.air_hit_input_ensure(words.length * 4);
      if (ptr === 0) throw new Error('air_hit_input_ensure returned null');
      new Uint32Array(memory.buffer, ptr, words.length).set(words);
      return ptr;
    },
    setScene(handle, words) {
      const ptr = this.stageWords(words);
      return ex.air_hit_set_scene(handle, ptr, words.length);
    },
    test(handle, x, y, flags = 0) {
      const status = ex.air_hit_test(handle, x, y, flags);
      return {
        status,
        lastStatus: ex.air_hit_last_status(handle),
        hits: this.hits(handle),
        path: this.path(handle),
      };
    },
    hits(handle) {
      return readList('air_hit_hit_count', 'air_hit_hits_ptr', handle);
    },
    path(handle) {
      return readList('air_hit_path_count', 'air_hit_path_ptr', handle);
    },
  };
}
