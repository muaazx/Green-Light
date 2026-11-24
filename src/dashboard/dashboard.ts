import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import type { loadConfig } from '../config.ts';
import type { createGoogleOAuth, GmailConnections } from '../email/google-oauth.ts';
import { supabaseReady } from '../supabase.ts';
import { normalizePhone, type recipientStore } from '../recipients.ts';
import { LinkedInOAuthError, type linkedinOAuth } from '../linkedin/oauth.ts';
import { AlertStorageError, type alertStorage } from '../alerts.ts';
import { dashboardPage, legalPage, loginPage } from './views.ts';
import { dashboardText, isLanguage, isTheme, type Appearance, type DashboardText } from './preferences.ts';

export type DashboardConnections = Pick<GmailConnections, 'read'> & { remove(calendar?: boolean): Promise<string | null> };
const sessionCookie = 'greenline_admin';
const languageCookie = 'quickdesk_language';
const themeCookie = 'quickdesk_theme';
const lifespan = 8 * 60 * 60 * 1000;
const preferenceLifespan = 365 * 24 * 60 * 60 * 1000;

function readCookie(req: Request, name: string) {
  const prefix = name + '=';
  return req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(prefix))?.slice(prefix.length);
}

function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createDashboard(
  config: ReturnType<typeof loadConfig>, transport: typeof fetch,
  connections?: DashboardConnections, googleOAuth?: ReturnType<typeof createGoogleOAuth>,
  sendBrief?: () => Promise<boolean>,
  recipients?: ReturnType<typeof recipientStore>,
  linkedin?: ReturnType<typeof linkedinOAuth>,
  alerts?: ReturnType<typeof alertStorage>,
) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const password = config.adminPassword;
  const sign = (context: string, value: string) =>
    createHmac('sha256', password ?? '').update(context + '\0' + value).digest('base64url');
  const cookieOptions = (req: Request) => ({
    httpOnly: true, sameSite: 'lax' as const, secure: config.secureDashboardCookie || req.secure, path: '/',
  });
  const publicOrigin = config.gmail ? new URL(config.gmail.redirectUri).origin : undefined;

  function sameOrigin(req: Request) {
    const site = req.get('sec-fetch-site');
    if (site === 'cross-site') return false;
    const origin = req.get('origin');
    if (!origin) return true;
    // A page served with the old no-referrer policy can submit an opaque Origin.
    if (origin === 'null') return site === 'same-origin';
    const host = req.get('host');
    const requestOrigin = host && URL.parse(`${req.protocol}://${host}`)?.origin;
    return origin === requestOrigin || (req.secure && origin === publicOrigin);
  }

  function session(req: Request) {
    const [expires, nonce, signature, extra] = readCookie(req, sessionCookie)?.split('.') ?? [];
    if (!password || !expires || !nonce || !signature || extra !== undefined || !(Number(expires) > Date.now())) return;
    const payload = expires + '.' + nonce;
    if (equal(signature, sign('session', payload))) return payload;
  }

  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
    res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const storedLanguage = readCookie(req, languageCookie);
    const storedTheme = readCookie(req, themeCookie);
    const legal = req.path === '/privacy' || req.path === '/terms';
    const appearance: Appearance = {
      language: isLanguage(storedLanguage) ? storedLanguage : legal ? 'fr' : 'en',
      theme: isTheme(storedTheme) ? storedTheme : 'light',
    };
    const { lang, theme } = req.query;
    if (legal && isLanguage(lang)) appearance.language = lang;
    if (req.method === 'GET' && (req.path === '/login' || req.path === '/dashboard')) {
      const options = { ...cookieOptions(req), maxAge: preferenceLifespan };
      if (isLanguage(lang)) {
        res.cookie(languageCookie, lang, options);
        appearance.language = lang;
      }
      if (isTheme(theme)) {
        res.cookie(themeCookie, theme, options);
        appearance.theme = theme;
      }
    }
    res.locals.appearance = appearance;
    res.set('Content-Language', appearance.language);
    next();
  });
  const form = express.urlencoded({ extended: false, limit: '4kb' });
  function sendLogin(res: Response, status: number, error?: DashboardText) {
    const nonce = randomBytes(18).toString('base64');
    const policy = res.get('Content-Security-Policy');
    res.set('Content-Security-Policy', `${policy}; script-src 'nonce-${nonce}'`);
    return res.status(status).send(loginPage(nonce, res.locals.appearance, error));
  }
  function sendError(res: Response, status: number, message: DashboardText) {
    const { language }: Appearance = res.locals.appearance;
    return res.status(status).type('text').send(dashboardText(language)(message));
  }
  app.get(['/privacy', '/terms'], async (req, res) => {
    let email = config.legal.email;
    if (!email && connections) {
      const connection = await connections.read().catch(() => null);
      if (connection?.gmailEnabled !== false) email = connection?.email;
    }
    res.send(legalPage(req.path === '/terms' ? 'terms' : 'privacy', res.locals.appearance, !!session(req), {
      ...config.legal, email: email || 'privacy@greenline.app',
    }));
  });
  app.get('/login', (req, res) => {
    if (session(req)) return res.redirect('/dashboard');
    return sendLogin(res, password ? 200 : 503, password ? undefined : 'Dashboard login is not configured.');
  });
  app.post('/login', form, (req, res) => {
    if (!sameOrigin(req)) return sendLogin(res, 403, 'Open the Quick Desk sign-in page and try again.');
    const submitted = typeof req.body?.password === 'string' ? req.body.password.trim() : undefined;
    if (!password) return sendLogin(res, 503, 'Dashboard login is not configured.');
    if (typeof submitted !== 'string' || !equal(sign('password', submitted), sign('password', password))) {
      return sendLogin(res, 401, 'The password was incorrect.');
    }
    const payload = `${Date.now() + lifespan}.${randomBytes(24).toString('base64url')}`;
    res.cookie(sessionCookie, payload + '.' + sign('session', payload), { ...cookieOptions(req), maxAge: lifespan });
    return res.redirect(302, '/dashboard');
  });

  app.use((req, res, next) => {
    const active = session(req);
    if (!active) return res.redirect(303, '/login');
    res.locals.csrf = sign('form', active);
    next();
  });
  app.get('/connect', (_req, res) => res.redirect('/dashboard'));
  app.get('/dashboard', async (req, res) => {
    const [systemReady, mailbox, phones, linkedinProfile, alertPreferences] = await Promise.all([
      config.supabase ? supabaseReady(config.supabase, transport) : false,
      connections?.read().then(connection => ({
        email: connection?.gmailEnabled === false ? undefined : connection?.email,
        calendarEmail: connection?.calendarConnected ? connection.email : undefined, unavailable: false,
      })).catch(() => ({ email: undefined, calendarEmail: undefined, unavailable: true })),
      recipients?.resolve().catch(() => null),
      linkedin?.profile().catch(() => null),
      alerts?.preferences().catch(() => undefined),
    ]);
    const nonce = randomBytes(18).toString('base64');
    res.set('Content-Security-Policy', `default-src 'none'; img-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'nonce-${nonce}'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'`);
    res.send(dashboardPage({
      config, systemReady, mailbox, nonce, csrf: res.locals.csrf, canConnect: !!googleOAuth, canSendBrief: !!sendBrief, query: req.query,
      phones, canManagePhones: !!recipients && phones !== null,
      linkedinProfile, canConnectLinkedin: !!linkedin,
      alertPreferences,
      appearance: res.locals.appearance,
    }));
  });
  app.get('/oauth/google/calendar/start', async (req, res) => {
    if (!googleOAuth) return res.redirect(303, '/dashboard?error=calendar');
    await googleOAuth(req, res, new URL('http://localhost/oauth/google/calendar/start'), true);
  });
  const linkedinCookie = 'greenline_linkedin_oauth';
  const linkedinCookiePath = '/oauth/linkedin/callback';
  const linkedOptions = (req: Request) => {
    const options = cookieOptions(req);
    return { ...options, secure: options.secure || config.linkedin?.secureStateCookie === true };
  };
  const linkedinStateLifetime = 600000;
  const linkedExchanges = new Map<string, Promise<void>>();
  const linkedFailure = '/dashboard?error=linkedin_oauth';
  const reportLinkedInFailure = (stage: string) => console.warn('Quick Desk LinkedIn OAuth failed', { stage });
  app.get('/oauth/linkedin/start', (req, res) => {
    if (!linkedin) {
      reportLinkedInFailure('missing_linkedin_config');
      return res.redirect(303, linkedFailure);
    }
    const state = randomBytes(24).toString('base64url');
    const payload = state + '.' + Date.now();
    const signature = sign('linkedin-oauth', res.locals.csrf + ':' + payload);
    res.cookie(linkedinCookie, payload + '.' + signature, { ...linkedOptions(req), maxAge: linkedinStateLifetime });
    return res.redirect(302, linkedin.authorize(state));
  });
  app.get(linkedinCookiePath, async (req, res) => {
    const cookie = readCookie(req, linkedinCookie);
    const [state, issued, signature, extra] = cookie?.split('.') ?? [];
    const age = Date.now() - Number(issued);
    const { code, state: returned, error } = req.query;
    const options = linkedOptions(req);
    res.clearCookie(linkedinCookie, options);
    // Also clear cookies from flows started before the root path was used.
    res.clearCookie(linkedinCookie, { ...options, path: linkedinCookiePath });
    if (error === 'user_cancelled_login' || error === 'user_cancelled_authorize') return res.redirect(303, '/dashboard');
    const fail = (stage: string) => {
      reportLinkedInFailure(stage);
      return res.redirect(303, linkedFailure);
    };
    if (!linkedin) return fail('missing_linkedin_config');
    const missingState = async () => {
      if (await linkedin.profile().catch(() => undefined)) return res.redirect(303, '/dashboard');
      return fail('missing_state');
    };
    if (!cookie) return missingState();
    if (!state || !signature || extra !== undefined || !(age >= 0) ||
        typeof returned !== 'string' || !equal(state, returned) ||
        !equal(signature, sign('linkedin-oauth', res.locals.csrf + ':' + state + '.' + issued))) return fail('state_mismatch');
    if (age >= linkedinStateLifetime) return missingState();
    if (error || typeof code !== 'string' || !code) return fail('authorization_response');
    const existing = linkedExchanges.get(state);
    const operation = existing ?? linkedin.callback(code);
    if (!existing) {
      linkedExchanges.set(state, operation);
      setTimeout(() => linkedExchanges.delete(state), linkedinStateLifetime - age).unref();
    }
    try {
      await operation;
      return res.redirect(303, existing ? '/dashboard' : '/dashboard?connected=linkedin');
    } catch (failure) {
      linkedExchanges.delete(state);
      return fail(failure instanceof LinkedInOAuthError ? failure.stage : 'connection_persist');
    }
  });

  app.use(form, (req, res, next) => {
    if (req.method === 'POST' && (!sameOrigin(req) || typeof req.body?.csrf !== 'string' || !equal(req.body.csrf, res.locals.csrf))) {
      return sendError(res, 403, 'This request could not be authorized. Reload the page and try again.');
    }
    next();
  });
  app.post('/logout', (req, res) => {
    res.clearCookie(sessionCookie, cookieOptions(req));
    res.redirect(303, '/login');
  });
  app.post('/dashboard/alerts/preferences', async (req, res) => {
    if (!alerts) {
      console.warn('Quick Desk alert preferences save failed', { reason: 'storage_not_configured' });
      return res.redirect(303, '/dashboard?error=alert_preferences');
    }
    try {
      await alerts.save({
        pre_job_alerts_enabled: req.body?.pre_job_alerts_enabled === 'on',
        eod_recap_enabled: req.body?.eod_recap_enabled === 'on',
        pending_draft_nudges_enabled: req.body?.pending_draft_nudges_enabled === 'on',
        urgent_sms_alerts_enabled: req.body?.urgent_sms_alerts_enabled === 'on',
      });
      return res.redirect(303, '/dashboard?connected=alerts');
    } catch (failure) {
      console.warn('Quick Desk alert preferences save failed', failure instanceof AlertStorageError
        ? { reason: 'supabase_rejected', status: failure.status, code: failure.code }
        : { reason: 'storage_request_failed' });
      return res.redirect(303, '/dashboard?error=alert_preferences');
    }
  });
  app.post('/dashboard/integrations/linkedin/disconnect', async (_req, res) => {
    if (!linkedin) return res.redirect(303, linkedFailure);
    try {
      await linkedin.disconnect();
      return res.redirect(303, '/dashboard?disconnected=linkedin');
    } catch {
      return res.redirect(303, linkedFailure);
    }
  });
  app.post('/dashboard/integrations/whatsapp/connect', async (req, res) => {
    const whatsapp = normalizePhone(req.body?.whatsapp_phone);
    const smsInput = req.body?.sms_phone;
    const sms = smsInput === undefined || (typeof smsInput === 'string' && !smsInput.trim())
      ? whatsapp : normalizePhone(smsInput);
    if (!whatsapp || !sms) return res.redirect(303, '/dashboard?error=invalid_whatsapp_phone');
    try {
      if (!recipients) throw new Error('Recipient storage is unavailable');
      await recipients.save(whatsapp, sms);
      return res.redirect(303, '/dashboard?connected=whatsapp');
    } catch {
      return res.redirect(303, '/dashboard?error=whatsapp_settings');
    }
  });
  app.post('/dashboard/integrations/whatsapp/disconnect', async (_req, res) => {
    try {
      if (!recipients) throw new Error('Recipient storage is unavailable');
      await recipients.save(null, null);
      return res.redirect(303, '/dashboard?disconnected=whatsapp');
    } catch {
      return res.redirect(303, '/dashboard?error=whatsapp_settings');
    }
  });
  app.post('/dashboard/integrations/google/connect', async (req, res) => {
    if (!googleOAuth) return res.redirect(303, '/dashboard?error=google');
    await googleOAuth(req, res, new URL('http://localhost/oauth/google/start'), true);
  });
  app.post('/dashboard/integrations/calendar/send-brief', async (_req, res) => {
    try {
      if (await sendBrief?.()) return res.redirect(303, '/dashboard?brief_sent=calendar');
    } catch {
      console.error('Quick Desk could not send the dashboard Calendar brief');
    }
    return res.redirect(303, '/dashboard?error=brief');
  });
  app.post(['/dashboard/integrations/google/disconnect', '/dashboard/integrations/calendar/disconnect'], async (req, res) => {
    const calendar = req.path.includes('/calendar/');
    const failure = '/dashboard?error=' + (calendar ? 'calendar_disconnect' : 'disconnect');
    if (!connections) return res.redirect(303, failure);
    let token;
    try {
      token = await connections.remove(calendar);
    } catch {
      return res.redirect(303, failure);
    }
    if (token) {
      try {
        const response = await transport('https://oauth2.googleapis.com/revoke', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
          body: new URLSearchParams({ token }),
        });
        if (!response.ok) console.warn('Google token revocation did not succeed');
      } catch {
        console.warn('Google token revocation did not complete');
      }
    }
    return res.redirect(303, '/dashboard?disconnected=' + (calendar ? 'calendar' : 'google'));
  });
  const handleError: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
    const message = status === 413 ? 'The submitted form was too large.'
      : status === 400 ? 'The submitted form could not be read.' : 'Something went wrong. Try again.';
    return req.path === '/login' ? sendLogin(res, status, message) : sendError(res, status, message);
  };
  app.use(handleError);
  return app;
}
