import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { runtimePaths } from '../core/config.mjs';
import { readLocalHealth } from '../core/health.mjs';
import { loadProvenanceStore, resolveCommitProvenance } from '../provenance.js';
import { byRecency, getCommitDetails, scanRepo, watchFeed } from './git-scanner.js';
import { discoverProjects, githubProjectKey } from './projects.js';
import { joinRemoteProvenance, loadLaunchBindings } from './remote-collector.js';

const DAY = 86400e3;
const emptyStore = () => ({ trackingStartedAt: null, commits: new Map() });
export const commitKey = ({ projectKey, sha }) => projectKey + ':' + sha;
const statuses = new Set(['governed', 'manual', 'ungoverned_agent']);
const entryKey = ({ projectKey, commitSha }) => commitKey({ projectKey, sha: commitSha });

export function createLocalFeed(config, { env, now, onUpdate, readHealth = readLocalHealth }) {
  const { dir } = runtimePaths({}, env);
  let repos = [];
  let scans = new Map();
  let pathsByCommit = new Map();
  let store = emptyStore();
  let bindings = [];
  let snapshot;
  let serialized;
  let refreshAt = -Infinity;
  let healthAt = -Infinity;
  let provenanceSig;
  let health = {};
  let closed = false;
  let running;

  const watcher = watchFeed(() => { void refresh().catch(() => {}); }, config.feed.pollIntervalMs, dir);
  async function scan(forceDiscovery) {
    if (forceDiscovery || now() >= refreshAt) {
      repos = await discoverProjects(config, { env });
      refreshAt = now() + 30000;
      watcher.update(repos.flatMap(({ dirs }) => dirs));
    }
    const nextScans = new Map();
    const nextPaths = new Map();
    const projects = new Map();
    const commits = new Map();
    for (const repo of repos) {
      if (closed) return;
      let result;
      try {
        result = await scanRepo(repo.path, config.feed.maxCommitsPerRepo, scans.get(repo.path));
      } catch {
        continue;
      }
      nextScans.set(repo.path, result);
      if (!projects.has(repo.key)) {
        projects.set(repo.key, { key: repo.key, name: repo.name, displayName: repo.displayName, defaultBranch: result.defaultBranch });
      }
      for (const gitCommit of result.commits) {
        const commit = { ...gitCommit, projectKey: repo.key };
        const key = commitKey(commit);
        const prior = commits.get(key);
        commits.set(key, prior ? mergeBranches(prior, commit) : commit);
        const paths = nextPaths.get(key) ?? [];
        paths.push(repo);
        nextPaths.set(key, paths);
      }
    }

    const files = ['commit-provenance.jsonl', 'provenance-meta.json', 'launch-bindings.jsonl', 'decisions.jsonl'];
    const signature = (await Promise.all(files.map(async (file) => {
      const info = await stat(join(dir, file)).catch(() => null);
      return info ? [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : '';
    }))).join('|');
    if (signature !== provenanceSig || forceDiscovery) {
      // A partially written tracking marker should not take the feed offline.
      try {
        store = loadProvenanceStore({ stateDir: dir, env });
        provenanceSig = signature;
      } catch {}
      bindings = await loadLaunchBindings(join(dir, 'launch-bindings.jsonl'));
    }
    const byBindingId = new Map(bindings.filter((b) => b.bindingId).map((b) => [b.bindingId, b]));
    const provenance = [];
    const ordered = [...commits.values()].sort(byRecency);
    for (const commit of ordered) {
      const row = store.commits.get(commit.sha);
      if (!row || !statuses.has(row.provenanceStatus)) continue;
      const githubKey = githubProjectKey(row.projectId);
      if (githubKey && commit.projectKey !== githubKey) continue;
      const binding = row.bindingId ? byBindingId.get(row.bindingId) : null;
      provenance.push({
        ...row, projectKey: commit.projectKey,
        sessionId: row.sessionId ?? binding?.sessionId,
        worktreePath: row.worktreePath ?? binding?.worktreePath,
        isIsolatedWorktree: row.isIsolatedWorktree ?? binding?.isIsolatedWorktree
      });
    }
    if (now() >= healthAt) {
      health = readHealth();
      healthAt = now() + 15000;
    }
    scans = nextScans;
    pathsByCommit = nextPaths;
    if (closed) return;
    const data = {
      host: { ...publicHealth(health), id: 'local', label: config.feed.hostLabels.local ?? 'Local', online: true },
      trackingStartedAt: store.trackingStartedAt,
      projects: [...projects.values()],
      commits: ordered,
      provenance
    };
    const json = JSON.stringify(data);
    const changed = json !== serialized;
    if (changed) {
      serialized = json;
      const revision = Math.max(now(), (snapshot?.revision ?? 0) + 1);
      snapshot = { ...data, revision, generatedAt: new Date(now()).toISOString() };
    }
    onUpdate(changed);
  }

  function refresh(forceDiscovery = false) {
    if (closed) return Promise.resolve();
    if (running) return forceDiscovery ? running.then(() => refresh(true)) : running;
    running = scan(forceDiscovery).finally(() => { running = undefined; });
    return running;
  }

  return {
    get snapshot() { return snapshot; },
    get bindings() { return bindings; },
    refresh,
    async getDetails(projectKey, sha) {
      for (const repo of pathsByCommit.get(commitKey({ projectKey, sha })) ?? []) {
        const files = await getCommitDetails(repo.path, sha).catch(() => null);
        if (files) return { files };
      }
      return null;
    },
    close() { closed = true; watcher.close(); }
  };
}

function publicHealth(host) {
  const { platform, freeDiskGib, memoryFreePct, swapUsedGib, swapUsedPct, freeMemoryGib, totalMemoryGib } = host;
  return {
    platform, freeDiskGib, swapUsedGib, swapUsedPct,
    memoryFreePct: memoryFreePct ?? (totalMemoryGib > 0 ? freeMemoryGib / totalMemoryGib * 100 : null)
  };
}

function mergeBranches(a, b) {
  return { ...a, branches: [...new Set([...a.branches, ...b.branches])], isMain: a.isMain || b.isMain };
}

function harnessMix(commits) {
  const mix = new Map();
  for (const { provenance } of commits) {
    const key = provenance.status === 'governed' ? provenance.harness || 'other' : provenance.status;
    const label = provenance.harnessLabel ?? {
      manual: 'Owner / Manual', ungoverned_agent: 'Ungoverned Agent', not_recorded: 'Not Recorded'
    }[key] ?? key;
    const entry = mix.get(key) ?? { key, label, count: 0 };
    entry.count++;
    mix.set(key, entry);
  }
  return [...mix.values()];
}

function age(commits, since) {
  return commits.filter((commit) => Date.parse(commit.committedAt) >= since);
}

function activity(project, commits, summarizer, now) {
  const sparkline7d = Array(7).fill(0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const starts = sparkline7d.map((_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() - 6 + i);
    return date.getTime();
  });
  for (const { committedAt } of commits) {
    const day = starts.findLastIndex((start) => Date.parse(committedAt) >= start);
    if (day >= 0) sparkline7d[day]++;
  }
  const week = age(commits, now - DAY * 7);
  return {
    ...project,
    commits24h: age(week, now - DAY).length,
    commits7d: week.length,
    lastCommitAt: commits[0]?.committedAt ?? null,
    activeBranches: new Set(week.flatMap(({ branches }) => branches)).size,
    sparkline7d,
    harnessMix: harnessMix(commits),
    summary: summarizer.summarize(project.key, week.slice(0, 12))
  };
}

function statsFor(commits, now) {
  const today = age(commits, now - DAY);
  const count = (status) => commits.filter(({ provenance }) => provenance.status === status).length;
  return {
    totalCommitsLoaded: commits.length,
    commits24h: today.length,
    commits7d: age(commits, now - DAY * 7).length,
    activeProjects24h: new Set(today.map(({ projectKey }) => projectKey)).size,
    governedCount: count('governed'), manualCount: count('manual'),
    ungovernedAgentCount: count('ungoverned_agent'), notRecordedCount: count('not_recorded'),
    offloadedCount: commits.filter(({ provenance }) => provenance.status === 'governed' && provenance.autoOffloaded).length,
    harnessBreakdown: harnessMix(commits)
  };
}

function recordedOrigin(row, source, labels) {
  if (!row.host || row.host === 'local') return source.label;
  for (const [id, label] of Object.entries(labels)) {
    const ref = 'remote-' + createHash('sha256').update(id).digest('hex');
    if (row.host === id || row.host === ref) return label;
  }
  return null;
}

export function buildSnapshot(local, bridges, config, summarizer, now) {
  const remotes = bridges.map((bridge) => {
    const { host, label } = bridge.remote;
    return {
      id: host, label: label ?? config.feed.hostLabels[host] ?? host,
      online: bridge.online, lastSeenAt: bridge.lastSeenAt, snapshot: bridge.snapshot
    };
  });
  const sources = [
    { ...local.snapshot.host, snapshot: local.snapshot },
    ...remotes
  ];
  const labels = Object.fromEntries([...Object.entries(config.feed.hostLabels), ...sources.map((s) => [s.id, s.label])]);
  const projects = new Map();
  const merged = new Map();
  const trackingStartedAt = sources.map((s) => s.snapshot?.trackingStartedAt).filter(Boolean).sort()[0] ?? null;
  for (const source of sources) {
    if (!source.snapshot) continue;
    const records = new Map(source.snapshot.provenance.map((row) => [entryKey(row), row]));
    for (const { key, name, displayName, defaultBranch } of source.snapshot.projects) {
      const p = projects.get(key) ?? { key, name, displayName, defaultBranch, hosts: [] };
      if (!p.hosts.includes(source.label)) p.hosts.push(source.label);
      p.defaultBranch ??= defaultBranch;
      projects.set(key, p);
    }
    for (const commit of source.snapshot.commits) {
      if (!projects.has(commit.projectKey)) continue;
      const key = commitKey(commit);
      const prior = merged.get(key);
      const item = prior ?? { commit, sources: new Set(), records: [] };
      if (prior) item.commit = mergeBranches(item.commit, commit);
      item.sources.add(source.label);
      const raw = records.get(key);
      const recordedProject = githubProjectKey(raw?.projectId);
      if (raw && (!recordedProject || recordedProject === commit.projectKey)) {
        const row = source.id === 'local' ? raw : joinRemoteProvenance(raw, local.bindings, source.id, labels);
        if (statuses.has(row.provenanceStatus)) item.records.push({ row, source });
      }
      merged.set(key, item);
    }
  }
  const grouped = new Map([...projects.keys()].map((key) => [key, []]));
  for (const { commit, sources: available, records } of merged.values()) {
    const governed = records.filter(({ row }) => row.provenanceStatus === 'governed');
    const candidates = governed.length ? governed : records;
    // Multiple hosts can report a mirrored commit. A conflicting decision is
    // ambiguous, so only resolve records that agree on the decision identity.
    const first = candidates[0];
    const sameDecision = candidates.every(({ row }) => row === first.row ||
      (row.provenanceStatus === first.row.provenanceStatus &&
        (row.decisionId || row.bindingId) && (row.decisionId || row.bindingId) === (first.row.decisionId || first.row.bindingId)));
    const record = sameDecision ? first : null;
    const origins = new Set((record ? candidates : []).map(({ row, source }) => recordedOrigin(row, source, labels)).filter(Boolean));
    const project = projects.get(commit.projectKey);
    grouped.get(commit.projectKey).push({
      ...commit, projectName: project.displayName ?? project.name,
      sourceHosts: [...available], originHost: origins.size === 1 ? [...origins][0] : null,
      provenance: resolveCommitProvenance(commit, {
        trackingStartedAt,
        commits: record ? new Map([[commit.sha, record.row]]) : new Map()
      }, labels)
    });
  }
  const commits = [];
  const cards = [];
  for (const [key, group] of grouped) {
    const recent = group.sort(byRecency).slice(0, config.feed.maxCommitsPerRepo);
    commits.push(...recent);
    cards.push(activity(projects.get(key), recent, summarizer, now));
  }
  const visible = commits.sort(byRecency).slice(0, config.feed.maxTotalCommits);
  return {
    generatedAt: new Date(now).toISOString(),
    trackingStartedAt,
    hosts: sources.map(({ id, label, online, lastSeenAt, snapshot }) => ({
      ...publicHealth(snapshot?.host ?? {}), id, label, online,
      lastSeenAt: lastSeenAt ?? snapshot?.generatedAt ?? null
    })),
    projects: cards, commits: visible, stats: statsFor(visible, now)
  };
}
