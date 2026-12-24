import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURSOR, FABLE, NEON, OPUS, SOL } from '../src/core/catalog.mjs';
import { runtimePaths } from '../src/core/config.mjs';

export const session = '00000000-0000-4000-8000-000000000001';
export const native = '00000000-0000-4000-8000-000000000002';
export const peer = 'paired-host';
export const legacyConfig = {
  hosts: { [peer]: { maxConcurrent: 3, autoOffload: true, repos: { demo: 'remote-demo' } } },
  automations: { report: { id: 'demo-report', timezone: 'UTC', scheduleHour: 9 } },
  policy: {
    defaultPairedHost: peer,
    modelRedirects: { [FABLE]: { target: OPUS, effort: 'high', reason: 'Sample redirect' } },
    allowlistedOverrides: {
      [NEON]: ['low', 'medium', 'high', 'xhigh'],
      'antigravity/gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
      'antigravity/retired-model': ['low'],
      'antigravity/retired-orchestrator': [null],
      [CURSOR]: [null],
      [FABLE]: [],
      [OPUS]: ['retired-effort'],
      [SOL]: ['medium', 'retired-effort']
    }
  }
};
export const success = (result) => JSON.stringify({ ok: true, result });
export const rates = () => ({
  codex: { session: { usedPercent: 10 }, weekly: { usedPercent: 15 } },
  claude: { session: { usedPercent: 17 }, weekly: { usedPercent: 20 }, fableWeekly: { usedPercent: 27 } }
});
export const idleCompute = (patch = {}) => ({
  available: true,
  activeBlenderProcesses: 0,
  activeHeavyRenderProcesses: 0,
  activeHeavyEvalProcesses: 0,
  activeHeavyBrowserProcesses: 0,
  activeHeavyJobs: 0,
  ...patch,
  blender: { available: true, path: '/opt/example/blender', version: '5.2.1', ...patch.blender }
});
export function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'usage-governor-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    HOME: cwd,
    ORCA_GOVERNOR_STATE_DIR: join(cwd, 'state'),
    ORCA_GOVERNOR_CONFIG: join(cwd, 'cfg/config.json')
  };
  const launches = [];
  const config = {
    hosts: { [peer]: { maxConcurrent: 3, autoOffload: true } },
    policy: { autoOffloadEnabled: true, defaultPairedHost: peer }
  };
  const deps = {
    cwd,
    env,
    config,
    now: () => Date.parse('2026-01-03T05:05:00Z'),
    currentRepo: () => 'id:demo',
    resolveRemoteRepo: () => 'id:remote-demo',
    readWorkers: () => [],
    readWorktreeChats: () => [],
    readQuotas: rates,
    readHealth: () => ({ freeDiskGib: 500, swapUsedPct: 0 }),
    readCompute: () => idleCompute(),
    readAutomationPrompt: () => 'Saved private prompt',
    exec: (_, args, options) => {
      launches.push({ args, options });
      if (args[0] === 'orchestration') return success({
        state: 'ready', dispatchId: 'ctx_demo', terminal: 'pane', worktreePath: '/path/to/worktree'
      });
      const outcome = { kind: 'structured', sessionId: session };
      return success({ outcome, launch: { outcome }, worktree: { id: 'demo::/path/to/repo' } });
    }
  };
  return { cwd, env, config, deps, launches, ...runtimePaths({}, env) };
}
