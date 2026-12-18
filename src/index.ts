import type { Env } from "./types.ts";
import {
  authenticateBearerRequest,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleAuthServerMetadata,
  handleProtectedResourceMetadata,
  handleRevokePost,
  handleTokenPost,
  jsonResponse,
} from "./oauth.ts";
import { handleMcpPost } from "./mcp.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (path === "/health" && method === "GET") {
      return jsonResponse({ ok: true, service: "gemini-vault-handoff-mcp" });
    }

    if (
      (path === "/.well-known/oauth-protected-resource" ||
        path === "/.well-known/oauth-protected-resource/mcp") &&
      method === "GET"
    ) {
      return handleProtectedResourceMetadata(origin);
    }

    if (
      (path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/openid-configuration") &&
      method === "GET"
    ) {
      return handleAuthServerMetadata(origin);
    }

    if (path === "/oauth/authorize") {
      if (method === "GET") return handleAuthorizeGet(request, env);
      if (method === "POST") return handleAuthorizePost(request, env);
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
    }

    if (path === "/oauth/token") {
      if (method === "POST") return handleTokenPost(request, env, origin);
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    }

    if (path === "/oauth/revoke") {
      if (method === "POST") return handleRevokePost(request, env, origin);
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    }

    if (path === "/mcp") {
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Allow: "POST, DELETE, OPTIONS" },
        });
      }
      if (method === "DELETE") {
        const auth = await authenticateBearerRequest(request, env, origin);
        if (!auth.ok) return auth.response;
        return new Response(null, { status: 200 });
      }
      if (method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, DELETE, OPTIONS" });
      }

      const auth = await authenticateBearerRequest(request, env, origin);
      if (!auth.ok) return auth.response;
      return handleMcpPost(request, env);
    }

    return jsonResponse({ error: "not_found" }, 404);
  },
};
