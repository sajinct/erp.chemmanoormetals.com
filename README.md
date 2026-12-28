# Chemmanoor Metals ERP

Phase 1: leads, customers, measurements with revisions, quotations and payment tracking.
Angular front end; hosted Supabase (Postgres, Auth, Storage) back end. No local database is needed.

## Set up

1. This checkout targets ERP project `daqwfqeucgxntkskopau` in organization `npvxtkznctuofovcntin`.
2. Apply the database schema, either way:
   - CLI: `npm run supabase:login`, `npm run supabase:link`, `npm run supabase -- db push --remote`
   - or apply all files in `supabase/migrations/` through the dashboard's SQL editor, in filename order.
3. Put the project URL and anon (publishable) key in `src/environments/environment.ts`.
4. `npm install`, then `npm start` and open http://localhost:4200.

The first person to use "Request access" on the sign-in page becomes the admin.
Everyone after that is inactive until an admin activates them in **Users & roles** and picks a role.
If the project has "Confirm email" switched on (Authentication > Sign In / Providers), new
users must click the emailed link before they can sign in.

## ERP Supabase CLI profile

Use the project commands below instead of the global CLI login:

```bash
npm run supabase:login                    # sign in with the ERP account
npm run supabase:link                     # link only the ERP project
npm run supabase:verify                   # verify account, organization, project and app URL
npm run supabase -- migration list --remote
npm run supabase -- db push --remote --dry-run --skip-vault
```

`supabase/chemmanoor-erp.yaml` defines the `chemmanoor-erp` profile and public
Supabase endpoints. Credentials use that profile's separate OS keyring entry.
The wrapper sets `SUPABASE_HOME` only for its child process, to the ignored
`supabase/.temp/cli-home/` directory. This also isolates the selected-profile
file and any credential-file fallback from other projects. The global profile
(such as `macyans`) is left unchanged. An inherited `SUPABASE_ACCESS_TOKEN` is
ignored so another repository's token cannot override this profile. Do not commit `.temp` or copy credentials
into the YAML file or the app's environment file.

## User management

Admins open **Users & roles** in the sidebar (or **Manage users** in Settings). They can create
staff accounts, edit names and phone numbers, assign any of the five roles, and activate/deactivate
access. The page includes search, role/status filters, pagination and a role guide. Accounts are
deactivated rather than deleted so project history remains intact. Email addresses are fixed after creation.

New admin-created accounts use an initial password of at least 12 characters and are email-confirmed
by the admin API. The form can generate a secure password; share it with the staff member separately.
Creating an account does not send an invitation email and does not replace the admin's own session.

Deploy the backend before using account creation:

```bash
npm run supabase -- db push --remote
npm run supabase -- functions deploy manage-users --use-api --yes
```

The Edge Function validates the caller's bearer token with Supabase Auth, then requires a current,
active admin profile. Its service-role key is supplied by the Supabase runtime and never shipped
to the browser. `verify_jwt = false` disables only the gateway's legacy JWT check; token validation
is performed inside the function, including support for asymmetric signing keys.
The function accepts the production app origin and localhost development origins. Set the function's
`APP_ORIGIN` environment variable if the app moves to another domain.

User creation and its initial role/status are one Auth/database transaction using trusted app metadata.
Public sign-up metadata cannot assign privileges. The API and database protect an admin's own access;
the database also prevents removing the last active admin. Deactivation takes effect immediately in
database access policies, even for existing sessions; staff can refresh to update their visible menus.

## Data & backups

Admins open **Settings → Data & backups** to create a backup, download its ZIP,
import a previously downloaded ZIP, restore a backup or clear ERP data.

Backups include all application business tables, catalogue, company settings and
every object in `project-files`, including photos and quotation PDFs. Backup
documents and file copies are stored in the private `erp-backups` Storage bucket;
the database stores manifests and operation metadata only. ZIP archives include
SHA-256 file checksums and are checked for missing, duplicate, oversized and
unexpected entries on import. ZIP download/import supports up to 500 MB of files,
50 MB per file, 10,000 files and a 25 MB JSON snapshot. Restore is for the same
Supabase project and schema, with the original staff IDs still present.

**Clear** removes leads, activities, customers, projects, measurements, quotes,
payments, catalogue and project files, including approved work. Accounts, roles,
company settings, numbering counters and backups remain. **Restore** replaces
business records, catalogue, settings and files; it preserves accounts and roles
and never decreases numbering counters. Auth users, passwords and sessions are
not exported or restored. This is an application backup, not an Auth or full
Supabase project disaster-recovery export.

Clear and restore require the current admin password and the exact typed phrase.
A complete safety backup is created first. Business writes and project-file
changes are paused while the operation runs. Database replacement is one
transaction; constraints reject invalid backups and roll back the entire change.
Restore files are staged under unique paths before that transaction. Quotation
short codes are kept and PDF links are refreshed. Old files are cleaned up only
after commit. Interrupted work can be resumed on the same page by an active admin.
Read-only backup locks expire after ten minutes without progress; an interrupted
apply/cleanup remains locked until an admin resumes it. Backups are kept until
removed separately through Supabase administration; clear never deletes them.

Deploy the migration and authenticated Edge Function before releasing v1.4.0:

```bash
npm run supabase -- db push --remote --skip-vault
npm run supabase -- functions deploy data-management --use-api --yes
npm run test:data-management
```

No live records are needed for the automated checks. Database tests use PGlite;
Storage/API interruption tests use in-memory fixtures.

## Roles

| Role        | Can do                                                                       |
| ----------- | ---------------------------------------------------------------------------- |
| Admin       | Everything, including settings and users                                     |
| Approver    | Sales work, plus approving a measurement revision as final and editing rates |
| Sales       | Leads, projects, measurements, quotes                                        |
| Measurement | Leads, projects, measurements                                                |
| Accounts    | Record payments                                                              |

## Checks

Quotation pricing uses cost build-up: the audited perforated-shutter workbook model or manual
cost categories for other products. The customer proposal has editable commercial, technical and
payment sections. See [quotation costing](docs/quotation-costing.md) for the formula audit,
price reconciliation and workflow. Apply the quotation migration with `npm run supabase -- db push --remote`
before deploying v1.3.0. It adds the snapshot columns and transactional save RPC.

Run `npm run test:quote-costing` for database totals, transaction rollback and quotation access checks.

Admins can delete a draft project from its details page. Submitted/final measurements,
issued quotations, confirmed work and payments prevent deletion; cancel those projects
to retain their history. Remove draft uploads through **Files** before deleting a project.
Deletion removes draft measurements and quotations and keeps the customer and lead history.
Apply `20261210000001_draft_project_deletion.sql` with `npm run supabase -- db push --remote`
before deploying v1.3.5. Its database trigger enforces these rules for direct API deletes too.

```bash
npm test -- --watch=false     # unit tests: quote maths, message links, Excel validation, PDF
npm run test:user-access     # disposable in-memory PostgreSQL tests; never uses the live database
npm run test:project-access  # draft deletion, access control and project history protection
npm run build
npm run check:pwa             # verify the built PWA, release version, icons and cached asset hashes
```

`supabase/tests/` holds two database checks that need a throwaway local stack
(`npx supabase start`, Docker). Do not point them at the live project: `e2e.mjs` creates
test users and records.

## Deploy

The app version is kept in `package.json` and shown in the workspace,
sign-in page and app menu. Use `npm version patch --no-git-tag-version` (or `minor` / `major`)
for a release, then commit and push the updated package files with the changes.
`npm run build` stamps the generated service-worker manifest with the same version and CI commit.

Users can choose Device theme, Light or Dark from the appearance button. Their choice is saved
on that device. The install menu offers the browser's native PWA prompt when supported, with
manual instructions for Safari and other browsers. Installation needs HTTPS or localhost.

Production builds include Angular's service worker. It checks for a new release after startup,
when returning to the app or reconnecting, and hourly while open. Users can also choose
**Check for updates**. A downloaded release offers **Update now** or **Later**; save any edits
before updating. Only static app assets are cached; Supabase records, authentication requests
and customer documents are not added to service-worker caches. ERP reads and writes need a connection.

For local PWA verification, build with `npm run build`, then serve `dist/chemmanoor-erp/browser`
over localhost with a static server. `npm start` intentionally disables the service worker.

Every push to `main` runs the tests, builds, and publishes to GitHub Pages at
https://erp.chemmanoormetals.com (see `.github/workflows/deploy.yml`). The domain needs a
DNS record: `CNAME erp -> sajinct.github.io`.

Database changes are separate: add a file to `supabase/migrations/` and run
`npm run supabase -- db push --remote`.

## Layout

- `supabase/migrations/` schema, business rules and access policies, seed data
- `supabase/functions/manage-users/` authenticated admin-only account creation and user updates
- `src/app/core/` Supabase client, sign-in and roles, data types
- `src/app/shared/` message links, quote maths, Excel, PDF, file attachments
- `src/app/features/` one folder per screen
