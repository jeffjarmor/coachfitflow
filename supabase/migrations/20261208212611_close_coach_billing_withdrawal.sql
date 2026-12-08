begin;

alter table public.coach_billing_withdrawal_requests
  add column access_ended_at timestamptz,
  add column refund_reference text,
  add constraint coach_billing_withdrawal_closure_check check (
    (access_ended_at is null and refund_reference is null)
    or (status = 'approved' and access_ended_at is not null and access_ended_at >= resolved_at
      and refund_reference is not null and refund_reference ~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,199}$')
  ),
  add constraint coach_billing_withdrawal_refund_reference_key unique (billing_mode, refund_reference);

alter table coach_billing_private.withdrawal_resolutions
  add column closed_by uuid references public.coaches(id) on delete set null;

alter table public.coach_billing_accounts
  add column withdrawal_closed_subscription_id text;

-- Invoice recording is a service-role operation. It only needs the closure lookup columns.
grant select (coach_id, billing_mode, subscription_id, access_ended_at)
  on public.coach_billing_withdrawal_requests to service_role;

create function coach_billing_private.close_withdrawal(
  p_request_id uuid, p_refund_reference text, p_onvo_cancelled boolean
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin_id uuid := auth.uid();
  v_refund_reference text := regexp_replace(p_refund_reference, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_request public.coach_billing_withdrawal_requests;
  v_account public.coach_billing_accounts;
  v_closed_at timestamptz;
begin
  if v_admin_id is null or not public.is_admin() then
    raise exception 'Only admins can close withdrawal requests' using errcode = '42501';
  end if;

  if p_onvo_cancelled is distinct from true
    or v_refund_reference is null or v_refund_reference !~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,199}$' then
    raise exception 'Confirm the ONVO cancellation and provide a valid refund reference' using errcode = '22023';
  end if;

  select r.* into v_request from public.coach_billing_withdrawal_requests r
    where r.id = p_request_id for update;
  if not found then
    raise exception 'Withdrawal request was not found' using errcode = 'P0002';
  end if;
  if v_request.status <> 'approved' then
    raise exception 'Only an approved withdrawal request can be closed' using errcode = '55000';
  end if;
  if v_request.billing_mode not in ('onvo_test', 'onvo_live') then
    raise exception 'Only ONVO withdrawal requests can be closed here' using errcode = '22023';
  end if;
  if v_request.access_ended_at is not null then
    if v_request.refund_reference = v_refund_reference then return to_jsonb(v_request); end if;
    raise exception 'This withdrawal has already been closed with a different refund' using errcode = '55000';
  end if;

  select a.* into v_account from public.coach_billing_accounts a
    where a.coach_id = v_request.coach_id for no key update;
  if not found or v_account.mode is distinct from v_request.billing_mode
    or v_account.subscription_id is distinct from v_request.subscription_id
    or v_account.subscription_create_pending then
    raise exception 'The withdrawal no longer matches the current billing subscription' using errcode = '55000';
  end if;

  v_closed_at := clock_timestamp();
  update public.coaches set coach_plan = 'standard', next_plan_payment_date = null, updated_at = v_closed_at
    where id = v_request.coach_id and role = 'coach' and account_type = 'independent';
  if not found then
    raise exception 'The withdrawal no longer matches an independent coach' using errcode = '55000';
  end if;

  update public.coach_billing_accounts set
    withdrawal_closed_subscription_id = v_request.subscription_id,
    paid_through = null,
    subscription_status = 'canceled',
    cancel_at_period_end = false,
    cancel_at = null,
    canceled_at = coalesce(canceled_at, v_closed_at),
    updated_at = v_closed_at
    where coach_id = v_request.coach_id;

  update public.coach_billing_withdrawal_requests set
    access_ended_at = v_closed_at, refund_reference = v_refund_reference
    where id = v_request.id returning * into v_request;

  insert into coach_billing_private.withdrawal_resolutions (request_id, closed_by)
    values (v_request.id, v_admin_id)
    on conflict (request_id) do update set closed_by = excluded.closed_by;

  return to_jsonb(v_request);
end;
$$;

create function public.close_coach_billing_withdrawal(
  p_request_id uuid, p_refund_reference text, p_onvo_cancelled boolean
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select coach_billing_private.close_withdrawal(p_request_id, p_refund_reference, p_onvo_cancelled);
$$;

revoke all on function coach_billing_private.close_withdrawal(uuid, text, boolean),
  public.close_coach_billing_withdrawal(uuid, text, boolean)
  from public, anon, authenticated, service_role;

grant execute on function coach_billing_private.close_withdrawal(uuid, text, boolean),
  public.close_coach_billing_withdrawal(uuid, text, boolean)
  to authenticated;

create function coach_billing_private.protect_closed_withdrawal_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.mode is distinct from old.mode or new.subscription_id is distinct from old.subscription_id then
    if exists (
      select 1 from public.coach_billing_withdrawal_requests r
      where r.coach_id = new.coach_id and r.billing_mode = new.mode
        and r.subscription_id = new.subscription_id and r.access_ended_at is not null
    ) then
      raise exception 'A closed withdrawal subscription cannot replace the current subscription' using errcode = '55000';
    end if;
  elsif old.withdrawal_closed_subscription_id = new.subscription_id then
    -- A late ONVO update may describe the old payment period, but cannot restore access.
    new.withdrawal_closed_subscription_id := old.withdrawal_closed_subscription_id;
    new.subscription_status := 'canceled';
    new.paid_through := null;
    new.cancel_at_period_end := false;
    new.cancel_at := null;
    new.canceled_at := old.canceled_at;
  end if;
  return new;
end;
$$;

revoke all on function coach_billing_private.protect_closed_withdrawal_account()
  from public, anon, authenticated, service_role;

create trigger protect_closed_withdrawal_account
before update on public.coach_billing_accounts
for each row execute function coach_billing_private.protect_closed_withdrawal_account();

create or replace function public.record_coach_billing_invoice(
  p_provider text, p_provider_invoice_id text, p_coach_id uuid, p_subscription_id text,
  p_payment_intent_id text, p_status text, p_amount integer, p_currency text,
  p_created_at timestamptz, p_period_start timestamptz, p_period_end timestamptz
) returns boolean language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  v_previous public.coach_billing_invoices;
  v_account_mode text;
  v_subscription_id text;
begin
  if p_provider is null or p_provider not in ('simulator', 'onvo_test', 'onvo_live')
    or p_status is null or p_status not in ('draft', 'open', 'paid', 'void', 'uncollectible', 'failed') then
    raise exception 'invalid billing invoice' using errcode = '22023';
  end if;

  select a.mode, a.subscription_id into v_account_mode, v_subscription_id
  from public.coach_billing_accounts a where a.coach_id = p_coach_id for no key update;

  if v_account_mode is not null and v_account_mode <> p_provider then
    raise exception 'billing invoice mode does not match the billing account' using errcode = '22023';
  end if;

  if p_provider = 'onvo_live' then
    if v_account_mode is distinct from p_provider or nullif(btrim(p_subscription_id), '') is null
      or v_subscription_id is distinct from p_subscription_id
      or not exists (
        select 1 from public.coaches c
        where c.id = p_coach_id and c.role = 'coach' and c.account_type = 'independent'
      ) then
      raise exception 'live billing invoice does not match an independent billing account' using errcode = '22023';
    end if;
    if p_status = 'paid' and (nullif(btrim(p_payment_intent_id), '') is null
      or p_amount is null or p_amount <= 0 or p_period_start is null or p_period_end is null
      or not isfinite(p_period_start) or not isfinite(p_period_end) or p_period_end <= p_period_start) then
      raise exception 'live paid billing invoice requires a confirmed payment and a valid period' using errcode = '22023';
    end if;
  end if;

  select * into v_previous from public.coach_billing_invoices
    where provider = p_provider and provider_invoice_id = p_provider_invoice_id for update;
  if v_previous.coach_id is not null and (v_previous.coach_id is distinct from p_coach_id
    or v_previous.subscription_id is distinct from p_subscription_id) then
    raise exception 'billing invoice already belongs to a different subscription' using errcode = '22023';
  end if;
  if p_provider = 'onvo_live' and v_previous.status = 'paid' then
    if p_status = 'paid' and (p_payment_intent_id is distinct from v_previous.payment_intent_id
      or p_amount is distinct from v_previous.amount or p_currency is distinct from v_previous.currency
      or p_period_start is distinct from v_previous.period_start or p_period_end is distinct from v_previous.period_end) then
      raise exception 'confirmed live billing invoice differs from the recorded payment' using errcode = '22000';
    end if;
    return false;
  end if;

  insert into public.coach_billing_invoices as i (provider, provider_invoice_id, coach_id,
    subscription_id, payment_intent_id, status, amount, currency, created_at, period_start, period_end)
  values (p_provider, p_provider_invoice_id, p_coach_id, p_subscription_id,
    p_payment_intent_id, p_status, p_amount, p_currency, p_created_at, p_period_start, p_period_end)
  on conflict (provider, provider_invoice_id) do update set
    payment_intent_id = excluded.payment_intent_id,
    status = case when i.status = 'paid' then 'paid' else excluded.status end,
    amount = excluded.amount,
    currency = excluded.currency,
    period_start = excluded.period_start,
    period_end = excluded.period_end,
    updated_at = now()
    where i.coach_id = excluded.coach_id and i.subscription_id = excluded.subscription_id
      and (i.provider <> 'onvo_live' or i.status <> 'paid');
  if not found then
    raise exception 'billing invoice changed concurrently or belongs to a different subscription' using errcode = '22000';
  end if;

  if p_status = 'paid' and p_period_end is not null and not exists (
    select 1 from public.coach_billing_withdrawal_requests r
    where r.coach_id = p_coach_id and r.billing_mode = p_provider
      and r.subscription_id = p_subscription_id and r.access_ended_at is not null
  ) then
    update public.coaches set coach_plan = 'paid',
      next_plan_payment_date = greatest(coalesce(next_plan_payment_date, p_period_end::date), p_period_end::date)
      where id = p_coach_id and role = 'coach' and account_type = 'independent';
    update public.coach_billing_accounts set
      paid_through = greatest(coalesce(paid_through, p_period_end::date), p_period_end::date),
      updated_at = now()
      where coach_id = p_coach_id and mode = p_provider;
  end if;

  return v_previous.status is distinct from 'paid';
end;
$$;

commit;
