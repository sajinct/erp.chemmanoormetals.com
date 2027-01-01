import { csvRows, parseSheet, readSheet } from '../../../supabase/functions/sheet-leads/sheet';
import { parseSheetInput } from './sheet-leads';
import {vi} from 'vitest';

const header='created_time,which_category_of_building_you_have?,number_of_shutters?,width_and_height_of_shutters,full name,phone,city,lead_status,id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,form_name,is_organic,platform';
const short='2026-05-19T18:34:40+05:30,commercial_,3+,8 m,Demo customer,p:9000000000,Kochi,CREATED';
const full='l:12345678901234567,2026-08-18T09:31:34-05:00,ag:1,Ad,as:2,Ad set,c:3,CREATED,Campaign,f:4,Form,false,ig,residential_,4,"8 ft, 9 ft",Demo customer,p:+919000000000,Kozhikode';

describe('Google Sheet lead mapping',()=>{
  it('maps the business form and uses WhatsApp only for an empty phone',()=>{
    const columns='id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,form_name,is_organic,platform,which_category_of_building_you_have?,when_do_you_plan_to_install/source_shutter__automation?,what_best_describes_your_business?,number_of_shutters?,width_and_height_of_shutters,whatsapp_number,full name,city,phone_number,lead_status';
    const row='l:42,2026-08-18T09:31:34-05:00,ag:1,Ad,as:2,Set,c:3,Campaign,f:4,Form,false,ig,commercial_,Soon,Shop,2,8 ft,9000000001,Demo customer,Kochi,p:+919000000000,CREATED';
    const result=parseSheet([columns,row,row.replace('l:42','l:43').replace('+919000000000',''),
      row.replace('Demo customer','<test lead: dummy>')].join('\n'));
    expect(result.issues).toEqual([{line:4,reason:'Meta test lead'}]);
    expect(result.leads).toHaveLength(2);
    expect(result.leads[0]).toMatchObject({key:'l:42',name:'Demo customer',phone:'919000000000',location:'Kochi'});
    expect(result.leads[1].phone).toBe('919000000001');
    for(const note of ['Campaign: Campaign','Form: Form','Platform: ig','Installation timeline: Soon','Business: Shop','Shutters: 2'])
      expect(result.leads[0].notes).toContain(note);
  });
  it('recognises both actual layouts under the same header and keeps the newest first',()=>{
    const result=parseSheet([header,short,'',full].join('\r\n'));
    expect(result.issues).toEqual([]);
    expect(result.leads).toHaveLength(2);
    expect(result.leads[0]).toMatchObject({key:'l:12345678901234567',phone:'919000000000',segment:'residential',location:'Kozhikode',created_at:'2026-08-18T14:31:34.000Z'});
    expect(result.leads[0].notes).toContain('Shutters: 4\nWidth and height: 8 ft, 9 ft\n\nSheet status: CREATED');
    expect(result.leads[0].notes).toContain('Campaign: Campaign');
    expect(result.leads[1]).toMatchObject({phone:'919000000000',segment:'commercial',location:'Kochi'});
    expect(result.leads[1].notes).toContain('Shutters: 3+');
    expect(result.leads[1].key).toBe(parseSheet([header,short].join('\n')).leads[0].key);
  });
  it('handles quotes and multiline answers and flags bad phones by sheet row',()=>{
    const result=parseSheet([header,short.replace('8 m','"8 m\nby ""4"""'),short.replace('9000000000','91900000000000000')].join('\n'));
    expect(result.leads[0].notes).toContain('8 m\nby "4"');
    expect(result.issues).toEqual([{line:3,reason:'Check phone number'}]);
    expect(csvRows('a,"b,c",d')[0].cells).toEqual(['a','b,c','d']);
  });
  it('rejects layout changes, truncated CSV and a Google sign-in page',async()=>{
    expect(()=>parseSheet('phone,name\n1,demo')).toThrow('headers');
    expect(()=>parseSheet(header+'\n"unfinished')).toThrow('unfinished');
    await expect(readSheet('abcdefghijklmnopqrst',0,vi.fn(async()=>new Response('<html>Sign in</html>')))).rejects.toThrow('sharing');
  });
  it('extracts sheet ID and tab gid from URLs and raw IDs',()=>{
    expect(parseSheetInput('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=42')).toEqual({sheetId:'1AbCdEfGhIjKlMnOpQrStUvWxYz',gid:42});
    expect(parseSheetInput('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?gid=7&usp=sharing')).toEqual({sheetId:'1AbCdEfGhIjKlMnOpQrStUvWxYz',gid:7});
    expect(parseSheetInput('1AbCdEfGhIjKlMnOpQrStUvWxYz',3)).toEqual({sheetId:'1AbCdEfGhIjKlMnOpQrStUvWxYz',gid:3});
    expect(parseSheetInput('not-a-valid-sheet')).toBeNull();
  });
});
