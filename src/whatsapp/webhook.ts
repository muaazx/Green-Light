import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WhatsAppWebhookConfig } from '../config.ts';
import { verifyWebhookSignature } from './signature.ts';

const probeActions = ['approve', 'edit', 'reject'] as const;
type ProbeAction = typeof probeActions[number];

export const probeButtons = probeActions.map(action => ({
  type: 'reply',
  reply: { id: `greenline-probe:${action}`, title: action[0].toUpperCase() + action.slice(1) },
}));

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readProbeActions(payload: unknown, config: WhatsAppWebhookConfig): ProbeAction[] {
  const root = record(payload);
  if (root.object !== 'whatsapp_business_account') return [];

  const actions: ProbeAction[] = [];
  for (const entry of items(root.entry)) {
    for (const change of items(record(entry).changes)) {
      const { field, value } = record(change);
      const { metadata, messages } = record(value);
      if (field !== 'messages' || record(metadata).phone_number_id !== config.phoneNumberId) continue;

      for (const message of items(messages)) {
        const { from, type, interactive } = record(message);
        const reply = record(interactive);
        if (from !== config.ownerId || type !== 'interactive' || reply.type !== 'button_reply') continue;
        const action = probeActions.find(item => record(reply.button_reply).id === `greenline-probe:${item}`);
        if (action) actions.push(action);
      }
    }
  }
  return actions;
}

export async function handleWhatsAppWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: WhatsAppWebhookConfig,
  onProbe: (action: ProbeAction) => void,
): Promise<void> {
  if (req.method === 'GET') {
    const token = Buffer.from(url.searchParams.get('hub.verify_token') ?? '');
    const expected = Buffer.from(config.verifyToken);
    const challenge = url.searchParams.get('hub.challenge');
    if (url.searchParams.get('hub.mode') !== 'subscribe' || !challenge ||
        token.length !== expected.length || !timingSafeEqual(token, expected)) {
      res.writeHead(403).end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(challenge);
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST' }).end();
    return;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 256 * 1024) {
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks, size);
  const signature = req.headers['x-hub-signature-256'];
  if (!verifyWebhookSignature(body, typeof signature === 'string' ? signature : null, config.appSecret).ok) {
    res.writeHead(401).end();
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    res.writeHead(400).end();
    return;
  }

  for (const action of readProbeActions(payload, config)) onProbe(action);
  res.writeHead(200).end();
}
