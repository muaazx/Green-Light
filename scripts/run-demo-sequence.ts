import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
import { calendarDay, createCalendarReader, formatBrief, type GoogleCalendarEvent } from '../src/calendar.ts';
import { createGoogleConnectionReader, gmailDatabase } from '../src/email/gmail.ts';
import { bareEmail } from '../src/email/gmail-message.ts';
import { alertStorage } from '../src/alerts.ts';
import { messages } from '../src/messages.ts';
import { recipientStore } from '../src/recipients.ts';
import { createTwilioSender } from '../src/sms/twilio.ts';
import { createWhatsAppSender } from '../src/whatsapp/cloud.ts';
import { whatsappWindowStore } from '../src/whatsapp/templates.ts';
import { reviewCard, testReviewThreadPrefix } from '../src/workflow/workflow.ts';
import type { Draft } from '../src/workflow/store.ts';

const jobs = [
  { name: 'M. Jean Dupont', title: 'Entretien annuel chaudière gaz', address: '24 rue de Charonne, 75011 Paris' },
  { name: 'Mme Claire Moreau', title: 'Réparation fuite radiateur', address: '18 rue des Pyrénées, 75020 Paris' },
  { name: 'M. Laurent Petit', title: 'Contrôle pompe à chaleur', address: '36 rue de la Roquette, 75011 Paris' },
];

async function main() {
  const arg = process.argv.slice(2);
  const selection = arg.length === 0 ? 'all' : arg[0] === '--step' && arg.length === 2 ? arg[1] : '';
  if (!/^(all|[1-5])$/.test(selection)) throw new Error('Usage: npm run demo:sequence -- --step all|1|2|3|4|5');
  const steps = selection === 'all' ? [1, 2, 3, 4, 5] : [Number(selection)];
  const twilioReady = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN &&
    (process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER);
  const config = loadConfig({ ...process.env, SUPABASE_SECRET_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY,
    TWILIO_ACCOUNT_SID: twilioReady ? process.env.TWILIO_ACCOUNT_SID : undefined,
    TWILIO_AUTH_TOKEN: twilioReady ? process.env.TWILIO_AUTH_TOKEN : undefined,
    TWILIO_FROM_NUMBER: twilioReady ? process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER : undefined,
    TWILIO_MESSAGING_SERVICE_SID: twilioReady ? process.env.TWILIO_MESSAGING_SERVICE_SID : undefined,
  });
  if (!config.supabase || !config.whatsappSend) throw new Error('Configure Supabase and WhatsApp first');
  const supabase = config.supabase;
  const client = createClient(supabase.url, supabase.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const recipients = recipientStore(supabase, {
    whatsapp: config.whatsapp?.ownerId ? '+' + config.whatsapp.ownerId : undefined, sms: config.twilio?.to,
  });
  const resolved = await recipients.resolve();
  const owner = resolved.whatsapp?.slice(1) ?? '';
  if (!owner) throw new Error('Connect the owner WhatsApp number first');
  const window = whatsappWindowStore(supabase);
  const prefs = alertStorage(supabase);
  const google = config.gmail && gmailDatabase(supabase, config.gmail.clientSecret);
  async function demoRecipient() {
    const connection = await google?.connections.read();
    if (!connection || connection.gmailEnabled === false || connection.email !== config.gmail?.email) {
      throw new Error('Connect the Gmail account in Quick Desk before creating approval cards');
    }
    const email = bareEmail(config.demoRecipientEmail || connection.email);
    if (email.endsWith('.test')) throw new Error('Demo email delivery requires a real recipient inbox');
    return email;
  }
  const recipient = steps.some(step => step === 2 || step === 3) ? await demoRecipient() : undefined;
  if (steps.includes(3) && !config.twilio) {
    console.warn('[WARN] Local TWILIO_* env vars not set — skipping local SMS and continuing WhatsApp sequence');
  }
  const inbound = await client.rpc('greenline_whatsapp_inbound', {
    p_owner: owner, p_message_id: 'demo-window-' + randomUUID(), p_at: new Date().toISOString(),
  });
  if (inbound.error) throw new Error('Could not refresh the demo WhatsApp window in Supabase');
  const whatsapp = createWhatsAppSender(config.whatsappSend, fetch, recipients.resolve, window);
  const copy = messages('fr');
  const day = calendarDay(new Date(), config.calendar.timezone);
  const runId = process.env.DEMO_RUN_ID || (selection === 'all' ? randomUUID() : undefined);
  if (runId && !/^[a-z0-9-]{1,36}$/.test(runId)) throw new Error('Invalid DEMO_RUN_ID');
  const prefix = testReviewThreadPrefix + day.date + (runId ? '-' + runId : '');
  const send = (text: string) => whatsapp.sendTextToOwner(text, owner);
  async function db<T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> {
    let result;
    if (path.startsWith('rpc/')) result = await client.rpc(path.slice(4), body);
    else {
      const [table, query] = path.split('?');
      const params = new URLSearchParams(query);
      let request = method === 'POST' ? client.from(table).insert(body!).select() : client.from(table).select(params.get('select') || '*');
      for (const [column, filter] of params) {
        if (column !== 'select') request = request.eq(column, filter.slice(3));
      }
      result = await request;
    }
    if (result.error) throw new Error('Supabase demo operation failed (' + path.split('?')[0] + ': ' + result.error.code + ')');
    return result.data as T;
  }

  async function draft(urgent: boolean) {
    if (!recipient) throw new Error('A demo email recipient is required');
    const person = urgent ? { ...jobs[1], name: 'Sophie Bernard' } : { ...jobs[0], name: 'Jean Dupont' };
    const key = prefix + (urgent ? '-urgence' : '-devis');
    const subject = urgent ? 'Fuite importante du ballon d’eau chaude' : 'Devis pour l’entretien annuel de ma chaudière gaz';
    const detail = urgent ? 'Une fuite importante est visible sous le ballon au ' + person.address + '.'
      : 'Pourriez-vous me proposer un devis pour l’entretien annuel de la chaudière ?';
    const response = urgent
      ? 'Bonjour Madame Bernard, merci pour votre signalement. Pouvez-vous confirmer votre adresse et le numéro auquel notre équipe peut vous joindre rapidement ? Nous vous confirmerons le délai d’intervention.'
      : 'Bonjour Monsieur Dupont, merci pour votre demande. Pour établir votre devis d’entretien annuel, pourriez-vous nous indiquer la marque et le modèle de votre chaudière ainsi que vos disponibilités ? Bien cordialement.';
    let [email] = await db<{ id: string }[]>('incoming_emails?gmail_message_id=eq.' + key + '&select=id');
    if (!email) [email] = await db<{ id: string }[]>('incoming_emails', {
      gmail_message_id: key, gmail_thread_id: '', sender: person.name + ' <' + (urgent ? 'sophie' : 'jean') + '@example.test>',
      sender_label: person.name,
      subject, body: '[DÉMO] ' + detail, category: urgent ? 'urgent' : 'quote', received_at: new Date().toISOString(), triage_summary: detail,
    });
    let [record] = await db<Draft[]>('draft_versions?email_id=eq.' + email.id + '&version=eq.1');
    if (!record) [record] = await db<Draft[]>('draft_versions', {
      email_id: email.id, version: 1, recipient,
      subject: 'Re: [DÉMO] ' + subject, body: response,
    });
    return { email, draft: { ...record, senderLabel: person.name,
      category: urgent ? 'urgent' as const : 'quote' as const, summary: detail } };
  }

  async function card(urgent: boolean) {
    const seeded = await draft(urgent);
    const filters = 'delivery_jobs?kind=eq.draft_review&draft_version_id=eq.' + seeded.draft.id;
    const [existing] = await db<{ provider_message_id: string | null }[]>(filters);
    if (existing) {
      if (!existing.provider_message_id) throw new Error('A previous demo review has an unresolved delivery');
      return existing.provider_message_id;
    }
    const [{ id }] = await db<{ id: string }[]>('delivery_jobs', {
      kind: 'draft_review', status: 'sending', started_at: new Date().toISOString(), email_id: seeded.email.id, draft_version_id: seeded.draft.id,
    });
    const message = await whatsapp.sendCardToOwner(reviewCard(seeded.draft, copy), owner);
    if (!await db<boolean>('rpc/greenline_finish_delivery', { p_id: id, p_status: 'sent', p_provider_id: message })) {
      throw new Error('WhatsApp accepted the demo card but Supabase did not confirm its approval reference');
    }
    if (!await db<boolean>('rpc/greenline_whatsapp_link', {
      p_owner: owner, p_wamid: message, p_draft: seeded.draft.id, p_inquiry_job: null,
    })) throw new Error('Supabase did not confirm the demo card context');
    console.log('Linked approval draft:', seeded.draft.id);
    return message;
  }

  const appointments: GoogleCalendarEvent[] = jobs.map((job, index) => {
    const [hour, minute] = [[9, 0], [11, 30], [15, 0]][index];
    const start = Date.parse(day.timeMin) + (hour * 60 + minute) * 60_000;
    return { id: 'de' + day.date.replaceAll('-', '') + index, status: 'confirmed',
      summary: '[DÉMO] ' + job.title + ' — ' + job.name, location: job.address,
      start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 45 * 60_000).toISOString() } };
  });
  async function seedCalendar() {
    try {
      if (!config.gmail || !google) throw new Error('Google Calendar is unavailable');
      const reader = createGoogleConnectionReader(config.gmail, google.connections);
      const account = await reader('calendar');
      if (!account) throw new Error('Google Calendar is disconnected');
      for (const event of appointments) {
        const response = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none', {
          method: 'POST', headers: { Authorization: 'Bearer ' + account.accessToken, 'Content-Type': 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ ...event, description: 'Scénario fictif Quick Desk' }),
        });
        if (!response.ok && response.status !== 409) throw new Error('Calendar write HTTP ' + response.status);
      }
    } catch {
      console.warn('[WARN] Calendar writing unavailable — using the demo schedule in WhatsApp');
      for (const event of appointments) {
        const compact = (date: string) => date.replace(/[-:]/g, '').replace('.000', '');
        const query = new URLSearchParams({ action: 'TEMPLATE', text: event.summary!, location: event.location!,
          dates: compact(event.start!.dateTime!) + '/' + compact(event.end!.dateTime!) });
        console.log('https://calendar.google.com/calendar/render?' + query);
      }
    }
  }
  async function schedule() {
    await seedCalendar();
    const now = new Date();
    const events = appointments;
    const pending = await prefs.snapshot(day, now, owner);
    if (selection === 'all') await Promise.all([draft(false), draft(true)]);
    console.log('Appointments:', events.map(event => event.summary));
    return send(formatBrief(events, day.date, { ...config.calendar, language: 'fr' }) +
      '\n\nÀ valider : ' + (pending.pendingEmail + pending.pendingLinkedin) + ' brouillon(s) en service' +
      (selection === 'all' ? ' et 2 brouillons de démonstration.' : '.'));
  }

  if (selection === 'all') {
    const cutoff = new Date(Date.now() - 48 * 3600_000).toISOString();
    const { data: stale, error } = await client.from('draft_versions')
      .select('id,incoming_emails!inner(gmail_message_id,sender),owner_decisions(action)')
      .is('dismissed_at', null).lt('created_at', cutoff)
      .or('gmail_message_id.like.greenline-review-test-%,sender.ilike.%noreply%,sender.ilike.%no-reply%,sender.ilike.%newsletter%', { referencedTable: 'incoming_emails' });
    if (error) console.warn('[WARN] Could not inspect stale test and automated drafts:', error.code);
    for (const row of stale ?? []) {
      if (row.owner_decisions?.length) continue;
      const updated = await client.from('draft_versions').update({
        dismissed_at: new Date().toISOString(), dismiss_reason: 'expired',
      }).eq('id', row.id).is('dismissed_at', null);
      if (updated.error) console.warn('[WARN] Stale draft cleanup failed:', updated.error.code);
    }
  }
  for (const step of steps) {
    if (step === 1) console.log('1 · Planning', await schedule());
    if (step === 2) console.log('2 · Devis', await card(false));
    if (step === 3) {
      console.log('3 · WhatsApp urgence', await card(true));
      if (config.twilio) {
        try {
          // The explicit demo send uses the configured owner SMS number, or the verified WhatsApp recipient.
          const sms = createTwilioSender(config.twilio, fetch, async () => {
            const current = await recipients.resolve();
            if (current.whatsapp !== resolved.whatsapp) throw new Error('The connected demo recipient changed');
            return { sms: current.sms ?? current.whatsapp };
          });
      const { email } = await draft(true);
      const [existing] = await db<{ provider_message_id: string | null }[]>('delivery_jobs?kind=eq.urgent_sms&email_id=eq.' + email.id);
      if (existing && !existing.provider_message_id) throw new Error('A previous demo SMS has an unresolved delivery');
      if (existing) console.log('3 · SMS urgence', existing.provider_message_id);
      else {
        const [{ id }] = await db<{ id: string }[]>('delivery_jobs', {
          kind: 'urgent_sms', status: 'sending', started_at: new Date().toISOString(), email_id: email.id,
        });
        const sid = await sms(copy.urgentSms('[DÉMO] Sophie Bernard', 'Fuite fictive : ballon d’eau chaude, ' + jobs[1].address, true), id,
          diagnostics => console.warn('[WARN] Twilio SMS rejected', diagnostics));
        if (!await db<boolean>('rpc/greenline_finish_delivery', { p_id: id, p_status: 'sent', p_provider_id: sid })) {
          throw new Error('Twilio accepted the demo SMS but Supabase did not confirm its delivery reference');
        }
        console.log('3 · SMS urgence', sid);
      }
        } catch {
          console.warn('[WARN] SMS delivery or recording failed — continuing WhatsApp sequence');
        }
      }
    }
    if (step === 4) {
      const next = appointments.find(event => Date.parse(event.start?.dateTime ?? '') > Date.now()) ?? appointments[0];
      const time = new Intl.DateTimeFormat('fr-FR', { timeZone: config.calendar.timezone, hour: '2-digit', minute: '2-digit' });
      const when = time.format(new Date(next.start!.dateTime!));
      const minutes = 45;
      console.log('4 · Rappel intervention', await send(copy.job(minutes, next.summary!, when, next.location ?? '', false)));
    }
    if (step === 5) console.log('5 · Brouillons', await send('[DÉMO] ' + copy.nudgeBatch(2, 0)));
    if (step !== steps.at(-1)) await delay(6000);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Demo sequence failed');
  process.exitCode = 1;
});
