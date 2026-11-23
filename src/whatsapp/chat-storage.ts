import { createHash } from 'node:crypto';
import type { SupabaseConfig } from '../supabase.ts';

type ChatRow = { id: string; role: 'user' | 'assistant'; content: string; source_id: string; created_at: string };
export type ChatTurn = Pick<ChatRow, 'role' | 'content'>;

function ownerKey(owner: string) {
  const hash = createHash('sha256').update('quickdesk:whatsapp:' + owner).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

export function chatStorage(config: SupabaseConfig, transport = fetch) {
  async function request<T>(path: string, method: string, query: Record<string, string> = {}, body?: object, prefer?: string) {
    const url = new URL('/rest/v1/' + path, config.url);
    url.search = new URLSearchParams(query).toString();
    const response = await transport(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error('WhatsApp chat storage unavailable');
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  const table = 'whatsapp_chat_messages';
  async function insert(owner: string, sourceId: string, role: ChatRow['role'], content: string, status: string) {
    const clean = content.replaceAll('\u0000', '').trim().slice(0, 4000);
    if (!clean) return;
    await request(table, 'POST', { on_conflict: 'user_id,source_id,role' },
      { user_id: ownerKey(owner), source_id: sourceId, role, content: clean, status }, 'resolution=ignore-duplicates,return=minimal');
  }
  return {
    observe: (owner: string, id: string, text: string) => insert(owner, id, 'user', text, 'observed'),
    async enqueue(owner: string, id: string) {
      await request(table, 'PATCH', { user_id: 'eq.' + ownerKey(owner), source_id: 'eq.' + id, role: 'eq.user', status: 'eq.observed' },
        { status: 'pending' }, 'return=minimal');
    },
    claim: (owner: string) => request<ChatRow | null>('rpc/greenline_claim_whatsapp_chat', 'POST', {}, { p_user: ownerKey(owner) }),
    async history(owner: string) {
      const turns = await request<ChatTurn[]>(table, 'GET', {
        user_id: 'eq.' + ownerKey(owner), status: 'eq.done',
        order: 'created_at.desc,id.desc', limit: '20', select: 'role,content',
      });
      return turns.reverse();
    },
    reply: (owner: string, id: string, text: string) => insert(owner, id, 'assistant', text, 'done'),
    complete: (owner: string, id: string, status: 'done' | 'failed') =>
      request(table, 'PATCH', { user_id: 'eq.' + ownerKey(owner), id: 'eq.' + id, status: 'eq.working' }, { status }, 'return=minimal'),
    pending: (owner: string, type: string, limit: number) =>
      request<unknown[]>('rpc/greenline_whatsapp_pending', 'POST', {}, { p_owner: owner, p_kind: type, p_limit: limit }),
    activity: (owner: string, since: string) =>
      request<unknown[]>('rpc/greenline_whatsapp_activity', 'POST', {}, { p_owner: owner, p_since: since }),
    emailStatus: (ids: string[]) => request<Record<string, { urgent: boolean; status: string }>>(
      'rpc/greenline_whatsapp_mail_status', 'POST', {}, { p_ids: ids }),
  };
}
