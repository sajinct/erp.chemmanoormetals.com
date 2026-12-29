-- Both tabs of the Popup workbook share a source. Match its ID without
-- publishing the link to the customer data in the repository.
create function erp_sheets.source_for_sheet(sheet_id text) returns text
language sql immutable strict set search_path='' as $$
  select case when encode(sha256(convert_to(sheet_id,'UTF8')),'hex') =
    '357136edcaaa93a2352eccc041900c76243ef25af3a54c7d169d1023040bc30e'
    then 'popup' else 'google_sheet' end
$$;
revoke all on function erp_sheets.source_for_sheet(text) from public, anon, authenticated;

create or replace function public.sheet_leads_finish(p_run uuid,p_rows jsonb,p_issues jsonb,p_error text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c erp_sheets.connection; r record; lead uuid; h text; ph text;
  lead_source text;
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
  lead_source := erp_sheets.source_for_sheet(c.sheet_id);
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
        values(r.name,r.phone,r.location,lead_source,r.segment,'shutter','new',r.notes,r.created_at,null)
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

-- Match the sync's per-workbook phone receipt, excluding manual entries
-- and any leads whose source has already been reassigned.
update public.leads l set source='popup'
where l.source='google_sheet' and l.created_by is null
  and exists (
    select 1 from erp_sheets.processed p
    join erp_sheets.connection c on c.singleton
    where p.lead_id=l.id and erp_sheets.source_for_sheet(c.sheet_id)='popup'
      and p.phone_hash=encode(sha256(convert_to(c.sheet_id||':'||erp_sheets.normalized(l.phone),'UTF8')),'hex')
  );
