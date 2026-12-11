update storage.buckets
set allowed_mime_types = array(
  select distinct mime
  from unnest(coalesce(allowed_mime_types, array[]::text[]) || array['image/webp']::text[]) as allowed(mime)
  order by mime
)
where id = 'study-documents';
