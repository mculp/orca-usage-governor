import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gitDirectories, readGit } from './git-scanner.js';

const exec = promisify(execFile);

export function githubProjectKey(value) {
  if (typeof value !== 'string') return null;
  const match = /^(?:github:|git@github\.com:|(?:https?|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|ssh:\/\/(?:git@)?(?:ssh\.)?github\.com(?::\d+)?\/)([\w.-]+)\/([\w.-]+)\/?$/i
    .exec(value.trim());
  if (!match) return null;
  const [owner, repo] = [match[1], match[2].replace(/\.git$/i, '')];
  return repo && [owner, repo].every((part) => part !== '.' && part !== '..')
    ? ('github:' + owner + '/' + repo).toLowerCase()
    : null;
}

async function localSetups(env) {
  try {
    const { stdout } = await exec(env.ORCA_CLI_COMMAND || 'orca', [
      'project', 'setups', '--environment', 'local', '--json'
    ], { env, timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    const reply = JSON.parse(stdout);
    if (reply.ok !== false && Array.isArray(reply.result?.setups)) return reply.result.setups;
  } catch {
    // Standalone installations can use extraRepos without an Orca runtime.
  }
  return [];
}

export async function discoverProjects(config, { env = process.env, setups } = {}) {
  setups ??= await localSetups(env);
  const id = (value) => String(value ?? '').replace(/^id:/, '').toLowerCase();
  const retired = new Set((config.hosts?.local?.retiredRepoIds ?? []).map(id));
  const retiredPaths = new Set();
  const candidates = [];
  for (const entry of [...setups, ...(config.feed?.extraRepos ?? [])]) {
    if (typeof entry?.path !== 'string' || !entry.path) continue;
    const home = env.HOME || homedir();
    const path = resolve(entry.path.startsWith('~/') ? join(home, entry.path.slice(2)) : entry.path);
    try {
      const resolved = await realpath(path);
      if ([entry.repoId, entry.projectId].some((value) => retired.has(id(value)))) {
        retiredPaths.add(resolved);
        continue;
      }
      const git = await stat(join(resolved, '.git'));
      if (git.isDirectory() || git.isFile()) candidates.push({ ...entry, path: resolved });
    } catch {
      // Removed checkouts and non-Git folders are normal in the inventory.
    }
  }
  const paths = new Map();
  for (const entry of candidates) {
    if (retiredPaths.has(entry.path)) continue;
    const prior = paths.get(entry.path);
    paths.set(entry.path, { ...prior, ...entry });
  }
  const worktrees = new Map();
  for (const { path, projectId, name, displayName } of paths.values()) {
    try {
      const dirs = await gitDirectories(path);
      const commonDir = dirs.at(-1);
      const origin = await readGit(path, ['config', '--get', 'remote.origin.url']).catch(() => '');
      const root = basename(commonDir) === '.git' ? resolve(commonDir, '..') : path;
      const key = githubProjectKey(projectId) ?? githubProjectKey(origin) ?? 'local:' + basename(root);
      const prior = worktrees.get(commonDir);
      if (prior) {
        prior.dirs = [...new Set([...prior.dirs, ...dirs])];
        if (prior.key.startsWith('local:') && key.startsWith('github:')) prior.key = key;
        continue;
      }
      worktrees.set(commonDir, {
        key, path, dirs,
        name: name ?? (key.startsWith('github:') ? key.split('/').at(-1) : key.slice('local:'.length)),
        displayName
      });
    } catch {
      // A .git marker may refer to a checkout that no longer exists.
    }
  }
  return [...worktrees.values()];
}
