import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WhatsAppWebhookConfig } from '../config.ts';
import type { OwnerEvent, OwnerEventResult } from '../workflow/store.ts';
import { verifyWebhookSignature } from './signature.ts';

const probeActions = ['approve', 'edit', 'reject'] as const;
type ProbeAction = typeof probeActions[number];

export const probeButtons = probeActions.map(action => ({
  id: `greenline-probe:${action}`, title: action[0].toUpperCase() + action.slice(1),
}));

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function* readOwnerMessages(payload: unknown, config: WhatsAppWebhookConfig) {
  const root = record(payload);
  if (root.object !== 'whatsapp_business_account') return;

  for (const entry of items(root.entry)) {
    for (const change of items(record(entry).changes)) {
      const { field, value } = record(change);
      const { metadata, messages } = record(value);
      if (field !== 'messages' || record(metadata).phone_number_id !== config.phoneNumberId) continue;

      for (const message of items(messages)) {
        const data = record(message);
        if (data.from === config.ownerId) yield data;
      }
    }
  }
}

function buttonId(message: Record<string, unknown>): string | undefined {
  const interactive = record(message.interactive);
  const id = record(interactive.button_reply).id;
  if (message.type === 'interactive' && interactive.type === 'button_reply' && typeof id === 'string') return id;
}

function ownerEvent(message: Record<string, unknown>, button: string | undefined): OwnerEvent | undefined {
  const messageId = message.id;
  const context = record(message.context).id;
  if (typeof messageId !== 'string' || !messageId || typeof context !== 'string' || !context) return;
  if (button) {
    const match = /^greenline-draft:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):(approve|edit|reject)$/.exec(button);
    if (match) return { messageId, context, action: match[2] as ProbeAction, draftId: match[1] };
  }
  const body = record(message.text).body;
  if (message.type === 'text' && typeof body === 'string') return { messageId, context, action: 'revision', body };
}

export async function handleWhatsAppWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: WhatsAppWebhookConfig,
  onProbe: (action: ProbeAction) => void,
  onOwnerEvent?: (event: OwnerEvent) => Promise<OwnerEventResult>,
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

  let deferred = false;
  const seen = new Set<string>();
  for (const message of readOwnerMessages(payload, config)) {
    const button = buttonId(message);
    const action = probeActions.find(item => button === `greenline-probe:${item}`);
    if (action) {
      onProbe(action);
      continue;
    }
    const event = ownerEvent(message, button);
    if (!event || !onOwnerEvent || seen.has(event.messageId)) continue;
    seen.add(event.messageId);
    try {
      if (await onOwnerEvent(event) === 'defer') deferred = true;
    } catch {
      console.error('Greenline could not persist a WhatsApp owner event');
      res.writeHead(503).end();
      return;
    }
  }
  res.writeHead(deferred ? 503 : 200).end();
}
