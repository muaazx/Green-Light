import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createBackend } from '../src/backend.ts';
import { loadConfig } from '../src/config.ts';
import { createGmailProvider, gmailDatabase } from '../src/email/gmail.ts';

test('dashboard login, Gmail connection, disconnect, and logout work behind the HTTPS proxy', async t => {
  const config = loadConfig({
    GOOGLE_CLIENT_ID: 'fictional-client', GOOGLE_CLIENT_SECRET: 'fictional-secret',
    GOOGLE_REDIRECT_URI: 'https://greenlight-agent.onrender.com/oauth/google/callback',
    GMAIL_ACCOUNT_EMAIL: 'owner@example.test', GMAIL_OWNER_PASSWORD: 'test-owner-password',
    SUPABASE_URL: 'https://greenlinetest.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fictional',
  });
  let row: object | undefined;
  let revoked: string | null = null;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    switch (url.hostname) {
      case 'oauth2.googleapis.com':
        if (url.pathname === '/revoke') {
          revoked = new URLSearchParams(String(init?.body)).get('token');
          return new Response(null, { status: 503 });
        }
        return Response.json({ access_token: 'example-access', refresh_token: 'example-refresh', expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send' });
      case 'gmail.googleapis.com':
        return Response.json({ emailAddress: 'owner@example.test' });
      case 'greenlinetest.supabase.co':
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        assert.equal(url.pathname, '/rest/v1/gmail_connection');
        if (init?.method === 'POST') {
          row = JSON.parse(String(init.body));
          return new Response(null, { status: 204 });
        }
        const rows = row ? [row] : [];
        if (init?.method === 'DELETE') row = undefined;
        return Response.json(rows);
      default: assert.fail('Unexpected dependency');
    }
  };
  const server = createBackend(config, { transport });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxyHeaders = { Host: 'greenlight-agent.onrender.com', 'X-Forwarded-Proto': 'https' };
  const get = (path: string, cookie?: string) =>
    fetch(base + path, { headers: { ...proxyHeaders, ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual' });
  const post = (path: string, data: Record<string, string>, cookie?: string, overrides?: Record<string, string>) => fetch(base + path, {
    method: 'POST', body: new URLSearchParams(data),
    headers: {
      ...proxyHeaders, Origin: 'https://greenlight-agent.onrender.com',
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { Cookie: cookie } : {}), ...overrides,
    },
    redirect: 'manual',
  });
  assert.equal((await get('/dashboard')).headers.get('location'), '/login');
  assert.equal((await get('/connect')).headers.get('location'), '/login');
  const wrong = await post('/login', { password: 'wrong' });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /The password was incorrect/);
  assert.equal((await post('/login', { password: 'test-owner-password' }, undefined, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post('/login', { password: 'test-owner-password' }, undefined, { 'X-Forwarded-Proto': 'http' })).status, 403);
  const opaque = await post('/login', { password: 'test-owner-password' }, undefined, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(opaque.status, 302);
  const login = await post('/login', { password: '  test-owner-password  ' });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/dashboard');
  const issued = login.headers.get('set-cookie')!;
  for (const attribute of ['HttpOnly', 'SameSite=Lax', 'Secure', 'Path=/']) assert.ok(issued.includes(attribute));
  const session = issued.split(';')[0];
  assert.equal((await get('/dashboard', session + 'x')).headers.get('location'), '/login');
  assert.equal((await get('/connect', session)).headers.get('location'), '/dashboard');
  const disconnected = await (await get('/dashboard', session)).text();
  assert.match(disconnected, />Disconnected</);
  assert.match(disconnected, />Connect Gmail</);
  assert.match(disconnected, /Google Calendar.*LinkedIn Publishing/s);
  const csrf = /name="csrf" value="([^"]+)"/.exec(disconnected)![1];
  const start = await post('/dashboard/integrations/google/connect', { csrf }, session);
  const consent = new URL(start.headers.get('location')!);
  assert.equal(consent.hostname, 'accounts.google.com');
  const oauthCookie = start.headers.get('set-cookie')!.split(';')[0];
  const callback = await get('/oauth/google/callback?code=fictional&state=' + consent.searchParams.get('state'), oauthCookie);
  assert.equal(callback.headers.get('location'), '/dashboard?connected=google');
  const connected = await (await get('/dashboard?connected=google', session)).text();
  assert.match(connected, /Gmail connected/);
  assert.match(connected, /owner@example.test/);
  assert.match(connected, />Reconnect</);
  assert.doesNotMatch(connected, /example-(access|refresh)|fictional-secret/);
  assert.equal((await post('/dashboard/integrations/google/disconnect', {}, session)).status, 403);
  const disconnect = await post('/dashboard/integrations/google/disconnect', { csrf }, session);
  assert.equal(disconnect.headers.get('location'), '/dashboard?disconnected=google');
  assert.equal(row, undefined);
  assert.equal(revoked, 'example-refresh');
  const gmail = createGmailProvider(config.gmail!, gmailDatabase(config.supabase!, config.gmail!.clientSecret, transport), async () => {
    assert.fail('A disconnected poller must not call Gmail');
  });
  assert.deepEqual(await gmail.readInbox!(), []);
  const cleared = await (await get('/dashboard?disconnected=google', session)).text();
  assert.match(cleared, /Gmail disconnected/);
  assert.match(cleared, />Connect Gmail</);
  const logout = await post('/logout', { csrf }, session);
  assert.equal(logout.headers.get('location'), '/login');
  assert.match(logout.headers.get('set-cookie')!, /^greenline_admin=;/);
  assert.equal((await get('/health')).status, 200);
  assert.equal((await get('/ready')).status, 200);
});
