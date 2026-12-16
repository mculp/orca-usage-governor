import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import {
  handleHashes,
  hostRef,
  localCredentials,
  redactSecrets,
  runOrca,
  runtimePaths,
  withStateLock,
  withoutCredentials
} from './governor.mjs';
import { readConfig } from './config.mjs';

export const UNAVOIDABLE_BYPASSES = [
  'Direct agent, chat, terminal and automation launches',
  'Launches on other hosts',
  'In-harness agent and workflow tools'
];

const jobsById = (config) => new Map(Object.entries(config.automations ?? {}).map(([job, spec]) => [spec.id, job]));
const METHODOLOGY = {
  quotaDeltasExcluded: true,
  failedHistoricalJobsExcludedFromPaidSpend: true,
  canariesSegregatedFromProduction: true
};
const MODELED_NOTE =
  'List-price estimates are modeled proxies for subscription usage. Actual savings depend on billing.';
const TOKEN_FIELDS = ['input', 'cached', 'cacheWrite', 'output', 'reasoning', 'total'];
const PRICE_FIELDS = ['input', 'cached', 'cacheWrite', 'output'];
const SUCCESS = new Set(['completed', 'succeeded', 'success']);
const FAILURE = new Set([
  'failed',
  'circuit_broken',
  'failure',
  'stopped',
  'abandoned',
  'cancelled',
  'interruption',
  'cancellation'
]);
const OPEN = new Set([
  'pending',
  'starting',
  'dispatched',
  'ready',
  'running',
  'start_unknown',
  'stopping',
  'stop_unknown'
]);
const SAFE_ID = /^(?:(?:ctx|dispatch|dsp|task)[_-][a-z\d_-]{1,80}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
const NATIVE_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const SHA256 = /^[a-f\d]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;
const LATE_TOKEN_MS = 15_000;

const numeric = (value) => Number.isFinite(value) && value >= 0;
const tokenCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const safeId = (value) => (typeof value === 'string' && SAFE_ID.test(value) ? value : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const unique = (values) => [...new Set(values.filter(Boolean))];
const sessionId = (value) =>
  typeof value === 'string' ? value.replace(/^(?:orca_session_id:|structured-agent-session-)/, '') : null;
const json = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

function time(value) {
  if (typeof value === 'number') return Number.isFinite(new Date(value).getTime()) ? value : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  // SQLite stores UTC timestamps without an offset. Date.parse otherwise uses the host's timezone.
  const utc = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  return Date.parse(utc);
}

function safeLabel(value, credentials) {
  if (
    typeof value !== 'string' ||
    !/^[a-z\d][a-z\d._:/-]{0,95}$/i.test(value) ||
    credentials.some((credential) => value.includes(credential))
  )
    return null;
  return redactSecrets(value) === value ? value : null;
}

function timestampField(...values) {
  return values.map(time).find(Number.isFinite) ?? NaN;
}

function summarize(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { median: null, mean: null };
  const mid = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    mean: sum(sorted) / sorted.length
  };
}

function groups(rows, dimensions) {
  const buckets = new Map();
  for (const row of rows) {
    const key = JSON.stringify(dimensions.map((dimension) => row[dimension]));
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  return [...buckets]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, rows]) => [
      Object.fromEntries(JSON.parse(key).map((value, index) => [dimensions[index], value])),
      rows
    ]);
}

function sqlRead(file, statement, exec = execFileSync) {
  const output = exec('sqlite3', ['-readonly', '-json', file, statement], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    maxBuffer: 32 * 1024 * 1024
  });
  return output.trim() ? JSON.parse(output) : [];
}

const sqlStrings = (values) => values.map((value) => "'" + value.replaceAll("'", "''") + "'").join(',');

export function readDispatches(file, query = sqlRead) {
  const hasRemote =
    query(file, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_dispatches'").length > 0;
  const remote = hasRemote
    ? 'remote_dispatches'
    : `(SELECT NULL AS dispatch_id, NULL AS task_id, NULL AS environment_id,
    NULL AS agent, NULL AS status, NULL AS worker_state, NULL AS worktree_id, NULL AS created_at, NULL AS updated_at WHERE 0)`;
  return query(
    file,
    `
    WITH remote AS (SELECT dispatch_id, task_id, environment_id, agent, status, worker_state, worktree_id, created_at, updated_at FROM ${remote}),
    ids AS (
      SELECT dispatch_id FROM worker_dispatches UNION SELECT id FROM dispatch_contexts UNION SELECT dispatch_id FROM remote
    ),
    source AS (
      SELECT ids.dispatch_id AS dispatchId, COALESCE(d.task_id, r.task_id) AS taskId, d.retry_of_dispatch_id AS retryOfDispatchId,
        COALESCE(NULLIF(w.worktree_id, ''), NULLIF(r.worktree_id, ''), json_extract(w.start_options, '$.resolvedWorktreeId')) AS worktreeId,
        json_extract(w.start_options, '$.repo') AS repo,
        json_extract(w.start_options, '$.name') AS requestedName,
        COALESCE(r.status, d.status) AS status, COALESCE(r.worker_state, w.state) AS state,
        d.failure_count AS failureCount,
        r.environment_id AS environmentId,
        CASE WHEN json_valid(d.host_scope) THEN COALESCE(json_extract(d.host_scope, '$.hostId'), json_extract(d.host_scope, '$.environmentId'))
          ELSE d.host_scope END AS hostScope,
        COALESCE(json_extract(w.start_options, '$.on'), json_extract(w.start_options, '$.host')) AS optionHost,
        COALESCE(json_extract(w.start_options, '$.launch.effective.agent'), json_extract(w.start_options, '$.agent'), r.agent) AS provider,
        COALESCE(json_extract(w.start_options, '$.launch.effective.model'), json_extract(w.start_options, '$.launch.requested.model'),
          json_extract(w.start_options, '$.model')) AS model,
        COALESCE(json_extract(w.start_options, '$.launch.effective.effort'), json_extract(w.start_options, '$.launch.requested.effort'),
          json_extract(w.start_options, '$.effort')) AS effort,
        d.assignee_orca_session_id AS assigneeOrcaSessionId,
        (SELECT json_group_array(json_extract(value, '$.sessionId')) FROM json_each(w.effects)
          WHERE json_type(value, '$.sessionId') = 'text') AS effectsSessionIds,
        d.dispatched_at AS dispatchedAt,
        COALESCE(w.created_at, r.created_at, d.created_at) AS createdAt,
        COALESCE(w.updated_at, r.updated_at, d.completed_at) AS updatedAt,
        COALESCE(d.completed_at, CASE WHEN r.status = 'completed' THEN COALESCE(t.completed_at, r.updated_at)
          WHEN r.status = 'failed' THEN r.updated_at WHEN w.state = 'succeeded' THEN COALESCE(t.completed_at, w.updated_at)
          WHEN w.state IN ('failed', 'stopped', 'abandoned') THEN w.updated_at END) AS completedAt,
        t.task_title AS taskTitle, t.display_name AS displayName
      FROM ids
      LEFT JOIN worker_dispatches w ON w.dispatch_id = ids.dispatch_id
      LEFT JOIN dispatch_contexts d ON d.id = ids.dispatch_id
      LEFT JOIN remote r ON r.dispatch_id = ids.dispatch_id
      LEFT JOIN tasks t ON t.id = COALESCE(d.task_id, r.task_id)
    )
    SELECT * FROM source ORDER BY dispatchId
  `
  );
}

function readSessions(file, ids, hashes, query) {
  if (hashes.size) {
    for (const { sessionId: id } of query(file, 'SELECT session_id AS sessionId FROM agent_session_records')) {
      if (handleHashes(id).some((hash) => hashes.has(hash))) ids.add(id);
    }
  }
  if (!ids.size) return [];
  return query(
    file,
    `
    SELECT session_id AS sessionId, adopted_native_id AS nativeId,
      json_extract(record_json, '$.provider') AS provider, json_extract(record_json, '$.options.model') AS model,
      json_extract(record_json, '$.options.effort') AS effort,
      json_extract(record_json, '$.lastTurn.state') AS turnState, json_extract(record_json, '$.lastTurn.outcome') AS turnOutcome,
      json_extract(record_json, '$.lastTurn.at') AS turnAt
    FROM agent_session_records WHERE session_id IN (${sqlStrings([...ids])}) AND json_valid(record_json)
  `
  );
}

function automationHistory(dependencies) {
  const env = withoutCredentials(dependencies.env ?? process.env);
  const rows = [];
  for (const id of jobsById(dependencies.config).keys()) {
    const cursors = new Set();
    let cursor;
    do {
      const args = ['automations', 'runs', '--environment', 'local', '--id', id, '--json'];
      if (cursor !== undefined) args.push('--cursor', String(cursor));
      const reply = JSON.parse(runOrca(args, { ...dependencies, env }));
      if (reply.ok !== true || !Array.isArray(reply.result?.runs)) throw new Error('Automation history unavailable');
      rows.push(...reply.result.runs);
      cursor = reply.result.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (!/^\d+$/.test(String(cursor)) || cursors.has(String(cursor)))
          throw new Error('Invalid automation history cursor');
        cursors.add(String(cursor));
      }
    } while (cursor !== undefined);
  }
  return rows;
}

async function* fileLines(file) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    yield* lines;
  } finally {
    lines.close();
    input.destroy();
  }
}

async function readTelemetry(file) {
  const rows = [];
  let skipped = 0;
  for await (const line of fileLines(file)) {
    if (!line.trim()) continue;
    const row = json(line);
    if (row && Number.isFinite(time(row.timestamp))) rows.push(row);
    else skipped++;
  }
  return { rows, skipped };
}

function tokenVector(values) {
  return Object.fromEntries(TOKEN_FIELDS.map((key) => [key, tokenCount(values[key])]));
}

function sumTokens(vectors) {
  return Object.fromEntries(
    TOKEN_FIELDS.map((key) => [
      key,
      vectors.length && vectors.every((v) => v[key] !== null) ? sum(vectors.map((v) => v[key])) : null
    ])
  );
}

function readClaudeUsage(row) {
  const usage = row?.message?.usage;
  const model = row?.message?.model;
  if (!usage || row.type !== 'assistant' || model === '<synthetic>') return null;
  const tokens = tokenVector({
    input: usage.input_tokens,
    cached: usage.cache_read_input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    output: usage.output_tokens,
    reasoning: usage.output_tokens_details?.reasoning_tokens
  });
  if (tokens.input === null || tokens.output === null) return null;
  return {
    at: time(row.timestamp),
    tokens,
    model,
    effort: row.perTurnEffort ?? row.effort,
    messageId: row.message.id,
    requestId: row.requestId ?? row.request_id
  };
}

async function readTokenEvents(lines, provider) {
  const events = [];
  let model, effort;
  for await (const line of lines) {
    if (provider === 'claude') {
      if (!line.includes('"usage"')) continue;
      const event = readClaudeUsage(json(line));
      if (event) events.push(event);
      continue;
    }
    if (!line.includes('"token_count"') && !line.includes('"turn_context"')) continue;
    const row = json(line);
    const payload = row?.payload;
    if (row?.type === 'turn_context') {
      model = payload?.model;
      effort = payload?.effort ?? payload?.reasoning_effort;
    }
    if (row?.type !== 'event_msg' || payload?.type !== 'token_count' || !payload.info?.total_token_usage) continue;
    const usage = payload.info.total_token_usage;
    const tokens = tokenVector({
      input: usage.input_tokens,
      cached: usage.cached_input_tokens,
      cacheWrite: usage.cache_write_input_tokens,
      output: usage.output_tokens,
      reasoning: usage.reasoning_output_tokens,
      total: usage.total_tokens
    });
    if (tokens.input !== null && tokens.output !== null && tokens.total !== null)
      events.push({ at: time(row.timestamp), tokens, model, effort });
  }
  return events;
}

function measureClaude(events) {
  const aliases = new Map();
  const turns = new Set();
  for (const event of events) {
    const keys = [
      event.messageId && `message:${event.messageId}`,
      event.requestId && `request:${event.requestId}`
    ].filter(Boolean);
    const matches = unique(keys.map((key) => aliases.get(key)));
    const [turn = { tokens: {}, keys: new Set() }, ...merged] = matches;
    for (const entry of [event, ...merged]) {
      for (const field of TOKEN_FIELDS) {
        if (entry.tokens[field] !== null) turn.tokens[field] = Math.max(turn.tokens[field] ?? 0, entry.tokens[field]);
      }
      if (entry.keys) {
        turns.delete(entry);
        for (const key of entry.keys) turn.keys.add(key);
      }
    }
    for (const key of keys) turn.keys.add(key);
    for (const key of turn.keys) aliases.set(key, turn);
    turns.add(turn);
  }
  if (!turns.size) return null;
  const tokens = sumTokens([...turns].map(({ tokens }) => tokenVector(tokens)));
  tokens.total = sum([tokens.input, tokens.cached, tokens.cacheWrite, tokens.output]);
  return { tokens, turnCount: turns.size };
}

function measuredUsage(events, provider, since = -Infinity, until = Infinity) {
  const inWindow = events.filter(
    ({ at }) =>
      (Number.isFinite(at) && at >= since && at <= until) ||
      (!Number.isFinite(at) && since === -Infinity && until === Infinity)
  );
  const last = inWindow.at(-1);
  if (!last) return null;
  let measurement;
  if (provider === 'claude') {
    measurement = measureClaude(inWindow);
  } else {
    const previous = events.filter(({ at }) => at < since).at(-1);
    const tokens = last.tokens;
    const adjusted = previous
      ? tokenVector(
          Object.fromEntries(
            TOKEN_FIELDS.map((key) => [
              key,
              tokens[key] === null || previous.tokens[key] === null ? null : tokens[key] - previous.tokens[key]
            ])
          )
        )
      : tokens;
    if (adjusted.total === null || adjusted.input === null || adjusted.output === null) return null;
    measurement = { tokens: adjusted };
  }
  return { ...measurement, model: last.model, effort: last.effort, models: unique(inWindow.map(({ model }) => model)) };
}

export async function parseClaudeUsage(lines) {
  return measuredUsage(await readTokenEvents(lines, 'claude'), 'claude');
}

export async function parseCodexUsage(lines) {
  return measuredUsage(await readTokenEvents(lines, 'codex'), 'codex');
}

function claudeRollouts(root, nativeIds) {
  const files = new Map();
  for (const directory of readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, directory.name);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const id = basename(entry.name, '.jsonl');
      if (!entry.isFile() || entry.name !== `${id}.jsonl` || !nativeIds.has(id)) continue;
      if (!files.has(id)) files.set(id, []);
      files.get(id).push(join(path, entry.name));
    }
  }
  return files;
}

function isDryRun(row) {
  return row.mode === 'dry-run' || row.mode === 'manual-dry-run';
}

function confirmed(row) {
  return !isDryRun(row) && row.launchExecuted === true && row.finalAction === 'launched';
}

function recordState(value) {
  return SUCCESS.has(value) || FAILURE.has(value) || OPEN.has(value) ? value : null;
}

function statusOf(row) {
  if (SUCCESS.has(row.status) || SUCCESS.has(row.state)) return 'completed';
  if (FAILURE.has(row.status) || FAILURE.has(row.state)) return 'failed';
  return 'open';
}

function dispatchSessions(row) {
  const effects = Array.isArray(row.effectsSessionIds)
    ? row.effectsSessionIds
    : (json(row.effectsSessionIds) ?? row.effects?.map(({ sessionId }) => sessionId) ?? []);
  return unique([row.assigneeOrcaSessionId, ...effects].map(sessionId)).filter((id) => NATIVE_ID.test(id));
}

function hostFor(row, worktreeId, config, credentials) {
  const repo = worktreeId.split('::')[0] || row.repo?.replace(/^id:/, '');
  for (const [name, spec] of Object.entries(config.hosts ?? {})) {
    const ids = [...Object.values(spec.repos ?? {}), ...(spec.retiredRepoIds ?? [])];
    if (repo && ids.some((id) => id.replace(/^id:/, '') === repo)) return name;
  }
  const remote = [row.host, row.optionHost, row.environmentId, row.hostScope].find(
    (hint) => typeof hint === 'string' && hint && hint !== 'local'
  );
  return remote ? (safeLabel(remote, credentials) ?? 'unknown-remote') : 'local';
}

// Keep retries with missing worktree information in their original cohort.
// Resolve filters before opening provider logs or computing the cutover.
function filterHistory(dispatches, decisions, config, repo, host, credentials) {
  if (!repo && !host) return { dispatches, decisions };
  const selector = repo?.replace(/^id:/, '');
  const repos = new Set([selector]);
  for (const spec of Object.values(config.hosts ?? {})) {
    const target = spec.repos?.[selector] ?? spec.repos?.['id:' + selector];
    if (target) repos.add(target.replace(/^id:/, ''));
  }
  const hashes = new Set([...repos].filter(Boolean).flatMap(handleHashes));
  const launches = new Map(decisions.filter(confirmed).map((row) => [row.dispatchId, row]));
  const matches = new Set();
  const related = new Set();
  for (const row of dispatches) {
    const decision = launches.get(row.dispatchId);
    const tree = row.worktreeId ?? '';
    const id = tree.split('::')[0] || row.repo?.replace(/^id:/, '');
    if (host && host !== (decision?.host ?? hostFor(row, tree, config, credentials))) continue;
    if (repo && !repos.has(id) && !hashes.has(decision?.repoHash)) continue;
    matches.add(row.dispatchId);
    if (row.taskId) related.add(row.taskId);
  }
  const selected = dispatches.filter(
    (row) => matches.has(row.dispatchId) || (!host && !row.worktreeId && !row.repo && related.has(row.taskId))
  );
  const ids = new Set(selected.map((row) => row.dispatchId));
  return {
    dispatches: selected,
    decisions: decisions.filter(
      (row) => ids.has(row.dispatchId) || ((!host || host === row.host) && (!repo || hashes.has(row.repoHash)))
    )
  };
}

export function classifyTask({ worktree = '', title = '', displayName = '', tier, job, model = '' }) {
  const name = [worktree, title, displayName].join(' ').toLowerCase();
  if (/(?:^|[^\w])(?:gov[- ]canar(?:y|ies)|canar(?:y|ies)|recursion[- ](?:check|test))(?:$|[^\w])/.test(name))
    return 'canary';
  if (job || /(?:^|\s)(?:auto|manual)-[a-z\d_-]+-\d{8}/.test(name)) return 'automation';
  if (
    tier === 'fable_complex' ||
    /fable/i.test(model) ||
    /(?:\bfable\b|\b3d[ -](?:art|models?|sculpt|assets?)|\bshaders?\b|\bsculpt(?:ing|ure)?\b|\blook[ -]dev)/.test(name)
  )
    return 'complex_3d';
  if (/(?:\bqa\b|\bplay[ -]?test\b|\bquality assurance\b)/.test(name)) return 'qa';
  if (tier === 'neon_coord' || /(?:\bcross[ -]lane\b|\bcoordinat(?:e|ion|or)\b|\borchestrat(?:e|ion|or)\b)/.test(name))
    return 'coord';
  return 'routine';
}

function prepareAttempts(dispatches, decisions, sessions, credentials, config) {
  const byDispatch = new Map();
  const bySessionHash = new Map();
  const bySession = new Map(sessions.map((row) => [sessionId(row.sessionId), row]));
  for (const row of decisions.filter(confirmed).sort((a, b) => time(a.timestamp) - time(b.timestamp))) {
    if (safeId(row.dispatchId)) byDispatch.set(row.dispatchId, row);
    if (SHA256.test(row.sessionHash)) bySessionHash.set(row.sessionHash, row);
  }
  const linkedDecisions = new Set();
  const attempts = dispatches.flatMap((row) => {
    const id = safeId(row.dispatchId);
    const start = timestampField(row.dispatchedAt, row.createdAt);
    if (!id || !Number.isFinite(start)) return [];
    const worktreeId = typeof row.worktreeId === 'string' ? row.worktreeId : '';
    const worktree = basename(worktreeId.split('::').at(-1)) || row.requestedName;
    const sessionIds = dispatchSessions(row);
    const session = sessionIds.map((id) => bySession.get(id)).find(Boolean);
    const chatDecision = sessionIds
      .flatMap(handleHashes)
      .map((hash) => bySessionHash.get(hash))
      .find(
        (decision) =>
          decision &&
          (!decision.worktreeName || decision.worktreeName === worktree) &&
          Math.abs(start - time(decision.timestamp)) <= 120_000
      );
    const decision = byDispatch.get(id) ?? chatDecision;
    if (decision) linkedDecisions.add(decision);
    const status = statusOf(row);
    const end = status === 'open' ? NaN : timestampField(row.completedAt, row.updatedAt);
    const [agent, selectedModel] = (row.provider ?? row.agent ?? '').split('/');
    const provider = safeLabel(decision?.selected?.agent ?? (agent || session?.provider), credentials) ?? 'unknown';
    const model =
      safeLabel(decision?.selected?.model ?? row.model ?? selectedModel ?? session?.model, credentials) ?? 'unknown';
    const taskClass = classifyTask({
      worktree,
      title: row.taskTitle,
      displayName: row.displayName,
      tier: decision?.tier,
      job: decision?.job,
      model
    });
    return [
      {
        id,
        dispatchId: id,
        taskId: safeId(row.taskId),
        retryOfDispatchId: safeId(row.retryOfDispatchId),
        worktree: safeLabel(worktree, credentials),
        sessionIds,
        provider,
        model,
        taskClass,
        effort: safeLabel(decision?.selected?.effort ?? row.effort ?? session?.effort, credentials),
        source: 'orchestration',
        host: safeLabel(decision?.host, credentials) ?? hostFor(row, worktreeId, config, credentials),
        decision,
        status,
        start,
        end,
        createdAt: iso(time(row.createdAt)),
        updatedAt: iso(time(row.updatedAt)),
        failureCount: tokenCount(row.failureCount),
        reservedState: recordState(row.state),
        recordedStatus: recordState(row.status)
      }
    ];
  });
  const sessionsByHash = new Map(
    sessions.flatMap((session) => handleHashes(sessionId(session.sessionId)).map((hash) => [hash, session]))
  );
  const knownLaunches = new Set();
  for (const row of decisions.filter(confirmed)) {
    if (linkedDecisions.has(row) || row.dispatchId || !SHA256.test(row.sessionHash)) continue;
    const start = time(row.timestamp);
    if (!Number.isFinite(start)) continue;
    const sessionHash = SHA256.test(row.sessionHash) ? row.sessionHash : null;
    const id = sessionHash ?? `${row.job}:${iso(start)}`;
    if (knownLaunches.has(id)) continue;
    knownLaunches.add(id);
    const session = sessionsByHash.get(sessionHash);
    const turnAt = time(session?.turnAt);
    const status =
      session?.turnState === 'settled' && turnAt >= start ? statusOf({ status: session.turnOutcome }) : 'open';
    attempts.push({
      id,
      dispatchId: null,
      taskId: null,
      retryOfDispatchId: null,
      sessionIds: session ? [sessionId(session.sessionId)] : [],
      host: safeLabel(row.host, credentials) ?? 'local',
      source: row.job ? 'automation_chat' : 'agent_chat',
      start,
      end: status === 'open' ? NaN : turnAt,
      createdAt: iso(start),
      updatedAt: iso(turnAt),
      taskClass: classifyTask({ tier: row.tier, job: row.job, model: row.selected?.model }),
      decision: row,
      status,
      worktree: safeLabel(row.worktreeName, credentials),
      provider: safeLabel(row.selected?.agent ?? session?.provider, credentials) ?? 'unknown',
      model: safeLabel(row.selected?.model ?? session?.model, credentials) ?? 'unknown',
      effort: safeLabel(row.selected?.effort ?? session?.effort, credentials),
      failureCount: null,
      reservedState: null,
      recordedStatus: recordState(session?.turnOutcome)
    });
  }
  return attempts.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : Number(a.id !== b.id)));
}

function sessionTargets(attempts, sessions) {
  const byId = new Map(sessions.map((row) => [sessionId(row.sessionId), row]));
  const targets = new Map();
  for (const attempt of attempts) {
    const links = new Map();
    for (const id of attempt.sessionIds) {
      const session = byId.get(id);
      if (!NATIVE_ID.test(session?.nativeId) || !['claude', 'codex'].includes(session.provider)) continue;
      links.set(`${session.provider}:${session.nativeId}`, session);
    }
    for (const [key, session] of links) {
      if (!targets.has(key)) targets.set(key, { session, attempts: [] });
      targets.get(key).attempts.push(attempt);
    }
  }
  return targets;
}

async function collectUsage(attempts, sessions, paths, query, until) {
  const targets = sessionTargets(attempts, sessions);
  const usageByDispatch = new Map();
  const sourcesRead = [];
  const gaps = [];
  const incomplete = new Set();
  const batch = (provider) => [...targets.values()].filter(({ session }) => session.provider === provider);
  const load = async (provider, targetsForProvider, filesFor) => {
    let read = 0;
    let missing = 0;
    for (const { session, attempts } of targetsForProvider) {
      const events = [];
      const files = filesFor(session.nativeId).filter(Boolean);
      let complete = Boolean(files.length);
      for (const file of files) {
        try {
          for (const event of await readTokenEvents(fileLines(file), provider)) events.push(event);
          read++;
        } catch {
          complete = false;
        }
      }
      if (!complete) {
        missing++;
        for (const attempt of attempts) incomplete.add(attempt.id);
        continue;
      }
      for (const [index, attempt] of attempts.entries()) {
        const nextStart = attempts[index + 1]?.start ?? Infinity;
        const end = Math.min(until, attempt.end + LATE_TOKEN_MS, nextStart - 1);
        if (
          !Number.isFinite(end) ||
          end < attempt.start ||
          attempts[index - 1]?.start === attempt.start ||
          nextStart === attempt.start
        ) {
          if (Number.isFinite(attempt.end)) incomplete.add(attempt.id);
          continue;
        }
        const measured = measuredUsage(events, provider, attempt.start, end);
        if (!measured) {
          incomplete.add(attempt.id);
          continue;
        }
        if (!usageByDispatch.has(attempt.id)) usageByDispatch.set(attempt.id, []);
        usageByDispatch
          .get(attempt.id)
          .push({
            ...measured,
            provider,
            model: measured.model ?? session.model,
            effort: measured.effort ?? session.effort
          });
      }
    }
    if (read) sourcesRead.push(provider === 'claude' ? 'Claude Code project JSONL' : 'Codex rollout JSONL');
    if (missing)
      gaps.push(`${missing} linked ${provider} native sessions had missing or unreadable local token files.`);
  };
  const claude = batch('claude');
  if (claude.length) {
    try {
      const files = claudeRollouts(paths.claudeProjects, new Set(claude.map(({ session }) => session.nativeId)));
      await load('claude', claude, (id) => files.get(id) ?? []);
    } catch {
      gaps.push('Claude Code project JSONL could not be indexed.');
    }
  }
  const codex = batch('codex');
  if (codex.length) {
    try {
      const threads = query(
        paths.codexDb,
        `
        SELECT id, rollout_path AS rolloutPath, model, reasoning_effort AS effort FROM threads
        WHERE id IN (${sqlStrings(codex.map(({ session }) => session.nativeId))})
      `
      );
      sourcesRead.push('Codex threads SQLite');
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      const tracked = codex.map(({ session, attempts }) => ({
        session: { ...session, ...byId.get(session.nativeId) },
        attempts
      }));
      await load('codex', tracked, (id) => [byId.get(id)?.rolloutPath]);
    } catch {
      gaps.push('Codex threads SQLite could not be read.');
    }
  }
  for (const [id, measurements] of usageByDispatch) {
    if (incomplete.has(id)) {
      usageByDispatch.set(id, { tokenMeasurement: 'partial' });
      continue;
    }
    const last = measurements.at(-1);
    usageByDispatch.set(id, {
      ...last,
      tokens: sumTokens(measurements.map(({ tokens }) => tokens)),
      models: unique(measurements.flatMap(({ models, model }) => (models.length ? models : [model]))),
      providers: unique(measurements.map(({ provider }) => provider)),
      turnCount: measurements.every(({ turnCount }) => Number.isSafeInteger(turnCount))
        ? sum(measurements.map(({ turnCount }) => turnCount))
        : undefined
    });
  }
  return { usageByDispatch, sourcesRead, gaps };
}

function hasCompleteTokens(usage) {
  return (
    usage?.tokenMeasurement !== 'partial' &&
    usage?.tokens &&
    ['input', 'output', 'total'].every((key) => tokenCount(usage.tokens[key]) !== null)
  );
}

function applyMeasurements(attempts, usageByDispatch, credentials) {
  for (const attempt of attempts) {
    const usage = usageByDispatch instanceof Map ? usageByDispatch.get(attempt.id) : usageByDispatch[attempt.id];
    attempt.tokenMeasurement =
      usage?.tokenMeasurement === 'partial' ? 'partial' : hasCompleteTokens(usage) ? 'measured' : 'unmeasured';
    if (attempt.tokenMeasurement !== 'measured') continue;
    attempt.tokens = tokenVector(usage.tokens);
    attempt.turnCount = tokenCount(usage.turnCount);
    attempt.observedModels = unique((usage.models ?? [usage.model]).map((model) => safeLabel(model, credentials)));
    attempt.provider = safeLabel(usage.provider, credentials) ?? attempt.provider;
    attempt.model = safeLabel(usage.model, credentials) ?? attempt.model;
    attempt.effort = safeLabel(usage.effort, credentials) ?? attempt.effort;
    attempt.mixedProviderUsage = usage.providers?.length > 1;
    if (attempt.taskClass === 'routine' && /fable/i.test(attempt.model)) attempt.taskClass = 'complex_3d';
  }
}

function rollupTasks(attempts, cutover) {
  const roots = new Map(attempts.map((attempt) => [attempt.id, attempt.id]));
  const taskRoots = new Map();
  const find = (id) => {
    let root = id;
    while (root !== roots.get(root)) root = roots.get(root);
    return root;
  };
  for (const attempt of attempts) {
    if (roots.has(attempt.retryOfDispatchId)) roots.set(find(attempt.id), find(attempt.retryOfDispatchId));
    if (!attempt.taskId) continue;
    if (taskRoots.has(attempt.taskId)) roots.set(find(attempt.id), find(taskRoots.get(attempt.taskId)));
    else taskRoots.set(attempt.taskId, attempt.id);
  }
  const chains = new Map();
  for (const attempt of attempts) {
    const root = find(attempt.id);
    if (!chains.has(root)) chains.set(root, []);
    chains.get(root).push(attempt);
  }
  return [...chains].map(([taskKey, chain]) => {
    const endpoints = chain.filter((attempt) => !chain.some((child) => child.retryOfDispatchId === attempt.id));
    const first = chain[0];
    const final = endpoints.at(-1) ?? chain.at(-1);
    const retries = chain.slice(1);
    const measured = chain.filter(({ tokenMeasurement }) => tokenMeasurement === 'measured');
    const measuredRetries = retries.filter(({ tokenMeasurement }) => tokenMeasurement === 'measured');
    const allRetryElapsed = retries.every(({ start, end }) => end >= start);
    const taskClass = chain.some((attempt) => attempt.taskClass === 'canary') ? 'canary' : final.taskClass;
    const cohort =
      first.start < cutover
        ? chain.some(({ start, decision }) => start >= cutover || decision)
          ? 'mixed'
          : 'baseline'
        : chain.every(({ decision }) => decision)
          ? 'governed'
          : chain.some(({ decision }) => decision)
            ? 'mixed'
            : 'bypass';
    return {
      taskKey,
      provider: final.provider,
      model: final.model,
      taskClass,
      host: final.host,
      cohort,
      start: first.start,
      status: final.status,
      end: final.end,
      attempts: chain,
      retryAttempts: retries.length,
      elapsedSec: final.end >= first.start ? (final.end - first.start) / 1_000 : null,
      retryElapsedSec: allRetryElapsed ? sum(retries.map(({ start, end }) => (end - start) / 1_000)) : null,
      tokens: measured.length === chain.length ? sumTokens(measured.map(({ tokens }) => tokens)) : null,
      retryTokens:
        measuredRetries.length && measuredRetries.length === retries.length
          ? sumTokens(measuredRetries.map(({ tokens }) => tokens))
          : null
    };
  });
}

function jevStats(decisions, completedTasks) {
  const calls = [...new Set(decisions)].filter((row) => row?.jevCalled === true);
  const costs = calls.map(({ jevCostUsd }) => jevCostUsd).filter(numeric);
  const upstream = calls.map(({ jevUpstreamCompletionCostUsd }) => jevUpstreamCompletionCostUsd).filter(numeric);
  const costUsdTotal = costs.length || !calls.length ? sum(costs) : null;
  return {
    calls: calls.length,
    costUsdTotal,
    ...(completedTasks === undefined
      ? {}
      : { costUsdPerCompletedTask: completedTasks && costUsdTotal !== null ? costUsdTotal / completedTasks : null }),
    costUnknownCalls: calls.length - costs.length,
    latencyMsMedian: summarize(calls.map(({ jevLatencyMs }) => jevLatencyMs).filter(numeric)).median,
    upstreamCompletionCostUsdTotal: upstream.length || !calls.length ? sum(upstream) : null,
    upstreamCompletionCostUnknownCalls: calls.length - upstream.length,
    upstreamZeroCostVerifiedCalls: calls.filter(
      (row) => row.jevDecisionOnlyVerified === true && row.jevUpstreamCompletionCostUsd === 0
    ).length
  };
}

function tokenStats(tasks, field) {
  const measured = tasks.map((task) => task[field]).filter(Boolean);
  return Object.fromEntries(TOKEN_FIELDS.map((key) => [key, summarize(measured.map((tokens) => tokens[key]))]));
}

function summarizeTasks(tasks, withJev = false) {
  const completed = tasks.filter(({ status }) => status === 'completed');
  const elapsed = summarize(completed.map(({ elapsedSec }) => elapsedSec));
  const retryElapsed = summarize(completed.map(({ retryElapsedSec }) => retryElapsedSec));
  return {
    completedTasks: completed.length,
    totalAttempts: sum(completed.map(({ attempts }) => attempts.length)),
    retryAttempts: sum(completed.map(({ retryAttempts }) => retryAttempts)),
    retryAttemptsPerCompletedTask: summarize(completed.map(({ retryAttempts }) => retryAttempts)),
    failedTasks: tasks.filter(({ status }) => status === 'failed').length,
    elapsedSecMedian: elapsed.median,
    elapsedSecMean: elapsed.mean,
    retryElapsedSecMedian: retryElapsed.median,
    retryElapsedSecMean: retryElapsed.mean,
    tokenMeasuredTasks: completed.filter(({ tokens }) => tokens).length,
    tokensPerCompletedTask: tokenStats(completed, 'tokens'),
    retryTokenMeasuredTasks: completed.filter(({ retryTokens }) => retryTokens).length,
    retryTokensPerCompletedTask: tokenStats(completed, 'retryTokens'),
    ...(withJev
      ? {
          jevOverhead: jevStats(
            completed.flatMap(({ attempts }) => attempts.map(({ decision }) => decision)),
            completed.length
          )
        }
      : {})
  };
}

const groupTasks = (tasks, withJev) =>
  groups(tasks, ['provider', 'model', 'taskClass', 'host']).map(([key, rows]) => ({
    ...key,
    ...summarizeTasks(rows, withJev)
  }));

const delta = (prior, governed) => (Number.isFinite(prior) && Number.isFinite(governed) ? governed - prior : null);
const statsDelta = (prior, governed) => ({
  median: delta(prior.median, governed.median),
  mean: delta(prior.mean, governed.mean)
});

function comparablePairs(baseline, production) {
  const pairs = [];
  const cohorts = groups(
    [...baseline, ...production].filter(({ status }) => status === 'completed'),
    ['taskClass', 'host']
  );
  for (const [key, tasks] of cohorts) {
    const priorTasks = tasks.filter(({ cohort }) => cohort === 'baseline');
    const governedTasks = tasks.filter(({ cohort }) => cohort === 'governed');
    if (!priorTasks.length || !governedTasks.length) continue;
    const prior = summarizeTasks(priorTasks, true);
    const governed = summarizeTasks(governedTasks, true);
    pairs.push({
      key,
      priorTasks,
      governedTasks,
      metrics: {
        ...key,
        prior,
        governed,
        deltaGovernedMinusPrior: {
          elapsedSecMedian: delta(prior.elapsedSecMedian, governed.elapsedSecMedian),
          elapsedSecMean: delta(prior.elapsedSecMean, governed.elapsedSecMean),
          retryAttemptsPerCompletedTask: statsDelta(
            prior.retryAttemptsPerCompletedTask,
            governed.retryAttemptsPerCompletedTask
          ),
          retryElapsedSecMedian: delta(prior.retryElapsedSecMedian, governed.retryElapsedSecMedian),
          tokensPerCompletedTask: Object.fromEntries(
            TOKEN_FIELDS.map((key) => [
              key,
              statsDelta(prior.tokensPerCompletedTask[key], governed.tokensPerCompletedTask[key])
            ])
          ),
          jevCostUsdPerCompletedTask: delta(
            prior.jevOverhead.costUsdPerCompletedTask,
            governed.jevOverhead.costUsdPerCompletedTask
          ),
          jevLatencyMsMedian: delta(prior.jevOverhead.latencyMsMedian, governed.jevOverhead.latencyMsMedian)
        }
      }
    });
  }
  return pairs;
}

function priceEquivalent(task, prices) {
  const attemptPrices = task.attempts.map((attempt) => {
    const { provider, model, tokens, mixedProviderUsage, observedModels } = attempt;
    const rate = prices[`${provider}/${model}`];
    if (
      mixedProviderUsage ||
      observedModels?.length > 1 ||
      !rate ||
      !PRICE_FIELDS.every((key) => numeric(rate[key]) && numeric(tokens?.[key]))
    )
      return null;
    const input = provider === 'codex' ? tokens.input - tokens.cached - tokens.cacheWrite : tokens.input;
    if (input < 0) return null;
    return (
      (input * rate.input +
        tokens.cached * rate.cached +
        tokens.cacheWrite * rate.cacheWrite +
        tokens.output * rate.output) /
      1_000_000
    );
  });
  return attemptPrices.every(numeric) ? sum(attemptPrices) : null;
}

function modeledEstimates(pairs, prices) {
  const estimates = [];
  let measuredPairs = 0;
  for (const { key, priorTasks, governedTasks } of pairs) {
    const prior = priorTasks.filter(({ tokens }) => tokens);
    const governed = governedTasks.filter(({ tokens }) => tokens);
    if (!prior.length || !governed.length) continue;
    measuredPairs++;
    const priorCosts = prior.map((task) => priceEquivalent(task, prices));
    const governedCosts = governed.map((task) => priceEquivalent(task, prices));
    if (![...priorCosts, ...governedCosts].every(numeric)) continue;
    const before = summarize(priorCosts);
    const after = summarize(governedCosts);
    estimates.push({
      ...key,
      priorMeasuredTasks: prior.length,
      governedMeasuredTasks: governed.length,
      priorUsdEquivalentPerCompletedTask: before,
      governedUsdEquivalentPerCompletedTask: after,
      deltaUsdEquivalentPerCompletedTask: statsDelta(before, after)
    });
  }
  return {
    modeled: true,
    notActualBilling: true,
    note: MODELED_NOTE,
    status: !measuredPairs
      ? 'insufficient_comparable_governed_production_samples'
      : estimates.length === measuredPairs
        ? 'available'
        : estimates.length
          ? 'partial_model_price_coverage'
          : 'missing_model_prices',
    measuredComparablePairs: measuredPairs,
    comparablePairs: estimates
  };
}

function decisionCounts(decisions, actions) {
  return Object.fromEntries(
    actions.map((action) => [action, decisions.filter((row) => row.finalAction === action).length])
  );
}

function historicalFailures(runs, inWindow, config) {
  const failures = new Map();
  for (const run of runs) {
    const job = jobsById(config).get(run.automationId);
    const at = timestampField(run.scheduledFor, run.createdAt, run.startedAt, run.dispatchedAt, run.timestamp);
    if (
      !job ||
      !inWindow(at) ||
      run.status !== 'dispatch_failed' ||
      run.errorCode !== 'hooksReviewBlocked' ||
      run.usage?.status !== 'unavailable'
    )
      continue;
    const runNumber = tokenCount(run.runNumber);
    const key = typeof run.id === 'string' && run.id ? run.id : `${job}:${runNumber ?? iso(at)}`;
    failures.set(key, {
      job,
      runNumber,
      timestamp: iso(at),
      status: 'dispatch_failed',
      errorCode: 'hooksReviewBlocked',
      usageStatus: 'unavailable',
      actualPaidCostUsd: 0,
      measuredTokens: 0,
      countedAsSavings: false
    });
  }
  const ordered = [...failures.values()].sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.job.localeCompare(b.job)
  );
  return {
    count: ordered.length,
    errorCodes: ordered.length ? { hooksReviewBlocked: ordered.length } : {},
    actualPaidCostUsd: 0,
    measuredTokens: 0,
    countedAsSavings: false,
    runs: ordered
  };
}

function failureCounts(rows) {
  return groups(
    rows.filter(({ status }) => status === 'failed'),
    ['host', 'provider']
  ).map(([key, attempts]) => ({ ...key, failedDispatches: attempts.length }));
}

function auditAttempt(attempt) {
  const {
    dispatchId,
    taskId,
    retryOfDispatchId,
    source,
    worktree,
    status,
    reservedState,
    provider,
    model,
    effort,
    host,
    taskClass,
    start,
    end,
    createdAt,
    updatedAt,
    failureCount,
    decision,
    sessionIds,
    tokenMeasurement,
    tokens,
    turnCount,
    observedModels
  } = attempt;
  return {
    dispatchId,
    taskId,
    retryOfDispatchId,
    source,
    worktree,
    status,
    state: reservedState,
    recordedStatus: attempt.recordedStatus,
    provider,
    model,
    effort,
    host,
    taskClass,
    dispatchedAt: iso(start),
    completedAt: iso(end),
    createdAt,
    updatedAt,
    failureCount,
    governed: Boolean(decision),
    sessionHashes: sessionIds.map((id) => handleHashes(id)[0]),
    tokenMeasurement,
    tokens,
    turnCount,
    observedModels
  };
}

export function buildSavingsReport({
  dispatches = [],
  decisions = [],
  automationRuns = [],
  sessions = [],
  usageByDispatch = {},
  prices = {},
  generatedAt = Date.now(),
  cutoverAt,
  since,
  until,
  sourcesRead = [],
  sourceGaps = [],
  credentials = [],
  config = {},
  repo,
  host
} = {}) {
  const hostNames = new Map(
    Object.keys(config.hosts ?? {}).concat(host ?? []).map((name) => [hostRef(name), name]).filter(([ref]) => ref)
  );
  decisions = decisions.map((row) => (hostNames.has(row.host) ? { ...row, host: hostNames.get(row.host) } : row));
  ({ dispatches, decisions } = filterHistory(dispatches, decisions, config, repo, host, credentials));
  const generated = time(generatedAt);
  const start = since == null ? -Infinity : time(since);
  const end = until == null ? generated : time(until);
  const firstLaunch = decisions
    .filter(confirmed)
    .map(({ timestamp }) => time(timestamp))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
  const cutover = cutoverAt == null ? (firstLaunch ?? Infinity) : time(cutoverAt);
  if (!Number.isFinite(generated) || Number.isNaN(start) || Number.isNaN(end) || Number.isNaN(cutover) || start > end) {
    throw new Error('Invalid report window or cutover');
  }
  const inWindow = (at) => Number.isFinite(at) && at >= start && at <= end;
  const allAttempts = prepareAttempts(dispatches, decisions, sessions, credentials, config).filter(
    ({ start }) => start <= end
  );
  for (const attempt of allAttempts) {
    if (attempt.end > end) {
      attempt.status = 'open';
      attempt.end = NaN;
      attempt.recordedStatus = null;
      attempt.reservedState = null;
    }
    if (time(attempt.updatedAt) > end) attempt.updatedAt = null;
  }
  applyMeasurements(allAttempts, usageByDispatch, credentials);
  const attempts = allAttempts.filter(({ start }) => inWindow(start));
  const tasks = rollupTasks(allAttempts, cutover).filter(({ start }) => inWindow(start));
  const production = tasks.filter((task) => task.cohort === 'governed' && task.taskClass !== 'canary');
  const canaries = tasks.filter((task) => task.cohort === 'governed' && task.taskClass === 'canary');
  const baseline = tasks.filter((task) => task.cohort === 'baseline' && task.taskClass !== 'canary');
  const bypass = tasks.filter((task) => task.cohort === 'bypass' && task.taskClass !== 'canary');
  const mixed = tasks.filter(({ cohort }) => cohort === 'mixed');
  const pre = attempts.filter(({ start }) => start < cutover);
  const post = attempts.filter(({ start }) => start >= cutover);
  const productionCount = post.filter((a) => a.decision && a.taskClass !== 'canary').length;
  const canaryCount = post.filter((a) => a.decision && a.taskClass === 'canary').length;
  const bypassCount = post.filter((a) => !a.decision && a.taskClass !== 'canary').length;
  const windowDecisions = decisions.filter(({ timestamp }) => inWindow(time(timestamp)));
  const live = windowDecisions.filter((row) => !isDryRun(row));
  const dryRun = windowDecisions.filter(isDryRun);
  const pairRows = comparablePairs(baseline, production);
  const productionCompleted = production.filter(({ status }) => status === 'completed').length;
  const baselineCompleted = baseline.filter(({ status }) => status === 'completed').length;
  const jevOverheadTotal = { live: jevStats(live), dryRun: jevStats(dryRun) };
  const duplicateActions = ['dedup_blocked', 'duplicate_blocked', 'overlap_blocked'];
  const deferActions = ['deferred', 'cap_blocked', 'quota_blocked', 'catchup_window_expired', 'script'];
  const completedAttempts = attempts.filter(({ status }) => status === 'completed');
  const tokenMeasurementCoverage = groups(completedAttempts, ['provider', 'host']).map(([key, rows]) => {
    const measuredRuns = rows.filter(({ tokenMeasurement }) => tokenMeasurement === 'measured').length;
    return { ...key, measuredRuns, completedRuns: rows.length, coveragePct: (100 * measuredRuns) / rows.length };
  });
  const coverageGaps = [
    ...sourceGaps,
    completedAttempts.some((a) => a.provider === 'antigravity' && a.tokenMeasurement !== 'measured') &&
      'Antigravity dispatches without a local per-run token artifact are unmeasured.',
    completedAttempts.some((a) => a.host !== 'local' && a.tokenMeasurement !== 'measured') &&
      'Paired host token files are measured only when available locally.',
    ...tokenMeasurementCoverage
      .filter(({ completedRuns, measuredRuns }) => completedRuns > measuredRuns)
      .map(
        ({ provider, host, completedRuns, measuredRuns }) =>
          `${provider} on ${host} has ${completedRuns - measuredRuns} completed runs without complete local token measurement.`
      ),
    tasks.some((task) => task.status === 'completed' && !task.tokens && task.retryAttempts) &&
      'Some completed retry chains contain unmeasured attempts. Their token totals are excluded from per-task statistics.',
    mixed.length > 0 &&
      `${mixed.length} tasks crossed cutover or mixed governed and bypass attempts, so their retry chains are outside the comparison cohorts.`,
    !Number.isFinite(cutover) && 'No confirmed governor launch supplied a cutover timestamp.',
    productionCompleted === 0
      ? 'Zero governed production tasks completed in this window.'
      : productionCompleted < 5 &&
        `Only ${productionCompleted} governed production tasks completed in this window. Comparisons have a small sample.`,
    pairRows.some(({ priorTasks, governedTasks }) => priorTasks.length < 5 || governedTasks.length < 5) &&
      'At least one comparable task class and host has fewer than five completed tasks on one side.',
    attempts.some((a) => a.host !== 'local' && a.model === 'unknown') &&
      'Some paired dispatch receipts record the provider without the model, effort, or remote retry ancestry.',
    attempts.some((a) => a.source === 'automation_chat') &&
      'Governed automation chats use the saved session’s latest settled turn as completion evidence where available.',
    (jevOverheadTotal.live.upstreamCompletionCostUnknownCalls ||
      jevOverheadTotal.dryRun.upstreamCompletionCostUnknownCalls) &&
      'Some Jev responses did not report upstream completion cost. Verified zero-cost calls and missing values are counted separately.',
    MODELED_NOTE,
    `Unavoidable bypasses can be missing from both telemetry and orchestration records. ${UNAVOIDABLE_BYPASSES.join('. ')}. Use orca-governor to route eligible work through governed Orca dispatch.`
  ].filter(Boolean);
  const modeled = modeledEstimates(pairRows, prices);
  if (modeled.status === 'missing_model_prices' || modeled.status === 'partial_model_price_coverage') {
    coverageGaps.push(
      'Some comparable measured tasks lack an exact local price for every observed provider/model and token field. Supply those prices with --price-file to compute their list-price equivalent.'
    );
  }

  return {
    metadata: {
      generatedAt: iso(generated),
      cutoverAt: iso(cutover),
      window: { since: iso(start), until: iso(end) },
      sourcesRead: unique(sourcesRead),
      methodologyRules: { ...METHODOLOGY },
      cohortRule:
        'Tasks belong to the window of their first attempt and must settle by the window end. Mixed-governance or cross-cutover chains are excluded from comparisons.',
      tokenAttribution:
        'Uses locally linked provider logs and dispatch timestamps, allowing up to 15 seconds for final token events before the next dispatch and window end. Claude input excludes cached input. Codex input includes cache and output includes reasoning.'
    },
    coverage: {
      preCutoverDispatchCount: pre.length,
      postCutoverDispatchCount: post.length,
      governedProductionCount: productionCount,
      governedCanaryCount: canaryCount,
      ungovernedBypassCount: bypassCount,
      ungovernedCanaryCount: post.filter((a) => !a.decision && a.taskClass === 'canary').length,
      governedAutomationChatCount: post.filter((a) => a.source === 'automation_chat').length,
      postCutoverProductionCoveragePct:
        productionCount + bypassCount ? (100 * productionCount) / (productionCount + bypassCount) : null,
      tokenMeasurementCoverage
    },
    actualConsumption: {
      priorComparableBaseline: groupTasks(baseline),
      governedProduction: groupTasks(production, true),
      governedCanaries: {
        ...summarizeTasks(canaries, true),
        dispatchCount: canaryCount,
        groups: groupTasks(canaries, true)
      },
      ungovernedPostCutover: groupTasks(bypass),
      comparablePairs: pairRows.map(({ metrics }) => metrics),
      comparablePairsReason: pairRows.length
        ? null
        : !productionCompleted
          ? 'no_completed_governed_production_tasks'
          : !baselineCompleted
            ? 'no_completed_pre_cutover_production_tasks'
            : 'no_matching_completed_task_class_and_host',
      preventedAndNonCompleted: {
        failures: { preCutover: failureCounts(pre), postCutover: failureCounts(post) },
        historicalFailedAutomations: historicalFailures(automationRuns, inWindow, config),
        blockedDuplicates: {
          live: decisionCounts(live, duplicateActions),
          dryRun: decisionCounts(dryRun, duplicateActions)
        },
        deferralsAndRefusals: {
          live: decisionCounts(live, deferActions),
          dryRun: decisionCounts(dryRun, deferActions)
        },
        jevOverheadTotal
      }
    },
    modeledEstimates: modeled,
    coverageGaps,
    prospectiveMeasurement: { recorded: false },
    dispatchAudit: attempts.map(auditAttempt),
    taskAudit: tasks.map(
      ({
        taskKey,
        cohort,
        taskClass,
        host,
        status,
        attempts,
        elapsedSec,
        retryElapsedSec,
        retryAttempts,
        tokens,
        retryTokens
      }) => ({
        chainId: taskKey,
        cohort,
        taskClass,
        host,
        status,
        dispatchCount: attempts.length,
        retryAttempts,
        elapsedSec,
        retryElapsedSec,
        tokens,
        retryTokens,
        dispatchIds: attempts.map(({ dispatchId }) => dispatchId).filter(Boolean)
      })
    )
  };
}

async function recordProspective(file, report, protectedFiles, protectedDirectories) {
  if (protectedFiles.includes(file) || protectedDirectories.some((dir) => file === dir || file.startsWith(dir + sep))) {
    throw new Error('Prospective output must use its own file');
  }
  return withStateLock(file, () => {
    const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error('Prospective output must be a regular file with one link');
      const raw = readFileSync(fd, 'utf8');
      const existing = raw.split('\n').filter(Boolean);
      if (
        (raw && !raw.endsWith('\n')) ||
        existing.some((line) => json(line)?.type !== 'orca-governor-prospective-v1')
      ) {
        throw new Error('Prospective output contains invalid snapshots');
      }
      const { generatedAt, cutoverAt, window } = report.metadata;
      const {
        preCutoverDispatchCount,
        postCutoverDispatchCount,
        governedProductionCount,
        governedCanaryCount,
        ungovernedBypassCount,
        postCutoverProductionCoveragePct
      } = report.coverage;
      const snapshot = {
        type: 'orca-governor-prospective-v1',
        generatedAt,
        cutoverAt,
        window,
        preCutoverDispatchCount,
        postCutoverDispatchCount,
        governedProductionCount,
        governedCanaryCount,
        ungovernedBypassCount,
        postCutoverProductionCoveragePct,
        governedCompletedTasks: sum(
          report.actualConsumption.governedProduction.map(({ completedTasks }) => completedTasks)
        ),
        comparablePairs: report.actualConsumption.comparablePairs.length,
        measuredRuns: sum(report.coverage.tokenMeasurementCoverage.map(({ measuredRuns }) => measuredRuns)),
        jevOverhead: report.actualConsumption.preventedAndNonCompleted.jevOverheadTotal
      };
      fchmodSync(fd, 0o600);
      appendFileSync(fd, `${JSON.stringify(snapshot)}\n`);
      fsyncSync(fd);
      return { recorded: true, file, snapshotCount: existing.length + 1 };
    } finally {
      closeSync(fd);
    }
  });
}

const HELP = `Usage: orca-governor savings [--host HOST] [--repo ID] [--json] [--since ISO] [--until ISO] [--cutover-at ISO]
  [--log-file PATH] [--orca-user-data-path DIR] [--claude-projects DIR] [--codex-db PATH]
  [--price-file PATH] [--record-prospective [--prospective-file PATH]]

The default window covers local history through report generation. ISO dates mean UTC midnight.
Optional prices are JSON keyed by provider/model with USD per million input, cached,
cacheWrite, and output tokens. Example: {"codex/model":{"input":2,"cached":0.2,"cacheWrite":2,"output":8}}.`;

const OPTIONS = {
  ...Object.fromEntries(
    [
      'repo',
      'host',
      'since',
      'until',
      'cutover-at',
      'log-file',
      'orca-user-data-path',
      'claude-projects',
      'codex-db',
      'price-file',
      'prospective-file'
    ].map((key) => [key, { type: 'string' }])
  ),
  json: { type: 'boolean' },
  'record-prospective': { type: 'boolean' },
  help: { type: 'boolean' }
};

export function formatSavingsReport(report) {
  const { metadata, coverage, actualConsumption: actual, modeledEstimates: modeled, prospectiveMeasurement } = report;
  const prevented = actual.preventedAndNonCompleted;
  const pct = (value) => (value === null ? 'n/a' : `${value.toFixed(1)}%`);
  const number = (value) => (value === null ? 'n/a' : Number(value.toFixed(2)).toString());
  const cost = (value) => (value === null ? 'unknown' : `$${value.toFixed(6)}`);
  const cohort = (label, rows) => {
    const completed = sum(rows.map((row) => row.completedTasks));
    const attempts = sum(rows.map((row) => row.totalAttempts));
    const measured = sum(rows.map((row) => row.tokenMeasuredTasks));
    return [
      `${label} — ${completed} completed tasks, ${attempts} attempts for those tasks, ${measured} fully measured`,
      ...rows.map((group) => {
        const tokens = group.tokensPerCompletedTask;
        const tokenFields = {
          input: 'input',
          cached: 'cached',
          cacheWrite: 'cache write',
          output: 'output',
          reasoning: 'reasoning',
          total: 'total'
        };
        const usage = group.tokenMeasuredTasks
          ? ' · token median/mean ' +
            Object.entries(tokenFields)
              .map(([key, label]) => `${label} ${number(tokens[key].median)}/${number(tokens[key].mean)}`)
              .join(', ')
          : '';
        const jev = group.jevOverhead
          ? ` · Jev ${group.jevOverhead.calls} calls, ${cost(group.jevOverhead.costUsdPerCompletedTask)}/task, ${number(group.jevOverhead.latencyMsMedian)} ms median`
          : '';
        return `  ${group.provider}/${group.model} · ${group.taskClass} · ${group.host} — ${group.completedTasks} completed, ${group.failedTasks} failed, ${group.retryAttempts} retries, elapsed median/mean ${number(group.elapsedSecMedian)}/${number(group.elapsedSecMean)} s, measured ${group.tokenMeasuredTasks}${usage}${jev}`;
      })
    ];
  };
  const events = (label, counts) =>
    `${label} — ${sum(Object.values(counts.live))} live, ${sum(Object.values(counts.dryRun))} dry run`;
  return [
    'Usage Governor savings',
    `Window ${metadata.window.since ?? 'start of local records'} through ${metadata.window.until}. Cutover ${metadata.cutoverAt ?? 'unavailable'}.`,
    `Sources read — ${metadata.sourcesRead.join(', ') || 'none'}`,
    'Measured consumption excludes quota deltas and keeps canaries separate from production.',
    `Dispatches — ${coverage.preCutoverDispatchCount} before cutover, ${coverage.postCutoverDispatchCount} after. Governed production coverage ${pct(coverage.postCutoverProductionCoveragePct)} (${coverage.governedProductionCount} governed, ${coverage.ungovernedBypassCount} bypasses).`,
    ...cohort('Prior comparable baseline', actual.priorComparableBaseline),
    ...cohort('Governed production', actual.governedProduction),
    ...cohort('Governed canaries', actual.governedCanaries.groups),
    ...cohort('Post-cutover bypasses', actual.ungovernedPostCutover),
    ...coverage.tokenMeasurementCoverage.map(
      (group) =>
        `${group.provider} on ${group.host} — tokens measured for ${group.measuredRuns}/${group.completedRuns} completed runs`
    ),
    ...actual.comparablePairs.map((pair) => {
      const change = pair.deltaGovernedMinusPrior;
      return `${pair.taskClass} on ${pair.host} — ${pair.prior.completedTasks} prior vs ${pair.governed.completedTasks} governed tasks. Change per task — ${number(change.elapsedSecMedian)} median seconds, ${number(change.tokensPerCompletedTask.total.median)} median measured tokens, ${number(change.retryAttemptsPerCompletedTask.mean)} mean retries, ${cost(change.jevCostUsdPerCompletedTask)} mean Jev cost.`;
    }),
    ...(actual.comparablePairs.length
      ? []
      : [
          'No comparable completed production pairs. ' +
            {
              no_completed_governed_production_tasks: 'Zero governed production tasks completed.',
              no_completed_pre_cutover_production_tasks: 'Zero pre-cutover production tasks completed.',
              no_matching_completed_task_class_and_host:
                'No task class and host has completed tasks on both sides of cutover.'
            }[actual.comparablePairsReason]
        ]),
    ...Object.entries(prevented.failures).map(
      ([period, failures]) =>
        `Dispatch failures ${period === 'preCutover' ? 'before' : 'after'} cutover — ${
          failures
            .map(({ provider, host, failedDispatches }) => `${provider}/${host} ${failedDispatches}`)
            .join(', ') || '0'
        }`
    ),
    `Historical hooksReviewBlocked failures — ${prevented.historicalFailedAutomations.count}, $0 paid, 0 measured tokens, excluded from savings`,
    events('Duplicates and overlaps blocked', prevented.blockedDuplicates),
    events('Deferrals and refusals', prevented.deferralsAndRefusals),
    ...Object.entries(prevented.jevOverheadTotal).map(
      ([mode, jev]) =>
        `Jev ${mode === 'dryRun' ? 'dry run' : 'live'} — ${jev.calls} calls, ${cost(jev.costUsdTotal)} observed decision cost, ${cost(jev.upstreamCompletionCostUsdTotal)} observed upstream completion cost`
    ),
    `Modeled estimates — ${modeled.status.replaceAll('_', ' ')}. ${modeled.note}`,
    ...modeled.comparablePairs.map(
      (pair) =>
        `${pair.taskClass} on ${pair.host} — ${cost(pair.priorUsdEquivalentPerCompletedTask.mean)} prior and ${cost(pair.governedUsdEquivalentPerCompletedTask.mean)} governed modeled mean per completed task`
    ),
    '',
    'Coverage gaps',
    ...report.coverageGaps.filter((gap) => gap !== MODELED_NOTE).map((gap) => `- ${gap}`),
    ...(prospectiveMeasurement.recorded
      ? [`Prospective snapshot ${prospectiveMeasurement.snapshotCount} recorded in ${prospectiveMeasurement.file}.`]
      : [])
  ].join('\n');
}

export async function runSavingsReport(argv = process.argv.slice(2), dependencies = {}) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (values.help) return { exitCode: 0, line: HELP };
  const { env = process.env, now = Date.now } = dependencies;
  const config = dependencies.config ?? readConfig(env);
  const generatedAt = now();
  const since = values.since;
  const until = values.until;
  const cutoverAt = values['cutover-at'];
  const end = until === undefined ? time(generatedAt) : time(until);
  if (
    [since, until, cutoverAt].some(
      (value) => value !== undefined && (!ISO_DATE.test(value) || !Number.isFinite(time(value)))
    ) ||
    !Number.isFinite(end) ||
    time(since) > end
  )
    throw new Error('Invalid report dates');
  const home = dependencies.home ?? env.HOME ?? homedir();
  const orcaRoot = resolve(
    values['orca-user-data-path'] ?? env.ORCA_USER_DATA_PATH ?? join(home, 'Library', 'Application Support', 'orca')
  );
  const { logFile } = runtimePaths({ logFile: values['log-file'] }, env);
  const paths = {
    orchestrationDb: join(orcaRoot, 'orchestration.db'),
    sessionDb: join(orcaRoot, 'agent-session-domain.db'),
    claudeProjects: resolve(values['claude-projects'] ?? join(home, '.claude', 'projects')),
    codexDb: resolve(values['codex-db'] ?? join(home, '.codex', 'state_5.sqlite')),
    logFile
  };
  const query = (file, statement) => sqlRead(file, statement, dependencies.execSqlite);
  const sourcesRead = [];
  const sourceGaps = [];
  const load = async (name, read, fallback) => {
    try {
      const value = await read();
      sourcesRead.push(name);
      return value;
    } catch {
      sourceGaps.push(`${name} was unavailable or unreadable.`);
      return fallback;
    }
  };
  const telemetry = await load(
    'Sanitized governor decisions JSONL',
    () => (dependencies.readTelemetry ?? readTelemetry)(paths.logFile),
    { rows: [] }
  );
  const allDecisions = Array.isArray(telemetry) ? telemetry : telemetry.rows;
  if (telemetry.skipped) sourceGaps.push(`${telemetry.skipped} malformed telemetry lines were skipped.`);
  const allDispatches = await load(
    'Orca orchestration SQLite',
    () => (dependencies.readDispatches ?? readDispatches)(paths.orchestrationDb, query),
    []
  );
  const automationRuns =
    values.repo || (values.host && values.host !== 'local')
      ? []
      : await load(
          'Orca scheduled automation run history',
          () => (dependencies.readAutomationHistory ?? automationHistory)({ ...dependencies, env, config }),
          []
        );
  const credentials = [...localCredentials(env), env.OPENROUTER_API_KEY].filter(Boolean);
  const { dispatches, decisions } = filterHistory(
    allDispatches,
    allDecisions,
    config,
    values.repo,
    values.host,
    credentials
  );
  const ids = new Set(dispatches.flatMap(dispatchSessions));
  const hashes = new Set(
    decisions
      .filter(confirmed)
      .map(({ sessionHash }) => sessionHash)
      .filter((hash) => SHA256.test(hash))
  );
  const sessions = await load(
    'Orca agent session SQLite',
    () => (dependencies.readSessions ?? readSessions)(paths.sessionDb, ids, hashes, query),
    []
  );
  const attempts = prepareAttempts(dispatches, decisions, sessions, credentials, config);
  const {
    usageByDispatch,
    sourcesRead: usageSources,
    gaps: usageGaps
  } = await (dependencies.readUsage ?? collectUsage)(attempts, sessions, paths, query, end);
  const priceFile = values['price-file'] === undefined ? null : resolve(values['price-file']);
  const prices = priceFile
    ? await load(
        'Local list-price input',
        () => {
          const parsed = JSON.parse(readFileSync(priceFile, 'utf8'));
          if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')
            throw new Error('Invalid local list prices');
          return parsed;
        },
        {}
      )
    : (dependencies.prices ?? {});
  const report = buildSavingsReport({
    dispatches,
    decisions,
    automationRuns,
    sessions,
    usageByDispatch,
    prices,
    generatedAt,
    since,
    until,
    cutoverAt,
    credentials,
    config,
    sourcesRead: [...sourcesRead, ...usageSources],
    sourceGaps: [...sourceGaps, ...usageGaps]
  });
  if (values['record-prospective']) {
    const defaults = runtimePaths({}, env);
    const file = resolve(values['prospective-file'] ?? join(dirname(defaults.logFile), 'prospective-metrics.jsonl'));
    const databaseFiles = [paths.orchestrationDb, paths.sessionDb, paths.codexDb].flatMap((db) =>
      ['', '-wal', '-shm', '-journal'].map((suffix) => db + suffix)
    );
    const protectedFiles = [
      ...databaseFiles,
      logFile,
      defaults.logFile,
      defaults.stateFile,
      `${defaults.stateFile}.lock`,
      priceFile,
      join(dirname(defaults.stateFile), 'automations-state.json'),
      join(dirname(defaults.stateFile), 'automations-state.json.lock')
    ];
    report.prospectiveMeasurement = await recordProspective(file, report, protectedFiles, [
      paths.claudeProjects,
      join(dirname(paths.codexDb), 'sessions'),
      join(dirname(paths.codexDb), 'archived_sessions')
    ]);
  }
  return {
    exitCode: 0,
    result: report,
    line: values.json ? JSON.stringify(report, null, 2) : formatSavingsReport(report)
  };
}
