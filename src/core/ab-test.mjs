import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ASTRA, FABLE, MODEL_POLICY, canonicalModel, resolveOverride } from './catalog.mjs';
import { LEGACY_AB_EXPERIMENT, abTestDefaults, normalizeConfig, readConfig, record, runtimePaths } from './config.mjs';
import { hasCredential, hostRef, sanitizeShortText } from './privacy.mjs';

export const AB_EXPERIMENTS_FILE = 'ab-experiments.jsonl';
export const AB_VERDICTS = Object.freeze(['pass', 'rework', 'fail']);
const AB_MODES = new Set(['auto', 'explicit', 'lane_primary', 'default_primary']);

const MAX_READ_BYTES = 8 * 1024 * 1024;
const SLUG_RE = /^[a-z\d][a-z\d_-]*$/i;
const ID_RE = /^[a-z\d][a-z\d._:-]{0,79}$/i;
const HASH_RE = /^[a-f0-9]{64}$/i;
const EMAIL_RE = /\b[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}\b/gi;
const ROUND1 = (value) => Math.round(value * 10) / 10;
const ROUND2 = (value) => Math.round(value * 100) / 100;

export const abExperimentsFile = (options = {}, env = process.env) =>
  resolve(runtimePaths(options, env).abFile);

const hasValidExperimentArms = (exp) =>
  Array.isArray(exp?.arms) && exp.arms.map((spec) => resolveOverride(spec)).filter(Boolean).length >= 2;

export function allConfiguredExperiments(policy) {
  const seen = new Set();
  const result = [];
  for (const exp of [...(Array.isArray(policy?.abExperiments) ? policy.abExperiments : []), ...(policy?.abTest ? [policy.abTest] : [])]) {
    if (!exp || !exp.id || seen.has(exp.id)) continue;
    seen.add(exp.id);
    result.push(exp);
  }
  return result;
}

export function enabledAbExperiments(policy) {
  return allConfiguredExperiments(policy).filter((exp) => exp.enabled === true);
}

export function findAbExperimentConfig(policy, experimentId) {
  if (experimentId) {
    const match = allConfiguredExperiments(policy).find((exp) => exp.id === experimentId);
    if (match) return match;
    if (experimentId === LEGACY_AB_EXPERIMENT.id) {
      return { ...abTestDefaults, ...LEGACY_AB_EXPERIMENT, arms: [...LEGACY_AB_EXPERIMENT.arms] };
    }
  }
  return policy?.abTest ?? abTestDefaults;
}

export function resolveAbExperiment(
  policy,
  {
    tier = null,
    origin = null,
    isQaLaunch = false,
    abExplicit = false,
    abLane = null,
    abExperimentId = null,
    override = null,
    noAbTest = false,
    env = process.env
  } = {}
) {
  if (override || isQaLaunch || noAbTest) return null;
  const enabled = enabledAbExperiments(policy);
  const all = allConfiguredExperiments(policy);
  const safeId = sanitizeAbSlug(abExperimentId, 80, env);
  const safeLane = sanitizeAbSlug(abLane, 48, env);
  const normOrigin = typeof origin === 'string' ? origin.trim().toLowerCase() : '';
  const isExcludedOrigin = (exp) => {
    const excluded = Array.isArray(exp?.excludeOrigins)
      ? exp.excludeOrigins.map((v) => String(v).trim().toLowerCase())
      : [];
    return Boolean(normOrigin && excluded.includes(normOrigin));
  };

  // 1. Explicit --experiment <id>
  if (safeId) {
    const exact = enabled.find((exp) => exp.id === safeId) ?? all.find((exp) => exp.id === safeId) ?? null;
    return exact && hasValidExperimentArms(exact) ? exact : null;
  }
  if (abExperimentId !== undefined && abExperimentId !== null && String(abExperimentId).trim() !== '') {
    return null;
  }

  // 2. --ab-lane <lane> matches the first enabled experiment whose abLanes OR lanePrimaryArms includes <lane>.
  if (safeLane) {
    const byLane = enabled.find(
      (exp) =>
        hasValidExperimentArms(exp) &&
        ((Array.isArray(exp.abLanes) && exp.abLanes.includes(safeLane)) ||
          (record(exp.lanePrimaryArms) && Object.hasOwn(exp.lanePrimaryArms, safeLane)))
    );
    if (byLane) return byLane;
  }

  // 3. Explicit --ab-test without a matching lane: match first enabled experiment whose tiers includes tier,
  //    or first enabled experiment, or fall back to policy.abTest (legacy explicit opt-in with enabled=false).
  if (abExplicit) {
    const byTier = tier
      ? enabled.find((exp) => hasValidExperimentArms(exp) && Array.isArray(exp.tiers) && exp.tiers.includes(tier))
      : null;
    return byTier ?? enabled.find(hasValidExperimentArms) ?? (hasValidExperimentArms(policy?.abTest) ? policy.abTest : null);
  }

  // 4. Never auto-apply on fast_inference or script.
  if (tier === 'fast_inference' || tier === 'script') return null;

  // 5. Unlabeled fable_complex (--needs-3d non-QA): match first enabled experiment whose tiers includes 'fable_complex'.
  if (tier === 'fable_complex') {
    return (
      enabled.find(
        (exp) => hasValidExperimentArms(exp) && Array.isArray(exp.tiers) && exp.tiers.includes('fable_complex')
      ) ?? null
    );
  }

  // 6. Auto-apply for gpt_routine (non-QA, not excluded by excludeOrigins).
  if (tier === 'gpt_routine') {
    return (
      enabled.find(
        (exp) =>
          hasValidExperimentArms(exp) &&
          Array.isArray(exp.autoApplyTiers) &&
          exp.autoApplyTiers.includes('gpt_routine') &&
          !isExcludedOrigin(exp)
      ) ?? null
    );
  }

  return null;
}

export function canonicalArmSpec(choice) {
  if (!choice) return null;
  if (typeof choice === 'string') {
    const resolved = resolveOverride(choice);
    if (!resolved) return null;
    return resolved.effort === null ? resolved.id : `${resolved.id}:${resolved.effort}`;
  }
  const id = typeof choice.id === 'string' && Object.hasOwn(MODEL_POLICY, choice.id) ? choice.id : null;
  if (!id) return null;
  const effort = choice.effort ?? MODEL_POLICY[id].defaultEffort;
  return effort === null ? id : `${id}:${effort}`;
}

export function sanitizeAbSlug(value, max = 48, env = process.env) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || !SLUG_RE.test(trimmed) || hasCredential(trimmed, env)) return null;
  return trimmed.toLowerCase();
}

export function sanitizeAbId(value, env = process.env) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !ID_RE.test(trimmed) || trimmed.includes('..') || hasCredential(trimmed, env)) return null;
  return trimmed;
}

export function sanitizeAbNote(value, max = 240, env = process.env) {
  if (typeof value !== 'string') return null;
  const noEmails = value.replace(EMAIL_RE, '');
  const scrubbed = sanitizeShortText(noEmails, max, env);
  if (!scrubbed || hasCredential(scrubbed, env)) return null;
  return scrubbed;
}

const finiteOrNull = (value, { min = 0, max = Infinity } = {}) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;

const usedPctFromLeft = (leftPct) =>
  typeof leftPct === 'number' && Number.isFinite(leftPct) ? ROUND2(Math.max(0, Math.min(100, 100 - leftPct))) : null;

export function quotaBeforeSnapshot(quotas) {
  if (!record(quotas)) {
    return { codexWeeklyUsedPct: null, fableWeeklyUsedPct: null, claudeWeeklyUsedPct: null, geminiWeeklyUsedPct: null };
  }
  return {
    codexWeeklyUsedPct: usedPctFromLeft(quotas.codex?.weeklyLeftPct),
    fableWeeklyUsedPct: usedPctFromLeft(quotas.fable?.weeklyLeftPct),
    claudeWeeklyUsedPct: usedPctFromLeft(quotas.claude?.weeklyLeftPct),
    geminiWeeklyUsedPct: usedPctFromLeft(quotas.gemini?.weeklyLeftPct)
  };
}

function appendRow(file, row) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_NONBLOCK | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private A/B ledger file');
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    appendFileSync(fd, JSON.stringify(row) + '\n');
  } finally {
    closeSync(fd);
  }
}

function readJsonlSafe(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    const length = Math.min(size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift();
    return lines.flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const parsed = JSON.parse(line);
        return record(parsed) ? [parsed] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readAbRecords({ stateDir, env = process.env, experimentId, lane } = {}) {
  const file = abExperimentsFile({ stateDir }, env);
  const rows = readJsonlSafe(file);
  const targetLane = lane ? sanitizeAbSlug(lane, 48, env) : null;
  return rows.filter((row) => {
    if (row.type !== 'launch' && row.type !== 'outcome') return false;
    if (!Number.isFinite(Date.parse(row.timestamp))) return false;
    if (experimentId && row.experimentId !== experimentId) return false;
    if (targetLane && row.lane !== targetLane) return false;
    return true;
  });
}

export function appendAbRecord(row, { stateDir, env = process.env } = {}) {
  const file = abExperimentsFile({ stateDir }, env);
  appendRow(file, row);
  return row;
}

export function recordAbLaunch(entry, { stateDir, env = process.env, now = Date.now } = {}) {
  const armSpec = canonicalArmSpec(entry?.arm ?? { id: entry?.modelId, effort: entry?.effort });
  const resolved = armSpec ? resolveOverride(armSpec) : null;
  if (!resolved) throw new Error('Invalid A/B launch arm');
  const experimentId = sanitizeAbSlug(entry.experimentId, 80, env) ?? abTestDefaults.id;
  const rawTimestamp = entry.timestamp ? Date.parse(entry.timestamp) : now();
  const timestamp = new Date(Number.isFinite(rawTimestamp) ? rawTimestamp : now()).toISOString();
  const qb = entry.quotaBefore;
  const row = {
    type: 'launch',
    timestamp,
    experimentId,
    decisionId: sanitizeAbId(entry.decisionId, env),
    dispatchId: sanitizeAbId(entry.dispatchId, env),
    arm: armSpec,
    modelId: resolved.id,
    effort: resolved.effort,
    tier: typeof entry.tier === 'string' && /^[a-z\d_]{1,40}$/i.test(entry.tier) ? entry.tier : null,
    lane: sanitizeAbSlug(entry.lane, 48, env),
    pairKey: sanitizeAbSlug(entry.pairKey, 48, env),
    mode: typeof entry.mode === 'string' && AB_MODES.has(entry.mode) ? entry.mode : null,
    primaryArm: entry.primaryArm ? canonicalArmSpec(entry.primaryArm) : null,
    origin: typeof entry.origin === 'string' && /^[a-z\d_-]{1,32}$/i.test(entry.origin) ? entry.origin : null,
    host: hostRef(entry.host),
    repoHash: typeof entry.repoHash === 'string' && HASH_RE.test(entry.repoHash) ? entry.repoHash : null,
    quotaBefore: {
      codexWeeklyUsedPct: finiteOrNull(qb?.codexWeeklyUsedPct, { min: 0, max: 100 }),
      fableWeeklyUsedPct: finiteOrNull(qb?.fableWeeklyUsedPct, { min: 0, max: 100 }),
      claudeWeeklyUsedPct: finiteOrNull(qb?.claudeWeeklyUsedPct, { min: 0, max: 100 }),
      geminiWeeklyUsedPct: finiteOrNull(qb?.geminiWeeklyUsedPct, { min: 0, max: 100 })
    }
  };
  return appendAbRecord(row, { stateDir, env });
}

function resolveFromAuxLogs({ dispatchId, decisionId, stateDir, env, decisionsPath, bindingsPath }) {
  const dir = runtimePaths({ stateDir }, env).dir;
  const dFile = decisionsPath ?? resolve(dir, 'decisions.jsonl');
  const bFile = bindingsPath ?? resolve(dir, 'launch-bindings.jsonl');
  const match = (row) =>
    (dispatchId && row.dispatchId === dispatchId) || (decisionId && row.decisionId === decisionId);
  for (const row of readJsonlSafe(dFile).reverse()) {
    if (!match(row)) continue;
    const modelId = row.model ?? row.selected?.id;
    const effort = row.selected?.effort ?? row.effort ?? undefined;
    const arm = modelId ? canonicalArmSpec({ id: modelId, effort }) : null;
    if (arm) {
      return {
        arm,
        decisionId: sanitizeAbId(row.decisionId, env),
        dispatchId: sanitizeAbId(row.dispatchId, env),
        experimentId: sanitizeAbSlug(row.abExperiment?.id, 80, env),
        lane: sanitizeAbSlug(row.abExperiment?.lane, 48, env),
        pairKey: sanitizeAbSlug(row.abExperiment?.pairKey, 48, env)
      };
    }
  }
  for (const row of readJsonlSafe(bFile).reverse()) {
    if (!match(row)) continue;
    const modelId = row.modelId ?? row.selected?.id;
    const effort = row.effort ?? row.selected?.effort ?? undefined;
    const arm = modelId ? canonicalArmSpec({ id: modelId, effort }) : null;
    if (arm) {
      return {
        arm,
        decisionId: sanitizeAbId(row.decisionId, env),
        dispatchId: sanitizeAbId(row.dispatchId, env),
        experimentId: sanitizeAbSlug(row.abExperiment?.id, 80, env),
        lane: sanitizeAbSlug(row.abExperiment?.lane, 48, env),
        pairKey: sanitizeAbSlug(row.abExperiment?.pairKey, 48, env)
      };
    }
  }
  return null;
}

export function recordAbOutcome(
  input,
  { stateDir, env = process.env, now = Date.now, decisionsPath, bindingsPath, defaultExperimentId } = {}
) {
  if (!record(input)) throw new Error('Invalid A/B outcome input');
  if (!AB_VERDICTS.includes(input.verdict)) throw new Error('Invalid --verdict (expected pass, rework, or fail)');
  const quality = input.quality === undefined || input.quality === null
    ? null
    : finiteOrNull(Number(input.quality), { min: 1, max: 5 });
  if (input.quality !== undefined && input.quality !== null && quality === null) {
    throw new Error('Invalid --quality (expected 1..5)');
  }
  if (input.firstPass !== undefined && input.firstPass !== null && typeof input.firstPass !== 'boolean') {
    throw new Error('Invalid --first-pass (expected true or false)');
  }

  const dispatchId = sanitizeAbId(input.dispatchId, env);
  const decisionId = sanitizeAbId(input.decisionId, env);
  let experimentId = sanitizeAbSlug(input.experimentId, 80, env);
  let lane = sanitizeAbSlug(input.lane, 48, env);
  let pairKey = sanitizeAbSlug(input.pairKey, 48, env);
  let armSpec = input.arm ? canonicalArmSpec(input.arm) : null;
  if (input.arm && !armSpec) throw new Error('Invalid --arm');

  const launches = readAbRecords({ stateDir, env }).filter((row) => row.type === 'launch');
  const matchedLaunch = launches.reverse().find(
    (row) => (dispatchId && row.dispatchId === dispatchId) || (decisionId && row.decisionId === decisionId)
  );
  if (matchedLaunch) {
    armSpec ??= canonicalArmSpec(matchedLaunch.arm ?? { id: matchedLaunch.modelId, effort: matchedLaunch.effort });
    experimentId ??= matchedLaunch.experimentId;
    lane ??= matchedLaunch.lane;
    pairKey ??= matchedLaunch.pairKey;
  } else if (!armSpec && (dispatchId || decisionId)) {
    const aux = resolveFromAuxLogs({ dispatchId, decisionId, stateDir, env, decisionsPath, bindingsPath });
    if (aux) {
      armSpec = aux.arm;
      experimentId ??= aux.experimentId;
      lane ??= aux.lane;
      pairKey ??= aux.pairKey;
    }
  }

  if (!armSpec) {
    throw new Error('Provide --arm or a --dispatch/--decision matching a recorded launch');
  }
  const resolved = resolveOverride(armSpec);
  if (!resolved) throw new Error('Invalid A/B arm');

  const rawQuotaDelta = input.quotaDeltaPct;
  let quotaDeltaPct =
    rawQuotaDelta === undefined || rawQuotaDelta === null ? null : finiteOrNull(Number(rawQuotaDelta), { min: 0, max: 100 });
  if (rawQuotaDelta !== undefined && rawQuotaDelta !== null && quotaDeltaPct === null) {
    throw new Error('Invalid --quota-delta-pct');
  }
  const quotaAfter = finiteOrNull(input.quotaAfter === undefined || input.quotaAfter === null ? null : Number(input.quotaAfter), {
    min: 0,
    max: 100
  });
  if (quotaDeltaPct === null && quotaAfter !== null && matchedLaunch?.quotaBefore) {
    const pool = MODEL_POLICY[resolved.id]?.pool;
    const before =
      pool === 'codex'
        ? matchedLaunch.quotaBefore.codexWeeklyUsedPct
        : pool === 'fable'
          ? matchedLaunch.quotaBefore.fableWeeklyUsedPct
          : pool === 'claude'
            ? matchedLaunch.quotaBefore.claudeWeeklyUsedPct
            : pool === 'gemini'
              ? matchedLaunch.quotaBefore.geminiWeeklyUsedPct
              : null;
    if (before !== null && quotaAfter >= before) quotaDeltaPct = ROUND2(quotaAfter - before);
  }

  const numField = (value, label) => {
    if (value === undefined || value === null) return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) throw new Error(`Invalid ${label}`);
    return Math.round(num);
  };

  const row = {
    type: 'outcome',
    timestamp: new Date(
      input.timestamp && Number.isFinite(Date.parse(input.timestamp)) ? Date.parse(input.timestamp) : now()
    ).toISOString(),
    experimentId: experimentId ?? defaultExperimentId ?? abTestDefaults.id,
    dispatchId: dispatchId ?? matchedLaunch?.dispatchId ?? null,
    decisionId: decisionId ?? matchedLaunch?.decisionId ?? null,
    arm: armSpec,
    modelId: resolved.id,
    effort: resolved.effort,
    verdict: input.verdict,
    quality,
    firstPass: input.firstPass ?? null,
    lane,
    pairKey,
    wallMs: numField(input.wallMs, '--wall-ms'),
    tokensIn: numField(input.tokensIn, '--tokens-in'),
    tokensUncachedIn: numField(input.tokensUncachedIn, '--tokens-uncached'),
    tokensOut: numField(input.tokensOut, '--tokens-out'),
    quotaDeltaPct,
    note: sanitizeAbNote(input.note, 240, env)
  };
  return appendAbRecord(row, { stateDir, env });
}

function summarizeArmCounts(arms, launches) {
  const counts = Object.fromEntries(arms.map((arm) => [arm, 0]));
  let lastArm = null;
  let lastTs = -Infinity;
  for (const row of launches) {
    const spec = canonicalArmSpec(row.arm ?? { id: row.modelId, effort: row.effort });
    if (!spec || !Object.hasOwn(counts, spec)) continue;
    counts[spec] += 1;
    const ts = Date.parse(row.timestamp);
    if (Number.isFinite(ts) && ts >= lastTs) {
      lastTs = ts;
      lastArm = spec;
    }
  }
  return { counts, lastArm, totalLaunches: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

function orderedArms(arms, counts, lastArm) {
  const lastIndex = lastArm ? arms.indexOf(lastArm) : -1;
  return [...arms].sort((a, b) => {
    if (counts[a] !== counts[b]) return counts[a] - counts[b];
    if (lastIndex === -1) return arms.indexOf(a) - arms.indexOf(b);
    const distA = (arms.indexOf(a) - lastIndex - 1 + arms.length) % arms.length;
    const distB = (arms.indexOf(b) - lastIndex - 1 + arms.length) % arms.length;
    return distA - distB;
  });
}

function armEligibility(armSpec, { candidates, quotas, abTest }) {
  const resolved = resolveOverride(armSpec);
  if (!resolved) return { eligible: false, reason: 'invalid_arm', deferReason: 'required_model_quota_unavailable' };
  const candidate = candidates?.find((row) => row.id === resolved.id);
  if (!candidate) {
    return { eligible: false, reason: 'arm_unavailable', deferReason: 'required_model_quota_unavailable' };
  }
  const poolName = MODEL_POLICY[resolved.id].pool;
  const pool = quotas?.[poolName];
  if (!candidate.eligible) {
    if (candidate.reason === 'model_concurrency_cap') {
      return { eligible: false, reason: 'arm_concurrency_capped', deferReason: 'model_concurrency_cap' };
    }
    if (candidate.reason === 'cross_host_state_unavailable') {
      return { eligible: false, reason: 'arm_state_unavailable', deferReason: 'cross_host_state_unavailable' };
    }
    if (['model_paused', 'model_redirected', 'model_retired'].includes(candidate.reason)) {
      return { eligible: false, reason: 'arm_paused_or_redirected', deferReason: candidate.reason };
    }
    if (
      (typeof candidate.reason === 'string' && candidate.reason.startsWith('quota provider unavailable')) ||
      (typeof pool?.reason === 'string' && pool.reason.startsWith('quota provider unavailable'))
    ) {
      return { eligible: false, reason: 'arm_unavailable', deferReason: 'required_model_quota_unavailable' };
    }
    return { eligible: false, reason: 'arm_quota_guard', deferReason: 'required_model_quota_unavailable' };
  }
  if (!pool || pool.eligible !== true) {
    const unavailable = typeof pool?.reason === 'string' && pool.reason.startsWith('quota provider unavailable');
    return {
      eligible: false,
      reason: unavailable ? 'arm_unavailable' : 'arm_quota_guard',
      deferReason: 'required_model_quota_unavailable'
    };
  }
  if (poolName === 'codex') {
    const maxCodexUsed = Math.min(90, abTest.maxCodexWeeklyUsedPct ?? abTestDefaults.maxCodexWeeklyUsedPct);
    const codexWeeklyUsedPct = pool.weeklyLeftPct === null || pool.weeklyLeftPct === undefined ? null : 100 - pool.weeklyLeftPct;
    if (codexWeeklyUsedPct === null ? Boolean(pool.paidUsage) : codexWeeklyUsedPct > maxCodexUsed) {
      return { eligible: false, reason: 'arm_quota_guard', deferReason: 'required_model_quota_unavailable' };
    }
  } else if (poolName === 'fable') {
    const minFableLeft = abTest.minFableWeeklyLeftPct ?? abTestDefaults.minFableWeeklyLeftPct;
    if (pool.weeklyLeftPct === null || pool.weeklyLeftPct === undefined || pool.weeklyLeftPct < minFableLeft) {
      return { eligible: false, reason: 'arm_quota_guard', deferReason: 'required_model_quota_unavailable' };
    }
  } else if (poolName === 'claude') {
    const minClaudeLeft = abTest.minClaudeWeeklyLeftPct ?? 0;
    if (
      minClaudeLeft > 0 &&
      (pool.weeklyLeftPct === null || pool.weeklyLeftPct === undefined || pool.weeklyLeftPct < minClaudeLeft)
    ) {
      return { eligible: false, reason: 'arm_quota_guard', deferReason: 'required_model_quota_unavailable' };
    }
  } else if (poolName === 'gemini') {
    const minGeminiLeft = abTest.minGeminiWeeklyLeftPct ?? 0;
    const geminiLeft = pool.effectiveLeftPct ?? pool.weeklyLeftPct;
    if (minGeminiLeft > 0 && (geminiLeft === null || geminiLeft === undefined || geminiLeft < minGeminiLeft)) {
      return { eligible: false, reason: 'arm_quota_guard', deferReason: 'required_model_quota_unavailable' };
    }
  }
  return { eligible: true, reason: null, deferReason: null, candidate, resolved };
}

function isPrimaryModeLaunch(row, lanePrimaryArms = {}, env = process.env) {
  if (row.mode === 'lane_primary' || row.mode === 'default_primary') return true;
  const rowLane = sanitizeAbSlug(row.lane, 48, env);
  if (rowLane && Object.hasOwn(lanePrimaryArms, rowLane)) return true;
  return false;
}

export function chooseAbArm({
  abTest,
  candidates,
  quotas,
  stateDir,
  env = process.env,
  lane = null,
  pairKey = null,
  mode = 'auto',
  explicitAb = false,
  existingLaunches
} = {}) {
  const effectiveAbTest = abTest ?? abTestDefaults;
  const experimentId = effectiveAbTest.id ?? abTestDefaults.id;
  const arms = (effectiveAbTest.arms ?? abTestDefaults.arms).map(canonicalArmSpec).filter(Boolean);
  const lanePrimaryArms = record(effectiveAbTest.lanePrimaryArms) ? effectiveAbTest.lanePrimaryArms : {};
  const abLanes = Array.isArray(effectiveAbTest.abLanes) ? effectiveAbTest.abLanes : [];
  const defaultArm = effectiveAbTest.defaultArm ? canonicalArmSpec(effectiveAbTest.defaultArm) : null;
  const safeLane = sanitizeAbSlug(lane, 48, env);
  const safePair = sanitizeAbSlug(pairKey, 48, env);
  const isExplicit = Boolean(explicitAb || mode === 'explicit');

  const launches = Array.isArray(existingLaunches)
    ? existingLaunches.filter(
        (row) => row.type === 'launch' && (row.experimentId ? row.experimentId === experimentId : experimentId === LEGACY_AB_EXPERIMENT.id)
      )
    : readAbRecords({ stateDir, env, experimentId }).filter((row) => row.type === 'launch');

  const lanePrimaryArm =
    safeLane && Object.hasOwn(lanePrimaryArms, safeLane) ? canonicalArmSpec(lanePrimaryArms[safeLane]) : null;
  const isAbLane = Boolean(safeLane && abLanes.includes(safeLane));

  let selectedMode;
  let primaryArm = null;
  if (lanePrimaryArm) {
    selectedMode = 'lane_primary';
    primaryArm = lanePrimaryArm;
  } else if (isAbLane) {
    selectedMode = isExplicit ? 'explicit' : 'auto';
  } else if (!safeLane && !isExplicit && defaultArm) {
    selectedMode = 'default_primary';
    primaryArm = defaultArm;
  } else {
    selectedMode = isExplicit ? 'explicit' : 'auto';
  }

  let counts;
  let lastArm;
  let order;
  if (primaryArm) {
    const trackedArms = arms.includes(primaryArm) ? arms : [primaryArm, ...arms];
    const allSummary = summarizeArmCounts(trackedArms, launches);
    counts = allSummary.counts;
    lastArm = allSummary.lastArm;
    order = [primaryArm, ...arms.filter((spec) => spec !== primaryArm)];
  } else {
    // Scope alternation counts to A/B-mode launches so lane_primary / default_primary
    // runs (and lanes listed in lanePrimaryArms) do not skew A/B balance.
    const abModeLaunches = launches.filter((row) => !isPrimaryModeLaunch(row, lanePrimaryArms, env));
    const abSummary = summarizeArmCounts(arms, abModeLaunches);
    counts = abSummary.counts;
    lastArm = abSummary.lastArm;
    order = orderedArms(arms, counts, lastArm);
  }

  const preferredArm = order[0] ?? null;
  const checks = Object.fromEntries(
    order.map((spec) => [spec, armEligibility(spec, { candidates, quotas, abTest: effectiveAbTest })])
  );
  const winnerSpec = order.find((spec) => checks[spec].eligible) ?? null;
  const preferredCheck = preferredArm ? checks[preferredArm] : null;
  const fallbackReason =
    winnerSpec && winnerSpec !== preferredArm ? preferredCheck?.reason ?? 'arm_quota_guard' : null;
  const deferReason = !winnerSpec ? preferredCheck?.deferReason ?? 'required_model_quota_unavailable' : null;
  const eligibleAssignments = order
    .filter((spec) => checks[spec].eligible)
    .map((spec) => {
      const { resolved, candidate } = checks[spec];
      return { spec, resolved, candidate };
    });

  return {
    id: experimentId,
    arm: winnerSpec,
    selected: winnerSpec ? checks[winnerSpec].resolved : null,
    eligibleAssignments,
    preferredArm,
    primaryArm,
    lastArm,
    lane: safeLane,
    pairKey: safePair,
    counts,
    fallbackReason,
    deferReason,
    mode: selectedMode,
    quotaBefore: quotaBeforeSnapshot(quotas)
  };
}

export function getAbStatus({ config, stateDir, env = process.env, experimentId } = {}) {
  const effectiveConfig = config ? normalizeConfig(config) : readConfig(env);
  const requestedId = sanitizeAbSlug(experimentId, 80, env);
  const abTest = findAbExperimentConfig(effectiveConfig.policy, requestedId ?? enabledAbExperiments(effectiveConfig.policy)[0]?.id);
  const id = requestedId ?? abTest.id;
  const arms = abTest.arms.map(canonicalArmSpec).filter(Boolean);
  const rows = readAbRecords({ stateDir, env, experimentId: id });
  const launches = rows.filter((row) => row.type === 'launch');
  const outcomes = rows.filter((row) => row.type === 'outcome');
  const { counts, lastArm, totalLaunches } = summarizeArmCounts(arms, launches);
  const abModeLaunches = launches.filter((row) => !isPrimaryModeLaunch(row, abTest.lanePrimaryArms, env));
  const abModeSummary = summarizeArmCounts(arms, abModeLaunches);
  const [nextArm = null] = orderedArms(arms, abModeSummary.counts, abModeSummary.lastArm);
  return {
    enabled: abTest.enabled,
    id,
    arms,
    tiers: [...abTest.tiers],
    strategy: abTest.strategy,
    maxCodexWeeklyUsedPct: abTest.maxCodexWeeklyUsedPct,
    minFableWeeklyLeftPct: abTest.minFableWeeklyLeftPct,
    minClaudeWeeklyLeftPct: abTest.minClaudeWeeklyLeftPct ?? 0,
    minGeminiWeeklyLeftPct: abTest.minGeminiWeeklyLeftPct ?? 0,
    autoApplyTiers: [...(abTest.autoApplyTiers ?? [])],
    excludeOrigins: [...(abTest.excludeOrigins ?? [])],
    lanePrimaryArms: { ...abTest.lanePrimaryArms },
    abLanes: [...abTest.abLanes],
    defaultArm: abTest.defaultArm,
    concurrencyCaps: Object.fromEntries(
      arms.map((spec) => {
        const resolved = resolveOverride(spec);
        const cap = resolved ? effectiveConfig.policy.modelConcurrencyCaps?.[canonicalModel(resolved.id)] ?? null : null;
        return [spec, cap];
      })
    ),
    counts,
    abCounts: abModeSummary.counts,
    totalLaunches,
    abLaunches: abModeSummary.totalLaunches,
    outcomesRecorded: outcomes.length,
    lastArm,
    nextArm
  };
}

export function getAllAbStatuses({ config, stateDir, env = process.env } = {}) {
  const effectiveConfig = config ? normalizeConfig(config) : readConfig(env);
  const enabled = enabledAbExperiments(effectiveConfig.policy);
  const targets = enabled.length ? enabled : [effectiveConfig.policy.abTest];
  return targets.map((exp) => getAbStatus({ config: effectiveConfig, stateDir, env, experimentId: exp.id }));
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function poolQuotaKey(modelId) {
  const pool = MODEL_POLICY[modelId]?.pool;
  if (pool === 'codex') return 'codexWeeklyUsedPct';
  if (pool === 'fable') return 'fableWeeklyUsedPct';
  if (pool === 'claude') return 'claudeWeeklyUsedPct';
  if (pool === 'gemini') return 'geminiWeeklyUsedPct';
  return null;
}

const VERDICT_SCORE = Object.freeze({ pass: 3, rework: 2, fail: 1 });

function comparePairEntries(a, b) {
  const va = VERDICT_SCORE[a.verdict] ?? 0;
  const vb = VERDICT_SCORE[b.verdict] ?? 0;
  if (va !== vb) return vb - va;
  if (a.quality !== null && b.quality !== null && a.quality !== b.quality) return b.quality - a.quality;
  if (a.firstPass !== null && b.firstPass !== null && a.firstPass !== b.firstPass) return Number(b.firstPass) - Number(a.firstPass);
  if (a.wallSec !== null && b.wallSec !== null && a.wallSec !== b.wallSec) return a.wallSec - b.wallSec;
  return 0;
}

export function buildAbReport({
  stateDir,
  env = process.env,
  experimentId,
  lane,
  config,
  scorecard = null,
  decisionsPath,
  bindingsPath,
  provenancePath
} = {}) {
  const effectiveConfig = config ? normalizeConfig(config) : readConfig(env);
  const requestedId = sanitizeAbSlug(experimentId, 80, env);
  const abTest = findAbExperimentConfig(effectiveConfig.policy, requestedId ?? enabledAbExperiments(effectiveConfig.policy)[0]?.id);
  const id = requestedId ?? abTest.id;
  const targetLane = lane ? sanitizeAbSlug(lane, 48, env) : null;
  const records = readAbRecords({ stateDir, env, experimentId: id, lane: targetLane });
  const launches = records
    .filter((row) => row.type === 'launch')
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const outcomes = records
    .filter((row) => row.type === 'outcome')
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const dir = runtimePaths({ stateDir }, env).dir;
  const provenanceRows = readJsonlSafe(provenancePath ?? resolve(dir, 'commit-provenance.jsonl'));
  const decisionRows = readJsonlSafe(decisionsPath ?? resolve(dir, 'decisions.jsonl'));
  const bindingRows = readJsonlSafe(bindingsPath ?? resolve(dir, 'launch-bindings.jsonl'));

  const commitsByDispatch = new Map();
  const commitsByDecision = new Map();
  const addCommit = (map, key, sha) => {
    if (!key || !sha) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(sha);
  };
  for (const row of provenanceRows) {
    if (typeof row.commitSha !== 'string' || !row.commitSha) continue;
    addCommit(commitsByDispatch, row.dispatchId, row.commitSha);
    addCommit(commitsByDecision, row.decisionId, row.commitSha);
  }

  const auxByDispatch = new Map();
  const auxByDecision = new Map();
  for (const row of [...bindingRows, ...decisionRows]) {
    if (row.dispatchId && !auxByDispatch.has(row.dispatchId)) auxByDispatch.set(row.dispatchId, row);
    if (row.decisionId && !auxByDecision.has(row.decisionId)) auxByDecision.set(row.decisionId, row);
  }

  const armOrder = [...new Set([
    ...abTest.arms.map(canonicalArmSpec).filter(Boolean),
    ...launches.map((row) => canonicalArmSpec(row.arm ?? { id: row.modelId, effort: row.effort })).filter(Boolean),
    ...outcomes.map((row) => canonicalArmSpec(row.arm ?? { id: row.modelId, effort: row.effort })).filter(Boolean)
  ])];

  // Auto-derive quota delta between consecutive launches when no explicit delta is recorded.
  const derivedDeltaByLaunchKey = new Map();
  for (let i = 0; i < launches.length; i++) {
    const launch = launches[i];
    const key = poolQuotaKey(launch.modelId);
    const before = key ? finiteOrNull(launch.quotaBefore?.[key], { min: 0, max: 100 }) : null;
    if (before === null) continue;
    for (let j = i + 1; j < launches.length; j++) {
      const after = finiteOrNull(launches[j].quotaBefore?.[key], { min: 0, max: 100 });
      if (after === null) continue;
      if (after >= before) {
        const delta = ROUND2(after - before);
        if (launch.dispatchId) derivedDeltaByLaunchKey.set(`d:${launch.dispatchId}`, delta);
        if (launch.decisionId) derivedDeltaByLaunchKey.set(`c:${launch.decisionId}`, delta);
      }
      break;
    }
  }

  const buckets = new Map(
    armOrder.map((spec) => {
      const resolved = resolveOverride(spec);
      return [
        spec,
        {
          arm: spec,
          modelId: resolved?.id ?? spec,
          effort: resolved?.effort ?? null,
          launches: 0,
          outcomes: [],
          commitShas: new Set(),
          quotaDeltas: []
        }
      ];
    })
  );

  for (const launch of launches) {
    const spec = canonicalArmSpec(launch.arm ?? { id: launch.modelId, effort: launch.effort });
    if (!spec || !buckets.has(spec)) continue;
    const bucket = buckets.get(spec);
    bucket.launches += 1;
    if (launch.dispatchId && commitsByDispatch.has(launch.dispatchId)) {
      for (const sha of commitsByDispatch.get(launch.dispatchId)) bucket.commitShas.add(sha);
    }
    if (launch.decisionId && commitsByDecision.has(launch.decisionId)) {
      for (const sha of commitsByDecision.get(launch.decisionId)) bucket.commitShas.add(sha);
    }
  }

  const pairsMap = new Map();
  const seenDeltaKeys = new Set();
  for (const outcome of outcomes) {
    const spec = canonicalArmSpec(outcome.arm ?? { id: outcome.modelId, effort: outcome.effort });
    if (!spec || !buckets.has(spec)) continue;
    const bucket = buckets.get(spec);
    const aux = (outcome.dispatchId && auxByDispatch.get(outcome.dispatchId)) ||
      (outcome.decisionId && auxByDecision.get(outcome.decisionId)) ||
      null;
    const wallMs = finiteOrNull(outcome.wallMs) ?? finiteOrNull(aux?.wallMs);
    const tokensIn = finiteOrNull(outcome.tokensIn);
    const tokensUncachedIn = finiteOrNull(outcome.tokensUncachedIn);
    const tokensOut = finiteOrNull(outcome.tokensOut);
    let quotaDeltaPct = finiteOrNull(outcome.quotaDeltaPct, { min: 0, max: 100 });
    if (quotaDeltaPct === null) {
      const dk = outcome.dispatchId ? `d:${outcome.dispatchId}` : outcome.decisionId ? `c:${outcome.decisionId}` : null;
      if (dk && derivedDeltaByLaunchKey.has(dk)) quotaDeltaPct = derivedDeltaByLaunchKey.get(dk);
    }
    if (quotaDeltaPct !== null) {
      bucket.quotaDeltas.push(quotaDeltaPct);
      if (outcome.dispatchId) seenDeltaKeys.add(`d:${outcome.dispatchId}`);
      if (outcome.decisionId) seenDeltaKeys.add(`c:${outcome.decisionId}`);
    }
    if (outcome.dispatchId && commitsByDispatch.has(outcome.dispatchId)) {
      for (const sha of commitsByDispatch.get(outcome.dispatchId)) bucket.commitShas.add(sha);
    }
    if (outcome.decisionId && commitsByDecision.has(outcome.decisionId)) {
      for (const sha of commitsByDecision.get(outcome.decisionId)) bucket.commitShas.add(sha);
    }
    const enriched = {
      ...outcome,
      wallMs,
      tokensIn,
      tokensUncachedIn,
      tokensOut,
      quotaDeltaPct
    };
    bucket.outcomes.push(enriched);

    if (outcome.pairKey) {
      if (!pairsMap.has(outcome.pairKey)) {
        pairsMap.set(outcome.pairKey, { pairKey: outcome.pairKey, lane: outcome.lane ?? null, arms: {} });
      }
      const pair = pairsMap.get(outcome.pairKey);
      if (!pair.lane && outcome.lane) pair.lane = outcome.lane;
      pair.arms[spec] = {
        verdict: outcome.verdict,
        quality: finiteOrNull(outcome.quality, { min: 1, max: 5 }),
        firstPass: typeof outcome.firstPass === 'boolean' ? outcome.firstPass : outcome.verdict === 'pass',
        wallSec: wallMs !== null ? ROUND1(wallMs / 1000) : null,
        uncachedInTokens: tokensUncachedIn,
        outTokens: tokensOut,
        quotaDeltaPct,
        note: outcome.note ?? null
      };
    }
  }

  for (const launch of launches) {
    const spec = canonicalArmSpec(launch.arm ?? { id: launch.modelId, effort: launch.effort });
    if (!spec || !buckets.has(spec)) continue;
    const dk = launch.dispatchId ? `d:${launch.dispatchId}` : launch.decisionId ? `c:${launch.decisionId}` : null;
    if (dk && !seenDeltaKeys.has(dk) && derivedDeltaByLaunchKey.has(dk)) {
      buckets.get(spec).quotaDeltas.push(derivedDeltaByLaunchKey.get(dk));
      seenDeltaKeys.add(dk);
    }
  }

  const arms = armOrder.map((spec) => {
    const bucket = buckets.get(spec);
    const passCount = bucket.outcomes.filter((row) => row.verdict === 'pass').length;
    const reworkCount = bucket.outcomes.filter((row) => row.verdict === 'rework').length;
    const failCount = bucket.outcomes.filter((row) => row.verdict === 'fail').length;
    const firstPassFlags = bucket.outcomes.map((row) =>
      typeof row.firstPass === 'boolean' ? row.firstPass : row.verdict === 'pass'
    );
    const qualities = bucket.outcomes
      .map((row) => finiteOrNull(row.quality, { min: 1, max: 5 }))
      .filter((v) => v !== null);
    const wallSecs = bucket.outcomes.map((row) => row.wallMs).filter((v) => v !== null).map((ms) => ms / 1000);
    const uncached = bucket.outcomes.map((row) => row.tokensUncachedIn).filter((v) => v !== null);
    const outTokens = bucket.outcomes.map((row) => row.tokensOut).filter((v) => v !== null);
    const medWall = median(wallSecs);
    const avgWall = average(wallSecs);
    const avgQual = average(qualities);
    const avgUncached = average(uncached);
    const avgOut = average(outTokens);
    const avgQuota = average(bucket.quotaDeltas);
    return {
      arm: spec,
      modelId: bucket.modelId,
      effort: bucket.effort,
      launches: bucket.launches,
      outcomesRecorded: bucket.outcomes.length,
      landedCommits: bucket.commitShas.size,
      passCount,
      reworkCount,
      failCount,
      firstPassRatePct: firstPassFlags.length
        ? ROUND1((firstPassFlags.filter(Boolean).length / firstPassFlags.length) * 100)
        : null,
      avgQuality: avgQual !== null ? ROUND2(avgQual) : null,
      medianWallSec: medWall !== null ? ROUND1(medWall) : null,
      avgWallSec: avgWall !== null ? ROUND1(avgWall) : null,
      avgUncachedInTokens: avgUncached !== null ? Math.round(avgUncached) : null,
      avgOutTokens: avgOut !== null ? Math.round(avgOut) : null,
      avgQuotaDeltaPct: avgQuota !== null ? ROUND2(avgQuota) : null
    };
  });

  const pairs = [...pairsMap.values()]
    .filter((pair) => Object.keys(pair.arms).length >= 2)
    .map((pair) => {
      const entries = Object.entries(pair.arms);
      entries.sort(([, a], [, b]) => comparePairEntries(a, b));
      const tied = entries.length >= 2 && comparePairEntries(entries[0][1], entries[1][1]) === 0;
      return {
        ...pair,
        winner: tied ? 'tie' : entries[0][0]
      };
    });

  const isAstraVsFable =
    arms.some((row) => canonicalModel(row.modelId) === ASTRA) &&
    arms.some((row) => canonicalModel(row.modelId) === FABLE);
  const armA = isAstraVsFable ? arms.find((row) => canonicalModel(row.modelId) === ASTRA) : (arms[0] ?? null);
  const armB = isAstraVsFable ? arms.find((row) => canonicalModel(row.modelId) === FABLE) : (arms[1] ?? null);
  let recommendation = 'insufficient_samples';
  let recommendationReason = 'Need at least 3 recorded outcomes for each arm before drawing a conclusion.';
  if (armA && armB && armA.outcomesRecorded >= 3 && armB.outcomesRecorded >= 3) {
    const hasQuality = armA.avgQuality !== null && armB.avgQuality !== null;
    const qualityOk = !hasQuality || armA.avgQuality >= armB.avgQuality - 0.25;
    const firstPassOk = (armA.firstPassRatePct ?? 0) >= (armB.firstPassRatePct ?? 0) - 5;
    const bLeadsQuality = hasQuality && armB.avgQuality > armA.avgQuality + 0.25;
    const bLeadsFirstPass = (armB.firstPassRatePct ?? 0) > (armA.firstPassRatePct ?? 0) + 5;
    const aLeadsQuality = hasQuality && armA.avgQuality > armB.avgQuality + 0.25;
    const aLeadsFirstPass = (armA.firstPassRatePct ?? 0) > (armB.firstPassRatePct ?? 0) + 5;
    if (isAstraVsFable) {
      if (qualityOk && firstPassOk) {
        recommendation = 'astra_holds_up';
        recommendationReason = 'Astra matches or beats Fable on first-pass rate and quality within conservative margins.';
      } else if ((bLeadsQuality && !aLeadsFirstPass) || (bLeadsFirstPass && !aLeadsQuality)) {
        recommendation = 'fable_leads';
        recommendationReason = 'Fable materially outperforms Astra on first-pass rate or quality.';
      } else {
        recommendation = 'mixed';
        recommendationReason = 'Results are split between Astra and Fable across quality and first-pass rate.';
      }
    } else if (qualityOk && firstPassOk) {
      recommendation = 'arm_a_holds_up';
      recommendationReason = `${armA.arm} matches or beats ${armB.arm} on first-pass rate and quality within conservative margins.`;
    } else if ((bLeadsQuality && !aLeadsFirstPass) || (bLeadsFirstPass && !aLeadsQuality)) {
      recommendation = 'arm_b_leads';
      recommendationReason = `${armB.arm} materially outperforms ${armA.arm} on first-pass rate or quality.`;
    } else {
      recommendation = 'mixed';
      recommendationReason = `Results are split between ${armA.arm} and ${armB.arm} across quality and first-pass rate.`;
    }
  }

  return {
    experimentId: id,
    lane: targetLane,
    enabled: abTest.enabled,
    strategy: abTest.strategy,
    maxCodexWeeklyUsedPct: abTest.maxCodexWeeklyUsedPct,
    minFableWeeklyLeftPct: abTest.minFableWeeklyLeftPct,
    minClaudeWeeklyLeftPct: abTest.minClaudeWeeklyLeftPct ?? 0,
    minGeminiWeeklyLeftPct: abTest.minGeminiWeeklyLeftPct ?? 0,
    autoApplyTiers: [...(abTest.autoApplyTiers ?? [])],
    excludeOrigins: [...(abTest.excludeOrigins ?? [])],
    totalLaunches: launches.length,
    totalOutcomes: outcomes.length,
    scorecardAvailable: Boolean(scorecard),
    arms,
    pairs,
    recommendation,
    recommendationReason
  };
}

export function buildAllAbReports({
  stateDir,
  env = process.env,
  lane,
  config,
  scorecard = null,
  includeRecorded = false
} = {}) {
  const effectiveConfig = config ? normalizeConfig(config) : readConfig(env);
  const enabled = enabledAbExperiments(effectiveConfig.policy);
  const ids = new Set(enabled.length ? enabled.map((exp) => exp.id) : [effectiveConfig.policy.abTest.id]);
  if (includeRecorded) {
    for (const row of readAbRecords({ stateDir, env })) {
      if (row.experimentId) ids.add(row.experimentId);
    }
  }
  return [...ids].map((id) =>
    buildAbReport({ stateDir, env, config: effectiveConfig, experimentId: id, lane, scorecard })
  );
}

function formatGuardrails(exp) {
  const parts = [`Codex <= ${exp.maxCodexWeeklyUsedPct}% used`, `Fable >= ${exp.minFableWeeklyLeftPct}% left`];
  if ((exp.minClaudeWeeklyLeftPct ?? 0) > 0) parts.push(`Claude >= ${exp.minClaudeWeeklyLeftPct}% left`);
  if ((exp.minGeminiWeeklyLeftPct ?? 0) > 0) parts.push(`Gemini >= ${exp.minGeminiWeeklyLeftPct}% left`);
  return parts.join(', ');
}

function formatAbStatus(result) {
  const counts = Object.entries(result.counts).map(([arm, n]) => `${arm}=${n}`).join(', ');
  const lines = [
    `A/B Experiment: ${result.id} (${result.enabled ? 'enabled' : 'disabled'})`,
    `Arms: ${counts}`,
    `Next arm: ${result.nextArm ?? '—'} (last: ${result.lastArm ?? 'none'})`
  ];
  if (result.defaultArm) {
    lines.push(`Default arm: ${result.defaultArm}`);
  }
  const primaryEntries = Object.entries(result.lanePrimaryArms ?? {});
  if (primaryEntries.length) {
    lines.push(`Lane primary arms: ${primaryEntries.map(([lane, arm]) => `${lane}=${arm}`).join(', ')}`);
  }
  if (result.abLanes?.length) {
    lines.push(`A/B lanes: ${result.abLanes.join(', ')}`);
  }
  if (result.autoApplyTiers?.length) {
    lines.push(`Auto-apply tiers: ${result.autoApplyTiers.join(', ')}`);
  }
  lines.push(`Guardrails: ${formatGuardrails(result)}`);
  return lines.join('\n');
}

export function formatAbReport(report) {
  const fmt = (value, suffix = '') => (value === null || value === undefined ? '—' : `${value}${suffix}`);
  const lines = [
    `A/B Experiment: ${report.experimentId}${report.lane ? ` (lane: ${report.lane})` : ''}`,
    `Status: ${report.enabled ? 'enabled' : 'disabled'} · Strategy: ${report.strategy} · Guardrails: ${formatGuardrails(report)}`,
    `Totals: ${report.totalLaunches} launches · ${report.totalOutcomes} outcomes recorded`,
    '',
    '| Arm | Launches | Outcomes | Commits | P/R/F | First-Pass | Quality | Med/Avg Wall | Uncached In | Out | Quota Δ |',
    '| --- | ---: | ---: | ---: | --- | ---: | ---: | --- | ---: | ---: | ---: |'
  ];
  for (const row of report.arms) {
    lines.push(
      `| ${row.arm} | ${row.launches} | ${row.outcomesRecorded} | ${row.landedCommits} | ` +
        `${row.passCount}/${row.reworkCount}/${row.failCount} | ${fmt(row.firstPassRatePct, '%')} | ` +
        `${fmt(row.avgQuality, '/5')} | ${fmt(row.medianWallSec, 's')} / ${fmt(row.avgWallSec, 's')} | ` +
        `${fmt(row.avgUncachedInTokens)} | ${fmt(row.avgOutTokens)} | ${fmt(row.avgQuotaDeltaPct, '%')} |`
    );
  }
  if (report.pairs.length) {
    lines.push('', 'Paired Comparisons:');
    for (const pair of report.pairs) {
      const detail = Object.entries(pair.arms)
        .map(([arm, stats]) => `${arm}: ${stats.verdict}${stats.quality !== null ? ` (${stats.quality}/5)` : ''}${stats.wallSec !== null ? ` ${stats.wallSec}s` : ''}`)
        .join(' vs ');
      lines.push(`- ${pair.pairKey}${pair.lane ? ` [${pair.lane}]` : ''}: ${detail} → winner: ${pair.winner}`);
    }
  }
  lines.push('', `Recommendation: ${report.recommendation} — ${report.recommendationReason}`);
  return lines.join('\n');
}

const abHelp = `Usage: orca-governor ab SUBCOMMAND [options]

  status  [--experiment ID] [--json]
  record  [--dispatch ID] [--decision ID] [--arm AGENT/MODEL[:EFFORT]]
          --verdict pass|rework|fail [--quality 1..5] [--first-pass true|false]
          [--lane SLUG] [--pair SLUG] [--wall-ms N] [--tokens-in N]
          [--tokens-uncached N] [--tokens-out N] [--quota-delta-pct N]
          [--experiment ID] [--note TEXT] [--json]
  report  [--experiment ID] [--lane SLUG] [--all] [--json]`;

export async function runAb(argv, dependencies = {}) {
  const { env = process.env, now = Date.now } = dependencies;
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help' || rest.includes('--help')) {
    return { line: abHelp, exitCode: 0 };
  }
  const stateDir = runtimePaths({}, env).dir;
  const config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
  if (sub === 'status') {
    const { values } = parseArgs({
      args: rest,
      options: { experiment: { type: 'string' }, json: { type: 'boolean' } }
    });
    const hasMulti = !values.experiment && config.policy.abExperiments?.some((exp) => exp.enabled);
    if (hasMulti && enabledAbExperiments(config.policy).length > 1) {
      const experiments = getAllAbStatuses({ config, stateDir, env });
      if (values.json) return { result: { experiments }, exitCode: 0 };
      return { line: experiments.map(formatAbStatus).join('\n\n'), exitCode: 0 };
    }
    const result = getAbStatus({ config, stateDir, env, experimentId: values.experiment });
    if (values.json) return { result, exitCode: 0 };
    return { line: formatAbStatus(result), exitCode: 0 };
  }
  if (sub === 'record') {
    const { values } = parseArgs({
      args: rest,
      options: {
        dispatch: { type: 'string' },
        decision: { type: 'string' },
        arm: { type: 'string' },
        verdict: { type: 'string' },
        quality: { type: 'string' },
        'first-pass': { type: 'string' },
        lane: { type: 'string' },
        pair: { type: 'string' },
        'wall-ms': { type: 'string' },
        'tokens-in': { type: 'string' },
        'tokens-uncached': { type: 'string' },
        'tokens-out': { type: 'string' },
        'quota-delta-pct': { type: 'string' },
        'quota-after': { type: 'string' },
        experiment: { type: 'string' },
        note: { type: 'string' },
        json: { type: 'boolean' }
      }
    });
    let firstPass;
    if (values['first-pass'] !== undefined) {
      if (values['first-pass'] === 'true') firstPass = true;
      else if (values['first-pass'] === 'false') firstPass = false;
      else throw new Error('Invalid --first-pass (expected true or false)');
    }
    const row = recordAbOutcome(
      {
        dispatchId: values.dispatch,
        decisionId: values.decision,
        arm: values.arm,
        verdict: values.verdict,
        quality: values.quality,
        firstPass,
        lane: values.lane,
        pairKey: values.pair,
        wallMs: values['wall-ms'],
        tokensIn: values['tokens-in'],
        tokensUncachedIn: values['tokens-uncached'],
        tokensOut: values['tokens-out'],
        quotaDeltaPct: values['quota-delta-pct'],
        quotaAfter: values['quota-after'],
        experimentId: values.experiment,
        note: values.note
      },
      { stateDir, env, now, defaultExperimentId: config.policy.abTest.id }
    );
    if (values.json) return { result: row, exitCode: 0 };
    return { line: `Recorded ${row.verdict} outcome for ${row.arm} in ${row.experimentId}.`, exitCode: 0 };
  }
  if (sub === 'report') {
    const { values } = parseArgs({
      args: rest,
      options: { experiment: { type: 'string' }, lane: { type: 'string' }, all: { type: 'boolean' }, json: { type: 'boolean' } }
    });
    if (!values.experiment && (values.all || enabledAbExperiments(config.policy).length > 1)) {
      const experiments = buildAllAbReports({
        config,
        stateDir,
        env,
        lane: values.lane,
        includeRecorded: values.all === true
      });
      if (values.json) return { result: { experiments }, exitCode: 0 };
      return { line: experiments.map(formatAbReport).join('\n\n---\n\n'), exitCode: 0 };
    }
    const report = buildAbReport({ config, stateDir, env, experimentId: values.experiment, lane: values.lane });
    if (values.json) return { result: report, exitCode: 0 };
    return { line: formatAbReport(report), exitCode: 0 };
  }
  throw new Error('Unknown ab subcommand');
}
