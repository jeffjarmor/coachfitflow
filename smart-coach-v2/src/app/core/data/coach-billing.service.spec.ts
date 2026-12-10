import { TestBed } from '@angular/core/testing';
import { SupabaseService } from '../auth/supabase.service';
import type { CoachBillingSnapshot, OnvoBillingMode } from './coach-billing.models';
import { CoachBillingService } from './coach-billing.service';

describe('CoachBillingService scheduled subscriptions', () => {
  const cardholder = { name: 'Test Coach', email: 'coach@example.test' };

  function enrollment(mode: OnvoBillingMode): CoachBillingSnapshot {
    return {
      mode, configured: true, canScheduleSubscription: true, publicKey: `${mode}_publishable_key_fixture`,
      plan: { id: 'price-pro', name: 'Pro', amount: 1815, currency: 'USD', interval: 'month', intervalCount: 1 },
      scheduleCustomerId: 'customer-pro', scheduledStartDate: '2099-12-31',
      nextAction: null, subscription: null, paymentMethod: null, invoices: [], checkout: null
    };
  }

  function cardForm(): HTMLFormElement {
    const form = document.createElement('form');
    form.innerHTML = `
      <input name="holderName" value="Test Coach">
      <input name="cardNumber" value="4111111111111111">
      <input name="expiry" value="2099-12">
      <input name="securityCode" value="123">
    `;
    return form;
  }

  for (const mode of ['onvo_test', 'onvo_live'] as const) {
    it(`sends the card only to ONVO and authorizes the displayed schedule in ${mode}`, async () => {
      const snapshot = enrollment(mode);
      const invoke = jasmine.createSpy('invoke').and.resolveTo({ data: snapshot });
      TestBed.configureTestingModule({ providers: [
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } }
      ] });
      const service = TestBed.inject(CoachBillingService);
      if (mode === 'onvo_live') {
        // Karma runs on a local HTTP origin. Exercise the Live flow after its origin check.
        spyOn(service as unknown as { assertScheduleEnvironment(): OnvoBillingMode }, 'assertScheduleEnvironment').and.returnValue(mode);
        Object.assign(service, { mode: 'live' });
      }
      const fetch = spyOn(window, 'fetch').and.callFake(async () => new Response(JSON.stringify({
        id: 'pm-pro', customerId: 'customer-pro', status: 'active', mode: mode === 'onvo_live' ? 'live' : 'test'
      })));

      const id = await service.tokenizeScheduleCard(cardForm(), snapshot, cardholder);
      expect(id).toBe('pm-pro');
      expect(fetch).toHaveBeenCalledOnceWith('https://api.onvopay.com/v1/payment-methods', jasmine.objectContaining({
        method: 'POST', credentials: 'omit',
        headers: jasmine.objectContaining({ Authorization: `Bearer ${snapshot.publicKey}` })
      }));
      const request = fetch.calls.mostRecent().args[1];
      expect(JSON.parse(String(request?.body))).toEqual(jasmine.objectContaining({
        customerId: 'customer-pro', card: jasmine.objectContaining({ number: '4111111111111111', cvv: '123' })
      }));
      expect(invoke).not.toHaveBeenCalled();

      await service.scheduleSubscription(id, snapshot);
      expect(invoke).toHaveBeenCalledOnceWith('coach-billing', { body: {
        action: 'schedule-subscription', paymentMethodId: 'pm-pro', startDate: '2099-12-31', priceId: 'price-pro',
        ...(mode === 'onvo_live' ? { amount: '1815', currency: 'USD' } : {})
      } });
    });
  }

  it('does not send card data when enrollment or the ONVO environment is unavailable', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: SupabaseService, useValue: { client: {} } }
    ] });
    const service = TestBed.inject(CoachBillingService);
    const fetch = spyOn(window, 'fetch');
    const form = cardForm();
    const test = enrollment('onvo_test');
    const live = enrollment('onvo_live');

    await expectAsync(service.tokenizeScheduleCard(form, { ...test, canScheduleSubscription: false }, cardholder)).toBeRejected();
    await expectAsync(service.tokenizeScheduleCard(form, live, cardholder)).toBeRejected();
    await expectAsync(service.tokenizeScheduleCard(form, { ...test, publicKey: live.publicKey }, cardholder)).toBeRejected();
    await expectAsync(service.tokenizeTestCard(form, live, live.scheduleCustomerId, cardholder)).toBeRejected();
    expect(fetch).not.toHaveBeenCalled();
  });
});
