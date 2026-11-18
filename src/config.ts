export interface WhatsAppWebhookConfig {
  appSecret: string;
  verifyToken: string;
  phoneNumberId: string;
  ownerId: string;
}

export function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export function whatsappIds(env: NodeJS.ProcessEnv) {
  const phoneNumberId = required(env, 'WHATSAPP_PHONE_NUMBER_ID');
  const ownerId = required(env, 'WHATSAPP_OWNER_ID');
  if (!/^\d+$/.test(phoneNumberId) || !/^[1-9]\d{6,14}$/.test(ownerId)) {
    throw new Error('Use a numeric WhatsApp phone number ID and an international owner number without a plus sign');
  }
  return { phoneNumberId, ownerId };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }

  const url = env.SUPABASE_URL?.trim();
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();
  if (Boolean(url) !== Boolean(secretKey)) {
    throw new Error('Configure SUPABASE_URL and SUPABASE_SECRET_KEY together');
  }
  if (url && !/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/i.test(url)) {
    throw new Error('SUPABASE_URL must be the HTTPS URL of the Greenline Supabase project');
  }
  if (secretKey && !secretKey.startsWith('sb_secret_')) {
    throw new Error('SUPABASE_SECRET_KEY must be a Supabase server secret key');
  }

  const hasWhatsApp = [
    env.META_APP_SECRET, env.META_WEBHOOK_VERIFY_TOKEN,
    env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_OWNER_ID,
  ].some(value => value?.trim());

  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port,
    supabase: url && secretKey ? { url, secretKey } : undefined,
    whatsapp: hasWhatsApp ? {
      appSecret: required(env, 'META_APP_SECRET'),
      verifyToken: required(env, 'META_WEBHOOK_VERIFY_TOKEN'),
      ...whatsappIds(env),
    } : undefined,
  };
}
