import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { authorizeHubRequest, createFeedHub, createSqliteStore, keyMatches } from '../deploy/cloudflare-hub/src/hub-core.mjs';
import { normalizeConfig } from '../src/core/config.mjs';
import { hostRef } from '../src/core/privacy.mjs';
import { fullFeed, sanitizePublicCommit, sanitizePublicCommitDetail, sanitizePublicEvent, sanitizePublicSnapshot, scrubPublicText } from '../src/feed/public-filter.js';
import { RemoteFeedPublisher } from '../src/feed/remote-publisher.js';
import { startFeedServer } from '../src/feed/server.js';

const projectKey = 'github:example/ship';
const hiddenKey = 'github:example/closed';
const publicRepo = (full_name) => ({ full_name, private: false, visibility: 'public' });
const ghOk = (metadata) => ({ stdout: 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify(metadata) });
const execGh = async ([, path]) => ghOk(publicRepo(path.slice('repos/'.length)));
const anonymousRepo = (url) => url.startsWith('https://api.github.com/repos/')
  ? Response.json(publicRepo(url.split('/').slice(-2).join('/'))) : null;
const primaryHost = 'builder-echo.test';
const pairedHost = 'builder-delta.test';
const lan = [192, 168, 100, 200].join('.');
const path = ['','Users', 'fixture', 'Library', 'local.txt'].join('/');
const email = 'fixture@example.test';
const token = ['sk', 'fixture-token'].join('-');
const secret = 'fixture-custom-key';
const traceId = 'trace-fixture-identifier';
const date = '2026-01-03T05:05:00.000Z';
const shaFor = (i) => i.toString(16).padStart(7, '0') + 'f'.repeat(33);
const publicOptions = { publicProjects: [projectKey], internalHostNames: [primaryHost, pairedHost],
  publicHostLabels: { paired: 'Remote build' }, sensitiveValues: [secret] };

const message = [primaryHost, pairedHost, lan, path, email, token, secret, traceId].join(' · ');
const provenance = {
  status: 'governed', harness: 'codex', harnessLabel: 'Codex', model: 'sample-model', modelId: 'sample-model',
  effort: 'high', tier: 'green', jevTier: 2, jevConfidence: 0.86, overrideUsed: true,
  callerActor: 'release', overrideReason: message, autoOffloaded: true, matchSource: 'orca_session_dispatch',
  placementHost: hostRef(pairedHost), decisionId: traceId, dispatchId: 'dispatch_fixture', jevLatencyMs: 32,
  jevCostUsd: 2, jevModel: 'classifier', sessionId: 'session_fixture', terminalHandle: 'terminal_fixture',
  callerSessionHash: 'hash_fixture', reasonText: message, reasonFactors: [message]
};

const commit = (i, options = {}) => ({
  sha: shaFor(i), projectKey, committedAt: date, subject: 'Public change', files: ['src/app.js'],
  originHost: pairedHost, sourceHosts: [primaryHost, pairedHost], provenance, ...options
});
const project = {
  key: projectKey, name: 'Ship', hosts: [primaryHost, pairedHost], commits7d: 1,
  summary: { text: message, highlights: ['Public UI'], mode: 'codex', model: 'sample-model', commitCount: 1 }
};
const snapshot = (commits = [commit(1)], projects = [project]) => ({
  revision: Date.parse(date), generatedAt: date, trackingStartedAt: date,
  hosts: [
    { id: 'local', label: primaryHost, online: true, lastSeenAt: date, workerSlots: { active: 1, limit: 2 },
      platform: 'fixture', freeDiskGib: 32, swapUsedGib: 1, swapUsedPct: 12, memoryFreePct: 65 },
    { id: pairedHost, label: pairedHost, online: true, lastSeenAt: date }
  ],
  commits, projects, stats: { totalCommitsLoaded: 999, governedCount: 999 }
});
const privateCommit = commit(2, { projectKey: hiddenKey, subject: 'Hidden change' });
const privateProject = { key: hiddenKey, name: 'Closed', summary: { text: 'Hidden change' } };
const contaminated = commit(1, {
  body: message, authorEmail: email, repoPath: path, localPath: path, worktreePath: path,
  files: ['src/app.js', path, 'src/../hidden.js', `folder/${token}`],
  provenance: { ...provenance, contributors: [provenance, { status: 'manual', decisionId: traceId }],
    mergedPr: { number: 21, commitCount: 2, kind: 'github_pr', extra: path } }
});
const mixed = snapshot([contaminated, privateCommit], [project, privateProject]);

function assertPublic(data) {
  const serialized = JSON.stringify(data);
  for (const hidden of [hiddenKey, privateCommit.subject, primaryHost, pairedHost, lan, path, email, token, secret, traceId,
    'decisionId', 'dispatchId', 'jevCostUsd', 'jevLatencyMs', 'workerSlots', 'authorEmail', 'repoPath', 'worktreePath', 'localPath']) {
    assert.equal(serialized.includes(hidden), false, `unexpected field or value: ${hidden}`);
  }
}

test('public snapshots preserve model and summary attribution and recompute every aggregate from public commits', () => {
  const safe = sanitizePublicSnapshot(mixed, publicOptions);
  assertPublic(safe);
  assert.deepEqual(safe.projects.map((item) => item.key), [projectKey]);
  assert.deepEqual(safe.commits.map((item) => item.sha), [contaminated.sha]);
  assert.deepEqual(safe.stats, {
    totalCommitsLoaded: 1, commits1h: 1, commits24h: 1, commits7d: 1, commits30d: 1, activeProjects24h: 1, governedCount: 1,
    manualCount: 0, ungovernedAgentCount: 0, notRecordedCount: 0, overrideCount: 1, offloadedCount: 1,
    harnessBreakdown: [{ key: 'codex', label: 'Codex', count: 1 }]
  });
  assert.deepEqual(safe.hosts, [
    { id: 'primary', label: 'primary host', online: true, lastSeenAt: date },
    { id: 'paired', label: 'Remote build', online: true, lastSeenAt: date }
  ]);
  assert.deepEqual(safe.commits[0].sourceHosts, ['primary', 'paired']);
  assert.equal(safe.commits[0].originHost, 'paired');
  assert.deepEqual(safe.commits[0].files, ['src/app.js']);
  assert.equal(safe.commits[0].provenance.placement, 'paired');
  assert.equal(safe.commits[0].provenance.contributors[0].placement, 'paired');
  assert.equal(safe.commits[0].provenance.contributors[0].model, 'sample-model');
  assert.equal(safe.projects[0].summary.mode, 'codex');
  assert.equal(safe.publicView.enabled, true);
  assert.equal(safe.publicView.omittedFields.length, 4);
  assert.deepEqual(sanitizePublicSnapshot(mixed, publicOptions), safe);
});

test('absent or empty allowlists omit repositories, commits, details and their events', () => {
  for (const options of [{}, { publicProjects: [] }]) {
    const safe = sanitizePublicSnapshot(mixed, options);
    assert.deepEqual(safe.projects, []);
    assert.deepEqual(safe.commits, []);
    for (const value of Object.values(safe.stats)) assert.deepEqual(value, Array.isArray(value) ? [] : 0);
    assert.equal(sanitizePublicCommit(contaminated, options), null);
    assert.equal(sanitizePublicCommitDetail(contaminated, options), null);
    assert.equal(sanitizePublicEvent({ type: 'commit', data: { commit: contaminated } }, options), null);
    assert.equal(sanitizePublicEvent({ type: 'project_updated', data: { project } }, options), null);
  }
  assert.equal(sanitizePublicCommitDetail(privateCommit, publicOptions), null);
  assert.equal(sanitizePublicEvent({ type: 'commit_updated', data: { commit: privateCommit } }, publicOptions), null);
  assert.equal(sanitizePublicEvent({ type: 'project_updated', data: { project: privateProject } }, publicOptions), null);
});

test('swarm activity counts the full feed and exposes only commit counts and coarse private recency', () => {
  const now = Date.parse(date);
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
  const github = commit(1, { originHost: 'github', sourceHosts: ['github'] });
  const olderPublic = commit(3, { committedAt: ago(2 * 1440) });
  const monthPublic = commit(5, { committedAt: ago(20 * 1440) });
  const expiredPublic = commit(6, { committedAt: ago(30 * 1440 + 1) });
  const oldPrivate = { ...privateCommit, sha: shaFor(4), committedAt: ago(7 * 1440 + 1) };
  const expiredPrivate = { ...privateCommit, sha: shaFor(7), committedAt: ago(30 * 1440 + 1) };
  for (const [minutes, window, active] of [
    [15, 'active_15m', true], [16, 'active_1h', true], [60, 'active_1h', true],
    [61, 'active_6h', false], [360, 'active_6h', false], [361, 'active_24h', false],
    [1440, 'active_24h', false], [1441, 'quiet', false], [7 * 1440 + 1, 'quiet', false],
    [30 * 1440 + 1, 'quiet', false]
  ]) {
    const privateEntry = { ...privateCommit, committedAt: ago(minutes), authorName: 'Fixture-only author',
      diffstat: { files: 73842 }, files: ['closed/internal-fixture.js'] };
    const raw = snapshot([github], [project, privateProject]);
    raw[fullFeed] = {
      groups: new Map([
        [projectKey, [github, olderPublic, monthPublic, expiredPublic]],
        [hiddenKey, [privateEntry, oldPrivate, expiredPrivate]]
      ]),
      selectTimeline: (groups) => groups.flat().slice(0, 1)
    };
    const safe = sanitizePublicSnapshot(raw, publicOptions);
    const privateCommits1h = Number(minutes <= 60);
    const privateCommits24h = Number(minutes <= 1440);
    const privateCommits7d = Number(minutes <= 7 * 1440);
    const privateCommits30d = 1 + Number(minutes <= 30 * 1440);
    assert.deepEqual(safe.swarmActivity, {
      publicCommits1h: 1, privateCommits1h, totalCommits1h: 1 + privateCommits1h,
      publicCommits24h: 1, privateCommits24h, totalCommits24h: 1 + privateCommits24h,
      publicCommits7d: 2, privateCommits7d, totalCommits7d: 2 + privateCommits7d,
      publicCommits30d: 3, privateCommits30d, totalCommits30d: 3 + privateCommits30d,
      privateActivityWindow: window, privateActiveRecently: active
    });
    assert.deepEqual(safe.commits.map(({ originHost, sourceHosts }) => [originHost, sourceHosts]), [['github', ['github']]]);
    assert.equal(safe.projects.length, 1);
    assert.equal(safe.stats.activeProjects24h, 1);
    assertPublic(safe);
    const json = JSON.stringify(safe);
    for (const value of [privateEntry.sha, privateEntry.committedAt, privateEntry.authorName,
      privateEntry.files[0], '73842', 'Closed', 'privateProjectCount']) {
      assert.ok(!json.includes(value), `unexpected field or value: ${value}`);
    }
  }
});

test('public activity counts full distinct windows across renamed slugs and gives public membership precedence', () => {
  const now = Date.parse(date);
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
  const oldKey = 'github:example/old-repo';
  const newKey = 'github:example/new-repo';
  const otherPublic = 'github:example/another-public-repo';
  const publicRows = Array.from({ length: 70 }, (_, i) => commit(i + 1, { committedAt: ago(i + 2) }));
  const shared = publicRows.at(-1);
  const privateRecent = { sha: shaFor(81), committedAt: ago(17.5), projectKey: oldKey };
  const privateWeek = { sha: shaFor(82), committedAt: ago(10080), projectKey: oldKey };
  const raw = snapshot(publicRows.slice(0, 60), [project, { key: oldKey, name: 'old-repo' },
    { key: newKey, name: 'new-repo' }, { key: otherPublic, name: 'Another public repo' }]);
  Object.defineProperty(raw, 'distinctWindowCommits', { value: [
    ...publicRows.map(({ sha, committedAt, projectKey }) => ({ sha, committedAt, projectKey })),
    { sha: shared.sha.toUpperCase(), committedAt: shared.committedAt, projectKey: oldKey },
    { sha: shared.sha, committedAt: shared.committedAt, projectKey: otherPublic },
    privateRecent, privateWeek, { ...privateRecent, sha: privateRecent.sha.toUpperCase(), projectKey: newKey },
    { sha: 'abcdef0', committedAt: ago(1), projectKey: newKey },
    { sha: shaFor(83), committedAt: ago(10081), projectKey: newKey },
    { sha: shaFor(85), committedAt: ago(30 * 1440 + 1), projectKey: newKey },
    { sha: shaFor(84), committedAt: ago(-1), projectKey: newKey }
  ] });
  raw.commits.push({ ...publicRows[0], sha: publicRows[0].sha.toUpperCase() });
  const options = { ...publicOptions, publicProjects: [projectKey, otherPublic], now };
  const safe = sanitizePublicSnapshot(raw, options);
  assert.deepEqual(safe.swarmActivity, {
    publicCommits1h: 59, privateCommits1h: 1, totalCommits1h: 60,
    publicCommits24h: 70, privateCommits24h: 1, totalCommits24h: 71,
    publicCommits7d: 70, privateCommits7d: 2, totalCommits7d: 72,
    publicCommits30d: 70, privateCommits30d: 3, totalCommits30d: 73,
    privateActivityWindow: 'active_1h', privateActiveRecently: true
  });
  assert.equal(safe.commits.length, 60);
  assert.equal(safe.stats.totalCommitsLoaded, 60);
  assert.equal(safe.stats.commits1h, 59);
  assert.equal(safe.stats.commits24h, 70);
  assert.equal(safe.stats.commits7d, 70);
  assert.equal(safe.stats.commits30d, 70);
  assert.deepEqual(safe.projects.map(({ key, commits1h, commits24h, commits7d, commits30d }) =>
    [key, commits1h, commits24h, commits7d, commits30d]), [
    [projectKey, 59, 70, 70, 70], [otherPublic, 0, 1, 1, 1]
  ]);

  const event = sanitizePublicEvent({ type: 'snapshot', data: raw }, options);
  assert.deepEqual(event.data, safe);
  for (const value of ['distinctWindowCommits', 'recentShas', 'old-repo', 'new-repo', 'privateProjectCount',
    privateRecent.sha, privateRecent.committedAt, privateWeek.sha, privateWeek.committedAt]) {
    assert.ok(!JSON.stringify(event).includes(value), `unexpected field or value: ${value}`);
  }
});

test('public details and delta events scrub nested values and keep relative file stats', () => {
  const detail = sanitizePublicCommitDetail({ ...contaminated, files: [
    { path: 'src/app.js', status: 'M', insertions: 2, deletions: 1, localPath: path },
    { path: `C:\\${path}` }, { path }, { path: 'src/../../hidden' }
  ] }, publicOptions);
  assertPublic(detail);
  assert.deepEqual(detail.files, [{ path: 'src/app.js', status: 'M', insertions: 2, deletions: 1 }]);
  for (const event of [
    { type: 'project_updated', data: { project, stats: mixed.stats } },
    { type: 'commit', data: { commit: contaminated, project, stats: mixed.stats } },
    { type: 'hosts', data: { hosts: mixed.hosts, stats: mixed.stats } },
    { type: 'snapshot', data: mixed }
  ]) {
    const safe = sanitizePublicEvent(event, { ...publicOptions, snapshot: mixed });
    assertPublic(safe);
    assert.doesNotMatch(JSON.stringify(safe), /999/);
  }
  const secrets = [token, ['gh', 'p_fixture'].join(''), ['github', '_pat_fixture'].join(''),
    ['xox', 'b-fixture'].join(''), ['AK', 'IA', 'FIXTURE123456789'].join(''), email,
    [10, 2, 3, 4].join('.'), [172, 31, 3, 4].join('.'), [127, 0, 0, 1].join('.'), 'fd12::34',
    '"' + ['', 'home', 'fixture', 'with spaces', 'secret'].join('/') + '"'];
  const clean = scrubPublicText([primaryHost, pairedHost, ...secrets].join(' '), publicOptions);
  assert.match(clean, /^primary host paired host /);
  for (const value of secrets) assert.ok(!clean.includes(value));
});

test('feed config defaults to a disabled, fail-closed remote publisher and keeps configured keys intact', () => {
  const settings = normalizeConfig({ feed: { remotePublish: {} } }).feed.remotePublish;
  assert.deepEqual(settings, { enabled: false, publicSafe: true, publicProjects: [], publicHostLabels: {},
    heartbeatIntervalMs: 30000, minPushIntervalMs: 1000, verifyPublicVisibility: true,
    visibilityCheckIntervalMs: 60000, anonymousVerifyIntervalMs: 600000 });
  assert.equal(normalizeConfig({ feed: { remotePublish: { publicSafe: false } } })
    .feed.remotePublish.verifyPublicVisibility, false);
  for (const settings of [{ verifyPublicVisibility: 'true' }, { visibilityCheckIntervalMs: 0 }, { anonymousVerifyIntervalMs: 1.5 }]) {
    assert.throws(() => normalizeConfig({ feed: { remotePublish: settings } }), /Invalid governor configuration/);
  }
  assert.equal(normalizeConfig({ feed: { remotePublish: {
    enabled: true, url: 'https://hub.example.test', key: secret, publicProjects: [projectKey]
  } } }).feed.remotePublish.key, secret);
  assert.throws(() => normalizeConfig({ feed: { remotePublish: { enabled: true } } }), /Invalid governor configuration/);
  assert.throws(() => normalizeConfig({ feed: { remotePublish: { publicProjects: projectKey } } }), /Invalid governor configuration/);
});

class TestClock {
  time = Date.parse(date);
  id = 0;
  tasks = new Map();
  now = () => this.time;
  add(callback, delay, repeat) {
    const id = ++this.id;
    this.tasks.set(id, { callback, time: this.time + delay, repeat });
    return id;
  }
  setTimeout = (callback, delay) => this.add(callback, delay, 0);
  setInterval = (callback, delay) => this.add(callback, delay, delay);
  clearTimeout = (id) => this.tasks.delete(id);
  clearInterval = this.clearTimeout;
  async tick(ms) {
    const end = this.time + ms;
    await new Promise((resolve) => setImmediate(resolve));
    for (;;) {
      const next = [...this.tasks].sort((a, b) => a[1].time - b[1].time)[0];
      if (!next || next[1].time > end) break;
      const [id, task] = next;
      this.time = task.time;
      if (task.repeat) task.time += task.repeat;
      else this.tasks.delete(id);
      task.callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.time = end;
  }
}

test('publisher gates the first snapshot and purges a revoked project while a detail lookup is still running', async (t) => {
  const clock = new TestClock();
  const newlyPrivate = 'github:example/newly-private-repo';
  const mention = 'example/newly-private-repo';
  const hidden = commit(2, { projectKey: newlyPrivate });
  const sibling = commit(1, { subject: 'Sync ' + mention, body: 'See NEWLY-PRIVATE-REPO',
    branches: ['main', 'feature/newly-private-repo-fix'],
    provenance: { ...provenance, reasonText: mention, overrideReason: 'newly-private-repo' } });
  const input = snapshot([sibling, hidden, hidden], [
    { ...project, summary: { text: mention, highlights: ['newly-private-repo'] } },
    { key: newlyPrivate, name: 'Newly Private Repo' }
  ]);
  let ghPrivate = false;
  let releaseInitial;
  const initial = new Promise((resolve) => { releaseInitial = resolve; });
  let status = 200;
  let blockDetails = false;
  const sent = [];
  const publisher = new RemoteFeedPublisher({
    ...publicOptions, publicProjects: [projectKey, newlyPrivate, 'local:fixture'],
    url: hubUrl, key: secret, visibilityCheckIntervalMs: 1000, minPushIntervalMs: 500
  }, {
    now: clock.now, timers: clock,
    execGh: async ([, path]) => path.endsWith(mention)
      ? ghOk({ ...publicRepo(mention), private: ghPrivate })
      : execGh(['api', path]),
    getCommitDetail: async (key, sha) => {
      if (blockDetails) return new Promise(() => {});
      return input.commits.find((item) => item.projectKey === key && item.sha === sha);
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/' + mention)) {
        await initial;
        if (status !== 200) return new Response(null, { status });
      }
      const repo = anonymousRepo(url);
      if (repo) return repo;
      sent.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    }
  });
  t.after(() => publisher.stop());
  publisher.start(input);
  await clock.tick(0);
  assert.deepEqual(sent, []);
  releaseInitial();
  await new Promise((resolve) => setImmediate(resolve));
  await clock.tick(0);
  assert.deepEqual(sent[0].snapshot.projects.map(({ key }) => key), [projectKey, newlyPrivate]);
  assert.equal(sent[0].commitDetails.length, 2);

  blockDetails = true;
  publisher.update({ ...input, commits: [{ ...sibling, subject: mention + ' update' }, hidden, hidden] });
  await clock.tick(999);
  assert.equal(sent.length, 1);
  ghPrivate = true;
  await clock.tick(1);
  const purge = sent[1];
  assert.deepEqual(purge.snapshot.projects.map(({ key }) => key), [projectKey]);
  assert.equal(purge.snapshot.swarmActivity.privateCommits24h, 1);
  assert.equal(purge.snapshot.swarmActivity.privateCommits7d, 1);
  assert.equal(purge.resetDetails, true);
  assert.deepEqual(purge.events, [{ type: 'snapshot', data: purge.snapshot }]);
  assert.deepEqual(purge.snapshot.commits[0].branches, ['main']);
  assert.doesNotMatch(JSON.stringify(purge), /newly[- ]private[- ]repo/i);
  assert.ok(!JSON.stringify(purge).includes(hidden.sha));

  ghPrivate = false;
  status = 404;
  await clock.tick(1000);
  assert.equal(sent.length, 2);
  status = 200;
  blockDetails = false;
  await clock.tick(1000);
  assert.deepEqual(sent[2].snapshot.projects.map(({ key }) => key), [projectKey, newlyPrivate]);
  assert.equal(sent[2].resetDetails, true);
});

test('scrubbing covers configured exclusions without a project card and branch names containing the private slug', () => {
  const privateName = 'newly-private-repo';
  const row = commit(1, { subject: 'Sync ' + privateName, body: 'See example/' + privateName,
    branches: ['main', 'feature/prefix' + privateName + 'suffix'],
    provenance: { ...provenance, reasonText: privateName, overrideReason: privateName } });
  const input = snapshot([row], [{ ...project, summary: { text: privateName, highlights: [privateName] } }]);
  const options = { ...publicOptions, snapshot: input, candidateProjects: [projectKey, 'github:example/' + privateName] };
  const safe = sanitizePublicSnapshot(input, options);
  assert.doesNotMatch(JSON.stringify(safe), /newly-private-repo/i);
  assert.doesNotMatch(JSON.stringify(sanitizePublicCommitDetail(row, options)), /newly-private-repo/i);
  assert.deepEqual(safe.commits[0].branches, ['main']);
});

test('publisher starts with details, ignores edits to hidden metadata, coalesces deltas, heartbeats and stops', async () => {
  const clock = new TestClock();
  const sent = [], requested = [];
  let source = mixed;
  const publisher = new RemoteFeedPublisher({ ...publicOptions, url: 'https://hub.example.test/', key: secret }, {
    ...publicOptions, now: clock.now, timers: clock, execGh,
    getCommitDetail: async (key, sha) => {
      requested.push([key, sha]);
      return source.commits.find((item) => item.sha === sha && item.projectKey === key);
    },
    fetchImpl: async (url, params) => {
      const repo = anonymousRepo(url);
      if (repo) return repo;
      assert.equal(url, 'https://hub.example.test/internal/publish');
      assert.equal(params.headers['x-swarm-publish-key'], secret);
      sent.push(JSON.parse(params.body));
      return new Response(null, { status: 204 });
    }
  });
  publisher.start(source);
  assert.equal(sent.length, 0);
  await clock.tick(0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events[0].type, 'snapshot');
  assert.deepEqual(requested, [[projectKey, contaminated.sha]]);
  assertPublic(sent[0]);
  assert.equal(sent[0].commitDetails.length, 1);
  source = snapshot([contaminated, { ...privateCommit, subject: 'Private mutation' }], [project, privateProject]);
  publisher.update(source);
  await clock.tick(1000);
  assert.equal(sent.length, 1);

  source = snapshot([contaminated, commit(3)]);
  publisher.update(source);
  source = snapshot([contaminated, commit(3, { subject: 'Coalesced' }), commit(4)]);
  publisher.update(source);
  assert.equal(sent.length, 1);
  await clock.tick(0);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].events.filter(({ type }) => type === 'commit').map(({ data }) => data.commit.subject),
    ['Coalesced', 'Public change']);
  assert.deepEqual(sent[1].commitDetails.map(({ sha }) => sha), [shaFor(3), shaFor(4)]);
  await clock.tick(29000);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].events, []);
  assert.deepEqual(sent[2].commitDetails, []);

  source = snapshot([...source.commits, ...Array.from({ length: 51 }, (_, i) => commit(i + 10))]);
  publisher.update(source);
  await clock.tick(1000);
  assert.deepEqual(sent[3].events.map(({ type }) => type), ['snapshot']);
  publisher.stop();
  await clock.tick(60000);
  assert.equal(sent.length, 4);
  assert.equal(clock.tasks.size, 0);
});

test('publisher limits startup details, retries failed writes at 2/5/15/30 seconds and aborts on stop', async () => {
  const clock = new TestClock();
  const start = clock.now();
  const attempts = [];
  const commits = Array.from({ length: 251 }, (_, i) => commit(i + 1));
  const input = snapshot(commits);
  let signal;
  const publisher = new RemoteFeedPublisher({ ...publicOptions, url: 'https://hub.example.test', key: secret }, {
    ...publicOptions, now: clock.now, timers: clock, execGh,
    getCommitDetail: async (_, sha) => commits.find((item) => item.sha === sha),
    fetchImpl: async (url, params) => {
      const repo = anonymousRepo(url);
      if (repo) return repo;
      attempts.push(clock.now() - start);
      const body = JSON.parse(params.body);
      if (attempts.length <= 5) assert.equal(body.commitDetails.length, 250);
      if (attempts.length < 5) return new Response(null, { status: 503 });
      if (attempts.length === 5) return new Response(null, { status: 204 });
      signal = params.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  });
  publisher.start(input);
  await clock.tick(51999);
  assert.deepEqual(attempts, [0, 2000, 7000, 22000]);
  await clock.tick(1);
  assert.deepEqual(attempts, [0, 2000, 7000, 22000, 52000]);
  await clock.tick(8000);
  assert.equal(attempts.length, 6);
  publisher.stop();
  await clock.tick(0);
  assert.equal(signal.aborted, true);
  assert.equal(clock.tasks.size, 0);
});

const env = { SWARM_PUBLISH_KEY: 'fixture-publish-value', SWARM_READ_KEY: 'fixture-read-value' };
const hubUrl = 'https://hub.example.test';
const request = (pathname, options) => new Request(hubUrl + pathname, options);
const read = (pathname, options = {}) => request(pathname, { ...options, headers: { 'x-swarm-read-key': env.SWARM_READ_KEY } });
const write = (snapshot, events = [], commitDetails = []) => request('/internal/publish', {
  method: 'POST', headers: { 'x-swarm-publish-key': env.SWARM_PUBLISH_KEY },
  body: JSON.stringify({ snapshot, events, commitDetails, publishedAt: date })
});

const siteConfig = JSON.parse(readFileSync(new URL('../deploy/vercel-swarm/vercel.json', import.meta.url), 'utf8'));
const siteEnv = { SWARM_HUB_URL: hubUrl, SWARM_READ_KEY: env.SWARM_READ_KEY };
// Applies the site's vercel.json routes the way the Vercel CDN documents them and returns the request the hub receives.
function edgeRequest(pathname, { method = 'GET', headers = {}, vars = siteEnv } = {}) {
  const expand = (text, allowed = []) => text.replace(/\$\{(\w+)\}|\$([A-Za-z_]\w*)/g, (match, a, b) =>
    allowed.includes(a ?? b) && vars[a ?? b] !== undefined ? vars[a ?? b] : match);
  for (const route of siteConfig.routes) {
    const match = new RegExp(route.src).exec(pathname);
    if (!match || (route.methods && !route.methods.includes(method))) continue;
    const forwarded = new Headers(headers);
    for (const { type, op, target, args, env: allowed } of route.transforms) {
      assert.equal(type, 'request.headers');
      if (op === 'delete') forwarded.delete(target.key);
      else forwarded.set(target.key, expand(args, allowed));
    }
    const url = expand(route.dest, route.env).replace(/\$(\d)/g, (_, i) => match[i] ?? '');
    return new Request(url, { method, headers: forwarded });
  }
  return null;
}

const routeThrough = (hub, request, keys = env) => authorizeHubRequest(request, keys, (r, route) => hub.fetch(r, route));

test('a new private commit updates only aggregate activity over live hub SSE and persists to API responses', async () => {
  let saved;
  const clock = new TestClock();
  const hub = createFeedHub({ read: () => saved, write: (value) => { saved = value; } }, { now: clock.now, timers: clock });
  const publications = [];
  const publisher = new RemoteFeedPublisher({ ...publicOptions, url: hubUrl, key: env.SWARM_PUBLISH_KEY }, {
    ...publicOptions, now: clock.now, timers: clock, execGh,
    fetchImpl: (url, options) => {
      const repo = anonymousRepo(url);
      if (repo) return repo;
      publications.push(JSON.parse(options.body));
      return routeThrough(hub, new Request(url, options));
    }
  });
  const response = await routeThrough(hub, read('/api/events'));
  const reader = response.body.getReader();
  const frame = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await frame(), /^retry:/);
  assert.match(await frame(), /^event: heartbeat/);
  publisher.start(snapshot());
  await clock.tick(0);
  assert.match(await frame(), /^event: snapshot\n/);
  await new Promise((resolve) => setImmediate(resolve));
  const privateAt = new Date(clock.now() - 100).toISOString();
  publisher.update(snapshot([commit(1), { ...privateCommit, committedAt: privateAt }], [project, privateProject]));
  await clock.tick(999);
  assert.equal(publications.length, 1);
  await clock.tick(1);
  assert.equal(publications.length, 2);
  const event = await frame();
  assert.match(event, /^event: hosts_updated\n/);
  const data = JSON.parse(event.split('\n')[1].slice(6));
  const latest = publications[1];
  assert.deepEqual(latest.events, [{ type: 'hosts_updated', data }]);
  assert.deepEqual(Object.keys(data), ['hosts', 'stats', 'swarmActivity', 'lastPublishedAt']);
  assert.equal(data.swarmActivity.privateCommits24h, 1);
  assert.equal(data.swarmActivity.totalCommits24h, 2);
  assert.equal(data.stats.totalCommitsLoaded, 1);
  assert.equal(data.lastPublishedAt, new Date(clock.now()).toISOString());
  assert.deepEqual(latest.commitDetails, []);
  assertPublic(latest);
  assert.ok(!JSON.stringify(latest).includes(privateAt));
  assert.ok(!JSON.stringify(latest).includes(privateCommit.sha));
  for (const [path, options] of [['/api/snapshot'], ['/api/refresh', { method: 'POST' }]]) {
    const payload = await (await routeThrough(hub, read(path, options))).json();
    assert.deepEqual(payload.swarmActivity, data.swarmActivity);
    assert.equal(payload.lastPublishedAt, data.lastPublishedAt);
    assertPublic(payload);
  }
  publisher.stop();
  await reader.cancel();
});

test('hub authenticates both routes with distinct digest-checked keys and exposes no data on rejection', async () => {
  assert.equal(await keyMatches('same-size', 'same-size'), true);
  assert.equal(await keyMatches('same-size', 'same-sizf'), false);
  assert.equal(await keyMatches('x', 'same-size'), false);
  for (const [req, keys] of [
    [request('/api/snapshot'), env], [read('/api/snapshot'), {}],
    [request('/api/events', { headers: { 'x-swarm-read-key': env.SWARM_PUBLISH_KEY } }), env],
    [request('/internal/publish', { method: 'POST' }), env],
    [write(snapshot()), {}],
    [request('/internal/publish', { method: 'POST', headers: { 'x-swarm-publish-key': env.SWARM_READ_KEY } }), env]
  ]) {
    const res = await authorizeHubRequest(req, keys, () => assert.fail('unauthorized request reached storage'));
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  }
});

const Sqlite = await import('node:sqlite').catch(() => null);

function sqliteStorage(t) {
  const db = new Sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  return {
    sql: { exec(query, ...values) { return db.prepare(query).all(...values); } },
    transactionSync(callback) {
      db.exec('BEGIN');
      try { callback(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  };
}

test('SQLite persists oversized snapshots, prunes to 500 details, supports prefixes and keeps stale data browsable',
  { skip: !Sqlite && 'Requires Node with the SQLite built-in' }, async (t) => {
    const storage = sqliteStorage(t);
    const store = createSqliteStore(storage);
    const clock = new TestClock();
    const hub = createFeedHub(store, { now: clock.now, timers: clock });
    const commits = Array.from({ length: 501 }, (_, i) => commit(i + 1, { body: '💡'.repeat(i === 0 ? 125001 : 0) }));
    const input = snapshot(commits);
    const details = commits.map((item) => ({ ...item, files: [{ path: 'src/detail.js' }] }));
    assert.equal((await routeThrough(hub, write(input, [], details))).status, 200);
    assert.equal([...storage.sql.exec('SELECT count(*) AS count FROM commit_details')][0].count, 500);
    const reopened = createFeedHub(createSqliteStore(storage), { now: clock.now, timers: clock });
    const send = (req) => routeThrough(reopened, req);
    assert.equal((await (await send(read('/api/snapshot'))).json()).commits[0].body, input.commits[0].body);
    assert.equal((await (await send(read('/api/commits/' + shaFor(1).slice(0, 7)))).json()).files[0].path, 'src/detail.js');
    assert.equal((await (await send(read('/api/commits/' + shaFor(501)))).json()).files[0].path, 'src/app.js');
    assert.equal((await (await send(read('/api/projects/' + encodeURIComponent(projectKey)))).json()).key, projectKey);
    await clock.tick(120001);
    const stale = await (await send(read('/api/snapshot'))).json();
    assert.equal(stale.hubStale, true);
    assert.equal(stale.lastPublishedAt, date);
    assert.ok(stale.hosts.every((host) => !host.online));
    assert.equal(stale.commits.length, 501);
    assert.equal((await send(read('/api/commits/' + shaFor(1)))).status, 200);
    assert.equal((await send(read('/api/refresh', { method: 'POST' }))).status, 200);
    await routeThrough(reopened, write(snapshot([commit(501)])));
    assert.equal((await send(read('/api/commits/' + shaFor(1).slice(0, 7)))).status, 404);
    await routeThrough(reopened, write(snapshot([], [])));
    assert.equal((await send(read('/api/commits/' + shaFor(1)))).status, 404);
    const publicOnly = sanitizePublicSnapshot(snapshot([commit(1)]), publicOptions);
    await routeThrough(reopened, write(publicOnly));
    assert.equal((await send(read('/api/commits/' + shaFor(501)))).status, 404);
    assert.equal(store.detail(shaFor(1)), null);
  });

test('hub SSE persists before fanout, sends heartbeats, rotates at 240 seconds and cleans up canceled clients', async () => {
  let stored = null;
  const clock = new TestClock();
  const hub = createFeedHub({ read: () => stored, write: (value) => { stored = value; } },
    { now: clock.now, timers: clock });
  const open = () => routeThrough(hub, read('/api/events'));
  const res = await open();
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const stream = res.body.getReader();
  const decode = async () => new TextDecoder().decode((await stream.read()).value);
  assert.match(await decode(), /retry: 1500/);
  assert.match(await decode(), /event: heartbeat/);
  assert.equal(hub.clientCount, 1);
  const second = await open();
  await second.body.cancel();
  assert.equal(hub.clientCount, 1);
  const abort = new AbortController();
  const third = await routeThrough(hub, read('/api/events', { signal: abort.signal }));
  abort.abort();
  assert.equal(hub.clientCount, 1);
  await third.body.cancel();

  const initial = snapshot();
  const event = { type: 'commit', data: { commit: initial.commits[0] } };
  const published = await routeThrough(hub, write(initial, [event]));
  assert.equal(published.status, 200);
  assert.deepEqual(stored.snapshot.commits, initial.commits);
  assert.match(await decode(), /event: commit\n/);
  assert.match(await decode(), /event: hosts_updated\n/);
  await clock.tick(15000);
  assert.match(await decode(), /event: heartbeat\n/);
  await clock.tick(225000);
  for (let i = 0; i < 14; i++) assert.match(await decode(), /event: heartbeat\n/);
  // At the rotation boundary, both callbacks are ready. The interval runs first.
  assert.match(await decode(), /event: heartbeat\n/);
  assert.equal((await stream.read()).done, true);
  assert.equal(hub.clientCount, 0);
  assert.equal(clock.tasks.size, 0);
});

test('a dropped project purges SQLite details without an explicit reset and immediately replaces the live snapshot',
  { skip: !Sqlite }, async (t) => {
    const storage = sqliteStorage(t);
    const store = createSqliteStore(storage);
    const clock = new TestClock();
    const hub = createFeedHub(store, { now: clock.now, timers: clock });
    const send = (req) => routeThrough(hub, req);
    const detail = (row) => ({ ...row, files: [{ path: 'src/detail.js' }] });
    const sibling = commit(1);
    const sameProjectOld = commit(3);
    const shared = { ...privateCommit, sha: shaFor(4) };
    const before = snapshot([sibling, sameProjectOld, privateCommit, shared], [project, privateProject]);
    await send(write(before, [], before.commits.map(detail)));
    assert.equal((await send(read('/api/commits/' + privateCommit.sha))).status, 200);

    const stream = (await send(read('/api/events'))).body.getReader();
    t.after(() => stream.cancel());
    await stream.read();
    await stream.read();
    const later = snapshot([sibling, { ...shared, projectKey }, privateCommit], [project]);
    assert.equal((await send(write(later, [], [detail(privateCommit)]))).status, 200);
    assert.deepEqual([...storage.sql.exec('SELECT sha FROM commit_details')].map(({ sha }) => sha), [sibling.sha]);
    for (const path of [
      '/api/projects/' + encodeURIComponent(hiddenKey),
      '/api/commits/' + privateCommit.sha,
      '/api/commits/' + privateCommit.sha.slice(0, 7),
      '/api/commits/' + sameProjectOld.sha
    ]) assert.equal((await send(read(path))).status, 404);
    assert.equal((await (await send(read('/api/commits/' + shared.sha))).json()).files[0].path, 'src/app.js');
    const frame = new TextDecoder().decode((await stream.read()).value);
    assert.match(frame, /^event: snapshot\n/);
    assert.deepEqual(JSON.parse(frame.split('\n')[1].slice(6)).projects.map(({ key }) => key), [projectKey]);
    assert.ok(!frame.includes(hiddenKey) && !frame.includes(privateCommit.sha));
  });

test('hub commit routes fail closed for stale exact and prefix detail rows under a retained project', async () => {
  const retained = snapshot([commit(1)]);
  const stale = commit(3);
  let detail = { ...privateCommit, sha: retained.commits[0].sha };
  const hub = createFeedHub({ read: () => ({ snapshot: retained, receivedAt: Date.parse(date) }),
    detail: (sha) => sha === stale.sha ? stale : detail, detailPrefix: () => [stale] });
  for (const sha of [stale.sha, stale.sha.slice(0, 7), detail.sha]) {
    assert.equal((await routeThrough(hub, read('/api/commits/' + sha))).status, 404);
  }
  detail = null;
  const valid = await routeThrough(hub, read('/api/commits/' + retained.commits[0].sha));
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).sha, retained.commits[0].sha);
});

test('the hosted site runs no Vercel Functions, so an open stream holds no function memory', () => {
  assert.equal(existsSync(new URL('../deploy/vercel-swarm/api', import.meta.url)), false);
  assert.equal(siteConfig.functions, undefined);
  const destinations = [...siteConfig.routes.map((route) => route.dest), ...siteConfig.rewrites.map((rewrite) => rewrite.destination)];
  assert.deepEqual(destinations, ['${SWARM_HUB_URL}/api/$1', '/favicon.svg']);
});

test('Vercel routes forward only read routes and set the read key on the hub request alone', async () => {
  for (const [path, method] of [['/api/events', 'GET'], ['/api/snapshot', 'GET'], ['/api/commits/' + shaFor(1), 'GET'],
    ['/api/projects/' + encodeURIComponent(projectKey), 'GET'], ['/api/refresh', 'POST']]) {
    const forwarded = edgeRequest(path, { method, headers: { 'x-swarm-read-key': 'untrusted', cookie: 'session=fixture' } });
    assert.equal(forwarded.url, hubUrl + path);
    assert.equal(forwarded.headers.get('x-swarm-read-key'), env.SWARM_READ_KEY);
    assert.equal(forwarded.headers.get('cookie'), null);
    assert.equal((await authorizeHubRequest(forwarded, env, () => new Response('ok'))).status, 200);
  }
  for (const path of ['/internal/publish', '/api/internal/publish', '/api/../internal/publish', '/api/commits/123456',
    '/api/commits/' + shaFor(1) + '/extra', '/api/projects/', '/api/unknown', '/api/snapshot/extra', '/api/proxy']) {
    assert.equal(edgeRequest(path), null, `forwarded unknown route: ${path}`);
  }
  for (const path of ['/api/projects/..', '/api/projects/%2e%2e', '/api/projects/%2e%2e%2f%2e%2e%2finternal%2fpublish']) {
    const res = await authorizeHubRequest(edgeRequest(path), env, () => assert.fail('traversal reached storage'));
    assert.equal(res.status, 404);
  }
  assert.equal((await authorizeHubRequest(edgeRequest('/api/refresh'), env)).status, 405);
  // An unset variable stays a literal, which the hub rejects.
  const unset = edgeRequest('/api/snapshot', { vars: { SWARM_HUB_URL: hubUrl } });
  assert.equal((await authorizeHubRequest(unset, env, () => assert.fail('unauthorized request reached storage'))).status, 401);
  // The key belongs in the request transform only, never in a response header or a served file.
  for (const route of siteConfig.routes) assert.doesNotMatch(JSON.stringify(route.headers), /SWARM_/);
  for (const file of ['index.html', 'app.js', 'styles.css']) {
    assert.doesNotMatch(readFileSync(new URL('../src/feed/ui/' + file, import.meta.url), 'utf8'), /SWARM_|x-swarm/i);
  }
});

test('Vercel dry-run stages only generic deploy assets', () => {
  const result = spawnSync(process.execPath, ['scripts/deploy-vercel-swarm.mjs', '--project', 'example',
    '--scope', 'example', '--mode', 'private', '--prod', '--dry-run'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Staged 6 files for a private production deployment/);
});

test('Vercel deployment checks protection before upload and removes its staging tree on success or rejection',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'swarm-vercel-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const report = join(root, 'commands.jsonl');
    await writeFile(join(root, 'vercel'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_VERCEL_REPORT, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] === 'project') {
  console.log(JSON.stringify({ projectId: 'fixture-project', ssoProtection: JSON.parse(process.env.TEST_VERCEL_SSO) }));
} else if (args[0] === 'deploy') {
  if (fs.existsSync('api') || !fs.existsSync('vercel.json') || !fs.existsSync('index.html') || fs.existsSync('.git')) process.exit(1);
  console.log('https://deployment.example.test');
} else process.exit(1);
`, { mode: 0o700 });
    for (const [mode, sso, canDeploy] of [
      ['public', { deploymentType: 'all' }, false], ['private', null, false],
      ['public', null, true], ['private', { deploymentType: 'all' }, true]
    ]) {
      await writeFile(report, '');
      const run = spawnSync(process.execPath, ['scripts/deploy-vercel-swarm.mjs', '--project', 'example',
        '--scope', 'example', '--mode', mode, '--prod'], {
        encoding: 'utf8', env: { ...process.env, PATH: root + delimiter + process.env.PATH,
          TEST_VERCEL_REPORT: report, TEST_VERCEL_SSO: JSON.stringify(sso) }
      });
      assert.equal(run.status, canDeploy ? 0 : 1, run.stderr);
      const commands = readFileSync(report, 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(commands[0].args, ['project', 'protection', 'example', '--json', '--scope', 'example']);
      assert.equal(commands.length, canDeploy ? 2 : 1);
      assert.equal(existsSync(commands[0].cwd), false);
      if (canDeploy) assert.deepEqual(commands[1].args,
        ['deploy', '--project', 'fixture-project', '--yes', '--prod', '--scope', 'example']);
    }
  });

test('the local feed serves both repositories while the publisher and hosted proxy serve only the allowlisted one',
  { timeout: 8000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'swarm-publish-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repos = [];
    for (const key of [projectKey, hiddenKey]) {
      const path = join(root, key.split('/').at(-1));
      const git = (...args) => {
        const result = spawnSync('git', ['-C', path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
          '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
      };
      await mkdir(path);
      git('init', '-b', 'main');
      git('remote', 'add', 'origin', 'https://github.com/' + key.slice('github:'.length));
      await writeFile(join(path, 'hello.txt'), 'Hello');
      git('add', 'hello.txt');
      git('commit', '-m', 'Fixture commit for ' + key);
      repos.push({ path });
    }
    let cached;
    let details = [];
    const hub = createFeedHub({ read: () => cached, write: (data, files) => { cached = data; details = files; },
      detail: (sha) => details.find((item) => item.sha === sha),
      detailPrefix: (prefix) => details.filter((item) => item.sha.startsWith(prefix)) });
    let complete;
    const publication = new Promise((resolve) => { complete = resolve; });
    const feed = await startFeedServer({ feed: { extraRepos: repos, remoteGithubSync: { enabled: false }, remotePublish: {
      enabled: true, url: hubUrl, key: env.SWARM_PUBLISH_KEY, publicProjects: [projectKey]
    } } }, {
      port: 0, execGh, env: { ...process.env, ORCA_CLI_COMMAND: join(root, 'unused-cli'),
        ORCA_GOVERNOR_STATE_DIR: join(root, 'state'), ORCA_DATA_DIR: join(root, 'orca') },
      readHealth: () => ({ freeDiskGib: 40 }), readCapacity: async () => ({ hosts: {} }),
      fetcher: async (url, options) => {
        const repo = anonymousRepo(url);
        if (repo) return repo;
        const res = await routeThrough(hub, new Request(url, options));
        complete(res.status);
        return res;
      }
    });
    t.after(() => feed.close());
    assert.equal(await publication, 200);
    const local = await (await fetch(`http://${feed.address.address}:${feed.address.port}/api/snapshot`)).json();
    assert.equal(local.commits.length, 2);
    assert.equal(local.hosts[0].freeDiskGib, 40);
    const proxy = (path) => routeThrough(hub, edgeRequest('/api/' + path));
    const hosted = await (await proxy('snapshot')).json();
    assert.deepEqual(hosted.projects.map((item) => item.key), [projectKey]);
    assert.equal(hosted.commits.length, 1);
    assert.equal(hosted.stats.totalCommitsLoaded, 1);
    assert.equal(hosted.hosts[0].freeDiskGib, undefined);
    assert.equal((await proxy('commits/' + local.commits.find((item) => item.projectKey === hiddenKey).sha)).status, 404);
    const detail = await (await proxy('commits/' + hosted.commits[0].sha)).json();
    assert.equal(detail.files[0].path, 'hello.txt');
    assert.equal(detail.files[0].insertions, 1);
  });

const stopwatchRuns = [{
  id: 'run-private', label: 'Private client launch', priority: 'express', repo: 'closed-repo',
  startedAt: date, finishedAt: date, outcome: 'live', commit: 'abc1234', elapsedMs: 90000,
  stageDurationsMs: { testing: 30000 }, marks: [{ stage: 'testing', at: date, durationMs: 30000, source: 'auspecs', note: 'private note' }]
}];

test('the local Light-Pole Stopwatch never reaches a public snapshot or an unfiltered publish', async () => {
  const input = { ...snapshot(), stopwatch: stopwatchRuns };
  const safe = sanitizePublicSnapshot(input, publicOptions);
  assert.equal('stopwatch' in safe, false);
  assert.doesNotMatch(JSON.stringify(safe), /Private client launch|closed-repo|private note|auspecs|stopwatch/i);
  const event = sanitizePublicEvent({ type: 'snapshot', data: input }, publicOptions);
  assert.doesNotMatch(JSON.stringify(event), /Private client launch|closed-repo|private note|stopwatch/i);

  const clock = new TestClock();
  const sent = [];
  const publisher = new RemoteFeedPublisher({
    url: 'https://hub.example.test', key: secret, publicSafe: false, verifyPublicVisibility: false, publicProjects: []
  }, {
    now: clock.now, timers: clock, execGh,
    fetchImpl: async (url, params) => {
      sent.push(JSON.parse(params.body));
      return new Response(null, { status: 204 });
    }
  });
  publisher.start(input);
  await clock.tick(0);
  assert.ok(sent.length >= 1);
  assert.doesNotMatch(JSON.stringify(sent), /Private client launch|closed-repo|private note|stopwatch/i);
  publisher.stop();
});

test('the local Model Outcome Scorecard never reaches a public snapshot, event, or unfiltered publish', async () => {
  const scorecardPayload = {
    version: 1,
    generatedAt: date,
    windowDays: 30,
    minSamples: 5,
    totalCommits: 14,
    attributedCommits: 12,
    totalQaPasses: 3,
    qaCoveredCommits: 9,
    // Even if sensitive metadata were accidentally injected, public filter & publisher must strip scorecard completely.
    debugLeak: { repo: 'closed-repo', ticket: 'PRIV-777', qaDir: '/srv/private-qa/pass-1-report.md' },
    byTier: [{ tier: 'code', commits: 12, cleanFirstPassRatePct: 91.7, qualityScore: 93.4, routingMultiplier: 1.1, routingSignal: 'boost' }],
    byModel: [{ tier: 'code', modelId: 'claude/claude-opus-5-5', effort: 'medium', commits: 12, cleanFirstPassRatePct: 91.7, qualityScore: 93.4, routingMultiplier: 1.1, routingSignal: 'boost' }],
    models: []
  };
  const input = { ...snapshot(), scorecard: scorecardPayload };
  const safe = sanitizePublicSnapshot(input, publicOptions);
  assert.equal('scorecard' in safe, false);
  assert.doesNotMatch(JSON.stringify(safe), /scorecard|PRIV-777|private-qa|closed-repo|routingMultiplier/i);

  const event = sanitizePublicEvent({ type: 'snapshot', data: input }, publicOptions);
  assert.equal('scorecard' in event.data, false);
  assert.doesNotMatch(JSON.stringify(event), /scorecard|PRIV-777|private-qa|closed-repo|routingMultiplier/i);

  for (const publicSafe of [true, false]) {
    const clock = new TestClock();
    const sent = [];
    const publisher = new RemoteFeedPublisher({
      url: 'https://hub.example.test', key: secret, publicSafe, verifyPublicVisibility: false, publicProjects: []
    }, {
      now: clock.now, timers: clock, execGh,
      fetchImpl: async (_url, params) => {
        sent.push(JSON.parse(params.body));
        return new Response(null, { status: 204 });
      }
    });
    publisher.start(input);
    await clock.tick(0);
    assert.ok(sent.length >= 1);
    assert.equal('scorecard' in sent[0].snapshot, false);
    assert.doesNotMatch(JSON.stringify(sent), /scorecard|PRIV-777|private-qa|routingMultiplier/i);
    publisher.stop();
  }
});
