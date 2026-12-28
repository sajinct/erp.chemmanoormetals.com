-- Backup bodies and files live in private Storage. These tables contain only
-- backup manifests and resumable operation metadata, never file contents.
create table public.data_backups (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  snapshot_at timestamptz not null default now(),
  created_by uuid not null references public.profiles,
  kind text not null check (kind in ('manual','safety','import')),
  status text not null default 'preparing' check (status in ('preparing','ready','failed')),
  source_project text not null,
  snapshot_path text not null,
  file_manifest jsonb not null default '[]',
  file_count integer generated always as (jsonb_array_length(file_manifest)) stored,
  verified_files integer not null default 0 check (verified_files>=0),
  row_counts jsonb not null default '{}',
  error text
);
create table public.data_operations (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  actor uuid not null references public.profiles,
  kind text not null check (kind in ('backup','clear','restore')),
  phase text not null default 'snapshot' check (phase in ('snapshot','backup','stage','apply','cleanup','rollback','complete','failed')),
  backup_id uuid not null references public.data_backups,
  restore_id uuid references public.data_backups,
  source_project text not null,
  position integer not null default 0 check (position >= 0),
  old_files jsonb not null default '[]',
  new_files jsonb not null default '[]',
  lease_until timestamptz not null default now() + interval '10 minutes',
  step_until timestamptz,
  step_token uuid,
  error text
);
create unique index data_operations_one_active on public.data_operations ((true))
  where phase not in ('complete','failed');
alter table public.data_backups enable row level security;
alter table public.data_operations enable row level security;
revoke all on public.data_backups, public.data_operations from anon, authenticated;
grant select on public.data_backups, public.data_operations to authenticated;
grant all on public.data_backups, public.data_operations to service_role;
create policy data_backups_admin_read on public.data_backups for select to authenticated using (public.has_role('admin'));
create policy data_operations_admin_read on public.data_operations for select to authenticated using (public.has_role('admin'));
insert into storage.buckets(id,name,public,file_size_limit) values ('erp-backups','erp-backups',false,52428800) on conflict(id) do nothing;

create function public.erp_record_tables() returns text[] language sql immutable as $$
  select array['leads','lead_activities','customers','products','projects','measurements',
    'measurement_items','attachments','quotes','quote_items','payments','settings','counters']::text[]
$$;
create function public.erp_assert_data_admin(p_actor uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
  if auth.role() is distinct from 'service_role' or not exists (
    select 1 from profiles where id=p_actor and active and role='admin'
  ) then raise exception 'Only active admins can manage ERP data' using errcode='42501'; end if;
end $$;

create function public.erp_data_busy() returns boolean
language sql stable security definer set search_path=public as $$
  select exists (select 1 from data_operations where phase not in ('complete','failed')
    and (phase in ('stage','apply','cleanup','rollback') or lease_until > now()))
$$;
revoke all on function public.erp_data_busy() from public, anon;
grant execute on function public.erp_data_busy() to authenticated, service_role;

create function public.erp_data_write_guard() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  if auth.role() is distinct from 'service_role' and public.erp_data_busy() then
    raise exception 'Data maintenance is in progress. Ask an admin to finish it in Settings > Data & backups.';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array public.erp_record_tables() loop
    execute format('create trigger erp_data_write_guard before insert or update or delete on public.%I for each row execute function public.erp_data_write_guard()',t);
  end loop;
end $$;
-- Staff cannot change project files while a consistent backup or reset is running.
alter policy project_files_insert on storage.objects with check
  (bucket_id='project-files' and public.app_role() is not null and not public.erp_data_busy());
alter policy project_files_update on storage.objects using
  (bucket_id='project-files' and public.app_role() is not null and not public.erp_data_busy()) with check
  (bucket_id='project-files' and public.app_role() is not null and not public.erp_data_busy());
alter policy project_files_delete on storage.objects using
  (bucket_id='project-files' and public.app_role() is not null and not public.erp_data_busy());

create function public.erp_data_schema() returns jsonb
language sql stable security definer set search_path=public as $$
  select jsonb_object_agg(t, cols) from (
    select t, (select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod)) order by a.attnum)
      from pg_attribute a where a.attrelid=('public.'||t)::regclass and a.attnum>0 and not a.attisdropped) cols
    from unnest(public.erp_record_tables()) t
  ) s
$$;
create function public.erp_data_files() returns jsonb
language sql stable security definer set search_path=public as $$
  select coalesce(jsonb_agg(jsonb_build_object('path',name,'size',coalesce((metadata->>'size')::bigint,0),
    'mime',coalesce(metadata->>'mimetype','application/octet-stream'),'updated_at',updated_at) order by name),'[]'::jsonb)
  from storage.objects where bucket_id='project-files'
$$;

create function public.erp_begin_data_operation(p_actor uuid,p_kind text,p_restore uuid,p_project text,p_confirmation text)
returns public.data_operations language plpgsql security definer set search_path=public as $$
declare b uuid:=gen_random_uuid(); op public.data_operations; files jsonb; mapped jsonb;
begin
  perform public.erp_assert_data_admin(p_actor);
  if p_kind not in ('backup','clear','restore') then raise exception 'Choose backup, clear or restore'; end if;
  if p_kind='clear' and p_confirmation is distinct from 'CLEAR ERP DATA' then raise exception 'Type CLEAR ERP DATA to confirm'; end if;
  if p_kind='restore' and p_confirmation is distinct from 'RESTORE ERP DATA' then raise exception 'Type RESTORE ERP DATA to confirm'; end if;
  if nullif(p_project,'') is null then raise exception 'Project is required'; end if;
  perform pg_advisory_xact_lock(79348162);
  update data_backups set status='failed',error='Backup expired before completion' where id in
    (select backup_id from data_operations where phase in ('snapshot','backup') and lease_until<=now());
  update data_operations set phase='failed',error='Backup expired before completion'
    where phase in ('snapshot','backup') and lease_until<=now();
  if exists(select 1 from data_operations where phase not in ('complete','failed')) then
    raise exception 'Another data operation needs to finish. Resume it first.';
  end if;
  if p_kind='restore' and not exists(select 1 from data_backups where id=p_restore and status='ready' and source_project=p_project) then
    raise exception 'Choose a complete backup from this ERP project';
  end if;
  -- Drain in-flight business writes before publishing the maintenance lock.
  lock table leads,lead_activities,customers,products,projects,measurements,measurement_items,
    attachments,quotes,quote_items,payments,settings,counters in share row exclusive mode;
  files:=public.erp_data_files();
  select coalesce(jsonb_agg(f || jsonb_build_object('archive_entry','files/'||(n-1)||'.bin',
    'backup_path',b::text||'/files/'||(n-1)||'.bin') order by n),'[]'::jsonb) into mapped
    from jsonb_array_elements(files) with ordinality x(f,n);
  insert into data_backups(id,created_by,kind,source_project,snapshot_path,file_manifest)
    values(b,p_actor,case when p_kind='backup' then 'manual' else 'safety' end,p_project,b::text||'/database.json',mapped);
  insert into data_operations(actor,kind,backup_id,restore_id,source_project,old_files)
    values(p_actor,p_kind,b,p_restore,p_project,files) returning * into op;
  return op;
end $$;

create function public.erp_claim_data_step(p_actor uuid,p_operation uuid) returns public.data_operations
language plpgsql security definer set search_path=public as $$
declare op public.data_operations;
begin
  perform public.erp_assert_data_admin(p_actor);
  select * into op from data_operations where id=p_operation for update;
  if not found then raise exception 'Data operation not found'; end if;
  if op.phase in ('complete','failed') then return op; end if;
  if op.step_until>now() then raise exception 'This operation is already processing. Try again shortly.'; end if;
  if op.phase in ('snapshot','backup') and op.lease_until<=now() then
    update data_backups set status='failed',error='Backup expired before completion' where id=op.backup_id;
    update data_operations set phase='failed',error='Backup expired before completion' where id=op.id returning * into op;
    return op;
  end if;
  update data_operations set actor=p_actor,step_token=gen_random_uuid(),step_until=now()+interval '90 seconds',
    lease_until=now()+interval '10 minutes',updated_at=now() where id=op.id returning * into op;
  return op;
end $$;

create function public.erp_data_snapshot(p_actor uuid,p_operation uuid,p_token uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare op public.data_operations; t text; rows jsonb; tables jsonb:='{}'; b public.data_backups;
begin
  perform public.erp_assert_data_admin(p_actor);
  select * into op from data_operations where id=p_operation and step_token=p_token and step_until>now();
  if not found or op.phase<>'snapshot' then raise exception 'Backup step has expired. Resume the operation.'; end if;
  foreach t in array public.erp_record_tables() loop
    execute format('select coalesce(jsonb_agg(to_jsonb(r)),''[]''::jsonb) from public.%I r',t) into rows;
    tables:=tables||jsonb_build_object(t,rows);
  end loop;
  select * into b from data_backups where id=op.backup_id;
  return jsonb_build_object('format','chemmanoor-erp-backup','version',1,'source_project',op.source_project,
    'created_at',b.snapshot_at,'schema',public.erp_data_schema(),'tables',tables,'files',b.file_manifest,
    'staff_references',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',full_name)),'[]'::jsonb) from profiles));
end $$;

create function public.erp_apply_data_operation(p_actor uuid,p_operation uuid,p_token uuid,p_snapshot jsonb)
returns public.data_operations language plpgsql security definer set search_path=public as $$
declare op public.data_operations; t text; b public.data_backups; doc jsonb:=p_snapshot; count_tables integer; old_files_now jsonb;
begin
  perform public.erp_assert_data_admin(p_actor);
  select * into op from data_operations where id=p_operation for update;
  if not found or op.step_token is distinct from p_token or op.step_until<=now() then raise exception 'Data step has expired'; end if;
  if op.phase='cleanup' then return op; end if; -- lost HTTP response: never apply twice
  if op.phase<>'apply' or op.kind not in ('clear','restore') then raise exception 'This operation is not ready to apply'; end if;
  select * into b from data_backups where id=op.backup_id and status='ready';
  if not found or not exists(select 1 from storage.objects where bucket_id='erp-backups' and name=b.snapshot_path)
    or exists(select 1 from jsonb_array_elements(b.file_manifest) f where not exists
      (select 1 from storage.objects where bucket_id='erp-backups' and name=f->>'backup_path')) then
    raise exception 'A complete safety backup is required before changing data';
  end if;
  select coalesce(jsonb_agg(f order by f->>'path'),'[]'::jsonb) into old_files_now
    from jsonb_array_elements(public.erp_data_files()) f where not exists
      (select 1 from jsonb_array_elements(op.new_files) n where n->>'path'=f->>'path');
  if old_files_now is distinct from op.old_files then raise exception 'Project files changed during backup. Start again before changing data.'; end if;
  if op.kind='restore' then
    if doc->>'format' is distinct from 'chemmanoor-erp-backup' or doc->>'version' is distinct from '1'
      or doc->>'source_project' is distinct from op.source_project or doc->'schema' is distinct from public.erp_data_schema()
      or jsonb_typeof(doc->'tables') is distinct from 'object' then
      raise exception 'Backup format, project or schema does not match this ERP installation';
    end if;
    select count(*) into count_tables from jsonb_object_keys(doc->'tables');
    if count_tables<>cardinality(public.erp_record_tables()) then raise exception 'Backup is missing required tables'; end if;
    foreach t in array public.erp_record_tables() loop
      if jsonb_typeof(doc->'tables'->t) is distinct from 'array' then raise exception 'Backup is missing table %',t; end if;
    end loop;
    if jsonb_array_length(doc->'tables'->'settings')<>1 then raise exception 'Backup needs one company settings record'; end if;
    if exists(select 1 from jsonb_array_elements(op.new_files) f where
      left(f->>'path',length('__restore/'||op.id::text||'/'))<>'__restore/'||op.id::text||'/'
      or not exists(select 1 from storage.objects where bucket_id='project-files' and name=f->>'path')) then
      raise exception 'Restored files have not finished staging';
    end if;
    if jsonb_array_length(op.new_files)<>(select jsonb_array_length(file_manifest) from data_backups where id=op.restore_id) then
      raise exception 'Restored files are incomplete';
    end if;
    if exists(select 1 from jsonb_array_elements(doc->'tables'->'attachments') a where not exists
      (select 1 from jsonb_array_elements(op.new_files) f where f->>'path'=a->>'path'))
      or exists(select 1 from jsonb_array_elements(doc->'tables'->'quotes') q where nullif(q->>'pdf_path','') is not null and not exists
      (select 1 from jsonb_array_elements(op.new_files) f where f->>'path'=q->>'pdf_path')) then
      raise exception 'Backup has missing file references';
    end if;
    -- All changes and trigger state are one transaction. Any validation/FK/
    -- constraint failure rolls everything back, including the TRUNCATE.
    foreach t in array public.erp_record_tables() loop
      execute format('alter table public.%I disable trigger user',t);
    end loop;
    truncate public.lead_activities,public.measurement_items,public.attachments,public.quote_items,public.payments,
      public.quotes,public.measurements,public.projects,public.leads,public.customers,public.products,public.settings;
    foreach t in array public.erp_record_tables() loop
      if t='counters' then
        insert into counters select * from jsonb_populate_recordset(null::public.counters,doc->'tables'->t)
          on conflict(key) do update set value=greatest(counters.value,excluded.value);
      else
        execute format('insert into public.%I select * from jsonb_populate_recordset(null::public.%I,$1)',t,t)
          using doc->'tables'->t;
      end if;
    end loop;
    if exists(select 1 from quotes q join measurements m on m.id=q.measurement_id where q.project_id<>m.project_id)
      or exists(select 1 from measurements where revision_no<1 or (status='final' and (approved_by is null or approved_at is null)))
      or exists(select 1 from counters where value<0) then
      raise exception 'Backup contains inconsistent measurement, quotation or numbering records';
    end if;
    insert into counters(key,value)
      select m[1],max(m[2]::integer) from (
        select regexp_match(ref,'^([A-Z]+-[0-9]{4})-([0-9]+)$') m from (
          select ref_no ref from leads union all select ref_no from projects union all select quote_no from quotes
        ) refs
      ) matches where m is not null group by m[1]
      on conflict(key) do update set value=greatest(counters.value,excluded.value);
    foreach t in array public.erp_record_tables() loop
      execute format('alter table public.%I enable trigger user',t);
    end loop;
  else
    -- Accounts, profiles, company settings, numbering counters and backups stay.
    truncate public.lead_activities,public.measurement_items,public.attachments,public.quote_items,public.payments,
      public.quotes,public.measurements,public.projects,public.leads,public.customers,public.products;
  end if;
  update data_operations set phase='cleanup',position=0,updated_at=now() where id=op.id returning * into op;
  return op;
end $$;

-- The privileged routines are callable only by the authenticated Edge Function's
-- service client, never directly by browser/admin/anonymous database roles.
do $$ declare f record; begin
  for f in select oid::regprocedure sig from pg_proc where pronamespace='public'::regnamespace
    and proname in ('erp_record_tables','erp_assert_data_admin','erp_data_write_guard','erp_data_schema',
      'erp_data_files','erp_begin_data_operation','erp_claim_data_step','erp_data_snapshot','erp_apply_data_operation') loop
    execute format('revoke all on function %s from public,anon,authenticated',f.sig);
    execute format('grant execute on function %s to service_role',f.sig);
  end loop;
end $$;
