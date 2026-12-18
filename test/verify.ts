import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { base64UrlEncode, sha256Bytes, utf8ToBase64, base64ToUtf8 } from "../src/security.ts";

class MemoryKV {
  store = new Map();
  async get(key, type = "text") {
    const val = this.store.get(key);
    if (val === undefined) return null;
    return type === "json" ? JSON.parse(val) : val;
  }
  async put(key, value) {
    this.store.set(key, value);
  }
  async delete(key) {
    this.store.delete(key);
  }
}

const ORIGIN = "https://gemini-vault-handoff-mcp.example.workers.dev";
const kv = new MemoryKV();

const env = {
  OAUTH_KV: kv,
  GITHUB_OWNER: "example-owner",
  GITHUB_REPO: "example-vault",
  GITHUB_BRANCH: "main",
  GITHUB_TOKEN: "test-gh-token",
  OAUTH_CLIENT_ID: "test-client-id",
  OAUTH_CLIENT_SECRET: "test-client-secret",
  OWNER_PASSPHRASE: "test-owner-passphrase",
  TOKEN_SIGNING_SECRET: "test-signing-secret-32-bytes-minimum",
};

// Mock GitHub repo state
const repoFiles = new Map([
  [
    "Handoffs/jarvis/2026-12-18-existing.md",
    {
      sha: "sha-existing-1",
      type: "file",
      content: [
        "---",
        "to: jarvis",
        "from: gemini",
        "status: open",
        "due: 2026-12-18",
        "done-when: Sample done criteria",
        "created: 2026-12-18 10:00 ET",
        "tags:",
        "  - type/handoff",
        "  - status/active",
        "  - agent/shared",
        "---",
        "# Existing Handoff",
        "",
        "## Brief",
        "Original brief line.",
        "",
        "## Response",
        "- **2026-12-18 10:15 ET (jarvis):** First response.",
        "",
      ].join("\n"),
    },
  ],
  [
    "Handoffs/coder/2026-12-17-done-note.md",
    {
      sha: "sha-done-1",
      type: "file",
      content: "---\nto: coder\nfrom: owner\nstatus: done\ndue: 2026-12-17\ndone-when: Done\ncreated: 2026-12-17 09:00 ET\n---\n# Done Note\n\n## Brief\nDone.\n\n## Response\nCompleted.\n",
    },
  ],
  [
    "Projects/FLBoatingHub.md",
    { sha: "sha-proj-1", type: "file", content: "# FLBoatingHub\nRead-only project hub.\n" },
  ],
  [
    "Workflows/Jarvis Handoff Protocol.md",
    { sha: "sha-wf-1", type: "file", content: "# Jarvis Handoff Protocol\nRead-only workflow.\n" },
  ],
  [
    "Handoffs/jarvis/2026-12-18-symlink.md",
    { sha: "sha-sym-1", type: "symlink", content: "../../etc/passwd" },
  ],
]);

let injectConflictOnce = true;

// Unique blob SHAs for files written by the mock, so two writes in the same millisecond never share a SHA.
let mockShaCounter = 0;

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method || "GET").toUpperCase();

  if (url.includes("/git/trees/")) {
    const tree = [];
    for (const [path, f] of repoFiles.entries()) {
      tree.push({
        path,
        sha: f.sha,
        type: "blob",
        mode: f.type === "symlink" ? "120000" : "100644",
      });
    }
    return new Response(JSON.stringify({ tree }), { status: 200 });
  }

  if (url.endsWith("/graphql") && method === "POST") {
    const { query } = JSON.parse(init.body);
    const matches = [...query.matchAll(/(f\d+): object\(oid: "([^"]+)"\)/g)];
    const repo = {};
    for (const [, alias, oid] of matches) {
      const found = [...repoFiles.values()].find((f) => f.sha === oid);
      repo[alias] = found ? { text: found.content } : null;
    }
    return new Response(JSON.stringify({ data: { repository: repo } }), { status: 200 });
  }

  const contentsPrefix = "https://api.github.com/repos/example-owner/example-vault/contents/";
  if (url.startsWith(contentsPrefix)) {
    const rawPath = url.slice(contentsPrefix.length).split("?")[0];
    const path = rawPath.split("/").map(decodeURIComponent).join("/");

    if (method === "GET") {
      const file = repoFiles.get(path);
      if (!file) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(
        JSON.stringify({
          type: file.type,
          sha: file.sha,
          content: utf8ToBase64(file.content),
          encoding: "base64",
        }),
        { status: 200 },
      );
    }

    if (method === "PUT") {
      const body = JSON.parse(init.body);
      const existing = repoFiles.get(path);
      if (!body.sha) {
        if (existing) {
          return new Response(JSON.stringify({ message: "Invalid request. sha wasn't supplied." }), { status: 422 });
        }
        const newSha = "sha-created-" + ++mockShaCounter;
        repoFiles.set(path, { sha: newSha, type: "file", content: base64ToUtf8(body.content) });
        return new Response(JSON.stringify({ commit: { sha: "commit-create-1" }, content: { sha: newSha } }), { status: 201 });
      } else {
        if (!existing) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        if (injectConflictOnce) {
          injectConflictOnce = false;
          // Simulate another bot concurrently appending a note and bumping sha
          existing.content += "- **2026-12-18 10:20 ET (coder):** Concurrent bot update.\n";
          existing.sha = "sha-concurrent-2";
          return new Response(JSON.stringify({ message: "Conflict" }), { status: 409 });
        }
        if (body.sha !== existing.sha) {
          return new Response(JSON.stringify({ message: "Conflict" }), { status: 409 });
        }
        const newSha = "sha-updated-" + ++mockShaCounter;
        repoFiles.set(path, { sha: newSha, type: "file", content: base64ToUtf8(body.content) });
        return new Response(JSON.stringify({ commit: { sha: "commit-update-1" }, content: { sha: newSha } }), { status: 200 });
      }
    }
  }

  throw new Error("Unexpected fetch: " + method + " " + url);
};

async function req(path, opts = {}) {
  return worker.fetch(new Request(ORIGIN + path, opts), env);
}

// 1. Unauthenticated /mcp -> 401 + WWW-Authenticate
{
  const r = await req("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
  assert.equal(r.status, 401);
  const www = r.headers.get("www-authenticate") || "";
  assert.ok(www.includes("/.well-known/oauth-protected-resource"));
  console.log("PASS 1: Unauthenticated /mcp rejected with 401 + RFC 9728 header");
}

// 2. Discovery endpoints
{
  const prm = await (await req("/.well-known/oauth-protected-resource")).json();
  assert.equal(prm.resource, ORIGIN + "/mcp");
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);

  const asm = await (await req("/.well-known/oauth-authorization-server")).json();
  assert.equal(asm.authorization_endpoint, ORIGIN + "/oauth/authorize");
  assert.equal(asm.token_endpoint, ORIGIN + "/oauth/token");
  assert.ok(asm.response_types_supported.includes("code"));
  assert.ok(asm.code_challenge_methods_supported.includes("S256"));
  console.log("PASS 2: OAuth discovery metadata (RFC 9728 + RFC 8414)");
}

// 3. OAuth 2.1 + PKCE + Refresh + Revoke
const verifier = "a".repeat(64);
const challenge = base64UrlEncode(await sha256Bytes(verifier));
const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-test";

// Reject disallowed redirect_uri
{
  const r = await req(`/oauth/authorize?response_type=code&client_id=${env.OAUTH_CLIENT_ID}&redirect_uri=https://evil.example/cb&code_challenge=${challenge}&code_challenge_method=S256`);
  assert.equal(r.status, 400);
}

// Authorize GET + wrong passphrase + right passphrase
const authGet = await req(`/oauth/authorize?response_type=code&client_id=${env.OAUTH_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st123&code_challenge=${challenge}&code_challenge_method=S256`);
assert.equal(authGet.status, 200);
const html1 = await authGet.text();
const csrf1 = html1.match(/name="csrf" value="([^"]+)"/)[1];

const wrongForm = new FormData();
wrongForm.set("csrf", csrf1);
wrongForm.set("passphrase", "wrong");
wrongForm.set("decision", "approve");
const badPost = await req("/oauth/authorize", { method: "POST", body: wrongForm });
assert.equal(badPost.status, 200);
const html2 = await badPost.text();
assert.ok(html2.includes("Invalid passphrase"));
const csrf2 = html2.match(/name="csrf" value="([^"]+)"/)[1];

const goodForm = new FormData();
goodForm.set("csrf", csrf2);
goodForm.set("passphrase", env.OWNER_PASSPHRASE);
goodForm.set("decision", "approve");
const okPost = await req("/oauth/authorize", { method: "POST", body: goodForm });
assert.equal(okPost.status, 302);
const loc = new URL(okPost.headers.get("location"));
assert.equal(loc.origin + loc.pathname, redirectUri);
assert.equal(loc.searchParams.get("state"), "st123");
const authCode = loc.searchParams.get("code");
assert.ok(authCode);

// Exchange code for tokens using Basic auth
const basicAuth = "Basic " + btoa(`${env.OAUTH_CLIENT_ID}:${env.OAUTH_CLIENT_SECRET}`);
const tokenResp = await req("/oauth/token", {
  method: "POST",
  headers: { Authorization: basicAuth, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code: authCode,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  }),
});
assert.equal(tokenResp.status, 200);
const tokens = await tokenResp.json();
assert.ok(tokens.access_token);
assert.ok(tokens.refresh_token);

// Replay code must fail (single-use)
const replayResp = await req("/oauth/token", {
  method: "POST",
  headers: { Authorization: basicAuth, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code: authCode,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  }),
});
assert.equal(replayResp.status, 400);

// Refresh token (Persistent Linking: same refresh token returned)
const refreshResp = await req("/oauth/token", {
  method: "POST",
  headers: { Authorization: basicAuth, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
  }),
});
assert.equal(refreshResp.status, 200);
const refreshed = await refreshResp.json();
assert.equal(refreshed.refresh_token, tokens.refresh_token);
assert.notEqual(refreshed.access_token, tokens.access_token);
console.log("PASS 3: OAuth 2.1 + PKCE + single-use code + Persistent Linking refresh");

const accessToken = refreshed.access_token;
async function mcpCall(method, params = {}, id = 1) {
  const r = await req("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  assert.equal(r.status, 200);
  return r.json();
}

// 4. MCP initialize + tools/list
{
  const init = await mcpCall("initialize", { protocolVersion: "2025-03-26" }, 1);
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "gemini-vault-handoff-mcp");

  const list = await mcpCall("tools/list", {}, 2);
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["list_handoffs", "read_handoff", "create_handoff", "update_handoff"]);
  console.log("PASS 4: MCP initialize + tools/list (exact 4 tools)");
}

// 5. list_handoffs filters
{
  const r1 = await mcpCall("tools/call", { name: "list_handoffs", arguments: { to: "jarvis", status: "open" } }, 3);
  const data1 = JSON.parse(r1.result.content[0].text);
  assert.equal(data1.returned, 1);
  assert.equal(data1.handoffs[0].path, "Handoffs/jarvis/2026-12-18-existing.md");

  const r2 = await mcpCall("tools/call", { name: "list_handoffs", arguments: { from: "owner", status: "done" } }, 4);
  const data2 = JSON.parse(r2.result.content[0].text);
  assert.equal(data2.returned, 1);
  assert.equal(data2.handoffs[0].path, "Handoffs/coder/2026-12-17-done-note.md");
  console.log("PASS 5: list_handoffs filters (to, from, status)");
}

// 6. read_handoff allowed + disallowed + traversal + symlink
{
  for (const okPath of [
    "Handoffs/jarvis/2026-12-18-existing.md",
    "Projects/FLBoatingHub.md",
    "Workflows/Jarvis Handoff Protocol.md",
  ]) {
    const r = await mcpCall("tools/call", { name: "read_handoff", arguments: { path: okPath } }, 5);
    assert.ok(!r.result.isError, "Expected ok for " + okPath);
  }
  for (const badPath of [
    "AGENTS.md",
    "shared/00-rules.md",
    "../etc/passwd",
    "Handoffs/../AGENTS.md",
    "Handoffs/%2e%2e/AGENTS.md",
    "/Handoffs/jarvis/2026-12-18-existing.md",
    "Handoffs\\jarvis\\2026-12-18-existing.md",
    "Handoffs/jarvis/2026-12-18-symlink.md",
  ]) {
    const r = await mcpCall("tools/call", { name: "read_handoff", arguments: { path: badPath } }, 6);
    assert.equal(r.result.isError, true, "Expected rejection for " + badPath);
  }
  console.log("PASS 6: read_handoff allowed roots + traversal/symlink rejection");
}

// 7. create_handoff formatting + duplicate protection + invalid target rejection
{
  const badTarget = await mcpCall("tools/call", {
    name: "create_handoff",
    arguments: { to: "outside", slug: "x", title: "T", brief: "B", done_when: "D" },
  }, 7);
  assert.equal(badTarget.result.isError, true);

  const created = await mcpCall("tools/call", {
    name: "create_handoff",
    arguments: {
      to: "jarvis",
      slug: "Sample Task!",
      title: "Sample Task",
      brief: "Do the thing.",
      done_when: "Thing is verified.",
      due: "2026-12-19",
      date: "2026-12-18",
    },
  }, 8);
  assert.ok(!created.result.isError);
  const cData = JSON.parse(created.result.content[0].text);
  assert.equal(cData.path, "Handoffs/jarvis/2026-12-18-sample-task.md");
  const saved = repoFiles.get(cData.path).content;
  assert.ok(saved.includes("to: jarvis\nfrom: gemini-app\nstatus: open\ndue: 2026-12-19\ndone-when: Thing is verified."));
  assert.ok(saved.includes("## Response\n_(target fills this in"));

  // Duplicate create must fail (never overwrite)
  const dup = await mcpCall("tools/call", {
    name: "create_handoff",
    arguments: {
      to: "jarvis",
      slug: "Sample Task!",
      title: "Sample Task",
      brief: "Overwrite attempt",
      done_when: "Nope",
      date: "2026-12-18",
    },
  }, 9);
  assert.equal(dup.result.isError, true);
  console.log("PASS 7: create_handoff format + from: gemini-app + no-overwrite");
}

// 8. update_handoff non-clobbering + read-only rejection + 409 concurrent merge retry
{
  for (const roPath of ["Projects/FLBoatingHub.md", "Workflows/Jarvis Handoff Protocol.md", "Handoffs/Active Queue.md"]) {
    const r = await mcpCall("tools/call", {
      name: "update_handoff",
      arguments: { path: roPath, status: "done" },
    }, 10);
    assert.equal(r.result.isError, true, "Expected write rejection for " + roPath);
  }

  const upd = await mcpCall("tools/call", {
    name: "update_handoff",
    arguments: {
      path: "Handoffs/jarvis/2026-12-18-existing.md",
      status: "done",
      response_note: "Gemini verified and closed.",
    },
  }, 11);
  assert.ok(!upd.result.isError);
  const finalContent = repoFiles.get("Handoffs/jarvis/2026-12-18-existing.md").content;
  assert.ok(finalContent.includes("status: done"));
  assert.ok(finalContent.includes("Original brief line."));
  assert.ok(finalContent.includes("First response."));
  assert.ok(finalContent.includes("Concurrent bot update."));
  assert.ok(finalContent.includes("Gemini verified and closed."));
  console.log("PASS 8: update_handoff read-only guard + non-clobbering append + 409 concurrent merge");
}


// 8b. Naming split: antigravity target, gemini-app inbox, Antigravity queues read-only for updates
{
  const tools = await mcpCall("tools/list", {}, 80);
  const createTool = tools.result.tools.find((t: any) => t.name === "create_handoff");
  const targets: string[] = createTool.inputSchema.properties.to.enum;
  assert.ok(targets.includes("antigravity"), "create_handoff must accept to: antigravity");
  assert.ok(targets.includes("gemini-app"), "tools must know gemini-app");
  assert.ok(targets.includes("gemini"), "legacy gemini alias stays available");

  const toAg = await mcpCall("tools/call", {
    name: "create_handoff",
    arguments: { to: "antigravity", slug: "naming-split-check", title: "Naming split check", brief: "Check routing.", done_when: "Checked.", date: "2026-12-18" },
  }, 81);
  assert.ok(!toAg.result.isError, JSON.stringify(toAg));
  const agData = JSON.parse(toAg.result.content[0].text);
  assert.equal(agData.path, "Handoffs/antigravity/2026-12-18-naming-split-check.md");
  assert.equal(agData.from, "gemini-app");
  const agSaved = repoFiles.get(agData.path).content;
  assert.ok(agSaved.includes("to: antigravity\nfrom: gemini-app\n"));

  const toApp = await mcpCall("tools/call", {
    name: "create_handoff",
    arguments: { to: "gemini-app", slug: "reply-to-gemini-app", title: "Reply to Gemini app", brief: "Reply.", done_when: "Read.", date: "2026-12-18" },
  }, 82);
  assert.ok(!toApp.result.isError, JSON.stringify(toApp));
  assert.equal(JSON.parse(toApp.result.content[0].text).path, "Handoffs/gemini-app/2026-12-18-reply-to-gemini-app.md");

  for (const folder of ["antigravity", "gemini", "gemini-app"]) {
    const listed = await mcpCall("tools/call", { name: "list_handoffs", arguments: { to: folder, limit: 200 } }, 83);
    assert.ok(!listed.result.isError, JSON.stringify(listed));
    const data = JSON.parse(listed.result.content[0].text);
    for (const h of data.handoffs) {
      assert.equal(h.path.split("/")[1], folder, `list for ${folder} returned ${h.path}`);
    }
  }
  const appList = JSON.parse((await mcpCall("tools/call", { name: "list_handoffs", arguments: { to: "gemini-app" } }, 84)).result.content[0].text);
  assert.ok(appList.handoffs.some((h: any) => h.path === "Handoffs/gemini-app/2026-12-18-reply-to-gemini-app.md"));

  for (const path of ["Handoffs/antigravity/2026-12-18-naming-split-check.md", "Handoffs/gemini/2026-12-18-gemini-vault-handoff-mcp-server-plan.md"]) {
    const read = await mcpCall("tools/call", { name: "read_handoff", arguments: { path } }, 85);
    if (repoFiles.has(path)) assert.ok(!read.result.isError, "read should work for " + path);
    const before = repoFiles.get(path)?.content;
    const upd = await mcpCall("tools/call", { name: "update_handoff", arguments: { path, status: "done", response_note: "should not apply" } }, 86);
    assert.equal(upd.result.isError, true, "update must be rejected for " + path);
    assert.equal(repoFiles.get(path)?.content, before, "content must stay unchanged for " + path);
  }

  const appUpd = await mcpCall("tools/call", {
    name: "update_handoff",
    arguments: { path: "Handoffs/gemini-app/2026-12-18-reply-to-gemini-app.md", response_note: "Gemini app response." },
  }, 87);
  assert.ok(!appUpd.result.isError, JSON.stringify(appUpd));
  const appContent = repoFiles.get("Handoffs/gemini-app/2026-12-18-reply-to-gemini-app.md")?.content ?? "";
  assert.ok(appContent.includes("(gemini-app):** Gemini app response."));
  console.log("PASS 8b: from: gemini-app, to: antigravity, separate folders, Antigravity queues reject updates");
}

// 9. Revocation invalidates access token immediately
{
  const rev = await req("/oauth/revoke", {
    method: "POST",
    headers: { Authorization: basicAuth, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: accessToken }),
  });
  assert.equal(rev.status, 200);
  const afterRev = await req("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
  });
  assert.equal(afterRev.status, 401);
  console.log("PASS 9: OAuth token revocation immediately blocks /mcp");
}

console.log("\nALL 9 LOCAL VERIFICATION SUITES PASSED!");
