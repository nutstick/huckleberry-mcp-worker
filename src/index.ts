/**
 * Huckleberry MCP server, as a Cloudflare Worker.
 *
 * A TypeScript port of bckenstler/py-huckleberry-mcp. The original is a Python
 * stdio server that reaches Firestore through the gRPC SDK, which Workers
 * cannot run; this version speaks the Firebase REST API over `fetch` and serves
 * MCP over Streamable HTTP at /mcp.
 *
 * The endpoint requires an owner-approved OAuth access token.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

import { Huckleberry } from "./huckleberry";
import { registerChildrenTools } from "./tools/children";
import { registerSleepTools } from "./tools/sleep";
import { registerFeedingTools } from "./tools/feeding";
import { registerPumpTools } from "./tools/pump";
import { registerDiaperTools } from "./tools/diaper";
import { registerGrowthTools } from "./tools/growth";
import { registerRecordTools } from "./tools/records";

import OAuthProvider, { insufficientScope, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { authHandler, fingerprint, SCOPE, type AuthEnv } from "./auth";

export interface Env extends AuthEnv {
  HUCKLEBERRY_TIMEZONE?: string;
}

function buildServer(env: Env): McpServer {
  const server = new McpServer({
    name: "huckleberry",
    version: "1.0.0",
  });

  const hb = new Huckleberry(
    env.HUCKLEBERRY_EMAIL,
    env.HUCKLEBERRY_PASSWORD,
    env.HUCKLEBERRY_TIMEZONE || "America/New_York",
  );

  registerChildrenTools(server, hb);
  registerSleepTools(server, hb);
  registerFeedingTools(server, hb);
  registerPumpTools(server, hb);
  registerDiaperTools(server, hb);
  registerGrowthTools(server, hb);
  registerRecordTools(server, hb);

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = env.OAUTH_ORIGIN;
    // Old URL tokens must never remain an alternative to signing in.
    if (url.pathname.startsWith("/mcp/")) return new Response("Not found", {status:404});
    if (url.origin !== origin) return new Response("Use the canonical Huckleberry domain", {status:421});
    if (["/authorize", "/register"].includes(url.pathname)) {
      const {success} = await env.AUTH_RATE_LIMIT.limit({key:`request:${request.headers.get("CF-Connecting-IP") || "local"}`});
      if (!success) return new Response("Too many requests", {status:429,headers:{"Retry-After":"60"}});
    }
    const provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: {
        async fetch(req, bindings, context) {
          if (new URL(req.url).pathname !== "/mcp") return new Response("Not found",{status:404});
          const auth = context as OAuthResourceContext<{ownerFingerprint: string}>;
          if (!auth.auth.scope.includes(SCOPE)) return insufficientScope(auth.auth,[SCOPE]);
          if (auth.props.ownerFingerprint !== await fingerprint(bindings.HUCKLEBERRY_EMAIL,bindings.HUCKLEBERRY_PASSWORD)) return new Response("Authorization expired",{status:401});
          return createMcpHandler(() => buildServer(bindings))(req,bindings,context);
        },
      },
      defaultHandler: authHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE,"offline_access"],
      requiredScopes: [SCOPE],
      resourceMetadata: {resource: `${origin}/mcp`,authorization_servers:[origin]},
      accessTokenTTL: 3600,
      refreshTokenTTL: 60 * 60 * 24 * 30,
    });
    return provider.fetch(request,env,ctx);
  },
};
