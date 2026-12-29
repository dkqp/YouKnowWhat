import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOperatorAuth } from '../src/operator-auth.mjs';
import { publicIngress } from '../src/public-ingress.mjs';
import { buildApp } from '../src/server.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('public login protects operating routes, keeps bootstrap private, and revokes sessions after account changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ykw-admin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'admin.sqlite');
  const store = createOperatorAuth(path);
  assert.equal(await store.initialize(), true);
  assert.equal(await store.initialize(), false);
  store.close();
  const initial = await readFile(path + '.initial', 'utf8');
  const privateOrigin = 'https://private.example.test:11443';
  const publicOrigin = 'https://site.example.test';
  const privatePassword = 'fixture-private-password';
  const basic = 'Basic ' + Buffer.from('operator:' + privatePassword).toString('base64');
  const { server } = buildApp({
    PUBLIC_ORIGIN: privateOrigin, PUBLIC_SITE_ORIGIN: publicOrigin, PUBLIC_ADMIN_ENABLED: 'true',
    ADMIN_DB_PATH: path, DB_PATH: ':memory:', OPERATOR_PASSWORD: privatePassword, CONTACT_EMAIL: 'operator@example.test',
  }, async () => assert.fail('auth checks sent an external request'));
  const [handler] = server.listeners('request');
  const publicUrl = await listen(t, createServer(publicIngress(handler, true)));
  const privateUrl = await listen(t, createServer((req, res) => handler(req, res, 'tailnet')));
  const request = (route, options) => fetch(publicUrl + route, { redirect: 'manual', ...options });
  const json = (body, cookie, origin = publicOrigin) => ({ method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json', Cookie: cookie ?? '',
  }, body: JSON.stringify(body) });
  const login = (username, password, origin = publicOrigin) => request('/admin/login', {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ username, password }),
  });
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/operator')).headers.get('location'), '/admin/login');
  const loginPage = await request('/admin/login');
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get('referrer-policy'), 'same-origin');
  assert.equal((await request('/')).headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await request('/operator.css')).status, 200);
  assert.equal((await request('/operator.js')).status, 401);
  assert.equal((await request('/ops/inbox', { headers: { Authorization: basic, 'tailscale-user-login': 'operator@example.test' } })).status, 401);
  assert.equal((await login('admin', initial, 'https://not-the-console.example')).status, 403);
  assert.equal((await login('admin', initial, 'null')).status, 403);
  const failedLogin = await login('admin', 'bad-password-fixture');
  assert.equal(failedLogin.status, 401);
  assert.equal(failedLogin.headers.get('referrer-policy'), 'same-origin');
  const signedIn = await login('admin', initial);
  assert.equal(signedIn.status, 303);
  const setCookie = signedIn.headers.get('set-cookie');
  for (const directive of ['__Host-ykw-admin=', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(setCookie.includes(directive));
  const cookie = setCookie.split(';')[0];
  assert.equal((await request('/ops/usage', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/ops/admin/initial', json({}, cookie))).status, 404);
  const privateClaim = () => fetch(privateUrl + '/ops/admin/initial', {
    ...json({}, null, privateOrigin), headers: { Authorization: basic, Origin: privateOrigin, 'Content-Type': 'application/json' },
  });
  assert.deepEqual(await (await privateClaim()).json(), { username: 'admin', password: initial });
  assert.equal((await privateClaim()).status, 404);
  assert.equal((await request('/ops/reply-settings', json({}, cookie, 'https://other.example'))).status, 403);
  assert.equal((await request('/auth/x/callback', { headers: { Cookie: cookie } })).status, 404);

  const replace = { currentPassword: initial, newUsername: 'owner', newPassword: 'replacement-password-fixture' };
  assert.equal((await request('/ops/admin/password', json(replace, cookie))).status, 200);
  assert.equal((await request('/ops/inbox', { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await login('admin', initial)).status, 401);
  const relogin = await login('owner', replace.newPassword);
  assert.equal(relogin.status, 303);
  const newCookie = relogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/ops/admin/logout', json({}, newCookie))).status, 200);
  assert.equal((await request('/ops/inbox', { headers: { Cookie: newCookie } })).status, 401);
});
