begin;

create table public.incoming_emails (
    id uuid primary key default gen_random_uuid(),
    gmail_message_id text not null unique,
    gmail_thread_id text not null,
    internet_message_id text,
    sender text not null,
    subject text not null,
    body text not null,
    category text check (category in ('quote', 'urgent', 'other')),
    received_at timestamptz not null,
    created_at timestamptz not null default now()
);

create table public.draft_versions (
    id uuid primary key default gen_random_uuid(),
    email_id uuid not null references public.incoming_emails(id),
    version integer not null check (version > 0),
    recipient text not null,
    subject text not null,
    body text not null,
    created_at timestamptz not null default now(),
    unique (email_id, version),
    unique (email_id, id)
);

create table public.owner_decisions (
    draft_version_id uuid primary key references public.draft_versions(id),
    whatsapp_message_id text not null unique,
    action text not null check (action in ('approve', 'edit', 'reject')),
    created_at timestamptz not null default now(),
    unique (draft_version_id, action)
);

create table public.delivery_jobs (
    id uuid primary key default gen_random_uuid(),
    email_id uuid not null references public.incoming_emails(id),
    draft_version_id uuid,
    decision_action text generated always as (
        case when kind = 'email_reply' then 'approve'::text end
    ) stored,
    kind text not null check (kind in ('email_reply', 'urgent_sms')),
    status text not null default 'pending'
        check (status in ('pending', 'sending', 'sent', 'failed', 'unknown')),
    provider_message_id text,
    created_at timestamptz not null default now(),
    check ((kind = 'email_reply') = (draft_version_id is not null)),
    foreign key (email_id, draft_version_id) references public.draft_versions(email_id, id),
    foreign key (draft_version_id, decision_action)
        references public.owner_decisions(draft_version_id, action),
    unique (email_id, kind)
);

alter table public.incoming_emails enable row level security;
alter table public.draft_versions enable row level security;
alter table public.owner_decisions enable row level security;
alter table public.delivery_jobs enable row level security;

revoke all on public.incoming_emails, public.draft_versions,
    public.owner_decisions, public.delivery_jobs from public, anon, authenticated, service_role;
grant select, insert, update on public.incoming_emails, public.delivery_jobs to service_role;
grant select, insert on public.draft_versions, public.owner_decisions to service_role;

commit;
