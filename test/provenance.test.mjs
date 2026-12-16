import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runLauncher } from '../src/core/launcher.mjs';
import { runGitHooks } from '../src/core/git-hooks.mjs';
import {
  formatDecisionReason, generateDecisionId, loadProvenanceStore, normalizeSessionId,
  recordCommitProvenance, recordLaunchBinding, recordRewriteProvenance, resolveCommitProvenance, startProvenanceTracking
} from '../src/provenance.js';
import { fixture, peer, session, success } from './fixtures.mjs';

const originTime = '2026-01-03T05:05:00Z';
const now = () => Date.parse(originTime);
const isolated = '/path/to/isolated-worktree';
const shared = '/path/to/shared-worktree';
const model = 'claude/claude-opus-5-5';

function setup(t) {
  const { cwd, env, deps, logFile } = fixture(t);
  const options = { env, now, configDir: join(cwd, 'config'), stateDir: env.ORCA_GOVERNOR_STATE_DIR };
  return {
    cwd, env, deps, logFile, options,
    bind: (data) => recordLaunchBinding({ model, decisionId: generateDecisionId(), host: 'local', ...data }, options),
    record: (commitSha, environment = {}, data = {}) => recordCommitProvenance({
      commitSha, worktreePath: isolated, env: environment, committedAt: originTime, ...data
    }, options),
    resolve: (sha, committedAt = originTime, labels = {}) =>
      resolveCommitProvenance({ sha, committedAt }, loadProvenanceStore(options), labels)
  };
}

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
    model, tier: 'fable_complex', jevCalled: true, jevConfidence: 0.926, overrideUsed: true,
    downgradeReason: 'model_redirected', redirectFrom: 'claude/claude-fable-5-2', redirectReason: 'Fable paused',
    targetHost: peer, autoOffloaded: true, origin: 'qa'
  }, { [peer]: 'Build machine' });
  assert.match(actual.reasonText, /Claude Code \/ Opus 5\.5/);
  assert.match(actual.reasonText, /TypeSafe Jev.*93% confidence/);
  assert.match(actual.reasonText, /explicitly requested a model override/);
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
  const repo = join(cwd, 'repo');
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
  assert.equal(runGitHooks(['uninstall', '--json'], gitOpts).result.installed, false);
  assert.equal(git('config', '--global', '--get', 'core.hooksPath'), legacyPath);
  const failed = spawnSync(process.execPath, [new URL('../bin/orca-governor-git-hook.mjs', import.meta.url).pathname, 'post-commit'], { cwd });
  assert.equal(failed.status, 0);
});
