import { Component, computed, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Auth } from '../../core/auth';
import { Customer } from '../../core/models';
import { Supabase } from '../../core/supabase';
import { UI } from '../../shared/ui';

@Component({
  selector: 'app-delete-customer-dialog',
  imports: [UI],
  template: `
    <h2 mat-dialog-title>Delete customer?</h2>
    <mat-dialog-content>
      <p>
        Delete <strong>{{ customer.name }}</strong> (+{{ customer.phone }})?
      </p>
      @if (checking()) {
        <p role="status">Checking linked projects…</p>
      } @else if (linked()) {
        <p role="alert">
          This customer has linked projects and cannot be deleted. Keep the customer to preserve
          their project history.
        </p>
      } @else {
        <p>This permanently removes the customer’s contact details. This cannot be undone.</p>
      }
      @if (message()) {
        <p class="error-text" role="alert">{{ message() }}</p>
      }
      @if (!canDelete()) {
        <p class="error-text" role="alert">Only an active admin can delete customers.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button data-cancel [mat-dialog-close]="false" [disabled]="busy()">Cancel</button>
      @if (checkFailed()) {
        <button mat-stroked-button (click)="checkProjects()" [disabled]="checking()">
          Retry check
        </button>
      }
      <button
        mat-flat-button
        class="confirm-delete"
        (click)="remove()"
        [disabled]="checking() || checkFailed() || linked() || busy() || !canDelete()"
      >
        {{ busy() ? 'Deleting…' : 'Delete customer' }}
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
export class DeleteCustomerDialog {
  protected readonly customer = inject<Pick<Customer, 'id' | 'name' | 'phone'>>(MAT_DIALOG_DATA);
  private readonly ref = inject(MatDialogRef<DeleteCustomerDialog, boolean>);
  private readonly sb = inject(Supabase);
  private readonly auth = inject(Auth);
  protected readonly canDelete = computed(() => this.auth.can('admin'));
  protected readonly checking = signal(true);
  protected readonly checkFailed = signal(false);
  protected readonly linked = signal(false);
  protected readonly busy = signal(false);
  protected readonly message = signal('');

  constructor() {
    void this.checkProjects();
  }

  protected async checkProjects(): Promise<void> {
    this.checking.set(true);
    this.checkFailed.set(false);
    this.message.set('');
    try {
      const { count, error } = await this.sb.client
        .from('projects')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', this.customer.id);
      if (error || count === null) throw new Error('Project check failed');
      this.linked.set(count > 0);
    } catch {
      this.checkFailed.set(true);
      this.message.set('Could not check linked projects. Retry the check before deleting.');
    } finally {
      this.checking.set(false);
    }
  }

  protected async remove(): Promise<void> {
    if (
      this.checking() ||
      this.checkFailed() ||
      this.linked() ||
      this.busy() ||
      !this.auth.can('admin')
    )
      return;
    this.busy.set(true);
    this.message.set('');
    this.ref.disableClose = true;
    try {
      // RLS enforces admin access; the customer foreign key also protects
      // projects created after the check above. Only this customer is deleted.
      const { data, error } = await this.sb.client
        .from('customers')
        .delete()
        .eq('id', this.customer.id)
        .select('id')
        .maybeSingle();
      if (error?.code === '23503') {
        this.linked.set(true);
        return;
      }
      if (error) throw new Error(error.message);
      if (!data)
        throw new Error(
          'This customer no longer exists or your access has changed. Refresh the page.',
        );
      this.ref.close(true);
    } catch (error) {
      this.message.set(
        error instanceof Error ? error.message : 'Could not delete the customer. Please try again.',
      );
    } finally {
      this.busy.set(false);
      this.ref.disableClose = false;
    }
  }
}
