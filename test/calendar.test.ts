import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { analyzeSchedule, calendarDay, createCalendarBrief, formatBrief, loadCalendarConfig } from '../src/calendar.ts';

test('Calendar day follows Paris daylight saving time and displays appointments and alerts', () => {
  assert.deepEqual(calendarDay(new Date('2026-03-29T08:00:00Z'), 'Europe/Paris'), {
    date: '2026-03-29', hour: 10, timeMin: '2026-03-28T23:00:00.000Z', timeMax: '2026-03-29T22:00:00.000Z',
  });
  const appointment = (summary: string, start: string, end: string, location?: string) => ({
    summary, location, start: { dateTime: '2026-03-29T' + start + ':00Z' }, end: { dateTime: '2026-03-29T' + end + ':00Z' },
  });
  const events = [
    appointment('Chauffage', '08:00', '09:00', 'Paris'),
    appointment('Fuite', '08:30', '08:45', 'Paris'),
    appointment('Entretien', '09:15', '10:00', 'Versailles'),
    { summary: 'Inventaire', start: { date: '2026-03-29' }, end: { date: '2026-03-30' } },
  ];
  const result = analyzeSchedule(events, 30);
  assert.deepEqual(result.alerts.map(alert => [alert.from.title, alert.to.title, alert.minutes, alert.locationChange]),
    [['Chauffage', 'Fuite', -30, false], ['Chauffage', 'Entretien', 15, true]]);
  assert.equal(result.allDay[0].title, 'Inventaire');
  const brief = formatBrief(events, '2026-03-29', loadCalendarConfig({}));
  assert.match(brief, /Chevauchement.*15 min.*Paris → Versailles.*Toute la journée.*10:00–11:00/s);
});

test('Calendar migration preserves active Gmail on disconnect and gives only the service role claim access', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  for (const migration of ['202611210001_gmail_connection', '202611220002_gmail_disconnect', '202611220003_calendar']) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}.sql`, import.meta.url), 'utf8'));
  }
  await db.exec("insert into public.gmail_connection (id,email,credentials,expires_at,calendar_connected) values (1,'owner@example.test','fictional',now(),true)");
  await db.exec('set role service_role');
  assert.deepEqual((await db.query('select public.greenline_disconnect_google(true) as result')).rows, [{ result: null }]);
  assert.deepEqual((await db.query('select gmail_enabled, calendar_connected from public.gmail_connection')).rows,
    [{ gmail_enabled: true, calendar_connected: false }]);
  await db.query("insert into public.calendar_brief_claims values ('2026-11-22') on conflict do nothing");
  assert.equal((await db.query("insert into public.calendar_brief_claims values ('2026-11-22') on conflict do nothing returning key")).rows.length, 0);
  assert.equal((await db.query('select public.greenline_disconnect_google(false)')).rows.length, 1);
  assert.equal((await db.query('select id from public.gmail_connection')).rows.length, 0);
  await db.exec('reset role; set role anon');
  await assert.rejects(db.query('select key from public.calendar_brief_claims'), /permission denied/);
});

test('daily brief sends once across concurrent workers and restart, then sends again the next day', async () => {
  const keys = new Set<string>();
  const sent: string[] = [];
  let connected = true;
  const create = () => createCalendarBrief(loadCalendarConfig({ MORNING_BRIEF_LANGUAGE: 'en' }),
    async () => connected ? { email: 'owner@example.test', accessToken: 'fake', refreshToken: 'fake', expiresAt: '', connectedAt: '' } : null,
    async key => {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    async body => sent.push(body),
    async input => {
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('timeZone'), 'Europe/Paris');
      assert.equal(url.searchParams.get('orderBy'), 'startTime');
      assert.equal(url.searchParams.get('singleEvents'), 'true');
      return Response.json({ items: [] });
    });
  const first = create();
  assert.equal(await first.daily(new Date('2026-11-22T05:59Z')), false);
  const now = new Date('2026-11-22T06:00Z');
  assert.deepEqual((await Promise.all([first.daily(now), create().daily(now)])).sort(), [false, true]);
  assert.equal(await create().daily(now), false);
  assert.equal(await first.daily(new Date('2026-11-23T07:00Z')), true);
  connected = false;
  assert.equal(await first.daily(new Date('2026-11-24T07:00Z')), false);
  assert.deepEqual([...keys], ['2026-11-22', '2026-11-23']);
  assert.ok(sent.every(body => body.includes('No appointments today.')));
});
