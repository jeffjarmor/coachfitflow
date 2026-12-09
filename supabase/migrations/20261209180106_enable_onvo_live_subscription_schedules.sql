begin;

alter table public.coach_billing_accounts
  drop constraint coach_billing_accounts_onvo_schedule_check,
  add constraint coach_billing_accounts_onvo_schedule_check check (
    (
      onvo_schedule_id is null
      and onvo_schedule_start_at is null
      and onvo_schedule_request_id is null
      and onvo_schedule_payment_method_id is null
    ) or (
      mode in ('onvo_test', 'onvo_live')
      and customer_id is not null
      and onvo_schedule_start_at is not null
      and onvo_schedule_request_id is not null
      and onvo_schedule_payment_method_id is not null
    )
  );

commit;
