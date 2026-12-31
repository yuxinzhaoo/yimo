import type { Store } from "../../packages/memory-core";
import { recallDocument } from "../../packages/storage/drive/document";
import type { Run } from "../../packages/file-core";
import type { keyClient } from "./key-client";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServer } from "../../packages/mcp-server";
import { postgres, onboarding } from "../../packages/storage/postgres";

export async function handle(
  req: Request,
  db: SupabaseClient,
  access?: ReturnType<typeof keyClient>,
  files?: Run & { document?: () => Promise<{ content: string }> },
) {
  const base: Pick<Store, "read" | "remove" | "byId"> = access?.store ?? {
    ...postgres(db),
    async remove({ id, version }) {
      const { data, error } = await db.rpc("request_forget", {
        entry: id,
        revision: version,
      });
      if (error || !data) throw Error("Review request failed");
      return data;
    },
  };
  const document = files?.document;
  const server = createServer(
    document
      ? {
          ...base,
          async read(_query, _limit, space) {
            const { content } = await document();
            const rows = await base.read("");
            return recallDocument(content, rows).filter(
              (row) => !space || row.space === space,
            );
          },
        }
      : base,
    false,
    access?.operations ?? onboarding(db),
    files,
    access?.activity ??
      (async (identify) => {
        const { data, error } = await db.rpc("touch_connection", { identify });
        if (error || !data) throw Error("Unknown connection");
        return data;
      }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
