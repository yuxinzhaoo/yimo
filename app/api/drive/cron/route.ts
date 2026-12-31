import { timingSafeEqual } from "node:crypto";
import { syncBatch } from "../../../../apps/cloud/workspace";
import { local } from "../../../../apps/cloud/config";
export const maxDuration = 60;
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const token = Buffer.from(req.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + secret);
  if (
    local ||
    !secret ||
    secret.length < 32 ||
    expected.length !== token.length ||
    !timingSafeEqual(expected, token)
  )
    return new Response(null, { status: 401 });
  try {
    return Response.json(await syncBatch(), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}
