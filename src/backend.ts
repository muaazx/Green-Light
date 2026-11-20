import { createApp } from './app.ts';
import type { loadConfig } from './config.ts';
import { createDraftingProvider } from './llm/provider.ts';
import { supabaseWorkflowRpc } from './supabase.ts';
import { createWhatsAppSender } from './whatsapp/cloud.ts';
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
  const whatsapp = config.whatsappSend && createWhatsAppSender(config.whatsappSend, transport);
  const workflow = createWorkflow(store, { ...whatsapp, ...providers }, reportIssue, createDraftingProvider(config.llm, transport));
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let polling = false;
  let wakeRequested = false;

  function schedulePoll() {
    clearTimeout(timer);
    timer = setTimeout(poll, wakeRequested ? 0 : pollIntervalMs);
    wakeRequested = false;
  }

  const server = createApp(config, transport, undefined, {
    async handleOwnerEvent(event) {
      const result = await workflow.handleOwnerEvent(event);
      if (running && result === 'recorded') {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
      return result;
    },
  });
  if (!whatsapp && !providers) return server;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error('Greenline polling interval must be at least one second');
  }
  async function poll() {
    polling = true;
    try {
      await workflow.runCycle();
    } catch {
      console.error('Greenline worker cycle failed');
    } finally {
      polling = false;
      if (running) schedulePoll();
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
