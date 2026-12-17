import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { expressReserveSlots, normalizeConfig } from '../src/core/config.mjs';
import { activeBotChatCount, activeHostCount, readGovernorState } from '../src/core/fleet.mjs';
import { evaluateLaunchHook } from '../src/core/launch-hook.mjs';
import { healthWarning, hostLimits } from '../src/core/health.mjs';
import { parseGovernorArgs } from '../src/core/governor.mjs';
import { runAgentLauncher, runLauncher } from '../src/core/launcher.mjs';
import { capacity, status } from '../src/core/status.mjs';
import {
  finishStopwatch, listStopwatch, markStopwatch, startStopwatch, stopwatchFile
} from '../src/core/stopwatch.mjs';
import { callTool, tools } from '../src/mcp/server.mjs';
import { startFeedServer } from '../src/feed/server.js';
import { fixture, peer, rates } from './fixtures.mjs';

const home = ['', 'home', 'sample'].join('/');
const bin = join(import.meta.dirname, '../bin/orca-governor.mjs');
const busy = (id, extra = {}) => ({ worktreeId: id, id, path: '/work/' + id, status: 'working', agents: [{ state: 'working', handle: 'h-' + id }], ...extra });
const bot = (n) => busy('folder:bot-' + n, { kind: 'folder', path: home + '/.orca/bots/bot-' + n });
const coding = (n) => busy('repo::/work/tree-' + n);
const launch = (deps, name, ...extra) =>
  runLauncher(['--spec', 'private instructions', '--worktree', 'new-child', '--launch', '--name', name, ...extra], deps);

test('bot home folder chats do not occupy heavy worker slots', async (t) => {
  const bots = [1, 2, 3, 4].map(bot);
  const real = [1, 2].map(coding);
  assert.equal(activeHostCount('local', [], [...bots, ...real], []), 2);
  assert.equal(activeBotChatCount('local', [...bots, ...real]), 4);
  // Each of the three bot markers is enough on its own.
  assert.equal(activeHostCount('local', [], [
    busy('x', { kind: 'folder' }), busy('folder:y'), busy('z', { path: home + '/.orca/bots/z' })
  ], []), 0);
  const { deps, config } = fixture(t);
  config.hosts.local = { maxConcurrent: 6 };
  deps.readWorktreeChats = () => [...bots, ...real];
  const snapshot = await status(deps);
  assert.equal(snapshot.hosts.local.active, 2);
  assert.equal(snapshot.hosts.local.activeBotChats, 4);
  assert.equal((await capacity(deps)).hosts.local.workerSlots.active, 2);
  assert.equal((await capacity(deps)).hosts.local.activeBotChats, 4);
});

test('six real coding workers still cap at six and active leases keep counting', async (t) => {
  const real = [1, 2, 3, 4, 5, 6].map(coding);
  assert.equal(activeHostCount('local', [], real, []), 6);
  const lease = { host: 'local', worktreeId: 'repo::/work/new', dispatchId: null, terminalHash: null };
  assert.equal(activeHostCount('local', [], [bot(1), ...real.slice(0, 2)], [lease]), 3);
  const { deps, config } = fixture(t);
  config.hosts.local = { maxConcurrent: 6, expressReserveSlots: 0 };
  deps.readWorktreeChats = () => [...[1, 2, 3, 4].map(bot), ...real];
  const { result } = await launch(deps, 'full', '--no-auto-offload');
  assert.deepEqual([result.action, result.reason], ['cap_blocked', 'local_host_concurrency_cap']);
});

test('express reserve defaults, validation and admission', async (t) => {
  assert.equal(expressReserveSlots({ local: { maxConcurrent: 6 } }, 'local'), 1);
  assert.equal(expressReserveSlots({ local: { maxConcurrent: 1 } }, 'local'), 0);
  assert.equal(expressReserveSlots({ [peer]: { maxConcurrent: 6 } }, peer), 0);
  assert.equal(expressReserveSlots({ local: { maxConcurrent: 6, expressReserveSlots: 2 } }, 'local'), 2);
  assert.equal(expressReserveSlots({}, 'local'), 0);
  assert.throws(() => normalizeConfig({ hosts: { local: { maxConcurrent: 3, expressReserveSlots: 3 } } }));
  assert.throws(() => normalizeConfig({ hosts: { local: { maxConcurrent: 3, expressReserveSlots: -1 } } }));
  assert.doesNotThrow(() => normalizeConfig({ hosts: { local: { maxConcurrent: 3, expressReserveSlots: 2 } } }));

  const { deps, config, stateFile } = fixture(t);
  config.hosts.local = { maxConcurrent: 3 };
  deps.readWorktreeChats = () => [1, 2].map(coding);
  const normal = await launch(deps, 'normal', '--no-auto-offload');
  assert.deepEqual([normal.result.action, normal.result.reason], ['cap_blocked', 'local_express_slot_reserved']);
  assert.equal(normal.result.priority, 'normal');
  const background = await launch(deps, 'background', '--no-auto-offload', '--priority', 'background');
  assert.equal(background.result.reason, 'local_express_slot_reserved');
  const express = await launch(deps, 'express', '--no-auto-offload', '--express');
  assert.deepEqual([express.result.action, express.result.priority], ['launched', 'express']);
  assert.equal(readGovernorState(stateFile)[0].priority, 'express');
  const row = JSON.parse(readFileSync(join(deps.env.ORCA_GOVERNOR_STATE_DIR, 'decisions.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(row.priority, 'express');
  // The express lease fills the last slot: the real cap now blocks everyone.
  const full = await launch(deps, 'full', '--no-auto-offload', '--priority', 'express');
  assert.deepEqual([full.result.action, full.result.reason], ['cap_blocked', 'local_host_concurrency_cap']);
  const snapshot = await status(deps);
  assert.deepEqual([snapshot.hosts.local.expressReserveSlots, snapshot.hosts.local.expressSlotsRemaining], [1, 0]);
});

test('a lone slot is never reserved away from normal work', async (t) => {
  const { deps, config } = fixture(t);
  config.hosts.local = { maxConcurrent: 2, expressReserveSlots: 1 };
  assert.equal((await launch(deps, 'first', '--no-auto-offload')).result.action, 'launched');
  assert.equal((await launch(deps, 'second', '--no-auto-offload')).result.reason, 'local_express_slot_reserved');
});

test('express stays on a healthy local host while normal browser work offloads', async (t) => {
  const { deps, config } = fixture(t);
  config.hosts.local = { maxConcurrent: 4 };
  const normal = await launch(deps, 'normal', '--needs-browser');
  assert.deepEqual([normal.result.host, normal.result.autoOffloaded], [peer, true]);
  const express = await launch(deps, 'express', '--needs-browser', '--express');
  assert.equal(express.result.host, 'local');
  assert.equal(express.result.autoOffloaded, undefined);
  const remote = await launch(deps, 'remote', '--express', '--prefer-remote');
  assert.equal(remote.result.host, peer);
  deps.readHealth = (host) => (host === 'local' ? { freeDiskGib: 5 } : { freeDiskGib: 500 });
  const unhealthy = await launch(deps, 'unhealthy', '--express');
  assert.equal(unhealthy.result.host, peer);
});

test('a paired host under its disk warning skips optional offload but keeps explicit and express placement', async (t) => {
  const { deps, config } = fixture(t);
  config.hosts[peer].maxConcurrent = 20;
  const low = (gib) => (host) => (host === peer ? { freeDiskGib: gib, swapUsedPct: 0 } : { freeDiskGib: 500, swapUsedPct: 0 });
  assert.equal(healthWarning({ freeDiskGib: 28 }, hostLimits({ hosts: {}, policy: { minFreeDiskGib: 10, warnFreeDiskGib: 35 } }, peer)), 'host_low_disk');
  deps.readHealth = low(28);
  const auto = await launch(deps, 'auto', '--needs-browser');
  assert.deepEqual([auto.result.host, auto.result.autoOffloadFallback], ['local', 'remote_disk_warning_protect_qa']);
  const prefer = await launch(deps, 'prefer', '--prefer-remote');
  assert.deepEqual([prefer.result.host, prefer.result.autoOffloadFallback], ['local', 'remote_disk_warning_protect_qa']);
  assert.equal((await launch(deps, 'pinned', '--on', peer)).result.host, peer);
  const express = await launch(deps, 'express', '--prefer-remote', '--express');
  assert.deepEqual([express.result.host, express.result.autoOffloaded], [peer, true]);
  deps.readHealth = low(34.6);
  assert.equal((await launch(deps, 'edge', '--needs-browser')).result.autoOffloadFallback, 'remote_disk_warning_protect_qa');
  deps.readHealth = low(35);
  assert.equal((await launch(deps, 'fine', '--needs-browser')).result.host, peer);
  deps.readHealth = low(9.9);
  const hard = await launch(deps, 'hard', '--prefer-remote');
  assert.deepEqual([hard.result.host, hard.result.autoOffloadFallback], ['local', 'host_low_disk']);
  assert.equal((await launch(deps, 'hard-pinned', '--on', peer, '--express')).result.reason, 'host_low_disk');
});

test('optional offload checks paired disk health populated by the quota probe', async (t) => {
  const { deps } = fixture(t);
  let probed = false;
  deps.readHealth = (host) => host === peer && !probed ? null
    : { freeDiskGib: host === peer ? 28 : 500, swapUsedPct: 0 };
  deps.readQuotas = (host) => {
    if (host === peer) probed = true;
    return rates();
  };
  const { result } = await launch(deps, 'paired-health', '--prefer-remote');
  assert.equal(probed, true);
  assert.deepEqual([result.host, result.autoOffloadFallback], ['local', 'remote_disk_warning_protect_qa']);
});

test('fast inference stays on local OpenCode until the paired host confirms availability', async (t) => {
  const { deps, config } = fixture(t);
  deps.opencodeAvailable = true;
  const local = (await launch(deps, 'local-fast', '--fast', '--prefer-remote')).result;
  assert.deepEqual([local.host, local.selected.agent, local.autoOffloadFallback],
    ['local', 'opencode', 'remote_opencode_unavailable']);
  config.hosts[peer].opencodeAvailable = true;
  const remote = await callTool('governor_select', { summary: 'Quick summary', fast: true, preferRemote: true }, deps);
  assert.deepEqual([remote.host, remote.selected.agent, remote.autoOffloaded], [peer, 'opencode', true]);
});

test('fast flags and the fast tier reach select, worker, agent and retry previews', async (t) => {
  const { deps, launches } = fixture(t);
  deps.fetch = assert.fail;
  deps.opencodeAvailable = true;
  for (const fast of [{ fast: true }, { isFast: true }, { tier: 'fast_inference' }]) {
    const selected = await callTool('governor_select', { summary: 'Brief', ...fast }, deps);
    assert.deepEqual([selected.tier, selected.selected.agent, selected.jevCalled], ['fast_inference', 'opencode', false]);
    const launched = await callTool('governor_launch', { spec: 'Private instructions', ...fast }, deps);
    assert.equal(launched.tier, 'fast_inference');
    assert.equal(launched.mode, 'dry-run');
  }
  const retry = (await runLauncher(['--task', 'task_demo', '--retry-of', 'ctx_old', '--tier', 'fast_inference'], deps)).result;
  assert.deepEqual([retry.tier, retry.selected.agent], ['fast_inference', 'opencode']);
  const agent = (await runAgentLauncher(['--worktree', 'id:demo', '--fast'], deps)).result;
  assert.deepEqual([agent.tier, agent.selected.agent], ['fast_inference', 'opencode']);
  assert.deepEqual(launches, []);
});

test('the launch hook keeps the express slot back from ordinary launches', () => {
  const event = { agent: 'claude', command: 'claude --model claude-opus-5-5', workspacePath: '/work/a' };
  const run = (local, overrides = {}) => evaluateLaunchHook({
    event: { ...event, ...overrides }, workspaceHost: 'local', policy: { hookMode: 'enforce' },
    snapshot: { hosts: { local } }
  });
  assert.equal(run({ active: 3, maxConcurrent: 3 }).reason, 'local_host_concurrency_cap');
  assert.equal(run({ active: 2, maxConcurrent: 3 }).action, 'pass');
  const reserved = { active: 2, maxConcurrent: 3, expressReserveSlots: 1, expressSlotsRemaining: 1 };
  assert.equal(run(reserved).reason, 'local_express_slot_reserved');
  assert.equal(run({ ...reserved, active: 1 }).action, 'pass');
  assert.equal(run(reserved, { env: { ORCA_GOVERNOR_PRIORITY: 'express' } }).action, 'pass');
  assert.equal(run(reserved, { env: { ORCA_GOVERNOR_ACTIVE: '1' } }).action, 'pass');
  assert.equal(run({ ...reserved, active: 3 }, { env: { ORCA_GOVERNOR_PRIORITY: 'express' } }).reason, 'local_host_concurrency_cap');
});

test('priority flags parse on every launcher and the MCP schema', async () => {
  assert.equal(parseGovernorArgs(['--express'], {}).request.priority, 'express');
  assert.equal(parseGovernorArgs(['--priority', 'background'], {}).request.priority, 'background');
  assert.equal(parseGovernorArgs([], {}).request.priority, 'normal');
  assert.throws(() => parseGovernorArgs(['--priority', 'urgent'], {}));
  assert.throws(() => parseGovernorArgs(['--express', '--priority', 'normal'], {}));
  for (const name of ['select', 'launch']) {
    const { properties } = tools.find((tool) => tool.name === 'governor_' + name).inputSchema;
    assert.deepEqual(properties.priority.enum, ['express', 'normal', 'background']);
    assert.equal(properties.express.type, 'boolean');
  }
  await assert.rejects(callTool('governor_select', { summary: 'x', priority: 'urgent' }));
});

test('--express reaches select, worker, agent and retry previews and MCP launches', async (t) => {
  const { deps, config } = fixture(t);
  config.hosts.local = { maxConcurrent: 2 };
  deps.readWorktreeChats = () => [coding(1)];
  const worker = await runLauncher(['--spec', 'x', '--worktree', 'new-child', '--no-auto-offload'], deps);
  assert.equal(worker.result.reason, 'local_express_slot_reserved');
  const flags = async (run, extra) => (await run(extra, deps)).result;
  assert.equal((await flags(runLauncher, ['--spec', 'x', '--worktree', 'new-child', '--no-auto-offload', '--express'])).priority, 'express');
  const { runAgentLauncher } = await import('../src/core/launcher.mjs');
  assert.equal((await flags(runAgentLauncher, ['--new-worktree', '--name', 'agent', '--no-auto-offload', '--express'])).priority, 'express');
  const retry = await flags(runLauncher, ['--retry-of', 'ctx_prior', '--task', 'T-1', '--no-auto-offload', '--priority', 'express']);
  assert.equal(retry.priority, 'express');
  const viaMcp = await callTool('governor_launch', { spec: 'x', worktree: 'new-child', noAutoOffload: true, express: true }, deps);
  assert.equal(viaMcp.priority, 'express');
  const select = await callTool('governor_select', { summary: 'tiny fix', priority: 'express', noAutoOffload: true }, deps);
  assert.equal(select.priority, 'express');
});

test('stopwatch lifecycle records exact elapsed time, stage totals and Auspecs test duration', (t) => {
  const { env } = fixture(t);
  let clock = Date.parse('2026-02-01T10:00:00Z');
  const context = { env, now: () => clock };
  startStopwatch({ id: 'run-1', label: 'Ship the express lane', priority: 'express', repo: 'orca-usage-governor' }, context);
  assert.throws(() => startStopwatch({ id: 'run-1', label: 'again' }, context));
  clock += 20_000;
  markStopwatch({ id: 'run-1', stage: 'building' }, context);
  clock += 40_000;
  markStopwatch({ id: 'run-1', stage: 'testing', durationMs: 31_500, source: 'auspecs' }, context);
  clock += 30_000;
  markStopwatch({ id: 'run-1', stage: 'deploying', note: 'push to main' }, context);
  clock += 25_000;
  const run = finishStopwatch({ id: 'run-1', commit: 'ABCDEF1234567', outcome: 'live' }, context);
  assert.equal(run.elapsedMs, 115_000);
  assert.equal(run.finishedAt, '2026-02-01T10:01:55.000Z');
  assert.deepEqual(run.stageDurationsMs, { building: 40_000, testing: 31_500, deploying: 25_000 });
  assert.equal(run.commit, 'abcdef1234567');
  assert.equal(run.marks[1].source, 'auspecs');
  assert.throws(() => markStopwatch({ id: 'run-1', stage: 'qa' }, context));
  assert.throws(() => markStopwatch({ id: 'missing', stage: 'qa' }, context));
  startStopwatch({ id: 'run-2', label: 'Newer', startedAt: '2026-02-01T11:00:00Z' }, context);
  const [newest, older] = listStopwatch({ env });
  assert.deepEqual([newest.id, newest.priority, newest.outcome, newest.elapsedMs], ['run-2', 'normal', null, null]);
  assert.equal(older.id, 'run-1');
  assert.equal(listStopwatch({ env, limit: 1 }).length, 1);
  assert.equal(statSync(stopwatchFile({}, env)).mode & 0o777, 0o600);
  for (const bad of [
    () => markStopwatch({ id: 'run-2', stage: 'launching' }, context),
    () => markStopwatch({ id: 'run-2', stage: 'qa', durationMs: -1 }, context),
    () => markStopwatch({ id: 'run-2', stage: 'qa', source: 'a b' }, context),
    () => finishStopwatch({ id: 'run-2', outcome: 'maybe' }, context),
    () => finishStopwatch({ id: 'run-2', commit: 'not-a-sha' }, context),
    () => startStopwatch({ id: '../x', label: 'bad' }, context),
    () => startStopwatch({ id: 'run-3', label: 'x', repo: home + '/private' }, context)
  ]) assert.throws(bad);
});

test('stopwatch rows drop secrets and home paths', (t) => {
  const { env } = fixture(t);
  const secret = ['sk', 'abcdefghijklmnopqrstuvwxyz0123'].join('-');
  const context = { env: { ...env, SERVICE_API_KEY: 'super-secret-value' }, now: () => Date.parse('2026-02-01T10:00:00Z') };
  startStopwatch({ id: 'leaky', label: `Fix login ${secret} in ${home}/private/app with super-secret-value` }, context);
  markStopwatch({ id: 'leaky', stage: 'qa', note: `token=abc123 at ${home}/.ssh/id` }, context);
  const raw = readFileSync(stopwatchFile({}, env), 'utf8');
  for (const leaked of [secret, home, 'super-secret-value', 'abc123']) assert.equal(raw.includes(leaked), false, leaked);
  assert.match(listStopwatch({ env })[0].label, /^Fix login/);
  assert.throws(() => startStopwatch({ id: 'token=abc123456789', label: 'x' }, context));
});

test('stopwatch CLI covers start, mark, finish and list and is documented', (t) => {
  const { env, cwd } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [bin, ...args, '--state-dir', join(cwd, 'sw')], {
    env: { ...process.env, ...env }, encoding: 'utf8'
  });
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /stopwatch start\|mark\|finish\|list/);
  assert.match(help, /--duration-ms N/);
  assert.match(help, /--express/);
  const json = (result) => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
  assert.equal(json(run('stopwatch', 'start', '--id', 'cli-1', '--label', 'CLI run', '--priority', 'express', '--repo', 'demo', '--json')).priority, 'express');
  const marked = json(run('stopwatch', 'mark', '--id', 'cli-1', '--stage', 'testing', '--duration-ms', '4200', '--source', 'auspecs', '--note', 'green', '--json'));
  assert.equal(marked.stageDurationsMs.testing, 4200);
  const finished = json(run('stopwatch', 'finish', '--id', 'cli-1', '--commit', 'abc1234', '--outcome', 'live', '--note', 'done', '--json'));
  assert.equal(finished.outcome, 'live');
  assert.ok(finished.elapsedMs >= 0);
  const listed = json(run('stopwatch', 'list', '--limit', '5', '--json'));
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    'commit', 'elapsedMs', 'finishedAt', 'id', 'label', 'marks', 'note', 'outcome', 'priority', 'repo', 'stageDurationsMs', 'startedAt'
  ]);
  assert.match(run('stopwatch', 'list').stdout, /cli-1\s+express\s+live/);
  assert.equal(run('stopwatch', 'mark', '--id', 'cli-1', '--stage', 'bogus').status, 1);
  assert.equal(run('stopwatch', 'bogus').status, 1);
  assert.equal(statSync(join(cwd, 'sw', 'stopwatch.jsonl')).mode & 0o777, 0o600);
});

test('the local feed serves the stopwatch while the public view stays clean', async (t) => {
  const { env } = fixture(t);
  const context = { env, now: () => Date.parse('2026-02-01T10:00:00Z') };
  startStopwatch({ id: 'feed-1', label: 'Local only', priority: 'express' }, context);
  const feed = await startFeedServer({ feed: { pollIntervalMs: 5000 } }, { port: 0, env, readHealth: () => ({ freeDiskGib: 50 }) });
  t.after(() => feed.close());
  const url = 'http://' + feed.address.address + ':' + feed.address.port;
  const snapshot = await fetch(url + '/api/snapshot').then((res) => res.json());
  assert.equal(snapshot.stopwatch[0].id, 'feed-1');
  assert.equal((await fetch(url + '/api/stopwatch').then((res) => res.json())).stopwatch[0].label, 'Local only');
  const page = await fetch(url + '/').then((res) => res.text());
  assert.match(page, /Light-Pole/);
  assert.match(await fetch(url + '/app.js').then((res) => res.text()), /renderStopwatch/);
});
