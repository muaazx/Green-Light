begin;
alter table public.draft_versions
  add column dismissed_at timestamptz,
  add column dismiss_reason text check (dismiss_reason in ('expired','skipped_automated','owner'));
grant update (dismissed_at, dismiss_reason) on public.draft_versions to service_role;
alter table public.linkedin_drafts drop constraint linkedin_drafts_status_check;
alter table public.linkedin_drafts add constraint linkedin_drafts_status_check
  check (status in ('draft','review','prompt','awaiting_edit','revise','publish','reject','published','rejected','failed','unknown','dismissed'));

create function public.greenline_is_automated_email(p_sender text, p_subject text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(split_part(lower(p_sender), '@', 1) ~
    '(^|[+._-])(no[._-]?reply|do[._-]?not[._-]?reply|mailer[._-]?daemon|postmaster|invitations?|invite|notifications?|notify|alerts?|automated|newsletters?|news|marketing|billing|receipts?|updates|communications|digest|support|service|security)([+._-]|$)'
    or split_part(lower(p_sender), '@', 2) ~ '^(info|news|mail|email|notify|alerts)\.|(^|\.)(meezanbank\.com|railway\.app|linkedin\.com|google\.com)$'
    or lower(p_subject) ~ '\m(no[._-]?reply|invitations|communications|newsletters?|security|meezanbank|railway\.app|linkedin\.com|google\.com|verification code|password reset)\M', false);
$$;
revoke all on function public.greenline_is_automated_email(text,text) from public, anon, authenticated;
grant execute on function public.greenline_is_automated_email(text,text) to service_role;

create function public.greenline_expire_pending_email(p_max_age interval)
returns void language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenline:pending-email', 0));
  update public.draft_versions draft set dismissed_at = now(), dismiss_reason =
    case when public.greenline_is_automated_email(incoming.sender, incoming.subject) then 'skipped_automated' else 'expired' end
  from public.incoming_emails incoming
  where draft.email_id = incoming.id and draft.dismissed_at is null
    and (draft.created_at < now() - p_max_age or public.greenline_is_automated_email(incoming.sender, incoming.subject))
    and not exists (select 1 from public.owner_decisions decision where decision.draft_version_id = draft.id)
    and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version);
end;
$$;
revoke all on function public.greenline_expire_pending_email(interval) from public, anon, authenticated;
grant execute on function public.greenline_expire_pending_email(interval) to service_role;
select public.greenline_expire_pending_email(interval '24 hours');

create or replace function public.greenline_alert_snapshot(p_start timestamptz, p_end timestamptz, p_due timestamptz, p_owner text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  perform public.greenline_expire_pending_email(interval '48 hours');
  return (
    with email_pending as (
      select draft.created_at, coalesce(incoming.sender_label, draft.recipient) as sender
      from public.draft_versions draft
      join public.incoming_emails incoming on incoming.id = draft.email_id
      join public.delivery_jobs review on review.draft_version_id = draft.id and review.kind = 'draft_review' and review.status = 'sent'
      where draft.dismissed_at is null and draft.created_at >= now() - interval '48 hours'
        and incoming.gmail_thread_id not like 'greenline-review-test-%'
        and not exists (select 1 from public.owner_decisions decision where decision.draft_version_id = draft.id)
        and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version)
    ), linkedin_pending as (
      select draft.updated_at as created_at
      from public.linkedin_drafts draft
      join public.linkedin_connection connection on connection.generation = draft.generation and connection.linkedin_expires_at > now()
      where draft.status = 'review' and draft.card_id is not null and draft.owner_phone = p_owner
        and draft.updated_at >= now() - interval '48 hours'
    ), email_due as (
      select sender from email_pending where created_at between now() - interval '24 hours' and p_due
    ), linkedin_due as (
      select 1 from linkedin_pending where created_at between now() - interval '24 hours' and p_due
    )
    select jsonb_build_object(
      'pendingEmail', (select count(*) from email_pending), 'pendingLinkedin', (select count(*) from linkedin_pending),
      'answered', (select count(*) from public.delivery_jobs where kind = 'email_reply' and status = 'sent' and finished_at >= p_start and finished_at < p_end),
      'published', (select count(*) from public.linkedin_drafts where status = 'published' and published_at >= p_start and published_at < p_end and owner_phone = p_owner),
      'nudgeEmail', (select count(*) from email_due), 'nudgeLinkedin', (select count(*) from linkedin_due),
      'nudgeSender', (select min(sender) from email_due),
      'nudges', '[]'::jsonb
    )
  );
end;
$$;

create function public.greenline_clear_pending_drafts(p_message_id text, p_owner text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  email_count integer;
  linkedin_count integer;
  generation_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenline:pending-email', 0));
  perform pg_advisory_xact_lock(hashtextextended('greenline:linkedin', 0));
  if exists (select 1 from public.alert_notifications_log where alert_key = 'clear:' || p_message_id)
    or exists (select 1 from public.owner_edits where whatsapp_message_id = p_message_id)
    or exists (select 1 from public.linkedin_owner_events where message_id = p_message_id) then
    return jsonb_build_object('status','duplicate');
  end if;
  select generation into generation_id from public.linkedin_connection where id = 1;
  if exists (
    select 1 from public.owner_decisions decision
    join public.draft_versions draft on draft.id = decision.draft_version_id
    where decision.draft_version_id = (
      select recent.draft_version_id from public.owner_decisions recent where recent.action = 'edit'
      order by recent.created_at desc, recent.draft_version_id desc limit 1
    ) and draft.dismissed_at is null
      and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version)
  ) or exists (
    select 1 from public.linkedin_drafts where generation = generation_id and owner_phone = p_owner
      and status in ('prompt','awaiting_edit','revise')
  ) then return jsonb_build_object('status','editing'); end if;

  insert into public.alert_notifications_log (alert_key) values ('clear:' || p_message_id);
  update public.draft_versions draft set dismissed_at = now(), dismiss_reason = 'owner'
    where draft.dismissed_at is null
      and not exists (select 1 from public.owner_decisions decision where decision.draft_version_id = draft.id)
      and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version);
  get diagnostics email_count = row_count;
  update public.linkedin_drafts set status = 'dismissed', updated_at = now(), claimed_at = null
    where owner_phone = p_owner and status in ('draft','review');
  get diagnostics linkedin_count = row_count;
  return jsonb_build_object('status','dismissed','count',email_count + linkedin_count);
end;
$$;
revoke all on function public.greenline_clear_pending_drafts(text,text) from public, anon, authenticated;
grant execute on function public.greenline_clear_pending_drafts(text,text) to service_role;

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
    perform pg_advisory_xact_lock(hashtextextended('greenline:pending-email', 0));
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
    if draft.dismissed_at is not null then return 'ignored'; end if;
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

create or replace function public.greenline_claim_delivery(p_include_receipts boolean) returns jsonb
language sql
set search_path = ''
as $$
    with next_job as (
        select id from public.delivery_jobs
        where status = 'pending' and (p_include_receipts or kind <> 'owner_receipt')
          and (kind not in ('draft_review','edit_prompt') or not exists (
            select 1 from public.draft_versions draft where draft.id = delivery_jobs.draft_version_id and draft.dismissed_at is not null
          ))
        order by case kind when 'urgent_sms' then 0 when 'owner_receipt' then 1 else 2 end, created_at, id
        limit 1 for update skip locked
    ), claimed as (
        update public.delivery_jobs j set status = 'sending', started_at = now()
        from next_job where j.id = next_job.id returning j.*
    )
    select jsonb_build_object(
        'id', j.id, 'kind', j.kind, 'receiptText', j.receipt_text, 'startedAt', j.started_at,
        'threadId', e.gmail_thread_id, 'internetMessageId', e.internet_message_id,
        'inquiry', case when j.kind = 'urgent_sms' then jsonb_build_object('sender', e.sender, 'subject', left(e.subject, 500), 'body', left(e.body, 6000), 'senderLabel', e.sender_label, 'summary', e.triage_summary, 'hasReview', exists (select 1 from public.draft_versions v where v.email_id = e.id)) end,
        'draft', case when d.id is not null then jsonb_build_object(
            'id', d.id, 'version', d.version, 'recipient', d.recipient, 'subject', d.subject, 'body', d.body, 'summary', e.triage_summary, 'category', e.category, 'senderLabel', e.sender_label
        ) end
    )
    from claimed j join public.incoming_emails e on e.id = j.email_id
    left join public.draft_versions d on d.id = j.draft_version_id;
$$;

commit;
