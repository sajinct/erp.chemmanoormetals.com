alter table public.measurements
  drop constraint measurements_unit_check,
  add constraint measurements_unit_check check (unit in ('ft','in','cm','mm','m'));

-- Null means inherit the revision unit, including old backups and locked revisions.
alter table public.measurement_items
  add column width_unit text check (width_unit in ('ft','in','cm','mm','m')),
  add column height_unit text check (height_unit in ('ft','in','cm','mm','m'));

create or replace function public.new_revision(p_project uuid, p_from uuid default null) returns uuid
language plpgsql set search_path = public as $$
declare
  new_id uuid;
begin
  insert into measurements (project_id, unit, notes)
  select p_project, coalesce(m.unit, 'ft'), m.notes
  from (select 1) one
  left join measurements m on m.id = p_from and m.project_id = p_project
  returning id into new_id;

  if p_from is not null then
    insert into measurement_items
      (measurement_id, product_id, position, width, width_unit, height, height_unit, qty, operation, material, finish, remarks, sort)
    select new_id, product_id, position, width, width_unit, height, height_unit, qty, operation, material, finish, remarks, sort
    from measurement_items i
    join measurements m on m.id = i.measurement_id
    where i.measurement_id = p_from and m.project_id = p_project;
  end if;
  return new_id;
end $$;

-- One transaction, with the same caller permissions and approval triggers as the editor.
create function public.save_measurement(
  p_id uuid, p_date date, p_unit text, p_notes text, p_items jsonb, p_status text default null
) returns void language plpgsql security invoker set search_path = '' as $$
begin
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Expected a list of openings';
  end if;
  update public.measurements
    set measured_on=p_date, unit=p_unit, notes=p_notes
    where id=p_id and status <> 'final';
  if not found then
    raise exception 'Measurement unavailable or locked. Check your access and revision status.';
  end if;
  if p_status is not null and (p_status not in ('submitted','final') or jsonb_array_length(p_items)=0) then
    raise exception 'Submit or approve only a revision with openings';
  end if;

  delete from public.measurement_items where measurement_id=p_id;
  insert into public.measurement_items
    (measurement_id,product_id,position,width,width_unit,height,height_unit,qty,operation,material,finish,remarks,sort)
  select p_id,i.product_id,i.position,i.width,coalesce(i.width_unit,p_unit),
    i.height,coalesce(i.height_unit,p_unit),i.qty,i.operation,i.material,i.finish,i.remarks,i.sort
  from jsonb_to_recordset(p_items) as i(product_id uuid,position text,width numeric,width_unit text,
    height numeric,height_unit text,qty integer,operation text,material text,finish text,remarks text,sort integer);

  if p_status is not null then
    if exists (select 1 from public.measurement_items where measurement_id=p_id and (width<=0 or height<=0)) then
      raise exception 'Every opening needs a positive width and height';
    end if;
    update public.measurements set status=p_status where id=p_id;
  end if;
end $$;
revoke all on function public.save_measurement(uuid,date,text,text,jsonb,text) from public, anon;
grant execute on function public.save_measurement(uuid,date,text,text,jsonb,text) to authenticated;
