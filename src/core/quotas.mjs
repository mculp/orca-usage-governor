import { createHash } from 'node:crypto';
import { applyPoolCooldowns } from './cooldowns.mjs';

export const RATE_LIMITED_CACHE_BUFFER_PCT = 5;
export const RATE_LIMITED_MIN_BUFFERED_LEFT_PCT = 15;
export const MAX_RATE_LIMITED_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

const IDENTITY_HASH = /^[a-f0-9]{64}$/i;
const POOL_PROVIDER = {
  codex: 'codex',
  gemini: 'antigravity',
  '3p': 'antigravity',
  claude: 'claude',
  fable: 'claude',
  cursor: 'cursor'
};
// Orca's passive Keychain poller reports this on a signed-in account whose token refreshes on the next launch.
const IDLE_REFRESH_NOTICE = /next time claude runs/i;
const POLLER_STATES = {
  rate_limited: 'rate-limited',
  network: 'network error',
  idle_token_refresh: 'pending next Claude run'
};

export function hashAccountIdentity(rawId) {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  return createHash('sha256').update(trimmed).digest('hex');
}

export function extractProviderAccountId(provider, result, rate) {
  const nonEmpty = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const direct = (entry) =>
    nonEmpty(entry?.organizationUuid) ?? nonEmpty(entry?.providerAccountId) ?? nonEmpty(entry?.subject);
  const section = result?.[provider];
  const readingAccountId = nonEmpty(rate?.usageMetadata?.readingAccount?.accountId);
  const activeAccountId =
    readingAccountId ??
    nonEmpty(section?.activeAccountIdsByRuntime?.host) ??
    nonEmpty(section?.activeAccountId) ??
    (provider === 'antigravity' ? nonEmpty(section?.selectedAccountId) : null);
  if (activeAccountId) {
    const accounts = Array.isArray(section?.accounts) ? section.accounts : [];
    const matched = accounts.find((entry) => entry?.id === activeAccountId);
    if (!matched) return null;
    return provider === 'claude'
      ? nonEmpty(matched.organizationUuid)
      : provider === 'codex'
        ? nonEmpty(matched.providerAccountId)
        : direct(matched);
  }
  if (provider === 'claude') {
    return nonEmpty(section?.systemDefaultOrganizationUuid) ?? direct(rate);
  }
  if (provider === 'codex') {
    return nonEmpty(section?.systemDefault?.providerAccountId) ?? nonEmpty(rate?.providerAccountId);
  }
  if (provider === 'antigravity') {
    return nonEmpty(section?.currentAccount?.subject) ?? direct(rate);
  }
  return nonEmpty(rate?.providerAccountId) ?? nonEmpty(rate?.organizationUuid);
}

const isMeteredProvider = (provider) =>
  provider?.metered === true ||
  /api|pay.as.you.go|metered/i.test(provider?.planType ?? '') ||
  provider?.authType === 'api_key' ||
  provider?.apiSpend != null;

// Poller failures that say nothing about the account itself. Everything else stays fail-closed.
export function classifyTransientPollerDegradation(provider, rawEntry) {
  if (rawEntry?.status !== 'error' || isMeteredProvider(rawEntry)) return null;
  if (provider === 'codex' && rawEntry.extraUsage?.enabled === true) return null;
  const failureKind = rawEntry.usageMetadata?.failureKind;
  if (failureKind === 'rate-limited') return 'rate_limited';
  if (failureKind === 'network') return 'network';
  return provider === 'claude' &&
    failureKind === 'stale-token' &&
    Boolean(rawEntry.planType) &&
    IDLE_REFRESH_NOTICE.test(String(rawEntry.error || ''))
    ? 'idle_token_refresh'
    : null;
}

export function needsPeerQuotaSync(rateLimits) {
  return Object.values(POOL_PROVIDER).some(
    (name) =>
      classifyTransientPollerDegradation(name, rateLimits?.[name]) !== null && validIdentityHash(rateLimits[name])
  );
}

const percentUsed = (bucket) =>
  Number.isFinite(bucket?.usedPercent) && bucket.usedPercent >= 0 && bucket.usedPercent <= 100;

const validResetWindow = (bucket, now) =>
  bucket.resetsAt === undefined ||
  bucket.resetsAt === null ||
  bucket.resetsAt === 0 ||
  (Number.isFinite(bucket.resetsAt) && bucket.resetsAt > now);

const validCacheTimestamp = (value) =>
  value === undefined || value === null || value === 0 || (Number.isFinite(value) && value > 0);

function checkDegradedCache(kind, provider, shortBucket, windowBucket, { requireShort, requireWindow }, now) {
  if ((shortBucket != null && !percentUsed(shortBucket)) || (windowBucket != null && !percentUsed(windowBucket))) {
    return null;
  }
  const hasShort = shortBucket != null;
  const hasWindow = windowBucket != null;
  if ((requireShort && !hasShort) || (requireWindow && !hasWindow) || (!hasShort && !hasWindow)) {
    return null;
  }
  if (!validCacheTimestamp(provider.updatedAt)) return null;
  let oldestAgeMs = null;
  const buckets = [shortBucket, windowBucket].filter(Boolean);
  for (const bucket of buckets) {
    if (!percentUsed(bucket)) return null;
    if (!validResetWindow(bucket, now)) return null;
    if (!validCacheTimestamp(bucket.updatedAt)) return null;
    const updatedAt = bucket.updatedAt || provider.updatedAt || null;
    if (updatedAt) {
      const ageMs = now - updatedAt;
      if (ageMs > MAX_RATE_LIMITED_CACHE_AGE_MS) return null;
      const clampedAge = Math.max(0, ageMs);
      oldestAgeMs = oldestAgeMs === null ? clampedAge : Math.max(oldestAgeMs, clampedAge);
    }
    const rawLeftPct = 100 - bucket.usedPercent;
    const bufferedLeftPct = Math.max(0, rawLeftPct - RATE_LIMITED_CACHE_BUFFER_PCT);
    if (bufferedLeftPct < RATE_LIMITED_MIN_BUFFERED_LEFT_PCT) return null;
  }
  // Newer degradation kinds never trust a reading of unknown age.
  if (kind !== 'rate_limited' && oldestAgeMs === null) return null;
  return {
    shortLeftPct: hasShort ? Math.max(0, 100 - shortBucket.usedPercent - RATE_LIMITED_CACHE_BUFFER_PCT) : null,
    windowLeft: hasWindow ? Math.max(0, 100 - windowBucket.usedPercent - RATE_LIMITED_CACHE_BUFFER_PCT) : null,
    cachedQuotaAgeMs: oldestAgeMs
  };
}

function hoursUntil(bucket, now) {
  return Number.isFinite(bucket?.resetsAt) && bucket.resetsAt > 0
    ? Math.max(0.25, (bucket.resetsAt - now) / 3_600_000)
    : null;
}

function resetLabel(bucket, now) {
  if (!bucket) return 'n/a';
  if (!Number.isFinite(bucket.resetsAt) || bucket.resetsAt <= 0)
    return bucket.usedPercent === 0 ? 'unstarted window' : 'unknown';
  const hours = Math.max(0, (bucket.resetsAt - now) / 3_600_000);
  return hours >= 24 ? `${(hours / 24).toFixed(1)}d` : `${hours.toFixed(1)}h`;
}

function runway(effectiveLeftPct, windowBucket, window, now) {
  const daysUntilReset = Math.max(0.25, (hoursUntil(windowBucket, now) ?? (window === 'monthly' ? 360 : 168)) / 24);
  return Number((effectiveLeftPct / daysUntilReset).toFixed(4));
}

function evaluatePool(
  {
    providerName,
    provider,
    shortBucket,
    windowBucket,
    window = 'weekly',
    requireWindow = false,
    requireShort = false,
    maxWindowUsed = 95,
    laneWindowCost = 5,
    paidUsage = false
  },
  now
) {
  const metered = isMeteredProvider(provider);
  const degradationKind = paidUsage ? null : classifyTransientPollerDegradation(providerName, provider);
  const pollerRateLimited = degradationKind === 'rate_limited';
  const cachedDegradation = degradationKind
    ? checkDegradedCache(degradationKind, provider, shortBucket, windowBucket, { requireShort, requireWindow }, now)
    : null;
  const shortLeftPct = cachedDegradation
    ? cachedDegradation.shortLeftPct
    : percentUsed(shortBucket)
      ? 100 - shortBucket.usedPercent
      : null;
  const windowLeft = cachedDegradation
    ? cachedDegradation.windowLeft
    : percentUsed(windowBucket)
      ? 100 - windowBucket.usedPercent
      : null;
  const capReason =
    shortLeftPct !== null && shortLeftPct <= 10
      ? `5h limit near cap (${shortBucket.usedPercent}% used)`
      : windowLeft !== null && windowLeft <= 100 - maxWindowUsed
        ? `${window} cap reached (${windowBucket.usedPercent}% used)`
        : null;
  let reason = 'eligible';
  if (metered) reason = 'metered provider';
  else if (!provider || (provider.status !== undefined && provider.status !== 'ok' && !cachedDegradation))
    reason = 'quota provider unavailable';
  else if ((shortBucket != null && shortLeftPct === null) || (windowBucket != null && windowLeft === null))
    reason = 'invalid quota data';
  else if (capReason) reason = capReason;
  else if (
    (requireShort && shortLeftPct === null) ||
    (requireWindow && windowLeft === null) ||
    (shortLeftPct === null && windowLeft === null)
  )
    reason = `missing ${requireWindow && windowLeft === null ? window : requireShort ? '5h' : 'live'} quota`;
  const eligible = reason === 'eligible';
  const capped = reason === capReason;
  const pollerDegraded = eligible && cachedDegradation !== null;
  if (pollerDegraded) reason = `eligible (cached quota -5% buffer; usage poller ${POLLER_STATES[degradationKind]})`;
  const rawDaysUntilReset =
    window !== 'monthly' && Number.isFinite(windowBucket?.resetsAt) && windowBucket.resetsAt > now
      ? (windowBucket.resetsAt - now) / 86_400_000
      : null;
  let paceAheadPct = null;
  let paceMultiplier = 1;
  if (
    paidUsage &&
    window !== 'monthly' &&
    windowLeft !== null &&
    rawDaysUntilReset !== null &&
    rawDaysUntilReset > 0 &&
    rawDaysUntilReset <= 7
  ) {
    const usedPct = 100 - windowLeft;
    const elapsedPct = Math.max(0, Math.min(100, ((7 - rawDaysUntilReset) / 7) * 100));
    paceAheadPct = Number((usedPct - elapsedPct).toFixed(2));
    if (paceAheadPct >= 20) {
      paceMultiplier = Math.max(0.25, Number((1 - paceAheadPct / 60).toFixed(4)));
    }
  }
  if (paidUsage) reason += `; paid overage enabled, weekly admission cap ${maxWindowUsed}%`;
  if (eligible && paceMultiplier < 1) reason += `; burn-pace damper x${paceMultiplier.toFixed(2)}`;

  const shortHours = hoursUntil(shortBucket, now);
  let tier = 0;
  let score = -1;
  if (eligible && shortLeftPct >= 15 && (windowLeft === null || windowLeft >= 10)) {
    tier = shortHours === null ? 2 : 3;
    score = shortHours === null ? shortLeftPct / 200 + (windowLeft ?? 100) / 100 : shortLeftPct / 100 / shortHours;
  } else if (eligible && windowLeft !== null) {
    tier = 1;
    score = windowLeft / 100 / Math.max(1, (hoursUntil(windowBucket, now) ?? 168) / 24);
  }
  if (eligible && paceMultiplier < 1 && score > 0) score *= paceMultiplier;
  const shortCap = shortLeftPct === null ? Infinity : Math.floor((shortLeftPct - 10) / 15);
  const windowCap = windowLeft === null ? Infinity : Math.floor((windowLeft - (100 - maxWindowUsed)) / laneWindowCost);
  const effectiveLeftPct = Math.min(shortLeftPct ?? 100, windowLeft ?? 100);
  return {
    eligible,
    capped,
    paidUsage,
    reason,
    tier,
    score: Number(score.toFixed(4)),
    shortLeftPct,
    weeklyLeftPct: window === 'monthly' ? null : windowLeft,
    monthlyLeftPct: window === 'monthly' ? windowLeft : null,
    effectiveLeftPct,
    runwayPctPerDay: eligible ? runway(effectiveLeftPct, windowBucket, window, now) : -1,
    paceAheadPct,
    paceMultiplier,
    shortReset: resetLabel(shortBucket, now),
    weeklyReset: resetLabel(window === 'monthly' ? null : windowBucket, now),
    monthlyReset: resetLabel(window === 'monthly' ? windowBucket : null, now),
    safeParallelCapacity: eligible ? Math.max(1, Math.min(shortCap, windowCap)) : 0,
    ...(pollerDegraded
      ? { pollerDegraded: true, pollerFailureKind: provider.usageMetadata.failureKind }
      : {}),
    ...(pollerRateLimited || pollerDegraded
      ? {
          pollerRateLimited,
          retryAtMs: Number.isFinite(provider.usageMetadata?.retryAtMs) ? provider.usageMetadata.retryAtMs : null,
          ...(cachedDegradation ? { cachedQuotaAgeMs: cachedDegradation.cachedQuotaAgeMs } : {})
        }
      : {})
  };
}

function validIdentityHash(rate) {
  const value = rate?.accountIdentityHash;
  return typeof value === 'string' && IDENTITY_HASH.test(value) ? value.toLowerCase() : null;
}

export function syncCrossHostQuotas(hosts = {}, ratesByHost = {}, now = Date.now()) {
  const hostEntries = Object.entries(hosts).filter(([, host]) => host?.quotas);
  for (const [hostName, host] of hostEntries) {
    const localRates = ratesByHost[hostName] ?? {};
    for (const [poolName, pool] of Object.entries(host.quotas)) {
      const providerName = POOL_PROVIDER[poolName];
      if (!providerName || !pool || pool.paidUsage === true || pool.cooldownUntil) continue;
      const localRate = localRates[providerName];
      if (!localRate || isMeteredProvider(localRate)) continue;
      if (localRate.extraUsage?.enabled === true && poolName === 'codex') continue;
      const kind = classifyTransientPollerDegradation(providerName, localRate);
      if (!kind) continue;
      const localHash = validIdentityHash(localRate);
      if (!localHash) continue;

      let best = null;
      for (const [peerName, peer] of hostEntries) {
        if (peerName === hostName || peer.available === false) continue;
        const peerRate = ratesByHost[peerName]?.[providerName];
        if (!peerRate || peerRate.status !== 'ok' || isMeteredProvider(peerRate)) continue;
        if (peerRate.extraUsage?.enabled === true && poolName === 'codex') continue;
        const peerHash = validIdentityHash(peerRate);
        if (!peerHash || peerHash !== localHash) continue;
        const peerPool = peer.quotas?.[poolName];
        if (!peerPool || peerPool.paidUsage === true) continue;
        if (peerPool.eligible !== true && peerPool.capped !== true) continue;
        const updatedAt = peerRate.updatedAt;
        if (!Number.isFinite(updatedAt) || now - updatedAt > MAX_RATE_LIMITED_CACHE_AGE_MS) continue;
        if (!best || updatedAt > best.updatedAt) {
          best = { peerPool, updatedAt };
        }
      }
      if (!best) continue;
      const { peerPool } = best;
      const syncNote = `synced from paired host; local usage poller ${POLLER_STATES[kind]}`;
      host.quotas[poolName] = {
        eligible: peerPool.eligible,
        capped: peerPool.capped,
        paidUsage: false,
        reason: peerPool.eligible ? `eligible (${syncNote})` : `${peerPool.reason} (${syncNote})`,
        tier: peerPool.tier,
        score: peerPool.score,
        shortLeftPct: peerPool.shortLeftPct,
        weeklyLeftPct: peerPool.weeklyLeftPct,
        monthlyLeftPct: peerPool.monthlyLeftPct,
        effectiveLeftPct: peerPool.effectiveLeftPct,
        runwayPctPerDay: peerPool.runwayPctPerDay,
        paceAheadPct: peerPool.paceAheadPct,
        paceMultiplier: peerPool.paceMultiplier,
        shortReset: peerPool.shortReset,
        weeklyReset: peerPool.weeklyReset,
        monthlyReset: peerPool.monthlyReset,
        safeParallelCapacity: peerPool.safeParallelCapacity,
        pollerDegraded: true,
        pollerFailureKind: localRate.usageMetadata.failureKind,
        pollerRateLimited: kind === 'rate_limited',
        syncedFromHost: true,
        retryAtMs: Number.isFinite(localRate.usageMetadata?.retryAtMs)
          ? localRate.usageMetadata.retryAtMs
          : (pool.retryAtMs ?? null)
      };
    }
  }
  return hosts;
}

export function evaluateQuotas(rateLimits = {}, now = Date.now(), { host = 'local', opencodeAvailable, cooldowns = [] } = {}) {
  const { antigravity, codex, claude, cursor } = rateLimits;
  const bucket = (provider, field, value) =>
    Array.isArray(provider?.buckets) ? provider.buckets.find((entry) => entry?.[field] === value) : undefined;
  const gemini = (id) => bucket(antigravity, 'id', `gemini-${id}`);
  const thirdParty = (id) => bucket(antigravity, 'id', `3p-${id}`);
  const paidUsage = codex?.extraUsage?.enabled === true;
  const specs = {
    codex: {
      provider: codex,
      shortBucket: codex?.session,
      windowBucket: codex?.weekly,
      paidUsage,
      requireWindow: paidUsage,
      maxWindowUsed: paidUsage ? 90 : 95
    },
    gemini: {
      provider: antigravity,
      shortBucket: gemini('5h') ?? antigravity?.session,
      windowBucket: gemini('weekly') ?? antigravity?.weekly
    },
    '3p': {
      provider: antigravity,
      shortBucket: thirdParty('5h'),
      windowBucket: thirdParty('weekly'),
      requireShort: true,
      requireWindow: true
    },
    claude: { provider: claude, shortBucket: claude?.session, windowBucket: claude?.weekly, requireWindow: true },
    fable: {
      provider: claude,
      shortBucket: claude?.session,
      windowBucket: claude?.fableWeekly,
      window: 'fableWeekly',
      requireWindow: true
    },
    cursor: {
      provider: cursor,
      windowBucket: bucket(cursor, 'name', 'Cursor Models') ?? cursor?.monthly,
      window: 'monthly',
      laneWindowCost: 8
    }
  };
  const eligible = host === 'local' ? opencodeAvailable !== false : opencodeAvailable === true;
  return applyPoolCooldowns({
    ...Object.fromEntries(Object.entries(specs).map(([pool, spec]) => [pool, evaluatePool({ ...spec, providerName: POOL_PROVIDER[pool] }, now)])),
    opencode_free: {
      eligible,
      capped: false,
      paidUsage: false,
      tier: eligible ? 2 : 0,
      score: eligible ? 1 : -1,
      effectiveLeftPct: 100,
      shortLeftPct: null,
      weeklyLeftPct: null,
      monthlyLeftPct: null,
      shortReset: 'n/a',
      weeklyReset: 'n/a',
      monthlyReset: 'n/a',
      runwayPctPerDay: eligible ? runway(100, null, 'weekly', now) : -1,
      paceAheadPct: null,
      paceMultiplier: 1,
      safeParallelCapacity: eligible ? 4 : 0,
      reason: eligible ? 'eligible (free zero-retention pool)' : 'opencode unavailable on host'
    }
  }, cooldowns, now);
}
