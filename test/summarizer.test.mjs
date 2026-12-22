import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { summarizeDeterministically, createSummarizer } from '../src/feed/summarizer.js';

const commit = (subject, files = ['src/feed/ui/app.js'], day = '2026-12-15T12:00:00Z') => ({
  subject, files, committedAt: day, diffstat: { files: files.length, insertions: 12, deletions: 2 }
});

test('synthesizes clean project summaries and concise non-repeating area highlights', () => {
  const commits = [commit('Merge pull request #99 from team/topic'), commit('[TICKET-123] feat(ui): Harden dashboard cards (#99)'),
    commit('PLA-34: fix(menu): Harden dashboard cards', ['src/feed/ui/styles.css']),
    commit('test: Verify GitHub run names', ['test/summarizer.test.mjs']), commit('Docs: Update the launch guide', ['docs/guide.md'])];
  const summary = summarizeDeterministically(commits, '2026-12-16T12:00:00Z');
  assert.equal(summary.text, 'Recent changes in dashboard UI, tests, and documentation focused on improving dashboard cards, verifying GitHub run names, and updating the launch guide (4 commits).');
  assert.deepEqual(summary.highlights, [
    'Dashboard UI · 2 commits (+24 / -4)', 'Tests · 1 commit (+12 / -2)', 'Documentation · 1 commit (+12 / -2)'
  ]);
});

test('strips conventional prefixes, build labels and case-insensitive tickets in any position', () => {
  const title = 'Refresh the timeline after a new commit';
  const updatedAt = '2026-12-16T12:00:00Z';
  const expected = summarizeDeterministically([commit(title)], updatedAt);
  for (const subject of [
    'fix(feed): [TICKET-125] Refresh the timeline after a new commit',
    `[AIE-2241] feat(feed)!: PLA-34: (CHUNKY-878) fix(feed): ${title}`,
    `gIr-164: fix(feed): (CHUNKY-878) feat: [aie-2241] ${title} (#506) (PLA-34)`,
    `Build 1141 (Wave 148): fix: ${title} (chunky-880)`,
    `Build 1141 (Wave 148): ${title} (CHUNKY-880)`,
    'Refresh the timeline PLA-34 after [#506] a new commit'
  ]) {
    const summary = summarizeDeterministically([commit(subject)], updatedAt);
    assert.equal(summary.text, expected.text, subject);
    assert.deepEqual(summary.highlights, expected.highlights, subject);
  }
});

test('mentions a single area once and phrases imperative subjects as gerunds', () => {
  const paths = ['spec/exports_spec.rb'];
  const summary = summarizeDeterministically([
    commit('Fix all rule regressions (CHUNKY-880)', paths),
    commit('Wait for github run-name verification', paths),
    commit('Update tests', paths)
  ], '2026-12-16T12:00:00Z');
  assert.equal(summary.text, 'Recent changes in tests focused on fixing all rule regressions and waiting for GitHub run-name verification (3 commits).');
  assert.deepEqual(summary.highlights, ['Tests · 3 commits (+36 / -6)']);
});

test('uses the changed code modules and requires a docs-only or docs-heavy change for Documentation', () => {
  const docs = ['CHANGELOG.md', 'README.md', 'docs/guide', 'docs/faq.md'];
  const testCases = [
    [['src/core/config.mjs', ...docs], 'Governor core'],
    [[{ path: 'src/feed/summarizer.js' }, 'CHANGELOG.md'], 'Live feed'],
    [['lib/package/event_queue/handler.rb', 'docs/setup.md'], 'Event queue'],
    [['src/build/bundle.ts', 'CHANGELOG.md'], 'Build'],
    [['src/dashboard-ui/module.js'], 'Dashboard module'],
    [['src/panel.tsx'], 'Dashboard UI'],
    [['.github/workflows/check.yml'], 'Workflows'],
    [['bin/launch'], 'CLI'],
    [[...docs, 'metadata.json'], 'Documentation'],
    [[...docs.slice(0, 2), '.github/workflows/check.yml'], 'Workflows']
  ];
  for (const [paths, area] of testCases) {
    const summary = summarizeDeterministically([commit('docs: Refresh the dashboard layout', paths)]);
    assert.deepEqual(summary.highlights, [`${area} · 1 commit (+12 / -2)`]);
  }
});

test('handles quiet, single-commit, and empty repositories with complete sentences', () => {
  const quiet = summarizeDeterministically([commit('Build 1137 (Wave 147): refactor: Tune observer', ['lib/observer.js'], '2026-11-01T12:00:00Z')], '2026-12-16T12:00:00Z');
  assert.match(quiet.text, /^The latest commit was on November 1\./);
  assert.match(quiet.text, /\.$/);
  assert.match(summarizeDeterministically([commit('fix: fix server')]).text, /\.$/);
  assert.equal(summarizeDeterministically([]).text, 'No commits to summarize.');
});

test('default summaries never make network calls', () => {
  let calls = 0;
  const summarizer = createSummarizer({ mode: 'deterministic' }, { stateDir: '/tmp', env: { OPENROUTER_API_KEY: 'unused' }, fetcher: () => calls++ });
  assert.equal(summarizer.summarize('repo', [commit('feat: Add feed')]).mode, 'deterministic');
  assert.equal(calls, 0);
  summarizer.close();
});

const now = Date.parse('2026-12-16T12:00:00Z');
const row = (sha, subject = 'feat: Add a downloadable activity report') => ({ ...commit(subject), sha });
const report = { text: 'You can now download an activity report. It includes recent changes at a glance.',
  highlights: ['Downloadable activity report', 'Recent changes at a glance'] };
const filter = { text: 'You can now filter the report by date. That makes older changes easier to find.',
  highlights: ['Report date filters', 'Easier access to older changes'] };

async function codexFixture(t, settings = {}, options = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'governor-summarizer-test-'));
  const file = join(stateDir, 'project-summaries.json');
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const open = (overrides = {}) => {
    const summarizer = createSummarizer({ mode: 'codex', ...settings }, { stateDir, now: () => now, ...options, ...overrides });
    t.after(() => summarizer.close());
    return summarizer;
  };
  return { open, file };
}

test('persists Codex summaries, reuses the top 60 non-merge SHA fingerprint, and refreshes after cooldown', async (t) => {
  let time = now;
  let calls = 0;
  const { open, file } = await codexFixture(t, { minRefreshIntervalMs: 180000 }, {
    now: () => time, runCodex: () => ++calls === 1 ? JSON.stringify(report) : JSON.stringify(filter)
  });
  const commits = Array.from({ length: 61 }, (_, i) => row(String(i)));
  const summarizer = open();
  assert.equal(summarizer.summarize('repo', commits).mode, 'deterministic');
  assert.equal(calls, 0);
  await flush();
  const first = summarizer.summarize('repo', commits);
  assert.deepEqual(first, { ...report, mode: 'codex', model: 'gpt-6-luna', stale: false, staleReason: null,
    updatedAt: new Date(now).toISOString(), commitCount: 60, filesChanged: 60, insertions: 720, deletions: 120 });
  const { repo: entry } = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(entry.fingerprint, createHash('sha256').update(commits.slice(0, 60).map(({ sha }) => sha).join(',')).digest('hex'));
  assert.equal(entry.stale, false);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  summarizer.close();

  const restarted = open();
  const sameShas = commits.map((item) => ({ ...item, subject: 'Changed display metadata' }));
  assert.deepEqual(restarted.summarize('repo', [row('merge', 'Merge pull request #1'), ...sameShas.slice(0, 60), row('older')]), first);
  const changed = commits.with(44, row('new', 'Add date filters to calendar reports'));
  time += 179999;
  const stale = { ...first, stale: true, staleReason: 'refreshing' };
  assert.deepEqual(restarted.summarize('repo', changed), stale);
  await flush();
  assert.equal(calls, 1);
  time++;
  assert.deepEqual(restarted.summarize('repo', changed), stale);
  await flush();
  assert.equal(calls, 2);
  const fresh = restarted.summarize('repo', changed);
  assert.equal(fresh.text, filter.text);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.updatedAt, new Date(time).toISOString());
  assert.equal(JSON.parse(await readFile(file, 'utf8')).repo.updatedAt, fresh.updatedAt);
});

test('Codex sees the 45th non-merge commit and receives body snippets for the latest 25', async (t) => {
  let prompt;
  const { open } = await codexFixture(t, {}, { runCodex: (input) => { prompt = input; return report; } });
  const commits = Array.from({ length: 74 }, (_, i) => ({
    ...row(String(i + 1), `Feature ${i + 1}`),
    body: `Details for feature ${i + 1}`,
    committedAt: new Date(now - i * 60000).toISOString()
  }));
  commits.unshift({ ...row('merge', 'Integrate feature branch'), isMerge: true });
  open().summarize('repo', commits);
  await flush();
  assert.match(prompt, /across the entire recent window/);
  const rows = JSON.parse(prompt.split('Commit excerpts (newest first):\n')[1]);
  assert.equal(rows.length, 60);
  assert.deepEqual(rows[24], ['2026-12-16', 'Feature 25', 'Details for feature 25']);
  assert.deepEqual(rows[25], ['2026-12-16', 'Feature 26']);
  assert.deepEqual(rows[44], ['2026-12-16', 'Feature 45']);
  assert.deepEqual(rows.at(-1), ['2026-12-16', 'Feature 60']);
});

test('unavailable Codex and invalid results preserve the last good summary and its timestamp', async (t) => {
  let time = now;
  let result = report;
  let calls = 0;
  let updates = 0;
  const { open, file } = await codexFixture(t, { minRefreshIntervalMs: 100 }, {
    now: () => time,
    runCodex() {
      calls++;
      if (result instanceof Error) throw result;
      return result;
    },
    onUpdate: () => updates++
  });
  const summarizer = open();
  const original = [row('original')];
  summarizer.summarize('repo', original);
  await flush();
  const first = summarizer.summarize('repo', original);
  const saved = await readFile(file, 'utf8');
  for (const [index, invalid] of [new Error('Codex unavailable'), 'invalid JSON',
    { text: ' ', highlights: ['Valid', 'Valid'] }, { text: 'Valid', highlights: ['Only one'] }].entries()) {
    time += 1000;
    result = invalid;
    const changed = [row(String(index)), ...original];
    assert.deepEqual(summarizer.summarize('repo', changed), { ...first, stale: true, staleReason: 'refreshing' });
    await flush();
    assert.deepEqual(summarizer.summarize('repo', changed), { ...first, stale: true, staleReason: 'model_unavailable' });
    assert.equal(updates, index + 2);
    assert.equal(await readFile(file, 'utf8'), saved);
    assert.equal(calls, index + 2);
  }
});

test('serializes Codex across projects, coalesces queued commits and never calls OpenRouter', async (t) => {
  let finishFirst;
  const firstRun = new Promise((resolve) => { finishFirst = resolve; });
  t.after(() => finishFirst(report));
  let calls = 0;
  const prompts = [];
  const { open } = await codexFixture(t, {}, {
    env: { OPENROUTER_API_KEY: 'unused' },
    fetcher: () => calls++,
    runCodex: (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1 ? firstRun : report;
    }
  });
  const summarizer = open();
  const second = [row('second', 'Add a search bar')];
  summarizer.summarize('first', [row('first')]);
  summarizer.summarize('second', [row('old', 'Old queued work')]);
  summarizer.summarize('second', second);
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(summarizer.summarize('second', second).mode, 'deterministic');
  finishFirst(report);
  await flush();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Add a search bar/);
  assert.doesNotMatch(prompts[1], /Old queued work/);
  assert.equal(summarizer.summarize('second', second).mode, 'codex');
  assert.equal(calls, 0);
});

test('prompts for quiet projects use dated, cleaned and bounded commit evidence', async (t) => {
  let prompt;
  const { open } = await codexFixture(t, {}, { runCodex: (input) => { prompt = input; return report; } });
  const date = '2026-11-08T12:00:00Z';
  const commits = Array.from({ length: 20 }, (_, i) => ({ ...row(String(i), `Add export option ${i}`), committedAt: date }));
  commits[0].subject = 'feat(ui): Add export option 0 (TICKET-123)';
  commits[0].body = 'Add export option 0 (TICKET-123)\nOpens a file picker.\nCo-authored-by: Fixture Author';
  commits.unshift(
    { ...row('merge', 'Merge pull request #42 from example/topic'), committedAt: date, body: 'Add export option 0' },
    { ...row('unique', 'Merge pull request #41 from example/topic'), committedAt: date, body: 'Allow sharing reports' }
  );
  open().summarize('repo', commits);
  await flush();
  assert.match(prompt, /latest commit was Nov 8, 2026/);
  assert.doesNotMatch(prompt, /TICKET-123|Co-authored-by|example\/topic/);
  const rows = JSON.parse(prompt.split('Commit excerpts (newest first):\n')[1]);
  assert.equal(rows.length, 15);
  assert.deepEqual(rows[0], ['2026-11-08', 'Add export option 0', 'Opens a file picker.']);
  assert.deepEqual(rows.at(-1), ['2026-11-08', 'Add export option 14']);
});
