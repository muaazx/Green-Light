import { loadConfig, loadWhatsAppSendConfig } from '../config.ts';
import { recipientStore } from '../recipients.ts';
import { createWhatsAppSender } from './cloud.ts';
import { probeButtons } from './webhook.ts';

async function sendProbe() {
  const config = loadConfig();
  const sender = loadWhatsAppSendConfig(process.env);
  const resolve = config.supabase && recipientStore(config.supabase, {
    whatsapp: sender.ownerId ? '+' + sender.ownerId : undefined,
  }).resolve;
  const { sendReview } = createWhatsAppSender(sender, fetch, resolve);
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
