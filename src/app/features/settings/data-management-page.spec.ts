import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vi } from 'vitest';
import { Auth, roleGuard } from '../../core/auth';
import { Role } from '../../core/models';
import { DataManagement, BackupRecord, DataOperation } from '../../core/data-management';
import { DataManagementPage } from './data-management-page';
import { backupRecord, dataOperation, TEST_BACKUP } from '../../../../tests/data-fixtures';

@Component({ template: 'Workspace home' })
class Home {}
describe('Admin Data & backups screen', () => {
  let profile: ReturnType<typeof signal<{ role: Role; active: boolean }>>;
  let state: { backups: BackupRecord[]; operation: DataOperation | null };
  let api: {
    list: ReturnType<typeof vi.fn<() => Promise<typeof state>>>;
    start: ReturnType<typeof vi.fn<DataManagement['start']>>;
    run: ReturnType<typeof vi.fn<DataManagement['run']>>;
    abort: ReturnType<typeof vi.fn<DataManagement['abort']>>;
    download: ReturnType<typeof vi.fn<DataManagement['download']>>;
    importArchive: ReturnType<typeof vi.fn<DataManagement['importArchive']>>;
  };
  beforeEach(() => {
    profile = signal({ role: 'admin' as Role, active: true });
    const b = backupRecord();
    b.status = 'ready';
    state = { backups: [b], operation: null };
    api = {
      list: vi.fn(async () => ({ ...state })),
      start: vi.fn(async (kind) => ({ operation: dataOperation(kind) })),
      run: vi.fn(async (op, progress) => {
        progress({ ...op, phase: 'backup' });
        state.operation = null;
        return { ...op, phase: op.phase === 'failed' ? 'failed' : 'complete' };
      }),
      abort: vi.fn(async () => ({
        operation: { ...dataOperation(), phase: 'failed', error: 'Cancelled by admin' },
      })),
      download: vi.fn(async (_b, progress) => progress('Creating ZIP…')),
      importArchive: vi.fn(async (_file, progress) => {
        progress('Checking checksums…');
        return b;
      }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: 'settings/data',
            component: DataManagementPage,
            canActivate: [roleGuard('admin')],
          },
          { path: '', component: Home },
        ]),
        {
          provide: Auth,
          useValue: {
            init: async () => {},
            can: (...roles: Role[]) => profile().active && roles.includes(profile().role),
          },
        },
        { provide: DataManagement, useValue: api },
      ],
    });
  });
  async function open() {
    const harness = await RouterTestingHarness.create('/settings/data');
    await harness.fixture.whenStable();
    return harness;
  }
  const button = (element: Element, text: string) =>
    Array.from(element.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes(text),
    )!;
  function fill(dialog: Element, name: string, value: string) {
    const input = dialog.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }

  it('blocks non-admin and inactive accounts from the data screen', async () => {
    profile.set({ role: 'sales', active: true });
    const harness = await open();
    expect(TestBed.inject(Router).url).toBe('/');
    expect(harness.routeNativeElement?.textContent).toContain('Workspace home');
    expect(api.list).not.toHaveBeenCalled();
  });
  it('shows backup contents and starts a backup without clearing data', async () => {
    const harness = await open();
    expect(harness.routeNativeElement!.textContent).toContain('12');
    expect(harness.routeNativeElement!.querySelector('tbody')?.textContent).toContain('Ready');
    button(harness.routeNativeElement!, 'Create backup').click();
    await harness.fixture.whenStable();
    expect(api.start).toHaveBeenCalledExactlyOnceWith('backup');
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(harness.routeNativeElement!.textContent).toContain('Backup ready');
  });
  it('requires the exact clear phrase and current password before starting', async () => {
    const harness = await open();
    button(harness.routeNativeElement!, 'Clear all ERP data').click();
    await harness.fixture.whenStable();
    const dialog = document.querySelector('mat-dialog-container')!;
    expect(dialog.textContent).toContain('including approved records');
    expect(dialog.textContent).toContain('safety backup');
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    fill(dialog, 'confirmation', 'YES');
    fill(dialog, 'password', 'CurrentPassword7!');
    await harness.fixture.whenStable();
    expect(submit.disabled).toBe(true);
    expect(api.start).not.toHaveBeenCalled();
    fill(dialog, 'confirmation', 'CLEAR ERP DATA');
    await harness.fixture.whenStable();
    submit.click();
    await vi.waitFor(() =>
      expect(api.start).toHaveBeenCalledWith(
        'clear',
        undefined,
        'CurrentPassword7!',
        'CLEAR ERP DATA',
      ),
    );
    await vi.waitFor(() => expect(api.run).toHaveBeenCalled());
  });
  it('does not start data changes when confirmation is cancelled', async () => {
    const harness = await open();
    button(harness.routeNativeElement!, 'Clear all ERP data').click();
    await harness.fixture.whenStable();
    document.querySelector<HTMLButtonElement>('[data-cancel]')!.click();
    await harness.fixture.whenStable();
    expect(api.start).not.toHaveBeenCalled();
    expect(api.run).not.toHaveBeenCalled();
  });
  it('restores only the selected backup after password verification and confirmation', async () => {
    const harness = await open();
    button(harness.routeNativeElement!.querySelector('tbody')!, 'Restore').click();
    await harness.fixture.whenStable();
    const dialog = document.querySelector('mat-dialog-container')!;
    expect(dialog.textContent).toContain('rather than merging');
    fill(dialog, 'confirmation', 'RESTORE ERP DATA');
    fill(dialog, 'password', 'CurrentPassword7!');
    await harness.fixture.whenStable();
    dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await vi.waitFor(() =>
      expect(api.start).toHaveBeenCalledWith(
        'restore',
        TEST_BACKUP,
        'CurrentPassword7!',
        'RESTORE ERP DATA',
      ),
    );
  });
  it('clears the password and shows a verification failure without running an operation', async () => {
    api.start.mockRejectedValueOnce(new Error('Your current password could not be verified.'));
    const harness = await open();
    button(harness.routeNativeElement!, 'Clear all ERP data').click();
    await harness.fixture.whenStable();
    const dialog = document.querySelector('mat-dialog-container')!;
    fill(dialog, 'confirmation', 'CLEAR ERP DATA');
    fill(dialog, 'password', 'WrongPassword7!');
    await harness.fixture.whenStable();
    dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await harness.fixture.whenStable();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('could not be verified');
    expect(dialog.querySelector<HTMLInputElement>('input[name="password"]')!.value).toBe('');
    expect(api.run).not.toHaveBeenCalled();
  });
  it('offers resume after an interruption and prevents starting another operation', async () => {
    const op = { ...dataOperation('restore'), phase: 'cleanup' as const };
    state.operation = op;
    const harness = await open();
    expect(button(harness.routeNativeElement!, 'Create backup').disabled).toBe(true);
    button(harness.routeNativeElement!, 'Resume operation').click();
    await harness.fixture.whenStable();
    expect(api.run).toHaveBeenCalledWith(op, expect.any(Function));
    expect(api.start).not.toHaveBeenCalled();
    expect(harness.routeNativeElement!.textContent).toContain('Backup restored');
  });
  it('imports and verifies a ZIP without automatically replacing current data', async () => {
    const harness = await open();
    const input =
      harness.routeNativeElement!.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['archive'], 'backup.zip', { type: 'application/zip' })],
    });
    input.dispatchEvent(new Event('change'));
    await harness.fixture.whenStable();
    expect(api.importArchive).toHaveBeenCalledTimes(1);
    expect(api.start).not.toHaveBeenCalled();
    expect(harness.routeNativeElement!.textContent).toContain(
      'Choose Restore to replace current data',
    );
    expect(input.value).toBe('');
  });
});
