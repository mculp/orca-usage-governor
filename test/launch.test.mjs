import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createOrcaReaders, handleHashes, readGovernorState } from '../src/core/governor.mjs';
import { runLauncher, runAgentLauncher } from '../src/core/launcher.mjs';
import { fixture, peer, rates, session, success } from './fixtures.mjs';

const worker = ['--spec', 'private instructions', '--worktree', 'new-child', '--name', 'demo'];
const browser = [...worker, '--launch', '--needs-browser'];
const agent = ['--new-worktree', '--no-parent', '--name', 'demo', '--prompt', 'private instructions'];
const retry = ['--task', 'task_demo', '--retry-of', 'ctx_previous'];
const value = (argv, key) => argv[argv.indexOf(key) + 1];

for (const [kind, run, args] of [
  ['worker', runLauncher, worker],
  ['agent', runAgentLauncher, agent],
  ['retry', runLauncher, retry]
]) {
  test(kind + ' defaults to a redacted preview with no reservation or remote quota probe', async (t) => {
    const { deps, launches, stateFile, logFile } = fixture(t);
    const seen = [];
    deps.readQuotas = (host) => {
      seen.push(host);
      return rates();
    };
    for (const flags of [[], ['--launch', '--dry-run']]) {
      const { result } = await run([...args, '--needs-browser', '--summary', 'private summary', ...flags], deps);
      assert.equal(result.mode, 'dry-run');
      assert.equal(result.launchExecuted, false);
      assert(!JSON.stringify(result).includes('private'));
      if (kind !== 'retry') assert.equal(result.autoOffloadCandidateHost, peer);
    }
    assert.deepEqual(seen, ['local', 'local']);
    assert.equal(launches.length, 0);
    assert(!existsSync(stateFile));
    assert(!readFileSync(logFile, 'utf8').includes('private'));
    assert.equal(statSync(logFile).mode & 0o777, 0o600);
  });
  test(kind + ' rejects unsafe Jev responses before spawn', async (t) => {
    const { deps, launches, env } = fixture(t);
    env.OPENROUTER_API_KEY = 'synthetic-only';
    for (const json of [
      { usage: {} },
      { choices: [] },
      { usage: { cost_details: { upstream_inference_completions_cost: 0.1 } } }
    ]) {
      deps.fetch = async () => ({ ok: true, json: async () => json });
      const { result } = await run([...args, '--launch', '--summary', 'Check module'], deps);
      assert.equal(result.action, 'jev_rejected');
    }
    assert(!launches.length);
  });
  test(kind + ' enforces an explicit paired host cap before the quota probe', async (t) => {
    const { deps, config, launches } = fixture(t);
    config.hosts[peer].maxConcurrent = 1;
    deps.readWorkers = () => [{ host: peer, state: 'running', dispatchId: 'ctx_other' }];
    deps.readQuotas = assert.fail;
    const { result } = await run([...args, '--launch', '--on', peer], deps);
    assert.equal(result.action, 'cap_blocked');
    assert(!launches.length);
  });
}

test('explicit remote previews never probe or assume the local quota', async (t) => {
  const { deps, launches } = fixture(t);
  let calls = 0;
  deps.readQuotas = () => {
    calls++;
    return rates();
  };
  const { result } = await runLauncher([...worker, '--on', peer], deps);
  assert.equal(result.action, 'quota_unavailable');
  assert.equal(calls, 0);
  assert.equal(launches.length, 0);
});

test('auto-offload sends scanned inline spec over stdin with no local keys', async (t) => {
  const { deps, launches, stateFile, logFile, env } = fixture(t);
  env.OPENROUTER_API_KEY = 'sample-key';
  env.DEMO_TOKEN = 'sample-token';
  env.DUPLICATE = 'value sample-token';
  deps.config.policy.jevEnabled = false;
  const { result } = await runLauncher(browser, deps);
  assert.equal(result.autoOffloaded, true);
  const [{ args, options }] = launches;
  assert.equal(value(args, '--on'), peer);
  assert.equal(value(args, '--repo'), 'id:remote-demo');
  assert.equal(value(args, '--spec-file'), '-');
  assert(!args.includes('--spec'));
  assert.equal(options.input, 'private instructions');
  assert.equal(options.stdio[0], 'pipe');
  assert(!JSON.stringify(options.env).includes('sample'));
  assert.equal(readGovernorState(stateFile)[0].host, peer);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert(!readFileSync(logFile, 'utf8').includes('private'));
});

test('offload uses exactly the file bytes that passed local inspection', async (t) => {
  const { cwd, deps, launches } = fixture(t);
  const file = join(cwd, 'spec');
  writeFileSync(file, 'read once');
  deps.readQuotas = () => {
    writeFileSync(file, 'changed');
    return rates();
  };
  await runLauncher(['--launch', '--worktree', 'new-child', '--prefer-remote', '--spec-file', file], deps);
  assert.equal(launches[0].options.input, 'read once');
  assert(!launches[0].args.includes(file));
});

for (const [name, prepare] of Object.entries({
  offline: (deps) => {
    deps.readWorkers = () => ({ workers: [], unavailableHosts: [peer] });
  },
  full: (deps) => {
    deps.config.hosts[peer].maxConcurrent = 0;
  },
  missing: (deps) => {
    deps.resolveRemoteRepo = () => null;
  },
  unreachable: (deps) => {
    deps.readQuotas = (host) => (host === peer ? null : rates());
  },
  differentProvider: (deps) => {
    deps.readQuotas = (host) => (host === peer ? { claude: rates().claude } : rates());
  },
  metered: (deps) => {
    deps.readQuotas = (host) => (host === peer ? { codex: { ...rates().codex, metered: true } } : rates());
  },
  optOut: (deps) => {
    deps.config.policy.autoOffloadEnabled = false;
  }
}))
  test('auto-offload stays local when ' + name, async (t) => {
    const { deps, launches } = fixture(t);
    prepare(deps);
    const { result } = await runLauncher(browser, deps);
    assert.equal(result.action, 'launched');
    assert.equal(result.host, 'local');
    assert.equal(launches.length, 1);
    assert(!launches[0].args.includes('--on'));
  });

test('prefer-remote permits Claude for routine work only with usable subscription quota', async (t) => {
  const { deps } = fixture(t);
  deps.readQuotas = (host) => (host === peer ? { claude: rates().claude } : rates());
  const { result } = await runLauncher([...worker, '--launch', '--prefer-remote'], deps);
  assert.equal(result.host, peer);
  assert.equal(result.selected.agent, 'claude');
});

test('opt-out wins over both browser and prefer-remote hints', async (t) => {
  const { deps } = fixture(t);
  assert.equal((await runLauncher([...browser, '--prefer-remote', '--no-auto-offload'], deps)).result.host, 'local');
});

test('distinct active chats trigger overflow and reservations take the last remote slot', async (t) => {
  const { deps, launches, config } = fixture(t);
  config.hosts[peer].maxConcurrent = 1;
  deps.readWorktreeChats = () => [{ agents: ['a', 'b', 'c'].map((handle) => ({ handle, state: 'working' })) }];
  const first = await runLauncher([...worker, '--launch'], deps);
  const second = await runLauncher([...worker, '--launch', '--dedup-key', 'second'], deps);
  assert.equal(first.result.host, peer);
  assert.equal(second.result.host, 'local');
  assert.equal(launches.length, 2);
});

test('local host cap still applies on remote fallback', async (t) => {
  const { deps, config, launches } = fixture(t);
  config.hosts.local = { maxConcurrent: 0 };
  deps.readQuotas = () => null;
  assert.equal((await runLauncher(browser, deps)).result.action, 'cap_blocked');
  assert(!launches.length);
});

for (const kind of ['spec', 'spec-file', 'prompt', 'prompt-file']) {
  test('rejects credential-bearing remote ' + kind + ' before inventory, probes or launches', async (t) => {
    const { cwd, deps, launches } = fixture(t);
    const file = join(cwd, 'input');
    const secret = 'credential-marker';
    deps.env.TEST_TOKEN = secret;
    writeFileSync(file, secret);
    const isAgent = kind.startsWith('prompt');
    const run = isAgent ? runAgentLauncher : runLauncher;
    const flags = [
      '--worktree',
      'id:other',
      '--launch',
      '--on',
      peer,
      '--' + kind,
      kind.endsWith('file') ? file : secret
    ];
    let calls = 0;
    deps.readWorkers = () => {
      calls++;
      return [];
    };
    await assert.rejects(() => run(flags, deps), /credential/);
    assert.equal(calls, 0);
    assert(!launches.length);
  });
}

test('automatic placement scans for credential patterns even outside the local environment', async (t) => {
  const { deps, launches } = fixture(t);
  const args = browser.map((word) =>
    word === 'private instructions' ? 'Authorization: Bearer synthetic-token' : word
  );
  const { result } = await runLauncher(args, deps);
  assert.equal(result.autoOffloadFallback, 'remote_credentials_detected');
  assert.equal(result.host, 'local');
  assert.equal(launches.length, 1);
});

test('retry reuses the old workspace and rejects live targets and subsequent retries', async (t) => {
  const { deps, launches } = fixture(t);
  deps.readWorkers = () => [{ dispatchId: 'ctx_previous', state: 'running' }];
  assert.equal((await runLauncher([...retry, '--launch'], deps)).result.reason, 'active_retry_target');
  deps.readWorkers = () => [{ dispatchId: 'ctx_previous', state: 'stopped' }];
  assert.equal((await runLauncher([...retry, '--launch'], deps)).result.action, 'launched');
  assert(!launches[0].args.includes('--worktree'));
  assert.equal((await runLauncher([...retry, '--launch'], deps)).result.reason, 'active_retry_target');
  assert.equal(launches.length, 1);
});

test('agent starts once, binds the structured session and blocks a recursive caller', async (t) => {
  const { deps, stateFile, launches } = fixture(t);
  const { result } = await runAgentLauncher([...agent, '--launch'], deps);
  assert.equal(result.action, 'launched');
  assert.deepEqual(launches[0].args.slice(0, 2), ['worktree', 'create']);
  assert.equal(readGovernorState(stateFile)[0].terminalHash, handleHashes(session)[0]);
  deps.env.ORCA_AGENT_SESSION_ID = session;
  assert.equal((await runAgentLauncher([...agent, '--launch'], deps)).result.action, 'recursion_blocked');
});

test('an existing agent launch cannot duplicate a live chat beside the caller', async (t) => {
  const { deps, env, launches } = fixture(t);
  env.ORCA_AGENT_SESSION_ID = session;
  const args = ['--launch', '--worktree', 'path:/path/to/repo'];
  const agents = [
    { orcaSessionId: session, state: 'working' },
    { state: 'working', handle: 'other' }
  ];
  deps.readWorktreeChats = () => [{ path: '/path/to/repo', agents, status: 'working' }];
  assert.equal((await runAgentLauncher(args, deps)).result.action, 'dedup_blocked');
  agents[1].state = 'done';
  assert.equal((await runAgentLauncher(args, deps)).result.action, 'launched');
  assert.deepEqual(launches[0].args.slice(0, 2), ['agent', 'launch']);
});

test('remote repo matching requires a single ready local Git setup and excludes retired ids', () => {
  const row = { kind: 'git', setupState: 'ready', hostId: 'local', displayName: 'Demo', repoId: 'local-demo' };
  const good = { ...row, repoId: 'remote' };
  const config = { hosts: { [peer]: { retiredRepoIds: ['retired'], repos: {} } } };
  const resolve = (rows) =>
    createOrcaReaders({
      config,
      exec: (_, args) =>
        success({
          setups: value(args, '--environment') === 'local' ? [row] : rows
        })
    }).resolveRemoteRepo('id:local-demo', peer);
  assert.equal(resolve([good, { ...good, repoId: 'retired' }]), 'id:remote');
  assert.equal(resolve([good, { ...good, repoId: 'second' }]), null);
  assert.equal(resolve([{ ...good, setupState: 'pending' }]), null);
  assert.equal(resolve([{ ...good, kind: 'folder' }]), null);
  config.hosts[peer].repos['local-demo'] = 'remote';
  assert.equal(resolve([{ ...good, displayName: 'Different' }]), 'id:remote');
});

test('invalid launch combinations cannot reach Orca', async (t) => {
  const { deps, launches } = fixture(t);
  for (const args of [
    ['--launch'],
    ['--task', 'task_a', '--spec', 'text'],
    ['--on', peer, '--worktree', 'current'],
    ['--retry-of', 'ctx_old', '--spec', 'text'],
    ['--origin', 'unknown'],
    ['--lease-ttl-ms', '0']
  ]) {
    await assert.rejects(() => runLauncher(args, deps));
  }
  for (const args of [
    ['--new-worktree'],
    ['--worktree', 'current', '--no-parent'],
    ['--surface', 'invalid'],
    ['--worktree', 'active', '--on', peer]
  ])
    await assert.rejects(() => runAgentLauncher(args, deps));
  assert(!launches.length);
});

test('Jev cannot receive a copied dispatch body as the summary', async (t) => {
  const { deps } = fixture(t);
  deps.env.OPENROUTER_API_KEY = 'synthetic-fixture';
  let called = false;
  deps.fetch = () => {
    called = true;
  };
  const { result } = await runLauncher([...worker, '--summary', 'private instructions'], deps);
  assert.equal(result.fallbackReason, 'jev_missing_summary');
  assert(!called);
});

test('the last model slot is reserved atomically across different requests', async (t) => {
  const { deps, launches } = fixture(t);
  deps.config.policy.modelConcurrencyCaps = { 'codex/gpt-6-luna': 1 };
  const invoke = (key) =>
    runLauncher([...worker, '--launch', '--override', 'codex/gpt-6-luna', '--dedup-key', key], deps);
  const outcomes = await Promise.all([invoke('first'), invoke('second')]);
  assert.deepEqual(outcomes.map((out) => out.result.action).sort(), ['launched', 'quota_blocked']);
  assert.equal(launches.length, 1);
});

test('unrecognized local API assignments cannot go to a paired host', async (t) => {
  const { deps } = fixture(t);
  const args = ['--launch', '--spec', 'DEMO_API_KEY=sample-only', '--worktree', 'id:other', '--on', peer];
  await assert.rejects(() => runLauncher(args, deps), /credential/);
});

test('temporary terminal cleanup repeats only close after a transient failure', async () => {
  const operations = [];
  const { readQuotas } = createOrcaReaders({
    exec: (_, args) => {
      if (args[0] === 'project')
        return success({ setups: [{ id: 'demo', path: '/path/to/repo', hostId: 'local', setupState: 'ready' }] });
      operations.push(args[1]);
      if (args[1] === 'create') return success({ handle: 'temporary' });
      assert.equal(value(args, '--terminal'), 'temporary');
      if (args[1] === 'read')
        return success({ terminal: { tail: ['GOV_QUOTA_BEGIN', JSON.stringify(rates()), 'GOV_QUOTA_END'] } });
      if (operations.length === 3) throw new Error('Temporary outage');
      return success({ closed: true });
    }
  });
  assert.deepEqual(await readQuotas(peer), rates());
  assert.deepEqual(operations, ['create', 'read', 'close', 'close']);
});

test('copied file specs and prompts are excluded from classification even in a preview', async (t) => {
  const { cwd, deps } = fixture(t);
  const file = join(cwd, 'body.txt');
  writeFileSync(file, 'private\n  instructions\n');
  deps.env.OPENROUTER_API_KEY = 'synthetic-fixture';
  deps.fetch = assert.fail;
  for (const [run, args] of [
    [runLauncher, ['--spec-file', file]],
    [runAgentLauncher, ['--worktree', 'id:demo', '--prompt-file', file]]
  ]) {
    const { result } = await run([...args, '--summary', 'private instructions'], deps);
    assert.equal(result.fallbackReason, 'jev_missing_summary');
    assert.equal(result.jevCalled, false);
    assert(!JSON.stringify(result).includes('private'));
  }
});
