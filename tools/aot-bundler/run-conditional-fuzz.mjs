// Opt-in large-scale conditional-fragment fuzz shard runner (M118).
// Runs one contiguous seed shard and prints a single JSON summary line:
//
//   node tools/aot-bundler/run-conditional-fuzz.mjs <startSeed> <count>
//
// Example (8-way sharding on audit-tencent, 50000 total):
//   for i in 0 1 2 3 4 5 6 7; do
//     start=$((20261225 + i*6250))
//     node tools/aot-bundler/run-conditional-fuzz.mjs $start 6250 > shard$i.json &
//   done; wait

import { runFuzzRange } from './conditional-fuzz.mjs';

const startSeed = Number.parseInt(process.argv[2] || '20261225', 10);
const count = Number.parseInt(process.argv[3] || '2000', 10);
if (!Number.isInteger(startSeed) || !Number.isInteger(count) || count < 1) {
  console.error('usage: node tools/aot-bundler/run-conditional-fuzz.mjs <startSeed> <count>');
  process.exit(2);
}

const summary = runFuzzRange(startSeed, count);
console.log(JSON.stringify(summary));
process.exit(summary.failureCount === 0 ? 0 : 1);
