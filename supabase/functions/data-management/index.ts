import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { dataManagementHandler } from './handler.ts';
import { dataManagementServices } from './services.ts';
const url = Deno.env.get('SUPABASE_URL')!;
const options = { auth: { persistSession: false, autoRefreshToken: false } };
// The service key remains in the Edge runtime and is never sent to the browser.
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, options);
Deno.serve(
  dataManagementHandler(
    dataManagementServices(admin, {
      project: new URL(url).hostname.split('.')[0],
      async verifyPassword(email, password) {
        // A separate client prevents password verification from replacing the
        // privileged client's service authorization with a user's session.
        const verifier = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, options);
        const result = await verifier.auth.signInWithPassword({ email, password });
        if (!result.error) await verifier.auth.signOut({ scope: 'local' });
        return !result.error;
      },
    }),
    Deno.env.get('APP_ORIGIN') || 'https://erp.chemmanoormetals.com',
  ),
);
