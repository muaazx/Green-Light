import type { SupabaseConfig } from '../supabase.ts';

export const utilityTemplateNames = {
  email: 'greenline_new_email',
  urgent: 'greenline_urgent_alert',
  schedule: 'greenline_schedule_brief',
  job: 'greenline_job_reminder',
  pending: 'greenline_pending_reminder',
  connection: 'greenline_connection_alert',
} as const;

export type UtilityNotice = { kind: keyof typeof utilityTemplateNames; params: string[]; draftId?: string; inquiryJobId?: string };

export function sanitizeTemplateParameter(value: string) {
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, 250).join('').trimEnd() || '-';
}

const commands = {
  'voir le brouillon': 'email',
  "voir l'urgence": 'urgent',
  ignorer: 'dismiss',
  "voir l'agenda": 'agenda',
  'voir les brouillons': 'pending',
  'tout ignorer': 'clear',
  'ok, bien reçu': 'ack',
} as const;

export type TemplateCommand = typeof commands[keyof typeof commands];

export function templateCommand(payload: unknown, text: unknown): TemplateCommand | undefined {
  for (const value of [payload, text]) {
    if (typeof value !== 'string') continue;
    const label = value.trim().toLowerCase().replace(/[‘’]/gu, "'").replace(/\s+/gu, ' ');
    if (Object.hasOwn(commands, label)) return commands[label as keyof typeof commands];
  }
}

export function whatsappWindowStore(config: SupabaseConfig, transport = fetch) {
  async function rpc<T>(name: string, args: object): Promise<T> {
    const response = await transport(new URL('/rest/v1/rpc/greenline_whatsapp_' + name, config.url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json' }, body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error('WhatsApp state unavailable');
    return await response.json() as T;
  }
  return {
    read: (owner: string) => rpc<string | null>('window', { p_owner: owner }),
    touch: (owner: string, messageId: string, timestamp: unknown) => {
      const seconds = typeof timestamp === 'string' && /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : NaN;
      const at = new Date(Number.isFinite(seconds) ? Math.min(Date.now(), seconds * 1000) : Date.now());
      return rpc<boolean>('inbound', { p_owner: owner, p_message_id: messageId, p_at: at.toISOString() });
    },
    expire: (owner: string, at: string) => rpc<boolean>('expire', { p_owner: owner, p_at: at }),
    link: (owner: string, id: string, notice: UtilityNotice) => rpc<boolean>('link', {
      p_owner: owner, p_wamid: id, p_draft: notice.draftId ?? null, p_inquiry_job: notice.inquiryJobId ?? null,
    }),
    command: (owner: string, id: string, command: TemplateCommand, context: string | null, preserveEdit = false) =>
      rpc<{ status: string; count?: number; remaining?: number; sender?: string; subject?: string; summary?: string }>(
        'command', { p_owner: owner, p_message_id: id, p_action: command, p_context: context, ...(preserveEdit ? { p_preserve_edit: true } : {}) }),
  };
}
