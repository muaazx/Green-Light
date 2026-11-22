begin;
create table public.owner_recipients (
  id integer primary key check (id = 1),
  whatsapp_connected text not null check (whatsapp_connected in ('connected', 'disconnected')),
  whatsapp_phone text check (whatsapp_phone ~ '^[+][1-9][0-9]{7,14}$'),
  sms_phone text check (sms_phone ~ '^[+][1-9][0-9]{7,14}$'),
  check ((whatsapp_connected = 'connected' and whatsapp_phone is not null)
      or (whatsapp_connected = 'disconnected' and whatsapp_phone is null and sms_phone is null))
);
alter table public.owner_recipients enable row level security;
revoke all on public.owner_recipients from public, anon, authenticated, service_role;
grant select, insert, update on public.owner_recipients to service_role;
commit;
