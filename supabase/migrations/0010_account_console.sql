-- Web account console (account.pugport.com), owner approval 2026-11-27. Apply as the database owner after 0009,
-- before releasing a client that writes devices.app_version or server_status. The console reads tables directly
-- under RLS and never calls pull_sync_records (it returns decrypted Vault secrets). See docs/account-web-api.md.
begin;

alter table public.devices add column app_version text null check (char_length(app_version) <= 64);

-- One row per remote server; server_id is the id of its 'remote-server' record in sync_records. The last computer
-- whose check changed the state wins. detail is a fixed failure code, never ssh output, addresses or tokens.
create table public.server_status (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  server_id text not null check (char_length(server_id) <= 128),
  state text not null check (state in ('online','offline','unreachable','unknown')),
  detail text null check (char_length(detail) <= 64),
  checked_at timestamptz not null,
  device_id text null check (char_length(device_id) <= 128),
  primary key (user_id, server_id)
);

alter table public.server_status enable row level security;
revoke all on public.server_status from public, anon, authenticated;
grant select, insert, update, delete on public.server_status to authenticated;

create policy server_status_select on public.server_status for select to authenticated
  using ((select auth.uid()) = user_id);
create policy server_status_insert on public.server_status for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy server_status_update on public.server_status for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy server_status_delete on public.server_status for delete to authenticated
  using ((select auth.uid()) = user_id);

-- remote-servers.json holds at most 50 servers; the cap keeps a signed-in caller from filling the table.
create function public.server_status_guard() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'AUTH_REQUIRED'; end if;
  if TG_OP = 'UPDATE' and OLD.user_id <> auth.uid() then raise exception 'WRONG_OWNER'; end if;
  NEW.user_id := auth.uid();
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.user_id::text, 0));
  if TG_OP = 'INSERT'
     and not exists (select 1 from public.server_status where user_id = NEW.user_id and server_id = NEW.server_id)
     and (select count(*) from public.server_status where user_id = NEW.user_id) >= 100 then
    raise exception 'SERVER_STATUS_LIMIT';
  end if;
  return NEW;
end $$;
create trigger server_status_owner before insert or update on public.server_status
  for each row execute function public.server_status_guard();

-- 0008's body plus server_status.
create or replace function public.delete_my_cloud_data() returns void
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid();
begin
  if caller is null then raise exception 'AUTH_REQUIRED'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller::text, 0));
  delete from public.sync_records where user_id = caller;
  delete from public.sync_accounts where user_id = caller;
  delete from public.records where user_id = caller;
  delete from public.devices where user_id = caller;
  delete from public.user_keys where user_id = caller;
  delete from public.server_status where user_id = caller;
  perform account_private.purge_orphan_secrets(caller);
end $$;

-- Called only by the delete-account function (service role) right before auth.admin.deleteUser. Vault rows and
-- account_private.orphan_secrets do not cascade from auth.users, so they are removed here. If any Vault row of the
-- user is left (Vault refused the delete), everything rolls back and the account is not deleted.
create function public.delete_account_data(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null then raise exception 'USER_REQUIRED'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text, 0));
  -- Cascades to account_private.record_secrets, whose delete trigger removes each Vault row.
  delete from public.sync_records where user_id = p_user;
  delete from public.sync_accounts where user_id = p_user;
  delete from public.records where user_id = p_user;
  delete from public.devices where user_id = p_user;
  delete from public.user_keys where user_id = p_user;
  delete from public.server_status where user_id = p_user;
  delete from public.problem_report_admins where user_id = p_user;
  perform account_private.purge_orphan_secrets(p_user);
  if exists (select 1 from account_private.record_secrets where user_id = p_user)
     or exists (select 1 from account_private.orphan_secrets where user_id = p_user) then
    raise exception 'VAULT_CLEANUP_FAILED';
  end if;
end $$;

-- create or replace keeps grants; restated so this file alone shows who may call what.
revoke all on function public.server_status_guard(), public.delete_my_cloud_data(), public.delete_account_data(uuid)
  from public, anon, authenticated;
grant execute on function public.delete_my_cloud_data() to authenticated;
grant execute on function public.delete_account_data(uuid) to service_role;
commit;
