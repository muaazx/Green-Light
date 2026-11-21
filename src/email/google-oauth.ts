import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { loadConfig } from '../config.ts';

export type GoogleConfig = NonNullable<ReturnType<typeof loadConfig>['gmail']>;
export type GoogleTokens = { accessToken: string; refreshToken: string; expiresAt: string };
export type GmailConnection = GoogleTokens & { email: string; connectedAt: string; sealed?: string };
export interface GmailConnections {
  read(): Promise<GmailConnection | null>;
  save(connection: GmailConnection, previousSeal?: string): Promise<void>;
}

const scopes = ['readonly', 'send', 'modify'].map(scope => 'https://www.googleapis.com/auth/gmail.' + scope);
const cookieName = 'greenline_google_oauth';

export async function googleTokens(config: GoogleConfig, params: Record<string, string>, transport: typeof fetch, previousRefresh?: string): Promise<GoogleTokens> {
  const response = await transport('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  if (!response.ok) throw new Error('Google token exchange failed');
  const data = await response.json();
  const refreshToken = data.refresh_token || previousRefresh;
  if (typeof data.access_token !== 'string' || !data.access_token || typeof refreshToken !== 'string' ||
      !refreshToken || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error('Incomplete Google credentials');
  const granted = typeof data.scope === 'string' ? data.scope.split(' ') : [];
  if (!previousRefresh && (!granted.includes(scopes[2]) || !granted.includes(scopes[1]))) {
    throw new Error('Gmail modify and send permissions are required');
  }
  return { accessToken: data.access_token, refreshToken, expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString() };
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

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
    if (url.pathname !== '/oauth/google/callback' && !equal(req.headers.authorization ?? '', password)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Greenline Gmail"' }).end();
    }
    if (url.pathname === '/oauth/google/status') {
      const connection = await store.read();
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ connected: !!connection, email: connection?.email ?? null }));
    }
    if (url.pathname === '/oauth/google/start') {
      const state = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const value = `${state}.${verifier}.${Date.now()}`;
      const params = new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
        scope: scopes.join(' '), access_type: 'offline', prompt: 'consent', state, login_hint: config.email,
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
    const [state, verifier, issued, signature] = parts;
    const age = Date.now() - Number(issued);
    const code = url.searchParams.get('code');
    if (parts.length !== 4 || !state || !verifier || !code || url.searchParams.has('error') ||
        !equal(state, url.searchParams.get('state') ?? '') || !(age >= 0 && age < 600000) ||
        !equal(signature, sign(parts.slice(0, 3).join('.')))) return res.writeHead(400).end('Invalid or expired Google authorization.');

    const tokens = await googleTokens(config, {
      grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: verifier,
    }, transport);
    const response = await transport('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: 'Bearer ' + tokens.accessToken }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('Could not verify the Gmail mailbox');
    const { emailAddress } = await response.json();
    if (typeof emailAddress !== 'string' || emailAddress.toLowerCase() !== config.email) {
      return res.writeHead(403).end('This Gmail mailbox is not configured for Greenline.');
    }
    await store.save({ email: config.email, connectedAt: new Date().toISOString(), ...tokens });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Gmail connected. You can close this tab.');
  };
}
