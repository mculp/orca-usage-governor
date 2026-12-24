// Time-bounded cooldowns for pools and models whose exhaustion no usage poller reports.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalModel, MODEL_POLICY } from './catalog.mjs';
import { record, runtimePaths, writeAtomicState } from './config.mjs';
import { sanitizeShortText } from './privacy.mjs';

export const DEFAULT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 31 * 24 * 60 * 60 * 1000;
const POOLS = new Set(Object.values(MODEL_POLICY).map(({ pool }) => pool));

const cooldownFile = (stateDir, env) => resolve(stateDir ?? runtimePaths({}, env).dir, 'pool-cooldowns.json');
const clock = (now = Date.now) => (typeof now === 'function' ? now() : now);
const knownTarget = (kind, target) =>
  typeof target === 'string' &&
  (kind === 'pool' ? POOLS.has(target) : kind === 'model' && Object.hasOwn(MODEL_POLICY, target));

function label(value, maxChars, fallback, env) {
  const text = sanitizeShortText(value, maxChars, env).replace(/[^\x20-\x7e]/g, '').trim();
  return text || fallback;
}

function entry({ kind, target, reason, source, setAt, expiresAt }, env) {
  return {
    id: kind + ':' + target,
    kind,
    target,
    reason: label(reason, 120, 'manual', env),
    source: label(source, 40, 'manual', env),
    setAt,
    expiresAt
  };
}

// A missing or damaged ledger means no cooldowns, so routing never stops on it.
export function readCooldowns({ stateDir, env = process.env, now } = {}) {
  let rows;
  try {
    rows = JSON.parse(readFileSync(cooldownFile(stateDir, env), 'utf8')).cooldowns;
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const time = clock(now);
  return rows
    .filter(
      (row) =>
        record(row) && knownTarget(row.kind, row.target) && Number.isFinite(row.expiresAt) && row.expiresAt > time
    )
    .map((row) => entry(row, env));
}

function targetOf({ pool, model }) {
  if ((pool === undefined) === (model === undefined)) throw new Error('Name exactly one pool or model');
  const kind = pool === undefined ? 'model' : 'pool';
  const target = pool ?? canonicalModel(model);
  if (!knownTarget(kind, target)) throw new Error('Unknown ' + kind);
  return { kind, target };
}

const write = (file, cooldowns) => writeAtomicState(file, { version: 1, cooldowns });

export function setCooldown({ stateDir, env = process.env, pool, model, hours, durationMs, reason, source, now } = {}) {
  const { kind, target } = targetOf({ pool, model });
  const duration = durationMs ?? (hours === undefined ? DEFAULT_COOLDOWN_MS : hours * 60 * 60 * 1000);
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_COOLDOWN_MS) {
    throw new Error('Cooldown duration is out of range');
  }
  const setAt = clock(now);
  const added = entry({ kind, target, reason, source, setAt, expiresAt: setAt + Math.round(duration) }, env);
  const kept = readCooldowns({ stateDir, env, now: setAt }).filter((row) => row.id !== added.id);
  write(cooldownFile(stateDir, env), [...kept, added]);
  return added;
}

export function clearCooldown({ stateDir, env = process.env, pool, model, all, now } = {}) {
  if (all && (pool !== undefined || model !== undefined)) throw new Error('--all takes no target');
  const id = all ? null : Object.values(targetOf({ pool, model })).join(':');
  const active = readCooldowns({ stateDir, env, now });
  const cooldowns = all ? [] : active.filter((row) => row.id !== id);
  write(cooldownFile(stateDir, env), cooldowns);
  return { cleared: active.length - cooldowns.length, cooldowns };
}

export function detectQuotaExhaustionSignal(text) {
  if (typeof text !== 'string' || !/free usage limit reached|subscribe to opencode go/i.test(text)) return null;
  return { pool: 'opencode_free', reason: 'free_usage_limit_reached', defaultHours: 12 };
}

// Starts a cooldown from an agent status event. An active cooldown is never extended by a repeat.
export function recordQuotaSignal(event, { stateDir, env = process.env, now } = {}) {
  const signal = ['error', 'reason', 'message']
    .map((field) => event?.[field]?.message ?? event?.[field])
    .map(detectQuotaExhaustionSignal)
    .find(Boolean);
  if (!signal) return null;
  if (readCooldowns({ stateDir, env, now }).some((row) => row.id === 'pool:' + signal.pool)) return null;
  const { pool, reason, defaultHours } = signal;
  return setCooldown({ stateDir, env, now, pool, reason, hours: defaultHours, source: 'agent_status' });
}

export const cooldownReason = (kind, row) => kind + '_cooldown: ' + row.reason;

export function applyPoolCooldowns(quotas, cooldowns = [], now = Date.now()) {
  for (const row of cooldowns) {
    if (row.kind !== 'pool' || !Object.hasOwn(quotas, row.target) || !(row.expiresAt > now)) continue;
    const hours = ((row.expiresAt - now) / 3_600_000).toFixed(1);
    quotas[row.target] = {
      ...quotas[row.target],
      eligible: false,
      capped: true,
      tier: 0,
      score: -1,
      runwayPctPerDay: -1,
      safeParallelCapacity: 0,
      cooldownUntil: row.expiresAt,
      reason: cooldownReason('pool', row) + ' (resets in ' + hours + 'h)'
    };
  }
  return quotas;
}

export function cooldownAction({ action, ...input }, { env = process.env, now } = {}) {
  const scope = { env, now };
  if (action === 'status') return { cooldowns: readCooldowns(scope) };
  if (action === 'set') return { cooldown: setCooldown({ ...input, ...scope }) };
  if (action === 'clear') return clearCooldown({ ...input, ...scope });
  throw new Error('cooldown expects status, set or clear');
}

export function runCooldown(argv, dependencies = {}) {
  const [action, ...args] = argv;
  const string = { type: 'string' };
  const json = { type: 'boolean' };
  const options = {
    status: { json },
    set: { json, pool: string, model: string, hours: string, reason: string, source: string },
    clear: { json, pool: string, model: string, all: { type: 'boolean' } }
  };
  if (!Object.hasOwn(options, action)) throw new Error('cooldown expects status, set or clear');
  const { values } = parseArgs({ args, options: options[action] });
  const { json: _json, hours, ...input } = values;
  return cooldownAction(
    { action, ...input, ...(hours === undefined ? {} : { hours: Number(hours) }) },
    dependencies
  );
}
