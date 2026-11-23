import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WhatsAppWebhookConfig } from '../config.ts';
import type { OwnerEvent, OwnerEventResult } from '../workflow/store.ts';
import { verifyWebhookSignature } from './signature.ts';
import type { ResolveRecipients } from '../recipients.ts';

import { templateCommand, type TemplateCommand } from './templates.ts';

export type WhatsAppWindowHandlers = {
  text?(owner: string, messageId: string, text: string): Promise<unknown>;
  inbound(owner: string, messageId: string, timestamp: unknown): Promise<unknown>;
  template(owner: string, messageId: string, action: TemplateCommand, context: string | null): Promise<void>;
};

const probeActions = ['approve', 'edit', 'reject'] as const;
type ProbeAction = typeof probeActions[number];
export type WhatsAppOwnerHandler = (event: OwnerEvent) => Promise<OwnerEventResult | 'brief_sent' | 'help_sent' | 'pending_cleared' | 'assistant_queued'>;
const draftButton = /^greenline-draft:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):(approve|edit|reject)$/;
const postButton = /^greenline-post:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):(publish|edit|reject)$/;
const socialMedia = ['image', 'video', 'document', 'audio'];
export type WhatsAppSocialHandler = (event: {
  messageId: string; owner: string; context: string | null; action: string;
  version?: string; text?: string; media?: string;
}) => Promise<'recorded' | 'ignored' | 'defer' | 'duplicate'>;

export const probeButtons = probeActions.map(action => ({
  id: `greenline-probe:${action}`, title: action[0].toUpperCase() + action.slice(1),
}));

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function* readMessages(payload: unknown, phoneNumberId: string) {
  const root = record(payload);
  if (root.object !== 'whatsapp_business_account') return;

  for (const entry of items(root.entry)) {
    for (const change of items(record(entry).changes)) {
      const { field, value } = record(change);
      const { metadata, messages } = record(value);
      if (field !== 'messages') continue;
      const phoneMatch = record(metadata).phone_number_id === phoneNumberId;

      for (const message of items(messages)) {
        yield { message: record(message), phoneMatch };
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
  if (typeof messageId !== 'string' || !messageId) return;
  const quoted = typeof context === 'string' && context ? context : null;
  if (button && quoted) {
    const match = draftButton.exec(button);
    if (match) return { messageId, context: quoted, action: match[2] as ProbeAction, draftId: match[1] };
  }
  const body = record(message.text).body;
  if (message.type === 'text' && typeof body === 'string') return { messageId, context: quoted, action: 'revision', body };
}

export async function handleWhatsAppWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: WhatsAppWebhookConfig,
  onProbe: (action: ProbeAction) => void,
  onOwnerEvent?: WhatsAppOwnerHandler,
  resolve?: ResolveRecipients,
  onSocialEvent?: WhatsAppSocialHandler,
  window?: WhatsAppWindowHandlers,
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

  const requestId = randomUUID();
  const log = (fields: Record<string, unknown>) =>
    console.log(JSON.stringify({ event: 'whatsapp.webhook', requestId, ...fields }));

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 256 * 1024) {
      log({ signature: 'unchecked', action: 'payload_too_large', status: 413 });
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }

  const rawBody = Buffer.concat(chunks, size);
  const signature = req.headers['x-hub-signature-256'];
  const verification = verifyWebhookSignature(rawBody, typeof signature === 'string' ? signature : null, config.appSecret);
  if (!verification.ok) {
    log({ signature: 'invalid', action: 'rejected', reason: verification.reason, status: 401 });
    res.writeHead(401).end();
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    log({ signature: 'valid', action: 'invalid_json', status: 400 });
    res.writeHead(400).end();
    return;
  }

  const inbound = [...readMessages(payload, config.phoneNumberId)];
  let ownerId = config.ownerId;
  if (resolve && inbound.some(message => message.phoneMatch)) {
    try {
      ownerId = (await resolve()).whatsapp?.slice(1);
    } catch {
      log({ signature: 'valid', action: 'recipient_lookup_failed', status: 503 });
      res.writeHead(503).end();
      return;
    }
  }
  let deferred = false;
  let messages = 0;
  const seen = new Set<string>();
  for (const { message, phoneMatch } of inbound) {
    messages++;
    const button = buttonId(message);
    const action = probeActions.find(item => button === `greenline-probe:${item}`);
    const senderMatch = !!ownerId && message.from === ownerId;
    const text = message.type === 'text' ? record(message.text).body : null;
    const quoted = typeof record(message.context).id === 'string';
    const fields = {
      senderId: typeof message.from === 'string' && /^\d{7,15}$/.test(message.from) ? `***${message.from.slice(-4)}` : null,
      senderMatch,
      phoneMatch,
      eventType: message.type === 'button' ? 'button' : button ? 'interactive.button_reply' : typeof text === 'string' ? 'text.body'
        : typeof message.type === 'string' && socialMedia.includes(message.type) ? message.type : 'unsupported',
      buttonId: button && (action || draftButton.test(button) || postButton.test(button)) ? button : undefined,
      textLength: typeof text === 'string' ? text.length : undefined,
      quoted,
    };
    if (!senderMatch || !phoneMatch) {
      log({ ...fields, action: 'ignored_sender' });
      continue;
    }
    if (window && ownerId && typeof message.id === 'string' && message.id && !seen.has(message.id)) {
      try {
        await window.inbound(ownerId, message.id, message.timestamp);
        if (typeof text === 'string' && text.trim()) await window.text?.(ownerId, message.id, text);
        if (message.type === 'button') {
          const quickReply = record(message.button);
          const command = templateCommand(quickReply.payload, quickReply.text);
          const context = record(message.context).id;
          if (command) await window.template(ownerId, message.id, command, typeof context === 'string' ? context : null);
          seen.add(message.id);
          log({ ...fields, action: command ?? 'ignored_template_button' });
          continue;
        }
      } catch {
        log({ ...fields, action: 'window_persistence_error', status: 503 });
        res.writeHead(503).end();
        return;
      }
    }
    if (action) {
      onProbe(action);
      log({ ...fields, action: 'probe' });
      continue;
    }
    if (onSocialEvent && ownerId && typeof message.id === 'string' && message.id && !seen.has(message.id)) {
      const match = button?.match(postButton);
      const attachment = typeof message.type === 'string' && socialMedia.includes(message.type) ? record(message[message.type]) : {};
      const media = typeof attachment.id === 'string' && /^\d{1,40}$/.test(attachment.id) ? attachment.id : undefined;
      const context = typeof record(message.context).id === 'string' ? String(record(message.context).id) || null : null;
      const socialAction = match && context ? match[2] : media ? 'media' : typeof text === 'string' ? 'text' : undefined;
      if (socialAction) {
        try {
          const result = await onSocialEvent({
            messageId: message.id, owner: ownerId, context, action: socialAction, version: match?.[1],
            text: typeof text === 'string' ? text : typeof attachment.caption === 'string' ? attachment.caption : undefined, media,
          });
          if (result === 'defer') deferred = true;
          if (result !== 'ignored' || match || media) {
            seen.add(message.id);
            log({ ...fields, action: 'linkedin_' + result });
            continue;
          }
        } catch {
          log({ ...fields, action: 'linkedin_persistence_error', status: 503 });
          res.writeHead(503).end();
          return;
        }
      }
    }
    const event = ownerEvent(message, button);
    if (!event || !onOwnerEvent || seen.has(event.messageId)) {
      log({ ...fields, action: event && seen.has(event.messageId) ? 'duplicate_in_delivery' : 'ignored' });
      continue;
    }
    seen.add(event.messageId);
    try {
      const result = await onOwnerEvent(event);
      if (result === 'defer') deferred = true;
      const recordedAction = event.action === 'edit' ? 'awaiting_edit'
        : event.action === 'revision' ? 'revision_queued' : event.action;
      log({ ...fields, requestedAction: event.action, action: result === 'recorded' ? recordedAction : result });
    } catch {
      log({ ...fields, signature: 'valid', action: 'persistence_error', status: 503 });
      res.writeHead(503).end();
      return;
    }
  }
  log({ signature: 'valid', messages, action: deferred ? 'retry' : 'acknowledged', status: deferred ? 503 : 200 });
  res.writeHead(deferred ? 503 : 200).end();
}
