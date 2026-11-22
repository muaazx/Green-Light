import { bareEmail } from '../email/gmail-message.ts';
import type { DraftLanguage } from '../llm/provider.ts';
import type { Category, DraftContent, IncomingEmail } from './store.ts';
import { compact } from '../messages.ts';

const urgent = /\b(?:urgent|emergency|asap|flood(?:ing|ed)?|(?:burst|broken|leaking) pipes?|(?:water|gas) leak(?:ing|age)?|leak(?:ing|age)?|breakdown|(?:boiler|heating|equipment) (?:has )?(?:failed|broken|down|stopped working)|fuite(?: d['’]eau)?|inondation|panne|urgence)\b/iu;
const quote = /\b(?:quot(?:e|ation)|estimat(?:e|ion)|pricing|price|devis|tarif)\b/iu;

const french = /[àâçéèêëîïôùûüœ]|\b(?:bonjour|bonsoir|merci|devis|fuite|panne|chauffage|plomberie|robinet|chaudière|pourriez|voudrais|cordialement|nous avons|je vous)\b/iu;
const drafts: Record<DraftLanguage, Record<Category, string>> = {
  en: {
    quote: 'Thanks for asking for a quote. Could you share the work you need, the location, and your preferred timing so we can review it?',
    urgent: 'Thanks for flagging this. Could you share the location, the best number to reach you on, and any details that would help us assess the request?',
    other: 'Thanks for your email. I’ll review your message and get back to you.',
  },
  fr: {
    quote: 'Merci pour votre demande de devis. Pourriez-vous préciser les travaux souhaités, le lieu et vos disponibilités ?',
    urgent: 'Merci de nous avoir signalé ce problème. Pourriez-vous préciser le lieu, la nature du problème et le numéro où vous joindre ?',
    other: 'Merci pour votre message. Nous allons examiner votre demande et reviendrons vers vous.',
  },
};

export function deterministicDraftBody(language: DraftLanguage, category: Category): string {
  return drafts[language][category];
}

export function prepareEmail(email: IncomingEmail): {
  email: IncomingEmail; category: Category; language: DraftLanguage; draft: DraftContent | null;
} {
  if (!email.id.trim() || !email.threadId.trim() || !Number.isFinite(Date.parse(email.receivedAt))) {
    throw new Error('Invalid incoming email metadata');
  }
  const subject = email.subject.trim();
  const content = `${subject}\n${email.body}`;
  const category = urgent.test(content) ? 'urgent' : quote.test(content) ? 'quote' : 'other';
  const language = french.test(content) ? 'fr' : 'en';
  const sanitizedSubject = subject.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  const noSubject = language === 'fr' ? '(sans objet)' : '(no subject)';
  const replySubject = /^re:\s/i.test(sanitizedSubject) ? sanitizedSubject : `Re: ${sanitizedSubject || noSubject}`;
  const messageId = email.internetMessageId?.trim();
  const normalized = {
    ...email, sender: email.sender.trim(),
    internetMessageId: messageId && /^<[^<>\s\u0000-\u001f\u007f]{1,498}>$/u.test(messageId) ? messageId : undefined,
  };
  try {
    normalized.sender = bareEmail(email.sender);
    const label = email.sender.match(/^([^<>]+)\s*<[^<>]+>\s*$/)?.[1]?.trim().replace(/^"|"$/g, '');
    if (label) normalized.senderLabel = compact(label);
  } catch {
    return { email: normalized, category, language, draft: null };
  }
  return {
    email: normalized, category, language,
    draft: { subject: Array.from(replySubject).slice(0, 150).join(''), body: deterministicDraftBody(language, category) },
  };
}
