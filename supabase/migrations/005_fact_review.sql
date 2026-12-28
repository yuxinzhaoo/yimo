begin;
alter table public.agent_connections add column initial_count int not null default 0
  check(initial_count between 0 and 8);
alter table public.memories add column sensitive boolean not null default false;

-- Only the owner can read drafts. Agents may submit, but cannot approve or
-- retrieve the drafts, even with direct access to PostgREST.
create table public.fact_reviews(
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users on delete cascade,
  client_id text not null,
  space text not null check(space in ('personal','work')),
  title text not null check(length(trim(title)) between 1 and 120),
  category text not null check(length(trim(category)) between 1 and 32),
  content text not null check(length(trim(content)) between 1 and 12000),
  sensitive boolean not null,
  original uuid references public.memories on delete cascade,
  expected int,
  created_at timestamptz not null default clock_timestamp()
);
create index fact_review_owner on public.fact_reviews(owner_id,space,created_at);
alter table public.fact_reviews enable row level security;
revoke all on public.fact_reviews from public,anon,authenticated;
grant select on public.fact_reviews to authenticated;
create policy read_reviews on public.fact_reviews for select to authenticated
  using(owner_id=auth.uid() and not (auth.jwt() ? 'client_id'));

-- Prevent bypassing review via the old writer or direct agent CRUD.
revoke execute on function public.suggest_profile_edit(uuid,int,jsonb) from authenticated;
create policy owner_insert on public.memories as restrictive for insert to authenticated
  with check(not (auth.jwt() ? 'client_id'));
create policy owner_update on public.memories as restrictive for update to authenticated
  using(not (auth.jwt() ? 'client_id'));

create function public.is_sensitive_fact(body text) returns boolean
language sql immutable set search_path='' as $$
 select body ~* '(健康|病史|就医|确诊|血压|血糖|焦虑症|糖尿病|心理咨询|医保|手术费|薪水|月薪|欠款|房贷|还款|理财|股票|恋人|恋情|对象是|妻子|丈夫|分手|结婚|婚恋|选举|政治倾向|民主党|共和党|medical|therapy|depression|anxiety|diabet|mortgage|bank account|girlfriend|boyfriend|married|spouse|election|democrat|republican|疾病|治疗|诊断|抑郁|焦虑|药物|服药|过敏|怀孕|手术|财务|资产|负债|收入|薪资|工资|年薪|存款|投资|贷款|感情|恋爱|伴侣|婚姻|离婚|配偶|男友|女友|政治|党派|政党|投票|health|diagnos|medication|allerg|salary|income|debt|financ|romantic|relationship|partner|politic|vot(e|ing))'
$$;
create function public.has_credential(body text) returns boolean
language sql immutable set search_path='' as $$
 select body ~* '(密码|口令|验证码|私钥|密钥|助记词|令牌|密码是|凭证|银行卡号|信用卡号|安全码|动态码|授权码|password|passcode|passwd|passphrase|pin[ :=]+[0-9]|access[ _-]?key|AKIA[A-Z0-9]{16}|otpauth://|://[^ /:]+:[^ /]+@|api[ _-]?key|secret|bearer[[:space:]]|token|private key|recovery code|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.)'
$$;

create or replace function public.get_onboarding() returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('spaces',case when space='both' then array['personal','work'] else array[space] end,
    'import_allowed',allow_import,'remaining',8-initial_count,'review_required',true,
    'completed_spaces',case when space='both' then completed when space=any(completed) then array[space] else '{}'::text[] end)
  from public.agent_connections where user_id=auth.uid() and client_id=auth.jwt()->>'client_id'
$$;

-- Internal helper. Both callers lock the connection and validate its scope.
create function public.submit_fact(target text, fact jsonb, initial boolean) returns text
language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid();
  heading text:=trim(fact->>'title');
  body text:=trim(fact->>'content');
  section text:=coalesce(trim(fact->>'category'),'其他');
  combined text:=concat_ws(' ',heading,section,body);
  marked boolean:=coalesce((fact->>'sensitive')::boolean,false) or public.is_sensitive_fact(combined);
  prior public.memories;
  fact_key bytea:=public.memory_key(uid,body);
begin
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
  if fact ? 'id' then
    select * into strict prior from public.memories
      where user_id=uid and space=target and id=(fact->>'id')::uuid and version=(fact->>'version')::int for update;
    heading:=prior.title;
  else
    select * into prior from public.memories where user_id=uid and space=target
      and lower(title)=lower(heading) order by updated_at desc limit 1 for update;
  end if;
  if exists(select from public.memories where user_id=uid and space=target
    and public.memory_key(uid,content)=fact_key) then return 'duplicate'; end if;
  if exists(select from public.fact_reviews where owner_id=uid and space=target
    and public.memory_key(uid,content)=fact_key) then return 'duplicate'; end if;
  if initial or marked or prior.id is not null or exists(select from public.fact_reviews
    where owner_id=uid and space=target and lower(title)=lower(heading)) then
    insert into public.fact_reviews(owner_id,client_id,space,title,category,content,sensitive,original,expected)
      values(uid,auth.jwt()->>'client_id',target,heading,section,body,marked or coalesce(prior.sensitive,false),prior.id,prior.version);
    return 'pending_approval';
  end if;
  insert into public.memories(user_id,space,title,content,category) values(uid,target,heading,body,section);
  return 'saved';
end $$;
revoke execute on function public.submit_fact(text,jsonb,boolean) from public,anon,authenticated;

create or replace function public.import_memories(target text, entries jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  conn public.agent_connections;
  item jsonb;
  queued int:=0;
begin
  select * into strict conn from public.agent_connections
    where user_id=auth.uid() and client_id=auth.jwt()->>'client_id' for update;
  if target is null or target not in ('personal','work') or conn.space not in ('both',target)
    or not conn.allow_import then raise exception 'Import denied'; end if;
  if target=any(conn.completed) then return jsonb_build_object('status','already_submitted','queued',0); end if;
  if entries is null or jsonb_typeof(entries)<>'array' or jsonb_array_length(entries) not between 1 and 8
    or exists(select from jsonb_array_elements(entries) e where e ? 'id')
    then raise exception 'Invalid batch'; end if;
  for item in select value from jsonb_array_elements(entries) loop
    if public.submit_fact(target,item,true)='pending_approval' then queued:=queued+1; end if;
  end loop;
  if conn.initial_count+queued>8 then raise exception 'At most eight across spaces'; end if;
  update public.agent_connections set completed=array_append(completed,target),initial_count=initial_count+queued
    where user_id=conn.user_id and client_id=conn.client_id;
  return jsonb_build_object('status','submitted','queued',queued,'remaining',8-conn.initial_count-queued);
end $$;

create function public.capture_fact(fact jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare conn public.agent_connections; target text;
begin
  select * into strict conn from public.agent_connections
    where user_id=auth.uid() and client_id=auth.jwt()->>'client_id' for update;
  if fact ? 'id' then
    select space into strict target from public.memories where id=(fact->>'id')::uuid and user_id=auth.uid();
  else target:=coalesce(fact->>'space',conn.space); end if;
  if target is null or target not in ('personal','work') or conn.space not in ('both',target)
    then raise exception 'Unauthorized space'; end if;
  return jsonb_build_object('status',public.submit_fact(target,fact,false));
end $$;
revoke execute on function public.capture_fact(jsonb) from public,anon;
grant execute on function public.capture_fact(jsonb) to authenticated;

create function public.decide_fact(review_id uuid, decision text, edited text, seen_id uuid, seen_version int)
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
  perform pg_advisory_xact_lock(hashtext(uid::text),hashtext(candidate.space));
  select * into strict candidate from public.fact_reviews where owner_id=uid and id=review_id for update;
  if decision='reject' then
    insert into public.memory_exclusions values(uid,public.memory_key(uid,candidate.content)) on conflict do nothing;
    delete from public.fact_reviews where owner_id=uid and id=review_id;
    return 'rejected';
  end if;
  if decision is distinct from 'keep' then raise exception 'Invalid decision'; end if;
  body:=trim(coalesce(edited,candidate.content));
  if public.has_credential(body) then raise exception 'Credential rejected'; end if;
  select * into current_fact from public.memories where user_id=uid and space=candidate.space
    and (id=candidate.original or (candidate.original is null and lower(title)=lower(candidate.title)))
    order by updated_at desc limit 1 for update;
  if candidate.original is not null and current_fact.id is null then
    raise exception 'Original moved or deleted';
  end if;
  if current_fact.id is distinct from seen_id or current_fact.version is distinct from seen_version
    then raise exception 'Refresh before deciding'; end if;
  if current_fact.id is null then
    insert into public.memories(user_id,space,title,content,category,sensitive)
      values(uid,candidate.space,candidate.title,body,candidate.category,candidate.sensitive or public.is_sensitive_fact(body))
      returning id,version into saved_id,saved_version;
  else
    update public.memories set content=body,category=candidate.category,
      sensitive=candidate.sensitive or public.is_sensitive_fact(body)
      where user_id=uid and id=current_fact.id returning id,version into saved_id,saved_version;
  end if;
  delete from public.fact_reviews where owner_id=uid and space=candidate.space
    and (id=review_id or public.memory_key(uid,content)=public.memory_key(uid,body));
  update public.fact_reviews set original=saved_id,expected=saved_version
    where owner_id=uid and space=candidate.space and lower(title)=lower(candidate.title);
  return 'kept';
end $$;
revoke execute on function public.decide_fact(uuid,text,text,uuid,int) from public,anon;
grant execute on function public.decide_fact(uuid,text,text,uuid,int) to authenticated;
-- Cloud recall requires a specific topic. Owner profile listing is independent.
create function public.recall_facts(needle text, target text, max_rows int)
returns setof public.memories language sql stable security invoker set search_path='' as $$
  with term as (select lower(trim(needle)) as q)
  select m.* from public.memories m cross join term
  where length(q) between 1 and 120 and (target is null or m.space=target)
    and not public.has_credential(concat_ws(' ',m.title,m.content,m.category))
    and (strpos(lower(m.title),q)>0 or strpos(lower(m.content),q)>0
      or (not m.sensitive and strpos(lower(m.category),q)>0))
  order by (lower(m.title)=q) desc, (strpos(lower(m.title),q)>0) desc,
    (strpos(lower(m.content),q)>0) desc, m.updated_at desc, m.id
  limit greatest(1,least(max_rows,30))
$$;
revoke execute on function public.recall_facts(text,text,int) from public,anon;
grant execute on function public.recall_facts(text,text,int) to authenticated;
commit;
