import { loadWhatsAppSendConfig } from '../config.ts';
import { createWhatsAppSender } from './cloud.ts';
import { probeButtons } from './webhook.ts';

async function sendProbe() {
  const { sendReview } = createWhatsAppSender(loadWhatsAppSendConfig(process.env));
  await sendReview({
    text: 'Greenline sandbox test. Tap a button to verify the connection.',
    buttons: probeButtons,
  });
  console.log('Meta accepted the probe. Tap a button and check the Greenline server log.');
}

try {
  await sendProbe();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'WhatsApp probe failed');
  process.exitCode = 1;
}
