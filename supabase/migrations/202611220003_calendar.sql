begin;
alter table public.gmail_connection
  add column gmail_enabled boolean not null default true,
  add column calendar_connected boolean not null default false,
  add column granted_scopes text[] not null default '{}';
create table public.calendar_brief_claims (key text primary key);
alter table public.calendar_brief_claims enable row level security;
revoke all on public.calendar_brief_claims from public, anon, authenticated;
grant select, insert on public.calendar_brief_claims to service_role;

create function public.greenline_disconnect_google(p_calendar boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare connection public.gmail_connection%rowtype;
begin
  select * into connection from public.gmail_connection where id = 1 for update;
  if not found then return null; end if;
  if (case when p_calendar then connection.gmail_enabled else connection.calendar_connected end) then
    update public.gmail_connection set
      calendar_connected = calendar_connected and not p_calendar,
      gmail_enabled = gmail_enabled and p_calendar where id = 1;
    return null;
  end if;
  delete from public.gmail_connection where id = 1;
  return to_jsonb(connection);
end;
$$;
revoke all on function public.greenline_disconnect_google(boolean) from public, anon, authenticated;
grant execute on function public.greenline_disconnect_google(boolean) to service_role;
commit;
