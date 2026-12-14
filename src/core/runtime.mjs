import { Worker } from 'node:worker_threads';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { command } from './fleet.mjs';
import { withoutCredentials } from './privacy.mjs';

export const hasEnvironmentKey = () => Boolean(process.env.OPENROUTER_API_KEY?.trim());

// Fleet reads and SQLite use synchronous CLIs. Isolate both from the hook event loop.
export function background(operation, config) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./background.mjs', import.meta.url), {
      workerData: { operation, config },
      env: withoutCredentials(process.env),
      execArgv: []
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Background operation stopped')));
  });
}

export async function openPanel() {
  const env = withoutCredentials(process.env);
  delete env.ORCA_ENVIRONMENT;
  const call = async (args) => {
    const { stdout } = await promisify(execFile)(command(env), ['plugin', ...args, '--json'], { env, timeout: 5000 });
    return JSON.parse(stdout).result;
  };
  const { plugins } = await call(['list']);
  const current =
    plugins.find((plugin) => plugin.pluginKey === 'mculp.usage-governor') ??
    plugins.find((plugin) => plugin.pluginKey === 'local.usage-governor');
  if (!current) throw new Error('Plugin not loaded');
  await call(['open', current.pluginKey, '--panel', 'governor']);
}
