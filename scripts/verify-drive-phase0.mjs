// Disposable probe only. No user file IDs accepted. Run with node --env-file=.env.local ...
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";

const base = "https://www.googleapis.com/drive/v3/files";
const upload = "https://www.googleapis.com/upload/drive/v3/files";
const marker = "<!-- yimo:id=" + randomUUID() + " -->";
const initial = "# 我的记忆\n\n## 你的习惯\n\n" + marker + "\n- ORIGINAL\n";
const edited = initial.replace("ORIGINAL", "USER-EDIT");
const stale = initial.replace("ORIGINAL", "STALE");
const matches = (a,b) => a && a === b;
if (process.argv.includes("--offline")) {
  let file = { version: "1", body: initial };
  const cached = file.version;
  const checked = matches(cached, file.version);
  file = {version:"2", body:edited};
  assert.equal(matches(cached, file.version),false);
  assert.equal(checked,true);
  const naive = checked ? stale : file.body;
  assert.equal(naive,stale);
  const conditional = matches(cached,file.version) ? stale : file.body;
  assert.equal(conditional,edited);
  console.log("Model only: preflight alone loses an intervening edit. Atomic precondition preserves it.");
  process.exit(0);
}
const token = process.env.YIMO_DRIVE_PROBE_TOKEN;
if (!token) throw Error("Missing YIMO_DRIVE_PROBE_TOKEN (temporary drive.file access token)");
async function request(url, method="GET", body, headers={}, allow412=false) {
  const response = await fetch(url, { method, body, redirect:"error", signal:AbortSignal.timeout(20000),
    headers:{ Authorization:"Bearer "+token, ...headers } });
  if (!response.ok && !(allow412 && response.status===412))
    throw Error(method+" Drive request failed: "+response.status);
  return response;
}
const json = {"Content-Type":"application/json"};
const created = await (await request(base,"POST",JSON.stringify({
  name:"Yimo-phase0-"+randomUUID()+".md", mimeType:"text/markdown"
}),json)).json();
assert.match(created.id,/^[a-zA-Z0-9_-]+$/);
const url = base+"/"+created.id;
const meta = async () => {
  const r = await request(url+"?fields=id,version,name,mimeType,webViewLink,trashed");
  const m = await r.json();
  assert.equal(m.id,created.id);
  assert.equal(m.trashed,false);
  assert.ok(m.version);
  return {...m,etag:r.headers.get("etag")};
};
const read = async () => (await request(url+"?alt=media")).text();
const write = (body,etag) => request(upload+"/"+created.id+"?uploadType=media","PATCH",body,
  {"Content-Type":"text/markdown",...(etag?{"If-Match":etag}:{})},true);
console.log("Disposable file:",created.id);
await write(initial);
const before = await meta();
assert.equal(await read(),initial);
if (process.env.PROBE_RACE === "1") {
  const external = await write(edited);
  assert.equal(external.ok,true);
} else {
console.log("Open",before.webViewLink,"in Markdown mode. Replace ORIGINAL with USER-EDIT only, wait for save and close.");
const rl = createInterface({input:process.stdin,output:process.stdout});
try { await rl.question("Press Return after saving: "); } finally { rl.close(); }
}
const after = await meta();
const body = await read();
console.log({hasOldTag:!!before.etag, hasNewTag:!!after.etag, tagChanged:before.etag!==after.etag,
  expectedFormatting:body.trim()===edited.trim(), markdownName:after.name.endsWith(".md"),
  sameId:after.id===before.id, mime:after.mimeType, markerPreserved:body.includes(marker),
  versionChanged:after.version!==before.version, editPresent:body.includes("USER-EDIT")});
assert.notEqual(before.version,after.version);
assert.equal(after.mimeType,"text/markdown");
assert.ok(after.name.endsWith(".md") && body.includes("USER-EDIT") && body.includes(marker));
if (!before.etag || !after.etag || before.etag===after.etag) {
  console.log("No distinct metadata ETags. Conditional write cannot rely on metadata.");
  if (process.env.PROBE_RACE !== "1") process.exit(1);
  const mediaTag = async () => {
    const r = await request(url+"?alt=media");
    await r.text();
    return r.headers.get("etag");
  };
  await write(initial);
  before.etag = await mediaTag();
  await write(edited);
  after.etag = await mediaTag();
  console.log("Distinct media ETags:",!!before.etag && !!after.etag && before.etag!==after.etag);
  assert.ok(before.etag && after.etag && before.etag!==after.etag);
  after.version = (await meta()).version;
  after.media = true;
}
// Only challenge a stale write on the exact synthetic content, never on unexpected user text.
assert.equal(body.trim(),edited.trim(),"Formatting changed. Inspect the probe manually.");
const rejected = await write(stale,before.etag);
console.log("Stale PATCH status:",rejected.status);
assert.equal(rejected.status,412,"Stale write was NOT rejected. Inspect disposable file.");
assert.equal(await read(),body);
const current = await meta();
assert.equal(current.version,after.version);
current.etag = after.etag;
assert.ok(current.etag);
assert.equal((await write(body+"\n- CONTROL\n",current.etag)).ok,true);
assert.equal(await read(),body+"\n- CONTROL\n");
console.log("Stale write rejected and current write succeeded. Test file retained for inspection.");
