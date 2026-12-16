import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync,
  readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

const WORKTREE_MAX_AGE_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const harnessLabels = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', cursor: 'Cursor' };
const origins = {
  builder: 'Builder launch', qa: 'QA launch', automation: 'Scheduled job launch', worker: 'Worker launch',
  agent: 'Agent launch', manual: 'Manual launch', hook: 'Orca launch hook', retry: 'Worker retry',
  cli: 'Command-line launch', mcp: 'MCP launch'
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

export const generateDecisionId = () => 'dec_' + randomUUID();

export function normalizeSessionId(raw) {
  return text(text(raw)?.replace(/^(?:(?:orca_session_id:|structured-agent-session-)\s*)+/, ''));
}

export function formatDecisionReason(decision, hostLabels = {}) {
  const { harness, model } = selection(decision);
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
  if (decision.overrideUsed) factors.push('The caller explicitly requested a model override');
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
  const host = text(decision.targetHost ?? decision.host);
  if (host) {
    const destination = label(hostLabels, host) ?? (host === 'local' ? 'the local host' : 'a paired host');
    factors.push((decision.autoOffloaded ? 'Automatically offloaded to ' : 'Placed on ') + destination);
  }
  const origin = label(origins, decision.origin);
  if (origin) factors.push(origin);
  const action = decision.finalAction ?? decision.action;
  const picked = [label(harnessLabels, harness) ?? harness, modelLabel(model)].filter(Boolean).join(' / ');
  let summary = picked ? 'Selected ' + picked : 'Governor evaluated the launch';
  if (['deny', 'launch_rejected'].includes(action) || (decision.launchAllowed === false &&
    !['launch_unconfirmed', 'rewrite', 'pass'].includes(action))) {
    summary = 'Governor ' + (action === 'script' ? 'recommended a script' : 'did not approve a launch');
    const code = decision.reasonCode ?? decision.reason;
    if (code) summary += ' (' + (label(fallbackLabels, code) ?? words(code)) + ')';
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
  'jevLatencyMs', 'jevCostUsd', 'overrideUsed', 'downgradeReason', 'fallbackReason', 'redirectFrom',
  'redirectReason', 'autoOffloaded', 'reasonText', 'reasonFactors'
];
const bindingFields = [
  'host', 'targetHost', 'terminalHandle', 'worktreePath', 'repoId', 'repoPath', 'branch', 'startHeadSha'
];
const pick = (source, fields) => Object.fromEntries(fields.map((field) => [field, source[field] ?? null]));

export function recordLaunchBinding(binding, options = {}) {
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
    reasonText: binding.reasonText ?? reason.reasonText,
    reasonFactors: binding.reasonFactors ?? reason.reasonFactors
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
    if (row.commitSha) commits.set(row.commitSha, row);
  }
  return { trackingStartedAt: trackingStart(paths.meta), commits };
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

export function resolveCommitProvenance(commit, store, hostLabels = {}) {
  const row = store.commits.get(commit.sha ?? commit.commitSha);
  const chosen = selection(row ?? {});
  const before = !store.trackingStartedAt || time(commit.committedAt) < time(store.trackingStartedAt);
  const reason = row ? formatDecisionReason(row, hostLabels) : {
    reasonText: before
      ? 'Not recorded — committed before provenance tracking started.'
      : 'Not recorded — no provenance record captured for this commit.',
    reasonFactors: []
  };
  const hostLabel = row?.placementHost && (label(hostLabels, row.placementHost) ??
    Object.entries(hostLabels).find(([host]) => hostRef(host) === row.placementHost)?.[1]);
  const withHostLabel = (value) => hostLabel && typeof value === 'string'
    ? value.replace(/(Placed on |Automatically offloaded to )(a paired host|the local host)/g, (_, lead) => lead + hostLabel)
    : value;
  return {
    ...pick(row ?? {}, decisionFields),
    ...chosen,
    status: row?.provenanceStatus ?? 'not_recorded',
    matchSource: row?.matchSource ?? null,
    harnessLabel: label(harnessLabels, chosen.harness) ?? chosen.harness,
    reasonText: withHostLabel(row?.reasonText ?? reason.reasonText),
    reasonFactors: (row?.reasonFactors ?? reason.reasonFactors).map(withHostLabel)
  };
}
