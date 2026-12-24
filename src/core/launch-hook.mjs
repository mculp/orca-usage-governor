import { canonicalModel, modelCap, MODEL_POLICY, paused, routeModel, tuple } from './catalog.mjs';
import { classifyComputeWorkload } from './compute.mjs';
import { COMPUTE_WORKLOADS, runtimePaths } from './config.mjs';
import { handleHashes, workspaceRepoId } from './fleet.mjs';
import { isLinkedWorktree, writeLaunchBinding } from './launch-provenance.mjs';
import { appendTelemetry } from './launcher.mjs';
import { hasCredential } from './privacy.mjs';
import { isModelDeniedByLock, matchRepoLock, repoLockSummary } from './repo-locks.mjs';
import { background } from './runtime.mjs';
import { generateDecisionId, normalizeSessionId } from '../provenance.js';

const executables = { claude: 'claude', codex: 'codex', agy: 'antigravity', 'cursor-agent': 'cursor' };
const pass = { action: 'pass' };
const modelWord = (value) => typeof value === 'string' && /^[\w.][\w.-]*$/.test(value);
const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim()) ?? null;

// Accept only literal words. Retain the original byte ranges so rewriting one
// option never re-quotes the rest of a launch or changes permission flags.
function parseCommand(command) {
  if (typeof command !== 'string' || command.length > 8192 || /[\r\n\0]/.test(command)) return;
  const words = [];
  const token = /[ \t]+|(?:--(?:model|effort)=)?'[^']*'|[a-zA-Z0-9_.:/=@,+-]+/y;
  while (token.lastIndex < command.length) {
    const index = token.lastIndex;
    const match = token.exec(command);
    if (!match) return;
    const raw = match[0];
    if (/^[ \t]/.test(raw)) continue;
    if (index && !/[ \t]/.test(command[index - 1])) return;
    const quote = raw.startsWith("'") ? 1 : 0;
    const end = token.lastIndex - quote;
    words.push({ start: index + quote, end, text: command.slice(index + quote, end) });
  }
  const executable = words.shift()?.text.split('/').pop();
  if (!Object.hasOwn(executables, executable)) return;
  const agent = executables[executable];
  let model, effort;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.text === '--' || !word.text.startsWith('-')) return;
    const [flag] = word.text.split('=');
    if (flag === '--model' || flag === '-m' || flag === '--effort') {
      const value =
        flag === word.text
          ? words[++i]
          : { start: word.start + flag.length + 1, end: word.end, text: word.text.slice(flag.length + 1) };
      if (value && flag !== word.text && value.text.startsWith("'") && value.text.endsWith("'")) {
        value.start++;
        value.end--;
        value.text = value.text.slice(1, -1);
      }
      if (!modelWord(value?.text)) return;
      if (flag === '--effort') {
        if (effort) return;
        effort = value;
      } else {
        if (model) return;
        model = value;
      }
    } else if (['-c', '--config'].includes(flag)) {
      if (agent !== 'codex' || flag !== word.text || effort) return;
      const arg = words[++i];
      const value = /^model_reasoning_effort="([\w-]+)"$/.exec(arg?.text);
      if (!value) return;
      effort = { start: arg.end - value[1].length - 1, end: arg.end - 1, text: value[1] };
    } else if (
      [
        '--permission-mode',
        '--sandbox',
        '--ask' + '-for-approval',
        '--add-dir',
        '--cwd',
        '--profile',
        '--session-id'
      ].includes(flag)
    ) {
      if (flag === word.text && (!words[++i] || words[i].text.startsWith('-'))) return;
    } else if (
      ![
        '--dangerously-skip-permissions',
        '--dangerously-bypass-approvals-and-sandbox',
        '--allow-dangerously-skip-permissions',
        '--full-auto',
        '--yolo',
        '--force',
        '--trust',
        '--no-alt-screen',
        '--verbose',
        '--enable-auto-mode',
        '--disable-slash-commands',
        '--continue'
      ].includes(flag)
    )
      return;
  }
  return { agent, model, effort };
}

function rewrite(command, parsed, target, explicitEffort) {
  const { model, effort, agent } = parsed;
  if (target.agent !== agent) return null;
  const edits = [[model, target.model]];
  let selectedEffort = effort?.text ?? null;
  if (effort) {
    if (target.effort === null) return null;
    if (explicitEffort || !MODEL_POLICY[target.id].efforts.includes(effort.text)) {
      edits.push([effort, target.effort]);
      selectedEffort = target.effort;
    }
  } else if (explicitEffort) {
    if (agent === 'codex') command += ' -c \'model_reasoning_effort="' + target.effort + '"\'';
    else if (agent === 'claude') command += " --effort '" + target.effort + "'";
    else return null;
    selectedEffort = target.effort;
  }
  for (const [range, value] of edits.sort(([a], [b]) => b.start - a.start)) {
    command = command.slice(0, range.start) + value + command.slice(range.end);
  }
  return { command, effort: selectedEffort };
}

function commandExecutableAgent(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  const first = /^'([^']+)'|^"([^"]+)"|^(\S+)/.exec(trimmed);
  const token = first?.[1] ?? first?.[2] ?? first?.[3];
  const exe = token?.split('/').pop();
  return exe && Object.hasOwn(executables, exe) ? executables[exe] : null;
}

// Only an explicit workload counts here. Summaries and commands are never inspected, so
// coding sessions and bot chats pass. Launches the governor admitted already hold a lease.
function heavyComputeCapped(event, local, policy) {
  const { env } = event;
  if (policy.compute?.enabled === false || env?.ORCA_GOVERNOR_ACTIVE === '1' || !local.compute) return false;
  if (env?.ORCA_GOVERNOR_PRIORITY === 'express' && policy.compute?.enforceLaptopCapOnExpress === false) return false;
  const workload = firstText(event.workload, env?.ORCA_GOVERNOR_WORKLOAD) ?? undefined;
  if (workload !== undefined && !COMPUTE_WORKLOADS.includes(workload)) return false;
  const kind = classifyComputeWorkload({ workload, needsBlender: event.needsBlender });
  const { role, activeBlender, maxConcurrentBlender, activeHeavy, maxConcurrentHeavyCompute } = local.compute;
  return kind.isHeavyCompute && role === 'interactive' && (activeHeavy >= maxConcurrentHeavyCompute ||
    (kind.isBlenderWorkload && activeBlender >= maxConcurrentBlender));
}

export function evaluateLaunchHook({ event, snapshot = {}, policy = {}, workspaceHost }) {
  if (policy.hookMode === 'off' || !event) return pass;
  const lockContext = {
    repo: event.repo,
    repoId: firstText(event.repoId, workspaceHost?.repoId, workspaceHost?.projectId, workspaceRepoId(event.workspaceId ?? workspaceHost?.id)),
    repoName: firstText(event.repoName, workspaceHost?.name),
    project: firstText(event.project, workspaceHost?.project),
    projectPath: firstText(event.projectPath, workspaceHost?.repoPath),
    worktree: firstText(event.workspaceId, workspaceHost?.id),
    worktreePath: firstText(event.worktreePath, event.workspacePath, workspaceHost?.path),
    cwd: firstText(event.cwd, event.workspacePath, workspaceHost?.path)
  };
  const repoLock = matchRepoLock(policy, lockContext);
  if (workspaceHost === undefined && !repoLock) return pass;
  const host = typeof workspaceHost === 'object' ? workspaceHost?.hostId : workspaceHost;
  const path = workspaceHost?.path ?? event.workspacePath ?? event.cwd ?? event.workspaceId ?? '';
  if ((host != null && host !== 'local') || /(?:^|::)[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(path)) return pass;
  const parsed = parseCommand(event.command);
  if (repoLock) {
    const rawAgent =
      parsed?.agent ??
      (typeof event.agent === 'string' && event.agent.trim()
        ? (executables[event.agent.trim()] ?? event.agent.trim().toLowerCase())
        : commandExecutableAgent(event.command));
    const rawModel = parsed?.model?.text ?? (typeof event.model === 'string' && event.model.trim() ? event.model.trim() : null);
    const candidateModelId = rawModel
      ? (rawModel.includes('/') ? rawModel : rawAgent ? `${rawAgent}/${rawModel}` : rawModel)
      : null;
    if (isModelDeniedByLock(repoLock, candidateModelId, rawAgent)) {
      const allowedText = repoLock.allowedModels?.length ? ` (allowed: ${repoLock.allowedModels.join(', ')})` : '';
      const denyMessage = `Blocked by repo policy lock "${repoLock.id}"${allowedText}`;
      const selected = {
        agent: rawAgent,
        model: rawModel,
        id: candidateModelId && Object.hasOwn(MODEL_POLICY, candidateModelId) ? candidateModelId : null,
        effort: parsed?.effort?.text ?? (modelWord(event.effort) ? event.effort : null)
      };
      const decision = {
        action: 'deny',
        reason: 'repo_lock_model_denied',
        host: 'local',
        selected,
        source: null,
        repoLock: repoLockSummary(repoLock, { blocked: true })
      };
      if (policy.hookMode !== 'enforce') {
        return {
          action: 'pass',
          shadowDecision: decision,
          launchDecision: { action: 'pass', reason: 'shadow_mode', host: 'local', selected }
        };
      }
      return { action: 'deny', reason: denyMessage, decision };
    }
  }
  if (!parsed || (event.agent && parsed.agent !== event.agent && executables[event.agent] !== parsed.agent))
    return pass;
  const source = parsed.agent + '/' + parsed.model?.text;
  const known = Object.hasOwn(MODEL_POLICY, source);
  const target = known && routeModel(tuple(source), policy);
  const local = snapshot.hosts?.local ?? {};
  const hostCap = local.maxConcurrent ?? policy.hosts?.local?.maxConcurrent;
  // Express launches, and launches the governor already admitted, may use the reserved slots.
  const reserve = local.expressReserveSlots ?? policy.hosts?.local?.expressReserveSlots ?? 0;
  const admitted = event.env?.ORCA_GOVERNOR_PRIORITY === 'express' || event.env?.ORCA_GOVERNOR_ACTIVE === '1';
  const normalCap = hostCap != null && reserve > 0 && !admitted ? Math.max(1, hostCap - reserve) : hostCap;
  const cap = target && modelCap(target.id, policy);
  let action = 'pass';
  let reason = 'no_change';
  let rewritten;
  if (local.healthReason) {
    action = 'deny';
    reason = local.healthReason;
  } else if (heavyComputeCapped(event, local, policy)) {
    action = 'deny';
    reason = 'laptop_heavy_compute_cap_reached';
  } else if (hostCap != null && local.active >= normalCap) {
    action = 'deny';
    reason = local.active >= hostCap ? 'local_host_concurrency_cap' : 'local_express_slot_reserved';
  } else if (target && paused(target.id, policy)) {
    action = 'deny';
    reason = 'model_paused';
  } else if (target && cap != null && (snapshot.modelCounts?.[canonicalModel(target.id)] ?? 0) >= cap) {
    action = 'deny';
    reason = 'model_concurrency_cap';
  } else if (target?.redirected) {
    if (repoLock && isModelDeniedByLock(repoLock, target.id, target.agent)) {
      action = 'deny';
      reason = 'repo_lock_model_denied';
    } else {
      const rule = policy.modelRedirects[source] ?? policy.modelRedirects[canonicalModel(source)];
      rewritten = rewrite(event.command, parsed, target, rule.effort);
      if (!rewritten) return pass;
      action = 'rewrite';
      reason = 'model_redirected';
    }
  }
  const requestedModel = parsed.model?.text ?? (modelWord(event.model) ? event.model : null);
  const requestedId = parsed.agent + '/' + requestedModel;
  const requested = {
    agent: parsed.agent,
    model: requestedModel,
    id: Object.hasOwn(MODEL_POLICY, requestedId) ? requestedId : null,
    effort: parsed.effort?.text ?? (modelWord(event.effort) ? event.effort : null)
  };
  const rule = policy.modelRedirects?.[source] ?? policy.modelRedirects?.[canonicalModel(source)];
  const decision = {
    action, reason, host: 'local',
    selected: rewritten ? { ...target, effort: rewritten.effort ?? requested.effort }
      : action === 'pass' ? requested : target || null,
    source: known ? source : null,
    ...(repoLock ? { repoLock: repoLockSummary(repoLock, { blocked: action === 'deny' && reason === 'repo_lock_model_denied' }) } : {}),
    ...(action === 'rewrite' ? {
      downgradeReason: 'model_redirected',
      redirectFrom: source,
      redirectReason: rule?.reason ?? (paused(source, policy) ? 'the preferred model is paused' : null),
      redirectSourcePaused: paused(source, policy)
    } : {})
  };
  if (policy.hookMode !== 'enforce') return {
    action: 'pass', shadowDecision: decision,
    launchDecision: { action: 'pass', reason: 'shadow_mode', host: 'local', selected: requested }
  };
  if (rewritten) return { action, command: rewritten.command, decision };
  if (action === 'deny') {
    const denyMessage =
      repoLock && reason === 'repo_lock_model_denied'
        ? `Blocked by repo policy lock "${repoLock.id}"${repoLock.allowedModels?.length ? ` (allowed: ${repoLock.allowedModels.join(', ')})` : ''}`
        : reason;
    return { action, reason: denyMessage, decision };
  }
  return { action, decision };
}

export function handleLaunchHook({ event, snapshot, policy = {}, workspaceHost }, { record = true, stateDir } = {}) {
  const output = evaluateLaunchHook({ event, snapshot, policy, workspaceHost });
  const decision = output.shadowDecision ?? output.decision;
  if (!decision) return output;
  const row = {
    timestamp: new Date().toISOString(),
    mode: policy.hookMode ?? 'shadow',
    host: decision.host,
    action: decision.action,
    reason: decision.reason,
    model: decision.selected?.id ?? null,
    tier: null,
    jevLatencyMs: null,
    jevCostUsd: null
  };
  if (!record) return { ...output, row };

  const env = event.env;
  const workspaceId = firstText(event.workspaceId, workspaceHost?.id);
  const identity = {
    sessionId: normalizeSessionId(event.sessionId) ?? normalizeSessionId(env?.ORCA_AGENT_SESSION_ID),
    terminalHandle: firstText(event.terminalHandle, env?.ORCA_TERMINAL_HANDLE, event.terminalId),
    dispatchId: firstText(event.dispatchId, env?.ORCA_DISPATCH_ID),
    worktreePath: firstText(event.worktreePath, event.workspacePath, workspaceHost?.path),
    workspaceId,
    repoId: firstText(event.repoId, workspaceHost?.repoId, workspaceHost?.projectId, workspaceRepoId(workspaceId)),
    branch: firstText(event.branch, workspaceHost?.branch)
  };
  const decisionId = generateDecisionId();
  let launch = output.action === 'deny' || env?.ORCA_GOVERNOR_ACTIVE === '1' ? null : output.launchDecision ?? decision;
  if (launch?.redirectReason && (hasCredential(launch.redirectReason, process.env) ||
    (env && hasCredential(launch.redirectReason, env)))) {
    launch = { ...launch, redirectReason: null };
  }
  // Orca can act on the result immediately while the background worker records it.
  const recording = background('recordLaunchHook', {
    decision: {
      ...row,
      ...decision,
      decisionId,
      mode: 'hook',
      hookMode: row.mode,
      origin: 'hook',
      launchExecuted: false,
      redirectReason: null
    },
    launch,
    identity,
    worktree: event.workspaceKind === 'worktree',
    stateDir
  }).catch(() => ({ decisionWritten: false, bindingWritten: false }));
  return { ...output, row, recording };
}

export function recordHookProvenance({ decision, launch, identity, worktree, stateDir }) {
  let decisionWritten = false;
  let bindingWritten = false;
  try {
    appendTelemetry(runtimePaths({ stateDir }).logFile, {
      ...decision,
      ...identity,
      repoHash: handleHashes(identity.repoId)[0],
      agent: decision.selected?.agent ?? null,
      effort: decision.selected?.effort ?? null
    });
    decisionWritten = true;
  } catch {
    // A telemetry failure still allows the binding to be written.
  }
  if (launch) {
    try {
      ({ bindingWritten } = writeLaunchBinding({ ...launch, decisionId: decision.decisionId, origin: 'hook' }, {
        ...identity,
        isIsolatedWorktree: worktree && isLinkedWorktree(identity.worktreePath)
      }, { stateDir }));
    } catch {
      // The hook has already returned its policy result.
    }
  }
  return { decisionWritten, bindingWritten };
}
