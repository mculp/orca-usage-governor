import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { rpc, callTool } from '../src/mcp/server.mjs';
import { askWorker, installBridge } from '../src/core/bridge.mjs';
import { fixture, legacyConfig, peer, rates, success } from './fixtures.mjs';
import { defaultConfig, readConfig, saveConfig, writeAtomicState } from '../src/core/config.mjs';
import { SOL } from '../src/core/catalog.mjs';
import { capacity, status } from '../src/core/status.mjs';
import { hostRef } from '../src/core/privacy.mjs';
import { runLauncher } from '../src/core/launcher.mjs';
import { runSavingsReport } from '../src/core/savings.mjs';

const bin = fileURLToPath(new URL('../bin/orca-governor.mjs', import.meta.url));
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const ask = (name, args) => request(1, 'tools/call', { name, arguments: args });
function machine(t) {
  const data = fixture(t);
  const { cwd, env } = data;
  env.ORCA_CLI_COMMAND = join(cwd, 'fake-orca');
  env.PATH = process.env.PATH;
  writeFileSync(
    env.ORCA_CLI_COMMAND,
    `#!/usr/bin/env node
const [command, sub] = process.argv.slice(2)
const result = {
  environment: { environments: [] },
  orchestration: sub === 'worker-list' ? { workers: [] } : { state: 'ready', dispatchId: 'ctx_cli' },
  worktree: sub === 'ps' ? { worktrees: [] } : { worktree: { repoId: 'demo' } },
  account: { rateLimits: ${JSON.stringify(rates())} }
}[command]
if (!result) process.exit(1)
console.log(JSON.stringify({ ok: true, result }))
`,
    { mode: 0o700 }
  );
  // Subprocesses read the real machine, so switch the health floors off.
  data.config.policy.minFreeDiskGib = 0;
  data.config.policy.maxSwapUsedPct = 100;
  data.config.policy.minMemoryFreePct = 0;
  data.config.policy.maxSwapUsedGib = null;
  saveConfig(data.config, env);
  const run = (args, input) =>
    spawnSync(process.execPath, [bin, ...args], { cwd, env, input, encoding: 'utf8', timeout: 15000 });
  return { ...data, run };
}

test('CLI help covers every interface and safe mode', (t) => {
  const { run } = machine(t);
  const { status, stdout } = run(['--help']);
  assert.equal(status, 0);
  for (const word of [
    'select',
    'worker',
    'retry',
    'agent',
    'job',
    'savings',
    'scorecard',
    'status',
    'mcp',
    'config',
    '--launch',
    '--dry-run'
  ]) {
    assert(stdout.includes(word));
  }
});
test('CLI reads explicit config and state directories', (t) => {
  const { run, env, configFile, config, cwd } = machine(t);
  saveConfig(config, env);
  delete env.ORCA_GOVERNOR_CONFIG;
  const output = run(['config', '--config', configFile]);
  assert.equal(JSON.parse(output.stdout).policy.defaultPairedHost, peer);
  const worker = run(['worker', '--config', configFile, '--state-dir', cwd, '--summary', 'Routine edits', '--spec', 'private spec']);
  assert.equal(worker.status, 0);
  assert.equal(JSON.parse(worker.stdout).mode, 'dry-run');
  assert(existsSync(join(cwd, 'decisions.jsonl')));
  assert(!worker.stdout.includes('private spec'));
});

test('readConfig and the CLI migrate a saved v0.1.0 allowlist', (t) => {
  const { run, env, configFile } = machine(t);
  writeAtomicState(configFile, legacyConfig);
  const defaults = defaultConfig();
  const expected = {
    ...legacyConfig,
    policy: {
      ...defaults.policy,
      ...legacyConfig.policy,
      allowlistedOverrides: {
        ...defaults.policy.allowlistedOverrides,
        [SOL]: ['medium']
      }
    }
  };
  assert.deepEqual(readConfig(env), expected);
  const { status, stdout } = run(['config']);
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout), expected);
});

test('CLI previews one worker and prevents a duplicate across processes', (t) => {
  const { run } = machine(t);
  const args = ['worker', '--launch', '--spec', 'Demo'];
  assert.equal(JSON.parse(run(args).stdout).action, 'launched');
  const duplicate = run(args);
  assert.equal(duplicate.status, 1);
  assert.equal(JSON.parse(duplicate.stdout).action, 'dedup_blocked');
});

test('CLI exits nonzero on recursion and does not print supplied secrets in errors', (t) => {
  const { run, env } = machine(t);
  env.ORCA_GOVERNOR_ACTIVE = '1';
  const result = run(['select', '--summary', 'Routine']);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).action, 'recursion_blocked');
  const invalid = run(['retry', '--spec', 'private input']);
  assert.equal(invalid.status, 1);
  assert(!invalid.stderr.includes('private input'));
});

test('MCP handshake and tools are newline delimited with no notification response', (t) => {
  const { run } = machine(t);
  const lines = [
    request(1, 'initialize', { protocolVersion: '2025-11-25' }),
    request(undefined, 'notifications/initialized'),
    request(2, 'ping'),
    request(3, 'tools/list'),
    request(4, 'unknown')
  ];
  const result = run(['mcp'], lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const responses = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    responses.map((row) => row.id),
    [1, 2, 3, 4]
  );
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(responses[0].result.serverInfo, { name: 'usage-governor', version });
  assert.equal(responses[0].result.protocolVersion, '2025-11-25');
  assert.deepEqual(responses[1].result, {});
  assert.deepEqual(
    responses[2].result.tools.map((tool) => tool.name),
    [
      'governor_select', 'governor_launch', 'governor_status', 'governor_cooldown', 'governor_savings', 'governor_scorecard', 'governor_ab_report',
      'governor_compute_status', 'governor_compute_place'
    ]
  );
  assert.equal(responses[3].error.code, -32601);
});

test('MCP accepts byte-framed Unicode and recovers from malformed NDJSON', (t) => {
  const { run } = machine(t);
  const body = JSON.stringify(request('é', 'ping'));
  const framed = run(['mcp'], 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  assert.equal(JSON.parse(framed.stdout.split('\r\n\r\n')[1]).id, 'é');
  const result = run(['mcp'], '{bad\n' + JSON.stringify(request(1, 'ping')) + '\n');
  assert.equal(JSON.parse(result.stdout.split('\n')[0]).error.code, -32700);
  assert.equal(JSON.parse(result.stdout.split('\n')[1]).id, 1);
});

test('MCP select checks the target account and never launches', async (t) => {
  const { deps, launches } = fixture(t);
  const seen = [];
  deps.readQuotas = (host) => {
    seen.push(host);
    return rates();
  };
  const decision = await callTool('governor_select', { summary: 'Routine edits', on: peer }, deps);
  assert.equal(decision.host, peer);
  assert.equal(decision.selected.id, 'claude/claude-sonnet-5-6');
  assert.deepEqual(seen, [peer]);
  assert(!launches.length);
});

test('MCP launch requires literal opt-in and cannot smuggle launch flags through text', async (t) => {
  const { deps, launches } = fixture(t);
  const name = 'governor_launch';
  for (const input of [
    { spec: '--launch' },
    { spec: 'preview', dryRun: false },
    { spec: 'preview', launch: true, dryRun: true }
  ]) {
    assert.equal((await callTool(name, input, deps)).launchExecuted, false);
  }
  assert(!launches.length);
  const output = await rpc(ask(name, { spec: 'private', launch: true }), deps);
  assert.equal(output.result.structuredContent.action, 'launched');
  assert(!JSON.stringify(output).includes('private'));
  assert.equal(launches.length, 1);
  assert.equal((await callTool(name, { spec: 'private', launch: true }, deps)).action, 'dedup_blocked');
});

test('MCP validation rejects invalid flags and sends no error details', async (t) => {
  const { deps, launches } = fixture(t);
  for (const args of [
    { launch: 'true' },
    { launch: true, spec: 'sensitive', stateFile: 'overwrite' },
    { launch: true, kind: 'retry', task: 'task_a' },
    { launch: true, spec: 1 }
  ]) {
    const out = await rpc(ask('governor_launch', args), deps);
    assert(out.result.isError);
    assert(!JSON.stringify(out).includes('sensitive'));
  }
  assert.equal((await rpc(ask('unknown', {}), deps)).error.code, -32602);
  assert(!launches.length);
});

test('MCP retry and agent use the same launch path as the CLI', async (t) => {
  const { deps, launches } = fixture(t);
  await callTool('governor_launch', { kind: 'agent', worktree: 'id:demo', launch: true }, deps);
  await callTool('governor_launch', { kind: 'retry', task: 'task_retry', retryOf: 'ctx_old', launch: true }, deps);
  assert.equal(launches[0].args[0], 'agent');
  assert(launches[1].args.includes('--retry-of'));
});

test('status includes configured hosts, live quotas and allowlisted recent fields only', async (t) => {
  const { deps, env, logFile } = fixture(t);
  mkdirSync(env.ORCA_GOVERNOR_STATE_DIR);
  writeFileSync(
    logFile,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      finalAction: 'launched',
      host: 'local',
      secret: 'private',
      selected: { id: 'unlisted/private' },
      prompt: 'private'
    }) + '\n{malformed'
  );
  const report = await callTool('governor_status', {}, deps);
  assert.equal(report.hosts[peer].maxConcurrent, 3);
  assert.equal(report.hosts.local.quotas.codex.shortLeftPct, 90);
  assert.equal(report.decisions[0].action, 'launched');
  assert(!JSON.stringify(report).includes('private'));
  assert.deepEqual(report, await status(deps));
});

test('CLI and MCP resolve multiple configured repos and capacity reports sanitized launches', async (t) => {
  const { deps, launches, config, logFile } = fixture(t);
  const localIds = ['00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000011'];
  const remoteIds = ['00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000013'];
  config.hosts[peer].repos = { [localIds[0]]: 'id:' + remoteIds[0], ['id:' + localIds[1]]: remoteIds[1] };
  config.policy.jevEnabled = false;
  const row = { kind: 'git', setupState: 'ready', hostId: 'local' };
  const local = localIds.map((repoId, i) => ({ ...row, repoId, displayName: 'local-' + i, path: '/path/to/repo-' + i }));
  const remote = remoteIds.map((repoId, i) => ({ ...row, repoId, displayName: 'remote-' + i }));
  const exec = deps.exec;
  delete deps.resolveRemoteRepo;
  deps.exec = (command, args, options) => {
    if (args[0] !== 'project') return exec(command, args, options);
    return success({ setups: args.includes('local') ? local : [...remote, { ...row, repoId: 'coincidental', displayName: 'local-0' }] });
  };

  const auto = await runLauncher([
    '--launch', '--spec', 'Fixture spec', '--summary', 'Update parser', '--prefer-remote',
    '--needs-browser', '--worktree', 'new-child', '--name', 'sample-one', '--repo', 'name:local-0'
  ], deps);
  assert.equal(auto.result.action, 'launched');
  assert.equal(auto.result.autoOffloaded, true);
  const pin = await callTool('governor_launch', {
    launch: true, spec: 'Fixture spec', worktree: 'new-child', name: 'sample-two',
    on: peer, repo: 'path:' + local[1].path
  }, deps);
  assert.equal(pin.action, 'launched');
  assert.deepEqual(launches.map(({ args }) => args[args.indexOf('--repo') + 1]), remoteIds.map((id) => 'id:' + id));

  const log = readFileSync(logFile, 'utf8');
  assert(!log.includes(peer));
  assert(!log.includes('/path/to/repo'));
  assert(remoteIds.every((id) => !log.includes(id)));
  for (const [index, decision] of log.trim().split('\n').map(JSON.parse).entries()) {
    assert.equal(decision.action, 'launched');
    assert.equal(decision.action, decision.finalAction);
    assert.equal(decision.host, hostRef(peer));
    assert.equal(decision.origin, index === 0 ? 'cli' : 'mcp');
    assert.match(decision.repoRef, /^[a-f0-9]{64}$/);
    assert.equal(decision.repoRef, decision.repoHash);
    assert.equal(decision.model, decision.selected.id);
    assert.equal(decision.reason, 'orca_worker_started');
  }

  const report = await capacity(deps);
  assert.equal(report.activeLeases, 2);
  assert.equal(report.recentOffloads.remote, 2);
  assert.equal(report.recentOffloads.autoOffloaded, 1);
  assert.equal(report.recentOffloads.local, 0);
  assert.deepEqual(report.hosts[hostRef(peer)].browserSlots, { active: 1, limit: 1, remaining: 0 });
  assert(!JSON.stringify(report).includes(peer));
});

test('health aliases the sanitized capacity CLI and counts legacy confirmed launches', (t) => {
  const { run, env, logFile } = machine(t);
  mkdirSync(env.ORCA_GOVERNOR_STATE_DIR);
  const timestamp = new Date().toISOString();
  writeFileSync(logFile, [
    { finalAction: 'launched', timestamp, host: 'local', launchExecuted: true },
    { action: 'launch_unconfirmed', timestamp, host: peer, launchExecuted: true }
  ].map((row) => JSON.stringify(row) + '\n').join(''));
  for (const command of ['capacity', 'health']) {
    const { status, stdout } = run([command, '--dry-run']);
    assert.equal(status, 0);
    const report = JSON.parse(stdout);
    assert.equal(report.recentOffloads.local, 1);
    assert.equal(report.recentOffloads.remote, 0);
    assert.equal(report.hosts[hostRef(peer)].health.status, 'unknown');
    assert(!stdout.includes(peer));
  }
});

test('MCP savings returns measured groups and reports missing evidence', async (t) => {
  const { deps } = fixture(t);
  deps.execSqlite = () => {
    throw new Error('private');
  };
  const report = await callTool('governor_savings', { host: 'local' }, deps);
  assert.equal(report.coverage, null);
  assert.equal(report.jev.calls, 0);
  assert(!JSON.stringify(report).includes('private'));
});

test('actual read-only SQLite join links sanitized decisions and records completed tasks', (t) => {
  const { cwd, deps, env, logFile } = fixture(t);
  env.ORCA_USER_DATA_PATH = cwd;
  const db = join(cwd, 'orchestration.db');
  execFileSync('sqlite3', [
    db,
    `
    CREATE TABLE worker_dispatches(dispatch_id, worktree_id, start_options, state, effects, created_at, updated_at);
    CREATE TABLE dispatch_contexts(id, task_id, retry_of_dispatch_id, status, failure_count, host_scope,
      assignee_orca_session_id, dispatched_at, created_at, completed_at);
    CREATE TABLE tasks(id, task_title, display_name, completed_at);
    INSERT INTO worker_dispatches VALUES ('ctx_one','repo::/path/to/repo','{"agent":"codex","model":"gpt-6-luna"}',
      'succeeded','[]','2026-01-01 00:00:00','2026-01-01 00:00:05');
  `
  ]);
  const before = readFileSync(db);
  mkdirSync(env.ORCA_GOVERNOR_STATE_DIR);
  writeFileSync(
    logFile,
    JSON.stringify({
      timestamp: '2026-01-01T00:00:00Z',
      mode: 'launch',
      launchExecuted: true,
      finalAction: 'launched',
      dispatchId: 'ctx_one'
    })
  );
  return runSavingsReport(['--repo', 'repo', '--json'], deps).then(({ result }) => {
    assert.equal(result.coverage.postCutoverProductionCoveragePct, 100);
    assert.equal(result.actualConsumption.governedProduction[0].elapsedSecMedian, 5);
    assert.deepEqual(readFileSync(db), before);
  });
});

test('atomic MCP entry resolves a real module and does not contain a key', async (t) => {
  const { cwd, env } = machine(t);
  const url = pathToFileURL(fileURLToPath(new URL('../src/mcp/server.mjs', import.meta.url)));
  const close = await installBridge(
    url,
    () => 'sample-secret',
    () => true,
    cwd
  );
  t.after(close);
  const file = join(cwd, '.orca', 'usage-governor', 'mcp-entry.mjs');
  const entry = readFileSync(file, 'utf8');
  assert(entry.includes(url.href));
  assert(!entry.includes('sample-secret'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)));
  const { args } = manifest.contributes.mcpServers[0];
  const result = spawnSync(process.execPath, args, {
    env,
    input: JSON.stringify(request(1, 'ping')) + '\n',
    encoding: 'utf8'
  });
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).id, 1);
  const address = JSON.parse(/decisionSocket: (.+) }/.exec(entry)[1]);
  if (address) assert.equal((await askWorker(address, 'sample-secret')).fallbackReason, 'jev_sensitive_summary');
});

test('uninitialized MCP entry reports only a clean diagnostic to stderr', (t) => {
  const { env } = machine(t);
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)));
  const result = spawnSync(process.execPath, manifest.contributes.mcpServers[0].args, { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /not initialized/);
  assert(!result.stderr.includes(env.HOME));
});

test(
  'MCP uses the worker secret without returning it or sending the dispatch body',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { deps } = fixture(t);
    const home = mkdtempSync('/tmp/governor-');
    const key = 'example-only-classifier-value';
    const close = await installBridge(
      new URL('../src/mcp/server.mjs', import.meta.url),
      async () => key,
      () => true,
      home
    );
    t.after(() => {
      close();
      rmSync(home, { recursive: true, force: true });
    });
    const entry = readFileSync(join(home, '.orca', 'usage-governor', 'mcp-entry.mjs'), 'utf8');
    deps.decisionSocket = JSON.parse(/decisionSocket: (.+) }/.exec(entry)[1]);
    let posted;
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + key);
      posted = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          model: 'typesafe/jev-1.14',
          provider: 'TypeSafe',
          usage: { cost: 0, cost_details: { upstream_inference_completions_cost: 0 } },
          answers: {
            tier: { type: 'choice', choice: 'gpt_routine', confidence: 0.91 },
            heavy_coding: { type: 'noul', noul: 0.8 }
          }
        })
      };
    });
    const reply = await callTool('governor_launch', { summary: 'Fix parser', spec: 'Private dispatch body' }, deps);
    assert.equal(posted.state, 'Fix parser');
    assert.equal(reply.jevDecisionOnlyVerified, true);
    assert.equal(reply.launchExecuted, false);
    assert(!JSON.stringify([reply, entry, posted]).includes(key));
    assert(!JSON.stringify([reply, entry, posted]).includes('Private dispatch body'));
  }
);

function publicationFixture(t) {
  const { cwd } = fixture(t);
  const script = fileURLToPath(new URL('../scripts/secret-check.mjs', import.meta.url));
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git(['init', '--quiet']);
  const path = join(cwd, 'example');
  const scan = (blocklist = '') =>
    spawnSync(process.execPath, [script], {
      cwd,
      env: { ...process.env, SECRET_CHECK_BLOCKLIST_FILE: blocklist },
      encoding: 'utf8'
    });
  writeFileSync(path, '192.0.2.10');
  git(['add', 'example']);
  return { cwd, path, git, scan };
}

test('publication gate rejects staged leaks even after the worktree is cleaned', (t) => {
  const { path, git, scan } = publicationFixture(t);
  assert.equal(scan().status, 0);
  const sample = 'gh' + 'p_' + 'synthetic';
  writeFileSync(path, sample);
  git(['add', 'example']);
  writeFileSync(path, 'clean');
  const result = scan();
  assert.equal(result.status, 1);
  assert(!result.stderr.includes(sample));
});

test('publication gate catches personal paths and local hostnames in working files', (t) => {
  const { path, scan } = publicationFixture(t);
  const windows = ['C:', 'Users', 'example', 'project'].join('\\');
  for (const value of [
    '/Users/' + 'example/repo',
    'root=/home/' + 'example/repo',
    windows,
    JSON.stringify(windows),
    'paired-host' + '.LAN'
  ]) {
    writeFileSync(path, value);
    const result = scan();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /personal path|private hostname/);
    assert(!result.stderr.includes(value));
  }
});

test('publication gate reads optional local terms literally and fails closed if the file is missing', (t) => {
  const { cwd, path, scan } = publicationFixture(t);
  const list = join(cwd, '.git', 'blocklist.txt');
  assert.equal(scan(list).status, 1);
  writeFileSync(list, '# ignored\r\n\r\n  Example.Term  \r\n');
  writeFileSync(path, '# ignored ExampleXTerm');
  assert.equal(scan(list).status, 0);
  writeFileSync(path, 'matched EXAMPLE.term in a file');
  assert.equal(scan().status, 0);
  const result = scan(list);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local blocklist match/);
  assert.doesNotMatch(result.stderr, /example\.term/i);
});

test('published configuration validates against the same schema as the plugin', async (t) => {
  const { env, configFile } = fixture(t);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const example = JSON.parse(readme.split('```json\n')[1].split('\n```')[0]);
  const saved = saveConfig(example, env);
  assert.equal(saved.policy.defaultPairedHost, peer);
  const output = spawnSync(process.execPath, [bin, 'config', '--config', configFile], { env, encoding: 'utf8' });
  assert.equal(output.status, 0);
  assert.deepEqual(JSON.parse(output.stdout), saved);
});
