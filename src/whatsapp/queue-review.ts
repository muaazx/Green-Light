import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.ts';
import { createDraftingProvider } from '../llm/provider.ts';
import { supabaseWorkflowRpc } from '../supabase.ts';
import { workflowStore } from '../workflow/store.ts';
import { createWorkflow, testReviewThreadPrefix } from '../workflow/workflow.ts';

try {
  const { supabase, llm } = loadConfig();
  if (!supabase) throw new Error('Configure SUPABASE_URL and SUPABASE_SECRET_KEY before queuing a review');

  const workflow = createWorkflow(workflowStore(supabaseWorkflowRpc(supabase)), {}, undefined, createDraftingProvider(llm));
  const id = testReviewThreadPrefix + randomUUID();
  const created = await workflow.ingest({
    id,
    threadId: id,
    sender: 'Quick Desk Demo <review@example.test>',
    subject: 'Quick Desk test quote request',
    body: 'Could you send a quote for a fictional flooring job?',
    receivedAt: new Date().toISOString(),
  });
  if (!created) throw new Error('A review already exists for this test message');
  console.log(`Queued test draft ${id}. The running Quick Desk worker will send the WhatsApp review.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not queue a WhatsApp test draft');
  process.exitCode = 1;
}
