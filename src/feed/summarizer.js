import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomicState } from '../core/config.mjs';
import { withStateLock } from '../core/fleet.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compact = (value, limit = 240) => (value ?? '').trim().replace(/\s+/g, ' ').slice(0, limit);
const dateFormat = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
const weekMs = 7 * 86400e3;
const plural = (n, word) => `${n === 1 ? '1' : n} ${word}${n === 1 ? '' : 's'}`;

function cleanSubject(subject = '') {
  let title = compact(subject)
    .replace(/^Merge pull request #(\d+)\s+from\s+\S+\/(\S+).*$/i, 'Merged $2')
    .replace(/^Merge pull request #(\d+).*$/i, 'Merged pull request $1')
    .replace(/^Merge branch ['"]?([^'"]+)['"]?(?:\s+into\s+\S+)?/i, 'Merged branch $1');
  let previous;
  do {
    previous = title;
    title = title
      .replace(/^(?:\[[^\]]+\]|\([A-Z][A-Z\d]*-\d+\)|[A-Z][A-Z\d]*-\d+:|\(#\d+\))\s*[-:]?\s*/, '')
      .replace(/^Build\s+\d+\s*\([^)]*\):\s*/i, '')
      .replace(/^(feat|fix|docs|test|refactor|perf|build|ci|chore|style|revert)(?:\([^)]*\))?!?:\s*/i, '');
  } while (title !== previous);
  return title
    .replace(/\s*\([A-Z][A-Z\d]*-\d+\)\s*$/i, '')
    .replace(/\s*\(#\d+\)\s*$/i, '')
    .replace(/[.!?]+$/, '').trim();
}

const actions = [/^(?:add|added|introduce|introduced|create|created)\b/i, 'added',
  /^(?:fix|fixed|repair|repaired|prevent|prevented|harden|hardened)\b/i, 'improved',
  /^(?:refactor|refactored|simplify|simplified|clean up|cleaned up)\b/i, 'refined',
  /^(?:rename|renamed|move|moved)\b/i, 'reorganized',
  /^(?:tune|tuned|optimize|optimized|improve|improved)\b/i, 'improved'];
function intent(subject) {
  for (let i = 0; i < actions.length; i += 2) if (actions[i].test(subject)) return actions[i + 1];
  return 'updated';
}
function area(commit) {
  const paths = (commit.files ?? []).map((f) => typeof f === 'string' ? f : f.path).filter(Boolean);
  if (paths.some((p) => /^(src\/feed\/ui|.*dashboard)/i.test(p))) return 'dashboard UI';
  if (paths.some((p) => /^src\/feed\//i.test(p))) return 'live commit feed';
  if (paths.some((p) => /^test\//i.test(p))) return 'test suite';
  if (paths.some((p) => /^server\//i.test(p))) return 'server';
  if (paths.some((p) => /observer/i.test(p))) return 'observer';
  if (paths.some((p) => /^docs\//i.test(p))) return 'documentation';
  const s = commit.subject ?? '';
  if (/test|spec|verify/i.test(s)) return 'test suite';
  if (/docs|readme/i.test(s)) return 'documentation';
  if (/ui|dashboard|layout|menu/i.test(s)) return 'dashboard UI';
  return 'project tooling';
}
const areaLabel = (key) => ({ 'dashboard UI': 'Dashboard UI', 'live commit feed': 'Live commit feed',
  'test suite': 'Tests & verification', documentation: 'Documentation', server: 'Server',
  observer: 'Observer', 'project tooling': 'Project tooling' })[key] ?? key;

export function summarizeDeterministically(commits, updatedAt = new Date().toISOString()) {
  const totals = { filesChanged: 0, insertions: 0, deletions: 0 };
  for (const { diffstat } of commits) {
    totals.filesChanged += diffstat?.files ?? 0;
    totals.insertions += diffstat?.insertions ?? 0;
    totals.deletions += diffstat?.deletions ?? 0;
  }
  const nonMerge = commits.filter(({ subject }) => !/^Merge (?:pull request|branch)\b/i.test(subject ?? ''));
  const source = nonMerge.length ? nonMerge : commits;
  const unique = new Map();
  for (const commit of source) {
    const title = cleanSubject(commit.subject);
    if (!title) continue;
    const normalized = title.toLowerCase().replace(/\b(the|a|an)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    if (!unique.has(normalized)) unique.set(normalized, { title, area: area(commit), action: intent(title) });
  }
  const themes = [...unique.values()];
  const counts = new Map();
  for (const item of themes) counts.set(item.area, (counts.get(item.area) ?? 0) + 1);
  const topAreas = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 2);
  const highlights = topAreas.map(([key, count]) => {
    const commitsInArea = source.filter((c) => area(c) === key);
    const files = commitsInArea.reduce((n, c) => n + (c.diffstat?.insertions ?? 0), 0);
    const dels = commitsInArea.reduce((n, c) => n + (c.diffstat?.deletions ?? 0), 0);
    return compact(`${areaLabel(key)} · ${plural(count, 'commit')}${files || dels ? ` (+${files.toLocaleString('en-US')} / -${dels.toLocaleString('en-US')})` : ''}`, 80);
  });
  let text = 'No commits to summarize.';
  if (themes.length) {
    const phrase = themes.length === 1
      ? `${themes[0].action} ${areaLabel(themes[0].area)} improvements to ${themes[0].title.toLowerCase()}`
      : `${themes[0].action} ${areaLabel(themes[0].area)} and ${themes[1].action} ${areaLabel(themes[1].area)}, including ${themes[0].title.toLowerCase()} and ${themes[1].title.toLowerCase()}`;
    const quiet = Date.parse(commits[0]?.committedAt) < Date.parse(updatedAt) - weekMs;
    const prefix = quiet ? `Last updated ${dateFormat.format(new Date(commits[0].committedAt))}: ` : 'Recent changes ';
    text = `${prefix}${phrase} across ${plural(source.length, 'commit')}.`;
  }
  return { mode: 'deterministic', text, highlights, commitCount: commits.length, ...totals, updatedAt };
}

function readCache(file) {
  try {
    const cache = JSON.parse(readFileSync(file, 'utf8'));
    if (cache.version !== 1 || !cache.projects || !cache.budget || !Number.isFinite(cache.budget.spentUsd)) throw new Error('Invalid summary cache');
    return cache;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, projects: {}, budget: { day: null, spentUsd: 0 } };
  }
}

export function createSummarizer(settings, { stateDir, env = process.env, now = Date.now, onUpdate = () => {} }) {
  const file = join(stateDir, 'project-summaries.json');
  const entries = new Map();
  const shutdown = new AbortController();
  // OpenRouter is intentionally disabled: summaries contain local repository data.
  return {
    summarize(projectKey, commits) {
      const fingerprint = hash(commits.map(({ sha, subject, files, diffstat }) => ({ sha, subject, files, diffstat })));
      let entry = entries.get(projectKey);
      if (entry?.fingerprint !== fingerprint) {
        entry = { fingerprint, summary: summarizeDeterministically(commits, new Date(now()).toISOString()) };
        entries.set(projectKey, entry);
      }
      return entry.summary;
    },
    close() { shutdown.abort(); }
  };
}
