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
import { normalizePhone } from '../src/recipients.ts';
import { createTwilioSender, loadTwilioConfig } from '../src/sms/twilio.ts';
import { supabaseWorkflowRpc } from '../src/supabase.ts';
import { createGmailClassifier } from '../src/llm/gmail-intent.ts';
import { workflowStore, type IncomingEmail } from '../src/workflow/store.ts';
import { DeliveryRejected, EmailDeliveryRejected, createWorkflow, testReviewThreadPrefix, type ReviewCard, type WorkflowIssue } from '../src/workflow/workflow.ts';

const appSecret = 'fictional-meta-app-secret';
const ownerNumber = '15550100123';
const phoneNumberId = '123456';
const fixture = {
  sender: 'Fictional Client <client@example.test>',
  receivedAt: '2026-11-20T09:00:00Z',
};

async function localDatabase(t: TestContext, beforeCleanup?: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  for (const migration of ['202611190001_demo_foundation', '202611200001_demo_workflows', '202611200002_whatsapp_edit_prompts',
    '202611210001_gmail_connection', '202611210002_gmail_poll_window', '202611210003_whatsapp_owner_receipts',
    '202611220001_urgent_sms_context', '202611220004_owner_recipients', '202611220005_linkedin',
    '202611220006_gmail_intent', '202611220007_linkedin_media', '202611230001_operations_alerts', '202611230002_pending_draft_cleanup',
    '202611230003_whatsapp_templates', '202611240001_email_delivery_receipts']) {
    const sql = await readFile(new URL(`../supabase/migrations/${migration}.sql`, import.meta.url), 'utf8');
    if (migration === '202611230002_pending_draft_cleanup') await beforeCleanup?.(db);
    await db.exec(sql);
  }
  await db.exec('set role service_role');
  await db.query("select public.greenline_whatsapp_inbound($1, 'fixture-window', now())", [ownerNumber]);

  const supabase = { url: 'https://greenlinetest.supabase.co', secretKey: 'sb_secret_fictional' };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, supabase.url);
    assert.equal(new Headers(init?.headers).get('apikey'), supabase.secretKey);
    if (init?.method === 'HEAD') return new Response(null, { status: 200 });
    // These workflow fixtures assert exact outbound messages. The recap runs on the wall clock.
    if (url.pathname.endsWith('/alert_preferences')) return Response.json([{ eod_recap_enabled: false }]);
    if (url.pathname.endsWith('/alert_notifications_log')) {
      const { alert_key } = JSON.parse(String(init?.body));
      return Response.json((await db.query('insert into public.alert_notifications_log (alert_key) values ($1) on conflict do nothing returning alert_key',
        [alert_key])).rows);
    }
    if (url.pathname.endsWith('/owner_recipients')) {
      if (init?.method !== 'POST') return Response.json((await db.query('select * from public.owner_recipients')).rows);
      const { whatsapp_connected, whatsapp_phone, sms_phone } = JSON.parse(String(init.body));
      await db.query(`insert into public.owner_recipients values (1, $1, $2, $3)
        on conflict (id) do update set whatsapp_connected=$1, whatsapp_phone=$2, sms_phone=$3`,
      [whatsapp_connected, whatsapp_phone, sms_phone]);
      return new Response(null, { status: 204 });
    }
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

test('cleanup expires old and automated email drafts, and signed clear commands dismiss both queues once', async t => {
  async function seedEmail(db: PGlite, id: string, sender: string, hours: number) {
    const incoming = (await db.query<{ id: string }>(`insert into public.incoming_emails
      (gmail_message_id,gmail_thread_id,sender,subject,body,received_at) values ($1,$1,$2,'Fixture','Test',now()) returning id`, [id, sender])).rows[0].id;
    const draft = (await db.query<{ id: string }>(`insert into public.draft_versions (email_id,version,recipient,subject,body,created_at)
      values ($1,1,$2,'Re: Fixture','Test',now()-make_interval(hours=>$3)) returning id`, [incoming, sender, hours])).rows[0].id;
    await db.query(`insert into public.delivery_jobs (email_id,draft_version_id,kind,status,provider_message_id,finished_at)
      values ($1,$2,'draft_review','sent',$3,now()-make_interval(hours=>$4))`, [incoming, draft, 'wamid.' + id, hours]);
    return draft;
  }
  const { db, supabase, transport } = await localDatabase(t, async db => {
    await seedEmail(db, 'old', 'old@example.test', 27);
    await seedEmail(db, 'invite', 'invitations@linkedin.com', 3);
    await seedEmail(db, 'bank', 'communications@info.meezanbank.com', 3);
    await seedEmail(db, 'railway', 'hello@news.railway.app', 3);
    await seedEmail(db, 'genuine', 'genuine@example.test', 3);
  });
  const summary = async () => (await db.query<{ result: { pendingEmail: number; nudgeEmail: number; nudgeSender: string | null } }>(
    "select public.greenline_alert_snapshot(now()-interval '1 day', now(), now()-interval '2 hours',$1) as result", [ownerNumber],
  )).rows[0].result;
  const initial = await summary();
  assert.deepEqual([initial.pendingEmail, initial.nudgeEmail, initial.nudgeSender], [1, 1, 'genuine@example.test']);
  assert.deepEqual((await db.query('select dismiss_reason, count(*)::int as count from public.draft_versions where dismissed_at is not null group by dismiss_reason order by dismiss_reason')).rows,
    [{ dismiss_reason: 'expired', count: 1 }, { dismiss_reason: 'skipped_automated', count: 3 }]);
  await seedEmail(db, 'fresh-legacy', 'digest@example.test', 3);
  const mode = loadConfig({
    SUPABASE_URL: supabase.url, SUPABASE_SECRET_KEY: supabase.secretKey,
    META_APP_SECRET: appSecret, WHATSAPP_VERIFY_TOKEN: 'test-verify', WHATSAPP_ACCESS_TOKEN: 'test-token',
    WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_OWNER_ID: ownerNumber,
  });
  const confirmations: string[] = [];
  const server = createBackend(mode, { transport: async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'graph.facebook.com') {
      confirmations.push(JSON.parse(String(init?.body)).text.body);
      return Response.json({ messages: [{ id: 'wamid.confirmation' }] });
    }
    return transport(input, init);
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/whatsapp`;
  async function send(id: string, words: string, quoted = false) {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: phoneNumberId }, messages: [{ id, from: ownerNumber, type: 'text',
        text: { body: words }, ...(quoted ? { context: { id: 'wamid.reminder' } } : {}) }],
    } }] }] });
    const signature = createHmac('sha256', appSecret).update(body).digest('hex');
    assert.equal((await fetch(endpoint, { method: 'POST', body, headers: { 'X-Hub-Signature-256': 'sha256=' + signature } })).status, 200);
  }
  assert.equal((await summary()).pendingEmail, 1);
  const legacy = (await db.query<{ dismiss_reason: string }>(`select draft.dismiss_reason from public.draft_versions draft
    join public.incoming_emails mail on mail.id=draft.email_id where mail.gmail_message_id='fresh-legacy'`)).rows[0];
  assert.equal(legacy.dismiss_reason, 'skipped_automated');
  await db.query("insert into public.linkedin_drafts (generation, owner_phone, notes, status) values (gen_random_uuid(),$1,'Fixture','review')", [ownerNumber]);
  await send('wamid.clear', 'clear');
  await send('wamid.clear', 'clear');
  assert.equal(confirmations.filter(text => text.includes('ont été ignorés')).length, 1);
  assert.match(confirmations.find(text => text.includes('ont été ignorés'))!, /\(2\)/);
  assert.equal((await summary()).pendingEmail, 0);
  assert.deepEqual((await db.query('select status from public.linkedin_drafts')).rows, [{ status: 'dismissed' }]);
  const next = await seedEmail(db, 'next', 'next@example.test', 3);
  await send('wamid.vider', 'vider', true);
  assert.match(confirmations.filter(text => text.includes('ont été ignorés')).at(-1)!, /\(1\)/);
  const approval = await workflowStore(supabaseWorkflowRpc(supabase, transport)).ownerEvent({
    action: 'approve', draftId: next, context: 'wamid.next', messageId: 'wamid.stale-approve',
  });
  assert.equal(approval, 'ignored');
});

test('Live Gmail review requires actionable Gemini output and stores the reason for skips and review cards', async t => {
  const { db, supabase, transport } = await localDatabase(t);
  const modelOutputs: Record<string, unknown> = {
    saas: { is_client_or_actionable: false, category: 'newsletter_marketing', confidence: .99, summary: 'Prospection commerciale', draft_reply: '' },
    uncertain: { is_client_or_actionable: true, category: 'existing_client', confidence: .74, summary: 'Demande incertaine', draft_reply: '' },
    quote: { is_client_or_actionable: true, category: 'customer_inquiry', confidence: .94, summary: 'Devis de pompe à chaleur', draft_reply: 'Bonjour, quelle est la superficie à chauffer ?' },
    booking: { is_client_or_actionable: true, category: 'existing_client', confidence: .93, summary: 'Rendez-vous demandé', draft_reply: 'Which weekday works for your boiler service?' },
    leak: { is_client_or_actionable: true, category: 'urgent_emergency', confidence: .98, summary: 'Fuite active signalée', draft_reply: 'Please share the job-site address and best callback number.' },
  };
  const classify = createGmailClassifier({ provider: 'gemini', apiKey: 'fictional', model: 'primary', fallbackModel: 'secondary' }, 'fr',
    async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      assert.ok(request.generationConfig.responseJsonSchema.required.includes('is_client_or_actionable'));
      const { subject } = JSON.parse(request.contents[0].parts[0].text);
      return Response.json({ candidates: [{ finishReason: 'STOP', content: {
        parts: [{ text: subject === 'malformed' ? 'not JSON' : JSON.stringify(modelOutputs[subject]) }],
      } }] });
    });
  const cards: string[] = [];
  const marked: string[] = [];
  const alerts: string[] = [];
  const workflow = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, transport)), {
    async readInbox() {
      return ['saas', 'uncertain', 'malformed', 'quote', 'booking', 'leak'].map(id => ({ ...fixture, id,
        threadId: id, subject: id, body: id === 'quote' ? 'Bonjour, pourriez-vous chiffrer une pompe à chaleur ?' : id,
      }));
    },
    async markRead(id) { marked.push(id); },
    async sendReview(card) { return 'wamid.strict-' + cards.push(card.text); },
    async sendUrgentSms(text) { return 'fixture-sms-' + alerts.push(text); },
  }, () => {}, undefined, {
    classify,
    async recordSkip(id, reason) {
      await db.query('insert into public.gmail_skipped_messages (mailbox,message_id,reason) values ($1,$2,$3)', ['owner@example.test', id, reason]);
    },
  });
  await workflow.runCycle();
  assert.deepEqual(marked, ['quote', 'booking', 'leak']);
  assert.equal(alerts.length, 1);
  assert.equal(cards.length, 3);
  const snapshot = (await db.query<{ result: { pendingEmail: number; nudgeEmail: number; nudgeSender: string } }>(
    "select public.greenline_alert_snapshot('2000-01-01','2099-01-01','2099-01-01','15550100001') as result",
  )).rows[0].result;
  assert.equal(snapshot.pendingEmail, 3);
  assert.equal(snapshot.nudgeEmail, 3);
  assert.equal(snapshot.nudgeSender, 'Fictional Client');
  assert.match(cards[0], /Devis de pompe à chaleur.*quelle est la superficie/s);
  assert.match(cards[1], /Rendez-vous demandé.*Which weekday/s);
  assert.match(cards[2], /Fuite active signalée.*job-site address/s);
  assert.ok(cards.every(card => !card.includes('Thanks for your email')));
  assert.deepEqual((await db.query('select message_id,reason from public.gmail_skipped_messages order by message_id')).rows, [
    { message_id: 'malformed', reason: 'skipped_classifier' },
    { message_id: 'saas', reason: 'skipped_non_client' },
    { message_id: 'uncertain', reason: 'skipped_non_client' },
  ]);
});

test('normalizes E.164 phone formatting and rejects invalid phone inputs', () => {
  assert.equal(normalizePhone('+33 6 12-34-56-78'), '+33612345678');
  assert.equal(normalizePhone('+92 300 1234567'), '+923001234567');
  for (const invalid of ['33612345678', '+0123456789', '+1234567', '+1234567890123456', '++33612345678', '+33612345678 ext 2', ['+33612345678']]) {
    assert.equal(normalizePhone(invalid), undefined);
  }
});

test('dashboard phone changes control the signed webhook and WhatsApp and Twilio deliveries', async t => {
  const { db, supabase, transport: sql } = await localDatabase(t);
  const config = loadConfig({
    SUPABASE_URL: supabase.url, SUPABASE_SECRET_KEY: supabase.secretKey, GMAIL_OWNER_PASSWORD: 'fictional-admin',
    META_APP_SECRET: appSecret, WHATSAPP_VERIFY_TOKEN: 'fictional-verify', WHATSAPP_PHONE_NUMBER_ID: phoneNumberId,
    WHATSAPP_OWNER_ID: ownerNumber, WHATSAPP_ACCESS_TOKEN: 'fictional-token', WHATSAPP_DISPLAY_PHONE: '+15550100444',
    TWILIO_ACCOUNT_SID: 'AC' + '2'.repeat(32), TWILIO_AUTH_TOKEN: 'fictional-token',
    TWILIO_FROM_NUMBER: '+15550100111', URGENT_ALERT_PHONE_NUMBER: '+15550100122',
  });
  const sms: string[] = [];
  const whatsapp: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, 'log', (value: string) => logs.push(value));
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === supabase.url) return sql(input, init);
    if (url.hostname === 'api.twilio.com') {
      sms.push(new URLSearchParams(String(init?.body)).get('To')!);
      return Response.json({ sid: 'SM' + '1'.repeat(32), status: 'queued' });
    }
    assert.equal(url.hostname, 'graph.facebook.com');
    whatsapp.push(JSON.parse(String(init?.body)).to);
    return Response.json({ messages: [{ id: 'wamid.phone-test-' + whatsapp.length }] });
  };
  const server = createBackend(config, { transport, pollIntervalMs: 1000, reportIssue: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, fields: Record<string, string>, cookie = '') => fetch(base + path, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields), headers: { Cookie: cookie },
  });
  const login = await post('/login', { password: 'fictional-admin' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const page = () => fetch(base + '/dashboard', { headers: { Cookie: cookie } }).then(res => res.text());
  const before = await page();
  const csrf = /name="csrf" value="([^"]+)"/.exec(before)![1];
  assert.match(before, /•••• 0123/);
  const connect = '/dashboard/integrations/whatsapp/connect';
  const disconnect = '/dashboard/integrations/whatsapp/disconnect';
  assert.equal((await post(connect, { csrf, whatsapp_phone: '+33612345678' })).headers.get('location'), '/login');
  assert.equal((await post(connect, { whatsapp_phone: '+33612345678' }, cookie)).status, 403);
  assert.equal((await post(connect, { csrf, whatsapp_phone: '33612345678' }, cookie)).headers.get('location'), '/dashboard?error=invalid_whatsapp_phone');
  assert.equal((await post(connect, { csrf, whatsapp_phone: '+33 6 12 34 56 78' }, cookie)).headers.get('location'), '/dashboard?connected=whatsapp');
  assert.deepEqual((await db.query('select whatsapp_phone,sms_phone from public.owner_recipients')).rows,
    [{ whatsapp_phone: '+33612345678', sms_phone: '+33612345678' }]);
  await post(connect, { csrf, whatsapp_phone: '+33 6 12 34 56 78', sms_phone: '+92 300 1234567' }, cookie);
  const linked = await page();
  assert.match(linked, /•••• 5678.*•••• 4567/);
  assert.match(linked, /https:\/\/wa.me\/15550100444\?text=hi/);
  assert.doesNotMatch(linked, /33612345678|923001234567/);

  async function probe(from: string) {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages',
      value: { metadata: { phone_number_id: phoneNumberId }, messages: [{ from, type: 'interactive',
        interactive: { type: 'button_reply', button_reply: { id: 'greenline-probe:approve' } } }] },
    }] }] });
    const signature = createHmac('sha256', appSecret).update(body).digest('hex');
    assert.equal((await fetch(base + '/webhooks/whatsapp', {
      method: 'POST', body, headers: { 'X-Hub-Signature-256': 'sha256=' + signature },
    })).status, 200);
  }
  const workflow = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, sql)), {});
  async function runUrgent(id: string, status: 'sent' | 'failed') {
    await workflow.ingest({ ...fixture, id, threadId: id, subject: 'Water leak', body: 'The pipe is leaking.' });
    for (let attempt = 0; attempt < 100; attempt++) {
      const count = (await db.query<{ count: number }>('select count(*)::int as count from public.delivery_jobs where status = $1', [status])).rows[0].count;
      if (count === 2) return;
      await delay(30);
    }
    assert.fail('Urgent SMS and review jobs did not reach ' + status);
  }
  await probe(ownerNumber);
  await probe('33612345678');
  await runUrgent('linked', 'sent');
  assert.deepEqual(whatsapp, ['33612345678']);
  assert.deepEqual(sms, ['+923001234567']);
  assert.equal((await post(disconnect, {}, cookie)).status, 403);
  assert.equal((await post(disconnect, { csrf }, cookie)).headers.get('location'), '/dashboard?disconnected=whatsapp');
  assert.match(await page(), />Connect WhatsApp</);
  await probe('33612345678');
  await probe(ownerNumber);
  assert.equal(logs.filter(log => log.includes('"action":"probe"')).length, 1);
  await runUrgent('disconnected', 'failed');
  assert.equal(whatsapp.length, 1);
  assert.equal(sms.length, 1);
});

test('urgent email intake sends one Twilio alert, persists its SID, and reports safe API errors', async t => {
  const { db, supabase, transport } = await localDatabase(t);
  const sid = 'SM' + '1'.repeat(32);
  const config = loadTwilioConfig({
    TWILIO_ACCOUNT_SID: 'AC' + '2'.repeat(32), TWILIO_AUTH_TOKEN: 'fictional-token',
    TWILIO_FROM_NUMBER: '+15550100111', URGENT_ALERT_PHONE_NUMBER: '+15550100122',
  });
  assert.ok(config);
  assert.ok(config.to);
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
  assert.match(messages[0], /Quick Desk — URGENT.*client@example.test.*Possible leak or flooding/);
  assert.ok(messages[0].length < 320);
  assert.deepEqual((await db.query("select status, provider_message_id from public.delivery_jobs where kind = 'urgent_sms' order by created_at")).rows,
    [{ status: 'sent', provider_message_id: sid }, { status: 'failed', provider_message_id: null }]);
  assert.deepEqual(issues.map(issue => issue.step === 'delivery' && [issue.kind, issue.httpStatus, issue.twilioCode]), [['urgent_sms', 400, 21608]]);
  assert.ok(!JSON.stringify(issues).includes(config.token) && !JSON.stringify(issues).includes(config.to));
});

async function setup(t: TestContext, fixtures: IncomingEmail[], rejectSms?: Error, rejectEmail?: Error, language: 'fr' | 'en' = 'en') {
  const { db, supabase, transport } = await localDatabase(t);
  const sent: { id: string; card: ReviewCard }[] = [];
  const prompts: { id: string; text: string }[] = [];
  const receipts: string[] = [];
  const replies: { threadId?: string; raw: string }[] = [];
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
  }, issue => issues.push(issue), undefined, undefined, language);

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

test('Expired WhatsApp window sends a utility template, then Quick Reply opens the edit and approved delivery flow', async t => {
  const { db, supabase, transport: sqlTransport } = await localDatabase(t);
  await db.query("select public.greenline_whatsapp_expire($1, public.greenline_whatsapp_window($1))", [ownerNumber]);
  const config = loadConfig({
    SUPABASE_URL: supabase.url, SUPABASE_SECRET_KEY: supabase.secretKey,
    META_APP_SECRET: appSecret, WHATSAPP_VERIFY_TOKEN: 'fictional-verify',
    WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_OWNER_ID: ownerNumber,
    WHATSAPP_ACCESS_TOKEN: 'fictional-cloud-token',
    MORNING_BRIEF_LANGUAGE: 'en',
  });
  const calls: string[] = [];
  const outboundId = 'wamid.greenline-demo-1';
  const prompts: string[] = [];
  const templates: string[] = [];
  const sentReplies: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, 'log', (message: string) => logs.push(message));
  const cards: { body: { text: string }; action: { buttons: { type: string; reply: { id: string; title: string } }[] } }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname.split('/').at(-1)!);
    if (url.origin === supabase.url) return sqlTransport(input, init);

    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fictional-cloud-token');
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.messaging_product, 'whatsapp');
    assert.equal(payload.to, ownerNumber);
    assert.equal(String(url), payload.type === 'template'
      ? 'https://graph.facebook.com/v21.0/123456/messages' : 'https://graph.facebook.com/v23.0/123456/messages');
    if (payload.type === 'template') {
      templates.push(payload.template.name);
      return Response.json({ messages: [{ id: 'wamid.utility' }] });
    }
    if (payload.type === 'text') {
      prompts.push(payload.text.body);
      return Response.json({ messages: [{ id: prompts.length === 1 ? 'wamid.greenline-edit-prompt' : 'wamid.receipt-' + prompts.length }] });
    }
    assert.equal(payload.type, 'interactive');
    assert.equal(payload.interactive.type, 'button');
    cards.push(payload.interactive);
    return Response.json({ messages: [{ id: `wamid.greenline-demo-${cards.length}` }] });
  };
  const staging = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase, transport)), {});
  const threadId = 'fictional-gmail-thread';
  await staging.ingest({ ...fixture, id: threadId, threadId, subject: 'Fictional quote', body: '' });
  const issues: WorkflowIssue[] = [];
  const app = createBackend(config, { transport, pollIntervalMs: 1000, reportIssue: issue => issues.push(issue), providers: {
    mailboxAddress: 'owner@example.test',
    sendReply: async message => { sentReplies.push(Buffer.from(message.raw, 'base64url').toString()); return 'mock-gmail-message'; },
  } });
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
    await waitFor(async () => (await jobs()).some(job => job.provider_message_id === 'wamid.utility'));
    assert.deepEqual(templates, ['greenline_new_email']);
    assert.equal(cards.length, 0);
    const tap = { id: 'wamid.template-tap', from: ownerNumber, type: 'button', context: { id: 'wamid.utility' },
      button: { text: 'Voir le brouillon', payload: ' VOIR LE BROUILLON ' } };
    await webhook([tap, tap]);
    await webhook([tap]);
    assert.ok((await db.query<{ at: string }>('select public.greenline_whatsapp_window($1) as at', [ownerNumber])).rows[0].at);
    await waitFor(async () => (await jobs()).some(job => job.provider_message_id === outboundId));
    await waitFor(async () => (await jobs())[0]?.status === 'sent');
    assert.deepEqual(await jobs(), [{ kind: 'draft_review', status: 'sent', provider_message_id: outboundId }]);
    assert.equal(cards.length, 1);
    assert.match(cards[0].body.text, /Subject:\* Re: Fictional quote/);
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
      '✏️ *What would you like to send?*\nPaste your exact reply (up to 400 characters).',
    ]);
    assert.equal(cards.length, 1);
    const reply = { id: 'wamid.owner-replacement', from: ownerNumber, type: 'text', text: { body: 'Replacement draft text.' } };
    await webhook([{ ...reply, from: '15550100124' }, { ...reply, context: { id: 'wamid.unrelated' } }]);
    assert.deepEqual((await db.query('select version from public.draft_versions')).rows, [{ version: 1 }]);
    await webhook([reply, reply]);
    await webhook([reply]);
    await waitFor(async () => (await jobs()).some(job => job.provider_message_id === 'wamid.greenline-demo-2'));
    assert.equal(cards.length, 2);
    assert.match(cards[1].body.text, /Updated reply[\s\S]*Replacement draft text\./);
    assert.equal((await jobs()).some(job => job.kind === 'email_reply'), false);
    await webhook([{
      id: 'wamid.owner-approve', from: ownerNumber, type: 'interactive', context: { id: 'wamid.greenline-demo-2' },
      interactive: { type: 'button_reply', button_reply: cards[1].action.buttons[0].reply },
    }]);
    await waitFor(async () => (await jobs()).some(job => job.kind === 'email_reply' && job.status === 'sent' && job.provider_message_id === 'mock-gmail-message'));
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
    assert.deepEqual(issues, []);
    assert.equal(sentReplies.length, 1);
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
  assert.match(original.card.text, /From:\* Fictional Client \(client@example.test\)\n\*Subject:\* Re: Quote request/);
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
  assert.match(prompts[0].text, /Paste your exact reply/);
  await revision(original, 'owner-too-long', 'x'.repeat(401));
  await revision(prompts[0], 'owner-revision-1', 'Thanks. Could you send the room dimensions?');
  await revision(original, 'owner-revision-1', 'Thanks. Could you send the room dimensions?');
  await tap(original, 'Approve', 'old-approve');
  await workflow.runCycle();
  assert.equal(sent.length, 2);
  assert.equal(replies.length, 0);
  const updated = sent[1];
  assert.match(updated.card.text, /Updated reply[\s\S]*Thanks. Could you send the room dimensions\?/);
  await Promise.all([
    tap(updated, 'Approve', 'owner-approve-2'),
    tap(updated, 'Approve', 'owner-approve-2'),
    tap(updated, 'Approve', 'owner-approve-2-again'),
  ]);
  await workflow.runCycle();
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.deepEqual(receipts.slice().sort(), [
    '✅ *Email sent* to Fictional Client (client@example.test) (Re: Quote request).',
    '✅ This draft was already approved.',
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
    ...fixture, id: 'other-1', threadId: 'thread-2', internetMessageId: '<other@example.test>',
    subject: 'Thanks for your time', body: 'I appreciate the visit.',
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
    '🗑️ *Draft discarded.* Nothing was sent.',
    '🗑️ This draft was already discarded.',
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
  }], undefined, new EmailDeliveryRejected('gmail_rejected'), 'fr');
  await workflow.runCycle();
  await tap(sent[0], 'Approve', 'failed-reply-approval');
  await workflow.runCycle();
  await tap(sent[0], 'Approve', 'failed-reply-approval');
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.deepEqual(receipts, ["⚠️ Impossible d'envoyer l'e-mail : Gmail a refusé l’envoi."]);
  assert.deepEqual((await db.query("select status from public.delivery_jobs where kind = 'email_reply'")).rows, [{ status: 'failed' }]);
});

async function seedStandaloneDemo(db: PGlite, subject: string) {
  await db.query(`with email as (
      insert into public.incoming_emails (gmail_message_id, gmail_thread_id, sender, subject, body, category, received_at)
      values ('standalone-demo', '', 'Fictional Client <client@example.test>', $1, 'Demo inquiry', 'other', now()) returning id
    ), draft as (
      insert into public.draft_versions (email_id, version, recipient, subject, body)
      select id, 1, 'client@example.test', $1, 'Votre demande a bien été reçue.' from email returning id, email_id
    )
    insert into public.delivery_jobs (email_id, draft_version_id, kind)
    select email_id, id, 'draft_review' from draft`, [subject]);
}

test('standalone and previously seeded demo approvals send to the owner and queue a receipt', async t => {
  const { db, workflow, sent, replies, receipts, tap } = await setup(t, [
    { ...fixture, id: 'old-demo', threadId: testReviewThreadPrefix + '2026-11-23-devis',
      internetMessageId: '<synthetic@example.test>', subject: '[DÉMO] Legacy reply', body: 'A second demo inquiry' },
  ], undefined, undefined, 'fr');
  await seedStandaloneDemo(db, '[DÉMO] Standalone reply');
  await workflow.runCycle();
  assert.equal(sent.length, 2);
  for (const [index, card] of sent.entries()) {
    assert.equal(await tap(card, 'Approve', 'demo-approval-' + index), 200);
  }
  await workflow.runCycle();
  assert.equal(replies.length, 2);
  for (const reply of replies) {
    assert.equal(reply.threadId, undefined);
    const mime = Buffer.from(reply.raw, 'base64url').toString();
    assert.match(mime, /\r\nTo: owner@example\.test\r\n/);
    assert.doesNotMatch(mime, /In-Reply-To:|References:/);
  }
  assert.deepEqual(receipts, Array(2).fill('✅ Réponse envoyée à owner@example.test.'));
  assert.deepEqual((await db.query("select status from public.delivery_jobs where kind = 'email_reply'")).rows,
    [{ status: 'sent' }, { status: 'sent' }]);
});

test('an ambiguous Gmail failure queues a warning and is never sent twice', async t => {
  const { db, workflow, sent, replies, receipts, tap } = await setup(t, [], undefined, new Error('Gmail timed out'));
  await seedStandaloneDemo(db, '[DÉMO] Timeout');
  await workflow.runCycle();
  assert.equal(await tap(sent[0], 'Approve', 'uncertain-approval'), 200);
  await workflow.runCycle();
  await workflow.runCycle();
  assert.equal(replies.length, 1);
  assert.deepEqual(receipts, ['⚠️ Email delivery could not be confirmed. Check Sent in Gmail before trying again.']);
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
