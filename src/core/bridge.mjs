import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { askJev, NO_JEV } from './jev.mjs';
import { hasCredential } from './privacy.mjs';
import { writePrivate } from './config.mjs';

// Only the plugin worker can read Orca secrets. Its MCP child may ask it to
// classify a bounded summary. No credential is written into the entry module.
export async function installBridge(serverURL, getKey, enabled, home = process.env.HOME ?? homedir()) {
  const folder = join(home, '.orca', 'usage-governor');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const socket = process.platform === 'win32' ? null : join(folder, 'jev-' + randomUUID().slice(0, 8) + '.sock');
  const server = createServer((connection) => {
    connection.setTimeout(6000, () => connection.destroy());
    connection.on('error', () => connection.destroy());
    let data = '';
    connection.setEncoding('utf8');
    connection.on('data', async (chunk) => {
      data += chunk;
      if (data.length > 4096) return connection.destroy();
      if (!data.includes('\n')) return;
      connection.pause();
      try {
        const summary = JSON.parse(data);
        const fallback = (fallbackReason) => connection.end(JSON.stringify({ ...NO_JEV, fallbackReason }));
        if (!enabled()) return fallback('jev_disabled');
        if (typeof summary !== 'string' || summary.length > 480) return fallback('jev_invalid_summary');
        const key = await getKey();
        if (!key) return connection.end();
        if (summary.includes(key) || hasCredential(summary, {})) return fallback('jev_sensitive_summary');
        const decision = await askJev(summary, { env: { OPENROUTER_API_KEY: key }, fetch: globalThis.fetch });
        connection.end(JSON.stringify(decision));
      } catch {
        connection.end(JSON.stringify({ ...NO_JEV, fallbackReason: 'jev_bridge_unavailable' }));
      }
    });
  });
  let address = null;
  if (socket && Buffer.byteLength(socket) < 100) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socket, resolve);
      });
      chmodSync(socket, 0o600);
      address = socket;
    } catch {
      server.close();
    }
  }
  try {
    writePrivate(
      join(folder, 'mcp-entry.mjs'),
      'import { startMcp } from ' +
        JSON.stringify(serverURL.href) +
        '\n' +
        'await startMcp({ decisionSocket: ' +
        JSON.stringify(address) +
        ' })\n'
    );
  } catch (error) {
    server.close();
    throw error;
  }
  return () => server.close();
}

export function askWorker(socket, summary) {
  return new Promise((resolve) => {
    const connection = connect(socket);
    const unavailable = () => {
      connection.destroy();
      resolve({ ...NO_JEV, fallbackReason: 'jev_bridge_unavailable' });
    };
    connection.setTimeout(5000, unavailable);
    connection.on('error', unavailable);
    connection.on('connect', () => connection.write(JSON.stringify(summary) + '\n'));
    let reply = '';
    connection.on('data', (chunk) => {
      reply += chunk;
    });
    connection.on('end', () => {
      if (!reply) return resolve(null);
      try {
        resolve(JSON.parse(reply));
      } catch {
        unavailable();
      }
    });
  });
}
