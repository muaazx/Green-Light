import type { UtilityNotice } from './whatsapp/templates.ts';
import { createHash } from 'node:crypto';
import { analyzeSchedule, calendarDay, type GoogleCalendarEvent } from './calendar.ts';
import { messages, type MessageLanguage } from './messages.ts';
import type { SupabaseConfig } from './supabase.ts';
import { DeliveryRejected } from './workflow/workflow.ts';

export const alertDefaults = {
  pre_job_alerts_enabled: true, pre_job_lead_minutes: 45, eod_recap_enabled: true, eod_recap_hour: 19,
  pending_draft_nudges_enabled: true, urgent_sms_alerts_enabled: true,
};
export type AlertPreferences = typeof alertDefaults;
export type AlertSnapshot = { pendingEmail: number; pendingLinkedin: number; answered: number; published: number;
  nudgeEmail: number; nudgeLinkedin: number; nudgeSender: string | null };

export class AlertStorageError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code: unknown) {
    super('Supabase rejected the alert storage request');
    this.status = status;
    this.code = typeof code === 'string' && /^(?:PGRST\d{3}|[A-Z0-9]{5})$/.test(code) ? code : undefined;
  }
}

export function alertStorage(config: SupabaseConfig, transport = fetch) {
  async function request<T>(path: string, method: string, query: Record<string, string>, body?: object, prefer?: string) {
    const url = new URL('/rest/v1/' + path, config.url);
    url.search = new URLSearchParams(query).toString();
    const response = await transport(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new AlertStorageError(response.status, error?.code);
    }
    // PostgREST can respond with 201 and an empty body for a minimal upsert.
    if (response.status === 204 || prefer?.includes('return=minimal')) return undefined as T;
    return await response.json() as T;
  }
  return {
    async preferences() {
      const [row] = await request<Partial<AlertPreferences>[]>('alert_preferences', 'GET', { id: 'eq.1', select: '*' });
      return { ...alertDefaults, ...row };
    },
    async save(changes: Partial<AlertPreferences>) {
      await request('alert_preferences', 'POST', { on_conflict: 'id' }, { id: 1, ...changes },
        'resolution=merge-duplicates,return=minimal');
    },
    async claim(key: string) {
      const rows = await request<{ alert_key: string }[]>('alert_notifications_log', 'POST', { on_conflict: 'alert_key' },
        { alert_key: key }, 'resolution=ignore-duplicates,return=representation');
      return rows.length === 1;
    },
    snapshot(day: { timeMin: string; timeMax: string }, now: Date, owner: string) {
      return request<AlertSnapshot>('rpc/greenline_alert_snapshot', 'POST', {}, {
        p_start: day.timeMin, p_end: day.timeMax, p_due: new Date(now.valueOf() - 7200000).toISOString(), p_owner: owner,
      });
    },
    dismiss(messageId: string, owner: string) {
      return request<{ status: 'editing' | 'duplicate' | 'dismissed'; count?: number }>('rpc/greenline_clear_pending_drafts',
        'POST', {}, { p_message_id: messageId, p_owner: owner });
    },
  };
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type Send = (text: string, notice?: UtilityNotice) => Promise<unknown>;
type AlertDependencies = {
  store: Pick<ReturnType<typeof alertStorage>, 'claim' | 'preferences' | 'snapshot'>;
  owner: () => Promise<string | undefined>;
  calendar?: (start: string, end: string) => Promise<GoogleCalendarEvent[] | null>;
  whatsapp?: Send;
  sms?: Send;
  linkedin?: () => Promise<{ generation: string; linkedin_expires_at: string } | undefined>;
};

export function createOperationsAlerts(config: { timezone: string; language: MessageLanguage; dashboard: string },
  deps: AlertDependencies) {
  const copy = messages(config.language);
  const clock = new Intl.DateTimeFormat(config.language, {
    timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  let recapDay: string | undefined;
  async function sendOnce(key: string, text: string, notice?: UtilityNotice) {
    if (!deps.whatsapp || !await deps.store.claim(key)) return false;
    await deps.whatsapp(text, notice).catch(() => console.warn('Quick Desk operations alert could not be delivered'));
    return true;
  }
  async function health(integration: string, generation: string) {
    if (!deps.whatsapp && !deps.sms) return;
    const fallback = deps.sms && (await deps.store.preferences()).urgent_sms_alerts_enabled ? deps.sms : undefined;
    if (!deps.whatsapp && !fallback) return;
    if (!await deps.store.claim('health:' + integration + ':' + digest(generation))) return;
    if (deps.whatsapp) {
      try {
        await deps.whatsapp(copy.reconnect(integration, config.dashboard), {
          kind: 'connection', params: [integration, config.language === 'fr'
            ? 'Connexion à renouveler · ' + config.dashboard : 'Reconnect this account · ' + config.dashboard],
        });
        return;
      } catch (error) {
        // An ambiguous provider response may already have delivered the WhatsApp alert.
        if (!(error instanceof DeliveryRejected) || !fallback) {
          console.warn('Quick Desk integration alert could not be confirmed', { integration });
          return;
        }
      }
    }
    await fallback?.(copy.reconnect(integration, config.dashboard, true)).catch(() =>
      console.warn('Quick Desk integration SMS could not be delivered', { integration }));
  }
  async function remind(now: Date, lead: number) {
    const start = now.valueOf();
    const end = start + lead * 60000;
    const events = await deps.calendar?.(new Date(start - 20 * 60000).toISOString(), new Date(end).toISOString());
    if (!events) return;
    const { timed, alerts } = analyzeSchedule(events, 20, config.language === 'fr' ? 'Rendez-vous' : 'Appointment');
    for (const event of timed) {
      if (event.start <= start || event.start > end) continue;
      const key = 'pre-job:' + digest(JSON.stringify([event.id ?? event.title, event.start]));
      const minutes = Math.ceil((event.start - start) / 60000);
      await sendOnce(key, copy.job(minutes, event.title,
        clock.format(event.start) + '–' + clock.format(event.end), event.location, alerts.some(alert => alert.to === event)), {
        kind: 'job', params: [String(minutes), event.title, event.location || (config.language === 'fr' ? 'À confirmer' : 'To be confirmed')],
      });
    }
  }
  async function pending(now = new Date()) {
    const owner = await deps.owner();
    if (!owner) return '';
    const snapshot = await deps.store.snapshot(calendarDay(now, config.timezone), now, owner);
    return copy.pending(snapshot.pendingEmail, snapshot.pendingLinkedin);
  }
  async function run(now = new Date()) {
    const linked = await deps.linkedin?.().catch(() => undefined);
    if (linked && Date.parse(linked.linkedin_expires_at) <= now.valueOf()) await health('LinkedIn', linked.generation);
    if (!deps.whatsapp) return;
    const owner = await deps.owner();
    if (!owner) return;
    const preferences = await deps.store.preferences();
    if (preferences.pre_job_alerts_enabled) {
      await remind(now, preferences.pre_job_lead_minutes).catch(() => console.warn('Quick Desk appointment check failed'));
    }
    const day = calendarDay(now, config.timezone);
    const recapDue = preferences.eod_recap_enabled && day.hour >= preferences.eod_recap_hour && recapDay !== day.date;
    if (!preferences.pending_draft_nudges_enabled && !recapDue) return;
    const snapshot = await deps.store.snapshot(day, now, owner);
    if (preferences.pending_draft_nudges_enabled && snapshot.nudgeEmail + snapshot.nudgeLinkedin > 0) {
      const alert = snapshot.nudgeEmail + snapshot.nudgeLinkedin === 1 ? copy.nudge(snapshot.nudgeSender ?? undefined)
        : copy.nudgeBatch(snapshot.nudgeEmail, snapshot.nudgeLinkedin);
      await sendOnce('pending_nudge_batch:' + day.date, alert, {
        kind: 'pending', params: [String(snapshot.nudgeEmail + snapshot.nudgeLinkedin),
          snapshot.nudgeSender || copy.pending(snapshot.nudgeEmail, snapshot.nudgeLinkedin)],
      });
    }
    if (recapDue) {
      const tomorrow = calendarDay(new Date(Date.parse(day.timeMax) + 1000), config.timezone);
      const events = await deps.calendar?.(tomorrow.timeMin, tomorrow.timeMax).catch(() => null);
      const first = analyzeSchedule(events ?? [], 20).timed.find(event => event.start >= Date.parse(tomorrow.timeMin));
      const recap = copy.recap(snapshot.answered, snapshot.published,
        copy.pending(snapshot.pendingEmail, snapshot.pendingLinkedin),
        events == null ? null : first && `${clock.format(first.start)} · ${first.title}`);
      await sendOnce('recap:' + day.date, recap, { kind: 'schedule', params: [day.date, recap] });
      recapDay = day.date;
    }
  }
  return { run, health, pending, sendOnce };
}
