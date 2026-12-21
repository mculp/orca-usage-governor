import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runtimePaths } from '../core/config.mjs';
import { handleHashes } from '../core/fleet.mjs';
import { readLocalHealth } from '../core/health.mjs';
import { hostRef } from '../core/privacy.mjs';
import { capacity } from '../core/status.mjs';
import { compactProvenanceFile, indexOrcaProvenance, loadProvenanceLaunches, loadProvenanceStore, resolveCommitProvenance, rollupMergeProvenance } from '../provenance.js';
import { byRecency, commitsInWindow, commitSha40, day as DAY, getCommitDetails, hour as HOUR, indexCommitTimes, isCheckpointSubject,
  recentShaLimit, scanRepo, watchFeed } from './git-scanner.js';
import { githubSha } from './github-sync.js';
import { createOrcaDbReader } from './orca-db.js';
import { createPrMergeCache, parsePrNumber } from './pr-merges.js';
import { discoverProjects, githubProjectKey } from './projects.js';
import { fullFeed } from './public-filter.js';
import { collectorConstituentLookup, collectorOrcaFacts, joinRemoteProvenance, loadLaunchBindings } from './remote-collector.js';

const exec = promisify(execFile);
const emptyStore = () => ({ trackingStartedAt: null, commits: new Map() });
export const commitKey = ({ projectKey, sha }) => projectKey + ':' + (commitSha40(sha) ?? sha);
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

export function createLocalFeed(config, { env, now, onUpdate, collector, readHealth = readLocalHealth, readCapacity = capacity }) {
  const { dir } = runtimePaths({}, env);
  const readOrcaFacts = createOrcaDbReader({ env });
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
  let compactAt = -Infinity;
  let storeSig;
  let launchesSig;
  let bindingsSig;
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
        result = await scanRepo(repo.path, config.feed.maxCommitsPerRepo, scans.get(repo.path), now());
      } catch {
        continue;
      }
      nextScans.set(repo.path, result);
      if (!projects.has(repo.key)) {
        projects.set(repo.key, { key: repo.key, name: repo.name, displayName: repo.displayName,
          defaultBranch: result.defaultBranch, recentShas: [] });
      }
      projects.get(repo.key).recentShas.push(...result.recentShas);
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

    const fileSig = async (file) => {
      const info = await stat(join(dir, file)).catch(() => null);
      return info ? [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : '';
    };
    const [commitsInfo, metaInfo, decisionsInfo, bindingsInfo] = await Promise.all([
      stat(join(dir, 'commit-provenance.jsonl')).catch(() => null),
      fileSig('provenance-meta.json'),
      fileSig('decisions.jsonl'),
      fileSig('launch-bindings.jsonl')
    ]);
    const commitsInfoSig = commitsInfo ? [commitsInfo.ino, commitsInfo.size, commitsInfo.mtimeMs, commitsInfo.ctimeMs].join(':') : '';
    const nextStoreSig = commitsInfoSig + '|' + metaInfo;
    const nextLaunchesSig = decisionsInfo + '|' + bindingsInfo;
    const nextBindingsSig = bindingsInfo;
    if (now() >= compactAt && commitsInfo) {
      try {
        const compacted = compactProvenanceFile({ stateDir: dir, env, now });
        if (compacted?.compacted) storeSig = undefined;
      } catch {}
      compactAt = now() + 60 * 60_000;
    }
    if (nextStoreSig !== storeSig || forceDiscovery) {
      // A partially written tracking marker should not take the feed offline.
      try {
        store = loadProvenanceStore({ stateDir: dir, env });
        const afterSig = await fileSig('commit-provenance.jsonl');
        storeSig = afterSig + '|' + metaInfo;
      } catch {}
    }
    if (nextLaunchesSig !== launchesSig || forceDiscovery) {
      try {
        launchDecisions = loadProvenanceLaunches({ stateDir: dir, env });
        launchesSig = nextLaunchesSig;
      } catch {}
    }
    if (nextBindingsSig !== bindingsSig || forceDiscovery) {
      bindings = await loadLaunchBindings(join(dir, 'launch-bindings.jsonl'));
      bindingsSig = nextBindingsSig;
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
      projects: [...projects.values()].map(({ recentShas, ...project }) => ({ ...project,
        recentShas: [...indexCommitTimes(recentShas).values()].sort(byRecency).slice(0, collector ? recentShaLimit : Infinity)
      })),
      commits: ordered,
      provenance, orcaFacts, launchDecisions,
      ...(collector && { constituentLookup: collectorConstituentLookup(store.commits, new Set(provenance.map((row) => row.commitSha))) })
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
    get provenanceStore() { return store; },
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
  const constituents = a.mergeConstituentShas || b.mergeConstituentShas;
  return { ...a, parents: a.parents ?? b.parents, branches: [...new Set([...a.branches, ...b.branches])],
    isMain: a.isMain || b.isMain,
    ...(constituents && { mergeConstituentShas: [...new Set([...(a.mergeConstituentShas ?? []), ...(b.mergeConstituentShas ?? [])])] }) };
}

const provenanceOrder = ['not_recorded', 'manual', 'ungoverned_agent', 'governed'];
function provenanceRichness(provenance) {
  return ['decisionId', 'dispatchId', 'overrideReason', 'mergedPr'].filter((key) => provenance[key]).length +
    (provenance.contributors?.length ?? 0) + Number(Boolean(provenance.reasonText && !/^Not recorded — /.test(provenance.reasonText)));
}

function compareProvenance(a, b) {
  return provenanceOrder.indexOf(a.status) - provenanceOrder.indexOf(b.status) || provenanceRichness(a) - provenanceRichness(b);
}

function mergeCommit(a, b) {
  const winner = compareProvenance(a.provenance, b.provenance) >= 0 ? a : b;
  const content = a.originHost === 'github' && b.originHost !== 'github' ? b : a;
  return { ...mergeBranches(content, content === a ? b : a), diffstat: content.diffstat ?? (content === a ? b : a).diffstat,
    provenance: winner.provenance, originHost: winner.provenance.status === 'not_recorded' ? content.originHost : winner.originHost,
    sourceHosts: [...new Set([...a.sourceHosts, ...b.sourceHosts])] };
}

export function canonicalizeRenamedProjects(rawProjects, {
  repoAliases = {}, publicProjects = [], protectPublicProjects = false
} = {}) {
  const publicKeys = new Set(publicProjects);
  const owner = (key) => /^github:([a-z\d][a-z\d-]*)\/[a-z\d_.-]+$/.exec(key)?.[1];
  const groups = new Map();
  const keys = [...rawProjects.keys()].sort();
  const history = new Map(keys.map((key) => {
    const project = rawProjects.get(key);
    const times = indexCommitTimes([...project.commits, ...project.recentShas]);
    const latest = [...times.values()].sort((a, b) => byRecency(a, b) || a.sha.localeCompare(b.sha))[0];
    return [key, { times, latest, commitCount: project.commits.length }];
  }));
  for (const key of keys) groups.set(key, { key, members: [key] });

  function canMerge(left, right, explicit) {
    const leftOwner = owner(left);
    const rightOwner = owner(right);
    const leftCandidate = publicKeys.has(left);
    const rightCandidate = publicKeys.has(right);
    if ((leftCandidate && rightCandidate) || (protectPublicProjects && (leftCandidate || rightCandidate)) ||
        (leftOwner !== rightOwner && (!explicit || (leftOwner && rightOwner))) ||
        (!explicit && !leftOwner)) return false;
    const a = history.get(left);
    const b = history.get(right);
    const matches = (entry) => Date.parse(a.times.get(entry.sha)?.committedAt) === Date.parse(b.times.get(entry.sha)?.committedAt);
    if ([a.latest, b.latest].some((entry) => entry && matches(entry))) return true;
    const minimum = explicit || a.commitCount <= 2 || b.commitCount <= 2 ? 1 : 2;
    const smaller = a.times.size <= b.times.size ? a.times : b.times;
    let overlap = 0;
    for (const entry of smaller.values()) if (matches(entry) && ++overlap === minimum) return true;
    return false;
  }

  function merge(left, right, explicit) {
    const a = groups.get(left);
    const b = groups.get(right);
    if (!a || !b || a === b || !a.members.every((x) => b.members.every((y) => canMerge(x, y, explicit)))) return;
    const preferred = (key) => {
      const latest = history.get(key).latest;
      return [Number(publicKeys.has(key)), Number(explicit && key === b.key),
        Number(Boolean(rawProjects.get(key).local)), latest ? Date.parse(latest.committedAt) : -Infinity];
    };
    const aPriority = preferred(a.key);
    const order = preferred(b.key).map((value, i) => value - aPriority[i]).find(Boolean);
    const key = (order ?? (a.key < b.key ? -1 : 1)) > 0 ? b.key : a.key;
    const group = { key, members: [...a.members, ...b.members].sort() };
    for (const member of group.members) groups.set(member, group);
  }

  for (const key of keys) {
    if (Object.hasOwn(repoAliases, key)) merge(key, repoAliases[key], true);
  }
  for (const [i, key] of keys.entries()) {
    for (const other of keys.slice(i + 1)) merge(key, other, false);
  }

  return new Map([...new Set(groups.values())].map(({ key, members }) => {
    const canonical = rawProjects.get(key);
    const commits = new Map();
    const hosts = new Set();
    for (const member of [key, ...members.filter((member) => member !== key)]) {
      const bucket = rawProjects.get(member);
      for (const host of bucket.hosts) hosts.add(host);
      for (const commit of bucket.commits) {
        const sha = commitSha40(commit.sha);
        const id = sha ?? commitKey(commit);
        const prior = commits.get(id);
        commits.set(id, prior ? mergeCommit(prior, commit) : commit);
      }
    }
    return [key, { ...canonical, members, hosts: [...hosts],
      defaultBranch: canonical.defaultBranch ?? members.map((member) => rawProjects.get(member).defaultBranch).find(Boolean),
      recentShas: [...indexCommitTimes(members.flatMap((member) => rawProjects.get(member).recentShas)).values()],
      commits: [...commits.values()].map((commit) => ({ ...commit, sha: commitSha40(commit.sha) ?? commit.sha,
        projectKey: key, projectName: canonical.displayName ?? canonical.name })).sort(byRecency) }];
  }));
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

function activity(project, commits, recentShas, summarizer, now, summaryMode) {
  const sparkline7d = Array(7).fill(0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const starts = sparkline7d.map((_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() - 6 + i);
    return date.getTime();
  });
  for (const { committedAt } of recentShas) {
    const day = starts.findLastIndex((start) => Date.parse(committedAt) >= start);
    if (day >= 0) sparkline7d[day]++;
  }
  const week = commitsInWindow(commits, now, 7 * DAY);
  // Keep the SHA order stable across hosts even when commits share a timestamp or age out of the week.
  const summaryCommits = summaryMode === 'codex'
    ? commits.toSorted((a, b) => byRecency(a, b) || a.sha.localeCompare(b.sha))
    : (week.length ? week : commits.slice(0, 12));
  return {
    ...project,
    commits1h: commitsInWindow(recentShas, now, HOUR).length,
    commits24h: commitsInWindow(recentShas, now, DAY).length,
    commits7d: commitsInWindow(recentShas, now, 7 * DAY).length,
    commits30d: recentShas.length,
    lastCommitAt: [commits[0], ...recentShas].filter(Boolean).sort(byRecency)[0]?.committedAt ?? null,
    activeBranches: new Set(week.flatMap(({ branches }) => branches)).size,
    sparkline7d,
    harnessMix: harnessMix(commits),
    diffstat: Object.fromEntries(['files', 'insertions', 'deletions'].map((field) =>
      [field, commits.reduce((total, commit) => total + (commit.diffstat?.[field] ?? 0), 0)])),
    summary: summarizer.summarize(project.key, summaryCommits)
  };
}

function statsFor(commits, window, activeProjects24h, now, pairedPlacements, pairedOrigins) {
  const count = (status) => commits.filter(({ provenance }) => provenance.status === status).length;
  return {
    totalCommitsLoaded: commits.length,
    commits1h: commitsInWindow(window, now, HOUR).length,
    commits24h: commitsInWindow(window, now, DAY).length,
    commits7d: commitsInWindow(window, now, 7 * DAY).length,
    commits30d: window.length,
    activeProjects24h,
    governedCount: count('governed'), manualCount: count('manual'),
    ungovernedAgentCount: count('ungoverned_agent'), notRecordedCount: count('not_recorded'),
    overrideCount: commits.filter(({ provenance }) => (provenance.contributors ?? [provenance])
      .some((c) => c.status === 'governed' && c.overrideUsed === true)).length,
    offloadedCount: commits.filter(({ provenance, originHost }) => (provenance.contributors ?? [provenance])
      .some((c) => c.status === 'governed' && (c.autoOffloaded === true || pairedPlacements.has(c.placementHost) ||
        (!provenance.mergedPr && pairedOrigins.has(originHost))))).length,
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

export function createPrMergeQueue({ stateDir, env, now, execGh, onUpdate }) {
  const cache = createPrMergeCache({ stateDir, env, now, execGh });
  const controller = new AbortController();
  const pending = new Map();
  let worker;

  async function drain() {
    try {
      while (pending.size && !controller.signal.aborted) {
        const [key, commit] = pending.entries().next().value;
        const shas = await cache.resolve(commit, controller.signal);
        pending.delete(key);
        if (shas?.length && !controller.signal.aborted) onUpdate();
      }
    } finally {
      worker = undefined;
    }
  }

  return {
    get: cache.get,
    enqueue(commits) {
      if (controller.signal.aborted) return;
      for (const commit of commits.sort(byRecency)) {
        if (pending.size >= 60) break;
        if ((commit.originHost === 'github' || commit.parents?.length === 1) &&
            commit.provenance.status === 'not_recorded' && cache.needsLookup(commit)) {
          pending.set(commitKey(commit), commit);
        }
      }
      if (pending.size && !worker) worker = Promise.resolve().then(drain);
    },
    async awaitPendingPrLookups() { await worker; },
    close() { controller.abort(); pending.clear(); }
  };
}

export function knownGithubShas(local, bridges) {
  return new Set([local, ...bridges].flatMap(({ snapshot }) =>
    (snapshot?.commits ?? []).map(({ sha }) => githubSha(sha)).filter(Boolean)));
}

function selectTimeline(groups, { maxCommitsPerRepo, maxTotalCommits }) {
  const latest = [];
  const rest = [];
  // Reserve one timeline entry for each project before filling the remaining slots.
  for (const group of groups) {
    if (group.length) latest.push(group[0]);
    rest.push(...group.slice(1, maxCommitsPerRepo));
  }
  const remaining = Math.max(0, maxTotalCommits - latest.length);
  return [...latest, ...rest.sort(byRecency).slice(0, remaining)].sort(byRecency);
}

export function buildSnapshot(local, bridges, config, summarizer, now, prMerges, enqueueLookups = true, githubCommits = []) {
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
  const ledgers = [];
  const trackingStartedAt = sources.map((s) => s.snapshot?.trackingStartedAt).filter(Boolean).sort()[0] ?? null;
  for (const source of sources) {
    if (!source.snapshot) continue;
    const active = new Map(source.snapshot.provenance.map((row) => [entryKey(row), row]));
    const retained = source.id === 'local' ? local.provenanceStore?.commits :
      new Map((source.snapshot.constituentLookup ?? []).map((row) => [row.commitSha, row]));
    ledgers.push({ source, active, retained });
    for (const { key, name, displayName, defaultBranch, recentShas = [] } of source.snapshot.projects) {
      const p = projects.get(key) ?? { key, name, displayName, defaultBranch, hosts: [], recentShas: [] };
      if (!p.hosts.includes(source.label)) p.hosts.push(source.label);
      p.local ||= source.id === 'local';
      p.recentShas.push(...recentShas);
      p.defaultBranch ??= defaultBranch;
      projects.set(key, p);
    }
    for (const commit of source.snapshot.commits) {
      if (!projects.has(commit.projectKey) || isCheckpointSubject(commit.subject)) continue;
      const key = commitKey(commit);
      const prior = merged.get(key);
      const item = prior ?? { commit, sources: new Set() };
      if (prior) item.commit = mergeBranches(item.commit, commit);
      item.sources.add(source.label);
      merged.set(key, item);
    }
  }
  for (const commit of githubCommits) {
    if (merged.has(commitKey(commit))) continue;
    const { projectKey: key, projectName: name } = commit;
    if (!projects.has(key)) projects.set(key, { key, name, defaultBranch: 'main', hosts: ['github'], recentShas: [] });
    else if (!projects.get(key).hosts.includes('github')) projects.get(key).hosts.push('github');
    merged.set(commitKey(commit), { commit, sources: new Set(['github']) });
  }
  const grouped = new Map([...projects.keys()].map((key) => [key, []]));
  const projectShas = new Map([...projects.keys()].map((key) => [key, []]));
  for (const { commit } of merged.values()) projectShas.get(commit.projectKey).push(commit.sha);
  const orcaFacts = indexOrcaProvenance(sources.map((s) => ({ summary: s.snapshot?.orcaFacts, host: s.id })),
    sources.flatMap((s) => s.snapshot?.launchDecisions ?? []), now, projectShas);
  function recordsFor(commit) {
    const key = commitKey(commit);
    return ledgers.flatMap(({ source, active, retained }) => {
      const row = active.get(key) ?? retained?.get(commit.sha);
      const recordedProject = githubProjectKey(row?.projectId);
      return row && statuses.has(row.provenanceStatus) && (!recordedProject || recordedProject === commit.projectKey)
        ? [{ row, source }] : [];
    });
  }

  function resolveRecords(commit, records, verifiedConstituent = false) {
    const resolve = (row, source, facts = orcaFacts) => resolveCommitProvenance(commit, {
      trackingStartedAt, commits: row ? new Map([[commit.sha, row]]) : new Map()
    }, labels, {
      orcaFacts: facts, sourceHost: source?.id, verifiedConstituent,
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
    const record = candidates.sort((a, b) => compareProvenance(b.provenance, a.provenance))[0];
    const provenance = record?.provenance ?? resolve(null, null, records.length ? null : orcaFacts);
    return { provenance, originHost: record ? recordedOrigin(record.row, record.source, labels) : null };
  }

  const direct = new Map();
  for (const [key, { commit, sources: available }] of merged) {
    const { provenance, originHost } = resolveRecords(commit, recordsFor(commit));
    const sourceHosts = [...available];
    direct.set(key, { ...commit, sourceHosts, provenance,
      originHost: commit.originHost === 'github' ? 'github' :
        originHost ?? (provenance.status === 'not_recorded' ? sourceHosts[0] ?? null : null) });
  }

  const constituents = new Map();
  function resolveConstituent(projectKey, sha) {
    const commit = { projectKey, sha };
    const key = commitKey(commit);
    if (direct.has(key)) return direct.get(key).provenance;
    if (!constituents.has(key)) {
      constituents.set(key, resolveRecords(commit, recordsFor(commit), true).provenance);
    }
    return constituents.get(key);
  }

  for (const commit of direct.values()) {
    const project = projects.get(commit.projectKey);
    let { provenance } = commit;
    let shas;
    if (provenance.status === 'not_recorded') {
      if (commit.originHost === 'github') shas = prMerges?.get(commit);
      else if (commit.parents?.length >= 2) shas = commit.mergeConstituentShas;
      else if (commit.parents?.length === 1) shas = prMerges?.get(commit);
      if (shas?.length) provenance = rollupMergeProvenance(provenance, parsePrNumber(commit.subject), shas,
        (sha) => resolveConstituent(commit.projectKey, sha));
    }
    grouped.get(commit.projectKey).push({
      ...commit, projectName: project.displayName ?? project.name, provenance,
      ...(provenance.mergedPr && { mergeConstituentShas: shas })
    });
  }
  if (prMerges && enqueueLookups) prMerges.enqueue([...grouped.values()].flat());
  for (const [key, commits] of grouped) projects.get(key).commits = commits;
  const publicProjects = config.feed.remotePublish?.publicProjects ?? [];
  const publicKeys = new Set(publicProjects);
  const remote = config.feed.remotePublish;
  // A published key must never inherit commits or summaries from another repository.
  const canonical = canonicalizeRenamedProjects(projects, { repoAliases: config.feed.repoAliases, publicProjects,
    protectPublicProjects: remote?.enabled && (remote.publicSafe !== false || remote.verifyPublicVisibility) });
  const cards = [];
  const projectWindows = new Map();
  const distinct = new Map();
  const membersByProject = new Map();
  grouped.clear();
  for (const [key, { commits, recentShas, members, local: _local, ...project }] of canonical) {
    grouped.set(key, commits);
    membersByProject.set(key, members);
    const window = commitsInWindow(indexCommitTimes([...recentShas, ...commits]).values(), now, 30 * DAY);
    projectWindows.set(key, window);
    for (const item of window) {
      const prior = distinct.get(item.sha);
      if (!prior || (!publicKeys.has(prior.projectKey) && publicKeys.has(key))) distinct.set(item.sha, { ...item, projectKey: key });
    }
    cards.push(activity(project, commits, window, summarizer, now, config.feed.summarizer.mode));
  }
  const window = [...distinct.values()];
  const visible = selectTimeline(grouped.values(), config.feed);
  const snapshot = {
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
    projects: cards, commits: visible, stats: statsFor(visible, window, cards.filter((card) => card.commits24h > 0).length,
      now, pairedPlacements, pairedOrigins),
    [fullFeed]: { groups: grouped, projectWindows, membersByProject,
      aliasProjects: [...projects.values()].filter(({ key }) => !canonical.has(key))
        .map(({ key, name, displayName }) => ({ key, name, displayName })),
      selectTimeline: (groups) => selectTimeline(groups, config.feed) }
  };
  return Object.defineProperty(snapshot, 'distinctWindowCommits', { value: window });
}
