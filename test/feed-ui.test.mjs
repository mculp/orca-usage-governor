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
  assert.match(js, /\$\{API\}\/commit\/\$\{encodeURIComponent\(c\.projectKey\)\}\/\$\{encodeURIComponent\(c\.sha\)\}/);
  assert.match(js, /\$\{API\}\/refresh`, \{ method: 'POST' \}/);
  for (const event of ['connected', 'commit', 'commit_updated', 'project_updated', 'hosts_updated', 'heartbeat']) {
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

test('live PR updates render all contributor badges and reasons, keep the drawer open, and enable secondary filters', async () => {
  const fields = new Proxy({}, { get: (target, key) => target[key] ??= new TestElement('div') });
  const context = {
    fields, document: { documentElement: new TestElement('html'), createElement: (tag) => new TestElement(tag),
      createElementNS: (_, tag) => new TestElement(tag) },
    window: { matchMedia: () => ({ matches: true }) }, Node: TestElement, Element: TestElement,
    EventSource: class {
      listeners = new Map();
      addEventListener(name, handler) { this.listeners.set(name, handler); }
    },
    clearTimeout, requestAnimationFrame: () => {}, console
  };
  const script = js.slice(0, js.lastIndexOf("  if (document.readyState === 'loading')")) + `
    $ = fields;
    renderTimeline = () => {};
    renderProjects = () => {};
    globalThis.ui = { S, buildCommit, matches, toggleDrawer, upsertCommit, connect, keyOf };
  })();`;
  new Script(script).runInNewContext(context);
  const { S, buildCommit, matches, toggleDrawer, upsertCommit, connect, keyOf } = context.ui;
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
