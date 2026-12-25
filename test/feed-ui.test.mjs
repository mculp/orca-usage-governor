import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import test from 'node:test';

const read = (name) => readFileSync(new URL(`../src/feed/ui/${name}`, import.meta.url), 'utf8');
const html = read('index.html');
const js = read('app.js');
const css = read('styles.css');

test('feed UI script parses', () => {
  assert.doesNotThrow(() => new Script(js, { filename: 'app.js' }));
});

test('page loads its own stylesheet and script by relative path', () => {
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<link rel="stylesheet" href="styles\.css">/);
  assert.match(html, /<script src="app\.js"><\/script>/);
});

test('every element id the script grabs exists in the page', () => {
  const grab = js.slice(js.indexOf('function grab()'), js.indexOf('function wire()'));
  const ids = [...grab.matchAll(/id\('([\w-]+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 20, 'grab() should list the page elements');
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `index.html is missing #${id}`);
});

test('script uses the shared feed API contract', () => {
  assert.match(js, /\$\{API\}\/snapshot/);
  assert.match(js, /new EventSource\(`\$\{API\}\/events`\)/);
  assert.match(js, /`commit\/\$\{encodeURIComponent\(c\.projectKey\)\}\/\$\{encodeURIComponent\(c\.sha\)\}/);
  assert.match(js, /`commits\/\$\{encodeURIComponent\(c\.sha\)\}/);
  assert.match(js, /\$\{API\}\/refresh`, \{ method: 'POST' \}/);
  for (const event of ['connected', 'commit', 'commit_updated', 'project_updated', 'hosts_updated', 'snapshot', 'heartbeat']) {
    assert.match(js, new RegExp(`on\\('${event}'`), `missing SSE handler for ${event}`);
  }
});

test('untrusted text never reaches innerHTML or HTML-parsing sinks', () => {
  const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!code.includes(sink), `app.js must not use ${sink}`);
  }
});

test('every provenance status and known harness has a colour in both themes', () => {
  const keys = ['codex', 'claude', 'antigravity', 'cursor', 'other', 'manual', 'ungoverned_agent', 'not_recorded'];
  const light = css.slice(css.indexOf('[data-theme="light"] {'));
  for (const key of keys) {
    assert.match(css, new RegExp(`--c-${key}:`), `dark theme lacks --c-${key}`);
    assert.match(light, new RegExp(`--c-${key}:`), `light theme lacks --c-${key}`);
    assert.match(css, new RegExp(`\\[data-h="${key}"\\] \\{ --h: var\\(--c-${key}\\); \\}`));
  }
});

test('motion has a reduced-motion fallback', () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(js, /prefers-reduced-motion: reduce/);
});

class TestElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.value = '';
    this.hidden = false;
    this.classes = new Set();
    this.style = { setProperty: (key, value) => { this.style[key] = value; } };
    this.classList = {
      add: (...names) => { for (const n of names) this.classes.add(n); },
      remove: (...names) => { for (const n of names) this.classes.delete(n); },
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name); else this.classes.delete(name);
        return on;
      },
      contains: (name) => this.classes.has(name)
    };
    this.isConnected = true;
  }
  setAttribute(key, value) {
    this.attrs.set(key, value);
    if (key === 'class') this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
    if (key === 'value') this.value = String(value);
  }
  getAttribute(key) { return this.attrs.get(key) ?? null; }
  append(...nodes) {
    for (const node of nodes) if (node instanceof TestElement) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
    this.isConnected = false;
  }
  replaceWith(node) {
    const i = this.parent.children.indexOf(this);
    this.parent.children[i] = node;
    node.parent = this.parent;
    this.isConnected = false;
  }
  querySelectorAll(selector) {
    return this.children.filter((node) => node instanceof TestElement).flatMap((node) => {
      const matches = selector.startsWith('.')
        ? (node.attrs.get('class')?.split(' ').includes(selector.slice(1)) || node.classes.has(selector.slice(1)))
        : node.tag === selector;
      return [...(matches ? [node] : []), ...node.querySelectorAll(selector)];
    });
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(event, listener) { this.listeners.set(event, listener); }
  get firstElementChild() { return this.children.find((node) => node instanceof TestElement); }
  set textContent(text) { this.replaceChildren(text); }
  get textContent() { return this.children.map((node) => node instanceof TestElement ? node.textContent : node).join(' '); }
}

function browser(fetch, now = Date.now, { search = '', pathname = '/', setTimeout: schedule = setTimeout } = {}) {
  const fields = new Proxy({}, { get: (target, key) => target[key] ??= new TestElement('div') });
  const location = { pathname, search, hash: '' };
  const historyCalls = [];
  const history = {
    replaceState: (_state, _title, url) => {
      historyCalls.push(url);
      const parsed = new URL(url, 'https://example.test');
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
    }
  };
  const context = {
    fields, location, history, URLSearchParams,
    document: { documentElement: new TestElement('html'), hidden: false, title: 'Commit Pulse · Usage Governor',
      createElement: (tag) => new TestElement(tag),
      createElementNS: (_, tag) => new TestElement(tag),
      querySelectorAll: () => fields.pgrid.querySelectorAll('time').filter((node) => 'ts' in node.dataset) },
    Date: class extends Date { static now() { return now(); } },
    window: { matchMedia: () => ({ matches: true }), scrollY: 0 }, Node: TestElement, Element: TestElement,
    EventSource: class {
      static CLOSED = 2;
      listeners = new Map();
      addEventListener(name, handler) { this.listeners.set(name, handler); }
      close() { this.readyState = 2; }
    },
    setTimeout: schedule, clearTimeout, requestAnimationFrame: () => {}, console, fetch
  };
  const script = js.slice(0, js.lastIndexOf("  if (document.readyState === 'loading')")) + `
    $ = fields;
    renderTimeline = () => {};
    renderProjects = () => {};
    globalThis.ui = { S, buildCommit, matches, matchesRange, matchesType, toggleDrawer, upsertCommit, connect, keyOf,
      applySnapshot, tick, readUrlState, syncUrl, setRange, setCustomRange, setProject, focusProject, setAuthor,
      setType, setModel, setStatus, toggleSet, clearFilters, renderKpis, renderFilters, renderFocus, parseLocalDate,
      computeStatsFor, onCommit, pauseWhenHidden, resumeWhenVisible, scheduleReconnect,
      projectCard: (p) => {
        const card = S.pcards.get(p.key) || buildProjectCard(p);
        fillProjectCard(card, p, {});
        fields.pgrid.replaceChildren(card.el);
        return card.el;
      } };
  })();`;
  new Script(script).runInNewContext(context);
  return { ...context.ui, fields, location, historyCalls, document: context.document };
}

test('live PR updates render all contributor badges and reasons, keep the drawer open, and enable secondary filters', async () => {
  const { fields, S, buildCommit, matches, toggleDrawer, upsertCommit, connect, keyOf } = browser();
  const base = { sha: 'a'.repeat(40), projectKey: 'github:example/sample', subject: 'Squashed change (#507)',
    committedAt: '2026-01-03T05:05:00Z', provenance: { status: 'not_recorded' } };
  const key = keyOf(base);
  upsertCommit(base);
  const before = buildCommit(base);
  const timeline = new TestElement('ul');
  timeline.append(before.li);
  S.detail.set(key, Promise.resolve({ provenance: base.provenance, files: [] }));
  toggleDrawer(before);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(before.drawerBody.textContent, /Not recorded/);

  const codex = { status: 'governed', harness: 'codex', harnessLabel: 'Codex', model: 'sample-codex', effort: 'high',
    reasonText: 'Selected for the build.', commitCount: 2, shas: ['b'.repeat(40), 'c'.repeat(40)] };
  const claude = { status: 'governed', harness: 'claude', harnessLabel: 'Claude', model: 'sample-claude', effort: 'max',
    reasonText: 'Override by owner for comparison.', overrideUsed: true, callerActor: 'owner', overrideReason: 'For comparison',
    dispatchId: 'secondary-dispatch', commitCount: 1, shas: ['d'.repeat(40)] };
  const commit = { ...base, mergeConstituentShas: [...codex.shas, ...claude.shas], provenance: { ...codex,
    mergedPr: { number: 507, commitCount: 3, attributedCount: 3, unrecordedCount: 0, multiModel: true }, contributors: [codex, claude] } };
  connect();
  S.es.listeners.get('commit_updated')({ data: JSON.stringify({ commit, stats: { governedCount: 1, totalCommitsLoaded: 1 }, revision: 1 }) });
  await new Promise((resolve) => setImmediate(resolve));
  const after = S.cards.get(key);
  assert.equal(S.commits.size, 1);
  assert.equal(S.commits.get(key).provenance.status, 'governed');
  assert.deepEqual(timeline.children, [after.li]);
  assert.equal(after.inspect.attrs.get('aria-expanded'), 'true');
  assert.equal(fields.kpiGoverned.attrs.get('aria-label'), '1');
  const header = after.li.querySelector('.c-top');
  assert.deepEqual(header.querySelectorAll('.badge').map((badge) => badge.dataset.h), ['codex', 'claude']);
  assert.match(header.textContent, /PR #507/);
  for (const area of [after.li.querySelector('.why'), after.drawerBody]) {
    assert.match(area.textContent, /sample-codex.*2 commits.*Selected for the build/);
    assert.match(area.textContent, /sample-claude.*1 commit.*Override by owner for comparison/);
  }
  assert.match(after.drawerBody.textContent, /Merged PR #507.*3 of 3 commits recorded.*Constituent commits.*bbbbbbbb.*dddddddd/);
  assert(fields.harnessFilter.children.some((button) => button.dataset.h === 'claude'));
  S.filters.harness.add('claude');
  S.filters.q = 'secondary-dispatch';
  assert.equal(matches(commit), true);
  S.filters.q = 'missing-dispatch';
  assert.equal(matches(commit), false);
});

const hostedCommit = {
  sha: 'e'.repeat(40), projectKey: 'github:example/ship', subject: 'Public change',
  committedAt: '2026-01-03T05:05:00Z', originHost: 'paired', sourceHosts: ['primary', 'paired'],
  provenance: { status: 'governed', harness: 'codex', model: 'sample-codex', effort: 'high',
    jevTier: 2, jevConfidence: 0.86, reasonText: 'Selected for the build.' }
};
const hostedSnapshot = {
  revision: 1, hubStale: false, publicView: { enabled: true }, commits: [hostedCommit],
  hosts: [{ id: 'primary', label: 'Primary build', online: true }, { id: 'paired', label: 'Paired build', online: false }]
};

test('hosted view renders host pills and a governor trace without slot or internal fields', async () => {
  const requests = [];
  const { applySnapshot, buildCommit, fields, toggleDrawer } = browser(async (url) => {
    requests.push(url);
    return Response.json({ ...hostedCommit, files: [{ path: 'src/app.js', status: 'M' }] });
  });
  applySnapshot(hostedSnapshot);
  assert.deepEqual(fields.hosts.children.map((pill) => pill.textContent.trim()), ['Primary build', 'Paired build']);
  assert.equal(fields.hosts.children[0].attrs.get('class'), 'host-pill is-online');
  assert.equal(fields.hosts.children[1].attrs.get('class'), 'host-pill');
  assert.ok(fields.hosts.children.every((pill) => pill.querySelector('.dot') && !pill.querySelector('.slots')));
  const entry = buildCommit(hostedCommit);
  assert.match(entry.li.textContent, /Paired build/);
  toggleDrawer(entry);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/commits/' + hostedCommit.sha]);
  assert.match(entry.drawerBody.textContent, /sample-codex.*Jev.*Confidence.*86%/);
  assert.equal(entry.drawerBody.querySelector('.fpath').attrs.get('title'), 'src/app.js');
  const rows = entry.drawerBody.querySelectorAll('dt').map((row) => row.textContent);
  for (const name of ['Decision', 'Dispatch', 'Latency', 'Jev cost']) assert.ok(!rows.includes(name));
});

test('hosted SSE reconnect loads the current snapshot and keeps the feed visible during a failed reconciliation', async () => {
  const requests = [];
  let failure = true;
  const newer = { ...hostedSnapshot, revision: 2, commits: [{ ...hostedCommit, subject: 'Missed during rotation' }] };
  const { S, applySnapshot, connect, fields, keyOf } = browser(async (url) => {
    requests.push(url);
    if (failure) throw new Error('temporary network failure');
    return Response.json(newer);
  });
  applySnapshot(hostedSnapshot);
  connect();
  S.es.onopen();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fields.live.dataset.state, 'live');
  assert.equal(fields.stream.querySelector('.err-panel'), undefined);
  assert.equal(S.commits.get(keyOf(hostedCommit)).subject, hostedCommit.subject);
  failure = false;
  S.es.onerror();
  S.es.onopen();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/snapshot', '/api/snapshot']);
  assert.equal(S.commits.get(keyOf(hostedCommit)).subject, 'Missed during rotation');
  assert.equal(fields.live.dataset.state, 'live');
  assert.equal(fields.stream.querySelector('.err-panel'), undefined);
});

test('a hosted tab closes its stream after a minute in the background and catches up on return', async () => {
  const requests = [];
  const timers = [];
  const { S, applySnapshot, connect, document, fields, pauseWhenHidden, resumeWhenVisible, scheduleReconnect } = browser(
    async (url) => { requests.push(url); return Response.json({ ...hostedSnapshot, revision: 2 }); }, Date.now,
    { setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; } });
  applySnapshot(hostedSnapshot);
  connect();
  const first = S.es;
  document.hidden = true;
  pauseWhenHidden();
  pauseWhenHidden();
  assert.deepEqual(timers.map(({ delay }) => delay), [60000]);

  // A quick glance away keeps the stream.
  document.hidden = false;
  resumeWhenVisible();
  timers.shift().callback();
  assert.equal(S.es, first);

  // Reconnect attempts in the background don't push the pause back.
  document.hidden = true;
  pauseWhenHidden();
  scheduleReconnect();
  connect();
  const background = S.es;
  assert.equal(timers.filter(({ delay }) => delay === 60000).length, 1);
  timers.find(({ delay }) => delay === 60000).callback();
  assert.equal(background.readyState, 2);
  assert.equal(S.es, null);
  assert.equal(fields.live.dataset.state, 'paused');
  connect();
  assert.equal(S.es, null);

  document.hidden = false;
  resumeWhenVisible();
  S.es.onopen();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fields.live.dataset.state, 'live');
  assert.deepEqual(requests, ['/api/snapshot']);
});

test('a local feed keeps streaming in the background', () => {
  const { S, applySnapshot, connect, document, pauseWhenHidden } = browser(async () => Response.json({}), Date.now,
    { setTimeout: () => assert.fail('local feed scheduled a pause') });
  applySnapshot({ revision: 1, commits: [], hosts: [] });
  connect();
  document.hidden = true;
  pauseWhenHidden();
  assert.ok(S.es);
});

test('a live snapshot clears the removed project selection, cards, and open or pending drawers', async () => {
  const projectKey = 'github:example/newly-private-repo';
  const removed = { ...hostedCommit, projectKey, sha: 'a'.repeat(40), subject: 'Fixture change' };
  const pending = { ...removed, sha: 'b'.repeat(40) };
  let finishDetail;
  const delayDetail = new Promise((resolve) => { finishDetail = resolve; });
  const { S, fields, applySnapshot, buildCommit, toggleDrawer, connect, keyOf } = browser(async (url) => {
    if (url.endsWith(pending.sha)) await delayDetail;
    return Response.json({ body: 'Fixture commit detail', files: [] });
  });
  const project = { key: hostedCommit.projectKey, name: 'Public repo' };
  applySnapshot({ ...hostedSnapshot, projects: [project, { key: projectKey, name: 'Fixture repo' }],
    commits: [hostedCommit, removed, pending] });
  S.filters.project = projectKey;
  const entries = [removed, pending].map((commit) => buildCommit(commit));
  fields.stream.append(...entries.map((entry) => entry.li));
  entries.forEach(toggleDrawer);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(entries[0].drawerBody.textContent, /Fixture commit detail/);
  assert.equal(entries[1].inspect.attrs.get('aria-expanded'), 'true');

  connect();
  S.es.listeners.get('snapshot')({ data: JSON.stringify({ ...hostedSnapshot, revision: 2, projects: [project] }) });
  finishDetail();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(S.filters.project, null);
  assert.deepEqual([...S.projects.keys()], [project.key]);
  assert.deepEqual([...S.commits.keys()], [keyOf(hostedCommit)]);
  assert.equal(fields.focusRow.textContent, '');
  assert.equal(fields.stream.children.length, 0);
  for (const entry of entries) {
    assert.equal(entry.inspect.attrs.get('aria-expanded'), 'false');
    assert.equal(entry.drawerBody.textContent, '');
    assert.equal(S.cards.has(keyOf(entry.c)), false);
    assert.equal(S.detail.has(keyOf(entry.c)), false);
  }
});

test('public feed separates freshness from commit age and updates swarm activity live without a reload', () => {
  let time = Date.parse('2026-04-02T12:00:00Z');
  const publishedAt = new Date(time - 2000).toISOString();
  const commitAt = new Date(time - 12 * 3600e3).toISOString();
  const generatedAt = new Date(time - 3600e3).toISOString();
  const requests = [];
  const { S, fields, applySnapshot, projectCard, buildCommit, connect, tick } = browser((...args) => {
    requests.push(args);
  }, () => time);
  const githubCommit = { ...hostedCommit, originHost: 'github', sourceHosts: ['github'], committedAt: commitAt };
  const project = { key: githubCommit.projectKey, name: 'Ship', lastCommitAt: commitAt, commits24h: 1, commits7d: 1 };
  const swarmActivity = { publicCommits24h: 1, privateCommits24h: 2, totalCommits24h: 3,
    publicCommits7d: 2, privateCommits7d: 3, totalCommits7d: 5, privateActivityWindow: 'active_15m' };
  const stats = { commits24h: 1, commits7d: 2, totalCommitsLoaded: 2 };
  const snapshot = { ...hostedSnapshot, generatedAt, lastPublishedAt: publishedAt,
    commits: [githubCommit], projects: [project], swarmActivity, stats };
  applySnapshot(snapshot);
  const age = projectCard(project).querySelector('.p-recency');
  assert.equal(age.textContent, 'Last commit 12h ago');
  assert.equal(fields.freshness.textContent, 'Synced just now');
  assert.equal(fields.freshness.attrs.get('datetime'), publishedAt);
  assert.equal(fields.freshness.dataset.tip, new Date(publishedAt).toLocaleString(undefined,
    { dateStyle: 'medium', timeStyle: 'long' }));
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '3');
  assert.match(fields.kpiCommitsFoot.textContent, /1 public · 2 private \(local only\).*7d 5 total.*Private activity · <15m/);
  assert.equal(fields.timelineNote.hidden, false);
  assert.equal(buildCommit(githubCommit).li.querySelector('.host').textContent.trim(), 'GitHub');
  connect();
  const emit = (type, data) => S.es.listeners.get(type)({ data: JSON.stringify(data) });
  time += 60000;
  emit('heartbeat', { hubStale: true, lastPublishedAt: publishedAt });
  assert.equal(fields.freshness.textContent, 'Stale · synced 1m ago');
  const latest = new Date(time).toISOString();
  emit('hosts_updated', { hosts: snapshot.hosts, stats, lastPublishedAt: latest,
    swarmActivity: { ...swarmActivity, privateCommits24h: 3, totalCommits24h: 4, totalCommits7d: 6 } });
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '4');
  assert.match(fields.kpiCommitsFoot.textContent, /1 public · 3 private \(local only\).*7d 6 total/);
  assert.equal(fields.freshness.textContent, 'Synced just now');
  assert.deepEqual(requests, []);
  time += 60000;
  tick();
  assert.equal(fields.freshness.textContent, 'Synced 1m ago');
  assert.equal(age.textContent, 'Last commit 12h ago');
});

test('local and public feeds with no private activity keep the standard Commits KPI', () => {
  const { fields, applySnapshot } = browser();
  const stats = { commits24h: 2, commits7d: 3, totalCommitsLoaded: 4 };
  applySnapshot({ stats, swarmActivity: { privateCommits24h: 4, totalCommits24h: 6 } });
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '2');
  assert.match(fields.kpiCommitsFoot.textContent, /7d\s+3.*loaded\s+4/);
  assert.equal(fields.timelineNote.hidden, true);
  applySnapshot({ ...hostedSnapshot, stats,
    swarmActivity: { privateCommits24h: 0, privateCommits7d: 0, privateActivityWindow: 'quiet' } });
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '2');
  assert.doesNotMatch(fields.kpiCommitsFoot.textContent, /private/i);
  assert.equal(fields.timelineNote.hidden, false);
});

test('view controls markup and responsive mobile CSS include time periods, facet selects, toggle and reset', () => {
  for (const id of ['viewbar', 'range-filter', 'custom-range', 'range-from', 'range-to',
    'filters-toggle', 'reset-filters', 'facets-panel', 'repo-filter', 'author-filter', 'type-filter', 'model-filter',
    'kpi-commits-scope', 'kpi-projects-scope']) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html missing #${id}`);
  }
  assert.ok(html.indexOf('id="viewbar"') < html.indexOf('id="kpis"'), 'viewbar must appear directly above #kpis');
  assert.match(css, /@media \(max-width: 680px\)/);
  assert.match(css, /\.viewbar\.is-facets-open \.facets-panel/);
  assert.match(css, /\.range-seg button \{[^}]*min-height:\s*40px/);
  assert.match(css, /\.focus-row \{[^}]*flex-wrap:\s*wrap/);
});

test('time period ranges, custom local-day bounds, and all commit type/author/model/repo facets filter accurately', () => {
  const now = new Date(2026, 3, 15, 14, 0, 0, 0).getTime();
  const iso = (ms) => new Date(ms).toISOString();
  const { S, fields, applySnapshot, matches, setRange, setCustomRange, setAuthor, setType, setModel, setProject,
    focusProject, clearFilters, projectCard } = browser(undefined, () => now);

  const repoA = 'github:example/alpha';
  const repoB = 'github:example/beta';
  const commits = [
    {
      sha: '1'.repeat(40), projectKey: repoA, projectName: 'Alpha', authorName: 'Alice',
      subject: 'feat: add custom range bar (#12)', prNumber: 12, isMain: true, isMerge: false,
      committedAt: iso(now - 20 * 60e3), originHost: 'primary', sourceHosts: ['primary'],
      provenance: { status: 'governed', harness: 'codex', model: 'gpt-5.4', overrideUsed: false, autoOffloaded: false }
    },
    {
      sha: '2'.repeat(40), projectKey: repoA, projectName: 'Alpha', authorName: 'Bob',
      subject: 'fix: harden auth check', prNumber: null, isMain: false, isMerge: true,
      committedAt: iso(now - 6 * 3600e3), originHost: 'paired', sourceHosts: ['primary', 'paired'],
      provenance: {
        status: 'governed', harness: 'claude', model: 'claude-opus-5-5', overrideUsed: true, autoOffloaded: true,
        matchSource: 'pr_merge_rollup', mergedPr: { number: 14, multiModel: true },
        contributors: [
          { status: 'governed', harness: 'claude', model: 'claude-opus-5-5', overrideUsed: true, autoOffloaded: true },
          { status: 'governed', harness: 'antigravity', model: 'gemini-4-neon' }
        ]
      }
    },
    {
      sha: '3'.repeat(40), projectKey: repoB, projectName: 'Beta', authorName: 'Alice',
      subject: 'add metrics panel', prNumber: null, isMain: true, isMerge: false,
      committedAt: iso(now - 5 * 86400e3), originHost: 'primary', sourceHosts: ['primary'],
      provenance: { status: 'manual' }
    },
    {
      sha: '4'.repeat(40), projectKey: repoB, projectName: 'Beta', authorName: 'Cara',
      subject: 'harden parser edge cases', prNumber: null, isMain: false, isMerge: false,
      committedAt: iso(now - 20 * 86400e3), originHost: 'primary', sourceHosts: ['primary'],
      provenance: { status: 'not_recorded' }
    },
    {
      sha: '5'.repeat(40), projectKey: repoB, projectName: 'Beta', authorName: 'Cara',
      subject: 'chore: archive old script', prNumber: null, isMain: true, isMerge: false,
      committedAt: iso(new Date(2026, 2, 1, 12, 0, 0, 0).getTime()), originHost: 'primary', sourceHosts: ['primary'],
      provenance: { status: 'manual' }
    }
  ];
  const projects = [
    { key: repoA, name: 'Alpha', lastCommitAt: commits[0].committedAt, commits1h: 1, commits24h: 2, commits7d: 2, commits30d: 2,
      summary: { mode: 'codex', text: 'Alpha summary preserved.' } },
    { key: repoB, name: 'Beta', lastCommitAt: commits[2].committedAt, commits1h: 0, commits24h: 0, commits7d: 1, commits30d: 2,
      summary: { mode: 'codex', text: 'Beta summary preserved.' } }
  ];
  const stats = {
    totalCommitsLoaded: 5, commits1h: 1, commits24h: 2, commits7d: 3, commits30d: 4, activeProjects24h: 1,
    governedCount: 2, manualCount: 2, ungovernedAgentCount: 0, notRecordedCount: 1, offloadedCount: 1,
    harnessBreakdown: [{ key: 'codex', count: 1 }, { key: 'claude', count: 1 }, { key: 'manual', count: 2 }, { key: 'not_recorded', count: 1 }]
  };
  applySnapshot({ revision: 1, generatedAt: iso(now), projects, commits, stats,
    hosts: [{ id: 'local', label: 'Primary', online: true }, { id: 'paired', label: 'Paired', online: true }] });

  // Time period slicing + local KPI reactivity
  assert.equal(fields.kpiCommitsScope.textContent, '24h');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '2');
  assert.equal(fields.resetFilters.hidden, true);

  setRange('1h');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['1']);
  assert.equal(fields.kpiCommitsScope.textContent, '1h');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '1');
  assert.equal(fields.kpiProjects.attrs.get('aria-label'), '1');
  assert.equal(fields.resetFilters.hidden, false);

  setRange('7d');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['1', '2', '3']);
  assert.equal(fields.kpiCommitsScope.textContent, '7d');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '3');
  assert.equal(fields.kpiProjects.attrs.get('aria-label'), '2');

  setRange('30d');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['1', '2', '3', '4']);
  assert.equal(fields.kpiCommitsScope.textContent, '30d');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '4');

  // Custom local calendar date bounds: 00:00:00.000 start through 23:59:59.999 end
  setCustomRange('2026-03-01', '2026-03-01');
  assert.equal(fields.customRange.hidden, false);
  assert.equal(fields.kpiCommitsScope.textContent, 'Custom');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['5']);
  const dayStart = { ...commits[4], committedAt: new Date(2026, 2, 1, 0, 0, 0, 0).toISOString() };
  const beforeStart = { ...commits[4], committedAt: new Date(2026, 1, 28, 23, 59, 59, 999).toISOString() };
  const dayEnd = { ...commits[4], committedAt: new Date(2026, 2, 1, 23, 59, 59, 999).toISOString() };
  const afterEnd = { ...commits[4], committedAt: new Date(2026, 2, 2, 0, 0, 0, 0).toISOString() };
  assert.equal(matches(dayStart), true);
  assert.equal(matches(beforeStart), false);
  assert.equal(matches(dayEnd), true);
  assert.equal(matches(afterEnd), false);

  clearFilters();
  assert.equal(fields.customRange.hidden, true);
  assert.equal(fields.resetFilters.hidden, true);

  // Every Type facet predicate
  const typeCases = [
    ['pr', ['1', '2']],
    ['merge', ['2']],
    ['override', ['2']],
    ['offloaded', ['2']],
    ['multi_model', ['2']],
    ['main', ['1', '3', '5']],
    ['branch', ['2', '4']],
    ['feat', ['1', '3']],
    ['fix', ['2', '4']]
  ];
  for (const [type, expected] of typeCases) {
    setType(type);
    assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), expected, `type=${type}`);
  }
  clearFilters();

  // Author & secondary contributor Model filters + live KPI & harness recomputation
  setAuthor('Alice');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['1', '3']);
  assert.equal(fields.kpiCommitsScope.textContent, 'Filtered');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '2');
  assert.match(fields.kpiCommitsFoot.textContent, /2\s+of\s+5\s+loaded/);
  assert.equal(fields.kpiProjects.attrs.get('aria-label'), '2');
  assert.equal(fields.kpiGoverned.attrs.get('aria-label'), '1');
  assert.equal(fields.kpiGovernedPct.textContent, '50%');
  assert.match(fields.harnessTotal.textContent, /Filtered · 2 of 5/);
  assert.equal(fields.filtersToggleLabel.textContent, 'Filters · 1');

  // Project card reflects matching count while preserving Last commit & Codex summary
  const alphaCard = projectCard(projects[0]);
  assert.equal(alphaCard.querySelector('.num').attrs.get('aria-label'), '1');
  assert.match(alphaCard.textContent, /Last commit 20m ago/);
  assert.match(alphaCard.textContent, /Alpha summary preserved/);

  clearFilters();
  setModel('gemini-4-neon');
  assert.deepEqual(commits.filter((c) => matches(c)).map((c) => c.sha[0]), ['2']);
  assert.equal(fields.kpiOffloaded.attrs.get('aria-label'), '1');
  assert.equal(fields.kpiOffloadedPct.textContent, '100%');
  assert.equal(fields.authorFilter.children[1].textContent, 'Alice (2)');
  assert.ok(fields.modelFilter.children.some((opt) => opt.value === 'gemini-4-neon' && /gemini-4-neon \(1\)/.test(opt.textContent)));

  // Bidirectional Project card <-> #repo-filter sync
  clearFilters();
  const card = projectCard(projects[0]);
  setProject(repoA);
  assert.equal(fields.repoFilter.value, repoA);
  assert.equal(card.attrs.get('aria-pressed'), 'true');
  assert.equal(card.classes.has('is-focused'), true);
  focusProject(repoA);
  assert.equal(S.filters.project, null);
  assert.equal(fields.repoFilter.value, '');
  assert.equal(card.attrs.get('aria-pressed'), 'false');
  assert.equal(card.classes.has('is-focused'), false);
});

test('public view period KPIs use multi-period swarmActivity, derive zero private facets, and strip stopwatch', () => {
  const now = Date.parse('2026-04-02T12:00:00Z');
  const { fields, applySnapshot, setRange, setAuthor } = browser(undefined, () => now);
  const pubCommit = {
    ...hostedCommit, authorName: 'Public Dev', committedAt: new Date(now - 10 * 60e3).toISOString(),
    provenance: { status: 'governed', harness: 'codex', model: 'gpt-5.4' }
  };
  const pubProject = { key: hostedCommit.projectKey, name: 'Ship', lastCommitAt: pubCommit.committedAt,
    commits1h: 1, commits24h: 2, commits7d: 5, commits30d: 9 };
  const swarmActivity = {
    publicCommits1h: 1, privateCommits1h: 2, totalCommits1h: 3,
    publicCommits24h: 2, privateCommits24h: 4, totalCommits24h: 6,
    publicCommits7d: 5, privateCommits7d: 10, totalCommits7d: 15,
    publicCommits30d: 9, privateCommits30d: 21, totalCommits30d: 30,
    privateActivityWindow: 'active_15m', privateActiveRecently: true
  };
  applySnapshot({
    ...hostedSnapshot, generatedAt: new Date(now).toISOString(),
    projects: [pubProject], commits: [pubCommit], swarmActivity,
    stopwatch: [{ id: 'sw-1', label: 'Should stay hidden on public view' }],
    scorecard: {
      windowDays: 30, attributedCommits: 10, totalCommits: 12, totalQaPasses: 2, qaCoveredCommits: 8,
      byTier: [{ tier: 'code', commits: 10, cleanFirstPassRatePct: 90, qaPassRatePct: 100, reworkRatePct: 10, routingSignal: 'boost' }],
      byModel: [{ tier: 'code', modelId: 'claude/claude-opus-5-5', effort: 'medium', commits: 10, cleanFirstPassRatePct: 90, qaPassRatePct: 100, reworkRatePct: 10, regressionRatePct: 0, qualityScore: 95, routingMultiplier: 1.12, routingSignal: 'boost' }]
    },
    stats: { totalCommitsLoaded: 1, commits1h: 1, commits24h: 2, commits7d: 5, commits30d: 9, activeProjects24h: 1, governedCount: 1 }
  });

  assert.equal(fields.swBlock.hidden, true);
  assert.equal(fields.scBlock.hidden, true);
  setRange('1h');
  assert.equal(fields.kpiCommitsScope.textContent, '1h');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '3');
  assert.match(fields.kpiCommitsFoot.textContent, /1 public · 2 private \(local only\).*24h 6 total.*Private activity · <15m/);

  setRange('30d');
  assert.equal(fields.kpiCommitsScope.textContent, '30d');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '30');
  assert.match(fields.kpiCommitsFoot.textContent, /9 public · 21 private \(local only\).*7d 15 total.*Private activity · <15m/);

  // Facets strictly derived from public snapshot only
  assert.deepEqual(fields.repoFilter.children.map((o) => o.value), ['', hostedCommit.projectKey]);
  assert.deepEqual(fields.authorFilter.children.map((o) => o.value), ['', 'Public Dev']);
  assert.deepEqual(fields.modelFilter.children.map((o) => o.value), ['', 'gpt-5.4']);

  // Applying a facet filter switches KPIs to Filtered mode over loaded public commits
  setAuthor('Public Dev');
  assert.equal(fields.kpiCommitsScope.textContent, 'Filtered');
  assert.equal(fields.kpiCommits.attrs.get('aria-label'), '1');
  assert.match(fields.kpiCommitsFoot.textContent, /1\s+of\s+1\s+loaded/);
  assert.doesNotMatch(fields.kpiCommitsFoot.textContent, /private/i);
});

test('URL query round-trip parses, prunes invalid/private params without leaking, renders all chips, and handles live SSE arrivals', () => {
  const now = Date.parse('2026-04-02T12:00:00Z');
  const query = '?range=7d&repo=github:example/private-hidden&author=Ghost&type=pr&model=gpt-5.4&status=governed&harness=codex&host=paired&q=public';
  const { S, fields, location, readUrlState, applySnapshot, setAuthor, setProject, clearFilters, onCommit } = browser(undefined, () => now, { search: query });

  readUrlState();
  assert.equal(S.filters.range, '7d');
  assert.equal(S.filters.project, 'github:example/private-hidden');
  assert.equal(S.filters.author, 'Ghost');
  assert.equal(S.filters.type, 'pr');
  assert.equal(S.filters.model, 'gpt-5.4');
  assert.equal(S.filters.status, 'governed');
  assert.equal(S.filters.harness.has('codex'), true);
  assert.equal(S.filters.host.has('paired'), true);
  assert.equal(S.filters.q, 'public');

  const c1 = {
    ...hostedCommit, sha: 'a'.repeat(40), authorName: 'Public Dev', prNumber: 9,
    committedAt: new Date(now - 30 * 60e3).toISOString(),
    provenance: { status: 'governed', harness: 'codex', model: 'gpt-5.4' }
  };
  applySnapshot({
    ...hostedSnapshot, generatedAt: new Date(now).toISOString(),
    projects: [{ key: hostedCommit.projectKey, name: 'Ship', lastCommitAt: c1.committedAt, commits7d: 1 }],
    commits: [c1]
  });

  // Unavailable/private repo & author from URL are pruned and removed from URL + chips
  assert.equal(S.filters.project, null);
  assert.equal(S.filters.author, '');
  assert.ok(!location.search.includes('private-hidden'));
  assert.ok(!location.search.includes('Ghost'));
  assert.match(location.search, /range=7d/);
  assert.match(location.search, /type=pr/);
  assert.match(location.search, /model=gpt-5\.4/);
  assert.match(location.search, /q=public/);

  // Focus row renders removable chips for every active filter + Clear all
  setProject(hostedCommit.projectKey);
  setAuthor('Public Dev');
  const focusText = fields.focusRow.textContent;
  for (const label of ['Range:', 'Repo:', 'Author:', 'Type:', 'Model:', 'Status:', 'Harness:', 'Host:', 'Search:', 'Clear all']) {
    assert.ok(focusText.includes(label), `focusRow missing chip ${label}`);
  }
  assert.equal(fields.filtersToggleLabel.textContent, 'Filters · 4');

  // Live SSE commit refreshes facet options without resetting active selection and counts non-matching arrivals in S.hiddenArrivals
  const hiddenCommit = {
    ...hostedCommit, sha: 'b'.repeat(40), authorName: 'New Arrival', prNumber: null,
    subject: 'Different commit', committedAt: new Date(now - 1000).toISOString(),
    provenance: { status: 'governed', harness: 'claude', model: 'claude-opus-5-5' }
  };
  assert.equal(S.hiddenArrivals, 0);
  onCommit({ commit: hiddenCommit });
  assert.equal(S.filters.author, 'Public Dev');
  assert.equal(S.filters.model, 'gpt-5.4');
  assert.equal(S.hiddenArrivals, 1);
  assert.ok(fields.authorFilter.children.some((opt) => opt.value === 'New Arrival'));
  assert.ok(fields.modelFilter.children.some((opt) => opt.value === 'claude-opus-5-5'));

  // Clearing filters removes query string cleanly
  clearFilters();
  assert.equal(location.search, '');
  assert.equal(fields.focusRow.hidden, true);
  assert.equal(fields.resetFilters.hidden, true);
  assert.equal(S.hiddenArrivals, 0);
});

test('local view renders Model Outcome Scorecard with tier cards and model table', () => {
  const now = Date.parse('2026-04-02T12:00:00Z');
  const { fields, applySnapshot } = browser(undefined, () => now);
  applySnapshot({
    revision: 1,
    generatedAt: new Date(now).toISOString(),
    trackingStartedAt: new Date(now).toISOString(),
    hosts: [{ id: 'local', label: 'Local', online: true }],
    projects: [],
    commits: [],
    stats: { totalCommitsLoaded: 0, commits24h: 0, activeProjects24h: 0, governedCount: 0, harnessBreakdown: [] },
    scorecard: {
      windowDays: 30,
      attributedCommits: 10,
      totalCommits: 12,
      totalQaPasses: 2,
      qaCoveredCommits: 8,
      byTier: [
        { tier: 'code', commits: 10, cleanFirstPassRatePct: 90, qaPassRatePct: 100, reworkRatePct: 10, routingSignal: 'boost' }
      ],
      byModel: [
        {
          tier: 'code',
          modelId: 'claude/claude-opus-5-5',
          effort: 'medium',
          commits: 10,
          cleanFirstPassRatePct: 90,
          qaPassRatePct: 100,
          reworkRatePct: 10,
          regressionRatePct: 0,
          qualityScore: 94.5,
          routingMultiplier: 1.116,
          routingSignal: 'boost'
        }
      ]
    }
  });
  assert.equal(fields.scBlock.hidden, false);
  assert.match(fields.scMeta.textContent, /30d window · 10 attributed \/ 12 landed commits · 2 QA passes/);
  assert.match(fields.scBody.textContent, /claude\/claude-opus-5-5:medium/);
  assert.match(fields.scBody.textContent, /90\.0%/);
  assert.match(fields.scBody.textContent, /1\.116x/);
});
