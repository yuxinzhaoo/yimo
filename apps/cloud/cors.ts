import { site } from "./config";

const allowedOrigins = new Set([new URL(site).origin, "app://today"]);
const headers = [
  "Authorization",
  "Content-Type",
  "Accept",
  "MCP-Protocol-Version",
  "Mcp-Session-Id",
  "Last-Event-ID",
];
const allowedHeaders = new Set(headers.map((name) => name.toLowerCase()));

export function withCors(
  endpoint: "mcp" | "metadata",
  handler: (request: Request) => Response | Promise<Response>,
) {
  const methods = endpoint === "mcp" ? ["GET", "POST"] : ["GET"];
  return async (req: Request) => {
    const origin = req.headers.get("origin");
    const trusted = origin !== null && allowedOrigins.has(origin);
    const preflight = req.method === "OPTIONS";
    const vary = preflight
      ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
      : "Origin";
    function log(reason: string, status: number) {
      // Never log URLs with paths, credentials, request headers, or bodies.
      const source =
        origin === null
          ? "absent"
          : origin === "null"
            ? "null"
            : /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(:[0-9]+)?$/i.test(origin) &&
                origin.length < 150
              ? origin
              : "invalid";
      console.warn("Yimo connection", {
        endpoint,
        method: req.method,
        source,
        reason,
        status,
      });
    }
    if (origin !== null && !trusted) {
      log("origin_denied", 403);
      return new Response(null, { status: 403, headers: { Vary: vary } });
    }
    let res: Response;
    if (preflight) {
      const method = req.headers.get("access-control-request-method");
      const requested = req.headers.get("access-control-request-headers") || "";
      const denied =
        (method !== null && !methods.includes(method)) ||
        (requested &&
          requested
            .split(",")
            .some((h) => !allowedHeaders.has(h.trim().toLowerCase())));
      res = new Response(null, { status: denied ? 403 : 204 });
      if (!denied) {
        res.headers.set("Allow", [...methods, "OPTIONS"].join(", "));
        if (trusted) {
          res.headers.set("Access-Control-Allow-Methods", methods.join(", "));
          res.headers.set("Access-Control-Allow-Headers", headers.join(", "));
          res.headers.set("Access-Control-Max-Age", "600");
        }
      }
    } else {
      try {
        res = await handler(req);
      } catch {
        res = new Response(null, { status: 500 });
      }
    }
    if (res.status >= 400)
      log(
        preflight
          ? "preflight_denied"
          : res.status === 401
            ? req.headers.has("authorization")
              ? "auth_failed"
              : "auth_required"
            : res.status === 403
              ? "access_denied"
              : "request_failed",
        res.status,
      );
    const out = new Headers(res.headers);
    out.append("Vary", vary);
    if (trusted) {
      out.set("Access-Control-Allow-Origin", origin);
      out.set(
        "Access-Control-Expose-Headers",
        "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
      );
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: out,
    });
  };
}
