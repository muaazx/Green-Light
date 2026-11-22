import { gmailRawMessage } from '../email/gmail-message.ts';
import type { SmsDiagnostics } from '../sms/twilio.ts';
import { DraftProviderError, stubDrafter, type DraftDiagnostic, type DraftingProvider } from '../llm/provider.ts';
import { deterministicDraftBody, prepareEmail } from './triage.ts';
import { isActionable, minimumConfidence, type GmailClassifier, type GmailReviser } from '../llm/gmail-intent.ts';
import { cleanEmailReply, displayName, messages, type MessageLanguage } from '../messages.ts';
import type {
  Decision, DeliveryJob, DeliveryKind, DeliveryResult, Draft, IncomingEmail,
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
  sendReview?(card: ReviewCard, deliveryId: string): Promise<string>;
  sendEditPrompt?(text: string, deliveryId: string): Promise<string>;
  sendReceipt?(text: string, deliveryId: string): Promise<string>;
  sendReply?(message: { threadId: string; raw: string; internetMessageId?: string }, deliveryId: string): Promise<string>;
  sendUrgentSms?(text: string, deliveryId: string, report?: (details: SmsDiagnostics) => void): Promise<string>;
}

export type WorkflowIssue =
  | { step: 'inbox' | 'ingest' | 'queue' }
  | { step: 'gmail_triage'; reason: 'skipped_non_client' | 'skipped_classifier' }
  | ({ step: 'drafting'; provider: DraftingProvider['name'] } & Partial<DraftDiagnostic>)
  | ({ step: 'delivery'; kind: DeliveryKind; id: string; status: 'failed' | 'unknown' } & Partial<SmsDiagnostics>);

// Use this only when the provider definitively did not accept the request.
export class DeliveryRejected extends Error {}

const actions: Decision[] = ['approve', 'edit', 'reject'];
function urgentReason(inquiry: NonNullable<Extract<DeliveryJob, { kind: 'urgent_sms' }>['inquiry']>, french: boolean) {
  const content = inquiry.subject + ' ' + inquiry.body;
  return inquiry.summary || (/gas leak|gas smell|fuite de gaz/i.test(content) ? (french ? 'Fuite de gaz possible' : 'Possible gas leak')
    : /leak|fuite|flood|inondation/i.test(content) ? (french ? 'Fuite ou inondation possible' : 'Possible leak or flooding')
    : /breakdown|panne|broken|stopped working/i.test(content) ? (french ? 'Panne possible' : 'Possible equipment breakdown')
    : inquiry.subject || (french ? 'Demande urgente' : 'Urgent customer inquiry')).replace(/[.!?]+$/, '');
}
export const testReviewThreadPrefix = 'greenline-review-test-';

function reviewCard(draft: Draft, copy: ReturnType<typeof messages>): ReviewCard {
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
  reportIssue: (issue: WorkflowIssue) => void = issue => console.error('Greenline workflow issue', issue),
  drafter: DraftingProvider = stubDrafter,
  gmailTriage?: {
    classify?: GmailClassifier;
    revise?: GmailReviser;
    recordSkip(id: string, reason: 'skipped_non_client' | 'skipped_classifier'): Promise<void>;
  },
  ownerLanguage: MessageLanguage = 'en',
) {
  const copy = messages(ownerLanguage);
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
      return providers.sendReceipt(copy.emailReceipt(job.receiptText, job.draft), job.id);
    }
    if (job.kind === 'edit_prompt') {
      if (!providers.sendEditPrompt) throw new DeliveryRejected('WhatsApp edit prompt provider is disabled');
      return providers.sendEditPrompt(
        gmailTriage?.revise ? copy.edit : copy.editExact,
        job.id,
      );
    }
    if (job.kind === 'urgent_sms') {
      if (!providers.sendUrgentSms) throw new DeliveryRejected('Urgent SMS provider is disabled');
      const inquiry = job.inquiry;
      return providers.sendUrgentSms(copy.urgentSms(inquiry ? displayName(inquiry.sender, inquiry.senderLabel) : 'Gmail',
        inquiry ? urgentReason(inquiry, ownerLanguage === 'fr') : ownerLanguage === 'fr' ? 'Un email urgent attend votre attention' : 'An urgent email needs your attention',
        inquiry?.hasReview === true), job.id, reportSms);
    }
    if (job.kind === 'draft_review') {
      if (!providers.sendReview) throw new DeliveryRejected('WhatsApp review provider is disabled');
      return providers.sendReview(reviewCard(job.draft, copy), job.id);
    }
    if (job.threadId.startsWith(testReviewThreadPrefix) || !providers.sendReply || !providers.mailboxAddress) {
      throw new DeliveryRejected('Client email delivery is disabled for this job');
    }

    let raw: string;
    try {
      raw = gmailRawMessage(providers.mailboxAddress, {
        to: job.draft.recipient,
        subject: job.draft.subject,
        text: cleanEmailReply(job.draft.body),
        headers: job.internetMessageId ? { 'In-Reply-To': job.internetMessageId, References: job.internetMessageId } : undefined,
      }, job.id, new Date(job.startedAt));
    } catch {
      throw new DeliveryRejected('Cannot format approved email');
    }
    return providers.sendReply({ threadId: job.threadId, raw, internetMessageId: job.internetMessageId ?? undefined }, job.id);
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
        result = { status: error instanceof DeliveryRejected ? 'failed' : 'unknown' };
      }

      const recorded = await store.finishDelivery(job.id, result);
      if (result.status !== 'sent' || !recorded) {
        reportIssue({ step: 'delivery', id: job.id, kind: job.kind, status: recorded && result.status === 'failed' ? 'failed' : 'unknown', ...smsDiagnostics });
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
