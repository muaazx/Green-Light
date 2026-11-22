import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftingProvider, loadLlmConfig, type DraftInput } from '../src/llm/provider.ts';
import type { WorkflowStore } from '../src/workflow/store.ts';
import { createWorkflow } from '../src/workflow/workflow.ts';

const input: DraftInput = {
  subject: 'Devis chauffage',
  body: 'Bonjour, pourriez-vous me transmettre un devis ?',
  fallback: { category: 'quote', language: 'fr', body: 'Merci pour votre demande.' },
};
const suggestion = { category: 'quote', language: 'fr', body: 'Bonjour, pourriez-vous préciser le type de chauffage ?' };

function geminiResult(text: string, finishReason = 'STOP') {
  return Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });
}

test('selects the configured provider and defaults to stub without keys', async () => {
  assert.equal(loadLlmConfig({ GEMINI_API_KEY: 'gemini', ANTHROPIC_API_KEY: 'claude' }).provider, 'gemini');
  assert.equal(loadLlmConfig({ ANTHROPIC_API_KEY: 'claude' }).provider, 'anthropic');
  assert.equal(loadLlmConfig({ LLM_PROVIDER: 'stub', GEMINI_API_KEY: 'gemini' }).provider, 'stub');
  assert.deepEqual(await createDraftingProvider(loadLlmConfig({})).draft(input), input.fallback);
  assert.throws(() => loadLlmConfig({ LLM_PROVIDER: 'gemini' }), /GEMINI_API_KEY/);
});

test('Gemini stops after a successful flash-lite request', async () => {
  const urls: string[] = [];
  const provider = createDraftingProvider(loadLlmConfig({ GEMINI_API_KEY: 'fictional-gemini-key' }), async url => {
    urls.push(String(url));
    return geminiResult(JSON.stringify(suggestion));
  });
  assert.deepEqual(await provider.draft(input), suggestion);
  assert.deepEqual(urls, ['https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent']);
});

for (const status of [429, 503]) {
  test(`Gemini uses flash-lite and makes one hydrogen fallback request on HTTP ${status}`, async () => {
    const urls: string[] = [];
    const starts: number[] = [];
    const provider = createDraftingProvider(loadLlmConfig({ GEMINI_API_KEY: 'fictional-gemini-key' }), async (url, init) => {
      urls.push(String(url));
      starts.push(performance.now());
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'fictional-gemini-key');
      assert.ok(init?.signal instanceof AbortSignal);
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(Object.keys(request.generationConfig).sort(), ['maxOutputTokens', 'responseJsonSchema', 'responseMimeType']);
      assert.equal(request.generationConfig.responseMimeType, 'application/json');
      assert.match(request.systemInstruction.parts[0].text, /French HVAC and plumbing contractor/);
      const prompt = JSON.parse(request.contents[0].parts[0].text);
      assert.equal(prompt.languageHint, 'fr');
      return urls.length === 1 ? new Response(null, { status }) : geminiResult(JSON.stringify(suggestion));
    });
    assert.deepEqual(await provider.draft(input), suggestion);
    assert.ok(starts[1] - starts[0] >= 1450);
    assert.deepEqual(urls, [
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
    ]);
  });
}

test('Gemini rejects malformed and truncated output, and skips model retry on 404 or timeout', async () => {
  for (const response of [
    () => geminiResult('Here is the draft: ' + JSON.stringify(suggestion)),
    () => geminiResult(JSON.stringify({ ...suggestion, extra: 'not allowed' })),
    () => geminiResult(JSON.stringify(suggestion), 'MAX_TOKENS'),
    () => new Response(null, { status: 404 }),
    () => { throw new DOMException('Timed out', 'TimeoutError'); },
  ]) {
    let calls = 0;
    const provider = createDraftingProvider(loadLlmConfig({ GEMINI_API_KEY: 'fictional-gemini-key' }), async () => {
      calls++;
      return response();
    });
    await assert.rejects(provider.draft(input));
    assert.equal(calls, 1);
  }
});

test('Anthropic uses the same structured drafting interface', async () => {
  const config = loadLlmConfig({ LLM_PROVIDER: 'anthropic', GEMINI_API_KEY: 'other', ANTHROPIC_API_KEY: 'fictional-claude-key' });
  const provider = createDraftingProvider(config, async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
    assert.equal(new Headers(init?.headers).get('x-api-key'), 'fictional-claude-key');
    const request = JSON.parse(String(init?.body));
    assert.equal(request.model, 'claude-sonnet-4-5');
    assert.equal(request.output_config.format.type, 'json_schema');
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(suggestion) }] });
  });
  assert.deepEqual(await provider.draft(input), suggestion);
});

test('intake uses the model draft while local urgency and French fallback survive provider failures', async () => {
  const received: Parameters<WorkflowStore['ingest']>[] = [];
  const store: WorkflowStore = {
    async ingest(...args) { received.push(args); return true; },
    async ownerEvent() { return 'ignored'; },
    async claimDelivery() { return null; },
    async finishDelivery() { return false; },
    async expireDeliveries() { return []; },
    async emailEditContext() { return null; },
  };
  const responses = [geminiResult(JSON.stringify(suggestion)), new Response('upstream echoed fictional-gemini-key', { status: 404 }),
    geminiResult(JSON.stringify(suggestion))];
  const provider = createDraftingProvider(loadLlmConfig({ GEMINI_API_KEY: 'fictional-gemini-key' }), async () => responses.shift()!);
  const issues: unknown[] = [];
  const workflow = createWorkflow(store, {}, issue => issues.push(issue), provider);
  const email = { id: 'test', threadId: 'fictional', sender: 'client@example.test', receivedAt: '2026-11-20T09:00:00Z' };
  await workflow.ingest({ ...email, subject: input.subject, body: input.body });
  await workflow.ingest({ ...email, subject: input.subject, body: input.body });
  await workflow.ingest({ ...email, subject: 'Urgence : fuite', body: 'Une canalisation a cédé.' });
  assert.equal(received[0][2]?.body, suggestion.body);
  assert.match(received[1][2]?.body ?? '', /Merci pour votre demande de devis/);
  assert.equal(received[2][1], 'urgent');
  assert.match(received[2][2]?.body ?? '', /signalé ce problème/);
  assert.deepEqual(issues, [{
    step: 'drafting', provider: 'gemini', model: 'gemini-3.5-flash-lite', httpStatus: 404, code: 'http_error',
  }]);
});
