import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Disposable PostgreSQL: test the actual RLS policies and foreign keys.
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
  for (const file of ['20261116000001_schema.sql', '20261116000002_rules.sql']) {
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
  const lead = (
    await db.query("insert into leads(name,phone) values ('Delete me','919000000000') returning id")
  ).rows[0].id;
  const other = (
    await db.query("insert into leads(name,phone) values ('Keep me','919000000001') returning id")
  ).rows[0].id;
  await db.query(
    "insert into lead_activities(lead_id,text) values ($1,'Call history'),($2,'Other history')",
    [lead, other],
  );
  const customer = (
    await db.query(
      "insert into customers(name,phone) values ('Customer','919000000000') returning id",
    )
  ).rows[0].id;
  const project = (
    await db.query('insert into projects(lead_id,customer_id) values ($1,$2) returning id', [
      lead,
      customer,
    ])
  ).rows[0].id;
  const measurement = (
    await db.query('insert into measurements(project_id) values ($1) returning id', [project])
  ).rows[0].id;
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
  await db.query("update measurements set status='final' where id=$1", [measurement]);
  await db.query('insert into quotes(project_id,measurement_id) values ($1,$2)', [
    project,
    measurement,
  ]);
  await db.query(
    "insert into attachments(project_id,path,name) values ($1,'demo/photo.jpg','Photo')",
    [project],
  );
  await db.query('insert into payments(project_id,amount) values ($1,100)', [project]);
  await db.exec(
    "insert into storage.objects(bucket_id,name) values ('project-files','demo/photo.jpg')",
  );

  for (const role of ['sales', 'measurement', 'approver', 'accounts', 'admin']) {
    // An inactive admin is denied as well as all active non-admin roles.
    await db.query('update profiles set role=$1,active=$2 where id=$3', [
      role,
      role !== 'admin',
      staff,
    ]);
    await db.exec('set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [staff]);
    const result = await db.query('delete from leads where id=$1 returning id', [lead]);
    assert.equal(result.rows.length, 0, `${role} must not delete this lead`);
    await db.exec('reset role');
    assert.equal(
      (await db.query('select count(*)::int as n from lead_activities where lead_id=$1', [lead]))
        .rows[0].n,
      1,
    );
  }
  await db.exec('set role authenticated');
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
  assert.equal(
    (await db.query('delete from leads where id=$1 returning id', [lead])).rows.length,
    1,
  );
  await db.exec('reset role');
  assert.equal(
    (await db.query('select count(*)::int as n from leads where id=$1', [lead])).rows[0].n,
    0,
  );
  assert.equal(
    (await db.query('select count(*)::int as n from lead_activities where lead_id=$1', [lead]))
      .rows[0].n,
    0,
  );
  assert.equal(
    (await db.query('select count(*)::int as n from leads where id=$1', [other])).rows[0].n,
    1,
  );
  assert.equal(
    (await db.query('select count(*)::int as n from lead_activities where lead_id=$1', [other]))
      .rows[0].n,
    1,
  );
  assert.deepEqual(
    (await db.query('select lead_id,customer_id from projects where id=$1', [project])).rows[0],
    { lead_id: null, customer_id: customer },
  );
  for (const table of [
    'customers',
    'measurements',
    'quotes',
    'attachments',
    'payments',
    'storage.objects',
  ]) {
    assert.equal(
      (await db.query(`select count(*)::int as n from ${table}`)).rows[0].n,
      1,
      `${table} must be preserved`,
    );
  }
  console.log(
    'Passed lead deletion checks: admin-only RLS, inactive admin denied, follow-up cleanup, unrelated leads and all project records/files preserved.',
  );
} finally {
  await db.close();
}
