begin;

alter table public.delivery_jobs
    drop constraint delivery_jobs_kind_check,
    drop constraint delivery_jobs_check,
    drop constraint delivery_jobs_email_id_kind_key,
    add column started_at timestamptz,
    add column finished_at timestamptz,
    add constraint delivery_jobs_kind_check
        check (kind in ('email_reply', 'urgent_sms', 'draft_review')),
    add constraint delivery_jobs_draft_check
        check ((kind in ('email_reply', 'draft_review')) = (draft_version_id is not null));

create unique index delivery_jobs_once_per_email
    on public.delivery_jobs(email_id, kind) where kind <> 'draft_review';
create unique index delivery_jobs_once_per_review
    on public.delivery_jobs(draft_version_id) where kind = 'draft_review';
create unique index delivery_jobs_review_message
    on public.delivery_jobs(provider_message_id) where kind = 'draft_review';
create index delivery_jobs_pending
    on public.delivery_jobs(created_at, id) where status = 'pending';

create table public.owner_edits (
    original_draft_id uuid primary key references public.owner_decisions(draft_version_id),
    revision_id uuid not null unique references public.draft_versions(id),
    whatsapp_message_id text not null unique,
    created_at timestamptz not null default now()
);

alter table public.owner_edits enable row level security;
revoke all on public.owner_edits from public, anon, authenticated, service_role;
grant select, insert on public.owner_edits to service_role;

-- Intake, the first draft and the outbound jobs commit together.
create function public.greenline_ingest(p_email jsonb, p_category text, p_draft jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
    incoming_id uuid;
    draft_id uuid;
begin
    insert into public.incoming_emails (
        gmail_message_id, gmail_thread_id, internet_message_id, sender, subject, body, category, received_at
    ) values (
        p_email->>'id', p_email->>'threadId', p_email->>'internetMessageId', p_email->>'sender',
        p_email->>'subject', p_email->>'body', p_category, (p_email->>'receivedAt')::timestamptz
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

-- Serialize decisions and edits for all versions of the same message.
create function public.greenline_owner_event(
    p_message_id text, p_context text, p_action text, p_draft uuid, p_body text
) returns text
language plpgsql
set search_path = ''
as $$
declare
    review public.delivery_jobs%rowtype;
    draft public.draft_versions%rowtype;
    revision uuid;
begin
    if p_action = 'revision' then
        select * into review from public.delivery_jobs
            where kind = 'draft_review' and provider_message_id = p_context;
    else
        select * into review from public.delivery_jobs
            where kind = 'draft_review' and draft_version_id = p_draft;
    end if;

    if not found then return 'ignored'; end if;
    if review.status in ('pending', 'sending') then return 'defer'; end if;
    if review.status <> 'sent' or review.provider_message_id is distinct from p_context then
        return 'ignored';
    end if;

    select * into draft from public.draft_versions where id = review.draft_version_id;
    perform id from public.incoming_emails where id = draft.email_id for update;

    if exists (select 1 from public.draft_versions where email_id = draft.email_id and version > draft.version) then
        return 'ignored';
    end if;

    if p_action = 'revision' then
        if not exists (select 1 from public.owner_decisions where draft_version_id = draft.id and action = 'edit')
            or p_body is null or char_length(p_body) not between 1 and 400
            or exists (select 1 from public.owner_edits where whatsapp_message_id = p_message_id)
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
    end if;
    return 'recorded';
end;
$$;

create function public.greenline_claim_delivery() returns jsonb
language sql
set search_path = ''
as $$
    with next_job as (
        select id from public.delivery_jobs
        where status = 'pending'
        order by case kind when 'urgent_sms' then 0 else 1 end, created_at, id
        limit 1 for update skip locked
    ), claimed as (
        update public.delivery_jobs j set status = 'sending', started_at = now()
        from next_job where j.id = next_job.id returning j.*
    )
    select jsonb_build_object(
        'id', j.id, 'kind', j.kind, 'startedAt', j.started_at,
        'threadId', e.gmail_thread_id, 'internetMessageId', e.internet_message_id,
        'draft', case when d.id is not null then jsonb_build_object(
            'id', d.id, 'version', d.version, 'recipient', d.recipient, 'subject', d.subject, 'body', d.body
        ) end
    )
    from claimed j join public.incoming_emails e on e.id = j.email_id
    left join public.draft_versions d on d.id = j.draft_version_id;
$$;

create function public.greenline_finish_delivery(p_id uuid, p_status text, p_provider_id text)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
    if p_status not in ('sent', 'failed', 'unknown') or p_status is null
        or ((p_status = 'sent') <> (nullif(p_provider_id, '') is not null))
    then raise exception 'invalid delivery result'; end if;

    update public.delivery_jobs
        set status = p_status, provider_message_id = p_provider_id, finished_at = now()
        where id = p_id and status = 'sending';
    return found;
end;
$$;

-- An interrupted send may already have reached its provider. Quarantine it.
create function public.greenline_expire_deliveries() returns jsonb
language sql
set search_path = ''
as $$
    with expired as (
        update public.delivery_jobs set status = 'unknown', finished_at = now()
        where status = 'sending' and started_at < now() - interval '5 minutes'
        returning id, kind
    )
    select coalesce(jsonb_agg(to_jsonb(expired)), '[]'::jsonb) from expired;
$$;

revoke all on function
    public.greenline_ingest(jsonb, text, jsonb),
    public.greenline_owner_event(text, text, text, uuid, text),
    public.greenline_claim_delivery(),
    public.greenline_finish_delivery(uuid, text, text),
    public.greenline_expire_deliveries()
from public, anon, authenticated;
grant execute on function
    public.greenline_ingest(jsonb, text, jsonb),
    public.greenline_owner_event(text, text, text, uuid, text),
    public.greenline_claim_delivery(),
    public.greenline_finish_delivery(uuid, text, text),
    public.greenline_expire_deliveries()
to service_role;

commit;
