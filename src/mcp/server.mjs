import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseGovernorArgs, governWorkers, runtimePaths } from '../core/governor.mjs';
import { appendTelemetry, launchOrigin, runAgentLauncher, runLauncher } from '../core/launcher.mjs';
import { runSavingsReport } from '../core/savings.mjs';
import {
  computeScorecardWithOrca,
  filterScorecardByTier,
  readScorecardCache,
  sanitizeScorecardForCache,
  SCORECARD_TIERS,
  writeScorecardCache
} from '../core/scorecard.mjs';
import { status, savingsSummary } from '../core/status.mjs';
import { cooldownAction } from '../core/cooldowns.mjs';
import { buildAbReport } from '../core/ab-test.mjs';
import { COMPUTE_WORKLOADS, record, readConfig } from '../core/config.mjs';
import { computePlace, computeStatus } from '../core/compute-cli.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const string = { type: 'string', minLength: 1 };
const boolean = { type: 'boolean' };
const workload = {
  type: 'string',
  enum: [...COMPUTE_WORKLOADS],
  description: 'Compute class. Heavy classes prefer a paired compute host and obey per-host caps.'
};
const routing = {
  summary: { ...string, maxLength: 480, description: 'Short, non-sensitive summary. Omit the full prompt.' },
  needsBrowser: boolean,
  needs3d: boolean,
  workload,
  needsBlender: boolean,
  isCoordination: boolean,
  isScriptable: boolean,
  fast: boolean,
  isFast: boolean,
  tier: { type: 'string', enum: ['fast_inference'] },
  fileCount: { type: 'integer', minimum: 0 },
  preferRemote: boolean,
  noAutoOffload: boolean,
  priority: { type: 'string', enum: ['express', 'normal', 'background'] },
  express: boolean,
  override: string,
  overrideReason: { ...string, description: 'Short, non-sensitive reason for an explicit model override.' },
  abTest: boolean,
  noAbTest: boolean,
  abLane: string,
  abPair: string,
  experiment: string,
  on: string,
  repo: string,
  worktree: string,
  cwd: string,
  name: string
};
function tool(name, description, properties, required = []) {
  return {
    name: 'governor_' + name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }
  };
}
export const tools = [
  tool('select', 'Classify a summary against live quotas. Never starts an agent.', routing, ['summary']),
  tool(
    'launch',
    'Preview a governed worker, retry or agent. Starting requires launch=true. Dry run takes precedence.',
    {
      ...routing,
      kind: { type: 'string', enum: ['worker', 'retry', 'agent'] },
      launch: boolean,
      dryRun: boolean,
      spec: string,
      prompt: string,
      task: string,
      retryOf: string,
      dedupKey: string,
      newWorktree: boolean,
      noParent: boolean,
      surface: { type: 'string', enum: ['chat', 'terminal'] }
    }
  ),
  tool('status', 'Show live subscription quotas, fleet capacity, policy and recent decisions.', {}),
  tool(
    'cooldown',
    'Show, set or clear time-bounded pool and model cooldowns. set takes one of pool or model; hours defaults to 12.',
    {
      action: { type: 'string', enum: ['status', 'set', 'clear'] },
      pool: string,
      model: string,
      hours: { type: 'number' },
      reason: string,
      source: string,
      all: boolean
    },
    ['action']
  ),
  tool('savings', 'Reconcile local telemetry, read-only orchestration history and token measurements.', {
    repo: string,
    host: string,
    since: string,
    until: string,
    cutoverAt: string
  }),
  tool('scorecard', 'Compute or read the sanitized retrospective model-outcome scorecard.', {
    days: { type: 'integer', minimum: 1, maximum: 180 },
    tier: { type: 'string', enum: [...SCORECARD_TIERS] },
    refresh: boolean
  }),
  tool('ab_report', 'Read the sanitized A/B experiment report.', {
    experimentId: string,
    lane: string
  }),
  tool('compute_status', 'Show heavy-compute slots, leases, Blender availability and memory guardrails per host.', {}),
  tool('compute_place', 'Choose a host for a heavy compute job without reserving it.', {
    workload,
    repo: string,
    priority: routing.priority,
    on: string
  }, ['workload'])
];

function validate(schema, input) {
  if (!record(input) || schema.required.some((key) => !Object.hasOwn(input, key))) throw new Error();
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error();
    const spec = schema.properties[key];
    if (
      spec.type === 'integer'
        ? !Number.isSafeInteger(value) || value < spec.minimum || (spec.maximum !== undefined && value > spec.maximum)
        : typeof value !== spec.type
    )
      throw new Error();
    if (
      typeof value === 'string' &&
      (!value.trim() || value.length > (spec.maxLength ?? 128000) || value.includes('\0'))
    )
      throw new Error();
    if (spec.enum && !spec.enum.includes(value)) throw new Error();
  }
}

function toFlags(input) {
  return Object.entries(input).flatMap(([key, value]) => {
    const flag = '--' + (key === 'needs3d' ? 'needs-3d' : key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
    return typeof value === 'boolean' ? (value ? [flag] : []) : [flag + '=' + value];
  });
}

export async function select(argv, dependencies = {}) {
  const { request, values } = parseGovernorArgs(argv, { 'dry-run': boolean, 'log-file': string }, { selectOnly: true });
  const env = dependencies.env ?? process.env;
  const origin = await launchOrigin(values.origin ?? dependencies.origin ?? 'cli', env);
  const { decision } = await governWorkers(request, { ...dependencies, dryRun: values['dry-run'] === true });
  const { logFile } = runtimePaths({ logFile: values['log-file'] }, dependencies.env);
  try {
    appendTelemetry(logFile, {
      ...decision,
      origin,
      mode: values['dry-run'] ? 'dry-run' : 'select',
      launchExecuted: false
    }, env);
  } catch {
    decision.telemetryWritten = false;
  }
  return decision;
}

export async function callTool(name, input = {}, dependencies = {}) {
  const definition = tools.find((tool) => tool.name === name);
  if (!definition) throw new Error();
  validate(definition.inputSchema, input);
  if (name === 'governor_status') return status(dependencies);
  if (name === 'governor_cooldown') return cooldownAction(input, dependencies);
  if (name === 'governor_compute_status') return computeStatus(dependencies);
  if (name === 'governor_compute_place') return computePlace(input, dependencies);
  if (name === 'governor_savings') {
    const { result } = await runSavingsReport([...toFlags(input), '--json'], dependencies);
    return savingsSummary(result);
  }
  if (name === 'governor_scorecard') {
    const cached =
      !input.refresh && input.days === undefined
        ? readScorecardCache({ env: dependencies.env, now: dependencies.now })
        : null;
    let report = cached;
    if (!report) {
      report = sanitizeScorecardForCache(
        await computeScorecardWithOrca({
          ...dependencies,
          windowDays: input.days
        })
      );
      if (input.days === undefined) writeScorecardCache(report, { env: dependencies.env });
    }
    return filterScorecardByTier(report, input.tier);
  }
  if (name === 'governor_ab_report') {
    const env = dependencies.env ?? process.env;
    const config = dependencies.config ?? readConfig(env);
    const stateDir = runtimePaths({}, env).dir;
    return buildAbReport({ stateDir, env, config, experimentId: input.experimentId, lane: input.lane });
  }
  if (name === 'governor_select') return select(toFlags(input), { ...dependencies, origin: 'mcp' });
  const { kind = 'worker', launch = false, dryRun = !launch, ...args } = input;
  if ((kind === 'retry') !== Boolean(args.retryOf)) throw new Error();
  const run = kind === 'agent' ? runAgentLauncher : runLauncher;
  const flags = [...toFlags(args), '--origin=mcp', launch && !dryRun ? '--launch' : '--dry-run'];
  const { result } = await run(flags, dependencies);
  return result;
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
export async function rpc(request, dependencies) {
  const { id, method, params } = request ?? {};
  if (
    !record(request) ||
    request.jsonrpc !== '2.0' ||
    typeof method !== 'string' ||
    (id !== undefined && id !== null && !['string', 'number'].includes(typeof id))
  ) {
    return failure(null, -32600, 'Invalid Request');
  }
  if (id === undefined) return;
  const respond = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return respond({
        protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(params?.protocolVersion)
          ? params.protocolVersion
          : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'usage-governor', version }
      });
    case 'notifications/initialized':
    case 'ping':
      return respond({});
    case 'tools/list':
      return respond({ tools });
    case 'tools/call':
      if (!tools.some((tool) => tool.name === params?.name)) return failure(id, -32602, 'Unknown tool');
      try {
        const result = await callTool(params.name, params.arguments, dependencies);
        return respond({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      } catch {
        return respond({
          isError: true,
          content: [{ type: 'text', text: 'Check the tool arguments and local governor configuration.' }]
        });
      }
    default:
      return failure(id, -32601, 'Method not found');
  }
}

export async function startMcp(dependencies = {}, input = process.stdin, output = process.stdout) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    while (buffer.length) {
      const newline = buffer.indexOf(10);
      if (newline < 0) break;
      const header = /^Content-Length:\s*(\d+)\s*$/i.exec(buffer.toString('utf8', 0, newline));
      let raw;
      if (header) {
        const end = buffer.indexOf('\r\n\r\n');
        const size = Number(header[1]);
        if (end < 0 || buffer.length < end + 4 + size) break;
        raw = buffer.subarray(end + 4, end + 4 + size);
        buffer = buffer.subarray(end + 4 + size);
      } else {
        raw = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
      }
      if (!raw.toString().trim()) continue;
      let reply;
      try {
        reply = await rpc(JSON.parse(raw.toString()), dependencies);
      } catch {
        reply = failure(null, -32700, 'Parse error');
      }
      if (reply) {
        const body = JSON.stringify(reply);
        output.write(header ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n');
      }
    }
    if (buffer.length > 1024 * 1024) throw new Error('MCP input too large');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await startMcp();
