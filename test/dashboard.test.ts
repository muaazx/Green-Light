import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createBackend } from '../src/backend.ts';
import { loadConfig } from '../src/config.ts';
import { createGmailProvider, gmailDatabase } from '../src/email/gmail.ts';

test('public legal notices default to French, translate to English, and show verified operator settings', async t => {
  const server = createBackend(loadConfig({
    LEGAL_ENTITY_NAME: 'Example & Co', LEGAL_CONTACT_EMAIL: 'data@example.test',
    LEGAL_ENTITY_ADDRESS: '10 rue <Exemple>', LEGAL_SIRET: '12345678901234',
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [path, french, english] of [
    ['/privacy', /Politique de confidentialité.*RGPD.*CNIL/s, /Privacy Policy.*Article 6 GDPR.*Limited Use/s],
    ['/terms', /Conditions générales d’utilisation.*LCEN.*Droit applicable/s, /Terms of Service.*French LCEN.*Governing law/s],
  ] as const) {
    for (const [query, lang, expected] of [['', 'fr', french], ['?lang=en', 'en', english]] as const) {
      const response = await fetch(base + path + query, { redirect: 'manual' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(response.headers.get('content-language'), lang);
      const html = await response.text();
      assert.match(html, expected);
      assert.match(html, /data@example.test/);
      assert.match(html, /Example &amp; Co/);
      assert.match(html, /href="\/login"/);
      assert.match(html, /<img class="mark" src="[/]assets[/]quickdesk-mark.svg"/);
      if (path === '/terms') assert.match(html, /12345678901234/);
    }
  }
});

test('dashboard Gmail and Calendar controls and signed agenda commands work behind the HTTPS proxy', async t => {
  const config = loadConfig({
    GOOGLE_CLIENT_ID: 'fictional-client', GOOGLE_CLIENT_SECRET: 'fictional-secret',
    GOOGLE_REDIRECT_URI: 'https://greenlight-agent.onrender.com/oauth/google/callback',
    GMAIL_ACCOUNT_EMAIL: 'owner@example.test', GMAIL_OWNER_PASSWORD: 'test-owner-password',
    SUPABASE_URL: 'https://greenlinetest.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fictional',
    META_APP_SECRET: 'fictional-meta', WHATSAPP_VERIFY_TOKEN: 'fictional-verify', WHATSAPP_PHONE_NUMBER_ID: '1234',
    WHATSAPP_OWNER_ID: '15555550100', WHATSAPP_ACCESS_TOKEN: 'fictional-token', MORNING_BRIEF_HOUR: '23',
  });
  let row: { gmail_enabled: boolean; calendar_connected: boolean } | undefined;
  let revoked: string | null = null;
  const claims = new Set<string>();
  let briefs = 0;
  let editing = false;
  let editedMessage: string | undefined;
  let grantCalendar = false;
  let alertSettings: Record<string, boolean> = {};
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    switch (url.hostname) {
      case 'oauth2.googleapis.com':
        if (url.pathname === '/revoke') {
          revoked = new URLSearchParams(String(init?.body)).get('token');
          return new Response(null, { status: 503 });
        }
        return Response.json({ access_token: 'example-access', refresh_token: 'example-refresh', expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send' +
            (grantCalendar ? ' https://www.googleapis.com/auth/calendar.readonly' : '') });
      case 'www.googleapis.com':
        assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
        return Response.json({ items: [] });
      case 'graph.facebook.com':
        assert.match(String(init?.body), /Aucun rendez-vous/);
        return Response.json({ messages: [{ id: 'wamid.brief-' + ++briefs }] });
      case 'gmail.googleapis.com':
        return Response.json({ emailAddress: 'owner@example.test', messages: [] });
      case 'greenlinetest.supabase.co':
        if (url.pathname.endsWith('/alert_preferences')) {
          if (init?.method === 'POST') {
            assert.equal(url.searchParams.get('on_conflict'), 'id');
            assert.equal(new Headers(init.headers).get('prefer'), 'resolution=merge-duplicates,return=minimal');
            alertSettings = { ...alertSettings, ...JSON.parse(String(init.body)) };
            return new Response(null, { status: 201 });
          }
          return Response.json([alertSettings]);
        }
        if (url.pathname.endsWith('/greenline_alert_snapshot')) return Response.json({
          pendingEmail: 0, pendingLinkedin: 0, answered: 0, published: 0, nudges: [],
        });
        if (url.pathname.endsWith('/alert_notifications_log')) return Response.json([]);
        if (url.pathname.endsWith('/greenline_whatsapp_inbound')) return Response.json(true);
        if (url.pathname.endsWith('/greenline_whatsapp_command')) {
          const { p_action } = JSON.parse(String(init?.body));
          assert.equal(p_action, 'agenda');
          return Response.json({ status: 'agenda' });
        }
        if (url.pathname.endsWith('/greenline_whatsapp_window')) return Response.json(new Date().toISOString());
        if (url.pathname.endsWith('/owner_recipients')) return Response.json([]);
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        if (url.pathname.endsWith('/greenline_claim_delivery')) return Response.json(null);
        if (url.pathname.endsWith('/greenline_expire_deliveries')) return Response.json([]);
        if (url.pathname.endsWith('/greenline_owner_event')) {
          if (!editing) return Response.json('ignored');
          editing = false;
          editedMessage = JSON.parse(String(init?.body)).p_message_id;
          return Response.json('recorded');
        }
        if (url.pathname.endsWith('/owner_edits')) {
          return Response.json(url.searchParams.get('whatsapp_message_id') === 'eq.' + editedMessage ? [{}] : []);
        }
        if (url.pathname.endsWith('/calendar_brief_claims')) {
          const { key } = JSON.parse(String(init?.body));
          if (/^(?:command|template):/.test(key) && !claims.has(key)) {
            claims.add(key);
            return Response.json([{ key }]);
          }
          return Response.json([]);
        }
        if (url.pathname.endsWith('/greenline_disconnect_google')) {
          const { p_calendar } = JSON.parse(String(init?.body));
          if (!row) return Response.json(null);
          if (p_calendar ? row.gmail_enabled : row.calendar_connected) {
            if (p_calendar) row.calendar_connected = false;
            else row.gmail_enabled = false;
            return Response.json(null);
          }
          const previous = row;
          row = undefined;
          return Response.json(previous);
        }
        assert.equal(url.pathname, '/rest/v1/gmail_connection');
        if (init?.method === 'POST') {
          row = JSON.parse(String(init.body));
          return new Response(null, { status: 204 });
        }
        const rows = row ? [row] : [];
        return Response.json(rows);
      default: assert.fail('Unexpected dependency');
    }
  };
  const server = createBackend(config, { transport });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxyHeaders = { Host: 'greenlight-agent.onrender.com', 'X-Forwarded-Proto': 'https' };
  const get = (path: string, cookie?: string) =>
    fetch(base + path, { headers: { ...proxyHeaders, ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual' });
  const post = (path: string, data: Record<string, string>, cookie?: string, overrides?: Record<string, string>) => fetch(base + path, {
    method: 'POST', body: new URLSearchParams(data),
    headers: {
      ...proxyHeaders, Origin: 'https://greenlight-agent.onrender.com',
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { Cookie: cookie } : {}), ...overrides,
    },
    redirect: 'manual',
  });
  assert.equal((await get('/dashboard')).headers.get('location'), '/login');
  assert.equal((await get('/connect')).headers.get('location'), '/login');
  assert.equal((await get('/')).headers.get('location'), '/dashboard');
  const icon = await get('/assets/quickdesk-mark.svg');
  assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
  assert.match(await icon.text(), /aria-label="Quick Desk"/);
  const loginResponse = await get('/login');
  const signIn = await loginResponse.text();
  assert.match(signIn, /Your smart AI helper on WhatsApp/);
  assert.match(signIn, /Checks your emails, spots urgent jobs, and plans your day/);
  assert.match(signIn, /aria-label="Show password" aria-controls="password"/);
  assert.equal([...signIn.matchAll(/<li aria-label="(?:Gmail|WhatsApp|Google Calendar|LinkedIn)"/g)].length, 4);
  const loginNonce = /<script nonce="([^"]+)">/.exec(signIn)?.[1];
  assert.ok(loginNonce && loginResponse.headers.get('content-security-policy')?.includes(`script-src 'nonce-${loginNonce}'`));
  assert.match(signIn, /href="\/privacy\?lang=en".*href="\/terms\?lang=en"/s);
  assert.match(await (await get('/privacy')).text(), /privacy@greenline.app/);
  const wrong = await post('/login', { password: 'wrong' });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /The password was incorrect/);
  const frenchLogin = await get('/login?lang=fr&theme=dark');
  const preferences = frenchLogin.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
  assert.match(preferences, /quickdesk_language=fr; quickdesk_theme=dark/);
  assert.equal(frenchLogin.headers.get('content-language'), 'fr');
  const localizedLogin = await frenchLogin.text();
  assert.match(localizedLogin, /<html lang="fr" data-theme="dark">/);
  assert.match(localizedLogin, /<h1>Connexion<\/h1>/);
  assert.match(localizedLogin, /aria-label="Afficher le mot de passe".*data-hide-label="Masquer le mot de passe"/);
  assert.match(localizedLogin, /Saisissez votre mot de passe/);
  assert.match(localizedLogin, /Activer le thème clair/);
  assert.match(localizedLogin, /href="\/privacy\?lang=fr">Politique de confidentialité/);
  const frenchError = await post('/login', { password: 'wrong' }, preferences);
  assert.equal(frenchError.status, 401);
  assert.match(await frenchError.text(), /Le mot de passe est incorrect/);
  const frenchSignIn = await post('/login', { password: 'test-owner-password' }, preferences);
  assert.equal(frenchSignIn.headers.get('location'), '/dashboard');
  const frenchSession = frenchSignIn.headers.getSetCookie()[0].split(';')[0] + '; ' + preferences;
  const frenchDashboard = await get('/dashboard?error=alert_preferences', frenchSession);
  assert.equal(frenchDashboard.headers.get('content-language'), 'fr');
  const localizedDashboard = await frenchDashboard.text();
  assert.match(localizedDashboard, /<html lang="fr" data-theme="dark">/);
  assert.match(localizedDashboard, /Vos applications connectées/);
  assert.match(localizedDashboard, /Impossible d’enregistrer vos préférences d’alerte/);
  assert.match(localizedDashboard, /<dialog.*Déconnecter cette intégration.*>Annuler<\/button>.*>Déconnecter<\/button>/s);
  assert.match(localizedDashboard, /Indicatif du pays.*Émirats arabes unis/s);
  assert.match(localizedDashboard, /Rappels avant intervention \(45 min avant\)/);
  assert.match(localizedDashboard, /Enregistrer les alertes/);
  const lightEnglish = await get('/dashboard?lang=en&theme=light', frenchSession);
  assert.match(lightEnglish.headers.getSetCookie().join(' '), /quickdesk_language=en.*quickdesk_theme=light/);
  assert.match(await lightEnglish.text(), /<html lang="en" data-theme="light">/);
  const localizedCsrf = /name="csrf" value="([^"]+)"/.exec(localizedDashboard)![1];
  const frenchLogout = await post('/logout', { csrf: localizedCsrf }, frenchSession);
  assert.equal(frenchLogout.headers.get('location'), '/login');
  assert.equal(frenchLogout.headers.getSetCookie().length, 1);
  assert.match(await (await get('/login', preferences)).text(), /<html lang="fr" data-theme="dark">/);
  assert.equal((await post('/login', { password: 'test-owner-password' }, undefined, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post('/login', { password: 'test-owner-password' }, undefined, { 'X-Forwarded-Proto': 'http' })).status, 403);
  const opaque = await post('/login', { password: 'test-owner-password' }, undefined, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(opaque.status, 302);
  const login = await post('/login', { password: '  test-owner-password  ' });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/dashboard');
  const issued = login.headers.get('set-cookie')!;
  for (const attribute of ['HttpOnly', 'SameSite=Lax', 'Secure', 'Path=/']) assert.ok(issued.includes(attribute));
  const session = issued.split(';')[0];
  assert.equal((await get('/dashboard', session + 'x')).headers.get('location'), '/login');
  assert.equal((await get('/connect', session)).headers.get('location'), '/dashboard');
  const disconnected = await (await get('/dashboard', session)).text();
  assert.match(disconnected, /YOUR SMART AI ASSISTANT/);
  assert.match(disconnected, /Quick Desk reads your emails, writes replies, and reminds you about jobs/);
  assert.match(disconnected, /● AI Helper Active/);
  for (const html of [signIn, disconnected, await (await get('/privacy')).text(), await (await get('/terms')).text()]) {
    assert.match(html, /<title>[^<]+[|] Quick Desk<[/]title>/);
    assert.match(html, /rel="icon" href="[/]assets[/]quickdesk-mark.svg"/);
    assert.match(html, /<span>Quick Desk<[/]span>/);
  }
  assert.match(disconnected, /href="\/privacy\?lang=en".*href="\/terms\?lang=en"/s);
  assert.match(await (await get('/terms?lang=en', session)).text(), /href="\/dashboard">Back to Dashboard/);
  assert.match(disconnected, />Disconnected</);
  assert.match(disconnected, />Connect Gmail</);
  assert.match(disconnected, /Google Calendar.*LinkedIn Publishing/s);
  assert.match(disconnected, />Connect Calendar</);
  assert.equal((await get('/oauth/google/calendar/start')).headers.get('location'), '/login');
  const csrf = /name="csrf" value="([^"]+)"/.exec(disconnected)![1];
  assert.match(disconnected, /Pre-Job Reminders \(45 min before\)/);
  const alertPath = '/dashboard/alerts/preferences';
  assert.match(disconnected, /<form action="\/dashboard\/alerts\/preferences" method="post">/);
  assert.equal((await post(alertPath, {}, session)).status, 403);
  for (const expected of [
    { pre_job_alerts_enabled: false, eod_recap_enabled: false, pending_draft_nudges_enabled: true, urgent_sms_alerts_enabled: false },
    { pre_job_alerts_enabled: true, eod_recap_enabled: true, pending_draft_nudges_enabled: false, urgent_sms_alerts_enabled: true },
  ]) {
    const fields = Object.fromEntries(Object.entries(expected).filter(([, checked]) => checked).map(([name]) => [name, 'on']));
    const saved = await post(alertPath, { csrf, ...fields }, session);
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get('location'), '/dashboard?connected=alerts');
    assert.deepEqual(alertSettings, { id: 1, ...expected });

    const success = await get(saved.headers.get('location')!, session);
    assert.equal(success.status, 200);
    assert.match(await success.text(), /Alert preferences saved\./);
    const reload = await get('/dashboard', session);
    assert.equal(reload.status, 200);
    const html = await reload.text();
    for (const [name, checked] of Object.entries(expected)) {
      assert.ok(html.includes(`<input type="checkbox" name="${name}"${checked ? ' checked' : ''}>`), name);
    }
  }
  const start = await post('/dashboard/integrations/google/connect', { csrf }, session);
  const consent = new URL(start.headers.get('location')!);
  assert.equal(consent.hostname, 'accounts.google.com');
  const oauthCookie = start.headers.get('set-cookie')!.split(';')[0];
  const callback = await get('/oauth/google/callback?code=fictional&state=' + consent.searchParams.get('state'), oauthCookie);
  assert.equal(callback.headers.get('location'), '/dashboard?connected=google');
  assert.match(await (await get('/privacy')).text(), /mailto:owner@example.test/);
  const connected = await (await get('/dashboard?connected=google', session)).text();
  assert.match(connected, /Gmail connected/);
  assert.match(connected, /owner@example.test/);
  assert.match(connected, />Reconnect</);
  assert.doesNotMatch(connected, /example-(access|refresh)|fictional-secret/);
  const calendar = await get('/oauth/google/calendar/start', session);
  const calendarConsent = new URL(calendar.headers.get('location')!);
  assert.match(calendarConsent.searchParams.get('scope')!, /calendar\.readonly/);
  assert.equal(calendarConsent.searchParams.get('include_granted_scopes'), 'true');
  grantCalendar = true;
  const calendarCallback = await get('/oauth/google/callback?code=fictional&state=' + calendarConsent.searchParams.get('state'),
    calendar.headers.get('set-cookie')!.split(';')[0]);
  assert.equal(calendarCallback.headers.get('location'), '/dashboard?connected=calendar');
  assert.match(await (await get('/dashboard?connected=calendar', session)).text(), /Google Calendar connected/);
  const sendPath = '/dashboard/integrations/calendar/send-brief';
  assert.equal((await post(sendPath, {}, session)).status, 403);
  assert.equal((await post(sendPath, { csrf }, session)).headers.get('location'), '/dashboard?brief_sent=calendar');
  const message = (id: string, text: string, from = '15555550100', type: 'text' | 'button' = 'text') => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1234' },
      messages: [{ id, from, type, ...(type === 'button' ? { button: { text } } : { text: { body: text } }) }],
    } }] }] });
    const signature = createHmac('sha256', 'fictional-meta').update(body).digest('hex');
    return fetch(base + '/webhooks/whatsapp', { method: 'POST', headers: { 'X-Hub-Signature-256': 'sha256=' + signature }, body });
  };
  assert.equal((await message('wamid.one', ' AgEndA ')).status, 200);
  assert.equal((await message('wamid.one', 'agenda')).status, 200);
  assert.equal((await message('wamid.two', 'brief')).status, 200);
  assert.equal((await message('wamid.stranger', 'brief', '15555550101')).status, 200);
  editing = true;
  assert.equal((await message('wamid.edit', 'brief')).status, 200);
  assert.equal((await message('wamid.edit', 'brief')).status, 200);
  assert.equal(briefs, 3);
  assert.equal((await message('wamid.template', 'Voir l’agenda', '15555550100', 'button')).status, 200);
  assert.equal(briefs, 4);
  const calendarDisconnect = '/dashboard/integrations/calendar/disconnect';
  assert.equal((await post(calendarDisconnect, {}, session)).status, 403);
  assert.equal((await post(calendarDisconnect, { csrf }, session)).headers.get('location'), '/dashboard?disconnected=calendar');
  assert.equal(revoked, null);
  assert.deepEqual([row?.gmail_enabled, row?.calendar_connected], [true, false]);
  assert.equal((await post('/dashboard/integrations/google/disconnect', {}, session)).status, 403);
  const disconnect = await post('/dashboard/integrations/google/disconnect', { csrf }, session);
  assert.equal(disconnect.headers.get('location'), '/dashboard?disconnected=google');
  assert.equal(row, undefined);
  assert.equal(revoked, 'example-refresh');
  const gmail = createGmailProvider(config.gmail!, gmailDatabase(config.supabase!, config.gmail!.clientSecret, transport), async () => {
    assert.fail('A disconnected poller must not call Gmail');
  });
  assert.deepEqual(await gmail.readInbox!(), []);
  const cleared = await (await get('/dashboard?disconnected=google', session)).text();
  assert.match(cleared, /Gmail disconnected/);
  assert.match(cleared, />Connect Gmail</);
  const logout = await post('/logout', { csrf }, session);
  assert.equal(logout.headers.get('location'), '/login');
  assert.match(logout.headers.get('set-cookie')!, /^greenline_admin=;/);
  assert.equal((await get('/health')).status, 200);
  assert.equal((await get('/ready')).status, 200);
});
