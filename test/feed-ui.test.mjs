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
    this.style = { setProperty: (key, value) => { this.style[key] = value; } };
    this.classList = { add() {}, toggle() {} };
    this.isConnected = true;
  }
  setAttribute(key, value) { this.attrs.set(key, value); }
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
      const matches = selector.startsWith('.') ? node.attrs.get('class')?.split(' ').includes(selector.slice(1)) : node.tag === selector;
      return [...(matches ? [node] : []), ...node.querySelectorAll(selector)];
    });
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(event, listener) { this.listeners.set(event, listener); }
  get firstElementChild() { return this.children.find((node) => node instanceof TestElement); }
  set textContent(text) { this.replaceChildren(text); }
  get textContent() { return this.children.map((node) => node instanceof TestElement ? node.textContent : node).join(' '); }
}

function browser(fetch, now = Date.now) {
  const fields = new Proxy({}, { get: (target, key) => target[key] ??= new TestElement('div') });
  const context = {
    fields, document: { documentElement: new TestElement('html'), createElement: (tag) => new TestElement(tag),
      createElementNS: (_, tag) => new TestElement(tag),
      querySelectorAll: () => fields.pgrid.querySelectorAll('time').filter((node) => 'ts' in node.dataset) },
    Date: class extends Date { static now() { return now(); } },
    window: { matchMedia: () => ({ matches: true }) }, Node: TestElement, Element: TestElement,
    EventSource: class {
      static CLOSED = 2;
      listeners = new Map();
      addEventListener(name, handler) { this.listeners.set(name, handler); }
      close() { this.readyState = 2; }
    },
    clearTimeout, requestAnimationFrame: () => {}, console, fetch
  };
  const script = js.slice(0, js.lastIndexOf("  if (document.readyState === 'loading')")) + `
    $ = fields;
    renderTimeline = () => {};
    renderProjects = () => {};
    globalThis.ui = { S, buildCommit, matches, toggleDrawer, upsertCommit, connect, keyOf, applySnapshot, tick,
      projectCard: (p) => {
        const card = buildProjectCard(p);
        fillProjectCard(card, p, {});
        fields.pgrid.replaceChildren(card.el);
        return card.el;
      } };
  })();`;
  new Script(script).runInNewContext(context);
  return { ...context.ui, fields };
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
