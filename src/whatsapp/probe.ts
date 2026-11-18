import { required, whatsappIds } from '../config.ts';
import { probeButtons } from './webhook.ts';

async function sendProbe() {
  const { phoneNumberId, ownerId } = whatsappIds(process.env);
  const version = required(process.env, 'META_GRAPH_VERSION');
  const token = required(process.env, 'WHATSAPP_ACCESS_TOKEN');
  if (!/^v\d+\.\d+$/.test(version)) throw new Error('Set META_GRAPH_VERSION to the version shown in Meta');

  const response = await fetch(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: ownerId,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: 'Greenline sandbox test. Tap a button to verify the connection.' },
        action: { buttons: probeButtons },
      },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const code: unknown = body?.error?.code;
    throw new Error(`Meta returned HTTP ${response.status}${typeof code === 'number' ? ` (code ${code})` : ''}`);
  }
  console.log('Meta accepted the probe. Tap a button and check the Greenline server log.');
}

try {
  await sendProbe();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'WhatsApp probe failed');
  process.exitCode = 1;
}
