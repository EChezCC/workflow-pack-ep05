import { sanitizeSingleLine, type HandoffTarget } from "./security.ts";

export interface ParsedFrontmatter {
  to: string | null;
  from: string | null;
  status: string | null;
  due: string | null;
  doneWhen: string | null;
  created: string | null;
  title: string | null;
}

export function formatEasternDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function formatEasternTimestamp(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")} ET`;
}

export function parseHandoffMarkdown(markdown: string): ParsedFrontmatter {
  const result: ParsedFrontmatter = {
    to: null,
    from: null,
    status: null,
    due: null,
    doneWhen: null,
    created: null,
    title: null,
  };

  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim().replace(/^["']|["']$/g, "");
      if (key === "to") result.to = val || null;
      else if (key === "from") result.from = val || null;
      else if (key === "status") result.status = val || null;
      else if (key === "due") result.due = val || null;
      else if (key === "done-when") result.doneWhen = val || null;
      else if (key === "created") result.created = val || null;
    }
  }

  const body = fmMatch ? markdown.slice(fmMatch[0].length) : markdown;
  const headingMatch = body.match(/^#\s+(.+)$/m);
  if (headingMatch) {
    result.title = headingMatch[1].trim();
  }

  return result;
}

export function buildHandoffNote(input: {
  to: HandoffTarget;
  title: string;
  brief: string;
  doneWhen: string;
  due?: string;
  status?: "open" | "blocked";
  blockedReason?: string;
  now?: Date;
}): string {
  const now = input.now ?? new Date();
  const status = input.status ?? "open";
  const due = input.due ? sanitizeSingleLine(input.due, "due") : formatEasternDate(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) {
    throw new Error("due must be formatted as YYYY-MM-DD.");
  }
  const doneWhen = sanitizeSingleLine(input.doneWhen, "done_when");
  const title = sanitizeSingleLine(input.title, "title");
  const created = formatEasternTimestamp(now);
  const brief = input.brief.trim();
  if (!brief) {
    throw new Error("brief must not be empty.");
  }

  const fmLines = [
    "---",
    `to: ${input.to}`,
    "from: gemini-app",
    `status: ${status}`,
  ];
  if (status === "blocked" && input.blockedReason) {
    fmLines.push(`blocked-reason: ${sanitizeSingleLine(input.blockedReason, "blocked_reason")}`);
  }
  fmLines.push(
    `due: ${due}`,
    `done-when: ${doneWhen}`,
    `created: ${created}`,
    "tags:",
    "  - type/handoff",
    "  - status/active",
    "  - agent/shared",
    "---",
  );

  return [
    fmLines.join("\n"),
    `# ${title}`,
    "",
    "## Brief",
    brief,
    "",
    "## Response",
    "_(target fills this in, then sets status: done, or status: blocked plus a blocked-reason: line)_",
    "",
  ].join("\n");
}

const RESPONSE_PLACEHOLDER =
  "_(target fills this in, then sets status: done, or status: blocked plus a blocked-reason: line)_";

export function mergeHandoffUpdate(
  existingMarkdown: string,
  update: {
    status?: "open" | "done" | "blocked";
    blockedReason?: string;
    responseNote?: string;
    now?: Date;
  },
): string {
  const now = update.now ?? new Date();
  let updated = existingMarkdown;

  if (update.status || update.blockedReason) {
    const fmMatch = updated.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
    if (fmMatch) {
      let fmLines = fmMatch[1].split(/\r?\n/);
      if (update.status) {
        const idx = fmLines.findIndex((l) => /^status\s*:/i.test(l));
        if (idx >= 0) {
          fmLines[idx] = `status: ${update.status}`;
        } else {
          fmLines.push(`status: ${update.status}`);
        }
      }
      if (update.blockedReason) {
        const cleanReason = sanitizeSingleLine(update.blockedReason, "blocked_reason");
        const idx = fmLines.findIndex((l) => /^blocked-reason\s*:/i.test(l));
        if (idx >= 0) {
          fmLines[idx] = `blocked-reason: ${cleanReason}`;
        } else {
          const statusIdx = fmLines.findIndex((l) => /^status\s*:/i.test(l));
          if (statusIdx >= 0) {
            fmLines.splice(statusIdx + 1, 0, `blocked-reason: ${cleanReason}`);
          } else {
            fmLines.push(`blocked-reason: ${cleanReason}`);
          }
        }
      }
      updated = `---\n${fmLines.join("\n")}\n---${fmMatch[2]}${updated.slice(fmMatch[0].length)}`;
    } else {
      const fmLines = ["---"];
      if (update.status) fmLines.push(`status: ${update.status}`);
      if (update.blockedReason) {
        fmLines.push(`blocked-reason: ${sanitizeSingleLine(update.blockedReason, "blocked_reason")}`);
      }
      fmLines.push("---", "");
      updated = fmLines.join("\n") + updated;
    }
  }

  if (update.responseNote && update.responseNote.trim().length > 0) {
    const noteText = update.responseNote.trim();
    const stamp = formatEasternTimestamp(now);
    const entry = `- **${stamp} (gemini-app):** ${noteText}`;

    if (updated.includes(RESPONSE_PLACEHOLDER)) {
      updated = updated.replace(RESPONSE_PLACEHOLDER, entry);
    } else if (/^##\s+Response\b/m.test(updated)) {
      const trimmedEnd = updated.replace(/\s+$/, "");
      updated = `${trimmedEnd}\n${entry}\n`;
    } else {
      const trimmedEnd = updated.replace(/\s+$/, "");
      updated = `${trimmedEnd}\n\n## Response\n${entry}\n`;
    }
  }

  return updated;
}
