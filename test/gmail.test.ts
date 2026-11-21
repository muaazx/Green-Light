import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createGmailProvider, gmailDatabase } from '../src/email/gmail.ts';
import { gmailRawMessage } from '../src/email/gmail-message.ts';
import { createGoogleOAuth } from '../src/email/google-oauth.ts';

const config = {
  clientId: 'test-client', clientSecret: 'test-secret', email: 'owner@example.test',
  redirectUri: 'https://greenline.example/oauth/google/callback', ownerPassword: 'test-password',
};
const supabase = { url: 'https://demo.supabase.co', secretKey: 'sb_secret_fictional' };

test('OAuth binds callback to browser state, persists encrypted tokens, and returns only mailbox status', async t => {
  let stored: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') {
      const params = new URLSearchParams(String(init?.body));
      assert.equal(params.get('code'), 'example-code');
      assert.ok(params.get('code_verifier'));
      return Response.json({ access_token: 'demo-access-token', refresh_token: 'demo-refresh-token', expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send' });
    }
    if (url.hostname === 'gmail.googleapis.com') return Response.json({ emailAddress: config.email });
    assert.equal(url.pathname, '/rest/v1/gmail_connection');
    if (init?.method === 'POST') {
      stored = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    return Response.json(stored ? [stored] : []);
  };
  const db = gmailDatabase(supabase, config.clientSecret, transport);
  const app = createApp(loadConfig({}), transport, undefined, undefined, createGoogleOAuth(config, db.connections, transport));
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise<void>(resolve => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/oauth/google/`;
  const auth = { Authorization: 'Basic ' + Buffer.from('greenline:' + config.ownerPassword).toString('base64') };
  assert.equal((await fetch(base + 'start', { redirect: 'manual' })).status, 401);
  const start = await fetch(base + 'start', { headers: auth, redirect: 'manual' });
  const consent = new URL(start.headers.get('location')!);
  assert.equal(consent.searchParams.get('access_type'), 'offline');
  assert.equal(consent.searchParams.get('prompt'), 'consent');
  assert.match(consent.searchParams.get('scope')!, /gmail\.readonly.*gmail\.send.*gmail\.modify/);
  const callback = base + 'callback?code=example-code&state=' + consent.searchParams.get('state');
  assert.equal((await fetch(callback)).status, 400);
  const cookie = start.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(callback, { headers: { Cookie: cookie } })).status, 200);
  assert.ok(stored);
  assert.ok(Number.isFinite(Date.parse(String(stored.connected_at))));
  assert.doesNotMatch(JSON.stringify(stored), /demo-(access|refresh)-token/);
  assert.equal((await db.connections.read())?.refreshToken, 'demo-refresh-token');
  assert.deepEqual(await (await fetch(base + 'status', { headers: auth })).json(), { connected: true, email: config.email });
});

test('Gmail polling skips previously ingested and automated messages and marks stored mail read', async () => {
  const calls: string[] = [];
  const skipped = new Set<string>();
  const cutoff = '2026-11-21T10:00:00.000Z';
  let ticks = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname.endsWith('/messages')) {
      assert.deepEqual(url.searchParams.getAll('labelIds'), ['INBOX', 'UNREAD']);
      assert.equal(url.searchParams.get('q'), `is:unread category:primary after:${Date.parse(cutoff) / 1000 - 120}`);
      assert.equal(url.searchParams.get('maxResults'), '5');
      const ids = ++ticks === 1 ? ['stored', 'auto', 'list', 'invite', 'new'] : ['auto', 'list', 'invite', 'old'];
      return Response.json({ messages: ids.map(id => ({ id })) });
    }
    if (url.pathname.endsWith('/modify')) {
      assert.deepEqual(JSON.parse(String(init?.body)), { removeLabelIds: ['UNREAD'] });
      return Response.json({ id: 'stored' });
    }
    const id = url.pathname.split('/').at(-1);
    if (id !== 'new') assert.equal(url.searchParams.get('format'), 'metadata');
    return Response.json({ threadId: 'thread', internalDate: String(Date.parse(cutoff) + (id === 'old' ? -1000 : 1000)), payload: {
      mimeType: 'text/plain', body: { data: Buffer.from('Bonjour, réparation nécessaire.').toString('base64url') },
      headers: [{ name: 'From', value: id === 'auto' ? 'no-reply@example.test' : 'Marie <marie@example.test>' },
        { name: 'Subject', value: 'Réparation' }, { name: 'Message-ID', value: '<original@example.test>' },
        ...(id === 'list' ? [{ name: 'List-Unsubscribe', value: '' }] : []),
        ...(id === 'invite' ? [{ name: 'Reply-To', value: 'Invitations <invitations@example.test>' }] : [])],
    } });
  };
  const provider = createGmailProvider(config, {
    connections: {
      async read() { return { email: config.email, accessToken: 'test', refreshToken: 'test', expiresAt: '2099-01-01', connectedAt: cutoff }; },
      async save() { assert.fail('Unexpected refresh'); },
    },
    async seen(id) { return id === 'stored'; },
    async skipped(_mailbox, id) { return skipped.has(id); },
    async recordSkip(mailbox, id) { assert.equal(mailbox, config.email); skipped.add(id); },
  }, transport);
  const emails = await provider.readInbox!();
  assert.equal(emails.length, 1);
  assert.equal(emails[0].sender, 'Marie <marie@example.test>');
  assert.equal(emails[0].body, 'Bonjour, réparation nécessaire.');
  assert.equal(emails[0].internetMessageId, '<original@example.test>');
  assert.ok(calls.some(path => path.endsWith('/stored/modify')));
  assert.ok(calls.every(path => !path.endsWith('/stored') && !path.endsWith('/new/modify')));
  assert.deepEqual([...skipped], ['auto', 'list', 'invite']);
  assert.deepEqual(await provider.readInbox!(), []);
  for (const id of skipped) assert.equal(calls.filter(path => path.endsWith('/' + id)).length, 1);
});

test('threaded reply sends matching Gmail thread and preserves French UTF-8', async () => {
  const id = '<original@example.test>';
  const raw = gmailRawMessage(config.email, {
    to: 'marie@example.test', subject: 'Re: Réparation', text: 'Merci pour les précisions.',
    headers: { 'In-Reply-To': id, References: id },
  }, 'test', new Date('2026-11-21'));
  const mime = Buffer.from(raw, 'base64url').toString();
  const [headers, body] = mime.split('\r\n\r\n');
  assert.ok(headers.includes('In-Reply-To: ' + id));
  assert.ok(headers.includes('References: ' + id));
  assert.ok(headers.includes('Subject: =?UTF-8?B?' + Buffer.from('Re: Réparation').toString('base64') + '?='));
  assert.equal(Buffer.from(body, 'base64').toString(), 'Merci pour les précisions.');
  const provider = createGmailProvider(config, {
    connections: {
      async read() { return { email: config.email, accessToken: 'expired', refreshToken: 'saved-refresh', expiresAt: '2000-01-01', sealed: 'prior', connectedAt: '2026-11-21T10:00:00Z' }; },
      async save(connection, previousSeal) {
        assert.equal(connection.accessToken, 'renewed');
        assert.equal(connection.refreshToken, 'saved-refresh');
        assert.equal(previousSeal, 'prior');
        assert.equal(connection.connectedAt, '2026-11-21T10:00:00Z');
      },
    },
    async seen() { return false; },
    async skipped() { return false; },
    async recordSkip() { assert.fail('Unexpected skip'); },
  }, async (url, init) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'), 'saved-refresh');
      return Response.json({ access_token: 'renewed', expires_in: 3600 });
    }
    assert.equal(String(url), 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer renewed');
    assert.deepEqual(JSON.parse(String(init?.body)), { raw, threadId: 'thread' });
    return Response.json({ id: 'sent-id' });
  });
  assert.equal(await provider.sendReply!({ threadId: 'thread', raw, internetMessageId: id }, 'job'), 'sent-id');
});
