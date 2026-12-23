import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ASTRA, DEEPSEEK_FREE, FABLE, HELIUM, OPUS, OPUS_5_6, SOL, SONNET_5_6 } from '../src/core/catalog.mjs';
import { abTestDefaults, defaultConfig, normalizeConfig } from '../src/core/config.mjs';
import { governWorkers } from '../src/core/governor.mjs';
import { runLauncher } from '../src/core/launcher.mjs';
import {
  abExperimentsFile,
  buildAbReport,
  formatAbReport,
  getAbStatus,
  recordAbLaunch,
  recordAbOutcome,
  runAb
} from '../src/core/ab-test.mjs';
import { startFeedServer } from '../src/feed/server.js';
import { sanitizePublicEvent, sanitizePublicSnapshot } from '../src/feed/public-filter.js';
import { callTool, select } from '../src/mcp/server.mjs';
import { fixture } from './fixtures.mjs';

const bin = fileURLToPath(new URL('../bin/orca-governor.mjs', import.meta.url));
const dayMs = 24 * 3_600_000;

function makeBucket(at, usedPercent, daysLeft) {
  return { usedPercent, resetsAt: at + daysLeft * dayMs };
}

function dampedHealthyRates(at, { codexWeeklyUsed = 42, claudeWeeklyUsed = 50, fableWeeklyUsed = 69, geminiWeeklyUsed = 30 } = {}) {
  return {
    codex: {
      extraUsage: { enabled: true },
      session: makeBucket(at, 10, 0.15),
      weekly: makeBucket(at, codexWeeklyUsed, 6.5)
    },
    claude: {
      session: makeBucket(at, 15, 0.15),
      weekly: makeBucket(at, claudeWeeklyUsed, 3.3),
      fableWeekly: makeBucket(at, fableWeeklyUsed, 3.3)
    },
    antigravity: {
      buckets: [
        { id: 'gemini-5h', ...makeBucket(at, 10, 0.15) },
        { id: 'gemini-weekly', ...makeBucket(at, geminiWeeklyUsed, 3.0) }
      ]
    }
  };
}

function abConfig(patch = {}) {
  return {
    policy: {
      jevEnabled: false,
      abTest: {
        ...abTestDefaults,
        arms: [`${ASTRA}:max`, `${OPUS_5_6}:max`],
        tiers: [...abTestDefaults.tiers],
        enabled: true,
        ...patch
      }
    }
  };
}

test('policy.abTest defaults disabled and validates all schema bounds strictly', () => {
  const defaults = defaultConfig();
  assert.deepEqual(defaults.policy.abTest, {
    enabled: false,
    id: 'opus56-vs-astra-v1',
    arms: [`${OPUS_5_6}:max`, `${ASTRA}:max`],
    tiers: ['fable_complex'],
    strategy: 'alternate',
    maxCodexWeeklyUsedPct: 80,
    minFableWeeklyLeftPct: 5,
    lanePrimaryArms: {},
    abLanes: [],
    defaultArm: null
  });

  // Valid partial override merges cleanly and normalizes lane slugs.
  const enabled = normalizeConfig({
    policy: {
      abTest: {
        enabled: true,
        maxCodexWeeklyUsedPct: 90,
        lanePrimaryArms: { ' 3D ': `${ASTRA}:max`, Fighter_Mesh: `${ASTRA}:max` },
        abLanes: [' Shader ', 'ARCHITECTURE', 'visual'],
        defaultArm: `${ASTRA}:max`
      }
    }
  });
  assert.equal(enabled.policy.abTest.enabled, true);
  assert.equal(enabled.policy.abTest.maxCodexWeeklyUsedPct, 90);
  assert.equal(enabled.policy.abTest.minFableWeeklyLeftPct, 5);
  assert.deepEqual(enabled.policy.abTest.lanePrimaryArms, {
    '3d': `${ASTRA}:max`,
    fighter_mesh: `${ASTRA}:max`
  });
  assert.deepEqual(enabled.policy.abTest.abLanes, ['shader', 'architecture', 'visual']);
  assert.equal(enabled.policy.abTest.defaultArm, `${ASTRA}:max`);

  // Invalid configurations throw.
  for (const invalid of [
    { enabled: 'yes' },
    { id: 'bad/id with spaces' },
    { strategy: 'random' },
    { arms: [`${ASTRA}:max`] },
    { arms: [`${ASTRA}:max`, `${ASTRA}:max`] },
    { arms: ['not-a-model:max', `${FABLE}:max`] },
    { arms: [`${ASTRA}:invented`, `${FABLE}:max`] },
    { tiers: [] },
    { tiers: ['unknown_tier'] },
    { maxCodexWeeklyUsedPct: 9 },
    { maxCodexWeeklyUsedPct: 91 },
    { maxCodexWeeklyUsedPct: NaN },
    { minFableWeeklyLeftPct: -1 },
    { minFableWeeklyLeftPct: 101 },
    { lanePrimaryArms: 'bad' },
    { lanePrimaryArms: { 'bad/lane': `${ASTRA}:max` } },
    { lanePrimaryArms: { '3d': `${ASTRA}:max`, '3D': `${FABLE}:max` } },
    { lanePrimaryArms: { '3d': 'not-a-model:max' } },
    { lanePrimaryArms: { '3d': `${ASTRA}:invented` } },
    { lanePrimaryArms: { '3d': 42 } },
    { abLanes: 'shader' },
    { abLanes: ['bad lane'] },
    { abLanes: ['shader', 'SHADER'] },
    { defaultArm: 'not-a-model:max' },
    { defaultArm: `${ASTRA}:invented` },
    { defaultArm: 123 },
    { unknownField: true }
  ]) {
    assert.throws(() => normalizeConfig({ policy: { abTest: invalid } }), /Invalid governor configuration/);
  }
});

test('abTest alternates 50/50 on fable_complex and bypasses Codex burn-pace damper', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = abConfig();
  deps.readQuotas = () => dampedHealthyRates(at);

  // Launch 1: counts tied (0/0) -> picks arms[0] = Astra max despite burn-pace damper x0.42!
  const first = await runLauncher(
    ['--launch', '--needs-3d', '--ab-lane', '3d', '--ab-pair', 'pair-01', '--summary', 'Sculpt hero mesh', '--spec', 'Spec 1', '--dedup-key', 'ab-run-1'],
    deps
  );
  assert.equal(first.result.action, 'launched');
  assert.equal(first.result.selected.id, ASTRA);
  assert.equal(first.result.selected.effort, 'max');
  assert.equal(first.result.abExperiment.arm, `${ASTRA}:max`);
  assert.equal(first.result.abExperiment.fallbackReason, null);
  assert.equal(first.result.abExperiment.mode, 'auto');
  assert.equal(first.result.abExperiment.lane, '3d');
  assert.equal(first.result.abExperiment.pairKey, 'pair-01');
  assert.equal(first.result.abLaunchWritten, true);

  // Verify ledger file mode 0600 and sanitized fields.
  const ledger = abExperimentsFile({}, env);
  assert.equal(statSync(ledger).mode & 0o777, 0o600);
  const raw = readFileSync(ledger, 'utf8');
  assert.ok(!raw.includes('Spec 1'));
  assert.ok(!raw.includes('Sculpt hero mesh'));

  // Launch 2: Astra has 1, Opus 5.6 has 0 -> picks Opus 5.6 max!
  deps.now = () => at + 500;
  deps.exec = (_, args) => {
    if (args[0] === 'orchestration') return JSON.stringify({ ok: true, result: { state: 'ready', dispatchId: 'ctx_ab_2', terminal: 'pane' } });
    return JSON.stringify({ ok: true, result: {} });
  };
  const second = await runLauncher(
    ['--launch', '--needs-3d', '--ab-lane', '3d', '--ab-pair', 'pair-01', '--summary', 'Rig character arms', '--spec', 'Spec 2', '--dedup-key', 'ab-run-2'],
    deps
  );
  assert.equal(second.result.action, 'launched');
  assert.equal(second.result.selected.id, OPUS_5_6);
  assert.equal(second.result.selected.effort, 'max');
  assert.equal(second.result.abExperiment.arm, `${OPUS_5_6}:max`);
  assert.equal(second.result.abExperiment.fallbackReason, null);

  // Launch 3: after prior Astra/Opus 5.6 leases expire, tied (1/1) with lastArm=Opus 5.6 -> alternates back to Astra max!
  const tick = at + 4 * 3_600_000;
  deps.now = () => tick;
  deps.readQuotas = () => dampedHealthyRates(tick);
  deps.exec = (_, args) => {
    if (args[0] === 'orchestration') return JSON.stringify({ ok: true, result: { state: 'ready', dispatchId: 'ctx_ab_3', terminal: 'pane' } });
    return JSON.stringify({ ok: true, result: {} });
  };
  const third = await runLauncher(
    ['--launch', '--needs-3d', '--ab-lane', 'shader', '--summary', 'Tune water shader', '--spec', 'Spec 3', '--dedup-key', 'ab-run-3'],
    deps
  );
  assert.equal(third.result.action, 'launched');
  assert.equal(third.result.selected.id, ASTRA);
  assert.equal(third.result.abExperiment.counts[`${ASTRA}:max`], 1);
  assert.equal(third.result.abExperiment.counts[`${OPUS_5_6}:max`], 1);
});

test('explicit --ab-test opts architecture tasks in while normal lanes stay 100% on Helium', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  // Even with abTest.enabled=false, explicit --ab-test opts in while normal lanes stay on Helium.
  deps.config = abConfig({ enabled: false });
  deps.readQuotas = () => dampedHealthyRates(at);

  const optedIn = (
    await governWorkers(
      { selectOnly: true, abTest: true, abLane: 'architecture', abPair: 'arch-01', task: { summary: 'Heavy architecture refactor', fileCount: 6 } },
      deps
    )
  ).decision;
  assert.equal(optedIn.selected.id, ASTRA);
  assert.equal(optedIn.selected.effort, 'max');
  assert.equal(optedIn.abExperiment.mode, 'explicit');
  assert.equal(optedIn.abExperiment.lane, 'architecture');
  assert.equal(optedIn.abExperiment.pairKey, 'arch-01');
  assert.equal(optedIn.heliumPreferred, false);

  // Normal coding, light, coordination, and QA lanes without --ab-test / --needs-3d stay 100% Helium.
  for (const request of [
    { selectOnly: true, task: { summary: 'Implement module', fileCount: 5 } },
    { selectOnly: true, task: { summary: 'Fix small typo', fileCount: 1 } },
    { selectOnly: true, task: { summary: 'Plan rollout', isCoordination: true } },
    { selectOnly: true, origin: 'qa', task: { summary: 'Run verification pass', fileCount: 3 } }
  ]) {
    const decision = (await governWorkers(request, deps)).decision;
    assert.equal(decision.selected.id, HELIUM);
    assert.equal(decision.selected.effort, 'high');
    assert.equal(decision.heliumPreferred, true);
    assert.equal(decision.abExperiment, undefined);
  }

  // --no-ab-test opts a single fable_complex request out of A/B even when abTest.enabled=true.
  deps.config = abConfig({ enabled: true });
  const optedOut = (
    await governWorkers({ selectOnly: true, noAbTest: true, task: { summary: 'Sculpt prop', needs3d: true } }, deps)
  ).decision;
  assert.equal(optedOut.abExperiment, undefined);
  // Without A/B damper bypass, Opus 5.6 beats damped Codex Astra!
  assert.equal(optedOut.selected.id, OPUS_5_6);

  // Dry-run / select NEVER wrote to ab-experiments.jsonl.
  assert.equal(existsSync(abExperimentsFile({}, env)), false);
});

test('hard guardrails are never bypassed by A/B: QA, override, concurrency cap, Codex 80% cap, Claude 5% floor', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = abConfig({ enabled: true, minClaudeWeeklyLeftPct: 5 });
  deps.config.policy.modelConcurrencyCaps = { [OPUS_5_6]: 1 };
  deps.readQuotas = () => dampedHealthyRates(at);

  // 1. QA origin with --needs-3d AND --ab-test NEVER enters A/B or fable_complex.
  const qaBlocked = (
    await governWorkers(
      { selectOnly: true, origin: 'qa', abTest: true, task: { summary: 'Check 3D lighting', needs3d: true } },
      deps
    )
  ).decision;
  assert.equal(qaBlocked.selected.id, HELIUM);
  assert.equal(qaBlocked.ignoredNeeds3dReason, 'qa_origin_ignored_needs_3d');
  assert.equal(qaBlocked.ignoredAbTestReason, 'qa_origin_ignored_ab_test');
  assert.equal(qaBlocked.abExperiment, undefined);

  // 2. Explicit --override always takes precedence over A/B.
  const overridden = (
    await governWorkers({ selectOnly: true, abTest: true, override: `${OPUS}:high`, task: { needs3d: true } }, deps)
  ).decision;
  assert.equal(overridden.selected.id, OPUS);
  assert.equal(overridden.selected.effort, 'high');
  assert.equal(overridden.reason, 'explicit_override');
  assert.equal(overridden.abExperiment, undefined);

  // 3. Astra concurrency cap 1 blocks second Astra and falls over to Opus 5.6.
  deps.readWorkers = () => [
    { dispatchId: 'ctx_astra_busy', taskId: 'task_a', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' }
  ];
  const astraCapped = (await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps)).decision;
  assert.equal(astraCapped.selected.id, OPUS_5_6);
  assert.equal(astraCapped.abExperiment.arm, `${OPUS_5_6}:max`);
  assert.equal(astraCapped.abExperiment.fallbackReason, 'arm_concurrency_capped');

  // Opus 5.6 concurrency cap 1 blocks Opus 5.6 when it is next in line and falls over to Astra.
  recordAbLaunch({ experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, decisionId: 'dec_1', dispatchId: 'ctx_1' }, { env, now: deps.now });
  deps.readWorkers = () => [
    { dispatchId: 'ctx_fable_busy', taskId: 'task_f', agent: 'claude', model: 'claude-opus-5-6', state: 'running', workspace: '/other' }
  ];
  const opusCapped = (await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps)).decision;
  assert.equal(opusCapped.selected.id, ASTRA);
  assert.equal(opusCapped.abExperiment.arm, `${ASTRA}:max`);
  assert.equal(opusCapped.abExperiment.fallbackReason, 'arm_concurrency_capped');

  // 4. Codex above maxCodexWeeklyUsedPct (81% used) stops assigning Astra and falls over to Opus 5.6.
  deps.readWorkers = () => [];
  deps.readQuotas = () => dampedHealthyRates(at, { codexWeeklyUsed: 81 });
  const codexGuarded = (
    await governWorkers({ selectOnly: true, task: { needs3d: true } }, { ...deps, abLaunches: [] })
  ).decision;
  assert.equal(codexGuarded.selected.id, OPUS_5_6);
  assert.equal(codexGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  // 5. Opus 5.6 below minOpus 5.6WeeklyLeftPct (4% left = 96% used, or 95.5% used -> 4.5% left) stops assigning Opus 5.6 and falls over to Astra.
  deps.readQuotas = () => dampedHealthyRates(at, { codexWeeklyUsed: 40, claudeWeeklyUsed: 96 });
  const claudeGuarded = (await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps)).decision;
  assert.equal(claudeGuarded.selected.id, ASTRA);
  assert.equal(claudeGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  // 6. Both arms blocked -> strictly defers with no substitute.
  deps.readQuotas = () => dampedHealthyRates(at, { codexWeeklyUsed: 85, claudeWeeklyUsed: 96 });
  const bothBlocked = (await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps)).decision;
  assert.equal(bothBlocked.action, 'deferred');
  assert.equal(bothBlocked.selected, null);
  assert.equal(bothBlocked.deferral.substituteAllowed, false);
  assert.equal(bothBlocked.deferral.autoRetry, false);
  assert.deepEqual(bothBlocked.deferral.requiredModels, [ASTRA, OPUS_5_6]);
});

test('dry-run and select never write to ab-experiments.jsonl', async (t) => {
  const { deps, env } = fixture(t);
  deps.config = abConfig({ enabled: true });
  deps.readQuotas = () => dampedHealthyRates(deps.now());

  const dry = await runLauncher(
    ['--dry-run', '--needs-3d', '--ab-lane', '3d', '--summary', 'Sculpt hero mesh', '--spec', 'Dry spec'],
    deps
  );
  assert.equal(dry.result.launchExecuted, false);
  assert.equal(dry.result.abExperiment.arm, `${ASTRA}:max`);
  assert.equal(existsSync(abExperimentsFile({}, env)), false);

  const selected = await select(['--needs-3d', '--summary', 'Sculpt hero mesh'], deps);
  assert.equal(selected.abExperiment.arm, `${ASTRA}:max`);
  assert.equal(existsSync(abExperimentsFile({}, env)), false);
});

test('ab record, report, provenance join, paired comparisons and recommendations work end to end', async (t) => {
  const { env, config: baseConfig } = fixture(t);
  const config = { ...baseConfig, ...abConfig({ enabled: true, id: 'fable-vs-astra-v1', arms: [`${ASTRA}:max`, `${FABLE}:max`] }) };
  const stateDir = env.ORCA_GOVERNOR_STATE_DIR;
  mkdirSync(stateDir, { recursive: true });

  // Write commit-provenance.jsonl rows for automatic landedCommits join.
  writeFileSync(
    join(stateDir, 'commit-provenance.jsonl'),
    [
      { dispatchId: 'ctx_a1', decisionId: 'dec_a1', commitSha: '1111111' },
      { dispatchId: 'ctx_a2', decisionId: 'dec_a2', commitSha: '2222222' },
      { dispatchId: 'ctx_f1', decisionId: 'dec_f1', commitSha: '3333333' }
    ].map((row) => JSON.stringify(row)).join('\n') + '\n'
  );

  // Record 2 launches each with quotaBefore so quota delta is auto-derived for launched runs.
  recordAbLaunch({ timestamp: '2026-01-03T01:00:00Z', experimentId: 'fable-vs-astra-v1', decisionId: 'dec_a1', dispatchId: 'ctx_a1', arm: `${ASTRA}:max`, lane: '3d', pairKey: 'pair-1', quotaBefore: { codexWeeklyUsedPct: 40, fableWeeklyUsedPct: 50, claudeWeeklyUsedPct: 20 } }, { stateDir, env });
  recordAbLaunch({ timestamp: '2026-01-03T01:30:00Z', experimentId: 'fable-vs-astra-v1', decisionId: 'dec_f1', dispatchId: 'ctx_f1', arm: `${FABLE}:max`, lane: '3d', pairKey: 'pair-1', quotaBefore: { codexWeeklyUsedPct: 42.5, fableWeeklyUsedPct: 51, claudeWeeklyUsedPct: 21 } }, { stateDir, env });
  recordAbLaunch({ timestamp: '2026-01-03T02:00:00Z', experimentId: 'fable-vs-astra-v1', decisionId: 'dec_a2', dispatchId: 'ctx_a2', arm: `${ASTRA}:max`, lane: 'shader', pairKey: 'pair-2', quotaBefore: { codexWeeklyUsedPct: 44, fableWeeklyUsedPct: 54, claudeWeeklyUsedPct: 22 } }, { stateDir, env });

  // Under 3 outcomes per arm -> insufficient_samples.
  const fakeToken = 'sk' + '-1234567890123456';
  const fakeHome = '/' + 'Users/' + 'alice/private';
  recordAbOutcome({ dispatchId: 'ctx_a1', verdict: 'pass', quality: 4, firstPass: true, wallMs: 90_000, tokensIn: 10000, tokensUncachedIn: 4000, tokensOut: 1500, note: `Clean result ${fakeHome} bob@example.com token=${fakeToken}` }, { stateDir, env });
  recordAbOutcome({ dispatchId: 'ctx_f1', verdict: 'pass', quality: 4, firstPass: true, wallMs: 120_000, tokensIn: 12000, tokensUncachedIn: 5000, tokensOut: 1800 }, { stateDir, env });
  const early = buildAbReport({ stateDir, env, config });
  assert.equal(early.recommendation, 'insufficient_samples');
  assert.equal(early.pairs.length, 1);
  assert.equal(early.pairs[0].winner, `${ASTRA}:max`); // Same verdict & quality, faster wall time!

  // Verify note scrubbing removed paths, emails, and secrets.
  const ledgerText = readFileSync(abExperimentsFile({ stateDir }, env), 'utf8');
  assert.ok(!ledgerText.includes(fakeHome));
  assert.ok(!ledgerText.includes('bob@example.com'));
  assert.ok(!ledgerText.includes(fakeToken));

  // Backfill remaining outcomes using --arm (no launch record required) to reach 3/3!
  recordAbOutcome({ dispatchId: 'ctx_a2', verdict: 'pass', quality: 5, firstPass: true, wallMs: 110_000, tokensUncachedIn: 4200, tokensOut: 1600, quotaDeltaPct: 1.5 }, { stateDir, env });
  recordAbOutcome({ experimentId: 'fable-vs-astra-v1', arm: `${ASTRA}:max`, verdict: 'pass', quality: 4, firstPass: true, lane: 'shader', pairKey: 'pair-3', wallMs: 100_000, tokensUncachedIn: 3800, tokensOut: 1400, quotaDeltaPct: 1.0 }, { stateDir, env });
  recordAbOutcome({ experimentId: 'fable-vs-astra-v1', arm: `${FABLE}:max`, verdict: 'pass', quality: 4, firstPass: true, lane: 'shader', pairKey: 'pair-2', wallMs: 130_000, tokensUncachedIn: 5200, tokensOut: 1900, quotaDeltaPct: 2.0 }, { stateDir, env });
  recordAbOutcome({ experimentId: 'fable-vs-astra-v1', arm: `${FABLE}:max`, verdict: 'rework', quality: 3, firstPass: false, lane: 'shader', pairKey: 'pair-3', wallMs: 140_000, tokensUncachedIn: 5500, tokensOut: 2000, quotaDeltaPct: 3.0 }, { stateDir, env });

  const report = buildAbReport({ stateDir, env, config });
  assert.equal(report.recommendation, 'astra_holds_up');
  assert.equal(report.pairs.length, 3);
  const astra = report.arms.find((row) => row.arm === `${ASTRA}:max`);
  const fable = report.arms.find((row) => row.arm === `${FABLE}:max`);
  assert.equal(astra.launches, 2);
  assert.equal(astra.outcomesRecorded, 3);
  assert.equal(astra.landedCommits, 2);
  assert.equal(astra.firstPassRatePct, 100);
  assert.equal(astra.avgQuality, 4.33);
  assert.equal(astra.medianWallSec, 100);
  assert.equal(astra.avgWallSec, 100);
  assert.equal(astra.avgUncachedInTokens, 4000);
  assert.equal(astra.avgOutTokens, 1500);
  assert.equal(astra.avgQuotaDeltaPct, 1.67); // (2.5 auto-derived + 1.5 + 1.0) / 3
  assert.equal(fable.landedCommits, 1);
  assert.equal(fable.passCount, 2);
  assert.equal(fable.reworkCount, 1);
  assert.equal(fable.firstPassRatePct, 66.7);

  // Format table cleanly.
  const table = formatAbReport(report);
  assert.match(table, /\| Arm \| Launches \| Outcomes \|/);
  assert.match(table, /astra_holds_up/);

  // Test fable_leads recommendation when Fable materially outperforms Astra.
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${ASTRA}:max`, verdict: 'fail', quality: 2, firstPass: false }, { stateDir, env });
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${ASTRA}:max`, verdict: 'rework', quality: 2, firstPass: false }, { stateDir, env });
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${ASTRA}:max`, verdict: 'rework', quality: 3, firstPass: false }, { stateDir, env });
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${FABLE}:max`, verdict: 'pass', quality: 5, firstPass: true }, { stateDir, env });
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${FABLE}:max`, verdict: 'pass', quality: 5, firstPass: true }, { stateDir, env });
  recordAbOutcome({ experimentId: 'exp-fable-leads', arm: `${FABLE}:max`, verdict: 'pass', quality: 4, firstPass: true }, { stateDir, env });
  const fableLeads = buildAbReport({ stateDir, env, config, experimentId: 'exp-fable-leads' });
  assert.equal(fableLeads.recommendation, 'fable_leads');

  // Test CLI `ab status`, `ab record`, `ab report` and MCP `governor_ab_report`.
  const statusOut = await runAb(['status', '--json'], { env, config });
  assert.equal(statusOut.exitCode, 0);
  assert.equal(statusOut.result.totalLaunches, 3);
  assert.equal(statusOut.result.nextArm, `${FABLE}:max`);
  const cliStatus = spawnSync(process.execPath, [bin, 'ab', 'status', '--json'], { env, encoding: 'utf8' });
  assert.equal(cliStatus.status, 0);
  assert.equal(JSON.parse(cliStatus.stdout).id, abTestDefaults.id);

  const mcpReport = await callTool('governor_ab_report', { lane: 'shader' }, { env, config });
  assert.equal(mcpReport.lane, 'shader');
  assert.equal(mcpReport.totalOutcomes, 4);

  // Local Commit Pulse GET /api/ab works locally while snapshot excludes A/B data.
  const feed = await startFeedServer(config, { port: 0, env, readHealth: () => ({ freeDiskGib: 50, memoryFreePct: 50, swapUsedGib: 0 }) });
  t.after(() => feed.close());
  const baseUrl = `http://${feed.address.address}:${feed.address.port}`;
  const abRes = await fetch(`${baseUrl}/api/ab`);
  assert.equal(abRes.status, 200);
  const abJson = await abRes.json();
  assert.equal(abJson.recommendation, 'astra_holds_up');
  const snapRes = await fetch(`${baseUrl}/api/snapshot`);
  const snapJson = await snapRes.json();
  assert.equal(snapJson.abTest, undefined);
  assert.equal(snapJson.abExperiment, undefined);

  assert.equal(getAbStatus({ config, stateDir, env }).outcomesRecorded, 6);
});

test('public snapshots and events strictly strip abTest, abExperiment, and private lane notes', () => {
  const options = { publicProjects: ['github:example/public-app'], now: Date.parse('2026-01-03T12:00:00Z') };
  const secretNote = 'secret-ab-lane-note-private';
  const rawSnapshot = {
    generatedAt: '2026-01-03T12:00:00Z',
    revision: 7,
    abTest: {
      enabled: true,
      id: 'fable-vs-astra-v1',
      lanePrimaryArms: { '3d': `${ASTRA}:max` },
      abLanes: ['shader', 'architecture', 'visual'],
      defaultArm: `${ASTRA}:max`,
      note: secretNote
    },
    abExperiment: { id: 'fable-vs-astra-v1', arm: `${ASTRA}:max`, lane: 'secret-lane', primaryArm: `${ASTRA}:max`, note: secretNote },
    hosts: [{ id: 'local', label: 'primary', online: true }],
    projects: [{
      key: 'github:example/public-app',
      name: 'public-app',
      abTest: { secretNote },
      commits1h: 1, commits24h: 1, commits7d: 1, commits30d: 1, activeBranches: 1
    }],
    commits: [{
      projectKey: 'github:example/public-app',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      subject: 'Update feature',
      committedAt: '2026-01-03T11:30:00Z',
      originHost: 'local',
      sourceHosts: ['local'],
      abExperiment: { id: 'fable-vs-astra-v1', note: secretNote },
      provenance: {
        status: 'governed',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        abExperiment: { id: 'fable-vs-astra-v1', note: secretNote }
      }
    }]
  };

  const safeSnap = sanitizePublicSnapshot(rawSnapshot, options);
  const snapText = JSON.stringify(safeSnap);
  assert.ok(!snapText.includes('abTest'));
  assert.ok(!snapText.includes('abExperiment'));
  assert.ok(!snapText.includes('lanePrimaryArms'));
  assert.ok(!snapText.includes('abLanes'));
  assert.ok(!snapText.includes('defaultArm'));
  assert.ok(!snapText.includes(secretNote));
  assert.ok(!snapText.includes('fable-vs-astra-v1'));

  const safeEvent = sanitizePublicEvent(
    {
      type: 'commit',
      data: {
        commit: rawSnapshot.commits[0],
        project: rawSnapshot.projects[0],
        abTest: { lanePrimaryArms: { '3d': `${ASTRA}:max` }, abLanes: ['shader'], defaultArm: `${ASTRA}:max`, secretNote },
        abExperiment: { secretNote }
      }
    },
    { ...options, publicSnapshot: safeSnap }
  );
  const eventText = JSON.stringify(safeEvent);
  assert.ok(!eventText.includes('abTest'));
  assert.ok(!eventText.includes('abExperiment'));
  assert.ok(!eventText.includes('lanePrimaryArms'));
  assert.ok(!eventText.includes('abLanes'));
  assert.ok(!eventText.includes('defaultArm'));
  assert.ok(!eventText.includes(secretNote));
});

test('lanePrimaryArms and defaultArm pin 3D asset lanes to Astra-primary while preserving caps and quota guards', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = abConfig({
    enabled: true,
    lanePrimaryArms: { '3d': `${ASTRA}:max`, fighter: `${ASTRA}:max`, meshy: `${ASTRA}:max` },
    abLanes: ['shader', 'architecture', 'visual'],
    defaultArm: `${ASTRA}:max`
  });
  deps.readQuotas = () => dampedHealthyRates(at);

  // Even after prior Astra launches, --ab-lane 3d consistently selects Astra-primary (bypassing soft burn-pace damper).
  const priorLaunches = [
    { type: 'launch', timestamp: '2026-01-03T01:00:00Z', experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: '3d', mode: 'lane_primary' },
    { type: 'launch', timestamp: '2026-01-03T02:00:00Z', experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: 'fighter', mode: 'lane_primary' },
    { type: 'launch', timestamp: '2026-01-03T03:00:00Z', experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: 'meshy', mode: 'lane_primary' }
  ];

  // 1. --needs-3d --ab-lane 3d selects Astra with mode lane_primary.
  const lane3d = (
    await governWorkers(
      { selectOnly: true, abLane: '3d', task: { summary: 'Integrate hero mesh', needs3d: true } },
      { ...deps, abLaunches: priorLaunches }
    )
  ).decision;
  assert.equal(lane3d.selected.id, ASTRA);
  assert.equal(lane3d.selected.effort, 'max');
  assert.equal(lane3d.abExperiment.mode, 'lane_primary');
  assert.equal(lane3d.abExperiment.primaryArm, `${ASTRA}:max`);
  assert.equal(lane3d.abExperiment.fallbackReason, null);

  // 2. Unlabeled --needs-3d (no --ab-lane, no --ab-test) uses defaultArm with mode default_primary.
  const unlabeled = (
    await governWorkers(
      { selectOnly: true, task: { summary: 'Rig prop asset', needs3d: true } },
      { ...deps, abLaunches: priorLaunches }
    )
  ).decision;
  assert.equal(unlabeled.selected.id, ASTRA);
  assert.equal(unlabeled.selected.effort, 'max');
  assert.equal(unlabeled.abExperiment.mode, 'default_primary');
  assert.equal(unlabeled.abExperiment.primaryArm, `${ASTRA}:max`);
  assert.equal(unlabeled.abExperiment.fallbackReason, null);

  // 3. Executed launch persists mode and primaryArm into ab-experiments.jsonl.
  const executed = await runLauncher(
    ['--launch', '--needs-3d', '--ab-lane', '3d', '--summary', 'Import fighter mesh', '--spec', 'Mesh spec', '--dedup-key', 'ab-primary-1'],
    deps
  );
  assert.equal(executed.result.action, 'launched');
  assert.equal(executed.result.abExperiment.mode, 'lane_primary');
  assert.equal(executed.result.abExperiment.primaryArm, `${ASTRA}:max`);
  const written = readFileSync(abExperimentsFile({}, env), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(written[0].mode, 'lane_primary');
  assert.equal(written[0].primaryArm, `${ASTRA}:max`);

  // 4. Astra concurrency cap 1 blocks second Astra-primary launch and fails over to Opus 5.6.
  deps.readWorkers = () => [
    { dispatchId: 'ctx_astra_1', taskId: 'task_a1', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' }
  ];
  const capped = (
    await governWorkers(
      { selectOnly: true, abLane: '3d', task: { summary: 'Second hero mesh', needs3d: true } },
      { ...deps, abLaunches: priorLaunches }
    )
  ).decision;
  assert.equal(capped.selected.id, OPUS_5_6);
  assert.equal(capped.abExperiment.mode, 'lane_primary');
  assert.equal(capped.abExperiment.primaryArm, `${ASTRA}:max`);
  assert.equal(capped.abExperiment.fallbackReason, 'arm_concurrency_capped');

  // 5. Codex at 81% weekly used fails over to Opus 5.6 with arm_quota_guard.
  const tick = at + 4 * 3_600_000;
  deps.now = () => tick;
  deps.readWorkers = () => [];
  deps.readQuotas = () => dampedHealthyRates(tick, { codexWeeklyUsed: 81 });
  const quotaGuarded = (
    await governWorkers(
      { selectOnly: true, abLane: 'fighter', task: { summary: 'Integrate fighter', needs3d: true } },
      { ...deps, abLaunches: priorLaunches }
    )
  ).decision;
  assert.equal(quotaGuarded.selected.id, OPUS_5_6);
  assert.equal(quotaGuarded.abExperiment.mode, 'lane_primary');
  assert.equal(quotaGuarded.abExperiment.primaryArm, `${ASTRA}:max`);
  assert.equal(quotaGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  // 6. Both arms blocked -> strictly defers with no substitute.
  deps.readQuotas = () => dampedHealthyRates(tick, { codexWeeklyUsed: 85, claudeWeeklyUsed: 96 });
  const deferred = (
    await governWorkers(
      { selectOnly: true, abLane: '3d', task: { summary: 'Blocked 3d task', needs3d: true } },
      { ...deps, abLaunches: priorLaunches }
    )
  ).decision;
  assert.equal(deferred.action, 'deferred');
  assert.equal(deferred.selected, null);
  assert.equal(deferred.deferral.substituteAllowed, false);
});

test('abLanes alternate 50/50 unskewed by lane_primary launches while QA and coding stay protected', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = abConfig({
    enabled: true,
    lanePrimaryArms: { '3d': `${ASTRA}:max`, fighter: `${ASTRA}:max` },
    abLanes: ['shader', 'architecture', 'visual'],
    defaultArm: `${ASTRA}:max`
  });
  deps.readQuotas = () => dampedHealthyRates(at);

  // Seed 6 Astra-primary launches (including a legacy 3d row without mode) into ab-experiments.jsonl.
  for (let i = 0; i < 4; i++) {
    recordAbLaunch(
      { timestamp: `2026-01-03T0${i + 1}:00:00Z`, experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: '3d', mode: 'lane_primary', primaryArm: `${ASTRA}:max` },
      { env, now: deps.now }
    );
  }
  recordAbLaunch(
    { timestamp: '2026-01-03T05:00:00Z', experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: 'fighter' },
    { env, now: deps.now }
  );
  recordAbLaunch(
    { timestamp: '2026-01-03T06:00:00Z', experimentId: abTestDefaults.id, arm: `${ASTRA}:max`, lane: null, mode: 'default_primary', primaryArm: `${ASTRA}:max` },
    { env, now: deps.now }
  );

  // ab status exposes lanePrimaryArms, abLanes, defaultArm, and unskewed nextArm = Astra (0 A/B launches vs 6 primary launches).
  const statusOut = await runAb(['status', '--json'], { env, config: deps.config });
  assert.equal(statusOut.exitCode, 0);
  assert.deepEqual(statusOut.result.lanePrimaryArms, { '3d': `${ASTRA}:max`, fighter: `${ASTRA}:max` });
  assert.deepEqual(statusOut.result.abLanes, ['shader', 'architecture', 'visual']);
  assert.equal(statusOut.result.defaultArm, `${ASTRA}:max`);
  assert.equal(statusOut.result.totalLaunches, 6);
  assert.equal(statusOut.result.abLaunches, 0);
  assert.equal(statusOut.result.nextArm, `${ASTRA}:max`);

  const textStatus = await runAb(['status'], { env, config: deps.config });
  assert.match(textStatus.line, /Default arm: codex\/gpt-6\.3-astra:max/);
  assert.match(textStatus.line, /Lane primary arms: 3d=codex\/gpt-6\.3-astra:max, fighter=codex\/gpt-6\.3-astra:max/);
  assert.match(textStatus.line, /A\/B lanes: shader, architecture, visual/);

  // 4 alternating A/B launches across shader and architecture: Astra, Opus 5.6, Astra, Opus 5.6!
  const sequence = [
    { lane: 'shader', explicit: false, expected: ASTRA, mode: 'auto' },
    { lane: 'architecture', explicit: true, expected: OPUS_5_6, mode: 'explicit' },
    { lane: 'shader', explicit: false, expected: ASTRA, mode: 'auto' },
    { lane: 'architecture', explicit: true, expected: OPUS_5_6, mode: 'explicit' }
  ];
  for (let i = 0; i < sequence.length; i++) {
    const step = sequence[i];
    const req = {
      selectOnly: true,
      abLane: step.lane,
      abTest: step.explicit || undefined,
      task: step.explicit
        ? { summary: `Architecture refactor ${i}`, fileCount: 6 }
        : { summary: `Shader pass ${i}`, needs3d: true }
    };
    const decision = (await governWorkers(req, deps)).decision;
    assert.equal(decision.selected.id, step.expected, `Step ${i} (${step.lane}) expected ${step.expected}`);
    assert.equal(decision.abExperiment.mode, step.mode);
    assert.equal(decision.abExperiment.primaryArm, undefined);
    recordAbLaunch(
      {
        timestamp: `2026-01-03T0${i + 7}:00:00Z`,
        experimentId: abTestDefaults.id,
        arm: decision.abExperiment.arm,
        lane: step.lane,
        mode: step.mode
      },
      { env, now: deps.now }
    );
  }

  // Report filtering by lane still works cleanly.
  const shaderReport = buildAbReport({ config: deps.config, env, lane: 'shader' });
  assert.equal(shaderReport.totalLaunches, 2);
  const lane3dReport = buildAbReport({ config: deps.config, env, lane: '3d' });
  assert.equal(lane3dReport.totalLaunches, 4);

  // QA origin with --needs-3d --ab-lane 3d OR --ab-test --ab-lane shader ignores both and stays on Helium.
  for (const qaReq of [
    { selectOnly: true, origin: 'qa', abLane: '3d', task: { summary: 'QA check mesh', needs3d: true } },
    { selectOnly: true, origin: 'qa', abTest: true, abLane: 'shader', task: { summary: 'QA check shader', needs3d: true } }
  ]) {
    const qaDecision = (await governWorkers(qaReq, deps)).decision;
    assert.equal(qaDecision.selected.id, HELIUM);
    assert.equal(qaDecision.ignoredNeeds3dReason, 'qa_origin_ignored_needs_3d');
    assert.equal(qaDecision.abExperiment, undefined);
  }

  // Normal coding without --needs-3d / --ab-test stays on Helium high.
  const normal = (
    await governWorkers({ selectOnly: true, task: { summary: 'Implement feature module', fileCount: 5 } }, deps)
  ).decision;
  assert.equal(normal.selected.id, HELIUM);
  assert.equal(normal.selected.effort, 'high');
  assert.equal(normal.heliumPreferred, true);
  assert.equal(normal.abExperiment, undefined);
});

function multiAbConfig() {
  return {
    policy: {
      jevEnabled: false,
      preferHeliumWorkers: true,
      heliumMinLeftPct: 15,
      modelConcurrencyCaps: { [FABLE]: 1, [ASTRA]: 1, [OPUS_5_6]: 1 },
      abTest: { ...abTestDefaults, arms: [...abTestDefaults.arms], tiers: [...abTestDefaults.tiers], enabled: false },
      abExperiments: [
        {
          enabled: true,
          id: 'opus56-vs-astra-v1',
          arms: [`${OPUS_5_6}:high`, `${ASTRA}:max`],
          tiers: ['gpt_routine'],
          abLanes: ['high-craft', 'architecture', 'visual', 'diorama'],
          maxCodexWeeklyUsedPct: 80,
          minClaudeWeeklyLeftPct: 20
        },
        {
          enabled: true,
          id: 'sonnet56-vs-helium-v1',
          arms: [`${SONNET_5_6}:medium`, `${HELIUM}:high`],
          tiers: ['gpt_routine'],
          autoApplyTiers: ['gpt_routine'],
          abLanes: ['coding', 'code', 'standard-coding', 'feature', 'bugfix'],
          minClaudeWeeklyLeftPct: 25,
          minGeminiWeeklyLeftPct: 15
        },
        {
          enabled: true,
          id: 'fable-vs-astra-v1',
          arms: [`${ASTRA}:max`, `${FABLE}:max`],
          tiers: ['fable_complex'],
          lanePrimaryArms: { '3d': `${ASTRA}:max`, fighter: `${ASTRA}:max`, meshy: `${ASTRA}:max`, prop: `${ASTRA}:max` },
          abLanes: ['shader'],
          defaultArm: `${ASTRA}:max`,
          maxCodexWeeklyUsedPct: 80,
          minFableWeeklyLeftPct: 5
        }
      ]
    }
  };
}

function multiRates(at, { codexWeeklyUsed = 40, claudeWeeklyUsed = 40, fableWeeklyUsed = 40, geminiWeeklyUsed = 30, includeGemini = true } = {}) {
  const rates = {
    codex: {
      extraUsage: { enabled: true },
      session: makeBucket(at, 10, 0.15),
      weekly: makeBucket(at, codexWeeklyUsed, 6.5)
    },
    claude: {
      session: makeBucket(at, 10, 0.15),
      weekly: makeBucket(at, claudeWeeklyUsed, 3.3),
      fableWeekly: makeBucket(at, fableWeeklyUsed, 3.3)
    }
  };
  if (includeGemini) {
    rates.antigravity = {
      buckets: [
        { id: 'gemini-5h', ...makeBucket(at, 10, 0.15) },
        { id: 'gemini-weekly', ...makeBucket(at, geminiWeeklyUsed, 3.0) }
      ]
    };
  }
  return rates;
}

test('policy.abExperiments validates multi-experiment configs and strips them from public snapshots', () => {
  assert.deepEqual(defaultConfig().policy.abExperiments, []);
  const normalized = normalizeConfig(multiAbConfig());
  assert.equal(normalized.policy.abExperiments.length, 3);
  assert.deepEqual(normalized.policy.abExperiments[1].excludeOrigins, ['qa']);
  assert.equal(normalized.policy.abExperiments[0].minClaudeWeeklyLeftPct, 20);
  assert.equal(normalized.policy.abExperiments[1].minGeminiWeeklyLeftPct, 15);

  for (const invalid of [
    'not-an-array',
    [{ id: 'dup-exp', arms: [`${OPUS_5_6}:high`, `${ASTRA}:max`] }, { id: 'dup-exp', arms: [`${SONNET_5_6}:medium`, `${HELIUM}:high`] }],
    [{ id: 'bad-claude', minClaudeWeeklyLeftPct: 101 }],
    [{ id: 'bad-gemini', minGeminiWeeklyLeftPct: -1 }],
    [{ id: 'bad-auto', autoApplyTiers: ['unknown'] }],
    [{ id: 'bad-origin', excludeOrigins: ['bad origin'] }]
  ]) {
    assert.throws(() => normalizeConfig({ policy: { abExperiments: invalid } }), /Invalid governor configuration/);
  }

  const safeSnap = sanitizePublicSnapshot(
    {
      generatedAt: '2026-01-03T12:00:00Z',
      revision: 1,
      abExperiments: normalized.policy.abExperiments,
      hosts: [{ id: 'local', label: 'primary', online: true }],
      projects: [],
      commits: []
    },
    { publicProjects: ['github:example/public-app'], now: Date.parse('2026-01-03T12:00:00Z') }
  );
  const text = JSON.stringify(safeSnap);
  assert.ok(!text.includes('abExperiments'));
  assert.ok(!text.includes('opus56-vs-astra-v1'));
  assert.ok(!text.includes('sonnet56-vs-helium-v1'));
});

test('opus56-vs-astra-v1 alternates 50/50 on high-craft lanes and enforces caps and quota floors', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = multiAbConfig();
  deps.readQuotas = () => multiRates(at);

  // Match all 4 lanes to opus56-vs-astra-v1 even without --ab-test.
  for (const lane of ['high-craft', 'architecture', 'visual', 'diorama']) {
    const d = (await governWorkers({ selectOnly: true, abLane: lane, task: { summary: `Work on ${lane}`, fileCount: 5 } }, deps)).decision;
    assert.equal(d.abExperiment.id, 'opus56-vs-astra-v1');
    assert.equal(d.selected.id, OPUS_5_6);
    assert.equal(d.selected.effort, 'high');
    assert.equal(d.heliumPreferred, false);
  }

  // Alternate 50/50: Opus 5.6 -> Astra -> Opus 5.6
  recordAbLaunch({ timestamp: '2026-01-03T01:00:00Z', experimentId: 'opus56-vs-astra-v1', arm: `${OPUS_5_6}:high`, lane: 'high-craft' }, { env, now: deps.now });
  const second = (await governWorkers({ selectOnly: true, abLane: 'architecture', task: { summary: 'System design', fileCount: 6 } }, deps)).decision;
  assert.equal(second.abExperiment.id, 'opus56-vs-astra-v1');
  assert.equal(second.selected.id, ASTRA);
  assert.equal(second.selected.effort, 'max');
  assert.equal(second.abExperiment.fallbackReason, null);

  // Concurrency cap 1 on Astra fails over to Opus 5.6.
  deps.readWorkers = () => [
    { dispatchId: 'ctx_astra_busy', taskId: 'task_a', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' }
  ];
  const astraCapped = (await governWorkers({ selectOnly: true, abLane: 'visual', task: { summary: 'Visual pass', fileCount: 4 } }, deps)).decision;
  assert.equal(astraCapped.selected.id, OPUS_5_6);
  assert.equal(astraCapped.abExperiment.fallbackReason, 'arm_concurrency_capped');

  // Concurrency cap 1 on Opus 5.6 fails over to Astra.
  recordAbLaunch({ timestamp: '2026-01-03T02:00:00Z', experimentId: 'opus56-vs-astra-v1', arm: `${ASTRA}:max`, lane: 'architecture' }, { env, now: deps.now });
  deps.readWorkers = () => [
    { dispatchId: 'ctx_opus_busy', taskId: 'task_o', agent: 'claude', model: 'claude-opus-5-6', state: 'running', workspace: '/other' }
  ];
  const opusCapped = (await governWorkers({ selectOnly: true, abLane: 'diorama', task: { summary: 'Diorama scene', fileCount: 5 } }, deps)).decision;
  assert.equal(opusCapped.selected.id, ASTRA);
  assert.equal(opusCapped.abExperiment.fallbackReason, 'arm_concurrency_capped');

  // Codex > 80% used blocks Astra and fails over to Opus 5.6.
  deps.readWorkers = () => [];
  deps.readQuotas = () => multiRates(at, { codexWeeklyUsed: 81, claudeWeeklyUsed: 50 });
  const codexGuarded = (
    await governWorkers({ selectOnly: true, abLane: 'high-craft', task: { summary: 'High craft task', fileCount: 5 } }, {
      ...deps,
      abLaunches: [{ type: 'launch', timestamp: '2026-01-03T01:00:00Z', experimentId: 'opus56-vs-astra-v1', arm: `${OPUS_5_6}:high`, lane: 'high-craft' }]
    })
  ).decision;
  assert.equal(codexGuarded.selected.id, OPUS_5_6);
  assert.equal(codexGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  // Claude weeklyLeftPct < 20% (81% used -> 19% left) blocks Opus 5.6 and fails over to Astra.
  deps.readQuotas = () => multiRates(at, { codexWeeklyUsed: 40, claudeWeeklyUsed: 81 });
  const claudeGuarded = (
    await governWorkers({ selectOnly: true, abLane: 'high-craft', task: { summary: 'High craft task', fileCount: 5 } }, { ...deps, abLaunches: [] })
  ).decision;
  assert.equal(claudeGuarded.selected.id, ASTRA);
  assert.equal(claudeGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  // Both blocked -> strictly defers.
  deps.readQuotas = () => multiRates(at, { codexWeeklyUsed: 85, claudeWeeklyUsed: 85 });
  const deferred = (await governWorkers({ selectOnly: true, abLane: 'high-craft', task: { summary: 'High craft task', fileCount: 5 } }, deps)).decision;
  assert.equal(deferred.action, 'deferred');
  assert.equal(deferred.deferral.substituteAllowed, false);
});

test('sonnet56-vs-helium-v1 auto-applies to coding, beats preferHeliumWorkers, enforces floors and isolates counts', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  deps.config = multiAbConfig();
  deps.readQuotas = () => multiRates(at);

  // Seed unrelated launches in other experiments + a legacy row with no experimentId.
  recordAbLaunch({ timestamp: '2026-01-03T01:00:00Z', experimentId: 'opus56-vs-astra-v1', arm: `${OPUS_5_6}:high`, lane: 'high-craft' }, { env, now: deps.now });
  recordAbLaunch({ timestamp: '2026-01-03T01:10:00Z', experimentId: 'fable-vs-astra-v1', arm: `${ASTRA}:max`, lane: 'shader' }, { env, now: deps.now });

  // Unlabeled gpt_routine coding auto-applies sonnet56-vs-helium-v1 and selects Sonnet 5.6 despite preferHeliumWorkers=true!
  const first = (await governWorkers({ selectOnly: true, task: { summary: 'Implement feature parser', fileCount: 3 } }, deps)).decision;
  assert.equal(first.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(first.selected.id, SONNET_5_6);
  assert.equal(first.selected.effort, 'medium');
  assert.equal(first.heliumPreferred, false);
  assert.deepEqual(first.abExperiment.counts, { [`${SONNET_5_6}:medium`]: 0, [`${HELIUM}:high`]: 0 });

  // Persist first launch and verify second alternates to Helium high.
  recordAbLaunch({ timestamp: '2026-01-03T02:00:00Z', experimentId: 'sonnet56-vs-helium-v1', decisionId: 'dec_s1', dispatchId: 'ctx_s1', arm: `${SONNET_5_6}:medium`, lane: 'coding' }, { env, now: deps.now });
  const second = (await governWorkers({ selectOnly: true, abLane: 'coding', task: { summary: 'Fix bug in parser', fileCount: 2 } }, deps)).decision;
  assert.equal(second.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(second.selected.id, HELIUM);
  assert.equal(second.selected.effort, 'high');

  // Claude weeklyLeftPct < 25% (76% used -> 24% left) blocks Sonnet 5.6 -> falls back to Helium!
  deps.readQuotas = () => multiRates(at, { claudeWeeklyUsed: 76, geminiWeeklyUsed: 30 });
  const lowClaude = (
    await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 3 } }, { ...deps, abLaunches: [] })
  ).decision;
  assert.equal(lowClaude.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(lowClaude.selected.id, HELIUM);
  assert.equal(lowClaude.abExperiment.fallbackReason, 'arm_quota_guard');

  // Gemini effectiveLeftPct < 15% (86% used -> 14% left) blocks Helium -> falls back to Sonnet 5.6!
  deps.readQuotas = () => multiRates(at, { claudeWeeklyUsed: 30, geminiWeeklyUsed: 86 });
  const lowGemini = (
    await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 3 } }, deps)
  ).decision;
  assert.equal(lowGemini.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(lowGemini.selected.id, SONNET_5_6);
  assert.equal(lowGemini.abExperiment.fallbackReason, 'arm_quota_guard');

  // Host without Gemini (e.g. mini) fails over to Sonnet 5.6 with arm_unavailable.
  deps.readQuotas = () => multiRates(at, { claudeWeeklyUsed: 30, includeGemini: false });
  const noGemini = (
    await governWorkers({ selectOnly: true, task: { summary: 'Implement module', fileCount: 3 } }, deps)
  ).decision;
  assert.equal(noGemini.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(noGemini.selected.id, SONNET_5_6);
  assert.equal(noGemini.abExperiment.fallbackReason, 'arm_unavailable');

  // Guardrails: QA origin/kind NEVER enter any experiment or fable_complex!
  deps.readQuotas = () => multiRates(at);
  for (const qaReq of [
    { selectOnly: true, origin: 'qa', task: { summary: 'Run QA checks', fileCount: 2 } },
    { selectOnly: true, origin: 'qa', abTest: true, abLane: 'high-craft', task: { summary: 'QA check', needs3d: true } },
    { selectOnly: true, origin: 'qa', abExperimentId: 'opus56-vs-astra-v1', task: { summary: 'QA check', fileCount: 2 } },
    { selectOnly: true, origin: 'builder', task: { summary: 'QA playtest', kind: 'qa', fileCount: 2 } }
  ]) {
    const qaDecision = (await governWorkers(qaReq, deps)).decision;
    assert.equal(qaDecision.selected.id, HELIUM);
    assert.equal(qaDecision.abExperiment, undefined);
  }

  // --fast stays on $0 DeepSeek Free.
  const fastDecision = (
    await governWorkers({ selectOnly: true, fast: true, task: { summary: 'Quick blurb' } }, { ...deps, opencodeAvailable: true })
  ).decision;
  assert.equal(fastDecision.selected.id, DEEPSEEK_FREE);
  assert.equal(fastDecision.abExperiment, undefined);

  // Unlabeled --needs-3d and --ab-lane 3d stay Astra-primary via fable-vs-astra-v1; shader alternates.
  const unlabeled3d = (await governWorkers({ selectOnly: true, task: { summary: 'Build mesh', needs3d: true } }, deps)).decision;
  assert.equal(unlabeled3d.abExperiment.id, 'fable-vs-astra-v1');
  assert.equal(unlabeled3d.abExperiment.mode, 'default_primary');
  assert.equal(unlabeled3d.selected.id, ASTRA);

  const lane3d = (await governWorkers({ selectOnly: true, abLane: '3d', task: { summary: 'Build mesh', needs3d: true } }, deps)).decision;
  assert.equal(lane3d.abExperiment.id, 'fable-vs-astra-v1');
  assert.equal(lane3d.abExperiment.mode, 'lane_primary');
  assert.equal(lane3d.selected.id, ASTRA);

  const laneShader = (await governWorkers({ selectOnly: true, abLane: 'shader', task: { summary: 'Tune shader', needs3d: true } }, deps)).decision;
  assert.equal(laneShader.abExperiment.id, 'fable-vs-astra-v1');
  assert.equal(laneShader.selected.id, ASTRA); // Fable is next in line but retired.
  assert.equal(laneShader.abExperiment.fallbackReason, 'arm_paused_or_redirected');

  // Explicit --experiment targets exact experiment regardless of lane.
  const explicitExp = (await governWorkers({ selectOnly: true, abExperimentId: 'opus56-vs-astra-v1', task: { summary: 'Targeted task', fileCount: 2 } }, deps)).decision;
  assert.equal(explicitExp.abExperiment.id, 'opus56-vs-astra-v1');
  assert.equal(explicitExp.selected.id, ASTRA); // 1 Opus 5.6 launch seeded above!

  // --no-ab-test opts out cleanly.
  const optedOut = (await governWorkers({ selectOnly: true, noAbTest: true, task: { summary: 'Regular coding', fileCount: 3 } }, deps)).decision;
  assert.equal(optedOut.abExperiment, undefined);
  assert.equal(optedOut.selected.id, HELIUM);
  assert.equal(optedOut.heliumPreferred, true);

  // CLI: ab record infers experimentId from matching launch row; ab status & ab report support multi-experiment & --all.
  const recOut = await runAb(['record', '--dispatch', 'ctx_s1', '--verdict', 'pass', '--quality', '5', '--first-pass', 'true', '--json'], { env, config: deps.config });
  assert.equal(recOut.exitCode, 0);
  assert.equal(recOut.result.experimentId, 'sonnet56-vs-helium-v1');
  assert.equal(recOut.result.arm, `${SONNET_5_6}:medium`);

  const multiStatus = await runAb(['status', '--json'], { env, config: deps.config });
  assert.equal(multiStatus.exitCode, 0);
  assert.equal(multiStatus.result.experiments.length, 3);
  assert.deepEqual(
    multiStatus.result.experiments.map((e) => e.id),
    ['opus56-vs-astra-v1', 'sonnet56-vs-helium-v1', 'fable-vs-astra-v1']
  );
  const multiStatusText = await runAb(['status'], { env, config: deps.config });
  assert.match(multiStatusText.line, /opus56-vs-astra-v1/);
  assert.match(multiStatusText.line, /sonnet56-vs-helium-v1/);
  assert.match(multiStatusText.line, /Claude >= 25% left, Gemini >= 15% left/);
  assert.match(multiStatusText.line, /Auto-apply tiers: gpt_routine/);

  const multiReport = await runAb(['report', '--all', '--json'], { env, config: deps.config });
  assert.equal(multiReport.exitCode, 0);
  assert.equal(multiReport.result.experiments.length, 3);

  const singleReport = await runAb(['report', '--experiment', 'sonnet56-vs-helium-v1', '--json'], { env, config: deps.config });
  assert.equal(singleReport.result.experimentId, 'sonnet56-vs-helium-v1');
  assert.equal(singleReport.result.totalOutcomes, 1);

  // Local feed GET /api/ab returns multi-experiment reports when >1 enabled, and supports ?experiment= filter.
  const feed = await startFeedServer({ ...deps.config }, { port: 0, env, readHealth: () => ({ freeDiskGib: 50, memoryFreePct: 50, swapUsedGib: 0 }) });
  t.after(() => feed.close());
  const baseUrl = `http://${feed.address.address}:${feed.address.port}`;
  const abRes = await (await fetch(`${baseUrl}/api/ab`)).json();
  assert.equal(abRes.experiments.length, 3);
  const filteredAb = await (await fetch(`${baseUrl}/api/ab?experiment=sonnet56-vs-helium-v1`)).json();
  assert.equal(filteredAb.experimentId, 'sonnet56-vs-helium-v1');
  const snapRes = await (await fetch(`${baseUrl}/api/snapshot`)).json();
  assert.equal(snapRes.abExperiments, undefined);
});

test('select picks Opus for the architecture lane while Claude waits for its next run', async (t) => {
  const { deps } = fixture(t);
  const at = deps.now();
  deps.config = {
    policy: {
      jevEnabled: false,
      abExperiments: [
        {
          id: 'opus56-vs-astra-v1',
          enabled: true,
          arms: [`${OPUS_5_6}:high`, `${ASTRA}:max`],
          tiers: ['gpt_routine'],
          abLanes: ['architecture'],
          minClaudeWeeklyLeftPct: 20,
          maxCodexWeeklyUsedPct: 80
        }
      ]
    }
  };
  deps.readQuotas = () => ({
    claude: {
      status: 'error',
      error: 'Claude usage updates the next time Claude runs.',
      planType: 'max_20x',
      updatedAt: at - 30 * 60_000,
      usageMetadata: { failureKind: 'stale-token' },
      weekly: makeBucket(at, 47, 7),
      fableWeekly: makeBucket(at, 12, 7)
    },
    codex: { status: 'ok', weekly: makeBucket(at, 30, 7), extraUsage: { enabled: false } }
  });
  for (const dryRun of [false, true]) {
    const { decision } = await governWorkers(
      { selectOnly: true, abTest: true, abLane: 'architecture', task: { summary: 'Plan the module split', fileCount: 5 } },
      { ...deps, dryRun }
    );
    assert.equal(decision.launchAllowed, true);
    assert.equal(decision.abExperiment.fallbackReason, null);
    assert.equal(decision.selected.id, OPUS_5_6);
    assert.equal(decision.selected.effort, 'high');
  }
});

test('opus56-vs-astra-v1 alternates across every heavy lane and fails over to Opus 5.6', async (t) => {
  const { deps, env } = fixture(t);
  const at = deps.now();
  const lanes = ['high-craft', 'architecture', 'visual', 'diorama', '3d', 'shader'];
  assert.equal(abTestDefaults.id, 'opus56-vs-astra-v1');
  assert.deepEqual([...abTestDefaults.arms], [`${OPUS_5_6}:max`, `${ASTRA}:max`]);
  deps.config = {
    policy: { jevEnabled: false, abTest: { enabled: true, abLanes: lanes } }
  };
  deps.readQuotas = () => dampedHealthyRates(at);
  const pick = async (abLane) =>
    (await governWorkers({ selectOnly: true, abLane, task: { summary: `Work on ${abLane}`, needs3d: true } }, deps)).decision;

  for (const [index, lane] of lanes.entries()) {
    const decision = await pick(lane);
    assert.equal(decision.selected.id, index % 2 ? ASTRA : OPUS_5_6, lane);
    assert.equal(decision.selected.effort, 'max');
    recordAbLaunch(
      { timestamp: `2026-01-03T0${index}:00:00Z`, experimentId: abTestDefaults.id, arm: decision.abExperiment.arm, lane },
      { env, now: deps.now }
    );
  }

  // Seed one more Opus launch so Astra is next in line.
  recordAbLaunch({ timestamp: '2026-01-03T07:00:00Z', experimentId: abTestDefaults.id, arm: `${OPUS_5_6}:max` }, { env, now: deps.now });
  deps.readQuotas = () => dampedHealthyRates(at, { codexWeeklyUsed: 81 });
  const codexGuarded = await pick('shader');
  assert.equal(codexGuarded.selected.id, OPUS_5_6);
  assert.equal(codexGuarded.abExperiment.fallbackReason, 'arm_quota_guard');

  deps.readQuotas = () => dampedHealthyRates(at);
  deps.readWorkers = () => [
    { dispatchId: 'ctx_astra', taskId: 'task_a', agent: 'codex', model: 'gpt-6.3-astra', state: 'running', workspace: '/other' }
  ];
  const capped = await pick('shader');
  assert.equal(capped.selected.id, OPUS_5_6);
  assert.equal(capped.abExperiment.fallbackReason, 'arm_concurrency_capped');
});

test('historical fable-vs-astra-v1 ledger rows report without the experiment being configured', async (t) => {
  const { env } = fixture(t);
  const stateDir = env.ORCA_GOVERNOR_STATE_DIR;
  recordAbLaunch({ experimentId: 'fable-vs-astra-v1', arm: `${FABLE}:max`, dispatchId: 'ctx_old' }, { stateDir, env });
  recordAbOutcome({ dispatchId: 'ctx_old', verdict: 'pass' }, { stateDir, env });
  const { exitCode, result } = await runAb(['report', '--experiment', 'fable-vs-astra-v1', '--json'], {
    env,
    config: { policy: {} }
  });
  assert.equal(exitCode, 0);
  assert.equal(result.experimentId, 'fable-vs-astra-v1');
  assert.deepEqual(result.arms.map(({ arm, launches }) => [arm, launches]), [[`${ASTRA}:max`, 0], [`${FABLE}:max`, 1]]);
  assert.equal(result.totalOutcomes, 1);
});

test('a retired Fable arm is never auto-assigned even when redirects are cleared', async (t) => {
  const { deps } = fixture(t);
  deps.config = abConfig({ id: 'fable-vs-astra-v1', arms: [`${FABLE}:max`, `${ASTRA}:max`] });
  deps.config.policy.modelRedirects = {};
  deps.readQuotas = () => dampedHealthyRates(deps.now());
  const { decision } = await governWorkers({ selectOnly: true, task: { needs3d: true } }, deps);
  assert.equal(decision.selected.id, ASTRA);
  assert.equal(decision.abExperiment.fallbackReason, 'arm_paused_or_redirected');
});
