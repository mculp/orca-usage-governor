import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { record, writeAtomicState } from '../core/config.mjs';

const exec = promisify(execFile);
const trailingPr = /\(#(\d+)\)\s*$/;
const leadingPr = /^Merge pull request #(\d+)\b/i;
const isGitHubSha = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/i.test(sha);

export function parsePrNumber(subject, trailingOnly = false) {
  const number = Number((trailingPr.exec(subject) ?? (!trailingOnly && leadingPr.exec(subject)))?.[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function lookupKey({ projectKey, subject, sha }, trailingOnly) {
  const repoSlug = /^github:([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+)$/i.exec(projectKey)?.[1]?.toLowerCase();
  const prNumber = parsePrNumber(subject, trailingOnly);
  if (!repoSlug || !prNumber || !isGitHubSha(sha)) return null;
  const mergeCommitSha = sha.toLowerCase();
  return { repoSlug, prNumber, mergeCommitSha, key: `${repoSlug}#${prNumber}@${mergeCommitSha}` };
}

function normalizedShas(shas, exclude) {
  return [...new Set(shas.filter(isGitHubSha).map((sha) => sha.toLowerCase()))].filter((sha) => sha !== exclude);
}

function readCache(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (record(data)) return new Map(Object.entries(data));
  } catch {
    // A missing or unreadable cache can be rebuilt by verified lookups.
  }
  return new Map();
}

export function createPrMergeCache({ stateDir, env = process.env, now = Date.now,
  execGh = (args, options) => exec('gh', args, options) }) {
  const file = join(stateDir, 'pr-merge-cache.json');
  const cache = readCache(file);
  const cooldown = new Map();

  function entryFor(lookup) {
    const entry = cache.get(lookup.key);
    if (entry?.repoSlug !== lookup.repoSlug || entry.prNumber !== lookup.prNumber) return null;
    if (entry.verified === false && entry.reason === 'merge_commit_mismatch') return entry;
    if (entry.verified === true && entry.mergeCommitSha === lookup.mergeCommitSha && Array.isArray(entry.constituentShas)) return entry;
    return null;
  }

  function get(commit) {
    const lookup = lookupKey(commit);
    const entry = lookup && entryFor(lookup);
    return entry?.verified ? normalizedShas(entry.constituentShas, lookup.mergeCommitSha) : null;
  }

  function needsLookup(commit) {
    const lookup = lookupKey(commit, commit.originHost !== 'github');
    if (!lookup || entryFor(lookup)) return false;
    if ((cooldown.get(lookup.key) ?? -Infinity) > now()) return false;
    cooldown.delete(lookup.key);
    return true;
  }

  async function resolve(commit, signal) {
    const lookup = lookupKey(commit);
    if (!lookup) return null;
    if (entryFor(lookup)) return get(commit);
    const { key, repoSlug, prNumber, mergeCommitSha } = lookup;
    if ((cooldown.get(key) ?? -Infinity) > now()) return null;
    let entry;
    try {
      const { stdout } = await execGh(['pr', 'view', String(prNumber), '-R', repoSlug,
        '--json', 'number,mergeCommit,commits'], {
        env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, timeout: 8000,
        maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal
      });
      if (signal?.aborted) return null;
      const data = JSON.parse(stdout);
      if (!record(data)) throw new Error('Invalid GitHub PR response');
      const oid = data.mergeCommit?.oid;
      const details = { repoSlug, prNumber, fetchedAt: new Date(now()).toISOString() };
      entry = isGitHubSha(oid) && oid.toLowerCase() === mergeCommitSha
        ? { ...details, verified: true, mergeCommitSha,
          constituentShas: normalizedShas((data.commits ?? []).map((commit) => commit?.oid), mergeCommitSha) }
        : { ...details, verified: false, reason: 'merge_commit_mismatch' };
    } catch {
      if (!signal?.aborted) {
        const current = now();
        cooldown.set(key, current + 300_000);
        if (cooldown.size > 500) {
          for (const [entryKey, expiry] of cooldown) {
            if (expiry <= current) cooldown.delete(entryKey);
          }
          while (cooldown.size > 500) {
            cooldown.delete(cooldown.keys().next().value);
          }
        }
      }
      return null;
    }
    cooldown.delete(key);
    try {
      const saved = readCache(file);
      saved.set(key, entry);
      writeAtomicState(file, Object.fromEntries(saved));
      for (const [savedKey, value] of saved) cache.set(savedKey, value);
    } catch {
      // The current feed can use the verified result even if the disk is unavailable.
    }
    cache.set(key, entry);
    return get(commit);
  }

  return { get, needsLookup, resolve };
}
