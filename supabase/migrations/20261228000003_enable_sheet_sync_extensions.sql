-- Enable pg_net and pg_cron on hosted Supabase so erp_sheets.dispatch() can
-- call the sheet-leads Edge Function and run on the hourly schedule.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;
  if exists (select 1 from pg_namespace where nspname = 'cron')
    and exists (
      select 1 from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'cron' and p.proname = 'schedule'
    )
  then
    perform cron.unschedule(jobid) from cron.job where jobname = 'erp-sheet-leads-hourly';
    perform cron.schedule('erp-sheet-leads-hourly', '0 * * * *', 'select erp_sheets.dispatch();');
  end if;
end $$;
