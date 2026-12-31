begin;
-- Only the server can edit the Drive index. Each root has a separate set of grants.
create table public.workspace_index (
 user_id uuid primary key references auth.users on delete cascade,
 root_id text not null,
 folders jsonb not null default '[]',
 files jsonb not null default '[]',
 requests jsonb not null default '[]',
 memory_snapshot jsonb,
 memory_locked boolean not null default false,
 lease uuid, until_at timestamptz
);
create table public.folder_grants (
 user_id uuid not null,
 client_id text not null,
 root_id text not null,
 folder_id text not null,
 permission text not null check(permission in ('read','write')),
 primary key(user_id,client_id,root_id,folder_id),
 foreign key(user_id,client_id) references public.agent_connections on delete cascade
);
alter table public.workspace_index enable row level security;
alter table public.folder_grants enable row level security;
revoke all on public.workspace_index,public.folder_grants from public,anon,authenticated;
do $$ begin
 if exists(select from pg_roles where rolname='service_role') then
   grant select,insert,update,delete on public.workspace_index,public.folder_grants to service_role;
   grant select on public.drive_connections,public.agent_connections to service_role;
 end if;
end $$;

-- Do not silently transfer grants when the owner resets the Drive link.
create function public.clear_drive_grants() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from public.folder_grants where user_id=old.user_id;
 return null;
end $$;
revoke all on function public.clear_drive_grants() from public,anon,authenticated;
create trigger drive_removed after delete on public.drive_connections
 for each row execute function public.clear_drive_grants();
create trigger drive_relinked after update of sealed_connection on public.drive_connections
 for each row when (old.sealed_connection is distinct from new.sealed_connection)
 execute function public.clear_drive_grants();


alter table public.workspace_index add column generation bigint not null default 0;
-- A durable change counter, independent from the worker lease. Never clear concurrent edits.
create function public.mark_drive_dirty() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if (tg_op <> 'INSERT' and old.space is not null) or (tg_op <> 'DELETE' and new.space is not null) then
  update public.workspace_index set generation=generation+1 where user_id=coalesce(new.user_id,old.user_id);
 end if;
 return null;
end $$;
revoke all on function public.mark_drive_dirty() from public,anon,authenticated;
create trigger drive_dirty after insert or update or delete on public.memories for each row execute function public.mark_drive_dirty();

create function public.memory_sync_ready() returns boolean language sql stable security definer set search_path='' as $$
 select not(auth.jwt() ? 'client_id') and exists(
 select from public.workspace_index w join public.drive_connections d using(user_id)
 where w.user_id=auth.uid() and d.sealed_connection is not null and w.memory_snapshot ? 'sealed')
$$;
revoke all on function public.memory_sync_ready() from public,anon;
grant execute on function public.memory_sync_ready() to authenticated;
commit;
