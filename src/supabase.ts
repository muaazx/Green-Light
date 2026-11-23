import type { WorkflowRpc } from './workflow/store.ts';

export interface SupabaseConfig {
  url: string;
  secretKey: string;
}

export async function supabaseReady(config: SupabaseConfig, transport = fetch): Promise<boolean> {
  const url = new URL('/rest/v1/incoming_emails', config.url);
  url.searchParams.set('select', 'id');
  url.searchParams.set('limit', '1');

  try {
    const response = await transport(url, {
      method: 'HEAD',
      headers: { apikey: config.secretKey },
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function supabaseWorkflowRpc(config: SupabaseConfig, transport = fetch): WorkflowRpc {
  return async (procedure, args) => {
    const response = await transport(new URL(`/rest/v1/rpc/${procedure}`, config.url), {
      method: 'POST',
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      redirect: 'error',
      signal: AbortSignal.timeout(procedure === 'greenline_owner_event' ? 3000 : 8000),
    });
    if (!response.ok) throw new Error(`Quick Desk database operation failed (${procedure}, ${response.status})`);
    return response.json();
  };
}
