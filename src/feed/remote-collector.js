import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { formatDecisionReason, normalizeSessionId } from '../provenance.js';
import { commitSha40, isCommitSha, readGit, recentShaLimit } from './git-scanner.js';

const digest = (value) => createHash('sha256').update(value).digest();

export async function collectorOrcaFacts({ sessionModels, sessionDispatches, dispatchMeta }, reposById) {
  const prefixes = new Map();
  function disambiguate(repo, prefix) {
    const key = repo.path + '\0' + prefix;
    if (!prefixes.has(key)) {
      prefixes.set(key, readGit(repo.path, ['rev-parse', '--disambiguate=' + prefix])
        .then((result) => result.trim().split('\n')).catch(() => []));
    }
    return prefixes.get(key);
  }
  const worktrees = [];
  for (const [id, fact] of dispatchMeta) {
    const repos = reposById.get(fact.repoId) ?? [];
    const keys = [...new Set(repos.map((repo) => repo.key))];
    const repoKeys = keys.length === 1 ? keys : [];
    const resolvedPrefixes = {};
    for (const prefix of fact.reportedShas) {
      if (!repoKeys.length) continue;
      const objects = new Set((await Promise.all(repos.map((repo) => disambiguate(repo, prefix)))).flat().filter(Boolean));
      if (objects.size === 1) resolvedPrefixes[prefix] = objects.values().next().value;
    }
    worktrees.push([id, {
      sessionId: fact.sessionId, repoId: fact.repoId, repoKeys,
      worktreePathHash: fact.worktreePath && digest(fact.worktreePath).toString('hex'),
      isIsolatedWorktree: fact.isIsolatedWorktree && !repos.some((repo) => repo.mainPath === fact.worktreePath),
      createdAt: fact.createdAt, completedAt: fact.completedAt, followUpOf: fact.followUpOf, retryOf: fact.retryOf,
      reportedShas: fact.reportedShas, resolvedPrefixes, creatorActor: fact.creatorActor ?? null
    }]);
  }
  return {
    sessionModels: Object.fromEntries([...sessionModels].map(([id, { harness, model, effort, createdAt }]) =>
      [id, { harness, model, effort, createdAt }])),
    sessionDispatches: Object.fromEntries([...sessionDispatches].map(([id, list]) => [id, list.map(
      ({ dispatchId, followUpOf, retryOf, rootDispatchId, createdAt, completedAt }) =>
        ({ dispatchId, followUpOf, retryOf, rootDispatchId, createdAt, completedAt }))])),
    dispatchWorktrees: Object.fromEntries(worktrees)
  };
}

export function collectorAuth(key) {
  const expected = digest(key);
  return (header) => {
    const supplied = /^Bearer ([!-~]+)$/i.exec(header ?? '')?.[1] ?? '';
    return timingSafeEqual(digest(supplied), expected) && Boolean(supplied);
  };
}

export async function loadLaunchBindings(file) {
  let fd;
  try {
    fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!(await fd.stat()).isFile()) return [];
    const raw = await fd.readFile('utf8');
    return raw.split('\n').flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' && !Array.isArray(row) ? [row] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  } finally {
    await fd?.close();
  }
}

export function joinRemoteProvenance(row, bindings, remoteHost, hostLabels = {}) {
  const dispatchId = row.dispatchId ?? row.observedDispatchId;
  const session = normalizeSessionId(row.sessionId ?? row.observedSessionId);
  const committed = Date.parse(row.committedAt);
  const matches = new Map();
  for (const binding of bindings) {
    const target = binding.targetHost ?? binding.host;
    const boundSession = normalizeSessionId(binding.sessionId);
    if (dispatchId && binding.dispatchId && dispatchId !== binding.dispatchId) continue;
    if (session && boundSession && session !== boundSession) continue;
    let source;
    if (dispatchId && dispatchId === binding.dispatchId) source = 'dispatch_id';
    else if (session && session === boundSession) source = 'session_id';
    else if (binding.isIsolatedWorktree === true && target === remoteHost &&
      typeof binding.worktreePath === 'string' && (isAbsolute(binding.worktreePath) || win32.isAbsolute(binding.worktreePath)) &&
      ((row.isIsolatedWorktree === true && row.worktreePath === binding.worktreePath) ||
        row.observedWorktreePathHash === digest(binding.worktreePath).toString('hex'))) {
      const launched = Date.parse(binding.timestamp);
      if (launched >= committed - 86400e3 && launched <= committed + 300e3) source = 'isolated_worktree';
    }
    if (!source) continue;
    // Repeated rows for the same decision carry the same decision identity.
    matches.set(binding.decisionId || binding.bindingId || binding, { binding, source });
  }
  if (matches.size !== 1) return row;
  const { binding, source } = matches.values().next().value;
  if (row.decisionId && binding.decisionId !== row.decisionId) return row;
  const existing = row.provenanceStatus === 'governed'
    ? Object.fromEntries(Object.entries(row).filter(([, value]) => value != null))
    : {};
  return {
    ...row, ...binding, ...formatDecisionReason(binding, hostLabels), ...existing,
    commitSha: row.commitSha, projectId: row.projectId, committedAt: row.committedAt, host: row.host,
    provenanceStatus: 'governed', matchSource: source
  };
}

export const constituentLookupLimit = 2000;
const constituentFields = [
  'commitSha', 'projectId', 'committedAt', 'host', 'bindingId', 'placementHost', 'provenanceStatus', 'matchSource',
  'observedDispatchId', 'observedSessionId', 'observedWorktreePathHash', 'harness', 'model', 'modelId', 'effort',
  'decisionId', 'dispatchId', 'reasonCode', 'reasonText', 'reasonFactors', 'overrideUsed', 'overrideRequested',
  'callerActor', 'overrideReason', 'autoOffloaded', 'tier', 'origin', 'jevCalled', 'jevModel', 'jevTier', 'jevConfidence',
  'jevLatencyMs', 'jevCostUsd', 'downgradeReason', 'fallbackReason', 'redirectFrom', 'redirectReason'
];

export function collectorConstituentLookup(commits, activeShas) {
  const lookup = [];
  for (const [sha, row] of [...commits].reverse()) {
    if (activeShas.has(sha) || !isCommitSha(sha)) continue;
    // Keep the existing ledger evidence, without raw worktree paths or prompt fields.
    lookup.push(Object.fromEntries(constituentFields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]])));
    if (lookup.length >= constituentLookupLimit) break;
  }
  return lookup;
}

export function createEventStream(heartbeatData = () => ({}), { maxClients = 64 } = {}) {
  const clients = new Set();

  function drop(res) {
    clients.delete(res);
  }
  function write(res, message) {
    // A stalled reader can reconnect and get the current snapshot.
    if (res.writableLength > 1024 * 1024) {
      drop(res);
      res.destroy();
    } else if (!res.destroyed && !res.writableEnded) {
      res.write(message);
    } else {
      drop(res);
    }
  }
  const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  const publish = (event, data) => {
    if (!clients.size) return;
    const message = frame(event, data);
    for (const res of clients) write(res, message);
  };
  const heartbeat = setInterval(() => publish('heartbeat', { at: new Date().toISOString(), ...heartbeatData() }), 15000);
  heartbeat.unref?.();
  return {
    add(res, initialEvents) {
      if (clients.size >= maxClients) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Too many event stream clients' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no'
      });
      clients.add(res);
      res.on('close', () => drop(res));
      res.on('error', () => {
        drop(res);
        res.destroy();
      });
      for (const [name, data] of initialEvents) write(res, frame(name, data));
    },
    publish,
    close() {
      clearInterval(heartbeat);
      for (const res of clients) res.end();
      clients.clear();
    }
  };
}

const requestOptions = (key, signal, accept = 'application/json') => ({
  headers: { Authorization: 'Bearer ' + key, Accept: accept },
  redirect: 'error',
  signal
});
const endpoint = (remote, route) => remote.url.replace(/\/+$/, '') + '/api/collector/' + route;
class CollectorError extends Error {}
const connectionReasons = new Map([
  ['ECONNREFUSED', 'connection refused'], ['ECONNRESET', 'connection reset'], ['EHOSTUNREACH', 'host unreachable'],
  ['ENOTFOUND', 'host lookup failed'], ['UND_ERR_CONNECT_TIMEOUT', 'connection timed out']
]);

const checked = (response, contentType) => {
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!response.ok || type !== contentType) {
    void response.body?.cancel().catch(() => {});
    throw new CollectorError(!response.ok ? 'HTTP ' + response.status : 'unexpected content type');
  }
  return response;
};

async function *parseEvents(body) {
  let buffer = '';
  // Accept LF and CRLF framing and tolerate a delimiter spanning chunks.
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      const lines = buffer.slice(0, separator.index).split(/\r?\n/);
      buffer = buffer.slice(separator.index + separator[0].length);
      const type = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
      const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (type) yield { type, data };
    }
    if (buffer.length > 32 * 1024 * 1024) throw new CollectorError('event too large');
  }
}

export function validCollectorSnapshot(data) {
  return Number.isSafeInteger(data?.revision) && typeof data?.host === 'object' && data.host !== null &&
    Array.isArray(data.projects) && data.projects.every((p) => typeof p?.key === 'string' && typeof p.name === 'string' &&
      (p.recentShas === undefined || (Array.isArray(p.recentShas) && p.recentShas.length <= recentShaLimit &&
        p.recentShas.every((item) => commitSha40(item?.sha) && typeof item.committedAt === 'string' &&
          Number.isFinite(Date.parse(item.committedAt)))))) &&
    Array.isArray(data.commits) && data.commits.every((c) => typeof c?.projectKey === 'string' && isCommitSha(c.sha) &&
      typeof c.committedAt === 'string' && Array.isArray(c.branches) && typeof c.subject === 'string' &&
      (c.parents === undefined || (Array.isArray(c.parents) && c.parents.every(isCommitSha))) &&
      (c.mergeConstituentShas === undefined || (Array.isArray(c.mergeConstituentShas) && c.mergeConstituentShas.every(isCommitSha)))) &&
    Array.isArray(data.provenance) && data.provenance.every((row) =>
      typeof row?.projectKey === 'string' && isCommitSha(row.commitSha)) &&
    (data.constituentLookup === undefined || (Array.isArray(data.constituentLookup) &&
      data.constituentLookup.length <= constituentLookupLimit && data.constituentLookup.every((row) => isCommitSha(row?.commitSha)))) &&
    (data.launchDecisions === undefined || (Array.isArray(data.launchDecisions) &&
      data.launchDecisions.every((row) => typeof row?.dispatchId === 'string'))) &&
    (data.orcaFacts === undefined || validOrcaFacts(data.orcaFacts));
}

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
function validOrcaFacts(facts) {
  return object(facts) && object(facts.sessionModels) && Object.values(facts.sessionModels).every(object) &&
    object(facts.sessionDispatches) && Object.values(facts.sessionDispatches).every((list) =>
      Array.isArray(list) && list.every((row) => typeof row?.dispatchId === 'string')) &&
    object(facts.dispatchWorktrees) && Object.values(facts.dispatchWorktrees).every((row) =>
      object(row) && Array.isArray(row.repoKeys) && row.repoKeys.every((key) => typeof key === 'string') &&
      Array.isArray(row.reportedShas) && row.reportedShas.every((sha) => typeof sha === 'string' && /^[0-9a-f]{7,40}$/.test(sha)));
}

export function connectCollector(remote, onUpdate, { fetcher = fetch } = {}) {
  const controller = new AbortController();
  let snapshot;
  let online = false;
  let lastSeenAt = null;

  function update(data, acceptOlder = false) {
    if (!validCollectorSnapshot(data)) throw new CollectorError('invalid snapshot');
    if (controller.signal.aborted) return;
    if (acceptOlder || !snapshot || data.revision >= snapshot.revision) snapshot = data;
    online = true;
    lastSeenAt = new Date().toISOString();
    onUpdate();
  }

  const withTimeout = () => AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
  async function refresh(acceptOlder = false) {
    const response = checked(await fetcher(endpoint(remote, 'snapshot'), requestOptions(remote.key, withTimeout())), 'application/json');
    update(await response.json(), acceptOlder);
  }

  function reportFailure(route, error) {
    if (controller.signal.aborted) return;
    const host = remote.host.replaceAll(remote.key, '[redacted]');
    let reason = connectionReasons.get(error?.cause?.code) ?? 'connection failed';
    if (error instanceof CollectorError) reason = error.message;
    else if (error instanceof SyntaxError) reason = 'invalid JSON';
    else if (['AbortError', 'TimeoutError'].includes(error?.name)) reason = 'timed out';
    console.error(`Collector ${host} ${route}: ${reason}`);
  }

  async function run() {
    let backoff = 1000;
    while (!controller.signal.aborted) {
      const session = new AbortController();
      const signal = AbortSignal.any([controller.signal, session.signal]);
      let watchdog;
      const touch = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => session.abort(), 45000);
      };
      let route = 'snapshot';
      try {
        // Reconnecting starts a new revision sequence if the collector restarted.
        await refresh(true);
        route = 'events';
        touch();
        const response = checked(await fetcher(endpoint(remote, 'events'),
          requestOptions(remote.key, signal, 'text/event-stream')), 'text/event-stream');
        for await (const { type, data } of parseEvents(response.body)) {
          touch();
          backoff = 1000;
          if (type === 'snapshot') {
            const incoming = JSON.parse(data);
            if (!validCollectorSnapshot(incoming)) throw new CollectorError('invalid snapshot');
            if (incoming.revision > snapshot.revision && incoming.projects.some((project) => project.recentShas === undefined)) {
              // The activity window travels only in the authenticated snapshot response.
              await refresh();
            } else if (incoming.revision > snapshot.revision) {
              update(incoming);
            }
          }
          if (type === 'heartbeat') {
            lastSeenAt = new Date().toISOString();
            onUpdate();
          }
        }
        throw new CollectorError('stream ended');
      } catch (error) {
        reportFailure(route, error);
      } finally {
        clearTimeout(watchdog);
        session.abort();
      }
      if (controller.signal.aborted) break;
      // A collector can remain reachable even when its event stream is unavailable.
      let reachable = false;
      if (route === 'events') {
        try {
          await refresh();
          reachable = true;
        } catch (error) {
          reportFailure('snapshot', error);
        }
      }
      if (!reachable && online && !controller.signal.aborted) {
        online = false;
        onUpdate();
      }
      await delay(backoff, undefined, { signal: controller.signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 30000);
    }
  }
  void run();

  return {
    remote,
    get snapshot() { return snapshot; },
    get online() { return online; },
    get lastSeenAt() { return lastSeenAt; },
    refresh: () => refresh(),
    async getDetails(projectKey, sha) {
      const path = 'commit/' + encodeURIComponent(projectKey) + '/' + sha;
      const response = await fetcher(endpoint(remote, path), requestOptions(remote.key, withTimeout()));
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      return checked(response, 'application/json').json();
    },
    close() { controller.abort(); }
  };
}
