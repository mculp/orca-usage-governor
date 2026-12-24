import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { MAX_COMPUTE_LEASE_TTL_MS, normalizeConfig, readConfig, runtimePaths } from './config.mjs';
import {
  acquireComputeLease,
  classifyComputeWorkload,
  COMPUTE_RETRY_AFTER_SEC,
  computeOwner,
  endedReservations,
  evaluateHostCompute,
  isComputeLeaseId,
  readComputeLeases,
  releaseComputeLease,
  renewComputeLease,
  selectComputeHost,
  summarizeHostCompute
} from './compute.mjs';
import {
  activeBrowserCount, callerIdentity, createOrcaReaders, handleHashes, PRIORITIES, readGovernorState
} from './fleet.mjs';
import { healthReason, hostLimits } from './health.mjs';

const LEASE_ENV = 'ORCA_GOVERNOR_COMPUTE_LEASE';
const LOCAL_POLL_MS = 2000;
export const EXIT_NOT_RUN = 75;

function setup(dependencies) {
  const { env = process.env, now = Date.now } = dependencies;
  const config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
  const paths = runtimePaths({}, env);
  const readers = { ...createOrcaReaders({ ...dependencies, env, config }), ...dependencies };
  const governorLeases = () => readGovernorState(paths.stateFile);
  const computeLeases = (options) => {
    const leases = readComputeLeases(paths.computeLeaseFile, { now, ...options });
    const ended = endedReservations(leases, governorLeases(), now());
    return leases.filter((lease) => !ended.includes(lease));
  };
  return { env, now, config, readers, file: paths.computeLeaseFile, governorLeases, computeLeases };
}

async function attempt(work) {
  try {
    return (await work()) ?? null;
  } catch {
    return null;
  }
}

function browserCount(context, name) {
  const { governorLeases, now, readers } = context;
  return activeBrowserCount(name, governorLeases().filter(({ expiresAt }) => expiresAt > now()), readers.canonicalHost);
}

// A paired host answers with one quota probe that also carries health and compute counts.
async function readHost(context, name, repo) {
  const { config, readers } = context;
  if (name !== 'local') await attempt(() => readers.readQuotas(name));
  const health = await attempt(() => readers.readHealth(name));
  const compute = await attempt(() => readers.readCompute(name));
  return {
    available: name === 'local' || health !== null || compute !== null,
    health,
    compute,
    activeBrowser: browserCount(context, name),
    blockedReason: healthReason(health, hostLimits(config, name)),
    repoMapped: name !== 'local' && Boolean(repo) && Boolean(await attempt(() => readers.resolveRemoteRepo(repo, name)))
  };
}

async function readFleet(context, names, repo) {
  const hosts = {};
  for (const name of names) hosts[name] = await readHost(context, name, repo);
  return { hosts };
}

const hostNames = ({ config }) => ['local', ...Object.keys(config.hosts).filter((name) => name !== 'local')];

function targetsFor(context, requestedHost, kind) {
  if (!kind.isHeavyCompute) return [];
  if (requestedHost) return requestedHost === 'local' || Object.hasOwn(context.config.hosts, requestedHost) ? [requestedHost] : [];
  const { autoOffloadHeavy } = context.config.policy.compute;
  return hostNames(context).filter((name) => name === 'local' ||
    (autoOffloadHeavy && context.config.hosts[name].autoOffload !== false));
}

export async function computeStatus(dependencies = {}) {
  const context = setup(dependencies);
  const { config, now } = context;
  const leases = context.computeLeases();
  const fleet = await readFleet(context, hostNames(context));
  return {
    refreshedAt: now(),
    policy: config.policy.compute,
    hosts: Object.fromEntries(Object.entries(fleet.hosts).map(([name, state]) => {
      const row = evaluateHostCompute(name, config.hosts[name], state, leases, config.policy);
      return [name, {
        available: row.available,
        telemetryKnown: row.telemetryKnown,
        ...summarizeHostCompute(row),
        activeHeavyEval: row.effectiveHeavyEval,
        maxConcurrentHeavyEval: row.maxConcurrentHeavyEval,
        activeBrowser: row.activeBrowser,
        exclusiveHeavyWithBrowser: row.exclusiveHeavyWithBrowser,
        blenderReady: row.blenderReady
      }];
    })),
    leases: leases.map(({ pid, ...lease }) => lease)
  };
}

export async function computePlace({ workload, needsBlender, repo, priority = 'normal', on }, dependencies = {}) {
  const context = setup(dependencies);
  const kind = classifyComputeWorkload({ workload, needsBlender });
  const requestedHost = on === 'auto' ? undefined : on;
  const fleetState = await readFleet(context, targetsFor(context, requestedHost, kind), repo);
  return selectComputeHost({
    workload: kind, priority, repo, requestedHost, config: context.config, fleetState, leases: context.computeLeases()
  });
}

// A job started inside a leased job continues it: `compute exec` passes its lease to the
// child, and a governed worker holds the reservation made when it was launched.
function ownLeases({ env, governorLeases }, leases) {
  const caller = callerIdentity(env);
  const hashes = caller.handles.flatMap(handleHashes);
  const worker = governorLeases().find(({ dispatchId, terminalHash }) =>
    (dispatchId && dispatchId === caller.dispatchId) || (terminalHash && hashes.includes(terminalHash)));
  const inherited = isComputeLeaseId(env[LEASE_ENV]) && leases.find(({ leaseId }) => leaseId === env[LEASE_ENV]);
  let lease = inherited || (worker && leases.find(({ owner }) => owner === computeOwner(worker.id)));
  const nested = Boolean(inherited);
  const chain = [];
  while (lease && !chain.includes(lease.leaseId)) {
    chain.push(lease.leaseId);
    const { parentLeaseId } = lease;
    lease = leases.find(({ leaseId }) => leaseId === parentLeaseId);
  }
  return { chain, nested };
}

export async function acquireCompute(
  { workload, needsBlender, host, owner, ttlMs, waitMs = 0, pid = null, localOnlyPlacement = false }, dependencies = {}
) {
  const context = setup(dependencies);
  const { config, env, now, readers, file } = context;
  const kind = classifyComputeWorkload({ workload, needsBlender });
  const requestedHost = host === 'auto' ? undefined : host;
  if (!kind.isHeavyCompute || !config.policy.compute.enabled) {
    const placement = selectComputeHost({ workload: kind, requestedHost, config });
    return { acquired: true, lease: null, placement: { ...placement, host: placement.host ?? 'local' } };
  }
  const session = handleHashes(env.ORCA_AGENT_SESSION_ID ?? env.ORCA_TERMINAL_HANDLE)[0];
  const deadline = performance.now() + waitMs;
  const targets = targetsFor(context, requestedHost, kind);
  let fleetState;
  let readAt = -Infinity;
  for (;;) {
    // Opening a probe on a paired host is slow, so reuse its reading while waiting.
    if (performance.now() - readAt >= COMPUTE_RETRY_AFTER_SEC * 1000) {
      fleetState = await readFleet(context, targets);
      readAt = performance.now();
    } else if (targets.includes('local')) fleetState.hosts.local = await readHost(context, 'local');
    const own = ownLeases(context, context.computeLeases());
    const result = await acquireComputeLease({
      file,
      workload: kind.isBlenderWorkload && kind.workload === 'heavy_render' ? 'blender' : kind.workload,
      owner: owner ?? (session ? 'session-' + session.slice(0, 12) : 'cli'),
      pid,
      parentLeaseId: own.chain[0],
      ttlMs: ttlMs ?? config.policy.compute.defaultLeaseTtlMs,
      now,
      env,
      place(current) {
        const ended = endedReservations(current, context.governorLeases(), now());
        const leases = current.filter((lease) => !ended.includes(lease) && !own.chain.includes(lease.leaseId));
        const { hosts } = fleetState;
        // Count local processes again under the lock, so a job that started meanwhile is seen.
        const local = hosts.local && {
          ...hosts.local, compute: readers.readCompute('local', own.nested ? { ignorePid: process.pid } : {})
        };
        const placement = selectComputeHost({
          workload: kind, requestedHost, config, fleetState: { ...hosts, ...(local ? { local } : {}) }, leases
        });
        return localOnlyPlacement && placement.allowed && placement.host !== 'local'
          ? { ...placement, allowed: false, action: 'compute_remote_placement', placedOn: placement.host } : placement;
      }
    });
    const remaining = deadline - performance.now();
    if (result.acquired || result.placement.placedOn || remaining <= 0) return result;
    await delay(Math.min(remaining, LOCAL_POLL_MS));
  }
}

const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function runLeased(command, { lease, host, ttlMs, file, env, cwd, now, stdio = 'inherit' }) {
  const [program, args] = host === 'local'
    ? [command[0], command.slice(1)]
    : ['ssh', ['-o', 'BatchMode=yes', '--', host, command.map(shellQuote).join(' ')]];
  let heartbeat;
  let killTimer;
  let child;
  const forward = (signal) => {
    child?.kill(signal);
    killTimer ??= setTimeout(() => child?.kill('SIGKILL'), 10_000);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, forward);
  try {
    if (lease) {
      heartbeat = setInterval(() => {
        void renewComputeLease({ file, leaseId: lease.leaseId, ttlMs, now }).catch(() => {});
      }, Math.max(250, Math.min(60_000, ttlMs / 3)));
    }
    return await new Promise((resolve) => {
      child = spawn(program, args, {
        cwd, stdio, env: { ...env, ...(lease ? { [LEASE_ENV]: lease.leaseId } : {}) }
      });
      child.once('error', (error) => resolve(error.code === 'ENOENT' ? 127 : 126));
      child.once('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
    });
  } finally {
    clearInterval(heartbeat);
    clearTimeout(killTimer);
    try {
      if (lease) await releaseComputeLease({ file, leaseId: lease.leaseId, now });
    } finally {
      for (const signal of signals) process.off(signal, forward);
    }
  }
}

function numberOption(value, name, min, max) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error('Invalid --' + name);
  return number;
}

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const kindOptions = { workload: string, 'needs-blender': boolean, json: boolean };
const leaseOptions = { ...kindOptions, host: string, owner: string, 'ttl-ms': string, 'wait-ms': string };

export async function runCompute(argv, dependencies = {}) {
  const [sub, ...rest] = argv;
  const parse = (options, args = rest) => parseArgs({ args, options }).values;
  if (sub === 'status') {
    parse({ json: boolean });
    return { result: await computeStatus(dependencies), exitCode: 0 };
  }
  if (sub === 'release') {
    const values = parse({ lease: string, json: boolean });
    if (!isComputeLeaseId(values.lease)) throw new Error('Invalid --lease');
    const { file, now } = setup(dependencies);
    const released = await releaseComputeLease({ file, leaseId: values.lease, now });
    return { result: { released, leaseId: values.lease }, exitCode: released ? 0 : 1 };
  }
  const requireWorkload = (values) => {
    if (!values.workload && !values['needs-blender']) throw new Error('Choose a --workload');
    return { workload: values.workload, needsBlender: values['needs-blender'] };
  };
  if (sub === 'place') {
    const values = parse({ ...kindOptions, repo: string, priority: string, on: string });
    if (values.priority !== undefined && !PRIORITIES.includes(values.priority)) throw new Error('Invalid --priority');
    const { repo, priority, on } = values;
    const result = await computePlace({ ...requireWorkload(values), repo, priority, on }, dependencies);
    return { result, exitCode: result.allowed ? 0 : 1 };
  }
  if (!['acquire', 'exec'].includes(sub)) throw new Error('Unknown compute command');
  const split = sub === 'exec' ? rest.indexOf('--') : -1;
  const command = split < 0 ? [] : rest.slice(split + 1);
  const values = parse(
    { ...leaseOptions, ...(sub === 'exec' ? { 'local-only': boolean, ssh: boolean } : {}) },
    split < 0 ? rest : rest.slice(0, split)
  );
  if (sub === 'exec' && !command[0]) throw new Error('compute exec requires -- COMMAND');
  if (values['local-only'] && (values.ssh || !['auto', 'local', undefined].includes(values.host)))
    throw new Error('--local-only conflicts with a remote host');
  const { file, now, env, config } = setup(dependencies);
  const ttlMs = numberOption(values['ttl-ms'], 'ttl-ms', 1000, MAX_COMPUTE_LEASE_TTL_MS) ??
    config.policy.compute.defaultLeaseTtlMs;
  const { acquired, lease, placement } = await acquireCompute({
    ...requireWorkload(values),
    host: values['local-only'] ? 'local' : values.host,
    owner: values.owner,
    ttlMs,
    waitMs: numberOption(values['wait-ms'], 'wait-ms', 0, MAX_COMPUTE_LEASE_TTL_MS),
    pid: sub === 'exec' ? process.pid : null,
    localOnlyPlacement: sub === 'exec' && !values.ssh
  }, dependencies);
  const { placedOn, allowed, ...details } = placement;
  const result = {
    acquired,
    leaseId: lease?.leaseId ?? null,
    expiresAt: lease?.expiresAt ?? null,
    ...details,
    ...(placedOn ? {
      hint: `Placed on ${placedOn}. Run the command there, pass --ssh to run it over SSH, or pass --local-only to use a free local slot.`
    } : {})
  };
  if (sub === 'acquire') return { result, exitCode: acquired ? 0 : 1 };
  if (!acquired) return { result, exitCode: EXIT_NOT_RUN };
  if (placement.host !== 'local' && (!values.ssh || !/^[a-z\d][\w.-]*$/i.test(placement.host))) {
    if (lease) await releaseComputeLease({ file, leaseId: lease.leaseId, now });
    throw new Error('This host needs --ssh and a host ID that SSH can resolve');
  }
  const exitCode = await runLeased(command, {
    lease, host: placement.host, ttlMs, file, env, now, cwd: dependencies.cwd, stdio: dependencies.stdio
  });
  return { result: { ...result, action: 'compute_finished', exitCode }, exitCode, ran: true };
}
