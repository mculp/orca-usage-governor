#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { isEphemeralRepoPath, recordCommitProvenance, recordRewriteProvenance } from '../src/provenance.js';

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.status !== 0) throw new Error('Git metadata unavailable');
  return result.stdout.trimEnd();
}

function chain(commonDir, name, args, input) {
  const hook = join(commonDir, 'hooks', name);
  accessSync(hook, constants.X_OK);
  if (realpathSync(hook) === realpathSync(process.argv[1])) return;
  spawnSync(hook, args, {
    env: { ...process.env, ORCA_GOVERNOR_CHAIN_HOOK: hook },
    input,
    stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit']
  });
}

function gitDirectories(cwd) {
  let gitDir = resolve(cwd, process.env.GIT_DIR ?? '.git');
  if (!process.env.GIT_DIR) {
    try {
      const pointer = /^gitdir: (.+)$/.exec(readFileSync(gitDir, 'utf8').trim())?.[1];
      if (pointer) gitDir = resolve(dirname(gitDir), pointer);
    } catch (error) {
      if (error.code !== 'EISDIR') throw error;
    }
  }
  if (process.env.GIT_COMMON_DIR) return [gitDir, resolve(cwd, process.env.GIT_COMMON_DIR)];
  try {
    return [gitDir, resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [gitDir, gitDir];
  }
}

function commitMetadata(head, commonDir) {
  // Git normally invokes post-commit immediately after writing a loose object.
  // Reftable, packed objects, and alternate object stores use Git's own reader.
  try {
    const ref = /^ref: (refs\/heads\/.+)$/.exec(head)?.[1];
    const commitSha = ref ? readFileSync(join(commonDir, ref), 'utf8').trim() : head;
    if (sha.test(commitSha)) {
      const object = inflateSync(readFileSync(join(commonDir, 'objects', commitSha.slice(0, 2), commitSha.slice(2))));
      const [header] = object.toString('utf8').split('\n\n', 1);
      const seconds = /^committer .* (\d+) [+-]\d{4}$/m.exec(header)?.[1];
      if (seconds) return [commitSha, Number(seconds) * 1000];
    }
  } catch {
    // Fall through to Git for non-loose storage and unusual repository layouts.
  }
  return git(['show', '-s', '--format=%H%x00%cI', 'HEAD']).split('\0');
}

function main([name, ...args]) {
  if (!['post-commit', 'post-rewrite'].includes(name)) return;
  if (process.env.ORCA_GOVERNOR_DISABLE_HOOKS === '1') return;
  const worktreePath = process.cwd();
  const [gitDir, commonDir] = gitDirectories(worktreePath);
  if (process.env.ORCA_GOVERNOR_CHAIN_HOOK === join(commonDir, 'hooks', name)) return;
  if (isEphemeralRepoPath(worktreePath, process.env) ||
      isEphemeralRepoPath(commonDir, process.env) ||
      isEphemeralRepoPath(gitDir, process.env)) return;
  const input = name === 'post-rewrite' ? readFileSync(0) : undefined;
  const context = { repoRoot: commonDir, worktreePath, host: 'local' };
  try {
    if (name === 'post-commit') {
      const head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim();
      const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
      const [commitSha, committedAt] = commitMetadata(head, commonDir);
      recordCommitProvenance({
        ...context, commitSha, branch, committedAt, projectId: process.env.ORCA_PROJECT_ID, env: process.env
      });
    } else {
      const pairs = input.toString('utf8').split('\n').flatMap((line) => {
        const [oldSha, newSha] = line.trim().split(/\s+/);
        return sha.test(oldSha) && sha.test(newSha) ? [{ oldSha, newSha }] : [];
      });
      recordRewriteProvenance(pairs, context);
    }
  } catch {
    // A provenance write must never affect Git or suppress an existing hook.
  }
  chain(commonDir, name, args, input);
}

try {
  main(process.argv.slice(2));
} catch {
  // Missing metadata, inaccessible storage and missing legacy hooks are nonfatal.
}
