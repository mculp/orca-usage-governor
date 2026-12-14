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
  pairedHostOffload: {
    storage: {
      config: { policy: { defaultPairedHost: paired }, hosts: { [paired]: { maxConcurrent: 3, autoOffload: true } } },
      preview: {
        ...preview,
        snapshot: { ...preview.snapshot, hosts: { local, [paired]: { ...local, active: 1, maxConcurrent: 3 } } }
      }
    },
    settings: { autoOffloadEnabled: true },
    results,
    secrets
  },
  noApiKey: { storage: { preview }, results }
});
