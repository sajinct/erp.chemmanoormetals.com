import { DataManagementError, MAX_SNAPSHOT_BYTES, UUID } from './format.ts';

export interface DataManagementServices {
  authenticate(token: string): Promise<{ id: string; email?: string } | null>;
  isAdmin(id: string): Promise<boolean>;
  verifyPassword(email: string, password: string): Promise<boolean>;
  list(): Promise<unknown>;
  start(
    actor: string,
    kind: 'backup' | 'clear' | 'restore',
    restore: string | null,
    confirmation: string,
  ): Promise<unknown>;
  step(actor: string, operation: string): Promise<unknown>;
  abort(actor: string, operation: string): Promise<unknown>;
  download(backup: string): Promise<unknown>;
  downloadFiles(backup: string, offset: number): Promise<unknown>;
  importStart(actor: string, snapshot: unknown): Promise<unknown>;
  importUpload(backup: string, index: number): Promise<unknown>;
  importFinish(backup: string): Promise<unknown>;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const limit = MAX_SNAPSHOT_BYTES + 1024 * 1024;
  if (Number(request.headers.get('content-length') || 0) > limit)
    throw new DataManagementError(413, 'The backup data is too large.');
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > limit) {
          await reader.cancel();
          throw new DataManagementError(413, 'The backup data is too large.');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DataManagementError(400, 'Send valid data-management details.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DataManagementError(400, 'Send valid data-management details.');
  return value as Record<string, unknown>;
}

export function dataManagementHandler(
  services: DataManagementServices,
  appOrigin = 'https://erp.chemmanoormetals.com',
) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin');
    const allowed =
      !origin || origin === appOrigin || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
    const headers = {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': allowed ? origin || appOrigin : appOrigin,
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      Vary: 'Origin',
    };
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers });
    if (!allowed) return json(403, { error: 'This origin is not allowed.' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json(405, { error: 'Use POST for data management.' });
    try {
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '')?.[1];
      if (!token) return json(401, { error: 'Please sign in again.' });
      const user = await services.authenticate(token);
      if (!user) return json(401, { error: 'Your session has expired. Please sign in again.' });
      if (!(await services.isAdmin(user.id)))
        return json(403, { error: 'Only active admins can manage ERP data.' });
      const body = await readBody(request);
      const id = (field: string): string => {
        const value = body[field];
        if (typeof value !== 'string' || !UUID.test(value))
          throw new DataManagementError(400, 'Choose a valid backup or operation.');
        return value;
      };
      let result: unknown;
      switch (body['action']) {
        case 'list':
          result = await services.list();
          break;
        case 'start': {
          const kind = body['kind'];
          if (kind !== 'backup' && kind !== 'clear' && kind !== 'restore')
            throw new DataManagementError(400, 'Choose backup, clear or restore.');
          let confirmation = '';
          if (kind !== 'backup') {
            confirmation = kind === 'clear' ? 'CLEAR ERP DATA' : 'RESTORE ERP DATA';
            if (body['confirmation'] !== confirmation)
              throw new DataManagementError(400, `Type ${confirmation} to confirm.`);
            const password = body['password'];
            if (
              !user.email ||
              typeof password !== 'string' ||
              !password ||
              password.length > 128 ||
              !(await services.verifyPassword(user.email, password))
            ) {
              throw new DataManagementError(403, 'Your current password could not be verified.');
            }
          }
          result = await services.start(
            user.id,
            kind,
            kind === 'restore' ? id('backup') : null,
            confirmation,
          );
          break;
        }
        case 'step':
          result = await services.step(user.id, id('operation'));
          break;
        case 'abort':
          result = await services.abort(user.id, id('operation'));
          break;
        case 'download':
          result = await services.download(id('backup'));
          break;
        case 'download_files': {
          const offset = body['offset'];
          if (!Number.isSafeInteger(offset) || Number(offset) < 0)
            throw new DataManagementError(400, 'Choose a valid file offset.');
          result = await services.downloadFiles(id('backup'), Number(offset));
          break;
        }
        case 'import_start':
          result = await services.importStart(user.id, body['snapshot']);
          break;
        case 'import_upload': {
          const index = body['index'];
          if (!Number.isSafeInteger(index) || Number(index) < 0)
            throw new DataManagementError(400, 'Choose a valid backup file.');
          result = await services.importUpload(id('backup'), Number(index));
          break;
        }
        case 'import_finish':
          result = await services.importFinish(id('backup'));
          break;
        default:
          throw new DataManagementError(400, 'Choose a valid data-management action.');
      }
      return json(200, result);
    } catch (error) {
      if (error instanceof DataManagementError) return json(error.status, { error: error.message });
      return json(500, {
        error: 'Data management is temporarily unavailable. Resume the operation or try again.',
      });
    }
  };
}
