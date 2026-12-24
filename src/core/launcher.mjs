import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  createLease,
  DEFAULT_LEASE_TTL_MS,
  governWorkers,
  handleHashes,
  hasCredential,
  hostRef,
  InvalidPlacement,
  localCredentials,
  parseGovernorArgs,
  readGovernorState,
  recursionBlocked,
  redactSecrets,
  runOrca,
  runtimePaths,
  safeDispatch,
  startReceipt,
  withoutCredentials,
  withStateLock,
  writeGovernorState
} from './governor.mjs';
import { MODEL_POLICY } from './catalog.mjs';
import { acquireComputeLease, computeOwner, COMPUTE_RETRY_AFTER_SEC, releaseComputeLease } from './compute.mjs';
import { formatDecisionReason, generateDecisionId, sanitizeCallerActor, sanitizeOverrideReason } from '../provenance.js';
import { resolveActorOrigin } from '../feed/orca-db.js';
import { receiptBinding, writeLaunchBinding } from './launch-provenance.mjs';
import { recordAbLaunch } from './ab-test.mjs';

const ORCA_FLAGS = [
  'task',
  'spec',
  'spec-file',
  'task' + '-title',
  'worktree',
  'name',
  'repo',
  'base-branch',
  'display-name',
  'setup',
  'timeout-ms',
  'from',
  'run',
  'parent',
  'item',
  'for',
  'retry-of',
  'deps',
  'comment'
];
const ORIGINS = ['manual', 'automation', 'cli', 'mcp', 'worker', 'agent', 'retry', 'builder', 'qa', 'owner'];
const LAUNCH_OPTIONS = {
  'dry-run': { type: 'boolean' },
  launch: { type: 'boolean' },
  'log-file': { type: 'string' },
  'lease-ttl-ms': { type: 'string' }
};
const EXTRA_OPTIONS = {
  ...LAUNCH_OPTIONS,
  ...Object.fromEntries(ORCA_FLAGS.map((flag) => [flag, { type: 'string' }])),
  'keep-open': { type: 'boolean' },
  'prefer-remote': { type: 'boolean' },
  'no-auto-offload': { type: 'boolean' }
};
const CREATE_FLAGS = ['name', 'repo', 'base-branch', 'setup'];
const LOCAL_IPC_TOKENS = ['ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_BOT_TOOLS_TOKEN'];
const PRE_START_REFUSALS = new Set([
  'invalid_argument',
  'invalid_params',
  'unknown_flag',
  'repo_not_found',
  'not_found',
  'permission_denied',
  'validation_error',
  'selector_not_found',
  'selector_ambiguous',
  'invalid_selector',
  'worktree_not_found',
  'environment_not_found',
  'host_not_found',
  'model_not_found',
  'agent_not_found',
  'unsupported_model',
  'unsupported_effort'
]);
const AGENT_OPTIONS = {
  ...LAUNCH_OPTIONS,
  ...Object.fromEntries(
    ['from', 'prompt', 'prompt-file', 'surface', 'base-branch', 'setup'].map((flag) => [flag, { type: 'string' }])
  ),
  'new-worktree': { type: 'boolean' },
  'no-parent': { type: 'boolean' }
};

function flagPair(key, value) {
  return value.startsWith('--') ? [`--${key}=${value}`] : [`--${key}`, value];
}

function modelArgv({ agent, model, effort }) {
  return ['--agent', agent, '--model', model, ...(effort === null ? [] : ['--effort', effort])];
}

function workerArgv(values, selected, repo, host, pipeSpec) {
  const args = ['orchestration', 'worker-start', ...(host ? ['--on', host] : ['--environment', 'local'])];
  for (const key of ORCA_FLAGS) {
    if (pipeSpec && key === 'spec') continue;
    const value =
      key === 'worktree'
        ? (values.worktree ?? (values['retry-of'] ? undefined : 'current'))
        : key === 'repo'
          ? (repo ?? values.repo)
          : key === 'spec-file' && pipeSpec
            ? '-'
            : values[key];
    if (value !== undefined) args.push(...flagPair(key, value));
  }
  if (values['keep-open']) args.push('--keep-open');
  return [...args, ...modelArgv(selected), '--json'];
}

function agentArgv(values, selected, repo, prompt, host) {
  const create = values['new-worktree'];
  const args = create ? ['worktree', 'create'] : ['agent', 'launch'];
  args.push('--environment', host ?? 'local');
  for (const key of create ? CREATE_FLAGS : ['worktree']) {
    const value = key === 'repo' ? (repo ?? values.repo) : values[key];
    if (value !== undefined) args.push(...flagPair(key, value));
  }
  if (values['no-parent']) args.push('--no-parent');
  args.push('--surface', values.surface ?? 'chat', ...modelArgv(selected));
  if (prompt !== undefined) args.push(...flagPair('prompt', prompt));
  return [...args, '--json'];
}

function agentReceipt(raw) {
  try {
    const reply = JSON.parse(raw);
    const result = reply?.result;
    const outcome = result?.launch?.outcome ?? result?.outcome;
    const handle = outcome?.sessionId ?? outcome?.handle ?? result?.agentTerminalHandle;
    const terminalHash = handleHashes(handle)[0];
    if (terminalHash) return {
      terminalHash,
      sessionId: outcome?.sessionId,
      terminalHandle: outcome?.handle ?? result?.agentTerminalHandle,
      worktree: result?.worktree,
      worktreeId: result?.worktree?.id,
      confirmed: reply.ok === true
    };
  } catch {
    /* An unconfirmed start keeps its provisional lease. */
  }
  return null;
}

function worktreeReceipt(raw) {
  try {
    const reply = JSON.parse(raw);
    const worktree = reply?.result?.worktree;
    if (reply?.ok === true && typeof worktree?.id === 'string' && worktree.id.trim())
      return { worktree, confirmed: true };
  } catch {
    /* A failed create cannot be used as a worker target. */
  }
  return null;
}

export function callerProvenance(values, env) {
  const { origin, from } = values;
  if (origin !== undefined && !ORIGINS.includes(origin)) throw new Error('Invalid --origin');
  return { origin, callerSessionHash: handleHashes(from ?? env.ORCA_AGENT_SESSION_ID ?? env.ORCA_TERMINAL_HANDLE)[0] };
}

export async function launchOrigin(origin, env) {
  if (ORIGINS.includes(origin)) return origin;
  if (await resolveActorOrigin(origin, env)) return 'cli';
  throw new Error('Invalid --origin');
}

// Never serialize an entire decision. CLI previews include extra arguments,
// and future request metadata must opt into this list before it reaches disk.
const telemetryFields = [
  'timestamp',
  'mode',
  'dedupKey',
  'priority',
  'summaryHash',
  'jevCalled',
  'jevModel',
  'jevLatencyMs',
  'jevCostUsd',
  'jevDecisionOnlyVerified',
  'jevResponseModel',
  'jevProvider',
  'jevUpstreamCompletionCostUsd',
  'jevTier',
  'jevConfidence',
  'activeFableCount',
  'repoHash',
  'overrideUsed',
  'overrideRequested',
  'fallbackReason',
  'downgradeReason',
  'ignoredNeeds3dReason',
  'ignoredAbTestReason',
  'abExperiment',
  'reason',
  'orcaErrorCode',
  'tier',
  'deferredCount',
  'deferral',
  'selected',
  'launchExecuted',
  'dispatchId',
  'host',
  'unavailableHosts',
  'job',
  'date',
  'trigger',
  'worktreeName',
  'sessionHash',
  'origin',
  'callerSessionHash',
  'retryOfDispatchId',
  'activeRemoteCount',
  'autoOffloadEligible',
  'autoOffloadCandidateHost',
  'autoOffloadSkippedReason',
  'autoOffloadFallback',
  'autoOffloaded',
  'repoLock',
  'compute'
];

const hookTelemetryFields = [
  'hookMode', 'sessionId', 'terminalHandle', 'worktreePath', 'workspaceId', 'repoId', 'branch', 'agent', 'effort'
];

export function appendTelemetry(file, result, env = process.env) {
  const hook = result.origin === 'hook' && result.mode === 'hook';
  const fields = hook ? [...telemetryFields, ...hookTelemetryFields] : telemetryFields;
  const row = Object.fromEntries(fields.map((field) => [field, result[field]]));
  if (row.repoLock && typeof row.repoLock === 'object') {
    row.repoLock = {
      id: typeof row.repoLock.id === 'string' ? row.repoLock.id : null,
      reason: typeof row.repoLock.reason === 'string' ? row.repoLock.reason : null,
      ...(typeof row.repoLock.enforced === 'boolean' ? { enforced: row.repoLock.enforced } : {}),
      ...(typeof row.repoLock.matched === 'boolean' ? { matched: row.repoLock.matched } : {}),
      ...(typeof row.repoLock.blocked === 'boolean' ? { blocked: row.repoLock.blocked } : {})
    };
  }
  if (row.compute && typeof row.compute === 'object') {
    const { workload, placementHost, placementReason } = row.compute;
    row.compute = { workload, placementHost: hostRef(placementHost), placementReason };
  }
  if (result.overrideUsed === true) {
    row.callerActor = sanitizeCallerActor(result.callerActor, env);
    row.overrideReason = sanitizeOverrideReason(result.overrideReason, env) ?? undefined;
  }
  if (typeof result.action !== 'string' || !/^[a-z][a-z_]*$/.test(result.action)) {
    throw new Error('Expected a governor action');
  }
  row.action = row.finalAction = result.action;
  row.reason = result.reason ?? result.action;
  row.host = hostRef(result.host);
  row.autoOffloadCandidateHost = hostRef(result.autoOffloadCandidateHost) ?? undefined;
  row.unavailableHosts = result.unavailableHosts?.map(hostRef).filter(Boolean);
  row.origin = result.origin === 'hook' || ORIGINS.includes(result.origin) ? result.origin : 'cli';
  row.repoRef = row.repoHash = /^[a-f0-9]{64}$/.test(result.repoHash) ? result.repoHash : null;
  row.model = Object.hasOwn(MODEL_POLICY, result.selected?.id) ? result.selected.id : null;
  if (!row.model && row.selected !== undefined && !hook) row.selected = null;
  row.decisionId = result.decisionId ?? generateDecisionId();
  // Render telemetry reasons from policy codes without administrator-supplied text.
  const redirectFrom = Object.hasOwn(MODEL_POLICY, result.redirectFrom) ? result.redirectFrom : null;
  if (hook && redirectFrom) row.redirectFrom = redirectFrom;
  Object.assign(row, formatDecisionReason({
    ...row,
    launchAllowed: result.launchAllowed,
    redirectFrom,
    redirectReason: result.redirectSourcePaused ? 'the preferred model is paused' : null,
    selectionFallbackReason: result.selectionFallbackReason
  }));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_CREAT |
    constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private telemetry file');
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    appendFileSync(fd, JSON.stringify(row) + '\n');
  } finally {
    closeSync(fd);
  }
}

export function governedChildEnv(env, remote = false, priority = 'normal') {
  const childEnv = { ...withoutCredentials(env), ORCA_GOVERNOR_DEPTH: '1', ORCA_GOVERNOR_ACTIVE: '1' };
  if (priority === 'express') childEnv.ORCA_GOVERNOR_PRIORITY = 'express';
  if (!remote) {
    for (const key of LOCAL_IPC_TOKENS) {
      if (Object.hasOwn(env, key)) childEnv[key] = env[key];
    }
  }
  return childEnv;
}

// Reserve heavy compute for a launch. Another bot may have taken the slot since selection.
export async function reserveCompute(reservation, lease, { now, env }) {
  if (!reservation) return { release: async () => {} };
  const { file, workload, ttlMs, place } = reservation;
  const { acquired, lease: held, placement } = await acquireComputeLease({
    file, workload, ttlMs, place: await place(), owner: computeOwner(lease.id), now, env
  });
  if (!acquired) {
    const { action, reason } = placement;
    return { refusal: { action, reason, launchAllowed: false, selected: null, retryAfterSec: COMPUTE_RETRY_AFTER_SEC } };
  }
  return { leaseId: held.leaseId, release: () => releaseComputeLease({ file, leaseId: held.leaseId, now }) };
}

function readOrcaError(raw) {
  try {
    const reply = JSON.parse(raw);
    if (reply?.ok === false && typeof reply.error?.code === 'string') return reply;
  } catch {
    /* Unstructured output does not establish a refusal. */
  }
  return null;
}

function isCleanPreStartRefusal(reply) {
  if (reply?.ok !== false || typeof reply.error?.code !== 'string') return false;
  return (
    PRE_START_REFUSALS.has(reply.error.code) ||
    reply._meta?.runtimeId === null ||
    (typeof reply.error.message === 'string' &&
      /\bnothing was started;\s*no effects were applied\b/i.test(reply.error.message))
  );
}

function safeOrcaErrorMessage(message, env) {
  if (typeof message !== 'string') return null;
  const credentials = localCredentials(env).sort((a, b) => b.length - a.length);
  for (const credential of credentials) message = message.replaceAll(credential, '[redacted]');
  const sanitized = redactSecrets(message, env.OPENROUTER_API_KEY)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/(['"`])(?:[a-z][a-z\d+.-]*:\/\/|[a-z]:[\\/]|(?:~|\.{1,2})?[\\/])[^\r\n]*?\1/gi, '[redacted]')
    .replace(
      /(^|[\s'"`([{=,:])(?:[a-z][a-z\d+.-]*:\/\/|[a-z]:[\\/]|(?:~|\.{1,2})?[\\/]|[\w.-]+[\\/])[^\s'"`()<>\]}]*/gi,
      '$1[redacted]'
    )
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();
  if (!sanitized || hasCredential(sanitized, env)) return null;
  return sanitized.slice(0, 240).trimEnd().replace(/[\uD800-\uDBFF]$/, '');
}

function tryStart(args, dependencies, remote, readReceipt) {
  const { env } = dependencies;
  const childEnv = governedChildEnv(env, remote, dependencies.priority);
  if (remote) delete childEnv.ORCA_ENVIRONMENT;
  try {
    const raw = runOrca(args, {
      ...dependencies,
      env: childEnv,
      timeout: dependencies.launchTimeout ?? 120_000,
      stdin: dependencies.stdin
    });
    const receipt = readReceipt(raw);
    return { receipt, confirmed: receipt?.confirmed === true };
  } catch (error) {
    const receipt = readReceipt(error.stdout);
    const unconfirmed = { receipt, confirmed: false };
    // An interrupted process can leave a worker in progress even if it emitted a reply.
    if (receipt || error.signal || error.code === 'ETIMEDOUT') return unconfirmed;
    const reply = readOrcaError(error.stdout) ?? readOrcaError(error.stderr);
    if (!reply || !isCleanPreStartRefusal(reply)) return unconfirmed;
    const { code, message } = reply.error;
    return {
      ...unconfirmed,
      rejected: true,
      orcaErrorCode: /^[a-z0-9_.-]{1,64}$/i.test(code) && !hasCredential(code, env) ? code : null,
      orcaErrorMessage: safeOrcaErrorMessage(message, env)
    };
  }
}

export function parseLauncherArgs(argv) {
  const parsed = parseGovernorArgs(argv, EXTRA_OPTIONS);
  const { values, request } = parsed;
  if (!values.help && request.retryOfDispatchId !== undefined) {
    if (!safeDispatch(request.retryOfDispatchId)) throw new Error('Invalid --retry-of dispatch ID');
    if (!values.task?.trim() || values.spec !== undefined || values['spec-file'] !== undefined) {
      throw new Error('--retry-of requires --task and disallows --spec and --spec-file');
    }
  }
  return parsed;
}

export async function runLauncher(argv, dependencies = {}) {
  const { request, values } = parseLauncherArgs(argv);
  if (values.help) return { help: true, exitCode: 0 };
  values['dry-run'] = values['dry-run'] || !values.launch;
  const sources = ['task', 'spec', 'spec-file'].filter((key) => values[key] !== undefined);
  const remotePreview = values['dry-run'] && sources.length === 0;
  if (!remotePreview && (sources.length !== 1 || !values[sources[0]].trim()))
    throw new Error('Choose exactly one dispatch source');
  if (
    !['new-child', 'new-top-level'].includes(request.worktree) &&
    CREATE_FLAGS.some((key) => values[key] !== undefined)
  ) {
    throw new Error('Creation flags require a new worktree');
  }
  return runGovernedLaunch(request, values, dependencies);
}

export async function runAgentLauncher(argv, dependencies = {}) {
  const { request, values } = parseGovernorArgs(argv, AGENT_OPTIONS);
  if (values.help) return { help: true, exitCode: 0 };
  if (values.on && values.worktree === 'active')
    throw new InvalidPlacement('--on requires an exact remote worktree selector');
  if (values.surface !== undefined && !['chat', 'terminal'].includes(values.surface))
    throw new Error('Invalid --surface');
  if (values.setup !== undefined && !['run', 'skip', 'inherit'].includes(values.setup))
    throw new Error('Invalid --setup');
  if (values.prompt !== undefined && values['prompt-file'] !== undefined) throw new Error('Choose one prompt source');
  if (values['prompt-file'] !== undefined && !values['prompt-file'].trim()) throw new Error('Invalid --prompt-file');
  if (values.task !== undefined || values.item !== undefined)
    throw new Error('Use the worker subcommand for supervised tasks');
  if (values['new-worktree']) {
    if (values.worktree !== undefined || !values.name?.trim() || (values.repo !== undefined && !values.repo.trim())) {
      throw new Error('--new-worktree requires --name and a valid repo and disallows --worktree');
    }
    values.repo = request.repo;
  } else if (
    !values.worktree?.trim() ||
    ['new-child', 'new-top-level'].includes(values.worktree) ||
    values['no-parent'] ||
    CREATE_FLAGS.some((flag) => values[flag] !== undefined)
  ) {
    throw new Error('Choose an existing --worktree or --new-worktree with creation options');
  }
  request.agentLaunch = true;
  return runGovernedLaunch(request, { ...values, 'dry-run': values['dry-run'] || !values.launch }, dependencies);
}

// Only explicit summary fields can reach the classifier. Also guard against
// accidentally pasting the complete dispatch into one of those fields.
function omitCopiedPayload(task, values, cwd) {
  let payload = values.spec ?? values.prompt;
  const file = values['prompt-file'] ?? values['spec-file'];
  if (file && file !== '-' && (task.summary || task.title || task.kind || task.areas?.length)) {
    const path = resolve(cwd, file);
    try {
      const stat = statSync(path);
      // Never consume stdin, pipes or large attachments to construct a preview.
      if (stat.isFile() && stat.size <= 64 * 1024) payload = readFileSync(path, 'utf8');
    } catch {
      /* A preview can precede creation of the local input file. */
    }
  }
  if (!payload) return;
  const normalized = (text) => text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const body = normalized(payload);
  for (const field of ['summary', 'title', 'kind']) {
    if (task[field] && normalized(task[field]) === body) delete task[field];
  }
  if (task.areas) task.areas = task.areas.filter((text) => normalized(text) !== body);
}

async function runGovernedLaunch(request, values, dependencies) {
  const { env = process.env, now = Date.now } = dependencies;
  const effectiveCwd = request.cwd ?? dependencies.cwd ?? process.cwd();
  if (!recursionBlocked(env)) omitCopiedPayload(request.task, values, effectiveCwd);
  if (request.count !== undefined && request.count !== 1) throw new Error('The launcher accepts one agent per call');
  const ttl = Number(values['lease-ttl-ms'] ?? env.ORCA_GOVERNOR_LEASE_TTL_MS ?? DEFAULT_LEASE_TTL_MS);
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(now() + ttl))
    throw new Error('Invalid lease TTL');
  const mode = values['dry-run'] ? 'dry-run' : 'launch';
  const provenance = callerProvenance({ ...values, origin: await launchOrigin(values.origin ?? 'cli', env) }, env);
  const containsCredential = (value) => hasCredential(value, env);
  if (containsCredential(request.retryOfDispatchId)) throw new Error('Invalid --retry-of dispatch ID');
  const isAgent = request.agentLaunch;
  const readReceipt = isAgent ? agentReceipt : startReceipt;
  const hasPrompt = values.prompt !== undefined || values['prompt-file'] !== undefined;
  let prompt = hasPrompt && mode === 'dry-run' ? '[redacted]' : values.prompt;
  let remoteInput;
  let bufferedStdin;
  const readPrompt = () => readFileSync(resolve(effectiveCwd, values['prompt-file']), 'utf8');
  const prepareRemoteDispatch = () => {
    const remoteFlags = isAgent ? [...CREATE_FLAGS, 'worktree', 'prompt-file'] : ORCA_FLAGS;
    if (remoteFlags.some((key) => containsCredential(values[key]))) {
      throw new InvalidPlacement('Remote dispatch arguments contain a local credential');
    }
    if (values['prompt-file'] !== undefined && prompt === undefined) prompt = readPrompt();
    if (containsCredential(prompt)) throw new InvalidPlacement('Remote launch prompt contains a local credential');
    if (values.spec !== undefined) remoteInput = values.spec;
    if (values['spec-file']) {
      // Send the exact bytes checked locally and avoid a second file read after validation.
      const file = values['spec-file'] === '-' ? 0 : resolve(effectiveCwd, values['spec-file']);
      const input = readFileSync(file, 'utf8');
      if (file === 0) bufferedStdin = input;
      if (containsCredential(input)) throw new InvalidPlacement('Remote dispatch spec contains a local credential');
      remoteInput = input;
    }
  };
  if (mode === 'launch' && !recursionBlocked(env)) {
    if (values.on) prepareRemoteDispatch();
    else if (values['prompt-file'] !== undefined) prompt = readPrompt();
  }
  const { stateFile, logFile } = runtimePaths({ ...request, logFile: values['log-file'] }, env);
  if ([stateFile, `${stateFile}.lock`].includes(logFile))
    throw new Error('State, lock, and telemetry paths must differ');
  const context = { ...dependencies, env, now };
  context.dryRun = mode === 'dry-run';
  context.priority = request.priority;
  context.prepareRemote = () => {
    try {
      prepareRemoteDispatch();
    } catch (error) {
      return error instanceof InvalidPlacement ? 'remote_credentials_detected' : 'remote_spec_unavailable';
    }
  };
  const initial = {
    mode,
    decisionId: generateDecisionId(),
    trigger: dependencies.trigger === 'manual' ? 'manual' : undefined,
    ...provenance,
    retryOfDispatchId: request.retryOfDispatchId,
    launchExecuted: false,
    dispatchId: null
  };
  const planFor = (selected, repo, host = values.on) => {
    if (isAgent) return { start: () => agentArgv(values, selected, repo, prompt, host) };
    const start = (workerValues, workerRepo) =>
      workerArgv(workerValues, selected, workerRepo, host, Boolean(host) && remoteInput !== undefined);
    if (selected.agent !== 'opencode' || !['new-child', 'new-top-level'].includes(values.worktree))
      return { start: () => start(values, repo) };
    const {
      worktree, name, repo: requestedRepo, 'base-branch': baseBranch, setup, comment,
      'display-name': displayName, ...workerValues
    } = values;
    const create = ['worktree', 'create', '--environment', host ?? 'local'];
    const flags = { name: name ?? displayName ?? 'governor-' + initial.decisionId.slice(-8), repo: repo ?? requestedRepo,
      'base-branch': baseBranch, setup, comment };
    for (const [key, value] of Object.entries(flags)) {
      if (value !== undefined) create.push(...flagPair(key, value));
    }
    if (worktree === 'new-top-level') create.push('--no-parent');
    return { create: [...create, '--json'], start: (id) => start({ ...workerValues, worktree: id }) };
  };
  let result;
  let receiptIdentity;
  let receiptTarget;

  if (mode === 'dry-run' || recursionBlocked(env)) {
    const { decision, repo } = await governWorkers(request, context);
    result = { ...decision, ...initial };
    if (mode === 'dry-run') {
      const effectiveRepo = repo ?? values.repo;
      const plan = decision.launchAllowed ? planFor(decision.selected, effectiveRepo) : null;
      const args = plan?.start('<created-worktree-id>') ?? [];
      const redact = (value) =>
        containsCredential(value)
          ? '[redacted]'
          : value === effectiveRepo && /^id:[a-f0-9-]{36}$/i.test(effectiveRepo)
            ? value
            : redactSecrets(value, env.OPENROUTER_API_KEY);
      result.command = args.length ? redact(env.ORCA_CLI_COMMAND || 'orca') : null;
      result.argv = args.map((arg, index) => {
        if (
          ['--from', '--spec', '--spec-file', '--prompt', '--comment', '--' + 'task' + '-title'].includes(
            args[index - 1]
          )
        )
          return '[redacted]';
        if (/^--(?:spec|spec-file|prompt|comment|task.title)=/.test(arg)) return arg.split('=')[0] + '=[redacted]';
        if (arg.startsWith('--from=')) return '--from=[redacted]';
        return redact(arg);
      });
      result.argvRedacted =
        (args.length > 0 && isAgent && hasPrompt) ||
        args.some((arg, index) => arg !== result.argv[index]) ||
        (args.length > 0 && result.command !== (env.ORCA_CLI_COMMAND || 'orca'));
      if (plan?.create) {
        const create = plan.create.map((arg, index) => plan.create[index - 1] === '--comment'
          ? '[redacted]' : arg.startsWith('--comment=') ? '--comment=[redacted]' : redact(arg));
        result.argvRedacted ||= create.some((arg, index) => arg !== plan.create[index]);
        result.commandPlan = [create, result.argv].map((argv) => ({ command: result.command, argv }));
      }
    }
  } else {
    try {
      await withStateLock(
        stateFile,
        async () => {
          const { decision, leases, repo, computeReservation } = await governWorkers(request, {
            ...context,
            leases: readGovernorState(stateFile)
          });
          const resolved = {
            ...decision,
            ...initial,
            repoHash: handleHashes(repo?.replace(/^id:/, ''))[0] ?? decision.repoHash
          };
          if (!decision.launchAllowed) {
            if (leases) writeGovernorState(stateFile, leases);
            result = resolved;
            return;
          }

          const lease = createLease(decision, now(), ttl);
          if (request.retryOfDispatchId) lease.retryOfDispatchId = request.retryOfDispatchId;
          const compute = await reserveCompute(computeReservation, lease, { now, env });
          if (compute.refusal) {
            writeGovernorState(stateFile, leases);
            result = { ...resolved, ...compute.refusal };
            return;
          }
          if (compute.leaseId) resolved.computeLeaseId = compute.leaseId;
          // Reserve before calling Orca, so even interruption cannot open a same-tick race.
          try {
            writeGovernorState(stateFile, [...leases, lease]);
          } catch (error) {
            await compute.release();
            throw error;
          }
          const target = decision.autoOffloaded ? decision.host : values.on;
          const plan = planFor(decision.selected, repo, target);
          const creation = plan.create && tryStart(plan.create, { ...context, stdin: 'ignore' }, Boolean(target), worktreeReceipt);
          const input = target ? remoteInput : bufferedStdin;
          const stdin = input !== undefined ? 'pipe' : values['spec-file'] === '-' ? 'inherit' : 'ignore';
          const createFailed = creation && !creation.confirmed;
          const start = createFailed ? creation : tryStart(
            plan.start(creation?.receipt.worktree.id), { ...context, stdin, input }, Boolean(target), readReceipt
          );
          const { receipt, confirmed } = start;
          if (createFailed || (start.rejected && !receipt)) {
            result = {
              ...resolved,
              action: 'launch_rejected',
              reason: createFailed ? 'orca_worktree_create_failed' : 'orca_launch_rejected',
              launchAllowed: false,
              launchExecuted: false,
              orcaErrorCode: start.orcaErrorCode,
              orcaErrorMessage: start.orcaErrorMessage,
              stateWriteFailed: false
            };
            try {
              writeGovernorState(stateFile, leases);
              await compute.release();
              delete result.computeLeaseId;
            } catch {
              result.stateWriteFailed = true;
            }
            return;
          }
          if (receipt && creation) {
            receipt.worktree ??= creation.receipt.worktree;
            receipt.worktreeId ??= creation.receipt.worktree.id;
          }
          const dispatchId = containsCredential(receipt?.dispatchId) ? null : (receipt?.dispatchId ?? null);
          let stateWriteFailed = false;
          if (receipt) {
            try {
              writeGovernorState(stateFile, [
                ...leases,
                {
                  ...lease,
                  dispatchId,
                  terminalHash: receipt.terminalHash,
                  worktreeId: receipt.worktreeId,
                  expiresAt: now() + ttl
                }
              ]);
            } catch {
              stateWriteFailed = true;
            }
          }
          result = {
            ...resolved,
            action: confirmed ? 'launched' : 'launch_unconfirmed',
            reason: confirmed ? (isAgent ? 'orca_agent_started' : 'orca_worker_started') : 'orca_start_unconfirmed',
            launchAllowed: confirmed,
            sessionHash: isAgent ? receipt?.terminalHash : undefined,
            launchExecuted: true,
            dispatchId,
            leaseId: lease.id,
            stateWriteFailed
          };
          if (receipt) {
            const created = isAgent ? values['new-worktree'] : ['new-child', 'new-top-level'].includes(request.worktree);
            receiptTarget = target;
            receiptIdentity = receiptBinding(receipt, {
              runOrca, context, target, created, repo, dispatchId, retry: Boolean(request.retryOfDispatchId),
              childEnv: governedChildEnv(env, Boolean(target))
            });
          }
        },
        dependencies.lockWaitMs
      );
    } catch (error) {
      if (result) result.stateLockReleaseFailed = true;
      else {
        // Return the usual envelope without sending a request or exposing subprocess errors.
        const { decision } = await governWorkers(request, { ...context, env: { ...env, ORCA_GOVERNOR_DEPTH: '1' } });
        result = {
          ...decision,
          ...initial,
          action: error.code === 'EEXIST' ? 'state_busy' : 'state_unavailable',
          reason: 'lease_lock_or_state_unavailable'
        };
      }
    }
  }

  if (receiptIdentity) Object.assign(result, writeLaunchBinding(result, receiptIdentity, {
    ...context, target: receiptTarget, runOrca, childEnv: governedChildEnv(env, Boolean(receiptTarget))
  }));
  if (result.launchExecuted === true && result.abExperiment) {
    const abStateDir = request.stateDir ?? (request.stateFile ? dirname(stateFile) : runtimePaths(request, env).dir);
    try {
      recordAbLaunch(
        {
          timestamp: result.timestamp,
          experimentId: result.abExperiment.id,
          decisionId: result.decisionId,
          dispatchId: result.dispatchId,
          arm: result.abExperiment.arm ?? result.selected,
          tier: result.tier,
          lane: result.abExperiment.lane,
          pairKey: result.abExperiment.pairKey,
          mode: result.abExperiment.mode,
          primaryArm: result.abExperiment.primaryArm ?? null,
          origin: result.origin,
          host: result.host,
          repoHash: result.repoHash,
          quotaBefore: result.abQuotaBefore
        },
        { stateDir: abStateDir, env, now }
      );
      result.abLaunchWritten = true;
    } catch {
      result.abLaunchWritten = false;
    }
  }
  try {
    appendTelemetry(logFile, result, env);
    result.telemetryWritten = true;
  } catch {
    result.telemetryWritten = false;
  }
  return { result, exitCode: result.launchAllowed || result.action === 'script' ? 0 : 1 };
}
