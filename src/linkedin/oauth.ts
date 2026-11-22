import type { loadConfig } from '../config.ts';
import type { linkedinStorage } from './storage.ts';

export function linkedinOAuth(config: NonNullable<ReturnType<typeof loadConfig>['linkedin']>,
  storage: ReturnType<typeof linkedinStorage>, transport = fetch) {
  return {
    ...storage,
    authorize(state: string) {
      const params = new URLSearchParams({
        response_type: 'code', client_id: config.clientId, redirect_uri: config.redirectUri,
        state, scope: 'openid profile w_member_social',
      });
      return 'https://www.linkedin.com/oauth/v2/authorization?' + params;
    },
    async callback(code: string) {
      const response = await transport('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri,
          client_id: config.clientId, client_secret: config.clientSecret }),
      });
      if (!response.ok) throw new Error('LinkedIn token exchange failed');
      const { access_token: token, expires_in: seconds } = await response.json();
      if (typeof token !== 'string' || !token || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('LinkedIn token response was incomplete');
      }
      const profile = await transport('https://api.linkedin.com/v2/userinfo', {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!profile.ok) throw new Error('LinkedIn profile lookup failed');
      const { sub, name } = await profile.json();
      if (typeof sub !== 'string' || !/^[\w-]{1,128}$/.test(sub) || typeof name !== 'string' || !name.trim()) {
        throw new Error('LinkedIn profile was incomplete');
      }
      await storage.connect('urn:li:person:' + sub, name.trim().slice(0, 200), token,
        new Date(Date.now() + seconds * 1000).toISOString());
    },
  };
}
