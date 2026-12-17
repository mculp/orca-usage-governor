import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { normalizeConfig } from '../src/core/config.mjs';
import { createGithubSync, githubSha } from '../src/feed/github-sync.js';
import { PublicVisibilityGate } from '../src/feed/public-visibility.js';
import { startFeedServer } from '../src/feed/server.js';
import { buildSnapshot } from '../src/feed/state.js';
import { recordCommitProvenance } from '../src/provenance.js';

const key = 'github:example/public-feed';
const metadata = { full_name: key.slice('github:'.length), private: false, visibility: 'public' };
const confirmed = { start: async () => {}, subscribe: () => () => {}, isPublic: () => true };
const now = Date.parse('2026-04-02T12:30:00Z');
const date = new Date(now - 1000).toISOString();
const shaFor = (n) => n.toString(16).padStart(40, 'a');
const apiCommit = (sha, message = 'Fixture change\n\nExplain the change', parents = [shaFor(0)],
  committedAt = date) => ({
  sha, commit: { message, author: { name: 'Fixture Author', date: '2026-03-01T00:00:00Z' },
    committer: { date: committedAt } },
  parents: parents.map((sha) => ({ sha }))
});
const ok = (body, etag = '"sample-v1"') => ({ stdout: `HTTP/2.0 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify(body)}` });
const detail = (item, files = [{ filename: 'src/application.js', status: 'modified', additions: 8, deletions: 3 }]) =>
  ({ ...item, stats: { additions: 8, deletions: 3 }, files });

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gov-github-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('GitHub sync opts into configured repositories and respects explicit disable', () => {
  const remotePublish = { enabled: true, url: 'https://hub.example.test', key: 'fixture-key',
    publicProjects: ['github:Example/Public-Feed', 'local:sample'] };
  const disabled = normalizeConfig({ feed: { remotePublish, remoteGithubSync: { enabled: false } } }).feed;
  assert.equal(createGithubSync(disabled, {}), null);
  assert.equal(createGithubSync({}, {}), null);
  const feed = normalizeConfig({ feed: { remoteGithubSync: { repos: ['github:Example/Other'] } } }).feed;
  assert.deepEqual(feed.remoteGithubSync, { repos: ['github:example/other'], pollIntervalMs: 60000, maxCommitsPerRepo: 30 });
  assert.throws(() => normalizeConfig({ feed: { remoteGithubSync: { repos: ['github:example/..'] } } }));
  assert.throws(() => normalizeConfig({ feed: { remoteGithubSync: { maxCommitsPerRepo: 101 } } }));
});

test('GitHub polling stops for a revoked candidate, retains its local history, and resumes on anonymous confirmation',
  async (t) => {
    const stateDir = await tempDir(t);
    let isPrivate = true;
    let anonymousStatus = 404;
    const gate = new PublicVisibilityGate({ publicProjects: [key] }, {
      execGh: async () => ok({ ...metadata, private: isPrivate }),
      fetchImpl: async () => anonymousStatus === 200 ? Response.json(metadata) : new Response(null, { status: anonymousStatus })
    });
    const sha = shaFor(1);
    const calls = [];
    const sync = createGithubSync({ remotePublish: { enabled: true, publicProjects: [key] } }, {
      stateDir, visibilityGate: gate, knownShas: () => new Set([sha]), onUpdate() {},
      execGh: async (args) => { calls.push(args); return ok([apiCommit(sha)]); }
    });
    t.after(() => { sync.stop(); gate.stop(); });
    sync.start();
    await sync.refresh();
    assert.deepEqual(calls, []);

    isPrivate = false;
    await gate.refresh();
    await sync.refresh();
    assert.deepEqual(calls, []);
    anonymousStatus = 200;
    await gate.refresh();
    await delay(0);
    assert.equal(calls.length, 1);
    assert.equal(sync.commits[0].sha, sha);

    isPrivate = true;
    await gate.refresh();
    await sync.refresh();
    assert.equal(calls.length, 1);
    assert.equal(sync.commits[0].sha, sha);
    isPrivate = false;
    await gate.refresh();
    await delay(0);
    assert.equal(calls.length, 2);
  });

test('conditional read-only polling handles gh 304 exits, honors exact SHA matches, and reuses a private cache after restart', async (t) => {
  const stateDir = await tempDir(t);
  const exact = shaFor(1), remoteOnly = shaFor(2);
  const list = [apiCommit(exact.toUpperCase()), apiCommit(remoteOnly)];
  let time = now;
  let listPolls = 0;
  const calls = [], updates = [];
  const execGh = async (args) => {
    calls.push(args);
    if (args[1] === '-i') {
      if (listPolls++ === 1) throw Object.assign(new Error('HTTP 304'), { stdout: 'HTTP/2.0 304 Not Modified\n\n' });
      return ok(list);
    }
    assert.deepEqual(args, ['api', 'repos/example/public-feed/commits/' + remoteOnly, '--hostname', 'github.com']);
    return { stdout: JSON.stringify(detail(list[1], [
      { filename: ['..', 'hidden.txt'].join('/'), status: 'added' },
      ...Array.from({ length: 65 }, (_, i) => ({ filename: `src/file-${i}.js`, status: 'added', additions: 1 }))
    ])) };
  };
  const settings = { remotePublish: { enabled: true, publicProjects: [key, 'local:sample'] } };
  const syncOptions = { stateDir, now: () => time, knownShas: () => new Set([githubSha(exact.toUpperCase()), remoteOnly.slice(0, 7)]),
    onUpdate: () => updates.push(true), execGh, visibilityGate: confirmed };
  const sync = createGithubSync(settings, syncOptions);
  t.after(() => sync.stop());
  await sync.refresh();
  assert.deepEqual(calls[0], ['api', '-i', 'repos/example/public-feed/commits?per_page=30', '--hostname', 'github.com']);
  assert.equal(calls.length, 2);
  assert.equal(sync.getDetails(remoteOnly).length, 60);
  assert.equal(sync.getDetails(remoteOnly)[0].path, 'src/file-0.js');
  const cachePath = join(stateDir, 'github-commit-cache.json');
  assert.equal((await stat(cachePath)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.deepEqual(Object.keys(saved), [remoteOnly]);
  assert.deepEqual(saved[remoteOnly].diffstat, { filesChanged: 66, insertions: 8, deletions: 3 });
  await sync.refresh(true);
  assert.equal(calls.length, 2);
  time += 10000;
  await sync.refresh(true);
  assert.deepEqual(calls[2], [...calls[0], '-H', 'If-None-Match: "sample-v1"']);
  assert.equal(calls.length, 3);
  assert.equal(updates.length, 1);
  assert.equal(sync.commits.find((item) => item.sha === remoteOnly).body, 'Explain the change');
  sync.stop();
  const restarted = createGithubSync(settings, syncOptions);
  t.after(() => restarted.stop());
  await restarted.refresh();
  assert.equal(calls.length, 4);
  assert.deepEqual(restarted.getDetails(remoteOnly), sync.getDetails(remoteOnly));
});

test('detail requests run two at a time, stop after twenty, and prune the oldest cached SHA', async (t) => {
  const stateDir = await tempDir(t);
  const list = Array.from({ length: 24 }, (_, i) => apiCommit(shaFor(i + 500)));
  const old = new Date(now - 86400e3).toISOString();
  const cachePath = join(stateDir, 'github-commit-cache.json');
  const cache = Object.fromEntries(Array.from({ length: 400 }, (_, i) => {
    const sha = shaFor(i);
    return [sha, { sha, committedAt: old, files: [], diffstat: {} }];
  }));
  await writeFile(cachePath, JSON.stringify(cache), { mode: 0o600 });
  let active = 0, peak = 0, calls = 0;
  const sync = createGithubSync({ remoteGithubSync: { repos: [key] } }, {
    stateDir, knownShas: () => new Set(), onUpdate() {}, visibilityGate: confirmed,
    async execGh(args) {
      if (args[1] === '-i') return ok(list);
      calls++;
      peak = Math.max(peak, ++active);
      await delay(0);
      active--;
      return { stdout: JSON.stringify(detail(list.find(({ sha }) => args[1].endsWith(sha)))) };
    }
  });
  t.after(() => sync.stop());
  await sync.refresh();
  assert.equal(peak, 2);
  assert.equal(calls, 20);
  assert.equal(sync.commits.length, 24);
  const saved = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.equal(Object.keys(saved).length, 400);
  assert.ok(saved[shaFor(500)]);
  assert.equal(saved[shaFor(399)], undefined);
});

test('the poll timer reuses a running poll and stop cancels the timer and API request', async (t) => {
  const stateDir = await tempDir(t);
  let runTimer, cleared, signal;
  let calls = 0;
  const pending = deferred();
  const sync = createGithubSync({ remoteGithubSync: { repos: [key], pollIntervalMs: 45000 } }, {
    stateDir, knownShas: () => new Set(), onUpdate() {}, visibilityGate: confirmed,
    timers: {
      setInterval(callback, ms) { assert.equal(ms, 45000); runTimer = callback; return 1; },
      clearInterval(id) { cleared = id; }
    },
    async execGh(_args, options) {
      calls++;
      signal = options.signal;
      await pending.promise;
      return ok([]);
    }
  });
  t.after(() => { sync.stop(); pending.resolve(); });
  sync.start();
  const first = sync.refresh();
  await delay(0);
  runTimer();
  assert.equal(calls, 1);
  pending.resolve();
  await first;
  runTimer();
  await delay(0);
  assert.equal(calls, 2);
  sync.stop();
  assert.equal(cleared, 1);
  assert.equal(signal.aborted, true);
  runTimer();
  assert.equal(calls, 2);
});

test('a paired record with the same exact SHA takes precedence over the GitHub record', () => {
  const sha = shaFor(10);
  const row = { sha, projectKey: key, committedAt: date, subject: 'Paired commit', branches: ['main'] };
  const local = { snapshot: { host: { id: 'local', label: 'Local' }, provenance: [], commits: [], projects: [] } };
  const bridge = { remote: { host: 'paired', label: 'Paired' }, online: true,
    snapshot: { host: {}, provenance: [], projects: [{ key, name: 'Public feed' }], commits: [row] } };
  const snapshot = buildSnapshot(local, [bridge], normalizeConfig({ feed: {} }), { summarize() {} }, now, null, false,
    [{ ...row, subject: 'From GitHub', originHost: 'github', sourceHosts: ['github'] }]);
  assert.deepEqual(snapshot.commits.map(({ subject, sourceHosts }) => ({ subject, sourceHosts })),
    [{ subject: 'Paired commit', sourceHosts: ['Paired'] }]);
});

test('startup serves local snapshots during a GitHub poll, then streams remote commits, details and Codex summaries', async (t) => {
  const root = await tempDir(t);
  const repo = join(root, 'repo');
  const stateDir = join(root, 'state');
  const env = { ...process.env, ORCA_CLI_COMMAND: join(root, 'unused-orca'), ORCA_DATA_DIR: join(root, 'orca'),
    ORCA_GOVERNOR_STATE_DIR: stateDir, GIT_AUTHOR_DATE: '2026-04-01T11:00:00Z', GIT_COMMITTER_DATE: '2026-04-01T11:00:00Z' };
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.test', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
  { env, encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/example/public-feed.git');
  await writeFile(join(repo, 'readme.txt'), 'Initial change');
  git('add', 'readme.txt');
  git('commit', '-m', 'Local commit');
  const localSha = git('rev-parse', 'HEAD');
  const refs = git('show-ref');
  recordCommitProvenance({ commitSha: localSha, committedAt: env.GIT_COMMITTER_DATE, projectId: key, host: 'local', env: {} },
    { stateDir, now: () => now });
  const unrecorded = shaFor(89), merged = shaFor(90), missing = shaFor(99);
  const rows = [apiCommit(unrecorded, 'Public update (#17)\n\nExplain the change'), apiCommit(merged, 'Merge pull request #18', [shaFor(0), localSha],
    new Date(now - 2000).toISOString()), apiCommit(localSha.toUpperCase(), 'Local commit')];
  const initialPoll = deferred();
  let listCalls = 0;
  let clock = now;
  const prCalls = [], detailCalls = [], prompts = [];
  const feed = await startFeedServer({ feed: { extraRepos: [{ path: repo }], remoteGithubSync: { repos: [key] },
    summarizer: { mode: 'codex', minRefreshIntervalMs: 0 } } }, {
    env, now: () => clock, port: 0, readHealth: () => ({}), readCapacity: async () => ({ hosts: {} }),
    runCodex: async (prompt) => {
      prompts.push(prompt);
      return { text: 'Fixture summary.', highlights: ['One change', 'Two changes'] };
    },
    fetcher: async (url) => {
      assert.equal(url, 'https://api.github.com/repos/example/public-feed');
      return Response.json(metadata);
    },
    async execGh(args) {
      if (args[1] === 'repos/example/public-feed') return ok(metadata);
      if (args[0] === 'pr') {
        prCalls.push(args);
        const isMerge = args[2] === '18';
        return { stdout: JSON.stringify({ mergeCommit: { oid: isMerge ? merged : unrecorded },
          commits: [{ oid: isMerge ? localSha : missing }] }) };
      }
      if (args[1] === '-i') {
        if (++listCalls === 1) await initialPoll.promise;
        return ok(rows);
      }
      detailCalls.push(args[1].split('/').at(-1));
      return { stdout: JSON.stringify(detail(rows.find(({ sha }) => args[1].endsWith(sha)))) };
    }
  });
  t.after(() => { initialPoll.resolve(); return feed.close(); });
  const url = `http://${feed.address.address}:${feed.address.port}/api/`;
  const snapshot = () => fetch(url + 'snapshot', { signal: AbortSignal.timeout(3000) }).then((res) => res.json());
  const before = await snapshot();
  assert.deepEqual(before.commits.map(({ sha }) => sha), [localSha]);
  const stream = await fetch(url + 'events', { signal: AbortSignal.timeout(8000) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  initialPoll.resolve();
  let events = '';
  while (!events.includes('event: project_updated') || !events.includes(unrecorded)) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    events += value;
  }
  assert.match(events, /event: commit\n/);
  await reader.cancel();
  await feed.awaitPendingPrLookups();
  let posted;
  for (let i = 0; i < 100; i++) {
    posted = await snapshot();
    if (posted.projects[0].summary.mode === 'codex' && posted.projects[0].summary.commitCount === 2) break;
    await delay(20);
  }
  const project = posted.projects[0];
  assert.equal(project.lastCommitAt, date);
  assert.equal(project.commits24h, 2);
  assert.equal(project.commits7d, 3);
  assert.equal(project.sparkline7d.reduce((a, b) => a + b), 3);
  assert.equal(project.summary.commitCount, 2);
  assert.equal(project.summary.filesChanged, 2);
  assert.ok(prompts.some((prompt) => prompt.includes('Public update')));
  assert.equal(posted.commits.filter(({ sha }) => sha === localSha).length, 1);
  const remote = posted.commits.find(({ sha }) => sha === unrecorded);
  assert.deepEqual(remote.sourceHosts, ['github']);
  assert.equal(remote.originHost, 'github');
  assert.equal(remote.provenance.status, 'not_recorded');
  assert.equal(posted.commits.find(({ sha }) => sha === merged).provenance.mergedPr.attributedCount, 1);
  assert.deepEqual(prCalls.map((args) => args[2]).sort(), ['17', '18']);
  assert.deepEqual(detailCalls.sort(), [unrecorded, merged].sort());
  const result = await fetch(url + 'commit/' + encodeURIComponent(key) + '/' + unrecorded).then((res) => res.json());
  assert.equal(result.body, 'Explain the change');
  assert.deepEqual(result.diffstat, { files: 1, insertions: 8, deletions: 3 });
  assert.deepEqual(result.files, [{ path: 'src/application.js', insertions: 8, deletions: 3, status: 'M' }]);
  assert.equal(git('show-ref'), refs);
  assert.notEqual(spawnSync('git', ['-C', repo, 'cat-file', '-e', unrecorded]).status, 0);
  const refresh = () => fetch(url + 'refresh', { method: 'POST' });
  assert.equal((await refresh()).status, 200);
  assert.equal(listCalls, 1);
  clock += 10000;
  assert.equal((await refresh()).status, 200);
  assert.equal((await refresh()).status, 200);
  assert.equal(listCalls, 2);
});
