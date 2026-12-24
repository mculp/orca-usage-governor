import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearCooldown, detectQuotaExhaustionSignal, readCooldowns, recordQuotaSignal, setCooldown
} from '../src/core/cooldowns.mjs';
import { governWorkers } from '../src/core/governor.mjs';
import { status } from '../src/core/status.mjs';
import { sanitizePublicSnapshot } from '../src/feed/public-filter.js';
import { callTool } from '../src/mcp/server.mjs';
import { fixture, rates } from './fixtures.mjs';

const hour = 3_600_000;
const start = Date.parse('2026-01-03T05:05:00Z');
const bin = join(import.meta.dirname, '../bin/orca-governor.mjs');
const deepseek = 'opencode/deepseek-v4.1-flash-free';
const limitMessage =
  'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';

function setup(t) {
  const made = fixture(t);
  const pool = (id) => ({ id, usedPercent: 10 });
  Object.assign(made.deps, {
    opencodeAvailable: true,
    readQuotas: () => ({ ...rates(), antigravity: { buckets: [pool('gemini-5h'), pool('gemini-weekly')] } })
  });
  return { ...made, stateDir: made.env.ORCA_GOVERNOR_STATE_DIR };
}
const decide = async (deps, request) =>
  (await governWorkers({ selectOnly: true, noAutoOffload: true, ...request }, deps)).decision;

test('cooldowns persist privately, expire and clear', (t) => {
  const { stateDir } = setup(t);
  const set = setCooldown({ stateDir, pool: 'opencode_free', reason: 'limit at /tmp/private/file', now: start });
  assert.equal(set.expiresAt, start + 12 * hour);
  assert.equal(set.reason, 'limit at');
  setCooldown({ stateDir, model: deepseek, hours: 1, now: start });
  assert.equal(statSync(join(stateDir, 'pool-cooldowns.json')).mode & 0o777, 0o600);
  assert.equal(readCooldowns({ stateDir, now: start }).length, 2);
  assert.deepEqual(readCooldowns({ stateDir, now: start + hour }).map(({ id }) => id), ['pool:opencode_free']);
  assert.equal(readCooldowns({ stateDir, now: start + 12 * hour }).length, 0);
  assert.equal(clearCooldown({ stateDir, pool: 'opencode_free', now: start }).cleared, 1);
  assert.equal(clearCooldown({ stateDir, all: true, now: start }).cleared, 1);
  assert.deepEqual(readCooldowns({ stateDir, now: start }), []);
  assert.throws(() => setCooldown({ stateDir, pool: 'no_such_pool' }));
  assert.throws(() => setCooldown({ stateDir, pool: 'opencode_free', model: deepseek }));
  assert.throws(() => setCooldown({ stateDir, pool: 'opencode_free', hours: -1 }));
  writeFileSync(join(stateDir, 'pool-cooldowns.json'), 'not json');
  assert.deepEqual(readCooldowns({ stateDir }), []);
});

test('the free usage limit message is detected and recorded once', (t) => {
  const { stateDir } = setup(t);
  assert.deepEqual(detectQuotaExhaustionSignal(limitMessage), {
    pool: 'opencode_free', reason: 'free_usage_limit_reached', defaultHours: 12
  });
  assert.equal(detectQuotaExhaustionSignal('Tests passed'), null);
  assert.equal(detectQuotaExhaustionSignal(undefined), null);
  assert.equal(recordQuotaSignal({ status: 'idle' }, { stateDir, now: start }), null);
  const first = recordQuotaSignal({ error: { message: limitMessage } }, { stateDir, now: start });
  assert.equal(first.expiresAt, start + 12 * hour);
  assert.equal(recordQuotaSignal({ message: limitMessage }, { stateDir, now: start + hour }), null);
  assert.equal(readCooldowns({ stateDir, now: start + hour })[0].expiresAt, first.expiresAt);
});

test('a cooling free pool sends --fast to Helium, then Sonnet, and returns after expiry', async (t) => {
  const { deps, stateDir } = setup(t);
  setCooldown({ stateDir, pool: 'opencode_free', reason: 'free_usage_limit_reached', now: start });
  const cooling = await decide(deps, { fast: true, task: { summary: 'Quick lookup' } });
  assert.deepEqual([cooling.selected.id, cooling.selected.effort], ['antigravity/gemini-helium', 'high']);
  const candidate = cooling.candidates.find(({ id }) => id === deepseek);
  assert.equal(candidate.eligible, false);
  assert.equal(candidate.safeParallelCapacity, 0);
  assert.equal(candidate.reason, 'pool_cooldown: free_usage_limit_reached (resets in 12.0h)');

  const noGemini = await decide({ ...deps, readQuotas: rates }, { fast: true, task: { summary: 'Quick lookup' } });
  assert.deepEqual([noGemini.selected.id, noGemini.selected.effort], ['claude/claude-sonnet-5-6', 'medium']);

  const snapshot = await status(deps);
  assert.equal(snapshot.cooldowns[0].id, 'pool:opencode_free');
  assert.equal(snapshot.hosts.local.quotas.opencode_free.capped, true);
  assert.equal(snapshot.hosts.local.quotas.opencode_free.cooldownUntil, start + 12 * hour);

  const later = { ...deps, now: () => start + 12 * hour };
  assert.equal((await decide(later, { fast: true, task: { summary: 'Quick lookup' } })).selected.id, deepseek);
});

test('a cooling model is skipped', async (t) => {
  const { deps, stateDir } = setup(t);
  setCooldown({ stateDir, model: deepseek, reason: 'flaky', now: start });
  const decision = await decide(deps, { fast: true, task: { summary: 'Quick lookup' } });
  assert.equal(decision.selected.id, 'antigravity/gemini-helium');
  assert.equal(decision.candidates.find(({ id }) => id === deepseek).reason, 'model_cooldown: flaky');
});

test('QA and browser launches are promoted out of the lightweight tier unless asked for', async (t) => {
  const { deps } = setup(t);
  deps.cooldowns = [];
  // No key, so local rules classify these as fast_inference.
  const requests = [
    { origin: 'QA', task: { summary: 'fast_inference' } },
    { task: { summary: 'fast_inference', needsBrowser: true } },
    { task: { summary: 'fast_inference', kind: 'qa' } }
  ];
  for (const request of requests) {
    const decision = await decide(deps, request);
    assert.equal(decision.tier, 'gpt_routine');
    assert.equal(decision.tierPromotionReason, 'qa_browser_promoted_from_fast_inference');
    assert.notEqual(decision.selected.id, deepseek);
  }
  assert.equal((await decide(deps, { task: { summary: 'fast_inference' } })).selected.id, deepseek);
  for (const explicit of [{ fast: true }, { tier: 'fast_inference' }]) {
    const decision = await decide(deps, { ...explicit, origin: 'qa', task: { summary: 'Check page', needsBrowser: true } });
    assert.equal(decision.selected.id, deepseek);
    assert.equal(decision.tierPromotionReason, undefined);
  }
});

test('a Jev fast_inference answer is promoted for a QA browser pass', async (t) => {
  const { deps } = setup(t);
  deps.cooldowns = [];
  const { createServer } = await import('node:net');
  const socket = join(deps.cwd, 'j.sock');
  const server = createServer((connection) => connection.on('data', () => connection.end(JSON.stringify({
    jevCalled: true, jevTier: 'fast_inference', confidence: 0.46, heavyCoding: 0.1, fallbackReason: null
  }))));
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => server.close());
  const decision = await decide(
    { ...deps, decisionSocket: socket },
    { origin: 'qa', task: { summary: 'Verify the signup flow', needsBrowser: true } }
  );
  assert.equal(decision.jevTier, 'fast_inference');
  assert.equal(decision.tier, 'gpt_routine');
  assert.notEqual(decision.selected.id, deepseek);
});

test('CLI and MCP manage cooldowns', async (t) => {
  const { deps, env } = setup(t);
  const cli = (...args) => spawnSync(process.execPath, [bin, 'cooldown', ...args], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(cli('set', '--pool', 'opencode_free', '--hours', '2').stdout).cooldown.target, 'opencode_free');
  assert.equal(JSON.parse(cli('status', '--json').stdout).cooldowns.length, 1);
  assert.equal(JSON.parse(cli('clear', '--all').stdout).cleared, 1);
  assert.equal(cli('set', '--pool', 'nope').status, 1);
  await callTool('governor_cooldown', { action: 'set', model: deepseek, hours: 0.5 }, deps);
  assert.equal((await callTool('governor_cooldown', { action: 'status' }, deps)).cooldowns[0].kind, 'model');
  assert.equal((await callTool('governor_cooldown', { action: 'clear', model: deepseek }, deps)).cleared, 1);
  await assert.rejects(callTool('governor_cooldown', { action: 'drop' }, deps));
});

test('public snapshots exclude cooldowns', () => {
  const cooldowns = [{ id: 'pool:opencode_free', reason: 'sample_cooldown_marker' }];
  const safe = sanitizePublicSnapshot(
    { generatedAt: '2026-01-03T05:05:00Z', commits: [], projects: [], hosts: [], stats: {}, cooldowns },
    { publicProjects: [] }
  );
  assert(!JSON.stringify(safe).includes('cooldown'));
});
