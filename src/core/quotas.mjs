const percentUsed = (bucket) =>
  Number.isFinite(bucket?.usedPercent) && bucket.usedPercent >= 0 && bucket.usedPercent <= 100;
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
  const shortLeftPct = percentUsed(shortBucket) ? 100 - shortBucket.usedPercent : null;
  const windowLeft = percentUsed(windowBucket) ? 100 - windowBucket.usedPercent : null;
  const capReason =
    shortLeftPct !== null && shortLeftPct <= 10
      ? `5h limit near cap (${shortBucket.usedPercent}% used)`
      : windowLeft !== null && windowLeft <= 100 - maxWindowUsed
        ? `${window} cap reached (${windowBucket.usedPercent}% used)`
        : null;
  let reason = 'eligible';
  if (
    provider?.metered === true ||
    /api|pay.as.you.go|metered/i.test(provider?.planType ?? '') ||
    provider?.authType === 'api_key' ||
    provider?.apiSpend != null
  )
    reason = 'metered provider';
  else if (!provider || (provider.status !== undefined && provider.status !== 'ok'))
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
    safeParallelCapacity: eligible ? Math.max(1, Math.min(shortCap, windowCap)) : 0
  };
}

export function evaluateQuotas(rateLimits = {}, now = Date.now(), { host = 'local', opencodeAvailable } = {}) {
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
  return {
    ...Object.fromEntries(Object.entries(specs).map(([pool, spec]) => [pool, evaluatePool(spec, now)])),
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
  };
}
