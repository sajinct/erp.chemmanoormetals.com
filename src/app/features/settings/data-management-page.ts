import { Component, inject, signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { DataManagement, BackupRecord, DataOperation } from '../../core/data-management';
import { UI } from '../../shared/ui';
import { DataConfirmDialog } from './data-confirm-dialog';

@Component({
  selector: 'app-data-management',
  imports: [UI],
  template: `
    <div class="page">
      <a class="back-link" routerLink="/settings"><mat-icon>arrow_back</mat-icon>Settings</a>
      <div class="page-head">
        <div class="page-title">
          <h1>Data & backups</h1>
          <p>Protect your records and files, restore a backup or start fresh.</p>
        </div>
        <button mat-stroked-button (click)="load()" [disabled]="busy()">
          <mat-icon>refresh</mat-icon>Refresh
        </button>
      </div>
      @if (message()) {
        <div class="feedback" role="status">{{ message() }}</div>
      }
      @if (error()) {
        <div class="feedback error-text" role="alert">
          <mat-icon>error_outline</mat-icon><span>{{ error() }}</span>
        </div>
      }
      @if (operation(); as op) {
        <div class="card maintenance" role="status" aria-live="polite">
          <div class="row">
            <mat-icon>sync</mat-icon>
            <h2 class="spacer">{{ phase(op) }}</h2>
            <span class="chip">{{ op.kind }}</span>
          </div>
          <p>
            Other data changes are paused until this operation finishes. Keep this page open, or
            resume here if the connection is interrupted.
          </p>
          @if (op.old_file_count && op.phase === 'backup') {
            <p class="sub">{{ op.position }} of {{ op.old_file_count }} files backed up</p>
          }
          @if (op.phase === 'stage') {
            <p class="sub">{{ op.position }} of {{ op.new_file_count }} files restored</p>
          }
          <div class="row">
            <button mat-flat-button (click)="resume(op)" [disabled]="busy()">
              <mat-icon>play_arrow</mat-icon>Resume operation
            </button>
            @if (op.phase !== 'cleanup' && op.phase !== 'rollback') {
              <button mat-button (click)="abort(op)" [disabled]="busy()">Cancel operation</button>
            }
          </div>
        </div>
      }
      <div class="data-actions">
        <section class="card action-card">
          <span class="action-icon"><mat-icon>backup</mat-icon></span>
          <h2>Create a backup</h2>
          <p>
            Save all business records, catalogue, settings, photos, sketches and quotation PDFs to
            private backup storage.
          </p>
          <button mat-flat-button (click)="createBackup()" [disabled]="disabled()">
            <mat-icon>add</mat-icon>Create backup
          </button>
        </section>
        <section class="card action-card">
          <span class="action-icon"><mat-icon>upload_file</mat-icon></span>
          <h2>Import a backup</h2>
          <p>
            Choose a downloaded ERP ZIP. Files and checksums are verified before the backup can be
            restored.
          </p>
          <p class="sub">Same project only. Up to 500 MB of files and 25 MB of record data.</p>
          <input
            #archive
            type="file"
            accept=".zip,application/zip"
            hidden
            (change)="importFile($event)"
          />
          <button mat-stroked-button (click)="archive.click()" [disabled]="disabled()">
            <mat-icon>upload</mat-icon>Choose backup ZIP
          </button>
        </section>
        <section class="card action-card danger">
          <span class="action-icon"><mat-icon>delete_sweep</mat-icon></span>
          <h2>Clear ERP data</h2>
          <p>
            Remove business records, catalogue entries and project files. Accounts, roles, company
            settings and backups are kept.
          </p>
          <p class="sub">
            Creates a safety backup first. Requires your password and typed confirmation.
          </p>
          <button
            mat-stroked-button
            class="clear-data"
            (click)="confirm('clear')"
            [disabled]="disabled()"
          >
            <mat-icon>delete_outline</mat-icon>Clear all ERP data
          </button>
        </section>
      </div>
      <div class="card table-wrap">
        <div class="row backup-heading">
          <div class="spacer">
            <h2>Backups</h2>
            <p class="sub">
              {{ backups().length }} recent backups · ZIP downloads include records and files. User
              accounts and passwords are not exported.
            </p>
          </div>
        </div>
        @if (loading()) {
          <div class="loading-line" role="status" aria-label="Loading backups"></div>
        }
        <table class="tbl" aria-label="ERP backups">
          <thead>
            <tr>
              <th>Backup date</th>
              <th>Type</th>
              <th>Records</th>
              <th>Files</th>
              <th>Status</th>
              <th class="num">Actions</th>
            </tr>
          </thead>
          <tbody>
            @for (b of backups(); track b.id) {
              <tr>
                <td>
                  {{ b.snapshot_at | date: 'd MMM y, h:mm a' }}
                  @if (b.kind === 'import') {
                    <br /><span class="sub">Imported {{ b.created_at | date: 'd MMM y' }}</span>
                  }
                </td>
                <td>
                  {{
                    b.kind === 'safety'
                      ? 'Safety backup'
                      : b.kind === 'import'
                        ? 'Imported ZIP'
                        : 'Manual backup'
                  }}
                </td>
                <td class="wrap">
                  <strong>{{ b.row_counts['leads'] || 0 }}</strong> leads ·
                  <strong>{{ b.row_counts['projects'] || 0 }}</strong> projects<br /><span
                    class="sub"
                    >{{ b.row_counts['quotes'] || 0 }} quotes ·
                    {{ b.row_counts['payments'] || 0 }} payments</span
                  >
                </td>
                <td>{{ b.file_count }}</td>
                <td>
                  <span class="chip">{{
                    b.status === 'ready' ? 'Ready' : b.status === 'failed' ? 'Failed' : 'Preparing'
                  }}</span>
                  @if (b.error) {
                    <p class="error-text backup-error">{{ b.error }}</p>
                  }
                </td>
                <td class="num">
                  <div class="backup-tools">
                    <button
                      mat-button
                      (click)="download(b)"
                      [disabled]="busy() || b.status !== 'ready'"
                    >
                      <mat-icon>download</mat-icon>Download ZIP
                    </button>
                    <button
                      mat-stroked-button
                      (click)="confirm('restore', b)"
                      [disabled]="disabled() || b.status !== 'ready'"
                    >
                      <mat-icon>restore</mat-icon>Restore
                    </button>
                  </div>
                </td>
              </tr>
            } @empty {
              <tr>
                <td colspan="6" class="empty">
                  {{
                    loading()
                      ? 'Loading backups…'
                      : 'No backups yet. Create one to protect your ERP data.'
                  }}
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    </div>
  `,
  styles: `
    .data-actions {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 18px;
      margin: 20px 0;
    }
    .action-card {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 12px;
      margin: 0;
      min-width: 0;
    }
    .action-card h2,
    .action-card p {
      margin: 0;
    }
    .action-card p {
      color: var(--text-muted);
      line-height: 1.6;
    }
    .action-card button {
      margin-top: auto;
    }
    .action-icon {
      display: grid;
      place-items: center;
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--blue-soft);
      color: var(--blue-ink);
    }
    .danger .action-icon {
      background: var(--danger-soft);
      color: var(--danger-ink);
    }
    .clear-data {
      --mat-button-outlined-label-text-color: var(--danger-ink);
    }
    .backup-heading {
      padding: 20px 24px 0;
    }
    .backup-heading p {
      margin: 6px 0 12px;
    }
    .backup-tools {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      white-space: nowrap;
    }
    .backup-error {
      max-width: 240px;
      font-size: 12px;
      white-space: normal;
    }
    .maintenance {
      border-color: var(--blue-ink);
    }
    .maintenance p {
      color: var(--text-muted);
    }
    @media (max-width: 1000px) {
      .data-actions {
        grid-template-columns: 1fr;
      }
      .action-card {
        gap: 10px;
      }
      .backup-tools {
        flex-wrap: wrap;
      }
    }
  `,
})
export class DataManagementPage {
  private readonly api = inject(DataManagement);
  private readonly dialog = inject(MatDialog);
  protected readonly backups = signal<BackupRecord[]>([]);
  protected readonly operation = signal<DataOperation | null>(null);
  protected readonly loading = signal(true);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly message = signal('');
  protected disabled = () => this.busy() || this.loading() || !!this.operation();
  constructor() {
    void this.load();
  }
  protected async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const state = await this.api.list();
      this.backups.set(state.backups);
      this.operation.set(state.operation);
    } catch (error) {
      this.error.set(this.describe(error));
    } finally {
      this.loading.set(false);
    }
  }
  private describe(error: unknown): string {
    return error instanceof Error
      ? error.message
      : 'Data tools could not complete this action. Please try again.';
  }
  protected phase(op: DataOperation): string {
    return {
      snapshot: 'Preparing safety backup',
      backup: 'Backing up project files',
      stage: 'Restoring files',
      apply: 'Applying business records',
      cleanup: 'Cleaning up old files',
      rollback: 'Cleaning up temporary files',
      complete: 'Operation complete',
      failed: 'Operation stopped',
    }[op.phase];
  }
  protected async createBackup(): Promise<void> {
    if (this.disabled()) return;
    this.busy.set(true);
    this.error.set('');
    this.message.set('');
    try {
      const response = await this.api.start('backup');
      await this.process(response.operation);
    } catch (error) {
      this.error.set(this.describe(error));
      await this.refreshAfterError();
    } finally {
      this.busy.set(false);
    }
  }
  protected confirm(kind: 'clear' | 'restore', backup?: BackupRecord): void {
    if (this.disabled()) return;
    this.dialog
      .open(DataConfirmDialog, {
        data: { kind, backup },
        width: '560px',
        maxWidth: 'calc(100vw - 32px)',
        autoFocus: '[data-cancel]',
      })
      .afterClosed()
      .subscribe(async (op: DataOperation | false) => {
        if (op) await this.resume(op);
        else await this.load();
      });
  }
  private async process(op: DataOperation): Promise<void> {
    const done = await this.api.run(op, (current) => this.operation.set(current));
    this.operation.set(null);
    if (done.phase === 'failed')
      this.error.set(done.error || 'The operation stopped. Current data was kept.');
    else
      this.message.set(
        done.kind === 'backup'
          ? 'Backup ready. You can download its ZIP below.'
          : done.kind === 'clear'
            ? 'ERP data cleared. The safety backup is ready below.'
            : 'Backup restored. Records and files are ready.',
      );
    const state = await this.api.list();
    this.backups.set(state.backups);
    this.operation.set(state.operation);
  }
  protected async resume(op: DataOperation): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.message.set('');
    try {
      await this.process(op);
    } catch (error) {
      this.error.set(this.describe(error));
      await this.refreshAfterError();
    } finally {
      this.busy.set(false);
    }
  }
  private async refreshAfterError(): Promise<void> {
    try {
      const state = await this.api.list();
      this.backups.set(state.backups);
      this.operation.set(state.operation);
    } catch {
      /* keep the resumable state and original message */
    }
  }
  protected async abort(op: DataOperation): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.api.abort(op.id);
      await this.process(result.operation);
    } catch (error) {
      this.error.set(this.describe(error));
      await this.refreshAfterError();
    } finally {
      this.busy.set(false);
    }
  }
  protected async download(b: BackupRecord): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.api.download(b, (text) => this.message.set(text));
      this.message.set('Backup ZIP ready. Download started.');
    } catch (error) {
      this.error.set(this.describe(error));
      this.message.set('');
    } finally {
      this.busy.set(false);
    }
  }
  protected async importFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || this.disabled()) {
      input.value = '';
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      await this.api.importArchive(file, (text) => this.message.set(text));
      this.message.set('Backup ZIP imported and verified. Choose Restore to replace current data.');
      await this.load();
    } catch (error) {
      this.error.set(this.describe(error));
      this.message.set('');
      await this.refreshAfterError();
    } finally {
      input.value = '';
      this.busy.set(false);
    }
  }
}
