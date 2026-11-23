import type { UtilityNotice } from '../whatsapp/templates.ts';
import { bareEmail, gmailRawMessage } from '../email/gmail-message.ts';
import type { SmsDiagnostics } from '../sms/twilio.ts';
import { DraftProviderError, stubDrafter, type DraftDiagnostic, type DraftingProvider } from '../llm/provider.ts';
import { deterministicDraftBody, prepareEmail } from './triage.ts';
import { isActionable, minimumConfidence, type GmailClassifier, type GmailReviser } from '../llm/gmail-intent.ts';
import { cleanEmailReply, displayName, messages, type MessageLanguage } from '../messages.ts';
import type {
  Decision, DeliveryJob, DeliveryKind, DeliveryResult, Draft, EmailFailureReason, IncomingEmail,
  OwnerEvent, OwnerEventResult, WorkflowStore,
} from './store.ts';

export interface ReviewCard {
  text: string;
  buttons: { id: string; title: string }[];
}

export interface WorkflowProviders {
  // Keep returning a message until ingest resolves successfully. Do not mark it read here.
  readInbox?(): Promise<IncomingEmail[]>;
  markRead?(id: string): Promise<void>;
  mailboxAddress?: string;
  sendReview?(card: ReviewCard, deliveryId: string, notice?: UtilityNotice): Promise<string>;
  sendEditPrompt?(text: string, deliveryId: string): Promise<string>;
  sendReceipt?(text: string, deliveryId: string): Promise<string>;
  sendReply?(message: { threadId?: string; raw: string; internetMessageId?: string }, deliveryId: string): Promise<string>;
  demoRecipient?: string;
  sendUrgentWhatsApp?(text: string, notice: UtilityNotice): Promise<string>;
  sendUrgentSms?(text: string, deliveryId: string, report?: (details: SmsDiagnostics) => void): Promise<string>;
}

export type WorkflowIssue =
  | { step: 'inbox' | 'ingest' | 'queue' }
  | { step: 'gmail_triage'; reason: 'skipped_non_client' | 'skipped_classifier' }
  | ({ step: 'drafting'; provider: DraftingProvider['name'] } & Partial<DraftDiagnostic>)
  | ({ step: 'delivery'; kind: DeliveryKind; id: string; status: 'failed' | 'unknown'; reason?: EmailFailureReason } & Partial<SmsDiagnostics>);

// Use this only when the provider definitively did not accept the request.
export class DeliveryRejected extends Error {}

export class EmailDeliveryRejected extends DeliveryRejected {
  readonly reason: EmailFailureReason;

  constructor(reason: EmailFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

const actions: Decision[] = ['approve', 'edit', 'reject'];
function urgentReason(inquiry: NonNullable<Extract<DeliveryJob, { kind: 'urgent_sms' }>['inquiry']>, french: boolean) {
  const content = inquiry.subject + ' ' + inquiry.body;
  return inquiry.summary || (/gas leak|gas smell|fuite de gaz/i.test(content) ? (french ? 'Fuite de gaz possible' : 'Possible gas leak')
    : /leak|fuite|flood|inondation/i.test(content) ? (french ? 'Fuite ou inondation possible' : 'Possible leak or flooding')
    : /breakdown|panne|broken|stopped working/i.test(content) ? (french ? 'Panne possible' : 'Possible equipment breakdown')
    : inquiry.subject || (french ? 'Demande urgente' : 'Urgent customer inquiry')).replace(/[.!?]+$/, '');
}
export const testReviewThreadPrefix = 'greenline-review-test-';

function demoEmail(job: Pick<DeliveryJob, 'threadId'>) {
  return job.threadId?.startsWith(testReviewThreadPrefix) && /-(?:devis|urgence)$/.test(job.threadId);
}

export function reviewCard(draft: Draft, copy: ReturnType<typeof messages>): ReviewCard {
  return {
    text: copy.email(draft),
    buttons: actions.map(action => ({
      id: `greenline-draft:${draft.id}:${action}`,
      title: action[0].toUpperCase() + action.slice(1),
    })),
  };
}

export function createWorkflow(
  store: WorkflowStore,
  providers: WorkflowProviders,
  reportIssue: (issue: WorkflowIssue) => void = issue => console.error('Quick Desk workflow issue', issue),
  drafter: DraftingProvider = stubDrafter,
  gmailTriage?: {
    classify?: GmailClassifier;
    revise?: GmailReviser;
    recordSkip(id: string, reason: 'skipped_non_client' | 'skipped_classifier'): Promise<void>;
  },
  ownerLanguage: MessageLanguage = 'en',
) {
  const copy = messages(ownerLanguage);
  function deliveryRecipient(job: Pick<DeliveryJob, 'threadId'> & { draft: Draft }) {
    const recipient = bareEmail(job.draft.recipient);
    if ((demoEmail(job) || !job.threadId?.trim()) && recipient.endsWith('@example.test')) {
      return bareEmail(providers.demoRecipient || providers.mailboxAddress || '');
    }
    return job.draft.recipient;
  }
  async function ingest(input: IncomingEmail) {
    const prepared = prepareEmail(input);
    const { email, language } = prepared;
    let { category, draft } = prepared;
    if (draft && drafter.name !== 'stub') {
      try {
        const suggested = await drafter.draft({
          subject: email.subject, body: email.body,
          fallback: { category, language, body: draft.body },
        }, diagnostic => reportIssue({ step: 'drafting', provider: drafter.name, ...diagnostic }));
        if (category !== 'urgent' || suggested.category === 'urgent') {
          category = suggested.category;
          const body = language === 'fr' && suggested.language !== 'fr'
            ? deterministicDraftBody(language, category)
            : suggested.body;
          draft = { ...draft, body };
        }
      } catch (error) {
        const diagnostic = error instanceof DraftProviderError ? error.diagnostic : undefined;
        reportIssue({ step: 'drafting', provider: drafter.name, ...diagnostic });
      }
    }
    return store.ingest(email, category, draft ? { ...draft, body: cleanEmailReply(draft.body) } : null);
  }

  async function handleOwnerEvent(event: OwnerEvent): Promise<OwnerEventResult> {
    if (event.action !== 'revision') return store.ownerEvent(event);
    let body = cleanEmailReply(event.body);
    if (!body || body.length > 400 || /\u0000/u.test(body)) return 'ignored';
    if (gmailTriage?.revise && /^(?:(?:edit|modifier)\s*:|make (?:it|this)|shorten\b|mention\b|add\b|remove\b|rewrite\b|fais(?:es|tes)? (?:plus|moins)|raccourci|mentionne|ajoute|supprime|réécri)/iu.test(body)) {
      const target = await store.emailEditContext(event.context);
      if (!target) return 'ignored';
      try {
        body = cleanEmailReply(await gmailTriage.revise({ subject: target.subject, body: target.body, instruction: body }));
      } catch {
        // Let Meta retry an unrecorded revision instead of treating instructions as the email body.
        return 'defer';
      }
      if (!body || body.length > 400) return 'defer';
      return store.ownerEvent({ ...event, context: target.context, body });
    }
    return store.ownerEvent({ ...event, body });
  }

  async function ingestGmail(input: IncomingEmail, triage: NonNullable<typeof gmailTriage>) {
    const prepared = prepareEmail(input);
    const skip = async (reason: 'skipped_non_client' | 'skipped_classifier') => {
      await triage.recordSkip(input.id, reason);
      reportIssue({ step: 'gmail_triage', reason });
      return false;
    };
    if (!triage.classify) return skip('skipped_classifier');
    let intent;
    try {
      intent = await triage.classify({ subject: prepared.email.subject, body: prepared.email.body, replyLanguage: prepared.language });
    } catch {
      return skip('skipped_classifier');
    }
    if (!isActionable(intent)) return skip('skipped_non_client');
    const urgent = intent.category === 'urgent_emergency';
    const body = cleanEmailReply(intent.draft_reply);
    const draft = prepared.draft && intent.is_client_or_actionable && intent.confidence >= minimumConfidence && body
      ? { ...prepared.draft, body } : null;
    if (!draft && !urgent) return skip('skipped_classifier');
    const category = urgent ? 'urgent' : prepared.category === 'quote' ? 'quote' : 'other';
    await store.ingest({ ...prepared.email, triageSummary: intent.summary }, category, draft);
    return true;
  }

  async function deliver(job: DeliveryJob, reportSms: (details: SmsDiagnostics) => void): Promise<string> {
    if (job.kind === 'owner_receipt') {
      if (!providers.sendReceipt) throw new DeliveryRejected('WhatsApp receipt provider is disabled');
      const isDemoReply = demoEmail(job) || !job.threadId?.trim();
      let draft = job.draft;
      if (isDemoReply && job.receiptText.startsWith('Sent reply to ')) {
        draft = { ...draft, recipient: deliveryRecipient(job), senderLabel: null };
      }
      return providers.sendReceipt(copy.emailReceipt(job.receiptText, draft), job.id);
    }
    if (job.kind === 'edit_prompt') {
      if (!providers.sendEditPrompt) throw new DeliveryRejected('WhatsApp edit prompt provider is disabled');
      return providers.sendEditPrompt(
        gmailTriage?.revise ? copy.edit : copy.editExact,
        job.id,
      );
    }
    if (job.kind === 'urgent_sms') {
      const inquiry = job.inquiry;
      const french = ownerLanguage === 'fr';
      const sender = inquiry ? displayName(inquiry.sender, inquiry.senderLabel) : 'Gmail';
      const reason = inquiry ? urgentReason(inquiry, french) : french ? 'Un email urgent attend votre attention' : 'An urgent email needs your attention';
      const sms = providers.sendUrgentSms?.(copy.urgentSms(sender, reason, inquiry?.hasReview === true), job.id, reportSms);
      const notice = inquiry && !inquiry.hasReview && providers.sendUrgentWhatsApp?.(
        [reason, inquiry.sender, inquiry.subject].join('\n'), {
          kind: 'urgent', params: [sender, french ? 'Urgence' : 'Urgent', reason], inquiryJobId: job.id,
        });
      const [smsResult, whatsappResult] = await Promise.allSettled([sms, notice]);
      if (whatsappResult.status === 'rejected') console.warn('Quick Desk urgent WhatsApp alert could not be delivered');
      if (!sms) throw new DeliveryRejected('Urgent SMS provider is disabled');
      if (smsResult.status === 'rejected') throw smsResult.reason;
      return smsResult.value!;
    }
    if (job.kind === 'draft_review') {
      if (!providers.sendReview) throw new DeliveryRejected('WhatsApp review provider is disabled');
      const draft = job.draft;
      const urgent = draft.category === 'urgent';
      return providers.sendReview(reviewCard(draft, copy), job.id, {
        kind: urgent ? 'urgent' : 'email', draftId: draft.id,
        params: [displayName(draft.recipient, draft.senderLabel), urgent ? (ownerLanguage === 'fr' ? 'Urgence' : 'Urgent') : draft.subject,
          draft.summary || draft.subject],
      });
    }
    if ((job.threadId?.startsWith(testReviewThreadPrefix) && !demoEmail(job)) || !providers.sendReply || !providers.mailboxAddress) {
      throw new EmailDeliveryRejected('delivery_disabled');
    }

    const threadId = demoEmail(job) || !job.internetMessageId ? undefined : job.threadId?.trim() || undefined;
    const internetMessageId = threadId ? job.internetMessageId ?? undefined : undefined;
    let raw: string;
    try {
      raw = gmailRawMessage(providers.mailboxAddress, {
        to: deliveryRecipient(job),
        subject: job.draft.subject,
        text: cleanEmailReply(job.draft.body),
        headers: internetMessageId ? { 'In-Reply-To': internetMessageId, References: internetMessageId } : undefined,
      }, job.id, new Date(job.startedAt));
    } catch {
      throw new EmailDeliveryRejected('invalid_email');
    }
    return providers.sendReply({ threadId, raw, internetMessageId }, job.id);
  }

  async function drainQueue(limit = 50) {
    for (const job of await store.expireDeliveries()) {
      reportIssue({ step: 'delivery', ...job, status: 'unknown' });
    }
    for (let i = 0; i < limit; i++) {
      const job = await store.claimDelivery();
      if (!job) break;

      let result: DeliveryResult;
      let smsDiagnostics: SmsDiagnostics | undefined;
      try {
        const providerId = await deliver(job, details => { smsDiagnostics = details; });
        result = providerId?.trim() ? { status: 'sent', providerId } : { status: 'unknown' };
      } catch (error) {
        result = error instanceof DeliveryRejected
          ? { status: 'failed', reason: error instanceof EmailDeliveryRejected ? error.reason : undefined }
          : { status: 'unknown' };
      }

      const recorded = await store.finishDelivery(job.id, result);
      if (result.status !== 'sent' || !recorded) {
        reportIssue({ step: 'delivery', id: job.id, kind: job.kind, status: recorded && result.status === 'failed' ? 'failed' : 'unknown',
          ...(result.status === 'failed' && result.reason ? { reason: result.reason } : {}), ...smsDiagnostics });
      }
    }
  }

  async function pollInbox() {
    if (!providers.readInbox) return;
    let inbox: IncomingEmail[];
    try {
      inbox = await providers.readInbox();
    } catch {
      reportIssue({ step: 'inbox' });
      return;
    }
    for (const email of inbox) {
      try {
        if (gmailTriage) {
          if (await ingestGmail(email, gmailTriage)) await providers.markRead?.(email.id);
        } else {
          await ingest(email);
          await providers.markRead?.(email.id);
        }
      } catch {
        reportIssue({ step: 'ingest' });
      }
    }
  }

  let cycle: Promise<void> | undefined;
  function runCycle() {
    cycle ??= (async () => {
      await pollInbox();
      try {
        await drainQueue();
      } catch {
        reportIssue({ step: 'queue' });
      }
    })().finally(() => { cycle = undefined; });
    return cycle;
  }
  return { ingest, handleOwnerEvent, runCycle };
}
