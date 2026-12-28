-- Sync summaries describe one worksheet. Preserve processed enquiry receipts
-- across tab changes so switching back does not re-import old enquiries.
create function erp_sheets.reset_source_status() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.checked_at := null;
  new.succeeded_at := null;
  new.added_at := null;
  new.last_error := null;
  new.result := null;
  new.initial_result := null;
  return new;
end $$;

revoke all on function erp_sheets.reset_source_status() from public, anon, authenticated;

create trigger reset_sheet_source_status
before update of sheet_id, gid on erp_sheets.connection
for each row when (old.sheet_id is distinct from new.sheet_id or old.gid is distinct from new.gid)
execute function erp_sheets.reset_source_status();
