import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { loadConfig } from './config.ts';
import { supabaseReady } from './supabase.ts';
import { handleWhatsAppWebhook, type WhatsAppOwnerHandler, type WhatsAppSocialHandler, type WhatsAppWindowHandlers } from './whatsapp/webhook.ts';
import type { linkedinOAuth } from './linkedin/oauth.ts';
import type { alertStorage } from './alerts.ts';
import type { createGoogleOAuth } from './email/google-oauth.ts';
import { createDashboard, type DashboardConnections } from './dashboard/dashboard.ts';
import type { recipientStore } from './recipients.ts';

const brandMark = readFileSync(new URL('../public/quickdesk-mark.svg', import.meta.url));

export function createApp(
  config: ReturnType<typeof loadConfig>,
  transport = fetch,
  onProbe = (action: string) => console.log(`WhatsApp sandbox tap received: ${action}`),
  workflow?: { handleOwnerEvent: WhatsAppOwnerHandler; handleSocialEvent?: WhatsAppSocialHandler; whatsappWindow?: WhatsAppWindowHandlers },
  googleOAuth?: ReturnType<typeof createGoogleOAuth>,
  connections?: DashboardConnections,
  sendBrief?: () => Promise<boolean>,
  recipients?: ReturnType<typeof recipientStore>,
  linkedin?: ReturnType<typeof linkedinOAuth>,
  alerts?: ReturnType<typeof alertStorage>,
) {
  const dashboard = createDashboard(config, transport, connections, googleOAuth, sendBrief, recipients, linkedin, alerts);
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/assets/quickdesk-mark.svg' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml', 'Content-Length': brandMark.length,
          'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff',
        }).end(req.method === 'HEAD' ? undefined : brandMark);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(302, { Location: '/dashboard' }).end();
        return;
      }
      if (['/privacy', '/terms', '/login', '/logout', '/dashboard', '/connect', '/dashboard/integrations/google/connect', '/dashboard/integrations/google/disconnect',
        '/oauth/google/calendar/start', '/dashboard/integrations/calendar/disconnect', '/dashboard/integrations/calendar/send-brief',
        '/oauth/linkedin/start', '/oauth/linkedin/callback', '/dashboard/integrations/linkedin/disconnect',
        '/dashboard/integrations/whatsapp/connect', '/dashboard/integrations/whatsapp/disconnect', '/dashboard/alerts/preferences'].includes(url.pathname)) {
        dashboard(req, res);
        return;
      }
      if (googleOAuth && ['/oauth/google/start', '/oauth/google/callback', '/oauth/google/status'].includes(url.pathname)) {
        await googleOAuth(req, res, url);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/ready') {
        const ready = config.supabase && await supabaseReady(config.supabase, transport);
        const supabase = ready ? 'ok' : config.supabase ? 'unavailable' : 'unconfigured';
        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ supabase }));
        return;
      }
      if (url.pathname === '/webhooks/whatsapp' && config.whatsapp) {
        await handleWhatsAppWebhook(req, res, url, config.whatsapp, onProbe, workflow?.handleOwnerEvent, recipients?.resolve, workflow?.handleSocialEvent, workflow?.whatsappWindow);
        return;
      }
      res.writeHead(404).end();
    } catch {
      console.error('Quick Desk could not process a request');
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}
