import { assert, mockHost, mount, mountWorker, test } from 'orca/testing';
import * as panel from './panel';
import * as main from './worker';
import scenarios from './panel.check.ts';

async function render() {
  const worker = await mountWorker(main, { host: mockHost(scenarios.noApiKey) });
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

test('refreshes quotas and shows recent decisions and measured savings', async () => {
  const { view, close } = await render();
  try {
    await view.select({ label: 'Governor' }, 'overview');
    await view.press({ text: 'Refresh' });
    assert(view.find({ text: '2 / 4 active' }));
    assert(view.find({ text: '5h 71% · week 28%' }));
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
    await view.toggle({ label: 'Redirect Fable → Opus 5.5' });
    await view.toggle({ label: 'Edit model rules' });
    await view.type({ label: 'Concurrent sessions' }, '2', { replace: true });
    await view.press({ text: 'Set limit' });
    await view.type({ label: 'Host alias' }, 'paired-host');
    await view.press({ text: 'Save host' });
    const { policy, hosts } = await worker.request('state.get');
    assert.equal(policy.hookMode, 'enforce');
    assert.equal(policy.modelRedirects['claude/claude-fable-5-2'].target, 'claude/claude-opus-5-5');
    assert.equal(policy.modelConcurrencyCaps['claude/claude-fable-5-2'], 2);
    assert.equal(hosts['paired-host'].maxConcurrent, 3);
    await view.press({ text: 'Remove' });
    assert.deepEqual((await worker.request('state.get')).hosts, {});
  } finally {
    await close();
  }
});

test('masks and clears the key field after saving', async () => {
  const { view, close } = await render();
  try {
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
