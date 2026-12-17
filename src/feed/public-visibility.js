import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { githubFeedProjectPattern } from '../core/config.mjs';

const exec = promisify(execFile);
const requestTimeoutMs = 8000;
const githubKey = (key) => typeof key === 'string' && githubFeedProjectPattern.test(key);
const publicRepo = (data, slug) => data?.private === false &&
  String(data.visibility || '').toLowerCase() === 'public' &&
  typeof data.full_name === 'string' && data.full_name.toLowerCase() === slug;
const excluded = Object.freeze({ public: false });

export function readGhResponse(stdout) {
  const separator = /\r?\n\r?\n/.exec(stdout);
  const head = separator ? stdout.slice(0, separator.index) : stdout;
  return {
    status: Number(/^HTTP\/\S+\s+(\d{3})\b/.exec(head)?.[1]),
    etag: /^etag:[ \t]*([^\r\n]+)/im.exec(head)?.[1].trim(),
    body: separator ? stdout.slice(separator.index + separator[0].length) : ''
  };
}

export class PublicVisibilityGate {
  constructor({ publicProjects = [], visibilityCheckIntervalMs = 60000, anonymousVerifyIntervalMs = 600000 } = {}, {
    execGh = (args, options) => exec('gh', args, options), fetchImpl = fetch, env = process.env,
    now = Date.now, timers = globalThis
  } = {}) {
    this.projects = [...new Set(publicProjects.filter(githubKey).map((key) => key.toLowerCase()))];
    this.interval = visibilityCheckIntervalMs;
    this.anonymousInterval = anonymousVerifyIntervalMs;
    this.execGh = execGh;
    this.fetch = fetchImpl;
    this.env = { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' };
    this.now = now;
    this.timers = timers;
    this.abort = new AbortController();
    this.results = new Map();
    this.checks = new Map();
    this.listeners = new Set();
  }

  isPublic(key) {
    return !this.abort.signal.aborted && this.results.get(key.toLowerCase())?.public === true;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async request(run) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.abort.signal]);
    signal.throwIfAborted();
    const timeout = this.timers.setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout?.unref?.();
    let onAbort;
    const canceled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([canceled, run(signal)]);
    } finally {
      this.timers.clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async check(key, prior) {
    const slug = key.slice('github:'.length);
    try {
      const { stdout } = await this.request((signal) => this.execGh(
        ['api', `repos/${slug}`, '--hostname', 'github.com', '--include'],
        { env: this.env, timeout: requestTimeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, signal }
      ));
      const { status, body } = readGhResponse(stdout);
      if (status !== 200 || !publicRepo(JSON.parse(body), slug)) return excluded;
      if (prior.public && this.now() - prior.anonymousAt < this.anonymousInterval) return prior;

      const etag = prior.public ? prior.etag : null;
      return await this.request(async (signal) => {
        const response = await this.fetch('https://api.github.com/repos/' + slug, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orca-usage-governor',
            ...(etag && { 'If-None-Match': etag }) },
          credentials: 'omit', redirect: 'error', signal
        });
        if (response.status === 304 && etag) return { ...prior, anonymousAt: this.now() };
        if (response.status !== 200) {
          void response.body?.cancel().catch(() => {});
          return excluded;
        }
        if (!publicRepo(await response.json(), slug)) return excluded;
        return { public: true, etag: response.headers.get('ETag'), anonymousAt: this.now() };
      });
    } catch {
      return excluded;
    }
  }

  verifyRepoPublic(repoSlug) {
    const key = typeof repoSlug === 'string' ? ('github:' + repoSlug).toLowerCase() : '';
    if (!githubKey(key) || this.abort.signal.aborted) return Promise.resolve(excluded);
    if (!this.checks.has(key)) {
      const prior = this.results.get(key) ?? excluded;
      const pending = this.check(key, prior).then((result) => {
        if (this.abort.signal.aborted) return excluded;
        this.results.set(key, result);
        if (prior.public !== result.public) {
          for (const listener of this.listeners) listener(key, result.public);
        }
        return result;
      }).finally(() => this.checks.delete(key));
      this.checks.set(key, pending);
    }
    return this.checks.get(key);
  }

  refresh() {
    return Promise.all(this.projects.map((key) => this.verifyRepoPublic(key.slice('github:'.length))));
  }

  start() {
    if (!this.initial) {
      this.initial = this.refresh();
      if (this.projects.length && !this.abort.signal.aborted) {
        this.timer = this.timers.setInterval(() => { void this.refresh(); }, this.interval);
        this.timer?.unref?.();
      }
    }
    return this.initial;
  }

  stop() {
    this.abort.abort();
    if (this.timer != null) this.timers.clearInterval(this.timer);
    this.listeners.clear();
  }
}
