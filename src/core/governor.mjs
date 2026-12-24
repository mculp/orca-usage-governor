import { askWorker } from './bridge.mjs';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { COMPUTE_WORKLOADS, computeHostSettings, expressReserveSlots, normalizeConfig, readConfig, runtimePaths, record, safeHost } from './config.mjs';
import { localCredentials, sanitizeTaskSummary, hasCredential } from './privacy.mjs';
import {
  FABLE,
  ASTRA,
  HELIUM,
  CURSOR_HELIUM,
  NEON,
  HYDROGEN,
  SONNET,
  SONNET_5_6,
  DEEPSEEK_FREE,
  SOL,
  OPUS,
  OPUS_5_6,
  CURSOR,
  LUNA,
  MODEL_POLICY,
  canonicalModel,
  modelCap,
  paused,
  resolveOverride,
  retired,
  routeModel,
  tuple
} from './catalog.mjs';
import { cooldownReason, readCooldowns } from './cooldowns.mjs';
import { askJev, NO_JEV, localTier, isUnsafeJevResponse } from './jev.mjs';
import {
  browserBlockedByCompute,
  classifyComputeWorkload,
  COMPUTE_RETRY_AFTER_SEC,
  endedReservations,
  evaluateHostCompute,
  readComputeLeases,
  selectComputeHost
} from './compute.mjs';
import { healthReason, healthWarning, hostLimits } from './health.mjs';
import { evaluateQuotas, needsPeerQuotaSync, syncCrossHostQuotas } from './quotas.mjs';
import { chooseAbArm, resolveAbExperiment, sanitizeAbSlug } from './ab-test.mjs';
import { buildJevQualityHint, lookupScorecardMultiplier, readScorecardCache } from './scorecard.mjs';
import { isModelDeniedByLock, matchRepoLock, repoLockSummary } from './repo-locks.mjs';
import { resolveLaunchCaller } from '../feed/orca-db.js';
import { sanitizeOverrideReason } from '../provenance.js';
import {
  activeBrowserCount,
  activeHostCount,
  callerIdentity,
  chatStatus,
  createOrcaReaders,
  governedCallerReason,
  handleHashes,
  isActiveChat,
  isActiveChatAgent,
  isActiveWorker,
  isLeasedCaller,
  matchingWorker,
  modelCounts,
  PRIORITIES,
  normalizeInventory,
  opencodeOnHost,
  pruneLeases,
  readGovernorState,
  recursionBlocked,
  safeDispatch,
  taskIdentity,
  worktreeAgentHashes,
  workspaceRepoId
} from './fleet.mjs';

export * from './fleet.mjs';
export * from './health.mjs';
export * from './jev.mjs';
export * from './privacy.mjs';
export { evaluateQuotas, resolveOverride, runtimePaths };

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const newTree = (request) => ['new-child', 'new-top-level'].includes(request.worktree);

function preferences(tier, heavyCoding) {
  const code = [
    tuple(HELIUM, 'high'),
    tuple(OPUS_5_6, 'high'),
    tuple(SOL, 'xhigh'),
    tuple(NEON, 'high'),
    tuple(SONNET_5_6, 'medium'),
    tuple(OPUS, 'medium'),
    tuple(CURSOR_HELIUM, 'high')
  ];
  const light = [
    tuple(HELIUM, 'high'),
    tuple(SONNET_5_6, 'medium'),
    tuple(HYDROGEN, 'high'),
    tuple(SONNET, 'medium'),
    tuple(CURSOR_HELIUM, 'high')
  ];
  const cursor = [tuple(CURSOR)];
  if (tier === 'fable_complex') return [[tuple(OPUS_5_6, 'max'), tuple(ASTRA, 'max')]];
  if (tier === 'neon_coord') {
    return [
      [
        tuple(HELIUM, 'high'),
        tuple(NEON, 'high'),
        tuple(OPUS_5_6, 'high'),
        tuple(SOL, 'xhigh'),
        tuple(CURSOR_HELIUM, 'high')
      ],
      cursor
    ];
  }
  if (tier === 'fast_inference') {
    return [
      [tuple(DEEPSEEK_FREE)],
      [tuple(HELIUM, 'high')],
      [tuple(SONNET_5_6, 'medium'), tuple(SONNET, 'medium')],
      [tuple(HYDROGEN, 'high')],
      [tuple(LUNA, 'medium')]
    ];
  }
  if (heavyCoding >= 0.6) {
    return [
      code,
      [tuple(SONNET_5_6, 'high'), tuple(SONNET, 'high')],
      [tuple(HYDROGEN, 'high')],
      [tuple(LUNA, 'high')],
      cursor
    ];
  }
  return [light, code.slice(1), [tuple(LUNA, 'medium')], cursor];
}

function selectModels(
  quotas,
  groups,
  { policy, counts, count, unavailable, scorecard = null, tierGroup = null, allowScorecard = true, allowHeliumFirst = true, allowRetired = false, ignorePaidPace = false, cooldowns = [] }
) {
  const choices = groups.flat();
  const candidates = Object.entries(MODEL_POLICY)
    .map(([id, { pool }]) => {
      const pick = choices.find((choice) => choice.id === id) ?? tuple(id);
      const candidate = { ...pick, ...quotas[pool], pool };
      const cap = modelCap(id, policy);
      const active = counts[canonicalModel(id)] ?? 0;
      const cooling = cooldowns.find((row) => row.kind === 'model' && row.target === canonicalModel(id));
      const reason =
        policy.modelRedirects[id] || policy.modelRedirects[canonicalModel(id)]
          ? 'model_redirected'
          : paused(id, policy)
            ? 'model_paused'
            : !allowRetired && retired(id)
              ? 'model_retired'
              : cooling
                ? cooldownReason('model', cooling)
                : cap !== undefined && active >= cap
              ? 'model_concurrency_cap'
              : cap !== undefined && unavailable.length
                ? 'cross_host_state_unavailable'
                : null;
      if (reason) return { ...candidate, eligible: false, reason, safeParallelCapacity: 0, runwayPctPerDay: -1 };
      if (cap !== undefined) candidate.safeParallelCapacity = Math.min(candidate.safeParallelCapacity, cap - active);
      return candidate;
    })
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.tier - a.tier || b.score - a.score);
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const ordered = groups.map((group) => group.map((choice) => ({
    ...byId.get(choice.id),
    effort: choice.effort
  })));
  const assignments = [];
  const used = new Map();
  const byModel = new Map();
  const canRun = (row) =>
    row.eligible &&
    (used.get(row.pool) ?? 0) < quotas[row.pool].safeParallelCapacity &&
    (byModel.get(canonicalModel(row.id)) ?? 0) < row.safeParallelCapacity;
  const qualityFor = (row) =>
    allowScorecard && scorecard
      ? lookupScorecardMultiplier(scorecard, { tierGroup, modelId: row.id, effort: row.effort })
      : { multiplier: 1, row: null };
  const preferHelium =
    allowHeliumFirst &&
    policy.preferHeliumWorkers !== false &&
    ['code', 'light', 'orchestrator'].includes(tierGroup);
  const heliumMinLeftPct = Number.isFinite(policy.heliumMinLeftPct) ? policy.heliumMinLeftPct : 15;
  const isHeliumPreferred = (row) =>
    preferHelium &&
    row.id === HELIUM &&
    row.effort === 'high' &&
    row.eligible &&
    Number.isFinite(row.effectiveLeftPct) &&
    row.effectiveLeftPct >= heliumMinLeftPct;
  const runway = (row) =>
    (row.runwayPctPerDay * (ignorePaidPace ? 1 : (row.paceMultiplier ?? 1))) / (1 + 0.1 * (used.get(row.pool) ?? 0));
  const poolRank = (row) => runway(row) * qualityFor(row).multiplier;
  for (let lane = 1; lane <= count; lane++) {
    const available = ordered.find((group) => group.some(canRun))?.filter(canRun);
    if (!available) break;
    const protectPaid = (row) =>
      !ignorePaidPace &&
      row.paidUsage && row.weeklyLeftPct !== null && row.weeklyLeftPct < 20 &&
      available.some((peer) => peer.pool !== row.pool && peer.effectiveLeftPct >= 30);
    const [pick] = available.sort(
      (a, b) =>
        Number(isHeliumPreferred(b)) - Number(isHeliumPreferred(a)) ||
        Number(protectPaid(a)) - Number(protectPaid(b)) ||
        poolRank(b) - poolRank(a)
    );
    if (!pick) break;
    const { id, agent, model, effort, pool } = pick;
    const quality = qualityFor(pick);
    const heliumPreferred = isHeliumPreferred(pick);
    used.set(pool, (used.get(pool) ?? 0) + 1);
    byModel.set(canonicalModel(id), (byModel.get(canonicalModel(id)) ?? 0) + 1);
    assignments.push({
      lane,
      id,
      agent,
      model,
      effort,
      heliumPreferred,
      flags: '--agent ' + agent + ' --model ' + model + (effort ? ' --effort ' + effort : ''),
      ...(quality.multiplier !== 1 && quality.row
        ? {
            scorecardAdjustment: {
              modelId: id,
              qualityScore: quality.row.qualityScore,
              cleanFirstPassRatePct: quality.row.cleanFirstPassRatePct,
              commits: quality.row.commits,
              multiplier: quality.multiplier,
              signal: quality.row.routingSignal
            }
          }
        : {})
    });
  }
  return { assignments, candidates };
}

export function pairedHost(config, preferRemote = false) {
  const { policy, hosts } = config;
  if (!policy.autoOffloadEnabled && !preferRemote) return null;
  const name =
    policy.defaultPairedHost ??
    Object.keys(hosts).find(
      (key) => key !== 'local' && (hosts[key].autoOffload || (preferRemote && hosts[key].autoOffload !== false))
    );
  return name && hosts[name] && (preferRemote || hosts[name].autoOffload !== false) ? name : null;
}

function placementError(request) {
  if (request.on === undefined) return null;
  if (!safeHost(request.on) || request.on.toLowerCase() === 'local') return '--on expects a paired server';
  if (!request.selectOnly && (request.worktree ?? (request.retryOfDispatchId ? '' : 'current')) === 'current') {
    return '--on requires a worktree other than current';
  }
  if (request.item !== undefined) return '--on cannot be combined with --item';
  return null;
}

export class InvalidPlacement extends Error {}

export async function governWorkers(request = {}, dependencies = {}) {
  const { env = process.env, now = Date.now, fetch = globalThis.fetch } = dependencies;
  const cwd = request.cwd ?? dependencies.cwd ?? process.cwd();
  const config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
  const { policy, hosts } = config;
  let autoHost =
    !request.on &&
    !request.noAutoOffload &&
    !request.retryOfDispatchId &&
    !request.item &&
    (newTree(request) || request.selectOnly) &&
    pairedHost(config, request.preferRemote);
  const {
    readQuotas,
    readWorkers,
    readWorktreeChats,
    readWorkerIdentity,
    resolveWorkspace,
    resolveRemoteRepo,
    currentRepo,
    canonicalHost,
    readHealth,
    readCompute
  } = {
    ...createOrcaReaders({ ...dependencies, config, env, cwd }),
    ...dependencies
  };
  const host = request.on ?? 'local';
  const priority = PRIORITIES.includes(request.priority) ? request.priority : 'normal';
  const express = priority === 'express';
  const credentials = localCredentials(env);
  const containsCredential = (value) => hasCredential(value, env);
  const { stateFile, computeLeaseFile } = runtimePaths(request, env);
  const isQaLaunch =
    String(request.origin || '').trim().toLowerCase() === 'qa' ||
    String(request.task?.kind || '').trim().toLowerCase() === 'qa';
  const ignoredNeeds3d = isQaLaunch && request.task?.needs3d === true;
  const ignoredAbTest = isQaLaunch && (request.abTest === true || Boolean(request.abExperimentId));
  const effectiveNeeds3d = ignoredNeeds3d ? false : request.task?.needs3d === true;
  const cleared = { ...request.task };
  if (ignoredNeeds3d) cleared.needs3d = false;
  if (Array.isArray(cleared.areas)) cleared.areas = cleared.areas.filter((value) => !containsCredential(value));
  for (const field of ['summary', 'title', 'kind']) {
    if (typeof cleared[field] === 'string') {
      cleared[field] = credentials.reduce((v, key) => v.replaceAll(key, ''), cleared[field]);
      if (hasCredential(cleared[field], env)) cleared[field] = '';
    }
  }
  const cleaned = sanitizeTaskSummary(cleared);
  const summary = credentials
    .reduce((value, credential) => value.replaceAll(credential, ''), cleaned)
    .replace(/\s+/g, ' ')
    .trim();
  const workload = classifyComputeWorkload({
    workload: request.workload,
    needsBlender: request.needsBlender,
    needsBrowser: request.task?.needsBrowser,
    summary,
    origin: request.origin,
    taskKind: request.task?.kind
  });
  const heavyCompute = policy.compute.enabled && workload.isHeavyCompute;
  let identity = taskIdentity(request, cwd, summary);
  const count = positiveInteger(request.count) ? request.count : 1;
  const overrideUsed = request.override !== undefined;
  const base = {
    timestamp: new Date(now()).toISOString(),
    count,
    priority,
    host: safeHost(host) && !containsCredential(host) ? host : null,
    unavailableHosts: [],
    dedupKey: identity.dedupKey,
    summaryHash: identity.summaryHash,
    repoHash: handleHashes(request.repo?.replace(/^id:/, '') ?? workspaceRepoId(request.worktree))[0],
    tier: null,
    ...NO_JEV,
    activeRemoteCount: null,
    activeFableCount: null,
    overrideUsed,
    ...(overrideUsed && {
      callerActor: await resolveLaunchCaller({ env, origin: request.origin, workspaceBots: dependencies.workspaceBots }),
      overrideReason: sanitizeOverrideReason(request.overrideReason, env)
    }),
    browser: request.task?.needsBrowser === true || workload.workload === 'heavy_browser',
    ...(ignoredNeeds3d ? { ignoredNeeds3dReason: 'qa_origin_ignored_needs_3d' } : {}),
    ...(ignoredAbTest ? { ignoredAbTestReason: 'qa_origin_ignored_ab_test' } : {}),
    ...(workload.ignoredKeywordWorkloadReason
      ? { ignoredKeywordWorkloadReason: workload.ignoredKeywordWorkloadReason }
      : {}),
    downgradeReason: null,
    heliumPreferred: false,
    selected: null,
    assignments: [],
    candidates: [],
    launchAllowed: false
  };
  const blocked = (action, reason, fields) => ({ ...base, ...fields, action, reason });
  if (recursionBlocked(env)) return { decision: blocked('recursion_blocked', 'governor_recursion_guard') };
  if (placementError(request) || (request.on && [host, request.worktree, request.repo].some(containsCredential))) {
    return { decision: blocked('invalid_placement', 'invalid_remote_placement') };
  }
  const override = resolveOverride(request.override, policy.allowlistedOverrides);
  if (overrideUsed && !override) return { decision: blocked('invalid_override', 'override_outside_allowlist') };
  if (override) base.overrideRequested = override;
  const routedOverride = override ? routeModel(override, policy) : null;
  let matchedWorkspace = null;
  let resolvedWorktree = request.worktree;
  const resolveRepoLock = (extraRepo) =>
    matchRepoLock(policy, {
      repo: extraRepo ?? request.repo,
      repoId:
        request.repoId ??
        matchedWorkspace?.repoId ??
        matchedWorkspace?.projectId ??
        workspaceRepoId(matchedWorkspace?.worktreeId ?? matchedWorkspace?.id) ??
        workspaceRepoId(resolvedWorktree ?? request.worktree),
      repoName:
        request.repoName ??
        matchedWorkspace?.repoName ??
        matchedWorkspace?.projectName ??
        matchedWorkspace?.name ??
        matchedWorkspace?.displayName,
      worktree: resolvedWorktree ?? request.worktree,
      worktreePath: request.worktreePath ?? matchedWorkspace?.path,
      cwd,
      projectPath: request.projectPath ?? matchedWorkspace?.repoPath ?? matchedWorkspace?.projectPath,
      project: request.project ?? matchedWorkspace?.project
    });
  const overrideDeniedDecision = (lock, currentLeases) => {
    if (!lock || !override) return null;
    const rawDenied = isModelDeniedByLock(lock, override.id, override.agent);
    const routedDenied = routedOverride ? isModelDeniedByLock(lock, routedOverride.id, routedOverride.agent) : false;
    if (!rawDenied && !routedDenied) return null;
    return {
      ...(currentLeases !== undefined ? { leases: currentLeases } : {}),
      decision: blocked('policy_blocked', 'repo_lock_model_denied', {
        repoLock: repoLockSummary(lock, { blocked: true })
      })
    };
  };
  let repoLock = resolveRepoLock();
  if (repoLock) {
    base.repoLock = repoLockSummary(repoLock);
    const denied = overrideDeniedDecision(repoLock);
    if (denied) return denied;
  }
  if (request.on && !Object.hasOwn(hosts, host))
    return { decision: blocked('invalid_placement', 'unknown_paired_host') };

  const caller = callerIdentity(env, request.from);
  let leases;
  try {
    leases = dependencies.leases ?? readGovernorState(stateFile);
  } catch {
    return { decision: blocked('state_unavailable', 'invalid_or_unreadable_lease_state') };
  }
  if (isLeasedCaller(env, leases, request.from)) {
    return { decision: blocked('recursion_blocked', 'governed_worker_identity') };
  }
  if (
    dependencies.leases === undefined &&
    (caller.handles.length || caller.dispatchId || caller.structured) &&
    existsSync(`${stateFile}.lock`)
  ) {
    return { decision: blocked('state_busy', 'governor_launch_in_progress') };
  }

  let workspaceUnavailable = false;
  if (
    (request.agentLaunch && request.worktree === 'current') ||
    /^(?:active$|(?:branch|name|identity|issue):)/.test(request.worktree ?? '')
  ) {
    try {
      const worktree = await resolveWorkspace(request.worktree, host);
      if (typeof worktree !== 'string' || !worktree) throw new Error('Unknown Orca workspace');
      resolvedWorktree = worktree;
      identity = taskIdentity({ ...request, worktree }, cwd, summary);
      base.dedupKey = identity.dedupKey;
    } catch {
      if (!request.on) return { decision: blocked('workspace_unavailable', 'orca_worktree_unresolved') };
      workspaceUnavailable = true;
    }
  }

  let computeLeases = [];
  if (policy.compute.enabled) {
    try {
      computeLeases = dependencies.computeLeases ?? readComputeLeases(computeLeaseFile, { now });
    } catch {
      return { decision: blocked('state_unavailable', 'invalid_or_unreadable_compute_lease_state') };
    }
  }
  const inventoryTarget = request.on ?? (autoHost || undefined);
  const [workerRead, chatRead] = await Promise.allSettled([
    Promise.resolve().then(() => readWorkers(inventoryTarget)),
    Promise.resolve().then(() => readWorktreeChats(inventoryTarget))
  ]);
  const inventory = normalizeInventory(workerRead.value, 'workers');
  const chats = normalizeInventory(chatRead.value, 'worktrees');
  const { rows: workers } = inventory;
  const { rows: worktrees } = chats;
  matchedWorkspace =
    worktrees.find(
      (row) =>
        (resolvedWorktree && (row.worktreeId === resolvedWorktree || row.id === resolvedWorktree || row.path === resolvedWorktree)) ||
        (host === 'local' && (request.worktree ?? 'current') === 'current' && row.path === cwd && canonicalHost(row.host ?? row.hostId ?? 'local') === 'local')
    ) ?? null;
  if (!base.repoHash && matchedWorkspace) {
    base.repoHash = handleHashes(matchedWorkspace?.repoId ?? matchedWorkspace?.projectId ?? workspaceRepoId(matchedWorkspace?.worktreeId ?? matchedWorkspace?.id))[0];
  }
  if (!repoLock) {
    repoLock = resolveRepoLock();
    if (repoLock) {
      base.repoLock = repoLockSummary(repoLock);
      const denied = overrideDeniedDecision(repoLock, leases);
      if (denied) return denied;
    }
  }
  const local = localTier(summary);
  const unavailableHosts = [...new Set([...inventory.unavailableHosts, ...chats.unavailableHosts].map(canonicalHost))];
  base.unavailableHosts = [
    ...new Set(unavailableHosts.map((name) => (containsCredential(name) ? '[redacted]' : name)))
  ];
  leases = pruneLeases(leases, workers, now(), worktrees, unavailableHosts, canonicalHost);
  const callerReason = await governedCallerReason(
    caller,
    leases,
    workers,
    worktrees,
    readWorkerIdentity,
    canonicalHost
  );
  if (callerReason) return { leases, decision: blocked('recursion_blocked', callerReason) };
  const countOnHost = (name, reservations = leases) =>
    activeHostCount(name, workers, worktrees, reservations, canonicalHost);
  const active = workers.filter(isActiveWorker);
  const counts = modelCounts(workers, worktrees, leases, canonicalHost);
  base.activeFableCount = counts[FABLE] ?? 0;
  // Normal and background work never take the slots held back for express work.
  const reserved = (name) => (express ? 0 : expressReserveSlots(hosts, name));
  const slotsFor = (name, reserve) => {
    const max = hosts[name]?.maxConcurrent ?? Infinity;
    return (reserve ? Math.max(1, max - reserve) : max) - countOnHost(name);
  };
  const slots = (name) => slotsFor(name, reserved(name));
  const browserSlots = (name) =>
    base.browser
      ? hostLimits(config, name).maxConcurrentBrowser - activeBrowserCount(name, leases, canonicalHost)
      : Infinity;
  const capReason = (name) => {
    const scope = name === 'local' ? 'local' : 'remote';
    if (slots(name) < 1) {
      return reserved(name) && slotsFor(name, 0) >= 1
        ? scope + '_express_slot_reserved'
        : scope + '_host_concurrency_cap';
    }
    return browserSlots(name) < 1 ? scope + '_browser_concurrency_cap' : null;
  };
  const healthOn = async (name) => {
    try {
      return healthReason(await readHealth(name), hostLimits(config, name));
    } catch {
      return null;
    }
  };
  if (request.on) base.activeRemoteCount = countOnHost(host);
  if (unavailableHosts.includes('local') || unavailableHosts.includes(canonicalHost(host))) {
    return { leases, decision: blocked('workers_unavailable', 'orca_worker_inventory_unavailable') };
  }
  if (workspaceUnavailable) return { leases, decision: blocked('workspace_unavailable', 'orca_worktree_unresolved') };
  if (request.retryOfDispatchId) {
    const target = request.retryOfDispatchId;
    const retryLease = leases.find(
      ({ dispatchId, retryOfDispatchId }) => dispatchId === target || retryOfDispatchId === target
    );
    if (active.some(({ dispatchId }) => dispatchId === target) || retryLease) {
      return {
        leases,
        decision: blocked('dedup_blocked', 'active_retry_target', {
          existingDispatchId: containsCredential(target) ? null : target,
          existingLeaseId: retryLease?.id ?? null
        })
      };
    }
  }

  const duplicateLease = leases.find((lease) => lease.dedupKey === identity.dedupKey);
  const callerHashes = caller.handles.flatMap(handleHashes);
  const duplicateWorker = active.find(
    (worker) =>
      (!caller.dispatchId || worker.dispatchId !== caller.dispatchId) && matchingWorker(worker, identity, callerHashes)
  );
  const isCallerAgent = (agent) => worktreeAgentHashes(agent).some((hash) => callerHashes.includes(hash));
  const duplicateChat = worktrees.find((row) => {
    const agents = row.agents ?? [];
    const activeAgents = agents.filter((agent) => isActiveChatAgent(agent, (entry) => chatStatus(entry, row)));
    const activeChat = agents.length
      ? activeAgents.some((agent) => !isCallerAgent(agent))
      : isActiveChat(row.status) && !agents.some(isCallerAgent);
    return (
      activeChat &&
      matchingWorker(
        { workspace: { id: row.worktreeId ?? row.id, path: row.path, name: row.displayName ?? row.name } },
        identity,
        callerHashes
      )
    );
  });
  const duplicateDispatch = safeDispatch(duplicateWorker?.dispatchId) ?? duplicateLease?.dispatchId ?? null;
  if (duplicateLease || (!request.selectOnly && (duplicateWorker || duplicateChat)))
    return {
      leases,
      decision: blocked('dedup_blocked', 'active_duplicate', {
        existingDispatchId: containsCredential(duplicateDispatch) ? null : duplicateDispatch,
        existingLeaseId: duplicateLease?.id ?? null
      })
    };

  const localHealth = request.on ? null : await healthOn('local');
  const rateReads = new Map();
  const readRates = (name) => {
    if (!rateReads.has(name)) {
      rateReads.set(name, (async () => {
        if (name !== 'local' && dependencies.dryRun) return null;
        try {
          const rates = await readQuotas(name);
          return record(rates) && Object.keys(rates).length ? rates : null;
        } catch {
          return null;
        }
      })());
    }
    return rateReads.get(name);
  };
  // With a separate --state-file the ledger can hold reservations this command cannot see.
  const ended = new Set(dirname(stateFile) === dirname(computeLeaseFile)
    ? endedReservations(computeLeases, leases, now()).map(({ leaseId }) => leaseId) : []);
  computeLeases = computeLeases.filter(({ leaseId }) => !ended.has(leaseId));
  const computeState = async (name) => {
    // Quotas come first: a paired host sends health and compute counts with them.
    if (name !== 'local') await readRates(name);
    const read = async (reader) => {
      try {
        return (await reader?.(name)) ?? null;
      } catch {
        return null;
      }
    };
    return {
      available: true,
      health: await read(readHealth),
      compute: await read(readCompute),
      activeBrowser: activeBrowserCount(name, leases, canonicalHost)
    };
  };
  const evaluateCompute = async (name) =>
    evaluateHostCompute(name, hosts[name], await computeState(name), computeLeases, policy);
  // Browser and heavy GPU work never share a host that asks for exclusivity.
  const browserComputeReason = async (name) =>
    base.browser && !heavyCompute && policy.compute.enabled &&
    computeHostSettings(name, hosts[name]).exclusiveHeavyWithBrowser && browserBlockedByCompute(await evaluateCompute(name))
      ? (name === 'local' ? 'local' : 'remote') + '_heavy_compute_active'
      : null;
  const remoteRepoFor = async (selector, name) => {
    if (!selector || containsCredential(selector)) return null;
    try {
      return await resolveRemoteRepo(selector, name);
    } catch {
      return null;
    }
  };
  let computeSelection = null;
  let computeRepo = request.repo;
  if (heavyCompute) {
    if (!computeRepo && !request.on && (newTree(request) || request.selectOnly)) {
      try {
        computeRepo = await currentRepo();
      } catch {
        /* Placement continues without a repo. */
      }
    }
    const movable = !request.on && !request.noAutoOffload && !request.retryOfDispatchId && !request.item &&
      (newTree(request) || request.selectOnly);
    const fleetState = {};
    if (!request.on) fleetState.local = await computeState('local');
    const targets = request.on ? [host] : movable ? Object.keys(hosts).filter((name) => name !== 'local') : [];
    const requireRepoMapping = !request.on && (Boolean(computeRepo) || !request.selectOnly);
    let unprobed = null;
    for (const name of targets) {
      const offline = [canonicalHost(name), 'paired-environments'].some((entry) => unavailableHosts.includes(entry));
      const blockedReason = offline ? 'host_unavailable' : request.on ? null
        : capReason(name) ? 'worker_slots_full' : containsCredential(name) ? 'credentials_detected' : null;
      const repoMapped = !blockedReason && requireRepoMapping && Boolean(await remoteRepoFor(computeRepo, name));
      if (blockedReason || (requireRepoMapping && !repoMapped)) {
        fleetState[name] = { available: true, blockedReason, repoMapped };
        continue;
      }
      if (dependencies.dryRun) {
        if (hosts[name].autoOffload !== false || request.on) unprobed ??= name;
        fleetState[name] = { available: false };
        continue;
      }
      const state = await computeState(name);
      fleetState[name] = { ...state, repoMapped, blockedReason: healthReason(state.health, hostLimits(config, name)) };
    }
    const place = (reservations, state = fleetState, requestedHost = request.on) => selectComputeHost({
      workload, priority, repo: computeRepo, requireRepoMapping, requestedHost, allowOffload: movable,
      config, fleetState: state, leases: reservations
    });
    const placement = place(computeLeases);
    const rows = placement.hostEvaluations;
    const localRow = fleetState.local &&
      evaluateHostCompute('local', hosts.local, fleetState.local, computeLeases, policy);
    const remoteRow = rows.find((row) => row.host === placement.host && row.host !== 'local') ??
      rows.find((row) => row.host !== 'local');
    base.compute = {
      workload: workload.workload,
      isHeavyCompute: true,
      placementHost: placement.host,
      placementReason: placement.reason,
      localActiveBlender: localRow?.effectiveBlender ?? null,
      localActiveHeavy: localRow?.effectiveHeavy ?? null,
      remoteActiveHeavy: remoteRow?.activeHeavy ?? null,
      remoteBlenderReady: remoteRow?.blenderReady ?? null
    };
    if (unprobed) {
      // A preview never opens a probe terminal, so it can only name the host a launch would check.
      Object.assign(base.compute, { placementReason: 'paired_host_not_probed_in_dry_run', remoteActiveHeavy: null, remoteBlenderReady: null });
      base.autoOffloadEligible = !request.on || undefined;
      if (!request.on) base.autoOffloadCandidateHost = unprobed;
    }
    if (!placement.allowed && !(unprobed && request.on)) {
      return { leases, decision: blocked(placement.action, placement.reason, { retryAfterSec: COMPUTE_RETRY_AFTER_SEC }) };
    }
    computeSelection = { place, fleetState };
    autoHost = placement.host && placement.host !== 'local' && !request.on ? placement.host : null;
  }
  const computeSlots = (name) => {
    if (!computeSelection?.fleetState[name]?.available) return Infinity;
    const row = evaluateHostCompute(name, hosts[name], computeSelection.fleetState[name], computeLeases, policy);
    const heavySlots = row.maxConcurrentHeavyCompute - row.effectiveHeavy;
    const kindSlots = workload.isBlenderWorkload ? row.maxConcurrentBlender - row.effectiveBlender
      : workload.workload === 'heavy_eval' ? row.maxConcurrentHeavyEval - row.effectiveHeavyEval : Infinity;
    return Math.max(1, Math.min(heavySlots, kindSlots));
  };
  // A heavy job that cannot use its paired host may only return to this one when it has compute room.
  const localComputeBlock = () => {
    if (!computeSelection || request.on || base.compute.placementHost === 'local') return null;
    const local = computeSelection.place(computeLeases, computeSelection.fleetState, 'local');
    if (!local.allowed) return local.reason;
    Object.assign(base.compute, { placementHost: 'local', placementReason: 'local_fallback' });
    return null;
  };
  // Express work stays on a healthy local host unless it is full or placement is explicit.
  const tryRemote = computeSelection ? Boolean(autoHost) :
    autoHost &&
    (express
      ? localHealth || request.preferRemote || slots('local') < 1 || browserSlots('local') < 1
      : base.browser || localHealth || request.preferRemote || countOnHost('local') >= policy.localOffloadThreshold);
  const localBrowserBlock = request.on || tryRemote ? null : await browserComputeReason('local');
  if (localBrowserBlock) return { leases, decision: blocked('cap_blocked', localBrowserBlock) };
  if (capReason(host) && !tryRemote) return { leases, decision: blocked('cap_blocked', capReason(host)) };
  if (localHealth && !tryRemote) return { leases, decision: blocked('health_blocked', localHealth) };
  let repo = request.repo;
  const hasEnabledRepoLocks = Array.isArray(policy.repoLocks) && policy.repoLocks.some((lock) => lock?.enabled !== false);
  if (!repo && (newTree(request) || tryRemote)) {
    try {
      repo = await currentRepo();
      base.repoHash ??= handleHashes(repo?.replace(/^id:/, ''))[0];
    } catch {
      /* Orca can still infer local placement. */
    }
  }
  if (!repoLock && hasEnabledRepoLocks) {
    let lockRepo = repo;
    if (!lockRepo) {
      try {
        lockRepo = await currentRepo();
        base.repoHash ??= handleHashes(lockRepo?.replace(/^id:/, ''))[0];
      } catch {
        /* Ignore unresolved current repo during lock probe. */
      }
    }
    if (lockRepo) {
      repoLock = resolveRepoLock(lockRepo);
      if (repoLock) {
        base.repoLock = repoLockSummary(repoLock);
        const denied = overrideDeniedDecision(repoLock, leases);
        if (denied) return denied;
      }
    }
  }
  const remoteRepo = (name) => remoteRepoFor(repo, name);
  if (request.on && (newTree(request) || (request.selectOnly && repo))) {
    repo = await remoteRepo(host);
    if (!repo || containsCredential(repo))
      return { leases, decision: blocked('invalid_placement', 'remote_repo_not_ready_on_target') };
    base.repoHash = handleHashes(repo.replace(/^id:/, ''))[0];
  }
  const scorecardEnabled = config.scorecard?.routingEnabled !== false;
  const scorecardDir = request.stateDir ?? (request.stateFile ? dirname(stateFile) : undefined);
  const abStateDir = scorecardDir ?? runtimePaths(request, env).dir;
  const hasRealStateScope = Boolean(scorecardDir || env.ORCA_GOVERNOR_STATE_DIR || env.HOME || env.USERPROFILE);
  const cooldowns = dependencies.cooldowns ??
    (hasRealStateScope ? readCooldowns({ stateDir: abStateDir, env, now }) : []);
  const scorecard = scorecardEnabled
    ? (dependencies.scorecard !== undefined
        ? dependencies.scorecard
        : hasRealStateScope
          ? readScorecardCache({ ...(scorecardDir ? { stateDir: scorecardDir } : {}), env, now })
          : null)
    : null;
  const jevQualityHint = buildJevQualityHint(scorecard, env);
  const bypassScript = Boolean(repoLock?.bypassScriptTier);
  const explicitFast = request.tier === 'fast_inference' || request.fast === true ||
    request.task?.fast === true || request.task?.isFast === true;
  const explicitTier = !bypassScript && request.task?.isScriptable === true ? 'script'
    : effectiveNeeds3d ? 'fable_complex'
      : explicitFast ? 'fast_inference' : null;
  const jev = override || explicitTier === 'fast_inference'
    ? NO_JEV
    : !policy.jevEnabled
      ? { ...NO_JEV, fallbackReason: 'jev_disabled' }
      : ((dependencies.decisionSocket ? await askWorker(dependencies.decisionSocket, summary) : null) ??
        (await askJev(summary, { ...dependencies, env, fetch, qualityHint: jevQualityHint })));
  const rawTier = override ? null : explicitTier ?? (jev.fallbackReason ? local : jev.jevTier);
  // Multi-step browser and QA passes never drop to the lightweight tier unless the caller asked for it.
  const promoted = rawTier === 'fast_inference' && !explicitFast && (isQaLaunch || base.browser);
  const tier = promoted || (bypassScript && rawTier === 'script') ? 'gpt_routine' : rawTier;
  Object.assign(base, jev, { tier }, promoted && { tierPromotionReason: 'qa_browser_promoted_from_fast_inference' });
  if (isUnsafeJevResponse(jev.fallbackReason)) return { leases, decision: blocked('jev_rejected', jev.fallbackReason) };
  if (tier === 'script') return { leases, decision: blocked('script', 'prefer_script') };
  const heavy = jev.fallbackReason ? Number(request.task?.fileCount >= 4) : jev.heavyCoding;
  const abExplicit = !isQaLaunch && request.abTest === true;
  const safeAbLane = sanitizeAbSlug(request.abLane, 48, env);
  const abConfig = repoLock?.bypassAbExperiments
    ? null
    : resolveAbExperiment(policy, {
        tier,
        origin: request.origin,
        isQaLaunch,
        abExplicit,
        abLane: safeAbLane,
        abExperimentId: request.abExperimentId,
        override,
        noAbTest: request.noAbTest === true,
        env
      });
  const abArms = abConfig?.arms?.map((spec) => resolveOverride(spec)).filter(Boolean) ?? [];
  const lanePrimarySpec =
    safeAbLane && Object.hasOwn(abConfig?.lanePrimaryArms ?? {}, safeAbLane)
      ? abConfig.lanePrimaryArms[safeAbLane]
      : null;
  const isConfiguredAbLane = Boolean(
    safeAbLane && Array.isArray(abConfig?.abLanes) && abConfig.abLanes.includes(safeAbLane)
  );
  const defaultPrimarySpec = !safeAbLane && !abExplicit && abConfig?.defaultArm ? abConfig.defaultArm : null;
  const effectivePrimarySpec = lanePrimarySpec ?? (isConfiguredAbLane ? null : defaultPrimarySpec);
  const effectivePrimary = effectivePrimarySpec ? resolveOverride(effectivePrimarySpec) : null;
  const effectiveAbArms =
    effectivePrimary && !abArms.some((arm) => arm.id === effectivePrimary.id && arm.effort === effectivePrimary.effort)
      ? [effectivePrimary, ...abArms]
      : abArms;
  const abActive = Boolean(abConfig && effectiveAbArms.length >= 2);
  const targetTierGroup =
    tier === 'fable_complex'
      ? 'intensive_3d'
      : tier === 'neon_coord'
        ? 'orchestrator'
        : tier === 'fast_inference'
          ? 'fast_inference'
          : heavy >= 0.6
            ? 'code'
            : 'light';
  const lockHasAllowed = Boolean(repoLock && repoLock.allowedModels.length > 0);
  const lockTupleFor = (id) => {
    if (override && override.id === id) return override;
    const efforts = MODEL_POLICY[id].efforts;
    const explicitEffort = typeof request.effort === 'string' && efforts.includes(request.effort.trim().toLowerCase())
      ? request.effort.trim().toLowerCase()
      : null;
    const effort =
      explicitEffort ??
      (id === repoLock.defaultModel && repoLock.defaultEffort !== null
        ? repoLock.defaultEffort
        : repoLock.defaultModel === null && repoLock.defaultEffort !== null && efforts.includes(repoLock.defaultEffort)
          ? repoLock.defaultEffort
          : MODEL_POLICY[id].defaultEffort);
    return tuple(id, effort);
  };
  let preferred;
  if (lockHasAllowed) {
    if (override) {
      preferred = [[override]];
    } else {
      const allowedTuples = repoLock.allowedModels
        .map(lockTupleFor)
        .filter((choice) => !isModelDeniedByLock(repoLock, choice.id, choice.agent));
      if (repoLock.defaultModel) {
        const def = allowedTuples.find((choice) => choice.id === repoLock.defaultModel);
        const rest = allowedTuples.filter((choice) => choice.id !== repoLock.defaultModel);
        preferred = def ? (rest.length ? [[def], rest] : [[def]]) : allowedTuples.length ? [allowedTuples] : [];
      } else {
        preferred = allowedTuples.length ? [allowedTuples] : [];
      }
    }
  } else {
    preferred = override ? [[override]] : abActive ? [effectiveAbArms] : preferences(tier, heavy);
  }
  // An automatic intensive 3D, A/B, or allowedModels-locked selection may only use the configured arms.
  const choiceFor = (choice) => (tier === 'fable_complex' || abActive || lockHasAllowed) ? choice : routeModel(choice, policy);
  const groups = preferred
    .map((group) =>
      group
        .map(choiceFor)
        .filter((choice) => choice && (!repoLock || !isModelDeniedByLock(repoLock, choice.id, choice.agent)))
    )
    .filter((group) => group.length > 0);
  if (repoLock && !groups.length) {
    return {
      leases,
      decision: blocked('policy_blocked', 'repo_lock_model_unavailable', {
        repoLock: repoLockSummary(repoLock, { blocked: true }),
        deferral: {
          requiredModel: null,
          requiredModels: [...repoLock.allowedModels],
          reason: 'repo_lock_model_unavailable',
          substituteAllowed: false,
          autoRetry: false
        }
      })
    };
  }
  const [primary] = groups[0];
  const strict = tier === 'fable_complex' || abActive || lockHasAllowed || canonicalModel(override?.id) === FABLE;
  const redirect = (choice) => policy.modelRedirects[choice.id] ?? policy.modelRedirects[canonicalModel(choice.id)];
  const redirectFields = (choice) => {
    const configuredReason = redirect(choice)?.reason;
    const redirectSourcePaused = paused(choice.id, policy);
    return {
      downgradeReason: 'model_redirected',
      redirectFrom: choice.id,
      redirectReason: configuredReason && !containsCredential(configuredReason)
        ? configuredReason : redirectSourcePaused ? 'the preferred model is paused' : null,
      redirectSourcePaused
    };
  };
  if (override && primary.redirected) Object.assign(base, redirectFields(override));
  const defer = (reason) => ({
    requiredModel: primary.id,
    ...((tier === 'fable_complex' || abActive || lockHasAllowed) && {
      requiredModels: lockHasAllowed ? [...repoLock.allowedModels] : groups[0].map(({ id }) => id)
    }),
    reason,
    substituteAllowed: false,
    autoRetry: false
  });
  const repoLockDefer = (name, rates, fields) => {
    const lockIds = lockHasAllowed ? repoLock.allowedModels : [primary.id];
    const lockCandidates = lockIds
      .map((id) => fields.candidates.find((row) => row.id === id))
      .filter(Boolean);
    const allReasons = new Set(lockCandidates.map((row) => row.reason).filter(Boolean));
    if (!rates && name !== 'local') {
      return { action: 'quota_blocked', reason: 'repo_lock_quota_unavailable' };
    }
    if (lockCandidates.length && lockCandidates.every((row) => row.reason === 'model_concurrency_cap')) {
      return { action: 'cap_blocked', reason: 'repo_lock_model_concurrency_cap' };
    }
    if (lockCandidates.length && lockCandidates.every((row) => row.reason === 'cross_host_state_unavailable')) {
      return { action: 'cap_blocked', reason: 'repo_lock_cross_host_state_unavailable' };
    }
    if (lockCandidates.length && lockCandidates.every((row) => row.reason === 'model_paused')) {
      return { action: 'policy_blocked', reason: 'repo_lock_model_paused' };
    }
    if (lockCandidates.length && lockCandidates.every((row) => !row.eligible && !row.reason?.startsWith('model_'))) {
      return { action: 'quota_blocked', reason: 'repo_lock_quota_unavailable' };
    }
    if (allReasons.has('model_concurrency_cap')) {
      return { action: 'cap_blocked', reason: 'repo_lock_model_concurrency_cap' };
    }
    return { action: 'deferred', reason: 'repo_lock_model_unavailable' };
  };
  const hasOpencode = (name) => opencodeOnHost(name, { ...dependencies, config, env, cwd });
  const evaluateHost = (name, rates) =>
    evaluateQuotas(rates ?? {}, now(), { host: name, opencodeAvailable: hasOpencode(name), cooldowns });
  // Peers are only read when this host's poller is degraded and the account can be matched.
  const hostQuotas = async (name, rates) => {
    const hosts = { [name]: { available: true, quotas: evaluateHost(name, rates) } };
    if (needsPeerQuotaSync(rates)) {
      const ratesByHost = { [name]: rates };
      for (const peer of new Set(['local', ...Object.keys(config.hosts)])) {
        // Same availability rule as status, so both commands sync from the same peers.
        const offline =
          unavailableHosts.includes(canonicalHost(peer)) ||
          (peer !== 'local' && unavailableHosts.includes('paired-environments'));
        if (peer === name || offline) continue;
        const peerRates = await readRates(peer);
        if (!peerRates) continue;
        ratesByHost[peer] = peerRates;
        hosts[peer] = { available: true, quotas: evaluateHost(peer, peerRates) };
      }
      syncCrossHostQuotas(hosts, ratesByHost, now());
    }
    return hosts[name].quotas;
  };
  const select = (name, rates, evaluatedQuotas = evaluateHost(name, rates)) => {
    const maxCount = Math.min(count, slots(name), browserSlots(name), computeSlots(name));
    const fields = selectModels(evaluatedQuotas, groups, {
      count: maxCount,
      policy,
      counts,
      unavailable: unavailableHosts,
      scorecard,
      tierGroup: targetTierGroup,
      allowScorecard: !override && !lockHasAllowed,
      allowHeliumFirst: !override && !repoLock,
      allowRetired: Boolean(override),
      ignorePaidPace: Boolean(repoLock),
      cooldowns
    });
    if (abActive) {
      const abResult = chooseAbArm({
        abTest: abConfig,
        candidates: fields.candidates,
        quotas: evaluatedQuotas,
        stateDir: abStateDir,
        env,
        lane: request.abLane,
        pairKey: request.abPair,
        mode: abExplicit ? 'explicit' : 'auto',
        explicitAb: abExplicit,
        existingLaunches: dependencies.abLaunches
      });
      fields.abExperiment = {
        id: abResult.id,
        arm: abResult.arm,
        lane: abResult.lane,
        pairKey: abResult.pairKey,
        counts: abResult.counts,
        fallbackReason: abResult.fallbackReason,
        mode: abResult.mode,
        ...(abResult.primaryArm ? { primaryArm: abResult.primaryArm } : {})
      };
      fields.abQuotaBefore = abResult.quotaBefore;
      const abAssignments = abResult.eligibleAssignments
        .slice(0, maxCount)
        .map(({ resolved: { id, agent, model, effort } }, index) => ({
          lane: index + 1,
          id,
          agent,
          model,
          effort,
          heliumPreferred: false,
          flags: '--agent ' + agent + ' --model ' + model + (effort ? ' --effort ' + effort : '')
        }));
      fields.assignments = abAssignments;
      if (abAssignments.length < count) {
        const reason =
          !rates && name !== 'local'
            ? 'remote_quota_unavailable'
            : abResult.deferReason ?? 'required_model_quota_unavailable';
        fields.deferredCount = count - abAssignments.length;
        fields.deferral = defer(reason);
      } else {
        delete fields.deferredCount;
        delete fields.deferral;
      }
      return fields;
    }
    if (repoLock && !fields.assignments.length && repoLock.deferWhenUnavailable !== false) {
      const lockDefer = repoLockDefer(name, rates, fields);
      fields.deferredCount = count;
      fields.deferral = defer(lockDefer.reason);
      fields.deferAction = lockDefer.action;
      fields.repoLock = repoLockSummary(repoLock, { blocked: true });
      return fields;
    }
    if (strict && fields.assignments.length < count) {
      const candidate = fields.candidates.find((row) => row.id === primary.id);
      const reason =
        repoLock
          ? repoLockDefer(name, rates, fields).reason
          : !rates && name !== 'local'
            ? 'remote_quota_unavailable'
            : candidate.reason === 'cross_host_state_unavailable' || candidate.reason.startsWith('model_')
              ? candidate.reason.split(':')[0]
              : 'required_model_quota_unavailable';
      fields.deferredCount = count - fields.assignments.length;
      fields.deferral = defer(reason);
      if (repoLock) {
        fields.deferAction = repoLockDefer(name, rates, fields).action;
        fields.repoLock = repoLockSummary(repoLock, { blocked: true });
      }
    }
    return fields;
  };
  const allowed = (target, targetRepo, fields) => {
    const { id, agent, model, effort, heliumPreferred, scorecardAdjustment } = fields.assignments[0];
    if (repoLock && isModelDeniedByLock(repoLock, id, agent)) {
      return {
        leases,
        decision: blocked('policy_blocked', 'repo_lock_model_denied', {
          ...fields,
          selected: null,
          assignments: [],
          launchAllowed: false,
          repoLock: repoLockSummary(repoLock, { blocked: true })
        })
      };
    }
    const picked = preferred.flat().find((choice) => {
      const routed = choiceFor(choice);
      return routed.id === id && routed.effort === effort;
    });
    const fallback = fields.candidates.find((candidate) => candidate.id === primary.id);
    const selectionFallbackReason = groups[0].some((choice) => choice.id === id && choice.effort === effort)
      ? null : fallback?.reason?.startsWith('model_') ? fallback.reason : 'quota_fallback';
    return {
      leases,
      repo: targetRepo,
      ...(computeSelection ? { computeReservation: {
        file: computeLeaseFile,
        // The lease records Blender use, so an explicit Blender render also fills a Blender slot.
        workload: workload.isBlenderWorkload && workload.workload === 'heavy_render' ? 'blender' : workload.workload,
        ttlMs: policy.compute.defaultLeaseTtlMs,
        // Runs again under the ledger lock, because another bot may have taken the slot since.
        place: async () => {
          const state = target === 'local' ? await computeState('local') : computeSelection.fleetState[target];
          return (current) => computeSelection.place(
            current.filter(({ leaseId }) => !ended.has(leaseId)),
            { ...computeSelection.fleetState, [target]: state },
            target
          );
        }
      } } : {}),
      decision: {
        ...base,
        ...fields,
        ...(scorecardAdjustment ? { scorecardAdjustment } : {}),
        ...(selectionFallbackReason ? {
          selectionFallbackReason,
          downgradeReason: base.downgradeReason ?? selectionFallbackReason
        } : {}),
        ...(picked && choiceFor(picked).redirected ? redirectFields(picked) : {}),
        host: target,
        action: 'worker',
        reason: override ? 'explicit_override' : 'tier_and_quota',
        heliumPreferred: Boolean(heliumPreferred),
        selected: { id, agent, model, effort },
        launchAllowed: true
      }
    };
  };
  if (tryRemote) {
    base.autoOffloadEligible = true;
    // A paired host under its disk warning keeps optional offload off so QA keeps its headroom.
    // Heavy compute has its own disk floor.
    const diskWarning = async () => {
      if (express || computeSelection) return null;
      try {
        return healthWarning(await readHealth(autoHost), hostLimits(config, autoHost))
          ? 'remote_disk_warning_protect_qa'
          : null;
      } catch {
        return null;
      }
    };
    const keepLocalFast = tier === 'fast_inference' && !localHealth && !capReason('local') && !hasOpencode(autoHost) &&
      select('local', null).assignments[0]?.id === DEEPSEEK_FREE;
    let fallback = unavailableHosts.some((name) => [canonicalHost(autoHost), 'paired-environments'].includes(name))
      ? 'remote_unavailable'
      : capReason(autoHost) ?? (containsCredential(autoHost) ? 'remote_credentials_detected' : null);
    if (keepLocalFast) fallback ||= 'remote_opencode_unavailable';
    if (dependencies.dryRun) {
      fallback ||= await diskWarning();
      if (!fallback && !(await remoteRepo(autoHost))) fallback = 'remote_unavailable';
      if (fallback) base.autoOffloadSkippedReason = fallback;
      else base.autoOffloadCandidateHost = autoHost;
    } else {
      fallback ||= dependencies.prepareRemote?.();
      const targetRepo = !fallback && (await remoteRepo(autoHost));
      // A standalone recommendation has no repo to map.
      const repoFree = computeSelection && request.selectOnly && !repo;
      if (!targetRepo && !repoFree) fallback ||= 'remote_unavailable';
      else if (targetRepo && containsCredential(targetRepo)) fallback = 'remote_credentials_detected';
      if (!fallback) {
        const rates = await readRates(autoHost);
        const unhealthy = await healthOn(autoHost);
        const warning = (await diskWarning()) ?? (await browserComputeReason(autoHost));
        const fields = select(autoHost, rates, await hostQuotas(autoHost, rates));
        if (!unhealthy && !warning && fields.assignments.length) {
          Object.assign(base, {
            autoOffloaded: true,
            activeRemoteCount: countOnHost(autoHost),
            ...(targetRepo ? { repoHash: handleHashes(targetRepo.replace(/^id:/, ''))[0] } : {})
          });
          return allowed(autoHost, targetRepo, fields);
        }
        fallback = unhealthy ?? warning ?? (rates ? 'remote_provider_unavailable' : 'remote_quota_unavailable');
      }
      base.autoOffloadFallback = fallback;
    }
    const computeBlock = localComputeBlock();
    if (computeBlock) {
      return { leases, decision: blocked('compute_cap_blocked', computeBlock, { retryAfterSec: COMPUTE_RETRY_AFTER_SEC }) };
    }
    const browserBlock = await browserComputeReason('local');
    if (browserBlock) return { leases, decision: blocked('cap_blocked', browserBlock) };
  }
  if (capReason(host)) return { leases, decision: blocked('cap_blocked', capReason(host)) };
  if (localHealth) return { leases, decision: blocked('health_blocked', localHealth) };
  const rates = await readRates(host);
  const remoteHealth = request.on ? await healthOn(host) : null;
  if (remoteHealth) return { leases, decision: blocked('health_blocked', remoteHealth) };
  const remoteBrowserBlock = request.on ? await browserComputeReason(host) : null;
  if (remoteBrowserBlock) return { leases, decision: blocked('cap_blocked', remoteBrowserBlock) };
  const fields = select(host, rates, await hostQuotas(host, rates));
  const candidate = fields.candidates.find((row) => row.id === primary.id);
  if (fields.deferral && !fields.assignments.length) {
    const { deferAction, ...cleanFields } = fields;
    return { leases, decision: blocked(deferAction ?? 'deferred', cleanFields.deferral.reason, cleanFields) };
  }
  if (!rates && !fields.assignments.length)
    return {
      leases,
      decision: blocked('quota_unavailable', request.on ? 'remote_quota_unavailable' : 'orca_quota_unavailable')
    };
  if (!fields.assignments.length)
    return {
      leases,
      decision: blocked(
        'quota_blocked',
        override
          ? candidate.reason === 'cross_host_state_unavailable' || candidate.reason.startsWith('model_')
            ? candidate.reason.split(':')[0]
            : 'override_quota_ineligible'
          : 'no_eligible_quota',
        fields
      )
    };
  return allowed(host, repo, fields);
}

const summaryOptions = {
  summary: { type: 'string' },
  title: { type: 'string' },
  kind: { type: 'string' },
  'file-count': { type: 'string' },
  area: { type: 'string', multiple: true },
  'needs-3d': { type: 'boolean' },
  'needs-browser': { type: 'boolean' },
  'needs-blender': { type: 'boolean' },
  workload: { type: 'string' },
  'is-coordination': { type: 'boolean' },
  'is-fast': { type: 'boolean' },
  'is-scriptable': { type: 'boolean' }
};
const commonOptions = {
  ...summaryOptions,
  'prefer-remote': { type: 'boolean' },
  'no-auto-offload': { type: 'boolean' },
  priority: { type: 'string' },
  express: { type: 'boolean' },
  fast: { type: 'boolean' },
  tier: { type: 'string' },
  help: { type: 'boolean' },
  json: { type: 'boolean' },
  xhigh: { type: 'boolean' },
  count: { type: 'string' },
  task: { type: 'string' },
  ticket: { type: 'string' },
  worktree: { type: 'string' },
  name: { type: 'string' },
  on: { type: 'string' },
  repo: { type: 'string' },
  cwd: { type: 'string' },
  effort: { type: 'string' },
  item: { type: 'string' },
  'dedup-key': { type: 'string' },
  'state-file': { type: 'string' },
  override: { type: 'string' },
  'override-reason': { type: 'string' },
  origin: { type: 'string' },
  'override-agent': { type: 'string' },
  'override-model': { type: 'string' },
  'override-effort': { type: 'string' },
  'ab-test': { type: 'boolean' },
  'no-ab-test': { type: 'boolean' },
  'ab-lane': { type: 'string' },
  'ab-pair': { type: 'string' },
  experiment: { type: 'string' }
};

export function parseGovernorArgs(argv, extraOptions = {}, { selectOnly = false } = {}) {
  const { values } = parseArgs({ args: argv, options: { ...commonOptions, ...extraOptions } });
  const isSplitOverride = ['override-agent', 'override-model', 'override-effort'].some(
    (key) => values[key] !== undefined
  );
  if (isSplitOverride && values.override !== undefined) throw new Error('Use one override syntax');
  const override = isSplitOverride
    ? { agent: values['override-agent'], model: values['override-model'], effort: values['override-effort'] }
    : values.override;
  const count = values.count === undefined ? undefined : Number(values.count);
  const fileCount = values['file-count'] === undefined ? undefined : Number(values['file-count']);
  if (count !== undefined && !positiveInteger(count)) throw new Error('--count expects a positive integer');
  if (fileCount !== undefined && !(Number.isSafeInteger(fileCount) && fileCount >= 0))
    throw new Error('--file-count expects a nonnegative integer');
  if (values.priority !== undefined && !PRIORITIES.includes(values.priority))
    throw new Error('--priority expects express, normal or background');
  if (values.express && values.priority !== undefined && values.priority !== 'express')
    throw new Error('--express conflicts with --priority');
  if (values.tier !== undefined && values.tier !== 'fast_inference') throw new Error('--tier expects fast_inference');
  if (values.workload !== undefined && !COMPUTE_WORKLOADS.includes(values.workload))
    throw new Error('--workload expects ' + COMPUTE_WORKLOADS.join(', '));
  const worktree =
    values.worktree ?? (values['new-worktree'] ? (values['no-parent'] ? 'new-top-level' : 'new-child') : undefined);
  const request = {
    count,
    xhigh: values.xhigh,
    tier: values.tier,
    preferRemote: values['prefer-remote'],
    priority: values.express ? 'express' : (values.priority ?? 'normal'),
    noAutoOffload: values['no-auto-offload'],
    override,
    overrideReason: values['override-reason'],
    origin: values.origin,
    taskId: values.task,
    ticket: values.ticket,
    worktree,
    from: values.from,
    retryOfDispatchId: values['retry-of'],
    on: values.on,
    repo: values.repo,
    cwd: values.cwd,
    effort: values.effort,
    item: values.item,
    selectOnly,
    workload: values.workload,
    needsBlender: values['needs-blender'],
    name: values.name,
    stateFile: values['state-file'],
    dedupKey: values['dedup-key'],
    abTest: values['ab-test'] === true ? true : undefined,
    noAbTest: values['no-ab-test'] === true ? true : undefined,
    abLane: values['ab-lane'],
    abPair: values['ab-pair'],
    abExperimentId: values.experiment,
    task: {
      summary: values.summary,
      title: values.title,
      kind: values.kind,
      fileCount,
      areas: values.area,
      needs3d: values['needs-3d'],
      needsBrowser: values['needs-browser'],
      isCoordination: values['is-coordination'],
      isFast: values.fast || values['is-fast'],
      isScriptable: values['is-scriptable']
    }
  };
  const error = placementError(request);
  if (!values.help && error) throw new InvalidPlacement(error);
  return { values, request };
}
