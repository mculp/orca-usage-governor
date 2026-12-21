import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { normalizeConfig, readConfig, saveConfig } from '../src/core/config.mjs';
import { hostRef } from '../src/core/privacy.mjs';
import { getCommitDetails, scanRepo } from '../src/feed/git-scanner.js';
import { discoverProjects, githubProjectKey } from '../src/feed/projects.js';
import { joinRemoteProvenance } from '../src/feed/remote-collector.js';
import { startFeedServer } from '../src/feed/server.js';
import { buildSnapshot } from '../src/feed/state.js';
import { createSummarizer, summarizeDeterministically } from '../src/feed/summarizer.js';
import { recordCommitProvenance, recordLaunchBinding } from '../src/provenance.js';

const gitWithEnv = (env, path, ...args) => execFileSync('git', ['-C', path, '-c', 'commit.gpgsign=false',
  '-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.test', ...args],
{ env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args) => gitWithEnv(process.env, ...args);
const noHealth = () => ({ freeDiskGib: 48, memoryFreePct: 52, swapUsedGib: 0 });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'governor-feed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'sample-repo');
  await mkdir(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  git(repo, 'remote', 'add', 'origin', 'https://github.com/example/sample-repo.git');
  return { root, repo };
}

async function commit(repo, subject, filename = 'sample.txt', date) {
  await writeFile(join(repo, filename), subject + '\n');
  git(repo, 'add', '--', filename);
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  gitWithEnv(env, repo, 'commit', '-m', subject, '-m', 'Fixture commit body');
  return git(repo, 'rev-parse', 'HEAD');
}

const envAt = (root, name) => ({
  ...process.env,
  ORCA_CLI_COMMAND: join(root, name + '-orca'),
  ORCA_DATA_DIR: join(root, name + '-orca-data'),
  ORCA_GOVERNOR_STATE_DIR: join(root, name),
  ORCA_GOVERNOR_CONFIG: join(root, name + '.json')
});

function start(t, config, env, options = {}) {
  return startFeedServer(config, { port: 0, env, readHealth: noHealth, ...options }).then((feed) => {
    t.after(() => feed.close());
    return { ...feed, url: 'http://' + feed.address.address + ':' + feed.address.port };
  });
}

async function until(read, predicate, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for expected feed state');
}

async function eventsAt(url, headers = {}) {
  const abort = new AbortController();
  const response = await fetch(url, {
    headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)])
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    close() { abort.abort(); },
    async next(find) {
      for (;;) {
        const split = buffer.indexOf('\n\n');
        if (split === -1) {
          const { value, done } = await reader.read();
          assert.equal(done, false, 'Expected another event');
          buffer += value;
          continue;
        }
        const [name, payload] = buffer.slice(0, split).split('\n');
        buffer = buffer.slice(split + 2);
        const event = { type: name.slice(7), data: JSON.parse(payload.slice(6)) };
        if (!find || find(event)) return event;
      }
    }
  };
}

test('feed config remains optional, receives defaults, and rejects invalid collector configuration', () => {
  assert.equal(normalizeConfig({}).feed, undefined);
  const { feed } = normalizeConfig({ feed: {} });
  assert.equal(feed.port, 4177);
  assert.equal(feed.host, '127.0.0.1');
  assert.equal(feed.collectorPort, 4178);
  assert.equal(feed.pollIntervalMs, 4000);
  assert.equal(feed.maxCommitsPerRepo, 60);
  assert.equal(feed.maxTotalCommits, 250);
  assert.deepEqual(feed.repoAliases, {});
  assert.deepEqual(normalizeConfig({ feed: { repoAliases: { 'github:Example/Old-Repo': 'github:Example/New-Repo' } } }).feed.repoAliases,
    { 'github:example/old-repo': 'github:example/new-repo' });
  assert.throws(() => normalizeConfig({ feed: { repoAliases: { 'github:example/old-repo': 1 } } }));
  assert.equal(feed.summarizer.maxDailyCostUsd, 0.05);
  assert.equal(feed.summarizer.mode, 'deterministic');
  assert.equal(feed.summarizer.codexModel, 'gpt-6-luna');
  assert.equal(feed.summarizer.codexEffort, 'low');
  assert.equal(feed.summarizer.codexTimeoutMs, 35000);
  assert.equal(feed.summarizer.minRefreshIntervalMs, 180000);
  assert.throws(() => normalizeConfig({ feed: { collectorKey: 'key with whitespace' } }));
  assert.throws(() => normalizeConfig({ feed: { remoteCollectors: [
    { host: 'paired', url: 'file:///fixture', key: 'fixture-token' }
  ] } }));
  assert.throws(() => normalizeConfig({ feed: { summarizer: { mode: 'other' } } }));
  assert.throws(() => normalizeConfig({ feed: { summarizer: { codexTimeoutMs: 0 } } }));
});

test('discovery keeps Git folder setups and linked worktrees, skips retired and ordinary folders', async (t) => {
  const { root, repo } = await fixture(t);
  await commit(repo, 'Initial commit');
  const worktree = join(root, 'linked');
  git(repo, 'worktree', 'add', '-b', 'feature', worktree);
  const retired = join(root, 'retired');
  await mkdir(retired);
  git(retired, 'init', '-b', 'main');
  const projects = await discoverProjects({
    hosts: { local: { retiredRepoIds: ['id:retired-fixture'] } },
    feed: { extraRepos: [{ path: retired }, { path: worktree }, { path: repo, displayName: 'Sample' }] }
  }, {
    setups: [{ path: root, kind: 'folder' }, { path: repo, kind: 'folder', projectId: 'github:EXAMPLE/Sample-Repo' },
      { path: retired, repoId: 'retired-fixture' }]
  });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].key, 'github:example/sample-repo');
  assert.equal(projects[0].displayName, 'Sample');
  assert.equal(projects[0].dirs.length, 2);
  assert.equal(githubProjectKey('git@github.com:Example/Sample-Repo.git'), projects[0].key);
  assert.equal(githubProjectKey('ssh://git@github.com/Example/Sample-Repo'), projects[0].key);
  assert.equal(githubProjectKey('https://example.test/github.com/example/sample-repo'), null);
});

test('scanner finds linked and detached worktree commits, branch ancestry and file statuses', async (t) => {
  const { root, repo } = await fixture(t);
  const original = await commit(repo, 'Initial commit', 'source.txt');
  const linked = join(root, 'linked');
  git(repo, 'worktree', 'add', '-b', 'feature', linked);
  await rename(join(linked, 'source.txt'), join(linked, 'renamed\tfile.txt'));
  git(linked, 'add', '-A');
  git(linked, 'commit', '-m', 'Rename file');
  const renamed = git(linked, 'rev-parse', 'HEAD');
  git(linked, 'checkout', '--detach');
  const detached = await commit(linked, 'Detached worktree commit');
  const scan = await scanRepo(repo, 10);
  assert.equal(scan.defaultBranch, 'main');
  assert.equal(scan.commits.length, 3);
  const bySha = new Map(scan.commits.map((item) => [item.sha, item]));
  assert.deepEqual(bySha.get(original).branches, ['feature', 'main']);
  assert.equal(bySha.get(original).isMain, true);
  assert.equal(bySha.get(renamed).isMain, false);
  assert.deepEqual(bySha.get(renamed).diffstat, { files: 1, insertions: 0, deletions: 0 });
  assert.deepEqual(bySha.get(renamed).files, ['renamed\tfile.txt']);
  assert.deepEqual(bySha.get(detached).branches, []);
  assert.deepEqual(bySha.get(detached).diffstat, { files: 1, insertions: 1, deletions: 0 });
  assert.equal(bySha.get(detached).body, 'Fixture commit body');
  assert.equal(await scanRepo(repo, 10, scan), scan);
  assert.deepEqual(await getCommitDetails(repo, renamed),
    [{ path: 'renamed\tfile.txt', insertions: 0, deletions: 0, status: 'R' }]);
  assert.deepEqual(await getCommitDetails(repo, original),
    [{ path: 'source.txt', insertions: 1, deletions: 0, status: 'A' }]);
  assert.equal(await getCommitDetails(repo, 'HEAD'), null);
});

test('summary classification uses changed paths beyond the scanner file preview', async (t) => {
  const { repo } = await fixture(t);
  await mkdir(join(repo, 'src', 'core'), { recursive: true });
  await writeFile(join(repo, 'src', 'core', 'governor.mjs'), 'export const governor = true;\n');
  for (let i = 0; i < 20; i++) await writeFile(join(repo, `guide-${i}.md`), 'Fixture documentation\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Update governor defaults and documentation');
  const { commits } = await scanRepo(repo, 1);
  assert.equal(commits[0].files.length, 20);
  assert.ok(commits[0].files.every((path) => path.endsWith('.md')));
  assert.deepEqual(summarizeDeterministically(commits).highlights, ['Governor core · 1 commit (+21 / -0)']);
});

test('remote provenance joins exact dispatch, normalized session and host-scoped isolated worktree', () => {
  const committedAt = new Date().toISOString();
  const a = {
    decisionId: 'decision-1', dispatchId: 'dispatch-1', sessionId: 'session-1',
    worktreePath: join(tmpdir(), 'fixture-worktree'), isIsolatedWorktree: true, targetHost: 'paired',
    timestamp: committedAt, model: 'fixture-model', harness: 'codex', tier: 'quick', autoOffloaded: true
  };
  const row = { committedAt, provenanceStatus: 'ungoverned_agent' };
  assert.equal(joinRemoteProvenance({ ...row, dispatchId: a.dispatchId }, [a], 'paired').matchSource, 'dispatch_id');
  assert.equal(joinRemoteProvenance({ ...row, sessionId: 'orca_session_id:session-1' }, [a], 'paired').model, 'fixture-model');
  const path = { ...row, worktreePath: a.worktreePath, isIsolatedWorktree: true };
  assert.equal(joinRemoteProvenance(path, [a], 'paired').matchSource, 'isolated_worktree');
  assert.equal(joinRemoteProvenance(path, [a], 'other'), path);
  assert.equal(joinRemoteProvenance(path, [{ ...a, isIsolatedWorktree: false }], 'paired'), path);
  assert.equal(joinRemoteProvenance(path, [{ ...a, timestamp: '2000-01-01T00:00:00Z' }], 'paired'), path);
  assert.equal(joinRemoteProvenance(path, [a, { ...a, decisionId: 'decision-2' }], 'paired'), path);
  const conflict = { ...row, dispatchId: a.dispatchId, sessionId: 'different' };
  assert.equal(joinRemoteProvenance(conflict, [a], 'paired'), conflict);
});

test('scanner excludes checkpoint refs and fills the limit past reachable checkpoints', async (t) => {
  const { repo } = await fixture(t);
  const first = await commit(repo, 'Add export');
  const hidden = git(repo, 'commit-tree', first + '^{tree}', '-p', first, '-m', 'Hidden checkpoint content');
  git(repo, 'update-ref', 'refs/orca/checkpoints/fixture', hidden);
  await commit(repo, 'orca checkpoint ref=refs/orca/checkpoints/fixture');
  const next = await commit(repo, 'Fix export');
  const scan = await scanRepo(repo, 2);
  assert.deepEqual(scan.commits.map(({ sha }) => sha), [next, first]);
  for (const { branches } of scan.commits) assert.deepEqual(branches, ['main']);
});

test('scanner keeps an independent distinct 30-day activity window and ages multi-period counts with unchanged refs', async (t) => {
  const { repo } = await fixture(t);
  const now = Date.parse('2026-01-31T12:00:00Z');
  const hourRecent = '2026-01-31T11:30:00Z';
  const dayRecent = '2026-01-31T00:00:00Z';
  const env = { ...process.env, GIT_AUTHOR_DATE: dayRecent, GIT_COMMITTER_DATE: dayRecent };
  const expired = await commit(repo, 'Expired change', 'sample.txt', '2025-12-25T12:00:00Z');
  const monthOld = await commit(repo, 'Month change', 'sample.txt', '2026-01-12T12:00:00Z');
  const weekOld = await commit(repo, 'Older change', 'sample.txt', '2026-01-28T12:00:00Z');
  const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
  const shas = [];
  for (let i = 0; i < 65; i++) {
    shas.push(gitWithEnv(env, repo, 'commit-tree', tree, '-p', shas.at(-1) ?? weekOld, '-m', `Sample change ${i}`));
  }
  const latestHour = gitWithEnv({ ...process.env, GIT_AUTHOR_DATE: hourRecent, GIT_COMMITTER_DATE: hourRecent },
    repo, 'commit-tree', tree, '-p', shas.at(-1), '-m', 'Recent hour change');
  const checkpoint = gitWithEnv(env, repo, 'commit-tree', tree, '-p', latestHour, '-m', 'orca checkpoint ref=fixture');
  git(repo, 'update-ref', 'refs/heads/main', checkpoint);
  git(repo, 'update-ref', 'refs/heads/other', latestHour);

  const scan = await scanRepo(repo, 60, undefined, now);
  assert.equal(scan.commits.length, 60);
  assert.equal(scan.commits1h, 1);
  assert.equal(scan.commits24h, 66);
  assert.equal(scan.commits7d, 67);
  assert.equal(scan.commits30d, 68);
  assert.ok(!scan.recentShas.some(({ sha }) => sha === expired));
  assert.deepEqual(new Set(scan.recentShas.map(({ sha }) => sha)), new Set([latestHour, ...shas, weekOld, monthOld]));
  const aged = await scanRepo(repo, 60, scan, now + 86400e3);
  assert.equal(aged.commits, scan.commits);
  assert.equal(aged.commits1h, 0);
  assert.equal(aged.commits24h, 0);
  assert.equal(aged.commits7d, 67);
  assert.equal(aged.commits30d, 68);
  const agedMonth = await scanRepo(repo, 60, aged, now + 15 * 86400e3);
  assert.equal(agedMonth.commits7d, 0);
  assert.equal(agedMonth.commits30d, 67);
});

test('main serves the dashboard and streams Git and provenance updates with bounded history', async (t) => {
  const { root, repo } = await fixture(t);
  const first = await commit(repo, 'Initial commit');
  const env = envAt(root, 'main-state');
  const feed = await start(t, {
    feed: { extraRepos: [{ path: repo }], maxTotalCommits: 1, pollIntervalMs: 150 }
  }, env);
  assert.equal(feed.address.address, '127.0.0.1');
  assert.ok((await fetch(feed.url + '/favicon.ico')).status < 400);
  const snapshot = () => fetch(feed.url + '/api/snapshot').then((response) => response.json());
  assert.match(await fetch(feed.url).then((res) => res.text()), /Commit Pulse/);
  assert.match((await fetch(feed.url + '/styles.css')).headers.get('content-type'), /text\/css/);
  assert.equal((await fetch(feed.url + '/%2e%2e%2fpackage.json')).status, 404);
  assert.equal((await fetch(feed.url + '/api/refresh', { method: 'POST', headers: { Origin: 'https://example.test' } })).status, 403);
  const initial = await snapshot();
  assert.equal(initial.commits[0].provenance.status, 'not_recorded');
  assert.equal(initial.commits[0].provenance.model, null);
  assert.equal(initial.commits[0].originHost, 'Local');
  assert.equal(initial.hosts[0].workerSlots, null);
  assert.equal(initial.projects[0].sparkline7d.length, 7);
  const route = '/api/commit/' + encodeURIComponent(initial.projects[0].key) + '/';
  assert.equal((await fetch(feed.url + route + first).then((res) => res.json())).files[0].path, 'sample.txt');
  assert.equal((await fetch(feed.url + route + '-n1')).status, 404);
  const stream = await eventsAt(feed.url + '/api/events');
  t.after(stream.close);
  assert.equal((await stream.next()).type, 'connected');
  const next = await commit(repo, 'New commit', 'new.txt');
  const arrived = await stream.next(({ type, data }) => type === 'commit' && data.commit.sha === next);
  assert.equal(arrived.data.project.key, initial.projects[0].key);
  assert.equal(arrived.data.stats.totalCommitsLoaded, 1);
  assert.equal((await stream.next(({ type }) => type === 'project_updated')).data.project.key, initial.projects[0].key);
  assert.deepEqual((await snapshot()).commits.map(({ sha }) => sha), [next]);
  const bindingEnv = { ORCA_DISPATCH_ID: 'fixture-dispatch' };
  recordLaunchBinding({ dispatchId: bindingEnv.ORCA_DISPATCH_ID, model: 'fixture-model', harness: 'codex' }, { env });
  recordCommitProvenance({ commitSha: next, committedAt: new Date().toISOString(), env: bindingEnv }, { env });
  const updated = await stream.next(({ type, data }) => type === 'commit' && data.commit.provenance.status === 'governed');
  assert.equal(updated.data.commit.provenance.model, 'fixture-model');
  assert.equal(updated.data.stats.offloadedCount, 0);
  assert.equal((await fetch(feed.url + '/api/refresh', { method: 'POST' })).status, 200);
});

test('two-parent Git merges roll up single and multiple models while direct records take precedence', async (t) => {
  const { root, repo } = await fixture(t);
  const env = envAt(root, 'local-merge');
  await commit(repo, 'Base change');
  git(repo, 'switch', '-c', 'topic');
  const a = await commit(repo, 'First change', 'first.txt');
  const b = await commit(repo, 'Second change', 'second.txt');
  const c = await commit(repo, 'Third change', 'third.txt');
  recordLaunchBinding({ dispatchId: 'worker-a', harness: 'codex', model: 'model-a', reasonText: 'Primary model reason.' }, { env });
  recordLaunchBinding({ dispatchId: 'worker-b', harness: 'claude', model: 'model-b', overrideUsed: true,
    callerActor: 'owner', overrideReason: 'Compare output', targetHost: 'paired', autoOffloaded: true }, { env });
  for (const [commitSha, dispatchId] of [[a, 'worker-a'], [b, 'worker-a'], [c, 'worker-b']]) {
    recordCommitProvenance({ commitSha, env: { ORCA_DISPATCH_ID: dispatchId } }, { env });
  }
  git(repo, 'switch', 'main');
  const mainParent = await commit(repo, 'Main-only change', 'main.txt');
  git(repo, 'merge', '--no-ff', 'topic', '-m', 'Merge pull request #507 from example/topic');
  const multi = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-c', 'another-topic');
  const only = await commit(repo, 'One more change', 'last.txt');
  recordCommitProvenance({ commitSha: only, env: { ORCA_DISPATCH_ID: 'worker-a' } }, { env });
  git(repo, 'switch', 'main');
  git(repo, 'merge', '--no-ff', 'another-topic', '-m', 'Merge another topic');
  const single = git(repo, 'rev-parse', 'HEAD');
  const feed = await start(t, { feed: { extraRepos: [{ path: repo }] } }, env, { execGh: () => assert.fail('Local merges use Git') });
  const snapshot = () => fetch(feed.url + '/api/snapshot').then((res) => res.json());
  const data = await snapshot();
  const multiRow = data.commits.find(({ sha }) => sha === multi);
  assert.deepEqual(multiRow.parents, [mainParent, c]);
  assert.deepEqual(new Set(multiRow.mergeConstituentShas), new Set([a, b, c]));
  assert.equal(multiRow.provenance.status, 'governed');
  assert.equal(multiRow.provenance.matchSource, 'pr_merge_rollup');
  assert.equal(multiRow.provenance.model, 'model-a');
  assert.deepEqual(multiRow.provenance.mergedPr, { number: 507, kind: 'github_pr', commitCount: 3,
    attributedCount: 3, unrecordedCount: 0, multiModel: true });
  assert.deepEqual(multiRow.provenance.contributors.map(({ model, shas }) => [model, shas]), [['model-a', [a, b].sort()], ['model-b', [c]]]);
  assert.match(multiRow.provenance.reasonText, /^Merged PR #507 \(3 commits\): model-a \(2 commits\) — Primary model reason\.; model-b \(1 commit\) — Override by owner.*Compare output/);
  const p = data.commits.find(({ sha }) => sha === single).provenance;
  assert.equal(p.matchSource, 'git_merge_rollup');
  assert.equal(p.mergedPr.multiModel, false);
  assert.equal(p.reasonText, 'Merge commit (1 commit): Primary model reason.');
  assert.equal(data.stats.governedCount, 6);
  assert.equal(data.stats.overrideCount, 2);
  assert.equal(data.stats.offloadedCount, 2);
  recordCommitProvenance({ commitSha: multi, env: {} }, { env });
  await fetch(feed.url + '/api/refresh', { method: 'POST' });
  const direct = (await snapshot()).commits.find(({ sha }) => sha === multi).provenance;
  assert.equal(direct.status, 'manual');
  assert.equal(direct.contributors, undefined);
});

test('squash verification runs outside snapshot requests and publishes attributed commits over SSE', { timeout: 8000 }, async (t) => {
  const { root, repo } = await fixture(t);
  const env = envAt(root, 'squash');
  const attributed = await commit(repo, 'Recorded change');
  recordLaunchBinding({ dispatchId: 'worker', harness: 'codex', model: 'verified-model' }, { env });
  recordCommitProvenance({ commitSha: attributed, env: { ORCA_DISPATCH_ID: 'worker' } }, { env });
  const verified = await commit(repo, 'Verified squash (#501)', 'verified.txt');
  const mismatch = await commit(repo, 'Unverified squash (#502)', 'mismatch.txt');
  const missing = await commit(repo, 'No recorded work (#503)', 'missing.txt');
  let release;
  let markStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  t.after(() => release());
  const result = (oid, commits) => ({ stdout: JSON.stringify({ mergeCommit: { oid }, commits: commits.map((oid) => ({ oid })) }) });
  const feed = await start(t, { feed: { extraRepos: [{ path: repo }] } }, env, { execGh: async ([, , number]) => {
    markStarted();
    await gate;
    if (number === '501') return result(verified.toUpperCase(), [attributed, 'b'.repeat(40)]);
    if (number === '502') return result(verified, [attributed]);
    assert.equal(number, '503');
    return result(missing, ['c'.repeat(40)]);
  } });
  await started;
  const get = () => fetch(feed.url + '/api/snapshot', { signal: AbortSignal.timeout(2000) }).then((res) => res.json());
  const before = await get();
  assert.equal(before.commits.find(({ sha }) => sha === verified).provenance.status, 'not_recorded');
  const events = await eventsAt(feed.url + '/api/events');
  t.after(events.close);
  release();
  const { data: update } = await events.next(({ type, data }) => type === 'commit_updated' && data.commit.sha === verified);
  assert.equal(update.commit.provenance.model, 'verified-model');
  assert.match(update.commit.provenance.reasonText, /^Merged PR #501 \(1 of 2 commits recorded\)/);
  assert.equal(update.stats.governedCount, 2);
  assert.equal(update.stats.notRecordedCount, 2);
  await feed.awaitPendingPrLookups();
  const after = await get();
  for (const rejected of [mismatch, missing]) {
    assert.deepEqual(after.commits.find(({ sha }) => sha === rejected).provenance,
      before.commits.find(({ sha }) => sha === rejected).provenance);
  }
  assert.equal(after.commits.find(({ sha }) => sha === verified).provenance.mergedPr.unrecordedCount, 1);
  const cached = await start(t, { feed: { extraRepos: [{ path: repo }] } }, env, { execGh: () => assert.fail('Expected on-disk cache') });
  const restarted = await fetch(cached.url + '/api/snapshot').then((res) => res.json());
  assert.equal(restarted.commits.find(({ sha }) => sha === verified).provenance.model, 'verified-model');
});

test('primary resolves pruned squash constituents from paired ledger and Orca facts', async (t) => {
  const { root, repo } = await fixture(t);
  const date = '2026-01-03T05:05:00Z';
  await commit(repo, 'Base change', 'base.txt', date);
  git(repo, 'switch', '-c', 'pruned');
  const pruned = await commit(repo, 'Work from the paired session', 'pruned.txt', date);
  const reported = await commit(repo, 'Work identified by an exact paired report', 'reported.txt', date);
  git(repo, 'switch', 'main');
  git(repo, 'branch', '-D', 'pruned');
  const merge = await commit(repo, 'Squashed contribution (#512)', 'merge.txt');
  const remoteEnv = envAt(root, 'paired-ledger');
  const primaryEnv = envAt(root, 'primary-ledger');
  await mkdir(remoteEnv.ORCA_DATA_DIR);
  const sqlite = (file, sql) => execFileSync('sqlite3', [join(remoteEnv.ORCA_DATA_DIR, file), sql]);
  sqlite('orchestration.db', `
    CREATE TABLE dispatch_contexts (id TEXT, assignee_orca_session_id TEXT, assignee_handle TEXT,
      follow_up_of_dispatch_id TEXT, retry_of_dispatch_id TEXT, created_at TEXT, completed_at TEXT, status TEXT);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, effects TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE messages (type TEXT, payload TEXT, subject TEXT, body TEXT, created_at TEXT);
    INSERT INTO dispatch_contexts VALUES
      ('offloaded-session','pruned-session',NULL,NULL,NULL,'2026-01-03T05:00:00Z','2026-01-03T05:10:00Z','completed'),
      ('reported-worker',NULL,NULL,NULL,NULL,'2026-01-03T05:00:00Z','2026-01-03T05:10:00Z','completed');
    INSERT INTO worker_dispatches VALUES
      ('reported-worker','sample-repo::${repo.replaceAll("'", "''")}','[]','2026-01-03T05:00:00Z','2026-01-03T05:10:00Z');
    INSERT INTO messages VALUES
      ('worker_done','{"dispatchId":"reported-worker"}','Committed ${reported}','fixture report body','2026-01-03T05:10:00Z');`);
  const row = recordCommitProvenance({ commitSha: pruned, worktreePath: repo, committedAt: date,
    env: { ORCA_AGENT_SESSION_ID: 'pruned-session' } }, { env: remoteEnv, allowEphemeral: true });
  assert.equal(row.provenanceStatus, 'ungoverned_agent');
  await mkdir(primaryEnv.ORCA_GOVERNOR_STATE_DIR);
  const decisions = [
    { action: 'launched', dispatchId: 'offloaded-session', decisionId: 'session-decision', host: 'paired', autoOffloaded: true,
      selected: { id: 'codex/offloaded-model', effort: 'high' } },
    { action: 'launched', dispatchId: 'reported-worker', decisionId: 'report-decision', host: 'paired',
      selected: { id: 'claude/reported-model' } }
  ];
  await writeFile(join(primaryEnv.ORCA_GOVERNOR_STATE_DIR, 'decisions.jsonl'), decisions.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const key = 'fixture-collector-key';
  const extraRepos = [{ path: repo }];
  const collector = await start(t, { feed: { collectorKey: key, extraRepos } }, remoteEnv, { collector: true });
  const raw = await fetch(collector.url + '/api/collector/snapshot', { headers: { Authorization: 'Bearer ' + key } })
    .then((res) => res.json());
  assert(!raw.commits.some(({ sha }) => sha === pruned || sha === reported));
  assert(!raw.provenance.some(({ commitSha }) => commitSha === pruned));
  assert.deepEqual(raw.constituentLookup.map(({ commitSha }) => commitSha), [pruned]);
  assert(!JSON.stringify(raw.constituentLookup).includes(repo));
  const primary = await start(t, { feed: { extraRepos, remoteCollectors: [{ host: 'paired', url: collector.url, key }] } }, primaryEnv, {
    execGh: async () => ({ stdout: JSON.stringify({ mergeCommit: { oid: merge }, commits: [{ oid: pruned }, { oid: reported }] }) })
  });
  const snapshot = await until(() => fetch(primary.url + '/api/snapshot').then((res) => res.json()),
    ({ commits }) => commits.some(({ sha, provenance }) => sha === merge && provenance.mergedPr?.attributedCount === 2));
  const provenance = snapshot.commits.find(({ sha }) => sha === merge).provenance;
  assert.equal(provenance.matchSource, 'pr_merge_rollup');
  assert.deepEqual(provenance.contributors.map(({ model, decisionId, shas }) => [model, decisionId, shas]),
    [['reported-model', 'report-decision', [reported]], ['offloaded-model', 'session-decision', [pruned]]]);
  assert.equal(snapshot.stats.governedCount, 1);
  assert.equal(snapshot.stats.offloadedCount, 1);
});

test('Codex refresh leaves snapshots available and publishes the completed summary through SSE', async (t) => {
  const { root, repo } = await fixture(t);
  await commit(repo, 'Add a downloadable activity report');
  const env = { ...envAt(root, 'main-state'), PATH: root + ':' + process.env.PATH, SUMMARY_FIXTURE: root };
  await writeFile(join(root, 'codex'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = fs.realpathSync(args[2]);
const schema = path.join(args[2], 'schema.json');
const output = path.join(args[2], 'summary.json');
assert.equal(process.cwd(), dir);
assert.deepEqual(args, ['exec', '-C', args[2], '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral',
  '--ignore-user-config', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', '--output-schema', schema, '-o', output, '-']);
assert.deepEqual(JSON.parse(fs.readFileSync(schema, 'utf8')).required, ['text', 'highlights']);
assert.match(fs.readFileSync(0, 'utf8'), /Add a downloadable activity report/);
const root = process.env.SUMMARY_FIXTURE;
fs.writeFileSync(path.join(root, 'started'), dir);
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(root, 'release'))) return;
  clearInterval(timer);
  fs.writeFileSync(output, JSON.stringify({ text: 'You can now download an activity report.',
    highlights: ['Downloadable reports', 'Recent activity in one place'] }));
}, 10);
`, { mode: 0o700 });
  const feed = await start(t, { feed: { extraRepos: [{ path: repo }], summarizer: { mode: 'codex' } } }, env);
  const stream = await eventsAt(feed.url + '/api/events');
  t.after(stream.close);
  const dir = await until(() => readFile(join(root, 'started'), 'utf8').catch(() => null), Boolean);
  const snapshot = () => fetch(feed.url + '/api/snapshot').then((response) => response.json());
  const initial = await snapshot();
  assert.equal(initial.projects[0].summary.mode, 'deterministic');
  await writeFile(join(root, 'release'), '');
  const { data } = await stream.next(({ type }) => type === 'project_updated');
  assert.equal(data.project.key, initial.projects[0].key);
  assert.equal(data.project.summary.mode, 'codex');
  assert.equal(data.project.summary.stale, false);
  assert.deepEqual((await snapshot()).projects[0].summary, data.project.summary);
  await assert.rejects(readFile(join(dir, 'schema.json')), { code: 'ENOENT' });
});

test('active and quiet projects keep their own stats and a timeline commit under a global cap', async (t) => {
  const { root, repo } = await fixture(t);
  const quietRepo = join(root, 'quiet-repo');
  await mkdir(quietRepo);
  git(quietRepo, 'init', '-b', 'main');
  git(quietRepo, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  await commit(quietRepo, '[OPS-15] Add hourly catch-up', 'sample.txt', '2026-11-07T12:00:00Z');
  const quietLatest = await commit(quietRepo, '(OPS-16) Verify scheduled runs', 'sample.txt', '2026-11-08T12:00:00Z');
  for (const hour of ['10', '11', '12']) {
    await commit(repo, `Update export at ${hour}`, 'sample.txt', `2026-11-29T${hour}:00:00Z`);
  }
  const feed = await start(t, {
    feed: { extraRepos: [{ path: repo }, { path: quietRepo }], maxTotalCommits: 2 }
  }, envAt(root, 'timeline-state'), { now: () => Date.parse('2026-11-29T13:00:00Z') });
  const snapshot = await fetch(feed.url + '/api/snapshot').then((r) => r.json());
  assert.equal(snapshot.commits.length, 2);
  assert.equal(snapshot.commits[1].sha, quietLatest);
  assert.equal(snapshot.stats.totalCommitsLoaded, 2);
  const quiet = snapshot.projects.find(({ name }) => name === 'quiet-repo');
  assert.equal(quiet.commits24h, 0);
  assert.equal(quiet.commits7d, 0);
  assert.equal(Date.parse(quiet.lastCommitAt), Date.parse('2026-11-08T12:00:00Z'));
  assert.deepEqual(quiet.sparkline7d, Array(7).fill(0));
  assert.deepEqual(quiet.harnessMix, [{ key: 'not_recorded', label: 'Not Recorded', count: 2 }]);
  assert.match(quiet.summary.text, /^The latest commit was on November 8\..* \(2 commits\)\.$/);
  const active = snapshot.projects.find(({ name }) => name === 'sample-repo');
  assert.equal(active.commits24h, 3);
  assert.equal(active.commits7d, 3);
  assert.equal(active.sparkline7d.reduce((sum, count) => sum + count, 0), 3);
  assert.equal(active.summary.commitCount, 3);
});

test('collector authenticates all routes and bridges remote-only details, duplicates and presence', async (t) => {
  const { root, repo } = await fixture(t);
  const common = await commit(repo, 'Shared commit');
  const remoteRepo = join(root, 'remote-copy');
  git(root, 'clone', repo, remoteRepo);
  git(remoteRepo, 'remote', 'set-url', 'origin', 'git@github.com:example/sample-repo.git');
  git(remoteRepo, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  const remoteOnly = await commit(remoteRepo, 'Collector commit', 'collector.txt');
  const collectorEnv = envAt(root, 'collector-state');
  const localEnv = envAt(root, 'local-state');
  const trackedAt = new Date().toISOString();
  recordLaunchBinding({ dispatchId: 'remote-dispatch', harness: 'codex', model: 'fixture-model', targetHost: 'paired',
    autoOffloaded: true }, { env: localEnv });
  const observed = recordCommitProvenance({
    commitSha: remoteOnly, worktreePath: remoteRepo, host: 'local', committedAt: trackedAt,
    env: { ORCA_DISPATCH_ID: 'remote-dispatch', ORCA_AGENT_SESSION_ID: 'orca_session_id:remote-session' }
  }, { env: collectorEnv, allowEphemeral: true });
  assert.equal(observed.provenanceStatus, 'ungoverned_agent');
  assert.equal(observed.observedSessionId, 'remote-session');
  assert(!JSON.stringify(observed).includes(remoteRepo));
  const pathBinding = {
    timestamp: trackedAt, isIsolatedWorktree: true, worktreePath: remoteRepo, targetHost: 'paired'
  };
  assert.equal(joinRemoteProvenance(observed, [pathBinding], 'paired').matchSource, 'isolated_worktree');
  const key = 'fixture-shared-value';
  await assert.rejects(startFeedServer({ feed: {} }, { collector: true, env: collectorEnv }), /collectorKey/);
  saveConfig({ feed: { collectorKey: key, extraRepos: [{ path: remoteRepo }], maxTotalCommits: 1, pollIntervalMs: 150 } }, collectorEnv);
  const collector = await start(t, readConfig(collectorEnv), collectorEnv, {
    collector: true,
    readCapacity: () => ({ hosts: { local: { available: true, workerSlots: { active: 1, limit: 3, remaining: 2 } } } })
  });
  const collectorApi = collector.url + '/api/collector/';
  const project = encodeURIComponent('github:example/sample-repo');
  for (const path of ['snapshot', 'events', 'commit/' + project + '/' + remoteOnly]) {
    assert.equal((await fetch(collectorApi + path)).status, 401);
    assert.equal((await fetch(collectorApi + path, { headers: { Authorization: 'Bearer wrong-value' } })).status, 401);
  }
  const auth = { Authorization: 'Bearer ' + key };
  const raw = await fetch(collectorApi + 'snapshot', { headers: auth }).then((res) => res.json());
  assert.equal(raw.provenance[0].observedDispatchId, 'remote-dispatch');
  assert.equal(raw.host.freeDiskGib, 48);
  assert.equal((await fetch(collectorApi + 'snapshot', { method: 'POST', headers: auth })).status, 405);
  const collectorEvents = await eventsAt(collectorApi + 'events', auth);
  t.after(collectorEvents.close);
  assert.equal((await collectorEvents.next()).type, 'connected');
  assert.equal((await collectorEvents.next()).type, 'snapshot');

  saveConfig({
    feed: {
      extraRepos: [{ path: repo }], hostLabels: { local: 'Primary' },
      remoteCollectors: [{ host: 'paired', label: 'Paired', url: collector.url, key }], pollIntervalMs: 150
    }
  }, localEnv);
  const config = readConfig(localEnv);
  assert.equal(config.feed.remoteCollectors[0].key, key);
  for (const env of [localEnv, collectorEnv]) {
    const displayed = execFileSync(process.execPath, ['bin/orca-governor.mjs', 'config'], { env, encoding: 'utf8' });
    assert(!displayed.includes(key));
  }
  const main = await start(t, config, localEnv, {
    readCapacity: () => ({ hosts: {
      local: { available: true, workerSlots: { active: 2, limit: 4, remaining: 2 } },
      [hostRef('paired')]: { available: false, workerSlots: { active: 0, limit: 3, remaining: null } }
    } })
  });
  const snapshot = () => fetch(main.url + '/api/snapshot').then((r) => r.json());
  const merged = await until(snapshot, ({ commits }) => commits?.some(({ sha, provenance }) =>
    sha === remoteOnly && provenance.matchSource === 'dispatch_id'));
  assert.equal(merged.commits.length, 2);
  const paired = merged.hosts.find(({ id }) => id === 'paired');
  assert.equal(paired.online, true);
  assert.ok(paired.lastSeenAt);
  assert.deepEqual(paired.workerSlots, { active: 1, limit: 3, remaining: 2 });
  assert.deepEqual(merged.hosts[0].workerSlots, { active: 2, limit: 4, remaining: 2 });
  assert.equal(merged.projects.length, 1);
  assert.deepEqual(merged.projects[0].hosts, ['Primary', 'Paired']);
  assert.deepEqual(merged.commits.find((c) => c.sha === common).sourceHosts, ['Primary', 'Paired']);
  const remote = merged.commits.find((c) => c.sha === remoteOnly);
  assert.deepEqual(remote.sourceHosts, ['Paired']);
  assert.equal(remote.originHost, 'Paired');
  assert.equal(remote.provenance.autoOffloaded, true);
  assert.equal(remote.provenance.matchSource, 'dispatch_id');
  assert.equal(merged.stats.offloadedCount, 1);
  const detail = await fetch(main.url + '/api/commit/' + project + '/' + remoteOnly).then((res) => res.json());
  assert.equal(detail.files[0].path, 'collector.txt');
  assert.equal(detail.provenance.model, 'fixture-model');
  const liveSha = await commit(remoteRepo, 'New remote change', 'remote.txt');
  await collectorEvents.next(({ type, data }) => type === 'snapshot' && data.commits.some(({ sha }) => sha === liveSha));
  await until(snapshot, (data) => data.commits.some(({ sha }) => sha === liveSha));
  collectorEvents.close();
  await collector.close();
  const offline = await until(snapshot, (data) => !data.hosts.find(({ id }) => id === 'paired')?.online);
  assert.equal(offline.commits.length, 3);
  assert.equal((await fetch(main.url + '/api/commit/' + project + '/' + remoteOnly)).status, 503);
  const missedSha = await commit(remoteRepo, 'Commit while disconnected', 'missed.txt');
  await start(t, { feed: { collectorKey: key, extraRepos: [{ path: remoteRepo }], pollIntervalMs: 150 } },
    collectorEnv, { collector: true, port: collector.address.port });
  const reconnected = await until(snapshot, (data) => data.commits.some(({ sha }) => sha === missedSha));
  assert.equal(reconnected.hosts.find(({ id }) => id === 'paired').online, true);
});

test('a renamed collector repo contributes activity, provenance and details to the primary project', async (t) => {
  const { root, repo } = await fixture(t);
  const now = () => Date.parse('2026-02-08T12:00:00Z');
  const oldKey = 'github:example/old-repo';
  const newKey = 'github:example/new-repo';
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/example/new-repo.git');
  const earlier = await commit(repo, 'Earlier shared change', 'sample.txt', '2026-02-06T12:00:00Z');
  const shared = await commit(repo, 'Recent shared change', 'sample.txt', '2026-02-08T10:00:00Z');
  const copy = join(root, 'collector-copy');
  git(root, 'clone', repo, copy);
  git(copy, 'remote', 'set-url', 'origin', 'https://github.com/example/old-repo.git');
  git(copy, 'switch', '-c', 'paired-topic');
  git(copy, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  const pairedOnly = await commit(copy, 'Paired-only change', 'paired.txt', '2026-02-08T11:00:00Z');

  const collectorEnv = envAt(root, 'collector-state');
  recordLaunchBinding({ dispatchId: 'fixture-dispatch', decisionId: 'fixture-decision', harness: 'codex',
    overrideUsed: true, overrideReason: 'Compare output' }, { env: collectorEnv });
  const provenance = recordCommitProvenance({ commitSha: shared, projectId: oldKey, env: { ORCA_DISPATCH_ID: 'fixture-dispatch' } },
    { env: collectorEnv });
  assert.equal(provenance.provenanceStatus, 'governed');

  const key = 'fixture-collector-key';
  const collector = await start(t, { feed: { collectorKey: key, extraRepos: [{ path: copy }], maxCommitsPerRepo: 2 } },
    collectorEnv, { collector: true, now });
  const headers = { Authorization: 'Bearer ' + key };
  const raw = await fetch(collector.url + '/api/collector/snapshot', { headers }).then((res) => res.json());
  assert.deepEqual(raw.projects[0].recentShas.map(({ sha }) => sha), [pairedOnly, shared, earlier]);
  const stream = await eventsAt(collector.url + '/api/collector/events', headers);
  t.after(stream.close);
  const event = await stream.next(({ type }) => type === 'snapshot');
  assert.ok(!JSON.stringify(event).includes('recentShas'));
  stream.close();

  const main = await start(t, { feed: { extraRepos: [{ path: repo }], hostLabels: { local: 'Primary' },
    remoteCollectors: [{ host: 'paired', label: 'Paired', url: collector.url, key }] } }, envAt(root, 'primary-state'), { now });
  const data = await until(() => fetch(main.url + '/api/snapshot').then((res) => res.json()),
    ({ commits }) => commits.some(({ sha }) => sha === pairedOnly));
  assert.deepEqual(data.projects.map(({ key }) => key), [newKey]);
  assert.deepEqual(data.projects[0].hosts, ['Primary', 'Paired']);
  assert.equal(data.projects[0].commits24h, 2);
  assert.equal(data.projects[0].commits7d, 3);
  assert.equal(data.projects[0].diffstat.files, 3);
  assert.equal(data.projects[0].sparkline7d.reduce((a, b) => a + b), 3);
  assert.deepEqual(data.commits.map(({ sha }) => sha), [pairedOnly, shared, earlier]);
  const row = data.commits.find(({ sha }) => sha === shared);
  assert.deepEqual(row.sourceHosts, ['Primary', 'Paired']);
  assert.ok(row.branches.includes('main') && row.branches.includes('paired-topic'));
  assert.equal(row.provenance.status, 'governed');
  assert.equal(row.provenance.decisionId, 'fixture-decision');
  assert.equal(row.provenance.overrideReason, 'Compare output');
  const detail = await fetch(main.url + '/api/commit/' + encodeURIComponent(newKey) + '/' + pairedOnly).then((res) => res.json());
  assert.equal(detail.files[0].path, 'paired.txt');
  assert.ok(!/distinctWindowCommits|recentShas/.test(JSON.stringify(data)));
});

test('rename inference requires verified history and protects owners and separately published projects', () => {
  const now = Date.parse('2026-02-08T12:00:00Z');
  const oldKey = 'github:example/old-repo';
  const newKey = 'github:example/new-repo';
  const otherKey = 'github:another-example/old-repo';
  const aliases = { [oldKey]: newKey, [otherKey]: newKey };
  const time = (id) => new Date(now - id * 60000).toISOString();
  const row = (id, committedAt = time(id)) => ({ sha: id.toString(16).padStart(40, '0'), committedAt });
  const run = (left, right, { key = oldKey, recentShas = [], ...feed } = {}, github = []) => {
    const source = (projectKey, commits, id, recent = []) => ({ host: { id, label: id }, provenance: [],
      projects: [{ key: projectKey, name: projectKey.split('/').at(-1), recentShas: recent }], commits: commits.map((entry) =>
        ({ ...entry, projectKey, subject: 'Sample change', branches: ['main'] })) });
    return buildSnapshot({ snapshot: source(newKey, left, 'local') }, [
      { remote: { host: 'paired' }, snapshot: source(key, right, 'paired', recentShas) }
    ], normalizeConfig({ feed }), { summarize() {} }, now, null, false, github);
  };
  const keys = (snapshot) => snapshot.projects.map(({ key }) => key).sort();
  const split = [newKey, oldKey];
  const left = [row(1), row(4), row(5)];
  const right = [row(2), row(3), row(4)];
  assert.deepEqual(keys(run(left, [row(2), row(3)], { repoAliases: aliases })), split);
  assert.deepEqual(keys(run(left, right)), split);
  assert.deepEqual(keys(run(left, right, { repoAliases: { [newKey]: oldKey } })), [oldKey]);
  assert.deepEqual(keys(run(left, [row(4, time(8))])), split);
  assert.deepEqual(keys(run(left, [row(1), row(6), row(7)])), [newKey]);
  assert.deepEqual(keys(run(left, right, { recentShas: [row(5)] })), [newKey]);
  assert.deepEqual(keys(run(left, [row(3), row(4)])), [newKey]);
  assert.deepEqual(keys(run(left, [row(3), row(4)], { remotePublish: { publicProjects: [oldKey] } })), [oldKey]);
  const hosted = run(left, [row(3), row(4)], { repoAliases: aliases, remotePublish: {
    enabled: true, url: 'https://hub.example.test', key: 'fixture-key', publicProjects: [newKey]
  } });
  assert.deepEqual(keys(hosted), split);
  assert.equal(hosted.commits.find((commit) => commit.sha === row(3).sha).projectKey, oldKey);
  assert.deepEqual(keys(run(left, left, { key: otherKey, repoAliases: aliases })), [otherKey, newKey]);
  assert.deepEqual(keys(run(left, left, { repoAliases: aliases, remotePublish: { publicProjects: split } })), split);

  const merged = run(left, right, { recentShas: [row(5)] }, [{ ...row(6), projectKey: oldKey, projectName: 'old-repo',
    originHost: 'github', subject: 'GitHub change', branches: ['main'] }]);
  assert.equal(merged.projects[0].commits1h, 6);
  assert.equal(merged.projects[0].commits24h, 6);
  assert.equal(merged.projects[0].commits7d, 6);
  assert.equal(merged.projects[0].commits30d, 6);
  assert.equal(merged.stats.commits1h, 6);
  assert.equal(merged.stats.commits24h, 6);
  assert.equal(merged.stats.commits7d, 6);
  assert.equal(merged.stats.commits30d, 6);
  assert.equal(merged.distinctWindowCommits.length, 6);
  assert.ok(!JSON.stringify(merged).includes('distinctWindowCommits'));

  const multi = run(
    [row(1, new Date(now - 20 * 60000).toISOString()), row(2, new Date(now - 5 * 3600e3).toISOString())],
    [row(1, new Date(now - 20 * 60000).toISOString()), row(3, new Date(now - 3 * 86400e3).toISOString())],
    { recentShas: [row(4, new Date(now - 18 * 86400e3).toISOString()), row(5, new Date(now - 35 * 86400e3).toISOString())] },
    [{ ...row(6, new Date(now - 10 * 86400e3).toISOString()), projectKey: oldKey, projectName: 'old-repo',
      originHost: 'github', subject: 'GitHub 10d change', branches: ['main'] }]
  );
  assert.equal(multi.projects[0].commits1h, 1);
  assert.equal(multi.projects[0].commits24h, 2);
  assert.equal(multi.projects[0].commits7d, 3);
  assert.equal(multi.projects[0].commits30d, 5);
  assert.equal(multi.stats.commits1h, 1);
  assert.equal(multi.stats.commits24h, 2);
  assert.equal(multi.stats.commits7d, 3);
  assert.equal(multi.stats.commits30d, 5);
  assert.equal(multi.distinctWindowCommits.length, 5);
  assert.equal(multi.projects[0].sparkline7d.reduce((a, b) => a + b), 3);
  assert.ok(!/distinctWindowCommits|recentShas/.test(JSON.stringify(multi)));
});

test('collector joins paired Orca session facts with primary decisions and verifies reported Git prefixes', async (t) => {
  const { root, repo } = await fixture(t);
  const date = '2026-01-03T05:05:00Z';
  const historical = await commit(repo, 'Historical change', 'history.txt', date);
  const prefix = historical.slice(0, Math.max(7, historical.search(/[a-f]/) + 1));
  const routed = await commit(repo, 'Late tracked change', 'routed.txt', date);
  const direct = await commit(repo, 'Direct agent change', 'direct.txt', date);
  const override = await commit(repo, 'Paired override change', 'override.txt', date);
  const collectorEnv = envAt(root, 'collector');
  const localEnv = envAt(root, 'primary');
  await writeFile(collectorEnv.ORCA_CLI_COMMAND, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify({
    ok: true, result: { setups: [{ path: repo, repoId: 'repo-fixture' }] }
  })) + ')\n', { mode: 0o700 });
  await mkdir(collectorEnv.ORCA_DATA_DIR);
  const sqlite = (file, sql) => execFileSync('sqlite3', [join(collectorEnv.ORCA_DATA_DIR, file), sql]);
  sqlite('agent-session-domain.db', `
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    INSERT INTO agent_session_records VALUES ('direct-session',
      '{"provider":"antigravity","options":{"model":"gemini-fixture","effort":"high"},"prompt":"fixture prompt sentinel"}');`);
  sqlite('orchestration.db', `
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT, assignee_handle TEXT,
      follow_up_of_dispatch_id TEXT, retry_of_dispatch_id TEXT, created_at TEXT, completed_at TEXT, status TEXT);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, effects TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE remote_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, last_report TEXT,
      created_at TEXT, updated_at TEXT, status TEXT);
    CREATE TABLE messages (type TEXT, payload TEXT, subject TEXT, body TEXT, created_at TEXT);
    INSERT INTO dispatch_contexts VALUES
      ('paired-launch','routed-session',NULL,NULL,NULL,'2026-01-03T05:00:00Z','2026-01-03T05:08:00Z','completed'),
      ('paired-override',NULL,NULL,NULL,NULL,'2026-01-03T05:00:00Z','2026-01-03T05:08:00Z','completed');
    INSERT INTO worker_dispatches VALUES
      ('paired-launch','repo-fixture::${repo.replaceAll("'", "''")}','[]','2026-01-03T05:00:00Z','2026-01-03T05:08:00Z');
    INSERT INTO messages VALUES
      ('worker_done','{"dispatchId":"paired-launch"}','Committed ${prefix}',
      'fixture report sentinel','2026-01-03T05:08:00Z');`);
  for (const [commitSha, sessionId] of [[routed, 'routed-session'], [direct, 'direct-session']]) {
    recordCommitProvenance({ commitSha, committedAt: date, env: { ORCA_AGENT_SESSION_ID: sessionId } }, { env: collectorEnv });
  }
  recordLaunchBinding({ dispatchId: 'paired-override', decisionId: 'override-decision', host: 'local',
    harness: 'codex', model: 'fixture-model', effort: 'high', overrideUsed: true }, { env: collectorEnv });
  const exact = recordCommitProvenance({ commitSha: override, committedAt: date, host: 'local',
    env: { ORCA_DISPATCH_ID: 'paired-override' } }, { env: collectorEnv });
  assert.equal(exact.provenanceStatus, 'governed');
  assert.equal(exact.callerActor, null);
  assert.equal(exact.placementHost, 'local');
  await mkdir(localEnv.ORCA_DATA_DIR);
  execFileSync('sqlite3', [join(localEnv.ORCA_DATA_DIR, 'orchestration.db'), `
    CREATE TABLE remote_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, last_report TEXT,
      created_at TEXT, updated_at TEXT, status TEXT, creator_handle TEXT);
    INSERT INTO remote_dispatches VALUES ('paired-override',NULL,NULL,NULL,NULL,'completed','bot:bot-alpha');`]);
  await mkdir(localEnv.ORCA_GOVERNOR_STATE_DIR);
  await writeFile(join(localEnv.ORCA_GOVERNOR_STATE_DIR, 'decisions.jsonl'), JSON.stringify({
    action: 'launched', dispatchId: 'paired-launch', decisionId: 'paired-decision', host: 'paired',
    selected: { id: 'claude/claude-opus-5-5', effort: 'high' }, tier: 'fable_complex', downgradeReason: 'model_redirected'
  }) + '\n');
  const key = 'fixture-key';
  const collectorConfig = { feed: { collectorKey: key } };
  const collector = await start(t, normalizeConfig(collectorConfig), collectorEnv, { collector: true });
  const raw = await fetch(collector.url + '/api/collector/snapshot', {
    headers: { Authorization: 'Bearer ' + key }
  }).then((response) => response.json());
  assert.deepEqual(Object.keys(raw.orcaFacts).sort(), ['dispatchWorktrees', 'sessionDispatches', 'sessionModels']);
  assert(!JSON.stringify(raw.orcaFacts).includes('sentinel'));
  assert(!JSON.stringify(raw.orcaFacts).includes(repo));
  assert.equal(raw.orcaFacts.dispatchWorktrees['paired-launch'].resolvedPrefixes[prefix], historical);
  assert.equal(raw.orcaFacts.dispatchWorktrees['paired-override'].creatorActor, null);
  const config = normalizeConfig({ feed: { hostLabels: { local: 'Primary', paired: 'Paired runner' },
    remoteCollectors: [{ host: 'paired', url: collector.url, key }] } });
  const primary = await start(t, config, localEnv);
  const snapshot = await until(() => fetch(primary.url + '/api/snapshot').then((response) => response.json()),
    ({ commits }) => commits?.some(({ sha, provenance }) =>
      sha === historical && provenance.matchSource === 'historical_worker_report') &&
      commits.some(({ sha, provenance }) => sha === routed && provenance.matchSource === 'orca_session_dispatch') &&
      commits.some(({ sha, provenance }) => sha === direct && provenance.model === 'gemini-fixture'));
  assert.equal(snapshot.commits.length, 4);
  for (const { sourceHosts } of snapshot.commits) assert.deepEqual(sourceHosts, ['Paired runner']);
  const commits = new Map(snapshot.commits.map((row) => [row.sha, row.provenance]));
  assert.equal(commits.get(historical).matchSource, 'historical_worker_report');
  assert.equal(commits.get(historical).placementHost, hostRef('paired'));
  assert.equal(commits.get(routed).matchSource, 'orca_session_dispatch');
  assert.equal(commits.get(routed).model, 'claude-opus-5-5');
  const resolved = commits.get(override);
  assert.equal(resolved.status, 'governed');
  assert.equal(resolved.matchSource, 'dispatch_id');
  assert.equal(resolved.callerActor, 'bot-alpha');
  assert.equal(resolved.placementHost, hostRef('paired'));
  assert.equal(resolved.reasonText, 'Override by bot-alpha (governor did not choose): requested Codex / fixture-model (high) — no override reason recorded. Placed on Paired runner.');
  assert.deepEqual([commits.get(direct).status, commits.get(direct).harness, commits.get(direct).model, commits.get(direct).effort],
    ['ungoverned_agent', 'antigravity', 'gemini-fixture', 'high']);
  assert.equal(snapshot.stats.governedCount, 3);
  assert.equal(snapshot.stats.offloadedCount, 3);
  assert.equal(snapshot.stats.ungovernedAgentCount, 1);
  assert.deepEqual(snapshot.stats.harnessBreakdown.find(({ key }) => key === 'ungoverned_agent'),
    { key: 'ungoverned_agent', label: 'Ungoverned Agent', count: 1 });
});

test('offloaded KPI counts paired placements and paired origins for governed commits only', async (t) => {
  const { root, repo } = await fixture(t);
  const env = envAt(root, 'placements');
  const config = { hosts: { paired: { maxConcurrent: 3 } }, feed: {
    extraRepos: [{ path: repo }], hostLabels: { local: 'Primary', paired: 'Paired runner' }
  } };
  const placements = [
    { name: 'paired-placement', targetHost: 'paired', host: 'local' },
    { name: 'paired-origin', targetHost: 'local', host: 'paired' },
    { name: 'local', targetHost: 'local', host: 'local' },
    { name: 'unknown', targetHost: 'unconfigured', host: 'unconfigured' },
    { name: 'automatic', targetHost: 'local', host: 'local', autoOffloaded: true }
  ];
  const shas = {};
  for (const { name, targetHost, host, autoOffloaded = false } of placements) {
    const sha = shas[name] = await commit(repo, name);
    recordLaunchBinding({ dispatchId: name, targetHost, autoOffloaded }, { env });
    recordCommitProvenance({ commitSha: sha, host, env: { ORCA_DISPATCH_ID: name } }, { env });
  }
  const manual = await commit(repo, 'Manual paired change');
  recordCommitProvenance({ commitSha: manual, host: 'paired', env: {} }, { env });
  const main = await start(t, config, env);
  const snapshot = await fetch(main.url + '/api/snapshot').then((response) => response.json());
  assert.equal(snapshot.stats.governedCount, 5);
  assert.equal(snapshot.stats.manualCount, 1);
  assert.equal(snapshot.stats.offloadedCount, 3);
  const bySha = new Map(snapshot.commits.map((row) => [row.sha, row]));
  assert.equal(bySha.get(shas['paired-placement']).originHost, 'Primary');
  assert.equal(bySha.get(shas['paired-placement']).provenance.placementHost, hostRef('paired'));
  assert.equal(bySha.get(shas['paired-origin']).originHost, 'Paired runner');
  assert.equal(bySha.get(shas['paired-origin']).provenance.placementHost, 'local');
});

test('a failing event stream keeps authenticated collectors online while snapshots are reachable', async (t) => {
  const { root, repo } = await fixture(t);
  const sha = await commit(repo, 'Add remote reporting');
  const key = 'fixture-collector-key';
  const collector = await start(t, { feed: { collectorKey: key, extraRepos: [{ path: repo }] } },
    envAt(root, 'stream-collector'), { collector: true });
  const log = t.mock.method(console, 'error', () => {});
  let snapshots = 0;
  const main = await start(t, {
    feed: { remoteCollectors: [
      { host: 'paired', url: collector.url, key },
      { host: 'unauthorized', url: collector.url, key: 'fixture-wrong-key' }
    ] }
  }, envAt(root, 'stream-main'), {
    async fetcher(url, options) {
      if (url.endsWith('/events')) throw new Error('Fixture failure mentioning ' + key);
      const response = await fetch(url, options);
      if (response.ok) snapshots++;
      return response;
    }
  });
  await until(() => log.mock.calls.map(({ arguments: args }) => args.join(' ')), (lines) =>
    lines.some((line) => /paired events: connection failed/.test(line)) &&
    lines.some((line) => /unauthorized snapshot: HTTP 401/.test(line)) && snapshots >= 2);
  const data = await fetch(main.url + '/api/snapshot').then((r) => r.json());
  assert.equal(data.hosts.find(({ id }) => id === 'paired').online, true);
  assert.equal(data.hosts.find(({ id }) => id === 'unauthorized').online, false);
  assert.equal(data.commits[0].sha, sha);
  assert.equal(data.commits[0].originHost, 'paired');
  assert(!JSON.stringify(log.mock.calls.map(({ arguments: args }) => args)).includes(key));
});

test('summaries stay deterministic and never send repository data to OpenRouter', async (t) => {
  const { root } = await fixture(t);
  const commits = [{ sha: 'a'.repeat(40), subject: 'Fix export', diffstat: { files: 2, insertions: 4, deletions: 1 } }];
  const summary = summarizeDeterministically(commits, 'fixture-date');
  assert.equal(summary.mode, 'deterministic');
  assert.equal(summary.filesChanged, 2);
  assert.match(summary.highlights[0], /Project tooling · 1 commit/);
  assert.equal(summary.text, 'Recent changes in project tooling focused on fixing export (1 commit).');
  const themes = summarizeDeterministically([
    { subject: 'Merge pull request #41 from example/feature' },
    { subject: '[PRJ-29] Add a live feed', diffstat: { files: 2, insertions: 15669, deletions: 190 } },
    { subject: '(PRJ-30) Add provenance tracking' },
    { subject: 'PRJ-31: fix(ui): favicon' },
    { subject: 'Fix favicon.' }
  ]);
  assert.deepEqual(themes.highlights, ['Project tooling · 4 commits (+15,669 / -190)']);
  assert.equal(themes.text, 'Recent changes in project tooling focused on adding a live feed, adding provenance tracking, and fixing favicon (4 commits).');
  assert.match(summarizeDeterministically([{ subject: 'Merge pull request #41 from example/feature' }]).text, /integrating branches/);
  const settings = { mode: 'openrouter', openRouterModel: 'example/model', minRefreshIntervalMs: 120000, maxDailyCostUsd: 0.01 };
  let calls = 0;
  const opts = {
    stateDir: root, env: { OPENROUTER_API_KEY: 'fixture-value' },
    fetcher: async (url, request) => {
      calls++;
      assert.match(url, /openrouter\.ai/);
      const body = JSON.parse(request.body);
      assert.equal(body.provider.max_price.request, 0);
      assert.equal(body.model, settings.openRouterModel);
      return Response.json({
        usage: { cost: 0.009 },
        choices: [{ message: { content: JSON.stringify({ text: 'Export handling was fixed.', highlights: ['Export fix', 'Two file changes'] }) } }]
      });
    }
  };
  const summarizer = createSummarizer(settings, opts);
  assert.equal(summarizer.summarize('fixture', commits).mode, 'deterministic');
  assert.equal(summarizer.summarize('fixture', commits).mode, 'deterministic');
  const next = [{ ...commits[0], sha: 'b'.repeat(40) }];
  assert.equal(summarizer.summarize('fixture', next).mode, 'deterministic');
  assert.equal(summarizer.summarize('second', next).mode, 'deterministic');
  const restarted = createSummarizer(settings, opts);
  assert.equal(restarted.summarize('fixture', commits).mode, 'deterministic');
  assert.equal(calls, 0);
  summarizer.close();
  restarted.close();
});
