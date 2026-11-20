import { createApp } from './app.ts';
import type { loadConfig } from './config.ts';
import { supabaseWorkflowRpc } from './supabase.ts';
import { whatsappReviewSender } from './whatsapp/cloud.ts';
import { workflowStore } from './workflow/store.ts';
import { createWorkflow, type WorkflowIssue, type WorkflowProviders } from './workflow/workflow.ts';

interface BackendOptions {
  providers?: WorkflowProviders;
  transport?: typeof fetch;
  reportIssue?: (issue: WorkflowIssue) => void;
  pollIntervalMs?: number;
}

export function createBackend(
  config: ReturnType<typeof loadConfig>,
  { providers, transport = fetch, reportIssue, pollIntervalMs = 30_000 }: BackendOptions = {},
) {
  if (!config.supabase) {
    if (providers) throw new Error('Configure Supabase before starting the Greenline worker');
    return createApp(config, transport);
  }

  const store = workflowStore(supabaseWorkflowRpc(config.supabase, transport));
  const sendReview = config.whatsappSend && whatsappReviewSender(config.whatsappSend, transport);
  const workflow = createWorkflow(store, { sendReview, ...providers }, reportIssue);
  const server = createApp(config, transport, undefined, workflow);
  if (!sendReview && !providers) return server;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error('Greenline polling interval must be at least one second');
  }
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  async function poll() {
    try {
      await workflow.runCycle();
    } catch {
      console.error('Greenline worker cycle failed');
    } finally {
      if (running) timer = setTimeout(poll, pollIntervalMs);
    }
  }

  server.on('listening', () => {
    running = true;
    void poll();
  });
  server.on('close', () => {
    running = false;
    clearTimeout(timer);
  });
  return server;
}
