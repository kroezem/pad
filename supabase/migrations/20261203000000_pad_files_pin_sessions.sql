begin;

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Sessions: every read and write requires the caller's auth session to still
-- exist, so "Sign out everywhere" takes effect immediately instead of when the
-- already-issued access tokens expire.
-- ---------------------------------------------------------------------------
create function public.pad_session_active() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.sessions s
    where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
      and s.user_id = auth.uid()
      and (s.not_after is null or s.not_after > now())
  );
$$;

create function pad_private.require_session() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  if not public.pad_session_active() then
    raise exception 'pad: session revoked' using errcode = '42501';
  end if;
  return auth.uid();
end;
$$;
-- SQL functions below call this through a public wrapper (pad_private is not usable by clients).
create function public.pad_require_session() returns uuid
language sql stable security definer set search_path = '' as $$
  select pad_private.require_session();
$$;

drop policy notes_select on public.notes;
drop policy notes_insert on public.notes;
drop policy notes_update on public.notes;
drop policy notes_delete on public.notes;
drop policy attachments_owner on public.attachments;
drop policy api_keys_owner on public.api_keys;
create policy notes_select on public.notes for select to authenticated
  using (user_id = (select auth.uid()) and (select public.pad_session_active()));
create policy notes_insert on public.notes for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.pad_session_active()));
create policy notes_update on public.notes for update to authenticated
  using (user_id = (select auth.uid()) and (select public.pad_session_active()))
  with check (user_id = (select auth.uid()) and (select public.pad_session_active()));
create policy notes_delete on public.notes for delete to authenticated
  using (user_id = (select auth.uid()) and (select public.pad_session_active()));
create policy attachments_select on public.attachments for select to authenticated
  using (user_id = (select auth.uid()) and (select public.pad_session_active()));
create policy api_keys_owner on public.api_keys for all to authenticated
  using (user_id = (select auth.uid()) and (select public.pad_session_active()))
  with check (user_id = (select auth.uid()) and (select public.pad_session_active()));
-- Attachment rows are written only by the message RPCs, which verify the stored objects.
revoke insert, update, delete on public.attachments from authenticated;

create function public.list_sessions()
returns table (id uuid, created_at timestamptz, last_active_at timestamptz, user_agent text, ip text, is_current boolean)
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := pad_private.require_session();
begin
  return query
    select s.id, s.created_at, coalesce(s.refreshed_at::timestamptz, s.updated_at, s.created_at),
      s.user_agent, host(s.ip), s.id = (auth.jwt() ->> 'session_id')::uuid
    from auth.sessions s
    where s.user_id = u and (s.not_after is null or s.not_after > now())
    order by 3 desc nulls last;
end;
$$;

-- ---------------------------------------------------------------------------
-- Files: a private bucket with one folder per user, attached to messages.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('pad', 'pad', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

create policy pad_files_select on storage.objects for select to authenticated
  using (bucket_id = 'pad' and (storage.foldername(name))[1] = (select auth.uid()::text) and (select public.pad_session_active()));
create policy pad_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'pad' and (storage.foldername(name))[1] = (select auth.uid()::text) and (select public.pad_session_active()));
create policy pad_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'pad' and (storage.foldername(name))[1] = (select auth.uid()::text) and (select public.pad_session_active()));

alter table public.attachments add column width integer check (width > 0),
  add column height integer check (height > 0);
create unique index attachments_storage_path on public.attachments (storage_path);

-- p_files: [{ "path": "<uid>/<uuid>/<name>", "filename": "...", "width": 1, "height": 1 }]
-- Size and type come from the stored object, not from the client.
create function pad_private.attach_files(p_user_id uuid, p_note_id uuid, p_files jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare f jsonb; o storage.objects; added integer := 0;
begin
  if p_files is null or jsonb_typeof(p_files) <> 'array' then return 0; end if;
  if jsonb_array_length(p_files) > 10 then raise exception 'Too many attachments'; end if;
  for f in select * from jsonb_array_elements(p_files) loop
    select * into o from storage.objects
      where bucket_id = 'pad' and name = f ->> 'path' and split_part(name, '/', 1) = p_user_id::text;
    if o.id is null then raise exception 'Attachment not found' using errcode = 'P0002'; end if;
    -- Offset by position so attachments keep the order they were given.
    insert into public.attachments (note_id, user_id, storage_path, filename, mime_type, size_bytes, width, height, created_at)
    values (p_note_id, p_user_id, o.name,
      left(coalesce(nullif(btrim(f ->> 'filename'), ''), regexp_replace(o.name, '^.*/', '')), 255),
      coalesce(nullif(o.metadata ->> 'mimetype', ''), 'application/octet-stream'),
      coalesce((o.metadata ->> 'size')::bigint, 0),
      case when (f ->> 'width') ~ '^[1-9][0-9]{0,5}$' then (f ->> 'width')::integer end,
      case when (f ->> 'height') ~ '^[1-9][0-9]{0,5}$' then (f ->> 'height')::integer end,
      now() + added * interval '1 microsecond');
    added := added + 1;
  end loop;
  return added;
end;
$$;

create function pad_private.insert_message(p_user_id uuid, p_content text, p_files jsonb) returns public.notes
language plpgsql security definer set search_path = '' as $$
declare n public.notes; has_files boolean := coalesce(jsonb_array_length(nullif(p_files, 'null'::jsonb)), 0) > 0;
begin
  p_content := coalesce(p_content, '');
  if char_length(p_content) > 100000 then raise exception 'Text is too long'; end if;
  if p_content !~ '[^[:space:]]' and not has_files then raise exception 'Content is required'; end if;
  insert into public.notes (user_id, content, kind, sent_at)
    values (p_user_id, p_content, case when has_files then 'files' else 'text' end, now()) returning * into n;
  perform pad_private.attach_files(p_user_id, n.id, p_files);
  return n;
end;
$$;

create function public.send_message(p_content text, p_files jsonb default '[]') returns public.notes
language plpgsql security definer set search_path = '' as $$
begin
  return pad_private.insert_message(pad_private.require_session(), p_content, p_files);
end;
$$;

create function public.insert_message_for_user(p_user_id uuid, p_text text, p_files jsonb default '[]') returns public.notes
language plpgsql security definer set search_path = '' as $$
begin
  if p_user_id is null then raise exception 'Invalid message'; end if;
  return pad_private.insert_message(p_user_id, p_text, p_files);
end;
$$;

drop function public.send_note(text);
drop function public.insert_note_for_user(uuid, text);
drop function public.search_notes(text, integer, integer, text);

create or replace function public.update_note(p_id uuid, p_content text) returns public.notes
language plpgsql security definer set search_path = '' as $$
declare u uuid := pad_private.require_session(); n public.notes;
begin
  p_content := coalesce(p_content, '');
  if char_length(p_content) > 100000 then raise exception 'Text is too long'; end if;
  if p_content !~ '[^[:space:]]' and not exists (select 1 from public.attachments a where a.note_id = p_id and a.user_id = u) then
    raise exception 'Content is required';
  end if;
  update public.notes set content = p_content, updated_at = now(), sent_at = now()
    where id = p_id and user_id = u returning * into n;
  if n.id is null then raise exception 'Message not found' using errcode = 'P0002'; end if;
  return n;
end;
$$;

-- Returns the storage paths of the removed attachments; the client deletes those
-- objects through the Storage API (direct deletes from storage tables are blocked).
drop function public.delete_note(uuid);
create function public.delete_note(p_id uuid) returns text[]
language plpgsql security definer set search_path = '' as $$
declare u uuid := pad_private.require_session(); paths text[];
begin
  select coalesce(array_agg(a.storage_path), '{}') into paths from public.attachments a where a.note_id = p_id and a.user_id = u;
  delete from public.notes where id = p_id and user_id = u;
  if not found then raise exception 'Message not found' using errcode = 'P0002'; end if;
  return paths;
end;
$$;

-- plpgsql so the session check always runs, even when RLS leaves no rows to scan.
drop function public.feed_notes(timestamptz, integer);
create function public.feed_notes(p_before timestamptz default null, p_limit integer default 50)
returns table (id uuid, content text, created_at timestamptz, sent_at timestamptz, attachments jsonb)
language plpgsql stable security invoker set search_path = '' as $$
declare u uuid := public.pad_require_session();
begin
  return query
  with page as (
    select n.sent_at from public.notes n
    where n.user_id = u
      and (p_before is null or n.sent_at < p_before)
    order by n.sent_at desc, n.id desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100)
  )
  select n.id, n.content, n.created_at, n.sent_at,
    coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'storage_path', a.storage_path,
      'filename', a.filename, 'mime_type', a.mime_type, 'size_bytes', a.size_bytes,
      'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from public.attachments a where a.note_id = n.id and a.user_id = u), '[]'::jsonb)
  from public.notes n
  where n.user_id = u
    and (p_before is null or n.sent_at < p_before)
    and n.sent_at >= (select min(page.sent_at) from page)
  order by n.sent_at desc, n.id desc;
end;
$$;

create function public.note_attachments(p_id uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare u uuid := public.pad_require_session(); result jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'storage_path', a.storage_path,
    'filename', a.filename, 'mime_type', a.mime_type, 'size_bytes', a.size_bytes,
    'width', a.width, 'height', a.height) order by a.created_at, a.id), '[]'::jsonb)
  into result from public.attachments a where a.note_id = p_id and a.user_id = u;
  return result;
end;
$$;

-- ---------------------------------------------------------------------------
-- PIN login. The pin-login Edge Function checks the PIN here (service role
-- only) and then issues a one-time sign-in token. Failures lock the PIN with
-- an escalating delay that survives across devices and IP addresses.
-- ---------------------------------------------------------------------------
create table pad_private.pin (
  user_id uuid primary key references auth.users on delete cascade,
  pin_hash text not null,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
revoke all on pad_private.pin from public, anon, authenticated;

create function pad_private.store_pin(p_user_id uuid, p_pin text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_pin is null or p_pin !~ '^[0-9]{4}$' then raise exception 'PIN must be 4 digits' using errcode = '22023'; end if;
  insert into pad_private.pin (user_id, pin_hash) values (p_user_id, extensions.crypt(p_pin, extensions.gen_salt('bf', 10)))
  on conflict (user_id) do update set pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null, updated_at = now();
end;
$$;

-- Run from the SQL editor to set the first PIN: select pad_private.set_pin_for_email('you@example.com', '123456');
create function pad_private.set_pin_for_email(p_email text, p_pin text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  select id into u from auth.users where lower(email) = lower(btrim(p_email));
  if u is null then raise exception 'User not found'; end if;
  perform pad_private.store_pin(u, p_pin);
end;
$$;

create function public.pin_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('set', exists (select 1 from pad_private.pin where user_id = public.pad_require_session()));
$$;

create function public.change_pin(p_current text, p_new text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := pad_private.require_session(); p pad_private.pin;
begin
  select * into p from pad_private.pin where user_id = u for update;
  if p.user_id is not null then
    if p.locked_until > now() then
      return jsonb_build_object('ok', false, 'retry_after', ceil(extract(epoch from p.locked_until - now())));
    end if;
    if p_current is null or extensions.crypt(p_current, p.pin_hash) <> p.pin_hash then
      update pad_private.pin set failed_attempts = failed_attempts + 1,
        locked_until = case when failed_attempts + 1 >= 5
          then now() + least(interval '1 hour', interval '30 seconds' * power(2, failed_attempts + 1 - 5)) end
        where user_id = u;
      return jsonb_build_object('ok', false, 'wrong', true);
    end if;
  end if;
  perform pad_private.store_pin(u, p_new);
  return jsonb_build_object('ok', true);
end;
$$;

create function public.pin_login(p_pin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pad_private.pin; pins integer;
begin
  select count(*) into pins from pad_private.pin;
  if pins = 0 then return jsonb_build_object('ok', false, 'unset', true); end if;
  if pins > 1 then raise exception 'pad supports a single PIN owner'; end if;
  select * into p from pad_private.pin limit 1 for update;
  if p.locked_until > now() then
    return jsonb_build_object('ok', false, 'retry_after', ceil(extract(epoch from p.locked_until - now())));
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4}$' or extensions.crypt(p_pin, p.pin_hash) <> p.pin_hash then
    update pad_private.pin set failed_attempts = failed_attempts + 1,
      -- Four free tries, then 30s, 1m, 2m, … capped at one hour per attempt.
      locked_until = case when failed_attempts + 1 >= 5
        then now() + least(interval '1 hour', interval '30 seconds' * power(2, failed_attempts + 1 - 5)) end
      where user_id = p.user_id
      returning * into p;
    return jsonb_build_object('ok', false, 'retry_after',
      case when p.locked_until > now() then ceil(extract(epoch from p.locked_until - now())) end);
  end if;
  update pad_private.pin set failed_attempts = 0, locked_until = null where user_id = p.user_id;
  return jsonb_build_object('ok', true, 'user_id', p.user_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on all functions in schema pad_private from public, anon, authenticated, service_role;
revoke all on function public.pad_session_active(), public.pad_require_session(), public.list_sessions(),
  public.send_message(text, jsonb), public.insert_message_for_user(uuid, text, jsonb),
  public.update_note(uuid, text), public.delete_note(uuid), public.feed_notes(timestamptz, integer),
  public.note_attachments(uuid), public.pin_status(), public.change_pin(text, text), public.pin_login(text)
  from public, anon, authenticated;
grant execute on function public.pad_session_active(), public.pad_require_session(), public.list_sessions(),
  public.send_message(text, jsonb), public.update_note(uuid, text), public.delete_note(uuid),
  public.feed_notes(timestamptz, integer), public.note_attachments(uuid), public.pin_status(),
  public.change_pin(text, text) to authenticated;
grant execute on function public.insert_message_for_user(uuid, text, jsonb), public.pin_login(text) to service_role;

commit;
