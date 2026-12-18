const encoder = new TextEncoder();
const shaPattern = /^[a-f0-9]{7,64}$/i;
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const eventTypes = new Set(['commit', 'commit_updated', 'project_updated', 'hosts_updated', 'snapshot']);
const emptySnapshot = { revision: 0, generatedAt: null, hosts: [], projects: [], commits: [], stats: null };
const keyOf = (item) => JSON.stringify([item?.projectKey, item?.sha]);
const normalizedSha = (item) => typeof item?.sha === 'string' ? item.sha.toLowerCase() : undefined;

function json(value, status = 200, extraHeaders) {
  return Response.json(value, { status, headers: { ...headers, ...extraHeaders } });
}
const error = (status, message, extra) => json({ error: message }, status, extra);

export async function keyMatches(actual, expected) {
  if (typeof expected !== 'string' || !expected.trim() || typeof actual !== 'string' || !actual) return false;
  const subtle = crypto.subtle;
  const [left, right] = await Promise.all([actual, expected].map((value) => subtle.digest('SHA-256', encoder.encode(value))));
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(left, right);
  // Workers use the native Web Crypto comparison. Tests under Node compare the fixed-size digests.
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}

function apiRoute(path) {
  switch (path) {
    case '/internal/publish': return { name: 'publish', method: 'POST' };
    case '/api/snapshot': return { name: 'snapshot', method: 'GET' };
    case '/api/refresh': return { name: 'refresh', method: 'POST' };
    case '/api/events': return { name: 'events', method: 'GET' };
  }
  const commit = /^\/api\/commits\/([^/]+)$/.exec(path)?.[1];
  if (shaPattern.test(commit ?? '')) return { name: 'commit', method: 'GET', key: commit.toLowerCase() };
  const project = /^\/api\/projects\/([^/]+)$/.exec(path)?.[1];
  if (project) {
    try {
      const key = decodeURIComponent(project);
      if (key && key.trim() === key && !/^\/|[%\\?#\p{Cc}]|(?:^|[/:])\.{1,2}(?:\/|$)/u.test(key)) {
        return { name: 'project', method: 'GET', key };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function authorizeHubRequest(request, env, serve) {
  const route = apiRoute(new URL(request.url).pathname);
  if (!route) return error(404, 'Route not found');
  const publish = route.name === 'publish';
  if (!await keyMatches(request.headers.get(publish ? 'x-swarm-publish-key' : 'x-swarm-read-key'),
    publish ? env.SWARM_PUBLISH_KEY : env.SWARM_READ_KEY)) return error(401, 'Unauthorized');
  if (request.method !== route.method) return error(405, 'Method not allowed', { Allow: route.method });
  return serve(request, route);
}

export function createSqliteStore(storage, { detailLimit = 500 } = {}) {
  const sql = storage.sql;
  sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS commit_details (sha TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, json TEXT NOT NULL)');
  const put = (key, value) => sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', key, value);
  return {
    read() {
      const meta = [...sql.exec("SELECT v FROM kv WHERE k = 'meta'")][0];
      if (!meta) return null;
      const chunks = [...sql.exec("SELECT v FROM kv WHERE k LIKE 'snapshot:%' ORDER BY k")];
      return { snapshot: JSON.parse(chunks.map((row) => row.v).join('')), ...JSON.parse(meta.v) };
    },
    detail(sha) {
      const row = [...sql.exec('SELECT json FROM commit_details WHERE sha = ?', sha)][0];
      return row ? JSON.parse(row.json) : null;
    },
    detailPrefix(prefix) {
      return [...sql.exec('SELECT json FROM commit_details WHERE substr(sha, 1, ?) = ?', prefix.length, prefix)]
        .map((row) => JSON.parse(row.json));
    },
    write({ snapshot, receivedAt, lastPublishedAt }, details, resetDetails) {
      storage.transactionSync(() => {
        const allowedShas = new Set((snapshot.commits ?? []).map(normalizedSha));
        const allowedProjects = new Set((snapshot.projects ?? []).map((item) => item?.key));
        allowedShas.delete(undefined);
        allowedProjects.delete(undefined);
        const allowed = (sha, detail) => allowedShas.has(sha) && allowedProjects.has(detail?.projectKey);
        if (resetDetails || allowedShas.size === 0) {
          sql.exec('DELETE FROM commit_details');
        } else {
          for (const row of [...sql.exec('SELECT sha, json FROM commit_details')]) {
            let detail;
            try { detail = JSON.parse(row.json); } catch { /* Purge malformed stored details. */ }
            if (!allowed(row.sha.toLowerCase(), detail)) sql.exec('DELETE FROM commit_details WHERE sha = ?', row.sha);
          }
        }
        sql.exec("DELETE FROM kv WHERE k LIKE 'snapshot:%'");
        // Stay below the SQLite row size limit even for a feed with large commit messages.
        const text = JSON.stringify(snapshot);
        const chunkSize = 250000;
        for (let offset = 0, index = 0; offset < text.length; index++) {
          let end = Math.min(offset + chunkSize, text.length);
          if (/[\uD800-\uDBFF]/.test(text[end - 1])) end++;
          put('snapshot:' + String(index).padStart(8, '0'), text.slice(offset, end));
          offset = end;
        }
        put('meta', JSON.stringify({ receivedAt, lastPublishedAt }));
        for (const detail of details.toReversed()) {
          const sha = normalizedSha(detail);
          if (!allowed(sha, detail)) continue;
          const value = JSON.stringify(detail);
          if (encoder.encode(value).byteLength > 1_900_000) continue;
          sql.exec('INSERT OR REPLACE INTO commit_details (sha, updated_at, json) VALUES (?, ?, ?)',
            sha, snapshot.revision, value);
        }
        sql.exec(`DELETE FROM commit_details WHERE sha IN (
          SELECT sha FROM commit_details ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )`, detailLimit);
      });
    }
  };
}

export function createFeedHub(store, {
  now = Date.now, timers = globalThis, staleAfterMs = 120000, heartbeatMs = 15000, maxStreamMs = 240000
} = {}) {
  let cached = store.read();
  const clients = new Set();
  const view = () => {
    const snapshot = cached?.snapshot ?? emptySnapshot;
    const hubStale = !cached || now() - cached.receivedAt > staleAfterMs;
    return {
      ...snapshot,
      hosts: hubStale ? snapshot.hosts.map((host) => ({ ...host, online: false })) : snapshot.hosts,
      hubStale,
      lastPublishedAt: cached?.lastPublishedAt ?? null
    };
  };

  function stream(signal) {
    let cleanup;
    const body = new ReadableStream({
      start(controller) {
        let interval, rotation;
        const send = (chunk) => {
          if (controller.desiredSize <= 0) return close();
          controller.enqueue(chunk);
        };
        cleanup = () => {
          if (!clients.delete(send)) return false;
          timers.clearInterval(interval);
          timers.clearTimeout(rotation);
          signal.removeEventListener('abort', close);
          return true;
        };
        const close = () => { if (cleanup()) controller.close(); };
        const heartbeat = () => {
          const { hubStale, lastPublishedAt, hosts } = view();
          send(frame('heartbeat', { hubStale, lastPublishedAt, hosts }));
        };
        clients.add(send);
        if (signal.aborted) return close();
        signal.addEventListener('abort', close, { once: true });
        send(encoder.encode('retry: 1500\n\n'));
        heartbeat();
        interval = timers.setInterval(heartbeat, heartbeatMs);
        rotation = timers.setTimeout(close, maxStreamMs);
      },
      cancel() { cleanup?.(); }
    }, { highWaterMark: 2_000_000, size: (chunk) => chunk.byteLength });
    return new Response(body, {
      headers: { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform', 'X-Accel-Buffering': 'no' }
    });
  }

  async function publish(request) {
    let batch;
    try { batch = await request.json(); } catch { return error(400, 'Invalid publish payload'); }
    const input = batch?.snapshot;
    if (!input || !Array.isArray(input.commits) || !Array.isArray(input.projects) || !Array.isArray(input.hosts) ||
        !Array.isArray(batch.events) || batch.events.length > 50 || !Array.isArray(batch.commitDetails)) {
      return error(400, 'Invalid publish payload');
    }
    const receivedAt = now();
    const revision = Math.max(receivedAt, (cached?.snapshot.revision ?? 0) + 1);
    const projects = new Map(input.projects.filter((item) => typeof item?.key === 'string')
      .map((item) => [item.key, item]));
    const snapshot = { ...input, revision, commits: input.commits.filter((item) =>
      shaPattern.test(item?.sha ?? '') && projects.has(item.projectKey)) };
    const commits = new Map(snapshot.commits.map((item) => [keyOf(item), item]));
    const details = batch.commitDetails.filter((item) => item && Array.isArray(item.files) &&
      commits.has(keyOf(item)) && typeof item.projectKey === 'string');
    const lastPublishedAt = new Date(receivedAt).toISOString();
    const wasStale = view().hubStale;
    const viewChanged = cached?.snapshot.publicView?.enabled !== snapshot.publicView?.enabled;
    const resetDetails = batch.resetDetails === true || viewChanged;
    const projectRemoved = cached?.snapshot.projects.some((item) => item && !projects.has(item.key));
    const retained = { snapshot, receivedAt, lastPublishedAt };
    store.write(retained, details, resetDetails);
    cached = retained;

    const meta = { revision, stats: snapshot.stats };
    const hostUpdate = snapshot.publicView?.enabled
      ? { hosts: snapshot.hosts, stats: snapshot.stats, swarmActivity: snapshot.swarmActivity, lastPublishedAt }
      : { ...meta, hosts: snapshot.hosts, lastPublishedAt };
    const batches = projectRemoved || (snapshot.publicView?.enabled && resetDetails) ? [{ type: 'snapshot' }] : batch.events;
    for (const event of batches) {
      if (!eventTypes.has(event?.type)) continue;
      const current = event.data;
      let data;
      switch (event.type) {
        case 'snapshot': data = view(); break;
        case 'hosts_updated': data = hostUpdate; break;
        case 'project_updated': {
          const project = projects.get(current?.project?.key);
          if (project) data = { ...meta, project };
          break;
        }
        default: {
          const commit = commits.get(keyOf(current?.commit));
          if (commit) data = { ...meta, commit, project: projects.get(commit.projectKey) };
        }
      }
      if (data && clients.size) {
        const chunk = frame(event.type, data);
        for (const send of clients) send(chunk);
      }
    }
    if (wasStale && !batches.some((event) => event?.type === 'snapshot' || event?.type === 'hosts_updated')) {
      const chunk = frame('hosts_updated', hostUpdate);
      for (const send of clients) send(chunk);
    }
    return json({ ok: true });
  }

  return {
    get clientCount() { return clients.size; },
    async fetch(request, route = apiRoute(new URL(request.url).pathname)) {
      const snapshot = cached?.snapshot ?? emptySnapshot;
      switch (route?.name) {
        case 'publish': return publish(request);
        case 'snapshot': return json(view());
        case 'refresh': return json({
          generatedAt: snapshot.generatedAt, lastPublishedAt: cached?.lastPublishedAt ?? null,
          swarmActivity: snapshot.swarmActivity
        });
        case 'events': return stream(request.signal);
        case 'project': {
          const project = snapshot.projects.find((item) => item.key === route.key);
          return project ? json(project) : error(404, 'Project not found');
        }
        case 'commit': {
          const projectKeys = new Set(snapshot.projects.map((item) => item.key));
          const visible = snapshot.commits.filter((item) => shaPattern.test(item?.sha ?? '') && projectKeys.has(item.projectKey));
          let item = visible.find((item) => item.sha.toLowerCase() === route.key);
          if (!item) {
            const matches = new Map(visible.filter((commit) => commit.sha.toLowerCase().startsWith(route.key))
              .map((commit) => [commit.sha.toLowerCase(), commit]));
            if (matches.size !== 1) return error(404, 'Commit not found');
            item = matches.values().next().value;
          }
          const sha = item.sha.toLowerCase();
          const detail = store.detail(sha);
          if (detail && (normalizedSha(detail) !== sha || !projectKeys.has(detail.projectKey))) {
            return error(404, 'Commit not found');
          }
          const files = detail?.projectKey === item.projectKey ? detail.files : item.files;
          return json({ ...item, files: (files ?? []).map((file) => typeof file === 'string' ? { path: file } : file) });
        }
        default: return error(404, 'Route not found');
      }
    }
  };
}

function frame(type, data) {
  return encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}
