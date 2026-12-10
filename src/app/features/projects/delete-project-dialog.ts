import { Component, computed, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Auth } from '../../core/auth';
import { Project } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { UI } from '../../shared/ui';

@Component({
  selector: 'app-delete-project-dialog',
  imports: [UI],
  template: `
    <h2 mat-dialog-title>Delete draft project?</h2>
    <mat-dialog-content>
      <p>
        Delete <strong>{{ project.ref_no }}</strong> for
        {{ project.customers?.name || 'this customer' }}?
      </p>
      <p>
        This permanently removes the project, its draft measurements and draft quotations. This
        cannot be undone. The customer and lead history will be kept.
      </p>
      @if (checking()) {
        <p role="status">Checking project history…</p>
      }
      @if (reason()) {
        <p role="alert">{{ reason() }}</p>
      }
      @if (message()) {
        <p class="error-text" role="alert">{{ message() }}</p>
      }
      @if (!canDelete()) {
        <p class="error-text" role="alert">Only an active admin can delete projects.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button data-cancel [mat-dialog-close]="false" [disabled]="busy()">Cancel</button>
      @if (checkFailed() || reason()) {
        <button mat-stroked-button (click)="checkProject()" [disabled]="checking() || busy()">
          Recheck
        </button>
      }
      <button
        mat-flat-button
        class="confirm-delete"
        (click)="remove()"
        [disabled]="checking() || checkFailed() || !!reason() || busy() || !canDelete()"
      >
        {{ busy() ? 'Deleting…' : 'Delete project' }}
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
export class DeleteProjectDialog {
  protected readonly project =
    inject<Pick<Project, 'id' | 'ref_no' | 'customers'>>(MAT_DIALOG_DATA);
  private readonly ref = inject(MatDialogRef<DeleteProjectDialog, boolean>);
  private readonly sb = inject(Supabase);
  private readonly auth = inject(Auth);
  protected readonly canDelete = computed(() => this.auth.can('admin'));
  protected readonly checking = signal(true);
  protected readonly checkFailed = signal(false);
  protected readonly busy = signal(false);
  protected readonly reason = signal('');
  protected readonly message = signal('');

  constructor() {
    void this.checkProject();
  }

  protected async checkProject(): Promise<void> {
    if (this.busy()) return;
    this.checking.set(true);
    this.checkFailed.set(false);
    this.message.set('');
    try {
      const { data, error } = await this.sb.client.rpc('project_delete_block_reason', {
        p_project: this.project.id,
      });
      if (error) throw new Error('Project check failed');
      this.reason.set(data || '');
    } catch {
      this.checkFailed.set(true);
      this.message.set('Could not check project history. Recheck before deleting.');
    } finally {
      this.checking.set(false);
    }
  }

  protected async remove(): Promise<void> {
    if (
      this.checking() ||
      this.checkFailed() ||
      this.reason() ||
      this.busy() ||
      !this.auth.can('admin')
    )
      return;
    this.busy.set(true);
    this.message.set('');
    this.ref.disableClose = true;
    try {
      // RLS and the database trigger recheck access and draft status at deletion.
      const { data, error } = await this.sb.client
        .from('projects')
        .delete()
        .eq('id', this.project.id)
        .select('id')
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data)
        throw new Error(
          'This project no longer exists or your access has changed. Refresh the page.',
        );
      this.ref.close(true);
    } catch (error) {
      this.message.set(
        error instanceof Error ? error.message : 'Could not delete the project. Please try again.',
      );
    } finally {
      this.busy.set(false);
      this.ref.disableClose = false;
    }
  }
}
