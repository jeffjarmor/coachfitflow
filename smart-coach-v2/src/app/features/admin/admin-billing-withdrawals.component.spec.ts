import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { AdminCoachBillingWithdrawalRequest, CoachBillingWithdrawalService } from '../../core/data/coach-billing-withdrawal.service';
import { CustomSelectComponent } from '../../shared/custom-select.component';
import { AdminBillingWithdrawalsComponent } from './admin-billing-withdrawals.component';

describe('AdminBillingWithdrawalsComponent', () => {
  it('requires ONVO confirmation to close access and displays the recorded closure', async () => {
    const approved: AdminCoachBillingWithdrawalRequest = {
      id: 'withdrawal-1', coach_id: 'coach-1', billing_mode: 'onvo_live', subscription_id: 'sub-1',
      requested_at: '2026-12-08T18:00:00Z', refund_due_on: '2026-12-16', current_period_start: null,
      current_period_end: null, first_paid_invoice_created_at: null, status: 'approved',
      resolved_at: '2026-12-08T19:00:00Z', resolution_note: 'Aprobado.', access_ended_at: null,
      refund_reference: null, coach: { name: 'Entrenador de prueba', email: null }
    };
    const close = jasmine.createSpy('close').and.resolveTo({
      ...approved, access_ended_at: '2026-12-08T20:00:00Z', refund_reference: 'refund-1'
    });
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: CoachBillingWithdrawalService, useValue: {
        listForAdmin: async (status: string) => status === 'approved' ? [approved] : [], close
      } }
    ] });
    const fixture = TestBed.createComponent(AdminBillingWithdrawalsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.debugElement.query(By.directive(CustomSelectComponent)).triggerEventHandler('valueChange', 'approved');
    await fixture.whenStable();
    fixture.detectChanges();

    const panel: HTMLElement = fixture.nativeElement;
    const review = panel.querySelector<HTMLButtonElement>('.withdrawal-review')!;
    expect(review.textContent?.trim()).toBe('Gestionar cierre');
    review.click();
    fixture.detectChanges();
    await fixture.whenStable();

    const dialog = panel.querySelector('dialog')!;
    const refund = dialog.querySelector<HTMLInputElement>('[name="refundReference"]')!;
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(dialog.textContent).toContain('ONVO en producción');
    expect(submit.disabled).toBeTrue();
    refund.value = 'refund-1';
    refund.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    expect(submit.disabled).toBeTrue();
    expect(close).not.toHaveBeenCalled();

    dialog.querySelector<HTMLInputElement>('[name="onvoConfirmed"]')!.click();
    fixture.detectChanges();
    expect(submit.disabled).toBeFalse();
    submit.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(close).toHaveBeenCalledOnceWith('withdrawal-1', 'refund-1', true);
    expect(dialog.open).toBeFalse();
    expect(panel.querySelector('[role="status"]')?.textContent).toContain('Retracto cerrado');
    panel.querySelector<HTMLButtonElement>('.withdrawal-review')!.click();
    fixture.detectChanges();
    expect(dialog.textContent).toContain('refund-1');
    expect(dialog.querySelector('button[type="submit"]')).toBeNull();
  });
});
