import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { loadConfig } from '../config.ts';

export type GoogleConfig = NonNullable<ReturnType<typeof loadConfig>['gmail']>;
export type GoogleTokens = { accessToken: string; refreshToken: string; expiresAt: string; grantedScopes?: string[] };
export type GmailConnection = GoogleTokens & { email: string; connectedAt: string; sealed?: string; gmailEnabled?: boolean; calendarConnected?: boolean };
export interface GmailConnections {
  read(): Promise<GmailConnection | null>;
  save(connection: GmailConnection, previousSeal?: string): Promise<void>;
}

const scopes = ['readonly', 'send', 'modify'].map(scope => 'https://www.googleapis.com/auth/gmail.' + scope);
const calendarScope = 'https://www.googleapis.com/auth/calendar.readonly';
const cookieName = 'greenline_google_oauth';
export class GoogleTokenError extends Error {
  status: number;
  constructor(status: number) {
    super('Google token exchange failed');
    this.status = status;
  }
}

export async function googleTokens(config: GoogleConfig, params: Record<string, string>, transport: typeof fetch, previousRefresh?: string): Promise<GoogleTokens> {
  const response = await transport('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  if (!response.ok) throw new GoogleTokenError(response.status);
  const data = await response.json();
  const refreshToken = data.refresh_token || previousRefresh;
  if (typeof data.access_token !== 'string' || !data.access_token || typeof refreshToken !== 'string' ||
      !refreshToken || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error('Incomplete Google credentials');
  const granted = typeof data.scope === 'string' ? data.scope.split(' ') : [];
  if (!previousRefresh && (!granted.includes(scopes[2]) || !granted.includes(scopes[1]))) {
    throw new Error('Gmail modify and send permissions are required');
  }
  return { accessToken: data.access_token, refreshToken, expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString(), grantedScopes: granted.length ? granted : undefined };
}

function equal(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createGoogleOAuth(config: GoogleConfig, store: GmailConnections, transport = fetch) {
  const sign = (value: string) => createHmac('sha256', config.clientSecret).update(value).digest('base64url');
  const cookie = (value: string, age: number) =>
    `${cookieName}=${value}; Path=/oauth/google/callback; HttpOnly; SameSite=Lax; Max-Age=${age}${config.redirectUri.startsWith('https:') ? '; Secure' : ''}`;
  const password = 'Basic ' + Buffer.from('greenline:' + config.ownerPassword).toString('base64');

  return async (req: IncomingMessage, res: ServerResponse, url: URL, dashboardStart = false) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const fromDashboard = dashboardStart && (
      (req.method === 'POST' && url.pathname === '/oauth/google/start') ||
      (req.method === 'GET' && url.pathname === '/oauth/google/calendar/start')
    );
    if (req.method !== 'GET' && !fromDashboard) return res.writeHead(405, { Allow: 'GET' }).end();
    if (!fromDashboard && url.pathname !== '/oauth/google/callback' && !equal(req.headers.authorization ?? '', password)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Quick Desk Gmail"' }).end();
    }
    if (url.pathname === '/oauth/google/status') {
      const connection = await store.read();
      const connected = !!connection && connection.gmailEnabled !== false;
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ connected, email: connected ? connection.email : null }));
    }
    if (url.pathname === '/oauth/google/start' || url.pathname === '/oauth/google/calendar/start') {
      const calendar = url.pathname.endsWith('/calendar/start');
      const includeCalendar = calendar || (await store.read())?.calendarConnected;
      const state = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const value = `${state}.${verifier}.${Date.now()}${calendar ? '.calendar' : fromDashboard ? '.dashboard' : ''}`;
      const params = new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
        scope: (includeCalendar ? [...scopes, calendarScope] : scopes).join(' '), include_granted_scopes: 'true',
        access_type: 'offline', prompt: 'consent', state, login_hint: config.email,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      return res.writeHead(302, {
        Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + params,
        'Set-Cookie': cookie(value + '.' + sign(value), 600),
      }).end();
    }
    res.setHeader('Set-Cookie', cookie('', 0));
    const entry = (req.headers.cookie ?? '').split(/;\s*/).find(part => part.startsWith(cookieName + '='));
    const parts = entry?.slice(cookieName.length + 1).split('.') ?? [];
    const signature = parts.pop();
    const [state, verifier, issued, mode] = parts;
    const dashboard = (mode === 'dashboard' || mode === 'calendar') && parts.length === 4 && !!signature &&
      equal(signature, sign(parts.join('.')));
    const age = Date.now() - Number(issued);
    const code = url.searchParams.get('code');
    if ((!dashboard && parts.length !== 3) || !state || !verifier || !code || url.searchParams.has('error') ||
        !equal(state, url.searchParams.get('state') ?? '') || !(age >= 0 && age < 600000) ||
        !signature || !equal(signature, sign(parts.join('.')))) {
      if (dashboard) return res.writeHead(303, { Location: '/dashboard?error=' + (mode === 'calendar' ? 'calendar' : 'google') }).end();
      return res.writeHead(400).end('Invalid or expired Google authorization.');
    }

    try {
      const tokens = await googleTokens(config, {
        grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: verifier,
      }, transport);
      const response = await transport('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: 'Bearer ' + tokens.accessToken }, redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('Could not verify the Gmail mailbox');
      const { emailAddress } = await response.json();
      if (typeof emailAddress !== 'string' || emailAddress.toLowerCase() !== config.email) {
        if (dashboard) return res.writeHead(303, { Location: '/dashboard?error=mailbox' }).end();
        return res.writeHead(403).end('This Gmail mailbox is not configured for Quick Desk.');
      }
      const previous = await store.read();
      const calendarConnected = mode === 'calendar' || previous?.calendarConnected === true;
      if (calendarConnected && !tokens.grantedScopes?.includes(calendarScope)) throw new Error('Calendar permission is required');
      await store.save({ email: config.email, ...tokens, calendarConnected,
        gmailEnabled: mode !== 'calendar' || (!!previous && previous.gmailEnabled !== false),
        connectedAt: mode === 'calendar' && previous ? previous.connectedAt : new Date().toISOString(),
      });
      if (dashboard) return res.writeHead(303, { Location: mode === 'calendar' ? '/dashboard?connected=calendar' : '/dashboard?connected=google' }).end();
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Gmail connected. You can close this tab.');
    } catch (error) {
      if (dashboard) return res.writeHead(303, { Location: '/dashboard?error=' + (mode === 'calendar' ? 'calendar' : 'google') }).end();
      throw error;
    }
  };
}
