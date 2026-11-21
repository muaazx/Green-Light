import { createServer } from 'node:http';
import type { loadConfig } from './config.ts';
import { supabaseReady } from './supabase.ts';
import { handleWhatsAppWebhook } from './whatsapp/webhook.ts';
import type { createWorkflow } from './workflow/workflow.ts';
import type { createGoogleOAuth } from './email/google-oauth.ts';

export function createApp(
  config: ReturnType<typeof loadConfig>,
  transport = fetch,
  onProbe = (action: string) => console.log(`WhatsApp sandbox tap received: ${action}`),
  workflow?: Pick<ReturnType<typeof createWorkflow>, 'handleOwnerEvent'>,
  googleOAuth?: ReturnType<typeof createGoogleOAuth>,
) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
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
        await handleWhatsAppWebhook(req, res, url, config.whatsapp, onProbe, workflow?.handleOwnerEvent);
        return;
      }
      res.writeHead(404).end();
    } catch {
      console.error('Greenline could not process a request');
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}
