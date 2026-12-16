import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPrMergeCache, parsePrNumber } from '../src/feed/pr-merges.js';
import { createPrMergeQueue } from '../src/feed/state.js';
import { rollupMergeProvenance } from '../src/provenance.js';

const sha = 'a'.repeat(40);
const constituent = 'b'.repeat(40);
const commit = { sha, projectKey: 'github:example/sample', subject: 'Update (#214)' };
const key = `example/sample#214@${sha}`;
const response = (oid, shas = [constituent]) => ({ stdout: JSON.stringify({
  number: 214, mergeCommit: oid === null ? null : { oid }, commits: shas.map((oid) => ({ oid }))
}) });

async function state(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'governor-pr-cache-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  return { stateDir, file: join(stateDir, 'pr-merge-cache.json') };
}

test('PR numbers require a trailing suffix or leading GitHub merge subject', () => {
  assert.equal(parsePrNumber('Merge pull request #8 from example/topic'), 8);
  assert.equal(parsePrNumber('Update (#12)  '), 12);
  assert.equal(parsePrNumber('Update (#12) later'), null);
  assert.equal(parsePrNumber('Merge pull request #8 from topic', true), null);
});

test('verified GitHub merge caches exact, normalized constituent SHAs with private permissions', async (t) => {
  const { stateDir, file } = await state(t);
  const cache = createPrMergeCache({ stateDir, execGh: async (args, options) => {
    assert.deepEqual(args, ['pr', 'view', '214', '-R', 'example/sample', '--json', 'number,mergeCommit,commits']);
    assert.equal(options.timeout, 8000);
    return response(sha.toUpperCase(), [sha, constituent, constituent.toUpperCase(), constituent.slice(0, 8), null]);
  } });
  assert.equal(cache.needsLookup(commit), true);
  assert.deepEqual(await cache.resolve({ ...commit, sha: sha.toUpperCase() }), [constituent]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(stateDir), ['pr-merge-cache.json']);
  const { fetchedAt, ...entry } = JSON.parse(await readFile(file, 'utf8'))[key];
  assert(Number.isFinite(Date.parse(fetchedAt)));
  assert.deepEqual(entry, { verified: true, repoSlug: 'example/sample', prNumber: 214, mergeCommitSha: sha, constituentShas: [constituent] });
  const restored = createPrMergeCache({ stateDir, execGh: () => assert.fail('Cache should prevent GitHub calls') });
  assert.equal(restored.needsLookup(commit), false);
  assert.deepEqual(await restored.resolve(commit), [constituent]);
});

test('mismatched, abbreviated and absent merge OIDs are permanently rejected per commit SHA', async (t) => {
  const { stateDir, file } = await state(t);
  const cache = createPrMergeCache({ stateDir, execGh: async ([, , number]) => ({ stdout: JSON.stringify({
    mergeCommit: { oid: { 214: constituent, 215: sha.slice(0, 39), 216: null }[number] }, commits: [{ oid: constituent }]
  }) }) });
  for (const number of [214, 215, 216]) assert.equal(await cache.resolve({ ...commit, subject: `Update (#${number})` }), null);
  const entries = Object.values(JSON.parse(await readFile(file, 'utf8')));
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.equal(entry.verified, false);
    assert.equal(entry.reason, 'merge_commit_mismatch');
    assert.equal(entry.constituentShas, undefined);
  }
  const restored = createPrMergeCache({ stateDir });
  assert.equal(restored.needsLookup(commit), false);
  assert.equal(restored.needsLookup({ ...commit, sha: constituent }), true);
  assert.equal(restored.needsLookup({ ...commit, sha: sha.slice(0, 39) }), false);
});

test('temporary GitHub errors use an in-memory cooldown and recover on retry', async (t) => {
  const { stateDir, file } = await state(t);
  let attempts = 0;
  let time = 0;
  const cache = createPrMergeCache({ stateDir, now: () => time, execGh: async () => {
    if (++attempts === 1) throw new Error('temporary CLI failure');
    return response(sha);
  } });
  assert.equal(await cache.resolve(commit), null);
  assert.equal(cache.needsLookup(commit), false);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal(await cache.resolve(commit), null);
  assert.equal(attempts, 1);
  time += 300_000;
  assert.equal(cache.needsLookup(commit), true);
  assert.deepEqual(await cache.resolve(commit), [constituent]);
});

test('the background queue serializes the newest 60 eligible commits', async (t) => {
  const { stateDir } = await state(t);
  const visited = [];
  let active = 0;
  const queue = createPrMergeQueue({ stateDir, now: Date.now, onUpdate: () => {}, execGh: async ([, , number]) => {
    assert.equal(++active, 1);
    await new Promise((resolve) => setImmediate(resolve));
    visited.push(Number(number));
    active--;
    return response(null);
  } });
  t.after(queue.close);
  queue.enqueue(Array.from({ length: 62 }, (_, i) => ({ ...commit, sha: i.toString(16).padStart(40, '0'),
    subject: `Change (#${i + 1})`, parents: [sha], provenance: { status: 'not_recorded' }, committedAt: new Date(i).toISOString() })));
  await queue.awaitPendingPrLookups();
  assert.deepEqual(visited, Array.from({ length: 60 }, (_, i) => 62 - i));
});

test('rollup retains separate reasons for one model and preserves direct or entirely unknown provenance', () => {
  const unknown = { status: 'not_recorded' };
  const direct = { status: 'manual' };
  const governed = { status: 'governed', harness: 'codex', model: 'sample-model', reasonText: 'Governed reason.' };
  const override = { ...governed, overrideUsed: true, callerActor: 'owner', overrideReason: 'Compare output', reasonText: 'Override by owner.' };
  assert.equal(rollupMergeProvenance(direct, 12, [sha], () => assert.fail('Direct provenance takes precedence')), direct);
  assert.equal(rollupMergeProvenance(unknown, 12, [sha], () => unknown), unknown);
  const resolve = (id) => id === sha ? governed : override;
  const rolled = rollupMergeProvenance(unknown, 12, [sha, constituent], resolve);
  assert.deepEqual(rolled, rollupMergeProvenance(unknown, 12, [constituent, sha, sha], resolve));
  assert.equal(rolled.mergedPr.multiModel, false);
  assert.equal(rolled.contributors.length, 2);
  assert.equal(rolled.contributors.find((c) => c.overrideUsed).overrideReason, 'Compare output');
});
