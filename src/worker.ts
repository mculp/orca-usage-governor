import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker';
import type { Config, Decision, PanelState, Policy, Savings, Snapshot } from './protocol';
import { FABLE } from './core/catalog.mjs';
import { HEALTH_LIMITS, normalizeConfig, readConfig, runtimePaths, saveConfig } from './core/config.mjs';
import { installBridge } from './core/bridge.mjs';
import { appendTelemetry } from './core/launcher.mjs';
import { evaluateLaunchHook } from './core/launch-hook.mjs';
import { handleHashes, workspaceRepoId } from './core/fleet.mjs';
import { isLinkedWorktree, writeLaunchBinding } from './core/launch-provenance.mjs';
import { background, hasEnvironmentKey, openPanel } from './core/runtime.mjs';
import { generateDecisionId } from './provenance.js';

let stop: (() => void) | undefined;
const keyName = 'openrouterApiKey';
const settingsFor = (policy: Policy) => ({
  hookMode: policy.hookMode,
  jevEnabled: policy.jevEnabled,
  maxConcurrentFable: policy.modelConcurrencyCaps[FABLE] ?? 1,
  localOffloadThreshold: policy.localOffloadThreshold,
  autoOffloadEnabled: policy.autoOffloadEnabled,
  pollIntervalSec: policy.pollIntervalSec
});

function applySetting(policy: Policy, key: string, value: JsonValue) {
  if (key === 'maxConcurrentFable')
    policy.modelConcurrencyCaps = { ...policy.modelConcurrencyCaps, [FABLE]: Number(value) };
  else if (Object.hasOwn(settingsFor(policy), key)) Object.assign(policy, { [key]: value });
}

function pill(snapshot: Snapshot, mode: string) {
  const hosts = Object.values(snapshot.hosts);
  const remaining = hosts.flatMap((host) =>
    Object.values(host.quotas).flatMap((quota) =>
      [quota.shortLeftPct, quota.weeklyLeftPct, quota.monthlyLeftPct].filter((n): n is number => n !== null)
    )
  );
  const tightest = remaining.length ? Math.floor(Math.min(...remaining)) : null;
  const active = hosts.reduce((n, row) => n + row.active, 0);
  const text =
    (tightest === null ? '—' : tightest + '%') + ' · ' + active + ' active · ' + mode[0].toUpperCase() + mode.slice(1);
  return {
    id: 'governor-pill',
    text,
    tone: tightest !== null && tightest <= 10 ? ('warning' as const) : ('neutral' as const),
    tooltip: 'Lowest remaining quota · active sessions · launch hook mode'
  };
}

export default async function activate(orca: OrcaWorkerApi) {
  const subscriptions: Disposable[] = [];
  let disposed = false;
  let timer: ReturnType<typeof setInterval>;
  let debounce: ReturnType<typeof setTimeout>;
  let bridge: (() => void) | undefined;
  let refreshing: Promise<PanelState> | undefined;
  let workspaces = new Map<string, {
    hostId: string | null; path: string; branch: string | null; projectId?: string | null;
  }>();
  const [stored, settings, preview, key] = await Promise.all([
    orca.storage.get('config'),
    orca.settings.get(),
    orca.storage.get('preview'),
    orca.secrets.get(keyName).catch(() => null)
  ]);
  // Offline panel checks provide a snapshot and never read or mutate live state.
  const sample = preview as { snapshot: Snapshot; savings: Savings } | null;
  const storedConfig = normalizeConfig(stored ?? {}, { migrate: true }) as Config;
  const baseline = settingsFor(storedConfig.policy);
  let config = sample ? storedConfig : (readConfig(undefined, storedConfig) as Config);
  for (const [name, value] of Object.entries(settings)) {
    if (value !== baseline[name as keyof typeof baseline]) applySetting(config.policy, name, value);
  }
  let snapshot: Snapshot = sample?.snapshot ?? { refreshedAt: null, hosts: {}, decisions: [], modelCounts: {} };
  let hasOpenRouterKey = Boolean(key || (!sample && hasEnvironmentKey()));
  let error: string | null = null;
  const state = (): PanelState => ({ policy: config.policy, hosts: config.hosts, snapshot, hasOpenRouterKey, error });
  const publish = () => {
    if (disposed) return;
    orca.panels.post('state.changed', state());
    void orca.host
      .call('statusBar.update', pill(snapshot, config.policy.hookMode))
      .catch(() => orca.log('Status bar unavailable'));
  };
  const warn = () => {
    error = 'Refresh failed. Check the configuration and Orca connection.';
    publish();
  };
  const schedule = () => {
    clearInterval(timer);
    if (!sample && !disposed)
      timer = setInterval(() => {
        void refresh();
      }, config.policy.pollIntervalSec * 1000);
  };
  const persist = async (next: Config, writeFile = true) => {
    const normalized = normalizeConfig(next) as Config;
    if (!sample && writeFile) saveConfig(normalized);
    config = normalized;
    await orca.storage.set('config', config);
    const current = await orca.settings.get();
    for (const [name, value] of Object.entries(settingsFor(config.policy))) {
      if (current[name] !== value) await orca.settings.set(name, value);
    }
    schedule();
    publish();
    return state();
  };
  async function load() {
    try {
      if (!sample) {
        const latest = readConfig(undefined, config) as Config;
        if (JSON.stringify(latest) !== JSON.stringify(config)) await persist(latest, false);
      }
      const list = await orca.host.call('workspace.list').catch(() => null);
      workspaces = new Map((list?.workspaces ?? []).map((row) => [row.id, row]));
      if (!sample) snapshot = await background('snapshot', config);
      error = null;
      publish();
    } catch {
      warn();
    }
    return state();
  }
  function refresh() {
    refreshing ??= load().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }
  const queueRefresh = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      void refresh();
    }, 350);
  };

  stop = () => {
    disposed = true;
    clearInterval(timer);
    clearTimeout(debounce);
    bridge?.();
    for (const subscription of subscriptions) subscription.dispose();
  };
  if (!sample) {
    bridge = await installBridge(
      new URL('./mcp/server.mjs', import.meta.url),
      () => orca.secrets.get(keyName),
      () => config.policy.jevEnabled
    );
  }
  await persist(config);
  subscriptions.push(
    orca.settings.onDidChange(({ key }) => {
      void orca.settings
        .get(key)
        .then(async (value) => {
          const expected = settingsFor(config.policy);
          if (value === undefined || expected[key as keyof typeof expected] === value || disposed) return;
          const policy = { ...config.policy };
          applySetting(policy, key, value);
          await persist({ ...config, policy });
        })
        .catch(warn);
    })
  );
  for (const event of ['agent.status.changed', 'workspace.created', 'workspace.removed'] as const) {
    subscriptions.push(orca.events.on(event, queueRefresh));
  }
  subscriptions.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const workspaceHost = event.workspaceId ? workspaces.get(event.workspaceId) : undefined;
      if (!workspaceHost) return;
      const output = evaluateLaunchHook({ event, snapshot, policy: config.policy, workspaceHost });
      if (!('decision' in output || 'shadowDecision' in output)) return;
      const decision = output.shadowDecision ?? output.decision;
      if (decision) {
        const decisionId = generateDecisionId();
        const row: Decision = {
          timestamp: new Date().toISOString(),
          mode: 'hook',
          host: 'local',
          action: decision.action,
          reason: decision.reason,
          model: decision.selected?.id ?? null,
          tier: null,
          jevLatencyMs: null,
          jevCostUsd: null
        };
        try {
        if (!sample && event.env?.ORCA_GOVERNOR_ACTIVE !== '1') {
          writeLaunchBinding(
            { ...(output.launchDecision ?? decision), decisionId, origin: 'hook', reasonText: decision.action === 'rewrite' ? `Redirected by Usage Governor launch hook from ${decision.redirectFrom ?? 'the requested model'} to ${decision.selected?.id ?? 'the selected model'} per active policy redirect.` : decision.action === 'deny' ? `Denied by Usage Governor launch hook: ${decision.reason}.` : 'Allowed by Usage Governor launch hook (healthy host, quota available, within concurrency limits).' },
            {
              dispatchId: event.env.ORCA_DISPATCH_ID,
              sessionId: event.env.ORCA_AGENT_SESSION_ID,
              terminalHandle: event.env.ORCA_TERMINAL_HANDLE ?? event.terminalId,
              worktreePath: workspaceHost.path,
              isIsolatedWorktree: event.workspaceKind === 'worktree' && isLinkedWorktree(workspaceHost.path),
              repoId: workspaceHost.projectId ?? workspaceRepoId(event.workspaceId),
              branch: workspaceHost.branch
            }
          );
        }
        } catch {}
        snapshot = { ...snapshot, decisions: [row, ...snapshot.decisions].slice(0, 40) };
        setTimeout(() => {
          if (!sample) {
            try {
            appendTelemetry(runtimePaths().logFile, {
                ...row,
                ...decision,
                decisionId,
                origin: 'hook',
                repoHash: handleHashes(workspaceRepoId(event.workspaceId))[0],
                selected: decision.selected,
                launchExecuted: false
              });
          } catch {}
          }
          publish();
        }, 0);
      }
      if (output.action === 'deny' && output.reason) return { deny: output.reason };
      if (output.action === 'rewrite' && output.command) return next({ ...event, command: output.command });
    })
  );
  subscriptions.push(
    orca.commands.register('governor.open', async () => {
      if (sample) return;
      try {
        await openPanel();
      } catch {
        await orca.host.call('notifications.show', {
          title: 'Usage Governor',
          body: 'Open Usage Governor in the right sidebar.'
        });
      }
    })
  );
  subscriptions.push(
    orca.commands.register('governor.refresh', async () => {
      await refresh();
    })
  );
  subscriptions.push(orca.panels.handle('state.get', state));
  subscriptions.push(orca.panels.handle('state.refresh', refresh));
  subscriptions.push(
    orca.panels.handle('policy.update', async (patch) => {
      const result = await persist({ ...config, policy: { ...config.policy, ...patch } });
      if (Object.keys(patch).some((key) => Object.hasOwn(HEALTH_LIMITS, key))) queueRefresh();
      return result;
    })
  );
  subscriptions.push(
    orca.panels.handle('host.upsert', async ({ name, host }) => {
      const result = await persist({
        ...config,
        hosts: { ...config.hosts, [name]: { ...config.hosts[name], ...host } }
      });
      queueRefresh();
      return result;
    })
  );
  subscriptions.push(
    orca.panels.handle('host.remove', async ({ name }) => {
      const hosts = { ...config.hosts };
      delete hosts[name];
      const policy = { ...config.policy };
      if (name === policy.defaultPairedHost) policy.defaultPairedHost = null;
      const result = await persist({ ...config, policy, hosts });
      queueRefresh();
      return result;
    })
  );
  subscriptions.push(
    orca.panels.handle('secret.setOpenRouterKey', async ({ key }) => {
      if (typeof key !== 'string' || !key.trim() || key.length > 1024) throw new Error('Invalid key');
      await orca.secrets.set(keyName, key.trim());
      hasOpenRouterKey = true;
      publish();
      return state();
    })
  );
  subscriptions.push(
    orca.panels.handle('secret.clearOpenRouterKey', async () => {
      await orca.secrets.delete(keyName);
      hasOpenRouterKey = !sample && hasEnvironmentKey();
      publish();
      return state();
    })
  );
  subscriptions.push(
    orca.panels.handle('savings.get', async () => {
      if (sample) return sample.savings;
      const { coverage, jev, models, gaps } = await background('savings', config);
      return { coverage, jev, models, gaps };
    })
  );
  if (sample) await refresh();
  else void refresh();
}

export async function deactivate() {
  stop?.();
  stop = undefined;
}
