import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runtimePaths } from '../core/config.mjs';
import { handleHashes } from '../core/fleet.mjs';
import { readLocalHealth } from '../core/health.mjs';
import { hostRef } from '../core/privacy.mjs';
import { capacity } from '../core/status.mjs';
import { indexOrcaProvenance, loadProvenanceLaunches, loadProvenanceStore, resolveCommitProvenance } from '../provenance.js';
import { byRecency, getCommitDetails, isCheckpointSubject, scanRepo, watchFeed } from './git-scanner.js';
import { createOrcaDbReader } from './orca-db.js';
import { discoverProjects, githubProjectKey } from './projects.js';
import { collectorOrcaFacts, joinRemoteProvenance, loadLaunchBindings } from './remote-collector.js';

const DAY = 86400e3;
const exec = promisify(execFile);
const emptyStore = () => ({ trackingStartedAt: null, commits: new Map() });
export const commitKey = ({ projectKey, sha }) => projectKey + ':' + sha;
const statuses = new Set(['governed', 'manual', 'ungoverned_agent']);
const entryKey = ({ projectKey, commitSha }) => commitKey({ projectKey, sha: commitSha });

async function projectSetups(env) {
  try {
    const { stdout } = await exec(env.ORCA_CLI_COMMAND || 'orca', [
      'project', 'setups', '--environment', 'local', '--json'
    ], { env, timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    const reply = JSON.parse(stdout);
    if (reply.ok !== false && Array.isArray(reply.result?.setups)) return reply.result.setups;
  } catch {}
  return [];
}

async function repositoryIdentities(repos, setups) {
  const byId = new Map();
  const entries = await Promise.all(setups.map(async (entry) => ({
    ...entry, path: typeof entry?.path === 'string' ? await realpath(entry.path).catch(() => null) : null
  })));
  for (const repo of repos) {
    const commonDir = repo.dirs.at(-1);
    const mainPath = basename(commonDir) === '.git' ? dirname(commonDir) : null;
    // Orca repository IDs are host-local. Resolve them against this host's verified Git inventory.
    const ids = new Set([repo.key, repo.key.split(/[:/]/).at(-1), mainPath && basename(mainPath)].filter(Boolean));
    for (const entry of entries) {
      if (entry.path && (entry.path === repo.path || entry.path === mainPath) && typeof entry.repoId === 'string') {
        ids.add(entry.repoId.replace(/^id:/, ''));
      }
    }
    for (const id of new Set([...ids, ...[...ids].flatMap(handleHashes)])) {
      const matches = byId.get(id) ?? [];
      matches.push({ ...repo, mainPath });
      byId.set(id, matches);
    }
  }
  return byId;
}

export function createLocalFeed(config, { env, now, onUpdate, readHealth = readLocalHealth, readCapacity = capacity }) {
  const { dir } = runtimePaths({}, env);
  const readOrcaFacts = createOrcaDbReader({ orcaDataDir: env.ORCA_DATA_DIR ?? env.ORCA_USER_DATA_PATH });
  let repos = [];
  let reposById = new Map();
  let lastOrcaFacts;
  let orcaFacts;
  let scans = new Map();
  let pathsByCommit = new Map();
  let store = emptyStore();
  let launchDecisions = [];
  let bindings = [];
  let snapshot;
  let serialized;
  let refreshAt = -Infinity;
  let healthAt = -Infinity;
  let capacityAt = -Infinity;
  let provenanceSig;
  let health = {};
  let fleetHosts = {};
  let closed = false;
  let running;

  const watcher = watchFeed(() => { void refresh().catch(() => {}); }, config.feed.pollIntervalMs, dir);
  async function scan(forceDiscovery) {
    if (forceDiscovery || now() >= refreshAt) {
      const setups = await projectSetups(env);
      repos = await discoverProjects(config, { env, setups });
      reposById = await repositoryIdentities(repos, setups);
      lastOrcaFacts = null;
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
      try {
        launchDecisions = loadProvenanceLaunches({ stateDir: dir, env });
      } catch {}
      bindings = await loadLaunchBindings(join(dir, 'launch-bindings.jsonl'));
    }
    const facts = await readOrcaFacts();
    if (facts !== lastOrcaFacts || [...nextScans].some(([path, result]) => scans.get(path) !== result)) {
      orcaFacts = await collectorOrcaFacts(facts, reposById);
      lastOrcaFacts = facts;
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
      health = readHealth() ?? {};
      healthAt = now() + 15000;
    }
    if (now() >= capacityAt) {
      try {
        const fleet = await readCapacity({ config, env, now, dryRun: true, readHealth: () => null, timeout: 2000 });
        fleetHosts = fleet?.hosts ?? {};
      } catch {
        fleetHosts = {};
      }
      capacityAt = now() + 30000;
    }
    scans = nextScans;
    pathsByCommit = nextPaths;
    if (closed) return;
    const data = {
      host: {
        ...publicHealth(health), id: 'local', label: config.feed.hostLabels.local ?? 'Local', online: true,
        workerSlots: publicSlots(fleetHosts.local?.available ? fleetHosts.local.workerSlots : null)
      },
      trackingStartedAt: store.trackingStartedAt,
      projects: [...projects.values()],
      commits: ordered,
      provenance, orcaFacts, launchDecisions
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
    get fleetHosts() { return fleetHosts; },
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

function publicSlots(slots) {
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!valid(slots?.active)) return null;
  return {
    active: slots.active,
    limit: valid(slots.limit) ? slots.limit : null,
    remaining: valid(slots.remaining) ? slots.remaining : null
  };
}

function mergeBranches(a, b) {
  return { ...a, branches: [...new Set([...a.branches, ...b.branches])], isMain: a.isMain || b.isMain };
}

function harnessMix(commits) {
  const mix = new Map();
  for (const { provenance } of commits) {
    const key = provenance.status === 'governed' ? provenance.harness || 'other' : provenance.status;
    const label = {
      manual: 'Owner / Manual', ungoverned_agent: 'Ungoverned Agent', not_recorded: 'Not Recorded'
    }[key] ?? provenance.harnessLabel ?? key;
    const entry = mix.get(key) ?? { key, label, count: 0 };
    entry.count++;
    mix.set(key, entry);
  }
  return [...mix.values()];
}

function age(commits, since) {
  return commits.filter((commit) => Date.parse(commit.committedAt) >= since);
}

function activity(project, commits, summarizer, now, summaryMode) {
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
  // Keep the SHA order stable across hosts even when commits share a timestamp or age out of the week.
  const summaryCommits = summaryMode === 'codex'
    ? commits.toSorted((a, b) => byRecency(a, b) || a.sha.localeCompare(b.sha))
    : (week.length ? week : commits.slice(0, 12));
  return {
    ...project,
    commits24h: age(week, now - DAY).length,
    commits7d: week.length,
    lastCommitAt: commits[0]?.committedAt ?? null,
    activeBranches: new Set(week.flatMap(({ branches }) => branches)).size,
    sparkline7d,
    harnessMix: harnessMix(commits),
    summary: summarizer.summarize(project.key, summaryCommits)
  };
}

function statsFor(commits, now, pairedPlacements, pairedOrigins) {
  const today = age(commits, now - DAY);
  const count = (status) => commits.filter(({ provenance }) => provenance.status === status).length;
  return {
    totalCommitsLoaded: commits.length,
    commits24h: today.length,
    commits7d: age(commits, now - DAY * 7).length,
    activeProjects24h: new Set(today.map(({ projectKey }) => projectKey)).size,
    governedCount: count('governed'), manualCount: count('manual'),
    ungovernedAgentCount: count('ungoverned_agent'), notRecordedCount: count('not_recorded'),
    offloadedCount: commits.filter(({ provenance, originHost }) => provenance.status === 'governed' &&
      (provenance.autoOffloaded === true || pairedPlacements.has(provenance.placementHost) || pairedOrigins.has(originHost))).length,
    harnessBreakdown: harnessMix(commits)
  };
}

function recordedOrigin(row, source, labels) {
  if (!row.host || row.host === 'local') return source.label;
  for (const [id, label] of Object.entries(labels)) {
    if (row.host === id || row.host === hostRef(id)) return label;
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
  const pairedIds = new Set([...Object.keys(labels), ...Object.keys(config.hosts), config.policy.defaultPairedHost]);
  pairedIds.delete(null);
  pairedIds.delete('local');
  const pairedPlacements = new Set([...pairedIds].map(hostRef));
  const pairedOrigins = new Set([...pairedIds].map((id) => labels[id] ?? id));
  pairedOrigins.delete(labels.local);
  pairedOrigins.delete('local');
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
      if (!projects.has(commit.projectKey) || isCheckpointSubject(commit.subject)) continue;
      const key = commitKey(commit);
      const prior = merged.get(key);
      const item = prior ?? { commit, sources: new Set(), records: [] };
      if (prior) item.commit = mergeBranches(item.commit, commit);
      item.sources.add(source.label);
      const raw = records.get(key);
      const recordedProject = githubProjectKey(raw?.projectId);
      if (raw && statuses.has(raw.provenanceStatus) && (!recordedProject || recordedProject === commit.projectKey)) {
        item.records.push({ row: raw, source });
      }
      merged.set(key, item);
    }
  }
  const grouped = new Map([...projects.keys()].map((key) => [key, []]));
  const projectShas = new Map([...projects.keys()].map((key) => [key, []]));
  for (const { commit } of merged.values()) projectShas.get(commit.projectKey).push(commit.sha);
  const orcaFacts = indexOrcaProvenance(sources.map((s) => ({ summary: s.snapshot?.orcaFacts, host: s.id })),
    sources.flatMap((s) => s.snapshot?.launchDecisions ?? []), now, projectShas);
  for (const { commit, sources: available, records } of merged.values()) {
    const resolve = (row, source, facts = orcaFacts) => resolveCommitProvenance(commit, {
      trackingStartedAt, commits: row ? new Map([[commit.sha, row]]) : new Map()
    }, labels, {
      orcaFacts: facts, sourceHost: source?.id,
      bindingFallback: source && ((raw) => joinRemoteProvenance(raw, local.bindings, source.id, labels))
    });
    const exact = records.filter(({ row }) => row.provenanceStatus === 'governed');
    const resolved = (exact.length ? exact : records).map(({ row, source }) => ({
      row, source, provenance: resolve(row, source)
    }));
    const priority = ['orca_session_dispatch', 'orca_worktree_dispatch'];
    const newMatch = exact.length ? null : priority.find((match) => resolved.some(({ provenance }) => provenance.matchSource === match));
    const governed = resolved.filter(({ provenance }) => provenance.status === 'governed' &&
      (!newMatch || provenance.matchSource === newMatch));
    const candidates = governed.length ? governed : resolved;
    // Multiple hosts can report a mirrored commit. A conflicting decision is
    // ambiguous, so only resolve records that agree on the decision identity.
    const first = candidates[0];
    const sameDecision = candidates.every((candidate) => candidate === first ||
      (candidate.provenance.status === first.provenance.status &&
        (candidate.provenance.decisionId || candidate.row.bindingId) &&
        (candidate.provenance.decisionId || candidate.row.bindingId) === (first.provenance.decisionId || first.row.bindingId)));
    const record = sameDecision ? first : null;
    const origins = new Set((record ? candidates : []).map(({ row, source }) => recordedOrigin(row, source, labels)).filter(Boolean));
    const project = projects.get(commit.projectKey);
    const sourceHosts = [...available];
    const provenance = record?.provenance ?? resolve(null, null, records.length ? null : orcaFacts);
    grouped.get(commit.projectKey).push({
      ...commit, projectName: project.displayName ?? project.name,
      sourceHosts, provenance,
      originHost: origins.size === 1 ? [...origins][0] :
        provenance.status === 'not_recorded' ? sourceHosts[0] ?? null : null
    });
  }
  const latest = [];
  const rest = [];
  const cards = [];
  // Reserve one timeline entry for each project before filling the remaining slots.
  for (const [key, group] of grouped) {
    group.sort(byRecency);
    if (group.length) latest.push(group[0]);
    rest.push(...group.slice(1, config.feed.maxCommitsPerRepo));
    cards.push(activity(projects.get(key), group, summarizer, now, config.feed.summarizer.mode));
  }
  const remaining = Math.max(0, config.feed.maxTotalCommits - latest.length);
  const visible = [...latest, ...rest.sort(byRecency).slice(0, remaining)].sort(byRecency);
  return {
    generatedAt: new Date(now).toISOString(),
    trackingStartedAt,
    hosts: sources.map(({ id, label, online, lastSeenAt, snapshot }) => {
      const fleetHost = local.fleetHosts?.[hostRef(id)];
      return {
        ...publicHealth(snapshot?.host ?? {}), id, label, online,
        lastSeenAt: lastSeenAt ?? snapshot?.generatedAt ?? null,
        workerSlots: publicSlots(fleetHost?.available ? fleetHost.workerSlots : online ? snapshot?.host.workerSlots : null)
      };
    }),
    projects: cards, commits: visible, stats: statsFor(visible, now, pairedPlacements, pairedOrigins)
  };
}
