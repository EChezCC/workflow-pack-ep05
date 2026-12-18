import type { AccessTokenPayload } from "./types.ts";

export const ALLOWED_HANDOFF_TARGETS = [
  "antigravity",
  "coder",
  "gd",
  "gemini",
  "gemini-app",
  "jarvis",
  "policy-authenticity",
  "scout",
  "scribe",
  "seo",
  "sm",
  "ycm",
] as const;

export type HandoffTarget = (typeof ALLOWED_HANDOFF_TARGETS)[number];

const ALLOWED_TARGET_SET = new Set<string>(ALLOWED_HANDOFF_TARGETS);
const ALLOWED_READ_ROOTS = ["Handoffs/", "Projects/", "Workflows/"];

const ALLOWED_REDIRECT_PREFIXES = [
  "https://oauth-redirect.googleusercontent.com/r/",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/",
  "https://oauth-redirect-test.googleusercontent.com/r/",
  "https://oauth-redirect.googleusercontent.com/a/",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/",
  "https://oauth-redirect-test.googleusercontent.com/a/",
];

const ALLOWED_REDIRECT_EXACT = new Set([
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function utf8ToBase64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUtf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return decoder.decode(bytes);
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return new Uint8Array(digest);
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

export async function verifyPkceS256(verifier: string, expectedChallenge: string): Promise<boolean> {
  if (!verifier || verifier.length < 43 || verifier.length > 128) return false;
  const computed = base64UrlEncode(await sha256Bytes(verifier));
  return timingSafeEqualStrings(computed, expectedChallenge);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signAccessToken(payload: AccessTokenPayload, secret: string): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyAccessToken(
  token: string,
  secret: string,
  expectedAudience?: string,
): Promise<AccessTokenPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const key = await importHmacKey(secret);
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(`${header}.${body}`));
  if (!ok) return null;
  try {
    const payload = JSON.parse(decoder.decode(base64UrlDecode(body))) as AccessTokenPayload;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (expectedAudience && payload.aud !== expectedAudience) return null;
    if (!payload.jti || !payload.client_id) return null;
    return payload;
  } catch {
    return null;
  }
}

export function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (ALLOWED_REDIRECT_EXACT.has(parsed.origin + parsed.pathname)) return true;
  const normalized = parsed.origin + parsed.pathname;
  return ALLOWED_REDIRECT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isAllowedTarget(target: string): target is HandoffTarget {
  return ALLOWED_TARGET_SET.has(target);
}

export function validateReadPath(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  const base = validateRelativePathBase(rawPath);
  if (!base.ok) return base;
  const p = base.path;
  if (!ALLOWED_READ_ROOTS.some((root) => p.startsWith(root))) {
    return { ok: false, error: "Path must be under Handoffs/, Projects/, or Workflows/." };
  }
  return { ok: true, path: p };
}

// Antigravity's queues: the current folder and its legacy alias.
// Gemini Agent may read these and create new notes addressed to Antigravity,
// but update_handoff must not change existing notes in either folder.
export const ANTIGRAVITY_QUEUE_FOLDERS = new Set(["antigravity", "gemini"]);

export function isAntigravityQueuePath(path: string): boolean {
  const parts = path.split("/");
  return parts.length >= 2 && parts[0] === "Handoffs" && ANTIGRAVITY_QUEUE_FOLDERS.has(parts[1]);
}

export function validateHandoffWritePath(rawPath: string): { ok: true; path: string; target: HandoffTarget } | { ok: false; error: string } {
  const base = validateRelativePathBase(rawPath);
  if (!base.ok) return base;
  const p = base.path;
  const parts = p.split("/");
  if (parts.length !== 3 || parts[0] !== "Handoffs") {
    return { ok: false, error: "Writable handoff paths must match Handoffs/<target>/<filename>.md." };
  }
  const target = parts[1];
  const filename = parts[2];
  if (!isAllowedTarget(target)) {
    return { ok: false, error: `Unknown handoff target '${target}'. Allowed: ${ALLOWED_HANDOFF_TARGETS.join(", ")}.` };
  }
  if (!filename.endsWith(".md") || filename.length < 4) {
    return { ok: false, error: "Handoff filename must end with .md." };
  }
  return { ok: true, path: p, target };
}

function validateRelativePathBase(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, error: "Path is required." };
  }
  const p = rawPath.trim();
  if (p.includes("\0") || p.includes("\\") || p.startsWith("/") || /^[a-zA-Z]:/.test(p)) {
    return { ok: false, error: "Absolute paths, backslashes, and null bytes are forbidden." };
  }
  if (/%2e|%2f|%5c|%00/i.test(p)) {
    return { ok: false, error: "Encoded path traversal characters are forbidden." };
  }
  if (p.includes("//") || p.endsWith("/")) {
    return { ok: false, error: "Invalid path formatting." };
  }
  const segments = p.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..")) {
      return { ok: false, error: "Path traversal segments are forbidden." };
    }
  }
  return { ok: true, path: p };
}

export function sanitizeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug;
}

export function sanitizeSingleLine(raw: string, fieldName: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  return cleaned;
}
