import type { DataManagementServices } from './handler.ts';
import {
  BackupRecord,
  BackupSummary,
  DataManagementError,
  DataOperation,
  DataOperationView,
  DataSnapshot,
  MAX_SNAPSHOT_BYTES,
  remapSnapshot,
  rowCounts,
  stagedFiles,
  validateSnapshot,
  operationView,
} from './format.ts';

export interface DataClient {
  from(table: string): any;
  rpc(name: string, params?: object): any;
  storage: { from(bucket: string): any };
  auth: { getUser(token: string): Promise<any> };
}
/** The privileged client is injected so file failure/retry paths are testable. */
export function dataManagementServices(
  admin: DataClient,
  config: {
    project: string;
    verifyPassword(email: string, password: string): Promise<boolean>;
  },
): DataManagementServices {
  const project = config.project;
  const BACKUPS = 'erp-backups';
  const FILES = 'project-files';
  const BATCH = 5;
  function fail(error: { message: string; code?: string }): never {
    throw new DataManagementError(error.code === '42501' ? 403 : 409, error.message);
  }
  async function db<T>(
    query: PromiseLike<{ data: T | null; error: { message: string; code?: string } | null }>,
  ): Promise<T> {
    const result = await query;
    if (result.error) fail(result.error);
    return result.data as T;
  }
  async function backup(id: string, ready = true): Promise<BackupRecord> {
    const value = await db<BackupRecord | null>(
      admin.from('data_backups').select('*').eq('id', id).maybeSingle(),
    );
    if (!value || value.source_project !== project || (ready && value.status !== 'ready'))
      throw new DataManagementError(404, 'Choose a complete backup from this ERP project.');
    return value;
  }
  async function job(id: string): Promise<DataOperation> {
    return await db<DataOperation>(admin.from('data_operations').select('*').eq('id', id).single());
  }
  async function patchJob(
    op: DataOperation,
    patch: Record<string, unknown>,
  ): Promise<DataOperation> {
    return await db<DataOperation>(
      admin
        .from('data_operations')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', op.id)
        .eq('step_token', op.step_token)
        .select('*')
        .single(),
    );
  }
  async function document(b: BackupRecord): Promise<DataSnapshot> {
    const result = await admin.storage.from(BACKUPS).download(b.snapshot_path);
    if (result.error || !result.data)
      throw new DataManagementError(409, 'Backup data could not be read.');
    if (result.data.size > MAX_SNAPSHOT_BYTES)
      throw new DataManagementError(413, 'Backup data exceeds the 25 MB snapshot limit.');
    const value = JSON.parse(await result.data.text());
    validateSnapshot(value, project, false);
    return value;
  }
  async function storeDocument(b: BackupRecord, value: DataSnapshot): Promise<void> {
    const text = JSON.stringify(value);
    if (new TextEncoder().encode(text).length > MAX_SNAPSHOT_BYTES)
      throw new DataManagementError(413, 'Backup data exceeds the 25 MB snapshot limit.');
    const result = await admin.storage
      .from(BACKUPS)
      .upload(b.snapshot_path, new Blob([text], { type: 'application/json' }), {
        upsert: true,
        contentType: 'application/json',
      });
    if (result.error) fail(result.error);
  }
  async function copy(
    sourceBucket: string,
    source: string,
    destinationBucket: string,
    destination: string,
  ): Promise<void> {
    const result = await admin.storage
      .from(sourceBucket)
      .copy(source, destination, { destinationBucket });
    if (
      result.error &&
      String(result.error.statusCode) !== '409' &&
      !/already exists|duplicate/i.test(result.error.message)
    )
      fail(result.error);
  }
  async function signedFiles(paths: string[]): Promise<Map<string, string>> {
    const urls = new Map<string, string>();
    for (let offset = 0; offset < paths.length; offset += 100) {
      const batch = paths.slice(offset, offset + 100);
      const result = await admin.storage.from(FILES).createSignedUrls(batch, 30 * 86400);
      if (result.error) fail(result.error);
      for (let i = 0; i < batch.length; i++) {
        const file = result.data[i];
        if (file.error || !file.signedUrl)
          throw new DataManagementError(409, 'A restored quotation PDF could not be linked.');
        urls.set(batch[i], file.signedUrl);
      }
    }
    return urls;
  }

  async function step(actor: string, id: string): Promise<{ operation: DataOperationView }> {
    let op = await db<DataOperation>(
      admin.rpc('erp_claim_data_step', { p_actor: actor, p_operation: id }),
    );
    if (op.phase === 'complete' || op.phase === 'failed') return { operation: operationView(op) };
    try {
      const b = await backup(op.backup_id, false);
      switch (op.phase) {
        case 'snapshot': {
          const value = await db<DataSnapshot>(
            admin.rpc('erp_data_snapshot', {
              p_actor: actor,
              p_operation: op.id,
              p_token: op.step_token,
            }),
          );
          validateSnapshot(value, project, false);
          await storeDocument(b, value);
          await db(
            admin
              .from('data_backups')
              .update({ row_counts: rowCounts(value) })
              .eq('id', b.id),
          );
          op = await patchJob(op, { phase: 'backup', position: 0 });
          break;
        }
        case 'backup': {
          const end = Math.min(op.position + BATCH, b.file_manifest.length);
          for (let i = op.position; i < end; i++) {
            const f = b.file_manifest[i];
            await copy(FILES, f.path, BACKUPS, f.backup_path);
          }
          if (end === b.file_manifest.length) {
            const current = await db<unknown>(admin.rpc('erp_data_files'));
            if (JSON.stringify(current) !== JSON.stringify(op.old_files))
              throw new DataManagementError(
                409,
                'Project files changed while backing up. Start again.',
              );
            await db(
              admin.from('data_backups').update({ status: 'ready', error: null }).eq('id', b.id),
            );
            op = await patchJob(op, {
              phase: op.kind === 'backup' ? 'complete' : op.kind === 'restore' ? 'stage' : 'apply',
              position: 0,
            });
          } else op = await patchJob(op, { position: end });
          break;
        }
        case 'stage': {
          const source = await backup(op.restore_id!);
          let files = op.new_files;
          if (!files.length && source.file_manifest.length) {
            files = stagedFiles(source.file_manifest, op.id);
            op = await patchJob(op, { new_files: files });
          }
          const end = Math.min(op.position + BATCH, source.file_manifest.length);
          for (let i = op.position; i < end; i++)
            await copy(BACKUPS, source.file_manifest[i].backup_path, FILES, files[i].path);
          op = await patchJob(
            op,
            end === source.file_manifest.length
              ? { phase: 'apply', position: 0 }
              : { position: end },
          );
          break;
        }
        case 'apply': {
          let value: DataSnapshot | null = null;
          if (op.kind === 'restore') {
            const original = await document(await backup(op.restore_id!));
            const files = new Map(op.new_files.map((f) => [f.original, f.path]));
            const pdfs = [
              ...new Set(
                original.tables.quotes
                  .filter((q) => q['pdf_path'])
                  .map((q) => files.get(String(q['pdf_path'])))
                  .filter((p): p is string => !!p),
              ),
            ];
            const urls = await signedFiles(pdfs);
            value = await remapSnapshot(original, op.new_files, async (path) => {
              const url = urls.get(path);
              if (!url)
                throw new DataManagementError(409, 'A restored quotation PDF could not be linked.');
              return url;
            });
          }
          op = await db<DataOperation>(
            admin.rpc('erp_apply_data_operation', {
              p_actor: actor,
              p_operation: op.id,
              p_token: op.step_token,
              p_snapshot: value,
            }),
          );
          break;
        }
        case 'cleanup':
        case 'rollback': {
          const files = op.phase === 'cleanup' ? op.old_files : op.new_files;
          const end = Math.min(op.position + 100, files.length);
          if (end > op.position) {
            const result = await admin.storage
              .from(FILES)
              .remove(files.slice(op.position, end).map((f) => f.path));
            if (result.error) fail(result.error);
          }
          op = await patchJob(
            op,
            end === files.length
              ? { phase: op.phase === 'cleanup' ? 'complete' : 'failed', position: end }
              : { position: end },
          );
          break;
        }
      }
    } catch (error) {
      // A lost HTTP response after the atomic DB commit must continue cleanup,
      // never roll back files referenced by the restored database.
      const current = await job(op.id);
      if (current.phase === 'cleanup' || current.phase === 'rollback') throw error;
      const message = error instanceof Error ? error.message : 'Data operation failed.';
      await db(
        admin
          .from('data_backups')
          .update({ status: 'failed', error: message })
          .eq('id', current.backup_id)
          .eq('status', 'preparing'),
      );
      op = await patchJob(op, {
        phase: current.new_files.length ? 'rollback' : 'failed',
        position: 0,
        error: message,
      });
    } finally {
      await db(
        admin
          .from('data_operations')
          .update({ step_token: null, step_until: null })
          .eq('id', op.id)
          .eq('step_token', op.step_token),
      );
    }
    return { operation: operationView(await job(op.id)) };
  }

  return {
    async authenticate(token) {
      const result = await admin.auth.getUser(token);
      return result.error ? null : result.data.user;
    },
    async isAdmin(id) {
      const p = await db<{ role: string; active: boolean } | null>(
        admin.from('profiles').select('role,active').eq('id', id).maybeSingle(),
      );
      return !!p?.active && p.role === 'admin';
    },
    verifyPassword: config.verifyPassword,
    async list() {
      const [backups, operations] = await Promise.all([
        db<BackupSummary[]>(
          admin
            .from('data_backups')
            .select(
              'id,created_at,snapshot_at,created_by,kind,status,source_project,file_count,row_counts,error',
            )
            .order('created_at', { ascending: false })
            .limit(100),
        ),
        db<DataOperation[]>(
          admin
            .from('data_operations')
            .select('*')
            .not('phase', 'in', '(complete,failed)')
            .order('created_at', { ascending: false })
            .limit(1),
        ),
      ]);
      return { backups, operation: operations[0] ? operationView(operations[0]) : null };
    },
    async start(actor, kind, restore, confirmation) {
      const op = await db<DataOperation>(
        admin.rpc('erp_begin_data_operation', {
          p_actor: actor,
          p_kind: kind,
          p_restore: restore,
          p_project: project,
          p_confirmation: confirmation,
        }),
      );
      return { operation: operationView(op) };
    },
    step,
    async abort(actor, id) {
      let op = await db<DataOperation>(
        admin.rpc('erp_claim_data_step', { p_actor: actor, p_operation: id }),
      );
      try {
        if (op.phase === 'cleanup' || op.phase === 'complete')
          throw new DataManagementError(
            409,
            'The data change has committed. Finish cleanup, then restore its safety backup if needed.',
          );
        if (op.phase === 'failed') return { operation: operationView(op) };
        await db(
          admin
            .from('data_backups')
            .update({ status: 'failed', error: 'Cancelled by admin' })
            .eq('id', op.backup_id)
            .eq('status', 'preparing'),
        );
        op = await patchJob(op, {
          phase: op.new_files.length ? 'rollback' : 'failed',
          position: 0,
          error: 'Cancelled by admin',
        });
      } finally {
        await db(
          admin
            .from('data_operations')
            .update({ step_token: null, step_until: null })
            .eq('id', op.id)
            .eq('step_token', op.step_token),
        );
      }
      return { operation: operationView(op) };
    },
    async download(id) {
      const b = await backup(id);
      return { snapshot: await document(b) };
    },
    async downloadFiles(id, offset) {
      const b = await backup(id);
      const files = b.file_manifest.slice(offset, offset + 25);
      if (!files.length) return { files: [] };
      const result = await admin.storage.from(BACKUPS).createSignedUrls(
        files.map((f) => f.backup_path),
        600,
      );
      if (result.error) fail(result.error);
      if (result.data.some((f: { error?: string; signedUrl?: string }) => f.error || !f.signedUrl))
        throw new DataManagementError(409, 'A backup file is missing.');
      return { files: files.map((file, i) => ({ ...file, url: result.data[i].signedUrl })) };
    },
    async importStart(actor, value) {
      validateSnapshot(value, project);
      if (value.files.some((f) => !f.sha256))
        throw new DataManagementError(400, 'This archive is missing file checksums.');
      if (
        value.schema &&
        JSON.stringify(value.schema) !== JSON.stringify(await db(admin.rpc('erp_data_schema')))
      ) {
        // JSON key order is irrelevant; the database apply step compares JSONB.
        const schema = await db<Record<string, unknown>>(admin.rpc('erp_data_schema'));
        if (
          Object.keys(schema).some(
            (key) => JSON.stringify(schema[key]) !== JSON.stringify(value.schema[key]),
          )
        )
          throw new DataManagementError(400, 'Backup schema does not match this ERP installation.');
      }
      const id = crypto.randomUUID();
      const files = value.files.map((f, i) => ({ ...f, backup_path: `${id}/files/${i}.bin` }));
      const b = await db<BackupRecord>(
        admin
          .from('data_backups')
          .insert({
            id,
            created_by: actor,
            snapshot_at: value.created_at,
            kind: 'import',
            source_project: project,
            snapshot_path: `${id}/database.json`,
            file_manifest: files,
            row_counts: rowCounts(value),
          })
          .select('*')
          .single(),
      );
      await storeDocument(b, { ...value, files });
      return { backup: b };
    },
    async importUpload(id, index) {
      const b = await backup(id, false);
      if (b.kind !== 'import' || b.status !== 'preparing' || !b.file_manifest[index])
        throw new DataManagementError(400, 'Choose an incomplete backup file.');
      const path = b.file_manifest[index].backup_path;
      const result = await admin.storage.from(BACKUPS).createSignedUploadUrl(path);
      if (result.error) fail(result.error);
      return { path, token: result.data.token };
    },
    async importFinish(id) {
      const b = await backup(id, false);
      if (b.status === 'ready') return { backup: b };
      if (b.kind !== 'import' || b.status !== 'preparing')
        throw new DataManagementError(400, 'This import cannot be completed.');
      // Verify a small batch on each request so large imports can be resumed.
      const start = b.verified_files;
      const end = Math.min(start + 3, b.file_manifest.length);
      try {
        for (let i = start; i < end; i++) {
          const file = b.file_manifest[i];
          const result = await admin.storage.from(BACKUPS).download(file.backup_path);
          if (result.error || !result.data || result.data.size !== file.size)
            throw new DataManagementError(
              400,
              'An imported file is missing or has the wrong size.',
            );
          const digest = await crypto.subtle.digest('SHA-256', await result.data.arrayBuffer());
          const hex = Array.from(new Uint8Array(digest), (x) =>
            x.toString(16).padStart(2, '0'),
          ).join('');
          if (hex !== file.sha256)
            throw new DataManagementError(400, 'An imported file failed its checksum check.');
        }
        const updated = await db<BackupRecord | null>(
          admin
            .from('data_backups')
            .update({
              verified_files: end,
              status: end === b.file_manifest.length ? 'ready' : 'preparing',
            })
            .eq('id', id)
            .eq('verified_files', start)
            .eq('status', 'preparing')
            .select('*')
            .maybeSingle(),
        );
        return { backup: updated || (await backup(id, false)) };
      } catch (error) {
        await db(
          admin
            .from('data_backups')
            .update({
              status: 'failed',
              error: error instanceof Error ? error.message : 'Import validation failed.',
            })
            .eq('id', id),
        );
        throw error;
      }
    },
  };
}
