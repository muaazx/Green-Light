begin;

alter table public.delivery_jobs add column email_failure_reason text
    check (email_failure_reason in ('gmail_disconnected', 'gmail_rejected', 'invalid_email', 'delivery_disabled'));

create function public.greenline_finish_delivery(p_id uuid, p_status text, p_provider_id text, p_failure_reason text)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
    if p_status is distinct from 'failed' or p_failure_reason is null then
        raise exception 'invalid email failure result';
    end if;
    update public.delivery_jobs set email_failure_reason = p_failure_reason
    where id = p_id and kind = 'email_reply' and status = 'sending';
    if not found then return false; end if;
    return public.greenline_finish_delivery(p_id, p_status, p_provider_id);
end;
$$;
revoke all on function public.greenline_finish_delivery(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.greenline_finish_delivery(uuid, text, text, text) to service_role;

create or replace function public.greenline_queue_owner_receipt() returns trigger
language plpgsql
set search_path = ''
as $$
declare
    draft public.draft_versions%rowtype;
    receipt text;
    receipt_id text;
    draft_id uuid;
begin
    draft_id := new.draft_version_id;
    select * into strict draft from public.draft_versions where id = draft_id;

    if tg_table_name = 'owner_decisions' then
        receipt_id := 'rejection:' || draft_id;
        receipt := 'Draft discarded (' || draft.recipient || ' — ' || draft.subject || ').';
    else
        receipt_id := 'delivery:' || new.id;
        if new.status = 'sent' then
            receipt := 'Sent reply to ' || draft.recipient || ' (' || draft.subject || ').';
        elsif new.status = 'unknown' then
            receipt := 'Failed to send: unconfirmed';
        elsif new.email_failure_reason is not null then
            receipt := 'Failed to send: ' || new.email_failure_reason;
        else
            receipt := 'Failed to send reply to ' || draft.recipient || ' (' || draft.subject || '). Check Render logs.';
        end if;
    end if;

    insert into public.delivery_jobs (email_id, draft_version_id, kind, receipt_key, receipt_text)
    values (draft.email_id, draft.id, 'owner_receipt', receipt_id, receipt)
    on conflict (receipt_key) do nothing;
    return new;
end;
$$;

drop trigger greenline_reply_receipt on public.delivery_jobs;
create trigger greenline_reply_receipt after update of status on public.delivery_jobs
for each row when (
    new.kind = 'email_reply' and new.status in ('sent', 'failed', 'unknown') and old.status is distinct from new.status
) execute function public.greenline_queue_owner_receipt();

commit;
