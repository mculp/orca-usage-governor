import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FABLE, OPUS } from '../src/core/catalog.mjs';
import { handleLaunchHook } from '../src/core/launch-hook.mjs';

const command = "claude --model 'claude-fable-5-2' --effort 'max' --permission-mode plan";
const expectedRedirect = "claude --model 'claude-opus-5-5' --effort 'high' --permission-mode plan";
const redirect = { modelRedirects: { [FABLE]: { target: OPUS, effort: 'high' } } };
const identity = {
  sessionId: 'sample-session',
  terminalHandle: 'sample-terminal',
  dispatchId: 'ctx_sample',
  worktreePath: '/path/to/linked-worktree',
  workspaceId: 'sample-workspace',
  repoId: 'sample-repo',
  branch: 'feature/sample'
};
const allowedReason = 'Kept Claude Code / Fable 5.2. Placed on the local host. Orca launch hook.';
const redirectReason =
  'Selected Claude Code / Opus 5.5. Policy redirected Fable 5.2 to Opus 5.5. Placed on the local host. Orca launch hook.';
const decisionFile = 'decisions.jsonl';
const bindingFile = 'launch-bindings.jsonl';

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'governor-hook-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const event = {
    agent: 'claude',
    workspaceId: identity.workspaceId,
    workspaceKind: 'worktree',
    terminalId: 'ui-terminal',
    env: {
      ORCA_AGENT_SESSION_ID: 'orca_session_id:' + identity.sessionId,
      ORCA_TERMINAL_HANDLE: identity.terminalHandle,
      ORCA_DISPATCH_ID: identity.dispatchId,
      EXAMPLE_PRIVATE_VALUE: 'excluded-from-provenance'
    },
    command
  };
  const workspaceHost = {
    hostId: 'local', path: identity.worktreePath, projectId: identity.repoId, branch: identity.branch
  };
  return {
    stateDir,
    run: (policy, options, eventOverride = {}) => handleLaunchHook({
      event: { ...event, ...eventOverride }, workspaceHost, policy: { hookMode: 'enforce', ...policy }
    }, { stateDir, ...options }),
    read: (file) => {
      const raw = readFileSync(join(stateDir, file), 'utf8');
      assert(!raw.includes('excluded-from-provenance'));
      assert(!raw.includes('permission-mode'));
      const [row, ...extra] = raw.trim().split('\n').map(JSON.parse);
      assert.equal(extra.length, 0);
      return row;
    }
  };
}

function assertRecords(fixture, { modelId, model, effort, reasonText }) {
  const decision = fixture.read(decisionFile);
  const binding = fixture.read(bindingFile);
  assert.equal(decision.mode, 'hook');
  assert.equal(decision.agent, 'claude');
  assert.equal(decision.model, modelId);
  assert.equal(decision.selected.id, modelId);
  assert.equal(decision.selected.model, model);
  assert.equal(decision.selected.effort, effort);
  assert.equal(decision.selected.agent, 'claude');
  assert.equal(binding.harness, 'claude');
  assert.equal(binding.model, model);
  assert.equal(binding.modelId, modelId);
  assert.match(decision.decisionId, /^dec_/);
  assert.equal(decision.decisionId, binding.decisionId);
  for (const row of [decision, binding]) {
    for (const [key, value] of Object.entries(identity)) assert.equal(row[key], value, key);
    assert.equal(row.effort, effort);
    assert.equal(row.reasonText, reasonText);
    assert.deepEqual(row.reasonFactors, binding.reasonFactors);
    assert(row.reasonFactors.includes('Orca launch hook'));
  }
  return { decision, binding };
}

test('allowed hook launch records the exact selection and Orca identity in both files', async (t) => {
  const state = fixture(t);
  const launch = state.run();
  assert.equal(launch.action, 'pass');
  assert.equal(launch.command, undefined);
  assert.deepEqual(await launch.recording, { decisionWritten: true, bindingWritten: true });
  const { decision, binding } = assertRecords(state, {
    modelId: FABLE, model: 'claude-fable-5-2', effort: 'max', reasonText: allowedReason
  });
  assert.equal(decision.action, 'pass');
  assert.equal(binding.reasonCode, 'no_change');
});

test('Fable to Opus hook redirect records the effective model, effort and policy reason', async (t) => {
  const state = fixture(t);
  const launch = state.run(redirect, undefined, { ...identity, env: undefined });
  assert.equal(launch.action, 'rewrite');
  assert.equal(launch.command, expectedRedirect);
  assert.deepEqual(await launch.recording, { decisionWritten: true, bindingWritten: true });
  const { decision, binding } = assertRecords(state, {
    modelId: OPUS, model: 'claude-opus-5-5', effort: 'high', reasonText: redirectReason
  });
  assert.equal(decision.action, 'rewrite');
  for (const row of [decision, binding]) {
    assert.equal(row.redirectFrom, FABLE);
    assert.equal(row.downgradeReason, 'model_redirected');
    assert(row.reasonFactors.includes('Policy redirected Fable 5.2 to Opus 5.5'));
  }
});

test('a redirect without an effort override records the effort retained in the command', async (t) => {
  const state = fixture(t);
  const launch = state.run({ modelRedirects: { [FABLE]: { target: OPUS } } }, undefined, {
    env: {}, terminalId: identity.terminalHandle
  });
  assert.equal(launch.command, command.replace('fable-5-2', 'opus-5-5'));
  await launch.recording;
  const binding = state.read(bindingFile);
  assert.equal(binding.effort, 'max');
  assert.equal(binding.terminalHandle, identity.terminalHandle);
});

test('an unusable state directory preserves the exact allow and redirect results', async (t) => {
  const state = fixture(t);
  const stateDir = join(state.stateDir, 'regular-file');
  writeFileSync(stateDir, 'not a directory');
  for (const policy of [{}, redirect]) {
    const { recording, row, ...result } = state.run(policy, { stateDir });
    const { row: expectedRow, ...expected } = state.run(policy, { record: false });
    assert.deepEqual(result, expected);
    assert.deepEqual({ ...row, timestamp: expectedRow.timestamp }, expectedRow);
    assert.deepEqual(await recording, { decisionWritten: false, bindingWritten: false });
  }
});

for (const [blocked, available] of [[decisionFile, bindingFile], [bindingFile, decisionFile]]) {
  test(`a failed ${blocked} write still records ${available}`, async (t) => {
    const state = fixture(t);
    mkdirSync(join(state.stateDir, blocked));
    const launch = state.run(redirect);
    assert.equal(launch.command, expectedRedirect);
    assert.deepEqual(await launch.recording, {
      decisionWritten: available === decisionFile, bindingWritten: available === bindingFile
    });
    assert.equal(state.read(available).redirectFrom, FABLE);
  });
}

test('shadow records the proposed redirect and binds the unchanged launch', async (t) => {
  const state = fixture(t);
  const launch = state.run({ ...redirect, hookMode: 'shadow' });
  assert.equal(launch.action, 'pass');
  assert.equal(launch.command, undefined);
  assert.equal(launch.row.mode, 'shadow');
  await launch.recording;
  const decision = state.read(decisionFile);
  assert.equal(decision.mode, 'hook');
  assert.equal(decision.hookMode, 'shadow');
  assert.equal(decision.reasonText, redirectReason);
  const binding = state.read(bindingFile);
  assert.equal(binding.modelId, FABLE);
  assert.equal(binding.reasonCode, 'shadow_mode');
  assert.equal(binding.reasonText, allowedReason);
});

test('existing malformed JSON lines do not interfere with recording a launch', async (t) => {
  const { stateDir, run } = fixture(t);
  for (const file of [decisionFile, bindingFile]) writeFileSync(join(stateDir, file), '{invalid JSON}\n');
  const launch = run();
  assert.equal(launch.action, 'pass');
  assert.deepEqual(await launch.recording, { decisionWritten: true, bindingWritten: true });
  for (const file of [decisionFile, bindingFile]) {
    const [invalid, recorded] = readFileSync(join(stateDir, file), 'utf8').trim().split('\n');
    assert.equal(invalid, '{invalid JSON}');
    assert.equal(JSON.parse(recorded).sessionId, identity.sessionId);
  }
});

test('the v0.2.0 plugin declares the same capabilities as v0.1.3', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.capabilities, [
    { kind: 'storage:own' },
    { kind: 'secrets:own' },
    { kind: 'settings:own' },
    { kind: 'workspace:read' },
    { kind: 'agent:read' },
    { kind: 'notifications:show' }
  ]);
});
