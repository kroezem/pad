begin;

-- Messages live for 24 hours unless pinned. A pg_cron job calls the cleanup
-- Edge Function, which deletes expired files through the Storage API and then
-- the expired messages.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

alter table public.notes
  add column pinned boolean not null default false,
  add column expires_at timestamptz not null default now() + interval '24 hours';
create index notes_expiry on public.notes (expires_at) where not pinned;

-- Only content edits move a message to the bottom (and renew an unpinned
-- message's 24 hours); pinning leaves its place alone.
create or replace function pad_private.message_changed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.content is distinct from old.content then
    new.updated_at := now();
    new.sent_at := now();
    if not new.pinned then new.expires_at := now() + interval '24 hours'; end if;
  end if;
  return new;
end;
$$;

-- Everything sent before expiry existed is kept; unpin to let it expire.
update public.notes set pinned = true;

create function public.set_pinned(p_id uuid, p_pinned boolean) returns public.notes
language plpgsql security definer set search_path = '' as $$
declare u uuid := pad_private.require_session(); n public.notes;
begin
  update public.notes set pinned = coalesce(p_pinned, false),
    expires_at = case when coalesce(p_pinned, false) then expires_at else now() + interval '24 hours' end
    where id = p_id and user_id = u returning * into n;
  if n.id is null then raise exception 'Message not found' using errcode = 'P0002'; end if;
  return n;
end;
$$;

drop function public.feed_notes(timestamptz, integer);
create function public.feed_notes(p_before timestamptz default null, p_limit integer default 50)
returns table (id uuid, content text, created_at timestamptz, sent_at timestamptz, pinned boolean, expires_at timestamptz, attachments jsonb)
language plpgsql stable security invoker set search_path = '' as $$
declare u uuid := public.pad_require_session();
begin
  return query
  with live as (
    select n.* from public.notes n
    where n.user_id = u and (n.pinned or n.expires_at > now())
      and (p_before is null or n.sent_at < p_before)
  ), page as (
    select live.sent_at from live
    order by live.sent_at desc, live.id desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100)
  )
  select n.id, n.content, n.created_at, n.sent_at, n.pinned, n.expires_at,
    coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'storage_path', a.storage_path,
      'filename', a.filename, 'mime_type', a.mime_type, 'size_bytes', a.size_bytes,
      'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from public.attachments a where a.note_id = n.id and a.user_id = u), '[]'::jsonb)
  from live n
  where n.sent_at >= (select min(page.sent_at) from page)
  order by n.sent_at desc, n.id desc;
end;
$$;

-- Files to delete: those of messages expired by p_cutoff, plus uploads older
-- than a day that never got attached to a message (abandoned sends).
create function public.expired_files(p_cutoff timestamptz, p_limit integer default 1000)
returns table (path text)
language sql stable security definer set search_path = '' as $$
  (select a.storage_path from public.attachments a join public.notes n on n.id = a.note_id
    where not n.pinned and n.expires_at <= p_cutoff)
  union
  (select o.name from storage.objects o
    where o.bucket_id = 'pad' and o.created_at < now() - interval '1 day'
      and not exists (select 1 from public.attachments a where a.storage_path = o.name))
  limit least(greatest(coalesce(p_limit, 1000), 1), 5000);
$$;

create function public.delete_expired_notes(p_cutoff timestamptz) returns integer
language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  delete from public.notes where not pinned and expires_at <= p_cutoff;
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.set_pinned(uuid, boolean), public.feed_notes(timestamptz, integer),
  public.expired_files(timestamptz, integer), public.delete_expired_notes(timestamptz) from public, anon, authenticated;
grant execute on function public.set_pinned(uuid, boolean), public.feed_notes(timestamptz, integer) to authenticated;
grant execute on function public.expired_files(timestamptz, integer), public.delete_expired_notes(timestamptz) to service_role;

-- The project URL and the function's shared key live in Vault (see README), not in this file.
select cron.schedule('pad-cleanup', '*/10 * * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'pad_project_url') || '/functions/v1/cleanup',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cleanup-key', (select decrypted_secret from vault.decrypted_secrets where name = 'pad_cleanup_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000)
$job$);

commit;
