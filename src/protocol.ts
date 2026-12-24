export type Redirect = { target: string; effort?: string; reason?: string };
export type HealthLimits = {
  minFreeDiskGib: number;
  warnFreeDiskGib: number;
  maxSwapUsedPct: number;
  minMemoryFreePct: number;
  maxSwapUsedGib: number | null;
  maxConcurrentBrowser: number;
};
export type ComputeWorkload = 'normal' | 'blender' | 'heavy_render' | 'heavy_bake' | 'heavy_eval' | 'heavy_browser';
export type ComputeRole = 'interactive' | 'compute' | 'general';
export type ComputeHostLimits = {
  role: ComputeRole;
  maxConcurrentBlender: number;
  maxConcurrentHeavyCompute: number;
  maxConcurrentHeavyEval: number;
  capabilities: string[];
  blenderPath: string;
  preferOffloadWorkloads: ComputeWorkload[];
  exclusiveHeavyWithBrowser: boolean;
  minFreeMemoryPctForHeavy: number;
  maxSwapUsedPctForHeavy: number;
  maxSwapUsedGibForHeavy: number;
  minFreeDiskGibForHeavy: number;
};
export type ComputePolicy = {
  enabled: boolean;
  autoOffloadHeavy: boolean;
  defaultLeaseTtlMs: number;
  enforceLaptopCapOnExpress: boolean;
  detectLiveProcesses: boolean;
};
export type HostCompute = {
  role: ComputeRole;
  activeBlender: number;
  maxConcurrentBlender: number;
  activeHeavy: number;
  maxConcurrentHeavyCompute: number;
  activeComputeLeases: number;
  blender: { available: boolean; version: string | null };
  heavyHealthOk: boolean;
  heavyHealthReason: string | null;
};
export type AbTestPolicy = {
  enabled: boolean;
  id: string;
  arms: string[];
  tiers: string[];
  strategy: 'alternate';
  maxCodexWeeklyUsedPct: number;
  minFableWeeklyLeftPct: number;
  minClaudeWeeklyLeftPct?: number;
  minGeminiWeeklyLeftPct?: number;
  autoApplyTiers?: string[];
  excludeOrigins?: string[];
  lanePrimaryArms: Record<string, string>;
  abLanes: string[];
  defaultArm: string | null;
};
export type AbTestStatusSummary = {
  enabled: boolean;
  id: string;
  arms: string[];
  tiers: string[];
  strategy: 'alternate';
  lanePrimaryArms: Record<string, string>;
  abLanes: string[];
  defaultArm: string | null;
  counts: Record<string, number>;
  abCounts: Record<string, number>;
  totalLaunches: number;
  abLaunches: number;
  lastArm: string | null;
  nextArm: string | null;
  maxCodexWeeklyUsedPct: number;
  minFableWeeklyLeftPct: number;
  minClaudeWeeklyLeftPct?: number;
  minGeminiWeeklyLeftPct?: number;
  autoApplyTiers?: string[];
  excludeOrigins?: string[];
};
export type RepoLock = {
  id: string;
  enabled: boolean;
  matchRepos: string[];
  matchPathPrefixes: string[];
  allowedModels: string[];
  defaultModel: string | null;
  defaultEffort: string | null;
  denyProviders: string[];
  denyModelPatterns: string[];
  bypassAbExperiments: boolean;
  bypassScriptTier: boolean;
  deferWhenUnavailable: boolean;
  reason: string;
};
export type Policy = HealthLimits & {
  hookMode: 'shadow' | 'enforce' | 'off';
  jevEnabled: boolean;
  preferHeliumWorkers: boolean;
  heliumMinLeftPct: number;
  modelRedirects: Record<string, Redirect>;
  pausedModels: string[];
  modelConcurrencyCaps: Record<string, number>;
  localOffloadThreshold: number;
  autoOffloadEnabled: boolean;
  defaultPairedHost: string | null;
  pollIntervalSec: number;
  abTest: AbTestPolicy;
  abExperiments?: AbTestPolicy[];
  repoLocks?: RepoLock[];
  compute?: ComputePolicy;
  allowlistedOverrides: Record<string, (string | null)[]>;
};
export type Host = Partial<HealthLimits> & Partial<ComputeHostLimits> & {
  maxConcurrent: number;
  autoOffload?: boolean;
  opencodeAvailable?: boolean;
  expressReserveSlots?: number;
  repos?: Record<string, string>;
  retiredRepoIds?: string[];
};
export type Config = { policy: Policy; hosts: Record<string, Host>; automations: Record<string, { id: string }> };
export type Quota = {
  shortLeftPct: number | null;
  weeklyLeftPct: number | null;
  monthlyLeftPct: number | null;
  runwayPctPerDay: number;
  paceAheadPct?: number | null;
  paceMultiplier?: number;
  pollerDegraded?: boolean;
  pollerFailureKind?: string;
  pollerRateLimited?: boolean;
  syncedFromHost?: boolean;
  retryAtMs?: number | null;
  cachedQuotaAgeMs?: number | null;
  eligible: boolean;
  reason: string;
};
export type HostStatus = {
  active: number;
  maxConcurrent: number | null;
  available: boolean;
  activeBrowser?: number;
  activeLeases?: number;
  activeBotChats?: number;
  expressReserveSlots?: number;
  expressSlotsRemaining?: number;
  maxConcurrentBrowser?: number;
  healthReason?: 'host_low_disk' | 'host_low_memory' | 'host_high_swap' | null;
  healthWarning?: 'host_low_disk' | null;
  health?: {
    platform: string;
    freeDiskGib: number | null;
    swapUsedPct: number | null;
    swapUsedGib: number | null;
    memoryFreePct: number | null;
  } | null;
  compute?: HostCompute;
  quotas: Record<string, Quota>;
};
export type Decision = {
  timestamp: string;
  mode: string;
  tier: string | null;
  model: string | null;
  host: string;
  action: string;
  reason: string;
  jevLatencyMs: number | null;
  jevCostUsd: number | null;
};
export type ScorecardMetrics = {
  commits: number;
  cleanFirstPass: number;
  cleanFirstPassRatePct: number | null;
  qaChecked: number;
  qaClean: number;
  qaPassRatePct: number | null;
  lowFindings?: number;
  reworkCount: number;
  reworkRatePct: number | null;
  regressionCount: number;
  regressionRatePct: number | null;
  revertCount?: number;
  launches?: number;
  launchFailures?: number;
  launchReliabilityPct: number | null;
  confidence: 'insufficient' | 'directional' | 'confident';
  qualityScore: number | null;
  routingMultiplier: number;
  routingSignal: 'boost' | 'neutral' | 'caution' | 'insufficient_data';
};
export type ScorecardTierRow = ScorecardMetrics & { tier: string };
export type ScorecardModelRow = ScorecardMetrics & { tier: string; modelId: string; effort: string | null };
export type Scorecard = {
  version?: number;
  generatedAt: string;
  windowDays: number;
  minSamples: number;
  totalCommits: number;
  attributedCommits: number;
  totalQaPasses: number;
  qaCoveredCommits: number;
  byTier: ScorecardTierRow[];
  byModel: ScorecardModelRow[];
  models?: (ScorecardMetrics & { modelId: string })[];
};
export type Cooldown = {
  id: string;
  kind: 'pool' | 'model';
  target: string;
  reason: string;
  source: string;
  setAt: number;
  expiresAt: number;
};
export type Snapshot = {
  refreshedAt: number | null;
  hosts: Record<string, HostStatus>;
  decisions: Decision[];
  modelCounts: Record<string, number>;
  activeLeases?: number;
  cooldowns?: Cooldown[];
  recentOffloads?: { local: number; remote: number; autoOffloaded: number };
  scorecard?: Scorecard | null;
};
export type PanelState = {
  snapshot: Snapshot;
  policy: Policy;
  hosts: Record<string, Host>;
  hasOpenRouterKey: boolean;
  error: string | null;
};
export type Savings = {
  coverage: number | null;
  jev: { calls: number; costUsdTotal: number | null; latencyMsMedian: number | null };
  models: Record<string, number>;
  gaps: string[];
};

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: PanelState };
    'state.refresh': { output: PanelState };
    'policy.update': { input: Partial<Policy>; output: PanelState };
    'host.upsert': { input: { name: string; host: Host }; output: PanelState };
    'host.remove': { input: { name: string }; output: PanelState };
    'secret.setOpenRouterKey': { input: { key: string }; output: PanelState };
    'secret.clearOpenRouterKey': { output: PanelState };
    'savings.get': { output: Savings };
  }
  interface PluginPanelEvents {
    'state.changed': PanelState;
  }
}
