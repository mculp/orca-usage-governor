import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import {
  buildSavingsReport,
  runSavingsReport,
  parseClaudeUsage,
  parseCodexUsage,
  classifyTask
} from '../src/core/savings.mjs';
import { handleHashes } from '../src/core/fleet.mjs';
import { fixture, peer as remote, session, success as reply } from './fixtures.mjs';

const job = 'audit';
const secret = 'fixture-never-export';
const prompt = 'Saved fixture prompt';
const manualName = 'manual-audit-20261212';
const retiredRemoteRepo = 'id:former';
const now = () => Date.parse(at('16'));
const config = {
  hosts: { [remote]: { maxConcurrent: 2, retiredRepoIds: ['former'], repos: { repo: 'mapped' } } },
  automations: { audit: { id: 'scheduled-audit' } }
};
function files(t) {
  const { cwd } = fixture(t);
  return { dir: cwd, log: join(cwd, 'decisions.jsonl') };
}
const cutoverAt = '2026-12-12T12:00:00Z';
const at = (hour, minute = '00') => `2026-12-12T${hour}:${minute}:00Z`;
const row = (id, hour, extra = {}) => ({
  dispatchId: `ctx_${id}`,
  taskId: `task_${id}`,
  worktreeId: 'repo::/path/to/repo/routine-implementation',
  status: 'completed',
  state: 'succeeded',
  provider: 'codex',
  model: 'gpt-6-luna',
  effort: 'medium',
  dispatchedAt: at(hour),
  completedAt: at(hour, '02'),
  ...extra
});
const tokenSample = (input, output, cached = 0, cacheWrite = 0, reasoning = 0) => ({
  input,
  cached,
  cacheWrite,
  output,
  reasoning,
  total: input + output
});
const launch = (dispatchId, timestamp, extra = {}) => ({
  mode: 'launch',
  dispatchId,
  timestamp,
  finalAction: 'launched',
  launchExecuted: true,
  jevCalled: true,
  jevCostUsd: 0.002,
  jevLatencyMs: 80,
  jevUpstreamCompletionCostUsd: 0,
  jevDecisionOnlyVerified: true,
  ...extra
});
const reportInputs = () => ({
  config,
  generatedAt: at('16'),
  credentials: [secret],
  dispatches: [
    row('old', '10', {
      status: 'failed',
      state: 'stopped',
      taskTitle: `Routine fixture with secret=${secret}`,
      spec: prompt
    }),
    row('retry', '11', { retryOfDispatchId: 'ctx_old' }),
    row('baseline_claude', '11', { provider: 'claude', model: 'claude-opus-5-5', taskTitle: 'Add a test' }),
    row('complex', '11', { provider: 'claude', model: 'claude-fable-5-2', taskTitle: 'Shaders and 3D art' }),
    row('governed', '12', { model: 'gpt-6.2-sol' }),
    row('canary', '13', { worktreeId: 'repo::/path/to/repo/gov-canary-one' }),
    row('bypass', '14', { provider: 'antigravity', model: 'gemini-4-neon', taskTitle: 'Cross-lane coordination' }),
    row('remote', '14', {
      provider: 'claude',
      model: 'claude-opus-5-5',
      worktreeId: `${retiredRemoteRepo.slice(3)}::/path/to/repo/review-qa`
    }),
    row('failed_post', '15', { state: 'stopped', status: 'failed', provider: 'antigravity', model: 'gemini-4-neon' })
  ],
  decisions: [
    launch('ctx_canary', at('13'), { jevCostUsd: 0.004, jevLatencyMs: 120 }),
    launch('ctx_governed', at('12'), { quotaDeltaTokens: 754_321_987 }),
    { timestamp: at('12', '15'), mode: 'manual', finalAction: 'duplicate_blocked' },
    { timestamp: at('12', '20'), mode: 'manual-dry-run', finalAction: 'overlap_blocked', jevCalled: true },
    {
      timestamp: at('12', '30'),
      mode: 'dry-run',
      finalAction: 'deferred',
      jevCalled: true,
      jevCostUsd: 0.003,
      jevLatencyMs: 200
    },
    { timestamp: at('12', '45'), mode: 'precheck', finalAction: 'catchup_window_expired' }
  ],
  usageByDispatch: {
    ctx_old: { tokens: tokenSample(200, 30, 50, 5, 10) },
    ctx_retry: { tokens: tokenSample(500, 70, 100, 10, 20) },
    ctx_governed: { tokens: tokenSample(400, 40, 120, 0, 20), effort: 'high' },
    ctx_canary: { tokens: tokenSample(60_000_000, 10_000_000) }
  },
  automationRuns: [
    {
      automationId: config.automations.audit.id,
      runNumber: 1,
      status: 'dispatch_failed',
      errorCode: 'hooksReviewBlocked',
      usage: { status: 'unavailable', costUsd: 10 },
      outputSnapshot: prompt,
      scheduledFor: at('09')
    },
    {
      automationId: 'other',
      status: 'dispatch_failed',
      errorCode: 'hooksReviewBlocked',
      usage: { status: 'unavailable' },
      scheduledFor: at('09')
    },
    {
      automationId: config.automations.audit.id,
      runNumber: 2,
      status: 'dispatch_failed',
      errorCode: 'hooksReviewBlocked',
      usage: { status: 'available' },
      scheduledFor: at('09', '05')
    }
  ]
});

test('savings compares coherent retry chains by provider, model, task class and host and isolates canaries and bypasses', () => {
  const inputs = reportInputs();
  const report = buildSavingsReport(inputs);
  assert.deepEqual(report, buildSavingsReport(inputs));
  const { metadata, coverage, actualConsumption: actual } = report;
  assert.equal(metadata.cutoverAt, '2026-12-12T12:00:00.000Z');
  assert.deepEqual(
    [
      coverage.preCutoverDispatchCount,
      coverage.postCutoverDispatchCount,
      coverage.governedProductionCount,
      coverage.governedCanaryCount,
      coverage.ungovernedBypassCount,
      coverage.postCutoverProductionCoveragePct
    ],
    [4, 5, 1, 1, 3, 25]
  );
  const group = actual.priorComparableBaseline.find(({ provider }) => provider === 'codex');
  assert.deepEqual(
    [group.provider, group.model, group.taskClass, group.host],
    ['codex', 'gpt-6-luna', 'routine', 'local']
  );
  assert.deepEqual(
    [group.completedTasks, group.totalAttempts, group.retryAttempts, group.elapsedSecMedian, group.retryElapsedSecMean],
    [1, 2, 1, 3_720, 120]
  );
  assert.equal(group.tokenMeasuredTasks, 1);
  assert.deepEqual(group.tokensPerCompletedTask.total, { median: 800, mean: 800 });
  assert.deepEqual(group.retryTokensPerCompletedTask.cached, { median: 100, mean: 100 });
  assert.equal(
    actual.priorComparableBaseline.find(({ model }) => model === 'claude-fable-5-2').taskClass,
    'complex_3d'
  );
  assert.equal(actual.governedCanaries.tokensPerCompletedTask.total.mean, 70_000_000);
  assert.equal(actual.ungovernedPostCutover.find(({ host }) => host === remote).taskClass, 'qa');
  assert.equal(actual.ungovernedPostCutover.find(({ taskClass }) => taskClass === 'coord').provider, 'antigravity');
  assert.equal(actual.comparablePairs.length, 1);
  const { governed, deltaGovernedMinusPrior } = actual.comparablePairs[0];
  assert.equal(governed.jevOverhead.costUsdPerCompletedTask, 0.002);
  assert.equal(governed.jevOverhead.latencyMsMedian, 80);
  assert.equal(governed.jevOverhead.upstreamCompletionCostUsdTotal, 0);
  assert.equal(deltaGovernedMinusPrior.elapsedSecMedian, -1_800);
  assert.equal(deltaGovernedMinusPrior.tokensPerCompletedTask.total.mean, -360);
  assert.equal(deltaGovernedMinusPrior.retryAttemptsPerCompletedTask.mean, -0.5);
  assert.equal(
    report.dispatchAudit.find(({ dispatchId }) => dispatchId === 'ctx_remote').tokenMeasurement,
    'unmeasured'
  );
  assert.equal(report.dispatchAudit.find(({ dispatchId }) => dispatchId === 'ctx_governed').effort, 'high');
  assert.doesNotMatch(JSON.stringify(report), /fixture-never-export|Saved fixture prompt|754321987|quotaDeltaTokens/);
  for (const phrase of ['Antigravity', remote, 'small sample', 'subscription', 'Direct agent', 'In-harness agent']) {
    assert.ok(report.coverageGaps.some((gap) => gap.includes(phrase)));
  }
});

test('report treats failed automation history and blocked or deferred decisions as non-completed with separate live and dry accounting', () => {
  const { actualConsumption, metadata, modeledEstimates } = buildSavingsReport(reportInputs());
  assert.deepEqual(metadata.methodologyRules, {
    quotaDeltasExcluded: true,
    failedHistoricalJobsExcludedFromPaidSpend: true,
    canariesSegregatedFromProduction: true
  });
  const prevented = actualConsumption.preventedAndNonCompleted;
  const historical = prevented.historicalFailedAutomations;
  assert.deepEqual(
    [historical.count, historical.actualPaidCostUsd, historical.measuredTokens, historical.countedAsSavings],
    [1, 0, 0, false]
  );
  assert.deepEqual(historical.errorCodes, { hooksReviewBlocked: 1 });
  assert.equal(historical.runs[0].actualPaidCostUsd, 0);
  assert.equal(prevented.failures.preCutover[0].failedDispatches, 1);
  assert.equal(prevented.failures.postCutover[0].failedDispatches, 1);
  assert.equal(prevented.blockedDuplicates.live.duplicate_blocked, 1);
  assert.equal(prevented.blockedDuplicates.dryRun.overlap_blocked, 1);
  assert.equal(prevented.deferralsAndRefusals.live.catchup_window_expired, 1);
  assert.equal(prevented.deferralsAndRefusals.dryRun.deferred, 1);
  assert.equal(prevented.jevOverheadTotal.live.costUsdTotal, 0.006);
  assert.equal(prevented.jevOverheadTotal.live.latencyMsMedian, 100);
  assert.equal(prevented.jevOverheadTotal.dryRun.costUnknownCalls, 1);
  assert.equal(prevented.jevOverheadTotal.dryRun.upstreamCompletionCostUsdTotal, null);
  assert.equal(modeledEstimates.status, 'missing_model_prices');
});

test('modeled list-price equivalents require exact local prices and measured comparable cohorts', () => {
  const inputs = reportInputs();
  inputs.prices = {
    'codex/gpt-6-luna': { input: 2, cached: 1, cacheWrite: 2, output: 8 },
    'codex/gpt-6.2-sol': { input: 2, cached: 1, cacheWrite: 2, output: 8 }
  };
  const { actualConsumption, modeledEstimates } = buildSavingsReport(inputs);
  assert.equal(modeledEstimates.modeled, true);
  assert.equal(modeledEstimates.notActualBilling, true);
  assert.equal(modeledEstimates.status, 'available');
  assert.ok(Math.abs(modeledEstimates.comparablePairs[0].priorUsdEquivalentPerCompletedTask.mean - 0.00205) < 1e-10);
  assert.equal(modeledEstimates.comparablePairs[0].governedUsdEquivalentPerCompletedTask.mean, 0.001);
  assert.equal(actualConsumption.modeledEstimates, undefined);
  delete inputs.usageByDispatch.ctx_governed;
  const insufficient = buildSavingsReport(inputs);
  assert.equal(insufficient.modeledEstimates.status, 'insufficient_comparable_governed_production_samples');
  assert.deepEqual(insufficient.modeledEstimates.comparablePairs, []);
});

test('window and explicit cutover keep crossing chains outside comparison and hide future settlements', () => {
  const r = buildSavingsReport({
    generatedAt: at('20'),
    cutoverAt,
    since: '2026-12-12T10:00:00Z',
    until: at('14'),
    dispatches: [
      row('day_before', '09'),
      row('failed', '11', { status: 'failed', state: 'failed' }),
      row('restarted', '13', { taskId: 'task_failed' }),
      row('ongoing', '12', { completedAt: at('15') })
    ],
    decisions: [launch('ctx_restarted', at('13')), launch('ctx_ongoing', at('12'))]
  });
  assert.equal(r.coverage.preCutoverDispatchCount, 1);
  assert.equal(r.coverage.postCutoverDispatchCount, 2);
  assert.equal(r.taskAudit.find(({ chainId }) => chainId === 'ctx_failed').cohort, 'mixed');
  assert.equal(r.dispatchAudit.find(({ dispatchId }) => dispatchId === 'ctx_ongoing').status, 'open');
  assert.deepEqual(r.actualConsumption.comparablePairs, []);
  assert.equal(r.actualConsumption.comparablePairsReason, 'no_completed_governed_production_tasks');
});

test('standalone governed automation chat receipts link to local session settlement using the canonical hash', () => {
  const hash = handleHashes(session)[0];
  const r = buildSavingsReport({
    generatedAt: at('15'),
    decisions: [
      launch(null, at('12'), { mode: 'manual', trigger: 'manual', job, sessionHash: hash, worktreeName: manualName })
    ],
    sessions: [
      {
        sessionId: session,
        turnState: 'settled',
        turnOutcome: 'success',
        turnAt: at('13'),
        provider: 'codex',
        model: 'gpt-6-luna'
      }
    ],
    usageByDispatch: { [hash]: { tokens: tokenSample(500, 100) } }
  });
  assert.equal(r.coverage.governedAutomationChatCount, 1);
  assert.deepEqual(r.dispatchAudit[0].sessionHashes, [hash]);
  assert.equal(r.actualConsumption.governedProduction[0].taskClass, 'automation');
  assert.equal(r.actualConsumption.governedProduction[0].completedTasks, 1);
});

test('classification uses deterministic canary, automation, 3D, QA, coordination and implementation evidence', () => {
  for (const [input, expected] of [
    [{ worktree: 'gov-canary-fable-qa', tier: 'fable_complex' }, 'canary'],
    [{ title: 'replay harmless recursion check' }, 'canary'],
    [{ worktree: manualName, tier: 'neon_coord' }, 'automation'],
    [{ title: 'Sculpting and look-dev' }, 'complex_3d'],
    [{ displayName: 'playtest candidate', tier: 'gpt_routine' }, 'qa'],
    [{ worktree: 'regression-qa' }, 'qa'],
    [{ tier: 'neon_coord' }, 'coord'],
    [{ title: 'Fix endpoint and add tests' }, 'routine']
  ])
    assert.equal(classifyTask(input), expected);
});

test('Claude deduplicates streamed message blocks and overlapping request IDs without counting synthetic turns', async () => {
  const assistant = (message, id, req, out, model = 'claude-opus-5-5') => ({
    type: 'assistant',
    timestamp: at('10', '01'),
    requestId: req,
    message: {
      id,
      model,
      content: message,
      usage: {
        input_tokens: 10,
        output_tokens: out,
        cache_read_input_tokens: 35,
        cache_creation_input_tokens: 5
      }
    }
  });
  const rows = [
    assistant('text', 'msg_1', 'req_1', 1),
    assistant('tool', 'msg_1', 'req_1', 15),
    assistant('duplicate', 'msg_stream', 'req_1', 15),
    assistant('request missing', 'msg_stream', undefined, 15),
    assistant('second turn', 'msg_2', 'req_2', 25),
    assistant(prompt, 'fake', 'req_3', 2000, '<synthetic>'),
    { type: 'user', message: { usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } } }
  ].map(JSON.stringify);
  const measurement = await parseClaudeUsage([...rows, '{"truncated":']);
  assert.equal(measurement.turnCount, 2);
  assert.equal(measurement.model, 'claude-opus-5-5');
  assert.deepEqual(measurement.tokens, {
    input: 20,
    cached: 70,
    cacheWrite: 10,
    output: 40,
    reasoning: null,
    total: 140
  });
  assert.doesNotMatch(JSON.stringify(measurement), /Saved fixture|fixture-never-export/);
});

test('Codex reads the last cumulative event, reported model and reasoning effort', async () => {
  const count = (input, last = input) => ({
    type: 'event_msg',
    timestamp: at('10'),
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: last },
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 200,
          cache_write_input_tokens: 20,
          output_tokens: 60,
          reasoning_output_tokens: 10,
          total_tokens: input + 60
        }
      }
    }
  });
  const measurement = await parseCodexUsage(
    [
      { type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high' } },
      count(300),
      count(600, 1),
      { type: 'event_msg', payload: { type: 'token_count', info: null, quota: { usedPercent: 99 } } }
    ].map(JSON.stringify)
  );
  assert.deepEqual(measurement.tokens, tokenSample(600, 60, 200, 20, 10));
  assert.deepEqual([measurement.model, measurement.effort], ['gpt-6.2-sol', 'high']);
});

test('local native session joins attribute cumulative Codex usage to the correct reused session dispatch', async (t) => {
  const f = files(t);
  const claudeSession = '00000000-0000-4000-8000-000000000003';
  const nativeClaude = '00000000-0000-4000-8000-000000000004';
  const nativeCodex = '00000000-0000-4000-8000-000000000005';
  const projects = join(f.dir, 'projects');
  const project = join(projects, 'fixture-project');
  const rollout = join(f.dir, 'rollout.jsonl');
  const tokenEvent = (timestamp, input, output) => ({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } }
    }
  });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, nativeClaude + '.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: at('14', '01'),
      message: {
        id: 'one',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 }
      }
    })
  );
  writeFileSync(
    rollout,
    [
      { type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high' } },
      tokenEvent('2026-12-12T10:02:05Z', 1_000, 100),
      tokenEvent('2026-12-12T12:02:05Z', 1_500, 150),
      tokenEvent('2026-12-12T12:15:00Z', 2_000, 200)
    ]
      .map(JSON.stringify)
      .join('\n')
  );
  const result = await runSavingsReport(
    ['--claude-projects', projects, '--codex-db', join(f.dir, 'codex-fixture.sqlite'), '--json'],
    {
      config,
      env: {},
      now,
      readTelemetry: () => [launch('ctx_second', at('12'))],
      readAutomationHistory: () => [],
      readDispatches: () => [
        row('first', '10', { assigneeOrcaSessionId: session }),
        row('second', '12', { effectsSessionIds: JSON.stringify([session]) }),
        row('claude', '14', { assigneeOrcaSessionId: claudeSession, provider: 'claude', model: 'claude-opus-5-5' })
      ],
      readSessions: (_, ids) => {
        assert.deepEqual(ids, new Set([session, claudeSession]));
        return [
          { sessionId: session, provider: 'codex', nativeId: nativeCodex },
          { sessionId: claudeSession, provider: 'claude', nativeId: nativeClaude }
        ];
      },
      execSqlite: (cmd, argv) => {
        assert.equal(cmd, 'sqlite3');
        assert.deepEqual(argv.slice(0, 2), ['-readonly', '-json']);
        assert.match(argv[3], /rollout_path/);
        assert.ok(argv[3].includes(nativeCodex));
        return JSON.stringify([{ id: nativeCodex, rolloutPath: rollout }]);
      }
    }
  );
  assert.deepEqual(
    result.result.dispatchAudit.map(({ tokens }) => tokens.total),
    [1_100, 550, 100]
  );
  assert.equal(result.result.dispatchAudit[1].effort, 'high');
  assert.equal(result.result.dispatchAudit[2].turnCount, 1);
});

test('savings queries only read-only SQLite and local automation history when optional remote table is absent', async () => {
  const sqliteQueries = [];
  const historyCalls = [];
  const r = await runSavingsReport(['--json'], {
    config,
    env: { ORCA_USER_DATA_PATH: '/fixture/orca', OPENROUTER_API_KEY: secret },
    now,
    readTelemetry: () => [],
    execSqlite: (cmd, args) => {
      assert.equal(cmd, 'sqlite3');
      assert.deepEqual(args.slice(0, 3), ['-readonly', '-json', '/fixture/orca/orchestration.db']);
      sqliteQueries.push(args[3]);
      return '[]';
    },
    exec: (_, args, { env }) => {
      historyCalls.push(args);
      assert.equal(env.OPENROUTER_API_KEY, undefined);
      return reply({ runs: [] });
    }
  });
  assert.equal(r.exitCode, 0);
  assert.equal(sqliteQueries.length, 2);
  assert.match(sqliteQueries[1], /LEFT JOIN worker_dispatches[\s\S]*LEFT JOIN dispatch_contexts[\s\S]*LEFT JOIN tasks/);
  assert.doesNotMatch(sqliteQueries[1], /LIKE|WHERE repo IN/);
  assert.doesNotMatch(sqliteQueries[1], /\bspec\b|\bSELECT \* FROM remote_dispatches\b/);
  assert.deepEqual(
    historyCalls,
    Object.values(config.automations).map(({ id }) => [
      'automations',
      'runs',
      '--environment',
      'local',
      '--id',
      id,
      '--json'
    ])
  );
});

test('prospective snapshots append compact sanitized rows at 0600 and reject source files and their hard links', async (t) => {
  const f = files(t);
  const file = join(f.dir, 'prospective.jsonl');
  const dependency = {
    config,
    env: { OPENROUTER_API_KEY: secret },
    now: () => Date.parse(at('16')),
    readTelemetry: () => reportInputs().decisions,
    readDispatches: () => reportInputs().dispatches,
    readSessions: () => [],
    readAutomationHistory: () => reportInputs().automationRuns,
    readUsage: () => ({ usageByDispatch: reportInputs().usageByDispatch, sourcesRead: [], gaps: [] })
  };
  const args = ['--log-file', f.log, '--prospective-file', file, '--json'];
  const preview = await runSavingsReport(args, dependency);
  assert.equal(preview.result.prospectiveMeasurement.recorded, false);
  assert.equal(existsSync(file), false);
  const snapshots = await Promise.all([
    runSavingsReport([...args, '--record-prospective'], dependency),
    runSavingsReport([...args, '--record-prospective'], dependency)
  ]);
  assert.deepEqual(snapshots.map(({ result }) => result.prospectiveMeasurement.snapshotCount).sort(), [1, 2]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const raw = readFileSync(file, 'utf8');
  assert.equal(raw.trim().split('\n').map(JSON.parse).length, 2);
  assert.doesNotMatch(raw, /fixture-never-export|Saved fixture prompt|ctx_|"spec":|754321987/);
  await assert.rejects(
    runSavingsReport(['--log-file', f.log, '--prospective-file', f.log, '--record-prospective'], dependency)
  );
  writeFileSync(f.log, '{}\n');
  const alias = join(f.dir, 'alias.jsonl');
  linkSync(f.log, alias);
  await assert.rejects(
    runSavingsReport(['--log-file', f.log, '--prospective-file', alias, '--record-prospective'], dependency)
  );
  assert.equal(readFileSync(f.log, 'utf8'), '{}\n');
});

test('repo and host filters include mapped paired launches without leaking unrelated telemetry', () => {
  const input = {
    config,
    cutoverAt,
    generatedAt: at('16'),
    dispatches: [
      row('local', '12'),
      row('paired', '13', { worktreeId: 'mapped::/path/to/repo' }),
      row('other', '14', { worktreeId: 'other::/path/to/repo' })
    ],
    decisions: [launch('ctx_local', at('12')), launch('ctx_paired', at('13')), launch('ctx_other', at('14'))]
  };
  const both = buildSavingsReport({ ...input, repo: 'id:repo' });
  assert.equal(both.coverage.governedProductionCount, 2);
  const paired = buildSavingsReport({ ...input, repo: 'repo', host: remote });
  assert.deepEqual(
    paired.dispatchAudit.map((row) => row.dispatchId),
    ['ctx_paired']
  );
  assert.equal(paired.actualConsumption.preventedAndNonCompleted.jevOverheadTotal.live.calls, 1);
});

test('read-only reports tolerate partial telemetry and unavailable databases', async (t) => {
  const { deps, logFile, env } = fixture(t);
  mkdirSync(env.ORCA_GOVERNOR_STATE_DIR);
  writeFileSync(logFile, JSON.stringify(launch('ctx_missing', at('12'))) + '\n{broken');
  const report = (
    await runSavingsReport(['--json'], {
      ...deps,
      now,
      execSqlite: () => {
        throw new Error(secret);
      }
    })
  ).result;
  assert(report.coverageGaps.some((gap) => gap.includes('malformed telemetry')));
  assert(report.coverageGaps.some((gap) => gap.includes('SQLite')));
  assert.equal(report.coverage.postCutoverProductionCoveragePct, null);
  assert(!JSON.stringify(report).includes(secret));
});
