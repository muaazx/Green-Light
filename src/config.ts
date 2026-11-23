import { loadGeminiConfig, loadLlmConfig } from './llm/provider.ts';
import { loadTwilioConfig } from './sms/twilio.ts';
import { loadCalendarConfig } from './calendar.ts';
import { utilityTemplateNames } from './whatsapp/templates.ts';
import { normalizePhone } from './recipients.ts';

export interface WhatsAppWebhookConfig {
  appSecret: string;
  verifyToken: string;
  phoneNumberId: string;
  ownerId?: string;
}

export interface WhatsAppSendConfig {
  phoneNumberId: string;
  ownerId?: string;
  accessToken: string;
  graphVersion: string;
  templateLanguage?: string;
  templates?: Partial<Record<keyof typeof utilityTemplateNames, string>>;
}

export function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export function whatsappIds(env: NodeJS.ProcessEnv) {
  const phoneNumberId = required(env, 'WHATSAPP_PHONE_NUMBER_ID');
  const suppliedOwner = env.WHATSAPP_OWNER_ID?.trim() || env.ALLOWED_SENDER_PHONE?.trim();
  const ownerId = suppliedOwner?.replace(/^\+/, '');
  if (!/^\d+$/.test(phoneNumberId) || (ownerId && !/^[1-9]\d{6,14}$/.test(ownerId))) {
    throw new Error('Use a numeric WhatsApp phone number ID and an international owner number without a plus sign');
  }
  return { phoneNumberId, ownerId };
}

export function loadWhatsAppSendConfig(env: NodeJS.ProcessEnv): WhatsAppSendConfig {
  const graphVersion = env.META_GRAPH_VERSION?.trim() || 'v23.0';
  if (!/^v\d+\.\d+$/.test(graphVersion)) throw new Error('META_GRAPH_VERSION must look like v23.0');
  const templates = Object.fromEntries(Object.keys(utilityTemplateNames).map(kind =>
    [kind, env['WHATSAPP_TEMPLATE_' + kind.toUpperCase()]?.trim() || undefined]));
  return { ...whatsappIds(env), graphVersion, templates, templateLanguage: env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() || 'fr', accessToken: required(env, 'WHATSAPP_ACCESS_TOKEN') };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }

  const url = env.SUPABASE_URL?.trim();
  const secretKey = env.SUPABASE_SECRET_KEY?.trim() || env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (Boolean(url) !== Boolean(secretKey)) {
    throw new Error('Configure SUPABASE_URL and SUPABASE_SECRET_KEY together');
  }
  if (url && !/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/i.test(url)) {
    throw new Error('SUPABASE_URL must be the HTTPS URL of the Quick Desk Supabase project');
  }
  if (secretKey && !secretKey.startsWith('sb_secret_')) {
    throw new Error('SUPABASE_SECRET_KEY must be a Supabase server secret key');
  }

  const appSecret = env.META_APP_SECRET?.trim() || env.WHATSAPP_APP_SECRET?.trim();
  const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim() || env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  const whatsapp = appSecret && verifyToken && env.WHATSAPP_PHONE_NUMBER_ID?.trim()
    ? { appSecret, verifyToken, ...whatsappIds(env) }
    : undefined;
  const gmail = env.GOOGLE_CLIENT_ID?.trim() ? {
    clientId: required(env, 'GOOGLE_CLIENT_ID'),
    clientSecret: required(env, 'GOOGLE_CLIENT_SECRET'),
    redirectUri: required(env, 'GOOGLE_REDIRECT_URI'),
    ownerPassword: required(env, 'GMAIL_OWNER_PASSWORD'),
    email: required(env, 'GMAIL_ACCOUNT_EMAIL').toLowerCase(),
  } : undefined;
  if (gmail) {
    const callback = new URL(gmail.redirectUri);
    if ((callback.protocol !== 'https:' && !(callback.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(callback.hostname))) ||
        callback.pathname !== '/oauth/google/callback' || callback.username || callback.password || callback.search || callback.hash) {
      throw new Error('Invalid GOOGLE_REDIRECT_URI');
    }
  }
  const appBaseUrl = env.APP_BASE_URL?.trim();
  const linkedin = env.LINKEDIN_CLIENT_ID?.trim() || env.LINKEDIN_CLIENT_SECRET?.trim() ? {
    clientId: required(env, 'LINKEDIN_CLIENT_ID'),
    clientSecret: required(env, 'LINKEDIN_CLIENT_SECRET'),
    redirectUri: env.LINKEDIN_REDIRECT_URI?.trim() || new URL('/oauth/linkedin/callback',
      appBaseUrl || gmail?.redirectUri || required(env, 'APP_BASE_URL')).href,
    secureStateCookie: appBaseUrl?.startsWith('https://') === true,
    apiVersion: env.LINKEDIN_API_VERSION?.trim() || '202609',
    ffmpeg: env.LINKEDIN_FFMPEG_PATH?.trim(),
  } : undefined;
  if (linkedin) {
    const callback = new URL(linkedin.redirectUri);
    const local = callback.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(callback.hostname);
    if ((!local && callback.protocol !== 'https:') || callback.pathname !== '/oauth/linkedin/callback' ||
        callback.username || callback.password || callback.search || callback.hash) throw new Error('Invalid LINKEDIN_REDIRECT_URI');
    if (!/^20\d{2}(?:0[1-9]|1[0-2])$/.test(linkedin.apiVersion)) throw new Error('Invalid LINKEDIN_API_VERSION');
  }

  return {
    host: env.HOST?.trim() || '127.0.0.1',
    legal: {
      entity: env.LEGAL_ENTITY_NAME?.trim() || 'Quick Desk',
      email: env.LEGAL_CONTACT_EMAIL?.trim(),
      address: env.LEGAL_ENTITY_ADDRESS?.trim() || 'France',
      siret: env.LEGAL_SIRET?.trim(),
      director: env.LEGAL_PUBLICATION_DIRECTOR?.trim(),
      phone: env.LEGAL_CONTACT_PHONE?.trim(),
    },
    port,
    gmail,
    demoRecipientEmail: env.DEMO_RECIPIENT_EMAIL?.trim(),
    appBaseUrl,
    assistantGemini: loadGeminiConfig(env),
    gmailGemini: gmail ? loadGeminiConfig(env) : undefined,
    linkedin,
    linkedinGemini: linkedin ? loadGeminiConfig(env) : undefined,
    calendar: loadCalendarConfig(env),
    adminPassword: env.GMAIL_OWNER_PASSWORD?.trim(),
    secureDashboardCookie: env.NODE_ENV === 'production' || env.RENDER === 'true' ||
      gmail?.redirectUri.startsWith('https:') === true || linkedin?.redirectUri.startsWith('https:') === true,
    twilio: loadTwilioConfig(env),
    llm: loadLlmConfig(env),
    supabase: url && secretKey ? { url, secretKey } : undefined,
    whatsapp,
    whatsappDisplayPhone: normalizePhone(env.WHATSAPP_DISPLAY_PHONE),
    whatsappSend: whatsapp && env.WHATSAPP_ACCESS_TOKEN?.trim() ? loadWhatsAppSendConfig(env) : undefined,
  };
}
