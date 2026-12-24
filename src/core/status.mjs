import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { expressReserveSlots, normalizeConfig, readConfig, runtimePaths, safeHost } from './config.mjs';
import { MODEL_POLICY } from './catalog.mjs';
import {
  activeBotChatCount,
  activeBrowserCount,
  activeHostCount,
  createOrcaReaders,
  modelCounts,
  normalizeInventory,
  opencodeOnHost,
  pruneLeases,
  readGovernorState
} from './fleet.mjs';
import { readCooldowns } from './cooldowns.mjs';
import { evaluateHostCompute, readComputeLeases, summarizeHostCompute } from './compute.mjs';
import { healthReason, healthWarning, hostLimits } from './health.mjs';
import { getAbStatus, getAllAbStatuses } from './ab-test.mjs';
import { hasCredential, hostRef } from './privacy.mjs';
import { evaluateQuotas, syncCrossHostQuotas } from './quotas.mjs';

const recentDecisionLimit = 40;

function recent(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 128 * 1024));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail
      .toString()
      .trim()
      .split('\n')
      .slice(-recentDecisionLimit)
      .reverse()
      .flatMap((line) => {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          return [];
        }
        if (!row || !Number.isFinite(Date.parse(row.timestamp))) return [];
        return [row];
      });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function displayedDecisions(rows, env) {
  const word = (value) =>
    typeof value === 'string' && /^[a-z_0-9-]{1,80}$/i.test(value) && !hasCredential(value, env) ? value : null;
  return rows.map((row) => {
    const model = row.model ?? row.selected?.id;
    return {
      timestamp: new Date(row.timestamp).toISOString(),
      mode: word(row.mode === 'hook' ? row.hookMode ?? row.mode : row.mode),
      tier: word(row.tier),
      host: safeHost(row.host) && !hasCredential(row.host, env) ? row.host : null,
      action: word(row.action ?? row.finalAction),
      reason: word(row.reason),
      model: Object.hasOwn(MODEL_POLICY, model) ? model : null,
      jevLatencyMs: Number.isFinite(row.jevLatencyMs) ? row.jevLatencyMs : null,
      jevCostUsd: row.jevCalled && Number.isFinite(row.jevCostUsd) ? row.jevCostUsd : null
    };
  });
}

function offloadCounts(rows) {
  const counts = { decisionLimit: recentDecisionLimit, decisionsRead: rows.length, local: 0, remote: 0, autoOffloaded: 0 };
  for (const row of rows) {
    if (
      (row.action ?? row.finalAction) !== 'launched' ||
      row.launchExecuted !== true ||
      ['dry-run', 'manual-dry-run'].includes(row.mode)
    ) continue;
    if (row.host === 'local') counts.local++;
    else if (safeHost(row.host)) {
      counts.remote++;
      if (row.autoOffloaded === true) counts.autoOffloaded++;
    }
  }
  return counts;
}

async function fleetSnapshot(dependencies, includeQuotas) {
  const { env = process.env, now = Date.now } = dependencies;
  const config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
  const { dir, stateFile, logFile, computeLeaseFile } = runtimePaths({}, env);
  const cooldowns = dependencies.cooldowns ?? (includeQuotas ? readCooldowns({ stateDir: dir, env, now }) : []);
  const { readWorkers, readWorktreeChats, readQuotas, readHealth, readCompute, canonicalHost } = {
    ...createOrcaReaders({ ...dependencies, config }),
    ...dependencies
  };
  const [workerRead, chatRead] = await Promise.allSettled([
    Promise.resolve().then(() => readWorkers()),
    Promise.resolve().then(() => readWorktreeChats())
  ]);
  const workers = normalizeInventory(workerRead.value, 'workers');
  const chats = normalizeInventory(chatRead.value, 'worktrees');
  const missing = [...new Set([...workers.unavailableHosts, ...chats.unavailableHosts].map(canonicalHost))];
  const leases = pruneLeases(readGovernorState(stateFile), workers.rows, now(), chats.rows, missing, canonicalHost);
  const computeLeases = includeQuotas ? readComputeLeases(computeLeaseFile, { now }) : [];
  const hosts = {};
  const ratesByHost = {};
  for (const name of new Set(['local', ...Object.keys(config.hosts)])) {
    const host = config.hosts[name];
    const available =
      !missing.includes(canonicalHost(name)) && (name === 'local' || !missing.includes('paired-environments'));
    let rates;
    if (name === 'local' ? includeQuotas : available && !dependencies.dryRun) {
      try {
        rates = await readQuotas(name);
      } catch {
        /* Surface a missing quota explicitly. */
      }
    }
    ratesByHost[name] = rates ?? {};
    let health = null;
    if (available || name === 'local') {
      try {
        health = (await readHealth(name)) ?? null;
      } catch {
        /* Unknown health stays null. */
      }
    }
    const limits = hostLimits(config, name);
    const reason = healthReason(health, limits);
    const active = activeHostCount(name, workers.rows, chats.rows, leases, canonicalHost);
    const reserve = expressReserveSlots(config.hosts, name);
    const activeBrowser = activeBrowserCount(name, leases, canonicalHost);
    let compute = null;
    if (includeQuotas) {
      try {
        compute = available || name === 'local' ? ((await readCompute(name)) ?? null) : null;
      } catch {
        /* Unknown compute telemetry stays null. */
      }
    }
    hosts[name] = {
      active,
      activeBotChats: activeBotChatCount(name, chats.rows, canonicalHost),
      expressReserveSlots: reserve,
      expressSlotsRemaining:
        reserve > 0 && host?.maxConcurrent != null ? Math.min(reserve, Math.max(0, host.maxConcurrent - active)) : 0,
      activeLeases: leases.filter((lease) => canonicalHost(lease.host ?? 'local') === canonicalHost(name)).length,
      maxConcurrent: host?.maxConcurrent ?? null,
      activeBrowser,
      ...limits,
      health,
      healthReason: reason,
      healthWarning: healthWarning(health, limits),
      available,
      autoOffload: host?.autoOffload ?? false,
      ...(includeQuotas ? { compute: summarizeHostCompute(evaluateHostCompute(
        name, host, { available, health, compute, activeBrowser }, computeLeases, config.policy
      )) } : {}),
      ...(includeQuotas ? { quotas: evaluateQuotas(rates ?? {}, now(), {
        host: name,
        cooldowns,
        opencodeAvailable: available && opencodeOnHost(name, { ...dependencies, config, env })
      }) } : {})
    };
  }
  if (includeQuotas) syncCrossHostQuotas(hosts, ratesByHost, now());
  return { config, hosts, workers, chats, leases, canonicalHost, cooldowns, rows: recent(logFile), refreshedAt: now() };
}

export async function status(dependencies = {}) {
  const { config, hosts, workers, chats, leases, canonicalHost, cooldowns, rows, refreshedAt } =
    await fleetSnapshot(dependencies, true);
  const {
    modelRedirects,
    pausedModels,
    modelConcurrencyCaps,
    hookMode,
    autoOffloadEnabled,
    defaultPairedHost,
    jevEnabled,
    preferHeliumWorkers,
    heliumMinLeftPct,
    localOffloadThreshold,
    abTest,
    abExperiments
  } = config.policy;
  const env = dependencies.env ?? process.env;
  const abSummary = getAbStatus({ config, env });
  const abExperimentSummaries = getAllAbStatuses({ config, env });
  return {
    refreshedAt,
    hosts,
    activeLeases: leases.length,
    cooldowns,
    recentOffloads: offloadCounts(rows),
    modelCounts: modelCounts(workers.rows, chats.rows, leases, canonicalHost),
    abTest: {
      enabled: abSummary.enabled,
      id: abSummary.id,
      arms: abSummary.arms,
      tiers: abSummary.tiers,
      strategy: abSummary.strategy,
      lanePrimaryArms: abSummary.lanePrimaryArms,
      abLanes: abSummary.abLanes,
      defaultArm: abSummary.defaultArm,
      counts: abSummary.counts,
      abCounts: abSummary.abCounts,
      totalLaunches: abSummary.totalLaunches,
      abLaunches: abSummary.abLaunches,
      lastArm: abSummary.lastArm,
      nextArm: abSummary.nextArm,
      maxCodexWeeklyUsedPct: abSummary.maxCodexWeeklyUsedPct,
      minFableWeeklyLeftPct: abSummary.minFableWeeklyLeftPct,
      minClaudeWeeklyLeftPct: abSummary.minClaudeWeeklyLeftPct,
      minGeminiWeeklyLeftPct: abSummary.minGeminiWeeklyLeftPct,
      autoApplyTiers: abSummary.autoApplyTiers,
      excludeOrigins: abSummary.excludeOrigins
    },
    ...(abExperiments.length ? { abExperiments: abExperimentSummaries } : {}),
    policy: {
      hookMode,
      jevEnabled,
      preferHeliumWorkers,
      heliumMinLeftPct,
      pausedModels,
      modelConcurrencyCaps,
      autoOffloadEnabled,
      defaultPairedHost,
      localOffloadThreshold,
      abTest,
      abExperiments,
      modelRedirects: Object.fromEntries(
        Object.entries(modelRedirects).map(([id, { target, effort }]) => [id, effort ? { target, effort } : { target }])
      )
    },
    decisions: displayedDecisions(rows, env)
  };
}

export async function capacity(dependencies = {}) {
  const { hosts, leases, rows, refreshedAt } = await fleetSnapshot(dependencies, false);
  const slots = (active, limit, available) => ({
    active,
    limit,
    remaining: available && limit !== null ? Math.max(0, limit - active) : null
  });
  const measurement = (value, max = Infinity) =>
    Number.isFinite(value) && value >= 0 && value <= max ? value : null;
  const capacityHosts = Object.entries(hosts).map(([name, host]) => {
    const freeDiskGib = measurement(host.health?.freeDiskGib);
    const swapUsedPct = measurement(host.health?.swapUsedPct, 100);
    const swapUsedGib = measurement(host.health?.swapUsedGib);
    const memoryFreePct = measurement(host.health?.memoryFreePct, 100);
    const totalMemoryGib = measurement(host.health?.totalMemoryGib);
    const freeMemoryGib = measurement(host.health?.freeMemoryGib, totalMemoryGib ?? Infinity);
    const guardReadings = host.health?.platform === 'darwin'
      ? memoryFreePct !== null && (host.maxSwapUsedGib === null || swapUsedGib !== null)
      : swapUsedPct !== null;
    const known = host.available && freeDiskGib !== null && guardReadings;
    const healthStatus = host.healthReason ? 'unhealthy' : host.healthWarning ? 'warning' : known ? 'healthy' : 'unknown';
    return [hostRef(name), {
      available: host.available,
      workerSlots: slots(host.active, host.maxConcurrent, host.available),
      browserSlots: slots(host.activeBrowser, host.maxConcurrentBrowser, host.available),
      activeLeases: host.activeLeases,
      activeBotChats: host.activeBotChats,
      expressSlots: { reserved: host.expressReserveSlots, remaining: host.expressSlotsRemaining },
      health: {
        status: healthStatus,
        reason: host.healthReason ?? host.healthWarning,
        freeDiskGib,
        swapUsedPct,
        swapUsedGib,
        memoryFreePct,
        freeMemoryGib,
        totalMemoryGib
      }
    }];
  });
  return {
    refreshedAt,
    hosts: Object.fromEntries(capacityHosts),
    activeLeases: leases.length,
    recentOffloads: offloadCounts(rows)
  };
}

export function savingsSummary(report) {
  const usage = report.actualConsumption;
  const models = {};
  for (const item of usage.governedProduction) {
    const name = item.provider + '/' + item.model;
    models[name] = (models[name] ?? 0) + item.completedTasks;
  }
  return {
    coverage: report.coverage.postCutoverProductionCoveragePct,
    jev: usage.preventedAndNonCompleted.jevOverheadTotal.live,
    models,
    groups: usage.governedProduction,
    gaps: report.coverageGaps
  };
}
