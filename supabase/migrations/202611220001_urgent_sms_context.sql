begin;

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
            'id', d.id, 'version', d.version, 'recipient', d.recipient, 'subject', d.subject, 'body', d.body
        ) end
    )
    from claimed j join public.incoming_emails e on e.id = j.email_id
    left join public.draft_versions d on d.id = j.draft_version_id;
$$;

commit;
