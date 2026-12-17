import assert from 'node:assert/strict';
import test from 'node:test';
import * as childProcess from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { normalizeConfig } from '../src/core/config.mjs';
import { createOrcaReaders, readGovernorState, writeGovernorState } from '../src/core/fleet.mjs';
import { healthReason, hostLimits, probeCodexAuth, probeHealth, readLocalHealth } from '../src/core/health.mjs';
import { runLauncher } from '../src/core/launcher.mjs';
import { status } from '../src/core/status.mjs';
import { fixture, peer, rates, success } from './fixtures.mjs';

const healthy = { freeDiskGib: 500, swapUsedPct: 0 };
const fullDisk = { freeDiskGib: 9.9, swapUsedPct: 0 };
const swapping = { ...healthy, platform: 'linux', swapUsedPct: 85.1 };
const mac = { ...healthy, platform: 'darwin', swapUsedPct: 90, swapUsedGib: 11.7, memoryFreePct: 54 };
const worker = ['--spec', 'private instructions', '--worktree', 'new-child', '--launch'];
const launch = (deps, name, ...extra) => runLauncher([...worker, '--name', name, ...extra], deps);
const only = (bad, value) => (host) => (host === bad ? value : healthy);

test('saved configs inherit new health defaults and keep explicit legacy limits', () => {
  assert.deepEqual(hostLimits(normalizeConfig(), 'local'), {
    minFreeDiskGib: 10,
    warnFreeDiskGib: 35,
    maxSwapUsedPct: 85,
    minMemoryFreePct: 15,
    maxSwapUsedGib: 16,
    maxConcurrentBrowser: 1
  });
  const saved = normalizeConfig({
    hosts: { [peer]: { maxConcurrent: 3, maxSwapUsedPct: 90, maxSwapUsedGib: null } },
    policy: { minFreeDiskGib: 35, maxSwapUsedPct: 75 }
  });
  assert.equal(hostLimits(saved, peer).minFreeDiskGib, 35);
  assert.equal(hostLimits(saved, peer).maxSwapUsedPct, 90);
  assert.equal(hostLimits(saved, peer).maxSwapUsedGib, null);
  assert.equal(hostLimits(saved, 'local').maxSwapUsedPct, 75);
  for (const patch of [
    { minFreeDiskGib: -1 },
    { warnFreeDiskGib: -1 },
    { maxSwapUsedPct: 101 },
    { minMemoryFreePct: 101 },
    { maxSwapUsedGib: '16' },
    { maxConcurrentBrowser: 1.5 }
  ]) {
    assert.throws(() => normalizeConfig({ policy: patch }), /Invalid governor configuration/);
    assert.throws(
      () => normalizeConfig({ hosts: { [peer]: { maxConcurrent: 1, ...patch } } }),
      /Invalid governor configuration/
    );
  }
});

test('floors are inclusive and unknown measurements never block', () => {
  const limits = hostLimits(normalizeConfig(), 'local');
  assert.equal(healthReason({ ...swapping, freeDiskGib: 10, swapUsedPct: 85 }, limits), null);
  assert.equal(healthReason(fullDisk, limits), 'host_low_disk');
  assert.equal(healthReason(swapping, limits), 'host_high_swap');
  assert.equal(healthReason({ freeDiskGib: null, swapUsedPct: null }, limits), null);
  assert.equal(healthReason(null, limits), null);
});

test('macOS ignores the swap ratio and checks memory pressure and absolute swap independently', () => {
  const limits = hostLimits(normalizeConfig(), 'local');
  assert.equal(healthReason(mac, limits), null);
  assert.equal(healthReason({ ...mac, swapUsedGib: 0.9 }, limits), null);
  assert.equal(healthReason({ ...mac, swapUsedGib: 16, memoryFreePct: 15 }, limits), null);
  assert.equal(healthReason({ ...mac, swapUsedGib: null, memoryFreePct: 14 }, limits), 'host_low_memory');
  assert.equal(healthReason({ ...mac, swapUsedGib: 16.1, memoryFreePct: null }, limits), 'host_high_swap');
  assert.equal(healthReason({ ...mac, swapUsedGib: null, memoryFreePct: null }, limits), null);
  assert.equal(healthReason({ ...mac, swapUsedGib: 17 }, { ...limits, maxSwapUsedGib: null }), null);
});

test('the health probe parses disk, macOS swap and memory, and Linux swap', () => {
  const disk = { statfsSync: () => ({ bavail: 40 * 1024 ** 2, bsize: 1024 }) };
  const sample = (unavailable) => ({
    execFileSync(path, args) {
      if (path === unavailable) throw new Error('Probe unavailable');
      if (path === '/usr/bin/memory_pressure') {
        assert.deepEqual(args, ['-Q']);
        return 'The system has 17179869184 bytes.\nSystem-wide memory free percentage: 54%\n';
      }
      assert.equal(path, '/usr/sbin/sysctl');
      assert.deepEqual(args, ['-n', 'vm.swapusage']);
      return 'total = 2.00G  used = 1536.00M  free = 512.00M  (encrypted)';
    }
  });
  const macHealth = { platform: 'darwin', freeDiskGib: 40, swapUsedPct: 75, swapUsedGib: 1.5, memoryFreePct: 54 };
  assert.deepEqual(probeHealth(disk, sample(), 'darwin', '/'), macHealth);
  assert.deepEqual(probeHealth(disk, sample('/usr/bin/memory_pressure'), 'darwin', '/'), {
    ...macHealth,
    memoryFreePct: null
  });
  assert.deepEqual(probeHealth(disk, sample('/usr/sbin/sysctl'), 'darwin', '/'), {
    ...macHealth,
    swapUsedPct: null,
    swapUsedGib: null
  });
  const linux = { ...disk, readFileSync: () => 'SwapTotal:  1000 kB\nSwapFree:    100 kB\n' };
  assert.deepEqual(probeHealth(linux, null, 'linux', '/'), {
    platform: 'linux',
    freeDiskGib: 40,
    swapUsedPct: 90,
    swapUsedGib: null,
    memoryFreePct: null
  });
  assert.deepEqual(probeHealth({}, {}, 'darwin', '/'), {
    platform: 'darwin',
    freeDiskGib: null,
    swapUsedPct: null,
    swapUsedGib: null,
    memoryFreePct: null
  });
  assert(readLocalHealth().freeDiskGib >= 0);
});

test('an unhealthy paired host is skipped by auto-offload with its reason', async (t) => {
  for (const [value, reason] of [
    [fullDisk, 'host_low_disk'],
    [swapping, 'host_high_swap'],
    [{ ...mac, memoryFreePct: 14 }, 'host_low_memory'],
    [{ ...mac, swapUsedGib: 17 }, 'host_high_swap']
  ]) {
    const { deps } = fixture(t);
    deps.readHealth = only(peer, value);
    const { result } = await launch(deps, 'demo', '--needs-browser');
    assert.deepEqual([result.host, result.action, result.autoOffloadFallback], ['local', 'launched', reason]);
  }
});

test('an unhealthy local machine offloads, and refuses what would stay local', async (t) => {
  const { deps, launches } = fixture(t);
  deps.readHealth = only('local', fullDisk);
  assert.equal((await launch(deps, 'away')).result.host, peer);
  const pinned = await launch(deps, 'stay', '--no-auto-offload');
  assert.deepEqual([pinned.result.action, pinned.result.reason], ['health_blocked', 'host_low_disk']);
  deps.readQuotas = (host) => (host === peer ? null : rates());
  assert.equal((await launch(deps, 'fallback')).result.action, 'health_blocked');
  assert.equal(launches.length, 1);
});

test('an explicitly pinned unhealthy host is refused and a host floor override applies', async (t) => {
  const { deps, config } = fixture(t);
  deps.readHealth = only(peer, fullDisk);
  assert.equal((await launch(deps, 'pinned', '--on', peer)).result.reason, 'host_low_disk');
  config.hosts[peer].minFreeDiskGib = 9;
  assert.equal((await launch(deps, 'allowed', '--on', peer)).result.action, 'launched');
});

test('a paired Mac with 15 GiB free disk can launch and reports a disk warning', async (t) => {
  const { deps, config } = fixture(t);
  deps.readHealth = only(peer, { ...mac, freeDiskGib: 15 });
  const { result } = await launch(deps, 'demo', '--needs-browser', '--on', peer);
  assert.deepEqual([result.host, result.action], [peer, 'launched']);
  const paired = (await status(deps)).hosts[peer];
  assert.deepEqual([paired.healthReason, paired.healthWarning], [null, 'host_low_disk']);
  config.hosts[peer].warnFreeDiskGib = 15;
  assert.equal((await status(deps)).hosts[peer].healthWarning, null);
  config.hosts[peer].minFreeDiskGib = 16;
  const blocked = (await status(deps)).hosts[peer];
  assert.deepEqual([blocked.healthReason, blocked.healthWarning], ['host_low_disk', null]);
});

test('browser leases have their own cap, independent of worker slots', async (t) => {
  const { deps, stateFile, config } = fixture(t);
  const first = await launch(deps, 'one', '--needs-browser');
  assert.equal(first.result.host, peer);
  const second = await launch(deps, 'two', '--needs-browser');
  assert.deepEqual([second.result.host, second.result.autoOffloadFallback], ['local', 'remote_browser_concurrency_cap']);
  const third = await launch(deps, 'three', '--needs-browser');
  assert.deepEqual([third.result.action, third.result.reason], ['cap_blocked', 'local_browser_concurrency_cap']);
  assert.equal(
    (await launch(deps, 'pinned', '--needs-browser', '--on', peer)).result.reason,
    'remote_browser_concurrency_cap'
  );
  assert.equal((await launch(deps, 'plain')).result.action, 'launched');
  assert.equal(readGovernorState(stateFile).filter((lease) => lease.browser).length, 2);
  config.hosts.local = { maxConcurrent: 5, maxConcurrentBrowser: 2 };
  assert.equal((await launch(deps, 'raised', '--needs-browser', '--no-auto-offload')).result.action, 'launched');
  const snapshot = await status(deps);
  assert.deepEqual([snapshot.hosts.local.activeBrowser, snapshot.hosts.local.maxConcurrentBrowser], [2, 2]);
  writeGovernorState(stateFile, []);
  assert.equal((await launch(deps, 'freed', '--needs-browser')).result.host, peer);
});

test('Codex sign-in is classified without exposing status output', () => {
  const cli = (stderr, code = 0) => ({ spawnSync: () => ({ status: code, stdout: '', stderr }) });
  const none = cli('', 1);
  assert.equal(probeCodexAuth(none, { systemDefault: { authKind: 'oauth' } }, {}), 'chatgpt');
  assert.equal(probeCodexAuth(none, { systemDefault: { authKind: 'api-key' } }, {}), 'apikey');
  assert.equal(probeCodexAuth(none, { activeAccountId: 'demo' }, {}), 'chatgpt');
  assert.equal(probeCodexAuth(cli('Logged in using ChatGPT'), {}, {}), 'chatgpt');
  assert.equal(probeCodexAuth(cli('Logged in using an API key - masked'), {}, {}), 'apikey');
  assert.equal(probeCodexAuth(cli('API key configured'), {}, {}), 'apikey');
  assert.equal(probeCodexAuth(cli('auth_mode: apikey'), {}, {}), 'apikey');
  assert.equal(probeCodexAuth(cli('Not logged in', 1), {}, {}), null);
});

test('the paired probe reports health and meters only API-key Codex hosts', async (t) => {
  const { cwd } = fixture(t);
  const orca = join(cwd, 'orca');
  const codex = join(cwd, 'codex');
  const script = (file, body) => {
    writeFileSync(file, `#!${process.execPath}\n${body}`);
    chmodSync(file, 0o700);
  };
  const account = { ok: true, result: { rateLimits: { codex: rates().codex } } };
  script(orca, `console.log(${JSON.stringify(JSON.stringify(account))})`);
  const probe = async (statusLine, extra = {}) => {
    script(codex, `console.error(${JSON.stringify(statusLine)})`);
    let output;
    const readers = createOrcaReaders({
      probePollMs: 1,
      exec: (_, args) => {
        if (args[0] === 'project')
          return success({ setups: [{ id: 'demo', path: '/path/to/repo', hostId: 'local', setupState: 'ready' }] });
        if (args[1] === 'create') {
          const command = args[args.indexOf('--command') + 1];
          const path = [cwd, dirname(process.execPath), process.env.PATH].join(delimiter);
          const env = { PATH: path, HOME: cwd, ORCA_CLI_COMMAND: orca, ...extra };
          output = childProcess.execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env });
          return success({ handle: 'probe' });
        }
        if (args[1] === 'read') return success({ terminal: { tail: output.trim().split('\n') } });
        return success({ closed: true });
      }
    });
    const quotas = await readers.readQuotas(peer);
    const health = readers.readHealth(peer);
    assert(health.freeDiskGib >= 0);
    assert.equal(health.platform, process.platform);
    assert.equal(quotas.health, undefined);
    return quotas.codex.metered;
  };
  assert.equal(await probe('Logged in using ChatGPT'), false);
  assert.equal(await probe('Logged in using ChatGPT', { OPENAI_API_KEY: 'synthetic' }), false);
  assert.equal(await probe('Logged in using ChatGPT', { CODEX_API_KEY: 'synthetic' }), true);
  assert.equal(await probe('Logged in using an API key - masked'), true);
  assert.equal(await probe('Unrecognized', { OPENAI_API_KEY: 'synthetic' }), true);
});
