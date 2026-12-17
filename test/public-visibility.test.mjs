import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicVisibilityGate } from '../src/feed/public-visibility.js';

const slug = 'example/public-repo';
const key = 'github:' + slug;
const repo = { full_name: 'Example/Public-Repo', private: false, visibility: 'Public' };
const stdout = (metadata = repo, status = 200) => ({ stdout: `HTTP/2.0 ${status}\r\n\r\n${JSON.stringify(metadata)}` });
const check = (gate) => gate.verifyRepoPublic(slug).then((result) => result.public);

test('visibility requires matching public metadata from both GitHub endpoints at startup', async (t) => {
  const requests = [];
  const gate = new PublicVisibilityGate({ publicProjects: [key, 'local:sample'] }, {
    execGh: async (args) => {
      assert.deepEqual(args, ['api', 'repos/' + slug, '--hostname', 'github.com', '--include']);
      requests.push('authenticated');
      return stdout();
    },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.github.com/repos/' + slug);
      assert.deepEqual(options.headers, { Accept: 'application/vnd.github+json', 'User-Agent': 'orca-usage-governor' });
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      requests.push('anonymous');
      return Response.json(repo);
    }
  });
  t.after(() => gate.stop());
  assert.equal(gate.isPublic(key), false);
  await gate.start();
  assert.equal(gate.isPublic(key), true);
  assert.equal(gate.isPublic('local:sample'), false);
  assert.deepEqual(requests, ['authenticated', 'anonymous']);
});

test('CLI, HTTP, parsing and repository identity errors fail closed', async (t) => {
  const failures = [
    { cli: async () => { throw new Error('CLI failure'); } },
    { cli: async () => ({ stdout: 'invalid JSON' }) },
    ...[201, 403, 404].map((status) => ({ cli: async () => stdout(repo, status) })),
    { cli: async () => stdout({ ...repo, private: true }) },
    { cli: async () => stdout({ ...repo, visibility: 'internal' }) },
    { cli: async () => stdout({ ...repo, full_name: 'example/other-repo' }) },
    { anon: async () => { throw new Error('network failure'); } },
    ...[403, 404, 500, 304].map((status) => ({ anon: async () => new Response(null, { status }) })),
    { anon: async () => new Response('invalid JSON') },
    { anon: async () => Response.json({ ...repo, private: 'false' }) },
    { anon: async () => Response.json({ ...repo, visibility: undefined }) },
    { anon: async () => Response.json({ ...repo, full_name: 'example/other-repo' }) }
  ];
  for (const [index, { cli, anon }] of failures.entries()) {
    const gate = new PublicVisibilityGate({}, {
      execGh: cli ?? (async () => stdout()),
      fetchImpl: anon ?? (async () => Response.json(repo))
    });
    t.after(() => gate.stop());
    assert.equal(await check(gate), false, 'failure case ' + index);
  }
});

test('ETag revalidation works only while public, and recovery requires a fresh anonymous 200', async (t) => {
  let time = 0;
  let privateRepo = false;
  let status = 200;
  let authChecks = 0;
  const validators = [];
  const gate = new PublicVisibilityGate({ anonymousVerifyIntervalMs: 50 }, {
    now: () => time,
    execGh: async () => { authChecks++; return stdout({ ...repo, private: privateRepo }); },
    fetchImpl: async (_, { headers }) => {
      validators.push(headers['If-None-Match']);
      return status === 200 ? Response.json(repo, { headers: { ETag: '"sample"' } }) : new Response(null, { status });
    }
  });
  t.after(() => gate.stop());
  assert.equal(await check(gate), true);
  time = 49;
  assert.equal(await check(gate), true);
  time = 50;
  status = 304;
  assert.equal(await check(gate), true);
  time = 100;
  status = 404;
  assert.equal(await check(gate), false);
  status = 304;
  assert.equal(await check(gate), false);
  status = 200;
  assert.equal(await check(gate), true);
  privateRepo = true;
  assert.equal(await check(gate), false);
  privateRepo = false;
  status = 404;
  assert.equal(await check(gate), false);
  status = 200;
  assert.equal(await check(gate), true);
  assert.equal(authChecks, 9);
  assert.deepEqual(validators, [undefined, '"sample"', '"sample"', undefined, undefined, undefined, undefined]);
});

test('visibility times out and aborts an unanswered CLI or anonymous request', async (t) => {
  for (const timeoutCli of [true, false]) {
    let timer, pendingSignal;
    let started;
    const pending = new Promise((resolve) => { started = resolve; });
    const hang = ({ signal }) => {
      pendingSignal = signal;
      started();
      return new Promise(() => {});
    };
    const gate = new PublicVisibilityGate({}, {
      execGh: timeoutCli ? (_, options) => hang(options) : async () => stdout(),
      fetchImpl: (_, options) => hang(options),
      timers: { setTimeout(fn) { timer = fn; return 1; }, clearTimeout() {} }
    });
    t.after(() => gate.stop());
    const result = check(gate);
    await pending;
    timer();
    assert.equal(await result, false);
    assert.equal(pendingSignal.aborted, true);
  }
});
