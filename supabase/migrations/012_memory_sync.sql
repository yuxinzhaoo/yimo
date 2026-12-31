begin;
-- Activate together with the new MCP server. Requires explicit grants.
-- Bind legacy memory calls to the same owner, folder and live connection.
create function public.workspace_memory_allowed(actor uuid, cid text, writing boolean)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from public.folder_grants g
 join public.workspace_index w using(user_id,root_id)
 join public.drive_connections d using(user_id)
 where g.user_id=actor and g.client_id=cid and g.folder_id='memory'
 and d.sealed_connection is not null and not w.memory_locked
 and (not writing or g.permission='write'))
$$;
revoke all on function public.workspace_memory_allowed(uuid,text,boolean) from public,authenticated,anon;
create function public.my_memory_access(writing boolean)
returns boolean language sql stable security definer set search_path='' as $$
 select public.workspace_memory_allowed(auth.uid(),auth.jwt()->>'client_id',writing)
$$;
revoke all on function public.my_memory_access(boolean) from public,anon;
grant execute on function public.my_memory_access(boolean) to authenticated;
create policy folder_read on public.memories as restrictive for select to authenticated
 using(not(auth.jwt() ? 'client_id') or public.my_memory_access(false));
create policy folder_delete on public.memories as restrictive for delete to authenticated
 using(not(auth.jwt() ? 'client_id') or public.my_memory_access(true));

alter function public.assistant_key_call(text,text,jsonb) rename to key_call_before_folders;
revoke all on function public.key_call_before_folders(text,text,jsonb) from public,authenticated,anon;
create function public.assistant_key_call(secret text,action text,payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare k public.assistant_keys;
begin
 select * into k from public.assistant_keys where digest=sha256(convert_to(secret,'UTF8')) and expires_at>clock_timestamp();
 if not found then return null; end if;
 if action='workspace_identity' then return jsonb_build_object('uid',k.user_id,'cid',k.client_id); end if;
 if action<>'check' and not public.workspace_memory_allowed(k.user_id,k.client_id,action not in ('read','status')) then return null; end if;
 return public.key_call_before_folders(secret,action,payload);
end $$;
revoke all on function public.assistant_key_call(text,text,jsonb) from public,authenticated;
grant execute on function public.assistant_key_call(text,text,jsonb) to anon;

-- Keep original signatures and owner checks; deny calls made directly through PostgREST too.
do $$
declare f record; def text;
begin
 for f in select * from (values
 ('capture_fact','jsonb','fact',true),
 ('migrate_memories','jsonb','entries',true),
 ('import_memories','text,jsonb','target,entries',true),
 ('get_onboarding','','',false),
 ('suggest_profile_edit','uuid,int,jsonb','entry_id,expected,proposal',true)
 ) as x(fn,signature,params,writing)
 loop
   select pg_get_function_arguments(oid) into def from pg_proc where oid=('public.'||f.fn||'('||f.signature||')')::regprocedure;
   execute format('alter function public.%I(%s) rename to %I',f.fn,f.signature,'pre_folder_'||f.fn);
   execute format('revoke all on function public.%I(%s) from public,anon,authenticated','pre_folder_'||f.fn,f.signature);
   execute format('create function public.%I(%s) returns %s language plpgsql security definer set search_path='''' as %L',
     f.fn,def,case when f.fn='suggest_profile_edit' then 'boolean' else 'jsonb' end,
     format('begin if not public.my_memory_access(%L) then raise exception ''Memory access denied''; end if; return public.%I(%s); end',f.writing,'pre_folder_'||f.fn,f.params));
   execute format('revoke all on function public.%I(%s) from public,anon',f.fn,f.signature);
   execute format('grant execute on function public.%I(%s) to authenticated',f.fn,f.signature);
 end loop;
end $$;
-- Both authentication methods use the review-only path, including dated updates.
create or replace function public.verified_capture_fact(actor uuid, assistant text, fact jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare conn public.agent_connections; target text;
begin
  select * into strict conn from public.agent_connections
    where user_id=actor and client_id=assistant for update;
  if fact ? 'id' then
    select space into strict target from public.memories where id=(fact->>'id')::uuid and user_id=actor;
  else target:=coalesce(fact->>'space',conn.space); end if;
  if target is null or target not in ('personal','work') or conn.space not in ('both',target)
    then raise exception 'Unauthorized space'; end if;
  return jsonb_build_object('status',public.submit_verified(actor,assistant,target,fact,true));
end $$;

alter policy folder_delete on public.memories using(not(auth.jwt() ? 'client_id'));
alter table public.fact_reviews add column deletion boolean not null default false;
create unique index pending_removal on public.fact_reviews(original,expected) where deletion;
create function public.queue_forget(actor uuid,cid text,entry uuid,revision int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.memories;
begin
 if not public.workspace_memory_allowed(actor,cid,true) then raise exception 'Memory access denied'; end if;
 select * into strict m from public.memories where user_id=actor and id=entry and version=revision
 and space is not null and exists(select from public.agent_connections c where c.user_id=actor and c.client_id=cid and c.space in ('both',memories.space)) for update;
 insert into public.fact_reviews(owner_id,client_id,space,title,category,content,sensitive,original,expected,deletion)
 values(actor,cid,m.space,m.title,m.category,m.content,m.sensitive,m.id,m.version,true) on conflict do nothing;
 return jsonb_build_object('status','pending_approval','id',entry);
end $$;
revoke all on function public.queue_forget(uuid,text,uuid,int) from public,anon,authenticated;
create function public.request_forget(entry uuid,revision int) returns jsonb language sql security definer set search_path='' as $$
 select public.queue_forget(auth.uid(),auth.jwt()->>'client_id',entry,revision)
$$;
revoke all on function public.request_forget(uuid,int) from public,anon;
grant execute on function public.request_forget(uuid,int) to authenticated;
create or replace function public.assistant_key_call(secret text,action text,payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare k public.assistant_keys;
begin
 select * into k from public.assistant_keys where digest=sha256(convert_to(secret,'UTF8')) and expires_at>clock_timestamp();
 if not found then return null; end if;
 if action='workspace_identity' then return jsonb_build_object('uid',k.user_id,'cid',k.client_id); end if;
 if action<>'check' and not public.workspace_memory_allowed(k.user_id,k.client_id,action not in ('read','status')) then return null; end if;
 if action='remove' then return public.queue_forget(k.user_id,k.client_id,(payload->>'id')::uuid,(payload->>'version')::int); end if;
 return public.key_call_before_folders(secret,action,payload);
end $$;
alter function public.decide_fact(uuid,text,text,uuid,int) rename to decide_non_deletion;
revoke all on function public.decide_non_deletion(uuid,text,text,uuid,int) from public,anon,authenticated;
create function public.decide_fact(review_id uuid, decision text, edited text, seen_id uuid, seen_version int)
returns text language plpgsql security definer set search_path='' as $$
declare candidate public.fact_reviews;
begin
 if auth.uid() is null or auth.jwt() ? 'client_id' then raise exception 'Owner only'; end if;
 select * into strict candidate from public.fact_reviews where owner_id=auth.uid() and id=review_id;
 if not candidate.deletion then
  return public.decide_non_deletion(review_id,decision,edited,seen_id,seen_version);
 end if;
 select * into strict candidate from public.fact_reviews where owner_id=auth.uid() and id=review_id for update;
 if decision='reject' then
  delete from public.fact_reviews where id=review_id;
  return 'rejected';
 end if;
 if decision is distinct from 'delete' or edited is not null or seen_id is distinct from candidate.original or seen_version is distinct from candidate.expected then raise exception 'Invalid decision'; end if;
 delete from public.memories where user_id=auth.uid() and id=seen_id and version=seen_version and space=candidate.space and content=candidate.content;
 if not found then raise exception 'Stale removal'; end if;
 return 'deleted';
end $$;
revoke all on function public.decide_fact(uuid,text,text,uuid,int) from public,anon;
grant execute on function public.decide_fact(uuid,text,text,uuid,int) to authenticated;
commit;
