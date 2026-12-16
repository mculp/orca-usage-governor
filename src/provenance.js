import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync,
  readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { FABLE } from './core/catalog.mjs';
import { hasCredential, redactSecrets } from './core/privacy.mjs';

const WORKTREE_MAX_AGE_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const harnessLabels = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', cursor: 'Cursor' };
const origins = {
  builder: 'Builder launch', qa: 'QA launch', automation: 'Scheduled job launch', worker: 'Worker launch',
  agent: 'Agent launch', manual: 'Manual launch', hook: 'Orca launch hook', retry: 'Worker retry',
  cli: 'Command-line launch', mcp: 'MCP launch', owner: 'Owner launch'
};
const fallbackLabels = {
  jev_disabled: 'TypeSafe Jev is disabled',
  jev_missing_api_key: 'TypeSafe Jev credentials are unavailable',
  jev_missing_summary: 'no summary was supplied to TypeSafe Jev',
  jev_bridge_unavailable: 'the TypeSafe Jev bridge was unavailable',
  jev_low_confidence: 'TypeSafe Jev confidence was below the policy threshold',
  jev_timeout: 'TypeSafe Jev timed out',
  model_paused: 'the preferred model is paused',
  model_concurrency_cap: 'the preferred model is at its concurrency limit',
  quota_fallback: 'the preferred model had insufficient quota',
  quota_downgrade: 'the preferred model had insufficient quota'
};

const label = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : null;
const time = (value) => typeof value === 'number' ? value : Date.parse(value);
const stamp = (now) => new Date(now).toISOString();
const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const hostRef = (host) => typeof host === 'string' && host
  ? host === 'local' ? host : 'remote-' + createHash('sha256').update(host).digest('hex')
  : null;
const words = (value) => String(value).replaceAll('_', ' ');
const modelLabel = (value) => value
  ?.replace(/^\w+\//, '')
  .replace(/^claude-(fable|opus|sonnet|haiku)-(\d+)-(\d+)$/, (_, name, major, minor) =>
    name[0].toUpperCase() + name.slice(1) + ' ' + major + '.' + minor)
  .replace(/^gpt-/, 'GPT-')
  .replace(/-(sol|luna|astra|terra)$/, (_, name) => ' ' + name[0].toUpperCase() + name.slice(1));

function selection(decision) {
  const modelId = text(decision.modelId ?? decision.selected?.id) ??
    (text(decision.model)?.includes('/') ? decision.model.trim() : null);
  const [agent, model] = modelId?.split('/', 2) ?? [];
  return {
    harness: text(decision.harness ?? decision.selected?.agent) ?? agent ?? null,
    model: text(decision.selected?.model) ?? model ?? text(decision.model),
    modelId,
    effort: decision.effort ?? decision.selected?.effort ?? null
  };
}

function modelDescription({ harness, model, effort }) {
  const picked = [label(harnessLabels, harness) ?? harness, modelLabel(model)].filter(Boolean).join(' / ');
  return picked && effort ? `${picked} (${effort})` : picked;
}

export const generateDecisionId = () => 'dec_' + randomUUID();

export function normalizeSessionId(raw) {
  return text(text(raw)?.replace(/^(?:(?:orca_session_id:|structured-agent-session-)\s*)+/, ''));
}

export function sanitizeOverrideReason(value, env = process.env) {
  const reason = text(value)?.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!reason) return null;
  if (hasCredential(value, env) || hasCredential(reason, env)) return '[redacted]';
  return redactSecrets(reason, '').slice(0, 200).trimEnd().replace(/[\uD800-\uDBFF]$/, '') || null;
}

export function sanitizeCallerActor(value, env = process.env) {
  const actor = text(value);
  return actor && actor.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(actor) &&
    !hasCredential(actor, env) && redactSecrets(actor, '') === actor ? actor : null;
}

export function formatDecisionReason(decision, hostLabels = {}) {
  const { harness, model, effort } = selection(decision);
  const host = text(decision.targetHost ?? decision.host ?? decision.placementHost);
  const destination = host && (label(hostLabels, host) ?? (host === 'local' ? 'the local host' : 'a paired host'));
  const origin = label(origins, decision.origin);
  const picked = [label(harnessLabels, harness) ?? harness, modelLabel(model)].filter(Boolean).join(' / ');
  const action = decision.finalAction ?? decision.action;
  const denied = ['deny', 'launch_rejected'].includes(action) || (decision.launchAllowed === false &&
    !['launch_unconfirmed', 'rewrite', 'pass'].includes(action));
  const code = decision.reasonCode ?? decision.reason;
  const outcome = denied && ((action === 'script' ? 'Governor recommended a script' : 'Governor did not approve a launch') +
    (code ? ' (' + (label(fallbackLabels, code) ?? words(code)) + ')' : ''));
  if (decision.overrideUsed === true) {
    const actor = sanitizeCallerActor(decision.callerActor);
    const reason = sanitizeOverrideReason(decision.overrideReason);
    const who = actor ? 'Override by ' + actor : 'Manual override';
    const chosen = modelDescription({ harness, model, effort });
    const requestedModel = modelDescription(selection(decision.overrideRequested
      ? { selected: decision.overrideRequested } : { modelId: decision.redirectFrom })) || chosen;
    const requested = requestedModel ? 'requested ' + requestedModel : 'model override requested';
    const why = reason ?? (actor ? 'no override reason recorded' : 'caller and override reason were not recorded');
    const summary = `${who} (governor did not choose): ${requested} — ${why}`;
    const redirect = chosen && requestedModel !== chosen ? 'Policy routed the request to ' + chosen : null;
    const placement = !denied && destination && `Placed on ${destination}`;
    const reasonText = [summary, redirect, placement, outcome, origin].filter(Boolean).map((sentence) =>
      /[.!?]$/.test(sentence) ? sentence : sentence + '.').join(' ');
    return {
      reasonText,
      reasonFactors: [`Requested by ${actor ?? 'an unrecorded caller'}`, `Override reason: ${reason ?? 'Not recorded'}`,
        redirect, placement, outcome, origin].filter(Boolean)
    };
  }
  const factors = [];
  const tier = text(decision.jevTier ?? decision.tier);
  const confidence = decision.jevConfidence;
  const percent = Number.isFinite(confidence) && confidence >= 0 && confidence <= 100
    ? Math.round(confidence <= 1 ? confidence * 100 : confidence) + '%' : null;
  if (decision.jevCalled && tier) {
    factors.push('TypeSafe Jev classified the task as ' + words(tier) + (percent ? ' (' + percent + ' confidence)' : ''));
  } else if (decision.tier) {
    factors.push('Governor policy classified the task as ' + words(decision.tier));
  }
  if (decision.downgradeReason === 'model_redirected' || decision.redirectFrom || decision.redirectReason) {
    let redirect = decision.redirectFrom ? 'Policy redirected ' + modelLabel(decision.redirectFrom) : 'Policy redirected the preferred model';
    if (model) redirect += ' to ' + modelLabel(model);
    if (decision.redirectReason) redirect += ' (' + decision.redirectReason + ')';
    factors.push(redirect);
  }
  const downgrade = decision.selectionFallbackReason ?? decision.downgradeReason;
  if (downgrade && downgrade !== 'model_redirected') {
    factors.push('Model selection changed because ' + (label(fallbackLabels, downgrade) ?? words(downgrade)));
  }
  if (decision.fallbackReason) {
    factors.push('Fallback policy applied because ' + (label(fallbackLabels, decision.fallbackReason) ?? words(decision.fallbackReason)));
  }
  if (destination) {
    factors.push((decision.autoOffloaded ? 'Automatically offloaded to ' : 'Placed on ') + destination);
  }
  if (origin) factors.push(origin);
  let summary = picked ? 'Selected ' + picked : 'Governor evaluated the launch';
  if (denied) {
    summary = outcome;
  } else if (action === 'pass') {
    summary = picked ? 'Kept ' + picked : 'Kept the requested launch settings';
  }
  return {
    reasonText: summary + (factors.length ? '. ' + factors.join('. ') : '') + '.',
    reasonFactors: factors
  };
}

export function provenancePaths({ stateDir, configDir, env = process.env } = {}) {
  const home = env.HOME || homedir();
  const state = resolve(stateDir ?? env.ORCA_GOVERNOR_STATE_DIR ?? resolve(home, '.cache/orca-governor'));
  return {
    meta: resolve(state, 'provenance-meta.json'),
    bindings: resolve(state, 'launch-bindings.jsonl'),
    decisions: resolve(state, 'decisions.jsonl'),
    commits: resolve(state, 'commit-provenance.jsonl'),
    hooks: resolve(configDir ?? resolve(home, '.config/orca-governor'), 'git-hooks')
  };
}

function appendPrivate(file, rows) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_CREAT |
    constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private provenance file');
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    appendFileSync(fd, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  } finally {
    closeSync(fd);
  }
}

export function pairedBindingCommand(binding) {
  // The paired runtime supplies the workspace cwd and its own state directory.
  // Keep raw paths and the caller's private host alias out of terminal arguments.
  const row = { ...binding, worktreePath: null, repoPath: null, host: null, targetHost: null };
  const payload = Buffer.from(JSON.stringify(row)).toString('base64');
  const script = [
    "const { appendFileSync, closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } = require('node:fs')",
    "const { dirname, resolve } = require('node:path')",
    "const { homedir } = require('node:os')",
    appendPrivate.toString(),
    `const row = JSON.parse(Buffer.from('${payload}', 'base64'))`,
    'row.worktreePath = process.cwd()',
    "const root = process.env.ORCA_GOVERNOR_STATE_DIR || resolve(homedir(), '.cache/orca-governor')",
    "appendPrivate(resolve(root, 'launch-bindings.jsonl'), [row])",
    "console.log('GOVERNOR_BINDING_WRITTEN')"
  ].join('\n');
  return "node -e '" + script.replaceAll("'", "'\\''") + "'";
}

function read(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) throw new Error('Expected a private provenance file');
    return readFileSync(fd, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function *rows(file) {
  for (const line of read(file).split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) yield row;
    } catch {
      // A partially written line carries no attribution.
    }
  }
}

function trackingStart(file) {
  const raw = read(file);
  return raw ? JSON.parse(raw).trackingStartedAt ?? null : null;
}

export function startProvenanceTracking(options = {}) {
  const { meta } = provenancePaths(options);
  const existing = trackingStart(meta);
  if (existing) return existing;
  const trackingStartedAt = stamp((options.now ?? Date.now)());
  mkdirSync(dirname(meta), { recursive: true, mode: 0o700 });
  const temp = meta + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify({ version: 1, trackingStartedAt }) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    // Publish a complete marker without replacing another process's first start.
    linkSync(temp, meta);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return trackingStart(meta);
  } finally {
    unlinkSync(temp);
  }
  return trackingStartedAt;
}

const decisionFields = [
  'decisionId', 'dispatchId', 'tier', 'origin', 'jevCalled', 'jevModel', 'jevTier', 'jevConfidence',
  'jevLatencyMs', 'jevCostUsd', 'overrideUsed', 'overrideRequested', 'callerActor', 'overrideReason',
  'downgradeReason', 'fallbackReason', 'redirectFrom',
  'redirectReason', 'autoOffloaded', 'reasonText', 'reasonFactors'
];
const bindingFields = [
  'host', 'targetHost', 'terminalHandle', 'worktreePath', 'workspaceId', 'repoId', 'repoPath', 'branch', 'startHeadSha'
];
const pick = (source, fields) => Object.fromEntries(fields.map((field) => [field, source[field] ?? null]));

export function recordLaunchBinding(binding, options = {}) {
  if (binding.overrideUsed === true) {
    binding = { ...binding, callerActor: sanitizeCallerActor(binding.callerActor, options.env),
      overrideReason: sanitizeOverrideReason(binding.overrideReason, options.env) };
  }
  const reason = formatDecisionReason(binding, options.hostLabels);
  const row = {
    ...pick(binding, [...decisionFields, ...bindingFields]),
    ...selection(binding),
    version: 1,
    bindingId: 'bind_' + randomUUID(),
    timestamp: binding.timestamp ?? stamp((options.now ?? Date.now)()),
    sessionId: normalizeSessionId(binding.sessionId),
    isIsolatedWorktree: binding.isIsolatedWorktree === true,
    reasonCode: binding.reasonCode ?? binding.reason ?? null,
    reasonText: binding.overrideUsed ? reason.reasonText : binding.reasonText ?? reason.reasonText,
    reasonFactors: binding.overrideUsed ? reason.reasonFactors : binding.reasonFactors ?? reason.reasonFactors
  };
  appendPrivate(provenancePaths(options).bindings, [row]);
  return row;
}

export function recordCommitProvenance({
  commitSha, projectId, worktreePath, branch, host, env = process.env, committedAt
}, options = {}) {
  if (!text(commitSha)) throw new Error('Expected a commit SHA');
  const paths = provenancePaths(options);
  const commitTime = time(committedAt ?? (options.now ?? Date.now)());
  const dispatchId = env.ORCA_DISPATCH_ID;
  const sessionId = normalizeSessionId(env.ORCA_AGENT_SESSION_ID);
  const terminalHandle = env.ORCA_TERMINAL_HANDLE;
  const matches = new Map();
  let isolatedTime = -Infinity;
  for (const binding of rows(paths.bindings)) {
    if (dispatchId && binding.dispatchId === dispatchId) matches.set('dispatch_id', binding);
    if (sessionId && normalizeSessionId(binding.sessionId) === sessionId) matches.set('session_id', binding);
    if (terminalHandle && binding.terminalHandle === terminalHandle) matches.set('terminal_handle', binding);
    if (worktreePath && binding.isIsolatedWorktree === true && binding.worktreePath === worktreePath) {
      const launched = time(binding.timestamp);
      if (launched >= isolatedTime && launched >= commitTime - WORKTREE_MAX_AGE_MS &&
        launched <= commitTime + CLOCK_SKEW_MS) {
        matches.set('isolated_worktree', binding);
        isolatedTime = launched;
      }
    }
  }
  const source = ['dispatch_id', 'session_id', 'terminal_handle', 'isolated_worktree'].find((key) => matches.has(key));
  const binding = matches.get(source);
  const agent = Boolean(env.ORCA_AGENT_SESSION_ID || terminalHandle);
  const row = {
    ...selection(binding ?? {}),
    ...pick(binding ?? {}, decisionFields),
    // A paired collector can have the commit before its launch binding arrives.
    // Preserve exact observed evidence in the private store without raw paths.
    ...(!binding && {
      observedDispatchId: dispatchId ?? null,
      observedSessionId: sessionId,
      observedWorktreePathHash: typeof worktreePath === 'string' && isAbsolute(worktreePath)
        ? createHash('sha256').update(worktreePath).digest('hex') : null
    }),
    version: 1,
    commitSha,
    projectId: projectId ?? null,
    branch: branch ?? null,
    host: hostRef(host),
    committedAt: stamp(commitTime),
    bindingId: binding?.bindingId ?? null,
    placementHost: binding ? hostRef(binding.targetHost ?? binding.host) : null,
    reasonCode: binding?.reasonCode ?? null,
    provenanceStatus: binding ? 'governed' : agent ? 'ungoverned_agent' : 'manual',
    matchSource: source ?? (agent ? 'env_agent_unmatched' : 'no_agent_env'),
    reasonText: binding?.reasonText ?? (agent
      ? 'Ungoverned agent launch — no governor decision recorded.'
      : 'Owner / manual commit — no governor decision.'),
    reasonFactors: binding?.reasonFactors ?? []
  };
  startProvenanceTracking(options);
  appendPrivate(paths.commits, [row]);
  return row;
}

export function loadProvenanceStore(options = {}) {
  const paths = provenancePaths(options);
  const commits = new Map();
  for (const row of rows(paths.commits)) {
    if (row.commitSha && (row.provenanceStatus === 'governed' ||
      commits.get(row.commitSha)?.provenanceStatus !== 'governed')) commits.set(row.commitSha, row);
  }
  return { trackingStartedAt: trackingStart(paths.meta), commits };
}

export function loadProvenanceLaunches(options = {}) {
  const paths = provenancePaths(options);
  return [
    ...Array.from(rows(paths.decisions), (row) => launchDecision(row)),
    ...Array.from(rows(paths.bindings), (row) => launchDecision(row, true))
  ].filter(Boolean);
}

// Bindings written after confirmed launches predate the telemetry launch flags.
function launchDecision(row, binding = false) {
  if (!row.dispatchId || (row.launchExecuted !== true && row.action !== 'launched' && !(binding && row.bindingId))) return null;
  const host = row.targetHost ?? row.host;
  const legacyFableRedirect = row.tier === 'fable_complex' && row.downgradeReason === 'model_redirected' && !row.overrideUsed;
  return {
    ...pick(row, decisionFields.filter((key) => key !== 'reasonText' && key !== 'reasonFactors')),
    ...selection(row),
    host: /^remote-[a-f0-9]{64}$/.test(host) ? host : hostRef(host),
    redirectFrom: row.redirectFrom ?? (legacyFableRedirect ? FABLE : null),
    redirectReason: row.redirectReason ?? (legacyFableRedirect && Array.isArray(row.reasonFactors) &&
      row.reasonFactors.some((factor) => typeof factor === 'string' && factor.startsWith('Policy redirected ') &&
        factor.endsWith('(the preferred model is paused)')) ? 'the preferred model is paused' : null),
    reasonCode: row.reasonCode ?? null,
    selectionFallbackReason: row.selectionFallbackReason ?? null,
    log: !binding
  };
}

export function dispatchParents(dispatch) {
  return [...new Set([dispatch?.followUpOf, dispatch?.retryOf].filter(Boolean))];
}

export function indexOrcaProvenance(sources, launchDecisions, now = Date.now(), projectShas = new Map()) {
  const sessionModels = new Map();
  const sessionDispatches = new Map();
  const dispatches = new Map();
  const dispatchActors = new Map();
  const worktrees = new Map();
  const reports = new Map();
  const decisions = new Map();
  for (const row of launchDecisions) {
    const list = decisions.get(row.dispatchId) ?? [];
    list.push(row);
    decisions.set(row.dispatchId, list);
  }
  for (const { summary, host } of sources) {
    for (const [sessionId, model] of Object.entries(summary?.sessionModels ?? {})) {
      const list = sessionModels.get(sessionId) ?? [];
      list.push(model);
      sessionModels.set(sessionId, list);
    }
    for (const [sessionId, list] of Object.entries(summary?.sessionDispatches ?? {})) {
      sessionDispatches.set(sessionId, [...(sessionDispatches.get(sessionId) ?? []), ...list]);
      for (const dispatch of list) addFact(dispatches, dispatch.dispatchId, dispatch);
    }
    for (const [dispatchId, dispatch] of Object.entries(summary?.dispatchWorktrees ?? {})) {
      const fact = { ...dispatch, dispatchId, host };
      addFact(dispatches, dispatchId, fact);
      // Sources are primary-first. Keep the first usable creator while retaining host-specific evidence.
      const actor = sanitizeCallerActor(dispatch.creatorActor);
      if (actor && !dispatchActors.has(dispatchId)) dispatchActors.set(dispatchId, actor);
      if (!decisions.get(dispatchId)?.some((row) => row.log)) continue;
      if (dispatch.isIsolatedWorktree && dispatch.worktreePathHash) addFact(worktrees, dispatch.worktreePathHash, fact);
      for (const sha of dispatch.reportedShas ?? []) addFact(reports, sha, fact);
    }
  }
  return { sessionModels, sessionDispatches, dispatches, dispatchActors, worktrees, reports, decisions, now, projectShas };
}

function addFact(index, key, value) {
  const list = index.get(key) ?? [];
  list.push(value);
  index.set(key, list);
}

function launchFor(decisions, id, logOnly = false) {
  const all = decisions.get(id) ?? [];
  const recorded = all.filter((row) => row.log);
  const candidates = logOnly || recorded.length ? recorded : all;
  const first = candidates[0];
  const identityFields = ['harness', 'model', 'modelId', 'effort', 'tier', 'downgradeReason', 'redirectFrom'];
  if (!first || candidates.some((row) => row.decisionId !== first.decisionId ||
    identityFields.some((field) => row[field] !== first[field]))) return null;
  const binding = first.log && first.decisionId && all.find((row) => !row.log && row.decisionId === first.decisionId &&
    identityFields.every((field) => first[field] == null || row[field] == null || row[field] === first[field]));
  return binding ? { ...binding, ...Object.fromEntries(Object.entries(first).filter(([, value]) => value != null)) } : first;
}

function uniqueMatch(matches) {
  return matches.size === 1 ? matches.values().next().value : null;
}

function sessionLaunch(sessionId, committed, facts) {
  const active = (facts.sessionDispatches.get(sessionId) ?? []).filter((dispatch) =>
    time(dispatch.createdAt) <= committed &&
    committed <= (dispatch.completedAt == null ? facts.now : time(dispatch.completedAt)));
  const matches = new Map();
  for (const dispatch of active) {
    const pending = [dispatch.dispatchId];
    const visited = new Set();
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      const choice = launchFor(facts.decisions, id);
      if (choice) {
        matches.set(id, choice);
      } else if (!facts.decisions.has(id)) {
        const parents = new Set((facts.dispatches.get(id) ?? []).flatMap(dispatchParents));
        pending.push(...parents);
      }
    }
  }
  return uniqueMatch(matches);
}

function historicalLaunch(commit, sha, committed, facts, verifiedConstituent) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) return null;
  const matches = new Map();
  for (let length = 7; length <= Math.min(40, sha.length); length++) {
    const prefix = sha.slice(0, length);
    for (const dispatch of facts.reports.get(prefix) ?? []) {
      if (prefix !== sha && (dispatch.resolvedPrefixes?.[prefix] !== sha ||
        facts.projectShas.get(commit.projectKey)?.some((candidate) => candidate !== sha && candidate.startsWith(prefix)))) continue;
      const { createdAt, completedAt, dispatchId, repoId } = dispatch;
      const keys = new Set(facts.dispatches.get(dispatchId).filter((fact) => !repoId || fact.repoId === repoId)
        .flatMap((fact) => fact.repoKeys ?? []));
      if (!(keys.size === 1 && keys.has(commit.projectKey)) && !(repoId && repoId === commit.repoId)) continue;
      const lower = time(createdAt) - 10 * 60_000;
      const upper = (completedAt == null ? facts.now : time(completedAt)) + 15 * 60_000;
      // A pruned constituent can still have an exact, repository-scoped worker report.
      const exactWithoutDate = verifiedConstituent && !Number.isFinite(committed) && prefix === sha;
      if (exactWithoutDate || (committed >= lower && committed <= upper)) {
        matches.set(dispatchId, launchFor(facts.decisions, dispatchId, true));
      }
    }
  }
  return uniqueMatch(matches);
}

function resolveOrcaDecision(commit, row, facts, sourceHost, verifiedConstituent) {
  const committed = time(row?.committedAt ?? commit.committedAt);
  if (!row) {
    const decision = historicalLaunch(commit, commit.sha ?? commit.commitSha, committed, facts, verifiedConstituent);
    return decision && { decision, matchSource: 'historical_worker_report' };
  }
  const dispatchDecision = verifiedConstituent && row.observedDispatchId && launchFor(facts.decisions, row.observedDispatchId);
  if (dispatchDecision) return { decision: dispatchDecision, matchSource: 'dispatch_id' };
  const sessionId = normalizeSessionId(row.observedSessionId);
  const sessionDecision = sessionId && sessionLaunch(sessionId, committed, facts);
  if (sessionDecision) return { decision: sessionDecision, matchSource: 'orca_session_dispatch' };
  const matches = new Map();
  for (const dispatch of facts.worktrees.get(row.observedWorktreePathHash) ?? []) {
    if ((!sourceHost || sourceHost === dispatch.host) && time(dispatch.createdAt) <= committed + CLOCK_SKEW_MS &&
        (!sessionId || !dispatch.sessionId || sessionId === dispatch.sessionId)) {
      matches.set(dispatch.dispatchId, launchFor(facts.decisions, dispatch.dispatchId, true));
    }
  }
  const decision = uniqueMatch(matches);
  return decision && { decision, matchSource: 'orca_worktree_dispatch' };
}

export function recordRewriteProvenance(pairs, _context = {}, options = {}) {
  const { commits } = loadProvenanceStore(options);
  const rewritten = [];
  for (const { oldSha, newSha } of pairs) {
    if (!oldSha || !newSha || oldSha === newSha) continue;
    const prior = commits.get(oldSha);
    if (!prior) continue;
    const row = { ...prior, commitSha: newSha, rewrittenFrom: oldSha, matchSource: 'rewrite_chain' };
    rewritten.push(row);
    commits.set(newSha, row);
  }
  if (rewritten.length) appendPrivate(provenancePaths(options).commits, rewritten);
  return rewritten;
}

function overrideAttribution(row, facts) {
  let callerActor = sanitizeCallerActor(row.callerActor);
  let overrideReason = sanitizeOverrideReason(row.overrideReason);
  let ids = [row.dispatchId ?? row.observedDispatchId].filter(Boolean);
  const visited = new Set();
  while (facts && ids.length && (!callerActor || !overrideReason)) {
    const launches = ids.flatMap((id) => {
      if (!visited.size && row.decisionId) {
        return (facts.decisions.get(id) ?? []).filter((launch) => launch.decisionId === row.decisionId);
      }
      return launchFor(facts.decisions, id) ?? [];
    });
    callerActor ??= uniqueMatch(new Set(launches.map((launch) => sanitizeCallerActor(launch.callerActor)).filter(Boolean))) ??
      uniqueMatch(new Set(ids.map((id) => facts.dispatchActors.get(id)).filter(Boolean)));
    overrideReason ??= uniqueMatch(new Set(launches.map((launch) => sanitizeOverrideReason(launch.overrideReason)).filter(Boolean)));
    for (const id of ids) visited.add(id);
    const parents = ids.flatMap((id) => (facts.dispatches.get(id) ?? []).flatMap(dispatchParents));
    ids = [...new Set(parents.filter((id) => !visited.has(id)))];
  }
  return { callerActor, overrideReason };
}

export function resolveCommitProvenance(commit, store, hostLabels = {}, { orcaFacts, sourceHost, bindingFallback, verifiedConstituent } = {}) {
  let row = store.commits.get(commit.sha ?? commit.commitSha);
  const labels = { ...hostLabels, ...Object.fromEntries(Object.entries(hostLabels).map(([id, name]) => [hostRef(id), name])) };
  if (row?.provenanceStatus !== 'governed' && orcaFacts) {
    const match = resolveOrcaDecision(commit, row, orcaFacts, sourceHost, verifiedConstituent);
    if (match) {
      row = { ...match.decision,
        placementHost: match.decision.host, provenanceStatus: 'governed', matchSource: match.matchSource };
    }
  }
  if (row && row.provenanceStatus !== 'governed' && bindingFallback) {
    const joined = bindingFallback(row);
    const sessionId = normalizeSessionId(row.observedSessionId);
    // The legacy session-only binding lookup has no activity window.
    if (joined.matchSource !== 'session_id' || !orcaFacts?.sessionDispatches.has(sessionId)) row = joined;
  }
  if (row?.provenanceStatus === 'ungoverned_agent' && orcaFacts) {
    const models = orcaFacts.sessionModels.get(normalizeSessionId(row.observedSessionId)) ?? [];
    const observed = models.filter((model) => model.harness || model.model || model.effort);
    const first = observed[0];
    if (first && observed.every((model) => ['harness', 'model', 'effort'].every((key) => model[key] === first[key]))) {
      const { harness, model, effort } = first;
      const name = label(harnessLabels, harness) ?? harness;
      row = { ...row, harness, model, effort, modelId: harness && model ? harness + '/' + model : null,
        reasonText: model ? 'Ungoverned agent launch — Orca ran ' + [name, model].filter(Boolean).join(' ') +
          (effort ? ' (' + effort + ')' : '') + ' directly without a governor decision.' :
          'Ungoverned agent launch — no governor decision recorded.' };
    }
  }
  const pairedHost = sourceHost && sourceHost !== 'local' ? sourceHost : null;
  let placement = row?.placementHost ?? row?.targetHost;
  const pairedLocalPlacement = pairedHost && row?.provenanceStatus === 'governed' && (placement ?? row.host) === 'local';
  if (pairedLocalPlacement) placement = pairedHost;
  if (pairedHost && row?.host === 'local') row = { ...row, host: pairedHost };
  if (row?.overrideUsed === true) {
    row = { ...row, ...overrideAttribution(row, orcaFacts) };
  }
  const chosen = selection(row ?? {});
  const before = !store.trackingStartedAt || time(commit.committedAt) < time(store.trackingStartedAt);
  const reason = row ? formatDecisionReason({ ...row, targetHost: placement }, labels) : {
    reasonText: before
      ? 'Not recorded — committed before provenance tracking started.'
      : 'Not recorded — no provenance record captured for this commit.',
    reasonFactors: []
  };
  const placementHost = /^remote-[a-f0-9]{64}$/.test(placement) ? placement : hostRef(placement);
  const hostLabel = placementHost && label(labels, placementHost);
  // Keep the recorded decision details while replacing collector-local placement wording.
  const withHostLabel = (value) => {
    if (!hostLabel || typeof value !== 'string') return value;
    const hosts = ['a paired host', 'the local host', ...(pairedLocalPlacement ? ['Local', labels.local] : [])];
    for (const host of new Set(hosts.filter(Boolean))) {
      for (const lead of ['Placed on ', 'Automatically offloaded to ']) {
        if (value === lead + host) return lead + hostLabel;
        value = value.replaceAll(lead + host + '.', () => lead + hostLabel + '.');
      }
    }
    return value;
  };
  return {
    ...pick(row ?? {}, decisionFields),
    ...chosen,
    status: row?.provenanceStatus ?? 'not_recorded',
    placementHost,
    matchSource: row?.matchSource ?? null,
    harnessLabel: label(harnessLabels, chosen.harness) ?? chosen.harness,
    reasonText: row?.overrideUsed || row?.reasonText == null ? reason.reasonText : withHostLabel(row.reasonText),
    reasonFactors: row?.overrideUsed || row?.reasonFactors == null ? reason.reasonFactors : row.reasonFactors.map(withHostLabel)
  };
}

const contributorIdentity = ['status', 'harness', 'model', 'effort', 'overrideUsed', 'callerActor', 'overrideReason', 'reasonText'];
const contributorFields = [...contributorIdentity, 'harnessLabel', 'modelId', 'decisionId', 'dispatchId',
  'autoOffloaded', 'placementHost', 'jevTier', 'jevConfidence'];
const contributorOrder = ['governed', 'ungoverned_agent', 'manual'];
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function rollupMergeProvenance(original, prNumber, constituentShas, resolve) {
  if (original.status !== 'not_recorded') return original;
  const groups = new Map();
  let attributedCount = 0;
  const shas = [...new Set(constituentShas)].sort();
  for (const sha of shas) {
    const provenance = resolve(sha);
    if (!contributorOrder.includes(provenance.status)) continue;
    attributedCount++;
    const key = JSON.stringify(contributorIdentity.map((field) => provenance[field] ?? null));
    if (!groups.has(key)) groups.set(key, { key, provenance, shas: [] });
    groups.get(key).shas.push(sha);
  }
  if (!attributedCount) return original;

  const ordered = [...groups.values()].sort((a, b) =>
    contributorOrder.indexOf(a.provenance.status) - contributorOrder.indexOf(b.provenance.status) ||
    b.shas.length - a.shas.length ||
    compareText(a.provenance.harnessLabel ?? '', b.provenance.harnessLabel ?? '') ||
    compareText(a.provenance.model ?? '', b.provenance.model ?? '') || compareText(a.key, b.key));
  const contributors = ordered.map(({ provenance, shas }) => ({ ...pick(provenance, contributorFields), commitCount: shas.length, shas }));
  const commitCount = shas.length;
  const unrecordedCount = commitCount - attributedCount;
  const countLabel = (count) => `${count} ${count === 1 ? 'commit' : 'commits'}`;
  const prefix = `${prNumber ? `Merged PR #${prNumber}` : 'Merge commit'} (${unrecordedCount
    ? `${attributedCount} of ${commitCount} commits recorded` : countLabel(commitCount)})`;
  const reason = contributors.length === 1 ? contributors[0].reasonText : contributors.map((c) => {
    const modelLabel = c.model ?? c.modelId ?? c.harnessLabel ?? (c.status === 'manual' ? 'Owner / Manual' : 'Ungoverned Agent');
    return `${modelLabel} (${countLabel(c.commitCount)}) — ${c.reasonText}`;
  }).join('; ');
  const models = new Set(contributors.filter((c) => c.model || c.modelId)
    .map((c) => JSON.stringify([c.harness, c.model ?? c.modelId, c.effort])));
  return {
    ...ordered[0].provenance,
    matchSource: prNumber ? 'pr_merge_rollup' : 'git_merge_rollup',
    mergedPr: { number: prNumber || null, kind: prNumber ? 'github_pr' : 'git_merge',
      commitCount, attributedCount, unrecordedCount, multiModel: models.size > 1 },
    contributors,
    reasonText: `${prefix}: ${reason}`
  };
}
