import type { SupabaseConfig } from './supabase.ts';

export function normalizePhone(input: unknown) {
  if (typeof input !== 'string') return undefined;
  const phone = input.trim().replace(/[ -]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : undefined;
}

export type Recipients = { whatsapp?: string; sms?: string };
export type ResolveRecipients = () => Promise<Recipients>;

export function recipientStore(config: SupabaseConfig, fallback: Recipients, transport = fetch) {
  const endpoint = new URL('/rest/v1/owner_recipients', config.url);
  async function request(url: URL, body?: object) {
    const response = await transport(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: {
        apikey: config.secretKey, 'Content-Type': 'application/json',
        ...(body ? { Prefer: 'resolution=merge-duplicates,return=minimal' } : {}),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Recipient settings are unavailable');
    return response;
  }
  return {
    async resolve(): Promise<Recipients> {
      const url = new URL(endpoint);
      url.search = 'id=eq.1&select=whatsapp_connected,whatsapp_phone,sms_phone';
      const rows = await (await request(url)).json();
      if (!Array.isArray(rows)) throw new Error('Invalid recipient settings response');
      if (rows.length === 0) return fallback;
      const row = rows[0];
      if (row.whatsapp_connected === 'disconnected') return {};
      const whatsapp = normalizePhone(row.whatsapp_phone);
      const sms = row.sms_phone == null ? whatsapp : normalizePhone(row.sms_phone);
      if (row.whatsapp_connected !== 'connected' || !whatsapp || !sms) throw new Error('Invalid recipient settings');
      return { whatsapp, sms };
    },
    async save(whatsapp: string | null, sms: string | null) {
      const url = new URL(endpoint);
      url.searchParams.set('on_conflict', 'id');
      await request(url, { id: 1, whatsapp_connected: whatsapp ? 'connected' : 'disconnected', whatsapp_phone: whatsapp, sms_phone: sms });
    },
  };
}
