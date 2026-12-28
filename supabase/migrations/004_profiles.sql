begin;
alter table public.agent_connections drop constraint agent_connections_space_check,
  add constraint agent_connections_space_check check(space in ('personal','work','both')),
  add column allow_import boolean not null default false,
  add column completed text[] not null default '{}';
alter policy agent_boundary on public.memories
using (not (auth.jwt() ? 'client_id') or (space is not null and (select public.agent_space()) in ('both',space)))
with check (not (auth.jwt() ? 'client_id') or (space is not null and (select public.agent_space()) in ('both',space)));

-- Private to the trigger. Keep a user-specific fingerprint, never deleted text.
create table public.memory_exclusions (
  owner_id uuid references auth.users on delete cascade,
  fingerprint bytea,
  primary key(owner_id,fingerprint)
);
alter table public.memory_exclusions enable row level security;
revoke all on public.memory_exclusions from public,anon,authenticated;
create function public.memory_key(owner_id uuid, body text) returns bytea
language sql immutable set search_path='' as $$
  select sha256(convert_to(owner_id::text || lower(regexp_replace(body,'[[:space:][:punct:]]','','g')),'UTF8'))
$$;
create function public.guard_profile() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='DELETE' then
    if auth.uid()=old.user_id then
      insert into public.memory_exclusions values(old.user_id,public.memory_key(old.user_id,old.content))
      on conflict do nothing;
    end if;
    return old;
  end if;
  if auth.jwt() ? 'client_id' then
    if new.category='每日进展' and new.space is not null then
      perform pg_advisory_xact_lock(hashtext(new.user_id::text),hashtext(new.space));
      if exists(select from public.memories where user_id=new.user_id and space=new.space
        and category=new.category and title=new.title and id<>new.id) then
        raise exception 'Recall current daily entry before merging';
      end if;
    end if;
    if tg_op='UPDATE' and (old.source <> 'MCP' or old.space is distinct from new.space) then
      raise exception 'Edit this entry in Yimo';
    end if;
    if exists(select from public.memory_exclusions where owner_id=auth.uid()
              and fingerprint=public.memory_key(auth.uid(),new.content)) then
      raise exception 'Excluded entry' using errcode='YM001';
    end if;
  end if;
  return new;
end $$;
create trigger guard_profile before insert or update on public.memories
for each row execute function public.guard_profile();
create trigger exclude_removed after delete on public.memories
for each row execute function public.guard_profile();
create policy protect_manual on public.memories as restrictive for delete to authenticated
using (not (auth.jwt() ? 'client_id') or source='MCP');

create function public.get_onboarding() returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('spaces',case when space='both' then array['personal','work'] else array[space] end,
    'import_allowed',allow_import,'completed_spaces',
    case when space='both' then completed when space=any(completed) then array[space] else '{}'::text[] end)
  from public.agent_connections where user_id=auth.uid() and client_id=auth.jwt()->>'client_id'
$$;

-- Serialize a single client's first import. Explicitly check both owner and scope
-- because only the owner session can normally update connection metadata.
create function public.import_memories(target text, entries jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  conn public.agent_connections;
  item jsonb;
  added int:=0;
  skipped int:=0;
  conflicts int:=0;
begin
  select * into strict conn from public.agent_connections
    where user_id=auth.uid() and client_id=auth.jwt()->>'client_id' for update;
  if target is null or target not in ('personal','work') or conn.space not in ('both',target)
    or not conn.allow_import then raise exception 'Import denied'; end if;
  if target=any(conn.completed) then return jsonb_build_object('status','completed','imported',0); end if;
  if entries is null or jsonb_typeof(entries)<>'array' or jsonb_array_length(entries) not between 1 and 50
    then raise exception 'Invalid batch'; end if;
  perform pg_advisory_xact_lock(hashtext(conn.user_id::text),hashtext(target));
  for item in select value from jsonb_array_elements(entries) loop
    if exists(select from public.memories where user_id=conn.user_id and space=target
      and public.memory_key(user_id,content)=public.memory_key(conn.user_id,item->>'content')) then
      skipped:=skipped+1;
    elsif exists(select from public.memories where user_id=conn.user_id and space=target
      and lower(title)=lower(item->>'title')) then
      conflicts:=conflicts+1;
    else
      begin
        insert into public.memories(user_id,space,title,content,category)
        values(conn.user_id,target,item->>'title',item->>'content',coalesce(item->>'category','其他'));
        added:=added+1;
      exception when sqlstate 'YM001' then skipped:=skipped+1;
      end;
    end if;
  end loop;
  update public.agent_connections set completed=array_append(completed,target)
    where user_id=conn.user_id and client_id=conn.client_id;
  return jsonb_build_object('status','completed','imported',added,'skipped',skipped,'conflicts',conflicts);
end $$;
revoke execute on function public.get_onboarding(),public.import_memories(text,jsonb) from public,anon;
grant execute on function public.get_onboarding(),public.import_memories(text,jsonb) to authenticated;
create function public.search_profile(needle text,max_rows int,target text)
returns setof public.memories language sql stable security invoker set search_path='' as $$
  select * from public.memories where space=target
    and strpos(lower(title||' '||content||' '||category),lower(needle))>0
    order by updated_at desc limit greatest(1,least(max_rows,30))
$$;
revoke execute on function public.search_profile(text,int,text) from public,anon;
grant execute on function public.search_profile(text,int,text) to authenticated;

-- Proposals are visible only to the owner. A source change invalidates them.
create table public.profile_suggestions (
  memory_id uuid primary key references public.memories on delete cascade,
  owner_id uuid not null references auth.users on delete cascade,
  client_id text not null,
  version int not null,
  title text not null check(length(trim(title)) between 1 and 120),
  content text not null check(length(trim(content)) between 1 and 12000),
  category text not null check(length(trim(category)) between 1 and 32)
);
alter table public.profile_suggestions enable row level security;
revoke all on public.profile_suggestions from public,anon,authenticated;
grant select,delete on public.profile_suggestions to authenticated;
create policy owner_suggestions on public.profile_suggestions to authenticated
using(owner_id=auth.uid() and not (auth.jwt() ? 'client_id'));
create function public.suggest_profile_edit(entry_id uuid,expected int,proposal jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare original public.memories;
begin
  select * into strict original from public.memories
    where id=entry_id and user_id=auth.uid() and version=expected and space is not null
      and public.agent_space() in ('both',space) for update;
  if original.source='MCP' then return false; end if;
  if exists(select from public.memory_exclusions where owner_id=auth.uid()
            and fingerprint=public.memory_key(auth.uid(),proposal->>'content')) then
    raise exception 'Excluded entry';
  end if;
  insert into public.profile_suggestions values(entry_id,auth.uid(),auth.jwt()->>'client_id',
    expected,proposal->>'title',proposal->>'content',proposal->>'category');
  return true;
end $$;
revoke execute on function public.suggest_profile_edit(uuid,int,jsonb) from public,anon;
grant execute on function public.suggest_profile_edit(uuid,int,jsonb) to authenticated;
create function public.clear_profile_suggestions() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from public.profile_suggestions where memory_id=new.id;
  return new;
end $$;
create trigger clear_profile_suggestions after update on public.memories
for each row execute function public.clear_profile_suggestions();
commit;
