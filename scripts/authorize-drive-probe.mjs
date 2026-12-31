import http from 'node:http';
import {randomBytes,createHash} from 'node:crypto';
const client_id=process.env.PROBE_CLIENT_ID, client_secret=process.env.PROBE_CLIENT_SECRET;
if (!client_secret||!client_id) throw Error("Missing probe credentials");
delete process.env.PROBE_CLIENT_SECRET;
const random=()=>randomBytes(32).toString('base64url');
const state=random(), verifier=random(), start=random();
const redirect_uri='http://localhost:3000/api/drive/callback';
const scope='https://www.googleapis.com/auth/drive.file';
const server=http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('Content-Type','text/plain; charset=utf-8');
 if(req.headers.host!=='localhost:3000'||req.method!=='GET')return res.writeHead(403).end();
 const {pathname,searchParams:q}=new URL(req.url,redirect_uri);
 if(pathname==='/'+start){
  const params=new URLSearchParams({client_id,redirect_uri,scope,response_type:'code',state,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
  return res.writeHead(302,{'Set-Cookie':'probe='+state+'; HttpOnly; SameSite=Lax; Path=/api/drive/callback; Max-Age=900', Location:'https://accounts.google.com/o/oauth2/v2/auth?'+params}).end();
 }
 if(pathname!=='/api/drive/callback'||q.get('state')!==state||!req.headers.cookie?.split('; ').includes('probe='+state))return res.writeHead(403).end();
 if(!q.has('code'))return res.end('未授权，未写入文件。');
 try{
 const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({code:q.get('code'),client_id,client_secret,redirect_uri,code_verifier:verifier,grant_type:'authorization_code'})});
 const data=await r.json();
 if(!r.ok||!data.access_token||data.scope!==scope) throw Error('scope or auth');
 process.env.YIMO_DRIVE_PROBE_TOKEN=data.access_token;
 }catch{return res.end('授权未完成，请返回聊天。')}
 res.end('授权成功，请回到聊天继续测试。');
 server.close();
 clearTimeout(timer);
 try {await import('./verify-drive-phase0.mjs')}catch(e){console.error("Probe stopped:",e.stack?.match(/verify-drive-phase0[.]mjs:[0-9]+/)?.[0],e.name,e.cause?.code||e.code||"",e.message?.match(/^(GET|POST|PATCH) Drive request failed: [0-9]+$/)?.[0]||"");process.exitCode=1}
});
const timer=setTimeout(()=>server.close(),3600000);
server.listen(3000,'127.0.0.1',()=>console.log('http://localhost:3000/'+start));
