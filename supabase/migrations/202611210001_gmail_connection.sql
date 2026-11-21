begin;
create table public.gmail_connection (
  id integer primary key check (id = 1),
  email text not null,
  credentials text not null,
  expires_at timestamptz not null
);
alter table public.gmail_connection enable row level security;
revoke all on public.gmail_connection from public, anon, authenticated;
grant select, insert, update on public.gmail_connection to service_role;
commit;
