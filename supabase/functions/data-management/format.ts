export const DATA_TABLES = [
  'leads',
  'lead_activities',
  'customers',
  'products',
  'projects',
  'measurements',
  'measurement_items',
  'attachments',
  'quotes',
  'quote_items',
  'payments',
  'settings',
  'counters',
] as const;
export const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 10000;
export const MAX_ZIP_BYTES = MAX_ARCHIVE_BYTES + MAX_SNAPSHOT_BYTES + MAX_FILES * 512;
export interface BackupFile {
  path: string;
  archive_entry: string;
  backup_path: string;
  size: number;
  mime: string;
  updated_at?: string;
  sha256?: string;
}
export interface DataSnapshot {
  format: 'chemmanoor-erp-backup';
  version: 1;
  source_project: string;
  created_at: string;
  schema: Record<string, { name: string; type: string }[]>;
  tables: Record<(typeof DATA_TABLES)[number], Record<string, unknown>[]>;
  files: BackupFile[];
  staff_references?: { id: string; name: string }[];
}
export interface BackupRecord {
  id: string;
  created_at: string;
  snapshot_at: string;
  created_by: string;
  kind: 'manual' | 'safety' | 'import';
  status: 'preparing' | 'ready' | 'failed';
  source_project: string;
  snapshot_path: string;
  file_manifest: BackupFile[];
  file_count: number;
  verified_files: number;
  row_counts: Record<string, number>;
  error: string | null;
}
export interface DataOperation {
  id: string;
  actor: string;
  kind: 'backup' | 'clear' | 'restore';
  phase: 'snapshot' | 'backup' | 'stage' | 'apply' | 'cleanup' | 'rollback' | 'complete' | 'failed';
  backup_id: string;
  restore_id: string | null;
  source_project: string;
  position: number;
  old_files: { path: string; size: number; mime: string; updated_at?: string }[];
  new_files: { original: string; path: string }[];
  step_token: string | null;
  error: string | null;
  created_at: string;
  lease_until: string;
}
export type BackupSummary = Pick<
  BackupRecord,
  | 'id'
  | 'created_at'
  | 'snapshot_at'
  | 'created_by'
  | 'kind'
  | 'status'
  | 'source_project'
  | 'file_count'
  | 'row_counts'
  | 'error'
>;
export type DataOperationView = Omit<DataOperation, 'old_files' | 'new_files' | 'step_token'> & {
  old_file_count: number;
  new_file_count: number;
};
export function operationView(op: DataOperation): DataOperationView {
  const { old_files, new_files, step_token, ...value } = op;
  return { ...value, old_file_count: old_files.length, new_file_count: new_files.length };
}
export class DataManagementError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function safeStoragePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 1024 &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !/[\u0000-\u001f]/.test(path) &&
    path.split('/').every((part) => part !== '.' && part !== '..' && part !== '')
  );
}
export function validateSnapshot(
  value: unknown,
  project: string,
  archiveLimits = true,
): asserts value is DataSnapshot {
  const fail = (text: string): never => {
    throw new DataManagementError(400, text);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('Choose a valid ERP backup.');
  const d = value as DataSnapshot;
  if (d.format !== 'chemmanoor-erp-backup' || d.version !== 1)
    fail('Unsupported ERP backup format.');
  if (d.source_project !== project) fail('This backup belongs to a different Supabase project.');
  if (typeof d.created_at !== 'string' || !Number.isFinite(Date.parse(d.created_at)))
    fail('Backup date is invalid.');
  if (
    !d.tables ||
    typeof d.tables !== 'object' ||
    Array.isArray(d.tables) ||
    Object.keys(d.tables).length !== DATA_TABLES.length
  )
    fail('Backup tables are incomplete.');
  for (const table of DATA_TABLES) {
    if (
      !Array.isArray(d.tables[table]) ||
      d.tables[table].some((row) => !row || typeof row !== 'object' || Array.isArray(row))
    )
      fail(`Backup table ${table} is invalid.`);
  }
  if (d.tables.settings.length !== 1 || d.tables.settings[0]?.['id'] !== 1)
    fail('Backup needs one company settings record.');
  if (
    !d.schema ||
    typeof d.schema !== 'object' ||
    Array.isArray(d.schema) ||
    Object.keys(d.schema).length !== DATA_TABLES.length ||
    DATA_TABLES.some((t) => !Array.isArray(d.schema[t]))
  )
    fail('Backup schema is missing.');
  if (!Array.isArray(d.files) || d.files.length > MAX_FILES)
    fail('Backup file list is invalid or too large.');
  const paths = new Set<string>();
  const entries = new Set<string>();
  let total = 0;
  for (const file of d.files) {
    if (
      !file ||
      !safeStoragePath(file.path) ||
      !/^files\/[0-9]+\.bin$/.test(file.archive_entry) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > MAX_FILE_BYTES ||
      typeof file.mime !== 'string' ||
      file.mime.length > 200
    )
      fail('Backup contains an invalid file entry.');
    if (paths.has(file.path) || entries.has(file.archive_entry))
      fail('Backup contains duplicate file entries.');
    paths.add(file.path);
    entries.add(file.archive_entry);
    total += file.size;
    if (file.sha256 && !/^[a-f0-9]{64}$/.test(file.sha256))
      fail('Backup file checksum is invalid.');
  }
  for (const row of d.tables.attachments)
    if (typeof row['path'] !== 'string' || !paths.has(row['path']))
      fail('An attachment is missing from this backup.');
  for (const row of d.tables.quotes)
    if (row['pdf_path'] && (typeof row['pdf_path'] !== 'string' || !paths.has(row['pdf_path'])))
      fail('A quotation PDF is missing from this backup.');
  if (archiveLimits && total > MAX_ARCHIVE_BYTES)
    fail('This backup exceeds the 500 MB archive limit.');
}
export function rowCounts(snapshot: DataSnapshot): Record<string, number> {
  return Object.fromEntries(DATA_TABLES.map((t) => [t, snapshot.tables[t].length]));
}
export function stagedFiles(
  files: BackupFile[],
  operation: string,
): { original: string; path: string }[] {
  if (!UUID.test(operation)) throw new DataManagementError(400, 'Invalid operation.');
  return files.map((file, index) => ({
    original: file.path,
    path: `__restore/${operation}/${index}-${file.path
      .split('/')
      .pop()!
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(-160)}`,
  }));
}
export async function remapSnapshot(
  snapshot: DataSnapshot,
  files: { original: string; path: string }[],
  signedUrl: (path: string) => Promise<string>,
): Promise<DataSnapshot> {
  const result = structuredClone(snapshot);
  const paths = new Map(files.map((f) => [f.original, f.path]));
  for (const row of result.tables.attachments) {
    const path = paths.get(String(row['path']));
    if (!path) throw new DataManagementError(400, 'An attachment is missing from the restore.');
    row['path'] = path;
  }
  for (const row of result.tables.quotes) {
    if (row['pdf_path']) {
      const path = paths.get(String(row['pdf_path']));
      if (!path) throw new DataManagementError(400, 'A quotation PDF is missing from the restore.');
      row['pdf_path'] = path;
      row['share_url'] = row['share_code'] ? await signedUrl(path) : null;
      row['share_expires_at'] = row['share_code']
        ? new Date(Date.now() + 30 * 86400000).toISOString()
        : null;
    } else {
      row['share_url'] = null;
      row['share_expires_at'] = null;
    }
  }
  return result;
}
