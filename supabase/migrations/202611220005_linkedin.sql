begin;
create table public.linkedin_connection (
  id integer primary key check (id = 1),
  generation uuid not null,
  linkedin_connected boolean not null default true check (linkedin_connected),
  linkedin_member_urn text not null,
  linkedin_member_name text not null,
  linkedin_access_token text not null,
  linkedin_expires_at timestamptz not null
);
create table public.linkedin_drafts (
  id uuid primary key default gen_random_uuid(),
  generation uuid not null,
  owner_phone text not null,
  notes text not null,
  media_id text,
  post_text text,
  revision_instruction text,
  status text not null default 'draft' check (status in (
    'draft','review','prompt','awaiting_edit','revise','publish','reject','published','rejected','failed','unknown'
  )),
  version uuid not null default gen_random_uuid(),
  card_id text,
  prompt_id text,
  published_id text,
  claimed_at timestamptz,
  updated_at timestamptz not null default now()
);
create index linkedin_drafts_work on public.linkedin_drafts (updated_at) where claimed_at is null;
create table public.linkedin_owner_events (message_id text primary key);
alter table public.linkedin_connection enable row level security;
alter table public.linkedin_drafts enable row level security;
alter table public.linkedin_owner_events enable row level security;
revoke all on public.linkedin_connection, public.linkedin_drafts, public.linkedin_owner_events from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.linkedin_connection to service_role;
grant select, insert, update on public.linkedin_drafts to service_role;
grant select, insert on public.linkedin_owner_events to service_role;

create function public.greenline_linkedin_event(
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
  if not found then return 'ignored'; end if;

  if p_action = 'text' or p_action = 'image' then
    -- Preserve email revision precedence for an unquoted message.
    if (p_context is null or p_action = 'image') and exists (
      select 1 from public.owner_decisions decision
      join public.draft_versions version on version.id = decision.draft_version_id
      where decision.action = 'edit'
      and decision.draft_version_id = (
        select recent.draft_version_id from public.owner_decisions recent where recent.action = 'edit'
        order by recent.created_at desc, recent.draft_version_id desc limit 1
      )
      and not exists (select 1 from public.draft_versions newer where newer.email_id = version.email_id and newer.version > version.version)
      and not exists (select 1 from public.owner_decisions terminal where terminal.draft_version_id = version.id and terminal.action in ('approve','reject'))
    ) then return case p_action when 'image' then 'duplicate' else 'ignored' end; end if;

    select * into draft from public.linkedin_drafts
      where generation = connection_id and owner_phone = p_owner and status in ('prompt','awaiting_edit','revise')
      and (p_action = 'image' or p_context is null or p_context in (card_id, prompt_id))
      order by updated_at desc limit 1 for update;
    if found then
      if p_action = 'image' then return 'duplicate'; end if;
      if draft.status <> 'awaiting_edit' then return 'defer'; end if;
      if nullif(btrim(p_text), '') is null then return 'duplicate'; end if;
      update public.linkedin_drafts set status = 'revise', revision_instruction = p_text, updated_at = now() where id = draft.id;
    elsif p_action = 'image' or (p_context is null and p_text ~* '^(linkedin|post)[[:space:]]+[^[:space:]]') then
      insert into public.linkedin_drafts (generation, owner_phone, notes, media_id)
      values (connection_id, p_owner,
        case when p_action = 'image' then coalesce(p_text, '') else regexp_replace(p_text, '^(linkedin|post)[[:space:]]+', '', 'i') end,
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
revoke all on function public.greenline_linkedin_event(text,text,text,text,uuid,text,text) from public, anon, authenticated;
grant execute on function public.greenline_linkedin_event(text,text,text,text,uuid,text,text) to service_role;
commit;
