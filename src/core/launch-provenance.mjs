import { readFileSync } from 'node:fs';
import { isAbsolute, resolve, win32 } from 'node:path';
import { pairedBindingCommand, recordLaunchBinding } from '../provenance.js';
import { hasCredential } from './privacy.mjs';

const absolute = (path) => typeof path === 'string' && (isAbsolute(path) || win32.isAbsolute(path));
const workspacePath = (id) => typeof id === 'string' && id.includes('::') ? id.slice(id.indexOf('::') + 2) : null;

export function isLinkedWorktree(worktreePath) {
  if (!absolute(worktreePath)) return false;
  try {
    const gitDir = /^gitdir: (.+)$/.exec(readFileSync(resolve(worktreePath, '.git'), 'utf8').trim())?.[1];
    return Boolean(gitDir && readFileSync(resolve(worktreePath, gitDir, 'commondir'), 'utf8').trim());
  } catch {
    return false;
  }
}

export function receiptBinding(receipt, { runOrca, context, target, created, retry, repo, dispatchId, childEnv } = {}) {
  let worktree = receipt.worktree;
  let id = receipt.worktreeId ?? worktree?.id;
  let path = worktree?.path ?? receipt.worktreePath ?? workspacePath(id);
  let { sessionId, terminalHandle } = receipt;
  let createdWorkspace = created;
  if (!absolute(path) && dispatchId && (created || retry || target)) {
    const env = { ...childEnv };
    if (target) delete env.ORCA_ENVIRONMENT;
    try {
      const reply = JSON.parse(runOrca([
        'orchestration', 'worker-show', '--environment', target ?? 'local', '--dispatch', dispatchId, '--full', '--json'
      ], { ...context, env, timeout: 2000 }));
      const { worker, dispatch, workspace } = reply?.result ?? {};
      if (reply.ok === true && (worker?.dispatchId ?? reply.result.dispatchId) === dispatchId) {
        const worktreeEffect = worker?.effects?.find(({ kind }) => kind === 'worktree');
        const agentEffect = worker?.effects?.find(({ kind, role }) => kind === 'terminal' && role === 'agent');
        worktree = workspace ?? worker?.workspace ?? worktree;
        id = worktree?.id ?? worker?.worktreeId ?? worktreeEffect?.id ?? id;
        path = worktree?.path ?? worker?.worktreePath ?? workspacePath(id);
        sessionId ??= agentEffect?.sessionId ?? /^structured-agent-session-([^:]+):/.exec(dispatch?.assigneePaneKey)?.[1];
        terminalHandle ??= worker?.agentTerminalHandle ?? dispatch?.assigneeHandle;
        if (worktreeEffect) createdWorkspace = ['created_child', 'created_top_level'].includes(worktreeEffect.action);
      }
    } catch {
      // The dispatch or session identity can still provide exact attribution.
    }
  }
  const verifiedPath = absolute(path) ? path : null;
  const isIsolatedWorktree = Boolean(verifiedPath && (worktree?.isMainWorktree === false ||
    (worktree?.isMainWorktree !== true && (createdWorkspace || (!target && isLinkedWorktree(verifiedPath))))));
  return {
    worktreeId: id,
    dispatchId,
    sessionId,
    terminalHandle: typeof terminalHandle === 'string' ? terminalHandle : null,
    worktreePath: verifiedPath,
    isIsolatedWorktree,
    repoId: worktree?.repoId ?? (typeof id === 'string' && id.includes('::') ? id.split('::')[0] : null) ??
      (repo?.startsWith('id:') ? repo.slice(3) : null),
    repoPath: worktree?.repoPath ?? null,
    branch: worktree?.branch ?? null,
    startHeadSha: worktree?.head ?? worktree?.headSha ?? null
  };
}

function writePairedBinding(row, worktreeId, { target, runOrca, ...context }) {
  const env = { ...context.childEnv };
  delete env.ORCA_ENVIRONMENT;
  const read = (action, ...args) => {
    const reply = JSON.parse(runOrca(['terminal', action, '--environment', target, ...args, '--json'], {
      ...context, env, timeout: 2500
    }));
    if (reply.ok !== true) throw new Error('Paired binding unavailable');
    return reply.result;
  };
  let handle;
  try {
    const receipt = read('create', '--worktree', 'id:' + worktreeId, '--title', 'governor-provenance',
      '--command', pairedBindingCommand(row));
    handle = receipt.terminal?.handle ?? receipt.handle;
    if (typeof handle !== 'string' || !handle) return false;
    read('wait', '--terminal', handle, '--for', 'exit', '--timeout-ms', '1500');
    const { terminal } = read('read', '--terminal', handle);
    return terminal?.tail?.some((line) => line.trim() === 'GOVERNOR_BINDING_WRITTEN') === true;
  } catch {
    return false;
  } finally {
    if (handle) {
      try {
        read('close', '--terminal', handle);
      } catch {
        // A failed cleanup has no effect on the worker or the recorded binding.
      }
    }
  }
}

export function writeLaunchBinding(decision, identity, options = {}) {
  const binding = {
    ...decision,
    ...identity,
    targetHost: options.target ?? decision.host,
    timestamp: new Date((options.now ?? Date.now)()).toISOString()
  };
  // Preserve policy text only when it does not contain a local credential.
  if (hasCredential(binding.redirectReason, options.env ?? process.env)) binding.redirectReason = null;
  let row;
  try {
    row = recordLaunchBinding(binding, options);
  } catch {
    return { bindingWritten: false };
  }
  return {
    bindingWritten: true,
    ...(options.target ? {
      pairedBindingWritten: Boolean(identity.worktreeId && row.worktreePath &&
        writePairedBinding(row, identity.worktreeId, options))
    } : {})
  };
}
