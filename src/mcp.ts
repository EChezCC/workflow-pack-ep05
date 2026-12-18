import type { Env } from "./types.ts";
import {
  ALLOWED_HANDOFF_TARGETS,
  isAllowedTarget,
  isAntigravityQueuePath,
  sanitizeSlug,
  validateHandoffWritePath,
  validateReadPath,
} from "./security.ts";
import { buildHandoffNote, formatEasternDate, parseHandoffMarkdown } from "./handoff.ts";
import {
  createVaultHandoffFile,
  listVaultHandoffs,
  readVaultFile,
  updateVaultHandoffFile,
} from "./github.ts";
import { jsonResponse } from "./oauth.ts";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

const TOOL_DEFINITIONS = [
  {
    name: "list_handoffs",
    description:
      "List handoff notes in the Obsidian vault's Handoffs/ directory with optional filters by target (to), sender (from), and status (open, done, blocked).",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          enum: [...ALLOWED_HANDOFF_TARGETS],
          description: "Optional filter by target folder / frontmatter 'to' value.",
        },
        from: {
          type: "string",
          description: "Optional filter by sender frontmatter 'from' value (e.g. gemini-app, antigravity, jarvis, coder, owner).",
        },
        status: {
          type: "string",
          enum: ["open", "done", "blocked"],
          description: "Optional filter by handoff status.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum number of handoffs to return (newest first).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "read_handoff",
    description:
      "Read a markdown note from the Obsidian vault by relative path strictly under Handoffs/, Projects/, or Workflows/.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Relative vault path under Handoffs/, Projects/, or Workflows/ (e.g. Handoffs/jarvis/2026-12-18-example.md).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "create_handoff",
    description:
      "Create a new instant-handoff note at Handoffs/<target>/YYYY-MM-DD-<slug>.md with from: gemini-app following Templates/Handoff.md, then commit and push to GitHub.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          enum: [...ALLOWED_HANDOFF_TARGETS],
          description: "Target bot folder under Handoffs/.",
        },
        slug: {
          type: "string",
          description: "Short URL-safe slug for the filename (YYYY-MM-DD-<slug>.md).",
        },
        title: {
          type: "string",
          description: "Heading title for the handoff note.",
        },
        brief: {
          type: "string",
          description: "Actionable brief written under ## Brief. Never include secrets.",
        },
        done_when: {
          type: "string",
          description: "Single-line completion criteria for the done-when frontmatter field.",
        },
        due: {
          type: "string",
          description: "Optional due date in YYYY-MM-DD format (defaults to today in America/New_York).",
        },
        status: {
          type: "string",
          enum: ["open", "blocked"],
          default: "open",
          description: "Initial status (defaults to open).",
        },
        blocked_reason: {
          type: "string",
          description: "Optional single-line reason when status is blocked.",
        },
        date: {
          type: "string",
          description: "Optional filename date YYYY-MM-DD (defaults to today in America/New_York).",
        },
      },
      required: ["to", "slug", "title", "brief", "done_when"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "update_handoff",
    description:
      "Safely update status and/or append a timestamped note to ## Response on an existing handoff note under Handoffs/<target>/ without overwriting existing content, then commit and push to GitHub.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to an existing handoff note under Handoffs/<target>/<file>.md.",
        },
        status: {
          type: "string",
          enum: ["open", "done", "blocked"],
          description: "Optional new frontmatter status.",
        },
        blocked_reason: {
          type: "string",
          description: "Optional blocked-reason frontmatter value (used when status is blocked).",
        },
        response_note: {
          type: "string",
          description: "Optional note to append under ## Response without overwriting existing text.",
        },
        notes: {
          type: "string",
          description: "Alias for response_note.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, 200);
}

function rpcError(id: string | number | null, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, 200);
}

function toolSuccess(data: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function toolFailure(message: string): { content: { type: "text"; text: string }[]; isError: true } {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

async function callTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  try {
    if (name === "list_handoffs") {
      const to = typeof args.to === "string" ? args.to : undefined;
      const from = typeof args.from === "string" ? args.from : undefined;
      const status = typeof args.status === "string" ? args.status : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      if (to && !isAllowedTarget(to)) {
        return toolFailure(`Invalid 'to' target '${to}'. Allowed: ${ALLOWED_HANDOFF_TARGETS.join(", ")}.`);
      }
      if (status && !["open", "done", "blocked"].includes(status)) {
        return toolFailure("Invalid 'status'. Allowed: open, done, blocked.");
      }
      const res = await listVaultHandoffs(env, { to, from, status, limit });
      return toolSuccess(res);
    }

    if (name === "read_handoff") {
      const rawPath = typeof args.path === "string" ? args.path : "";
      const v = validateReadPath(rawPath);
      if (!v.ok) return toolFailure(v.error);
      const file = await readVaultFile(env, v.path);
      const meta = parseHandoffMarkdown(file.content);
      return toolSuccess({
        path: file.path,
        sha: file.sha,
        frontmatter: meta,
        content: file.content,
      });
    }

    if (name === "create_handoff") {
      const to = typeof args.to === "string" ? args.to.trim() : "";
      if (!isAllowedTarget(to)) {
        return toolFailure(`Invalid 'to' target '${to}'. Allowed: ${ALLOWED_HANDOFF_TARGETS.join(", ")}.`);
      }
      const rawSlug = typeof args.slug === "string" ? args.slug : "";
      const slug = sanitizeSlug(rawSlug);
      if (!slug) {
        return toolFailure("slug must contain at least one alphanumeric character.");
      }
      const title = typeof args.title === "string" ? args.title : "";
      const brief = typeof args.brief === "string" ? args.brief : "";
      const doneWhen = typeof args.done_when === "string" ? args.done_when : "";
      const due = typeof args.due === "string" ? args.due : undefined;
      const status = args.status === "blocked" ? "blocked" : "open";
      const blockedReason = typeof args.blocked_reason === "string" ? args.blocked_reason : undefined;
      const dateStr = typeof args.date === "string" && args.date.trim() ? args.date.trim() : formatEasternDate();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return toolFailure("date must be formatted as YYYY-MM-DD.");
      }

      const targetPath = `Handoffs/${to}/${dateStr}-${slug}.md`;
      const pathCheck = validateHandoffWritePath(targetPath);
      if (!pathCheck.ok) return toolFailure(pathCheck.error);

      const markdown = buildHandoffNote({
        to,
        title,
        brief,
        doneWhen,
        due,
        status,
        blockedReason,
      });

      const commitMsg = `handoff(gemini-app -> ${to}): ${title.replace(/[\r\n]+/g, " ").trim().slice(0, 72)}`;
      const created = await createVaultHandoffFile(env, pathCheck.path, markdown, commitMsg);
      return toolSuccess({
        created: true,
        path: created.path,
        commit_sha: created.commitSha,
        file_sha: created.fileSha,
        from: "gemini-app",
        to,
        status,
      });
    }

    if (name === "update_handoff") {
      const rawPath = typeof args.path === "string" ? args.path : "";
      const pathCheck = validateHandoffWritePath(rawPath);
      if (!pathCheck.ok) return toolFailure(pathCheck.error);
      if (isAntigravityQueuePath(pathCheck.path)) {
        return toolFailure(
          `update_handoff cannot change ${pathCheck.path}. Handoffs/antigravity/ and legacy Handoffs/gemini/ belong to Antigravity and are read-only through this connector. Gemini Agent's own replies live in Handoffs/gemini-app/.`,
        );
      }

      const status =
        args.status === "open" || args.status === "done" || args.status === "blocked"
          ? args.status
          : undefined;
      if (args.status !== undefined && !status) {
        return toolFailure("Invalid 'status'. Allowed: open, done, blocked.");
      }
      const blockedReason = typeof args.blocked_reason === "string" ? args.blocked_reason : undefined;
      const responseNote =
        typeof args.response_note === "string"
          ? args.response_note
          : typeof args.notes === "string"
            ? args.notes
            : undefined;

      if (!status && !blockedReason && (!responseNote || !responseNote.trim())) {
        return toolFailure("Provide at least one of status, blocked_reason, response_note, or notes.");
      }

      const commitMsg = `handoff(gemini-app update): ${pathCheck.path}${status ? ` [${status}]` : ""}`;
      const updated = await updateVaultHandoffFile(
        env,
        pathCheck.path,
        { status, blockedReason, responseNote },
        commitMsg,
      );
      return toolSuccess({
        updated: true,
        path: updated.path,
        commit_sha: updated.commitSha,
        file_sha: updated.fileSha,
        status: status ?? parseHandoffMarkdown(updated.updatedContent).status,
      });
    }

    return toolFailure(`Unknown tool: ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Tool execution failed.";
    return toolFailure(message);
  }
}

export async function handleMcpPost(request: Request, env: Env): Promise<Response> {
  let rpc: JsonRpcRequest;
  try {
    rpc = (await request.json()) as JsonRpcRequest;
  } catch {
    return rpcError(null, -32700, "Parse error: invalid JSON.");
  }

  if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return rpcError(rpc?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request.");
  }

  // Notifications have no id (or start with notifications/)
  if (rpc.id === undefined || rpc.method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  const id = rpc.id ?? null;

  if (rpc.method === "initialize") {
    const clientVersion = typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) ? clientVersion : "2025-03-26";
    return rpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "gemini-vault-handoff-mcp",
        version: "1.0.0",
      },
    });
  }

  if (rpc.method === "ping") {
    return rpcResult(id, {});
  }

  if (rpc.method === "tools/list") {
    return rpcResult(id, { tools: TOOL_DEFINITIONS });
  }

  if (rpc.method === "tools/call") {
    const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
    const args =
      rpc.params?.arguments && typeof rpc.params.arguments === "object"
        ? (rpc.params.arguments as Record<string, unknown>)
        : {};
    if (!name) {
      return rpcError(id, -32602, "Missing tool name.");
    }
    const result = await callTool(env, name, args);
    return rpcResult(id, result);
  }

  return rpcError(id, -32601, `Method not found: ${rpc.method}`);
}
