begin;
alter table public.incoming_emails add column sender_label text;

create table public.alert_preferences (
  id integer primary key check (id = 1),
  pre_job_alerts_enabled boolean not null default true,
  pre_job_lead_minutes integer not null default 45 check (pre_job_lead_minutes between 1 and 180),
  eod_recap_enabled boolean not null default true,
  eod_recap_hour integer not null default 19 check (eod_recap_hour between 0 and 23),
  pending_draft_nudges_enabled boolean not null default true,
  urgent_sms_alerts_enabled boolean not null default true
);
create table public.alert_notifications_log (
  alert_key text primary key,
  claimed_at timestamptz not null default now()
);
alter table public.alert_preferences enable row level security;
alter table public.alert_notifications_log enable row level security;
revoke all on public.alert_preferences, public.alert_notifications_log from public, anon, authenticated, service_role;
grant select, insert, update on public.alert_preferences to service_role;
grant select, insert on public.alert_notifications_log to service_role;

create or replace function public.greenline_ingest(p_email jsonb, p_category text, p_draft jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
    incoming_id uuid;
    draft_id uuid;
begin
    insert into public.incoming_emails (
        gmail_message_id, gmail_thread_id, internet_message_id, sender, subject, body, category, received_at, triage_summary, sender_label
    ) values (
        p_email->>'id', p_email->>'threadId', p_email->>'internetMessageId', p_email->>'sender',
        p_email->>'subject', p_email->>'body', p_category, (p_email->>'receivedAt')::timestamptz, nullif(left(p_email->>'triageSummary', 160), ''), nullif(left(p_email->>'senderLabel', 120), '')
    )
    on conflict (gmail_message_id) do nothing
    returning id into incoming_id;

    if incoming_id is null then return false; end if;

    if p_category = 'urgent' then
        insert into public.delivery_jobs (email_id, kind) values (incoming_id, 'urgent_sms');
    end if;

    -- A suspect sender can still trigger an urgent alert, with no reply recipient.
    if p_draft is not null and p_draft <> 'null'::jsonb then
        insert into public.draft_versions (email_id, version, recipient, subject, body)
        values (incoming_id, 1, p_email->>'sender', p_draft->>'subject', p_draft->>'body')
        returning id into draft_id;

        insert into public.delivery_jobs (email_id, draft_version_id, kind)
        values (incoming_id, draft_id, 'draft_review');
    end if;
    return true;
end;
$$;

create or replace function public.greenline_claim_delivery(p_include_receipts boolean) returns jsonb
language sql
set search_path = ''
as $$
    with next_job as (
        select id from public.delivery_jobs
        where status = 'pending' and (p_include_receipts or kind <> 'owner_receipt')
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

create function public.greenline_alert_snapshot(p_start timestamptz, p_end timestamptz, p_due timestamptz, p_owner text)
returns jsonb language sql set search_path = '' as $$
  with email_pending as (
    select version.id, coalesce(incoming.sender_label, version.recipient) as sender, review.finished_at as reviewed_at
    from public.draft_versions version
    join public.incoming_emails incoming on incoming.id = version.email_id
    join public.delivery_jobs review on review.draft_version_id = version.id and review.kind = 'draft_review' and review.status = 'sent'
    where incoming.gmail_thread_id not like 'greenline-review-test-%'
      and not exists (select 1 from public.owner_decisions decision where decision.draft_version_id = version.id)
      and not exists (select 1 from public.draft_versions newer where newer.email_id = version.email_id and newer.version > version.version)
  ), linkedin_pending as (
    select draft.version as id, draft.updated_at as reviewed_at
    from public.linkedin_drafts draft
    join public.linkedin_connection connection on connection.generation = draft.generation and connection.linkedin_expires_at > now()
    where draft.status = 'review' and draft.card_id is not null and draft.owner_phone = p_owner
  ), nudges as (
    select 'email:' || id as key, sender from email_pending where reviewed_at <= p_due
    union all select 'linkedin:' || id, null from linkedin_pending where reviewed_at <= p_due
  )
  select jsonb_build_object(
    'pendingEmail', (select count(*) from email_pending),
    'pendingLinkedin', (select count(*) from linkedin_pending),
    'answered', (select count(*) from public.delivery_jobs where kind = 'email_reply' and status = 'sent' and finished_at >= p_start and finished_at < p_end),
    'published', (select count(*) from public.linkedin_drafts where status = 'published' and published_at >= p_start and published_at < p_end and owner_phone = p_owner),
    'nudges', coalesce((select jsonb_agg(candidate) from (
      select n.key, n.sender from nudges n
      where not exists (select 1 from public.alert_notifications_log log where log.alert_key = 'nudge:' || n.key)
      order by n.key limit 20
    ) candidate), '[]'::jsonb)
  );
$$;
revoke all on function public.greenline_alert_snapshot(timestamptz,timestamptz,timestamptz,text) from public, anon, authenticated;
grant execute on function public.greenline_alert_snapshot(timestamptz,timestamptz,timestamptz,text) to service_role;

create function public.greenline_email_edit_context(p_context text)
returns jsonb language sql set search_path = '' as $$
  with chosen as (
    select decision.draft_version_id
    from public.owner_decisions decision
    where decision.action = 'edit' and (p_context is null or exists (
      select 1 from public.delivery_jobs quoted where quoted.draft_version_id = decision.draft_version_id
        and quoted.kind in ('draft_review', 'edit_prompt') and quoted.provider_message_id = p_context and quoted.status = 'sent'
    ))
    order by decision.created_at desc, decision.draft_version_id desc
    limit 1
  )
  select jsonb_build_object('subject', draft.subject, 'body', draft.body, 'context', review.provider_message_id)
  from chosen join public.draft_versions draft on draft.id = chosen.draft_version_id
  join public.delivery_jobs review on review.draft_version_id = draft.id and review.kind = 'draft_review' and review.status = 'sent'
  where not exists (select 1 from public.draft_versions newer where newer.email_id = draft.email_id and newer.version > draft.version);
$$;
revoke all on function public.greenline_email_edit_context(text) from public, anon, authenticated;
grant execute on function public.greenline_email_edit_context(text) to service_role;
commit;
