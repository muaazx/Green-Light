import { createApp } from './app.ts';
import type { loadConfig } from './config.ts';
import { createGmailProvider, createGoogleConnectionReader, gmailDatabase } from './email/gmail.ts';
import { createCalendarBrief } from './calendar.ts';
import { createGoogleOAuth } from './email/google-oauth.ts';
import { createTwilioSender } from './sms/twilio.ts';
import { createDraftingProvider } from './llm/provider.ts';
import { createGmailClassifier } from './llm/gmail-intent.ts';
import { supabaseWorkflowRpc } from './supabase.ts';
import { createWhatsAppSender } from './whatsapp/cloud.ts';
import { recipientStore } from './recipients.ts';
import { workflowStore } from './workflow/store.ts';
import { createWorkflow, type WorkflowIssue, type WorkflowProviders } from './workflow/workflow.ts';
import { linkedinStorage } from './linkedin/storage.ts';
import { linkedinOAuth } from './linkedin/oauth.ts';
import { linkedinWorkflow } from './linkedin/workflow.ts';
import { pendingMediaStore } from './linkedin/media.ts';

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
  const recipients = recipientStore(config.supabase, {
    whatsapp: config.whatsapp?.ownerId ? '+' + config.whatsapp.ownerId : undefined,
    sms: config.twilio?.to,
  }, transport);
  const whatsapp = config.whatsappSend && createWhatsAppSender(config.whatsappSend, transport, recipients.resolve);
  const gmailDb = config.gmail && gmailDatabase(config.supabase, config.gmail.clientSecret, transport);
  const googleOAuth = config.gmail && gmailDb && createGoogleOAuth(config.gmail, gmailDb.connections, transport);
  const readGoogle = config.gmail && gmailDb && createGoogleConnectionReader(config.gmail, gmailDb.connections, transport);
  const gmail = whatsapp && config.gmail && gmailDb && createGmailProvider(config.gmail, gmailDb, transport, readGoogle);
  const calendar = whatsapp && gmailDb && readGoogle &&
    createCalendarBrief(config.calendar, readGoogle, gmailDb.claimBrief, whatsapp.sendReceipt, transport,
      async () => !!(await recipients.resolve()).whatsapp);
  const sms = config.twilio && createTwilioSender(config.twilio, transport, recipients.resolve);
  const linkedDb = config.linkedin && linkedinStorage(config.supabase, config.linkedin.clientSecret, transport);
  const linkedOAuth = config.linkedin && linkedDb && linkedinOAuth(config.linkedin, linkedDb, transport);
  const social = linkedDb && config.linkedin && config.linkedinGemini && config.whatsappSend && whatsapp &&
    linkedinWorkflow(linkedDb, config.linkedinGemini, config.whatsappSend, whatsapp, recipients.resolve, {
      media: pendingMediaStore(config.supabase, transport),
      dashboard: new URL('/dashboard', config.appBaseUrl || config.linkedin.redirectUri).href,
      apiVersion: config.linkedin.apiVersion,
      ffmpeg: config.linkedin.ffmpeg,
    }, transport);
  const gmailTriage = config.gmail && gmailDb ? {
    classify: config.gmailGemini && createGmailClassifier(config.gmailGemini, config.calendar.language === 'en' ? 'en' : 'fr', transport),
    recordSkip: (id: string, reason: 'skipped_non_client' | 'skipped_classifier') => gmailDb.recordSkip(config.gmail!.email, id, reason),
  } : undefined;
  const workflow = createWorkflow(store, { ...whatsapp, ...gmail, sendUrgentSms: sms, ...providers }, reportIssue,
    createDraftingProvider(config.llm, transport), gmailTriage);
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
    handleSocialEvent: social && (async event => {
      const result = await social.handle(event);
      if (running && result === 'recorded') {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
      return result;
    }),
    async handleOwnerEvent(event) {
      const result = await workflow.handleOwnerEvent(event);
      if (result === 'ignored' && calendar && gmailDb && event.action === 'revision' && !event.context &&
          /^(?:agenda|brief)$/i.test(event.body.trim())) {
        try {
          if (!await gmailDb.revisionSeen(event.messageId) && await calendar.send(new Date(), 'command:' + event.messageId)) {
            return 'brief_sent';
          }
        } catch {
          console.error('Greenline could not send the requested Calendar brief');
        }
      }
      if (running && (result === 'recorded' || result === 'already_approved' || result === 'already_rejected')) {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
      return result;
    },
  }, googleOAuth, gmailDb?.connections, calendar && calendar.send, recipients, linkedOAuth);
  if (!whatsapp && !sms && !providers) return server;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error('Greenline polling interval must be at least one second');
  }
  async function poll() {
    polling = true;
    try {
      await Promise.all([
        workflow.runCycle().catch(() => console.error('Greenline worker cycle failed')),
        calendar?.daily().catch(() => console.error('Greenline could not send the daily Calendar brief')),
        social?.run().catch(() => console.error('Greenline LinkedIn worker cycle failed')),
      ]);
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
