import { Unzip, UnzipInflate, strFromU8, strToU8, zip } from 'fflate';
import {
  DataSnapshot,
  MAX_ARCHIVE_BYTES,
  MAX_FILE_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_ZIP_BYTES,
  validateSnapshot,
} from '../../../supabase/functions/data-management/format';

export async function checksum(bytes: Uint8Array): Promise<string> {
  const result = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(result), (n) => n.toString(16).padStart(2, '0')).join('');
}
export async function makeArchive(
  snapshot: DataSnapshot,
  files: Record<string, Uint8Array>,
): Promise<Blob> {
  validateSnapshot(snapshot, snapshot.source_project);
  const doc = structuredClone(snapshot);
  const entries: Record<string, Uint8Array> = {};
  for (const file of doc.files) {
    const bytes = files[file.archive_entry];
    if (!bytes || bytes.length !== file.size)
      throw new Error(`Backup file is missing: ${file.path}`);
    file.sha256 = await checksum(bytes);
    entries[file.archive_entry] = bytes;
  }
  entries['manifest.json'] = strToU8(JSON.stringify(doc));
  if (entries['manifest.json'].length > MAX_SNAPSHOT_BYTES)
    throw new Error('Backup data exceeds the 25 MB snapshot limit.');
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, { level: 0 }, (error, data) => (error ? reject(error) : resolve(data)));
  });
  return new Blob([new Uint8Array(bytes)], { type: 'application/zip' });
}

/** Stream and bound decompression before accepting any backup data. */
export async function readArchive(
  file: Blob,
  project: string,
): Promise<{ snapshot: DataSnapshot; files: Record<string, Uint8Array> }> {
  if (file.size > MAX_ZIP_BYTES) throw new Error('Backup ZIP exceeds the import size limit.');
  const entries: Record<string, Uint8Array> = Object.create(null);
  const names = new Set<string>();
  let total = 0;
  let pending = 0;
  let failure: Error | null = null;
  const unzip = new Unzip((entry) => {
    if (failure) return;
    if (
      names.has(entry.name) ||
      (!/^files\/[0-9]+\.bin$/.test(entry.name) && entry.name !== 'manifest.json')
    ) {
      failure = new Error('Backup archive contains duplicate or unexpected entries.');
      return;
    }
    names.add(entry.name);
    pending++;
    const limit = entry.name === 'manifest.json' ? MAX_SNAPSHOT_BYTES : MAX_FILE_BYTES;
    if (entry.originalSize !== undefined && entry.originalSize > limit) {
      failure = new Error('An archive entry exceeds the allowed size.');
      return;
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    entry.ondata = (error, chunk, final) => {
      if (failure) {
        entry.terminate();
        return;
      }
      if (error) {
        failure = new Error('The backup ZIP is damaged.');
        return;
      }
      length += chunk.length;
      total += chunk.length;
      if (length > limit || total > MAX_ARCHIVE_BYTES + MAX_SNAPSHOT_BYTES || names.size > 10001) {
        failure = new Error('Backup archive exceeds the allowed size.');
        entry.terminate();
        return;
      }
      chunks.push(chunk);
      if (final) {
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const part of chunks) {
          bytes.set(part, offset);
          offset += part.length;
        }
        entries[entry.name] = bytes;
        pending--;
      }
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  const reader = file.stream().getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      for (let i = 0; i < result.value.length; i += 16384) {
        unzip.push(result.value.subarray(i, i + 16384), false);
        if (failure) throw failure;
      }
    }
    unzip.push(new Uint8Array(), true);
    if (failure) throw failure;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (pending || !entries['manifest.json']) throw new Error('The backup ZIP is incomplete.');
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(strFromU8(entries['manifest.json']));
  } catch {
    throw new Error('The backup manifest is invalid.');
  }
  validateSnapshot(snapshot, project);
  if (names.size !== snapshot.files.length + 1)
    throw new Error('The backup file list does not match the ZIP.');
  for (const entry of snapshot.files) {
    const bytes = entries[entry.archive_entry];
    if (
      !bytes ||
      bytes.length !== entry.size ||
      !entry.sha256 ||
      (await checksum(bytes)) !== entry.sha256
    )
      throw new Error(`Backup integrity check failed: ${entry.path}`);
  }
  delete entries['manifest.json'];
  return { snapshot, files: entries };
}
