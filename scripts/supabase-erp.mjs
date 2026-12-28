import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const profile = join(root, 'supabase', 'chemmanoor-erp.yaml');
const cli = join(root, 'node_modules', 'supabase', 'dist', 'supabase.js');
const projectRef = 'daqwfqeucgxntkskopau';
const organization = 'npvxtkznctuofovcntin';
const args = process.argv.slice(2);

// These values apply to the child CLI only. Neither the global selected
// profile nor another project's keyring account is changed by ERP login.
const env = {
  ...process.env,
  SUPABASE_HOME: join(root, 'supabase', '.temp', 'cli-home'),
  SUPABASE_PROFILE: profile,
};
// A token exported for another repository must not override this profile.
delete env.SUPABASE_ACCESS_TOKEN;

if (!existsSync(cli)) {
  console.error('Supabase CLI is missing. Run npm ci in this project first.');
  process.exit(1);
}

// Keep calls through this wrapper on the ERP profile and workspace. It remains
// possible to run the ordinary CLI directly for other projects.
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--') break;
  if (/^--(?:profile|workdir)(?:=|$)/.test(arg)) {
    console.error('This command uses the fixed chemmanoor-erp profile and workspace.');
    process.exit(1);
  }
  if (arg === '--project-ref' || arg.startsWith('--project-ref=')) {
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[i + 1];
    if (value !== projectRef) {
      console.error(`This profile is for ERP project ${projectRef}.`);
      process.exit(1);
    }
  }
  if (arg.startsWith('--remote=') && arg.slice('--remote='.length) !== projectRef) {
    console.error(`Use --remote for the linked ERP project (${projectRef}).`);
    process.exit(1);
  }
}
if (args[0] === 'link') {
  const target = args[1];
  if (target && !target.startsWith('-') && target !== projectRef) {
    console.error(`This profile can only link ERP project ${projectRef}.`);
    process.exit(1);
  }
  if (
    !args.includes('--project-ref') &&
    !args.some((arg) => arg.startsWith('--project-ref=')) &&
    (!target || target.startsWith('-'))
  ) {
    args.push('--project-ref', projectRef);
  }
}

function run(command, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cli, '--profile', profile, '--workdir', root, ...command],
      {
        cwd: root,
        env,
        stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
        windowsHide: true,
      },
    );
    let output = '';
    if (capture)
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
      });
    const stop = () => child.kill('SIGINT');
    process.on('SIGINT', stop);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      process.off('SIGINT', stop);
      resolve({ code: code ?? (signal ? 1 : 0), output });
    });
  });
}

try {
  if (args[0] === 'verify') {
    const linked = readFileSync(join(root, 'supabase', '.temp', 'project-ref'), 'utf8').trim();
    if (linked !== projectRef)
      throw new Error(`Link the ERP project first with npm run supabase:link.`);
    const result = await run(['projects', 'list', '--output', 'json'], true);
    if (result.code !== 0) process.exit(result.code);
    const projects = JSON.parse(result.output);
    const project = projects.find((project) => (project.ref ?? project.id) === projectRef);
    if (!project || project.organization_id !== organization) {
      throw new Error(
        'The chemmanoor-erp login cannot access the expected ERP organization and project. Run npm run supabase:login with the ERP account.',
      );
    }
    const source = readFileSync(join(root, 'src', 'environments', 'environment.ts'), 'utf8');
    if (!source.includes(`https://${projectRef}.supabase.co`))
      throw new Error('The app URL does not match the ERP CLI project.');
    console.log(
      `Verified chemmanoor-erp: ${project.name} (${projectRef}), organization ${organization}.`,
    );
  } else {
    const result = await run(args.length ? args : ['--help']);
    process.exitCode = result.code;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Supabase connection check failed.');
  process.exitCode = 1;
}
