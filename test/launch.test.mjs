import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DEEPSEEK_FREE } from '../src/core/catalog.mjs';
import { createOrcaReaders, handleHashes, hasCredential, readGovernorState } from '../src/core/governor.mjs';
import { governedChildEnv, runLauncher, runAgentLauncher } from '../src/core/launcher.mjs';
import { fixture, peer, rates, session, success } from './fixtures.mjs';

const worker = ['--spec', 'private instructions', '--worktree', 'new-child', '--name', 'demo'];
const browser = [...worker, '--launch', '--needs-browser'];
const agent = ['--new-worktree', '--no-parent', '--name', 'demo', '--prompt', 'private instructions'];
const retry = ['--task', 'task_demo', '--retry-of', 'ctx_previous'];
const value = (argv, key) => argv[argv.indexOf(key) + 1];

for (const mode of ['current', 'new-child', 'new-top-level']) {
  test('OpenCode worker launch uses the exact model and creates a worktree only for ' + mode, async (t) => {
    const { deps, launches } = fixture(t);
    deps.opencodeAvailable = true;
    const id = 'demo::/path/to/opencode-tree';
    const exec = deps.exec;
    deps.exec = (command, args, options) => {
      if (args[0] !== 'worktree') return exec(command, args, options);
      launches.push({ args, options });
      return success({ worktree: { id } });
    };
    const args = ['--worktree', mode, '--spec', 'private instructions', '--fast'];
    const create = mode !== 'current';
    if (create) args.push('--name', 'demo', '--repo', 'id:demo', '--base-branch', 'main', '--setup', 'skip');
    const expectedCreate = [
      'worktree', 'create', '--environment', 'local', '--name', 'demo', '--repo', 'id:demo',
      '--base-branch', 'main', '--setup', 'skip', ...(mode === 'new-top-level' ? ['--no-parent'] : []), '--json'
    ];
    const preview = (await runLauncher(args, deps)).result;
    assert.equal(preview.launchAllowed, true);
    assert.deepEqual(launches, []);
    if (create) {
      assert.deepEqual(preview.commandPlan.map((step) => step.argv), [expectedCreate, preview.argv]);
      assert.equal(value(preview.argv, '--worktree'), '<created-worktree-id>');
      assert(!JSON.stringify(preview.commandPlan).includes('private instructions'));
    } else assert.equal(preview.commandPlan, undefined);
    const { result } = await runLauncher([...args, '--launch'], deps);
    assert.equal(result.action, 'launched');
    assert.equal(launches.length, create ? 2 : 1);
    if (create) assert.deepEqual(launches[0].args, expectedCreate);
    assert.deepEqual(launches.at(-1).args, [
      'orchestration', 'worker-start', '--environment', 'local',
      '--spec', 'private instructions', '--worktree', create ? id : 'current',
      '--agent', 'opencode', '--model', DEEPSEEK_FREE, '--json'
    ]);
  });
}

test('a failed OpenCode worktree create does not start a worker or retain a launch lease', async (t) => {
  const { deps, launches, stateFile } = fixture(t);
  deps.opencodeAvailable = true;
  deps.exec = (_, args) => {
    launches.push(args);
    return success({ worktree: {} });
  };
  const { result } = await runLauncher([...worker, '--fast', '--launch'], deps);
  assert.deepEqual([result.reason, result.launchExecuted], ['orca_worktree_create_failed', false]);
  assert.deepEqual(launches.map((args) => args.slice(0, 2)), [['worktree', 'create']]);
  assert.deepEqual(readGovernorState(stateFile), []);
});

const ipcTokens = {
  ORCA_AGENT_SESSION_SPAWN_TOKEN: 'fixture-spawn-value',
  ORCA_BOT_TOOLS_TOKEN: 'fixture-tools-value'
};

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

test('only local Orca launches inherit the two IPC credentials', async (t) => {
  const { deps, launches, env } = fixture(t);
  Object.assign(env, ipcTokens, {
    OPENROUTER_API_KEY: 'sample-key',
    DEMO_TOKEN: 'sample-token',
    ORCA_PAIRING_CODE: 'sample-pairing',
    DUPLICATE: ipcTokens.ORCA_BOT_TOOLS_TOKEN
  });
  const local = governedChildEnv(env, false);
  const remote = governedChildEnv(env, true);
  for (const [key, credential] of Object.entries(ipcTokens)) {
    assert.equal(local[key], credential);
    assert.equal(remote[key], undefined);
    assert(hasCredential(credential, env));
  }
  for (const key of ['OPENROUTER_API_KEY', 'DEMO_TOKEN', 'ORCA_PAIRING_CODE', 'DUPLICATE']) {
    assert.equal(local[key], undefined);
    assert.equal(remote[key], undefined);
  }

  const { result } = await runLauncher([...worker, '--launch'], deps);
  assert.equal(result.action, 'launched');
  assert.deepEqual(launches[0].options.env, local);
  for (const credential of Object.values(ipcTokens)) {
    await assert.rejects(
      () => runLauncher(['--launch', '--spec', credential, '--worktree', 'id:remote-demo', '--on', peer], deps),
      /credential/
    );
  }
  assert.equal(launches.length, 1);
});

test('auto-offload sends scanned inline spec over stdin with no local keys', async (t) => {
  const { deps, launches, stateFile, logFile, env } = fixture(t);
  Object.assign(env, ipcTokens);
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
  for (const key of Object.keys(ipcTokens)) assert.equal(options.env[key], undefined);
  assert.equal(readGovernorState(stateFile)[0].host, peer);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert(!readFileSync(logFile, 'utf8').includes('private'));
});

for (const [code, stream, runtimeId] of [
  ['invalid_argument', 'stdout', undefined],
  ['repo_not_found', 'stderr', 'active-runtime'],
  ['internal_error', 'stdout', null]
]) {
  test(`Orca refusal ${code} releases its lease and permits an immediate retry`, async (t) => {
    const { deps, env, stateFile, logFile } = fixture(t);
    Object.assign(env, ipcTokens, { OPENROUTER_API_KEY: 'sample-key' });
    const args = [...worker, '--launch', '--dedup-key', 'repeat-refusal'];
    const start = deps.exec;
    const message = `Orca refused /path/to/repo and 'C:\\work\\private repo' at src/core/demo.mjs with ${Object.values(ipcTokens).join(' ')} ${env.OPENROUTER_API_KEY}. `;
    const reply = JSON.stringify({ ok: false, error: { code, message: message + 'extra '.repeat(80) }, _meta: { runtimeId } });
    const rejected = await runLauncher(args, {
      ...deps,
      exec: () => {
        const [lease] = readGovernorState(stateFile);
        assert.equal(lease.dispatchId, null);
        throw Object.assign(new Error('Orca exited'), { status: 1, stdout: '', [stream]: reply });
      }
    });
    const { result, exitCode } = rejected;
    assert.equal(exitCode, 1);
    assert.equal(result.action, 'launch_rejected');
    assert.equal(result.reason, 'orca_launch_rejected');
    assert.equal(result.launchAllowed, false);
    assert.equal(result.launchExecuted, false);
    assert.equal(result.orcaErrorCode, code);
    assert.match(result.orcaErrorMessage, /^Orca refused \[redacted\] and \[redacted\] at \[redacted\] with \[redacted\]/);
    assert(result.orcaErrorMessage.length <= 240);
    for (const credential of [...Object.values(ipcTokens), env.OPENROUTER_API_KEY]) {
      assert(!JSON.stringify(result).includes(credential));
    }
    assert.deepEqual(readGovernorState(stateFile), []);
    const telemetry = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.equal(telemetry.orcaErrorCode, code);
    assert.equal(telemetry.orcaErrorMessage, undefined);
    assert.equal(telemetry.finalAction, 'launch_rejected');
    assert(!JSON.stringify(telemetry).includes('redacted'));

    const retried = await runLauncher(args, { ...deps, exec: start });
    assert.equal(retried.result.action, 'launched');
    assert.equal(retried.result.dedupKey, result.dedupKey);
  });
}

test('pre-start diagnostics omit unsafe identifiers and residual credentials', async (t) => {
  const { deps, stateFile } = fixture(t);
  const { result } = await runLauncher([...worker, '--launch'], {
    ...deps,
    exec: () => {
      throw Object.assign(new Error('Orca exited'), {
        status: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'bad/error code', message: 'Denied: DEMO_PAIRING_CODE: sample-pairing' },
          _meta: { runtimeId: null }
        })
      });
    }
  });
  assert.equal(result.action, 'launch_rejected');
  assert.equal(result.orcaErrorCode, null);
  assert.equal(result.orcaErrorMessage, null);
  assert.deepEqual(readGovernorState(stateFile), []);
});

const invalidArgument = { ok: false, error: { code: 'invalid_argument', message: 'Demo refusal' } };
for (const [failure, details] of [
  ['timeout', { code: 'ETIMEDOUT', stdout: JSON.stringify(invalidArgument) }],
  ['signal', { signal: 'SIGKILL', stdout: JSON.stringify(invalidArgument) }],
  ['non-JSON stderr', { status: 1, stderr: 'unknown subprocess error' }],
  ['runtime error', { status: 1, stdout: JSON.stringify({
    ok: false, error: { code: 'internal_error', message: 'Demo runtime error' }, _meta: { runtimeId: 'active-runtime' }
  }) }],
  ['error with receipt', { status: 1, stdout: JSON.stringify({
    ...invalidArgument, result: { dispatchId: 'ctx_partial', state: 'starting' }
  }) }]
]) {
  test(`Orca ${failure} retains its lease and prevents a duplicate`, async (t) => {
    const { deps, stateFile } = fixture(t);
    const args = [...worker, '--launch'];
    const { result, exitCode } = await runLauncher(args, {
      ...deps,
      exec: () => { throw Object.assign(new Error('Orca stopped'), details); }
    });
    assert.equal(exitCode, 1);
    assert.equal(result.action, 'launch_unconfirmed');
    assert.equal(result.reason, 'orca_start_unconfirmed');
    assert.equal(result.launchExecuted, true);
    assert.equal(result.orcaErrorCode, undefined);
    const [lease] = readGovernorState(stateFile);
    assert.equal(lease.id, result.leaseId);
    assert.equal(lease.dispatchId, failure === 'error with receipt' ? 'ctx_partial' : null);
    const duplicate = await runLauncher(args, { ...deps, exec: assert.fail });
    assert.equal(duplicate.result.action, 'dedup_blocked');
  });
}

test('selector_not_found with a live runtimeId releases the provisional lease and unblocks immediate follow-ups', async (t) => {
  const { deps, env, stateFile } = fixture(t);
  env.ORCA_AGENT_SESSION_ID = session;
  const start = deps.exec;
  const reply = JSON.stringify({
    ok: false,
    error: {
      code: 'selector_not_found',
      message: 'No workspace matches --worktree missing-demo.'
    },
    _meta: { runtimeId: 'active-runtime' }
  });
  const rejected = await runLauncher(['--spec', 'private instructions', '--worktree', 'missing-demo', '--launch'], {
    ...deps,
    exec: () => {
      const [lease] = readGovernorState(stateFile);
      assert.equal(lease.dispatchId, null);
      assert.equal(lease.terminalHash, null);
      throw Object.assign(new Error('Orca exited'), { status: 1, stdout: reply, stderr: '' });
    }
  });
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.result.action, 'launch_rejected');
  assert.equal(rejected.result.reason, 'orca_launch_rejected');
  assert.equal(rejected.result.orcaErrorCode, 'selector_not_found');
  assert.equal(rejected.result.launchExecuted, false);
  assert.deepEqual(readGovernorState(stateFile), []);

  const followUp = await runLauncher([...worker, '--launch', '--dedup-key', 'unrelated-follow-up'], {
    ...deps,
    exec: start
  });
  assert.equal(followUp.exitCode, 0);
  assert.equal(followUp.result.action, 'launched');
  assert.notEqual(followUp.result.reason, 'orca_caller_identity_unverified');
});

test('unrecognized Orca refusal with explicit zero-effect message releases the provisional lease', async (t) => {
  const { deps, env, stateFile } = fixture(t);
  env.ORCA_AGENT_SESSION_ID = session;
  const start = deps.exec;
  const reply = JSON.stringify({
    ok: false,
    error: {
      code: 'future_precheck_refusal',
      message: 'Target precheck failed. Nothing was started; no effects were applied.'
    },
    _meta: { runtimeId: 'active-runtime' }
  });
  const rejected = await runLauncher([...worker, '--launch', '--dedup-key', 'zero-effect-refusal'], {
    ...deps,
    exec: () => {
      throw Object.assign(new Error('Orca exited'), { status: 1, stdout: reply, stderr: '' });
    }
  });
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.result.action, 'launch_rejected');
  assert.equal(rejected.result.reason, 'orca_launch_rejected');
  assert.equal(rejected.result.orcaErrorCode, 'future_precheck_refusal');
  assert.equal(rejected.result.launchExecuted, false);
  assert.deepEqual(readGovernorState(stateFile), []);

  const followUp = await runLauncher([...worker, '--launch', '--dedup-key', 'after-zero-effect'], {
    ...deps,
    exec: start
  });
  assert.equal(followUp.exitCode, 0);
  assert.equal(followUp.result.action, 'launched');
});

test('unrecognized Orca error with live runtimeId and no zero-effect guarantee retains the provisional lease', async (t) => {
  const { deps, env, stateFile } = fixture(t);
  env.ORCA_AGENT_SESSION_ID = session;
  const reply = JSON.stringify({
    ok: false,
    error: {
      code: 'internal_error',
      message: 'Unexpected runtime failure while dispatching worker.'
    },
    _meta: { runtimeId: 'active-runtime' }
  });
  const unconfirmed = await runLauncher([...worker, '--launch', '--dedup-key', 'ambiguous-internal-error'], {
    ...deps,
    exec: () => {
      throw Object.assign(new Error('Orca exited'), { status: 1, stdout: reply, stderr: '' });
    }
  });
  assert.equal(unconfirmed.exitCode, 1);
  assert.equal(unconfirmed.result.action, 'launch_unconfirmed');
  assert.equal(unconfirmed.result.reason, 'orca_start_unconfirmed');
  assert.equal(unconfirmed.result.launchExecuted, true);
  assert.equal(unconfirmed.result.orcaErrorCode, undefined);
  const [lease] = readGovernorState(stateFile);
  assert.equal(lease.id, unconfirmed.result.leaseId);
  assert.equal(lease.dispatchId, null);
  assert.equal(lease.terminalHash, null);

  const followUp = await runLauncher([...worker, '--launch', '--dedup-key', 'blocked-follow-up'], {
    ...deps,
    exec: assert.fail
  });
  assert.equal(followUp.result.action, 'recursion_blocked');
  assert.equal(followUp.result.reason, 'orca_caller_identity_unverified');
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

test('auto-offload permits Claude for routine work only with usable subscription quota', async (t) => {
  const { deps } = fixture(t);
  deps.readQuotas = (host) => (host === peer ? { claude: rates().claude } : rates());
  const { result } = await runLauncher(browser, deps);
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
