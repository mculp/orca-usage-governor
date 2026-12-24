import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { ASTRA, FABLE, MODEL_POLICY, OPUS_5_6, resolveOverride, routeModel, tuple } from './catalog.mjs';
import { isModelDeniedByLock } from './repo-locks.mjs';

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
    metricsFile: resolve(dir, 'prospective-metrics.jsonl'),
    scorecardCacheFile: resolve(options.scorecardCacheFile ?? resolve(dir, 'scorecard-cache.json')),
    abFile: resolve(options.abFile ?? resolve(dir, 'ab-experiments.jsonl')),
    computeLeaseFile: resolve(options.computeLeaseFile ?? resolve(dir, 'compute-leases.json'))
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

// Slots held back for --priority express work. Unset means one on a configured
// local host with room to spare, and none on paired hosts.
export function expressReserveSlots(hosts, name) {
  const host = hosts?.[name];
  if (!host || !Number.isSafeInteger(host.maxConcurrent)) return 0;
  if (host.expressReserveSlots !== undefined) return host.expressReserveSlots;
  return name === 'local' && host.maxConcurrent > 1 ? 1 : 0;
}

export const COMPUTE_WORKLOADS = Object.freeze([
  'normal', 'blender', 'heavy_render', 'heavy_bake', 'heavy_eval', 'heavy_browser'
]);
export const HEAVY_COMPUTE_WORKLOADS = Object.freeze(['blender', 'heavy_render', 'heavy_bake', 'heavy_eval']);
export const COMPUTE_ROLES = Object.freeze(['interactive', 'compute', 'general']);
export const MAX_COMPUTE_LEASE_TTL_MS = 24 * 60 * 60_000;

export const computePolicyDefaults = Object.freeze({
  enabled: true,
  autoOffloadHeavy: true,
  defaultLeaseTtlMs: 30 * 60_000,
  enforceLaptopCapOnExpress: true,
  detectLiveProcesses: true
});

// Resolve one host's compute limits. Defaults are applied here rather than saved
// into the config, because the swap default depends on the RAM a probe reports.
export function computeHostSettings(name, host = {}, { totalMemoryGib } = {}) {
  const local = name === 'local';
  const role = host.role ?? (local ? 'interactive' : 'compute');
  const largeMemory = Number.isFinite(totalMemoryGib) && totalMemoryGib > 16;
  return {
    role,
    maxConcurrentBlender: host.maxConcurrentBlender ?? 1,
    maxConcurrentHeavyCompute: host.maxConcurrentHeavyCompute ?? 1,
    maxConcurrentHeavyEval: host.maxConcurrentHeavyEval ?? 1,
    capabilities: host.capabilities ?? [],
    blenderPath: host.blenderPath ?? null,
    preferOffloadWorkloads: host.preferOffloadWorkloads ?? (role === 'interactive' ? HEAVY_COMPUTE_WORKLOADS : []),
    exclusiveHeavyWithBrowser: host.exclusiveHeavyWithBrowser ?? role === 'compute',
    minFreeMemoryPctForHeavy: host.minFreeMemoryPctForHeavy ?? (local ? 15 : 20),
    maxSwapUsedPctForHeavy: host.maxSwapUsedPctForHeavy ?? (local ? 85 : 82),
    // Unknown RAM on a paired host gets the 16 GiB limit.
    maxSwapUsedGibForHeavy: host.maxSwapUsedGibForHeavy ?? (local || largeMemory ? 12 : 3.5),
    minFreeDiskGibForHeavy: host.minFreeDiskGibForHeavy ?? (local ? 15 : 20)
  };
}

export const KNOWN_AB_TIERS = Object.freeze([
  'fable_complex',
  'neon_coord',
  'gpt_routine',
  'fast_inference'
]);

// Ledger rows without an experimentId, and reports for the retired experiment, belong to this.
export const LEGACY_AB_EXPERIMENT = Object.freeze({
  id: 'fable-vs-astra-v1',
  arms: Object.freeze([`${ASTRA}:max`, `${FABLE}:max`])
});

export const abTestDefaults = Object.freeze({
  enabled: false,
  id: 'opus56-vs-astra-v1',
  arms: Object.freeze([`${OPUS_5_6}:max`, `${ASTRA}:max`]),
  tiers: Object.freeze(['fable_complex']),
  strategy: 'alternate',
  maxCodexWeeklyUsedPct: 80,
  minFableWeeklyLeftPct: 5,
  lanePrimaryArms: Object.freeze({}),
  abLanes: Object.freeze([]),
  defaultArm: null
});

export const abExperimentExtraDefaults = Object.freeze({
  minClaudeWeeklyLeftPct: 0,
  minGeminiWeeklyLeftPct: 0,
  autoApplyTiers: Object.freeze([]),
  excludeOrigins: Object.freeze([])
});

export function defaultConfig() {
  return {
    hosts: {},
    automations: {},
    policy: {
      hookMode: 'shadow',
      jevEnabled: true,
      preferHeliumWorkers: true,
      heliumMinLeftPct: 15,
      pollIntervalSec: 30,
      modelRedirects: {
        [FABLE]: { target: OPUS_5_6, effort: 'max', reason: 'fable_5_2_retired_use_opus_5_6' }
      },
      pausedModels: [],
      modelConcurrencyCaps: { [OPUS_5_6]: 3, [ASTRA]: 1 },
      localOffloadThreshold: 3,
      autoOffloadEnabled: false,
      defaultPairedHost: null,
      minFreeDiskGib: 10,
      warnFreeDiskGib: 35,
      maxSwapUsedPct: 85,
      minMemoryFreePct: 15,
      maxSwapUsedGib: 16,
      maxConcurrentBrowser: 1,
      abTest: {
        ...abTestDefaults,
        arms: [...abTestDefaults.arms],
        tiers: [...abTestDefaults.tiers],
        lanePrimaryArms: {},
        abLanes: [],
        defaultArm: null
      },
      abExperiments: [],
      repoLocks: [],
      compute: { ...computePolicyDefaults },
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

const feedText = (value) => typeof value === 'string' && Boolean(value.trim()) && !/[\x00-\x1f\x7f]/.test(value);
const feedKey = (value) => typeof value === 'string' && /^[!-~]+$/.test(value);
export const githubFeedProjectPattern = /^github:[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;

export const feedSummarizerDefaults = Object.freeze({
  mode: 'deterministic',
  maxDailyCostUsd: 0.05,
  codexModel: 'gpt-6-luna',
  codexEffort: 'low',
  codexTimeoutMs: 35000,
  minRefreshIntervalMs: 180000
});

function normalizeFeed(feed) {
  keys(feed, [
    'port', 'host', 'collectorPort', 'collectorKey', 'hostLabels', 'extraRepos', 'remoteCollectors',
    'pollIntervalMs', 'maxCommitsPerRepo', 'maxTotalCommits', 'summarizer', 'remotePublish', 'remoteGithubSync', 'repoAliases'
  ]);
  const normalized = {
    port: 4177,
    host: '127.0.0.1',
    collectorPort: 4178,
    hostLabels: {},
    extraRepos: [],
    remoteCollectors: [],
    repoAliases: {},
    pollIntervalMs: 4000,
    maxCommitsPerRepo: 60,
    maxTotalCommits: 250,
    ...feed,
    summarizer: {
      ...feedSummarizerDefaults,
      ...feed.summarizer
    }
  };
  const { hostLabels, extraRepos, remoteCollectors, summarizer, repoAliases } = normalized;
  const projectKey = (key) => githubFeedProjectPattern.test(key) ? key.toLowerCase() : key;
  check(record(repoAliases) && Object.entries(repoAliases).every(([alias, target]) => feedText(alias) && feedText(target)));
  normalized.repoAliases = Object.fromEntries(Object.entries(repoAliases).map(([alias, target]) =>
    [projectKey(alias), projectKey(target)]));
  check(integer(normalized.port, 1, 65535) && integer(normalized.collectorPort, 1, 65535));
  check(feedText(normalized.host) && !/\s|[/\\]/.test(normalized.host));
  if (normalized.collectorKey !== undefined) check(feedKey(normalized.collectorKey));
  check(integer(normalized.pollIntervalMs, 100, 2147483647));
  check(integer(normalized.maxCommitsPerRepo, 1) && integer(normalized.maxTotalCommits, 1));
  check(record(hostLabels) && Object.entries(hostLabels).every(([host, label]) => safeHost(host) && feedText(label)));
  check(Array.isArray(extraRepos) && Array.isArray(remoteCollectors));
  for (const extra of extraRepos) {
    keys(extra, ['path', 'name', 'displayName']);
    check(feedText(extra.path) && [extra.name, extra.displayName].every((v) => v === undefined || feedText(v)));
  }
  const remoteHosts = new Set(['local']);
  normalized.remoteCollectors = remoteCollectors.map((remote) => {
    keys(remote, ['host', 'label', 'url', 'key']);
    check(safeHost(remote.host) && !remoteHosts.has(remote.host) && feedKey(remote.key));
    remoteHosts.add(remote.host);
    check(feedText(remote.url) && (remote.label === undefined || feedText(remote.label)));
    check(URL.canParse(remote.url));
    const url = new URL(remote.url);
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
    const { host, label, key } = remote;
    return { host, ...(label === undefined ? {} : { label }), url: remote.url, key };
  });
  if (feed.summarizer !== undefined) {
    keys(feed.summarizer, [...Object.keys(feedSummarizerDefaults), 'openRouterModel']);
  }
  check(['codex', 'deterministic', 'openrouter'].includes(summarizer.mode) && gib(summarizer.maxDailyCostUsd));
  check(feedText(summarizer.codexModel) && /^[a-z\d][\w./-]*$/i.test(summarizer.codexModel));
  check(feedText(summarizer.codexEffort) && /^[a-z]+$/.test(summarizer.codexEffort));
  check(integer(summarizer.codexTimeoutMs, 1, 2147483647));
  check(integer(summarizer.minRefreshIntervalMs, 0, 2147483647));
  if (summarizer.openRouterModel !== undefined) check(feedText(summarizer.openRouterModel));
  if (feed.remotePublish !== undefined) normalized.remotePublish = normalizeRemotePublish(feed.remotePublish);
  const github = feed.remoteGithubSync;
  if (github !== undefined) keys(github, ['enabled', 'repos', 'pollIntervalMs', 'maxCommitsPerRepo']);
  const { enabled, repos = [], pollIntervalMs = 60000, maxCommitsPerRepo = 30 } = github ?? {};
  check(enabled === undefined || typeof enabled === 'boolean');
  check(Array.isArray(repos) && repos.every((repo) => typeof repo === 'string' && githubFeedProjectPattern.test(repo)));
  check(integer(pollIntervalMs, 1, 2147483647) && integer(maxCommitsPerRepo, 1, 100));
  if (github !== undefined) normalized.remoteGithubSync = {
    ...(enabled !== undefined && { enabled }), repos: [...new Set(repos.map((repo) => repo.toLowerCase()))],
    pollIntervalMs, maxCommitsPerRepo
  };
  return normalized;
}

function normalizeRemotePublish(settings) {
  keys(settings, ['enabled', 'url', 'key', 'publicSafe', 'publicProjects', 'publicHostLabels',
    'heartbeatIntervalMs', 'minPushIntervalMs', 'verifyPublicVisibility', 'visibilityCheckIntervalMs',
    'anonymousVerifyIntervalMs']);
  const normalized = {
    enabled: false, publicSafe: true, publicProjects: [], publicHostLabels: {},
    heartbeatIntervalMs: 30000, minPushIntervalMs: 1000,
    verifyPublicVisibility: settings.publicSafe !== false, visibilityCheckIntervalMs: 60000,
    anonymousVerifyIntervalMs: 600000, ...settings
  };
  const { enabled, publicSafe, publicProjects, publicHostLabels, url, key } = normalized;
  check(typeof enabled === 'boolean' && typeof publicSafe === 'boolean');
  check(typeof normalized.verifyPublicVisibility === 'boolean');
  check(integer(normalized.visibilityCheckIntervalMs, 1, 2147483647));
  check(integer(normalized.anonymousVerifyIntervalMs, 1, 2147483647));
  check(Array.isArray(publicProjects) && publicProjects.every(feedText));
  check(record(publicHostLabels) && Object.values(publicHostLabels).every(feedText));
  check(integer(normalized.heartbeatIntervalMs, 1, 2147483647));
  check(integer(normalized.minPushIntervalMs, 0, 2147483647));
  if (enabled || key !== undefined) check(feedKey(key));
  if (enabled || url !== undefined) {
    check(feedText(url) && URL.canParse(url));
    const target = new URL(url);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
    check((target.protocol === 'https:' || (loopback && target.protocol === 'http:')) &&
      !target.username && !target.password && !target.search && !target.hash);
  }
  return {
    ...normalized,
    publicProjects: publicProjects.map((key) => githubFeedProjectPattern.test(key) ? key.toLowerCase() : key)
  };
}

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

const flag = (value) => typeof value === 'boolean';
const computeHostFields = {
  role: (value) => COMPUTE_ROLES.includes(value),
  maxConcurrentBlender: (value) => integer(value),
  maxConcurrentHeavyCompute: (value) => integer(value),
  maxConcurrentHeavyEval: (value) => integer(value),
  capabilities: (value) =>
    Array.isArray(value) && value.every((tag) => typeof tag === 'string' && /^[a-z\d][a-z\d._-]{0,63}$/i.test(tag)),
  blenderPath: (value) => feedText(value) && value.length <= 1024 && !value.startsWith('-'),
  preferOffloadWorkloads: (value) =>
    Array.isArray(value) && value.every((workload) => COMPUTE_WORKLOADS.includes(workload)),
  exclusiveHeavyWithBrowser: flag,
  minFreeMemoryPctForHeavy: pct,
  maxSwapUsedPctForHeavy: pct,
  maxSwapUsedGibForHeavy: gib,
  minFreeDiskGibForHeavy: gib
};

function normalizeComputePolicy(compute) {
  keys(compute, Object.keys(computePolicyDefaults));
  const normalized = { ...computePolicyDefaults, ...compute };
  const { defaultLeaseTtlMs, ...flags } = normalized;
  check(Object.values(flags).every(flag) && integer(defaultLeaseTtlMs, 1000, MAX_COMPUTE_LEASE_TTL_MS));
  return normalized;
}

export const scorecardDefaults = Object.freeze({
  windowDays: 30,
  reworkWindowHours: 72,
  minSamples: 5,
  routingWeight: 0.2,
  routingEnabled: true,
  repos: [],
  qaReportSources: []
});

function normalizeScorecard(scorecard) {
  keys(scorecard, Object.keys(scorecardDefaults));
  const normalized = {
    ...scorecardDefaults,
    ...scorecard,
    repos: scorecard.repos ?? [],
    qaReportSources: scorecard.qaReportSources ?? []
  };
  check(integer(normalized.windowDays, 1, 180));
  check(integer(normalized.reworkWindowHours, 1, 720));
  check(integer(normalized.minSamples, 1, 100));
  check(Number.isFinite(normalized.routingWeight) && normalized.routingWeight >= 0 && normalized.routingWeight <= 0.5);
  check(typeof normalized.routingEnabled === 'boolean');
  check(Array.isArray(normalized.repos) && Array.isArray(normalized.qaReportSources));
  normalized.repos = normalized.repos.map((entry) => {
    keys(entry, ['name', 'path']);
    check(feedText(entry.path) && (entry.name === undefined || feedText(entry.name)));
    return entry.name === undefined ? { path: entry.path } : { name: entry.name, path: entry.path };
  });
  normalized.qaReportSources = normalized.qaReportSources.map((source) => {
    keys(source, ['repo', 'dir', 'pattern']);
    check(
      feedText(source.dir) &&
      (source.repo === undefined || feedText(source.repo)) &&
      (source.pattern === undefined || feedText(source.pattern))
    );
    return {
      ...(source.repo === undefined ? {} : { repo: source.repo }),
      dir: source.dir,
      ...(source.pattern === undefined ? {} : { pattern: source.pattern })
    };
  });
  return normalized;
}

function normalizeAbTest(abTest, { includeExtras = false } = {}) {
  const extraKeys = Object.keys(abExperimentExtraDefaults);
  keys(abTest, [...Object.keys(abTestDefaults), ...extraKeys]);
  const hasExplicitExtra = includeExtras || extraKeys.some((key) => Object.hasOwn(abTest, key));
  const normalized = {
    ...abTestDefaults,
    arms: [...abTestDefaults.arms],
    tiers: [...abTestDefaults.tiers],
    lanePrimaryArms: {},
    abLanes: [],
    defaultArm: null,
    ...(hasExplicitExtra
      ? {
          minClaudeWeeklyLeftPct: 0,
          minGeminiWeeklyLeftPct: 0,
          autoApplyTiers: [],
          excludeOrigins: undefined
        }
      : {}),
    ...abTest
  };
  const canonicalArm = (spec) => {
    check(typeof spec === 'string');
    const resolved = resolveOverride(spec);
    check(resolved !== null);
    return resolved.effort === null ? resolved.id : `${resolved.id}:${resolved.effort}`;
  };
  const normalizeLaneSlug = (value) => {
    check(typeof value === 'string');
    const trimmed = value.trim();
    check(trimmed.length >= 1 && trimmed.length <= 48 && /^[a-z\d][a-z\d_-]*$/i.test(trimmed));
    const lower = trimmed.toLowerCase();
    check(!Object.hasOwn(Object.prototype, lower));
    return lower;
  };
  check(typeof normalized.enabled === 'boolean');
  check(safeName(normalized.id));
  check(normalized.strategy === 'alternate');
  check(
    Number.isFinite(normalized.maxCodexWeeklyUsedPct) &&
      normalized.maxCodexWeeklyUsedPct >= 10 &&
      normalized.maxCodexWeeklyUsedPct <= 90
  );
  check(
    Number.isFinite(normalized.minFableWeeklyLeftPct) &&
      normalized.minFableWeeklyLeftPct >= 0 &&
      normalized.minFableWeeklyLeftPct <= 100
  );
  check(Array.isArray(normalized.arms) && normalized.arms.length >= 2);
  const seenArms = new Set();
  normalized.arms = normalized.arms.map((spec) => {
    const canonical = canonicalArm(spec);
    check(!seenArms.has(canonical));
    seenArms.add(canonical);
    return canonical;
  });
  check(Array.isArray(normalized.tiers) && normalized.tiers.length >= 1);
  const seenTiers = new Set();
  normalized.tiers = normalized.tiers.map((tier) => {
    check(typeof tier === 'string' && KNOWN_AB_TIERS.includes(tier) && !seenTiers.has(tier));
    seenTiers.add(tier);
    return tier;
  });
  check(record(normalized.lanePrimaryArms));
  const lanePrimaryArms = {};
  for (const [rawLane, rawSpec] of Object.entries(normalized.lanePrimaryArms)) {
    const slug = normalizeLaneSlug(rawLane);
    check(!Object.hasOwn(lanePrimaryArms, slug));
    lanePrimaryArms[slug] = canonicalArm(rawSpec);
  }
  normalized.lanePrimaryArms = lanePrimaryArms;
  check(Array.isArray(normalized.abLanes));
  const seenLanes = new Set();
  normalized.abLanes = normalized.abLanes.map((rawLane) => {
    const slug = normalizeLaneSlug(rawLane);
    check(!seenLanes.has(slug));
    seenLanes.add(slug);
    return slug;
  });
  if (normalized.defaultArm !== null) {
    normalized.defaultArm = canonicalArm(normalized.defaultArm);
  }
  if (hasExplicitExtra) {
    check(
      Number.isFinite(normalized.minClaudeWeeklyLeftPct) &&
        normalized.minClaudeWeeklyLeftPct >= 0 &&
        normalized.minClaudeWeeklyLeftPct <= 100
    );
    check(
      Number.isFinite(normalized.minGeminiWeeklyLeftPct) &&
        normalized.minGeminiWeeklyLeftPct >= 0 &&
        normalized.minGeminiWeeklyLeftPct <= 100
    );
    check(Array.isArray(normalized.autoApplyTiers));
    const seenAutoTiers = new Set();
    normalized.autoApplyTiers = normalized.autoApplyTiers.map((tier) => {
      check(typeof tier === 'string' && KNOWN_AB_TIERS.includes(tier) && !seenAutoTiers.has(tier));
      seenAutoTiers.add(tier);
      return tier;
    });
    if (normalized.excludeOrigins === undefined) {
      normalized.excludeOrigins = normalized.autoApplyTiers.length > 0 ? ['qa'] : [];
    } else {
      check(Array.isArray(normalized.excludeOrigins));
      const seenOrigins = new Set();
      normalized.excludeOrigins = normalized.excludeOrigins.map((origin) => {
        check(typeof origin === 'string');
        const trimmed = origin.trim();
        check(trimmed.length >= 1 && trimmed.length <= 32 && /^[a-z\d][a-z\d_-]*$/i.test(trimmed));
        const lower = trimmed.toLowerCase();
        check(!seenOrigins.has(lower));
        seenOrigins.add(lower);
        return lower;
      });
    }
  }
  return normalized;
}

const REPO_LOCK_KEYS = [
  'id',
  'enabled',
  'matchRepos',
  'matchPathPrefixes',
  'allowedModels',
  'defaultModel',
  'defaultEffort',
  'denyProviders',
  'denyModelPatterns',
  'bypassAbExperiments',
  'bypassScriptTier',
  'deferWhenUnavailable',
  'reason'
];

function normalizeRepoLock(entry) {
  keys(entry, REPO_LOCK_KEYS);
  check(typeof entry.id === 'string' && /^[a-z\d][a-z\d._-]{0,79}$/i.test(entry.id.trim()));
  const id = entry.id.trim();
  const enabled = entry.enabled === undefined ? true : entry.enabled;
  check(typeof enabled === 'boolean');

  check(Array.isArray(entry.matchRepos) && entry.matchRepos.length > 0);
  const matchRepos = [...new Set(entry.matchRepos.map((value) => {
    check(feedText(value));
    return value.trim();
  }))];

  const rawPrefixes = entry.matchPathPrefixes ?? [];
  check(Array.isArray(rawPrefixes));
  const matchPathPrefixes = [...new Set(rawPrefixes.map((value) => {
    check(feedText(value));
    return value.trim();
  }))];

  const rawAllowed = entry.allowedModels ?? [];
  check(Array.isArray(rawAllowed));
  const allowedModels = [...new Set(rawAllowed.map((value) => {
    check(typeof value === 'string');
    const trimmed = value.trim();
    check(model(trimmed));
    return trimmed;
  }))];

  const rawDenyProviders = entry.denyProviders ?? [];
  check(Array.isArray(rawDenyProviders));
  const denyProviders = [...new Set(rawDenyProviders.map((value) => {
    check(typeof value === 'string');
    const lower = value.trim().toLowerCase();
    check(/^[a-z\d][a-z\d_-]{0,63}$/.test(lower));
    return lower;
  }))];

  const rawDenyPatterns = entry.denyModelPatterns ?? [];
  check(Array.isArray(rawDenyPatterns));
  const denyModelPatterns = [...new Set(rawDenyPatterns.map((value) => {
    check(feedText(value));
    return value.trim();
  }))];

  check(allowedModels.length > 0 || denyProviders.length > 0 || denyModelPatterns.length > 0);

  let defaultModel = entry.defaultModel ?? null;
  if (defaultModel !== null) {
    check(typeof defaultModel === 'string');
    defaultModel = defaultModel.trim();
    check(model(defaultModel));
    if (allowedModels.length > 0) check(allowedModels.includes(defaultModel));
    check(!isModelDeniedByLock({ enabled: true, denyProviders, denyModelPatterns }, defaultModel));
  }

  let defaultEffort = entry.defaultEffort ?? null;
  if (defaultEffort !== null) {
    check(typeof defaultEffort === 'string');
    defaultEffort = defaultEffort.trim().toLowerCase();
    check(/^[a-z]+$/.test(defaultEffort));
    if (defaultModel !== null) check(MODEL_POLICY[defaultModel].efforts.includes(defaultEffort));
  }

  const bypassAbExperiments = entry.bypassAbExperiments === undefined
    ? allowedModels.length > 0
    : entry.bypassAbExperiments;
  check(typeof bypassAbExperiments === 'boolean');

  const bypassScriptTier = entry.bypassScriptTier === undefined ? false : entry.bypassScriptTier;
  check(typeof bypassScriptTier === 'boolean');

  const deferWhenUnavailable = entry.deferWhenUnavailable === undefined ? true : entry.deferWhenUnavailable;
  check(typeof deferWhenUnavailable === 'boolean');

  let reason = entry.reason === undefined ? 'repo_policy_lock' : entry.reason;
  check(feedText(reason) && reason.trim().length <= 128);
  reason = reason.trim();

  return {
    id,
    enabled,
    matchRepos,
    matchPathPrefixes,
    allowedModels,
    defaultModel,
    defaultEffort,
    denyProviders,
    denyModelPatterns,
    bypassAbExperiments,
    bypassScriptTier,
    deferWhenUnavailable,
    reason
  };
}

export function normalizeConfig(config = {}, { migrate = false } = {}) {
  keys(config, ['hosts', 'automations', 'policy', 'feed', 'scorecard']);
  const defaults = defaultConfig();
  if (config.policy !== undefined) keys(config.policy, Object.keys(defaults.policy));
  const { hosts = {}, automations = {} } = config;
  const policy = { ...defaults.policy, ...config.policy };
  check(record(hosts) && record(automations));
  for (const [name, host] of Object.entries(hosts)) {
    keys(host, ['maxConcurrent', 'autoOffload', 'opencodeAvailable', 'expressReserveSlots', 'repos', 'retiredRepoIds', ...Object.keys(HEALTH_LIMITS), ...Object.keys(computeHostFields)]);
    for (const [key, valid] of Object.entries(computeHostFields)) check(host[key] === undefined || valid(host[key]));
    for (const [key, valid] of Object.entries(HEALTH_LIMITS)) check(host[key] === undefined || valid(host[key]));
    check(safeHost(name) && integer(host.maxConcurrent));
    check(host.expressReserveSlots === undefined || integer(host.expressReserveSlots, 0, Math.max(0, host.maxConcurrent - 1)));
    check(host.autoOffload === undefined || typeof host.autoOffload === 'boolean');
    check(host.opencodeAvailable === undefined || typeof host.opencodeAvailable === 'boolean');
    if (host.repos !== undefined)
      check(record(host.repos) && Object.entries(host.repos).every(([a, b]) => repo(a) && repo(b)));
    if (host.retiredRepoIds !== undefined) check(Array.isArray(host.retiredRepoIds) && host.retiredRepoIds.every(repo));
  }
  for (const [key, valid] of Object.entries(HEALTH_LIMITS)) check(valid(policy[key]));
  check(['shadow', 'enforce', 'off'].includes(policy.hookMode));
  check(typeof policy.jevEnabled === 'boolean' && typeof policy.autoOffloadEnabled === 'boolean');
  check(typeof policy.preferHeliumWorkers === 'boolean' && pct(policy.heliumMinLeftPct));
  check(integer(policy.localOffloadThreshold, 1, 20) && integer(policy.pollIntervalSec, 10, 300));
  check(
    policy.defaultPairedHost === null || (safeHost(policy.defaultPairedHost) && policy.defaultPairedHost !== 'local')
  );
  check(Array.isArray(policy.pausedModels) && policy.pausedModels.every(model));
  check(record(policy.modelRedirects) && record(policy.modelConcurrencyCaps) && record(policy.allowlistedOverrides));
  policy.compute = normalizeComputePolicy(policy.compute);
  policy.abTest = normalizeAbTest(policy.abTest);
  check(Array.isArray(policy.abExperiments));
  const seenAbIds = new Set();
  policy.abExperiments = policy.abExperiments.map((entry) => {
    const normalizedEntry = normalizeAbTest(entry, { includeExtras: true });
    check(!seenAbIds.has(normalizedEntry.id));
    seenAbIds.add(normalizedEntry.id);
    return normalizedEntry;
  });
  check(Array.isArray(policy.repoLocks));
  const seenRepoLockIds = new Set();
  policy.repoLocks = policy.repoLocks.map((entry) => {
    const normalizedEntry = normalizeRepoLock(entry);
    check(!seenRepoLockIds.has(normalizedEntry.id));
    seenRepoLockIds.add(normalizedEntry.id);
    return normalizedEntry;
  });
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
  return {
    hosts, automations, policy,
    ...(config.feed === undefined ? {} : { feed: normalizeFeed(config.feed) }),
    ...(config.scorecard === undefined ? {} : { scorecard: normalizeScorecard(config.scorecard) })
  };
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
