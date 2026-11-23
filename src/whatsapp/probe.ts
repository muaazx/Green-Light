import { loadConfig, loadWhatsAppSendConfig } from '../config.ts';
import { recipientStore } from '../recipients.ts';
import { createWhatsAppSender } from './cloud.ts';
import { probeButtons } from './webhook.ts';
import { messageLanguage, messages } from '../messages.ts';

async function sendProbe() {
  const config = loadConfig();
  const sender = loadWhatsAppSendConfig(process.env);
  const resolve = config.supabase && recipientStore(config.supabase, {
    whatsapp: sender.ownerId ? '+' + sender.ownerId : undefined,
  }).resolve;
  const { sendReview } = createWhatsAppSender(sender, fetch, resolve);
  await sendReview({
    text: messages(messageLanguage(config.calendar.language)).sandboxProbe,
    buttons: probeButtons,
  });
  console.log('Meta accepted the probe. Tap a button and check the Quick Desk server log.');
}

try {
  await sendProbe();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'WhatsApp probe failed');
  process.exitCode = 1;
}
