import { MODEL_POLICY } from './catalog.mjs';

const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const CLAUDE_FAMILY_ALIASES = new Set(['claude', 'anthropic']);
const CLAUDE_SLUG_RE = /^(?:claude(?:$|[-_])|fable|opus|sonnet|haiku)/i;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function globMatch(pattern, value) {
  if (typeof pattern !== 'string' || typeof value !== 'string') return false;
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const regex = new RegExp('^' + trimmed.split('*').map(escapeRegex).join('.*') + '$', 'i');
  return regex.test(value);
}

function normalizePosixPath(value) {
  const slashed = value.replaceAll('\\', '/');
  const isAbs = slashed.startsWith('/') || /^[a-z]:\//i.test(slashed);
  const drive = /^[a-z]:/i.test(slashed) ? slashed.slice(0, 2).toLowerCase() : '';
  const body = drive ? slashed.slice(2) : slashed;
  const parts = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!isAbs) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  const joined = (drive ? drive + '/' : isAbs ? '/' : '') + parts.join('/');
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

function isPathLike(value) {
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    value.startsWith('path:') ||
    /^[a-z]:[\\/]/i.test(value) ||
    value.includes('\\') ||
    (value.includes('/') && !/^(?:id|name|github):/i.test(value) && value.split('/').length > 2)
  );
}

function pathBasename(normalizedPath) {
  const idx = normalizedPath.lastIndexOf('/');
  return idx >= 0 ? normalizedPath.slice(idx + 1) : normalizedPath;
}

function pathMatchesPrefix(candidatePath, prefixPath) {
  const cand = candidatePath.toLowerCase();
  const pref = prefixPath.toLowerCase();
  if (!cand || !pref) return false;
  if (pref === '/') return cand.startsWith('/');
  return cand === pref || cand.startsWith(pref + '/');
}

function addWorkspaceSegmentSlugs(normalizedPath, slugs) {
  const match = /(?:^|\/)workspaces\/([^/]+)(?:\/|$)/i.exec(normalizedPath);
  if (match?.[1]) slugs.add(match[1].toLowerCase());
}

function collectContextTargets(context = {}) {
  const slugs = new Set();
  const uuids = new Set();
  const paths = new Set();

  const ingestString = (raw, { allowBasename = false } = {}) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    const boundary = trimmed.indexOf('::');
    if (boundary > 0) {
      const left = trimmed.slice(0, boundary).trim();
      const right = trimmed.slice(boundary + 2).trim();
      ingestString(left, { allowBasename: false });
      ingestString(right, { allowBasename: true });
      return;
    }

    if (/^id:/i.test(trimmed)) {
      const stripped = trimmed.slice(3).trim();
      if (stripped) {
        if (UUID_RE.test(stripped)) uuids.add(stripped.toLowerCase());
        slugs.add(stripped.toLowerCase());
      }
      return;
    }

    if (/^name:/i.test(trimmed)) {
      const stripped = trimmed.slice(5).trim();
      if (stripped) slugs.add(stripped.toLowerCase());
      return;
    }

    if (/^path:/i.test(trimmed)) {
      const stripped = trimmed.slice(5).trim();
      if (stripped) ingestString(stripped, { allowBasename: true });
      return;
    }

    if (UUID_RE.test(trimmed)) {
      uuids.add(trimmed.toLowerCase());
      slugs.add(trimmed.toLowerCase());
      return;
    }

    if (isPathLike(trimmed)) {
      const norm = normalizePosixPath(trimmed);
      if (norm) {
        paths.add(norm);
        addWorkspaceSegmentSlugs(norm, slugs);
        if (allowBasename) {
          const base = pathBasename(norm);
          if (base) slugs.add(base.toLowerCase());
        }
      }
      return;
    }

    slugs.add(trimmed.toLowerCase());
    if (trimmed.includes('/')) {
      const last = trimmed.split('/').at(-1);
      if (last && allowBasename) slugs.add(last.toLowerCase());
    }
  };

  ingestString(context.repo, { allowBasename: true });
  ingestString(context.repoId, { allowBasename: false });
  ingestString(context.repoName, { allowBasename: false });
  ingestString(context.project, { allowBasename: true });
  ingestString(context.projectPath, { allowBasename: true });
  ingestString(context.worktree, { allowBasename: true });
  ingestString(context.worktreePath, { allowBasename: true });
  ingestString(context.cwd, { allowBasename: true });

  return { slugs, uuids, paths };
}

function lockMatchesTargets(lock, targets) {
  const { slugs, uuids, paths } = targets;

  for (const rawEntry of lock.matchRepos ?? []) {
    if (typeof rawEntry !== 'string') continue;
    const entry = rawEntry.trim();
    if (!entry) continue;

    if (/^id:/i.test(entry)) {
      const stripped = entry.slice(3).trim().toLowerCase();
      if (stripped && (uuids.has(stripped) || slugs.has(stripped))) return true;
      continue;
    }

    if (UUID_RE.test(entry)) {
      const lower = entry.toLowerCase();
      if (uuids.has(lower) || slugs.has(lower)) return true;
      continue;
    }

    if (isPathLike(entry)) {
      const norm = normalizePosixPath(entry.replace(/^path:/i, ''));
      for (const candidatePath of paths) {
        if (pathMatchesPrefix(candidatePath, norm)) return true;
      }
      continue;
    }

    if (slugs.has(entry.toLowerCase())) return true;
  }

  for (const rawPrefix of lock.matchPathPrefixes ?? []) {
    if (typeof rawPrefix !== 'string') continue;
    const prefix = rawPrefix.trim().replace(/^path:/i, '');
    if (!prefix) continue;
    const normPrefix = normalizePosixPath(prefix);
    for (const candidatePath of paths) {
      if (pathMatchesPrefix(candidatePath, normPrefix)) return true;
    }
  }

  return false;
}

export function matchRepoLock(policy, context = {}) {
  const locks = Array.isArray(policy?.repoLocks) ? policy.repoLocks : [];
  if (!locks.length || !context || typeof context !== 'object') return null;
  const targets = collectContextTargets(context);
  if (!targets.slugs.size && !targets.uuids.size && !targets.paths.size) return null;
  for (const lock of locks) {
    if (!lock || lock.enabled === false) continue;
    if (lockMatchesTargets(lock, targets)) return lock;
  }
  return null;
}

function parseModelInput(modelId, agentHint) {
  let rawId = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  const rawAgent = typeof agentHint === 'string' ? agentHint.trim().toLowerCase() : '';

  if (rawId) {
    const colon = rawId.indexOf(':');
    if (colon > 0) rawId = rawId.slice(0, colon).trim();
  }

  let fullId = '';
  let slug = '';
  let agent = rawAgent;

  if (rawId.includes('/')) {
    const slash = rawId.indexOf('/');
    const idAgent = rawId.slice(0, slash).trim();
    const idSlug = rawId.slice(slash + 1).trim();
    fullId = `${idAgent}/${idSlug}`;
    slug = idSlug;
    agent = idAgent || rawAgent;
  } else if (rawId) {
    slug = rawId;
    fullId = rawAgent ? `${rawAgent}/${rawId}` : rawId;
  }

  const catalogEntry = fullId && Object.hasOwn(MODEL_POLICY, fullId) ? MODEL_POLICY[fullId] : null;
  const quotaPool = catalogEntry?.pool ?? null;
  return { fullId, slug, agent, quotaPool };
}

function isClaudeAnthropicFamily({ fullId, slug, agent, quotaPool }) {
  if (CLAUDE_FAMILY_ALIASES.has(agent)) return true;
  if (quotaPool === 'claude' || quotaPool === 'fable') return true;
  if (fullId.startsWith('claude/') || fullId.startsWith('anthropic/')) return true;
  if (fullId.includes('/claude-') || fullId.includes('anthropic')) return true;
  if (slug && CLAUDE_SLUG_RE.test(slug)) return true;
  return false;
}

export function isModelDeniedByLock(lock, modelId, agentHint = null) {
  if (!lock || lock.enabled === false) return false;
  const parsed = parseModelInput(modelId, agentHint);
  const { fullId, slug, agent, quotaPool } = parsed;

  const denyProviders = Array.isArray(lock.denyProviders)
    ? lock.denyProviders.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
    : [];

  for (const provider of denyProviders) {
    if (CLAUDE_FAMILY_ALIASES.has(provider)) {
      if (isClaudeAnthropicFamily(parsed)) return true;
      continue;
    }
    if (provider === 'openai' && (agent === 'codex' || quotaPool === 'codex')) return true;
    if (provider === 'google' && (agent === 'antigravity' || quotaPool === 'gemini')) return true;
    if (agent === provider || quotaPool === provider) return true;
    if (fullId && fullId.startsWith(provider + '/')) return true;
  }

  const denyPatterns = Array.isArray(lock.denyModelPatterns) ? lock.denyModelPatterns : [];
  for (const pattern of denyPatterns) {
    if (fullId && globMatch(pattern, fullId)) return true;
    if (slug && globMatch(pattern, slug)) return true;
    if (!fullId && agent && globMatch(pattern, agent + '/')) return true;
  }

  const allowedModels = Array.isArray(lock.allowedModels)
    ? lock.allowedModels.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
    : [];
  if (allowedModels.length > 0) {
    if (fullId) {
      return !allowedModels.includes(fullId);
    }
    const allowedAgents = new Set(allowedModels.map((entry) => entry.split('/')[0]).filter(Boolean));
    if (!agent || !allowedAgents.has(agent)) return true;
  }

  return false;
}

export function repoLockSummary(lock, { blocked = false } = {}) {
  if (!lock) return null;
  if (blocked) {
    return {
      id: lock.id,
      reason: lock.reason ?? 'repo_policy_lock',
      allowedModels: [...(lock.allowedModels ?? [])],
      denyProviders: [...(lock.denyProviders ?? [])],
      matched: true,
      blocked: true
    };
  }
  return {
    id: lock.id,
    reason: lock.reason ?? 'repo_policy_lock',
    enforced: true
  };
}
