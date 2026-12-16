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
  for (const event of ['connected', 'commit', 'project_updated', 'hosts_updated', 'heartbeat']) {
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
