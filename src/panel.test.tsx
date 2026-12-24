import { assert, mockHost, mount, mountWorker, test } from 'orca/testing';
import * as panel from './panel';
import * as main from './worker';
import scenarios from './panel.check.ts';

async function render(scenario: keyof typeof scenarios = 'noApiKey') {
  const worker = await mountWorker(main, { host: mockHost(scenarios[scenario]) });
  const host = mockHost({
    requests: {
      'state.get': () => worker.request('state.get'),
      'state.refresh': () => worker.request('state.refresh'),
      'policy.update': (patch) => worker.request('policy.update', patch),
      'host.upsert': (input) => worker.request('host.upsert', input),
      'host.remove': (input) => worker.request('host.remove', input),
      'secret.setOpenRouterKey': (input) => worker.request('secret.setOpenRouterKey', input),
      'secret.clearOpenRouterKey': () => worker.request('secret.clearOpenRouterKey'),
      'savings.get': () => worker.request('savings.get')
    }
  });
  const view = await mount(panel, { host });
  return {
    view,
    worker,
    close: async () => {
      await view.unmount();
      await worker.deactivate();
      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.refusals, []);
    }
  };
}

test('refreshes quotas and host health and shows recent decisions and measured savings', async () => {
  const { view, close } = await render('pairedHostOffload');
  try {
    await view.select({ label: 'Governor' }, 'overview');
    await view.press({ text: 'Refresh' });
    assert(view.find({ text: '2 / 4 active' }));
    assert(view.find({ text: '5h 71% · week 28%' }));
    assert.equal(view.find({ text: 'Low disk space' })?.props.tone, 'warning');
    assert.equal(view.find({ text: 'Blocked · Low disk space' })?.props.tone, 'danger');
    for (const text of ['27 GiB', '34%', '5.5 GiB · 40%', '1 / 2', '8 GiB', '0%']) assert(view.find({ text }));
    assert(view.find({ text: 'Local · interactive' }));
    assert(view.find({ text: 'Heavy 1 / 1 · Blender 1 / 1 · Blender 5.2.1' }));
    assert.equal(view.find({ text: 'Full' })?.props.tone, 'warning');
    assert(view.find({ text: 'paired-host · compute' }));
    assert(view.find({ text: 'Heavy 0 / 1 · Blender 0 / 1 · Blender 5.2.1' }));
    assert(view.find({ text: 'Model Outcomes' }));
    assert(view.find({ text: 'claude/claude-opus-5-5:medium' }));
    assert(view.find({ text: 'Clean 90.0% · QA 100.0% · Rework 10.0% · n=10' }));
    assert.equal(view.find({ text: 'boost' })?.props.tone, 'accent');
    await view.select({ label: 'Governor' }, 'decisions');
    assert(view.find({ text: 'codex/gpt-6-luna' }));
    await view.select({ label: 'Governor' }, 'savings');
    assert(view.find({ text: '80.0%' }));
    assert(view.find({ text: '187 ms median' }));
  } finally {
    await close();
  }
});

test('edits hook settings, model rules and paired host slots', async () => {
  const { view, worker, close } = await render();
  try {
    await view.select({ label: 'Governor' }, 'policy');
    await view.select({ label: 'Launch hook' }, 'enforce');
    await view.toggle({ label: 'Prefer Helium for workers' });
    await view.select({ label: 'Helium min Gemini quota (%)' }, '25');
    await view.toggle({ label: 'Redirect Fable → Opus 5.6' });
    // The default redirect starts on, so toggle it back on after turning it off.
    await view.toggle({ label: 'Redirect Fable → Opus 5.6' });
    await view.toggle({ label: 'Edit model rules' });
    await view.type({ label: 'Concurrent sessions' }, '2', { replace: true });
    await view.press({ text: 'Set limit' });
    await view.type({ label: 'Host alias' }, 'paired-host');
    await view.press({ text: 'Save host' });
    const { policy, hosts } = await worker.request('state.get');
    assert.equal(policy.hookMode, 'enforce');
    assert.equal(policy.preferHeliumWorkers, false);
    assert.equal(policy.heliumMinLeftPct, 25);
    assert.equal(policy.modelRedirects['claude/claude-fable-5-2'].target, 'claude/claude-opus-5-6');
    assert.equal(policy.modelConcurrencyCaps['claude/claude-opus-5-6'], 2);
    assert.equal(hosts['paired-host'].maxConcurrent, 3);
    await view.press({ text: 'Remove' });
    assert.deepEqual((await worker.request('state.get')).hosts, {});
  } finally {
    await close();
  }
});

test('edits the default health and browser limits', async () => {
  const { view, worker, close } = await render();
  try {
    await view.select({ label: 'Governor' }, 'policy');
    assert.equal(view.valueOf({ label: 'Free disk block floor (GiB)' }), '10');
    assert.equal(view.valueOf({ label: 'Free disk warning floor (GiB)' }), '35');
    await view.type({ label: 'Maximum browser sessions' }, '1.5', { replace: true });
    assert.equal(view.find({ text: 'Save health limits' })?.disabled, true);
    await view.type({ label: 'Free disk block floor (GiB)' }, '12.5', { replace: true });
    await view.type({ label: 'Free disk warning floor (GiB)' }, '40', { replace: true });
    await view.type({ label: 'macOS free memory floor (%)' }, '20', { replace: true });
    await view.type({ label: 'macOS swap limit (GiB)' }, '18', { replace: true });
    await view.type({ label: 'Maximum browser sessions' }, '2', { replace: true });
    await view.press({ text: 'Save health limits' });
    const { policy } = await worker.request('state.get');
    assert.equal(policy.minFreeDiskGib, 12.5);
    assert.equal(policy.warnFreeDiskGib, 40);
    assert.equal(policy.minMemoryFreePct, 20);
    assert.equal(policy.maxSwapUsedGib, 18);
    assert.equal(policy.maxConcurrentBrowser, 2);
  } finally {
    await close();
  }
});

test('masks and clears the key field after saving', async () => {
  const { view, close } = await render();
  try {
    assert.equal(view.find({ text: 'Model Outcomes' }), null);
    await view.select({ label: 'Governor' }, 'policy');
    const field = { label: 'OpenRouter key' };
    assert.equal(view.find(field)?.props.type, 'password');
    await view.type(field, 'sample-only');
    await view.press({ text: 'Save key' });
    assert.equal(view.valueOf(field), '');
    assert(view.find({ text: 'OpenRouter key available' }));
    await view.press({ text: 'Clear saved key' });
    assert(view.find({ text: 'No key · local classification' }));
  } finally {
    await close();
  }
});
