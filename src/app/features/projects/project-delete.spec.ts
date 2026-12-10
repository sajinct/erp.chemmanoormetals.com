import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vi } from 'vitest';
import { Auth } from '../../core/auth';
import { Role } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { ProjectDetail } from './project-detail';

@Component({ template: 'Projects overview' })
class Overview {}
type DeleteResult = { data: { id: string } | null; error: { message: string } | null };
type CheckResult = { data: string | null; error: { message: string } | null };

describe('Admin draft project deletion', () => {
  let profile: ReturnType<typeof signal<{ role: Role; active: boolean }>>;
  let remove: ReturnType<typeof vi.fn<(table: string, id: string) => Promise<DeleteResult>>>;
  let check: ReturnType<typeof vi.fn<(name: string, params: object) => Promise<CheckResult>>>;
  let info: ReturnType<typeof vi.fn>;
  let harness: RouterTestingHarness;

  beforeEach(() => {
    profile = signal({ role: 'admin' as Role, active: true });
    remove = vi.fn(async () => ({ data: { id: 'project-1' }, error: null }));
    check = vi.fn(async () => ({ data: null, error: null }));
    info = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'projects/:id', component: ProjectDetail },
          { path: 'projects', component: Overview },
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
            settings: async () => ({}),
            run: async (query: { table: string }) =>
              query.table === 'projects'
                ? {
                    id: 'project-1',
                    ref_no: 'CM-2026-0001',
                    customer_id: 'customer-1',
                    status: 'measurement',
                    segment: 'residential',
                    customers: { name: 'Demo customer', phone: '919000000000' },
                  }
                : query.table === 'project_balances'
                  ? null
                  : [],
            client: {
              rpc: check,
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
                  if (table === 'project_balances') return { table };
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
    harness = await RouterTestingHarness.create('/projects/project-1');
    await harness.fixture.whenStable();
    harness.routeNativeElement!.querySelector<HTMLButtonElement>('.delete-project')!.click();
    await harness.fixture.whenStable();
    return document.querySelector('mat-dialog-container')!;
  }

  for (const role of ['sales', 'measurement', 'approver', 'accounts'] as Role[]) {
    it(`hides deletion from ${role} staff`, async () => {
      profile.set({ role, active: true });
      harness = await RouterTestingHarness.create('/projects/project-1');
      await harness.fixture.whenStable();
      expect(harness.routeNativeElement!.querySelector('.delete-project')).toBeNull();
      expect(remove).not.toHaveBeenCalled();
    });
  }

  it('identifies the project, explains the consequences and supports cancellation', async () => {
    const dialog = await open();
    expect(dialog.textContent).toContain('CM-2026-0001');
    expect(dialog.textContent).toContain('Demo customer');
    expect(dialog.textContent).toContain('draft measurements and draft quotations');
    expect(dialog.textContent).toContain('customer and lead history will be kept');
    expect(check).toHaveBeenCalledExactlyOnceWith('project_delete_block_reason', {
      p_project: 'project-1',
    });
    expect(remove).not.toHaveBeenCalled();
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).url).toBe('/projects/project-1');
  });

  it('deletes only the confirmed draft and returns to the projects list', async () => {
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).toHaveBeenCalledExactlyOnceWith('projects', 'project-1');
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/projects'));
    expect(info).toHaveBeenCalledWith('Draft project deleted.');
  });

  it('blocks protected projects with the server explanation', async () => {
    check.mockResolvedValueOnce({
      data: 'This project has payment history and cannot be deleted. Cancel it instead.',
      error: null,
    });
    const dialog = await open();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('payment history');
    const button = dialog.querySelector<HTMLButtonElement>('.confirm-delete')!;
    expect(button.disabled).toBe(true);
    button.click();
    expect(remove).not.toHaveBeenCalled();
  });

  it('waits for eligibility before allowing deletion', async () => {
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
      'Checking project history',
    );
    button.click();
    expect(remove).not.toHaveBeenCalled();
    finish({ data: null, error: null });
    await vi.waitFor(async () => {
      await harness.fixture.whenStable();
      expect(button.disabled).toBe(false);
    });
  });

  it('fails closed when the history check fails and supports rechecking', async () => {
    check.mockResolvedValueOnce({ data: null, error: { message: 'Offline' } });
    const dialog = await open();
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(true);
    expect(dialog.textContent).toContain('Could not check project history');
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Recheck'))!
      .click();
    await harness.fixture.whenStable();
    expect(check).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(false);
  });

  it('can recheck eligibility after draft files have been removed', async () => {
    check.mockResolvedValueOnce({ data: 'Remove the uploaded files first.', error: null });
    const dialog = await open();
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(true);
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Recheck'))!
      .click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.disabled).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it('preserves the project when approved after the eligibility check', async () => {
    remove.mockResolvedValueOnce({
      data: null,
      error: {
        message:
          'This project has submitted or approved measurements. Cancel it instead to keep its history.',
      },
    });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('approved measurements');
    expect(TestBed.inject(Router).url).toBe('/projects/project-1');
    expect(info).not.toHaveBeenCalled();
  });

  it('does not report a deletion when RLS returns no row', async () => {
    remove.mockResolvedValueOnce({ data: null, error: null });
    const dialog = await open();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('access has changed');
    expect(info).not.toHaveBeenCalled();
  });

  it('prevents duplicate requests and closing while deleting', async () => {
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
    finish({ data: { id: 'project-1' }, error: null });
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/projects'));
  });

  it('prevents deletion after admin access is revoked', async () => {
    const dialog = await open();
    profile.set({ role: 'admin', active: false });
    harness.fixture.detectChanges();
    dialog.querySelector<HTMLButtonElement>('.confirm-delete')!.click();
    await harness.fixture.whenStable();
    expect(remove).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('Only an active admin');
  });
});
