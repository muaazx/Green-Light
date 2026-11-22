import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.ts';
import { createBackend } from '../src/backend.ts';
import { loadConfig } from '../src/config.ts';
import { createTwilioSender, loadTwilioConfig } from '../src/sms/twilio.ts';
import { supabaseWorkflowRpc } from '../src/supabase.ts';
import { workflowStore, type IncomingEmail } from '../src/workflow/store.ts';
import { DeliveryRejected, createWorkflow, testReviewThreadPrefix, type ReviewCard, type WorkflowIssue } from '../src/workflow/workflow.ts';

const appSecret = 'fictional-meta-app-secret';
const ownerNumber = '15550100123';
const phoneNumberId = '123456';
const fixture = {
  sender: 'Fictional Client <client@example.test>',
  receivedAt: '2026-11-20T09:00:00Z',
};

async function localDatabase(t: TestContext) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  for (const migration of ['202611190001_demo_foundation', '202611200001_demo_workflows', '202611200002_whatsapp_edit_prompts', '202611210003_whatsapp_owner_receipts', '202611220001_urgent_sms_context']) {
    const sql = await readFile(new URL(`../supabase/migrations/${migration}.sql`, import.meta.url), 'utf8');
    await db.exec(sql);
  }
  await db.exec('set role service_role');

  const supabase = { url: 'https://greenlinetest.supabase.co', secretKey: 'sb_secret_fictional' };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, supabase.url);
    assert.equal(new Headers(init?.headers).get('apikey'), supabase.secretKey);
    const name = url.pathname.match(/^\/rest\/v1\/rpc\/(greenline_[a-z_]+)$/)?.[1];
    assert.ok(name);
    const entries = Object.entries(JSON.parse(String(init?.body)));
    const params = entries.map(([parameter], index) => `${parameter} => $${index + 1}`);
    const { rows } = await db.query<{ result: unknown }>(
      `select public.${name}(${params.join(', ')}) as result`, entries.map(([, value]) => value),
    );
    return Response.json(rows[0].result);
  };
  return { db, supabase, transport };
}

test('urgent email intake sends one Twilio alert, persists its SID, and reports safe API errors', async t => {
  const { db, supabase, transport } = await localDatabase(t);
  const sid = 'SM' + '1'.repeat(32);
  const config = loadTwilioConfig({
    TWILIO_ACCOUNT_SID: 'AC' + '2'.repeat(32), TWILIO_AUTH_TOKEN: 'fictional-token',
    TWILIO_FROM_NUMBER: '+15550100111', URGENT_ALERT_PHONE_NUMBER: '+15550100122',
  });
  assert.ok(config);
  const messages: string[] = [];
  const sendUrgentSms = createTwilioSender(config, async (url, init) => {
    assert.equal(String(url), `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`);
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Basic ' + Buffer.from(config.accountSid + ':' + config.token).toString('base64'));
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get('To'), config.to);
    assert.equal(form.get('From'), config.from);
    messages.push(form.get('Body')!);
    return messages.length === 1 ? Response.json({ sid, status: 'queued' }, { status: 201 })
      : Response.json({ code: 21608, message: config.to + ' ' + config.token }, { status: 400 });
  });
  const issues: WorkflowIssue[] = [];
  const workflow = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, transport)), {
    sendUrgentSms, sendReview: async (_card, id) => 'wamid.' + id,
  }, issue => issues.push(issue));
  for (const id of ['first', 'second']) {
    await workflow.ingest({ ...fixture, id, threadId: id, subject: 'Water leak', body: 'The pipe is leaking.' });
    await workflow.runCycle();
  }
  await workflow.runCycle();
  assert.equal(messages.length, 2);
  assert.match(messages[0], /client@example.test.*Possible leak or flooding.*Water leak/);
  assert.ok(messages[0].length < 320);
  assert.deepEqual((await db.query("select status, provider_message_id from public.delivery_jobs where kind = 'urgent_sms' order by created_at")).rows,
    [{ status: 'sent', provider_message_id: sid }, { status: 'failed', provider_message_id: null }]);
  assert.deepEqual(issues.map(issue => issue.step === 'delivery' && [issue.kind, issue.httpStatus, issue.twilioCode]), [['urgent_sms', 400, 21608]]);
  assert.ok(!JSON.stringify(issues).includes(config.token) && !JSON.stringify(issues).includes(config.to));
});

async function setup(t: TestContext, fixtures: IncomingEmail[], rejectSms?: Error, rejectEmail?: Error) {
  const { db, supabase, transport } = await localDatabase(t);
  const sent: { id: string; card: ReviewCard }[] = [];
  const prompts: { id: string; text: string }[] = [];
  const receipts: string[] = [];
  const replies: { threadId: string; raw: string }[] = [];
  const order: string[] = [];
  const issues: WorkflowIssue[] = [];
  const workflow = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, transport)), {
    readInbox: async () => fixtures,
    mailboxAddress: 'owner@example.test',
    async sendReview(card) {
      const id = `wamid.review${sent.length + 1}`;
      sent.push({ id, card });
      order.push('review');
      return id;
    },
    async sendEditPrompt(text) {
      const id = `wamid.edit-prompt-${prompts.length + 1}`;
      prompts.push({ id, text });
      return id;
    },
    async sendReply(message) {
      replies.push(message);
      order.push('email');
      if (rejectEmail) throw rejectEmail;
      return `gmail-reply-${replies.length}`;
    },
    async sendReceipt(text) {
      receipts.push(text);
      return `wamid.receipt-${receipts.length}`;
    },
    async sendUrgentSms() {
      order.push('sms');
      if (rejectSms) throw rejectSms;
      return 'sms-1';
    },
  }, issue => issues.push(issue));

  const config = loadConfig({
    META_APP_SECRET: appSecret, META_WEBHOOK_VERIFY_TOKEN: 'fictional-verify',
    WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_OWNER_ID: ownerNumber,
  });
  const app = createApp(config, transport, undefined, workflow);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve())));
  const endpoint = `http://127.0.0.1:${(app.address() as AddressInfo).port}/webhooks/whatsapp`;

  async function webhook(message: Record<string, unknown>) {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: phoneNumberId },
        messages: [{ from: ownerNumber, ...message }],
      } }] }],
    });
    const signature = createHmac('sha256', appSecret).update(body).digest('hex');
    const response = await fetch(endpoint, {
      method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` },
    });
    return response.status;
  }

  function tap(review: typeof sent[number], title: string, id: string, overrides = {}) {
    const button = review.card.buttons.find(candidate => candidate.title === title);
    assert.ok(button);
    return webhook({
      id, type: 'interactive', context: { id: review.id },
      interactive: { type: 'button_reply', button_reply: { id: button.id, title } },
      ...overrides,
    });
  }

  function revision(quoted: { id: string }, id: string, body: string) {
    return webhook({ id, type: 'text', context: { id: quoted.id }, text: { body } });
  }

  return { db, workflow, sent, prompts, replies, receipts, order, issues, tap, revision };
}

test('Cloud API sends one edit prompt and one Draft v2 after an unquoted owner reply', async t => {
  const { db, supabase, transport: sqlTransport } = await localDatabase(t);
  const config = loadConfig({
    SUPABASE_URL: supabase.url, SUPABASE_SECRET_KEY: supabase.secretKey,
    META_APP_SECRET: appSecret, WHATSAPP_VERIFY_TOKEN: 'fictional-verify',
    WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_OWNER_ID: ownerNumber,
    WHATSAPP_ACCESS_TOKEN: 'fictional-cloud-token',
  });
  const calls: string[] = [];
  const outboundId = 'wamid.greenline-demo-1';
  const prompts: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, 'log', (message: string) => logs.push(message));
  const cards: { body: { text: string }; action: { buttons: { type: string; reply: { id: string; title: string } }[] } }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname.split('/').at(-1)!);
    if (url.origin === supabase.url) return sqlTransport(input, init);

    assert.equal(String(url), 'https://graph.facebook.com/v23.0/123456/messages');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fictional-cloud-token');
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.messaging_product, 'whatsapp');
    assert.equal(payload.to, ownerNumber);
    if (payload.type === 'text') {
      prompts.push(payload.text.body);
      return Response.json({ messages: [{ id: 'wamid.greenline-edit-prompt' }] });
    }
    assert.equal(payload.type, 'interactive');
    assert.equal(payload.interactive.type, 'button');
    cards.push(payload.interactive);
    return Response.json({ messages: [{ id: `wamid.greenline-demo-${cards.length}` }] });
  };
  const staging = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, transport)), {});
  const threadId = testReviewThreadPrefix + 'fixture';
  await staging.ingest({ ...fixture, id: threadId, threadId, subject: 'Fictional quote', body: '' });
  const issues: WorkflowIssue[] = [];
  const app = createBackend(config, { transport, pollIntervalMs: 1000, reportIssue: issue => issues.push(issue) });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const endpoint = `http://127.0.0.1:${(app.address() as AddressInfo).port}/webhooks/whatsapp`;
  const jobs = async () => (await db.query<{
    kind: string; status: string; provider_message_id: string | null;
  }>('select kind, status, provider_message_id from public.delivery_jobs order by kind')).rows;
  async function waitFor(check: () => Promise<boolean>) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await delay(25);
    }
    assert.fail('Timed out waiting for workflow state');
  }

  try {
    await waitFor(async () => (await jobs())[0]?.status === 'sent');
    assert.deepEqual(await jobs(), [{ kind: 'draft_review', status: 'sent', provider_message_id: outboundId }]);
    assert.equal(cards.length, 1);
    assert.match(cards[0].body.text, /Subject: Re: Fictional quote/);
    const buttons = cards[0].action.buttons;
    assert.deepEqual(buttons.map(button => button.reply.title), ['Approve', 'Edit', 'Reject']);
    assert.ok(buttons.every(button => button.type === 'reply'));
    const challenge = await fetch(`${endpoint}?hub.mode=subscribe&hub.verify_token=fictional-verify&hub.challenge=42`);
    assert.equal(challenge.status, 200);
    assert.equal(await challenge.text(), '42');

    async function webhook(messages: object[]) {
      const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ field: 'messages', value: {
          metadata: { phone_number_id: phoneNumberId }, messages,
        } }] }],
      });
      const signature = createHmac('sha256', appSecret).update(body).digest('hex');
      const response = await fetch(endpoint, {
        method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` },
      });
      assert.equal(response.status, 200);
    }
    const edit = {
      id: 'wamid.owner-tap', from: ownerNumber, type: 'interactive', context: { id: outboundId },
      interactive: { type: 'button_reply', button_reply: buttons[1].reply },
    };
    await webhook([edit, edit]);
    await webhook([edit]);
    await waitFor(async () => (await jobs()).some(job => job.kind === 'edit_prompt' && job.status === 'sent'));
    assert.deepEqual(prompts, [
      'Reply with your replacement draft text (max 400 characters). You can quote this prompt or the original draft card.',
    ]);
    assert.equal(cards.length, 1);
    const reply = { id: 'wamid.owner-replacement', from: ownerNumber, type: 'text', text: { body: 'Replacement draft text.' } };
    await webhook([{ ...reply, from: '15550100124' }, { ...reply, context: { id: 'wamid.unrelated' } }]);
    assert.deepEqual((await db.query('select version from public.draft_versions')).rows, [{ version: 1 }]);
    await webhook([reply, reply]);
    await webhook([reply]);
    await waitFor(async () => (await jobs()).some(job => job.provider_message_id === 'wamid.greenline-demo-2'));
    assert.equal(cards.length, 2);
    assert.match(cards[1].body.text, /Draft v2[\s\S]*Replacement draft text\./);
    assert.equal((await jobs()).some(job => job.kind === 'email_reply'), false);
    await webhook([{
      id: 'wamid.owner-approve', from: ownerNumber, type: 'interactive', context: { id: 'wamid.greenline-demo-2' },
      interactive: { type: 'button_reply', button_reply: cards[1].action.buttons[0].reply },
    }]);
    await waitFor(async () => (await jobs()).some(job => job.kind === 'email_reply' && job.status === 'failed'));
    assert.equal(cards.length, 2);
    assert.deepEqual((await db.query('select action, whatsapp_message_id from public.owner_decisions order by created_at')).rows, [
      { action: 'edit', whatsapp_message_id: edit.id },
      { action: 'approve', whatsapp_message_id: 'wamid.owner-approve' },
    ]);
    assert.equal(calls.filter(call => call === 'greenline_owner_event').length, 6);
    assert.ok(logs.some(line => line.includes('"action":"awaiting_edit"')));
    assert.ok(logs.some(line => line.includes('"action":"revision_queued"') && line.includes('"eventType":"text.body"')));
    assert.ok(logs.every(line => !line.includes(ownerNumber) && !line.includes(appSecret) && !line.includes(reply.text.body)));
    for (const rpc of ['ingest', 'owner_event', 'claim_delivery', 'finish_delivery', 'expire_deliveries']) {
      assert.ok(calls.includes(`greenline_${rpc}`));
    }
    assert.deepEqual(issues.map(issue => issue.step === 'delivery' && issue.kind), ['email_reply']);
  } finally {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
  }
});

test('quote intake, owner editing, fresh approval, Gmail delivery and replay protection', async t => {
  const { db, workflow, sent, prompts, replies, receipts, tap, revision } = await setup(t, [{
    ...fixture, id: 'quote-1', threadId: 'thread-1', internetMessageId: '<quote@example.test>',
    subject: 'Quote request', body: 'Could you send me a price for new flooring?',
  }]);
  await Promise.all([workflow.runCycle(), workflow.runCycle()]);
  assert.equal(sent.length, 1);
  assert.equal(replies.length, 0);
  const [original] = sent;
  assert.match(original.card.text, /To: client@example.test\nSubject: Re: Quote request/);
  assert.match(original.card.text, /Thanks for asking for a quote/);
  await assert.rejects(db.exec(`
    insert into public.delivery_jobs (email_id, draft_version_id, kind)
    select email_id, id, 'email_reply' from public.draft_versions
  `), /foreign key/);

  await tap(original, 'Approve', 'wrong-owner', { from: '15550100124' });
  await tap(original, 'Approve', 'wrong-context', { context: { id: 'unrelated' } });
  await revision(original, 'edit-without-tap', 'This should be ignored.');
  await workflow.runCycle();
  assert.equal(sent.length, 1);
  assert.equal(replies.length, 0);

  assert.equal(await tap(original, 'Edit', 'owner-edit-1'), 200);
  await workflow.runCycle();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /replacement draft text \(max 400 characters\)/);
  await revision(original, 'owner-too-long', 'x'.repeat(401));
  await revision(prompts[0], 'owner-revision-1', 'Thanks. Could you send the room dimensions?');
  await revision(original, 'owner-revision-1', 'Thanks. Could you send the room dimensions?');
  await tap(original, 'Approve', 'old-approve');
  await workflow.runCycle();
  assert.equal(sent.length, 2);
  assert.equal(replies.length, 0);
  const updated = sent[1];
  assert.match(updated.card.text, /Draft v2[\s\S]*Thanks. Could you send the room dimensions\?/);
  await Promise.all([
    tap(updated, 'Approve', 'owner-approve-2'),
    tap(updated, 'Approve', 'owner-approve-2'),
    tap(updated, 'Approve', 'owner-approve-2-again'),
  ]);
  await workflow.runCycle();
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.deepEqual(receipts.slice().sort(), [
    'Sent reply to client@example.test (Re: Quote request).',
    'This draft was already approved.',
  ]);
  assert.deepEqual((await db.query("select status, provider_message_id from public.delivery_jobs where kind = 'email_reply'")).rows,
    [{ status: 'sent', provider_message_id: 'gmail-reply-1' }]);
  assert.equal(replies[0].threadId, 'thread-1');
  const [header, body] = Buffer.from(replies[0].raw, 'base64url').toString().split('\r\n\r\n');
  assert.match(header, /To: client@example.test/);
  assert.match(header, /In-Reply-To: <quote@example.test>/);
  assert.equal(Buffer.from(body.trim(), 'base64').toString(), 'Thanks. Could you send the room dimensions?');
  const result = await db.query('select category from public.incoming_emails');
  assert.deepEqual(result.rows, [{ category: 'quote' }]);
});

test('water leak alerts the owner once before review and rejection sends no client reply', async t => {
  const { db, workflow, sent, replies, receipts, tap, order } = await setup(t, [{
    ...fixture, id: 'other-1', threadId: 'thread-2', subject: 'Thanks for your time', body: 'I appreciate the visit.',
  }, {
    ...fixture, id: 'urgent-1', threadId: 'thread-3', subject: 'Quote for a water leak',
    body: 'Water is leaking from a pipe.',
  }]);
  await workflow.runCycle();
  assert.deepEqual(order, ['sms', 'review', 'review']);
  assert.equal(replies.length, 0);
  const urgent = sent.find(review => review.card.text.includes('Quote for a water leak'));
  assert.ok(urgent);
  await tap(urgent, 'Reject', 'owner-reject');
  await tap(urgent, 'Reject', 'owner-reject');
  await tap(urgent, 'Approve', 'approve-after-rejection');
  await tap(urgent, 'Approve', 'approve-after-rejection');
  await workflow.runCycle();
  assert.deepEqual(order, ['sms', 'review', 'review']);
  assert.equal(replies.length, 0);
  assert.deepEqual(receipts, [
    'Draft discarded (client@example.test — Re: Quote for a water leak).',
    'This draft was already rejected.',
  ]);
  const other = sent.find(review => review.card.text.includes('Thanks for your time'));
  assert.ok(other);
  await tap(other, 'Approve', 'other-approved');
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].threadId, 'thread-2');
  const result = await db.query('select category from public.incoming_emails order by gmail_message_id');
  assert.deepEqual(result.rows, [{ category: 'other' }, { category: 'urgent' }]);
});

test('a definitive Gmail rejection queues exactly one failure receipt', async t => {
  const { db, workflow, sent, replies, receipts, tap } = await setup(t, [{
    ...fixture, id: 'failed-reply', threadId: 'failed-thread', subject: 'Repair inquiry', body: 'Could you help?',
  }], undefined, new DeliveryRejected('Gmail rejected the reply'));
  await workflow.runCycle();
  await tap(sent[0], 'Approve', 'failed-reply-approval');
  await workflow.runCycle();
  await tap(sent[0], 'Approve', 'failed-reply-approval');
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.deepEqual(receipts, ['Failed to send reply to client@example.test (Re: Repair inquiry). Check Render logs.']);
  assert.deepEqual((await db.query("select status from public.delivery_jobs where kind = 'email_reply'")).rows, [{ status: 'failed' }]);
});

test('invalid reply address still permits an alert, and an interrupted send is never resent', async t => {
  const { db, workflow, order, issues } = await setup(t, [{
    ...fixture, id: 'urgent-2', threadId: 'thread-4', sender: 'invalid',
    subject: 'Fuite d’eau', body: 'Urgent',
  }], new Error('Provider outcome unavailable'));
  await workflow.runCycle();
  await workflow.runCycle();
  assert.deepEqual(order, ['sms']);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].step === 'delivery' && issues[0].status, 'unknown');
  const result = await db.query('select kind, status from public.delivery_jobs');
  assert.deepEqual(result.rows, [{ kind: 'urgent_sms', status: 'unknown' }]);
});

test('definite provider rejection is recorded as failed and stale claimed jobs are quarantined', async t => {
  const { db, workflow, sent, issues } = await setup(t, [{
    ...fixture, id: 'urgent-3', threadId: 'thread-5', subject: 'Boiler has broken', body: '',
  }], new DeliveryRejected('Provider declined the test destination'));
  await workflow.ingest({
    ...fixture, id: 'abandoned', threadId: 'thread-abandoned', subject: 'A question', body: '',
  });
  await db.query('select public.greenline_claim_delivery()');
  await db.exec("update public.delivery_jobs set started_at = now() - interval '10 minutes' where status = 'sending'");
  await workflow.runCycle();
  await workflow.runCycle();
  assert.equal(sent.length, 1);
  assert.deepEqual(issues.map(issue => issue.step === 'delivery' && [issue.kind, issue.status]), [
    ['draft_review', 'unknown'], ['urgent_sms', 'failed'],
  ]);
});
