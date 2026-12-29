import { withCors } from "../../../../apps/cloud/cors";
import { site, url } from "../../../../apps/cloud/config";
function metadata() {
  if (!url) return new Response(null, { status: 503 });
  return Response.json({
    resource: site + "/mcp",
    authorization_servers: [url + "/auth/v1"],
    bearer_methods_supported: ["header"],
  });
}

export const GET = withCors("metadata",metadata);
export const OPTIONS = GET;
