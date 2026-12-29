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

-- Only a matching live key can select the identity. Function-local GUCs are
-- restored on exit. No free-form SQL, user ID, client ID or owner operations.
create function public.assistant_key_call(secret text, action text, payload jsonb)
returns jsonb language plpgsql security definer set search_path=''
set "request.jwt.claims"='{}' set "request.jwt.claim.sub"='' set "request.jwt.claim"='' as $$
declare
  conn public.agent_connections;
  result jsonb;
begin
  if secret is null or secret !~ '^yimo_sk_[a-f0-9]{64}$' then return null; end if;
  select c.* into conn from public.assistant_keys k join public.agent_connections c using(user_id,client_id)
    where k.digest=sha256(convert_to(secret,'UTF8')) and k.expires_at>clock_timestamp()
    for update of c;
  if not found then return null; end if;
  if action='check' then return 'true'::jsonb; end if;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',conn.user_id,'client_id',conn.client_id,'role','authenticated')::text,true);
  perform set_config('request.jwt.claim.sub',conn.user_id::text,true);
  if auth.uid() is distinct from conn.user_id or (auth.jwt()->>'client_id') is distinct from conn.client_id
    then raise exception 'Invalid identity'; end if;
  if payload::text ~* 'yimo_sk_' then raise exception 'Credential rejected'; end if;
  if action='status' then return public.get_onboarding();
  elsif action='capture' then
    return public.capture_fact(case when not (payload ? 'id') and not (payload ? 'space') and conn.space='both'
      then payload||'{"space":"personal"}'::jsonb else payload end);
  elsif action='import' then return public.import_memories(payload->>'target',payload->'entries');
  elsif action='migration' then return public.migrate_memories(payload->'entries');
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
      returning jsonb_build_object('id',m.id) into result;
    return result;
  end if;
  raise exception 'Invalid action';
end $$;
revoke execute on function public.assistant_key_call(text,text,jsonb) from public,authenticated;
grant execute on function public.assistant_key_call(text,text,jsonb) to anon;
commit;
