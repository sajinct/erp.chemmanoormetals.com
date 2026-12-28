import { Injectable, inject } from '@angular/core';
import { environment } from '../../environments/environment';
import { Supabase } from './supabase';

export interface SheetLeadIssue {
  line: number;
  reason: string;
}

export interface SheetLeadsResult {
  added: number;
  existing: number;
  duplicates: number;
  activities: number;
  invalid: number;
  total: number;
  issues: SheetLeadIssue[];
}

export interface SheetLeadsState {
  configured: boolean;
  enabled: boolean;
  sheet_id: string | null;
  gid: number | null;
  last_error: string | null;
  running: boolean;
  checked_at: string | null;
  succeeded_at: string | null;
  added_at: string | null;
  result: SheetLeadsResult | null;
  initial_result: SheetLeadsResult | null;
  maintenance: boolean;
}

export type SheetLeadsAction = 'status' | 'pause' | 'resume' | 'sync';

export interface ParsedSheetTarget {
  sheetId: string;
  gid: number;
}

/** Extract a Google Sheet ID and optional tab GID from a full URL or raw ID. */
export function parseSheetInput(raw: string, fallbackGid = 0): ParsedSheetTarget | null {
  const text = raw.trim();
  if (!text) return null;
  const idMatch = text.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,100})/);
  const sheetId = idMatch ? idMatch[1] : /^[a-zA-Z0-9_-]{20,100}$/.test(text) ? text : null;
  if (!sheetId) return null;
  const gidMatch = text.match(/[?#&]gid=(\d+)/);
  const gid = gidMatch ? Number(gidMatch[1]) : fallbackGid;
  if (!Number.isSafeInteger(gid) || gid < 0) return null;
  return { sheetId, gid };
}

@Injectable({ providedIn: 'root' })
export class SheetLeads {
  private readonly sb = inject(Supabase);

  async control(action: SheetLeadsAction = 'status'): Promise<SheetLeadsState> {
    const { data, error } = await this.sb.client.rpc('sheet_leads_control', { p_action: action });
    if (error) throw new Error(error.message || 'Could not reach Google Sheet sync.');
    return data as SheetLeadsState;
  }

  async configure(sheetId: string, gid: number): Promise<SheetLeadsState> {
    const projectRef = new URL(environment.supabaseUrl).hostname.split('.')[0];
    const { data, error } = await this.sb.client.rpc('sheet_leads_configure', {
      p_project_ref: projectRef,
      p_sheet_id: sheetId,
      p_gid: gid,
    });
    if (error) throw new Error(error.message || 'Could not save Google Sheet settings.');
    return data as SheetLeadsState;
  }

  /** Trigger a manual sync and poll until the Edge Function finishes (up to ~60s). */
  async syncAndWait(onUpdate?: (state: SheetLeadsState) => void): Promise<SheetLeadsState> {
    let state = await this.control('sync');
    onUpdate?.(state);
    if (!state.running) return state;
    const deadline = Date.now() + 65_000;
    while (state.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      state = await this.control('status');
      onUpdate?.(state);
    }
    return state;
  }
}
