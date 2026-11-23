export interface IncomingEmail {
  id: string;
  threadId: string;
  internetMessageId?: string;
  receivedAt: string;
  sender: string;
  senderLabel?: string;
  subject: string;
  body: string;
  triageSummary?: string;
}

export type Category = 'quote' | 'urgent' | 'other';
export type Decision = 'approve' | 'edit' | 'reject';
export type OwnerEvent = { messageId: string } & (
  | { action: Decision; draftId: string; context: string }
  | { action: 'revision'; body: string; context: string | null }
);
export type OwnerEventResult = 'recorded' | 'ignored' | 'defer' | 'already_approved' | 'already_rejected';
export type DraftContent = { subject: string; body: string };
export type Draft = DraftContent & { id: string; version: number; recipient: string; summary?: string | null;
  senderLabel?: string | null; category?: Category | null };
export type DeliveryKind = 'draft_review' | 'email_reply' | 'urgent_sms' | 'edit_prompt' | 'owner_receipt';
export type DeliveryJob = { id: string; startedAt: string; threadId: string | null; internetMessageId: string | null } & (
  | { kind: 'urgent_sms'; draft: null; inquiry?: { sender: string; subject: string; body: string;
    senderLabel?: string | null; summary?: string | null; hasReview?: boolean } }
  | { kind: 'draft_review' | 'email_reply' | 'edit_prompt'; draft: Draft }
  | { kind: 'owner_receipt'; draft: Draft; receiptText: string }
);
export type EmailFailureReason = 'gmail_disconnected' | 'gmail_rejected' | 'invalid_email' | 'delivery_disabled';
export type DeliveryResult = { status: 'sent'; providerId: string }
  | { status: 'failed'; reason?: EmailFailureReason } | { status: 'unknown' };
export type ExpiredDelivery = { id: string; kind: DeliveryKind };

interface WorkflowProcedures {
  greenline_ingest: { args: { p_email: IncomingEmail; p_category: Category; p_draft: DraftContent | null }; result: boolean };
  greenline_owner_event: {
    args: { p_message_id: string; p_context: string | null; p_action: OwnerEvent['action']; p_draft: string | null; p_body: string | null };
    result: OwnerEventResult;
  };
  greenline_claim_delivery: { args: { p_include_receipts: boolean }; result: DeliveryJob | null };
  greenline_finish_delivery: {
    args: { p_id: string; p_status: DeliveryResult['status']; p_provider_id: string | null; p_failure_reason?: EmailFailureReason };
    result: boolean;
  };
  greenline_expire_deliveries: { args: Record<string, never>; result: ExpiredDelivery[] };
  greenline_email_edit_context: { args: { p_context: string | null }; result: { subject: string; body: string; context: string } | null };
}

export type WorkflowRpc = <Name extends keyof WorkflowProcedures>(
  procedure: Name, args: WorkflowProcedures[Name]['args'],
) => Promise<WorkflowProcedures[Name]['result']>;

export function workflowStore(rpc: WorkflowRpc) {
  return {
    ingest: (email: IncomingEmail, category: Category, draft: DraftContent | null) =>
      rpc('greenline_ingest', { p_email: email, p_category: category, p_draft: draft }),
    ownerEvent: (event: OwnerEvent) => rpc('greenline_owner_event', {
      p_message_id: event.messageId,
      p_context: event.context,
      p_action: event.action,
      p_draft: event.action === 'revision' ? null : event.draftId,
      p_body: event.action === 'revision' ? event.body : null,
    }),
    claimDelivery: () => rpc('greenline_claim_delivery', { p_include_receipts: true }),
    finishDelivery: (id: string, result: DeliveryResult) => rpc('greenline_finish_delivery', {
      p_id: id, p_status: result.status, p_provider_id: result.status === 'sent' ? result.providerId : null,
      ...(result.status === 'failed' && result.reason ? { p_failure_reason: result.reason } : {}),
    }),
    expireDeliveries: () => rpc('greenline_expire_deliveries', {}),
    emailEditContext: (context: string | null) => rpc('greenline_email_edit_context', { p_context: context }),
  };
}

export type WorkflowStore = ReturnType<typeof workflowStore>;
