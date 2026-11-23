import { createApp } from './app.ts';
import type { loadConfig } from './config.ts';
import { createGmailSearch, createGmailProvider, createGoogleConnectionReader, gmailDatabase } from './email/gmail.ts';
import { createCalendarBrief, createCalendarReader } from './calendar.ts';
import { createGoogleOAuth, GoogleTokenError } from './email/google-oauth.ts';
import { createTwilioSender } from './sms/twilio.ts';
import { createDraftingProvider } from './llm/provider.ts';
import { createGmailClassifier, createGmailReviser } from './llm/gmail-intent.ts';
import { supabaseWorkflowRpc } from './supabase.ts';
import { quickDeskAssistant } from './whatsapp/assistant.ts';
import { assistantData } from './whatsapp/chat-data.ts';
import { chatStorage } from './whatsapp/chat-storage.ts';
import { whatsappWindowStore } from './whatsapp/templates.ts';
import { createWhatsAppSender } from './whatsapp/cloud.ts';
import { recipientStore } from './recipients.ts';
import { workflowStore } from './workflow/store.ts';
import { createWorkflow, DeliveryRejected, type WorkflowIssue, type WorkflowProviders } from './workflow/workflow.ts';
import { linkedinStorage } from './linkedin/storage.ts';
import { linkedinOAuth } from './linkedin/oauth.ts';
import { linkedinWorkflow } from './linkedin/workflow.ts';
import { pendingMediaStore } from './linkedin/media.ts';
import { alertStorage, createOperationsAlerts } from './alerts.ts';
import { messageLanguage, messages } from './messages.ts';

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
    if (providers) throw new Error('Configure Supabase before starting the Quick Desk worker');
    return createApp(config, transport);
  }

  const store = workflowStore(supabaseWorkflowRpc(config.supabase, transport));
  const recipients = recipientStore(config.supabase, {
    whatsapp: config.whatsapp?.ownerId ? '+' + config.whatsapp.ownerId : undefined,
    sms: config.twilio?.to,
  }, transport);
  const whatsappState = whatsappWindowStore(config.supabase, transport);
  const whatsapp = config.whatsappSend && createWhatsAppSender(config.whatsappSend, transport, recipients.resolve, whatsappState);
  const gmailDb = config.gmail && gmailDatabase(config.supabase, config.gmail.clientSecret, transport);
  const googleOAuth = config.gmail && gmailDb && createGoogleOAuth(config.gmail, gmailDb.connections, transport);
  const googleReader = config.gmail && gmailDb && createGoogleConnectionReader(config.gmail, gmailDb.connections, transport);
  const ownerLanguage = messageLanguage(config.calendar.language);
  const copy = messages(ownerLanguage);
  const prefs = alertStorage(config.supabase, transport);
  const linkedDb = config.linkedin && linkedinStorage(config.supabase, config.linkedin.clientSecret, transport);
  const sms = config.twilio && createTwilioSender(config.twilio, transport, recipients.resolve);
  const dashboard = new URL('/dashboard', config.appBaseUrl || config.gmail?.redirectUri || config.linkedin?.redirectUri ||
    'https://greenlight-agent.onrender.com').href;
  const alerts = createOperationsAlerts({ timezone: config.calendar.timezone, language: ownerLanguage, dashboard }, {
    store: prefs, owner: async () => (await recipients.resolve()).whatsapp?.slice(1),
    calendar: (start, end) => calendarReader?.(start, end) ?? Promise.resolve(null),
    whatsapp: whatsapp && whatsapp.sendUtility, sms: sms && (text => sms(text, 'operations-alert')),
    linkedin: linkedDb && linkedDb.profile,
  });
  const readGoogle = googleReader && gmailDb && (async (...args: Parameters<typeof googleReader>) => {
    try { return await googleReader(...args); }
    catch (error) {
      const saved = await gmailDb.connections.read().catch(() => null);
      const rejected = error instanceof GoogleTokenError && [400, 401, 403].includes(error.status);
      if (saved && (rejected || Date.parse(saved.expiresAt) <= Date.now())) {
        const key = saved.connectedAt + ':' + saved.expiresAt;
        await Promise.allSettled([
          saved.gmailEnabled !== false && alerts.health('Gmail', key),
          saved.calendarConnected && alerts.health('Google Calendar', key),
        ]);
      }
      throw error;
    }
  });
  const calendarReader = readGoogle && createCalendarReader(config.calendar.timezone, readGoogle, transport);
  const gmail = whatsapp && config.gmail && gmailDb && createGmailProvider(config.gmail, gmailDb, transport, readGoogle);
  const calendar = whatsapp && gmailDb && readGoogle &&
    createCalendarBrief(config.calendar, readGoogle, gmailDb.claimBrief, whatsapp.sendUtility, transport,
      async () => !!(await recipients.resolve()).whatsapp, alerts.pending);
  const linkedOAuth = config.linkedin && linkedDb && linkedinOAuth(config.linkedin, linkedDb, transport);
  const social = linkedDb && config.linkedin && config.linkedinGemini && config.whatsappSend && whatsapp &&
    linkedinWorkflow(linkedDb, config.linkedinGemini, config.whatsappSend, whatsapp, recipients.resolve, {
      media: pendingMediaStore(config.supabase, transport),
      dashboard: new URL('/dashboard', config.appBaseUrl || config.linkedin.redirectUri).href,
      apiVersion: config.linkedin.apiVersion,
      ffmpeg: config.linkedin.ffmpeg,
      ownerLanguage,
    }, transport);
  const gmailTriage = config.gmail && gmailDb ? {
    classify: config.gmailGemini && createGmailClassifier(config.gmailGemini, config.calendar.language === 'en' ? 'en' : 'fr', transport),
    revise: config.gmailGemini && createGmailReviser(config.gmailGemini, transport),
    recordSkip: (id: string, reason: 'skipped_non_client' | 'skipped_classifier') => gmailDb.recordSkip(config.gmail!.email, id, reason),
  } : undefined;
  const sendUrgentSms: WorkflowProviders['sendUrgentSms'] = sms && (async (...args) => {
    if (!(await prefs.preferences()).urgent_sms_alerts_enabled) throw new DeliveryRejected('Urgent SMS disabled by the owner');
    return sms(...args);
  });
  const workflow = createWorkflow(store, { ...whatsapp, ...gmail, demoRecipient: config.demoRecipientEmail,
    sendUrgentSms, sendUrgentWhatsApp: whatsapp && whatsapp.sendUtility, ...providers }, reportIssue,
    createDraftingProvider(config.llm, transport), gmailTriage, ownerLanguage);
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let polling = false;
  let wakeRequested = false;

  function schedulePoll() {
    clearTimeout(timer);
    timer = setTimeout(poll, wakeRequested ? 0 : pollIntervalMs);
    wakeRequested = false;
  }

  async function clearPending(messageId: string, owner: string | undefined) {
    if (!whatsapp || !owner) return false;
    const result = await prefs.dismiss(messageId, owner);
    if (result.status === 'editing') return false;
    if (result.status === 'dismissed') {
      await whatsapp.sendTextToOwner(copy.pendingCleared(result.count ?? 0), owner)
        .catch(() => console.warn('Quick Desk dismissal confirmation could not be sent'));
      if (running) {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
    }
    return true;
  }
  const chat = whatsapp && config.assistantGemini && chatStorage(config.supabase, transport);
  const answer = quickDeskAssistant(config.assistantGemini, transport, ownerLanguage);
  const emailSearch = googleReader && createGmailSearch(googleReader, transport);
  async function integrationHealth() {
    const [gmailState, calendarState, linkedState] = await Promise.allSettled([
      googleReader?.('gmail'), googleReader?.('calendar'), linkedDb?.profile(),
    ]);
    const state = (result: PromiseSettledResult<unknown>) =>
      result.status === 'rejected' ? 'unavailable' : result.value ? 'connected' : 'disconnected';
    const linked = linkedState.status === 'fulfilled' ? linkedState.value : undefined;
    return { gmail: state(gmailState), calendar: state(calendarState),
      linkedin: linked && Date.parse(linked.linkedin_expires_at) <= Date.now() ? 'expired' : state(linkedState) };
  }
  async function runChat() {
    if (!chat || !whatsapp) return;
    const owner = (await recipients.resolve()).whatsapp?.slice(1);
    if (!owner) return;
    const job = await chat.claim(owner);
    if (!job) return;
    try {
      const data = assistantData({
        timezone: config.calendar.timezone, store: chat, calendar: calendarReader, email: emailSearch,
        activityCounts: prefs.snapshot, health: integrationHealth,
      }, owner);
      const body = await answer(job.content, await chat.history(owner), data, async action => {
        if ((await recipients.resolve()).whatsapp?.slice(1) !== owner) return { status: 'recipient_changed' };
        if (action === 'dismiss_all_drafts') return prefs.dismiss(job.source_id, owner);
        if (action === 'send_schedule_brief') {
          return { status: await calendar?.send(new Date(), 'assistant:' + job.source_id, owner) ? 'sent' : 'unavailable' };
        }
        const result = await whatsappState.command(owner, job.source_id, 'pending', null, true);
        if (result.status === 'queued') wakeRequested = true;
        return result;
      });
      await whatsapp.sendTextToOwner(body, owner);
      await chat.reply(owner, job.source_id, body);
      await chat.complete(owner, job.id, 'done');
    } catch {
      await chat.complete(owner, job.id, 'failed');
      console.warn('Quick Desk WhatsApp chat delivery could not be confirmed');
    } finally { wakeRequested = true; }
  }
  const isClear = (text: string | undefined) => /^(?:clear|vider|tout\s+ignorer)$/iu.test(text?.trim() ?? '');

  const server = createApp(config, transport, undefined, {
    whatsappWindow: {
      inbound: whatsappState.touch,
      text: chat ? chat.observe : undefined,
      async template(owner, id, action, context) {
        if (!whatsapp) return;
        const result = await whatsappState.command(owner, id, action, context);
        let text: string | undefined;
        switch (result.status) {
          case 'agenda':
            if (await calendar?.send(new Date(), 'template:' + id)) return;
            text = "ℹ️ L’agenda Google n’est pas disponible.";
            break;
          case 'queued':
            if (running) {
              wakeRequested = true;
              if (!polling) schedulePoll();
            }
            if (result.remaining) text = `ℹ️ ${result.remaining} autre(s) brouillon(s) restent en attente.`;
            break;
          case 'empty':
            text = action === 'urgent' ? "ℹ️ Aucun e-mail urgent n'est actuellement en attente."
              : "ℹ️ Aucun brouillon d'e-mail n'est actuellement en attente.";
            break;
          case 'inquiry':
            text = ['🚨 *E-mail urgent*', result.sender, result.subject, result.summary].filter(Boolean).join('\n').slice(0, 4000);
            break;
          case 'dismissed_one': text = '🗑️ Brouillon ignoré.'; break;
          case 'dismissed': text = messages('fr').pendingCleared(result.count ?? 0); break;
          case 'ack': text = '👍 Parfait, bonne intervention !'; break;
        }
        if (text) await whatsapp.sendTextToOwner(text, owner).catch(() =>
          console.warn('Quick Desk could not send a WhatsApp template command response', { action }));
      },
    },
    handleSocialEvent: social && (async event => {
      if (event.action === 'text' && isClear(event.text) && await clearPending(event.messageId, event.owner)) {
        return 'recorded';
      }
      const result = await social.handle(event);
      if (running && result === 'recorded') {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
      return result;
    }),
    async handleOwnerEvent(event) {
      if (event.action === 'revision' && isClear(event.body) &&
          await clearPending(event.messageId, (await recipients.resolve()).whatsapp?.slice(1))) return 'pending_cleared';
      const result = await workflow.handleOwnerEvent(event);
      if (result === 'ignored' && whatsapp && event.action === 'revision' && !event.context &&
          /^(?:help|aide|\?)$/i.test(event.body.trim())) {
        if (!await gmailDb?.revisionSeen(event.messageId)) {
          await alerts.sendOnce('command:help:' + event.messageId, copy.help);
          return 'help_sent';
        }
      }
      if (result === 'ignored' && calendar && gmailDb && event.action === 'revision' && !event.context &&
          /^(?:agenda|brief)$/i.test(event.body.trim())) {
        try {
          if (!await gmailDb.revisionSeen(event.messageId) && await calendar.send(new Date(), 'command:' + event.messageId)) {
            return 'brief_sent';
          }
        } catch {
          console.error('Quick Desk could not send the requested Calendar brief');
        }
      }
      if (result === 'ignored' && chat && event.action === 'revision' && event.body.trim() &&
          !await gmailDb?.revisionSeen(event.messageId) && !await store.emailEditContext(event.context)) {
        const owner = (await recipients.resolve()).whatsapp?.slice(1);
        if (owner) {
          await chat.enqueue(owner, event.messageId);
          if (running) {
            wakeRequested = true;
            if (!polling) schedulePoll();
          }
          return 'assistant_queued';
        }
      }
      if (running && (result === 'recorded' || result === 'already_approved' || result === 'already_rejected')) {
        wakeRequested = true;
        if (!polling) schedulePoll();
      }
      return result;
    },
  }, googleOAuth, gmailDb?.connections, calendar && calendar.send, recipients, linkedOAuth, prefs);
  if (!whatsapp && !sms && !providers) return server;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error('Quick Desk polling interval must be at least one second');
  }
  async function poll() {
    polling = true;
    try {
      await Promise.all([
        runChat().catch(() => console.warn('Quick Desk WhatsApp chat queue unavailable')),
        workflow.runCycle().catch(() => console.error('Quick Desk worker cycle failed')),
        calendar?.daily().catch(() => console.error('Quick Desk could not send the daily Calendar brief')),
        social?.run().catch(() => console.error('Quick Desk LinkedIn worker cycle failed')),
        alerts.run().catch(() => console.error('Quick Desk operations alert cycle failed')),
        readGoogle && gmailDb ? gmailDb.connections.read().then(async saved => {
          if (!saved || Date.parse(saved.expiresAt) > Date.now() + 60000) return;
          if (saved.gmailEnabled !== false) await readGoogle('gmail');
          else if (saved.calendarConnected) await readGoogle('calendar');
        }).catch(() => {}) : undefined,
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
