begin;
alter table public.linkedin_drafts
  add column media_type text not null default 'none' check (media_type in ('none','image','video','document')),
  add column media_mime_type text,
  add column media_filename text,
  add column media_size_bytes integer,
  add column media_storage_path text,
  add column content_hash text,
  add column publisher_urn text,
  add column published_at timestamptz,
  add column publish_reserved_at timestamptz;
update public.linkedin_drafts as draft set publisher_urn = connection.linkedin_member_urn, published_at = draft.updated_at
from public.linkedin_connection as connection
where draft.status = 'published' and draft.generation = connection.generation;
create index linkedin_publication_guard on public.linkedin_drafts (publisher_urn, published_at, publish_reserved_at)
where published_at is not null or publish_reserved_at is not null;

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
    elsif p_action in ('image','media') or (p_context is null and p_text ~* '^(linkedin|post)[[:space:]]+[^[:space:]]') then
      insert into public.linkedin_drafts (generation, owner_phone, notes, media_id)
      values (connection_id, p_owner,
        case when p_action in ('image','media') then coalesce(p_text, '') else regexp_replace(p_text, '^(linkedin|post)[[:space:]]+', '', 'i') end,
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

create function public.greenline_reserve_linkedin_post(p_id uuid, p_generation uuid, p_hash text)
returns text language plpgsql set search_path = '' as $$
declare
  member_urn text;
  latest timestamptz;
  total integer;
  pending boolean;
begin
  select linkedin_member_urn into member_urn from public.linkedin_connection
    where generation = p_generation and linkedin_expires_at > now();
  if not found then return 'disconnected'; end if;
  perform pg_advisory_xact_lock(hashtextextended(member_urn, 0));
  select max(coalesce(published_at, publish_reserved_at)), count(*),
    coalesce(bool_or(status = 'publish' and publish_reserved_at is not null), false)
  into latest, total, pending
  from public.linkedin_drafts where publisher_urn = member_urn and id <> p_id
    and coalesce(published_at, publish_reserved_at) > now() - interval '24 hours';
  if exists (
    select 1 from public.linkedin_drafts where publisher_urn = member_urn and id <> p_id and content_hash = p_hash
      and coalesce(published_at, publish_reserved_at) > now() - interval '24 hours'
  ) then return 'duplicate'; end if;
  if pending then return 'busy'; end if;
  if total >= 5 then return 'daily_limit'; end if;
  if latest > now() - interval '15 minutes' then
    return 'cooldown:' || ceil(extract(epoch from (latest + interval '15 minutes' - now())) / 60)::text;
  end if;
  update public.linkedin_drafts set content_hash = p_hash, publish_reserved_at = now(), publisher_urn = member_urn
  where id = p_id and generation = p_generation and claimed_at is not null and status = 'publish' and publish_reserved_at is null;
  if not found then return 'busy'; end if;
  return 'reserved';
end;
$$;
revoke all on function public.greenline_reserve_linkedin_post(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.greenline_reserve_linkedin_post(uuid,uuid,text) to service_role;
commit;
