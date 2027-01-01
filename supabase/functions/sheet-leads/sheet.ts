/** This worksheet contains both compact enquiry rows and full Meta exports.
 * Reject unknown layouts instead of treating campaign names as phone numbers. */
export interface SheetLead {
  key: string;
  name: string;
  phone: string;
  location: string | null;
  segment: 'residential' | 'commercial' | 'industrial';
  notes: string;
  created_at: string;
}

export function csvRows(input: string): { line: number; cells: string[] }[] {
  const rows: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let quoted = false;
  let field = '';
  let row = 1;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"') {
      if (quoted && input[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === ',' || c === '\n' || c === '\r')) {
      cells.push(field.trim());
      field = '';
      if (c === ',') continue;
      if (c === '\r' && input[i + 1] === '\n') i++;
      rows.push({line:row++, cells});
      cells = [];
    } else {
      field += c;
    }
  }
  if (quoted) throw new Error('The sheet contains an unfinished quoted field.');
  if (field || cells.length) rows.push({line:row, cells:[...cells,field.trim()]});
  return rows;
}

export function parseSheet(csv: string) {
  const rows = csvRows(csv.replace(/^\uFEFF/, ''));
  const headers = rows.shift()?.cells.map(v => v.toLowerCase().replace(/[^a-z0-9]/g, '')) ?? [];
  const expected = ['createdtime','whichcategoryofbuildingyouhave','numberofshutters',
    'widthandheightofshutters','fullname','phone','city','leadstatus'];
  const metaHeaders = ['id','createdtime','adid','adname','adsetid','adsetname','campaignid',
    'campaignname','formid','formname','isorganic','platform',...expected.slice(1,7),'leadstatus'];
  const compact = expected.every((v,i)=>headers[i]===v);
  const meta = metaHeaders.every((v,i)=>headers[i]===v);
  const businessHeaders = [...metaHeaders.slice(0,13), 'whendoyouplantoinstallsourceshutterautomation',
    'whatbestdescribesyourbusiness', 'numberofshutters', 'widthandheightofshutters',
    'whatsappnumber', 'fullname', 'city', 'phonenumber', 'leadstatus'];
  const business = businessHeaders.every((v,i)=>headers[i]===v);
  if (!compact && !meta && !business) throw new Error('Sheet headers changed. Check the name, phone and enquiry columns.');
  const leads: SheetLead[] = [];
  const issues: {line:number;reason:string}[] = [];
  for (const {line,cells:r} of rows) {
    if (!r.some(Boolean)) continue;
    const reject = (reason:string) => issues.push({line,reason});
    const full = business || /^l:\d+$/i.test(r[0]) || (meta && !!r[17]);
    // Meta can export an empty phone field as just "p:".
    const contact = business && !r[20]?.replace(/^p:/i,'').trim() ? r[17] : business ? r[20] : r[17];
    if (business && /^<test lead:/i.test(r[18])) {
      reject('Meta test lead'); continue;
    }
    if (full && (!/^l:\d+$/i.test(r[0]) || !/^p:/i.test(contact || '') && !/^\+?[\d ()-]+$/.test(contact || ''))) {
      reject('Check Meta ID and phone columns'); continue;
    }
    const [date,category,quantity,dimensions,name,raw,location,status] = business
      ? [r[1],r[12],r[15],r[16],r[18],contact,r[19],r[21]]
      : full
      ? [r[1],...r.slice(13,19),r[7]] : r.slice(0,8);
    if (!name || name.length > 250 || /not have enough permission|don't have enough permission/i.test(name)) {
      reject('Check customer name'); continue;
    }
    const phoneText=(raw||'').replace(/^p:/i,'').trim();
    let phone=phoneText.replace(/\D/g,'');
    if (phone.length===11 && phone.startsWith('0')) phone=phone.slice(1);
    if (phone.length===10) phone='91'+phone;
    if (!/^\+?[\d ()-]+$/.test(phoneText) || !/^[1-9]\d{9,14}$/.test(phone)) {
      reject('Check phone number'); continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(date) || !Number.isFinite(Date.parse(date))) {
      reject('Check enquiry date and time'); continue;
    }
    const segment=category?.toLowerCase().replace(/[_\s]+$/g,'');
    if(segment!=='commercial'&&segment!=='residential'&&segment!=='industrial') {
      reject('Check building category'); continue;
    }
    const created_at=new Date(date).toISOString();
    const enquiry = [
      ['Shutters',quantity],['Width and height',dimensions],
      ['Installation timeline',business?r[13]:''],['Business',business?r[14]:''],
      ['WhatsApp',business?r[17]:''],
    ];
    const tracking = [
      ['Sheet status',status],
      ['Platform',full?r[business?11:12]:''],['Campaign',full?r[business?7:8]:''],
      ['Ad',full?r[3]:''],['Form',full?r[business?9:10]:''],['Meta lead ID',full?r[0]:''],
    ];
    const notes = [enquiry, tracking].map(fields => fields
      .filter(([,value]) => value && !/enough permission/i.test(value))
      .map(([label,value]) => label + ': ' + value)
      .join('\n')
    ).filter(Boolean).join('\n\n');
    leads.push({name, phone, location:location||null, segment, created_at,
      key:full?r[0].toLowerCase():`legacy:${created_at}:${phone}`,
      notes});
  }
  if(!leads.length && issues.length) throw new Error('No readable lead rows. Check the sheet layout.');
  // Full rescans also pick up late rows and corrections to previously invalid rows.
  leads.sort((a,b)=>b.created_at.localeCompare(a.created_at));
  return {leads,issues};
}

export async function readSheet(id:string, gid:number, request:typeof fetch=fetch) {
  if(!/^[\w-]{20,100}$/.test(id)||!Number.isSafeInteger(gid)||gid<0) throw new Error('Invalid worksheet configuration.');
  const url=`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
  const response=await request(url,{signal:AbortSignal.timeout(25000),cache:'no-store'});
  if(!response.ok || !response.headers.get('content-type')?.includes('text/csv') || !response.body)
    throw new Error('Google could not export the sheet. Check its sharing permissions and tab.');
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let size=0, csv='';
  for (;;) {
    const {done,value}=await reader.read();
    if(done) break;
    size+=value.length;
    if(size>10000000) {await reader.cancel();throw new Error('Sheet exceeds 10 MB. Archive older rows.');}
    csv+=decoder.decode(value,{stream:true});
  }
  return parseSheet(csv+decoder.decode());
}
