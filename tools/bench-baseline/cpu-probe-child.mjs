import { runCpuLoopProbe } from './probe.mjs';
import { normalizeProbeMethod } from './probe-sampling.mjs';

function parseChildArgs(argv) {
  const label = argv[2] !== undefined && argv[2] !== '' ? String(argv[2]) : 'cpu-loop-probe-v2';
  const method = normalizeProbeMethod(argv[3]);
  if (argv.length > 4) throw new Error(`cpu-probe-child 只接受位置参数 <label> <method>，收到多余参数 ${argv.slice(4).join(' ')}`);
  return { label, method };
}

try {
  const { label, method } = parseChildArgs(process.argv);
  const result = runCpuLoopProbe({ label, method });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (e) {
  process.stderr.write(`[cpu-probe-child] FATAL: ${String(e && e.message || e)}\n`);
  process.exitCode = 1;
}
