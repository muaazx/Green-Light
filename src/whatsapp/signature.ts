import { createHmac, timingSafeEqual } from 'node:crypto';

type SignatureResult = { ok: true } | {
  ok: false;
  reason: 'missing_header' | 'missing_secret' | 'hmac_mismatch';
};

/** Verify X-Hub-Signature-256 against the exact bytes sent by Meta. */
export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | null,
  appSecret: string,
): SignatureResult {
  if (!appSecret) return { ok: false, reason: 'missing_secret' };
  if (!header) return { ok: false, reason: 'missing_header' };
  const [algorithm, provided, extra] = header.split('=');
  if (algorithm !== 'sha256' || extra !== undefined || !provided || !/^[0-9a-f]{64}$/i.test(provided)) {
    return { ok: false, reason: 'hmac_mismatch' };
  }
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const actual = Buffer.from(provided, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'hmac_mismatch' };
  }
  return { ok: true };
}
