import { Component, computed, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Auth } from '../../core/auth';
import { Lead } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { UI } from '../../shared/ui';

@Component({
  selector: 'app-delete-lead-dialog',
  imports: [UI],
  template: `
    <h2 mat-dialog-title>Delete lead?</h2>
    <mat-dialog-content>
      <p>
        Delete <strong>{{ lead.name }}</strong> ({{ lead.ref_no }})?
      </p>
      <p>This permanently removes the lead and its follow-up history. This cannot be undone.</p>
      <p>Linked customers, projects, quotations and files will be kept.</p>
      @if (message()) {
        <p class="error-text" role="alert">{{ message() }}</p>
      }
      @if (!canDelete()) {
        <p class="error-text" role="alert">Only an active admin can delete leads.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button data-cancel [mat-dialog-close]="false" [disabled]="busy()">Cancel</button>
      <button
        mat-flat-button
        class="confirm-delete"
        (click)="remove()"
        [disabled]="busy() || !canDelete()"
      >
        {{ busy() ? 'Deleting…' : 'Delete lead' }}
      </button>
    </mat-dialog-actions>
  `,
  styles: `
    mat-dialog-content p:first-child {
      margin-top: 0;
    }
    .confirm-delete {
      --mat-button-filled-container-color: var(--mat-sys-error);
      --mat-button-filled-label-text-color: var(--mat-sys-on-error);
    }
  `,
})
export class DeleteLeadDialog {
  protected readonly lead = inject<Pick<Lead, 'id' | 'name' | 'ref_no'>>(MAT_DIALOG_DATA);
  private readonly ref = inject(MatDialogRef<DeleteLeadDialog, boolean>);
  private readonly sb = inject(Supabase);
  private readonly auth = inject(Auth);
  protected readonly canDelete = computed(() => this.auth.can('admin'));
  protected readonly busy = signal(false);
  protected readonly message = signal('');

  protected async remove(): Promise<void> {
    if (this.busy() || !this.auth.can('admin')) return;
    this.busy.set(true);
    this.message.set('');
    this.ref.disableClose = true;
    try {
      // RLS enforces the admin role. Returning the ID also detects a stale
      // session or revoked permissions, which otherwise look like success.
      const { data, error } = await this.sb.client
        .from('leads')
        .delete()
        .eq('id', this.lead.id)
        .select('id')
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) {
        throw new Error('This lead no longer exists or your access has changed. Refresh the page.');
      }
      this.ref.close(true);
    } catch (error) {
      this.message.set(
        error instanceof Error ? error.message : 'Could not delete the lead. Please try again.',
      );
    } finally {
      this.busy.set(false);
      this.ref.disableClose = false;
    }
  }
}
