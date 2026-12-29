begin;
create or replace function public.has_credential(body text) returns boolean
language sql immutable set search_path='' as $$
 select body ~* '(yimo_sk_|密码|口令|验证码|私钥|密钥|助记词|令牌|密码是|凭证|银行卡号|信用卡号|安全码|动态码|授权码|password|passcode|passwd|passphrase|pin[ :=]+[0-9]|access[ _-]?key|AKIA[A-Z0-9]{16}|otpauth://|://[^ /:]+:[^ /]+@|api[ _-]?key|secret|bearer[[:space:]]|token|private key|recovery code|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.)'
$$;

-- The connection is the revocation boundary. Never expose the digest via REST.
create table public.assistant_keys (
  user_id uuid not null,
  client_id text not null check(client_id like 'key:%'),
  label text not null check(length(trim(label)) between 1 and 64),
  expires_at timestamptz not null,
  digest bytea not null unique,
  primary key(user_id,client_id),
  foreign key(user_id,client_id) references public.agent_connections on delete cascade
);
alter table public.assistant_keys enable row level security;
revoke all on public.assistant_keys from public,anon,authenticated;
grant select(user_id,client_id,label,expires_at) on public.assistant_keys to authenticated;
create policy owner_keys on public.assistant_keys for select to authenticated
  using(user_id=auth.uid() and not (auth.jwt() ? 'client_id'));

create function public.create_assistant_key(label text, days int, imports boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  owner_id uuid:=auth.uid();
  cid text:='key:'||gen_random_uuid()::text;
  secret text:='yimo_sk_'||replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
begin
  if owner_id is null or auth.jwt() ? 'client_id' or days is null or days not in (7,30,90)
    then raise exception 'Invalid request'; end if;
  insert into public.agent_connections(user_id,client_id,space,allow_import)
    values(owner_id,cid,'both',coalesce(imports,false));
  insert into public.assistant_keys values(owner_id,cid,trim(label),now()+make_interval(days=>days),sha256(convert_to(secret,'UTF8')));
  return jsonb_build_object('token',secret,'client_id',cid);
end $$;
revoke execute on function public.create_assistant_key(text,int,boolean) from public,anon;
grant execute on function public.create_assistant_key(text,int,boolean) to authenticated;

-- Both adapters pass verified identity to private helpers. Key calls never modify JWT settings.
create or replace function public.stamp_memory() returns trigger language plpgsql set search_path = '' as $$
begin
 new.updated_at := clock_timestamp();
 new.source := case when auth.jwt()->>'client_id' is not null or (auth.uid() is null and new.source='MCP') then 'MCP' else 'Yimo' end;
 if TG_OP = 'UPDATE' then new.version := old.version + 1; end if;
 return new;
end $$;
create or replace function public.guard_profile() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='DELETE' then
    if auth.uid()=old.user_id then
      insert into public.memory_exclusions values(old.user_id,public.memory_key(old.user_id,old.content))
      on conflict do nothing;
    end if;
    return old;
  end if;
  if auth.jwt() ? 'client_id' or (auth.uid() is null and new.source='MCP') then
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
    if exists(select from public.memory_exclusions where owner_id=new.user_id
              and fingerprint=public.memory_key(new.user_id,new.content)) then
      raise exception 'Excluded entry' using errcode='YM001';
    end if;
  end if;
  return new;
end $$;
create function public.submit_verified(uid uuid, cid text, target text, fact jsonb, initial boolean) returns text
language plpgsql security definer set search_path='' as $$
declare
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
    insert into public.memory_sources values(matched_id,cid) on conflict do nothing;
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
    insert into public.memory_sources values(prior.id,cid) on conflict do nothing;
    return 'updated';
  end if;
  if initial or portable_fact or marked or prior.id is not null or exists(select from public.fact_reviews
    where owner_id=uid and space=target and (case when topic is not null and memory_key is not null then memory_key=topic else lower(title)=lower(heading) end)) then
    insert into public.fact_reviews(owner_id,client_id,space,title,category,content,sensitive,original,expected,memory_key,type,tags,portable,operation)
      values(uid,cid,target,heading,section,body,marked or coalesce(prior.sensitive,false),prior.id,prior.version,topic,classification,labels,portable_fact and prior.id is null,case when prior.id is null then 'add' else operation_name end);
    return 'pending_approval';
  end if;
  insert into public.memories(user_id,space,title,content,category,memory_key,type,tags,source)
    values(uid,target,heading,body,section,topic,classification,labels,'MCP') returning id into matched_id;
  insert into public.memory_sources values(matched_id,cid);
  return 'saved';
end $$;

revoke all on function public.submit_verified(uuid,text,text,jsonb,boolean) from public,anon,authenticated;
create or replace function public.submit_fact(target text, fact jsonb, initial boolean) returns text
language sql security definer set search_path='' as $$
 select public.submit_verified(auth.uid(),auth.jwt()->>'client_id',target,fact,initial)
$$;
create function public.verified_import_memories(actor uuid, assistant text, target text, entries jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  conn public.agent_connections;
  item jsonb;
  queued int:=0;
begin
  select * into strict conn from public.agent_connections
    where user_id=actor and client_id=assistant for update;
  if target is null or target not in ('personal','work') or conn.space not in ('both',target)
    or not conn.allow_import then raise exception 'Import denied'; end if;
  if target=any(conn.completed) then return jsonb_build_object('status','already_submitted','queued',0); end if;
  if entries is null or jsonb_typeof(entries)<>'array' or jsonb_array_length(entries) not between 1 and 8
    or exists(select from jsonb_array_elements(entries) e where e ? 'id')
    then raise exception 'Invalid batch'; end if;
  for item in select value from jsonb_array_elements(entries) loop
    if public.submit_verified(actor,assistant,target,item,true)='pending_approval' then queued:=queued+1; end if;
  end loop;
  if conn.initial_count+queued>8 then raise exception 'At most eight across spaces'; end if;
  update public.agent_connections set completed=array_append(completed,target),initial_count=initial_count+queued
    where user_id=conn.user_id and client_id=conn.client_id;
  return jsonb_build_object('status','submitted','queued',queued,'remaining',8-conn.initial_count-queued);
end $$;

revoke all on function public.verified_import_memories(uuid,text,text,jsonb) from public,anon,authenticated;
create or replace function public.import_memories(target text, entries jsonb) returns jsonb
language sql security definer set search_path='' as $$
 select public.verified_import_memories(auth.uid(),auth.jwt()->>'client_id',target,entries)
$$;
create function public.verified_capture_fact(actor uuid, assistant text, fact jsonb) returns jsonb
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
  return jsonb_build_object('status',public.submit_verified(actor,assistant,target,fact,false));
end $$;

revoke all on function public.verified_capture_fact(uuid,text,jsonb) from public,anon,authenticated;
create or replace function public.capture_fact(fact jsonb) returns jsonb
language sql security definer set search_path='' as $$
 select public.verified_capture_fact(auth.uid(),auth.jwt()->>'client_id',fact)
$$;
create function public.verified_migrate_memories(actor uuid, assistant text, entries jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  conn public.agent_connections;
  item jsonb;
  prior public.memories;
  target text;
  topic text;
  heading text;
  body text;
  op text;
  outcome text;
  summary jsonb;
  duplicates int:=0;
  blocked int:=0;
  additions int:=0;
  merges int:=0;
  conflicts int:=0;
begin
  select * into strict conn from public.agent_connections
    where user_id=actor and client_id=assistant for update;
  if conn.allow_import is not true or conn.space is null then raise exception 'Import denied'; end if;
  if entries is null or jsonb_typeof(entries)<>'array' or jsonb_array_length(entries) not between 1 and 20
    then raise exception 'Invalid migration batch'; end if;
  -- Consistent lock order across clients and batches.
  foreach target in array array['personal','work'] loop
    if conn.space in ('both',target) then
      perform pg_advisory_xact_lock(hashtext(conn.user_id::text),hashtext(target));
    end if;
  end loop;
  for item in select value from jsonb_array_elements(entries) loop
    heading:=trim(item->>'title');
    body:=trim(item->>'content');
    topic:=nullif(lower(trim(item->>'memory_key')),'');
    if jsonb_typeof(item)<>'object' or item ?| array['id','version','space']
       or coalesce(heading,'')='' or coalesce(body,'')='' then
      blocked:=blocked+1; continue;
    end if;
    if item->>'kind'='status' then
      if coalesce(item->>'as_of','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        blocked:=blocked+1; continue;
      end if;
      body:='截至 '||(item->>'as_of')||'，'||body;
    end if;
    if exists(select from public.memories m where m.user_id=conn.user_id and m.space is not null
      and conn.space in ('both',m.space) and public.memory_key(conn.user_id,m.content)=public.memory_key(conn.user_id,body))
      or exists(select from public.fact_reviews r where r.owner_id=conn.user_id and conn.space in ('both',r.space)
      and public.memory_key(conn.user_id,r.content)=public.memory_key(conn.user_id,body)) then
      duplicates:=duplicates+1; continue;
    end if;
    select m.* into prior from public.memories m where m.user_id=conn.user_id and m.space is not null
      and conn.space in ('both',m.space) and
      (case when topic is not null and m.memory_key is not null then lower(m.memory_key)=topic
        else lower(m.title)=lower(heading) end)
      order by (m.memory_key is not null) desc,m.updated_at desc limit 1 for update;
    target:=prior.space;
    if target is null then
      select r.space into target from public.fact_reviews r where r.owner_id=conn.user_id
        and conn.space in ('both',r.space) and
        (case when topic is not null and r.memory_key is not null then lower(r.memory_key)=topic
          else lower(r.title)=lower(heading) end) order by r.created_at limit 1;
    end if;
    op:=case when prior.id is not null and position(prior.content in body)>0 and item->>'kind' is distinct from 'status' then 'merge'
             when target is not null then 'conflict' else 'add' end;
    if target is null then
      target:=case when conn.space<>'both' then conn.space
        when topic ~ '^(work|project|career)[.]' or item->>'category' in ('职业背景','当前项目','工作方法','工作偏好','项目经历') then 'work'
        else 'personal' end;
    end if;
    outcome:=public.submit_verified(actor,assistant,target,item||jsonb_build_object('operation',op),true);
    if outcome='blocked' then blocked:=blocked+1;
    elsif outcome='duplicate' then duplicates:=duplicates+1;
    elsif outcome<>'pending_approval' then raise exception 'Review required';
    elsif op='merge' then merges:=merges+1;
    elsif op='conflict' then conflicts:=conflicts+1;
    else additions:=additions+1;
    end if;
  end loop;
  summary:=jsonb_build_object('status','submitted','received',jsonb_array_length(entries),
    'new',additions,'merge',merges,'conflict',conflicts,'duplicates',duplicates,'blocked',blocked,
    'queued',additions+merges+conflicts);
  update public.agent_connections set last_migration=summary
    where user_id=conn.user_id and client_id=conn.client_id;
  return summary;
end $$;

revoke all on function public.verified_migrate_memories(uuid,text,jsonb) from public,anon,authenticated;
create or replace function public.migrate_memories(entries jsonb) returns jsonb
language sql security definer set search_path='' as $$
 select public.verified_migrate_memories(auth.uid(),auth.jwt()->>'client_id',entries)
$$;

create function public.assistant_key_call(secret text, action text, payload jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare
  conn public.agent_connections;
  result jsonb;
  removed_body text;
begin
  if secret is null or secret !~ '^yimo_sk_[a-f0-9]{64}$' then return null; end if;
  select c.* into conn from public.assistant_keys k join public.agent_connections c using(user_id,client_id)
    where k.digest=sha256(convert_to(secret,'UTF8')) and k.expires_at>clock_timestamp()
    for update of c;
  if not found then return null; end if;
  if action='check' then return 'true'::jsonb; end if;
  if payload::text ~* 'yimo_sk_' then raise exception 'Credential rejected'; end if;
  if action='status' then
    return jsonb_build_object('spaces',case when conn.space='both' then array['personal','work'] else array[conn.space] end,
      'import_allowed',conn.allow_import,'remaining',8-conn.initial_count,'review_required',true,
      'completed_spaces',case when conn.space='both' then conn.completed when conn.space=any(conn.completed) then array[conn.space] else '{}'::text[] end);
  elsif action='capture' then
    return public.verified_capture_fact(conn.user_id,conn.client_id,case when not (payload ? 'id') and not (payload ? 'space') and conn.space='both'
      then payload||'{"space":"personal"}'::jsonb else payload end);
  elsif action='import' then return public.verified_import_memories(conn.user_id,conn.client_id,payload->>'target',payload->'entries');
  elsif action='migration' then return public.verified_migrate_memories(conn.user_id,conn.client_id,payload->'entries');
  elsif action='read' then
    select coalesce(jsonb_agg(r),'[]'::jsonb) into result from (
      select id,title,content,category,space,source,version,updated_at,memory_key,type,tags,sensitive,core_override
      from public.memories m where m.user_id=conn.user_id and m.space is not null and conn.space in ('both',m.space)
        and (payload->>'space' is null or m.space=payload->>'space')
        and (payload->>'id' is null or m.id=(payload->>'id')::uuid)
        and concat_ws(' ',title,content,category,memory_key,array_to_string(tags,' ')) !~* 'yimo_sk_'
        and not public.has_credential(concat_ws(' ',title,content,category,memory_key,array_to_string(tags,' ')))
      order by updated_at desc,id limit 100 offset greatest(0,(payload->>'offset')::int)
    ) r;
    return result;
  elsif action='remove' then
    delete from public.memories m where m.user_id=conn.user_id and m.space is not null
      and conn.space in ('both',m.space) and m.source='MCP'
      and m.id=(payload->>'id')::uuid and m.version=(payload->>'version')::int
      returning jsonb_build_object('id',m.id),m.content into result,removed_body;
    if found then
      insert into public.memory_exclusions values(conn.user_id,public.memory_key(conn.user_id,removed_body)) on conflict do nothing;
    end if;
    return result;
  end if;
  raise exception 'Invalid action';
end $$;
revoke execute on function public.assistant_key_call(text,text,jsonb) from public,authenticated;
grant execute on function public.assistant_key_call(text,text,jsonb) to anon;
commit;
