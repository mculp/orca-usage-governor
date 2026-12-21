import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runLauncher } from '../src/core/launcher.mjs';
import { runGitHooks } from '../src/core/git-hooks.mjs';
import { handleLaunchHook } from '../src/core/launch-hook.mjs';
import { createOrcaDbReader } from '../src/feed/orca-db.js';
import { collectorOrcaFacts } from '../src/feed/remote-collector.js';
import { callTool } from '../src/mcp/server.mjs';
import {
  compactProvenanceFile, formatDecisionReason, generateDecisionId, indexOrcaProvenance, isEphemeralRepoPath,
  loadProvenanceLaunches, loadProvenanceStore, normalizeSessionId, provenancePaths,
  recordCommitProvenance, recordLaunchBinding, recordRewriteProvenance, resolveCommitProvenance, startProvenanceTracking
} from '../src/provenance.js';
import { fixture, peer, session, success } from './fixtures.mjs';
import { SOL } from '../src/core/catalog.mjs';

const originTime = '2026-01-03T05:05:00Z';
const now = () => Date.parse(originTime);
const isolated = '/path/to/isolated-worktree';
const shared = '/path/to/shared-worktree';
const model = 'claude/claude-opus-5-5';

function setup(t) {
  const { cwd, env, deps, launches, logFile } = fixture(t);
  const options = { env, now, configDir: join(cwd, 'config'), stateDir: env.ORCA_GOVERNOR_STATE_DIR };
  return {
    cwd, env, deps, launches, logFile, options,
    bind: (data) => recordLaunchBinding({ model, decisionId: generateDecisionId(), host: 'local', ...data }, options),
    record: (commitSha, environment = {}, data = {}) => recordCommitProvenance({
      commitSha, worktreePath: isolated, env: environment, committedAt: originTime, ...data
    }, options),
    resolve: (sha, committedAt = originTime, labels = {}) =>
      resolveCommitProvenance({ sha, committedAt }, loadProvenanceStore(options), labels)
  };
}

test('Orca SQLite joins launch history, follow-ups, retries, isolated worktrees and worker reports', async (t) => {
  const { cwd, options, record, bind } = setup(t);
  const sqlite = (file, sql) => execFileSync('sqlite3', [join(cwd, file), sql]);
  sqlite('agent-session-domain.db', `
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL,
      adopted_native_id TEXT GENERATED ALWAYS AS (json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId')) VIRTUAL);
    INSERT INTO agent_session_records (session_id, record_json) VALUES
      ('orca_session_id:worker', '{"provider":"claude","options":{"model":"claude-opus-5-5","effort":"high"},"location":{"workspaceId":"fixture-repo::${isolated}"},"createdAt":1767416100000}'),
      ('direct', '{"provider":"antigravity","options":{"model":"gemini-fixture","effort":"high"}}');`);
  const sha = 'ab0123456789abcdef0123456789abcdef012345';
  const outside = 'ac0123456789abcdef0123456789abcdef012345';
  const ambiguous = 'ad0123456789abcdef0123456789abcdef012345';
  const remoteSha = 'ae0123456789abcdef0123456789abcdef012345';
  sqlite('orchestration.db', `
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, assignee_orca_session_id TEXT,
      assignee_handle TEXT, follow_up_of_dispatch_id TEXT, retry_of_dispatch_id TEXT, created_at TEXT NOT NULL,
      completed_at TEXT, status TEXT NOT NULL);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, effects TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE remote_dispatches (dispatch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, run_id TEXT NOT NULL,
      environment_id TEXT NOT NULL, task_id TEXT NOT NULL, worktree_id TEXT, last_report TEXT, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL DEFAULT 'worker', to_handle TEXT NOT NULL DEFAULT 'owner',
      payload TEXT, subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', type TEXT NOT NULL,
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO dispatch_contexts VALUES
      ('root','task','worker',NULL,NULL,NULL,'2026-01-03 05:00:00','2026-01-03 05:08:00','completed'),
      ('follow','task','structured-agent-session-worker',NULL,'root',NULL,'2026-01-03 05:10:00','2026-01-03 05:20:00','completed'),
      ('retry','task','retry-session',NULL,NULL,'follow','2026-01-03T05:21:00Z','2026-01-03T05:24:00Z','completed'),
      ('other','task','other-session',NULL,NULL,NULL,'2026-01-03T05:00:00Z','2026-01-03T05:10:00Z','completed');
    INSERT INTO worker_dispatches (dispatch_id, worktree_id, effects) VALUES
      ('root','fixture-repo::${isolated}','[{"kind":"worktree","action":"created_child","id":"fixture-repo::${isolated}"}]'),
      ('other','fixture-repo::${shared}','[{"kind":"worktree","action":"reused","id":"fixture-repo::${shared}"}]');
    INSERT INTO remote_dispatches VALUES ('remote','conversation','run','env','task','fixture-repo::${shared}',
      'Committed ${remoteSha}', 'completed', '2026-01-03T05:00:00Z', '2026-01-03T05:08:00Z');
    INSERT INTO messages (id, payload, subject, body, type) VALUES
      ('msg1','{"dispatchId":"root"}','Finished ${sha}', 'Also ${outside} ${ambiguous} 1234567 defaced. Private fixture text.', 'worker_done'),
      ('msg2','{"dispatchId":"other"}','Ready','${ambiguous}', 'merge_ready'),
      ('msg3','{"dispatchId":"other"}','Ignored','${sha}', 'status'),
      ('msg4','not-json','Ignored','${sha}', 'merge_ready');`);
  mkdirSync(options.stateDir, { recursive: true });
  writeFileSync(join(options.stateDir, 'decisions.jsonl'), [
    { dispatchId: 'root', action: 'launched', decisionId: 'first', selected: { id: model, effort: 'high' },
      tier: 'fable_complex', downgradeReason: 'model_redirected', jevCalled: true, jevConfidence: 0.96 },
    { dispatchId: 'other', launchExecuted: true, decisionId: 'second', model: 'codex/fixture' },
    { dispatchId: 'remote', launchExecuted: true, decisionId: 'remote-decision', model: 'codex/remote-fixture' }
  ].map((row) => JSON.stringify(row)).join('\n'));
  const read = createOrcaDbReader({ orcaDataDir: cwd });
  const facts = await read();
  assert.equal(await read(), facts);
  assert.equal(facts.sessionModels.get('worker').worktreePath, isolated);
  assert.equal(facts.sessionDispatches.get('retry-session')[0].rootDispatchId, 'root');
  assert.deepEqual(facts.dispatchMeta.get('root').reportedShas, [sha, outside, ambiguous]);
  const summary = await collectorOrcaFacts(facts, new Map([['fixture-repo', [{ key: 'local:sample' }]]]));
  assert(!JSON.stringify(summary).includes('Private fixture text'));
  assert(!JSON.stringify(summary).includes(isolated));
  assert.equal((await createOrcaDbReader({ orcaDataDir: join(cwd, 'missing') })()).dispatchMeta.size, 0);

  assert.equal(record('pre-tracking', { ORCA_AGENT_SESSION_ID: 'worker' }).provenanceStatus, 'ungoverned_agent');
  record('follow-up', { ORCA_AGENT_SESSION_ID: 'worker' }, { committedAt: '2026-01-03T05:15:00Z' });
  record('retry', { ORCA_AGENT_SESSION_ID: 'retry-session' }, { committedAt: '2026-01-03T05:22:00Z' });
  record('worktree-match');
  record('shared-main', {}, { worktreePath: shared });
  record('direct', { ORCA_AGENT_SESSION_ID: 'direct' });
  bind({ dispatchId: 'exact', model: 'codex/exact', sessionId: 'worker' });
  record('exact', { ORCA_AGENT_SESSION_ID: 'worker' });
  recordRewriteProvenance([{ oldSha: 'exact', newSha: 'rewritten' }], {}, options);
  const store = loadProvenanceStore(options);
  const orcaFacts = indexOrcaProvenance([{ summary, host: 'local' }], loadProvenanceLaunches(options), Date.parse('2026-01-03T05:30:00Z'));
  const resolve = (sha, committedAt = originTime, projectKey = 'local:sample') =>
    resolveCommitProvenance({ sha, committedAt, projectKey }, store, {}, { orcaFacts });
  const upgraded = resolve('pre-tracking');
  assert.equal(upgraded.status, 'governed');
  assert.equal(upgraded.decisionId, 'first');
  assert.equal(upgraded.matchSource, 'orca_session_dispatch');
  assert.equal(upgraded.effort, 'high');
  assert.equal(upgraded.jevConfidence, 0.96);
  assert.match(upgraded.reasonText, /redirected Fable 5\.2 to Opus 5\.5/);
  assert.equal(resolve('follow-up', '2026-01-03T05:15:00Z').dispatchId, 'root');
  assert.equal(resolve('retry', '2026-01-03T05:22:00Z').dispatchId, 'root');
  assert.equal(resolve('worktree-match').matchSource, 'orca_worktree_dispatch');
  assert.equal(resolve('shared-main').status, 'manual');
  assert.equal(resolve('rewritten').matchSource, 'rewrite_chain');
  assert.equal(resolve('rewritten').model, 'exact');
  assert.equal(resolve(sha).matchSource, 'historical_worker_report');
  assert.equal(resolve(sha, originTime, 'local:other').status, 'not_recorded');
  assert.equal(resolve(outside, '2026-01-03T05:25:00Z').status, 'not_recorded');
  assert.equal(resolve(ambiguous).status, 'not_recorded');
  assert.equal(resolve(remoteSha).dispatchId, 'remote');
  const direct = resolve('direct');
  assert.equal(direct.status, 'ungoverned_agent');
  assert.equal(direct.harness, 'antigravity');
  assert.equal(direct.harnessLabel, 'Antigravity');
  assert.equal(direct.modelId, 'antigravity/gemini-fixture');
  assert.equal(direct.effort, 'high');
  assert.equal(direct.reasonText, 'Ungoverned agent launch — Orca ran Antigravity gemini-fixture (high) directly without a governor decision.');
});

test('an exact dispatch ID wins over session, terminal, and isolated worktree evidence', (t) => {
  const { bind, record, resolve, options } = setup(t);
  const sessionBinding = bind({ sessionId: session, worktreePath: isolated, isIsolatedWorktree: true });
  const terminalBinding = bind({ terminalHandle: 'sample-pane' });
  const dispatchBinding = bind({ dispatchId: 'ctx_sample', worktreePath: shared, targetHost: peer, autoOffloaded: true });
  const row = record('commit-a', {
    ORCA_DISPATCH_ID: dispatchBinding.dispatchId, ORCA_AGENT_SESSION_ID: session, ORCA_TERMINAL_HANDLE: 'sample-pane'
  });
  assert.notEqual(dispatchBinding.decisionId, sessionBinding.decisionId);
  assert.notEqual(dispatchBinding.decisionId, terminalBinding.decisionId);
  assert.equal(row.bindingId, dispatchBinding.bindingId);
  assert.equal(row.matchSource, 'dispatch_id');
  const result = resolve('commit-a', originTime, { [peer]: 'Build machine' });
  assert.equal(result.status, 'governed');
  assert.equal(result.decisionId, dispatchBinding.decisionId);
  assert.equal(result.harnessLabel, 'Claude Code');
  assert.equal(result.modelId, model);
  assert.match(result.reasonText, /Automatically offloaded to Build machine/);
  for (const name of ['launch-bindings.jsonl', 'commit-provenance.jsonl', 'provenance-meta.json']) {
    assert.equal(statSync(join(options.stateDir, name)).mode & 0o777, 0o600);
  }
  const raw = readFileSync(join(options.stateDir, 'commit-provenance.jsonl'), 'utf8');
  assert(!raw.includes(shared) && !raw.includes(isolated) && !raw.includes(peer));
});

test('session normalization preserves identity, and terminal matches require an exact handle', (t) => {
  const { bind, record } = setup(t);
  const chosen = bind({ sessionId: '  orca_session_id:structured-agent-session-' + session + ' ', terminalHandle: 'term_exact' });
  const other = bind({ terminalHandle: 'term_other' });
  assert.equal(normalizeSessionId('  orca_session_id:structured-agent-session-' + session + '  '), session);
  assert.equal(normalizeSessionId('orca_session_id:  '), null);
  assert.match(generateDecisionId(), /^dec_[\da-f-]{36}$/);
  assert.equal(record('session', { ORCA_AGENT_SESSION_ID: session, ORCA_TERMINAL_HANDLE: 'term_other' }).bindingId, chosen.bindingId);
  const terminal = record('terminal', { ORCA_TERMINAL_HANDLE: 'term_other' });
  assert.equal(terminal.bindingId, other.bindingId);
  assert.equal(terminal.matchSource, 'terminal_handle');
  assert.equal(record('terminal-substring', { ORCA_TERMINAL_HANDLE: 'other' }).provenanceStatus, 'ungoverned_agent');
});

test('only recent isolated paths qualify, with up to five minutes of clock skew', (t) => {
  const { bind, record } = setup(t);
  bind({ worktreePath: shared, isIsolatedWorktree: false });
  bind({ worktreePath: isolated, isIsolatedWorktree: true, timestamp: '2026-01-01T00:00:00Z' });
  bind({ worktreePath: isolated, isIsolatedWorktree: true, timestamp: '2026-01-03T05:10:01Z' });
  assert.equal(record('outside-window').provenanceStatus, 'manual');
  const chosen = bind({ worktreePath: isolated, isIsolatedWorktree: true, timestamp: '2026-01-03T05:10:00Z' });
  assert.equal(record('inside-window').bindingId, chosen.bindingId);
  assert.equal(record('inside-window').matchSource, 'isolated_worktree');
  assert.equal(record('shared', {}, { worktreePath: shared }).provenanceStatus, 'manual');
  assert.equal(record('substring', {}, { worktreePath: isolated + '/nested' }).provenanceStatus, 'manual');
});

test('unmatched agent evidence and manual commits retain distinct honest reasons', (t) => {
  const { record, resolve } = setup(t);
  record('agent', { ORCA_AGENT_SESSION_ID: session });
  record('owner', { ORCA_DISPATCH_ID: 'ctx_unmatched' });
  const agent = resolve('agent');
  const owner = resolve('owner');
  assert.equal(agent.status, 'ungoverned_agent');
  assert.equal(agent.matchSource, 'env_agent_unmatched');
  assert.equal(agent.reasonText, 'Ungoverned agent launch — no governor decision recorded.');
  assert.equal(owner.status, 'manual');
  assert.equal(owner.matchSource, 'no_agent_env');
  assert.equal(owner.reasonText, 'Owner / manual commit — no governor decision.');
  for (const row of [agent, owner]) {
    assert.equal(row.harness, null);
    assert.equal(row.model, null);
  }
});

test('rewrite pairs preserve every link, overriding the post-commit row for an amend', (t) => {
  const { options, bind, record, resolve } = setup(t);
  const chosen = bind({ sessionId: session, jevCalled: true, jevTier: 'fable_complex', jevConfidence: 0.96 });
  const original = record('sha-a', { ORCA_AGENT_SESSION_ID: session });
  record('sha-b');
  const [amend, rebase] = recordRewriteProvenance([
    { oldSha: 'sha-a', newSha: 'sha-b' }, { oldSha: 'sha-b', newSha: 'sha-c' },
    { oldSha: 'unknown', newSha: 'sha-d' }
  ], {}, options);
  assert.deepEqual(amend, { ...original, commitSha: 'sha-b', rewrittenFrom: 'sha-a', matchSource: 'rewrite_chain' });
  assert.deepEqual(rebase, { ...amend, commitSha: 'sha-c', rewrittenFrom: 'sha-b' });
  assert.equal(resolve('sha-c').decisionId, chosen.decisionId);
  assert.equal(resolve('sha-c').matchSource, 'rewrite_chain');
  assert.equal(resolve('sha-d').status, 'not_recorded');
});

test('unrecorded commits distinguish pre-tracking history from later gaps', (t) => {
  const { options, resolve } = setup(t);
  const before = 'Not recorded — committed before provenance tracking started.';
  const missing = 'Not recorded — no provenance record captured for this commit.';
  assert.equal(resolve('missing', '2026-01-04T00:00:00Z').reasonText, before);
  assert.equal(startProvenanceTracking(options), new Date(now()).toISOString());
  assert.equal(resolve('missing', '2026-01-03T05:04:59Z').reasonText, before);
  const row = resolve('missing', originTime);
  assert.equal(row.status, 'not_recorded');
  assert.equal(row.harness, null);
  assert.equal(row.model, null);
  assert.equal(row.reasonText, missing);
});

test('plain-English reasons explain current and legacy decisions', () => {
  const actual = formatDecisionReason({
    model, tier: 'fable_complex', jevCalled: true, jevConfidence: 0.926,
    downgradeReason: 'model_redirected', redirectFrom: 'claude/claude-fable-5-2', redirectReason: 'Fable paused',
    targetHost: peer, autoOffloaded: true, origin: 'qa'
  }, { [peer]: 'Build machine' });
  assert.match(actual.reasonText, /Claude Code \/ Opus 5\.5/);
  assert.match(actual.reasonText, /TypeSafe Jev.*93% confidence/);
  assert.match(actual.reasonText, /redirected Fable 5\.2 to Opus 5\.5 \(Fable paused\)/);
  assert(actual.reasonFactors.includes('Automatically offloaded to Build machine'));
  assert(actual.reasonFactors.includes('QA launch'));
  const legacy = formatDecisionReason({
    model: 'codex/gpt-6-luna', host: 'local', origin: 'automation',
    downgradeReason: 'quota_fallback', fallbackReason: 'jev_timeout'
  });
  assert.match(legacy.reasonText, /insufficient quota.*TypeSafe Jev timed out/);
  assert.match(legacy.reasonText, /Placed on the local host.*Scheduled job launch/);
});

test('override prose names the caller and reason when recorded', () => {
  const base = { model, effort: 'high', overrideUsed: true, host: 'local', origin: 'cli' };
  const suffix = ' Placed on the local host. Command-line launch.';
  const requested = '(governor did not choose): requested Claude Code / Opus 5.5 (high) — ';
  const cases = [
    [{ callerActor: 'Sample Bot', overrideReason: 'Compare compiler output' },
      `Override by Sample Bot ${requested}Compare compiler output.`, 'Sample Bot', 'Compare compiler output'],
    [{ callerActor: 'owner' }, `Override by owner ${requested}no override reason recorded.`, 'owner', 'Not recorded'],
    [{}, `Manual override ${requested}caller and override reason were not recorded.`, 'an unrecorded caller', 'Not recorded'],
    [{ overrideReason: 'Compare compiler output' }, `Manual override ${requested}Compare compiler output.`,
      'an unrecorded caller', 'Compare compiler output']
  ];
  for (const [input, expected, actor, why] of cases) {
    const { reasonText, reasonFactors } = formatDecisionReason({ ...base, ...input });
    assert.equal(reasonText, expected + suffix);
    assert.doesNotMatch(reasonText, /\bselected\b/i);
    assert(reasonFactors.includes(`Requested by ${actor}`));
    assert(reasonFactors.includes(`Override reason: ${why}`));
  }
  const redirect = formatDecisionReason({ ...base, redirectFrom: 'claude/claude-fable-5-2' });
  assert.match(redirect.reasonText, /requested Claude Code \/ Fable 5\.2.*Policy routed the request to Claude Code \/ Opus 5\.5/);
});

test('CLI override reasons are captured in decisions, bindings and commits', async (t) => {
  const { env, options, deps, launches, logFile, record, resolve } = setup(t);
  env.ORCA_BOT_NAME = 'Sample Bot';
  const args = ['--spec', 'Run the sample', '--override', SOL + ':high'];
  const { result } = await runLauncher([...args, '--launch', '--override-reason', '  Compare compiler output  '], deps);
  assert.equal(result.launchExecuted, true);
  assert.equal(result.bindingWritten, true);
  const decision = JSON.parse(readFileSync(logFile, 'utf8'));
  const binding = JSON.parse(readFileSync(join(options.stateDir, 'launch-bindings.jsonl'), 'utf8'));
  const commit = record('overridden', { ORCA_DISPATCH_ID: result.dispatchId });
  const resolved = resolve('overridden');
  for (const row of [decision, binding, commit, resolved]) {
    assert.equal(row.callerActor, 'Sample Bot');
    assert.equal(row.overrideReason, 'Compare compiler output');
    assert.match(row.reasonText, /Override by Sample Bot \(governor did not choose\)/);
  }
  assert.equal(launches.length, 1);
  assert(!launches[0].args.some((arg) => /override-reason|Compare compiler output/.test(arg)));
  const credential = 'sample credential value';
  env.TEST_ACCESS_TOKEN = credential;
  const redacted = await callTool('governor_select', {
    summary: 'Compare alternatives', override: SOL + ':high', overrideReason: 'Temporary exception ' + credential
  }, deps);
  assert.equal(redacted.overrideReason, '[redacted]');
  assert(!readFileSync(logFile, 'utf8').includes(credential));
  const capped = await callTool('governor_select', {
    summary: 'Compare alternatives', override: SOL + ':high', overrideReason: 'keep '.repeat(50)
  }, deps);
  assert.equal(capped.overrideReason.length, 199);
  const help = execFileSync(process.execPath, ['bin/orca-governor.mjs', 'select', '--help'], { encoding: 'utf8' });
  assert.match(help, /--override-reason TEXT/);
  const cli = spawnSync(process.execPath, ['bin/orca-governor.mjs', 'select', '--summary', 'Sample',
    '--origin', 'owner', '--override', SOL + ':high', '--override-reason', '  Temporary exception  '], {
    env: { HOME: env.HOME, ORCA_GOVERNOR_STATE_DIR: options.stateDir, ORCA_GOVERNOR_DEPTH: '1' }, encoding: 'utf8'
  });
  assert.equal(cli.status, 1);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.action, 'recursion_blocked');
  assert.equal(parsed.callerActor, 'owner');
  assert.equal(parsed.overrideReason, 'Temporary exception');
});

test('omitting the override reason allows CLI and MCP launches through the Orca hook', async (t) => {
  const override = SOL + ':high';
  for (const origin of ['cli', 'mcp']) {
    const { deps, launches } = setup(t);
    const result = origin === 'cli'
      ? (await runLauncher(['--spec', 'Run the CLI sample', '--launch', '--override', override], deps)).result
      : await callTool('governor_launch', { spec: 'Run the MCP sample', launch: true, override }, deps);
    assert.equal(result.action, 'launched', `${origin} launch reported ${result.reason}`);
    assert.equal(result.launchAllowed, true);
    assert.equal(result.launchExecuted, true);
    assert.equal(result.overrideUsed, true);
    assert.equal(result.overrideReason, null);
    assert.equal(launches.length, 1);
    assert(!launches[0].args.some((arg) => arg.includes('override-reason')));
    const hook = handleLaunchHook({
      event: { agent: 'codex', command: `codex --model ${SOL.split('/')[1]} --effort high`, env: launches[0].options.env },
      workspaceHost: { hostId: 'local' }, policy: { hookMode: 'enforce' }
    }, { record: false });
    assert.equal(hook.action, 'pass');
    assert.equal(hook.decision.selected.id, SOL);
  }
});

test('Orca resolves override callers from creator workspaces before dispatch fallbacks', async (t) => {
  const { cwd, deps, env, options, bind, record } = setup(t);
  const sqlite = (file, sql) => execFileSync('sqlite3', [join(cwd, file), sql]);
  sqlite('agent-session-domain.db', `
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
    INSERT INTO agent_session_records VALUES ('creator', '{"location":{"workspaceId":"folder:sample"}}');`);
  sqlite('orchestration.db', `
    CREATE TABLE dispatch_contexts (id TEXT, assignee_orca_session_id TEXT, assignee_handle TEXT,
      follow_up_of_dispatch_id TEXT, retry_of_dispatch_id TEXT, created_at TEXT, completed_at TEXT, status TEXT,
      creator_orca_session_id TEXT, creator_handle TEXT, starter_person TEXT, acts_for TEXT);
    INSERT INTO dispatch_contexts VALUES
      ('history',NULL,NULL,NULL,NULL,NULL,NULL,'dispatched','orca_session_id:creator','bot:Other Bot','owner',NULL),
      ('owner',NULL,NULL,NULL,NULL,NULL,NULL,'dispatched',NULL,'peer:fixture','owner',NULL),
      ('unknown',NULL,NULL,NULL,NULL,NULL,NULL,'dispatched',NULL,'peer:fixture',NULL,'owner'),
      ('remote',NULL,NULL,NULL,NULL,NULL,NULL,'dispatched','unknown-creator',NULL,NULL,NULL);
    CREATE TABLE remote_dispatches (dispatch_id TEXT, worktree_id TEXT, last_report TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, creator_orca_session_id TEXT, creator_handle TEXT);
    INSERT INTO remote_dispatches VALUES ('remote',NULL,NULL,'completed',NULL,NULL,'orca_session_id:creator','bot:Remote Bot');`);
  const workspaceBots = new Map([['folder:sample', 'Sample Bot']]);
  const facts = await createOrcaDbReader({ orcaDataDir: cwd, workspaceBots, env })();
  assert.equal(facts.dispatchMeta.get('history').creatorActor, 'Sample Bot');
  assert.equal(facts.dispatchMeta.get('owner').creatorActor, 'owner');
  assert.equal(facts.dispatchMeta.get('unknown').creatorActor, null);
  assert.equal(facts.dispatchMeta.get('remote').creatorActor, 'Sample Bot');
  bind({ dispatchId: 'history', overrideUsed: true });
  record('historical-override', { ORCA_DISPATCH_ID: 'history' });
  assert.match(loadProvenanceStore(options).commits.get('historical-override').reasonText, /Manual override/);
  const summary = await collectorOrcaFacts(facts, new Map());
  const history = indexOrcaProvenance([{ summary, host: 'local' }], loadProvenanceLaunches(options));
  const resolved = resolveCommitProvenance({ sha: 'historical-override', committedAt: originTime },
    loadProvenanceStore(options), {}, { orcaFacts: history });
  assert.equal(resolved.callerActor, 'Sample Bot');
  assert.match(resolved.reasonText, /Override by Sample Bot \(governor did not choose\)/);

  const launched = await callTool('governor_select', { summary: 'Sample', override: SOL + ':high' }, {
    ...deps, workspaceBots, env: { ...env, ORCA_DATA_DIR: cwd, ORCA_AGENT_SESSION_ID: 'orca_session_id:creator' }
  });
  assert.equal(launched.callerActor, 'Sample Bot');
});

test('governed rewrites inherit missing override attribution from the root dispatch and binding', (t) => {
  const { options, bind, record } = setup(t);
  bind({ dispatchId: 'root', overrideUsed: true, overrideReason: 'Compare compiler output' });
  bind({ dispatchId: 'follow-up', overrideUsed: true });
  record('original', { ORCA_DISPATCH_ID: 'follow-up' }, { host: 'local' });
  recordRewriteProvenance([{ oldSha: 'original', newSha: 'rewritten' }], {}, options);
  const store = loadProvenanceStore(options);
  assert.match(store.commits.get('rewritten').reasonText, /caller and override reason were not recorded/);
  const facts = indexOrcaProvenance([
    { host: 'local', summary: { dispatchWorktrees: { root: { creatorActor: 'bot-alpha' } } } },
    { host: 'paired', summary: { dispatchWorktrees: {
      root: { creatorActor: null }, 'follow-up': { followUpOf: 'root', creatorActor: null }
    } } }
  ], loadProvenanceLaunches(options));
  const resolved = resolveCommitProvenance({ sha: 'rewritten', committedAt: originTime }, store,
    { local: 'Primary', paired: 'Paired runner' }, { orcaFacts: facts, sourceHost: 'paired' });
  assert.equal(resolved.matchSource, 'rewrite_chain');
  assert.equal(resolved.dispatchId, 'follow-up');
  assert.equal(resolved.callerActor, 'bot-alpha');
  assert.equal(resolved.overrideReason, 'Compare compiler output');
  assert.match(resolved.reasonText, /^Override by bot-alpha .*Compare compiler output\. Placed on Paired runner\.$/);
});

test('paired worker fallback uses the exact dispatch and keeps raw launch details private', async (t) => {
  const { options, logFile, deps, record } = setup(t);
  const operations = [];
  const path = '/path/to/paired-worktree';
  const receiptId = 'demo::' + path;
  deps.config.policy.autoOffloadEnabled = false;
  deps.resolveRemoteRepo = () => 'id:sample-target';
  deps.exec = (_, args) => {
    operations.push(args);
    if (args[1] === 'worker-start') return success({ state: 'ready', dispatchId: 'ctx_paired' });
    if (args[1] === 'worker-show') return success({
      worker: { dispatchId: 'ctx_paired', worktreeId: receiptId, effects: [
        { kind: 'worktree', action: 'created_top_level', id: receiptId }
      ] }
    });
    if (args[1] === 'create') {
      assert.equal(args[args.indexOf('--worktree') + 1], 'id:' + receiptId);
      assert(!args[args.indexOf('--command') + 1].includes(path));
      return success({ handle: 'sample-write' });
    }
    if (args[1] === 'read') return success({ terminal: { tail: ['GOVERNOR_BINDING_WRITTEN'] } });
    if (['wait', 'close'].includes(args[1])) return success({});
    assert.fail('Unexpected Orca operation');
  };
  const { result } = await runLauncher([
    '--launch', '--spec', 'Sample work', '--worktree', 'new-top-level', '--on', peer
  ], deps);
  assert.equal(result.pairedBindingWritten, true);
  assert.deepEqual(operations.map((args) => args[1]), ['worker-start', 'worker-show', 'create', 'wait', 'read', 'close']);
  assert(operations[1].includes(peer) && operations[1].includes('ctx_paired'));
  const row = JSON.parse(readFileSync(join(options.stateDir, 'launch-bindings.jsonl'), 'utf8'));
  const telemetry = readFileSync(logFile, 'utf8');
  assert.equal(row.targetHost, peer);
  assert.equal(row.worktreePath, path);
  assert.equal(row.decisionId, JSON.parse(telemetry).decisionId);
  assert(!telemetry.includes(peer) && !telemetry.includes(path));
  assert.equal(record('paired-commit', {}, { worktreePath: path }).matchSource, 'isolated_worktree');
});

test('git install, commit and amend chain existing hooks and preserve configuration on uninstall', (t) => {
  const { options, cwd, env } = setup(t);
  // Use a non-ephemeral workspace subdirectory so the real-repo hook path is exercised.
  const realBase = mkdtempSync(join(process.cwd(), '.git-hook-test-'));
  t.after(() => rmSync(realBase, { recursive: true, force: true }));
  const repo = join(realBase, 'repo');
  mkdirSync(repo);
  const gitEnv = { ...process.env, ...env, GIT_CONFIG_GLOBAL: join(cwd, 'global-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['ORCA_AGENT_SESSION_ID', 'ORCA_TERMINAL_HANDLE', 'ORCA_DISPATCH_ID']) delete gitEnv[name];
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  const gitOpts = { ...options, env: gitEnv, now: Date.now };
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const legacyPath = join(cwd, 'previous-hooks');
  git('config', '--global', 'core.hooksPath', legacyPath);
  assert.equal(runGitHooks(['install', '--json'], gitOpts).exitCode, 1);
  for (const [hook, body] of [
    ['post-commit', 'pwd > chained-commit'],
    ['post-rewrite', 'printf "%s\\n" "$@" > chained-rewrite; cat >> chained-rewrite']
  ]) {
    const file = join(repo, '.git', 'hooks', hook);
    writeFileSync(file, '#!/bin/sh\n' + body + '\n');
    chmodSync(file, 0o700);
  }
  assert.equal(runGitHooks(['install', '--force', '--json'], gitOpts).result.installed, true);
  assert.equal(runGitHooks(['status', '--json'], gitOpts).result.installed, true);
  git('commit', '-qm', 'initial', '--allow-empty');
  const old = git('rev-parse', 'HEAD');
  git('commit', '--amend', '-qm', 'amended', '--allow-empty');
  const sha = git('rev-parse', 'HEAD');
  const record = loadProvenanceStore(options).commits.get(sha);
  assert.equal(record.provenanceStatus, 'manual');
  assert.equal(record.rewrittenFrom, old);
  assert.equal(readFileSync(join(repo, 'chained-commit'), 'utf8').trim(), git('rev-parse', '--show-toplevel'));
  assert.deepEqual(readFileSync(join(repo, 'chained-rewrite'), 'utf8').trim().split('\n'), [
    'amend', old + ' ' + sha
  ]);

  // Installed hooks skip ephemeral temp repos silently (zero lines appended).
  const tempRepo = join(cwd, 'temp-repo');
  mkdirSync(tempRepo);
  const commitsFile = provenancePaths(options).commits;
  const beforeLines = readFileSync(commitsFile, 'utf8').trim().split('\n').length;
  execFileSync('git', ['init', '-q'], { cwd: tempRepo, env: gitEnv });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: tempRepo, env: gitEnv });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: tempRepo, env: gitEnv });
  execFileSync('git', ['commit', '-qm', 'synthetic', '--allow-empty'], { cwd: tempRepo, env: gitEnv });
  execFileSync('git', ['commit', '--amend', '-qm', 'synthetic-amend', '--allow-empty'], { cwd: tempRepo, env: gitEnv });
  const afterLines = readFileSync(commitsFile, 'utf8').trim().split('\n').length;
  assert.equal(afterLines, beforeLines);

  // Back-to-back identical provenance writes are deduplicated.
  recordCommitProvenance({ commitSha: sha, worktreePath: repo, env: {}, committedAt: originTime }, options);
  recordCommitProvenance({ commitSha: sha, worktreePath: repo, env: {}, committedAt: originTime }, options);
  assert.equal(readFileSync(commitsFile, 'utf8').trim().split('\n').length, beforeLines);
  const dupSha = 'd'.repeat(40);
  recordCommitProvenance({ commitSha: dupSha, worktreePath: repo, env: {}, committedAt: originTime }, options);
  recordCommitProvenance({ commitSha: dupSha, worktreePath: repo, env: {}, committedAt: originTime }, options);
  assert.equal(readFileSync(commitsFile, 'utf8').trim().split('\n').length, beforeLines + 1);

  assert.equal(runGitHooks(['uninstall', '--json'], gitOpts).result.installed, false);
  assert.equal(git('config', '--global', '--get', 'core.hooksPath'), legacyPath);
  const failed = spawnSync(process.execPath, [new URL('../bin/orca-governor-git-hook.mjs', import.meta.url).pathname, 'post-commit'], { cwd });
  assert.equal(failed.status, 0);
});

test('isEphemeralRepoPath skips temp and nested run paths and allows real repos', () => {
  assert.equal(isEphemeralRepoPath('/tmp/synthetic-repo', {}), true);
  assert.equal(isEphemeralRepoPath('/private/tmp/synthetic-repo', {}), true);
  assert.equal(isEphemeralRepoPath('/var/folders/ab/cd/T/test-repo', {}), true);
  assert.equal(isEphemeralRepoPath('/private/var/folders/ab/cd/T/test-repo', {}), true);
  assert.equal(isEphemeralRepoPath(join(tmpdir(), 'nested-repo'), {}), true);
  assert.equal(isEphemeralRepoPath('/srv/work/.giraffe/runs/run-123/worktree', {}), true);
  assert.equal(isEphemeralRepoPath('/srv/work/.tmp/repo', {}), true);
  assert.equal(isEphemeralRepoPath('/srv/work/.pytest_cache/repo', {}), true);
  assert.equal(isEphemeralRepoPath('/srv/work/node_modules/pkg', {}), true);
  assert.equal(isEphemeralRepoPath('/srv/repos/real-project', { ORCA_GOVERNOR_DISABLE_HOOKS: '1' }), true);

  assert.equal(isEphemeralRepoPath('/srv/repos/project-a', {}), false);
  assert.equal(isEphemeralRepoPath('/srv/workspace/project-b', {}), false);
  assert.equal(isEphemeralRepoPath('/opt/workspace/project-c', {}), false);
  assert.equal(isEphemeralRepoPath('/srv/repos/tmp-helper', {}), false);
});

test('loadProvenanceStore reads incrementally and compactProvenanceFile deduplicates safely with 0600 mode', (t) => {
  const { options } = setup(t);
  const paths = provenancePaths(options);
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const recentTs = new Date(now() - 24 * 60 * 60_000).toISOString();
  const expiredTs = new Date(now() - 60 * 24 * 60 * 60_000).toISOString();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaOld = 'c'.repeat(40);
  const rows = [
    { commitSha: shaA, provenanceStatus: 'manual', committedAt: recentTs },
    { commitSha: shaA, provenanceStatus: 'governed', decisionId: 'dec_1', dispatchId: 'ctx_1', committedAt: recentTs },
    { commitSha: shaA, provenanceStatus: 'manual', committedAt: recentTs },
    { commitSha: shaOld, provenanceStatus: 'manual', committedAt: expiredTs },
    ...Array.from({ length: 120 }, () => ({ commitSha: shaA, provenanceStatus: 'manual', committedAt: recentTs }))
  ];
  writeFileSync(paths.commits, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o644 });

  const first = loadProvenanceStore(options);
  assert.equal(first.commits.get(shaA).provenanceStatus, 'governed');
  assert.equal(first.commits.get(shaA).decisionId, 'dec_1');
  assert.equal(first.commits.has(shaOld), true);

  // Append a new commit and verify incremental read picks it up.
  const appended = JSON.stringify({ commitSha: shaB, provenanceStatus: 'ungoverned_agent', committedAt: recentTs }) + '\n';
  writeFileSync(paths.commits, appended, { flag: 'a' });
  const second = loadProvenanceStore(options);
  assert.equal(second.commits.get(shaB).provenanceStatus, 'ungoverned_agent');
  assert.equal(second.commits.get(shaA).provenanceStatus, 'governed');

  // Trigger compaction on duplicate ratio, keeping governed row and dropping expired row.
  const result = compactProvenanceFile({ ...options, minLines: 10, maxDupRatio: 2 });
  assert.equal(result.compacted, true);
  assert.equal(result.droppedExpired, 1);
  assert.equal(result.uniqueShas, 2);
  assert.equal(statSync(paths.commits).mode & 0o777, 0o600);
  assert.equal(existsSync(paths.commits), true);
  const reloaded = loadProvenanceStore(options);
  assert.equal(reloaded.commits.size, 2);
  assert.equal(reloaded.commits.get(shaA).provenanceStatus, 'governed');
  assert.equal(reloaded.commits.get(shaB).provenanceStatus, 'ungoverned_agent');
  assert.equal(reloaded.commits.has(shaOld), false);
});
