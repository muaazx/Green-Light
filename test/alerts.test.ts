import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alertDefaults, createOperationsAlerts } from '../src/alerts.ts';
import { cleanEmailReply, messages } from '../src/messages.ts';
import { DeliveryRejected } from '../src/workflow/workflow.ts';

test('bilingual approval, confirmation, and SMS templates stay concise and preserve approved email content', () => {
  const draft = { id: 'test', version: 1, category: 'urgent' as const, recipient: 'client@example.test',
    senderLabel: 'Camille', subject: 'Leak', summary: 'A pipe is leaking.', body: 'Can you confirm the address?' };
  const fr = messages('fr');
  const en = messages('en');
  assert.match(en.email(draft), /Urgent Customer Email.*Camille \(client@example.test\).*Suggested Reply/s);
  assert.match(fr.email(draft), /Email client urgent.*Camille.*Réponse proposée/s);
  assert.match(en.linkedin('video', 'Preview'), /LinkedIn Video Post.*7 chars/s);
  assert.match(fr.linkedin('image', 'Brouillon'), /Photo LinkedIn.*9 caractères/s);
  assert.match(en.emailReceipt('Sent reply to example', draft), /Email sent.*Camille/);
  assert.match(fr.discarded, /Aucun envoi/);
  assert.match(fr.help, /agenda.*post/s);
  for (const copy of [fr, en]) assert.ok(copy.urgentSms('Client'.repeat(90), 'Leak'.repeat(90), true).length < 300);
  assert.equal(cleanEmailReply('# Hello Camille\r\n\r\n\r\n**Thanks** for your note.\r\n\r\nBest,\nMarie'),
    'Hello Camille\n\nThanks for your note.\n\nBest,\nMarie');
});

test('operations reminders, pending approvals, recap, and health alerts deduplicate across workers', async () => {
  const sent: string[] = [];
  const sms: string[] = [];
  const claims = new Set<string>();
  const calendar: Parameters<typeof createOperationsAlerts>[1]['calendar'] = async (_start, end) =>
    end.startsWith('2026-11-24') ? [{
      id: 'tomorrow-job', summary: 'Morning visit', start: { dateTime: '2026-11-24T08:30:00Z' }, end: { dateTime: '2026-11-24T09:30:00Z' },
    }] : [
      { id: 'previous-job', summary: 'Service call', start: { dateTime: '2026-11-23T17:45:00Z' }, end: { dateTime: '2026-11-23T18:25:00Z' } },
      { id: 'next-job', summary: 'Boiler repair', location: '4 rue du Port', start: { dateTime: '2026-11-23T18:40:00Z' }, end: { dateTime: '2026-11-23T19:30:00Z' } },
    ];
  const dependencies: Parameters<typeof createOperationsAlerts>[1] = {
    owner: async () => '15550100001', calendar,
    whatsapp: async text => { if (text.includes('LinkedIn in Quick Desk:')) throw new DeliveryRejected('fixture'); sent.push(text); },
    sms: async text => { sms.push(text); },
    linkedin: async () => ({ generation: 'fixture', linkedin_expires_at: '2026-11-23T17:00:00Z' }),
    store: {
      preferences: async () => alertDefaults,
      claim: async key => { if (claims.has(key)) return false; claims.add(key); return true; },
      snapshot: async () => ({ pendingEmail: 5, pendingLinkedin: 0, answered: 3, published: 2,
        nudgeEmail: 5, nudgeLinkedin: 0, nudgeSender: 'Camille' }),
    },
  };
  const config = { language: 'en' as const, timezone: 'Europe/Paris', dashboard: 'https://greenline.example.test/dashboard' };
  const now = new Date('2026-11-23T18:00:00Z');
  const first = createOperationsAlerts(config, dependencies);
  const second = createOperationsAlerts(config, dependencies);
  await Promise.all([first.run(now), second.run(now)]);
  await first.health('Gmail', 'fixture-google');
  await second.health('Gmail', 'fixture-google');
  assert.equal(sent.filter(item => /Upcoming Job/.test(item)).length, 1);
  assert.match(sent.find(item => item.includes('Boiler repair'))!, /Tight schedule/);
  assert.match(sent.find(item => item.includes('Boiler repair'))!, /https:\/\/maps.google.com\/\?q=4%20rue%20du%20Port/);
  assert.equal(sent.filter(item => item.includes('waiting for approval')).length, 1);
  assert.match(sent.find(item => item.includes('waiting for approval'))!, /5 customer replies.*Reply “clear”/);
  const recap = sent.find(item => item.includes('Your day at a glance'));
  assert.match(recap!, /Customer replies sent: 3.*LinkedIn posts published: 2.*09:30.*Morning visit/s);
  assert.equal(sent.filter(item => item.includes('Your day at a glance')).length, 1);
  assert.equal(sent.filter(item => item.includes('Reconnect Gmail')).length, 1);
  assert.equal(sms.length, 1);
  assert.match(sms[0], /LinkedIn.*\/dashboard/);
  assert.match(await first.pending(now), /5 email\(s\).*0 LinkedIn/);
});
