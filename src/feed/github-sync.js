import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { githubFeedProjectPattern, writeAtomicState } from '../core/config.mjs';
import { byRecency, isCheckpointSubject } from './git-scanner.js';
import { parsePrNumber } from './pr-merges.js';

const exec = promisify(execFile);
const cacheLimit = 400;
const shortSha = (sha) => sha.slice(0, 7);
export const githubSha = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null;

function readCache(file) {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8')))
      .filter(([sha, item]) => githubSha(sha) === sha && item?.sha === sha &&
        Array.isArray(item.files) && item.diffstat && Number.isFinite(Date.parse(item.committedAt)))
      .sort((a, b) => byRecency(a[1], b[1])).slice(0, cacheLimit));
  } catch {
    return new Map();
  }
}

function commitFields(item) {
  const sha = githubSha(item?.sha);
  const message = item?.commit?.message;
  const committedAt = item?.commit?.committer?.date;
  if (!sha || typeof message !== 'string' || !Number.isFinite(Date.parse(committedAt))) return null;
  const [subject, ...lines] = message.split(/\r?\n/);
  const parents = (item.parents ?? []).map((parent) => githubSha(parent?.sha)).filter(Boolean);
  return { sha, shortSha: shortSha(sha), subject, body: lines.join('\n').trim(),
    authorName: item.commit.author?.name ?? '', committedAt, parents, isMerge: parents.length >= 2,
    prNumber: parsePrNumber(subject) };
}

function relativePath(path) {
  return typeof path === 'string' && path && !/^[/\\~]|[:\p{Cc}\p{Cf}]/u.test(path) &&
    !path.split(/[/\\]/).some((part) => part === '.' || part === '..');
}

function commitDetail(item, sha) {
  const commit = commitFields(item);
  if (commit?.sha !== sha || !Array.isArray(item.files) || !item.stats) return null;
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const status = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'M' };
  return {
    ...commit,
    diffstat: { filesChanged: item.files.length, insertions: count(item.stats.additions), deletions: count(item.stats.deletions) },
    files: item.files.filter((file) => relativePath(file?.filename)).slice(0, 60).map((file) => ({
      path: file.filename, insertions: count(file.additions), deletions: count(file.deletions),
      status: Object.hasOwn(status, file.status) ? status[file.status] : 'M'
    }))
  };
}

function httpResponse(stdout) {
  const separator = /\r?\n\r?\n/.exec(stdout);
  const head = separator ? stdout.slice(0, separator.index) : stdout;
  return {
    status: Number(/^HTTP\/\S+\s+(\d{3})\b/.exec(head)?.[1]),
    etag: /^etag:[ \t]*([^\r\n]+)/im.exec(head)?.[1].trim(),
    body: separator ? stdout.slice(separator.index + separator[0].length) : ''
  };
}

export function createGithubSync(feed, { stateDir, env = process.env, now = Date.now, knownShas, onUpdate,
  execGh = (args, options) => exec('gh', args, options), timers = globalThis }) {
  const { enabled, repos = [], pollIntervalMs = 60000, maxCommitsPerRepo = 30 } = feed.remoteGithubSync ?? {};
  const auto = feed.remotePublish?.enabled ? feed.remotePublish.publicProjects ?? [] : [];
  const projects = [...new Set([...auto.filter((key) => githubFeedProjectPattern.test(key)), ...repos]
    .map((key) => key.toLowerCase()))];
  if (enabled === false || !projects.length) return null;

  const controller = new AbortController();
  const options = { env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, timeout: 8000,
    maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal: controller.signal };
  const file = join(stateDir, 'github-commit-cache.json');
  let cache = readCache(file);
  const lists = new Map();
  let commits = [];
  let timer;
  let running;
  let lastPollAt = -Infinity;

  async function poll() {
    for (const project of projects) {
      if (controller.signal.aborted) return;
      const args = ['api', '-i', `repos/${project.slice(7)}/commits?per_page=${maxCommitsPerRepo}`];
      const etag = lists.get(project)?.etag;
      if (etag) args.push('-H', 'If-None-Match: ' + etag);
      try {
        // gh can exit nonzero for 304 even when it prints the response headers.
        const { stdout } = await execGh(args, options).catch((error) => ({ stdout: error.stdout ?? '' }));
        const response = httpResponse(stdout);
        if (response.status !== 200) continue;
        const items = JSON.parse(response.body).slice(0, maxCommitsPerRepo);
        lists.set(project, { etag: response.etag,
          commits: items.map(commitFields).filter((item) => item && !isCheckpointSubject(item.subject)) });
      } catch {
        // Keep the previous successful list through transient API errors.
      }
    }

    const seen = new Set();
    const candidates = [];
    for (const projectKey of projects) {
      for (const item of lists.get(projectKey)?.commits ?? []) {
        if (seen.has(item.sha)) continue;
        seen.add(item.sha);
        candidates.push({ ...item, projectKey });
      }
    }
    const newest = new Map([...cache, ...candidates.map((item) => [item.sha, item])].sort((a, b) => byRecency(a[1], b[1])));
    const retain = new Set([...newest.keys()].slice(0, cacheLimit));
    const localShas = knownShas();
    const requests = candidates.sort(byRecency)
      .filter(({ sha }) => retain.has(sha) && !localShas.has(sha) && !cache.has(sha)).slice(0, 20);
    let dirty = false;
    async function fillDetails() {
      while (!controller.signal.aborted && requests.length) {
        const { sha, projectKey } = requests.shift();
        try {
          const { stdout } = await execGh(['api', `repos/${projectKey.slice(7)}/commits/${sha}`], options);
          const detail = commitDetail(JSON.parse(stdout), sha);
          if (detail) {
            cache.set(sha, detail);
            dirty = true;
          }
        } catch {
          // A list entry is still usable while its details are unavailable.
        }
      }
    }
    await Promise.all([fillDetails(), fillDetails()]);
    if (controller.signal.aborted) return;
    if (dirty) {
      cache = new Map([...cache.entries()].sort((a, b) => byRecency(a[1], b[1])).slice(0, cacheLimit));
      try { writeAtomicState(file, Object.fromEntries(cache)); } catch { /* Keep serving the in-memory cache. */ }
    }

    const next = candidates.map(({ projectKey, ...item }) => {
      const detail = cache.get(item.sha);
      const { filesChanged, insertions, deletions } = detail?.diffstat ?? {};
      return {
        ...(detail ?? item), projectKey, projectName: projectKey.split('/').at(-1),
        isMain: true, branches: ['main'], originHost: 'github', sourceHosts: ['github'],
        files: detail?.files.map(({ path }) => path) ?? [],
        diffstat: detail ? { files: filesChanged, insertions, deletions } : undefined
      };
    });
    const changed = JSON.stringify(next) !== JSON.stringify(commits);
    commits = next;
    if (changed) onUpdate();
  }

  function refresh(manual = false) {
    if (controller.signal.aborted || running || (manual && now() - lastPollAt < 10000)) return running;
    lastPollAt = now();
    running = poll().finally(() => { running = undefined; });
    return running;
  }

  return {
    get commits() { return commits; },
    getDetails(sha) { return cache.get(sha)?.files; },
    refresh,
    start() {
      if (timer != null || controller.signal.aborted) return;
      void refresh()?.catch(() => {});
      timer = timers.setInterval(() => { void refresh()?.catch(() => {}); }, pollIntervalMs);
      timer?.unref?.();
    },
    stop() { controller.abort(); if (timer != null) timers.clearInterval(timer); }
  };
}
