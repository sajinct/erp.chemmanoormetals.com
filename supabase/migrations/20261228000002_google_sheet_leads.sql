-- Keep the source, scheduler tickets and processed enquiry identifiers off the
-- Data API. Only the summary and the admin controls are exposed to the client.
create schema if not exists erp_sheets;
revoke all on schema erp_sheets from public, anon, authenticated;
create table erp_sheets.connection (
  singleton boolean primary key default true check (singleton),
  project_ref text not null check (project_ref ~ '^[a-z]{20}$'),
  sheet_id text not null check (sheet_id ~ '^[a-zA-Z0-9_-]{20,100}$'),
  gid integer not null check (gid>=0),
  enabled boolean not null default false,
  ticket uuid, requested_at timestamptz, run_id uuid,
  checked_at timestamptz, succeeded_at timestamptz, added_at timestamptz,
  last_error text, result jsonb, initial_result jsonb
);
create table erp_sheets.processed (
  enquiry_hash text primary key,
  phone_hash text not null,
  lead_id uuid,
  imported_at timestamptz not null default now()
);
create index sheet_processed_phone on erp_sheets.processed(phone_hash);
revoke all on all tables in schema erp_sheets from public,anon,authenticated;

create function erp_sheets.normalized(raw text) returns text language sql immutable as $$
  select case when length(d)=10 then '91'||d when length(d)=11 and left(d,1)='0'
    then '91'||right(d,10) else d end from (select regexp_replace(raw,'[^0-9]','','g') d) s
$$;

-- Each dispatch gets a single-use ticket. No service key or persistent secret
-- appears in cron.job, the application, or its client-facing RPCs.
create function erp_sheets.dispatch(p_force boolean default false) returns void language plpgsql security definer
set search_path='' as $$
declare c erp_sheets.connection; nonce uuid:=gen_random_uuid();
begin
  if public.erp_data_busy() then return; end if;
  update erp_sheets.connection set ticket=nonce,requested_at=now(),run_id=null,last_error=null
    where (enabled or p_force) and ((ticket is null and run_id is null) or requested_at<now()-interval '2 minutes')
    returning * into c;
  if not found then return; end if;
  perform net.http_post(url:='https://'||c.project_ref||'.supabase.co/functions/v1/sheet-leads',
    headers:=jsonb_build_object('Content-Type','application/json'),
    body:=jsonb_build_object('ticket',nonce),timeout_milliseconds:=60000);
end $$;

create function public.sheet_leads_claim(p_ticket uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection;
begin
  update erp_sheets.connection set ticket=null,run_id=gen_random_uuid()
    where ticket=p_ticket and requested_at>now()-interval '2 minutes'
    returning * into c;
  if not found then return null; end if;
  return jsonb_build_object('run',c.run_id,'sheet',c.sheet_id,'gid',c.gid);
end $$;

create function public.sheet_leads_finish(p_run uuid,p_rows jsonb,p_issues jsonb,p_error text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection; r record; lead uuid; h text; ph text;
  added integer:=0; already integer:=0; duplicates integer:=0; repeated integer:=0; stats jsonb;
begin
  -- Serialize against the maintenance lock and manual ERP writes. Recheck
  -- after the fetch, so a pause or data reset invalidates any in-flight run.
  perform pg_advisory_xact_lock(79348162);
  if public.erp_data_busy() then return null; end if;
  lock table public.leads in share row exclusive mode;
  select * into c from erp_sheets.connection where run_id=p_run
    and requested_at>now()-interval '2 minutes' for update;
  if not found then return null; end if;
  if p_error is not null then
    update erp_sheets.connection set checked_at=now(),last_error=left(p_error,300),run_id=null;
    return null;
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_issues) is distinct from 'array' then
    raise exception 'Invalid sheet results';
  end if;
  for r in select * from jsonb_to_recordset(p_rows) as x(key text,name text,phone text,
      location text,segment text,notes text,created_at timestamptz) order by created_at desc,key loop
    if r.phone !~ '^[1-9][0-9]{9,14}$' or nullif(btrim(r.name),'') is null
      or nullif(r.key,'') is null or r.created_at is null then raise exception 'Invalid enquiry details'; end if;
    h:=encode(sha256(convert_to(c.sheet_id||':'||c.gid||':'||r.key,'UTF8')),'hex');
    if exists(select 1 from erp_sheets.processed where enquiry_hash=h) then
      already:=already+1;
      continue;
    end if;
    ph:=encode(sha256(convert_to(c.sheet_id||':'||r.phone,'UTF8')),'hex');
    select id into lead from public.leads where erp_sheets.normalized(phone)=r.phone
      order by created_at desc,id limit 1;
    if found then
      duplicates:=duplicates+1;
      -- Keep repeat enquiries as notes on the same lead. Never reset a staff
      -- member's status, assignment, follow-up date or edited contact fields.
      if exists(select 1 from erp_sheets.processed where phone_hash=ph and lead_id=lead) then
        insert into public.lead_activities(lead_id,type,text,created_at,created_by)
          values(lead,'note',concat_ws(E'\n','Repeat Google Sheet enquiry',r.name,r.location,r.segment,r.notes),r.created_at,null);
        repeated:=repeated+1;
      end if;
    elsif exists(select 1 from erp_sheets.processed where phone_hash=ph) then
      duplicates:=duplicates+1;
    else
      insert into public.leads(name,phone,location,source,segment,interest,status,notes,created_at,created_by)
        values(r.name,r.phone,r.location,'google_sheet',r.segment,'shutter','new',r.notes,r.created_at,null)
        returning id into lead;
      added:=added+1;
    end if;
    insert into erp_sheets.processed(enquiry_hash,phone_hash,lead_id) values(h,ph,lead);
  end loop;
  stats:=jsonb_build_object('added',added,'existing',already,'duplicates',duplicates,'activities',repeated,
    'invalid',jsonb_array_length(p_issues),'issues',(select coalesce(jsonb_agg(x),'[]'::jsonb)
      from (select value x from jsonb_array_elements(p_issues) limit 30) s),
    'total',jsonb_array_length(p_rows)+jsonb_array_length(p_issues));
  update erp_sheets.connection set checked_at=now(),succeeded_at=now(),run_id=null,last_error=null,
    added_at=case when added>0 then now() else added_at end,result=stats,initial_result=coalesce(initial_result,stats);
  return stats;
end $$;

create function public.sheet_leads_control(p_action text default 'status') returns jsonb
language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection;
begin
  if public.has_role('admin') is not true then raise exception 'Only active admins can manage Google Sheets' using errcode='42501'; end if;
  if p_action in ('pause','resume') then
    update erp_sheets.connection set enabled=p_action='resume',ticket=null,run_id=null;
  elsif p_action not in ('status','sync') then raise exception 'Unknown sync action'; end if;
  if p_action='resume' then perform erp_sheets.dispatch(false);
  elsif p_action='sync' then perform erp_sheets.dispatch(true); end if;
  select * into c from erp_sheets.connection;
  if not found then
    if p_action='status' then
      return jsonb_build_object('configured',false,'enabled',false,'sheet_id',null,'gid',null,
        'last_error',null,'running',false,'checked_at',null,'succeeded_at',null,'added_at',null,
        'result',null,'initial_result',null,'maintenance',public.erp_data_busy());
    end if;
    raise exception 'Google Sheet has not been connected yet.';
  end if;
  return jsonb_build_object('configured',true,'enabled',c.enabled,'sheet_id',c.sheet_id,'gid',c.gid,
    'last_error',case when (c.ticket is not null or c.run_id is not null) and c.requested_at<=now()-interval '2 minutes'
      then 'The sync timed out. Check the connection and try again.' else c.last_error end,
    'running',(c.ticket is not null or c.run_id is not null) and c.requested_at>now()-interval '2 minutes',
    'checked_at',c.checked_at,'succeeded_at',c.succeeded_at,'added_at',c.added_at,
    'result',c.result,'initial_result',c.initial_result,'maintenance',public.erp_data_busy());
end $$;

create function public.sheet_leads_configure(p_project_ref text,p_sheet_id text,p_gid integer default 0) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if public.has_role('admin') is not true then raise exception 'Only active admins can manage Google Sheets' using errcode='42501'; end if;
  if p_project_ref is null or p_project_ref !~ '^[a-z]{20}$' then raise exception 'Invalid Supabase project reference.'; end if;
  if p_sheet_id is null or p_sheet_id !~ '^[a-zA-Z0-9_-]{20,100}$' then raise exception 'Enter a valid Google Sheet ID or URL.'; end if;
  if p_gid is null or p_gid<0 then raise exception 'Tab GID must be 0 or greater.'; end if;
  insert into erp_sheets.connection(singleton,project_ref,sheet_id,gid,enabled)
    values(true,p_project_ref,p_sheet_id,p_gid,false)
    on conflict(singleton) do update set
      project_ref=excluded.project_ref,
      sheet_id=excluded.sheet_id,
      gid=excluded.gid,
      ticket=null,
      run_id=null,
      last_error=null;
  return public.sheet_leads_control('status');
end $$;

-- A clear or restore must never be silently undone by the next scheduled run.
-- Keep source receipts independent of business rows to respect admin deletes.
create function erp_sheets.pause_on_reset() returns trigger language plpgsql security definer
set search_path='' as $$
begin
  update erp_sheets.connection set enabled=false,run_id=null,ticket=null;
  return null;
end $$;
create trigger pause_sheet_on_reset after update of phase on public.data_operations
  for each row when (new.phase='cleanup' and old.phase='apply' and new.kind in ('clear','restore'))
  execute function erp_sheets.pause_on_reset();
revoke all on all functions in schema erp_sheets from public,anon,authenticated;
revoke all on function public.sheet_leads_claim(uuid),public.sheet_leads_finish(uuid,jsonb,jsonb,text),
  public.sheet_leads_control(text),public.sheet_leads_configure(text,text,integer) from public,anon,authenticated;
grant execute on function public.sheet_leads_claim(uuid),public.sheet_leads_finish(uuid,jsonb,jsonb,text) to service_role;
grant execute on function public.sheet_leads_control(text),public.sheet_leads_configure(text,text,integer) to authenticated;

-- Schedule hourly automatic sync when pg_cron is enabled on the database.
do $$
begin
  if exists (select 1 from pg_namespace where nspname='cron')
    and exists (select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='cron' and p.proname='schedule')
  then
    perform cron.unschedule(jobid) from cron.job where jobname='erp-sheet-leads-hourly';
    perform cron.schedule('erp-sheet-leads-hourly','0 * * * *','select erp_sheets.dispatch();');
  end if;
end $$;
