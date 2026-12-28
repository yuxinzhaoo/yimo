begin;
-- Preserve existing titles, spaces and approvals. Null keys are legacy records.
alter table public.memories
  add column memory_key text check (length(memory_key) between 1 and 96),
  add column type text check (type in ('profile','working','procedural','episodic')),
  add column tags text[] not null default '{}' check(cardinality(tags)<=12),
  add column core_override text not null default 'auto' check(core_override in ('auto','pinned','excluded'));
create unique index memory_topic on public.memories(user_id,space,lower(memory_key))
  where memory_key is not null;
grant insert(memory_key,type,tags,core_override,sensitive),update(type,tags,core_override) on public.memories to authenticated;
alter table public.fact_reviews
  add column portable boolean not null default false,
  add column memory_key text check (length(memory_key) between 1 and 96),
  add column type text check (type in ('profile','working','procedural','episodic')),
  add column tags text[] not null default '{}' check(cardinality(tags)<=12),
  add column operation text not null default 'conflict' check(operation in ('add','merge','update','conflict'));

-- Association only: no copied text. OAuth clients cannot inspect each other.
create table public.memory_sources (
  memory_id uuid references public.memories on delete cascade,
  client_id text not null,
  primary key(memory_id,client_id)
);
alter table public.memory_sources enable row level security;
revoke all on public.memory_sources from public,anon,authenticated;
grant select on public.memory_sources to authenticated;
create policy owner_sources on public.memory_sources for select to authenticated
using(not (auth.jwt() ? 'client_id') and exists(
 select from public.memories m where m.id=memory_id and m.user_id=auth.uid()));
create or replace function public.submit_fact(target text, fact jsonb, initial boolean) returns text
language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid();
  heading text:=trim(fact->>'title');
  body text:=trim(fact->>'content');
  section text:=coalesce(trim(fact->>'category'),'其他');
  topic text:=nullif(lower(trim(fact->>'memory_key')),'');
  labels text[]:=array(select distinct trim(t) from jsonb_array_elements_text(coalesce(fact->'tags','[]')) t where trim(t)<>'');
  classification text:=coalesce(fact->>'type',case when fact->>'kind'='status' then 'working' end);
  portable_fact boolean:=target='work' and coalesce((fact->>'portable')::boolean,false);
  operation_name text:=coalesce(fact->>'operation','conflict');
  matched_id uuid;
  combined text:=concat_ws(' ',heading,section,body,topic,array_to_string(labels,' '));
  marked boolean:=coalesce((fact->>'sensitive')::boolean,false) or public.is_sensitive_fact(combined);
  prior public.memories;
  fact_key bytea:=public.memory_key(uid,body);
begin
  if exists(select from unnest(labels) t where length(t)>36) then raise exception 'Invalid tag'; end if;
  if public.has_credential(combined) then return 'blocked'; end if;
  if fact->>'kind'='status' then
    if coalesce(fact->>'as_of','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      then raise exception 'Status requires date'; end if;
    body:='截至 ' || to_char((fact->>'as_of')::date,'YYYY-MM-DD') || '，' || body;
    fact_key:=public.memory_key(uid,body);
  end if;
  perform pg_advisory_xact_lock(hashtext(uid::text),hashtext(target));
  if exists(select from public.memory_exclusions where owner_id=uid and memory_exclusions.fingerprint=fact_key) then
    return 'blocked';
  end if;
  if portable_fact and fact ? 'id' then raise exception 'New suggestions only'; end if;
  if fact ? 'id' then
    select * into strict prior from public.memories
      where user_id=uid and space=target and id=(fact->>'id')::uuid and version=(fact->>'version')::int for update;
    heading:=prior.title;
  else
    select * into prior from public.memories where user_id=uid and space=target
      and (case when topic is not null and memory_key is not null then lower(memory_key)=topic
        else lower(title)=lower(heading) end)
      order by (memory_key is not null) desc,updated_at desc limit 1 for update;
  end if;
  if prior.id is not null then
    topic:=coalesce(prior.memory_key,topic);
    classification:=coalesce(classification,prior.type);
    if not (fact ? 'tags') then labels:=prior.tags;
    elsif operation_name='merge' then
      labels:=array(select t from unnest(prior.tags||labels) with ordinality as u(t,i) group by t order by min(i) limit 12);
    end if;
    heading:=prior.title;
  end if;
  select id into matched_id from public.memories where user_id=uid and space=target
    and public.memory_key(uid,content)=fact_key
    and (topic is null or memory_key is null or lower(memory_key)=topic) limit 1;
  if matched_id is not null then
    insert into public.memory_sources values(matched_id,auth.jwt()->>'client_id') on conflict do nothing;
    return 'duplicate';
  end if;
  if exists(select from public.fact_reviews where owner_id=uid and space=target
    and public.memory_key(uid,content)=fact_key and (topic is null or memory_key is null or memory_key=topic)) then return 'duplicate'; end if;
  -- Only a newer, dated, version-checked status may supersede an agent status.
  if not initial and not marked and fact ? 'id' and operation_name='update'
    and prior.source='MCP' and not prior.sensitive and prior.type='working'
    and fact->>'kind'='status' and prior.content ~ '^截至 [0-9]{4}-[0-9]{2}-[0-9]{2}，'
    and substring(prior.content,4,10)<(fact->>'as_of')
    and not exists(select from public.fact_reviews where original=prior.id) then
    update public.memories set content=body,tags=labels
      where user_id=uid and id=prior.id;
    insert into public.memory_sources values(prior.id,auth.jwt()->>'client_id') on conflict do nothing;
    return 'updated';
  end if;
  if initial or portable_fact or marked or prior.id is not null or exists(select from public.fact_reviews
    where owner_id=uid and space=target and (case when topic is not null and memory_key is not null then memory_key=topic else lower(title)=lower(heading) end)) then
    insert into public.fact_reviews(owner_id,client_id,space,title,category,content,sensitive,original,expected,memory_key,type,tags,portable,operation)
      values(uid,auth.jwt()->>'client_id',target,heading,section,body,marked or coalesce(prior.sensitive,false),prior.id,prior.version,topic,classification,labels,portable_fact and prior.id is null,case when prior.id is null then 'add' else operation_name end);
    return 'pending_approval';
  end if;
  insert into public.memories(user_id,space,title,content,category,memory_key,type,tags)
    values(uid,target,heading,body,section,topic,classification,labels) returning id into matched_id;
  insert into public.memory_sources values(matched_id,auth.jwt()->>'client_id');
  return 'saved';
end $$;
revoke execute on function public.submit_fact(text,jsonb,boolean) from public,anon,authenticated;

create or replace function public.decide_fact(review_id uuid, decision text, edited text, seen_id uuid, seen_version int)
returns text language plpgsql security definer set search_path='' as $$
declare
  candidate public.fact_reviews;
  current_fact public.memories;
  uid uuid:=auth.uid();
  body text;
  saved_id uuid;
  saved_version int;
begin
  if auth.jwt() ? 'client_id' or uid is null then raise exception 'Owner only'; end if;
  select * into strict candidate from public.fact_reviews where owner_id=uid and id=review_id;
  perform pg_advisory_xact_lock(hashtext(uid::text),hashtext(case when decision='personal' then 'personal' else candidate.space end));
  select * into strict candidate from public.fact_reviews where owner_id=uid and id=review_id for update;
  if decision='reject' then
    insert into public.memory_exclusions values(uid,public.memory_key(uid,candidate.content)) on conflict do nothing;
    delete from public.fact_reviews where owner_id=uid and id=review_id;
    return 'rejected';
  end if;
  if decision='personal' then
    if not candidate.portable or candidate.original is not null or candidate.space<>'work'
      then raise exception 'Invalid destination'; end if;
    candidate.space:='personal';
    decision:='keep';
    if exists(select from public.memories where user_id=uid and space='personal'
      and public.memory_key(uid,content)=public.memory_key(uid,coalesce(edited,candidate.content))) then
      delete from public.fact_reviews where owner_id=uid and id=review_id;
      return 'duplicate';
    end if;
  end if;
  if decision is distinct from 'keep' then raise exception 'Invalid decision'; end if;
  body:=trim(coalesce(edited,candidate.content));
  if public.has_credential(body) then raise exception 'Credential rejected'; end if;
  select * into current_fact from public.memories where user_id=uid and space=candidate.space
    and (id=candidate.original or (candidate.original is null and
      (case when candidate.memory_key is not null and memory_key is not null then memory_key=candidate.memory_key
       else lower(title)=lower(candidate.title) end)))
    order by updated_at desc limit 1 for update;
  if candidate.original is not null and current_fact.id is null then
    raise exception 'Original moved or deleted';
  end if;
  if current_fact.id is distinct from seen_id or current_fact.version is distinct from seen_version
    then raise exception 'Refresh before deciding'; end if;
  if current_fact.id is null then
    insert into public.memories(user_id,space,title,content,category,sensitive,memory_key,type,tags)
      values(uid,candidate.space,candidate.title,body,candidate.category,candidate.sensitive or public.is_sensitive_fact(body),candidate.memory_key,candidate.type,candidate.tags)
      returning id,version into saved_id,saved_version;
  else
    update public.memories set content=body,category=candidate.category,
      memory_key=coalesce(memory_key,candidate.memory_key),type=coalesce(candidate.type,type),tags=candidate.tags,
      sensitive=candidate.sensitive or public.is_sensitive_fact(body)
      where user_id=uid and id=current_fact.id returning id,version into saved_id,saved_version;
  end if;
  insert into public.memory_sources values(saved_id,candidate.client_id) on conflict do nothing;
  delete from public.fact_reviews where owner_id=uid
    and (id=review_id or (space=candidate.space and memory_key is not distinct from candidate.memory_key and public.memory_key(uid,content)=public.memory_key(uid,body)));
  update public.fact_reviews set original=saved_id,expected=saved_version
    where owner_id=uid and space=candidate.space and (case when memory_key is not null and candidate.memory_key is not null then memory_key=candidate.memory_key
      else lower(title)=lower(candidate.title) end);
  return 'kept';
end $$;
revoke execute on function public.decide_fact(uuid,text,text,uuid,int) from public,anon;
grant execute on function public.decide_fact(uuid,text,text,uuid,int) to authenticated;
commit;
