import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ASTRA, FABLE, HELIUM, OPUS_5_6, SONNET_5_6 } from '../src/core/catalog.mjs';
import { defaultConfig, normalizeConfig } from '../src/core/config.mjs';
import { governWorkers } from '../src/core/governor.mjs';
import { evaluateLaunchHook } from '../src/core/launch-hook.mjs';
import { isModelDeniedByLock, matchRepoLock } from '../src/core/repo-locks.mjs';
import { sanitizePublicEvent, sanitizePublicSnapshot } from '../src/feed/public-filter.js';
import { callTool, select } from '../src/mcp/server.mjs';
import { runLauncher } from '../src/core/launcher.mjs';
import { fixture } from './fixtures.mjs';

const LOCKED_UUID = '00000000-0000-4000-8000-000000000001';
const UNLOCKED_UUID = '00000000-0000-4000-8000-000000000002';

function makeLock(overrides = {}) {
  return {
    id: 'strict-project-lock',
    enabled: true,
    matchRepos: ['locked-alpha', LOCKED_UUID],
    matchPathPrefixes: ['/tmp/example/locked-alpha', '/repos/foo'],
    allowedModels: [ASTRA],
    defaultModel: ASTRA,
    defaultEffort: 'max',
    denyProviders: ['claude', 'anthropic'],
    denyModelPatterns: ['claude/*', '*/claude-*', '*anthropic*'],
    bypassAbExperiments: true,
    bypassScriptTier: true,
    deferWhenUnavailable: true,
    reason: 'repo_policy_lock',
    ...overrides
  };
}

function makeRichRates(overrides = {}) {
  const resetsAt = Date.parse('2026-01-10T05:05:00Z');
  return {
    codex: {
      status: 'ok',
      session: { usedPercent: 10, resetsAt },
      weekly: { usedPercent: 20, resetsAt },
      ...overrides.codex
    },
    claude: {
      status: 'ok',
      session: { usedPercent: 5, resetsAt },
      weekly: { usedPercent: 10, resetsAt },
      fableWeekly: { usedPercent: 10, resetsAt },
      ...overrides.claude
    },
    antigravity: {
      status: 'ok',
      buckets: [
        { id: 'gemini-5h', usedPercent: 5, resetsAt },
        { id: 'gemini-weekly', usedPercent: 10, resetsAt },
        { id: '3p-5h', usedPercent: 5, resetsAt },
        { id: '3p-weekly', usedPercent: 10, resetsAt }
      ],
      ...overrides.antigravity
    },
    cursor: {
      status: 'ok',
      monthly: { usedPercent: 5, resetsAt },
      ...overrides.cursor
    }
  };
}

function makeLockedConfig(lockOverrides = {}, extraPolicy = {}) {
  return {
    hosts: { local: { maxConcurrent: 5 } },
    policy: {
      jevEnabled: false,
      preferHeliumWorkers: true,
      heliumMinLeftPct: 15,
      modelRedirects: {
        [FABLE]: { target: OPUS_5_6, effort: 'max', reason: 'fable_5_2_retired_use_opus_5_6' }
      },
      abExperiments: [
        {
          id: 'sonnet56-vs-helium-v1',
          enabled: true,
          arms: [`${SONNET_5_6}:medium`, `${HELIUM}:high`],
          tiers: ['gpt_routine'],
          autoApplyTiers: ['gpt_routine'],
          excludeOrigins: ['qa'],
          strategy: 'alternate',
          maxCodexWeeklyUsedPct: 80,
          minFableWeeklyLeftPct: 5,
          minClaudeWeeklyLeftPct: 0,
          minGeminiWeeklyLeftPct: 0
        },
        {
          id: 'opus56-vs-astra-v1',
          enabled: true,
          arms: [`${OPUS_5_6}:max`, `${ASTRA}:max`],
          tiers: ['fable_complex'],
          strategy: 'alternate',
          maxCodexWeeklyUsedPct: 80,
          minFableWeeklyLeftPct: 5,
          minClaudeWeeklyLeftPct: 0,
          minGeminiWeeklyLeftPct: 0
        }
      ],
      repoLocks: [makeLock(lockOverrides)],
      ...extraPolicy
    }
  };
}

test('config schema defaults repoLocks to [] and validates constraints strictly', () => {
  assert.deepEqual(defaultConfig().policy.repoLocks, []);
  const bare = normalizeConfig({});
  assert.deepEqual(bare.policy.repoLocks, []);

  // Minimal valid allowedModels-only lock sets defaults correctly.
  const minAllowed = normalizeConfig({
    policy: {
      repoLocks: [
        {
          id: 'allowed-only',
          matchRepos: ['strict-project'],
          allowedModels: [` ${ASTRA} `, ASTRA]
        }
      ]
    }
  }).policy.repoLocks[0];
  assert.equal(minAllowed.enabled, true);
  assert.deepEqual(minAllowed.allowedModels, [ASTRA]);
  assert.deepEqual(minAllowed.matchPathPrefixes, []);
  assert.deepEqual(minAllowed.denyProviders, []);
  assert.deepEqual(minAllowed.denyModelPatterns, []);
  assert.equal(minAllowed.bypassAbExperiments, true);
  assert.equal(minAllowed.bypassScriptTier, false);
  assert.equal(minAllowed.deferWhenUnavailable, true);
  assert.equal(minAllowed.reason, 'repo_policy_lock');

  // Minimal deny-only lock defaults bypassAbExperiments to false.
  const minDeny = normalizeConfig({
    policy: {
      repoLocks: [
        {
          id: 'deny-only',
          matchRepos: ['strict-project'],
          denyProviders: ['CLAUDE', 'Anthropic', 'claude']
        }
      ]
    }
  }).policy.repoLocks[0];
  assert.deepEqual(minDeny.denyProviders, ['claude', 'anthropic']);
  assert.equal(minDeny.bypassAbExperiments, false);

  // Invalid configurations must fail closed.
  const invalidRules = [
    // Missing constraint
    [{ id: 'empty', matchRepos: ['locked-alpha'] }],
    // Empty matchRepos
    [{ id: 'no-repo', matchRepos: [], allowedModels: [ASTRA] }],
    // Duplicate id
    [
      { id: 'dup', matchRepos: ['a'], allowedModels: [ASTRA] },
      { id: 'dup', matchRepos: ['b'], allowedModels: [ASTRA] }
    ],
    // defaultModel outside allowedModels
    [{ id: 'bad-default', matchRepos: ['a'], allowedModels: [ASTRA], defaultModel: HELIUM }],
    // defaultModel denied by denyProviders
    [{ id: 'denied-default', matchRepos: ['a'], denyProviders: ['anthropic'], defaultModel: OPUS_5_6 }],
    // defaultModel denied by denyModelPatterns
    [{ id: 'pattern-default', matchRepos: ['a'], denyModelPatterns: ['*opus*'], defaultModel: OPUS_5_6 }],
    // invalid effort for defaultModel
    [{ id: 'bad-effort', matchRepos: ['a'], allowedModels: [HELIUM], defaultModel: HELIUM, defaultEffort: 'xhigh' }],
    // unknown model
    [{ id: 'unknown-model', matchRepos: ['a'], allowedModels: ['fake/model'] }],
    // unknown key
    [{ id: 'extra-key', matchRepos: ['a'], allowedModels: [ASTRA], bogus: true }]
  ];
  for (const repoLocks of invalidRules) {
    assert.throws(() => normalizeConfig({ policy: { repoLocks } }), /Invalid governor configuration/);
  }
});

test('matchRepoLock matches slugs, UUIDs, worktree selectors, basenames, /workspaces/ segments and boundary-safe prefixes', () => {
  const policy = { repoLocks: [makeLock()] };

  // Positive matches
  assert.equal(matchRepoLock(policy, { repo: 'locked-alpha' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { repo: 'LOCKED-ALPHA' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { repo: LOCKED_UUID })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { repo: `id:${LOCKED_UUID}` })?.id, 'strict-project-lock');
  assert.equal(
    matchRepoLock(policy, { worktree: `id:${LOCKED_UUID}::/some/other/path` })?.id,
    'strict-project-lock'
  );
  assert.equal(matchRepoLock(policy, { repo: '/other/root/locked-alpha' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { worktreePath: '/tmp/example/locked-alpha' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { cwd: '/tmp/example/locked-alpha/src/app' })?.id, 'strict-project-lock');
  assert.equal(
    matchRepoLock(policy, { cwd: '/opt/orca/workspaces/locked-alpha/feat-branch' })?.id,
    'strict-project-lock'
  );
  assert.equal(matchRepoLock(policy, { cwd: '/repos/foo' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { cwd: '/repos/foo/nested' })?.id, 'strict-project-lock');
  assert.equal(matchRepoLock(policy, { projectPath: '/repos/foo/sub' })?.id, 'strict-project-lock');

  // Negative / boundary-safety checks
  assert.equal(matchRepoLock(policy, { repo: 'locked-alpha-2' }), null);
  assert.equal(matchRepoLock(policy, { cwd: '/tmp/example/locked-alpha-2' }), null);
  assert.equal(matchRepoLock(policy, { cwd: '/opt/orca/workspaces/locked-alpha-2/feat' }), null);
  assert.equal(matchRepoLock(policy, { cwd: '/repos/foobar' }), null);
  assert.equal(matchRepoLock(policy, { cwd: '/repos/foobar/src' }), null);
  assert.equal(matchRepoLock(policy, { repo: `id:${UNLOCKED_UUID}` }), null);
  assert.equal(matchRepoLock({ repoLocks: [makeLock({ enabled: false })] }, { repo: 'locked-alpha' }), null);
});

test('isModelDeniedByLock covers anthropic/claude families, globs, bare agents, and allowedModels', () => {
  const lock = makeLock();
  for (const [modelId, agentHint] of [
    ['claude/claude-opus-5-6', 'claude'],
    ['claude/claude-sonnet-5-6', 'claude'],
    ['claude/claude-haiku-5-5', 'claude'],
    ['claude/claude-fable-5-2', 'claude'],
    ['cursor/claude-opus-5-6', 'cursor'],
    ['cursor/claude-fable-5-2', 'cursor'],
    ['antigravity/claude-opus-5-5', 'antigravity'],
    ['custom/fable-preview', 'custom'],
    ['custom/opus-next', 'custom'],
    ['custom/sonnet-next', 'custom'],
    ['custom/haiku-next', 'custom'],
    ['custom/anthropic-test', 'custom'],
    [null, 'claude'],
    ['', 'anthropic'],
    [null, 'antigravity'],
    [HELIUM, 'antigravity']
  ]) {
    assert.equal(isModelDeniedByLock(lock, modelId, agentHint), true, `expected denied: ${modelId} / ${agentHint}`);
  }
  assert.equal(isModelDeniedByLock(lock, ASTRA, 'codex'), false);
  assert.equal(isModelDeniedByLock(lock, `${ASTRA}:max`, 'codex'), false);
  assert.equal(isModelDeniedByLock(lock, null, 'codex'), false);

  // Deny-only with just denyProviders: ['anthropic'] still blocks Claude quota pool & bare agent
  const anthropicOnly = { enabled: true, denyProviders: ['anthropic'], denyModelPatterns: [], allowedModels: [] };
  assert.equal(isModelDeniedByLock(anthropicOnly, 'claude/claude-opus-5-6'), true);
  assert.equal(isModelDeniedByLock(anthropicOnly, 'cursor/claude-sonnet-5-6'), true);
  assert.equal(isModelDeniedByLock(anthropicOnly, null, 'claude'), true);
  assert.equal(isModelDeniedByLock(anthropicOnly, null, 'anthropic'), true);
  assert.equal(isModelDeniedByLock(anthropicOnly, ASTRA, 'codex'), false);
});

test('locked repo routes every tier, --fast, --needs-3d, origin=qa, scriptable, and active A/B to codex/gpt-6.3-astra:max', async (t) => {
  const f = fixture(t);
  const config = makeLockedConfig();
  const baseDeps = { ...f.deps, config, readQuotas: makeRichRates };

  const cases = [
    { label: 'default coding', task: { summary: 'Add validation helper' } },
    { label: 'multi-file coding', task: { summary: 'Refactor parser modules', fileCount: 6 } },
    { label: 'needs 3d', task: { summary: 'Hero weapon shader sculpting', needs3d: true } },
    { label: 'fast flag', fast: true, tier: 'fast_inference', task: { summary: 'Quick summary blurb', isFast: true } },
    { label: 'origin qa', origin: 'qa', task: { kind: 'qa', summary: 'Verify button state' } },
    { label: 'short script summary (bypassScriptTier)', task: { summary: 'git status' } },
    { label: 'explicit isScriptable (bypassScriptTier)', task: { summary: 'Run tests', isScriptable: true } },
    { label: 'explicit abTest + lane', abTest: true, abLane: 'shader', task: { summary: 'Shader pass' } },
    { label: 'explicit experiment', abExperimentId: 'sonnet56-vs-helium-v1', task: { summary: 'Implement card' } }
  ];

  for (const entry of cases) {
    const { decision } = await governWorkers(
      { repo: 'locked-alpha', selectOnly: true, ...entry },
      baseDeps
    );
    assert.equal(decision.launchAllowed, true, entry.label);
    assert.equal(decision.selected?.id, ASTRA, entry.label);
    assert.equal(decision.selected?.effort, 'max', entry.label);
    assert.equal(decision.abExperiment, undefined, `${entry.label}: must bypass A/B`);
    assert.equal(decision.repoLock?.id, 'strict-project-lock', entry.label);
    assert.equal(decision.repoLock?.enforced, true, entry.label);
    assert.ok(!JSON.stringify(decision.repoLock).includes('/tmp/example'), 'must not leak raw path');
  }
});

test('explicit overrides for denied or non-allowed models are hard-blocked (including redirect interaction)', async (t) => {
  const f = fixture(t);
  // Even if Fable redirects directly to Astra, the raw requested override MUST still be blocked.
  const config = makeLockedConfig(
    {},
    {
      modelRedirects: {
        [FABLE]: { target: ASTRA, effort: 'max', reason: 'redirect_to_allowed' },
        'codex/gpt-6-luna': { target: OPUS_5_6, effort: 'max', reason: 'redirect_to_denied' }
      }
    }
  );
  const deps = { ...f.deps, config, readQuotas: makeRichRates };

  for (const override of [
    'claude/claude-opus-5-6',
    'claude/claude-sonnet-5-6',
    'claude/claude-haiku-5-5',
    'claude/claude-fable-5-2',
    'cursor/claude-opus-5-6',
    'antigravity/gemini-helium',
    'codex/gpt-6-luna' // allowed model? No, outside allowedModels AND redirects to denied Opus
  ]) {
    const { decision } = await governWorkers(
      { repo: 'locked-alpha', override, selectOnly: true, task: { summary: 'Test override' } },
      deps
    );
    assert.equal(decision.launchAllowed, false, override);
    assert.equal(decision.selected, null, override);
    assert.equal(decision.action, 'policy_blocked', override);
    assert.equal(decision.reason, 'repo_lock_model_denied', override);
    assert.equal(decision.repoLock?.matched, true, override);
    assert.equal(decision.repoLock?.blocked, true, override);
  }

  // Allowed override (with valid custom effort) succeeds.
  const ok = await governWorkers(
    { repo: 'locked-alpha', override: `${ASTRA}:high`, selectOnly: true, task: { summary: 'Allowed override' } },
    deps
  );
  assert.equal(ok.decision.launchAllowed, true);
  assert.equal(ok.decision.selected?.id, ASTRA);
  assert.equal(ok.decision.selected?.effort, 'high');

  // Deny-only lock blocks a non-denied model whose redirect target IS denied.
  const denyOnlyConfig = makeLockedConfig(
    { allowedModels: [], defaultModel: null, defaultEffort: null },
    {
      modelRedirects: {
        'codex/gpt-6-luna': { target: OPUS_5_6, effort: 'max', reason: 'redirect_to_denied' }
      }
    }
  );
  const redirectedDenied = await governWorkers(
    { repo: 'locked-alpha', override: 'codex/gpt-6-luna', selectOnly: true, task: { summary: 'Redirect check' } },
    { ...f.deps, config: denyOnlyConfig, readQuotas: makeRichRates }
  );
  assert.equal(redirectedDenied.decision.launchAllowed, false);
  assert.equal(redirectedDenied.decision.action, 'policy_blocked');
  assert.equal(redirectedDenied.decision.reason, 'repo_lock_model_denied');
});

test('concurrency cap and exhausted Codex quota hard-defer with zero fallback to Anthropic or Helium', async (t) => {
  const f = fixture(t);
  const config = makeLockedConfig({}, { modelConcurrencyCaps: { [ASTRA]: 1, [OPUS_5_6]: 3 } });

  // Concurrency cap occupied -> hard defer (cap_blocked / repo_lock_model_concurrency_cap).
  const capRes = await governWorkers(
    { repo: 'locked-alpha', selectOnly: true, task: { summary: 'Build feature' } },
    {
      ...f.deps,
      config,
      readQuotas: makeRichRates,
      readWorkers: () => [
        { state: 'running', agent: 'codex', model: 'gpt-6.3-astra', workspace: { id: 'other::/other' } }
      ]
    }
  );
  assert.equal(capRes.decision.launchAllowed, false);
  assert.equal(capRes.decision.selected, null);
  assert.equal(capRes.decision.action, 'cap_blocked');
  assert.equal(capRes.decision.reason, 'repo_lock_model_concurrency_cap');
  assert.equal(capRes.decision.deferral?.substituteAllowed, false);

  // Paid overage Codex >= 90% weekly -> hard defer (quota_blocked / repo_lock_quota_unavailable).
  const quotaRes = await governWorkers(
    { repo: 'locked-alpha', selectOnly: true, task: { summary: 'Build feature' } },
    {
      ...f.deps,
      config,
      readQuotas: () =>
        makeRichRates({
          codex: {
            status: 'ok',
            extraUsage: { enabled: true },
            session: { usedPercent: 10 },
            weekly: { usedPercent: 92 }
          }
        })
    }
  );
  assert.equal(quotaRes.decision.launchAllowed, false);
  assert.equal(quotaRes.decision.selected, null);
  assert.equal(quotaRes.decision.action, 'quota_blocked');
  assert.equal(quotaRes.decision.reason, 'repo_lock_quota_unavailable');
  assert.equal(quotaRes.decision.deferral?.substituteAllowed, false);

  // Soft paidUsage burn-pace damper (usedPct 60% early in week, still < 90%) MUST NOT block Astra.
  const paceRes = await governWorkers(
    { repo: 'locked-alpha', selectOnly: true, task: { summary: 'Build feature' } },
    {
      ...f.deps,
      config,
      readQuotas: () =>
        makeRichRates({
          codex: {
            status: 'ok',
            extraUsage: { enabled: true },
            session: { usedPercent: 15, resetsAt: Date.parse('2026-01-03T10:05:00Z') },
            weekly: { usedPercent: 65, resetsAt: Date.parse('2026-01-09T05:05:00Z') }
          }
        })
    }
  );
  assert.equal(paceRes.decision.launchAllowed, true);
  assert.equal(paceRes.decision.selected?.id, ASTRA);
  assert.equal(paceRes.decision.selected?.effort, 'max');
});

test('unlocked repos continue normal routing and A/B experiments unaffected', async (t) => {
  const f = fixture(t);
  const config = makeLockedConfig();
  const { decision } = await governWorkers(
    { repo: 'unrelated-beta', selectOnly: true, task: { summary: 'Update README docs' } },
    { ...f.deps, config, readQuotas: makeRichRates }
  );
  assert.equal(decision.launchAllowed, true);
  assert.equal(decision.repoLock, undefined);
  assert.equal(decision.abExperiment?.id, 'sonnet56-vs-helium-v1');
  assert.ok([SONNET_5_6, HELIUM].includes(decision.selected?.id));
});

test('CLI select, launcher, and MCP forward repo, worktree, and cwd into lock evaluation', async (t) => {
  const f = fixture(t);
  const config = makeLockedConfig();
  const deps = { ...f.deps, config, readQuotas: makeRichRates };

  // select with --cwd matching lock path prefix
  const cliCwd = await select(
    ['--cwd', '/tmp/example/locked-alpha/sub', '--summary', 'Implement fix', '--log-file', f.logFile],
    deps
  );
  assert.equal(cliCwd.launchAllowed, true);
  assert.equal(cliCwd.selected?.id, ASTRA);
  assert.equal(cliCwd.selected?.effort, 'max');
  const logged = JSON.parse(readFileSync(f.logFile, 'utf8').trim());
  assert.deepEqual(logged.repoLock, { id: 'strict-project-lock', reason: 'repo_policy_lock', enforced: true });
  assert.ok(!JSON.stringify(logged).includes('/tmp/example/locked-alpha'));

  // select with --worktree id:<uuid>::<path>
  const cliWt = await select(
    ['--worktree', `id:${LOCKED_UUID}::/some/wt`, '--override', 'claude/claude-opus-5-6', '--summary', 'Fix', '--log-file', f.logFile],
    deps
  );
  assert.equal(cliWt.launchAllowed, false);
  assert.equal(cliWt.action, 'policy_blocked');

  // launcher with --repo (creation flags require a new worktree)
  const launchRes = await runLauncher(
    ['--repo', 'locked-alpha', '--worktree', 'new-child', '--spec', 'Do task', '--dry-run', '--log-file', f.logFile],
    deps
  );
  assert.equal(launchRes.exitCode, 0);
  assert.equal(launchRes.result.selected?.id, ASTRA);
  assert.equal(launchRes.result.selected?.effort, 'max');

  // MCP governor_select and governor_launch forward cwd
  const mcpSelect = await callTool('governor_select', { cwd: '/tmp/example/locked-alpha', summary: 'Do task' }, deps);
  assert.equal(mcpSelect.launchAllowed, true);
  assert.equal(mcpSelect.selected?.id, ASTRA);

  const mcpLaunchBlocked = await callTool(
    'governor_launch',
    { kind: 'worker', cwd: '/tmp/example/locked-alpha', spec: 'Do task', override: 'claude/claude-sonnet-5-6', dryRun: true },
    deps
  );
  assert.equal(mcpLaunchBlocked.launchAllowed, false);
  assert.equal(mcpLaunchBlocked.action, 'policy_blocked');
  assert.equal(mcpLaunchBlocked.reason, 'repo_lock_model_denied');
});

test('evaluateLaunchHook enforces repoLocks and never leaks into public snapshots or events', () => {
  const policy = { hookMode: 'enforce', repoLocks: [makeLock()] };
  const workspaceHost = { id: `${LOCKED_UUID}::/tmp/example/locked-alpha`, hostId: 'local', path: '/tmp/example/locked-alpha', projectId: LOCKED_UUID, name: 'locked-alpha' };

  const blockedBare = evaluateLaunchHook({
    event: { agent: 'claude', workspaceId: workspaceHost.id, command: 'claude', env: {} },
    policy,
    workspaceHost
  });
  assert.equal(blockedBare.action, 'deny');
  assert.match(blockedBare.reason, /strict-project-lock/);
  assert.match(blockedBare.reason, /codex\/gpt-6\.3-astra/);

  const allowed = evaluateLaunchHook({
    event: { agent: 'codex', workspaceId: workspaceHost.id, command: "'codex' '--model' 'gpt-6.3-astra' '--effort' 'max'", env: {} },
    policy,
    workspaceHost
  });
  assert.equal(allowed.action, 'pass');

  // Public snapshot and event sanitization exclude repoLocks and locked identifiers completely.
  const rawSnapshot = {
    generatedAt: '2026-01-03T05:05:00Z',
    trackingStartedAt: '2026-01-01T00:00:00Z',
    revision: 1,
    hosts: [{ id: 'local', label: 'local', online: true }],
    projects: [{ key: 'local:locked-alpha', name: 'locked-alpha', displayName: 'locked-alpha' }],
    commits: [],
    repoLocks: [makeLock()],
    policy: { repoLocks: [makeLock()] }
  };
  const pubSnap = sanitizePublicSnapshot(rawSnapshot, {
    publicProjects: ['github:example/public-app'],
    candidateProjects: ['locked-alpha', LOCKED_UUID],
    now: Date.parse('2026-01-03T05:05:00Z')
  });
  const text = JSON.stringify(pubSnap);
  assert.equal(pubSnap.repoLocks, undefined);
  assert.equal(pubSnap.policy, undefined);
  assert.ok(!text.includes('strict-project-lock'));
  assert.ok(!text.includes('locked-alpha'));
  assert.ok(!text.includes(LOCKED_UUID));

  const pubEvent = sanitizePublicEvent(
    { type: 'snapshot', data: rawSnapshot },
    { publicProjects: ['github:example/public-app'], candidateProjects: ['locked-alpha', LOCKED_UUID] }
  );
  assert.ok(!JSON.stringify(pubEvent).includes('repoLocks'));
  assert.ok(!JSON.stringify(pubEvent).includes('locked-alpha'));
});
