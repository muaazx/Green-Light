import type { WhatsAppSendConfig } from '../config.ts';
import { DeliveryRejected, type ReviewCard } from '../workflow/workflow.ts';
import type { ResolveRecipients } from '../recipients.ts';

export function createWhatsAppSender(config: WhatsAppSendConfig, transport = fetch, resolve?: ResolveRecipients) {
  const url = `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`;

  async function sendMessage(message: object, expectedOwner?: string): Promise<string> {
    const to = resolve ? (await resolve()).whatsapp?.slice(1) : config.ownerId;
    if (!to || (expectedOwner && to !== expectedOwner)) throw new DeliveryRejected('WhatsApp recipient changed or disconnected');
    const response = await transport(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.accessToken}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        ...message,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const code: unknown = body?.error?.code;
      const summary = `Meta returned HTTP ${response.status}${typeof code === 'number' ? ` (code ${code})` : ''}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && typeof code === 'number') {
        throw new DeliveryRejected(summary);
      }
      throw new Error(summary);
    }

    const body = await response.json();
    const messageId: unknown = body?.messages?.[0]?.id;
    if (typeof messageId !== 'string' || !/^wamid\.[^\s]+$/u.test(messageId)) {
      throw new Error('Meta response did not include a WhatsApp message ID');
    }
    return messageId;
  }

  const sendText = (text: string, expectedOwner?: string) => sendMessage({ type: 'text', text: { body: text } }, expectedOwner);
  const sendCard = (card: ReviewCard, expectedOwner?: string) => sendMessage({
    type: 'interactive',
    interactive: { type: 'button', body: { text: card.text },
      action: { buttons: card.buttons.map(reply => ({ type: 'reply', reply })) } },
  }, expectedOwner);
  return {
    sendReview: (card: ReviewCard) => sendCard(card),
    sendEditPrompt: (text: string) => sendText(text),
    sendReceipt: (text: string) => sendText(text),
    sendCardToOwner: sendCard,
    sendTextToOwner: sendText,
  };
}
