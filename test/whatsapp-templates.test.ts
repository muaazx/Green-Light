import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { handleWhatsAppWebhook } from '../src/whatsapp/webhook.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWhatsAppSender } from '../src/whatsapp/cloud.ts';
import { templateCommand, utilityTemplateNames, type UtilityNotice } from '../src/whatsapp/templates.ts';

test('recognizes all Meta Quick Reply labels and prefers a recognized payload', () => {
  const labels = [' Voir le brouillon ', 'VOIR L’URGENCE', 'Ignorer', 'Voir l\'agenda',
    'Voir les brouillons', 'Tout ignorer', 'OK, bien reçu'];
  assert.deepEqual(labels.map(text => templateCommand(null, text)),
    ['email', 'urgent', 'dismiss', 'agenda', 'pending', 'clear', 'ack']);
  assert.equal(templateCommand(' Ignorer ', 'Voir le brouillon'), 'dismiss');
  assert.equal(templateCommand('post draft', null), undefined);
});

test('each Utility template is sent directly outside the window and once after Meta 131047', async () => {
  for (const [kind, name] of Object.entries(utilityTemplateNames)) {
    for (const open of [false, true]) {
      const payloads: Record<string, unknown>[] = [];
      const expired: string[] = [];
      const at = new Date(Date.now() - (open ? 0 : 25) * 3600_000).toISOString();
      const sender = createWhatsAppSender({
        accessToken: 'test', graphVersion: 'v21.0', phoneNumberId: '1', ownerId: '15550100001',
      }, async (_url, init) => {
        const payload = JSON.parse(String(init?.body));
        payloads.push(payload);
        if (payload.type !== 'template') {
          return Response.json({ error: { code: 131047 } }, { status: 400 });
        }
        return Response.json({ messages: [{ id: 'wamid.template' }] });
      }, undefined, { read: async () => at, expire: async (_owner, timestamp) => { expired.push(timestamp); return true; },
        link: async () => true });
      assert.equal(await sender.sendUtility('Rich message', { kind: kind as UtilityNotice['kind'],
        params: ['  one\r\n\t two  three  ', '  ', 'é'.repeat(251)] }), 'wamid.template');
      assert.deepEqual(payloads.map(payload => payload.type), open ? ['text', 'template'] : ['template']);
      assert.deepEqual(expired, open ? [at] : []);
      assert.deepEqual(payloads.at(-1)?.template, { name, language: { code: 'fr' },
        components: [{ type: 'body', parameters: ['one two three', '-', 'é'.repeat(250)].map(text => ({ type: 'text', text })) }] });
    }
  }
});

test('signed owner Quick Replies refresh the window and never reach LinkedIn or text handlers', async t => {
  const labels = [
    'Voir le brouillon', 'Voir l’urgence', 'Ignorer', 'Voir l’agenda', 'Voir les brouillons', 'Tout ignorer', 'OK, bien reçu',
  ];
  const owner = '15550100001';
  const phoneNumberId = '12345';
  const appSecret = 'fixture-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const inbound: unknown[][] = [];
  const actions: unknown[][] = [];
  const statuses: number[] = [];
  const messages = labels.map((text, index) => ({
    id: 'wamid.button-' + index, from: owner, timestamp, type: 'button',
    context: { id: 'wamid.template' }, button: { text, payload: 'opaque-meta-payload' },
  }));
  const payload = Buffer.from(JSON.stringify({
    object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: phoneNumberId },
      messages: [...messages, messages[0], { ...messages[0], from: '15550100002', id: 'wamid.other' }],
    } }] }],
  }));
  const req = Object.assign(Readable.from([payload]), {
    method: 'POST', headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', appSecret).update(payload).digest('hex') },
  }) as unknown as IncomingMessage;
  const res = { writeHead: (status: number) => { statuses.push(status); return { end() {} }; } } as unknown as ServerResponse;
  t.mock.method(console, 'log', () => {});
  await handleWhatsAppWebhook(req, res, new URL('http://localhost/webhooks/whatsapp'),
    { ownerId: owner, phoneNumberId, appSecret, verifyToken: 'fixture-verify' },
    () => assert.fail('template tap reached probe'), async () => assert.fail('template tap reached email revision'),
    undefined, async () => assert.fail('template tap reached LinkedIn'), {
      inbound: async (...args) => inbound.push(args),
      template: async (...args) => { actions.push(args); },
    });

  assert.deepEqual(statuses, [200]);
  assert.deepEqual(inbound, messages.map(message => [owner, message.id, timestamp]));
  const expected = ['email', 'urgent', 'dismiss', 'agenda', 'pending', 'clear', 'ack'];
  assert.deepEqual(actions, messages.map((message, index) => [owner, message.id, expected[index], 'wamid.template']));
});
