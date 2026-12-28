import { vi } from 'vitest';
import {
  dataManagementHandler,
  DataManagementServices,
} from '../../../supabase/functions/data-management/handler';
import { DataManagementError } from '../../../supabase/functions/data-management/format';
import { TEST_ADMIN, TEST_BACKUP, TEST_OP } from '../../../tests/data-fixtures';

describe('Admin data-management API', () => {
  let services: DataManagementServices;
  const request = (body: unknown, token = 'token', origin = 'https://erp.chemmanoormetals.com') =>
    new Request('https://example.test/data-management', {
      method: 'POST',
      headers: {
        authorization: token ? `Bearer ${token}` : '',
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  beforeEach(() => {
    services = {
      authenticate: vi.fn(async () => ({ id: TEST_ADMIN, email: 'admin@example.test' })),
      isAdmin: vi.fn(async () => true),
      verifyPassword: vi.fn(async () => true),
      list: vi.fn(async () => ({ backups: [], operation: null })),
      start: vi.fn(async () => ({ operation: { id: TEST_OP } })),
      step: vi.fn(async () => ({})),
      abort: vi.fn(async () => ({})),
      download: vi.fn(async () => ({})),
      downloadFiles: vi.fn(async () => ({ files: [] })),
      importStart: vi.fn(async () => ({})),
      importUpload: vi.fn(async () => ({})),
      importFinish: vi.fn(async () => ({})),
    };
  });
  it('rejects unsigned, expired and non-admin sessions before privileged work', async () => {
    const handler = dataManagementHandler(services);
    expect((await handler(request({ action: 'list' }, ''))).status).toBe(401);
    vi.mocked(services.authenticate).mockResolvedValueOnce(null);
    expect((await handler(request({ action: 'list' }))).status).toBe(401);
    vi.mocked(services.isAdmin).mockResolvedValueOnce(false);
    expect((await handler(request({ action: 'start', kind: 'clear' }))).status).toBe(403);
    expect(services.start).not.toHaveBeenCalled();
    expect(services.list).not.toHaveBeenCalled();
  });
  it('checks current password and exact confirmation for clear and restore', async () => {
    const handler = dataManagementHandler(services);
    for (const kind of ['clear', 'restore']) {
      expect(
        (
          await handler(
            request({
              action: 'start',
              kind,
              password: 'CurrentPassword7!',
              confirmation: 'YES',
              backup: TEST_BACKUP,
            }),
          )
        ).status,
      ).toBe(400);
    }
    expect(services.verifyPassword).not.toHaveBeenCalled();
    vi.mocked(services.verifyPassword).mockResolvedValueOnce(false);
    expect(
      (
        await handler(
          request({
            action: 'start',
            kind: 'clear',
            confirmation: 'CLEAR ERP DATA',
            password: 'WrongPassword7!',
          }),
        )
      ).status,
    ).toBe(403);
    expect(services.start).not.toHaveBeenCalled();
    const clear = await handler(
      request({
        action: 'start',
        kind: 'clear',
        confirmation: 'CLEAR ERP DATA',
        password: 'CurrentPassword7!',
        actor: 'forged',
      }),
    );
    expect(clear.status).toBe(200);
    expect(services.start).toHaveBeenCalledWith(TEST_ADMIN, 'clear', null, 'CLEAR ERP DATA');
    const restore = await handler(
      request({
        action: 'start',
        kind: 'restore',
        backup: TEST_BACKUP,
        confirmation: 'RESTORE ERP DATA',
        password: 'CurrentPassword7!',
      }),
    );
    expect(restore.status).toBe(200);
    expect(services.start).toHaveBeenCalledWith(
      TEST_ADMIN,
      'restore',
      TEST_BACKUP,
      'RESTORE ERP DATA',
    );
  });
  it('allows an admin backup without requiring a password reset or deleting anything', async () => {
    const response = await dataManagementHandler(services)(
      request({ action: 'start', kind: 'backup' }),
    );
    expect(response.status).toBe(200);
    expect(services.start).toHaveBeenCalledWith(TEST_ADMIN, 'backup', null, '');
    expect(services.verifyPassword).not.toHaveBeenCalled();
    expect(services.step).not.toHaveBeenCalled();
  });
  it('validates all operation IDs and import offsets', async () => {
    const handler = dataManagementHandler(services);
    for (const body of [
      { action: 'step', operation: 'invalid' },
      { action: 'download', backup: '../file' },
      { action: 'download_files', backup: TEST_BACKUP, offset: -1 },
      { action: 'import_upload', backup: TEST_BACKUP, index: 1.2 },
    ])
      expect((await handler(request(body))).status).toBe(400);
    expect(services.step).not.toHaveBeenCalled();
    expect(services.download).not.toHaveBeenCalled();
  });
  it('does not permit cross-origin requests and handles OPTIONS without authentication', async () => {
    const handler = dataManagementHandler(services);
    expect(
      (await handler(request({ action: 'list' }, 'token', 'https://foreign.test'))).status,
    ).toBe(403);
    expect(
      (
        await handler(
          new Request('https://example.test', {
            method: 'OPTIONS',
            headers: { origin: 'http://localhost:4200' },
          }),
        )
      ).status,
    ).toBe(204);
    expect(services.authenticate).not.toHaveBeenCalled();
  });
  it('rejects oversized request bodies before reading them', async () => {
    const r = request({ action: 'import_start' });
    r.headers.set('content-length', String(100 * 1024 * 1024));
    expect((await dataManagementHandler(services)(r)).status).toBe(413);
    expect(services.importStart).not.toHaveBeenCalled();
  });
  it('redacts unexpected internal errors and returns actionable operation errors', async () => {
    const handler = dataManagementHandler(services);
    vi.mocked(services.step).mockRejectedValueOnce(
      new DataManagementError(409, 'Another operation needs to finish.'),
    );
    expect(await (await handler(request({ action: 'step', operation: TEST_OP }))).json()).toEqual({
      error: 'Another operation needs to finish.',
    });
    vi.mocked(services.list).mockRejectedValueOnce(new Error('secret-service-key'));
    const result = await handler(request({ action: 'list' }));
    expect(await result.text()).not.toContain('secret-service-key');
    expect(result.headers.get('cache-control')).toBe('no-store');
  });
});
