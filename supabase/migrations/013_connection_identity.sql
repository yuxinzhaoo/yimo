begin;
alter table public.agent_connections
 add column nickname text check (length(trim(nickname)) between 1 and 48 and nickname !~ '[[:cntrl:]]'),
 add column last_tool_at timestamptz,
 add column identified_at timestamptz;

-- Bind the activity marker to the authenticated connection. Never accept an owner or client ID.
create function public.touch_connection(identify boolean,secret text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid; cid text; label text; stamp timestamptz:=clock_timestamp();
begin
 if secret is null then
  actor:=auth.uid(); cid:=auth.jwt()->>'client_id';
  if cid is null or cid like 'key:%' then return null; end if;
 else
  select user_id,client_id into actor,cid from public.assistant_keys
   where digest=sha256(convert_to(secret,'UTF8')) and expires_at>stamp;
 end if;
 update public.agent_connections set last_tool_at=greatest(last_tool_at,stamp),
  identified_at=case when identify then greatest(identified_at,stamp) else identified_at end
 where user_id=actor and client_id=cid returning nickname into label;
 if not found then return null; end if;
 if not coalesce(identify,false) then return 'true'::jsonb; end if;
 return jsonb_build_object('connection_code',left(regexp_replace(cid,'^key:',''),8),
   'nickname',label,'identified_at',stamp,'message','在 Yimo 的「连接助手」中按编号查找高亮连接。');
end $$;
revoke all on function public.touch_connection(boolean,text) from public;
grant execute on function public.touch_connection(boolean,text) to anon,authenticated;
commit;
