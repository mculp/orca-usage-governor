import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ASTRA,
  CURSOR_HELIUM,
  DEEPSEEK_FREE,
  FABLE,
  HELIUM,
  HYDROGEN,
  LUNA,
  NEON,
  OPUS,
  OPUS_5_6,
  SOL,
  SONNET,
  SONNET_5_6
} from '../src/core/catalog.mjs';
import { defaultConfig, normalizeConfig, runtimePaths, saveConfig } from '../src/core/config.mjs';
import { askJev, governWorkers } from '../src/core/governor.mjs';
import {
  buildJevQualityHint,
  classifyTierGroup,
  computeScorecard,
  lookupScorecardMultiplier,
  parseQaReport,
  readScorecardCache,
  sanitizeScorecardForCache,
  writeScorecardCache
} from '../src/core/scorecard.mjs';
import { startFeedServer } from '../src/feed/server.js';
import { callTool, rpc } from '../src/mcp/server.mjs';
import { fixture } from './fixtures.mjs';

const bin = fileURLToPath(new URL('../bin/orca-governor.mjs', import.meta.url));

function makeRepo(t, name = 'demo-app') {
  const root = mkdtempSync(join(tmpdir(), `scorecard-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  const git = (args, extraEnv = {}) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Demo Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.test',
        GIT_COMMITTER_NAME: 'Demo Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.test',
        ...extraEnv
      }
    }).trim();
  git(['init', '-b', 'main']);
  const commit = (files, message, isoDate) => {
    for (const [rel, content] of Object.entries(files)) {
      const target = join(repoDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    git(['add', '-A']);
    git(['commit', '-m', message], { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate });
    return git(['rev-parse', 'HEAD']).toLowerCase();
  };
  return { root, repoDir, git, commit };
}

function writeJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
}

test('config accepts optional scorecard section, preserves configs without it, and rejects invalid fields', () => {
  const bare = normalizeConfig({});
  assert.equal('scorecard' in bare, false);
  assert.deepEqual(bare, defaultConfig());

  const configured = normalizeConfig({
    scorecard: {
      windowDays: 45,
      reworkWindowHours: 48,
      minSamples: 6,
      routingWeight: 0.25,
      routingEnabled: true,
      repos: [{ name: 'demo-app', path: '/srv/demo-app' }],
      qaReportSources: [{ repo: 'demo-app', dir: '/srv/qa-reports', pattern: 'pass-*-report.md' }]
    }
  });
  assert.equal(configured.scorecard.windowDays, 45);
  assert.equal(configured.scorecard.reworkWindowHours, 48);
  assert.equal(configured.scorecard.minSamples, 6);
  assert.equal(configured.scorecard.routingWeight, 0.25);
  assert.equal(configured.scorecard.repos[0].name, 'demo-app');
  assert.equal(configured.scorecard.qaReportSources[0].pattern, 'pass-*-report.md');

  for (const bad of [
    { scorecard: { unknownKey: true } },
    { scorecard: { windowDays: 0 } },
    { scorecard: { windowDays: 181 } },
    { scorecard: { reworkWindowHours: 0 } },
    { scorecard: { minSamples: 0 } },
    { scorecard: { routingWeight: 0.6 } },
    { scorecard: { routingWeight: -0.1 } },
    { scorecard: { routingEnabled: 'yes' } },
    { scorecard: { repos: [{ name: 'bad\nname', path: '/srv/demo' }] } },
    { scorecard: { qaReportSources: [{ dir: '/srv/qa', extra: 1 }] } }
  ]) {
    assert.throws(() => normalizeConfig(bad), /Invalid governor configuration/);
  }
});

test('tier bucketing covers all five owner tiers and splits gpt_routine into code vs light', () => {
  assert.equal(classifyTierGroup('fable_complex', FABLE), 'intensive_3d');
  assert.equal(classifyTierGroup(null, ASTRA), 'intensive_3d');
  assert.equal(classifyTierGroup('neon_coord', NEON), 'orchestrator');
  assert.equal(classifyTierGroup('gpt_routine', OPUS), 'code');
  assert.equal(classifyTierGroup('gpt_routine', OPUS_5_6), 'code');
  assert.equal(classifyTierGroup(null, OPUS_5_6), 'code');
  assert.equal(classifyTierGroup(null, 'cursor/claude-opus-5-6'), 'code');
  assert.equal(classifyTierGroup('gpt_routine', SOL), 'code');
  assert.equal(classifyTierGroup('gpt_routine', HELIUM), 'code');
  assert.equal(classifyTierGroup('gpt_routine', CURSOR_HELIUM), 'code');
  assert.equal(classifyTierGroup('gpt_routine', NEON), 'code');
  assert.equal(classifyTierGroup('antigravity/gemini-helium'), 'code');
  assert.equal(classifyTierGroup('cursor/gemini-helium'), 'code');
  assert.equal(classifyTierGroup(null, HELIUM), 'code');
  assert.equal(classifyTierGroup(null, CURSOR_HELIUM), 'code');
  assert.equal(classifyTierGroup('gpt_routine', SONNET), 'light');
  assert.equal(classifyTierGroup('gpt_routine', SONNET_5_6), 'light');
  assert.equal(classifyTierGroup(null, SONNET_5_6), 'light');
  assert.equal(classifyTierGroup(null, 'cursor/claude-sonnet-5-6'), 'light');
  assert.equal(classifyTierGroup('gpt_routine', HYDROGEN), 'light');
  assert.equal(classifyTierGroup('gpt_routine', LUNA), 'light');
  assert.equal(classifyTierGroup('fast_inference', DEEPSEEK_FREE), 'fast_inference');
  assert.equal(classifyTierGroup(null, DEEPSEEK_FREE), 'fast_inference');
});

test('deduplicates rebased provenance rows and anchors strictly on landed commits', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { repoDir, commit } = makeRepo(t, 'demo-app');
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  const sha1 = commit({ 'src/alpha.js': 'export const a = 1;\n' }, 'PROJ-101 Add alpha module', '2026-05-05T10:00:00Z');
  const sha2 = commit({ 'src/beta.js': 'export const b = 2;\n' }, 'PROJ-102 Add beta module', '2026-05-06T10:00:00Z');
  const orphanRebasedSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const orphanWorktreeSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  writeJsonl(join(stateDir, 'commit-provenance.jsonl'), [
    { commitSha: orphanRebasedSha, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: orphanWorktreeSha, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: sha1, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    // Duplicate row for the same landed SHA should never double count.
    { commitSha: sha1, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: sha2, modelId: DEEPSEEK_FREE, effort: null, tier: 'fast_inference', provenanceStatus: 'governed' }
  ]);

  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: { scorecard: { repos: [{ name: 'demo-app', path: repoDir }] } }
  });

  assert.equal(report.totalCommits, 2);
  assert.equal(report.attributedCommits, 2);
  const opusRow = report.byModel.find((r) => r.modelId === OPUS);
  assert.equal(opusRow.commits, 1);
  assert.equal(opusRow.tier, 'code');
  const deepseekRow = report.byModel.find((r) => r.modelId === DEEPSEEK_FREE);
  assert.equal(deepseekRow.commits, 1);
  assert.equal(deepseekRow.tier, 'fast_inference');
});

test('rework, revert and focused-fix mining ignores noisy shared files and docs-only commits', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { repoDir, commit } = makeRepo(t, 'demo-app');
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  // C1: Clean commit touching noisy files (CHANGELOG.md, index.html) + its own module src/clean.js
  const cClean = commit(
    { 'src/clean.js': 'export const ok = true;\n', 'CHANGELOG.md': 'v1\n', 'index.html': '<h1>v1</h1>\n' },
    'PROJ-200 Add clean feature',
    '2026-05-04T09:00:00Z'
  );
  // Later unrelated fix touching CHANGELOG.md and index.html should NOT blame cClean!
  commit(
    { 'src/other.js': 'export const x = 1;\n', 'CHANGELOG.md': 'v2\n', 'index.html': '<h1>v2</h1>\n' },
    'Fix unrelated widget overlap',
    '2026-05-04T12:00:00Z'
  );
  // Docs-only commit referencing PROJ-200 should NOT count as rework on cClean!
  commit(
    { 'docs/notes.md': 'Fix typo for PROJ-200\n' },
    'PROJ-200 Fix doc wording',
    '2026-05-04T15:00:00Z'
  );

  // C2: Same-ticket follow-up rework
  const cTicketRework = commit(
    { 'src/parser.js': 'export const parse = () => 1;\n' },
    'PROJ-201 Implement parser',
    '2026-05-05T09:00:00Z'
  );
  commit(
    { 'src/parser.js': 'export const parse = () => 2;\n' },
    'PROJ-201 Fix edge case in parser',
    '2026-05-05T14:00:00Z'
  );

  // C3: Specific-module file overlap fix (different ticket)
  const cFileRework = commit(
    { 'src/layout.js': 'export const gap = 4;\n' },
    'PROJ-202 Add grid layout',
    '2026-05-06T09:00:00Z'
  );
  commit(
    { 'src/layout.js': 'export const gap = 8;\n' },
    'PROJ-299 Fix header clipping on mobile',
    '2026-05-06T12:00:00Z'
  );

  // C4: Reverted commit (counts as rework + regression + revert)
  const cReverted = commit(
    { 'src/cache.js': 'export const ttl = 0;\n' },
    'PROJ-203 Enable aggressive cache',
    '2026-05-07T09:00:00Z'
  );
  commit(
    { 'src/cache.js': 'export const ttl = 60;\n' },
    'Revert "PROJ-203 Enable aggressive cache"',
    '2026-05-07T11:00:00Z'
  );

  writeJsonl(join(stateDir, 'commit-provenance.jsonl'), [
    { commitSha: cClean, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cTicketRework, modelId: SOL, effort: 'xhigh', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cFileRework, modelId: SOL, effort: 'xhigh', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cReverted, modelId: SOL, effort: 'xhigh', tier: 'gpt_routine', provenanceStatus: 'governed' }
  ]);

  // Also test launch reliability from decisions.jsonl
  writeJsonl(join(stateDir, 'decisions.jsonl'), [
    { timestamp: '2026-05-05T08:50:00Z', mode: 'launch', action: 'launched', tier: 'gpt_routine', selected: { id: OPUS, effort: 'medium' } },
    { timestamp: '2026-05-05T08:55:00Z', mode: 'launch', action: 'launched', tier: 'gpt_routine', selected: { id: SOL, effort: 'xhigh' } },
    { timestamp: '2026-05-05T08:56:00Z', mode: 'launch', action: 'launch_failed', tier: 'gpt_routine', selected: { id: SOL, effort: 'xhigh' } },
    { timestamp: '2026-05-05T08:57:00Z', mode: 'launch', action: 'launch_rejected', tier: 'gpt_routine', selected: { id: SOL, effort: 'xhigh' } }
  ]);

  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: { scorecard: { repos: [{ name: 'demo-app', path: repoDir }] } }
  });

  const opus = report.byModel.find((r) => r.modelId === OPUS);
  assert.equal(opus.commits, 1);
  assert.equal(opus.cleanFirstPass, 1);
  assert.equal(opus.cleanFirstPassRatePct, 100);
  assert.equal(opus.reworkCount, 0);
  assert.equal(opus.launchReliabilityPct, 100);

  const sol = report.byModel.find((r) => r.modelId === SOL);
  assert.equal(sol.commits, 3);
  assert.equal(sol.cleanFirstPass, 0);
  assert.equal(sol.reworkCount, 3);
  assert.equal(sol.regressionCount, 1);
  assert.equal(sol.revertCount, 1);
  assert.equal(sol.launches, 1);
  assert.equal(sol.launchFailures, 2);
  assert.equal(sol.launchReliabilityPct, 33.3);
});

test('parseQaReport handles GREEN, GO, BLOCKED, severities, multi-ticket lists, and ignores negated lines', () => {
  const greenDoc = `# QA Pass 14
Pinned commit: \`a1b2c3d\`
Live baseline: \`9f8e7d6\`
VERDICT: **GREEN — GO** (0 blockers, 0 failed checks)

- 0 Urgent, 0 High, 0 Medium, 0 Low — no new bugs found.
- Known pre-existing PROJ-50 (Medium) — not re-filed.
- Verified PROJ-88 (High): PASS
- One Low polish ticket was filed: PROJ-910 — button spacing on narrow viewport
`;
  const parsedGreen = parseQaReport(greenDoc, 'pass-14-report.md');
  assert.equal(parsedGreen.passId, 'pass-14-report');
  assert.equal(parsedGreen.targetSha, 'a1b2c3d');
  assert.equal(parsedGreen.baselineSha, '9f8e7d6');
  assert.equal(parsedGreen.verdict, 'green');
  assert.deepEqual(
    parsedGreen.findings.map(({ ticket, severity }) => ({ ticket, severity })),
    [{ ticket: 'PROJ-910', severity: 'low' }]
  );

  const blockedDoc = `# Release Audit 15
Candidate: 1234abcd
Production baseline: 5678ef01
## Verdict
**BLOCKED** by PROJ-920 (checkout timeout)

| Ticket | Severity | Summary |
| --- | --- | --- |
| **PROJ-920** | **Urgent** | Checkout spinner hangs on retry |
| **PROJ-921** | **High** | Sidebar overlap in compact mode |
| **PROJ-55** | **Medium** | Known pre-existing flicker, not re-filed |

Three new non-blocking tickets filed: PROJ-922 (Medium) chart legend clips, PROJ-923 (Low) hover shadow
`;
  const parsedBlocked = parseQaReport(blockedDoc, 'pass-15-report.md');
  assert.equal(parsedBlocked.targetSha, '1234abcd');
  assert.equal(parsedBlocked.baselineSha, '5678ef01');
  assert.equal(parsedBlocked.verdict, 'blocked');
  const byTicket = Object.fromEntries(parsedBlocked.findings.map((f) => [f.ticket, f]));
  assert.equal(byTicket['PROJ-920'].severity, 'urgent');
  assert.equal(byTicket['PROJ-921'].severity, 'high');
  assert.equal(byTicket['PROJ-922'].severity, 'medium');
  assert.equal(byTicket['PROJ-923'].severity, 'low');
  assert.equal(byTicket['PROJ-55'], undefined);
});

test('QA pass attribution narrows findings to the matching commit and treats green Low polish without regression', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { root, repoDir, commit } = makeRepo(t, 'demo-app');
  const qaDir = join(root, 'qa-reports');
  mkdirSync(qaDir, { recursive: true });
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  const baseSha = commit({ 'src/init.js': 'export const v = 0;\n' }, 'Initial baseline', '2026-05-01T08:00:00Z');
  const cNavbar = commit({ 'src/navbar.js': 'export const nav = 1;\n' }, 'PROJ-301 Add sticky navbar', '2026-05-02T09:00:00Z');
  const cBilling = commit({ 'src/billing.js': 'export const bill = 1;\n' }, 'PROJ-302 Add billing summary', '2026-05-02T10:00:00Z');
  const cFooter = commit({ 'src/footer.js': 'export const foot = 1;\n' }, 'PROJ-303 Add compact footer', '2026-05-02T11:00:00Z');

  // Pass 1: GREEN over base..cFooter with one Low polish note on footer and one Medium defect on billing.
  writeFileSync(
    join(qaDir, 'pass-1-report.md'),
    `# QA Pass 1
Pinned commit: ${cFooter.slice(0, 7)}
Live baseline: ${baseSha.slice(0, 7)}
VERDICT: GREEN (0 blockers)

- One new **Medium**: PROJ-310 (billing summary currency rounding)
- One Low polish ticket was filed: PROJ-311 — compact footer spacing
`
  );

  // Pass 2: BLOCKED on a new commit cCheckout
  const cCheckout = commit({ 'src/checkout.js': 'export const pay = 1;\n' }, 'PROJ-304 Rewrite checkout flow', '2026-05-03T09:00:00Z');
  writeFileSync(
    join(qaDir, 'pass-2-report.md'),
    `# QA Pass 2
Pinned commit: ${cCheckout.slice(0, 7)}
Live baseline: ${cFooter.slice(0, 7)}
VERDICT: BLOCKED by PROJ-312 (checkout flow submit deadlock)
`
  );

  writeJsonl(join(stateDir, 'commit-provenance.jsonl'), [
    { commitSha: cNavbar, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cFooter, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cBilling, modelId: SOL, effort: 'xhigh', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cCheckout, modelId: NEON, effort: 'high', tier: 'gpt_routine', provenanceStatus: 'governed' }
  ]);

  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: {
      scorecard: {
        repos: [{ name: 'demo-app', path: repoDir }],
        qaReportSources: [{ repo: 'demo-app', dir: qaDir, pattern: 'pass-*-report.md' }]
      }
    }
  });

  assert.equal(report.totalQaPasses, 2);
  assert.equal(report.qaCoveredCommits, 4);

  // Opus: cNavbar (clean) + cFooter (green with Low polish -> qaClean, 1 lowFinding, 0 regressions!)
  const opus = report.byModel.find((r) => r.modelId === OPUS);
  assert.equal(opus.qaChecked, 2);
  assert.equal(opus.qaClean, 2);
  assert.equal(opus.qaPassRatePct, 100);
  assert.equal(opus.lowFindings, 1);
  assert.equal(opus.regressionCount, 0);

  // Sol: cBilling matched the Medium defect narrowly (not Opus!)
  const sol = report.byModel.find((r) => r.modelId === SOL);
  assert.equal(sol.qaChecked, 1);
  assert.equal(sol.qaClean, 0);
  assert.equal(sol.qaPassRatePct, 0);
  assert.equal(sol.cleanFirstPass, 0);

  // Neon: cCheckout was blocked in Pass 2 -> regression
  const neon = report.byModel.find((r) => r.modelId === NEON);
  assert.equal(neon.qaChecked, 1);
  assert.equal(neon.qaClean, 0);
  assert.equal(neon.regressionCount, 1);
});

test('confidence guard enforces 1.0x multiplier below minSamples and cache stays strictly sanitized', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  const raw = {
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: 30,
    reworkWindowHours: 72,
    minSamples: 5,
    routingWeight: 0.2,
    totalCommits: 4,
    attributedCommits: 4,
    totalQaPasses: 1,
    qaCoveredCommits: 4,
    // Extra fields that must never enter cache
    repoPath: '/srv/secret-repo',
    tickets: ['PROJ-999'],
    byTier: [
      {
        tier: 'code',
        commits: 4,
        cleanFirstPass: 4,
        cleanFirstPassRatePct: 100,
        qaChecked: 4,
        qaClean: 4,
        qaPassRatePct: 100,
        reworkCount: 0,
        reworkRatePct: 0,
        regressionCount: 0,
        regressionRatePct: 0,
        launchReliabilityPct: 100,
        confidence: 'insufficient',
        qualityScore: 100,
        routingMultiplier: 1.15, // Even if spoofed, lookupScorecardMultiplier enforces minSamples!
        routingSignal: 'insufficient_data'
      }
    ],
    byModel: [
      {
        tier: 'code',
        modelId: OPUS,
        effort: 'medium',
        commits: 4,
        cleanFirstPass: 4,
        cleanFirstPassRatePct: 100,
        qaChecked: 4,
        qaClean: 4,
        qaPassRatePct: 100,
        reworkCount: 0,
        reworkRatePct: 0,
        regressionCount: 0,
        regressionRatePct: 0,
        launchReliabilityPct: 100,
        confidence: 'insufficient',
        qualityScore: 100,
        routingMultiplier: 1.15,
        routingSignal: 'insufficient_data',
        secretField: 'PROJ-999'
      }
    ],
    models: []
  };

  const written = writeScorecardCache(raw, { stateDir, env });
  const { scorecardCacheFile } = runtimePaths({ stateDir }, env);
  assert.equal(statSync(scorecardCacheFile).mode & 0o777, 0o600);
  const disk = readFileSync(scorecardCacheFile, 'utf8');
  assert.doesNotMatch(disk, /secret-repo|PROJ-999|secretField/);

  const loaded = readScorecardCache({ stateDir, env, now: () => nowMs + 60_000 });
  assert.deepEqual(loaded, written);
  // Stale cache (> 24h) returns null
  assert.equal(readScorecardCache({ stateDir, env, now: () => nowMs + 25 * 3600 * 1000 }), null);

  // Below minSamples -> always 1.0 multiplier and no Jev hint
  assert.equal(lookupScorecardMultiplier(loaded, { tierGroup: 'code', modelId: OPUS, effort: 'medium' }).multiplier, 1);
  assert.equal(buildJevQualityHint(loaded, env), null);
});

test('buildJevQualityHint and askJev append compact numeric outcome_evidence without leaking secrets', async (t) => {
  const { deps, env } = fixture(t);
  env.OPENROUTER_API_KEY = 'synthetic-jev-token';
  const cache = {
    version: 1,
    generatedAt: '2026-05-10T12:00:00Z',
    windowDays: 30,
    minSamples: 5,
    byTier: [
      { tier: 'code', commits: 48, cleanFirstPassRatePct: 86.2 },
      { tier: 'light', commits: 17, cleanFirstPassRatePct: 82.4 },
      { tier: 'intensive_3d', commits: 10, cleanFirstPassRatePct: 90.0 },
      { tier: 'orchestrator', commits: 2, cleanFirstPassRatePct: 100 } // below minSamples -> omitted
    ],
    byModel: [],
    models: []
  };
  const hint = buildJevQualityHint(cache, env);
  assert.equal(hint, 'code=86% clean (n=48); light=82% clean (n=17); intensive_3d=90% clean (n=10)');
  assert.ok(hint.length <= 180);

  let sentBody = null;
  const fetchMock = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        model: 'typesafe/jev-1.14',
        provider: 'TypeSafe',
        usage: { cost: 0.00001, cost_details: { upstream_inference_completions_cost: 0 } },
        answers: {
          tier: { type: 'choice', choice: 'gpt_routine', confidence: 0.91 },
          heavy_coding: { type: 'noul', noul: 0.85 }
        }
      }),
      { status: 200 }
    );
  };

  const result = await askJev('Update parser tests', { env, fetch: fetchMock, qualityHint: hint });
  assert.equal(result.jevDecisionOnlyVerified, true);
  assert.equal(sentBody.state, `Update parser tests\noutcome_evidence: ${hint}`);

  // Unsafe qualityHint (contains path or secret) is rejected cleanly
  await askJev('Update parser tests', { env, fetch: fetchMock, qualityHint: '/etc/passwd secret=synthetic-jev-token' });
  assert.equal(sentBody.state, 'Update parser tests');

  // governWorkers wires the hint into Jev automatically
  deps.scorecard = cache;
  deps.fetch = fetchMock;
  const { decision } = await governWorkers({ selectOnly: true, task: { summary: 'Refactor parser' } }, deps);
  assert.equal(decision.jevDecisionOnlyVerified, true);
  assert.match(sentBody.state, /outcome_evidence: code=86% clean \(n=48\)/);
});

test('CLI scorecard, MCP governor_scorecard, and local Commit Pulse expose sanitized scorecard', async (t) => {
  const { env, configFile, stateFile, cwd } = fixture(t);
  const stateDir = dirname(stateFile);
  const { root, repoDir, commit } = makeRepo(t, 'demo-app');
  const qaDir = join(root, 'qa');
  mkdirSync(qaDir, { recursive: true });

  const now = new Date();
  const ts = (hoursAgo) => new Date(now.getTime() - hoursAgo * 3600 * 1000).toISOString();
  const shas = [];
  for (let i = 0; i < 6; i++) {
    shas.push(commit({ [`src/mod${i}.js`]: `export const v = ${i};\n` }, `PROJ-${400 + i} Add mod ${i}`, ts(20 - i)));
  }
  writeJsonl(
    join(stateDir, 'commit-provenance.jsonl'),
    shas.map((sha) => ({
      commitSha: sha,
      modelId: OPUS,
      effort: 'medium',
      tier: 'gpt_routine',
      provenanceStatus: 'governed'
    }))
  );
  saveConfig(
    {
      scorecard: {
        repos: [{ name: 'demo-app', path: repoDir }],
        qaReportSources: [{ repo: 'demo-app', dir: qaDir }]
      },
      feed: { extraRepos: [{ name: 'demo-app', path: repoDir }], pollIntervalMs: 60000 }
    },
    env
  );

  // CLI table + JSON + cache write
  const tableOut = spawnSync(process.execPath, [bin, 'scorecard', '--days', '30'], { cwd, env, encoding: 'utf8' });
  assert.equal(tableOut.status, 0, tableOut.stderr);
  assert.match(tableOut.stdout, /Per-Tier Summary/);
  assert.match(tableOut.stdout, /Per-Model Outcomes/);
  assert.match(tableOut.stdout, /claude\/claude-opus-5-5/);

  const jsonOut = spawnSync(process.execPath, [bin, 'scorecard', '--tier', 'code', '--json'], { cwd, env, encoding: 'utf8' });
  assert.equal(jsonOut.status, 0, jsonOut.stderr);
  const parsed = JSON.parse(jsonOut.stdout);
  assert.equal(parsed.attributedCommits, 6);
  assert.equal(parsed.byModel[0].routingSignal, 'boost');
  assert.doesNotMatch(jsonOut.stdout, /demo-app|PROJ-400/);

  // MCP governor_scorecard
  const mcpResult = await callTool('governor_scorecard', { tier: 'code', refresh: true }, { env });
  assert.equal(mcpResult.byModel[0].modelId, OPUS);
  assert.equal(mcpResult.byModel[0].commits, 6);
  const badMcp = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'governor_scorecard', arguments: { days: 999 } } }, { env });
  assert.equal(badMcp.result.isError, true);

  // Local Commit Pulse serves scorecard on /api/snapshot and /api/scorecard
  const feed = await startFeedServer(
    {
      scorecard: { repos: [{ name: 'demo-app', path: repoDir }] },
      feed: { extraRepos: [{ name: 'demo-app', path: repoDir }], pollIntervalMs: 60000 }
    },
    { env, port: 0, readHealth: () => ({ freeDiskGib: 100 }), readCapacity: () => ({}) }
  );
  try {
    const baseUrl = `http://127.0.0.1:${feed.address.port}`;
    const snapRes = await fetch(`${baseUrl}/api/snapshot`);
    const snap = await snapRes.json();
    assert.ok(snap.scorecard);
    assert.equal(snap.scorecard.attributedCommits, 6);
    assert.equal(snap.scorecard.byModel[0].modelId, OPUS);
    assert.doesNotMatch(JSON.stringify(snap.scorecard), /demo-app|PROJ-400/);
  } finally {
    await feed.close();
  }
});

test('parseQaReport handles heading, colonless bold, and bulleted verdicts, and unknown verdicts never penalize qaChecked', (t) => {
  const headingDoc = `# Pass 21
Pinned commit: \`a1b2c3d\`
## VERDICT: RELEASE-READINESS GREEN (no blockers)
`;
  assert.equal(parseQaReport(headingDoc, 'pass-21-report.md').verdict, 'green');

  const colonlessDoc = `# Pass 22
Pinned commit: \`b2c3d4e\`
**RELEASE-READINESS GREEN**
`;
  assert.equal(parseQaReport(colonlessDoc, 'pass-22-report.md').verdict, 'green');

  const bulletDoc = `# Pass 23
Pinned commit: \`c3d4e5f\`
- **Verdict:** **RELEASE-READINESS: GO**
`;
  assert.equal(parseQaReport(bulletDoc, 'pass-23-report.md').verdict, 'green');

  const unknownDoc = `# Pass 24
Pinned commit: \`d4e5f60\`
Summary notes without a verdict line.
`;
  assert.equal(parseQaReport(unknownDoc, 'pass-24-report.md').verdict, 'unknown');

  // Verify unknown-verdict report does NOT increment qaChecked or lower qaPassRatePct
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { root, repoDir, commit } = makeRepo(t, 'demo-app');
  const qaDir = join(root, 'qa');
  mkdirSync(qaDir, { recursive: true });
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  const c1 = commit({ 'src/one.js': 'export const a = 1;\n' }, 'PROJ-601 Add one', '2026-05-05T10:00:00Z');
  const c2 = commit({ 'src/two.js': 'export const b = 2;\n' }, 'PROJ-602 Add two', '2026-05-06T10:00:00Z');
  writeFileSync(
    join(qaDir, 'pass-1-report.md'),
    `# Pass 1\nPinned commit: ${c1.slice(0, 7)}\n## VERDICT: RELEASE-READINESS GREEN (no blockers)\n`
  );
  writeFileSync(
    join(qaDir, 'pass-2-report.md'),
    `# Pass 2\nPinned commit: ${c2.slice(0, 7)}\nLive baseline: ${c1.slice(0, 7)}\nNotes only, no verdict stated.\n`
  );
  writeJsonl(join(stateDir, 'commit-provenance.jsonl'), [
    { commitSha: c1, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: c2, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' }
  ]);

  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: {
      scorecard: {
        repos: [{ name: 'demo-app', path: repoDir }],
        qaReportSources: [{ repo: 'demo-app', dir: qaDir, pattern: 'pass-*-report.md' }]
      }
    }
  });
  const opus = report.byModel.find((r) => r.modelId === OPUS);
  assert.equal(report.totalQaPasses, 1);
  assert.equal(opus.qaChecked, 1);
  assert.equal(opus.qaClean, 1);
  assert.equal(opus.qaPassRatePct, 100);
});

test('computeScorecard attributes commits via resolvedCommits and Orca SQLite orcaSources when commit-provenance.jsonl is missing rows', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { repoDir, commit } = makeRepo(t, 'demo-app');
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  const cRemote = commit({ 'src/remote.js': 'export const r = 1;\n' }, 'PROJ-701 Remote worker commit', '2026-05-05T10:00:00Z');
  const cOrca = commit({ 'src/orca.js': 'export const o = 2;\n' }, 'PROJ-702 Historical Orca worker commit', '2026-05-06T10:00:00Z');

  // Empty commit-provenance.jsonl: attribution must come from resolvedCommits and orcaSources + launchDecisions.
  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: { scorecard: { repos: [{ name: 'demo-app', path: repoDir }] } },
    resolvedCommits: [
      {
        sha: cRemote,
        projectKey: 'github:example/demo-app',
        provenance: {
          status: 'governed',
          modelId: SONNET,
          effort: 'medium',
          tier: 'gpt_routine',
          decisionId: 'dec_remote_1'
        }
      }
    ],
    orcaSources: [
      {
        host: 'local',
        summary: {
          sessionModels: {},
          sessionDispatches: {},
          dispatchWorktrees: {
            ctx_hist_1: {
              sessionId: null,
              repoId: 'repo-demo',
              repoKeys: ['github:example/demo-app'],
              worktreePathHash: null,
              isIsolatedWorktree: true,
              createdAt: '2026-05-06T09:50:00Z',
              completedAt: '2026-05-06T10:10:00Z',
              reportedShas: [cOrca],
              resolvedPrefixes: {}
            }
          }
        }
      }
    ],
    launchDecisions: [
      {
        dispatchId: 'ctx_hist_1',
        decisionId: 'dec_hist_1',
        modelId: SOL,
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        tier: 'gpt_routine',
        log: true
      }
    ]
  });

  assert.equal(report.attributedCommits, 2);
  const sonnet = report.byModel.find((r) => r.modelId === SONNET);
  assert.equal(sonnet.commits, 1);
  assert.equal(sonnet.tier, 'light');
  const sol = report.byModel.find((r) => r.modelId === SOL);
  assert.equal(sol.commits, 1);
  assert.equal(sol.tier, 'code');
});

test('dynamic hub-file exclusion prevents false Rule 4 rework on unrelated tickets while preserving leaf-module and same-ticket rework', (t) => {
  const { env, stateFile } = fixture(t);
  const stateDir = dirname(stateFile);
  const { repoDir, commit } = makeRepo(t, 'demo-app');
  const nowMs = Date.parse('2026-05-10T12:00:00Z');

  // Create 5 commits touching central hub file src/hub.js (exceeds max(4, ceil(n * 0.12)) -> hub file).
  const cUnrelatedFeature = commit(
    { 'src/hub.js': 'export const v = 1;\n', 'src/featureA.js': 'export const a = 1;\n' },
    'PROJ-801 Add feature A',
    '2026-05-05T08:00:00Z'
  );
  const cUnrelatedFixOnHub = commit(
    { 'src/hub.js': 'export const v = 2;\n' },
    'PROJ-802 Fix unrelated routing issue in hub',
    '2026-05-05T10:00:00Z'
  );
  const cSameTicketOnHub = commit(
    { 'src/hub.js': 'export const v = 3;\n' },
    'PROJ-803 Wire feature B in hub',
    '2026-05-05T12:00:00Z'
  );
  commit(
    { 'src/hub.js': 'export const v = 4;\n' },
    'PROJ-803 Fix regression in hub wiring',
    '2026-05-05T13:00:00Z'
  );
  // Leaf-module commit + later focused fix touching the same leaf module (different ticket)
  const cLeafFeature = commit(
    { 'src/hub.js': 'export const v = 5;\n', 'src/widget.js': 'export const w = 1;\n' },
    'PROJ-804 Add widget module',
    '2026-05-05T15:00:00Z'
  );
  commit(
    { 'src/widget.js': 'export const w = 2;\n' },
    'PROJ-899 Fix widget clipping glitch',
    '2026-05-05T16:00:00Z'
  );

  writeJsonl(join(stateDir, 'commit-provenance.jsonl'), [
    { commitSha: cUnrelatedFeature, modelId: OPUS, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cUnrelatedFixOnHub, modelId: NEON, effort: 'high', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cSameTicketOnHub, modelId: SOL, effort: 'xhigh', tier: 'gpt_routine', provenanceStatus: 'governed' },
    { commitSha: cLeafFeature, modelId: SONNET, effort: 'medium', tier: 'gpt_routine', provenanceStatus: 'governed' }
  ]);

  const report = computeScorecard({
    env,
    stateDir,
    now: () => nowMs,
    config: { scorecard: { repos: [{ name: 'demo-app', path: repoDir }] } }
  });

  // Opus (PROJ-801) touched src/hub.js, followed by unrelated PROJ-802 fix on src/hub.js -> must stay CLEAN!
  const opus = report.byModel.find((r) => r.modelId === OPUS);
  assert.equal(opus.cleanFirstPass, 1);
  assert.equal(opus.reworkCount, 0);

  // Sol (PROJ-803) had a same-ticket follow-up fix on src/hub.js -> Rule 3 still catches rework + regression!
  const sol = report.byModel.find((r) => r.modelId === SOL);
  assert.equal(sol.cleanFirstPass, 0);
  assert.equal(sol.reworkCount, 1);
  assert.equal(sol.regressionCount, 1);

  // Sonnet (PROJ-804) had a focused cross-ticket fix on leaf file src/widget.js -> Rule 4 still catches rework!
  const sonnet = report.byModel.find((r) => r.modelId === SONNET);
  assert.equal(sonnet.cleanFirstPass, 0);
  assert.equal(sonnet.reworkCount, 1);
});
