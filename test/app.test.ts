import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

async function localApp(t: TestContext, ...args: Parameters<typeof createApp>) {
  const server = createApp(...args);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('health responds locally while readiness requires Supabase', async t => {
  const url = await localApp(t, loadConfig({}));
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const response = await fetch(`${url}/ready`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { supabase: 'unconfigured' });
});

test('readiness probes the migrated Supabase table without fetching data', async t => {
  const config = loadConfig({
    SUPABASE_URL: 'https://greenlinetest.supabase.co',
    SUPABASE_SECRET_KEY: 'sb_secret_fictional',
  });
  const calls: { url: string; method?: string; key: string | null }[] = [];
  let upstreamStatus = 200;
  const transport: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method, key: new Headers(init?.headers).get('apikey') });
    return new Response(null, { status: upstreamStatus });
  };
  const url = await localApp(t, config, transport);
  const ready = await fetch(`${url}/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { supabase: 'ok' });
  assert.deepEqual(calls, [{
    url: 'https://greenlinetest.supabase.co/rest/v1/incoming_emails?select=id&limit=1',
    method: 'HEAD',
    key: 'sb_secret_fictional',
  }]);
  upstreamStatus = 401;
  const unavailable = await fetch(`${url}/ready`);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { supabase: 'unavailable' });
});

test('Meta challenge and signed sandbox button require the configured owner and sender', async t => {
  const config = loadConfig({
    META_APP_SECRET: 'synthetic-app-secret',
    META_WEBHOOK_VERIFY_TOKEN: 'synthetic-verify-token',
    WHATSAPP_PHONE_NUMBER_ID: '123456',
    WHATSAPP_OWNER_ID: '15550100123',
  });
  const actions: string[] = [];
  const url = `${await localApp(t, config, fetch, action => actions.push(action))}/webhooks/whatsapp`;
  const challenge = await fetch(`${url}?hub.mode=subscribe&hub.verify_token=synthetic-verify-token&hub.challenge=1234`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '1234');
  assert.equal((await fetch(`${url}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1234`)).status, 403);

  const message = {
    from: '15550100123',
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'greenline-probe:approve' } },
  };
  const payload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [
      { field: 'messages', value: { metadata: { phone_number_id: '999' }, messages: [message] } },
      { field: 'messages', value: {
        metadata: { phone_number_id: '123456' },
        messages: [message, { ...message, from: '15550100124' }],
      } },
    ] }],
  });
  const hash = createHmac('sha256', 'synthetic-app-secret').update(payload).digest('hex');
  const signed = (body: string, signature: string) => fetch(url, {
    method: 'POST', body, headers: { 'x-hub-signature-256': signature },
  });
  assert.equal((await signed(payload + '\n', `sha256=${hash}`)).status, 401);
  assert.equal((await signed(payload, `sha256=${hash}=junk`)).status, 401);
  assert.deepEqual(actions, []);
  assert.equal((await signed(payload, `sha256=${hash}`)).status, 200);
  assert.deepEqual(actions, ['approve']);
});
