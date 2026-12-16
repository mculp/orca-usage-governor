import { mockHost, mountWorker, test, assert } from 'orca/testing';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import * as main from './worker.ts';
import { SOL } from './core/catalog.mjs';
import { defaultConfig, readConfig, runtimePaths, saveConfig, writeAtomicState } from './core/config.mjs';
import { legacyConfig } from '../test/fixtures.mjs';

function fakeOrca(home) {
  const cli = join(home, 'orca');
  writeFileSync(
    cli,
    `#!${process.execPath}
const result = { environments: [], workers: [], worktrees: [], rateLimits: { codex: { session: { usedPercent: 17 } } } }
console.log(JSON.stringify({ ok: true, result }))
`,
    { mode: 0o700 }
  );
  return cli;
}

const results = {
  'workspace.list': { workspaces: [], truncated: false },
  'statusBar.update': { ok: true }
};

test('activation syncs disk, host settings and storage and writes a working MCP entry', async () => {
  const home = mkdtempSync(join(tmpdir(), 'governor-home-'));
  const before = process.env;
  let worker;
  try {
    process.env = { HOME: home, PATH: before.PATH, ORCA_CLI_COMMAND: fakeOrca(home) };
    saveConfig({ policy: { hookMode: 'enforce', jevEnabled: false } });
    const host = mockHost({ results });
    worker = await mountWorker(main, { host });
    const snapshot = (await worker.request('state.refresh')).snapshot;
    assert.equal(snapshot.hosts.local.quotas.codex.shortLeftPct, 83);
    assert.equal(host.data().settings.hookMode, 'enforce');
    await worker.request('policy.update', { hookMode: 'off' });
    assert.equal(readConfig().policy.hookMode, 'off');
    assert.equal(host.data().storage.config.policy.hookMode, 'off');
    saveConfig({ policy: { hookMode: 'shadow' } });
    await worker.request('state.refresh');
    assert.equal(host.data().settings.hookMode, 'shadow');
    const entry = join(home, '.orca', 'usage-governor', 'mcp-entry.mjs');
    assert(readFileSync(entry, 'utf8').includes('mcp/server.mjs'));
    const reply = spawnSync(process.execPath, [entry], {
      input: '{"jsonrpc":"2.0","method":"ping","id":1}\n',
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(reply.status, 0);
    assert.equal(JSON.parse(reply.stdout).id, 1);
    await delay(0);
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker?.deactivate();
    process.env = before;
    rmSync(home, { recursive: true, force: true });
  }
});

for (const source of ['disk', 'storage', 'disk and storage']) {
  test('activation migrates v0.1.0 config from ' + source + ' and persists it to both locations', async () => {
    const home = mkdtempSync(join(tmpdir(), 'governor-home-'));
    const before = process.env;
    let worker;
    try {
      process.env = { HOME: home, PATH: before.PATH, ORCA_CLI_COMMAND: fakeOrca(home) };
      const { configFile } = runtimePaths();
      if (source !== 'storage') writeAtomicState(configFile, legacyConfig);
      const storage = source === 'disk' ? {} : { config: legacyConfig };
      if (source === 'disk and storage') storage.config = { ...legacyConfig, hosts: {}, automations: {} };
      const host = mockHost({ results, storage });
      worker = await mountWorker(main, { host });
      const state = await worker.request('state.refresh');

      const disk = JSON.parse(readFileSync(configFile, 'utf8'));
      assert.deepEqual(host.data().storage.config, disk);
      assert.deepEqual(disk.hosts, legacyConfig.hosts);
      assert.deepEqual(disk.automations, legacyConfig.automations);
      assert.deepEqual(disk.policy.modelRedirects, legacyConfig.policy.modelRedirects);
      assert.deepEqual(disk.policy.allowlistedOverrides, {
        ...defaultConfig().policy.allowlistedOverrides,
        [SOL]: ['medium']
      });
      assert.equal(state.error, null);
      assert.deepEqual(worker.refusals, []);
    } finally {
      await worker?.deactivate();
      process.env = before;
      rmSync(home, { recursive: true, force: true });
    }
  });
}
