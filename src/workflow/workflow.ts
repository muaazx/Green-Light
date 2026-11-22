import { gmailRawMessage } from '../email/gmail-message.ts';
import type { SmsDiagnostics } from '../sms/twilio.ts';
import { DraftProviderError, stubDrafter, type DraftDiagnostic, type DraftingProvider } from '../llm/provider.ts';
import { deterministicDraftBody, prepareEmail } from './triage.ts';
import { isActionable, minimumConfidence, type GmailClassifier } from '../llm/gmail-intent.ts';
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
const urgentAlert = 'Urgent email may need immediate attention. Check the Greenline test inbox.';
function formatUrgentAlert(inquiry: NonNullable<Extract<DeliveryJob, { kind: 'urgent_sms' }>['inquiry']>) {
  const content = inquiry.subject + ' ' + inquiry.body;
  const reason = /gas leak|gas smell|fuite de gaz/i.test(content) ? 'Possible gas leak'
    : /leak|fuite|flood|inondation/i.test(content) ? 'Possible leak or flooding'
    : /breakdown|panne|broken|stopped working/i.test(content) ? 'Possible equipment breakdown'
    : 'Inquiry flagged for immediate attention';
  const concise = (value: string, max: number) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, max);
  return `Urgent inquiry. Customer: ${concise(inquiry.sender, 125)}. Reason: ${reason}. Subject: ${concise(inquiry.subject, 110) || '(no subject)'}.`;
}
export const testReviewThreadPrefix = 'greenline-review-test-';

function reviewCard(draft: Draft): ReviewCard {
  const summary = draft.summary ? `\nWhy flagged: ${draft.summary}` : '';
  const subject = Array.from(draft.subject);
  const shownSubject = subject.length > 90 ? subject.slice(0, 89).join('') + '…' : draft.subject;
  return {
    text: `Draft v${draft.version}\nTo: ${draft.recipient}\nSubject: ${shownSubject}${summary}\n\n${draft.body}`,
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
    recordSkip(id: string, reason: 'skipped_non_client' | 'skipped_classifier'): Promise<void>;
  },
) {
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
    return store.ingest(email, category, draft);
  }

  async function handleOwnerEvent(event: OwnerEvent): Promise<OwnerEventResult> {
    if (event.action !== 'revision') return store.ownerEvent(event);
    const body = event.body.trim();
    if (!body || body.length > 400 || /\u0000/u.test(body)) return 'ignored';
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
    const draft = prepared.draft && intent.is_client_or_actionable && intent.confidence >= minimumConfidence && intent.draft_reply
      ? { ...prepared.draft, body: intent.draft_reply } : null;
    if (!draft && !urgent) return skip('skipped_classifier');
    const category = urgent ? 'urgent' : prepared.category === 'quote' ? 'quote' : 'other';
    await store.ingest({ ...prepared.email, triageSummary: intent.summary }, category, draft);
    return true;
  }

  async function deliver(job: DeliveryJob, reportSms: (details: SmsDiagnostics) => void): Promise<string> {
    if (job.kind === 'owner_receipt') {
      if (!providers.sendReceipt) throw new DeliveryRejected('WhatsApp receipt provider is disabled');
      return providers.sendReceipt(job.receiptText, job.id);
    }
    if (job.kind === 'edit_prompt') {
      if (!providers.sendEditPrompt) throw new DeliveryRejected('WhatsApp edit prompt provider is disabled');
      return providers.sendEditPrompt(
        'Reply with your replacement draft text (max 400 characters). You can quote this prompt or the original draft card.',
        job.id,
      );
    }
    if (job.kind === 'urgent_sms') {
      if (!providers.sendUrgentSms) throw new DeliveryRejected('Urgent SMS provider is disabled');
      return providers.sendUrgentSms(job.inquiry ? formatUrgentAlert(job.inquiry) : urgentAlert, job.id, reportSms);
    }
    if (job.kind === 'draft_review') {
      if (!providers.sendReview) throw new DeliveryRejected('WhatsApp review provider is disabled');
      return providers.sendReview(reviewCard(job.draft), job.id);
    }
    if (job.threadId.startsWith(testReviewThreadPrefix) || !providers.sendReply || !providers.mailboxAddress) {
      throw new DeliveryRejected('Client email delivery is disabled for this job');
    }

    let raw: string;
    try {
      raw = gmailRawMessage(providers.mailboxAddress, {
        to: job.draft.recipient,
        subject: job.draft.subject,
        text: job.draft.body,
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
