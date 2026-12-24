import { defineCheck } from 'orca/testing';

const quota = (shortLeftPct: number | null, weeklyLeftPct: number | null, monthlyLeftPct: number | null = null) => ({
  shortLeftPct,
  weeklyLeftPct,
  monthlyLeftPct,
  eligible: true,
  reason: 'eligible'
});
const local = {
  active: 2,
  maxConcurrent: 4,
  available: true,
  activeBrowser: 1,
  maxConcurrentBrowser: 2,
  health: { platform: 'darwin', freeDiskGib: 27, swapUsedPct: 40, swapUsedGib: 5.5, memoryFreePct: 34 },
  healthReason: null,
  healthWarning: 'host_low_disk',
  compute: {
    role: 'interactive',
    activeBlender: 1,
    maxConcurrentBlender: 1,
    activeHeavy: 1,
    maxConcurrentHeavyCompute: 1,
    activeComputeLeases: 1,
    blender: { available: true, version: '5.2.1' },
    heavyHealthOk: true,
    heavyHealthReason: null
  },
  quotas: {
    claude: quota(71, 52),
    fable: quota(71, 28),
    codex: quota(63, 81),
    gemini: quota(95, 60),
    '3p': quota(81, 43),
    cursor: quota(null, null, 86)
  }
};
const preview = {
  snapshot: {
    refreshedAt: 1797019200000,
    hosts: { local },
    modelCounts: {},
    decisions: [
      {
        timestamp: '2026-12-11T20:00:00Z',
        mode: 'launch',
        tier: 'gpt_routine',
        model: 'codex/gpt-6-luna',
        host: 'local',
        action: 'launched',
        reason: 'orca_worker_started',
        jevCostUsd: 0.00002,
        jevLatencyMs: 187
      }
    ]
  },
  savings: {
    coverage: 80,
    jev: { calls: 5, costUsdTotal: 0.0001, latencyMsMedian: 187 },
    models: { 'codex/gpt-6-luna': 3, 'claude/claude-opus-5-5': 1 },
    gaps: []
  }
};
const secrets = { openrouterApiKey: 'sample-only' };
const redirect = { 'claude/claude-fable-5-2': { target: 'claude/claude-opus-5-5', effort: 'high' } };
const paired = 'paired-host';
const results = { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } };

export default defineCheck({
  default: { storage: { preview }, results, secrets },
  enforcingWithRedirect: {
    storage: { preview, config: { policy: { modelRedirects: redirect } } },
    settings: { hookMode: 'enforce' },
    results,
    secrets
  },
  unhealthyLocal: {
    storage: {
      config: { policy: { modelRedirects: redirect } },
      preview: {
        ...preview,
        snapshot: {
          ...preview.snapshot,
          hosts: {
            local: { ...local, health: { ...local.health, swapUsedGib: 17 }, healthReason: 'host_high_swap' }
          }
        }
      }
    },
    settings: { hookMode: 'enforce' },
    results
  },
  pairedHostOffload: {
    storage: {
      config: { policy: { defaultPairedHost: paired }, hosts: { [paired]: { maxConcurrent: 3, autoOffload: true } } },
      preview: {
        ...preview,
        snapshot: {
          ...preview.snapshot,
          hosts: {
            local,
            [paired]: {
              ...local,
              active: 1,
              maxConcurrent: 3,
              activeBrowser: 0,
              maxConcurrentBrowser: 1,
              health: { platform: 'linux', freeDiskGib: 8, swapUsedPct: 0, swapUsedGib: null, memoryFreePct: null },
              healthReason: 'host_low_disk',
              healthWarning: null,
              compute: {
                ...local.compute,
                role: 'compute',
                activeBlender: 0,
                activeHeavy: 0,
                activeComputeLeases: 0,
                heavyHealthOk: false,
                heavyHealthReason: 'heavy_low_disk'
              }
            }
          },
          scorecard: {
            version: 1,
            generatedAt: '2026-12-11T20:00:00Z',
            windowDays: 30,
            minSamples: 5,
            totalCommits: 12,
            attributedCommits: 10,
            totalQaPasses: 2,
            qaCoveredCommits: 8,
            byTier: [
              {
                tier: 'code',
                commits: 10,
                cleanFirstPass: 9,
                cleanFirstPassRatePct: 90,
                qaChecked: 8,
                qaClean: 8,
                qaPassRatePct: 100,
                reworkCount: 1,
                reworkRatePct: 10,
                regressionCount: 0,
                regressionRatePct: 0,
                launchReliabilityPct: 100,
                confidence: 'directional',
                qualityScore: 94.5,
                routingMultiplier: 1.116,
                routingSignal: 'boost'
              }
            ],
            byModel: [
              {
                tier: 'code',
                modelId: 'claude/claude-opus-5-5',
                effort: 'medium',
                commits: 10,
                cleanFirstPass: 9,
                cleanFirstPassRatePct: 90,
                qaChecked: 8,
                qaClean: 8,
                qaPassRatePct: 100,
                reworkCount: 1,
                reworkRatePct: 10,
                regressionCount: 0,
                regressionRatePct: 0,
                launchReliabilityPct: 100,
                confidence: 'directional',
                qualityScore: 94.5,
                routingMultiplier: 1.116,
                routingSignal: 'boost'
              }
            ]
          }
        }
      }
    },
    settings: { autoOffloadEnabled: true },
    results,
    secrets
  },
  noApiKey: { storage: { preview }, results }
});
