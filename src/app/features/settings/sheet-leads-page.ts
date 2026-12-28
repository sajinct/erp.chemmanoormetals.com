import { Component, inject, signal } from '@angular/core';
import { SheetLeads, SheetLeadsState, parseSheetInput } from '../../core/sheet-leads';
import { Supabase } from '../../core/supabase';
import { UI } from '../../shared/ui';

/** Admin only: configure Google Sheet source, toggle hourly auto-sync, and run manual syncs. */
@Component({
  selector: 'app-sheet-leads-settings',
  imports: [UI],
  template: `
    <div class="page">
      <a class="back-link" routerLink="/settings"><mat-icon>arrow_back</mat-icon>Settings</a>
      <div class="page-head">
        <div class="page-title">
          <h1>Google Sheet leads sync</h1>
          <p>Automatically import enquiries from a shared Google Sheet every hour, or sync on demand.</p>
        </div>
        <button mat-stroked-button (click)="load()" [disabled]="busy()">
          <mat-icon>refresh</mat-icon>Refresh
        </button>
      </div>

      @if (error()) {
        <div class="feedback error-text" role="alert">
          <mat-icon>error_outline</mat-icon><span>{{ error() }}</span>
        </div>
      }

      @if (state(); as s) {
        @if (s.maintenance) {
          <div class="feedback" role="status">
            <mat-icon>pause_circle_outline</mat-icon>
            <span>Data maintenance is in progress. Syncing is paused until it finishes.</span>
          </div>
        }

        <div class="card">
          <div class="row status-head">
            <div class="spacer">
              <h2>Sync status</h2>
              <p class="sub">
                @if (!s.configured) {
                  No Google Sheet connected yet. Paste your sheet URL below to get started.
                } @else if (s.running) {
                  Syncing enquiries from Google Sheets…
                } @else if (s.enabled) {
                  Automatic hourly sync is active.
                } @else {
                  Automatic hourly sync is paused. You can still run a manual sync anytime.
                }
              </p>
            </div>
            @if (s.configured) {
              <span class="chip" [class.active]="s.enabled && !s.running">
                {{ s.running ? 'Syncing…' : s.enabled ? 'Hourly active' : 'Paused' }}
              </span>
            }
          </div>

          @if (s.configured) {
            <div class="row actions">
              <button
                mat-flat-button
                (click)="syncNow()"
                [disabled]="busy() || s.running || s.maintenance"
              >
                <mat-icon>sync</mat-icon>{{ s.running ? 'Syncing…' : 'Sync now' }}
              </button>
              <button
                mat-stroked-button
                (click)="toggleAuto(s.enabled)"
                [disabled]="busy() || s.maintenance"
              >
                <mat-icon>{{ s.enabled ? 'pause' : 'play_arrow' }}</mat-icon>
                {{ s.enabled ? 'Pause hourly sync' : 'Enable hourly sync' }}
              </button>
            </div>

            @if (s.last_error) {
              <div class="feedback error-text" role="alert">
                <mat-icon>warning_amber</mat-icon><span>{{ s.last_error }}</span>
              </div>
            }

            <div class="meta-grid">
              <div>
                <span class="sub">Last checked</span>
                <div>{{ s.checked_at ? (s.checked_at | date: 'medium') : 'Never' }}</div>
              </div>
              <div>
                <span class="sub">Last succeeded</span>
                <div>{{ s.succeeded_at ? (s.succeeded_at | date: 'medium') : 'Never' }}</div>
              </div>
              <div>
                <span class="sub">Last new lead</span>
                <div>{{ s.added_at ? (s.added_at | date: 'medium') : 'None yet' }}</div>
              </div>
            </div>

            @if (s.result; as r) {
              <div class="summary">
                <h3>Latest sync result</h3>
                <div class="stats">
                  <div><strong>{{ r.added }}</strong><span>Added</span></div>
                  <div><strong>{{ r.activities }}</strong><span>Repeat notes</span></div>
                  <div><strong>{{ r.existing }}</strong><span>Already imported</span></div>
                  <div><strong>{{ r.duplicates }}</strong><span>Duplicates</span></div>
                  <div><strong>{{ r.invalid }}</strong><span>Invalid rows</span></div>
                </div>

                @if (r.issues.length) {
                  <div class="issues">
                    <h4>Rows needing attention (showing up to 30)</h4>
                    <ul>
                      @for (issue of r.issues; track issue.line) {
                        <li>Row {{ issue.line }}: {{ issue.reason }}</li>
                      }
                    </ul>
                  </div>
                }
              </div>
            }
          }
        </div>

        <div class="card">
          <h2>Connected Google Sheet</h2>
          <p class="sub">
            Paste the Google Sheet URL (or Sheet ID) and tab GID. The sheet must be shared as
            <em>Anyone with the link can view</em> so the server can export CSV.
          </p>
          <div class="form-grid">
            <mat-form-field class="wide">
              <mat-label>Google Sheet URL or Sheet ID</mat-label>
              <input
                matInput
                [(ngModel)]="sheetInput"
                (ngModelChange)="onSheetInputChange($event)"
                placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
              />
            </mat-form-field>
            <mat-form-field>
              <mat-label>Tab GID</mat-label>
              <input matInput type="number" min="0" [(ngModel)]="gidInput" />
            </mat-form-field>
          </div>
          <div class="row">
            <button mat-flat-button (click)="saveConnection()" [disabled]="busy()">
              <mat-icon>save</mat-icon>Save connection
            </button>
          </div>
        </div>
      }
    </div>
  `,
  styles: `
    .status-head {
      align-items: flex-start;
      margin-bottom: 12px;
    }
    .actions {
      gap: 10px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .summary {
      margin-top: 16px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }
    .summary h3 {
      margin: 0 0 10px;
      font-size: 0.95rem;
    }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
      gap: 10px;
    }
    .stats > div {
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--surface-2, rgba(127, 127, 127, 0.08));
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .stats strong {
      font-size: 1.2rem;
    }
    .stats span {
      font-size: 0.8rem;
      opacity: 0.78;
    }
    .issues {
      margin-top: 12px;
    }
    .issues h4 {
      margin: 0 0 6px;
      font-size: 0.88rem;
    }
    .issues ul {
      margin: 0;
      padding-left: 18px;
      font-size: 0.85rem;
    }
  `,
})
export class SheetLeadsPage {
  private readonly service = inject(SheetLeads);
  private readonly sb = inject(Supabase);

  protected readonly state = signal<SheetLeadsState | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected sheetInput = '';
  protected gidInput = 0;

  constructor() {
    void this.load();
  }

  protected onSheetInputChange(value: string): void {
    const parsed = parseSheetInput(value, this.gidInput);
    if (parsed && /[?#&]gid=\d+/.test(value)) {
      this.gidInput = parsed.gid;
    }
  }

  protected async load(): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      const s = await this.service.control('status');
      this.state.set(s);
      if (s.sheet_id) this.sheetInput = s.sheet_id;
      if (s.gid !== null) this.gidInput = s.gid;
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not load Google Sheet sync status.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async saveConnection(): Promise<void> {
    const parsed = parseSheetInput(this.sheetInput, Number(this.gidInput) || 0);
    if (!parsed) {
      this.error.set('Enter a valid Google Sheet URL or Sheet ID.');
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const s = await this.service.configure(parsed.sheetId, parsed.gid);
      this.state.set(s);
      this.sheetInput = s.sheet_id ?? parsed.sheetId;
      this.gidInput = s.gid ?? parsed.gid;
      this.sb.info('Google Sheet connection saved');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not save Google Sheet connection.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async toggleAuto(currentlyEnabled: boolean): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      const action = currentlyEnabled ? 'pause' : 'resume';
      const s = await this.service.control(action);
      this.state.set(s);
      this.sb.info(currentlyEnabled ? 'Hourly sync paused' : 'Hourly sync enabled');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not update sync schedule.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async syncNow(): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      const s = await this.service.syncAndWait((next) => this.state.set(next));
      if (s.last_error) {
        this.error.set(s.last_error);
      } else if (s.running) {
        this.sb.info('Sync started — refresh in a moment to see results.');
      } else if (s.result) {
        this.sb.info(
          s.result.added > 0
            ? `Synced: ${s.result.added} new lead${s.result.added === 1 ? '' : 's'} added`
            : 'Synced: no new leads',
        );
      }
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not start sync.');
    } finally {
      this.busy.set(false);
    }
  }
}
