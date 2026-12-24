import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker';
import type { Config, PanelState, Policy, Savings, Scorecard, Snapshot } from './protocol';
import { OPUS_5_6 } from './core/catalog.mjs';
import { HEALTH_LIMITS, normalizeConfig, readConfig, saveConfig } from './core/config.mjs';
import { installBridge } from './core/bridge.mjs';
import { recordQuotaSignal } from './core/cooldowns.mjs';
import { handleLaunchHook } from './core/launch-hook.mjs';
import { matchRepoLock } from './core/repo-locks.mjs';
import { background, hasEnvironmentKey, openPanel } from './core/runtime.mjs';
import { readScorecardCache } from './core/scorecard.mjs';

let stop: (() => void) | undefined;
const keyName = 'openrouterApiKey';
const settingsFor = (policy: Policy) => ({
  hookMode: policy.hookMode,
  jevEnabled: policy.jevEnabled,
  maxConcurrentOpus: policy.modelConcurrencyCaps[OPUS_5_6] ?? 3,
  localOffloadThreshold: policy.localOffloadThreshold,
  autoOffloadEnabled: policy.autoOffloadEnabled,
  pollIntervalSec: policy.pollIntervalSec
});

function applySetting(policy: Policy, key: string, value: JsonValue) {
  if (key === 'maxConcurrentOpus')
    policy.modelConcurrencyCaps = { ...policy.modelConcurrencyCaps, [OPUS_5_6]: Number(value) };
  else if (Object.hasOwn(settingsFor(policy), key)) Object.assign(policy, { [key]: value });
}

function pill(snapshot: Snapshot, mode: string) {
  const hosts = Object.values(snapshot.hosts);
  const remaining = hosts.flatMap((host) =>
    Object.entries(host.quotas).filter(([pool]) => pool !== 'opencode_free').flatMap(([, quota]) =>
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
    id?: string;
    name?: string | null;
    hostId: string | null;
    path: string;
    branch: string | null;
    project?: string | null;
    projectId?: string | null;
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
      if (!sample) {
        const live = await background('snapshot', config);
        const scorecard = readScorecardCache() as Scorecard | null;
        snapshot = scorecard ? { ...live, scorecard } : live;
      }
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
    orca.events.on('agent.status.changed', (event) => {
      if (sample) return;
      setTimeout(() => {
        try {
          if (recordQuotaSignal(event)) queueRefresh();
        } catch {
          orca.log('Cooldown not recorded');
        }
      }, 0);
    })
  );
  subscriptions.push(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const workspaceHost = event.workspaceId ? workspaces.get(event.workspaceId) : undefined;
      const hookEvent = event as typeof event & {
        repo?: string;
        repoId?: string;
        repoName?: string;
        project?: string;
        projectPath?: string;
        workload?: string;
        needsBlender?: boolean;
        workspacePath?: string;
        worktreePath?: string;
        cwd?: string;
      };
      const matchedLock = !workspaceHost
        ? matchRepoLock(config.policy, {
            repo: hookEvent.repo,
            repoId: hookEvent.repoId,
            repoName: hookEvent.repoName,
            project: hookEvent.project,
            projectPath: hookEvent.projectPath,
            worktree: hookEvent.workspaceId,
            worktreePath: hookEvent.worktreePath ?? hookEvent.workspacePath,
            cwd: hookEvent.cwd ?? hookEvent.workspacePath
          })
        : null;
      if (!workspaceHost && !matchedLock) return;
      const output = handleLaunchHook({ event, snapshot, policy: config.policy, workspaceHost }, { record: !sample });
      if ('row' in output && output.row) {
        snapshot = { ...snapshot, decisions: [output.row, ...snapshot.decisions].slice(0, 40) };
        setTimeout(publish, 0);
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
