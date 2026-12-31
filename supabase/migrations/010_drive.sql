begin;
create table public.drive_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  sealed_connection text,
  attempt uuid,
  initializing_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.drive_connections enable row level security;
revoke all on public.drive_connections from public,anon,authenticated;
grant select,insert,update,delete on public.drive_connections to authenticated;
create policy drive_owner_only on public.drive_connections for all to authenticated
  using (auth.uid() = user_id and not (auth.jwt() ? 'client_id'))
  with check (auth.uid() = user_id and not (auth.jwt() ? 'client_id'));
-- Do not let a second browser start provisioning while the first callback runs.
create function public.begin_drive_connect(nonce uuid) returns boolean
language plpgsql security invoker set search_path='' as $$
begin
  insert into public.drive_connections(user_id,attempt)
    values(auth.uid(),nonce)
    on conflict(user_id) do update set attempt=excluded.attempt, updated_at=now()
    where coalesce(public.drive_connections.initializing_until, '-infinity') < now();
  return found;
end $$;
revoke execute on function public.begin_drive_connect(uuid) from public,anon;
grant execute on function public.begin_drive_connect(uuid) to authenticated;
commit;
