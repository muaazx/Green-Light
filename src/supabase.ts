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
