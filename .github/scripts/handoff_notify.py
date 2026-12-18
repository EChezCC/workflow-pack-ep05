#!/usr/bin/env python3
"""Notify the Grok routine webhook about open handoff notes changed in a push.

Reads env: BEFORE, AFTER, REPO, SERVER, HANDOFF_WEBHOOK_URL (optional),
HANDOFF_WEBHOOK_SECRET (optional), HANDOFF_SIGNATURE_HEADER (optional).
Never prints the URL or the secret.
"""
import hashlib, hmac, json, os, re, subprocess, sys, time, urllib.parse, urllib.request

ZERO = "0" * 40
PATH_RE = re.compile(r"^Handoffs/[^/]+/[^/]+\.md$")


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def changed_paths(before, after):
    if not before or before == ZERO:
        try:
            before = git("rev-parse", f"{after}^").strip()
        except subprocess.CalledProcessError:
            out = git("ls-tree", "-r", "--name-only", after)
            return [p for p in out.splitlines() if PATH_RE.match(p)]
    out = git("diff", "--name-only", "--diff-filter=AM", "-z", before, after)
    return [p for p in out.split("\0") if p and PATH_RE.match(p)]


def parse_frontmatter(text):
    if not text.startswith("---"):
        return {}, text
    m = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n?(.*)$", text, re.S)
    if not m:
        return {}, text
    meta = {}
    for line in m.group(1).splitlines():
        kv = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if kv:
            meta[kv.group(1).strip().lower()] = kv.group(2).strip().strip("'\"")
    return meta, m.group(2)


def title_of(meta, body, path):
    if meta.get("title"):
        return meta["title"]
    h1 = re.search(r"^#\s+(.+)$", body, re.M)
    return h1.group(1).strip() if h1 else os.path.splitext(os.path.basename(path))[0]


def main():
    after = os.environ.get("AFTER") or git("rev-parse", "HEAD").strip()
    before = os.environ.get("BEFORE", "")
    repo = os.environ.get("REPO", "")
    server = os.environ.get("SERVER", "https://github.com")
    url = os.environ.get("HANDOFF_WEBHOOK_URL", "").strip()
    secret = os.environ.get("HANDOFF_WEBHOOK_SECRET", "").strip()
    header = os.environ.get("HANDOFF_SIGNATURE_HEADER", "").strip() or "X-Handoff-Signature"

    payloads = []
    for path in changed_paths(before, after):
        text = git("show", f"{after}:{path}")
        meta, body = parse_frontmatter(text)
        to = meta.get("to", "").lower()
        status = meta.get("status", "").lower()
        if not to:
            print(f"skip {path}: no 'to' in frontmatter")
            continue
        if status != "open":
            print(f"skip {path}: status={status or 'missing'}")
            continue
        if to in ("antigravity", "gemini", "gemini-app"):
            print(f"skip {path}: to={to} (not a Grok Bot target)")
            continue
        payloads.append({
            "id": f"{after}:{path}",
            "repo": repo,
            "sha": after,
            "path": path,
            "to": to,
            "from": meta.get("from", ""),
            "status": status,
            "due": meta.get("due", ""),
            "title": title_of(meta, body, path),
            "url": f"{server}/{repo}/blob/{after}/{urllib.parse.quote(path)}",
        })

    if not payloads:
        print("no open handoffs for Grok Bots in this push")
        return 0
    for p in payloads:
        print("parsed payload: " + json.dumps(p, ensure_ascii=False))
    if not url:
        print("webhook not configured (secret HANDOFF_WEBHOOK_URL unset); exiting 0")
        return 0

    failures = 0
    for p in payloads:
        body = json.dumps(p, ensure_ascii=False, separators=(",", ":")).encode()
        headers = {"Content-Type": "application/json", "User-Agent": "vault-handoff-notify"}
        if secret:
            t = str(int(time.time()))
            sig = hmac.new(secret.encode(), t.encode() + b"." + body, hashlib.sha256).hexdigest()
            headers[header] = f"t={t},v1={sig}"
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                print(f"POST ok {r.status} for {p['path']} (to={p['to']})")
        except Exception as e:  # noqa: BLE001
            failures += 1
            code = getattr(e, "code", None)
            print(f"POST failed for {p['path']}: {type(e).__name__} {code or ''}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
