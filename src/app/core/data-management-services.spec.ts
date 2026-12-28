import { Blob as NodeBlob } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { vi } from 'vitest';
import { dataManagementServices } from '../../../supabase/functions/data-management/services';
import { FakeDataClient } from '../../../tests/data-client';
import { TEST_ADMIN, TEST_OP, TEST_PROJECT } from '../../../tests/data-fixtures';

describe('Resumable ERP file operations', () => {
  beforeEach(() => {
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('crypto', webcrypto);
  });
  afterEach(() => vi.unstubAllGlobals());
  const services = (client: FakeDataClient) =>
    dataManagementServices(client, { project: TEST_PROJECT, verifyPassword: async () => true });
  async function finish(client: FakeDataClient) {
    const api = services(client);
    for (let i = 0; i < 15 && !['failed', 'complete'].includes(client.op.phase); i++)
      await api.step(TEST_ADMIN, TEST_OP);
    return client.op;
  }
  it('backs up database and files without deleting live data', async () => {
    const client = new FakeDataClient();
    await finish(client);
    expect(client.op.phase).toBe('complete');
    expect(client.backup.status).toBe('ready');
    expect(client.files.has('erp-backups/' + client.backup.snapshot_path)).toBe(true);
    expect(client.files.has('erp-backups/' + client.backup.file_manifest[0].backup_path)).toBe(
      true,
    );
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(true);
    expect(client.applyCount).toBe(0);
  });
  it('never clears records when a safety backup file copy fails', async () => {
    const client = new FakeDataClient('clear');
    const api = services(client);
    await api.step(TEST_ADMIN, TEST_OP);
    client.failCopy = true;
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.op.phase).toBe('failed');
    expect(client.backup.status).toBe('failed');
    expect(client.applyCount).toBe(0);
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(true);
  });
  it('clears live files only after the safety backup and DB commit', async () => {
    const client = new FakeDataClient('clear');
    const api = services(client);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.op.phase).toBe('apply');
    expect(client.backup.status).toBe('ready');
    expect(client.applyCount).toBe(0);
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.op.phase).toBe('cleanup');
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(true);
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(false);
    expect(client.files.has('erp-backups/' + client.backup.file_manifest[0].backup_path)).toBe(
      true,
    );
    expect(client.op.phase).toBe('complete');
  });
  it('stages restore files and refreshes PDF links before applying records', async () => {
    const client = new FakeDataClient('restore');
    await finish(client);
    expect(client.op.phase).toBe('complete');
    expect(client.applyCount).toBe(1);
    const restored = client.lastApplied!;
    expect(restored.tables.attachments[0]['path']).toContain(`__restore/${TEST_OP}/`);
    expect(restored.tables.quotes[0]['pdf_path']).toBe(restored.tables.attachments[0]['path']);
    expect(restored.tables.quotes[0]['share_url']).toContain('https://private.test/__restore/');
    expect(restored.tables.quotes[0]['share_code']).toBe('original-short-code');
    expect(
      client.files.has('project-files/' + String(restored.tables.attachments[0]['path'])),
    ).toBe(true);
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(false);
  });
  it('rolls back staging on copy failure while keeping current files intact', async () => {
    const client = new FakeDataClient('restore');
    const api = services(client);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    client.failCopy = true;
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.op.phase).toBe('rollback');
    expect(client.applyCount).toBe(0);
    await api.step(TEST_ADMIN, TEST_OP);
    expect(client.op.phase).toBe('failed');
    expect(client.backup.status).toBe('ready');
    expect(client.files.has('project-files/demo/photo.jpg')).toBe(true);
    expect(
      [...client.files.keys()].some((path) => path.startsWith('project-files/__restore/')),
    ).toBe(false);
  });
  it('resumes cleanup after a lost commit response without applying twice', async () => {
    const client = new FakeDataClient('restore');
    const api = services(client);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    client.loseApplyResponse = true;
    await expect(api.step(TEST_ADMIN, TEST_OP)).rejects.toThrow('Response lost after commit');
    expect(client.op.phase).toBe('cleanup');
    expect(client.applyCount).toBe(1);
    await finish(client);
    expect(client.applyCount).toBe(1);
    expect(client.op.phase).toBe('complete');
    expect(client.files.has('project-files/' + client.op.new_files[0].path)).toBe(true);
  });
  it('keeps cleanup resumable when storage removal fails', async () => {
    const client = new FakeDataClient('clear');
    const api = services(client);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    await api.step(TEST_ADMIN, TEST_OP);
    client.failRemove = true;
    await expect(api.step(TEST_ADMIN, TEST_OP)).rejects.toThrow('Storage removal unavailable');
    expect(client.op.phase).toBe('cleanup');
    client.failRemove = false;
    await finish(client);
    expect(client.op.phase).toBe('complete');
    expect(client.applyCount).toBe(1);
  });
  it('rejects a corrupt uploaded file before an import can become restorable', async () => {
    const client = new FakeDataClient();
    const api = services(client);
    client.backup.kind = 'import';
    client.backup.file_manifest[0].sha256 = '0'.repeat(64);
    client.files.set(
      'erp-backups/' + client.backup.file_manifest[0].backup_path,
      new TextEncoder().encode('data'),
    );
    await expect(api.importFinish(client.backup.id)).rejects.toThrow('checksum check');
    expect(client.backup.status).toBe('failed');
    expect(client.applyCount).toBe(0);
  });
});
