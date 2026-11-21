begin;

alter table public.delivery_jobs
    add column receipt_key text unique,
    add column receipt_text text,
    drop constraint delivery_jobs_kind_check,
    drop constraint delivery_jobs_draft_check,
    add constraint delivery_jobs_kind_check
        check (kind in ('email_reply', 'urgent_sms', 'draft_review', 'edit_prompt', 'owner_receipt')),
    add constraint delivery_jobs_draft_check
        check ((kind <> 'urgent_sms') = (draft_version_id is not null)),
    add constraint delivery_jobs_receipt_check
        check ((kind = 'owner_receipt' and receipt_key is not null and receipt_text is not null)
            or (kind <> 'owner_receipt' and receipt_key is null and receipt_text is null));

create function public.greenline_queue_owner_receipt() returns trigger
language plpgsql
set search_path = ''
as $$
declare
    draft public.draft_versions%rowtype;
    receipt text;
    receipt_id text;
    draft_id uuid;
begin
    if tg_table_name = 'owner_decisions' then
        draft_id := new.draft_version_id;
        receipt_id := 'rejection:' || draft_id;
    else
        draft_id := new.draft_version_id;
        receipt_id := 'delivery:' || new.id;
    end if;

    select * into strict draft from public.draft_versions where id = draft_id;
    if tg_table_name = 'owner_decisions' then
        receipt := 'Draft discarded (' || draft.recipient || ' — ' || draft.subject || ').';
    elsif exists (
        select 1 from public.incoming_emails where id = draft.email_id
        and left(gmail_thread_id, length('greenline-review-test-')) = 'greenline-review-test-'
    ) then
        return new;
    elsif new.status = 'sent' then
        receipt := 'Sent reply to ' || draft.recipient || ' (' || draft.subject || ').';
    else
        receipt := 'Failed to send reply to ' || draft.recipient || ' (' || draft.subject || '). Check Render logs.';
    end if;

    insert into public.delivery_jobs (email_id, draft_version_id, kind, receipt_key, receipt_text)
    values (draft.email_id, draft.id, 'owner_receipt', receipt_id, receipt)
    on conflict (receipt_key) do nothing;
    return new;
end;
$$;

create trigger greenline_reply_receipt after update of status on public.delivery_jobs
for each row when (
    new.kind = 'email_reply' and new.status in ('sent', 'failed') and old.status is distinct from new.status
) execute function public.greenline_queue_owner_receipt();

create trigger greenline_rejection_receipt after insert on public.owner_decisions
for each row when (new.action = 'reject') execute function public.greenline_queue_owner_receipt();

revoke all on function public.greenline_queue_owner_receipt() from public, anon, authenticated;


create or replace function public.greenline_owner_event(
    p_message_id text, p_context text, p_action text, p_draft uuid, p_body text
) returns text
language plpgsql
set search_path = ''
as $$
declare
    review public.delivery_jobs%rowtype;
    draft public.draft_versions%rowtype;
    revision uuid;
    terminal_action text;
begin
    if p_action = 'revision' then
        -- Serialize duplicate webhook IDs even if a newer unquoted edit is active.
        perform pg_advisory_xact_lock(hashtextextended(p_message_id, 0));
        if exists (select 1 from public.owner_edits where whatsapp_message_id = p_message_id) then
            return 'ignored';
        end if;
    end if;

    if p_action = 'revision' and p_context is null then
        -- With no quote, target the most recent edit and never fall back to an older one.
        select jobs.* into review
        from public.owner_decisions decision
        join public.delivery_jobs jobs on jobs.draft_version_id = decision.draft_version_id
        where decision.action = 'edit' and jobs.kind = 'draft_review'
        order by decision.created_at desc, decision.draft_version_id desc
        limit 1;
    elsif p_action = 'revision' then
        select * into review from public.delivery_jobs
            where kind in ('draft_review', 'edit_prompt') and provider_message_id = p_context;
        -- A quoted prompt can arrive before the worker commits its provider ID.
        if not found and exists (
            select 1 from public.delivery_jobs where kind = 'edit_prompt' and status = 'sending'
        ) then return 'defer'; end if;
    else
        select * into review from public.delivery_jobs
            where kind = 'draft_review' and draft_version_id = p_draft;
    end if;

    if review.id is null then return 'ignored'; end if;
    if review.status in ('pending', 'sending') then return 'defer'; end if;
    if review.status <> 'sent'
        or (p_context is not null and review.provider_message_id is distinct from p_context)
        or (p_action is distinct from 'revision' and p_context is null)
    then return 'ignored'; end if;

    select * into draft from public.draft_versions where id = review.draft_version_id;
    perform id from public.incoming_emails where id = draft.email_id for update;

    if p_action in ('approve', 'edit', 'reject') then
        select action into terminal_action from public.owner_decisions
            where draft_version_id = draft.id and action in ('approve', 'reject');
        if found then
            if exists (select 1 from public.owner_decisions where whatsapp_message_id = p_message_id) then
                return 'ignored';
            end if;
            insert into public.delivery_jobs (email_id, draft_version_id, kind, receipt_key, receipt_text)
            values (draft.email_id, draft.id, 'owner_receipt', 'tap:' || p_message_id,
                case terminal_action when 'approve' then 'This draft was already approved.'
                  else 'This draft was already rejected.' end)
            on conflict (receipt_key) do nothing;
            if not found then return 'ignored'; end if;
            return case terminal_action when 'approve' then 'already_approved' else 'already_rejected' end;
        end if;
    end if;

    if exists (select 1 from public.draft_versions where email_id = draft.email_id and version > draft.version) then
        return 'ignored';
    end if;

    if p_action = 'revision' then
        if not exists (select 1 from public.owner_decisions where draft_version_id = draft.id and action = 'edit')
            or p_body is null or char_length(p_body) not between 1 and 400
        then return 'ignored'; end if;

        insert into public.draft_versions (email_id, version, recipient, subject, body)
        values (draft.email_id, draft.version + 1, draft.recipient, draft.subject, p_body)
        returning id into revision;
        insert into public.owner_edits (original_draft_id, revision_id, whatsapp_message_id)
        values (draft.id, revision, p_message_id);
        insert into public.delivery_jobs (email_id, draft_version_id, kind)
        values (draft.email_id, revision, 'draft_review');
        return 'recorded';
    end if;

    if p_action is null or p_action not in ('approve', 'edit', 'reject') then return 'ignored'; end if;
    insert into public.owner_decisions (draft_version_id, whatsapp_message_id, action)
    values (draft.id, p_message_id, p_action) on conflict do nothing;
    if not found then return 'ignored'; end if;

    if p_action = 'approve' then
        insert into public.delivery_jobs (email_id, draft_version_id, kind)
        values (draft.email_id, draft.id, 'email_reply');
    elsif p_action = 'edit' then
        insert into public.delivery_jobs (email_id, draft_version_id, kind)
        values (draft.email_id, draft.id, 'edit_prompt');
    end if;
    return 'recorded';
end;
$$;

create function public.greenline_claim_delivery(p_include_receipts boolean) returns jsonb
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
        'draft', case when d.id is not null then jsonb_build_object(
            'id', d.id, 'version', d.version, 'recipient', d.recipient, 'subject', d.subject, 'body', d.body
        ) end
    )
    from claimed j join public.incoming_emails e on e.id = j.email_id
    left join public.draft_versions d on d.id = j.draft_version_id;
$$;

revoke all on function public.greenline_claim_delivery(boolean) from public, anon, authenticated;
grant execute on function public.greenline_claim_delivery(boolean) to service_role;

-- Pre-upgrade workers keep their old RPC and never claim receipt jobs.
create or replace function public.greenline_claim_delivery() returns jsonb
language sql
set search_path = ''
as $$
    select public.greenline_claim_delivery(false);
$$;

commit;
