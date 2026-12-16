import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { FABLE, MODEL_POLICY, routeModel, tuple } from './catalog.mjs';

export const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const safeHost = (name) =>
  typeof name === 'string' &&
  /^[a-z\d][a-z\d ._:[\]-]{0,127}$/i.test(name) &&
  name.trim() === name &&
  !name.includes('..') &&
  !Object.hasOwn(Object.prototype, name);
export const safeName = (name) => typeof name === 'string' && /^[a-z\d][a-z\d_-]{0,79}$/i.test(name);

export function runtimePaths(options = {}, env = process.env) {
  const home = env.HOME || homedir();
  const dir = resolve(options.stateDir ?? env.ORCA_GOVERNOR_STATE_DIR ?? resolve(home, '.cache/orca-governor'));
  return {
    dir,
    configFile: resolve(
      options.configFile ?? env.ORCA_GOVERNOR_CONFIG ?? resolve(home, '.config/orca-governor/config.json')
    ),
    stateFile: resolve(options.stateFile ?? resolve(dir, 'state.json')),
    logFile: resolve(options.logFile ?? resolve(dir, 'decisions.jsonl')),
    autoStateFile: resolve(options.autoStateFile ?? resolve(dir, 'automations-state.json')),
    metricsFile: resolve(dir, 'prospective-metrics.jsonl')
  };
}

export function writePrivate(file, contents) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export const writeAtomicState = (file, state) => writePrivate(file, JSON.stringify(state, null, 2) + '\n');

export function defaultConfig() {
  return {
    hosts: {},
    automations: {},
    policy: {
      hookMode: 'shadow',
      jevEnabled: true,
      pollIntervalSec: 30,
      modelRedirects: {},
      pausedModels: [],
      modelConcurrencyCaps: { [FABLE]: 1 },
      localOffloadThreshold: 3,
      autoOffloadEnabled: false,
      defaultPairedHost: null,
      minFreeDiskGib: 10,
      warnFreeDiskGib: 35,
      maxSwapUsedPct: 85,
      minMemoryFreePct: 15,
      maxSwapUsedGib: 16,
      maxConcurrentBrowser: 1,
      allowlistedOverrides: Object.fromEntries(
        Object.entries(MODEL_POLICY).map(([id, spec]) => [id, [...spec.efforts]])
      )
    }
  };
}

function check(value) {
  if (!value) throw new Error('Invalid governor configuration');
}
function keys(obj, allowed) {
  check(record(obj) && Object.keys(obj).every((key) => allowed.includes(key)));
}
const integer = (value, min = 0, max = 10000) => Number.isSafeInteger(value) && min <= value && value <= max;
const model = (id) => typeof id === 'string' && Object.hasOwn(MODEL_POLICY, id);
const repo = (value) => typeof value === 'string' && /^(?:id:)?[a-z\d_-]{1,128}$/i.test(value);

const gib = (value) => Number.isFinite(value) && value >= 0 && value <= 1_000_000;
const pct = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
export const HEALTH_LIMITS = {
  minFreeDiskGib: gib,
  warnFreeDiskGib: gib,
  maxSwapUsedPct: pct,
  minMemoryFreePct: pct,
  maxSwapUsedGib: (value) => value === null || gib(value),
  maxConcurrentBrowser: (value) => integer(value)
};

export function normalizeConfig(config = {}, { migrate = false } = {}) {
  keys(config, ['hosts', 'automations', 'policy']);
  const defaults = defaultConfig();
  if (config.policy !== undefined) keys(config.policy, Object.keys(defaults.policy));
  const { hosts = {}, automations = {} } = config;
  const policy = { ...defaults.policy, ...config.policy };
  check(record(hosts) && record(automations));
  for (const [name, host] of Object.entries(hosts)) {
    keys(host, ['maxConcurrent', 'autoOffload', 'repos', 'retiredRepoIds', ...Object.keys(HEALTH_LIMITS)]);
    for (const [key, valid] of Object.entries(HEALTH_LIMITS)) check(host[key] === undefined || valid(host[key]));
    check(safeHost(name) && integer(host.maxConcurrent));
    check(host.autoOffload === undefined || typeof host.autoOffload === 'boolean');
    if (host.repos !== undefined)
      check(record(host.repos) && Object.entries(host.repos).every(([a, b]) => repo(a) && repo(b)));
    if (host.retiredRepoIds !== undefined) check(Array.isArray(host.retiredRepoIds) && host.retiredRepoIds.every(repo));
  }
  for (const [key, valid] of Object.entries(HEALTH_LIMITS)) check(valid(policy[key]));
  check(['shadow', 'enforce', 'off'].includes(policy.hookMode));
  check(typeof policy.jevEnabled === 'boolean' && typeof policy.autoOffloadEnabled === 'boolean');
  check(integer(policy.localOffloadThreshold, 1, 20) && integer(policy.pollIntervalSec, 10, 300));
  check(
    policy.defaultPairedHost === null || (safeHost(policy.defaultPairedHost) && policy.defaultPairedHost !== 'local')
  );
  check(Array.isArray(policy.pausedModels) && policy.pausedModels.every(model));
  check(record(policy.modelRedirects) && record(policy.modelConcurrencyCaps) && record(policy.allowlistedOverrides));
  policy.modelConcurrencyCaps = { ...defaults.policy.modelConcurrencyCaps, ...policy.modelConcurrencyCaps };
  for (const [id, cap] of Object.entries(policy.modelConcurrencyCaps))
    check(model(id) && integer(cap, 0, id === FABLE ? 10 : 10000));
  for (const [id, rule] of Object.entries(policy.modelRedirects)) {
    keys(rule, ['target', 'reason', 'effort']);
    check(
      model(id) &&
        model(rule.target) &&
        (rule.reason === undefined || (typeof rule.reason === 'string' && rule.reason.length <= 256))
    );
    check(rule.effort === undefined || MODEL_POLICY[rule.target].efforts.includes(rule.effort));
  }
  for (const id of Object.keys(policy.modelRedirects)) check(routeModel(tuple(id), policy));
  const allowlist = migrate ? defaults.policy.allowlistedOverrides : policy.allowlistedOverrides;
  for (const [id, efforts] of Object.entries(policy.allowlistedOverrides)) {
    const supported = model(id) ? MODEL_POLICY[id].efforts : undefined;
    check(Array.isArray(efforts));
    if (!migrate) {
      check(supported && efforts.every((effort) => supported.includes(effort)));
      continue;
    }
    // Models without an effort setting use null, including ones that may have been retired.
    const allowsNull = !supported || supported.includes(null);
    check(efforts.every((effort) => typeof effort === 'string' || (effort === null && allowsNull)));
    if (!supported) continue;
    const retained = efforts.filter((effort) => supported.includes(effort));
    if (retained.length) allowlist[id] = retained;
  }
  policy.allowlistedOverrides = allowlist;
  for (const [name, job] of Object.entries(automations)) {
    keys(job, ['id', 'timezone', 'scheduleHour', 'scheduleMinute', 'graceMinutes', 'worktreePrefix', 'overlapGroup']);
    check(safeName(name) && safeName(job.id));
    for (const key of ['worktreePrefix', 'overlapGroup']) if (job[key] !== undefined) check(safeName(job[key]));
    check(
      integer(job.scheduleHour ?? 0, 0, 23) &&
        integer(job.scheduleMinute ?? 0, 0, 59) &&
        integer(job.graceMinutes ?? 35, 0, 1440)
    );
    if (job.timezone !== undefined) new Intl.DateTimeFormat('en', { timeZone: job.timezone });
  }
  return { hosts, automations, policy };
}

export function readConfig(env = process.env, fallback = {}) {
  const { configFile } = runtimePaths({}, env);
  let raw;
  try {
    raw = readFileSync(configFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return normalizeConfig(fallback, { migrate: true });
    throw error;
  }
  return normalizeConfig(JSON.parse(raw), { migrate: true });
}

export function saveConfig(config, env = process.env) {
  const normalized = normalizeConfig(config);
  const { configFile } = runtimePaths({}, env);
  writeAtomicState(configFile, normalized);
  return normalized;
}
