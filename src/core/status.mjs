import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { normalizeConfig, readConfig, runtimePaths, safeHost } from './config.mjs';
import { MODEL_POLICY } from './catalog.mjs';
import {
  activeBrowserCount,
  activeHostCount,
  createOrcaReaders,
  modelCounts,
  normalizeInventory,
  pruneLeases,
  readGovernorState
} from './fleet.mjs';
import { healthReason, hostLimits } from './health.mjs';
import { hasCredential } from './privacy.mjs';
import { evaluateQuotas } from './quotas.mjs';

function recent(file, env) {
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
      .slice(-40)
      .reverse()
      .flatMap((line) => {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          return [];
        }
        if (!row || !Number.isFinite(Date.parse(row.timestamp))) return [];
        const word = (value) =>
          typeof value === 'string' && /^[a-z_0-9-]{1,80}$/i.test(value) && !hasCredential(value, env) ? value : null;
        const model = row.selected?.id;
        return [
          {
            timestamp: new Date(row.timestamp).toISOString(),
            mode: word(row.mode),
            tier: word(row.tier),
            host: safeHost(row.host) && !hasCredential(row.host, env) ? row.host : null,
            action: word(row.finalAction),
            reason: word(row.reason),
            model: Object.hasOwn(MODEL_POLICY, model) ? model : null,
            jevLatencyMs: Number.isFinite(row.jevLatencyMs) ? row.jevLatencyMs : null,
            jevCostUsd: row.jevCalled && Number.isFinite(row.jevCostUsd) ? row.jevCostUsd : null
          }
        ];
      });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function status(dependencies = {}) {
  const { env = process.env, now = Date.now } = dependencies;
  const config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
  const { stateFile, logFile } = runtimePaths({}, env);
  const { readWorkers, readWorktreeChats, readQuotas, readHealth, canonicalHost } = {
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
  const hosts = {};
  for (const name of new Set(['local', ...Object.keys(config.hosts)])) {
    const host = config.hosts[name];
    const available =
      !missing.includes(canonicalHost(name)) && (name === 'local' || !missing.includes('paired-environments'));
    let rates;
    if (available || name === 'local') {
      try {
        rates = await readQuotas(name);
      } catch {
        /* Surface a missing quota explicitly. */
      }
    }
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
    const diskWarning =
      reason !== 'host_low_disk' && Number.isFinite(health?.freeDiskGib) && health.freeDiskGib < limits.warnFreeDiskGib;
    hosts[name] = {
      active: activeHostCount(name, workers.rows, chats.rows, leases, canonicalHost),
      maxConcurrent: host?.maxConcurrent ?? null,
      activeBrowser: activeBrowserCount(name, leases, canonicalHost),
      ...limits,
      health,
      healthReason: reason,
      healthWarning: diskWarning ? 'host_low_disk' : null,
      available,
      autoOffload: host?.autoOffload ?? false,
      quotas: evaluateQuotas(rates ?? {}, now())
    };
  }
  const {
    modelRedirects,
    pausedModels,
    modelConcurrencyCaps,
    hookMode,
    autoOffloadEnabled,
    defaultPairedHost,
    jevEnabled,
    localOffloadThreshold
  } = config.policy;
  return {
    refreshedAt: now(),
    hosts,
    modelCounts: modelCounts(workers.rows, chats.rows, leases, canonicalHost),
    policy: {
      hookMode,
      jevEnabled,
      pausedModels,
      modelConcurrencyCaps,
      autoOffloadEnabled,
      defaultPairedHost,
      localOffloadThreshold,
      modelRedirects: Object.fromEntries(
        Object.entries(modelRedirects).map(([id, { target, effort }]) => [id, effort ? { target, effort } : { target }])
      )
    },
    decisions: recent(logFile, env)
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
