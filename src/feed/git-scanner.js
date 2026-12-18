import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { classifyCommitArea } from './summarizer.js';
import { parsePrNumber } from './pr-merges.js';

const exec = promisify(execFile);
const diffFlags = ['--no-ext-diff', '--no-textconv'];
const refFormat = '%(refname)%09%(objectname)%09%(symref)';
const branchRefs = ['refs/heads', 'refs/remotes'];
const checkpointRefs = 'refs/orca/';
const filePreviewLimit = 20;
export const hour = 3600e3;
export const day = 86400e3;
export const recentShaLimit = 2000;
export const commitSha40 = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : null;
export const isCommitSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
export const isCheckpointSubject = (subject) => subject.startsWith('orca checkpoint ref=');
export const byRecency = (a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt);

export function indexCommitTimes(commits) {
  const times = new Map();
  for (const commit of commits) {
    const sha = commitSha40(commit?.sha);
    if (!sha || !Number.isFinite(Date.parse(commit.committedAt))) continue;
    const existing = times.get(sha);
    if (!existing || byRecency(commit, existing) < 0) times.set(sha, { sha, committedAt: commit.committedAt });
  }
  return times;
}

export function commitsInWindow(commits, now, duration) {
  return [...commits].filter(({ committedAt }) => {
    const time = Date.parse(committedAt);
    return time >= now - duration && time <= now;
  });
}

export async function readGit(path, args) {
  // Hook and agent processes can carry repository overrides in their environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const { stdout } = await exec('git', ['--no-replace-objects', '-C', path, ...args], {
    env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' },
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  });
  return stdout;
}

function branchName(ref) {
  return ref.replace(/^refs\/(?:heads\/|remotes\/origin\/|remotes\/)/, '');
}

function parseLog(raw) {
  const commits = [];
  const tokens = raw.split('\0');
  let current;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (isCommitSha(token)) {
      const [shortSha, subject, body, authorName, committedAt, parentShas] = tokens.slice(i + 1, i + 7);
      i += 6;
      const parents = parentShas.split(' ').filter(isCommitSha);
      current = { sha: token, shortSha, subject, body: body.trimEnd(), authorName, committedAt, parents,
        isMerge: parents.length >= 2, prNumber: parsePrNumber(subject),
        files: [], diffstat: { files: 0, insertions: 0, deletions: 0 } };
      commits.push(current);
    } else {
      const stat = /^\n?(\d+|-)\t(\d+|-)\t(.*)$/s.exec(token);
      if (!stat || !current) continue;
      // Rename records carry the old and new paths in the next two fields.
      const changedPath = stat[3] || tokens[i + 2];
      if (!stat[3]) i += 2;
      current.diffstat.files++;
      if (changedPath) current.files.push(changedPath);
      current.diffstat.insertions += Number(stat[1]) || 0;
      current.diffstat.deletions += Number(stat[2]) || 0;
    }
  }
  for (const commit of commits) {
    if (commit.files.length <= filePreviewLimit) continue;
    commit.summaryArea = classifyCommitArea(commit.files, commit.diffstat.files);
    commit.files = commit.files.slice(0, filePreviewLimit);
  }
  return commits;
}

async function scanRecentShas(path, now) {
  const raw = await readGit(path, [
    'log', '--exclude=' + checkpointRefs + '*', '--all', '--since=' + new Date(now - 30 * day).toISOString(),
    '--format=%H%x1f%cI%x1f%s', '--max-count=' + recentShaLimit, '--no-color', '--no-notes', '--no-show-signature'
  ]);
  const commits = raw.trimEnd().split('\n').flatMap((line) => {
    const [sha, committedAt, subject = ''] = line.split('\x1f');
    return isCheckpointSubject(subject) ? [] : [{ sha, committedAt }];
  });
  return [...indexCommitTimes(commits).values()];
}

function recentActivity(result, now) {
  const recentShas = commitsInWindow(result.windowScan, now, 30 * day);
  const commits1h = commitsInWindow(recentShas, now, hour).length;
  const commits24h = commitsInWindow(recentShas, now, day).length;
  const commits7d = commitsInWindow(recentShas, now, 7 * day).length;
  const commits30d = recentShas.length;
  return commits1h === result.commits1h && commits24h === result.commits24h &&
    commits7d === result.commits7d && commits30d === result.commits30d &&
    recentShas.every((item, i) => item === result.recentShas[i]) ? result :
    { ...result, recentShas, commits1h, commits24h, commits7d, commits30d };
}

export async function scanRepo(path, limit, previous, now = Date.now()) {
  const [refs, worktrees] = await Promise.all([
    readGit(path, ['for-each-ref', '--format=' + refFormat]),
    readGit(path, ['worktree', 'list', '--porcelain', '-z'])
  ]);
  const publicRefs = refs.trimEnd().split('\n').filter((line) => !line.startsWith(checkpointRefs));
  const signature = limit + '\0' + publicRefs.join('\n') + '\0' + worktrees;
  if (signature === previous?.signature && now >= previous.windowScannedAt &&
      previous.commits.every((c) => !c.isMerge || c.mergeConstituentShas)) return recentActivity(previous, now);
  const branches = publicRefs.map((line) => line.split('\t'))
    .filter(([ref]) => branchRefs.some((prefix) => ref.startsWith(prefix + '/')));
  const originDefault = branches.find(([ref]) => ref === 'refs/remotes/origin/HEAD')?.[2];
  const currentBranch = worktrees.split('\0').find((item) => item.startsWith('branch refs/heads/'))?.slice(7);
  const defaultRef = originDefault ?? ['main', 'master', 'trunk']
    .flatMap((name) => ['refs/heads/' + name, 'refs/remotes/origin/' + name])
    .find((ref) => branches.some(([branch]) => branch === ref)) ?? currentBranch;
  const defaultBranch = defaultRef ? branchName(defaultRef) : null;
  let commits;
  // Backfill if a checkpoint is reachable through a regular branch or worktree HEAD.
  for (let count = limit; ; count *= 2) {
    const raw = await readGit(path, [
      'log', '--exclude=' + checkpointRefs + '*', '--all', '--date-order', '-n', String(count), '-z',
      '--format=%H%x00%h%x00%s%x00%b%x00%an%x00%cI%x00%P', '--no-color', '--no-notes', '--no-show-signature',
      '--diff-merges=first-parent', '--numstat', '-M', ...diffFlags
    ]);
    const parsed = parseLog(raw);
    commits = parsed.filter(({ subject }) => !isCheckpointSubject(subject)).slice(0, limit);
    if (commits.length === limit || parsed.length < count) break;
  }
  // Resolve branch membership for each visible commit, including ancestors.
  // Batches bound subprocess concurrency even in repositories with many refs.
  const previousCommits = new Map(previous?.commits.map((commit) => [commit.sha, commit]));
  for (let i = 0; i < commits.length; i += 8) {
    await Promise.all(commits.slice(i, i + 8).map(async (commit) => {
      const contains = await readGit(path, [
        'for-each-ref', '--contains=' + commit.sha, '--format=%(refname)%09%(symref)', ...branchRefs
      ]);
      const names = contains.trimEnd().split('\n').filter(Boolean).map((line) => line.split('\t'))
        .filter(([, symref]) => !symref).map(([ref]) => ref);
      commit.isMain = Boolean(defaultRef && names.some((ref) =>
        ref === 'refs/heads/' + defaultBranch || ref === 'refs/remotes/origin/' + defaultBranch));
      commit.branches = [...new Set(names.map(branchName))];
      if (commit.isMerge) {
        const cached = previousCommits.get(commit.sha)?.mergeConstituentShas;
        if (cached) {
          commit.mergeConstituentShas = cached;
        } else {
          const [first, ...sides] = commit.parents;
          try {
            const ranges = [];
            for (const side of sides) {
              ranges.push(await readGit(path, ['rev-list', '--max-count=200', `${first}..${side}`, '--']));
            }
            commit.mergeConstituentShas = [...new Set(ranges.flatMap((range) => range.split('\n')))]
              .filter((sha) => isCommitSha(sha) && sha !== commit.sha);
          } catch {
            // A shallow or incomplete repository may lack a parent object.
          }
        }
      }
    }));
  }
  return recentActivity({ signature, defaultBranch, commits, windowScan: await scanRecentShas(path, now), windowScannedAt: now }, now);
}

export async function getCommitDetails(repoPath, sha) {
  if (!isCommitSha(sha)) return null;
  const [object, parent] = (await readGit(repoPath, ['rev-list', '-1', '--parents', sha, '--'])).trim().split(' ');
  if (object !== sha) return null;
  const args = ['diff-tree', '--root', '-r', '-z', '--no-commit-id', '-M', ...diffFlags];
  const revs = parent ? [parent, sha] : [sha];
  const [numstat, nameStatus] = await Promise.all([
    readGit(repoPath, [...args, '--numstat', ...revs, '--']),
    readGit(repoPath, [...args, '--name-status', ...revs, '--'])
  ]);
  const numbers = new Map();
  const fields = numstat.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(fields[i]);
    if (!match) continue;
    const path = fields[i].slice(match[0].length) || fields[i += 2];
    numbers.set(path, { insertions: Number(match[1]) || 0, deletions: Number(match[2]) || 0 });
  }
  const entries = nameStatus.split('\0');
  const files = [];
  for (let i = 0; entries[i]; i++) {
    const status = entries[i][0];
    if (status === 'R' || status === 'C') i++;
    const path = entries[++i];
    files.push({ path, insertions: 0, deletions: 0, ...numbers.get(path), status });
  }
  return files;
}

export async function gitDirectories(path) {
  const dirs = await readGit(path, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  return [...new Set(dirs.trimEnd().split('\n'))];
}

export function watchFeed(onChange, pollIntervalMs, stateDir) {
  const watchers = new Map();
  const stateFiles = new Set(['commit-provenance.jsonl', 'launch-bindings.jsonl', 'decisions.jsonl', 'provenance-meta.json']);
  const gitEntries = /^(HEAD|logs[\\/]HEAD|refs|worktrees|packed-refs)(?:$|[\\/])/;
  let debounce;
  let closed = false;

  function changed() {
    clearTimeout(debounce);
    debounce = setTimeout(onChange, 125);
  }
  function update(gitDirs) {
    if (closed) return;
    const targets = new Map();
    for (const dir of gitDirs) {
      targets.set(dir, { recursive: true, match: (name) => gitEntries.test(name) });
    }
    targets.set(stateDir, { recursive: false, match: (name) => stateFiles.has(name) });
    targets.set(dirname(stateDir), { recursive: false, match: (name) => join(dirname(stateDir), name) === stateDir });
    for (const [path, watcher] of watchers) {
      if (!targets.has(path)) {
        watcher.close();
        watchers.delete(path);
      }
    }
    for (const [path, { recursive, match }] of targets) {
      if (watchers.has(path)) continue;
      try {
        const watcher = watch(path, { recursive }, (event, name) => {
          if (!name || match(name)) changed();
          if (event === 'rename' && !name) {
            watcher.close();
            watchers.delete(path);
          }
        });
        watchers.set(path, watcher);
        watcher.on('error', () => {
          watcher.close();
          watchers.delete(path);
        });
      } catch {
        // Polling covers absent directories and platforms without recursive watch.
      }
    }
  }

  const poll = setInterval(onChange, pollIntervalMs);
  update([]);
  return {
    update,
    close() {
      closed = true;
      clearTimeout(debounce);
      clearInterval(poll);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    }
  };
}
