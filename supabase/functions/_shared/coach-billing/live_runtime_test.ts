import {
  deepStrictEqual as assertEquals,
  rejects as assertRejects,
} from "node:assert/strict";
import { BillingRequestError } from "./handler.ts";
import { createRuntimeDependencies } from "./runtime.ts";

const owner = {
  id: "0f710002-2522-4bfd-9290-10204389b171",
  email: "coach@example.org",
  name: "Coach",
};
const liveEnvironment = {
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_ANON_KEY: "anon-fixture",
  SUPABASE_SERVICE_ROLE_KEY: "service-fixture",
  COACH_BILLING_MODE: "onvo_live",
  COACH_BILLING_LIVE_ENABLED: "true",
  COACH_BILLING_LIVE_COACH_IDS: owner.id,
  ONVO_SECRET_KEY: "onvo_live_secret_key_fixture",
  ONVO_PUBLISHABLE_KEY: "onvo_live_publishable_key_fixture",
  ONVO_PRICE_ID: "price-pro",
  ONVO_WEBHOOK_SECRET: "legacy-test-secret-not-for-live",
  BILLING_ALLOWED_ORIGINS: "https://zummith.com",
};
const catalogPrice = {
  id: "price-pro",
  mode: "live",
  type: "recurring",
  isActive: true,
  unitAmount: 1815,
  currency: "USD",
  recurring: { interval: "month", intervalCount: 1 },
};

const manualCoach = { ...owner, coachPlan: "paid", nextPlanPaymentDate: "2099-12-30" };
const scheduleEnvironment = {
  ...liveEnvironment,
  COACH_BILLING_LIVE_SCHEDULES_ENABLED: "true",
  ONVO_SUBSCRIPTION_WEBHOOK_SIGNING_SECRET: "schedule-signing-fixture",
  ONVO_SUBSCRIPTION_WEBHOOK_ACCOUNT_ID: "merchant-live",
};
const scheduleRequest = {
  action: "schedule-subscription" as const,
  paymentMethodId: "pm-live",
  startDate: "2099-12-31",
  priceId: catalogPrice.id,
  amount: catalogPrice.unitAmount,
  currency: catalogPrice.currency,
};

Deno.test("new live schedules require the explicit pilot flag, invitation and signed webhook", async () => {
  const restrictions = [
    { COACH_BILLING_LIVE_SCHEDULES_ENABLED: "false" },
    { COACH_BILLING_LIVE_COACH_IDS: "" },
    { ONVO_SUBSCRIPTION_WEBHOOK_SIGNING_SECRET: "" },
  ];
  for (const override of restrictions) {
    const runtime = createRuntimeDependencies({ ...scheduleEnvironment, ...override }, () => {
      throw new Error("Ineligible enrollments must not access the network");
    });
    await assertRejects(() => runtime.prepareSchedule!(manualCoach), billingFailure("schedule_not_available"));
    await assertRejects(() => runtime.scheduleSubscription!(manualCoach, scheduleRequest), billingFailure("schedule_not_available"));
  }
});

Deno.test("live scheduling checks consent and ownership, stays idempotent, and supports cancellation while paused", async () => {
  let account: Record<string, unknown> | null = null;
  let remoteSchedule: Record<string, unknown> | null = null;
  let providerPosts = 0;
  let foreignMethod = true;
  const fakeFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const payload = options?.body ? JSON.parse(String(options.body)) : null;
    if (path.endsWith("/rpc/claim_coach_billing_operation")) return Response.json("lock");
    if (path.endsWith("/rpc/release_coach_billing_operation")) return Response.json(true);
    if (path.endsWith("/coach_billing_accounts")) {
      if (options?.method === "POST") {
        account = { ...account, ...payload };
        return new Response(null, { status: 201 });
      }
      return Response.json(account ? [account] : []);
    }
    if (path.endsWith("/coach_billing_invoices")) return Response.json([]);
    if (path === "/v1/prices/price-pro") return Response.json(catalogPrice);
    if (path === "/v1/customers") {
      assertEquals(payload, { email: manualCoach.email, name: manualCoach.name });
      return Response.json({ id: "cus-live", mode: "live", accountId: "merchant-live" });
    }
    if (path === "/v1/payment-methods/pm-live") return Response.json({
      id: "pm-live", mode: "live", accountId: "merchant-live", type: "card", status: "active",
      customerId: foreignMethod ? "cus-other" : "cus-live",
    });
    if (path === "/v1/subscription-schedules" && options?.method === "POST") {
      providerPosts++;
      assertEquals(payload.customerId, "cus-live");
      assertEquals(payload.defaultPaymentMethodId, "pm-live");
      assertEquals(payload.phases[0], { startDate: "2099-12-31T06:00:00.000Z", items: [{ priceId: "price-pro", quantity: 1 }] });
      assertEquals(new Headers(options.headers).get("idempotency-key"), payload.metadata.zummithScheduleRequest);
      remoteSchedule = { ...payload, id: "schedule-live", mode: "live", accountId: "merchant-live", status: "not_started", subscriptionId: null, startDate: payload.phases[0].startDate };
      return Response.json(remoteSchedule);
    }
    if (path === "/v1/subscription-schedules/schedule-live") return Response.json(remoteSchedule);
    if (path === "/v1/subscription-schedules/schedule-live/cancel") {
      remoteSchedule = { ...remoteSchedule, status: "canceled" };
      return Response.json(remoteSchedule);
    }
    throw new Error(`Unexpected request ${options?.method} ${path}`);
  };
  const runtime = createRuntimeDependencies(scheduleEnvironment, fakeFetch);
  const prepared = await runtime.prepareSchedule!(manualCoach) as { canScheduleSubscription: boolean; scheduledStartDate: string; scheduleCustomerId: string };
  assertEquals(prepared.canScheduleSubscription, true);
  assertEquals(prepared.scheduledStartDate, scheduleRequest.startDate);
  assertEquals(prepared.scheduleCustomerId, "cus-live");
  await assertRejects(() => runtime.scheduleSubscription!(manualCoach, { ...scheduleRequest, amount: undefined }), billingFailure("schedule_details_changed"));
  await assertRejects(() => runtime.scheduleSubscription!(manualCoach, { ...scheduleRequest, currency: "CRC" }), billingFailure("schedule_details_changed"));
  await assertRejects(() => runtime.scheduleSubscription!(manualCoach, scheduleRequest), billingFailure("payment_method_not_owned"));
  foreignMethod = false;
  const expected = { status: "not_started", startDate: scheduleRequest.startDate };
  const first = await runtime.scheduleSubscription!(manualCoach, scheduleRequest) as { schedule: unknown; subscription: unknown };
  assertEquals(first.schedule, expected);
  assertEquals(first.subscription, null);
  assertEquals((await runtime.scheduleSubscription!(manualCoach, scheduleRequest) as { schedule: unknown }).schedule, expected);
  assertEquals(providerPosts, 1);

  const paused = createRuntimeDependencies({ ...scheduleEnvironment, COACH_BILLING_LIVE_SCHEDULES_ENABLED: "false", COACH_BILLING_LIVE_COACH_IDS: "" }, fakeFetch);
  const visible = await paused.status(manualCoach) as { schedule: unknown; canScheduleSubscription?: boolean };
  assertEquals(visible.schedule, expected);
  assertEquals(visible.canScheduleSubscription, undefined);
  await paused.cancelSchedule!(manualCoach);
  assertEquals((account as Record<string, unknown> | null)?.onvo_schedule_id, null);
  assertEquals(providerPosts, 1);
});

Deno.test("live activation while paused reconciles the approved amount and retries until the paid invoice can be recorded", async () => {
  const activePeriodStart = "2099-12-31T06:00:00.000Z";
  const activePeriodEnd = "2100-01-31T06:00:00.000Z";
  const scheduleId = "schedule-live";
  const environment = { ...scheduleEnvironment, COACH_BILLING_LIVE_SCHEDULES_ENABLED: "false", COACH_BILLING_LIVE_COACH_IDS: "" };
  let account: Record<string, unknown> = {
    coach_id: manualCoach.id, mode: "onvo_live", customer_id: "cus-live", subscription_id: null,
    onvo_schedule_id: scheduleId, onvo_schedule_request_id: "request-live", onvo_schedule_start_at: activePeriodStart,
    onvo_schedule_payment_method_id: "pm-live", plan_amount: 1815, plan_currency: "USD", plan_price_id: "price-pro",
  };
  const remote = {
    ...subscription, status: "active", paymentMethodId: "pm-live", currentPeriodStart: activePeriodStart, currentPeriodEnd: activePeriodEnd,
    metadata: { onvoSubscriptionScheduleId: scheduleId },
  };
  let paidAmount = 1820;
  const invoice = () => ({ ...paidInvoice, periodStart: activePeriodStart, periodEnd: activePeriodEnd, total: paidAmount });
  const intent = () => ({ ...paymentIntent, amount: paidAmount, receivedAmount: paidAmount });
  let released = false;
  const paidWrites: number[] = [];
  const runtime = createRuntimeDependencies(environment, async (input, options) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const payload = options?.body ? JSON.parse(String(options.body)) : null;
    if (path.endsWith("/rpc/claim_coach_billing_operation")) return Response.json("lock");
    if (path.endsWith("/rpc/release_coach_billing_operation")) return Response.json(true);
    if (path.endsWith("/coach_billing_events")) return Response.json([]);
    if (path.endsWith("/coach_billing_accounts")) {
      if (options?.method === "POST") {
        account = { ...account, ...payload };
        return new Response(null, { status: 201 });
      }
      return Response.json(url.searchParams.has("subscription_id") && !account.subscription_id ? [] : [account]);
    }
    if (path.endsWith("/rpc/record_coach_billing_invoice")) {
      if (payload.p_status === "paid") {
        paidWrites.push(payload.p_amount);
        account.paid_through = "2100-01-31";
      }
      return Response.json(true);
    }
    if (path === `/v1/subscription-schedules/${scheduleId}/release`) released = true;
    if (path.startsWith(`/v1/subscription-schedules/${scheduleId}`)) return Response.json({
      id: scheduleId, mode: "live", customerId: "cus-live", defaultPaymentMethodId: "pm-live", startDate: activePeriodStart,
      metadata: { zummithScheduleRequest: "request-live" }, phases: [{ items: remote.items }],
      status: released ? "released" : "active", subscriptionId: released ? null : remote.id,
    });
    if (path === "/v1/subscriptions/sub-live") return Response.json(remote);
    if (path === "/v1/invoices") return Response.json({ data: [invoice()] });
    if (path === "/v1/invoices/invoice-live") return Response.json(invoice());
    if (path === "/v1/payment-intents/intent-live") return Response.json(intent());
    if (path === "/v1/payment-methods/pm-live") return Response.json({ id: "pm-live", mode: "live", customerId: "cus-live", status: "active" });
    throw new Error(`Unexpected request ${options?.method} ${path}`);
  });
  const identity = { mode: "live" as const, accountId: "merchant-live", createdAt: activePeriodStart };
  await assertRejects(() => runtime.receiveSignedWebhook({ ...identity, id: "evt-renewal", type: "subscription_renewal.succeeded",
    data: { invoiceId: "invoice-live", paymentIntentId: "intent-live", subscriptionId: remote.id } }),
  billingFailure("subscription_not_available"));
  const activation = { ...identity, id: "evt-activation", type: "subscription_schedule.activated" as const,
    data: { id: scheduleId, customerId: "cus-live", subscriptionId: remote.id } };
  await assertRejects(() => runtime.receiveSignedWebhook(activation), billingFailure("onvo_payment_mismatch"));
  assertEquals(paidWrites, []);
  assertEquals(account.onvo_schedule_id, scheduleId);
  paidAmount = 1815;
  assertEquals(await runtime.receiveSignedWebhook(activation), { received: true, reconciled: true });
  assertEquals(await runtime.receiveSignedWebhook(activation), { received: true, ignored: true });
  assertEquals(account.onvo_schedule_id, null);
  assertEquals(account.subscription_id, remote.id);
  assertEquals(paidWrites, [1815]);
});
const subscription = {
  id: "sub-live",
  mode: "live",
  customerId: "cus-live",
  status: "incomplete",
  items: [{ priceId: "price-pro", quantity: 1 }],
};
const paidInvoice = {
  id: "invoice-live",
  customerId: "cus-live",
  mode: "live",
  subscriptionId: "sub-live",
  status: "paid",
  paymentIntentId: "intent-live",
  total: 1815,
  currency: "USD",
  createdAt: "2099-01-01T00:00:00Z",
  periodStart: "2099-01-01T00:00:00Z",
  periodEnd: "2099-02-01T00:00:00Z",
};
const paymentIntent = {
  id: "intent-live",
  mode: "live",
  status: "succeeded",
  amount: 1815,
  receivedAmount: 1815,
  currency: "USD",
  customer: { id: "cus-live" },
  captureMethod: "automatic",
};
const openInvoice = { ...paidInvoice, status: "open" };
const pendingIntent = {
  ...paymentIntent,
  status: "requires_action",
  receivedAmount: 0,
};
const incompleteAccount = {
  coach_id: owner.id,
  mode: "onvo_live",
  subscription_id: "sub-live",
  subscription_status: "incomplete",
  customer_id: "cus-live",
  paid_through: null,
  plan_price_id: "price-pro",
  plan_amount: 1815,
  plan_currency: "USD",
};

function billingFailure(code: string) {
  return (error: unknown) =>
    error instanceof BillingRequestError && error.code === code;
}

Deno.test("test-mode credentials cannot grant access on Zummith production targets", async () => {
  const testEnvironment = {
    SUPABASE_URL: "https://staging.supabase.co",
    SUPABASE_ANON_KEY: "anon-fixture",
    SUPABASE_SERVICE_ROLE_KEY: "service-fixture",
    ONVO_SECRET_KEY: "onvo_test_secret_key_fixture",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture",
    ONVO_PRICE_ID: "price-test",
    BILLING_ALLOWED_ORIGINS: "https://staging-zummith.com",
    ONVO_WEBHOOK_SECRET: "legacy-test-secret",
  };
  const productionTargets: Record<string, string>[] = [
    { SUPABASE_URL: "https://bzhqprxolseyxuuwodqs.supabase.co" },
    { BILLING_ALLOWED_ORIGINS: "https://www.zummith.com" },
    { ENVIRONMENT: "production" },
    { DENO_DEPLOYMENT_ID: "bzhqprxolseyxuuwodqs_function_version" },
  ];
  for (const productionTarget of productionTargets) {
    const deps = createRuntimeDependencies({
      ...testEnvironment,
      ...productionTarget,
    }, () => {
      throw new Error("Test billing must not access production");
    });
    assertEquals(
      (await deps.status(owner) as { configured: boolean }).configured,
      false,
    );
    await assertRejects(
      () => deps.subscribe(owner),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.cancel(owner),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.reconcile(owner),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.changePaymentMethod(owner, "pm-test"),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.receiveWebhook("event", "subscription.renewal.succeeded", {}),
      billingFailure("webhook_not_configured"),
    );
  }
  assertEquals(
    createRuntimeDependencies(testEnvironment).webhookSecret,
    "legacy-test-secret",
  );
});

Deno.test("live requires enabled mode, exact HTTPS hosts and matching keys before accessing any network", async () => {
  for (
    const override of [
      { COACH_BILLING_LIVE_ENABLED: "false" },
      { SUPABASE_URL: "http://127.0.0.1:54321" },
      { SUPABASE_URL: "https://127.0.0.1:54321" },
      { BILLING_ALLOWED_ORIGINS: "" },
      { BILLING_ALLOWED_ORIGINS: "https://zummith.com,http://localhost:4200" },
      { ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture" },
      { ONVO_SECRET_KEY: "onvo_test_secret_key_fixture" },
      { ONVO_PRICE_ID: "" },
    ]
  ) {
    const deps = createRuntimeDependencies(
      { ...liveEnvironment, ...override },
      () => {
        throw new Error("Disabled billing must not access the network");
      },
    );
    assertEquals(
      (await deps.status(owner) as { configured: boolean }).configured,
      false,
    );
    await assertRejects(
      () => deps.subscribe(owner),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.cancel(owner),
      billingFailure("billing_not_configured"),
    );
    await assertRejects(
      () => deps.reconcile(owner),
      billingFailure("billing_not_configured"),
    );
  }
});

function liveFixture(
  invited: boolean,
  initialAccount: Record<string, unknown> | null = null,
) {
  let account = initialAccount;
  let price: unknown = catalogPrice;
  let intent: unknown = paymentIntent;
  let invoices: unknown[] = [];
  let remote = subscription;
  const calls: string[] = [];
  const recorded: Record<string, unknown>[] = [];
  const deps = createRuntimeDependencies({
    ...liveEnvironment,
    COACH_BILLING_LIVE_COACH_IDS: invited ? owner.id : "",
  }, (input, request) => {
    const url = new URL(String(input));
    const method = request?.method ?? "GET";
    const body = request?.body ? JSON.parse(String(request.body)) : null;
    const json = (data: unknown, status = 200) =>
      Promise.resolve(Response.json(data, { status }));
    calls.push(`${method} ${url.pathname}`);
    if (url.hostname === "api.onvopay.com") {
      assertEquals(
        new Headers(request?.headers).get("authorization"),
        `Bearer ${liveEnvironment.ONVO_SECRET_KEY}`,
      );
      assertEquals(request?.redirect, "error");
    }
    switch (`${method} ${url.pathname}`) {
      case "POST /rest/v1/rpc/claim_coach_billing_operation":
        return json("operation-claim");
      case "POST /rest/v1/rpc/release_coach_billing_operation":
        return json(true);
      case "GET /rest/v1/coach_billing_accounts":
        return json(account ? [account] : []);
      case "POST /rest/v1/coach_billing_accounts":
        account = { ...account, ...body };
        return Promise.resolve(new Response(null, { status: 201 }));
      case "GET /rest/v1/coach_billing_invoices":
        assertEquals(url.searchParams.get("provider"), "eq.onvo_live");
        return json([]);
      case "POST /rest/v1/rpc/record_coach_billing_invoice":
        recorded.push(body);
        if (account && body.p_status === "paid") {
          account.paid_through = body.p_period_end.slice(0, 10);
        }
        return json(true);
      case "GET /v1/prices/price-pro":
        return json(price);
      case "POST /v1/customers":
        return json({ id: "cus-live", mode: "live" }, 201);
      case "GET /v1/subscriptions":
        return json({ data: [] });
      case "POST /v1/subscriptions":
        assertEquals(body.paymentBehavior, "allow_incomplete");
        assertEquals(body.items, [{ priceId: "price-pro", quantity: 1 }]);
        assertEquals(body.paymentMethodId, undefined);
        assertEquals(account?.customer_id, "cus-live");
        assertEquals(account?.subscription_create_pending, true);
        return json(remote, 201);
      case "GET /v1/subscriptions/sub-live":
        return json(remote);
      case "POST /v1/subscriptions/sub-live":
        assertEquals(body, { cancelAtPeriodEnd: true });
        return json({ ...remote, cancelAtPeriodEnd: true });
      case "GET /v1/invoices":
        return json({ data: invoices });
      case "GET /v1/payment-intents/intent-live":
        return json(intent);
      default:
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    }
  });
  return {
    deps,
    calls,
    recorded,
    setPrice: (value: unknown) => {
      price = value;
    },
    setPayment: (value: unknown, rows: unknown[]) => {
      intent = value;
      invoices = rows;
    },
    setStatus: (status: string) => {
      remote = { ...remote, status };
    },
  };
}

Deno.test("a live invitation gates checkout while an existing customer can cancel with sales paused", async () => {
  const fixture = liveFixture(false, {
    coach_id: owner.id,
    mode: "onvo_live",
    subscription_id: "sub-live",
    subscription_status: "incomplete",
    customer_id: "cus-live",
    plan_price_id: "price-pro",
    plan_amount: 1815,
    plan_currency: "USD",
  });
  assertEquals(fixture.deps.webhookSecret, "");
  await assertRejects(
    () =>
      fixture.deps.receiveWebhook(
        "event",
        "subscription.renewal.succeeded",
        {},
      ),
    billingFailure("webhook_not_configured"),
  );
  await assertRejects(
    () => fixture.deps.subscribe(owner),
    billingFailure("billing_invite_required"),
  );
  assertEquals(fixture.calls.length, 0);
  const snapshot = await fixture.deps.status(owner) as {
    configured: boolean;
    canSubscribe: boolean;
    checkout: unknown;
  };
  assertEquals(
    [snapshot.configured, snapshot.canSubscribe, snapshot.checkout],
    [true, false, null],
  );
  const canceled = await fixture.deps.cancel(owner) as {
    subscription: { cancelAtPeriodEnd: boolean };
  };
  assertEquals(canceled.subscription.cancelAtPeriodEnd, true);
  assertEquals(fixture.calls.filter((call) => call.includes("/prices/")), []);
  const newOwner = liveFixture(false);
  assertEquals(
    (await newOwner.deps.status(owner) as { configured: boolean }).configured,
    false,
  );
  assertEquals(newOwner.calls.some((call) => call.includes(" /v1/")), false);
});

Deno.test("live checkout uses the verified monthly price, saves only live payment proof, and isolates sandbox data", async () => {
  const fixture = liveFixture(true);
  for (
    const price of [{ ...catalogPrice, mode: "test" }, {
      ...catalogPrice,
      unitAmount: 0,
    }]
  ) {
    fixture.setPrice(price);
    await assertRejects(
      () => fixture.deps.subscribe(owner),
      billingFailure("onvo_price_mismatch"),
    );
  }
  assertEquals(fixture.calls.includes("POST /v1/customers"), false);
  fixture.setPrice(catalogPrice);
  const result = await fixture.deps.subscribe(owner) as {
    canSubscribe: boolean;
    checkout: unknown;
  };
  assertEquals(result.canSubscribe, true);
  assertEquals(result.checkout, {
    customerId: "cus-live",
    subscriptionId: "sub-live",
    mode: "onvo_live",
    publishableKey: liveEnvironment.ONVO_PUBLISHABLE_KEY,
  });
  assertEquals(fixture.recorded.length, 0);
  fixture.setStatus("active");
  fixture.setPayment({ ...paymentIntent, mode: "test" }, [paidInvoice]);
  await assertRejects(
    () => fixture.deps.reconcile(owner),
    billingFailure("onvo_payment_mismatch"),
  );
  fixture.setPayment({ ...paymentIntent, receivedAmount: 100 }, [paidInvoice]);
  await assertRejects(
    () => fixture.deps.reconcile(owner),
    billingFailure("onvo_payment_mismatch"),
  );
  assertEquals(fixture.recorded.length, 0);
  fixture.setPayment(paymentIntent, [paidInvoice]);
  const settled = await fixture.deps.reconcile(owner) as {
    subscription: { paidThrough: string };
  };
  assertEquals(settled.subscription.paidThrough, "2099-02-01");
  assertEquals(fixture.recorded[0]?.p_provider, "onvo_live");

  const sandboxAccount = liveFixture(true, {
    coach_id: owner.id,
    mode: "onvo_test",
  });
  await assertRejects(
    () => sandboxAccount.deps.subscribe(owner),
    billingFailure("billing_mode_mismatch"),
  );
  assertEquals(
    sandboxAccount.calls.some((call) => call.includes(" /v1/")),
    false,
  );
});

Deno.test("live reconciliation holds an unpaid bank challenge and keeps the existing subscription", async () => {
  const fixture = liveFixture(true, incompleteAccount);
  fixture.setPayment(pendingIntent, [openInvoice]);

  for (const action of ["status", "reconcile", "subscribe"] as const) {
    const snapshot = await fixture.deps[action](owner) as {
      nextAction: unknown;
      checkout: unknown;
      paymentPendingVerification?: boolean;
      subscription: { id: string; status: string; paidThrough: string | null };
    };
    assertEquals(snapshot.nextAction, null);
    assertEquals(snapshot.checkout, null);
    assertEquals(snapshot.paymentPendingVerification, true);
    assertEquals(snapshot.subscription.id, "sub-live");
    assertEquals(snapshot.subscription.status, "incomplete");
    assertEquals(snapshot.subscription.paidThrough, null);
  }
  assertEquals(fixture.calls.includes("GET /v1/payment-intents/intent-live"), true);
  assertEquals(fixture.recorded.every((invoice) => invoice.p_status === "open"), true);
  assertEquals(fixture.calls.filter((call) => call.startsWith("POST /v1/")), []);
});

Deno.test("a captured live payment on an open invoice disables checkout until settlement", async () => {
  const fixture = liveFixture(true, incompleteAccount);
  fixture.setPayment(paymentIntent, [openInvoice]);

  for (const action of ["status", "reconcile", "subscribe"] as const) {
    const snapshot = await fixture.deps[action](owner) as {
      paymentPendingSettlement?: boolean;
      checkout: unknown;
      nextAction: unknown;
      subscription: { status: string; paidThrough: string | null };
    };
    assertEquals(snapshot.paymentPendingSettlement, true);
    assertEquals(snapshot.checkout, null);
    assertEquals(snapshot.nextAction, null);
    assertEquals(snapshot.subscription.status, "incomplete");
    assertEquals(snapshot.subscription.paidThrough, null);
  }
  assertEquals(fixture.recorded.map((invoice) => invoice.p_status), ["open", "open", "open"]);
  assertEquals(fixture.calls.filter((call) => call.startsWith("POST /v1/")), []);
});

Deno.test("an uncaptured live decline keeps the same checkout usable", async () => {
  const fixture = liveFixture(true, incompleteAccount);
  fixture.setPayment({ ...paymentIntent, status: "requires_payment_method", receivedAmount: 0 }, [openInvoice]);

  const snapshot = await fixture.deps.reconcile(owner) as {
    paymentPendingSettlement?: boolean;
    checkout: { subscriptionId: string };
    nextAction: unknown;
  };
  assertEquals(snapshot.paymentPendingSettlement, undefined);
  assertEquals(snapshot.checkout.subscriptionId, "sub-live");
  assertEquals(snapshot.nextAction, null);
  assertEquals(fixture.calls.filter((call) => call.startsWith("POST /v1/")), []);
});

Deno.test("live reconciliation hides actions that do not match one unpaid first invoice", async () => {
  for (const intent of [
    paymentIntent,
    { ...pendingIntent, customer: { id: "cus-other" } },
    { ...pendingIntent, id: "intent-other" },
    { ...pendingIntent, invoiceId: "invoice-other" },
    { ...pendingIntent, subscriptionId: "sub-other" },
    { ...pendingIntent, mode: "test" },
    { ...pendingIntent, amount: 1915 },
    { ...pendingIntent, currency: "CRC" },
    { ...pendingIntent, receivedAmount: 1815 },
  ]) {
    const fixture = liveFixture(true, incompleteAccount);
    fixture.setPayment(intent, [openInvoice]);
    const result = await fixture.deps.reconcile(owner) as { nextAction: unknown };
    assertEquals(result.nextAction, null);
  }

  for (const invoices of [
    [openInvoice, { ...openInvoice, id: "invoice-other" }],
    [{ ...openInvoice, total: 1915 }],
  ]) {
    const fixture = liveFixture(true, incompleteAccount);
    fixture.setPayment(pendingIntent, invoices);
    const result = await fixture.deps.reconcile(owner) as { nextAction: unknown };
    assertEquals(result.nextAction, null);
    assertEquals(fixture.calls.includes("GET /v1/payment-intents/intent-live"), false);
  }

  const uninvited = liveFixture(false, incompleteAccount);
  uninvited.setPayment(pendingIntent, [openInvoice]);
  const result = await uninvited.deps.reconcile(owner) as { nextAction: unknown };
  assertEquals(result.nextAction, null);
  assertEquals(uninvited.calls.includes("GET /v1/payment-intents/intent-live"), false);

  const alreadyPaid = liveFixture(true, { ...incompleteAccount, paid_through: "2099-02-01" });
  alreadyPaid.setPayment(pendingIntent, [openInvoice]);
  const paidResult = await alreadyPaid.deps.reconcile(owner) as { nextAction: unknown };
  assertEquals(paidResult.nextAction, null);
  assertEquals(alreadyPaid.calls.includes("GET /v1/payment-intents/intent-live"), false);
});
