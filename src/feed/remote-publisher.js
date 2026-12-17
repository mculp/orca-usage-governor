import { sanitizePublicCommitDetail, sanitizePublicEvent, sanitizePublicSnapshot } from './public-filter.js';

const retryDelays = [2000, 5000, 15000, 30000];
const keyOf = (commit) => JSON.stringify([commit.projectKey, commit.sha]);
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function changes(previous, snapshot) {
  const full = [{ type: 'snapshot', data: snapshot }];
  if (!previous || previous.trackingStartedAt !== snapshot.trackingStartedAt) return full;
  const commits = new Map(snapshot.commits.map((item) => [keyOf(item), item]));
  const projects = new Map(snapshot.projects.map((item) => [item.key, item]));
  if (previous.commits.some((item) => !commits.has(keyOf(item))) ||
      previous.projects.some((item) => !projects.has(item.key))) return full;

  const oldCommits = new Map(previous.commits.map((item) => [keyOf(item), item]));
  const oldProjects = new Map(previous.projects.map((item) => [item.key, item]));
  const result = [];
  const meta = { revision: snapshot.revision, stats: snapshot.stats };
  for (const [key, commit] of commits) {
    const prior = oldCommits.get(key);
    if (!equal(prior, commit)) {
      result.push({
        type: prior ? 'commit_updated' : 'commit',
        data: { ...meta, commit, project: projects.get(commit.projectKey) }
      });
    }
    if (result.length > 50) return full;
  }
  for (const [key, project] of projects) {
    if (!equal(oldProjects.get(key), project)) result.push({ type: 'project_updated', data: { ...meta, project } });
    if (result.length > 50) return full;
  }
  if (!equal(previous.hosts, snapshot.hosts) || !equal(previous.stats, snapshot.stats) ||
      !equal(previous.swarmActivity, snapshot.swarmActivity)) {
    result.push({ type: 'hosts_updated', data: { ...meta, hosts: snapshot.hosts } });
  }
  return result.length > 50 ? full : result;
}

export class RemoteFeedPublisher {
  constructor(settings, {
    getCommitDetail, internalHostNames, primaryHostNames, sensitiveValues, fetchImpl = fetch, now = Date.now,
    timers = globalThis
  } = {}) {
    this.url = settings.url.replace(/\/+$/, '') + '/internal/publish';
    this.key = settings.key;
    this.publicSafe = settings.publicSafe !== false;
    this.filterOptions = { publicProjects: settings.publicProjects, publicHostLabels: settings.publicHostLabels,
      internalHostNames, primaryHostNames, sensitiveValues: [settings.key, ...(sensitiveValues ?? [])] };
    this.heartbeatIntervalMs = settings.heartbeatIntervalMs ?? 30000;
    this.minPushIntervalMs = settings.minPushIntervalMs ?? 1000;
    this.fetch = fetchImpl;
    this.details = getCommitDetail;
    this.now = now;
    this.timers = timers;
    this.nextPushAt = -Infinity;
    this.failures = 0;
    this.detailVersions = new Map();
  }

  start(snapshot) {
    if (this.stopped || this.heartbeatTimer != null) return;
    this.heartbeatTimer = this.timers.setInterval(() => {
      this.heartbeat = true;
      this.schedule();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer?.unref?.();
    this.update(snapshot);
  }

  update(snapshot) {
    if (this.stopped) return;
    this.latest = snapshot;
    this.schedule();
  }

  schedule() {
    if (this.stopped || this.running || this.pushTimer != null || !this.latest) return;
    const delay = Math.max(0, this.nextPushAt - this.now());
    this.pushTimer = this.timers.setTimeout(() => {
      this.pushTimer = null;
      void this.push();
    }, delay);
    this.pushTimer?.unref?.();
  }

  async push() {
    if (this.running || this.stopped) return;
    const input = this.latest;
    const heartbeat = this.heartbeat;
    this.heartbeat = false;
    const controller = new AbortController();
    this.running = controller;
    try {
      const options = { ...this.filterOptions, snapshot: input, now: this.now() };
      const snapshot = this.publicSafe ? sanitizePublicSnapshot(input, options) : input;
      const events = changes(this.previous, snapshot);
      if (!events.length && !heartbeat && !this.failures) return;

      const candidates = snapshot.commits.filter((item) => !equal(this.detailVersions.get(keyOf(item)), item))
        .slice(0, this.previous ? Infinity : 250);
      const versions = new Map();
      const commitDetails = [];
      for (let start = 0; this.details && start < candidates.length && !controller.signal.aborted; start += 8) {
        const batch = await Promise.all(candidates.slice(start, start + 8).map(async (item) => {
          try {
            const raw = await this.details(item.projectKey, item.sha);
            if (raw?.projectKey !== item.projectKey || raw?.sha !== item.sha) return null;
            const detail = this.publicSafe ? sanitizePublicCommitDetail(raw, options) : raw;
            if (detail) versions.set(keyOf(item), item);
            return detail;
          } catch {
            return null;
          }
        }));
        commitDetails.push(...batch.filter(Boolean));
      }
      if (controller.signal.aborted) return;
      const publishedAt = new Date(this.now()).toISOString();
      // The delta is built from already filtered rows. Rebuild envelopes through the same filter.
      const outboundEvents = this.publicSafe ? events.map((event) =>
        sanitizePublicEvent(event, { ...options, publicSnapshot: snapshot, lastPublishedAt: publishedAt })).filter(Boolean) : events;
      this.requestTimer = this.timers.setTimeout(() => controller.abort(), 20000);
      this.requestTimer?.unref?.();
      const response = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-swarm-publish-key': this.key },
        body: JSON.stringify({ snapshot, events: outboundEvents, commitDetails, publishedAt }),
        redirect: 'error',
        signal: controller.signal
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error('Remote publish failed');
      this.previous = snapshot;
      const retained = new Set(snapshot.commits.map(keyOf));
      for (const key of this.detailVersions.keys()) if (!retained.has(key)) this.detailVersions.delete(key);
      for (const [key, value] of versions) this.detailVersions.set(key, value);
      this.failures = 0;
      this.nextPushAt = this.now() + this.minPushIntervalMs;
    } catch {
      this.nextPushAt = this.now() + retryDelays[Math.min(this.failures++, retryDelays.length - 1)];
    } finally {
      if (this.requestTimer != null) this.timers.clearTimeout(this.requestTimer);
      this.requestTimer = null;
      this.running = null;
      if (this.latest !== input || this.heartbeat || this.failures) this.schedule();
    }
  }

  stop() {
    this.stopped = true;
    this.running?.abort();
    if (this.requestTimer != null) this.timers.clearTimeout(this.requestTimer);
    if (this.pushTimer != null) this.timers.clearTimeout(this.pushTimer);
    if (this.heartbeatTimer != null) this.timers.clearInterval(this.heartbeatTimer);
  }
}
