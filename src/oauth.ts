import type { Env, AccessTokenPayload } from "./types.ts";
import {
  isAllowedRedirectUri,
  randomToken,
  signAccessToken,
  timingSafeEqualStrings,
  verifyAccessToken,
  verifyPkceS256,
} from "./security.ts";

const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 60 * 60 * 24 * 90;
const AUTH_CODE_TTL_SEC = 300;
const CSRF_TTL_SEC = 600;

export function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function handleProtectedResourceMetadata(origin: string): Response {
  return jsonResponse({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["handoffs:read", "handoffs:write"],
    bearer_methods_supported: ["header"],
  });
}

export function handleAuthServerMetadata(origin: string): Response {
  return jsonResponse({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    scopes_supported: ["handoffs:read", "handoffs:write"],
  });
}

function renderConsentPage(params: {
  csrf: string;
  scope: string;
  redirectOrigin: string;
  repoLabel: string;
  error?: string;
}): Response {
  const errBanner = params.error
    ? `<p style="color:#b91c1c;background:#fee2e2;padding:10px 12px;border-radius:8px;margin:0 0 14px;font-size:14px;">${escapeHtml(params.error)}</p>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Gemini Vault Handoff MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; }
    .card { max-width: 440px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; box-shadow: 0 2px 10px rgba(15,23,42,0.06); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.5; color: #334155; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 16px 0 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; border: none; }
    .approve { background: #0f172a; color: #fff; }
    .deny { background: #e2e8f0; color: #0f172a; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize Gemini Vault Handoff MCP</h1>
    <p>Gemini is requesting scoped access to <code>${escapeHtml(params.repoLabel)}</code> (<code>Handoffs/</code> read/write; <code>Projects/</code> &amp; <code>Workflows/</code> read-only).</p>
    <p>Redirect destination: <code>${escapeHtml(params.redirectOrigin)}</code><br />Requested scope: <code>${escapeHtml(params.scope)}</code></p>
    ${errBanner}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}" />
      <label for="passphrase">Owner Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus />
      <div class="actions">
        <button class="approve" type="submit" name="decision" value="approve">Approve</button>
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com https://oauth-redirect-test.googleusercontent.com https://vertexaisearch.cloud.google.com https://gemini.google.com; frame-ancestors 'none'",
    },
  });
}

interface PendingAuth {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: string;
}

export async function handleAuthorizeGet(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const responseType = url.searchParams.get("response_type") ?? "";
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const codeChallenge = url.searchParams.get("code_challenge") ?? "";
  const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
  const scope = (url.searchParams.get("scope") ?? "handoffs:read handoffs:write").trim();

  if (responseType !== "code") {
    return jsonResponse({ error: "unsupported_response_type", error_description: "Only response_type=code is supported." }, 400);
  }
  if (!clientId || !(await timingSafeEqualStrings(clientId, env.OAUTH_CLIENT_ID))) {
    return jsonResponse({ error: "invalid_client", error_description: "Unknown client_id." }, 400);
  }
  if (!isAllowedRedirectUri(redirectUri)) {
    return jsonResponse({ error: "invalid_request", error_description: "redirect_uri is not on the Google OAuth allowlist." }, 400);
  }
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    return jsonResponse({ error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required." }, 400);
  }

  const csrf = randomToken(24);
  const pending: PendingAuth = {
    clientId,
    redirectUri,
    state,
    codeChallenge,
    scope: scope || "handoffs:read handoffs:write",
  };
  await env.OAUTH_KV.put(`csrf:${csrf}`, JSON.stringify(pending), { expirationTtl: CSRF_TTL_SEC });

  return renderConsentPage({
    csrf,
    scope: pending.scope,
    redirectOrigin: new URL(redirectUri).origin,
    repoLabel: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
  });
}

export async function handleAuthorizePost(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const csrf = String(form.get("csrf") ?? "");
  const decision = String(form.get("decision") ?? "deny");
  const passphrase = String(form.get("passphrase") ?? "");

  if (!csrf) {
    return jsonResponse({ error: "invalid_request", error_description: "Missing authorization session." }, 400);
  }
  const pending = (await env.OAUTH_KV.get(`csrf:${csrf}`, "json")) as PendingAuth | null;
  if (!pending) {
    // A repeated submission of an already approved form (double click, reload,
    // or Back) should return to the same Google callback instead of an error.
    const completed = (await env.OAUTH_KV.get(`approved:${csrf}`, "json")) as { location: string } | null;
    if (completed?.location) {
      const target = new URL(completed.location);
      if (isAllowedRedirectUri(`${target.origin}${target.pathname}`)) {
        return Response.redirect(completed.location, 302);
      }
    }
    return jsonResponse({ error: "invalid_request", error_description: "Authorization session expired. Please restart linking from Gemini." }, 400);
  }

  if (decision !== "approve") {
    await env.OAUTH_KV.delete(`csrf:${csrf}`);
    const redir = new URL(pending.redirectUri);
    redir.searchParams.set("error", "access_denied");
    if (pending.state) redir.searchParams.set("state", pending.state);
    return Response.redirect(redir.toString(), 302);
  }

  const passOk = await timingSafeEqualStrings(passphrase, env.OWNER_PASSPHRASE);
  if (!passOk) {
    // Rotate CSRF token on failed attempt
    await env.OAUTH_KV.delete(`csrf:${csrf}`);
    const nextCsrf = randomToken(24);
    await env.OAUTH_KV.put(`csrf:${nextCsrf}`, JSON.stringify(pending), { expirationTtl: CSRF_TTL_SEC });
    return renderConsentPage({
      csrf: nextCsrf,
      scope: pending.scope,
      redirectOrigin: new URL(pending.redirectUri).origin,
      repoLabel: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
      error: "Invalid passphrase. Please try again.",
    });
  }

  const code = randomToken(32);
  await env.OAUTH_KV.put(
    `code:${code}`,
    JSON.stringify({
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
    }),
    { expirationTtl: AUTH_CODE_TTL_SEC },
  );

  const redir = new URL(pending.redirectUri);
  redir.searchParams.set("code", code);
  if (pending.state) redir.searchParams.set("state", pending.state);
  // Remember the result before removing the session so a repeated submission
  // of this form can follow the same redirect.
  await env.OAUTH_KV.put(
    `approved:${csrf}`,
    JSON.stringify({ location: redir.toString() }),
    { expirationTtl: AUTH_CODE_TTL_SEC },
  );
  await env.OAUTH_KV.delete(`csrf:${csrf}`);
  return Response.redirect(redir.toString(), 302);
}

async function parseTokenRequestBody(request: Request): Promise<Record<string, string>> {
  const ct = request.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const obj = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

async function authenticateOAuthClient(
  request: Request,
  body: Record<string, string>,
  env: Env,
): Promise<{ ok: true; clientId: string } | { ok: false }> {
  let clientId = body.client_id ?? "";
  let clientSecret = body.client_secret ?? "";

  const authHeader = request.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Basic ")) {
    try {
      const decoded = atob(authHeader.slice(6).trim());
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, sep));
        clientSecret = decodeURIComponent(decoded.slice(sep + 1));
      }
    } catch {
      return { ok: false };
    }
  }

  if (!clientId || !clientSecret) return { ok: false };
  const [idOk, secretOk] = await Promise.all([
    timingSafeEqualStrings(clientId, env.OAUTH_CLIENT_ID),
    timingSafeEqualStrings(clientSecret, env.OAUTH_CLIENT_SECRET),
  ]);
  if (!idOk || !secretOk) return { ok: false };
  return { ok: true, clientId };
}

export async function handleTokenPost(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await parseTokenRequestBody(request);
  const clientAuth = await authenticateOAuthClient(request, body, env);
  if (!clientAuth.ok) {
    return jsonResponse(
      { error: "invalid_client", error_description: "Invalid OAuth client credentials." },
      401,
      { "WWW-Authenticate": 'Basic realm="oauth"' },
    );
  }

  const grantType = body.grant_type ?? "";

  if (grantType === "authorization_code") {
    const code = body.code ?? "";
    const redirectUri = body.redirect_uri ?? "";
    const codeVerifier = body.code_verifier ?? "";
    if (!code || !redirectUri || !codeVerifier) {
      return jsonResponse({ error: "invalid_request", error_description: "code, redirect_uri, and code_verifier are required." }, 400);
    }

    const stored = (await env.OAUTH_KV.get(`code:${code}`, "json")) as {
      clientId: string;
      redirectUri: string;
      codeChallenge: string;
      scope: string;
    } | null;

    // Single-use code: always delete immediately
    await env.OAUTH_KV.delete(`code:${code}`);

    if (!stored) {
      return jsonResponse({ error: "invalid_grant", error_description: "Authorization code invalid or expired." }, 400);
    }
    if (stored.clientId !== clientAuth.clientId || stored.redirectUri !== redirectUri) {
      return jsonResponse({ error: "invalid_grant", error_description: "Client or redirect_uri mismatch." }, 400);
    }
    const pkceOk = await verifyPkceS256(codeVerifier, stored.codeChallenge);
    if (!pkceOk) {
      return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
    }

    const now = Math.floor(Date.now() / 1000);
    const accessToken = await signAccessToken(
      {
        jti: randomToken(16),
        sub: "owner",
        client_id: clientAuth.clientId,
        scope: stored.scope,
        aud: `${origin}/mcp`,
        iat: now,
        exp: now + ACCESS_TOKEN_TTL_SEC,
      },
      env.TOKEN_SIGNING_SECRET,
    );

    const refreshToken = randomToken(36);
    await env.OAUTH_KV.put(
      `refresh:${refreshToken}`,
      JSON.stringify({ clientId: clientAuth.clientId, scope: stored.scope }),
      { expirationTtl: REFRESH_TOKEN_TTL_SEC },
    );

    return jsonResponse({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: stored.scope,
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = body.refresh_token ?? "";
    if (!refreshToken) {
      return jsonResponse({ error: "invalid_request", error_description: "refresh_token is required." }, 400);
    }
    const stored = (await env.OAUTH_KV.get(`refresh:${refreshToken}`, "json")) as {
      clientId: string;
      scope: string;
    } | null;
    if (!stored || stored.clientId !== clientAuth.clientId) {
      return jsonResponse({ error: "invalid_grant", error_description: "Refresh token invalid or revoked." }, 400);
    }

    // Persistent Linking (Google Connected Apps recommendation): keep same refresh token and extend TTL
    await env.OAUTH_KV.put(`refresh:${refreshToken}`, JSON.stringify(stored), {
      expirationTtl: REFRESH_TOKEN_TTL_SEC,
    });

    const now = Math.floor(Date.now() / 1000);
    const accessToken = await signAccessToken(
      {
        jti: randomToken(16),
        sub: "owner",
        client_id: clientAuth.clientId,
        scope: stored.scope,
        aud: `${origin}/mcp`,
        iat: now,
        exp: now + ACCESS_TOKEN_TTL_SEC,
      },
      env.TOKEN_SIGNING_SECRET,
    );

    return jsonResponse({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: stored.scope,
    });
  }

  return jsonResponse({ error: "unsupported_grant_type", error_description: "Use authorization_code or refresh_token." }, 400);
}

export async function handleRevokePost(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await parseTokenRequestBody(request);
  const clientAuth = await authenticateOAuthClient(request, body, env);
  if (!clientAuth.ok) {
    return jsonResponse(
      { error: "invalid_client", error_description: "Invalid OAuth client credentials." },
      401,
      { "WWW-Authenticate": 'Basic realm="oauth"' },
    );
  }

  const token = body.token ?? "";
  if (token) {
    await env.OAUTH_KV.delete(`refresh:${token}`);
    const payload = await verifyAccessToken(token, env.TOKEN_SIGNING_SECRET, `${origin}/mcp`);
    if (payload) {
      const remaining = Math.max(payload.exp - Math.floor(Date.now() / 1000), 60);
      await env.OAUTH_KV.put(`revoked:${payload.jti}`, "1", { expirationTtl: remaining });
    }
  }
  return jsonResponse({ revoked: true }, 200);
}

export async function authenticateBearerRequest(
  request: Request,
  env: Env,
  origin: string,
): Promise<{ ok: true; payload: AccessTokenPayload } | { ok: false; response: Response }> {
  const auth = request.headers.get("authorization") ?? "";
  const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;

  if (!auth.startsWith("Bearer ")) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "unauthorized", error_description: "Missing Bearer access token." },
        401,
        { "WWW-Authenticate": challenge },
      ),
    };
  }

  const token = auth.slice(7).trim();
  const payload = await verifyAccessToken(token, env.TOKEN_SIGNING_SECRET, `${origin}/mcp`);
  if (!payload) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "invalid_token", error_description: "Access token is invalid or expired." },
        401,
        { "WWW-Authenticate": `${challenge}, error="invalid_token"` },
      ),
    };
  }

  const revoked = await env.OAUTH_KV.get(`revoked:${payload.jti}`, "text");
  if (revoked) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "invalid_token", error_description: "Access token has been revoked." },
        401,
        { "WWW-Authenticate": `${challenge}, error="invalid_token"` },
      ),
    };
  }

  return { ok: true, payload };
}
