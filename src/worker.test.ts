import { assert, mockHost, mountWorker, test } from 'orca/testing';
import * as main from './worker';
import scenarios from './panel.check.ts';

const row = { id: 'demo', kind: 'worktree', name: 'Demo', hostId: 'local', path: '/path/to/repo', branch: 'demo' };
const event = {
  agent: 'claude',
  workspaceKind: 'worktree' as const,
  workspaceId: row.id,
  env: {},
  command: "'claude' '--model' 'claude-fable-5-2' '--dangerously-skip-permissions'"
};

async function setup(name: keyof typeof scenarios = 'default') {
  const scenario = scenarios[name];
  const host = mockHost({
    ...scenario,
    results: {
      ...scenario.results,
      'workspace.list': {
        workspaces: [row, { ...row, id: 'other', hostId: 'ssh:remote-node' }],
        truncated: false
      }
    }
  });
  return mountWorker(main, { host });
}

test('enforces a redirect on the local workspace while preserving flags', async () => {
  const worker = await setup('enforcingWithRedirect');
  try {
    const result = await worker.hooks.fire('agent.launch.before', event);
    assert(result.kind === 'continue');
    assert.equal(
      result.event.command,
      "'claude' '--model' 'claude-opus-5-5' '--dangerously-skip-permissions' --effort 'high'"
    );
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
  }
});

test('shadow passes and records a sanitized decision, off disables evaluation', async () => {
  const worker = await setup();
  try {
    await worker.request('policy.update', { modelRedirects: {}, pausedModels: ['claude/claude-fable-5-2'] });
    assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'continue');
    const result = await worker.request('state.get');
    assert.equal(result.snapshot.decisions[0].action, 'deny');
    assert(!JSON.stringify(result).includes('permissions'));
    await worker.request('policy.update', { hookMode: 'off' });
    assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'continue');
    assert.deepEqual((await worker.request('state.get')).snapshot.decisions, result.snapshot.decisions);
  } finally {
    await worker.deactivate();
  }
});

test('enforces host health in place of a redirect and respects shadow, off and remote launches', async () => {
  const worker = await setup('unhealthyLocal');
  try {
    assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'deny');
    assert.equal((await worker.hooks.fire('agent.launch.before', { ...event, command: 'claude' })).kind, 'deny');
    const enforced = (await worker.request('state.get')).snapshot.decisions[0];
    assert.equal(enforced.reason, 'host_high_swap');
    assert.equal(enforced.action, 'deny');
    const remote = await worker.hooks.fire('agent.launch.before', { ...event, workspaceId: 'other' });
    assert(remote.kind === 'continue');
    assert.equal(remote.event.command, event.command);
    await worker.request('policy.update', { hookMode: 'shadow' });
    const shadow = await worker.hooks.fire('agent.launch.before', event);
    assert(shadow.kind === 'continue');
    assert.equal(shadow.event.command, event.command);
    const { decisions } = (await worker.request('state.get')).snapshot;
    assert.equal(decisions[0].mode, 'shadow');
    assert.equal(decisions[0].reason, 'host_high_swap');
    await worker.request('policy.update', { hookMode: 'off' });
    assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'continue');
    assert.deepEqual((await worker.request('state.get')).snapshot.decisions, decisions);
  } finally {
    await worker.deactivate();
  }
});

test('denies a paused target and leaves unknown or remote workspaces alone', async () => {
  const worker = await setup('enforcingWithRedirect');
  try {
    await worker.request('policy.update', { pausedModels: ['claude/claude-opus-5-5'] });
    assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'deny');
    for (const workspaceId of ['other', 'missing', null]) {
      const result = await worker.hooks.fire('agent.launch.before', { ...event, workspaceId });
      assert(result.kind === 'continue');
      assert.equal(result.event.command, event.command);
    }
  } finally {
    await worker.deactivate();
  }
});

test('stores the key in secrets and exposes only its presence', async () => {
  const worker = await setup();
  try {
    const state = await worker.request('secret.setOpenRouterKey', { key: 'only-in-secret-storage' });
    assert(state.hasOpenRouterKey);
    assert(
      !JSON.stringify([state, worker.posts, worker.logs, worker.host.data().storage]).includes('only-in-secret-storage')
    );
    assert.equal((await worker.request('secret.clearOpenRouterKey')).hasOpenRouterKey, false);
  } finally {
    await worker.deactivate();
  }
});

test('persists valid host health defaults and rejects invalid policy patches', async () => {
  const worker = await setup();
  try {
    const limits = {
      minFreeDiskGib: 12.5,
      warnFreeDiskGib: 40,
      minMemoryFreePct: 20,
      maxSwapUsedGib: null,
      maxConcurrentBrowser: 0
    };
    const { policy } = await worker.request('policy.update', limits);
    assert.deepEqual(worker.host.data().storage.config, { policy, hosts: {}, automations: {} });
    for (const [key, value] of Object.entries(limits)) assert.equal(policy[key as keyof typeof limits], value);
    for (const patch of [
      { minFreeDiskGib: -1 },
      { warnFreeDiskGib: -1 },
      { minMemoryFreePct: 101 },
      { maxSwapUsedGib: -1 },
      { maxConcurrentBrowser: 1.5 }
    ]) {
      await assert.rejects(worker.request('policy.update', patch));
    }
    assert.deepEqual((await worker.request('state.get')).policy, policy);
    assert.deepEqual(worker.host.data().storage.config, { policy, hosts: {}, automations: {} });
  } finally {
    await worker.deactivate();
  }
});

test('edits paired hosts, syncs settings and serves savings', async () => {
  const worker = await setup();
  try {
    const name = 'paired-host';
    const paired = await worker.request('host.upsert', { name, host: { maxConcurrent: 3 } });
    assert.equal(paired.hosts[name].maxConcurrent, 3);
    await worker.request('policy.update', { defaultPairedHost: name, hookMode: 'enforce' });
    assert.equal(worker.host.data().settings.hookMode, 'enforce');
    const updated = await worker.request('host.remove', { name });
    assert.equal(updated.policy.defaultPairedHost, null);
    assert.equal((await worker.request('savings.get')).coverage, 80);
    await worker.command('governor.refresh');
    await worker.command('governor.open');
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
  }
});
