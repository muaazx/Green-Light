import { calendarDay, type GoogleCalendarEvent } from '../calendar.ts';
import type { createGmailSearch } from '../email/gmail.ts';
import type { chatStorage } from './chat-storage.ts';

type ToolArgs = Record<string, unknown>;
const count = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
const term = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 180) : '';
const normalize = (value: string) => value.normalize('NFD').replace(/\p{Mark}/gu, '').toLowerCase();

type ToolDependencies = {
  timezone: string;
  store: Pick<ReturnType<typeof chatStorage>, 'pending' | 'activity' | 'emailStatus'>;
  calendar?: (from: string, to: string) => Promise<GoogleCalendarEvent[] | null>;
  email?: ReturnType<typeof createGmailSearch>;
  activityCounts(day: ReturnType<typeof calendarDay>, now: Date, owner: string): Promise<{
    pendingEmail: number; pendingLinkedin: number; answered: number; published: number;
  }>;
  health(): Promise<Record<string, string>>;
};

export function assistantData(deps: ToolDependencies, owner: string, now = new Date()) {
  const today = calendarDay(now, deps.timezone);
  const offset = (days: number) => calendarDay(new Date(Date.parse(today.timeMin) + days * 86400000 + 12 * 3600000), deps.timezone);
  const calendar = async (from: string, to: string) => {
    if (!deps.calendar) return { status: 'disconnected', events: [] };
    try {
      const events = await deps.calendar(from, to);
      if (!events) return { status: 'disconnected', events: [] };
      return { status: 'connected', events: events.filter(e => e.status === 'confirmed').map(e => ({
        title: e.summary?.slice(0, 220), start: e.start?.dateTime ?? e.start?.date,
        end: e.end?.dateTime ?? e.end?.date, address: e.location?.slice(0, 250),
        notes: e.description?.slice(0, 500),
        clients: e.attendees?.filter(a => !a.self && a.responseStatus !== 'declined').slice(0, 5)
          .map(a => a.displayName?.slice(0, 100) || a.email?.slice(0, 160)),
      })) };
    } catch { return { status: 'unavailable', events: [] }; }
  };
  return {
    async get_daily_rundown(args: ToolArgs) {
      const day = offset(count(args.dayOffset, 0, 0, 1));
      const [schedule, counts, pending, health] = await Promise.all([
        calendar(day.timeMin, day.timeMax), deps.activityCounts(today, now, owner),
        deps.store.pending(owner, 'all', 4), deps.health(),
      ]);
      return { date: day.date, activityDate: today.date, timezone: deps.timezone, status: schedule.status,
        appointments: schedule.events.length, events: schedule.events.slice(0, 15), counts, pending,
        connections: { ...health, calendar: schedule.status } };
    },
    async search_calendar_events(args: ToolArgs) {
      const query = normalize(term(args.query));
      const date = /^\d{4}-\d{2}-\d{2}$/.test(query) ? query : undefined;
      const schedule = await calendar(now.toISOString(), offset(count(args.daysAhead, 14, 1, 60) - 1).timeMax);
      return { status: schedule.status, timezone: deps.timezone, events: schedule.events.filter(event =>
        !query || (date ? event.start?.startsWith(date) : normalize(JSON.stringify(event)).includes(query))).slice(0, 15) };
    },
    async search_emails(args: ToolArgs, explicitlyIncludeAutomated = false) {
      const emails = await deps.email?.(term(args.query), term(args.sender), count(args.maxResults, 5, 1, 10),
        explicitlyIncludeAutomated && args.includeAutomated === true);
      if (!emails) return { status: 'disconnected', emails: [] };
      const statuses = emails.length ? await deps.store.emailStatus(emails.map(email => email.id)) : {};
      return { status: 'connected', emails: emails.map(email => ({ ...email, ...(statuses[email.id] ?? { urgent: null, status: 'untracked' }) })) };
    },
    get_pending_drafts(args: ToolArgs) {
      return deps.store.pending(owner, args.type === 'linkedin' || args.type === 'email' ? args.type : 'all', count(args.limit, 5, 1, 10));
    },
    get_recent_activity(args: ToolArgs) {
      return deps.store.activity(owner, offset(1 - count(args.days, 7, 1, 30)).timeMin);
    },
  };
}
