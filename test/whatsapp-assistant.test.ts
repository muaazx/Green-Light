import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantData } from '../src/whatsapp/chat-data.ts';
import { quickDeskAssistant } from '../src/whatsapp/assistant.ts';
import { createGmailSearch } from '../src/email/gmail.ts';

const owner = '15550100001';
const now = new Date('2026-11-23T07:00:00Z');
function fixture() {
  const calls: string[] = [];
  const data = assistantData({
    timezone: 'Europe/Paris',
    store: {
      pending: async () => [{ subject: 'Estimate' }],
      activity: async () => [],
      emailStatus: async () => ({ mail: { urgent: true, status: 'pending' } }),
    },
    activityCounts: async () => ({ pendingEmail: 2, pendingLinkedin: 1, answered: 3, published: 1 }),
    health: async () => ({ gmail: 'connected', linkedin: 'connected' }),
    calendar: async () => {
      calls.push('calendar');
      return [{ status: 'confirmed', summary: 'Jean — chaudière', start: { dateTime: '2026-11-23T09:00:00+01:00' },
        location: '12 rue Exemple', attendees: [{ displayName: 'Jean' }] }];
    },
    email: async () => {
      calls.push('email');
      return [{ id: 'mail', threadId: 'thread', sender: 'Jean', subject: 'Fuite', snippet: 'Chaudière',
        timestamp: now.toISOString() }];
    },
  }, owner, now);
  return { data, calls };
}

test('hii gives an English greeting with live calendar and draft counts', async () => {
  const { data, calls } = fixture();
  const response = await quickDeskAssistant(undefined)('hii', [], data, async () => assert.fail('Unexpected workflow'));
  assert.match(response, /Quick Desk.*1 confirmed appointment.*3 pending draft/);
  assert.deepEqual(calls, ['calendar']);
});

for (const [question, tool, source, args, reply, evidence] of [
  ['whats our daily rundown??', 'get_daily_rundown', 'calendar', {}, 'Today you have 1 appointment and 3 pending drafts.', 'Estimate'],
  ['des emails récents ?', 'search_emails', 'email', {}, 'Jean vous a écrit au sujet d’une fuite.', 'Fuite'],
  ['quel est mon prochain rendez-vous ?', 'search_calendar_events', 'calendar', { query: 'jean' }, 'Rendez-vous avec Jean à 09:00, 12 rue Exemple.', '12 rue Exemple'],
] as const) {
  test('uses ' + tool + ' for ' + question, async () => {
    const { data, calls } = fixture();
    const config = { provider: 'gemini' as const, apiKey: 'fixture', model: 'gemini-test', fallbackModel: 'gemini-fallback' };
    const fn = { functionCall: { name: tool, args }, thoughtSignature: 'fixture-signature' };
    const answer = quickDeskAssistant(config, async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.match(request.systemInstruction.parts[0].text, /language of their latest question/);
      assert.equal(request.contents[0].parts[0].text, 'Earlier context');
      assert.equal(request.contents[1].parts[0].text, question);
      if (request.contents.length === 2) return Response.json({ candidates: [{ content: { parts: [fn] } }] });
      assert.deepEqual(request.contents[2].parts[0], fn);
      assert.ok(JSON.stringify(request.contents[3]).includes(evidence));
      return Response.json({ candidates: [{ content: { parts: [{ text: reply }] } }] });
    });
    assert.equal(await answer(question, [{ role: 'user', content: 'Earlier context' }], data, async () => assert.fail()), reply);
    assert.deepEqual(calls, [source]);
  });
}

test('a tool call cannot dismiss drafts without a direct owner request', async () => {
  const { data } = fixture();
  const config = { provider: 'gemini' as const, apiKey: 'fixture', model: 'gemini-test', fallbackModel: 'gemini-fallback' };
  const answer = quickDeskAssistant(config, async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const parts = request.contents.length === 1
      ? [{ functionCall: { name: 'run_whatsapp_workflow', args: { action: 'dismiss_all_drafts' } } }]
      : [{ text: 'Please confirm by saying Clear all drafts.' }];
    return Response.json({ candidates: [{ content: { parts } }] });
  });
  let actions = 0;
  const run = async () => { actions++; };
  await answer('What drafts are pending?', [], data, run);
  assert.equal(actions, 0);
  await answer('Clear all drafts', [], data, run);
  assert.equal(actions, 1);
});

test('Gmail search skips List-Unsubscribe and no-reply senders and includes requested customer messages', async () => {
  const read = async () => ({ accessToken: 'test-oauth', email: 'owner@example.test' }) as Awaited<ReturnType<Parameters<typeof createGmailSearch>[0]>>;
  const search = createGmailSearch(read, async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/messages')) {
      assert.match(url.searchParams.get('q')!, /from:"Jean"/);
      return Response.json({ messages: ['automation','newsletter','genuine'].map(id => ({ id })) });
    }
    const id = url.pathname.split('/').at(-1);
    return Response.json({ threadId: 'test', internalDate: String(now.valueOf()), snippet: 'Job update', payload: {
      headers: [{ name: 'From', value: id === 'automation' ? 'noreply@example.test' : 'Jean <jean@example.test>' },
        { name: 'Subject', value: id }, ...(id === 'newsletter' ? [{name:'List-Unsubscribe',value:'test'}] : [])],
    } });
  });
  assert.deepEqual((await search('', 'Jean', 5, false))?.map(x => x.id), ['genuine']);
  assert.equal((await search('', 'Jean', 5, true))?.length, 3);
});
