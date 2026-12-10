import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vi } from 'vitest';
import { Auth } from '../../core/auth';
import { Role } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { CustomerDetail } from './customer-detail';

@Component({ template: 'Customers overview' })
class Overview {}

type DeleteResult = {
  data: { id: string } | null;
  error: { message: string; code?: string } | null;
};
type CheckResult = { count: number | null; error: { message: string } | null };

describe('Admin customer deletion', () => {
  let profile: ReturnType<typeof signal<{ role: Role; active: boolean }>>;
  let remove: ReturnType<typeof vi.fn<(table: string, id: string) => Promise<DeleteResult>>>;
  let check: ReturnType<typeof vi.fn<(table: string, id: string) => Promise<CheckResult>>>;
  let info: ReturnType<typeof vi.fn>;
  let harness: RouterTestingHarness;

  beforeEach(() => {
    profile = signal({ role: 'admin' as Role, active: true });
    remove = vi.fn(async () => ({ data: { id: 'customer-1' }, error: null }));
    check = vi.fn(async () => ({ count: 0, error: null }));
    info = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'customers/:id', component: CustomerDetail },
          { path: 'customers', component: Overview },
        ]),
        {
          provide: Auth,
          useValue: {
            can: (...roles: Role[]) => profile().active && roles.includes(profile().role),
          },
        },
        {
          provide: Supabase,
          useValue: {
            info,
            run: async (query: { table: string }) =>
              query.table === 'customers'
                ? { id: 'customer-1', name: 'Demo customer', phone: '919000000000' }
                : [],
            client: {
              from: (table: string) => ({
                table,
                id: '',
                select() {
                  return this;
                },
                eq(column: string, value: string) {
                  if (column === 'id' || column === 'customer_id') this.id = value;
                  return this;
                },
                order() {
                  return this;
                },
                single() {
                  return this;
                },
                delete() {
                  return this;
                },
                maybeSingle() {
                  return remove(table, this.id);
                },
                then(
                  resolve: (value: CheckResult) => unknown,
                  reject: (reason: unknown) => unknown,
                ) {
                  return check(table, this.id).then(resolve, reject);
                },
              }),
            },
          },
        },
      ],
    });
  });

  async function open(): Promise<HTMLElement> {
    harness = await RouterTestingHarness.create('/customers/customer-1');
    await harness.fixture.whenStable();
    harness.routeNativeElement!.querySelector<HTMLButtonElement>('.delete-customer')!.click();
    await harness.fixture.whenStable();
    return document.querySelector('mat-dialog-container')!;
  }

  for (const role of ['sales', 'measurement', 'approver', 'accounts'] as Role[]) {
    it(`hides deletion from ${role} staff`, async () => {
      profile.set({ role, active: true });
      harness = await RouterTestingHarness.create('/customers/customer-1');
      await harness.fixture.whenStable();
      expect(harness.routeNativeElement!.querySelector('.delete-customer')).toBeNull();
      expect(remove).not.toHaveBeenCalled();
    });
  }

  it('identifies the customer and makes no deletion when cancelled', async () => {
    const dialog = await open();
    expect(dialog.textContent).toContain('Demo customer');
    expect(dialog.textContent).toContain('919000000000');
    expect(dialog.textContent).toContain('cannot be undone');
    expect(check).toHaveBeenCalledExactlyOnceWith('projects', 'customer-1');
    expect(remove).not.toHaveBeenCalled();
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).url).toBe('/customers/customer-1');
  });

  it('deletes only the confirmed customer and returns to the customer list', async () => {
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).toHaveBeenCalledExactlyOnceWith('customers', 'customer-1');
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/customers'));
    expect(info).toHaveBeenCalledWith('Customer deleted.');
  });

  it('blocks customers with projects and explains why', async () => {
    check.mockResolvedValueOnce({ count: 2, error: null });
    const dialog = await open();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('linked projects');
    const button = dialog.querySelector<HTMLButtonElement>('.confirm-delete')!;
    expect(button.disabled).toBe(true);
    button.click();
    expect(remove).not.toHaveBeenCalled();
  });

  it('waits for the project check before allowing deletion', async () => {
    let finish!: (result: CheckResult) => void;
    check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dialog = await open();
    const button = dialog.querySelector<HTMLButtonElement>('.confirm-delete')!;
    expect(button.disabled).toBe(true);
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
      'Checking linked projects',
    );
    button.click();
    expect(remove).not.toHaveBeenCalled();
    finish({ count: 0, error: null });
    await vi.waitFor(async () => {
      await harness.fixture.whenStable();
      expect(button.disabled).toBe(false);
    });
  });

  it('requires the project check to succeed and allows retry', async () => {
    check.mockResolvedValueOnce({ count: null, error: { message: 'Offline' } });
    const dialog = await open();
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(true);
    expect(dialog.textContent).toContain('Could not check linked projects');
    const retry = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Retry check'),
    )!;
    retry.click();
    await harness.fixture.whenStable();
    expect(check).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it('protects a project created after the initial check', async () => {
    remove.mockResolvedValueOnce({
      data: null,
      error: { code: '23503', message: 'Foreign key constraint' },
    });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('linked projects');
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(true);
    expect(info).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).url).toBe('/customers/customer-1');
  });

  it('keeps the dialog open on a deletion failure and allows retry', async () => {
    remove.mockResolvedValueOnce({
      data: null,
      error: { message: 'Connection interrupted. Try again.' },
    });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Connection interrupted');
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(false);
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/customers'));
  });

  it('does not report success if no deleted row is returned', async () => {
    remove.mockResolvedValueOnce({ data: null, error: null });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('access has changed');
    expect(info).not.toHaveBeenCalled();
  });

  it('blocks repeated requests and cancellation while deleting', async () => {
    let finish!: (result: DeleteResult) => void;
    remove.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dialog = await open();
    const button = dialog.querySelector<HTMLButtonElement>('.confirm-delete')!;
    button.click();
    button.click();
    harness.fixture.detectChanges();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.disabled).toBe(true);
    finish({ data: { id: 'customer-1' }, error: null });
    await harness.fixture.whenStable();
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/customers'));
  });

  it('stops deletion when admin access is revoked while confirming', async () => {
    const dialog = await open();
    profile.set({ role: 'admin', active: false });
    harness.fixture.detectChanges();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('Only an active admin');
  });
});
