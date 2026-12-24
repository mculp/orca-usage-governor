import {
  atom,
  Badge,
  Button,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca';
import type { Host, HostStatus, PanelState, Policy, Quota, Savings, Scorecard } from './protocol';

const state = atom<PanelState | null>(null);
const tab = atom('overview');
const error = atom('');
const busy = atom(false);
const savings = atom<Savings | null>(null);
const source = atom('claude/claude-opus-5-6');
const target = atom('claude/claude-sonnet-5-6');
const cap = atom('1');
const alias = atom('');
const slots = atom('3');
const offload = atom(true);
const secret = atom('');
const healthFields = [
  ['minFreeDiskGib', 'Free disk block floor (GiB)'],
  ['warnFreeDiskGib', 'Free disk warning floor (GiB)'],
  ['minMemoryFreePct', 'macOS free memory floor (%)'],
  ['maxSwapUsedGib', 'macOS swap limit (GiB)'],
  ['maxConcurrentBrowser', 'Maximum browser sessions']
] as const;
const healthDraft = atom<Partial<Record<(typeof healthFields)[number][0], string>>>({});
const fable = 'claude/claude-fable-5-2';
const astra = 'codex/gpt-6.3-astra';
const opus = 'claude/claude-opus-5-6';

async function perform(operation: () => Promise<PanelState>) {
  set(error, '');
  set(busy, true);
  try {
    set(state, await operation());
  } catch {
    set(error, 'Could not apply this change. Check the values and try again.');
  } finally {
    set(busy, false);
  }
}
const change = (patch: Partial<Policy>) => perform(() => plugin.request('policy.update', patch));
const refresh = () => perform(() => plugin.request('state.refresh', undefined, { timeoutMs: 120000 }));
async function measure() {
  set(error, '');
  set(busy, true);
  try {
    set(savings, await plugin.request('savings.get', undefined, { timeoutMs: 120000 }));
  } catch {
    set(error, 'Could not read the usage report.');
  } finally {
    set(busy, false);
  }
}
export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('state.changed', (value) => set(state, value)));
  void perform(() => plugin.request('state.get'));
}

function quotaRow(name: string, quota: Quota | undefined) {
  const values = [
    quota?.shortLeftPct == null ? '' : '5h ' + Math.floor(quota.shortLeftPct) + '%',
    quota?.weeklyLeftPct == null ? '' : 'week ' + Math.floor(quota.weeklyLeftPct) + '%',
    quota?.monthlyLeftPct == null ? '' : 'month ' + Math.floor(quota.monthlyLeftPct) + '%'
  ].filter(Boolean);
  return (
    <Stack gap="xs" key={name}>
      <Row justify="between" wrap>
        <Text weight="medium">{name}</Text>
        <Text size="sm" tone={quota?.eligible ? 'neutral' : 'warning'}>
          {values.join(' · ') || 'Unavailable'}
        </Text>
      </Row>
      {values.length > 0 && (!quota?.eligible || (quota?.paceMultiplier != null && quota.paceMultiplier < 1)) && (
        <Text size="xs" muted>
          {quota?.reason}
        </Text>
      )}
    </Stack>
  );
}

const healthReasons = {
  host_low_disk: 'Low disk space',
  host_low_memory: 'Low free memory',
  host_high_swap: 'High swap usage'
};

function hostHealth({ health, healthReason, healthWarning, activeBrowser, maxConcurrentBrowser }: HostStatus) {
  const swap = [
    health?.swapUsedGib == null ? '' : health.swapUsedGib.toFixed(1) + ' GiB',
    health?.swapUsedPct == null ? '' : health.swapUsedPct + '%'
  ]
    .filter(Boolean)
    .join(' · ');
  const browser =
    activeBrowser == null ? '' : activeBrowser + (maxConcurrentBrowser == null ? '' : ' / ' + maxConcurrentBrowser);
  const metrics = [
    ['Free disk', health?.freeDiskGib == null ? '' : health.freeDiskGib + ' GiB'],
    ['Free memory', health?.memoryFreePct == null ? '' : health.memoryFreePct + '%'],
    ['Swap used', swap],
    ['Browser slots', browser]
  ];
  return (
    <Stack gap="xs">
      {(healthReason || healthWarning) && (
        <Row wrap>
          {healthReason && <Badge tone="danger">{'Blocked · ' + healthReasons[healthReason]}</Badge>}
          {healthWarning && <Badge tone="warning">Low disk space</Badge>}
        </Row>
      )}
      {metrics.map(([label, value]) => (
        <Row key={label} justify="between" wrap>
          <Text size="sm">{label}</Text>
          <Text size="sm" muted={!value}>
            {value || 'Unavailable'}
          </Text>
        </Row>
      ))}
    </Stack>
  );
}

function fmtScorePct(value: number | null | undefined) {
  return value == null ? '—' : value.toFixed(1) + '%';
}

function signalTone(signal: string) {
  if (signal === 'boost') return 'accent' as const;
  if (signal === 'caution') return 'warning' as const;
  return 'neutral' as const;
}

function modelOutcomes(scorecard: Scorecard | null | undefined) {
  if (!scorecard || (!scorecard.byTier.length && !scorecard.byModel.length)) return null;
  const rows = scorecard.byModel.length ? scorecard.byModel : scorecard.byTier;
  return (
    <Card>
      <Stack gap="sm">
        <Heading level={3}>Model Outcomes</Heading>
        <Text size="xs" muted>
          {`${scorecard.windowDays}d · ${scorecard.attributedCommits} attributed commits · ${scorecard.totalQaPasses} QA passes`}
        </Text>
        {scorecard.byTier.length > 0 && (
          <Stack gap="xs">
            {scorecard.byTier.map((row) => (
              <Row key={'tier-' + row.tier} justify="between" wrap>
                <Text size="sm" weight="medium">
                  {row.tier}
                </Text>
                <Text size="xs" muted>
                  {`Clean ${fmtScorePct(row.cleanFirstPassRatePct)} · QA ${fmtScorePct(row.qaPassRatePct)} · n=${row.commits}`}
                </Text>
              </Row>
            ))}
          </Stack>
        )}
        {scorecard.byModel.length > 0 && (
          <>
            <Separator />
            <Stack gap="xs">
              {rows.map((row) => {
                const label = 'modelId' in row ? (row.effort ? `${row.modelId}:${row.effort}` : row.modelId) : row.tier;
                const key = 'modelId' in row ? `${row.tier}-${row.modelId}-${row.effort ?? ''}` : row.tier;
                return (
                  <Stack key={key} gap="xs">
                    <Row justify="between" wrap>
                      <Text size="sm" weight="medium">
                        {label}
                      </Text>
                      <Badge tone={signalTone(row.routingSignal)}>{row.routingSignal.replace('_', ' ')}</Badge>
                    </Row>
                    <Text size="xs" muted>
                      {`Clean ${fmtScorePct(row.cleanFirstPassRatePct)} · QA ${fmtScorePct(row.qaPassRatePct)} · Rework ${fmtScorePct(row.reworkRatePct)} · n=${row.commits}`}
                    </Text>
                  </Stack>
                );
              })}
            </Stack>
          </>
        )}
      </Stack>
    </Card>
  );
}

const computeReasons: Record<string, string> = {
  heavy_low_memory: 'Low free memory',
  heavy_high_swap_pct: 'High swap usage',
  heavy_high_swap_gib: 'High swap usage',
  heavy_low_disk: 'Low disk space',
  heavy_health_unknown: 'Health unknown'
};

function computeSection(hosts: Record<string, HostStatus>) {
  const rows = Object.entries(hosts).flatMap(([name, { available, compute }]) =>
    compute ? [{ name, available, compute }] : []
  );
  if (!rows.length) return null;
  return (
    <Card title="Compute">
      <Stack gap="sm">
        {rows.map(({ name, available, compute }) => {
          const full = compute.activeHeavy >= compute.maxConcurrentHeavyCompute;
          const status = !available ? 'Offline'
            : !compute.heavyHealthOk ? (computeReasons[compute.heavyHealthReason ?? ''] ?? 'Unavailable')
              : full ? 'Full' : 'Ready';
          return (
            <Stack key={name} gap="xs">
              <Row justify="between" wrap>
                <Text weight="medium">{(name === 'local' ? 'Local' : name) + ' · ' + compute.role}</Text>
                <Badge tone={status === 'Ready' ? 'accent' : 'warning'}>{status}</Badge>
              </Row>
              <Text size="xs" muted>
                {`Heavy ${compute.activeHeavy} / ${compute.maxConcurrentHeavyCompute} · Blender ${compute.activeBlender} / ${compute.maxConcurrentBlender} · ` +
                  (compute.blender.available ? 'Blender ' + (compute.blender.version ?? 'installed') : 'No Blender found')}
              </Text>
            </Stack>
          );
        })}
      </Stack>
    </Card>
  );
}

function overview(data: PanelState) {
  const { hosts, refreshedAt, activeLeases, recentOffloads, scorecard } = data.snapshot;
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Stack gap="xs">
          <Text weight="semibold">Quota remaining</Text>
          {refreshedAt && <RelativeTime at={refreshedAt} />}
        </Stack>
        <Button variant="outline" icon="refresh" disabled={read(busy)} onPress={refresh}>
          Refresh
        </Button>
      </Row>
      {activeLeases !== undefined && recentOffloads && (
        <Text muted size="sm">
          {activeLeases} active leases · Recent launches: {recentOffloads.local} local, {recentOffloads.remote} remote
        </Text>
      )}
      {!Object.keys(hosts).length && <Spinner label="Reading quotas" />}
      {Object.entries(hosts).map(([name, host]) => (
        <Card key={name}>
          <Stack gap="sm">
            <Row justify="between" wrap>
              <Heading level={3}>{name === 'local' ? 'Local' : name}</Heading>
              <Badge
                tone={
                  !host.available || (host.maxConcurrent != null && host.active >= host.maxConcurrent)
                    ? 'warning'
                    : 'accent'
                }
              >
                {host.available
                  ? host.active + (host.maxConcurrent == null ? '' : ' / ' + host.maxConcurrent) + ' active'
                  : 'Offline'}
              </Badge>
            </Row>
            {hostHealth(host)}
            <Separator />
            {quotaRow('Claude', host.quotas.claude)}
            {quotaRow('Fable (retired)', host.quotas.fable)}
            {quotaRow('Codex', host.quotas.codex)}
            {quotaRow('Gemini', host.quotas.gemini)}
            {quotaRow('Antigravity 3P', host.quotas['3p'])}
            {quotaRow('Cursor', host.quotas.cursor)}
            <Row justify="between" wrap>
              <Text weight="medium">OpenCode DeepSeek Free</Text>
              <Text size="sm" tone={host.quotas.opencode_free?.eligible ? 'neutral' : 'warning'}>
                {host.quotas.opencode_free?.eligible ? '$0 · zero retention' : 'Unavailable'}
              </Text>
            </Row>
          </Stack>
        </Card>
      ))}
      {computeSection(hosts)}
      {modelOutcomes(scorecard)}
      <Text muted size="xs">
        {data.policy.hookMode === 'shadow'
          ? 'Shadow records proposed changes. Launches continue unchanged.'
          : data.policy.hookMode === 'off'
            ? 'The launch hook is off.'
            : 'Enforce applies local redirects, pauses and limits.'}
      </Text>
    </Stack>
  );
}

function modelRules(policy: Policy) {
  const { modelRedirects, modelConcurrencyCaps, pausedModels } = policy;
  const from = read(source);
  const to = read(target);
  const options = Object.keys(policy.allowlistedOverrides).map((value) => ({ value, label: value }));
  const remove = (id: string) => {
    const rules = { ...modelRedirects };
    delete rules[id];
    return change({ modelRedirects: rules });
  };
  const saveCap = (clear: boolean) => {
    const limits = { ...modelConcurrencyCaps };
    if (clear) delete limits[from];
    else limits[from] = Number(read(cap));
    return change({ modelConcurrencyCaps: limits });
  };
  return (
    <Card title="Model policy">
      <Stack gap="sm">
        <Text muted size="xs">
          Heavy: Opus 5.6 max and GPT-6.3 Astra max. Standard and parallel: Sonnet 5.6, Neon and Helium. Fable 5.2 is retired.
        </Text>
        <Switch
          label="Prefer Helium for workers"
          checked={policy.preferHeliumWorkers}
          onChange={(checked) => change({ preferHeliumWorkers: checked })}
        />
        <Select
          label="Helium min Gemini quota (%)"
          value={String(policy.heliumMinLeftPct)}
          options={[...new Set([0, 5, 10, 15, 20, 25, 30, 40, 50, policy.heliumMinLeftPct])]
            .sort((a, b) => a - b)
            .map((value) => ({ value: String(value), label: value + '%' }))}
          onChange={(value) => change({ heliumMinLeftPct: Number(value) })}
        />
        <Row justify="between" wrap>
          <Text size="sm">A/B experiment</Text>
          <Badge tone={policy.abTest?.enabled ? 'accent' : 'neutral'}>
            {policy.abTest?.enabled ? `Active · ${policy.abTest.id}` : 'Off'}
          </Badge>
        </Row>
        <Switch
          label="Redirect Fable → Opus 5.6"
          checked={modelRedirects[fable]?.target === opus}
          onChange={(checked) =>
            checked
              ? change({ modelRedirects: { ...modelRedirects, [fable]: { target: opus, effort: 'max', reason: 'fable_5_2_retired_use_opus_5_6' } } })
              : remove(fable)
          }
        />
        {Object.entries(modelRedirects).map(([id, rule]) => (
          <Stack key={id} gap="xs">
            <Text size="sm">
              {id} → {rule.target}
            </Text>
            <Button variant="ghost" size="xs" onPress={() => remove(id)}>
              Remove redirect
            </Button>
          </Stack>
        ))}
        {Object.entries(modelConcurrencyCaps).map(([id, limit]) => (
          <Row key={id} justify="between" wrap>
            <Text size="sm">{id}</Text>
            <Badge>{'Limit ' + limit}</Badge>
          </Row>
        ))}
        {pausedModels.map((id) => (
          <Text key={id} tone="warning">
            {id} paused
          </Text>
        ))}
        <Collapsible title="Edit model rules">
          <Stack gap="sm">
            <Select
              label="Model"
              value={from}
              options={options}
              onChange={(value) => {
                set(source, value);
                set(cap, String(modelConcurrencyCaps[value] ?? 1));
              }}
            />
            <Switch
              label="Pause model"
              checked={pausedModels.includes(from)}
              onChange={(value) =>
                change({ pausedModels: value ? [...pausedModels, from] : pausedModels.filter((id) => id !== from) })
              }
            />
            <Input label="Concurrent sessions" value={read(cap)} onChange={(value) => set(cap, value)} maxLength={4} />
            <Row wrap>
              <Button onPress={() => saveCap(false)} disabled={!/^\d+$/.test(read(cap))}>
                Set limit
              </Button>
              <Button
                variant="outline"
                disabled={from === opus || from === astra || modelConcurrencyCaps[from] == null}
                onPress={() => saveCap(true)}
              >
                Clear limit
              </Button>
            </Row>
            <Select label="Redirect to" value={to} options={options} onChange={(value) => set(target, value)} />
            <Button
              disabled={from === to}
              onPress={() => change({ modelRedirects: { ...modelRedirects, [from]: { target: to } } })}
            >
              Save redirect
            </Button>
            <Text muted size="xs">
              Only same-provider redirects can rewrite a local shell command.
            </Text>
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  );
}

function hostRules({ policy, hosts }: PanelState) {
  const names = Object.keys(hosts).filter((name) => name !== 'local');
  const edit = (name: string, host: Host) => {
    set(alias, name);
    set(slots, String(host.maxConcurrent));
    set(offload, Boolean(host.autoOffload));
  };
  const name = read(alias).trim();
  return (
    <Card title="Paired hosts">
      <Stack gap="sm">
        <Switch
          label="Automatic offload"
          checked={policy.autoOffloadEnabled}
          onChange={(value) => change({ autoOffloadEnabled: value })}
        />
        <Select
          label="Local sessions before offload"
          value={String(policy.localOffloadThreshold)}
          options={Array.from({ length: 20 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
          onChange={(value) => change({ localOffloadThreshold: Number(value) })}
        />
        {names.length > 0 && (
          <Select
            label="Preferred host"
            value={policy.defaultPairedHost ?? 'local'}
            options={[
              { label: 'First enabled host', value: 'local' },
              ...names.map((value) => ({ value, label: value }))
            ]}
            onChange={(value) => change({ defaultPairedHost: value === 'local' ? null : value })}
          />
        )}
        {names.map((id) => (
          <Stack key={id} gap="xs">
            <Text weight="medium">
              {id} · {hosts[id].maxConcurrent} slots
            </Text>
            <Row wrap>
              <Button variant="outline" size="sm" onPress={() => edit(id, hosts[id])}>
                Edit
              </Button>
              <Button
                variant="ghost"
                size="sm"
                tone="danger"
                onPress={() => perform(() => plugin.request('host.remove', { name: id }))}
              >
                Remove
              </Button>
            </Row>
          </Stack>
        ))}
        <Separator />
        <Input
          label="Host alias"
          placeholder="paired-host"
          value={read(alias)}
          onChange={(value) => set(alias, value)}
        />
        <Input label="Maximum sessions" value={read(slots)} onChange={(value) => set(slots, value)} maxLength={4} />
        <Switch label="Allow offload to this host" checked={read(offload)} onChange={(value) => set(offload, value)} />
        <Button
          disabled={!name || name === 'local' || !/^\d+$/.test(read(slots))}
          onPress={() =>
            perform(() =>
              plugin.request('host.upsert', {
                name,
                host: { maxConcurrent: Number(read(slots)), autoOffload: read(offload) }
              })
            )
          }
        >
          Save host
        </Button>
      </Stack>
    </Card>
  );
}

function healthRules(policy: Policy) {
  const draft = read(healthDraft);
  const edits = healthFields.flatMap(([key]) => {
    const value = draft[key]?.trim();
    return value === undefined ? [] : [{ key, value }];
  });
  const valid = edits.every(({ key, value }) => {
    if (key === 'maxSwapUsedGib' && value === '') return true;
    if (key === 'maxConcurrentBrowser') return /^\d+$/.test(value);
    return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value);
  });
  return (
    <Card title="Host health and browser limits">
      <Stack gap="sm">
        <Text size="sm" muted>
          Defaults apply to all hosts unless overridden. Clear the macOS swap limit to disable it.
        </Text>
        {healthFields.map(([key, label]) => (
          <Input
            key={key}
            label={label}
            value={draft[key] ?? String(policy[key] ?? '')}
            disabled={read(busy)}
            onChange={(value) => set(healthDraft, { ...read(healthDraft), [key]: value })}
          />
        ))}
        <Button
          disabled={read(busy) || !edits.length || !valid}
          onPress={() =>
            perform(async () => {
              const patch = Object.fromEntries(
                edits.map(({ key, value }) => [key, value === '' ? null : Number(value)])
              );
              const result = await plugin.request('policy.update', patch);
              set(healthDraft, {});
              return result;
            })
          }
        >
          Save health limits
        </Button>
      </Stack>
    </Card>
  );
}

function policyTab(data: PanelState) {
  const { policy } = data;
  return (
    <Stack gap="md">
      <Select
        label="Launch hook"
        value={policy.hookMode}
        options={[
          { label: 'Shadow', value: 'shadow' },
          { label: 'Enforce', value: 'enforce' },
          { label: 'Off', value: 'off' }
        ]}
        onChange={(value) => change({ hookMode: value as Policy['hookMode'] })}
      />
      {modelRules(policy)}
      {healthRules(policy)}
      {hostRules(data)}
      <Card title="Jev classification">
        <Stack gap="sm">
          <Switch label="Use Jev" checked={policy.jevEnabled} onChange={(value) => change({ jevEnabled: value })} />
          <Text size="sm">{data.hasOpenRouterKey ? 'OpenRouter key available' : 'No key · local classification'}</Text>
          <Input type="password" label="OpenRouter key" value={read(secret)} onChange={(value) => set(secret, value)} />
          <Row wrap>
            <Button
              disabled={!read(secret).trim()}
              onPress={() => {
                const key = read(secret);
                set(secret, '');
                return perform(() => plugin.request('secret.setOpenRouterKey', { key }));
              }}
            >
              Save key
            </Button>
            <Button
              variant="outline"
              disabled={!data.hasOpenRouterKey}
              onPress={() => perform(() => plugin.request('secret.clearOpenRouterKey'))}
            >
              Clear saved key
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  );
}

function decisions(data: PanelState) {
  if (!data.snapshot.decisions.length)
    return <EmptyState title="No decisions yet" description="Local hook and governed routing decisions appear here." />;
  return (
    <Stack gap="sm">
      {data.snapshot.decisions.map((row, index) => (
        <Card key={row.timestamp + index}>
          <Stack gap="xs">
            <Row justify="between" wrap>
              <Badge tone={row.action === 'deny' ? 'danger' : 'accent'}>{row.action}</Badge>
              <RelativeTime at={Date.parse(row.timestamp)} />
            </Row>
            <Text weight="medium">{row.model ?? 'No model selected'}</Text>
            <Text muted size="sm">
              {[row.mode, row.tier, row.host].filter(Boolean).join(' · ')}
            </Text>
            <Text size="sm">{row.reason?.replaceAll('_', ' ')}</Text>
            {row.jevLatencyMs != null && (
              <Text size="xs" muted>
                Jev · {row.jevLatencyMs} ms ·{' '}
                {row.jevCostUsd == null ? 'Cost unknown' : '$' + row.jevCostUsd.toFixed(6)}
              </Text>
            )}
          </Stack>
        </Card>
      ))}
    </Stack>
  );
}

function savingsTab() {
  const report = read(savings);
  if (!report)
    return (
      <Button onPress={measure} disabled={read(busy)}>
        {read(busy) ? 'Measuring…' : 'Measure usage'}
      </Button>
    );
  const { jev, coverage, models } = report;
  return (
    <Stack gap="md">
      <Card title="Governed production coverage">
        <Heading>{coverage == null ? 'No baseline yet' : coverage.toFixed(1) + '%'}</Heading>
        <Text muted size="xs">
          Share of observed production dispatches since the first confirmed launch.
        </Text>
      </Card>
      <Card title="Jev · live calls">
        <Text>
          {jev.calls} calls · {jev.costUsdTotal == null ? 'Cost unknown' : '$' + jev.costUsdTotal.toFixed(6)}
        </Text>
        <Text>{jev.latencyMsMedian == null ? 'No latency recorded' : jev.latencyMsMedian + ' ms median'}</Text>
      </Card>
      <Card title="Completed tasks">
        {!Object.keys(models).length && <Text muted>No completed tasks yet</Text>}
        {Object.entries(models).map(([id, count]) => (
          <Row key={id} justify="between" wrap>
            <Text>{id}</Text>
            <Badge>{count}</Badge>
          </Row>
        ))}
      </Card>
      <Button variant="outline" onPress={measure} disabled={read(busy)}>
        Recalculate
      </Button>
    </Stack>
  );
}

export default function Panel() {
  const data = read(state);
  if (!data) return read(error) ? <Button onPress={refresh}>Retry</Button> : <Spinner label="Loading governor" />;
  const current = read(tab);
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Usage Governor</Heading>
        <Badge tone={data.policy.hookMode === 'enforce' ? 'warning' : 'neutral'}>{data.policy.hookMode}</Badge>
      </Row>
      {(read(error) || data.error) && <Text tone="danger">{read(error) || data.error}</Text>}
      <Tabs
        label="Governor"
        value={current}
        onChange={(value) => {
          set(tab, value);
          if (value === 'savings') void measure();
        }}
      >
        <Tab value="overview" label="Overview">
          {current === 'overview' && overview(data)}
        </Tab>
        <Tab value="policy" label="Policy">
          {current === 'policy' && policyTab(data)}
        </Tab>
        <Tab value="decisions" label="Decisions">
          {current === 'decisions' && decisions(data)}
        </Tab>
        <Tab value="savings" label="Savings">
          {current === 'savings' && savingsTab()}
        </Tab>
      </Tabs>
    </Stack>
  );
}
