import type { UtilityNotice } from './whatsapp/templates.ts';
import type { createGoogleConnectionReader } from './email/gmail.ts';

export function loadCalendarConfig(env: NodeJS.ProcessEnv) {
  const timezone = env.MORNING_BRIEF_TIMEZONE?.trim() || 'Europe/Paris';
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  const hour = Number(env.MORNING_BRIEF_HOUR?.trim() || 7);
  const buffer = Number(env.CALENDAR_MIN_BUFFER_MINUTES?.trim() || 30);
  const language = env.MORNING_BRIEF_LANGUAGE?.trim() || 'fr';
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('MORNING_BRIEF_HOUR must be 0–23');
  if (!Number.isSafeInteger(buffer) || buffer < 0) throw new Error('CALENDAR_MIN_BUFFER_MINUTES must be a non-negative integer');
  if (language !== 'fr' && language !== 'en') throw new Error('MORNING_BRIEF_LANGUAGE must be fr or en');
  return { timezone, hour, buffer, language };
}

export function calendarDay(now: Date, timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const localParts = (date: Date) => Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  const { year, month, day, hour } = localParts(now);
  const date = `${year}-${month}-${day}`;
  const midnight = Date.parse(date + 'T00:00:00Z');
  // Find the first instant belonging to the local date, including DST transitions at midnight.
  function boundary(target: number) {
    const iso = new Date(target).toISOString().slice(0, 10);
    let before = target - 86400000;
    let after = target + 86400000;
    while (after - before > 1000) {
      const middle = Math.floor((before + after) / 2000) * 1000;
      const parts = localParts(new Date(middle));
      if (`${parts.year}-${parts.month}-${parts.day}` < iso) before = middle;
      else after = middle;
    }
    return new Date(after).toISOString();
  }
  return { date, hour: Number(hour), timeMin: boundary(midnight), timeMax: boundary(midnight + 86400000) };
}

export type GoogleCalendarEvent = {
  id?: string;
  start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string };
  status?: string; summary?: string; location?: string; description?: string;
  attendees?: { displayName?: string; email?: string; self?: boolean; responseStatus?: string }[];
};

export function analyzeSchedule(events: GoogleCalendarEvent[], minimumBuffer: number, untitled = 'Untitled appointment') {
  const label = (value?: string) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  const allDay = [];
  const timed = [];
  for (const event of events) {
    if (!event || event.status === 'cancelled') continue;
    const details = { title: label(event.summary) || untitled, location: label(event.location) };
    if (event.start?.date && event.end?.date) {
      allDay.push({ ...details, start: event.start.date, end: event.end.date });
      continue;
    }
    const start = Date.parse(event.start?.dateTime ?? '');
    const end = Date.parse(event.end?.dateTime ?? '');
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) timed.push({ ...details, id: event.id, start, end });
  }
  allDay.sort((a, b) => a.start.localeCompare(b.start));
  timed.sort((a, b) => a.start - b.start || b.end - a.end);
  const alerts = [];
  let active = timed[0];
  for (const next of timed.slice(1)) {
    const minutes = (next.start - active.end) / 60000;
    if (minutes < minimumBuffer || minutes < 0) {
      alerts.push({ from: active, to: next, minutes,
        locationChange: !!active.location && !!next.location && active.location.toLowerCase() !== next.location.toLowerCase() });
    }
    if (next.end >= active.end) active = next;
  }
  return { allDay, timed, alerts };
}

export function formatBrief(events: GoogleCalendarEvent[], day: string, config: ReturnType<typeof loadCalendarConfig>) {
  const french = config.language === 'fr';
  const schedule = analyzeSchedule(events, config.buffer, french ? 'Rendez-vous sans titre' : undefined);
  const clock = new Intl.DateTimeFormat(config.language, {
    timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const heading = french ? 'Programme du jour' : 'Morning schedule';
  const location = (event: { location: string }) => event.location ? ` (${event.location})` : '';
  const lines = [`*${heading} — ${day}*`];
  if (schedule.alerts.length) lines.push('', french ? '*Points à vérifier*' : '*Schedule alerts*', ...schedule.alerts.map(alert => {
    const issue = alert.minutes < 0 ? (french ? 'Chevauchement' : 'Overlap')
      : `${Math.floor(alert.minutes)} min ${french ? 'entre les rendez-vous' : 'between appointments'}`;
    const change = alert.minutes >= 0 && alert.locationChange ? ` (${alert.from.location} → ${alert.to.location})` : '';
    return `• ${issue} — ${alert.from.title} → ${alert.to.title}${change}`;
  }));
  lines.push('', ...schedule.allDay.map(event => `• ${french ? 'Toute la journée' : 'All day'} — ${event.title}${location(event)}`),
    ...schedule.timed.map(event => `• ${clock.format(event.start)}–${clock.format(event.end)} — ${event.title}${location(event)}`));
  if (!schedule.allDay.length && !schedule.timed.length) lines.push(french ? 'Aucun rendez-vous aujourd’hui.' : 'No appointments today.');
  const brief = lines.join('\n');
  return brief.length <= 4000 ? brief : brief.slice(0, 3990).replace(/[\uD800-\uDBFF]$/, '') + '\n…';
}

export function createCalendarReader(timezone: string, readConnection: ReturnType<typeof createGoogleConnectionReader>, transport = fetch) {
  return async function eventsBetween(timeMin: string, timeMax: string): Promise<GoogleCalendarEvent[] | null> {
    let connection = await readConnection('calendar');
    if (!connection) return null;
    const events: GoogleCalendarEvent[] = [];
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    url.search = new URLSearchParams({
      singleEvents: 'true', orderBy: 'startTime', timeZone: timezone, timeMin, timeMax,
    }).toString();
    const request = (token: string) => transport(url, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    const pages = new Set<string>();
    while (true) {
      let response = await request(connection.accessToken);
      if (response.status === 401) {
        await response.body?.cancel();
        connection = await readConnection('calendar', connection.accessToken);
        if (!connection) return null;
        response = await request(connection.accessToken);
      }
      if (!response.ok) throw new Error('Google Calendar API request failed');
      const page = await response.json();
      if (Array.isArray(page.items)) events.push(...page.items);
      if (typeof page.nextPageToken !== 'string' || !page.nextPageToken) break;
      if (pages.has(page.nextPageToken)) throw new Error('Google Calendar repeated its page token');
      pages.add(page.nextPageToken);
      url.searchParams.set('pageToken', page.nextPageToken);
    }
    return events;
  };
}

export function createCalendarBrief(
  config: ReturnType<typeof loadCalendarConfig>,
  readConnection: ReturnType<typeof createGoogleConnectionReader>,
  claim: (key: string) => Promise<boolean>,
  sendText: (text: string, notice?: UtilityNotice, expectedOwner?: string) => Promise<unknown>,
  transport = fetch,
  canSend?: () => Promise<boolean>,
  pending?: () => Promise<string>,
) {
  let completedDay: string | undefined;
  const eventsBetween = createCalendarReader(config.timezone, readConnection, transport);
  async function send(now = new Date(), trigger?: string, expectedOwner?: string) {
    const day = calendarDay(now, config.timezone);
    const daily = trigger === 'daily';
    if (daily && (day.hour < config.hour || completedDay === day.date)) return false;
    const events = await eventsBetween(day.timeMin, day.timeMax);
    if (!events) return false;
    const counts = await pending?.().catch(() => undefined);
    // Reserve before sending so an ambiguous WhatsApp response cannot cause duplicate delivery.
    if (canSend && !await canSend()) return false;
    const accepted = !trigger || await claim(daily ? day.date : trigger);
    if (daily) completedDay = day.date;
    if (!accepted) return false;
    const brief = [formatBrief(events, day.date, config), counts].filter(Boolean).join('\n\n');
    await sendText(brief, { kind: 'schedule', params: [day.date, brief] }, expectedOwner);
    return true;
  }
  return { send, daily: (now?: Date) => send(now, 'daily'), eventsBetween };
}
