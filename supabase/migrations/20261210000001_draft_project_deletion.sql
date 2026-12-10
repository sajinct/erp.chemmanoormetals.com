-- Permanent project deletion is limited to unapproved drafts. These checks
-- also apply to direct API deletes, not only the confirmation dialog.
create function public.project_delete_block_reason(p_project uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  p public.projects;
begin
  if not public.has_role('admin') then
    raise exception 'Only an active admin can delete projects' using errcode = '42501';
  end if;
  select * into p from public.projects where id = p_project;
  if not found then raise exception 'Project no longer exists. Refresh the page.'; end if;
  if p.status in ('quoted', 'confirmed') or p.customer_confirmed_at is not null then
    return 'This project has been quoted or confirmed. Cancel it instead to keep its history.';
  end if;
  if exists (select 1 from public.payments where project_id = p_project) then
    return 'This project has payment history and cannot be deleted. Cancel it instead.';
  end if;
  if exists (select 1 from public.measurements where project_id = p_project
    and (status <> 'draft' or approved_at is not null)) then
    return 'This project has submitted or approved measurements. Cancel it instead to keep its history.';
  end if;
  if exists (select 1 from public.quotes where project_id = p_project
    and (status <> 'draft' or pdf_path is not null)) then
    return 'This project has issued quotations and cannot be deleted. Cancel it instead.';
  end if;
  if exists (select 1 from public.attachments where project_id = p_project) then
    return 'Remove the uploaded files from this project''s Files section before deleting it.';
  end if;
  return null;
end $$;

revoke all on function public.project_delete_block_reason(uuid) from public, anon;
grant execute on function public.project_delete_block_reason(uuid) to authenticated;

create function public.projects_delete_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  reason text;
begin
  -- The project row is already locked for deletion. Lock existing children too,
  -- so an approval or quotation edit cannot race the eligibility check.
  perform id from public.measurements where project_id = old.id order by id for update;
  perform id from public.quotes where project_id = old.id order by id for update;
  perform id from public.payments where project_id = old.id order by id for update;
  perform id from public.attachments where project_id = old.id order by id for update;
  reason := public.project_delete_block_reason(old.id);
  if reason is not null then raise exception '%', reason; end if;
  return old;
end $$;

revoke all on function public.projects_delete_guard() from public, anon, authenticated;
create trigger projects_delete_guard before delete on public.projects
  for each row execute function public.projects_delete_guard();
