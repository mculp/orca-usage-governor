export const config = { runtime: 'edge' };

const responseHeaders = {
  'Cache-Control': 'no-cache, no-store, no-transform',
  'X-Content-Type-Options': 'nosniff'
};
const error = (status, message, headers) =>
  Response.json({ error: message }, { status, headers: { ...responseHeaders, ...headers } });

function route(path) {
  if (path === 'snapshot' || path === 'events') return { path, method: 'GET' };
  if (path === 'refresh') return { path, method: 'POST' };
  if (/^commits\/[a-f\d]{7,64}$/i.test(path)) return { path, method: 'GET' };
  if (!path?.startsWith('projects/')) return null;
  try {
    const key = decodeURIComponent(path.slice('projects/'.length));
    if (!key || key.trim() !== key || /^\/|[%\\?#\p{Cc}]|(?:^|[/:])\.{1,2}(?:\/|$)/u.test(key)) return null;
    return { path: 'projects/' + encodeURIComponent(key), method: 'GET' };
  } catch {
    return null;
  }
}

export async function handleProxyRequest(request, env, fetchImpl = fetch) {
  const paths = new URL(request.url).searchParams.getAll('path');
  const target = paths.length === 1 && route(paths[0]);
  if (!target) return error(404, 'Route not found');
  if (request.method !== target.method) return error(405, 'Method not allowed', { Allow: target.method });
  if (!env.SWARM_HUB_URL || !env.SWARM_READ_KEY?.trim()) return error(503, 'Feed hub unavailable');
  let hub;
  try {
    hub = new URL(env.SWARM_HUB_URL);
    if (hub.protocol !== 'https:' || hub.username || hub.password || hub.search || hub.hash) {
      return error(503, 'Feed hub unavailable');
    }
  } catch {
    return error(503, 'Feed hub unavailable');
  }
  hub.pathname = hub.pathname.replace(/\/+$/, '') + '/api/' + target.path;

  try {
    const fetchOptions = {
      method: target.method,
      headers: { 'x-swarm-read-key': env.SWARM_READ_KEY },
      redirect: 'manual'
    };
    if (request?.signal) fetchOptions.signal = request.signal;
    const upstream = await fetchImpl(hub.toString(), fetchOptions);
    if (upstream.status >= 300 && upstream.status < 400) return error(502, 'Feed hub unavailable');
    const headers = new Headers(responseHeaders);
    const type = upstream.headers.get('Content-Type');
    if (type?.startsWith('text/event-stream')) {
      headers.set('Content-Type', 'text/event-stream; charset=utf-8');
      headers.set('X-Accel-Buffering', 'no');
    } else {
      headers.set('Content-Type', 'application/json; charset=utf-8');
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (err) {
    console.error('Feed hub proxy error:', err?.name, err?.message);
    return error(502, 'Feed hub unavailable');
  }
}

export default function handler(request) {
  return handleProxyRequest(request, {
    SWARM_HUB_URL: process.env.SWARM_HUB_URL,
    SWARM_READ_KEY: process.env.SWARM_READ_KEY
  });
}
