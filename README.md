# Usage Governor

Usage Governor is an Orca v2 plugin, CLI and MCP server for routing work across Claude, Codex, Antigravity and Cursor subscriptions. The panel shows remaining quota and active sessions. The launcher uses those readings to choose a model and host, reserve a slot, and defer requests that would exceed policy. It also detects duplicate starts, recursive dispatches and overlapping scheduled jobs.

## Install

Use Orca 1.4.276 or newer with the `orca` CLI and Node.js 20 or newer on your path. There are no npm runtime dependencies. Savings reports use the system `sqlite3` executable.

```sh
orca plugin install mculp/orca-usage-governor --json
```

For a local checkout, use `orca plugin install . --json`. Review the source and grants in Orca's approval response. If you trust the plugin, rerun the exact command Orca prints with `--approve <fingerprint>`.

This plugin runs as a **trusted worker**. It requests `storage:own`, `settings:own` and `secrets:own` for configuration, `workspace:read` and `agent:read` for workspace and launch context, and `notifications:show` for panel guidance. Trusted Node code also has local file, process and network access. It runs Orca CLI commands, can probe configured paired hosts and can start agents when authorized.

## Start in shadow mode

Click **Governor** or run **Usage Governor → Open panel**. The status bar shows the lowest remaining quota, active sessions and hook mode. **Overview** refreshes on workspace and agent events and every 30 seconds by default. **Policy** controls routing, host limits and the optional OpenRouter key. Inspect **Decisions** before enabling enforcement.

| Hook mode | Local terminal launches |
| --- | --- |
| `shadow` (default) | Record what would change and allow the original command. |
| `enforce` | Rewrite compatible model flags or deny a paused model or a full slot. |
| `off` | Pass through without evaluating the command. |

The launch hook reads a cached snapshot synchronously. It recognizes simple `claude`, `codex`, `agy` and `cursor-agent` commands and preserves permission flags. Unsupported shell syntax, unknown workspaces, SSH, runtime and WSL launches pass through. Hook errors also pass through. Use the CLI or MCP launcher for structured chats, live quota checks, cross-provider selection, locking and deduplication. Those checks apply independently of hook mode.

## Preview and launch

From a checkout, run `bin/orca-governor.mjs --help`. The examples below preview work. Add **`--launch`** to a worker, retry or agent command to start it. An explicit `--dry-run` always wins and never opens a remote quota terminal. Previews can still classify a summary and write a decision.

```sh
bin/orca-governor.mjs status --dry-run
bin/orca-governor.mjs select --fast --summary 'Summarize the test results'
bin/orca-governor.mjs select --summary 'Update the parser and its tests' --count 2
bin/orca-governor.mjs worker --worktree new-child --name parser-tests \
  --summary 'Add parser regression tests' --spec-file ./spec.txt
bin/orca-governor.mjs retry --task task_example --retry-of ctx_example
bin/orca-governor.mjs agent --new-worktree --name review --no-parent \
  --summary 'Review the parser changes' --prompt-file ./review.txt
```

Run from an Orca worktree or pass `--repo`, `--worktree` or `--cwd`. Use `--origin` for attribution and `--override codex/gpt-6.3-astra:max` to request a validated model and effort. The `config` command prints the effective policy and supported overrides. Explicit requests still obey quotas, pauses, redirects, repo policy locks and caps.

| Tier | Work | Primary | Fallback order |
| --- | --- | --- | --- |
| `script` | Deterministic CLI, lint, tests or status checks | Run the command directly | — |
| `fast_inference` | Quick summaries, blurbs, log triage, lookup and extraction | OpenCode DeepSeek V4.1 Flash Free | Helium high, Sonnet medium, Hydrogen high, Luna medium |
| `gpt_routine` | Light implementation, bugfixes, tests, docs and QA | Helium high (when `gemini` ≥ `heliumMinLeftPct`) | Sonnet 5.6 medium, Hydrogen high, Sonnet medium, Cursor Helium high, then code peers, Luna medium, Cursor default |
| `gpt_routine` | Code writing at a heavy-coding score of 0.6 or above | Helium high (when `gemini` ≥ `heliumMinLeftPct`) | Opus 5.6 high, Sol xhigh, Neon high, Sonnet 5.6 medium, Opus medium, Cursor Helium high, then Sonnet high, Hydrogen high, Luna high, Cursor default |
| `neon_coord` | Swarm worker coordination, research, planning or architecture review | Helium high (when `gemini` ≥ `heliumMinLeftPct`) | Neon high, Opus 5.6 high, Sol xhigh, Cursor Helium high, then Cursor default |
| `fable_complex` | Intensive 3D art such as Blender sculpting, hero viewmodels, character rigs, custom shaders or look development | Opus 5.6 max or GPT-6.3 Astra max | Defer when both are unable to run |

**Model tiers.** The heavy tier is Claude Opus 5.6 (`max`) and GPT-6.3 Astra (`max`). Standard and parallel lanes use Claude Sonnet 5.6, Gemini 4 Neon and Helium. Claude Fable 5.2 is retired: it is never selected or used as a fallback, and the default redirect sends `--override claude/claude-fable-5-2:max` to `claude/claude-opus-5-6:max` (`fable_5_2_retired_use_opus_5_6`). A saved `policy.modelRedirects` replaces the default, so add that redirect there if explicit Fable requests should move to Opus 5.6. The catalog keeps the Fable IDs so old logs still parse.

Use `--fast` or `--tier fast_inference` on `select`, `worker`, `agent` or `retry`. MCP `governor_select` and `governor_launch` accept `fast: true`, `isFast: true`, or `tier: "fast_inference"`. OpenCode DeepSeek Free uses a zero-cost, zero-retention pool. The governor checks for the OpenCode binary on local PATH. Set `hosts.<name>.opencodeAvailable` to `true` on a paired host after confirming the CLI and model are installed there.

By default (`policy.preferHeliumWorkers: true`, `policy.heliumMinLeftPct: 15`), Antigravity Helium (`antigravity/gemini-helium:high`) wins `code`, `light`, and `neon_coord` worker slots ahead of peer models whenever Gemini is eligible, not paused/redirected/capped, and its effective remaining quota is at or above `heliumMinLeftPct` (recording `heliumPreferred: true`). Intensive 3D (`fable_complex`) never routes to Helium. When Gemini drops below `heliumMinLeftPct`, is capped or unavailable, or `preferHeliumWorkers` is `false`, models in a balanced group rank by the percentage of quota remaining per day until reset, adjusted for lanes already assigned and bounded scorecard multipliers. The governor favors a peer with at least 30% quota remaining when Codex paid overage is enabled and Codex has less than 20% weekly quota left, and applies a weekly burn-pace damper when a paid-overage weekly pool is burning 20+ percentage points ahead of linear 7-day pace (keeping the pool eligible as fallback up to the hard 90% weekly admission cap). Admission stops at 90% five-hour usage and 95% long-window usage, tightened to 90% weekly for Codex with paid overage enabled. Opus 5.6 defaults to a concurrency cap of three sessions and Astra to one (`claude/claude-opus-5-6: 3`, `codex/gpt-6.3-astra: 1`), counted across active workers and leases. A capped model is also held back while a paired host's sessions cannot be counted. QA launches (`--origin qa` or `kind=qa`) ignore `--needs-3d` tier escalation and record `ignoredNeeds3dReason: "qa_origin_ignored_needs_3d"`. Ordinary 3D buildings and props follow routine routing. Antigravity Gemini models are capped at `high` effort because Orca rejects `xhigh` on Antigravity worker launches.

## Configure policy and paired hosts

Edit **Policy** or `~/.config/orca-governor/config.json`. The worker synchronizes the file with plugin storage and Orca settings. Defaults include no paired hosts, redirects, pauses or jobs. This example enables a redirect, automatic offload and a scheduled job. Replace the aliases and example IDs with your own local values.

```json
{
  "policy": {
    "hookMode": "shadow",
    "modelRedirects": {
      "claude/claude-fable-5-2": { "target": "claude/claude-opus-5-6", "effort": "max", "reason": "fable_5_2_retired_use_opus_5_6" }
    },
    "pausedModels": [],
    "modelConcurrencyCaps": { "claude/claude-opus-5-6": 3, "codex/gpt-6.3-astra": 1 },
    "autoOffloadEnabled": true,
    "defaultPairedHost": "paired-host",
    "localOffloadThreshold": 3
  },
  "hosts": {
    "local": { "maxConcurrent": 5 },
    "paired-host": {
      "maxConcurrent": 3,
      "autoOffload": true,
      "repos": {
        "00000000-0000-4000-8000-000000000001": "00000000-0000-4000-8000-000000000002",
        "00000000-0000-4000-8000-000000000004": "00000000-0000-4000-8000-000000000005"
      },
      "retiredRepoIds": []
    }
  },
  "automations": {
    "audit": {
      "id": "00000000-0000-4000-8000-000000000003",
      "timezone": "UTC",
      "scheduleHour": 5,
      "scheduleMinute": 0,
      "graceMinutes": 35,
      "worktreePrefix": "auto",
      "overlapGroup": "nightly"
    }
  }
}
```

Pair the host in Orca first. It needs a ready Git setup, Node.js, Orca CLI and a usable subscription. Add one local-to-remote ID pair per repo under `hosts.<name>.repos`. A repo selected by its local ID, registered name or registered path uses that mapping for automatic offload and explicit `--on` placement. Without a mapping, the governor looks for a unique matching project name or display name and excludes retired IDs. Live checks can open a temporary quota probe terminal on the paired host and close it after use.

For new worktrees, `--needs-browser`, `--prefer-remote` or reaching the local threshold can trigger offload. Offline, full or incompatible hosts fall back to local evaluation. Fast inference stays local when the local OpenCode pool can run it and the paired host lacks OpenCode. Use `--no-auto-offload` to opt out or `--on paired-host` to require a specific configured host. A pinned host may show unavailable quota during a dry run.

## Express lane and slot accounting

Chats in Orca bot home folders (`~/.orca/bots/...`) are coordinators, not coding workers. They do not use `maxConcurrent` slots; `status` and `capacity` report them separately as `activeBotChats`. Real worktree sessions, dispatched workers and governor leases still count once each.

`hosts.<name>.expressReserveSlots` holds slots back for urgent work. It defaults to 1 on a configured `local` host with `maxConcurrent` above 1, and to 0 on paired hosts. Launches with `--priority express` (or `--express`) on `select`, `worker`, `agent`, `retry` and MCP may use every slot and stay on a healthy local host unless `--on`, `--prefer-remote`, or an unhealthy or full local host says otherwise. `normal` and `background` launches stop one short and report `local_express_slot_reserved`. The priority is recorded on the lease and in `decisions.jsonl`.

Automatic offload also skips a paired host that is under `warnFreeDiskGib` and falls back to local with `autoOffloadFallback: remote_disk_warning_protect_qa`. Explicit `--on HOST` and express launches still go there while hard health limits hold.

## Light-Pole Stopwatch

`orca-governor stopwatch` times a change from request to live in `<stateDir>/stopwatch.jsonl` (private, sanitized, never published):

```sh
orca-governor stopwatch start --id ship-42 --label 'Ship the fix' --priority express --repo demo
orca-governor stopwatch mark --id ship-42 --stage testing --duration-ms 31500 --source auspecs
orca-governor stopwatch finish --id ship-42 --commit abc1234 --outcome live
orca-governor stopwatch list --limit 10 --json
```

Stages are `queued`, `building`, `testing`, `qa`, `deploying` and `live`. A reported `--duration-ms` replaces the time measured between marks for that stage. The local Commit Pulse page shows the latest ten runs; the public hub snapshot never includes them.

## Retrospective Model-Outcome Scorecard

`orca-governor scorecard` scores models and tiers from existing local Git history, governor provenance (`commit-provenance.jsonl` and `decisions.jsonl`), and optional local QA pass reports at zero LLM cost:

```sh
orca-governor scorecard --days 30
orca-governor scorecard --tier code --repo-path /path/to/demo-app --qa-dir /path/to/qa-reports --json
```

Configure repositories and optional QA report sources under `scorecard` in `~/.config/orca-governor/config.json`:

```json
{
  "scorecard": {
    "windowDays": 30,
    "reworkWindowHours": 72,
    "minSamples": 5,
    "routingWeight": 0.2,
    "routingEnabled": true,
    "repos": [{ "name": "demo-app", "path": "/path/to/demo-app" }],
    "qaReportSources": [{ "repo": "demo-app", "dir": "/path/to/qa-reports", "pattern": "pass-*-report.md" }]
  }
}
```

Sanitized aggregate numbers are cached in `<stateDir>/scorecard-cache.json` (`0600`) with no repo names, commit SHAs, ticket IDs, or file paths. Models with fewer than `minSamples` landed commits keep a neutral `1.0x` multiplier. Above the threshold, a bounded `[0.75, 1.15]` multiplier gently favors higher-quality peers within a balanced tier without overriding tier precedence, hard quota floors, paid-overage brakes, concurrency caps, or explicit `--override` requests. The local Commit Pulse page and Orca panel show the scorecard locally; public snapshots and published hub payloads never include it.

## Pool and model cooldowns

Some free pools report no quota, so the poller cannot see them run out. Rest one until a deadline:

```sh
orca-governor cooldown set --pool opencode_free --reason free_usage_limit_reached   # 12h by default
orca-governor cooldown set --model opencode/deepseek-v4.1-flash-free --hours 4
orca-governor cooldown status
orca-governor cooldown clear --pool opencode_free    # or --model ID, or --all
```

A cooling pool or model is ineligible until it expires, then returns by itself. `--fast` falls back to Gemini Helium, then Claude Sonnet 5.6, while `opencode_free` rests. The plugin starts a 12h cooldown when an agent status event carries OpenCode's free-usage limit message. Entries are stored in `~/.cache/orca-governor/pool-cooldowns.json` (mode `0600`), appear in `status`, and are never published to the hosted feed.

QA launches (`--origin qa` or `--kind qa`) and browser launches (`--needs-browser`) are never classified into the lightweight tier automatically. Pass `--fast` or `--tier fast_inference` to use it.

## Repo policy locks

Configure optional `policy.repoLocks` rules in `~/.config/orca-governor/config.json` to hard-lock specific local repositories to allowed model(s) and/or block providers and glob patterns across automatic routing, fallback, A/B experiments, explicit `--override` (including redirects), and Orca's `agent.launch.before` hook:

```json
{
  "policy": {
    "repoLocks": [
      {
        "id": "strict-project-lock",
        "enabled": true,
        "matchRepos": ["locked-alpha", "00000000-0000-4000-8000-000000000001"],
        "matchPathPrefixes": ["/tmp/example/locked-alpha"],
        "allowedModels": ["codex/gpt-6.3-astra"],
        "defaultModel": "codex/gpt-6.3-astra",
        "defaultEffort": "max",
        "denyProviders": ["claude", "anthropic"],
        "denyModelPatterns": ["claude/*", "*/claude-*", "*anthropic*"],
        "bypassAbExperiments": true,
        "bypassScriptTier": false,
        "deferWhenUnavailable": true,
        "reason": "repo_policy_lock"
      }
    ]
  }
}
```

Each rule requires a unique `id`, a non-empty `matchRepos` array (slug, UUID with or without `id:`, or path), and at least one constraint (`allowedModels`, `denyProviders`, or `denyModelPatterns`). Path matching is boundary-safe (`/repos/foo` never matches `/repos/foobar`), and `anthropic`/`claude` provider denies cover `claude/*`, `cursor/claude-*`, `*/claude-*`, `*/fable*`, `*/opus*`, `*/sonnet*`, `*/haiku*`, `claude`/`fable` quota pools, and bare `agent: "claude"` / `"anthropic"` launches with omitted models. Locked repos defer cleanly when no allowed model is eligible rather than falling back to disallowed providers, and `repoLocks` rules are strictly private and never appear in public snapshots or published events.

## Controlled A/B Testing (Multi-Experiment)

The catalog includes `claude/claude-opus-5-6` (`high` default), `claude/claude-sonnet-5-6` (`medium` default), and their `cursor/` equivalents (`cursor/claude-opus-5-6`, `cursor/claude-sonnet-5-6`), with `claude/claude-opus-5-5` and `claude/claude-sonnet-5-5` kept immediately behind them as fallbacks.

`policy.abTest` (default `enabled: false`) remains fully supported for a single experiment, and `policy.abExperiments` (default `[]`) configures multiple isolated experiments simultaneously (for example `opus56-vs-astra-v1` and `sonnet56-vs-helium-v1`). The single-experiment default is `opus56-vs-astra-v1` (`claude/claude-opus-5-6:max` vs `codex/gpt-6.3-astra:max`). Older `fable-vs-astra-v1` configs still parse, their Fable arm is skipped, and `ab report --experiment fable-vs-astra-v1` still reads the historical ledger. Each experiment supports balanced 50/50 alternation, bypassing only soft ranking preference (`preferHeliumWorkers` and the Codex burn-pace damper) while strictly enforcing concurrency caps, QA guards (`--origin qa` / `kind=qa` never enter A/B or `fable_complex`), explicit `--override` precedence, `--no-ab-test`, `fast_inference` (`$0` DeepSeek Free), and quota floors:
- `maxCodexWeeklyUsedPct` (`<= 90`): stops assigning Codex arms above this weekly used percent.
- `minFableWeeklyLeftPct` (`0..100`): stops assigning Fable arms below this weekly remaining percent.
- `minClaudeWeeklyLeftPct` (`0..100`, default `0`): stops assigning non-Fable `claude/*` arms below this Claude weekly remaining percent.
- `minGeminiWeeklyLeftPct` (`0..100`, default `0`): stops assigning `antigravity/gemini-*` arms below this Gemini `effectiveLeftPct`.
- `autoApplyTiers` (default `[]`): tiers (e.g. `["gpt_routine"]`) that automatically alternate for an enabled experiment without `--ab-lane` / `--ab-test`, excluding `excludeOrigins` (default `["qa"]` when `autoApplyTiers` is set). Never overrides QA, `--override`, `--no-ab-test`, `fast_inference`, `script`, or `fable_complex`.
- `lanePrimaryArms`: map of normalized lowercase lane slugs (e.g. `{ "3d": "codex/gpt-6.3-astra:max" }`) to a catalog arm spec. Matching launches run `mode: "lane_primary"` and prefer that arm first, falling back to the secondary arm only on concurrency cap, unavailability, or quota guard.
- `abLanes`: array of lane slugs (e.g. `["shader", "architecture", "visual"]`) that match this experiment and stay in balanced 50/50 alternating A/B. Alternation counts are scoped strictly per `experimentId` and exclude `lane_primary` / `default_primary` launches.
- `defaultArm`: optional catalog arm spec (or `null`) used as primary (`mode: "default_primary"`) for unlabeled `fable_complex` launches without `--ab-lane` or explicit `--ab-test`.

Precedence when multiple experiments are enabled: explicit `--experiment <id>`, then `--ab-lane <lane>` (matching `abLanes` or `lanePrimaryArms`), then explicit `--ab-test` (matching `tiers`), then `fable_complex` (matching `tiers`), then `gpt_routine` (matching `autoApplyTiers` outside `excludeOrigins`).

```sh
bin/orca-governor.mjs select --ab-lane high-craft --ab-pair hc-01 --summary 'High-craft architecture refactor'
bin/orca-governor.mjs select --experiment opus56-vs-astra-v1 --summary 'Targeted A/B selection'
bin/orca-governor.mjs ab status [--experiment ID] [--json]
bin/orca-governor.mjs ab record --dispatch ctx_123 --verdict pass --quality 4 --first-pass true
bin/orca-governor.mjs ab report [--experiment ID] [--lane SLUG] [--all] [--json]
```

Use `--ab-test`, `--experiment <id>`, `--ab-lane <slug>`, `--ab-pair <slug>`, or `--no-ab-test` on `select`, `worker`, `retry`, or `agent` (or `abTest`, `experiment`, `abLane`, `abPair`, `noAbTest` in MCP). Executed launches append sanitized `type: "launch"` records (including `mode` and `primaryArm`) to `<stateDir>/ab-experiments.jsonl` (`0600`); dry runs and `select` previews never write to it. `ab record` infers `experimentId` from the matching launch record when `--experiment` is omitted. The ledger, experiment configs, and local `GET /api/ab` endpoint are strictly private and never appear in public snapshots or hosted hub payloads.

## Host health and browser limits

| Setting | Default | Effect |
| --- | --- | --- |
| `minFreeDiskGib` | 10 GiB | Blocks launches below the floor with `host_low_disk`. |
| `warnFreeDiskGib` | 35 GiB | Below this threshold and at or above the hard floor, `status` reports `healthWarning: "host_low_disk"` and Overview shows a low-disk warning. Launches remain eligible. |
| `minMemoryFreePct` | 15% | On macOS, blocks with `host_low_memory` when the system-wide free percentage from `memory_pressure -Q` is below the floor. |
| `maxSwapUsedGib` | 16 GiB | On macOS, blocks with `host_high_swap` when absolute swap use from `sysctl vm.swapusage` exceeds this limit. Set it to `null` to disable the absolute swap limit. |
| `maxSwapUsedPct` | 85% | On non-macOS hosts with swap readings, blocks with `host_high_swap` when the swap ratio exceeds this limit. macOS allocates swap dynamically and reports its swap ratio for information only. |
| `maxConcurrentBrowser` | 1 | Caps launches that pass `--needs-browser` independently of worker slots. |

Set defaults under `policy` and override them under `hosts.<name>`, including `hosts.local`. A host entry needs `maxConcurrent`. Saved configs keep explicit settings, including a previously saved `minFreeDiskGib` of 35 GiB. Remove the disk floor overrides to inherit the new 10 GiB default.

```json
{
  "policy": { "minFreeDiskGib": 10, "warnFreeDiskGib": 35, "minMemoryFreePct": 15, "maxSwapUsedGib": 16 },
  "hosts": { "paired-host": { "maxConcurrent": 3, "maxSwapUsedGib": 24, "maxConcurrentBrowser": 2 } }
}
```

Free disk is measured on the file system holding your home directory. Paired hosts report health with their quota probe during live checks. Each guard acts on its available readings. Auto-offload skips an unhealthy or browser-full paired host and records the reason. If the local machine is unhealthy, eligible new-worktree launches try the paired host, and launches that would stay local are refused with `health_blocked`.

The browser cap counts governed leases, so it sees only launches that passed `--needs-browser` and share the same state directory.

Run `bin/orca-governor.mjs capacity` or `bin/orca-governor.mjs health` for JSON with active leases, worker and browser slots, and disk, swap and memory measurements. Remote hosts appear under hashed references. `--dry-run` skips the paired-host probe. The recent counts cover confirmed launches across the last 40 decision rows in the log tail and show automatic offloads as a subset of remote launches.

A paired Codex host signed in with an API key is treated as metered and never used for offload. A host signed in with ChatGPT stays eligible even if `OPENAI_API_KEY` is set there; `CODEX_API_KEY` always counts as metered.

## Heavy compute placement

Blender, render, bake and evaluation jobs can exhaust memory on the machine you are working on. The governor limits them separately from worker slots, prefers a healthy paired compute host, and by default never plans more than one heavy job at a time on the interactive machine. Normal coding launches ignore these limits.

| Workload | Meaning |
| --- | --- |
| `blender`, `heavy_bake` | Blender jobs. They need a host with Blender. |
| `heavy_render` | Video encodes and render scripts. Add `--needs-blender` if it also needs Blender. |
| `heavy_eval` | Evaluation harnesses, mutation proofs and benchmarks. |
| `heavy_browser` | Headless browser work. It uses the browser cap and the exclusion rule below. |
| `normal` | Everything else. |

Worker, agent and automation launches accept `--workload KIND` and `--needs-blender`. Without them the governor infers the workload from the summary. An explicit `--workload normal` turns inference off. With `--needs-browser`, render, bake and Blender keywords are not used, so checking rendered assets in a browser is `heavy_browser`. QA launches (`--origin qa` or `kind=qa`) never infer heavy compute from the summary: they are `heavy_browser` with `--needs-browser` and `normal` without it.

```sh
bin/orca-governor.mjs compute status
bin/orca-governor.mjs compute place --workload blender --repo example-repo
bin/orca-governor.mjs compute exec --workload blender --wait-ms 600000 -- blender -b scene.blend -a
bin/orca-governor.mjs compute acquire --workload heavy_eval --owner bot-a --ttl-ms 1800000
bin/orca-governor.mjs compute release --lease LEASE_ID
```

`compute exec` is the safest way to run a job: it takes a lease, renews it while the command runs, forwards signals, releases the lease at the end and returns the command's exit code. Exit 75 means the command did not run. If the job is placed on a paired host, `exec` prints the placement and exits 75 unless you choose one of these options:

- `--ssh` runs the command there over SSH. The host's ID in your config must also be a name SSH can resolve, and files are not copied. Interrupting the local command may leave the remote process running.
- `--local-only` uses the local slot if it is free.

`compute acquire` is for callers that manage their own process. It prints a `leaseId` and does not renew it, so choose a `--ttl-ms` longer than the job.

**How load is counted.** Each host's load is the larger of its live processes and its active leases. Live processes come from the process table: one Blender process is one job, and a render script with its encoder children is one job. Leases live in `compute-leases.json` in the state directory with mode 0600. They are taken under a file lock, so two bots cannot claim the same slot. Expired leases and leases of dead processes are dropped. Bots must share a state directory to see each other's leases. A launched worker holds a lease until it finishes or `defaultLeaseTtlMs` passes. It can run its own job with `compute exec` under that lease, which keeps the slot for as long as the job runs.

**Placement.** Heavy work goes to a paired compute host even when the local machine is idle. This does not need `policy.autoOffloadEnabled`. Set `autoOffload: false` on a host to leave it out. With a repo, the host must have that repo mapped. A paired host is skipped if it is full, unhealthy, lacks Blender for a Blender job, or cannot report its load. The job then uses the local slot if it is free. Otherwise it is deferred with `compute_cap_blocked`, `retryAfterSec` and one of these reasons:

| Reason | Meaning |
| --- | --- |
| `laptop_heavy_compute_cap_reached` | The interactive machine already runs its limit. `--express` does not bypass this. |
| `compute_hosts_busy` | Every suitable host is at a limit. |
| `compute_oom_guardrail_blocked` | Memory, swap or disk is outside the limits for heavy work. |
| `compute_host_unavailable` | The chosen host is offline, unknown, unmapped, lacks Blender or cannot report its load. |

Set these optional fields under `hosts.<name>`:

| Field | `local` default | Paired default |
| --- | --- | --- |
| `role` | `interactive` | `compute` |
| `maxConcurrentBlender`, `maxConcurrentHeavyCompute`, `maxConcurrentHeavyEval` | 1 each | 1 each |
| `minFreeMemoryPctForHeavy` | 15 | 20 |
| `maxSwapUsedPctForHeavy` | 85 | 82 |
| `maxSwapUsedGibForHeavy` | 12 | 3.5 with 16 GiB of memory or less, otherwise 12 |
| `minFreeDiskGibForHeavy` | 15 | 20 |
| `exclusiveHeavyWithBrowser` | `false` | `true` |
| `preferOffloadWorkloads` | All four heavy workloads | Not used |
| `capabilities` | Detected | Detected. List `blender` to skip detection. |
| `blenderPath` | Detected | Detected. The configured path is tried first, then the macOS app, then `PATH`. |

With `exclusiveHeavyWithBrowser`, Blender, render and bake jobs wait while browser work is active on the host, and `--needs-browser` launches avoid the host while heavy work runs there. macOS grows swap on demand, so its swap percentage can be high while little is used. Raise `maxSwapUsedPctForHeavy` if that blocks a healthy host.

```json
{
  "policy": {
    "compute": {
      "enabled": true,
      "autoOffloadHeavy": true,
      "defaultLeaseTtlMs": 1800000,
      "enforceLaptopCapOnExpress": true,
      "detectLiveProcesses": true
    }
  },
  "hosts": {
    "local": { "maxConcurrent": 5, "maxConcurrentBlender": 1 },
    "paired-compute": { "maxConcurrent": 3, "role": "compute", "capabilities": ["blender"], "maxSwapUsedGibForHeavy": 3.5 }
  }
}
```

The `policy.compute` values shown are the defaults. The `agent.launch.before` hook applies the cap only when a launch states its workload, for example with `ORCA_GOVERNOR_WORKLOAD=blender`. Jobs started without the governor are counted while they run, but cannot be stopped from starting.

## Scheduled automation

Use `bin/orca-governor.mjs job --job audit --dry-run` to preview the saved automation. In the scheduler, run `bin/orca-governor.mjs job --job audit --precheck` in place of launching its prompt directly. **Precheck can start a chat.** It reads the saved prompt, checks the configured time zone and grace window, and prevents same-day repeats and active jobs in the same overlap group. Completed chats release their slots.

| Exit | Scheduler behavior |
| --- | --- |
| 20 | A governed chat started in a new worktree with no parent. End the scheduled run. |
| 24 | Suppressed by schedule, overlap, deduplication or routing policy. Skip this run. |
| 25 | State unavailable, invalid input or unconfirmed start. Investigate before retrying. |

Never fall through to an ungoverned launch on these exits. See `job --help` for explicit `--automation-id`, scheduling and manual-run options.

## MCP

Activation atomically refreshes `~/.orca/usage-governor/mcp-entry.mjs` for the contributed stdio server. Alternatively run `bin/orca-governor.mjs mcp`. It accepts newline-delimited JSON-RPC and Content-Length frames.

| Tool | Purpose |
| --- | --- |
| `governor_select` | Send a short `summary` for a recommendation with host, model, candidates and reason. |
| `governor_launch` | Preview a `worker`, `retry` or `agent` using `kind`. Only `launch: true` can start work. `dryRun: true` takes precedence. |
| `governor_status` | Read live quotas, active slots, host policy and recent decisions. |
| `governor_cooldown` | `status`, `set` or `clear` a pool or model cooldown (`pool` or `model`, `hours`, `reason`, `source`, `all`). |
| `governor_savings` | Reconcile coverage, Jev overhead and measured usage, optionally by repo and host. |
| `governor_scorecard` | Compute or read the sanitized retrospective model-outcome scorecard (`days`, `tier`, `refresh`). |
| `governor_ab_report` | Read the sanitized A/B experiment report (`experimentId`, `lane`). |
| `governor_compute_status` | Read heavy-compute load, limits, Blender readiness and leases per host. |
| `governor_compute_place` | Recommend a host for a `workload` without starting work or taking a lease. |

`governor_select` and `governor_launch` also accept `workload` and `needsBlender`.

## Privacy and reporting

- Jev is optional. Save a key in **Policy** using Orca secrets, or supply `OPENROUTER_API_KEY` to the standalone CLI. The panel receives only a presence flag. On supported Unix systems the contributed MCP server requests classification through a private local socket. The entry file contains no key.
- With Jev enabled and a key available, only a sanitized summary and routing hints (up to 480 characters) go to OpenRouter's `/api/alpha/decisions` endpoint with `typesafe/jev-1.14`. Keep summaries non-sensitive and distinct from specs and prompts. Unsafe responses, including unverified or nonzero upstream completion cost, block routing. Classification itself can incur a charge. Missing credentials, offline service, timeouts or confidence below 0.4 use local rules. Set `policy.jevEnabled` to `false` for local classification only.
- Remote specs and prompts are scanned locally for credentials. Remote worker specs travel through stdin. Orca takes ad hoc agent and automation prompts through `--prompt`, which may be visible in local process listings. Keep secrets out of these inputs.
- The governor creates private directories and files (0700 and 0600). Leases, scheduled runs, sanitized decision metadata and optional prospective metrics live under `~/.cache/orca-governor/`. Use `ORCA_GOVERNOR_CONFIG` or `--config` for another config file and `ORCA_GOVERNOR_STATE_DIR` or `--state-dir` for another state directory. Launchers must share state to coordinate reservations.
- Decision rows include `action`, `host`, `origin`, `repoRef`, `model` and `reason` alongside `finalAction`, `repoHash` and `selected`. Remote host references and repo references are hashes. A missing repo or model is recorded as `null`.
- Compute leases, process details and per-host compute load are local only. Public snapshots, events and hub payloads never include them.
- **Savings** measures governed production coverage, completed work, Jev calls, latency and cost. Run `bin/orca-governor.mjs savings --json` for the full report. It joins `decisions.jsonl` with read-only Orca SQLite history and local Claude and Codex logs. Filter with `--repo`, `--host`, `--since`, `--until` and `--cutover-at`. Missing observations remain gaps. Optional price estimates are not evidence of avoided spend. See `savings --help` for database locations and pricing inputs.

## Hosted Commit Pulse

Commit Pulse can publish an allowlisted public view to a Cloudflare SQLite hub and serve it through Vercel. See the [hosting guide](deploy/README.md) for configuration and deployment.

## Development

```sh
orca plugin types . --json
npm test
npm run validate
npm run check
npm run check:secrets
```

Generated Orca types stay under the ignored `.orca/` directory. The publication check scans both working and staged copies of Git-tracked files. For private terms, run `SECRET_CHECK_BLOCKLIST_FILE=.orca/blocklist.txt npm run check:secrets`. Put one literal term per line in that ignored file. Matching ignores case, blank lines and lines starting with `#`.

[MIT license](LICENSE)
