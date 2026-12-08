import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService } from '../../../core/auth/auth.service';
import type { CoachBillingSnapshot, CoachBillingSubscription, OnvoBillingMode } from '../../../core/data/coach-billing.models';
import { CoachBillingService } from '../../../core/data/coach-billing.service';
import { CoachBillingWithdrawalService } from '../../../core/data/coach-billing-withdrawal.service';
import { CoachDataService, CoachProfile } from '../../../core/data/coach-data.service';
import { CoachBillingComponent } from './coach-billing.component';

describe('CoachBillingComponent', () => {
  const originalSdk = window.onvo;
  const profile: CoachProfile = {
    id: 'coach-1', name: 'Test Coach', email: 'coach@example.test', brandColor: '#123456',
    role: 'coach', accountType: 'independent', coachPlan: 'standard'
  };
  const subscription: CoachBillingSubscription = {
    id: 'sub-pro', status: 'incomplete', customerId: 'customer-pro', paymentMethodId: null,
    currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
    cancelAt: null, canceledAt: null, paidThrough: null
  };

  afterEach(() => { window.onvo = originalSdk; });

  it('shows Standard and allows a new subscription after a withdrawal ends paid access', async () => {
    const closed: CoachBillingSnapshot = {
      mode: 'onvo_live', configured: true, canSubscribe: true, publicKey: null, nextAction: null,
      plan: { id: 'price-pro', name: 'Pro', amount: 1815, currency: 'USD', interval: 'month', intervalCount: 1 },
      subscription: { ...subscription, status: 'canceled', currentPeriodEnd: '2099-01-08T06:00:00Z' },
      paymentMethod: null, invoices: [], checkout: null
    };
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: AuthService, useValue: { user: () => null } },
      { provide: CoachBillingService, useValue: { available: true, status: async () => closed } },
      { provide: CoachBillingWithdrawalService, useValue: { currentSubscription: async () => null, listForCoach: async () => [] } },
      { provide: CoachDataService, useValue: {} }
    ] });
    const fixture = TestBed.createComponent(CoachBillingComponent);
    fixture.componentRef.setInput('profile', profile);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const panel: HTMLElement = fixture.nativeElement;
    expect(panel.querySelector('.plan-name')?.textContent?.trim()).toBe('Estándar');
    expect(panel.textContent).toContain('tu acceso a Pro terminó');
    expect(panel.textContent).not.toContain('Acceso a Pro hasta');
    expect(Array.from(panel.querySelectorAll('button')).some(button =>
      button.textContent?.trim() === 'Suscribirme a Pro' && !button.disabled
    )).toBeTrue();
  });

  for (const mode of ['onvo_live', 'onvo_test'] as const satisfies readonly OnvoBillingMode[]) {
    it(`offers status only until ONVO allows checkout or confirms payment in ${mode}`, async () => {
      const key = `${mode}_publishable_key_example`;
      const checkout = { subscriptionId: subscription.id, customerId: subscription.customerId, publishableKey: key, mode };
      const ready: CoachBillingSnapshot = {
        mode, configured: true, ...(mode === 'onvo_live' ? { canSubscribe: true } : {}), publicKey: key,
        nextAction: null,
        plan: { id: 'price-pro', name: 'Pro', amount: 1815, currency: 'USD', interval: 'month', intervalCount: 1 },
        subscription, paymentMethod: null, invoices: [], checkout
      };
      const stale: CoachBillingSnapshot = { ...ready, nextAction: { type: 'onvo_3ds', paymentIntentId: 'intent_pending' } };
      const held: CoachBillingSnapshot = { ...ready, checkout: null, paymentPendingVerification: true };
      const active: CoachBillingSnapshot = { ...ready, checkout: null, subscription: { ...subscription, status: 'active' } };
      const subscribe = jasmine.createSpy('subscribe');
      const reconcile = jasmine.createSpy('reconcile').and.resolveTo(stale);
      const pay = jasmine.createSpy('pay').and.returnValue({ render: jasmine.createSpy('render') });
      window.onvo = { pay };
      TestBed.configureTestingModule({ providers: [
        provideRouter([]),
        { provide: AuthService, useValue: { user: () => null } },
        { provide: CoachBillingService, useValue: { available: true, status: async () => stale, subscribe, reconcile } },
        { provide: CoachBillingWithdrawalService, useValue: { currentSubscription: async () => null, listForCoach: async () => [] } },
        { provide: CoachDataService, useValue: {} }
      ] });
      const fixture = TestBed.createComponent(CoachBillingComponent);
      fixture.componentRef.setInput('profile', profile);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const component = fixture.componentInstance;
      const visibleActions = () => Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'),
        button => button.textContent.trim());
      const leaveHeldPayment = () => {
        const back = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'))
          .find(button => button.textContent.trim() === 'Volver a Facturación');
        expect(back).toBeDefined();
        back?.click();
        fixture.detectChanges();
        expect(component.view()).toBe('overview');
        expect(component.state()).toBe('payment_pending');
        expect(visibleActions()).toContain('Verificar estado del pago');
        expect(visibleActions()).not.toContain('Continuar al pago');
        expect(visibleActions()).not.toContain('Suscribirme a Pro');
      };

      expect(visibleActions()).toContain('Verificar estado del pago');
      expect(visibleActions()).not.toContain('Continuar al pago');
      expect(component.state()).toBe('payment_pending');
      component.goToPaymentRetry();
      expect(component.view()).toBe('overview');

      reconcile.and.resolveTo(held);
      await component.reconcile(true);
      fixture.detectChanges();
      expect(component.view()).toBe('confirming');
      expect(visibleActions()).toContain('Verificar estado del pago');
      expect(visibleActions()).not.toContain('Continuar al pago');
      expect(visibleActions()).not.toContain('Continuar a la verificación bancaria');
      expect(pay).not.toHaveBeenCalled();

      leaveHeldPayment();
      await component.reconcile();
      expect(component.view()).toBe('confirming');
      expect(component.snapshot()).toBe(held);

      reconcile.and.resolveTo({
        ...ready, checkout: null, paymentPendingSettlement: true,
        subscription: { ...subscription, status: 'canceled' }
      });
      await component.reconcile(true);
      fixture.detectChanges();
      expect(component.view()).toBe('confirming');
      expect(component.statusLabel()).toBe('Pago recibido');
      leaveHeldPayment();
      expect(component.statusLabel()).toBe('Pago recibido');
      expect(pay).not.toHaveBeenCalled();

      reconcile.and.resolveTo(ready);
      await component.reconcile();
      fixture.detectChanges();
      expect(visibleActions()).toContain('Continuar al pago');
      expect(component.view()).toBe('confirming');
      await component.reconcile(true);
      fixture.detectChanges();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(component.view()).toBe('payment');
      expect(pay).toHaveBeenCalledOnceWith(jasmine.objectContaining({ paymentType: 'subscription', subscriptionId: subscription.id }));

      reconcile.and.resolveTo(active);
      await component.reconcile();
      expect(component.view()).toBe('confirming');
      expect(component.state()).toBe('payment_pending');

      reconcile.and.resolveTo({ ...active, subscription: { ...subscription, status: 'active', paidThrough: '2026-12-25' } });
      await component.reconcile();
      expect(component.view()).toBe('confirmed');
      expect(subscribe).not.toHaveBeenCalled();
    });
  }
});
