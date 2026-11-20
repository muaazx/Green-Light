import { createApp } from './app.ts';
import type { loadConfig } from './config.ts';
import { supabaseWorkflowRpc } from './supabase.ts';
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
  if (!providers) return createApp(config, transport);
  if (!config.supabase || !config.whatsapp) {
    throw new Error('Configure Supabase and WhatsApp before starting the Greenline worker');
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error('Greenline polling interval must be at least one second');
  }

  const store = workflowStore(supabaseWorkflowRpc(config.supabase, transport));
  const workflow = createWorkflow(store, providers, reportIssue);
  const server = createApp(config, transport, undefined, workflow);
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
