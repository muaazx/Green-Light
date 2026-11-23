import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SupabaseConfig } from '../supabase.ts';
import type { MediaType } from './media.ts';

export type Connection = { generation: string; linkedin_member_urn: string; linkedin_member_name: string; linkedin_expires_at: string };
export type Draft = {
  id: string; generation: string; owner_phone: string; status: string; version: string;
  notes: string; media_id: string | null; post_text: string | null; revision_instruction: string | null;
  card_id: string | null; prompt_id: string | null; published_id: string | null; claimed_at: string | null;
  media_type: MediaType; media_mime_type: string | null; media_filename: string | null;
  media_size_bytes: number | null; media_storage_path: string | null; content_hash: string | null;
  published_at: string | null; publish_reserved_at: string | null;
};

export function linkedinStorage(config: SupabaseConfig, secret: string, transport = fetch) {
  const key = createHash('sha256').update('greenline:linkedin:credential\0' + secret).digest();
  async function request<T>(table: string, method: string, query: Record<string, string>, body?: object) {
    const url = new URL('/rest/v1/' + table, config.url);
    url.search = new URLSearchParams(query).toString();
    const response = await transport(url, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json',
        Prefer: table === 'linkedin_connection' && method === 'POST' ? 'resolution=merge-duplicates,return=minimal' : 'return=representation' },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error('LinkedIn storage request failed');
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  const current = { id: 'eq.1', linkedin_connected: 'eq.true' };
  return {
    async profile() {
      const [row] = await request<Connection[]>('linkedin_connection', 'GET', {
        ...current, select: 'generation,linkedin_member_urn,linkedin_member_name,linkedin_expires_at',
      });
      return row;
    },
    async credentials() {
      const [row] = await request<(Connection & { linkedin_access_token: string })[]>('linkedin_connection', 'GET', current);
      if (!row || !(Date.parse(row.linkedin_expires_at) > Date.now())) return;
      const [iv, tag, ciphertext] = row.linkedin_access_token.split('.').map(value => Buffer.from(value, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return { ...row, token: Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8') };
    },
    async connect(member: string, name: string, token: string, expiry: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      await request('linkedin_connection', 'POST', { on_conflict: 'id' }, {
        id: 1, generation: randomUUID(), linkedin_connected: true, linkedin_member_urn: member, linkedin_member_name: name,
        linkedin_access_token: [iv, cipher.getAuthTag(), ciphertext].map(value => value.toString('base64url')).join('.'),
        linkedin_expires_at: expiry,
      });
    },
    async disconnect() { await request('linkedin_connection', 'DELETE', current); },
    event: (args: { p_message_id: string; p_owner: string; p_action: string; p_context: string | null;
      p_version: string | null; p_text: string | null; p_media: string | null }) =>
      request<'recorded' | 'ignored' | 'defer' | 'duplicate' | 'connect_required'>('rpc/greenline_linkedin_event', 'POST', {}, args),
    reserve(job: Draft, hash: string) {
      return request<string>('rpc/greenline_reserve_linkedin_post', 'POST', {}, { p_id: job.id, p_generation: job.generation, p_hash: hash });
    },
    async checkpoint(job: Draft, fields: Partial<Draft>) {
      const rows = await request<Draft[]>('linkedin_drafts', 'PATCH', { id: 'eq.' + job.id, claimed_at: 'eq.' + job.claimed_at }, fields);
      if (rows.length !== 1) throw new Error('LinkedIn draft claim was lost');
    },
    async mediaToClean() {
      return request<Pick<Draft, 'id' | 'media_storage_path'>[]>('linkedin_drafts', 'GET', {
        status: 'in.(published,rejected,failed,unknown,dismissed)',
        media_storage_path: 'not.is.null', claimed_at: 'is.null', select: 'id,media_storage_path', limit: '10',
      });
    },
    async clearMedia(id: string, path: string) {
      await request('linkedin_drafts', 'PATCH', { id: 'eq.' + id, media_storage_path: 'eq.' + path }, { media_storage_path: null });
    },
    async claim() {
      const [job] = await request<Draft[]>('linkedin_drafts', 'GET', {
        claimed_at: 'is.null', or: '(status.in.(draft,prompt,revise,publish,reject),and(status.eq.review,card_id.is.null))',
        order: 'updated_at.asc', limit: '1',
      });
      if (!job) return;
      const [claimed] = await request<Draft[]>('linkedin_drafts', 'PATCH', {
        id: 'eq.' + job.id, status: 'eq.' + job.status, version: 'eq.' + job.version, claimed_at: 'is.null',
      }, { claimed_at: new Date().toISOString() });
      return claimed;
    },
    async finish(job: Draft, fields: Partial<Draft>) {
      const rows = await request<Draft[]>('linkedin_drafts', 'PATCH', { id: 'eq.' + job.id, claimed_at: 'eq.' + job.claimed_at }, {
        ...fields, claimed_at: null, updated_at: new Date().toISOString(),
      });
      if (rows.length !== 1) throw new Error('LinkedIn draft claim was lost');
    },
    async expire() {
      await request('linkedin_drafts', 'PATCH', { claimed_at: 'lt.' + new Date(Date.now() - 300_000).toISOString() },
        { status: 'unknown', claimed_at: null, updated_at: new Date().toISOString() });
      await request('linkedin_drafts', 'PATCH', { claimed_at: 'is.null', status: 'in.(draft,review,prompt,awaiting_edit,revise)',
        updated_at: 'lt.' + new Date(Date.now() - 7 * 86400000).toISOString() },
      { status: 'rejected', updated_at: new Date().toISOString() });
    },
  };
}
