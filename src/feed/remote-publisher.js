import { sanitizePublicCommitDetail, sanitizePublicEvent, sanitizePublicSnapshot } from './public-filter.js';
import { PublicVisibilityGate } from './public-visibility.js';

// Compute placement is local-only in every mode. The public-safe filter is an allowlist and
// never copies these fields; this covers a hub that publishes unfiltered rows.
const computeFields = new Set(['compute', 'computeLeases', 'computeStatus', 'hostEvaluations', 'processes']);
export function withoutCompute(value) {
  if (Array.isArray(value)) return value.map(withoutCompute);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !computeFields.has(key))
    .map(([key, entry]) => [key, withoutCompute(entry)]));
}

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
    getCommitDetail, internalHostNames, primaryHostNames, privateProjects, sensitiveValues, fetchImpl = fetch, now = Date.now,
    timers = globalThis, visibilityGate, execGh, env
  } = {}) {
    this.url = settings.url.replace(/\/+$/, '') + '/internal/publish';
    this.key = settings.key;
    const verify = settings.verifyPublicVisibility ?? (settings.publicSafe !== false);
    this.publicSafe = settings.publicSafe !== false || verify;
    this.projects = settings.publicProjects ?? [];
    this.projectKeys = new Set(this.projects.map((key) => key.toLowerCase()));
    this.ownsGate = verify && !visibilityGate;
    this.visibility = verify ? visibilityGate ?? new PublicVisibilityGate(settings, { execGh, env, fetchImpl, now, timers }) : null;
    this.visibilityVersion = 0;
    this.filterOptions = {
      candidateProjects: [...this.projects, ...(this.visibility?.projects ?? []), ...(privateProjects ?? [])],
      publicHostLabels: settings.publicHostLabels,
      internalHostNames, primaryHostNames, sensitiveValues: [settings.key, ...(sensitiveValues ?? [])]
    };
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
    this.unsubscribe = this.visibility?.subscribe((key) => {
      if (!this.projectKeys.has(key)) return;
      this.visibilityVersion++;
      if (this.requestTimer == null) this.running?.abort();
      this.nextPushAt = -Infinity;
      if (this.pushTimer != null) this.timers.clearTimeout(this.pushTimer);
      this.pushTimer = null;
      this.schedule();
    });
    if (this.visibility) {
      void this.visibility.start().then(() => {
        this.ready = true;
        this.schedule();
      });
    } else {
      this.ready = true;
      this.schedule();
    }
  }

  update(snapshot) {
    if (this.stopped) return;
    this.latest = snapshot;
    this.schedule();
  }

  schedule() {
    if (!this.ready || this.stopped || this.running || this.pushTimer != null || !this.latest) return;
    const delay = Math.max(0, this.nextPushAt - this.now());
    this.pushTimer = this.timers.setTimeout(() => {
      this.pushTimer = null;
      void this.push();
    }, delay);
    this.pushTimer?.unref?.();
  }

  async push() {
    if (!this.ready || this.running || this.stopped) return;
    const input = this.latest;
    const version = this.visibilityVersion;
    const heartbeat = this.heartbeat;
    this.heartbeat = false;
    const controller = new AbortController();
    this.running = controller;
    let cancelDetails;
    const canceled = new Promise((resolve) => { cancelDetails = () => resolve(null); });
    controller.signal.addEventListener('abort', cancelDetails, { once: true });
    try {
      const confirmedPublicProjects = this.projects.filter((key) => this.visibility?.isPublic(key));
      const options = { ...this.filterOptions, publicProjects: confirmedPublicProjects, snapshot: input, now: this.now() };
      // Light-Pole Stopwatch, Model Outcome Scorecard and repo policy locks and cooldowns are local-only, even when public-safe filtering is off.
      const { stopwatch: _localStopwatch, scorecard: _localScorecard, repoLocks: _localRepoLocks, cooldowns: _localCooldowns, ...publishable } = input;
      const snapshot = this.publicSafe ? sanitizePublicSnapshot(input, options) : withoutCompute(publishable);
      const resetDetails = !this.previous || version !== this.publishedVisibilityVersion;
      const urgent = Boolean(this.previous && resetDetails);
      const events = resetDetails ? [{ type: 'snapshot', data: snapshot }] : changes(this.previous, snapshot);
      if (!events.length && !heartbeat && !this.failures && !this.backfill) return;

      // Send revocations immediately, even when loading details from collectors is slow.
      const candidates = (urgent ? [] : snapshot.commits).filter((item) => resetDetails ||
        !equal(this.detailVersions.get(keyOf(item)), item))
        .slice(0, this.previous ? Infinity : 250);
      const versions = new Map();
      const commitDetails = [];
      for (let start = 0; this.details && start < candidates.length && !controller.signal.aborted; start += 8) {
        const pending = Promise.all(candidates.slice(start, start + 8).map(async (item) => {
          try {
            const raw = await this.details(item.projectKey, item.sha);
            if (raw?.projectKey !== item.projectKey || raw?.sha !== item.sha) return null;
            const detail = this.publicSafe ? sanitizePublicCommitDetail(raw, options) : withoutCompute(raw);
            if (detail) versions.set(keyOf(item), item);
            return detail;
          } catch {
            return null;
          }
        }));
        const batch = await Promise.race([pending, canceled]);
        if (!batch || version !== this.visibilityVersion) return;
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
        body: JSON.stringify({ snapshot, events: outboundEvents, commitDetails, publishedAt, resetDetails }),
        redirect: 'error',
        signal: controller.signal
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error('Remote publish failed');
      this.previous = snapshot;
      this.publishedVisibilityVersion = version;
      this.backfill = urgent && Boolean(this.details) && snapshot.commits.length > 0;
      if (resetDetails) this.detailVersions.clear();
      const retained = new Set(snapshot.commits.map(keyOf));
      for (const key of this.detailVersions.keys()) if (!retained.has(key)) this.detailVersions.delete(key);
      for (const [key, value] of versions) this.detailVersions.set(key, value);
      this.failures = 0;
      this.nextPushAt = this.now() + this.minPushIntervalMs;
    } catch {
      this.nextPushAt = this.now() + retryDelays[Math.min(this.failures++, retryDelays.length - 1)];
    } finally {
      controller.signal.removeEventListener('abort', cancelDetails);
      if (this.requestTimer != null) this.timers.clearTimeout(this.requestTimer);
      this.requestTimer = null;
      this.running = null;
      if (version !== this.visibilityVersion) this.nextPushAt = -Infinity;
      if (version !== this.visibilityVersion || this.latest !== input || this.heartbeat || this.failures || this.backfill) {
        this.schedule();
      }
    }
  }

  stop() {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.ownsGate) this.visibility.stop();
    this.running?.abort();
    if (this.requestTimer != null) this.timers.clearTimeout(this.requestTimer);
    if (this.pushTimer != null) this.timers.clearTimeout(this.pushTimer);
    if (this.heartbeatTimer != null) this.timers.clearInterval(this.heartbeatTimer);
  }
}
