alter table public.leads
  drop constraint leads_source_check,
  add constraint leads_source_check check (source in (
    'social_media', 'google_sheet', 'referral', 'website', 'walk_in', 'other',
    'sruthi', 'sfk', 'kirthana', 'athira', 'vibitha', 'company', 'popup'
  ));
