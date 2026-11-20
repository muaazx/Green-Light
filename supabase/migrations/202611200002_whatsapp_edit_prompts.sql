begin;

alter table public.delivery_jobs
    drop constraint delivery_jobs_kind_check,
    drop constraint delivery_jobs_draft_check,
    add constraint delivery_jobs_kind_check
        check (kind in ('email_reply', 'urgent_sms', 'draft_review', 'edit_prompt')),
    add constraint delivery_jobs_draft_check
        check ((kind in ('email_reply', 'draft_review', 'edit_prompt')) = (draft_version_id is not null));

drop index public.delivery_jobs_once_per_email;
create unique index delivery_jobs_once_per_email
    on public.delivery_jobs(email_id, kind) where kind in ('email_reply', 'urgent_sms');
create unique index delivery_jobs_once_per_edit_prompt
    on public.delivery_jobs(draft_version_id) where kind = 'edit_prompt';
drop index public.delivery_jobs_review_message;
create unique index delivery_jobs_whatsapp_message
    on public.delivery_jobs(provider_message_id) where kind in ('draft_review', 'edit_prompt');

-- Keep the existing RPC signature and privileges. An edit decision marks a version
-- as awaiting replacement text until a revision is recorded in owner_edits.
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

commit;
