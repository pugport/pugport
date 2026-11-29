-- Smoke test for 0010_account_console.sql. Run it on a Supabase test branch only, never on production:
-- apply 0001-0010 there, then run this whole file in the SQL editor as the role that applied them (postgres).
-- It uses two synthetic users and ends with ROLLBACK, so nothing it creates is kept.
-- Pass: the notice 'ACCOUNT CONSOLE SMOKE TEST PASSED' appears. Any failed check raises 'SMOKE: ...' and aborts.
begin;

insert into auth.users (id, aud, role, email) values
  ('00000000-0000-4000-8000-0000000000d1', 'authenticated', 'authenticated', 'smoke-d1@example.test'),
  ('00000000-0000-4000-8000-0000000000d2', 'authenticated', 'authenticated', 'smoke-d2@example.test');

do $$
begin
  if has_table_privilege('anon', 'public.server_status', 'select')
     or has_table_privilege('anon', 'public.server_status', 'insert')
     or has_table_privilege('authenticated', 'public.server_status', 'truncate')
     or not has_table_privilege('authenticated', 'public.server_status', 'delete') then
    raise exception 'SMOKE: server_status table privileges';
  end if;
  if has_function_privilege('anon', 'public.delete_account_data(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.delete_account_data(uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.delete_account_data(uuid)', 'execute')
     or has_function_privilege('anon', 'public.delete_my_cloud_data()', 'execute')
     or has_function_privilege('authenticated', 'public.server_status_guard()', 'execute') then
    raise exception 'SMOKE: function privileges';
  end if;
  if not exists (select 1 from pg_class where oid = 'public.server_status'::regclass and relrowsecurity) then
    raise exception 'SMOKE: server_status without RLS';
  end if;
end $$;

-- User d1: a device with its version, a server status, a Vault secret.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
do $$
declare r jsonb;
begin
  insert into public.devices (id, name, platform, app_version) values ('smoke-d1', 'Synthetic', 'darwin', '0.0.41');
  begin
    insert into public.devices (id, name, platform, app_version) values ('smoke-long', 'Synthetic', 'win32', repeat('9', 65));
    raise exception 'SMOKE: long app_version accepted';
  exception when check_violation then null;
  end;
  insert into public.server_status (server_id, state, detail, checked_at, device_id)
    values ('srv-1', 'unreachable', 'timeout', now(), 'smoke-d1');
  insert into public.server_status (server_id, state, checked_at, device_id)
    values ('srv-1', 'online', now(), 'smoke-d1')
    on conflict (user_id, server_id) do update set state = excluded.state, detail = excluded.detail;
  if (select state from public.server_status where server_id = 'srv-1') <> 'online' then
    raise exception 'SMOKE: upsert';
  end if;
  begin
    insert into public.server_status (server_id, state, checked_at) values ('srv-bad', 'sleeping', now());
    raise exception 'SMOKE: unknown state accepted';
  exception when check_violation then null;
  end;
  r := public.push_sync_records((public.ensure_sync_account()->>'generation')::uuid, jsonb_build_array(
    jsonb_build_object('kind', 'server-node', 'id', 'smoke-node', 'last_seq', 0, 'deleted', false,
                       'device_id', 'smoke-d1', 'body', '{"value":{"name":"synthetic-box"}}'::jsonb,
                       'secrets', '{"token":"smoke-token"}'::jsonb)));
  if r->0->>'status' <> 'accepted' then raise exception 'SMOKE: push: %', r; end if;
  -- A direct read under RLS never returns the secret.
  if exists (select 1 from public.sync_records where body::text like '%smoke-token%') then
    raise exception 'SMOKE: secret in sync_records';
  end if;
end $$;

-- User d2 cannot see, change or claim d1's rows, and is capped at 100 rows.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000d2","role":"authenticated"}', true);
do $$
declare n bigint;
begin
  if exists (select 1 from public.server_status) then raise exception 'SMOKE: d2 sees d1 rows'; end if;
  update public.server_status set state = 'offline' where server_id = 'srv-1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'SMOKE: d2 updated d1 row'; end if;
  delete from public.server_status where server_id = 'srv-1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'SMOKE: d2 deleted d1 row'; end if;
  insert into public.server_status (user_id, server_id, state, checked_at)
    values ('00000000-0000-4000-8000-0000000000d1', 'srv-1', 'offline', now());
  insert into public.server_status (server_id, state, checked_at)
    select 'cap-' || g, 'unknown', now() from generate_series(2, 100) g;
  begin
    insert into public.server_status (server_id, state, checked_at) values ('cap-101', 'unknown', now());
    raise exception 'SMOKE: row cap';
  exception when raise_exception then
    if SQLERRM <> 'SERVER_STATUS_LIMIT' then raise; end if;
  end;
  insert into public.server_status (server_id, state, checked_at) values ('cap-2', 'online', now())
    on conflict (user_id, server_id) do update set state = excluded.state;
end $$;
reset role;

do $$
begin
  if (select count(*) from public.server_status where user_id = '00000000-0000-4000-8000-0000000000d2') <> 100
     or (select state from public.server_status
          where user_id = '00000000-0000-4000-8000-0000000000d1' and server_id = 'srv-1') <> 'online' then
    raise exception 'SMOKE: claimed row did not land on d2';
  end if;
end $$;

-- delete_my_cloud_data() clears only the caller's status rows.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000d2","role":"authenticated"}', true);
select public.delete_my_cloud_data();
reset role;
do $$
begin
  if exists (select 1 from public.server_status where user_id = '00000000-0000-4000-8000-0000000000d2')
     or not exists (select 1 from public.server_status where user_id = '00000000-0000-4000-8000-0000000000d1') then
    raise exception 'SMOKE: delete_my_cloud_data scope';
  end if;
end $$;

-- Account deletion as the delete-account function does it: cleanup with the service role, then the user.
select set_config('smoke.secret_id', (select secret_id::text from account_private.record_secrets
  where user_id = '00000000-0000-4000-8000-0000000000d1'), true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.delete_account_data('00000000-0000-4000-8000-0000000000d1');
reset role;
do $$
declare d1 uuid := '00000000-0000-4000-8000-0000000000d1';
begin
  if exists (select 1 from vault.secrets where id = current_setting('smoke.secret_id')::uuid) then
    raise exception 'SMOKE: Vault row left';
  end if;
  if exists (select 1 from public.sync_records where user_id = d1)
     or exists (select 1 from public.sync_accounts where user_id = d1)
     or exists (select 1 from public.devices where user_id = d1)
     or exists (select 1 from public.server_status where user_id = d1)
     or exists (select 1 from account_private.record_secrets where user_id = d1)
     or exists (select 1 from account_private.orphan_secrets where user_id = d1) then
    raise exception 'SMOKE: account data left';
  end if;
end $$;
delete from auth.users where id = '00000000-0000-4000-8000-0000000000d1';

do $$ begin raise notice 'ACCOUNT CONSOLE SMOKE TEST PASSED'; end $$;
rollback;
