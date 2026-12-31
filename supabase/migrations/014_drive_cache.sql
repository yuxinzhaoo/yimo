begin;
alter table public.workspace_index add column sync_attempt_at timestamptz;
create index workspace_sync_due on public.workspace_index(sync_attempt_at nulls first) where memory_snapshot is not null;

-- Only the server holding this user's live workspace lease can reconcile the cache.
create function public.drive_cache(actor uuid, ticket uuid, expected_generation bigint, edits jsonb default '[]')
returns jsonb language plpgsql security definer set search_path='' as $$
declare item jsonb; result jsonb;
begin
 perform 1 from public.workspace_index w where w.user_id=actor and w.lease=ticket
   and w.until_at>clock_timestamp() and w.generation=expected_generation for update;
 if not found then raise exception 'Stale workspace'; end if;
 for item in select value from jsonb_array_elements(edits) loop
   if public.has_credential((item->>'title')||' '||(item->>'content')) or
      public.is_sensitive_fact((item->>'title')||' '||(item->>'content')) then
     raise exception 'Review required';
   end if;
   update public.memories set title=item->>'title',content=item->>'content',source='Yimo'
     where user_id=actor and id=(item->>'id')::uuid and version=(item->>'version')::integer
       and space is not null and not sensitive
       and not exists(select from public.memory_exclusions where owner_id=actor
          and fingerprint=public.memory_key(actor,item->>'content'));
   if not found then raise exception 'Stale or protected entry'; end if;
 end loop;
 select jsonb_build_object('generation',w.generation,'rows',(
   select coalesce(jsonb_agg(r order by r.id),'[]'::jsonb) from (
    select id,title,content,category,type,space,version,sensitive from public.memories
    where user_id=actor and space is not null
   ) r)) into result from public.workspace_index w where w.user_id=actor;
 return result;
end $$;
revoke all on function public.drive_cache(uuid,uuid,bigint,jsonb) from public,anon,authenticated;
do $$ begin
 if exists(select from pg_roles where rolname='service_role') then
   grant execute on function public.drive_cache(uuid,uuid,bigint,jsonb) to service_role;
 end if;
end $$;
commit;
