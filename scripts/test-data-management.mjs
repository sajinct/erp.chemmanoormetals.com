import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Full schema in disposable PostgreSQL. Never connects to Supabase or reads
// production records; Storage objects here are metadata-only test fixtures.
const db = new PGlite();
const admin = '00000000-0000-0000-0000-000000000001';
const staff = '00000000-0000-0000-0000-000000000002';
const project = 'daqwfqeucgxntkskopau';
try {
  await db.exec(`
    create role authenticated; create role anon; create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',raw_app_meta_data jsonb default '{}');
    create table auth.sessions(id uuid primary key default gen_random_uuid(),user_id uuid);
    create function auth.uid() returns uuid language sql stable as $$select nullif(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub','')::uuid$$;
    create function auth.role() returns text language sql stable as $$select nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role'$$;
    grant usage on schema auth to authenticated,anon,service_role;
    create schema storage;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,
      metadata jsonb default '{"size":4,"mimetype":"image/jpeg"}',updated_at timestamptz default now(),unique(bucket_id,name));
    alter table storage.objects enable row level security;
    grant usage on schema storage to authenticated,anon,service_role;
    grant all on storage.objects,storage.buckets to service_role;
    grant select,insert,update,delete on storage.objects to authenticated;
  `);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort())
    await db.exec(await readFile(new URL(file, directory), 'utf8'));
  // Exercise cron dispatch without a network connection or a live worksheet.
  await db.exec(`
    create schema net;
    create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int)
      returns bigint language sql as $$select 1::bigint$$;
    insert into erp_sheets.connection(project_ref,sheet_id,gid,enabled)
      values('abcdefghijklmnopqrst','abcdefghijklmnopqrst',0,true);
  `);
  await db.query('insert into auth.users(id,email) values ($1,$2),($3,$4)', [
    admin,
    'admin@example.test',
    staff,
    'staff@example.test',
  ]);
  await db.exec(
    "insert into settings(id,company_name,quote_terms) values(1,'Original company','Original terms') on conflict(id) do update set company_name=excluded.company_name,quote_terms=excluded.quote_terms",
  );
  const claims = async (role, id = admin) =>
    db.query("select set_config('request.jwt.claims',$1,false)", [
      JSON.stringify({ role, sub: id }),
    ]);
  async function as(role, id, action) {
    await db.exec(`set role ${role}`);
    await claims(role, id);
    try {
      return await action();
    } finally {
      await db.exec('reset role');
      await claims('', admin);
    }
  }
  const svc = (action) => as('service_role', admin, action);
  const count = async (table) =>
    (await db.query(`select count(*)::int n from public.${table}`)).rows[0].n;
  const one = async (sql) => (await db.query(sql)).rows[0];
  await claims('authenticated', admin);
  const customer = (
    await one("insert into customers(name,phone) values('Customer','919000000000') returning id")
  ).id;
  const lead = (
    await one(
      "insert into leads(name,phone,status) values('Lead','919000000000','confirmed') returning id",
    )
  ).id;
  await db.query("insert into lead_activities(lead_id,text) values ($1,'Keep follow-up history')", [
    lead,
  ]);
  const product = (
    await one("insert into products(name,rate) values('Backup test shutter',100) returning id")
  ).id;
  const p = (
    await db.query('insert into projects(customer_id,lead_id) values($1,$2) returning id', [
      customer,
      lead,
    ])
  ).rows[0].id;
  const m = (await db.query('insert into measurements(project_id) values($1) returning id', [p]))
    .rows[0].id;
  await db.query(
    'insert into measurement_items(measurement_id,product_id,width,height) values($1,$2,10,10)',
    [m, product],
  );
  await db.query("update measurements set status='final' where id=$1", [m]);
  const q = (
    await db.query(
      "insert into quotes(project_id,measurement_id,status,total,pdf_path,share_code,share_url,share_expires_at) values($1,$2,'accepted',11800,'demo/quote.pdf','example-code-123','https://old.example.test/expired.pdf',now()+interval '1 day') returning id",
      [p, m],
    )
  ).rows[0].id;
  await db.query(
    "insert into quote_items(quote_id,product_id,description,qty,rate,amount) values($1,$2,'Shutter',100,100,10000)",
    [q, product],
  );
  await db.query('insert into payments(project_id,amount) values($1,500)', [p]);
  await db.query(
    "insert into attachments(project_id,measurement_id,path,name) values($1,$2,'demo/photo.jpg','Photo')",
    [p, m],
  );
  await db.exec(
    "insert into storage.objects(bucket_id,name) values('project-files','demo/photo.jpg'),('project-files','demo/quote.pdf')",
  );

  const begin = async (kind, restore = null, confirmation = '') =>
    (
      await db.query('select * from erp_begin_data_operation($1,$2,$3,$4,$5)', [
        admin,
        kind,
        restore,
        project,
        confirmation,
      ])
    ).rows[0];
  const claim = async (id) =>
    (await db.query('select * from erp_claim_data_step($1,$2)', [admin, id])).rows[0];
  const snapshot = async (op) =>
    (await db.query('select erp_data_snapshot($1,$2,$3) data', [admin, op.id, op.step_token]))
      .rows[0].data;
  const apply = async (op, doc = null) =>
    (
      await db.query('select * from erp_apply_data_operation($1,$2,$3,$4)', [
        admin,
        op.id,
        op.step_token,
        doc,
      ])
    ).rows[0];
  const operation = async (id) =>
    (await db.query('select * from data_operations where id=$1', [id])).rows[0];
  const finish = async (id) =>
    db.query(
      "update data_operations set phase='complete',step_token=null,step_until=null where id=$1",
      [id],
    );
  async function readySafety(op) {
    const b = (await db.query('select * from data_backups where id=$1', [op.backup_id])).rows[0];
    for (const path of [b.snapshot_path, ...b.file_manifest.map((f) => f.backup_path)])
      await db.query(
        "insert into storage.objects(bucket_id,name) values('erp-backups',$1) on conflict do nothing",
        [path],
      );
    await db.query("update data_backups set status='ready' where id=$1", [b.id]);
    await db.query("update data_operations set phase='apply' where id=$1", [op.id]);
    return b;
  }

  for (const role of ['anon', 'authenticated'])
    await as(role, staff, async () => {
      await assert.rejects(() => begin('clear', null, 'CLEAR ERP DATA'), /permission denied/);
      await assert.rejects(
        () =>
          db.query(
            "insert into data_backups(created_by,kind,source_project,snapshot_path) values($1,'manual',$2,'fake')",
            [staff, project],
          ),
        /permission denied/,
      );
    });
  await svc(async () => {
    await assert.rejects(
      () =>
        db.query('select erp_begin_data_operation($1,$2,null,$3,$4)', [
          staff,
          'clear',
          project,
          'CLEAR ERP DATA',
        ]),
      /Only active admins/,
    );
    await assert.rejects(() => begin('clear'), /Type CLEAR ERP DATA/);
    await assert.rejects(() => begin('restore', null, 'RESTORE ERP DATA'), /complete backup/);
  });
  assert.equal(await count('data_operations'), 0);

  let clear = await svc(() => begin('clear', null, 'CLEAR ERP DATA'));
  await as('authenticated', admin, async () => {
    await assert.rejects(
      () => db.exec("insert into customers(name,phone) values('Blocked','919111111111')"),
      /maintenance is in progress/,
    );
    await assert.rejects(
      () => db.exec("update settings set company_name='Blocked' where id=1"),
      /maintenance is in progress/,
    );
    await assert.rejects(
      () =>
        db.exec(
          "insert into storage.objects(bucket_id,name) values('project-files','blocked.jpg')",
        ),
      /row-level security/,
    );
  });
  await svc(() => assert.rejects(() => begin('backup'), /Another data operation/));
  clear = await svc(() => claim(clear.id));
  const saved = await svc(() => snapshot(clear));
  assert.equal(saved.tables.measurements[0].status, 'final');
  assert.equal(saved.tables.quotes[0].status, 'accepted');
  assert.equal(saved.tables.payments[0].amount, 500);
  assert.equal(
    saved.tables.profiles,
    undefined,
    'Auth accounts and roles are not part of restored data',
  );
  assert.equal(saved.files.length, 2);
  await db.query("update data_operations set phase='apply' where id=$1", [clear.id]);
  await svc(() => assert.rejects(() => apply(clear), /complete safety backup/));
  assert.equal(await count('quotes'), 1);
  const originalBackup = await readySafety(clear);
  const cleared = await svc(() => apply(clear));
  assert.equal(cleared.phase, 'cleanup');
  for (const table of [
    'leads',
    'lead_activities',
    'customers',
    'projects',
    'products',
    'measurements',
    'measurement_items',
    'attachments',
    'quotes',
    'quote_items',
    'payments',
  ])
    assert.equal(await count(table), 0, `${table} must be cleared`);
  assert.equal(await count('profiles'), 2);
  assert.equal((await one('select company_name from settings')).company_name, 'Original company');
  assert.ok((await count('counters')) > 0, 'Reference numbering is retained');
  // Storage is purged only after the database commit, against this exact manifest.
  await db.exec("delete from storage.objects where bucket_id='project-files'");
  await finish(clear.id);

  await db.exec("update settings set company_name='Changed after backup' where id=1");
  let restore = await svc(() => begin('restore', originalBackup.id, 'RESTORE ERP DATA'));
  restore = await svc(() => claim(restore.id));
  await readySafety(restore);
  const map = saved.files.map((f, i) => ({
    original: f.path,
    path: `__restore/${restore.id}/${i}.bin`,
  }));
  for (const f of map)
    await db.query("insert into storage.objects(bucket_id,name) values('project-files',$1)", [
      f.path,
    ]);
  await db.query('update data_operations set new_files=$1 where id=$2', [
    JSON.stringify(map),
    restore.id,
  ]);
  const doc = structuredClone(saved);
  doc.tables.attachments[0].path = map.find((f) => f.original === 'demo/photo.jpg').path;
  doc.tables.quotes[0].pdf_path = map.find((f) => f.original === 'demo/quote.pdf').path;
  doc.tables.quotes[0].share_url = 'https://new.example.test/restored.pdf';
  const invalid = structuredClone(doc);
  invalid.tables.measurement_items[0].qty = -1;
  await svc(() => assert.rejects(() => apply(restore, invalid), /check constraint/));
  assert.equal(await count('projects'), 0, 'A failed restore rolls back all inserts');
  assert.equal(
    (await one('select company_name from settings')).company_name,
    'Changed after backup',
    'A failed restore rolls back TRUNCATE and settings',
  );
  const triggers = await db.query(
    "select tgenabled from pg_trigger where not tgisinternal and tgrelid in (select c.oid from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public')",
  );
  assert.ok(
    triggers.rows.every((t) => t.tgenabled === 'O'),
    'Failed restore must not leave guards disabled',
  );
  const foreign = structuredClone(doc);
  foreign.source_project = 'other-project';
  await svc(() => assert.rejects(() => apply(restore, foreign), /does not match/));
  const incompatible = structuredClone(doc);
  incompatible.schema.leads[0].type = 'text';
  await svc(() => assert.rejects(() => apply(restore, incompatible), /does not match/));
  const noFile = structuredClone(doc);
  noFile.tables.attachments[0].path = 'not-staged.jpg';
  await svc(() => assert.rejects(() => apply(restore, noFile), /missing file references/));
  const wrongProject = structuredClone(doc);
  wrongProject.tables.quotes[0].project_id = '00000000-0000-0000-0000-000000009999';
  await svc(() => assert.rejects(() => apply(restore, wrongProject), /foreign key/));
  const restored = await svc(() => apply(restore, doc));
  assert.equal(restored.phase, 'cleanup');
  for (const table of [
    'leads',
    'lead_activities',
    'customers',
    'projects',
    'products',
    'measurements',
    'measurement_items',
    'attachments',
    'quotes',
    'quote_items',
    'payments',
  ])
    assert.equal(await count(table), saved.tables[table].length, `${table} must be restored`);
  assert.equal((await one('select status,approved_by from measurements')).status, 'final');
  assert.equal((await one('select status,approved_by from measurements')).approved_by, admin);
  assert.equal(Number((await one('select total from quotes')).total), 11800);
  assert.equal(
    (await one('select share_url from quotes')).share_url,
    'https://new.example.test/restored.pdf',
  );
  assert.equal(Number((await one('select amount from payments')).amount), 500);
  assert.equal((await one('select company_name from settings')).company_name, 'Original company');
  assert.equal(
    (await db.query('select role from profiles where id=$1', [admin])).rows[0].role,
    'admin',
  );
  assert.equal(
    (await svc(() => apply(restore, doc))).phase,
    'cleanup',
    'Lost response retry must not apply a second time',
  );
  await finish(restore.id);
  await as('authenticated', admin, () =>
    assert.rejects(() => db.query('delete from projects where id=$1', [p]), /quoted or confirmed/),
  );
  const busy = await svc(() => begin('backup'));
  await db.query("update data_operations set lease_until=now()-interval '1 minute' where id=$1", [
    busy.id,
  ]);
  await as('authenticated', admin, () =>
    db.exec("update settings set company_name='Unlocked' where id=1"),
  );
  assert.equal(
    (await svc(() => claim(busy.id))).phase,
    'failed',
    'Expired read-only backup must release normal writes',
  );
  await as('authenticated', admin, async () => {
    const rows = await db.query("select * from storage.objects where bucket_id='erp-backups'");
    assert.equal(
      rows.rows.length,
      0,
      'Even admins must use the guarded API for private backup files',
    );
  });
  await as('authenticated',staff,async()=>{
    await assert.rejects(()=>db.query("select sheet_leads_control('pause')"),/Only active admins/);
    await assert.rejects(()=>db.query("select sheet_leads_configure('abcdefghijklmnopqrst','abcdefghijklmnopqrst',0)"),/Only active admins/);
    await assert.rejects(()=>db.query("select sheet_leads_claim(gen_random_uuid())"),/permission denied/);
    await assert.rejects(()=>db.query('select * from erp_sheets.connection'),/permission denied/);
  });
  const syncState=async(action)=>(await db.query('select sheet_leads_control($1) as state',[action])).rows[0].state;
  await as('authenticated',admin,async()=>{
    const configured=(await db.query("select sheet_leads_configure('abcdefghijklmnopqrst','abcdefghijklmnopqrst',2) as state")).rows[0].state;
    assert.equal(configured.configured,true);
    assert.equal(configured.gid,2);
    assert.equal((await syncState('status')).enabled,false,'Clear and restore must pause imports');
    // Manual sync works even when automatic hourly sync is paused.
    assert.equal((await syncState('sync')).running,true);
    assert.equal((await syncState('pause')).running,false);
    assert.equal((await syncState('resume')).running,true);
  });
  const take=async()=>{
    const ticket=(await one('select ticket from erp_sheets.connection')).ticket;
    const job=(await db.query('select sheet_leads_claim($1) as job',[ticket])).rows[0].job;
    assert.equal((await db.query('select sheet_leads_claim($1) as job',[ticket])).rows[0].job,null);
    return job.run;
  };
  const enquiry={key:'l:001',name:'Demo enquiry',phone:'919000000008',location:'Demo city',segment:'commercial',notes:'Shutters: 4',created_at:'2026-01-01T12:00:00Z'};
  const batch=[enquiry,{...enquiry,key:'l:002',created_at:'2026-01-05T12:00:00Z'},{...enquiry,key:'l:003',phone:'919000000009'}];
  const saveSheet=async(run)=>(await db.query('select sheet_leads_finish($1,$2,$3,null) as result',[run,batch,[{line:8,reason:'Check phone number'}]])).rows[0].result;
  const firstRun=await take();
  const imported=await saveSheet(firstRun);
  assert.equal(imported.added,2);
  assert.equal(imported.duplicates,1);
  assert.equal(imported.activities,1);
  assert.equal(imported.invalid,1);
  assert.equal(await saveSheet(firstRun),null);
  await db.exec("update leads set status='contacted',notes='Staff edit' where phone='919000000008'; delete from leads where phone='919000000009';");
  await db.exec('select erp_sheets.dispatch()');
  const retry=await saveSheet(await take());
  assert.equal(retry.added,0);
  assert.equal(retry.existing,3);
  assert.equal((await one("select count(*)::int n from leads where phone='919000000009'")).n,0);
  assert.equal((await one("select notes from leads where phone='919000000008'")).notes,'Staff edit');
  await db.exec('select erp_sheets.dispatch()');
  const cancelled=await take();
  await as('authenticated',admin,()=>syncState('pause'));
  assert.equal(await saveSheet(cancelled),null);
  console.log('Passed Google Sheet checks: admin controls, single-use tickets, repeat enquiries, staff edits, deleted leads and maintenance pause.');
  console.log(
    'Passed ERP data checks: admin/service isolation, confirmation, maintenance lock, required file-complete safety backup, clear, atomic restore and rollback, preserved accounts/counters, reenabled guards and private backup storage.',
  );
} catch (error) {
  console.error(error.stack || error.message);
  if (error.where) console.error(error.where);
  process.exitCode = 1;
} finally {
  await db.close();
}
