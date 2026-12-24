import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  acquireComputeLease,
  classifyComputeWorkload,
  computeOwner,
  detectLocalBlender,
  detectLocalComputeProcesses,
  evaluateHostCompute,
  parseProcessTable,
  pruneComputeLeases,
  readComputeLeases,
  releaseComputeLease,
  renewComputeLease,
  selectComputeHost
} from '../src/core/compute.mjs';
import { acquireCompute, computePlace, computeStatus, runCompute } from '../src/core/compute-cli.mjs';
import { computeHostSettings, defaultConfig, normalizeConfig, readConfig } from '../src/core/config.mjs';
import { createOrcaReaders, governWorkers, readGovernorState, writeGovernorState } from '../src/core/governor.mjs';
import { evaluateLaunchHook } from '../src/core/launch-hook.mjs';
import { runLauncher } from '../src/core/launcher.mjs';
import { status } from '../src/core/status.mjs';
import { callTool } from '../src/mcp/server.mjs';
import { sanitizePublicEvent, sanitizePublicSnapshot } from '../src/feed/public-filter.js';
import { RemoteFeedPublisher, withoutCompute } from '../src/feed/remote-publisher.js';
import { fixture, idleCompute, rates, session, success } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../bin/orca-governor.mjs', import.meta.url));
const paired = 'paired-compute';
const leaseId = (n) => 'clease_00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const header = '  PID  PPID    RSS     ELAPSED COMM             ARGS\n';
const row = (pid, parent, args) => [
  String(pid).padStart(5), String(parent).padStart(5), '  20480', '      01:23', args.split(' ')[0].slice(0, 16).padEnd(16), args
].join(' ');
const table = (...rows) => header + rows.map((entry) => row(...entry)).join('\n') + '\n';
const blenderApp = '/Applications/Blender.app/Contents/MacOS/Blender';

const healthy = (patch = {}) => ({
  platform: 'darwin', freeDiskGib: 200, swapUsedPct: 10, swapUsedGib: 0.5, memoryFreePct: 70, totalMemoryGib: 16, ...patch
});
const state = (patch = {}) => ({ available: true, health: healthy(), compute: idleCompute(), activeBrowser: 0, ...patch });
const busy = (patch = {}) => idleCompute({ activeBlenderProcesses: 1, activeHeavyJobs: 1, ...patch });
const config = (patch = {}) => normalizeConfig({
  hosts: { local: { maxConcurrent: 5, ...patch.local }, ...(patch.solo ? {} : { [paired]: { maxConcurrent: 3, ...patch.paired } }) },
  policy: { ...patch.policy }
});
const lease = (patch = {}) => ({
  leaseId: leaseId(1), host: 'local', workload: 'blender', owner: 'bot-a', pid: null,
  createdAt: 1000, expiresAt: 100_000, heartbeatAt: 1000, ...patch
});
const place = (patch = {}) => selectComputeHost({
  workload: 'blender', config: config(), fleetState: { local: state(), [paired]: state() }, leases: [], ...patch
});
const outcome = ({ allowed, host, action, reason }) => [allowed, host, action, reason];
const laptopFull = [false, null, 'compute_cap_blocked', 'laptop_heavy_compute_cap_reached'];

test('compute config has safe defaults per role and rejects invalid fields', () => {
  assert.deepEqual(normalizeConfig({}).policy.compute, {
    enabled: true, autoOffloadHeavy: true, defaultLeaseTtlMs: 1_800_000, enforceLaptopCapOnExpress: true, detectLiveProcesses: true
  });
  assert.equal(normalizeConfig({ policy: { compute: { autoOffloadHeavy: false } } }).policy.compute.enabled, true);
  const local = computeHostSettings('local');
  assert.deepEqual([local.role, local.maxConcurrentBlender, local.maxConcurrentHeavyCompute, local.maxConcurrentHeavyEval], ['interactive', 1, 1, 1]);
  assert.deepEqual([local.minFreeMemoryPctForHeavy, local.maxSwapUsedPctForHeavy, local.maxSwapUsedGibForHeavy, local.minFreeDiskGibForHeavy], [15, 85, 12, 15]);
  assert.deepEqual(local.preferOffloadWorkloads, ['blender', 'heavy_render', 'heavy_bake', 'heavy_eval']);
  assert.equal(local.exclusiveHeavyWithBrowser, false);
  const remote = computeHostSettings(paired, {}, { totalMemoryGib: 16 });
  assert.deepEqual([remote.role, remote.exclusiveHeavyWithBrowser], ['compute', true]);
  assert.deepEqual([remote.minFreeMemoryPctForHeavy, remote.maxSwapUsedPctForHeavy, remote.maxSwapUsedGibForHeavy, remote.minFreeDiskGibForHeavy], [20, 82, 3.5, 20]);
  assert.equal(computeHostSettings(paired, {}, { totalMemoryGib: 64 }).maxSwapUsedGibForHeavy, 12);
  assert.equal(computeHostSettings(paired, { maxSwapUsedGibForHeavy: 5 }, { totalMemoryGib: 16 }).maxSwapUsedGibForHeavy, 5);
  for (const host of [
    { role: 'laptop' }, { maxConcurrentBlender: -1 }, { maxConcurrentHeavyCompute: 1.5 }, { maxConcurrentHeavyEval: '1' },
    { capabilities: 'blender' }, { capabilities: ['a b'] }, { blenderPath: '' }, { blenderPath: '-x' },
    { preferOffloadWorkloads: ['mining'] }, { exclusiveHeavyWithBrowser: 1 }, { minFreeMemoryPctForHeavy: 101 },
    { maxSwapUsedPctForHeavy: -1 }, { maxSwapUsedGibForHeavy: null }, { minFreeDiskGibForHeavy: NaN }
  ]) assert.throws(() => config({ local: host }), JSON.stringify(host));
  for (const compute of [{ enabled: 'yes' }, { defaultLeaseTtlMs: 0 }, { defaultLeaseTtlMs: 1.5 }, { unknown: true }, null]) {
    assert.throws(() => normalizeConfig({ policy: { compute } }));
  }
});

test('readConfig accepts compute fields from disk and keeps older configs working', (t) => {
  const { env } = fixture(t);
  mkdirSync(join(env.HOME, 'cfg'));
  const write = (value) => writeFileSync(env.ORCA_GOVERNOR_CONFIG, JSON.stringify(value));
  const host = { maxConcurrent: 2, role: 'compute', capabilities: ['blender', 'metal'], blenderPath: '/opt/example/blender' };
  write({ hosts: { [paired]: host }, policy: { compute: { defaultLeaseTtlMs: 60_000 } } });
  const read = readConfig(env);
  assert.deepEqual(read.hosts[paired], host);
  assert.equal(read.policy.compute.defaultLeaseTtlMs, 60_000);
  write({ hosts: { local: { maxConcurrent: 2 } }, policy: {} });
  assert.deepEqual(readConfig(env).policy.compute, defaultConfig().policy.compute);
});

test('classification honours explicit workloads and infers heavy work conservatively', () => {
  const kind = (input) => {
    const { workload, isHeavyCompute, isBlenderWorkload } = classifyComputeWorkload(input);
    return [workload, isHeavyCompute, isBlenderWorkload];
  };
  for (const [input, expected] of [
    [{ workload: 'normal', summary: 'Render in Blender' }, ['normal', false, false]],
    [{ workload: 'heavy_render' }, ['heavy_render', true, false]],
    [{ workload: 'heavy_render', needsBlender: true }, ['heavy_render', true, true]],
    [{ workload: 'heavy_bake' }, ['heavy_bake', true, true]],
    [{ workload: 'heavy_eval' }, ['heavy_eval', true, false]],
    [{ workload: 'heavy_browser' }, ['heavy_browser', false, false]],
    [{ needsBlender: true }, ['blender', true, true]],
    [{ summary: 'Cycles lightmap pass with bpy' }, ['blender', true, true]],
    [{ summary: 'Bake the ambient occlusion maps' }, ['heavy_bake', true, true]],
    [{ summary: 'Encode the turntable at 1080p' }, ['heavy_render', true, false]],
    [{ summary: 'Run render.mjs for the intro' }, ['heavy_render', true, false]],
    [{ summary: 'Run the eval harness' }, ['heavy_eval', true, false]],
    [{ summary: 'Check the page', needsBrowser: true }, ['heavy_browser', false, false]],
    [{ summary: 'Fix the parser and its unit tests' }, ['normal', false, false]],
    [{ summary: 'Rerender the React list when props change' }, ['normal', false, false]],
    [{ needs3d: true, summary: 'Place props' }, ['normal', false, false]],
    [{}, ['normal', false, false]]
  ]) assert.deepEqual(kind(input), expected, JSON.stringify(input));
  assert.throws(() => classifyComputeWorkload({ workload: 'mining' }));
});

test('QA and browser passes are not mistaken for headless render jobs by their summary', () => {
  const kind = (input) => classifyComputeWorkload(input).workload;
  const verify = 'Read-only QA verifying Blender Cycles PBR output';
  for (const qa of [{ origin: 'qa' }, { origin: ' QA ' }, { taskKind: 'Qa' }]) {
    assert.equal(kind({ ...qa, needsBrowser: true, summary: verify }), 'heavy_browser');
    for (const summary of ['Verify Blender bake artifacts', 'Check the turntable at 1080p', 'Review the eval harness report']) {
      const result = classifyComputeWorkload({ ...qa, summary });
      assert.deepEqual([result.workload, result.isHeavyCompute, result.isBlenderWorkload], ['normal', false, false]);
      assert.equal(result.ignoredKeywordWorkloadReason, 'qa_origin_keyword_ignored');
    }
  }
  assert.equal(classifyComputeWorkload({ origin: 'qa', summary: 'Check the page' }).ignoredKeywordWorkloadReason, undefined);
  for (const summary of ['Inspect Blender turntable in browser', 'Compare the baked maps', 'Play the 1080p clip']) {
    assert.equal(kind({ needsBrowser: true, summary }), 'heavy_browser');
  }
  assert.equal(kind({ needsBrowser: true, summary: 'Run the eval harness' }), 'heavy_eval');
  assert.equal(kind({ summary: 'Bake Cycles PBR textures in Blender' }), 'blender');
  for (const explicit of [{ workload: 'blender' }, { needsBlender: true }]) {
    assert.equal(kind({ ...explicit, origin: 'qa', needsBrowser: true, summary: 'Check it in the browser' }), 'blender');
  }
});

test('a QA browser pass runs on this host while the paired compute host renders', async (t) => {
  const { decide } = governed(t, {
    compute: { [paired]: busy() }, paired: { autoOffload: true }, policy: { autoOffloadEnabled: true }
  });
  const request = {
    origin: 'qa', task: { summary: 'Read-only QA verifying Blender Cycles PBR output', needsBrowser: true }
  };
  const decision = await decide(request);
  assert.deepEqual([decision.launchAllowed, decision.host, decision.compute, decision.autoOffloadFallback],
    [true, 'local', undefined, 'remote_heavy_compute_active']);
  assert.equal(decision.ignoredKeywordWorkloadReason, 'qa_origin_keyword_ignored');
  const pinned = await decide({ ...request, on: paired });
  assert.deepEqual([pinned.launchAllowed, pinned.action, pinned.reason],
    [false, 'cap_blocked', 'remote_heavy_compute_active']);
});

test('three Blender workers under one shell count as three, not one', () => {
  const rows = [
    [100, 1, '/bin/zsh -c ' + blenderApp + ' -b a.blend & ' + blenderApp + ' -b b.blend & wait'],
    [101, 100, blenderApp + ' -b a.blend -P render.py'],
    [102, 100, blenderApp + ' -b b.blend'],
    [103, 100, blenderApp + ' -b c.blend -- -v'],
    [104, 1, 'caffeinate -i ' + blenderApp + ' -b a.blend'],
    [105, 1, blenderApp + ' --version'],
    [106, 1, 'node scripts/blender'],
    [107, 1, 'grep blender notes.txt']
  ];
  const counts = parseProcessTable(table(...rows));
  assert.equal(counts.activeBlenderProcesses, 3);
  assert.equal(counts.activeHeavyJobs, 3);
  assert.equal(counts.activeHeavyRenderProcesses, 0);
  // The same rows without a header or fixed columns, and with a Linux path.
  assert.equal(parseProcessTable(' 7 1 900 01:00 blender /usr/bin/blender -b x.blend\n').activeBlenderProcesses, 1);
  assert.equal(parseProcessTable(table([9, 1, '/Applications/Blender 5.2.app/Contents/MacOS/Blender -b'])).activeBlenderProcesses, 1);
});

test('process trees deduplicate render children and count standalone encodes, evals and headless browsers', () => {
  const pipe = 'ffmpeg -f rawvideo -i - -c:v libx264 out.mp4';
  assert.deepEqual(parseProcessTable(table(
    [200, 1, 'node framework/render.mjs --clip intro'],
    [201, 200, '/bin/sh -c ' + pipe],
    [202, 201, pipe],
    [203, 1, '/opt/example/bin/ffmpeg -i in.mov out.webm'],
    [204, 1, 'ffmpeg -i in.mov -c copy out.mp4'],
    [205, 1, 'ffmpeg -version'],
    [206, 1, 'vim framework/render.mjs']
  )), {
    activeBlenderProcesses: 0, activeHeavyRenderProcesses: 3, activeHeavyEvalProcesses: 0,
    activeHeavyBrowserProcesses: 0, activeHeavyJobs: 2
  });
  const evals = parseProcessTable(table(
    [300, 1, 'ruby script/eval_bench.rb --all'],
    [301, 300, 'ruby script/eval_bench.rb --worker 1'],
    [302, 1, 'python3 -u tools/mutation_proof.py'],
    [303, 1, 'ruby script/evaluate_form.rb']
  ));
  assert.deepEqual([evals.activeHeavyEvalProcesses, evals.activeHeavyJobs], [3, 2]);
  const browsers = parseProcessTable(table(
    [400, 1, '/opt/example/headless_shell --remote-debugging-pipe'],
    [401, 400, '/opt/example/headless_shell --type=renderer --headless'],
    [402, 1, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new'],
    [403, 1, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --restore-last-session'],
    [404, 1, 'node run.mjs --headless']
  ));
  assert.deepEqual([browsers.activeHeavyBrowserProcesses, browsers.activeHeavyJobs], [2, 0]);
  // A script that drives Blender is the same job as its Blender process.
  const driven = [[500, 1, 'node framework/render.mjs'], [501, 500, blenderApp + ' -b'], [502, 500, pipe]];
  assert.equal(parseProcessTable(table(...driven)).activeHeavyJobs, 1);
  // A nested job ignores the wrapper above it but still sees its siblings.
  const nested = [[600, 1, 'node framework/render.mjs'], [601, 600, 'node nested.mjs']];
  assert.equal(parseProcessTable(table(...nested), { ignorePid: 601 }).activeHeavyJobs, 0);
  assert.equal(parseProcessTable(table(...nested, [602, 600, blenderApp + ' -b']), { ignorePid: 601 }).activeHeavyJobs, 1);
});

test('local detection reads ps without a shell, fails to empty counts, and finds Blender off PATH', (t) => {
  let call;
  const counts = detectLocalComputeProcesses({ exec: (...args) => { call = args; return table([1, 0, blenderApp + ' -b']); } });
  assert.deepEqual([counts.available, counts.activeBlenderProcesses], [true, 1]);
  assert.deepEqual(call.slice(0, 2), ['ps', ['-axo', 'pid,ppid,rss,etime,comm,args']]);
  assert(call[2].timeout <= 5000 && !call[2].shell);
  const failed = detectLocalComputeProcesses({ exec: () => { throw new Error('denied'); } });
  assert.deepEqual([failed.available, failed.activeHeavyJobs], [false, 0]);

  const { cwd } = fixture(t);
  const app = join(cwd, 'Blender.app/Contents');
  mkdirSync(join(app, 'MacOS'), { recursive: true });
  const path = join(app, 'MacOS/Blender');
  writeFileSync(path, '#!/bin/sh\necho "Blender 9.9.9"\n', { mode: 0o755 });
  assert.deepEqual(detectLocalBlender({ blenderPath: path, env: { PATH: '' } }), { available: true, path, version: '9.9.9' });
  writeFileSync(join(app, 'Info.plist'), '<key>CFBundleShortVersionString</key>\n<string>5.2.1</string>');
  assert.equal(detectLocalBlender({ blenderPath: path, env: { PATH: '/nowhere' } }).version, '5.2.1');
});

test('leases persist atomically with private permissions and prune by TTL and dead pid', async (t) => {
  const { computeLeaseFile: file } = fixture(t);
  const options = { file, workload: 'blender', owner: 'bot-a', now: () => 5000, ttlMs: 1000 };
  const free = () => ({ allowed: true, host: 'local' });
  const first = await acquireComputeLease({ ...options, place: free, pid: process.pid });
  assert.equal(first.acquired, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert(!existsSync(file + '.lock'));
  assert.deepEqual(Object.keys(first.lease).sort(), ['createdAt', 'expiresAt', 'heartbeatAt', 'host', 'leaseId', 'owner', 'pid', 'workload']);
  assert.equal(await renewComputeLease({ file, leaseId: first.lease.leaseId, ttlMs: 5000, now: () => 5500 }), true);
  const [renewed] = readComputeLeases(file, { now: () => 6500 });
  assert.deepEqual([renewed.heartbeatAt, renewed.expiresAt], [5500, 10_500]);
  assert.deepEqual(readComputeLeases(file, { now: () => 10_500 }), []);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.deepEqual(pruneComputeLeases([lease({ pid: dead }), lease({ pid: process.pid }), lease()], 2000).map(({ pid }) => pid), [process.pid, null]);
  assert.equal(await releaseComputeLease({ file, leaseId: first.lease.leaseId, now: () => 6000 }), true);
  assert.equal(await releaseComputeLease({ file, leaseId: first.lease.leaseId, now: () => 6000 }), false);
  // Paths, commands and addresses in an owner label never reach the ledger.
  const secret = await acquireComputeLease({ ...options, owner: '/path/to/private --token value', place: free });
  assert.match(secret.lease.owner, /^owner-[a-f\d]{12}$/);
  assert(!readFileSync(file, 'utf8').includes('private'));
  writeFileSync(file, '{"version":1,"leases":[{}]}');
  assert.throws(() => readComputeLeases(file));
});

test('a dead lock holder is recovered and a live one is respected', async (t) => {
  const { computeLeaseFile: file, dir } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const options = { file, workload: 'blender', place: () => ({ allowed: true, host: 'local' }), lockWaitMs: 60 };
  writeFileSync(file + '.lock', `${process.pid} live\n`);
  await assert.rejects(acquireComputeLease(options), { code: 'EEXIST' });
  writeFileSync(file + '.lock', `${spawnSync(process.execPath, ['-e', '']).pid} dead\n`);
  assert.equal((await acquireComputeLease(options)).acquired, true);
  assert(!existsSync(file + '.lock'));
});

test('two bots cannot take the same laptop slot', async (t) => {
  const { env, deps, computeLeaseFile } = fixture(t);
  const own = { ...deps, env, config: config({ solo: true }), readHealth: () => healthy(), now: Date.now };
  const results = await Promise.all(['bot-a', 'bot-b', 'bot-c'].map((owner) =>
    acquireCompute({ workload: 'blender', host: 'local', owner }, own)));
  assert.equal(results.filter(({ acquired }) => acquired).length, 1);
  for (const { placement } of results.filter(({ acquired }) => !acquired)) assert.deepEqual(outcome(placement), laptopFull);
  assert.equal(readComputeLeases(computeLeaseFile).length, 1);
});

test('effective load is the larger of live processes and leases', () => {
  const evaluate = (compute, leases) => evaluateHostCompute('local', {}, state({ compute }), leases, config().policy);
  const seen = ({ effectiveBlender, effectiveHeavy, effectiveHeavyEval }) => [effectiveBlender, effectiveHeavy, effectiveHeavyEval];
  assert.deepEqual(seen(evaluate(idleCompute(), [lease()])), [1, 1, 0]);
  assert.deepEqual(seen(evaluate(busy(), [])), [1, 1, 0]);
  assert.deepEqual(seen(evaluate(busy(), [lease()])), [1, 1, 0]);
  assert.deepEqual(seen(evaluate(busy({ activeBlenderProcesses: 3, activeHeavyJobs: 3 }), [lease()])), [3, 3, 0]);
  assert.deepEqual(seen(evaluate(idleCompute(), [lease({ workload: 'heavy_eval' }), lease({ leaseId: leaseId(2), host: paired })])), [0, 1, 1]);
  // A reservation and the job running under it are one job.
  assert.deepEqual(seen(evaluate(idleCompute(), [lease(), lease({ leaseId: leaseId(2), parentLeaseId: leaseId(1) })])), [1, 1, 0]);
});

test('heavy work prefers the paired compute host even when the laptop is idle', () => {
  for (const workload of ['blender', 'heavy_render', 'heavy_bake', 'heavy_eval']) {
    assert.deepEqual(outcome(place({ workload })), [true, paired, 'compute_placed', 'paired_compute_preferred'], workload);
    const mapped = (repoMapped) => place({ workload, repo: 'example-repo', fleetState: { local: state(), [paired]: state({ repoMapped }) } });
    assert.equal(mapped(true).host, paired);
    assert.deepEqual(outcome(mapped(false)), [true, 'local', 'compute_placed', 'local_fallback']);
  }
  assert.equal(place({ config: config({ policy: { compute: { autoOffloadHeavy: false } } }) }).host, 'local');
  assert.equal(place({ config: config({ paired: { autoOffload: false } }) }).host, 'local');
  assert.equal(place({ config: config({ paired: { role: 'interactive' } }) }).host, 'local');
  assert.equal(place({ config: config({ local: { preferOffloadWorkloads: [] } }) }).host, 'local');
  const tagged = config({ paired: { capabilities: ['blender-metal'] } });
  const noBinary = { local: state(), [paired]: state({ compute: idleCompute({ blender: { available: false } }) }) };
  assert.equal(place({ config: tagged, fleetState: noBinary }).host, paired);
  assert.equal(place({ fleetState: noBinary }).host, 'local');
  assert.equal(place({ fleetState: noBinary, workload: 'heavy_eval' }).host, paired);
});

test('the laptop cap defers instead of overloading, including express and explicit placement', () => {
  const loads = [
    { fleetState: { local: state({ compute: busy() }) }, leases: [] },
    { fleetState: { local: state() }, leases: [lease()] }
  ];
  for (const load of loads) {
    for (const priority of ['express', 'normal', 'background']) {
      const result = place({ ...load, priority });
      assert.deepEqual(outcome(result), laptopFull);
      assert.equal(result.retryAfterSec, 30);
      assert.deepEqual(outcome(place({ ...load, priority, requestedHost: 'local' })), laptopFull);
    }
    // Every heavy class shares the one laptop slot.
    for (const workload of ['heavy_render', 'heavy_bake', 'heavy_eval']) assert.deepEqual(outcome(place({ ...load, workload })), laptopFull);
    const unmapped = { ...load.fleetState, [paired]: state({ repoMapped: false }) };
    assert.deepEqual(outcome(place({ ...load, fleetState: unmapped, repo: 'example-repo' })), laptopFull);
  }
  const optedOut = config({ policy: { compute: { enforceLaptopCapOnExpress: false } } });
  assert.equal(place({ ...loads[1], config: optedOut, priority: 'express' }).host, 'local');
  assert.equal(place({ ...loads[1], config: optedOut }).allowed, false);
  assert.equal(place({ requestedHost: 'unknown-host' }).allowed, false);
});

test('paired OOM guardrails skip the host, fall back once, then defer', () => {
  const unsafe = {
    heavy_high_swap_gib: { health: healthy({ swapUsedGib: 3.8 }) },
    heavy_high_swap_pct: { health: healthy({ swapUsedPct: 83 }) },
    heavy_low_memory: { health: healthy({ memoryFreePct: 19 }) },
    heavy_low_disk: { health: healthy({ freeDiskGib: 19 }) },
    heavy_health_unknown: { health: null },
    compute_telemetry_unavailable: { compute: null },
    host_unavailable: { available: false },
    blender_unavailable: { compute: idleCompute({ blender: { available: false } }) }
  };
  for (const [reason, patch] of Object.entries(unsafe)) {
    const remote = state(patch);
    const fallback = place({ fleetState: { local: state(), [paired]: remote } });
    assert.deepEqual(outcome(fallback), [true, 'local', 'compute_placed', 'local_fallback'], reason);
    assert.equal(fallback.hostEvaluations.find(({ host }) => host === paired).reason, reason);
    assert.deepEqual(outcome(place({ fleetState: { local: state({ compute: busy() }), [paired]: remote } })), laptopFull, reason);
  }
  const pinned = (patch) => place({ requestedHost: paired, fleetState: { [paired]: state(patch) } }).reason;
  assert.equal(pinned(unsafe.heavy_high_swap_gib), 'compute_oom_guardrail_blocked');
  assert.equal(pinned({ compute: busy() }), 'compute_hosts_busy');
  assert.equal(pinned(unsafe.compute_telemetry_unavailable), 'compute_host_unavailable');
  // The laptop has its own guardrails.
  const local = state({ health: healthy({ swapUsedGib: 13 }) });
  assert.equal(place({ config: config({ solo: true }), fleetState: { local } }).reason, 'compute_oom_guardrail_blocked');
});

test('heavy GPU work and browser work exclude each other on a compute host', async (t) => {
  const pages = idleCompute({ activeHeavyBrowserProcesses: 1 });
  for (const patch of [{ activeBrowser: 1 }, { compute: pages }]) {
    for (const workload of ['blender', 'heavy_render', 'heavy_bake']) {
      const result = place({ workload, fleetState: { local: state(), [paired]: state(patch) } });
      assert.equal(result.host, 'local');
      assert.equal(result.hostEvaluations[0].reason, 'heavy_browser_exclusive');
    }
    const shared = config({ paired: { exclusiveHeavyWithBrowser: false } });
    assert.equal(place({ config: shared, fleetState: { local: state(), [paired]: state(patch) } }).host, paired);
    // The laptop allows both unless asked not to.
    assert.equal(place({ requestedHost: 'local', fleetState: { local: state(patch) } }).allowed, true);
  }
  // A browser launch looks at heavy load in turn.
  const { deps } = fixture(t);
  const launch = async (compute, exclusive = true) => (await governWorkers(
    { worktree: 'new-child', name: 'page-check', repo: 'id:demo', task: { summary: 'Check the page', needsBrowser: true } },
    { ...deps, config: config({ paired: { autoOffload: true, exclusiveHeavyWithBrowser: exclusive }, policy: { autoOffloadEnabled: true } }),
      readHealth: () => healthy(), readCompute: (host) => (host === 'local' ? idleCompute() : compute) }
  )).decision;
  assert.equal((await launch(idleCompute())).host, paired);
  const blocked = await launch(busy());
  assert.deepEqual([blocked.host, blocked.autoOffloadFallback], ['local', 'remote_heavy_compute_active']);
  assert.equal((await launch(busy(), false)).host, paired);
  const pinned = await governWorkers(
    { on: paired, worktree: 'new-child', name: 'page-check', repo: 'id:demo', task: { summary: 'Check', needsBrowser: true } },
    { ...deps, config: config(), readHealth: () => healthy(), readCompute: () => busy() }
  );
  assert.deepEqual([pinned.decision.action, pinned.decision.reason], ['cap_blocked', 'remote_heavy_compute_active']);
});

const task = { summary: 'Render the hero asset in Blender' };
function governed(t, { compute = {}, health = {}, ...patch } = {}) {
  const base = fixture(t);
  const deps = {
    ...base.deps,
    config: config(patch),
    readHealth: (host) => healthy(health[host]),
    readCompute: (host) => compute[host] ?? idleCompute()
  };
  const decide = async (request = {}, more = {}) => (await governWorkers(
    { worktree: 'new-child', name: 'render-job', repo: 'id:demo', task, ...request }, { ...deps, ...more }
  )).decision;
  return { ...base, deps, decide };
}

test('governed heavy workers offload by default, fall back once and defer at the laptop cap', async (t) => {
  const { decide } = governed(t);
  const remote = await decide();
  assert.deepEqual([remote.launchAllowed, remote.host, remote.autoOffloaded], [true, paired, true]);
  assert.deepEqual(remote.compute, {
    workload: 'blender', isHeavyCompute: true, placementHost: paired, placementReason: 'paired_compute_preferred',
    localActiveBlender: 0, localActiveHeavy: 0, remoteActiveHeavy: 0, remoteBlenderReady: true
  });
  assert.equal((await decide({ priority: 'express' })).host, paired);
  const unmapped = { resolveRemoteRepo: () => null };
  const local = await decide({}, unmapped);
  assert.deepEqual([local.launchAllowed, local.host, local.compute.placementReason], [true, 'local', 'local_fallback']);
  assert.equal((await decide({ noAutoOffload: true })).host, 'local');
  assert.equal((await decide({ worktree: 'current' })).host, 'local');

  const full = governed(t, { compute: { local: busy() } });
  assert.equal((await full.decide()).host, paired);
  for (const request of [{}, { priority: 'express' }, { noAutoOffload: true }, { worktree: 'current' }]) {
    const decision = await full.decide(request, unmapped);
    assert.deepEqual([decision.launchAllowed, decision.action, decision.reason, decision.selected],
      [false, 'compute_cap_blocked', 'laptop_heavy_compute_cap_reached', null]);
  }
  // Paired quota can still fail after placement. The laptop cap holds on that path too.
  const noQuota = { readQuotas: (host) => (host === 'local' ? rates() : null) };
  assert.equal((await full.decide({}, noQuota)).action, 'compute_cap_blocked');
  assert.equal((await decide({}, noQuota)).host, 'local');

  const swapping = governed(t, { compute: { local: busy() }, health: { [paired]: { swapUsedGib: 3.8 } } });
  assert.equal((await swapping.decide()).reason, 'laptop_heavy_compute_cap_reached');
  const pinned = await swapping.decide({ on: paired });
  assert.deepEqual([pinned.action, pinned.reason], ['compute_cap_blocked', 'compute_oom_guardrail_blocked']);
});

test('normal coding ignores heavy-compute locks entirely', async (t) => {
  const { decide } = governed(t, { compute: { local: busy(), [paired]: busy() } });
  for (const request of [
    { task: { summary: 'Fix the parser and add tests' } },
    { task: { summary: 'Update the Blender export docs' }, workload: 'normal' }
  ]) {
    const decision = await decide(request, { computeLeases: [lease()] });
    assert.deepEqual([decision.launchAllowed, decision.host, decision.compute], [true, 'local', undefined]);
  }
  const off = governed(t, { compute: { local: busy() }, solo: true, policy: { compute: { enabled: false } } });
  assert.equal((await off.decide()).launchAllowed, true);
});

test('a preview never probes the paired host and names it as the candidate', async (t) => {
  const { decide } = governed(t);
  const decision = await decide({}, {
    dryRun: true,
    readQuotas: (host) => { assert.equal(host, 'local'); return rates(); }
  });
  assert.deepEqual([decision.host, decision.autoOffloadCandidateHost, decision.compute.placementReason],
    ['local', paired, 'paired_host_not_probed_in_dry_run']);
});

test('a heavy launch holds one compute lease, and a refused start releases it', async (t) => {
  const { deps, computeLeaseFile, stateFile, logFile } = governed(t, { solo: true });
  const args = (name, ...extra) => ['--spec', 'private instructions', '--worktree', 'new-child', '--name', name,
    '--workload', 'blender', '--launch', ...extra];
  const refused = await runLauncher(args('one'), { ...deps, exec: () => {
    assert.equal(readComputeLeases(computeLeaseFile, deps).length, 1);
    throw Object.assign(new Error('refused'), { stdout: JSON.stringify({ ok: false, error: { code: 'repo_not_found' } }) });
  } });
  assert.equal(refused.result.action, 'launch_rejected');
  assert.equal(refused.result.computeLeaseId, undefined);
  assert.deepEqual(readComputeLeases(computeLeaseFile, deps), []);

  const { result } = await runLauncher(args('one'), deps);
  assert.equal(result.action, 'launched');
  const [held] = readComputeLeases(computeLeaseFile, deps);
  assert.deepEqual([held.leaseId, held.host, held.workload, held.pid], [result.computeLeaseId, 'local', 'blender', null]);
  assert.equal(held.owner, computeOwner(readGovernorState(stateFile)[0].id));
  const second = await runLauncher(args('two', '--express'), deps);
  assert.deepEqual([second.result.action, second.result.reason], ['compute_cap_blocked', 'laptop_heavy_compute_cap_reached']);
  assert.equal((await runLauncher(['--spec', 'x', '--worktree', 'new-child', '--name', 'code', '--launch'], deps)).result.action, 'launched');
  assert(!readFileSync(logFile, 'utf8').includes('private instructions'));

  // The slot opens when the worker's governor lease goes, well before the compute TTL.
  writeGovernorState(stateFile, []);
  const later = { ...deps, now: () => deps.now() + 60_000 };
  assert.equal((await runLauncher(args('three'), later)).result.action, 'launched');
});

test('a governed worker can run its own job under its reservation, and only one', async (t) => {
  const { deps, env } = governed(t, { solo: true });
  await runLauncher(['--spec', 'x', '--worktree', 'new-child', '--name', 'render', '--workload', 'blender', '--launch'], {
    ...deps, exec: () => success({ state: 'ready', dispatchId: 'ctx_demo', terminal: { handle: 'orca_session_id:' + session } })
  });
  const inside = { ...deps, env: { ...env, ORCA_AGENT_SESSION_ID: session } };
  const request = { workload: 'blender', host: 'local' };
  assert.equal((await acquireCompute(request, deps)).acquired, false);
  const own = await acquireCompute(request, inside);
  assert.equal(own.acquired, true);
  assert.equal((await acquireCompute(request, inside)).acquired, false);
  const nested = { ...inside, env: { ...inside.env, ORCA_GOVERNOR_COMPUTE_LEASE: own.lease.leaseId } };
  assert.equal((await acquireCompute(request, nested)).acquired, true);
});

test('status, placement and MCP report sanitized slots', async (t) => {
  const { deps } = governed(t, { compute: { [paired]: busy() } });
  const report = await status(deps);
  assert.deepEqual(report.hosts[paired].compute, {
    role: 'compute', activeBlender: 1, maxConcurrentBlender: 1, activeHeavy: 1, maxConcurrentHeavyCompute: 1,
    activeComputeLeases: 0, blender: { available: true, version: '5.2.1' }, heavyHealthOk: true, heavyHealthReason: null
  });
  assert.equal(report.hosts.local.compute.role, 'interactive');
  const detail = await computeStatus(deps);
  assert.equal(detail.hosts[paired].blenderReady, true);
  assert(!JSON.stringify([report, detail]).includes('/opt/example/blender'));
  // Without --repo a local-only project can still offload; with it, the mapping is required.
  const idle = governed(t).deps;
  const unmapped = { ...idle, resolveRemoteRepo: () => null };
  assert.equal((await computePlace({ workload: 'blender' }, unmapped)).host, paired);
  assert.equal((await computePlace({ workload: 'blender', repo: 'example-repo' }, unmapped)).host, 'local');
  assert.equal((await callTool('governor_compute_place', { workload: 'heavy_eval' }, idle)).host, paired);
  assert.equal(Object.keys((await callTool('governor_compute_status', {}, idle)).hosts).length, 2);
  await assert.rejects(callTool('governor_compute_place', { workload: 'mining' }, idle));
  const picked = await callTool('governor_select', { summary: 'Process assets', needsBlender: true }, idle);
  assert.deepEqual([picked.host, picked.compute.workload], [paired, 'blender']);
});

test('compute exec runs locally under a lease, relays the exit code and rejects remote placement', async (t) => {
  const { deps, env, cwd, computeLeaseFile } = governed(t);
  const own = { ...deps, stdio: 'ignore', now: Date.now };
  const probe = `const l = JSON.parse(require('fs').readFileSync(${JSON.stringify(computeLeaseFile)})).leases;
    process.exit(l.length === 1 && l[0].leaseId === process.env.ORCA_GOVERNOR_COMPUTE_LEASE ? 7 : 1)`;
  const run = (...args) => runCompute(['exec', '--workload', 'blender', ...args], own);
  assert.equal((await run('--local-only', '--', process.execPath, '-e', probe)).exitCode, 7);
  assert.deepEqual(readComputeLeases(computeLeaseFile), []);
  assert.equal((await run('--local-only', '--', join(cwd, 'missing'))).exitCode, 127);
  assert.deepEqual(readComputeLeases(computeLeaseFile), []);
  const remote = await run('--', process.execPath, '-e', 'process.exit(0)');
  assert.deepEqual([remote.exitCode, remote.ran, remote.result.action, remote.result.host], [75, undefined, 'compute_remote_placement', paired]);
  assert.match(remote.result.hint, /--ssh/);
  assert.deepEqual(readComputeLeases(computeLeaseFile), []);
  await assert.rejects(run('--local-only', '--host', paired, '--', 'true'));
  await assert.rejects(run('--local-only'));

  // --ssh passes one quoted command to the placed host.
  writeFileSync(join(cwd, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${cwd}/ssh-args"\nexit 3\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = cwd + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const ssh = await runCompute(['exec', '--workload', 'blender', '--ssh', '--', 'blender', '-b', "it's.blend"],
    { ...own, env: { ...env, PATH: process.env.PATH } });
  assert.equal(ssh.exitCode, 3);
  assert.deepEqual(readFileSync(join(cwd, 'ssh-args'), 'utf8').trim().split('\n'),
    ['-o', 'BatchMode=yes', '--', paired, `'blender' '-b' 'it'\\''s.blend'`]);
});

test('compute exec releases its lease on SIGTERM and SIGINT, and waits for a slot', async (t) => {
  const { cwd, env, computeLeaseFile } = fixture(t);
  mkdirSync(join(cwd, 'cfg'));
  // Leases alone decide here, so jobs running on the test machine do not interfere.
  writeFileSync(env.ORCA_GOVERNOR_CONFIG, JSON.stringify({
    hosts: { local: {
      maxConcurrent: 2, capabilities: ['blender'], minFreeMemoryPctForHeavy: 0, maxSwapUsedPctForHeavy: 100,
      maxSwapUsedGibForHeavy: 1000, minFreeDiskGibForHeavy: 0
    } },
    policy: { compute: { detectLiveProcesses: false }, minFreeDiskGib: 0, minMemoryFreePct: 0, maxSwapUsedGib: null, maxSwapUsedPct: 100 }
  }));
  const childEnv = { ...env, PATH: process.env.PATH };
  const start = (...args) => spawn(process.execPath, [cli, 'compute', 'exec', '--workload', 'blender', ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = (child) => new Promise((resolve) => child.once('exit', resolve));
  await Promise.all([['SIGTERM', 143], ['SIGINT', 130]].map(async ([signal, code]) => {
    const stateDir = join(cwd, signal);
    const child = spawn(process.execPath, [cli, 'compute', 'exec', '--workload', 'blender', '--state-dir', stateDir, '--',
      process.execPath, '-e', 'console.log("up"); setInterval(() => {}, 1000)'], { env: childEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    const done = exit(child);
    await new Promise((resolve) => child.stdout.once('data', resolve));
    assert.equal(readComputeLeases(join(stateDir, 'compute-leases.json')).length, 1);
    child.kill(signal);
    assert.equal(await done, code);
    assert.deepEqual(readComputeLeases(join(stateDir, 'compute-leases.json')), []);
  }));
  const holder = start('--', process.execPath, '-e', 'console.log("up"); setTimeout(() => {}, 1200)');
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  const refused = start('--', 'true');
  assert.equal(await exit(refused), 75);
  assert.equal(await exit(start('--wait-ms', '15000', '--', process.execPath, '-e', 'process.exit(4)')), 4);
  assert.deepEqual(readComputeLeases(computeLeaseFile), []);
});

test('the paired probe returns compute counts and Blender facts in its one round trip', async () => {
  const setups = [{ setupState: 'ready', id: 'setup', path: '/path/to/repo', hostId: 'local', kind: 'git', repoId: 'repo' }];
  let output;
  let creates = 0;
  const readers = createOrcaReaders({
    env: {}, probePollMs: 1, config: config({ paired: { blenderPath: "/opt/example/it's/blender" } }),
    exec: (_, args) => {
      if (args[0] === 'project') return success({ setups });
      if (args[1] === 'create') {
        creates++;
        const probe = args[args.indexOf('--command') + 1];
        assert(probe.includes('/opt/example/it'));
        output = execFileSync('/bin/sh', ['-c', probe], { encoding: 'utf8', env: { PATH: process.env.PATH, ORCA_CLI_COMMAND: '/usr/bin/false' } });
        return success({ terminal: { handle: 'term_probe' } });
      }
      return success(args[1] === 'read' ? { terminal: { status: 'running', tail: output.trim().split('\n') } } : {});
    }
  });
  await assert.rejects(readers.readQuotas(paired));
  const compute = readers.readCompute(paired);
  assert.equal(creates, 1);
  assert.equal(compute.available, true);
  assert(Number.isSafeInteger(compute.activeBlenderProcesses) && Number.isSafeInteger(compute.activeHeavyJobs));
  assert.deepEqual(Object.keys(compute.blender), ['available', 'path', 'version']);
  assert.equal(readers.readCompute('other-host'), null);
});

test('the launch hook denies only explicit heavy launches while the laptop is full', () => {
  const compute = { role: 'interactive', activeBlender: 1, maxConcurrentBlender: 1, activeHeavy: 1, maxConcurrentHeavyCompute: 1 };
  const evaluate = (event, patch = {}) => evaluateLaunchHook({
    event: { agent: 'claude', command: 'claude --model claude-opus-5-6', env: {}, ...event },
    snapshot: { hosts: { local: { active: 0, compute: { ...compute, ...patch } } } },
    policy: { ...defaultConfig().policy, hookMode: 'enforce' },
    workspaceHost: 'local'
  });
  for (const event of [{ workload: 'blender' }, { needsBlender: true }, { env: { ORCA_GOVERNOR_WORKLOAD: 'heavy_eval' } }]) {
    assert.deepEqual([evaluate(event).action, evaluate(event).reason], ['deny', 'laptop_heavy_compute_cap_reached']);
    assert.equal(evaluate(event, { activeBlender: 0, activeHeavy: 0 }).action, 'pass');
  }
  for (const event of [{}, { summary: 'Render in Blender' }, { workload: 'normal' }, { workload: 'unknown' }, { workload: 7 },
    { workload: 'blender', env: { ORCA_GOVERNOR_ACTIVE: '1' } }]) assert.equal(evaluate(event).action, 'pass');
});

test('public snapshots, events and hub payloads never carry compute data', async () => {
  const lan = ['192', '168', '1', '20'].join('.');
  const command = blenderApp + ' -b /path/to/private-repo/scene.blend';
  const compute = { activeBlender: 1, blender: { path: blenderApp }, processes: [{ args: command }] };
  const project = { key: 'github:example/public', name: 'public', hosts: [paired] };
  const raw = {
    generatedAt: '2026-01-03T05:05:00Z', trackingStartedAt: '2026-01-01T00:00:00Z', revision: 1, stats: {},
    hosts: [{ id: 'local', label: 'studio-laptop', online: true, compute, address: lan }, { id: paired, online: true, compute }],
    projects: [project, { key: 'github:example/private-repo', name: 'private-repo' }], commits: [],
    compute, computeLeases: [lease({ owner: 'bot-private' })], hostEvaluations: [{ host: paired }], processes: [command]
  };
  const options = { publicProjects: [project.key], internalHostNames: [paired, 'studio-laptop'], snapshot: raw, now: Date.parse(raw.generatedAt) };
  const hidden = [/compute(?!r)/i, /clease_/, /bot-private/, /[Bb]lender/, /private-repo/, /paired-compute/, /studio-laptop/, new RegExp(lan.replaceAll('.', '\\.'))];
  const safe = sanitizePublicSnapshot(raw, options);
  const event = sanitizePublicEvent({ type: 'hosts_updated', data: { hosts: raw.hosts, compute, computeLeases: raw.computeLeases } }, options);
  for (const pattern of hidden) assert.doesNotMatch(JSON.stringify([safe, event]), pattern);

  const visibilityGate = { projects: [], isPublic: () => true, subscribe: () => () => {}, start: async () => {}, stop() {} };
  const publish = async (settings) => {
    let body;
    const publisher = new RemoteFeedPublisher(
      { url: 'https://example.com', key: 'k', publicProjects: [project.key], ...settings },
      { visibilityGate, internalHostNames: [paired, 'studio-laptop'], now: () => options.now, fetchImpl: async (_, request) => { body = request.body; return { ok: true }; } }
    );
    publisher.ready = true;
    publisher.latest = raw;
    await publisher.push();
    publisher.stop();
    return body;
  };
  const filtered = await publish({});
  assert(filtered.includes(project.key));
  for (const pattern of hidden) assert.doesNotMatch(filtered, pattern);
  // Even a hub that opted out of public-safe filtering gets no compute data.
  assert.doesNotMatch(await publish({ publicSafe: false }), /compute(?!["\\])|"compute"|clease_|bot-private|[Bb]lender/);
  assert.deepEqual(withoutCompute({ hosts: [{ id: 'a', compute }], commits: [{ sha: 'b' }] }), { hosts: [{ id: 'a' }], commits: [{ sha: 'b' }] });
});
