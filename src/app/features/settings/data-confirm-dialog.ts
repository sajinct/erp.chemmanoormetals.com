import { Component, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { DataManagement, BackupRecord, DataOperation } from '../../core/data-management';
import { UI } from '../../shared/ui';

@Component({
  selector: 'app-data-confirm-dialog',
  imports: [UI],
  template: `
    <h2 mat-dialog-title>{{ kind === 'clear' ? 'Clear ERP data?' : 'Restore backup?' }}</h2>
    <form (ngSubmit)="submit()">
      <mat-dialog-content>
        @if (kind === 'clear') {
          <p>
            This removes all leads, customers, projects, measurements, quotations, payments,
            catalogue entries and project files, including approved records.
          </p>
          <p>
            User accounts, roles, company settings and backups will be kept. Reference numbering
            will continue.
          </p>
        } @else {
          <p>
            Replace current business records, catalogue, company settings and files with the backup
            from <strong>{{ backup?.snapshot_at | date: 'd MMM y, h:mm a' }}</strong>?
          </p>
          <p>
            User accounts and roles will be kept. This replaces current data rather than merging it.
          </p>
        }
        <p>
          A complete safety backup is created before any data is changed. Other staff cannot make
          changes while this operation runs.
        </p>
        <mat-form-field class="field">
          <mat-label>Type {{ phrase }} to confirm</mat-label>
          <input
            matInput
            name="confirmation"
            [(ngModel)]="confirmation"
            autocomplete="off"
            [disabled]="busy()"
          />
        </mat-form-field>
        <mat-form-field class="field">
          <mat-label>Your current password</mat-label>
          <input
            matInput
            type="password"
            name="password"
            [(ngModel)]="password"
            autocomplete="current-password"
            maxlength="128"
            [disabled]="busy()"
          />
        </mat-form-field>
        @if (message()) {
          <p class="error-text" role="alert">{{ message() }}</p>
        }
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button mat-button type="button" data-cancel [mat-dialog-close]="false" [disabled]="busy()">
          Cancel
        </button>
        <button
          mat-flat-button
          type="submit"
          class="confirm-data"
          [disabled]="busy() || confirmation !== phrase || !password"
        >
          {{
            busy() ? 'Verifying…' : kind === 'clear' ? 'Back up and clear' : 'Back up and restore'
          }}
        </button>
      </mat-dialog-actions>
    </form>
  `,
  styles: `
    .field {
      width: 100%;
    }
    .confirm-data {
      --mat-button-filled-container-color: var(--mat-sys-error);
      --mat-button-filled-label-text-color: var(--mat-sys-on-error);
    }
    mat-dialog-content p:first-child {
      margin-top: 0;
    }
  `,
})
export class DataConfirmDialog {
  private readonly data = inject<{ kind: 'clear' | 'restore'; backup?: BackupRecord }>(
    MAT_DIALOG_DATA,
  );
  private readonly ref = inject(MatDialogRef<DataConfirmDialog, DataOperation | false>);
  private readonly api = inject(DataManagement);
  protected readonly kind = this.data.kind;
  protected readonly backup = this.data.backup;
  protected readonly phrase = this.kind === 'clear' ? 'CLEAR ERP DATA' : 'RESTORE ERP DATA';
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected confirmation = '';
  protected password = '';
  protected async submit(): Promise<void> {
    if (this.busy() || this.confirmation !== this.phrase || !this.password) return;
    this.busy.set(true);
    this.message.set('');
    this.ref.disableClose = true;
    try {
      const response = await this.api.start(
        this.kind,
        this.backup?.id,
        this.password,
        this.confirmation,
      );
      this.password = '';
      this.ref.close(response.operation);
    } catch (error) {
      this.password = '';
      this.message.set(error instanceof Error ? error.message : 'Could not start this operation.');
    } finally {
      this.busy.set(false);
      this.ref.disableClose = false;
    }
  }
}
