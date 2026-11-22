import { DeliveryRejected } from '../workflow/workflow.ts';
import type { ResolveRecipients } from '../recipients.ts';

const e164 = /^\+[1-9]\d{1,14}$/;
export type SmsDiagnostics = { httpStatus: number; twilioCode?: number };

export function loadTwilioConfig(env: NodeJS.ProcessEnv) {
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const from = env.TWILIO_FROM_NUMBER?.trim();
  const service = env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  const to = env.URGENT_ALERT_PHONE_NUMBER?.trim();
  if (!accountSid && !token && !from && !service) return;
  if (!accountSid || !/^AC[\da-f]{32}$/i.test(accountSid) || !token || (to && !e164.test(to)) ||
      (from && !e164.test(from)) || (service && !/^MG[\da-f]{32}$/i.test(service)) || (!from && !service)) {
    throw new Error('Configure valid Twilio credentials and a From number or Messaging Service SID. Use E.164 for any destination.');
  }
  return { accountSid, token, from, service, to };
}

export function createTwilioSender(config: NonNullable<ReturnType<typeof loadTwilioConfig>>, transport = fetch,
  resolve?: ResolveRecipients) {
  return async (text: string, _deliveryId: string, report?: (diagnostics: SmsDiagnostics) => void) => {
    const to = resolve ? (await resolve()).sms : config.to;
    if (!to) throw new DeliveryRejected('Urgent SMS recipient is disconnected');
    const body = new URLSearchParams({ To: to, Body: text });
    if (config.service) body.set('MessagingServiceSid', config.service);
    else body.set('From', config.from!);
    const response = await transport(`https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Basic ' + Buffer.from(`${config.accountSid}:${config.token}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || ['failed', 'undelivered'].includes(data?.status)) {
      const code = data?.code ?? data?.error_code;
      report?.({ httpStatus: response.status, twilioCode: Number.isInteger(code) ? code : undefined });
      if ((response.status >= 400 && response.status < 500 && response.status !== 408) || response.ok) {
        throw new DeliveryRejected('Twilio rejected the urgent SMS');
      }
      throw new Error('Twilio SMS outcome is unknown');
    }
    if (typeof data?.sid !== 'string' || !/^SM[\da-f]{32}$/i.test(data.sid)) throw new Error('Twilio did not return a valid message SID');
    return data.sid;
  };
}
