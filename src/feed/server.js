import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { normalizeConfig, runtimePaths } from '../core/config.mjs';
import { computeScorecard, readScorecardCache, sanitizeScorecardForCache, writeScorecardCache } from '../core/scorecard.mjs';
import { listStopwatch } from '../core/stopwatch.mjs';
import { buildAbReport, buildAllAbReports, enabledAbExperiments } from '../core/ab-test.mjs';
import { localCredentials } from '../core/privacy.mjs';
import { resolveCommitProvenance } from '../provenance.js';
import { isCommitSha } from './git-scanner.js';
import { createGithubSync } from './github-sync.js';
import { fullFeed } from './public-filter.js';
import { PublicVisibilityGate } from './public-visibility.js';
import { collectorAuth, connectCollector, createEventStream } from './remote-collector.js';
import { RemoteFeedPublisher } from './remote-publisher.js';
import { createSummarizer } from './summarizer.js';
import { buildSnapshot, commitKey, createLocalFeed, createPrMergeQueue, knownGithubShas } from './state.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']]
]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const collectorEventSnapshot = (snapshot) => ({ ...snapshot,
  projects: snapshot.projects.map(({ recentShas, ...project }) => project)
});

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function validHost(req, host) {
  try {
    const authority = new URL('http://' + req.headers.host);
    const target = authority.hostname.replace(/^\[|\]$/g, '');
    if (authority.username || authority.password || authority.pathname !== '/' || authority.search || authority.hash) return false;
    const bound = req.socket.localAddress?.replace(/^::ffff:/, '');
    return target === bound || target === host.toLowerCase() ||
      (target === 'localhost' && (bound === '127.0.0.1' || bound === '::1'));
  } catch {
    return false;
  }
}

function detailRoute(path, root) {
  const match = /^([^/]+)\/([^/]+)$/.exec(path.slice(root.length));
  if (!match || !isCommitSha(match[2])) return null;
  try {
    return { projectKey: decodeURIComponent(match[1]), sha: match[2] };
  } catch {
    return null;
  }
}

export async function startFeedServer(config = {}, {
  collector = false, env = process.env, now = Date.now, port, fetcher = fetch, readHealth, readCapacity, execGh, runCodex
} = {}) {
  config = normalizeConfig({ ...config, feed: config.feed ?? {} });
  const { feed } = config;
  const host = feed.host.replace(/^\[|\]$/g, '');
  const route = collector ? '/api/collector/' : '/api/';
  if (collector && !feed.collectorKey) throw new Error('Collector mode requires feed.collectorKey');
  const authenticate = collector ? collectorAuth(feed.collectorKey) : null;
  const events = createEventStream(() => ({ generatedAt: snapshot?.generatedAt }));
  const bridges = [];
  let snapshot;
  let indexed = new Map();
  let closed = false;
  let ready;
  let publisher;
  const publishSettings = feed.remotePublish;
  const githubSettings = feed.remoteGithubSync;
  const publishProjects = publishSettings?.enabled ? publishSettings.publicProjects : [];
  const visibility = collector ? null : new PublicVisibilityGate({
    ...publishSettings,
    publicProjects: [
      ...(publishSettings?.verifyPublicVisibility || githubSettings?.enabled !== false ? publishProjects : []),
      ...(githubSettings?.enabled !== false ? githubSettings?.repos ?? [] : [])
    ]
  }, { execGh, fetchImpl: fetcher, env, now });
  const stateDir = runtimePaths({}, env).dir;
  let localScorecard = collector ? null : readScorecardCache({ stateDir, env, now });
  let scorecardTimer = null;
  let scorecardInitTimer = null;
  let scorecardRefreshing = false;
  function refreshScorecard() {
    if (collector || closed || scorecardRefreshing) return;
    scorecardRefreshing = true;
    try {
      const hasRepos = Boolean(config.scorecard?.repos?.length || config.feed?.extraRepos?.length);
      const resolvedCommits = snapshot?.[fullFeed]?.groups
        ? [...snapshot[fullFeed].groups.values()].flat()
        : (snapshot?.commits ?? []);
      const collectorSources = [
        ...(local.snapshot ? [{ id: 'local', snapshot: local.snapshot }] : []),
        ...bridges.filter((bridge) => bridge.snapshot).map((bridge) => ({ id: bridge.id, snapshot: bridge.snapshot }))
      ];
      const orcaSources = collectorSources
        .filter((source) => source.snapshot?.orcaFacts)
        .map((source) => ({ summary: source.snapshot.orcaFacts, host: source.id }));
      const launchDecisions = collectorSources.flatMap((source) => source.snapshot?.launchDecisions ?? []);
      const extraProvenanceRows = collectorSources.flatMap((source) => source.snapshot?.provenance ?? []);
      const report = sanitizeScorecardForCache(
        computeScorecard({
          config,
          stateDir,
          env,
          now,
          resolvedCommits,
          ...(orcaSources.length ? { orcaSources, launchDecisions } : {}),
          ...(extraProvenanceRows.length ? { extraProvenanceRows } : {})
        })
      );
      if (report && (hasRepos || report.totalCommits > 0 || report.byTier.length > 0 || !localScorecard)) {
        localScorecard = report;
        if (hasRepos || report.totalCommits > 0 || report.byTier.length > 0) {
          writeScorecardCache(report, { stateDir, env });
        }
      }
    } catch {
      // Keep the last known local scorecard on transient errors.
    } finally {
      scorecardRefreshing = false;
    }
  }
  const prMerges = collector ? null : createPrMergeQueue({ stateDir, env, now, execGh, onUpdate: () => publish(false) });
  const summarizer = !collector && createSummarizer(feed.summarizer, {
    stateDir, env, now, onUpdate: publish, runCodex
  });
  const local = createLocalFeed(config, {
    env, now, collector, readHealth, readCapacity,
    onUpdate(changed) {
      if (collector && !changed) return;
      publish();
    }
  });
  const githubSync = collector ? null : createGithubSync(feed, {
    stateDir, env, now, execGh, visibilityGate: visibility,
    knownShas: () => knownGithubShas(local, bridges), onUpdate: publish
  });

  function publish(enqueueLookups = true) {
    if (closed || !local.snapshot) return;
    if (collector) {
      snapshot = local.snapshot;
      indexed = new Map(snapshot.commits.map((c) => [commitKey(c), c]));
      events.publish('snapshot', collectorEventSnapshot(snapshot));
      return;
    }
    const previous = snapshot;
    const time = now();
    snapshot = buildSnapshot(local, bridges, config, summarizer, time, prMerges, enqueueLookups, githubSync?.commits);
    const revision = Math.max(time, (previous?.revision ?? 0) + 1);
    snapshot.revision = revision;
    const priorIndex = indexed;
    indexed = new Map(snapshot.commits.map((c) => [commitKey(c), c]));
    publisher?.update(snapshot);
    if (!previous) return;
    const oldProjects = new Map(previous.projects.map((project) => [project.key, project]));
    const projects = new Map(snapshot.projects.map((project) => [project.key, project]));
    for (const [key, commit] of indexed) {
      const prior = priorIndex.get(key);
      if (!same(prior, commit)) {
        const event = prior && (prior.provenance.mergedPr || commit.provenance.mergedPr) ? 'commit_updated' : 'commit';
        events.publish(event, { commit, project: projects.get(commit.projectKey), stats: snapshot.stats, revision });
      }
    }
    for (const [key, project] of projects) {
      if (!same(oldProjects.get(key), project)) events.publish('project_updated', { project, stats: snapshot.stats, revision });
    }
    if (!same(previous.hosts, snapshot.hosts) || !same(previous.stats, snapshot.stats)) {
      events.publish('hosts_updated', { hosts: snapshot.hosts, stats: snapshot.stats, revision });
    }
    if (previous.trackingStartedAt !== snapshot.trackingStartedAt ||
        [...priorIndex.keys()].some((key) => !indexed.has(key)) ||
        [...oldProjects.keys()].some((key) => !projects.has(key))) {
      events.publish('connected', { trackingStartedAt: snapshot.trackingStartedAt, revision });
    }
  }

  async function details(projectKey, sha) {
    const key = commitKey({ projectKey, sha });
    const commit = indexed.get(key) ?? snapshot?.[fullFeed]?.groups.get(projectKey)?.find((item) => item.sha === sha);
    if (!commit) return null;
    const members = snapshot[fullFeed]?.membersByProject.get(projectKey) ?? [projectKey];
    const repoKeys = [projectKey, ...members.filter((key) => key !== projectKey)];
    let detail;
    for (const repoKey of repoKeys) {
      detail = await local.getDetails(repoKey, sha);
      if (detail) break;
    }
    if (!detail && !collector) {
      let unavailable = false;
      for (const bridge of bridges) {
        const remote = bridge.snapshot?.commits.find((item) => item.sha === sha && members.includes(item.projectKey));
        if (!remote) continue;
        try {
          detail = await bridge.getDetails(remote.projectKey, sha);
          if (detail) break;
        } catch {
          unavailable = true;
        }
      }
      if (!detail && githubSync && commit.originHost === 'github') return { ...commit, files: githubSync.getDetails(sha) ?? [] };
      if (!detail && unavailable) throw new Error('Remote commit details unavailable');
    }
    if (!detail) return null;
    if (collector) {
      const row = snapshot.provenance.find((r) => r.projectKey === projectKey && r.commitSha === sha);
      const provenance = resolveCommitProvenance(commit, {
        trackingStartedAt: snapshot.trackingStartedAt, commits: row ? new Map([[sha, row]]) : new Map()
      }, feed.hostLabels);
      return { ...commit, ...detail, provenance };
    }
    return { ...commit, files: detail.files, provenance: commit.provenance };
  }

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const path = req.url?.split('?')[0];
    if (req.method === 'GET' && path === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
      return res.end();
    }
    if (collector && !authenticate(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(res, 401, { error: 'Collector authorization required' });
    }
    if (!collector && !validHost(req, host)) return send(res, 403, { error: 'Unexpected host' });
    if (!collector && req.method === 'GET' && assets.has(path)) {
      const [asset, type] = assets.get(path);
      const body = await readFile(new URL('./ui/' + asset, import.meta.url));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    if (!path?.startsWith(route)) return send(res, 404, { error: 'Route not found' });

    if (!collector && path === route + 'refresh' && req.method === 'POST') {
      if ((req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
          req.headers['sec-fetch-site'] === 'cross-site') {
        return send(res, 403, { error: 'Refresh requires the feed origin' });
      }
      await ready;
      void githubSync?.refresh(true)?.catch(() => {});
      await Promise.all([local.refresh(true), ...bridges.map((bridge) => bridge.refresh().catch(() => {}))]);
      return send(res, 200, { generatedAt: snapshot.generatedAt });
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', !collector && path === route + 'refresh' ? 'POST' : 'GET');
      return send(res, 405, { error: 'Method not allowed' });
    }
    await ready;
    if (path === route + 'snapshot') {
      // Stopwatch and scorecard are local-only: they never enter the snapshot that the publisher sees.
      return send(
        res,
        200,
        collector
          ? snapshot
          : {
              ...snapshot,
              stopwatch: listStopwatch({ limit: 10, stateDir, env }),
              ...(localScorecard ? { scorecard: localScorecard } : {})
            }
      );
    }
    if (!collector && path === route + 'stopwatch') return send(res, 200, { stopwatch: listStopwatch({ limit: 10, stateDir, env }) });
    if (!collector && path === route + 'scorecard') return send(res, 200, { scorecard: localScorecard });
    if (!collector && path === route + 'ab') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const expId = reqUrl.searchParams.get('experiment') || undefined;
      const lane = reqUrl.searchParams.get('lane') || undefined;
      if (!expId && enabledAbExperiments(config.policy).length > 1) {
        return send(res, 200, {
          experiments: buildAllAbReports({ stateDir, env, config, scorecard: localScorecard, lane })
        });
      }
      return send(res, 200, buildAbReport({ stateDir, env, config, scorecard: localScorecard, experimentId: expId, lane }));
    }
    if (path === route + 'events') {
      const initial = [['connected', { trackingStartedAt: snapshot.trackingStartedAt, revision: snapshot.revision }]];
      if (collector) initial.push(['snapshot', collectorEventSnapshot(snapshot)]);
      return events.add(res, initial);
    }
    const root = route + 'commit/';
    if (path.startsWith(root)) {
      const key = detailRoute(path, root);
      const detail = key && await details(key.projectKey, key.sha);
      if (detail) return send(res, 200, detail);
    }
    return send(res, 404, { error: 'Route not found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else send(res, 503, { error: 'Feed data temporarily unavailable' });
    });
  });
  function stop() {
    if (closed) return;
    closed = true;
    if (scorecardInitTimer != null) clearTimeout(scorecardInitTimer);
    if (scorecardTimer != null) clearInterval(scorecardTimer);
    githubSync?.stop();
    publisher?.stop();
    visibility?.stop();
    events.close();
    local.close();
    prMerges?.close();
    summarizer?.close?.();
    for (const bridge of bridges) bridge.close();
  }

  try {
    server.listen(port ?? (collector ? feed.collectorPort : feed.port), host);
    await once(server, 'listening');
    ready = local.refresh(true);
    await ready;
    if (!collector) {
      for (const remote of feed.remoteCollectors) bridges.push(connectCollector(remote, publish, { fetcher }));
      publish();
      if (feed.remotePublish?.enabled) {
        publisher = new RemoteFeedPublisher(feed.remotePublish, {
          getCommitDetail: details,
          fetchImpl: fetcher,
          visibilityGate: visibility,
          now,
          internalHostNames: [hostname(), ...Object.keys(config.hosts).filter((id) => id !== 'local'),
            ...Object.entries(feed.hostLabels).filter(([id]) => id !== 'local').flat(), config.policy.defaultPairedHost],
          privateProjects: (config.policy.repoLocks ?? [])
            .flatMap((lock) => lock.matchRepos ?? [])
            .filter((value) => typeof value === 'string' && value.length >= 2 && value !== '/'),
          primaryHostNames: [feed.host, feed.hostLabels.local],
          sensitiveValues: [...localCredentials(env), feed.collectorKey, ...feed.remoteCollectors.map((remote) => remote.key)]
        });
        publisher.start(snapshot);
      }
      githubSync?.start();
      scorecardInitTimer = setTimeout(refreshScorecard, 0);
      scorecardInitTimer.unref?.();
      scorecardTimer = setInterval(refreshScorecard, 120_000);
      scorecardTimer.unref?.();
    }
  } catch (error) {
    stop();
    server.close();
    throw error;
  }
  server.on('close', stop);
  return {
    server,
    address: server.address(),
    awaitPendingPrLookups: () => prMerges?.awaitPendingPrLookups() ?? Promise.resolve(),
    async close() {
      stop();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
