import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureResult = { ok: true } | { ok: false; reason: string };
export type RawWebhookBody = string | Buffer;

/** Verify X-Hub-Signature-256 against the exact bytes sent by Meta. */
export function verifyWebhookSignature(
  rawBody: RawWebhookBody,
  header: string | null,
  appSecret: string,
): SignatureResult {
  if (!appSecret) return { ok: false, reason: 'META_APP_SECRET is not configured' };
  if (!header) return { ok: false, reason: 'missing X-Hub-Signature-256 header' };
  const [algorithm, provided, extra] = header.split('=');
  if (algorithm !== 'sha256' || extra !== undefined || !provided || !/^[0-9a-f]{64}$/i.test(provided)) {
    return { ok: false, reason: 'malformed signature header' };
  }
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const actual = Buffer.from(provided, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true };
}
