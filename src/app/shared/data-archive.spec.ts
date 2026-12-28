import { Blob as NodeBlob } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { strToU8, zipSync, Zip, ZipPassThrough } from 'fflate';
import { vi } from 'vitest';
import { checksum, makeArchive, readArchive } from './data-archive';
import { dataSnapshot, TEST_PROJECT } from '../../../tests/data-fixtures';
import {
  MAX_SNAPSHOT_BYTES,
  MAX_ZIP_BYTES,
  remapSnapshot,
  safeStoragePath,
  stagedFiles,
  validateSnapshot,
} from '../../../supabase/functions/data-management/format';

describe('ERP backup archives', () => {
  beforeEach(() => {
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('crypto', webcrypto);
  });
  afterEach(() => vi.unstubAllGlobals());
  const blob = (bytes: Uint8Array) => new NodeBlob([new Uint8Array(bytes)]) as unknown as Blob;
  it('round trips records and binary files with SHA-256 integrity checks', async () => {
    const original = dataSnapshot();
    original.tables.leads = [{ id: 'lead', name: 'Demo enquiry' }];
    const archive = await makeArchive(original, { 'files/0.bin': strToU8('data') });
    const result = await readArchive(archive, TEST_PROJECT);
    expect(result.snapshot.tables.leads).toEqual(original.tables.leads);
    expect([...result.files['files/0.bin']]).toEqual([...strToU8('data')]);
    expect(result.snapshot.files[0].sha256).toBe(await checksum(strToU8('data')));
    expect(original.files[0].sha256).toBeUndefined();
  });
  it('rejects a damaged file even when its byte count still matches', async () => {
    const snapshot = dataSnapshot();
    snapshot.files[0].sha256 = await checksum(strToU8('data'));
    const archive = zipSync(
      { 'manifest.json': strToU8(JSON.stringify(snapshot)), 'files/0.bin': strToU8('evil') },
      { level: 0 },
    );
    await expect(readArchive(blob(archive), TEST_PROJECT)).rejects.toThrow(
      'integrity check failed',
    );
  });
  it('rejects missing files and foreign project backups', async () => {
    const snapshot = dataSnapshot();
    snapshot.files[0].sha256 = await checksum(strToU8('data'));
    const missing = zipSync({ 'manifest.json': strToU8(JSON.stringify(snapshot)) }, { level: 0 });
    await expect(readArchive(blob(missing), TEST_PROJECT)).rejects.toThrow('file list');
    const archive = await makeArchive(snapshot, { 'files/0.bin': strToU8('data') });
    await expect(readArchive(archive, 'another-project')).rejects.toThrow(
      'different Supabase project',
    );
  });
  it('rejects path traversal and unexpected archive entries', async () => {
    const zip = zipSync(
      { '../escape': strToU8('x'), 'manifest.json': strToU8('{}') },
      { level: 0 },
    );
    await expect(readArchive(blob(zip), TEST_PROJECT)).rejects.toThrow('unexpected entries');
    expect(safeStoragePath('../photo.jpg')).toBe(false);
    expect(safeStoragePath('/photo.jpg')).toBe(false);
    expect(safeStoragePath('folder/../photo.jpg')).toBe(false);
    expect(safeStoragePath('folder\\photo.jpg')).toBe(false);
    expect(safeStoragePath('project/photo.jpg')).toBe(true);
  });
  it('rejects duplicate ZIP entries', async () => {
    const chunks: Uint8Array[] = [];
    const archive = new Zip((error, data) => {
      if (error) throw error;
      chunks.push(data);
    });
    for (let i = 0; i < 2; i++) {
      const file = new ZipPassThrough('manifest.json');
      archive.add(file);
      file.push(strToU8('{}'), true);
    }
    archive.end();
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    await expect(readArchive(blob(bytes), TEST_PROJECT)).rejects.toThrow('duplicate');
  });
  it('bounds declared uncompressed size before inflating a ZIP entry', async () => {
    const archive = zipSync({ 'manifest.json': strToU8('{}') }, { level: 0 });
    new DataView(archive.buffer, archive.byteOffset, archive.byteLength).setUint32(
      22,
      MAX_SNAPSHOT_BYTES + 1,
      true,
    );
    await expect(readArchive(blob(archive), TEST_PROJECT)).rejects.toThrow('allowed size');
  });
  it('rejects incomplete table lists and missing attachment references', () => {
    const snapshot = dataSnapshot();
    Reflect.deleteProperty(snapshot.tables, 'payments');
    expect(() => validateSnapshot(snapshot, TEST_PROJECT)).toThrow('incomplete');
    const missing = dataSnapshot();
    missing.tables.attachments = [{ path: 'absent.jpg' }];
    expect(() => validateSnapshot(missing, TEST_PROJECT)).toThrow('attachment is missing');
  });
  it('rejects archives above the import limit without reading their contents', async () => {
    const archive = new NodeBlob(['x']);
    Object.defineProperty(archive, 'size', { value: MAX_ZIP_BYTES + 1 });
    await expect(readArchive(archive as unknown as Blob, TEST_PROJECT)).rejects.toThrow(
      'size limit',
    );
  });
  it('stages restore files under a unique operation and refreshes PDF links', async () => {
    const snapshot = dataSnapshot();
    snapshot.tables.attachments = [{ path: 'demo/photo.jpg' }];
    snapshot.tables.quotes = [
      {
        pdf_path: 'demo/photo.jpg',
        share_code: 'existing-short-code',
        share_url: 'https://expired.test',
        share_expires_at: '2000-01-01',
      },
    ];
    const id = '00000000-0000-0000-0000-000000000005';
    const files = stagedFiles(snapshot.files, id);
    const signed = vi.fn(async () => 'https://new.test/pdf');
    const restored = await remapSnapshot(snapshot, files, signed);
    expect(restored.tables.attachments[0]['path']).toBe(files[0].path);
    expect(restored.tables.quotes[0]['pdf_path']).toBe(files[0].path);
    expect(restored.tables.quotes[0]['share_code']).toBe('existing-short-code');
    expect(restored.tables.quotes[0]['share_url']).toBe('https://new.test/pdf');
    expect(snapshot.tables.attachments[0]['path']).toBe('demo/photo.jpg');
    expect(files[0].path).toMatch(new RegExp(`^__restore/${id}/`));
  });
});
