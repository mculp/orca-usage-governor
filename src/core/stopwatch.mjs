import { parseArgs } from 'node:util';
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runtimePaths } from './config.mjs';
import { hasCredential, sanitizeShortText } from './privacy.mjs';

// The Light-Pole Stopwatch: how long a change takes from request to live.
// Events are appended to <stateDir>/stopwatch.jsonl as sanitized, private rows.
export const STOPWATCH_FILE = 'stopwatch.jsonl';
export const STAGES = ['queued', 'building', 'testing', 'qa', 'deploying', 'live'];
export const STOPWATCH_PRIORITIES = ['express', 'normal', 'background'];
export const OUTCOMES = ['live', 'canceled', 'failed'];
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

const ID = /^[a-z\d][a-z\d._:-]{0,79}$/i;
const SOURCE = /^[a-z\d][a-z\d._-]{0,39}$/i;
const REPO = /^[a-z\d][a-z\d._-]{0,99}(?:\/[a-z\d][a-z\d._-]{0,99})?$/i;
const COMMIT = /^[a-f\d]{7,40}$/i;

export const stopwatchFile = (options = {}, env = process.env) =>
  resolve(runtimePaths(options, env).dir, STOPWATCH_FILE);

function fail(message) {
  throw new Error(message);
}

function timestamp(value, fallback) {
  if (value === undefined) return new Date(fallback).toISOString();
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) fail('Invalid timestamp');
  return new Date(time).toISOString();
}

function cleanId(id, env) {
  if (typeof id !== 'string' || !ID.test(id) || id.includes('..') || hasCredential(id, env)) fail('Invalid --id');
  return id;
}

function cleanText(value, max, env) {
  return value === undefined ? undefined : sanitizeShortText(value, max, env) || undefined;
}

function oneOf(value, allowed, flag) {
  if (!allowed.includes(value)) fail('Invalid ' + flag);
  return value;
}

function appendRow(file, row) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_NONBLOCK | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a private stopwatch file');
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    appendFileSync(fd, JSON.stringify(row) + '\n');
  } finally {
    closeSync(fd);
  }
}

function readRows(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift();
    return lines.flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' && typeof row.id === 'string' && Number.isFinite(Date.parse(row.at))
          ? [row]
          : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Fold events into runs. Each mark opens a stage that lasts until the next mark or the
// finish; a reported duration (for example from a test runner) replaces that span.
function materialize(rows) {
  const runs = new Map();
  for (const row of rows) {
    if (row.type === 'start') {
      if (runs.has(row.id)) continue;
      runs.set(row.id, {
        id: row.id,
        label: row.label ?? row.id,
        priority: STOPWATCH_PRIORITIES.includes(row.priority) ? row.priority : 'normal',
        repo: row.repo ?? null,
        startedAt: new Date(Date.parse(row.startedAt ?? row.at)).toISOString(),
        finishedAt: null,
        outcome: null,
        commit: null,
        elapsedMs: null,
        stageDurationsMs: {},
        marks: [],
        note: undefined
      });
      continue;
    }
    const run = runs.get(row.id);
    if (!run || run.finishedAt) continue;
    if (row.type === 'mark' && STAGES.includes(row.stage)) {
      run.marks.push({
        stage: row.stage,
        at: new Date(Date.parse(row.at)).toISOString(),
        ...(Number.isFinite(row.durationMs) ? { durationMs: row.durationMs } : {}),
        ...(row.source ? { source: row.source } : {}),
        ...(row.note ? { note: row.note } : {})
      });
    } else if (row.type === 'finish') {
      run.finishedAt = new Date(Date.parse(row.at)).toISOString();
      run.outcome = OUTCOMES.includes(row.outcome) ? row.outcome : 'live';
      run.commit = row.commit ?? null;
      if (row.note) run.note = row.note;
    }
  }
  for (const run of runs.values()) {
    const end = run.finishedAt ? Date.parse(run.finishedAt) : null;
    run.marks.forEach((mark, index) => {
      const next = run.marks[index + 1]?.at;
      const closes = next ? Date.parse(next) : end;
      const derived = closes === null ? 0 : Math.max(0, closes - Date.parse(mark.at));
      const duration = mark.durationMs ?? (mark.stage === 'live' ? 0 : derived);
      if (duration > 0 || mark.durationMs !== undefined) {
        run.stageDurationsMs[mark.stage] = (run.stageDurationsMs[mark.stage] ?? 0) + duration;
      }
    });
    if (end !== null) run.elapsedMs = Math.max(0, end - Date.parse(run.startedAt));
    if (run.note === undefined) delete run.note;
  }
  return [...runs.values()];
}

export function listStopwatch({ limit = 20, stateDir, env = process.env } = {}) {
  const runs = materialize(readRows(stopwatchFile({ stateDir }, env)));
  return runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, limit);
}

export function startStopwatch(input, { stateDir, env = process.env, now = Date.now } = {}) {
  const file = stopwatchFile({ stateDir }, env);
  const id = cleanId(input.id, env);
  const label = cleanText(input.label, 120, env);
  if (!label) fail('--label is required');
  const priority = oneOf(input.priority ?? 'normal', STOPWATCH_PRIORITIES, '--priority');
  let repo;
  if (input.repo !== undefined) {
    if (!REPO.test(input.repo) || input.repo.includes('..') || hasCredential(input.repo, env)) fail('Invalid --repo');
    repo = input.repo;
  }
  const startedAt = timestamp(input.startedAt, now());
  if (readRows(file).some((row) => row.type === 'start' && row.id === id)) fail('Stopwatch id already started');
  appendRow(file, { v: 1, type: 'start', id, at: new Date(now()).toISOString(), startedAt, label, priority, repo });
  return listStopwatch({ stateDir, env, limit: 1000 }).find((run) => run.id === id);
}

function openRun(id, file, env) {
  const run = materialize(readRows(file)).find((item) => item.id === cleanId(id, env));
  if (!run) fail('Unknown stopwatch id');
  if (run.finishedAt) fail('Stopwatch already finished');
  return run;
}

export function markStopwatch(input, { stateDir, env = process.env, now = Date.now } = {}) {
  const file = stopwatchFile({ stateDir }, env);
  openRun(input.id, file, env);
  const stage = oneOf(input.stage, STAGES, '--stage');
  let durationMs;
  if (input.durationMs !== undefined) {
    durationMs = Number(input.durationMs);
    if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_DURATION_MS) fail('Invalid --duration-ms');
  }
  let source;
  if (input.source !== undefined) {
    if (!SOURCE.test(input.source) || hasCredential(input.source, env)) fail('Invalid --source');
    source = input.source;
  }
  const row = {
    v: 1, type: 'mark', id: input.id, at: new Date(now()).toISOString(), stage,
    durationMs, source, note: cleanText(input.note, 160, env)
  };
  appendRow(file, row);
  return listStopwatch({ stateDir, env, limit: 1000 }).find((run) => run.id === input.id);
}

export function finishStopwatch(input, { stateDir, env = process.env, now = Date.now } = {}) {
  const file = stopwatchFile({ stateDir }, env);
  const run = openRun(input.id, file, env);
  const outcome = oneOf(input.outcome ?? 'live', OUTCOMES, '--outcome');
  if (input.commit !== undefined && !COMMIT.test(input.commit)) fail('Invalid --commit');
  const at = Math.max(now(), Date.parse(run.startedAt));
  appendRow(file, {
    v: 1, type: 'finish', id: input.id, at: new Date(at).toISOString(), outcome,
    commit: input.commit?.toLowerCase(), note: cleanText(input.note, 160, env)
  });
  return listStopwatch({ stateDir, env, limit: 1000 }).find((item) => item.id === input.id);
}

export const formatElapsed = (ms) => {
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

const OPTIONS = {
  id: { type: 'string' },
  label: { type: 'string' },
  priority: { type: 'string' },
  express: { type: 'boolean' },
  repo: { type: 'string' },
  'started-at': { type: 'string' },
  stage: { type: 'string' },
  'duration-ms': { type: 'string' },
  source: { type: 'string' },
  note: { type: 'string' },
  commit: { type: 'string' },
  outcome: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  'state-dir': { type: 'string' }
};

export async function runStopwatch(argv, dependencies = {}) {
  const [action, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: OPTIONS });
  const env = values['state-dir'] ? { ...(dependencies.env ?? process.env), ORCA_GOVERNOR_STATE_DIR: values['state-dir'] } : (dependencies.env ?? process.env);
  const context = { env, now: dependencies.now };
  if (action === 'list') {
    const limit = values.limit === undefined ? 20 : Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('Invalid --limit');
    const result = listStopwatch({ limit, env });
    const line = result.length
      ? result.map((run) => [run.id, run.priority, run.outcome ?? 'running', run.elapsedMs === null ? '-' : formatElapsed(run.elapsedMs), run.label].join('  ')).join('\n')
      : 'No stopwatch runs.';
    return { line: values.json ? undefined : line, result, exitCode: 0 };
  }
  const handlers = {
    start: () => startStopwatch({
      id: values.id, label: values.label, repo: values.repo, startedAt: values['started-at'],
      priority: values.express ? 'express' : values.priority
    }, context),
    mark: () => markStopwatch({
      id: values.id, stage: values.stage, durationMs: values['duration-ms'], source: values.source, note: values.note
    }, context),
    finish: () => finishStopwatch({
      id: values.id, commit: values.commit, outcome: values.outcome, note: values.note
    }, context)
  };
  if (!Object.hasOwn(handlers, action)) fail('Unknown stopwatch command');
  const result = handlers[action]();
  const line = [action, result.id, result.priority, result.outcome ?? 'running',
    result.elapsedMs === null ? '' : formatElapsed(result.elapsedMs)].filter(Boolean).join(' ');
  return { line: values.json ? undefined : line, result, exitCode: 0 };
}
