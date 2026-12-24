import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  COMPUTE_WORKLOADS,
  computeHostSettings,
  computePolicyDefaults,
  MAX_COMPUTE_LEASE_TTL_MS,
  record,
  safeHost,
  writeAtomicState
} from './config.mjs';
import { hasCredential } from './privacy.mjs';

export const COMPUTE_RETRY_AFTER_SEC = 30;
const HEAVY = new Set(['blender', 'heavy_render', 'heavy_bake', 'heavy_eval']);
const BLENDER = new Set(['blender', 'heavy_bake']);

// Keywords only guess at headless work. A browser pass or a QA pass that names a render tool is checking its output.
function inferFromSummary(text, blenderText, needsBrowser) {
  if (!needsBrowser) {
    if (blenderText) return 'blender';
    if (/\b(?:bake|baking)\b/i.test(text)) return 'heavy_bake';
    if (/\b(?:turntable|render\.py|render\.mjs|1080p|ffmpeg)\b/i.test(text)) return 'heavy_render';
  }
  if (/\b(?:empirical eval|eval_bench|eval harness|mutation proof|heavy eval|benchmark suite)\b/i.test(text)) {
    return 'heavy_eval';
  }
  return needsBrowser ? 'heavy_browser' : 'normal';
}

export function classifyComputeWorkload({ workload, needsBlender, needsBrowser, summary, origin, taskKind } = {}) {
  const text = typeof summary === 'string' ? summary : '';
  const blenderText = /\b(?:blender|bpy|cycles)\b/i.test(text);
  let kind = 'normal';
  let source = 'default';
  let keywordIgnored = false;
  if (workload !== undefined && workload !== null) {
    if (!COMPUTE_WORKLOADS.includes(workload)) throw new Error('Invalid compute workload');
    kind = workload;
    source = 'explicit';
  } else if (needsBlender === true) {
    kind = 'blender';
    source = 'explicit';
  } else {
    const browser = needsBrowser === true;
    const qa = [origin, taskKind].some((value) => String(value ?? '').trim().toLowerCase() === 'qa');
    if (qa) {
      kind = browser ? 'heavy_browser' : 'normal';
      keywordIgnored = HEAVY.has(inferFromSummary(text, blenderText, false));
    } else kind = inferFromSummary(text, blenderText, browser);
    if (kind !== 'normal') source = kind === 'heavy_browser' ? 'explicit' : 'summary';
  }
  return {
    workload: kind,
    isHeavyCompute: HEAVY.has(kind),
    // Bakes run in Blender unless told otherwise. A render counts only when it says it uses Blender.
    isBlenderWorkload: BLENDER.has(kind) || (kind === 'heavy_render' && (needsBlender === true || blenderText)),
    source,
    ...(keywordIgnored ? { ignoredKeywordWorkloadReason: 'qa_origin_keyword_ignored' } : {})
  };
}

// The next three functions are serialized into the paired-host probe, like the ones
// in health.mjs. They cannot hold comments or refer to module scope.
//
// parseProcessTable counts every Blender process on its own. An ffmpeg, render or eval
// process below an already counted job belongs to that job, and a script that drives
// Blender is represented by its Blender processes. ignorePid drops that process and its
// ancestors, so a nested job is not blocked by the wrapper that started it.
export function parseProcessTable(psOutput, { ignorePid } = {}) {
  const lines = String(psOutput ?? '').split('\n');
  const header = lines.map((line) => /^\s*PID\s+PPID\s+RSS\s+ELAPSED\s+(\S+\s+)\S+\s*$/.exec(line)).find(Boolean);
  const width = header ? header[1].length : 0;
  const rows = new Map();
  const base = (path) => path.split('/').pop();
  const wrapper = /^-?(?:sh|bash|zsh|dash|fish|env|nice|time|caffeinate|sudo|open|xargs|timeout|ssh|tmux|screen)$/;
  const runtime = /^(?:node|nodejs|bun|deno|tsx|ruby|jruby|python[\d.]*|pypy[\d.]*)$/i;
  const scriptOf = (words) => {
    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|-W|-X|-I)$/.test(word)) i++;
      else if (/^(?:-c|-e|-p|--eval|--print)$/.test(word)) return '';
      else if (word.startsWith('-') || (i === 1 && word === 'run')) continue;
      else {
        const extension = /\.(?:[cm]?[jt]s|py|rb)$/;
        for (let j = i; word.startsWith('/') && j < words.length && !words[j].startsWith('-'); j++) {
          if (extension.test(words[j])) return words[j];
        }
        return word;
      }
    }
    return '';
  };
  const kindOf = (comm, args) => {
    if (/<defunct>/.test(args)) return null;
    const words = args.split(/\s+/);
    const first = base(words[0]);
    if (wrapper.test(first)) return null;
    if (runtime.test(first)) {
      const script = base(scriptOf(words));
      if (/^render\.(?:mjs|py)$/.test(script)) return 'render';
      return /^(?:[\w-]*eval[_-]?(?:bench|harness)|empirical[_-]eval|mutation[_-]proof|benchmark[_-]suite)[\w-]*\.(?:[cm]?[jt]s|py|rb)$/i.test(script)
        ? 'eval' : null;
    }
    const bundle = /^\/(?:(?! \/)[^-])*?\.app\/\S*/.exec(args);
    const path = bundle ? bundle[0] : words[0];
    const flags = args.slice(path.length);
    if (/^blender(?:-[\d.]+)?$/i.test(base(path)) || /^blender$/i.test(base(comm))) {
      return /^\s+(?:--version|-v|--help|-h)(?:\s|$)/.test(flags) ? null : 'blender';
    }
    if (base(path) === 'ffmpeg') {
      if (/\s(?:-c|-codec|-c:v|-codec:v|-vcodec)\s+copy(?:\s|$)/.test(flags)) return null;
      return /\s(?:rawvideo|image2pipe|-c:v|-codec:v|-vcodec)(?:\s|$)/.test(flags) ||
        /\s-i\s.*\.(?:mp4|mov|mkv|webm|avi|m4v|gif)(?:\s|$)/i.test(flags) ? 'ffmpeg' : null;
    }
    const app = args.split(/\s+-/)[0];
    if (/(?:^|\/)(?:google chrome(?: for testing| canary| beta| dev)?|chrome|chromium(?:-browser)?|chrome-headless-shell|headless_shell|microsoft edge|msedge|firefox|nightly)$/i.test(app) &&
        !/\s(?:--type=|-contentproc)/.test(args) &&
        (/\s--?headless(?:[=\s]|$)/.test(args) || /headless[_-]shell$/.test(app))) return 'browser';
    return null;
  };
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+\d+\s+\S+\s+(\S.*)$/.exec(line);
    if (!match) continue;
    const rest = match[3];
    const column = width && rest[width - 1] === ' ' && rest[width] && rest[width] !== ' ';
    const at = column ? width : rest.search(/\s/) + 1;
    const comm = at ? rest.slice(0, at).trim() : rest;
    const args = (at ? rest.slice(at) : rest).trim();
    rows.set(Number(match[1]), { parent: Number(match[2]), kind: kindOf(comm, args) });
  }
  const ancestors = (pid) => {
    const seen = [];
    let parent = rows.get(pid)?.parent;
    while (parent !== undefined && rows.has(parent) && !seen.includes(parent)) {
      seen.push(parent);
      parent = rows.get(parent).parent;
    }
    return seen;
  };
  const ignored = new Set(ignorePid === undefined ? [] : [ignorePid, ...ancestors(ignorePid)]);
  const live = [...rows].filter(([pid, row]) => row.kind && !ignored.has(pid)).map(([pid, row]) => [pid, row.kind]);
  const total = (...kinds) => live.filter(([, kind]) => kinds.includes(kind)).length;
  const drivers = new Set(live.filter(([, kind]) => kind === 'blender').flatMap(([pid]) => ancestors(pid)));
  const jobs = live.filter(([pid, kind]) => {
    if (kind === 'blender') return true;
    if (kind === 'browser' || drivers.has(pid)) return false;
    return !ancestors(pid).some((parent) => ['blender', 'render', 'eval', 'ffmpeg'].includes(rows.get(parent).kind));
  });
  return {
    activeBlenderProcesses: total('blender'),
    activeHeavyRenderProcesses: total('render', 'ffmpeg'),
    activeHeavyEvalProcesses: total('eval'),
    activeHeavyBrowserProcesses: total('browser'),
    activeHeavyJobs: jobs.length
  };
}

export function probeBlender(fs, childProcess, configured, env) {
  const candidates = [
    configured,
    '/Applications/Blender.app/Contents/MacOS/Blender',
    ...String(env.PATH || '').split(':').filter(Boolean).map((dir) => dir + '/blender')
  ];
  for (const path of candidates) {
    if (!path) continue;
    try {
      fs.accessSync(path, fs.constants.X_OK);
      if (!fs.statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    let version = null;
    try {
      const plist = /\.app\/Contents\/MacOS\/[^/]+$/.test(path)
        ? fs.readFileSync(path.replace(/MacOS\/[^/]+$/, 'Info.plist'), 'utf8') : '';
      version = (/CFBundleShortVersionString<\/key>\s*<string>(\d+(?:\.\d+)+)/.exec(plist) || [])[1] || null;
    } catch {}
    if (!version) {
      try {
        const text = childProcess.execFileSync(path, ['--version'], {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        version = (/Blender\s+(\d+(?:\.\d+)+)/i.exec(text) || [])[1] || null;
      } catch {}
    }
    return { available: true, path, version };
  }
  return { available: false, path: null, version: null };
}

export function probeCompute(fs, childProcess, parse, blender, configured, env) {
  let counts = null;
  try {
    counts = parse(childProcess.execFileSync('ps', ['-axo', 'pid,ppid,rss,etime,comm,args'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    }));
  } catch {}
  return { available: counts !== null, ...counts, blender: blender(fs, childProcess, configured, env) };
}

const COUNTS = [
  'activeBlenderProcesses', 'activeHeavyRenderProcesses', 'activeHeavyEvalProcesses',
  'activeHeavyBrowserProcesses', 'activeHeavyJobs'
];

// Keep only counts and Blender facts, whatever a paired host sends.
export function sanitizeComputeTelemetry(value) {
  if (!record(value)) return null;
  const valid = value.available === true &&
    COUNTS.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0);
  const { blender } = value;
  return {
    available: valid,
    ...Object.fromEntries(COUNTS.map((key) => [key, valid ? value[key] : 0])),
    blender: {
      available: blender?.available === true,
      path: typeof blender?.path === 'string' ? blender.path : null,
      version: /^\d+(?:\.\d+){1,3}$/.test(blender?.version) ? blender.version : null
    }
  };
}

export function detectLocalComputeProcesses({ exec = childProcess.execFileSync, ignorePid } = {}) {
  const parse = (output) => parseProcessTable(output, { ignorePid });
  const noBlender = () => null;
  const { blender, ...counts } = sanitizeComputeTelemetry(
    probeCompute(fs, { execFileSync: exec }, parse, noBlender, null, {})
  );
  return counts;
}

const blenderCache = new Map();
export function detectLocalBlender({ blenderPath = null, env = process.env, now = Date.now, probe = probeBlender } = {}) {
  const key = JSON.stringify([blenderPath, env.PATH]);
  const cached = blenderCache.get(key);
  if (cached && now() - cached.at >= 0 && now() - cached.at < 60_000) return cached.value;
  const value = probe(fs, childProcess, blenderPath, env);
  blenderCache.set(key, { at: now(), value });
  return value;
}

export function readLocalCompute({ blenderPath, env, ignorePid } = {}) {
  return { ...detectLocalComputeProcesses({ ignorePid }), blender: detectLocalBlender({ blenderPath, env }) };
}

const LEASE_ID = /^clease_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
export const isComputeLeaseId = (value) => typeof value === 'string' && LEASE_ID.test(value);

// Owners are free text from callers. Replace anything that could be a path, command or address.
export function sanitizeLeaseOwner(owner, env = process.env) {
  if (typeof owner !== 'string' || !owner.trim()) return 'cli';
  const text = owner.trim();
  if (/^[a-z\d][\w:-]{0,63}$/i.test(text) && !hasCredential(text, env)) return text;
  return 'owner-' + createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// The ledger belongs to one machine, so a recorded pid is always a local process,
// including the ssh client of a job that runs on a paired host.
export function pruneComputeLeases(leases, now = Date.now(), { isPidAlive = pidAlive } = {}) {
  return leases.filter((lease) => lease.expiresAt > now && (lease.pid === null || isPidAlive(lease.pid)));
}

export function readComputeLeases(file, { now = Date.now, isPidAlive } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const state = JSON.parse(raw);
  const valid = state?.version === 1 && Array.isArray(state.leases) && state.leases.every((lease) =>
    record(lease) && isComputeLeaseId(lease.leaseId) && safeHost(lease.host) && HEAVY.has(lease.workload) &&
    typeof lease.owner === 'string' && (lease.pid === null || positive(lease.pid)) &&
    (lease.parentLeaseId === undefined || isComputeLeaseId(lease.parentLeaseId)) &&
    [lease.createdAt, lease.expiresAt, lease.heartbeatAt].every(positive));
  if (!valid) throw new Error('Invalid compute lease state');
  return pruneComputeLeases(state.leases, now(), { isPidAlive });
}

// Ties a compute lease to the governor lease of the worker it was reserved for.
export const computeOwner = (leaseId) => 'governor:' + leaseId;

// A worker's reservation ends with its governor lease. The compute lease is written first,
// so a new one gets a moment for the governor lease to appear.
export function endedReservations(computeLeases, governorLeases, now) {
  const current = new Set(governorLeases.map(({ id }) => computeOwner(id)));
  return computeLeases.filter(({ owner, createdAt }) =>
    owner.startsWith('governor:') && !current.has(owner) && now - createdAt > 10_000);
}

const writeLeases = (file, leases) => writeAtomicState(file, { version: 1, leases });

// Link a complete lock file into place, so a waiter always sees the holder's pid and can
// recover a lock whose holder died.
async function withLeaseLock(file, work, waitMs = 6000) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  const token = `${process.pid} ${randomUUID()}\n`;
  const temp = `${lock}.${randomUUID()}.tmp`;
  const read = (path) => {
    try {
      return fs.readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const start = performance.now();
  fs.writeFileSync(temp, token, { flag: 'wx', mode: 0o600 });
  try {
    for (;;) {
      try {
        fs.linkSync(temp, lock);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const holder = read(lock);
        if (holder !== null && positive(Number.parseInt(holder)) && !pidAlive(Number.parseInt(holder))) {
          const stale = `${lock}.${randomUUID()}.stale`;
          try {
            fs.renameSync(lock, stale);
            // Another waiter may have recovered the lock first. Put a live lock back.
            if (read(stale) !== holder) fs.linkSync(stale, lock);
          } catch (failure) {
            if (!['ENOENT', 'EEXIST'].includes(failure.code)) throw failure;
          } finally {
            fs.rmSync(stale, { force: true });
          }
          continue;
        }
        if (performance.now() - start >= waitMs) throw error;
      }
      await delay(25);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  try {
    return work();
  } finally {
    if (read(lock) === token) fs.unlinkSync(lock);
  }
}

// place() runs inside the lock with the current leases and must be synchronous. It decides
// from live processes and leases whether, and where, this job may start.
export async function acquireComputeLease({
  file, workload, place, owner, pid = null, parentLeaseId, ttlMs = computePolicyDefaults.defaultLeaseTtlMs,
  now = Date.now, env = process.env, isPidAlive, lockWaitMs
}) {
  if (!HEAVY.has(workload)) throw new Error('Compute leases require a heavy workload');
  if (!positive(ttlMs) || ttlMs > MAX_COMPUTE_LEASE_TTL_MS) throw new Error('Invalid compute lease TTL');
  return withLeaseLock(file, () => {
    const leases = readComputeLeases(file, { now, isPidAlive });
    const placement = place(leases);
    if (!placement.allowed || !safeHost(placement.host)) return { acquired: false, lease: null, placement };
    const at = now();
    const lease = {
      leaseId: 'clease_' + randomUUID(),
      host: placement.host,
      workload,
      owner: sanitizeLeaseOwner(owner, env),
      pid,
      ...(leases.some(({ leaseId }) => leaseId === parentLeaseId) ? { parentLeaseId } : {}),
      createdAt: at,
      expiresAt: at + ttlMs,
      heartbeatAt: at
    };
    writeLeases(file, [...leases, lease]);
    return { acquired: true, lease, placement };
  }, lockWaitMs);
}

export async function renewComputeLease({ file, leaseId, ttlMs, now = Date.now, isPidAlive, lockWaitMs }) {
  return withLeaseLock(file, () => {
    const leases = readComputeLeases(file, { now, isPidAlive });
    const lease = leases.find((row) => row.leaseId === leaseId);
    if (!lease) return false;
    Object.assign(lease, { heartbeatAt: now(), expiresAt: now() + ttlMs });
    writeLeases(file, leases);
    return true;
  }, lockWaitMs);
}

export async function releaseComputeLease({ file, leaseId, now = Date.now, isPidAlive, lockWaitMs }) {
  return withLeaseLock(file, () => {
    const leases = readComputeLeases(file, { now, isPidAlive });
    const kept = leases.filter((row) => row.leaseId !== leaseId);
    if (kept.length === leases.length) return false;
    writeLeases(file, kept);
    return true;
  }, lockWaitMs);
}

// A strict host must prove it has room. An unreadable local measurement does not block,
// matching the general health guard, because the local cap still holds.
function heavyHealth(health, limits, strict) {
  const known = Number.isFinite;
  const { freeDiskGib, swapUsedPct, swapUsedGib, freeMemoryGib, totalMemoryGib } = health ?? {};
  const memory = known(health?.memoryFreePct) ? health.memoryFreePct
    : health?.platform !== 'darwin' && known(freeMemoryGib) && totalMemoryGib > 0
      ? (freeMemoryGib / totalMemoryGib) * 100 : null;
  if (known(memory) && memory < limits.minFreeMemoryPctForHeavy) return 'heavy_low_memory';
  if (known(swapUsedGib) && swapUsedGib > limits.maxSwapUsedGibForHeavy) return 'heavy_high_swap_gib';
  if (known(swapUsedPct) && swapUsedPct > limits.maxSwapUsedPctForHeavy) return 'heavy_high_swap_pct';
  if (known(freeDiskGib) && freeDiskGib < limits.minFreeDiskGibForHeavy) return 'heavy_low_disk';
  if (strict && !(known(memory) && known(freeDiskGib) && (known(swapUsedPct) || known(swapUsedGib)))) {
    return 'heavy_health_unknown';
  }
  return null;
}

export function evaluateHostCompute(hostId, hostCfg, hostState = {}, leases = [], policy = {}) {
  const settings = computeHostSettings(hostId, hostCfg, { totalMemoryGib: hostState.health?.totalMemoryGib });
  const compute = hostState.compute ?? null;
  const detect = policy?.compute?.detectLiveProcesses !== false;
  const live = (key) => (detect && compute?.available ? compute[key] ?? 0 : 0);
  const parents = new Set(leases.map(({ parentLeaseId }) => parentLeaseId).filter(Boolean));
  // A reservation is represented by the job that runs under it.
  const held = leases.filter((lease) => lease.host === hostId && !parents.has(lease.leaseId));
  const heldFor = (test) => held.filter((lease) => test(lease.workload)).length;
  const heavyHealthReason = heavyHealth(hostState.health, settings, hostId !== 'local');
  return {
    host: hostId,
    ...settings,
    available: hostState.available !== false,
    blockedReason: hostState.blockedReason ?? null,
    repoMapped: hostState.repoMapped === true,
    // Unknown capacity on a paired host counts as full. A local ps failure leaves the leases in force.
    telemetryKnown: hostId === 'local' || !detect || compute?.available === true,
    activeBlenderProcesses: live('activeBlenderProcesses'),
    activeHeavyJobs: live('activeHeavyJobs'),
    activeComputeLeases: held.length,
    effectiveBlender: Math.max(live('activeBlenderProcesses'), heldFor((kind) => BLENDER.has(kind))),
    effectiveHeavy: Math.max(live('activeHeavyJobs'), heldFor((kind) => HEAVY.has(kind))),
    effectiveHeavyEval: Math.max(live('activeHeavyEvalProcesses'), heldFor((kind) => kind === 'heavy_eval')),
    activeBrowser: Math.max(hostState.activeBrowser ?? 0, live('activeHeavyBrowserProcesses')),
    heavyHealthOk: heavyHealthReason === null,
    heavyHealthReason,
    blenderReady: compute?.blender?.available === true || settings.capabilities.some((tag) => /^blender/i.test(tag)),
    blender: { available: compute?.blender?.available === true, version: compute?.blender?.version ?? null }
  };
}

const CAP_REASONS = new Set(['blender_cap', 'heavy_compute_cap', 'heavy_eval_cap', 'heavy_browser_exclusive']);

function hostBlock(row, kind, { requireRepoMapping, bypassCaps }) {
  if (!row.available) return 'host_unavailable';
  if (row.blockedReason) return row.blockedReason;
  if (requireRepoMapping && row.host !== 'local' && !row.repoMapped) return 'repo_not_mapped';
  if (!row.telemetryKnown) return 'compute_telemetry_unavailable';
  if (!bypassCaps) {
    if (kind.isBlenderWorkload && row.effectiveBlender >= row.maxConcurrentBlender) return 'blender_cap';
    if (row.effectiveHeavy >= row.maxConcurrentHeavyCompute) return 'heavy_compute_cap';
    if (kind.workload === 'heavy_eval' && row.effectiveHeavyEval >= row.maxConcurrentHeavyEval) return 'heavy_eval_cap';
  }
  if (row.exclusiveHeavyWithBrowser && kind.workload !== 'heavy_eval' && row.activeBrowser > 0) {
    return 'heavy_browser_exclusive';
  }
  if (!row.heavyHealthOk) return row.heavyHealthReason;
  return kind.isBlenderWorkload && !row.blenderReady ? 'blender_unavailable' : null;
}

export function selectComputeHost({
  workload, needsBlender, needsBrowser, summary, origin, taskKind, priority = 'normal', repo, requireRepoMapping = Boolean(repo),
  requestedHost, allowOffload = true, config, fleetState = {}, leases = []
}) {
  const kind = record(workload) ? workload : classifyComputeWorkload({ workload, needsBlender, needsBrowser, summary, origin, taskKind });
  const { policy, hosts } = config;
  const compute = { ...computePolicyDefaults, ...policy.compute };
  const base = { workload: kind.workload, isHeavyCompute: kind.isHeavyCompute };
  if (!kind.isHeavyCompute || !compute.enabled) {
    return {
      ...base, allowed: true, host: requestedHost ?? null, action: 'compute_unrestricted',
      reason: kind.isHeavyCompute ? 'compute_governance_disabled' : 'normal_placement', hostEvaluations: []
    };
  }
  const states = fleetState.hosts ?? fleetState;
  const evaluate = (name) => {
    // A paired host nobody could read is unavailable.
    const state = states[name] ?? { available: name === 'local' };
    const row = evaluateHostCompute(name, hosts[name], state, leases, policy);
    const bypassCaps = priority === 'express' && !compute.enforceLaptopCapOnExpress && name === 'local' &&
      row.role === 'interactive';
    const reason = hostBlock(row, kind, { requireRepoMapping, bypassCaps });
    return { ...row, eligible: reason === null, reason };
  };
  const summarize = (rows) => rows.map((row) => ({
    host: row.host, eligible: row.eligible, reason: row.reason, ...summarizeHostCompute(row),
    maxConcurrentHeavyEval: row.maxConcurrentHeavyEval, activeHeavyEval: row.effectiveHeavyEval,
    activeBrowser: row.activeBrowser, blenderReady: row.blenderReady
  }));
  const placed = (row, reason, rows) => ({
    ...base, allowed: true, host: row.host, action: 'compute_placed', reason, hostEvaluations: summarize(rows)
  });
  const deferred = (rows) => {
    const local = rows.find((row) => row.host === 'local');
    const has = (test) => rows.some((row) => test(row.reason));
    const reason = CAP_REASONS.has(local?.reason) ? 'laptop_heavy_compute_cap_reached'
      : has((code) => CAP_REASONS.has(code)) ? 'compute_hosts_busy'
        : has((code) => code?.startsWith('heavy_')) ? 'compute_oom_guardrail_blocked' : 'compute_host_unavailable';
    return {
      ...base, allowed: false, host: null, action: 'compute_cap_blocked', reason,
      hostEvaluations: summarize(rows), retryAfterSec: COMPUTE_RETRY_AFTER_SEC
    };
  };
  if (requestedHost) {
    if (requestedHost !== 'local' && !Object.hasOwn(hosts, requestedHost)) {
      return { ...deferred([]), reason: 'compute_host_unavailable' };
    }
    const row = evaluate(requestedHost);
    return row.eligible ? placed(row, 'requested_host', [row]) : deferred([row]);
  }

  const local = evaluate('local');
  const paired = allowOffload && compute.autoOffloadHeavy
    ? Object.keys(hosts)
        .filter((name) => name !== 'local' && hosts[name].autoOffload !== false)
        .map(evaluate)
        .filter((row) => row.role !== 'interactive')
        .sort((a, b) => Number(b.role === 'compute') - Number(a.role === 'compute') ||
          Number(b.host === policy.defaultPairedHost) - Number(a.host === policy.defaultPairedHost))
    : [];
  const offloadFirst = local.preferOffloadWorkloads.includes(kind.workload);
  const rows = offloadFirst ? [...paired, local] : [local, ...paired];
  const pick = rows.find((row) => row.eligible);
  if (!pick) return deferred(rows);
  const reason = pick.host !== 'local' ? (offloadFirst ? 'paired_compute_preferred' : 'local_compute_full')
    : offloadFirst && paired.length ? 'local_fallback' : 'local_capacity';
  return placed(pick, reason, rows);
}

// What status, MCP and the panel may show: no paths, process details or lease owners.
export function summarizeHostCompute(row) {
  return {
    role: row.role,
    activeBlender: row.effectiveBlender,
    maxConcurrentBlender: row.maxConcurrentBlender,
    activeHeavy: row.effectiveHeavy,
    maxConcurrentHeavyCompute: row.maxConcurrentHeavyCompute,
    activeComputeLeases: row.activeComputeLeases,
    blender: row.blender,
    heavyHealthOk: row.heavyHealthOk,
    heavyHealthReason: row.heavyHealthReason
  };
}

// The browser half of the exclusion: a browser job may not join a heavy job on these hosts.
export function browserBlockedByCompute(row) {
  return row.exclusiveHeavyWithBrowser && row.effectiveHeavy > 0;
}
