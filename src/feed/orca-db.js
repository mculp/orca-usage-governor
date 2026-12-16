import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { isLinkedWorktree } from '../core/launch-provenance.mjs';
import { dispatchParents, normalizeSessionId, sanitizeCallerActor } from '../provenance.js';

const exec = promisify(execFile);
const nonShaWords = new Set(['acceded', 'defaced', 'effaced']);
const sessionsSql = `
  SELECT session_id AS sessionId, json_extract(record_json, '$.provider') AS harness,
    json_extract(record_json, '$.options.model') AS model,
    json_extract(record_json, '$.options.effort') AS effort,
    json_extract(record_json, '$.location.workspaceId') AS workspaceId,
    json_extract(record_json, '$.createdAt') AS createdAt
  FROM agent_session_records WHERE json_valid(record_json) ORDER BY session_id`;
const contextsSql = (creatorFields) => `
  SELECT id AS dispatchId, assignee_orca_session_id AS sessionId, assignee_handle AS terminalHandle,
    follow_up_of_dispatch_id AS followUpOf, retry_of_dispatch_id AS retryOf,
    created_at AS createdAt, completed_at AS completedAt, status, ${creatorFields}
  FROM dispatch_contexts ORDER BY id`;
const workersSql = `
  SELECT dispatch_id AS dispatchId, worktree_id AS worktreeId, effects,
    created_at AS createdAt, updated_at AS updatedAt
  FROM worker_dispatches ORDER BY dispatch_id`;
const remoteSql = (creatorFields) => `
  SELECT dispatch_id AS dispatchId, worktree_id AS worktreeId, last_report AS lastReport,
    created_at AS createdAt, updated_at AS updatedAt, status, ${creatorFields}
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

async function dispatchRows(path, table, sql) {
  const columns = new Set((await query(path, `PRAGMA table_info(${table})`)).map(({ name }) => name));
  if (!columns.size) return [];
  const creators = {
    creator_orca_session_id: 'creatorSessionId', creator_handle: 'creatorHandle',
    starter_person: 'starterPerson', acts_for: 'actsFor'
  };
  return query(path, sql(Object.entries(creators).map(([name, alias]) =>
    `${columns.has(name) ? name : 'NULL'} AS ${alias}`).join(', ')));
}

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

const dataDir = (env) => env.ORCA_DATA_DIR ?? env.ORCA_USER_DATA_PATH ??
  (process.platform === 'darwin' ? join(env.HOME || homedir(), 'Library', 'Application Support', 'orca') : null);

async function readBotProfiles(env) {
  const root = join(env.HOME || homedir(), '.orca', 'bots');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const profiles = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
    const config = parse(await readFile(join(root, name, 'bot.json'), 'utf8').catch(() => ''));
    const display = sanitizeCallerActor(config?.name, env);
    return display ? { id: config.id, directory: name, name: display } : null;
  }));
  return profiles.filter(Boolean);
}

function botDisplay(identifier, profiles) {
  if (typeof identifier !== 'string') return null;
  const names = new Set(profiles.filter(({ id, directory, name }) =>
    id === identifier || directory === identifier || name === identifier).map(({ name }) => name));
  if (names.size === 1) return [...names][0];
  return null;
}

async function readWorkspaceBots(env, profiles) {
  if (process.env.NODE_TEST_CONTEXT) return new Map();
  try {
    const { stdout } = await exec(env.ORCA_CLI_COMMAND || 'orca', [
      'worktree', 'ps', '--environment', 'local', '--limit', '1000', '--json'
    ], { env, timeout: 2000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    const reply = JSON.parse(stdout);
    const rows = reply.result?.worktrees ?? reply.worktrees ?? reply;
    return new Map(rows.flatMap((row) => {
      const id = row?.id ?? row?.worktreeId;
      const actor = botDisplay(row?.bot, profiles) ?? sanitizeCallerActor(row?.bot, env) ??
        botDisplay(row?.botId ?? (row?.botHome === true ? row.displayName : null), profiles);
      return typeof id === 'string' && actor ? [[id.replace(/^id:/, ''), actor]] : [];
    }));
  } catch {
    return new Map();
  }
}

export async function resolveLaunchCaller({ env = process.env, origin, workspaceBots } = {}) {
  const bot = sanitizeCallerActor(env.ORCA_BOT_NAME, env);
  if (bot) return bot;
  const sessionId = normalizeSessionId(env.ORCA_AGENT_SESSION_ID);
  const dir = dataDir(env);
  if (sessionId && dir) {
    const ids = [sessionId, `orca_session_id:${sessionId}`, `structured-agent-session-${sessionId}`, env.ORCA_AGENT_SESSION_ID];
    const keys = ids.map((id) => `CAST(X'${Buffer.from(id).toString('hex')}' AS TEXT)`).join(', ');
    const sessions = await query(join(dir, 'agent-session-domain.db'),
      `SELECT * FROM (${sessionsSql}) WHERE sessionId IN (${keys})`);
    const workspaces = new Set(sessions.map(({ workspaceId }) => workspaceId).filter((id) => typeof id === 'string'));
    const workspaceId = workspaces.size === 1 ? [...workspaces][0] : null;
    if (workspaceId) {
      const bots = workspaceBots ?? await readWorkspaceBots(env, await readBotProfiles(env));
      const actor = sanitizeCallerActor(bots.get(workspaceId.replace(/^id:/, '')), env);
      if (actor) return actor;
    }
  }
  return origin ? resolveActorOrigin(origin, env) : null;
}

export async function resolveActorOrigin(origin, env) {
  if (origin === 'owner') return 'owner';
  return typeof origin === 'string' ? botDisplay(origin.replace(/^bot:/, ''), await readBotProfiles(env)) : null;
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
  env = process.env,
  orcaDataDir = dataDir(env),
  sessionDbPath = orcaDataDir && join(orcaDataDir, 'agent-session-domain.db'),
  orchestrationDbPath = orcaDataDir && join(orcaDataDir, 'orchestration.db'),
  now = Date.now, ttlMs = 5000, workspaceBots
} = {}) {
  let cached;
  let expiresAt = -Infinity;
  let pending;

  async function load() {
    const [sessions, contexts, workers, remotes, reports] = await Promise.all([
      query(sessionDbPath, sessionsSql), dispatchRows(orchestrationDbPath, 'dispatch_contexts', contextsSql),
      query(orchestrationDbPath, workersSql), dispatchRows(orchestrationDbPath, 'remote_dispatches', remoteSql),
      query(orchestrationDbPath, reportsSql)
    ]);
    const hasCreators = [...contexts, ...remotes].some((row) => row.creatorSessionId || row.creatorHandle);
    const profiles = hasCreators ? await readBotProfiles(env) : [];
    const bots = workspaceBots ?? (hasCreators ? await readWorkspaceBots(env, profiles) : new Map());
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
      const creatorSessionId = normalizeSessionId(context?.creatorSessionId) ?? normalizeSessionId(remote?.creatorSessionId);
      const creatorWorkspaceId = sessionModels.get(creatorSessionId)?.workspaceId;
      const creatorHandle = context?.creatorHandle || remote?.creatorHandle;
      const starterPerson = context?.starterPerson ?? remote?.starterPerson;
      const handleBot = typeof creatorHandle === 'string' && creatorHandle.startsWith('bot:') ? creatorHandle.slice(4) : null;
      const workspaceActor = typeof creatorWorkspaceId === 'string' && bots.get(creatorWorkspaceId.replace(/^id:/, ''));
      const creatorActor = sanitizeCallerActor(workspaceActor, env) ??
        botDisplay(handleBot, profiles) ?? sanitizeCallerActor(handleBot, env) ??
        (starterPerson === 'owner' ? 'owner' : null);
      dispatchMeta.set(dispatchId, {
        sessionId, worktreeId, worktreePath, repoId, createdAt, completedAt, reportedShas, followUpOf, retryOf, creatorActor,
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
