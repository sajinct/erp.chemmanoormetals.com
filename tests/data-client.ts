import { Blob } from 'node:buffer';
import {
  BackupRecord,
  DataOperation,
  DataSnapshot,
} from '../supabase/functions/data-management/format';
import {
  dataSnapshot,
  backupRecord,
  dataOperation,
  TEST_ADMIN,
  TEST_BACKUP,
} from './data-fixtures';

/** In-memory Storage/API adapter for interruption tests. SQL behavior is
 * verified separately against real PostgreSQL in test-data-management.mjs. */
export class FakeDataClient {
  rows: Record<string, Record<string, any>[]>;
  files = new Map<string, Uint8Array>();
  snapshot = dataSnapshot();
  applyCount = 0;
  lastApplied: DataSnapshot | null = null;
  failCopy = false;
  failRemove = false;
  loseApplyResponse = false;
  readonly op: DataOperation;
  readonly auth = {
    getUser: async () => ({
      data: { user: { id: TEST_ADMIN, email: 'admin@example.test' } },
      error: null,
    }),
  };
  constructor(kind: DataOperation['kind'] = 'backup') {
    this.op = dataOperation(kind);
    const b = backupRecord();
    b.kind = kind === 'backup' ? 'manual' : 'safety';
    this.rows = {
      data_operations: [this.op],
      data_backups: [b],
      profiles: [{ id: TEST_ADMIN, active: true, role: 'admin' }],
    };
    this.files.set('project-files/demo/photo.jpg', new TextEncoder().encode('data'));
    if (kind === 'restore') {
      const source = backupRecord();
      source.id = '00000000-0000-0000-0000-000000000004';
      source.status = 'ready';
      source.snapshot_path = `${source.id}/database.json`;
      source.file_manifest = [
        {
          ...source.file_manifest[0],
          path: 'old/photo.jpg',
          backup_path: `${source.id}/files/0.bin`,
        },
      ];
      this.rows['data_backups'].push(source);
      this.op.restore_id = source.id;
      const doc = dataSnapshot();
      doc.files = source.file_manifest;
      doc.tables.attachments = [{ id: 'attachment', path: 'old/photo.jpg' }];
      doc.tables.quotes = [
        { id: 'quote', pdf_path: 'old/photo.jpg', share_code: 'original-short-code' },
      ];
      this.files.set(
        `erp-backups/${source.snapshot_path}`,
        new TextEncoder().encode(JSON.stringify(doc)),
      );
      this.files.set(
        `erp-backups/${source.file_manifest[0].backup_path}`,
        new TextEncoder().encode('past'),
      );
    }
  }
  from(table: string) {
    return new FakeQuery(this, table);
  }
  async rpc(name: string, params?: Record<string, any>) {
    if (name === 'erp_claim_data_step') {
      if (this.op.phase !== 'failed' && this.op.phase !== 'complete')
        this.op.step_token = crypto.randomUUID();
      return ok(this.op);
    }
    if (name === 'erp_data_snapshot') return ok(this.snapshot);
    if (name === 'erp_data_schema') return ok(this.snapshot.schema);
    if (name === 'erp_data_files') return ok(this.op.old_files);
    if (name === 'erp_apply_data_operation') {
      this.applyCount++;
      this.lastApplied = params?.['p_snapshot'] ?? null;
      this.op.phase = 'cleanup';
      this.op.position = 0;
      if (this.loseApplyResponse) {
        this.loseApplyResponse = false;
        return { data: null, error: { message: 'Response lost after commit' } };
      }
      return ok(this.op);
    }
    throw new Error(`Unexpected RPC ${name}`);
  }
  storage = {
    from: (bucket: string) => ({
      upload: async (path: string, body: Blob) => {
        this.files.set(`${bucket}/${path}`, new Uint8Array(await body.arrayBuffer()));
        return ok({ path });
      },
      download: async (path: string) => {
        const bytes = this.files.get(`${bucket}/${path}`);
        return bytes
          ? { data: new Blob([new Uint8Array(bytes)]), error: null }
          : { data: null, error: { message: 'File missing' } };
      },
      copy: async (source: string, destination: string, options: { destinationBucket: string }) => {
        if (this.failCopy)
          return { data: null, error: { message: 'Storage copy unavailable', statusCode: '503' } };
        const bytes = this.files.get(`${bucket}/${source}`);
        if (!bytes)
          return { data: null, error: { message: 'Source file missing', statusCode: '404' } };
        const key = `${options.destinationBucket}/${destination}`;
        if (this.files.has(key))
          return { data: null, error: { message: 'Already exists', statusCode: '409' } };
        this.files.set(key, new Uint8Array(bytes));
        return ok({ path: destination });
      },
      remove: async (paths: string[]) => {
        if (this.failRemove)
          return { data: null, error: { message: 'Storage removal unavailable' } };
        for (const path of paths) this.files.delete(`${bucket}/${path}`);
        return ok(paths);
      },
      createSignedUrls: async (paths: string[]) =>
        ok(paths.map((path) => ({ path, signedUrl: `https://private.test/${path}` }))),
      createSignedUploadUrl: async (path: string) => ok({ path, token: 'test-upload-token' }),
    }),
  };
  get backup(): BackupRecord {
    return this.rows['data_backups'].find((b) => b['id'] === TEST_BACKUP) as BackupRecord;
  }
}
const clone = <T>(value: T): T => structuredClone(value);
const ok = <T>(value: T) => ({ data: clone(value), error: null });
class FakeQuery {
  private filters: ((row: Record<string, any>) => boolean)[] = [];
  private patch: Record<string, any> | null = null;
  private inserted: Record<string, any> | null = null;
  private singleRow = false;
  constructor(
    private client: FakeDataClient,
    private table: string,
  ) {}
  select() {
    return this;
  }
  order() {
    return this;
  }
  limit() {
    return this;
  }
  eq(key: string, value: unknown) {
    this.filters.push((row) => row[key] === value);
    return this;
  }
  not(key: string, _operator: string, value: string) {
    this.filters.push((row) => !value.replace(/[()]/g, '').split(',').includes(row[key]));
    return this;
  }
  update(value: Record<string, unknown>) {
    this.patch = value;
    return this;
  }
  insert(value: Record<string, unknown>) {
    this.inserted = value;
    return this;
  }
  single() {
    this.singleRow = true;
    return this;
  }
  maybeSingle() {
    this.singleRow = true;
    return this;
  }
  then(resolve: (result: any) => unknown, reject?: (error: unknown) => unknown) {
    return Promise.resolve()
      .then(() => {
        const source = this.client.rows[this.table] || [];
        let rows = source.filter((row) => this.filters.every((test) => test(row)));
        if (this.inserted) {
          const row = { status: 'preparing', verified_files: 0, error: null, ...this.inserted };
          source.push(row);
          rows = [row];
        }
        if (this.patch) for (const row of rows) Object.assign(row, this.patch);
        return ok(this.singleRow ? (rows[0] ?? null) : rows);
      })
      .then(resolve, reject);
  }
}
