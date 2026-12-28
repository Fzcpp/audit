// Test-only default layout wasm registration for suites that construct the
// rust-layout engine via assembly/bootstrap without passing layoutWasmBytes.
import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';

setDefaultLayoutWasmSource(new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
));
