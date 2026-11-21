begin;
alter table public.gmail_connection add column connected_at timestamptz not null default now();

create table public.gmail_skipped_messages (
  mailbox text not null,
  message_id text not null,
  primary key (mailbox, message_id)
);
alter table public.gmail_skipped_messages enable row level security;
revoke all on public.gmail_skipped_messages from public, anon, authenticated;
grant select, insert on public.gmail_skipped_messages to service_role;
commit;
