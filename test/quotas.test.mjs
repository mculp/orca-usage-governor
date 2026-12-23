import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import {
  ASTRA,
  FABLE,
  HELIUM,
  OPUS_5_6,
  SONNET_5_6
} from '../src/core/catalog.mjs';
import { createOrcaReaders } from '../src/core/fleet.mjs';
import { governWorkers } from '../src/core/governor.mjs';
import {
  classifyTransientPollerDegradation,
  evaluateQuotas,
  hashAccountIdentity,
  MAX_RATE_LIMITED_CACHE_AGE_MS,
  RATE_LIMITED_CACHE_BUFFER_PCT,
  RATE_LIMITED_MIN_BUFFERED_LEFT_PCT,
  syncCrossHostQuotas
} from '../src/core/quotas.mjs';
import { status } from '../src/core/status.mjs';
import { fixture, peer } from './fixtures.mjs';

const dayMs = 24 * 60 * 60 * 1000;
const hourMs = 60 * 60 * 1000;
const success = (result) => JSON.stringify({ ok: true, result });

function multiAbConfig() {
  return {
    policy: {
      jevEnabled: false,
      abExperiments: [
        {
          id: 'opus56-vs-astra-v1',
          enabled: true,
          arms: [`${OPUS_5_6}:high`, `${ASTRA}:max`],
          tiers: ['gpt_routine'],
          abLanes: ['high-craft', 'architecture', 'visual', 'diorama'],
          minClaudeWeeklyLeftPct: 20,
          maxCodexWeeklyUsedPct: 80
        },
        {
          id: 'sonnet56-vs-helium-v1',
          enabled: true,
          arms: [`${SONNET_5_6}:medium`, `${HELIUM}:high`],
          tiers: ['gpt_routine'],
          autoApplyTiers: ['gpt_routine'],
          abLanes: ['coding', 'code', 'standard-coding', 'feature', 'bugfix'],
          excludeOrigins: ['qa'],
          minClaudeWeeklyLeftPct: 20,
          minGeminiWeeklyLeftPct: 15
        },
        {
          id: 'fable-vs-astra-v1',
          enabled: true,
          arms: [`${FABLE}:max`, `${ASTRA}:max`],
          tiers: ['fable_complex'],
          minFableWeeklyLeftPct: 15,
          maxCodexWeeklyUsedPct: 80
        }
      ]
    }
  };
}

function rateLimitedClaude(now, overrides = {}) {
  const retryAtMs = now + 38 * 60_000;
  return {
    status: 'error',
    error: 'Claude usage is rate limited right now.',
    updatedAt: now - 30 * 60_000,
    usageMetadata: { failureKind: 'rate-limited', retryAtMs },
    session: null,
    weekly: { usedPercent: 47, resetsAt: now + 7 * dayMs },
    fableWeekly: { usedPercent: 12, resetsAt: now + 7 * dayMs },
    ...overrides
  };
}

test('transient poller 429 constants match fail-closed safety policy', () => {
  assert.equal(RATE_LIMITED_CACHE_BUFFER_PCT, 5);
  assert.equal(RATE_LIMITED_MIN_BUFFERED_LEFT_PCT, 15);
  assert.equal(MAX_RATE_LIMITED_CACHE_AGE_MS, 24 * 60 * 60 * 1000);
});

test('flat-rate Claude and Fable degrade safely with -5% buffer on transient poller 429', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const retryAtMs = now + 38 * 60_000;
  const evaluated = evaluateQuotas({ claude: rateLimitedClaude(now, { usageMetadata: { failureKind: 'rate-limited', retryAtMs } }) }, now);

  assert.equal(evaluated.claude.eligible, true);
  assert.equal(evaluated.claude.weeklyLeftPct, 48);
  assert.equal(evaluated.claude.effectiveLeftPct, 48);
  assert.equal(evaluated.claude.pollerRateLimited, true);
  assert.equal(evaluated.claude.retryAtMs, retryAtMs);
  assert.equal(evaluated.claude.cachedQuotaAgeMs, 30 * 60_000);
  assert.equal(evaluated.claude.reason, 'eligible (cached quota -5% buffer; usage poller rate-limited)');
  assert.equal(evaluated.claude.runwayPctPerDay, Number((48 / 7).toFixed(4)));
  assert.equal(evaluated.claude.score, Number((0.48 / 7).toFixed(4)));
  assert.ok(evaluated.claude.safeParallelCapacity > 0);
  assert.equal(evaluated.claude.safeParallelCapacity, 8);

  assert.equal(evaluated.fable.eligible, true);
  assert.equal(evaluated.fable.weeklyLeftPct, 83);
  assert.equal(evaluated.fable.effectiveLeftPct, 83);
  assert.equal(evaluated.fable.pollerRateLimited, true);
  assert.equal(evaluated.fable.retryAtMs, retryAtMs);
  assert.equal(evaluated.fable.cachedQuotaAgeMs, 30 * 60_000);
  assert.equal(evaluated.fable.reason, 'eligible (cached quota -5% buffer; usage poller rate-limited)');
  assert.equal(evaluated.fable.runwayPctPerDay, Number((83 / 7).toFixed(4)));
  assert.equal(evaluated.fable.score, Number((0.83 / 7).toFixed(4)));
  assert.equal(evaluated.fable.safeParallelCapacity, 15);
  assert.equal('accountIdentityHash' in evaluated.claude, false);
  assert.equal('accountIdentityHash' in evaluated.fable, false);
});

test('other flat-rate pools degrade with -5% buffer when all four gates pass', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const snapshot = {
    codex: {
      status: 'error',
      updatedAt: now - hourMs,
      usageMetadata: { failureKind: 'rate-limited' },
      extraUsage: { enabled: false },
      session: { usedPercent: 20, resetsAt: now + 2 * hourMs },
      weekly: { usedPercent: 40, resetsAt: now + 5 * dayMs }
    },
    antigravity: {
      status: 'error',
      updatedAt: now - hourMs,
      usageMetadata: { failureKind: 'rate-limited' },
      buckets: [
        { id: 'gemini-5h', usedPercent: 10, resetsAt: now + hourMs },
        { id: 'gemini-weekly', usedPercent: 30, resetsAt: now + 6 * dayMs },
        { id: '3p-5h', usedPercent: 25, resetsAt: now + hourMs },
        { id: '3p-weekly', usedPercent: 35, resetsAt: now + 6 * dayMs }
      ]
    },
    cursor: {
      status: 'error',
      updatedAt: now - hourMs,
      usageMetadata: { failureKind: 'rate-limited' },
      monthly: { usedPercent: 50, resetsAt: now + 10 * dayMs }
    }
  };
  const evaluated = evaluateQuotas(snapshot, now);
  assert.equal(evaluated.codex.eligible, true);
  assert.equal(evaluated.codex.shortLeftPct, 75);
  assert.equal(evaluated.codex.weeklyLeftPct, 55);
  assert.equal(evaluated.codex.pollerRateLimited, true);
  assert.equal(evaluated.gemini.eligible, true);
  assert.equal(evaluated.gemini.shortLeftPct, 85);
  assert.equal(evaluated.gemini.weeklyLeftPct, 65);
  assert.equal(evaluated['3p'].eligible, true);
  assert.equal(evaluated['3p'].shortLeftPct, 70);
  assert.equal(evaluated['3p'].weeklyLeftPct, 60);
  assert.equal(evaluated.cursor.eligible, true);
  assert.equal(evaluated.cursor.monthlyLeftPct, 45);
});

test('A/B experiments select Claude and skip the retired Fable arm during transient usage-poller 429', async (t) => {
  const { deps } = fixture(t);
  const now = deps.now();
  deps.config = multiAbConfig();
  deps.readQuotas = () => ({
    claude: rateLimitedClaude(now),
    codex: {
      status: 'ok',
      weekly: { usedPercent: 30, resetsAt: now + 7 * dayMs },
      extraUsage: { enabled: false }
    },
    antigravity: {
      status: 'ok',
      buckets: [
        { id: 'gemini-5h', usedPercent: 10, resetsAt: now + 2 * hourMs },
        { id: 'gemini-weekly', usedPercent: 25, resetsAt: now + 7 * dayMs }
      ]
    }
  });

  const opus = (
    await governWorkers({ selectOnly: true, abLane: 'high-craft', task: { summary: 'Craft pass', fileCount: 5 } }, deps)
  ).decision;
  assert.equal(opus.launchAllowed, true);
  assert.equal(opus.abExperiment.id, 'opus56-vs-astra-v1');
  assert.equal(opus.abExperiment.fallbackReason, null);
  assert.equal(opus.selected.id, OPUS_5_6);

  const sonnet = (
    await governWorkers({ selectOnly: true, task: { summary: 'Small routine fix', fileCount: 1 } }, deps)
  ).decision;
  assert.equal(sonnet.launchAllowed, true);
  assert.equal(sonnet.abExperiment.id, 'sonnet56-vs-helium-v1');
  assert.equal(sonnet.abExperiment.fallbackReason, null);
  assert.equal(sonnet.selected.id, SONNET_5_6);

  const fable = (
    await governWorkers({ selectOnly: true, task: { summary: 'Complex 3D shader', needs3d: true } }, deps)
  ).decision;
  assert.equal(fable.launchAllowed, true);
  assert.equal(fable.abExperiment.id, 'fable-vs-astra-v1');
  assert.equal(fable.abExperiment.fallbackReason, 'arm_paused_or_redirected');
  assert.equal(fable.selected.id, ASTRA);
});

test('auth, stale-token, missing-credentials, and unknown failureKinds remain strictly fail-closed', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  for (const usageMetadata of [
    { failureKind: 'stale-token' },
    { failureKind: 'missing-credentials' },
    { failureKind: 'auth-error' },
    { failureKind: 'signed-out' },
    { failureKind: 'network-error' },
    {},
    undefined
  ]) {
    const evaluated = evaluateQuotas({ claude: rateLimitedClaude(now, { usageMetadata }) }, now);
    for (const pool of ['claude', 'fable']) {
      assert.equal(evaluated[pool].eligible, false, `${pool} ${JSON.stringify(usageMetadata)}`);
      assert.equal(evaluated[pool].reason, 'quota provider unavailable');
      assert.equal(evaluated[pool].safeParallelCapacity, 0);
      assert.equal(evaluated[pool].pollerRateLimited, undefined);
    }
  }
});

test('paid-overage Codex and metered providers remain strictly fail-closed on rate-limited 429', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const paidCodex = evaluateQuotas(
    {
      codex: {
        status: 'error',
        updatedAt: now - 5 * 60_000,
        usageMetadata: { failureKind: 'rate-limited', retryAtMs: now + 30 * 60_000 },
        extraUsage: { enabled: true },
        weekly: { usedPercent: 20, resetsAt: now + 7 * dayMs }
      }
    },
    now
  );
  assert.equal(paidCodex.codex.eligible, false);
  assert.equal(paidCodex.codex.paidUsage, true);
  assert.equal(paidCodex.codex.safeParallelCapacity, 0);
  assert.match(paidCodex.codex.reason, /^quota provider unavailable;/);
  assert.equal(paidCodex.codex.pollerRateLimited, undefined);

  const meteredClaude = evaluateQuotas({ claude: rateLimitedClaude(now, { metered: true }) }, now);
  assert.equal(meteredClaude.claude.eligible, false);
  assert.equal(meteredClaude.claude.reason, 'metered provider');
  assert.equal(meteredClaude.claude.safeParallelCapacity, 0);
});

test('low headroom, expired reset windows, stale cache >24h, and invalid buckets stay fail-closed', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');

  // Exact boundary: 80% used -> 20% left -> 15% buffered >= 15% (eligible).
  const boundaryOk = evaluateQuotas(
    { claude: rateLimitedClaude(now, { weekly: { usedPercent: 80, resetsAt: now + dayMs } }) },
    now
  );
  assert.equal(boundaryOk.claude.eligible, true);
  assert.equal(boundaryOk.claude.weeklyLeftPct, 15);

  const failingCases = [
    ['82% used (13% buffered < 15%)', { weekly: { usedPercent: 82, resetsAt: now + dayMs } }],
    ['resetsAt equal to now', { weekly: { usedPercent: 47, resetsAt: now } }],
    ['resetsAt in past', { weekly: { usedPercent: 47, resetsAt: now - 1000 } }],
    ['updatedAt > 24h ago', { updatedAt: now - MAX_RATE_LIMITED_CACHE_AGE_MS - 1 }],
    ['missing usedPercent', { weekly: { usedPercent: null, resetsAt: now + dayMs } }],
    ['NaN usedPercent', { weekly: { usedPercent: Number.NaN, resetsAt: now + dayMs } }],
    ['out-of-range usedPercent', { weekly: { usedPercent: 101, resetsAt: now + dayMs } }],
    ['invalid updatedAt string', { updatedAt: 'not-a-timestamp' }],
    ['negative resetsAt', { weekly: { usedPercent: 47, resetsAt: -5 } }]
  ];
  for (const [label, patch] of failingCases) {
    const evaluated = evaluateQuotas({ claude: rateLimitedClaude(now, patch) }, now);
    assert.equal(evaluated.claude.eligible, false, label);
    assert.equal(evaluated.claude.reason, 'quota provider unavailable', label);
    assert.equal(evaluated.claude.safeParallelCapacity, 0, label);
  }

  // 3p requires both short and weekly buckets.
  const partial3p = evaluateQuotas(
    {
      antigravity: {
        status: 'error',
        updatedAt: now - hourMs,
        usageMetadata: { failureKind: 'rate-limited' },
        buckets: [{ id: '3p-weekly', usedPercent: 20, resetsAt: now + dayMs }]
      }
    },
    now
  );
  assert.equal(partial3p['3p'].eligible, false);
  assert.equal(partial3p['3p'].reason, 'quota provider unavailable');
});

test('cross-host same-account sync adopts fresh peer quotas only when hashed identity matches', async (t) => {
  const { deps } = fixture(t);
  const now = deps.now();
  const orgA = '00000000-0000-4000-8000-000000000001';
  const orgB = '00000000-0000-4000-8000-000000000002';
  const hashA = hashAccountIdentity(orgA);
  const hashB = hashAccountIdentity(orgB);

  const localRate = (hash, extra = {}) => ({
    ...rateLimitedClaude(now, extra),
    accountIdentityHash: hash
  });
  const peerRate = (hash, extra = {}) => ({
    status: 'ok',
    updatedAt: now - 60_000,
    session: null,
    weekly: { usedPercent: 47, resetsAt: now + 7 * dayMs },
    fableWeekly: { usedPercent: 12, resetsAt: now + 7 * dayMs },
    accountIdentityHash: hash,
    ...extra
  });

  // Matching hash adopts fresh 53% / 88% left from peer and strips accountIdentityHash from status output.
  deps.readQuotas = (host) => (host === 'local' ? { claude: localRate(hashA) } : { claude: peerRate(hashA) });
  const synced = await status(deps);
  assert.equal(synced.hosts.local.quotas.claude.eligible, true);
  assert.equal(synced.hosts.local.quotas.claude.weeklyLeftPct, 53);
  assert.equal(synced.hosts.local.quotas.claude.effectiveLeftPct, 53);
  assert.equal(synced.hosts.local.quotas.claude.pollerRateLimited, true);
  assert.equal(synced.hosts.local.quotas.claude.syncedFromHost, true);
  assert.equal(
    synced.hosts.local.quotas.claude.reason,
    'eligible (synced from paired host; local usage poller rate-limited)'
  );
  assert.equal(synced.hosts.local.quotas.fable.weeklyLeftPct, 88);
  assert.equal(synced.hosts.local.quotas.fable.syncedFromHost, true);
  const serialized = JSON.stringify(synced);
  assert.equal(serialized.includes('accountIdentityHash'), false);
  assert.equal(serialized.includes(orgA), false);
  assert.equal(serialized.includes(hashA), false);

  // Stale local cache (>24h) is also rescued when paired host has fresh status: 'ok' for same hash.
  deps.readQuotas = (host) =>
    host === 'local'
      ? { claude: localRate(hashA, { updatedAt: now - MAX_RATE_LIMITED_CACHE_AGE_MS - hourMs }) }
      : { claude: peerRate(hashA) };
  const rescued = await status(deps);
  assert.equal(rescued.hosts.local.quotas.claude.eligible, true);
  assert.equal(rescued.hosts.local.quotas.claude.weeklyLeftPct, 53);
  assert.equal(rescued.hosts.local.quotas.claude.syncedFromHost, true);

  // Mismatched hash refuses cross-sync and falls back cleanly to local -5% buffered cache.
  deps.readQuotas = (host) => (host === 'local' ? { claude: localRate(hashA) } : { claude: peerRate(hashB) });
  const mismatched = await status(deps);
  assert.equal(mismatched.hosts.local.quotas.claude.eligible, true);
  assert.equal(mismatched.hosts.local.quotas.claude.weeklyLeftPct, 48);
  assert.equal(mismatched.hosts.local.quotas.claude.syncedFromHost, undefined);
  assert.equal(mismatched.hosts.local.quotas.claude.reason, 'eligible (cached quota -5% buffer; usage poller rate-limited)');

  // Missing/null hash refuses cross-sync.
  deps.readQuotas = (host) =>
    host === 'local' ? { claude: localRate(null) } : { claude: peerRate(hashA) };
  const missingHash = await status(deps);
  assert.equal(missingHash.hosts.local.quotas.claude.weeklyLeftPct, 48);
  assert.equal(missingHash.hosts.local.quotas.claude.syncedFromHost, undefined);

  // Paid Codex refuses cross-sync even with identical hash.
  const paidRates = {
    local: {
      codex: {
        status: 'error',
        updatedAt: now - 5 * 60_000,
        usageMetadata: { failureKind: 'rate-limited' },
        extraUsage: { enabled: true },
        weekly: { usedPercent: 20, resetsAt: now + 7 * dayMs },
        accountIdentityHash: hashA
      }
    },
    [peer]: {
      codex: {
        status: 'ok',
        updatedAt: now - 60_000,
        extraUsage: { enabled: true },
        weekly: { usedPercent: 20, resetsAt: now + 7 * dayMs },
        accountIdentityHash: hashA
      }
    }
  };
  const hosts = {
    local: { available: true, quotas: evaluateQuotas(paidRates.local, now) },
    [peer]: { available: true, quotas: evaluateQuotas(paidRates[peer], now) }
  };
  syncCrossHostQuotas(hosts, paidRates);
  assert.equal(hosts.local.quotas.codex.eligible, false);
  assert.equal(hosts.local.quotas.codex.syncedFromHost, undefined);

  // Unreachable peer refuses cross-sync.
  const offlineRates = {
    local: { claude: localRate(hashA) },
    [peer]: { claude: peerRate(hashA) }
  };
  const offlineHosts = {
    local: { available: true, quotas: evaluateQuotas(offlineRates.local, now) },
    [peer]: { available: false, quotas: evaluateQuotas(offlineRates[peer], now) }
  };
  syncCrossHostQuotas(offlineHosts, offlineRates);
  assert.equal(offlineHosts.local.quotas.claude.weeklyLeftPct, 48);
  assert.equal(offlineHosts.local.quotas.claude.syncedFromHost, undefined);
});

test('local and remote quota readers hash account identity and sanitize usageMetadata without leaking secrets', async (t) => {
  const { cwd } = fixture(t);
  const now = Date.parse('2026-12-22T10:00:00Z');
  const orgUuid = '00000000-0000-4000-8000-000000000010';
  const codexAccountId = 'acct-fixture-codex-01';
  const email = 'owner@example.test';
  const account = {
    ok: true,
    result: {
      claude: {
        accounts: [],
        activeAccountId: null,
        systemDefaultOrganizationUuid: orgUuid,
        systemDefaultEmail: email
      },
      codex: {
        accounts: [],
        activeAccountId: null,
        systemDefault: { providerAccountId: codexAccountId, email }
      },
      rateLimits: {
        claude: {
          status: 'error',
          error: `Rate limited for ${email}`,
          updatedAt: now - 30 * 60_000,
          weekly: { usedPercent: 47, resetsAt: now + 7 * dayMs },
          fableWeekly: { usedPercent: 12, resetsAt: now + 7 * dayMs },
          usageMetadata: {
            failureKind: 'rate-limited',
            retryAtMs: now + 38 * 60_000,
            credentialSource: 'secret-source',
            readingAccount: { accountId: null }
          }
        },
        codex: {
          status: 'ok',
          updatedAt: now - 60_000,
          weekly: { usedPercent: 25, resetsAt: now + 7 * dayMs },
          usageMetadata: { failureKind: 'arbitrary-private-string' }
        }
      }
    }
  };

  // Local reader attaches hashed identity without raw UUID/providerAccountId.
  const localReaders = createOrcaReaders({
    exec: () => JSON.stringify(account)
  });
  const localRates = localReaders.readQuotas('local');
  assert.equal(localRates.claude.accountIdentityHash, hashAccountIdentity(orgUuid));
  assert.equal(localRates.codex.accountIdentityHash, hashAccountIdentity(codexAccountId));
  assert.equal(JSON.stringify(localRates).includes(orgUuid), false);
  assert.equal(JSON.stringify(localRates).includes(codexAccountId), false);

  // Remote probe computes the same hash on the paired host and strips sensitive fields.
  const orca = join(cwd, 'orca');
  const script = (file, body) => {
    writeFileSync(file, `#!${process.execPath}\n${body}`);
    chmodSync(file, 0o700);
  };
  script(orca, `console.log(${JSON.stringify(JSON.stringify(account))})`);
  let output;
  const remoteReaders = createOrcaReaders({
    probePollMs: 1,
    exec: (_, args) => {
      if (args[0] === 'project')
        return success({ setups: [{ id: 'demo', path: '/path/to/repo', hostId: 'local', setupState: 'ready' }] });
      if (args[1] === 'create') {
        const command = args[args.indexOf('--command') + 1];
        const path = [cwd, dirname(process.execPath), process.env.PATH].join(delimiter);
        const env = { PATH: path, HOME: cwd, ORCA_CLI_COMMAND: orca };
        output = childProcess.execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env });
        return success({ handle: 'probe' });
      }
      if (args[1] === 'read') return success({ terminal: { tail: output.trim().split('\n') } });
      return success({ closed: true });
    }
  });
  const remoteRates = await remoteReaders.readQuotas(peer);
  assert.equal(remoteRates.claude.accountIdentityHash, localRates.claude.accountIdentityHash);
  assert.equal(remoteRates.codex.accountIdentityHash, localRates.codex.accountIdentityHash);
  assert.equal(remoteRates.claude.updatedAt, now - 30 * 60_000);
  assert.deepEqual(remoteRates.claude.usageMetadata, {
    failureKind: 'rate-limited',
    retryAtMs: now + 38 * 60_000
  });
  assert.equal(remoteRates.codex.usageMetadata, undefined);
  const remoteText = JSON.stringify(remoteRates);
  assert.equal(remoteText.includes(orgUuid), false);
  assert.equal(remoteText.includes(codexAccountId), false);
  assert.equal(remoteText.includes(email), false);
  assert.equal(remoteText.includes('secret-source'), false);
  assert.equal(remoteText.includes('arbitrary-private-string'), false);
});

const IDLE_NOTICE = 'Claude usage updates the next time Claude runs.';

function idleClaude(now, overrides = {}) {
  return rateLimitedClaude(now, {
    error: IDLE_NOTICE,
    planType: 'max_20x',
    usageMetadata: { failureKind: 'stale-token', credentialSource: 'legacy-keychain', authProvenance: 'system' },
    ...overrides
  });
}

function networkCursor(now, overrides = {}) {
  return {
    status: 'error',
    error: 'Cursor usage request failed',
    planType: 'pro',
    updatedAt: now - 11 * 60_000,
    usageMetadata: { failureKind: 'network' },
    monthly: { usedPercent: 11.32, resetsAt: now + 10 * dayMs },
    ...overrides
  };
}

test('idle stale-token Claude and network-errored Cursor degrade with the -5% buffer', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const evaluated = evaluateQuotas({ claude: idleClaude(now), cursor: networkCursor(now) }, now);
  for (const [pool, left, failureKind, state] of [
    ['claude', 48, 'stale-token', 'pending next Claude run'],
    ['fable', 83, 'stale-token', 'pending next Claude run'],
    ['cursor', 100 - 11.32 - 5, 'network', 'network error']
  ]) {
    const quota = evaluated[pool];
    assert.equal(quota.eligible, true, pool);
    assert.equal(quota.effectiveLeftPct, left, pool);
    assert.equal(quota.pollerDegraded, true, pool);
    assert.equal(quota.pollerRateLimited, false, pool);
    assert.equal(quota.pollerFailureKind, failureKind, pool);
    assert.ok(quota.safeParallelCapacity > 0, pool);
    assert.equal(quota.reason, `eligible (cached quota -5% buffer; usage poller ${state})`, pool);
  }
  assert.equal(evaluated.claude.cachedQuotaAgeMs, 30 * 60_000);
});

test('broken or unverifiable poller states stay fail-closed', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const refused = [
    ['stale-token without the idle notice', { error: 'Sign in again to use this account.' }],
    ['stale-token without error text', { error: undefined }],
    ['stale-token without planType', { planType: undefined }],
    ['stale-token without cached windows', { weekly: null, fableWeekly: null }],
    ['missing-credentials', { usageMetadata: { failureKind: 'missing-credentials' } }],
    ['signed-out', { usageMetadata: { failureKind: 'signed-out' } }],
    ['auth-error', { usageMetadata: { failureKind: 'auth-error' } }],
    ['unauthorized', { usageMetadata: { failureKind: 'unauthorized' } }],
    ['low headroom', { weekly: { usedPercent: 82, resetsAt: now + dayMs }, fableWeekly: { usedPercent: 82, resetsAt: now + dayMs } }],
    ['expired windows', { weekly: { usedPercent: 47, resetsAt: now }, fableWeekly: { usedPercent: 12, resetsAt: now } }],
    ['cache older than 24h', { updatedAt: now - MAX_RATE_LIMITED_CACHE_AGE_MS - 1 }],
    ['cache of unknown age', { updatedAt: undefined }]
  ];
  for (const [label, patch] of refused) {
    const evaluated = evaluateQuotas({ claude: idleClaude(now, patch) }, now);
    for (const pool of ['claude', 'fable']) {
      assert.equal(evaluated[pool].eligible, false, `${pool}: ${label}`);
      assert.equal(evaluated[pool].pollerDegraded, undefined, `${pool}: ${label}`);
      assert.equal(evaluated[pool].safeParallelCapacity, 0, `${pool}: ${label}`);
    }
  }
  for (const failureKind of ['rate-limited', 'network', 'stale-token']) {
    const codex = {
      status: 'error',
      error: IDLE_NOTICE,
      planType: 'pro',
      updatedAt: now - 60_000,
      usageMetadata: { failureKind },
      extraUsage: { enabled: true },
      weekly: { usedPercent: 20, resetsAt: now + 7 * dayMs }
    };
    assert.equal(classifyTransientPollerDegradation('codex', codex), null, failureKind);
    assert.equal(evaluateQuotas({ codex }, now).codex.eligible, false, failureKind);
  }
  const cursor = networkCursor(now, { monthly: { usedPercent: 11.32, resetsAt: now - 1 } });
  assert.equal(evaluateQuotas({ cursor }, now).cursor.eligible, false);
});

test('status and select adopt a fresh same-account peer reading for degraded pools only on hash match', async (t) => {
  const { deps } = fixture(t);
  const now = deps.now();
  deps.config = { ...multiAbConfig(), hosts: { local: { maxConcurrent: 4 }, [peer]: { maxConcurrent: 4 } } };
  const hash = hashAccountIdentity('00000000-0000-4000-8000-000000000001');
  const other = hashAccountIdentity('00000000-0000-4000-8000-000000000002');
  const healthy = (accountIdentityHash, extra = {}) => ({
    status: 'ok',
    updatedAt: now - 60_000,
    weekly: { usedPercent: 47, resetsAt: now + 7 * dayMs },
    fableWeekly: { usedPercent: 12, resetsAt: now + 7 * dayMs },
    accountIdentityHash,
    ...extra
  });
  const expired = { updatedAt: now - MAX_RATE_LIMITED_CACHE_AGE_MS - hourMs };
  const read = (local, remote) => {
    deps.readQuotas = (host) => ({ claude: host === 'local' ? local : remote });
  };
  const select = async () =>
    (
      await governWorkers(
        { selectOnly: true, abLane: 'architecture', task: { summary: 'Plan the module split', fileCount: 5 } },
        deps
      )
    ).decision;

  for (const [failureKind, state] of [
    ['stale-token', 'pending next Claude run'],
    ['network', 'network error']
  ]) {
    const usageMetadata = { failureKind };
    read(idleClaude(now, { ...expired, usageMetadata, accountIdentityHash: hash }), healthy(hash));
    const synced = await status(deps);
    for (const [pool, left] of [['claude', 53], ['fable', 88]]) {
      const quota = synced.hosts.local.quotas[pool];
      assert.equal(quota.effectiveLeftPct, left);
      assert.equal(quota.syncedFromHost, true);
      assert.equal(quota.pollerDegraded, true);
      assert.equal(quota.reason, `eligible (synced from paired host; local usage poller ${state})`);
    }
    assert.equal(JSON.stringify(synced).includes(hash), false);
    const picked = await select();
    assert.equal(picked.selected.id, OPUS_5_6);
    assert.equal(picked.candidates.find(({ id }) => id === OPUS_5_6).weeklyLeftPct, 53);
  }

  for (const [label, localHash, remote] of [
    ['mismatched hash', hash, healthy(other)],
    ['null local hash', null, healthy(hash)],
    ['null peer hash', hash, healthy(null)],
    ['stale peer reading', hash, healthy(hash, expired)]
  ]) {
    read(idleClaude(now, { ...expired, accountIdentityHash: localHash }), remote);
    const refused = await status(deps);
    assert.equal(refused.hosts.local.quotas.claude.eligible, false, label);
    assert.equal(refused.hosts.local.quotas.claude.syncedFromHost, undefined, label);
    assert.notEqual((await select()).selected?.id, OPUS_5_6, label);
  }
});

test('remote probe keeps the idle notice and network failure kind without other error text', async (t) => {
  const { cwd } = fixture(t);
  const now = Date.parse('2026-12-22T10:00:00Z');
  const account = {
    ok: true,
    result: {
      claude: { accounts: [], systemDefaultOrganizationUuid: '00000000-0000-4000-8000-000000000010' },
      rateLimits: {
        claude: idleClaude(now),
        cursor: networkCursor(now, { error: 'Cursor usage request failed for owner@example.test' })
      }
    }
  };
  const orca = join(cwd, 'orca');
  writeFileSync(orca, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(account))})`);
  chmodSync(orca, 0o700);
  let output;
  const readers = createOrcaReaders({
    probePollMs: 1,
    exec: (_, args) => {
      if (args[0] === 'project')
        return success({ setups: [{ id: 'demo', path: '/path/to/repo', hostId: 'local', setupState: 'ready' }] });
      if (args[1] === 'create') {
        const env = { PATH: [cwd, dirname(process.execPath), process.env.PATH].join(delimiter), HOME: cwd, ORCA_CLI_COMMAND: orca };
        output = childProcess.execFileSync('/bin/sh', ['-c', args[args.indexOf('--command') + 1]], { encoding: 'utf8', env });
        return success({ handle: 'probe' });
      }
      if (args[1] === 'read') return success({ terminal: { tail: output.trim().split('\n') } });
      return success({ closed: true });
    }
  });
  const rates = await readers.readQuotas(peer);
  assert.equal(classifyTransientPollerDegradation('claude', rates.claude), 'idle_token_refresh');
  assert.equal(classifyTransientPollerDegradation('cursor', rates.cursor), 'network');
  assert.equal(JSON.stringify(rates).includes('example.test'), false);
});
