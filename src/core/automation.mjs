import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { normalizeConfig, readConfig, safeName, writeAtomicState } from './config.mjs';
import {
  createLease,
  createOrcaReaders,
  DEFAULT_LEASE_TTL_MS,
  governWorkers,
  handleHashes,
  isActiveChat,
  isActiveChatAgent,
  isActiveWorker,
  isLeasedCaller,
  isSettledChat,
  localCredentials,
  normalizeInventory,
  readGovernorState,
  recursionBlocked,
  redactSecrets,
  runOrca,
  runtimePaths,
  withStateLock,
  worktreeAgentHashes,
  writeGovernorState
} from './governor.mjs';
import { appendTelemetry, callerProvenance, governedChildEnv, reserveCompute } from './launcher.mjs';
import { generateDecisionId, normalizeSessionId } from '../provenance.js';
import { receiptBinding, writeLaunchBinding } from './launch-provenance.mjs';

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const HASH = /^[a-f\d]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_WORKTREE_AGE_MS = 24 * 60 * 60_000;

const OPTIONS = Object.fromEntries([
  ...[
    'job',
    'automation-id',
    'scheduled-hour',
    'scheduled-minute',
    'timezone',
    'grace-minutes',
    'repo',
    'summary',
    'kind',
    'file-count',
    'state-file',
    'auto-state-file',
    'log-file',
    'override',
    'origin',
    'from'
  ].map((key) => [key, { type: 'string' }]),
  ...['precheck', 'launch', 'json', 'dry-run', 'ignore-window', 'manual', 'allow-repeat-today', 'help'].map((key) => [
    key,
    { type: 'boolean' }
  ])
]);

const HELP = `Usage: orca-governor job --job NAME [--automation-id ID] [--repo SELECTOR]
  [--precheck | --launch | --dry-run] [--scheduled-hour H] [--scheduled-minute M]
  [--timezone IANA] [--grace-minutes N] [--summary TEXT] [--override AGENT/MODEL[:EFFORT]]
  [--manual [--allow-repeat-today]] [--ignore-window] [--origin automation] [--from HANDLE]
  [--state-file PATH] [--auto-state-file PATH] [--log-file PATH]
Preview by default. A scheduled --precheck returns 20 for a confirmed chat or 24 for suppression.`;

function integer(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max)
    throw new Error('Invalid integer');
  return Number(value);
}

function parseAutomationArgs(argv, env, config) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (values.help) return { help: true };
  const id = values['automation-id'];
  const job = values.job ?? Object.keys(config.automations).find((key) => config.automations[key].id === id) ?? id;
  const registry = config.automations[job] ?? {};
  const automationId = id ?? registry.id;
  const kind = values.kind ?? 'routine';
  if (!safeName(job) || !safeName(automationId) || (registry.id && registry.id !== automationId))
    throw new Error('Invalid job');
  if (values['allow-repeat-today'] && !values.manual) throw new Error('Repeats require manual mode');
  if (values.precheck && values.manual) throw new Error('A scheduled precheck cannot be manual');
  const repo = values.repo;
  if (repo !== undefined && !repo.trim()) throw new Error('Invalid repo');
  const timezone = values.timezone ?? registry.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const { stateFile, logFile, autoStateFile } = runtimePaths(
    { stateFile: values['state-file'], logFile: values['log-file'], autoStateFile: values['auto-state-file'] },
    env
  );
  const files = [stateFile, autoStateFile, logFile, `${stateFile}.lock`, `${autoStateFile}.lock`];
  if (new Set(files).size !== files.length) throw new Error('State, lock and telemetry paths must differ');
  return {
    job,
    automationId,
    repo,
    stateFile,
    autoStateFile,
    logFile,
    formatter,
    provenance: callerProvenance({ ...values, origin: values.origin ?? 'automation' }, env),
    from: values.from,
    scheduledMinute:
      integer(values['scheduled-hour'], registry.scheduleHour ?? 0, 23) * 60 +
      integer(values['scheduled-minute'], registry.scheduleMinute ?? 0, 59),
    graceMinutes: integer(values['grace-minutes'], registry.graceMinutes ?? 35, 1440),
    dryRun: values['dry-run'] || !(values.precheck || values.launch),
    ignoreWindow: values['ignore-window'],
    manual: values.manual,
    allowRepeat: values['allow-repeat-today'],
    override: values.override,
    task: {
      summary: values.summary ?? 'Scheduled repository maintenance',
      kind,
      fileCount: integer(values['file-count'], 1)
    }
  };
}

function scheduleDate(formatter, timestamp, scheduledMinute, graceMinutes, manual) {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    formatter.formatToParts(timestamp).map(({ type, value }) => [type, value])
  );
  const distance =
    Number(hour) * 60 + Number(minute) + (Number(second) + (timestamp % 1000) / 1000) / 60 - scheduledMinute;
  const calendarDay = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const offset = [0, 1, -1].find((days) => distance - days * 1440 >= -2 && distance - days * 1440 <= graceMinutes);
  return {
    date: new Date(calendarDay + (manual ? 0 : (offset ?? 0) * 86_400_000)).toISOString().slice(0, 10),
    inWindow: offset !== undefined
  };
}

function jobNames(job, date, prefix = 'auto') {
  const suffix = job + '-' + date.replaceAll('-', '');
  return { scheduled: prefix + '-' + suffix, manual: 'manual-' + suffix };
}

function repeatPattern(name) {
  return new RegExp(`^${name}-r([1-9]\\d*)$`);
}

function matchesJobDate(name, { scheduled, manual }) {
  return [scheduled, manual].includes(name) || repeatPattern(manual).test(name);
}

function readLedger(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const data = JSON.parse(raw);
  if (
    data?.version !== 1 ||
    !Array.isArray(data.runs) ||
    !data.runs.every(
      (run) =>
        safeName(run?.job) &&
        DATE.test(run.date) &&
        safeName(run.automationId) &&
        (run.prefix === undefined || safeName(run.prefix)) &&
        (run.group === undefined || safeName(run.group)) &&
        typeof run.worktreeName === 'string' &&
        matchesJobDate(run.worktreeName, jobNames(run.job, run.date, run.prefix)) &&
        Number.isFinite(Date.parse(run.timestamp)) &&
        (run.status === 'pending' ||
          (['dispatched', 'completed'].includes(run.status) &&
            typeof run.worktreeId === 'string' &&
            run.worktreeId &&
            HASH.test(run.handleHash)))
    )
  ) {
    throw new Error('Invalid automation state');
  }
  return data.runs;
}

function names(row) {
  const workspace = row.workspace ?? row.worktree;
  return [
    row.name,
    row.displayName,
    row.workspaceName,
    row.branch,
    row.path,
    row.worktreeId,
    row.id,
    workspace,
    workspace?.name,
    workspace?.displayName,
    workspace?.path,
    workspace?.id
  ]
    .filter((value) => typeof value === 'string')
    .map((value) => value.split(/::|\//).at(-1));
}

function ledgerWorktree(run, rows) {
  return rows.find((row) =>
    run.worktreeId ? (row.worktreeId ?? row.id) === run.worktreeId : names(row).includes(run.worktreeName)
  );
}

const chatStatus = (agent) => agent?.state ?? agent?.mainAgent?.state ?? agent?.activity?.status ?? agent?.status;

function activeWorktree(row) {
  return row?.agents?.length
    ? row.agents.some((agent) => isActiveChatAgent(agent, (entry) => chatStatus(entry) ?? row.status))
    : isActiveChat(row?.status);
}

function ledgerRunSettled(run, rows) {
  if (run.status !== 'dispatched') return false;
  const row = ledgerWorktree(run, rows);
  if (!row || activeWorktree(row)) return false;
  const agent = (row.agents ?? []).find((candidate) => worktreeAgentHashes(candidate).includes(run.handleHash));
  return isSettledChat(agent ? chatStatus(agent) : row.status);
}

function ledgerActive(run, rows, now) {
  if (run.status === 'completed' || ledgerRunSettled(run, rows)) return false;
  if (activeWorktree(ledgerWorktree(run, rows))) return true;
  const timeout = run.status === 'pending' ? DEFAULT_LEASE_TTL_MS : MAX_WORKTREE_AGE_MS;
  return now - Date.parse(run.timestamp) < timeout;
}

function worktreeCreateArgv(repo, name, { agent, model, effort }, prompt) {
  return [
    'worktree',
    'create',
    '--environment',
    'local',
    '--repo',
    repo,
    '--name',
    name,
    '--no-parent',
    '--surface',
    'chat',
    '--agent',
    agent,
    '--model',
    model,
    ...(effort ? ['--effort', effort] : []),
    ...(prompt.startsWith('--') ? [`--prompt=${prompt}`] : ['--prompt', prompt]),
    '--json'
  ];
}

function readLaunchReceipt(raw, manual) {
  const reply = JSON.parse(raw);
  const { launch, agentTerminalHandle, worktree } = reply?.result ?? {};
  const handle = launch?.outcome?.sessionId ?? launch?.outcome?.handle ?? agentTerminalHandle;
  const sessionId = normalizeSessionId(handle);
  const handleHash = (!manual || UUID.test(sessionId)) && handleHashes(handle)[0];
  if (
    launch?.outcome?.kind === 'terminal' ||
    reply?.ok !== true ||
    !handleHash ||
    typeof worktree?.id !== 'string' ||
    !worktree.id
  ) {
    throw new Error('Unconfirmed automation launch');
  }
  return { worktreeId: worktree.id, worktree, handleHash, sessionId };
}

export async function runAutomationGovernor(argv = process.argv.slice(2), dependencies = {}) {
  const { env = process.env, now = Date.now } = dependencies;
  let options;
  let config;
  try {
    config = dependencies.config ? normalizeConfig(dependencies.config) : readConfig(env);
    options = parseAutomationArgs(argv, env, config);
  } catch {
    return {
      exitCode: 25,
      result: { action: 'state_unavailable', reason: 'invalid_arguments' },
      line: 'GOVERNED_SKIPPED action=state_unavailable reason=invalid_arguments'
    };
  }
  if (options.help) return { exitCode: 0, line: HELP };
  const {
    job,
    automationId,
    repo,
    stateFile,
    autoStateFile,
    logFile,
    formatter,
    scheduledMinute,
    graceMinutes,
    dryRun,
    ignoreWindow,
    manual,
    allowRepeat,
    override,
    task,
    provenance,
    from
  } = options;
  const { date, inWindow } = scheduleDate(formatter, now(), scheduledMinute, graceMinutes, manual);
  const registry = config.automations[job] ?? {};
  const prefix = registry.worktreePrefix ?? 'auto';
  const group = registry.overlapGroup ?? 'default';
  const dailyNames = jobNames(job, date, prefix);
  const jobs = { ...config.automations, [job]: registry };
  const siblings = Object.entries(jobs).filter(([, spec]) => (spec.overlapGroup ?? 'default') === group);
  const overlaps = (name) =>
    siblings.some(([key, spec]) => {
      const stem = (spec.worktreePrefix ?? 'auto') + '-' + key + '-';
      return name.startsWith(stem) || name.startsWith('manual-' + key + '-');
    });

  const windowOpen = () => {
    const current = scheduleDate(formatter, now(), scheduledMinute, graceMinutes, manual);
    if (manual) return current.date === date;
    return ignoreWindow || (inWindow && current.inWindow && current.date === date);
  };
  const mode = manual ? (dryRun ? 'manual-dry-run' : 'manual') : dryRun ? 'dry-run' : 'precheck';
  const base = {
    job,
    decisionId: generateDecisionId(),
    date,
    timestamp: new Date(now()).toISOString(),
    host: 'local',
    ...(repo ? { repoHash: handleHashes(repo.replace(/^id:/, ''))[0] } : {}),
    mode,
    trigger: manual ? 'manual' : undefined,
    ...provenance,
    launchAllowed: false,
    launchExecuted: false
  };
  const skip = (exitCode, action, reason = action, decision = {}) => ({
    exitCode: !manual && exitCode >= 21 && exitCode <= 23 ? 24 : exitCode,
    result: { ...base, ...decision, action, reason },
    line: `GOVERNED_SKIPPED job=${job} date=${date} action=${action} reason=${reason}`
  });
  const context = { ...dependencies, env, now, config, dryRun };
  const readers = createOrcaReaders(context);
  const {
    readWorkers = readers.readWorkers,
    readWorktreeChats = readers.readWorktreeChats,
    readAutomationPrompt = readers.readAutomationPrompt
  } = dependencies;
  const expired = (decision) =>
    manual
      ? skip(25, 'state_unavailable', 'manual_date_changed', decision)
      : skip(23, 'catchup_window_expired', undefined, decision);
  const runLocked = async () => {
    const leases = readGovernorState(stateFile);
    if (isLeasedCaller(env, leases, from)) return skip(25, 'recursion_blocked', 'governed_worker_identity');
    if (!windowOpen()) return expired();
    const runs = readLedger(autoStateFile);
    const [workerRead, chatRead] = await Promise.allSettled([
      Promise.resolve().then(() => readWorkers()),
      Promise.resolve().then(() => readWorktreeChats())
    ]);
    const workers = normalizeInventory(workerRead.value, 'workers');
    const chats = normalizeInventory(chatRead.value, 'worktrees');
    const unavailableHosts = [...new Set([...workers.unavailableHosts, ...chats.unavailableHosts])];
    const liveWorkers = workers.rows;
    const worktrees = chats.rows;
    if (
      liveWorkers.some((worker) => isActiveWorker(worker) && names(worker).some(overlaps)) ||
      worktrees.some((row) => activeWorktree(row) && names(row).some(overlaps)) ||
      runs.some((run) => (run.group ?? 'default') === group && ledgerActive(run, worktrees, now()))
    )
      return skip(21, 'overlap_blocked');
    if (unavailableHosts.length) {
      return skip(25, 'state_unavailable', 'orca_automation_inventory_unavailable', { unavailableHosts });
    }
    const knownNames = new Set([
      ...runs.map((run) => run.worktreeName),
      ...[...worktrees, ...liveWorkers].flatMap(names)
    ]);
    if (
      !allowRepeat &&
      (runs.some((run) => (run.job === job || run.automationId === automationId) && run.date === date) ||
        [...knownNames].some((name) => matchesJobDate(name, dailyNames)))
    ) {
      return skip(22, 'duplicate_blocked');
    }
    const repeat = repeatPattern(dailyNames.manual);
    const sequence = allowRepeat
      ? [...knownNames].reduce((max, name) => {
          const number = BigInt(repeat.exec(name)?.[1] ?? 0);
          return number > max ? number : max;
        }, 0n) + 1n
      : null;
    const name = manual ? `${dailyNames.manual}${sequence ? `-r${sequence}` : ''}` : dailyNames.scheduled;
    const dedupKey = `governor-${manual ? 'manual' : 'auto'}:${job}:${date}${sequence ? `:r${sequence}` : ''}`;
    const request = {
      task,
      stateFile,
      repo,
      worktree: 'new-top-level',
      name,
      dedupKey,
      override,
      from,
      noAutoOffload: true
    };
    const prompt = await readAutomationPrompt(automationId);
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Missing saved automation prompt');
    if (prompt.trim() === task.summary.trim()) delete task.summary;
    const {
      decision,
      leases: prunedLeases,
      repo: resolvedRepo,
      computeReservation
    } = await governWorkers(request, {
      ...context,
      leases,
      readWorkers: () => workerRead.value,
      readWorktreeChats: () => chatRead.value
    });
    if (decision.action === 'recursion_blocked') return skip(25, decision.action, decision.reason, decision);
    if (manual && decision.action === 'dedup_blocked') return skip(22, decision.action, decision.reason, decision);
    if (!decision.launchAllowed) return skip(24, decision.action, decision.reason, decision);
    if (!windowOpen()) return expired({ ...decision, launchAllowed: false });
    if (!resolvedRepo) return skip(25, 'state_unavailable', 'missing_repo');
    if (dryRun) {
      const repo = resolvedRepo;
      const previewRepo = localCredentials(env).some((credential) => repo.includes(credential))
        ? '[redacted]'
        : repo.startsWith('id:') && UUID.test(repo.slice(3))
          ? repo
          : redactSecrets(repo, env.OPENROUTER_API_KEY);
      return {
        exitCode: 0,
        result: {
          ...decision,
          ...base,
          launchAllowed: true,
          worktreeName: name,
          worktreeCreateArgv: worktreeCreateArgv(previewRepo, name, decision.selected, '[redacted]')
        }
      };
    }

    const lease = createLease(decision, now(), DEFAULT_LEASE_TTL_MS);
    const compute = await reserveCompute(computeReservation, lease, { now, env });
    if (compute.refusal) return skip(24, compute.refusal.action, compute.refusal.reason, { ...decision, ...compute.refusal });
    const pending = {
      job,
      date,
      automationId,
      prefix,
      group,
      worktreeName: name,
      selected: decision.selected,
      timestamp: new Date(now()).toISOString(),
      status: 'pending'
    };
    const prunedRuns = runs.map((run) => (ledgerRunSettled(run, worktrees) ? { ...run, status: 'completed' } : run));
    writeGovernorState(stateFile, [...prunedLeases, lease]);
    writeAtomicState(autoStateFile, { version: 1, runs: [...prunedRuns, pending] });
    try {
      const raw = runOrca(worktreeCreateArgv(resolvedRepo, name, decision.selected, prompt), {
        ...context,
        env: governedChildEnv(env),
        timeout: dependencies.launchTimeout ?? 120_000
      });
      const receipt = readLaunchReceipt(raw, manual);
      const { worktreeId, handleHash } = receipt;
      const binding = writeLaunchBinding(
        { ...base, ...decision, action: 'launched', reason: 'orca_automation_chat_started' },
        receiptBinding(receipt, { created: true, repo: resolvedRepo }),
        context
      );
      writeGovernorState(stateFile, [...prunedLeases, { ...lease, worktreeId, terminalHash: handleHash }]);
      writeAtomicState(autoStateFile, {
        version: 1,
        runs: [...prunedRuns, { ...pending, worktreeId, handleHash, status: 'dispatched' }]
      });
      const { id, effort } = decision.selected;
      return {
        exitCode: manual ? 0 : 20,
        result: {
          ...base,
          ...decision,
          action: 'launched',
          reason: 'orca_automation_chat_started',
          launchExecuted: true,
          ...binding,
          repoHash: handleHashes(resolvedRepo.replace(/^id:/, ''))[0],
          worktreeName: name,
          sessionHash: handleHash
        },
        line: `GOVERNED_DISPATCHED job=${job} date=${date} model=${id}${effort ? `:${effort}` : ''} worktree=${name}${manual ? '' : ' (raw terminal launch suppressed)'}`
      };
    } catch {
      return {
        exitCode: 25,
        result: {
          ...base,
          ...decision,
          action: 'launch_unconfirmed',
          reason: 'orca_automation_start_unconfirmed',
          launchAllowed: false,
          launchExecuted: true
        },
        line: `GOVERNED_UNCONFIRMED job=${job} date=${date} action=launch_unconfirmed reason=orca_automation_start_unconfirmed`
      };
    }
  };

  let outcome;
  if (recursionBlocked(env)) outcome = skip(25, 'recursion_blocked', 'governor_recursion_guard');
  if (!outcome && (from || env.ORCA_TERMINAL_HANDLE || env.ORCA_AGENT_SESSION_ID || env.ORCA_DISPATCH_ID)) {
    try {
      if (isLeasedCaller(env, readGovernorState(stateFile), from))
        outcome = skip(25, 'recursion_blocked', 'governed_worker_identity');
    } catch {
      /* The state is checked again with both locks held. */
    }
  }
  if (!outcome) {
    try {
      await withStateLock(
        autoStateFile,
        () =>
          withStateLock(
            stateFile,
            async () => {
              outcome = await runLocked();
            },
            dependencies.lockWaitMs
          ),
        dependencies.lockWaitMs
      );
    } catch {
      outcome ??= skip(25, 'state_unavailable', 'automation_state_or_prompt_unavailable');
    }
  }
  try {
    appendTelemetry(logFile, outcome.result);
    outcome.result.telemetryWritten = true;
  } catch {
    outcome.result.telemetryWritten = false;
  }
  return outcome;
}
