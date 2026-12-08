-- Rollback-only checks after the withdrawal closure migration has been applied.
begin;

insert into auth.users (id, email, aud, role) values
  ('00000000-0000-4000-8000-000000992101', 'closure-admin@example.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000992102', 'closure-coach@example.invalid', 'authenticated', 'authenticated');

insert into public.coaches (id, email, name, role, account_type, coach_plan, next_plan_payment_date) values
  ('00000000-0000-4000-8000-000000992101', 'closure-admin@example.invalid', 'Closure Admin', 'admin', 'independent', 'standard', null),
  ('00000000-0000-4000-8000-000000992102', 'closure-coach@example.invalid', 'Closure Coach', 'coach', 'independent', 'paid', current_date + 30);

insert into public.coach_billing_accounts (coach_id, mode, subscription_id, subscription_status, paid_through) values
  ('00000000-0000-4000-8000-000000992102', 'onvo_live', 'closure-original-subscription', 'active', current_date + 30);

set local role service_role;

select public.record_coach_billing_invoice(
  'onvo_live', 'closure-original-invoice', '00000000-0000-4000-8000-000000992102',
  'closure-original-subscription', 'closure-original-intent', 'paid', 1815, 'USD',
  now(), now(), now() + interval '30 days'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000992102', true);

select set_config('test.closure_request_id', public.request_coach_billing_withdrawal('closure-original-subscription')->>'id', true);

do $$
declare
  v_request_id uuid := current_setting('test.closure_request_id')::uuid;
begin
  if has_function_privilege('anon', 'public.close_coach_billing_withdrawal(uuid,text,boolean)', 'execute') then
    raise exception 'anonymous users must not be able to execute the closure RPC';
  end if;
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, 'closure-refund', true);
    raise exception 'coach unexpectedly closed a withdrawal request';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000992101', true);

do $$
declare
  v_request_id uuid := current_setting('test.closure_request_id')::uuid;
  v_result jsonb;
begin
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, 'closure-refund', true);
    raise exception 'unapproved withdrawal unexpectedly closed';
  exception when object_not_in_prerequisite_state then null;
  end;

  perform public.resolve_coach_billing_withdrawal(v_request_id, 'approved', 'Reintegro completo.');
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, 'closure-refund', false);
    raise exception 'unconfirmed provider cancellation unexpectedly closed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, ' ', true);
    raise exception 'blank refund reference unexpectedly accepted';
  exception when invalid_parameter_value then null;
  end;

  v_result := public.close_coach_billing_withdrawal(v_request_id, '  closure-refund  ', true);
  if v_result->>'status' <> 'approved' or v_result->>'refund_reference' <> 'closure-refund'
    or v_result->>'access_ended_at' is null then
    raise exception 'closure must store the effective end and refund reference';
  end if;
  if v_result <> public.close_coach_billing_withdrawal(v_request_id, 'closure-refund', true) then
    raise exception 'retry must return the original closure';
  end if;
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, 'different-refund', true);
    raise exception 'closed withdrawal unexpectedly accepted another refund';
  exception when object_not_in_prerequisite_state then null;
  end;
end;
$$;

reset role;

do $$
declare
  v_coach_id uuid := '00000000-0000-4000-8000-000000992102';
begin
  if not exists (
    select 1 from public.coaches c join public.coach_billing_accounts a on a.coach_id = c.id
    where c.id = v_coach_id and c.coach_plan = 'standard' and c.next_plan_payment_date is null
      and a.subscription_id = 'closure-original-subscription'
      and a.withdrawal_closed_subscription_id = a.subscription_id and a.subscription_status = 'canceled'
      and not a.cancel_at_period_end and a.paid_through is null
  ) then
    raise exception 'closure must revoke both access projections and preserve subscription identity';
  end if;
  if not exists (
    select 1 from coach_billing_private.withdrawal_resolutions where request_id = current_setting('test.closure_request_id')::uuid
      and closed_by = '00000000-0000-4000-8000-000000992101'
  ) or not exists (
    select 1 from public.coach_billing_invoices where coach_id = v_coach_id
      and provider_invoice_id = 'closure-original-invoice' and status = 'paid' and amount = 1815
  ) then
    raise exception 'closure must preserve financial history and audit the admin';
  end if;
end;
$$;

set local role service_role;

do $$
declare
  v_coach_id uuid := '00000000-0000-4000-8000-000000992102';
  v_invoice jsonb := jsonb_build_object(
    'id', 'closure-late-invoice', 'payment_intent_id', 'closure-late-intent', 'status', 'paid',
    'amount', 1815, 'currency', 'USD', 'created_at', now(), 'period_start', now(), 'period_end', now() + interval '31 days'
  );
  v_snapshot jsonb := jsonb_build_object(
    'status', 'active', 'current_period_start', now(), 'current_period_end', now() + interval '31 days',
    'updated_at', now(), 'cancel_at_period_end', true
  );
begin
  if not public.record_coach_billing_signed_event(
    'closure-late-event', v_coach_id, 'subscription_renewal.succeeded', 'closure-late-invoice',
    'onvo_live', 'closure-original-subscription', v_invoice, v_snapshot, null, null
  ) then raise exception 'late event with a new invoice must retain its financial audit'; end if;

  if not exists (
    select 1 from public.coach_billing_invoices where provider_invoice_id = 'closure-late-invoice' and status = 'paid'
  ) or not exists (
    select 1 from public.coaches c join public.coach_billing_accounts a on a.coach_id = c.id
    where c.id = v_coach_id and c.coach_plan = 'standard' and c.next_plan_payment_date is null
      and a.subscription_status = 'canceled' and a.paid_through is null and not a.cancel_at_period_end
  ) then raise exception 'a late signed payment must not grant access or change the closed subscription state'; end if;

  update public.coach_billing_accounts set subscription_id = 'closure-new-subscription', subscription_status = 'incomplete'
    where coach_id = v_coach_id;

  if not public.record_coach_billing_signed_event(
    'closure-new-event', v_coach_id, 'payment_intent.succeeded', 'closure-new-invoice',
    'onvo_live', 'closure-new-subscription', v_invoice || '{"id":"closure-new-invoice","payment_intent_id":"closure-new-intent"}',
    v_snapshot || '{"cancel_at_period_end":false}', null, null
  ) then raise exception 'a new subscription payment must be recorded'; end if;

  if not exists (
    select 1 from public.coaches c join public.coach_billing_accounts a on a.coach_id = c.id
    where c.id = v_coach_id and c.coach_plan = 'paid' and c.next_plan_payment_date = current_date + 31
      and a.subscription_id = 'closure-new-subscription' and a.subscription_status = 'active'
      and a.paid_through = current_date + 31 and a.withdrawal_closed_subscription_id = 'closure-original-subscription'
  ) then raise exception 'Pro must be granted for an independently verified new payment'; end if;

  begin
    update public.coach_billing_accounts set subscription_id = 'closure-original-subscription'
      where coach_id = v_coach_id;
    raise exception 'stale synchronization unexpectedly restored a closed subscription';
  exception when object_not_in_prerequisite_state then null;
  end;
end;
$$;

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000992102', true);
select set_config('test.stale_closure_id', public.request_coach_billing_withdrawal('closure-new-subscription')->>'id', true);

reset role;
update public.coach_billing_accounts set subscription_id = 'closure-replacement-subscription'
  where coach_id = '00000000-0000-4000-8000-000000992102';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000992101', true);

do $$
declare
  v_request_id uuid := current_setting('test.stale_closure_id')::uuid;
begin
  perform public.resolve_coach_billing_withdrawal(v_request_id, 'approved', 'Solicitud anterior.');
  begin
    perform public.close_coach_billing_withdrawal(v_request_id, 'stale-refund', true);
    raise exception 'an older request changed the replacement subscription';
  exception when object_not_in_prerequisite_state then null;
  end;
  perform public.close_coach_billing_withdrawal(current_setting('test.closure_request_id')::uuid, 'closure-refund', true);
end;
$$;

reset role;
do $$
begin
  if not exists (
    select 1 from public.coaches c join public.coach_billing_accounts a on a.coach_id = c.id
    where c.id = '00000000-0000-4000-8000-000000992102' and c.coach_plan = 'paid'
      and a.subscription_id = 'closure-replacement-subscription' and a.paid_through = current_date + 31
  ) then raise exception 'stale closure or retry changed the replacement entitlement'; end if;
end;
$$;

rollback;
