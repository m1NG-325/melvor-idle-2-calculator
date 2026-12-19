const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createDesktopAccount } = require('../desktop-account.cjs');

test('desktop recovers an old truncated startup record and reuses the live instance', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { acquireDesktopRun } = require('../desktop-startup.cjs');
  const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'calculator-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'calculator-running.json');
  await fs.writeFile(file, '{"pid":');
  await fs.utimes(file, new Date(0), new Date(0));
  const owner = await acquireDesktopRun(root);
  const url = 'http://127.0.0.1:1234/abcd/';
  owner.report(url);
  assert.deepEqual(await acquireDesktopRun(root), { existing: url });
  owner.release();
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('remembering a desktop account is opt-in, restores on restart, and clears on sign-out', async () => {
  const login = { username: 'CaseSensitive', password: 'fixture-only-password' };
  let saved;
  const storage = {
    read: async () => saved,
    save: async data => { saved = data; },
    clear: async () => { saved = undefined; }
  };
  let calls = 0;
  const upstream = async (url, options) => {
    if (url.endsWith('/sign-out')) return Response.json({ success: true });
    assert(url.endsWith('/sign-in/username'));
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), login);
    calls++;
    return Response.json({ user: { username: login.username }, session: { token: 'fixture-token' } },
      { headers: { 'Set-Cookie': '__Secure-melvor2calc.session_token=fixture-cookie' } });
  };
  const host = '127.0.0.1:8080';
  async function call(handle, route, data) {
    const request = require('node:stream').Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
    request.method = data ? 'POST' : 'GET';
    request.headers = { origin: 'http://' + host, 'x-calculator-account': '1', 'content-type': 'application/json' };
    return handle(route, host, request, null, (_, body) => JSON.parse(JSON.stringify(body)));
  }
  const first = createDesktopAccount(upstream, undefined, storage);
  await call(first, 'login', login);
  assert.equal(saved, undefined);
  await call(first, 'login', { ...login, remember: true });
  assert.deepEqual(saved, login);
  const reopened = createDesktopAccount(upstream, undefined, storage);
  assert.deepEqual(await call(reopened, 'session'), { user: null });
  assert.deepEqual(await call(reopened, 'restore', {}), { user: { username: login.username } });
  assert.equal(calls, 3);
  await call(reopened, 'logout', {});
  assert.equal(saved, undefined);
  assert.deepEqual(await call(createDesktopAccount(upstream, undefined, storage), 'restore', {}), { user: null });
  assert.equal(calls, 3);
});

test('desktop username authentication keeps credentials and the upstream session out of local responses', async t => {
  const cookie = '__Secure-melvor2calc.session_token=private-signed-value';
  const user = { username: 'sample', name: 'Sample' };
  const calls = [];
  let offline = false;
  let accountChanges = 0;
  const handle = createDesktopAccount(async (url, options) => {
    calls.push({ url, ...options });
    if (url.endsWith('/api/preferences')) return Response.json({ account: 'account-id', settings: { language: 'zh' } });
    const route = url.split('/api/auth/')[1];
    if (offline && route === 'sign-out') throw new Error('offline test');
    if (route === 'get-session') return Response.json({ user, session: { token: 'private-token' } });
    if (route === 'sign-out') return Response.json({ success: true });
    if (route === 'claim-username') return Response.json({ user: { username: 'sample' } });
    return Response.json({ user: { ...user, email: 'internal@accounts.invalid' }, token: 'private-token' }, { headers: {
      'Set-Cookie': 'unrelated=1; Expires=Wed, 25 Nov 2026 00:00:00 GMT, ' + cookie + '; Secure; HttpOnly'
    } });
  }, () => accountChanges++);
  const server = createServer((req, res) => {
    void handle(req.url.slice(1), req.headers.host, req, res, (response, body, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const authHeader = { 'X-Calculator-Account': '1' };
  const request = (route, data, origin = base) => fetch(base + '/' + route, data === undefined
    ? { headers: authHeader } : {
      method: 'POST', body: JSON.stringify(data),
      headers: { ...authHeader, 'Content-Type': 'application/json', Origin: origin }
    });

  assert.deepEqual(await (await request('session')).json(), { user: null });
  assert.equal((await fetch(base + '/session')).status, 403);
  assert.equal((await request('login', { ...user, password: 'password' }, 'https://example.test')).status, 403);
  assert.equal((await request('register', { ...user, password: 'short' })).status, 400);
  assert.equal((await request('register', { ...user, password: 'x'.repeat(9000) })).status, 400);
  assert.equal(calls.length, 0);

  const registration = { ...user, password: 'test-password', save: 'not forwarded', callbackURL: 'https://example.test' };
  const reply = await request('register', registration);
  assert.deepEqual(await reply.json(), { user });
  assert.equal(reply.headers.get('set-cookie'), null);
  assert.deepEqual(JSON.parse(calls[0].body), { username: user.username, password: registration.password });
  assert.equal(calls[0].url, 'https://melvor2calc.pages.dev/api/auth/sign-up/username');
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(await (await request('session')).json(), { user });
  assert.equal(calls[1].headers.Cookie, cookie);
  assert.deepEqual(await (await request('logout', {})).json(), { ok: true });
  assert.equal(calls[2].url, 'https://melvor2calc.pages.dev/api/auth/sign-out');
  assert.equal(calls[2].headers.Cookie, cookie);
  assert.deepEqual(await (await request('session')).json(), { user: null });
  assert.deepEqual(await (await request('login', { ...user, password: 'test-password' })).json(), { user });
  assert.equal(calls[3].url, 'https://melvor2calc.pages.dev/api/auth/sign-in/username');
  assert.deepEqual(await (await request('claim', { username: 'sample' })).json(), { user: { username: 'sample' } });
  assert.equal(calls[4].url, 'https://melvor2calc.pages.dev/api/auth/claim-username');
  assert.equal(calls[4].headers.Cookie, cookie);
  await request('login', { username: 'legacy@example.test', password: 'test-password' });
  assert.equal(calls[5].url, 'https://melvor2calc.pages.dev/api/auth/sign-in/email');
  assert.deepEqual(JSON.parse(calls[5].body), { email: 'legacy@example.test', password: 'test-password' });

  assert.equal((await request('preferences', {}, 'https://example.test')).status, 403);
  assert.deepEqual(await (await request('preferences')).json(), { account: 'account-id', settings: { language: 'zh' } });
  assert.equal(calls[6].url, 'https://melvor2calc.pages.dev/api/preferences');
  assert.equal(calls[6].headers.Cookie, cookie);
  await request('preferences', { account: 'account-id', settings: { language: 'zh' } });
  assert.equal(calls[7].headers.Origin, 'https://melvor2calc.pages.dev');
  assert.deepEqual(JSON.parse(calls[7].body), { account: 'account-id', settings: { language: 'zh' } });
  offline = true;
  const beforeLogout = accountChanges;
  assert.deepEqual(await (await request('logout', {})).json(), { ok: true });
  assert.equal(handle.cookie(), undefined);
  assert.equal(accountChanges, beforeLogout + 1);
  assert.deepEqual(await (await request('session')).json(), { user: null });
});

test('desktop detects copied live records and unavailable legacy calculator pages', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { acquireDesktopRun } = require('../desktop-startup.cjs');
  const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'calculator-move-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const other = path.join(root, 'new');
  await fs.mkdir(other);
  let status = 200;
  const server = createServer((req, res) => res.writeHead(status).end());
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/abcd/';
  const owner = await acquireDesktopRun(root);
  owner.report(url);
  const file = path.join(other, 'calculator-running.json');
  await fs.copyFile(path.join(root, 'calculator-running.json'), file);
  await assert.rejects(acquireDesktopRun(other), /old folder/);
  owner.release();
  await fs.writeFile(file, JSON.stringify({ pid: process.pid, url }));
  assert.deepEqual(await acquireDesktopRun(other), { existing: url });
  for (status of [422, 503]) await assert.rejects(acquireDesktopRun(other), /old folder/);
});
