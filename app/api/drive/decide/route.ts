import { after } from "next/server";
import { z } from "zod";
import { owner } from "../../../../apps/cloud/drive";
import { local } from "../../../../apps/cloud/config";
import { syncApproved } from "../../../../apps/cloud/workspace";
export const maxDuration = 60;
const schema = z
  .object({
    review_id: z.string().uuid(),
    decision: z.enum(["keep", "personal", "reject", "delete"]),
    edited: z.string().max(12000).nullable(),
    seen_id: z.string().uuid().nullable(),
    seen_version: z.number().int().positive().nullable(),
  })
  .strict();
export async function POST(req: Request) {
  if (local) return new Response(null, { status: 404 });
  const session = await owner(
    /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "",
  ).catch(() => null);
  if (!session) return new Response(null, { status: 401 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const { data, error } = await session.db.rpc("decide_fact", parsed.data);
  if (error) return new Response(null, { status: 409 });
  if (data === "kept" || data === "deleted") {
    after(async () => {
      for (let i = 0; i < 3; i++) {
        try {
          await syncApproved(session.uid);
          return;
        } catch {
          if (i < 2)
            await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1)));
        }
      }
      console.warn("Drive sync deferred to scheduled retry");
    });
  }
  return Response.json({ status: data });
}
