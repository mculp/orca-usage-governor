import assert from 'node:assert/strict';
import test from 'node:test';
import { statSync, readFileSync } from 'node:fs';
import { defaultConfig, normalizeConfig, readConfig, saveConfig, writeAtomicState } from '../src/core/config.mjs';
import { ASTRA, DEEPSEEK_FREE, FABLE, HYDROGEN, NEON, OPUS, SONNET, SOL, LUNA, MODEL_POLICY } from '../src/core/catalog.mjs';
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
  assert.deepEqual(defaultConfig().policy.modelConcurrencyCaps, { [FABLE]: 1 });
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

test('default complex lanes use one Fable slot and Astra for the other lanes', async (t) => {
  const { deps } = fixture(t);
  const { decision } = await governWorkers({ task: { needs3d: true }, count: 3 }, deps);
  assert.deepEqual(decision.assignments.map(({ id, effort }) => [id, effort]),
    [[ASTRA, 'max'], [ASTRA, 'max'], [FABLE, 'max']]);
  assert.equal(decision.deferral, undefined);
});

for (const [name, policy] of Object.entries({
  paused: { pausedModels: [FABLE] },
  capped: { modelConcurrencyCaps: { [FABLE]: 0 } },
  redirected: { modelRedirects: redirect, pausedModels: [OPUS] },
  cappedTarget: { modelRedirects: redirect, modelConcurrencyCaps: { [OPUS]: 0 } }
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
    assert.deepEqual(decision.deferral.requiredModels, [FABLE, ASTRA]);
    assert.equal(decision.deferral.substituteAllowed, false);
    assert.equal(decision.deferral.autoRetry, false);
  });

test('complex deferral needs an authoritative cross-host cap count', async (t) => {
  const { deps } = fixture(t);
  deps.readWorkers = () => ({ workers: [], unavailableHosts: [peer] });
  assert.equal((await governWorkers({ task: { needs3d: true } }, deps)).decision.selected.id, ASTRA);
  assert.equal(
    (await governWorkers({ override: FABLE + ':max' }, deps)).decision.reason,
    'cross_host_state_unavailable'
  );
  assert.equal((await governWorkers({}, deps)).decision.selected.id, SONNET);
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
  assert.equal((await governWorkers(request, deps)).decision.selected.id, SONNET);
  assert.equal((await governWorkers({ ...request, preferRemote: true }, deps)).decision.selected.id, SONNET);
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
