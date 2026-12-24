#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runAgentLauncher, runLauncher } from '../src/core/launcher.mjs';
import { runAutomationGovernor } from '../src/core/automation.mjs';
import { runGitHooks } from '../src/core/git-hooks.mjs';
import { runSavingsReport } from '../src/core/savings.mjs';
import { runScorecard } from '../src/core/scorecard.mjs';
import { runStopwatch } from '../src/core/stopwatch.mjs';
import { runAb } from '../src/core/ab-test.mjs';
import { runCompute } from '../src/core/compute-cli.mjs';
import { readConfig } from '../src/core/config.mjs';
import { runCooldown } from '../src/core/cooldowns.mjs';
import { capacity, status } from '../src/core/status.mjs';
import { select, startMcp } from '../src/mcp/server.mjs';

const help = `Usage: orca-governor COMMAND [options]

  select   --summary TEXT [--count N]   Recommend models without launching
  worker   --spec TEXT | --spec-file PATH | --task ID [--worktree SELECTOR]
  retry    --retry-of DISPATCH --task ID [--worktree SELECTOR]
  agent    --worktree SELECTOR | --new-worktree --name NAME [--no-parent]
           [--prompt TEXT | --prompt-file PATH] [--surface chat|terminal]
  job      --job NAME [--automation-id ID] [--precheck | --manual --launch]
  hooks    install [--force] | status | uninstall [--json]
  stopwatch start|mark|finish|list   Light-Pole Stopwatch: time a change from request to live
           start  --id ID --label TEXT [--priority express|normal] [--repo NAME] [--started-at ISO] [--json]
           mark   --id ID --stage queued|building|testing|qa|deploying|live [--duration-ms N] [--source NAME] [--note TEXT]
           finish --id ID [--commit SHA] [--outcome live|canceled|failed] [--note TEXT]
           list   [--limit N] [--json]   Newest first, with elapsed time and per-stage totals
  savings  [--repo ID] [--host HOST] [--since ISO] [--until ISO] [--json]
  scorecard [--days N] [--repo NAME] [--tier TIER] [--repo-path PATH] [--qa-dir DIR] [--refresh] [--json]
  ab       status|record|report   Controlled A/B experiments & telemetry
           status [--experiment ID] [--json]
           record [--dispatch ID] [--decision ID] [--arm AGENT/MODEL[:EFFORT]] --verdict pass|rework|fail
                  [--quality 1..5] [--first-pass true|false] [--lane SLUG] [--pair SLUG]
                  [--wall-ms N] [--tokens-in N] [--tokens-uncached N] [--tokens-out N]
                  [--quota-delta-pct N] [--experiment ID] [--note TEXT] [--json]
           report [--experiment ID] [--lane SLUG] [--all] [--json]
  compute  status|place|acquire|release|exec   Govern Blender, render, bake and eval jobs across hosts
           status  [--json]
           place   --workload TYPE [--repo SELECTOR] [--priority express|normal|background] [--on HOST] [--json]
           acquire --workload TYPE [--host auto|local|HOST] [--owner LABEL] [--ttl-ms N] [--wait-ms N] [--json]
           release --lease ID [--json]
           exec    --workload TYPE [--host auto|local|HOST] [--local-only | --ssh] [--owner LABEL]
                   [--ttl-ms N] [--wait-ms N] [--json] -- COMMAND...
                   Holds a lease while COMMAND runs and exits with its status, or 75 if it was not run.
  cooldown status|set|clear   Rest an exhausted pool or model until a deadline
           status [--json]
           set    (--pool NAME | --model ID) [--hours N] [--reason TEXT] [--source TEXT] [--json]
           clear  (--pool NAME | --model ID | --all) [--json]
  status   Show live quotas, fleet slots, policy and recent decisions
  capacity [--dry-run]   Show sanitized fleet capacity and health (alias: health)
  config   Show validated configuration, including allowed override efforts
  feed     Serve the live commit feed [--collector]
           Set feed.host to a LAN bind address and feed.collectorKey for a LAN collector.
  mcp      Serve JSON-RPC on stdin and stdout

Worker, retry, agent and job preview by default. Use --launch to start once.
--dry-run takes precedence and never opens a remote quota probe.
Use job --precheck in place of a scheduled launch. See job --help for exits.

Routing: --summary TEXT [--file-count N] [--needs-browser] [--needs-3d]
  [--workload normal|blender|heavy_render|heavy_bake|heavy_eval|heavy_browser] [--needs-blender]
  Heavy workloads prefer a paired compute host and never exceed this host's caps, even with --express.
  [--is-coordination] [--is-scriptable] [--override AGENT/MODEL[:EFFORT]]
  [--fast | --tier fast_inference]  Use the lightweight inference tier.
  [--override-reason TEXT]  Record a short reason for an explicit override.
  [--ab-test | --no-ab-test] [--experiment ID] [--ab-lane SLUG] [--ab-pair SLUG]  Opt into, target or tag an A/B run.
  [--repo SELECTOR] [--worktree SELECTOR] [--cwd DIR] [--on HOST] [--prefer-remote] [--no-auto-offload]
  [--priority express|normal|background] [--express]  Express may use the slot held back
  by hosts.local.expressReserveSlots and stays on a healthy local host.
Workers: --worktree current|new-child|new-top-level|SELECTOR [--name NAME]
  [--keep-open] [--retry-of DISPATCH] [--from HANDLE] [--ticket ID]
Launch: --origin manual|cli|mcp|automation|worker|retry|agent|builder|qa|owner|BOT
  [--dedup-key KEY] [--lease-ttl-ms N] [--state-file FILE] [--log-file FILE]
Global: --config FILE --state-dir DIR. Use a short summary separate from the spec.`;

async function main([command, ...args]) {
  const env = { ...process.env };
  const argv = [];
  // Everything after -- belongs to the command that compute exec runs.
  const separator = command === 'compute' ? args.indexOf('--') : -1;
  const passthrough = separator < 0 ? [] : args.splice(separator);
  for (let index = 0; index < args.length; index++) {
    const flag = /^(--config|--state-dir)(?:=(.*))?$/.exec(args[index]);
    if (!flag) {
      argv.push(args[index]);
      continue;
    }
    const value = flag[2] ?? args[++index];
    if (!value || value.startsWith('--')) throw new Error();
    env[flag[1] === '--config' ? 'ORCA_GOVERNOR_CONFIG' : 'ORCA_GOVERNOR_STATE_DIR'] = value;
  }
  const deps = { env };
  const print = (data) => console.log(JSON.stringify(data, null, 2));
  if (
    !command ||
    ['--help', '-h', 'help'].includes(command) ||
    (argv.includes('--help') && !['job', 'savings', 'scorecard', 'ab'].includes(command))
  ) {
    console.log(help);
    return 0;
  }
  if (command === 'compute') {
    const { result, exitCode, ran } = await runCompute([...argv, ...passthrough], deps);
    // The command owns stdout once it has run.
    if (!ran) print(result);
    else if (argv.includes('--json')) console.error(JSON.stringify(result));
    return exitCode;
  }
  if (command === 'cooldown') {
    print(runCooldown(argv, deps));
    return 0;
  }
  if (command === 'mcp') {
    if (argv.length) throw new Error();
    await startMcp(deps);
    return 0;
  }
  if (command === 'feed') {
    const { values } = parseArgs({ args: argv, options: { collector: { type: 'boolean' } } });
    const { startFeedServer } = await import('../src/feed/server.js');
    const feed = await startFeedServer(readConfig(env), { collector: values.collector, env });
    const { address, port, family } = feed.address;
    console.log((values.collector ? 'Collector' : 'Commit feed') + ' listening at http://' +
      (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port);
    process.once('SIGINT', () => { void feed.close(); });
    process.once('SIGTERM', () => { void feed.close(); });
    return 0;
  }
  if (['config', 'status', 'capacity', 'health'].includes(command)) {
    const { values } = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, 'dry-run': { type: 'boolean' } }
    });
    const options = { env, dryRun: values['dry-run'] };
    if (command === 'config') {
      const config = readConfig(env);
      if (!config.feed) print(config);
      else {
        const { collectorKey, remoteCollectors, ...feed } = config.feed;
        print({ ...config, feed: { ...feed, remoteCollectors: remoteCollectors.map(({ key, ...remote }) => remote) } });
      }
    }
    else print(await (command === 'status' ? status(options) : capacity(options)));
    return 0;
  }
  if (command === 'select') {
    const decision = await select(argv, deps);
    print(decision);
    return decision.launchAllowed || decision.action === 'script' ? 0 : 1;
  }
  const handlers = {
    worker: runLauncher,
    retry: runLauncher,
    agent: runAgentLauncher,
    job: runAutomationGovernor,
    hooks: runGitHooks,
    savings: runSavingsReport,
    scorecard: runScorecard,
    stopwatch: runStopwatch,
    ab: runAb
  };
  if (!Object.hasOwn(handlers, command)) throw new Error();
  if (command === 'retry' && !argv.some((arg) => /^--retry-of(?:=|$)/.test(arg))) throw new Error();
  const { line, result, exitCode } = await handlers[command](argv, deps);
  if (line && !(result && command === 'job' && argv.includes('--json'))) console.log(line);
  else print(result);
  return exitCode;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error(
    'Usage Governor could not complete the request. Check arguments, configuration and file permissions. See --help.'
  );
  process.exitCode = 1;
}
