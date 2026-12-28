import {
  DATA_TABLES,
  BackupRecord,
  DataOperation,
  DataOperationView,
  DataSnapshot,
} from '../supabase/functions/data-management/format';
export const TEST_ADMIN = '00000000-0000-0000-0000-000000000001';
export const TEST_OP = '00000000-0000-0000-0000-000000000002';
export const TEST_BACKUP = '00000000-0000-0000-0000-000000000003';
export const TEST_PROJECT = 'daqwfqeucgxntkskopau';
export function dataSnapshot(): DataSnapshot {
  const tables = Object.fromEntries(
    DATA_TABLES.map((t) => [t, []]),
  ) as unknown as DataSnapshot['tables'];
  tables.settings = [{ id: 1, company_name: 'Demo company' }];
  return {
    format: 'chemmanoor-erp-backup',
    version: 1,
    source_project: TEST_PROJECT,
    created_at: '2026-12-28T00:00:00Z',
    schema: Object.fromEntries(DATA_TABLES.map((t) => [t, [{ name: 'id', type: 'uuid' }]])),
    tables,
    files: [
      {
        path: 'demo/photo.jpg',
        archive_entry: 'files/0.bin',
        backup_path: `${TEST_BACKUP}/files/0.bin`,
        size: 4,
        mime: 'image/jpeg',
        updated_at: '2026-12-28T00:00:00Z',
      },
    ],
  };
}
export function backupRecord(): BackupRecord {
  const doc = dataSnapshot();
  return {
    id: TEST_BACKUP,
    created_at: doc.created_at,
    snapshot_at: doc.created_at,
    created_by: TEST_ADMIN,
    kind: 'manual',
    status: 'preparing',
    source_project: TEST_PROJECT,
    snapshot_path: `${TEST_BACKUP}/database.json`,
    file_manifest: doc.files,
    file_count: doc.files.length,
    verified_files: 0,
    row_counts: { leads: 12, projects: 3, quotes: 2, payments: 1 },
    error: null,
  };
}
export function dataOperation(
  kind: DataOperation['kind'] = 'backup',
): DataOperation & DataOperationView {
  return {
    id: TEST_OP,
    actor: TEST_ADMIN,
    kind,
    phase: 'snapshot',
    backup_id: TEST_BACKUP,
    restore_id: null,
    source_project: TEST_PROJECT,
    position: 0,
    old_files: [
      { path: 'demo/photo.jpg', size: 4, mime: 'image/jpeg', updated_at: '2026-12-28T00:00:00Z' },
    ],
    new_files: [],
    old_file_count: 1,
    new_file_count: 0,
    step_token: null,
    error: null,
    created_at: '2026-12-28T00:00:00Z',
    lease_until: new Date(Date.now() + 600000).toISOString(),
  };
}
