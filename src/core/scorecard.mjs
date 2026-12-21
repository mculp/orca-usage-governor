import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  ASTRA,
  CURSOR,
  CURSOR_HELIUM,
  DEEPSEEK_FREE,
  FABLE,
  HELIUM,
  HYDROGEN,
  LUNA,
  NEON,
  OPUS,
  OPUS_5_6,
  SOL,
  SONNET,
  SONNET_5_6,
  canonicalModel
} from './catalog.mjs';
import { normalizeConfig, readConfig, record, runtimePaths, scorecardDefaults, writePrivate } from './config.mjs';
import { handleHashes } from './fleet.mjs';
import { hasCredential } from './privacy.mjs';
import { createOrcaDbReader } from '../feed/orca-db.js';
import { collectorOrcaFacts } from '../feed/remote-collector.js';
import {
  indexOrcaProvenance,
  loadProvenanceLaunches,
  loadProvenanceStore,
  provenancePaths,
  resolveCommitProvenance
} from '../provenance.js';

const execFileAsync = promisify(execFile);

export const SCORECARD_TIERS = Object.freeze([
  'intensive_3d',
  'orchestrator',
  'code',
  'light',
  'fast_inference'
]);

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;
const FIX_SUBJECT_RE =
  /\b(?:fix(?:es|ed|ing)?|hotfix|regression|revert|unstick|broken|dead|clip(?:ping)?|cutaway|headroom|clear(?:ance)?|overlap|blocked|rework|rollback)\b/i;
const STRONG_FIX_RE = /\b(?:fix(?:es|ed|ing)?|hotfix|regression|revert|rollback|unstick|broken|rework)\b/i;
const REGRESSION_SUBJECT_RE = /\b(?:hotfix|regression|revert|rollback|broken)\b/i;
const NEW_FEATURE_PREFIX_RE = /^(?:feat(?:\([^)]*\))?:|add\b|implement\b|introduce\b)/i;
const SAFE_JEV_HINT_RE = /^[a-z0-9_=% ();.-]{1,180}$/i;
const SEVERITY_RANK = Object.freeze({ urgent: 4, high: 3, medium: 2, low: 1 });
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'when', 'after', 'before',
  'still', 'not', 'only', 'was', 'were', 'are', 'has', 'have', 'had', 'been', 'will',
  'new', 'one', 'two', 'three', 'four', 'five', 'bug', 'bugs', 'ticket', 'tickets',
  'issue', 'issues', 'filed', 'found', 'urgent', 'high', 'medium', 'low', 'polish',
  'blocked', 'blocker', 'non', 'blocking', 'non-blocking', 'pass', 'passed', 'green',
  'fail', 'failed', 'hold', 'ready', 'report', 'audit', 'release', 'commit', 'commits',
  'still', 'does', 'cant', 'cannot', 'should', 'could', 'would', 'during', 'under', 'over'
]);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round1 = (value) => Math.round(value * 10) / 10;
const round3 = (value) => Math.round(value * 1000) / 1000;

function readJsonl(file) {
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    return [];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (record(parsed)) rows.push(parsed);
    } catch {
      // Ignore partially written lines.
    }
  }
  return rows;
}

export function normalizeModelId(row) {
  let raw = typeof row?.modelId === 'string' && row.modelId.trim() ? row.modelId.trim() : null;
  if (!raw && typeof row?.selected?.id === 'string' && row.selected.id.trim()) {
    raw = row.selected.id.trim();
  }
  if (!raw && typeof row?.model === 'string' && row.model.trim()) {
    const model = row.model.trim();
    if (model.includes('/')) {
      raw = model;
    } else if (typeof row?.harness === 'string' && row.harness.trim()) {
      raw = `${row.harness.trim()}/${model}`;
    } else if (typeof row?.selected?.agent === 'string' && row.selected.agent.trim()) {
      raw = `${row.selected.agent.trim()}/${model}`;
    }
  }
  if (!raw) return null;
  if (raw === DEEPSEEK_FREE || raw === `opencode/${DEEPSEEK_FREE}`) return DEEPSEEK_FREE;
  return canonicalModel(raw);
}

export function classifyTierGroup(tier, modelId) {
  if (modelId === undefined && typeof tier === 'string' && tier.includes('/')) {
    modelId = tier;
    tier = null;
  }
  const normalizedTier = typeof tier === 'string' ? tier.trim().toLowerCase() : null;
  const normalizedModel = typeof modelId === 'string' ? canonicalModel(modelId) : '';
  if (normalizedTier === 'fable_complex' || normalizedTier === 'intensive_3d') return 'intensive_3d';
  if (normalizedTier === 'neon_coord' || normalizedTier === 'orchestrator') return 'orchestrator';
  if (normalizedTier === 'fast_inference') return 'fast_inference';
  if (normalizedTier === 'code') return 'code';
  if (normalizedTier === 'light') return 'light';

  if (normalizedModel === DEEPSEEK_FREE || normalizedModel.startsWith('opencode/') || /flash-free/i.test(normalizedModel)) {
    return 'fast_inference';
  }
  if (!normalizedTier && (normalizedModel === FABLE || normalizedModel === ASTRA || /(?:^|[-/])(?:fable|astra)(?:[-.]|$)/i.test(normalizedModel))) {
    return 'intensive_3d';
  }
  if (!normalizedTier && /orchestrator/i.test(normalizedModel)) {
    return 'orchestrator';
  }
  if (
    [OPUS, OPUS_5_6, 'cursor/claude-opus-5-6', SOL, HELIUM, CURSOR_HELIUM, NEON].includes(normalizedModel) ||
    /(?:^|[-/])(?:opus|sol|helium|neon|carbon)(?:[-.]|$)/i.test(normalizedModel)
  ) {
    return 'code';
  }
  if (
    [SONNET, SONNET_5_6, 'cursor/claude-sonnet-5-6', HYDROGEN, LUNA, CURSOR].includes(normalizedModel) ||
    /(?:^|[-/])(?:sonnet|hydrogen|luna|haiku|terra|cursor|default)(?:[-.]|$)/i.test(normalizedModel)
  ) {
    return 'light';
  }
  return 'light';
}

export function isDocOnlyFile(file) {
  return /^(?:CHANGELOG\.md|README\.md|docs\/)/i.test(file);
}

export function isNoisySharedFile(file) {
  return (
    isDocOnlyFile(file) ||
    /^(?:package\.json|package-lock\.json|index\.html)$/i.test(file) ||
    /^(?:test|tests)\//i.test(file) ||
    /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i.test(file) ||
    /^data\/[^/]+\.json$/i.test(file)
  );
}

function specificFiles(files) {
  return files.filter((file) => !isNoisySharedFile(file));
}

function hasCodeFile(files) {
  return files.some((file) => !isDocOnlyFile(file));
}

function extractTickets(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();
  for (const match of text.matchAll(TICKET_RE)) found.add(match[1]);
  return [...found];
}

function extractKeywords(text) {
  if (typeof text !== 'string' || !text) return [];
  const cleaned = text
    .replace(TICKET_RE, ' ')
    .replace(/[*`()[\]{}:;,.!?/\\|'"—–]+/g, ' ')
    .toLowerCase();
  const tokens = new Set();
  for (const raw of cleaned.split(/\s+/)) {
    const token = raw.replace(/^-+|-+$/g, '');
    if (token.length < 3 || /^\d+$/.test(token) || STOP_WORDS.has(token)) continue;
    tokens.add(token);
    if (token.includes('-')) {
      for (const part of token.split('-')) {
        if (part.length >= 3 && !/^\d+$/.test(part) && !STOP_WORDS.has(part)) tokens.add(part);
      }
    }
  }
  return [...tokens];
}

function defaultExecGit(repoPath, args) {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore']
  });
}

function readLandedCommits(repoPath, repoName, cutoffMs, execGit) {
  if (!repoPath || !existsSync(repoPath)) return [];
  let output;
  try {
    output = execGit(repoPath, [
      'log',
      '--first-parent',
      '--max-count=600',
      `--since=${new Date(cutoffMs).toISOString()}`,
      '--format=%x1d%H%x1f%ct%x1f%s%x1f%b%x1e',
      '--name-only'
    ]);
  } catch {
    return [];
  }
  const commits = [];
  const seen = new Set();
  for (const chunk of output.split('\x1d')) {
    if (!chunk.trim()) continue;
    const splitAt = chunk.lastIndexOf('\x1e');
    if (splitAt < 0) continue;
    const meta = chunk.slice(0, splitAt).split('\x1f');
    const filesRaw = chunk.slice(splitAt + 1);
    const sha = (meta[0] ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha) || seen.has(sha)) continue;
    const committedAtSec = Number((meta[1] ?? '').trim());
    if (!Number.isFinite(committedAtSec)) continue;
    const committedAtMs = committedAtSec * 1000;
    if (committedAtMs < cutoffMs - 1000) continue;
    const subject = (meta[2] ?? '').trim();
    const body = (meta[3] ?? '').trim();
    const files = [...new Set(filesRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    seen.add(sha);
    commits.push({
      sha,
      shortSha: sha.slice(0, 7),
      committedAtMs,
      subject,
      body,
      files,
      specificFiles: specificFiles(files),
      repoName,
      tickets: extractTickets(`${subject}\n${body}`)
    });
  }
  // Oldest -> newest for chronological rework/regression attribution.
  commits.sort((a, b) => a.committedAtMs - b.committedAtMs || (a.sha < b.sha ? -1 : 1));
  return commits;
}

function resolveGitSha(repoPath, sha, execGit) {
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) return null;
  try {
    const full = execGit(repoPath, ['rev-parse', '--verify', `${sha}^{commit}`]).trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(full) ? full : null;
  } catch {
    return null;
  }
}

function resolveGitRange(repoPath, baselineSha, targetSha, execGit) {
  const target = resolveGitSha(repoPath, targetSha, execGit);
  if (!target) return [];
  const baseline = baselineSha ? resolveGitSha(repoPath, baselineSha, execGit) : null;
  if (baseline && baseline !== target) {
    try {
      const list = execGit(repoPath, ['rev-list', `${baseline}..${target}`])
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter((line) => /^[0-9a-f]{40}$/.test(line));
      if (list.length) return list;
    } catch {
      // Fall through to single target commit.
    }
  }
  return [target];
}

function isFixCommit(commit) {
  if (!hasCodeFile(commit.files)) return false;
  if (!FIX_SUBJECT_RE.test(commit.subject)) return false;
  if (NEW_FEATURE_PREFIX_RE.test(commit.subject) && !STRONG_FIX_RE.test(commit.subject)) return false;
  return true;
}

function isRevertOf(later, earlier) {
  const subject = later.subject;
  const fullText = `${later.subject}\n${later.body}`;
  if (/^Revert\s+"/i.test(subject)) {
    const quoted = /^Revert\s+"(.+?)"/i.exec(subject)?.[1]?.trim();
    if (quoted && (earlier.subject === quoted || earlier.subject.startsWith(quoted) || quoted.startsWith(earlier.subject))) {
      return true;
    }
    if (fullText.toLowerCase().includes(earlier.shortSha)) return true;
  }
  const revertBody = /\bThis reverts commit\s+([0-9a-f]{7,40})\b/gi;
  for (const match of fullText.matchAll(revertBody)) {
    if (earlier.sha.startsWith(match[1].toLowerCase())) return true;
  }
  return false;
}

function matchGlob(pattern, fileName) {
  const regex = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]') +
      '$',
    'i'
  );
  return regex.test(fileName);
}

function collectQaReportFiles(dir, pattern = 'pass-*-report.md', maxDepth = 3) {
  if (!dir || !existsSync(dir)) return [];
  let rootReal;
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    rootReal = realpathSync(dir);
  } catch {
    return [];
  }
  const files = [];
  const walk = (current, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(current, entry.name);
      let real;
      try {
        real = realpathSync(fullPath);
      } catch {
        continue;
      }
      if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(fullPath, depth + 1);
      } else if (entry.isFile() && matchGlob(pattern, entry.name)) {
        files.push(fullPath);
      }
    }
  };
  walk(dir, 0);
  files.sort();
  return files;
}

function stripMarkdown(value) {
  return value.replace(/[*`~_]+/g, '').trim();
}

function stripVerdictPrefix(line) {
  return stripMarkdown(
    line
      .trim()
      .replace(/^#{1,6}\s*/, '')
      .replace(/^(?:[-*+]\s+)+/, '')
  );
}

function findShaInLine(line, excludeSha = null) {
  const matches = line.matchAll(/(?:`|\b)([0-9a-f]{7,40})(?:`|\b)/gi);
  for (const match of matches) {
    const candidate = match[1].toLowerCase();
    // Require at least one digit so plain hex-letter words are never misread as SHAs.
    if (!/\d/.test(candidate)) continue;
    if (excludeSha && (candidate === excludeSha || excludeSha.startsWith(candidate) || candidate.startsWith(excludeSha))) {
      continue;
    }
    return candidate;
  }
  return null;
}

function parseVerdictText(raw) {
  const cleaned = stripMarkdown(raw)
    .replace(/\b(?:0|no|zero)\s+(?:fail(?:ures?|ed|s)?|blockers?|blocked|regressions?|urgent|high)\b/gi, ' ')
    .replace(/\bnot\s+(?:a\s+)?block(?:er|ed|ing)\b/gi, ' ');
  if (/\b(?:blocked|hold|no-go|fail(?:ed)?|red)\b/i.test(cleaned)) return 'blocked';
  if (/\b(?:green|go|pass(?:ed)?|ready)\b/i.test(cleaned)) return 'green';
  return 'unknown';
}

const IGNORED_FINDING_RE =
  /\b(?:not\s+re-?filed|known\s+pre-?existing|pre-?existing\s+(?:known|issue|bug|defect)|already\s+tracked|no\s+new\s+bugs?|no\s+bugs?\s+found|no\s+linear\s+tickets?|verified\s+(?:fix|pass|green)|fixed\s+in\s+this\s+pass)\b/i;

function addFinding(map, ticket, severity, segmentText) {
  const normSeverity = severity.toLowerCase();
  if (!Object.hasOwn(SEVERITY_RANK, normSeverity)) return;
  const keywords = extractKeywords(segmentText);
  const existing = map.get(ticket);
  if (!existing) {
    map.set(ticket, { ticket, severity: normSeverity, keywords });
    return;
  }
  if (SEVERITY_RANK[normSeverity] > SEVERITY_RANK[existing.severity]) {
    existing.severity = normSeverity;
  }
  const merged = new Set([...existing.keywords, ...keywords]);
  existing.keywords = [...merged];
}

export function parseQaReport(text, fileName = '') {
  const content = typeof text === 'string' ? text : '';
  const lines = content.split(/\r?\n/);
  const h1 = lines.find((line) => /^#\s+/.test(line))?.replace(/^#\s+/, '').trim() ?? '';
  const passId = fileName ? basename(fileName, extname(fileName)) : h1 || 'qa-pass';

  let targetSha = null;
  let baselineSha = null;

  for (const line of lines) {
    const clean = stripMarkdown(line);
    if (!baselineSha && /\b(?:live\s+baseline|production\s+baseline|baseline|against\s+live)\b/i.test(clean)) {
      const idx = clean.search(/\b(?:live\s+baseline|production\s+baseline|baseline|against\s+live)\b/i);
      baselineSha = findShaInLine(clean.slice(idx), targetSha);
    }
    if (
      !targetSha &&
      /\b(?:pinned\s+commit|target(?:\s+commit|\s+sha)?|candidate(?:\s+commit|\s+sha)?|certification\s+of|commit\s+sha|\bsha\b)\b/i.test(
        clean
      )
    ) {
      const withoutBaseline = clean.replace(
        /\b(?:live\s+baseline|production\s+baseline|baseline|against\s+live)\b.*$/i,
        ''
      );
      targetSha = findShaInLine(withoutBaseline, baselineSha);
    }
  }
  if (!targetSha) {
    for (const line of lines.slice(0, 15)) {
      const clean = stripMarkdown(line);
      if (/\b(?:live\s+baseline|production\s+baseline|baseline|against\s+live)\b/i.test(clean)) continue;
      const sha = findShaInLine(clean, baselineSha);
      if (sha) {
        targetSha = sha;
        break;
      }
    }
  }

  let verdict = 'unknown';
  for (let i = 0; i < lines.length; i++) {
    const clean = stripVerdictPrefix(lines[i]);
    const inline = /^(?:VERDICT|RELEASE[- ]READINESS)\s*(?::|[-—–])?\s*(.+)$/i.exec(clean);
    if (inline) {
      const parsed = parseVerdictText(inline[1]);
      if (parsed !== 'unknown') {
        verdict = parsed;
        break;
      }
    }
    if (/^#{1,4}\s*(?:verdict|release[- ]readiness)\b/i.test(lines[i].trim())) {
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        if (!lines[j].trim()) continue;
        const parsed = parseVerdictText(stripVerdictPrefix(lines[j]));
        if (parsed !== 'unknown') {
          verdict = parsed;
          break;
        }
      }
      if (verdict !== 'unknown') break;
    }
  }

  const findingsMap = new Map();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^\|?[\s:-]+\|[\s|:-]*$/.test(line)) continue;
    if (!TICKET_RE.test(line)) {
      TICKET_RE.lastIndex = 0;
      continue;
    }
    TICKET_RE.lastIndex = 0;

    // 1. Markdown table rows: | **PROJ-123** | **Urgent** | Description |
    if (line.startsWith('|') && line.includes('|')) {
      const cells = line.split('|').map((cell) => stripMarkdown(cell)).filter(Boolean);
      const joined = cells.join(' ');
      if (IGNORED_FINDING_RE.test(joined)) continue;
      const tickets = extractTickets(joined);
      const sevMatch = cells
        .map((cell) => /^\s*(urgent|high|medium|low|blocker|p0|p1)\s*$/i.exec(cell) ?? /\b(urgent|high|medium|low)\b/i.exec(cell))
        .find(Boolean);
      if (tickets.length && sevMatch) {
        const rawSev = sevMatch[1].toLowerCase();
        const severity = rawSev === 'blocker' || rawSev === 'p0' ? 'urgent' : rawSev === 'p1' ? 'high' : rawSev;
        // Skip rows explicitly marked PASS / Verified in another cell.
        if (cells.some((cell) => /^(?:pass|passed|green|verified|fixed|closed|wontfix)$/i.test(cell))) continue;
        for (const ticket of tickets) addFinding(findingsMap, ticket, severity, joined);
      }
      continue;
    }

    // 2. Prose / bullet lines (split on semicolons so "0 Urgent; One new Medium: PROJ-123" keeps the second clause).
    for (const clause of line.split(';')) {
      const cleanClause = stripMarkdown(clause)
        .replace(/\b0\s+(?:urgent|high|medium|low|new\s+bugs?|blockers?)\b/gi, ' ')
        .trim();
      if (!cleanClause || IGNORED_FINDING_RE.test(cleanClause)) continue;
      const ticketMatches = [...cleanClause.matchAll(TICKET_RE)];
      if (!ticketMatches.length) continue;

      // Multi-ticket list like "Three new non-blocking tickets filed: PROJ-1019 (Medium) desc, PROJ-1020 (Low) desc"
      if (ticketMatches.length > 1) {
        for (let idx = 0; idx < ticketMatches.length; idx++) {
          const current = ticketMatches[idx];
          const prevEnd = idx === 0 ? 0 : ticketMatches[idx - 1].index + ticketMatches[idx - 1][0].length;
          const nextStart = idx + 1 < ticketMatches.length ? ticketMatches[idx + 1].index : cleanClause.length;
          const segment = cleanClause.slice(current.index, nextStart);
          const before = cleanClause.slice(prevEnd, current.index);
          if (IGNORED_FINDING_RE.test(segment) || IGNORED_FINDING_RE.test(before)) continue;
          const afterSev = /^\s*[A-Z][A-Z0-9]{1,9}-\d+\s*(?:\(|\[|—|-|:)?\s*(urgent|high|medium|low)\b/i.exec(segment);
          const beforeSev = /\b(urgent|high|medium|low)\b/i.exec(before);
          const blockedBy = /\bblocked\s+by\b/i.test(before);
          const severity = afterSev?.[1] ?? (blockedBy ? 'urgent' : beforeSev?.[1]);
          if (severity) addFinding(findingsMap, current[1], severity, segment);
        }
        continue;
      }

      const ticket = ticketMatches[0][1];
      const ticketIndex = ticketMatches[0].index;
      const before = cleanClause.slice(0, ticketIndex);
      const after = cleanClause.slice(ticketIndex + ticket.length);
      if (/\b(?:pass|passed|verified)\b/i.test(after) && !/\b(?:filed|new|blocked)\b/i.test(before)) continue;
      const blockedBy = /\bblocked\s+by\b/i.test(before);
      const afterSev = /^\s*(?:\(|\[|—|-|:)?\s*(urgent|high|medium|low)\b/i.exec(after);
      const beforeSev = /\b(urgent|high|medium|low)\b/i.exec(before);
      const severity = blockedBy ? 'urgent' : afterSev?.[1] ?? beforeSev?.[1];
      if (severity) {
        addFinding(findingsMap, ticket, severity, cleanClause);
      }
    }
  }

  return {
    passId,
    targetSha,
    baselineSha,
    verdict,
    findings: [...findingsMap.values()]
  };
}

function commitTokenSet(commit) {
  const tokens = new Set(extractKeywords(commit.subject));
  const basenames = new Set();
  for (const file of commit.files) {
    if (isNoisySharedFile(file)) continue;
    const base = basename(file, extname(file)).toLowerCase();
    if (base.length >= 3 && !STOP_WORDS.has(base)) {
      basenames.add(base);
      tokens.add(base);
      for (const part of base.split(/[-_.]+/)) {
        if (part.length >= 3 && !STOP_WORDS.has(part)) {
          basenames.add(part);
          tokens.add(part);
        }
      }
    }
    for (const seg of file.toLowerCase().split('/')) {
      const clean = seg.replace(/\.[^.]+$/, '');
      if (clean.length >= 3 && !STOP_WORDS.has(clean)) tokens.add(clean);
    }
  }
  return { tokens, basenames };
}

function matchFindingToCommits(finding, testedAttributed, allRepoCommits) {
  const matched = new Set();
  // 1. Later fix commit for finding.ticket whose specific files overlap a tested commit.
  const fixCommits = allRepoCommits.filter((commit) => commit.tickets.includes(finding.ticket));
  for (const fix of fixCommits) {
    const useLeaf = fix.leafFiles && fix.leafFiles.length > 0;
    const fixFiles = new Set(useLeaf ? fix.leafFiles : fix.specificFiles);
    if (!fixFiles.size) continue;
    for (const candidate of testedAttributed) {
      const candidateFiles = useLeaf ? (candidate.leafFiles ?? candidate.specificFiles) : candidate.specificFiles;
      if (fix.committedAtMs > candidate.committedAtMs && candidateFiles.some((f) => fixFiles.has(f))) {
        matched.add(candidate);
      }
    }
  }
  if (matched.size) return [...matched];

  // 2. Distinctive keyword / file-basename match between finding text and tested commits.
  if (!finding.keywords.length) return [];
  const tokenMaps = testedAttributed.map((commit) => ({ commit, ...commitTokenSet(commit) }));
  const tokenFrequency = new Map();
  for (const { tokens } of tokenMaps) {
    for (const token of tokens) tokenFrequency.set(token, (tokenFrequency.get(token) ?? 0) + 1);
  }
  let bestScore = 0;
  const scored = [];
  for (const { commit, tokens, basenames } of tokenMaps) {
    let shared = 0;
    let uniqueHit = false;
    let basenameHit = false;
    for (const keyword of finding.keywords) {
      if (!tokens.has(keyword)) continue;
      shared++;
      if (basenames.has(keyword)) basenameHit = true;
      if (tokenFrequency.get(keyword) === 1 && testedAttributed.length > 1) uniqueHit = true;
    }
    if (shared >= 2 || (shared >= 1 && (basenameHit || uniqueHit))) {
      const score = shared + (basenameHit ? 2 : 0) + (uniqueHit ? 1 : 0);
      scored.push({ commit, score });
      if (score > bestScore) bestScore = score;
    }
  }
  return scored.filter((entry) => entry.score === bestScore).map((entry) => entry.commit);
}

function createCounter() {
  return {
    commits: 0,
    cleanFirstPass: 0,
    qaChecked: 0,
    qaClean: 0,
    lowFindings: 0,
    reworkCount: 0,
    regressionCount: 0,
    revertCount: 0,
    launches: 0,
    launchRejected: 0,
    launchFailed: 0,
    overrides: 0
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function finalizeMetrics(counter, { minSamples }) {
  const commits = counter.commits;
  const cleanFirstPassRatePct = commits > 0 ? round1((counter.cleanFirstPass / commits) * 100) : null;
  const qaPassRatePct = counter.qaChecked > 0 ? round1((counter.qaClean / counter.qaChecked) * 100) : null;
  const reworkRatePct = commits > 0 ? round1((counter.reworkCount / commits) * 100) : null;
  const regressionRatePct = commits > 0 ? round1((counter.regressionCount / commits) * 100) : null;
  const launchFailures = counter.launchRejected + counter.launchFailed;
  const launchAttempts = counter.launches + launchFailures;
  const launchReliabilityPct = launchAttempts > 0 ? round1((counter.launches / launchAttempts) * 100) : null;
  const confidence = commits < minSamples ? 'insufficient' : commits < 15 ? 'directional' : 'confident';
  let qualityScore = null;
  if (commits > 0) {
    const baseRate =
      qaPassRatePct !== null ? 0.65 * cleanFirstPassRatePct + 0.35 * qaPassRatePct : cleanFirstPassRatePct;
    const reliability = launchReliabilityPct ?? 100;
    const regressionPenalty = Math.min(25, (counter.regressionCount / commits) * 50);
    qualityScore = clamp(round1(0.85 * baseRate + 0.15 * reliability - regressionPenalty), 0, 100);
  }
  return {
    commits,
    cleanFirstPass: counter.cleanFirstPass,
    cleanFirstPassRatePct,
    qaChecked: counter.qaChecked,
    qaClean: counter.qaClean,
    qaPassRatePct,
    lowFindings: counter.lowFindings,
    reworkCount: counter.reworkCount,
    reworkRatePct,
    regressionCount: counter.regressionCount,
    regressionRatePct,
    revertCount: counter.revertCount,
    launches: counter.launches,
    launchFailures,
    launchReliabilityPct,
    confidence,
    qualityScore,
    routingMultiplier: 1,
    routingSignal: commits < minSamples ? 'insufficient_data' : 'neutral'
  };
}

function applyRoutingMultipliers(rows, { minSamples, routingWeight, groupBy }) {
  const groups = new Map();
  for (const row of rows) {
    const key = groupBy ? groupBy(row) : '__all__';
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    const eligible = group.filter((row) => row.commits >= minSamples && row.qualityScore !== null);
    const baseline = eligible.length > 1 ? median(eligible.map((row) => row.qualityScore)) : 80;
    for (const row of group) {
      if (row.commits < minSamples || row.qualityScore === null) {
        row.routingMultiplier = 1;
        row.routingSignal = 'insufficient_data';
        continue;
      }
      const delta = clamp(((row.qualityScore - baseline) / 100) * (routingWeight * 4), -0.25, 0.15);
      row.routingMultiplier = round3(1 + delta);
      row.routingSignal =
        row.routingMultiplier >= 1.04 ? 'boost' : row.routingMultiplier <= 0.94 ? 'caution' : 'neutral';
    }
  }
}

export function sanitizeScorecardForCache(scorecard) {
  if (!record(scorecard)) return null;
  const cleanRow = (row, extraKeys = []) => {
    const out = {};
    for (const key of extraKeys) {
      if (row[key] !== undefined) out[key] = row[key];
    }
    for (const key of [
      'commits', 'cleanFirstPass', 'cleanFirstPassRatePct',
      'qaChecked', 'qaClean', 'qaPassRatePct', 'lowFindings',
      'reworkCount', 'reworkRatePct', 'regressionCount', 'regressionRatePct', 'revertCount',
      'launches', 'launchFailures', 'launchReliabilityPct',
      'confidence', 'qualityScore', 'routingMultiplier', 'routingSignal'
    ]) {
      if (row[key] !== undefined) out[key] = row[key];
    }
    return out;
  };
  return {
    version: 1,
    generatedAt: scorecard.generatedAt,
    windowDays: scorecard.windowDays,
    reworkWindowHours: scorecard.reworkWindowHours,
    minSamples: scorecard.minSamples,
    routingWeight: scorecard.routingWeight,
    totalCommits: scorecard.totalCommits,
    attributedCommits: scorecard.attributedCommits,
    totalQaPasses: scorecard.totalQaPasses,
    qaCoveredCommits: scorecard.qaCoveredCommits,
    byTier: (scorecard.byTier ?? []).map((row) => cleanRow(row, ['tier'])),
    byModel: (scorecard.byModel ?? []).map((row) => cleanRow(row, ['tier', 'modelId', 'effort'])),
    models: (scorecard.models ?? []).map((row) => cleanRow(row, ['modelId']))
  };
}

export function writeScorecardCache(summary, options = {}) {
  const sanitized = sanitizeScorecardForCache(summary);
  if (!sanitized) return null;
  const { scorecardCacheFile } = runtimePaths(options, options.env);
  writePrivate(scorecardCacheFile, JSON.stringify(sanitized, null, 2) + '\n');
  return sanitized;
}

export function readScorecardCache(options = {}) {
  const { now = Date.now, env = process.env, maxAgeMs = CACHE_MAX_AGE_MS } = options;
  const { scorecardCacheFile } = runtimePaths(options, env);
  try {
    const parsed = JSON.parse(readFileSync(scorecardCacheFile, 'utf8'));
    if (!record(parsed) || parsed.version !== 1) return null;
    const generatedMs = Date.parse(parsed.generatedAt);
    if (!Number.isFinite(generatedMs)) return null;
    if (now() - generatedMs > maxAgeMs || generatedMs - now() > maxAgeMs) return null;
    if (!Array.isArray(parsed.byTier) || !Array.isArray(parsed.byModel) || !Array.isArray(parsed.models)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function buildJevQualityHint(cache, env = process.env) {
  if (!record(cache) || !Array.isArray(cache.byTier)) return null;
  const minSamples = Number.isSafeInteger(cache.minSamples) ? cache.minSamples : 5;
  const order = ['code', 'light', 'intensive_3d', 'orchestrator', 'fast_inference'];
  const byName = new Map(cache.byTier.map((row) => [row.tier, row]));
  const parts = [];
  for (const tier of order) {
    const row = byName.get(tier);
    if (!row || !SCORECARD_TIERS.includes(tier)) continue;
    if (!Number.isSafeInteger(row.commits) || row.commits < minSamples) continue;
    if (!Number.isFinite(row.cleanFirstPassRatePct)) continue;
    const pct = Math.round(clamp(row.cleanFirstPassRatePct, 0, 100));
    const piece = `${tier}=${pct}% clean (n=${row.commits})`;
    const candidate = parts.length ? `${parts.join('; ')}; ${piece}` : piece;
    if (candidate.length > 180) break;
    parts.push(piece);
  }
  if (!parts.length) return null;
  const hint = parts.join('; ');
  if (!SAFE_JEV_HINT_RE.test(hint) || hasCredential(hint, env)) return null;
  return hint;
}

export function lookupScorecardMultiplier(scorecard, { tierGroup, modelId, effort }) {
  if (!record(scorecard) || !modelId) return { multiplier: 1, row: null };
  const canonical = canonicalModel(modelId);
  const minSamples = Number.isSafeInteger(scorecard.minSamples) ? scorecard.minSamples : 5;
  const byModel = Array.isArray(scorecard.byModel) ? scorecard.byModel : [];
  const models = Array.isArray(scorecard.models) ? scorecard.models : [];

  const exact = byModel.find(
    (row) => row.tier === tierGroup && canonicalModel(row.modelId) === canonical && (row.effort ?? null) === (effort ?? null)
  );
  const sameTier = byModel.find(
    (row) => row.tier === tierGroup && canonicalModel(row.modelId) === canonical && row.commits >= minSamples
  );
  const rolledUp = models.find((row) => canonicalModel(row.modelId) === canonical);

  const row = [exact, sameTier, rolledUp].find(
    (candidate) => candidate && Number.isSafeInteger(candidate.commits) && candidate.commits >= minSamples
  );
  if (!row || !Number.isFinite(row.routingMultiplier)) return { multiplier: 1, row: null };
  const multiplier = round3(clamp(row.routingMultiplier, 0.75, 1.15));
  return { multiplier, row };
}

function resolveConfiguredRepos(config, options) {
  if (Array.isArray(options.repos) && options.repos.length) {
    return options.repos.map((entry) =>
      typeof entry === 'string'
        ? { name: basename(resolve(entry)), path: resolve(entry) }
        : { name: entry.name ?? basename(resolve(entry.path)), path: resolve(entry.path) }
    );
  }
  const configured = config.scorecard?.repos;
  if (Array.isArray(configured) && configured.length) {
    return configured.map((entry) => ({
      name: entry.name ?? basename(resolve(entry.path)),
      path: resolve(entry.path)
    }));
  }
  const extra = config.feed?.extraRepos;
  if (Array.isArray(extra) && extra.length) {
    return extra.map((entry) => ({
      name: entry.name ?? entry.displayName ?? basename(resolve(entry.path)),
      path: resolve(entry.path)
    }));
  }
  return [];
}

function resolveQaSources(config, options, repos) {
  if (Array.isArray(options.qaReportSources) && options.qaReportSources.length) {
    return options.qaReportSources;
  }
  if (Array.isArray(options.qaDirs) && options.qaDirs.length) {
    const defaultRepo = repos.length === 1 ? repos[0].name : undefined;
    return options.qaDirs.map((dir) => ({
      ...(defaultRepo ? { repo: defaultRepo } : {}),
      dir: resolve(dir),
      pattern: 'pass-*-report.md'
    }));
  }
  return config.scorecard?.qaReportSources ?? [];
}

function provenanceRank(prov) {
  if (!record(prov)) return 0;
  const status = prov.provenanceStatus ?? prov.status;
  if (status === 'governed' && normalizeModelId(prov)) return 4;
  if (status === 'governed') return 3;
  if (status === 'ungoverned_agent' && normalizeModelId(prov)) return 2;
  if (status !== 'manual' && status !== 'not_recorded' && normalizeModelId(prov)) return 1;
  return 0;
}

function repoWorktreePaths(repoPath, execGit) {
  const paths = new Set();
  const addPath = (value) => {
    if (!value) return;
    paths.add(value);
    try {
      paths.add(realpathSync(value));
    } catch {
      // Ignore unresolvable worktree paths.
    }
  };
  addPath(repoPath);
  try {
    const out = execGit(repoPath, ['worktree', 'list', '--porcelain']);
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) addPath(line.slice('worktree '.length).trim());
    }
  } catch {
    // Non-worktree or unavailable git; keep main path only.
  }
  return paths;
}

export async function loadLocalOrcaSources({
  repos = [],
  env = process.env,
  now = Date.now,
  orcaDataDir,
  sessionDbPath,
  orchestrationDbPath,
  execGit = defaultExecGit
} = {}) {
  try {
    const readOrcaFacts = createOrcaDbReader({
      env,
      now,
      ...(orcaDataDir !== undefined ? { orcaDataDir } : {}),
      ...(sessionDbPath !== undefined ? { sessionDbPath } : {}),
      ...(orchestrationDbPath !== undefined ? { orchestrationDbPath } : {})
    });
    const facts = await readOrcaFacts();
    if (!facts.sessionModels.size && !facts.sessionDispatches.size && !facts.dispatchMeta.size) {
      return [];
    }
    const reposById = new Map();
    const registerRepo = (id, entry) => {
      if (!id) return;
      for (const key of new Set([id, ...handleHashes(id)])) {
        const list = reposById.get(key) ?? [];
        if (!list.some((item) => item.key === entry.key && item.path === entry.path)) list.push(entry);
        reposById.set(key, list);
      }
    };
    const pathToRepo = new Map();
    const repoEntries = [];
    for (const repo of repos) {
      if (!repo?.path || !existsSync(repo.path)) continue;
      let mainPath = repo.path;
      try {
        mainPath = realpathSync(repo.path);
      } catch {
        // Keep raw path.
      }
      const entry = { key: repo.name, path: repo.path, mainPath };
      repoEntries.push(entry);
      registerRepo(repo.name, entry);
      registerRepo(basename(repo.path), entry);
      registerRepo(basename(mainPath), entry);
      for (const wtPath of repoWorktreePaths(repo.path, execGit)) {
        pathToRepo.set(wtPath, entry);
      }
    }
    for (const fact of facts.dispatchMeta.values()) {
      if (!fact.repoId || !fact.worktreePath) continue;
      let match = pathToRepo.get(fact.worktreePath);
      if (!match) {
        try {
          match = pathToRepo.get(realpathSync(fact.worktreePath));
        } catch {
          match = undefined;
        }
      }
      if (match) registerRepo(fact.repoId, match);
    }
    if (!process.env.NODE_TEST_CONTEXT && repoEntries.length) {
      try {
        const { stdout } = await execFileAsync(
          env.ORCA_CLI_COMMAND || 'orca',
          ['project', 'setups', '--environment', 'local', '--json'],
          { env, timeout: 2000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }
        );
        const reply = JSON.parse(stdout);
        const setups = reply.ok !== false && Array.isArray(reply.result?.setups) ? reply.result.setups : [];
        for (const setup of setups) {
          if (typeof setup?.path !== 'string' || typeof setup?.repoId !== 'string') continue;
          let resolvedSetup = setup.path;
          try {
            resolvedSetup = realpathSync(setup.path);
          } catch {
            // Keep raw setup path.
          }
          const match = repoEntries.find((entry) => entry.path === setup.path || entry.mainPath === resolvedSetup);
          if (match) registerRepo(setup.repoId.replace(/^id:/, ''), match);
        }
      } catch {
        // Orca CLI setups are optional; keep git-derived mappings.
      }
    }
    const summary = await collectorOrcaFacts(facts, reposById);
    return [{ summary, host: 'local' }];
  } catch {
    return [];
  }
}

export function computeScorecard(options = {}) {
  const { env = process.env, now = Date.now, stateDir, logFile, execGit = defaultExecGit } = options;
  const config = options.config ? normalizeConfig(options.config) : readConfig(env);
  const sc = { ...scorecardDefaults, ...config.scorecard };
  const windowDays = options.windowDays ?? sc.windowDays;
  const reworkWindowHours = options.reworkWindowHours ?? sc.reworkWindowHours;
  const minSamples = options.minSamples ?? sc.minSamples;
  const routingWeight = options.routingWeight ?? sc.routingWeight;

  const nowMs = now();
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const reworkWindowMs = reworkWindowHours * 60 * 60 * 1000;

  let repos = resolveConfiguredRepos(config, options);
  if (options.repo) {
    const target = options.repo.toLowerCase();
    repos = repos.filter((entry) => entry.name.toLowerCase() === target);
  }
  const qaSources = resolveQaSources(config, options, repos);

  // Load provenance store + launch bindings fallback map.
  const store = options.provenanceStore ?? loadProvenanceStore({ stateDir, env });
  const rawCommitMap = store.byCommit ?? store.commits ?? new Map();
  const byCommit = new Map();
  for (const [sha, row] of rawCommitMap instanceof Map ? rawCommitMap.entries() : Object.entries(rawCommitMap)) {
    if (typeof sha === 'string' && record(row)) byCommit.set(sha.toLowerCase(), row);
  }
  const paths = provenancePaths({ stateDir, env });
  const bindingsById = new Map();
  const bindingsByDispatch = new Map();
  for (const row of readJsonl(paths.bindings)) {
    if (row.bindingId) bindingsById.set(row.bindingId, row);
    if (row.dispatchId) bindingsByDispatch.set(row.dispatchId, row);
  }

  // Index optional pre-resolved Commit Pulse commits (local + remote collectors + PR rollups).
  const resolvedBySha = new Map();
  const resolvedProjectKeyBySha = new Map();
  if (Array.isArray(options.resolvedCommits)) {
    for (const item of options.resolvedCommits) {
      const sha = typeof (item?.sha ?? item?.commitSha) === 'string' ? (item.sha ?? item.commitSha).toLowerCase() : null;
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
      if (typeof item.projectKey === 'string' && item.projectKey) resolvedProjectKeyBySha.set(sha, item.projectKey);
      if (!record(item.provenance)) continue;
      const existing = resolvedBySha.get(sha);
      if (!existing || provenanceRank(item.provenance) > provenanceRank(existing)) {
        resolvedBySha.set(sha, item.provenance);
      }
    }
  }
  // Merge optional extra raw provenance rows (e.g., from paired remote collectors).
  if (Array.isArray(options.extraProvenanceRows)) {
    for (const row of options.extraProvenanceRows) {
      const sha = typeof row?.commitSha === 'string' ? row.commitSha.toLowerCase() : null;
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
      const existing = byCommit.get(sha);
      if (!existing || provenanceRank(row) > provenanceRank(existing)) byCommit.set(sha, row);
    }
  }

  // Read landed commits per repo first so Orca provenance resolution has project-scoped SHAs.
  const landedByRepo = [];
  const globalSeenShas = new Set();
  const projectShas = new Map();
  for (const repo of repos) {
    const commits = readLandedCommits(repo.path, repo.name, cutoffMs, execGit).filter((commit) => {
      if (globalSeenShas.has(commit.sha)) return false;
      globalSeenShas.add(commit.sha);
      return true;
    });
    const projectKey =
      commits.map((commit) => resolvedProjectKeyBySha.get(commit.sha)).find(Boolean) ?? repo.name;
    landedByRepo.push({ repo, commits, projectKey });
    const shas = commits.map((commit) => commit.sha);
    projectShas.set(repo.name, shas);
    if (projectKey !== repo.name) projectShas.set(projectKey, shas);
  }

  let orcaFacts = options.orcaFacts ?? null;
  if (!orcaFacts && Array.isArray(options.orcaSources) && options.orcaSources.length) {
    let launchDecisions = options.launchDecisions;
    if (!launchDecisions) {
      try {
        launchDecisions = loadProvenanceLaunches({ stateDir, env });
      } catch {
        launchDecisions = [];
      }
    }
    orcaFacts = indexOrcaProvenance(options.orcaSources, launchDecisions, nowMs, projectShas);
  }

  const allLanded = [];
  const repoCommitsByName = new Map();
  let totalQaPasses = 0;

  for (const { repo, commits, projectKey } of landedByRepo) {
    // Dynamically identify central hub files touched across many unrelated commits in this repo.
    const fileTouchCounts = new Map();
    for (const commit of commits) {
      for (const file of commit.files) {
        fileTouchCounts.set(file, (fileTouchCounts.get(file) ?? 0) + 1);
      }
    }
    const hubThreshold = Math.max(4, Math.ceil(commits.length * 0.12));
    const hubFiles = new Set(
      [...fileTouchCounts.entries()]
        .filter(([, count]) => count >= hubThreshold)
        .map(([file]) => file)
    );

    // Attach model/tier attribution from provenance store, resolved Commit Pulse commits, or Orca SQLite facts.
    for (const commit of commits) {
      commit.leafFiles = commit.specificFiles.filter((file) => !hubFiles.has(file));
      let localProv = byCommit.get(commit.sha);
      if (localProv && !normalizeModelId(localProv)) {
        const binding = (localProv.bindingId && bindingsById.get(localProv.bindingId)) ||
          (localProv.dispatchId && bindingsByDispatch.get(localProv.dispatchId));
        if (binding) {
          localProv = {
            ...binding,
            ...localProv,
            modelId: localProv.modelId ?? binding.modelId,
            model: localProv.model ?? binding.model,
            harness: localProv.harness ?? binding.harness,
            effort: localProv.effort ?? binding.effort,
            tier: localProv.tier ?? binding.tier
          };
        }
      }
      const resolvedProv = resolvedBySha.get(commit.sha);
      let prov = provenanceRank(resolvedProv) > provenanceRank(localProv) ? resolvedProv : localProv;
      if (orcaFacts && provenanceRank(prov) < 3) {
        try {
          const orcaResolved = resolveCommitProvenance(
            { sha: commit.sha, projectKey, committedAt: new Date(commit.committedAtMs).toISOString() },
            { trackingStartedAt: store.trackingStartedAt ?? null, commits: localProv ? new Map([[commit.sha, localProv]]) : new Map() },
            {},
            { orcaFacts }
          );
          if (provenanceRank(orcaResolved) > provenanceRank(prov)) prov = orcaResolved;
        } catch {
          // Fail-open if Orca provenance resolution encounters partial records.
        }
      }
      const provStatus = prov?.provenanceStatus ?? prov?.status ?? null;
      const modelId = prov && provStatus !== 'manual' && provStatus !== 'not_recorded' ? normalizeModelId(prov) : null;
      if (modelId) {
        const rawTier = prov.tier ?? prov.jevTier ?? null;
        commit.attributed = true;
        commit.modelId = modelId;
        commit.effort = prov.effort ?? prov.selected?.effort ?? null;
        commit.tier = rawTier;
        commit.tierGroup = classifyTierGroup(rawTier, modelId);
        commit.overrideUsed = prov.overrideUsed === true;
        commit.decisionId = prov.decisionId ?? null;
      } else {
        commit.attributed = false;
      }
      commit.reverted = false;
      commit.rework = false;
      commit.regression = false;
      commit.qaChecked = false;
      commit.qaClean = false;
      commit.qaDefect = false;
      commit.qaBlocked = false;
      commit.qaSevereOrMedium = false;
      commit.lowFindings = 0;
      commit.qaLinkedTickets = new Set();
    }

    const commitBySha = new Map(commits.map((commit) => [commit.sha, commit]));

    // Parse QA reports targeting this repo.
    const matchingSources = qaSources.filter(
      (source) => !source.repo || source.repo.toLowerCase() === repo.name.toLowerCase()
    );
    const seenReportFiles = new Set();
    const qaGreenCandidates = new Set();

    for (const source of matchingSources) {
      const reportFiles = collectQaReportFiles(source.dir, source.pattern ?? 'pass-*-report.md', 3);
      for (const file of reportFiles) {
        if (seenReportFiles.has(file)) continue;
        seenReportFiles.add(file);
        let content;
        try {
          content = readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const report = parseQaReport(content, basename(file));
        if (!report.targetSha) continue;
        const rangeShas = resolveGitRange(repo.path, report.baselineSha, report.targetSha, execGit);
        const testedCommits = rangeShas.map((sha) => commitBySha.get(sha)).filter(Boolean);
        if (!testedCommits.length) continue;
        const testedAttributed = testedCommits.filter((commit) => commit.attributed);
        const resolvedVerdict = report.verdict === 'green' || report.verdict === 'blocked';

        const findingMatches = report.findings.map((finding) => ({
          finding,
          matched: matchFindingToCommits(finding, testedAttributed, commits)
        }));
        const anyFindingMatchedNarrowly = findingMatches.some(({ matched }) => matched.length > 0);

        // Never penalize qaChecked for an unresolved "unknown" verdict unless explicit findings matched.
        if (!resolvedVerdict && !anyFindingMatchedNarrowly) continue;
        totalQaPasses++;

        if (resolvedVerdict) {
          for (const commit of testedAttributed) commit.qaChecked = true;
        }
        for (const { finding, matched } of findingMatches) {
          for (const commit of matched) {
            commit.qaChecked = true;
            commit.qaLinkedTickets.add(finding.ticket);
            if (finding.severity === 'low') {
              commit.lowFindings++;
            } else {
              commit.qaDefect = true;
              commit.qaSevereOrMedium = true;
              if (report.verdict === 'blocked' || finding.severity === 'urgent' || finding.severity === 'high') {
                commit.qaBlocked = true;
                commit.regression = true;
              }
            }
          }
        }
        if (report.verdict === 'blocked' && (!anyFindingMatchedNarrowly || testedAttributed.length === 1)) {
          for (const commit of testedAttributed) {
            commit.qaBlocked = true;
            commit.regression = true;
          }
        }
        if (report.verdict === 'green') {
          for (const commit of testedAttributed) qaGreenCandidates.add(commit);
        }
      }
    }

    for (const commit of qaGreenCandidates) {
      if (!commit.qaBlocked && !commit.qaSevereOrMedium) commit.qaClean = true;
    }

    // Chronological post-merge rework, regression & revert mining.
    for (let i = 0; i < commits.length; i++) {
      const later = commits[i];
      const laterIsFix = isFixCommit(later);
      const laterIsRegression = REGRESSION_SUBJECT_RE.test(later.subject);
      const laterHasCode = hasCodeFile(later.files);
      const laterLeaf = new Set(later.leafFiles);
      const focusedFix = laterIsFix && laterLeaf.size > 0 && laterLeaf.size <= 6;

      // Track most recent attributed commit per non-hub leaf file for focused-fix attribution.
      const latestByFile = new Map();

      for (let j = i - 1; j >= 0; j--) {
        const earlier = commits[j];
        if (later.committedAtMs - earlier.committedAtMs > reworkWindowMs) break;
        if (later.committedAtMs <= earlier.committedAtMs) continue;
        if (!earlier.attributed) continue;

        // 1. Revert
        if (isRevertOf(later, earlier)) {
          earlier.reverted = true;
          earlier.rework = true;
          earlier.regression = true;
          continue;
        }

        // 2. QA-linked defect fix
        if (later.tickets.some((ticket) => earlier.qaLinkedTickets.has(ticket))) {
          earlier.rework = true;
          if (laterIsRegression) earlier.regression = true;
          continue;
        }

        // 3. Same-ticket follow-up
        const sharedTicket = later.tickets.some((ticket) => earlier.tickets.includes(ticket));
        if (sharedTicket && (laterIsFix || (laterHasCode && earlier.files.some((file) => !isDocOnlyFile(file) && later.files.includes(file))))) {
          earlier.rework = true;
          if (laterIsRegression) earlier.regression = true;
          continue;
        }

        // 4. Specific non-hub leaf module file overlap for focused fix commits
        if (focusedFix) {
          for (const file of earlier.leafFiles) {
            if (laterLeaf.has(file) && !latestByFile.has(file)) {
              latestByFile.set(file, earlier);
            }
          }
        }
      }

      if (latestByFile.size) {
        const blamed = new Set(latestByFile.values());
        for (const earlier of blamed) {
          earlier.rework = true;
          if (laterIsRegression) earlier.regression = true;
        }
      }
    }

    repoCommitsByName.set(repo.name, commits);
    allLanded.push(...commits);
  }

  // Launch reliability from decisions.jsonl
  const decisionsFile = runtimePaths({ stateDir, logFile }, env).logFile;
  const tierCounters = new Map();
  const byModelCounters = new Map();
  const modelRollupCounters = new Map();

  const getCounter = (map, key, meta) => {
    let entry = map.get(key);
    if (!entry) {
      entry = { meta, counter: createCounter() };
      map.set(key, entry);
    }
    return entry.counter;
  };

  for (const row of readJsonl(decisionsFile)) {
    if (row.mode !== 'launch') continue;
    const ts = Date.parse(row.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const modelId = normalizeModelId(row);
    if (!modelId) continue;
    const effort = row.effort ?? row.selected?.effort ?? null;
    const tierGroup = classifyTierGroup(row.tier ?? row.jevTier, modelId);
    const action = row.finalAction ?? row.action;
    const isLaunched = action === 'launched';
    const isRejected = action === 'launch_rejected';
    const isFailed = action === 'launch_failed' || action === 'launch_unconfirmed';
    if (!isLaunched && !isRejected && !isFailed) continue;

    const targets = [
      getCounter(tierCounters, tierGroup, { tier: tierGroup }),
      getCounter(byModelCounters, `${tierGroup}|${modelId}|${effort ?? ''}`, { tier: tierGroup, modelId, effort }),
      getCounter(modelRollupCounters, modelId, { modelId })
    ];
    for (const counter of targets) {
      if (isLaunched) counter.launches++;
      if (isRejected) counter.launchRejected++;
      if (isFailed) counter.launchFailed++;
      if (row.overrideUsed === true) counter.overrides++;
    }
  }

  let attributedCommits = 0;
  let qaCoveredCommits = 0;
  for (const commit of allLanded) {
    if (!commit.attributed) continue;
    attributedCommits++;
    if (commit.qaChecked) qaCoveredCommits++;
    const cleanFirstPass =
      !commit.reverted && !commit.rework && !commit.regression && !commit.qaBlocked && !commit.qaSevereOrMedium;
    const hasRework = commit.rework || commit.reverted;
    const hasRegression = commit.regression || commit.reverted || commit.qaBlocked;

    const targets = [
      getCounter(tierCounters, commit.tierGroup, { tier: commit.tierGroup }),
      getCounter(byModelCounters, `${commit.tierGroup}|${commit.modelId}|${commit.effort ?? ''}`, {
        tier: commit.tierGroup,
        modelId: commit.modelId,
        effort: commit.effort
      }),
      getCounter(modelRollupCounters, commit.modelId, { modelId: commit.modelId })
    ];
    for (const counter of targets) {
      counter.commits++;
      if (cleanFirstPass) counter.cleanFirstPass++;
      if (commit.qaChecked) counter.qaChecked++;
      if (commit.qaClean) counter.qaClean++;
      counter.lowFindings += commit.lowFindings;
      if (hasRework) counter.reworkCount++;
      if (hasRegression) counter.regressionCount++;
      if (commit.reverted) counter.revertCount++;
    }
  }

  const tierOrder = (tier) => {
    const idx = SCORECARD_TIERS.indexOf(tier);
    return idx === -1 ? SCORECARD_TIERS.length : idx;
  };

  const byTier = [...tierCounters.values()]
    .map(({ meta, counter }) => ({ ...meta, ...finalizeMetrics(counter, { minSamples }) }))
    .sort((a, b) => tierOrder(a.tier) - tierOrder(b.tier));

  const byModel = [...byModelCounters.values()]
    .map(({ meta, counter }) => ({ ...meta, ...finalizeMetrics(counter, { minSamples }) }))
    .sort(
      (a, b) =>
        tierOrder(a.tier) - tierOrder(b.tier) ||
        b.commits - a.commits ||
        a.modelId.localeCompare(b.modelId) ||
        String(a.effort ?? '').localeCompare(String(b.effort ?? ''))
    );

  const models = [...modelRollupCounters.values()]
    .map(({ meta, counter }) => ({ ...meta, ...finalizeMetrics(counter, { minSamples }) }))
    .sort((a, b) => b.commits - a.commits || a.modelId.localeCompare(b.modelId));

  applyRoutingMultipliers(byTier, { minSamples, routingWeight });
  applyRoutingMultipliers(byModel, { minSamples, routingWeight, groupBy: (row) => row.tier });
  applyRoutingMultipliers(models, { minSamples, routingWeight });

  return {
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays,
    reworkWindowHours,
    minSamples,
    routingWeight,
    totalCommits: allLanded.length,
    attributedCommits,
    totalQaPasses,
    qaCoveredCommits,
    byTier,
    byModel,
    models
  };
}

export function filterScorecardByTier(scorecard, tier) {
  if (!tier) return scorecard;
  return {
    ...scorecard,
    byTier: (scorecard.byTier ?? []).filter((row) => row.tier === tier),
    byModel: (scorecard.byModel ?? []).filter((row) => row.tier === tier)
  };
}

const fmtPct = (value) => (value == null ? '—' : `${value.toFixed(1)}%`);
const fmtNum = (value, digits = 1) => (value == null ? '—' : value.toFixed(digits));

function renderTable(headers, rows) {
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => String(row[col] ?? '').length))
  );
  const pad = (text, col) => {
    const str = String(text ?? '');
    return col === 0 || (headers[col] === 'Model' || headers[col] === 'Effort' || headers[col] === 'Signal')
      ? str.padEnd(widths[col])
      : str.padStart(widths[col]);
  };
  const head = headers.map((header, col) => pad(header, col)).join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  const body = rows.map((row) => row.map((cell, col) => pad(cell, col)).join('  '));
  return [head, rule, ...body].join('\n');
}

export function formatScorecardText(scorecard) {
  const lines = [
    `Retrospective Model-Outcome Scorecard (${scorecard.windowDays}d window, min n=${scorecard.minSamples})`,
    `Commits: ${scorecard.attributedCommits} attributed / ${scorecard.totalCommits} landed  |  QA Passes: ${scorecard.totalQaPasses} (${scorecard.qaCoveredCommits} commits covered)`,
    ''
  ];

  lines.push('Per-Tier Summary');
  if (scorecard.byTier.length) {
    lines.push(
      renderTable(
        ['Tier', 'n', 'Clean%', 'QA%', 'Rework%', 'Regr%', 'Launch%', 'Score', 'Mult', 'Signal'],
        scorecard.byTier.map((row) => [
          row.tier,
          row.commits,
          fmtPct(row.cleanFirstPassRatePct),
          fmtPct(row.qaPassRatePct),
          fmtPct(row.reworkRatePct),
          fmtPct(row.regressionRatePct),
          fmtPct(row.launchReliabilityPct),
          fmtNum(row.qualityScore, 1),
          `${row.routingMultiplier.toFixed(3)}x`,
          row.routingSignal
        ])
      )
    );
  } else {
    lines.push('  (no attributed commits or launches in window)');
  }

  lines.push('', 'Per-Model Outcomes');
  if (scorecard.byModel.length) {
    lines.push(
      renderTable(
        ['Tier', 'Model', 'Effort', 'n', 'Clean%', 'QA%', 'Rework%', 'Regr%', 'Score', 'Mult', 'Signal'],
        scorecard.byModel.map((row) => [
          row.tier,
          row.modelId,
          row.effort ?? '—',
          row.commits,
          fmtPct(row.cleanFirstPassRatePct),
          fmtPct(row.qaPassRatePct),
          fmtPct(row.reworkRatePct),
          fmtPct(row.regressionRatePct),
          fmtNum(row.qualityScore, 1),
          `${row.routingMultiplier.toFixed(3)}x`,
          row.routingSignal
        ])
      )
    );
  } else {
    lines.push('  (no attributed model rows in window)');
  }

  const signals = scorecard.byModel.filter((row) => row.routingSignal === 'boost' || row.routingSignal === 'caution');
  lines.push('', 'Routing Signals');
  if (signals.length) {
    for (const row of signals) {
      lines.push(
        `  ${row.routingSignal.toUpperCase()}  ${row.tier}  ${row.modelId}${row.effort ? `:${row.effort}` : ''}  (${row.routingMultiplier.toFixed(3)}x, score=${fmtNum(row.qualityScore, 1)}, n=${row.commits})`
      );
    }
  } else {
    lines.push('  All models neutral or below minimum sample threshold.');
  }
  return lines.join('\n');
}

const scorecardHelp = `Usage: orca-governor scorecard [options]

  --days N           Lookback window in days (1..180, default from config or 30)
  --repo NAME        Filter configured repositories by name
  --tier TIER        Filter output to one tier (intensive_3d|orchestrator|code|light|fast_inference)
  --repo-path PATH   Score an explicit local Git repository path (repeatable)
  --qa-dir DIR       Scan an explicit local QA report directory (repeatable)
  --refresh          Recompute from local Git history, telemetry and QA reports
  --no-cache         Do not update scorecard-cache.json
  --json             Print sanitized scorecard JSON`;

export async function computeScorecardWithOrca(options = {}) {
  if (options.resolvedCommits || options.orcaSources || options.orcaFacts) {
    return computeScorecard(options);
  }
  const { env = process.env, now = Date.now } = options;
  const config = options.config ? normalizeConfig(options.config) : readConfig(env);
  let repos = resolveConfiguredRepos(config, options);
  if (options.repo) {
    const target = options.repo.toLowerCase();
    repos = repos.filter((entry) => entry.name.toLowerCase() === target);
  }
  const orcaSources = repos.length ? await loadLocalOrcaSources({ repos, env, now, execGit: options.execGit }) : [];
  return computeScorecard({ ...options, config, orcaSources });
}

export async function runScorecard(argv = [], dependencies = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      days: { type: 'string' },
      repo: { type: 'string' },
      tier: { type: 'string' },
      'repo-path': { type: 'string', multiple: true },
      'qa-dir': { type: 'string', multiple: true },
      refresh: { type: 'boolean' },
      'no-cache': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    }
  });
  if (values.help) return { line: scorecardHelp, exitCode: 0 };

  let windowDays;
  if (values.days !== undefined) {
    windowDays = Number(values.days);
    if (!Number.isSafeInteger(windowDays) || windowDays < 1 || windowDays > 180) {
      throw new Error('--days expects an integer between 1 and 180');
    }
  }
  if (values.tier !== undefined && !SCORECARD_TIERS.includes(values.tier)) {
    throw new Error('--tier expects one of: ' + SCORECARD_TIERS.join(', '));
  }

  const full = await computeScorecardWithOrca({
    ...dependencies,
    windowDays,
    repo: values.repo,
    repos: values['repo-path'],
    qaDirs: values['qa-dir']
  });
  const sanitized = sanitizeScorecardForCache(full);
  if (!values['no-cache'] && !values.repo) {
    writeScorecardCache(sanitized, dependencies);
  }
  const result = filterScorecardByTier(sanitized, values.tier);
  if (values.json) return { result, exitCode: 0 };
  return { line: formatScorecardText(result), result, exitCode: 0 };
}
