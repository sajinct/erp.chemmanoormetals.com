import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Disposable PostgreSQL; no live project data or credentials.
const db = new PGlite();
try {
  await db.exec(`
    create role authenticated; create role anon;
    create schema auth;
    create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to authenticated;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  `);
  for (const file of [
    '20261116000001_schema.sql',
    '20261116000002_rules.sql',
    '20261210000001_draft_project_deletion.sql',
    '20270101000001_measurement_units.sql',
  ]) {
    await db.exec(
      await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8'),
    );
  }
  const admin = '00000000-0000-0000-0000-000000000001';
  const staff = '00000000-0000-0000-0000-000000000002';
  await db.query('insert into auth.users(id,email) values ($1,$2),($3,$4)', [
    admin,
    'admin@example.test',
    staff,
    'staff@example.test',
  ]);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
  const customer = (
    await db.query(
      "insert into customers(name,phone) values ('Keep customer','919000000000') returning id",
    )
  ).rows[0].id;
  const lead = (
    await db.query("insert into leads(name,phone) values ('Keep lead','919000000000') returning id")
  ).rows[0].id;
  await db.query("insert into lead_activities(lead_id,text) values ($1,'Keep call history')", [
    lead,
  ]);
  const project = async () =>
    (
      await db.query('insert into projects(customer_id,lead_id) values ($1,$2) returning id', [
        customer,
        lead,
      ])
    ).rows[0].id;
  const measurement = async (id) =>
    (await db.query('insert into measurements(project_id) values ($1) returning id', [id])).rows[0]
      .id;
  const reason = async (id) =>
    (await db.query('select project_delete_block_reason($1) as reason', [id])).rows[0].reason;
  const blocked = async (id, message) => {
    await db.exec('set role authenticated');
    assert.match(await reason(id), message);
    await assert.rejects(() => db.query('delete from projects where id=$1', [id]), message);
    await db.exec('reset role');
    assert.equal(
      (await db.query('select count(*)::int as n from projects where id=$1', [id])).rows[0].n,
      1,
    );
  };

  await db.exec('begin');
  const site = await project();
  const revision = await measurement(site);
  await db.exec(`
    grant select, insert, update, delete on measurements, measurement_items to authenticated;
    set local role authenticated;
  `);
  const save = (heightUnit) => db.query(
    "select save_measurement($1,current_date,'m',null,$2::jsonb,'submitted')",
    [revision, JSON.stringify([{ width: 4, width_unit: 'm', height: 8, height_unit: heightUnit, qty: 1, sort: 0 }])],
  );
  await save('ft');
  await db.exec('reset role; savepoint before_invalid_save');
  await assert.rejects(save('invalid'), /height_unit_check/);
  await db.exec('rollback to before_invalid_save');
  const copy = (await db.query('select new_revision($1,$2) as id', [site, revision])).rows[0].id;
  for (const id of [revision, copy]) {
    const result = await db.query(
      'select width_unit, height_unit, width::float, height::float from measurement_items where measurement_id=$1',
      [id],
    );
    assert.deepEqual(result.rows, [{ width_unit: 'm', height_unit: 'ft', width: 4, height: 8 }]);
  }

  await db.exec('rollback');

  const draft = await project();
  const m = await measurement(draft);
  await db.query('insert into measurement_items(measurement_id,width,height) values ($1,10,10)', [
    m,
  ]);
  // Quotes can be drafted from a final revision, then that revision reopened.
  await db.query("update measurements set status='final' where id=$1", [m]);
  const q = (
    await db.query('insert into quotes(project_id,measurement_id) values ($1,$2) returning id', [
      draft,
      m,
    ])
  ).rows[0].id;
  await db.query("insert into quote_items(quote_id,description) values ($1,'Draft line')", [q]);
  await db.query("update measurements set status='draft' where id=$1", [m]);
  assert.equal(await reason(draft), null);

  for (const role of ['sales', 'measurement', 'approver', 'accounts', 'admin']) {
    await db.query('update profiles set role=$1,active=$2 where id=$3', [
      role,
      role !== 'admin',
      staff,
    ]);
    await db.exec('set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [staff]);
    await assert.rejects(() => reason(draft), /Only an active admin/);
    assert.equal(
      (await db.query('delete from projects where id=$1 returning id', [draft])).rows.length,
      0,
    );
    await db.exec('reset role');
  }
  await db.exec('set role anon');
  await assert.rejects(() => reason(draft), /permission denied/);
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
  await db.exec('set role authenticated');
  assert.equal(
    (await db.query('delete from projects where id=$1 returning id', [draft])).rows.length,
    1,
  );
  await db.exec('reset role');
  for (const table of ['measurements', 'measurement_items', 'quotes', 'quote_items']) {
    assert.equal(
      (await db.query(`select count(*)::int as n from ${table}`)).rows[0].n,
      0,
      `${table} drafts must be removed`,
    );
  }

  const approved = await project();
  const approvedM = await measurement(approved);
  await db.query("update measurements set status='final' where id=$1", [approvedM]);
  await blocked(approved, /submitted or approved measurements/);
  const submitted = await project();
  const submittedM = await measurement(submitted);
  await db.query("update measurements set status='submitted' where id=$1", [submittedM]);
  await blocked(submitted, /submitted or approved measurements/);
  const paid = await project();
  await db.query("insert into payments(project_id,kind,amount) values ($1,'part',100)", [paid]);
  await blocked(paid, /payment history/);
  const confirmed = await project();
  await db.query('update projects set customer_confirmed_at=now() where id=$1', [confirmed]);
  await blocked(confirmed, /quoted or confirmed/);
  for (const status of ['quoted', 'confirmed']) {
    const id = await project();
    await db.query('update projects set status=$1 where id=$2', [status, id]);
    await blocked(id, /quoted or confirmed/);
  }
  const issued = await project();
  const issuedM = await measurement(issued);
  await db.query("update measurements set status='final' where id=$1", [issuedM]);
  const issuedQ = (
    await db.query('insert into quotes(project_id,measurement_id) values ($1,$2) returning id', [
      issued,
      issuedM,
    ])
  ).rows[0].id;
  await db.query("update quotes set status='sent' where id=$1", [issuedQ]);
  await db.query("update measurements set status='draft' where id=$1", [issuedM]);
  await db.query("update projects set status='cancelled' where id=$1", [issued]);
  await blocked(issued, /issued quotations/);
  await db.query("update quotes set status='draft',pdf_path='demo/quote.pdf' where id=$1", [
    issuedQ,
  ]);
  await blocked(issued, /issued quotations/);

  const uploaded = await project();
  await db.query(
    "insert into attachments(project_id,path,name) values ($1,'demo/photo.jpg','Photo')",
    [uploaded],
  );
  await db.exec(
    "insert into storage.objects(bucket_id,name) values ('project-files','demo/photo.jpg')",
  );
  await blocked(uploaded, /Remove the uploaded files/);
  assert.equal((await db.query('select count(*)::int as n from attachments')).rows[0].n, 1);
  assert.equal((await db.query('select count(*)::int as n from storage.objects')).rows[0].n, 1);
  // Deletion rechecks after a successful earlier UI eligibility check.
  const changed = await project();
  assert.equal(await reason(changed), null);
  await db.query("insert into payments(project_id,kind,amount) values ($1,'part',50)", [changed]);
  await blocked(changed, /payment history/);
  const cancelledDraft = await project();
  await db.query("update projects set status='cancelled' where id=$1", [cancelledDraft]);
  await db.exec('set role authenticated');
  assert.equal(
    (await db.query('delete from projects where id=$1 returning id', [cancelledDraft])).rows.length,
    1,
  );
  await db.exec('reset role');
  for (const table of ['customers', 'leads', 'lead_activities']) {
    assert.equal(
      (await db.query(`select count(*)::int as n from ${table}`)).rows[0].n,
      1,
      `${table} must be preserved`,
    );
  }
  console.log(
    'Passed project deletion checks: admin-only access, atomic draft cleanup, approved/issued/payment/file protection, rechecked eligibility, and preserved customer/lead history.',
  );
} finally {
  await db.close();
}
