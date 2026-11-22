begin;

alter table public.gmail_skipped_messages
    add column reason text not null default 'skipped_automated'
    check (reason in ('skipped_automated', 'skipped_non_client', 'skipped_classifier', 'skipped_outside_window'));
alter table public.incoming_emails add column triage_summary text;

create or replace function public.greenline_ingest(p_email jsonb, p_category text, p_draft jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
    incoming_id uuid;
    draft_id uuid;
begin
    insert into public.incoming_emails (
        gmail_message_id, gmail_thread_id, internet_message_id, sender, subject, body, category, received_at, triage_summary
    ) values (
        p_email->>'id', p_email->>'threadId', p_email->>'internetMessageId', p_email->>'sender',
        p_email->>'subject', p_email->>'body', p_category, (p_email->>'receivedAt')::timestamptz, nullif(left(p_email->>'triageSummary', 160), '')
    )
    on conflict (gmail_message_id) do nothing
    returning id into incoming_id;

    if incoming_id is null then return false; end if;

    if p_category = 'urgent' then
        insert into public.delivery_jobs (email_id, kind) values (incoming_id, 'urgent_sms');
    end if;

    -- A suspect sender can still trigger an urgent alert, with no reply recipient.
    if p_draft is not null and p_draft <> 'null'::jsonb then
        insert into public.draft_versions (email_id, version, recipient, subject, body)
        values (incoming_id, 1, p_email->>'sender', p_draft->>'subject', p_draft->>'body')
        returning id into draft_id;

        insert into public.delivery_jobs (email_id, draft_version_id, kind)
        values (incoming_id, draft_id, 'draft_review');
    end if;
    return true;
end;
$$;

create or replace function public.greenline_claim_delivery(p_include_receipts boolean) returns jsonb
language sql
set search_path = ''
as $$
    with next_job as (
        select id from public.delivery_jobs
        where status = 'pending' and (p_include_receipts or kind <> 'owner_receipt')
        order by case kind when 'urgent_sms' then 0 when 'owner_receipt' then 1 else 2 end, created_at, id
        limit 1 for update skip locked
    ), claimed as (
        update public.delivery_jobs j set status = 'sending', started_at = now()
        from next_job where j.id = next_job.id returning j.*
    )
    select jsonb_build_object(
        'id', j.id, 'kind', j.kind, 'receiptText', j.receipt_text, 'startedAt', j.started_at,
        'threadId', e.gmail_thread_id, 'internetMessageId', e.internet_message_id,
        'inquiry', case when j.kind = 'urgent_sms' then jsonb_build_object('sender', e.sender, 'subject', left(e.subject, 500), 'body', left(e.body, 6000)) end,
        'draft', case when d.id is not null then jsonb_build_object(
            'id', d.id, 'version', d.version, 'recipient', d.recipient, 'subject', d.subject, 'body', d.body, 'summary', e.triage_summary
        ) end
    )
    from claimed j join public.incoming_emails e on e.id = j.email_id
    left join public.draft_versions d on d.id = j.draft_version_id;
$$;

commit;
