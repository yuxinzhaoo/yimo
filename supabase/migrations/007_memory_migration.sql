begin;
alter table public.agent_connections add column last_migration jsonb;

-- Separate path: never mutates initial_count/completed or writes live facts.
create function public.migrate_memories(entries jsonb) returns jsonb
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
    where user_id=auth.uid() and client_id=auth.jwt()->>'client_id' for update;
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
    outcome:=public.submit_fact(target,item||jsonb_build_object('operation',op),true);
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
revoke execute on function public.migrate_memories(jsonb) from public,anon;
grant execute on function public.migrate_memories(jsonb) to authenticated;
commit;
