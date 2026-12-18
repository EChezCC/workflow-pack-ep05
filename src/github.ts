import type { Env, HandoffMeta } from "./types.ts";
import { base64ToUtf8, utf8ToBase64, isAllowedTarget } from "./security.ts";
import { parseHandoffMarkdown, mergeHandoffUpdate } from "./handoff.ts";

const GITHUB_API = "https://api.github.com";

function ghHeaders(env: Env): Record<string, string> {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "gemini-vault-handoff-mcp/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function encodePathSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export async function readVaultFile(
  env: Env,
  path: string,
): Promise<{ path: string; sha: string; content: string }> {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodePathSegments(path)}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`;
  const resp = await fetch(url, { headers: ghHeaders(env) });
  if (resp.status === 404) {
    throw new Error(`File not found: ${path}`);
  }
  if (!resp.ok) {
    throw new Error(`GitHub read failed (${resp.status}) for ${path}`);
  }
  const data = (await resp.json()) as { type?: string; sha?: string; content?: string; encoding?: string };
  if (data.type !== "file") {
    throw new Error(`Refused to read non-file entry (type=${data.type ?? "unknown"}): ${path}`);
  }
  if (!data.sha || typeof data.content !== "string") {
    throw new Error(`Unexpected GitHub file response for ${path}`);
  }
  return {
    path,
    sha: data.sha,
    content: base64ToUtf8(data.content),
  };
}

interface TreeEntry {
  path: string;
  sha: string;
  type: string;
  mode: string;
}

async function fetchBlobsViaGraphQL(
  env: Env,
  entries: TreeEntry[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const BATCH_SIZE = 75;
  for (let offset = 0; offset < entries.length; offset += BATCH_SIZE) {
    const batch = entries.slice(offset, offset + BATCH_SIZE);
    const fields = batch
      .map((e, i) => `f${i}: object(oid: "${e.sha}") { ... on Blob { text } }`)
      .join("\n");
    const query = `query { repository(owner: "${env.GITHUB_OWNER}", name: "${env.GITHUB_REPO}") { ${fields} } }`;
    const resp = await fetch(`${GITHUB_API}/graphql`, {
      method: "POST",
      headers: {
        ...ghHeaders(env),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query }),
    });
    if (!resp.ok) {
      throw new Error(`GitHub GraphQL fetch failed (${resp.status})`);
    }
    const json = (await resp.json()) as {
      data?: { repository?: Record<string, { text?: string } | null> };
    };
    const repo = json.data?.repository ?? {};
    for (let i = 0; i < batch.length; i++) {
      const text = repo[`f${i}`]?.text;
      if (typeof text === "string") {
        result.set(batch[i].sha, text);
      }
    }
  }
  return result;
}

export async function listVaultHandoffs(
  env: Env,
  filters: {
    to?: string;
    from?: string;
    status?: string;
    limit?: number;
  },
): Promise<{ totalMatched: number; returned: number; handoffs: HandoffMeta[] }> {
  const treeUrl = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/git/trees/${encodeURIComponent(env.GITHUB_BRANCH)}?recursive=1`;
  const resp = await fetch(treeUrl, { headers: ghHeaders(env) });
  if (!resp.ok) {
    throw new Error(`GitHub tree fetch failed (${resp.status})`);
  }
  const treeData = (await resp.json()) as { tree?: TreeEntry[] };
  const allEntries = (treeData.tree ?? []).filter((e) => {
    if (e.type !== "blob" || e.mode === "120000") return false;
    const parts = e.path.split("/");
    return parts.length === 3 && parts[0] === "Handoffs" && isAllowedTarget(parts[1]) && parts[2].endsWith(".md");
  });

  const toFilter = filters.to?.trim().toLowerCase();
  const fromFilter = filters.from?.trim().toLowerCase();
  const statusFilter = filters.status?.trim().toLowerCase();
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);

  let candidates = allEntries;
  if (toFilter) {
    candidates = candidates.filter((e) => e.path.split("/")[1].toLowerCase() === toFilter);
  }

  // Sort newest first by filename (YYYY-MM-DD-...)
  candidates.sort((a, b) => {
    const fa = a.path.split("/")[2];
    const fb = b.path.split("/")[2];
    return fb.localeCompare(fa);
  });

  // Check KV cache for blob SHAs (capped to avoid excessive KV reads on huge unscoped queries)
  const scanCap = Math.min(candidates.length, toFilter || fromFilter || statusFilter ? 250 : Math.max(limit * 2, 100));
  const toInspect = candidates.slice(0, scanCap);

  const cachedMap = new Map<string, HandoffMeta>();
  const uncached: TreeEntry[] = [];

  // Read cache in small chunks to stay snappy
  const KV_CHUNK = 25;
  for (let i = 0; i < toInspect.length; i += KV_CHUNK) {
    const slice = toInspect.slice(i, i + KV_CHUNK);
    const values = await Promise.all(
      slice.map((e) => env.OAUTH_KV.get(`meta:${e.sha}`, "json").catch(() => null)),
    );
    for (let j = 0; j < slice.length; j++) {
      const cached = values[j] as Omit<HandoffMeta, "path" | "sha"> | null;
      if (cached) {
        cachedMap.set(slice[j].sha, { path: slice[j].path, sha: slice[j].sha, ...cached });
      } else {
        uncached.push(slice[j]);
      }
    }
  }

  if (uncached.length > 0) {
    const blobs = await fetchBlobsViaGraphQL(env, uncached);
    const cacheWrites: Promise<void>[] = [];
    for (const entry of uncached) {
      const text = blobs.get(entry.sha);
      if (typeof text !== "string") continue;
      const parsed = parseHandoffMarkdown(text);
      const folderTarget = entry.path.split("/")[1];
      const meta: HandoffMeta = {
        path: entry.path,
        sha: entry.sha,
        to: parsed.to ?? folderTarget,
        from: parsed.from,
        status: parsed.status,
        due: parsed.due,
        doneWhen: parsed.doneWhen,
        created: parsed.created,
        title: parsed.title,
      };
      cachedMap.set(entry.sha, meta);
      // Cache up to 50 new blob metadata entries per invocation to stay well inside KV free tier daily writes
      if (cacheWrites.length < 50) {
        const { path: _p, sha: _s, ...storable } = meta;
        cacheWrites.push(
          env.OAUTH_KV.put(`meta:${entry.sha}`, JSON.stringify(storable), { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {}),
        );
      }
    }
    await Promise.all(cacheWrites);
  }

  const matched: HandoffMeta[] = [];
  for (const entry of toInspect) {
    const meta = cachedMap.get(entry.sha);
    if (!meta) continue;
    if (toFilter && (meta.to ?? "").toLowerCase() !== toFilter) continue;
    if (fromFilter && (meta.from ?? "").toLowerCase() !== fromFilter) continue;
    if (statusFilter && (meta.status ?? "").toLowerCase() !== statusFilter) continue;
    matched.push(meta);
  }

  return {
    totalMatched: matched.length,
    returned: Math.min(matched.length, limit),
    handoffs: matched.slice(0, limit),
  };
}

export async function createVaultHandoffFile(
  env: Env,
  path: string,
  content: string,
  commitMessage: string,
): Promise<{ path: string; commitSha: string; fileSha: string }> {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodePathSegments(path)}`;
  const body = JSON.stringify({
    message: commitMessage,
    content: utf8ToBase64(content),
    branch: env.GITHUB_BRANCH,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    const resp = await fetch(url, {
      method: "PUT",
      headers: {
        ...ghHeaders(env),
        "Content-Type": "application/json",
      },
      body,
    });
    if (resp.status === 201 || resp.status === 200) {
      const json = (await resp.json()) as {
        commit?: { sha?: string };
        content?: { sha?: string };
      };
      return {
        path,
        commitSha: json.commit?.sha ?? "",
        fileSha: json.content?.sha ?? "",
      };
    }
    if (resp.status === 422) {
      throw new Error(`Handoff file already exists at ${path}. Refusing to overwrite; choose a different slug or use update_handoff.`);
    }
    if (resp.status === 409 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 200 * attempt));
      continue;
    }
    throw new Error(`GitHub create failed (${resp.status}) for ${path}`);
  }
  throw new Error(`GitHub create conflict persisted for ${path}`);
}

export async function updateVaultHandoffFile(
  env: Env,
  path: string,
  update: {
    status?: "open" | "done" | "blocked";
    blockedReason?: string;
    responseNote?: string;
  },
  commitMessage: string,
): Promise<{ path: string; commitSha: string; fileSha: string; updatedContent: string }> {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodePathSegments(path)}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const current = await readVaultFile(env, path);
    const merged = mergeHandoffUpdate(current.content, update);

    const resp = await fetch(url, {
      method: "PUT",
      headers: {
        ...ghHeaders(env),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: commitMessage,
        content: utf8ToBase64(merged),
        sha: current.sha,
        branch: env.GITHUB_BRANCH,
      }),
    });

    if (resp.status === 200 || resp.status === 201) {
      const json = (await resp.json()) as {
        commit?: { sha?: string };
        content?: { sha?: string };
      };
      return {
        path,
        commitSha: json.commit?.sha ?? "",
        fileSha: json.content?.sha ?? "",
        updatedContent: merged,
      };
    }

    if (resp.status === 409 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 200 * attempt));
      continue;
    }

    throw new Error(`GitHub update failed (${resp.status}) for ${path}`);
  }

  throw new Error(`GitHub update conflict persisted for ${path}`);
}
