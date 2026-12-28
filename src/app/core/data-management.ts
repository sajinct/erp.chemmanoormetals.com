import { Injectable, inject } from '@angular/core';
import { FunctionsHttpError } from '@supabase/supabase-js';
import {
  BackupRecord as StoredBackup,
  BackupSummary as BackupRecord,
  DataOperationView as DataOperation,
  DataSnapshot,
  validateSnapshot,
} from '../../../supabase/functions/data-management/format';
import { makeArchive, readArchive } from '../shared/data-archive';
import { Supabase } from './supabase';
import { environment } from '../../environments/environment';

export type { BackupRecord, DataOperation };
@Injectable({ providedIn: 'root' })
export class DataManagement {
  private readonly sb = inject(Supabase);
  async request<T>(body: object): Promise<T> {
    const { data, error } = await this.sb.client.functions.invoke<T>('data-management', { body });
    if (error) {
      let message = 'Data tools could not connect. Try again.';
      if (error instanceof FunctionsHttpError) {
        try {
          const value = await error.context.json();
          if (typeof value.error === 'string') message = value.error;
        } catch {
          /* keep fallback */
        }
      }
      throw new Error(message);
    }
    if (data === null) throw new Error('No response from data tools. Try again.');
    return data;
  }
  list(): Promise<{ backups: BackupRecord[]; operation: DataOperation | null }> {
    return this.request({ action: 'list' });
  }
  start(
    kind: 'backup' | 'clear' | 'restore',
    backup?: string,
    password?: string,
    confirmation?: string,
  ): Promise<{ operation: DataOperation }> {
    return this.request({ action: 'start', kind, backup, password, confirmation });
  }
  async run(
    operation: DataOperation,
    progress: (op: DataOperation) => void,
  ): Promise<DataOperation> {
    let current = operation;
    progress(current);
    while (current.phase !== 'complete' && current.phase !== 'failed') {
      const response = await this.request<{ operation: DataOperation }>({
        action: 'step',
        operation: current.id,
      });
      current = response.operation;
      progress(current);
    }
    return current;
  }
  abort(operation: string): Promise<{ operation: DataOperation }> {
    return this.request({ action: 'abort', operation });
  }
  async download(backup: BackupRecord, progress: (text: string) => void): Promise<void> {
    progress('Reading backup data…');
    const { snapshot } = await this.request<{ snapshot: DataSnapshot }>({
      action: 'download',
      backup: backup.id,
    });
    validateSnapshot(snapshot, new URL(environment.supabaseUrl).hostname.split('.')[0]);
    const files: Record<string, Uint8Array> = Object.create(null);
    for (let offset = 0; offset < snapshot.files.length; offset += 25) {
      const response = await this.request<{
        files: (DataSnapshot['files'][number] & { url: string })[];
      }>({ action: 'download_files', backup: backup.id, offset });
      if (response.files.length !== Math.min(25, snapshot.files.length - offset))
        throw new Error('The backup file list is incomplete.');
      for (const file of response.files) {
        progress(`Downloading files: ${Object.keys(files).length + 1} of ${snapshot.files.length}`);
        const result = await fetch(file.url);
        if (!result.ok) throw new Error('A backup file could not be downloaded. Try again.');
        files[file.archive_entry] = new Uint8Array(await result.arrayBuffer());
      }
    }
    progress('Creating backup ZIP…');
    const blob = await makeArchive(snapshot, files);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `chemmanoor-erp-backup-${backup.snapshot_at.replace(/[^0-9T]/g, '').slice(0, 15)}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async importArchive(file: File, progress: (text: string) => void): Promise<BackupRecord> {
    progress('Checking backup ZIP and file checksums…');
    const project = new URL(environment.supabaseUrl).hostname.split('.')[0];
    const { snapshot, files } = await readArchive(file, project);
    let response = await this.request<{ backup: StoredBackup }>({
      action: 'import_start',
      snapshot,
    });
    let b = response.backup;
    for (let index = 0; index < snapshot.files.length; index++) {
      progress(`Uploading backup files: ${index + 1} of ${snapshot.files.length}`);
      const upload = await this.request<{ path: string; token: string }>({
        action: 'import_upload',
        backup: b.id,
        index,
      });
      const result = await this.sb.client.storage
        .from('erp-backups')
        .uploadToSignedUrl(upload.path, upload.token, files[snapshot.files[index].archive_entry], {
          contentType: snapshot.files[index].mime,
        });
      if (result.error) throw new Error(result.error.message);
    }
    while (b.status === 'preparing') {
      progress(`Verifying uploaded files: ${b.verified_files} of ${b.file_manifest.length}`);
      response = await this.request<{ backup: StoredBackup }>({
        action: 'import_finish',
        backup: b.id,
      });
      b = response.backup;
    }
    if (b.status !== 'ready') throw new Error(b.error || 'Backup import could not be completed.');
    return b;
  }
}
