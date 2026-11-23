import type { WhatsAppSendConfig } from '../config.ts';
import { DeliveryRejected, type ReviewCard } from '../workflow/workflow.ts';
import type { ResolveRecipients } from '../recipients.ts';

import { sanitizeTemplateParameter, utilityTemplateNames, type UtilityNotice, type whatsappWindowStore } from './templates.ts';

class MetaRejected extends DeliveryRejected {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

export function createWhatsAppSender(config: WhatsAppSendConfig, transport = fetch, resolve?: ResolveRecipients,
  window?: Pick<ReturnType<typeof whatsappWindowStore>, 'read' | 'expire' | 'link'>) {
  const endpoint = (version: string) => `https://graph.facebook.com/${version}/${config.phoneNumberId}/messages`;

  async function sendMessage(message: object, expectedOwner?: string, version = config.graphVersion): Promise<string> {
    const to = resolve ? (await resolve()).whatsapp?.slice(1) : config.ownerId;
    if (!to || (expectedOwner && to !== expectedOwner)) throw new DeliveryRejected('WhatsApp recipient changed or disconnected');
    const response = await transport(endpoint(version), {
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
        throw new MetaRejected(summary, code);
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

  function sendWhatsAppTemplate({ to, templateName, languageCode = 'fr', bodyParams }: {
    to: string; templateName: string; languageCode?: string; bodyParams: string[];
  }) {
    return sendMessage({
      type: 'template',
      template: { name: templateName, language: { code: languageCode }, components: [{ type: 'body',
        parameters: bodyParams.map(value => ({ type: 'text', text: sanitizeTemplateParameter(value) })) }] },
    }, to, 'v21.0');
  }

  async function sendWithUtility(rich: (owner?: string) => Promise<string>, notice?: UtilityNotice, expectedOwner?: string) {
    if (!notice || !window) return rich(expectedOwner);
    const owner = resolve ? (await resolve()).whatsapp?.slice(1) : config.ownerId;
    if (!owner || (expectedOwner && owner !== expectedOwner)) throw new DeliveryRejected('WhatsApp recipient changed or disconnected');
    const at = await window.read(owner);
    if (at && Date.parse(at) > Date.now() - (23 * 60 + 50) * 60_000) {
      try { return await rich(owner); }
      catch (error) {
        if (!(error instanceof MetaRejected) || error.code !== 131047) throw error;
        await window.expire(owner, at);
      }
    }
    const id = await sendWhatsAppTemplate({ to: owner, templateName: config.templates?.[notice.kind] ?? utilityTemplateNames[notice.kind],
      languageCode: config.templateLanguage, bodyParams: notice.params });
    if (notice.draftId || notice.inquiryJobId) await window.link(owner, id, notice);
    return id;
  }

  const sendText = (text: string, expectedOwner?: string) => sendMessage({ type: 'text', text: { body: text } }, expectedOwner);
  const sendCard = (card: ReviewCard, expectedOwner?: string) => sendMessage({
    type: 'interactive',
    interactive: { type: 'button', body: { text: card.text },
      action: { buttons: card.buttons.map(reply => ({ type: 'reply', reply })) } },
  }, expectedOwner);
  return {
    sendWhatsAppTemplate,
    sendReview: (card: ReviewCard, _id?: string, notice?: UtilityNotice) => sendWithUtility(owner => sendCard(card, owner), notice),
    sendUtility: (text: string, notice?: UtilityNotice, expectedOwner?: string) => sendWithUtility(owner => sendText(text, owner), notice, expectedOwner),
    sendPendingCard: (card: ReviewCard, owner: string, notice: UtilityNotice, preview?: string) =>
      sendWithUtility(async recipient => {
        if (preview) await sendText(preview, recipient);
        return sendCard(card, recipient);
      }, notice, owner),
    sendEditPrompt: (text: string) => sendText(text),
    sendReceipt: (text: string) => sendText(text),
    sendCardToOwner: sendCard,
    sendTextToOwner: sendText,
  };
}
