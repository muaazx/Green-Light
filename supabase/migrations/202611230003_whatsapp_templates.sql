begin;

create table public.whatsapp_owner_window (
  owner_phone text primary key check (owner_phone ~ '^[1-9][0-9]{6,14}$'),
  last_whatsapp_inbound_at timestamptz,
  invalidated_before timestamptz
);
create table public.whatsapp_template_context (
  wamid text primary key,
  owner_phone text not null,
  draft_id uuid references public.draft_versions(id),
  inquiry_job_id uuid references public.delivery_jobs(id)
);
alter table public.whatsapp_owner_window enable row level security;
alter table public.whatsapp_template_context enable row level security;
revoke all on public.whatsapp_owner_window, public.whatsapp_template_context from public, anon, authenticated;

create function public.greenline_whatsapp_window(p_owner text) returns timestamptz
language sql security definer set search_path = '' as $$
  select last_whatsapp_inbound_at from public.whatsapp_owner_window where owner_phone = p_owner;
$$;

create function public.greenline_whatsapp_inbound(p_owner text, p_message_id text, p_at timestamptz) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.alert_notifications_log (alert_key) values ('wa-inbound:' || p_message_id)
    on conflict do nothing;
  if not found then return false; end if;
  insert into public.whatsapp_owner_window as w (owner_phone, last_whatsapp_inbound_at)
    values (p_owner, least(now(), p_at))
    on conflict (owner_phone) do update
      set last_whatsapp_inbound_at = greatest(w.last_whatsapp_inbound_at, excluded.last_whatsapp_inbound_at)
      where w.invalidated_before is null or excluded.last_whatsapp_inbound_at > w.invalidated_before;
  return true;
end;
$$;

create function public.greenline_whatsapp_expire(p_owner text, p_at timestamptz) returns boolean
language sql security definer set search_path = '' as $$
  with expired as (
    update public.whatsapp_owner_window set last_whatsapp_inbound_at = null, invalidated_before = p_at
    where owner_phone = p_owner and last_whatsapp_inbound_at = p_at returning 1
  ) select exists (select from expired);
$$;

create function public.greenline_whatsapp_link(p_owner text, p_wamid text, p_draft uuid, p_inquiry_job uuid) returns boolean
language sql security definer set search_path = '' as $$
  with saved as (
    insert into public.whatsapp_template_context (wamid, owner_phone, draft_id, inquiry_job_id)
    values (p_wamid, p_owner, p_draft, p_inquiry_job) on conflict do nothing returning 1
  ) select exists (select from saved);
$$;

create function public.greenline_whatsapp_command(p_owner text, p_message_id text, p_action text, p_context text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target public.whatsapp_template_context%rowtype;
  draft_ids uuid[];
  post_ids uuid[];
  affected integer;
  remaining integer;
  inquiry jsonb;
begin
  if p_action not in ('email','urgent','dismiss','agenda','pending','clear','ack') then
    return jsonb_build_object('status','ignored');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('greenline:pending-email', 0));
  perform pg_advisory_xact_lock(hashtextextended('greenline:linkedin', 0));
  insert into public.alert_notifications_log (alert_key) values ('wa-command:' || p_message_id) on conflict do nothing;
  if not found then return jsonb_build_object('status','duplicate'); end if;

  -- Keep old Edit taps idempotent while making the same draft eligible for a fresh edit.
  with cancelled as (
    delete from public.owner_decisions decision
    using public.draft_versions draft
    where decision.draft_version_id = draft.id and decision.action = 'edit'
      and draft.dismissed_at is null
      and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version)
    returning draft_version_id, whatsapp_message_id
  ), prompts as (
    delete from public.delivery_jobs where kind = 'edit_prompt'
      and draft_version_id in (select draft_version_id from cancelled)
  )
  insert into public.alert_notifications_log (alert_key)
    select 'wa-cancelled-edit:' || whatsapp_message_id from cancelled on conflict do nothing;

  update public.linkedin_drafts set status = 'review', prompt_id = null, revision_instruction = null, claimed_at = null
    where owner_phone = p_owner and status in ('prompt','awaiting_edit','revise');

  if p_action = 'clear' then
    return public.greenline_clear_pending_drafts(p_message_id, p_owner);
  end if;
  if p_action in ('agenda','ack') then return jsonb_build_object('status', p_action); end if;

  select * into target from public.whatsapp_template_context where wamid = p_context and owner_phone = p_owner;
  if p_action = 'urgent' and target.inquiry_job_id is not null then
    select jsonb_build_object('status','inquiry','sender',email.sender,'subject',email.subject,
      'summary',coalesce(email.triage_summary,left(email.body,1200))) into inquiry
    from public.delivery_jobs job join public.incoming_emails email on email.id = job.email_id
    where job.id = target.inquiry_job_id and email.category = 'urgent';
    if inquiry is not null then return inquiry; end if;
  end if;

  with candidates as (
    select draft.id, draft.created_at, 'email' as source
    from public.draft_versions draft
    join public.incoming_emails email on email.id = draft.email_id
    join public.delivery_jobs job on job.draft_version_id = draft.id and job.kind = 'draft_review'
    where draft.dismissed_at is null and draft.created_at > now() - interval '48 hours'
      and job.status <> 'sending'
      and (p_action <> 'urgent' or email.category = 'urgent')
      and (p_action <> 'dismiss' or p_context is null or draft.id = target.draft_id)
      and not exists (select 1 from public.owner_decisions decision where decision.draft_version_id = draft.id)
      and not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version)
      and not public.greenline_is_automated_email(email.sender, email.subject)
    union all
    select draft.id, draft.updated_at, 'linkedin'
    from public.linkedin_drafts draft join public.linkedin_connection connection on connection.generation = draft.generation
    where p_action = 'pending' and draft.owner_phone = p_owner and draft.status = 'review'
      and draft.claimed_at is null and connection.linkedin_connected
  ), ranked as (
    select *, row_number() over (order by (id = target.draft_id) desc nulls last, created_at desc, id) as position
    from candidates
  )
  select array_agg(id) filter (where source = 'email' and position <= case when p_action = 'pending' then 3 else 1 end),
    array_agg(id) filter (where source = 'linkedin' and position <= 3), greatest(count(*) - 3, 0)
    into draft_ids, post_ids, remaining from ranked;

  if p_action = 'dismiss' then
    update public.draft_versions set dismissed_at = now(), dismiss_reason = 'owner' where id = any(draft_ids);
    get diagnostics affected = row_count;
    return jsonb_build_object('status',case when affected = 0 then 'empty' else 'dismissed_one' end);
  end if;

  update public.delivery_jobs set status = 'pending', provider_message_id = null, started_at = null, finished_at = null
    where kind = 'draft_review' and draft_version_id = any(draft_ids) and status <> 'sending';
  update public.linkedin_drafts set card_id = null, updated_at = now() where id = any(post_ids) and claimed_at is null;
  if draft_ids is not null or post_ids is not null then
    return jsonb_build_object('status','queued','remaining',remaining);
  end if;
  if p_action = 'urgent' then
    select jsonb_build_object('status','inquiry','sender',email.sender,'subject',email.subject,
      'summary',coalesce(email.triage_summary,left(email.body,1200))) into inquiry
    from public.incoming_emails email
    where email.category = 'urgent' and email.created_at > now() - interval '48 hours'
      and not exists (select 1 from public.draft_versions draft where draft.email_id = email.id)
    order by email.created_at desc limit 1;
    if inquiry is not null then return inquiry; end if;
  end if;
  return jsonb_build_object('status','empty');
end;
$$;

revoke all on function public.greenline_whatsapp_window(text), public.greenline_whatsapp_inbound(text,text,timestamptz),
  public.greenline_whatsapp_expire(text,timestamptz), public.greenline_whatsapp_link(text,text,uuid,uuid),
  public.greenline_whatsapp_command(text,text,text,text) from public, anon, authenticated;
grant execute on function public.greenline_whatsapp_window(text), public.greenline_whatsapp_inbound(text,text,timestamptz),
  public.greenline_whatsapp_expire(text,timestamptz), public.greenline_whatsapp_link(text,text,uuid,uuid),
  public.greenline_whatsapp_command(text,text,text,text) to service_role;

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
    if exists (select 1 from public.alert_notifications_log where alert_key = 'wa-cancelled-edit:' || p_message_id) then
        return 'ignored';
    end if;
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

commit;
