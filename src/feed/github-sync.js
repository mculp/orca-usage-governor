import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { githubFeedProjectPattern, writeAtomicState } from '../core/config.mjs';
import { byRecency, commitSha40, isCheckpointSubject } from './git-scanner.js';
import { parsePrNumber } from './pr-merges.js';
import { PublicVisibilityGate, readGhResponse } from './public-visibility.js';

const exec = promisify(execFile);
const cacheLimit = 400;
const shortSha = (sha) => sha.slice(0, 7);
export const githubSha = commitSha40;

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

export function createGithubSync(feed, { stateDir, env = process.env, now = Date.now, knownShas, onUpdate,
  execGh = (args, options) => exec('gh', args, options), fetchImpl, timers = globalThis, visibilityGate }) {
  const { enabled, repos = [], pollIntervalMs = 60000, maxCommitsPerRepo = 30 } = feed.remoteGithubSync ?? {};
  const auto = feed.remotePublish?.enabled ? feed.remotePublish.publicProjects ?? [] : [];
  const projects = [...new Set([...auto.filter((key) => githubFeedProjectPattern.test(key)), ...repos]
    .map((key) => key.toLowerCase()))];
  if (enabled === false || !projects.length) return null;

  const visibility = visibilityGate ?? new PublicVisibilityGate(
    { ...feed.remotePublish, publicProjects: projects }, { execGh, fetchImpl, env, now, timers });
  const controller = new AbortController();
  const options = { env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, timeout: 8000,
    maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal: controller.signal };
  const file = join(stateDir, 'github-commit-cache.json');
  let cache = readCache(file);
  const lists = new Map();
  let commits = [];
  let timer;
  let running;
  let waitingForVisibility = false;
  let pollAgain = false;
  let lastPollAt = -Infinity;

  async function poll() {
    waitingForVisibility = true;
    await visibility.start();
    waitingForVisibility = false;
    for (const project of projects) {
      if (controller.signal.aborted) return;
      if (!visibility.isPublic(project)) continue;
      const args = ['api', '-i', `repos/${project.slice(7)}/commits?per_page=${maxCommitsPerRepo}`, '--hostname', 'github.com'];
      const etag = lists.get(project)?.etag;
      if (etag) args.push('-H', 'If-None-Match: ' + etag);
      try {
        // gh can exit nonzero for 304 even when it prints the response headers.
        const { stdout } = await execGh(args, options).catch((error) => ({ stdout: error.stdout ?? '' }));
        const response = readGhResponse(stdout);
        if (response.status !== 200 || !visibility.isPublic(project)) continue;
        const items = JSON.parse(response.body).slice(0, maxCommitsPerRepo);
        lists.set(project, { etag: response.etag,
          commits: items.map(commitFields).filter((item) => item && !isCheckpointSubject(item.subject)) });
      } catch {
        // Keep the previous successful list through transient API errors.
      }
    }

    const candidates = projects.flatMap((projectKey) => (lists.get(projectKey)?.commits ?? []).map((item) => ({ ...item, projectKey })));
    const newest = new Map([...cache, ...candidates.map((item) => [item.sha, item])].sort((a, b) => byRecency(a[1], b[1])));
    const retain = new Set([...newest.keys()].slice(0, cacheLimit));
    const localShas = knownShas();
    const requests = [...new Map(candidates.sort(byRecency).filter((item) => visibility.isPublic(item.projectKey))
      .map((item) => [item.sha, item])).values()]
      .filter(({ sha }) => retain.has(sha) && !localShas.has(sha) && !cache.has(sha)).slice(0, 20);
    let dirty = false;
    async function fillDetails() {
      while (!controller.signal.aborted && requests.length) {
        const { sha, projectKey } = requests.shift();
        if (!visibility.isPublic(projectKey)) continue;
        try {
          const { stdout } = await execGh(['api', `repos/${projectKey.slice(7)}/commits/${sha}`, '--hostname', 'github.com'], options);
          const detail = commitDetail(JSON.parse(stdout), sha);
          if (detail && visibility.isPublic(projectKey)) {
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
    running = poll().finally(() => {
      running = undefined;
      if (pollAgain) {
        pollAgain = false;
        void refresh()?.catch(() => {});
      }
    });
    return running;
  }

  const unsubscribe = visibility.subscribe((key, isPublic) => {
    if (!isPublic || !projects.includes(key) || timer == null || waitingForVisibility) return;
    if (running) pollAgain = true;
    else void refresh()?.catch(() => {});
  });
  return {
    get commits() { return commits; },
    getDetails(sha) { return cache.get(sha)?.files; },
    refresh,
    start() {
      if (timer != null || controller.signal.aborted) return;
      // The first poll waits for visibility, including for explicitly configured repositories.
      void refresh()?.catch(() => {});
      timer = timers.setInterval(() => { void refresh()?.catch(() => {}); }, pollIntervalMs);
      timer?.unref?.();
    },
    stop() {
      controller.abort();
      unsubscribe();
      if (!visibilityGate) visibility.stop();
      if (timer != null) timers.clearInterval(timer);
    }
  };
}
