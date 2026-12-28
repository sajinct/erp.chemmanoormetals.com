import {createClient} from 'npm:@supabase/supabase-js@2.119.0';
import {readSheet} from './sheet.ts';

const client=createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  {auth:{persistSession:false,autoRefreshToken:false}});

Deno.serve(async request=>{
  if(request.method!=='POST') return new Response(null,{status:405});
  if(!request.body) return new Response(null,{status:400});
  const reader=request.body.getReader();
  const decoder=new TextDecoder();
  let size=0, text='';
  for(;;) {
    const {done,value}=await reader.read();
    if(done) break;
    size+=value.byteLength;
    if(size>256) {await reader.cancel(); return new Response(null,{status:400});}
    text+=decoder.decode(value,{stream:true});
  }
  text+=decoder.decode();
  if(!text) return new Response(null,{status:400});
  let ticket:unknown;
  try {ticket=JSON.parse(text).ticket;}
  catch {return new Response(null,{status:400});}
  if(typeof ticket!=='string'||!/^[a-f0-9-]{36}$/i.test(ticket)) return new Response(null,{status:401});
  const {data:job,error}=await client.rpc('sheet_leads_claim',{p_ticket:ticket});
  if(error) return new Response(null,{status:503});
  if(!job) return new Response(null,{status:401});
  const finish=(rows:unknown[],issues:unknown[],message:string|null)=>client.rpc('sheet_leads_finish',
    {p_run:job.run,p_rows:rows,p_issues:issues,p_error:message});
  let parsed;
  try {
    parsed=await readSheet(job.sheet,job.gid);
  } catch(error) {
    const message=error instanceof Error && /^(Google could|The sheet|Sheet |No readable)/.test(error.message)
      ? error.message : 'Google Sheets could not be reached. The next check will retry.';
    await finish([],[],message);
    return new Response(null,{status:502});
  }
  const result=await finish(parsed.leads,parsed.issues,null);
  if(result.error) {
    console.error('Lead sync transaction failed',result.error.code);
    await finish([],[],'Import could not be saved. Check database availability and retry.');
    return new Response(null,{status:503});
  }
  return Response.json({result:result.data});
});
