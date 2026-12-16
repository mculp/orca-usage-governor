import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { isLinkedWorktree } from '../core/launch-provenance.mjs';
import { dispatchParents, normalizeSessionId } from '../provenance.js';

const exec = promisify(execFile);
const nonShaWords = new Set(['acceded', 'defaced', 'effaced']);
const sessionsSql = `
  SELECT session_id AS sessionId, json_extract(record_json, '$.provider') AS harness,
    json_extract(record_json, '$.options.model') AS model,
    json_extract(record_json, '$.options.effort') AS effort,
    json_extract(record_json, '$.location.workspaceId') AS workspaceId,
    json_extract(record_json, '$.createdAt') AS createdAt
  FROM agent_session_records WHERE json_valid(record_json) ORDER BY session_id`;
const contextsSql = `
  SELECT id AS dispatchId, assignee_orca_session_id AS sessionId, assignee_handle AS terminalHandle,
    follow_up_of_dispatch_id AS followUpOf, retry_of_dispatch_id AS retryOf,
    created_at AS createdAt, completed_at AS completedAt, status
  FROM dispatch_contexts ORDER BY id`;
const workersSql = `
  SELECT dispatch_id AS dispatchId, worktree_id AS worktreeId, effects,
    created_at AS createdAt, updated_at AS updatedAt
  FROM worker_dispatches ORDER BY dispatch_id`;
const remoteSql = `
  SELECT dispatch_id AS dispatchId, worktree_id AS worktreeId, last_report AS lastReport,
    created_at AS createdAt, updated_at AS updatedAt, status
  FROM remote_dispatches ORDER BY dispatch_id`;
const reportsSql = `
  SELECT payload, subject, body, created_at AS createdAt
  FROM messages WHERE type IN ('worker_done', 'merge_ready')`;

async function query(path, sql) {
  if (!path) return [];
  try {
    const { stdout } = await exec('sqlite3', ['-readonly', '-json', path, sql], {
      timeout: 5000, maxBuffer: 32 * 1024 * 1024, windowsHide: true
    });
    return JSON.parse(stdout || '[]');
  } catch {
    return [];
  }
}

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function workspacePath(id) {
  if (typeof id !== 'string' || !id.includes('::')) return null;
  const path = id.slice(id.indexOf('::') + 2);
  return isAbsolute(path) || win32.isAbsolute(path) ? path : null;
}

function date(value) {
  // SQLite datetime('now') emits a UTC timestamp without a timezone suffix.
  return /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ', 'T') + 'Z' : value ?? null;
}

function reportShas(value) {
  const tokens = typeof value === 'string' ? value.match(/[\w-]+/g) ?? [] : [];
  return tokens.filter((token) => /^[a-f0-9]{7,40}$/.test(token) && !/^\d+$/.test(token) && !nonShaWords.has(token));
}

function rootDispatchId(id, contexts, visited = new Set()) {
  if (visited.has(id)) return null;
  const parents = dispatchParents(contexts.get(id));
  if (!parents.length) return id;
  const roots = new Set(parents.map((parent) => rootDispatchId(parent, contexts, new Set([...visited, id]))));
  return roots.size === 1 ? roots.values().next().value : null;
}

export function createOrcaDbReader({
  orcaDataDir = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'orca') : null,
  sessionDbPath = orcaDataDir && join(orcaDataDir, 'agent-session-domain.db'),
  orchestrationDbPath = orcaDataDir && join(orcaDataDir, 'orchestration.db'),
  now = Date.now, ttlMs = 5000
} = {}) {
  let cached;
  let expiresAt = -Infinity;
  let pending;

  async function load() {
    const [sessions, contexts, workers, remotes, reports] = await Promise.all([
      query(sessionDbPath, sessionsSql), query(orchestrationDbPath, contextsSql), query(orchestrationDbPath, workersSql),
      query(orchestrationDbPath, remoteSql), query(orchestrationDbPath, reportsSql)
    ]);
    const sessionModels = new Map();
    const sessionDispatches = new Map();
    const dispatchMeta = new Map();
    const contextsById = new Map(contexts.map((row) => [row.dispatchId, row]));
    const workersById = new Map(workers.map((row) => [row.dispatchId, row]));
    const remotesById = new Map(remotes.map((row) => [row.dispatchId, row]));
    const shasById = new Map();
    for (const { payload, subject, body } of reports) {
      const id = parse(payload)?.dispatchId;
      if (typeof id !== 'string' || !id) continue;
      const shas = shasById.get(id) ?? new Set();
      for (const sha of [...reportShas(subject), ...reportShas(body)]) shas.add(sha);
      shasById.set(id, shas);
    }
    for (const { sessionId, workspaceId, createdAt, harness, model, effort } of sessions) {
      const id = normalizeSessionId(sessionId);
      if (id) sessionModels.set(id, { harness, model, effort, workspaceId, worktreePath: workspacePath(workspaceId), createdAt });
    }
    const linked = new Map();
    for (const dispatchId of new Set([...contextsById.keys(), ...workersById.keys(), ...remotesById.keys(), ...shasById.keys()])) {
      const context = contextsById.get(dispatchId);
      const worker = workersById.get(dispatchId);
      const remote = remotesById.get(dispatchId);
      const sessionId = normalizeSessionId(context?.sessionId ??
        (context?.terminalHandle?.startsWith('orca_session_id:') ? context.terminalHandle : null));
      const workspaceId = sessionModels.get(sessionId)?.workspaceId;
      const worktreeId = worker?.worktreeId ?? remote?.worktreeId ?? null;
      const worktreePath = workspacePath(worktreeId);
      const repoId = worktreePath ? worktreeId.split('::', 1)[0].replace(/^id:/, '') : null;
      const createdAt = date(context?.createdAt ?? worker?.createdAt ?? remote?.createdAt);
      const completedAt = date(context?.completedAt ??
        (['completed', 'succeeded', 'failed', 'stopped', 'abandoned'].includes(remote?.status) ? remote.updatedAt : null));
      const effects = parse(worker?.effects);
      const createdWorktree = Array.isArray(effects) && effects.some((effect) => effect?.kind === 'worktree' &&
        effect.id === worktreeId && ['created_child', 'created_top_level'].includes(effect.action));
      if (worktreePath && !linked.has(worktreePath)) linked.set(worktreePath, isLinkedWorktree(worktreePath));
      const reportedShas = [...new Set([...(shasById.get(dispatchId) ?? []), ...reportShas(remote?.lastReport)])].sort();
      const followUpOf = context?.followUpOf ?? null;
      const retryOf = context?.retryOf ?? null;
      dispatchMeta.set(dispatchId, {
        sessionId, worktreeId, worktreePath, repoId, createdAt, completedAt, reportedShas, followUpOf, retryOf,
        isIsolatedWorktree: Boolean(createdWorktree || linked.get(worktreePath))
      });
      if (sessionId && (completedAt || context?.status === 'dispatched')) {
        const list = sessionDispatches.get(sessionId) ?? [];
        list.push({ dispatchId, followUpOf, retryOf, rootDispatchId: rootDispatchId(dispatchId, contextsById),
          worktreePath: worktreePath ?? workspacePath(workspaceId), createdAt, completedAt });
        sessionDispatches.set(sessionId, list);
      }
    }
    return { sessionModels, sessionDispatches, dispatchMeta };
  }

  return function readOrcaFacts() {
    if (cached && now() < expiresAt) return Promise.resolve(cached);
    pending ??= load().then((facts) => {
      cached = facts;
      expiresAt = now() + ttlMs;
      return facts;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
