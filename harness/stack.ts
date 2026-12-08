import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { connect } from '../src/db.js';

const execute = promisify(execFile);

export function isolatedStack(label: 'crash' | 'load', overlay?: string) {
  const project = `atomicstock-${label}-${randomBytes(4).toString('hex')}`;
  const env = {
    ...process.env,
    ATOMICSTOCK_HTTP_PORT: '0',
    ATOMICSTOCK_DB_PORT: '0',
    ATOMICSTOCK_SAMPLE_POOL: label === 'load' ? '1' : '0',
  };
  async function compose(...args: string[]) {
    const files = ['-f', 'compose.yaml', ...(overlay ? ['-f', overlay] : [])];
    const result = await execute('docker', ['compose', '-p', project, ...files, ...args], {
      env, timeout: 180_000, maxBuffer: 8_388_608,
    });
    return result.stdout.trim();
  }
  return {
    project, compose,
    async start(seed: number) {
      await compose('up', '--build', '-d', '--wait', '--wait-timeout', '90');
      const seeded = await compose('exec', '-T', 'app-1', 'node', 'dist/harness/seed.js', `--seed=${seed}`);
      const base = `http://${await compose('port', 'nginx', '8080')}`;
      const pg = await compose('port', 'db', '5432');
      return {
        seeded, base,
        app: connect(`postgresql://atomicstock:atomicstock@${pg}/atomicstock`),
        payment: connect(`postgresql://atomicstock:atomicstock@${pg}/atomicstock_payment`),
      };
    },
    stop: () => compose('down', '--volumes'),
  };
}
