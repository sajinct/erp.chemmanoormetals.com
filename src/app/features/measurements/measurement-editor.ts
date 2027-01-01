import { Component, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Auth } from '../../core/auth';
import {
  MEASUREMENT_STATUSES,
  MEASURE_UNITS,
  Measurement,
  MeasurementItem,
  OPERATIONS,
  Product,
  Project,
} from '../../core/models';
import { Supabase } from '../../core/supabase';
import { Attachments } from '../../shared/attachments';
import { areaSqft } from '../../shared/quote-calc';
import { UI } from '../../shared/ui';

/** One measurement revision: the openings measured at site, and its approval. */
@Component({
  selector: 'app-measurement-editor',
  imports: [UI, Attachments],
  template: `
    @if (m(); as m) {
      <div class="page">
        <div class="page-head">
          <h1>
            <a [routerLink]="['/projects', projectId]">{{ project()?.ref_no }}</a>
            · Measurement R{{ m.revision_no }}
            <span class="chip {{ m.status }}">{{ m.status | label: statuses }}</span>
          </h1>
          @if (editable()) {
            <button mat-stroked-button (click)="save()" [disabled]="busy()">Save</button>
            @if (m.status === 'draft') {
              <button mat-stroked-button (click)="save('submitted')" [disabled]="busy()">
                Save and submit for approval
              </button>
            }
            @if (canApprove) {
              <button mat-flat-button (click)="save('final')" [disabled]="busy()">
                <mat-icon>verified</mat-icon> Approve as final
              </button>
            }
          } @else if (m.status === 'final' && canApprove) {
            <button mat-stroked-button (click)="reopen()" [disabled]="busy()">Reopen for changes</button>
          }
        </div>

        @if (m.status === 'final') {
          <p class="sub">
            This revision is final and locked. To change it, the approver can reopen it.
          </p>
        } @else if (!canApprove && canEdit) {
          <p class="sub">Only the approver can mark a revision as final.</p>
        }

        <div class="card">
          <div class="site-fields">
            <mat-form-field subscriptSizing="dynamic">
              <mat-label>Measured on</mat-label>
              <input matInput type="date" [(ngModel)]="m.measured_on" [disabled]="!editable()" />
            </mat-form-field>
            <mat-form-field subscriptSizing="dynamic">
              <mat-label>Site notes</mat-label>
              <textarea matInput rows="1" [(ngModel)]="m.notes" [disabled]="!editable()"></textarea>
            </mat-form-field>
          </div>
        </div>

        <div class="card openings">
          <div class="section-head">
            <h2>Openings</h2>
            <span>Total area <strong>{{ totalArea(m.unit) }} sq ft</strong></span>
          </div>
          @for (i of items(); track i; let row = $index) {
            <section class="opening" [attr.aria-labelledby]="'opening-' + row">
              <div class="section-head">
                <h3 [id]="'opening-' + row">Opening {{ row + 1 }}</h3>
                <span class="area">{{ area(i, m.unit).toFixed(2) }} sq ft</span>
                @if (editable()) {
                  <button mat-icon-button (click)="removeItem(row)" [attr.aria-label]="'Remove opening ' + (row + 1)">
                    <mat-icon>delete_outline</mat-icon>
                  </button>
                }
              </div>
              <div class="fields">
                <label>Position
                  <input [(ngModel)]="i.position" [disabled]="!editable()" placeholder="Front shop" />
                </label>
                <label>Product
                  <select [(ngModel)]="i.product_id" [disabled]="!editable()">
                    <option [ngValue]="null">Select product</option>
                    @for (p of products(); track p.id) {
                      <option [ngValue]="p.id">{{ p.name }}</option>
                    }
                  </select>
                </label>
                @for (dim of dimensions; track dim.key) {
                  <div>
                    <label [for]="dim.key + row">{{ dim.label }}</label>
                    <div class="dimension">
                      <input type="number" min="0" step="0.01" inputmode="decimal"
                        [id]="dim.key + row" placeholder="0.00"
                        [ngModel]="i[dim.key] || null" (ngModelChange)="i[dim.key] = $event"
                        [disabled]="!editable()" />
                      <select [attr.aria-label]="dim.label + ' unit for opening ' + (row + 1)"
                        [(ngModel)]="i[dim.unit]" [disabled]="!editable()">
                        @for (u of units; track u.value) {
                          <option [value]="u.value" [title]="u.label">{{ u.value }}</option>
                        }
                      </select>
                    </div>
                  </div>
                }
                <label>Quantity
                  <input type="number" min="1" step="1" inputmode="numeric" [(ngModel)]="i.qty" [disabled]="!editable()" />
                </label>
                <label>Operation
                  <input [(ngModel)]="i.operation" list="operations" [disabled]="!editable()" />
                </label>
                <label>Material
                  <input [(ngModel)]="i.material" [disabled]="!editable()" />
                </label>
                <label>Finish / colour
                  <input [(ngModel)]="i.finish" [disabled]="!editable()" />
                </label>
                <label class="remarks">Remarks
                  <textarea rows="1" [(ngModel)]="i.remarks" [disabled]="!editable()"></textarea>
                </label>
              </div>
            </section>
          }
          @if (editable()) {
            <button mat-stroked-button (click)="addItem()"><mat-icon>add</mat-icon> Add opening</button>
          } @else if (!items().length) {
            <p>No openings recorded.</p>
          }
          <datalist id="operations">
            @for (o of operations; track o) {
              <option [value]="o"></option>
            }
          </datalist>
        </div>

        <div class="card">
          <h2>Site photos and sketches</h2>
          <app-attachments [projectId]="projectId" [measurementId]="m.id" [readonly]="!canEdit" />
        </div>
      </div>
    }
  `,
  styles: `
    .site-fields {
      display: grid;
      grid-template-columns: minmax(185px, 22%) 1fr;
      gap: 16px;
    }
    .openings {
      container-type: inline-size;
    }
    .section-head {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 16px;
    }
    .section-head h2, .section-head h3 {
      margin: 0 auto 0 0;
    }
    .section-head h3 {
      font-size: 15px;
    }
    .section-head span {
      font-size: 14px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }
    .section-head strong, .section-head .area {
      color: var(--brand-ink);
      font-weight: 600;
      margin-left: 4px;
    }
    .opening {
      margin: 16px 0;
      border: 1px solid var(--brand-line);
      border-radius: 12px;
      overflow: hidden;
    }
    .opening .section-head {
      background: var(--surface-subtle);
      padding: 0 12px 0 18px;
      min-height: 48px;
      border-bottom: 1px solid var(--brand-line);
    }
    .fields {
      display: grid;
      grid-template-columns: 1fr 1.3fr 1fr 1fr 100px;
      gap: 14px 18px;
      padding: 16px 18px 20px;
    }
    .fields label {
      display: block;
      min-width: 0;
      font-size: 13px;
      font-weight: 500;
      color: var(--text-muted);
    }
    .fields input, .fields select, .fields textarea {
      display: block;
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      height: 44px;
      margin-top: 5px;
      padding: 8px 10px;
      font-weight: 400;
      line-height: 1.5;
      font-family: inherit;
      font-size: 16px;
      color: var(--brand-ink);
      background: var(--surface);
      border: 1px solid var(--control-line);
      border-radius: 8px;
    }
    .fields textarea {
      resize: vertical;
      min-height: 44px;
    }
    .fields :is(input, select, textarea):focus {
      outline: 2px solid var(--brand-orange);
      outline-offset: 1px;
    }
    .remarks {
      grid-column: span 2;
    }
    .dimension {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 64px;
    }
    .dimension input {
      border-radius: 8px 0 0 8px;
    }
    .dimension select {
      border-left: 0;
      border-radius: 0 8px 8px 0;
      background: var(--surface-subtle);
    }
    @container (max-width: 940px) {
      .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .remarks { grid-column: 1 / -1; }
    }
    @container (max-width: 400px) {
      .fields { grid-template-columns: minmax(0, 1fr); padding: 12px; }
      .opening .section-head { padding: 0 4px 0 12px; gap: 4px; }
    }
    @media (max-width: 760px) {
      .site-fields { grid-template-columns: minmax(0, 1fr); }
    }
  `,
})
export class MeasurementEditor {
  private readonly sb = inject(Supabase);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute).snapshot;
  protected readonly projectId = this.route.paramMap.get('id')!;
  private readonly id = this.route.paramMap.get('mid')!;

  protected readonly canEdit = this.auth.can('admin', 'approver', 'sales', 'measurement');
  protected readonly canApprove = this.auth.can('admin', 'approver');
  protected readonly statuses = MEASUREMENT_STATUSES;
  protected readonly units = MEASURE_UNITS;
  protected readonly dimensions = [
    { key: 'width', unit: 'width_unit', label: 'Width' },
    { key: 'height', unit: 'height_unit', label: 'Opening height' },
  ] as const;
  protected readonly operations = OPERATIONS;

  protected readonly m = signal<Measurement | null>(null);
  protected readonly items = signal<MeasurementItem[]>([]);
  protected readonly project = signal<Project | null>(null);
  protected readonly products = signal<Product[]>([]);
  protected readonly busy = signal(false);

  constructor() {
    const db = this.sb.client;
    void this.load();
    void this.sb
      .run<Project>(db.from('projects').select('*').eq('id', this.projectId).single())
      .then((p) => this.project.set(p));
    void this.sb
      .run<Product[]>(db.from('products').select('*').eq('active', true).order('category').order('name'))
      .then((rows) => this.products.set(rows));
  }

  private async load(): Promise<void> {
    const m = await this.sb.run<Measurement>(
      this.sb.client.from('measurements').select('*, measurement_items(*)').eq('id', this.id).single(),
    );
    this.items.set(
      (m.measurement_items ?? [])
        .map(i => ({ ...i, width_unit: i.width_unit ?? m.unit, height_unit: i.height_unit ?? m.unit }))
        .sort((a, b) => a.sort - b.sort),
    );
    this.m.set(m);
  }

  protected editable(): boolean {
    return this.canEdit && this.m()?.status !== 'final';
  }

  protected area(i: MeasurementItem, unit: string): number {
    return areaSqft(i.width, i.height, i.width_unit ?? unit, i.height_unit ?? unit) * (Number(i.qty) || 0);
  }

  protected totalArea(unit: string): string {
    return this.items()
      .reduce((sum, i) => sum + this.area(i, unit), 0)
      .toFixed(2);
  }

  protected addItem(): void {
    const last = this.items().at(-1);
    this.items.update((list) => [
      ...list,
      {
        product_id: last?.product_id ?? null,
        position: '',
        width_unit: last?.width_unit ?? this.m()!.unit,
        height_unit: last?.height_unit ?? this.m()!.unit,
        width: 0,
        height: 0,
        qty: 1,
        operation: last?.operation ?? null,
        material: last?.material ?? null,
        finish: last?.finish ?? null,
        remarks: null,
        sort: list.length,
      },
    ]);
  }

  protected removeItem(index: number): void {
    this.items.update((list) => list.filter((_, i) => i !== index));
  }

  /** Saves the header and openings; optionally moves the revision to a new status afterwards. */
  protected async save(next?: 'submitted' | 'final'): Promise<void> {
    const m = this.m();
    if (!m || this.busy() || !this.editable()) return;
    const items = this.items();
    if (!m.measured_on) {
      this.sb.error('Choose a measurement date.');
      return;
    }
    if (items.some(i => i.width < 0 || i.height < 0 || !Number.isInteger(i.qty) || i.qty < 1)) {
      this.sb.error('Sizes cannot be negative. Enter a whole quantity of at least 1.');
      return;
    }
    if (next && !items.length) {
      this.sb.error('Add at least one opening first.');
      return;
    }
    if (next && items.some((i) => !(Number(i.width) > 0) || !(Number(i.height) > 0))) {
      this.sb.error('Every opening needs a width and a height.');
      return;
    }
    if (next === 'final' && !confirm(`Approve R${m.revision_no} as the final measurement? It will be locked.`)) {
      return;
    }
    this.busy.set(true);
    try {
      await this.sb.run(
        this.sb.client.rpc('save_measurement', {
          p_id: m.id,
          p_date: m.measured_on,
          p_unit: m.unit,
          p_notes: m.notes || null,
          p_status: next ?? null,
          p_items: items.map((i, sort) => ({
            product_id: i.product_id,
            position: i.position || null,
            width: i.width ?? 0,
            width_unit: i.width_unit ?? m.unit,
            height: i.height ?? 0,
            height_unit: i.height_unit ?? m.unit,
            qty: i.qty,
            operation: i.operation || null,
            material: i.material || null,
            finish: i.finish || null,
            remarks: i.remarks || null,
            sort,
          })),
        }),
      );
      this.sb.info(next === 'final' ? 'Approved as final' : next ? 'Submitted for approval' : 'Saved');
      if (next === 'final') await this.router.navigate(['/projects', this.projectId]);
      else await this.load();
    } catch {
      // Supabase displays the error. Keep the entered sizes available for retry.
    } finally {
      this.busy.set(false);
    }
  }

  protected async reopen(): Promise<void> {
    if (!confirm('Reopen this final measurement for changes? It will need approval again.')) return;
    this.busy.set(true);
    try {
      await this.sb.run(
        this.sb.client.from('measurements').update({ status: 'submitted' }).eq('id', this.id),
      );
      await this.load();
    } finally {
      this.busy.set(false);
    }
  }
}
