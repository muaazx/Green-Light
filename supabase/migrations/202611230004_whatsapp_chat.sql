begin;

create table public.whatsapp_chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null check (char_length(content) between 1 and 4000),
  created_at timestamptz not null default now(),
  source_id text not null,
  status text not null check (status in ('observed', 'pending', 'working', 'done', 'failed')),
  claimed_at timestamptz,
  unique (user_id, source_id, role)
);
alter table public.whatsapp_chat_messages enable row level security;
revoke all on public.whatsapp_chat_messages from public, anon, authenticated, service_role;
grant select, insert, update on public.whatsapp_chat_messages to service_role;
create index whatsapp_chat_history on public.whatsapp_chat_messages (user_id, created_at desc, id);

create function public.greenline_claim_whatsapp_chat(p_user uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare job public.whatsapp_chat_messages%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenline:chat:' || p_user::text, 0));
  update public.whatsapp_chat_messages set status = 'failed'
    where user_id = p_user and status = 'working' and claimed_at < now() - interval '5 minutes';
  if exists (select 1 from public.whatsapp_chat_messages where user_id = p_user and status = 'working') then return null; end if;
  select * into job from public.whatsapp_chat_messages where user_id = p_user and status = 'pending'
    order by created_at, id limit 1 for update skip locked;
  if not found then return null; end if;
  update public.whatsapp_chat_messages set status = 'working', claimed_at = now() where id = job.id;
  return to_jsonb(job);
end;
$$;

create function public.greenline_whatsapp_pending(p_owner text, p_kind text, p_limit int)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(draft) order by at desc, id), '[]'::jsonb)
  from (
    select id, kind, at, subject, recipient, body, summary from (
      select d.id, 'email' as kind, d.created_at as at, d.subject, d.recipient, d.body, e.triage_summary as summary
      from public.draft_versions d join public.incoming_emails e on e.id = d.email_id
      where p_kind in ('email','all') and d.dismissed_at is null and d.created_at >= now() - interval '48 hours'
        and e.gmail_thread_id not like 'greenline-review-test-%'
        and not public.greenline_is_automated_email(e.sender, e.subject)
        and not exists (select 1 from public.owner_decisions o where o.draft_version_id = d.id)
        and not exists (select 1 from public.draft_versions newer where newer.email_id = d.email_id and newer.version > d.version)
      union all
      select d.id, 'linkedin', d.updated_at, 'LinkedIn', null, left(d.post_text, 2800), null
      from public.linkedin_drafts d join public.linkedin_connection c on c.generation = d.generation and c.linkedin_expires_at > now()
      where p_kind in ('linkedin','all') and d.owner_phone = p_owner and d.status = 'review'
        and d.updated_at >= now() - interval '48 hours'
    ) records order by at desc, id limit least(greatest(p_limit, 1), 10)
  ) draft;
$$;

create function public.greenline_whatsapp_activity(p_owner text, p_since timestamptz)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(activity) order by at desc), '[]'::jsonb)
  from (
    select * from (
      select j.kind, j.finished_at as at, left(e.subject, 300) as subject, left(e.sender, 200) as sender
      from public.delivery_jobs j join public.incoming_emails e on e.id = j.email_id
      where j.kind in ('email_reply','urgent_sms') and j.status = 'sent' and j.finished_at >= p_since
        and e.gmail_thread_id not like 'greenline-review-test-%'
      union all
      select 'linkedin_post', published_at, left(post_text, 180), null
      from public.linkedin_drafts where status = 'published' and owner_phone = p_owner and published_at >= p_since
    ) entries order by at desc limit 20
  ) activity;
$$;

create function public.greenline_whatsapp_mail_status(p_ids text[])
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.gmail_message_id, jsonb_build_object(
    'urgent', e.category = 'urgent',
    'status', case
      when exists (select 1 from public.delivery_jobs j where j.email_id = e.id and j.kind = 'email_reply' and j.status = 'sent') then 'sent'
      when exists (select 1 from public.draft_versions d where d.email_id = e.id and d.dismissed_at is null
        and d.created_at >= now() - interval '48 hours'
        and not exists (select 1 from public.owner_decisions o where o.draft_version_id=d.id)
        and not exists (select 1 from public.draft_versions newer where newer.email_id=d.email_id and newer.version>d.version)) then 'pending'
      else 'none' end)), '{}'::jsonb)
  from public.incoming_emails e where e.gmail_message_id = any(p_ids);
$$;

revoke all on function public.greenline_claim_whatsapp_chat(uuid), public.greenline_whatsapp_pending(text,text,int),
  public.greenline_whatsapp_activity(text,timestamptz), public.greenline_whatsapp_mail_status(text[]) from public, anon, authenticated;
grant execute on function public.greenline_claim_whatsapp_chat(uuid), public.greenline_whatsapp_pending(text,text,int),
  public.greenline_whatsapp_activity(text,timestamptz), public.greenline_whatsapp_mail_status(text[]) to service_role;
create or replace function public.greenline_linkedin_event(
  p_message_id text, p_owner text, p_action text, p_context text, p_version uuid, p_text text, p_media text
) returns text language plpgsql set search_path = '' as $$
declare
  connection_id uuid;
  draft public.linkedin_drafts%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenline:linkedin', 0));
  if exists (select 1 from public.linkedin_owner_events where message_id = p_message_id) then return 'duplicate'; end if;
  if p_action = 'text' and exists (select 1 from public.owner_edits where whatsapp_message_id = p_message_id)
    then return 'duplicate'; end if;
  select generation into connection_id from public.linkedin_connection where id = 1 and linkedin_expires_at > now();

  if p_action = 'text' or p_action in ('image','media') then
    -- Preserve email revision precedence for an unquoted message.
    if (p_context is null or p_action in ('image','media')) and exists (
      select 1 from public.owner_decisions decision
      join public.draft_versions version on version.id = decision.draft_version_id
      where decision.action = 'edit'
      and decision.draft_version_id = (
        select recent.draft_version_id from public.owner_decisions recent where recent.action = 'edit'
        order by recent.created_at desc, recent.draft_version_id desc limit 1
      )
      and not exists (select 1 from public.draft_versions newer where newer.email_id = version.email_id and newer.version > version.version)
      and not exists (select 1 from public.owner_decisions terminal where terminal.draft_version_id = version.id and terminal.action in ('approve','reject'))
    ) then return case when p_action in ('image','media') then 'duplicate' else 'ignored' end; end if;

    if connection_id is null then
      if p_action in ('image','media') then
        insert into public.linkedin_owner_events values (p_message_id);
        return 'connect_required';
      end if;
      return 'ignored';
    end if;

    select * into draft from public.linkedin_drafts
      where generation = connection_id and owner_phone = p_owner and status in ('prompt','awaiting_edit','revise')
      and (p_action in ('image','media') or p_context is null or p_context in (card_id, prompt_id))
      order by updated_at desc limit 1 for update;
    if found then
      if p_action in ('image','media') then return 'duplicate'; end if;
      if draft.status <> 'awaiting_edit' then return 'defer'; end if;
      if nullif(btrim(p_text), '') is null then return 'duplicate'; end if;
      update public.linkedin_drafts set status = 'revise', revision_instruction = p_text, updated_at = now() where id = draft.id;
    elsif p_action in ('image','media') or (p_context is null and p_text ~* '^(linkedin|post)[[:space:]]*:[[:space:]]*[^[:space:]]') then
      insert into public.linkedin_drafts (generation, owner_phone, notes, media_id)
      values (connection_id, p_owner,
        case when p_action in ('image','media') then coalesce(p_text, '') else regexp_replace(p_text, '^(linkedin|post)[[:space:]]*:[[:space:]]*', '', 'i') end,
        p_media);
    else return 'ignored'; end if;
  elsif p_action in ('publish','edit','reject') then
    select * into draft from public.linkedin_drafts where generation = connection_id and owner_phone = p_owner
      and version = p_version for update;
    if not found then return 'ignored'; end if;
    if draft.status in ('draft','revise') or (draft.status = 'review' and draft.card_id is null and draft.claimed_at is not null)
      then return 'defer'; end if;
    if draft.status <> 'review' or draft.card_id is null or draft.card_id is distinct from p_context then return 'ignored'; end if;
    if p_action = 'edit' and exists (select 1 from public.linkedin_drafts where generation = connection_id
        and owner_phone = p_owner and status in ('prompt','awaiting_edit','revise')) then return 'ignored'; end if;
    update public.linkedin_drafts set status = case p_action when 'edit' then 'prompt' else p_action end,
      updated_at = now() where id = draft.id;
  else return 'ignored'; end if;
  insert into public.linkedin_owner_events values (p_message_id);
  return 'recorded';
end;
$$;


-- Chat actions must not cancel a revision started after the chat request.
create function public.greenline_whatsapp_command(p_owner text, p_message_id text, p_action text, p_context text, p_preserve_edit boolean)
returns jsonb language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenline:pending-email', 0));
  perform pg_advisory_xact_lock(hashtextextended('greenline:linkedin', 0));
  if p_preserve_edit and (public.greenline_email_edit_context(null) is not null or exists (
    select 1 from public.linkedin_drafts d join public.linkedin_connection c on c.generation = d.generation
    where d.owner_phone = p_owner and d.status in ('prompt','awaiting_edit','revise')
  )) then return jsonb_build_object('status','editing'); end if;
  return public.greenline_whatsapp_command(p_owner,p_message_id,p_action,p_context);
end;
$$;
revoke all on function public.greenline_whatsapp_command(text,text,text,text,boolean) from public, anon, authenticated;
grant execute on function public.greenline_whatsapp_command(text,text,text,text,boolean) to service_role;
commit;
