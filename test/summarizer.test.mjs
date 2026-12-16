import test from 'node:test';
import assert from 'node:assert/strict';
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
  ]);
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
