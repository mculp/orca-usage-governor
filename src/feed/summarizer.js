import { createHash } from 'node:crypto';

const dateFormat = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
const listFormat = new Intl.ListFormat('en-US');
const weekMs = 7 * 86400e3;
const plural = (n, word) => `${n === 1 ? '1' : n} ${word}${n === 1 ? '' : 's'}`;
const capitalize = (phrase) => phrase[0].toUpperCase() + phrase.slice(1);
const mergeSubject = /^Merge (?:pull request|branch)\b/i;
const ticket = String.raw`(?<![\w])(?:[a-z][a-z\d]*-\d+|#\d+)(?![\w])`;
const ticketReference = new RegExp(String.raw`(?:\(\s*${ticket}\s*\)|\[\s*${ticket}\s*\]|${ticket})(?:\s*:)?`, 'gi');

function stripTickets(phrase) {
  return phrase.replace(ticketReference, ' ');
}

function cleanSubject(subject) {
  let title = stripTickets(subject).replace(/\(\s*\)|\[\s*\]/g, '').replace(/\s+/g, ' ').trim();
  let previous;
  do {
    previous = title;
    title = title.replace(/^[-–—:/\s]+/, '')
      .replace(/^build\s+\d+\s*\(wave\s+\d+\)\s*:\s*/i, '')
      .replace(/^(?:feat|fix|docs|test|refactor|perf|build|ci|chore|style|revert)(?:\([^)]*\))?!?:\s*/i, '');
  } while (title !== previous);
  return title.replace(/[-–—:,;.!?\s]+$/, '');
}

const themeActions = [
  [/^(?:add(?:ed)?|introduce[ds]?|create[ds]?)\s+/i, 'adding'],
  [/^(?:fix(?:ed|es)?|repair(?:ed)?|address(?:ed)?)\s+/i, 'fixing'],
  [/^(?:update[ds]?|refresh(?:ed)?|revise[ds]?)\s+/i, 'updating'],
  [/^(?:improve[ds]?|harden(?:ed)?|tune[ds]?|optimize[ds]?)\s+/i, 'improving'],
  [/^(?:refactor(?:ed)?|simplif(?:y|ied)|clean(?:ed)? up)\s+/i, 'simplifying'],
  [/^(?:test(?:ed)?|verif(?:y|ied)|validat(?:e|ed)|check(?:ed)?)\s+/i, 'verifying'],
  [/^(?:record(?:ed)?|track(?:ed)?|log(?:ged)?)\s+/i, 'tracking'],
  [/^(?:enable[ds]?|allow(?:ed)?|support(?:ed)?|serve[ds]?)\s+/i, 'supporting'],
  [/^(?:disable[ds]?|remove[ds]?|drop(?:ped)?|revert(?:ed)?)\s+/i, 'removing'],
  [/^(?:rename[ds]?|move[ds]?)\s+/i, 'reorganizing'],
  [/^(?:complete[ds]?|finish(?:ed)?)\s+/i, 'completing'],
  [/^(?:prevent(?:ed)?|avoid(?:ed)?)\s+/i, 'preventing'],
  [/^(?:ensure[ds]?|enforce[ds]?)\s+/i, 'ensuring'],
  [/^(?:join(?:ed)?|combine[d]?)\s+/i, 'combining'],
  [/^(?:handle[ds]?|cover(?:ed)?)\s+/i, 'handling'],
  [/^(?:show(?:ed)?|display(?:ed)?|expose[ds]?)\s+/i, 'showing'],
  [/^(?:wait(?:ed)?)\s+for\s+/i, 'waiting for'],
  [/^(?:release[ds]?|publish(?:ed)?)\s+/i, 'releasing']
];

function themeFor(subject = '') {
  if (mergeSubject.test(subject)) return 'integrating branches';
  const title = cleanSubject(subject);
  const action = themeActions.find(([pattern]) => pattern.test(title));
  if (!action) return '';
  const [pattern, gerund] = action;
  const object = title.replace(pattern, '').split(/[;:!?]|\.\s/)[0].trim()
    .replace(/\s+([,)])/g, '$1')
    .replace(/\s+(?:and|or|for|with|at|in|on|to)$/i, '')
    .replace(/\bgithub\b/gi, 'GitHub');
  return object && object.length <= 60 ? `${gerund} ${object}` : '';
}

const docsPath = /(?:^|\/)docs\/|(?:^|\/)changelog(?:\.[^/]+)?$|\.(?:md|markdown|mdx)$/i;
const sourceDirectory = /(?:^|\/)(?:src|lib)\//i;
const sourceFile = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|rb|py|html|css|blend|go|rs|swift|java|sh)$/i;

function pathArea(path) {
  const parts = path.split('/');
  if (/(?:^|\/)(?:feed\/ui|panel)(?:\/|\.[^/]+$|$)/i.test(path)) return 'dashboard UI';
  if (parts.some((part) => /^(?:tests?|specs?|__tests__)$/i.test(part))) return 'tests';
  if (/^\.github\//i.test(path)) return 'workflows';
  if (/^bin\//i.test(path)) return 'CLI';
  if (/^src\/feed\//i.test(path)) return 'live feed';
  if (/^src\/core\//i.test(path)) return 'governor core';

  const root = parts[0].toLowerCase();
  const module = root === 'lib' && parts.length > 3 ? parts[2]
    : ['src', 'lib', 'app', 'packages'].includes(root) ? parts[1]
    : parts.length > 1 || sourceFile.test(path) ? parts[0] : '';
  const label = stripTickets(module ?? '').replace(/\.[^.]+$/, '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase()
    .replace(/\b(?:api|cli|ui)\b/g, (word) => word.toUpperCase());
  if (label === 'dashboard UI') return 'dashboard module';
  if (label === 'documentation') return 'documentation module';
  return label || 'project tooling';
}

export function classifyCommitArea(files, fileCount = files.length) {
  const paths = files.map((file) => typeof file === 'string' ? file : file?.path).filter(Boolean);
  const other = paths.filter((path) => !docsPath.test(path));
  const code = paths.filter((path) => sourceFile.test(path) || (sourceDirectory.test(path) && !docsPath.test(path)));
  const docCount = paths.length - other.length;
  if (!code.length && paths.length >= fileCount && docCount > 0 && docCount >= paths.length * 0.8) return 'documentation';

  const areas = new Map();
  for (const path of code.length ? code : other) {
    const area = pathArea(path);
    areas.set(area, (areas.get(area) ?? 0) + 1);
  }
  return [...areas].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'project tooling';
}

const words = (phrase) => phrase.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function summarizeDeterministically(commits, updatedAt = new Date().toISOString()) {
  const totals = { filesChanged: 0, insertions: 0, deletions: 0 };
  for (const { diffstat } of commits) {
    totals.filesChanged += diffstat?.files ?? 0;
    totals.insertions += diffstat?.insertions ?? 0;
    totals.deletions += diffstat?.deletions ?? 0;
  }
  const nonMerge = commits.filter(({ subject }) => !mergeSubject.test(subject ?? ''));
  const source = nonMerge.length ? nonMerge : commits;
  const areas = new Map();
  for (const { files = [], diffstat, summaryArea } of source) {
    const area = summaryArea ?? classifyCommitArea(files, diffstat?.files);
    const rollup = areas.get(area) ?? { count: 0, insertions: 0, deletions: 0 };
    rollup.count++;
    rollup.insertions += diffstat?.insertions ?? 0;
    rollup.deletions += diffstat?.deletions ?? 0;
    areas.set(area, rollup);
  }
  const topAreas = [...areas].sort((a, b) => b[1].count - a[1].count).slice(0, 3);
  const highlights = topAreas.map(([area, { count, insertions, deletions }]) => {
    const diff = insertions || deletions ? ` (+${insertions.toLocaleString('en-US')} / -${deletions.toLocaleString('en-US')})` : '';
    return `${capitalize(area)} · ${plural(count, 'commit')}${diff}`;
  });

  let text = 'No commits to summarize.';
  if (source.length) {
    const labels = topAreas.map(([area]) => area);
    const areaWords = labels.map((label) => ` ${words(label)} `);
    const themes = new Map();
    for (const { subject } of source) {
      const theme = themeFor(subject);
      const key = words(theme);
      if (key && !themes.has(key) && !areaWords.some((area) => ` ${key} `.includes(area))) themes.set(key, theme);
      if (themes.size === 3) break;
    }

    const quiet = Date.parse(commits[0]?.committedAt) < Date.parse(updatedAt) - weekMs;
    const date = quiet ? `The latest commit was on ${dateFormat.format(new Date(commits[0].committedAt))}. ` : '';
    const changes = quiet ? 'Changes' : 'Recent changes';
    const where = listFormat.format(labels);
    const what = themes.size ? `in ${where} focused on ${listFormat.format(themes.values())}` : `touched ${where}`;
    text = `${date}${changes} ${what} (${plural(source.length, 'commit')}).`;
  }
  return { mode: 'deterministic', text, highlights, commitCount: commits.length, ...totals, updatedAt };
}

export function createSummarizer(_settings, { now = Date.now } = {}) {
  const entries = new Map();
  // Summaries contain local repository data and run entirely in this process.
  return {
    summarize(projectKey, commits) {
      const input = commits.map(({ sha, subject, files, diffstat, summaryArea, committedAt }) =>
        ({ sha, subject, files, diffstat, summaryArea, committedAt }));
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      let entry = entries.get(projectKey);
      if (entry?.fingerprint !== fingerprint) {
        entry = { fingerprint, summary: summarizeDeterministically(commits, new Date(now()).toISOString()) };
        entries.set(projectKey, entry);
      }
      return entry.summary;
    },
    close() { entries.clear(); }
  };
}
