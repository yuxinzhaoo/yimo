import type { keyClient } from "./key-client";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServer } from "../../packages/mcp-server";
import { postgres, onboarding } from "../../packages/storage/postgres";

export async function handle(
  req: Request,
  db: SupabaseClient,
  access?: ReturnType<typeof keyClient>,
) {
  const server = createServer(
    access?.store ?? postgres(db),
    false,
    access?.operations ?? onboarding(db),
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
