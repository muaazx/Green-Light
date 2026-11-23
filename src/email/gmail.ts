import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { SupabaseConfig } from '../supabase.ts';
import { EmailDeliveryRejected, type WorkflowProviders } from '../workflow/workflow.ts';
import { bareEmail } from './gmail-message.ts';
import { googleTokens, type GmailConnection, type GmailConnections, type GoogleConfig } from './google-oauth.ts';

export function gmailDatabase(config: SupabaseConfig, secret: string, transport = fetch) {
  const key = createHash('sha256').update('greenline:gmail:credentials\0' + secret).digest();
  async function request(table: string, query: Record<string, string>, method = 'GET', body?: object) {
    const url = new URL('/rest/v1/' + table, config.url);
    url.search = new URLSearchParams(query).toString();
    const response = await transport(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {
        apikey: config.secretKey, 'Content-Type': 'application/json',
        Prefer: table === 'calendar_brief_claims' ? 'resolution=ignore-duplicates,return=representation'
          : table === 'gmail_skipped_messages' && method === 'POST' ? 'resolution=ignore-duplicates,return=minimal'
          : method === 'POST' && !table.startsWith('rpc/') ? 'resolution=merge-duplicates,return=minimal' : 'return=representation',
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Gmail storage request failed');
    return response.status === 204 || (method === 'POST' && !table.startsWith('rpc/') && table !== 'calendar_brief_claims') ? [] : response.json();
  }
  function decode(row: { credentials: string; email: string; expires_at: string; connected_at: string; gmail_enabled?: boolean; calendar_connected?: boolean; granted_scopes?: string[] }): GmailConnection {
      const [iv, tag, encrypted] = row.credentials.split('.').map((part: string) => Buffer.from(part, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const tokens = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
      return { ...tokens, email: row.email, expiresAt: row.expires_at, connectedAt: row.connected_at, sealed: row.credentials,
        gmailEnabled: row.gmail_enabled, calendarConnected: row.calendar_connected, grantedScopes: row.granted_scopes };
  }
  const connections: GmailConnections & { remove(calendar?: boolean): Promise<string | null> } = {
    async read() {
      const [row] = await request('gmail_connection', { id: 'eq.1', select: 'email,credentials,expires_at,connected_at,gmail_enabled,calendar_connected,granted_scopes' });
      return row ? decode(row) : null;
    },
    async remove(calendar = false) {
      const row = await request('rpc/greenline_disconnect_google', {}, 'POST', { p_calendar: calendar });
      if (!row) return null;
      try {
        const connection = decode(row);
        return connection.refreshToken || connection.accessToken;
      } catch {
        console.warn('Gmail connection cleared. Stored token could not be decrypted for revocation.');
        return null;
      }
    },
    async save(connection, previousSeal) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify({
        accessToken: connection.accessToken, refreshToken: connection.refreshToken,
      })), cipher.final()]);
      const credentials = [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
      const row = { credentials, expires_at: connection.expiresAt, granted_scopes: connection.grantedScopes ?? [] };
      if (!previousSeal) {
        await request('gmail_connection', { on_conflict: 'id' }, 'POST', {
          ...row, id: 1, email: connection.email, connected_at: connection.connectedAt,
          gmail_enabled: connection.gmailEnabled ?? true, calendar_connected: connection.calendarConnected ?? false,
        });
        return;
      }
      const rows = await request('gmail_connection', { id: 'eq.1', credentials: 'eq.' + previousSeal }, 'PATCH', row);
      if (rows.length !== 1) throw new Error('Gmail authorization changed during refresh');
    },
  };
  return {
    connections,
    async claimBrief(key: string) {
      return (await request('calendar_brief_claims', {}, 'POST', { key })).length === 1;
    },
    async revisionSeen(id: string) {
      return (await request('owner_edits', { whatsapp_message_id: 'eq.' + id, select: 'whatsapp_message_id', limit: '1' })).length > 0;
    },
    async seen(id: string) {
      return (await request('incoming_emails', { gmail_message_id: 'eq.' + id, select: 'id', limit: '1' })).length > 0;
    },
    async skipped(mailbox: string, id: string) {
      return (await request('gmail_skipped_messages', { mailbox: 'eq.' + mailbox, message_id: 'eq.' + id, select: 'message_id' })).length > 0;
    },
    async recordSkip(mailbox: string, id: string, reason: 'skipped_automated' | 'skipped_non_client' |
      'skipped_classifier' | 'skipped_outside_window' = 'skipped_automated') {
      await request('gmail_skipped_messages', {}, 'POST', { mailbox, message_id: id, reason });
    },
  };
}

type GmailPart = {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; attachmentId?: string };
  parts?: GmailPart[];
};

const filterHeaders = ['From', 'Reply-To', 'Subject', 'Message-ID', 'In-Reply-To', 'References', 'List-Unsubscribe',
  'Precedence', 'Auto-Submitted', 'X-Autoreply', 'X-Auto-Response-Suppress', 'Return-Path'];
const automatedAddress = /(?:^|[+._-])(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer[._-]?daemon|postmaster|invitations?|invite|notifications?|notify|alerts?|automated|newsletters?|news|marketing|billing|receipts?|updates|communications|digest|support|service|security)(?:[+._-]|$)/i;
const automatedDomain = /^(?:info|news|mail|email|notify|alerts)\.|(?:^|\.)(?:meezanbank\.com|railway\.app|linkedin\.com|google\.com)$/i;
const addresses = (text: string): string[] => text.toLowerCase().match(/[^\s<>,;"@]+@[^\s<>,;"@]+/g) ?? [];
const transactional = /\b(?:verification code|verify your new device|(?:here(?:['’]s| is)|use) your pin|one[ -]time (?:password|code)|otp|password (?:was |has been )?(?:successfully )?reset|reset your password|sign[ -]in attempt|security alert|receipt for your payment|order confirmation|payment receipt|code de vérification|réinitialis(?:er|ation de) (?:votre|du) mot de passe|confirmation de commande)\b/iu;
const unsubscribe = /(?:^|\n)\s*(?:click (?:here )?to )?(?:unsubscribe|se désabonner)\b/iu;

function header(part: GmailPart, name: string) {
  return part.headers?.find(header => header.name.toLowerCase() === name)?.value;
}

function ignoreMessage(part: GmailPart, sender: string, mailbox: string) {
  return sender === mailbox ||
    part.headers?.some(({ name, value }) => {
      switch (name.toLowerCase()) {
        case 'auto-submitted': return value.split(';', 1)[0].trim().toLowerCase() !== 'no';
        case 'precedence': return /^(?:bulk|list|junk)$/i.test(value.trim());
        case 'x-autoreply':
        case 'x-auto-response-suppress': return !!value.trim();
        case 'return-path': return value.trim() === '<>';
        case 'from':
        case 'reply-to':
          return addresses(value).some(address => {
            const [local, domain] = address.split('@');
            return automatedAddress.test(local) || automatedDomain.test(domain);
          });
        default: return false;
      }
    });
}

function textPart(part: GmailPart, type: 'text/plain' | 'text/html'): GmailPart | undefined {
  if (part.filename) return;
  if (part.mimeType === type) return part;
  if (part.mimeType?.startsWith('multipart/')) {
    for (const child of part.parts ?? []) {
      const found = textPart(child, type);
      if (found) return found;
    }
  }
}

function htmlBodyText(html: string) {
  const entities: Record<string, string> = { nbsp: ' ', apos: "'", rsquo: '’', quot: '"', amp: '&', lt: '<', gt: '>' };
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:p|br|div|li|tr)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, entity: string) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? original;
      const hex = entity[1].toLowerCase() === 'x';
      const point = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point <= 0x10ffff ? String.fromCodePoint(point) : original;
    });
}

type GmailPollDatabase = Pick<ReturnType<typeof gmailDatabase>, 'seen' | 'skipped' | 'recordSkip'> & { connections: GmailConnections };

export function createGoogleConnectionReader(config: GoogleConfig, store: GmailConnections, transport = fetch) {
  let refreshing: Promise<GmailConnection> | undefined;
  return async function connection(integration: 'gmail' | 'calendar', rejectedToken?: string) {
    const current = await store.read();
    if (!current || current.email !== config.email ||
        (integration === 'calendar' ? !current.calendarConnected : current.gmailEnabled === false)) return null;
    if (Date.parse(current.expiresAt) > Date.now() + 60000 && current.accessToken !== rejectedToken) return current;
    refreshing ??= (async () => {
      const tokens = await googleTokens(config, {
        grant_type: 'refresh_token', refresh_token: current.refreshToken,
      }, transport, current.refreshToken);
      const updated = { ...current, ...tokens, grantedScopes: tokens.grantedScopes ?? current.grantedScopes };
      await store.save(updated, current.sealed);
      return updated;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };
}

export function createGmailProvider(config: GoogleConfig, db: GmailPollDatabase, transport = fetch,
  readConnection = createGoogleConnectionReader(config, db.connections, transport)): WorkflowProviders {
  const connection = (rejectedToken?: string) => readConnection('gmail', rejectedToken);
  async function call(path: string, initial: GmailConnection, body?: object) {
    const request = (token: string) => transport('https://gmail.googleapis.com/gmail/v1/users/me/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    let response = await request(initial.accessToken);
    if (response.status === 401) {
      await response.body?.cancel();
      const updated = await connection(initial.accessToken);
      if (!updated) throw new Error('Gmail is disconnected');
      Object.assign(initial, updated);
      response = await request(updated.accessToken);
    }
    if (!response.ok) {
      if (path === 'messages/send' && [400, 401, 403, 404, 429].includes(response.status)) {
        throw new EmailDeliveryRejected('gmail_rejected');
      }
      throw new Error('Gmail API request failed');
    }
    return response.json();
  }

  const markRead = (id: string, connected: GmailConnection) =>
    call(`messages/${encodeURIComponent(id)}/modify`, connected, { removeLabelIds: ['UNREAD'] });
  async function isReplyToOwner(threadId: unknown, part: GmailPart, sender: string, connected: GmailConnection) {
    const replyIds = [header(part, 'in-reply-to'), header(part, 'references')].join(' ').match(/<[^<>\s]+>/g);
    if (!replyIds?.length || typeof threadId !== 'string' || !threadId) return false;
    const query = new URLSearchParams({ format: 'metadata' });
    for (const name of ['Message-ID', 'To', 'Cc']) query.append('metadataHeaders', name);
    const thread = await call('threads/' + encodeURIComponent(threadId) + '?' + query, connected);
    return (thread.messages ?? []).some((previous: { labelIds?: string[]; payload?: GmailPart }) => {
      if (!previous.labelIds?.includes('SENT') || !previous.payload) return false;
      return replyIds.includes(header(previous.payload, 'message-id') ?? '') &&
        addresses([header(previous.payload, 'to'), header(previous.payload, 'cc')].join(' ')).includes(sender);
    });
  }
  let cursor: string | undefined;
  let windowStart: string | undefined;
  return {
    mailboxAddress: config.email,
    async readInbox() {
      const connected = await connection();
      if (!connected) return [];
      const connectedAt = Date.parse(connected.connectedAt);
      if (!Number.isFinite(connectedAt)) throw new Error('Gmail connection has no valid sync cutoff');
      if (windowStart !== connected.connectedAt) {
        windowStart = connected.connectedAt;
        cursor = undefined;
      }
      const params = new URLSearchParams({
        maxResults: '5',
        q: `is:unread in:inbox category:primary -category:promotions -category:social -category:updates -category:forums after:${Math.floor(connectedAt / 1000) - 120}`,
      });
      params.append('labelIds', 'INBOX');
      params.append('labelIds', 'UNREAD');
      if (cursor) params.set('pageToken', cursor);
      let list;
      try {
        list = await call('messages?' + params, connected);
      } catch (error) {
        cursor = undefined;
        throw error;
      }
      const emails = [];
      for (const item of (list.messages ?? []).slice(0, 5)) {
        if (typeof item?.id !== 'string' || !item.id) continue;
        try {
          if (await db.skipped(connected.email, item.id)) continue;
          if (await db.seen(item.id)) {
            await markRead(item.id, connected);
            continue;
          }
          const path = `messages/${encodeURIComponent(item.id)}`;
          const metadataParams = new URLSearchParams({ format: 'metadata' });
          for (const name of filterHeaders) metadataParams.append('metadataHeaders', name);
          const metadata = await call(path + '?' + metadataParams, connected);
          const skip = (reason?: Parameters<typeof db.recordSkip>[2]) => db.recordSkip(connected.email, item.id, reason);
          const receivedAt = new Date(Number(metadata.internalDate));
          if (!Number.isFinite(receivedAt.valueOf()) || receivedAt.valueOf() < connectedAt) {
            await skip('skipped_outside_window');
            continue;
          }
          const metadataPart: GmailPart | undefined = metadata.payload;
          if (!metadataPart) { await skip('skipped_non_client'); continue; }
          const sender = header(metadataPart, 'from') ?? '';
          let address: string;
          try { address = bareEmail(sender); } catch { await skip('skipped_non_client'); continue; }
          const subject = header(metadataPart, 'subject') ?? '';
          if (metadata.labelIds?.includes('SENT') || ignoreMessage(metadataPart, address, connected.email) ||
              transactional.test(subject + '\n' + (metadata.snippet ?? '')) || unsubscribe.test(subject)) {
            await skip();
            continue;
          }
          let replyingToOwner = false;
          const hasListHeader = header(metadataPart, 'list-unsubscribe') !== undefined;
          if (hasListHeader) {
            replyingToOwner = await isReplyToOwner(metadata.threadId, metadataPart, address, connected);
            if (!replyingToOwner) { await skip(); continue; }
          }
          const message = await call(path + '?format=full', connected);
          const part: GmailPart | undefined = message.payload;
          if (!part) { await skip('skipped_non_client'); continue; }
          const content = textPart(part, 'text/plain') ?? textPart(part, 'text/html');
          const attachment = content?.body?.attachmentId;
          const data = content?.body?.data || (attachment && (await call(path + '/attachments/' + encodeURIComponent(attachment), connected)).data);
          const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(content ? header(content, 'content-type') ?? '' : '')?.[1];
          let decoder = new TextDecoder();
          if (charset) {
            try { decoder = new TextDecoder(charset); } catch { /* Fall back to UTF-8. */ }
          }
          const decoded = typeof data === 'string' ? decoder.decode(Buffer.from(data, 'base64url')) : undefined;
          const body = decoded === undefined ? message.snippet ?? '' : content?.mimeType === 'text/html' ? htmlBodyText(decoded) : decoded;
          if (transactional.test(body) || (!replyingToOwner && unsubscribe.test(body))) { await skip(); continue; }
          if (!body.trim() || typeof message.threadId !== 'string') { await skip('skipped_non_client'); continue; }
          emails.push({
            id: item.id, threadId: message.threadId, sender, subject,
            internetMessageId: header(metadataPart, 'message-id'), body: body.replaceAll('\u0000', '').slice(0, 100000),
            receivedAt: receivedAt.toISOString(),
          });
        } catch {
          console.error('Quick Desk could not read a Gmail inbox message');
        }
      }
      cursor = typeof list.nextPageToken === 'string' ? list.nextPageToken : undefined;
      return emails;
    },
    async markRead(id) {
      const connected = await connection();
      if (connected) await markRead(id, connected);
    },
    async sendReply({ threadId, raw, internetMessageId }) {
      if (threadId && !internetMessageId) throw new EmailDeliveryRejected('invalid_email');
      const connected = await connection();
      if (!connected) throw new EmailDeliveryRejected('gmail_disconnected');
      const sent = await call('messages/send', connected, threadId ? { threadId, raw } : { raw });
      if (typeof sent.id !== 'string' || !sent.id) throw new Error('Gmail response omitted the sent message ID');
      return sent.id;
    },
  };
}

export function createGmailSearch(readConnection: ReturnType<typeof createGoogleConnectionReader>, transport = fetch) {
  return async function search(query: string, sender: string, limit: number, includeAutomated: boolean) {
    const connection = await readConnection('gmail');
    if (!connection) return null;
    async function get(url: URL) {
      const request = (token: string) => transport(url, {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      let response = await request(connection!.accessToken);
      if (response.status === 401) {
        await response.body?.cancel();
        const renewed = await readConnection('gmail', connection!.accessToken);
        if (!renewed) throw new Error('Gmail disconnected');
        response = await request(renewed.accessToken);
      }
      if (!response.ok) throw new Error('Gmail search failed');
      return response.json();
    }
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
    const list = new URL(base);
    const senderTerm = sender.replace(/["\\\r\n]/gu, ' ').trim();
    list.searchParams.set('q', ['newer_than:90d', '-in:trash', '-in:spam',
      includeAutomated ? '' : '-category:promotions -category:social -category:forums',
      senderTerm ? 'from:"' + senderTerm + '"' : '', query].filter(Boolean).join(' '));
    list.searchParams.set('maxResults', String(Math.min(20, limit * 2)));
    const page = await get(list) as { messages?: { id?: string }[] };
    const ids = (page.messages ?? []).flatMap(item => typeof item.id === 'string' && /^[a-z0-9_-]+$/i.test(item.id) ? [item.id] : []);
    const results = [];
    for (let start = 0; start < ids.length && results.length < limit; start += 5) {
      const batch = await Promise.all(ids.slice(start, start + 5).map(async id => {
        const url = new URL(base + '/' + encodeURIComponent(id));
        url.searchParams.set('format', 'metadata');
        for (const name of filterHeaders) url.searchParams.append('metadataHeaders', name);
        const message = await get(url) as { threadId?: string; internalDate?: string; snippet?: string; payload?: GmailPart };
        const part = message.payload ?? {};
        const from = header(part, 'from') ?? '';
        const subject = header(part, 'subject') ?? '';
        const snippet = (message.snippet ?? '').slice(0, 350);
        if (!includeAutomated && (ignoreMessage(part, addresses(from)[0] ?? '', connection.email.toLowerCase()) ||
          header(part, 'list-unsubscribe') !== undefined || transactional.test(subject + ' ' + snippet))) return;
        const time = new Date(Number(message.internalDate));
        return { id, threadId: message.threadId, sender: from.slice(0, 200), subject: subject.slice(0, 300), snippet,
          timestamp: Number.isFinite(time.valueOf()) ? time.toISOString() : null };
      }));
      results.push(...batch.flatMap(item => item ? [item] : []));
    }
    return results.slice(0, limit);
  };
}
