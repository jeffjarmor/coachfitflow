begin;

alter table public.coach_billing_accounts
  add column onvo_schedule_id text,
  add column onvo_schedule_start_at timestamptz,
  add column onvo_schedule_request_id uuid,
  add column onvo_schedule_payment_method_id text,
  add constraint coach_billing_accounts_onvo_schedule_check check (
    (
      onvo_schedule_id is null
      and onvo_schedule_start_at is null
      and onvo_schedule_request_id is null
      and onvo_schedule_payment_method_id is null
    ) or (
      mode = 'onvo_test'
      and customer_id is not null
      and onvo_schedule_start_at is not null
      and onvo_schedule_request_id is not null
      and onvo_schedule_payment_method_id is not null
    )
  );

create unique index coach_billing_accounts_onvo_schedule_idx
  on public.coach_billing_accounts (onvo_schedule_id)
  where onvo_schedule_id is not null;

commit;
