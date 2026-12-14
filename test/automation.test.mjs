import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { runAutomationGovernor } from '../src/core/automation.mjs';
import { fixture, session, success } from './fixtures.mjs';
import { readGovernorState } from '../src/core/fleet.mjs';

function setup(t) {
  const data = fixture(t);
  const { deps, config } = data;
  const schedule = { scheduleHour: 5, scheduleMinute: 0, graceMinutes: 35, timezone: 'UTC' };
  config.automations = {
    audit: { ...schedule, id: 'daily-audit' },
    checks: { ...schedule, id: 'daily-checks' },
    isolated: { ...schedule, id: 'independent', overlapGroup: 'other', worktreePrefix: 'nightly' }
  };
  const run = (job = 'audit', ...args) => runAutomationGovernor(['--job', job, '--precheck', ...args], deps);
  return { ...data, run };
}

test('job previews do not launch, expose prompts or write reservations', async (t) => {
  const { deps, stateFile, autoStateFile, launches } = setup(t);
  const outcome = await runAutomationGovernor(['--job', 'audit'], deps);
  assert.equal(outcome.exitCode, 0);
  assert(!JSON.stringify(outcome).includes('Saved private prompt'));
  assert(!existsSync(stateFile));
  assert(!existsSync(autoStateFile));
  assert(!launches.length);
});

test('precheck reserves before a structured chat and exits 20 to suppress the raw run', async (t) => {
  const { deps, stateFile, autoStateFile, run, logFile } = setup(t);
  deps.exec = (_, args, options) => {
    assert.equal(readGovernorState(stateFile)[0].terminalHash, null);
    assert.equal(JSON.parse(readFileSync(autoStateFile)).runs[0].status, 'pending');
    assert.equal(options.env.ORCA_GOVERNOR_ACTIVE, '1');
    assert.equal(args[args.indexOf('--surface') + 1], 'chat');
    assert.equal(args[args.indexOf('--prompt') + 1], 'Saved private prompt');
    assert(args.includes('--no-parent'));
    return success({
      worktree: { id: 'demo::/path/to/repo' },
      launch: { outcome: { kind: 'structured', sessionId: session } }
    });
  };
  const outcome = await run();
  assert.equal(outcome.exitCode, 20);
  assert.equal(outcome.result.worktreeName, 'auto-audit-20260103');
  assert.equal(outcome.result.sessionHash, readGovernorState(stateFile)[0].terminalHash);
  assert.equal(statSync(autoStateFile).mode & 0o777, 0o600);
  assert(!readFileSync(logFile, 'utf8').includes('Saved private prompt'));
  deps.env.ORCA_AGENT_SESSION_ID = session;
  assert.equal((await run('checks')).result.action, 'recursion_blocked');
});

for (const [time, allowed] of [
  ['04:57:59', false],
  ['04:58:00', true],
  ['05:35:00', true],
  ['05:35:01', false]
]) {
  test('grace window at ' + time, async (t) => {
    const { run, deps, launches } = setup(t);
    deps.now = () => Date.parse('2026-01-03T' + time + 'Z');
    assert.equal((await run()).exitCode, allowed ? 20 : 24);
    assert.equal(launches.length, Number(allowed));
  });
}
test('catchup after midnight uses the previous scheduled day', async (t) => {
  const { deps, run } = setup(t);
  deps.now = () => Date.parse('2026-01-03T00:05:00Z');
  assert.equal((await run('audit', '--scheduled-hour', '23', '--scheduled-minute', '55')).result.date, '2026-01-02');
});

test('the grace window is checked again after a slow quota read', async (t) => {
  const { run, deps, launches } = setup(t);
  const rates = deps.readQuotas;
  let time = deps.now();
  deps.now = () => time;
  deps.readQuotas = () => {
    time = Date.parse('2026-01-03T05:36:00Z');
    return rates();
  };
  assert.equal((await run()).result.action, 'catchup_window_expired');
  assert(!launches.length);
});

test('settled chat with an open shell allows a sibling but same-day repeats remain suppressed', async (t) => {
  const { run, deps, launches } = setup(t);
  assert.equal((await run()).exitCode, 20);
  deps.readWorktreeChats = () => [
    {
      worktreeId: 'demo::/path/to/repo',
      status: 'working',
      name: 'auto-audit-20260103',
      liveTerminalCount: 1,
      agents: [{ orcaSessionId: session, state: 'done' }]
    }
  ];
  const repeat = await run();
  assert.equal(repeat.result.action, 'duplicate_blocked');
  assert.equal(repeat.exitCode, 24);
  assert.equal((await run('checks')).exitCode, 20);
  assert.equal(launches.length, 2);
});

test('active children, workers and unobserved launches block related jobs', async (t) => {
  const { run, deps } = setup(t);
  deps.readWorktreeChats = () => [
    { name: 'auto-audit-20260103', agents: [{ state: 'done', children: [{ state: 'working' }] }] }
  ];
  assert.equal((await run('checks')).result.action, 'overlap_blocked');
  deps.readWorktreeChats = () => [];
  deps.readWorkers = () => [{ workspace: '/path/to/auto-audit-20260103', state: 'ready' }];
  assert.equal((await run('checks')).result.action, 'overlap_blocked');
  deps.readWorkers = () => [];
  assert.equal((await run()).exitCode, 20);
  assert.equal((await run('checks')).result.action, 'overlap_blocked');
  assert.equal((await run('isolated')).result.worktreeName, 'nightly-isolated-20260103');
});

test('failed spawn leaves a pending record and blocks a second start', async (t) => {
  const { run, deps, autoStateFile } = setup(t);
  deps.exec = () => {
    throw new Error('unknown outcome');
  };
  assert.equal((await run()).exitCode, 25);
  assert.equal(JSON.parse(readFileSync(autoStateFile)).runs[0].status, 'pending');
  assert.equal((await run('checks')).result.action, 'overlap_blocked');
});

for (const [caseName, modify] of Object.entries({
  invalidLedger: (data) => {
    return data.run('audit', '--dry-run').then(() => writeFileSync(data.autoStateFile, 'corrupt'));
  },
  noPrompt: ({ deps }) => {
    deps.readAutomationPrompt = () => '';
  },
  missingInventory: ({ deps }) => {
    deps.readWorkers = () => null;
  },
  malformedSchedule: ({ config }) => {
    config.automations.audit.scheduleHour = 24;
  },
  recursive: ({ deps }) => {
    deps.env.ORCA_GOVERNOR_DEPTH = '1';
  }
}))
  test('automation fails closed on ' + caseName, async (t) => {
    const data = setup(t);
    await modify(data);
    assert.equal((await data.run()).exitCode, 25);
    assert(!data.launches.length);
  });

test('invalid override or no usable quota exits 24 without spawning', async (t) => {
  const { run, deps, launches } = setup(t);
  assert.equal((await run('audit', '--override', 'unavailable/model')).exitCode, 24);
  deps.readQuotas = () => null;
  assert.equal((await run()).exitCode, 24);
  assert(!launches.length);
});

test('explicit automation ID and manual launch work without a registry', async (t) => {
  const { deps } = fixture(t);
  const result = await runAutomationGovernor(
    ['--job', 'demo', '--automation-id', session, '--manual', '--launch'],
    deps
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.result.action, 'launched');
});
