-- PostgREST's authenticator role enables safeupdate, which requires a WHERE
-- clause on every UPDATE statement. Add `where singleton` to all updates on
-- erp_sheets.connection.

create or replace function public.sheet_leads_finish(p_run uuid,p_rows jsonb,p_issues jsonb,p_error text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection; r record; lead uuid; h text; ph text;
  added integer:=0; already integer:=0; duplicates integer:=0; repeated integer:=0; stats jsonb;
begin
  perform pg_advisory_xact_lock(79348162);
  if public.erp_data_busy() then return null; end if;
  lock table public.leads in share row exclusive mode;
  select * into c from erp_sheets.connection where run_id=p_run
    and requested_at>now()-interval '2 minutes' for update;
  if not found then return null; end if;
  if p_error is not null then
    update erp_sheets.connection set checked_at=now(),last_error=left(p_error,300),run_id=null
      where singleton;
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
    added_at=case when added>0 then now() else added_at end,result=stats,initial_result=coalesce(initial_result,stats)
    where singleton;
  return stats;
end $$;

create or replace function public.sheet_leads_control(p_action text default 'status') returns jsonb
language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection;
begin
  if public.has_role('admin') is not true then raise exception 'Only active admins can manage Google Sheets' using errcode='42501'; end if;
  if p_action in ('pause','resume') then
    update erp_sheets.connection set enabled=p_action='resume',ticket=null,run_id=null where singleton;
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

create or replace function erp_sheets.pause_on_reset() returns trigger language plpgsql security definer
set search_path='' as $$
begin
  update erp_sheets.connection set enabled=false,run_id=null,ticket=null where singleton;
  return null;
end $$;

-- Clear any stuck in-flight run from before this fix.
update erp_sheets.connection set run_id=null,ticket=null where singleton;
