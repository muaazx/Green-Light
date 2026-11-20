import { bareEmail } from '../email/gmail-message.ts';
import type { Category, DraftContent, IncomingEmail } from './store.ts';

const urgent = /\b(?:urgent|emergency|asap|flood(?:ing|ed)?|(?:burst|broken|leaking) pipes?|(?:water|gas) leak(?:ing|age)?|leak(?:ing|age)?|breakdown|(?:boiler|heating|equipment) (?:has )?(?:failed|broken|down|stopped working)|fuite(?: d['’]eau)?|inondation|panne|urgence)\b/iu;
const quote = /\b(?:quot(?:e|ation)|estimat(?:e|ion)|pricing|price|devis|tarif)\b/iu;

const drafts: Record<Category, string> = {
  quote: 'Thanks for asking for a quote. Could you share the work you need, the location, and your preferred timing so we can review it?',
  urgent: 'Thanks for flagging this. Could you share the location, the best number to reach you on, and any details that would help us assess the request?',
  other: 'Thanks for your email. I’ll review your message and get back to you.',
};

export function prepareEmail(email: IncomingEmail): {
  email: IncomingEmail; category: Category; draft: DraftContent | null;
} {
  if (!email.id.trim() || !email.threadId.trim() || !Number.isFinite(Date.parse(email.receivedAt))) {
    throw new Error('Invalid incoming email metadata');
  }
  const subject = email.subject.trim();
  const content = `${subject}\n${email.body}`;
  const category = urgent.test(content) ? 'urgent' : quote.test(content) ? 'quote' : 'other';
  const sanitizedSubject = subject.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  const replySubject = /^re:\s/i.test(sanitizedSubject) ? sanitizedSubject : `Re: ${sanitizedSubject || '(no subject)'}`;
  const messageId = email.internetMessageId?.trim();
  const normalized = {
    ...email, sender: email.sender.trim(),
    internetMessageId: messageId && /^<[^<>\s\u0000-\u001f\u007f]{1,498}>$/u.test(messageId) ? messageId : undefined,
  };
  try {
    normalized.sender = bareEmail(email.sender);
  } catch {
    return { email: normalized, category, draft: null };
  }
  return {
    email: normalized, category,
    draft: { subject: Array.from(replySubject).slice(0, 150).join(''), body: drafts[category] },
  };
}
