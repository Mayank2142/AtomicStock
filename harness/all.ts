import { spawn } from 'node:child_process';

const seed = process.argv.find((arg) => arg.startsWith('--seed=')) ?? '--seed=101';
const production = process.argv.includes('--production');
const exact = process.argv.includes('--exact');
const combined = production && exact;
const commands = [
  ['allocation.js', seed],
  ['load.js', seed],
  ['load.js', seed, '--abundant'],
  ['load.js', seed, '--sell-down'],
  ...(combined ? [] : [['crash.js', seed, ...(production ? ['--production'] : [])]]),
  ...(exact ? [['load.js', seed, '--exact']] : []),
  ...(combined ? [['load.js', seed, '--exact', '--chaos']] : []),
];

for (const [script, ...arguments_] of commands) {
  await new Promise<void>((resolve, reject) => {
    const processHandle = spawn(process.execPath, [`dist/harness/${script}`, ...arguments_], { stdio: 'inherit' });
    processHandle.once('error', reject);
    processHandle.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${script} exited with status ${code}`));
    });
  });
}
