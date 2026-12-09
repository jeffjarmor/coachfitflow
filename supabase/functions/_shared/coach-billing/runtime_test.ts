import {
  createRuntimeDependencies,
  firstAutomaticChargeAt,
  hasActiveLegacyPaidAccess,
  invoiceMatchesSubscription,
  paymentIntentConfirmsInvoice,
} from "./runtime.ts";

function assertEquals(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

Deno.test("simulator requires explicit local mode and a local or internal Docker Supabase host", () => {
  const local = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321",
    COACH_BILLING_MODE: "simulator",
    COACH_BILLING_LOCAL_SIMULATOR: "true",
  }, fetch);
  assertEquals(local.localSimulatorAllowed, true);
  const remote = createRuntimeDependencies({
    SUPABASE_URL: "https://example.supabase.co",
    COACH_BILLING_MODE: "simulator",
    COACH_BILLING_LOCAL_SIMULATOR: "true",
  }, fetch);
  assertEquals(remote.localSimulatorAllowed, false);
  const deployed = createRuntimeDependencies({
    SUPABASE_URL: "http://kong:8000",
    COACH_BILLING_MODE: "simulator",
    COACH_BILLING_LOCAL_SIMULATOR: "true",
    DENO_DEPLOYMENT_ID: "deployment-1",
  }, fetch);
  assertEquals(deployed.localSimulatorAllowed, false);
  const withLiveKeys = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321",
    COACH_BILLING_MODE: "simulator",
    COACH_BILLING_LOCAL_SIMULATOR: "true",
    ONVO_SECRET_KEY: "onvo_live_secret_key_rejected",
  }, fetch);
  assertEquals(withLiveKeys.localSimulatorAllowed, false);
});

Deno.test("rejects unknown billing modes instead of silently switching drivers", () => {
  let rejected = false;
  try {
    createRuntimeDependencies({ SUPABASE_URL: "http://127.0.0.1:54321", COACH_BILLING_MODE: "live" }, fetch);
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true);
});

Deno.test("refuses live ONVO keys before any provider request", async () => {
  let providerCalls = 0;
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test",
    ONVO_SECRET_KEY: "onvo_live_secret_key_not-allowed",
    ONVO_PUBLISHABLE_KEY: "onvo_live_publishable_key_not-allowed",
    ONVO_PRICE_ID: "price-test",
  }, async (input) => {
    const url = String(input);
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify("claim-1"));
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true");
    if (url.startsWith("https://api.onvopay.com/")) providerCalls++;
    throw new Error("unexpected network request");
  });
  let rejected = false;
  try {
    await deps.status({ id: "coach-1", email: null, name: null });
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true);
  assertEquals(providerCalls, 0);
});

Deno.test("active legacy Pro access blocks overlapping billing through its existing paid date", () => {
  assertEquals(hasActiveLegacyPaidAccess("paid", "2026-11-03", "2026-11-03"), true);
  assertEquals(hasActiveLegacyPaidAccess("paid", "2026-11-02", "2026-11-03"), false);
  assertEquals(hasActiveLegacyPaidAccess("standard", "2026-11-30", "2026-11-03"), false);
  assertEquals(hasActiveLegacyPaidAccess("paid", null, "2026-11-03"), false);
});

Deno.test("a manual Pro renewal starts after the inclusive Costa Rica date", () => {
  const owner = { id: "coach-1", name: null, email: null, coachPlan: "paid", nextPlanPaymentDate: "2026-12-30" };
  const beforeMidnight = new Date("2026-12-31T05:59:59.000Z");
  assertEquals(firstAutomaticChargeAt(owner, beforeMidnight), "2026-12-31T06:00:00.000Z");
  assertEquals(firstAutomaticChargeAt(owner, new Date("2026-12-31T06:00:00.000Z")), null);
  assertEquals(firstAutomaticChargeAt({ ...owner, nextPlanPaymentDate: "2026-12-31" }, beforeMidnight), "2027-01-01T06:00:00.000Z");
  assertEquals(firstAutomaticChargeAt({ ...owner, nextPlanPaymentDate: "2027-02-30" }, beforeMidnight), null);
  assertEquals(firstAutomaticChargeAt({ ...owner, coachPlan: "standard" }, beforeMidnight), null);
});

Deno.test("scheduled enrollments reject live, hosted test and test projects with live keys before network access", async () => {
  const base = {
    SUPABASE_URL: "http://127.0.0.1:54321",
    COACH_BILLING_MODE: "onvo_test",
    ONVO_SECRET_KEY: "onvo_test_secret_key_fixture",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture",
    ONVO_PRICE_ID: "price_fixture",
  };
  const restrictedEnvironments: Record<string, string>[] = [
    { SUPABASE_URL: "https://stage.supabase.co" },
    { COACH_BILLING_MODE: "onvo_live" },
    { ONVO_SECRET_KEY: "onvo_live_secret_key_fixture" },
    { DENO_DEPLOYMENT_ID: "hosted" },
  ];
  for (const changes of restrictedEnvironments) {
    let calls = 0;
    const runtime = createRuntimeDependencies({ ...base, ...changes }, () => {
      calls++;
      return Promise.reject(new Error("unexpected request"));
    });
    try {
      await runtime.prepareSchedule!({ id: "coach-1", email: null, name: null });
      throw new Error("expected local-only rejection");
    } catch (error) {
      assertEquals((error as { code?: string }).code, "schedule_not_available");
    }
    assertEquals(calls, 0);
  }
});

Deno.test("invoice reconciliation requires matching test subscription, customer, and paid intent", () => {
  const account = { subscription_id: "sub-1", customer_id: "cus-1" } as never;
  const invoice = {
    mode: "test", subscriptionId: "sub-1", customerId: "cus-1",
    paymentIntentId: "pi-1", total: 1000, currency: "CRC",
  };
  const intent = {
    id: "pi-1", mode: "test", status: "succeeded", customerId: "cus-1", amount: 1000, currency: "CRC",
  };
  assertEquals(invoiceMatchesSubscription(invoice, account), true);
  assertEquals(paymentIntentConfirmsInvoice(intent, invoice, account), true);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, receivedAmount: 600 }, invoice, account), false);
  assertEquals(invoiceMatchesSubscription({ ...invoice, mode: "live" }, account), false);
  assertEquals(invoiceMatchesSubscription({ ...invoice, subscriptionId: "sub-other" }, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, amount: 999 }, invoice, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, status: "processing" }, invoice, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, customerId: "cus-other" }, invoice, account), false);
});

Deno.test("subscribe rejects legacy Pro before contacting ONVO and releases its operation claim", async () => {
  const calls: string[] = [];
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test",
    ONVO_SECRET_KEY: "onvo_test_secret_key_test",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_test",
    ONVO_PRICE_ID: "price-test",
  }, async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify("claim-1"), { status: 200 });
    if (url.includes("/rest/v1/coach_billing_accounts?")) return new Response("[]", { status: 200 });
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true", { status: 200 });
    throw new Error(`Unexpected request ${url} ${init?.method}`);
  });
  let status = 0;
  let code = "";
  try {
    await deps.subscribe({ id: "coach-legacy", email: null, name: null, coachPlan: "paid", nextPlanPaymentDate: "2099-12-31" });
  } catch (error) {
    status = (error as { status?: number }).status ?? 0;
    code = (error as { code?: string }).code ?? "";
  }
  assertEquals(status, 409);
  assertEquals(code, "legacy_pro_active");
  assertEquals(calls.some((url) => url.startsWith("https://api.onvopay.com/")), false);
  assertEquals(calls.some((url) => url.endsWith("/rpc/release_coach_billing_operation")), true);
});

Deno.test("rejects another customer's ONVO payment method before subscription update or persistence", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const account = {
    coach_id: "coach-1", mode: "onvo_test", customer_id: "cus-owner", subscription_id: "sub-owner",
    subscription_status: "active", payment_method_id: "pm-old", payment_method_brand: "Visa",
    payment_method_last4: "4242", payment_method_exp_month: 12, payment_method_exp_year: 2030,
    cancel_at_period_end: false, paid_through: null, plan_price_id: "price-1", plan_name: "Pro",
    plan_amount: 1000, plan_currency: "CRC", plan_interval: "month", plan_interval_count: 1,
  };
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_test",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_test", ONVO_PRICE_ID: "price-1",
  }, async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify("claim-1"));
    if (url.includes("/rest/v1/coach_billing_accounts?")) return new Response(JSON.stringify([account]));
    if (url.endsWith("/prices/price-1")) return new Response(JSON.stringify({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1000, currency: "CRC", recurring: { interval: "month", intervalCount: 1 } }));
    if (url.endsWith("/payment-methods/pm-foreign")) return new Response(JSON.stringify({ id: "pm-foreign", customerId: "cus-other", mode: "test", status: "active", type: "card" }));
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true");
    throw new Error(`Unexpected request ${method} ${url}`);
  });
  let status = 0;
  try {
    await deps.changePaymentMethod({ id: "coach-1", email: null, name: null }, "pm-foreign");
  } catch (error) {
    status = (error as { status?: number }).status ?? 0;
  }
  assertEquals(status, 403);
  assertEquals(calls.some((call) => call.url.includes("/subscriptions/sub-owner") && call.method === "POST"), false);
  assertEquals(calls.some((call) => call.url.includes("/rest/v1/coach_billing_accounts?") && call.method === "POST"), false);
});

Deno.test("scheduled cancellation updates the existing test subscription at period end", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const account = {
    coach_id: "coach-1", mode: "onvo_test", customer_id: "cus-owner", subscription_id: "sub-owner",
    subscription_status: "active", payment_method_id: "pm-owner", payment_method_brand: "Visa",
    payment_method_last4: "4242", payment_method_exp_month: 12, payment_method_exp_year: 2030,
    cancel_at_period_end: false, cancel_at: null, canceled_at: null, current_period_start: null,
    current_period_end: "2026-12-01T00:00:00.000Z", paid_through: "2026-12-01", plan_price_id: "price-1",
    plan_name: "Pro", plan_amount: 1000, plan_currency: "CRC", plan_interval: "month", plan_interval_count: 1,
  };
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_test",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_test", ONVO_PRICE_ID: "price-1",
  }, async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify("claim-1"));
    if (url.includes("/rest/v1/coach_billing_accounts?") && method === "GET") return new Response(JSON.stringify([account]));
    if (url.endsWith("/prices/price-1")) return new Response(JSON.stringify({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1000, currency: "CRC", recurring: { interval: "month", intervalCount: 1 } }));
    if (url.endsWith("/subscriptions/sub-owner") && method === "POST") return new Response(JSON.stringify({ id: "sub-owner", customerId: "cus-owner", mode: "test", status: "active", cancelAtPeriodEnd: true, currentPeriodEnd: account.current_period_end }));
    if (url.includes("/rest/v1/coach_billing_accounts?") && method === "POST") return new Response(null, { status: 204 });
    if (url.includes("/rest/v1/coach_billing_invoices?")) return new Response("[]");
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true");
    throw new Error(`Unexpected request ${method} ${url}`);
  });
  const snapshot = await deps.cancel({ id: "coach-1", email: null, name: null }) as { subscription: { cancelAtPeriodEnd: boolean; currentPeriodEnd: string } };
  const update = calls.find((call) => call.url.endsWith("/subscriptions/sub-owner") && call.method === "POST");
  assertEquals(JSON.parse(update?.body ?? "{}"), { cancelAtPeriodEnd: true });
  assertEquals(snapshot.subscription.cancelAtPeriodEnd, true);
  assertEquals(snapshot.subscription.currentPeriodEnd, account.current_period_end);
});

Deno.test("ambiguous ONVO create response remains pending and never creates a second subscription", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  let account: Record<string, unknown> | null = null;
  let subscriptionPosts = 0;
  let claimId = 0;
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_test",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_test", ONVO_PRICE_ID: "price-1",
  }, async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify(`claim-${++claimId}`));
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true");
    if (url.includes("/rest/v1/coach_billing_accounts?")) {
      if (method === "GET") return new Response(JSON.stringify(account ? [account] : []));
      const patch = JSON.parse(String(init?.body));
      account = { ...(account ?? {}), ...patch };
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/prices/price-1")) return new Response(JSON.stringify({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1000, currency: "CRC", recurring: { interval: "month", intervalCount: 1 } }));
    if (url.includes("/customers?email=")) return new Response(JSON.stringify({ data: [] }));
    if (url.endsWith("/customers") && method === "POST") return new Response(JSON.stringify({ id: "cus-owner", email: "owner@example.test", mode: "test" }));
    if (url.includes("/subscriptions?customerId=")) return new Response(JSON.stringify({ data: [] }));
    if (url.endsWith("/subscriptions") && method === "POST") {
      subscriptionPosts++;
      if (subscriptionPosts === 1) throw new Error("response lost after ONVO may have accepted the request");
      return new Response(JSON.stringify({ id: "sub-duplicate", customerId: "cus-owner", mode: "test", status: "incomplete" }));
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  });
  const owner = { id: "coach-1", email: "owner@example.test", name: "Owner" };
  for (let attempt = 0; attempt < 2; attempt++) {
    let code = "";
    try { await deps.subscribe(owner); }
    catch (error) { code = (error as { code?: string }).code ?? ""; }
    assertEquals(code, attempt === 0 ? "" : "subscription_creation_pending");
  }
  assertEquals(subscriptionPosts, 1);
  const savedAccount = account as Record<string, unknown> | null;
  assertEquals(savedAccount?.subscription_create_pending, true);
  assertEquals(savedAccount?.customer_id, "cus-owner");
  assertEquals(calls.filter((call) => call.url.endsWith("/rpc/release_coach_billing_operation")).length, 2);
});

Deno.test("simulator preserves legacy Pro, handles empty PostgREST 201 upserts, and resumes scheduled cancellation", async () => {
  let account: Record<string, unknown> | null = null;
  let claimId = 0;
  const writes: Record<string, unknown>[] = [];
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "simulator", COACH_BILLING_LOCAL_SIMULATOR: "true",
  }, async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/rpc/claim_coach_billing_operation")) return new Response(JSON.stringify(`claim-${++claimId}`));
    if (url.endsWith("/rpc/release_coach_billing_operation")) return new Response("true");
    if (url.includes("/rest/v1/coach_billing_accounts?")) {
      if (method === "GET") return new Response(JSON.stringify(account ? [account] : []));
      const patch = JSON.parse(String(init?.body));
      writes.push(patch);
      account = { ...(account ?? {}), ...patch };
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/v1/coach_billing_invoices?")) return new Response("[]");
    throw new Error(`Unexpected request ${method} ${url}`);
  });

  let legacyCode = "";
  try {
    await deps.subscribe({ id: "coach-legacy-sim", email: null, name: null, coachPlan: "paid", nextPlanPaymentDate: "2099-12-31" });
  } catch (error) { legacyCode = (error as { code?: string }).code ?? ""; }
  assertEquals(legacyCode, "legacy_pro_active");
  assertEquals(writes.length, 0);

  const created = await deps.subscribe({ id: "coach-sim", email: null, name: null }) as { nextAction: unknown; subscription: { id: string; cancelAtPeriodEnd: boolean } };
  assertEquals(created.nextAction, null);
  assertEquals(created.subscription.id, "sim-sub-coach-sim");
  const beforeCancel = writes.length;
  await deps.cancel({ id: "coach-sim", email: null, name: null });
  assertEquals((account as Record<string, unknown> | null)?.cancel_at_period_end, true);
  const resumed = await deps.subscribe({ id: "coach-sim", email: null, name: null }) as { nextAction: unknown; subscription: { id: string; cancelAtPeriodEnd: boolean } };
  assertEquals(resumed.subscription.id, created.subscription.id);
  assertEquals(resumed.subscription.cancelAtPeriodEnd, false);
  assertEquals(resumed.nextAction, null);
  assertEquals(writes.length, beforeCancel + 2);
});

for (const scenario of ["missing_intent", "stale_canceled"] as const) {
  Deno.test(`ONVO ${scenario} rejects without granting access or creating overlapping billing`, async () => {
    const owner = {
      id: "coach-1", email: "owner@example.test", name: "Test",
      coachPlan: scenario === "missing_intent" ? "standard" : "paid",
      nextPlanPaymentDate: scenario === "missing_intent" ? null : "2099-12-01",
    };
    let account = {
      coach_id: owner.id, mode: "onvo_test", customer_id: "cus-1", subscription_id: "sub-1",
      subscription_status: "active", paid_through: owner.nextPlanPaymentDate, payment_method_id: null,
    };
    const before = JSON.stringify(account);
    const writes: unknown[] = [];
    let creates = 0;
    let released = false;
    const deps = createRuntimeDependencies({
      SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
      COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_fixture",
      ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture", ONVO_PRICE_ID: "price-1",
    }, async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const json = (value: unknown) => new Response(JSON.stringify(value));
      if (path.endsWith("/rpc/claim_coach_billing_operation")) return json("claim-1");
      if (path.endsWith("/rpc/release_coach_billing_operation")) { released = true; return json(true); }
      if (path === "/rest/v1/coach_billing_accounts") {
        if (init?.method === "POST") { account = { ...account, ...body }; writes.push(body); return new Response(null, { status: 201 }); }
        return json([account]);
      }
      if (path === "/rest/v1/coach_billing_invoices") return json([]);
      if (path.endsWith("/prices/price-1")) return json({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1000, currency: "CRC", recurring: { interval: "month", intervalCount: 1 } });
      if (path.endsWith("/subscriptions/sub-1")) return json({ id: "sub-1", customerId: "cus-1", mode: "test", status: scenario === "stale_canceled" ? "canceled" : "active" });
      if (path === "/v1/invoices") return json({ data: [{ id: "inv-1", customerId: "cus-1", subscriptionId: "sub-1", mode: "test", status: "paid", total: 1000, currency: "CRC", createdAt: "2099-11-01T00:00:00Z", periodStart: "2099-11-01T00:00:00Z", periodEnd: "2099-12-01T00:00:00Z" }] });
      if (path.endsWith("/rpc/record_coach_billing_invoice")) { writes.push(body); return json(true); }
      if (path === "/v1/subscriptions" && init?.method !== "POST") return json({ data: [] });
      if (path === "/v1/subscriptions" && init?.method === "POST") { creates++; return json({ id: "sub-2", customerId: "cus-1", mode: "test", status: "incomplete" }); }
      throw new Error(`Unexpected provider or storage request: ${path}`);
    });
    let failure: { status?: number; code?: string } | null = null;
    try {
      if (scenario === "missing_intent") await deps.reconcile(owner);
      else await deps.subscribe(owner);
    } catch (error) { failure = error as { status?: number; code?: string }; }
    assertEquals(failure?.status, scenario === "missing_intent" ? 503 : 409);
    assertEquals(failure?.code, scenario === "missing_intent" ? "payment_not_available" : "legacy_pro_active");
    assertEquals(writes, []);
    assertEquals(creates, 0);
    assertEquals(JSON.stringify(account), before);
    assertEquals(released, true);
  });
}

Deno.test("expanded ONVO customer identity confirms only matching and unambiguous ownership", () => {
  const account = { customer_id: "cus-owner" } as never;
  const invoice = { paymentIntentId: "pi-paid", total: 1815, currency: "USD" };
  const intent = { id: "pi-paid", mode: "test", status: "succeeded", amount: 1815, currency: "USD", customer: { id: "cus-owner" } };
  assertEquals(paymentIntentConfirmsInvoice(intent, invoice, account), true);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, customer: { id: "cus-other" } }, invoice, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, customerId: "cus-other" }, invoice, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, customerId: "cus-owner", customer: { id: "cus-other" } }, invoice, account), false);
  assertEquals(paymentIntentConfirmsInvoice({ ...intent, customer: null }, invoice, account), false);
});

Deno.test("ONVO Test reopens only an uncaptured, retryable checkout and waits for the paid subscription", async () => {
  let account: Record<string, unknown> = {
    coach_id: "coach-1", mode: "onvo_test", customer_id: "cus-owner", subscription_id: "sub-owner",
    subscription_status: "incomplete", payment_method_id: null, paid_through: null,
    plan_price_id: "price-1", plan_name: "Pro", plan_amount: 1815, plan_currency: "USD",
    plan_interval: "month", plan_interval_count: 1, cancel_at_period_end: false,
  };
  let entitlement = "standard";
  let invoiceStatus = "open";
  let subscriptionStatus = "incomplete";
  let intentStatus = "requires_payment_method";
  let receivedAmount = 0;
  let intentCustomer: string | null = null;
  let chargeStatus: string | null = null;
  const recorded: Array<Record<string, unknown>> = [];
  const paid = { id: "inv-paid", mode: "test", subscriptionId: "sub-owner", customerId: "cus-owner", paymentIntentId: "pi-paid", status: "paid", total: 1815, currency: "USD", createdAt: "2099-01-01T00:00:00Z", periodStart: "2099-01-01T00:00:00Z", periodEnd: "2099-02-01T00:00:00Z" };
  const next = { ...paid, id: "inv-next", paymentIntentId: null, status: "open", periodStart: "2099-02-01T00:00:00Z", periodEnd: "2099-03-01T00:00:00Z" };
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_fixture",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture", ONVO_PRICE_ID: "price-1",
  }, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.startsWith("/v1/") && init?.method === "POST") {
      throw new Error(`Reconciliation must not write to ONVO: ${path}`);
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path.endsWith("/rpc/claim_coach_billing_operation")) return json("claim-1");
    if (path.endsWith("/rpc/release_coach_billing_operation")) return json(true);
    if (path === "/rest/v1/coach_billing_accounts") {
      if (init?.method === "POST") { account = { ...account, ...body }; return new Response(null, { status: 201 }); }
      return json([account]);
    }
    if (path === "/rest/v1/coach_billing_invoices") return json(recorded.map(row => ({ provider_invoice_id: row.p_provider_invoice_id, status: row.p_status, amount: row.p_amount, currency: row.p_currency, created_at: row.p_created_at, period_start: row.p_period_start, period_end: row.p_period_end })));
    if (path.endsWith("/prices/price-1")) return json({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1815, currency: "USD", recurring: { interval: "month", intervalCount: 1 } });
    const subscription = { id: "sub-owner", customerId: "cus-owner", mode: "test", status: subscriptionStatus, currentPeriodStart: paid.periodStart, currentPeriodEnd: paid.periodEnd, cancelAtPeriodEnd: false, metadata: { coachId: "coach-1" } };
    if (path === "/v1/subscriptions") return json({ data: [subscription] });
    if (path.endsWith("/subscriptions/sub-owner")) return json(subscription);
    if (path === "/v1/invoices") return json({ data: invoiceStatus === "paid" ? [paid, next] : [{ ...paid, status: invoiceStatus }] });
    if (path.endsWith("/payment-intents/pi-paid")) return json({ id: "pi-paid", mode: "test", status: intentStatus, amount: 1815, receivedAmount, currency: "USD", ...(intentCustomer ? { customer: { id: intentCustomer } } : {}), charges: chargeStatus ? [{ status: chargeStatus }] : [] });
    if (path.endsWith("/rpc/record_coach_billing_invoice")) {
      recorded.push(body);
      if (body.p_status === "paid") { entitlement = "paid"; account.paid_through = body.p_period_end.slice(0, 10); }
      return json(true);
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  type PaymentSnapshot = {
    nextAction: unknown;
    checkout: { subscriptionId: string } | null;
    paymentPendingVerification?: boolean;
    paymentPendingSettlement?: boolean;
    subscription: { status: string; paidThrough: string | null } | null;
  };
  const owner = { id: "coach-1", email: null, name: null };
  const unassignedIntent = await deps.status(owner) as PaymentSnapshot;
  assertEquals(unassignedIntent.checkout?.subscriptionId, "sub-owner");
  intentCustomer = "cus-foreign";
  const foreignIntent = await deps.reconcile(owner) as PaymentSnapshot;
  assertEquals(foreignIntent.checkout, null);
  assertEquals(foreignIntent.paymentPendingVerification, true);

  intentCustomer = "cus-owner";
  chargeStatus = "failed";
  const declined = await deps.reconcile(owner) as PaymentSnapshot;
  assertEquals(declined.nextAction, null);
  assertEquals(declined.checkout?.subscriptionId, "sub-owner");
  assertEquals(declined.paymentPendingVerification, undefined);

  account = { ...account, subscription_id: null, subscription_create_pending: true };
  intentStatus = "requires_action";
  const relinked = await deps.subscribe(owner) as PaymentSnapshot;
  assertEquals(relinked.paymentPendingVerification, true);
  assertEquals(relinked.checkout, null);
  assertEquals(account.subscription_id, "sub-owner");

  for (const [status, amount, charge] of [
    ["requires_action", 0, "pending"],
    ["processing", 0, "pending"],
    ["requires_capture", 0, "pending"],
    ["requires_payment_method", 0, "pending"],
    ["succeeded", 400, "succeeded"],
  ] as const) {
    intentStatus = status;
    receivedAmount = amount;
    chargeStatus = charge;
    for (const action of ["status", "reconcile", "subscribe"] as const) {
      const pending = await deps[action](owner) as PaymentSnapshot;
      assertEquals(pending.checkout, null);
      assertEquals(pending.nextAction, null);
      assertEquals(pending.paymentPendingVerification, true);
      assertEquals(pending.paymentPendingSettlement, undefined);
      assertEquals(pending.subscription?.paidThrough, null);
    }
  }

  intentStatus = "succeeded";
  receivedAmount = 1815;
  for (const action of ["status", "reconcile", "subscribe"] as const) {
    const pending = await deps[action](owner) as PaymentSnapshot;
    assertEquals(pending.checkout, null);
    assertEquals(pending.nextAction, null);
    assertEquals(pending.subscription?.paidThrough, null);
    assertEquals(pending.paymentPendingSettlement, true);
  }
  assertEquals(entitlement, "standard");

  invoiceStatus = "paid";
  const awaitingActivation = await deps.status(owner) as PaymentSnapshot;
  assertEquals(awaitingActivation.paymentPendingSettlement, true);
  assertEquals(awaitingActivation.checkout, null);
  assertEquals(awaitingActivation.subscription?.paidThrough, null);
  assertEquals(entitlement, "standard");

  subscriptionStatus = "active";
  const snapshot = await deps.status(owner) as PaymentSnapshot;
  assertEquals(snapshot.subscription?.status, "active");
  assertEquals(snapshot.subscription?.paidThrough, "2099-02-01");
  assertEquals(entitlement, "paid");
  assertEquals(recorded.filter(row => row.p_status === "paid").length, 1);
  assertEquals(recorded.find(row => row.p_provider_invoice_id === "inv-next")?.p_status, "open");
});

Deno.test("ONVO Test keeps a terminal subscription blocked until its payment is definitively closed", async () => {
  const owner = { id: "coach-1", email: null, name: null };
  const originalAccount = {
    coach_id: owner.id, mode: "onvo_test", customer_id: "cus-1", subscription_id: "sub-1",
    subscription_status: "incomplete", plan_amount: 1815, plan_currency: "USD", paid_through: null,
  };
  let account: Record<string, unknown> = { ...originalAccount };
  let subscriptionStatus = "canceled";
  const invoice = {
    id: "inv-1", customerId: "cus-1", subscriptionId: "sub-1", mode: "test", status: "void",
    total: 1815, currency: "USD", paymentIntentId: "pi-1", createdAt: "2024-01-01T00:00:00Z",
    periodStart: "2024-01-01T00:00:00Z", periodEnd: "2024-02-01T00:00:00Z",
  };
  const canceledIntent = {
    id: "pi-1", customerId: "cus-1", mode: "test", status: "canceled",
    amount: 1815, receivedAmount: 0, capturableAmount: 0, currency: "USD", charges: [{ status: "canceled" }],
  };
  let intent: Record<string, unknown> = canceledIntent;
  let creations = 0;
  let listedSubscriptions: Record<string, unknown>[] = [];
  const deps = createRuntimeDependencies({
    SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service",
    COACH_BILLING_MODE: "onvo_test", ONVO_SECRET_KEY: "onvo_test_secret_key_fixture",
    ONVO_PUBLISHABLE_KEY: "onvo_test_publishable_key_fixture", ONVO_PRICE_ID: "price-1",
  }, async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path.endsWith("/rpc/claim_coach_billing_operation")) return json("claim-1");
    if (path.endsWith("/rpc/release_coach_billing_operation") || path.endsWith("/rpc/record_coach_billing_invoice")) return json(true);
    if (path === "/rest/v1/coach_billing_accounts") {
      if (method === "POST") { account = { ...account, ...JSON.parse(String(init?.body)) }; return new Response(null, { status: 201 }); }
      return json([account]);
    }
    if (path === "/rest/v1/coach_billing_invoices") return json([]);
    if (path === "/v1/prices/price-1") return json({ id: "price-1", mode: "test", type: "recurring", isActive: true, unitAmount: 1815, currency: "USD", recurring: { interval: "month", intervalCount: 1 } });
    if (path === "/v1/subscriptions/sub-1" && method === "GET") return json({ id: "sub-1", customerId: "cus-1", mode: "test", status: subscriptionStatus });
    if (path === "/v1/payment-intents/pi-1" && method === "GET") return json(intent);
    if (path === "/v1/invoices" && method === "GET") return json({ data: [invoice] });
    if (path === "/v1/subscriptions" && method === "GET") return json({ data: listedSubscriptions });
    if (path === "/v1/subscriptions" && method === "POST") {
      creations++;
      return json({ id: "sub-2", customerId: "cus-1", mode: "test", status: "incomplete" });
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  type Snapshot = {
    subscription: { status: string; paidThrough: string | null };
    checkout: { subscriptionId: string } | null;
    paymentPendingVerification?: boolean;
    paymentPendingSettlement?: boolean;
  };
  for (const [patch, captured] of [
    [{ status: "succeeded", receivedAmount: 1815, charges: [{ status: "succeeded" }] }, true],
    [{ capturableAmount: 1815, charges: [{ status: "pending" }] }, false],
    [{ capturableAmount: 1815 }, false],
    [{ charges: [{ status: "pending" }] }, false],
    [{ charges: [{ status: "unknown" }] }, false],
    [{ charges: [{ status: "succeeded" }] }, false],
    [{ receivedAmount: 300 }, false],
    [{ charges: null }, false],
  ] as const) {
    intent = { ...canceledIntent, ...patch };
    for (const action of ["status", "reconcile", "subscribe"] as const) {
      const snapshot = await deps[action](owner) as Snapshot;
      assertEquals(snapshot.subscription.status, "canceled");
      assertEquals(snapshot.subscription.paidThrough, null);
      assertEquals(snapshot.paymentPendingSettlement, captured ? true : undefined);
      assertEquals(snapshot.paymentPendingVerification, captured ? undefined : true);
      assertEquals(snapshot.checkout, null);
    }
  }
  assertEquals(creations, 0);

  subscriptionStatus = "incomplete_expired";
  intent = canceledIntent;
  invoice.status = "open";
  assertEquals((await deps.subscribe(owner) as Snapshot).paymentPendingVerification, true);
  assertEquals(creations, 0);

  invoice.status = "void";
  const replacement = await deps.subscribe(owner) as Snapshot;
  assertEquals(replacement.checkout?.subscriptionId, "sub-2");
  assertEquals(creations, 1);

  account = { ...originalAccount };
  subscriptionStatus = "canceled";
  invoice.status = "paid";
  intent = { ...canceledIntent, status: "succeeded", receivedAmount: 1815, charges: [{ status: "succeeded" }] };
  invoice.periodEnd = "2099-02-01T00:00:00Z";
  let failure = "";
  try { await deps.subscribe(owner); }
  catch (error) { failure = (error as { code?: string }).code ?? ""; }
  assertEquals(failure, "legacy_pro_active");
  assertEquals(creations, 1);

  invoice.periodEnd = "2024-02-01T00:00:00Z";
  const renewal = await deps.subscribe(owner) as Snapshot;
  assertEquals(renewal.checkout?.subscriptionId, "sub-2");
  assertEquals(creations, 2);

  account = { ...originalAccount, subscription_status: "canceled", withdrawal_closed_subscription_id: "sub-1" };
  invoice.periodEnd = "2099-02-01T00:00:00Z";
  intent = { ...canceledIntent, status: "refunded", receivedAmount: 1815, charges: [{ status: "refunded" }] };
  const closed = await deps.status(owner) as Snapshot;
  assertEquals(closed.subscription.status, "canceled");
  assertEquals(closed.subscription.paidThrough, null);
  assertEquals(closed.paymentPendingVerification, undefined);

  subscriptionStatus = "incomplete";
  failure = "";
  try { await deps.subscribe(owner); }
  catch (error) { failure = (error as { code?: string }).code ?? ""; }
  assertEquals(failure, "withdrawal_not_canceled");
  assertEquals(creations, 2);

  subscriptionStatus = "canceled";
  listedSubscriptions = [{ id: "sub-1", customerId: "cus-1", mode: "test", status: "incomplete", metadata: { coachId: owner.id } }];
  const afterWithdrawal = await deps.subscribe(owner) as Snapshot;
  assertEquals(afterWithdrawal.checkout?.subscriptionId, "sub-2");
  assertEquals(afterWithdrawal.subscription.paidThrough, null);
  assertEquals(account.withdrawal_closed_subscription_id, "sub-1");
  assertEquals(creations, 3);
});
