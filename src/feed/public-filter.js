import { hostRef, redactSecrets } from '../core/privacy.mjs';
import { commitsInWindow, commitSha40, day, hour, indexCommitTimes } from './git-scanner.js';

const list = (value) => Array.isArray(value) ? value : [];
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hex = (value) => typeof value === 'string' && /^[\da-f]{7,64}$/i.test(value);
export const fullFeed = Symbol('fullFeed');
const provenanceText = ['status', 'harness', 'harnessLabel', 'model', 'modelId', 'effort', 'tier',
  'jevTier', 'callerActor', 'overrideReason', 'matchSource', 'reasonText'];
const internalFields = ['decisionId', 'dispatchId', 'callerSessionHash', 'sessionId', 'terminalHandle'];
const unsafeProjectKey = /^(?:\/|\s)|[%\\?#\p{Cc}]|(?:^|[/:])\.{1,2}(?:\/|$)/u;
const normalizeText = (value) => value.normalize('NFKC').replace(/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '');

function hostAliases({ hosts = [], internalHostNames = [], primaryHostNames = [] } = {}) {
  const aliases = new Map();
  const add = (value, id) => {
    if (typeof value !== 'string' || !value) return;
    aliases.set(value.toLowerCase(), id);
    const ref = hostRef(value);
    if (ref) aliases.set(ref.toLowerCase(), id);
  };
  for (const [index, value] of list(internalHostNames).entries()) add(value, index ? 'paired' : 'primary');
  for (const value of list(primaryHostNames)) add(value, 'primary');
  const hasLocal = list(hosts).some((host) => host?.id === 'local');
  for (const host of list(hosts)) {
    const id = host?.id === 'local' || (!hasLocal && host?.id === 'primary') ? 'primary' : 'paired';
    add(host?.id, id);
    add(host?.label, id);
  }
  for (const id of ['primary', 'paired']) if (!aliases.has(id)) aliases.set(id, id);
  aliases.set('local', 'primary');
  return aliases;
}

function pattern(values, flags, wholeWords = true) {
  const parts = [...values].filter(Boolean).sort((a, b) => b.length - a.length).map(escape);
  if (!parts.length) return null;
  return new RegExp(wholeWords ? `(?<![\\w-])(?:${parts.join('|')})(?![\\w-])` : parts.join('|'), flags);
}

function textScrubber(aliases, sensitive = [], knownSecrets = [], projectMentions) {
  const hosts = pattern([...aliases.keys()].filter((name) => name !== 'primary' && name !== 'paired'), 'gi');
  const secrets = [...new Set(knownSecrets.filter((value) => typeof value === 'string' && value.trim()))];
  const credentials = pattern(secrets.filter((value) => value.length >= 8), 'gi', false);
  const identifiers = pattern(new Set([...sensitive.filter((value) => typeof value === 'string'),
    ...secrets.filter((value) => value.length < 8)]), 'gi');
  return (value) => {
    if (typeof value !== 'string') return value;
    let result = normalizeText(value);
    if (projectMentions) result = result.replace(projectMentions, '[redacted]');
    if (credentials) result = result.replace(credentials, '[redacted]');
    if (identifiers) result = result.replace(identifiers, '[redacted]');
    return redactSecrets(result, null, { redactOpaque: false })
      .replace(/\b[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}\b/gi, '[redacted]')
      .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, (url) => {
        try {
          const parsed = new URL(url);
          return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? url : '[redacted]';
        } catch {
          return '[redacted]';
        }
      })
      .replace(/(["'\x60])(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?!\/))[^\r\n]*?\1/gi, '$1[redacted]$1')
      .replace(/(?:^|(?<=[\s"'\x60(=,:]))(?:[a-z]:[\\/]|\\\\|~[\\/]|\/(?!\/))[^\s"'\x60<>),;]+/gi, '[redacted]')
      .replace(hosts ?? /$^/g, (name) => `${aliases.get(name.toLowerCase())} host`)
      .replace(/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|127\.\d{1,3}|169\.254)\.\d{1,3}\.\d{1,3}\b/g, '[redacted]')
      .replace(/(?<![\da-f:])(?:::1|(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+)(?![\da-f:])/gi, '[redacted]')
      .replace(/\b[a-z\d-]+\.(?:lan|local|internal)\b/gi, '[redacted]')
      .replace(/\b(?:sk[-]|ghp[_]|github[_]pat[_]|xox[baprs][-]|AKIA)[\w-]+/gi, '[redacted]')
      .replace(/\b(?:decision|dispatch|session|terminal|binding|peer|task|ctx)[_:-][\w-]{5,}/gi, '[redacted]')
      .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '[redacted]');
  };
}

export function scrubPublicText(value, options = {}) {
  return textScrubber(hostAliases(options), [], list(options.sensitiveValues))(value);
}

function context(options, snapshot, extraCommits = []) {
  const hosts = list(snapshot?.hosts ?? options.hosts);
  const aliases = hostAliases({ ...options, hosts });
  const allowed = new Set(list(options.publicProjects).filter((key) =>
    typeof key === 'string' && key.trim() === key && key && !unsafeProjectKey.test(key)));
  const full = snapshot?.[fullFeed];
  const knownCommits = full ? [...full.groups.values()].flat() : list(snapshot?.commits);
  const privateNames = new Set();
  function addPrivateNames(key, ...labels) {
    if (allowed.has(key)) return;
    if (typeof key === 'string') {
      const slug = key.replace(/^\w+:/, '');
      labels.push(key, slug, slug.split('/').at(-1));
    }
    for (const label of labels) {
      if (typeof label === 'string' && label) privateNames.add(label.normalize('NFKC'));
    }
  }
  for (const item of [...list(snapshot?.projects), ...list(full?.aliasProjects)]) {
    if (item) addPrivateNames(item.key, item.name, item.displayName);
  }
  for (const key of list(options.candidateProjects)) addPrivateNames(key);
  for (const item of [...knownCommits, ...extraCommits]) {
    if (item) addPrivateNames(item.projectKey, item.projectName);
  }
  const privateIds = [...knownCommits, ...extraCommits].flatMap((commit) => {
    const provenance = commit?.provenance;
    return [provenance, ...list(provenance?.contributors)].flatMap((item) => internalFields.map((key) => item?.[key]));
  });
  const scrubText = textScrubber(aliases, privateIds, list(options.sensitiveValues));
  for (const key of allowed) {
    const name = key.replace(/^(?:github|local):/, '');
    if (scrubText(name) !== name) {
      allowed.delete(key);
      addPrivateNames(key);
    }
  }
  const names = [...privateNames].sort((a, b) => b.length - a.length).map(escape);
  const mention = names.length ? new RegExp(`(?<!\\w)(?:${names.join('|')})(?!\\w)`, 'gi') : null;
  const branch = pattern(privateNames, 'gi', false);
  const scrub = mention ? textScrubber(aliases, privateIds, list(options.sensitiveValues), mention) : scrubText;
  const hostId = (value) => typeof value === 'string'
    ? (value === 'github' ? value :
      aliases.get(value.toLowerCase()) ?? (/^remote-[\da-f]{64}$/i.test(value) ? 'paired' : null)) : null;
  const labels = options.publicHostLabels ?? {};
  const publicLabel = (host, id) => {
    const label = [id, host.id, host.label].map((key) => Object.hasOwn(labels, key) && labels[key])
      .find((value) => typeof value === 'string' && value);
    return scrub(label) || `${id} host`;
  };
  return { allowed, scrub, branch, hosts, hostId, publicLabel };
}

function fields(source, names, transform) {
  return Object.fromEntries(names.flatMap((key) => {
    const value = source?.[key];
    const result = value === null ? null : transform(value);
    return result === undefined ? [] : [[key, result]];
  }));
}
const textFields = (source, names, { scrub }) => fields(source, names, (value) => typeof value === 'string' ? scrub(value) : undefined);
const numbers = (source, names) => fields(source, names, (value) => Number.isFinite(value) ? value : undefined);
const booleans = (source, names) => fields(source, names, (value) => typeof value === 'boolean' ? value : undefined);
const texts = (value, { scrub }) => list(value).filter((item) => typeof item === 'string').map(scrub);
const hostIds = (values, { hostId }) => [...new Set(list(values).map(hostId).filter(Boolean))];

function provenance(source, ctx, includeContributors = true) {
  const out = {
    status: 'not_recorded',
    ...textFields(source, provenanceText, ctx),
    ...numbers(source, ['jevConfidence']),
    ...booleans(source, ['overrideUsed', 'autoOffloaded']),
    ...(typeof source?.jevTier === 'number' && numbers(source, ['jevTier'])),
    reasonFactors: texts(source?.reasonFactors, ctx),
    placement: ctx.hostId(source?.placementHost ?? source?.placement)
  };
  if (source?.mergedPr && typeof source.mergedPr === 'object') {
    out.mergedPr = {
      ...textFields(source.mergedPr, ['kind'], ctx),
      ...numbers(source.mergedPr, ['number', 'commitCount', 'attributedCount', 'unrecordedCount']),
      ...booleans(source.mergedPr, ['multiModel'])
    };
  }
  if (includeContributors && Array.isArray(source?.contributors)) {
    out.contributors = source.contributors.map((item) => provenance(item, ctx, false));
  }
  return out;
}

function publicPath(path, ctx) {
  if (typeof path !== 'string' || !path || /^[/\\~]|[:\p{Cc}\p{Cf}]/u.test(path) ||
      path.split(/[/\\]/).some((part) => part === '.' || part === '..')) return null;
  return ctx.scrub(path) === path ? path : null;
}

function commit(source, ctx) {
  if (!ctx.allowed.has(source?.projectKey) || !hex(source?.sha)) return null;
  return {
    projectKey: source.projectKey,
    sha: source.sha,
    ...(hex(source.shortSha) && { shortSha: source.shortSha }),
    ...textFields(source, ['subject', 'body', 'authorName', 'committedAt', 'projectName', 'summaryArea'], ctx),
    ...numbers(source, ['prNumber']),
    ...booleans(source, ['isMerge', 'isMain']),
    ...(Array.isArray(source.parents) && { parents: source.parents.filter(hex) }),
    ...(Array.isArray(source.mergeConstituentShas) && { mergeConstituentShas: source.mergeConstituentShas.filter(hex) }),
    branches: texts(list(source.branches).filter((name) => typeof name === 'string' &&
      !normalizeText(name).match(ctx.branch ?? /$^/)), ctx),
    originHost: ctx.hostId(source.originHost),
    sourceHosts: hostIds(source.sourceHosts, ctx),
    diffstat: numbers(source.diffstat, ['files', 'insertions', 'deletions']),
    provenance: provenance(source.provenance, ctx),
    files: list(source.files).flatMap((file) => {
      const path = publicPath(typeof file === 'string' ? file : file?.path, ctx);
      if (!path) return [];
      if (typeof file === 'string') return [path];
      return [{ path, ...textFields(file, ['status'], ctx), ...numbers(file, ['insertions', 'deletions']) }];
    })
  };
}

export function sanitizePublicCommit(source, options = {}) {
  return commit(source, context(options, options.snapshot, [source]));
}

export function sanitizePublicCommitDetail(source, options = {}) {
  return sanitizePublicCommit(source, options);
}

function publicHosts(ctx) {
  const hosts = new Map();
  for (const host of ctx.hosts) {
    const id = host?.id === 'local' ? 'primary' : ctx.hostId(host?.id);
    if (!id) continue;
    const previous = hosts.get(id);
    const lastSeenAt = typeof host.lastSeenAt === 'string' && Number.isFinite(Date.parse(host.lastSeenAt))
      ? ctx.scrub(host.lastSeenAt) : null;
    hosts.set(id, {
      id,
      label: previous?.label ?? ctx.publicLabel(host, id),
      online: Boolean(previous?.online || host.online === true),
      lastSeenAt: [lastSeenAt, previous?.lastSeenAt].filter(Boolean).sort().at(-1) ?? null
    });
  }
  return [...hosts.values()];
}

function project(source, ctx) {
  if (!ctx.allowed.has(source?.key)) return null;
  const summary = source.summary;
  return {
    key: source.key,
    ...textFields(source, ['name', 'displayName', 'defaultBranch', 'lastCommitAt'], ctx),
    ...numbers(source, ['commits1h', 'commits24h', 'commits7d', 'commits30d', 'activeBranches']),
    ...(source.diffstat && { diffstat: numbers(source.diffstat, ['files', 'insertions', 'deletions']) }),
    hosts: hostIds(source.hosts, ctx),
    sparkline7d: list(source.sparkline7d).filter(Number.isFinite),
    harnessMix: list(source.harnessMix).map((entry) => ({
      ...textFields(entry, ['key', 'label'], ctx), ...numbers(entry, ['count'])
    })),
    ...(summary && { summary: {
      ...textFields(summary, ['mode', 'text', 'model', 'updatedAt', 'staleReason'], ctx),
      ...booleans(summary, ['stale']),
      ...numbers(summary, ['commitCount', 'filesChanged', 'insertions', 'deletions']),
      highlights: texts(summary.highlights, ctx)
    } })
  };
}

function statsFor(commits, projects, swarmActivity) {
  const count = (status) => commits.filter((item) => item.provenance.status === status).length;
  const governed = (predicate) => commits.filter((item) => (item.provenance.contributors ?? [item.provenance])
    .some((entry) => entry.status === 'governed' && predicate(entry, item))).length;
  const harness = new Map();
  for (const { provenance: entry } of commits) {
    const status = entry.status ?? 'not_recorded';
    const key = status === 'governed' ? entry.harness || 'other' : status;
    const label = { manual: 'Owner / Manual', ungoverned_agent: 'Ungoverned Agent', not_recorded: 'Not Recorded' }[key]
      ?? entry.harnessLabel ?? key;
    if (!harness.has(key)) harness.set(key, { key, label, count: 0 });
    harness.get(key).count++;
  }
  return {
    totalCommitsLoaded: commits.length,
    commits1h: swarmActivity.publicCommits1h,
    commits24h: swarmActivity.publicCommits24h,
    commits7d: swarmActivity.publicCommits7d,
    commits30d: swarmActivity.publicCommits30d,
    activeProjects24h: projects.filter((item) => item.commits24h > 0).length,
    governedCount: count('governed'),
    manualCount: count('manual'),
    ungovernedAgentCount: count('ungoverned_agent'),
    notRecordedCount: count('not_recorded'),
    overrideCount: governed((entry) => entry.overrideUsed === true),
    offloadedCount: governed((entry, item) => entry.autoOffloaded === true || entry.placement === 'paired' ||
      (!item.provenance.mergedPr && item.originHost === 'paired')),
    harnessBreakdown: [...harness.values()]
  };
}

function swarmActivityFor(commits, publicShas, now) {
  let publicCommits1h = 0, privateCommits1h = 0;
  let publicCommits24h = 0, privateCommits24h = 0;
  let publicCommits7d = 0, privateCommits7d = 0;
  let publicCommits30d = 0, privateCommits30d = 0;
  let youngestPrivate = Infinity;
  for (const { sha, committedAt } of commits) {
    const elapsed = now - Date.parse(committedAt);
    if (publicShas.has(sha)) {
      publicCommits30d++;
      if (elapsed <= 7 * day) publicCommits7d++;
      if (elapsed <= day) publicCommits24h++;
      if (elapsed <= hour) publicCommits1h++;
    } else {
      privateCommits30d++;
      if (elapsed <= 7 * day) privateCommits7d++;
      if (elapsed <= day) privateCommits24h++;
      if (elapsed <= hour) privateCommits1h++;
      youngestPrivate = Math.min(youngestPrivate, elapsed);
    }
  }
  const minute = 60000;
  const privateActivityWindow = youngestPrivate <= 15 * minute ? 'active_15m'
    : youngestPrivate <= 60 * minute ? 'active_1h'
      : youngestPrivate <= 360 * minute ? 'active_6h'
        : youngestPrivate <= day ? 'active_24h' : 'quiet';
  return {
    publicCommits1h, privateCommits1h, totalCommits1h: publicCommits1h + privateCommits1h,
    publicCommits24h, privateCommits24h, totalCommits24h: publicCommits24h + privateCommits24h,
    publicCommits7d, privateCommits7d, totalCommits7d: publicCommits7d + privateCommits7d,
    publicCommits30d, privateCommits30d, totalCommits30d: publicCommits30d + privateCommits30d,
    privateActivityWindow, privateActiveRecently: privateActivityWindow === 'active_15m' || privateActivityWindow === 'active_1h'
  };
}

function windowActivity(snapshot, full, allowed, now) {
  const byProject = new Map();
  function add(key, entries) {
    const rows = byProject.get(key) ?? [];
    for (const item of entries) rows.push(item);
    byProject.set(key, rows);
  }
  for (const item of [...list(snapshot?.distinctWindowCommits), ...list(snapshot?.commits)]) {
    if (item) add(item.projectKey, [item]);
  }
  for (const [key, group] of full?.groups ?? []) add(key, group);
  for (const [key, window] of full?.projectWindows ?? []) add(key, window);

  const publicShas = new Set();
  const windows = new Map();
  const window = [];
  for (const [key, rows] of byProject) {
    const recent = commitsInWindow(indexCommitTimes(rows).values(), now, 30 * day);
    window.push(...recent);
    if (!allowed.has(key)) continue;
    windows.set(key, recent);
    for (const item of recent) publicShas.add(item.sha);
  }
  return { windows, swarmActivity: swarmActivityFor(indexCommitTimes(window).values(), publicShas, now) };
}

export function sanitizePublicSnapshot(snapshot, options = {}) {
  const ctx = context(options, snapshot);
  const full = snapshot?.[fullFeed];
  const publicTimeline = full
    ? full.selectTimeline([...full.groups].filter(([key]) => ctx.allowed.has(key)).map(([, group]) => group))
    : list(snapshot?.commits);
  const now = options.now ?? Date.parse(snapshot?.generatedAt);
  const { windows, swarmActivity } = windowActivity(snapshot, full, ctx.allowed, now);
  const commits = [];
  const seen = new Set();
  for (const item of publicTimeline) {
    const safe = commit(item, ctx);
    if (!safe) continue;
    const key = safe.projectKey + ':' + safe.sha.toLowerCase();
    if (!seen.has(key)) commits.push(safe);
    seen.add(key);
  }
  const unique = new Map();
  for (const item of commits) {
    const sha = commitSha40(item.sha) ?? item.sha;
    const rank = (value) => ['not_recorded', 'manual', 'ungoverned_agent', 'governed'].indexOf(value.provenance.status);
    if (!unique.has(sha) || rank(item) > rank(unique.get(sha))) unique.set(sha, item);
  }
  const projects = list(snapshot?.projects).map((item) => project(item, ctx)).filter(Boolean).map((card) => {
    const recent = windows.get(card.key) ?? [];
    return {
      ...card,
      commits1h: commitsInWindow(recent, now, hour).length,
      commits24h: commitsInWindow(recent, now, day).length,
      commits7d: commitsInWindow(recent, now, 7 * day).length,
      commits30d: recent.length
    };
  });
  return {
    ...textFields(snapshot, ['generatedAt', 'trackingStartedAt'], ctx),
    ...numbers(snapshot, ['revision']),
    hosts: publicHosts(ctx),
    projects,
    commits,
    stats: statsFor([...unique.values()], projects, swarmActivity),
    swarmActivity,
    publicView: { enabled: true, omittedFields: [
      'private_repositories', 'host_hardware_and_slots', 'internal_ids_and_paths', 'credentials_and_emails'
    ] }
  };
}

export function sanitizePublicEvent(event, options = {}) {
  const { type, data } = event ?? {};
  const allowed = list(options.publicProjects);
  for (const key of [event?.projectKey, data?.projectKey]) {
    if (key !== undefined && !allowed.includes(key)) return null;
  }
  const safe = options.publicSnapshot;
  if (type === 'snapshot') return { type, data: safe ?? sanitizePublicSnapshot(data, options) };
  if (safe) {
    const meta = { revision: safe.revision, stats: safe.stats };
    if (type === 'hosts_updated' || type === 'hosts') {
      return { type: 'hosts_updated', data: { hosts: safe.hosts, stats: safe.stats, swarmActivity: safe.swarmActivity,
        lastPublishedAt: options.lastPublishedAt } };
    }
    const card = safe.projects.find((item) => item.key === data?.project?.key);
    if (type === 'project_updated') return card ? { type, data: { ...meta, project: card } } : null;
    const item = safe.commits.find((item) => item.projectKey === data?.commit?.projectKey && item.sha === data?.commit?.sha);
    return item && (type === 'commit' || type === 'commit_updated')
      ? { type, data: { ...meta, commit: item, ...(card?.key === item.projectKey && { project: card }) } } : null;
  }
  const ctx = context({ ...options, hosts: data?.hosts ?? options.hosts }, options.snapshot, [data?.commit]);
  const meta = numbers(data, ['revision']);
  if (type === 'hosts_updated' || type === 'hosts') {
    return { type: 'hosts_updated', data: { ...meta, hosts: publicHosts({ ...ctx, hosts: list(data?.hosts) }) } };
  }
  const card = project(data?.project, ctx);
  if (type === 'project_updated') return card ? { type, data: { ...meta, project: card } } : null;
  if (type !== 'commit' && type !== 'commit_updated') return null;
  const item = commit(data?.commit, ctx);
  if (!item || (data.project && card?.key !== item.projectKey)) return null;
  return { type, data: { ...meta, commit: item, ...(card && { project: card }) } };
}
