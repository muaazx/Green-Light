import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type Request } from 'express';
import type { loadConfig } from '../config.ts';
import type { createGoogleOAuth, GmailConnections } from '../email/google-oauth.ts';
import { supabaseReady } from '../supabase.ts';
import { dashboardPage, loginPage } from './views.ts';

export type DashboardConnections = Pick<GmailConnections, 'read'> & { remove(): Promise<string | null> };
const sessionCookie = 'greenline_admin';
const lifespan = 8 * 60 * 60 * 1000;

function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createDashboard(
  config: ReturnType<typeof loadConfig>, transport: typeof fetch,
  connections?: DashboardConnections, googleOAuth?: ReturnType<typeof createGoogleOAuth>,
) {
  const app = express();
  app.disable('x-powered-by');
  const password = config.adminPassword;
  const sign = (context: string, value: string) =>
    createHmac('sha256', password ?? '').update(context + '\0' + value).digest('base64url');
  const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, secure: config.secureDashboardCookie, path: '/' };

  function session(req: Request) {
    const cookie = (req.headers.cookie ?? '').split(/;\s*/).find(value => value.startsWith(sessionCookie + '='));
    const [expires, nonce, signature, extra] = cookie?.slice(sessionCookie.length + 1).split('.') ?? [];
    if (!password || !expires || !nonce || !signature || extra !== undefined || !(Number(expires) > Date.now())) return;
    const payload = expires + '.' + nonce;
    if (equal(signature, sign('session', payload))) return payload;
  }

  app.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    next();
  });
  const form = express.urlencoded({ extended: false, limit: '4kb' });
  app.get('/login', (req, res) => {
    if (session(req)) return res.redirect('/dashboard');
    return res.status(password ? 200 : 503).send(loginPage(password ? undefined : 'Dashboard login is not configured.'));
  });
  app.post('/login', form, (req, res) => {
    const origin = req.get('origin');
    if (req.get('sec-fetch-site') === 'cross-site' ||
        (origin && URL.parse(origin)?.host !== req.get('host'))) return res.sendStatus(403);
    const submitted = req.body?.password;
    if (!password) return res.status(503).send(loginPage('Dashboard login is not configured.'));
    if (typeof submitted !== 'string' || !equal(sign('password', submitted), sign('password', password))) {
      return res.status(401).send(loginPage('The password was incorrect.'));
    }
    const payload = `${Date.now() + lifespan}.${randomBytes(24).toString('base64url')}`;
    res.cookie(sessionCookie, payload + '.' + sign('session', payload), { ...cookieOptions, maxAge: lifespan });
    return res.redirect(303, '/dashboard');
  });

  app.use((req, res, next) => {
    const active = session(req);
    if (!active) return res.redirect(303, '/login');
    res.locals.csrf = sign('form', active);
    next();
  });
  app.get('/connect', (_req, res) => res.redirect('/dashboard'));
  app.get('/dashboard', async (req, res) => {
    const [systemReady, mailbox] = await Promise.all([
      config.supabase ? supabaseReady(config.supabase, transport) : false,
      connections?.read().then(connection => ({ email: connection?.email, unavailable: false }))
        .catch(() => ({ email: undefined, unavailable: true })),
    ]);
    const nonce = randomBytes(18).toString('base64');
    res.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'`);
    res.send(dashboardPage({
      config, systemReady, mailbox, nonce, csrf: res.locals.csrf, canConnect: !!googleOAuth, query: req.query,
    }));
  });

  app.use(form, (req, res, next) => {
    if (req.method === 'POST' && (typeof req.body?.csrf !== 'string' || !equal(req.body.csrf, res.locals.csrf))) {
      return res.sendStatus(403);
    }
    next();
  });
  app.post('/logout', (_req, res) => {
    res.clearCookie(sessionCookie, cookieOptions);
    res.redirect(303, '/login');
  });
  app.post('/dashboard/integrations/google/connect', async (req, res) => {
    if (!googleOAuth) return res.redirect(303, '/dashboard?error=google');
    await googleOAuth(req, res, new URL('http://localhost/oauth/google/start'), true);
  });
  app.post('/dashboard/integrations/google/disconnect', async (_req, res) => {
    if (!connections) return res.redirect(303, '/dashboard?error=disconnect');
    let token;
    try {
      token = await connections.remove();
    } catch {
      return res.redirect(303, '/dashboard?error=disconnect');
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
    return res.redirect(303, '/dashboard?disconnected=google');
  });
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    res.sendStatus(error.status === 413 ? 413 : error.status === 400 ? 400 : 500);
  };
  app.use(handleError);
  return app;
}
