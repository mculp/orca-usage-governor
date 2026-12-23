import assert from 'node:assert/strict';
import test from 'node:test';
import { statSync, readFileSync } from 'node:fs';
import { defaultConfig, normalizeConfig, readConfig, saveConfig, writeAtomicState } from '../src/core/config.mjs';
import { ASTRA, CURSOR_HELIUM, DEEPSEEK_FREE, FABLE, HELIUM, HYDROGEN, NEON, OPUS, OPUS_5_6, SONNET, SONNET_5_6, SOL, LUNA, MODEL_POLICY } from '../src/core/catalog.mjs';
import { governWorkers, resolveOverride, evaluateQuotas, activeHostCount, modelCounts } from '../src/core/governor.mjs';
import { evaluateLaunchHook } from '../src/core/launch-hook.mjs';
import { fixture, session, peer, rates } from './fixtures.mjs';

const redirect = { [FABLE]: { target: OPUS } };
const command = "'claude' '--model' 'claude-fable-5-2' '--permission-mode' 'plan'";
function hook(policy = {}, other = {}) {
  return evaluateLaunchHook({
    policy: { hookMode: 'enforce', modelRedirects: redirect, ...policy },
    event: { command, agent: 'claude' },
    workspaceHost: 'local',
    ...other
  });
}

test('private config round trip and generic defaults', (t) => {
  const { configFile, env, config } = fixture(t);
  assert.deepEqual(readConfig(env), defaultConfig());
  assert.deepEqual(defaultConfig().policy.modelConcurrencyCaps, { [OPUS_5_6]: 3, [ASTRA]: 1 });
  saveConfig(config, env);
  assert.equal(readConfig(env).policy.defaultPairedHost, peer);
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert(!readFileSync(configFile, 'utf8').includes('openrouterApiKey'));
});

for (const [name, config] of Object.entries({
  loop: { policy: { modelRedirects: { ...redirect, [OPUS]: { target: FABLE } } } },
  effort: { policy: { modelRedirects: { [FABLE]: { target: OPUS, effort: 'persistent' } } } },
  host: { hosts: { [peer]: { maxConcurrent: -1 } } },
  name: { hosts: { 'bad;alias': { maxConcurrent: 1 } } },
  cap: { policy: { modelConcurrencyCaps: { [LUNA]: 1.2 } } },
  pause: { policy: { pausedModels: ['other/model'] } },
  mode: { policy: { hookMode: 'active' } },
  period: { policy: { pollIntervalSec: 0 } },
  key: { openrouterApiKey: 'never-persist' }
}))
  test('rejects invalid configuration for ' + name, () => {
    assert.throws(() => normalizeConfig(config), /Invalid governor configuration/);
    assert.throws(() => normalizeConfig(config, { migrate: true }), /Invalid governor configuration/);
  });

test('strict validation rejects retired models and efforts in new configurations', () => {
  for (const allowlistedOverrides of [{ [LUNA]: ['ultra'] }, { 'codex/retired-model': ['low'] }]) {
    assert.throws(() => normalizeConfig({ policy: { allowlistedOverrides } }), /Invalid governor configuration/);
  }
});

test('readConfig rejects malformed entries even for retired models', (t) => {
  const { configFile, env } = fixture(t);
  for (const allowlistedOverrides of [[], { [LUNA]: 'low' }, { [LUNA]: [null] }, { 'codex/retired-model': [1] }]) {
    writeAtomicState(configFile, { policy: { allowlistedOverrides } });
    assert.throws(() => readConfig(env), /Invalid governor configuration/);
  }
});

test('all catalog entries validate exactly their own efforts', () => {
  for (const [id, spec] of Object.entries(MODEL_POLICY)) {
    for (const effort of spec.efforts) assert.equal(resolveOverride(id + (effort ? ':' + effort : '')).effort, effort);
    assert.equal(resolveOverride(id + ':invented'), null);
  }
  assert.equal(resolveOverride(SOL + ':persistent'), null);
  assert.equal(resolveOverride('cursor/default:high'), null);
  assert.equal(resolveOverride('untrusted/model'), null);
});

test('old allowlists still load and OpenCode overrides preserve the provider prefix', (t) => {
  const { configFile, env } = fixture(t);
  writeAtomicState(configFile, {
    policy: {
      allowlistedOverrides: {
        [NEON]: ['low', 'medium', 'high', 'xhigh'],
        [HYDROGEN]: ['low', 'medium', 'high', 'xhigh']
      }
    }
  });
  const migrated = readConfig(env);
  assert.deepEqual(migrated.policy.allowlistedOverrides[NEON], ['low', 'medium', 'high']);
  assert.deepEqual(migrated.policy.allowlistedOverrides[HYDROGEN], ['low', 'medium', 'high']);
  assert.equal(resolveOverride(NEON + ':xhigh', migrated.policy.allowlistedOverrides), null);
  assert.equal(resolveOverride(HYDROGEN + ':xhigh', migrated.policy.allowlistedOverrides), null);
  const config = normalizeConfig({ policy: { allowlistedOverrides: { [NEON]: ['low', 'medium', 'high'] } } });
  assert.equal(resolveOverride(NEON + ':high', config.policy.allowlistedOverrides).effort, 'high');
  const allowlist = defaultConfig().policy.allowlistedOverrides;
  const selected = { id: DEEPSEEK_FREE, agent: 'opencode', model: DEEPSEEK_FREE, effort: null };
  assert.deepEqual(resolveOverride(DEEPSEEK_FREE, allowlist), selected);
  assert.deepEqual(resolveOverride(selected, allowlist), selected);
  assert.equal(resolveOverride(DEEPSEEK_FREE + ':high', allowlist), null);
});

test('disabled Jev and a narrowed override allowlist apply to core selections', async (t) => {
  const { deps, config, env } = fixture(t);
  config.policy.jevEnabled = false;
  config.policy.allowlistedOverrides = { [SOL]: ['medium'] };
  env.OPENROUTER_API_KEY = 'synthetic-only';
  deps.fetch = assert.fail;
  const decide = async (request) => (await governWorkers(request, deps)).decision;
  assert.equal((await decide({ task: { summary: 'Coordinate reviews' } })).fallbackReason, 'jev_disabled');
  assert.equal((await decide({ override: SOL + ':high' })).action, 'invalid_override');
  assert.equal((await decide({ override: SOL + ':medium' })).selected.id, SOL);
});

const busyOpus = (count) =>
  Array.from({ length: count }, (_, index) => ({
    dispatchId: `ctx_opus_${index}`, taskId: `task_opus_${index}`, agent: 'claude', model: 'claude-opus-5-6',
    state: 'running', workspace: '/other'
  }));
const busyAstra = { dispatchId: 'ctx_astra_live', taskId: 'task_astra', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' };

test('Opus 5.6 runs three concurrent workers, blocks the fourth, and Astra stays at one', async (t) => {
  const { deps } = fixture(t);
  const request = { task: { needs3d: true } };
  const { decision } = await governWorkers({ ...request, count: 5 }, deps);
  const ids = decision.assignments.map(({ id }) => id);
  assert.equal(ids.filter((id) => id === OPUS_5_6).length, 3);
  assert.equal(ids.filter((id) => id === ASTRA).length, 1);
  assert.equal(decision.deferredCount, 1);
  assert.deepEqual(decision.deferral.requiredModels, [OPUS_5_6, ASTRA]);

  deps.readWorkers = () => [busyAstra, ...busyOpus(2)];
  assert.equal((await governWorkers(request, deps)).decision.selected.id, OPUS_5_6);
  deps.readWorkers = () => [busyAstra, ...busyOpus(3)];
  const fourth = (await governWorkers(request, deps)).decision;
  assert.equal(fourth.action, 'deferred');
  assert.equal(fourth.candidates.find((row) => row.id === OPUS_5_6).reason, 'model_concurrency_cap');

  // Workers and leases count against the same cap.
  deps.readWorkers = () => [busyAstra, ...busyOpus(2)];
  deps.leases = [{ id: 'lease_opus', dedupKey: 'job-opus', modelId: OPUS_5_6, host: 'local', expiresAt: deps.now() + 60_000 }];
  assert.equal((await governWorkers(request, deps)).decision.action, 'deferred');
});

for (const [name, policy] of Object.entries({
  defaults: {},
  clearedRedirects: { modelRedirects: {} }
}))
  test('heavy work never falls back to Fable with ' + name, async (t) => {
    const { deps } = fixture(t);
    deps.config = { policy };
    deps.readWorkers = () => [busyAstra, ...busyOpus(3)];
    for (const request of [{ task: { needs3d: true } }, { task: { needs3d: true }, count: 3 }]) {
      const { decision } = await governWorkers(request, deps);
      assert.equal(decision.action, 'deferred');
      assert.equal(decision.selected, null);
      assert.deepEqual(decision.assignments, []);
      assert.equal(decision.deferral.substituteAllowed, false);
    }
    // Claude unavailable and Codex capped: still no Fable.
    deps.readWorkers = () => [busyAstra];
    deps.readQuotas = () => ({ claude: { ...rates().claude, weekly: { usedPercent: 99 } }, codex: rates().codex });
    assert.equal((await governWorkers({ task: { needs3d: true } }, deps)).decision.action, 'deferred');
  });

test('default redirect sends an explicit Fable override to Opus 5.6 max', async (t) => {
  const { deps } = fixture(t);
  const { decision } = await governWorkers({ override: FABLE + ':max' }, deps);
  assert.deepEqual([decision.selected.id, decision.selected.effort], [OPUS_5_6, 'max']);
  assert.equal(decision.redirectFrom, FABLE);
  assert.equal(decision.redirectReason, 'fable_5_2_retired_use_opus_5_6');
});

for (const [name, policy] of Object.entries({
  paused: { pausedModels: [OPUS_5_6] },
  capped: { modelConcurrencyCaps: { [OPUS_5_6]: 0 } },
  redirected: { modelRedirects: { [OPUS_5_6]: { target: OPUS } }, pausedModels: [OPUS] },
  cappedTarget: { modelRedirects: { [OPUS_5_6]: { target: OPUS } }, modelConcurrencyCaps: { [OPUS]: 0 } }
}))
  test('strict complex deferral for ' + name, async (t) => {
    const { deps } = fixture(t);
    deps.config = { policy };
    const request = { task: { needs3d: true } };
    assert.equal((await governWorkers(request, deps)).decision.selected.id, ASTRA);
    deps.readQuotas = () => ({ claude: rates().claude });
    const { decision } = await governWorkers(request, deps);
    assert.equal(decision.action, 'deferred');
    assert.equal(decision.selected, null);
    assert.deepEqual(decision.deferral.requiredModels, [OPUS_5_6, ASTRA]);
    assert.equal(decision.deferral.substituteAllowed, false);
    assert.equal(decision.deferral.autoRetry, false);
  });

test('complex deferral needs an authoritative cross-host cap count', async (t) => {
  const { deps } = fixture(t);
  deps.readWorkers = () => ({ workers: [], unavailableHosts: [peer] });
  const deferred = (await governWorkers({ task: { needs3d: true } }, deps)).decision;
  assert.equal(deferred.action, 'deferred');
  assert.equal(deferred.reason, 'cross_host_state_unavailable');
  assert.equal(
    (await governWorkers({ override: FABLE + ':max' }, deps)).decision.reason,
    'cross_host_state_unavailable'
  );
  assert.equal(
    (await governWorkers({ override: ASTRA + ':max' }, deps)).decision.reason,
    'cross_host_state_unavailable'
  );
  assert.equal((await governWorkers({}, deps)).decision.selected.id, SONNET_5_6);
});

test('metered accounts, malformed buckets, missing weekly data and stale sources cannot launch', () => {
  for (const patch of [
    { metered: true },
    { apiSpend: {} },
    { planType: 'api' },
    { authType: 'api_key' },
    { session: { usedPercent: -1 } },
    { weekly: { usedPercent: 101 } },
    { status: 'stale' }
  ]) {
    assert(!evaluateQuotas({ codex: { ...rates().codex, ...patch } }).codex.eligible);
  }
  assert(!evaluateQuotas({ claude: { session: { usedPercent: 22 } } }).claude.eligible);
});

test('active workers, chats and leases share identity across hosts without double counting', () => {
  const worker = { host: peer, dispatchId: 'ctx_w', state: 'running', terminal: session, agent: FABLE };
  const tree = {
    host: peer,
    status: 'working',
    agents: [
      { orcaSessionId: session, state: 'working', model: FABLE },
      { state: 'done', model: FABLE }
    ]
  };
  const leases = [
    { host: peer, dispatchId: worker.dispatchId, fable: true },
    { host: 'local', modelId: SOL }
  ];
  assert.equal(activeHostCount(peer, [worker], [tree], leases), 1);
  assert.equal(activeHostCount('local', [worker], [tree], leases), 1);
  assert.deepEqual(modelCounts([worker], [tree], leases), { [FABLE]: 1, [SOL]: 1 });
});

test('shadow records only the model decision', () => {
  const result = hook({ hookMode: 'shadow' });
  assert.equal(result.action, 'pass');
  assert.equal(result.shadowDecision.action, 'rewrite');
  assert(!JSON.stringify(result).includes('permission'));
});
test('off returns a bare pass', () => assert.deepEqual(hook({ hookMode: 'off' }), { action: 'pass' }));
test('enforce changes only a quoted model and configured effort', () => {
  const result = hook(
    { modelRedirects: { [FABLE]: { target: OPUS, effort: 'medium' } } },
    { event: { command: command + " --effort 'max'" } }
  );
  assert.equal(result.command, command.replace('fable-5-2', 'opus-5-5') + " --effort 'medium'");
});
test('same-provider Codex redirects preserve configuration quoting', () => {
  const event = { command: 'codex -c \'model_reasoning_effort="high"\' --model=gpt-6-luna' };
  const result = hook({ modelRedirects: { [LUNA]: { target: SOL, effort: 'medium' } } }, { event });
  assert.equal(result.command, event.command.replace('high', 'medium').replace('gpt-6-luna', 'gpt-6.2-sol'));
});
for (const [cmd, id] of [
  ['agy --model gemini-4-neon', 'antigravity/gemini-4-neon'],
  ['cursor-agent -m default', 'cursor/default'],
  ['claude --model fable', FABLE],
  ['codex --model=gpt-6-luna', LUNA]
]) {
  test('paused model denied for ' + cmd.split(' ')[0], () => {
    const result = hook({ modelRedirects: {}, pausedModels: [id] }, { event: { command: cmd } });
    assert.equal(result.action, 'deny');
  });
}

test('hook enforces the target cap and local slots', () => {
  assert.equal(
    hook({ modelConcurrencyCaps: { [OPUS]: 2 } }, { snapshot: { modelCounts: { [OPUS]: 2 } } }).reason,
    'model_concurrency_cap'
  );
  assert.equal(
    hook({}, { snapshot: { hosts: { local: { active: 3, maxConcurrent: 3 } } } }).reason,
    'local_host_concurrency_cap'
  );
});

for (const [name, workspaceHost] of Object.entries({
  ssh: 'ssh:remote-node',
  runtime: 'runtime:paired-host',
  unknown: undefined,
  wslShare: { hostId: 'local', path: '//wsl.localhost/distro/project' },
  wslLegacy: { hostId: null, path: String.raw`\\wsl$\distro\project` }
}))
  test('hook passes ' + name, () => assert.deepEqual(hook({}, { workspaceHost }), { action: 'pass' }));

test('hook refuses ambiguous shell syntax and cross-provider rewrites', () => {
  for (const line of [
    command + ' | cat',
    command + ' && echo',
    command + ' > file',
    command + ' $(id)',
    'claude --model "$MODEL"',
    command + ' --model other',
    command + '\ntrue',
    command + ' -- --model other',
    'other --model claude-fable-5-2',
    'claude --model',
    "claude --model 'bad",
    command + ' --unknown'
  ]) {
    assert.deepEqual(hook({}, { event: { command: line } }), { action: 'pass' });
  }
  assert.deepEqual(hook({ modelRedirects: { [FABLE]: { target: SOL } } }), { action: 'pass' });
});

test('warm hook stays under five milliseconds per evaluation', () => {
  const start = performance.now();
  for (let i = 0; i < 1000; i++) hook();
  assert((performance.now() - start) / 1000 < 5);
});

test('hook keeps quotes around inline model arguments', () => {
  const result = hook({}, { event: { command: "claude --model='claude-fable-5-2' --permission-mode plan" } });
  assert.equal(result.command, "claude --model='claude-opus-5-5' --permission-mode plan");
});

test('paired recommendations report any complex requests that must wait', async (t) => {
  const { deps } = fixture(t);
  const { decision } = await governWorkers(
    { selectOnly: true, task: { needs3d: true, needsBrowser: true }, count: 3 },
    deps
  );
  assert.equal(decision.host, peer);
  assert.equal(decision.selected.id, ASTRA);
  assert.equal(decision.deferredCount, 2);
  assert.equal(decision.deferral.substituteAllowed, false);
  assert.equal(decision.deferral.autoRetry, false);
});

test('a pinned host applies the routine model groups to its own quota', async (t) => {
  const { deps } = fixture(t);
  deps.readQuotas = () => ({ claude: rates().claude });
  const request = { selectOnly: true, on: peer, task: { summary: 'Add tests' } };
  assert.equal((await governWorkers(request, deps)).decision.selected.id, SONNET_5_6);
  assert.equal((await governWorkers({ ...request, preferRemote: true }, deps)).decision.selected.id, SONNET_5_6);
});

test('quality-aware routing gently prefers higher-quality peers without breaking caps, paid brake or overrides', async (t) => {
  const { deps } = fixture(t);
  // Close runways in the code group: codex slightly ahead (85% left) vs claude (82% left).
  const closeRates = () => ({
    codex: { session: { usedPercent: 10 }, weekly: { usedPercent: 15 } },
    claude: { session: { usedPercent: 15 }, weekly: { usedPercent: 18 }, fableWeekly: { usedPercent: 25 } }
  });
  deps.readQuotas = closeRates;
  const heavyRequest = { selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } };

  // Without scorecard, Codex Sol wins on slightly higher runway.
  deps.scorecard = null;
  assert.equal((await governWorkers(heavyRequest, deps)).decision.selected.id, SOL);

  // With insufficient samples (< minSamples), scorecard never distorts routing.
  deps.scorecard = {
    version: 1,
    generatedAt: '2026-01-03T05:00:00Z',
    minSamples: 5,
    byTier: [],
    byModel: [
      { tier: 'code', modelId: OPUS, effort: 'medium', commits: 4, qualityScore: 98, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' },
      { tier: 'code', modelId: SOL, effort: 'xhigh', commits: 4, qualityScore: 40, cleanFirstPassRatePct: 40, routingMultiplier: 0.75, routingSignal: 'caution' }
    ],
    models: []
  };
  const insufficient = (await governWorkers(heavyRequest, deps)).decision;
  assert.equal(insufficient.selected.id, SOL);
  assert.equal(insufficient.scorecardAdjustment, undefined);

  // With sufficient samples, proven Opus wins the close runway tie and emits compact scorecardAdjustment.
  deps.scorecard = {
    version: 1,
    generatedAt: '2026-01-03T05:00:00Z',
    minSamples: 5,
    byTier: [{ tier: 'code', commits: 20, cleanFirstPassRatePct: 80 }],
    byModel: [
      { tier: 'code', modelId: OPUS, effort: 'medium', commits: 12, qualityScore: 95, cleanFirstPassRatePct: 91.7, routingMultiplier: 1.12, routingSignal: 'boost' },
      { tier: 'code', modelId: SOL, effort: 'xhigh', commits: 10, qualityScore: 55, cleanFirstPassRatePct: 50, routingMultiplier: 0.82, routingSignal: 'caution' }
    ],
    models: []
  };
  const boosted = (await governWorkers(heavyRequest, deps)).decision;
  assert.equal(boosted.selected.id, OPUS);
  assert.deepEqual(boosted.scorecardAdjustment, {
    modelId: OPUS,
    qualityScore: 95,
    cleanFirstPassRatePct: 91.7,
    commits: 12,
    multiplier: 1.12,
    signal: 'boost'
  });

  // Explicit --override still wins even if model has a caution multiplier.
  const overridden = (await governWorkers({ selectOnly: true, override: SOL + ':xhigh' }, deps)).decision;
  assert.equal(overridden.selected.id, SOL);
  assert.equal(overridden.scorecardAdjustment, undefined);

  // Paid-overage brake still overrides quality boost when Claude has paid overage < 20% weekly left and Codex >= 30%.
  deps.readQuotas = () => ({
    codex: { session: { usedPercent: 20 }, weekly: { usedPercent: 40 } },
    claude: { session: { usedPercent: 20 }, weekly: { usedPercent: 85 }, paidUsage: true }
  });
  const paidBrake = (await governWorkers(heavyRequest, deps)).decision;
  assert.equal(paidBrake.selected.id, SOL);

  // Hard Fable concurrency cap still takes strict precedence over quality boost.
  deps.readQuotas = closeRates;
  deps.config = { policy: { modelConcurrencyCaps: { [FABLE]: 0 } } };
  deps.scorecard = {
    version: 1,
    generatedAt: '2026-01-03T05:00:00Z',
    minSamples: 5,
    byTier: [],
    byModel: [
      { tier: 'intensive_3d', modelId: FABLE, effort: 'max', commits: 10, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' }
    ],
    models: []
  };
  const capped = (await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps)).decision;
  assert.equal(capped.selected.id, ASTRA);

  // routingEnabled: false disables scorecard adjustment cleanly.
  deps.config = { scorecard: { routingEnabled: false } };
  deps.scorecard = {
    version: 1,
    generatedAt: '2026-01-03T05:00:00Z',
    minSamples: 5,
    byTier: [],
    byModel: [
      { tier: 'code', modelId: OPUS, effort: 'medium', commits: 12, qualityScore: 95, cleanFirstPassRatePct: 91.7, routingMultiplier: 1.12, routingSignal: 'boost' },
      { tier: 'code', modelId: SOL, effort: 'xhigh', commits: 10, qualityScore: 55, cleanFirstPassRatePct: 50, routingMultiplier: 0.82, routingSignal: 'caution' }
    ],
    models: []
  };
  assert.equal((await governWorkers(heavyRequest, deps)).decision.selected.id, SOL);
});

test('Google Helium catalog entries, efforts and config migration work without breaking existing configs', (t) => {
  const { configFile, env } = fixture(t);
  assert.deepEqual(MODEL_POLICY[HELIUM], {
    agent: 'antigravity',
    model: 'gemini-helium',
    pool: 'gemini',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high'
  });
  assert.deepEqual(MODEL_POLICY[CURSOR_HELIUM], {
    agent: 'cursor',
    model: 'gemini-helium',
    pool: 'cursor',
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high'
  });

  // Default overrides allow exact supported efforts and reject unsupported ones.
  const defaults = defaultConfig();
  assert.deepEqual(defaults.policy.allowlistedOverrides[HELIUM], ['low', 'medium', 'high']);
  assert.deepEqual(defaults.policy.allowlistedOverrides[CURSOR_HELIUM], ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(resolveOverride(HELIUM, defaults.policy.allowlistedOverrides).effort, 'high');
  for (const effort of ['low', 'medium', 'high']) {
    assert.equal(resolveOverride(`${HELIUM}:${effort}`, defaults.policy.allowlistedOverrides).effort, effort);
  }
  assert.equal(resolveOverride(`${HELIUM}:xhigh`, defaults.policy.allowlistedOverrides), null);
  assert.equal(resolveOverride(CURSOR_HELIUM, defaults.policy.allowlistedOverrides).effort, 'high');
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(resolveOverride(`${CURSOR_HELIUM}:${effort}`, defaults.policy.allowlistedOverrides).effort, effort);
  }
  assert.equal(resolveOverride(`${CURSOR_HELIUM}:max`, defaults.policy.allowlistedOverrides), null);

  // Legacy saved config missing Helium entries automatically gains them on migration.
  writeAtomicState(configFile, {
    policy: {
      allowlistedOverrides: { [OPUS]: ['medium', 'high'] }
    }
  });
  const migrated = readConfig(env);
  assert.deepEqual(migrated.policy.allowlistedOverrides[HELIUM], ['low', 'medium', 'high']);
  assert.deepEqual(migrated.policy.allowlistedOverrides[CURSOR_HELIUM], ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(migrated.policy.allowlistedOverrides[OPUS], ['medium', 'high']);
  assert.deepEqual(migrated.policy.modelConcurrencyCaps, { [OPUS_5_6]: 3, [ASTRA]: 1 });

  // Explicit user override for Astra cap survives normalization.
  const custom = normalizeConfig({ policy: { modelConcurrencyCaps: { [ASTRA]: 3 } } });
  assert.deepEqual(custom.policy.modelConcurrencyCaps, { [OPUS_5_6]: 3, [ASTRA]: 3 });
});

test('Astra concurrency cap of 1 prevents parallel Astra launches and fails over to Opus 5.6', async (t) => {
  const { deps } = fixture(t);
  // Active Astra worker blocks a second Astra launch and fails over to Opus 5.6.
  deps.readWorkers = () => [
    { dispatchId: 'ctx_astra_live', taskId: 'task_astra', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' }
  ];
  const fromWorker = (await governWorkers({ task: { needs3d: true } }, deps)).decision;
  assert.equal(fromWorker.action, 'worker');
  assert.equal(fromWorker.selected.id, OPUS_5_6);
  assert.equal(fromWorker.selected.effort, 'max');
  const astraCandidate = fromWorker.candidates.find((row) => row.id === ASTRA);
  assert.equal(astraCandidate.eligible, false);
  assert.equal(astraCandidate.reason, 'model_concurrency_cap');

  // Active Astra lease also blocks a second Astra launch and fails over to Opus 5.6.
  deps.readWorkers = () => [];
  deps.leases = [{ id: 'lease_astra', dedupKey: 'other-job', modelId: ASTRA, host: 'local', expiresAt: deps.now() + 60_000 }];
  const fromLease = (await governWorkers({ task: { needs3d: true } }, deps)).decision;
  assert.equal(fromLease.action, 'worker');
  assert.equal(fromLease.selected.id, OPUS_5_6);

  // When both Opus 5.6 and Astra are occupied, intensive 3D strictly defers.
  deps.leases = [
    { id: 'lease_astra', dedupKey: 'job-astra', modelId: ASTRA, host: 'local', expiresAt: deps.now() + 60_000 },
    ...[1, 2, 3].map((n) => ({ id: `lease_opus_${n}`, dedupKey: `job-opus-${n}`, modelId: OPUS_5_6, host: 'local', expiresAt: deps.now() + 60_000 }))
  ];
  const bothOccupied = (await governWorkers({ task: { needs3d: true } }, deps)).decision;
  assert.equal(bothOccupied.action, 'deferred');
  assert.equal(bothOccupied.selected, null);
  assert.deepEqual(bothOccupied.deferral.requiredModels, [OPUS_5_6, ASTRA]);
});

test('QA origin and kind ignore --needs-3d escalation while non-QA needs3d still routes to fable_complex', async (t) => {
  const { deps } = fixture(t);
  // QA origin with needs3d=true does not escalate to fable_complex / Astra.
  const qaOrigin = (
    await governWorkers(
      { origin: 'qa', task: { summary: 'Verify town lighting and screenshots', needs3d: true, fileCount: 5 } },
      deps
    )
  ).decision;
  assert.equal(qaOrigin.tier, 'gpt_routine');
  assert.equal(qaOrigin.ignoredNeeds3dReason, 'qa_origin_ignored_needs_3d');
  assert.notEqual(qaOrigin.selected.id, ASTRA);
  assert.notEqual(qaOrigin.selected.id, FABLE);

  // task.kind='qa' with needs3d=true also ignores needs3d escalation.
  const qaKind = (
    await governWorkers(
      { origin: 'builder', task: { summary: 'Playtest build verification', kind: 'qa', needs3d: true, fileCount: 2 } },
      deps
    )
  ).decision;
  assert.equal(qaKind.tier, 'gpt_routine');
  assert.equal(qaKind.ignoredNeeds3dReason, 'qa_origin_ignored_needs_3d');
  assert.notEqual(qaKind.selected.id, ASTRA);
  assert.notEqual(qaKind.selected.id, FABLE);

  // Non-QA origin with needs3d=true continues to map to fable_complex.
  const builder3d = (
    await governWorkers(
      { origin: 'builder', task: { summary: 'Sculpt custom hero viewmodel', needs3d: true } },
      deps
    )
  ).decision;
  assert.equal(builder3d.tier, 'fable_complex');
  assert.equal(builder3d.ignoredNeeds3dReason, undefined);
  assert.ok([OPUS_5_6, ASTRA].includes(builder3d.selected.id));
});

test('paidUsage weekly burn-pace damper demotes Codex behind flat-rate peers even with a 1.15x scorecard boost', async (t) => {
  const { deps } = fixture(t);
  const dayMs = 24 * 3_600_000;
  const at = deps.now();
  const makeBucket = (usedPercent, daysLeft) => ({ usedPercent, resetsAt: at + daysLeft * dayMs });

  // Codex: 42% used, 6.5d left (~0.5d elapsed = 7.14% -> +34.86% ahead -> x0.419 damper)
  const dampedRates = () => ({
    codex: { extraUsage: { enabled: true }, session: makeBucket(10, 0.15), weekly: makeBucket(42, 6.5) },
    claude: { session: makeBucket(15, 0.15), weekly: makeBucket(61, 3.3), fableWeekly: makeBucket(69, 3.3) },
    antigravity: {
      buckets: [
        { id: 'gemini-5h', ...makeBucket(10, 0.15) },
        { id: 'gemini-weekly', ...makeBucket(61, 2.1) }
      ]
    }
  });

  const evaluated = evaluateQuotas(dampedRates(), at);
  assert.equal(evaluated.codex.eligible, true);
  assert.equal(evaluated.codex.paceAheadPct, 34.86);
  assert.equal(evaluated.codex.paceMultiplier, 0.419);
  assert.match(evaluated.codex.reason, /burn-pace damper x0\.42/);
  // Non-paidUsage pools keep neutral paceMultiplier=1.
  assert.equal(evaluated.claude.paceMultiplier, 1);
  assert.equal(evaluated.gemini.paceMultiplier, 1);

  deps.readQuotas = dampedRates;
  // Give Codex models the maximum 1.15x scorecard boost to verify damper outweighs it.
  deps.scorecard = {
    version: 1,
    generatedAt: new Date(at).toISOString(),
    minSamples: 5,
    byTier: [],
    byModel: [
      { tier: 'code', modelId: SOL, effort: 'xhigh', commits: 15, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' },
      { tier: 'intensive_3d', modelId: ASTRA, effort: 'max', commits: 15, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' }
    ],
    models: []
  };

  // Coding tier: Gemini (39% left / 2.1d) beats damped Codex -> selects Helium.
  const codeWithGemini = (await governWorkers({ selectOnly: true, task: { summary: 'Implement parser', fileCount: 5 } }, deps)).decision;
  assert.equal(codeWithGemini.selected.id, HELIUM);
  assert.equal(codeWithGemini.selected.effort, 'high');

  // Coding tier without Gemini: Claude (39% left / 3.3d) still beats damped + 1.15x boosted Codex -> selects Opus.
  deps.readQuotas = () => {
    const r = dampedRates();
    delete r.antigravity;
    return r;
  };
  const codeWithClaude = (await governWorkers({ selectOnly: true, task: { summary: 'Implement parser', fileCount: 5 } }, deps)).decision;
  assert.equal(codeWithClaude.selected.id, OPUS_5_6);

  // Intensive 3D tier: flat-rate Opus 5.6 (39% left / 3.3d) beats damped + 1.15x boosted Astra.
  deps.readQuotas = dampedRates;
  const complex3d = (await governWorkers({ selectOnly: true, task: { summary: 'Sculpt hero model', needs3d: true } }, deps)).decision;
  assert.equal(complex3d.selected.id, OPUS_5_6);
  assert.equal(complex3d.selected.effort, 'max');

  // Fallback: when all flat-rate peers are unavailable, damped Codex remains eligible!
  deps.readQuotas = () => ({ codex: dampedRates().codex });
  const fallback = (await governWorkers({ selectOnly: true, task: { summary: 'Implement parser', fileCount: 5 } }, deps)).decision;
  assert.equal(fallback.action, 'worker');
  assert.equal(fallback.selected.id, SOL);
});

test('Helium-first policy defaults, migration and validation work cleanly', (t) => {
  const { configFile, env } = fixture(t);
  const defaults = defaultConfig();
  assert.equal(defaults.policy.preferHeliumWorkers, true);
  assert.equal(defaults.policy.heliumMinLeftPct, 15);
  assert.equal(defaults.policy.localOffloadThreshold, 3);

  // Legacy saved config without Helium-first policy fields inherits defaults cleanly.
  writeAtomicState(configFile, { policy: { hookMode: 'shadow' } });
  const migrated = readConfig(env);
  assert.equal(migrated.policy.preferHeliumWorkers, true);
  assert.equal(migrated.policy.heliumMinLeftPct, 15);

  // Boundary values 0 and 100 are valid; invalid values throw.
  assert.equal(normalizeConfig({ policy: { preferHeliumWorkers: false, heliumMinLeftPct: 0 } }).policy.heliumMinLeftPct, 0);
  assert.equal(normalizeConfig({ policy: { heliumMinLeftPct: 100 } }).policy.heliumMinLeftPct, 100);
  for (const invalid of [
    { preferHeliumWorkers: 'yes' },
    { heliumMinLeftPct: -1 },
    { heliumMinLeftPct: 101 },
    { heliumMinLeftPct: NaN }
  ]) {
    assert.throws(() => normalizeConfig({ policy: invalid }));
  }
});

test('Helium-first precedence beats Neon scorecard boost and higher peer runway across code, light and neon_coord while preserving strict failover and intensive 3D', async (t) => {
  const { deps } = fixture(t);
  const dayMs = 24 * 3_600_000;
  const at = deps.now();
  const makeBucket = (usedPercent, daysLeft) => ({ usedPercent, resetsAt: at + daysLeft * dayMs });

  const healthyAll = (geminiUsed = 50, geminiDays = 7) => ({
    codex: { session: makeBucket(5, 0.2), weekly: makeBucket(5, 1) },
    claude: { session: makeBucket(5, 0.2), weekly: makeBucket(5, 1), fableWeekly: makeBucket(5, 1) },
    antigravity: {
      buckets: [
        { id: 'gemini-5h', ...makeBucket(10, 0.2) },
        { id: 'gemini-weekly', ...makeBucket(geminiUsed, geminiDays) }
      ]
    },
    cursor: { status: 'ok', monthly: makeBucket(5, 30), buckets: [{ name: 'Cursor Models', ...makeBucket(5, 30) }] }
  });
  deps.readQuotas = () => healthyAll();
  deps.scorecard = {
    version: 1,
    generatedAt: new Date(at).toISOString(),
    minSamples: 5,
    byTier: [],
    byModel: [
      { tier: 'code', modelId: NEON, effort: 'high', commits: 20, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' },
      { tier: 'code', modelId: OPUS, effort: 'medium', commits: 20, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' },
      { tier: 'orchestrator', modelId: NEON, effort: 'high', commits: 20, qualityScore: 99, cleanFirstPassRatePct: 100, routingMultiplier: 1.15, routingSignal: 'boost' }
    ],
    models: []
  };

  // 1. Heavy coding picks Helium high even with 1.15x Neon boost and much higher Claude/Codex runway.
  const code = (await governWorkers({ selectOnly: true, task: { summary: 'Implement multi-file backend refactor', fileCount: 6 } }, deps)).decision;
  assert.equal(code.reason, 'tier_and_quota');
  assert.equal(code.selected.id, HELIUM);
  assert.equal(code.selected.effort, 'high');
  assert.equal(code.heliumPreferred, true);

  // 2. Light coding / bugfix / QA picks Helium high ahead of Sonnet and Hydrogen.
  const light = (await governWorkers({ selectOnly: true, task: { summary: 'Fix typo in docs', fileCount: 1 } }, deps)).decision;
  assert.equal(light.reason, 'tier_and_quota');
  assert.equal(light.selected.id, HELIUM);
  assert.equal(light.selected.effort, 'high');
  assert.equal(light.heliumPreferred, true);

  // 3. Worker coordination / research / planning (neon_coord) picks Helium high ahead of Neon.
  const coord = (await governWorkers({ selectOnly: true, task: { summary: 'Review multi-system architecture', isCoordination: true } }, deps)).decision;
  assert.equal(coord.tier, 'neon_coord');
  assert.equal(coord.reason, 'tier_and_quota');
  assert.equal(coord.selected.id, HELIUM);
  assert.equal(coord.selected.effort, 'high');
  assert.equal(coord.heliumPreferred, true);

  // 4. QA with --needs-3d ignores --needs-3d and routes to Helium high.
  const qa3d = (await governWorkers({ selectOnly: true, origin: 'qa', task: { summary: 'Verify shader lighting', needs3d: true } }, deps)).decision;
  assert.equal(qa3d.ignoredNeeds3dReason, 'qa_origin_ignored_needs_3d');
  assert.equal(qa3d.selected.id, HELIUM);
  assert.equal(qa3d.selected.effort, 'high');
  assert.equal(qa3d.heliumPreferred, true);

  // 5. Intensive 3D stays strictly on Opus 5.6 / Astra (never Helium).
  const complex3d = (await governWorkers({ selectOnly: true, origin: 'builder', task: { summary: 'Sculpt hero viewmodel', needs3d: true } }, deps)).decision;
  assert.equal(complex3d.tier, 'fable_complex');
  assert.ok([OPUS_5_6, ASTRA].includes(complex3d.selected.id));
  assert.notEqual(complex3d.selected.id, HELIUM);
  assert.equal(complex3d.heliumPreferred, false);

  // 6. Fast inference stays on DeepSeek Free when OpenCode is eligible, falling back to Helium high when unavailable.
  const fastFree = (await governWorkers({ selectOnly: true, task: { isFast: true } }, { ...deps, opencodeAvailable: true })).decision;
  assert.equal(fastFree.selected.id, DEEPSEEK_FREE);
  assert.equal(fastFree.heliumPreferred, false);
  const fastFallback = (await governWorkers({ selectOnly: true, task: { isFast: true } }, { ...deps, opencodeAvailable: false })).decision;
  assert.equal(fastFallback.selected.id, HELIUM);
  assert.equal(fastFallback.selected.effort, 'high');
  assert.equal(fastFallback.heliumPreferred, false);

  // Exact boundary: 15% Gemini effectiveLeftPct still triggers Helium-first.
  deps.readQuotas = () => healthyAll(85, 7);
  const atBoundary = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(atBoundary.selected.id, HELIUM);
  assert.equal(atBoundary.heliumPreferred, true);

  // 7a. Graceful failover below heliumMinLeftPct (14% left): Helium-first does not trigger;
  // OPUS (5.5) carries a 1.15x scorecard boost in this fixture so it outranks OPUS_5_6 (1.0x).
  deps.readQuotas = () => healthyAll(86, 7);
  const lowGeminiCode = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(lowGeminiCode.heliumPreferred, false);
  assert.notEqual(lowGeminiCode.selected.id, HELIUM);
  assert.equal(lowGeminiCode.selected.id, OPUS);

  const lowGeminiLight = (await governWorkers({ selectOnly: true, task: { summary: 'Update docs', fileCount: 1 } }, deps)).decision;
  assert.equal(lowGeminiLight.heliumPreferred, false);
  assert.equal(lowGeminiLight.selected.id, SONNET_5_6);

  const lowGeminiCoord = (await governWorkers({ selectOnly: true, task: { summary: 'Plan rollout', isCoordination: true } }, deps)).decision;
  assert.equal(lowGeminiCoord.heliumPreferred, false);
  assert.equal(lowGeminiCoord.selected.id, OPUS_5_6);

  // 7b. Graceful failover when Gemini is unavailable (e.g. remote mini without Antigravity).
  deps.readQuotas = () => {
    const r = healthyAll();
    delete r.antigravity;
    return r;
  };
  const noGeminiCode = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(noGeminiCode.heliumPreferred, false);
  assert.equal(noGeminiCode.selected.id, OPUS);

  // 7c. Graceful failover to Cursor Helium when only Cursor is available.
  deps.readQuotas = () => ({ cursor: healthyAll().cursor });
  const cursorOnly = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(cursorOnly.heliumPreferred, false);
  assert.equal(cursorOnly.selected.id, CURSOR_HELIUM);

  // 8. preferHeliumWorkers: false restores pure runway + scorecard competition.
  deps.readQuotas = () => healthyAll();
  deps.config = { policy: { preferHeliumWorkers: false } };
  const pureCompetition = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(pureCompetition.heliumPreferred, false);
  assert.equal(pureCompetition.selected.id, OPUS);

  // Explicit --override still works and never sets heliumPreferred.
  deps.config = { policy: { preferHeliumWorkers: true } };
  const overridden = (await governWorkers({ selectOnly: true, override: NEON + ':high', overrideReason: 'Need Neon for test' }, deps)).decision;
  assert.equal(overridden.reason, 'explicit_override');
  assert.equal(overridden.selected.id, NEON);
  assert.equal(overridden.heliumPreferred, false);
});

test('Claude Opus 5.6 and Sonnet 5.6 catalog entries, cursor variants, allowlists and 5.5 fallbacks work cleanly', async (t) => {
  const { deps, configFile, env } = fixture(t);
  assert.equal(OPUS_5_6, 'claude/claude-opus-5-6');
  assert.equal(SONNET_5_6, 'claude/claude-sonnet-5-6');
  assert.equal(OPUS, 'claude/claude-opus-5-5');
  assert.equal(SONNET, 'claude/claude-sonnet-5-5');

  const expectedEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(MODEL_POLICY[OPUS_5_6], {
    agent: 'claude', model: 'claude-opus-5-6', pool: 'claude', efforts: expectedEfforts, defaultEffort: 'high'
  });
  assert.deepEqual(MODEL_POLICY[SONNET_5_6], {
    agent: 'claude', model: 'claude-sonnet-5-6', pool: 'claude', efforts: expectedEfforts, defaultEffort: 'medium'
  });
  assert.deepEqual(MODEL_POLICY['cursor/claude-opus-5-6'], {
    agent: 'cursor', model: 'claude-opus-5-6', pool: 'cursor', efforts: expectedEfforts, defaultEffort: 'high'
  });
  assert.deepEqual(MODEL_POLICY['cursor/claude-sonnet-5-6'], {
    agent: 'cursor', model: 'claude-sonnet-5-6', pool: 'cursor', efforts: expectedEfforts, defaultEffort: 'high'
  });

  const defaults = defaultConfig();
  for (const id of [OPUS_5_6, SONNET_5_6, 'cursor/claude-opus-5-6', 'cursor/claude-sonnet-5-6']) {
    assert.deepEqual(defaults.policy.allowlistedOverrides[id], expectedEfforts);
    assert.equal(resolveOverride(id, defaults.policy.allowlistedOverrides).id, id);
  }

  writeAtomicState(configFile, { policy: { allowlistedOverrides: { [OPUS]: ['medium', 'high'] } } });
  const migrated = readConfig(env);
  for (const id of [OPUS_5_6, SONNET_5_6, 'cursor/claude-opus-5-6', 'cursor/claude-sonnet-5-6']) {
    assert.deepEqual(migrated.policy.allowlistedOverrides[id], expectedEfforts);
  }
  assert.deepEqual(migrated.policy.allowlistedOverrides[OPUS], ['medium', 'high']);

  // Fallback from 5.6 to 5.5 when 5.6 is paused.
  deps.readQuotas = () => ({ claude: rates().claude });
  deps.config = { policy: { pausedModels: [OPUS_5_6, SONNET_5_6] } };
  const codeFallback = (await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } }, deps)).decision;
  assert.equal(codeFallback.selected.id, OPUS);
  assert.equal(codeFallback.selected.effort, 'medium');
  const lightFallback = (await governWorkers({ selectOnly: true, task: { summary: 'Small doc fix', fileCount: 1 } }, deps)).decision;
  assert.equal(lightFallback.selected.id, SONNET);
  assert.equal(lightFallback.selected.effort, 'medium');
});
