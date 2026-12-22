import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { record, safeHost, writeAtomicState } from './config.mjs';
import { FABLE, canonicalModel, MODEL_POLICY } from './catalog.mjs';
import { probeCodexAuth, probeHealth, probeMemory, readLocalHealth } from './health.mjs';
import { withoutCredentials } from './privacy.mjs';
import { extractProviderAccountId, hashAccountIdentity } from './quotas.mjs';

export const DEFAULT_LEASE_TTL_MS = 15 * 60_000;
export const EXPIRED_RUNNING_GRACE_MS = 2 * 60 * 60_000;
const EXPIRED_UNAVAILABLE_GRACE_MS = 2 * 60 * 60_000;
export const PRIORITIES = ['express', 'normal', 'background'];
const ACTIVE_STATES = new Set(['starting', 'ready', 'running', 'start_unknown']);
const SETTLED_STATES = new Set(['done', 'completed', 'succeeded', 'stopped', 'failed', 'cancelled', 'abandoned']);
const SETTLED_WORKTREE_STATES = new Set(['idle', 'inactive', 'exited', ...SETTLED_STATES]);
const HASH = /^[a-f0-9]{64}$/;
const ORCA_APP_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca';
const opencodeByPath = new Map();

export function opencodeOnHost(host, { config, env = process.env, opencodeAvailable, cwd = process.cwd() }) {
  if (typeof opencodeAvailable === 'function') return opencodeAvailable(host) === true;
  if (host === 'local' && typeof opencodeAvailable === 'boolean') return opencodeAvailable;
  const configured = config.hosts[host]?.opencodeAvailable;
  if (configured !== undefined) return configured;
  if (host !== 'local' || !env.PATH) return false;
  const dirs = env.PATH.split(delimiter).map((dir) => resolve(cwd, dir));
  const key = dirs.join(delimiter);
  if (!opencodeByPath.has(key)) {
    opencodeByPath.set(key, dirs.some((dir) => {
      const binary = resolve(dir, 'opencode');
      try {
        accessSync(binary, constants.X_OK);
        return statSync(binary).isFile();
      } catch {
        return false;
      }
    }));
  }
  return opencodeByPath.get(key);
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
export const command = (env) => env.ORCA_CLI_COMMAND || (existsSync(ORCA_APP_CLI) ? ORCA_APP_CLI : 'orca');
export function recursionBlocked(env = process.env) {
  return Number(env.ORCA_GOVERNOR_DEPTH || 0) >= 1 || env.ORCA_GOVERNOR_ACTIVE === '1';
}

export function isActiveWorker(worker) {
  return (
    worker.liveness !== 'exited' &&
    !SETTLED_STATES.has(worker.state) &&
    !SETTLED_STATES.has(worker.outcome) &&
    (worker.outcome === 'in_progress' ||
      ACTIVE_STATES.has(worker.state) ||
      ['stopping', 'stop_unknown'].includes(worker.state))
  );
}

export function worktreeAgentHashes(agent) {
  return [
    ...new Set(
      [
        agent.sessionHandle,
        agent.handle,
        agent.terminal,
        agent.address?.handle,
        agent.address?.terminal,
        typeof agent.address === 'string' ? agent.address : null,
        agent.orcaSessionId
      ].flatMap(handleHashes)
    )
  ];
}

export function handleHashes(handle) {
  if (typeof handle !== 'string' || !handle) return [];
  const session = orcaSessionId(handle);
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(session)) return [sha256(handle)];
  return [`orca_session_id:${session}`, session, `structured-agent-session-${session}`].map(sha256);
}

export function workspaceRepoId(worktreeId) {
  const boundary = typeof worktreeId === 'string' ? worktreeId.indexOf('::') : -1;
  return boundary > 0 ? worktreeId.slice(0, boundary).replace(/^id:/, '') : undefined;
}

const normal = (value) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '';
export const safeDispatch = (value) =>
  typeof value === 'string' && /^(?:ctx|dispatch|dsp)[_-][a-z\d_-]{1,80}$/i.test(value) ? value : null;
const safeLease = (value) => (typeof value === 'string' && /^lease_[a-f\d-]{36}$/i.test(value) ? value : null);

export function taskIdentity(request, cwd, summary) {
  const target = request.worktree || (request.retryOfDispatchId ? '' : 'current');
  const path = target === 'current' ? cwd : target.startsWith('path:') ? resolve(cwd, target.slice(5)) : target;
  const workspace = normal(path.startsWith('/') ? resolve(path) : path.replace(/^(?:id|worktree):/, ''));
  const name = normal(request.name);
  const taskId = normal(request.taskId);
  const ticket = normal(request.ticket);
  const summaryHash = sha256(normal(summary));
  const explicit = normal(request.dedupKey);
  const project = normal(request.repo?.replace(/^id:/, ''));
  const defaults = request.agentLaunch
    ? ['agent', request.on ?? 'local', project, workspace, name]
    : [taskId, ticket, project, workspace, name, summaryHash];
  return {
    workspace,
    name,
    taskId,
    ticket,
    summaryHash,
    dedupKey: sha256(JSON.stringify(explicit ? ['explicit', explicit] : defaults))
  };
}

export function matchingWorker(worker, identity, callerHashes) {
  if (handleHashes(worker.terminal).some((hash) => callerHashes.includes(hash))) return false;
  const taskId = normal(worker.taskId ?? worker.task?.id);
  if (identity.taskId && taskId === identity.taskId) return true;
  if (identity.ticket && [worker.ticket, taskId, worker.name].some((value) => normal(value) === identity.ticket))
    return true;
  const workspaces = [worker.workspace?.id, worker.workspace?.path, worker.workspace, worker.worktree]
    .map(normal)
    .filter(Boolean);
  const paths = workspaces.map((workspace) => workspace.split('::').at(-1));
  const names = [worker.name, worker.workspaceName, worker.workspace?.name, ...paths.map((path) => basename(path))].map(
    normal
  );
  if (identity.name && names.includes(identity.name)) return true;
  if ((identity.taskId && taskId) || !identity.workspace || !workspaces.length) return false;
  return (
    workspaces.includes(identity.workspace) ||
    paths.includes(identity.workspace) ||
    (identity.workspace.startsWith('name:') && names.includes(identity.workspace.slice(5)))
  );
}

export function readGovernorState(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const state = JSON.parse(raw);
  if (
    state?.version !== 1 ||
    !Array.isArray(state.leases) ||
    !state.leases.every(
      (lease) =>
        record(lease) &&
        safeLease(lease.id) &&
        HASH.test(lease.dedupKey) &&
        typeof lease.fable === 'boolean' &&
        (lease.browser === undefined || typeof lease.browser === 'boolean') &&
        (lease.modelId === undefined || Object.hasOwn(MODEL_POLICY, lease.modelId)) &&
        positiveInteger(lease.expiresAt) &&
        (lease.dispatchId === null || safeDispatch(lease.dispatchId)) &&
        (lease.terminalHash === null || HASH.test(lease.terminalHash)) &&
        (lease.retryOfDispatchId === undefined || safeDispatch(lease.retryOfDispatchId)) &&
        (lease.host === undefined || safeHost(lease.host)) &&
        (lease.priority === undefined || PRIORITIES.includes(lease.priority)) &&
        (lease.worktreeId === undefined || (typeof lease.worktreeId === 'string' && lease.worktreeId.length > 0))
    )
  ) {
    throw new Error('Invalid governor lease state');
  }
  return state.leases.map((lease) => ({ host: 'local', ...lease }));
}

function workerHashes(worker) {
  if (!worker) return [];
  return [
    ...new Set([
      worker.handleHash,
      worker.terminalHash,
      ...worktreeAgentHashes(worker),
      ...handleHashes(worker.agentTerminalHandle),
      ...handleHashes(worker.sessionId)
    ].filter(Boolean))
  ];
}

function leaseWorktree(lease, worktrees, canonicalHost, worker) {
  const host = canonicalHost(lease.host ?? 'local');
  const onHost = (row) => canonicalHost(row.host ?? row.hostId ?? host) === host;
  if (lease.worktreeId) {
    return worktrees.find((row) => onHost(row) && (row.worktreeId ?? row.id) === lease.worktreeId);
  }
  if (!lease.dispatchId && lease.terminalHash) {
    return worktrees.find((row) => onHost(row) &&
      row.agents?.some((agent) => worktreeAgentHashes(agent).includes(lease.terminalHash)));
  }
  if (worker) {
    const hashes = workerHashes(worker);
    const workerKeys = workspaceKeys(
      worker.worktreeId, worker.workspace?.id, worker.workspace?.path, worker.workspace, worker.worktree
    );
    return worktrees.find((row) => {
      if (!onHost(row)) return false;
      if (hashes.length && row.agents?.some((agent) => worktreeAgentHashes(agent).some((h) => hashes.includes(h)))) {
        return true;
      }
      if (workerKeys.length) {
        const rowKeys = workspaceKeys(row.worktreeId, row.id, row.path);
        return rowKeys.some((key) => workerKeys.includes(key));
      }
      return false;
    });
  }
  return undefined;
}

export function pruneLeases(
  leases,
  workers,
  now,
  worktrees = [],
  unavailableHosts = [],
  canonicalHost = (host) => host
) {
  const byDispatch = new Map(workers.map((worker) => [worker.dispatchId, worker]));
  return leases.filter((lease) => {
    const worker = lease.dispatchId ? byDispatch.get(lease.dispatchId) : undefined;
    if (
      worker &&
      (worker.liveness === 'exited' || SETTLED_STATES.has(worker.outcome) || SETTLED_STATES.has(worker.state))
    )
      return false;
    const status = worktreeLeaseStatus(lease, worktrees, canonicalHost, worker);
    if (status === 'idle') return false;
    if (lease.expiresAt > now) return true;

    // Lease has expired (expiresAt <= now). Keep it only while backed by an
    // actively working agent/worker — never for an idle, ready, or live terminal.
    if (status === 'working') return true;
    if (worker) {
      if (worker.state === 'working') return true;
      if (
        worker.state === 'running' &&
        status === null &&
        !leaseWorktree(lease, worktrees, canonicalHost, worker) &&
        now - lease.expiresAt <= EXPIRED_RUNNING_GRACE_MS
      ) {
        return true;
      }
      return false;
    }
    return Boolean(
      (lease.dispatchId || lease.worktreeId || lease.terminalHash) &&
      unavailableHosts.includes(canonicalHost(lease.host ?? 'local')) &&
      now - lease.expiresAt <= EXPIRED_UNAVAILABLE_GRACE_MS
    );
  });
}

function worktreeLeaseStatus(lease, worktrees, canonicalHost, worker) {
  const row = leaseWorktree(lease, worktrees, canonicalHost, worker);
  if (!row) return null;
  const candidateHashes = [lease.terminalHash, ...workerHashes(worker)].filter(Boolean);
  const agent = (row.agents ?? []).find((candidate) =>
    worktreeAgentHashes(candidate).some((hash) => candidateHashes.includes(hash))
  );
  if (agent) {
    if (isWorkingChatAgent(agent)) return 'working';
    return isSettledChat(chatStatus(agent)) ? 'idle' : null;
  }
  if (row.status === 'working') return 'working';
  // An open setup shell can make the worktree active before its chat is visible.
  return isSettledChat(row.status) ? 'idle' : null;
}

export const isActiveChat = (status) =>
  ['working', 'waiting', 'blocked', 'permission'].includes(status) || ACTIVE_STATES.has(status);
export const isSettledChat = (status) =>
  status === 'done' || status === 'completed' || SETTLED_WORKTREE_STATES.has(status);
export const chatStatus = (agent, row) =>
  agent?.state ?? agent?.mainAgent?.state ?? agent?.status ?? agent?.activity?.status ?? row?.status;

export function isActiveChatAgent(agent, statusOf = chatStatus) {
  return (
    isActiveChat(statusOf(agent)) ||
    (Array.isArray(agent?.children) && agent.children.some((child) => isActiveChatAgent(child, statusOf)))
  );
}

export function isWorkingChatAgent(agent, statusOf = chatStatus) {
  return (
    statusOf(agent) === 'working' ||
    (Array.isArray(agent?.children) && agent.children.some((child) => isWorkingChatAgent(child, statusOf)))
  );
}

function workspaceKeys(...values) {
  return values
    .map(normal)
    .filter(Boolean)
    .flatMap((value) => {
      const key = value.replace(/^(?:id|worktree|path):/, '');
      return [key, key.split('::').at(-1)];
    });
}

// Orca bot home folders host lightweight coordinator chats, not coding workers.
export function isBotFolder(row) {
  return (
    row?.kind === 'folder' ||
    [row?.worktreeId, row?.id].some((id) => typeof id === 'string' && id.startsWith('folder:')) ||
    (typeof row?.path === 'string' && /(?:^|[\\/])\.orca[\\/]bots[\\/]/.test(row.path))
  );
}

// Count active chats on bot home folders. They are informational and never occupy a worker slot.
export function activeBotChatCount(host, worktrees, canonicalHost = (name) => name) {
  const target = canonicalHost(host);
  const seen = new Set();
  let count = 0;
  for (const row of worktrees) {
    if (!isBotFolder(row) || canonicalHost(row.host ?? row.hostId ?? 'local') !== target) continue;
    const active = (row.agents ?? []).filter((agent) => isActiveChatAgent(agent, (entry) => chatStatus(entry, row)));
    if (!row.agents?.length) {
      if (isActiveChat(row.status)) count++;
      continue;
    }
    for (const agent of active) {
      const hashes = [agent.handleHash, agent.terminalHash, ...worktreeAgentHashes(agent)].filter(Boolean);
      if (hashes.some((hash) => seen.has(hash))) continue;
      hashes.forEach((hash) => seen.add(hash));
      count++;
    }
  }
  return count;
}

export function activeHostCount(host, workers, worktrees, leases, canonicalHost = (name) => name, { includeBots = false } = {}) {
  const target = canonicalHost(host);
  const onHost = (row) => canonicalHost(row.host ?? row.hostId ?? 'local') === target;
  const overlaps = (left, right) => left.some((key) => right.includes(key));
  const liveWorkers = [];
  for (const worker of workers.filter(onHost).filter(isActiveWorker)) {
    const hashes = [
      worker.handleHash,
      worker.terminalHash,
      ...worktreeAgentHashes(worker),
      ...handleHashes(worker.agentTerminalHandle),
      ...handleHashes(worker.sessionId)
    ].filter(Boolean);
    if (
      liveWorkers.some(
        (other) => (worker.dispatchId && worker.dispatchId === other.dispatchId) || overlaps(hashes, other.hashes)
      )
    )
      continue;
    liveWorkers.push({
      dispatchId: worker.dispatchId,
      hashes,
      workspaces: workspaceKeys(
        worker.workspace,
        worker.workspace?.id,
        worker.workspace?.path,
        worker.worktree,
        worker.worktreeId
      )
    });
  }

  const chats = [];
  for (const row of worktrees.filter(onHost)) {
    if (!includeBots && isBotFolder(row)) continue;
    const workspaces = workspaceKeys(row.worktreeId, row.id, row.path);
    for (const agent of row.agents ?? []) {
      if (!isActiveChatAgent(agent, (entry) => chatStatus(entry, row))) continue;
      const hashes = [agent.handleHash, agent.terminalHash, ...worktreeAgentHashes(agent)].filter(Boolean);
      if (!chats.some((chat) => overlaps(hashes, chat.hashes))) chats.push({ hashes, workspaces });
    }
    if (!row.agents?.length && isActiveChat(row.status)) chats.push({ hashes: [], workspaces });
  }

  // Match known handles first, then pair unmatched records by workspace one at a time.
  const matchedWorkers = new Set();
  const unmatchedChats = chats.filter((chat) => {
    const worker = liveWorkers.find(({ hashes }) => overlaps(chat.hashes, hashes));
    if (worker) matchedWorkers.add(worker);
    return !worker;
  });
  let count = liveWorkers.length;
  for (const chat of unmatchedChats) {
    const worker = liveWorkers.find(
      (entry) => !matchedWorkers.has(entry) && overlaps(chat.workspaces, entry.workspaces)
    );
    if (worker) matchedWorkers.add(worker);
    else count++;
  }

  const sessions = [...liveWorkers, ...chats];
  const unrepresentedLeases = leases.filter((lease) => {
    if (!onHost(lease) || liveWorkers.some(({ dispatchId }) => lease.dispatchId && lease.dispatchId === dispatchId))
      return false;
    const leaseWorkspaces = workspaceKeys(lease.worktreeId);
    return !sessions.some(
      ({ hashes, workspaces }) =>
        hashes.includes(lease.terminalHash) ||
        ((!lease.terminalHash || !hashes.length) && overlaps(workspaces, leaseWorkspaces))
    );
  });
  return count + unrepresentedLeases.length;
}

// Browser work is admitted only through the governor, so its leases are the count.
// Callers pass pruned leases: settled and expired work has already been dropped.
export function activeBrowserCount(host, leases, canonicalHost = (name) => name) {
  const target = canonicalHost(host);
  return leases.filter((lease) => lease.browser && canonicalHost(lease.host ?? 'local') === target).length;
}

export function writeGovernorState(file, leases) {
  writeAtomicState(file, { version: 1, leases });
}

export async function withStateLock(file, work, waitMs = 6_000) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const start = performance.now();
  let fd;
  while (fd === undefined) {
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST' || performance.now() - start >= waitMs) throw error;
      await delay(25);
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
    return await work();
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

export function runOrca(
  args,
  { env = process.env, cwd = process.cwd(), exec = execFileSync, timeout = 12_000, stdin = 'ignore', input } = {}
) {
  return exec(command(env), args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: [stdin, 'pipe', 'pipe'],
    timeout,
    input,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    shell: false
  });
}

// This function is serialized and runs on the paired host. Keep its output to quota and health fields.
function quotaProbe(health, codexAuth, memory) {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, ORCA_STRUCTURED_SESSION: '1' };
  for (const key of [
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE',
    'ORCA_REMOTE_PAIRING',
    'ORCA_TERMINAL_HANDLE',
    'ORCA_AGENT_SESSION_ID',
    'OPENROUTER_API_KEY'
  ])
    delete env[key];
  let result = null;
  try {
    const raw = execFileSync(
      env.ORCA_CLI_COMMAND ||
        (require('node:fs').existsSync('/Applications/Orca.app/Contents/Resources/bin/orca')
          ? '/Applications/Orca.app/Contents/Resources/bin/orca'
          : 'orca'),
      ['account', 'list', '--json'],
      { env, encoding: 'utf8', timeout: 8_000, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const reply = JSON.parse(raw);
    const rates = reply.result?.rateLimits;
    if (reply.ok !== true || !rates || typeof rates !== 'object' || Array.isArray(rates)) throw new Error();
    const window = (value) =>
      value == null
        ? value
        : {
            usedPercent: Number.isFinite(value.usedPercent) ? value.usedPercent : null,
            resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt : null,
            ...(Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {})
          };
    const { createHash } = require('node:crypto');
    const nonEmpty = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    const identityFor = (provider, rate) => {
      const section = reply.result?.[provider];
      const readingId = nonEmpty(rate?.usageMetadata?.readingAccount?.accountId);
      const activeId =
        readingId ??
        nonEmpty(section?.activeAccountIdsByRuntime?.host) ??
        nonEmpty(section?.activeAccountId) ??
        (provider === 'antigravity' ? nonEmpty(section?.selectedAccountId) : null);
      let rawId = null;
      if (activeId) {
        const accounts = Array.isArray(section?.accounts) ? section.accounts : [];
        const matched = accounts.find((entry) => entry?.id === activeId);
        rawId = matched
          ? provider === 'claude'
            ? nonEmpty(matched.organizationUuid)
            : provider === 'codex'
              ? nonEmpty(matched.providerAccountId)
              : (nonEmpty(matched.organizationUuid) ?? nonEmpty(matched.providerAccountId) ?? nonEmpty(matched.subject))
          : null;
      } else if (provider === 'claude') {
        rawId = nonEmpty(section?.systemDefaultOrganizationUuid) ?? nonEmpty(rate?.organizationUuid) ?? nonEmpty(rate?.providerAccountId);
      } else if (provider === 'codex') {
        rawId = nonEmpty(section?.systemDefault?.providerAccountId) ?? nonEmpty(rate?.providerAccountId);
      } else if (provider === 'antigravity') {
        rawId = nonEmpty(section?.currentAccount?.subject) ?? nonEmpty(rate?.organizationUuid) ?? nonEmpty(rate?.providerAccountId);
      } else {
        rawId = nonEmpty(rate?.providerAccountId) ?? nonEmpty(rate?.organizationUuid);
      }
      return rawId ? createHash('sha256').update(rawId).digest('hex') : undefined;
    };
    const statuses = ['ok', 'unavailable', 'error', 'loading', 'stale'];
    const failureKinds = [
      'rate-limited',
      'stale-token',
      'missing-credentials',
      'auth-error',
      'signed-out',
      'cli-unavailable',
      'network-error',
      'timeout',
      'unknown'
    ];
    const plans = ['free', 'prolite', 'plus', 'pro', 'max', 'max_5x', 'max_20x', 'team', 'business', 'enterprise'];
    const bucketIds = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];
    const bucketNames = [
      'Gemini Models · Weekly',
      'Gemini Models · Five Hour',
      'Claude and GPT models · Weekly',
      'Claude and GPT models · Five Hour',
      'Cursor Models',
      'Other Models'
    ];
    const codexMode = rates.codex ? codexAuth(require('node:child_process'), reply.result.codex, env) : null;
    result = {};
    for (const provider of ['codex', 'claude', 'antigravity', 'cursor']) {
      const rate = rates[provider];
      if (!rate || typeof rate !== 'object' || Array.isArray(rate)) continue;
      const apiKey =
        provider === 'codex' &&
        (codexMode === 'apikey' ||
          Boolean(process.env.CODEX_API_KEY) ||
          (codexMode !== 'chatgpt' && Boolean(process.env.OPENAI_API_KEY)));
      const meta = rate.usageMetadata && typeof rate.usageMetadata === 'object' ? rate.usageMetadata : null;
      const failureKind =
        meta && typeof meta.failureKind === 'string' && failureKinds.includes(meta.failureKind)
          ? meta.failureKind
          : undefined;
      const retryAtMs = meta && Number.isFinite(meta.retryAtMs) ? meta.retryAtMs : undefined;
      const accountIdentityHash = identityFor(provider, rate);
      result[provider] = {
        metered:
          apiKey ||
          rate.metered === true ||
          rate.authType === 'api_key' ||
          rate.apiSpend != null ||
          /api|pay.as.you.go|metered/i.test(rate.planType || '') ||
          Boolean(
            (provider === 'claude' && process.env.ANTHROPIC_API_KEY) ||
              (provider === 'cursor' && process.env.CURSOR_API_KEY) ||
              (provider === 'antigravity' && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY))
          ),
        status: rate.status === undefined ? undefined : statuses.includes(rate.status) ? rate.status : 'error',
        planType:
          typeof rate.planType === 'string' && plans.includes(rate.planType.toLowerCase()) ? rate.planType : undefined,
        ...(Number.isFinite(rate.updatedAt) ? { updatedAt: rate.updatedAt } : {}),
        ...(failureKind || retryAtMs !== undefined
          ? {
              usageMetadata: {
                ...(failureKind ? { failureKind } : {}),
                ...(retryAtMs !== undefined ? { retryAtMs } : {})
              }
            }
          : {}),
        ...(accountIdentityHash ? { accountIdentityHash } : {}),
        session: window(rate.session),
        weekly: window(rate.weekly),
        fableWeekly: window(rate.fableWeekly),
        monthly: window(rate.monthly),
        extraUsage: rate.extraUsage && { enabled: rate.extraUsage.enabled === true },
        buckets: Array.isArray(rate.buckets)
          ? rate.buckets
              .filter((entry) => entry && typeof entry === 'object')
              .map((entry) => ({
                id: bucketIds.includes(entry.id) ? entry.id : undefined,
                name: bucketNames.includes(entry.name) ? entry.name : undefined,
                ...window(entry)
              }))
          : undefined
      };
    }
  } catch {
    /* No raw account output or subprocess errors leave the host. */
  }
  const os = require('node:os');
  result = {
    ...result,
    health: {
      ...health(require('node:fs'), require('node:child_process'), process.platform, os.homedir()),
      ...memory(os)
    }
  };
  console.log('GOV_QUOTA_' + 'BEGIN\n' + JSON.stringify(result) + '\nGOV_QUOTA_' + 'END');
}

const probeSource = `(${quotaProbe})(${probeHealth}, ${probeCodexAuth}, ${probeMemory})`;
const probeCommand = "node -e '" + probeSource.replace(/\n\s*/g, ' ').replaceAll("'", "'\\''") + "'";

async function readRemoteQuotas(host, readSetups, readJson, timeoutMs, pollMs, healthByHost) {
  const setups = readSetups(host).filter(
    (row) =>
      row?.setupState === 'ready' &&
      row.hostId === 'local' &&
      typeof row.id === 'string' &&
      typeof row.path === 'string'
  );
  const setup = setups.find(({ kind }) => kind === 'folder') ?? setups[0];
  if (!setup) throw new Error('No ready Orca quota probe workspace');
  const terminalArgs = (action, ...args) => ['terminal', action, '--environment', host, ...args, '--json'];
  let handle;
  try {
    let created;
    try {
      created = readJson(
        terminalArgs(
          'create',
          '--worktree',
          `id:${setup.id}::${setup.path}`,
          '--title',
          'governor-quota-probe',
          '--command',
          probeCommand
        ),
        timeoutMs
      );
    } catch (error) {
      // A timed-out CLI can still have emitted the terminal receipt.
      try {
        const receipt = JSON.parse(error.stdout)?.result;
        handle = receipt?.terminal?.handle ?? receipt?.handle;
      } catch {
        /* The host did not return a usable handle. */
      }
      throw error;
    }
    handle = created.terminal?.handle ?? created.handle;
    if (typeof handle !== 'string' || !handle) throw new Error('Missing Orca quota probe handle');
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const { terminal } = readJson(
        terminalArgs('read', '--terminal', handle),
        Math.max(1, Math.ceil(deadline - performance.now()))
      );
      if (!Array.isArray(terminal?.tail) || !terminal.tail.every((row) => typeof row === 'string'))
        throw new Error('Invalid quota probe output');
      const lines = terminal.tail.map((row) => row.trim());
      const end = lines.lastIndexOf('GOV_QUOTA_END');
      if (end !== -1) {
        const begin = lines.lastIndexOf('GOV_QUOTA_BEGIN', end);
        if (begin === -1) throw new Error('Missing quota probe start marker');
        const snapshot = JSON.parse(terminal.tail.slice(begin + 1, end).join(''));
        const { health, ...rates } = record(snapshot) ? snapshot : {};
        if (record(health)) healthByHost.set(host, health);
        if (
          !Object.keys(rates).length ||
          !Object.entries(rates).every(
            ([provider, value]) => ['codex', 'claude', 'antigravity', 'cursor'].includes(provider) && record(value)
          )
        ) {
          throw new Error('Invalid remote quota snapshot');
        }
        return rates;
      }
      if (terminal.status === 'exited') break;
      await delay(Math.min(pollMs, Math.max(0, deadline - performance.now())));
    }
    throw new Error('Orca quota probe timed out');
  } finally {
    if (typeof handle === 'string' && handle) {
      const close = terminalArgs('close', '--terminal', handle);
      // Only retry cleanup. A lost response to creation must never open a second terminal.
      try {
        readJson(close, timeoutMs);
      } catch {
        readJson(close, timeoutMs);
      }
    }
  }
}

function workerPageRows(args, host, readJson, nameHost) {
  const workers = [];
  const cursors = new Set();
  let nextCursor;
  do {
    const page = readJson(nextCursor ? [...args, '--cursor', nextCursor] : args);
    if (
      !Array.isArray(page.workers) ||
      (page.scope && page.scope.source !== 'all') ||
      page.partial === true ||
      page.truncated === true ||
      page.partialHostErrors?.length ||
      page.warnings?.some((warning) => /incomplete|unavailable|failed|partial|unreachable|timed out/i.test(warning))
    ) {
      throw new Error('Incomplete Orca worker inventory');
    }
    for (const worker of page.workers) {
      if (!record(worker) || !safeDispatch(worker.dispatchId)) throw new Error('Invalid Orca worker');
      workers.push({ ...worker, host: !worker.host || worker.host === 'local' ? host : nameHost(worker.host) });
    }
    nextCursor = page.nextCursor ?? page.page?.nextCursor;
    if (!nextCursor && (page.hasMore || page.page?.hasMore)) throw new Error('Missing Orca worker cursor');
    if (nextCursor && (typeof nextCursor !== 'string' || cursors.has(nextCursor)))
      throw new Error('Invalid Orca worker cursor');
    cursors.add(nextCursor);
  } while (nextCursor);
  return workers;
}

const readyGit = (row) =>
  row?.setupState === 'ready' &&
  row.kind === 'git' &&
  row.hostId === 'local' &&
  typeof row.repoId === 'string' &&
  row.repoId;
const repoKey = (selector) => {
  const id = selector.replace(/^id:/, '');
  return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ? id.toLowerCase() : id;
};
const matchesRepo = (row, selector) =>
  Boolean(selector) &&
  (repoKey(row.repoId) === repoKey(selector) ||
    [row.name, row.displayName].some((name) => name && (selector === name || selector === 'name:' + name)) ||
    Boolean(row.path && (selector === row.path || selector === 'path:' + row.path)));
const uniqueRepo = (rows) => (rows.length === 1 ? 'id:' + rows[0].repoId : null);
const exactRepo = (rows, selector) => uniqueRepo(rows.filter((row) => matchesRepo(row, selector)));

export function createOrcaReaders(options = {}) {
  const inventoryEnv = { ...withoutCredentials(options.env ?? process.env), ORCA_STRUCTURED_SESSION: '1' };
  for (const key of [
    'ORCA_TERMINAL_HANDLE',
    'ORCA_AGENT_SESSION_ID',
    'ORCA_DISPATCH_ID',
    'ORCA_TASK_ID',
    'ORCA_AGENT_SESSION_TOOL_TOKEN',
    'ORCA_SHARED_TOOL_PROCESS_PROVIDER',
    'ORCA_BOT_TOOLS_TOKEN',
    'ORCA_MCP_TOKEN',
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE',
    'ORCA_REMOTE_PAIRING',
    'OPENROUTER_API_KEY'
  ])
    delete inventoryEnv[key];
  const readJson = (args, timeout = options.timeout) => {
    const reply = JSON.parse(runOrca(args, { ...options, env: inventoryEnv, timeout }));
    if (reply?.ok === false || !record(reply?.result)) throw new Error('Invalid Orca response');
    return reply.result;
  };
  let environments;
  const discover = () => {
    if (environments) return environments;
    const result = readJson(['environment', 'list', '--json']);
    if (!Array.isArray(result.environments) || !result.environments.every((env) => safeHost(env?.id))) {
      throw new Error('Invalid Orca environment list');
    }
    environments = result.environments;
    return environments;
  };
  const findEnv = (host) =>
    environments?.find(({ id, name }) => id === host || `runtime:${id}` === host || name === host);
  const nameHost = (host) => {
    const env = findEnv(host);
    if (!env) return host;
    return safeHost(env.name) && environments.filter(({ name }) => name === env.name).length === 1 ? env.name : env.id;
  };
  const pairedHosts = (explicit, unavailable) => {
    let hosts = [];
    try {
      hosts = discover().map(({ id }) => id);
    } catch {
      unavailable.add('paired-environments');
    }
    if (explicit && explicit !== 'local' && !hosts.includes(findEnv(explicit)?.id)) hosts.push(explicit);
    return hosts.filter((host) => host !== 'local');
  };
  const setupsByHost = new Map();
  const healthByHost = new Map();
  const readSetups = (host) => {
    if (!setupsByHost.has(host)) {
      const { setups } = readJson(['project', 'setups', '--environment', host, '--json']);
      if (!Array.isArray(setups)) throw new Error('Invalid Orca project setups');
      const retired = options.config?.hosts?.[host]?.retiredRepoIds ?? [];
      setupsByHost.set(
        host,
        setups.filter((row) => {
          const id = typeof row?.repoId === 'string' ? repoKey(row.repoId) : null;
          return row && !retired.some((item) => repoKey(item) === id);
        })
      );
    }
    return setupsByHost.get(host);
  };
  return {
    readQuotas(host = 'local') {
      if (host === 'local') {
        const reply = readJson(['account', 'list', '--json']);
        const rates = reply.rateLimits;
        if (!record(rates)) return rates;
        const enriched = { ...rates };
        for (const provider of ['codex', 'claude', 'antigravity', 'cursor']) {
          const rate = rates[provider];
          if (!record(rate)) continue;
          const identityHash =
            (typeof rate.accountIdentityHash === 'string' && HASH.test(rate.accountIdentityHash)
              ? rate.accountIdentityHash.toLowerCase()
              : null) ?? hashAccountIdentity(extractProviderAccountId(provider, reply, rate));
          if (identityHash || 'organizationUuid' in rate || 'providerAccountId' in rate) {
            const { organizationUuid: _org, providerAccountId: _acct, ...rest } = rate;
            enriched[provider] = identityHash ? { ...rest, accountIdentityHash: identityHash } : rest;
          }
        }
        return enriched;
      }
      if (options.dryRun) return undefined;
      healthByHost.delete(host);
      return readRemoteQuotas(
        host,
        readSetups,
        readJson,
        options.probeTimeoutMs ?? 12_000,
        options.probePollMs ?? 200,
        healthByHost
      );
    },
    // A paired host reports health with its quota probe, so read its quotas first.
    readHealth(host = 'local') {
      return host === 'local' ? readLocalHealth() : (healthByHost.get(host) ?? null);
    },
    currentRepo() {
      const row = readJson(['worktree', 'current', '--environment', 'local', '--json']).worktree;
      return row?.repoId ? 'id:' + row.repoId : undefined;
    },
    resolveRemoteRepo(selector, host) {
      if (!selector) return null;
      const target = readSetups(host).filter(readyGit);
      const mapping = Object.entries(options.config?.hosts?.[host]?.repos ?? {});
      const targetsFor = (id) =>
        [...new Set(mapping.filter(([from]) => repoKey(from) === repoKey(id)).map(([, to]) => repoKey(to)))];
      const mappedRepo = (ids) =>
        ids.length === 1 ? uniqueRepo(target.filter((row) => repoKey(row.repoId) === ids[0])) : null;
      const direct = targetsFor(selector);
      if (direct.length) return mappedRepo(direct);
      let local;
      try {
        local = readSetups('local').filter(readyGit).filter((row) => matchesRepo(row, selector));
      } catch {
        return exactRepo(target, selector);
      }
      if (local.length > 1) return null;
      if (local.length === 1) {
        const mapped = targetsFor(local[0].repoId);
        if (mapped.length) return mappedRepo(mapped);
      }
      const exact = exactRepo(target, selector);
      if (exact || !local.length) return exact;
      const names = [local[0].displayName, local[0].name].filter(Boolean);
      return uniqueRepo(target.filter((row) => names.includes(row.displayName) || names.includes(row.name)));
    },
    readWorkerIdentity(dispatchId, host = 'local') {
      const { dispatch, worker } = readJson([
        'orchestration',
        'worker-show',
        '--environment',
        host,
        '--dispatch',
        dispatchId,
        '--full',
        '--json'
      ]);
      if (dispatch?.id !== dispatchId || worker?.dispatchId !== dispatchId)
        throw new Error('Unknown Orca worker identity');
      const paneSession = /^structured-agent-session-([^:]+):/.exec(dispatch.assigneePaneKey)?.[1];
      const effects = Array.isArray(worker.effects) ? worker.effects : [];
      const sessions = effects
        .filter(({ kind, role }) => kind === 'terminal' && role === 'agent')
        .map(({ sessionId }) => orcaSessionId(sessionId));
      return {
        terminals: [dispatch.assigneeHandle, worker.agentTerminalHandle].filter(Boolean),
        sessions: [paneSession, ...sessions].filter(Boolean)
      };
    },
    resolveWorkspace(selector, host = 'local') {
      const worktree = readJson(['worktree', 'show', '--environment', host, '--worktree', selector, '--json']).worktree;
      if (typeof worktree?.path === 'string') return worktree.path;
      if (typeof worktree?.id === 'string')
        return worktree.id.startsWith('folder:') ? worktree.id : `id:${worktree.id}`;
      throw new Error('Unknown Orca workspace');
    },
    readWorkers(explicit) {
      const workers = new Map();
      const unavailable = new Set();
      const hosts = pairedHosts(explicit, unavailable);
      const read = (host, aggregate = false) => {
        const args = [
          'orchestration',
          'worker-list',
          '--environment',
          host,
          ...(aggregate ? ['--include-remote'] : []),
          '--json'
        ];
        for (const worker of workerPageRows(args, nameHost(host), readJson, nameHost)) {
          const previous = workers.get(worker.dispatchId);
          if (!previous || isActiveWorker(worker) || !isActiveWorker(previous)) {
            workers.set(worker.dispatchId, { ...previous, ...worker });
          }
        }
      };
      try {
        read('local', true);
      } catch {
        try {
          read('local');
        } catch {
          unavailable.add('local');
        }
      }
      for (const host of hosts) {
        try {
          read(host);
        } catch {
          unavailable.add(nameHost(host));
        }
      }
      return { workers: [...workers.values()], unavailableHosts: [...unavailable] };
    },
    readWorktreeChats(explicit) {
      const unavailable = new Set();
      const worktrees = new Map();
      const hosts = pairedHosts(explicit, unavailable);
      const read = (host) => {
        const result = readJson(['worktree', 'ps', '--environment', host, '--limit', '1000', '--json']);
        if (
          !Array.isArray(result.worktrees) ||
          result.truncated ||
          result.partial ||
          result.totalCount > result.worktrees.length ||
          !result.worktrees.every(
            (row) =>
              record(row) && (row.agents === undefined || (Array.isArray(row.agents) && row.agents.every(record)))
          )
        )
          throw new Error('Incomplete Orca worktree inventory');
        for (const row of result.worktrees) {
          const id = row.worktreeId ?? row.id ?? row.path;
          const owner = !row.hostId || row.hostId === 'local' ? nameHost(host) : nameHost(row.hostId);
          if (id) worktrees.set(JSON.stringify([owner, id]), { ...row, host: owner });
        }
        return result.hostScope;
      };
      let scope;
      try {
        scope = read('local');
      } catch {
        unavailable.add('local');
      }
      for (const host of hosts) {
        if (scope?.hostIds?.includes(`runtime:${host}`) && !scope.omittedHostIds?.includes(`runtime:${host}`)) continue;
        try {
          read(host);
        } catch {
          unavailable.add(nameHost(host));
        }
      }
      return { worktrees: [...worktrees.values()], unavailableHosts: [...unavailable] };
    },
    canonicalHost: nameHost,
    readAutomationPrompt(id) {
      const { automation } = readJson(['automations', 'show', id, '--environment', 'local', '--json']);
      if (automation?.id !== id || typeof automation.prompt !== 'string' || !automation.prompt.trim()) {
        throw new Error('Invalid saved automation prompt');
      }
      return automation.prompt;
    }
  };
}

function orcaSessionId(value) {
  return typeof value === 'string' ? value.replace(/^(?:orca_session_id:|structured-agent-session-)/, '') : '';
}

export function callerIdentity(env, from) {
  const session = orcaSessionId(env.ORCA_AGENT_SESSION_ID);
  return {
    session,
    handles: [from, env.ORCA_TERMINAL_HANDLE, session, session && `orca_session_id:${session}`].filter(Boolean),
    dispatchId: safeDispatch(env.ORCA_DISPATCH_ID?.replace(/^dispatch:/, '')),
    structured: env.ORCA_STRUCTURED_SESSION === '1'
  };
}

export function isLeasedCaller(env, leases, from) {
  const caller = callerIdentity(env, from);
  const hashes = caller.handles.flatMap(handleHashes);
  return leases.some(
    ({ dispatchId, terminalHash }) => (dispatchId && dispatchId === caller.dispatchId) || hashes.includes(terminalHash)
  );
}

export async function governedCallerReason(caller, leases, workers, worktrees, readWorkerIdentity, canonicalHost) {
  if (!leases.length || (!caller.handles.length && !caller.dispatchId && !caller.structured)) return null;
  const bound = new Set(leases.map(({ dispatchId }) => dispatchId).filter(Boolean));
  if (workers.some(({ terminal, dispatchId }) => caller.handles.includes(terminal) && bound.has(dispatchId))) {
    return 'governed_worker_identity';
  }
  // Orca can start a worker before returning its dispatch receipt.
  if (leases.some(({ dispatchId, terminalHash }) => !dispatchId && !terminalHash)) {
    return 'orca_caller_identity_unverified';
  }

  const hashes = caller.handles.flatMap(handleHashes);
  for (const lease of leases) {
    const { dispatchId, terminalHash, worktreeId, host = 'local' } = lease;
    if (!dispatchId) {
      const agents = leaseWorktree(lease, worktrees, canonicalHost)?.agents ?? [];
      const agent = agents.find((row) => worktreeAgentHashes(row).includes(terminalHash));
      if (!agent && worktreeId) return 'orca_caller_identity_unverified';
      if (agent && worktreeAgentHashes(agent).some((hash) => hashes.includes(hash))) return 'governed_worker_identity';
      continue;
    }
    try {
      const { terminals, sessions } = await readWorkerIdentity(dispatchId, host);
      if ([...terminals, ...sessions].flatMap(handleHashes).some((hash) => hashes.includes(hash))) {
        return 'governed_worker_identity';
      }
      if ((caller.session && !sessions.length) || (!caller.session && (!caller.handles.length || !terminals.length))) {
        return 'orca_caller_identity_unverified';
      }
    } catch {
      return 'orca_caller_identity_unverified';
    }
  }
  return null;
}

export function createLease(decision, now, ttl) {
  return {
    id: `lease_${randomUUID()}`,
    dedupKey: decision.dedupKey,
    modelId: decision.selected?.id,
    fable: canonicalModel(decision.selected?.id) === FABLE,
    host: decision.host ?? 'local',
    priority: PRIORITIES.includes(decision.priority) ? decision.priority : 'normal',
    ...(decision.browser ? { browser: true } : {}),
    expiresAt: now + ttl,
    dispatchId: null,
    terminalHash: null
  };
}

export function startReceipt(raw) {
  try {
    const json = JSON.parse(raw);
    const receipt = json?.result;
    const dispatchId = safeDispatch(receipt?.dispatchId);
    const handle = receipt?.terminal?.handle ?? receipt?.terminalHandle ?? receipt?.agentTerminalHandle ??
      receipt?.sessionHandle ?? receipt?.terminal;
    if (dispatchId)
      return {
        dispatchId,
        sessionId: receipt.sessionId ?? receipt.terminal?.sessionId,
        terminalHandle: handle,
        terminalHash: handleHashes(handle)[0] ?? null,
        worktree: receipt.worktree ?? receipt.workspace,
        worktreePath: receipt.worktreePath ?? receipt.workspacePath,
        worktreeId: receipt.worktreeId ?? receipt.workspaceId ?? receipt.worktree?.id ?? receipt.workspace?.id,
        confirmed: json.ok !== false && ['starting', 'ready', 'running'].includes(receipt.state)
      };
  } catch {
    /* An unconfirmed start keeps its provisional lease. */
  }
  return null;
}

export function normalizeInventory(snapshot, field, failedHost = 'local') {
  const rows = Array.isArray(snapshot) ? snapshot : snapshot?.[field];
  const unavailableHosts = Array.isArray(snapshot) ? [] : (snapshot?.unavailableHosts ?? []);
  if (
    !Array.isArray(rows) ||
    !rows.every(record) ||
    !Array.isArray(unavailableHosts) ||
    !unavailableHosts.every(safeHost)
  ) {
    return { rows: [], unavailableHosts: [failedHost] };
  }
  return { rows, unavailableHosts };
}

// Count a dispatched worker and its chat/lease once. When Orca omits the
// model on a chat, its bound lease supplies the missing model identity.
export function modelCounts(workers, worktrees, leases, canonicalHost = (name) => name) {
  const idFor = (row) => {
    const agent = [row.agent, row.agentType, row.provider].find((value) => typeof value === 'string') ?? '';
    const model = [row.modelId, row.model].find((value) => typeof value === 'string') ?? '';
    const key = agent.includes('/') ? agent : model.includes('/') ? model : agent + '/' + model;
    if (Object.hasOwn(MODEL_POLICY, key)) return canonicalModel(key);
    if (/fable/i.test(key)) return FABLE;
    const match = Object.keys(MODEL_POLICY).find((id) => id.endsWith('/' + model) || id.endsWith('/' + agent));
    return canonicalModel(match);
  };
  const counts = {};
  const hosts = new Set(
    [...workers, ...worktrees, ...leases].map((row) => canonicalHost(row.host ?? row.hostId ?? 'local'))
  );
  const groups = new Set([...workers, ...worktrees.flatMap((row) => row.agents ?? [])].map(idFor));
  for (const lease of leases) groups.add(canonicalModel(lease.modelId ?? (lease.fable ? FABLE : null)));
  for (const id of groups) {
    if (!id) continue;
    const matching = workers.filter((row) => idFor(row) === id);
    const chats = worktrees
      .map((row) => ({ ...row, agents: row.agents?.filter((agent) => idFor(agent) === id) }))
      .filter((row) => row.agents?.length);
    const reservations = leases.filter((row) => canonicalModel(row.modelId ?? (row.fable ? FABLE : null)) === id);
    counts[id] = 0;
    for (const host of hosts) counts[id] += activeHostCount(host, matching, chats, reservations, canonicalHost, { includeBots: true });
  }
  return counts;
}
