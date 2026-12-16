import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDeterministically, createSummarizer } from '../src/feed/summarizer.js';

const commit = (subject, files = ['src/feed/ui/app.js'], day = '2026-12-15T12:00:00Z') => ({
  subject, files, committedAt: day, diffstat: { files: files.length, insertions: 12, deletions: 2 }
});

test('synthesizes clean project summaries and concise non-repeating area highlights', () => {
  const commits = [commit('Merge pull request #99 from team/topic'), commit('[TICKET-123] feat(ui): Harden dashboard cards (#99)'),
    commit('PLA-34: fix(menu): Harden dashboard cards', ['src/feed/ui/styles.css']),
    commit('test: Add coverage', ['test/summarizer.test.mjs']), commit('Docs: Update guide', ['docs/guide.md'])];
  const summary = summarizeDeterministically(commits, '2026-12-16T12:00:00Z');
  assert.doesNotMatch(summary.text, /TICKET-123|#99|Merge pull request|Harden dashboard cards/);
  assert.match(summary.text, /\.$/);
  assert.doesNotMatch(summary.text, /\.\.\./);
  assert.ok(summary.text.length >= 110 && summary.text.length <= 300);
  assert.ok(summary.highlights.length >= 2 && summary.highlights.every((h) => h.length <= 80 && !summary.text.includes(h)));
});

test('strips mixed Conventional Commit and ticket prefixes from project summaries', () => {
  const title = 'Refresh the timeline after a new commit';
  const updatedAt = '2026-12-16T12:00:00Z';
  const expected = summarizeDeterministically([commit(title)], updatedAt);
  for (const subject of [
    'fix(feed): [TICKET-125] Refresh the timeline after a new commit',
    `[AIE-2241] feat(feed)!: PLA-34: (CHUNKY-878) fix(feed): ${title}`,
    `PLA-34: fix(feed): (CHUNKY-878) feat: [AIE-2241] ${title}`
  ]) {
    const summary = summarizeDeterministically([commit(subject)], updatedAt);
    assert.equal(summary.text, expected.text, subject);
    assert.deepEqual(summary.highlights, expected.highlights, subject);
  }
});

test('handles quiet, single-commit, and empty repositories with complete sentences', () => {
  const quiet = summarizeDeterministically([commit('Build 1137 (Wave 147): refactor: Tune observer', ['lib/observer.js'], '2026-11-01T12:00:00Z')], '2026-12-16T12:00:00Z');
  assert.match(quiet.text, /^Last updated November 1:/);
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
