import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vi } from 'vitest';
import { Auth } from '../../core/auth';
import { Role } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { LeadDetail } from './lead-detail';

@Component({ template: 'Leads overview' })
class Overview {}

describe('Admin lead deletion', () => {
  let profile: ReturnType<typeof signal<{ role: Role; active: boolean }>>;
  let remove: ReturnType<
    typeof vi.fn<
      (
        table: string,
        id: string,
      ) => Promise<{
        data: { id: string } | null;
        error: { message: string } | null;
      }>
    >
  >;
  let info: ReturnType<typeof vi.fn>;
  let harness: RouterTestingHarness;

  beforeEach(() => {
    profile = signal({ role: 'admin' as Role, active: true });
    remove = vi.fn(async () => ({ data: { id: 'lead-1' }, error: null }));
    info = vi.fn();
    const lead = {
      id: 'lead-1',
      ref_no: 'L-2026-0001',
      name: 'Demo enquiry',
      phone: '919000000000',
      status: 'new',
      source: 'website',
      interest: 'shutter',
      segment: 'residential',
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'leads/:id', component: LeadDetail },
          { path: 'leads', component: Overview },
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
            run: async (query: { table: string }) => (query.table === 'leads' ? lead : []),
            client: {
              from: (table: string) => ({
                table,
                id: '',
                select() {
                  return this;
                },
                eq(column: string, value: string) {
                  if (column === 'id') this.id = value;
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
              }),
            },
          },
        },
      ],
    });
  });

  async function open(): Promise<HTMLElement> {
    harness = await RouterTestingHarness.create('/leads/lead-1');
    await harness.fixture.whenStable();
    harness.routeNativeElement!.querySelector<HTMLButtonElement>('.delete-lead')!.click();
    await harness.fixture.whenStable();
    return document.querySelector('mat-dialog-container')!;
  }

  for (const role of ['sales', 'measurement', 'approver', 'accounts'] as Role[]) {
    it(`hides deletion from ${role} staff`, async () => {
      profile.set({ role, active: true });
      harness = await RouterTestingHarness.create('/leads/lead-1');
      await harness.fixture.whenStable();
      expect(harness.routeNativeElement!.querySelector('.delete-lead')).toBeNull();
      expect(remove).not.toHaveBeenCalled();
    });
  }

  it('explains permanent deletion and preserves the lead when cancelled', async () => {
    const dialog = await open();
    expect(dialog.textContent).toContain('Demo enquiry');
    expect(dialog.textContent).toContain('L-2026-0001');
    expect(dialog.textContent).toContain('follow-up history');
    expect(dialog.textContent).toContain('quotations and files will be kept');
    expect(remove).not.toHaveBeenCalled();
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).url).toBe('/leads/lead-1');
  });

  it('deletes only after confirmation and returns to the lead list', async () => {
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).toHaveBeenCalledExactlyOnceWith('leads', 'lead-1');
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/leads'));
    expect(info).toHaveBeenCalledWith('Lead deleted.');
  });

  it('keeps the dialog open and allows retry on a database error', async () => {
    remove.mockResolvedValueOnce({
      data: null,
      error: { message: 'Connection interrupted. Try again.' },
    });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Connection interrupted');
    expect(TestBed.inject(Router).url).toBe('/leads/lead-1');
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(false);
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/leads'));
  });

  it('does not report success when RLS returns no deleted row', async () => {
    remove.mockResolvedValueOnce({ data: null, error: null });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('access has changed');
    expect(info).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).url).toBe('/leads/lead-1');
  });

  it('prevents repeated requests and cancellation while deletion is running', async () => {
    let finish!: (result: { data: { id: string }; error: null }) => void;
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
    finish({ data: { id: 'lead-1' }, error: null });
    await harness.fixture.whenStable();
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/leads'));
  });

  it('stops deletion if admin access is revoked while the dialog is open', async () => {
    const dialog = await open();
    profile.set({ role: 'admin', active: false });
    harness.fixture.detectChanges();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('Only an active admin');
  });
});
